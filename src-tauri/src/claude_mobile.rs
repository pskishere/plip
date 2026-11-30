use crate::apple_account::{hosted, local};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use reqwest::{Client, Method, Url};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{sync::Mutex, time::Duration};
use tauri::{AppHandle, State};
use tauri_plugin_opener::OpenerExt;
use tokio::sync::oneshot;

const UNAVAILABLE: &str = "claudeUnavailable";
const CANCELLED: &str = "claudeCancelled";

#[derive(Default)]
pub struct ClaudeMobileState {
    account: tokio::sync::Mutex<()>,
    login: Mutex<Option<oneshot::Sender<()>>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    connected: bool,
    email: Option<String>,
    enrollment_code: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Attempt {
    authorization_url: String,
    poll_token: String,
}

#[derive(Deserialize)]
#[serde(tag = "status", rename_all = "lowercase")]
enum AttemptStatus {
    Pending,
    Linked,
    Failed,
}

#[derive(Deserialize)]
struct Session {
    connected: bool,
    token: Option<String>,
}

struct Relay {
    origin: Url,
    client: Client,
}

impl Relay {
    fn new() -> Result<Self, &'static str> {
        let origin = hosted::origin().ok_or(UNAVAILABLE)?;
        let client = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(30))
            .build()
            .map_err(|_| UNAVAILABLE)?;
        Ok(Self { origin, client })
    }

    async fn request<T: DeserializeOwned>(
        &self,
        method: Method,
        name: &str,
        bearer: Option<&str>,
        body: Option<Value>,
    ) -> Result<T, &'static str> {
        let url = self
            .origin
            .join(&format!("api/claude-linked/{name}"))
            .map_err(|_| UNAVAILABLE)?;
        let mut request = self.client.request(method, url);
        if let Some(bearer) = bearer {
            request = request.bearer_auth(bearer);
        }
        if let Some(body) = body {
            request = request.json(&body);
        }
        let response = request.send().await.map_err(|_| UNAVAILABLE)?;
        if !response.status().is_success() {
            let status = response.status().as_u16();
            let error = response.json::<Value>().await.ok();
            return Err(
                match (
                    status,
                    error.as_ref().and_then(|body| body["error"].as_str()),
                ) {
                    (_, Some("enrollmentRequired")) => "claudeEnrollmentRequired",
                    (_, Some("authorizationInProgress")) => "claudeBusy",
                    (401, _) => "claudeReconnect",
                    (402 | 429, _) => "claudeLimit",
                    _ => UNAVAILABLE,
                },
            );
        }
        response.json().await.map_err(|_| UNAVAILABLE)
    }

    async fn session(&self, installation: &str) -> Result<Session, &'static str> {
        self.request(Method::POST, "session", Some(installation), None)
            .await
    }

    async fn login(&self, app: &AppHandle, installation: &str) -> Result<(), &'static str> {
        let attempt: Attempt = self
            .request(Method::POST, "start", Some(installation), None)
            .await?;
        let url = Url::parse(&attempt.authorization_url).map_err(|_| UNAVAILABLE)?;
        if url.origin() != self.origin.origin()
            || url.path() != "/api/claude-linked/authorize"
            || !url.username().is_empty()
            || url.password().is_some()
            || url.fragment().is_some()
        {
            return Err(UNAVAILABLE);
        }
        app.opener()
            .open_url(url.as_str(), None::<&str>)
            .map_err(|_| UNAVAILABLE)?;
        loop {
            tokio::time::sleep(Duration::from_secs(2)).await;
            match self
                .request(Method::POST, "status", Some(&attempt.poll_token), None)
                .await?
            {
                AttemptStatus::Pending => {}
                AttemptStatus::Linked => return Ok(()),
                AttemptStatus::Failed => return Err(UNAVAILABLE),
            }
        }
    }
}

