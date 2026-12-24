//! Host-side foundation for external `.plipx` source plugins.
//!
//! Responsibilities kept strictly inside the native host:
//! - Validate `manifest.json` before installation or activation.
//! - Enforce HTTPS-only, domain-allowlisted, SSRF-protected requests.
//! - Inject cookies strictly by exact `origin` (scheme + host + port).
//! - Compute declarative request signatures (e.g. `SAPISIDHASH`) without
//!   ever exposing plaintext cookies to the plugin sandbox.
//! - Safely install, back up (1 previous version), roll back, and uninstall
//!   plugin archives under `<app_data_dir>/plugins/`.

use base64::{engine::general_purpose::STANDARD, Engine};
use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use reqwest::{Method, Url};
use ring::digest;
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{self, Cursor, Read};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;
use tauri::{ipc, AppHandle, Manager, State};

const MAX_PLUGIN_ARCHIVE_BYTES: usize = 8 * 1024 * 1024;
const MAX_PLUGIN_REGISTRY_BYTES: usize = 1024 * 1024;
const MAX_PLUGIN_UNPACKED_BYTES: u64 = 16 * 1024 * 1024;
const MAX_PLUGIN_FILES: usize = 128;
const MAX_PLUGIN_ENTRY_BYTES: usize = 2 * 1024 * 1024;
const MAX_PLUGIN_HTTP_BODY_BYTES: usize = 4 * 1024 * 1024;
const MAX_PLUGIN_KV_VALUE_BYTES: usize = 256 * 1024;
const MAX_PLUGIN_ASSET_BYTES: usize = 2 * 1024 * 1024;
const MAX_PLUGIN_DOWNLOAD_BYTES: usize = 256 * 1024 * 1024;
const MAX_PLUGIN_DOWNLOAD_REDIRECTS: usize = 5;
const MAX_STAGED_ARCHIVES: usize = 3;

#[derive(Default)]
pub struct PluginStagingState {
    staged: Mutex<HashMap<String, Vec<u8>>>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StagedPluginPreview {
    pub stage_id: String,
    pub manifest: SourceManifest,
    pub sha256: String,
    pub size_bytes: usize,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceManifest {
    pub id: String,
    pub name: String,
    pub version: String,
    pub min_app_version: String,
    pub platforms: Vec<String>,
    pub capabilities: Vec<String>,
    pub domains: Vec<String>,
    #[serde(default)]
    pub asset_domains: Vec<String>,
    #[serde(default)]
    pub url_match_patterns: Vec<String>,
    #[serde(default)]
    pub auth: Option<Value>,
    pub entry: String,
    #[serde(default)]
    pub locales: HashMap<String, HashMap<String, String>>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstalledPluginInfo {
    pub manifest: SourceManifest,
    pub has_backup: bool,
}

pub fn is_valid_plugin_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    (2..=64).contains(&bytes.len())
        && bytes[0].is_ascii_alphanumeric()
        && bytes
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'.' | b'_' | b'-'))
}

fn is_valid_semver(value: &str) -> bool {
    let core = value.split('-').next().unwrap_or("");
    let parts: Vec<&str> = core.split('.').collect();
    parts.len() == 3 && parts.iter().all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()))
}

pub fn is_safe_domain_pattern(pattern: &str) -> bool {
    if pattern.is_empty() || pattern.len() > 253 {
        return false;
    }
    let host = pattern.strip_prefix("*.").unwrap_or(pattern);
    if !host.contains('.') {
        return false;
    }
    host.split('.').all(|label| {
        !label.is_empty()
            && label.len() <= 63
            && !label.starts_with('-')
            && !label.ends_with('-')
            && label
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-')
    })
}

pub fn is_safe_relative_path(rel: &str) -> bool {
    if rel.is_empty() || rel.len() > 160 || rel.contains('\\') || rel.contains('\0') {
        return false;
    }
    let path = Path::new(rel);
    !path.is_absolute()
        && path
            .components()
            .all(|c| matches!(c, Component::Normal(_)))
}

fn is_valid_capability(value: &str) -> bool {
    matches!(
        value,
        "book-search"
            | "book-download"
            | "media-resolve"
            | "media-collection"
            | "media-subtitles"
    )
}

fn is_valid_platform(value: &str) -> bool {
    matches!(value, "desktop" | "android" | "ios" | "web")
}

pub fn validate_manifest(manifest: SourceManifest) -> Result<SourceManifest, String> {
    if !is_valid_plugin_id(&manifest.id) {
        return Err("invalid_plugin_id".into());
    }
    if manifest.name.trim().is_empty() {
        return Err("invalid_plugin_name".into());
    }
    if !is_valid_semver(&manifest.version) || !is_valid_semver(&manifest.min_app_version) {
        return Err("invalid_plugin_version".into());
    }
    if manifest.platforms.is_empty() || !manifest.platforms.iter().all(|p| is_valid_platform(p)) {
        return Err("invalid_plugin_platforms".into());
    }
    if manifest.capabilities.is_empty()
        || !manifest.capabilities.iter().all(|c| is_valid_capability(c))
    {
        return Err("invalid_plugin_capabilities".into());
    }
    if manifest.domains.is_empty() || !manifest.domains.iter().all(|d| is_safe_domain_pattern(d)) {
        return Err("invalid_plugin_domains".into());
    }
    if !manifest
        .asset_domains
        .iter()
        .all(|d| is_safe_domain_pattern(d))
    {
        return Err("invalid_plugin_asset_domains".into());
    }
    if !is_safe_relative_path(&manifest.entry) {
        return Err("invalid_plugin_entry".into());
    }
    Ok(manifest)
}

fn is_blocked_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            v4.is_loopback()
                || v4.is_private()
                || v4.is_link_local()
                || v4.is_broadcast()
                || v4.is_documentation()
                || v4.is_unspecified()
                || v4 == Ipv4Addr::new(100, 64, 0, 0)
                || (v4.octets()[0] == 100 && (v4.octets()[1] & 0b1100_0000) == 64)
        }
        IpAddr::V6(v6) => {
            v6.is_loopback()
                || v6.is_unspecified()
                || v6.is_multicast()
                || (v6.segments()[0] & 0xfe00) == 0xfc00
                || (v6.segments()[0] & 0xffc0) == 0xfe80
                || v6.to_ipv4_mapped().is_some_and(|v4| is_blocked_ip(IpAddr::V4(v4)))
                || v6 == Ipv6Addr::LOCALHOST
        }
    }
}

