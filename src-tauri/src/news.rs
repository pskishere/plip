use std::sync::OnceLock;
use std::time::Duration;

fn news_feed_client() -> Result<&'static reqwest::Client, String> {
    static CLIENT: OnceLock<Result<reqwest::Client, String>> = OnceLock::new();
    CLIENT
        .get_or_init(|| {
            reqwest::Client::builder()
                .timeout(Duration::from_secs(15))
                .user_agent("Plip/1.0")
                .build()
                .map_err(|err| format!("Failed to create HTTP client: {err}"))
        })
        .as_ref()
        .map_err(Clone::clone)
}

fn news_article_client() -> Result<&'static reqwest::Client, String> {
    static CLIENT: OnceLock<Result<reqwest::Client, String>> = OnceLock::new();
    CLIENT
        .get_or_init(|| {
            reqwest::Client::builder()
                .timeout(Duration::from_secs(7))
                .redirect(reqwest::redirect::Policy::limited(6))
                .user_agent("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")
                .build()
                .map_err(|err| format!("Failed to create HTTP client: {err}"))
        })
        .as_ref()
        .map_err(Clone::clone)
}

fn is_allowed_news_url(url: &str) -> bool {
    url.starts_with("https://newsapi.org/v2/")
}

#[tauri::command]
pub async fn fetch_news_feed(url: String, api_key: String) -> Result<String, String> {
    let trimmed = url.trim();
    if !is_allowed_news_url(trimmed) {
        return Err("Unsupported news URL".to_owned());
    }
    let key = api_key.trim();
    if key.is_empty() {
        return Err("Missing NewsAPI key".to_owned());
    }

    let client = news_feed_client()?;

    let response = client
        .get(trimmed)
        .header("X-Api-Key", key)
        .send()
        .await
        .map_err(|err| format!("News request failed: {err}"))?;

    let status = response.status();
    let body = response
        .text()
        .await
        .map_err(|err| format!("Failed to read news response: {err}"))?;

    if !status.is_success() {
        if let Ok(json) = serde_json::from_str::<serde_json::Value>(&body) {
            if let Some(msg) = json.get("message").and_then(|v| v.as_str()) {
                return Err(msg.to_owned());
            }
        }
        return Err(format!("HTTP {}", status.as_u16()));
    }

    Ok(body)
}

fn is_allowed_article_url(url: &str) -> bool {
    let lower = url.to_ascii_lowercase();
    lower.starts_with("https://") || lower.starts_with("http://")
}

#[tauri::command]
pub async fn fetch_news_article(url: String) -> Result<String, String> {
    let trimmed = url.trim();
    if !is_allowed_article_url(trimmed) {
        return Err("Unsupported article URL".to_owned());
    }

    let client = news_article_client()?;

    let mut response = client
        .get(trimmed)
        .header("Accept", "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8")
        .header("Accept-Language", "en-US,en;q=0.9,zh-CN;q=0.8,zh;q=0.7")
        .send()
        .await
        .map_err(|err| format!("Article request failed: {err}"))?;

    let status = response.status();
    if !status.is_success() {
        return Err(format!("HTTP {}", status.as_u16()));
    }

    const MAX_BYTES: usize = 2 * 1024 * 1024;
    let initial = response
        .content_length()
        .map(|len| (len as usize).min(MAX_BYTES))
        .unwrap_or(0);
    let mut bytes = Vec::with_capacity(initial);
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|err| format!("Failed to read article response: {err}"))?
    {
        let remaining = MAX_BYTES.saturating_sub(bytes.len());
        if remaining == 0 {
            break;
        }
        bytes.extend_from_slice(&chunk[..chunk.len().min(remaining)]);
        if bytes.len() >= MAX_BYTES {
            break;
        }
    }

    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

#[derive(serde::Serialize, serde::Deserialize, Debug, Clone)]
pub struct ScrapedWebPage {
    pub url: String,
    pub title: String,
    pub html: String,
}

