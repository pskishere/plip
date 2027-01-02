//! Host-managed encrypted secret and cookie vault for external `.plipx` plugins.
//!
//! Secrets live strictly OUTSIDE `<app_data_dir>/plugins/<id>/` under
//! `<app_data_dir>/plugins-secrets/<id>.vault`, encrypted with AES-256-GCM and
//! authenticated with the `plugin_id` as AAD so ciphertext from one plugin can
//! never be decrypted under another plugin's namespace.
//!
//! Plaintext cookies and credentials are NEVER returned across the Tauri IPC
//! boundary to the sandboxed plugin JavaScript.

use crate::plugin_host::{
    is_https_url_allowed, is_safe_domain_pattern, is_safe_public_https_url, is_valid_plugin_id,
    read_installed_manifest, should_inject_cookie,
};
use reqwest::Url;
use ring::aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_256_GCM, NONCE_LEN};
use serde::{Deserialize, Serialize};
#[cfg(any(not(any(target_os = "android", target_os = "ios")), test))]
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::{AppHandle, Manager};

const STORE_FORMAT_VERSION: u8 = 1;
const STORE_KEY_LEN: usize = 32;
const MAX_ENTRIES_PER_ORIGIN: usize = 64;

#[cfg(any(not(any(target_os = "android", target_os = "ios")), test))]
const YOUTUBE_WATCH_URL: &str = "https://www.youtube.com/watch";
#[cfg(any(not(any(target_os = "android", target_os = "ios")), test))]
const YOUTUBE_ORIGIN: &str = "https://www.youtube.com";
#[cfg(any(not(any(target_os = "android", target_os = "ios")), test))]
const YOUTUBE_COOKIE_DOMAIN: &str = ".youtube.com";
#[cfg(any(not(any(target_os = "android", target_os = "ios")), test))]
const YOUTUBE_SESSION_COOKIE_NAMES: &[&str] = &[
    "SID",
    "SSID",
    "SAPISID",
    "__Secure-3PAPISID",
];

/// Serializes all master-key and vault read/modify/write/clear operations so
/// concurrent plugin HTTP requests can never race or clobber `.master.key`.
static VAULT_LOCK: Mutex<()> = Mutex::new(());

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
struct PluginVault {
    /// Exact normalized HTTPS origin (`https://host[:port]`) -> cookie_name -> cookie_value.
    #[serde(default)]
    cookies_by_origin: BTreeMap<String, BTreeMap<String, String>>,
    /// Exact normalized HTTPS origin -> custom auth header_name -> header_value (write-only).
    #[serde(default)]
    headers_by_origin: BTreeMap<String, BTreeMap<String, String>>,
    /// Write-only secret settings declared under `manifest.settings` (`type == "secret"`).
    /// Plaintext values are only ever read inside Rust `plugin_http_fetch`, never returned to JS.
    #[serde(default)]
    settings_secrets: BTreeMap<String, String>,
    /// Host-UI-managed remembered login form values for `auth.type == "form"` plugins.
    /// Scoped strictly to `manifest.auth.fields` and never exposed to sandboxed plugin workers.
    #[serde(default)]
    remembered_form: BTreeMap<String, String>,
}

impl PluginVault {
    fn is_empty(&self) -> bool {
        self.cookies_by_origin.is_empty()
            && self.headers_by_origin.is_empty()
            && self.settings_secrets.is_empty()
            && self.remembered_form.is_empty()
    }
}

pub fn secrets_root(app: &AppHandle) -> Result<PathBuf, String> {
    let base = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("无法获取应用数据目录: {e}"))?;
    Ok(base.join("plugins-secrets"))
}

fn master_key_path(base_dir: &Path) -> PathBuf {
    base_dir.join(".master.key")
}

fn vault_path(base_dir: &Path, plugin_id: &str) -> Result<PathBuf, String> {
    if !is_valid_plugin_id(plugin_id) {
        return Err("invalid_plugin_id".into());
    }
    Ok(base_dir.join(format!("{plugin_id}.vault")))
}

fn ensure_private_dir(dir: &Path) -> Result<(), String> {
    fs::create_dir_all(dir).map_err(|_| "session_store".to_owned())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(dir, fs::Permissions::from_mode(0o700));
    }
    Ok(())
}

fn write_private_atomic(dir: &Path, path: &Path, bytes: &[u8]) -> Result<(), String> {
    ensure_private_dir(dir)?;
    let temp = dir.join(format!(".tmp-{}", uuid::Uuid::new_v4()));
    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        let mut file = fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(0o600)
            .open(&temp)
            .map_err(|_| "session_store".to_owned())?;
        file.write_all(bytes).map_err(|_| {
            let _ = fs::remove_file(&temp);
            "session_store".to_owned()
        })?;
        file.sync_all().map_err(|_| {
            let _ = fs::remove_file(&temp);
            "session_store".to_owned()
        })?;
    }
    #[cfg(not(unix))]
    {
        fs::write(&temp, bytes).map_err(|_| "session_store".to_owned())?;
    }
    fs::rename(&temp, path).map_err(|_| {
        let _ = fs::remove_file(&temp);
        "session_store".to_owned()
    })
}