fn installation(create: bool) -> Result<Option<String>, &'static str> {
    static LOCK: Mutex<()> = Mutex::new(());
    let _guard = LOCK.lock().map_err(|_| UNAVAILABLE)?;
    let entry = local::credential("claude-linked-billing").map_err(|_| UNAVAILABLE)?;
    let existing = local::read(&entry).map_err(|_| UNAVAILABLE)?;
    if existing.is_some() || !create {
        return Ok(existing);
    }
    let mut secret = [0_u8; 32];
    getrandom::fill(&mut secret).map_err(|_| UNAVAILABLE)?;
    let bearer = URL_SAFE_NO_PAD.encode(secret);
    entry.set_password(&bearer).map_err(|_| UNAVAILABLE)?;
    Ok(Some(bearer))
}

fn status(connected: bool, installation: Option<&str>) -> Status {
    Status {
        connected,
        email: None,
        enrollment_code: installation
            .filter(|_| !connected)
            .map(|id| URL_SAFE_NO_PAD.encode(Sha256::digest(id.as_bytes()))),
    }
}

#[tauri::command]
pub async fn claude_mobile_configured() -> bool {
    let Ok(relay) = Relay::new() else {
        return false;
    };
    relay
        .request::<Value>(Method::GET, "configured", None, None)
        .await
        .is_ok_and(|result| result["configured"] == true)
}

#[tauri::command]
pub async fn claude_mobile_account(
    app: AppHandle,
    state: State<'_, ClaudeMobileState>,
    action: String,
) -> Result<Status, &'static str> {
    if action == "cancel" {
        if let Some(sender) = state.login.lock().map_err(|_| UNAVAILABLE)?.take() {
            let _ = sender.send(());
        }
        return Ok(status(false, None));
    }
    let Some(installation) = installation(action == "connect")? else {
        return Ok(status(false, None));
    };
    let relay = Relay::new()?;
    match action.as_str() {
        "status" => Ok(status(
            relay.session(&installation).await?.connected,
            Some(&installation),
        )),
        "connect" => {
            let _guard = state.account.try_lock().map_err(|_| "claudeBusy")?;
            let (sender, receiver) = oneshot::channel();
            *state.login.lock().map_err(|_| UNAVAILABLE)? = Some(sender);
            let result = tokio::select! {
                biased;
                _ = receiver => Err(CANCELLED),
                result = tokio::time::timeout(Duration::from_secs(300), relay.login(&app, &installation)) => {
                    result.unwrap_or(Err(UNAVAILABLE))
                }
            };
            // Keep the attempt locked until the server has discarded it.
            if result.is_err() {
                let _ = relay
                    .request::<Value>(Method::POST, "cancel", Some(&installation), None)
                    .await;
            }
            state.login.lock().map_err(|_| UNAVAILABLE)?.take();
            result?;
            Ok(status(
                relay.session(&installation).await?.connected,
                Some(&installation),
            ))
        }
        "disconnect" => {
            let _guard = state.account.try_lock().map_err(|_| "claudeBusy")?;
            relay
                .request::<Value>(Method::POST, "disconnect", Some(&installation), None)
                .await?;
            Ok(status(false, Some(&installation)))
        }
        _ => Err(UNAVAILABLE),
    }
}

async fn request_with_session(name: &str, body: Option<Value>) -> Result<Value, &'static str> {
    let relay = Relay::new()?;
    let id = installation(false)?.ok_or("claudeReconnect")?;
    let session = relay.session(&id).await?;
    let token = session
        .token
        .filter(|_| session.connected)
        .ok_or("claudeReconnect")?;
    relay.request(Method::POST, name, Some(&token), body).await
}

#[tauri::command]
pub async fn claude_mobile_models() -> Result<Vec<String>, &'static str> {
    let result = request_with_session("models", None).await?;
    Ok(result["data"]
        .as_array()
        .ok_or(UNAVAILABLE)?
        .iter()
        .filter_map(|model| model["id"].as_str().map(str::to_owned))
        .collect())
}

#[tauri::command]
pub async fn claude_mobile_chat(
    model: String,
    system: String,
    messages: Vec<Value>,
    tools: Vec<Value>,
) -> Result<Value, &'static str> {
    let mut body = json!({ "model": model, "max_tokens": 4096, "messages": messages });
    if !system.is_empty() {
        body["system"] = json!(system);
    }
    if !tools.is_empty() {
        body["tools"] = json!(tools);
    }
    request_with_session("chat", Some(body)).await
}
