use crate::chatgpt::{self, ChatGptState, ResponseEvent};
use crate::oauth_common::{self, AccountStatus, PollSleepOutcome};
use reqwest::{Client, Response, Url};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{collections::HashSet, sync::Mutex, time::Duration};
use tauri::{ipc::Channel, AppHandle, State};
use tokio::sync::{oneshot, Mutex as AsyncMutex};

type MistralErr = &'static str;

const UNAVAILABLE: MistralErr = "mistralCliUnavailable";
const RECONNECT: MistralErr = "mistralCliReconnect";
const CANCELLED: MistralErr = "mistralCliCancelled";
const BUSY: MistralErr = "mistralCliBusy";
const LIMIT: MistralErr = "mistralCliLimit";

const CONSOLE_HOST: &str = "console.mistral.ai";
const CONSOLE_API_BASE: &str = "https://console.mistral.ai/api";
const API_BASE: &str = "https://api.mistral.ai/v1";
const DEFAULT_MODELS: &[&str] = &["mistral-large-4-0", "mistral-vibe-cli-latest"];
const KEYRING_SUFFIX: &str = "mistral";
const KEYRING_ACCOUNT: &str = "oauth-account";

#[derive(Default)]
pub struct MistralCliState {
    account: AsyncMutex<()>,
    login: Mutex<Option<oneshot::Sender<()>>>,
}

#[derive(Clone, Serialize, Deserialize)]
struct Credentials {
    api_key: String,
    email: Option<String>,
}

#[derive(Deserialize)]
struct CreateProcessPayload {
    process_id: String,
    sign_in_url: String,
    poll_url: String,
}

#[derive(Deserialize)]
struct PollPayload {
    status: String,
    exchange_token: Option<String>,
}

#[derive(Deserialize)]
struct ExchangePayload {
    api_key: Option<String>,
}

fn status_from(creds: Option<&Credentials>) -> AccountStatus {
    match creds {
        Some(creds) if !creds.api_key.is_empty() => AccountStatus {
            connected: true,
            email: creds.email.clone(),
        },
        _ => AccountStatus::disconnected(),
    }
}

fn validate_sign_in_url(raw: &str) -> Result<Url, MistralErr> {
    oauth_common::validate_https_url(raw, &[CONSOLE_HOST], UNAVAILABLE)
}

fn validate_poll_url(raw: &str) -> Result<Url, MistralErr> {
    let url = oauth_common::validate_https_url(raw, &[CONSOLE_HOST], UNAVAILABLE)?;
    if !url.path().starts_with("/api/") || url.path().contains("..") {
        return Err(UNAVAILABLE);
    }
    Ok(url)
}

fn valid_process_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

enum PollResult {
    Pending,
    Completed(String),
}

async fn poll_once(http: &Client, poll_url: &Url) -> Result<PollResult, MistralErr> {
    let response = http
        .get(poll_url.clone())
        .header("Accept", "application/json")
        .send()
        .await
        .map_err(|_| UNAVAILABLE)?;
    if response.status().as_u16() == 410 {
        return Err(CANCELLED);
    }
    if !response.status().is_success() {
        return Err(UNAVAILABLE);
    }
    let payload: PollPayload = response.json().await.map_err(|_| UNAVAILABLE)?;
    match payload.status.as_str() {
        "pending" => Ok(PollResult::Pending),
        "completed" => {
            let token = payload
                .exchange_token
                .filter(|v| !v.is_empty())
                .ok_or(UNAVAILABLE)?;
            Ok(PollResult::Completed(token))
        }
        "expired" | "denied" => Err(CANCELLED),
        _ => Err(UNAVAILABLE),
    }
}