fn load_file_key_unlocked(base_dir: &Path) -> Result<Option<[u8; STORE_KEY_LEN]>, String> {
    match fs::read(master_key_path(base_dir)) {
        Ok(bytes) if bytes.len() == STORE_KEY_LEN => {
            let mut key = [0u8; STORE_KEY_LEN];
            key.copy_from_slice(&bytes);
            Ok(Some(key))
        }
        Ok(_) => Err("session_store".into()),
        Err(err) if err.kind() == ErrorKind::NotFound => Ok(None),
        Err(_) => Err("session_store".into()),
    }
}

fn load_existing_key_unlocked(base_dir: &Path) -> Result<Option<[u8; STORE_KEY_LEN]>, String> {
    // Store the vault master key inside the app's own private 0600 data folder
    // (matching `oauth_common::macos_local_store`'s `app-credentials.key`) so
    // macOS never pops up system Keychain password prompts.
    load_file_key_unlocked(base_dir)
}

fn load_or_create_key_unlocked(base_dir: &Path) -> Result<[u8; STORE_KEY_LEN], String> {
    if let Some(existing) = load_existing_key_unlocked(base_dir)? {
        return Ok(existing);
    }
    let mut key = [0u8; STORE_KEY_LEN];
    getrandom::fill(&mut key).map_err(|_| "session_store".to_owned())?;
    write_private_atomic(base_dir, &master_key_path(base_dir), &key)?;
    Ok(key)
}

type VaultCacheEntry = (u64, u128, PluginVault);

fn vault_cache() -> &'static Mutex<std::collections::HashMap<PathBuf, VaultCacheEntry>> {
    static CACHE: std::sync::OnceLock<Mutex<std::collections::HashMap<PathBuf, VaultCacheEntry>>> =
        std::sync::OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(std::collections::HashMap::new()))
}

fn file_stamp(path: &Path) -> Option<(u64, u128)> {
    let meta = fs::metadata(path).ok()?;
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())?;
    (mtime > 0).then_some((meta.len(), mtime))
}

fn invalidate_vault_cache(path: &Path) {
    if let Ok(mut cache) = vault_cache().lock() {
        cache.remove(path);
    }
}

fn read_vault_unlocked(base_dir: &Path, plugin_id: &str) -> Result<PluginVault, String> {
    let path = vault_path(base_dir, plugin_id)?;
    let stamp = file_stamp(&path);
    if let Some((len, mtime)) = stamp {
        if let Ok(cache) = vault_cache().lock() {
            if let Some((cached_len, cached_mtime, cached_vault)) = cache.get(&path) {
                if *cached_len == len && *cached_mtime == mtime {
                    return Ok(cached_vault.clone());
                }
            }
        }
    }
    let raw = match fs::read(&path) {
        Ok(bytes) => bytes,
        Err(err) if err.kind() == ErrorKind::NotFound => {
            invalidate_vault_cache(&path);
            return Ok(PluginVault::default());
        }
        Err(_) => return Err("session_store".into()),
    };
    if raw.len() <= 1 + NONCE_LEN || raw[0] != STORE_FORMAT_VERSION {
        invalidate_vault_cache(&path);
        return Err("session_store".into());
    }
    let Some(key_bytes) = load_existing_key_unlocked(base_dir)? else {
        return Err("session_store".into());
    };
    let unbound = UnboundKey::new(&AES_256_GCM, &key_bytes).map_err(|_| "session_store".to_owned())?;
    let sealing_key = LessSafeKey::new(unbound);
    let nonce =
        Nonce::try_assume_unique_for_key(&raw[1..1 + NONCE_LEN]).map_err(|_| "session_store".to_owned())?;
    let mut payload = raw[1 + NONCE_LEN..].to_vec();
    let plaintext = sealing_key
        .open_in_place(nonce, Aad::from(plugin_id.as_bytes()), &mut payload)
        .map_err(|_| {
            invalidate_vault_cache(&path);
            "session_store".to_owned()
        })?;
    let vault: PluginVault = serde_json::from_slice(plaintext).map_err(|_| {
        invalidate_vault_cache(&path);
        "session_store".to_owned()
    })?;
    if let Some((len, mtime)) = file_stamp(&path) {
        if let Ok(mut cache) = vault_cache().lock() {
            if cache.len() >= 128 {
                cache.clear();
            }
            cache.insert(path, (len, mtime, vault.clone()));
        }
    }
    Ok(vault)
}

fn read_vault_for_write_unlocked(base_dir: &Path, plugin_id: &str) -> Result<PluginVault, String> {
    if !master_key_path(base_dir).exists() {
        return Ok(PluginVault::default());
    }
    read_vault_unlocked(base_dir, plugin_id)
}

