//! The YouTube sign-in window for the iPhone build.
//!
//! Safari keeps its cookies to itself and the app has no way of reading
//! them, so the sign-in has to happen inside the app. The window is a web
//! view of its own, written in Swift, and it hands the session of that
//! window back as a cookie header.
//!
//! The Swift side lives in `apple-account/IOSYoutubeSignIn.swift`.

use std::ffi::{c_char, c_int, CStr, CString};

use tokio::sync::oneshot;

/// What the window came back with.
#[derive(Debug, PartialEq, Eq)]
pub enum SignIn {
    /// The session, as a cookie header or JSON array of `{ domain, name, value }`.
    Session(String),
    /// The user closed the window without signing in.
    Cancelled,
    /// The user finished without a matching signed-in cookie.
    NoSession,
    /// The window could not be opened.
    Failed,
}

extern "C" {
    #[allow(dead_code)]
    fn plip_ios_youtube_sign_in(callback: extern "C" fn(*const c_char, c_int));
    fn plip_ios_webview_sign_in(
        login_url: *const c_char,
        cookie_domains_json: *const c_char,
        signed_in_cookies_json: *const c_char,
        callback: extern "C" fn(*const c_char, c_int),
    );
    fn plip_ios_youtube_free(pointer: *mut c_char);
}

extern "C" fn finished(pointer: *const c_char, reason: c_int) {
    // The reason: 0 is a clean finish, 1 is a window that could not be
    // opened, 2 is a window without a session.
    let result = if pointer.is_null() {
        match reason {
            0 => SignIn::Cancelled,
            2 => SignIn::NoSession,
            _ => SignIn::Failed,
        }
    } else {
        let header = unsafe { CStr::from_ptr(pointer) }
            .to_string_lossy()
            .into_owned();
        // The window made the string; it has to be given back.
        unsafe { plip_ios_youtube_free(pointer as *mut c_char) };
        SignIn::Session(header)
    };
    if let Ok(mut pending) = PENDING.lock() {
        if let Some(sender) = pending.take() {
            let _ = sender.send(result);
        }
    }
}

static PENDING: std::sync::Mutex<Option<oneshot::Sender<SignIn>>> = std::sync::Mutex::new(None);

/// Open the legacy YouTube sign-in window and wait for the user to finish in it.
#[allow(dead_code)]
pub async fn sign_in() -> Result<SignIn, String> {
    let (sender, receiver) = oneshot::channel();
    {
        let mut pending = PENDING.lock().map_err(|_| "登录窗口正被占用".to_string())?;
        if pending.is_some() {
            return Err("已经有一个登录窗口打开了。".into());
        }
        *pending = Some(sender);
    }
    // The Swift side schedules the window on the main queue.
    unsafe { plip_ios_youtube_sign_in(finished) };
    let result = receiver
        .await
        .map_err(|_| "登录窗口没有返回结果。".to_string())?;
    match result {
        SignIn::Session(header) if header.is_empty() => {
            Err("登录窗口里没有拿到 YouTube 的登录状态，请先登录再点「完成登录」。".into())
        }
        SignIn::Session(header) => Ok(SignIn::Session(header)),
        SignIn::Cancelled => Ok(SignIn::Cancelled),
        SignIn::NoSession => {
            Err("登录窗口里没有拿到 YouTube 的登录状态，请先登录再点「完成登录」。".into())
        }
        SignIn::Failed => Err("登录窗口没有返回结果，请再试一次。".into()),
    }
}

/// Open the generalized iOS WebView sign-in window for any `webview-cookies` plugin.
/// Returns a JSON array string of `{ domain, name, value }` entries in `SignIn::Session`.
pub async fn sign_in_webview(
    login_url: &str,
    cookie_domains: &[String],
    signed_in_cookies: &[String],
) -> Result<SignIn, String> {
    let c_url = CString::new(login_url).map_err(|_| "invalid_login_url".to_owned())?;
    let domains_json =
        serde_json::to_string(cookie_domains).map_err(|_| "invalid_auth".to_owned())?;
    let cookies_json =
        serde_json::to_string(signed_in_cookies).map_err(|_| "invalid_auth".to_owned())?;
    let c_domains = CString::new(domains_json).map_err(|_| "invalid_auth".to_owned())?;
    let c_signed_in = CString::new(cookies_json).map_err(|_| "invalid_auth".to_owned())?;

    let (sender, receiver) = oneshot::channel();
    {
        let mut pending = PENDING.lock().map_err(|_| "登录窗口正被占用".to_string())?;
        if pending.is_some() {
            return Err("已经有一个登录窗口打开了。".into());
        }
        *pending = Some(sender);
    }
    unsafe {
        plip_ios_webview_sign_in(
            c_url.as_ptr(),
            c_domains.as_ptr(),
            c_signed_in.as_ptr(),
            finished,
        );
    }
    let result = receiver
        .await
        .map_err(|_| "登录窗口没有返回结果。".to_string())?;
    match result {
        SignIn::Session(payload) if payload.is_empty() => {
            Err("登录窗口里没有拿到登录状态，请先完成登录再点「完成登录」。".into())
        }
        SignIn::Session(payload) => Ok(SignIn::Session(payload)),
        SignIn::Cancelled => Ok(SignIn::Cancelled),
        SignIn::NoSession => Err("signed_in_cookies_missing".into()),
        SignIn::Failed => Err("登录窗口没有返回结果，请再试一次。".into()),
    }
}

/// The C string the Swift side expects, kept for the tests.
#[allow(dead_code)]
fn header_to_c(header: &str) -> Option<CString> {
    CString::new(header).ok()
}
