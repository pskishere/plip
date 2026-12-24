use reqwest::{Client, Response, StatusCode, Url};
use ring::aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_256_GCM, NONCE_LEN};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::fs;
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tauri::{async_runtime::Mutex as AsyncMutex, ipc, State};
use tempfile::NamedTempFile;

use crate::zlib_sites::site_host;
const MAX_BYTES: usize = 256 * 1024 * 1024;
const STORE_FILE: &str = "zlibrary-credentials.dat";
const STORE_KEY_FILE: &str = "zlibrary-credentials.key";
const STORE_FORMAT_VERSION: u8 = 1;
const STORE_KEY_LEN: usize = 32;

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
struct Session {
    email: String,
    id: String,
    key: String,
}

type RunningSessions = HashMap<&'static str, Session>;
type AuthLocks = HashMap<&'static str, Arc<AsyncMutex<()>>>;
const REFRESH_LOGIN: &[u8] = b"refresh-login";

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
struct RememberedLogin {
    email: String,
    password: String,
}

#[derive(Default, Serialize, Deserialize)]
struct StoredCredentials {
    #[serde(default)]
    sessions: HashMap<String, Session>,
    #[serde(default)]
    remembered_logins: HashMap<String, RememberedLogin>,
}

enum SessionSource {
    Active(Session),
    Remembered(RememberedLogin),
    SignedOut,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoginResult {
    account: String,
    remember_failed: bool,
    session_only: bool,
}

#[derive(Clone)]
pub struct Account {
    service: String,
    app_dir: PathBuf,
    sessions: Arc<Mutex<RunningSessions>>,
    auth_locks: Arc<Mutex<AuthLocks>>,
}

impl Account {
    pub fn new(identifier: &str, app_dir: PathBuf) -> Self {
        let service = format!("{identifier}.zlibrary");
        Self {
            service,
            app_dir,
            sessions: Arc::new(Mutex::new(HashMap::new())),
            auth_locks: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    fn auth_lock(&self, host: &'static str) -> Result<Arc<AsyncMutex<()>>, &'static str> {
        let mut locks = self.auth_locks.lock().map_err(|_| "session_store")?;
        Ok(locks.entry(host).or_default().clone())
    }

    async fn with_sessions<T: Send + 'static>(
        &self,
        op: impl FnOnce(&Account, &mut RunningSessions) -> Result<T, &'static str> + Send + 'static,
    ) -> Result<T, &'static str> {
        let account = self.clone();
        tauri::async_runtime::spawn_blocking(move || {
            let mut sessions = account.sessions.lock().map_err(|_| "session_store")?;
            op(&account, &mut sessions)
        })
        .await
        .map_err(|_| "session_store")?
    }

    fn store_path(&self) -> PathBuf {
        self.app_dir.join(STORE_FILE)
    }

    fn store_key_path(&self) -> PathBuf {
        self.app_dir.join(STORE_KEY_FILE)
    }

    fn load_existing_key(&self) -> Result<Option<[u8; STORE_KEY_LEN]>, &'static str> {
        match fs::read(self.store_key_path()) {
            Ok(bytes) if bytes.len() == STORE_KEY_LEN => {
                let mut key = [0u8; STORE_KEY_LEN];
                key.copy_from_slice(&bytes);
                Ok(Some(key))
            }
            Ok(_) => Err("session_store"),
            Err(err) if err.kind() == ErrorKind::NotFound => Ok(None),
            Err(_) => Err("session_store"),
        }
    }

    fn load_or_create_key(&self) -> Result<[u8; STORE_KEY_LEN], &'static str> {
        if let Ok(Some(existing)) = self.load_existing_key() {
            return Ok(existing);
        }
        let mut key = [0u8; STORE_KEY_LEN];
        getrandom::fill(&mut key).map_err(|_| "session_store")?;
        write_private_atomic(&self.app_dir, &self.store_key_path(), &key)?;
        Ok(key)
    }

