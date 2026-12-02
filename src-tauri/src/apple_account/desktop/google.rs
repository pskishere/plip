use crate::apple_account::hosted::{http_client, LOGIN_TIMEOUT};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use reqwest::Url;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::time::Duration;
use tauri::AppHandle;
use tauri_plugin_opener::OpenerExt;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    time::timeout,
};

const CALLBACK_PATH: &str = "/oauth2/callback";
const FAILED: &str = "googleSignInFailed";

fn client_id() -> Option<&'static str> {
    option_env!("PLIP_GOOGLE_CLIENT_ID")
        .or(Some(
            "603228474633-73arq54ihho3vqu36pss1ktt0np7dru6.apps.googleusercontent.com",
        ))
        .filter(|value| value.ends_with(".apps.googleusercontent.com"))
}

pub(super) fn configured() -> bool {
    #[cfg(target_os = "macos")]
    {
        true
    }
    #[cfg(not(target_os = "macos"))]
    {
        client_id().is_some() && client_secret().is_some()
    }
}

fn client_secret() -> Option<&'static str> {
    option_env!("PLIP_GOOGLE_DESKTOP_CLIENT_SECRET").filter(|value| !value.is_empty())
}

fn random_token() -> Result<String, &'static str> {
    let mut bytes = [0; 32];
    getrandom::fill(&mut bytes).map_err(|_| FAILED)?;
    Ok(URL_SAFE_NO_PAD.encode(bytes))
}

fn callback(request: &str, redirect: &str, state: &str) -> Option<Result<String, &'static str>> {
    let mut parts = request.lines().next()?.split_whitespace();
    if parts.next()? != "GET" {
        return None;
    }
    let (path, query) = parts.next()?.split_once('?')?;
    if path != CALLBACK_PATH {
        return None;
    }
    let mut url = Url::parse(redirect).ok()?;
    url.set_query(Some(query));
    let params = url.query_pairs();
    let mut states = params
        .clone()
        .filter(|(key, _)| key == "state")
        .map(|(_, value)| value);
    if states.next().as_deref() != Some(state) || states.next().is_some() {
        return None;
    }
    let mut codes = params
        .filter(|(key, _)| key == "code")
        .map(|(_, value)| value);
    match (codes.next(), codes.next()) {
        (Some(code), None) if !code.is_empty() => Some(Ok(code.into_owned())),
        _ => Some(Err("cancelled")),
    }
}

async fn read_request(stream: &mut TcpStream) -> std::io::Result<String> {
    let mut request = Vec::with_capacity(2048);
    let mut chunk = [0; 1024];
    while request.len() < 8192 {
        let size = stream.read(&mut chunk).await?;
        if size == 0 {
            break;
        }
        request.extend_from_slice(&chunk[..size]);
        if request.windows(4).any(|bytes| bytes == b"\r\n\r\n") {
            return String::from_utf8(request).map_err(std::io::Error::other);
        }
    }
    Ok(String::new())
}

async fn wait_for_code(
    listener: &TcpListener,
    redirect: &str,
    state: &str,
) -> Result<String, &'static str> {
    loop {
        let (mut stream, _) = listener.accept().await.map_err(|_| FAILED)?;
        let Ok(Ok(request)) = timeout(Duration::from_secs(2), read_request(&mut stream)).await
        else {
            continue;
        };
        let result = callback(&request, redirect, state);
        let (status, message) = match &result {
            Some(Ok(_)) => ("200 OK", "Return to Plip to finish signing in."),
            Some(Err(_)) => ("200 OK", "Sign-in cancelled. You can return to Plip."),
            None => (
                "400 Bad Request",
                "This request does not match a Plip sign-in.",
            ),
        };
        let body = format!(
            "<!doctype html><meta charset=utf-8><title>Plip</title><p>{message}</p><script>history.replaceState(null,'','/')</script>"
        );
        let reply = format!(
            "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}",
            body.len(),
        );
        let _ = timeout(Duration::from_secs(2), stream.write_all(reply.as_bytes())).await;
        if let Some(code) = result {
            return code;
        }
    }
}

#[derive(Deserialize)]
pub(crate) struct Token {
    pub access_token: String,
    pub refresh_token: Option<String>,
    pub expires_in: Option<u64>,
    pub scope: Option<String>,
}

#[derive(Deserialize)]
struct User {
    sub: String,
}

