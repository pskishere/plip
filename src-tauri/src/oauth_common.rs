use base64::{engine::general_purpose::URL_SAFE_NO_PAD as B64, Engine as _};
use keyring::{Entry, Error as KeyringError};
use reqwest::{Client, Url};
use serde::{de::DeserializeOwned, Serialize};
use sha2::{Digest, Sha256};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::AppHandle;
#[cfg(not(target_os = "ios"))]
use tauri_plugin_opener::OpenerExt;

pub const STORAGE_UNAVAILABLE: &str = "chatgptStorageUnavailable";

/// How long a sign-in may take before it is given up on.
pub const LOGIN_TIMEOUT: Duration = Duration::from_secs(300);

#[derive(Serialize)]
pub struct AccountStatus {
    pub connected: bool,
    pub email: Option<String>,
}

impl AccountStatus {
    pub fn disconnected() -> Self {
        Self {
            connected: false,
            email: None,
        }
    }
}

pub fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

pub fn now_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .min(u64::MAX as u128) as u64
}

pub fn random_b64url(len: usize, err: &'static str) -> Result<String, &'static str> {
    let mut bytes = vec![0_u8; len];
    getrandom::fill(&mut bytes).map_err(|_| err)?;
    Ok(B64.encode(bytes))
}

pub fn random_hex_16(err: &'static str) -> Result<String, &'static str> {
    let mut bytes = [0_u8; 16];
    getrandom::fill(&mut bytes).map_err(|_| err)?;
    let mut out = String::with_capacity(32);
    for byte in bytes {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{byte:02x}");
    }
    Ok(out)
}

pub fn pkce_pair(verifier_bytes: usize, err: &'static str) -> Result<(String, String), &'static str> {
    let verifier = random_b64url(verifier_bytes, err)?;
    let challenge = B64.encode(Sha256::digest(verifier.as_bytes()));
    Ok((verifier, challenge))
}

pub fn http_client(timeout_secs: u64, err: &'static str) -> Result<Client, &'static str> {
    crate::http_client::no_redirect(12, timeout_secs).map_err(|_| err)
}

/// The account status of a stored credential.
///
/// Every provider stores its token under its own name but with the same
/// shape, so the status is built in one place.
pub fn account_status(
    access_token: Option<&str>,
    email: Option<&str>,
) -> AccountStatus {
    match access_token {
        Some(token) if !token.is_empty() => AccountStatus {
            connected: true,
            email: email.map(str::to_owned),
        },
        _ => AccountStatus::disconnected(),
    }
}

/// Turn an API answer into either the answer or the reason to sign in again.
///
/// The providers all answer the same way: 401/403 means the session is
/// gone, 429 means the quota is spent, everything else is a hiccup.
pub fn verify_api_response(
    response: &reqwest::Response,
    reconnect: &'static str,
    limit: &'static str,
    unavailable: &'static str,
) -> Result<(), &'static str> {
    match response.status().as_u16() {
        200..=299 => Ok(()),
        401 | 403 => Err(reconnect),
        429 => Err(limit),
        _ => Err(unavailable),
    }
}

pub fn keyring_entry(
    app: &AppHandle,
    suffix: &str,
    account: &str,
) -> Result<Entry, &'static str> {
    let service = format!("{}.{suffix}", app.config().identifier);
    #[cfg(target_os = "android")]
    {
        use android_keyring::credential::AndroidBuilder;
        use keyring::credential::CredentialBuilderApi;

        let keyring = AndroidBuilder::from_ndk_context().map_err(|_| STORAGE_UNAVAILABLE)?;
        let credential = keyring
            .build(None, &service, account)
            .map_err(|_| STORAGE_UNAVAILABLE)?;
        Ok(Entry::new_with_credential(credential))
    }
    #[cfg(not(target_os = "android"))]
    Entry::new(&service, account).map_err(|_| STORAGE_UNAVAILABLE)
}

pub fn load_secret<T: DeserializeOwned>(entry: &Entry) -> Result<Option<T>, &'static str> {
    match entry.get_secret() {
        Ok(value) => serde_json::from_slice(&value)
            .map(Some)
            .map_err(|_| STORAGE_UNAVAILABLE),
        Err(KeyringError::NoEntry) => Ok(None),
        Err(_) => Err(STORAGE_UNAVAILABLE),
    }
}

pub fn save_secret<T: Serialize>(entry: &Entry, value: &T) -> Result<(), &'static str> {
    let serialized = serde_json::to_vec(value).map_err(|_| STORAGE_UNAVAILABLE)?;
    entry
        .set_secret(&serialized)
        .map_err(|_| STORAGE_UNAVAILABLE)
}

