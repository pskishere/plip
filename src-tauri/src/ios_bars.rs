#[cfg(target_os = "ios")]
mod ios_edge_effects {
    use objc2::runtime::{AnyObject, Bool};
    use objc2::{msg_send, sel};

    pub unsafe fn hide_edge_effects_on_view(view: &AnyObject) {
        let hide = |effect: *mut AnyObject| {
            if effect.is_null() {
                return;
            }
            let eff_ref: &AnyObject = &*effect;
            let responds_get: Bool = msg_send![eff_ref, respondsToSelector: sel!(isHidden)];
            if responds_get.as_bool() {
                let already_hidden: Bool = msg_send![eff_ref, isHidden];
                if already_hidden.as_bool() {
                    return;
                }
            }
            let responds_set: Bool = msg_send![eff_ref, respondsToSelector: sel!(setHidden:)];
            if responds_set.as_bool() {
                let () = msg_send![eff_ref, setHidden: Bool::YES];
            }
        };

        let responds_top: Bool = msg_send![view, respondsToSelector: sel!(topEdgeEffect)];
        if !responds_top.as_bool() {
            return;
        }
        let top: *mut AnyObject = msg_send![view, topEdgeEffect];
        hide(top);

        let responds_bottom: Bool = msg_send![view, respondsToSelector: sel!(bottomEdgeEffect)];
        if responds_bottom.as_bool() {
            let bottom: *mut AnyObject = msg_send![view, bottomEdgeEffect];
            hide(bottom);
        }
        let responds_left: Bool = msg_send![view, respondsToSelector: sel!(leftEdgeEffect)];
        if responds_left.as_bool() {
            let left: *mut AnyObject = msg_send![view, leftEdgeEffect];
            hide(left);
        }
        let responds_right: Bool = msg_send![view, respondsToSelector: sel!(rightEdgeEffect)];
        if responds_right.as_bool() {
            let right: *mut AnyObject = msg_send![view, rightEdgeEffect];
            hide(right);
        }
    }

    pub unsafe fn hide_scroll_edge_effects_tree(view: &AnyObject, depth: usize) {
        if depth > 64 {
            return;
        }
        hide_edge_effects_on_view(view);
        let subviews: *mut AnyObject = msg_send![view, subviews];
        if subviews.is_null() {
            return;
        }
        let subviews_ref: &AnyObject = &*subviews;
        let count: usize = msg_send![subviews_ref, count];
        for idx in 0..count {
            let child: *mut AnyObject = msg_send![subviews_ref, objectAtIndex: idx];
            if !child.is_null() {
                hide_scroll_edge_effects_tree(&*child, depth + 1);
            }
        }
    }
}

#[cfg(target_os = "ios")]
pub fn refresh_ios_scroll_edge_effects(webview: &tauri::WebviewWindow) {
    let _ = webview.with_webview(|platform_webview| {
        use objc2::runtime::AnyObject;
        use objc2::msg_send;

        unsafe {
            let wv = platform_webview.inner() as *mut AnyObject;
            if wv.is_null() {
                return;
            }
            let wv_ref: &AnyObject = &*wv;
            let scroll_view: *mut AnyObject = msg_send![wv_ref, scrollView];
            if !scroll_view.is_null() {
                ios_edge_effects::hide_scroll_edge_effects_tree(&*scroll_view, 0);
            }
            ios_edge_effects::hide_scroll_edge_effects_tree(wv_ref, 0);
        }
    });
}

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
            let responds_link_preview: Bool =
                msg_send![wv_ref, respondsToSelector: sel!(setAllowsLinkPreview:)];
            if responds_link_preview.as_bool() {
                let () = msg_send![wv_ref, setAllowsLinkPreview: Bool::NO];
            }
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
                ios_edge_effects::hide_scroll_edge_effects_tree(sv_ref, 0);
            }
            ios_edge_effects::hide_scroll_edge_effects_tree(wv_ref, 0);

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

#[cfg(target_os = "macos")]
pub fn apply_ios_system_bars(webview: &tauri::WebviewWindow, r: u8, g: u8, b: u8, _is_dark: bool) {
    let _ = webview.set_background_color(Some(tauri::window::Color(r, g, b, 255)));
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
                class!(NSColor),
                colorWithSRGBRed: (r as f64) / 255.0,
                green: (g as f64) / 255.0,
                blue: (b as f64) / 255.0,
                alpha: 1.0f64
            ];
            if color.is_null() {
                return;
            }
            let responds_under_page: Bool =
                msg_send![wv_ref, respondsToSelector: sel!(setUnderPageBackgroundColor:)];
            if responds_under_page.as_bool() {
                let () = msg_send![wv_ref, setUnderPageBackgroundColor: color];
            }
            let ns_window: *mut AnyObject = msg_send![wv_ref, window];
            if !ns_window.is_null() {
                let win_ref: &AnyObject = &*ns_window;
                let () = msg_send![win_ref, setBackgroundColor: color];
            }
        }
    });
}

#[cfg(target_os = "windows")]
pub fn apply_ios_system_bars(
    webview: &tauri::WebviewWindow,
    r: u8,
    g: u8,
    b: u8,
    _is_dark: bool,
) {
    let _ = webview.set_background_color(Some(tauri::window::Color(r, g, b, 255)));
}

#[cfg(not(any(target_os = "ios", target_os = "macos", target_os = "windows")))]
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
