use base64::{engine::general_purpose::STANDARD, Engine};
use reqwest::header::{ACCEPT, ACCEPT_LANGUAGE, CONTENT_DISPOSITION, CONTENT_TYPE, COOKIE, LOCATION, REFERER, USER_AGENT};
use reqwest::Url;
use std::collections::HashSet;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::Semaphore;

#[cfg(not(any(target_os = "ios", target_os = "android")))]
const DESKTOP_SAFARI_UA: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15";
const DESKTOP_CHROME_UA: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
#[cfg(not(any(target_os = "ios", target_os = "android")))]
const MOBILE_SAFARI_UA: &str = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1";

const WEB_SNAPSHOT_COLLECTOR_JS: &str = include_str!("web_snapshot_collector.js");
const WEB_ELEMENT_PICKER_JS: &str = include_str!("web_element_picker.js");

#[cfg(not(any(target_os = "ios", target_os = "android")))]
const READER_EMBEDDED_WEBVIEW_LABEL: &str = "plip-reader-browser";
const MAX_REDIRECT_HOPS: usize = 6;
const MAX_HTML_BYTES: usize = 3 * 1024 * 1024;
const MAX_BINARY_DOC_BYTES: usize = 32 * 1024 * 1024;
const MAX_IMAGE_BYTES: usize = 8 * 1024 * 1024;
const MAX_BOOK_IMAGES: usize = 120;
const MAX_BOOK_IMAGES_TOTAL_BYTES: usize = 50 * 1024 * 1024;

pub fn validate_public_http_url(raw: &str) -> Result<Url, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 4096 {
        return Err("Unsupported webpage URL".to_owned());
    }
    let url = Url::parse(trimmed).map_err(|_| "Unsupported webpage URL".to_owned())?;
    let scheme = url.scheme();
    if scheme != "https" && scheme != "http" {
        return Err("Unsupported webpage URL".to_owned());
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("Unsupported webpage URL".to_owned());
    }
    let Some(host) = url.host_str() else {
        return Err("Unsupported webpage URL".to_owned());
    };
    if crate::http_client::is_blocked_hostname(host) {
        return Err("Blocked private webpage host".to_owned());
    }
    Ok(url)
}

fn sniff_html_charset(content_type: Option<&str>, bytes: &[u8]) -> Option<String> {
    if let Some(ct) = content_type {
        for part in ct.split(';').skip(1) {
            let trimmed = part.trim();
            if let Some((k, v)) = trimmed.split_once('=') {
                if k.trim().eq_ignore_ascii_case("charset") {
                    let label = v.trim().trim_matches(|c| c == '"' || c == '\'');
                    if !label.is_empty() {
                        return Some(label.to_owned());
                    }
                }
            }
        }
    }

    if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        return Some("utf-8".to_owned());
    }
    if bytes.starts_with(&[0xFF, 0xFE]) {
        return Some("utf-16le".to_owned());
    }
    if bytes.starts_with(&[0xFE, 0xFF]) {
        return Some("utf-16be".to_owned());
    }

    let prefix_len = bytes.len().min(4096);
    let ascii_head: String = bytes[..prefix_len]
        .iter()
        .map(|&b| if b.is_ascii() { b as char } else { ' ' })
        .collect();
    let lower = ascii_head.to_ascii_lowercase();

    let mut search_from = 0;
    while let Some(meta_rel) = lower[search_from..].find("<meta") {
        let meta_start = search_from + meta_rel;
        let Some(meta_end_rel) = lower[meta_start..].find('>') else {
            break;
        };
        let meta_tag = &lower[meta_start..meta_start + meta_end_rel + 1];
        if let Some(pos) = meta_tag.find("charset") {
            let after = meta_tag[pos + "charset".len()..].trim_start();
            if let Some(after_eq) = after.strip_prefix('=') {
                let val = after_eq
                    .trim_start()
                    .trim_start_matches(['"', '\'']);
                let end = val
                    .find(|c: char| !c.is_ascii_alphanumeric() && c != '-' && c != '_' && c != '.')
                    .unwrap_or(val.len());
                let label = &val[..end];
                if !label.is_empty() {
                    return Some(label.to_owned());
                }
            }
        }
        search_from = meta_start + meta_end_rel + 1;
    }

    None
}

fn decode_text_bytes(bytes: &[u8], content_type: Option<&str>) -> (String, String) {
    if let Some(label) = sniff_html_charset(content_type, bytes) {
        if let Some(encoding) = encoding_rs::Encoding::for_label(label.as_bytes()) {
            let (cow, _, _) = encoding.decode(bytes);
            return (cow.into_owned(), encoding.name().to_owned());
        }
    }
    let (cow, _, _) = encoding_rs::UTF_8.decode(bytes);
    (cow.into_owned(), "UTF-8".to_owned())
}

fn extract_filename(content_disposition: Option<&str>, final_url: &Url) -> Option<String> {
    if let Some(cd) = content_disposition {
        for part in cd.split(';') {
            let trimmed = part.trim();
            if let Some(rest) = trimmed
                .strip_prefix("filename=")
                .or_else(|| trimmed.strip_prefix("FILENAME="))
            {
                let name = rest.trim().trim_matches('"').trim_matches('\'');
                if !name.is_empty() {
                    return Some(name.to_owned());
                }
            }
        }
    }
    final_url
        .path_segments()
        .and_then(|mut s| s.next_back())
        .filter(|seg| !seg.is_empty())
        .map(|seg| percent_encoding::percent_decode_str(seg).decode_utf8_lossy().into_owned())
}

fn is_binary_document_mime(mime: &str, url: &Url) -> bool {
    let lower = mime.to_ascii_lowercase();
    if lower == "application/pdf"
        || lower == "application/epub+zip"
        || lower == "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        || lower == "application/rtf"
        || lower == "text/rtf"
        || lower == "application/x-mobipocket-ebook"
    {
        return true;
    }
    if lower == "application/octet-stream" {
        let path = url.path().to_ascii_lowercase();
        return path.ends_with(".pdf") || path.ends_with(".epub") || path.ends_with(".docx");
    }
    false
}

async fn read_capped_bytes(
    mut response: reqwest::Response,
    max_bytes: usize,
) -> Result<Vec<u8>, String> {
    let initial = response
        .content_length()
        .map(|len| (len as usize).min(max_bytes))
        .unwrap_or(0);
    let mut bytes = Vec::with_capacity(initial);
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|err| format!("Failed to read webpage response: {err}"))?
    {
        let remaining = max_bytes.saturating_sub(bytes.len());
        if remaining == 0 {
            break;
        }
        bytes.extend_from_slice(&chunk[..chunk.len().min(remaining)]);
        if bytes.len() >= max_bytes {
            break;
        }
    }
    Ok(bytes)
}

type CookieLookup<'a> = &'a (dyn Fn(&Url) -> Option<String> + Sync);

async fn send_public_get(
    initial_url: &str,
    accept: &str,
    referer: Option<&str>,
    cookie_lookup: Option<CookieLookup<'_>>,
) -> Result<(Url, reqwest::Response), String> {
    let client = crate::http_client::public_http_no_redirect(7, 15)
        .map_err(|err| format!("Failed to create HTTP client: {err}"))?;
    let mut current = validate_public_http_url(initial_url)?;

    for hop in 0..=MAX_REDIRECT_HOPS {
        let mut req = client
            .get(current.clone())
            .header(USER_AGENT, DESKTOP_CHROME_UA)
            .header(ACCEPT, accept)
            .header(ACCEPT_LANGUAGE, "zh-CN,zh;q=0.9,en-US;q=0.8,en;q=0.7");
        if let Some(r) = referer {
            req = req.header(REFERER, r);
        }
        if let Some(lookup) = cookie_lookup {
            if let Some(cookie_header) = lookup(&current) {
                if !cookie_header.is_empty() {
                    req = req.header(COOKIE, cookie_header);
                }
            }
        }
        let response = req
            .send()
            .await
            .map_err(|err| format!("Webpage request failed: {err}"))?;

        if response.status().is_redirection() {
            if let Some(loc) = response.headers().get(LOCATION).and_then(|v| v.to_str().ok()) {
                if hop < MAX_REDIRECT_HOPS {
                    let next = current
                        .join(loc)
                        .map_err(|_| "Invalid redirect target".to_owned())?;
                    current = validate_public_http_url(next.as_str())?;
                    continue;
                }
            }
            return Err("Too many redirects".to_owned());
        }

        return Ok((current, response));
    }
    Err("Too many redirects".to_owned())
}

#[derive(serde::Serialize, serde::Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct FetchedWebResource {
    pub url: String,
    pub status: u16,
    pub content_type: String,
    pub charset: String,
    pub html: String,
    #[serde(default)]
    pub binary_base64: Option<String>,
    #[serde(default)]
    pub file_name: Option<String>,
}

