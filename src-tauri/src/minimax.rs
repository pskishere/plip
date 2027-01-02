use crate::oauth_common::{
    self, AccountActionErrors, AccountStatus, DevicePollStep, OAuthAccountState,
};
use reqwest::{Client, Url};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::time::Duration;
use tauri::{ipc::Channel, AppHandle, State};

type MiniMaxErr = &'static str;

const UNAVAILABLE: MiniMaxErr = "miniMaxUnavailable";
const RECONNECT: MiniMaxErr = "miniMaxReconnect";
const CANCELLED: MiniMaxErr = "miniMaxCancelled";
const BUSY: MiniMaxErr = "miniMaxBusy";
const LIMIT: MiniMaxErr = "miniMaxLimit";

const ERRORS: AccountActionErrors = AccountActionErrors {
    unavailable: UNAVAILABLE,
    cancelled: CANCELLED,
    busy: BUSY,
};

const CLIENT_ID: &str = "659cf4c1-615c-45f6-a5f6-4bf15eb476e5";
const SCOPE: &str = "openid profile coding_plan";
const USER_AGENT: &str = "mmx-cli/1.0.29";
const DEFAULT_MODELS: &[&str] = &["MiniMax-M3.1-Flash", "MiniMax-M3"];
const REFRESH_BUFFER_MS: u64 = 300_000;
const KEYRING_SUFFIX: &str = "minimax";
const KEYRING_ACCOUNT: &str = "oauth-account";

const VERIFICATION_HOSTS: &[&str] = &[
    "platform.minimax.io",
    "platform.minimaxi.com",
    "account.minimax.io",
    "account.minimaxi.com",
];
const API_HOSTS: &[&str] = &["api.minimax.io", "api.minimax.cn", "api.minimaxi.com"];

#[derive(Default)]
pub struct MiniMaxState(OAuthAccountState);

#[derive(Clone, Serialize, Deserialize)]
struct Credentials {
    access_token: String,
    refresh_token: String,
    expires_at_ms: u64,
    region: String,
    resource_url: Option<String>,
    email: Option<String>,
}

#[derive(Deserialize)]
struct DeviceCodeResponse {
    user_code: String,
    verification_uri: String,
    state: Option<String>,
    expired_in: Option<u64>,
    interval: Option<u64>,
}

#[derive(Deserialize)]
struct TokenResponse {
    status: Option<String>,
    access_token: Option<String>,
    refresh_token: Option<String>,
    expired_in: Option<u64>,
    resource_url: Option<String>,
    account: Option<String>,
}

fn oauth_host(region: &str) -> &'static str {
    if region == "cn" {
        "https://account.minimaxi.com"
    } else {
        "https://account.minimax.io"
    }
}

fn default_api_base(region: &str) -> &'static str {
    if region == "cn" {
        "https://api.minimax.cn"
    } else {
        "https://api.minimax.io"
    }
}

fn normalize_resource_url(raw: Option<&str>, region: &str) -> String {
    if let Some(value) = raw {
        if let Ok(url) = oauth_common::validate_https_url(value, API_HOSTS, UNAVAILABLE) {
            return url.as_str().trim_end_matches('/').to_owned();
        }
    }
    default_api_base(region).to_owned()
}

fn normalize_expiry_ms(raw: Option<u64>, now_ms: u64) -> u64 {
    match raw {
        Some(value) if value >= 1_000_000_000_000 => value,
        Some(value) if value >= 1_000_000_000 => value.saturating_mul(1000),
        Some(value) if value > 0 => now_ms.saturating_add(value.saturating_mul(1000)),
        _ => now_ms.saturating_add(3_600_000),
    }
}

fn status_from(creds: Option<&Credentials>) -> AccountStatus {
    match creds {
        Some(creds) => oauth_common::account_status(Some(&creds.access_token), creds.email.as_deref()),
        None => oauth_common::account_status(None, None),
    }
}

fn validate_verification_url(raw: &str) -> Result<Url, MiniMaxErr> {
    oauth_common::validate_https_url(raw, VERIFICATION_HOSTS, UNAVAILABLE)
}

