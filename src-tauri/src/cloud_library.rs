//! The Dropbox library sync.
//!
//! Dropbox works on every platform the app runs on: it stores one sidecar per
//! book plus the book's original and offline assets, and it is reached over
//! plain HTTP.
//!
//! The sign-in is a PKCE flow in the system browser (the in-app browser on
//! Android) that comes back to the loopback server. The tokens live in the
//! system keyring and are refreshed on their own afterwards.

use crate::cloud_paths;
use crate::db::DbState;
use crate::dropbox_oauth;
use crate::library_sync::{self, CloudInventoryDelta, SyncTarget, Transport, CONFLICT};
use crate::oauth_common::{self, now_secs};
use keyring::Entry;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::io::{Seek, SeekFrom, Write};
use std::path::Path;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;
use tauri::{AppHandle, Emitter};

const FAILED: &str = "cloudSyncFailed";
const EXPIRED: &str = "cloudExpired";
const NOT_CONFIGURED: &str = "cloudNotConfigured";
const NOT_CONNECTED: &str = "cloudNotConnected";
const STORAGE: &str = "cloudStorageUnavailable";
const CANCELLED: &str = "cancelled";
const UNKNOWN_PROVIDER: &str = "cloudUnknownProvider";

const DROPBOX_API_URL: &str = "https://api.dropboxapi.com/2";
const DROPBOX_CONTENT_URL: &str = "https://content.dropboxapi.com/2";

/// The size of one part of an asset that is too big for a single upload.
///
/// Dropbox refuses a single upload long before a big comic archive is a
/// problem (it stops at 150 MB), so an asset above this size travels as
/// several parts plus a manifest that names them.
const ASSET_PART_BYTES: usize = 32 * 1024 * 1024;

/// The cloud the library is kept in.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Provider {
    Dropbox,
}

impl Provider {
    fn parse(name: &str) -> Result<Self, String> {
        match name {
            "dropbox" => Ok(Self::Dropbox),
            _ => Err(UNKNOWN_PROVIDER.to_owned()),
        }
    }

    fn name(self) -> &'static str {
        match self {
            Self::Dropbox => "dropbox",
        }
    }
}

/// What the settings panel needs to know about the cloud sync.
#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudLibraryStatus {
    pub dropbox_supported: bool,
    pub provider: Option<String>,
    pub account: Option<String>,
    pub account_id: Option<String>,
    pub connected: bool,
    pub last_sync: Option<u64>,
    pub library_changed: bool,
}

/// The token of one cloud, as it is kept in the keyring.
#[derive(Clone, Deserialize, Serialize)]
struct Credential {
    provider: String,
    subject: String,
    label: Option<String>,
    access_token: String,
    refresh_token: Option<String>,
    expires_at: Option<u64>,
}

/// The token of one cloud, together with the place it is refreshed into.
struct Session {
    entry: Entry,
    credential: Mutex<Credential>,
    /// Serializes OAuth refreshes across concurrent sidecar transfers so 6
    /// in-flight tasks never trigger a refresh stampede or Keychain write race.
    refresh_lock: tokio::sync::Mutex<()>,
}

impl Session {
    fn new(entry: Entry, credential: Credential) -> Self {
        Self {
            entry,
            credential: Mutex::new(credential),
            refresh_lock: tokio::sync::Mutex::new(()),
        }
    }

    fn subject(&self) -> String {
        self.credential
            .lock()
            .map(|credential| credential.subject.clone())
            .unwrap_or_default()
    }

    /// The token to call the cloud with, refreshed when it is about to expire.
    async fn access_token(&self) -> Result<String, String> {
        {
            let credential = self.credential.lock().map_err(|_| FAILED.to_owned())?;
            let expired = credential
                .expires_at
                .map(|at| at <= now_secs() + 60)
                .unwrap_or(false);
            if !expired {
                return Ok(credential.access_token.clone());
            }
        }
        let _guard = self.refresh_lock.lock().await;
        // Double-check after acquiring the lock: another concurrent task may
        // have just finished refreshing the token.
        let refresh = {
            let credential = self.credential.lock().map_err(|_| FAILED.to_owned())?;
            let expired = credential
                .expires_at
                .map(|at| at <= now_secs() + 60)
                .unwrap_or(false);
            if !expired {
                return Ok(credential.access_token.clone());
            }
            credential.refresh_token.clone()
        };
        let Some(refresh) = refresh else {
            return Err(EXPIRED.to_owned());
        };
        let (token, expires_in) = refresh_dropbox(&refresh).await?;
        {
            let mut credential = self.credential.lock().map_err(|_| FAILED.to_owned())?;
            credential.access_token = token.clone();
            credential.expires_at = Some(now_secs() + expires_in);
            let value = credential.clone();
            drop(credential);
            oauth_common::save_secret(&self.entry, &value).map_err(|_| STORAGE.to_owned())?;
        }
        Ok(token)
    }

    /// Force a single serialized refresh when Dropbox returns HTTP 401 on a
    /// token whose local `expires_at` had not elapsed yet.
    async fn force_refresh(&self, rejected_token: &str) -> Result<String, String> {
        let _guard = self.refresh_lock.lock().await;
        let refresh = {
            let credential = self.credential.lock().map_err(|_| FAILED.to_owned())?;
            if credential.access_token != rejected_token {
                return Ok(credential.access_token.clone());
            }
            credential.refresh_token.clone()
        };
        let Some(refresh) = refresh else {
            return Err(EXPIRED.to_owned());
        };
        let (token, expires_in) = refresh_dropbox(&refresh).await?;
        {
            let mut credential = self.credential.lock().map_err(|_| FAILED.to_owned())?;
            credential.access_token = token.clone();
            credential.expires_at = Some(now_secs() + expires_in);
            let value = credential.clone();
            drop(credential);
            oauth_common::save_secret(&self.entry, &value).map_err(|_| STORAGE.to_owned())?;
        }
        Ok(token)
    }
}

/// The Dropbox transport.
///
/// Book sidecars and their assets live in the app folder of the account, which
/// only this app can see.
struct DropboxTransport {
    session: Session,
}

#[derive(Deserialize)]
struct DropboxEntry {
    name: String,
    rev: Option<String>,
    /// The path of the entry inside the app folder, e.g. `/books/<hash>/file.json`.
    #[serde(default)]
    path_lower: Option<String>,
    /// The same path with the original case of every name in it.
    #[serde(default)]
    path_display: Option<String>,
    #[serde(rename = ".tag", default)]
    tag: Option<String>,
    #[serde(default)]
    size: u64,
    #[serde(default)]
    server_modified: Option<String>,
}

#[derive(Deserialize)]
struct DropboxFile {
    rev: String,
}

impl DropboxTransport {
    /// The account the sync runs with has to be the one that is connected.
    fn check_account(&self, target: &SyncTarget<'_>) -> Result<(), String> {
        if target.account != self.session.subject() {
            return Err(FAILED.to_owned());
        }
        Ok(())
    }

}

/// One entry per asset name, the copy in a folder beating the flat root.
///
/// A drive that is being reorganised can hold the same asset twice for a
/// moment: in the folder it belongs to now, and at the flat root an older
/// build left it in. The foldered copy is the one that counts.
fn newest_entries(entries: Vec<DropboxEntry>) -> BTreeMap<String, DropboxEntry> {
    let mut map: BTreeMap<String, DropboxEntry> = BTreeMap::new();
    for entry in entries {
        if entry.tag.as_deref() == Some("deleted") {
            continue;
        }
        let depth = folder_depth(&entry);
        let replace = match map.get(&entry.name) {
            None => true,
            Some(existing) => depth > folder_depth(existing),
        };
        if replace {
            map.insert(entry.name.clone(), entry);
        }
    }
    map
}

/// How deep in the app folder an entry lives; the root counts as one.
fn folder_depth(entry: &DropboxEntry) -> usize {
    entry
        .path_lower
        .as_deref()
        .map(|path| path.matches('/').count())
        .unwrap_or(1)
}

impl Transport for DropboxTransport {
    async fn list_cloud_inventory_delta(
        &self,
        target: &SyncTarget<'_>,
        cursor: Option<&str>,
    ) -> Result<CloudInventoryDelta, String> {
        self.check_account(target)?;
        let (entries, next_cursor, reset) =
            dropbox_list_named_entries_delta(&self.session, cursor).await?;
        let mut deleted_names = Vec::new();
        for entry in &entries {
            if entry.tag.as_deref() == Some("deleted") {
                deleted_names.push(entry.name.clone());
            }
        }
        let live = newest_entries(entries);
        // A file that moved into its folder is reported as removed and as added
        // in the same scan. It is still there, so it is not a removal.
        deleted_names.retain(|name| !live.contains_key(name));
        let mut upserted_sidecars = Vec::new();
        let mut upserted_names = Vec::new();
        for (name, entry) in live {
            if name.starts_with("plip-book-v2-") && name.ends_with(".json") {
                if let Some(rev) = entry.rev {
                    upserted_sidecars.push((name.clone(), rev));
                }
            }
            upserted_names.push(name);
        }
        Ok(CloudInventoryDelta {
            reset,
            cursor: next_cursor,
            upserted_sidecars,
            upserted_names,
            deleted_names,
        })
    }

    async fn list_cloud_inventory(
        &self,
        target: &SyncTarget<'_>,
    ) -> Result<(Vec<(String, String)>, Option<BTreeSet<String>>), String> {
        self.check_account(target)?;
        let (entries, _, _) = dropbox_list_named_entries_delta(&self.session, None).await?;
        let mut sidecars = Vec::new();
        let mut all_names = BTreeSet::new();
        for (name, entry) in newest_entries(entries) {
            if name.starts_with("plip-book-v2-") && name.ends_with(".json") {
                if let Some(rev) = entry.rev {
                    sidecars.push((name.clone(), rev));
                }
            }
            all_names.insert(name);
        }
        Ok((sidecars, Some(all_names)))
    }

    async fn list_book_sidecars(
        &self,
        target: &SyncTarget<'_>,
    ) -> Result<Vec<(String, String)>, String> {
        Ok(self.list_cloud_inventory(target).await?.0)
    }