    fn read_store(&self) -> Result<StoredCredentials, &'static str> {
        let raw = match fs::read(self.store_path()) {
            Ok(bytes) => bytes,
            Err(err) if err.kind() == ErrorKind::NotFound => {
                return Ok(StoredCredentials::default());
            }
            Err(_) => return Err("session_store"),
        };
        if raw.len() <= 1 + NONCE_LEN || raw[0] != STORE_FORMAT_VERSION {
            return Err("session_store");
        }
        let Some(key_bytes) = self.load_existing_key()? else {
            return Err("session_store");
        };
        let unbound = UnboundKey::new(&AES_256_GCM, &key_bytes).map_err(|_| "session_store")?;
        let sealing_key = LessSafeKey::new(unbound);
        let nonce = Nonce::try_assume_unique_for_key(&raw[1..1 + NONCE_LEN])
            .map_err(|_| "session_store")?;
        let mut payload = raw[1 + NONCE_LEN..].to_vec();
        let plaintext = sealing_key
            .open_in_place(nonce, Aad::from(self.service.as_bytes()), &mut payload)
            .map_err(|_| "session_store")?;
        serde_json::from_slice(plaintext).map_err(|_| "session_store")
    }

    fn write_store(&self, store: &StoredCredentials) -> Result<(), &'static str> {
        let key_bytes = self.load_or_create_key()?;
        let unbound = UnboundKey::new(&AES_256_GCM, &key_bytes).map_err(|_| "session_store")?;
        let sealing_key = LessSafeKey::new(unbound);
        let mut nonce_bytes = [0u8; NONCE_LEN];
        getrandom::fill(&mut nonce_bytes).map_err(|_| "session_store")?;
        let nonce = Nonce::assume_unique_for_key(nonce_bytes);
        let mut payload = serde_json::to_vec(store).map_err(|_| "session_store")?;
        sealing_key
            .seal_in_place_append_tag(nonce, Aad::from(self.service.as_bytes()), &mut payload)
            .map_err(|_| "session_store")?;
        let mut out = Vec::with_capacity(1 + NONCE_LEN + payload.len());
        out.push(STORE_FORMAT_VERSION);
        out.extend_from_slice(&nonce_bytes);
        out.extend_from_slice(&payload);
        write_private_atomic(&self.app_dir, &self.store_path(), &out)
    }

    fn update_store(
        &self,
        mutate: impl FnOnce(&mut StoredCredentials),
    ) -> Result<(), &'static str> {
        let mut store = self.read_store().unwrap_or_default();
        mutate(&mut store);
        self.write_store(&store)
    }

    // The marker prevents an old session from being restored after logout, expiry or failed writes.
    fn restore_block(&self, host: &str) -> PathBuf {
        self.app_dir.join(format!("zlibrary-{host}.signed-out"))
    }

    fn can_restore_from_password(&self, host: &str) -> Result<bool, &'static str> {
        match fs::read(self.restore_block(host)) {
            Ok(bytes) => Ok(bytes == REFRESH_LOGIN),
            Err(err) if err.kind() == ErrorKind::NotFound => Ok(true),
            Err(_) => Err("session_store"),
        }
    }

    fn block_stored_session(&self, host: &str, refresh: bool) -> Result<(), &'static str> {
        let marker = if refresh { REFRESH_LOGIN } else { &[] };
        fs::create_dir_all(&self.app_dir).map_err(|_| "session_store")?;
        fs::write(self.restore_block(host), marker).map_err(|_| "session_store")
    }

    fn read_saved_login(&self, host: &str) -> Result<Option<RememberedLogin>, &'static str> {
        Ok(self.read_store()?.remembered_logins.remove(host))
    }

    fn write_saved_login(
        &self,
        host: &str,
        login: RememberedLogin,
    ) -> Result<(), &'static str> {
        let host = host.to_owned();
        self.update_store(move |store| {
            store.remembered_logins.insert(host, login);
        })
    }

    fn forget_saved_login(&self, host: &str) -> Result<(), &'static str> {
        let mut store = match self.read_store() {
            Ok(store) => store,
            Err(_) if !self.store_path().exists() => return Ok(()),
            Err(err) => return Err(err),
        };
        if store.remembered_logins.remove(host).is_some() {
            self.write_store(&store)?;
        }
        Ok(())
    }

    fn read_persisted_session(&self, host: &str) -> Result<Option<Session>, &'static str> {
        Ok(self.read_store()?.sessions.remove(host))
    }

    fn write_persisted_session(&self, host: &str, session: &Session) -> Result<(), &'static str> {
        let host = host.to_owned();
        let session = session.clone();
        self.update_store(move |store| {
            store.sessions.insert(host, session);
        })
    }

    fn forget_persisted_session(&self, host: &str) -> Result<(), &'static str> {
        let mut store = match self.read_store() {
            Ok(store) => store,
            Err(_) => return Ok(()),
        };
        if store.sessions.remove(host).is_some() {
            let _ = self.write_store(&store);
        }
        Ok(())
    }

    fn read_session(
        &self,
        sessions: &mut RunningSessions,
        host: &'static str,
    ) -> Result<Option<Session>, &'static str> {
        if let Some(session) = sessions.get(host) {
            return Ok(Some(session.clone()));
        }
        if self
            .restore_block(host)
            .try_exists()
            .map_err(|_| "session_store")?
        {
            return Ok(None);
        }
        let session = self.read_persisted_session(host)?;
        if let Some(session) = &session {
            sessions.insert(host, session.clone());
        }
        Ok(session)
    }

    fn remember_session(
        &self,
        sessions: &mut RunningSessions,
        host: &'static str,
        session: Session,
        persisted: bool,
        can_refresh: bool,
    ) -> Result<bool, &'static str> {
        let marker = self.restore_block(host);
        let can_restore = if persisted {
            match fs::remove_file(marker) {
                Ok(()) => true,
                Err(err) => err.kind() == ErrorKind::NotFound,
            }
        } else {
            self.block_stored_session(host, can_refresh)?;
            can_refresh
        };
        sessions.insert(host, session);
        Ok(can_restore)
    }

    fn clear_session(
        &self,
        sessions: &mut RunningSessions,
        host: &'static str,
        refresh: bool,
    ) -> Result<(), &'static str> {
        self.block_stored_session(host, refresh)?;
        sessions.remove(host);
        let _ = self.forget_persisted_session(host);
        Ok(())
    }

    fn session_source(
        &self,
        sessions: &mut RunningSessions,
        host: &'static str,
        rejected: Option<Session>,
    ) -> Result<SessionSource, &'static str> {
        let current = self.read_session(sessions, host)?;
        let saved = match (current, rejected) {
            (Some(current), None) => return Ok(SessionSource::Active(current)),
            (Some(current), Some(rejected)) if current != rejected => {
                return Ok(if current.email == rejected.email {
                    SessionSource::Active(current)
                } else {
                    SessionSource::SignedOut
                });
            }
            (Some(current), Some(_)) => {
                let saved = self
                    .read_saved_login(host)
                    .map(|login| login.filter(|login| login.email == current.email));
                self.clear_session(sessions, host, saved.as_ref().is_ok_and(Option::is_some))?;
                saved?
            }
            (None, None) if self.can_restore_from_password(host)? => self.read_saved_login(host)?,
            (None, _) => None,
        };
        Ok(match saved {
            Some(login) => SessionSource::Remembered(login),
            None => SessionSource::SignedOut,
        })
    }

    async fn session_for(
        &self,
        host: &'static str,
        rejected: Option<Session>,
    ) -> Result<Option<Session>, &'static str> {
        let lock = self.auth_lock(host)?;
        let _guard = lock.lock().await;
        let login = match self
            .with_sessions(move |account, sessions| {
                account.session_source(sessions, host, rejected)
            })
            .await?
        {
            SessionSource::Active(session) => return Ok(Some(session)),
            SessionSource::SignedOut => return Ok(None),
            SessionSource::Remembered(login) => login,
        };
        let session = match authenticate(host, &login.email, &login.password).await {
            Ok(session) => session,
            Err("login_rejected") => {
                self.with_sessions(move |account, sessions| {
                    account.clear_session(sessions, host, false)
                })
                .await?;
                return Ok(None);
            }
            Err(reason) => return Err(reason),
        };
        let restored = session.clone();
        self.with_sessions(move |account, sessions| {
            account.store_session(sessions, host, session, true)
        })
        .await?;
        Ok(Some(restored))
    }

    fn store_session(
        &self,
        sessions: &mut RunningSessions,
        host: &'static str,
        session: Session,
        can_refresh: bool,
    ) -> Result<bool, &'static str> {
        let persisted = self.write_persisted_session(host, &session).is_ok();
        self.remember_session(sessions, host, session, persisted, can_refresh)
    }
}

