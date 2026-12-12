use std::ffi::{c_char, c_void, CString};
use tauri::async_runtime::{channel, Sender};
use tauri::WebviewWindow;

extern "C" {
    fn plip_observe_private_shelf(webview: *mut c_void);
    fn plip_authenticate_private_shelf(
        webview: *mut c_void,
        reason: *const c_char,
        context: *mut c_void,
        callback: extern "C" fn(*mut c_void, i32),
    );
    fn plip_lock_private_shelf(webview: *mut c_void);
}

pub fn observe(window: &WebviewWindow) {
    let _ = window.with_webview(|platform| {
        let view = platform.inner();
        if !view.is_null() {
            unsafe { plip_observe_private_shelf(view) };
        }
    });
}

extern "C" fn complete(context: *mut c_void, status: i32) {
    let sender = unsafe { Box::from_raw(context.cast::<Sender<i32>>()) };
    let _ = sender.try_send(status);
}

#[tauri::command]
pub async fn ios_unlock_private_shelf(
    window: WebviewWindow,
    reason: String,
) -> Result<&'static str, String> {
    let reason = CString::new(reason).map_err(|error| error.to_string())?;
    let (sender, mut receiver) = channel(1);
    window
        .with_webview(move |platform| {
            let view = platform.inner();
            if view.is_null() {
                let _ = sender.try_send(3);
                return;
            }
            // Swift copies the reason synchronously and owns exactly one reply.
            unsafe {
                plip_authenticate_private_shelf(
                    view,
                    reason.as_ptr(),
                    Box::into_raw(Box::new(sender)).cast(),
                    complete,
                )
            };
        })
        .map_err(|error| error.to_string())?;
    Ok(match receiver.recv().await {
        Some(0) => "unlocked",
        Some(1) => "cancelled",
        Some(2) => "unavailable",
        _ => "failed",
    })
}

#[tauri::command]
pub fn ios_lock_private_shelf(window: WebviewWindow) {
    let _ = window.with_webview(|platform| {
        let view = platform.inner();
        if !view.is_null() {
            unsafe { plip_lock_private_shelf(view) };
        }
    });
}
