//! Optional authenticated LAN direct acceleration for large Plip assets.
//!
//! When a desktop peer and a mobile peer share the same local Wi-Fi network,
//! desktop can run an ephemeral, token-authenticated HTTP/1.1 read-only server
//! for large already-synced assets (offline audiobook packs, original PDFs and
//! book files, and downloaded media archives). Mobile peers receive the
//! encrypted LAN endpoint and bearer token over the end-to-end encrypted device
//! bus and try a fast direct LAN fetch before falling back to WebDAV.
//!
//! Security invariants:
//! - Every HTTP request (including `GET /health`) MUST present a valid
//!   `Authorization: Bearer <token>` header verified in constant time against
//!   `hex(SHA-256("plip-lan-peer-v1:" + secret.trim()))`.
//! - Only single-segment ASCII filenames matching Plip's known large-asset
//!   naming prefixes are served; traversal, percent-encoding, symlinks, and
//!   unknown paths are rejected.
//! - Private books (`isPrivate: true` in `plip.db`) are NEVER served.
//! - Outbound LAN client targets MUST be literal RFC 1918 private IPv4
//!   `http://<ip>:<port>` URLs with no proxy and no HTTP redirects (SSRF guard).

mod client;
mod server;
#[cfg(test)]
mod tests;

pub use client::*;
pub use server::*;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::net::Ipv4Addr;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
use tokio::sync::{watch, Mutex as AsyncMutex};

pub(super) const HEADER_READ_TIMEOUT: Duration = Duration::from_secs(10);
pub(super) const BODY_WRITE_TIMEOUT: Duration = Duration::from_secs(30);
pub(super) const MAX_REQUEST_HEADER_BYTES: usize = 32 * 1024;
pub(super) const STREAM_CHUNK_BYTES: usize = 64 * 1024;
pub(super) const MAX_CONCURRENT_CONNECTIONS: usize = 32;

pub(super) const MAX_LAN_PEERS: usize = 8;
pub(super) const MAX_URLS_PER_PEER: usize = 8;
const MAX_ASSET_NAME_BYTES: usize = 200;
pub(super) const MAX_IN_MEMORY_ASSET_BYTES: usize = 128 * 1024 * 1024; // 128 MiB

pub(super) const LAN_CONNECT_TIMEOUT: Duration = Duration::from_millis(1500);
pub(super) const LAN_RESPONSE_HEADER_TIMEOUT: Duration = Duration::from_millis(2500);
pub(super) const LAN_BODY_CHUNK_TIMEOUT: Duration = Duration::from_secs(30);
pub(super) const LAN_LIVE_TTS_REQUEST_MAX_BYTES: usize = 8 * 1024;
pub(super) const LAN_LIVE_TTS_TEXT_MAX_CHARS: usize = 1500;
pub(super) const LAN_LIVE_TTS_RESPONSE_TIMEOUT: Duration = Duration::from_secs(26);
pub(super) const LAN_LIVE_TTS_MAX_RESPONSE_BYTES: usize = 8 * 1024 * 1024;
pub(super) const FAILED_URL_COOLDOWN: Duration = Duration::from_secs(20);

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LanLiveTtsRequest {
    pub text: String,
    pub voice: String,
    #[serde(default)]
    pub model_variant: Option<String>,
    #[serde(default)]
    pub custom_prompt_text: Option<String>,
    #[serde(default)]
    pub num_steps: Option<i32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LanLiveTtsResponse {
    pub audio_base64: String,
    pub mime: String,
}

const ALLOWED_ORIGINAL_EXTS: &[&str] = &[
    "epub", "mobi", "fb2", "azw", "azw3", "azw4", "djvu", "docx", "doc", "txt", "md", "html",
    "rtf", "odt", "kfx",
];

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LanPeerServerInfo {
    pub port: u16,
    pub urls: Vec<String>,
    pub token: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LanPeerTarget {
    pub device_id: String,
    pub urls: Vec<String>,
    pub token: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LanAssetKind {
    AudiobookManifest { pack_id: String },
    AudiobookChapter { pack_id: String, chapter_index: usize },
    OriginalPdf { book_hash: String },
    OriginalFile { book_hash: String, ext: String },
    MediaArchive { book_hash: String },
}

pub(super) struct RunningLanServer {
    pub(super) port: u16,
    pub(super) urls: Vec<String>,
    pub(super) token: String,
    pub(super) shutdown_tx: watch::Sender<bool>,
}

#[derive(Default)]
pub(super) struct LanPeerState {
    pub(super) server: Option<RunningLanServer>,
    pub(super) targets: Vec<LanPeerTarget>,
    pub(super) url_cooldowns: HashMap<String, Instant>,
}

pub(super) fn state() -> &'static Mutex<LanPeerState> {
    static STATE: OnceLock<Mutex<LanPeerState>> = OnceLock::new();
    STATE.get_or_init(|| Mutex::new(LanPeerState::default()))
}

pub(super) fn lifecycle_lock() -> &'static AsyncMutex<()> {
    static LOCK: OnceLock<AsyncMutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| AsyncMutex::new(()))
}

