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
    is_safe_domain_pattern, is_safe_public_https_url, is_valid_plugin_id, read_installed_manifest,
    should_inject_cookie,
};
use reqwest::Url;
use ring::aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_256_GCM, NONCE_LEN};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager};

const STORE_FORMAT_VERSION: u8 = 1;
const STORE_KEY_LEN: usize = 32;

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
struct PluginVault {
    /// Exact normalized HTTPS origin (`https://host[:port]`) -> cookie_name -> cookie_value.
    #[serde(default)]
    cookies_by_origin: BTreeMap<String, BTreeMap<String, String>>,
    /// Form credential fields stored strictly for host-side auth flows.
    #[serde(default)]
    form_credentials: BTreeMap<String, String>,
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

fn write_private_atomic(dir: &Path, path: &Path, bytes: &[u8]) -> Result<(), String> {
    fs::create_dir_all(dir).map_err(|_| "session_store".to_owned())?;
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

fn load_existing_key(base_dir: &Path) -> Result<Option<[u8; STORE_KEY_LEN]>, String> {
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

fn load_or_create_key(base_dir: &Path) -> Result<[u8; STORE_KEY_LEN], String> {
    if let Some(existing) = load_existing_key(base_dir)? {
        return Ok(existing);
    }
    let mut key = [0u8; STORE_KEY_LEN];
    getrandom::fill(&mut key).map_err(|_| "session_store".to_owned())?;
    write_private_atomic(base_dir, &master_key_path(base_dir), &key)?;
    Ok(key)
}

fn read_vault(base_dir: &Path, plugin_id: &str) -> Result<PluginVault, String> {
    let path = vault_path(base_dir, plugin_id)?;
    let raw = match fs::read(&path) {
        Ok(bytes) => bytes,
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(PluginVault::default()),
        Err(_) => return Err("session_store".into()),
    };
    if raw.len() <= 1 + NONCE_LEN || raw[0] != STORE_FORMAT_VERSION {
        return Err("session_store".into());
    }
    let Some(key_bytes) = load_existing_key(base_dir)? else {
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

fn write_vault(base_dir: &Path, plugin_id: &str, vault: &PluginVault) -> Result<(), String> {
    let path = vault_path(base_dir, plugin_id)?;
    let key_bytes = load_or_create_key(base_dir)?;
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

fn is_valid_cookie_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 128
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.'))
}

fn is_valid_cookie_value(value: &str) -> bool {
    value.len() <= 4096 && !value.bytes().any(|b| b == b'\r' || b == b'\n' || b == b';')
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
    let mut vault = read_vault(base_dir, plugin_id).unwrap_or_default();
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
        let lower_raw = raw.to_ascii_lowercase();
        if value.is_empty() || lower_raw.contains("max-age=0") {
            if jar.remove(name).is_some() {
                changed = true;
            }
            continue;
        }
        if is_valid_cookie_value(value) && jar.get(name).map(String::as_str) != Some(value) {
            jar.insert(name.to_owned(), value.to_owned());
            changed = true;
        }
    }
    if changed {
        vault.cookies_by_origin.retain(|_, cookies| !cookies.is_empty());
        write_vault(base_dir, plugin_id, &vault)?;
    }
    Ok(())
}

pub fn cookie_header_for_request(
    base_dir: &Path,
    plugin_id: &str,
    request_url: &str,
) -> Option<String> {
    let vault = read_vault(base_dir, plugin_id).ok()?;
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

pub fn sapisid_for_origin(base_dir: &Path, plugin_id: &str, origin: &str) -> Option<String> {
    let normalized = normalize_https_origin(origin).ok()?;
    let vault = read_vault(base_dir, plugin_id).ok()?;
    let jar = vault.cookies_by_origin.get(&normalized)?;
    jar.get("SAPISID")
        .or_else(|| jar.get("__Secure-3PAPISID"))
        .cloned()
}

pub fn has_origin_cookies(base_dir: &Path, plugin_id: &str) -> bool {
    read_vault(base_dir, plugin_id)
        .map(|vault| vault.cookies_by_origin.values().any(|jar| !jar.is_empty()))
        .unwrap_or(false)
}

pub fn clear_plugin_secrets(base_dir: &Path, plugin_id: &str) -> Result<(), String> {
    let path = vault_path(base_dir, plugin_id)?;
    if path.exists() {
        fs::remove_file(&path).map_err(|_| "session_store".to_owned())?;
    }
    Ok(())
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

fn declared_hosts_matching_cookie_domain(raw_domain: &str, manifest_domains: &[String]) -> Vec<String> {
    let trimmed = raw_domain.trim().to_ascii_lowercase();
    if trimmed.is_empty() {
        return Vec::new();
    }
    let wildcard = trimmed.starts_with('.');
    let bare = trimmed.trim_start_matches('.');
    let mut hosts = Vec::new();
    for declared in manifest_domains {
        let lower = declared.trim().to_ascii_lowercase();
        if lower.is_empty() || lower.starts_with("*.") {
            continue;
        }
        let matches = if wildcard {
            lower == bare || lower.ends_with(&format!(".{bare}"))
        } else {
            lower == bare
        };
        if matches && !hosts.contains(&lower) {
            hosts.push(lower);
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
    let mut vault = read_vault(base_dir, plugin_id).unwrap_or_default();
    for (origin, cookies) in by_origin {
        let normalized = normalize_https_origin(&origin)?;
        let jar = vault.cookies_by_origin.entry(normalized).or_default();
        for (name, value) in cookies {
            if is_valid_cookie_name(&name) && is_valid_cookie_value(&value) {
                jar.insert(name, value);
            }
        }
    }
    vault.cookies_by_origin.retain(|_, cookies| !cookies.is_empty());
    write_vault(base_dir, plugin_id, &vault)
}

#[tauri::command]
pub fn plugin_auth_has_cookies(app: AppHandle, plugin_id: String) -> Result<bool, String> {
    if !is_valid_plugin_id(&plugin_id) {
        return Err("invalid_plugin_id".into());
    }
    let dir = secrets_root(&app)?;
    Ok(has_origin_cookies(&dir, &plugin_id))
}

#[tauri::command]
pub fn plugin_auth_clear_cookies(app: AppHandle, plugin_id: String) -> Result<(), String> {
    let dir = secrets_root(&app)?;
    clear_plugin_secrets(&dir, &plugin_id)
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

    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = (app, manifest, auth, login_url);
        return Err("webview_login_desktop_only".into());
    }

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        use std::time::{Duration, Instant};

        let label = format!("plip-plugin-login-{}", plugin_id.replace('.', "-"));
        let title = format!("登录 {} — Plip", manifest.name.trim());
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
            .accept_first_mouse(true)
            .disable_drag_drop_handler()
            .enable_clipboard_access()
            .user_agent(ua)
            .build()
            .map_err(|e| format!("无法打开应用内登录窗口：{e}"))?;
            let _ = created.set_focus();
        }

        let dir = secrets_root(&app)?;
        let deadline = Instant::now() + Duration::from_secs(600);
        while Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(700)).await;
            let Some(win) = app.get_webview_window(&label) else {
                return Ok(false);
            };
            let win_for_read = win.clone();
            let raw_cookies = tauri::async_runtime::spawn_blocking(move || {
                win_for_read
                    .cookies()
                    .map(|list| {
                        list.into_iter()
                            .filter_map(|cookie| {
                                let domain = cookie.domain()?.trim().to_owned();
                                let name = cookie.name().trim().to_owned();
                                let value = cookie.value().trim().to_owned();
                                Some((domain, name, value))
                            })
                            .collect::<Vec<_>>()
                    })
                    .map_err(|e| format!("读取登录 Cookie 失败：{e}"))
            })
            .await
            .map_err(|e| format!("读取登录状态失败：{e}"))??;

            if let Some(origin_map) = map_captured_cookies_to_origins(
                &raw_cookies,
                &auth.cookie_domains,
                &manifest.domains,
                &auth.signed_in_cookies,
            ) {
                store_origin_cookies_map(&dir, &plugin_id, origin_map)?;
                let _ = win.close();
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
    let now_unix = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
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
    let (auth, login_url) = validate_webview_auth_spec(&manifest)?;
    if !auth.allow_browser_cookie_import {
        return Err("browser_cookie_import_disallowed".into());
    }

    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = (app, browser, login_url);
        return Err("browser_cookie_import_desktop_only".into());
    }

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        const ALLOWED_BROWSERS: &[&str] = &["chrome", "edge", "brave", "firefox", "safari", "chromium", "opera", "vivaldi"];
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
                "firefox".into(),
                "safari".into(),
            ],
        };

        let bin = crate::youtube::ytdlp_binary(&app)?;
        let dir = secrets_root(&app)?;
        fs::create_dir_all(&dir).map_err(|_| "session_store".to_owned())?;
        let probe_url = manifest
            .domains
            .iter()
            .find(|d| !d.starts_with("*."))
            .map(|host| format!("https://{host}/"))
            .unwrap_or_else(|| login_url.as_str().to_owned());

        let now_unix = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0);

        for candidate in candidates {
            let scratch = dir.join(format!(".browser-{}-{}.tmp", candidate, uuid::Uuid::new_v4()));
            let bin_clone = bin.clone();
            let candidate_clone = candidate.clone();
            let scratch_clone = scratch.clone();
            let probe_clone = probe_url.clone();

            let raw_cookies = tauri::async_runtime::spawn_blocking(move || {
                let mut cmd = std::process::Command::new(&bin_clone);
                cmd.args([
                    "--cookies-from-browser",
                    &candidate_clone,
                    "--cookies",
                    &scratch_clone.to_string_lossy(),
                    "--proxy",
                    "",
                    "--skip-download",
                    "--no-warnings",
                    "--no-playlist",
                    &probe_clone,
                ]);
                #[cfg(target_os = "windows")]
                {
                    use std::os::windows::process::CommandExt;
                    cmd.creation_flags(0x08000000);
                }
                let _ = cmd.output();
                let content = fs::read_to_string(&scratch_clone).ok();
                let _ = fs::remove_file(&scratch_clone);
                content
            })
            .await
            .map_err(|_| "browser_import_failed".to_owned())?;

            let Some(text) = raw_cookies else {
                continue;
            };
            let parsed = parse_netscape_cookies(&text, now_unix);
            if let Some(origin_map) = map_captured_cookies_to_origins(
                &parsed,
                &auth.cookie_domains,
                &manifest.domains,
                &auth.signed_in_cookies,
            ) {
                store_origin_cookies_map(&dir, &plugin_id, origin_map)?;
                return Ok(candidate);
            }
        }
        Err("browser_session_not_found".into())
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
        assert!(mapped["https://youtube.com"].get("HOSTONLY").is_none());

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
            version: "1.0.0".into(),
            min_app_version: "1.0.2".into(),
            platforms: vec!["desktop".into()],
            capabilities: vec!["media-resolve".into()],
            domains: vec!["www.youtube.com".into()],
            asset_domains: vec![],
            url_match_patterns: vec![],
            auth,
            entry: "index.js".into(),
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
    }
}
