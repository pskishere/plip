use super::{
    build_hy_mt_prompt, model_is_removable, remove_model_files,
    InstallGuard, LocalMtProgress, LocalMtStatus, LOCAL_MT_CANCELLED, MODEL_BUSY,
    MODEL_DISPLAY_NAME, MODEL_FILE_NAME, MODEL_SIZE,
};
use std::{
    collections::{HashMap, VecDeque},
    ffi::{c_char, c_int, c_void, CStr, CString},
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
type NativeInterrupt = unsafe extern "C" fn();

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
    interrupt: Option<NativeInterrupt>,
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
                    let interrupt = dlsym(library, c"plip_local_mt_interrupt".as_ptr());
                    let interrupt = if interrupt.is_null() {
                        None
                    } else {
                        Some(std::mem::transmute::<*mut c_void, NativeInterrupt>(
                            interrupt,
                        ))
                    };
                    // The packaged library keeps these C symbols loaded for this process.
                    Some(Self {
                        translate: std::mem::transmute::<*mut c_void, NativeTranslate>(translate),
                        free: std::mem::transmute::<*mut c_void, NativeFree>(free),
                        unload: std::mem::transmute::<*mut c_void, NativeUnload>(unload),
                        interrupt,
                    })
                }
            })
            .as_ref()
    }

    fn interrupt(&self) {
        if let Some(interrupt) = self.interrupt {
            unsafe { interrupt() };
        }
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
    next_request_id: AtomicU64,
    active_requests: Arc<Mutex<HashMap<String, Arc<AtomicBool>>>>,
    recently_cancelled: Mutex<VecDeque<String>>,
    progress: Mutex<Option<LocalMtProgress>>,
}

impl LocalMtState {
    pub fn shutdown(&self) {
        if let Ok(active) = self.active_requests.lock() {
            for flag in active.values() {
                flag.store(true, Ordering::Release);
            }
        }
        if let Some(backend) = Backend::get() {
            backend.interrupt();
        }
        // An in-flight request keeps its own model access guard.
        if let Ok(_operation) = self.model_access.try_write() {
            unload_model(&self.model_loaded);
        }
    }
}

