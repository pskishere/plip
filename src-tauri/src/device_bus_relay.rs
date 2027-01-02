//! Native Rust device event bus background relay for mobile devices.
//!
//! When iOS or Android suspends or throttles the WebView process while the
//! native app process remains awake (for example, during lock-screen audiobook
//! playback or a background grace window), this module keeps the device online
//! via periodic presence heartbeats and can relay end-to-end AES-256-GCM
//! encrypted `tts.request` / `tts.response` calls directly over HTTPS SSE.

use base64::Engine as _;
use ring::aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_256_GCM};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::sync::{oneshot, watch, Mutex as AsyncMutex};

const PRESENCE_STALE_INTERVAL_MS: u64 = 40_000;
const SSE_IDLE_CLOSE_MS: u64 = 90_000;
const SSE_CHUNK_TIMEOUT: Duration = Duration::from_secs(32);
const SSE_CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const LIVE_TTS_REQUEST_TIMEOUT: Duration = Duration::from_secs(20);
const MAX_SSE_LINE_BYTES: usize = 512 * 1024;
const MAX_TTS_TEXT_CHARS: usize = 1500;
const MAX_TTS_AUDIO_BYTES: usize = 4 * 1024 * 1024;

#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DeviceBusRelayConfig {
    pub origin: String,
    pub channel_id: String,
    pub device_id: String,
    pub secret: String,
    pub role: String,
    pub platform: String,
    #[serde(default)]
    pub capabilities: Vec<String>,
    #[serde(default)]
    pub name: Option<String>,
}

#[derive(Debug, Clone)]
pub struct LiveTtsBusRequest {
    pub text: String,
    pub voice: String,
    pub model_variant: Option<String>,
    pub custom_prompt_text: Option<String>,
    pub num_steps: Option<i32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct EncryptedEnvelope {
    iv: String,
    ct: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct LiveTtsPayloadOut<'a> {
    req_id: &'a str,
    text: &'a str,
    voice: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    model_variant: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    custom_prompt_text: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    num_steps: Option<i32>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LiveTtsResponseIn {
    req_id: String,
    ok: bool,
    #[serde(default)]
    audio_base64: Option<String>,
    #[serde(default)]
    mime: Option<String>,
}

#[derive(Debug, Deserialize)]
struct BusEventIn {
    #[serde(rename = "type")]
    event_type: String,
    #[serde(default)]
    payload: serde_json::Value,
}

type PendingTtsMap = HashMap<String, oneshot::Sender<Option<(Vec<u8>, String)>>>;

static CONFIG: OnceLock<Mutex<Option<DeviceBusRelayConfig>>> = OnceLock::new();
static PENDING_TTS: OnceLock<Mutex<PendingTtsMap>> = OnceLock::new();
static SSE_SHUTDOWN: OnceLock<Mutex<Option<watch::Sender<bool>>>> = OnceLock::new();
static SSE_CONNECT_LOCK: OnceLock<AsyncMutex<()>> = OnceLock::new();
static SSE_RUNNING: AtomicBool = AtomicBool::new(false);
static SSE_LAST_USED_MS: AtomicU64 = AtomicU64::new(0);
static LAST_JS_PRESENCE_MS: AtomicU64 = AtomicU64::new(0);
static LAST_NATIVE_PRESENCE_MS: AtomicU64 = AtomicU64::new(0);
static REQ_SEQ: AtomicU64 = AtomicU64::new(1);

fn config_store() -> &'static Mutex<Option<DeviceBusRelayConfig>> {
    CONFIG.get_or_init(|| Mutex::new(None))
}

fn pending_tts_store() -> &'static Mutex<PendingTtsMap> {
    PENDING_TTS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn sse_shutdown_store() -> &'static Mutex<Option<watch::Sender<bool>>> {
    SSE_SHUTDOWN.get_or_init(|| Mutex::new(None))
}

