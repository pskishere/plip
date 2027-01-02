mod discovery;
mod vectors;

pub(crate) use discovery::{discover_gguf_models, discover_llama_server, validate_model_name};
pub(crate) use vectors::embed_texts_via_endpoint;
#[cfg(test)]
pub(crate) use vectors::{l2_normalize_in_place, parse_openai_embeddings_response};

use discovery::resolve_model;
use vectors::{loopback_client, spawn_and_wait_server};

use super::{LocalEmbedResponse, LocalEmbedStatus};
use std::path::PathBuf;
use std::process::Child;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Manager};
use tokio::sync::{RwLock, RwLockWriteGuard};

#[cfg(target_os = "windows")]
pub(super) const LLAMA_SERVER_BIN: &str = "llama-server.exe";
#[cfg(not(target_os = "windows"))]
const LLAMA_SERVER_BIN: &str = "llama-server";

/// Minimum valid GGUF model size (> 1 MiB) to skip empty or tiny stub files.
pub(super) const MIN_GGUF_BYTES: u64 = 1024 * 1024;
/// Maximum character count sent per input text to protect context limits.
pub(super) const MAX_TEXT_CHARS: usize = 2000;
/// Maximum texts per `/v1/embeddings` HTTP request to prevent OOM spikes.
pub(super) const EMBED_BATCH_SIZE: usize = 16;
/// Reap idle `llama-server` child process after 2 minutes without requests.
const IDLE_TIMEOUT_MS: u64 = 120_000;
/// Idle reaper poll interval.
const IDLE_REAPER_POLL_SECS: u64 = 10;
/// Startup `/health` polling interval and attempt cap (45s max).
pub(super) const HEALTH_POLL_INTERVAL_MS: u64 = 100;
pub(super) const HEALTH_MAX_ATTEMPTS: usize = 450;
/// Maximum allowed length for a model filename override.
pub(super) const MAX_MODEL_NAME_LEN: usize = 255;

/// Preferred embedding model families ordered by priority.
pub(super) const PREFERRED_EMBED_MODELS: &[&str] = &[
    "bge-m3",
    "bge-small",
    "bge-base",
    "nomic-embed",
    "gte",
    "e5",
    "snowflake-arctic-embed",
    "qwen3-embedding",
];

#[derive(Clone)]
pub(super) struct ServerEndpoint {
    pub(super) port: u16,
    pub(super) api_key: String,
}

pub(super) struct RunningServer {
    pub(super) child: Child,
    pub(super) pid: u32,
    pub(super) endpoint: ServerEndpoint,
    pub(super) model_name: String,
    pub(super) model_path: PathBuf,
    #[cfg(target_os = "windows")]
    pub(super) _job: Option<std::os::windows::io::OwnedHandle>,
}

impl RunningServer {
    fn is_alive(&mut self) -> bool {
        matches!(self.child.try_wait(), Ok(None))
    }
}

impl Drop for RunningServer {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

pub struct LocalEmbedState {
    pub(super) server: Arc<Mutex<Option<RunningServer>>>,
    /// Read-locked during active embedding batches, write-locked during
    /// server startup, model switching, or idle reaping.
    request_lock: Arc<RwLock<()>>,
    last_used_ms: Arc<AtomicU64>,
    reaper_running: Arc<AtomicBool>,
}

impl Default for LocalEmbedState {
    fn default() -> Self {
        Self::new()
    }
}

impl Drop for LocalEmbedState {
    fn drop(&mut self) {
        self.shutdown();
    }
}

impl LocalEmbedState {
    pub fn new() -> Self {
        Self {
            server: Arc::new(Mutex::new(None)),
            request_lock: Arc::new(RwLock::new(())),
            last_used_ms: Arc::new(AtomicU64::new(0)),
            reaper_running: Arc::new(AtomicBool::new(false)),
        }
    }

    pub fn shutdown(&self) {
        if let Ok(mut guard) = self.server.lock() {
            let _ = guard.take();
        }
    }

    fn touch_last_used(&self) {
        self.last_used_ms
            .store(crate::oauth_common::now_millis(), Ordering::Release);
    }

    fn ensure_reaper_running(&self) {
        if self
            .reaper_running
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            return;
        }
        let server = Arc::clone(&self.server);
        let request_lock = Arc::clone(&self.request_lock);
        let last_used_ms = Arc::clone(&self.last_used_ms);
        let reaper_running = Arc::clone(&self.reaper_running);

        tauri::async_runtime::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_secs(IDLE_REAPER_POLL_SECS)).await;

                let has_server = server.lock().ok().is_some_and(|guard| guard.is_some());
                if !has_server {
                    reaper_running.store(false, Ordering::Release);
                    let restarted = server.lock().ok().is_some_and(|guard| guard.is_some());
                    if restarted
                        && reaper_running
                            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
                            .is_ok()
                    {
                        continue;
                    }
                    return;
                }

                let now = crate::oauth_common::now_millis();
                let last = last_used_ms.load(Ordering::Acquire);
                if now.saturating_sub(last) < IDLE_TIMEOUT_MS {
                    continue;
                }

                if let Ok(_write_guard) = request_lock.try_write() {
                    let now_checked = crate::oauth_common::now_millis();
                    let last_checked = last_used_ms.load(Ordering::Acquire);
                    if now_checked.saturating_sub(last_checked) >= IDLE_TIMEOUT_MS {
                        if let Ok(mut guard) = server.lock() {
                            let _ = guard.take();
                        }
                    }
                }
            }
        });
    }
}

fn app_dirs(app: &AppHandle) -> Result<(PathBuf, Option<PathBuf>), String> {
    let app_data = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("Failed to resolve app data directory: {e}"))?;
    let resource_dir = app.path().resource_dir().ok();
    Ok((app_data, resource_dir))
}