pub fn cancel(state: &LocalMtState, request_id: Option<String>, unload: bool) {
    let mut signalled = false;
    if let Some(id) = request_id {
        if let Ok(active) = state.active_requests.lock() {
            if let Some(flag) = active.get(&id) {
                flag.store(true, Ordering::Release);
                signalled = true;
            }
        }
        if !signalled {
            if let Ok(mut recent) = state.recently_cancelled.lock() {
                if !recent.contains(&id) {
                    if recent.len() >= 32 {
                        recent.pop_front();
                    }
                    recent.push_back(id);
                }
            }
        }
    } else if let Ok(active) = state.active_requests.lock() {
        for flag in active.values() {
            flag.store(true, Ordering::Release);
            signalled = true;
        }
    }
    if signalled {
        if let Some(backend) = Backend::get() {
            backend.interrupt();
        }
    }
    if unload {
        let gen = state
            .idle_generation
            .fetch_add(1, Ordering::AcqRel)
            .wrapping_add(1);
        if let Ok(_guard) = state.model_access.try_write() {
            unload_model(&state.model_loaded);
        } else {
            let idle_gen = Arc::clone(&state.idle_generation);
            let model_access = Arc::clone(&state.model_access);
            let active_requests = Arc::clone(&state.active_requests);
            let loaded_flag = Arc::clone(&state.model_loaded);
            tauri::async_runtime::spawn(async move {
                for _ in 0..24 {
                    if idle_gen.load(Ordering::Acquire) != gen {
                        return;
                    }
                    let has_active = active_requests
                        .lock()
                        .map(|m| !m.is_empty())
                        .unwrap_or(false);
                    if !has_active {
                        if let Ok(_guard) = model_access.try_write() {
                            let still_empty = active_requests
                                .lock()
                                .map(|m| m.is_empty())
                                .unwrap_or(false);
                            if still_empty && idle_gen.load(Ordering::Acquire) == gen {
                                unload_model(&loaded_flag);
                            }
                            return;
                        }
                    }
                    tokio::time::sleep(Duration::from_millis(50)).await;
                }
            });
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
        _ if !runtime_ready => "当前版本不含离线高精度翻译",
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

pub async fn install(
    app: AppHandle,
    state: tauri::State<'_, LocalMtState>,
) -> Result<LocalMtStatus, String> {
    Backend::get().ok_or_else(|| "当前版本不含离线高精度翻译".to_string())?;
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
        let spec = crate::download_progress::DownloadSpec::new(
            "腾讯混元 Hy-MT3-1.8B (Q4_K_M)",
            "model",
            0.0,
            0.99,
        );
        let result = crate::model_download::download_verified_asset(
            &app,
            &crate::model_download::ASSET_HY_MT3_Q4,
            &model,
            &spec,
            |frac, message| emit_progress(&app, "model", frac, message),
        )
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

fn schedule_idle_unload(state: &LocalMtState, active_gen: u64) {
    if state.idle_generation.load(Ordering::Acquire) != active_gen {
        return;
    }
    if !state.model_loaded.load(Ordering::Acquire) {
        return;
    }
    let gen = state
        .idle_generation
        .fetch_add(1, Ordering::AcqRel)
        .wrapping_add(1);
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
}

pub async fn translate(
    app: AppHandle,
    state: tauri::State<'_, LocalMtState>,
    texts: Vec<String>,
    target_language: String,
    request_id: Option<String>,
) -> Result<Vec<String>, String> {
    if texts.is_empty() {
        return Ok(Vec::new());
    }
    let backend =
        Backend::get().ok_or_else(|| "当前版本不含离线高精度翻译".to_string())?;
    let req_id = match request_id.filter(|id| !id.trim().is_empty()) {
        Some(id) => {
            if let Ok(mut recent) = state.recently_cancelled.lock() {
                if let Some(pos) = recent.iter().position(|item| item == &id) {
                    recent.remove(pos);
                    return Err(LOCAL_MT_CANCELLED.to_string());
                }
            }
            id
        }
        None => format!(
            "local-mt-android-{}",
            state.next_request_id.fetch_add(1, Ordering::Relaxed)
        ),
    };
    let cancel_flag = Arc::new(AtomicBool::new(false));
    if let Ok(mut active) = state.active_requests.lock() {
        active.insert(req_id.clone(), Arc::clone(&cancel_flag));
    }
    struct ActiveGuard {
        id: String,
        active: Arc<Mutex<HashMap<String, Arc<AtomicBool>>>>,
    }
    impl Drop for ActiveGuard {
        fn drop(&mut self) {
            if let Ok(mut map) = self.active.lock() {
                map.remove(&self.id);
            }
        }
    }
    let _active_guard = ActiveGuard {
        id: req_id,
        active: Arc::clone(&state.active_requests),
    };
    let operation = Arc::clone(&state.model_access)
        .try_read_owned()
        .map_err(|_| MODEL_BUSY.to_string())?;
    // Cancel any pending idle unload while a translation batch is running.
    let active_gen = state
        .idle_generation
        .fetch_add(1, Ordering::AcqRel)
        .wrapping_add(1);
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
    let cancel_flag = Arc::clone(&cancel_flag);
    let result: Result<Vec<String>, String> = tauri::async_runtime::spawn_blocking(move || -> Result<Vec<String>, String> {
        let _operation = operation;
        texts
            .into_iter()
            .map(|text| {
                if cancel_flag.load(Ordering::Acquire) {
                    return Err(LOCAL_MT_CANCELLED.to_string());
                }
                let clean = text.trim();
                if clean.is_empty() {
                    Ok(String::new())
                } else {
                    match backend.translate(&model, &build_hy_mt_prompt(clean, &target_language)) {
                        Ok(out) => {
                            model_loaded.store(true, Ordering::Release);
                            if cancel_flag.load(Ordering::Acquire) {
                                return Err(LOCAL_MT_CANCELLED.to_string());
                            }
                            Ok(out)
                        }
                        Err(error) => {
                            if error == LOCAL_MT_CANCELLED || cancel_flag.load(Ordering::Acquire) {
                                model_loaded.store(true, Ordering::Release);
                                return Err(LOCAL_MT_CANCELLED.to_string());
                            }
                            Err(error)
                        }
                    }
                }
            })
            .collect()
    })
    .await
    .map_err(|error| error.to_string())?;

    // Release the ~1.35 GB llama.cpp model after idle inactivity, mirroring
    // IOSLocalMT.swift so switching to TTS or heavy books won't hit LMK.
    schedule_idle_unload(&state, active_gen);

    result
}
