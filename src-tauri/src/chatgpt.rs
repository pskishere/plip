mod oauth;

use crate::oauth_common::{self, AccountStatus, OAuthAccountState};
use reqwest::{Client, Method, RequestBuilder, Response};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{collections::HashMap, sync::Mutex};
use tauri::{ipc::Channel, AppHandle, State};
use tokio::sync::oneshot;

const UNAVAILABLE: &str = "chatgptUnavailable";
const RECONNECT: &str = "chatgptReconnect";
const STORAGE: &str = "chatgptStorageUnavailable";
const KEYRING_SUFFIX: &str = "chatgpt";
const KEYRING_ACCOUNT: &str = "agent-account";

#[derive(Default)]
pub struct ChatGptState {
    auth: OAuthAccountState,
    requests: Mutex<HashMap<String, oneshot::Sender<()>>>,
}

#[derive(Clone, Serialize, Deserialize)]
struct Account {
    host_id: String,
    client_id: Option<String>,
    session: Option<Session>,
}

#[derive(Clone, Serialize, Deserialize)]
struct Session {
    subject: String,
    email: Option<String>,
    scope: String,
    access: String,
    refresh: String,
    expires_at: u64,
}

pub type Status = AccountStatus;

fn http() -> Result<Client, &'static str> {
    crate::http_client::no_redirect(12, 180).map_err(|_| UNAVAILABLE)
}

async fn load_account(app: &AppHandle) -> Result<Option<Account>, &'static str> {
    oauth_common::load_secret_async(app, KEYRING_SUFFIX, KEYRING_ACCOUNT)
        .await
        .map_err(|_| STORAGE)
}

async fn save_account(app: &AppHandle, account: &Account) -> Result<(), &'static str> {
    oauth_common::save_secret_async(app, KEYRING_SUFFIX, KEYRING_ACCOUNT, account.clone())
        .await
        .map_err(|_| STORAGE)
}

fn status(account: Option<&Account>) -> Status {
    let session = account.and_then(|account| account.session.as_ref());
    Status {
        connected: session.is_some(),
        email: session.and_then(|session| session.email.clone()),
    }
}

fn create_account() -> Account {
    Account {
        host_id: format!("urn:uuid:{}", uuid::Uuid::new_v4()),
        client_id: None,
        session: None,
    }
}

async fn sign_in(app: &AppHandle, account: Option<Account>) -> Result<Status, &'static str> {
    let http = http()?;
    let mut account = account.unwrap_or_else(create_account);
    save_account(app, &account).await?;
    let provider = oauth::discover(&http).await?;
    let (code, redirect, verifier, nonce) = oauth::authorize(
        app,
        &provider,
        &account.host_id,
        account.client_id.as_deref(),
    )
    .await?;
    account.client_id = Some(code.client_id.clone());
    save_account(app, &account).await?;
    let token = oauth::token(
        &http,
        &provider,
        &[
            ("grant_type", "authorization_code"),
            ("client_id", &code.client_id),
            ("code", &code.value),
            ("code_verifier", &verifier),
            ("redirect_uri", redirect.as_str()),
            ("resource", oauth::API),
        ],
    )
    .await?;
    let scope = token.scope.ok_or(RECONNECT)?;
    if !oauth::permits_inference(&scope) {
        return Err("chatgptPermissionRequired");
    }
    let identity = oauth::verify_identity(
        &http,
        &provider,
        token.id_token.as_deref().ok_or(RECONNECT)?,
        &code.client_id,
        Some(&nonce),
    )
    .await?;
    account.session = Some(Session {
        subject: identity.sub,
        email: identity.email,
        scope,
        access: token.access_token,
        refresh: token.refresh_token,
        expires_at: oauth::now().saturating_add(token.expires_in),
    });
    save_account(app, &account).await?;
    Ok(status(Some(&account)))
}

