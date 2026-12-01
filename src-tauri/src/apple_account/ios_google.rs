use super::{hosted, local, AppleAccountStatus};
use crate::db::DbState;
use serde::Deserialize;
use std::ffi::{c_char, c_void, CStr, CString};
use tauri::{
    async_runtime::{channel, Sender},
    AppHandle,
};

extern "C" {
    fn plip_ios_google_sign_in(
        context: *mut c_void,
        callback: extern "C" fn(*mut c_void, i32, *const c_char),
    );
    fn plip_ios_google_gemini_authorize(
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

#[cfg(not(target_abi = "sim"))]
pub(super) fn has_session() -> bool {
    let has_google = local::credential("ios-google")
        .and_then(|entry| local::read(&entry))
        .is_ok_and(|value| value.is_some());
    if has_google {
        return true;
    }
    local::credential("ios-dropbox")
        .and_then(|entry| local::read(&entry))
        .is_ok_and(|value| value.is_some())
}

pub(super) async fn execute(
    action: &str,
    db: &DbState,
    app: &AppHandle,
) -> Result<AppleAccountStatus, String> {
    let _guard = local::LOCK.lock().await;
    let google_cred = local::credential("ios-google")?;
    let dropbox_cred = local::credential("ios-dropbox")?;
    let dropbox_supported = hosted::origin().is_some();
    let session: Option<(&'static str, String)> = match action {
        "status" | "verify" => {
            if let Some(sub) = local::read(&google_cred)? {
                Some(("google", sub))
            } else if let Some(sub) = local::read(&dropbox_cred)? {
                Some(("dropbox", sub))
            } else {
                None
            }
        }
        "signInGoogle" => {
            let (sender, mut receiver) = channel::<Result<String, String>>(1);
            unsafe { plip_ios_google_sign_in(Box::into_raw(Box::new(sender)).cast(), complete) };
            let subject = match receiver.recv().await.ok_or("googleSignInFailed")? {
                Ok(subject) => subject,
                Err(reason) if reason == "cancelled" => return Err(reason),
                Err(reason) => {
                    let origin = hosted::origin().ok_or(reason)?;
                    hosted::sign_in(hosted::Provider::Google, origin, app).await?
                }
            };
            Some(("google", subject))
        }
        "signInDropbox" => {
            let origin = hosted::origin().ok_or("dropboxNotConfigured")?;
            let subject = hosted::sign_in(hosted::Provider::Dropbox, origin, app).await?;
            Some(("dropbox", subject))
        }
        "signOut" => {
            local::clear(&google_cred)?;
            local::clear(&dropbox_cred)?;
            None
        }
        _ => return Err("appleUnsupported".into()),
    };
    let mut status = AppleAccountStatus {
        google_supported: true,
        dropbox_supported,
        ..Default::default()
    };
    if let Some((provider, subject)) = session {
        if subject.is_empty() || subject.len() > 255 {
            return Err(if provider == "dropbox" {
                "dropboxSignInFailed"
            } else {
                "googleSignInFailed"
            }
            .into());
        }
        status.provider = Some(provider);
        status.reading_stats_key = Some(local::stats_key(provider, &subject, db)?);
        if action == "signInGoogle" {
            local::clear(&dropbox_cred)?;
            google_cred
                .set_password(&subject)
                .map_err(|_| "appleKeychain")?;
        } else if action == "signInDropbox" {
            local::clear(&google_cred)?;
            dropbox_cred
                .set_password(&subject)
                .map_err(|_| "appleKeychain")?;
        }
    }
    Ok(status)
}
