#[cfg(not(any(target_os = "ios", target_os = "android")))]
use crate::loopback::{wait_for_code, CALLBACK_PATH};
use crate::oauth_common::{http_client, pkce_pair, random_b64url};
#[cfg(not(any(target_os = "ios", target_os = "android")))]
use crate::oauth_common::{open_auth_browser, wait_with_auth_browser, LOGIN_TIMEOUT};
use reqwest::Url;
use serde::Deserialize;
#[cfg(not(any(target_os = "ios", target_os = "android")))]
use std::sync::OnceLock;
use tauri::AppHandle;
#[cfg(not(any(target_os = "ios", target_os = "android")))]
use tokio::{net::TcpListener, sync::Notify, time::timeout};

#[cfg(not(any(target_os = "ios", target_os = "android")))]
const CALLBACK_PORT: u16 = 42871;
const DEFAULT_APP_KEY: &str = "e8fct9p4h9paruc";
const FAILED: &str = "dropboxSignInFailed";
#[cfg(any(target_os = "ios", target_os = "android", test))]
const MOBILE_CALLBACK_HOST: &str = "oauth2";
#[cfg(any(target_os = "ios", target_os = "android", test))]
const MOBILE_CALLBACK_PATH: &str = "/callback";

/// Where Dropbox exchanges and refreshes the tokens.
///
/// The OAuth endpoints of Dropbox do not live under the `/2` of the API.
pub(crate) const TOKEN_URL: &str = "https://api.dropboxapi.com/oauth2/token";

pub(crate) fn app_key() -> Option<String> {
    if let Some(key) = option_env!("PLIP_DROPBOX_APP_KEY").filter(|value| !value.is_empty()) {
        return Some(key.to_owned());
    }
    if let Ok(key) = std::env::var("PLIP_DROPBOX_APP_KEY") {
        let trimmed = key.trim();
        if !trimmed.is_empty() {
            return Some(trimmed.to_owned());
        }
    }
    Some(DEFAULT_APP_KEY.to_owned())
}

#[cfg(any(target_os = "ios", target_os = "android", test))]
fn mobile_scheme(client_id: &str) -> String {
    format!("db-{}", client_id.to_ascii_lowercase())
}

#[cfg(any(target_os = "ios", target_os = "android", test))]
fn mobile_redirect_uri(client_id: &str) -> String {
    format!(
        "{}://{}{}",
        mobile_scheme(client_id),
        MOBILE_CALLBACK_HOST,
        MOBILE_CALLBACK_PATH
    )
}

#[cfg(any(target_os = "ios", target_os = "android", test))]
fn extract_mobile_callback_code(
    callback_url: &str,
    expected_scheme: &str,
    expected_state: &str,
) -> Result<String, &'static str> {
    let url = Url::parse(callback_url).map_err(|_| FAILED)?;
    if !url.scheme().eq_ignore_ascii_case(expected_scheme)
        || url.host_str() != Some(MOBILE_CALLBACK_HOST)
        || url.path() != MOBILE_CALLBACK_PATH
    {
        return Err(FAILED);
    }
    let mut states = url
        .query_pairs()
        .filter(|(k, _)| k == "state")
        .map(|(_, v)| v);
    if states.next().as_deref() != Some(expected_state) || states.next().is_some() {
        return Err(FAILED);
    }
    if url
        .query_pairs()
        .any(|(k, v)| k == "error" && v == "access_denied")
    {
        return Err("cancelled");
    }
    let mut codes = url
        .query_pairs()
        .filter(|(k, _)| k == "code")
        .map(|(_, v)| v);
    match (codes.next(), codes.next()) {
        (Some(code), None) if !code.is_empty() => Ok(code.into_owned()),
        _ => Err(FAILED),
    }
}

#[derive(Deserialize)]
pub(crate) struct DropboxToken {
    pub access_token: String,
    pub refresh_token: Option<String>,
    pub expires_in: Option<u64>,
    pub account_id: String,
}

#[cfg(not(any(target_os = "ios", target_os = "android")))]
fn cancel_signal() -> &'static Notify {
    static NOTIFY: OnceLock<Notify> = OnceLock::new();
    NOTIFY.get_or_init(Notify::new)
}

