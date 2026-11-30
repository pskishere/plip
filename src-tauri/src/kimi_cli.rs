use crate::chatgpt::{self, ChatGptState, ResponseEvent};
use crate::oauth_common::{self, AccountStatus, PollSleepOutcome};
use reqwest::{Client, RequestBuilder, Response, Url};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{sync::Mutex, time::Duration};
use tauri::{ipc::Channel, AppHandle, State};
use tokio::sync::{oneshot, Mutex as AsyncMutex};

type KimiErr = &'static str;

const UNAVAILABLE: KimiErr = "kimiCliUnavailable";
const RECONNECT: KimiErr = "kimiCliReconnect";
const CANCELLED: KimiErr = "kimiCliCancelled";
const BUSY: KimiErr = "kimiCliBusy";
const LIMIT: KimiErr = "kimiCliLimit";

const OAUTH_HOST: &str = "https://auth.kimi.com";
const API_BASE: &str = "https://api.kimi.com/coding/v1";
const CLIENT_ID: &str = "17e5f671-d194-4dfb-9706-5516cb48c098";
const KIMI_VERSION: &str = "1.52.0";
const USER_AGENT: &str = "KimiCLI/1.52.0";
const DEFAULT_MODEL: &str = "kimi-for-coding";
const MIN_REFRESH_THRESHOLD_SECS: u64 = 300;
const KEYRING_SUFFIX: &str = "kimi";
const KEYRING_ACCOUNT: &str = "oauth-account";

const VERIFICATION_HOSTS: &[&str] = &["www.kimi.com", "kimi.com", "auth.kimi.com"];

#[derive(Default)]
pub struct KimiCliState {
    account: AsyncMutex<()>,
    login: Mutex<Option<oneshot::Sender<()>>>,
}

#[derive(Clone, Serialize, Deserialize)]
struct Credentials {
    device_id: String,
    access_token: String,
    refresh_token: String,
    expires_at: u64,
    expires_in: u64,
}

#[derive(Deserialize)]
struct DeviceAuthorization {
    user_code: String,
    device_code: String,
    verification_uri_complete: String,
    expires_in: Option<u64>,
    interval: Option<u64>,
}

#[derive(Deserialize)]
struct TokenResponse {
    access_token: Option<String>,
    refresh_token: Option<String>,
    expires_in: Option<u64>,
    error: Option<String>,
}

fn device_model() -> String {
    let os = match std::env::consts::OS {
        "macos" => "macOS",
        "ios" => "iOS",
        "windows" => "Windows",
        "linux" => "Linux",
        "android" => "Android",
        other => other,
    };
    format!("{os} {}", std::env::consts::ARCH)
}

fn with_kimi_headers(builder: RequestBuilder, device_id: &str) -> RequestBuilder {
    builder
        .header("User-Agent", USER_AGENT)
        .header("X-Msh-Platform", "kimi_cli")
        .header("X-Msh-Version", KIMI_VERSION)
        .header("X-Msh-Device-Name", "Plip")
        .header("X-Msh-Device-Model", device_model())
        .header("X-Msh-Os-Version", std::env::consts::OS)
        .header("X-Msh-Device-Id", device_id)
}

fn status_from(creds: Option<&Credentials>) -> AccountStatus {
    AccountStatus {
        connected: creds.is_some_and(|c| !c.access_token.is_empty()),
        email: None,
    }
}

fn validate_verification_url(raw: &str) -> Result<Url, KimiErr> {
    oauth_common::validate_https_url(raw, VERIFICATION_HOSTS, UNAVAILABLE)
}

fn refresh_threshold(expires_in: u64) -> u64 {
    (expires_in / 2).max(MIN_REFRESH_THRESHOLD_SECS)
}

enum PollResult {
    Ready(Credentials),
    Pending,
    SlowDown,
}

async fn poll_once(
    http: &Client,
    device_id: &str,
    device_code: &str,
) -> Result<PollResult, KimiErr> {
    let response = with_kimi_headers(
        http.post(format!("{OAUTH_HOST}/api/oauth/token")),
        device_id,
    )
    .form(&[
        ("client_id", CLIENT_ID),
        ("device_code", device_code),
        ("grant_type", "urn:ietf:params:oauth:grant-type:device_code"),
    ])
    .send()
    .await
    .map_err(|_| UNAVAILABLE)?;

    let status = response.status().as_u16();
    if status >= 500 {
        return Ok(PollResult::Pending);
    }
    let body: TokenResponse = response.json().await.map_err(|_| UNAVAILABLE)?;
    if status == 200 {
        if let Some(access_token) = body.access_token.filter(|v| !v.is_empty()) {
            let expires_in = body.expires_in.unwrap_or(3600).max(60);
            return Ok(PollResult::Ready(Credentials {
                device_id: device_id.to_owned(),
                access_token,
                refresh_token: body.refresh_token.unwrap_or_default(),
                expires_at: oauth_common::now_secs().saturating_add(expires_in),
                expires_in,
            }));
        }
    }
    match body.error.as_deref() {
        Some("authorization_pending") | None => Ok(PollResult::Pending),
        Some("slow_down") => Ok(PollResult::SlowDown),
        Some("expired_token" | "access_denied") => Err(CANCELLED),
        _ => Err(UNAVAILABLE),
    }
}