#[tauri::command]
pub async fn fetch_webpage_resource(url: String) -> Result<FetchedWebResource, String> {
    let (final_url, response) = send_public_get(
        &url,
        "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        None,
        None,
    )
    .await?;

    let status = response.status().as_u16();
    let raw_ct = response
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("text/html; charset=utf-8")
        .to_owned();
    let mime = raw_ct
        .split(';')
        .next()
        .unwrap_or("text/html")
        .trim()
        .to_ascii_lowercase();
    let cd = response
        .headers()
        .get(CONTENT_DISPOSITION)
        .and_then(|v| v.to_str().ok())
        .map(ToOwned::to_owned);
    let file_name = extract_filename(cd.as_deref(), &final_url);

    if !response.status().is_success() {
        return Err(format!("HTTP {status}"));
    }

    if is_binary_document_mime(&mime, &final_url) {
        let bytes = read_capped_bytes(response, MAX_BINARY_DOC_BYTES).await?;
        return Ok(FetchedWebResource {
            url: final_url.to_string(),
            status,
            content_type: mime,
            charset: "binary".to_owned(),
            html: String::new(),
            binary_base64: Some(STANDARD.encode(&bytes)),
            file_name,
        });
    }

    let bytes = read_capped_bytes(response, MAX_HTML_BYTES).await?;
    let (html, charset) = decode_text_bytes(&bytes, Some(&raw_ct));
    Ok(FetchedWebResource {
        url: final_url.to_string(),
        status,
        content_type: mime,
        charset,
        html,
        binary_base64: None,
        file_name,
    })
}

#[tauri::command]
pub async fn fetch_webpage_html(url: String) -> Result<String, String> {
    let resource = fetch_webpage_resource(url).await?;
    Ok(resource.html)
}

#[derive(serde::Serialize, serde::Deserialize, Debug, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct WebCapturePagination {
    #[serde(default)]
    pub next_url: Option<String>,
    #[serde(default)]
    pub prev_url: Option<String>,
}

#[derive(serde::Serialize, serde::Deserialize, Debug, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct WebCaptureMetrics {
    #[serde(default)]
    pub text_chars: Option<usize>,
    #[serde(default)]
    pub shadow_roots_flattened: Option<usize>,
    #[serde(default)]
    pub iframes_flattened: Option<usize>,
    #[serde(default)]
    pub hidden_nodes_marked: Option<usize>,
    #[serde(default)]
    pub fixed_overlays_marked: Option<usize>,
    #[serde(default)]
    pub images_hydrated: Option<usize>,
    #[serde(default)]
    pub viewport_width: Option<u32>,
}

#[derive(serde::Serialize, serde::Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ScrapedWebPage {
    pub url: String,
    pub title: String,
    pub html: String,
    #[serde(default)]
    pub canonical_url: Option<String>,
    #[serde(default)]
    pub lang: Option<String>,
    #[serde(default)]
    pub selected_html: Option<String>,
    #[serde(default)]
    pub picked_selector: Option<String>,
    #[serde(default)]
    pub pagination: Option<WebCapturePagination>,
    #[serde(default)]
    pub metrics: Option<WebCaptureMetrics>,
}

#[derive(serde::Serialize, serde::Deserialize, Debug, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct ReaderWebViewNavState {
    pub url: String,
    pub title: String,
    pub loading: bool,
    pub can_go_back: bool,
    pub can_go_forward: bool,
}

#[derive(serde::Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct LocalizedWebAsset {
    pub original_url: String,
    pub asset_url: String,
    pub width: Option<u32>,
    pub height: Option<u32>,
}

fn collector_eval_expr(include_selection: bool, picked_selector: Option<&str>) -> String {
    let opts = serde_json::json!({
        "maxHtml": 1_800_000,
        "includeSelection": include_selection,
        "pickedSelector": picked_selector,
    });
    format!("({WEB_SNAPSHOT_COLLECTOR_JS})({opts})")
}

fn picker_eval_expr(enable: bool) -> String {
    let flag = if enable { "true" } else { "false" };
    format!("({WEB_ELEMENT_PICKER_JS})({flag})")
}

fn parse_scraped_payload(payload: &str) -> Result<ScrapedWebPage, String> {
    if payload.len() > 5_000_000 {
        return Err("Embedded browser capture payload too large".to_owned());
    }
    let page = serde_json::from_str::<ScrapedWebPage>(payload)
        .map_err(|err| format!("Failed to decode scraped page: {err}"))?;
    if page.html.trim().is_empty() {
        return Err("Embedded browser captured an empty page".to_owned());
    }
    Ok(page)
}

#[cfg(any(not(any(target_os = "ios", target_os = "android")), test))]
#[derive(Clone, Debug)]
struct ScopedCookie {
    domain: String,
    include_subdomains: bool,
    path: String,
    secure: bool,
    name: String,
    value: String,
}

#[cfg(any(not(any(target_os = "ios", target_os = "android")), test))]
fn cookie_matches_url(cookie: &ScopedCookie, url: &Url) -> bool {
    if cookie.secure && url.scheme() != "https" {
        return false;
    }
    let Some(host) = url.host_str() else {
        return false;
    };
    let host_lower = host.to_ascii_lowercase();
    let domain_lower = cookie.domain.trim_start_matches('.').to_ascii_lowercase();
    let host_ok = if cookie.include_subdomains {
        host_lower == domain_lower || host_lower.ends_with(&format!(".{domain_lower}"))
    } else {
        host_lower == domain_lower
    };
    if !host_ok {
        return false;
    }
    let path = url.path();
    cookie.path.is_empty() || cookie.path == "/" || path.starts_with(&cookie.path)
}

#[cfg(any(not(any(target_os = "ios", target_os = "android")), test))]
fn build_cookie_header_for_url(cookies: &[ScopedCookie], url: &Url) -> Option<String> {
    let mut pairs = Vec::new();
    let mut seen = HashSet::new();
    for c in cookies {
        if !cookie_matches_url(c, url) {
            continue;
        }
        if seen.insert(c.name.as_str()) {
            pairs.push(format!("{}={}", c.name, c.value));
        }
    }
    (!pairs.is_empty()).then(|| pairs.join("; "))
}

#[cfg(not(any(target_os = "ios", target_os = "android")))]
fn collect_desktop_webview_cookies(app: &tauri::AppHandle) -> Vec<ScopedCookie> {
    use tauri::Manager;
    let Some(wv) = app.get_webview(READER_EMBEDDED_WEBVIEW_LABEL) else {
        return Vec::new();
    };
    let Ok(all) = wv.cookies() else {
        return Vec::new();
    };
    all.into_iter()
        .filter_map(|c| {
            let name = c.name().trim().to_owned();
            let value = c.value().trim().to_owned();
            let raw_domain = c.domain()?.trim().to_owned();
            if name.is_empty() || value.is_empty() || raw_domain.is_empty() {
                return None;
            }
            Some(ScopedCookie {
                include_subdomains: raw_domain.starts_with('.'),
                domain: raw_domain,
                path: c.path().unwrap_or("/").to_owned(),
                secure: c.secure().unwrap_or(false),
                name,
                value,
            })
        })
        .collect()
}

