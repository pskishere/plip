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

fn read_vault_unlocked(base_dir: &Path, plugin_id: &str) -> Result<PluginVault, String> {
    let path = vault_path(base_dir, plugin_id)?;
    let raw = match fs::read(&path) {
        Ok(bytes) => bytes,
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(PluginVault::default()),
        Err(_) => return Err("session_store".into()),
    };
    if raw.len() <= 1 + NONCE_LEN || raw[0] != STORE_FORMAT_VERSION {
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
        .map_err(|_| "session_store".to_owned())?;
    serde_json::from_slice(plaintext).map_err(|_| "session_store".to_owned())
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
    write_private_atomic(base_dir, &path, &out)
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
    let (origin, jar) = vault
        .cookies_by_origin
        .iter()
        .find(|(origin, _)| should_inject_cookie(request_url, origin))?;
    if !should_inject_cookie(request_url, origin) || jar.is_empty() {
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

#[cfg(test)]
pub fn sapisid_for_origin(base_dir: &Path, plugin_id: &str, origin: &str) -> Option<String> {
    let tokens = sapisid_tokens_for_origin(base_dir, plugin_id, origin)?;
    tokens.sapisid.or(tokens.papisid_3p)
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

pub fn remove_setting_secret(base_dir: &Path, plugin_id: &str, key: &str) -> Result<(), String> {
    if !is_valid_plugin_id(plugin_id) {
        return Err("invalid_plugin_id".into());
    }
    if !crate::plugin_host::is_valid_setting_key(key) {
        return Err("invalid_setting_key".into());
    }
    let _guard = VAULT_LOCK.lock().map_err(|_| "session_store".to_owned())?;
    let mut vault = read_vault_unlocked(base_dir, plugin_id).unwrap_or_default();
    if vault.settings_secrets.remove(key).is_none() {
        return Ok(());
    }
    write_vault_unlocked(base_dir, plugin_id, &vault)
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
    if path.exists() {
        fs::remove_file(&path).map_err(|_| "session_store".to_owned())?;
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
        return Ok(());
    }
    let Ok(mut vault) = read_vault_unlocked(base_dir, plugin_id) else {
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
        if vault.cookies_by_origin.is_empty() && vault.headers_by_origin.is_empty() {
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

/// Render cookies stored in a plugin's encrypted vault for one exact HTTPS origin
/// into Netscape `cookies.txt` format for short-lived host-side tools (e.g. `yt-dlp`).
/// Never returned across IPC to JavaScript.
#[cfg(test)]
pub(crate) fn export_netscape_cookies_for_origin(
    base_dir: &Path,
    plugin_id: &str,
    origin: &str,
    cookie_domain: &str,
) -> Option<String> {
    let normalized = normalize_https_origin(origin).ok()?;
    let _guard = VAULT_LOCK.lock().ok()?;
    let vault = read_vault_unlocked(base_dir, plugin_id).ok()?;
    let cookies = vault.cookies_by_origin.get(&normalized)?;
    if cookies.is_empty() {
        return None;
    }
    let mut lines = Vec::with_capacity(cookies.len() + 1);
    lines.push("# Netscape HTTP Cookie File".to_owned());
    for (name, value) in cookies {
        if is_valid_cookie_name(name) && is_valid_cookie_value(value) {
            lines.push(format!("{cookie_domain}\tTRUE\t/\tTRUE\t0\t{name}\t{value}"));
        }
    }
    if lines.len() <= 1 {
        None
    } else {
        Some(lines.join("\n"))
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WebviewCookieAuthSpec {
    #[serde(rename = "type")]
    kind: String,
    login_url: String,
    #[serde(default)]
    cookie_domains: Vec<String>,
    #[serde(default)]
    signed_in_cookies: Vec<String>,
    #[serde(default)]
    allow_browser_cookie_import: bool,
}

const MAX_COOKIES_TXT_BYTES: usize = 2 * 1024 * 1024;

/// Parse a Netscape HTTP Cookie File (`cookies.txt`) into `(domain, name, value)` tuples,
/// skipping comments, malformed rows, and already-expired cookies.
fn parse_netscape_cookies(raw: &str, now_unix: i64) -> Vec<(String, String, String)> {
    let mut out = Vec::new();
    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let body = if let Some(rest) = trimmed.strip_prefix("#HttpOnly_") {
            rest
        } else if trimmed.starts_with('#') {
            continue;
        } else {
            trimmed
        };
        let fields: Vec<&str> = body.split('\t').collect();
        if fields.len() < 7 {
            continue;
        }
        let domain = fields[0].trim();
        let expires = fields[4].trim().parse::<i64>().unwrap_or(0);
        if expires > 0 && expires < now_unix {
            continue;
        }
        let name = fields[5].trim();
        let value = fields[6].trim();
        if !domain.is_empty() && !name.is_empty() && !value.is_empty() {
            out.push((domain.to_owned(), name.to_owned(), value.to_owned()));
        }
    }
    out
}

fn validate_webview_auth_spec(
    manifest: &crate::plugin_host::SourceManifest,
) -> Result<(WebviewCookieAuthSpec, Url), String> {
    let auth_value = manifest
        .auth
        .clone()
        .ok_or_else(|| "auth_not_configured".to_owned())?;
    let auth: WebviewCookieAuthSpec =
        serde_json::from_value(auth_value).map_err(|_| "invalid_auth_spec".to_owned())?;
    if auth.kind != "webview-cookies" {
        return Err("unsupported_auth_type".into());
    }
    let login_url = Url::parse(auth.login_url.trim()).map_err(|_| "invalid_login_url".to_owned())?;
    if !is_safe_public_https_url(&login_url) {
        return Err("invalid_login_url".into());
    }
    if auth.cookie_domains.is_empty()
        || !auth
            .cookie_domains
            .iter()
            .all(|d| is_safe_domain_pattern(d.trim().trim_start_matches('.')))
    {
        return Err("invalid_cookie_domains".into());
    }
    if auth.signed_in_cookies.is_empty()
        || !auth.signed_in_cookies.iter().all(|c| is_valid_cookie_name(c))
    {
        return Err("invalid_signed_in_cookies".into());
    }
    Ok((auth, login_url))
}

fn cookie_domain_matches(raw_domain: &str, allowed_patterns: &[String]) -> bool {
    let domain = raw_domain.trim().trim_start_matches('.').to_ascii_lowercase();
    if domain.is_empty() {
        return false;
    }
    allowed_patterns.iter().any(|pattern| {
        let pat = pattern.trim().to_ascii_lowercase();
        if let Some(suffix) = pat.strip_prefix('.') {
            !suffix.is_empty()
                && (domain == suffix || domain.ends_with(&format!(".{suffix}")))
        } else {
            domain == pat
        }
    })
}

#[cfg(any(target_os = "android", target_os = "ios", test))]
/// Split a `name=value; name2=value2` cookie header into captured `(domain, name, value)`
/// tuples for one cookie domain.
fn cookie_header_pairs(header: &str, cookie_domain: &str) -> Vec<(String, String, String)> {
    header
        .split(';')
        .filter_map(|pair| {
            let (name, value) = pair.split_once('=')?;
            let (name, value) = (name.trim(), value.trim());
            (!name.is_empty() && !value.is_empty())
                .then(|| (cookie_domain.to_owned(), name.to_owned(), value.to_owned()))
        })
        .collect()
}

#[cfg(any(target_os = "android", target_os = "ios", test))]
#[derive(Deserialize)]
struct MobileCapturedCookie {
    domain: String,
    name: String,
    value: String,
}

/// Parse mobile WebView login output: either a JSON array of `{ domain, name, value }`
/// entries (generalized plugin login) or a legacy `name=value; ...` cookie header.
#[cfg(any(target_os = "android", target_os = "ios", test))]
fn parse_mobile_captured_cookies(
    raw: &str,
    fallback_domain: &str,
) -> Vec<(String, String, String)> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }
    if trimmed.starts_with('[') {
        let Ok(rows) = serde_json::from_str::<Vec<MobileCapturedCookie>>(trimmed) else {
            return Vec::new();
        };
        return rows
            .into_iter()
            .filter_map(|row| {
                let domain = row.domain.trim();
                let name = row.name.trim();
                let value = row.value.trim();
                (!domain.is_empty() && !name.is_empty() && !value.is_empty())
                    .then(|| (domain.to_owned(), name.to_owned(), value.to_owned()))
            })
            .collect();
    }
    if fallback_domain.trim().is_empty() {
        return Vec::new();
    }
    cookie_header_pairs(trimmed, fallback_domain)
}

/// Build concrete HTTPS URLs for Android `CookieManager.getCookie(url)` probing so
/// every declared host eligible for plugin cookies is captured.
#[cfg(any(target_os = "android", test))]
fn build_mobile_cookie_probe_urls(
    cookie_domains: &[String],
    manifest_domains: &[String],
) -> Vec<String> {
    const MAX_PROBE_URLS: usize = 16;
    let mut urls: Vec<String> = Vec::new();
    let mut push_host = |host: &str| {
        if urls.len() >= MAX_PROBE_URLS {
            return;
        }
        let clean = host.trim().trim_end_matches('.').to_ascii_lowercase();
        if clean.is_empty() || clean.starts_with("*.") || !is_safe_domain_pattern(&clean) {
            return;
        }
        let url = format!("https://{clean}");
        if !urls.contains(&url) {
            urls.push(url);
        }
    };

    for declared in manifest_domains {
        let lower = declared.trim().trim_end_matches('.').to_ascii_lowercase();
        if lower.is_empty() || !is_safe_domain_pattern(&lower) {
            continue;
        }
        if let Some(suffix) = lower.strip_prefix("*.") {
            if cookie_domain_matches(suffix, cookie_domains)
                || cookie_domain_matches(&format!("www.{suffix}"), cookie_domains)
            {
                push_host(&format!("www.{suffix}"));
                push_host(suffix);
            }
        } else if cookie_domain_matches(&lower, cookie_domains) {
            push_host(&lower);
        }
    }

    for rule in cookie_domains {
        let lower = rule.trim().trim_end_matches('.').to_ascii_lowercase();
        if let Some(suffix) = lower.strip_prefix('.') {
            if !suffix.is_empty() && is_safe_domain_pattern(suffix) {
                push_host(&format!("www.{suffix}"));
                if suffix == "youtube.com" {
                    push_host("m.youtube.com");
                }
                push_host(suffix);
            }
        } else if !lower.is_empty() && is_safe_domain_pattern(&lower) {
            push_host(&lower);
        }
    }

    urls
}

/// Run the native Android WebView sign-in activity for any `webview-cookies` plugin.
#[cfg(target_os = "android")]
async fn native_webview_sign_in(
    app: &AppHandle,
    login_url: &str,
    cookie_domains: &[String],
    manifest_domains: &[String],
    signed_in_cookies: &[String],
    title: &str,
) -> Result<Option<String>, String> {
    let cookie_urls = build_mobile_cookie_probe_urls(cookie_domains, manifest_domains);
    let payload = serde_json::json!({
        "loginUrl": login_url,
        "cookieUrls": cookie_urls,
        "signedInCookies": signed_in_cookies,
        "title": title,
    });
    match app
        .state::<tauri_plugin_plip_youtube::YoutubeSignIn<tauri::Wry>>()
        .0
        .run_mobile_plugin_async::<String>("signIn", payload)
        .await
    {
        Ok(raw) => Ok(Some(raw)),
        Err(error) if error.to_string().contains("已取消登录") => Ok(None),
        Err(error) => Err(format!("登录窗口没有返回结果：{error}")),
    }
}

/// Run the native iOS WebView sign-in sheet for any `webview-cookies` plugin; `None` when cancelled.
#[cfg(target_os = "ios")]
async fn native_webview_sign_in(
    _app: &AppHandle,
    login_url: &str,
    cookie_domains: &[String],
    _manifest_domains: &[String],
    signed_in_cookies: &[String],
    _title: &str,
) -> Result<Option<String>, String> {
    match crate::ios_youtube_signin::sign_in_webview(
        login_url,
        cookie_domains,
        signed_in_cookies,
    )
    .await?
    {
        crate::ios_youtube_signin::SignIn::Session(payload) => Ok(Some(payload)),
        crate::ios_youtube_signin::SignIn::Cancelled => Ok(None),
        crate::ios_youtube_signin::SignIn::NoSession => Err("signed_in_cookies_missing".into()),
        crate::ios_youtube_signin::SignIn::Failed => {
            Err("登录窗口没有返回结果，请再试一次。".into())
        }
    }
}

fn declared_hosts_matching_cookie_domain(raw_domain: &str, manifest_domains: &[String]) -> Vec<String> {
    let trimmed = raw_domain.trim().trim_end_matches('.').to_ascii_lowercase();
    if trimmed.is_empty() {
        return Vec::new();
    }
    let wildcard = trimmed.starts_with('.');
    let bare = trimmed.trim_start_matches('.');
    if bare.is_empty() || !is_safe_domain_pattern(bare) {
        return Vec::new();
    }
    let mut hosts = Vec::new();
    let mut push_unique = |host: String| {
        if !hosts.contains(&host) {
            hosts.push(host);
        }
    };
    for declared in manifest_domains {
        let lower = declared.trim().trim_end_matches('.').to_ascii_lowercase();
        if lower.is_empty() || !is_safe_domain_pattern(&lower) {
            continue;
        }
        if let Some(suffix) = lower.strip_prefix("*.") {
            if bare.ends_with(&format!(".{suffix}")) {
                // Concrete subdomain matching `*.<suffix>` (e.g. `api.bilibili.com`).
                push_unique(bare.to_owned());
            } else if wildcard && (bare == suffix || suffix.ends_with(&format!(".{bare}"))) {
                // Domain cookie (e.g. `.bilibili.com`) matching wildcard `*.bilibili.com`:
                // map to concrete host `www.<suffix>` so requests under `*.bilibili.com` receive it.
                push_unique(format!("www.{suffix}"));
            }
            continue;
        }
        let matches = if wildcard {
            lower == bare || lower.ends_with(&format!(".{bare}"))
        } else {
            lower == bare
        };
        if matches {
            push_unique(lower);
        }
    }
    hosts
}

/// Map WebView-captured `(domain, name, value)` cookies strictly onto declared manifest HTTPS
/// origins when at least one `signed_in_cookies` token is present.
fn map_captured_cookies_to_origins(
    captured: &[(String, String, String)],
    cookie_domains: &[String],
    manifest_domains: &[String],
    signed_in_cookies: &[String],
) -> Option<BTreeMap<String, BTreeMap<String, String>>> {
    if cookie_domains.is_empty() || signed_in_cookies.is_empty() {
        return None;
    }
    let mut by_origin: BTreeMap<String, BTreeMap<String, String>> = BTreeMap::new();
    let mut has_signed_in_cookie = false;

    for (raw_domain, name, value) in captured {
        let name = name.trim();
        let value = value.trim();
        if value.is_empty() || !is_valid_cookie_name(name) || !is_valid_cookie_value(value) {
            continue;
        }
        if !cookie_domain_matches(raw_domain, cookie_domains) {
            continue;
        }
        let hosts = declared_hosts_matching_cookie_domain(raw_domain, manifest_domains);
        if hosts.is_empty() {
            continue;
        }
        if signed_in_cookies.iter().any(|expected| expected == name) {
            has_signed_in_cookie = true;
        }
        for host in hosts {
            let origin = format!("https://{host}");
            by_origin
                .entry(origin)
                .or_default()
                .insert(name.to_owned(), value.to_owned());
        }
    }

    if has_signed_in_cookie && !by_origin.is_empty() {
        Some(by_origin)
    } else {
        None
    }
}

pub fn store_origin_cookies_map(
    base_dir: &Path,
    plugin_id: &str,
    by_origin: BTreeMap<String, BTreeMap<String, String>>,
) -> Result<(), String> {
    let _guard = VAULT_LOCK.lock().map_err(|_| "session_store".to_owned())?;
    let mut vault = read_vault_unlocked(base_dir, plugin_id).unwrap_or_default();
    for (origin, cookies) in by_origin {
        let normalized = normalize_https_origin(&origin)?;
        let jar = vault.cookies_by_origin.entry(normalized).or_default();
        jar.clear();
        for (name, value) in cookies {
            if is_valid_cookie_name(&name) && is_valid_cookie_value(&value) {
                if !jar.contains_key(&name) && jar.len() >= MAX_ENTRIES_PER_ORIGIN {
                    continue;
                }
                jar.insert(name, value);
            }
        }
    }
    vault.cookies_by_origin.retain(|_, cookies| !cookies.is_empty());
    write_vault_unlocked(base_dir, plugin_id, &vault)
}

#[cfg(any(not(any(target_os = "android", target_os = "ios")), test))]
pub(crate) fn plugin_login_window_label(plugin_id: &str) -> String {
    let digest = Sha256::digest(plugin_id.as_bytes());
    let mut hex = String::with_capacity(16);
    for byte in &digest[..8] {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    format!("plip-plugin-login-{hex}")
}

pub(crate) fn close_plugin_login_window(app: &AppHandle, plugin_id: &str) {
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        let label = plugin_login_window_label(plugin_id);
        if let Some(win) = app.get_webview_window(&label) {
            let _ = win.close();
        }
    }
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = (app, plugin_id);
    }
}

#[tauri::command]
pub fn plugin_settings_secret_keys(app: AppHandle, plugin_id: String) -> Result<Vec<String>, String> {
    let manifest = read_installed_manifest(&app, &plugin_id)?;
    let declared: std::collections::HashSet<&str> = manifest
        .settings
        .iter()
        .filter(|field| field.field_type == "secret")
        .map(|field| field.key.as_str())
        .collect();
    if declared.is_empty() {
        return Ok(Vec::new());
    }
    let dir = secrets_root(&app)?;
    let keys = list_setting_secret_keys(&dir, &plugin_id)?;
    Ok(keys
        .into_iter()
        .filter(|key| declared.contains(key.as_str()))
        .collect())
}

#[tauri::command]
pub fn plugin_settings_set_secret(
    app: AppHandle,
    plugin_id: String,
    key: String,
    value: String,
) -> Result<(), String> {
    let manifest = read_installed_manifest(&app, &plugin_id)?;
    let is_declared_secret = manifest
        .settings
        .iter()
        .any(|field| field.key == key && field.field_type == "secret");
    if !is_declared_secret {
        return Err("undeclared_setting_secret".into());
    }
    let dir = secrets_root(&app)?;
    set_setting_secret(&dir, &plugin_id, &key, &value)
}

#[tauri::command]
pub fn plugin_settings_remove_secret(
    app: AppHandle,
    plugin_id: String,
    key: String,
) -> Result<(), String> {
    let _ = read_installed_manifest(&app, &plugin_id)?;
    let dir = secrets_root(&app)?;
    remove_setting_secret(&dir, &plugin_id, &key)
}

#[tauri::command]
pub fn plugin_auth_has_cookies(app: AppHandle, plugin_id: String) -> Result<bool, String> {
    if !is_valid_plugin_id(&plugin_id) {
        return Err("invalid_plugin_id".into());
    }
    let dir = secrets_root(&app)?;
    if let Ok(manifest) = read_installed_manifest(&app, &plugin_id) {
        return Ok(has_signed_in_cookies_for_manifest(&dir, &plugin_id, &manifest));
    }
    Ok(has_origin_cookies(&dir, &plugin_id))
}

#[tauri::command]
pub fn plugin_auth_clear_cookies(app: AppHandle, plugin_id: String) -> Result<(), String> {
    let dir = secrets_root(&app)?;
    clear_plugin_secrets(&dir, &plugin_id)
}

/// Write-only persistence of plugin-scoped cookies and custom auth headers into the
/// plugin's AES-256-GCM vault. Every origin must be declared in `manifest.domains`.
#[tauri::command]
pub fn plugin_auth_save_credentials(
    app: AppHandle,
    plugin_id: String,
    origins: Vec<String>,
    cookies: Option<BTreeMap<String, String>>,
    headers: Option<BTreeMap<String, String>>,
) -> Result<(), String> {
    let manifest = read_installed_manifest(&app, &plugin_id)?;
    let auth_configured = manifest
        .auth
        .as_ref()
        .is_some_and(|v| v.get("type").and_then(|t| t.as_str()) != Some("none"));
    if !auth_configured {
        return Err("auth_not_configured".into());
    }
    if origins.is_empty() || origins.len() > 32 {
        return Err("invalid_origin".into());
    }
    for origin in &origins {
        if !is_https_url_allowed(origin, &manifest.domains) {
            return Err("domain_not_allowed".into());
        }
    }
    let dir = secrets_root(&app)?;
    store_origin_credentials(
        &dir,
        &plugin_id,
        &origins,
        &cookies.unwrap_or_default(),
        &headers.unwrap_or_default(),
    )
}

/// Open a host-managed embedded WebView login window for an installed plugin declaring
/// `auth.type = "webview-cookies"`, capture only cookies matching its declared `cookieDomains`
/// and `domains`, and persist them into the plugin's encrypted vault.
#[tauri::command]
pub async fn plugin_auth_open_webview_login(
    app: AppHandle,
    plugin_id: String,
) -> Result<bool, String> {
    let manifest = read_installed_manifest(&app, &plugin_id)?;
    let (auth, login_url) = validate_webview_auth_spec(&manifest)?;

    let display_name = manifest
        .locales
        .get("zh-CN")
        .or_else(|| manifest.locales.get("zh"))
        .and_then(|map| map.get("name"))
        .map(String::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(manifest.name.trim());

    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        // Mobile builds launch the generalized native WebView sign-in sheet
        // (Android YoutubeLoginActivity / iOS IOSYoutubeSignIn.swift) for any
        // `webview-cookies` plugin, then map captured cookies through the exact
        // same declared-domain filter as desktop logins before storing in the vault.
        let title = format!("登录 {display_name}");
        let Some(raw_payload) = native_webview_sign_in(
            &app,
            login_url.as_str(),
            &auth.cookie_domains,
            &manifest.domains,
            &auth.signed_in_cookies,
            &title,
        )
        .await?
        else {
            return Ok(false);
        };
        let fallback_domain = auth.cookie_domains.first().map(String::as_str).unwrap_or("");
        let captured = parse_mobile_captured_cookies(&raw_payload, fallback_domain);
        let Some(origin_map) = map_captured_cookies_to_origins(
            &captured,
            &auth.cookie_domains,
            &manifest.domains,
            &auth.signed_in_cookies,
        ) else {
            return Err("signed_in_cookies_missing".into());
        };
        let dir = secrets_root(&app)?;
        store_origin_cookies_map(&dir, &plugin_id, origin_map)?;
        return Ok(true);
    }

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        use std::time::{Duration, Instant};

        let label = plugin_login_window_label(&plugin_id);
        let title = format!("登录 {display_name} — Plip");
        let parsed_webview_url: tauri::Url = login_url
            .as_str()
            .parse()
            .map_err(|_| "invalid_login_url".to_owned())?;

        if let Some(existing) = app.get_webview_window(&label) {
            let _ = existing.unminimize();
            let _ = existing.show();
            let _ = existing.set_focus();
        } else {
            let ua = if cfg!(target_os = "macos") {
                "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Safari/605.1.15"
            } else if cfg!(target_os = "windows") {
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
            } else {
                "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
            };
            let created = tauri::WebviewWindowBuilder::new(
                &app,
                &label,
                tauri::WebviewUrl::External(parsed_webview_url),
            )
            .title(&title)
            .inner_size(520.0, 760.0)
            .center()
            .visible(true)
            .focused(true)
            .incognito(true)
            .accept_first_mouse(true)
            .disable_drag_drop_handler()
            .enable_clipboard_access()
            .user_agent(ua)
            .build()
            .map_err(|e| format!("无法打开应用内登录窗口：{e}"))?;
            let _ = created.set_focus();
        }

        let collect_cookies = |win: tauri::WebviewWindow| -> Result<Vec<(String, String, String)>, String> {
            let now_unix = now_unix_secs();
            win.cookies()
                .map(|list| {
                    list.into_iter()
                        .filter_map(|cookie| {
                            if let Some(exp) = cookie.expires_datetime() {
                                let ts = exp.unix_timestamp();
                                if ts > 0 && ts <= now_unix {
                                    return None;
                                }
                            }
                            if let Some(path) = cookie.path() {
                                let trimmed_path = path.trim();
                                if !trimmed_path.is_empty() && trimmed_path != "/" {
                                    return None;
                                }
                            }
                            let domain = cookie.domain()?.trim().to_owned();
                            let name = cookie.name().trim().to_owned();
                            let value = cookie.value().trim().to_owned();
                            Some((domain, name, value))
                        })
                        .collect::<Vec<_>>()
                })
                .map_err(|e| format!("读取登录 Cookie 失败：{e}"))
        };

        let dir = secrets_root(&app)?;
        let deadline = Instant::now() + Duration::from_secs(600);
        while Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(700)).await;
            let Some(win) = app.get_webview_window(&label) else {
                return Ok(false);
            };
            let on_declared_domain = win
                .url()
                .ok()
                .is_some_and(|u| is_https_url_allowed(u.as_str(), &manifest.domains));
            if !on_declared_domain {
                continue;
            }
            let win_for_read = win.clone();
            let raw_cookies =
                tauri::async_runtime::spawn_blocking(move || collect_cookies(win_for_read))
                    .await
                    .map_err(|e| format!("读取登录状态失败：{e}"))??;

            if let Some(initial_map) = map_captured_cookies_to_origins(
                &raw_cookies,
                &auth.cookie_domains,
                &manifest.domains,
                &auth.signed_in_cookies,
            ) {
                // Allow late session cookies to finish settling before taking the final sweep.
                tokio::time::sleep(Duration::from_millis(900)).await;
                let final_map = if let Some(win_again) = app.get_webview_window(&label) {
                    tauri::async_runtime::spawn_blocking(move || collect_cookies(win_again))
                        .await
                        .ok()
                        .and_then(Result::ok)
                        .and_then(|cookies| {
                            map_captured_cookies_to_origins(
                                &cookies,
                                &auth.cookie_domains,
                                &manifest.domains,
                                &auth.signed_in_cookies,
                            )
                        })
                        .unwrap_or(initial_map)
                } else {
                    initial_map
                };
                store_origin_cookies_map(&dir, &plugin_id, final_map)?;
                if let Some(win_close) = app.get_webview_window(&label) {
                    let _ = win_close.close();
                }
                return Ok(true);
            }
        }
        if let Some(win) = app.get_webview_window(&label) {
            let _ = win.close();
        }
        Ok(false)
    }
}

/// Import cookies from a user-selected Netscape `cookies.txt` text blob into the plugin's
/// encrypted vault, strictly bounded to its declared `cookieDomains` and `domains`.
#[tauri::command]
pub fn plugin_auth_import_cookies_txt(
    app: AppHandle,
    plugin_id: String,
    contents: String,
) -> Result<bool, String> {
    if contents.len() > MAX_COOKIES_TXT_BYTES {
        return Err("cookies_file_too_large".into());
    }
    let manifest = read_installed_manifest(&app, &plugin_id)?;
    let (auth, _login_url) = validate_webview_auth_spec(&manifest)?;
    if !auth.allow_browser_cookie_import {
        return Err("browser_cookie_import_disallowed".into());
    }
    let now_unix = now_unix_secs();
    let parsed = parse_netscape_cookies(&contents, now_unix);
    let Some(origin_map) = map_captured_cookies_to_origins(
        &parsed,
        &auth.cookie_domains,
        &manifest.domains,
        &auth.signed_in_cookies,
    ) else {
        return Ok(false);
    };
    let dir = secrets_root(&app)?;
    store_origin_cookies_map(&dir, &plugin_id, origin_map)?;
    Ok(true)
}

/// Open the plugin's declared `auth.loginUrl` in the system browser (desktop only). Used
/// for sites whose sign-in needs the real browser (passkeys); the session is then lifted
/// with `plugin_auth_import_browser_cookies`.
#[tauri::command]
pub fn plugin_auth_open_external_login(app: AppHandle, plugin_id: String) -> Result<(), String> {
    let manifest = read_installed_manifest(&app, &plugin_id)?;
    let (auth, login_url) = validate_webview_auth_spec(&manifest)?;
    if !auth.allow_browser_cookie_import {
        return Err("browser_cookie_import_disallowed".into());
    }
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = (app, login_url);
        Err("browser_cookie_import_desktop_only".into())
    }
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        use tauri_plugin_opener::OpenerExt;
        app.opener()
            .open_url(login_url.as_str(), None::<&str>)
            .map_err(|_| "open_browser_failed".to_owned())
    }
}