#[cfg(test)]
fn read_vault(base_dir: &Path, plugin_id: &str) -> Result<PluginVault, String> {
    let _guard = VAULT_LOCK.lock().map_err(|_| "session_store".to_owned())?;
    read_vault_unlocked(base_dir, plugin_id)
}

fn write_vault_unlocked(base_dir: &Path, plugin_id: &str, vault: &PluginVault) -> Result<(), String> {
    let path = vault_path(base_dir, plugin_id)?;
    let key_bytes = load_or_create_key_unlocked(base_dir)?;
    let unbound = UnboundKey::new(&AES_256_GCM, &key_bytes).map_err(|_| "session_store".to_owned())?;
    let sealing_key = LessSafeKey::new(unbound);
    let mut nonce_bytes = [0u8; NONCE_LEN];
    getrandom::fill(&mut nonce_bytes).map_err(|_| "session_store".to_owned())?;
    let nonce = Nonce::assume_unique_for_key(nonce_bytes);
    let mut payload = serde_json::to_vec(vault).map_err(|_| "session_store".to_owned())?;
    sealing_key
        .seal_in_place_append_tag(nonce, Aad::from(plugin_id.as_bytes()), &mut payload)
        .map_err(|_| "session_store".to_owned())?;
    let mut out = Vec::with_capacity(1 + NONCE_LEN + payload.len());
    out.push(STORE_FORMAT_VERSION);
    out.extend_from_slice(&nonce_bytes);
    out.extend_from_slice(&payload);
    write_private_atomic(base_dir, &path, &out)?;
    if let Some((len, mtime)) = file_stamp(&path) {
        if let Ok(mut cache) = vault_cache().lock() {
            if cache.len() >= 128 {
                cache.clear();
            }
            cache.insert(path, (len, mtime, vault.clone()));
        }
    } else {
        invalidate_vault_cache(&path);
    }
    Ok(())
}

fn normalize_https_origin(raw_url: &str) -> Result<String, String> {
    let parsed = Url::parse(raw_url).map_err(|_| "invalid_origin".to_owned())?;
    if parsed.scheme() != "https" {
        return Err("invalid_origin".into());
    }
    Ok(parsed.origin().ascii_serialization())
}

pub(crate) fn is_valid_cookie_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 128
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.'))
}

fn is_valid_cookie_value(value: &str) -> bool {
    value.len() <= 4096 && !value.bytes().any(|b| b == b'\r' || b == b'\n' || b == b';')
}

fn days_from_civil(year: i64, month: u32, day: u32) -> i64 {
    let y = year - i64::from(month <= 2);
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = (y - era * 400) as u64;
    let m = u64::from(month);
    let d = u64::from(day);
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe as i64 - 719_468
}

fn parse_http_month(token: &str) -> Option<u32> {
    if token.len() < 3 {
        return None;
    }
    match token[..3].to_ascii_lowercase().as_str() {
        "jan" => Some(1),
        "feb" => Some(2),
        "mar" => Some(3),
        "apr" => Some(4),
        "may" => Some(5),
        "jun" => Some(6),
        "jul" => Some(7),
        "aug" => Some(8),
        "sep" => Some(9),
        "oct" => Some(10),
        "nov" => Some(11),
        "dec" => Some(12),
        _ => None,
    }
}

fn parse_hms(token: &str) -> Option<(i64, i64, i64)> {
    let mut parts = token.split(':');
    let h = parts.next()?.parse::<i64>().ok()?;
    let m = parts.next()?.parse::<i64>().ok()?;
    let s = parts.next()?.parse::<i64>().ok()?;
    if parts.next().is_some() || !(0..=23).contains(&h) || !(0..=59).contains(&m) || !(0..=60).contains(&s) {
        return None;
    }
    Some((h, m, s.min(59)))
}

/// Parse RFC 6265 / IMF-fixdate / RFC 850 / asctime HTTP `Expires` date into UTC Unix seconds.
fn parse_http_date_unix(raw: &str) -> Option<i64> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let (day, month, mut year, time_str) = if let Some((_, rest)) = trimmed.split_once(',') {
        // IMF-fixdate (`01 Jan 1970 00:00:00 GMT`) or RFC 850 (`01-Jan-70 00:00:00 GMT`)
        let tokens: Vec<&str> = rest
            .split(|c: char| c.is_ascii_whitespace() || c == '-')
            .filter(|s| !s.is_empty())
            .collect();
        if tokens.len() < 4 {
            return None;
        }
        let day = tokens[0].parse::<u32>().ok()?;
        let month = parse_http_month(tokens[1])?;
        let year = tokens[2].parse::<i64>().ok()?;
        (day, month, year, tokens[3])
    } else {
        // asctime (`Thu Jan  1 00:00:00 1970`)
        let tokens: Vec<&str> = trimmed.split_whitespace().collect();
        if tokens.len() < 5 {
            return None;
        }
        let month = parse_http_month(tokens[1])?;
        let day = tokens[2].parse::<u32>().ok()?;
        let year = tokens[4].parse::<i64>().ok()?;
        (day, month, year, tokens[3])
    };
    if (0..=69).contains(&year) {
        year += 2000;
    } else if (70..=99).contains(&year) {
        year += 1900;
    }
    if !(1601..=9999).contains(&year) || !(1..=31).contains(&day) {
        return None;
    }
    let (hour, minute, second) = parse_hms(time_str)?;
    Some(days_from_civil(year, month, day) * 86_400 + hour * 3600 + minute * 60 + second)
}