async fn poll_once(
    http: &Client,
    token_url: &str,
    user_code: &str,
    code_verifier: &str,
    region: &str,
) -> Result<DevicePollStep<Credentials>, MiniMaxErr> {
    let response = http
        .post(token_url)
        .header("User-Agent", USER_AGENT)
        .form(&[
            ("grant_type", "urn:ietf:params:oauth:grant-type:device_code"),
            ("client_id", CLIENT_ID),
            ("user_code", user_code),
            ("code_verifier", code_verifier),
        ])
        .send()
        .await
        .map_err(|_| UNAVAILABLE)?;
    if !response.status().is_success() {
        return Err(UNAVAILABLE);
    }
    let body: TokenResponse = response.json().await.map_err(|_| UNAVAILABLE)?;
    match body.status.as_deref() {
        Some("pending") => Ok(DevicePollStep::Pending),
        Some("success") => {
            let access_token = body
                .access_token
                .filter(|v| !v.is_empty())
                .ok_or(UNAVAILABLE)?;
            let now_ms = oauth_common::now_millis();
            Ok(DevicePollStep::Ready(Credentials {
                access_token,
                refresh_token: body.refresh_token.unwrap_or_default(),
                expires_at_ms: normalize_expiry_ms(body.expired_in, now_ms),
                region: region.to_owned(),
                resource_url: body.resource_url.filter(|v| !v.trim().is_empty()),
                email: oauth_common::sanitize_email(body.account.as_deref()),
            }))
        }
        Some("expired" | "denied" | "cancelled") => Err(CANCELLED),
        _ => Err(UNAVAILABLE),
    }
}

async fn sign_in(
    app: &AppHandle,
    region: &str,
    events: &Channel<String>,
) -> Result<Credentials, MiniMaxErr> {
    let http = oauth_common::http_client(30, UNAVAILABLE)?;
    let (verifier, challenge) = oauth_common::pkce_pair(32, UNAVAILABLE)?;
    let state = oauth_common::random_b64url(16, UNAVAILABLE)?;
    let host = oauth_host(region);

    let device_response = http
        .post(format!("{host}/oauth2/device/code"))
        .header("User-Agent", USER_AGENT)
        .form(&[
            ("client_id", CLIENT_ID),
            ("scope", SCOPE),
            ("code_challenge", challenge.as_str()),
            ("code_challenge_method", "S256"),
            ("state", state.as_str()),
        ])
        .send()
        .await
        .map_err(|_| UNAVAILABLE)?;
    if !device_response.status().is_success() {
        return Err(UNAVAILABLE);
    }
    let device: DeviceCodeResponse = device_response.json().await.map_err(|_| UNAVAILABLE)?;
    if device.state.as_deref() != Some(state.as_str()) {
        return Err(UNAVAILABLE);
    }
    let verify_url = validate_verification_url(&device.verification_uri)?;
    let user_code = device.user_code.trim();
    if !(4..=32).contains(&user_code.len())
        || !user_code
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-')
    {
        return Err(UNAVAILABLE);
    }

    let _ = events.send(user_code.to_owned());
    let _ = events.send(verify_url.as_str().to_owned());

    let mut browser = oauth_common::open_auth_browser(app, &verify_url, BUSY, UNAVAILABLE)?;
    let token_url = format!("{host}/oauth2/token");
    let now_ms = oauth_common::now_millis();
    let timeout_ms = normalize_expiry_ms(device.expired_in, now_ms)
        .saturating_sub(now_ms)
        .min(300_000);
    let interval = Duration::from_millis(device.interval.unwrap_or(3000).clamp(1000, 15_000));

    oauth_common::poll_until_ready(
        &mut browser,
        Duration::from_millis(timeout_ms),
        interval,
        Duration::from_secs(15),
        Duration::from_secs(3),
        CANCELLED,
        UNAVAILABLE,
        || poll_once(&http, &token_url, user_code, &verifier, region),
    )
    .await
}

