use crate::oauth_common::{self, AccountStatus};
use reqwest::{Client, Method, Url};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{sync::Mutex, time::Duration};
use tauri::{AppHandle, State};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::{TcpListener, TcpStream},
    sync::{oneshot, Mutex as AsyncMutex},
    time::timeout,
};

type ClaudeErr = &'static str;

const UNAVAILABLE: ClaudeErr = "claudeUnavailable";
const RECONNECT: ClaudeErr = "claudeReconnect";
const CANCELLED: ClaudeErr = "claudeCancelled";
const BUSY: ClaudeErr = "claudeBusy";
const LIMIT: ClaudeErr = "claudeLimit";

const CLIENT_ID: &str = "41077d10-94b8-4194-be48-d251e9eb21b4";
const CONSOLE_URL: &str = "https://platform.claude.com";
const API_BASE: &str = "https://api.anthropic.com";
const SCOPE: &str = "user:profile user:inference user:developer";
const BETA_USER_OAUTH: &str = "oauth-2025-04-20";
const ANTHROPIC_VERSION: &str = "2026-10-21";
const CALLBACK_PATH: &str = "/callback";
const REFRESH_THRESHOLD_SECS: u64 = 120;
const KEYRING_SUFFIX: &str = "claude";
const KEYRING_ACCOUNT: &str = "oauth-account";

#[derive(Default)]
pub struct ClaudeState {
    account: AsyncMutex<()>,
    login: Mutex<Option<oneshot::Sender<()>>>,
}

#[derive(Clone, Serialize, Deserialize)]
struct Credentials {
    access_token: String,
    refresh_token: String,
    expires_at: u64,
    email: Option<String>,
    workspace_id: Option<String>,
}

#[derive(Deserialize)]
struct TokenAccount {
    email_address: Option<String>,
}

#[derive(Deserialize)]
struct TokenWorkspace {
    id: Option<String>,
}

#[derive(Deserialize)]
struct TokenResponse {
    access_token: String,
    refresh_token: Option<String>,
    expires_in: Option<u64>,
    account: Option<TokenAccount>,
    workspace: Option<TokenWorkspace>,
}

fn status_from(creds: Option<&Credentials>) -> AccountStatus {
    match creds {
        Some(creds) if !creds.access_token.is_empty() => AccountStatus {
            connected: true,
            email: creds.email.clone(),
        },
        _ => AccountStatus::disconnected(),
    }
}

fn valid_callback_host(host: &str, port: u16) -> bool {
    let trimmed = host.trim();
    trimmed.eq_ignore_ascii_case(&format!("localhost:{port}"))
        || trimmed == format!("127.0.0.1:{port}")
        || trimmed == format!("[::1]:{port}")
}

fn parse_callback(
    request_line: &str,
    redirect: &Url,
    expected_state: &str,
) -> Option<Result<String, ClaudeErr>> {
    let mut parts = request_line.lines().next()?.split_whitespace();
    if parts.next()? != "GET" {
        return None;
    }
    let target = parts.next()?;
    if !target.starts_with(CALLBACK_PATH) || target.starts_with("//") {
        return None;
    }
    let url = redirect.join(target).ok()?;
    if url.origin() != redirect.origin() || url.path() != CALLBACK_PATH {
        return None;
    }
    let only = |key: &str| {
        let mut values = url.query_pairs().filter(|(name, _)| name == key);
        values
            .next()
            .filter(|_| values.next().is_none())
            .map(|(_, value)| value.into_owned())
    };
    if only("state").as_deref() != Some(expected_state) {
        return None;
    }
    if url.query_pairs().any(|(name, _)| name == "error") {
        return Some(Err(CANCELLED));
    }
    let code = only("code").filter(|v| !v.is_empty());
    Some(code.ok_or(RECONNECT))
}