pub(crate) fn cancel_authorize(app: &AppHandle) {
    #[cfg(target_os = "ios")]
    {
        let _ = app;
        unsafe { ios_dropbox::plip_ios_dropbox_cancel() };
    }
    #[cfg(target_os = "android")]
    {
        use tauri::Manager;
        let _ = app
            .state::<tauri_plugin_plip_google::GoogleSignIn<tauri::Wry>>()
            .0
            .run_mobile_plugin::<()>("cancelDropbox", ());
    }
    #[cfg(not(any(target_os = "ios", target_os = "android")))]
    {
        let _ = app;
        cancel_signal().notify_waiters();
    }
}

#[cfg(target_os = "ios")]
mod ios_dropbox {
    use std::ffi::{c_char, c_void, CStr, CString};
    use tauri::async_runtime::{channel, Sender};

    extern "C" {
        fn plip_ios_dropbox_authorize(
            url: *const c_char,
            scheme: *const c_char,
            context: *mut c_void,
            callback: extern "C" fn(*mut c_void, i32, *const c_char),
        );
        pub(super) fn plip_ios_dropbox_cancel();
    }

    extern "C" fn complete(context: *mut c_void, status: i32, message: *const c_char) {
        let sender = unsafe { Box::from_raw(context.cast::<Sender<Result<String, String>>>()) };
        let value = unsafe { CStr::from_ptr(message) }
            .to_string_lossy()
            .into_owned();
        let _ = sender.try_send(if status == 0 { Ok(value) } else { Err(value) });
    }

    pub(super) async fn start_auth(url: &str, scheme: &str) -> Result<String, &'static str> {
        let url = CString::new(url).map_err(|_| super::FAILED)?;
        let scheme = CString::new(scheme).map_err(|_| super::FAILED)?;
        let (sender, mut receiver) = channel::<Result<String, String>>(1);
        unsafe {
            plip_ios_dropbox_authorize(
                url.as_ptr(),
                scheme.as_ptr(),
                Box::into_raw(Box::new(sender)).cast(),
                complete,
            );
        }
        receiver
            .recv()
            .await
            .ok_or(super::FAILED)?
            .map_err(|reason| {
                if reason == "cancelled" {
                    "cancelled"
                } else {
                    super::FAILED
                }
            })
    }
}

#[cfg(target_os = "android")]
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AndroidDropboxResult {
    callback_url: Option<String>,
    #[serde(default)]
    cancelled: bool,
}

fn build_authorize_url(
    client_id: &str,
    redirect: &str,
    state: &str,
    challenge: &str,
) -> Result<Url, &'static str> {
    let mut authorization =
        Url::parse("https://www.dropbox.com/oauth2/authorize").map_err(|_| FAILED)?;
    authorization.query_pairs_mut().extend_pairs([
        ("client_id", client_id),
        ("redirect_uri", redirect),
        ("response_type", "code"),
        (
            "scope",
            "files.metadata.read files.content.read files.content.write",
        ),
        ("token_access_type", "offline"),
        ("state", state),
        ("code_challenge", challenge),
        ("code_challenge_method", "S256"),
    ]);
    Ok(authorization)
}

async fn exchange_code(
    client_id: &str,
    code: &str,
    verifier: &str,
    redirect: &str,
) -> Result<DropboxToken, &'static str> {
    let form = [
        ("client_id", client_id),
        ("code", code),
        ("code_verifier", verifier),
        ("redirect_uri", redirect),
        ("grant_type", "authorization_code"),
    ];
    let http = http_client(12, FAILED)?;
    let token = http
        .post(TOKEN_URL)
        .form(&form)
        .send()
        .await
        .and_then(|response| response.error_for_status())
        .map_err(|_| FAILED)?
        .json::<DropboxToken>()
        .await
        .map_err(|_| FAILED)?;
    if token.account_id.is_empty() || token.account_id.len() > 255 {
        return Err(FAILED);
    }
    Ok(token)
}