    async fn fetch_book_sidecar(
        &self,
        target: &SyncTarget<'_>,
        asset_name: &str,
    ) -> Result<Option<Vec<u8>>, String> {
        self.check_account(target)?;
        dropbox_download_named(&self.session, asset_name).await
    }

    async fn save_book_sidecar(
        &self,
        target: &SyncTarget<'_>,
        asset_name: &str,
        bytes: Vec<u8>,
        version: Option<&str>,
    ) -> Result<String, String> {
        self.check_account(target)?;
        dropbox_upload_sidecar(&self.session, asset_name, bytes, version).await
    }

    async fn fetch_shard(
        &self,
        target: &SyncTarget<'_>,
        asset_name: &str,
    ) -> Result<Option<Vec<u8>>, String> {
        self.check_account(target)?;
        load_named_asset(&self.session, asset_name).await
    }

    async fn fetch_shard_file(
        &self,
        target: &SyncTarget<'_>,
        asset_name: &str,
        path: &Path,
    ) -> Result<Option<()>, String> {
        self.check_account(target)?;
        load_named_asset_file(&self.session, asset_name, path).await
    }

    async fn shard_stored(
        &self,
        target: &SyncTarget<'_>,
        asset_name: &str,
    ) -> Result<Option<bool>, String> {
        self.check_account(target)?;
        named_asset_stored(&self.session, asset_name).await
    }

    async fn save_shard(
        &self,
        target: &SyncTarget<'_>,
        asset_name: &str,
        bytes: Vec<u8>,
    ) -> Result<(), String> {
        self.check_account(target)?;
        store_named_asset(&self.session, asset_name, bytes).await
    }

    async fn save_shard_file(
        &self,
        target: &SyncTarget<'_>,
        asset_name: &str,
        path: &Path,
    ) -> Result<(), String> {
        self.check_account(target)?;
        store_named_asset_file(&self.session, asset_name, path).await
    }

    async fn delete_shard(
        &self,
        target: &SyncTarget<'_>,
        asset_name: &str,
    ) -> Result<(), String> {
        self.check_account(target)?;
        remove_named_asset(&self.session, asset_name).await
    }

    async fn save_shard_reader(
        &self,
        target: &SyncTarget<'_>,
        asset_name: &str,
        size: u64,
        read: &(dyn Fn(usize, usize) -> Result<Vec<u8>, String> + Sync),
    ) -> Result<(), String> {
        self.check_account(target)?;
        store_named_asset_reader(&self.session, asset_name, size, read).await
    }
}

/// Turn an answer of the cloud into a reason to give up.
fn check_status(status: reqwest::StatusCode, conflict: bool) -> Result<(), String> {
    match status.as_u16() {
        200..=299 => Ok(()),
        401 | 403 => Err(EXPIRED.to_owned()),
        409 | 412 if conflict => Err(CONFLICT.to_owned()),
        code => {
            eprintln!("[cloud-sync] Dropbox request failed with HTTP {code}");
            Err(FAILED.to_owned())
        }
    }
}

fn is_retryable_dropbox_status(status: reqwest::StatusCode) -> bool {
    matches!(status.as_u16(), 429 | 500 | 502 | 503 | 504)
}

fn retry_delay_for(attempt: usize, response: Option<&reqwest::Response>) -> Duration {
    if let Some(secs) = response
        .and_then(|res| res.headers().get(reqwest::header::RETRY_AFTER))
        .and_then(|val| val.to_str().ok())
        .and_then(|s| s.trim().parse::<u64>().ok())
    {
        return Duration::from_secs(secs.clamp(1, 15));
    }
    const BACKOFF_MS: [u64; 3] = [500, 1_500, 3_500];
    Duration::from_millis(BACKOFF_MS[attempt.min(BACKOFF_MS.len() - 1)])
}

/// Retry transient Dropbox failures (network hiccups, 429 rate limits, 5xx)
/// with bounded exponential backoff while respecting `Retry-After`, and refresh
/// the OAuth token once automatically if Dropbox responds with HTTP 401.
async fn send_authed_with_retry<F, Fut>(
    session: &Session,
    op: &str,
    mut build_and_send: F,
) -> Result<reqwest::Response, String>
where
    F: FnMut(String) -> Fut,
    Fut: std::future::Future<Output = Result<reqwest::Response, reqwest::Error>>,
{
    const MAX_ATTEMPTS: usize = 4;
    let mut token = session.access_token().await?;
    let mut refreshed_on_401 = false;
    for attempt in 0..MAX_ATTEMPTS {
        match build_and_send(token.clone()).await {
            Ok(response) => {
                if response.status().as_u16() == 401 && !refreshed_on_401 {
                    refreshed_on_401 = true;
                    token = session.force_refresh(&token).await?;
                    continue;
                }
                if attempt + 1 < MAX_ATTEMPTS && is_retryable_dropbox_status(response.status()) {
                    let delay = retry_delay_for(attempt, Some(&response));
                    eprintln!(
                        "[cloud-sync] Dropbox {op} returned HTTP {}, retrying in {}ms",
                        response.status().as_u16(),
                        delay.as_millis()
                    );
                    tokio::time::sleep(delay).await;
                    continue;
                }
                return Ok(response);
            }
            Err(error) => {
                if attempt + 1 < MAX_ATTEMPTS {
                    let delay = retry_delay_for(attempt, None);
                    eprintln!(
                        "[cloud-sync] Dropbox {op} transport error ({error}), retrying in {}ms",
                        delay.as_millis()
                    );
                    tokio::time::sleep(delay).await;
                    continue;
                }
                eprintln!("[cloud-sync] Dropbox {op} failed after retries: {error}");
                return Err(FAILED.to_owned());
            }
        }
    }
    Err(FAILED.to_owned())
}

/// A new Dropbox token for an account that signed in before.
async fn refresh_dropbox(refresh_token: &str) -> Result<(String, u64), String> {
    let client_id = dropbox_oauth::app_key().ok_or(NOT_CONFIGURED.to_owned())?;
    #[derive(Deserialize)]
    struct Refreshed {
        access_token: String,
        expires_in: Option<u64>,
    }
    let http = oauth_common::http_client(30, FAILED)?;
    let response = http
        .post(dropbox_oauth::TOKEN_URL)
        .form(&[
            ("grant_type", "refresh_token"),
            ("refresh_token", refresh_token),
            ("client_id", client_id.as_str()),
        ])
        .send()
        .await
        .map_err(|_| FAILED.to_owned())?;
    if !response.status().is_success() {
        return Err(EXPIRED.to_owned());
    }
    let token: Refreshed = response.json().await.map_err(|_| FAILED.to_owned())?;
    Ok((token.access_token, token.expires_in.unwrap_or(14_400)))
}

/// The keyring entry the token of one cloud is kept in.
fn credential_entry(app: &AppHandle, provider: Provider) -> Result<Entry, String> {
    oauth_common::keyring_entry(app, "cloud-library", provider.name()).map_err(|_| STORAGE.to_owned())
}

/// The cloud that is connected, if there is one.
fn connected_provider(app: &AppHandle) -> Result<Option<(Provider, Credential)>, String> {
    let provider = Provider::Dropbox;
    let entry = credential_entry(app, provider)?;
    let credential =
        oauth_common::load_secret::<Credential>(&entry).map_err(|_| STORAGE.to_owned())?;
    Ok(credential.map(|cred| (provider, cred)))
}

/// The state of the cloud sync.
async fn status(app: &AppHandle, db: &DbState) -> Result<CloudLibraryStatus, String> {
    let mut status = CloudLibraryStatus {
        dropbox_supported: dropbox_oauth::app_key().is_some(),
        ..Default::default()
    };
    let Some((provider, credential)) = connected_provider(app)? else {
        return Ok(status);
    };
    status.provider = Some(provider.name().to_owned());
    status.account = Some(
        credential
            .label
            .clone()
            .unwrap_or_else(|| credential.subject.clone()),
    );
    status.account_id = Some(credential.subject.clone());
    status.connected = true;
    let key = library_sync::sidecar_baseline_key(provider.name(), &credential.subject);
    let conn = db.0.lock().map_err(|_| "cloudDatabase".to_owned())?;
    status.last_sync = library_sync::read_kv::<library_sync::Baseline>(&conn, &key)
        .ok()
        .flatten()
        .and_then(|baseline| baseline.last_sync);
    Ok(status)
}

/// Resolve a shared device-event channel credential using the authenticated Dropbox folder,
/// caching it in the system keyring per account so launches connect to SSE immediately.
#[tauri::command]
pub async fn cloud_library_device_secret(app: AppHandle) -> Result<String, String> {
    const ASSET: &str = "plip-device-channel-v1.key";
    let Some((provider, credential)) = connected_provider(&app)? else {
        return Err(NOT_CONNECTED.to_owned());
    };
    let cache_key = format!("{}-device-secret-{}", provider.name(), digest_bytes(credential.subject.as_bytes()));
    let cache_entry = oauth_common::keyring_entry(&app, "cloud-library", &cache_key).ok();
    if let Some(entry) = cache_entry.as_ref() {
        if let Ok(Some(cached)) = oauth_common::load_secret::<String>(entry) {
            if cached.len() == 64 && cached.bytes().all(|byte| byte.is_ascii_hexdigit()) {
                return Ok(cached);
            }
        }
    }
    let session = Session::new(credential_entry(&app, provider)?, credential);
    for _ in 0..3 {
        if let Some(bytes) = dropbox_download_named(&session, ASSET).await? {
            let secret = String::from_utf8(bytes).map_err(|_| FAILED.to_owned())?;
            if secret.len() != 64 || !secret.bytes().all(|byte| byte.is_ascii_hexdigit()) {
                return Err(FAILED.to_owned());
            }
            if let Some(entry) = cache_entry.as_ref() {
                let _ = oauth_common::save_secret(entry, &secret);
            }
            return Ok(secret);
        }
        let secret = format!("{}{}", oauth_common::random_hex_16(FAILED)?, oauth_common::random_hex_16(FAILED)?);
        match dropbox_upload_sidecar(&session, ASSET, secret.as_bytes().to_vec(), None).await {
            Ok(_) => {
                if let Some(entry) = cache_entry.as_ref() {
                    let _ = oauth_common::save_secret(entry, &secret);
                }
                return Ok(secret);
            }
            Err(error) if error == CONFLICT => continue,
            Err(error) => return Err(error),
        }
    }
    Err(CONFLICT.to_owned())
}

