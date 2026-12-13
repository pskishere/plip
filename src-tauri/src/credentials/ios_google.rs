use serde::Deserialize;
use std::ffi::{c_char, c_void, CStr, CString};
use tauri::async_runtime::{channel, Sender};

extern "C" {
    fn plip_ios_google_gemini_authorize(
        context: *mut c_void,
        callback: extern "C" fn(*mut c_void, i32, *const c_char),
    );
    fn plip_ios_google_drive_authorize(
        context: *mut c_void,
        callback: extern "C" fn(*mut c_void, i32, *const c_char),
    );
    fn plip_ios_google_gemini_cancel();
    fn plip_ios_google_gemini_refresh(
        refresh: *const c_char,
        context: *mut c_void,
        callback: extern "C" fn(*mut c_void, i32, *const c_char),
    );
}

extern "C" fn complete(context: *mut c_void, status: i32, message: *const c_char) {
    let sender = unsafe { Box::from_raw(context.cast::<Sender<Result<String, String>>>()) };
    let value = unsafe { CStr::from_ptr(message) }
        .to_string_lossy()
        .into_owned();
    let _ = sender.try_send(if status == 0 { Ok(value) } else { Err(value) });
}

#[derive(Deserialize)]
pub(crate) struct GeminiToken {
    pub access_token: String,
    pub refresh_token: Option<String>,
    pub expires_in: Option<u64>,
    pub scope: Option<String>,
}

pub(crate) fn cancel_gemini() {
    unsafe { plip_ios_google_gemini_cancel() }
}

pub(crate) async fn gemini_token(refresh: Option<&str>) -> Result<GeminiToken, &'static str> {
    let (sender, mut receiver) = channel::<Result<String, String>>(1);
    if let Some(refresh) = refresh {
        let refresh = CString::new(refresh).map_err(|_| "geminiReconnect")?;
        unsafe {
            plip_ios_google_gemini_refresh(
                refresh.as_ptr(),
                Box::into_raw(Box::new(sender)).cast(),
                complete,
            )
        }
    } else {
        unsafe {
            plip_ios_google_gemini_authorize(Box::into_raw(Box::new(sender)).cast(), complete)
        }
    }
    let result =
        receiver
            .recv()
            .await
            .ok_or("geminiUnavailable")?
            .map_err(|reason| match reason.as_str() {
                "cancelled" => "geminiCancelled",
                "geminiReconnect" => "geminiReconnect",
                _ => "geminiUnavailable",
            })?;
    serde_json::from_str(&result).map_err(|_| "geminiUnavailable")
}

/// Authorize or refresh a Google Drive token on iOS using ASWebAuthenticationSession
/// and the app's native iOS OAuth client ID (PKCE, no client secret required).
pub(crate) async fn drive_token(refresh: Option<&str>) -> Result<GeminiToken, &'static str> {
    let (sender, mut receiver) = channel::<Result<String, String>>(1);
    if let Some(refresh) = refresh {
        let refresh = CString::new(refresh).map_err(|_| "cloudExpired")?;
        unsafe {
            plip_ios_google_gemini_refresh(
                refresh.as_ptr(),
                Box::into_raw(Box::new(sender)).cast(),
                complete,
            )
        }
    } else {
        unsafe {
            plip_ios_google_drive_authorize(Box::into_raw(Box::new(sender)).cast(), complete)
        }
    }
    let result =
        receiver
            .recv()
            .await
            .ok_or("cloudSyncFailed")?
            .map_err(|reason| match reason.as_str() {
                "cancelled" => "cancelled",
                "geminiReconnect" => "cloudExpired",
                _ => "cloudSyncFailed",
            })?;
    serde_json::from_str(&result).map_err(|_| "cloudSyncFailed")
}
