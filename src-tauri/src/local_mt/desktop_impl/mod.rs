mod server;

#[cfg(target_os = "macos")]
pub use server::cleanup_orphaned_server;
#[cfg(all(test, target_os = "macos"))]
pub(crate) use server::parse_pid_file;
pub use server::translate;

#[cfg(target_os = "windows")]
use super::windows_runtime;
#[cfg(target_os = "windows")]
use super::MODEL_SIZE;
use super::{
    model_is_removable, remove_model_files, InstallGuard, LocalMtProgress, LocalMtStatus,
    MODEL_BUSY, MODEL_DISPLAY_NAME, MODEL_FILE_NAME,
};
use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::process::{Child, Command};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::watch;

#[cfg(target_os = "macos")]
fn runtime_asset() -> &'static crate::model_download::AssetSpec {
    #[cfg(target_arch = "aarch64")]
    {
        &crate::model_download::ASSET_LLAMA_MACOS_ARM64
    }
    #[cfg(not(target_arch = "aarch64"))]
    {
        &crate::model_download::ASSET_LLAMA_MACOS_X64
    }
}

#[derive(Clone)]
pub(super) struct ServerEndpoint {
    pub(super) port: u16,
    pub(super) api_key: String,
}

pub(super) struct RunningServer {
    pub(super) child: Child,
    pub(super) endpoint: ServerEndpoint,
    #[cfg(target_os = "macos")]
    pub(super) pid_file: PathBuf,
    #[cfg(target_os = "windows")]
    pub(super) _job: std::os::windows::io::OwnedHandle,
}

impl Drop for RunningServer {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        #[cfg(target_os = "macos")]
        let _ = std::fs::remove_file(&self.pid_file);
    }
}

/// Stop the idle `llama-server` child process on desktop after 2 minutes of
/// inactivity to reclaim ~1.4–2.0 GB of RAM while keeping active reading instant.
pub(super) const DESKTOP_IDLE_UNLOAD_SECS: u64 = 120;
const RECENT_CANCEL_LIMIT: usize = 32;

/// Number of concurrent inference slots for `llama-server`.
/// On Apple Silicon (Metal GPU), single-slot decode of a 1.8B Q4 model is
/// memory-bandwidth bound; running 4 slots with continuous batching reads
/// weights once per step across multiple paragraphs for ~2.5–4x throughput.
pub(crate) fn desktop_parallel_slots() -> usize {
    #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
    {
        4
    }
    #[cfg(not(all(target_os = "macos", target_arch = "aarch64")))]
    {
        1
    }
}

pub(crate) fn desktop_ctx_size(parallel_slots: usize) -> usize {
    if parallel_slots > 1 {
        // Shared across all slots via `--kv-unified`: 3072 tokens/slot on
        // average easily covers even four concurrent max-length chunks.
        parallel_slots * 3072
    } else {
        4096
    }
}

pub(crate) fn max_tokens_for_text(text: &str) -> u32 {
    // Leave generous room (4x char count, floor 512, ceiling 2048) for
    // Classical Chinese -> modern baihua or CJK -> European expansion while
    // preventing runaway generation loops on short titles/lines.
    let chars = text.chars().count();
    (chars.saturating_mul(4)).clamp(512, 2048) as u32
}

pub struct LocalMtState {
    pub(super) server: Arc<Mutex<Option<RunningServer>>>,
    pub(super) start_lock: Arc<tokio::sync::Mutex<()>>,
    pub(super) model_access: Arc<tokio::sync::RwLock<()>>,
    installing: AtomicBool,
    pub(super) idle_generation: Arc<AtomicU64>,
    pub(super) next_request_id: AtomicU64,
    pub(super) active_requests: Arc<Mutex<HashMap<String, watch::Sender<bool>>>>,
    pub(super) recently_cancelled: Mutex<VecDeque<String>>,
    progress: Mutex<Option<LocalMtProgress>>,
}

impl Default for LocalMtState {
    fn default() -> Self {
        Self {
            server: Arc::new(Mutex::new(None)),
            start_lock: Arc::new(tokio::sync::Mutex::new(())),
            model_access: Arc::new(tokio::sync::RwLock::new(())),
            installing: AtomicBool::new(false),
            idle_generation: Arc::new(AtomicU64::new(0)),
            next_request_id: AtomicU64::new(1),
            active_requests: Arc::new(Mutex::new(HashMap::new())),
            recently_cancelled: Mutex::new(VecDeque::new()),
            progress: Mutex::new(None),
        }
    }
}

pub(super) struct ActiveRequestGuard {
    pub(super) id: String,
    pub(super) active_requests: Arc<Mutex<HashMap<String, watch::Sender<bool>>>>,
}

impl Drop for ActiveRequestGuard {
    fn drop(&mut self) {
        if let Ok(mut active) = self.active_requests.lock() {
            active.remove(&self.id);
        }
    }
}