/// What the settings panel needs to know about the cloud sync.
#[tauri::command]
pub async fn cloud_library_status(
    app: AppHandle,
    db: tauri::State<'_, DbState>,
) -> Result<CloudLibraryStatus, String> {
    status(&app, &db).await
}

/// Connect a cloud to the library.
#[tauri::command]
pub async fn cloud_library_connect(
    app: AppHandle,
    db: tauri::State<'_, DbState>,
    provider: String,
) -> Result<CloudLibraryStatus, String> {
    let provider = Provider::parse(&provider)?;
    let credential = sign_in_dropbox(&app).await?;
    let entry = credential_entry(&app, provider)?;
    oauth_common::save_secret(&entry, &credential).map_err(|_| STORAGE.to_owned())?;
    status(&app, &db).await
}

/// Cancel an in-flight cloud OAuth browser sign-in so the UI never stays blocked.
#[tauri::command]
pub async fn cloud_library_cancel_connect(app: AppHandle) {
    dropbox_oauth::cancel_authorize(&app);
}

/// Let go of the cloud the library is kept in.
#[tauri::command]
pub async fn cloud_library_disconnect(
    app: AppHandle,
    db: tauri::State<'_, DbState>,
) -> Result<CloudLibraryStatus, String> {
    if let Some((provider, credential)) = connected_provider(&app)? {
        let entry = credential_entry(&app, provider)?;
        oauth_common::delete_secret(&entry).map_err(|_| STORAGE.to_owned())?;
        let cache_key = format!("{}-device-secret-{}", provider.name(), digest_bytes(credential.subject.as_bytes()));
        if let Ok(secret_entry) = oauth_common::keyring_entry(&app, "cloud-library", &cache_key) {
            let _ = oauth_common::delete_secret(&secret_entry);
        }
    }
    status(&app, &db).await
}

/// How far one book's page-pack download has gotten.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct BookPageDownloadProgress {
    book_id: String,
    received: u64,
    total: u64,
}

/// Download this book's page pictures, if the cloud has them.
///
/// A library sync does not say how far along one file is. This fetches only
/// that pack and reports the bytes already read. A book with no pack returns
/// false and leaves whatever is already on the device alone.
#[tauri::command]
pub async fn download_book_page_pack(app: AppHandle, book_id: String) -> Result<bool, String> {
    if !crate::book_id::valid_book_id(&book_id) {
        return Err("bad_asset_request".to_owned());
    }
    let Some((provider, credential)) = connected_provider(&app)? else {
        return Err(NOT_CONNECTED.to_owned());
    };
    let session = Session::new(credential_entry(&app, provider)?, credential);
    let asset = library_sync::page_pack_asset_name(&book_id);
    let emit_app = app.clone();
    let emit_id = book_id.clone();
    let mut report = move |received: u64, total: u64| {
        let _ = emit_app.emit(
            "book-page-download",
            BookPageDownloadProgress {
                book_id: emit_id.clone(),
                received,
                total,
            },
        );
    };
    let Some(bytes) = load_named_asset_reporting(&session, &asset, &mut report).await? else {
        return Ok(false);
    };
    let dir = crate::book_assets::pages_directory(&app, &book_id)?;
    tauri::async_runtime::spawn_blocking(move || {
        crate::book_assets::install_downloaded_page_pack(&dir, &bytes)
    })
    .await
    .map_err(|_| FAILED.to_owned())?
}

/// Download one book's cloud-synced video/audio media file into
/// `MediaArchive/{bookId}.bin` using resumable 4 MB Range chunks and live
/// progress events (`book-media-download`).
///
/// Interrupted downloads keep their `.partial` file on disk so a retry resumes
/// from the last flushed chunk instead of restarting a multi-hundred-MB file
/// from byte 0.
#[tauri::command]
pub async fn download_book_media(
    app: AppHandle,
    db: tauri::State<'_, DbState>,
    book_id: String,
) -> Result<bool, String> {
    if !crate::book_id::valid_book_id(&book_id) {
        return Err("bad_asset_request".to_owned());
    }
    static IN_FLIGHT: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
    struct FlightGuard(String);
    impl Drop for FlightGuard {
        fn drop(&mut self) {
            if let Some(set) = IN_FLIGHT.get() {
                if let Ok(mut guard) = set.lock() {
                    guard.remove(&self.0);
                }
            }
        }
    }
    {
        let set = IN_FLIGHT.get_or_init(|| Mutex::new(HashSet::new()));
        let mut guard = set.lock().map_err(|_| FAILED.to_owned())?;
        if !guard.insert(book_id.clone()) {
            return Err("mediaDownloadInProgress".to_owned());
        }
    }
    let _flight = FlightGuard(book_id.clone());

    let expected_asset = library_sync::media_asset_name(&book_id);
    let expected_hash: Option<String> = {
        let db_arc = std::sync::Arc::clone(&db.0);
        let id = book_id.clone();
        let asset_name = expected_asset.clone();
        tauri::async_runtime::spawn_blocking(move || -> Result<Option<String>, String> {
            let conn = db_arc.lock().map_err(|_| FAILED.to_owned())?;
            let meta_json: Option<String> = conn
                .query_row("SELECT data FROM books WHERE id = ?1", [&id], |row| row.get(0))
                .ok();
            let Some(meta_json) = meta_json else {
                return Ok(None);
            };
            let Ok(value) = serde_json::from_str::<serde_json::Value>(&meta_json) else {
                return Ok(None);
            };
            if let Some(asset) = value.get("mediaAsset").and_then(|v| v.as_str()) {
                if asset != asset_name {
                    return Ok(None);
                }
            }
            Ok(value
                .get("mediaHash")
                .and_then(|v| v.as_str())
                .map(str::to_owned))
        })
        .await
        .map_err(|_| FAILED.to_owned())??
    };

    let dir = crate::media_archive::root_for(&app)?;
    let dest = dir.join(format!("{book_id}.bin"));
    let temp = dir.join(format!("{book_id}.bin.partial"));

    // Fast path: already present on disk with matching hash (or non-empty if unpinned).
    let already_present = {
        let dest_clone = dest.clone();
        let expected_hash_clone = expected_hash.clone();
        tauri::async_runtime::spawn_blocking(move || {
            let Ok(meta) = std::fs::metadata(&dest_clone) else {
                return false;
            };
            if !meta.is_file() || meta.len() == 0 {
                return false;
            }
            match expected_hash_clone.as_deref() {
                Some(expected) => library_sync::file_digest(&dest_clone).ok().as_deref() == Some(expected),
                None => true,
            }
        })
        .await
        .unwrap_or(false)
    };
    if already_present {
        let len = std::fs::metadata(&dest).map(|m| m.len()).unwrap_or(1);
        let _ = app.emit(
            "book-media-download",
            BookPageDownloadProgress {
                book_id: book_id.clone(),
                received: len,
                total: len,
            },
        );
        return Ok(true);
    }

    let Some((provider, credential)) = connected_provider(&app)? else {
        return Err(NOT_CONNECTED.to_owned());
    };
    let session = Session::new(credential_entry(&app, provider)?, credential);
    let emit_app = app.clone();
    let emit_id = book_id.clone();
    let mut report = move |received: u64, total: u64| {
        let _ = emit_app.emit(
            "book-media-download",
            BookPageDownloadProgress {
                book_id: emit_id.clone(),
                received,
                total,
            },
        );
    };

    let Some(total) =
        dropbox_download_file_resumable(&session, &expected_asset, &temp, &mut report).await?
    else {
        let _ = std::fs::remove_file(&temp);
        return Ok(false);
    };

    if let Some(expected) = expected_hash {
        let temp_clone = temp.clone();
        let verified = tauri::async_runtime::spawn_blocking(move || {
            library_sync::file_digest(&temp_clone).ok().as_deref() == Some(expected.as_str())
        })
        .await
        .unwrap_or(false);
        if !verified {
            let _ = std::fs::remove_file(&temp);
            return Err(FAILED.to_owned());
        }
    }

    std::fs::rename(&temp, &dest).map_err(|_| FAILED.to_owned())?;
    let _ = app.emit(
        "book-media-download",
        BookPageDownloadProgress {
            book_id,
            received: total,
            total,
        },
    );
    Ok(true)
}

/// Read one asset back, reporting bytes as they arrive, joining parts when it was split.
async fn load_named_asset_reporting(
    session: &Session,
    asset_name: &str,
    report: &mut impl FnMut(u64, u64),
) -> Result<Option<Vec<u8>>, String> {
    validate_named_asset_name(asset_name)?;
    let manifest_name = asset_manifest_name(asset_name);
    if let Some(manifest_bytes) = dropbox_download_named(session, &manifest_name).await? {
        let manifest: AssetPartsManifest =
            serde_json::from_slice(&manifest_bytes).map_err(|_| FAILED.to_owned())?;
        if manifest.version != 1
            || manifest.asset != asset_name
            || manifest.size == 0
            || manifest.parts.is_empty()
        {
            return Err(FAILED.to_owned());
        }
        let mut bytes = Vec::with_capacity(manifest.size as usize);
        report(0, manifest.size);
        for part in &manifest.parts {
            if !append_named_download(session, part, &mut bytes, manifest.size, report).await? {
                return Err(FAILED.to_owned());
            }
        }
        if bytes.len() as u64 != manifest.size || digest_bytes(&bytes) != manifest.digest {
            return Err(FAILED.to_owned());
        }
        report(manifest.size, manifest.size);
        return Ok(Some(bytes));
    }
    let mut bytes = Vec::new();
    if !append_named_download(session, asset_name, &mut bytes, 0, report).await? {
        return Ok(None);
    }
    Ok(Some(bytes))
}

