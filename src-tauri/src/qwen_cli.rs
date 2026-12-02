use crate::chatgpt::{self, ChatGptState, ResponseEvent};
use crate::oauth_common::{self, AccountStatus, PollSleepOutcome};
use reqwest::{Client, Response, Url};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{sync::Mutex, time::Duration};
use tauri::{ipc::Channel, AppHandle, State};
use tokio::sync::{oneshot, Mutex as AsyncMutex};

type QwenErr = &'static str;

const UNAVAILABLE: QwenErr = "qwenCliUnavailable";
const RECONNECT: QwenErr = "qwenCliReconnect";
const CANCELLED: QwenErr = "qwenCliCancelled";
const BUSY: QwenErr = "qwenCliBusy";
const LIMIT: QwenErr = "qwenCliLimit";
const SUBSCRIPTION_REQUIRED: QwenErr = "qwenCliSubscriptionRequired";

const OAUTH_BASE: &str = "https://auth.qwen.ai";
const API_BASE: &str = "https://api.qwen.ai/compatible-mode/v1";
const CLIENT_ID: &str = "qwen-code-cli";
const SCOPE: &str = "model:invoke profile:read";
const DEFAULT_MODEL: &str = "qwen3.8-max";
const REFRESH_BUFFER_SECS: u64 = 60;
const KEYRING_SUFFIX: &str = "qwen";
const KEYRING_ACCOUNT: &str = "oauth-account";

const VERIFICATION_HOSTS: &[&str] = &["chat.qwen.ai", "auth.qwen.ai"];

#[derive(Default)]
pub struct QwenCliState {
    account: AsyncMutex<()>,
    login: Mutex<Option<oneshot::Sender<()>>>,
}

#[derive(Clone, Serialize, Deserialize)]
struct Credentials {
    access_token: String,
    refresh_token: String,
    expires_at: u64,
    email: Option<String>,
    member_type: Option<String>,
}

#[derive(Deserialize)]
struct DeviceAuthorization {
    device_code: String,
    user_code: String,
    verification_uri_complete: String,
    expires_in: u64,
    interval: u64,
}

#[derive(Deserialize)]
struct TokenResponse {
    access_token: String,
    refresh_token: Option<String>,
    expires_in: u64,
}

#[derive(Deserialize)]
struct OAuthErrorBody {
    error: Option<String>,
}

#[derive(Deserialize)]
struct UserInfo {
    email: Option<String>,
    member_type: Option<String>,
}

fn user_agent() -> String {
    let os = match std::env::consts::OS {
        "macos" | "ios" => "darwin",
        "windows" => "win32",
        other => other,
    };
    format!("QwenCode/0.30.0 ({os}; {})", std::env::consts::ARCH)
}