fn is_set_cookie_expired(raw: &str, now_unix: i64) -> bool {
    let mut max_age: Option<i64> = None;
    let mut expires_unix: Option<i64> = None;
    for attr in raw.split(';').skip(1) {
        let Some((k, v)) = attr.split_once('=') else {
            continue;
        };
        let key = k.trim();
        let val = v.trim();
        if key.eq_ignore_ascii_case("max-age") {
            if let Ok(secs) = val.parse::<i64>() {
                max_age = Some(secs);
            }
        } else if key.eq_ignore_ascii_case("expires") {
            if let Some(ts) = parse_http_date_unix(val) {
                expires_unix = Some(ts);
            }
        }
    }
    if let Some(secs) = max_age {
        secs <= 0
    } else if let Some(ts) = expires_unix {
        ts <= now_unix
    } else {
        false
    }
}

fn now_unix_secs() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

pub fn merge_origin_set_cookies(
    base_dir: &Path,
    plugin_id: &str,
    request_url: &str,
    set_cookie_values: &[String],
) -> Result<(), String> {
    if set_cookie_values.is_empty() {
        return Ok(());
    }
    let origin = normalize_https_origin(request_url)?;
    let now_unix = now_unix_secs();
    let _guard = VAULT_LOCK.lock().map_err(|_| "session_store".to_owned())?;
    let mut vault = read_vault_for_write_unlocked(base_dir, plugin_id)?;
    let jar = vault.cookies_by_origin.entry(origin).or_default();
    let mut changed = false;
    for raw in set_cookie_values {
        let first = raw.split(';').next().unwrap_or("").trim();
        let Some((name, value)) = first.split_once('=') else {
            continue;
        };
        let name = name.trim();
        let value = value.trim();
        if !is_valid_cookie_name(name) {
            continue;
        }
        if value.is_empty() || is_set_cookie_expired(raw, now_unix) {
            if jar.remove(name).is_some() {
                changed = true;
            }
            continue;
        }
        if !is_valid_cookie_value(value) {
            continue;
        }
        if !jar.contains_key(name) && jar.len() >= MAX_ENTRIES_PER_ORIGIN {
            continue;
        }
        if jar.get(name).map(String::as_str) != Some(value) {
            jar.insert(name.to_owned(), value.to_owned());
            changed = true;
        }
    }
    if changed {
        vault.cookies_by_origin.retain(|_, cookies| !cookies.is_empty());
        write_vault_unlocked(base_dir, plugin_id, &vault)?;
    }
    Ok(())
}

pub fn cookie_header_for_request(
    base_dir: &Path,
    plugin_id: &str,
    request_url: &str,
) -> Option<String> {
    let _guard = VAULT_LOCK.lock().ok()?;
    let vault = read_vault_unlocked(base_dir, plugin_id).ok()?;
    let (_, jar) = vault
        .cookies_by_origin
        .iter()
        .find(|(origin, _)| should_inject_cookie(request_url, origin))?;
    if jar.is_empty() {
        return None;
    }
    let header = jar
        .iter()
        .map(|(k, v)| format!("{k}={v}"))
        .collect::<Vec<_>>()
        .join("; ");
    (!header.is_empty()).then_some(header)
}

#[derive(Clone, Debug, Default)]
pub struct SapisidTokens {
    pub sapisid: Option<String>,
    pub papisid_1p: Option<String>,
    pub papisid_3p: Option<String>,
}

pub fn sapisid_tokens_for_origin(
    base_dir: &Path,
    plugin_id: &str,
    origin: &str,
) -> Option<SapisidTokens> {
    let normalized = normalize_https_origin(origin).ok()?;
    let _guard = VAULT_LOCK.lock().ok()?;
    let vault = read_vault_unlocked(base_dir, plugin_id).ok()?;
    let jar = vault.cookies_by_origin.get(&normalized)?;
    let tokens = SapisidTokens {
        sapisid: jar.get("SAPISID").cloned(),
        papisid_1p: jar.get("__Secure-1PAPISID").cloned(),
        papisid_3p: jar.get("__Secure-3PAPISID").cloned(),
    };
    (tokens.sapisid.is_some() || tokens.papisid_1p.is_some() || tokens.papisid_3p.is_some())
        .then_some(tokens)
}

