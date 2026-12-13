use super::{
    build_hy_mt_prompt, model_is_removable, remove_model_files, validate_and_install_model,
    InstallGuard, LocalMtProgress, LocalMtStatus, MODEL_BUSY, MODEL_DISPLAY_NAME, MODEL_FILE_NAME,
    MODEL_SHA256, MODEL_SIZE, MODEL_URL,
};
use std::{
    ffi::{c_char, c_int, c_void, CStr, CString},
    io::Write,
    os::unix::ffi::OsStrExt,
    path::{Path, PathBuf},
    ptr,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Mutex, OnceLock,
    },
    time::Duration,
};
use tauri::{AppHandle, Emitter, Manager};

type NativeTranslate =
    unsafe extern "C" fn(*const c_char, *const c_char, *mut *mut c_char) -> *mut c_char;
type NativeFree = unsafe extern "C" fn(*mut c_char);
type NativeUnload = unsafe extern "C" fn();

#[link(name = "dl")]
unsafe extern "C" {
    fn dlopen(filename: *const c_char, flags: c_int) -> *mut c_void;
    fn dlsym(handle: *mut c_void, symbol: *const c_char) -> *mut c_void;
    fn dlclose(handle: *mut c_void) -> c_int;
}

struct Backend {
    translate: NativeTranslate,
    free: NativeFree,
    unload: NativeUnload,
}

impl Backend {
    fn get() -> Option<&'static Self> {
        static BACKEND: OnceLock<Option<Backend>> = OnceLock::new();
        BACKEND
            .get_or_init(|| {
                // Android resolves the private library in this app's APK namespace.
                const RTLD_NOW: c_int = 2;
                unsafe {
                    let library = dlopen(c"libplip_local_mt.so".as_ptr(), RTLD_NOW);
                    if library.is_null() {
                        return None;
                    }
                    let translate = dlsym(library, c"plip_local_mt_translate".as_ptr());
                    let free = dlsym(library, c"plip_local_mt_free".as_ptr());
                    let unload = dlsym(library, c"plip_local_mt_unload".as_ptr());
                    if translate.is_null() || free.is_null() || unload.is_null() {
                        dlclose(library);
                        return None;
                    }
                    // The packaged library keeps these C symbols loaded for this process.
                    Some(Self {
                        translate: std::mem::transmute::<*mut c_void, NativeTranslate>(translate),
                        free: std::mem::transmute::<*mut c_void, NativeFree>(free),
                        unload: std::mem::transmute::<*mut c_void, NativeUnload>(unload),
                    })
                }
            })
            .as_ref()
    }

    fn translate(&self, path: &CStr, prompt: &str) -> Result<String, String> {
        let prompt = CString::new(prompt).map_err(|_| "翻译文本包含无效字符".to_string())?;
        let mut error = ptr::null_mut();
        let value = unsafe { (self.translate)(path.as_ptr(), prompt.as_ptr(), &mut error) };
        let failure = self.take_string(error);
        self.take_string(value)
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty())
            .ok_or_else(|| failure.unwrap_or_else(|| "混元本地翻译返回空结果".to_string()))
    }

    fn take_string(&self, string: *mut c_char) -> Option<String> {
        if string.is_null() {
            return None;
        }
        let result = unsafe { CStr::from_ptr(string) }
            .to_string_lossy()
            .into_owned();
        unsafe { (self.free)(string) };
        Some(result)
    }
}

#[derive(Default)]
pub struct LocalMtState {
    model_access: Arc<tokio::sync::RwLock<()>>,
    installing: AtomicBool,
    model_loaded: Arc<AtomicBool>,
    idle_generation: Arc<AtomicU64>,
    progress: Mutex<Option<LocalMtProgress>>,
}

impl LocalMtState {
    pub fn shutdown(&self) {
        // An in-flight request keeps its own model access guard.
        if let Ok(_operation) = self.model_access.try_write() {
            unload_model(&self.model_loaded);
        }
    }
}

/// Minimum free/reclaimable RAM required before mapping the 1.35 GB GGUF model
/// on Android, matching the guard in `IOSLocalMT.swift` so low-RAM phones get
/// a clear message instead of an Android LMK crash.
const MIN_AVAILABLE_RAM_BYTES: u64 = 1_280 * 1024 * 1024;
const IDLE_UNLOAD_SECONDS: u64 = 60;

fn android_available_ram_bytes() -> Option<u64> {
    let info = std::fs::read_to_string("/proc/meminfo").ok()?;
    info.lines().find_map(|line| {
        let rest = line.strip_prefix("MemAvailable:")?;
        let kb: u64 = rest.split_whitespace().next()?.parse().ok()?;
        Some(kb * 1024)
    })
}

fn unload_model(model_loaded: &AtomicBool) {
    if let Some(backend) = Backend::get() {
        unsafe { (backend.unload)() };
    }
    model_loaded.store(false, Ordering::Release);
}