async fn handle_callback(
    mut stream: TcpStream,
    redirect: &Url,
    port: u16,
    expected_state: &str,
) -> Option<Result<String, ClaudeErr>> {
    let mut reader = BufReader::new((&mut stream).take(8192));
    let mut request = String::new();
    reader.read_line(&mut request).await.ok()?;
    let mut host = None;
    loop {
        let mut header = String::new();
        if reader.read_line(&mut header).await.ok()? == 0 {
            return None;
        }
        if header == "\r\n" || header == "\n" {
            break;
        }
        if let Some((name, value)) = header.split_once(':') {
            if name.eq_ignore_ascii_case("host")
                && host.replace(value.trim().to_owned()).is_some()
            {
                return None;
            }
        }
    }
    let result = if host
        .as_deref()
        .is_some_and(|value| valid_callback_host(value, port))
    {
        parse_callback(&request, redirect, expected_state)
    } else {
        None
    };
    let (status, message) = match &result {
        Some(Ok(_)) => ("200 OK", "Return to Plip to finish signing in."),
        Some(Err(_)) => ("200 OK", "Return to Plip to check your sign-in."),
        None => (
            "400 Bad Request",
            "This request does not match a Plip sign-in.",
        ),
    };
    let body = format!(
        "<!doctype html><html lang=en><meta charset=utf-8><meta name=viewport content=\"width=device-width, initial-scale=1\"><meta name=color-scheme content=\"light dark\"><title>Plip</title><p>{message}</p><script>history.replaceState(null,'','/')</script></html>"
    );
    let reply = format!(
        "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nContent-Security-Policy: default-src 'none'; script-src 'unsafe-inline'; frame-ancestors 'none'\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.write_all(reply.as_bytes()).await;
    result
}

async fn accept_any(v4: &TcpListener, v6: Option<&TcpListener>) -> std::io::Result<TcpStream> {
    if let Some(v6) = v6 {
        tokio::select! {
            res = v4.accept() => res.map(|(s, _)| s),
            res = v6.accept() => res.map(|(s, _)| s),
        }
    } else {
        v4.accept().await.map(|(s, _)| s)
    }
}

async fn wait_for_callback(
    v4: TcpListener,
    v6: Option<TcpListener>,
    redirect: &Url,
    port: u16,
    expected_state: &str,
) -> Result<String, ClaudeErr> {
    timeout(Duration::from_secs(300), async {
        loop {
            let stream = accept_any(&v4, v6.as_ref())
                .await
                .map_err(|_| UNAVAILABLE)?;
            if let Ok(Some(result)) = timeout(
                Duration::from_secs(2),
                handle_callback(stream, redirect, port, expected_state),
            )
            .await
            {
                return result;
            }
        }
    })
    .await
    .map_err(|_| CANCELLED)?
}

async fn exchange_code(
    http: &Client,
    code: &str,
    verifier: &str,
    redirect_uri: &str,
    state: &str,
) -> Result<Credentials, ClaudeErr> {
    let response = http
        .post(format!("{API_BASE}/v1/oauth/token"))
        .form(&[
            ("grant_type", "authorization_code"),
            ("code", code),
            ("code_verifier", verifier),
            ("client_id", CLIENT_ID),
            ("redirect_uri", redirect_uri),
            ("state", state),
        ])
        .send()
        .await
        .map_err(|_| UNAVAILABLE)?;
    if !response.status().is_success() {
        return Err(if response.status().is_client_error() {
            RECONNECT
        } else {
            UNAVAILABLE
        });
    }
    let token: TokenResponse = response.json().await.map_err(|_| RECONNECT)?;
    if token.access_token.is_empty() {
        return Err(RECONNECT);
    }
    let expires_in = token.expires_in.unwrap_or(3600).max(60);
    Ok(Credentials {
        access_token: token.access_token,
        refresh_token: token.refresh_token.unwrap_or_default(),
        expires_at: oauth_common::now_secs().saturating_add(expires_in),
        email: oauth_common::sanitize_email(
            token
                .account
                .as_ref()
                .and_then(|acc| acc.email_address.as_deref()),
        ),
        workspace_id: token
            .workspace
            .and_then(|ws| ws.id)
            .filter(|id| !id.trim().is_empty()),
    })
}

async fn refresh_credentials(http: &Client, creds: &Credentials) -> Result<Credentials, ClaudeErr> {
    if creds.refresh_token.is_empty() {
        return Err(RECONNECT);
    }
    let response = http
        .post(format!("{API_BASE}/v1/oauth/token"))
        .header("anthropic-beta", BETA_USER_OAUTH)
        .json(&json!({
            "grant_type": "refresh_token",
            "refresh_token": creds.refresh_token,
            "client_id": CLIENT_ID,
        }))
        .send()
        .await
        .map_err(|_| UNAVAILABLE)?;
    if !response.status().is_success() {
        return Err(if response.status().is_client_error() {
            RECONNECT
        } else {
            UNAVAILABLE
        });
    }
    let token: TokenResponse = response.json().await.map_err(|_| RECONNECT)?;
    if token.access_token.is_empty() {
        return Err(RECONNECT);
    }
    let expires_in = token.expires_in.unwrap_or(3600).max(60);
    Ok(Credentials {
        access_token: token.access_token,
        refresh_token: token
            .refresh_token
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| creds.refresh_token.clone()),
        expires_at: oauth_common::now_secs().saturating_add(expires_in),
        email: oauth_common::sanitize_email(
            token
                .account
                .as_ref()
                .and_then(|acc| acc.email_address.as_deref()),
        )
        .or_else(|| creds.email.clone()),
        workspace_id: token
            .workspace
            .and_then(|ws| ws.id)
            .filter(|id| !id.trim().is_empty())
            .or_else(|| creds.workspace_id.clone()),
    })
}

