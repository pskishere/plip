use crate::loopback::{wait_for_code, CALLBACK_PATH};
use crate::oauth_common::{http_client, open_auth_browser, LOGIN_TIMEOUT};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use reqwest::Url;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use tauri::AppHandle;
use tokio::{net::TcpListener, time::timeout};

const CALLBACK_PORT: u16 = 42871;
const DEFAULT_APP_KEY: &str = "e8fct9p4h9paruc";
const FAILED: &str = "dropboxSignInFailed";

/// Where Dropbox exchanges and refreshes the tokens.
///
/// The OAuth endpoints of Dropbox do not live under the `/2` of the API.
pub(crate) const TOKEN_URL: &str = "https://api.dropboxapi.com/oauth2/token";

pub(crate) fn app_key() -> Option<String> {
    if let Some(key) = option_env!("PLIP_DROPBOX_APP_KEY").filter(|value| !value.is_empty()) {
        return Some(key.to_owned());
    }
    if let Ok(key) = std::env::var("PLIP_DROPBOX_APP_KEY") {
        let trimmed = key.trim();
        if !trimmed.is_empty() {
            return Some(trimmed.to_owned());
        }
    }
    Some(DEFAULT_APP_KEY.to_owned())
}

fn random_token() -> Result<String, &'static str> {
    let mut bytes = [0; 32];
    getrandom::fill(&mut bytes).map_err(|_| FAILED)?;
    Ok(URL_SAFE_NO_PAD.encode(bytes))
}

#[derive(Deserialize)]
pub(crate) struct DropboxToken {
    pub access_token: String,
    pub refresh_token: Option<String>,
    pub expires_in: Option<u64>,
    pub account_id: String,
}

/// Run the sign-in and hand back the token.
///
/// The sign-in asks for a refresh token, which is what a library sync needs:
/// the access token expires after four hours and the sync keeps running long
/// after that.
pub(crate) async fn authorize(app: &AppHandle) -> Result<DropboxToken, &'static str> {
    let client_id = app_key().ok_or("dropboxNotConfigured")?;
    let listener = TcpListener::bind(("127.0.0.1", CALLBACK_PORT))
        .await
        .map_err(|_| FAILED)?;
    let port = listener.local_addr().map_err(|_| FAILED)?.port();
    let redirect = format!("http://127.0.0.1:{port}{CALLBACK_PATH}");
    let state = random_token()?;
    let verifier = random_token()?;
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(&verifier));
    let mut authorization =
        Url::parse("https://www.dropbox.com/oauth2/authorize").map_err(|_| FAILED)?;
    authorization.query_pairs_mut().extend_pairs([
        ("client_id", client_id.as_str()),
        ("redirect_uri", &redirect),
        ("response_type", "code"),
        ("scope", "files.metadata.read files.content.read files.content.write"),
        ("token_access_type", "offline"),
        ("state", &state),
        ("code_challenge", &challenge),
        ("code_challenge_method", "S256"),
    ]);
    // The browser stays open until the sign-in is over.
    let _browser = open_auth_browser(app, &authorization, FAILED, FAILED)?;
    let code = timeout(LOGIN_TIMEOUT, wait_for_code(&listener, &redirect, &state, FAILED))
        .await
        .map_err(|_| FAILED)??;
    drop(listener);

    let form = [
        ("client_id", client_id.as_str()),
        ("code", &code),
        ("code_verifier", &verifier),
        ("redirect_uri", &redirect),
        ("grant_type", "authorization_code"),
    ];
    let http = http_client(12, FAILED)?;
    let token = http
        .post(TOKEN_URL)
        .form(&form)
        .send()
        .await
        .and_then(|response| response.error_for_status())
        .map_err(|_| FAILED)?
        .json::<DropboxToken>()
        .await
        .map_err(|_| FAILED)?;
    if token.account_id.is_empty() || token.account_id.len() > 255 {
        return Err(FAILED);
    }
    Ok(token)
}
