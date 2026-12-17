use std::time::Duration;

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

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(15))
        .user_agent("Plip/1.0")
        .build()
        .map_err(|err| format!("Failed to create HTTP client: {err}"))?;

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

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(7))
        .redirect(reqwest::redirect::Policy::limited(6))
        .user_agent("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")
        .build()
        .map_err(|err| format!("Failed to create HTTP client: {err}"))?;

    let response = client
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

    let bytes = response
        .bytes()
        .await
        .map_err(|err| format!("Failed to read article response: {err}"))?;

    const MAX_BYTES: usize = 2 * 1024 * 1024;
    let slice = if bytes.len() > MAX_BYTES {
        &bytes[..MAX_BYTES]
    } else {
        &bytes[..]
    };

    Ok(String::from_utf8_lossy(slice).into_owned())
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

#[cfg(any(target_os = "ios", target_os = "android"))]
#[tauri::command]
pub async fn scrape_webpage_webview(
    _app: tauri::AppHandle,
    _url: String,
) -> Result<ScrapedWebPage, String> {
    Err("WebView scraper is only supported on desktop".to_owned())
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

#[cfg(any(target_os = "ios", target_os = "android"))]
#[tauri::command]
pub async fn capture_reader_webview_html(_app: tauri::AppHandle) -> Result<ScrapedWebPage, String> {
    Err("Live embedded browser capture is only supported on desktop".to_owned())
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
            let _ = existing.hide();
        } else {
            let _ = existing.hide();
        }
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
    _app: tauri::AppHandle,
    _url: String,
    _x: f64,
    _y: f64,
    _width: f64,
    _height: f64,
    _reload: bool,
) -> Result<(), String> {
    Err("Embedded reader browser is not yet supported on Android".to_owned())
}

#[cfg(target_os = "android")]
#[tauri::command]
pub async fn update_reader_webview_bounds(
    _app: tauri::AppHandle,
    _x: f64,
    _y: f64,
    _width: f64,
    _height: f64,
) -> Result<(), String> {
    Ok(())
}

#[cfg(target_os = "android")]
#[tauri::command]
pub async fn hide_reader_webview(_app: tauri::AppHandle, _destroy: bool) -> Result<(), String> {
    Ok(())
}