pub fn delete_secret(entry: &Entry) -> Result<(), &'static str> {
    match entry.delete_credential() {
        Ok(()) | Err(KeyringError::NoEntry) => Ok(()),
        Err(_) => Err(STORAGE_UNAVAILABLE),
    }
}

pub fn validate_https_url(
    raw: &str,
    allowed_hosts: &[&str],
    err: &'static str,
) -> Result<Url, &'static str> {
    let url = Url::parse(raw.trim()).map_err(|_| err)?;
    if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() {
        return Err(err);
    }
    let host = url.host_str().ok_or(err)?.to_ascii_lowercase();
    if !allowed_hosts
        .iter()
        .any(|allowed| allowed.eq_ignore_ascii_case(&host))
    {
        return Err(err);
    }
    Ok(url)
}

pub fn sanitize_email(raw: Option<&str>) -> Option<String> {
    raw.map(str::trim)
        .filter(|value| {
            !value.is_empty()
                && value.len() < 256
                && value.contains('@')
                && !value.chars().any(|c| c.is_control())
        })
        .map(str::to_owned)
}

pub fn valid_model_id(model: &str) -> bool {
    !model.is_empty()
        && model.len() <= 128
        && !model.contains("..")
        && model
            .bytes()
            .all(|b| b.is_ascii_graphic() && !matches!(b, b'?' | b'#' | b'"' | b'\'' | b'\\'))
}

#[cfg(target_os = "ios")]
pub mod ios_browser {
    use reqwest::Url;
    use std::{
        ffi::{c_char, CString},
        sync::{
            atomic::{AtomicU64, Ordering},
            Mutex,
        },
    };
    use tokio::sync::oneshot;

    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    pub enum BrowserExit {
        Dismissed,
        Unavailable,
    }

    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    pub enum OpenError {
        Busy,
        Unavailable,
    }

    static NEXT_ID: AtomicU64 = AtomicU64::new(1);
    static ACTIVE: Mutex<Option<(u64, oneshot::Sender<BrowserExit>)>> = Mutex::new(None);

    extern "C" {
        fn plip_ios_chatgpt_open_browser(
            id: u64,
            url: *const c_char,
            callback: extern "C" fn(u64, i32),
        );
        fn plip_ios_chatgpt_close_browser(id: u64);
    }

    extern "C" fn closed(id: u64, reason: i32) {
        if let Ok(mut active) = ACTIVE.lock() {
            if active.as_ref().is_some_and(|(pending, _)| *pending == id) {
                if let Some((_, sender)) = active.take() {
                    let _ = sender.send(if reason == 0 {
                        BrowserExit::Dismissed
                    } else {
                        BrowserExit::Unavailable
                    });
                }
            }
        }
    }

    pub struct Browser {
        id: u64,
        exit: oneshot::Receiver<BrowserExit>,
    }

    impl Browser {
        pub fn open(url: &Url) -> Result<Self, OpenError> {
            let url = CString::new(url.as_str()).map_err(|_| OpenError::Unavailable)?;
            let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
            let (sender, exit) = oneshot::channel();
            {
                let mut active = ACTIVE.lock().map_err(|_| OpenError::Unavailable)?;
                if active.is_some() {
                    return Err(OpenError::Busy);
                }
                *active = Some((id, sender));
            }
            // Swift copies the URL before scheduling presentation on the main queue.
            unsafe { plip_ios_chatgpt_open_browser(id, url.as_ptr(), closed) };
            Ok(Self { id, exit })
        }

        pub async fn wait_for_exit(&mut self) -> BrowserExit {
            (&mut self.exit).await.unwrap_or(BrowserExit::Unavailable)
        }

        /// Close the window without waiting for the user to close it.
        pub fn close(&mut self) {
            if let Ok(mut active) = ACTIVE.lock() {
                if active.as_ref().is_some_and(|(id, _)| *id == self.id) {
                    active.take();
                }
            }
            unsafe { plip_ios_chatgpt_close_browser(self.id) };
        }
    }

    impl Drop for Browser {
        fn drop(&mut self) {
            if let Ok(mut active) = ACTIVE.lock() {
                if active.as_ref().is_some_and(|(id, _)| *id == self.id) {
                    active.take();
                }
            }
            unsafe { plip_ios_chatgpt_close_browser(self.id) };
        }
    }
}

#[cfg(target_os = "ios")]
pub struct AuthBrowser(ios_browser::Browser);

#[cfg(not(target_os = "ios"))]
pub struct AuthBrowser;