fn has_paid_subscription(member_type: Option<&str>) -> bool {
    member_type
        .map(str::trim)
        .is_some_and(|kind| {
            !kind.is_empty()
                && !kind.eq_ignore_ascii_case("free")
                && !kind.eq_ignore_ascii_case("none")
        })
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

fn format_verification_url(raw: &str) -> Result<Url, QwenErr> {
    let mut url = oauth_common::validate_https_url(raw, VERIFICATION_HOSTS, UNAVAILABLE)?;
    if url
        .host_str()
        .is_some_and(|host| host.eq_ignore_ascii_case("chat.qwen.ai"))
    {
        let existing: Vec<(String, String)> = url
            .query_pairs()
            .map(|(k, v)| (k.into_owned(), v.into_owned()))
            .collect();
        let has_entry = existing.iter().any(|(k, _)| k == "entry");
        let has_scene = existing.iter().any(|(k, _)| k == "paywallScene");
        if !has_entry || !has_scene {
            let mut pairs = url.query_pairs_mut();
            if !has_entry {
                pairs.append_pair("entry", "qwen_code");
            }
            if !has_scene {
                pairs.append_pair("paywallScene", "cli");
            }
        }
    }
    Ok(url)
}

async fn fetch_userinfo(http: &Client, access_token: &str) -> Result<UserInfo, QwenErr> {
    let response = http
        .get(format!("{OAUTH_BASE}/api/oauth/userinfo"))
        .header("Accept", "application/json")
        .header("User-Agent", user_agent())
        .bearer_auth(access_token)
        .send()
        .await
        .map_err(|_| UNAVAILABLE)?;
    match response.status().as_u16() {
        200 => response.json().await.map_err(|_| UNAVAILABLE),
        401 | 403 => Err(RECONNECT),
        429 => Err(LIMIT),
        _ => Err(UNAVAILABLE),
    }
}

async fn revoke_token(token: &str) {
    if token.is_empty() {
        return;
    }
    let Ok(http) = oauth_common::http_client(8, UNAVAILABLE) else {
        return;
    };
    let _ = http
        .post(format!("{OAUTH_BASE}/api/oauth/revoke"))
        .header("Accept", "application/json")
        .header("User-Agent", user_agent())
        .form(&[
            ("client_id", CLIENT_ID),
            ("token", token),
            ("token_type_hint", "refresh_token"),
        ])
        .send()
        .await;
}

enum PollResult {
    Ready(TokenResponse),
    Pending,
    SlowDown,
    Backoff,
}

async fn poll_once(http: &Client, device_code: &str) -> Result<PollResult, QwenErr> {
    let response = http
        .post(format!("{OAUTH_BASE}/api/oauth/token"))
        .header("Accept", "application/json")
        .header("User-Agent", user_agent())
        .form(&[
            ("grant_type", "urn:ietf:params:oauth:grant-type:device_code"),
            ("client_id", CLIENT_ID),
            ("device_code", device_code),
        ])
        .send()
        .await
        .map_err(|_| UNAVAILABLE)?;
    let status = response.status().as_u16();
    if status == 200 {
        let token: TokenResponse = response.json().await.map_err(|_| UNAVAILABLE)?;
        if token.access_token.is_empty() {
            return Err(UNAVAILABLE);
        }
        return Ok(PollResult::Ready(token));
    }
    if status == 429 || status >= 500 {
        return Ok(PollResult::Backoff);
    }
    let err_body: Option<OAuthErrorBody> = response.json().await.ok();
    match err_body.as_ref().and_then(|e| e.error.as_deref()) {
        Some("authorization_pending") => Ok(PollResult::Pending),
        Some("slow_down") => Ok(PollResult::SlowDown),
        Some("access_denied" | "expired_token") => Err(CANCELLED),
        _ => Err(UNAVAILABLE),
    }
}

async fn complete_credentials(
    http: &Client,
    token: TokenResponse,
) -> Result<Credentials, QwenErr> {
    let user = fetch_userinfo(http, &token.access_token).await?;
    if !has_paid_subscription(user.member_type.as_deref()) {
        if let Some(refresh) = token.refresh_token.as_deref() {
            revoke_token(refresh).await;
        }
        return Err(SUBSCRIPTION_REQUIRED);
    }
    Ok(Credentials {
        access_token: token.access_token,
        refresh_token: token.refresh_token.unwrap_or_default(),
        expires_at: oauth_common::now_secs().saturating_add(token.expires_in.max(60)),
        email: oauth_common::sanitize_email(user.email.as_deref()),
        member_type: user.member_type,
    })
}

async fn sign_in(app: &AppHandle, events: &Channel<String>) -> Result<Credentials, QwenErr> {
    let http = oauth_common::http_client(30, UNAVAILABLE)?;
    let response = http
        .post(format!("{OAUTH_BASE}/api/oauth/device/code"))
        .header("Accept", "application/json")
        .header("User-Agent", user_agent())
        .form(&[("client_id", CLIENT_ID), ("scope", SCOPE)])
        .send()
        .await
        .map_err(|_| UNAVAILABLE)?;
    if !response.status().is_success() {
        return Err(if response.status().as_u16() == 429 {
            LIMIT
        } else {
            UNAVAILABLE
        });
    }
    let auth: DeviceAuthorization = response.json().await.map_err(|_| UNAVAILABLE)?;
    let verify_url = format_verification_url(&auth.verification_uri_complete)?;
    let user_code = auth.user_code.trim();
    if (4..=32).contains(&user_code.len())
        && user_code
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-')
    {
        let _ = events.send(user_code.to_owned());
    }
    let _ = events.send(verify_url.as_str().to_owned());

    let mut browser = oauth_common::open_auth_browser(app, &verify_url, BUSY, UNAVAILABLE)?;
    let mut interval_secs = auth.interval.clamp(2, 30);
    let mut delay_secs = interval_secs;
    let deadline = oauth_common::now_secs().saturating_add(auth.expires_in.min(300));

    while oauth_common::now_secs() < deadline {
        match oauth_common::sleep_for_poll(&mut browser, Duration::from_secs(delay_secs)).await {
            PollSleepOutcome::Elapsed => match poll_once(&http, &auth.device_code).await? {
                PollResult::Ready(token) => {
                    drop(browser);
                    return complete_credentials(&http, token).await;
                }
                PollResult::Pending => delay_secs = interval_secs,
                PollResult::SlowDown => {
                    interval_secs = interval_secs.saturating_add(5).min(30);
                    delay_secs = interval_secs;
                }
                PollResult::Backoff => {
                    delay_secs = (delay_secs.saturating_mul(2)).clamp(interval_secs, 30);
                }
            },
            PollSleepOutcome::BrowserDismissed => {
                if let Ok(PollResult::Ready(token)) = poll_once(&http, &auth.device_code).await {
                    drop(browser);
                    return complete_credentials(&http, token).await;
                }
                return Err(CANCELLED);
            }
            PollSleepOutcome::BrowserUnavailable => return Err(UNAVAILABLE),
        }
    }
    Err(CANCELLED)
}

async fn refresh_credentials(http: &Client, creds: &Credentials) -> Result<Credentials, QwenErr> {
    if creds.refresh_token.is_empty() {
        return Err(RECONNECT);
    }
    let response = http
        .post(format!("{OAUTH_BASE}/api/oauth/token"))
        .header("Accept", "application/json")
        .header("User-Agent", user_agent())
        .form(&[
            ("grant_type", "refresh_token"),
            ("client_id", CLIENT_ID),
            ("refresh_token", creds.refresh_token.as_str()),
        ])
        .send()
        .await
        .map_err(|_| UNAVAILABLE)?;
    let status = response.status().as_u16();
    if status == 429 {
        return Err(LIMIT);
    }
    if status == 400 || status == 401 {
        return Err(RECONNECT);
    }
    if status != 200 {
        return Err(UNAVAILABLE);
    }
    let token: TokenResponse = response.json().await.map_err(|_| RECONNECT)?;
    if token.access_token.is_empty() {
        return Err(RECONNECT);
    }
    Ok(Credentials {
        access_token: token.access_token,
        refresh_token: token
            .refresh_token
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| creds.refresh_token.clone()),
        expires_at: oauth_common::now_secs().saturating_add(token.expires_in.max(60)),
        email: creds.email.clone(),
        member_type: creds.member_type.clone(),
    })
}