async fn revoke_tokens(creds: &Credentials) {
    let Ok(http) = oauth_common::http_client(6, UNAVAILABLE) else {
        return;
    };
    for (hint, token) in [
        ("refresh_token", creds.refresh_token.as_str()),
        ("access_token", creds.access_token.as_str()),
    ] {
        if token.is_empty() {
            continue;
        }
        let _ = http
            .post(format!("{API_BASE}/v1/oauth/token/revoke"))
            .json(&json!({
                "token": token,
                "token_type_hint": hint,
                "client_id": CLIENT_ID,
            }))
            .send()
            .await;
    }
}

async fn sign_in(app: &AppHandle) -> Result<Credentials, ClaudeErr> {
    let v4 = TcpListener::bind(("127.0.0.1", 0))
        .await
        .map_err(|_| UNAVAILABLE)?;
    let port = v4.local_addr().map_err(|_| UNAVAILABLE)?.port();
    let v6 = TcpListener::bind(("::1", port)).await.ok();
    let redirect = Url::parse(&format!("http://localhost:{port}{CALLBACK_PATH}"))
        .map_err(|_| UNAVAILABLE)?;
    let (verifier, challenge) = oauth_common::pkce_pair(64, UNAVAILABLE)?;
    let state = oauth_common::random_b64url(32, UNAVAILABLE)?;

    let mut auth_url = Url::parse(&format!("{CONSOLE_URL}/oauth/authorize"))
        .map_err(|_| UNAVAILABLE)?;
    auth_url.query_pairs_mut().extend_pairs([
        ("client_id", CLIENT_ID),
        ("redirect_uri", redirect.as_str()),
        ("response_type", "code"),
        ("scope", SCOPE),
        ("state", &state),
        ("code_challenge", &challenge),
        ("code_challenge_method", "S256"),
    ]);

    let mut browser = oauth_common::open_auth_browser(app, &auth_url, BUSY, UNAVAILABLE)?;
    let code = oauth_common::wait_with_auth_browser(
        &mut browser,
        wait_for_callback(v4, v6, &redirect, port, &state),
        CANCELLED,
        UNAVAILABLE,
    )
    .await?;
    drop(browser);

    let http = oauth_common::http_client(30, UNAVAILABLE)?;
    exchange_code(&http, &code, &verifier, redirect.as_str(), &state).await
}

async fn resolve_credentials(
    app: &AppHandle,
    state: &ClaudeState,
    http: &Client,
    force_refresh: bool,
) -> Result<Credentials, ClaudeErr> {
    let _guard = state.account.lock().await;
    let entry = oauth_common::keyring_entry(app, KEYRING_SUFFIX, KEYRING_ACCOUNT)?;
    let creds: Credentials = oauth_common::load_secret(&entry)?.ok_or(RECONNECT)?;
    if creds.access_token.is_empty() {
        return Err(RECONNECT);
    }
    let needs_refresh = force_refresh
        || oauth_common::now_secs().saturating_add(REFRESH_THRESHOLD_SECS) >= creds.expires_at;
    if needs_refresh {
        let refreshed = refresh_credentials(http, &creds).await?;
        oauth_common::save_secret(&entry, &refreshed)?;
        Ok(refreshed)
    } else {
        Ok(creds)
    }
}

#[tauri::command]
pub async fn claude_account(
    action: String,
    app: AppHandle,
    state: State<'_, ClaudeState>,
) -> Result<AccountStatus, ClaudeErr> {
    if action == "cancel" {
        if let Some(cancel) = state.login.lock().map_err(|_| UNAVAILABLE)?.take() {
            let _ = cancel.send(());
        }
        let entry = oauth_common::keyring_entry(&app, KEYRING_SUFFIX, KEYRING_ACCOUNT)?;
        let stored: Option<Credentials> = oauth_common::load_secret(&entry)?;
        return Ok(status_from(stored.as_ref()));
    }
    let _guard = if action == "status" {
        state.account.lock().await
    } else {
        state.account.try_lock().map_err(|_| BUSY)?
    };
    let entry = oauth_common::keyring_entry(&app, KEYRING_SUFFIX, KEYRING_ACCOUNT)?;
    match action.as_str() {
        "status" => {
            let stored: Option<Credentials> = oauth_common::load_secret(&entry)?;
            Ok(status_from(stored.as_ref()))
        }
        "connect" => {
            let (cancel, cancelled) = oneshot::channel();
            *state.login.lock().map_err(|_| UNAVAILABLE)? = Some(cancel);
            let result = tokio::select! {
                biased;
                _ = cancelled => Err(CANCELLED),
                res = sign_in(&app) => res,
            };
            state.login.lock().map_err(|_| UNAVAILABLE)?.take();
            let creds = result?;
            oauth_common::save_secret(&entry, &creds)?;
            Ok(status_from(Some(&creds)))
        }
        "disconnect" => {
            let stored: Option<Credentials> = oauth_common::load_secret(&entry)?;
            oauth_common::delete_secret(&entry)?;
            if let Some(creds) = stored {
                revoke_tokens(&creds).await;
            }
            Ok(AccountStatus::disconnected())
        }
        _ => Err(UNAVAILABLE),
    }
}

