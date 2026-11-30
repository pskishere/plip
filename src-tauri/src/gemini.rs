#[cfg(target_os = "android")]
use crate::apple_account::android_google;
#[cfg(desktop)]
use crate::apple_account::desktop::google;
#[cfg(target_os = "ios")]
use crate::apple_account::ios_google;
use crate::chatgpt::{self, ChatGptState, ResponseEvent};
use keyring::{Entry, Error as KeyringError};
use reqwest::{Client, Response};
use serde::{Deserialize, Serialize};
use serde_json::Value;
#[cfg(not(target_os = "android"))]
use std::time::{SystemTime, UNIX_EPOCH};
use std::{collections::BTreeSet, sync::Mutex, time::Duration};
use tauri::{ipc::Channel, AppHandle, State};
use tokio::sync::{oneshot, Mutex as AsyncMutex};

#[cfg(not(target_os = "android"))]
const SCOPE: &str = "https://www.googleapis.com/auth/cloud-platform";
const HOST: &str = "https://aiplatform.googleapis.com";
const FAILED: &str = "geminiUnavailable";
const DISCONNECTED: &str = "geminiReconnect";

#[derive(Default)]
pub struct GeminiState {
    account: AsyncMutex<()>,
    login: Mutex<Option<oneshot::Sender<()>>>,
}

#[cfg(desktop)]
type Token = google::Token;
#[cfg(target_os = "ios")]
type Token = ios_google::GeminiToken;

#[cfg(not(target_os = "android"))]
#[derive(Serialize, Deserialize)]
struct Credentials {
    access: String,
    refresh: String,
    expires: u64,
}

#[derive(Serialize)]
pub struct Status {
    connected: bool,
    email: Option<String>,
}

fn project() -> Option<&'static str> {
    #[cfg(desktop)]
    client()?;
    option_env!("PLIP_GEMINI_PROJECT").filter(|project| valid_project(project))
}

#[cfg(desktop)]
fn client() -> Option<(&'static str, &'static str)> {
    let id = option_env!("PLIP_GEMINI_CLIENT_ID")
        .filter(|id| id.ends_with(".apps.googleusercontent.com"))?;
    let secret = option_env!("PLIP_GEMINI_CLIENT_SECRET").filter(|secret| !secret.is_empty())?;
    Some((id, secret))
}

fn valid_project(project: &str) -> bool {
    (6..=30).contains(&project.len())
        && project
            .as_bytes()
            .first()
            .is_some_and(|b| b.is_ascii_lowercase())
        && !project.ends_with('-')
        && project
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

fn entry(app: &AppHandle) -> Result<Entry, &'static str> {
    let project = project().ok_or(FAILED)?;
    #[cfg(target_os = "android")]
    {
        let _ = app;
        android_google::gemini_credential(project)
    }
    #[cfg(not(target_os = "android"))]
    Entry::new(&format!("{}.gemini", app.config().identifier), project)
        .map_err(|_| "chatgptStorageUnavailable")
}

#[cfg(not(target_os = "android"))]
fn read(entry: &Entry) -> Result<Option<Credentials>, &'static str> {
    match entry.get_secret() {
        Ok(value) => serde_json::from_slice(&value)
            .map(Some)
            .map_err(|_| "chatgptStorageUnavailable"),
        Err(KeyringError::NoEntry) => Ok(None),
        Err(_) => Err("chatgptStorageUnavailable"),
    }
}

#[cfg(target_os = "android")]
fn read(entry: &Entry) -> Result<Option<String>, &'static str> {
    match entry.get_password() {
        Ok(email) => Ok(Some(email)),
        Err(KeyringError::NoEntry) => Ok(None),
        Err(_) => Err("chatgptStorageUnavailable"),
    }
}

#[cfg(not(target_os = "android"))]
fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

#[cfg(not(target_os = "android"))]
fn save(
    entry: &Entry,
    token: Token,
    previous: Option<String>,
) -> Result<Credentials, &'static str> {
    if !token.scope.as_deref().map_or(previous.is_some(), |scope| {
        scope.split_ascii_whitespace().any(|value| value == SCOPE)
    }) {
        return Err("geminiPermissionRequired");
    }
    let refresh = token
        .refresh_token
        .or(previous)
        .filter(|value| !value.is_empty())
        .ok_or(DISCONNECTED)?;
    let expires = token
        .expires_in
        .filter(|seconds| *seconds > 0)
        .ok_or(DISCONNECTED)?;
    if token.access_token.is_empty() {
        return Err(DISCONNECTED);
    }
    let credential = Credentials {
        access: token.access_token,
        refresh,
        expires: now().saturating_add(expires),
    };
    let bytes = serde_json::to_vec(&credential).map_err(|_| "chatgptStorageUnavailable")?;
    entry
        .set_secret(&bytes)
        .map_err(|_| "chatgptStorageUnavailable")?;
    Ok(credential)
}

