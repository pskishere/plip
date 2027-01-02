use super::*;
use base64::Engine as _;
use reqwest::{Client, StatusCode};
use std::collections::HashSet;
use std::path::Path;
use std::sync::OnceLock;
use std::time::{Duration, Instant};
use tokio::fs;
use tokio::io::AsyncWriteExt;
use tokio::time::timeout;

/// Update the mobile client's list of online LAN peer endpoints.
///
/// Validates EVERY target URL against the RFC 1918 private LAN SSRF guard,
/// deduplicates peers by `device_id`, and caps the active set to 8 peers.
#[tauri::command]
pub fn lan_peer_set_targets(targets: Vec<LanPeerTarget>) -> Result<(), String> {
    let mut sanitized: Vec<LanPeerTarget> = Vec::new();
    let mut seen_devices: HashSet<String> = HashSet::new();

    for target in targets {
        let device_id = target.device_id.trim();
        if !is_valid_device_id(device_id) {
            return Err("invalid LAN peer deviceId".to_owned());
        }
        let token = target.token.trim();
        if !is_valid_token(token) {
            return Err("invalid LAN peer token".to_owned());
        }

        let mut valid_urls: Vec<String> = Vec::new();
        let mut seen_urls: HashSet<String> = HashSet::new();
        for raw_url in &target.urls {
            let canonical = validate_lan_peer_url(raw_url)?;
            if seen_urls.insert(canonical.clone()) {
                valid_urls.push(canonical);
                if valid_urls.len() >= MAX_URLS_PER_PEER {
                    break;
                }
            }
        }

        if valid_urls.is_empty() {
            continue;
        }
        if !seen_devices.insert(device_id.to_owned()) {
            continue;
        }
        sanitized.push(LanPeerTarget {
            device_id: device_id.to_owned(),
            urls: valid_urls,
            token: token.to_owned(),
        });
        if sanitized.len() >= MAX_LAN_PEERS {
            break;
        }
    }

    let mut guard = state().lock().map_err(|_| "lock poisoned".to_owned())?;
    guard.targets = sanitized;
    guard.url_cooldowns.clear();
    Ok(())
}

pub(super) async fn try_request_lan_live_tts_from_targets(
    req: &LanLiveTtsRequest,
    targets: &[LanPeerTarget],
    respect_cooldown: bool,
) -> Option<(Vec<u8>, String)> {
    let trimmed = req.text.trim();
    if trimmed.is_empty()
        || trimmed.chars().count() > LAN_LIVE_TTS_TEXT_MAX_CHARS
        || req.voice.trim().is_empty()
    {
        return None;
    }
    if targets.is_empty() {
        return None;
    }
    let client = lan_http_client().ok()?;

    for target in targets {
        for base_url in &target.urls {
            if respect_cooldown && is_url_in_cooldown(base_url) {
                continue;
            }
            let url = format!("{base_url}/live-tts");
            let send_res = timeout(
                LAN_LIVE_TTS_RESPONSE_TIMEOUT,
                client
                    .post(&url)
                    .header("Authorization", format!("Bearer {}", target.token))
                    .json(req)
                    .send(),
            )
            .await;

            let mut response = match send_res {
                Ok(Ok(resp)) => resp,
                Ok(Err(_)) | Err(_) => {
                    if respect_cooldown {
                        mark_url_cooldown(base_url);
                    }
                    continue;
                }
            };

            match response.status() {
                StatusCode::OK => {
                    let mime = response
                        .headers()
                        .get(reqwest::header::CONTENT_TYPE)
                        .and_then(|v| v.to_str().ok())
                        .and_then(|s| s.split(';').next())
                        .map(|s| s.trim().to_owned())
                        .filter(|s| s == "audio/mpeg" || s == "audio/wav")
                        .unwrap_or_else(|| "audio/mpeg".to_owned());

                    let mut out = Vec::with_capacity(32 * 1024);
                    let mut failed = false;
                    loop {
                        match timeout(LAN_BODY_CHUNK_TIMEOUT, response.chunk()).await {
                            Ok(Ok(Some(chunk))) => {
                                if out.len().saturating_add(chunk.len())
                                    > LAN_LIVE_TTS_MAX_RESPONSE_BYTES
                                {
                                    failed = true;
                                    break;
                                }
                                out.extend_from_slice(&chunk);
                            }
                            Ok(Ok(None)) => break,
                            Ok(Err(_)) | Err(_) => {
                                failed = true;
                                break;
                            }
                        }
                    }
                    if !failed && !out.is_empty() {
                        return Some((out, mime));
                    }
                    if respect_cooldown {
                        mark_url_cooldown(base_url);
                    }
                }
                StatusCode::BAD_REQUEST => {
                    // Malformed request; retrying another desktop peer won't help.
                    return None;
                }
                StatusCode::SERVICE_UNAVAILABLE | StatusCode::NOT_FOUND => {
                    // This desktop peer lacks the requested TTS variant or is overloaded;
                    // skip its remaining NIC addresses and fail over to the next LAN desktop.
                    break;
                }
                _ => {
                    if respect_cooldown {
                        mark_url_cooldown(base_url);
                    }
                }
            }
        }
    }
    None
}

