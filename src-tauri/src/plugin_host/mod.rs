//! Host-side foundation for external `.plipx` source plugins.
//!
//! Responsibilities kept strictly inside the native host:
//! - Validate `manifest.json` before installation or activation.
//! - Enforce HTTPS-only, domain-allowlisted, SSRF-protected requests.
//! - Inject cookies strictly by exact `origin` (scheme + host + port).
//! - Compute declarative request signatures (e.g. `SAPISIDHASH`) without
//!   ever exposing plaintext cookies to the plugin sandbox.
//! - Safely install, update, and uninstall plugin archives under
//!   `<app_data_dir>/plugins/`.

use crate::http_client::is_blocked_hostname;
use base64::{engine::general_purpose::STANDARD, Engine};
use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use reqwest::{Method, Url};
use ring::digest;
use ring::signature::{self, UnparsedPublicKey};
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{self, File};
use std::io::{self, Cursor, Read};
use std::path::{Component, Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::{ipc, AppHandle, Emitter, Manager, State};
use tauri_plugin_fs::FilePath;

const MAX_PLUGIN_ARCHIVE_BYTES: usize = 8 * 1024 * 1024;
const MAX_PLUGIN_REGISTRY_BYTES: usize = 1024 * 1024;
const MAX_PLUGIN_UNPACKED_BYTES: u64 = 16 * 1024 * 1024;
const MAX_PLUGIN_FILES: usize = 128;
const MAX_PLUGIN_ENTRY_BYTES: usize = 2 * 1024 * 1024;
const MAX_PLUGIN_ICON_BYTES: usize = 64 * 1024;
const MAX_PLUGIN_HTTP_BODY_BYTES: usize = 4 * 1024 * 1024;
const MAX_PLUGIN_KV_VALUE_BYTES: usize = 256 * 1024;
const MAX_PLUGIN_KV_KEYS: i64 = 256;
const MAX_PLUGIN_ASSET_BYTES: usize = 2 * 1024 * 1024;
const MAX_PLUGIN_DOWNLOAD_BYTES: usize = 256 * 1024 * 1024;
const MAX_PLUGIN_DOWNLOAD_REDIRECTS: usize = 5;
const MAX_PLUGIN_URL_MATCH_PATTERNS: usize = 32;
const MAX_PLUGIN_SETTINGS: usize = 24;
const MAX_SETTING_OPTIONS: usize = 32;
const MAX_STAGED_ARCHIVES: usize = 3;
const PLUGIN_TRUST_RECORD_FILE: &str = ".plip-trust.json";
const PLUGIN_TRUST_SCHEMA_VERSION: u32 = 1;
const PLUGIN_PREV_ROOT_DIR: &str = ".prev";

const TRUST_LEVEL_BUNDLED_OFFICIAL: &str = "bundled-official";
const TRUST_LEVEL_VERIFIED_OFFICIAL: &str = "verified-official";
const TRUST_LEVEL_VERIFIED_TRUSTED_PUBLISHER: &str = "verified-trusted-publisher";
const TRUST_LEVEL_VERIFIED_PUBLISHER: &str = "verified-publisher";
const TRUST_LEVEL_UNVERIFIED: &str = "unverified";
const TRUST_LEVEL_DEV_WORKSPACE: &str = "dev-workspace";

const BUNDLED_DEFAULT_FEATURE_ASSETS: &[(&str, &str)] = &[
    ("plip.notes", "default-plugins/plip.notes.plipx"),
    ("plip.ai", "default-plugins/plip.ai.plipx"),
];

/// Serializes plugin filesystem lifecycle transitions (install / uninstall).
static LIFECYCLE_LOCK: Mutex<()> = Mutex::new(());

struct StagedArchive {
    bytes: Vec<u8>,
    manifest: SourceManifest,
    sha256: String,
    trust_level: String,
    signature_verification: PluginSignatureVerification,
    signature: Option<PluginSignatureSpec>,
    order: u64,
}

#[derive(Default)]
struct StagingStore {
    entries: HashMap<String, StagedArchive>,
    next_order: u64,
}

#[derive(Default)]
pub struct PluginStagingState {
    staged: Mutex<StagingStore>,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginSignatureSpec {
    pub algorithm: String,
    pub key_id: String,
    pub value: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub public_key: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginSignatureVerification {
    /// `"verified-official"` | `"verified-publisher"` | `"unverified"`
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub publisher: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub public_key_fingerprint: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstalledPluginTrustRecord {
    pub schema_version: u32,
    pub plugin_id: String,
    pub kind: String,
    pub version: String,
    pub archive_sha256: String,
    pub manifest_sha256: String,
    pub entry_path: String,
    pub entry_sha256: String,
    pub file_digests: BTreeMap<String, String>,
    pub trust_level: String,
    pub signature_verification: PluginSignatureVerification,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub signature: Option<PluginSignatureSpec>,
    pub capabilities: Vec<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StagedPluginPreview {
    pub stage_id: String,
    pub manifest: SourceManifest,
    pub sha256: String,
    pub size_bytes: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub icon_data_url: Option<String>,
    pub signature_verification: PluginSignatureVerification,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginSettingOption {
    pub value: String,
    pub label: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginSettingField {
    pub key: String,
    #[serde(rename = "type")]
    pub field_type: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub placeholder: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub required: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub options: Option<Vec<PluginSettingOption>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max: Option<f64>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PluginResourceMap {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub theme: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub locale: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompts: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceManifest {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    pub version: String,
    pub min_app_version: String,
    pub platforms: Vec<String>,
    pub capabilities: Vec<String>,
    #[serde(default)]
    pub domains: Vec<String>,
    #[serde(default)]
    pub asset_domains: Vec<String>,
    #[serde(default)]
    pub url_match_patterns: Vec<String>,
    #[serde(default)]
    pub auth: Option<Value>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub settings: Vec<PluginSettingField>,
    #[serde(default)]
    pub entry: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resources: Option<PluginResourceMap>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    #[serde(default)]
    pub locales: HashMap<String, HashMap<String, String>>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstalledPluginInfo {
    pub manifest: SourceManifest,
    pub enabled: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub icon_data_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub signature_verification: Option<PluginSignatureVerification>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub archive_sha256: Option<String>,
    pub needs_trust_migration: bool,
    #[serde(default)]
    pub has_rollback: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginDownloadProgress {
    pub download_id: String,
    pub plugin_id: String,
    pub downloaded_bytes: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub percent: Option<u8>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginStagedDownload {
    pub download_id: String,
    pub path: String,
    pub size_bytes: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content_type: Option<String>,
}

fn plugin_download_cancels() -> &'static Mutex<HashMap<String, tokio::sync::watch::Sender<bool>>> {
    static CANCELS: OnceLock<Mutex<HashMap<String, tokio::sync::watch::Sender<bool>>>> =
        OnceLock::new();
    CANCELS.get_or_init(|| Mutex::new(HashMap::new()))
}

struct DownloadCancelGuard {
    download_id: String,
}

impl Drop for DownloadCancelGuard {
    fn drop(&mut self) {
        if let Ok(mut map) = plugin_download_cancels().lock() {
            map.remove(&self.download_id);
        }
    }
}

fn is_valid_download_id(id: &str) -> bool {
    (4..=64).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

fn sanitize_download_filename(raw: &str) -> String {
    let leaf = raw
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("")
        .trim()
        .trim_start_matches('.');
    let cleaned: String = leaf
        .chars()
        .map(|ch| {
            if ch.is_control() || matches!(ch, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*')
            {
                '_'
            } else {
                ch
            }
        })
        .collect();
    let trimmed = cleaned.trim().trim_end_matches(['.', ' ']);
    if trimmed.is_empty() || trimmed == "." || trimmed == ".." {
        return "book.bin".to_owned();
    }
    if trimmed.chars().count() <= 180 {
        return trimmed.to_owned();
    }
    if let Some((stem, ext)) = trimmed.rsplit_once('.') {
        if !ext.is_empty() && ext.chars().count() <= 16 {
            let max_stem = 180usize.saturating_sub(ext.chars().count() + 1);
            let short_stem: String = stem.chars().take(max_stem).collect();
            let short_stem = short_stem.trim_end_matches(['.', ' ']);
            if !short_stem.is_empty() {
                return format!("{short_stem}.{ext}");
            }
        }
    }
    trimmed.chars().take(180).collect()
}

fn plugin_downloads_root(root: &Path) -> PathBuf {
    root.join(".downloads")
}

fn plugin_prev_dir(root: &Path, plugin_id: &str) -> PathBuf {
    root.join(PLUGIN_PREV_ROOT_DIR).join(plugin_id)
}

pub(crate) fn has_rollback_in_root(root: &Path, plugin_id: &str) -> bool {
    if !is_valid_plugin_id(plugin_id) {
        return false;
    }
    let prev_root = root.join(PLUGIN_PREV_ROOT_DIR);
    if fs::symlink_metadata(&prev_root)
        .map(|m| m.file_type().is_symlink())
        .unwrap_or(false)
    {
        return false;
    }
    let prev_dir = prev_root.join(plugin_id);
    fs::symlink_metadata(&prev_dir)
        .map(|m| m.is_dir() && !m.file_type().is_symlink())
        .unwrap_or(false)
        && prev_dir.join("manifest.json").is_file()
}

fn remove_rollback_snapshot(root: &Path, plugin_id: &str) {
    let prev_dir = plugin_prev_dir(root, plugin_id);
    if prev_dir.is_dir() {
        let _ = fs::remove_dir_all(&prev_dir);
    } else if prev_dir.exists() {
        let _ = fs::remove_file(&prev_dir);
    }
    invalidate_manifest_cache(&prev_dir);
}

fn is_rollback_snapshot_usable_with_bundled(
    root: &Path,
    plugin_id: &str,
    bundled_asset_bytes: Option<&[u8]>,
) -> bool {
    if !has_rollback_in_root(root, plugin_id) {
        return false;
    }
    let prev_dir = plugin_prev_dir(root, plugin_id);
    match read_trust_record_from_dir(&prev_dir) {
        Ok(Some(record)) => {
            if record.schema_version != PLUGIN_TRUST_SCHEMA_VERSION
                || record.plugin_id != plugin_id
            {
                return false;
            }
            if record.trust_level == TRUST_LEVEL_BUNDLED_OFFICIAL {
                if let Some(asset_bytes) = bundled_asset_bytes {
                    if let Ok((bundled_manifest, _)) = extract_archive_file_digests(asset_bytes) {
                        if bundled_manifest.id == record.plugin_id
                            && bundled_manifest.version == record.version
                            && sha256_hex(asset_bytes) == record.archive_sha256
                        {
                            return true;
                        }
                    }
                }
                #[cfg(debug_assertions)]
                {
                    if matches_dev_workspace_file_digests(
                        &record.plugin_id,
                        &record.entry_path,
                        &record.file_digests,
                    ) {
                        return true;
                    }
                }
                return false;
            }
            #[cfg(not(debug_assertions))]
            if record.trust_level == TRUST_LEVEL_DEV_WORKSPACE {
                return false;
            }
            true
        }
        Ok(None) => {
            let Ok(prev_manifest) = read_manifest_from_dir(&prev_dir) else {
                return false;
            };
            if is_feature_manifest(&prev_manifest) {
                if let Some(asset_bytes) = bundled_asset_bytes {
                    if let Ok((bundled_manifest, _)) = extract_archive_file_digests(asset_bytes) {
                        return bundled_manifest.id == prev_manifest.id
                            && bundled_manifest.version == prev_manifest.version;
                    }
                }
                return false;
            }
            true
        }
        Err(_) => false,
    }
}

fn disabled_marker_path(root: &Path, plugin_id: &str) -> PathBuf {
    root.join(format!("{plugin_id}.disabled"))
}

pub(crate) fn is_plugin_enabled_in_root(root: &Path, plugin_id: &str) -> bool {
    !disabled_marker_path(root, plugin_id).exists()
}

fn set_plugin_enabled_in_root(root: &Path, plugin_id: &str, enabled: bool) -> Result<bool, String> {
    if !is_valid_plugin_id(plugin_id) {
        return Err("invalid_plugin_id".into());
    }
    let _lifecycle_guard = LIFECYCLE_LOCK
        .lock()
        .map_err(|_| "lifecycle_lock_error".to_owned())?;
    if !root.join(plugin_id).is_dir() {
        return Err("plugin_not_installed".into());
    }
    let marker = disabled_marker_path(root, plugin_id);
    if enabled {
        if let Err(err) = fs::remove_file(&marker) {
            if err.kind() != io::ErrorKind::NotFound {
                return Err(err.to_string());
            }
        }
    } else {
        fs::write(&marker, b"").map_err(|e| e.to_string())?;
    }
    Ok(enabled)
}

fn ensure_plugin_enabled(app: &AppHandle, plugin_id: &str) -> Result<(), String> {
    if !is_valid_plugin_id(plugin_id) {
        return Err("invalid_plugin_id".into());
    }
    let root = plugins_root(app)?;
    if !is_plugin_enabled_in_root(&root, plugin_id) {
        return Err("plugin_disabled".into());
    }
    Ok(())
}

pub fn is_valid_plugin_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    (2..=64).contains(&bytes.len())
        && (bytes[0].is_ascii_lowercase() || bytes[0].is_ascii_digit())
        && !id.contains("..")
        && !id.ends_with('.')
        && !id.ends_with('-')
        && !id.ends_with(".bak")
        && bytes
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'.' | b'_' | b'-'))
}

fn parse_semver_core(value: &str) -> Option<(u64, u64, u64)> {
    let core = value.split('-').next()?;
    let mut parts = core.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next()?.parse::<u64>().ok()?;
    let patch = parts.next()?.parse::<u64>().ok()?;
    if parts.next().is_some() {
        return None;
    }
    Some((major, minor, patch))
}

fn is_valid_semver(value: &str) -> bool {
    let (core, pre) = match value.split_once('-') {
        Some((c, p)) => (c, Some(p)),
        None => (value, None),
    };
    let parts: Vec<&str> = core.split('.').collect();
    if parts.len() != 3
        || !parts
            .iter()
            .all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()))
    {
        return false;
    }
    match pre {
        None => true,
        Some(p) => {
            !p.is_empty()
                && p.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-'))
        }
    }
}

pub fn compare_semver(left: &str, right: &str) -> std::cmp::Ordering {
    let a = parse_semver_core(left).unwrap_or((0, 0, 0));
    let b = parse_semver_core(right).unwrap_or((0, 0, 0));
    a.cmp(&b)
}

pub fn current_plugin_platform() -> &'static str {
    #[cfg(target_os = "ios")]
    {
        "ios"
    }
    #[cfg(target_os = "android")]
    {
        "android"
    }
    #[cfg(not(any(target_os = "ios", target_os = "android")))]
    {
        "desktop"
    }
}

pub fn check_manifest_compatibility(
    manifest: &SourceManifest,
    app_version: &str,
    platform: &str,
) -> Result<(), String> {
    if !manifest.platforms.iter().any(|p| p == platform) {
        return Err("unsupported_platform".into());
    }
    if compare_semver(app_version, &manifest.min_app_version) == std::cmp::Ordering::Less {
        return Err("app_version_too_old".into());
    }
    Ok(())
}

pub fn is_safe_domain_pattern(pattern: &str) -> bool {
    if pattern.is_empty() || pattern.len() > 253 {
        return false;
    }
    let host = pattern.strip_prefix("*.").unwrap_or(pattern);
    let labels: Vec<&str> = host.split('.').collect();
    if labels.len() < 2 {
        return false;
    }
    let Some(tld) = labels.last() else {
        return false;
    };
    if tld.len() < 2 || !tld.bytes().all(|b| b.is_ascii_alphabetic()) {
        return false;
    }
    if is_blocked_hostname(host) {
        return false;
    }
    labels.iter().all(|label| {
        !label.is_empty()
            && label.len() <= 63
            && !label.starts_with('-')
            && !label.ends_with('-')
            && label
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-')
    })
}

pub fn is_valid_url_match_pattern(pattern: &str) -> bool {
    if pattern.is_empty() || pattern.len() > 256 {
        return false;
    }
    let Some(rest) = pattern.strip_prefix("https://") else {
        return false;
    };
    let Some((host, path)) = rest.split_once('/') else {
        return false;
    };
    if host.is_empty()
        || !is_safe_domain_pattern(host)
        || path
            .bytes()
            .any(|b| b < 0x20 || b == 0x7f || b.is_ascii_whitespace())
    {
        return false;
    }
    true
}

fn validate_manifest_auth(auth: &Value) -> Result<(), String> {
    let obj = auth
        .as_object()
        .ok_or_else(|| "invalid_plugin_auth".to_owned())?;
    let kind = obj
        .get("type")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "invalid_plugin_auth".to_owned())?;
    match kind {
        "none" => Ok(()),
        "form" => {
            let fields = obj
                .get("fields")
                .and_then(|v| v.as_array())
                .ok_or_else(|| "invalid_plugin_auth".to_owned())?;
            if fields.is_empty() || fields.len() > 16 {
                return Err("invalid_plugin_auth".into());
            }
            for field in fields {
                let fobj = field
                    .as_object()
                    .ok_or_else(|| "invalid_plugin_auth".to_owned())?;
                let name = fobj
                    .get("name")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .unwrap_or("");
                let label = fobj
                    .get("label")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .unwrap_or("");
                let ftype = fobj.get("type").and_then(|v| v.as_str()).unwrap_or("");
                if name.is_empty()
                    || name.len() > 64
                    || label.is_empty()
                    || label.len() > 128
                    || !matches!(ftype, "text" | "email" | "password")
                {
                    return Err("invalid_plugin_auth".into());
                }
            }
            Ok(())
        }
        "webview-cookies" => {
            let login_raw = obj
                .get("loginUrl")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .ok_or_else(|| "invalid_plugin_auth".to_owned())?;
            let login_url =
                Url::parse(login_raw).map_err(|_| "invalid_plugin_auth".to_owned())?;
            if !is_safe_public_https_url(&login_url) {
                return Err("invalid_plugin_auth".into());
            }
            let Some(login_host) = login_url.host_str() else {
                return Err("invalid_plugin_auth".into());
            };
            if !is_safe_domain_pattern(login_host.trim_end_matches('.')) {
                return Err("invalid_plugin_auth".into());
            }
            let cookie_domains = obj
                .get("cookieDomains")
                .and_then(|v| v.as_array())
                .ok_or_else(|| "invalid_plugin_auth".to_owned())?;
            if cookie_domains.is_empty() || cookie_domains.len() > 32 {
                return Err("invalid_plugin_auth".into());
            }
            for domain in cookie_domains {
                let Some(raw) = domain.as_str() else {
                    return Err("invalid_plugin_auth".into());
                };
                if !is_safe_domain_pattern(raw.trim().trim_start_matches('.')) {
                    return Err("invalid_plugin_auth".into());
                }
            }
            let signed_in = obj
                .get("signedInCookies")
                .and_then(|v| v.as_array())
                .ok_or_else(|| "invalid_plugin_auth".to_owned())?;
            if signed_in.is_empty() || signed_in.len() > 32 {
                return Err("invalid_plugin_auth".into());
            }
            for cookie_name in signed_in {
                let Some(name) = cookie_name.as_str() else {
                    return Err("invalid_plugin_auth".into());
                };
                if !crate::plugin_secrets::is_valid_cookie_name(name) {
                    return Err("invalid_plugin_auth".into());
                }
            }
            if let Some(flag) = obj.get("allowBrowserCookieImport") {
                if !flag.is_boolean() {
                    return Err("invalid_plugin_auth".into());
                }
            }
            Ok(())
        }
        _ => Err("invalid_plugin_auth".into()),
    }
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

fn skip_to_line_terminator(code: &str, start: usize) -> usize {
    for (offset, ch) in code[start..].char_indices() {
        if matches!(ch, '\n' | '\r' | '\u{2028}' | '\u{2029}') {
            return start + offset + ch.len_utf8();
        }
    }
    code.len()
}

/// Mirrors `findForbiddenPluginSyntax` in `src/core/plugins/sandboxRunner.ts`:
/// rejects `import(...)` and `import.meta` (including spread syntax `...import(`,
/// all ECMAScript line terminators, and Annex B HTML comments `<!--` / `-->`),
/// while allowing single-dot property access (`obj.import(...)`) and identifiers
/// (`reimport(...)`, `importer`).
pub fn has_forbidden_import_syntax(code: &str) -> bool {
    let bytes = code.as_bytes();
    let needle = b"import";
    if bytes.len() < needle.len() + 1 {
        return false;
    }
    let mut i = 0;
    while i + needle.len() < bytes.len() {
        if &bytes[i..i + needle.len()] == needle {
            let boundary_ok = i == 0 || {
                let prev = bytes[i - 1];
                let is_single_dot_property = prev == b'.' && (i < 2 || bytes[i - 2] != b'.');
                !prev.is_ascii_alphanumeric()
                    && !matches!(prev, b'_' | b'$')
                    && !is_single_dot_property
            };
            if boundary_ok {
                let mut j = i + needle.len();
                loop {
                    // Skip whitespace (ASCII and Unicode) and JS comments.
                    while j < bytes.len() {
                        if bytes[j].is_ascii_whitespace() {
                            j += 1;
                        } else if let Some(ch) =
                            code[j..].chars().next().filter(|c| c.is_whitespace() || *c == '\u{feff}')
                        {
                            j += ch.len_utf8();
                        } else {
                            break;
                        }
                    }
                    if bytes[j..].starts_with(b"/*") {
                        if let Some(end) = code[j + 2..].find("*/") {
                            j = j + 2 + end + 2;
                            continue;
                        }
                        j = bytes.len();
                        break;
                    }
                    if bytes[j..].starts_with(b"//") {
                        j = skip_to_line_terminator(code, j + 2);
                        continue;
                    }
                    if bytes[j..].starts_with(b"<!--") {
                        j = skip_to_line_terminator(code, j + 4);
                        continue;
                    }
                    if bytes[j..].starts_with(b"-->") {
                        j = skip_to_line_terminator(code, j + 3);
                        continue;
                    }
                    break;
                }
                if j < bytes.len() && matches!(bytes[j], b'(' | b'.') {
                    return true;
                }
            }
        }
        i += 1;
    }
    false
}

fn validate_entry_source(source: &str) -> Result<(), String> {
    if has_forbidden_import_syntax(source) {
        return Err("plugin_forbidden_syntax".into());
    }
    Ok(())
}

fn read_and_validate_entry_file(entry_path: &Path) -> Result<String, String> {
    let meta = fs::metadata(entry_path).map_err(|_| "missing_plugin_entry".to_owned())?;
    if !meta.is_file() || meta.len() as usize > MAX_PLUGIN_ENTRY_BYTES {
        return Err("invalid_plugin_entry".into());
    }
    let source = fs::read_to_string(entry_path).map_err(|_| "invalid_plugin_entry".to_owned())?;
    validate_entry_source(&source)?;
    Ok(source)
}

fn is_valid_source_capability(value: &str) -> bool {
    matches!(
        value,
        "book-search"
            | "book-download"
            | "media-resolve"
            | "media-collection"
            | "media-subtitles"
            | "dictionary-lookup"
            | "export-target"
            | "declarative-ui"
            | "knowledge-source"
    )
}

pub(crate) fn is_valid_setting_key(key: &str) -> bool {
    let bytes = key.as_bytes();
    (1..=64).contains(&bytes.len())
        && bytes[0].is_ascii_alphanumeric()
        && bytes
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

fn validate_manifest_settings(settings: &[PluginSettingField]) -> Result<(), String> {
    if settings.len() > MAX_PLUGIN_SETTINGS {
        return Err("invalid_plugin_settings".into());
    }
    let mut seen_keys = HashSet::new();
    for field in settings {
        if !is_valid_setting_key(&field.key) || !seen_keys.insert(field.key.as_str()) {
            return Err("invalid_plugin_settings".into());
        }
        let label = field.label.trim();
        if label.is_empty() || label.chars().count() > 128 {
            return Err("invalid_plugin_settings".into());
        }
        if let Some(ref desc) = field.description {
            if desc.chars().count() > 512 {
                return Err("invalid_plugin_settings".into());
            }
        }
        if let Some(ref ph) = field.placeholder {
            if ph.chars().count() > 128 {
                return Err("invalid_plugin_settings".into());
            }
        }
        let kind = field.field_type.as_str();
        if !matches!(kind, "text" | "url" | "boolean" | "number" | "select" | "secret") {
            return Err("invalid_plugin_settings".into());
        }
        if kind == "number" {
            if let Some(min) = field.min {
                if !min.is_finite() {
                    return Err("invalid_plugin_settings".into());
                }
            }
            if let Some(max) = field.max {
                if !max.is_finite() {
                    return Err("invalid_plugin_settings".into());
                }
            }
            if let (Some(min), Some(max)) = (field.min, field.max) {
                if min > max {
                    return Err("invalid_plugin_settings".into());
                }
            }
        } else if field.min.is_some() || field.max.is_some() {
            return Err("invalid_plugin_settings".into());
        }

        let mut option_values = HashSet::new();
        if kind == "select" {
            let Some(ref opts) = field.options else {
                return Err("invalid_plugin_settings".into());
            };
            if opts.is_empty() || opts.len() > MAX_SETTING_OPTIONS {
                return Err("invalid_plugin_settings".into());
            }
            for opt in opts {
                let v = opt.value.trim();
                let l = opt.label.trim();
                if v.is_empty()
                    || v.chars().count() > 128
                    || l.is_empty()
                    || l.chars().count() > 128
                    || !option_values.insert(opt.value.as_str())
                {
                    return Err("invalid_plugin_settings".into());
                }
            }
        } else if field.options.as_ref().is_some_and(|opts| !opts.is_empty()) {
            return Err("invalid_plugin_settings".into());
        }

        if let Some(ref def) = field.default {
            match kind {
                "secret" => return Err("invalid_plugin_settings".into()),
                "text" | "url" => {
                    let Some(s) = def.as_str() else {
                        return Err("invalid_plugin_settings".into());
                    };
                    if s.chars().count() > 512 {
                        return Err("invalid_plugin_settings".into());
                    }
                }
                "select" => {
                    let Some(s) = def.as_str() else {
                        return Err("invalid_plugin_settings".into());
                    };
                    if !option_values.contains(s) {
                        return Err("invalid_plugin_settings".into());
                    }
                }
                "boolean" => {
                    if !def.is_boolean() {
                        return Err("invalid_plugin_settings".into());
                    }
                }
                "number" => {
                    let Some(n) = def.as_f64() else {
                        return Err("invalid_plugin_settings".into());
                    };
                    if !n.is_finite()
                        || field.min.is_some_and(|min| n < min)
                        || field.max.is_some_and(|max| n > max)
                    {
                        return Err("invalid_plugin_settings".into());
                    }
                }
                _ => return Err("invalid_plugin_settings".into()),
            }
        }
    }
    Ok(())
}

fn is_valid_feature_capability(value: &str) -> bool {
    matches!(
        value,
        "notes-center" | "reader-drawer" | "agent-tools" | "ai-assistant" | "rag-knowledge"
    )
}

fn is_valid_resource_capability(value: &str) -> bool {
    matches!(value, "reader-theme" | "language-pack" | "prompt-templates")
}

fn is_safe_resource_json_path(path: &str) -> bool {
    if !is_safe_relative_path(path) {
        return false;
    }
    let lower = path.to_ascii_lowercase();
    lower.ends_with(".json") && lower != "manifest.json"
}

fn is_allowed_resource_pack_file_path(path: &str) -> bool {
    if !is_safe_relative_path(path) || is_reserved_plugin_archive_path(path) {
        return false;
    }
    let lower = path.to_ascii_lowercase();
    lower.ends_with(".json")
        || lower.ends_with(".svg")
        || lower.ends_with(".png")
        || lower.ends_with(".webp")
}

fn declared_resource_paths(manifest: &SourceManifest) -> Vec<&str> {
    let mut paths = Vec::new();
    if let Some(ref res) = manifest.resources {
        if let Some(ref theme) = res.theme {
            paths.push(theme.as_str());
        }
        if let Some(ref locale) = res.locale {
            paths.push(locale.as_str());
        }
        if let Some(ref prompts) = res.prompts {
            paths.push(prompts.as_str());
        }
    }
    paths
}

fn validate_manifest_resources(manifest: &SourceManifest) -> Result<(), String> {
    let Some(ref res) = manifest.resources else {
        return Err("invalid_plugin_resources".into());
    };
    for path in [
        res.theme.as_deref(),
        res.locale.as_deref(),
        res.prompts.as_deref(),
    ]
    .into_iter()
    .flatten()
    {
        if !is_safe_resource_json_path(path) {
            return Err("invalid_plugin_resources".into());
        }
    }
    let has_cap = |cap: &str| manifest.capabilities.iter().any(|c| c == cap);
    if has_cap("reader-theme") && res.theme.is_none() {
        return Err("invalid_plugin_resources".into());
    }
    if has_cap("language-pack") && res.locale.is_none() {
        return Err("invalid_plugin_resources".into());
    }
    if has_cap("prompt-templates") && res.prompts.is_none() {
        return Err("invalid_plugin_resources".into());
    }
    Ok(())
}

fn validate_resource_json_bytes(bytes: &[u8]) -> Result<(), String> {
    if bytes.is_empty() || bytes.len() > MAX_PLUGIN_ENTRY_BYTES {
        return Err("invalid_resource_file".into());
    }
    let text = std::str::from_utf8(bytes).map_err(|_| "invalid_resource_file".to_owned())?;
    serde_json::from_str::<Value>(text).map_err(|_| "invalid_resource_file".to_owned())?;
    Ok(())
}

fn read_and_validate_resource_json_file(path: &Path) -> Result<(), String> {
    let meta = fs::metadata(path).map_err(|_| "missing_resource_file".to_owned())?;
    if !meta.is_file() || meta.len() == 0 || meta.len() as usize > MAX_PLUGIN_ENTRY_BYTES {
        return Err("invalid_resource_file".into());
    }
    let bytes = fs::read(path).map_err(|_| "invalid_resource_file".to_owned())?;
    validate_resource_json_bytes(&bytes)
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
    let kind = match manifest.kind.as_deref() {
        None | Some("source") => "source",
        Some("feature") => "feature",
        Some("resource") => "resource",
        Some(_) => return Err("invalid_plugin_kind".into()),
    };
    let is_feature = kind == "feature";
    let is_resource = kind == "resource";
    if !is_valid_semver(&manifest.version) || !is_valid_semver(&manifest.min_app_version) {
        return Err("invalid_plugin_version".into());
    }
    if manifest.platforms.is_empty() || !manifest.platforms.iter().all(|p| is_valid_platform(p)) {
        return Err("invalid_plugin_platforms".into());
    }
    let caps_ok = if is_feature {
        manifest
            .capabilities
            .iter()
            .all(|c| is_valid_feature_capability(c))
    } else if is_resource {
        manifest
            .capabilities
            .iter()
            .all(|c| is_valid_resource_capability(c))
    } else {
        manifest
            .capabilities
            .iter()
            .all(|c| is_valid_source_capability(c))
    };
    if manifest.capabilities.is_empty() || !caps_ok {
        return Err("invalid_plugin_capabilities".into());
    }
    if is_resource {
        if !manifest.domains.is_empty() {
            return Err("invalid_plugin_domains".into());
        }
        if !manifest.asset_domains.is_empty() {
            return Err("invalid_plugin_asset_domains".into());
        }
        if !manifest.url_match_patterns.is_empty() {
            return Err("invalid_plugin_url_match_patterns".into());
        }
    } else {
        if (!is_feature && manifest.domains.is_empty())
            || !manifest.domains.iter().all(|d| is_safe_domain_pattern(d))
        {
            return Err("invalid_plugin_domains".into());
        }
        if !manifest
            .asset_domains
            .iter()
            .all(|d| is_safe_domain_pattern(d))
        {
            return Err("invalid_plugin_asset_domains".into());
        }
        if manifest.url_match_patterns.len() > MAX_PLUGIN_URL_MATCH_PATTERNS
            || !manifest
                .url_match_patterns
                .iter()
                .all(|p| is_valid_url_match_pattern(p))
        {
            return Err("invalid_plugin_url_match_patterns".into());
        }
    }
    if let Some(ref auth) = manifest.auth {
        if is_feature || is_resource {
            let is_none = auth
                .as_object()
                .and_then(|o| o.get("type"))
                .and_then(|v| v.as_str())
                == Some("none");
            if !is_none {
                return Err("invalid_plugin_auth".into());
            }
        }
        validate_manifest_auth(auth)?;
    }
    if !manifest.settings.is_empty() {
        validate_manifest_settings(&manifest.settings)?;
    }
    if is_resource {
        if !manifest.entry.is_empty() {
            return Err("invalid_plugin_entry".into());
        }
        validate_manifest_resources(&manifest)?;
    } else {
        if !is_safe_relative_path(&manifest.entry) {
            return Err("invalid_plugin_entry".into());
        }
        if manifest.resources.is_some() {
            return Err("invalid_plugin_resources".into());
        }
    }
    if let Some(ref icon) = manifest.icon {
        if !is_safe_icon_relative_path(icon) {
            return Err("invalid_plugin_icon".into());
        }
    }
    Ok(manifest)
}

fn is_safe_icon_relative_path(path: &str) -> bool {
    if !is_safe_relative_path(path) {
        return false;
    }
    let lower = path.to_ascii_lowercase();
    lower.ends_with(".svg") || lower.ends_with(".png") || lower.ends_with(".webp")
}

fn is_safe_svg_markup(svg: &str) -> bool {
    let trimmed = svg.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_PLUGIN_ICON_BYTES {
        return false;
    }
    let lower = trimmed.to_ascii_lowercase();
    let starts_svg = lower
        .strip_prefix("<svg")
        .is_some_and(|rest| rest.starts_with('>') || rest.chars().next().is_some_and(char::is_whitespace));
    if !starts_svg || !lower.ends_with("</svg>") {
        return false;
    }
    for forbidden in [
        "<script",
        "<foreignobject",
        "<iframe",
        "<object",
        "<embed",
        "javascript:",
        "vbscript:",
    ] {
        if lower.contains(forbidden) {
            return false;
        }
    }
    let bytes = lower.as_bytes();
    for i in 0..bytes.len() {
        if i + 4 <= bytes.len()
            && bytes[i].is_ascii_whitespace()
            && bytes[i + 1] == b'o'
            && bytes[i + 2] == b'n'
            && bytes[i + 3].is_ascii_alphabetic()
        {
            let mut j = i + 3;
            while j < bytes.len() && bytes[j].is_ascii_alphabetic() {
                j += 1;
            }
            while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                j += 1;
            }
            if j < bytes.len() && bytes[j] == b'=' {
                return false;
            }
        }
    }
    true
}

fn encode_plugin_icon_data_url(rel_path: &str, bytes: &[u8]) -> Result<String, String> {
    if bytes.is_empty() || bytes.len() > MAX_PLUGIN_ICON_BYTES {
        return Err("invalid_plugin_icon".into());
    }
    let lower = rel_path.to_ascii_lowercase();
    let mime = if lower.ends_with(".svg") {
        let text = std::str::from_utf8(bytes).map_err(|_| "invalid_plugin_icon".to_owned())?;
        if !is_safe_svg_markup(text) {
            return Err("invalid_plugin_icon".into());
        }
        "image/svg+xml"
    } else if lower.ends_with(".png") {
        "image/png"
    } else if lower.ends_with(".webp") {
        "image/webp"
    } else {
        return Err("invalid_plugin_icon".into());
    };
    Ok(format!("data:{mime};base64,{}", STANDARD.encode(bytes)))
}

fn read_icon_data_url_from_dir(dir: &Path, icon_rel: &str) -> Result<String, String> {
    let file = File::open(dir.join(icon_rel)).map_err(|_| "missing_plugin_icon".to_owned())?;
    let mut buf = Vec::new();
    file.take((MAX_PLUGIN_ICON_BYTES as u64).saturating_add(1))
        .read_to_end(&mut buf)
        .map_err(|_| "invalid_plugin_icon".to_owned())?;
    encode_plugin_icon_data_url(icon_rel, &buf)
}

fn host_matches_pattern(host: &str, pattern: &str) -> bool {
    let host = host.trim_end_matches('.').to_ascii_lowercase();
    let pattern = pattern.trim_end_matches('.').to_ascii_lowercase();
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
    let lower = host.trim_end_matches('.').to_ascii_lowercase();
    if is_blocked_hostname(&lower) {
        return false;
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

fn compute_sapisidhash_scheme(
    scheme: &str,
    token: &str,
    origin: &str,
    timestamp_secs: u64,
) -> String {
    let payload = format!("{timestamp_secs} {token} {origin}");
    let hash = digest::digest(&digest::SHA1_FOR_LEGACY_USE_ONLY, payload.as_bytes());
    let mut hex = String::with_capacity(hash.as_ref().len() * 2);
    for byte in hash.as_ref() {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    format!("{scheme} {timestamp_secs}_{hex}")
}

/// Compute `SAPISIDHASH <ts>_<sha1>` on the host side so plaintext cookies never enter the sandbox.
pub fn compute_sapisidhash(sapisid: &str, origin: &str, timestamp_secs: u64) -> String {
    compute_sapisidhash_scheme("SAPISIDHASH", sapisid, origin, timestamp_secs)
}

fn build_sapisid_authorization_header(
    tokens: &crate::plugin_secrets::SapisidTokens,
    origin: &str,
    timestamp_secs: u64,
) -> Option<String> {
    let mut parts = Vec::with_capacity(3);
    if let Some(primary) = tokens.sapisid.as_deref().or(tokens.papisid_3p.as_deref()) {
        parts.push(compute_sapisidhash(primary, origin, timestamp_secs));
    }
    if let Some(p1) = tokens.papisid_1p.as_deref() {
        parts.push(compute_sapisidhash_scheme(
            "SAPISID1PHASH",
            p1,
            origin,
            timestamp_secs,
        ));
    }
    if let Some(p3) = tokens.papisid_3p.as_deref() {
        parts.push(compute_sapisidhash_scheme(
            "SAPISID3PHASH",
            p3,
            origin,
            timestamp_secs,
        ));
    }
    (!parts.is_empty()).then(|| parts.join(" "))
}


mod install;
#[allow(unused_imports)]
pub use install::*;
#[allow(unused_imports)]
pub(crate) use install::{list_plugins_in_root};

mod signing;
#[allow(unused_imports)]
pub use signing::*;
#[allow(unused_imports)]
pub(crate) use signing::{is_safe_public_https_url};

mod runtime;
#[allow(unused_imports)]
pub use runtime::*;
#[allow(unused_imports)]
pub(crate) use runtime::{read_installed_manifest};

#[cfg(test)]
mod tests;
