use crate::loopback::{extract_auth_code, LoopbackHostStyle, LoopbackServer};
use crate::oauth_common::{
    self, AccountActionErrors, AccountStatus, OAuthAccountState,
};
use reqwest::{Client, Method, Url};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::time::Duration;
use tauri::{AppHandle, State};

type ClaudeErr = &'static str;

const UNAVAILABLE: ClaudeErr = "claudeUnavailable";
const RECONNECT: ClaudeErr = "claudeReconnect";
const CANCELLED: ClaudeErr = "claudeCancelled";
const BUSY: ClaudeErr = "claudeBusy";
const LIMIT: ClaudeErr = "claudeLimit";

const ERRORS: AccountActionErrors = AccountActionErrors {
    unavailable: UNAVAILABLE,
    cancelled: CANCELLED,
    busy: BUSY,
};

const CLIENT_ID: &str = "41077d10-94b8-4194-be48-d251e9eb21b4";
const CONSOLE_URL: &str = "https://platform.claude.com";
const API_BASE: &str = "https://api.anthropic.com";
const SCOPE: &str = "user:profile user:inference user:developer";
const BETA_USER_OAUTH: &str = "oauth-2025-04-20";
const ANTHROPIC_VERSION: &str = "2026-10-21";
const CALLBACK_PATH: &str = "/callback";
const REFRESH_THRESHOLD_SECS: u64 = 120;
const KEYRING_SUFFIX: &str = "claude";
const KEYRING_ACCOUNT: &str = "oauth-account";

#[derive(Default)]
pub struct ClaudeState(OAuthAccountState);

#[derive(Clone, Serialize, Deserialize)]
struct Credentials {
    access_token: String,
    refresh_token: String,
    expires_at: u64,
    email: Option<String>,
    workspace_id: Option<String>,
}

#[derive(Deserialize)]
struct TokenAccount {
    email_address: Option<String>,
}

#[derive(Deserialize)]
struct TokenWorkspace {
    id: Option<String>,
}

#[derive(Deserialize)]
struct TokenResponse {
    access_token: String,
    refresh_token: Option<String>,
    expires_in: Option<u64>,
    account: Option<TokenAccount>,
    workspace: Option<TokenWorkspace>,
}

fn status_from(creds: Option<&Credentials>) -> AccountStatus {
    match creds {
        Some(creds) => oauth_common::account_status(Some(&creds.access_token), creds.email.as_deref()),
        None => oauth_common::account_status(None, None),
    }
}

async fn exchange_code(
    http: &Client,
    code: &str,
    verifier: &str,
    redirect_uri: &str,
    state: &str,
) -> Result<Credentials, ClaudeErr> {
    let response = http
        .post(format!("{API_BASE}/v1/oauth/token"))
        .form(&[
            ("grant_type", "authorization_code"),
            ("code", code),
            ("code_verifier", verifier),
            ("client_id", CLIENT_ID),
            ("redirect_uri", redirect_uri),
            ("state", state),
        ])
        .send()
        .await
        .map_err(|_| UNAVAILABLE)?;
    if !response.status().is_success() {
        return Err(if response.status().is_client_error() {
            RECONNECT
        } else {
            UNAVAILABLE
        });
    }
    let token: TokenResponse = response.json().await.map_err(|_| RECONNECT)?;
    if token.access_token.is_empty() {
        return Err(RECONNECT);
    }
    let expires_in = token.expires_in.unwrap_or(3600).max(60);
    Ok(Credentials {
        access_token: token.access_token,
        refresh_token: token.refresh_token.unwrap_or_default(),
        expires_at: oauth_common::now_secs().saturating_add(expires_in),
        email: oauth_common::sanitize_email(
            token
                .account
                .as_ref()
                .and_then(|acc| acc.email_address.as_deref()),
        ),
        workspace_id: token
            .workspace
            .and_then(|ws| ws.id)
            .filter(|id| !id.trim().is_empty()),
    })
}