/// Deterministically derive the 32-byte (64 lowercase hex chars) bearer token
/// from the user's shared WebDAV/device-bus secret.
pub fn derive_lan_peer_token(secret: &str) -> Result<String, String> {
    let trimmed = secret.trim();
    if trimmed.is_empty() {
        return Err("LAN peer secret cannot be empty".to_owned());
    }
    let mut hasher = Sha256::new();
    hasher.update(b"plip-lan-peer-v1:");
    hasher.update(trimmed.as_bytes());
    Ok(format!("{:x}", hasher.finalize()))
}

pub(super) fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    let same_len = a.len() == b.len();
    let mut diff = u8::from(!same_len);
    let cmp_a = if same_len { a } else { b };
    for (&x, &y) in cmp_a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    std::hint::black_box(diff) == 0
}

/// Verify an `Authorization` header value against the expected bearer token
/// using constant-time byte comparison.
pub fn verify_bearer_auth(auth_header: Option<&str>, expected_token: &str) -> bool {
    if expected_token.is_empty() {
        return false;
    }
    let Some(raw) = auth_header else {
        return false;
    };
    let Some((scheme, rest)) = raw.trim().split_once(' ') else {
        return false;
    };
    if !scheme.eq_ignore_ascii_case("bearer") {
        return false;
    }
    let candidate = rest.trim();
    if candidate.is_empty() {
        return false;
    }
    constant_time_eq(candidate.as_bytes(), expected_token.as_bytes())
}

pub(super) fn is_valid_token(token: &str) -> bool {
    token.len() == 64 && token.bytes().all(|b| b.is_ascii_hexdigit())
}