pub(super) async fn wait_cancelled(rx: &mut watch::Receiver<bool>) {
    if *rx.borrow() {
        return;
    }
    while rx.changed().await.is_ok() {
        if *rx.borrow() {
            return;
        }
    }
    std::future::pending::<()>().await;
}

pub(super) fn kill_server(server: &Mutex<Option<RunningServer>>) {
    if let Ok(mut guard) = server.lock() {
        // Dropping `RunningServer` kills/reaps the child and removes its PID file.
        let _ = guard.take();
    }
}

impl Drop for LocalMtState {
    fn drop(&mut self) {
        self.shutdown();
    }
}

impl LocalMtState {
    pub fn shutdown(&self) {
        if let Ok(active) = self.active_requests.lock() {
            for tx in active.values() {
                let _ = tx.send(true);
            }
        }
        kill_server(&self.server);
    }

    /// Stop the resident `llama-server` process if no translation is running.
    pub fn release_if_idle(&self) {
        if let Ok(_guard) = self.model_access.try_write() {
            kill_server(&self.server);
        }
    }
}

pub fn cancel(state: &LocalMtState, request_id: Option<String>, unload: bool) {
    if let Some(id) = request_id {
        let mut signalled = false;
        if let Ok(active) = state.active_requests.lock() {
            if let Some(tx) = active.get(&id) {
                let _ = tx.send(true);
                signalled = true;
            }
        }
        if !signalled {
            if let Ok(mut recent) = state.recently_cancelled.lock() {
                if !recent.contains(&id) {
                    if recent.len() >= RECENT_CANCEL_LIMIT {
                        recent.pop_front();
                    }
                    recent.push_back(id);
                }
            }
        }
    } else if let Ok(active) = state.active_requests.lock() {
        for tx in active.values() {
            let _ = tx.send(true);
        }
    }

    if unload {
        let gen = state
            .idle_generation
            .fetch_add(1, Ordering::AcqRel)
            .wrapping_add(1);
        let idle_gen = Arc::clone(&state.idle_generation);
        let model_access = Arc::clone(&state.model_access);
        let active_requests = Arc::clone(&state.active_requests);
        let server = Arc::clone(&state.server);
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
                            kill_server(&server);
                        }
                        return;
                    }
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        });
    }
}

pub(super) fn base_dir(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_data_dir()
        .map_err(|e| format!("无法获取应用目录: {e}"))?
        .join("local-mt"))
}

pub(super) fn model_path(base: &Path) -> PathBuf {
    base.join("models").join(MODEL_FILE_NAME)
}

#[cfg(target_os = "macos")]
pub(super) fn find_llama_server(base: &Path) -> Option<PathBuf> {
    // Only the runtime the app installs itself: a llama-server that
    // happens to be installed on the machine is never picked up, so the
    // behaviour does not depend on the environment.
    let candidates = [
        base.join("runtime/llama-server"),
        base.join("runtime/bin/llama-server"),
        base.join("runtime/build/bin/llama-server"),
    ];
    candidates.into_iter().find(|cand| cand.is_file())
}

#[cfg(target_os = "windows")]
use super::windows_runtime::find_llama_server;

pub(super) fn is_model_ready(base: &Path) -> bool {
    std::fs::metadata(model_path(base)).is_ok_and(|metadata| {
        #[cfg(target_os = "windows")]
        let valid_size = metadata.len() == MODEL_SIZE;
        #[cfg(target_os = "macos")]
        let valid_size = metadata.len() > 100 * 1024 * 1024;
        metadata.is_file() && valid_size
    })
}

fn emit_progress(app: &AppHandle, stage: &str, progress: f32, message: &str) {
    let payload = LocalMtProgress {
        stage: stage.to_string(),
        progress: progress.clamp(0.0, 1.0),
        message: message.to_string(),
    };
    let state = app.state::<LocalMtState>();
    if let Ok(mut progress) = state.progress.lock() {
        *progress = Some(payload.clone());
    }
    let _ = app.emit("local-mt-download-progress", payload);
}

async fn download_verified(
    app: &AppHandle,
    asset: &crate::model_download::AssetSpec,
    dest: &Path,
    spec: &crate::download_progress::DownloadSpec<'_>,
) -> Result<(), String> {
    let stage = spec.stage;
    crate::model_download::download_verified_asset(app, asset, dest, spec, |frac, message| {
        emit_progress(app, stage, frac, message)
    })
    .await
}

