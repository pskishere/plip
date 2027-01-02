mod http;
mod network;
#[cfg(test)]
mod tests;
mod upload;

pub(crate) use network::detect_lan_ipv4_candidates;

use http::handle_client;
#[cfg(any(target_os = "ios", target_os = "macos"))]
use network::trigger_local_network_permission;
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;
use tauri::ipc::Response as IpcResponse;
use tauri::AppHandle;
use tokio::fs;
use tokio::net::TcpListener;
use tokio::sync::{watch, Mutex as AsyncMutex};
use upload::{prune_orphan_uploads, upload_dir};

pub(super) const MAX_UPLOAD_BYTES: u64 = 512 * 1024 * 1024; // 512 MiB
const DEFAULT_PORT: u16 = 18080;
pub(super) const HEADER_READ_TIMEOUT: Duration = Duration::from_secs(30);
pub(super) const BODY_CHUNK_TIMEOUT: Duration = Duration::from_secs(60);
pub(super) const MAX_STAGED_FILENAME_BYTES: usize = 180;
pub(super) const MAX_ERROR_DRAIN_BYTES: u64 = 2 * 1024 * 1024; // 2 MiB
pub(super) const ERROR_DRAIN_READ_TIMEOUT: Duration = Duration::from_millis(250);
pub(super) const ERROR_DRAIN_TOTAL_TIMEOUT: Duration = Duration::from_millis(500);
pub(super) const ERROR_DRAIN_IDLE_TIMEOUT: Duration = Duration::from_millis(50);

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WifiTransferStatus {
    pub running: bool,
    pub session_id: u64,
    pub url: Option<String>,
    pub urls: Vec<String>,
    pub ip: Option<String>,
    pub port: Option<u16>,
    pub uploaded_count: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WifiUploadedFileEvent {
    pub id: String,
    pub name: String,
    pub path: String,
    pub size: u64,
}

pub(super) struct RunningServer {
    session_id: u64,
    ips: Vec<String>,
    port: u16,
    uploaded_count: Arc<Mutex<usize>>,
    shutdown_tx: watch::Sender<bool>,
}

pub(super) struct WifiTransferState {
    pub(super) next_session_id: u64,
    pub(super) server: Option<RunningServer>,
    pub(super) staged_files: HashMap<String, PathBuf>,
}

pub(super) fn state() -> &'static Mutex<WifiTransferState> {
    static STATE: OnceLock<Mutex<WifiTransferState>> = OnceLock::new();
    STATE.get_or_init(|| {
        Mutex::new(WifiTransferState {
            next_session_id: 0,
            server: None,
            staged_files: HashMap::new(),
        })
    })
}

fn lifecycle_lock() -> &'static AsyncMutex<()> {
    static LOCK: OnceLock<AsyncMutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| AsyncMutex::new(()))
}

fn build_status(
    running: bool,
    session_id: u64,
    ips: &[String],
    port: Option<u16>,
    uploaded_count: usize,
) -> WifiTransferStatus {
    let urls: Vec<String> = match port {
        Some(p) => ips.iter().map(|ip| format!("http://{ip}:{p}")).collect(),
        None => Vec::new(),
    };
    let ip = ips.first().cloned();
    let url = urls.first().cloned();
    WifiTransferStatus {
        running,
        session_id,
        url,
        urls,
        ip,
        port,
        uploaded_count,
    }
}


