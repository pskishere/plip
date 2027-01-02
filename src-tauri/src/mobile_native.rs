use tauri::{AppHandle, WebviewWindow};

#[cfg(target_os = "ios")]
mod ios {
    use base64::{engine::general_purpose::STANDARD, Engine};
    use std::ffi::{c_char, c_void, CString};
    use std::fs;
    use std::path::PathBuf;
    use tauri::{AppHandle, Manager, WebviewWindow};

    extern "C" {
        fn plip_ios_mobile_native_install(webview: *mut c_void);
        fn plip_ios_mobile_app_ready(webview: *mut c_void);
        fn plip_ios_trigger_haptic(kind: *const c_char);
        fn plip_ios_set_brightness(webview: *mut c_void, value: f64);
        fn plip_ios_set_keep_screen_on(enabled: i32);
        fn plip_ios_set_status_bar_hidden(webview: *mut c_void, hidden: i32);
        fn plip_ios_set_volume_page_turn(webview: *mut c_void, enabled: i32);
        fn plip_ios_native_share(
            webview: *mut c_void,
            title: *const c_char,
            text: *const c_char,
            file_path: *const c_char,
        ) -> i32;
    }

    pub fn install(window: &WebviewWindow) {
        let _ = window.with_webview(|platform| {
            let view = platform.inner();
            if !view.is_null() {
                unsafe { plip_ios_mobile_native_install(view) };
            }
        });
    }

    pub fn app_ready(window: &WebviewWindow) {
        let _ = window.with_webview(|platform| {
            let view = platform.inner();
            if !view.is_null() {
                unsafe { plip_ios_mobile_app_ready(view) };
            }
        });
    }

    pub fn trigger_haptic(window: &WebviewWindow, kind: &str) {
        let Ok(c_kind) = CString::new(kind) else {
            return;
        };
        let _ = window.with_webview(move |_| {
            unsafe { plip_ios_trigger_haptic(c_kind.as_ptr()) };
        });
    }

    pub fn set_brightness(window: &WebviewWindow, value: Option<f64>) {
        let raw = value.unwrap_or(-1.0);
        let _ = window.with_webview(move |platform| {
            let view = platform.inner();
            if !view.is_null() {
                unsafe { plip_ios_set_brightness(view, raw) };
            }
        });
    }

    pub fn set_keep_screen_on(window: &WebviewWindow, enabled: bool) {
        let flag = i32::from(enabled);
        let _ = window.with_webview(move |_| {
            unsafe { plip_ios_set_keep_screen_on(flag) };
        });
    }

    pub fn set_status_bar_hidden(window: &WebviewWindow, hidden: bool) {
        let flag = i32::from(hidden);
        let _ = window.with_webview(move |platform| {
            let view = platform.inner();
            if !view.is_null() {
                unsafe { plip_ios_set_status_bar_hidden(view, flag) };
            }
        });
    }

    pub fn set_volume_page_turn(window: &WebviewWindow, enabled: bool) {
        let flag = i32::from(enabled);
        let _ = window.with_webview(move |platform| {
            let view = platform.inner();
            if !view.is_null() {
                unsafe { plip_ios_set_volume_page_turn(view, flag) };
            }
        });
    }