/// Request real-time single-sentence TTS directly from an online LAN desktop peer.
///
/// Uses the same SSRF-guarded RFC 1918 peer targets and constant-time bearer
/// token as LAN asset transfers, with no proxy and no HTTP redirects.
pub async fn try_request_lan_live_tts(req: &LanLiveTtsRequest) -> Option<(Vec<u8>, String)> {
    let targets = snapshot_targets();
    try_request_lan_live_tts_from_targets(req, &targets, true).await
}

#[tauri::command]
pub async fn lan_peer_live_tts(
    request: LanLiveTtsRequest,
) -> Result<Option<LanLiveTtsResponse>, String> {
    let Some((bytes, mime)) = try_request_lan_live_tts(&request).await else {
        return Ok(None);
    };
    let audio_base64 = base64::engine::general_purpose::STANDARD.encode(bytes);
    Ok(Some(LanLiveTtsResponse { audio_base64, mime }))
}

fn lan_http_client() -> Result<Client, reqwest::Error> {
    static CLIENT: OnceLock<Client> = OnceLock::new();
    if let Some(existing) = CLIENT.get() {
        return Ok(existing.clone());
    }
    let built = Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(LAN_CONNECT_TIMEOUT)
        .pool_idle_timeout(Duration::from_secs(30))
        .build()?;
    let _ = CLIENT.set(built.clone());
    Ok(built)
}

fn is_url_in_cooldown(url: &str) -> bool {
    let Ok(guard) = state().lock() else {
        return false;
    };
    guard
        .url_cooldowns
        .get(url)
        .is_some_and(|until| Instant::now() < *until)
}

fn mark_url_cooldown(url: &str) {
    if let Ok(mut guard) = state().lock() {
        let now = Instant::now();
        guard.url_cooldowns.retain(|_, until| *until > now);
        guard
            .url_cooldowns
            .insert(url.to_owned(), now + FAILED_URL_COOLDOWN);
    }
}

pub(super) fn snapshot_targets() -> Vec<LanPeerTarget> {
    state()
        .lock()
        .map(|guard| guard.targets.clone())
        .unwrap_or_default()
}

async fn send_lan_asset_get(
    client: &Client,
    base_url: &str,
    asset_name: &str,
    token: &str,
    respect_cooldown: bool,
) -> Option<reqwest::Response> {
    if respect_cooldown && is_url_in_cooldown(base_url) {
        return None;
    }
    let url = format!("{base_url}/{asset_name}");
    let send_res = timeout(
        LAN_RESPONSE_HEADER_TIMEOUT,
        client
            .get(&url)
            .header("Authorization", format!("Bearer {token}"))
            .send(),
    )
    .await;

    let response = match send_res {
        Ok(Ok(resp)) => resp,
        Ok(Err(_)) | Err(_) => {
            if respect_cooldown {
                mark_url_cooldown(base_url);
            }
            return None;
        }
    };

    match response.status() {
        StatusCode::OK => Some(response),
        StatusCode::NOT_FOUND | StatusCode::FORBIDDEN => None,
        _ => {
            if respect_cooldown {
                mark_url_cooldown(base_url);
            }
            None
        }
    }
}