/// Append one named file to `into`.
///
/// `overall` is the size of the whole asset when this file is one part of it.
/// Zero means this file is the whole asset, so its own length is the total.
/// A missing file returns false.
async fn append_named_download(
    session: &Session,
    asset_name: &str,
    into: &mut Vec<u8>,
    overall: u64,
    report: &mut impl FnMut(u64, u64),
) -> Result<bool, String> {
    validate_named_asset_name(asset_name)?;
    for path in cloud_paths::candidate_paths(asset_name) {
        cloud_paths::validate_asset_path(&path)?;
        let token = session.access_token().await?;
        let argument = serde_json::json!({ "path": format!("/{path}") });
        let http = oauth_common::http_client(180, FAILED)?;
        let mut response = http
            .post(format!("{DROPBOX_CONTENT_URL}/files/download"))
            .bearer_auth(&token)
            .header("Dropbox-API-Arg", argument.to_string())
            .send()
            .await
            .map_err(|_| FAILED.to_owned())?;
        if response.status().as_u16() == 409 {
            // Not in this folder; the flat root is the other place it can be.
            continue;
        }
        check_status(response.status(), false)?;
        let file_total = response.content_length().unwrap_or(0);
        let total = if overall > 0 { overall } else { file_total };
        let start = into.len() as u64;
        if overall == 0 {
            report(0, total);
        }
        let mut last = start;
        while let Some(chunk) = response.chunk().await.map_err(|_| FAILED.to_owned())? {
            into.extend_from_slice(&chunk);
            let received = into.len() as u64;
            if received - last >= 512 * 1024 || (total > 0 && received >= total) {
                last = received;
                report(received, total);
            }
        }
        let got = into.len() as u64 - start;
        if file_total > 0 && got != file_total {
            return Err(FAILED.to_owned());
        }
        let received = into.len() as u64;
        if total > 0 && last != received {
            report(received, total);
        }
        return Ok(true);
    }
    Ok(false)
}

/// Sync the library with the cloud it is kept in.
#[tauri::command]
pub async fn cloud_library_sync(
    app: AppHandle,
    db: tauri::State<'_, DbState>,
) -> Result<CloudLibraryStatus, String> {
    let Some((provider, credential)) = connected_provider(&app)? else {
        return Err(NOT_CONNECTED.to_owned());
    };
    let subject = credential.subject.clone();
    let entry = credential_entry(&app, provider)?;
    let guard = || -> Result<(), String> { Ok(()) };
    // Phones keep the translations they generate as a temporary reading
    // aid only: they still receive every translation the cloud carries,
    // but they never upload their own. The desktop remains the device
    // that produces the authoritative whole-book translations.
    let publish_translations = !(cfg!(target_os = "ios") || cfg!(target_os = "android"));
    // Mobile devices download large MediaArchive videos on demand via
    // `download_book_media` (resumable 4 MB Range chunks with live UI progress)
    // so regular cloud sync completes in seconds instead of blocking on 200+ MB files.
    let auto_download_media = !(cfg!(target_os = "ios") || cfg!(target_os = "android"));
    // The books' comic archives live beside the database; the sync hands
    // downloaded archives back to this folder and reads the local ones from
    // here when uploading.
    let archives = crate::comic_archive::archives_root(&app).unwrap_or_default();
    let changed = {
            let session = Session::new(entry, credential);
            // Files an older build left at the root move into the folder of
            // their book. A failure here does not stop the sync itself.
            if let Err(error) = reorganize_app_folder(&session).await {
                eprintln!("[cloud-sync] could not tidy the drive into folders: {error}");
            }
            let transport = DropboxTransport { session };
            library_sync::sync_book_sidecars_with_media(
                &transport,
                &db,
                &subject,
                provider.name(),
                &guard,
                library_sync::SidecarSyncOptions {
                    archives_dir: Some(archives.as_path()),
                    publish_translations,
                    auto_download_media,
                },
            )
            .await?
        };
    let mut status = status(&app, &db).await?;
    status.library_changed = changed;
    Ok(status)
}

/// Move the files an older build left at the root into the folder they belong to.
///
/// A book's offline translation and offline voice end up next to the book.
/// A flat copy is deleted only when the folder already holds the same bytes.
async fn reorganize_app_folder(session: &Session) -> Result<(), String> {
    let entries = dropbox_list_named_entries(session).await?;
    let rows: Vec<(String, String, u64, String)> = entries
        .iter()
        .filter(|entry| entry.tag.as_deref() == Some("file"))
        .filter(|entry| entry.name.starts_with("plip-"))
        .map(|entry| {
            (
                entry.name.clone(),
                relative_path_of(entry),
                entry.size,
                entry.server_modified.clone().unwrap_or_default(),
            )
        })
        .collect();
    let mut voice_folders: BTreeMap<String, String> = BTreeMap::new();
    let mut manifests: Vec<(String, String)> = Vec::new();
    for (name, path, _, _) in &rows {
        let Some(pack_id) = cloud_paths::audiobook_pack_id(name) else {
            continue;
        };
        if let Some(folder) = cloud_paths::book_folder_of_path(path) {
            voice_folders.insert(pack_id.to_owned(), folder.to_owned());
        } else if name.ends_with("-manifest.json") {
            manifests.push((pack_id.to_owned(), path.clone()));
        }
    }
    for (pack_id, path) in manifests {
        if voice_folders.contains_key(&pack_id) {
            continue;
        }
        let Some(bytes) = dropbox_download_path(session, &path).await? else {
            continue;
        };
        let Ok(value) = serde_json::from_slice::<serde_json::Value>(&bytes) else {
            continue;
        };
        let Some(book_id) = value.get("bookId").and_then(serde_json::Value::as_str) else {
            continue;
        };
        if book_id.is_empty() {
            continue;
        }
        voice_folders.insert(
            pack_id,
            format!("{}/{}", cloud_paths::BOOKS_FOLDER, cloud_paths::book_hash(book_id)),
        );
    }
    let listed: Vec<cloud_paths::ListedFile<'_>> = rows
        .iter()
        .map(|(name, path, size, modified)| cloud_paths::ListedFile {
            name,
            path,
            size: *size,
            modified,
        })
        .collect();
    let plan = cloud_paths::plan_layout(&listed, &voice_folders);
    if plan.moves.is_empty() && plan.replaces.is_empty() && plan.merges.is_empty() && plan.removals.is_empty() {
        return Ok(());
    }
    eprintln!(
        "[cloud-sync] tidying the drive: {} move, {} replace, {} merge, {} leftover copies go",
        plan.moves.len(),
        plan.replaces.len(),
        plan.merges.len(),
        plan.removals.len()
    );
    dropbox_move_paths(session, &plan.moves).await?;
    let replaced: Vec<String> = plan.replaces.iter().map(|(_, to)| to.clone()).collect();
    dropbox_delete_paths(session, &replaced).await?;
    dropbox_move_paths(session, &plan.replaces).await?;
    for (from, to) in &plan.merges {
        merge_book_record_copies(session, from, to).await?;
    }
    dropbox_delete_paths(session, &plan.removals).await?;
    Ok(())
}

/// Keep the edits from both copies of one book's record, then drop the flat one.
///
/// The copy in the folder and the copy an older build left at the root can
/// each hold a change the other does not. Per record, the higher revision wins.
async fn merge_book_record_copies(session: &Session, from: &str, to: &str) -> Result<(), String> {
    let Some(home_bytes) = dropbox_download_path(session, to).await? else {
        return Ok(());
    };
    let Some(flat_bytes) = dropbox_download_path(session, from).await? else {
        return Ok(());
    };
    let Ok(home) = serde_json::from_slice::<serde_json::Value>(&home_bytes) else {
        return Ok(());
    };
    let Ok(flat) = serde_json::from_slice::<serde_json::Value>(&flat_bytes) else {
        return Ok(());
    };
    let merged = merge_book_record_json(home, flat);
    let bytes = serde_json::to_vec(&merged).map_err(|_| FAILED.to_owned())?;
    dropbox_upload_path(session, to, bytes).await?;
    dropbox_delete_path(session, from).await?;
    Ok(())
}

/// Combine two copies of a book record. The higher revision of each entry wins.
fn merge_book_record_json(home: serde_json::Value, flat: serde_json::Value) -> serde_json::Value {
    let mut out = home.clone();
    let Some(object) = out.as_object_mut() else {
        return home;
    };
    for field in ["entries", "translations", "translation_shards"] {
        if home.get(field).is_none() && flat.get(field).is_none() {
            continue;
        }
        object.insert(field.to_owned(), merge_revision_maps(home.get(field), flat.get(field)));
    }
    let newer = |value: &serde_json::Value| {
        value
            .get("tasks")
            .and_then(|tasks| tasks.get("updatedAt"))
            .and_then(serde_json::Value::as_u64)
            .unwrap_or(0)
    };
    if newer(&flat) > newer(&home) {
        if let Some(tasks) = flat.get("tasks") {
            object.insert("tasks".to_owned(), tasks.clone());
        }
    }
    out
}

fn merge_revision_maps(home: Option<&serde_json::Value>, flat: Option<&serde_json::Value>) -> serde_json::Value {
    let mut out = home
        .and_then(serde_json::Value::as_object)
        .cloned()
        .unwrap_or_default();
    let Some(extra) = flat.and_then(serde_json::Value::as_object) else {
        return serde_json::Value::Object(out);
    };
    for (key, value) in extra {
        let revision = |item: &serde_json::Value| item.get("revision").and_then(serde_json::Value::as_u64).unwrap_or(0);
        let replace = out.get(key).map(|home| revision(value) > revision(home)).unwrap_or(true);
        if replace {
            out.insert(key.clone(), value.clone());
        }
    }
    serde_json::Value::Object(out)
}

/// Move many files, making the folders they land in first.
///
/// One file that is already at the destination does not stop the others.
async fn dropbox_move_paths(session: &Session, moves: &[(String, String)]) -> Result<(), String> {
    let mut ready = Vec::new();
    for (from, to) in moves {
        if cloud_paths::validate_asset_path(from).is_err() || cloud_paths::validate_asset_path(to).is_err() {
            continue;
        }
        dropbox_ensure_folders(session, to).await?;
        ready.push((from.clone(), to.clone()));
    }
    for chunk in ready.chunks(200) {
        let entries: Vec<serde_json::Value> = chunk
            .iter()
            .map(|(from, to)| serde_json::json!({ "from_path": format!("/{from}"), "to_path": format!("/{to}") }))
            .collect();
        let body = serde_json::json!({ "entries": entries, "autorename": false }).to_string();
        dropbox_batch(session, "files/move_batch_v2", "files/move_batch/check_v2", body).await?;
    }
    Ok(())
}