pub(crate) async fn authorize(
    app: &AppHandle,
    client_id: &str,
    client_secret: &str,
    scope: &str,
    offline: bool,
) -> Result<Token, &'static str> {
    let listener = TcpListener::bind(("127.0.0.1", 0))
        .await
        .map_err(|_| FAILED)?;
    let port = listener.local_addr().map_err(|_| FAILED)?.port();
    let redirect = format!("http://127.0.0.1:{port}{CALLBACK_PATH}");
    let state = random_token()?;
    let verifier = random_token()?;
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(&verifier));
    let mut authorization =
        Url::parse("https://accounts.google.com/o/oauth2/v2/auth").map_err(|_| FAILED)?;
    authorization.query_pairs_mut().extend_pairs([
        ("client_id", client_id),
        ("redirect_uri", &redirect),
        ("response_type", "code"),
        ("scope", scope),
        ("state", &state),
        ("code_challenge", &challenge),
        ("code_challenge_method", "S256"),
    ]);
    if offline {
        authorization
            .query_pairs_mut()
            .extend_pairs([("access_type", "offline"), ("prompt", "consent")]);
    }
    app.opener()
        .open_url(authorization.as_str(), None::<&str>)
        .map_err(|_| FAILED)?;
    let code = timeout(LOGIN_TIMEOUT, wait_for_code(&listener, &redirect, &state))
        .await
        .map_err(|_| FAILED)??;
    drop(listener);

    let form = [
        ("client_id", client_id),
        ("client_secret", client_secret),
        ("code", &code),
        ("code_verifier", &verifier),
        ("redirect_uri", &redirect),
        ("grant_type", "authorization_code"),
    ];
    let http = http_client().map_err(|_| FAILED)?;
    http.post("https://oauth2.googleapis.com/token")
        .form(&form)
        .send()
        .await
        .and_then(|response| response.error_for_status())
        .map_err(|_| FAILED)?
        .json::<Token>()
        .await
        .map_err(|_| FAILED)
}

#[cfg(target_os = "macos")]
async fn sign_in_macos_native() -> Result<String, &'static str> {
    use std::ffi::{c_char, c_void, CStr};
    use tauri::async_runtime::{channel, Sender};

    extern "C" {
        fn plip_mac_google_sign_in(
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

    let (sender, mut receiver) = channel::<Result<String, String>>(1);
    unsafe { plip_mac_google_sign_in(Box::into_raw(Box::new(sender)).cast(), complete) };
    match receiver.recv().await.ok_or(FAILED)? {
        Ok(subject) if !subject.is_empty() && subject.len() <= 255 => Ok(subject),
        Err(reason) if reason == "cancelled" => Err("cancelled"),
        _ => Err(FAILED),
    }
}

pub(super) async fn sign_in(app: &AppHandle) -> Result<String, &'static str> {
    #[cfg(target_os = "macos")]
    if client_secret().is_none() {
        return sign_in_macos_native().await;
    }

    let token = authorize(
        app,
        client_id().ok_or(FAILED)?,
        client_secret().ok_or(FAILED)?,
        "openid profile",
        false,
    )
    .await?;
    let http = http_client().map_err(|_| FAILED)?;
    let user = http
        .get("https://openidconnect.googleapis.com/v1/userinfo")
        .bearer_auth(token.access_token)
        .send()
        .await
        .and_then(|response| response.error_for_status())
        .map_err(|_| FAILED)?
        .json::<User>()
        .await
        .map_err(|_| FAILED)?;
    Ok(user.sub)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_matching_state_and_callback_are_accepted() {
        let redirect = "http://127.0.0.1:12345/oauth2/callback";
        assert_eq!(
            callback(
                "GET /oauth2/callback?code=xyz&state=abc HTTP/1.1",
                redirect,
                "abc"
            ),
            Some(Ok("xyz".into()))
        );
        assert_eq!(
            callback(
                "GET /oauth2/callback?code=xyz&state=other HTTP/1.1",
                redirect,
                "abc"
            ),
            None
        );
        assert_eq!(
            callback(
                "GET /oauth2/callback?code=xyz&state=abc&state=abc HTTP/1.1",
                redirect,
                "abc"
            ),
            None
        );
        assert_eq!(
            callback("GET /?code=xyz&state=abc HTTP/1.1", redirect, "abc"),
            None
        );
        assert_eq!(
            callback(
                "GET /oauth2/callback?error=access_denied&state=abc HTTP/1.1",
                redirect,
                "abc"
            ),
            Some(Err("cancelled"))
        );
    }
}
