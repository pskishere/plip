use super::{
    build_hy_mt_prompt, model_is_removable, remove_model_files, validate_and_install_model,
    InstallGuard, LocalMtProgress, LocalMtStatus, MODEL_BUSY, MODEL_DISPLAY_NAME, MODEL_FILE_NAME,
};
use std::ffi::{c_char, CStr, CString};
use std::io;
use std::path::{Path, PathBuf};
use std::ptr;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::OwnedRwLockWriteGuard;

const MODEL_URL: &str = "https://huggingface.co/tencent/Hy-MT3-1.8B-GGUF/resolve/02969629feae5b30a9c084179517a5de188f8862/Hy-MT3-1.8B-Q4_K_M.gguf";
const MODEL_SIZE: u64 = 1_348_432_160;
const MODEL_SHA256: &str = "bae6e591103654ff43ef0de7d1492f6e6df1f955505f6bb2cc52e86fc399a942";
const UNSUPPORTED: &str = "当前设备暂不支持混元本地翻译模型";
const DOWNLOAD_PROGRESS_INTERVAL: u64 = 2 * 1024 * 1024;

extern "C" {
    fn plip_ios_local_mt_supported() -> bool;
    fn plip_ios_local_mt_exclude_from_backup(path: *const c_char) -> bool;
    fn plip_ios_local_mt_translate(
        path: *const c_char,
        prompt: *const c_char,
        error: *mut *mut c_char,
    ) -> *mut c_char;
    fn plip_ios_local_mt_free_string(value: *mut c_char);
    fn plip_ios_local_mt_shutdown();
}

#[derive(Default)]
pub struct LocalMtState {
    model_access: Arc<tokio::sync::RwLock<()>>,
    installing: AtomicBool,
    progress: Mutex<Option<LocalMtProgress>>,
}

impl LocalMtState {
    pub fn shutdown(&self) {
        unsafe { plip_ios_local_mt_shutdown() };
    }
}

fn model_path(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|base| base.join("local-mt").join("models").join(MODEL_FILE_NAME))
        .map_err(|error| format!("无法获取应用目录: {error}"))
}

fn model_ready(path: &Path) -> bool {
    std::fs::metadata(path).is_ok_and(|metadata| metadata.is_file() && metadata.len() == MODEL_SIZE)
}

fn path_for_bridge(path: &Path) -> Result<CString, String> {
    CString::new(path.as_os_str().as_encoded_bytes()).map_err(|_| "模型路径无效".to_string())
}

fn install_marker(model: &Path) -> PathBuf {
    model.with_extension("installing")
}

fn remove_install_marker(model: &Path) -> Result<(), String> {
    match std::fs::remove_file(install_marker(model)) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.to_string()),
    }
}

pub fn status(app: &AppHandle, state: &LocalMtState) -> LocalMtStatus {
    let supported = unsafe { plip_ios_local_mt_supported() };
    let path = model_path(app).ok();
    let installing = state.installing.load(Ordering::Acquire);
    let model_ready = path.as_deref().is_some_and(model_ready);
    let removable = path.as_deref().is_some_and(model_is_removable);
    let message = if !supported {
        UNSUPPORTED
    } else if installing {
        "正在下载混元 Hy-MT3-1.8B 本地翻译模型…"
    } else if model_ready {
        "混元 Hy-MT3-1.8B 本地翻译已就绪"
    } else {
        "需下载混元 Hy-MT3-1.8B 离线模型（约 1.35 GB）"
    };
    LocalMtStatus {
        supported,
        ready: supported && model_ready,
        installing,
        runtime_ready: supported,
        model_ready,
        removable,
        model_name: MODEL_DISPLAY_NAME.to_string(),
        message: message.to_string(),
        progress: state
            .progress
            .lock()
            .ok()
            .and_then(|progress| progress.clone()),
    }
}

fn emit_progress(app: &AppHandle, stage: &str, progress: f32, message: String) {
    let payload = LocalMtProgress {
        stage: stage.to_string(),
        progress,
        message,
    };
    let state = app.state::<LocalMtState>();
    if let Ok(mut progress) = state.progress.lock() {
        *progress = Some(payload.clone());
    }
    let _ = app.emit("local-mt-download-progress", payload);
}

async fn download_model(app: &AppHandle, path: &Path) -> Result<(), String> {
    let directory = path.parent().ok_or_else(|| "模型路径无效".to_string())?;
    std::fs::create_dir_all(directory).map_err(|error| error.to_string())?;
    let native_directory = path_for_bridge(directory)?;
    if !unsafe { plip_ios_local_mt_exclude_from_backup(native_directory.as_ptr()) } {
        return Err("无法配置混元模型存储目录".to_string());
    }

    std::fs::File::create(install_marker(path))
        .and_then(|marker| marker.sync_all())
        .map_err(|error| error.to_string())?;
    let download = path.with_extension("part");
    let progress_app = app.clone();
    let last_update = AtomicU64::new(0);
    crate::ios_model_downloads::download(MODEL_URL, &download, move |downloaded, _| {
        let interval = downloaded / DOWNLOAD_PROGRESS_INTERVAL;
        if interval <= last_update.fetch_max(interval, Ordering::Relaxed) {
            return;
        }
        emit_progress(
            &progress_app,
            "model",
            (downloaded as f32 / MODEL_SIZE as f32).min(0.98),
            format!(
                "正在下载混元翻译模型（{} / {} MB）…",
                downloaded / 1_000_000,
                MODEL_SIZE / 1_000_000
            ),
        );
    })
    .await
    .map_err(|error| format!("下载混元翻译模型失败: {error}"))?;

    let _activity = crate::ios_model_downloads::InstallationActivity::begin();
    emit_progress(app, "verify", 0.99, "正在校验混元翻译模型…".to_string());
    let model = path.to_owned();
    tauri::async_runtime::spawn_blocking(move || {
        validate_and_install_model(&download, &model, MODEL_SIZE, MODEL_SHA256)
    })
    .await
    .map_err(|error| format!("无法校验混元翻译模型: {error}"))?
}

