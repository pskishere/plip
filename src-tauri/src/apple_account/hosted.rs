use reqwest::{Client, Url};
use serde::Deserialize;
use std::time::Duration;
use tauri::AppHandle;
use tauri_plugin_opener::OpenerExt;

pub(super) const LOGIN_TIMEOUT: Duration = Duration::from_secs(300);

pub(crate) fn origin() -> Option<Url> {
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
struct Attempt {
    authorization_url: String,
    poll_token: String,
}

#[derive(Deserialize)]
#[serde(tag = "status", rename_all = "lowercase")]
enum ResultStatus {
    Pending,
    Complete { subject: String },
    Cancelled,
    Failed,
}

pub(super) enum Provider {
    #[cfg(not(target_os = "ios"))]
    Apple,
    Google,
    Dropbox,
}

impl Provider {
    fn endpoints(
        self,
    ) -> (
        &'static str,
        &'static str,
        &'static str,
        &'static str,
        &'static str,
    ) {
        match self {
            #[cfg(not(target_os = "ios"))]
            Self::Apple => (
                "api/apple/start",
                "api/apple/status",
                "appleid.apple.com",
                "/auth/authorize",
                "appleSignInFailed",
            ),
            Self::Google => (
                "api/google/start",
                "api/google/status",
                "accounts.google.com",
                "/o/oauth2/v2/auth",
                "googleSignInFailed",
            ),
            Self::Dropbox => (
                "api/dropbox/start",
                "api/dropbox/status",
                "www.dropbox.com",
                "/oauth2/authorize",
                "dropboxSignInFailed",
            ),
        }
    }
}

pub(super) async fn sign_in(
    provider: Provider,
    origin: Url,
    app: &AppHandle,
) -> Result<String, &'static str> {
    let is_dropbox = matches!(provider, Provider::Dropbox);
    let (start, status, host, path, failed) = provider.endpoints();
    let http = http_client().map_err(|_| failed)?;
    let start_response = http
        .post(origin.join(start).map_err(|_| failed)?)
        .send()
        .await
        .map_err(|_| failed)?;
    if is_dropbox
        && matches!(
            start_response.status(),
            reqwest::StatusCode::NOT_FOUND | reqwest::StatusCode::SERVICE_UNAVAILABLE
        )
    {
        return Err("dropboxNotConfigured");
    }
    let attempt = start_response
        .error_for_status()
        .map_err(|_| failed)?
        .json::<Attempt>()
        .await
        .map_err(|_| failed)?;
    let authorization = Url::parse(&attempt.authorization_url).map_err(|_| failed)?;
    if authorization.scheme() != "https"
        || authorization.host_str() != Some(host)
        || authorization.path() != path
        || !authorization.username().is_empty()
        || authorization.password().is_some()
        || authorization.port().is_some()
        || attempt.poll_token.len() != 43
        || !attempt
            .poll_token
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
    {
        return Err(failed);
    }
    app.opener()
        .open_url(authorization.as_str(), None::<&str>)
        .map_err(|_| failed)?;
    let poll = origin.join(status).map_err(|_| failed)?;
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
                result => result.map_err(|_| failed)?,
            };
            match response
                .error_for_status()
                .map_err(|_| failed)?
                .json::<ResultStatus>()
                .await
                .map_err(|_| failed)?
            {
                ResultStatus::Pending => {}
                ResultStatus::Complete { subject } => return Ok(subject),
                ResultStatus::Cancelled => return Err("cancelled"),
                ResultStatus::Failed => return Err(failed),
            }
        }
    })
    .await
    .map_err(|_| failed)?
}