#[tauri::command]
pub async fn localize_web_book_assets(
    app: tauri::AppHandle,
    book_id: String,
    page_url: String,
    image_urls: Vec<String>,
    use_webview_cookies: Option<bool>,
) -> Result<Vec<LocalizedWebAsset>, String> {
    let validated_page = validate_public_http_url(&page_url)?;
    let referer_str = validated_page.to_string();
    let use_cookies = use_webview_cookies.unwrap_or(true);

    let mut deduped = Vec::new();
    let mut seen = HashSet::new();
    for raw in image_urls {
        let trimmed = raw.trim();
        if trimmed.is_empty() || !seen.insert(trimmed.to_owned()) {
            continue;
        }
        if validate_public_http_url(trimmed).is_ok() {
            deduped.push(trimmed.to_owned());
        }
        if deduped.len() >= MAX_BOOK_IMAGES {
            break;
        }
    }
    if deduped.is_empty() {
        return Ok(Vec::new());
    }

    #[cfg(not(any(target_os = "ios", target_os = "android")))]
    let desktop_cookies: Arc<Vec<ScopedCookie>> = if use_cookies {
        let app_clone = app.clone();
        Arc::new(
            tauri::async_runtime::spawn_blocking(move || collect_desktop_webview_cookies(&app_clone))
                .await
                .unwrap_or_default(),
        )
    } else {
        Arc::new(Vec::new())
    };
    #[cfg(any(target_os = "ios", target_os = "android"))]
    let _ = use_cookies;

    let semaphore = Arc::new(Semaphore::new(5));
    let total_bytes = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let mut tasks = Vec::with_capacity(deduped.len());

    for img_url in deduped {
        let sem = Arc::clone(&semaphore);
        let budget = Arc::clone(&total_bytes);
        let app_handle = app.clone();
        let bid = book_id.clone();
        let referer = referer_str.clone();
        #[cfg(not(any(target_os = "ios", target_os = "android")))]
        let cookies_ref = Arc::clone(&desktop_cookies);

        tasks.push(tokio::spawn(async move {
            let Ok(_permit) = sem.acquire().await else {
                return None;
            };
            if budget.load(std::sync::atomic::Ordering::Relaxed) >= MAX_BOOK_IMAGES_TOTAL_BYTES {
                return None;
            }

            #[cfg(not(any(target_os = "ios", target_os = "android")))]
            let cookie_fn = |u: &Url| build_cookie_header_for_url(&cookies_ref, u);
            #[cfg(not(any(target_os = "ios", target_os = "android")))]
            let cookie_opt: Option<CookieLookup<'_>> = Some(&cookie_fn);

            #[cfg(target_os = "android")]
            let android_cookie = if use_cookies {
                use tauri::Manager;
                let plugin = app_handle.state::<tauri_plugin_plip_reader_browser::ReaderBrowser<tauri::Wry>>();
                #[derive(serde::Deserialize)]
                struct CookieResp {
                    cookie: String,
                }
                plugin
                    .0
                    .run_mobile_plugin::<CookieResp>("getCookies", serde_json::json!({ "url": img_url }))
                    .ok()
                    .map(|r| r.cookie)
                    .filter(|s| !s.is_empty())
            } else {
                None
            };
            #[cfg(target_os = "android")]
            let initial_host = Url::parse(&img_url).ok().and_then(|u| u.host_str().map(str::to_ascii_lowercase));
            #[cfg(target_os = "android")]
            let cookie_fn = |u: &Url| {
                let target_host = u.host_str().map(str::to_ascii_lowercase);
                if target_host == initial_host {
                    android_cookie.clone()
                } else {
                    None
                }
            };
            #[cfg(target_os = "android")]
            let cookie_opt: Option<&(dyn Fn(&Url) -> Option<String> + Sync)> = Some(&cookie_fn);

            #[cfg(target_os = "ios")]
            let cookie_opt: Option<&(dyn Fn(&Url) -> Option<String> + Sync)> = None;

            let (_final_url, response) = send_public_get(
                &img_url,
                "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
                Some(&referer),
                cookie_opt,
            )
            .await
            .ok()?;

            if !response.status().is_success() {
                return None;
            }
            let ct = response
                .headers()
                .get(CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .map(ToOwned::to_owned);
            let bytes = read_capped_bytes(response, MAX_IMAGE_BYTES).await.ok()?;
            if bytes.is_empty() {
                return None;
            }
            let prev = budget.fetch_add(bytes.len(), std::sync::atomic::Ordering::Relaxed);
            if prev + bytes.len() > MAX_BOOK_IMAGES_TOTAL_BYTES {
                return None;
            }
            let stored = tauri::async_runtime::spawn_blocking(move || {
                crate::book_assets::store_image_bytes(&app_handle, &bid, &bytes, ct.as_deref())
            })
            .await
            .ok()?
            .ok()?;

            Some(LocalizedWebAsset {
                original_url: img_url,
                asset_url: stored.0,
                width: stored.1,
                height: stored.2,
            })
        }));
    }

    let mut out = Vec::new();
    for handle in tasks {
        if let Ok(Some(asset)) = handle.await {
            out.push(asset);
        }
    }
    Ok(out)
}

// ---------------------------------------------------------------------------
// macOS native WKWebView FFI bridge (WKContentWorld.defaultClient — CSP-immune)
// ---------------------------------------------------------------------------

#[cfg(target_os = "macos")]
extern "C" {
    fn plip_macos_eval_webview(
        webview: *mut std::ffi::c_void,
        script: *const std::ffi::c_char,
        context: *mut std::ffi::c_void,
        callback: extern "C" fn(*mut std::ffi::c_void, i32, *const std::ffi::c_char),
    );
    fn plip_macos_scrape_webpage(
        url: *const std::ffi::c_char,
        user_agent: *const std::ffi::c_char,
        script: *const std::ffi::c_char,
        context: *mut std::ffi::c_void,
        callback: extern "C" fn(*mut std::ffi::c_void, i32, *const std::ffi::c_char),
    );
    fn plip_macos_webview_nav_state(
        webview: *mut std::ffi::c_void,
        context: *mut std::ffi::c_void,
        callback: extern "C" fn(*mut std::ffi::c_void, i32, *const std::ffi::c_char),
    );
    fn plip_macos_webview_go_back(webview: *mut std::ffi::c_void);
    fn plip_macos_webview_go_forward(webview: *mut std::ffi::c_void);
    fn plip_macos_webview_set_ua(
        webview: *mut std::ffi::c_void,
        ua: *const std::ffi::c_char,
        reload: i32,
    );
}

#[cfg(any(target_os = "macos", target_os = "ios"))]
struct AppleCallbackSlot {
    sender: Option<tauri::async_runtime::Sender<Result<String, String>>>,
}

#[cfg(any(target_os = "macos", target_os = "ios"))]
extern "C" fn apple_string_complete(
    context: *mut std::ffi::c_void,
    status: i32,
    message: *const std::ffi::c_char,
) {
    if context.is_null() {
        return;
    }
    let mut slot = unsafe { Box::from_raw(context.cast::<AppleCallbackSlot>()) };
    let value = if message.is_null() {
        String::new()
    } else {
        unsafe { std::ffi::CStr::from_ptr(message).to_string_lossy().into_owned() }
    };
    if let Some(sender) = slot.sender.take() {
        let _ = sender.try_send(if status == 0 { Ok(value) } else { Err(value) });
    }
}

#[cfg(target_os = "macos")]
async fn eval_macos_webview(webview: &tauri::Webview, script: &str, timeout_secs: u64) -> Result<String, String> {
    use std::sync::atomic::{AtomicBool, Ordering};

    let c_script = std::ffi::CString::new(script).map_err(|_| "Invalid script".to_owned())?;
    let (sender, mut receiver) = tauri::async_runtime::channel(1);
    let slot_addr = Box::into_raw(Box::new(AppleCallbackSlot { sender: Some(sender) })) as usize;
    let ran = Arc::new(AtomicBool::new(false));
    let ran_inner = Arc::clone(&ran);

    let attached = webview.with_webview(move |platform| {
        ran_inner.store(true, Ordering::SeqCst);
        let slot = slot_addr as *mut AppleCallbackSlot;
        let view = platform.inner();
        if view.is_null() {
            apple_string_complete(slot.cast(), 1, c"Embedded browser is not open".as_ptr());
            return;
        }
        unsafe {
            plip_macos_eval_webview(view, c_script.as_ptr(), slot.cast(), apple_string_complete);
        }
    });
    if attached.is_err() && !ran.load(Ordering::SeqCst) {
        apple_string_complete(
            slot_addr as *mut std::ffi::c_void,
            1,
            c"Embedded browser eval failed".as_ptr(),
        );
    }
    attached.map_err(|err| err.to_string())?;
    match tokio::time::timeout(Duration::from_secs(timeout_secs), receiver.recv()).await {
        Ok(Some(Ok(payload))) => Ok(payload),
        Ok(Some(Err(err))) => Err(err),
        _ => Err("Embedded browser operation timed out".to_owned()),
    }
}

#[cfg(target_os = "macos")]
#[tauri::command]
pub async fn scrape_webpage_webview(
    _app: tauri::AppHandle,
    url: String,
    desktop_mode: Option<bool>,
) -> Result<ScrapedWebPage, String> {
    let validated = validate_public_http_url(&url)?;
    let c_url = std::ffi::CString::new(validated.as_str()).map_err(|_| "Invalid webpage URL".to_owned())?;
    let ua = if desktop_mode.unwrap_or(true) {
        DESKTOP_SAFARI_UA
    } else {
        MOBILE_SAFARI_UA
    };
    let c_ua = std::ffi::CString::new(ua).map_err(|_| "Invalid user agent".to_owned())?;
    let script = collector_eval_expr(false, None);
    let c_script = std::ffi::CString::new(script).map_err(|_| "Invalid collector script".to_owned())?;

    let (sender, mut receiver) = tauri::async_runtime::channel(1);
    let slot = Box::into_raw(Box::new(AppleCallbackSlot { sender: Some(sender) }));
    unsafe {
        plip_macos_scrape_webpage(
            c_url.as_ptr(),
            c_ua.as_ptr(),
            c_script.as_ptr(),
            slot.cast(),
            apple_string_complete,
        );
    }
    match tokio::time::timeout(Duration::from_secs(14), receiver.recv()).await {
        Ok(Some(Ok(payload))) => parse_scraped_payload(&payload),
        Ok(Some(Err(err))) => Err(err),
        _ => Err("WebView scraper timed out".to_owned()),
    }
}

// ---------------------------------------------------------------------------
// Windows / Linux offscreen scrape + live capture fallback
// ---------------------------------------------------------------------------

#[cfg(all(not(target_os = "macos"), not(target_os = "ios"), not(target_os = "android")))]
fn build_title_chunk_bootstrap(include_selection: bool, picked_selector: Option<&str>, prefix: &str, err_prefix: &str, auto_wait: bool) -> String {
    let collect_expr = collector_eval_expr(include_selection, picked_selector);
    if auto_wait {
        format!(
            r#"(() => {{
  if (window !== window.top) return;
  let sent = false;
  let lastLen = -1;
  let quiet = 0;
  let didLoad = false;
  const CHUNK_SIZE = 42000;
  function emitPayload() {{
    if (sent) return;
    sent = true;
    try {{
      const payload = {collect_expr};
      if (typeof payload !== 'string' || !payload || payload.startsWith('ERR:')) {{
        document.title = '{err_prefix}' + String(payload || 'Empty snapshot').replace(/^ERR:/, '');
        return;
      }}
      const total = Math.max(1, Math.ceil(payload.length / CHUNK_SIZE));
      let idx = 0;
      const sendNext = () => {{
        if (idx >= total) return;
        const slice = payload.slice(idx * CHUNK_SIZE, (idx + 1) * CHUNK_SIZE);
        document.title = '{prefix}' + idx + '/' + total + ':' + slice;
        idx += 1;
        if (idx < total) setTimeout(sendNext, 10);
      }};
      sendNext();
    }} catch (err) {{
      document.title = '{err_prefix}' + String(err && err.message ? err.message : err);
    }}
  }}
  function hydrateAndEmit() {{
    if (sent) return;
    const lazy = document.querySelectorAll('img[data-src], img[data-lazy-src], img[data-original], img[data-actualsrc], img[loading="lazy"]');
    const h = Math.max(document.body ? document.body.scrollHeight : 0, document.documentElement ? document.documentElement.scrollHeight : 0);
    if (lazy.length > 0 && h > (window.innerHeight || 800) * 1.15) {{
      window.scrollTo(0, Math.round(h * 0.35));
      setTimeout(() => window.scrollTo(0, Math.round(h * 0.72)), 110);
      setTimeout(() => window.scrollTo(0, Math.max(0, h - (window.innerHeight || 900))), 220);
      setTimeout(() => window.scrollTo(0, 0), 340);
      setTimeout(emitPayload, 520);
    }} else {{
      emitPayload();
    }}
  }}
  const timer = setInterval(() => {{
    if (sent) {{ clearInterval(timer); return; }}
    const textLen = document.body ? (document.body.innerText || '').replace(/\s+/g, ' ').trim().length : 0;
    const busy = !!document.querySelector('[aria-busy="true"], .skeleton, .loading-spinner');
    if (textLen === lastLen) quiet += 1; else {{ lastLen = textLen; quiet = 0; }}
    if ((textLen >= 300 && !busy && quiet >= 2) || ((didLoad || document.readyState === 'complete') && !busy && quiet >= 2)) {{
      clearInterval(timer);
      hydrateAndEmit();
    }}
  }}, 250);
  window.addEventListener('load', () => {{ didLoad = true; }}, {{ once: true }});
  setTimeout(() => {{ clearInterval(timer); hydrateAndEmit(); }}, 6000);
}})();"#
        )
    } else {
        format!(
            r#"(() => {{
  const CHUNK_SIZE = 42000;
  const origTitle = document.title || '';
  try {{
    const payload = {collect_expr};
    if (typeof payload !== 'string' || !payload || payload.startsWith('ERR:')) {{
      document.title = '{err_prefix}' + String(payload || 'Empty snapshot').replace(/^ERR:/, '');
      setTimeout(() => {{ document.title = origTitle; }}, 20);
      return;
    }}
    const total = Math.max(1, Math.ceil(payload.length / CHUNK_SIZE));
    let idx = 0;
    const sendNext = () => {{
      if (idx >= total) {{
        setTimeout(() => {{ document.title = origTitle; }}, 20);
        return;
      }}
      const slice = payload.slice(idx * CHUNK_SIZE, (idx + 1) * CHUNK_SIZE);
      document.title = '{prefix}' + idx + '/' + total + ':' + slice;
      idx += 1;
      setTimeout(sendNext, 10);
    }};
    sendNext();
  }} catch (err) {{
    document.title = '{err_prefix}' + String(err && err.message ? err.message : err);
    setTimeout(() => {{ document.title = origTitle; }}, 20);
  }}
}})();"#
        )
    }
}