/// Remove many files. A file that is already gone is not an error.
async fn dropbox_delete_paths(session: &Session, paths: &[String]) -> Result<(), String> {
    let paths: Vec<&String> = paths
        .iter()
        .filter(|path| cloud_paths::validate_asset_path(path).is_ok())
        .collect();
    for chunk in paths.chunks(200) {
        let entries: Vec<serde_json::Value> = chunk
            .iter()
            .map(|path| serde_json::json!({ "path": format!("/{path}") }))
            .collect();
        let body = serde_json::json!({ "entries": entries }).to_string();
        dropbox_batch(session, "files/delete_batch", "files/delete_batch/check", body).await?;
    }
    Ok(())
}

/// Run one Dropbox batch call, waiting when Dropbox does the work in the background.
async fn dropbox_batch(
    session: &Session,
    endpoint: &str,
    check_endpoint: &str,
    body: String,
) -> Result<(), String> {
    let http = oauth_common::http_client(60, FAILED)?;
    let url = format!("{DROPBOX_API_URL}/{endpoint}");
    let response = send_authed_with_retry(session, endpoint, |token| {
        http.post(&url)
            .bearer_auth(token)
            .header("Content-Type", "application/json")
            .body(body.clone())
            .send()
    })
    .await?;
    check_status(response.status(), false)?;
    let mut value: serde_json::Value = response.json().await.map_err(|_| FAILED.to_owned())?;
    if value.get(".tag").and_then(serde_json::Value::as_str) == Some("async_job_id") {
        let job = value
            .get("async_job_id")
            .and_then(serde_json::Value::as_str)
            .ok_or_else(|| FAILED.to_owned())?
            .to_owned();
        value = dropbox_await_batch(session, check_endpoint, &job).await?;
    }
    if let Some(entries) = value.get("entries").and_then(serde_json::Value::as_array) {
        for entry in entries {
            if entry.get(".tag").and_then(serde_json::Value::as_str) == Some("failure") {
                eprintln!("[cloud-sync] a drive tidy step was skipped: {entry}");
            }
        }
    }
    Ok(())
}

/// Wait until a batch Dropbox accepted in the background has finished.
async fn dropbox_await_batch(
    session: &Session,
    check_endpoint: &str,
    job: &str,
) -> Result<serde_json::Value, String> {
    let http = oauth_common::http_client(30, FAILED)?;
    let url = format!("{DROPBOX_API_URL}/{check_endpoint}");
    let body = serde_json::json!({ "async_job_id": job }).to_string();
    for _ in 0..60 {
        tokio::time::sleep(Duration::from_secs(1)).await;
        let response = send_authed_with_retry(session, check_endpoint, |token| {
            http.post(&url)
                .bearer_auth(token)
                .header("Content-Type", "application/json")
                .body(body.clone())
                .send()
        })
        .await?;
        check_status(response.status(), false)?;
        let value: serde_json::Value = response.json().await.map_err(|_| FAILED.to_owned())?;
        if value.get(".tag").and_then(serde_json::Value::as_str) != Some("in_progress") {
            return Ok(value);
        }
    }
    Err(FAILED.to_owned())
}

fn validate_named_asset_name(name: &str) -> Result<(), String> {
    let allowed_prefix = name.starts_with("plip-audiobook-v1-")
        || name.starts_with("plip-book-v2-")
        || name.starts_with("plip-book-v1-")
        || name.starts_with("plip-comic-v1-")
        || name.starts_with("plip-pdf-v1-")
        || name.starts_with("plip-file-v2-")
        || name.starts_with("plip-media-v1-")
        || name.starts_with("plip-pages-v1-")
        || name.starts_with("plip-trans-v1-")
        || name.starts_with("plip-part-v1-")
        || name.starts_with("plip-parts-v1-")
        || name == cloud_paths::COLLECTIONS_ASSET
        || name == cloud_paths::AGENT_CONVERSATIONS_ASSET;
    if !allowed_prefix || name.len() > 160 {
        return Err("invalidAssetName".to_owned());
    }
    if name.contains("..")
        || !name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
    {
        return Err("invalidAssetName".to_owned());
    }
    Ok(())
}

/// The folders that were already created in the connected app folder.
///
/// Dropbox has no "write this file and create the folders on the way" mode,
/// so the folders are made once and then remembered for the rest of the run.
fn created_folders() -> &'static Mutex<HashSet<String>> {
    static FOLDERS: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
    FOLDERS.get_or_init(|| Mutex::new(HashSet::new()))
}

/// Make sure every folder a path lives in exists.
async fn dropbox_ensure_folders(session: &Session, path: &str) -> Result<(), String> {
    let mut prefix = String::new();
    let segments: Vec<&str> = path.split('/').collect();
    for segment in segments.iter().take(segments.len().saturating_sub(1)) {
        if prefix.is_empty() {
            prefix = (*segment).to_owned();
        } else {
            prefix = format!("{prefix}/{segment}");
        }
        let folder = prefix.clone();
        if created_folders().lock().map_err(|_| FAILED.to_owned())?.contains(&folder) {
            continue;
        }
        dropbox_create_folder(session, &folder).await?;
        created_folders()
            .lock()
            .map_err(|_| FAILED.to_owned())?
            .insert(folder);
    }
    Ok(())
}

/// Create one folder, ignoring the answer that says it is already there.
async fn dropbox_create_folder(session: &Session, folder: &str) -> Result<(), String> {
    cloud_paths::validate_asset_path(folder)?;
    let token = session.access_token().await?;
    let http = oauth_common::http_client(30, FAILED)?;
    let response = http
        .post(format!("{DROPBOX_API_URL}/files/create_folder_v2"))
        .bearer_auth(&token)
        .header("Content-Type", "application/json")
        .body(
            serde_json::json!({ "path": format!("/{folder}"), "autorename": false }).to_string(),
        )
        .send()
        .await
        .map_err(|_| FAILED.to_owned())?;
    let status = response.status();
    // A conflict here only means the folder is already there.
    if status.as_u16() == 409 {
        return Ok(());
    }
    check_status(status, false)?;
    Ok(())
}

/// The path an asset lives at and the revision it has there.
///
/// An asset that an older build left at the flat root is still found there,
/// so a drive that predates the folders keeps working.
async fn dropbox_existing_asset(
    session: &Session,
    asset_name: &str,
) -> Result<Option<(String, Option<String>)>, String> {
    for path in cloud_paths::candidate_paths(asset_name) {
        match dropbox_asset_metadata(session, &path).await? {
            Some((_, rev)) => return Ok(Some((path, rev))),
            None => continue,
        }
    }
    Ok(None)
}

/// The revision of the file at one path, or `None` when it is not there.
///
/// `Err` means the answer could not be read, which the caller must not
/// mistake for "the file is gone".
async fn dropbox_asset_metadata(
    session: &Session,
    path: &str,
) -> Result<Option<(String, Option<String>)>, String> {
    cloud_paths::validate_asset_path(path)?;
    let token = session.access_token().await?;
    let http = oauth_common::http_client(30, FAILED)?;
    let response = http
        .post(format!("{DROPBOX_API_URL}/files/get_metadata"))
        .bearer_auth(&token)
        .header("Content-Type", "application/json")
        .body(serde_json::json!({ "path": format!("/{path}") }).to_string())
        .send()
        .await
        .map_err(|_| FAILED.to_owned())?;
    match response.status().as_u16() {
        200 => {
            let file: DropboxFile = response.json().await.map_err(|_| FAILED.to_owned())?;
            Ok(Some((path.to_owned(), Some(file.rev))))
        }
        409 => {
            let missing = response
                .text()
                .await
                .map(|body| body.contains("not_found"))
                .unwrap_or(false);
            if missing {
                Ok(None)
            } else {
                Err(FAILED.to_owned())
            }
        }
        _ => Err(FAILED.to_owned()),
    }
}


/// The folder an asset lives in on the drive, found by looking the drive over.
///
/// The offline voice of a book sits in the folder of that book, and the folder
/// is what tells a device where to look for it.
pub(crate) async fn find_named_asset_folder(
    app: &AppHandle,
    asset_name: &str,
) -> Result<Option<String>, String> {
    let Some((provider, credential)) = connected_provider(app)? else {
        return Ok(None);
    };
    let entry = credential_entry(app, provider)?;
    let session = Session::new(entry, credential);
    let entries = dropbox_list_named_entries(&session).await?;
    for entry in entries {
        if entry.tag.as_deref() == Some("deleted") || entry.name != asset_name {
            continue;
        }
        let path = relative_path_of(&entry);
        return Ok(Some(cloud_paths::folder_of(&path).to_owned()));
    }
    Ok(None)
}

/// Remove one file that lives at a path inside the app folder.
pub(crate) async fn delete_named_asset_path(app: &AppHandle, path: &str) -> Result<(), String> {
    cloud_paths::validate_asset_path(path)?;
    let Some((provider, credential)) = connected_provider(app)? else {
        return Ok(());
    };
    let entry = credential_entry(app, provider)?;
    let session = Session::new(entry, credential);
    dropbox_delete_path(&session, path).await
}

/// The path of an entry inside the app folder, without the leading slash.
fn relative_path_of(entry: &DropboxEntry) -> String {
    entry
        .path_display
        .as_deref()
        .or(entry.path_lower.as_deref())
        .map(|path| path.trim_start_matches('/').to_owned())
        .unwrap_or_else(|| entry.name.clone())
}

/// The manifest that lists the parts one big asset was split into.
///
/// The manifest travels under its own name; each part under a name that
/// carries the index of the part, so a download knows how many parts to
/// expect and can refuse a manifest that does not match them.
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct AssetPartsManifest {
    version: u8,
    /// The name of the asset the parts belong to.
    asset: String,
    /// The digest of the whole asset, so a download can check the parts.
    digest: String,
    /// The size of the whole asset in bytes.
    size: u64,
    /// The names of the parts, in order.
    parts: Vec<String>,
}

/// The name of the manifest of one asset.
pub(crate) fn asset_manifest_name(asset_name: &str) -> String {
    format!("plip-parts-v1-{}.json", digest_bytes(asset_name.as_bytes()))
}