async fn resolve_token(
    app: &AppHandle,
    state: &QwenCliState,
    http: &Client,
    force_refresh: bool,
) -> Result<String, QwenErr> {
    let _guard = state.account.lock().await;
    let entry = oauth_common::keyring_entry(app, KEYRING_SUFFIX, KEYRING_ACCOUNT)?;
    let creds: Credentials = oauth_common::load_secret(&entry)?.ok_or(RECONNECT)?;
    if creds.access_token.is_empty() {
        return Err(RECONNECT);
    }
    let needs_refresh =
        force_refresh || oauth_common::now_secs().saturating_add(REFRESH_BUFFER_SECS) >= creds.expires_at;
    if needs_refresh {
        let refreshed = refresh_credentials(http, &creds).await?;
        oauth_common::save_secret(&entry, &refreshed)?;
        Ok(refreshed.access_token)
    } else {
        Ok(creds.access_token)
    }
}

fn verify_api_response(response: Response) -> Result<Response, QwenErr> {
    match response.status().as_u16() {
        200..=299 => Ok(response),
        401 | 403 => Err(RECONNECT),
        429 => Err(LIMIT),
        _ => Err(UNAVAILABLE),
    }
}

async fn fetch_models(http: &Client, token: &str) -> Result<reqwest::Response, QwenErr> {
    http.get(format!("{API_BASE}/models"))
        .header("Accept", "application/json")
        .header("User-Agent", user_agent())
        .bearer_auth(token)
        .send()
        .await
        .map_err(|_| UNAVAILABLE)
}

