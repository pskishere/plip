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
    #[cfg(target_os = "macos")]
    {
        use tauri::Manager;

        let app_dir = app
            .path()
            .app_data_dir()
            .map_err(|_| STORAGE_UNAVAILABLE)?;
        Ok(Entry::new_with_credential(Box::new(
            macos_local_store::AppLocalCredential::new(app_dir, service, account.to_owned()),
        )))
    }
    #[cfg(not(any(target_os = "android", target_os = "macos")))]
    Entry::new(&service, account).map_err(|_| STORAGE_UNAVAILABLE)
}

#[cfg(target_os = "macos")]
mod macos_local_store {
    use base64::{engine::general_purpose::STANDARD as STD_B64, Engine as _};
    use keyring::credential::CredentialApi;
    use keyring::{Error as KeyringError, Result as KeyringResult};
    use ring::aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_256_GCM, NONCE_LEN};
    use std::any::Any;
    use std::collections::HashMap;
    use std::fs;
    use std::io::{ErrorKind, Write};
    use std::path::{Path, PathBuf};
    use std::sync::Mutex;
    use tempfile::NamedTempFile;

    const STORE_FILE: &str = "app-credentials.dat";
    const STORE_KEY_FILE: &str = "app-credentials.key";
    const STORE_FORMAT_VERSION: u8 = 1;
    const STORE_KEY_LEN: usize = 32;
    const STORE_AAD: &[u8] = b"plip.app-credentials.v1";

    static STORE_LOCK: Mutex<()> = Mutex::new(());

    fn store_err(msg: &'static str) -> KeyringError {
        KeyringError::PlatformFailure(Box::new(std::io::Error::other(msg)))
    }

    fn write_private_atomic(dir: &Path, target: &Path, bytes: &[u8]) -> KeyringResult<()> {
        fs::create_dir_all(dir).map_err(|_| store_err("create_dir"))?;
        let mut temp = NamedTempFile::new_in(dir).map_err(|_| store_err("tempfile"))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(temp.path(), fs::Permissions::from_mode(0o600))
                .map_err(|_| store_err("chmod"))?;
        }
        temp.write_all(bytes).map_err(|_| store_err("write"))?;
        temp.as_file().sync_all().map_err(|_| store_err("sync"))?;
        temp.persist(target).map_err(|_| store_err("persist"))?;
        Ok(())
    }

    fn load_existing_key(app_dir: &Path) -> KeyringResult<Option<[u8; STORE_KEY_LEN]>> {
        match fs::read(app_dir.join(STORE_KEY_FILE)) {
            Ok(bytes) if bytes.len() == STORE_KEY_LEN => {
                let mut key = [0u8; STORE_KEY_LEN];
                key.copy_from_slice(&bytes);
                Ok(Some(key))
            }
            Ok(_) => Err(store_err("invalid_key")),
            Err(err) if err.kind() == ErrorKind::NotFound => Ok(None),
            Err(_) => Err(store_err("read_key")),
        }
    }

    fn load_or_create_key(app_dir: &Path) -> KeyringResult<[u8; STORE_KEY_LEN]> {
        if let Ok(Some(existing)) = load_existing_key(app_dir) {
            return Ok(existing);
        }
        let mut key = [0u8; STORE_KEY_LEN];
        getrandom::fill(&mut key).map_err(|_| store_err("rng"))?;
        write_private_atomic(app_dir, &app_dir.join(STORE_KEY_FILE), &key)?;
        Ok(key)
    }

    fn read_map(app_dir: &Path) -> KeyringResult<HashMap<String, String>> {
        let raw = match fs::read(app_dir.join(STORE_FILE)) {
            Ok(bytes) => bytes,
            Err(err) if err.kind() == ErrorKind::NotFound => return Ok(HashMap::new()),
            Err(_) => return Err(store_err("read_store")),
        };
        if raw.len() <= 1 + NONCE_LEN || raw[0] != STORE_FORMAT_VERSION {
            return Err(store_err("corrupt_store"));
        }
        let Some(key_bytes) = load_existing_key(app_dir)? else {
            return Err(store_err("missing_key"));
        };
        let unbound = UnboundKey::new(&AES_256_GCM, &key_bytes).map_err(|_| store_err("key"))?;
        let sealing_key = LessSafeKey::new(unbound);
        let nonce = Nonce::try_assume_unique_for_key(&raw[1..1 + NONCE_LEN])
            .map_err(|_| store_err("nonce"))?;
        let mut payload = raw[1 + NONCE_LEN..].to_vec();
        let plaintext = sealing_key
            .open_in_place(nonce, Aad::from(STORE_AAD), &mut payload)
            .map_err(|_| store_err("decrypt"))?;
        serde_json::from_slice(plaintext).map_err(|_| store_err("parse"))
    }

    fn write_map(app_dir: &Path, map: &HashMap<String, String>) -> KeyringResult<()> {
        let key_bytes = load_or_create_key(app_dir)?;
        let unbound = UnboundKey::new(&AES_256_GCM, &key_bytes).map_err(|_| store_err("key"))?;
        let sealing_key = LessSafeKey::new(unbound);
        let mut nonce_bytes = [0u8; NONCE_LEN];
        getrandom::fill(&mut nonce_bytes).map_err(|_| store_err("rng"))?;
        let nonce = Nonce::assume_unique_for_key(nonce_bytes);
        let mut payload = serde_json::to_vec(map).map_err(|_| store_err("serialize"))?;
        sealing_key
            .seal_in_place_append_tag(nonce, Aad::from(STORE_AAD), &mut payload)
            .map_err(|_| store_err("encrypt"))?;
        let mut out = Vec::with_capacity(1 + NONCE_LEN + payload.len());
        out.push(STORE_FORMAT_VERSION);
        out.extend_from_slice(&nonce_bytes);
        out.extend_from_slice(&payload);
        write_private_atomic(app_dir, &app_dir.join(STORE_FILE), &out)
    }

    pub(super) struct AppLocalCredential {
        app_dir: PathBuf,
        key: String,
    }

    impl AppLocalCredential {
        pub(super) fn new(app_dir: PathBuf, service: String, account: String) -> Self {
            Self {
                app_dir,
                key: format!("{service}\0{account}"),
            }
        }
    }

    impl CredentialApi for AppLocalCredential {
        fn set_secret(&self, password: &[u8]) -> KeyringResult<()> {
            let _guard = STORE_LOCK.lock().map_err(|_| store_err("lock"))?;
            let mut map = read_map(&self.app_dir).unwrap_or_default();
            map.insert(self.key.clone(), STD_B64.encode(password));
            write_map(&self.app_dir, &map)
        }

        fn get_secret(&self) -> KeyringResult<Vec<u8>> {
            let _guard = STORE_LOCK.lock().map_err(|_| store_err("lock"))?;
            let map = read_map(&self.app_dir)?;
            let encoded = map.get(&self.key).ok_or(KeyringError::NoEntry)?;
            STD_B64
                .decode(encoded)
                .map_err(|_| store_err("decode"))
        }

        fn delete_credential(&self) -> KeyringResult<()> {
            let _guard = STORE_LOCK.lock().map_err(|_| store_err("lock"))?;
            let mut map = read_map(&self.app_dir)?;
            if map.remove(&self.key).is_none() {
                return Err(KeyringError::NoEntry);
            }
            write_map(&self.app_dir, &map)
        }

        fn as_any(&self) -> &dyn Any {
            self
        }
    }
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

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_app_local_credential_persists_encrypted_without_keychain() {
        let dir = tempfile::tempdir().unwrap();
        let entry = Entry::new_with_credential(Box::new(
            macos_local_store::AppLocalCredential::new(
                dir.path().to_path_buf(),
                "com.pskishere.plip.cloud-library".into(),
                "dropbox".into(),
            ),
        ));
        assert!(matches!(entry.get_secret(), Err(KeyringError::NoEntry)));
        entry.set_secret(br#"{"refresh_token":"top-secret-dropbox"}"#).unwrap();

        let raw = std::fs::read(dir.path().join("app-credentials.dat")).unwrap();
        assert!(!raw
            .windows("top-secret-dropbox".len())
            .any(|w| w == b"top-secret-dropbox"));

        let reopened = Entry::new_with_credential(Box::new(
            macos_local_store::AppLocalCredential::new(
                dir.path().to_path_buf(),
                "com.pskishere.plip.cloud-library".into(),
                "dropbox".into(),
            ),
        ));
        assert_eq!(
            reopened.get_secret().unwrap(),
            br#"{"refresh_token":"top-secret-dropbox"}"#
        );
        reopened.delete_credential().unwrap();
        assert!(matches!(reopened.get_secret(), Err(KeyringError::NoEntry)));
    }
}