#[tauri::command]
pub async fn chatgpt_account(
    app: AppHandle,
    state: State<'_, ChatGptState>,
    action: String,
) -> Result<Status, &'static str> {
    if action == "cancel" {
        state.auth.cancel_login(UNAVAILABLE)?;
        return Ok(status(load_account(&app).await?.as_ref()));
    }
    if action == "status" {
        return Ok(status(load_account(&app).await?.as_ref()));
    }
    let _guard = state.auth.try_lock_account("chatgptBusy")?;
    let account = load_account(&app).await?;
    match action.as_str() {
        "connect" => {
            state
                .auth
                .run_cancellable_login(UNAVAILABLE, "chatgptCancelled", sign_in(&app, account))
                .await
        }
        "disconnect" => {
            if let Some(mut account) = account {
                let session = account.session.take();
                save_account(&app, &account).await?;
                if let (Some(session), Some(client)) = (session, account.client_id.as_deref()) {
                    let http = http()?;
                    let endpoint = oauth::discover(&http)
                        .await
                        .ok()
                        .and_then(|provider| provider.revocation_endpoint);
                    let Some(endpoint) = endpoint else {
                        return Err("chatgptRevocationUnconfirmed");
                    };
                    http.post(endpoint)
                        .form(&[
                            ("token", session.refresh.as_str()),
                            ("token_type_hint", "refresh_token"),
                            ("client_id", client),
                        ])
                        .send()
                        .await
                        .and_then(|r| r.error_for_status())
                        .map_err(|_| "chatgptRevocationUnconfirmed")?;
                }
            }
            Ok(status(None))
        }
        _ => Err(UNAVAILABLE),
    }
}

async fn access_token(
    app: &AppHandle,
    state: &ChatGptState,
    http: &Client,
    force_refresh: bool,
) -> Result<String, &'static str> {
    let _guard = state.auth.lock_account().await;
    let mut account = load_account(app).await?.ok_or(RECONNECT)?;
    let session = account.session.as_mut().ok_or(RECONNECT)?;
    if !oauth::permits_inference(&session.scope) {
        return Err("chatgptPermissionRequired");
    }
    if !force_refresh && session.expires_at > oauth::now().saturating_add(60) {
        return Ok(session.access.clone());
    }
    let client = account.client_id.as_deref().ok_or(RECONNECT)?;
    let provider = oauth::discover(http).await?;
    let token = oauth::token(
        http,
        &provider,
        &[
            ("grant_type", "refresh_token"),
            ("client_id", client),
            ("refresh_token", &session.refresh),
            ("resource", oauth::API),
        ],
    )
    .await?;
    let scope = token.scope.unwrap_or_else(|| session.scope.clone());
    if !oauth::permits_inference(&scope) {
        return Err("chatgptPermissionRequired");
    }
    if let Some(id_token) = token.id_token {
        let identity = oauth::verify_identity(http, &provider, &id_token, client, None).await?;
        if identity.sub != session.subject {
            return Err(RECONNECT);
        }
        session.email = identity.email.or_else(|| session.email.take());
    }
    session.scope = scope;
    session.expires_at = oauth::now().saturating_add(token.expires_in);
    session.access = token.access_token;
    session.refresh = token.refresh_token;
    let access = session.access.clone();
    save_account(app, &account).await?;
    Ok(access)
}

async fn request(
    app: &AppHandle,
    state: &ChatGptState,
    method: Method,
    path: &str,
    configure: impl Fn(RequestBuilder) -> RequestBuilder,
) -> Result<Response, &'static str> {
    let http = http()?;
    let url = format!("{}{path}", oauth::API);
    let response = oauth_common::send_with_auth_retry(
        &[401],
        |force| access_token(app, state, &http, force),
        |token| {
            let req = configure(http.request(method.clone(), &url)).bearer_auth(token);
            async move { req.send().await.map_err(|_| UNAVAILABLE) }
        },
    )
    .await?;
    match response.status().as_u16() {
        200 => Ok(response),
        401 => Err(RECONNECT),
        403 => Err("chatgptPermissionRequired"),
        429 => Err("chatgptLimit"),
        _ => Err(UNAVAILABLE),
    }
}