/// Harvest matching site cookies from a local desktop browser using the host's bundled yt-dlp
/// cookie reader, filter strictly against the plugin's declared domains, and persist into its
/// AES-256-GCM encrypted vault. Plaintext cookies are never returned across IPC.
#[tauri::command]
pub async fn plugin_auth_import_browser_cookies(
    app: AppHandle,
    plugin_id: String,
    browser: Option<String>,
) -> Result<String, String> {
    let manifest = read_installed_manifest(&app, &plugin_id)?;
    let (auth, _login_url) = validate_webview_auth_spec(&manifest)?;
    if !auth.allow_browser_cookie_import {
        return Err("browser_cookie_import_disallowed".into());
    }

    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = (app, browser);
        return Err("browser_cookie_import_desktop_only".into());
    }

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        const ALLOWED_BROWSERS: &[&str] = &[
            "chrome", "edge", "brave", "firefox", "safari", "chromium", "opera", "vivaldi",
        ];
        let candidates: Vec<String> = match browser.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            Some(requested) => {
                let lower = requested.to_ascii_lowercase();
                if !ALLOWED_BROWSERS.contains(&lower.as_str()) {
                    return Err("unsupported_browser".into());
                }
                vec![lower]
            }
            None => vec![
                "chrome".into(),
                "edge".into(),
                "brave".into(),
                "chromium".into(),
                "opera".into(),
                "vivaldi".into(),
                "firefox".into(),
                "safari".into(),
            ],
        };

        let bin = crate::youtube::ytdlp_binary(&app)?;
        let quickjs = crate::youtube::quickjs_binary(&app);
        let dir = secrets_root(&app)?;
        ensure_private_dir(&dir)?;

        let now_unix = now_unix_secs();
        let mut saw_permission_denied = false;
        let mut saw_running = false;
        let mut saw_locked = false;

        for candidate in candidates {
            if let Some(preflight) = crate::browser_cookies::preflight_browser_failure(&candidate) {
                match preflight {
                    crate::browser_cookies::BrowserCookieFailure::PermissionDenied => {
                        saw_permission_denied = true;
                    }
                    crate::browser_cookies::BrowserCookieFailure::Running => {
                        saw_running = true;
                    }
                    crate::browser_cookies::BrowserCookieFailure::Locked => {
                        saw_locked = true;
                    }
                    _ => {}
                }
                continue;
            }
            let bin_clone = bin.clone();
            let candidate_clone = candidate.clone();
            let dir_clone = dir.clone();
            let quickjs_clone = quickjs.clone();
            let cookie_domains = auth.cookie_domains.clone();
            let manifest_domains = manifest.domains.clone();
            let signed_in_cookies = auth.signed_in_cookies.clone();

            let outcome = tauri::async_runtime::spawn_blocking(move || {
                let prepared_list = match crate::browser_cookies::prepare_browser_cookie_specs(
                    &candidate_clone,
                ) {
                    Ok(list) => list,
                    Err((failure, _)) => return Err(Some(failure)),
                };
                let mut last_failure: Option<crate::browser_cookies::BrowserCookieFailure> = None;
                for prepared in prepared_list {
                    // Use a private 0700 temp directory with a NOT-YET-CREATED `cookies.txt`
                    // path: yt-dlp tries to parse an existing `--cookies` file on startup and
                    // aborts with `does not look like a Netscape format cookies file` if given
                    // a pre-created 0-byte tempfile.
                    let Ok(temp_dir) = tempfile::Builder::new()
                        .prefix(&format!(".browser-{candidate_clone}-"))
                        .tempdir_in(&dir_clone)
                    else {
                        continue;
                    };
                    #[cfg(unix)]
                    {
                        use std::os::unix::fs::PermissionsExt;
                        let _ = fs::set_permissions(
                            temp_dir.path(),
                            fs::Permissions::from_mode(0o700),
                        );
                    }
                    let temp_path = temp_dir.path().join("cookies.txt");
                    let mut args: Vec<String> = vec![
                        "--cookies-from-browser".into(),
                        prepared.spec.clone(),
                        "--cookies".into(),
                        temp_path.to_string_lossy().into_owned(),
                        "--proxy".into(),
                        String::new(),
                        "--skip-download".into(),
                        "--no-warnings".into(),
                        "--playlist-items".into(),
                        "0".into(),
                    ];
                    if let Some(qjs) = &quickjs_clone {
                        args.push("--js-runtimes".into());
                        args.push(format!("quickjs:{qjs}"));
                    }
                    args.push("--".into());
                    args.push("http://127.0.0.1:1/".into());

                    let output = match crate::browser_cookies::run_ytdlp(&bin_clone, &args) {
                        Ok(out) => out,
                        Err(_) => continue,
                    };
                    drop(prepared);
                    if output.timed_out {
                        last_failure = Some(crate::browser_cookies::BrowserCookieFailure::Timeout);
                        continue;
                    }
                    let Ok(text) = fs::read_to_string(&temp_path) else {
                        last_failure = Some(crate::browser_cookies::classify_failure(
                            &output.stderr,
                            output.timed_out,
                        ));
                        continue;
                    };
                    drop(temp_dir);
                    let parsed = parse_netscape_cookies(&text, now_unix);
                    if let Some(origin_map) = map_captured_cookies_to_origins(
                        &parsed,
                        &cookie_domains,
                        &manifest_domains,
                        &signed_in_cookies,
                    ) {
                        return Ok(origin_map);
                    }
                    let classified =
                        crate::browser_cookies::classify_failure(&output.stderr, output.timed_out);
                    if matches!(
                        classified,
                        crate::browser_cookies::BrowserCookieFailure::PermissionDenied
                            | crate::browser_cookies::BrowserCookieFailure::Locked
                            | crate::browser_cookies::BrowserCookieFailure::Running
                    ) {
                        last_failure = Some(classified);
                    }
                }
                Err(last_failure)
            })
            .await
            .map_err(|_| "browser_import_failed".to_owned())?;

            match outcome {
                Ok(origin_map) => {
                    store_origin_cookies_map(&dir, &plugin_id, origin_map)?;
                    return Ok(candidate);
                }
                Err(Some(crate::browser_cookies::BrowserCookieFailure::PermissionDenied)) => {
                    saw_permission_denied = true;
                }
                Err(Some(crate::browser_cookies::BrowserCookieFailure::Running)) => {
                    saw_running = true;
                }
                Err(Some(crate::browser_cookies::BrowserCookieFailure::Locked)) => {
                    saw_locked = true;
                }
                Err(_) => {}
            }
        }
        if saw_permission_denied {
            return Err("browser_permission_denied".into());
        }
        if saw_running {
            return Err("browser_running".into());
        }
        if saw_locked {
            return Err("browser_locked".into());
        }
        Err("browser_session_not_found".into())
    }
}

