//! The Google sign-in.
//!
//! Runs a PKCE OAuth flow through the shared loopback callback server.

use crate::loopback::{extract_auth_code, LoopbackHostStyle, LoopbackServer, CALLBACK_PATH};
use crate::oauth_common::{
    http_client, open_auth_browser, pkce_pair, random_b64url, wait_with_auth_browser, LOGIN_TIMEOUT,
};
use reqwest::Url;
use serde::Deserialize;
use tauri::AppHandle;

const FAILED: &str = "googleSignInFailed";

#[derive(Deserialize)]
pub(crate) struct Token {
    pub access_token: String,
    pub refresh_token: Option<String>,
    pub expires_in: Option<u64>,
    pub scope: Option<String>,
}

/// Run the sign-in and hand back the token.
pub(crate) async fn authorize(
    app: &AppHandle,
    client_id: &str,
    client_secret: &str,
    scope: &str,
) -> Result<Token, &'static str> {
    let server = LoopbackServer::bind(CALLBACK_PATH, LoopbackHostStyle::Ipv4Only, FAILED).await?;
    let redirect = server.redirect_url().to_string();
    let state = random_b64url(32, FAILED)?;
    let (verifier, challenge) = pkce_pair(32, FAILED)?;
    let mut authorization =
        Url::parse("https://accounts.google.com/o/oauth2/v2/auth").map_err(|_| FAILED)?;
    authorization.query_pairs_mut().extend_pairs([
        ("client_id", client_id),
        ("redirect_uri", redirect.as_str()),
        ("response_type", "code"),
        ("scope", scope),
        ("state", &state),
        ("code_challenge", &challenge),
        ("code_challenge_method", "S256"),
        ("access_type", "offline"),
        ("prompt", "consent"),
    ]);
    let mut browser = open_auth_browser(app, &authorization, FAILED, FAILED)?;
    let code = wait_with_auth_browser(
        &mut browser,
        server.wait_for_callback(LOGIN_TIMEOUT, &state, FAILED, FAILED, |url| {
            extract_auth_code(url, "cancelled", "cancelled")
        }),
        "cancelled",
        FAILED,
    )
    .await?;
    browser.close();

    let form = [
        ("client_id", client_id),
        ("client_secret", client_secret),
        ("code", &code),
        ("code_verifier", &verifier),
        ("redirect_uri", redirect.as_str()),
        ("grant_type", "authorization_code"),
    ];
    let http = http_client(12, FAILED)?;
    http.post("https://oauth2.googleapis.com/token")
        .form(&form)
        .send()
        .await
        .and_then(|response| response.error_for_status())
        .map_err(|_| FAILED)?
        .json::<Token>()
        .await
        .map_err(|_| FAILED)
}
