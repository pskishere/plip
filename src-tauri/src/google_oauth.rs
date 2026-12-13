#![cfg_attr(target_os = "ios", allow(dead_code))]

//! The Google sign-in.
//!
//! The Drive library sync needs a token it can call the Drive API with, so
//! the sign-in goes through a PKCE flow. The flow works on the desktop and on
//! a phone: the browser is the system one, or the in-app browser on Android,
//! and the answer comes back to the loopback server.

use crate::loopback::{wait_for_code, CALLBACK_PATH};
use crate::oauth_common::{
    http_client, open_auth_browser, pkce_pair, random_b64url, wait_with_auth_browser, LOGIN_TIMEOUT,
};
use reqwest::Url;
use serde::Deserialize;
use tauri::AppHandle;
use tokio::{net::TcpListener, time::timeout};

const FAILED: &str = "googleSignInFailed";

pub(crate) fn client_id() -> Option<&'static str> {
    option_env!("PLIP_GOOGLE_CLIENT_ID")
        .or(Some(
            "603228474633-73arq54ihho3vqu36pss1ktt0np7dru6.apps.googleusercontent.com",
        ))
        .filter(|value| value.ends_with(".apps.googleusercontent.com"))
}

pub(crate) fn client_secret() -> Option<&'static str> {
    option_env!("PLIP_GOOGLE_DESKTOP_CLIENT_SECRET").filter(|value| !value.is_empty())
}

#[derive(Deserialize)]
pub(crate) struct Token {
    pub access_token: String,
    pub refresh_token: Option<String>,
    pub expires_in: Option<u64>,
    pub scope: Option<String>,
}

/// Run the sign-in and hand back the token.
///
/// The sign-in asks for a refresh token, which is what a library sync needs:
/// the access token expires after an hour and the sync keeps running long
/// after that.
pub(crate) async fn authorize(
    app: &AppHandle,
    client_id: &str,
    client_secret: &str,
    scope: &str,
) -> Result<Token, &'static str> {
    let listener = TcpListener::bind(("127.0.0.1", 0))
        .await
        .map_err(|_| FAILED)?;
    let port = listener.local_addr().map_err(|_| FAILED)?.port();
    let redirect = format!("http://127.0.0.1:{port}{CALLBACK_PATH}");
    let state = random_b64url(32, FAILED)?;
    let (verifier, challenge) = pkce_pair(32, FAILED)?;
    let mut authorization =
        Url::parse("https://accounts.google.com/o/oauth2/v2/auth").map_err(|_| FAILED)?;
    authorization.query_pairs_mut().extend_pairs([
        ("client_id", client_id),
        ("redirect_uri", &redirect),
        ("response_type", "code"),
        ("scope", scope),
        ("state", &state),
        ("code_challenge", &challenge),
        ("code_challenge_method", "S256"),
    ]);
    authorization
        .query_pairs_mut()
        .extend_pairs([("access_type", "offline"), ("prompt", "consent")]);
    // The browser stays open until the sign-in completes or the user dismisses it.
    let mut browser = open_auth_browser(app, &authorization, FAILED, FAILED)?;
    let code = wait_with_auth_browser(
        &mut browser,
        async {
            timeout(LOGIN_TIMEOUT, wait_for_code(&listener, &redirect, &state, FAILED))
                .await
                .map_err(|_| FAILED)?
        },
        "cancelled",
        FAILED,
    )
    .await?;
    browser.close();
    drop(listener);

    let form = [
        ("client_id", client_id),
        ("client_secret", client_secret),
        ("code", &code),
        ("code_verifier", &verifier),
        ("redirect_uri", &redirect),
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
