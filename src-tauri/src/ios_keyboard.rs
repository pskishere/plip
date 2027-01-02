#[cfg(target_os = "ios")]
pub fn observe(webview: &tauri::WebviewWindow) {
    use block2::RcBlock;
    use objc2::{class, msg_send, rc::Weak, runtime::AnyObject};
    use objc2_core_foundation::CGRect;
    use std::{ffi::CString, ptr};

    #[link(name = "UIKit", kind = "framework")]
    extern "C" {
        static UIKeyboardWillShowNotification: *const AnyObject;
        static UIKeyboardDidShowNotification: *const AnyObject;
        static UIKeyboardWillHideNotification: *const AnyObject;
        static UIKeyboardDidHideNotification: *const AnyObject;
        static UIKeyboardWillChangeFrameNotification: *const AnyObject;
        static UIKeyboardDidChangeFrameNotification: *const AnyObject;
        static UIKeyboardFrameEndUserInfoKey: *const AnyObject;
        static UIKeyboardAnimationDurationUserInfoKey: *const AnyObject;
        static UIKeyboardAnimationCurveUserInfoKey: *const AnyObject;
    }

    let _ = webview.with_webview(|platform_webview| {
        let view = platform_webview.inner() as *mut AnyObject;
        let Some(view) = (unsafe { view.as_ref() }) else {
            return;
        };
        unsafe {
            // The WebView has a screen-sized shell. Scrolling belongs to its inner panels.
            let scroll_view: *mut AnyObject = msg_send![view, scrollView];
            if !scroll_view.is_null() {
                let (): () = msg_send![scroll_view, setBounces: false];
            }
        }

        let weak_view = Weak::new(view);
        let callback = RcBlock::new(move |notification: *mut AnyObject| unsafe {
            let Some(view) = weak_view.load() else {
                return;
            };
            if notification.is_null() {
                return;
            }
            let info: *mut AnyObject = msg_send![notification, userInfo];
            if info.is_null() {
                return;
            }
            let value: *mut AnyObject =
                msg_send![info, objectForKey: UIKeyboardFrameEndUserInfoKey];
            let window: *mut AnyObject = msg_send![&*view, window];
            if value.is_null() || window.is_null() {
                return;
            }

            let screen: *mut AnyObject = msg_send![window, screen];
            if screen.is_null() {
                return;
            }
            let coordinate_space: *mut AnyObject = msg_send![screen, coordinateSpace];
            if coordinate_space.is_null() {
                return;
            }
            let end_frame: CGRect = msg_send![value, CGRectValue];
            let frame: CGRect =
                msg_send![&*view, convertRect: end_frame, fromCoordinateSpace: coordinate_space];
            let bounds: CGRect = msg_send![&*view, bounds];
            let bottom = bounds.origin.y + bounds.size.height;
            let overlaps_bottom = frame.origin.y + frame.size.height >= bottom - 1.0
                && frame.size.width >= bounds.size.width / 2.0;
            let overlap = if overlaps_bottom {
                (bottom - frame.origin.y).clamp(0.0, bounds.size.height)
            } else {
                0.0
            };
            let name: *mut AnyObject = msg_send![notification, name];
            let is_opening_or_moving: bool =
                !name.is_null() && msg_send![name, isEqual: UIKeyboardWillChangeFrameNotification];
            let is_showing: bool =
                !name.is_null() && msg_send![name, isEqual: UIKeyboardWillShowNotification];
            let is_hiding: bool =
                !name.is_null() && msg_send![name, isEqual: UIKeyboardWillHideNotification];
            let duration = if is_opening_or_moving || is_showing || is_hiding {
                let duration_value: *mut AnyObject =
                    msg_send![info, objectForKey: UIKeyboardAnimationDurationUserInfoKey];
                if duration_value.is_null() {
                    0.0
                } else {
                    let seconds: f64 = msg_send![duration_value, doubleValue];
                    (seconds * 1000.0).clamp(0.0, 1000.0)
                }
            } else {
                0.0
            };
            let curve_value: *mut AnyObject =
                msg_send![info, objectForKey: UIKeyboardAnimationCurveUserInfoKey];
            let curve: isize = if curve_value.is_null() {
                0
            } else {
                msg_send![curve_value, integerValue]
            };
            let Ok(script) = CString::new(format!(
                "window.dispatchEvent(new CustomEvent('plip:ios-keyboard', {{detail: {{overlap: {overlap}, duration: {duration}, curve: {curve}}}}}))"
            )) else {
                return;
            };
            let script: *mut AnyObject =
                msg_send![class!(NSString), stringWithUTF8String: script.as_ptr()];
            if script.is_null() {
                return;
            }
            let (): () = msg_send![
                &*view,
                evaluateJavaScript: script,
                completionHandler: ptr::null::<AnyObject>()
            ];
        });

        unsafe {
            let center: *mut AnyObject = msg_send![class!(NSNotificationCenter), defaultCenter];
            let queue: *mut AnyObject = msg_send![class!(NSOperationQueue), mainQueue];
            // The main webview is created once per app. The center owns the block,
            // which holds the view weakly.
            for name in [
                UIKeyboardWillShowNotification,
                UIKeyboardDidShowNotification,
                UIKeyboardWillHideNotification,
                UIKeyboardDidHideNotification,
                UIKeyboardWillChangeFrameNotification,
                UIKeyboardDidChangeFrameNotification,
            ] {
                let _: *mut AnyObject = msg_send![
                    center,
                    addObserverForName: name,
                    object: ptr::null::<AnyObject>(),
                    queue: queue,
                    usingBlock: &*callback
                ];
            }
        }
    });
}

#[cfg(not(target_os = "ios"))]
pub fn observe(_webview: &tauri::WebviewWindow) {}
