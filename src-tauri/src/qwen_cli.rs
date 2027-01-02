use crate::chatgpt::{self, ChatGptState, ResponseEvent};
use crate::oauth_common::{
    self, AccountActionErrors, AccountStatus, DevicePollStep, OAuthAccountState,
};
use reqwest::{Client, Response, Url};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::time::Duration;
use tauri::{ipc::Channel, AppHandle, State};

type QwenErr = &'static str;

const UNAVAILABLE: QwenErr = "qwenCliUnavailable";
const RECONNECT: QwenErr = "qwenCliReconnect";
const CANCELLED: QwenErr = "qwenCliCancelled";
const BUSY: QwenErr = "qwenCliBusy";
const LIMIT: QwenErr = "qwenCliLimit";
const SUBSCRIPTION_REQUIRED: QwenErr = "qwenCliSubscriptionRequired";

const ERRORS: AccountActionErrors = AccountActionErrors {
    unavailable: UNAVAILABLE,
    cancelled: CANCELLED,
    busy: BUSY,
};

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
pub struct QwenCliState(OAuthAccountState);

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
    member_type.map(str::trim).is_some_and(|kind| {
        !kind.is_empty()
            && !kind.eq_ignore_ascii_case("free")
            && !kind.eq_ignore_ascii_case("none")
    })
}

fn status_from(creds: Option<&Credentials>) -> AccountStatus {
    match creds {
        Some(creds) => oauth_common::account_status(Some(&creds.access_token), creds.email.as_deref()),
        None => oauth_common::account_status(None, None),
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

async fn poll_once(http: &Client, device_code: &str) -> Result<DevicePollStep<TokenResponse>, QwenErr> {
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
        return Ok(DevicePollStep::Ready(token));
    }
    if status == 429 || status >= 500 {
        return Ok(DevicePollStep::Backoff);
    }
    let err_body: Option<OAuthErrorBody> = response.json().await.ok();
    match err_body.as_ref().and_then(|e| e.error.as_deref()) {
        Some("authorization_pending") => Ok(DevicePollStep::Pending),
        Some("slow_down") => Ok(DevicePollStep::SlowDown),
        Some("access_denied" | "expired_token") => Err(CANCELLED),
        _ => Err(UNAVAILABLE),
    }
}

async fn complete_credentials(http: &Client, token: TokenResponse) -> Result<Credentials, QwenErr> {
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
    let token = oauth_common::poll_until_ready(
        &mut browser,
        Duration::from_secs(auth.expires_in.min(300)),
        Duration::from_secs(auth.interval.clamp(2, 30)),
        Duration::from_secs(30),
        Duration::from_secs(5),
        CANCELLED,
        UNAVAILABLE,
        || poll_once(&http, &auth.device_code),
    )
    .await?;
    complete_credentials(&http, token).await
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
    let _guard = state.0.lock_account().await;
    let creds: Credentials =
        oauth_common::load_secret_async(app, KEYRING_SUFFIX, KEYRING_ACCOUNT)
            .await?
            .ok_or(RECONNECT)?;
    if creds.access_token.is_empty() {
        return Err(RECONNECT);
    }
    let needs_refresh = force_refresh
        || oauth_common::now_secs().saturating_add(REFRESH_BUFFER_SECS) >= creds.expires_at;
    if needs_refresh {
        let refreshed = refresh_credentials(http, &creds).await?;
        let token = refreshed.access_token.clone();
        oauth_common::save_secret_async(app, KEYRING_SUFFIX, KEYRING_ACCOUNT, refreshed).await?;
        Ok(token)
    } else {
        Ok(creds.access_token)
    }
}

fn verify_api_response(response: Response) -> Result<Response, QwenErr> {
    oauth_common::verify_api_response(&response, RECONNECT, LIMIT, UNAVAILABLE)?;
    Ok(response)
}

#[tauri::command]
pub async fn qwen_cli_account(
    action: String,
    events: Channel<String>,
    app: AppHandle,
    state: State<'_, QwenCliState>,
) -> Result<AccountStatus, QwenErr> {
    oauth_common::handle_account_action(
        action.as_str(),
        &app,
        &state.0,
        KEYRING_SUFFIX,
        KEYRING_ACCOUNT,
        ERRORS,
        status_from,
        |_| sign_in(&app, &events),
        |stored: Option<Credentials>| async move {
            if let Some(creds) = stored {
                revoke_token(&creds.refresh_token).await;
            }
        },
    )
    .await
}

#[tauri::command]
pub async fn qwen_cli_models(
    app: AppHandle,
    state: State<'_, QwenCliState>,
) -> Result<Vec<String>, QwenErr> {
    let http = oauth_common::http_client(30, UNAVAILABLE)?;
    let response = oauth_common::send_with_auth_retry(
        &[401],
        |force| resolve_token(&app, &state, &http, force),
        |token| {
            let http = &http;
            async move {
                http.get(format!("{API_BASE}/models"))
                    .header("Accept", "application/json")
                    .header("User-Agent", user_agent())
                    .bearer_auth(&token)
                    .send()
                    .await
                    .map_err(|_| UNAVAILABLE)
            }
        },
    )
    .await?;
    let payload: Value = verify_api_response(response)?
        .json()
        .await
        .map_err(|_| UNAVAILABLE)?;
    let mut models = oauth_common::parse_openai_model_ids(&payload);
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
    oauth_common::prepare_openai_stream_body(
        &mut body,
        state.0.default_model_cache(),
        |raw| {
            let trimmed = raw.trim();
            (!trimmed.is_empty()
                && !trimmed.eq_ignore_ascii_case("auto")
                && oauth_common::valid_model_id(trimmed))
            .then(|| trimmed.to_owned())
        },
        || qwen_cli_models(app.clone(), state.clone()),
        DEFAULT_MODEL,
        UNAVAILABLE,
    )
    .await?;

    chatgpt::relay_response(&streams, request_id, events, async {
        let http = oauth_common::http_client(180, UNAVAILABLE)?;
        let response = oauth_common::send_with_auth_retry(
            &[401],
            |force| resolve_token(&app, &state, &http, force),
            |token| {
                let http = &http;
                let body = &body;
                async move {
                    http.post(format!("{API_BASE}/chat/completions"))
                        .header("Accept", "text/event-stream")
                        .header("User-Agent", user_agent())
                        .bearer_auth(&token)
                        .json(body)
                        .send()
                        .await
                        .map_err(|_| UNAVAILABLE)
                }
            },
        )
        .await?;
        let verified = verify_api_response(response);
        if matches!(verified, Err(RECONNECT)) {
            state.0.invalidate_default_model_cache();
        }
        verified
    })
    .await
}