#[tauri::command]
pub async fn wifi_transfer_start(app: AppHandle) -> Result<WifiTransferStatus, String> {
    let _lifecycle = lifecycle_lock().lock().await;
    let detected = detect_lan_ipv4_candidates();
    #[cfg(any(target_os = "ios", target_os = "macos"))]
    if let Some(&first_ip) = detected.first() {
        trigger_local_network_permission(first_ip);
    }
    let ips: Vec<String> = detected.into_iter().map(|ip| ip.to_string()).collect();

    {
        let mut guard = state().lock().map_err(|_| "lock poisoned".to_string())?;
        let state_ref = &mut *guard;
        if let Some(ref mut srv) = state_ref.server {
            // Take ownership with a fresh session id so a stale unmount's stop
            // (e.g. React StrictMode or quick reopen) cannot kill this session,
            // and refresh detected LAN IPs in case Wi-Fi / VPN state changed.
            state_ref.next_session_id = state_ref.next_session_id.saturating_add(1);
            let session_id = state_ref.next_session_id;
            srv.session_id = session_id;
            srv.ips = ips.clone();
            let port = srv.port;
            let count = srv.uploaded_count.lock().map(|c| *c).unwrap_or(0);
            return Ok(build_status(true, session_id, &ips, Some(port), count));
        }
    }

    let dir = upload_dir(&app)?;
    {
        let active_paths: HashSet<PathBuf> = state()
            .lock()
            .map(|g| g.staged_files.values().cloned().collect())
            .unwrap_or_default();
        prune_orphan_uploads(&dir, &active_paths);
    }

    let listener = match TcpListener::bind(("0.0.0.0", DEFAULT_PORT)).await {
        Ok(l) => l,
        Err(_) => TcpListener::bind(("0.0.0.0", 0))
            .await
            .map_err(|e| format!("failed to bind wifi transfer port: {e}"))?,
    };
    let port = listener
        .local_addr()
        .map_err(|e| format!("local_addr failed: {e}"))?
        .port();
    let uploaded_count = Arc::new(Mutex::new(0usize));
    let (shutdown_tx, mut shutdown_rx) = watch::channel(false);

    let count_for_task = Arc::clone(&uploaded_count);
    let app_for_task = app.clone();
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::select! {
                changed = shutdown_rx.changed() => {
                    if changed.is_err() || *shutdown_rx.borrow() {
                        break;
                    }
                }
                accept = listener.accept() => {
                    match accept {
                        Ok((stream, _addr)) => {
                            let app_clone = app_for_task.clone();
                            let dir_clone = dir.clone();
                            let count_clone = Arc::clone(&count_for_task);
                            tauri::async_runtime::spawn(async move {
                                handle_client(stream, app_clone, dir_clone, count_clone).await;
                            });
                        }
                        Err(_) => break,
                    }
                }
            }
        }
    });

    let session_id = {
        let mut guard = state().lock().map_err(|_| "lock poisoned".to_string())?;
        guard.next_session_id = guard.next_session_id.saturating_add(1);
        let session_id = guard.next_session_id;
        guard.server = Some(RunningServer {
            session_id,
            ips: ips.clone(),
            port,
            uploaded_count,
            shutdown_tx,
        });
        session_id
    };

    Ok(build_status(true, session_id, &ips, Some(port), 0))
}

#[tauri::command]
pub async fn wifi_transfer_stop(session_id: Option<u64>) -> Result<(), String> {
    let _lifecycle = lifecycle_lock().lock().await;
    let mut guard = state().lock().map_err(|_| "lock poisoned".to_string())?;
    let should_stop = match (session_id, guard.server.as_ref()) {
        (Some(req_id), Some(srv)) => srv.session_id == req_id,
        (None, Some(_)) => true,
        (_, None) => false,
    };
    if should_stop {
        if let Some(srv) = guard.server.take() {
            let _ = srv.shutdown_tx.send(true);
        }
    }
    Ok(())
}

#[tauri::command]
pub fn wifi_transfer_status() -> Result<WifiTransferStatus, String> {
    let guard = state().lock().map_err(|_| "lock poisoned".to_string())?;
    if let Some(ref srv) = guard.server {
        let count = srv.uploaded_count.lock().map(|c| *c).unwrap_or(0);
        Ok(build_status(
            true,
            srv.session_id,
            &srv.ips,
            Some(srv.port),
            count,
        ))
    } else {
        Ok(build_status(false, 0, &[], None, 0))
    }
}

#[tauri::command]
pub async fn wifi_transfer_take_file(id: String) -> Result<IpcResponse, String> {
    let path = {
        let guard = state().lock().map_err(|_| "lock poisoned".to_string())?;
        guard
            .staged_files
            .get(&id)
            .cloned()
            .ok_or_else(|| "staged file not found".to_string())?
    };
    let bytes = fs::read(&path)
        .await
        .map_err(|e| format!("read staged file failed: {e}"))?;
    Ok(IpcResponse::new(bytes))
}

#[tauri::command]
pub async fn wifi_transfer_discard_file(id: String) -> Result<(), String> {
    let path = {
        let mut guard = state().lock().map_err(|_| "lock poisoned".to_string())?;
        guard.staged_files.remove(&id)
    };
    if let Some(path) = path {
        let _ = fs::remove_file(&path).await;
    }
    Ok(())
}
