use crate::oauth_common::{
    self, AccountStatus, PollSleepOutcome,
};
use reqwest::{Client, Url};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{sync::Mutex, time::Duration};
use tauri::{ipc::Channel, AppHandle, State};
use tokio::sync::{oneshot, Mutex as AsyncMutex};

type MiniMaxErr = &'static str;

const UNAVAILABLE: MiniMaxErr = "miniMaxUnavailable";
const RECONNECT: MiniMaxErr = "miniMaxReconnect";
const CANCELLED: MiniMaxErr = "miniMaxCancelled";
const BUSY: MiniMaxErr = "miniMaxBusy";
const LIMIT: MiniMaxErr = "miniMaxLimit";

const CLIENT_ID: &str = "659cf4c1-615c-45f6-a5f6-4bf15eb476e5";
const SCOPE: &str = "openid profile coding_plan";
const USER_AGENT: &str = "mmx-cli/1.0.29";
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
pub struct MiniMaxState {
    account: AsyncMutex<()>,
    login: Mutex<Option<oneshot::Sender<()>>>,
}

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
        Some(creds) if !creds.access_token.is_empty() => AccountStatus {
            connected: true,
            email: creds.email.clone(),
        },
        _ => AccountStatus::disconnected(),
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
) -> Result<Option<Credentials>, MiniMaxErr> {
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
        Some("pending") => Ok(None),
        Some("success") => {
            let access_token = body
                .access_token
                .filter(|v| !v.is_empty())
                .ok_or(UNAVAILABLE)?;
            let now_ms = oauth_common::now_millis();
            Ok(Some(Credentials {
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
    let deadline_ms = normalize_expiry_ms(device.expired_in, now_ms)
        .min(now_ms.saturating_add(300_000));
    let interval = Duration::from_millis(device.interval.unwrap_or(3000).clamp(1000, 15_000));

    while oauth_common::now_millis() < deadline_ms {
        match oauth_common::sleep_for_poll(&mut browser, interval).await {
            PollSleepOutcome::Elapsed => {
                if let Some(creds) =
                    poll_once(&http, &token_url, user_code, &verifier, region).await?
                {
                    return Ok(creds);
                }
            }
            PollSleepOutcome::BrowserDismissed => {
                if let Ok(Some(creds)) =
                    poll_once(&http, &token_url, user_code, &verifier, region).await
                {
                    return Ok(creds);
                }
                return Err(CANCELLED);
            }
            PollSleepOutcome::BrowserUnavailable => return Err(UNAVAILABLE),
        }
    }
    Err(CANCELLED)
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
    let _guard = state.account.lock().await;
    let entry = oauth_common::keyring_entry(app, KEYRING_SUFFIX, KEYRING_ACCOUNT)?;
    let creds: Credentials = oauth_common::load_secret(&entry)?.ok_or(RECONNECT)?;
    if creds.access_token.is_empty() {
        return Err(RECONNECT);
    }
    let needs_refresh =
        force_refresh || oauth_common::now_millis().saturating_add(REFRESH_BUFFER_MS) >= creds.expires_at_ms;
    let active = if needs_refresh {
        let refreshed = refresh_credentials(http, &creds).await?;
        oauth_common::save_secret(&entry, &refreshed)?;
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
            let region = region
                .as_deref()
                .filter(|r| matches!(*r, "global" | "cn"))
                .unwrap_or("global");
            let (cancel, cancelled) = oneshot::channel();
            *state.login.lock().map_err(|_| UNAVAILABLE)? = Some(cancel);
            let result = tokio::select! {
                biased;
                _ = cancelled => Err(CANCELLED),
                res = sign_in(&app, region, &events) => res,
            };
            state.login.lock().map_err(|_| UNAVAILABLE)?.take();
            let creds = result?;
            oauth_common::save_secret(&entry, &creds)?;
            Ok(status_from(Some(&creds)))
        }
        "disconnect" => {
            oauth_common::delete_secret(&entry)?;
            Ok(AccountStatus::disconnected())
        }
        _ => Err(UNAVAILABLE),
    }
}

async fn send_chat(
    http: &Client,
    base_url: &str,
    token: &str,
    body: &Value,
) -> Result<reqwest::Response, MiniMaxErr> {
    http.post(format!("{base_url}/anthropic/v1/messages"))
        .header("x-api-key", token)
        .header("User-Agent", USER_AGENT)
        .json(body)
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
    if !model.starts_with("MiniMax-") || !oauth_common::valid_model_id(&model) || tools.len() > 64 {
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
    if serde_json::to_vec(&body).map_err(|_| UNAVAILABLE)?.len() > 8 * 1024 * 1024 {
        return Err(UNAVAILABLE);
    }

    let http = oauth_common::http_client(120, UNAVAILABLE)?;
    let (token, base_url) = resolve_token(&app, &state, &http, false).await?;
    let mut response = send_chat(&http, &base_url, &token, &body).await?;
    if matches!(response.status().as_u16(), 401 | 403) {
        let (fresh_token, fresh_base) = resolve_token(&app, &state, &http, true).await?;
        response = send_chat(&http, &fresh_base, &fresh_token, &body).await?;
    }
    match response.status().as_u16() {
        401 | 403 => return Err(RECONNECT),
        402 | 429 => return Err(LIMIT),
        status if !(200..300).contains(&status) => return Err(UNAVAILABLE),
        _ => {}
    }
    let payload: Value = response.json().await.map_err(|_| UNAVAILABLE)?;
    if let Some(code) = payload["base_resp"]["status_code"].as_i64() {
        if code != 0 {
            return Err(match code {
                1004 | 2049 => RECONNECT,
                1008 | 1028 | 1030 | 2061 => LIMIT,
                _ => UNAVAILABLE,
            });
        }
    }
    Ok(payload)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_minimax_expiry_timestamps() {
        let now = 1_796_025_500_000_u64;
        assert_eq!(normalize_expiry_ms(Some(1_796_026_100_337), now), 1_796_026_100_337);
        assert_eq!(normalize_expiry_ms(Some(1_796_026_100), now), 1_796_026_100_000);
        assert_eq!(normalize_expiry_ms(Some(600), now), now + 600_000);
    }

    #[test]
    fn splits_system_prompt_from_messages() {
        let (system, msgs) = split_system_and_messages(vec![
            json!({"role": "system", "content": "Be helpful"}),
            json!({"role": "user", "content": [{"type": "text", "text": "Hi"}]}),
        ]);
        assert_eq!(system.as_deref(), Some("Be helpful"));
        assert_eq!(msgs.len(), 1);
        assert_eq!(msgs[0]["role"], "user");
    }

    #[test]
    fn validates_resource_and_verification_urls() {
        assert_eq!(
            normalize_resource_url(Some("https://api.minimax.cn/"), "global"),
            "https://api.minimax.cn"
        );
        assert_eq!(
            normalize_resource_url(Some("https://evil.example"), "cn"),
            "https://api.minimax.cn"
        );
        assert!(validate_verification_url("https://platform.minimax.io/oauth-authorize?user_code=ABCD").is_ok());
        assert!(validate_verification_url("https://platform.minimaxi.com/oauth-authorize?user_code=ABCD").is_ok());
        assert!(validate_verification_url("https://evil.example/oauth-authorize").is_err());
    }
}