#[cfg(all(not(target_os = "macos"), not(target_os = "ios"), not(target_os = "android")))]
#[tauri::command]
pub async fn scrape_webpage_webview(
    app: tauri::AppHandle,
    url: String,
    desktop_mode: Option<bool>,
) -> Result<ScrapedWebPage, String> {
    use std::sync::Mutex;
    use tauri::Manager;

    let validated = validate_public_http_url(&url)?;
    let parsed_url = tauri::Url::parse(validated.as_str())
        .map_err(|err| format!("Invalid article URL: {err}"))?;

    let label = format!("plip-scrape-{}", uuid::Uuid::new_v4().simple());
    let (tx, rx) = tokio::sync::oneshot::channel::<Result<ScrapedWebPage, String>>();
    let tx_slot = Arc::new(Mutex::new(Some(tx)));
    let chunks_buf: Arc<Mutex<Vec<Option<String>>>> = Arc::new(Mutex::new(Vec::new()));
    let tx_cb = Arc::clone(&tx_slot);
    let chunks_cb = Arc::clone(&chunks_buf);
    let ua = if desktop_mode.unwrap_or(true) {
        DESKTOP_CHROME_UA
    } else {
        MOBILE_SAFARI_UA
    };
    let script = build_title_chunk_bootstrap(false, None, "__PLIP_CAP__:", "__PLIP_CAP_ERR__:", true);

    let window = tauri::WebviewWindowBuilder::new(
        &app,
        &label,
        tauri::WebviewUrl::External(parsed_url),
    )
    .title("Plip Web Scraper")
    .visible(false)
    .focused(false)
    .skip_taskbar(true)
    .inner_size(1280.0, 900.0)
    .user_agent(ua)
    .initialization_script(&script)
    .on_document_title_changed(move |_win, title| {
        if let Some(err_msg) = title.strip_prefix("__PLIP_CAP_ERR__:") {
            if let Some(sender) = tx_cb.lock().ok().and_then(|mut g| g.take()) {
                let _ = sender.send(Err(err_msg.to_owned()));
            }
            return;
        }
        let Some(rest) = title.strip_prefix("__PLIP_CAP__:") else {
            return;
        };
        let Some((header, chunk)) = rest.split_once(':') else {
            return;
        };
        let Some((idx_str, total_str)) = header.split_once('/') else {
            return;
        };
        let (Ok(idx), Ok(total)) = (idx_str.parse::<usize>(), total_str.parse::<usize>()) else {
            return;
        };
        if total == 0 || total > 160 || idx >= total {
            return;
        }
        let Ok(mut buf) = chunks_cb.lock() else {
            return;
        };
        if buf.len() != total {
            *buf = vec![None; total];
        }
        buf[idx] = Some(chunk.to_owned());
        if buf.iter().all(|slot| slot.is_some()) {
            let joined: String = buf.iter().filter_map(|s| s.as_deref()).collect();
            let parsed = parse_scraped_payload(&joined);
            if let Some(sender) = tx_cb.lock().ok().and_then(|mut g| g.take()) {
                let _ = sender.send(parsed);
            }
        }
    })
    .build()
    .map_err(|err| format!("Failed to create scraper webview: {err}"))?;

    let result = match tokio::time::timeout(Duration::from_secs(12), rx).await {
        Ok(Ok(res)) => res,
        Ok(Err(_)) => Err("WebView scraper channel closed".to_owned()),
        Err(_) => Err("WebView scraper timed out".to_owned()),
    };

    let _ = window.destroy();
    if let Some(win) = app.get_webview_window(&label) {
        let _ = win.destroy();
    }
    result
}

// ---------------------------------------------------------------------------
// Embedded Desktop Reader WebView (macOS + Windows + Linux)
// ---------------------------------------------------------------------------

