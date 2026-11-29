use reqwest::{Client, Url};
use serde::Deserialize;
use std::time::Duration;
use tauri::AppHandle;
use tauri_plugin_opener::OpenerExt;

pub(super) const LOGIN_TIMEOUT: Duration = Duration::from_secs(300);

pub(super) fn origin() -> Option<Url> {
    let origin = Url::parse(
        option_env!("PLIP_APPLE_AUTH_ORIGIN")
            .filter(|value| !value.is_empty())
            .unwrap_or("https://plip.ycheung.cn"),
    )
    .ok()?;
    (origin.scheme() == "https"
        && origin.host_str().is_some()
        && origin.username().is_empty()
        && origin.password().is_none()
        && origin.path() == "/"
        && origin.query().is_none()
        && origin.fragment().is_none())
    .then_some(origin)
}

pub(super) fn http_client() -> Result<Client, &'static str> {
    Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(12))
        .build()
        .map_err(|_| "appleCredentialUnavailable")
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AppleAttempt {
    authorization_url: String,
    poll_token: String,
}

#[derive(Deserialize)]
#[serde(tag = "status", rename_all = "lowercase")]
enum AppleResult {
    Pending,
    Complete { subject: String },
    Cancelled,
    Failed,
}

pub(super) async fn sign_in(origin: Url, app: &AppHandle) -> Result<String, &'static str> {
    let http = http_client()?;
    let attempt = http
        .post(
            origin
                .join("api/apple/start")
                .map_err(|_| "appleSignInFailed")?,
        )
        .send()
        .await
        .and_then(|response| response.error_for_status())
        .map_err(|_| "appleSignInFailed")?
        .json::<AppleAttempt>()
        .await
        .map_err(|_| "appleSignInFailed")?;
    let authorization = Url::parse(&attempt.authorization_url).map_err(|_| "appleSignInFailed")?;
    if authorization.scheme() != "https"
        || authorization.host_str() != Some("appleid.apple.com")
        || authorization.path() != "/auth/authorize"
        || !authorization.username().is_empty()
        || authorization.password().is_some()
        || authorization.port().is_some()
        || attempt.poll_token.len() != 43
        || !attempt
            .poll_token
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
    {
        return Err("appleSignInFailed");
    }
    app.opener()
        .open_url(authorization.as_str(), None::<&str>)
        .map_err(|_| "appleSignInFailed")?;
    let poll = origin
        .join("api/apple/status")
        .map_err(|_| "appleSignInFailed")?;
    tokio::time::timeout(LOGIN_TIMEOUT, async {
        loop {
            tokio::time::sleep(Duration::from_secs(2)).await;
            let response = match http
                .post(poll.clone())
                .bearer_auth(&attempt.poll_token)
                .send()
                .await
            {
                // A brief network interruption needn't discard a browser sign-in in progress.
                Err(error) if error.is_timeout() || error.is_connect() => continue,
                result => result.map_err(|_| "appleSignInFailed")?,
            };
            match response
                .error_for_status()
                .map_err(|_| "appleSignInFailed")?
                .json::<AppleResult>()
                .await
                .map_err(|_| "appleSignInFailed")?
            {
                AppleResult::Pending => {}
                AppleResult::Complete { subject } => return Ok(subject),
                AppleResult::Cancelled => return Err("cancelled"),
                AppleResult::Failed => return Err("appleSignInFailed"),
            }
        }
    })
    .await
    .map_err(|_| "appleSignInFailed")?
}
