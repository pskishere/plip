use super::{
    build_hy_mt_prompt, model_is_removable, remove_model_files, validate_and_install_model,
    InstallGuard, LocalMtProgress, LocalMtStatus, LOCAL_MT_CANCELLED, MODEL_BUSY,
    MODEL_DISPLAY_NAME, MODEL_FILE_NAME,
};
use std::collections::{HashMap, VecDeque};
use std::ffi::{c_char, CStr, CString};
use std::io;
use std::path::{Path, PathBuf};
use std::ptr;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::OwnedRwLockWriteGuard;

const MODEL_SIZE: u64 = crate::model_download::ASSET_HY_MT3_Q4.size;
const MODEL_SHA256: &str = crate::model_download::ASSET_HY_MT3_Q4.sha256;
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
    fn plip_ios_local_mt_interrupt();
    fn plip_ios_local_mt_shutdown();
}

#[derive(Default)]
pub struct LocalMtState {
    model_access: Arc<tokio::sync::RwLock<()>>,
    installing: AtomicBool,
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
        unsafe { plip_ios_local_mt_shutdown() };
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
        // Abort any in-flight llama.cpp prefill/decode loop immediately even when
        // `unload == false`, so page turns free the serial queue while keeping
        // the 1.35 GB model session warm.
        unsafe { plip_ios_local_mt_interrupt() };
    }
    if unload {
        if let Ok(_guard) = state.model_access.try_write() {
            unsafe { plip_ios_local_mt_shutdown() };
        } else {
            let model_access = Arc::clone(&state.model_access);
            let active_requests = Arc::clone(&state.active_requests);
            tauri::async_runtime::spawn(async move {
                for _ in 0..24 {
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
                            if still_empty {
                                unsafe { plip_ios_local_mt_shutdown() };
                            }
                            return;
                        }
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                }
            });
        }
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
    let candidates =
        crate::model_download::resolve_candidates(app, &crate::model_download::ASSET_HY_MT3_Q4)
            .await;
    let mut last_error = "下载混元翻译模型失败：没有可用的下载源".to_string();

    for (idx, candidate) in candidates.iter().enumerate() {
        if idx > 0 {
            let _ = std::fs::remove_file(download.with_extension("part.resume"));
            emit_progress(
                app,
                "model",
                0.0,
                "正在切换混元翻译模型下载线路…".to_string(),
            );
        }
        let progress_app = app.clone();
        let last_update = AtomicU64::new(0);
        if let Err(error) =
            crate::ios_model_downloads::download(&candidate.url, &download, move |downloaded, _| {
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
        {
            last_error = format!("下载混元翻译模型失败: {error}");
            if idx == 0 {
                crate::model_download::invalidate_probe_cache();
            }
            continue;
        }

        let _activity = crate::ios_model_downloads::InstallationActivity::begin();
        emit_progress(app, "verify", 0.99, "正在校验混元翻译模型…".to_string());
        let download_for_check = download.clone();
        let model = path.to_owned();
        match tauri::async_runtime::spawn_blocking(move || {
            validate_and_install_model(&download_for_check, &model, MODEL_SIZE, MODEL_SHA256)
        })
        .await
        .map_err(|error| format!("无法校验混元翻译模型: {error}"))?
        {
            Ok(()) => return Ok(()),
            Err(error) => {
                last_error = error;
                let _ = std::fs::remove_file(download.with_extension("part.resume"));
                crate::model_download::invalidate_probe_cache();
            }
        }
    }

    Err(last_error)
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
    request_id: Option<String>,
) -> Result<Vec<String>, String> {
    if texts.is_empty() {
        return Ok(Vec::new());
    }
    if !unsafe { plip_ios_local_mt_supported() } {
        return Err(UNSUPPORTED.to_string());
    }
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
            "local-mt-ios-{}",
            state.next_request_id.fetch_add(1, Ordering::Relaxed)
        ),
    };
    let cancel_flag = Arc::new(AtomicBool::new(false));
    if let Ok(mut active) = state.active_requests.lock() {
        active.insert(req_id.clone(), Arc::clone(&cancel_flag));
    }
    let active_requests = Arc::clone(&state.active_requests);
    let operation = Arc::clone(&state.model_access)
        .try_read_owned()
        .map_err(|_| {
            if let Ok(mut active) = active_requests.lock() {
                active.remove(&req_id);
            }
            MODEL_BUSY.to_string()
        })?;
    let path = match model_path(&app) {
        Ok(p) => p,
        Err(e) => {
            if let Ok(mut active) = active_requests.lock() {
                active.remove(&req_id);
            }
            return Err(e);
        }
    };
    if !model_ready(&path) {
        if let Ok(mut active) = active_requests.lock() {
            active.remove(&req_id);
        }
        return Err("尚未下载混元 Hy-MT3-1.8B 模型".to_string());
    }
    let path = match path_for_bridge(&path) {
        Ok(p) => p,
        Err(e) => {
            if let Ok(mut active) = active_requests.lock() {
                active.remove(&req_id);
            }
            return Err(e);
        }
    };
    let res = tauri::async_runtime::spawn_blocking(move || {
        let _operation = operation;
        texts
            .into_iter()
            .map(|text| {
                if cancel_flag.load(Ordering::Acquire) {
                    return Err(LOCAL_MT_CANCELLED.to_string());
                }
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
                if cancel_flag.load(Ordering::Acquire) {
                    return Err(LOCAL_MT_CANCELLED.to_string());
                }
                if output.is_empty() {
                    return Err(error.unwrap_or_else(|| "混元本地翻译返回空结果".to_string()));
                }
                Ok(output.to_string())
            })
            .collect()
    })
    .await
    .map_err(|error| format!("混元本地翻译任务失败: {error}"));
    if let Ok(mut active) = active_requests.lock() {
        active.remove(&req_id);
    }
    res?
}
