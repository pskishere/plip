use super::*;
use base64::{engine::general_purpose::STANDARD, Engine};
use reqwest::header::{ACCEPT, ACCEPT_LANGUAGE, CONTENT_DISPOSITION, CONTENT_TYPE, COOKIE, LOCATION, REFERER, USER_AGENT};
use reqwest::Url;
use std::collections::HashSet;
use std::sync::Arc;
use tokio::sync::Semaphore;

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

pub(super) fn decode_text_bytes(bytes: &[u8], content_type: Option<&str>) -> (String, String) {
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
    reject_on_overflow: bool,
) -> Result<Vec<u8>, String> {
    const MAX_INITIAL_CAPACITY: usize = 256 * 1024;
    if reject_on_overflow {
        if let Some(len) = response.content_length() {
            if len > max_bytes as u64 {
                return Err("Response exceeds maximum allowed size".to_owned());
            }
        }
    }
    let initial = response
        .content_length()
        .map(|len| (len as usize).min(max_bytes).min(MAX_INITIAL_CAPACITY))
        .unwrap_or(0);
    let mut bytes = Vec::with_capacity(initial);
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|err| format!("Failed to read webpage response: {err}"))?
    {
        if bytes.len().saturating_add(chunk.len()) > max_bytes {
            if reject_on_overflow {
                return Err("Response exceeds maximum allowed size".to_owned());
            }
            let remaining = max_bytes.saturating_sub(bytes.len());
            bytes.extend_from_slice(&chunk[..chunk.len().min(remaining)]);
            break;
        }
        bytes.extend_from_slice(&chunk);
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
        let bytes = read_capped_bytes(response, MAX_BINARY_DOC_BYTES, true).await?;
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

    let bytes = read_capped_bytes(response, MAX_HTML_BYTES, false).await?;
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


#[cfg(any(not(any(target_os = "ios", target_os = "android")), test))]
#[derive(Clone, Debug)]
pub(super) struct ScopedCookie {
    pub(super) domain: String,
    pub(super) include_subdomains: bool,
    pub(super) path: String,
    pub(super) secure: bool,
    pub(super) name: String,
    pub(super) value: String,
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
    if cookie.path.is_empty() || cookie.path == "/" {
        return true;
    }
    path == cookie.path
        || (path.starts_with(&cookie.path)
            && (cookie.path.ends_with('/') || path.as_bytes().get(cookie.path.len()) == Some(&b'/')))
}

#[cfg(any(not(any(target_os = "ios", target_os = "android")), test))]
pub(super) fn build_cookie_header_for_url(cookies: &[ScopedCookie], url: &Url) -> Option<String> {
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
            let bytes = read_capped_bytes(response, MAX_IMAGE_BYTES, true).await.ok()?;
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
