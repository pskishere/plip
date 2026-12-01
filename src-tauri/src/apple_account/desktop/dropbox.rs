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
const CALLBACK_PORT: u16 = 42871;
const DEFAULT_APP_KEY: &str = "e8fct9p4h9paruc";
const FAILED: &str = "dropboxSignInFailed";

fn app_key() -> Option<String> {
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

pub(super) fn configured() -> bool {
    app_key().is_some()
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
struct DropboxToken {
    account_id: String,
}

pub(super) async fn sign_in(app: &AppHandle) -> Result<String, &'static str> {
    let client_id = app_key().ok_or("dropboxNotConfigured")?;
    let listener = TcpListener::bind(("127.0.0.1", CALLBACK_PORT))
        .await
        .map_err(|_| FAILED)?;
    let port = listener.local_addr().map_err(|_| FAILED)?.port();
    let redirect = format!("http://127.0.0.1:{port}{CALLBACK_PATH}");
    let state = random_token()?;
    let verifier = random_token()?;
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(&verifier));
    let mut authorization =
        Url::parse("https://www.dropbox.com/oauth2/authorize").map_err(|_| FAILED)?;
    authorization.query_pairs_mut().extend_pairs([
        ("client_id", client_id.as_str()),
        ("redirect_uri", &redirect),
        ("response_type", "code"),
        ("scope", "files.metadata.read files.content.read files.content.write"),
        ("token_access_type", "online"),
        ("state", &state),
        ("code_challenge", &challenge),
        ("code_challenge_method", "S256"),
    ]);
    app.opener()
        .open_url(authorization.as_str(), None::<&str>)
        .map_err(|_| FAILED)?;
    let code = timeout(LOGIN_TIMEOUT, wait_for_code(&listener, &redirect, &state))
        .await
        .map_err(|_| FAILED)??;
    drop(listener);

    let form = [
        ("client_id", client_id.as_str()),
        ("code", &code),
        ("code_verifier", &verifier),
        ("redirect_uri", &redirect),
        ("grant_type", "authorization_code"),
    ];
    let http = http_client().map_err(|_| FAILED)?;
    let token = http
        .post("https://api.dropboxapi.com/oauth2/token")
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
    Ok(token.account_id)
}