#[cfg(not(any(target_os = "ios", target_os = "android")))]
const WEBVIEW_CAPTURE_SCRIPT: &str = r#"
(() => {
  if (window !== window.top) return;
  let sent = false;
  const CHUNK_SIZE = 48000;
  const MAX_HTML = 1500000;

  function hydrateLazyImages() {
    try {
      document.querySelectorAll('img').forEach((img) => {
        const lazy = img.getAttribute('data-src') || img.getAttribute('data-lazy-src') || img.getAttribute('data-original');
        if (lazy && (!img.getAttribute('src') || img.getAttribute('src').startsWith('data:'))) {
          img.setAttribute('src', lazy);
        }
      });
    } catch (_) {}
  }

  function emitSnapshot() {
    if (sent) return;
    sent = true;
    try {
      hydrateLazyImages();
      const rawHtml = (document.documentElement ? document.documentElement.outerHTML : '').slice(0, MAX_HTML);
      const payload = JSON.stringify({
        url: location.href,
        title: document.title || '',
        html: rawHtml,
      });
      const total = Math.max(1, Math.ceil(payload.length / CHUNK_SIZE));
      let idx = 0;
      const sendNext = () => {
        if (idx >= total) return;
        const slice = payload.slice(idx * CHUNK_SIZE, (idx + 1) * CHUNK_SIZE);
        document.title = '__PLIP_CAP__:' + idx + '/' + total + ':' + slice;
        idx += 1;
        if (idx < total) setTimeout(sendNext, 12);
      };
      sendNext();
    } catch (err) {
      document.title = '__PLIP_CAP_ERR__:' + String(err && err.message ? err.message : err);
    }
  }

  function scheduleAfterLoad() {
    setTimeout(emitSnapshot, 900);
  }

  if (document.readyState === 'complete') {
    scheduleAfterLoad();
  } else {
    window.addEventListener('load', scheduleAfterLoad, { once: true });
    setTimeout(emitSnapshot, 4500);
  }
})();
"#;