impl AuthBrowser {
    /// Close the login window.
    ///
    /// On the desktop the login runs in the system browser, which the user
    /// closes themselves, so there is nothing to do here.
    #[cfg(target_os = "ios")]
    pub fn close(&mut self) {
        self.0.close();
    }

    #[cfg(not(target_os = "ios"))]
    pub fn close(&mut self) {
        let _ = self;
    }
}

#[allow(dead_code)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PollSleepOutcome {
    Elapsed,
    BrowserDismissed,
    BrowserUnavailable,
}

pub fn open_auth_browser(
    app: &AppHandle,
    url: &Url,
    busy_err: &'static str,
    unavailable_err: &'static str,
) -> Result<AuthBrowser, &'static str> {
    #[cfg(target_os = "ios")]
    {
        let _ = app;
        ios_browser::Browser::open(url)
            .map(AuthBrowser)
            .map_err(|err| match err {
                ios_browser::OpenError::Busy => busy_err,
                ios_browser::OpenError::Unavailable => unavailable_err,
            })
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = busy_err;
        #[cfg(target_os = "android")]
        {
            use tauri::Manager;
            if app
                .state::<tauri_plugin_plip_google::GoogleSignIn<tauri::Wry>>()
                .0
                .run_mobile_plugin::<()>(
                    "openAuthBrowser",
                    serde_json::json!({ "url": url.as_str() }),
                )
                .is_ok()
            {
                return Ok(AuthBrowser);
            }
            app.opener()
                .open_url(url.as_str(), Some("inAppBrowser"))
                .map_err(|_| unavailable_err)?;
            return Ok(AuthBrowser);
        }
        #[cfg(not(target_os = "android"))]
        {
            app.opener()
                .open_url(url.as_str(), None::<&str>)
                .map_err(|_| unavailable_err)?;
            Ok(AuthBrowser)
        }
    }
}

pub async fn sleep_for_poll(browser: &mut AuthBrowser, delay: Duration) -> PollSleepOutcome {
    #[cfg(target_os = "ios")]
    {
        tokio::select! {
            biased;
            exit = browser.0.wait_for_exit() => match exit {
                ios_browser::BrowserExit::Dismissed => PollSleepOutcome::BrowserDismissed,
                ios_browser::BrowserExit::Unavailable => PollSleepOutcome::BrowserUnavailable,
            },
            _ = tokio::time::sleep(delay) => PollSleepOutcome::Elapsed,
        }
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = browser;
        tokio::time::sleep(delay).await;
        PollSleepOutcome::Elapsed
    }
}

pub async fn wait_with_auth_browser<F, T>(
    browser: &mut AuthBrowser,
    fut: F,
    cancelled_err: &'static str,
    unavailable_err: &'static str,
) -> Result<T, &'static str>
where
    F: std::future::Future<Output = Result<T, &'static str>>,
{
    #[cfg(target_os = "ios")]
    {
        tokio::select! {
            biased;
            result = fut => result,
            exit = browser.0.wait_for_exit() => Err(match exit {
                ios_browser::BrowserExit::Dismissed => cancelled_err,
                ios_browser::BrowserExit::Unavailable => unavailable_err,
            }),
        }
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = (browser, cancelled_err, unavailable_err);
        fut.await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_https_hosts_strictly() {
        assert!(validate_https_url(
            "https://platform.minimax.io/oauth-authorize?user_code=ABCD",
            &["platform.minimax.io"],
            "err"
        )
        .is_ok());
        assert!(validate_https_url(
            "http://platform.minimax.io/oauth-authorize",
            &["platform.minimax.io"],
            "err"
        )
        .is_err());
        assert!(validate_https_url(
            "https://user@platform.minimax.io/oauth-authorize",
            &["platform.minimax.io"],
            "err"
        )
        .is_err());
        assert!(validate_https_url(
            "https://evil.example/oauth-authorize",
            &["platform.minimax.io"],
            "err"
        )
        .is_err());
    }

    #[test]
    fn pkce_challenge_is_s256_base64url() {
        let (verifier, challenge) = pkce_pair(32, "err").unwrap();
        assert!(verifier.len() >= 43);
        assert_eq!(challenge, B64.encode(Sha256::digest(verifier.as_bytes())));
    }

    #[test]
    fn validates_model_ids() {
        assert!(valid_model_id("kimi-for-coding"));
        assert!(valid_model_id("qwen3.8-max"));
        assert!(valid_model_id("mistral-large-4-0"));
        assert!(!valid_model_id(""));
        assert!(!valid_model_id("../etc/passwd"));
        assert!(!valid_model_id("model with spaces"));
    }
}