fn write_private_atomic(dir: &Path, target: &Path, bytes: &[u8]) -> Result<(), &'static str> {
    fs::create_dir_all(dir).map_err(|_| "session_store")?;
    let mut temp = NamedTempFile::new_in(dir).map_err(|_| "session_store")?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(temp.path(), fs::Permissions::from_mode(0o600))
            .map_err(|_| "session_store")?;
    }
    temp.write_all(bytes).map_err(|_| "session_store")?;
    temp.as_file().sync_all().map_err(|_| "session_store")?;
    temp.persist(target).map_err(|_| "session_store")?;
    Ok(())
}

#[cfg(all(test, not(any(target_os = "ios", target_os = "android"))))]
mod tests {
    use super::*;

    #[test]
    fn session_survives_denied_keychain_write_only_until_exit() {
        let dir = tempfile::tempdir().unwrap();
        let account = Account::new("reader.test", dir.path().to_path_buf());
        let host = site_host(None).unwrap();
        let mut sessions = RunningSessions::new();
        let session = Session {
            email: "reader@example.test".into(),
            id: "1".into(),
            key: "test-session".into(),
        };

        assert!(!account
            .remember_session(&mut sessions, host, session.clone(), false, false)
            .unwrap());
        assert!(account.read_session(&mut sessions, host).unwrap() == Some(session.clone()));
        assert_eq!(fs::read(account.restore_block(host)).unwrap().len(), 0);

        let restarted = Account::new("reader.test", dir.path().to_path_buf());
        assert!(restarted
            .read_session(&mut RunningSessions::new(), host)
            .unwrap()
            .is_none());
        assert!(restarted
            .remember_session(&mut RunningSessions::new(), host, session, true, false)
            .unwrap());
        assert!(!restarted.restore_block(host).exists());
    }