    fn sanitize_share_name(raw: Option<&str>, fallback: &str) -> String {
        let cleaned: String = raw
            .unwrap_or(fallback)
            .chars()
            .map(|c| {
                if c.is_control() || matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|') {
                    '_'
                } else {
                    c
                }
            })
            .collect();
        let trimmed = cleaned.trim().trim_matches('.');
        if trimmed.is_empty() {
            fallback.to_string()
        } else {
            trimmed.to_string()
        }
    }

    fn stage_share_file(
        app: &AppHandle,
        data_url: Option<&str>,
        text: Option<&str>,
        file_name: Option<&str>,
    ) -> Result<Option<PathBuf>, String> {
        let share_dir = app
            .path()
            .app_cache_dir()
            .map_err(|e| e.to_string())?
            .join("ShareTmp");
        fs::create_dir_all(&share_dir).map_err(|e| e.to_string())?;
        if let Some(data_url) = data_url.filter(|s| !s.is_empty()) {
            let payload = data_url
                .split_once(',')
                .map(|(_, right)| right)
                .unwrap_or(data_url)
                .trim();
            let bytes = STANDARD.decode(payload).map_err(|e| e.to_string())?;
            let name = sanitize_share_name(file_name, "plip-share.png");
            let path = share_dir.join(name);
            fs::write(&path, bytes).map_err(|e| e.to_string())?;
            return Ok(Some(path));
        }
        if let (Some(content), Some(name)) = (
            text.filter(|s| !s.is_empty()),
            file_name.filter(|s| !s.is_empty()),
        ) {
            let safe_name = sanitize_share_name(Some(name), "plip-notes.md");
            let path = share_dir.join(safe_name);
            fs::write(&path, content.as_bytes()).map_err(|e| e.to_string())?;
            return Ok(Some(path));
        }
        Ok(None)
    }

    pub fn native_share(
        app: &AppHandle,
        window: &WebviewWindow,
        title: Option<String>,
        text: Option<String>,
        data_url: Option<String>,
        file_name: Option<String>,
    ) -> Result<bool, String> {
        let staged = stage_share_file(
            app,
            data_url.as_deref(),
            text.as_deref(),
            file_name.as_deref(),
        )?;
        let c_title = title.and_then(|s| CString::new(s).ok());
        let c_text = text.and_then(|s| CString::new(s).ok());
        let c_path = staged
            .as_ref()
            .and_then(|p| p.to_str())
            .and_then(|s| CString::new(s).ok());

        let (tx, rx) = std::sync::mpsc::sync_channel(1);
        window
            .with_webview(move |platform| {
                let view = platform.inner();
                let ok = if view.is_null() {
                    false
                } else {
                    unsafe {
                        plip_ios_native_share(
                            view,
                            c_title.as_ref().map_or(std::ptr::null(), |v| v.as_ptr()),
                            c_text.as_ref().map_or(std::ptr::null(), |v| v.as_ptr()),
                            c_path.as_ref().map_or(std::ptr::null(), |v| v.as_ptr()),
                        ) != 0
                    }
                };
                let _ = tx.send(ok);
            })
            .map_err(|e| e.to_string())?;
        Ok(rx.recv().unwrap_or(false))
    }
}

pub fn install(window: &WebviewWindow) {
    #[cfg(target_os = "ios")]
    ios::install(window);
    #[cfg(not(target_os = "ios"))]
    let _ = window;
}

#[tauri::command]
pub fn trigger_mobile_haptic(window: WebviewWindow, kind: String) {
    #[cfg(target_os = "ios")]
    ios::trigger_haptic(&window, &kind);
    #[cfg(not(target_os = "ios"))]
    let _ = (window, kind);
}

#[tauri::command]
pub fn mobile_app_ready(window: WebviewWindow) {
    #[cfg(target_os = "ios")]
    {
        ios::app_ready(&window);
        crate::ios_bars::refresh_ios_scroll_edge_effects(&window);
    }
    #[cfg(not(target_os = "ios"))]
    let _ = window;
}

#[tauri::command]
pub fn set_mobile_brightness(window: WebviewWindow, value: Option<f64>) {
    #[cfg(target_os = "ios")]
    ios::set_brightness(&window, value);
    #[cfg(not(target_os = "ios"))]
    let _ = (window, value);
}

#[tauri::command]
pub fn set_mobile_keep_screen_on(window: WebviewWindow, enabled: bool) {
    #[cfg(target_os = "ios")]
    ios::set_keep_screen_on(&window, enabled);
    #[cfg(not(target_os = "ios"))]
    let _ = (window, enabled);
}

#[tauri::command]
pub fn set_mobile_status_bar_hidden(window: WebviewWindow, hidden: bool) {
    #[cfg(target_os = "ios")]
    ios::set_status_bar_hidden(&window, hidden);
    #[cfg(not(target_os = "ios"))]
    let _ = (window, hidden);
}

#[tauri::command]
pub fn set_mobile_volume_page_turn(window: WebviewWindow, enabled: bool) {
    #[cfg(target_os = "ios")]
    ios::set_volume_page_turn(&window, enabled);
    #[cfg(not(target_os = "ios"))]
    let _ = (window, enabled);
}

#[tauri::command]
pub async fn mobile_native_share(
    app: AppHandle,
    window: WebviewWindow,
    title: Option<String>,
    text: Option<String>,
    data_url: Option<String>,
    file_name: Option<String>,
) -> Result<bool, String> {
    #[cfg(target_os = "ios")]
    {
        ios::native_share(&app, &window, title, text, data_url, file_name)
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = (app, window, title, text, data_url, file_name);
        Ok(false)
    }
}
