use crate::chatgpt::{self, ChatGptState, ResponseEvent};
use crate::oauth_common::{
    self, AccountActionErrors, AccountStatus, DevicePollStep, OAuthAccountState,
};
use reqwest::{Client, Response, Url};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::HashSet,
    sync::atomic::{AtomicU8, Ordering},
    time::Duration,
};
use tauri::{ipc::Channel, AppHandle, State};

type MistralErr = &'static str;

const UNAVAILABLE: MistralErr = "mistralCliUnavailable";
const RECONNECT: MistralErr = "mistralCliReconnect";
const CANCELLED: MistralErr = "mistralCliCancelled";
const BUSY: MistralErr = "mistralCliBusy";
const LIMIT: MistralErr = "mistralCliLimit";

const ERRORS: AccountActionErrors = AccountActionErrors {
    unavailable: UNAVAILABLE,
    cancelled: CANCELLED,
    busy: BUSY,
};

const CONSOLE_HOST: &str = "console.mistral.ai";
const CONSOLE_API_BASE: &str = "https://console.mistral.ai/api";
const API_BASE: &str = "https://api.mistral.ai/v1";
const DEFAULT_MODELS: &[&str] = &["mistral-large-4-0", "mistral-vibe-cli-latest"];
const KEYRING_SUFFIX: &str = "mistral";
const KEYRING_ACCOUNT: &str = "oauth-account";

#[derive(Default)]
pub struct MistralCliState(OAuthAccountState);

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
        Some(creds) => oauth_common::account_status(Some(&creds.api_key), creds.email.as_deref()),
        None => oauth_common::account_status(None, None),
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

async fn poll_once(http: &Client, poll_url: &Url) -> Result<DevicePollStep<String>, MistralErr> {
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
        "pending" => Ok(DevicePollStep::Pending),
        "completed" => {
            let token = payload
                .exchange_token
                .filter(|v| !v.is_empty())
                .ok_or(UNAVAILABLE)?;
            Ok(DevicePollStep::Ready(token))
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
    let consecutive_failures = AtomicU8::new(0);
    let exchange_token = oauth_common::poll_until_ready(
        &mut browser,
        Duration::from_secs(300),
        Duration::from_secs(3),
        Duration::from_secs(15),
        Duration::from_secs(3),
        CANCELLED,
        UNAVAILABLE,
        || {
            let http = &http;
            let poll_url = &poll_url;
            let failures = &consecutive_failures;
            async move {
                match poll_once(http, poll_url).await {
                    Ok(DevicePollStep::Pending) => {
                        failures.store(0, Ordering::Relaxed);
                        Ok(DevicePollStep::Pending)
                    }
                    Ok(step) => Ok(step),
                    Err(CANCELLED) => Err(CANCELLED),
                    Err(err) => {
                        if failures.fetch_add(1, Ordering::Relaxed) + 1 >= 3 {
                            Err(err)
                        } else {
                            Ok(DevicePollStep::Pending)
                        }
                    }
                }
            }
        },
    )
    .await?;
    exchange_for_api_key(&http, &process.process_id, &exchange_token, &verifier).await
}

async fn resolve_api_key(app: &AppHandle, state: &MistralCliState) -> Result<String, MistralErr> {
    let _guard = state.0.lock_account().await;
    let creds: Credentials =
        oauth_common::load_secret_async(app, KEYRING_SUFFIX, KEYRING_ACCOUNT)
            .await?
            .ok_or(RECONNECT)?;
    if creds.api_key.is_empty() {
        return Err(RECONNECT);
    }
    Ok(creds.api_key)
}

fn verify_api_response(response: Response) -> Result<Response, MistralErr> {
    oauth_common::verify_api_response(&response, RECONNECT, LIMIT, UNAVAILABLE)?;
    Ok(response)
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
    oauth_common::handle_account_action(
        action.as_str(),
        &app,
        &state.0,
        KEYRING_SUFFIX,
        KEYRING_ACCOUNT,
        ERRORS,
        status_from,
        |_| sign_in(&app, &events),
        |_| async {},
    )
    .await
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
    let mut remote: Vec<String> = oauth_common::parse_openai_model_ids(&payload)
        .into_iter()
        .filter(|id| is_chat_model(id) && seen.insert(id.clone()))
        .collect();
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
        || mistral_cli_models(app.clone(), state.clone()),
        DEFAULT_MODELS[0],
        UNAVAILABLE,
    )
    .await?;

    chatgpt::relay_response(&streams, request_id, events, async {
        let api_key = resolve_api_key(&app, &state).await?;
        let http = oauth_common::http_client(180, UNAVAILABLE)?;
        let verified = verify_api_response(
            http.post(format!("{API_BASE}/chat/completions"))
                .header("Accept", "text/event-stream")
                .bearer_auth(&api_key)
                .json(&body)
                .send()
                .await
                .map_err(|_| UNAVAILABLE)?,
        );
        if matches!(verified, Err(RECONNECT)) {
            state.0.invalidate_default_model_cache();
        }
        verified
    })
    .await
}