#[cfg(target_os = "macos")]
async fn install_macos_runtime(app: &AppHandle, base: &Path) -> Result<(), String> {
    let archive = base.join("llama-runtime.tar.gz");
    download_verified(
        app,
        runtime_asset(),
        &archive,
        &crate::download_progress::DownloadSpec::new(
            "llama.cpp Metal 推理引擎",
            "runtime",
            0.0,
            0.06,
        ),
    )
    .await?;
    emit_progress(app, "runtime", 0.07, "正在解压推理引擎…");
    let runtime_dir = base.join("runtime");
    tauri::async_runtime::spawn_blocking(move || {
        let _ = std::fs::remove_dir_all(&runtime_dir);
        std::fs::create_dir_all(&runtime_dir).map_err(|e| e.to_string())?;
        let out = Command::new("/usr/bin/tar")
            .arg("-xzf")
            .arg(&archive)
            .arg("-C")
            .arg(&runtime_dir)
            .arg("--strip-components=1")
            .output()
            .map_err(|e| format!("解压 llama.cpp 失败: {e}"))?;
        let _ = std::fs::remove_file(&archive);
        if !out.status.success() {
            return Err(format!(
                "解压 llama.cpp 失败: {}",
                String::from_utf8_lossy(&out.stderr)
            ));
        }
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(target_os = "windows")]
async fn install_windows_runtime(app: &AppHandle, base: &Path) -> Result<(), String> {
    let asset = windows_runtime::asset_spec();
    let archive = base.join("llama-runtime.zip");
    download_verified(
        app,
        asset,
        &archive,
        &crate::download_progress::DownloadSpec::new(
            "llama.cpp CPU 推理引擎",
            "runtime",
            0.0,
            0.06,
        ),
    )
    .await?;
    emit_progress(app, "runtime", 0.07, "正在校验并解压推理引擎…");
    let base = base.to_path_buf();
    let sha256 = asset.sha256;
    tauri::async_runtime::spawn_blocking(move || {
        let result = windows_runtime::install_archive(&archive, &base, sha256);
        let _ = std::fs::remove_file(archive);
        result
    })
    .await
    .map_err(|error| error.to_string())?
}

pub fn status(app: &AppHandle, state: &LocalMtState) -> LocalMtStatus {
    let base = match base_dir(app) {
        Ok(b) => b,
        Err(e) => {
            return LocalMtStatus {
                supported: true,
                ready: false,
                installing: false,
                runtime_ready: false,
                model_ready: false,
                removable: false,
                model_name: MODEL_DISPLAY_NAME.to_string(),
                message: e,
                progress: None,
            };
        }
    };
    let runtime_ready = find_llama_server(&base).is_some();
    let model_ready = is_model_ready(&base);
    let removable = model_is_removable(&model_path(&base));
    let installing = state.installing.load(Ordering::Acquire);
    let ready = runtime_ready && model_ready;
    let message = if installing {
        "正在下载混元 Hy-MT3-1.8B 本地翻译模型…"
    } else if ready {
        "混元 Hy-MT3-1.8B 本地翻译已就绪"
    } else {
        "需下载混元 Hy-MT3-1.8B 离线模型（约 1.26 GB）"
    };
    LocalMtStatus {
        supported: true,
        ready,
        installing,
        runtime_ready,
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

pub async fn install(
    app: AppHandle,
    state: tauri::State<'_, LocalMtState>,
) -> Result<LocalMtStatus, String> {
    let _operation = state
        .model_access
        .try_write()
        .map_err(|_| MODEL_BUSY.to_string())?;
    state.installing.store(true, Ordering::Release);
    let installing = InstallGuard(&state.installing);
    emit_progress(&app, "prepare", 0.0, "正在准备下载混元翻译模型…");

    let result: Result<(), String> = async {
        let base = base_dir(&app)?;
        std::fs::create_dir_all(base.join("runtime")).map_err(|e| e.to_string())?;
        std::fs::create_dir_all(base.join("models")).map_err(|e| e.to_string())?;

        if find_llama_server(&base).is_none() {
            #[cfg(target_os = "macos")]
            install_macos_runtime(&app, &base).await?;
            #[cfg(target_os = "windows")]
            install_windows_runtime(&app, &base).await?;
        }

        if !is_model_ready(&base) {
            let mpath = model_path(&base);
            download_verified(
                &app,
                &crate::model_download::ASSET_HY_MT3_Q4,
                &mpath,
                &crate::download_progress::DownloadSpec::new(
                    "腾讯混元 Hy-MT3-1.8B (Q4_K_M)",
                    "model",
                    0.08,
                    0.91,
                ),
            )
            .await?;
        }

        state.shutdown();
        Ok(())
    }
    .await;

    drop(installing);
    if let Err(error) = result {
        emit_progress(&app, "error", 0.0, &error);
        return Err(error);
    }
    emit_progress(&app, "done", 1.0, "混元 Hy-MT3-1.8B 本地翻译模型安装完成");
    Ok(status(&app, &state))
}

pub async fn remove(
    app: AppHandle,
    state: tauri::State<'_, LocalMtState>,
) -> Result<LocalMtStatus, String> {
    let _operation = state
        .model_access
        .try_write()
        .map_err(|_| MODEL_BUSY.to_string())?;
    let path = model_path(&base_dir(&app)?);
    state.shutdown();
    remove_model_files(&path)?;
    if let Ok(mut progress) = state.progress.lock() {
        *progress = None;
    }
    Ok(status(&app, &state))
}