async fn refresh_credentials(
    http: &Client,
    creds: &Credentials,
) -> Result<Credentials, MiniMaxErr> {
    if creds.refresh_token.is_empty() {
        return Err(RECONNECT);
    }
    let token_url = format!("{}/oauth2/token", oauth_host(&creds.region));
    for attempt in 0..=2_u64 {
        if attempt > 0 {
            tokio::time::sleep(Duration::from_millis(500 * attempt)).await;
        }
        let response = match http
            .post(&token_url)
            .header("User-Agent", USER_AGENT)
            .form(&[
                ("grant_type", "refresh_token"),
                ("refresh_token", creds.refresh_token.as_str()),
                ("client_id", CLIENT_ID),
            ])
            .send()
            .await
        {
            Ok(resp) => resp,
            Err(_) => continue,
        };
        let status = response.status();
        if !status.is_success() {
            if status.is_client_error() {
                return Err(RECONNECT);
            }
            continue;
        }
        let body: TokenResponse = response.json().await.map_err(|_| RECONNECT)?;
        if body.status.as_deref() != Some("success") {
            return Err(RECONNECT);
        }
        let access_token = body
            .access_token
            .filter(|v| !v.is_empty())
            .ok_or(RECONNECT)?;
        let now_ms = oauth_common::now_millis();
        return Ok(Credentials {
            access_token,
            refresh_token: body
                .refresh_token
                .filter(|v| !v.is_empty())
                .unwrap_or_else(|| creds.refresh_token.clone()),
            expires_at_ms: normalize_expiry_ms(body.expired_in, now_ms),
            region: creds.region.clone(),
            resource_url: body
                .resource_url
                .filter(|v| !v.trim().is_empty())
                .or_else(|| creds.resource_url.clone()),
            email: oauth_common::sanitize_email(body.account.as_deref())
                .or_else(|| creds.email.clone()),
        });
    }
    Err(UNAVAILABLE)
}

async fn resolve_token(
    app: &AppHandle,
    state: &MiniMaxState,
    http: &Client,
    force_refresh: bool,
) -> Result<(String, String), MiniMaxErr> {
    let _guard = state.0.lock_account().await;
    let creds: Credentials =
        oauth_common::load_secret_async(app, KEYRING_SUFFIX, KEYRING_ACCOUNT)
            .await?
            .ok_or(RECONNECT)?;
    if creds.access_token.is_empty() {
        return Err(RECONNECT);
    }
    let needs_refresh = force_refresh
        || oauth_common::now_millis().saturating_add(REFRESH_BUFFER_MS) >= creds.expires_at_ms;
    let active = if needs_refresh {
        let refreshed = refresh_credentials(http, &creds).await?;
        oauth_common::save_secret_async(app, KEYRING_SUFFIX, KEYRING_ACCOUNT, refreshed.clone())
            .await?;
        refreshed
    } else {
        creds
    };
    let base_url = normalize_resource_url(active.resource_url.as_deref(), &active.region);
    Ok((active.access_token, base_url))
}

fn split_system_and_messages(messages: Vec<Value>) -> (Option<String>, Vec<Value>) {
    let mut system_parts = Vec::new();
    let mut chat_messages = Vec::with_capacity(messages.len());
    for message in messages {
        if message.get("role").and_then(Value::as_str) == Some("system") {
            if let Some(text) = message.get("content").and_then(Value::as_str) {
                if !text.is_empty() {
                    system_parts.push(text.to_owned());
                }
            }
        } else {
            chat_messages.push(message);
        }
    }
    let system = (!system_parts.is_empty()).then(|| system_parts.join("\n\n"));
    (system, chat_messages)
}

#[tauri::command]
pub async fn minimax_account(
    action: String,
    region: Option<String>,
    events: Channel<String>,
    app: AppHandle,
    state: State<'_, MiniMaxState>,
) -> Result<AccountStatus, MiniMaxErr> {
    let app_ref = &app;
    let events_ref = &events;
    oauth_common::handle_account_action(
        action.as_str(),
        app_ref,
        &state.0,
        KEYRING_SUFFIX,
        KEYRING_ACCOUNT,
        ERRORS,
        status_from,
        |_| async move {
            let region = region
                .as_deref()
                .filter(|r| matches!(*r, "global" | "cn"))
                .unwrap_or("global");
            sign_in(app_ref, region, events_ref).await
        },
        |_| async {},
    )
    .await
}

fn default_models() -> Vec<String> {
    DEFAULT_MODELS.iter().map(|m| (*m).to_owned()).collect()
}