#[cfg(not(any(target_os = "ios", target_os = "android")))]
#[tauri::command]
pub async fn scrape_webpage_webview(
    app: tauri::AppHandle,
    url: String,
) -> Result<ScrapedWebPage, String> {
    use std::sync::{Arc, Mutex};
    use tauri::Manager;

    let trimmed = url.trim();
    if !is_allowed_article_url(trimmed) {
        return Err("Unsupported article URL".to_owned());
    }
    let parsed_url = tauri::Url::parse(trimmed)
        .map_err(|err| format!("Invalid article URL: {err}"))?;

    let label = format!("plip-scrape-{}", uuid::Uuid::new_v4().simple());
    let (tx, rx) = tokio::sync::oneshot::channel::<Result<ScrapedWebPage, String>>();
    let tx_slot = Arc::new(Mutex::new(Some(tx)));
    let chunks_buf: Arc<Mutex<Vec<Option<String>>>> = Arc::new(Mutex::new(Vec::new()));

    let tx_cb = Arc::clone(&tx_slot);
    let chunks_cb = Arc::clone(&chunks_buf);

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
    .user_agent("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15")
    .initialization_script(WEBVIEW_CAPTURE_SCRIPT)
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
        if total == 0 || total > 128 || idx >= total {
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
            let parsed = serde_json::from_str::<ScrapedWebPage>(&joined)
                .map_err(|err| format!("Failed to decode scraped page: {err}"));
            if let Some(sender) = tx_cb.lock().ok().and_then(|mut g| g.take()) {
                let _ = sender.send(parsed);
            }
        }
    })
    .build()
    .map_err(|err| format!("Failed to create scraper webview: {err}"))?;

    let result = match tokio::time::timeout(Duration::from_secs(9), rx).await {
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

#[cfg(target_os = "ios")]
fn parse_scraped_payload(payload: &str) -> Result<ScrapedWebPage, String> {
    if payload.len() > 4_000_000 {
        return Err("Embedded browser capture failed".to_owned());
    }
    let page = serde_json::from_str::<ScrapedWebPage>(payload)
        .map_err(|err| format!("Failed to decode scraped page: {err}"))?;
    if page.html.trim().is_empty() {
        return Err("Embedded browser captured an empty page".to_owned());
    }
    Ok(page)
}

#[cfg(target_os = "android")]
#[tauri::command]
pub async fn scrape_webpage_webview(
    app: tauri::AppHandle,
    url: String,
) -> Result<ScrapedWebPage, String> {
    use tauri::Manager;

    let trimmed = url.trim();
    if !is_allowed_article_url(trimmed) {
        return Err("Unsupported article URL".to_owned());
    }
    let plugin = app.state::<tauri_plugin_plip_reader_browser::ReaderBrowser<tauri::Wry>>();
    plugin
        .0
        .run_mobile_plugin_async::<ScrapedWebPage>("scrape", serde_json::json!({ "url": trimmed }))
        .await
        .map_err(|err| format!("WebView scraper failed: {err}"))
}

#[cfg(target_os = "ios")]
#[tauri::command]
pub async fn scrape_webpage_webview(
    _app: tauri::AppHandle,
    url: String,
) -> Result<ScrapedWebPage, String> {
    let trimmed = url.trim();
    if !is_allowed_article_url(trimmed) {
        return Err("Unsupported article URL".to_owned());
    }
    let c_url = std::ffi::CString::new(trimmed).map_err(|_| "Invalid article URL".to_owned())?;
    await_ios_page(14, |context, callback| unsafe {
        plip_ios_scrape_webpage(c_url.as_ptr(), context, callback);
    })
    .await
}

const READER_EMBEDDED_WEBVIEW_LABEL: &str = "plip-reader-browser";

#[cfg(not(any(target_os = "ios", target_os = "android")))]
static READER_WEBVIEW_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[cfg(not(any(target_os = "ios", target_os = "android")))]
struct LiveCaptureState {
    tx: Option<tokio::sync::oneshot::Sender<Result<ScrapedWebPage, String>>>,
    chunks: Vec<Option<String>>,
}

#[cfg(not(any(target_os = "ios", target_os = "android")))]
static LIVE_CAPTURE_STATE: std::sync::OnceLock<std::sync::Arc<std::sync::Mutex<LiveCaptureState>>> =
    std::sync::OnceLock::new();

#[cfg(not(any(target_os = "ios", target_os = "android")))]
fn live_capture_state() -> &'static std::sync::Arc<std::sync::Mutex<LiveCaptureState>> {
    LIVE_CAPTURE_STATE.get_or_init(|| {
        std::sync::Arc::new(std::sync::Mutex::new(LiveCaptureState {
            tx: None,
            chunks: Vec::new(),
        }))
    })
}