async fn refresh_credentials(http: &Client, creds: &Credentials) -> Result<Credentials, ClaudeErr> {
    if creds.refresh_token.is_empty() {
        return Err(RECONNECT);
    }
    let response = http
        .post(format!("{API_BASE}/v1/oauth/token"))
        .header("anthropic-beta", BETA_USER_OAUTH)
        .json(&json!({
            "grant_type": "refresh_token",
            "refresh_token": creds.refresh_token,
            "client_id": CLIENT_ID,
        }))
        .send()
        .await
        .map_err(|_| UNAVAILABLE)?;
    if !response.status().is_success() {
        return Err(if response.status().is_client_error() {
            RECONNECT
        } else {
            UNAVAILABLE
        });
    }
    let token: TokenResponse = response.json().await.map_err(|_| RECONNECT)?;
    if token.access_token.is_empty() {
        return Err(RECONNECT);
    }
    let expires_in = token.expires_in.unwrap_or(3600).max(60);
    Ok(Credentials {
        access_token: token.access_token,
        refresh_token: token
            .refresh_token
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| creds.refresh_token.clone()),
        expires_at: oauth_common::now_secs().saturating_add(expires_in),
        email: oauth_common::sanitize_email(
            token
                .account
                .as_ref()
                .and_then(|acc| acc.email_address.as_deref()),
        )
        .or_else(|| creds.email.clone()),
        workspace_id: token
            .workspace
            .and_then(|ws| ws.id)
            .filter(|id| !id.trim().is_empty())
            .or_else(|| creds.workspace_id.clone()),
    })
}

async fn revoke_tokens(creds: &Credentials) {
    let Ok(http) = oauth_common::http_client(6, UNAVAILABLE) else {
        return;
    };
    for (hint, token) in [
        ("refresh_token", creds.refresh_token.as_str()),
        ("access_token", creds.access_token.as_str()),
    ] {
        if token.is_empty() {
            continue;
        }
        let _ = http
            .post(format!("{API_BASE}/v1/oauth/token/revoke"))
            .json(&json!({
                "token": token,
                "token_type_hint": hint,
                "client_id": CLIENT_ID,
            }))
            .send()
            .await;
    }
}

async fn sign_in(app: &AppHandle) -> Result<Credentials, ClaudeErr> {
    let server =
        LoopbackServer::bind(CALLBACK_PATH, LoopbackHostStyle::LocalhostDualStack, UNAVAILABLE)
            .await?;
    let redirect = server.redirect_url().to_string();
    let (verifier, challenge) = oauth_common::pkce_pair(64, UNAVAILABLE)?;
    let state = oauth_common::random_b64url(32, UNAVAILABLE)?;

    let mut auth_url =
        Url::parse(&format!("{CONSOLE_URL}/oauth/authorize")).map_err(|_| UNAVAILABLE)?;
    auth_url.query_pairs_mut().extend_pairs([
        ("client_id", CLIENT_ID),
        ("redirect_uri", redirect.as_str()),
        ("response_type", "code"),
        ("scope", SCOPE),
        ("state", &state),
        ("code_challenge", &challenge),
        ("code_challenge_method", "S256"),
    ]);

    let mut browser = oauth_common::open_auth_browser(app, &auth_url, BUSY, UNAVAILABLE)?;
    let code = oauth_common::wait_with_auth_browser(
        &mut browser,
        server.wait_for_callback(
            Duration::from_secs(300),
            &state,
            UNAVAILABLE,
            CANCELLED,
            |url| extract_auth_code(url, CANCELLED, RECONNECT),
        ),
        CANCELLED,
        UNAVAILABLE,
    )
    .await?;
    browser.close();

    let http = oauth_common::http_client(30, UNAVAILABLE)?;
    exchange_code(&http, &code, &verifier, &redirect, &state).await
}

