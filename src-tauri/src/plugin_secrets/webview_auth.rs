use super::*;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct WebviewCookieAuthSpec {
    #[serde(rename = "type")]
    pub(super) kind: String,
    pub(super) login_url: String,
    #[serde(default)]
    pub(super) cookie_domains: Vec<String>,
    #[serde(default)]
    pub(super) signed_in_cookies: Vec<String>,
    #[serde(default)]
    pub(super) allow_browser_cookie_import: bool,
}

pub(super) const MAX_COOKIES_TXT_BYTES: usize = 2 * 1024 * 1024;

/// Parse a Netscape HTTP Cookie File (`cookies.txt`) into `(domain, name, value)` tuples,
/// skipping comments, malformed rows, and already-expired cookies.
pub(super) fn parse_netscape_cookies(raw: &str, now_unix: i64) -> Vec<(String, String, String)> {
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

pub(super) fn validate_webview_auth_spec(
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

pub(super) fn cookie_domain_matches(raw_domain: &str, allowed_patterns: &[String]) -> bool {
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
pub(super) fn cookie_header_pairs(header: &str, cookie_domain: &str) -> Vec<(String, String, String)> {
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
pub(super) struct MobileCapturedCookie {
    pub(super) domain: String,
    pub(super) name: String,
    pub(super) value: String,
}

/// Parse mobile WebView login output: either a JSON array of `{ domain, name, value }`
/// entries (generalized plugin login) or a legacy `name=value; ...` cookie header.
#[cfg(any(target_os = "android", target_os = "ios", test))]
pub(super) fn parse_mobile_captured_cookies(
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
pub(super) fn build_mobile_cookie_probe_urls(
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
pub(super) async fn native_webview_sign_in(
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
pub(super) async fn native_webview_sign_in(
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

pub(super) fn declared_hosts_matching_cookie_domain(raw_domain: &str, manifest_domains: &[String]) -> Vec<String> {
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
pub(super) fn map_captured_cookies_to_origins(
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
    clear_plugin_auth_cookies(&dir, &plugin_id)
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

/// Persist user-opted-in form login fields (e.g. email + password) into the
/// plugin's AES-256-GCM vault. Host-UI-only; never exposed to plugin workers.
#[tauri::command]
pub fn plugin_auth_save_form_credentials(
    app: AppHandle,
    plugin_id: String,
    fields: BTreeMap<String, String>,
) -> Result<(), String> {
    let manifest = read_installed_manifest(&app, &plugin_id)?;
    let allowed = manifest_form_field_names(&manifest).ok_or_else(|| "auth_not_form".to_owned())?;
    let dir = secrets_root(&app)?;
    save_remembered_form(&dir, &plugin_id, &allowed, &fields)
}

/// Load previously remembered form login fields for the host UI login dialog.
#[tauri::command]
pub fn plugin_auth_load_form_credentials(
    app: AppHandle,
    plugin_id: String,
) -> Result<Option<BTreeMap<String, String>>, String> {
    let manifest = read_installed_manifest(&app, &plugin_id)?;
    let Some(allowed) = manifest_form_field_names(&manifest) else {
        return Ok(None);
    };
    let dir = secrets_root(&app)?;
    load_remembered_form(&dir, &plugin_id, &allowed)
}

/// Clear remembered form login fields without disturbing active session cookies
/// or plugin setting secrets.
#[tauri::command]
pub fn plugin_auth_clear_form_credentials(
    app: AppHandle,
    plugin_id: String,
) -> Result<(), String> {
    if !is_valid_plugin_id(&plugin_id) {
        return Err("invalid_plugin_id".into());
    }
    let dir = secrets_root(&app)?;
    clear_remembered_form(&dir, &plugin_id)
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

