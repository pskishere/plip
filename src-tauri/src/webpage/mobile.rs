use super::*;
#[cfg(target_os = "ios")]
use std::sync::Arc;
#[cfg(target_os = "ios")]
use std::time::Duration;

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
    fn plip_ios_pause_reader_webview_media(webview: *mut std::ffi::c_void);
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
    fn plip_ios_sync_reader_bar(
        webview: *mut std::ffi::c_void,
        json: *const std::ffi::c_char,
        on_action: extern "C" fn(*const std::ffi::c_char),
    );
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
pub async fn pause_reader_webview_media(window: tauri::WebviewWindow) -> Result<(), String> {
    window
        .with_webview(move |platform| {
            let view = platform.inner();
            if !view.is_null() {
                unsafe {
                    plip_ios_pause_reader_webview_media(view);
                }
            }
        })
        .map_err(|err| err.to_string())
}

#[cfg(target_os = "ios")]
#[tauri::command]
pub async fn sync_reader_webview_bar(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    state: ReaderWebBarState,
) -> Result<(), String> {
    let _ = READER_BAR_APP.set(app.clone());
    let json = serde_json::to_string(&state)
        .map_err(|err| format!("Failed to serialize reader bar state: {err}"))?;
    let c_json = std::ffi::CString::new(json).map_err(|_| "Invalid reader bar state".to_owned())?;
    window
        .with_webview(move |platform| {
            let view = platform.inner();
            if !view.is_null() {
                unsafe {
                    plip_ios_sync_reader_bar(
                        view,
                        c_json.as_ptr(),
                        reader_bar_action_callback,
                    );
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
pub async fn pause_reader_webview_media(app: tauri::AppHandle) -> Result<(), String> {
    use tauri::Manager;

    let plugin = app.state::<tauri_plugin_plip_reader_browser::ReaderBrowser<tauri::Wry>>();
    let _ = plugin
        .0
        .run_mobile_plugin_async::<serde_json::Value>(
            "evalScript",
            serde_json::json!({ "script": PAUSE_READER_WEBVIEW_MEDIA_JS }),
        )
        .await;
    Ok(())
}

#[cfg(target_os = "android")]
#[tauri::command]
pub async fn sync_reader_webview_bar(
    app: tauri::AppHandle,
    state: ReaderWebBarState,
) -> Result<(), String> {
    use tauri::Manager;

    let plugin = app.state::<tauri_plugin_plip_reader_browser::ReaderBrowser<tauri::Wry>>();
    plugin
        .0
        .run_mobile_plugin::<()>("syncBar", serde_json::json!(state))
        .map_err(|err| format!("Failed to sync embedded browser bar: {err}"))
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