async fn send_api(
    http: &Client,
    creds: &Credentials,
    method: Method,
    path: &str,
    body: Option<&Value>,
) -> Result<reqwest::Response, ClaudeErr> {
    let mut req = http
        .request(method, format!("{API_BASE}/v1/{path}"))
        .bearer_auth(&creds.access_token)
        .header("anthropic-version", ANTHROPIC_VERSION)
        .header("anthropic-beta", BETA_USER_OAUTH);
    if let Some(workspace_id) = creds.workspace_id.as_deref() {
        req = req.header("anthropic-workspace-id", workspace_id);
    }
    if let Some(body) = body {
        req = req.json(body);
    }
    req.send().await.map_err(|_| UNAVAILABLE)
}

async fn request(
    app: &AppHandle,
    state: &ClaudeState,
    method: Method,
    path: &str,
    body: Option<Value>,
) -> Result<Value, ClaudeErr> {
    let http = oauth_common::http_client(120, UNAVAILABLE)?;
    let creds = resolve_credentials(app, state, &http, false).await?;
    let mut response = send_api(&http, &creds, method.clone(), path, body.as_ref()).await?;
    if response.status().as_u16() == 401 {
        let refreshed = resolve_credentials(app, state, &http, true).await?;
        response = send_api(&http, &refreshed, method, path, body.as_ref()).await?;
    }
    match response.status().as_u16() {
        401 | 403 => return Err(RECONNECT),
        429 => return Err(LIMIT),
        status if !(200..300).contains(&status) => return Err(UNAVAILABLE),
        _ => {}
    }
    response.json().await.map_err(|_| UNAVAILABLE)
}

#[tauri::command]
pub async fn claude_models(
    app: AppHandle,
    state: State<'_, ClaudeState>,
) -> Result<Vec<String>, ClaudeErr> {
    let models = request(&app, &state, Method::GET, "models?limit=100", None).await?;
    Ok(models["data"]
        .as_array()
        .ok_or(UNAVAILABLE)?
        .iter()
        .filter_map(|model| model["id"].as_str().map(str::to_owned))
        .collect())
}

#[tauri::command]
pub async fn claude_chat(
    app: AppHandle,
    state: State<'_, ClaudeState>,
    model: String,
    system: String,
    messages: Vec<Value>,
    tools: Vec<Value>,
) -> Result<Value, ClaudeErr> {
    if !model.starts_with("claude-") || !oauth_common::valid_model_id(&model) || messages.is_empty()
    {
        return Err(UNAVAILABLE);
    }
    let mut body = json!({ "model": model, "max_tokens": 4096, "messages": messages });
    if !system.is_empty() {
        body["system"] = json!(system);
    }
    if !tools.is_empty() {
        body["tools"] = json!(tools);
    }
    request(&app, &state, Method::POST, "messages", Some(body)).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_callback_state_and_host() {
        let redirect = Url::parse("http://localhost:54321/callback").unwrap();
        assert!(valid_callback_host("localhost:54321", 54321));
        assert!(valid_callback_host("127.0.0.1:54321", 54321));
        assert!(valid_callback_host("[::1]:54321", 54321));
        assert!(!valid_callback_host("evil.example:54321", 54321));

        assert!(parse_callback("GET /callback?state=wrong&code=abc HTTP/1.1", &redirect, "ok").is_none());
        assert_eq!(
            parse_callback("GET /callback?state=ok&code=abc HTTP/1.1", &redirect, "ok"),
            Some(Ok("abc".to_owned()))
        );
        assert_eq!(
            parse_callback("GET /callback?state=ok&error=access_denied HTTP/1.1", &redirect, "ok"),
            Some(Err(CANCELLED))
        );
    }
}