fn check_base_resp(payload: &Value) -> Result<(), MiniMaxErr> {
    if let Some(code) = payload["base_resp"]["status_code"].as_i64() {
        if code != 0 {
            return Err(match code {
                1004 | 2049 => RECONNECT,
                1008 | 1028 | 1030 | 2061 => LIMIT,
                _ => UNAVAILABLE,
            });
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn minimax_models(
    app: AppHandle,
    state: State<'_, MiniMaxState>,
) -> Result<Vec<String>, MiniMaxErr> {
    let http = oauth_common::http_client(30, UNAVAILABLE)?;
    let response = oauth_common::send_with_auth_retry(
        &[401, 403],
        |force| resolve_token(&app, &state, &http, force),
        |(token, base_url)| {
            let http = &http;
            async move {
                http.get(format!("{base_url}/anthropic/v1/models"))
                    .query(&[("limit", "100")])
                    .header("x-api-key", token)
                    .header("User-Agent", USER_AGENT)
                    .header("Accept", "application/json")
                    .send()
                    .await
                    .map_err(|_| UNAVAILABLE)
            }
        },
    )
    .await?;
    match response.status().as_u16() {
        401 | 403 => return Err(RECONNECT),
        402 | 429 => return Err(LIMIT),
        404 | 405 | 501 => return Ok(default_models()),
        status if !(200..300).contains(&status) => return Err(UNAVAILABLE),
        _ => {}
    }
    let payload: Value = response.json().await.map_err(|_| UNAVAILABLE)?;
    check_base_resp(&payload)?;
    let mut seen = HashSet::new();
    let models: Vec<String> = oauth_common::parse_openai_model_ids(&payload)
        .into_iter()
        .filter(|id| seen.insert(id.clone()))
        .collect();
    if models.is_empty() {
        return Ok(default_models());
    }
    Ok(models)
}

async fn send_chat(
    http: &Client,
    base_url: &str,
    token: &str,
    body_bytes: Vec<u8>,
) -> Result<reqwest::Response, MiniMaxErr> {
    http.post(format!("{base_url}/anthropic/v1/messages"))
        .header("x-api-key", token)
        .header("User-Agent", USER_AGENT)
        .header("Content-Type", "application/json")
        .body(body_bytes)
        .send()
        .await
        .map_err(|_| UNAVAILABLE)
}

#[tauri::command]
pub async fn minimax_chat(
    model: String,
    messages: Vec<Value>,
    tools: Vec<Value>,
    app: AppHandle,
    state: State<'_, MiniMaxState>,
) -> Result<Value, MiniMaxErr> {
    if !oauth_common::valid_model_id(&model) || tools.len() > 64 {
        return Err(UNAVAILABLE);
    }
    let (system, chat_messages) = split_system_and_messages(messages);
    if chat_messages.is_empty() {
        return Err(UNAVAILABLE);
    }
    let mut body = json!({
        "model": model,
        "max_tokens": 4096,
        "stream": false,
        "messages": chat_messages,
    });
    if let Some(system) = system {
        body["system"] = Value::String(system);
    }
    if !tools.is_empty() {
        body["tools"] = Value::Array(tools);
    }
    let body_bytes = serde_json::to_vec(&body).map_err(|_| UNAVAILABLE)?;
    if body_bytes.len() > 8 * 1024 * 1024 {
        return Err(UNAVAILABLE);
    }

    let http = oauth_common::http_client(120, UNAVAILABLE)?;
    let response = oauth_common::send_with_auth_retry(
        &[401, 403],
        |force| resolve_token(&app, &state, &http, force),
        |(token, base_url)| {
            let http = &http;
            let bytes = body_bytes.clone();
            async move { send_chat(http, &base_url, &token, bytes).await }
        },
    )
    .await?;
    match response.status().as_u16() {
        401 | 403 => return Err(RECONNECT),
        402 | 429 => return Err(LIMIT),
        status if !(200..300).contains(&status) => return Err(UNAVAILABLE),
        _ => {}
    }
    let payload: Value = response.json().await.map_err(|_| UNAVAILABLE)?;
    check_base_resp(&payload)?;
    Ok(payload)
}