    #[test]
    fn saved_password_can_recover_session_after_failed_token_write() {
        let dir = tempfile::tempdir().unwrap();
        let account = Account::new("reader.test", dir.path().to_path_buf());
        let host = site_host(None).unwrap();
        let session = Session {
            email: "reader@example.test".into(),
            id: "1".into(),
            key: "test-session".into(),
        };

        assert!(account
            .remember_session(&mut RunningSessions::new(), host, session, false, true)
            .unwrap());

        let restarted = Account::new("reader.test", dir.path().to_path_buf());
        assert!(restarted.can_restore_from_password(host).unwrap());
        assert!(restarted
            .read_session(&mut RunningSessions::new(), host)
            .unwrap()
            .is_none());
        restarted.block_stored_session(host, false).unwrap();
        assert!(!restarted.can_restore_from_password(host).unwrap());
    }

    #[test]
    fn app_local_store_persists_encrypted_session_and_login_without_keychain() {
        let dir = tempfile::tempdir().unwrap();
        let account = Account::new("reader.test", dir.path().to_path_buf());
        let host = site_host(None).unwrap();
        let mut sessions = RunningSessions::new();
        let session = Session {
            email: "reader@example.test".into(),
            id: "42".into(),
            key: "super-secret-session-key".into(),
        };

        account
            .write_saved_login(
                host,
                RememberedLogin {
                    email: "reader@example.test".into(),
                    password: "super-secret-password".into(),
                },
            )
            .unwrap();
        assert!(account
            .store_session(&mut sessions, host, session.clone(), true)
            .unwrap());

        // On-disk store must be encrypted (never contain plaintext secrets).
        let raw = fs::read(account.store_path()).unwrap();
        assert!(!raw
            .windows("super-secret-password".len())
            .any(|w| w == b"super-secret-password"));
        assert!(!raw
            .windows("super-secret-session-key".len())
            .any(|w| w == b"super-secret-session-key"));

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(account.store_path()).unwrap().permissions().mode() & 0o777,
                0o600
            );
            assert_eq!(
                fs::metadata(account.store_key_path())
                    .unwrap()
                    .permissions()
                    .mode()
                    & 0o777,
                0o600
            );
        }

        // Fresh Account instance restores both session and remembered login from app_dir.
        let restarted = Account::new("reader.test", dir.path().to_path_buf());
        assert!(
            restarted
                .read_session(&mut RunningSessions::new(), host)
                .unwrap()
                == Some(session)
        );
        let saved = restarted.read_saved_login(host).unwrap().unwrap();
        assert_eq!(saved.email, "reader@example.test");
        assert_eq!(saved.password, "super-secret-password");

        // Logout clears persisted session; forget clears saved login.
        let mut next_sessions = RunningSessions::new();
        restarted.clear_session(&mut next_sessions, host, false).unwrap();
        assert!(restarted
            .read_session(&mut RunningSessions::new(), host)
            .unwrap()
            .is_none());
        restarted.forget_saved_login(host).unwrap();
        assert!(restarted.read_saved_login(host).unwrap().is_none());
    }
}