pub(super) fn is_valid_device_id(device_id: &str) -> bool {
    !device_id.is_empty()
        && device_id.len() <= 64
        && device_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

fn is_valid_pack_id(pack_id: &str) -> bool {
    (4..=64).contains(&pack_id.len())
        && pack_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

fn is_valid_book_hash(hash: &str) -> bool {
    hash.len() == 32
        && hash
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn is_allowed_original_ext(ext: &str) -> bool {
    ALLOWED_ORIGINAL_EXTS.contains(&ext)
}

/// Strict single-segment allowlist validator for LAN-served asset names.
///
/// Rejects path separators, percent-encoding, `..`, null bytes, oversized names,
/// non-ASCII characters, and any filename outside Plip's known large-asset
/// prefixes (`plip-audiobook-v1-*`, `plip-pdf-v1-*`, `plip-file-v2-*`,
/// `plip-media-v1-*`).
pub fn validate_lan_asset_name(name: &str) -> Result<LanAssetKind, String> {
    if name.is_empty()
        || name.len() > MAX_ASSET_NAME_BYTES
        || name.starts_with('.')
        || name.contains("..")
        || !name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    {
        return Err("invalid asset name".to_owned());
    }

    if let Some(rest) = name.strip_prefix("plip-audiobook-v1-") {
        if let Some(pack_id) = rest.strip_suffix("-manifest.json") {
            if is_valid_pack_id(pack_id) {
                return Ok(LanAssetKind::AudiobookManifest {
                    pack_id: pack_id.to_owned(),
                });
            }
            return Err("invalid audiobook pack id".to_owned());
        }
        if let Some((pack_id, ch_rest)) = rest.rsplit_once("-ch") {
            if let Some(index_str) = ch_rest.strip_suffix(".plipaud") {
                if is_valid_pack_id(pack_id)
                    && !index_str.is_empty()
                    && index_str.bytes().all(|b| b.is_ascii_digit())
                    && (index_str.len() == 1 || !index_str.starts_with('0'))
                {
                    if let Ok(chapter_index) = index_str.parse::<usize>() {
                        return Ok(LanAssetKind::AudiobookChapter {
                            pack_id: pack_id.to_owned(),
                            chapter_index,
                        });
                    }
                }
            }
        }
        return Err("invalid audiobook asset name".to_owned());
    }

    if let Some(rest) = name.strip_prefix("plip-pdf-v1-") {
        if let Some(hash) = rest.strip_suffix(".pdf") {
            if is_valid_book_hash(hash) {
                return Ok(LanAssetKind::OriginalPdf {
                    book_hash: hash.to_owned(),
                });
            }
        }
        return Err("invalid pdf asset name".to_owned());
    }

    if let Some(rest) = name.strip_prefix("plip-file-v2-") {
        if let Some((hash, ext)) = rest.split_once('.') {
            if is_valid_book_hash(hash) && is_allowed_original_ext(ext) {
                return Ok(LanAssetKind::OriginalFile {
                    book_hash: hash.to_owned(),
                    ext: ext.to_owned(),
                });
            }
        }
        return Err("invalid original file asset name".to_owned());
    }

    if let Some(rest) = name.strip_prefix("plip-media-v1-") {
        if let Some(hash) = rest.strip_suffix(".bin") {
            if is_valid_book_hash(hash) {
                return Ok(LanAssetKind::MediaArchive {
                    book_hash: hash.to_owned(),
                });
            }
        }
        return Err("invalid media asset name".to_owned());
    }

    Err("disallowed asset prefix".to_owned())
}

/// Returns true strictly for RFC 1918 private LAN IPv4 addresses:
/// `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`.
pub fn is_rfc1918_private_ipv4(ip: Ipv4Addr) -> bool {
    let [a, b, _, _] = ip.octets();
    a == 10 || (a == 172 && (16..=31).contains(&b)) || (a == 192 && b == 168)
}

/// Strict SSRF validator for peer URLs stored by `lan_peer_set_targets`.
///
/// Accepts ONLY `http://<rfc1918-private-ipv4>:<1..=65535>` with no path,
/// query, fragment, or userinfo credentials. Rejects loopback (`127.x`),
/// link-local / cloud metadata (`169.254.x.x`), CGNAT (`100.64.0.0/10`),
/// FakeIP (`198.18.0.0/15`), public IPs, IPv6, hostnames, and `https://`.
pub fn validate_lan_peer_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    let rest = trimmed
        .strip_prefix("http://")
        .ok_or_else(|| "LAN peer URL must use http://".to_owned())?;
    if rest.contains('/')
        || rest.contains('\\')
        || rest.contains('?')
        || rest.contains('#')
        || rest.contains('@')
        || rest
            .bytes()
            .any(|b| b.is_ascii_whitespace() || b.is_ascii_control())
    {
        return Err("LAN peer URL must not include path, query, fragment, or credentials".to_owned());
    }
    let (host_str, port_str) = rest
        .rsplit_once(':')
        .ok_or_else(|| "LAN peer URL must include an explicit port".to_owned())?;
    if host_str.contains(':') || host_str.contains('[') || host_str.contains(']') {
        return Err("LAN peer URL must use a literal IPv4 address".to_owned());
    }
    let ip: Ipv4Addr = host_str
        .parse()
        .map_err(|_| "LAN peer URL must use a valid dotted-quad IPv4 address".to_owned())?;
    if !is_rfc1918_private_ipv4(ip) {
        return Err("LAN peer URL must target an RFC 1918 private LAN IPv4 address".to_owned());
    }
    if port_str.is_empty()
        || port_str.starts_with('0')
        || !port_str.bytes().all(|b| b.is_ascii_digit())
    {
        return Err("LAN peer URL port is invalid".to_owned());
    }
    let port: u16 = port_str
        .parse()
        .map_err(|_| "LAN peer URL port out of range".to_owned())?;
    if port == 0 {
        return Err("LAN peer URL port must be non-zero".to_owned());
    }
    Ok(format!("http://{ip}:{port}"))
}

pub(super) fn build_lan_urls(ips: &[Ipv4Addr], port: u16) -> Vec<String> {
    ips.iter()
        .copied()
        .filter(|ip| is_rfc1918_private_ipv4(*ip))
        .take(MAX_URLS_PER_PEER)
        .map(|ip| format!("http://{ip}:{port}"))
        .collect()
}