#[cfg(not(any(target_os = "ios", target_os = "android")))]
static READER_WEBVIEW_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[cfg(all(not(target_os = "macos"), not(target_os = "ios"), not(target_os = "android")))]
struct LiveCaptureState {
    tx: Option<tokio::sync::oneshot::Sender<Result<ScrapedWebPage, String>>>,
    chunks: Vec<Option<String>>,
}

#[cfg(all(not(target_os = "macos"), not(target_os = "ios"), not(target_os = "android")))]
static LIVE_CAPTURE_STATE: std::sync::OnceLock<Arc<std::sync::Mutex<LiveCaptureState>>> =
    std::sync::OnceLock::new();

#[cfg(all(not(target_os = "macos"), not(target_os = "ios"), not(target_os = "android")))]
fn live_capture_state() -> &'static Arc<std::sync::Mutex<LiveCaptureState>> {
    LIVE_CAPTURE_STATE.get_or_init(|| {
        Arc::new(std::sync::Mutex::new(LiveCaptureState {
            tx: None,
            chunks: Vec::new(),
        }))
    })
}

#[cfg(not(any(target_os = "ios", target_os = "android")))]
fn emit_desktop_nav_event(app: &tauri::AppHandle, url: String, title: String, loading: bool) {
    use tauri::Emitter;
    let _ = app.emit(
        "reader-webview-nav",
        ReaderWebViewNavState {
            url,
            title,
            loading,
            can_go_back: false,
            can_go_forward: false,
        },
    );
}