async fn resolve_credentials(
    app: &AppHandle,
    state: &ClaudeState,
    http: &Client,
    force_refresh: bool,
) -> Result<Credentials, ClaudeErr> {
    let _guard = state.0.lock_account().await;
    let creds: Credentials =
        oauth_common::load_secret_async(app, KEYRING_SUFFIX, KEYRING_ACCOUNT)
            .await?
            .ok_or(RECONNECT)?;
    if creds.access_token.is_empty() {
        return Err(RECONNECT);
    }
    let needs_refresh = force_refresh
        || oauth_common::now_secs().saturating_add(REFRESH_THRESHOLD_SECS) >= creds.expires_at;
    if needs_refresh {
        let refreshed = refresh_credentials(http, &creds).await?;
        oauth_common::save_secret_async(app, KEYRING_SUFFIX, KEYRING_ACCOUNT, refreshed.clone())
            .await?;
        Ok(refreshed)
    } else {
        Ok(creds)
    }
}

#[tauri::command]
pub async fn claude_account(
    action: String,
    app: AppHandle,
    state: State<'_, ClaudeState>,
) -> Result<AccountStatus, ClaudeErr> {
    oauth_common::handle_account_action(
        action.as_str(),
        &app,
        &state.0,
        KEYRING_SUFFIX,
        KEYRING_ACCOUNT,
        ERRORS,
        status_from,
        |_| sign_in(&app),
        |stored: Option<Credentials>| async move {
            if let Some(creds) = stored {
                revoke_tokens(&creds).await;
            }
        },
    )
    .await
}

async fn send_api(
    http: &Client,
    creds: &Credentials,
    method: Method,
    path: &str,
    body: Option<&Value>,
) -> Result<reqwest::Response, ClaudeErr> {
    let mut req = http
        .request(method, format!("{API_BASE}/v1/{path}"))
        .bearer_auth(&creds.access_token)
        .header("anthropic-version", ANTHROPIC_VERSION)
        .header("anthropic-beta", BETA_USER_OAUTH);
    if let Some(workspace_id) = creds.workspace_id.as_deref() {
        req = req.header("anthropic-workspace-id", workspace_id);
    }
    if let Some(body) = body {
        req = req.json(body);
    }
    req.send().await.map_err(|_| UNAVAILABLE)
}

async fn request(
    app: &AppHandle,
    state: &ClaudeState,
    method: Method,
    path: &str,
    body: Option<Value>,
) -> Result<Value, ClaudeErr> {
    let http = oauth_common::http_client(120, UNAVAILABLE)?;
    let response = oauth_common::send_with_auth_retry(
        &[401],
        |force| resolve_credentials(app, state, &http, force),
        |creds| {
            let http = &http;
            let method = method.clone();
            let body = body.as_ref();
            async move { send_api(http, &creds, method, path, body).await }
        },
    )
    .await?;
    oauth_common::verify_api_response(&response, RECONNECT, LIMIT, UNAVAILABLE)?;
    response.json().await.map_err(|_| UNAVAILABLE)
}

#[tauri::command]
pub async fn claude_models(
    app: AppHandle,
    state: State<'_, ClaudeState>,
) -> Result<Vec<String>, ClaudeErr> {
    let models = request(&app, &state, Method::GET, "models?limit=100", None).await?;
    Ok(models["data"]
        .as_array()
        .ok_or(UNAVAILABLE)?
        .iter()
        .filter_map(|model| model["id"].as_str().map(str::to_owned))
        .collect())
}

#[tauri::command]
pub async fn claude_chat(
    app: AppHandle,
    state: State<'_, ClaudeState>,
    model: String,
    system: String,
    messages: Vec<Value>,
    tools: Vec<Value>,
) -> Result<Value, ClaudeErr> {
    if !model.starts_with("claude-") || !oauth_common::valid_model_id(&model) || messages.is_empty()
    {
        return Err(UNAVAILABLE);
    }
    let mut body = json!({ "model": model, "max_tokens": 4096, "messages": messages });
    if !system.is_empty() {
        body["system"] = json!(system);
    }
    if !tools.is_empty() {
        body["tools"] = json!(tools);
    }
    request(&app, &state, Method::POST, "messages", Some(body)).await
}
