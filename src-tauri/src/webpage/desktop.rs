use super::*;
use std::sync::Arc;
use std::time::Duration;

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
    fn plip_macos_webview_install_media_observer(
        webview: *mut std::ffi::c_void,
        on_play: extern "C" fn(),
    );
    fn plip_macos_webview_pause_media(webview: *mut std::ffi::c_void);
    fn plip_macos_webview_go_back(webview: *mut std::ffi::c_void);
    fn plip_macos_webview_go_forward(webview: *mut std::ffi::c_void);
    fn plip_macos_webview_set_ua(
        webview: *mut std::ffi::c_void,
        ua: *const std::ffi::c_char,
        reload: i32,
    );
    fn plip_macos_sync_reader_bar(
        webview: *mut std::ffi::c_void,
        json: *const std::ffi::c_char,
        on_action: extern "C" fn(*const std::ffi::c_char),
    );
    fn plip_macos_layout_reader_bar(webview: *mut std::ffi::c_void);
    fn plip_macos_hide_reader_bar(webview: *mut std::ffi::c_void, destroy: i32);
}


#[cfg(target_os = "macos")]
extern "C" fn reader_webview_media_play_callback() {
    use tauri::Emitter;
    if let Some(app) = READER_BAR_APP.get() {
        let _ = app.emit("reader-webview-media-play", ());
    }
}


#[cfg(target_os = "macos")]
static MACOS_LAST_BAR_JSON: std::sync::OnceLock<std::sync::Mutex<Option<String>>> =
    std::sync::OnceLock::new();

#[cfg(target_os = "macos")]
fn macos_last_bar_json() -> &'static std::sync::Mutex<Option<String>> {
    MACOS_LAST_BAR_JSON.get_or_init(|| std::sync::Mutex::new(None))
}

#[cfg(target_os = "macos")]
fn replay_macos_reader_bar(webview: &tauri::Webview) {
    let cached = macos_last_bar_json()
        .lock()
        .ok()
        .and_then(|guard| guard.clone());
    if let Some(json) = cached {
        if let Ok(c_json) = std::ffi::CString::new(json) {
            let _ = webview.with_webview(move |platform| {
                let view = platform.inner();
                if !view.is_null() {
                    unsafe {
                        plip_macos_sync_reader_bar(
                            view,
                            c_json.as_ptr(),
                            reader_bar_action_callback,
                        );
                    }
                }
            });
            return;
        }
    }
    let _ = webview.with_webview(|platform| {
        let view = platform.inner();
        if !view.is_null() {
            unsafe { plip_macos_layout_reader_bar(view) };
        }
    });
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
    if ((textLen >= 300 && !busy && quiet >= 2) || ((didLoad || document.readyState === 'complete') && !busy && ((textLen >= 120 && quiet >= 2) || quiet >= 12))) {{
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
            media_playing: false,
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
        #[cfg(target_os = "macos")]
        {
            let _ = READER_BAR_APP.set(app.clone());
            let _ = existing.with_webview(|platform| {
                let view = platform.inner();
                if !view.is_null() {
                    unsafe {
                        plip_macos_webview_install_media_observer(
                            view,
                            reader_webview_media_play_callback,
                        );
                    }
                }
            });
            replay_macos_reader_bar(&existing);
        }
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

    let child = window
        .add_child(
            builder,
            LogicalPosition::new(x, y),
            LogicalSize::new(w, h),
        )
        .map_err(|err| format!("Failed to embed browser webview: {err}"))?;

    #[cfg(target_os = "macos")]
    {
        let _ = READER_BAR_APP.set(app.clone());
        let _ = child.with_webview(|platform| {
            let view = platform.inner();
            if !view.is_null() {
                unsafe {
                    plip_macos_webview_install_media_observer(
                        view,
                        reader_webview_media_play_callback,
                    );
                }
            }
        });
        replay_macos_reader_bar(&child);
    }
    #[cfg(not(target_os = "macos"))]
    let _ = child;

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
        #[cfg(target_os = "macos")]
        {
            let _ = existing.with_webview(|platform| {
                let view = platform.inner();
                if !view.is_null() {
                    unsafe { plip_macos_layout_reader_bar(view) };
                }
            });
        }
    }
    Ok(())
}

#[cfg(not(any(target_os = "ios", target_os = "android")))]
#[tauri::command]
pub async fn hide_reader_webview(app: tauri::AppHandle, destroy: bool) -> Result<(), String> {
    use tauri::Manager;
    let _guard = READER_WEBVIEW_LOCK.lock().await;
    #[cfg(target_os = "macos")]
    if destroy {
        if let Ok(mut guard) = macos_last_bar_json().lock() {
            *guard = None;
        }
    }
    if let Some(existing) = app.get_webview(READER_EMBEDDED_WEBVIEW_LABEL) {
        #[cfg(target_os = "macos")]
        {
            let destroy_flag = i32::from(destroy);
            let _ = existing.with_webview(move |platform| {
                let view = platform.inner();
                if !view.is_null() {
                    unsafe {
                        plip_macos_webview_pause_media(view);
                        plip_macos_hide_reader_bar(view, destroy_flag);
                    }
                }
            });
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = existing.eval(PAUSE_READER_WEBVIEW_MEDIA_JS);
        }
        if destroy {
            let _ = existing.close();
        } else {
            let _ = existing.hide();
        }
    }
    Ok(())
}

#[cfg(not(any(target_os = "ios", target_os = "android")))]
#[tauri::command]
pub async fn pause_reader_webview_media(app: tauri::AppHandle) -> Result<(), String> {
    use tauri::Manager;
    if let Some(existing) = app.get_webview(READER_EMBEDDED_WEBVIEW_LABEL) {
        #[cfg(target_os = "macos")]
        {
            let _ = existing.with_webview(|platform| {
                let view = platform.inner();
                if !view.is_null() {
                    unsafe { plip_macos_webview_pause_media(view) };
                }
            });
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = existing.eval(PAUSE_READER_WEBVIEW_MEDIA_JS);
        }
    }
    Ok(())
}

#[cfg(target_os = "macos")]
#[tauri::command]
pub async fn sync_reader_webview_bar(
    app: tauri::AppHandle,
    state: ReaderWebBarState,
) -> Result<(), String> {
    use tauri::Manager;
    let _ = READER_BAR_APP.set(app.clone());
    let json = serde_json::to_string(&state)
        .map_err(|err| format!("Failed to serialize reader bar state: {err}"))?;
    if let Ok(mut guard) = macos_last_bar_json().lock() {
        *guard = Some(json.clone());
    }
    let c_json = std::ffi::CString::new(json).map_err(|_| "Invalid reader bar state".to_owned())?;
    if let Some(existing) = app.get_webview(READER_EMBEDDED_WEBVIEW_LABEL) {
        existing
            .with_webview(move |platform| {
                let view = platform.inner();
                if !view.is_null() {
                    unsafe {
                        plip_macos_sync_reader_bar(
                            view,
                            c_json.as_ptr(),
                            reader_bar_action_callback,
                        );
                    }
                }
            })
            .map_err(|err| err.to_string())?;
    }
    Ok(())
}

#[cfg(all(not(target_os = "macos"), not(target_os = "ios"), not(target_os = "android")))]
#[tauri::command]
pub async fn sync_reader_webview_bar(
    _app: tauri::AppHandle,
    _state: ReaderWebBarState,
) -> Result<(), String> {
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
        media_playing: false,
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