fn digest_bytes(data: &[u8]) -> String {
    format!("{:x}", Sha256::digest(data))
}

/// The Dropbox argument that finishes an upload as one file.
///
/// The pieces already sent belong to `session_id`. Finishing commits them to
/// `asset_name` itself, not to a part file.
fn upload_commit_argument(asset_path: &str, session_id: &str, offset: u64) -> serde_json::Value {
    serde_json::json!({
        "cursor": { "session_id": session_id, "offset": offset },
        "commit": {
            "path": format!("/{asset_path}"),
            "mode": "overwrite",
            "autorename": false,
            "mute": true,
        }
    })
}

/// Upload bytes as one file.
///
/// Dropbox refuses a single request once the body is too large, so a big file
/// is appended to one upload session and then committed under its own name.
/// The drive shows one file either way.
async fn dropbox_upload_whole(
    session: &Session,
    asset_name: &str,
    size: u64,
    read: &(dyn Fn(usize, usize) -> Result<Vec<u8>, String> + Sync),
) -> Result<(), String> {
    validate_named_asset_name(asset_name)?;
    let path = cloud_paths::asset_path(asset_name);
    dropbox_ensure_folders(session, &path).await?;
    if size == 0 {
        return Err(FAILED.to_owned());
    }
    if size <= ASSET_PART_BYTES as u64 {
        let bytes = read(0, size as usize)?;
        if bytes.len() as u64 != size {
            return Err(FAILED.to_owned());
        }
        return dropbox_upload_path(session, &path, bytes).await;
    }
    const CHUNK: usize = 8 * 1024 * 1024;
    let token = session.access_token().await?;
    let first_len = CHUNK.min(size as usize);
    let first = read(0, first_len)?;
    if first.len() != first_len {
        return Err(FAILED.to_owned());
    }
    let started = oauth_common::http_client(300, FAILED)?
        .post(format!("{DROPBOX_CONTENT_URL}/files/upload_session/start"))
        .bearer_auth(&token)
        .header("Dropbox-API-Arg", r#"{"close":false}"#)
        .header("Content-Type", "application/octet-stream")
        .body(first)
        .send()
        .await
        .map_err(|_| FAILED.to_owned())?;
    check_status(started.status(), false)?;
    let started: serde_json::Value = started.json().await.map_err(|_| FAILED.to_owned())?;
    let session_id = started
        .get("session_id")
        .and_then(|value| value.as_str())
        .ok_or_else(|| FAILED.to_owned())?
        .to_owned();
    let mut offset = first_len as u64;
    while offset < size {
        let want = CHUNK.min((size - offset) as usize);
        let chunk = read(offset as usize, want)?;
        if chunk.len() != want {
            return Err(FAILED.to_owned());
        }
        let finishing = offset + want as u64 >= size;
        let argument = if finishing {
            upload_commit_argument(&path, &session_id, offset)
        } else {
            serde_json::json!({
                "cursor": { "session_id": session_id, "offset": offset },
                "close": false,
            })
        };
        let url = if finishing {
            format!("{DROPBOX_CONTENT_URL}/files/upload_session/finish")
        } else {
            format!("{DROPBOX_CONTENT_URL}/files/upload_session/append_v2")
        };
        let response = oauth_common::http_client(300, FAILED)?
            .post(url)
            .bearer_auth(&token)
            .header("Dropbox-API-Arg", argument.to_string())
            .header("Content-Type", "application/octet-stream")
            .body(chunk)
            .send()
            .await
            .map_err(|_| FAILED.to_owned())?;
        check_status(response.status(), false)?;
        offset += want as u64;
    }
    Ok(())
}

/// Store one asset as one cloud file.
///
/// A large file is sent in pieces, but those pieces belong to one upload and
/// the drive ends up with a single file under `asset_name`. Older files that
/// were stored as separate parts are still read by the download path.
async fn store_named_asset(
    session: &Session,
    asset_name: &str,
    bytes: Vec<u8>,
) -> Result<(), String> {
    let size = bytes.len() as u64;
    dropbox_upload_whole(session, asset_name, size, &|offset, length| {
        let end = offset.saturating_add(length).min(bytes.len());
        if offset >= bytes.len() {
            return Ok(Vec::new());
        }
        Ok(bytes[offset..end].to_vec())
    })
    .await
}

/// Store one file from disk as one cloud file.
///
/// The file is read in pieces, so it does not have to fit in memory, and the
/// drive still shows a single file.
async fn store_named_asset_file(
    session: &Session,
    asset_name: &str,
    path: &Path,
) -> Result<(), String> {
    let size = std::fs::metadata(path)
        .map_err(|_| FAILED.to_owned())?
        .len();
    let file = Mutex::new(std::fs::File::open(path).map_err(|_| FAILED.to_owned())?);
    dropbox_upload_whole(session, asset_name, size, &|offset, length| {
        use std::io::{Read, Seek, SeekFrom};
        let mut file = file.lock().map_err(|_| FAILED.to_owned())?;
        file.seek(SeekFrom::Start(offset as u64))
            .map_err(|_| FAILED.to_owned())?;
        let mut buf = vec![0u8; length];
        file.read_exact(&mut buf).map_err(|_| FAILED.to_owned())?;
        Ok(buf)
    })
    .await
}

/// Store one asset whose bytes are read on demand as one cloud file.
///
/// The original PDF of a book can be far larger than the memory of the device,
/// so the caller hands over a reader that serves one chunk at a time. The
/// chunks belong to one file on the drive.
async fn store_named_asset_reader(
    session: &Session,
    asset_name: &str,
    size: u64,
    read: &(dyn Fn(usize, usize) -> Result<Vec<u8>, String> + Sync),
) -> Result<(), String> {
    dropbox_upload_whole(session, asset_name, size, read).await
}

/// Read one asset back, joining the parts when it was split.
async fn load_named_asset(
    session: &Session,
    asset_name: &str,
) -> Result<Option<Vec<u8>>, String> {
    validate_named_asset_name(asset_name)?;
    let manifest_name = asset_manifest_name(asset_name);
    let manifest_bytes = dropbox_download_named(session, &manifest_name).await?;
    if let Some(manifest_bytes) = manifest_bytes {
        let manifest: AssetPartsManifest =
            serde_json::from_slice(&manifest_bytes).map_err(|_| FAILED.to_owned())?;
        if manifest.version != 1 || manifest.asset != asset_name {
            return Err(FAILED.to_owned());
        }
        let mut bytes = Vec::with_capacity(manifest.size as usize);
        for part in &manifest.parts {
            let part_bytes = dropbox_download_named(session, part).await?;
            let Some(part_bytes) = part_bytes else {
                return Err(FAILED.to_owned());
            };
            bytes.extend_from_slice(&part_bytes);
        }
        if bytes.len() as u64 != manifest.size || digest_bytes(&bytes) != manifest.digest {
            return Err(FAILED.to_owned());
        }
        return Ok(Some(bytes));
    }
    dropbox_download_named(session, asset_name).await
}

/// Remove an asset and, when it was split, its parts and its manifest.
async fn remove_named_asset(session: &Session, asset_name: &str) -> Result<(), String> {
    validate_named_asset_name(asset_name)?;
    let manifest_name = asset_manifest_name(asset_name);
    let manifest_bytes = dropbox_download_named(session, &manifest_name).await?;
    if let Some(manifest_bytes) = manifest_bytes {
        if let Ok(manifest) =
            serde_json::from_slice::<AssetPartsManifest>(&manifest_bytes)
        {
            for part in &manifest.parts {
                dropbox_delete_named(session, part).await?;
            }
        }
        dropbox_delete_named(session, &manifest_name).await?;
    }
    dropbox_delete_named(session, asset_name).await?;
    Ok(())
}

/// Upload one file to one path, making the folders it lives in first.
async fn dropbox_upload_path(session: &Session, path: &str, bytes: Vec<u8>) -> Result<(), String> {
    cloud_paths::validate_asset_path(path)?;
    dropbox_ensure_folders(session, path).await?;
    let argument = serde_json::json!({
        "path": format!("/{path}"),
        "mode": "overwrite",
        "autorename": false,
        "mute": true,
    })
    .to_string();
    let http = oauth_common::http_client(180, FAILED)?;
    let url = format!("{DROPBOX_CONTENT_URL}/files/upload");
    let response = send_authed_with_retry(session, "upload", |token| {
        http.post(&url)
            .bearer_auth(token)
            .header("Dropbox-API-Arg", &argument)
            .header("Content-Type", "application/octet-stream")
            .body(bytes.clone())
            .send()
    })
    .await?;
    check_status(response.status(), false)?;
    Ok(())
}

/// The mode an upload has to use to keep the revision the caller read.
///
/// A file that now lives in a folder is written in place; a file that an older
/// build left at the flat root is moved into its folder and the old copy is
/// removed once the new one is there.
fn sidecar_upload_target(
    asset_name: &str,
    existing: Option<(String, Option<String>)>,
    version: Option<&str>,
) -> Result<(String, SidecarUploadMode), String> {
    let foldered = cloud_paths::asset_path(asset_name);
    let Some((existing_path, existing_rev)) = existing else {
        return Ok((foldered, SidecarUploadMode::Create));
    };
    match version {
        None => return Err(CONFLICT.to_owned()),
        Some(version) => {
            if existing_rev.as_deref() != Some(version) {
                return Err(CONFLICT.to_owned());
            }
        }
    }
    if existing_path == foldered {
        Ok((foldered, SidecarUploadMode::Update))
    } else {
        Ok((foldered, SidecarUploadMode::Move))
    }
}

/// How one sidecar upload keeps the revision it was based on.
enum SidecarUploadMode {
    /// The file is not there yet.
    Create,
    /// The file is there and its revision is the one the caller read.
    Update,
    /// The file is at the flat root and moves into its folder.
    Move,
}

async fn dropbox_upload_sidecar(
    session: &Session,
    asset_name: &str,
    bytes: Vec<u8>,
    version: Option<&str>,
) -> Result<String, String> {
    let existing = dropbox_existing_asset(session, asset_name).await?;
    let (path, mode) = sidecar_upload_target(asset_name, existing, version)?;
    let upload_mode = match mode {
        // Nothing is there yet, so the file is created.
        SidecarUploadMode::Create => serde_json::json!("add"),
        // The revision the caller read is the one the file still has.
        SidecarUploadMode::Update => serde_json::json!({ ".tag": "update", "update": version }),
        // The file moves into its folder, where nothing is in the way.
        SidecarUploadMode::Move => serde_json::json!("overwrite"),
    };
    cloud_paths::validate_asset_path(&path)?;
    dropbox_ensure_folders(session, &path).await?;
    let argument = serde_json::json!({
        "path": format!("/{path}"),
        "mode": upload_mode,
        "autorename": false,
        "mute": true,
    })
    .to_string();
    let http = oauth_common::http_client(180, FAILED)?;
    let url = format!("{DROPBOX_CONTENT_URL}/files/upload");
    let response = send_authed_with_retry(session, "upload_sidecar", |token| {
        http.post(&url)
            .bearer_auth(token)
            .header("Dropbox-API-Arg", &argument)
            .header("Content-Type", "application/octet-stream")
            .body(bytes.clone())
            .send()
    })
    .await?;
    if response.status().as_u16() == 409 {
        return Err(CONFLICT.to_owned());
    }
    check_status(response.status(), false)?;
    let file: DropboxFile = response.json().await.map_err(|_| FAILED.to_owned())?;
    if matches!(mode, SidecarUploadMode::Move) {
        // The file now lives in its folder; the flat copy can go.
        if let Some(legacy) = cloud_paths::legacy_path(asset_name) {
            dropbox_delete_path(session, &legacy).await?;
        }
    }
    Ok(file.rev)
}

/// Whether a named asset is stored. A large one lives as parts plus a
/// manifest, not under its own name. `Ok(None)` means the answer could not
/// be read; the caller must not upload again just in case.
async fn named_asset_stored(session: &Session, asset_name: &str) -> Result<Option<bool>, String> {
    validate_named_asset_name(asset_name)?;
    match dropbox_path_exists(session, &asset_manifest_name(asset_name)).await? {
        Some(true) => return Ok(Some(true)),
        Some(false) => {}
        None => return Ok(None),
    }
    dropbox_path_exists(session, asset_name).await
}

async fn dropbox_path_exists(session: &Session, asset_name: &str) -> Result<Option<bool>, String> {
    for path in cloud_paths::candidate_paths(asset_name) {
        match dropbox_path_exists_at(session, &path).await? {
            Some(true) => return Ok(Some(true)),
            Some(false) => continue,
            None => return Ok(None),
        }
    }
    Ok(Some(false))
}

/// Whether one path holds a file, or nothing when the answer could not be read.
async fn dropbox_path_exists_at(session: &Session, path: &str) -> Result<Option<bool>, String> {
    cloud_paths::validate_asset_path(path)?;
    let token = session.access_token().await?;
    let http = oauth_common::http_client(30, FAILED)?;
    let response = http
        .post(format!("{DROPBOX_API_URL}/files/get_metadata"))
        .bearer_auth(token)
        .header("Content-Type", "application/json")
        .body(serde_json::json!({ "path": format!("/{path}") }).to_string())
        .send()
        .await
        .map_err(|_| FAILED.to_owned())?;
    match response.status().as_u16() {
        200 => Ok(Some(true)),
        409 => {
            let missing = response
                .text()
                .await
                .map(|body| body.contains("not_found"))
                .unwrap_or(false);
            if missing { Ok(Some(false)) } else { Ok(None) }
        }
        _ => Ok(None),
    }
}

async fn dropbox_download_named(session: &Session, asset_name: &str) -> Result<Option<Vec<u8>>, String> {
    for path in cloud_paths::candidate_paths(asset_name) {
        if let Some(bytes) = dropbox_download_path(session, &path).await? {
            return Ok(Some(bytes));
        }
    }
    Ok(None)
}

/// Download the file at one path, or nothing when it is not there.
async fn dropbox_download_path(session: &Session, path: &str) -> Result<Option<Vec<u8>>, String> {
    cloud_paths::validate_asset_path(path)?;
    let argument = serde_json::json!({ "path": format!("/{path}") }).to_string();
    let http = oauth_common::http_client(180, FAILED)?;
    let url = format!("{DROPBOX_CONTENT_URL}/files/download");
    let response = send_authed_with_retry(session, "download", |token| {
        http.post(&url)
            .bearer_auth(token)
            .header("Dropbox-API-Arg", &argument)
            .send()
    })
    .await?;
    let status = response.status();
    if status.as_u16() == 409 {
        return Ok(None);
    }
    check_status(status, false)?;
    let bytes = response.bytes().await.map_err(|_| FAILED.to_owned())?;
    Ok(Some(bytes.to_vec()))
}

/// The size of the file at one path, or nothing when it is not there.
async fn dropbox_file_size_at(session: &Session, path: &str) -> Result<Option<u64>, String> {
    cloud_paths::validate_asset_path(path)?;
    let http = oauth_common::http_client(30, FAILED)?;
    let url = format!("{DROPBOX_API_URL}/files/get_metadata");
    let body = serde_json::json!({ "path": format!("/{path}") }).to_string();
    let response = send_authed_with_retry(session, "get_metadata", |token| {
        http.post(&url)
            .bearer_auth(token)
            .header("Content-Type", "application/json")
            .body(body.clone())
            .send()
    })
    .await?;
    let status = response.status();
    if status.as_u16() == 409 {
        let missing = response
            .text()
            .await
            .map(|text| text.contains("not_found"))
            .unwrap_or(false);
        return if missing { Ok(None) } else { Err(FAILED.to_owned()) };
    }
    check_status(status, false)?;
    let value: serde_json::Value = response.json().await.map_err(|_| FAILED.to_owned())?;
    Ok(value.get("size").and_then(|v| v.as_u64()))
}

/// The path an asset lives at and the size of the file there.
///
/// The folder the asset belongs to is tried first; the flat root an older
/// build left it in comes second.
async fn dropbox_resolve_size(
    session: &Session,
    asset_name: &str,
) -> Result<Option<(String, u64)>, String> {
    for path in cloud_paths::candidate_paths(asset_name) {
        if let Some(size) = dropbox_file_size_at(session, &path).await? {
            return Ok(Some((path, size)));
        }
    }
    Ok(None)
}

/// Download a large cloud asset in resumable 4 MB `Range` chunks into `temp_path`.
///
/// Progress is reported continuously and each completed chunk is flushed to disk;
/// transient errors leave `.partial` intact so the next attempt resumes at the
/// last completed byte offset.
async fn dropbox_download_file_resumable(
    session: &Session,
    asset_name: &str,
    temp_path: &Path,
    report: &mut impl FnMut(u64, u64),
) -> Result<Option<u64>, String> {
    const CHUNK_BYTES: u64 = 4 * 1024 * 1024;
    const CHUNK_RETRIES: usize = 3;
    validate_named_asset_name(asset_name)?;
    let Some((path, total)) = dropbox_resolve_size(session, asset_name).await? else {
        return Ok(None);
    };
    if total == 0 {
        return Ok(None);
    }
    if let Some(parent) = temp_path.parent() {
        std::fs::create_dir_all(parent).map_err(|_| FAILED.to_owned())?;
    }
    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(temp_path)
        .map_err(|_| FAILED.to_owned())?;
    let existing = file.metadata().map_err(|_| FAILED.to_owned())?.len();
    let mut offset = if existing > total {
        file.set_len(0).map_err(|_| FAILED.to_owned())?;
        0
    } else {
        existing
    };
    file.seek(SeekFrom::Start(offset))
        .map_err(|_| FAILED.to_owned())?;
    report(offset, total);

    let argument = serde_json::json!({ "path": format!("/{path}") }).to_string();
    let url = format!("{DROPBOX_CONTENT_URL}/files/download");
    let http = oauth_common::http_client(120, FAILED)?;

    while offset < total {
        let end = offset.saturating_add(CHUNK_BYTES - 1).min(total - 1);
        let expected = end - offset + 1;
        let range_header = format!("bytes={offset}-{end}");
        let mut chunk_ok = false;

        for retry in 0..CHUNK_RETRIES {
            file.set_len(offset).map_err(|_| FAILED.to_owned())?;
            file.seek(SeekFrom::Start(offset))
                .map_err(|_| FAILED.to_owned())?;

            let response = send_authed_with_retry(session, "download-range", |token| {
                http.post(&url)
                    .bearer_auth(token)
                    .header("Dropbox-API-Arg", &argument)
                    .header("Range", &range_header)
                    .send()
            })
            .await?;
            let status = response.status();
            if status.as_u16() == 409 {
                return Ok(None);
            }
            check_status(status, false)?;
            let is_full_body = status.as_u16() == 200;
            if is_full_body && offset > 0 {
                // Server ignored Range header; restart cleanly from 0.
                offset = 0;
                file.set_len(0).map_err(|_| FAILED.to_owned())?;
                file.seek(SeekFrom::Start(0))
                    .map_err(|_| FAILED.to_owned())?;
            }
            let target_len = if is_full_body { total } else { expected };
            let mut response = response;
            let mut written = 0u64;
            let mut last_reported = offset;
            let mut stream_err = false;
            loop {
                match response.chunk().await {
                    Ok(Some(bytes)) => {
                        if file.write_all(&bytes).is_err() {
                            return Err(FAILED.to_owned());
                        }
                        written += bytes.len() as u64;
                        let now_received = offset + written;
                        if now_received.saturating_sub(last_reported) >= 256 * 1024
                            || now_received >= total
                        {
                            last_reported = now_received;
                            report(now_received.min(total), total);
                        }
                    }
                    Ok(None) => break,
                    Err(error) => {
                        eprintln!(
                            "[cloud-sync] media chunk {offset}-{end} stream error (attempt {}): {error}",
                            retry + 1
                        );
                        stream_err = true;
                        break;
                    }
                }
            }
            if !stream_err && written == target_len {
                file.flush().map_err(|_| FAILED.to_owned())?;
                offset += written;
                report(offset.min(total), total);
                chunk_ok = true;
                break;
            }
            let _ = file.set_len(offset);
            let _ = file.seek(SeekFrom::Start(offset));
            if retry + 1 < CHUNK_RETRIES {
                tokio::time::sleep(Duration::from_millis(800 * (retry as u64 + 1))).await;
            }
        }
        if !chunk_ok {
            return Err(FAILED.to_owned());
        }
    }
    Ok(Some(total))
}

/// Stream one download onto disk. A large page pack never has to sit whole in
/// memory; each chunk is written and dropped.
async fn dropbox_download_to_file(
    session: &Session,
    asset_name: &str,
    file: &mut std::fs::File,
    mut hasher: Option<&mut Sha256>,
) -> Result<Option<u64>, String> {
    let http = oauth_common::http_client(900, FAILED)?;
    let url = format!("{DROPBOX_CONTENT_URL}/files/download");
    let mut last_missing = false;
    for path in cloud_paths::candidate_paths(asset_name) {
        cloud_paths::validate_asset_path(&path)?;
        let argument = serde_json::json!({ "path": format!("/{path}") }).to_string();
        let response = send_authed_with_retry(session, "download-file", |token| {
            http.post(&url)
                .bearer_auth(token)
                .header("Dropbox-API-Arg", &argument)
                .send()
        })
        .await?;
        let status = response.status();
        if status.as_u16() == 409 {
            // Not in this folder; the flat root is the other place it can be.
            last_missing = true;
            continue;
        }
        check_status(status, false)?;
        let mut response = response;
        let mut size = 0u64;
        loop {
            let Some(chunk) = response.chunk().await.map_err(|_| FAILED.to_owned())? else {
                break;
            };
            file.write_all(&chunk).map_err(|_| FAILED.to_owned())?;
            if let Some(h) = hasher.as_deref_mut() {
                h.update(&chunk);
            }
            size += chunk.len() as u64;
        }
        return Ok(Some(size));
    }
    if last_missing {
        return Ok(None);
    }
    Err(FAILED.to_owned())
}

/// Read one asset onto disk, joining parts when it was split.
///
/// The chapter text is small enough to pass through memory. A page pack is
/// not: it is streamed into `path` and checked against the manifest there.
async fn load_named_asset_file(
    session: &Session,
    asset_name: &str,
    path: &Path,
) -> Result<Option<()>, String> {
    validate_named_asset_name(asset_name)?;
    let manifest_name = asset_manifest_name(asset_name);
    if let Some(manifest_bytes) = dropbox_download_named(session, &manifest_name).await? {
        let manifest: AssetPartsManifest =
            serde_json::from_slice(&manifest_bytes).map_err(|_| FAILED.to_owned())?;
        if manifest.version != 1 || manifest.asset != asset_name {
            return Err(FAILED.to_owned());
        }
        let mut file = std::fs::File::create(path).map_err(|_| FAILED.to_owned())?;
        let mut hasher = Sha256::new();
        let mut size = 0u64;
        for part in &manifest.parts {
            let Some(part_size) =
                dropbox_download_to_file(session, part, &mut file, Some(&mut hasher)).await?
            else {
                return Err(FAILED.to_owned());
            };
            size += part_size;
        }
        file.flush().map_err(|_| FAILED.to_owned())?;
        if size != manifest.size || format!("{:x}", hasher.finalize()) != manifest.digest {
            return Err(FAILED.to_owned());
        }
        return Ok(Some(()));
    }
    let mut file = std::fs::File::create(path).map_err(|_| FAILED.to_owned())?;
    let Some(_) = dropbox_download_to_file(session, asset_name, &mut file, None).await? else {
        drop(file);
        let _ = std::fs::remove_file(path);
        return Ok(None);
    };
    file.flush().map_err(|_| FAILED.to_owned())?;
    Ok(Some(()))
}

async fn dropbox_delete_named(session: &Session, asset_name: &str) -> Result<(), String> {
    for path in cloud_paths::candidate_paths(asset_name) {
        dropbox_delete_path(session, &path).await?;
    }
    Ok(())
}

/// Remove one file, ignoring the answer that says it is not there.
async fn dropbox_delete_path(session: &Session, path: &str) -> Result<(), String> {
    cloud_paths::validate_asset_path(path)?;
    let http = oauth_common::http_client(60, FAILED)?;
    let url = format!("{DROPBOX_API_URL}/files/delete_v2");
    let body = serde_json::json!({ "path": format!("/{path}") }).to_string();
    let response = send_authed_with_retry(session, "delete", |token| {
        http.post(&url)
            .bearer_auth(token)
            .header("Content-Type", "application/json")
            .body(body.clone())
            .send()
    })
    .await?;
    let status = response.status();
    if status.as_u16() == 409 {
        return Ok(());
    }
    check_status(status, false)?;
    Ok(())
}

/// Upload one file to a folder of the app folder.
///
/// The offline voice of a book belongs to the folder of that book, so the
/// caller knows the folder and the name of the file inside it.
pub(crate) async fn upload_named_asset_in(
    app: &AppHandle,
    folder: &str,
    asset_name: &str,
    bytes: Vec<u8>,
) -> Result<(), String> {
    validate_named_asset_name(asset_name)?;
    let path = cloud_paths::folder_path(folder, asset_name);
    cloud_paths::validate_asset_path(&path)?;
    let Some((provider, credential)) = connected_provider(app)? else {
        return Err(NOT_CONNECTED.to_owned());
    };
    let entry = credential_entry(app, provider)?;
    let session = Session::new(entry, credential);
    dropbox_upload_path(&session, &path, bytes).await
}

/// Download one file from a folder of the app folder.
pub(crate) async fn download_named_asset_in(
    app: &AppHandle,
    folder: &str,
    asset_name: &str,
) -> Result<Option<Vec<u8>>, String> {
    let path = cloud_paths::folder_path(folder, asset_name);
    cloud_paths::validate_asset_path(&path)?;
    let Some((provider, credential)) = connected_provider(app)? else {
        return Err(NOT_CONNECTED.to_owned());
    };
    let entry = credential_entry(app, provider)?;
    let session = Session::new(entry, credential);
    dropbox_download_path(&session, &path).await
}

/// List the names of every independent offline asset the connected cloud
/// holds, so a device can discover results another device left behind
/// (an audiobook manifest, a comic shard) without guessing their names.
///
/// Part files (`plip-part-v1-*`) and part manifests (`plip-parts-v1-*`) are
/// internal machinery and never surface here.
pub(crate) async fn list_named_assets(app: &AppHandle) -> Result<Vec<String>, String> {
    let Some((provider, credential)) = connected_provider(app)? else {
        return Err(NOT_CONNECTED.to_owned());
    };
    let entry = credential_entry(app, provider)?;
    let session = Session::new(entry, credential);
    let entries = dropbox_list_named_entries(&session).await?;
    Ok(entries
        .into_iter()
        .filter(|entry| entry.tag.as_deref() != Some("deleted"))
        .filter(|entry| {
            !entry.name.starts_with("plip-part-v1-") && !entry.name.starts_with("plip-parts-v1-")
        })
        .map(|entry| relative_path_of(&entry))
        .collect())
}

async fn dropbox_list_named_entries(session: &Session) -> Result<Vec<DropboxEntry>, String> {
    Ok(dropbox_list_named_entries_delta(session, None).await?.0)
}

/// List folder entries either incrementally from a persisted Dropbox `cursor`
/// (`list_folder/continue`) or from scratch (`list_folder`), automatically
/// falling back to a full scan (`reset = true`) if Dropbox invalidates an old cursor.
async fn dropbox_list_named_entries_delta(
    session: &Session,
    initial_cursor: Option<&str>,
) -> Result<(Vec<DropboxEntry>, Option<String>, bool), String> {
    let http = oauth_common::http_client(60, FAILED)?;
    let mut entries = Vec::new();
    let mut cursor: Option<String> = initial_cursor.map(str::to_owned);
    let mut reset = cursor.is_none();
    let mut last_cursor: Option<String> = None;
    for _ in 0..1000 {
        let using_cursor = cursor.is_some();
        let (endpoint, body) = match &cursor {
            Some(cursor) => (
                format!("{DROPBOX_API_URL}/files/list_folder/continue"),
                serde_json::json!({ "cursor": cursor }).to_string(),
            ),
            None => (
                format!("{DROPBOX_API_URL}/files/list_folder"),
                serde_json::json!({ "path": "", "recursive": true }).to_string(),
            ),
        };
        let response = send_authed_with_retry(session, "list_folder", |token| {
            http.post(&endpoint)
                .bearer_auth(token)
                .header("Content-Type", "application/json")
                .body(body.clone())
                .send()
        })
        .await?;
        // Dropbox returns HTTP 409 (`reset`) when an old cursor expired: restart cleanly from root.
        if using_cursor && response.status().as_u16() == 409 && !reset {
            eprintln!("[cloud-sync] Dropbox cursor expired, falling back to full folder listing");
            entries.clear();
            cursor = None;
            last_cursor = None;
            reset = true;
            continue;
        }
        check_status(response.status(), false)?;
        let page: DropboxNamePage = response.json().await.map_err(|_| FAILED.to_owned())?;
        entries.extend(page.entries);
        if !page.cursor.is_empty() {
            last_cursor = Some(page.cursor.clone());
        }
        cursor = page.has_more.then_some(page.cursor);
        if cursor.is_none() {
            break;
        }
    }
    Ok((entries, last_cursor, reset))
}

#[derive(Deserialize)]
struct DropboxNamePage {
    entries: Vec<DropboxEntry>,
    #[serde(default)]
    cursor: String,
    #[serde(default)]
    has_more: bool,
}

/// Sign in to Dropbox and keep a token that can call the files API.
async fn sign_in_dropbox(app: &AppHandle) -> Result<Credential, String> {
    let token = dropbox_oauth::authorize(app)
        .await
        .map_err(|error| match error {
            "cancelled" => CANCELLED.to_owned(),
            _ => FAILED.to_owned(),
        })?;
    Ok(Credential {
        provider: Provider::Dropbox.name().to_owned(),
        subject: token.account_id.clone(),
        label: Some(token.account_id),
        access_token: token.access_token,
        refresh_token: token.refresh_token,
        expires_at: token.expires_in.map(|seconds| now_secs() + seconds),
    })
}
