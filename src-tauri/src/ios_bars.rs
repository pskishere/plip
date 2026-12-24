#[cfg(target_os = "ios")]
mod ios_edge_effects {
    use objc2::ffi::{class_getInstanceMethod, method_getImplementation, method_setImplementation};
    use objc2::runtime::{AnyClass, AnyObject, Bool, Imp, Sel};
    use objc2::{class, msg_send, sel};
    use std::sync::atomic::{AtomicPtr, Ordering};
    use std::sync::Once;

    static INSTALL_HOOKS: Once = Once::new();
    static ORIG_DID_MOVE_TO_WINDOW: AtomicPtr<std::ffi::c_void> =
        AtomicPtr::new(std::ptr::null_mut());
    static ORIG_LAYOUT_SUBVIEWS: AtomicPtr<std::ffi::c_void> =
        AtomicPtr::new(std::ptr::null_mut());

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

    unsafe extern "C-unwind" fn plip_scroll_view_did_move_to_window(
        this: *mut AnyObject,
        cmd: Sel,
    ) {
        let orig_ptr = ORIG_DID_MOVE_TO_WINDOW.load(Ordering::Acquire);
        if !orig_ptr.is_null() {
            let orig: unsafe extern "C-unwind" fn(*mut AnyObject, Sel) =
                std::mem::transmute(orig_ptr);
            orig(this, cmd);
        }
        if !this.is_null() {
            hide_edge_effects_on_view(&*this);
        }
    }

    unsafe extern "C-unwind" fn plip_scroll_view_layout_subviews(
        this: *mut AnyObject,
        cmd: Sel,
    ) {
        let orig_ptr = ORIG_LAYOUT_SUBVIEWS.load(Ordering::Acquire);
        if !orig_ptr.is_null() {
            let orig: unsafe extern "C-unwind" fn(*mut AnyObject, Sel) =
                std::mem::transmute(orig_ptr);
            orig(this, cmd);
        }
        if !this.is_null() {
            hide_edge_effects_on_view(&*this);
        }
    }

    /// Install once on iOS 26+ so both `WKScrollView` and dynamically-created `WKChildScrollView`
    /// subviews (for CSS `overflow-y: auto` reading containers) never paint top/bottom edge blur halos.
    pub unsafe fn ensure_scroll_edge_effects_disabled() {
        INSTALL_HOOKS.call_once(|| {
            let cls = class!(UIScrollView);
            let supported: Bool =
                msg_send![cls, instancesRespondToSelector: sel!(topEdgeEffect)];
            if !supported.as_bool() {
                return;
            }
            let raw_cls: *const AnyClass = cls;

            let move_method = class_getInstanceMethod(raw_cls, sel!(didMoveToWindow));
            if !move_method.is_null() {
                if let Some(orig) = method_getImplementation(move_method) {
                    ORIG_DID_MOVE_TO_WINDOW
                        .store(orig as *const () as *mut std::ffi::c_void, Ordering::Release);
                    let replacement: Imp = std::mem::transmute::<
                        unsafe extern "C-unwind" fn(*mut AnyObject, Sel),
                        Imp,
                    >(plip_scroll_view_did_move_to_window);
                    let _ = method_setImplementation(move_method, replacement);
                }
            }

            let layout_method = class_getInstanceMethod(raw_cls, sel!(layoutSubviews));
            if !layout_method.is_null() {
                if let Some(orig) = method_getImplementation(layout_method) {
                    ORIG_LAYOUT_SUBVIEWS
                        .store(orig as *const () as *mut std::ffi::c_void, Ordering::Release);
                    let replacement: Imp = std::mem::transmute::<
                        unsafe extern "C-unwind" fn(*mut AnyObject, Sel),
                        Imp,
                    >(plip_scroll_view_layout_subviews);
                    let _ = method_setImplementation(layout_method, replacement);
                }
            }
        });
    }
}

#[cfg(target_os = "ios")]
pub fn apply_ios_system_bars(webview: &tauri::WebviewWindow, r: u8, g: u8, b: u8, is_dark: bool) {
    let _ = webview.with_webview(move |platform_webview| {
        use objc2::runtime::{AnyObject, Bool};
        use objc2::{class, msg_send, sel};

        unsafe {
            ios_edge_effects::ensure_scroll_edge_effects_disabled();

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