fn http() -> Result<Client, &'static str> {
    Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(12))
        .timeout(Duration::from_secs(180))
        .build()
        .map_err(|_| FAILED)
}

#[tauri::command]
pub fn gemini_configured() -> bool {
    project().is_some()
}

#[tauri::command]
pub async fn gemini_account(
    app: AppHandle,
    state: State<'_, GeminiState>,
    action: String,
) -> Result<Status, &'static str> {
    let entry = entry(&app)?;
    match action.as_str() {
        "status" => {}
        "cancel" => {
            if let Some(cancel) = state.login.lock().map_err(|_| FAILED)?.take() {
                let _ = cancel.send(());
            }
        }
        "connect" => {
            let _guard = state.account.try_lock().map_err(|_| "geminiBusy")?;
            let (cancel, cancelled) = oneshot::channel();
            *state.login.lock().map_err(|_| FAILED)? = Some(cancel);
            let result = tokio::select! {
                biased;
                _ = cancelled => {
                    #[cfg(target_os = "ios")]
                    ios_google::cancel_gemini();
                    #[cfg(target_os = "android")]
                    android_google::cancel_gemini(&app).await;
                    Err("geminiCancelled")
                },
                credential = authorize(&app) => credential,
            };
            state.login.lock().map_err(|_| FAILED)?.take();
            #[cfg(not(target_os = "android"))]
            save(&entry, result?, None)?;
            #[cfg(target_os = "android")]
            entry
                .set_password(&result?)
                .map_err(|_| "chatgptStorageUnavailable")?;
        }
        "disconnect" => {
            let _guard = state.account.try_lock().map_err(|_| "geminiBusy")?;
            if let Some(credential) = read(&entry)? {
                entry
                    .delete_credential()
                    .map_err(|_| "chatgptStorageUnavailable")?;
                #[cfg(not(target_os = "android"))]
                revoke(credential).await?;
                #[cfg(target_os = "android")]
                android_google::revoke_gemini(&app, &credential).await?;
            }
        }
        _ => return Err(FAILED),
    }
    let credential = read(&entry)?;
    Ok(Status {
        connected: credential.is_some(),
        #[cfg(not(target_os = "android"))]
        email: None,
        #[cfg(target_os = "android")]
        email: credential,
    })
}

#[cfg(desktop)]
async fn authorize(app: &AppHandle) -> Result<Token, &'static str> {
    let (id, secret) = client().ok_or(FAILED)?;
    google::authorize(app, id, secret, SCOPE, true)
        .await
        .map_err(|error| {
            if error == "cancelled" {
                "geminiCancelled"
            } else {
                FAILED
            }
        })
}

#[cfg(target_os = "ios")]
async fn authorize(_app: &AppHandle) -> Result<Token, &'static str> {
    ios_google::gemini_token(None).await
}

#[cfg(target_os = "android")]
async fn authorize(app: &AppHandle) -> Result<String, &'static str> {
    #[derive(Deserialize)]
    struct GoogleAccount {
        email: String,
        email_verified: bool,
    }
    let token = android_google::gemini_token(app, None).await?;
    let account: GoogleAccount = verify(
        http()?
            .get("https://openidconnect.googleapis.com/v1/userinfo")
            .bearer_auth(token)
            .send()
            .await
            .map_err(|_| FAILED)?,
    )?
    .json()
    .await
    .map_err(|_| FAILED)?;
    if !account.email_verified || account.email.len() > 254 || !account.email.contains('@') {
        return Err("geminiPermissionRequired");
    }
    Ok(account.email)
}

#[cfg(not(target_os = "android"))]
async fn revoke(credential: Credentials) -> Result<(), &'static str> {
    http()?
        .post("https://oauth2.googleapis.com/revoke")
        .form(&[("token", credential.refresh)])
        .send()
        .await
        .and_then(|r| r.error_for_status())
        .map_err(|_| "geminiRevocationUnconfirmed")?;
    Ok(())
}

async fn access(
    app: &AppHandle,
    state: &GeminiState,
    _http: &Client,
) -> Result<String, &'static str> {
    let _guard = state.account.lock().await;
    let entry = entry(app)?;
    let stored = read(&entry)?.ok_or(DISCONNECTED)?;
    #[cfg(target_os = "android")]
    return android_google::gemini_token(app, Some(&stored)).await;
    #[cfg(not(target_os = "android"))]
    {
        if stored.expires > now().saturating_add(45) {
            return Ok(stored.access);
        }
        #[cfg(desktop)]
        let refreshed = refresh(_http, &stored.refresh).await?;
        #[cfg(target_os = "ios")]
        let refreshed = ios_google::gemini_token(Some(&stored.refresh)).await?;
        Ok(save(&entry, refreshed, Some(stored.refresh))?.access)
    }
}