fn client(timeout: u64) -> Result<Client, &'static str> {
    crate::http_client::https_only_no_redirect(6, timeout).map_err(|_| "network")
}

fn network(error: reqwest::Error) -> &'static str {
    if error.is_timeout() {
        "timeout"
    } else {
        "network"
    }
}

async fn envelope(response: Response, login: bool) -> Result<Value, &'static str> {
    let status = response.status();
    if status == StatusCode::UNAUTHORIZED {
        return Err(if login {
            "login_rejected"
        } else {
            "login_required"
        });
    }
    if status == StatusCode::TOO_MANY_REQUESTS {
        return Err("rate_limited");
    }
    if status.is_server_error() || status.is_redirection() {
        return Err("unavailable");
    }
    let body: Value = response.json().await.map_err(|_| "invalid_response")?;
    if status.is_success() && body["success"] == 1 {
        return Ok(body);
    }
    let message = body["error"].as_str().unwrap_or("").to_ascii_lowercase();
    if login {
        return Err("login_rejected");
    }
    if message.contains("limit") || message.contains("quota") {
        return Err("quota");
    }
    if message.contains("login")
        || message.contains("credentials")
        || message.contains("authorized")
    {
        return Err("login_required");
    }
    Err("file_unavailable")
}

#[tauri::command]
pub async fn zlib_account(
    state: State<'_, Account>,
    site: Option<String>,
) -> Result<Option<String>, &'static str> {
    let host = site_host(site.as_deref())?;
    Ok(state.session_for(host, None).await?.map(|s| s.email))
}

#[tauri::command]
pub async fn zlib_logout(
    state: State<'_, Account>,
    site: Option<String>,
) -> Result<(), &'static str> {
    let host = site_host(site.as_deref())?;
    let lock = state.auth_lock(host)?;
    let _guard = lock.lock().await;
    state
        .with_sessions(move |account, sessions| account.clear_session(sessions, host, false))
        .await
}

#[tauri::command]
pub async fn zlib_remembered_email(
    state: State<'_, Account>,
    site: Option<String>,
) -> Result<Option<String>, &'static str> {
    let host = site_host(site.as_deref())?;
    Ok(state
        .with_sessions(move |account, _| account.read_saved_login(host))
        .await?
        .map(|login| login.email))
}

#[tauri::command]
pub async fn zlib_forget_login(
    state: State<'_, Account>,
    site: Option<String>,
) -> Result<(), &'static str> {
    let host = site_host(site.as_deref())?;
    let lock = state.auth_lock(host)?;
    let _guard = lock.lock().await;
    state
        .with_sessions(move |account, _| account.forget_saved_login(host))
        .await
}

async fn authenticate(host: &str, email: &str, password: &str) -> Result<Session, &'static str> {
    if email.is_empty() || password.is_empty() {
        return Err("login_rejected");
    }
    let response = client(25)?
        .post(format!("https://{host}/eapi/user/login"))
        .header("source", "android")
        .header("accept", "application/json")
        .form(&[("email", email), ("password", password)])
        .send()
        .await
        .map_err(network)?;
    let body = envelope(response, true).await?;
    let user = &body["user"];
    let id = match &user["id"] {
        Value::Number(n) => n.to_string(),
        Value::String(s) => s.clone(),
        _ => return Err("invalid_response"),
    };
    let key = user["remix_userkey"]
        .as_str()
        .filter(|s| !s.is_empty())
        .or_else(|| user["remix_user_key"].as_str())
        .unwrap_or("");
    if id.is_empty()
        || !id.bytes().all(|c| c.is_ascii_digit())
        || key.is_empty()
        || !key
            .bytes()
            .all(|c| c.is_ascii_graphic() && !b";,\"\\".contains(&c))
    {
        return Err("invalid_response");
    }
    Ok(Session {
        email: email.into(),
        id,
        key: key.into(),
    })
}