#[cfg(not(any(target_os = "ios", target_os = "android")))]
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn show_reader_webview(
    app: tauri::AppHandle,
    window: tauri::Window,
    url: String,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    reload: bool,
    desktop_mode: Option<bool>,
) -> Result<(), String> {
    use tauri::{LogicalPosition, LogicalSize, Manager};

    let _guard = READER_WEBVIEW_LOCK.lock().await;

    let validated = validate_public_http_url(&url)?;
    let parsed_url = tauri::Url::parse(validated.as_str())
        .map_err(|err| format!("Invalid article URL: {err}"))?;

    let w = width.max(100.0);
    let h = height.max(100.0);

    if let Some(existing) = app.get_webview(READER_EMBEDDED_WEBVIEW_LABEL) {
        let _ = existing.set_position(LogicalPosition::new(x, y));
        let _ = existing.set_size(LogicalSize::new(w, h));
        let current_url = existing.url().ok().map(|u| u.to_string()).unwrap_or_default();
        if reload || current_url != parsed_url.as_str() {
            existing
                .navigate(parsed_url)
                .map_err(|err| format!("Failed to navigate embedded browser: {err}"))?;
        }
        existing
            .show()
            .map_err(|err| format!("Failed to show embedded browser: {err}"))?;
        return Ok(());
    }

    let ua = if desktop_mode.unwrap_or(true) {
        if cfg!(target_os = "macos") {
            DESKTOP_SAFARI_UA
        } else {
            DESKTOP_CHROME_UA
        }
    } else {
        MOBILE_SAFARI_UA
    };

    let app_for_load = app.clone();
    let app_for_title = app.clone();
    #[cfg(all(not(target_os = "macos"), not(target_os = "ios"), not(target_os = "android")))]
    let capture_cb = Arc::clone(live_capture_state());

    let builder = tauri::webview::WebviewBuilder::new(
        READER_EMBEDDED_WEBVIEW_LABEL,
        tauri::WebviewUrl::External(parsed_url),
    )
    .user_agent(ua)
    .on_page_load(move |webview, payload| {
        let loading = matches!(payload.event(), tauri::webview::PageLoadEvent::Started);
        let url_str = payload.url().to_string();
        let current = webview.url().ok().map(|u| u.to_string()).unwrap_or(url_str);
        emit_desktop_nav_event(&app_for_load, current, String::new(), loading);
    })
    .on_document_title_changed(move |webview, title| {
        #[cfg(all(not(target_os = "macos"), not(target_os = "ios"), not(target_os = "android")))]
        {
            if let Some(err_msg) = title.strip_prefix("__PLIP_LIVE_ERR__:") {
                if let Ok(mut state) = capture_cb.lock() {
                    if let Some(tx) = state.tx.take() {
                        let _ = tx.send(Err(err_msg.to_owned()));
                    }
                    state.chunks.clear();
                }
                return;
            }
            if let Some(rest) = title.strip_prefix("__PLIP_LIVE_CAP__:") {
                if let Some((header, chunk)) = rest.split_once(':') {
                    if let Some((idx_str, total_str)) = header.split_once('/') {
                        if let (Ok(idx), Ok(total)) = (idx_str.parse::<usize>(), total_str.parse::<usize>()) {
                            if total > 0 && total <= 160 && idx < total {
                                if let Ok(mut state) = capture_cb.lock() {
                                    if state.tx.is_some() {
                                        if state.chunks.len() != total {
                                            state.chunks = vec![None; total];
                                        }
                                        state.chunks[idx] = Some(chunk.to_owned());
                                        if state.chunks.iter().all(|slot| slot.is_some()) {
                                            let joined: String = state.chunks.iter().filter_map(|s| s.as_deref()).collect();
                                            state.chunks.clear();
                                            let parsed = parse_scraped_payload(&joined);
                                            if let Some(tx) = state.tx.take() {
                                                let _ = tx.send(parsed);
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                return;
            }
        }
        if !title.starts_with("__PLIP_") {
            let url_str = webview.url().ok().map(|u| u.to_string()).unwrap_or_default();
            emit_desktop_nav_event(&app_for_title, url_str, title, false);
        }
    });

    window
        .add_child(
            builder,
            LogicalPosition::new(x, y),
            LogicalSize::new(w, h),
        )
        .map_err(|err| format!("Failed to embed browser webview: {err}"))?;

    Ok(())
}

#[cfg(target_os = "macos")]
#[tauri::command]
pub async fn capture_reader_webview_html(
    app: tauri::AppHandle,
    picked_selector: Option<String>,
) -> Result<ScrapedWebPage, String> {
    use tauri::Manager;

    let Some(existing) = app.get_webview(READER_EMBEDDED_WEBVIEW_LABEL) else {
        return Err("Embedded browser is not open".to_owned());
    };
    let script = collector_eval_expr(true, picked_selector.as_deref());
    let payload = eval_macos_webview(&existing, &script, 8).await?;
    parse_scraped_payload(&payload)
}

#[cfg(all(not(target_os = "macos"), not(target_os = "ios"), not(target_os = "android")))]
#[tauri::command]
pub async fn capture_reader_webview_html(
    app: tauri::AppHandle,
    picked_selector: Option<String>,
) -> Result<ScrapedWebPage, String> {
    use tauri::Manager;

    let Some(existing) = app.get_webview(READER_EMBEDDED_WEBVIEW_LABEL) else {
        return Err("Embedded browser is not open".to_owned());
    };

    let (tx, rx) = tokio::sync::oneshot::channel::<Result<ScrapedWebPage, String>>();
    {
        let mut state = live_capture_state()
            .lock()
            .map_err(|_| "Capture lock poisoned".to_owned())?;
        state.tx = Some(tx);
        state.chunks.clear();
    }

    let script = build_title_chunk_bootstrap(
        true,
        picked_selector.as_deref(),
        "__PLIP_LIVE_CAP__:",
        "__PLIP_LIVE_ERR__:",
        false,
    );
    existing
        .eval(&script)
        .map_err(|err| format!("Failed to capture embedded browser DOM: {err}"))?;

    match tokio::time::timeout(Duration::from_secs(6), rx).await {
        Ok(Ok(res)) => res,
        Ok(Err(_)) => Err("Embedded browser capture channel closed".to_owned()),
        Err(_) => {
            if let Ok(mut state) = live_capture_state().lock() {
                state.tx = None;
                state.chunks.clear();
            }
            Err("Embedded browser capture timed out".to_owned())
        }
    }
}

#[cfg(not(any(target_os = "ios", target_os = "android")))]
#[tauri::command]
pub async fn update_reader_webview_bounds(
    app: tauri::AppHandle,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
) -> Result<(), String> {
    use tauri::{LogicalPosition, LogicalSize, Manager};
    if let Some(existing) = app.get_webview(READER_EMBEDDED_WEBVIEW_LABEL) {
        let _ = existing.set_position(LogicalPosition::new(x, y));
        let _ = existing.set_size(LogicalSize::new(width.max(100.0), height.max(100.0)));
    }
    Ok(())
}

#[cfg(not(any(target_os = "ios", target_os = "android")))]
#[tauri::command]
pub async fn hide_reader_webview(app: tauri::AppHandle, destroy: bool) -> Result<(), String> {
    use tauri::Manager;
    let _guard = READER_WEBVIEW_LOCK.lock().await;
    if let Some(existing) = app.get_webview(READER_EMBEDDED_WEBVIEW_LABEL) {
        if destroy {
            let _ = existing.close();
        } else {
            let _ = existing.hide();
        }
    }
    Ok(())
}

#[cfg(target_os = "macos")]
#[tauri::command]
pub async fn reader_webview_nav_state(app: tauri::AppHandle) -> Result<ReaderWebViewNavState, String> {
    use std::sync::atomic::{AtomicBool, Ordering};
    use tauri::Manager;

    let Some(existing) = app.get_webview(READER_EMBEDDED_WEBVIEW_LABEL) else {
        return Err("Embedded browser is not open".to_owned());
    };
    let (sender, mut receiver) = tauri::async_runtime::channel(1);
    let slot_addr = Box::into_raw(Box::new(AppleCallbackSlot { sender: Some(sender) })) as usize;
    let ran = Arc::new(AtomicBool::new(false));
    let ran_inner = Arc::clone(&ran);
    let attached = existing.with_webview(move |platform| {
        ran_inner.store(true, Ordering::SeqCst);
        let slot = slot_addr as *mut AppleCallbackSlot;
        let view = platform.inner();
        if view.is_null() {
            apple_string_complete(slot.cast(), 1, c"Embedded browser is not open".as_ptr());
            return;
        }
        unsafe {
            plip_macos_webview_nav_state(view, slot.cast(), apple_string_complete);
        }
    });
    if attached.is_err() && !ran.load(Ordering::SeqCst) {
        apple_string_complete(slot_addr as *mut std::ffi::c_void, 1, c"Failed to read nav state".as_ptr());
    }
    attached.map_err(|err| err.to_string())?;
    match tokio::time::timeout(Duration::from_secs(3), receiver.recv()).await {
        Ok(Some(Ok(json))) => serde_json::from_str::<ReaderWebViewNavState>(&json)
            .map_err(|err| format!("Failed to decode nav state: {err}")),
        Ok(Some(Err(err))) => Err(err),
        _ => Err("Nav state timed out".to_owned()),
    }
}

#[cfg(all(not(target_os = "macos"), not(target_os = "ios"), not(target_os = "android")))]
#[tauri::command]
pub async fn reader_webview_nav_state(app: tauri::AppHandle) -> Result<ReaderWebViewNavState, String> {
    use tauri::Manager;
    let Some(existing) = app.get_webview(READER_EMBEDDED_WEBVIEW_LABEL) else {
        return Err("Embedded browser is not open".to_owned());
    };
    let url = existing.url().ok().map(|u| u.to_string()).unwrap_or_default();
    Ok(ReaderWebViewNavState {
        url,
        title: String::new(),
        loading: false,
        can_go_back: true,
        can_go_forward: true,
    })
}

#[cfg(target_os = "macos")]
#[tauri::command]
pub async fn reader_webview_go_back(app: tauri::AppHandle) -> Result<(), String> {
    use tauri::Manager;
    if let Some(existing) = app.get_webview(READER_EMBEDDED_WEBVIEW_LABEL) {
        existing
            .with_webview(|platform| {
                let view = platform.inner();
                if !view.is_null() {
                    unsafe { plip_macos_webview_go_back(view) };
                }
            })
            .map_err(|err| err.to_string())?;
    }
    Ok(())
}

#[cfg(all(not(target_os = "macos"), not(target_os = "ios"), not(target_os = "android")))]
#[tauri::command]
pub async fn reader_webview_go_back(app: tauri::AppHandle) -> Result<(), String> {
    use tauri::Manager;
    if let Some(existing) = app.get_webview(READER_EMBEDDED_WEBVIEW_LABEL) {
        let _ = existing.eval("history.back()");
    }
    Ok(())
}

#[cfg(target_os = "macos")]
#[tauri::command]
pub async fn reader_webview_go_forward(app: tauri::AppHandle) -> Result<(), String> {
    use tauri::Manager;
    if let Some(existing) = app.get_webview(READER_EMBEDDED_WEBVIEW_LABEL) {
        existing
            .with_webview(|platform| {
                let view = platform.inner();
                if !view.is_null() {
                    unsafe { plip_macos_webview_go_forward(view) };
                }
            })
            .map_err(|err| err.to_string())?;
    }
    Ok(())
}

#[cfg(all(not(target_os = "macos"), not(target_os = "ios"), not(target_os = "android")))]
#[tauri::command]
pub async fn reader_webview_go_forward(app: tauri::AppHandle) -> Result<(), String> {
    use tauri::Manager;
    if let Some(existing) = app.get_webview(READER_EMBEDDED_WEBVIEW_LABEL) {
        let _ = existing.eval("history.forward()");
    }
    Ok(())
}

#[cfg(target_os = "macos")]
#[tauri::command]
pub async fn reader_webview_set_desktop_ua(
    app: tauri::AppHandle,
    desktop_mode: bool,
) -> Result<(), String> {
    use tauri::Manager;
    let ua = if desktop_mode { DESKTOP_SAFARI_UA } else { MOBILE_SAFARI_UA };
    let c_ua = std::ffi::CString::new(ua).map_err(|_| "Invalid UA".to_owned())?;
    if let Some(existing) = app.get_webview(READER_EMBEDDED_WEBVIEW_LABEL) {
        existing
            .with_webview(move |platform| {
                let view = platform.inner();
                if !view.is_null() {
                    unsafe { plip_macos_webview_set_ua(view, c_ua.as_ptr(), 1) };
                }
            })
            .map_err(|err| err.to_string())?;
    }
    Ok(())
}

#[cfg(all(not(target_os = "macos"), not(target_os = "ios"), not(target_os = "android")))]
#[tauri::command]
pub async fn reader_webview_set_desktop_ua(
    app: tauri::AppHandle,
    _desktop_mode: bool,
) -> Result<(), String> {
    use tauri::Manager;
    if let Some(existing) = app.get_webview(READER_EMBEDDED_WEBVIEW_LABEL) {
        let _ = existing.eval("location.reload()");
    }
    Ok(())
}

#[cfg(target_os = "macos")]
#[tauri::command]
pub async fn reader_webview_set_picker(app: tauri::AppHandle, active: bool) -> Result<(), String> {
    use tauri::Manager;
    let Some(existing) = app.get_webview(READER_EMBEDDED_WEBVIEW_LABEL) else {
        return Err("Embedded browser is not open".to_owned());
    };
    let script = picker_eval_expr(active);
    let _ = eval_macos_webview(&existing, &script, 4).await?;
    Ok(())
}

#[cfg(all(not(target_os = "macos"), not(target_os = "ios"), not(target_os = "android")))]
#[tauri::command]
pub async fn reader_webview_set_picker(app: tauri::AppHandle, active: bool) -> Result<(), String> {
    use tauri::Manager;
    let Some(existing) = app.get_webview(READER_EMBEDDED_WEBVIEW_LABEL) else {
        return Err("Embedded browser is not open".to_owned());
    };
    let script = picker_eval_expr(active);
    existing
        .eval(&script)
        .map_err(|err| format!("Failed to toggle element picker: {err}"))
}

// ---------------------------------------------------------------------------
// iOS native WKWebView FFI bridge
// ---------------------------------------------------------------------------

#[cfg(target_os = "ios")]
extern "C" {
    fn plip_ios_show_reader_webview(
        webview: *mut std::ffi::c_void,
        url: *const std::ffi::c_char,
        x: f64,
        y: f64,
        width: f64,
        height: f64,
        reload: i32,
    );
    fn plip_ios_update_reader_webview_bounds(
        webview: *mut std::ffi::c_void,
        x: f64,
        y: f64,
        width: f64,
        height: f64,
    );
    fn plip_ios_hide_reader_webview(webview: *mut std::ffi::c_void, destroy: i32);
    fn plip_ios_eval_reader_webview(
        webview: *mut std::ffi::c_void,
        script: *const std::ffi::c_char,
        context: *mut std::ffi::c_void,
        callback: extern "C" fn(*mut std::ffi::c_void, i32, *const std::ffi::c_char),
    );
    fn plip_ios_reader_nav_state(
        webview: *mut std::ffi::c_void,
        context: *mut std::ffi::c_void,
        callback: extern "C" fn(*mut std::ffi::c_void, i32, *const std::ffi::c_char),
    );
    fn plip_ios_reader_go_back(webview: *mut std::ffi::c_void);
    fn plip_ios_reader_go_forward(webview: *mut std::ffi::c_void);
    fn plip_ios_reader_set_desktop_ua(webview: *mut std::ffi::c_void, desktop: i32);
    fn plip_ios_scrape_webpage(
        url: *const std::ffi::c_char,
        desktop_mode: i32,
        script: *const std::ffi::c_char,
        context: *mut std::ffi::c_void,
        callback: extern "C" fn(*mut std::ffi::c_void, i32, *const std::ffi::c_char),
    );
}

#[cfg(target_os = "ios")]
async fn eval_ios_reader_webview(window: &tauri::WebviewWindow, script: &str, timeout_secs: u64) -> Result<String, String> {
    use std::sync::atomic::{AtomicBool, Ordering};

    let c_script = std::ffi::CString::new(script).map_err(|_| "Invalid script".to_owned())?;
    let (sender, mut receiver) = tauri::async_runtime::channel(1);
    let slot_addr = Box::into_raw(Box::new(AppleCallbackSlot { sender: Some(sender) })) as usize;
    let ran = Arc::new(AtomicBool::new(false));
    let ran_inner = Arc::clone(&ran);

    let attached = window.with_webview(move |platform| {
        ran_inner.store(true, Ordering::SeqCst);
        let slot = slot_addr as *mut AppleCallbackSlot;
        let view = platform.inner();
        if view.is_null() {
            apple_string_complete(slot.cast(), 1, c"Embedded browser is not open".as_ptr());
            return;
        }
        unsafe {
            plip_ios_eval_reader_webview(view, c_script.as_ptr(), slot.cast(), apple_string_complete);
        }
    });
    if attached.is_err() && !ran.load(Ordering::SeqCst) {
        apple_string_complete(
            slot_addr as *mut std::ffi::c_void,
            1,
            c"Embedded browser eval failed".as_ptr(),
        );
    }
    attached.map_err(|err| err.to_string())?;
    match tokio::time::timeout(Duration::from_secs(timeout_secs), receiver.recv()).await {
        Ok(Some(Ok(payload))) => Ok(payload),
        Ok(Some(Err(err))) => Err(err),
        _ => Err("Embedded browser operation timed out".to_owned()),
    }
}

#[cfg(target_os = "ios")]
#[tauri::command]
pub async fn scrape_webpage_webview(
    _app: tauri::AppHandle,
    url: String,
    desktop_mode: Option<bool>,
) -> Result<ScrapedWebPage, String> {
    let validated = validate_public_http_url(&url)?;
    let c_url = std::ffi::CString::new(validated.as_str()).map_err(|_| "Invalid article URL".to_owned())?;
    let script = collector_eval_expr(false, None);
    let c_script = std::ffi::CString::new(script).map_err(|_| "Invalid script".to_owned())?;
    let (sender, mut receiver) = tauri::async_runtime::channel(1);
    let slot = Box::into_raw(Box::new(AppleCallbackSlot { sender: Some(sender) }));
    unsafe {
        plip_ios_scrape_webpage(
            c_url.as_ptr(),
            i32::from(desktop_mode.unwrap_or(false)),
            c_script.as_ptr(),
            slot.cast(),
            apple_string_complete,
        );
    }
    match tokio::time::timeout(Duration::from_secs(14), receiver.recv()).await {
        Ok(Some(Ok(payload))) => parse_scraped_payload(&payload),
        Ok(Some(Err(err))) => Err(err),
        _ => Err("WebView scraper timed out".to_owned()),
    }
}

#[cfg(target_os = "ios")]
#[tauri::command]
pub async fn capture_reader_webview_html(
    window: tauri::WebviewWindow,
    picked_selector: Option<String>,
) -> Result<ScrapedWebPage, String> {
    let script = collector_eval_expr(true, picked_selector.as_deref());
    let payload = eval_ios_reader_webview(&window, &script, 8).await?;
    parse_scraped_payload(&payload)
}

#[cfg(target_os = "ios")]
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn show_reader_webview(
    window: tauri::WebviewWindow,
    url: String,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    reload: bool,
    desktop_mode: Option<bool>,
) -> Result<(), String> {
    let validated = validate_public_http_url(&url)?;
    let c_url = std::ffi::CString::new(validated.as_str()).map_err(|_| "Invalid article URL".to_owned())?;
    let want_desktop = desktop_mode;
    window
        .with_webview(move |platform| {
            let view = platform.inner();
            if !view.is_null() {
                unsafe {
                    plip_ios_show_reader_webview(
                        view,
                        c_url.as_ptr(),
                        x,
                        y,
                        width,
                        height,
                        i32::from(reload),
                    );
                    if let Some(desktop) = want_desktop {
                        plip_ios_reader_set_desktop_ua(view, i32::from(desktop));
                    }
                }
            }
        })
        .map_err(|err| err.to_string())
}

#[cfg(target_os = "ios")]
#[tauri::command]
pub async fn update_reader_webview_bounds(
    window: tauri::WebviewWindow,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
) -> Result<(), String> {
    window
        .with_webview(move |platform| {
            let view = platform.inner();
            if !view.is_null() {
                unsafe {
                    plip_ios_update_reader_webview_bounds(view, x, y, width, height);
                }
            }
        })
        .map_err(|err| err.to_string())
}

#[cfg(target_os = "ios")]
#[tauri::command]
pub async fn hide_reader_webview(
    window: tauri::WebviewWindow,
    destroy: bool,
) -> Result<(), String> {
    window
        .with_webview(move |platform| {
            let view = platform.inner();
            if !view.is_null() {
                unsafe {
                    plip_ios_hide_reader_webview(view, i32::from(destroy));
                }
            }
        })
        .map_err(|err| err.to_string())
}

#[cfg(target_os = "ios")]
#[tauri::command]
pub async fn reader_webview_nav_state(
    window: tauri::WebviewWindow,
) -> Result<ReaderWebViewNavState, String> {
    use std::sync::atomic::{AtomicBool, Ordering};
    let (sender, mut receiver) = tauri::async_runtime::channel(1);
    let slot_addr = Box::into_raw(Box::new(AppleCallbackSlot { sender: Some(sender) })) as usize;
    let ran = Arc::new(AtomicBool::new(false));
    let ran_inner = Arc::clone(&ran);
    let attached = window.with_webview(move |platform| {
        ran_inner.store(true, Ordering::SeqCst);
        let slot = slot_addr as *mut AppleCallbackSlot;
        let view = platform.inner();
        if view.is_null() {
            apple_string_complete(slot.cast(), 1, c"Embedded browser is not open".as_ptr());
            return;
        }
        unsafe {
            plip_ios_reader_nav_state(view, slot.cast(), apple_string_complete);
        }
    });
    if attached.is_err() && !ran.load(Ordering::SeqCst) {
        apple_string_complete(slot_addr as *mut std::ffi::c_void, 1, c"Failed to read nav state".as_ptr());
    }
    attached.map_err(|err| err.to_string())?;
    match tokio::time::timeout(Duration::from_secs(3), receiver.recv()).await {
        Ok(Some(Ok(json))) => serde_json::from_str::<ReaderWebViewNavState>(&json)
            .map_err(|err| format!("Failed to decode nav state: {err}")),
        Ok(Some(Err(err))) => Err(err),
        _ => Err("Nav state timed out".to_owned()),
    }
}

#[cfg(target_os = "ios")]
#[tauri::command]
pub async fn reader_webview_go_back(window: tauri::WebviewWindow) -> Result<(), String> {
    window
        .with_webview(|platform| {
            let view = platform.inner();
            if !view.is_null() {
                unsafe { plip_ios_reader_go_back(view) };
            }
        })
        .map_err(|err| err.to_string())
}

#[cfg(target_os = "ios")]
#[tauri::command]
pub async fn reader_webview_go_forward(window: tauri::WebviewWindow) -> Result<(), String> {
    window
        .with_webview(|platform| {
            let view = platform.inner();
            if !view.is_null() {
                unsafe { plip_ios_reader_go_forward(view) };
            }
        })
        .map_err(|err| err.to_string())
}

#[cfg(target_os = "ios")]
#[tauri::command]
pub async fn reader_webview_set_desktop_ua(
    window: tauri::WebviewWindow,
    desktop_mode: bool,
) -> Result<(), String> {
    window
        .with_webview(move |platform| {
            let view = platform.inner();
            if !view.is_null() {
                unsafe { plip_ios_reader_set_desktop_ua(view, i32::from(desktop_mode)) };
            }
        })
        .map_err(|err| err.to_string())
}

#[cfg(target_os = "ios")]
#[tauri::command]
pub async fn reader_webview_set_picker(
    window: tauri::WebviewWindow,
    active: bool,
) -> Result<(), String> {
    let script = picker_eval_expr(active);
    let _ = eval_ios_reader_webview(&window, &script, 4).await?;
    Ok(())
}

// ---------------------------------------------------------------------------
// Android ReaderBrowserPlugin bridge
// ---------------------------------------------------------------------------

#[cfg(target_os = "android")]
#[derive(serde::Deserialize)]
struct AndroidPayloadResponse {
    payload: String,
}

#[cfg(target_os = "android")]
#[tauri::command]
pub async fn scrape_webpage_webview(
    app: tauri::AppHandle,
    url: String,
    desktop_mode: Option<bool>,
) -> Result<ScrapedWebPage, String> {
    use tauri::Manager;

    let validated = validate_public_http_url(&url)?;
    let script = collector_eval_expr(false, None);
    let plugin = app.state::<tauri_plugin_plip_reader_browser::ReaderBrowser<tauri::Wry>>();
    let resp = plugin
        .0
        .run_mobile_plugin_async::<AndroidPayloadResponse>(
            "scrape",
            serde_json::json!({
                "url": validated.as_str(),
                "script": script,
                "desktopMode": desktop_mode.unwrap_or(false),
            }),
        )
        .await
        .map_err(|err| format!("WebView scraper failed: {err}"))?;
    parse_scraped_payload(&resp.payload)
}

#[cfg(target_os = "android")]
#[tauri::command]
pub async fn capture_reader_webview_html(
    app: tauri::AppHandle,
    picked_selector: Option<String>,
) -> Result<ScrapedWebPage, String> {
    use tauri::Manager;

    let script = collector_eval_expr(true, picked_selector.as_deref());
    let plugin = app.state::<tauri_plugin_plip_reader_browser::ReaderBrowser<tauri::Wry>>();
    let resp = plugin
        .0
        .run_mobile_plugin_async::<AndroidPayloadResponse>(
            "capture",
            serde_json::json!({ "script": script }),
        )
        .await
        .map_err(|err| format!("Embedded browser capture failed: {err}"))?;
    parse_scraped_payload(&resp.payload)
}

#[cfg(target_os = "android")]
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn show_reader_webview(
    app: tauri::AppHandle,
    url: String,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    reload: bool,
    desktop_mode: Option<bool>,
) -> Result<(), String> {
    use tauri::Manager;

    let validated = validate_public_http_url(&url)?;
    let plugin = app.state::<tauri_plugin_plip_reader_browser::ReaderBrowser<tauri::Wry>>();
    plugin
        .0
        .run_mobile_plugin::<()>(
            "show",
            serde_json::json!({
                "url": validated.as_str(),
                "x": x,
                "y": y,
                "width": width,
                "height": height,
                "reload": reload,
                "desktopMode": desktop_mode.unwrap_or(false),
            }),
        )
        .map_err(|err| format!("Failed to show embedded browser: {err}"))
}

#[cfg(target_os = "android")]
#[tauri::command]
pub async fn update_reader_webview_bounds(
    app: tauri::AppHandle,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
) -> Result<(), String> {
    use tauri::Manager;

    let plugin = app.state::<tauri_plugin_plip_reader_browser::ReaderBrowser<tauri::Wry>>();
    plugin
        .0
        .run_mobile_plugin::<()>(
            "updateBounds",
            serde_json::json!({ "x": x, "y": y, "width": width, "height": height }),
        )
        .map_err(|err| format!("Failed to resize embedded browser: {err}"))
}

#[cfg(target_os = "android")]
#[tauri::command]
pub async fn hide_reader_webview(app: tauri::AppHandle, destroy: bool) -> Result<(), String> {
    use tauri::Manager;

    let plugin = app.state::<tauri_plugin_plip_reader_browser::ReaderBrowser<tauri::Wry>>();
    plugin
        .0
        .run_mobile_plugin::<()>("hide", serde_json::json!({ "destroy": destroy }))
        .map_err(|err| format!("Failed to hide embedded browser: {err}"))
}

#[cfg(target_os = "android")]
#[tauri::command]
pub async fn reader_webview_nav_state(app: tauri::AppHandle) -> Result<ReaderWebViewNavState, String> {
    use tauri::Manager;
    let plugin = app.state::<tauri_plugin_plip_reader_browser::ReaderBrowser<tauri::Wry>>();
    plugin
        .0
        .run_mobile_plugin::<ReaderWebViewNavState>("getNavState", serde_json::json!({}))
        .map_err(|err| format!("Failed to read nav state: {err}"))
}

#[cfg(target_os = "android")]
#[tauri::command]
pub async fn reader_webview_go_back(app: tauri::AppHandle) -> Result<(), String> {
    use tauri::Manager;
    let plugin = app.state::<tauri_plugin_plip_reader_browser::ReaderBrowser<tauri::Wry>>();
    plugin
        .0
        .run_mobile_plugin::<()>("goBackNav", serde_json::json!({}))
        .map_err(|err| format!("Failed to navigate back: {err}"))
}

#[cfg(target_os = "android")]
#[tauri::command]
pub async fn reader_webview_go_forward(app: tauri::AppHandle) -> Result<(), String> {
    use tauri::Manager;
    let plugin = app.state::<tauri_plugin_plip_reader_browser::ReaderBrowser<tauri::Wry>>();
    plugin
        .0
        .run_mobile_plugin::<()>("goForwardNav", serde_json::json!({}))
        .map_err(|err| format!("Failed to navigate forward: {err}"))
}

#[cfg(target_os = "android")]
#[tauri::command]
pub async fn reader_webview_set_desktop_ua(
    app: tauri::AppHandle,
    desktop_mode: bool,
) -> Result<(), String> {
    use tauri::Manager;
    let plugin = app.state::<tauri_plugin_plip_reader_browser::ReaderBrowser<tauri::Wry>>();
    plugin
        .0
        .run_mobile_plugin::<()>("setDesktopMode", serde_json::json!({ "desktopMode": desktop_mode }))
        .map_err(|err| format!("Failed to toggle desktop UA: {err}"))
}

#[cfg(target_os = "android")]
#[tauri::command]
pub async fn reader_webview_set_picker(app: tauri::AppHandle, active: bool) -> Result<(), String> {
    use tauri::Manager;
    let script = picker_eval_expr(active);
    let plugin = app.state::<tauri_plugin_plip_reader_browser::ReaderBrowser<tauri::Wry>>();
    plugin
        .0
        .run_mobile_plugin_async::<serde_json::Value>("evalScript", serde_json::json!({ "script": script }))
        .await
        .map(|_| ())
        .map_err(|err| format!("Failed to toggle element picker: {err}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ssrf_blocks_private_hosts_and_schemes() {
        assert!(validate_public_http_url("http://127.0.0.1/admin").is_err());
        assert!(validate_public_http_url("http://localhost:8080/a").is_err());
        assert!(validate_public_http_url("http://192.168.1.5/test").is_err());
        assert!(validate_public_http_url("http://10.0.0.1/").is_err());
        assert!(validate_public_http_url("http://169.254.169.254/latest").is_err());
        assert!(validate_public_http_url("http://100.64.0.1/").is_err());
        assert!(validate_public_http_url("http://[::1]/").is_err());
        assert!(validate_public_http_url("http://localhost./admin").is_err());
        assert!(validate_public_http_url("http://metadata.google.internal./").is_err());
        assert!(validate_public_http_url("http://[64:ff9b::127.0.0.1]/").is_err());
        assert!(validate_public_http_url("http://user:pass@example.com/").is_err());
        assert!(validate_public_http_url("file:///etc/passwd").is_err());
        assert!(validate_public_http_url("https://example.com/article").is_ok());
    }

    #[test]
    fn decodes_gb18030_and_meta_charset_html() {
        let html_utf8 = "<html><head><meta charset=\"gbk\"><title>中文测试</title></head><body>正文内容</body></html>";
        let (encoded, _, _) = encoding_rs::GB18030.encode(html_utf8);
        let (decoded, charset) = decode_text_bytes(&encoded, Some("text/html"));
        assert!(decoded.contains("中文测试"));
        assert!(decoded.contains("正文内容"));
        assert_eq!(charset.to_ascii_lowercase(), "gbk");
    }

    #[test]
    fn cookie_scoping_never_leaks_across_origins() {
        let cookies = vec![
            ScopedCookie {
                domain: ".example.com".to_owned(),
                include_subdomains: true,
                path: "/".to_owned(),
                secure: true,
                name: "SID".to_owned(),
                value: "secret".to_owned(),
            },
            ScopedCookie {
                domain: "evil.com".to_owned(),
                include_subdomains: false,
                path: "/".to_owned(),
                secure: false,
                name: "OTHER".to_owned(),
                value: "nope".to_owned(),
            },
        ];
        let good = Url::parse("https://cdn.example.com/img.png").unwrap();
        let insecure = Url::parse("http://cdn.example.com/img.png").unwrap();
        let other = Url::parse("https://otherexample.com/img.png").unwrap();
        assert_eq!(build_cookie_header_for_url(&cookies, &good).as_deref(), Some("SID=secret"));
        assert_eq!(build_cookie_header_for_url(&cookies, &insecure), None);
        assert_eq!(build_cookie_header_for_url(&cookies, &other), None);
    }
}