fn host_matches_pattern(host: &str, pattern: &str) -> bool {
    let host = host.to_ascii_lowercase();
    let pattern = pattern.to_ascii_lowercase();
    if let Some(suffix) = pattern.strip_prefix("*.") {
        host.ends_with(&format!(".{suffix}"))
    } else {
        host == pattern
    }
}

/// Enforce HTTPS-only, no embedded credentials, no private/loopback SSRF targets,
/// and exact or `*.wildcard` allowlist matching.
pub fn is_https_url_allowed(raw_url: &str, allowed_domains: &[String]) -> bool {
    let Ok(parsed) = Url::parse(raw_url) else {
        return false;
    };
    if parsed.scheme() != "https" || !parsed.username().is_empty() || parsed.password().is_some() {
        return false;
    }
    let Some(host) = parsed.host_str() else {
        return false;
    };
    let lower = host.to_ascii_lowercase();
    if lower == "localhost" || lower.ends_with(".local") {
        return false;
    }
    let stripped = lower.trim_start_matches('[').trim_end_matches(']');
    if let Ok(ip) = stripped.parse::<IpAddr>() {
        if is_blocked_ip(ip) {
            return false;
        }
    }
    allowed_domains
        .iter()
        .any(|pattern| is_safe_domain_pattern(pattern) && host_matches_pattern(&lower, pattern))
}

/// Inject cookies strictly when scheme, host, and port match exactly.
pub fn should_inject_cookie(request_url: &str, cookie_origin: &str) -> bool {
    let (Ok(req), Ok(origin)) = (Url::parse(request_url), Url::parse(cookie_origin)) else {
        return false;
    };
    req.scheme() == "https"
        && origin.scheme() == "https"
        && req.origin().ascii_serialization() == origin.origin().ascii_serialization()
}

/// Compute `SAPISIDHASH <ts>_<sha1>` on the host side so plaintext cookies never enter the sandbox.
pub fn compute_sapisidhash(sapisid: &str, origin: &str, timestamp_secs: u64) -> String {
    let payload = format!("{timestamp_secs} {sapisid} {origin}");
    let hash = digest::digest(&digest::SHA1_FOR_LEGACY_USE_ONLY, payload.as_bytes());
    let mut hex = String::with_capacity(hash.as_ref().len() * 2);
    for byte in hash.as_ref() {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    format!("SAPISIDHASH {timestamp_secs}_{hex}")
}

pub fn plugins_root(app: &AppHandle) -> Result<PathBuf, String> {
    let base = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("无法获取应用数据目录: {e}"))?;
    Ok(base.join("plugins"))
}

pub fn resolve_plugin_file(root: &Path, plugin_id: &str, rel_path: &str) -> Result<PathBuf, String> {
    if !is_valid_plugin_id(plugin_id) {
        return Err("invalid_plugin_id".into());
    }
    if !is_safe_relative_path(rel_path) {
        return Err("invalid_plugin_path".into());
    }
    Ok(root.join(plugin_id).join(rel_path))
}

fn read_manifest_from_dir(dir: &Path) -> Result<SourceManifest, String> {
    let raw = fs::read_to_string(dir.join("manifest.json"))
        .map_err(|_| "missing_plugin_manifest".to_owned())?;
    let parsed: SourceManifest =
        serde_json::from_str(&raw).map_err(|_| "invalid_plugin_manifest".to_owned())?;
    validate_manifest(parsed)
}

fn list_plugins_in_root(root: &Path) -> Result<Vec<InstalledPluginInfo>, String> {
    if !root.exists() {
        return Ok(Vec::new());
    }
    let mut items = Vec::new();
    for entry in fs::read_dir(root).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if !entry.path().is_dir() || !is_valid_plugin_id(&name) || name.ends_with(".bak") {
            continue;
        }
        if let Ok(manifest) = read_manifest_from_dir(&entry.path()) {
            let backup_dir = root.join(format!("{}.bak", manifest.id));
            items.push(InstalledPluginInfo {
                manifest,
                has_backup: backup_dir.is_dir(),
            });
        }
    }
    items.sort_by(|a, b| a.manifest.id.cmp(&b.manifest.id));
    Ok(items)
}

#[tauri::command]
pub fn plugin_list(app: AppHandle) -> Result<Vec<InstalledPluginInfo>, String> {
    let root = plugins_root(&app)?;
    list_plugins_in_root(&root)
}