#[tauri::command]
pub async fn qwen_cli_account(
    action: String,
    events: Channel<String>,
    app: AppHandle,
    state: State<'_, QwenCliState>,
) -> Result<AccountStatus, QwenErr> {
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
                res = sign_in(&app, &events) => res,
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
                revoke_token(&creds.refresh_token).await;
            }
            Ok(AccountStatus::disconnected())
        }
        _ => Err(UNAVAILABLE),
    }
}

#[tauri::command]
pub async fn qwen_cli_models(
    app: AppHandle,
    state: State<'_, QwenCliState>,
) -> Result<Vec<String>, QwenErr> {
    let http = oauth_common::http_client(30, UNAVAILABLE)?;
    let token = resolve_token(&app, &state, &http, false).await?;
    let mut response = fetch_models(&http, &token).await?;
    if response.status().as_u16() == 401 {
        let fresh = resolve_token(&app, &state, &http, true).await?;
        response = fetch_models(&http, &fresh).await?;
    }
    let payload: Value = verify_api_response(response)?
        .json()
        .await
        .map_err(|_| UNAVAILABLE)?;
    let mut models: Vec<String> = payload["data"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|item| item["id"].as_str())
        .filter(|id| oauth_common::valid_model_id(id))
        .map(str::to_owned)
        .collect();
    if models.is_empty() {
        models.push(DEFAULT_MODEL.to_owned());
    }
    Ok(models)
}

#[tauri::command]
pub async fn qwen_cli_response(
    app: AppHandle,
    state: State<'_, QwenCliState>,
    streams: State<'_, ChatGptState>,
    request_id: String,
    mut body: Value,
    events: Channel<ResponseEvent>,
) -> Result<(), QwenErr> {
    let requested = body
        .get("model")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim();
    let model = if !requested.is_empty()
        && !requested.eq_ignore_ascii_case("auto")
        && oauth_common::valid_model_id(requested)
    {
        requested.to_owned()
    } else {
        qwen_cli_models(app.clone(), state.clone())
            .await
            .ok()
            .and_then(|list| list.into_iter().next())
            .unwrap_or_else(|| DEFAULT_MODEL.to_owned())
    };
    let params = body.as_object_mut().ok_or(UNAVAILABLE)?;
    params.insert("model".into(), Value::String(model));
    params.insert("stream".into(), Value::Bool(true));

    chatgpt::relay_response(&streams, request_id, events, async {
        let http = oauth_common::http_client(180, UNAVAILABLE)?;
        let token = resolve_token(&app, &state, &http, false).await?;
        let mut response = http
            .post(format!("{API_BASE}/chat/completions"))
            .header("Accept", "text/event-stream")
            .header("User-Agent", user_agent())
            .bearer_auth(&token)
            .json(&body)
            .send()
            .await
            .map_err(|_| UNAVAILABLE)?;
        if response.status().as_u16() == 401 {
            let fresh = resolve_token(&app, &state, &http, true).await?;
            response = http
                .post(format!("{API_BASE}/chat/completions"))
                .header("Accept", "text/event-stream")
                .header("User-Agent", user_agent())
                .bearer_auth(&fresh)
                .json(&body)
                .send()
                .await
                .map_err(|_| UNAVAILABLE)?;
        }
        verify_api_response(response)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_qwen_subscription_tiers() {
        assert!(has_paid_subscription(Some("plus")));
        assert!(has_paid_subscription(Some("Pro")));
        assert!(!has_paid_subscription(Some("free")));
        assert!(!has_paid_subscription(Some("none")));
        assert!(!has_paid_subscription(None));
    }

    #[test]
    fn formats_qwen_verification_url_safely() {
        let url = format_verification_url("https://chat.qwen.ai/device?user_code=XMCF-PTLQ").unwrap();
        assert_eq!(url.host_str(), Some("chat.qwen.ai"));
        assert!(url.as_str().contains("entry=qwen_code"));
        assert!(url.as_str().contains("paywallScene=cli"));
        assert!(format_verification_url("https://evil.example/device").is_err());
    }
}