/// Run the sign-in and hand back the token.
///
/// Mobile builds use a native custom URL scheme (`db-<app_key>://oauth2/callback`)
/// via iOS `ASWebAuthenticationSession` or Android Chrome Custom Tabs + Deep Link,
/// avoiding `127.0.0.1` loopback redirects on phones. Desktop builds keep the
/// standard RFC 8252 loopback redirect on `127.0.0.1:42871`.
pub(crate) async fn authorize(app: &AppHandle) -> Result<DropboxToken, &'static str> {
    let client_id = app_key().ok_or("dropboxNotConfigured")?;
    let state = random_b64url(32, FAILED)?;
    let (verifier, challenge) = pkce_pair(32, FAILED)?;

    #[cfg(target_os = "ios")]
    {
        let _ = app;
        let scheme = mobile_scheme(&client_id);
        let redirect = mobile_redirect_uri(&client_id);
        let authorization = build_authorize_url(&client_id, &redirect, &state, &challenge)?;
        let callback_url = ios_dropbox::start_auth(authorization.as_str(), &scheme).await?;
        let code = extract_mobile_callback_code(&callback_url, &scheme, &state)?;
        return exchange_code(&client_id, &code, &verifier, &redirect).await;
    }

    #[cfg(target_os = "android")]
    {
        use tauri::Manager;
        let scheme = mobile_scheme(&client_id);
        let redirect = mobile_redirect_uri(&client_id);
        let authorization = build_authorize_url(&client_id, &redirect, &state, &challenge)?;
        let result = app
            .state::<tauri_plugin_plip_google::GoogleSignIn<tauri::Wry>>()
            .0
            .run_mobile_plugin_async::<AndroidDropboxResult>(
                "authorizeDropbox",
                serde_json::json!({
                    "url": authorization.as_str(),
                    "scheme": scheme,
                }),
            )
            .await
            .map_err(|_| FAILED)?;
        if result.cancelled {
            return Err("cancelled");
        }
        let callback_url = result.callback_url.ok_or(FAILED)?;
        let code = extract_mobile_callback_code(&callback_url, &scheme, &state)?;
        return exchange_code(&client_id, &code, &verifier, &redirect).await;
    }

    #[cfg(not(any(target_os = "ios", target_os = "android")))]
    {
        let listener = TcpListener::bind(("127.0.0.1", CALLBACK_PORT))
            .await
            .map_err(|_| FAILED)?;
        let port = listener.local_addr().map_err(|_| FAILED)?.port();
        let redirect = format!("http://127.0.0.1:{port}{CALLBACK_PATH}");
        let authorization = build_authorize_url(&client_id, &redirect, &state, &challenge)?;
        let mut browser = open_auth_browser(app, &authorization, FAILED, FAILED)?;
        let cancel = cancel_signal();
        let code = tokio::select! {
            biased;
            _ = cancel.notified() => Err("cancelled"),
            res = wait_with_auth_browser(
                &mut browser,
                async {
                    timeout(LOGIN_TIMEOUT, wait_for_code(&listener, &redirect, &state, FAILED))
                        .await
                        .map_err(|_| FAILED)?
                },
                "cancelled",
                FAILED,
            ) => res,
        }?;
        browser.close();
        drop(listener);
        exchange_code(&client_id, &code, &verifier, &redirect).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mobile_dropbox_callback_validates_scheme_host_path_and_state() {
        let scheme = mobile_scheme(DEFAULT_APP_KEY);
        assert_eq!(scheme, "db-e8fct9p4h9paruc");
        assert_eq!(
            mobile_redirect_uri(DEFAULT_APP_KEY),
            "db-e8fct9p4h9paruc://oauth2/callback"
        );
        assert_eq!(
            extract_mobile_callback_code(
                "db-e8fct9p4h9paruc://oauth2/callback?code=abc123&state=xyz",
                &scheme,
                "xyz",
            ),
            Ok("abc123".to_owned())
        );
        assert_eq!(
            extract_mobile_callback_code(
                "db-e8fct9p4h9paruc://oauth2/callback?error=access_denied&state=xyz",
                &scheme,
                "xyz",
            ),
            Err("cancelled")
        );
        assert_eq!(
            extract_mobile_callback_code(
                "db-e8fct9p4h9paruc://oauth2/callback?code=abc123&state=wrong",
                &scheme,
                "xyz",
            ),
            Err(FAILED)
        );
        assert_eq!(
            extract_mobile_callback_code(
                "http://127.0.0.1:42871/oauth2/callback?code=abc123&state=xyz",
                &scheme,
                "xyz",
            ),
            Err(FAILED)
        );
    }
}