#[cfg(desktop)]
async fn refresh(http: &Client, refresh_token: &str) -> Result<Token, &'static str> {
    let (id, secret) = client().ok_or(FAILED)?;
    let refreshed = http
        .post("https://oauth2.googleapis.com/token")
        .form(&[
            ("grant_type", "refresh_token"),
            ("client_id", id),
            ("client_secret", secret),
            ("refresh_token", refresh_token),
        ])
        .send()
        .await
        .map_err(|_| FAILED)?;
    if !refreshed.status().is_success() {
        return Err(if refreshed.status().is_client_error() {
            DISCONNECTED
        } else {
            FAILED
        });
    }
    refreshed.json().await.map_err(|_| FAILED)
}

fn verify(response: Response) -> Result<Response, &'static str> {
    match response.status().as_u16() {
        200 => Ok(response),
        401 => Err(DISCONNECTED),
        403 => Err("geminiPermissionRequired"),
        429 => Err("geminiLimit"),
        _ => Err(FAILED),
    }
}

fn compatible_model(model: &str) -> bool {
    model.strip_prefix("gemini-").is_some_and(|id| {
        !id.is_empty()
            && id
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'-' | b'.'))
            && !["embedding", "image", "tts", "live", "robotics"]
                .iter()
                .any(|part| id.contains(part))
    })
}

#[tauri::command]
pub async fn gemini_models(
    app: AppHandle,
    state: State<'_, GeminiState>,
) -> Result<Vec<String>, &'static str> {
    #[derive(Deserialize)]
    struct Model {
        name: String,
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Catalog {
        #[serde(default)]
        publisher_models: Vec<Model>,
        next_page_token: Option<String>,
    }
    let project = project().ok_or(FAILED)?;
    let http = http()?;
    let token = access(&app, &state, &http).await?;
    let mut names = BTreeSet::new();
    let mut page = String::new();
    for _ in 0..8 {
        let catalog: Catalog = verify(
            http.get(format!("{HOST}/v1beta1/publishers/google/models"))
                .header("x-goog-user-project", project)
                .bearer_auth(&token)
                .query(&[("pageSize", "100"), ("pageToken", &page)])
                .send()
                .await
                .map_err(|_| FAILED)?,
        )?
        .json()
        .await
        .map_err(|_| FAILED)?;
        for model in catalog.publisher_models {
            if let Some(id) = model.name.strip_prefix("publishers/google/models/") {
                if compatible_model(id) {
                    names.insert(id.to_string());
                }
            }
        }
        match catalog
            .next_page_token
            .filter(|next| !next.is_empty() && *next != page)
        {
            Some(next) => page = next,
            None => break,
        }
    }
    Ok(names.into_iter().rev().collect())
}

#[tauri::command]
pub async fn gemini_response(
    app: AppHandle,
    state: State<'_, GeminiState>,
    streams: State<'_, ChatGptState>,
    request_id: String,
    mut body: Value,
    events: Channel<ResponseEvent>,
) -> Result<(), &'static str> {
    let project = project().ok_or(FAILED)?;
    let model = body.get("model").and_then(Value::as_str).ok_or(FAILED)?;
    let model = model.strip_prefix("google/").unwrap_or(model);
    if !compatible_model(model) || model.len() > 100 {
        return Err(FAILED);
    }
    body["model"] = Value::String(format!("google/{model}"));
    body["stream"] = Value::Bool(true);
    chatgpt::relay_response(&streams, request_id, events, async {
        let http = http()?;
        let token = access(&app, &state, &http).await?;
        verify(
            http.post(format!(
                "{HOST}/v1/projects/{project}/locations/global/endpoints/openapi/chat/completions"
            ))
            .bearer_auth(token)
            .header("x-goog-user-project", project)
            .header("accept", "text/event-stream")
            .json(&body)
            .send()
            .await
            .map_err(|_| FAILED)?,
        )
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn permits_only_gemini_chat_models_and_plain_project_ids() {
        assert!(valid_project("plip-agent-123"));
        assert!(!valid_project("plip-agent/locations"));
        assert!(!valid_project("PlipAgent"));
        assert!(compatible_model("gemini-3.8-flash"));
        assert!(!compatible_model("gemini-embedding-001"));
        assert!(!compatible_model("gemini-3.8-image"));
        assert!(!compatible_model("gemini-3.8/extra"));
    }
}