async fn exchange_for_api_key(
    http: &Client,
    process_id: &str,
    exchange_token: &str,
    code_verifier: &str,
) -> Result<Credentials, MistralErr> {
    let response = http
        .post(format!("{CONSOLE_API_BASE}/vibe/sign-in/{process_id}/exchange"))
        .json(&json!({
            "exchange_token": exchange_token,
            "code_verifier": code_verifier,
        }))
        .send()
        .await
        .map_err(|_| UNAVAILABLE)?;
    if !response.status().is_success() {
        return Err(UNAVAILABLE);
    }
    let payload: ExchangePayload = response.json().await.map_err(|_| UNAVAILABLE)?;
    let api_key = payload
        .api_key
        .filter(|v| !v.trim().is_empty())
        .ok_or(UNAVAILABLE)?;
    Ok(Credentials {
        api_key,
        email: None,
    })
}

async fn sign_in(app: &AppHandle, events: &Channel<String>) -> Result<Credentials, MistralErr> {
    let http = oauth_common::http_client(30, UNAVAILABLE)?;
    let (verifier, challenge) = oauth_common::pkce_pair(32, UNAVAILABLE)?;
    let response = http
        .post(format!("{CONSOLE_API_BASE}/vibe/sign-in"))
        .json(&json!({
            "code_challenge": challenge,
            "code_challenge_method": "S256",
        }))
        .send()
        .await
        .map_err(|_| UNAVAILABLE)?;
    if !response.status().is_success() {
        return Err(UNAVAILABLE);
    }
    let process: CreateProcessPayload = response.json().await.map_err(|_| UNAVAILABLE)?;
    if !valid_process_id(&process.process_id) {
        return Err(UNAVAILABLE);
    }
    let sign_in_url = validate_sign_in_url(&process.sign_in_url)?;
    let poll_url = validate_poll_url(&process.poll_url)?;
    let _ = events.send(sign_in_url.as_str().to_owned());

    let mut browser = oauth_common::open_auth_browser(app, &sign_in_url, BUSY, UNAVAILABLE)?;
    let deadline = oauth_common::now_secs().saturating_add(300);
    let mut consecutive_failures = 0_u8;

    while oauth_common::now_secs() < deadline {
        match oauth_common::sleep_for_poll(&mut browser, Duration::from_secs(3)).await {
            PollSleepOutcome::Elapsed => match poll_once(&http, &poll_url).await {
                Ok(PollResult::Completed(token)) => {
                    drop(browser);
                    return exchange_for_api_key(&http, &process.process_id, &token, &verifier)
                        .await;
                }
                Ok(PollResult::Pending) => consecutive_failures = 0,
                Err(CANCELLED) => return Err(CANCELLED),
                Err(err) => {
                    consecutive_failures += 1;
                    if consecutive_failures >= 3 {
                        return Err(err);
                    }
                }
            },
            PollSleepOutcome::BrowserDismissed => {
                if let Ok(PollResult::Completed(token)) = poll_once(&http, &poll_url).await {
                    drop(browser);
                    return exchange_for_api_key(&http, &process.process_id, &token, &verifier)
                        .await;
                }
                return Err(CANCELLED);
            }
            PollSleepOutcome::BrowserUnavailable => return Err(UNAVAILABLE),
        }
    }
    Err(CANCELLED)
}

async fn resolve_api_key(
    app: &AppHandle,
    state: &MistralCliState,
) -> Result<String, MistralErr> {
    let _guard = state.account.lock().await;
    let entry = oauth_common::keyring_entry(app, KEYRING_SUFFIX, KEYRING_ACCOUNT)?;
    let creds: Credentials = oauth_common::load_secret(&entry)?.ok_or(RECONNECT)?;
    if creds.api_key.is_empty() {
        return Err(RECONNECT);
    }
    Ok(creds.api_key)
}

fn verify_api_response(response: Response) -> Result<Response, MistralErr> {
    match response.status().as_u16() {
        200..=299 => Ok(response),
        401 | 403 => Err(RECONNECT),
        429 => Err(LIMIT),
        _ => Err(UNAVAILABLE),
    }
}