fn sse_connect_lock() -> &'static AsyncMutex<()> {
    SSE_CONNECT_LOCK.get_or_init(|| AsyncMutex::new(()))
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn is_valid_channel_id(raw: &str) -> bool {
    raw.len() == 64 && raw.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn is_valid_device_id(raw: &str) -> bool {
    (4..=64).contains(&raw.len())
        && raw
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

fn is_loopback_test_origin(origin: &str) -> bool {
    #[cfg(test)]
    {
        if let Some(rest) = origin.strip_prefix("http://127.0.0.1:") {
            return !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_digit());
        }
        false
    }
    #[cfg(not(test))]
    {
        let _ = origin;
        false
    }
}

fn validate_origin(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim().trim_end_matches('/');
    if is_loopback_test_origin(trimmed) {
        return Ok(trimmed.to_owned());
    }
    let rest = trimmed
        .strip_prefix("https://")
        .ok_or_else(|| "device bus origin must use https://".to_owned())?;
    if rest.is_empty()
        || rest.contains('/')
        || rest.contains('\\')
        || rest.contains('?')
        || rest.contains('#')
        || rest.contains('@')
        || rest
            .bytes()
            .any(|b| b.is_ascii_whitespace() || b.is_ascii_control())
    {
        return Err("invalid device bus origin".to_owned());
    }
    let host = rest.split(':').next().unwrap_or("");
    if host.is_empty() || crate::http_client::is_blocked_hostname(host) {
        return Err("blocked device bus host".to_owned());
    }
    Ok(trimmed.to_owned())
}

fn validate_config(raw: DeviceBusRelayConfig) -> Result<DeviceBusRelayConfig, String> {
    let origin = validate_origin(&raw.origin)?;
    let channel_id = raw.channel_id.trim().to_owned();
    if !is_valid_channel_id(&channel_id) {
        return Err("invalid device bus channelId".to_owned());
    }
    let device_id = raw.device_id.trim().to_owned();
    if !is_valid_device_id(&device_id) {
        return Err("invalid device bus deviceId".to_owned());
    }
    let secret = raw.secret.trim().to_owned();
    if secret.is_empty() {
        return Err("device bus secret cannot be empty".to_owned());
    }
    let role = match raw.role.trim() {
        "desktop" => "desktop".to_owned(),
        "mobile" => "mobile".to_owned(),
        _ => "web".to_owned(),
    };
    let platform = raw.platform.trim().chars().take(32).collect::<String>();
    let capabilities = raw
        .capabilities
        .into_iter()
        .map(|c| c.trim().to_owned())
        .filter(|c| !c.is_empty() && c.len() <= 40)
        .take(16)
        .collect();
    let name = raw
        .name
        .map(|n| n.trim().chars().take(40).collect::<String>())
        .filter(|n| !n.is_empty());
    Ok(DeviceBusRelayConfig {
        origin,
        channel_id,
        device_id,
        secret,
        role,
        platform,
        capabilities,
        name,
    })
}

fn relay_device_id(device_id: &str) -> String {
    let prefix: String = device_id.chars().take(61).collect();
    format!("{prefix}_bg")
}

fn derive_aes_key(secret: &str) -> Result<LessSafeKey, String> {
    let mut hasher = Sha256::new();
    hasher.update(b"plip-device-bus-e2e-v1:");
    hasher.update(secret.trim().as_bytes());
    let digest = hasher.finalize();
    let unbound = UnboundKey::new(&AES_256_GCM, &digest)
        .map_err(|_| "failed to construct AES-256-GCM key".to_owned())?;
    Ok(LessSafeKey::new(unbound))
}

fn encrypt_bus_payload<T: Serialize>(secret: &str, payload: &T) -> Result<EncryptedEnvelope, String> {
    let key = derive_aes_key(secret)?;
    let mut iv = [0u8; 12];
    getrandom::fill(&mut iv).map_err(|_| "failed to generate AES-GCM nonce".to_owned())?;
    let mut buf =
        serde_json::to_vec(payload).map_err(|_| "failed to serialize bus payload".to_owned())?;
    let nonce = Nonce::assume_unique_for_key(iv);
    key.seal_in_place_append_tag(nonce, Aad::empty(), &mut buf)
        .map_err(|_| "AES-GCM encryption failed".to_owned())?;
    Ok(EncryptedEnvelope {
        iv: base64::engine::general_purpose::STANDARD.encode(iv),
        ct: base64::engine::general_purpose::STANDARD.encode(buf),
    })
}

fn decrypt_bus_payload<T: for<'de> Deserialize<'de>>(
    secret: &str,
    iv_b64: &str,
    ct_b64: &str,
) -> Option<T> {
    let key = derive_aes_key(secret).ok()?;
    let iv_bytes = base64::engine::general_purpose::STANDARD.decode(iv_b64).ok()?;
    if iv_bytes.len() != 12 {
        return None;
    }
    let mut ct_bytes = base64::engine::general_purpose::STANDARD.decode(ct_b64).ok()?;
    if ct_bytes.len() < 16 {
        return None;
    }
    let iv_arr: [u8; 12] = iv_bytes.try_into().ok()?;
    let nonce = Nonce::assume_unique_for_key(iv_arr);
    let plaintext = key.open_in_place(nonce, Aad::empty(), &mut ct_bytes).ok()?;
    serde_json::from_slice(plaintext).ok()
}

fn stop_sse_reader() {
    SSE_RUNNING.store(false, Ordering::SeqCst);
    if let Ok(mut guard) = sse_shutdown_store().lock() {
        if let Some(tx) = guard.take() {
            let _ = tx.send(true);
        }
    }
    if let Ok(mut pending) = pending_tts_store().lock() {
        pending.clear();
    }
}

#[tauri::command]
pub fn device_bus_set_config(config: Option<DeviceBusRelayConfig>) -> Result<(), String> {
    let validated = match config {
        Some(raw) => Some(validate_config(raw)?),
        None => None,
    };
    let should_reset_sse = {
        let mut guard = config_store()
            .lock()
            .map_err(|_| "device bus config lock poisoned".to_owned())?;
        let changed = match (guard.as_ref(), validated.as_ref()) {
            (Some(a), Some(b)) => {
                a.origin != b.origin
                    || a.channel_id != b.channel_id
                    || a.device_id != b.device_id
                    || a.secret != b.secret
            }
            (None, None) => false,
            _ => true,
        };
        *guard = validated;
        changed
    };
    if should_reset_sse {
        stop_sse_reader();
    }
    LAST_JS_PRESENCE_MS.store(now_ms(), Ordering::Relaxed);
    Ok(())
}

#[tauri::command]
pub fn device_bus_mark_presence_sent() {
    LAST_JS_PRESENCE_MS.store(now_ms(), Ordering::Relaxed);
}

#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
pub fn is_configured() -> bool {
    config_store()
        .lock()
        .map(|guard| guard.is_some())
        .unwrap_or(false)
}

#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
pub fn is_sse_warm() -> bool {
    SSE_RUNNING.load(Ordering::SeqCst)
}

fn emit_client(origin: &str) -> Result<reqwest::Client, reqwest::Error> {
    if is_loopback_test_origin(origin) {
        return crate::http_client::loopback_no_proxy(5, 15, true);
    }
    crate::http_client::public_http_no_redirect(10, 15)
}

fn stream_client(origin: &str) -> Result<reqwest::Client, reqwest::Error> {
    if is_loopback_test_origin(origin) {
        return crate::http_client::loopback_no_proxy(5, 0, true);
    }
    crate::http_client::public_stream_no_redirect(10)
}

/// Emits a `device.presence` heartbeat directly from Rust when the mobile
/// WebView is throttled or suspended in the background and has not refreshed
/// presence recently.
pub async fn maybe_emit_background_presence() {
    let Some(cfg) = config_store().lock().ok().and_then(|g| g.clone()) else {
        return;
    };
    let now = now_ms();
    let last_js = LAST_JS_PRESENCE_MS.load(Ordering::Relaxed);
    let last_native = LAST_NATIVE_PRESENCE_MS.load(Ordering::Relaxed);
    let latest = last_js.max(last_native);
    if now.saturating_sub(latest) < PRESENCE_STALE_INTERVAL_MS {
        return;
    }

    let mut payload = serde_json::json!({
        "online": true,
        "role": cfg.role,
        "platform": cfg.platform,
        "capabilities": cfg.capabilities,
    });
    if let Some(name) = cfg.name.as_deref() {
        payload["name"] = serde_json::Value::String(name.to_owned());
    }
    let body = serde_json::json!({
        "channel": cfg.channel_id,
        "device": cfg.device_id,
        "type": "device.presence",
        "payload": payload,
    });
    let Ok(client) = emit_client(&cfg.origin) else {
        return;
    };
    let url = format!("{}/api/device-events/emit", cfg.origin);
    if let Ok(resp) = client.post(&url).json(&body).send().await {
        if resp.status().is_success() {
            LAST_NATIVE_PRESENCE_MS.store(now_ms(), Ordering::Relaxed);
        }
    }
}

fn handle_sse_data_line(secret: &str, data: &str) {
    let Ok(event) = serde_json::from_str::<BusEventIn>(data) else {
        return;
    };
    if event.event_type != "tts.response" {
        return;
    }
    let Some(req_id) = event.payload.get("reqId").and_then(|v| v.as_str()) else {
        return;
    };
    let sender = pending_tts_store()
        .lock()
        .ok()
        .and_then(|mut map| map.remove(req_id));
    let Some(tx) = sender else {
        return;
    };
    let iv = event.payload.get("iv").and_then(|v| v.as_str()).unwrap_or("");
    let ct = event.payload.get("ct").and_then(|v| v.as_str()).unwrap_or("");
    let decoded = decrypt_bus_payload::<LiveTtsResponseIn>(secret, iv, ct);
    let result = decoded
        .filter(|res| res.req_id == req_id && res.ok)
        .and_then(|res| {
            let mime = match res.mime.as_deref() {
                Some("audio/wav") => "audio/wav".to_owned(),
                _ => "audio/mpeg".to_owned(),
            };
            let bytes = res
                .audio_base64
                .and_then(|b64| base64::engine::general_purpose::STANDARD.decode(b64).ok())
                .filter(|b| !b.is_empty() && b.len() <= MAX_TTS_AUDIO_BYTES)?;
            Some((bytes, mime))
        });
    let _ = tx.send(result);
}

async fn ensure_sse_connected(cfg: &DeviceBusRelayConfig) -> bool {
    if SSE_RUNNING.load(Ordering::SeqCst) {
        SSE_LAST_USED_MS.store(now_ms(), Ordering::Relaxed);
        return true;
    }
    let _guard = sse_connect_lock().lock().await;
    if SSE_RUNNING.load(Ordering::SeqCst) {
        SSE_LAST_USED_MS.store(now_ms(), Ordering::Relaxed);
        return true;
    }
    let Ok(client) = stream_client(&cfg.origin) else {
        return false;
    };
    let relay_dev = relay_device_id(&cfg.device_id);
    let stream_url = format!(
        "{}/api/device-events/stream?channel={}&device={}",
        cfg.origin, cfg.channel_id, relay_dev
    );
    let resp = match tokio::time::timeout(SSE_CONNECT_TIMEOUT, client.get(&stream_url).send()).await
    {
        Ok(Ok(resp)) if resp.status().is_success() => resp,
        _ => return false,
    };

    let (shutdown_tx, mut shutdown_rx) = watch::channel(false);
    if let Ok(mut slot) = sse_shutdown_store().lock() {
        if let Some(prev) = slot.replace(shutdown_tx) {
            let _ = prev.send(true);
        }
    }
    SSE_LAST_USED_MS.store(now_ms(), Ordering::Relaxed);
    SSE_RUNNING.store(true, Ordering::SeqCst);

    let secret = cfg.secret.clone();
    tauri::async_runtime::spawn(async move {
        let mut response = resp;
        let mut line_buf: Vec<u8> = Vec::with_capacity(4096);
        let mut last_presence_check_ms = now_ms();
        loop {
            if *shutdown_rx.borrow() {
                break;
            }
            let now = now_ms();
            if now.saturating_sub(last_presence_check_ms) >= PRESENCE_STALE_INTERVAL_MS {
                last_presence_check_ms = now;
                tauri::async_runtime::spawn(maybe_emit_background_presence());
            }
            let has_pending = pending_tts_store()
                .lock()
                .map(|m| !m.is_empty())
                .unwrap_or(false);
            if !has_pending
                && now.saturating_sub(SSE_LAST_USED_MS.load(Ordering::Relaxed)) > SSE_IDLE_CLOSE_MS
            {
                break;
            }

            let next_chunk = tokio::select! {
                _ = shutdown_rx.changed() => break,
                chunk = tokio::time::timeout(SSE_CHUNK_TIMEOUT, response.chunk()) => chunk,
            };

            match next_chunk {
                Ok(Ok(Some(bytes))) => {
                    for &b in bytes.as_ref() {
                        if b == b'\n' {
                            if line_buf.ends_with(b"\r") {
                                line_buf.pop();
                            }
                            if let Ok(line) = std::str::from_utf8(&line_buf) {
                                if let Some(rest) = line.strip_prefix("data:") {
                                    let trimmed = rest.trim_start();
                                    if !trimmed.is_empty() {
                                        handle_sse_data_line(&secret, trimmed);
                                    }
                                }
                            }
                            line_buf.clear();
                        } else if line_buf.len() < MAX_SSE_LINE_BYTES {
                            line_buf.push(b);
                        }
                    }
                }
                Ok(Ok(None)) | Ok(Err(_)) | Err(_) => break,
            }
        }
        SSE_RUNNING.store(false, Ordering::SeqCst);
        if let Ok(mut pending) = pending_tts_store().lock() {
            pending.clear();
        }
    });

    true
}

/// Request single-sentence live desktop TTS directly from Rust over the
/// end-to-end encrypted device event bus (used as a resilient background
/// fallback when the mobile WebView is suspended or its WebSocket dropped).
pub async fn request_live_tts_with_mime(req: &LiveTtsBusRequest) -> Option<(Vec<u8>, String)> {
    let trimmed_text = req.text.trim();
    let trimmed_voice = req.voice.trim();
    if trimmed_text.is_empty()
        || trimmed_text.chars().count() > MAX_TTS_TEXT_CHARS
        || trimmed_voice.is_empty()
    {
        return None;
    }
    let cfg = config_store().lock().ok().and_then(|g| g.clone())?;
    SSE_LAST_USED_MS.store(now_ms(), Ordering::Relaxed);
    if !ensure_sse_connected(&cfg).await {
        return None;
    }

    let seq = REQ_SEQ.fetch_add(1, Ordering::Relaxed);
    let req_id = format!("bg_ltts_{}_{seq}", now_ms());
    let custom_prompt = req
        .custom_prompt_text
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.chars().take(400).collect::<String>());
    let payload_out = LiveTtsPayloadOut {
        req_id: &req_id,
        text: trimmed_text,
        voice: trimmed_voice,
        model_variant: req.model_variant.as_deref().filter(|s| !s.is_empty()),
        custom_prompt_text: custom_prompt.as_deref(),
        num_steps: req.num_steps,
    };
    let envelope = encrypt_bus_payload(&cfg.secret, &payload_out).ok()?;

    let (tx, rx) = oneshot::channel();
    if let Ok(mut map) = pending_tts_store().lock() {
        map.insert(req_id.clone(), tx);
    } else {
        return None;
    }

    let emit_body = serde_json::json!({
        "channel": cfg.channel_id,
        "device": relay_device_id(&cfg.device_id),
        "type": "tts.request",
        "payload": {
            "reqId": req_id,
            "iv": envelope.iv,
            "ct": envelope.ct,
        },
    });
    let Ok(client) = emit_client(&cfg.origin) else {
        if let Ok(mut map) = pending_tts_store().lock() {
            map.remove(&req_id);
        }
        return None;
    };
    let emit_url = format!("{}/api/device-events/emit", cfg.origin);
    let post_ok = match client.post(&emit_url).json(&emit_body).send().await {
        Ok(resp) => resp.status().is_success(),
        Err(_) => false,
    };
    if !post_ok {
        if let Ok(mut map) = pending_tts_store().lock() {
            map.remove(&req_id);
        }
        return None;
    }

    // Refresh presence in background if JS hasn't reported recently.
    tauri::async_runtime::spawn(maybe_emit_background_presence());

    match tokio::time::timeout(LIVE_TTS_REQUEST_TIMEOUT, rx).await {
        Ok(Ok(result)) => {
            SSE_LAST_USED_MS.store(now_ms(), Ordering::Relaxed);
            result
        }
        _ => {
            if let Ok(mut map) = pending_tts_store().lock() {
                map.remove(&req_id);
            }
            None
        }
    }
}

