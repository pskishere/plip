#[cfg(target_os = "ios")]
pub fn apply_ios_system_bars(webview: &tauri::WebviewWindow, r: u8, g: u8, b: u8, is_dark: bool) {
    let _ = webview.with_webview(move |platform_webview| {
        use objc2::runtime::{AnyObject, Bool};
        use objc2::{class, msg_send, sel};

        unsafe {
            let wv = platform_webview.inner() as *mut AnyObject;
            if wv.is_null() {
                return;
            }
            let wv_ref: &AnyObject = &*wv;

            let color: *mut AnyObject = msg_send![
                class!(UIColor),
                colorWithRed: (r as f64) / 255.0,
                green: (g as f64) / 255.0,
                blue: (b as f64) / 255.0,
                alpha: 1.0f64
            ];
            if color.is_null() {
                return;
            }

            // 1. Keep WKWebView and its scrollView seamless & full-bleed behind Dynamic Island and Home Indicator
            let () = msg_send![wv_ref, setBackgroundColor: color];
            let responds_under_page: Bool =
                msg_send![wv_ref, respondsToSelector: sel!(setUnderPageBackgroundColor:)];
            if responds_under_page.as_bool() {
                let () = msg_send![wv_ref, setUnderPageBackgroundColor: color];
            }

            let scroll_view: *mut AnyObject = msg_send![wv_ref, scrollView];
            if !scroll_view.is_null() {
                let sv_ref: &AnyObject = &*scroll_view;
                let () = msg_send![sv_ref, setBackgroundColor: color];
                // UIScrollViewContentInsetAdjustmentNever (2): CSS env(safe-area-inset-*) controls all insets cleanly.
                let () = msg_send![sv_ref, setContentInsetAdjustmentBehavior: 2isize];
            }

            // 2. Sync parent UIView & UIWindow background + UIUserInterfaceStyle (Dark=2, Light=1)
            //    This natively switches iOS status bar text/clock/icons, home indicator contrast, and keyboard style.
            let style: isize = if is_dark { 2 } else { 1 };
            let superview: *mut AnyObject = msg_send![wv_ref, superview];
            if !superview.is_null() {
                let sv: &AnyObject = &*superview;
                let () = msg_send![sv, setBackgroundColor: color];
                let () = msg_send![sv, setOverrideUserInterfaceStyle: style];
            }

            let ui_window: *mut AnyObject = msg_send![wv_ref, window];
            if !ui_window.is_null() {
                let win: &AnyObject = &*ui_window;
                let () = msg_send![win, setBackgroundColor: color];
                let () = msg_send![win, setOverrideUserInterfaceStyle: style];
            }
        }
    });
}

#[cfg(not(target_os = "ios"))]
pub fn apply_ios_system_bars(
    _webview: &tauri::WebviewWindow,
    _r: u8,
    _g: u8,
    _b: u8,
    _is_dark: bool,
) {
}

#[tauri::command]
pub fn sync_ios_system_bars(
    window: tauri::WebviewWindow,
    r: u8,
    g: u8,
    b: u8,
    is_dark: bool,
) {
    apply_ios_system_bars(&window, r, g, b, is_dark);
}