fn is_allowed_vault_header_name(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    if lower.is_empty()
        || lower.len() > 64
        || matches!(
            lower.as_str(),
            "host"
                | "cookie"
                | "cookie2"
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
    {
        return false;
    }
    lower
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

fn is_valid_header_value(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 4096
        && !value.bytes().any(|b| b < 0x20 || b == 0x7f)
}

fn is_valid_vault_header_entry(name: &str, value: &str) -> bool {
    if !is_allowed_vault_header_name(name) || !is_valid_header_value(value) {
        return false;
    }
    if name.eq_ignore_ascii_case("authorization") {
        let trimmed = value.trim();
        return trimmed
            .strip_prefix("Bearer ")
            .or_else(|| trimmed.strip_prefix("Basic "))
            .is_some_and(|token| !token.trim().is_empty());
    }
    true
}

pub fn headers_for_request(
    base_dir: &Path,
    plugin_id: &str,
    request_url: &str,
) -> Vec<(String, String)> {
    let Ok(_guard) = VAULT_LOCK.lock() else {
        return Vec::new();
    };
    let Ok(vault) = read_vault_unlocked(base_dir, plugin_id) else {
        return Vec::new();
    };
    let Some((_, headers)) = vault
        .headers_by_origin
        .iter()
        .find(|(origin, _)| should_inject_cookie(request_url, origin))
    else {
        return Vec::new();
    };
    headers
        .iter()
        .filter(|(k, v)| is_valid_vault_header_entry(k, v))
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect()
}

pub fn store_origin_credentials(
    base_dir: &Path,
    plugin_id: &str,
    origins: &[String],
    cookies: &BTreeMap<String, String>,
    headers: &BTreeMap<String, String>,
) -> Result<(), String> {
    let _guard = VAULT_LOCK.lock().map_err(|_| "session_store".to_owned())?;
    let mut vault = read_vault_unlocked(base_dir, plugin_id).unwrap_or_default();
    for raw_origin in origins {
        let normalized = normalize_https_origin(raw_origin)?;
        if !cookies.is_empty() {
            let jar = vault.cookies_by_origin.entry(normalized.clone()).or_default();
            for (name, value) in cookies {
                if is_valid_cookie_name(name) && is_valid_cookie_value(value) {
                    if !jar.contains_key(name) && jar.len() >= MAX_ENTRIES_PER_ORIGIN {
                        continue;
                    }
                    jar.insert(name.clone(), value.clone());
                }
            }
        }
        if !headers.is_empty() {
            let hmap = vault.headers_by_origin.entry(normalized).or_default();
            for (name, value) in headers {
                if is_valid_vault_header_entry(name, value) {
                    let lower = name.to_ascii_lowercase();
                    if !hmap.contains_key(&lower) && hmap.len() >= MAX_ENTRIES_PER_ORIGIN {
                        continue;
                    }
                    hmap.insert(lower, value.clone());
                }
            }
        }
    }
    vault.cookies_by_origin.retain(|_, jar| !jar.is_empty());
    vault.headers_by_origin.retain(|_, hmap| !hmap.is_empty());
    write_vault_unlocked(base_dir, plugin_id, &vault)
}

pub fn is_valid_setting_secret_value(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 4096
        && !value.bytes().any(|b| b == b'\r' || b == b'\n' || b == 0)
}

pub fn list_setting_secret_keys(base_dir: &Path, plugin_id: &str) -> Result<Vec<String>, String> {
    if !is_valid_plugin_id(plugin_id) {
        return Err("invalid_plugin_id".into());
    }
    let _guard = VAULT_LOCK.lock().map_err(|_| "session_store".to_owned())?;
    let vault = read_vault_unlocked(base_dir, plugin_id).unwrap_or_default();
    Ok(vault
        .settings_secrets
        .iter()
        .filter(|(_, v)| !v.is_empty())
        .map(|(k, _)| k.clone())
        .collect())
}

pub fn get_setting_secret(base_dir: &Path, plugin_id: &str, key: &str) -> Option<String> {
    if !is_valid_plugin_id(plugin_id) || !crate::plugin_host::is_valid_setting_key(key) {
        return None;
    }
    let Ok(_guard) = VAULT_LOCK.lock() else {
        return None;
    };
    let vault = read_vault_unlocked(base_dir, plugin_id).ok()?;
    vault
        .settings_secrets
        .get(key)
        .filter(|v| is_valid_setting_secret_value(v))
        .cloned()
}

pub fn set_setting_secret(
    base_dir: &Path,
    plugin_id: &str,
    key: &str,
    value: &str,
) -> Result<(), String> {
    if !is_valid_plugin_id(plugin_id) {
        return Err("invalid_plugin_id".into());
    }
    if !crate::plugin_host::is_valid_setting_key(key) {
        return Err("invalid_setting_key".into());
    }
    let trimmed = value.trim();
    if !is_valid_setting_secret_value(trimmed) {
        return Err("invalid_setting_secret".into());
    }
    let _guard = VAULT_LOCK.lock().map_err(|_| "session_store".to_owned())?;
    let mut vault = read_vault_for_write_unlocked(base_dir, plugin_id)?;
    if !vault.settings_secrets.contains_key(key) && vault.settings_secrets.len() >= MAX_ENTRIES_PER_ORIGIN {
        return Err("too_many_secrets".into());
    }
    vault.settings_secrets.insert(key.to_owned(), trimmed.to_owned());
    write_vault_unlocked(base_dir, plugin_id, &vault)
}

const MAX_REMEMBERED_FORM_FIELDS: usize = 16;

fn is_valid_form_field_value(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 4096
        && !value.bytes().any(|b| b < 0x20 || b == 0x7f)
}

pub fn manifest_form_field_names(
    manifest: &crate::plugin_host::SourceManifest,
) -> Option<Vec<String>> {
    let auth = manifest.auth.as_ref()?;
    if auth.get("type").and_then(|v| v.as_str()) != Some("form") {
        return None;
    }
    let fields: Vec<String> = auth
        .get("fields")
        .and_then(|v| v.as_array())?
        .iter()
        .filter_map(|item| item.get("name").and_then(|n| n.as_str()))
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty() && s.len() <= 64)
        .take(MAX_REMEMBERED_FORM_FIELDS)
        .collect();
    (!fields.is_empty()).then_some(fields)
}

pub fn save_remembered_form(
    base_dir: &Path,
    plugin_id: &str,
    allowed_fields: &[String],
    fields: &BTreeMap<String, String>,
) -> Result<(), String> {
    if !is_valid_plugin_id(plugin_id) {
        return Err("invalid_plugin_id".into());
    }
    if allowed_fields.is_empty() {
        return Err("auth_not_form".into());
    }
    let mut sanitized = BTreeMap::new();
    for allowed in allowed_fields.iter().take(MAX_REMEMBERED_FORM_FIELDS) {
        if let Some(value) = fields.get(allowed) {
            if !is_valid_form_field_value(value) {
                return Err("invalid_form_field".into());
            }
            sanitized.insert(allowed.clone(), value.clone());
        }
    }
    if sanitized.is_empty() {
        return Err("empty_form_credentials".into());
    }
    let _guard = VAULT_LOCK.lock().map_err(|_| "session_store".to_owned())?;
    let mut vault = read_vault_for_write_unlocked(base_dir, plugin_id)?;
    vault.remembered_form = sanitized;
    write_vault_unlocked(base_dir, plugin_id, &vault)
}

pub fn load_remembered_form(
    base_dir: &Path,
    plugin_id: &str,
    allowed_fields: &[String],
) -> Result<Option<BTreeMap<String, String>>, String> {
    if !is_valid_plugin_id(plugin_id) {
        return Err("invalid_plugin_id".into());
    }
    if allowed_fields.is_empty() {
        return Ok(None);
    }
    let _guard = VAULT_LOCK.lock().map_err(|_| "session_store".to_owned())?;
    let vault = match read_vault_unlocked(base_dir, plugin_id) {
        Ok(vault) => vault,
        Err(_) => return Ok(None),
    };
    let mut out = BTreeMap::new();
    for allowed in allowed_fields.iter().take(MAX_REMEMBERED_FORM_FIELDS) {
        if let Some(value) = vault.remembered_form.get(allowed) {
            if is_valid_form_field_value(value) {
                out.insert(allowed.clone(), value.clone());
            }
        }
    }
    Ok((!out.is_empty()).then_some(out))
}

pub fn clear_remembered_form(base_dir: &Path, plugin_id: &str) -> Result<(), String> {
    if !is_valid_plugin_id(plugin_id) {
        return Err("invalid_plugin_id".into());
    }
    let _guard = VAULT_LOCK.lock().map_err(|_| "session_store".to_owned())?;
    let path = vault_path(base_dir, plugin_id)?;
    if !path.exists() {
        invalidate_vault_cache(&path);
        return Ok(());
    }
    let Ok(mut vault) = read_vault_unlocked(base_dir, plugin_id) else {
        invalidate_vault_cache(&path);
        let _ = fs::remove_file(&path);
        return Ok(());
    };
    if vault.remembered_form.is_empty() {
        return Ok(());
    }
    vault.remembered_form.clear();
    if vault.is_empty() {
        invalidate_vault_cache(&path);
        fs::remove_file(&path).map_err(|_| "session_store".to_owned())?;
    } else {
        write_vault_unlocked(base_dir, plugin_id, &vault)?;
    }
    Ok(())
}

pub fn remove_setting_secret(base_dir: &Path, plugin_id: &str, key: &str) -> Result<(), String> {
    if !is_valid_plugin_id(plugin_id) {
        return Err("invalid_plugin_id".into());
    }
    if !crate::plugin_host::is_valid_setting_key(key) {
        return Err("invalid_setting_key".into());
    }
    let _guard = VAULT_LOCK.lock().map_err(|_| "session_store".to_owned())?;
    let path = vault_path(base_dir, plugin_id)?;
    let mut vault = read_vault_unlocked(base_dir, plugin_id).unwrap_or_default();
    if vault.settings_secrets.remove(key).is_none() {
        return Ok(());
    }
    if vault.is_empty() {
        invalidate_vault_cache(&path);
        if path.exists() {
            fs::remove_file(&path).map_err(|_| "session_store".to_owned())?;
        }
        Ok(())
    } else {
        write_vault_unlocked(base_dir, plugin_id, &vault)
    }
}

pub fn has_origin_cookies(base_dir: &Path, plugin_id: &str) -> bool {
    let Ok(_guard) = VAULT_LOCK.lock() else {
        return false;
    };
    read_vault_unlocked(base_dir, plugin_id)
        .map(|vault| {
            vault.cookies_by_origin.values().any(|jar| !jar.is_empty())
                || vault.headers_by_origin.values().any(|hmap| !hmap.is_empty())
        })
        .unwrap_or(false)
}

pub fn manifest_auth_kind(manifest: &crate::plugin_host::SourceManifest) -> &str {
    manifest
        .auth
        .as_ref()
        .and_then(|v| v.get("type"))
        .and_then(|v| v.as_str())
        .unwrap_or("none")
}

pub fn manifest_signed_in_cookies(
    manifest: &crate::plugin_host::SourceManifest,
) -> Option<Vec<String>> {
    let auth = manifest.auth.as_ref()?;
    if auth.get("type").and_then(|v| v.as_str()) != Some("webview-cookies") {
        return None;
    }
    let list: Vec<String> = auth
        .get("signedInCookies")
        .and_then(|v| v.as_array())?
        .iter()
        .filter_map(|item| item.as_str().map(|s| s.trim().to_owned()))
        .filter(|s| !s.is_empty())
        .collect();
    (!list.is_empty()).then_some(list)
}

/// Check whether the plugin's encrypted vault currently holds a valid signed-in session.
/// For `webview-cookies` plugins declaring `signedInCookies`, at least one declared
/// session cookie must be present so anonymous tracking cookies (e.g. `YSC`,
/// `VISITOR_INFO1_LIVE`) never masquerade as a logged-in session.
pub fn has_signed_in_cookies_for_manifest(
    base_dir: &Path,
    plugin_id: &str,
    manifest: &crate::plugin_host::SourceManifest,
) -> bool {
    if let Some(required) = manifest_signed_in_cookies(manifest) {
        let Ok(_guard) = VAULT_LOCK.lock() else {
            return false;
        };
        return read_vault_unlocked(base_dir, plugin_id)
            .map(|vault| {
                vault.cookies_by_origin.values().any(|jar| {
                    required
                        .iter()
                        .any(|name| jar.get(name).is_some_and(|v| !v.is_empty()))
                })
            })
            .unwrap_or(false);
    }
    has_origin_cookies(base_dir, plugin_id)
}

/// Decide whether response `Set-Cookie` headers from `plugin_http_fetch` may be merged
/// into the plugin's encrypted vault:
/// - `auth.type == "none"` (or omitted): never store cookies in a credential vault.
/// - `auth.type == "webview-cookies"`: only refresh/expire cookies for an already
///   signed-in session so anonymous endpoints cannot pollute the vault.
/// - `auth.type == "form"`: allow merging so cookie-based form logins work cleanly.
pub fn should_persist_response_set_cookies(
    base_dir: &Path,
    plugin_id: &str,
    manifest: &crate::plugin_host::SourceManifest,
) -> bool {
    match manifest_auth_kind(manifest) {
        "none" => false,
        "webview-cookies" => has_signed_in_cookies_for_manifest(base_dir, plugin_id, manifest),
        _ => true,
    }
}

pub fn clear_plugin_secrets(base_dir: &Path, plugin_id: &str) -> Result<(), String> {
    let _guard = VAULT_LOCK.lock().map_err(|_| "session_store".to_owned())?;
    let path = vault_path(base_dir, plugin_id)?;
    invalidate_vault_cache(&path);
    if path.exists() {
        fs::remove_file(&path).map_err(|_| "session_store".to_owned())?;
    }
    Ok(())
}

/// Clear only auth cookies and auth headers while preserving user-configured
/// `settings_secrets` (e.g. API tokens). Removes the vault file when nothing remains.
pub fn clear_plugin_auth_cookies(base_dir: &Path, plugin_id: &str) -> Result<(), String> {
    let _guard = VAULT_LOCK.lock().map_err(|_| "session_store".to_owned())?;
    let path = vault_path(base_dir, plugin_id)?;
    if !path.exists() {
        invalidate_vault_cache(&path);
        return Ok(());
    }
    let Ok(mut vault) = read_vault_unlocked(base_dir, plugin_id) else {
        invalidate_vault_cache(&path);
        let _ = fs::remove_file(&path);
        return Ok(());
    };
    if vault.cookies_by_origin.is_empty() && vault.headers_by_origin.is_empty() {
        return Ok(());
    }
    vault.cookies_by_origin.clear();
    vault.headers_by_origin.clear();
    if vault.is_empty() {
        invalidate_vault_cache(&path);
        fs::remove_file(&path).map_err(|_| "session_store".to_owned())?;
    } else {
        write_vault_unlocked(base_dir, plugin_id, &vault)?;
    }
    Ok(())
}

/// Drop any stored vault origins that are no longer allowed by `allowed_domains`
/// (e.g. after rolling a plugin back to an earlier manifest with fewer domains).
pub fn prune_vault_origins(
    base_dir: &Path,
    plugin_id: &str,
    allowed_domains: &[String],
) -> Result<(), String> {
    let _guard = VAULT_LOCK.lock().map_err(|_| "session_store".to_owned())?;
    let path = vault_path(base_dir, plugin_id)?;
    if !path.exists() {
        invalidate_vault_cache(&path);
        return Ok(());
    }
    let Ok(mut vault) = read_vault_unlocked(base_dir, plugin_id) else {
        invalidate_vault_cache(&path);
        let _ = fs::remove_file(&path);
        return Ok(());
    };
    let prev_cookies = vault.cookies_by_origin.len();
    let prev_headers = vault.headers_by_origin.len();
    vault
        .cookies_by_origin
        .retain(|origin, _| is_https_url_allowed(origin, allowed_domains));
    vault
        .headers_by_origin
        .retain(|origin, _| is_https_url_allowed(origin, allowed_domains));
    if vault.cookies_by_origin.len() != prev_cookies
        || vault.headers_by_origin.len() != prev_headers
    {
        if vault.is_empty() {
            invalidate_vault_cache(&path);
            if path.exists() {
                fs::remove_file(&path).map_err(|_| "session_store".to_owned())?;
            }
        } else {
            write_vault_unlocked(base_dir, plugin_id, &vault)?;
        }
    }
    Ok(())
}

#[cfg(any(not(any(target_os = "android", target_os = "ios")), test))]
fn jar_has_youtube_session_cookie(jar: &BTreeMap<String, String>) -> bool {
    YOUTUBE_SESSION_COOKIE_NAMES
        .iter()
        .any(|name| jar.get(*name).is_some_and(|v| !v.trim().is_empty()))
}

#[cfg(any(not(any(target_os = "android", target_os = "ios")), test))]
fn installed_youtube_media_plugin_ids_in(plugins_root: &Path) -> Vec<String> {
    crate::plugin_host::list_plugins_in_root(plugins_root)
        .unwrap_or_default()
        .into_iter()
        .filter(|info| {
            info.manifest
                .capabilities
                .iter()
                .any(|c| c == "media-resolve")
                && is_https_url_allowed(YOUTUBE_WATCH_URL, &info.manifest.domains)
        })
        .map(|info| info.manifest.id)
        .collect()
}

#[cfg(any(not(any(target_os = "android", target_os = "ios")), test))]
fn youtube_plugin_export_netscape_cookies_in(
    plugins_root: &Path,
    secrets_dir: &Path,
) -> Option<String> {
    let plugin_ids = installed_youtube_media_plugin_ids_in(plugins_root);
    let normalized = normalize_https_origin(YOUTUBE_ORIGIN).ok()?;
    let _guard = VAULT_LOCK.lock().ok()?;
    for plugin_id in plugin_ids {
        let Ok(vault) = read_vault_unlocked(secrets_dir, &plugin_id) else {
            continue;
        };
        let Some(cookies) = vault.cookies_by_origin.get(&normalized) else {
            continue;
        };
        if !jar_has_youtube_session_cookie(cookies) {
            continue;
        }
        let mut lines = Vec::with_capacity(cookies.len() + 1);
        lines.push("# Netscape HTTP Cookie File".to_owned());
        for (name, value) in cookies {
            if is_valid_cookie_name(name) && is_valid_cookie_value(value) {
                lines.push(format!(
                    "{YOUTUBE_COOKIE_DOMAIN}\tTRUE\t/\tTRUE\t0\t{name}\t{value}"
                ));
            }
        }
        if lines.len() > 1 {
            return Some(lines.join("\n"));
        }
    }
    None
}

#[cfg(any(not(any(target_os = "android", target_os = "ios")), test))]
pub(crate) fn youtube_plugin_export_netscape_cookies(app: &AppHandle) -> Option<String> {
    let plugins_dir = crate::plugin_host::plugins_root(app).ok()?;
    let secrets_dir = secrets_root(app).ok()?;
    youtube_plugin_export_netscape_cookies_in(&plugins_dir, &secrets_dir)
}


mod webview_auth;
#[allow(unused_imports)]
pub use webview_auth::*;
#[allow(unused_imports)]
pub(crate) use webview_auth::{close_plugin_login_window};
#[cfg(any(not(any(target_os = "android", target_os = "ios")), test))]
#[allow(unused_imports)]
pub(crate) use webview_auth::plugin_login_window_label;

#[cfg(test)]
mod tests;