#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
pub async fn request_live_tts(req: &LiveTtsBusRequest) -> Option<Vec<u8>> {
    request_live_tts_with_mime(req).await.map(|(bytes, _)| bytes)
}

#[tauri::command]
pub async fn device_bus_live_tts(
    request: crate::lan_peer::LanLiveTtsRequest,
) -> Result<Option<crate::lan_peer::LanLiveTtsResponse>, String> {
    let bus_req = LiveTtsBusRequest {
        text: request.text,
        voice: request.voice,
        model_variant: request.model_variant,
        custom_prompt_text: request.custom_prompt_text,
        num_steps: request.num_steps,
    };
    let Some((bytes, mime)) = request_live_tts_with_mime(&bus_req).await else {
        return Ok(None);
    };
    let audio_base64 = base64::engine::general_purpose::STANDARD.encode(bytes);
    Ok(Some(crate::lan_peer::LanLiveTtsResponse {
        audio_base64,
        mime,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    #[test]
    fn aes_gcm_roundtrip_and_relay_device_id_constraints() {
        let secret = "test-shared-secret-123";
        let payload = serde_json::json!({
            "reqId": "bg_ltts_1",
            "ok": true,
            "audioBase64": "AQIDBA=="
        });
        let box_env = encrypt_bus_payload(secret, &payload).expect("encrypt");
        let decoded: LiveTtsResponseIn =
            decrypt_bus_payload(secret, &box_env.iv, &box_env.ct).expect("decrypt");
        assert_eq!(decoded.req_id, "bg_ltts_1");
        assert!(decoded.ok);
        assert_eq!(decoded.audio_base64.as_deref(), Some("AQIDBA=="));

        // Wrong secret must fail decryption.
        assert!(decrypt_bus_payload::<LiveTtsResponseIn>("wrong-secret", &box_env.iv, &box_env.ct)
            .is_none());

        // Relay device id stays within 64 chars.
        let long_id = "d".repeat(64);
        let relay = relay_device_id(&long_id);
        assert_eq!(relay.len(), 64);
        assert!(relay.ends_with("_bg"));
    }

    #[test]
    fn validates_origin_and_config_rejecting_ssrf() {
        assert!(validate_origin("https://plip.ycheung.cn/").is_ok());
        assert!(validate_origin("http://plip.ycheung.cn").is_err());
        assert!(validate_origin("https://127.0.0.1:8443").is_err());
        assert!(validate_origin("https://localhost").is_err());
        assert!(validate_origin("https://plip.ycheung.cn/path").is_err());
    }

    #[tokio::test]
    async fn native_sse_relay_completes_encrypted_live_tts_and_presence() {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let port = listener.local_addr().unwrap().port();
        let secret = "e2e-relay-secret-xyz";
        let channel_id = "a".repeat(64);
        let expected_audio = vec![0x49u8, 0x44, 0x33, 0x03, 0x00, 0x01, 0x02];

        let (sse_tx, sse_rx) = tokio::sync::mpsc::unbounded_channel::<String>();
        let presence_seen = std::sync::Arc::new(AtomicBool::new(false));
        let presence_seen_srv = std::sync::Arc::clone(&presence_seen);
        let secret_srv = secret.to_owned();
        let audio_srv = expected_audio.clone();

        let server_task = tokio::spawn(async move {
            let sse_tx = std::sync::Arc::new(sse_tx);
            let mut sse_rx_opt = Some(sse_rx);
            for _ in 0..4 {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let mut buf = vec![0u8; 16 * 1024];
                let Ok(n) = stream.read(&mut buf).await else {
                    continue;
                };
                let req_str = String::from_utf8_lossy(&buf[..n]).into_owned();
                let first_line = req_str.lines().next().unwrap_or("");
                if first_line.starts_with("GET /api/device-events/stream") {
                    let _ = stream
                        .write_all(
                            b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n: connected\n\n",
                        )
                        .await;
                    let _ = stream.flush().await;
                    if let Some(mut rx) = sse_rx_opt.take() {
                        tokio::spawn(async move {
                            while let Some(frame) = rx.recv().await {
                                if stream.write_all(frame.as_bytes()).await.is_err() {
                                    break;
                                }
                                let _ = stream.flush().await;
                            }
                        });
                    }
                } else if first_line.starts_with("POST /api/device-events/emit") {
                    let body = req_str.split("\r\n\r\n").nth(1).unwrap_or("");
                    let json: serde_json::Value = serde_json::from_str(body).unwrap_or_default();
                    let ev_type = json.get("type").and_then(|v| v.as_str()).unwrap_or("");
                    let _ = stream
                        .write_all(
                            b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 11\r\nConnection: close\r\n\r\n{\"ok\":true}",
                        )
                        .await;
                    let _ = stream.flush().await;
                    if ev_type == "device.presence" {
                        if json.pointer("/payload/online").and_then(|v| v.as_bool()) == Some(true) {
                            presence_seen_srv.store(true, Ordering::SeqCst);
                        }
                    } else if ev_type == "tts.request" {
                        let req_id = json
                            .pointer("/payload/reqId")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_owned();
                        let resp_plain = serde_json::json!({
                            "reqId": req_id,
                            "ok": true,
                            "audioBase64": base64::engine::general_purpose::STANDARD.encode(&audio_srv),
                            "mime": "audio/mpeg",
                        });
                        let enc = encrypt_bus_payload(&secret_srv, &resp_plain).expect("enc");
                        let ev = serde_json::json!({
                            "type": "tts.response",
                            "device": "dev_desktop",
                            "ts": 1,
                            "payload": {
                                "reqId": req_id,
                                "iv": enc.iv,
                                "ct": enc.ct,
                            }
                        });
                        let _ = sse_tx.send(format!("event: plip\ndata: {ev}\n\n"));
                    }
                }
            }
        });

        device_bus_set_config(Some(DeviceBusRelayConfig {
            origin: format!("http://127.0.0.1:{port}"),
            channel_id,
            device_id: "dev_phone_test".to_owned(),
            secret: secret.to_owned(),
            role: "mobile".to_owned(),
            platform: "ios".to_owned(),
            capabilities: vec![],
            name: Some("iPhone".to_owned()),
        }))
        .expect("set config");

        // Simulate stale JS presence so background presence refresh fires too.
        LAST_JS_PRESENCE_MS.store(0, Ordering::Relaxed);
        LAST_NATIVE_PRESENCE_MS.store(0, Ordering::Relaxed);

        let bytes = request_live_tts(&LiveTtsBusRequest {
            text: "Hello desktop model in background".to_owned(),
            voice: "news-female".to_owned(),
            model_variant: Some("fp32".to_owned()),
            custom_prompt_text: None,
            num_steps: Some(8),
        })
        .await
        .expect("live tts audio bytes");
        assert_eq!(bytes, expected_audio);

        // Give spawned background presence POST a moment to land.
        for _ in 0..20 {
            if presence_seen.load(Ordering::SeqCst) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        assert!(presence_seen.load(Ordering::SeqCst));

        device_bus_set_config(None).expect("clear config");
        server_task.abort();
    }
}