#[tauri::command]
pub async fn zlib_login(
    state: State<'_, Account>,
    site: Option<String>,
    email: String,
    password: Option<String>,
    remember: bool,
) -> Result<LoginResult, &'static str> {
    let host = site_host(site.as_deref())?;
    let lock = state.auth_lock(host)?;
    let _guard = lock.lock().await;
    let email = email.trim();
    let using_saved = password.is_none();
    let password = match password {
        Some(password) => password,
        None if remember => state
            .with_sessions(move |account, _| account.read_saved_login(host))
            .await
            .map_err(|_| "saved_login_unavailable")?
            .filter(|login| login.email == email)
            .map(|login| login.password)
            .ok_or("saved_login_unavailable")?,
        None => return Err("login_rejected"),
    };
    let session = authenticate(host, email, &password).await?;
    state
        .with_sessions(move |account, sessions| {
            let email = session.email.clone();
            let remember_failed = remember
                && !using_saved
                && account
                    .write_saved_login(
                        host,
                        RememberedLogin {
                            email: email.clone(),
                            password,
                        },
                    )
                    .is_err();
            let can_restore =
                account.store_session(sessions, host, session, remember && !remember_failed)?;
            Ok(LoginResult {
                account: email,
                remember_failed,
                session_only: !can_restore,
            })
        })
        .await
}

async fn file_metadata(
    http: &Client,
    host: &str,
    id: &str,
    hash: &str,
    session: &Session,
) -> Result<Value, &'static str> {
    let cookie = format!("remix_userid={}; remix_userkey={}", session.id, session.key);
    let response = http
        .get(format!("https://{host}/eapi/book/{id}/{hash}/file"))
        .header("source", "android")
        .header("accept", "application/json")
        .header("remix-userid", &session.id)
        .header("remix-userkey", &session.key)
        .header("cookie", &cookie)
        .send()
        .await
        .map_err(network)?;
    envelope(response, false).await
}

#[tauri::command]
pub async fn zlib_download(
    state: State<'_, Account>,
    site: Option<String>,
    id: String,
    hash: String,
) -> Result<ipc::Response, &'static str> {
    if id.is_empty()
        || id.len() > 32
        || !id.bytes().all(|b| b.is_ascii_digit())
        || hash.is_empty()
        || hash.len() > 128
        || !hash.bytes().all(|b| b.is_ascii_alphanumeric())
    {
        return Err("file_unavailable");
    }
    let host = site_host(site.as_deref())?;
    let mut session = state
        .session_for(host, None)
        .await?
        .ok_or("login_required")?;
    let http = client(25)?;
    let body = match file_metadata(&http, host, &id, &hash, &session).await {
        Err("login_required") => {
            session = state
                .session_for(host, Some(session))
                .await?
                .ok_or("login_required")?;
            match file_metadata(&http, host, &id, &hash, &session).await {
                Err("login_required") => {
                    let lock = state.auth_lock(host)?;
                    let _guard = lock.lock().await;
                    state
                        .with_sessions(move |account, sessions| {
                            if sessions.get(host) == Some(&session) {
                                account.clear_session(sessions, host, false)?;
                            }
                            Ok(())
                        })
                        .await?;
                    return Err("login_required");
                }
                result => result?,
            }
        }
        result => result?,
    };
    let cookie = format!("remix_userid={}; remix_userkey={}", session.id, session.key);
    let link = [
        &body["file"]["downloadLink"],
        &body["downloadLink"],
        &body["url"],
        &body["link"],
    ]
    .into_iter()
    .filter_map(Value::as_str)
    .find(|s| !s.is_empty())
    .ok_or("file_unavailable")?;
    let base = Url::parse(&format!("https://{host}")).map_err(|_| "invalid_response")?;
    let mut url = base.join(link).map_err(|_| "invalid_response")?;
    let http = client(240)?;
    for _ in 0..6 {
        if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() {
            return Err("file_unavailable");
        }
        let mut request = http.get(url.clone()).header("referer", base.as_str());
        if url.origin() == base.origin() {
            request = request.header("cookie", &cookie);
        }
        let mut response = request.send().await.map_err(network)?;
        if response.status().is_redirection() {
            let location = response
                .headers()
                .get("location")
                .and_then(|v| v.to_str().ok())
                .ok_or("file_unavailable")?;
            url = url.join(location).map_err(|_| "file_unavailable")?;
            continue;
        }
        if !response.status().is_success() {
            return Err("file_unavailable");
        }
        let mime = response
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        if mime.contains("text/html") || mime.contains("application/json") {
            return Err("file_unavailable");
        }
        if response
            .content_length()
            .is_some_and(|n| n > MAX_BYTES as u64)
        {
            return Err("too_large");
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(network)? {
            if chunk.len() > MAX_BYTES - bytes.len() {
                return Err("too_large");
            }
            bytes.extend_from_slice(&chunk);
        }
        if bytes.is_empty() {
            return Err("file_unavailable");
        }
        return Ok(ipc::Response::new(bytes));
    }
    Err("file_unavailable")
}