#[cfg(not(any(target_os = "ios", target_os = "android")))]
const LIVE_CAPTURE_EVAL_SCRIPT: &str = r#"
(() => {
  const CHUNK_SIZE = 48000;
  const MAX_HTML = 1500000;
  const origTitle = document.title || '';
  try {
    document.querySelectorAll('img').forEach((img) => {
      const lazy = img.getAttribute('data-src') || img.getAttribute('data-lazy-src') || img.getAttribute('data-original');
      if (lazy && (!img.getAttribute('src') || img.getAttribute('src').startsWith('data:'))) {
        img.setAttribute('src', lazy);
      }
    });
    const rawHtml = (document.documentElement ? document.documentElement.outerHTML : '').slice(0, MAX_HTML);
    const payload = JSON.stringify({
      url: location.href,
      title: origTitle,
      html: rawHtml,
    });
    const total = Math.max(1, Math.ceil(payload.length / CHUNK_SIZE));
    let idx = 0;
    const sendNext = () => {
      if (idx >= total) {
        setTimeout(() => { document.title = origTitle; }, 20);
        return;
      }
      const slice = payload.slice(idx * CHUNK_SIZE, (idx + 1) * CHUNK_SIZE);
      document.title = '__PLIP_LIVE_CAP__:' + idx + '/' + total + ':' + slice;
      idx += 1;
      setTimeout(sendNext, 10);
    };
    sendNext();
  } catch (err) {
    document.title = '__PLIP_LIVE_ERR__:' + String(err && err.message ? err.message : err);
    setTimeout(() => { document.title = origTitle; }, 20);
  }
})();
"#;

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
) -> Result<(), String> {
    use tauri::{LogicalPosition, LogicalSize, Manager};

    let _guard = READER_WEBVIEW_LOCK.lock().await;

    let trimmed = url.trim();
    if !is_allowed_article_url(trimmed) {
        return Err("Unsupported article URL".to_owned());
    }
    let parsed_url = tauri::Url::parse(trimmed)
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

    let capture_cb = std::sync::Arc::clone(live_capture_state());
    let builder = tauri::webview::WebviewBuilder::new(
        READER_EMBEDDED_WEBVIEW_LABEL,
        tauri::WebviewUrl::External(parsed_url),
    )
    .user_agent("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15")
    .on_document_title_changed(move |_webview, title| {
        if let Some(err_msg) = title.strip_prefix("__PLIP_LIVE_ERR__:") {
            if let Ok(mut state) = capture_cb.lock() {
                if let Some(tx) = state.tx.take() {
                    let _ = tx.send(Err(err_msg.to_owned()));
                }
                state.chunks.clear();
            }
            return;
        }
        let Some(rest) = title.strip_prefix("__PLIP_LIVE_CAP__:") else {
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
        if total == 0 || total > 128 || idx >= total {
            return;
        }
        let Ok(mut state) = capture_cb.lock() else {
            return;
        };
        if state.tx.is_none() {
            return;
        }
        if state.chunks.len() != total {
            state.chunks = vec![None; total];
        }
        state.chunks[idx] = Some(chunk.to_owned());
        if state.chunks.iter().all(|slot| slot.is_some()) {
            let joined: String = state.chunks.iter().filter_map(|s| s.as_deref()).collect();
            state.chunks.clear();
            let parsed = serde_json::from_str::<ScrapedWebPage>(&joined)
                .map_err(|err| format!("Failed to decode live webview page: {err}"));
            if let Some(tx) = state.tx.take() {
                let _ = tx.send(parsed);
            }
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

#[cfg(not(any(target_os = "ios", target_os = "android")))]
#[tauri::command]
pub async fn capture_reader_webview_html(app: tauri::AppHandle) -> Result<ScrapedWebPage, String> {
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

    existing
        .eval(LIVE_CAPTURE_EVAL_SCRIPT)
        .map_err(|err| format!("Failed to capture embedded browser DOM: {err}"))?;

    match tokio::time::timeout(Duration::from_secs(5), rx).await {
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

#[cfg(target_os = "android")]
#[tauri::command]
pub async fn capture_reader_webview_html(app: tauri::AppHandle) -> Result<ScrapedWebPage, String> {
    use tauri::Manager;

    let plugin = app.state::<tauri_plugin_plip_reader_browser::ReaderBrowser<tauri::Wry>>();
    plugin
        .0
        .run_mobile_plugin_async::<ScrapedWebPage>("capture", serde_json::json!({}))
        .await
        .map_err(|err| format!("Embedded browser capture failed: {err}"))
}

#[cfg(target_os = "ios")]
#[tauri::command]
pub async fn capture_reader_webview_html(
    window: tauri::WebviewWindow,
) -> Result<ScrapedWebPage, String> {
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;

    let (sender, mut receiver) = tauri::async_runtime::channel(1);
    // A raw pointer is not Send, and with_webview moves its closure to the main thread.
    let slot_addr = Box::into_raw(Box::new(IosCaptureSlot { sender: Some(sender) })) as usize;
    let slot_in_view = slot_addr;
    let ran = Arc::new(AtomicBool::new(false));
    let ran_in_view = Arc::clone(&ran);
    let attached = window.with_webview(move |platform| {
        ran_in_view.store(true, Ordering::SeqCst);
        let slot = slot_in_view as *mut IosCaptureSlot;
        let view = platform.inner();
        if view.is_null() {
            ios_page_complete(slot.cast(), 1, c"Embedded browser is not open".as_ptr());
            return;
        }
        unsafe {
            plip_ios_capture_reader_webview(view, slot.cast(), ios_page_complete);
        }
    });
    if attached.is_err() && !ran.load(Ordering::SeqCst) {
        ios_page_complete(
            slot_addr as *mut std::ffi::c_void,
            1,
            c"Embedded browser capture failed".as_ptr(),
        );
    }
    attached.map_err(|err| err.to_string())?;
    match tokio::time::timeout(Duration::from_secs(8), receiver.recv()).await {
        Ok(Some(Ok(payload))) => parse_scraped_payload(&payload),
        Ok(Some(Err(err))) => Err(err),
        _ => Err("Embedded browser capture timed out".to_owned()),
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
pub async fn hide_reader_webview(app: tauri::AppHandle, _destroy: bool) -> Result<(), String> {
    use tauri::Manager;
    let _guard = READER_WEBVIEW_LOCK.lock().await;
    if let Some(existing) = app.get_webview(READER_EMBEDDED_WEBVIEW_LABEL) {
        let _ = existing.hide();
    }
    Ok(())
}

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
    fn plip_ios_capture_reader_webview(
        webview: *mut std::ffi::c_void,
        context: *mut std::ffi::c_void,
        callback: extern "C" fn(*mut std::ffi::c_void, i32, *const std::ffi::c_char),
    );
    fn plip_ios_scrape_webpage(
        url: *const std::ffi::c_char,
        context: *mut std::ffi::c_void,
        callback: extern "C" fn(*mut std::ffi::c_void, i32, *const std::ffi::c_char),
    );
}

#[cfg(target_os = "ios")]
struct IosCaptureSlot {
    sender: Option<tauri::async_runtime::Sender<Result<String, String>>>,
}

#[cfg(target_os = "ios")]
extern "C" fn ios_page_complete(
    context: *mut std::ffi::c_void,
    status: i32,
    message: *const std::ffi::c_char,
) {
    if context.is_null() {
        return;
    }
    let mut slot = unsafe { Box::from_raw(context.cast::<IosCaptureSlot>()) };
    let value = if message.is_null() {
        String::new()
    } else {
        unsafe { std::ffi::CStr::from_ptr(message).to_string_lossy().into_owned() }
    };
    if let Some(sender) = slot.sender.take() {
        let _ = sender.try_send(if status == 0 { Ok(value) } else { Err(value) });
    }
}

#[cfg(target_os = "ios")]
async fn await_ios_page(
    seconds: u64,
    start: impl FnOnce(
        *mut std::ffi::c_void,
        extern "C" fn(*mut std::ffi::c_void, i32, *const std::ffi::c_char),
    ),
) -> Result<ScrapedWebPage, String> {
    let (sender, mut receiver) = tauri::async_runtime::channel(1);
    let slot = Box::into_raw(Box::new(IosCaptureSlot { sender: Some(sender) }));
    start(slot.cast(), ios_page_complete);
    match tokio::time::timeout(Duration::from_secs(seconds), receiver.recv()).await {
        Ok(Some(Ok(payload))) => parse_scraped_payload(&payload),
        Ok(Some(Err(err))) => Err(err),
        _ => Err("WebView scraper timed out".to_owned()),
    }
}

#[cfg(target_os = "ios")]
#[tauri::command]
pub async fn show_reader_webview(
    window: tauri::WebviewWindow,
    url: String,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    reload: bool,
) -> Result<(), String> {
    let trimmed = url.trim().to_owned();
    if !is_allowed_article_url(&trimmed) {
        return Err("Unsupported article URL".to_owned());
    }
    let c_url = std::ffi::CString::new(trimmed).map_err(|_| "Invalid article URL".to_owned())?;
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

#[cfg(target_os = "android")]
#[tauri::command]
pub async fn show_reader_webview(
    app: tauri::AppHandle,
    url: String,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    reload: bool,
) -> Result<(), String> {
    use tauri::Manager;

    let trimmed = url.trim();
    if !is_allowed_article_url(trimmed) {
        return Err("Unsupported article URL".to_owned());
    }
    let plugin = app.state::<tauri_plugin_plip_reader_browser::ReaderBrowser<tauri::Wry>>();
    plugin
        .0
        .run_mobile_plugin::<()>(
            "show",
            serde_json::json!({
                "url": trimmed,
                "x": x,
                "y": y,
                "width": width,
                "height": height,
                "reload": reload,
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