fn is_chat_model(id: &str) -> bool {
    let lower = id.to_ascii_lowercase();
    oauth_common::valid_model_id(id)
        && !["embed", "moderation", "ocr", "voxtral"]
            .iter()
            .any(|blocked| lower.contains(blocked))
}

#[tauri::command]
pub async fn mistral_cli_account(
    action: String,
    events: Channel<String>,
    app: AppHandle,
    state: State<'_, MistralCliState>,
) -> Result<AccountStatus, MistralErr> {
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
            oauth_common::delete_secret(&entry)?;
            Ok(AccountStatus::disconnected())
        }
        _ => Err(UNAVAILABLE),
    }
}

#[tauri::command]
pub async fn mistral_cli_models(
    app: AppHandle,
    state: State<'_, MistralCliState>,
) -> Result<Vec<String>, MistralErr> {
    let api_key = resolve_api_key(&app, &state).await?;
    let http = oauth_common::http_client(30, UNAVAILABLE)?;
    let response = verify_api_response(
        http.get(format!("{API_BASE}/models"))
            .header("Accept", "application/json")
            .bearer_auth(&api_key)
            .send()
            .await
            .map_err(|_| UNAVAILABLE)?,
    )?;
    let payload: Value = response.json().await.map_err(|_| UNAVAILABLE)?;
    let mut seen = HashSet::new();
    let mut remote = Vec::new();
    for id in payload["data"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|item| item["id"].as_str())
        .filter(|id| is_chat_model(id))
    {
        if seen.insert(id.to_owned()) {
            remote.push(id.to_owned());
        }
    }
    let mut prioritized = Vec::new();
    for preferred in DEFAULT_MODELS {
        if let Some(pos) = remote.iter().position(|id| id == preferred) {
            prioritized.push(remote.remove(pos));
        }
    }
    prioritized.extend(remote);
    if prioritized.is_empty() {
        prioritized.extend(DEFAULT_MODELS.iter().map(|m| (*m).to_owned()));
    }
    Ok(prioritized)
}

#[tauri::command]
pub async fn mistral_cli_response(
    app: AppHandle,
    state: State<'_, MistralCliState>,
    streams: State<'_, ChatGptState>,
    request_id: String,
    mut body: Value,
    events: Channel<ResponseEvent>,
) -> Result<(), MistralErr> {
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
        mistral_cli_models(app.clone(), state.clone())
            .await
            .ok()
            .and_then(|list| list.into_iter().next())
            .unwrap_or_else(|| DEFAULT_MODELS[0].to_owned())
    };
    let params = body.as_object_mut().ok_or(UNAVAILABLE)?;
    params.insert("model".into(), Value::String(model));
    params.insert("stream".into(), Value::Bool(true));

    chatgpt::relay_response(&streams, request_id, events, async {
        let api_key = resolve_api_key(&app, &state).await?;
        let http = oauth_common::http_client(180, UNAVAILABLE)?;
        verify_api_response(
            http.post(format!("{API_BASE}/chat/completions"))
                .header("Accept", "text/event-stream")
                .bearer_auth(&api_key)
                .json(&body)
                .send()
                .await
                .map_err(|_| UNAVAILABLE)?,
        )
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_mistral_urls_and_models() {
        assert!(
            validate_sign_in_url("https://console.mistral.ai/codestral/cli/authenticate?process_id=123")
                .is_ok()
        );
        assert!(
            validate_poll_url("https://console.mistral.ai/api/vibe/sign-in/poll/token").is_ok()
        );
        assert!(validate_poll_url("https://console.mistral.ai/other/path").is_err());
        assert!(validate_poll_url("https://evil.example/api/vibe/sign-in/poll/token").is_err());
        assert!(is_chat_model("mistral-large-4-0"));
        assert!(!is_chat_model("mistral-embed"));
        assert!(!is_chat_model("mistral-ocr-latest"));
    }
}