async fn sign_in(
    app: &AppHandle,
    device_id: String,
    events: &Channel<String>,
) -> Result<Credentials, KimiErr> {
    let http = oauth_common::http_client(30, UNAVAILABLE)?;
    let response = with_kimi_headers(
        http.post(format!("{OAUTH_HOST}/api/oauth/device_authorization")),
        &device_id,
    )
    .form(&[("client_id", CLIENT_ID)])
    .send()
    .await
    .map_err(|_| UNAVAILABLE)?;
    if !response.status().is_success() {
        return Err(UNAVAILABLE);
    }
    let auth: DeviceAuthorization = response.json().await.map_err(|_| UNAVAILABLE)?;
    let verify_url = validate_verification_url(&auth.verification_uri_complete)?;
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
    let mut interval_secs = auth.interval.unwrap_or(5).clamp(1, 30);
    let expires_in = auth.expires_in.unwrap_or(300).min(300);
    let deadline = oauth_common::now_secs().saturating_add(expires_in);

    while oauth_common::now_secs() < deadline {
        match oauth_common::sleep_for_poll(&mut browser, Duration::from_secs(interval_secs)).await {
            PollSleepOutcome::Elapsed => match poll_once(&http, &device_id, &auth.device_code).await? {
                PollResult::Ready(creds) => return Ok(creds),
                PollResult::Pending => {}
                PollResult::SlowDown => {
                    interval_secs = interval_secs.saturating_add(5).min(30);
                }
            },
            PollSleepOutcome::BrowserDismissed => {
                if let Ok(PollResult::Ready(creds)) =
                    poll_once(&http, &device_id, &auth.device_code).await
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

async fn refresh_credentials(http: &Client, creds: &Credentials) -> Result<Credentials, KimiErr> {
    if creds.refresh_token.is_empty() {
        return Err(RECONNECT);
    }
    for attempt in 0..3_u64 {
        if attempt > 0 {
            tokio::time::sleep(Duration::from_secs(1 << (attempt - 1))).await;
        }
        let response = match with_kimi_headers(
            http.post(format!("{OAUTH_HOST}/api/oauth/token")),
            &creds.device_id,
        )
        .form(&[
            ("client_id", CLIENT_ID),
            ("grant_type", "refresh_token"),
            ("refresh_token", creds.refresh_token.as_str()),
        ])
        .send()
        .await
        {
            Ok(resp) => resp,
            Err(_) => continue,
        };
        let status = response.status().as_u16();
        if matches!(status, 400 | 401 | 403) {
            return Err(RECONNECT);
        }
        if matches!(status, 429 | 500 | 502 | 503 | 504) {
            continue;
        }
        if status != 200 {
            return Err(UNAVAILABLE);
        }
        let body: TokenResponse = response.json().await.map_err(|_| RECONNECT)?;
        let access_token = body
            .access_token
            .filter(|v| !v.is_empty())
            .ok_or(RECONNECT)?;
        let expires_in = body.expires_in.unwrap_or(3600).max(60);
        return Ok(Credentials {
            device_id: creds.device_id.clone(),
            access_token,
            refresh_token: body
                .refresh_token
                .filter(|v| !v.is_empty())
                .unwrap_or_else(|| creds.refresh_token.clone()),
            expires_at: oauth_common::now_secs().saturating_add(expires_in),
            expires_in,
        });
    }
    Err(UNAVAILABLE)
}

async fn resolve_credentials(
    app: &AppHandle,
    state: &KimiCliState,
    http: &Client,
    force_refresh: bool,
) -> Result<Credentials, KimiErr> {
    let _guard = state.account.lock().await;
    let entry = oauth_common::keyring_entry(app, KEYRING_SUFFIX, KEYRING_ACCOUNT)?;
    let creds: Credentials = oauth_common::load_secret(&entry)?.ok_or(RECONNECT)?;
    if creds.access_token.is_empty() {
        return Err(RECONNECT);
    }
    let threshold = refresh_threshold(creds.expires_in);
    let needs_refresh =
        force_refresh || oauth_common::now_secs().saturating_add(threshold) >= creds.expires_at;
    if needs_refresh {
        let refreshed = refresh_credentials(http, &creds).await?;
        oauth_common::save_secret(&entry, &refreshed)?;
        Ok(refreshed)
    } else {
        Ok(creds)
    }
}

fn verify_api_response(response: Response) -> Result<Response, KimiErr> {
    match response.status().as_u16() {
        200..=299 => Ok(response),
        401 | 403 => Err(RECONNECT),
        429 => Err(LIMIT),
        _ => Err(UNAVAILABLE),
    }
}

fn normalize_model_id(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("auto") {
        return None;
    }
    let stripped = trimmed.strip_prefix("kimi-code/").unwrap_or(trimmed);
    oauth_common::valid_model_id(stripped).then(|| stripped.to_owned())
}

async fn fetch_models(http: &Client, creds: &Credentials) -> Result<reqwest::Response, KimiErr> {
    with_kimi_headers(http.get(format!("{API_BASE}/models")), &creds.device_id)
        .bearer_auth(&creds.access_token)
        .header("Accept", "application/json")
        .send()
        .await
        .map_err(|_| UNAVAILABLE)
}

#[tauri::command]
pub async fn kimi_cli_account(
    action: String,
    events: Channel<String>,
    app: AppHandle,
    state: State<'_, KimiCliState>,
) -> Result<AccountStatus, KimiErr> {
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
            let existing: Option<Credentials> = oauth_common::load_secret(&entry)?;
            let device_id = existing
                .map(|c| c.device_id)
                .filter(|id| !id.is_empty())
                .unwrap_or_else(|| oauth_common::random_hex_16(UNAVAILABLE).unwrap_or_default());
            if device_id.is_empty() {
                return Err(UNAVAILABLE);
            }
            let (cancel, cancelled) = oneshot::channel();
            *state.login.lock().map_err(|_| UNAVAILABLE)? = Some(cancel);
            let result = tokio::select! {
                biased;
                _ = cancelled => Err(CANCELLED),
                res = sign_in(&app, device_id, &events) => res,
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

#[tauri::command]
pub async fn kimi_cli_models(
    app: AppHandle,
    state: State<'_, KimiCliState>,
) -> Result<Vec<String>, KimiErr> {
    let http = oauth_common::http_client(30, UNAVAILABLE)?;
    let creds = resolve_credentials(&app, &state, &http, false).await?;
    let mut response = fetch_models(&http, &creds).await?;
    if response.status().as_u16() == 401 {
        let refreshed = resolve_credentials(&app, &state, &http, true).await?;
        response = fetch_models(&http, &refreshed).await?;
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
pub async fn kimi_cli_response(
    app: AppHandle,
    state: State<'_, KimiCliState>,
    streams: State<'_, ChatGptState>,
    request_id: String,
    mut body: Value,
    events: Channel<ResponseEvent>,
) -> Result<(), KimiErr> {
    let requested = body
        .get("model")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let model = match normalize_model_id(requested) {
        Some(model) => model,
        None => kimi_cli_models(app.clone(), state.clone())
            .await
            .ok()
            .and_then(|list| list.into_iter().next())
            .unwrap_or_else(|| DEFAULT_MODEL.to_owned()),
    };
    let params = body.as_object_mut().ok_or(UNAVAILABLE)?;
    params.insert("model".into(), Value::String(model));
    params.insert("stream".into(), Value::Bool(true));

    chatgpt::relay_response(&streams, request_id, events, async {
        let http = oauth_common::http_client(180, UNAVAILABLE)?;
        let creds = resolve_credentials(&app, &state, &http, false).await?;
        let mut response = with_kimi_headers(
            http.post(format!("{API_BASE}/chat/completions")),
            &creds.device_id,
        )
        .bearer_auth(&creds.access_token)
        .header("Accept", "text/event-stream")
        .json(&body)
        .send()
        .await
        .map_err(|_| UNAVAILABLE)?;
        if response.status().as_u16() == 401 {
            let refreshed = resolve_credentials(&app, &state, &http, true).await?;
            response = with_kimi_headers(
                http.post(format!("{API_BASE}/chat/completions")),
                &refreshed.device_id,
            )
            .bearer_auth(&refreshed.access_token)
            .header("Accept", "text/event-stream")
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
    fn normalizes_legacy_and_current_kimi_model_ids() {
        assert_eq!(normalize_model_id("auto"), None);
        assert_eq!(normalize_model_id(""), None);
        assert_eq!(
            normalize_model_id("kimi-code/kimi-for-coding").as_deref(),
            Some("kimi-for-coding")
        );
        assert_eq!(
            normalize_model_id("kimi-for-coding").as_deref(),
            Some("kimi-for-coding")
        );
    }

    #[test]
    fn validates_kimi_verification_urls() {
        assert!(
            validate_verification_url("https://www.kimi.com/code/authorize_device?user_code=ABCD")
                .is_ok()
        );
        assert!(validate_verification_url("https://evil.example/authorize").is_err());
    }
}