fn model_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_data_dir()
        .map_err(|error| format!("无法获取应用目录: {error}"))?
        .join("local-mt")
        .join("models")
        .join(MODEL_FILE_NAME))
}

fn is_model_ready(model: &Path) -> bool {
    model
        .metadata()
        .is_ok_and(|metadata| metadata.is_file() && metadata.len() == MODEL_SIZE)
}

fn emit_progress(app: &AppHandle, stage: &str, progress: f32, message: &str) {
    let payload = LocalMtProgress {
        stage: stage.to_string(),
        progress,
        message: message.to_string(),
    };
    if let Ok(mut progress) = app.state::<LocalMtState>().progress.lock() {
        *progress = Some(payload.clone());
    }
    let _ = app.emit("local-mt-download-progress", payload);
}

pub fn status(app: &AppHandle, state: &LocalMtState) -> LocalMtStatus {
    let runtime_ready = Backend::get().is_some();
    let path = model_path(app);
    let model_ready = path.as_deref().is_ok_and(is_model_ready);
    let installing = state.installing.load(Ordering::Acquire);
    let ready = runtime_ready && model_ready;
    let message = match &path {
        _ if !runtime_ready => "当前 Android 安装包不含混元本地翻译引擎",
        Err(error) => error,
        _ if installing => "正在下载混元 Hy-MT3-1.8B 本地翻译模型…",
        _ if ready => "混元 Hy-MT3-1.8B 本地翻译已就绪",
        _ => "需下载混元 Hy-MT3-1.8B 离线模型（约 1.35 GB）",
    };
    LocalMtStatus {
        supported: runtime_ready,
        ready,
        installing,
        runtime_ready,
        model_ready,
        removable: path.as_deref().is_ok_and(model_is_removable),
        model_name: MODEL_DISPLAY_NAME.to_string(),
        message: message.to_string(),
        progress: state
            .progress
            .lock()
            .ok()
            .and_then(|progress| progress.clone()),
    }
}

async fn download_model(app: &AppHandle, staged: &Path) -> Result<(), String> {
    use reqwest::header::{CONTENT_RANGE, RANGE};

    if let Some(parent) = staged.parent() {
        std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    let mut received = staged.metadata().map_or(0, |metadata| metadata.len());
    if received == MODEL_SIZE {
        return Ok(());
    }
    if received > MODEL_SIZE {
        received = 0;
    }
    let client = reqwest::Client::builder()
        .connect_timeout(std::time::Duration::from_secs(15))
        .user_agent("Plip-LocalMT/1.0")
        .build()
        .map_err(|error| format!("创建混元模型下载客户端失败: {error}"))?;
    let mut request = client.get(MODEL_URL);
    if received > 0 {
        request = request.header(RANGE, format!("bytes={received}-"));
    }
    let mut response = request
        .send()
        .await
        .and_then(reqwest::Response::error_for_status)
        .map_err(|error| format!("下载混元翻译模型失败: {error}"))?;
    if response.status() == reqwest::StatusCode::PARTIAL_CONTENT {
        let expected_range = format!("bytes {received}-{}/{MODEL_SIZE}", MODEL_SIZE - 1);
        if response
            .headers()
            .get(CONTENT_RANGE)
            .and_then(|value| value.to_str().ok())
            != Some(expected_range.as_str())
        {
            return Err("混元翻译模型的续传范围错误".to_string());
        }
    } else {
        received = 0;
    }
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(received == 0)
        .append(received > 0)
        .open(staged)
        .map_err(|error| format!("无法写入混元翻译模型: {error}"))?;
    let publish_progress = |received| {
        let fraction = received as f32 / MODEL_SIZE as f32;
        emit_progress(
            app,
            "model",
            fraction * 0.98,
            &format!("正在下载混元翻译模型（{:.0}%）…", fraction * 100.0),
        );
    };
    publish_progress(received);
    let mut last_update = received;
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|error| format!("读取混元翻译模型下载失败: {error}"))?
    {
        received += chunk.len() as u64;
        if received > MODEL_SIZE {
            return Err("下载的混元翻译模型超出预期大小".to_string());
        }
        file.write_all(&chunk)
            .map_err(|error| format!("无法保存混元翻译模型: {error}"))?;
        if received - last_update >= 2 * 1024 * 1024 {
            publish_progress(received);
            last_update = received;
        }
    }
    if received != MODEL_SIZE {
        return Err("混元翻译模型下载未完成，请继续下载".to_string());
    }
    Ok(())
}