#[tauri::command]
pub async fn chatgpt_models(
    app: AppHandle,
    state: State<'_, ChatGptState>,
) -> Result<Vec<String>, &'static str> {
    #[derive(Deserialize)]
    struct Model {
        slug: String,
        visibility: String,
    }
    #[derive(Deserialize)]
    struct Catalog {
        models: Vec<Model>,
    }
    let catalog: Catalog = request(&app, &state, Method::GET, "/models", |r| {
        r.header("accept", "application/json")
    })
    .await?
    .json()
    .await
    .map_err(|_| UNAVAILABLE)?;
    Ok(catalog
        .models
        .into_iter()
        .filter(|model| {
            model.visibility == "list" && !model.slug.trim().is_empty() && model.slug.len() <= 200
        })
        .map(|model| model.slug)
        .collect())
}

#[derive(Serialize)]
#[serde(tag = "type", content = "data", rename_all = "camelCase")]
pub enum ResponseEvent {
    Start,
    Chunk(Vec<u8>),
    End,
}

#[tauri::command]
pub async fn chatgpt_response(
    app: AppHandle,
    state: State<'_, ChatGptState>,
    request_id: String,
    mut body: Value,
    events: Channel<ResponseEvent>,
) -> Result<(), &'static str> {
    let params = body.as_object_mut().ok_or(UNAVAILABLE)?;
    params.insert("store".into(), Value::Bool(false));
    params.insert("stream".into(), Value::Bool(true));
    relay_response(
        &state,
        request_id,
        events,
        request(&app, &state, Method::POST, "/responses", |r| {
            r.header("accept", "text/event-stream").json(&body)
        }),
    )
    .await
}

struct RequestSlotGuard<'a> {
    state: &'a ChatGptState,
    request_id: String,
}

impl Drop for RequestSlotGuard<'_> {
    fn drop(&mut self) {
        if let Ok(mut requests) = self.state.requests.lock() {
            requests.remove(&self.request_id);
        }
    }
}

pub(crate) async fn relay_response(
    state: &ChatGptState,
    request_id: String,
    events: Channel<ResponseEvent>,
    http_request: impl std::future::Future<Output = Result<Response, &'static str>>,
) -> Result<(), &'static str> {
    let (cancel, cancelled) = oneshot::channel();
    {
        let mut requests = state.requests.lock().map_err(|_| UNAVAILABLE)?;
        if requests.contains_key(&request_id) || requests.len() >= 8 || request_id.len() > 64 {
            return Err(UNAVAILABLE);
        }
        requests.insert(request_id.clone(), cancel);
    }
    let _slot_guard = RequestSlotGuard {
        state,
        request_id: request_id.clone(),
    };
    tokio::select! {
        result = async {
            let mut response = http_request.await?;
            events.send(ResponseEvent::Start).map_err(|_| UNAVAILABLE)?;
            let mut total = 0;
            while let Some(chunk) = response.chunk().await.map_err(|_| UNAVAILABLE)? {
                total += chunk.len();
                if total > 32 * 1024 * 1024 { return Err(UNAVAILABLE); }
                for part in chunk.chunks(16 * 1024) {
                    events.send(ResponseEvent::Chunk(part.to_vec())).map_err(|_| UNAVAILABLE)?;
                }
            }
            events.send(ResponseEvent::End).map_err(|_| UNAVAILABLE)
        } => result,
        _ = cancelled => Err("chatgptCancelled"),
    }
}

#[tauri::command]
pub fn chatgpt_cancel_response(state: State<'_, ChatGptState>, request_id: String) {
    if let Ok(mut requests) = state.requests.lock() {
        if let Some(cancel) = requests.remove(&request_id) {
            let _ = cancel.send(());
        }
    }
}