pub(super) async fn fetch_lan_asset_bytes_from_targets(
    asset_name: &str,
    targets: &[LanPeerTarget],
    respect_cooldown: bool,
) -> Option<Vec<u8>> {
    validate_lan_asset_name(asset_name).ok()?;
    if targets.is_empty() {
        return None;
    }
    let client = lan_http_client().ok()?;

    for target in targets {
        for base_url in &target.urls {
            let Some(mut response) =
                send_lan_asset_get(&client, base_url, asset_name, &target.token, respect_cooldown)
                    .await
            else {
                continue;
            };

            let expected_len = response.content_length();
            if let Some(len) = expected_len {
                if len == 0 || len > MAX_IN_MEMORY_ASSET_BYTES as u64 {
                    continue;
                }
            }

            let initial_cap = expected_len
                .map(|l| (l as usize).min(1024 * 1024))
                .unwrap_or(16 * 1024);
            let mut out = Vec::with_capacity(initial_cap);
            let mut failed = false;
            loop {
                match timeout(LAN_BODY_CHUNK_TIMEOUT, response.chunk()).await {
                    Ok(Ok(Some(chunk))) => {
                        if out.len().saturating_add(chunk.len()) > MAX_IN_MEMORY_ASSET_BYTES {
                            failed = true;
                            break;
                        }
                        out.extend_from_slice(&chunk);
                    }
                    Ok(Ok(None)) => break,
                    Ok(Err(_)) | Err(_) => {
                        failed = true;
                        if respect_cooldown {
                            mark_url_cooldown(base_url);
                        }
                        break;
                    }
                }
            }

            if failed || out.is_empty() {
                continue;
            }
            if let Some(expected) = expected_len {
                if out.len() as u64 != expected {
                    continue;
                }
            }
            return Some(out);
        }
    }

    None
}

pub(super) async fn download_lan_asset_to_file_from_targets(
    asset_name: &str,
    dest_path: &Path,
    targets: &[LanPeerTarget],
    respect_cooldown: bool,
) -> Option<u64> {
    validate_lan_asset_name(asset_name).ok()?;
    if targets.is_empty() {
        return None;
    }
    let parent = dest_path.parent()?;
    if !parent.as_os_str().is_empty() {
        fs::create_dir_all(parent).await.ok()?;
    }
    let client = lan_http_client().ok()?;
    let file_name = dest_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("lan-asset");

    for target in targets {
        for base_url in &target.urls {
            let Some(mut response) =
                send_lan_asset_get(&client, base_url, asset_name, &target.token, respect_cooldown)
                    .await
            else {
                continue;
            };

            let expected_len = response.content_length();
            if expected_len == Some(0) {
                continue;
            }

            let part_path = parent.join(format!(
                ".{file_name}.{}.part",
                uuid::Uuid::new_v4().simple()
            ));
            let Ok(mut out_file) = fs::File::create(&part_path).await else {
                continue;
            };

            let mut written: u64 = 0;
            let mut failed = false;
            loop {
                match timeout(LAN_BODY_CHUNK_TIMEOUT, response.chunk()).await {
                    Ok(Ok(Some(chunk))) => {
                        if out_file.write_all(&chunk).await.is_err() {
                            failed = true;
                            break;
                        }
                        written = written.saturating_add(chunk.len() as u64);
                    }
                    Ok(Ok(None)) => break,
                    Ok(Err(_)) | Err(_) => {
                        failed = true;
                        if respect_cooldown {
                            mark_url_cooldown(base_url);
                        }
                        break;
                    }
                }
            }

            let size_ok = written > 0 && expected_len.is_none_or(|exp| written == exp);
            if failed || !size_ok || out_file.flush().await.is_err() {
                drop(out_file);
                let _ = fs::remove_file(&part_path).await;
                continue;
            }
            drop(out_file);

            if fs::rename(&part_path, dest_path).await.is_ok() {
                return Some(written);
            }
            let _ = fs::remove_file(&part_path).await;
        }
    }

    None
}

/// Try fetching a large asset directly into memory from any active LAN peer.
///
/// Fails fast (`1500ms` connect timeout, no system proxy, no redirects) and
/// returns `None` so callers can seamlessly fall back to WebDAV.
pub async fn try_fetch_lan_asset_bytes(asset_name: &str) -> Option<Vec<u8>> {
    let targets = snapshot_targets();
    fetch_lan_asset_bytes_from_targets(asset_name, &targets, true).await
}

/// Try streaming a large asset directly to `dest_path` from any active LAN peer.
///
/// Writes atomically to a sibling `.part` file and renames only after the full
/// response finishes, returning the byte count written or `None` to fall back
/// to WebDAV.
pub async fn try_download_lan_asset_to_file(asset_name: &str, dest_path: &Path) -> Option<u64> {
    let targets = snapshot_targets();
    download_lan_asset_to_file_from_targets(asset_name, dest_path, &targets, true).await
}