async fn install_with_lock(
    app: &AppHandle,
    state: &LocalMtState,
    path: &Path,
    _operation: OwnedRwLockWriteGuard<()>,
) -> Result<LocalMtStatus, String> {
    state.installing.store(true, Ordering::Release);
    let guard = InstallGuard(&state.installing);
    let result = if model_ready(path) {
        Ok(())
    } else {
        emit_progress(app, "prepare", 0.0, "正在准备下载混元翻译模型…".to_string());
        download_model(app, path).await
    };
    let cleanup = remove_install_marker(path);
    drop(guard);
    match result.and(cleanup) {
        Ok(()) => {
            emit_progress(
                app,
                "done",
                1.0,
                "混元 Hy-MT3-1.8B 本地翻译模型安装完成".to_string(),
            );
            Ok(status(app, state))
        }
        Err(error) => {
            emit_progress(app, "error", 0.0, error.clone());
            Err(error)
        }
    }
}

pub async fn install(
    app: AppHandle,
    state: tauri::State<'_, LocalMtState>,
) -> Result<LocalMtStatus, String> {
    if !unsafe { plip_ios_local_mt_supported() } {
        return Err(UNSUPPORTED.to_string());
    }
    let path = model_path(&app)?;
    let operation = Arc::clone(&state.model_access)
        .try_write_owned()
        .map_err(|_| MODEL_BUSY.to_string())?;
    install_with_lock(&app, &state, &path, operation).await
}

pub(crate) fn resume_ios_download(app: &AppHandle) {
    let Ok(path) = model_path(app) else { return };
    if !install_marker(&path).is_file() || !unsafe { plip_ios_local_mt_supported() } {
        return;
    }
    let app = app.clone();
    let state = app.state::<LocalMtState>();
    let Ok(operation) = Arc::clone(&state.model_access).try_write_owned() else {
        return;
    };
    state.installing.store(true, Ordering::Release);
    tauri::async_runtime::spawn(async move {
        let state = app.state::<LocalMtState>();
        let _ = install_with_lock(&app, &state, &path, operation).await;
    });
}

pub async fn remove(
    app: AppHandle,
    state: tauri::State<'_, LocalMtState>,
) -> Result<LocalMtStatus, String> {
    let operation = Arc::clone(&state.model_access)
        .try_write_owned()
        .map_err(|_| MODEL_BUSY.to_string())?;
    let path = model_path(&app)?;
    let _operation = tauri::async_runtime::spawn_blocking(move || {
        unsafe { plip_ios_local_mt_shutdown() };
        remove_model_files(&path)?;
        remove_install_marker(&path)?;
        Ok::<_, String>(operation)
    })
    .await
    .map_err(|error| format!("删除混元翻译模型失败: {error}"))??;
    if let Ok(mut progress) = state.progress.lock() {
        *progress = None;
    }
    Ok(status(&app, &state))
}

fn take_bridge_string(value: *mut c_char) -> Option<String> {
    if value.is_null() {
        return None;
    }
    let string = unsafe { CStr::from_ptr(value) }
        .to_string_lossy()
        .into_owned();
    unsafe { plip_ios_local_mt_free_string(value) };
    Some(string)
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
    if !unsafe { plip_ios_local_mt_supported() } {
        return Err(UNSUPPORTED.to_string());
    }
    let operation = Arc::clone(&state.model_access)
        .try_read_owned()
        .map_err(|_| MODEL_BUSY.to_string())?;
    let path = model_path(&app)?;
    if !model_ready(&path) {
        return Err("尚未下载混元 Hy-MT3-1.8B 模型".to_string());
    }
    let path = path_for_bridge(&path)?;
    tauri::async_runtime::spawn_blocking(move || {
        let _operation = operation;
        texts
            .into_iter()
            .map(|text| {
                let clean = text.trim();
                if clean.is_empty() {
                    return Ok(String::new());
                }
                let prompt =
                    CString::new(build_hy_mt_prompt(clean, &target_language).replace('\0', ""))
                        .map_err(|_| "混元本地翻译文本无效".to_string())?;
                let mut error = ptr::null_mut();
                let output = unsafe {
                    plip_ios_local_mt_translate(path.as_ptr(), prompt.as_ptr(), &mut error)
                };
                let error = take_bridge_string(error);
                let output = take_bridge_string(output).unwrap_or_default();
                let output = output.trim();
                if output.is_empty() {
                    return Err(error.unwrap_or_else(|| "混元本地翻译返回空结果".to_string()));
                }
                Ok(output.to_string())
            })
            .collect()
    })
    .await
    .map_err(|error| format!("混元本地翻译任务失败: {error}"))?
}