pub fn status(app: &AppHandle, state: &LocalEmbedState) -> LocalEmbedStatus {
    let Ok((app_data, resource_dir)) = app_dirs(app) else {
        return LocalEmbedStatus {
            supported: true,
            ready: false,
            runtime_ready: false,
            model_ready: false,
            running: false,
            runtime_path: None,
            models_dir: None,
            active_model: None,
            selected_model: None,
            available_models: Vec::new(),
            message: "Unable to resolve application data directory.".to_string(),
        };
    };

    let models_dir = app_data.join("local-embed");
    let path_env = std::env::var_os("PATH");
    let runtime_path = discover_llama_server(
        Some(&app_data),
        resource_dir.as_deref(),
        path_env.as_deref(),
    );
    let available_models = discover_gguf_models(&models_dir);
    let selected_model = available_models.first().cloned();

    let (running, active_model) = match state.server.lock() {
        Ok(mut guard) => match guard.as_mut() {
            Some(srv) => {
                if srv.is_alive() {
                    (true, Some(srv.model_name.clone()))
                } else {
                    *guard = None;
                    (false, None)
                }
            }
            None => (false, None),
        },
        Err(_) => (false, None),
    };

    let runtime_ready = runtime_path.is_some();
    let model_ready = !available_models.is_empty();
    let ready = runtime_ready && model_ready;
    let message = if ready && running {
        format!(
            "Local GGUF embedding runtime running ({})",
            active_model.as_deref().unwrap_or("active")
        )
    } else if ready {
        format!(
            "Local GGUF embedding runtime ready ({})",
            selected_model.as_deref().unwrap_or("gguf")
        )
    } else if !runtime_ready && !model_ready {
        "llama-server runtime and GGUF embedding model not found.".to_string()
    } else if !runtime_ready {
        "llama-server runtime not found (install local-mt or place llama-server in local-embed)."
            .to_string()
    } else {
        format!(
            "No GGUF embedding model found in {}.",
            models_dir.display()
        )
    };

    LocalEmbedStatus {
        supported: true,
        ready,
        runtime_ready,
        model_ready,
        running,
        runtime_path: runtime_path.map(|p| p.to_string_lossy().into_owned()),
        models_dir: Some(models_dir.to_string_lossy().into_owned()),
        active_model,
        selected_model,
        available_models,
        message,
    }
}

pub async fn embed_texts(
    app: AppHandle,
    state: tauri::State<'_, LocalEmbedState>,
    texts: Vec<String>,
    model_name: Option<String>,
    normalize: Option<bool>,
) -> Result<LocalEmbedResponse, String> {
    let validated_override = match model_name.as_deref().map(str::trim).filter(|s| !s.is_empty())
    {
        Some(raw) => Some(validate_model_name(raw)?),
        None => None,
    };

    if texts.is_empty() {
        return Ok(LocalEmbedResponse {
            model_name: validated_override.unwrap_or_default(),
            dimensions: 0,
            embeddings: Vec::new(),
        });
    }

    let (app_data, resource_dir) = app_dirs(&app)?;
    let models_dir = app_data.join("local-embed");
    let path_env = std::env::var_os("PATH");
    let runtime_bin = discover_llama_server(
        Some(&app_data),
        resource_dir.as_deref(),
        path_env.as_deref(),
    )
    .ok_or_else(|| {
        "llama-server runtime not found (install local-mt or place llama-server in local-embed)"
            .to_string()
    })?;

    let (resolved_model_name, model_path) =
        resolve_model(&models_dir, validated_override.as_deref())?;

    // Fast path: reuse an already-running server serving the exact requested model.
    let (read_guard, endpoint) = {
        let existing = {
            let read_guard = state.request_lock.read().await;
            let matched = {
                let mut guard = state.server.lock().map_err(|e| e.to_string())?;
                match guard.as_mut() {
                    Some(srv) => {
                        if srv.is_alive()
                            && srv.model_name == resolved_model_name
                            && srv.model_path == model_path
                        {
                            Some(srv.endpoint.clone())
                        } else {
                            None
                        }
                    }
                    None => None,
                }
            };
            matched.map(|ep| (read_guard, ep))
        };

        match existing {
            Some((read_guard, ep)) => {
                state.touch_last_used();
                (read_guard, ep)
            }
            None => {
                // Slow path: acquire exclusive write lock to start or switch the server.
                let write_guard = state.request_lock.write().await;
                let maybe_reused = {
                    let mut guard = state.server.lock().map_err(|e| e.to_string())?;
                    match guard.as_mut() {
                        Some(srv) => {
                            if srv.is_alive()
                                && srv.model_name == resolved_model_name
                                && srv.model_path == model_path
                            {
                                Some(srv.endpoint.clone())
                            } else {
                                // Stop exited or different-model server cleanly before spawning.
                                let _ = guard.take();
                                None
                            }
                        }
                        None => None,
                    }
                };
                let ep = match maybe_reused {
                    Some(ep) => {
                        state.touch_last_used();
                        ep
                    }
                    None => {
                        spawn_and_wait_server(
                            &runtime_bin,
                            &resolved_model_name,
                            &model_path,
                            &state,
                        )
                        .await?
                    }
                };
                let read_guard = RwLockWriteGuard::downgrade(write_guard);
                (read_guard, ep)
            }
        }
    };

    let client = loopback_client()?;
    let result = embed_texts_via_endpoint(
        &client,
        endpoint.port,
        &endpoint.api_key,
        &resolved_model_name,
        &texts,
        normalize.unwrap_or(true),
    )
    .await;

    state.touch_last_used();
    drop(read_guard);
    result
}

pub fn shutdown(state: &LocalEmbedState) -> Result<(), String> {
    state.shutdown();
    Ok(())
}