/// Open macOS System Settings -> Privacy & Security -> Full Disk Access so the user can
/// explicitly authorize Plip to read local browser sign-in status if desired.
#[tauri::command]
pub fn open_macos_privacy_settings(app: AppHandle) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        use tauri_plugin_opener::OpenerExt;
        app.opener()
            .open_url(
                "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles",
                None::<&str>,
            )
            .map_err(|_| "open_settings_failed".to_owned())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = app;
        Err("unsupported_platform".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encrypts_cookies_per_plugin_and_enforces_exact_origin_and_aad() {
        let dir = tempfile::tempdir().unwrap();
        merge_origin_set_cookies(
            dir.path(),
            "plip.youtube",
            "https://www.youtube.com/watch?v=1",
            &[
                "SAPISID=abc123; Path=/; Secure".to_owned(),
                "SID=xyz; Path=/; HttpOnly".to_owned(),
            ],
        )
        .unwrap();

        assert!(has_origin_cookies(dir.path(), "plip.youtube"));
        assert!(!has_origin_cookies(dir.path(), "plip.zlib"));
        assert_eq!(
            sapisid_for_origin(dir.path(), "plip.youtube", "https://www.youtube.com").as_deref(),
            Some("abc123")
        );

        let header = cookie_header_for_request(
            dir.path(),
            "plip.youtube",
            "https://www.youtube.com/youtubei/v1/browse",
        )
        .unwrap();
        assert!(header.contains("SAPISID=abc123"));
        assert!(header.contains("SID=xyz"));

        // Different subdomain, port, or plugin must never receive cookies.
        assert!(cookie_header_for_request(
            dir.path(),
            "plip.youtube",
            "https://m.youtube.com/browse"
        )
        .is_none());
        assert!(cookie_header_for_request(
            dir.path(),
            "plip.youtube",
            "https://www.youtube.com:8443/browse"
        )
        .is_none());
        assert!(cookie_header_for_request(
            dir.path(),
            "plip.zlib",
            "https://www.youtube.com/browse"
        )
        .is_none());

        // Copying ciphertext to another plugin id must fail AAD decryption.
        fs::copy(
            vault_path(dir.path(), "plip.youtube").unwrap(),
            vault_path(dir.path(), "plip.zlib").unwrap(),
        )
        .unwrap();
        assert!(read_vault(dir.path(), "plip.zlib").is_err());

        // Max-Age=0 clears the cookie cleanly.
        merge_origin_set_cookies(
            dir.path(),
            "plip.youtube",
            "https://www.youtube.com/",
            &["SAPISID=deleted; Max-Age=0".to_owned()],
        )
        .unwrap();
        assert!(sapisid_for_origin(dir.path(), "plip.youtube", "https://www.youtube.com").is_none());

        clear_plugin_secrets(dir.path(), "plip.youtube").unwrap();
        assert!(!has_origin_cookies(dir.path(), "plip.youtube"));
    }

    #[test]
    fn maps_webview_cookies_strictly_to_declared_origins_and_detects_sign_in() {
        let cookie_domains = vec![".youtube.com".to_owned(), ".google.com".to_owned()];
        let manifest_domains = vec![
            "www.youtube.com".to_owned(),
            "youtube.com".to_owned(),
            "youtu.be".to_owned(),
        ];
        let signed_in = vec!["SAPISID".to_owned(), "__Secure-3PAPISID".to_owned()];

        // Missing signed-in cookie returns None.
        let incomplete = vec![(".youtube.com".to_owned(), "VISITOR".to_owned(), "v1".to_owned())];
        assert!(map_captured_cookies_to_origins(
            &incomplete,
            &cookie_domains,
            &manifest_domains,
            &signed_in
        )
        .is_none());

        // Captured cookies map wildcard `.youtube.com` onto declared youtube origins only,
        // never onto `youtu.be` or undeclared `.google.com` / `evil.com`.
        let captured = vec![
            (".youtube.com".to_owned(), "SAPISID".to_owned(), "tok123".to_owned()),
            ("www.youtube.com".to_owned(), "HOSTONLY".to_owned(), "h1".to_owned()),
            (".google.com".to_owned(), "SID".to_owned(), "goog".to_owned()),
            (".evil.com".to_owned(), "SAPISID".to_owned(), "bad".to_owned()),
        ];
        let mapped = map_captured_cookies_to_origins(
            &captured,
            &cookie_domains,
            &manifest_domains,
            &signed_in,
        )
        .unwrap();

        assert_eq!(mapped.len(), 2);
        assert!(mapped.contains_key("https://www.youtube.com"));
        assert!(mapped.contains_key("https://youtube.com"));
        assert!(!mapped.contains_key("https://youtu.be"));
        assert_eq!(
            mapped["https://www.youtube.com"].get("HOSTONLY").map(String::as_str),
            Some("h1")
        );
        assert!(!mapped["https://youtube.com"].contains_key("HOSTONLY"));

        let dir = tempfile::tempdir().unwrap();
        store_origin_cookies_map(dir.path(), "plip.youtube", mapped).unwrap();
        assert_eq!(
            sapisid_for_origin(dir.path(), "plip.youtube", "https://www.youtube.com").as_deref(),
            Some("tok123")
        );
        assert!(cookie_header_for_request(
            dir.path(),
            "plip.youtube",
            "https://youtu.be/dQw4w9WgXcQ"
        )
        .is_none());
    }

    #[test]
    fn parses_netscape_cookies_and_imports_only_declared_non_expired_cookies() {
        let now = 1_750_000_000;
        let sample = "\
# Netscape HTTP Cookie File
#HttpOnly_.youtube.com\tTRUE\t/\tTRUE\t1900000000\tSAPISID\tvalid_tok
.youtube.com\tTRUE\t/\tTRUE\t1700000000\tEXPIRED_KEY\tstale
.evil.com\tTRUE\t/\tTRUE\t1900000000\tSAPISID\tbad_tok
";
        let parsed = parse_netscape_cookies(sample, now);
        assert_eq!(parsed.len(), 2);
        assert!(parsed.iter().all(|(_, k, _)| k != "EXPIRED_KEY"));

        let mapped = map_captured_cookies_to_origins(
            &parsed,
            &[".youtube.com".to_owned()],
            &["www.youtube.com".to_owned()],
            &["SAPISID".to_owned()],
        )
        .unwrap();
        assert_eq!(mapped.len(), 1);
        assert_eq!(
            mapped["https://www.youtube.com"].get("SAPISID").map(String::as_str),
            Some("valid_tok")
        );
    }

    #[test]
    fn validates_webview_auth_spec_and_rejects_malformed_set_cookies() {
        let make_manifest = |auth: Option<serde_json::Value>| crate::plugin_host::SourceManifest {
            id: "plip.youtube".into(),
            name: "YouTube".into(),
            kind: None,
            version: "1.0.0".into(),
            min_app_version: "1.0.2".into(),
            platforms: vec!["desktop".into()],
            capabilities: vec!["media-resolve".into()],
            domains: vec!["www.youtube.com".into()],
            asset_domains: vec![],
            url_match_patterns: vec![],
            auth,
            entry: "index.js".into(),
            icon: None,
            settings: vec![],
            locales: std::collections::HashMap::new(),
        };

        assert_eq!(
            validate_webview_auth_spec(&make_manifest(None)).unwrap_err(),
            "auth_not_configured"
        );
        assert_eq!(
            validate_webview_auth_spec(&make_manifest(Some(serde_json::json!({
                "type": "form",
                "loginUrl": "https://accounts.google.com/"
            }))))
            .unwrap_err(),
            "unsupported_auth_type"
        );
        assert_eq!(
            validate_webview_auth_spec(&make_manifest(Some(serde_json::json!({
                "type": "webview-cookies",
                "loginUrl": "http://accounts.google.com/",
                "cookieDomains": [".youtube.com"],
                "signedInCookies": ["SAPISID"]
            }))))
            .unwrap_err(),
            "invalid_login_url"
        );
        assert_eq!(
            validate_webview_auth_spec(&make_manifest(Some(serde_json::json!({
                "type": "webview-cookies",
                "loginUrl": "https://127.0.0.1/login",
                "cookieDomains": [".youtube.com"],
                "signedInCookies": ["SAPISID"]
            }))))
            .unwrap_err(),
            "invalid_login_url"
        );
        assert_eq!(
            validate_webview_auth_spec(&make_manifest(Some(serde_json::json!({
                "type": "webview-cookies",
                "loginUrl": "https://accounts.google.com/ServiceLogin",
                "cookieDomains": [".youtube.com"],
                "signedInCookies": []
            }))))
            .unwrap_err(),
            "invalid_signed_in_cookies"
        );
        assert!(validate_webview_auth_spec(&make_manifest(Some(serde_json::json!({
            "type": "webview-cookies",
            "loginUrl": "https://accounts.google.com/ServiceLogin",
            "cookieDomains": [".youtube.com"],
            "signedInCookies": ["SAPISID"]
        }))))
        .is_ok());

        let dir = tempfile::tempdir().unwrap();
        merge_origin_set_cookies(
            dir.path(),
            "plip.youtube",
            "https://www.youtube.com/",
            &[
                "BAD NAME=1; Path=/".to_owned(),
                "SAPISID=bad\r\ninjected; Path=/".to_owned(),
                "GOOD=ok123; Path=/".to_owned(),
            ],
        )
        .unwrap();
        assert_eq!(
            cookie_header_for_request(dir.path(), "plip.youtube", "https://www.youtube.com/watch")
                .as_deref(),
            Some("GOOD=ok123")
        );
        let exported = export_netscape_cookies_for_origin(
            dir.path(),
            "plip.youtube",
            "https://www.youtube.com",
            ".youtube.com",
        )
        .expect("exported netscape jar");
        assert!(exported.starts_with("# Netscape HTTP Cookie File\n"));
        assert!(exported.contains(".youtube.com\tTRUE\t/\tTRUE\t0\tGOOD\tok123"));
        clear_plugin_secrets(dir.path(), "plip.youtube").unwrap();
        assert!(export_netscape_cookies_for_origin(
            dir.path(),
            "plip.youtube",
            "https://www.youtube.com",
            ".youtube.com",
        )
        .is_none());

        // Write-only encrypted cookies + custom headers for form-auth plugins (e.g. Zlib EAPI).
        let mut cookies = BTreeMap::new();
        cookies.insert("remix_userid".to_owned(), "9001".to_owned());
        cookies.insert("remix_userkey".to_owned(), "tok_xyz".to_owned());
        let mut headers = BTreeMap::new();
        headers.insert("remix-userid".to_owned(), "9001".to_owned());
        headers.insert("remix-userkey".to_owned(), "tok_xyz".to_owned());
        headers.insert("Authorization".to_owned(), "Bearer tok_bearer_123".to_owned());
        headers.insert("Cookie".to_owned(), "spoofed=1".to_owned());
        headers.insert("Cookie2".to_owned(), "spoofed=2".to_owned());
        headers.insert("Transfer-Encoding".to_owned(), "chunked".to_owned());
        headers.insert("Proxy-Authorization".to_owned(), "Basic bad".to_owned());
        store_origin_credentials(
            dir.path(),
            "plip.zlib",
            &["https://zlib.bz".to_owned()],
            &cookies,
            &headers,
        )
        .unwrap();
        assert!(has_origin_cookies(dir.path(), "plip.zlib"));
        assert_eq!(
            cookie_header_for_request(dir.path(), "plip.zlib", "https://zlib.bz/dl/1").as_deref(),
            Some("remix_userid=9001; remix_userkey=tok_xyz")
        );
        let injected = headers_for_request(dir.path(), "plip.zlib", "https://zlib.bz/eapi/book/1/h/file");
        assert_eq!(
            injected,
            vec![
                ("authorization".to_owned(), "Bearer tok_bearer_123".to_owned()),
                ("remix-userid".to_owned(), "9001".to_owned()),
                ("remix-userkey".to_owned(), "tok_xyz".to_owned()),
            ]
        );
        assert!(headers_for_request(dir.path(), "plip.zlib", "https://evil.example/").is_empty());

        // Non-Bearer/Basic Authorization values are rejected.
        assert!(is_valid_vault_header_entry("Authorization", "Bearer abc"));
        assert!(is_valid_vault_header_entry("Authorization", "Basic dXNlcjpwYXNz"));
        assert!(!is_valid_vault_header_entry("Authorization", "Bearer   "));
        assert!(!is_valid_vault_header_entry("Authorization", "Digest realm=x"));
        assert!(!is_valid_vault_header_entry("Connection", "keep-alive"));
    }

    #[test]
    fn maps_wildcard_manifest_domains_and_parses_expires_and_caps_entries() {
        // Wildcard manifest domain `*.bilibili.com` maps `.bilibili.com` -> `www.bilibili.com`
        // and concrete subdomain cookie `api.bilibili.com` -> `api.bilibili.com`.
        let captured = vec![
            (".bilibili.com".to_owned(), "SESSDATA".to_owned(), "bili_tok".to_owned()),
            ("api.bilibili.com".to_owned(), "API_KEY".to_owned(), "api_tok".to_owned()),
            (".evilbilibili.com".to_owned(), "SESSDATA".to_owned(), "bad".to_owned()),
        ];
        let mapped = map_captured_cookies_to_origins(
            &captured,
            &[".bilibili.com".to_owned()],
            &["*.bilibili.com".to_owned()],
            &["SESSDATA".to_owned()],
        )
        .expect("wildcard manifest domain should map cookies");
        assert_eq!(
            mapped["https://www.bilibili.com"].get("SESSDATA").map(String::as_str),
            Some("bili_tok")
        );
        assert_eq!(
            mapped["https://api.bilibili.com"].get("API_KEY").map(String::as_str),
            Some("api_tok")
        );
        assert!(!mapped.contains_key("https://evilbilibili.com"));

        // HTTP date parsing + Max-Age <= 0 + Expires expiration + 64-entry cap.
        assert_eq!(parse_http_date_unix("Thu, 01 Jan 1970 00:00:00 GMT"), Some(0));
        assert_eq!(parse_http_date_unix("Thu, 01-Jan-70 00:00:00 GMT"), Some(0));
        assert_eq!(parse_http_date_unix("Wed, 21 Oct 2015 07:28:00 GMT"), Some(1_445_412_480));
        assert_eq!(parse_http_date_unix("Sun Nov  6 08:49:37 1994"), Some(784_111_777));

        let dir = tempfile::tempdir().unwrap();
        merge_origin_set_cookies(
            dir.path(),
            "plip.exp",
            "https://example.com/",
            &[
                "A=1; Max-Age=3600".to_owned(),
                "B=2; Expires=Wed, 21 Oct 2099 07:28:00 GMT".to_owned(),
                "C=3; Max-Age=0100".to_owned(),
            ],
        )
        .unwrap();
        let hdr = cookie_header_for_request(dir.path(), "plip.exp", "https://example.com/").unwrap();
        assert!(hdr.contains("A=1") && hdr.contains("B=2") && hdr.contains("C=3"));

        merge_origin_set_cookies(
            dir.path(),
            "plip.exp",
            "https://example.com/",
            &[
                "A=x; Max-Age=-1".to_owned(),
                "B=x; Expires=Thu, 01 Jan 1970 00:00:00 GMT".to_owned(),
            ],
        )
        .unwrap();
        let hdr = cookie_header_for_request(dir.path(), "plip.exp", "https://example.com/").unwrap();
        assert_eq!(hdr, "C=3");

        // Cap at 64 cookies per origin.
        let batch: Vec<String> = (0..80).map(|i| format!("K{i}=V{i}; Path=/")).collect();
        merge_origin_set_cookies(dir.path(), "plip.cap", "https://example.com/", &batch).unwrap();
        let vault = read_vault(dir.path(), "plip.cap").unwrap();
        assert_eq!(vault.cookies_by_origin["https://example.com"].len(), MAX_ENTRIES_PER_ORIGIN);

        // Corrupted vault propagates error rather than silently wiping existing file.
        fs::write(vault_path(dir.path(), "plip.corrupt").unwrap(), b"corrupt-bytes").unwrap();
        assert!(merge_origin_set_cookies(
            dir.path(),
            "plip.corrupt",
            "https://example.com/",
            &["X=1".to_owned()],
        )
        .is_err());

        // Collision-free login window labels distinguish `.` vs `-`.
        let l1 = plugin_login_window_label("plip.foo.bar");
        let l2 = plugin_login_window_label("plip-foo-bar");
        assert_ne!(l1, l2);
        assert!(l1.starts_with("plip-plugin-login-"));
        assert_eq!(l1.len(), "plip-plugin-login-".len() + 16);
    }

    #[test]
    fn serializes_concurrent_vault_writes_and_discovers_youtube_plugins_dynamically() {
        let dir = tempfile::tempdir().unwrap();
        let secrets = dir.path().join("secrets");
        std::thread::scope(|scope| {
            for i in 0..8 {
                let secrets_ref = &secrets;
                scope.spawn(move || {
                    merge_origin_set_cookies(
                        secrets_ref,
                        "plip.concurrent",
                        "https://example.com/",
                        &[format!("C{i}=V{i}; Path=/")],
                    )
                    .unwrap();
                });
            }
        });
        let vault = read_vault(&secrets, "plip.concurrent").unwrap();
        assert_eq!(vault.cookies_by_origin["https://example.com"].len(), 8);

        // Dynamic YouTube media-resolve plugin discovery (no hardcoded "plip.youtube").
        let plugins_dir = dir.path().join("plugins");
        let custom_dir = plugins_dir.join("vendor.video.hub");
        fs::create_dir_all(&custom_dir).unwrap();
        fs::write(
            custom_dir.join("manifest.json"),
            serde_json::json!({
                "id": "vendor.video.hub",
                "name": "Custom Video",
                "version": "1.0.0",
                "minAppVersion": "1.0.0",
                "platforms": ["desktop"],
                "capabilities": ["media-resolve"],
                "domains": ["www.youtube.com"],
                "entry": "index.js"
            })
            .to_string(),
        )
        .unwrap();
        fs::write(custom_dir.join("index.js"), "module.exports = {};").unwrap();

        // Arbitrary cookie (PREF) must NOT count as a YouTube session.
        merge_origin_set_cookies(
            &secrets,
            "vendor.video.hub",
            "https://www.youtube.com/watch",
            &["PREF=tz=UTC; Path=/".to_owned()],
        )
        .unwrap();
        assert!(youtube_plugin_export_netscape_cookies_in(&plugins_dir, &secrets).is_none());

        // Real YouTube session cookie (SAPISID) is discovered dynamically.
        merge_origin_set_cookies(
            &secrets,
            "vendor.video.hub",
            "https://www.youtube.com/watch",
            &["SAPISID=real_sess; Path=/".to_owned()],
        )
        .unwrap();
        assert!(youtube_plugin_export_netscape_cookies_in(&plugins_dir, &secrets)
            .unwrap()
            .contains("\tSAPISID\treal_sess"));

        clear_plugin_secrets(&secrets, "vendor.video.hub").unwrap();
        assert!(youtube_plugin_export_netscape_cookies_in(&plugins_dir, &secrets).is_none());
    }

    #[test]
    fn maps_native_sign_in_cookie_header_onto_declared_youtube_origins() {
        let captured = cookie_header_pairs(
            "SAPISID=abc; __Secure-3PAPISID=def; PREF=f1; broken; =x; empty=",
            YOUTUBE_COOKIE_DOMAIN,
        );
        assert_eq!(captured.len(), 3);
        let cookie_domains = vec![".youtube.com".to_owned(), ".google.com".to_owned()];
        let domains = vec!["www.youtube.com".to_owned(), "youtube.com".to_owned()];
        let signed_in = vec!["SAPISID".to_owned()];
        assert!(cookie_domain_matches(YOUTUBE_COOKIE_DOMAIN, &cookie_domains));
        let map = map_captured_cookies_to_origins(&captured, &cookie_domains, &domains, &signed_in)
            .expect("signed-in header maps");
        let www = map.get("https://www.youtube.com").expect("www origin");
        assert_eq!(www.get("SAPISID").map(String::as_str), Some("abc"));
        assert_eq!(www.get("PREF").map(String::as_str), Some("f1"));
        assert!(map.contains_key("https://youtube.com"));
        // A header without any signed-in cookie is rejected rather than stored.
        let anonymous = cookie_header_pairs("PREF=f1; VISITOR_INFO1_LIVE=x", YOUTUBE_COOKIE_DOMAIN);
        assert!(map_captured_cookies_to_origins(&anonymous, &cookie_domains, &domains, &signed_in).is_none());
        // Plugins whose cookie domains do not cover youtube.com cannot use the native window.
        assert!(!cookie_domain_matches(YOUTUBE_COOKIE_DOMAIN, &[".bilibili.com".to_owned()]));
    }

    #[test]
    fn webview_cookie_auth_ignores_anonymous_cookies_and_guards_set_cookie_persistence() {
        let dir = tempfile::tempdir().unwrap();
        let make_manifest = |auth: Option<serde_json::Value>| crate::plugin_host::SourceManifest {
            id: "plip.youtube".into(),
            name: "YouTube".into(),
            kind: None,
            version: "1.0.0".into(),
            min_app_version: "1.0.0".into(),
            platforms: vec!["desktop".into()],
            capabilities: vec!["media-resolve".into()],
            domains: vec!["www.youtube.com".into()],
            asset_domains: vec![],
            url_match_patterns: vec![],
            auth,
            locales: Default::default(),
            entry: "index.js".into(),
            icon: None,
            settings: vec![],
        };

        let yt_manifest = make_manifest(Some(serde_json::json!({
            "type": "webview-cookies",
            "loginUrl": "https://accounts.google.com/ServiceLogin?service=youtube",
            "cookieDomains": [".youtube.com"],
            "signedInCookies": ["SAPISID", "__Secure-3PAPISID"],
            "allowBrowserCookieImport": true
        })));

        // Unauthenticated webview-cookies plugin must not persist anonymous response Set-Cookie.
        assert!(!has_signed_in_cookies_for_manifest(dir.path(), "plip.youtube", &yt_manifest));
        assert!(!should_persist_response_set_cookies(dir.path(), "plip.youtube", &yt_manifest));

        // Even if anonymous cookies somehow exist in the vault, they must not count as signed in.
        merge_origin_set_cookies(
            dir.path(),
            "plip.youtube",
            "https://www.youtube.com/feed/channels",
            &[
                "YSC=anon123; Path=/".to_owned(),
                "VISITOR_INFO1_LIVE=vis456; Path=/".to_owned(),
            ],
        )
        .unwrap();
        assert!(has_origin_cookies(dir.path(), "plip.youtube"));
        assert!(!has_signed_in_cookies_for_manifest(dir.path(), "plip.youtube", &yt_manifest));
        assert!(!should_persist_response_set_cookies(dir.path(), "plip.youtube", &yt_manifest));

        // Storing a real declared signed-in cookie flips the session to signed in and allows refresh.
        merge_origin_set_cookies(
            dir.path(),
            "plip.youtube",
            "https://www.youtube.com/",
            &["__Secure-3PAPISID=real_sig_token; Path=/; Secure".to_owned()],
        )
        .unwrap();
        assert!(has_signed_in_cookies_for_manifest(dir.path(), "plip.youtube", &yt_manifest));
        assert!(should_persist_response_set_cookies(dir.path(), "plip.youtube", &yt_manifest));

        // Expiring the signed-in cookie drops back to signed out even though YSC remains.
        merge_origin_set_cookies(
            dir.path(),
            "plip.youtube",
            "https://www.youtube.com/",
            &["__Secure-3PAPISID=; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/".to_owned()],
        )
        .unwrap();
        assert!(!has_signed_in_cookies_for_manifest(dir.path(), "plip.youtube", &yt_manifest));

        // Auth-none plugins never persist Set-Cookie; form plugins allow Set-Cookie persistence.
        let none_manifest = make_manifest(Some(serde_json::json!({ "type": "none" })));
        let form_manifest = make_manifest(Some(serde_json::json!({ "type": "form", "fields": [] })));
        assert!(!should_persist_response_set_cookies(dir.path(), "plip.none", &none_manifest));
        assert!(should_persist_response_set_cookies(dir.path(), "plip.form", &form_manifest));
    }

    #[test]
    fn setting_secrets_are_encrypted_isolated_and_cleared_with_vault() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(list_setting_secret_keys(dir.path(), "plip.notion").unwrap(), Vec::<String>::new());

        // Reject CRLF / empty / invalid key.
        assert_eq!(
            set_setting_secret(dir.path(), "plip.notion", "apiToken", "bad\r\ntoken").unwrap_err(),
            "invalid_setting_secret"
        );
        assert_eq!(
            set_setting_secret(dir.path(), "plip.notion", "../bad", "secret").unwrap_err(),
            "invalid_setting_key"
        );

        set_setting_secret(dir.path(), "plip.notion", "apiToken", "secret_abc_123").unwrap();
        assert_eq!(
            list_setting_secret_keys(dir.path(), "plip.notion").unwrap(),
            vec!["apiToken".to_owned()]
        );
        assert_eq!(
            get_setting_secret(dir.path(), "plip.notion", "apiToken").as_deref(),
            Some("secret_abc_123")
        );
        // Strictly isolated per plugin_id.
        assert_eq!(get_setting_secret(dir.path(), "plip.other", "apiToken"), None);

        // Removing one key leaves empty list; clear_plugin_secrets wipes everything.
        remove_setting_secret(dir.path(), "plip.notion", "apiToken").unwrap();
        assert_eq!(list_setting_secret_keys(dir.path(), "plip.notion").unwrap(), Vec::<String>::new());
        set_setting_secret(dir.path(), "plip.notion", "apiToken", "secret_xyz").unwrap();
        clear_plugin_secrets(dir.path(), "plip.notion").unwrap();
        assert_eq!(get_setting_secret(dir.path(), "plip.notion", "apiToken"), None);
    }

    #[test]
    fn mobile_webview_login_probes_and_maps_general_third_party_plugin_cookies() {
        let cookie_domains = vec![".bilibili.com".to_owned()];
        let manifest_domains = vec![
            "api.bilibili.com".to_owned(),
            "www.bilibili.com".to_owned(),
            "*.bilibili.com".to_owned(),
            "evil.example.com".to_owned(),
        ];
        let probes = build_mobile_cookie_probe_urls(&cookie_domains, &manifest_domains);
        assert!(probes.contains(&"https://api.bilibili.com".to_owned()));
        assert!(probes.contains(&"https://www.bilibili.com".to_owned()));
        assert!(probes.contains(&"https://bilibili.com".to_owned()));
        assert!(!probes.contains(&"https://evil.example.com".to_owned()));

        // Android / iOS JSON payload with both declared and foreign cookies.
        let json_payload = serde_json::json!([
            { "domain": "api.bilibili.com", "name": "SESSDATA", "value": "sess_123" },
            { "domain": ".bilibili.com", "name": "bili_jct", "value": "csrf_456" },
            { "domain": ".google.com", "name": "SID", "value": "should_not_leak" },
        ])
        .to_string();
        let captured = parse_mobile_captured_cookies(&json_payload, ".bilibili.com");
        assert_eq!(captured.len(), 3);

        let signed_in = vec!["SESSDATA".to_owned()];
        let mapped = map_captured_cookies_to_origins(
            &captured,
            &cookie_domains,
            &manifest_domains,
            &signed_in,
        )
        .expect("maps third-party mobile cookies");

        // Foreign .google.com cookie is stripped; api.bilibili.com & www.bilibili.com receive allowed cookies.
        assert!(!mapped.contains_key("https://google.com"));
        assert!(!mapped.contains_key("https://evil.example.com"));
        let api = mapped.get("https://api.bilibili.com").expect("api origin");
        assert_eq!(api.get("SESSDATA").map(String::as_str), Some("sess_123"));
        assert_eq!(api.get("bili_jct").map(String::as_str), Some("csrf_456"));
        let www = mapped.get("https://www.bilibili.com").expect("www origin");
        assert_eq!(www.get("bili_jct").map(String::as_str), Some("csrf_456"));

        // Legacy cookie header fallback still works when a native side returns `k=v; k2=v2`.
        let legacy = parse_mobile_captured_cookies("SESSDATA=legacy_1; bili_jct=csrf_2", ".bilibili.com");
        assert_eq!(legacy.len(), 2);
        let mapped_legacy = map_captured_cookies_to_origins(
            &legacy,
            &cookie_domains,
            &manifest_domains,
            &signed_in,
        )
        .expect("maps legacy header");
        assert_eq!(
            mapped_legacy
                .get("https://api.bilibili.com")
                .and_then(|jar| jar.get("SESSDATA"))
                .map(String::as_str),
            Some("legacy_1")
        );

        // Malformed JSON array returns empty rather than misparsing as cookie header.
        assert!(parse_mobile_captured_cookies("[not-json", ".bilibili.com").is_empty());

        // YouTube probe URLs include m.youtube.com for mobile WebView coverage.
        let yt_probes = build_mobile_cookie_probe_urls(
            &[".youtube.com".to_owned()],
            &["www.youtube.com".to_owned()],
        );
        assert!(yt_probes.contains(&"https://www.youtube.com".to_owned()));
        assert!(yt_probes.contains(&"https://m.youtube.com".to_owned()));
    }
}