fn install_zip_into_root(root: &Path, bytes: Vec<u8>) -> Result<SourceManifest, String> {
    if bytes.is_empty() || bytes.len() > MAX_PLUGIN_ARCHIVE_BYTES {
        return Err("invalid_plugin_archive_size".into());
    }
    fs::create_dir_all(root).map_err(|e| e.to_string())?;

    let mut archive = zip::ZipArchive::new(Cursor::new(bytes))
        .map_err(|_| "invalid_plugin_archive".to_owned())?;
    if archive.len() == 0 || archive.len() > MAX_PLUGIN_FILES {
        return Err("invalid_plugin_archive_entries".into());
    }

    let staging = root.join(format!(".staging-{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(&staging).map_err(|e| e.to_string())?;
    let result = (|| -> Result<SourceManifest, String> {
        let mut total_unpacked: u64 = 0;
        for index in 0..archive.len() {
            let mut file = archive
                .by_index(index)
                .map_err(|_| "invalid_plugin_archive".to_owned())?;
            if file.is_dir() || file.is_symlink() {
                continue;
            }
            let name = file
                .name()
                .map_err(|_| "invalid_plugin_path".to_owned())?
                .into_owned();
            if !is_safe_relative_path(&name) {
                return Err("invalid_plugin_path".into());
            }
            let target = staging.join(&name);
            if let Some(parent) = target.parent() {
                fs::create_dir_all(parent).map_err(|e| e.to_string())?;
            }
            let mut out = File::create(&target).map_err(|e| e.to_string())?;
            let mut limited = (&mut file).take(MAX_PLUGIN_UNPACKED_BYTES - total_unpacked + 1);
            let written = io::copy(&mut limited, &mut out).map_err(|e| e.to_string())?;
            total_unpacked = total_unpacked.saturating_add(written);
            if total_unpacked > MAX_PLUGIN_UNPACKED_BYTES {
                return Err("plugin_archive_too_large".into());
            }
        }
        let manifest = read_manifest_from_dir(&staging)?;
        if !staging.join(&manifest.entry).is_file() {
            return Err("missing_plugin_entry".into());
        }
        let dest = root.join(&manifest.id);
        let backup = root.join(format!("{}.bak", manifest.id));
        if backup.exists() {
            fs::remove_dir_all(&backup).map_err(|e| e.to_string())?;
        }
        if dest.exists() {
            fs::rename(&dest, &backup).map_err(|e| e.to_string())?;
        }
        if let Err(err) = fs::rename(&staging, &dest) {
            if backup.exists() {
                let _ = fs::rename(&backup, &dest);
            }
            return Err(err.to_string());
        }
        Ok(manifest)
    })();
    if result.is_err() && staging.exists() {
        let _ = fs::remove_dir_all(&staging);
    }
    result
}

fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut hex = String::with_capacity(64);
    for byte in digest {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    hex
}

fn inspect_zip_manifest(bytes: &[u8]) -> Result<(SourceManifest, String), String> {
    if bytes.is_empty() || bytes.len() > MAX_PLUGIN_ARCHIVE_BYTES {
        return Err("invalid_plugin_archive_size".into());
    }
    let mut archive = zip::ZipArchive::new(Cursor::new(bytes))
        .map_err(|_| "invalid_plugin_archive".to_owned())?;
    if archive.len() == 0 || archive.len() > MAX_PLUGIN_FILES {
        return Err("invalid_plugin_archive_entries".into());
    }
    let mut total_unpacked: u64 = 0;
    let mut manifest_raw: Option<String> = None;
    let mut file_names = Vec::new();
    for index in 0..archive.len() {
        let mut file = archive
            .by_index(index)
            .map_err(|_| "invalid_plugin_archive".to_owned())?;
        if file.is_dir() || file.is_symlink() {
            continue;
        }
        let name = file
            .name()
            .map_err(|_| "invalid_plugin_path".to_owned())?
            .into_owned();
        if !is_safe_relative_path(&name) {
            return Err("invalid_plugin_path".into());
        }
        total_unpacked = total_unpacked.saturating_add(file.size());
        if total_unpacked > MAX_PLUGIN_UNPACKED_BYTES {
            return Err("plugin_archive_too_large".into());
        }
        if name == "manifest.json" {
            let mut raw = String::new();
            let mut limited = (&mut file).take(256 * 1024);
            limited
                .read_to_string(&mut raw)
                .map_err(|_| "invalid_plugin_manifest".to_owned())?;
            manifest_raw = Some(raw);
        }
        file_names.push(name);
    }
    let raw = manifest_raw.ok_or_else(|| "missing_plugin_manifest".to_owned())?;
    let parsed: SourceManifest =
        serde_json::from_str(&raw).map_err(|_| "invalid_plugin_manifest".to_owned())?;
    let manifest = validate_manifest(parsed)?;
    if !file_names.iter().any(|name| name == &manifest.entry) {
        return Err("missing_plugin_entry".into());
    }
    Ok((manifest, sha256_hex(bytes)))
}

pub(crate) fn is_safe_public_https_url(target: &Url) -> bool {
    if target.scheme() != "https" || !target.username().is_empty() || target.password().is_some() {
        return false;
    }
    let Some(host) = target.host_str() else {
        return false;
    };
    let lower = host.to_ascii_lowercase();
    if lower == "localhost" || lower.ends_with(".local") {
        return false;
    }
    let stripped = lower.trim_start_matches('[').trim_end_matches(']');
    if let Ok(ip) = stripped.parse::<IpAddr>() {
        if is_blocked_ip(ip) {
            return false;
        }
    }
    true
}

fn stage_bytes(
    state: &PluginStagingState,
    bytes: Vec<u8>,
    expected_sha256: Option<&str>,
) -> Result<StagedPluginPreview, String> {
    let (manifest, sha256) = inspect_zip_manifest(&bytes)?;
    if let Some(expected) = expected_sha256.map(str::trim).filter(|s| !s.is_empty()) {
        if !expected.eq_ignore_ascii_case(&sha256) {
            return Err("sha256_mismatch".into());
        }
    }
    let size_bytes = bytes.len();
    let stage_id = uuid::Uuid::new_v4().to_string();
    let mut guard = state.staged.lock().map_err(|_| "staging_error".to_owned())?;
    if guard.len() >= MAX_STAGED_ARCHIVES {
        guard.clear();
    }
    guard.insert(stage_id.clone(), bytes);
    Ok(StagedPluginPreview {
        stage_id,
        manifest,
        sha256,
        size_bytes,
    })
}

/// Validate and stage a local `.plipx` archive in memory so the UI can show a permission
/// confirmation dialog before writing anything to disk.
#[tauri::command]
pub fn plugin_stage_zip(
    state: State<'_, PluginStagingState>,
    bytes: Vec<u8>,
    expected_sha256: Option<String>,
) -> Result<StagedPluginPreview, String> {
    stage_bytes(&state, bytes, expected_sha256.as_deref())
}

async fn fetch_public_https_bytes(
    raw_url: &str,
    max_bytes: usize,
    timeout_secs: u64,
    oversize_error: &'static str,
) -> Result<Vec<u8>, String> {
    let mut current = Url::parse(raw_url.trim()).map_err(|_| "invalid_url".to_owned())?;
    if !is_safe_public_https_url(&current) {
        return Err("invalid_url".into());
    }
    let client = crate::http_client::https_only_no_redirect(10, timeout_secs)
        .map_err(|_| "network".to_owned())?;
    for hop in 0..=MAX_PLUGIN_DOWNLOAD_REDIRECTS {
        let mut response = client
            .get(current.clone())
            .send()
            .await
            .map_err(|err| if err.is_timeout() { "timeout".to_owned() } else { "network".to_owned() })?;
        if response.status().is_redirection() {
            if hop == MAX_PLUGIN_DOWNLOAD_REDIRECTS {
                return Err("download_failed".into());
            }
            let Some(loc) = response
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|v| v.to_str().ok())
            else {
                return Err("download_failed".into());
            };
            let next = current.join(loc).map_err(|_| "invalid_url".to_owned())?;
            if !is_safe_public_https_url(&next) {
                return Err("invalid_url".into());
            }
            current = next;
            continue;
        }
        if !response.status().is_success() {
            return Err("download_failed".into());
        }
        if response
            .content_length()
            .is_some_and(|n| n > max_bytes as u64)
        {
            return Err(oversize_error.into());
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|_| "network".to_owned())? {
            if bytes.len().saturating_add(chunk.len()) > max_bytes {
                return Err(oversize_error.into());
            }
            bytes.extend_from_slice(&chunk);
        }
        return Ok(bytes);
    }
    Err("download_failed".into())
}

/// Download a `.plipx` archive over HTTPS (blocking SSRF targets), verify its manifest and
/// optional SHA-256, and stage it for user permission confirmation.
#[tauri::command]
pub async fn plugin_stage_url(
    state: State<'_, PluginStagingState>,
    url: String,
    expected_sha256: Option<String>,
) -> Result<StagedPluginPreview, String> {
    let bytes = fetch_public_https_bytes(
        &url,
        MAX_PLUGIN_ARCHIVE_BYTES,
        45,
        "invalid_plugin_archive_size",
    )
    .await?;
    stage_bytes(&state, bytes, expected_sha256.as_deref())
}

/// Fetch a user-subscribed `registry.json` index over public HTTPS (no cookies, 1 MB cap).
#[tauri::command]
pub async fn plugin_fetch_registry(url: String) -> Result<String, String> {
    let bytes = fetch_public_https_bytes(
        &url,
        MAX_PLUGIN_REGISTRY_BYTES,
        15,
        "registry_too_large",
    )
    .await?;
    String::from_utf8(bytes).map_err(|_| "invalid_registry_utf8".to_owned())
}

#[tauri::command]
pub fn plugin_commit_staged(
    app: AppHandle,
    state: State<'_, PluginStagingState>,
    stage_id: String,
) -> Result<SourceManifest, String> {
    let bytes = {
        let mut guard = state.staged.lock().map_err(|_| "staging_error".to_owned())?;
        guard
            .remove(&stage_id)
            .ok_or_else(|| "staged_plugin_missing".to_owned())?
    };
    let root = plugins_root(&app)?;
    install_zip_into_root(&root, bytes)
}

#[tauri::command]
pub fn plugin_discard_staged(
    state: State<'_, PluginStagingState>,
    stage_id: String,
) -> Result<(), String> {
    let mut guard = state.staged.lock().map_err(|_| "staging_error".to_owned())?;
    guard.remove(&stage_id);
    Ok(())
}

#[tauri::command]
pub fn plugin_install_zip(app: AppHandle, bytes: Vec<u8>) -> Result<SourceManifest, String> {
    let root = plugins_root(&app)?;
    install_zip_into_root(&root, bytes)
}

fn rollback_in_root(root: &Path, plugin_id: &str) -> Result<SourceManifest, String> {
    if !is_valid_plugin_id(plugin_id) {
        return Err("invalid_plugin_id".into());
    }
    let dest = root.join(plugin_id);
    let backup = root.join(format!("{plugin_id}.bak"));
    if !backup.is_dir() {
        return Err("plugin_backup_missing".into());
    }
    let manifest = read_manifest_from_dir(&backup)?;
    if dest.exists() {
        fs::remove_dir_all(&dest).map_err(|e| e.to_string())?;
    }
    fs::rename(&backup, &dest).map_err(|e| e.to_string())?;
    Ok(manifest)
}

#[tauri::command]
pub fn plugin_rollback(app: AppHandle, plugin_id: String) -> Result<SourceManifest, String> {
    let root = plugins_root(&app)?;
    rollback_in_root(&root, &plugin_id)
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginHttpAuthSpec {
    pub kind: String,
    pub origin: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginHttpRequest {
    pub url: String,
    #[serde(default)]
    pub method: Option<String>,
    #[serde(default)]
    pub headers: HashMap<String, String>,
    #[serde(default)]
    pub body: Option<String>,
    #[serde(default)]
    pub timeout_ms: Option<u64>,
    #[serde(default)]
    pub auth: Option<PluginHttpAuthSpec>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginHttpResponse {
    pub status: u16,
    pub url: String,
    pub headers: HashMap<String, String>,
    pub body_text: String,
}

fn is_forbidden_plugin_header(name: &str) -> bool {
    matches!(
        name.to_ascii_lowercase().as_str(),
        "host" | "cookie" | "authorization" | "proxy-authorization" | "content-length" | "origin" | "referer"
    )
}

pub fn plugin_kv_key(plugin_id: &str, key: &str) -> Result<String, String> {
    if !is_valid_plugin_id(plugin_id) {
        return Err("invalid_plugin_id".into());
    }
    let trimmed = key.trim();
    if trimmed.is_empty()
        || trimmed.len() > 128
        || !trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-' | b':'))
    {
        return Err("invalid_plugin_storage_key".into());
    }
    Ok(format!("plugin:{plugin_id}:{trimmed}"))
}

pub(crate) fn read_installed_manifest(app: &AppHandle, plugin_id: &str) -> Result<SourceManifest, String> {
    if !is_valid_plugin_id(plugin_id) {
        return Err("invalid_plugin_id".into());
    }
    let root = plugins_root(app)?;
    read_manifest_from_dir(&root.join(plugin_id))
}

#[tauri::command]
pub fn plugin_read_entry(app: AppHandle, plugin_id: String) -> Result<String, String> {
    let manifest = read_installed_manifest(&app, &plugin_id)?;
    let root = plugins_root(&app)?;
    let entry_path = resolve_plugin_file(&root, &plugin_id, &manifest.entry)?;
    let meta = fs::metadata(&entry_path).map_err(|_| "missing_plugin_entry".to_owned())?;
    if !meta.is_file() || meta.len() as usize > MAX_PLUGIN_ENTRY_BYTES {
        return Err("invalid_plugin_entry".into());
    }
    fs::read_to_string(&entry_path).map_err(|_| "invalid_plugin_entry".to_owned())
}

#[tauri::command]
pub async fn plugin_http_fetch(
    app: AppHandle,
    plugin_id: String,
    request: PluginHttpRequest,
) -> Result<PluginHttpResponse, String> {
    let manifest = read_installed_manifest(&app, &plugin_id)?;
    if !is_https_url_allowed(&request.url, &manifest.domains) {
        return Err("domain_not_allowed".into());
    }
    let method = match request.method.as_deref().unwrap_or("GET").to_ascii_uppercase().as_str() {
        "GET" => Method::GET,
        "POST" => Method::POST,
        "HEAD" => Method::HEAD,
        _ => return Err("method_not_allowed".into()),
    };
    if let Some(auth) = &request.auth {
        if auth.kind != "sapisidhash" || !should_inject_cookie(&request.url, &auth.origin) {
            return Err("invalid_auth_origin".into());
        }
    }
    let timeout_secs = request
        .timeout_ms
        .unwrap_or(15_000)
        .div_ceil(1000)
        .clamp(1, 30);
    let client = crate::http_client::https_only_no_redirect(8, timeout_secs)
        .map_err(|_| "network".to_owned())?;
    let secrets_dir = crate::plugin_secrets::secrets_root(&app)?;
    let mut headers = HeaderMap::new();
    for (k, v) in &request.headers {
        if is_forbidden_plugin_header(k) {
            continue;
        }
        if let (Ok(name), Ok(value)) = (HeaderName::from_bytes(k.as_bytes()), HeaderValue::from_str(v)) {
            headers.insert(name, value);
        }
    }
    if let Some(cookie_header) =
        crate::plugin_secrets::cookie_header_for_request(&secrets_dir, &plugin_id, &request.url)
    {
        if let Ok(value) = HeaderValue::from_str(&cookie_header) {
            headers.insert(reqwest::header::COOKIE, value);
        }
    }
    if let Some(auth) = &request.auth {
        let Some(sapisid) =
            crate::plugin_secrets::sapisid_for_origin(&secrets_dir, &plugin_id, &auth.origin)
        else {
            return Err("auth_required".into());
        };
        let ts = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_err(|_| "network".to_owned())?
            .as_secs();
        let sig = compute_sapisidhash(&sapisid, &auth.origin, ts);
        if let Ok(value) = HeaderValue::from_str(&sig) {
            headers.insert(reqwest::header::AUTHORIZATION, value);
        }
        if let Ok(origin_value) = HeaderValue::from_str(&auth.origin) {
            headers.insert(reqwest::header::ORIGIN, origin_value);
        }
    }
    let mut builder = client.request(method, &request.url).headers(headers);
    if let Some(body) = request.body {
        if body.len() > MAX_PLUGIN_HTTP_BODY_BYTES {
            return Err("request_too_large".into());
        }
        builder = builder.body(body);
    }
    let mut response = builder.send().await.map_err(|err| {
        if err.is_timeout() {
            "timeout".to_owned()
        } else {
            "network".to_owned()
        }
    })?;
    let status = response.status().as_u16();
    let final_url = response.url().to_string();
    let mut set_cookies = Vec::new();
    let mut resp_headers = HashMap::new();
    for (name, value) in response.headers() {
        if name.as_str().eq_ignore_ascii_case("set-cookie") {
            if let Ok(raw_cookie) = value.to_str() {
                set_cookies.push(raw_cookie.to_owned());
            }
            continue;
        }
        if let Ok(text) = value.to_str() {
            resp_headers.insert(name.as_str().to_ascii_lowercase(), text.to_owned());
        }
    }
    if !set_cookies.is_empty() {
        let _ = crate::plugin_secrets::merge_origin_set_cookies(
            &secrets_dir,
            &plugin_id,
            &final_url,
            &set_cookies,
        );
    }
    let mut buf = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| "network".to_owned())? {
        if buf.len().saturating_add(chunk.len()) > MAX_PLUGIN_HTTP_BODY_BYTES {
            return Err("response_too_large".into());
        }
        buf.extend_from_slice(&chunk);
    }
    let body_text = String::from_utf8(buf).map_err(|_| "invalid_response".to_owned())?;
    Ok(PluginHttpResponse {
        status,
        url: final_url,
        headers: resp_headers,
        body_text,
    })
}

fn is_allowed_asset_mime(mime: &str) -> bool {
    matches!(
        mime,
        "image/jpeg" | "image/png" | "image/webp" | "image/gif"
    )
}

fn is_safe_download_redirect(target: &Url, manifest: &SourceManifest) -> bool {
    if target.scheme() != "https" || !target.username().is_empty() || target.password().is_some() {
        return false;
    }
    let Some(host) = target.host_str() else {
        return false;
    };
    let lower = host.to_ascii_lowercase();
    if lower == "localhost" || lower.ends_with(".local") {
        return false;
    }
    let stripped = lower.trim_start_matches('[').trim_end_matches(']');
    if let Ok(ip) = stripped.parse::<IpAddr>() {
        if is_blocked_ip(ip) {
            return false;
        }
    }
    // Book download mirrors often redirect to dedicated CDN/file hosts; still allow only
    // non-private HTTPS targets and NEVER send cookies to a redirected origin unless exact match.
    let _ = manifest;
    true
}

/// Fetch a bounded cover/thumbnail image declared under `manifest.asset_domains`.
/// Never injects cookies or follows redirects.
#[tauri::command]
pub async fn plugin_fetch_asset(
    app: AppHandle,
    plugin_id: String,
    url: String,
) -> Result<String, String> {
    let manifest = read_installed_manifest(&app, &plugin_id)?;
    if manifest.asset_domains.is_empty() || !is_https_url_allowed(&url, &manifest.asset_domains) {
        return Err("asset_domain_not_allowed".into());
    }
    let client = crate::http_client::https_only_no_redirect(5, 8)
        .map_err(|_| "network".to_owned())?;
    let mut response = client
        .get(&url)
        .send()
        .await
        .map_err(|_| "cover_unavailable".to_owned())?;
    let mime = response
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(';').next())
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    if !response.status().is_success()
        || response
            .content_length()
            .is_some_and(|n| n > MAX_PLUGIN_ASSET_BYTES as u64)
        || !is_allowed_asset_mime(&mime)
    {
        return Err("cover_unavailable".into());
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| "cover_unavailable".to_owned())?
    {
        if bytes.len().saturating_add(chunk.len()) > MAX_PLUGIN_ASSET_BYTES {
            return Err("cover_unavailable".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    if bytes.is_empty() {
        return Err("cover_unavailable".into());
    }
    Ok(format!("data:{mime};base64,{}", STANDARD.encode(bytes)))
}

/// Download a bounded binary book/file returned by a plugin without buffering it inside
/// the sandbox JS runtime. Initial URL must match `manifest.domains`; cookies stay bound
/// strictly to exact matching origins across redirects.
#[tauri::command]
pub async fn plugin_download_file(
    app: AppHandle,
    plugin_id: String,
    url: String,
    headers: Option<HashMap<String, String>>,
) -> Result<ipc::Response, String> {
    let manifest = read_installed_manifest(&app, &plugin_id)?;
    if !is_https_url_allowed(&url, &manifest.domains) {
        return Err("domain_not_allowed".into());
    }
    let secrets_dir = crate::plugin_secrets::secrets_root(&app)?;
    let client = crate::http_client::https_only_no_redirect(10, 270)
        .map_err(|_| "network".to_owned())?;

    let mut current = Url::parse(&url).map_err(|_| "invalid_response".to_owned())?;
    let custom_headers = headers.unwrap_or_default();

    for hop in 0..=MAX_PLUGIN_DOWNLOAD_REDIRECTS {
        let mut req_headers = HeaderMap::new();
        for (k, v) in &custom_headers {
            if is_forbidden_plugin_header(k) {
                continue;
            }
            if let (Ok(name), Ok(val)) =
                (HeaderName::from_bytes(k.as_bytes()), HeaderValue::from_str(v))
            {
                req_headers.insert(name, val);
            }
        }
        if let Some(cookie_header) = crate::plugin_secrets::cookie_header_for_request(
            &secrets_dir,
            &plugin_id,
            current.as_str(),
        ) {
            if let Ok(val) = HeaderValue::from_str(&cookie_header) {
                req_headers.insert(reqwest::header::COOKIE, val);
            }
        }
        let mut response = client
            .get(current.clone())
            .headers(req_headers)
            .send()
            .await
            .map_err(|err| {
                if err.is_timeout() {
                    "timeout".to_owned()
                } else {
                    "network".to_owned()
                }
            })?;

        if response.status().is_redirection() {
            if hop == MAX_PLUGIN_DOWNLOAD_REDIRECTS {
                return Err("file_unavailable".into());
            }
            let Some(loc) = response
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|v| v.to_str().ok())
            else {
                return Err("file_unavailable".into());
            };
            let next = current
                .join(loc)
                .map_err(|_| "file_unavailable".to_owned())?;
            if !is_safe_download_redirect(&next, &manifest) {
                return Err("domain_not_allowed".into());
            }
            current = next;
            continue;
        }

        if response.status().as_u16() == 401 || response.status().as_u16() == 403 {
            return Err("auth_required".into());
        }
        if response.status().as_u16() == 429 {
            return Err("rate_limited".into());
        }
        if !response.status().is_success() {
            return Err("file_unavailable".into());
        }
        if response
            .content_length()
            .is_some_and(|n| n > MAX_PLUGIN_DOWNLOAD_BYTES as u64)
        {
            return Err("too_large".into());
        }

        let mut bytes = Vec::new();
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|_| "network".to_owned())?
        {
            if bytes.len().saturating_add(chunk.len()) > MAX_PLUGIN_DOWNLOAD_BYTES {
                return Err("too_large".into());
            }
            bytes.extend_from_slice(&chunk);
        }
        if bytes.is_empty() {
            return Err("file_unavailable".into());
        }
        return Ok(ipc::Response::new(bytes));
    }
    Err("file_unavailable".into())
}

#[tauri::command]
pub async fn plugin_storage_get(
    app: AppHandle,
    plugin_id: String,
    key: String,
) -> Result<Option<String>, String> {
    let scoped = plugin_kv_key(&plugin_id, &key)?;
    crate::db::read_database(&app, move |conn| {
        let mut statement = conn.prepare_cached("SELECT value FROM kv WHERE key = ?1")?;
        statement.query_row(params![scoped], |row| row.get(0)).optional()
    })
    .await
}

#[tauri::command]
pub async fn plugin_storage_set(
    app: AppHandle,
    plugin_id: String,
    key: String,
    value: String,
) -> Result<(), String> {
    if value.len() > MAX_PLUGIN_KV_VALUE_BYTES {
        return Err("plugin_storage_value_too_large".into());
    }
    let scoped = plugin_kv_key(&plugin_id, &key)?;
    crate::db::with_db(&app, move |conn| {
        conn.execute(
            "INSERT OR REPLACE INTO kv (key, value) VALUES (?1, ?2)",
            params![scoped, value],
        )
        .map(|_| ())
        .map_err(|e| e.to_string())
    })
    .await
}

#[tauri::command]
pub async fn plugin_storage_remove(
    app: AppHandle,
    plugin_id: String,
    key: String,
) -> Result<(), String> {
    let scoped = plugin_kv_key(&plugin_id, &key)?;
    crate::db::with_db(&app, move |conn| {
        conn.execute("DELETE FROM kv WHERE key = ?1", params![scoped])
            .map(|_| ())
            .map_err(|e| e.to_string())
    })
    .await
}

#[tauri::command]
pub async fn plugin_uninstall(
    app: AppHandle,
    plugin_id: String,
    clear_auth: Option<bool>,
) -> Result<(), String> {
    if !is_valid_plugin_id(&plugin_id) {
        return Err("invalid_plugin_id".into());
    }
    let root = plugins_root(&app)?;
    let dest = root.join(&plugin_id);
    let backup = root.join(format!("{plugin_id}.bak"));
    if dest.exists() {
        fs::remove_dir_all(&dest).map_err(|e| e.to_string())?;
    }
    if backup.exists() {
        fs::remove_dir_all(&backup).map_err(|e| e.to_string())?;
    }
    if clear_auth.unwrap_or(false) {
        let secrets_dir = crate::plugin_secrets::secrets_root(&app)?;
        crate::plugin_secrets::clear_plugin_secrets(&secrets_dir, &plugin_id)?;
    }
    let start = format!("plugin:{plugin_id}:");
    let end = format!("plugin:{plugin_id};");
    crate::db::with_db(&app, move |conn| {
        conn.execute(
            "DELETE FROM kv WHERE key >= ?1 AND key < ?2",
            params![start, end],
        )
        .map(|_| ())
        .map_err(|e| e.to_string())
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_https_domain_allowlist_and_blocks_ssrf() {
        let domains = vec!["z-library.sk".to_owned(), "*.cdn-zlib.sk".to_owned()];
        assert!(is_https_url_allowed("https://z-library.sk/eapi/book/search", &domains));
        assert!(is_https_url_allowed("https://covers.cdn-zlib.sk/1.jpg", &domains));
        assert!(!is_https_url_allowed("https://evilcdn-zlib.sk/1.jpg", &domains));
        assert!(!is_https_url_allowed("http://z-library.sk/eapi/book/search", &domains));
        assert!(!is_https_url_allowed("https://user:pass@z-library.sk/", &domains));
        let all = vec!["127.0.0.1".to_owned(), "localhost".to_owned(), "169.254.169.254".to_owned()];
        assert!(!is_https_url_allowed("https://127.0.0.1/latest", &all));
        assert!(!is_https_url_allowed("https://localhost/admin", &all));
        assert!(!is_https_url_allowed("https://169.254.169.254/meta", &all));
    }

    #[test]
    fn injects_cookies_only_for_exact_origin() {
        assert!(should_inject_cookie("https://z-library.sk/a", "https://z-library.sk"));
        assert!(!should_inject_cookie("https://covers.z-library.sk/a", "https://z-library.sk"));
        assert!(!should_inject_cookie("https://z-library.sk:8443/a", "https://z-library.sk"));
        assert!(!should_inject_cookie("http://z-library.sk/a", "https://z-library.sk"));
    }

    #[test]
    fn computes_deterministic_sapisidhash() {
        let header = compute_sapisidhash("secret_id", "https://www.youtube.com", 1_700_000_000);
        assert!(header.starts_with("SAPISIDHASH 1700000000_"));
        assert_eq!(header.len(), "SAPISIDHASH 1700000000_".len() + 40);
        assert_eq!(header, compute_sapisidhash("secret_id", "https://www.youtube.com", 1_700_000_000));
    }

    #[test]
    fn rejects_path_traversal_in_plugin_files() {
        let root = Path::new("/tmp/plip-plugins");
        assert!(resolve_plugin_file(root, "plip.zlib", "index.js").is_ok());
        assert!(resolve_plugin_file(root, "../evil", "index.js").is_err());
        assert!(resolve_plugin_file(root, "plip.zlib", "../other/index.js").is_err());
        assert!(resolve_plugin_file(root, "plip.zlib", "/etc/passwd").is_err());
    }

    #[test]
    fn isolates_plugin_storage_keys_and_blocks_spoofed_headers() {
        assert_eq!(
            plugin_kv_key("plip.zlib", "preferred_site").unwrap(),
            "plugin:plip.zlib:preferred_site"
        );
        assert!(plugin_kv_key("../bad", "k").is_err());
        assert!(plugin_kv_key("plip.zlib", "bad key/with slash").is_err());
        assert!(is_forbidden_plugin_header("Cookie"));
        assert!(is_forbidden_plugin_header("Authorization"));
        assert!(is_forbidden_plugin_header("Host"));
        assert!(!is_forbidden_plugin_header("Accept-Language"));
    }

    fn build_zip(files: &[(&str, &str)]) -> Vec<u8> {
        use std::io::Write;
        let mut cursor = Cursor::new(Vec::new());
        {
            let mut writer = zip::ZipWriter::new(&mut cursor);
            let options = zip::write::SimpleFileOptions::default();
            for (name, body) in files {
                writer.start_file(*name, options).unwrap();
                writer.write_all(body.as_bytes()).unwrap();
            }
            writer.finish().unwrap();
        }
        cursor.into_inner()
    }

    #[test]
    fn installs_updates_rolls_back_and_rejects_zip_slip() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("plugins");

        let bad_zip = build_zip(&[("../escape.js", "evil()")]);
        assert_eq!(
            install_zip_into_root(&root, bad_zip).unwrap_err(),
            "invalid_plugin_path"
        );

        let v1_manifest = serde_json::json!({
            "id": "plip.zlib",
            "name": "Zlib Source",
            "version": "1.0.0",
            "minAppVersion": "1.0.0",
            "platforms": ["desktop"],
            "capabilities": ["book-search"],
            "domains": ["z-library.sk"],
            "entry": "index.js"
        })
        .to_string();
        let v1_zip = build_zip(&[("manifest.json", &v1_manifest), ("index.js", "module.exports = { v: 1 };")]);
        assert_eq!(install_zip_into_root(&root, v1_zip).unwrap().version, "1.0.0");
        assert_eq!(list_plugins_in_root(&root).unwrap()[0].has_backup, false);

        let v2_manifest = v1_manifest.replace("1.0.0", "1.1.0");
        let v2_zip = build_zip(&[("manifest.json", &v2_manifest), ("index.js", "module.exports = { v: 2 };")]);
        assert_eq!(install_zip_into_root(&root, v2_zip).unwrap().version, "1.1.0");
        let listed = list_plugins_in_root(&root).unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].manifest.version, "1.1.0");
        assert_eq!(listed[0].has_backup, true);

        let rolled = rollback_in_root(&root, "plip.zlib").unwrap();
        assert_eq!(rolled.version, "1.0.0");
        assert_eq!(list_plugins_in_root(&root).unwrap()[0].has_backup, false);
        assert!(fs::read_to_string(root.join("plip.zlib/index.js")).unwrap().contains("v: 1"));
    }

    #[test]
    fn validates_asset_mimes_and_blocks_private_download_redirects() {
        assert!(is_allowed_asset_mime("image/jpeg"));
        assert!(is_allowed_asset_mime("image/webp"));
        assert!(!is_allowed_asset_mime("text/html"));
        assert!(!is_allowed_asset_mime("image/svg+xml"));

        let manifest = validate_manifest(SourceManifest {
            id: "plip.zlib".into(),
            name: "Zlib".into(),
            version: "1.0.0".into(),
            min_app_version: "1.0.0".into(),
            platforms: vec!["desktop".into()],
            capabilities: vec!["book-download".into()],
            domains: vec!["z-library.sk".into()],
            asset_domains: vec!["*.cdn-zlib.sk".into()],
            url_match_patterns: vec![],
            auth: None,
            entry: "index.js".into(),
            locales: HashMap::new(),
        })
        .unwrap();

        assert!(is_safe_download_redirect(
            &Url::parse("https://dln1.example-cdn.net/book.epub").unwrap(),
            &manifest
        ));
        assert!(!is_safe_download_redirect(
            &Url::parse("http://dln1.example-cdn.net/book.epub").unwrap(),
            &manifest
        ));
        assert!(!is_safe_download_redirect(
            &Url::parse("https://127.0.0.1/secret").unwrap(),
            &manifest
        ));
        assert!(!is_safe_download_redirect(
            &Url::parse("https://169.254.169.254/latest/meta-data").unwrap(),
            &manifest
        ));
    }

    #[test]
    fn stages_validates_sha256_and_commits_staged_archive() {
        let state = PluginStagingState::default();
        let manifest_json = serde_json::json!({
            "id": "plip.zlib",
            "name": "Zlib Source",
            "version": "1.0.0",
            "minAppVersion": "1.0.2",
            "platforms": ["desktop"],
            "capabilities": ["book-search"],
            "domains": ["z-library.sk"],
            "entry": "index.js"
        })
        .to_string();
        let archive = build_zip(&[("manifest.json", &manifest_json), ("index.js", "module.exports = {};")]);
        let expected = sha256_hex(&archive);

        assert_eq!(
            stage_bytes(&state, archive.clone(), Some("0000deadbeef")).unwrap_err(),
            "sha256_mismatch"
        );
        let preview = stage_bytes(&state, archive, Some(&expected)).unwrap();
        assert_eq!(preview.manifest.id, "plip.zlib");
        assert_eq!(preview.sha256, expected);

        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("plugins");
        let staged_bytes = state.staged.lock().unwrap().remove(&preview.stage_id).unwrap();
        let installed = install_zip_into_root(&root, staged_bytes).unwrap();
        assert_eq!(installed.id, "plip.zlib");
    }

    #[test]
    fn validates_manifest_error_branches_and_ssrf_url_guards() {
        let valid = SourceManifest {
            id: "plip.sample".into(),
            name: "Sample".into(),
            version: "1.0.0".into(),
            min_app_version: "1.0.2".into(),
            platforms: vec!["desktop".into()],
            capabilities: vec!["book-search".into()],
            domains: vec!["example.com".into()],
            asset_domains: vec!["*.cdn.example.com".into()],
            url_match_patterns: vec![],
            auth: None,
            entry: "index.js".into(),
            locales: HashMap::new(),
        };
        assert!(validate_manifest(valid.clone()).is_ok());

        let mut bad = valid.clone();
        bad.id = "../escape".into();
        assert_eq!(validate_manifest(bad).unwrap_err(), "invalid_plugin_id");

        let mut bad = valid.clone();
        bad.version = "1.0".into();
        assert_eq!(validate_manifest(bad).unwrap_err(), "invalid_plugin_version");

        let mut bad = valid.clone();
        bad.capabilities = vec!["shell-exec".into()];
        assert_eq!(validate_manifest(bad).unwrap_err(), "invalid_plugin_capabilities");

        let mut bad = valid.clone();
        bad.platforms = vec!["dos".into()];
        assert_eq!(validate_manifest(bad).unwrap_err(), "invalid_plugin_platforms");

        let mut bad = valid.clone();
        bad.domains = vec!["*".into()];
        assert_eq!(validate_manifest(bad).unwrap_err(), "invalid_plugin_domains");

        let mut bad = valid.clone();
        bad.asset_domains = vec!["localhost".into()];
        assert_eq!(validate_manifest(bad).unwrap_err(), "invalid_plugin_asset_domains");

        let mut bad = valid;
        bad.entry = "../index.js".into();
        assert_eq!(validate_manifest(bad).unwrap_err(), "invalid_plugin_entry");

        for blocked in [
            "http://example.com/plugin.plipx",
            "https://user:pass@example.com/plugin.plipx",
            "https://localhost/plugin.plipx",
            "https://service.local/plugin.plipx",
            "https://10.0.0.1/plugin.plipx",
            "https://100.64.0.1/plugin.plipx",
            "https://169.254.169.254/latest",
            "https://[::1]/plugin.plipx",
            "https://[fc00::1]/plugin.plipx",
            "https://[::ffff:127.0.0.1]/plugin.plipx",
        ] {
            let parsed = Url::parse(blocked).unwrap();
            assert!(!is_safe_public_https_url(&parsed), "expected blocked: {blocked}");
        }
        assert!(is_safe_public_https_url(&Url::parse("https://plip.ycheung.cn/plugins/registry.json").unwrap()));
    }

    #[test]
    fn rejects_incomplete_archives_evicts_staging_overflow_and_reports_missing_rollback() {
        assert_eq!(inspect_zip_manifest(&[]).unwrap_err(), "invalid_plugin_archive_size");
        assert_eq!(
            inspect_zip_manifest(&build_zip(&[("index.js", "module.exports = {};")])).unwrap_err(),
            "missing_plugin_manifest"
        );
        let manifest_json = serde_json::json!({
            "id": "plip.test",
            "name": "Test",
            "version": "1.0.0",
            "minAppVersion": "1.0.2",
            "platforms": ["desktop"],
            "capabilities": ["book-search"],
            "domains": ["example.com"],
            "entry": "missing.js"
        })
        .to_string();
        assert_eq!(
            inspect_zip_manifest(&build_zip(&[("manifest.json", &manifest_json)])).unwrap_err(),
            "missing_plugin_entry"
        );

        let valid_manifest = manifest_json.replace("missing.js", "index.js");
        let valid_zip = build_zip(&[("manifest.json", &valid_manifest), ("index.js", "module.exports = {};")]);
        let state = PluginStagingState::default();
        for _ in 0..=MAX_STAGED_ARCHIVES {
            stage_bytes(&state, valid_zip.clone(), None).unwrap();
        }
        assert_eq!(state.staged.lock().unwrap().len(), 1);

        let dir = tempfile::tempdir().unwrap();
        assert_eq!(
            rollback_in_root(dir.path(), "plip.test").unwrap_err(),
            "plugin_backup_missing"
        );
    }
}