pub async fn install(
    app: AppHandle,
    state: tauri::State<'_, LocalMtState>,
) -> Result<LocalMtStatus, String> {
    Backend::get().ok_or_else(|| "当前 Android 安装包不含混元本地翻译引擎".to_string())?;
    let operation = Arc::clone(&state.model_access)
        .try_write_owned()
        .map_err(|_| MODEL_BUSY.to_string())?;
    let model = model_path(&app)?;
    if is_model_ready(&model) {
        return Ok(status(&app, &state));
    }

    // Keep the download and its exclusive lock alive independently of the invoking page.
    tauri::async_runtime::spawn(async move {
        let _operation = operation;
        let state = app.state::<LocalMtState>();
        state.installing.store(true, Ordering::Release);
        let installing = InstallGuard(&state.installing);
        emit_progress(&app, "prepare", 0.0, "正在准备下载混元翻译模型…");
        let staged = model.with_extension("part");
        let result = async {
            download_model(&app, &staged).await?;
            emit_progress(&app, "verify", 0.99, "正在校验混元翻译模型…");
            tauri::async_runtime::spawn_blocking(move || {
                validate_and_install_model(&staged, &model, MODEL_SIZE, MODEL_SHA256)
            })
            .await
            .map_err(|error| error.to_string())?
        }
        .await;
        drop(installing);
        if let Err(error) = result {
            emit_progress(&app, "error", 0.0, &error);
            return Err(error);
        }
        emit_progress(&app, "done", 1.0, "混元 Hy-MT3-1.8B 本地翻译模型安装完成");
        Ok(status(&app, &state))
    })
    .await
    .map_err(|error| error.to_string())?
}

pub async fn remove(
    app: AppHandle,
    state: tauri::State<'_, LocalMtState>,
) -> Result<LocalMtStatus, String> {
    let operation = Arc::clone(&state.model_access)
        .try_write_owned()
        .map_err(|_| MODEL_BUSY.to_string())?;
    let model = model_path(&app)?;
    let model_loaded = Arc::clone(&state.model_loaded);
    tauri::async_runtime::spawn_blocking(move || {
        let _operation = operation;
        unload_model(&model_loaded);
        remove_model_files(&model)
    })
    .await
    .map_err(|error| error.to_string())??;
    if let Ok(mut progress) = state.progress.lock() {
        *progress = None;
    }
    Ok(status(&app, &state))
}

pub async fn translate(
    app: AppHandle,
    state: tauri::State<'_, LocalMtState>,
    texts: Vec<String>,
    target_language: String,
) -> Result<Vec<String>, String> {
    if texts.is_empty() {
        return Ok(Vec::new());
    }
    let backend =
        Backend::get().ok_or_else(|| "当前 Android 安装包不含混元本地翻译引擎".to_string())?;
    let operation = Arc::clone(&state.model_access)
        .try_read_owned()
        .map_err(|_| MODEL_BUSY.to_string())?;
    // Cancel any pending idle unload while a translation batch is running.
    state.idle_generation.fetch_add(1, Ordering::AcqRel);
    let model = model_path(&app)?;
    if !is_model_ready(&model) {
        return Err("尚未下载混元 Hy-MT3-1.8B 模型".to_string());
    }
    if !state.model_loaded.load(Ordering::Acquire) {
        if let Some(available) = android_available_ram_bytes() {
            if available < MIN_AVAILABLE_RAM_BYTES {
                return Err(format!(
                    "设备可用内存不足（当前约 {} MB，混元本地翻译需至少 {} MB），请切换到「本地离线」或「在线翻译」",
                    available / (1024 * 1024),
                    MIN_AVAILABLE_RAM_BYTES / (1024 * 1024),
                ));
            }
        }
    }
    let model = CString::new(model.as_os_str().as_bytes()).map_err(|error| error.to_string())?;
    let model_loaded = Arc::clone(&state.model_loaded);
    let results: Vec<String> = tauri::async_runtime::spawn_blocking(move || -> Result<Vec<String>, String> {
        let _operation = operation;
        texts
            .into_iter()
            .map(|text| {
                let clean = text.trim();
                if clean.is_empty() {
                    Ok(String::new())
                } else {
                    let out = backend.translate(&model, &build_hy_mt_prompt(clean, &target_language))?;
                    model_loaded.store(true, Ordering::Release);
                    Ok(out)
                }
            })
            .collect()
    })
    .await
    .map_err(|error| error.to_string())??;

    // Release the ~1.35 GB llama.cpp model after idle inactivity, mirroring
    // IOSLocalMT.swift so switching to TTS or heavy books won't hit LMK.
    let gen = state.idle_generation.fetch_add(1, Ordering::AcqRel).wrapping_add(1);
    let idle_gen = Arc::clone(&state.idle_generation);
    let model_access = Arc::clone(&state.model_access);
    let loaded_flag = Arc::clone(&state.model_loaded);
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_secs(IDLE_UNLOAD_SECONDS)).await;
        if idle_gen.load(Ordering::Acquire) != gen {
            return;
        }
        if let Ok(_guard) = model_access.try_write() {
            if idle_gen.load(Ordering::Acquire) == gen && loaded_flag.load(Ordering::Acquire) {
                unload_model(&loaded_flag);
            }
        }
    });

    Ok(results)
}
