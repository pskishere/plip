//! The WebDAV library sync.
//!
//! WebDAV works on every platform the app runs on: it stores one sidecar per
//! book plus the book's original and offline assets inside the user's chosen
//! WebDAV folder over standard HTTP/HTTPS (including custom ports and
//! self-hosted servers such as Synology DSM, Nextcloud, Alist, or Jianguoyun).
//!
//! Credentials live in the system keyring (or encrypted app credential store on
//! macOS) and never leave the device except as Basic Auth to the configured
//! WebDAV endpoint.

use crate::cloud_paths;
use crate::db::DbState;
use crate::library_sync::{self, CloudInventoryDelta, SyncTarget, Transport, CONFLICT};
use crate::oauth_common;
use percent_encoding::percent_decode_str;
use reqwest::{Method, StatusCode, Url};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet, HashSet, VecDeque};
use std::io::{Seek, SeekFrom, Write};
use std::path::Path;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;
use tauri::{AppHandle, Emitter};

const FAILED: &str = "cloudSyncFailed";
const EXPIRED: &str = "cloudExpired";
const AUTH_FAILED: &str = "cloudAuthFailed";
const FORBIDDEN: &str = "cloudForbidden";
const INVALID_URL: &str = "cloudInvalidUrl";
const UNWRITABLE: &str = "cloudDirectoryUnwritable";
const NOT_CONNECTED: &str = "cloudNotConnected";
const STORAGE: &str = "cloudStorageUnavailable";

/// Uploads up to this size are buffered in memory so transient network errors
/// can be retried automatically. Larger files stream straight from disk so
/// mobile devices never have to hold a whole comic archive or video in RAM.
const BUFFERED_UPLOAD_LIMIT: u64 = 32 * 1024 * 1024;

/// Maximum concurrent `PROPFIND Depth: 1` requests when traversing a WebDAV
/// server that disallows `Depth: infinity` (e.g. Synology Apache `mod_dav` or
/// Jianguoyun).
const LIST_CONCURRENCY: usize = 6;

/// Maximum directory nesting depth scanned under the configured WebDAV root.
/// Plip stores files at depth 0 (root), 1 (`global/`, `tmp/`), or 2
/// (`books/<hash>/`), so 4 gives headroom while preventing symlink cycles.
const MAX_TRAVERSAL_DEPTH: usize = 4;

const PROPFIND_BODY: &str = r#"<?xml version="1.0" encoding="utf-8"?><D:propfind xmlns:D="DAV:"><D:prop><D:resourcetype/><D:getetag/><D:getcontentlength/><D:getlastmodified/></D:prop></D:propfind>"#;

/// The cloud the library is kept in.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Provider {
    WebDav,
}

impl Provider {
    fn name(self) -> &'static str {
        match self {
            Self::WebDav => "webdav",
        }
    }
}

/// What the settings panel needs to know about the cloud sync.
#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudLibraryStatus {
    pub webdav_supported: bool,
    pub provider: Option<String>,
    pub server_url: Option<String>,
    pub username: Option<String>,
    pub account: Option<String>,
    pub account_id: Option<String>,
    pub connected: bool,
    pub last_sync: Option<u64>,
    pub library_changed: bool,
}

/// The WebDAV connection stored in the system keyring.
#[derive(Clone, Deserialize, Serialize)]
struct Credential {
    provider: String,
    subject: String,
    label: Option<String>,
    url: String,
    username: String,
    password: String,
}

/// An active WebDAV session.
#[derive(Clone)]
struct Session {
    subject: String,
    /// Normalized base URL with no trailing slash (e.g. `https://host:5006/home/Plip`).
    base_url: String,
    /// Decoded path prefix of `base_url` without trailing slash (e.g. `/home/Plip` or `""`).
    base_path: String,
    username: String,
    password: String,
}

impl Session {
    fn from_credential(credential: &Credential) -> Result<Self, String> {
        let parsed = Url::parse(&credential.url).map_err(|_| INVALID_URL.to_owned())?;
        let base_url = credential.url.trim_end_matches('/').to_owned();
        let base_path = decode_url_path(parsed.path());
        Ok(Self {
            subject: credential.subject.clone(),
            base_url,
            base_path,
            username: credential.username.clone(),
            password: credential.password.clone(),
        })
    }

    fn subject(&self) -> &str {
        &self.subject
    }

    fn item_url(&self, relative_path: &str, trailing_slash: bool) -> String {
        let trimmed = relative_path.trim_matches('/');
        if trimmed.is_empty() {
            if trailing_slash {
                format!("{}/", self.base_url)
            } else {
                self.base_url.clone()
            }
        } else if trailing_slash {
            format!("{}/{trimmed}/", self.base_url)
        } else {
            format!("{}/{trimmed}", self.base_url)
        }
    }

    fn apply_auth(&self, builder: reqwest::RequestBuilder) -> reqwest::RequestBuilder {
        if self.username.is_empty() && self.password.is_empty() {
            builder
        } else {
            builder.basic_auth(&self.username, Some(&self.password))
        }
    }
}

/// One resource reported by a WebDAV `PROPFIND` response.
#[derive(Clone, Debug, PartialEq, Eq)]
struct WebDavEntry {
    name: String,
    relative_path: String,
    is_dir: bool,
    rev: Option<String>,
    size: u64,
    modified: String,
}

/// The WebDAV transport.
struct WebDavTransport {
    session: Session,
    /// Optional initial full-tree listing captured during sync pre-check so we
    /// never scan the WebDAV tree twice when there are no legacy files to move.
    prefetched: Mutex<Option<Vec<WebDavEntry>>>,
}

impl WebDavTransport {
    fn new(session: Session, prefetched: Option<Vec<WebDavEntry>>) -> Self {
        Self {
            session,
            prefetched: Mutex::new(prefetched),
        }
    }

    fn check_account(&self, target: &SyncTarget<'_>) -> Result<(), String> {
        if target.account != self.session.subject() {
            return Err(FAILED.to_owned());
        }
        Ok(())
    }

    async fn list_entries(&self) -> Result<Vec<WebDavEntry>, String> {
        if let Ok(mut guard) = self.prefetched.lock() {
            if let Some(entries) = guard.take() {
                return Ok(entries);
            }
        }
        webdav_list_entries(&self.session).await
    }
}

/// One file entry per asset name, the copy in a folder beating the flat root.
fn newest_entries(entries: Vec<WebDavEntry>) -> BTreeMap<String, WebDavEntry> {
    let mut map: BTreeMap<String, WebDavEntry> = BTreeMap::new();
    for entry in entries {
        if entry.is_dir {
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

/// How deep inside the WebDAV root an entry lives; root files count as 1.
fn folder_depth(entry: &WebDavEntry) -> usize {
    entry.relative_path.matches('/').count() + 1
}

impl Transport for WebDavTransport {
    async fn list_cloud_inventory_delta(
        &self,
        target: &SyncTarget<'_>,
        _cursor: Option<&str>,
    ) -> Result<CloudInventoryDelta, String> {
        self.check_account(target)?;
        let entries = self.list_entries().await?;
        let live = newest_entries(entries);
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
            reset: true,
            cursor: None,
            upserted_sidecars,
            upserted_names,
            deleted_names: Vec::new(),
        })
    }

    async fn list_cloud_inventory(
        &self,
        target: &SyncTarget<'_>,
    ) -> Result<(Vec<(String, String)>, Option<BTreeSet<String>>), String> {
        self.check_account(target)?;
        let entries = self.list_entries().await?;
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
        webdav_download_named(&self.session, asset_name).await
    }

    async fn save_book_sidecar(
        &self,
        target: &SyncTarget<'_>,
        asset_name: &str,
        bytes: Vec<u8>,
        version: Option<&str>,
    ) -> Result<String, String> {
        self.check_account(target)?;
        webdav_upload_sidecar(&self.session, asset_name, bytes, version).await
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

fn webdav_method(name: &'static str) -> Method {
    Method::from_bytes(name.as_bytes()).expect("valid WebDAV method")
}

/// Turn an HTTP status from WebDAV into a reason to give up.
fn check_status(status: StatusCode, conflict: bool) -> Result<(), String> {
    match status.as_u16() {
        200..=299 => Ok(()),
        401 | 403 => Err(EXPIRED.to_owned()),
        409 | 412 if conflict => Err(CONFLICT.to_owned()),
        code => {
            eprintln!("[cloud-sync] WebDAV request failed with HTTP {code}");
            Err(FAILED.to_owned())
        }
    }
}

fn is_retryable_status(status: StatusCode) -> bool {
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

/// Retry transient WebDAV failures (network hiccups, 429 rate limits, 5xx)
/// with bounded exponential backoff while respecting `Retry-After`.
async fn send_with_retry<F, Fut>(
    op: &str,
    mut build_and_send: F,
) -> Result<reqwest::Response, String>
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = Result<reqwest::Response, reqwest::Error>>,
{
    const MAX_ATTEMPTS: usize = 4;
    for attempt in 0..MAX_ATTEMPTS {
        match build_and_send().await {
            Ok(response) => {
                if attempt + 1 < MAX_ATTEMPTS && is_retryable_status(response.status()) {
                    let delay = retry_delay_for(attempt, Some(&response));
                    eprintln!(
                        "[cloud-sync] WebDAV {op} returned HTTP {}, retrying in {}ms",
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
                        "[cloud-sync] WebDAV {op} transport error ({error}), retrying in {}ms",
                        delay.as_millis()
                    );
                    tokio::time::sleep(delay).await;
                    continue;
                }
                eprintln!("[cloud-sync] WebDAV {op} failed after retries: {error:?}");
                return Err(FAILED.to_owned());
            }
        }
    }
    Err(FAILED.to_owned())
}

/// Normalize a user-provided WebDAV server URL and optional remote directory
/// into a canonical base URL without a trailing slash, plus a display label.
fn normalize_webdav_base_url(
    raw_url: &str,
    remote_path: Option<&str>,
) -> Result<(String, String), String> {
    let trimmed = raw_url.trim();
    if trimmed.is_empty() {
        return Err(INVALID_URL.to_owned());
    }
    let mut parsed = Url::parse(trimmed).map_err(|_| INVALID_URL.to_owned())?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(INVALID_URL.to_owned());
    }
    let host = parsed
        .host_str()
        .filter(|h| !h.is_empty())
        .ok_or_else(|| INVALID_URL.to_owned())?
        .to_owned();
    let port = parsed.port();
    if !parsed.username().is_empty() || parsed.password().is_some() {
        let _ = parsed.set_username("");
        let _ = parsed.set_password(None);
    }
    parsed.set_query(None);
    parsed.set_fragment(None);

    let mut segments: Vec<String> = Vec::new();
    if let Some(existing) = parsed.path_segments() {
        for segment in existing {
            if segment.is_empty() {
                continue;
            }
            let decoded = percent_decode_str(segment).decode_utf8_lossy().into_owned();
            if decoded == "." || decoded == ".." || decoded.contains('/') || decoded.contains('\\')
            {
                return Err(INVALID_URL.to_owned());
            }
            segments.push(decoded);
        }
    }
    if let Some(extra) = remote_path {
        for segment in extra.trim().split(['/', '\\']) {
            if segment.is_empty() {
                continue;
            }
            if segment == "." || segment == ".." {
                return Err(INVALID_URL.to_owned());
            }
            segments.push(segment.to_owned());
        }
    }

    parsed.set_path("/");
    if !segments.is_empty() {
        let mut path_mut = parsed.path_segments_mut().map_err(|_| INVALID_URL.to_owned())?;
        path_mut.clear();
        for seg in &segments {
            path_mut.push(seg);
        }
    }
    let base_url = parsed.as_str().trim_end_matches('/').to_owned();
    let display_host = match port {
        Some(p) => format!("{host}:{p}"),
        None => host,
    };
    let display_path = if segments.is_empty() {
        String::new()
    } else {
        format!("/{}", segments.join("/"))
    };
    Ok((base_url, format!("{display_host}{display_path}")))
}

fn decode_url_path(raw: &str) -> String {
    let decoded = percent_decode_str(raw).decode_utf8_lossy();
    let trimmed = decoded.trim_end_matches('/');
    if trimmed.is_empty() {
        String::new()
    } else if trimmed.starts_with('/') {
        trimmed.to_owned()
    } else {
        format!("/{trimmed}")
    }
}

/// The keyring entry the credential of one cloud is kept in.
fn credential_entry(app: &AppHandle, provider: Provider) -> Result<keyring::Entry, String> {
    oauth_common::keyring_entry(app, "cloud-library", provider.name()).map_err(|_| STORAGE.to_owned())
}

/// The cloud that is connected, if there is one.
fn connected_provider(app: &AppHandle) -> Result<Option<(Provider, Credential)>, String> {
    let provider = Provider::WebDav;
    let entry = credential_entry(app, provider)?;
    let credential =
        oauth_common::load_secret::<Credential>(&entry).map_err(|_| STORAGE.to_owned())?;
    Ok(credential.map(|cred| (provider, cred)))
}

/// The state of the cloud sync.
async fn status(app: &AppHandle, db: &DbState) -> Result<CloudLibraryStatus, String> {
    let mut status = CloudLibraryStatus {
        webdav_supported: true,
        ..Default::default()
    };
    let Some((provider, credential)) = connected_provider(app)? else {
        return Ok(status);
    };
    status.provider = Some(provider.name().to_owned());
    status.server_url = Some(credential.url.clone());
    status.username = (!credential.username.is_empty()).then(|| credential.username.clone());
    status.account = Some(
        credential
            .label
            .clone()
            .unwrap_or_else(|| credential.url.clone()),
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

/// Resolve a shared device-event channel credential using the authenticated WebDAV folder,
/// caching it in the system keyring per account so launches connect to SSE immediately.
#[tauri::command]
pub async fn cloud_library_device_secret(app: AppHandle) -> Result<String, String> {
    const ASSET: &str = "plip-device-channel-v1.key";
    let Some((provider, credential)) = connected_provider(&app)? else {
        return Err(NOT_CONNECTED.to_owned());
    };
    let cache_key = format!(
        "{}-device-secret-{}",
        provider.name(),
        digest_bytes(credential.subject.as_bytes())
    );
    let cache_entry = oauth_common::keyring_entry(&app, "cloud-library", &cache_key).ok();
    if let Some(entry) = cache_entry.as_ref() {
        if let Ok(Some(cached)) = oauth_common::load_secret::<String>(entry) {
            if cached.len() == 64 && cached.bytes().all(|byte| byte.is_ascii_hexdigit()) {
                return Ok(cached);
            }
        }
    }
    let session = Session::from_credential(&credential)?;
    for _ in 0..3 {
        if let Some(bytes) = webdav_download_named(&session, ASSET).await? {
            let secret = String::from_utf8(bytes).map_err(|_| FAILED.to_owned())?;
            if secret.len() != 64 || !secret.bytes().all(|byte| byte.is_ascii_hexdigit()) {
                return Err(FAILED.to_owned());
            }
            if let Some(entry) = cache_entry.as_ref() {
                let _ = oauth_common::save_secret(entry, &secret);
            }
            return Ok(secret);
        }
        let secret = format!(
            "{}{}",
            oauth_common::random_hex_16(FAILED)?,
            oauth_common::random_hex_16(FAILED)?
        );
        match webdav_upload_sidecar(&session, ASSET, secret.as_bytes().to_vec(), None).await {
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

/// Connect a WebDAV folder to the library, verifying authentication, creating
/// the target directory if missing, and confirming read/write/delete access.
#[tauri::command]
pub async fn cloud_library_connect(
    app: AppHandle,
    db: tauri::State<'_, DbState>,
    url: String,
    remote_path: Option<String>,
    username: String,
    password: String,
) -> Result<CloudLibraryStatus, String> {
    let (base_url, display_endpoint) = normalize_webdav_base_url(&url, remote_path.as_deref())?;
    let trimmed_user = username.trim().to_owned();
    let subject = digest_bytes(format!("{base_url}\0{trimmed_user}").as_bytes());
    let label = if trimmed_user.is_empty() {
        display_endpoint
    } else {
        format!("{trimmed_user}@{display_endpoint}")
    };
    let credential = Credential {
        provider: Provider::WebDav.name().to_owned(),
        subject,
        label: Some(label),
        url: base_url.clone(),
        username: trimmed_user,
        password,
    };
    let session = Session::from_credential(&credential)?;
    verify_webdav_connection(&session).await?;
    clear_folder_cache_for(&session.base_url);
    let entry = credential_entry(&app, Provider::WebDav)?;
    oauth_common::save_secret(&entry, &credential).map_err(|_| STORAGE.to_owned())?;
    status(&app, &db).await
}

/// Let go of the WebDAV folder the library is kept in.
#[tauri::command]
pub async fn cloud_library_disconnect(
    app: AppHandle,
    db: tauri::State<'_, DbState>,
) -> Result<CloudLibraryStatus, String> {
    library_sync::clear_all_failed_shard_backoffs();
    if let Some((provider, credential)) = connected_provider(&app)? {
        clear_folder_cache_for(&credential.url);
        let entry = credential_entry(&app, provider)?;
        oauth_common::delete_secret(&entry).map_err(|_| STORAGE.to_owned())?;
        let cache_key = format!(
            "{}-device-secret-{}",
            provider.name(),
            digest_bytes(credential.subject.as_bytes())
        );
        if let Ok(secret_entry) = oauth_common::keyring_entry(&app, "cloud-library", &cache_key) {
            let _ = oauth_common::delete_secret(&secret_entry);
        }
    }
    status(&app, &db).await
}

/// Verify credentials, ensure the target WebDAV folder exists, and verify it is
/// writable (which immediately catches read-only roots such as Synology `/`).
async fn verify_webdav_connection(session: &Session) -> Result<(), String> {
    let http = oauth_common::http_client(20, FAILED)?;
    let root_url = session.item_url("", true);
    let response = send_with_retry("connect-propfind", || {
        session
            .apply_auth(http.request(webdav_method("PROPFIND"), &root_url))
            .header("Depth", "0")
            .header("Content-Type", "application/xml; charset=utf-8")
            .body(PROPFIND_BODY)
            .send()
    })
    .await?;

    match response.status().as_u16() {
        401 => return Err(AUTH_FAILED.to_owned()),
        403 => return Err(FORBIDDEN.to_owned()),
        404 => {
            create_base_collection(session, &http).await?;
        }
        200..=299 => {
            let body = response.text().await.unwrap_or_default();
            let parsed = parse_multistatus_xml(&body, &session.base_path);
            if let Some(root) = parsed.into_iter().find(|entry| entry.relative_path.is_empty()) {
                if !root.is_dir {
                    return Err(UNWRITABLE.to_owned());
                }
            }
        }
        405 => return Err(UNWRITABLE.to_owned()),
        code => {
            eprintln!("[cloud-sync] WebDAV connect PROPFIND returned HTTP {code}");
            return Err(FAILED.to_owned());
        }
    }

    // Confirm write + delete permission inside the configured directory so a
    // read-only share root (e.g. Synology `/`) fails fast with a clear message.
    let probe_name = format!(
        ".plip-probe-{}.tmp",
        oauth_common::random_hex_16(FAILED)?
    );
    let probe_url = session.item_url(&probe_name, false);
    let put_res = send_with_retry("connect-probe-put", || {
        session
            .apply_auth(http.put(&probe_url))
            .header("Content-Type", "application/octet-stream")
            .body(b"plip".to_vec())
            .send()
    })
    .await?;
    match put_res.status().as_u16() {
        200..=299 => {
            let _ = session.apply_auth(http.delete(&probe_url)).send().await;
            Ok(())
        }
        401 => Err(AUTH_FAILED.to_owned()),
        403 | 405 | 409 => Err(UNWRITABLE.to_owned()),
        code => {
            eprintln!("[cloud-sync] WebDAV connect probe PUT returned HTTP {code}");
            Err(FAILED.to_owned())
        }
    }
}

/// Create the target WebDAV base collection (and any missing intermediate
/// parents) when the user configured a subfolder that does not exist yet.
async fn create_base_collection(session: &Session, http: &reqwest::Client) -> Result<(), String> {
    let target_url = session.item_url("", true);
    let direct = session
        .apply_auth(http.request(webdav_method("MKCOL"), &target_url))
        .send()
        .await
        .map_err(|_| FAILED.to_owned())?;
    match direct.status().as_u16() {
        200 | 201 | 204 | 405 => return Ok(()),
        401 => return Err(AUTH_FAILED.to_owned()),
        403 => return Err(UNWRITABLE.to_owned()),
        409 => {
            // Intermediate parent does not exist yet; create missing ancestors top-down.
        }
        code => {
            eprintln!("[cloud-sync] WebDAV MKCOL base returned HTTP {code}");
            return Err(FAILED.to_owned());
        }
    }

    let parsed = Url::parse(&session.base_url).map_err(|_| INVALID_URL.to_owned())?;
    let origin = format!(
        "{}://{}{}",
        parsed.scheme(),
        parsed.host_str().unwrap_or_default(),
        parsed.port().map(|p| format!(":{p}")).unwrap_or_default()
    );
    let segments: Vec<&str> = parsed
        .path()
        .split('/')
        .filter(|s| !s.is_empty())
        .collect();
    if segments.is_empty() {
        return Err(UNWRITABLE.to_owned());
    }

    // Walk upwards to find the deepest existing ancestor so we never MKCOL
    // read-only top-level shares.
    let mut existing_prefix = 0usize;
    for depth in (1..segments.len()).rev() {
        let candidate = format!("{}/{}/", origin, segments[..depth].join("/"));
        let res = session
            .apply_auth(http.request(webdav_method("PROPFIND"), &candidate))
            .header("Depth", "0")
            .header("Content-Type", "application/xml; charset=utf-8")
            .body(PROPFIND_BODY)
            .send()
            .await
            .map_err(|_| FAILED.to_owned())?;
        if res.status().is_success() {
            existing_prefix = depth;
            break;
        }
    }

    for depth in (existing_prefix + 1)..=segments.len() {
        let dir_url = format!("{}/{}/", origin, segments[..depth].join("/"));
        let res = session
            .apply_auth(http.request(webdav_method("MKCOL"), &dir_url))
            .send()
            .await
            .map_err(|_| FAILED.to_owned())?;
        match res.status().as_u16() {
            200 | 201 | 204 | 405 => {}
            401 => return Err(AUTH_FAILED.to_owned()),
            403 | 409 => return Err(UNWRITABLE.to_owned()),
            _ => return Err(FAILED.to_owned()),
        }
    }
    Ok(())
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
#[tauri::command]
pub async fn download_book_page_pack(app: AppHandle, book_id: String) -> Result<bool, String> {
    if !crate::book_id::valid_book_id(&book_id) {
        return Err("bad_asset_request".to_owned());
    }
    let Some((_, credential)) = connected_provider(&app)? else {
        return Err(NOT_CONNECTED.to_owned());
    };
    let session = Session::from_credential(&credential)?;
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
                Some(expected) => {
                    library_sync::file_digest(&dest_clone).ok().as_deref() == Some(expected)
                }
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

    let Some((_, credential)) = connected_provider(&app)? else {
        return Err(NOT_CONNECTED.to_owned());
    };
    let session = Session::from_credential(&credential)?;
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
        webdav_download_file_resumable(&session, &expected_asset, &temp, &mut report).await?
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
    if let Some(manifest_bytes) = webdav_download_named(session, &manifest_name).await? {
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
async fn append_named_download(
    session: &Session,
    asset_name: &str,
    into: &mut Vec<u8>,
    overall: u64,
    report: &mut impl FnMut(u64, u64),
) -> Result<bool, String> {
    validate_named_asset_name(asset_name)?;
    let http = oauth_common::http_client(180, FAILED)?;
    for path in cloud_paths::candidate_paths(asset_name) {
        cloud_paths::validate_asset_path(&path)?;
        let url = session.item_url(&path, false);
        let mut response = send_with_retry("download-reporting", || {
            session.apply_auth(http.get(&url)).send()
        })
        .await?;
        if response.status().as_u16() == 404 {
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

/// Sync the library with the connected WebDAV folder.
#[tauri::command]
pub async fn cloud_library_sync(
    app: AppHandle,
    db: tauri::State<'_, DbState>,
    manual: Option<bool>,
) -> Result<CloudLibraryStatus, String> {
    if manual == Some(true) {
        library_sync::clear_all_failed_shard_backoffs();
    }
    let Some((provider, credential)) = connected_provider(&app)? else {
        return Err(NOT_CONNECTED.to_owned());
    };
    let subject = credential.subject.clone();
    let guard = || -> Result<(), String> { Ok(()) };
    let publish_translations = !(cfg!(target_os = "ios") || cfg!(target_os = "android"));
    let auto_download_media = !(cfg!(target_os = "ios") || cfg!(target_os = "android"));
    let archives = crate::comic_archive::archives_root(&app).unwrap_or_default();
    let changed = {
        let session = Session::from_credential(&credential)?;
        let initial_entries = webdav_list_entries(&session).await?;
        let has_legacy_flat = initial_entries.iter().any(|entry| {
            !entry.is_dir
                && !entry.relative_path.contains('/')
                && entry.name.starts_with("plip-")
                && entry.name != "plip-device-channel-v1.key"
        });
        let prefetched = if has_legacy_flat {
            if let Err(error) = reorganize_app_folder(&session, &initial_entries).await {
                eprintln!("[cloud-sync] could not tidy the drive into folders: {error}");
            }
            None
        } else {
            Some(initial_entries)
        };
        let transport = WebDavTransport::new(session, prefetched);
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

/// Move any legacy flat files at the root into their book folders.
async fn reorganize_app_folder(
    session: &Session,
    entries: &[WebDavEntry],
) -> Result<(), String> {
    let rows: Vec<(String, String, u64, String)> = entries
        .iter()
        .filter(|entry| !entry.is_dir)
        .filter(|entry| entry.name.starts_with("plip-"))
        .map(|entry| {
            (
                entry.name.clone(),
                entry.relative_path.clone(),
                entry.size,
                entry.modified.clone(),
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
        let Some(bytes) = webdav_download_path(session, &path).await? else {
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
    if plan.moves.is_empty()
        && plan.replaces.is_empty()
        && plan.merges.is_empty()
        && plan.removals.is_empty()
    {
        return Ok(());
    }
    eprintln!(
        "[cloud-sync] tidying the drive: {} move, {} replace, {} merge, {} leftover copies go",
        plan.moves.len(),
        plan.replaces.len(),
        plan.merges.len(),
        plan.removals.len()
    );
    for (from, to) in &plan.moves {
        if let Err(err) = webdav_move_path(session, from, to, false).await {
            eprintln!("[cloud-sync] a drive tidy move was skipped ({from} -> {to}): {err}");
        }
    }
    for (from, to) in &plan.replaces {
        if let Err(err) = webdav_move_path(session, from, to, true).await {
            eprintln!("[cloud-sync] a drive tidy replace was skipped ({from} -> {to}): {err}");
        }
    }
    for (from, to) in &plan.merges {
        merge_book_record_copies(session, from, to).await?;
    }
    for path in &plan.removals {
        if cloud_paths::validate_asset_path(path).is_ok() {
            let _ = webdav_delete_path(session, path).await;
        }
    }
    Ok(())
}

/// Keep the edits from both copies of one book's record, then drop the flat one.
async fn merge_book_record_copies(session: &Session, from: &str, to: &str) -> Result<(), String> {
    let Some(home_bytes) = webdav_download_path(session, to).await? else {
        return Ok(());
    };
    let Some(flat_bytes) = webdav_download_path(session, from).await? else {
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
    webdav_upload_path(session, to, bytes).await?;
    webdav_delete_path(session, from).await?;
    Ok(())
}

fn merge_book_record_json(home: serde_json::Value, flat: serde_json::Value) -> serde_json::Value {
    let mut out = home.clone();
    let Some(object) = out.as_object_mut() else {
        return home;
    };
    for field in ["entries", "translations", "translation_shards"] {
        if home.get(field).is_none() && flat.get(field).is_none() {
            continue;
        }
        object.insert(
            field.to_owned(),
            merge_revision_maps(home.get(field), flat.get(field)),
        );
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

fn merge_revision_maps(
    home: Option<&serde_json::Value>,
    flat: Option<&serde_json::Value>,
) -> serde_json::Value {
    let mut out = home
        .and_then(serde_json::Value::as_object)
        .cloned()
        .unwrap_or_default();
    let Some(extra) = flat.and_then(serde_json::Value::as_object) else {
        return serde_json::Value::Object(out);
    };
    for (key, value) in extra {
        let revision = |item: &serde_json::Value| {
            item.get("revision")
                .and_then(serde_json::Value::as_u64)
                .unwrap_or(0)
        };
        let replace = out
            .get(key)
            .map(|home| revision(value) > revision(home))
            .unwrap_or(true);
        if replace {
            out.insert(key.clone(), value.clone());
        }
    }
    serde_json::Value::Object(out)
}

async fn webdav_move_path(
    session: &Session,
    from: &str,
    to: &str,
    overwrite: bool,
) -> Result<(), String> {
    cloud_paths::validate_asset_path(from)?;
    cloud_paths::validate_asset_path(to)?;
    webdav_ensure_folders(session, to).await?;
    let http = oauth_common::http_client(60, FAILED)?;
    let from_url = session.item_url(from, false);
    let to_url = session.item_url(to, false);
    let overwrite_flag = if overwrite { "T" } else { "F" };
    let response = send_with_retry("move", || {
        session
            .apply_auth(http.request(webdav_method("MOVE"), &from_url))
            .header("Destination", &to_url)
            .header("Overwrite", overwrite_flag)
            .send()
    })
    .await?;
    if response.status().as_u16() == 404 {
        return Ok(());
    }
    check_status(response.status(), !overwrite)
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

/// Folders already known to exist, keyed by `(base_url, folder)`.
fn created_folders() -> &'static Mutex<HashSet<(String, String)>> {
    static FOLDERS: OnceLock<Mutex<HashSet<(String, String)>>> = OnceLock::new();
    FOLDERS.get_or_init(|| Mutex::new(HashSet::new()))
}

/// Base URLs known to reject `PROPFIND Depth: infinity` (e.g. Synology Apache
/// `DAVDepthInfinity Off` or Jianguoyun) so subsequent syncs skip the extra
/// round-trip and go straight to concurrent `Depth: 1` traversal.
fn finite_depth_bases() -> &'static Mutex<HashSet<String>> {
    static BASES: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
    BASES.get_or_init(|| Mutex::new(HashSet::new()))
}

fn clear_folder_cache_for(base_url: &str) {
    let normalized = base_url.trim_end_matches('/');
    if let Ok(mut guard) = created_folders().lock() {
        guard.retain(|(base, _)| base != normalized);
    }
    if let Ok(mut guard) = finite_depth_bases().lock() {
        guard.remove(normalized);
    }
}

/// Make sure every parent collection of `path` exists via `MKCOL`.
async fn webdav_ensure_folders(session: &Session, path: &str) -> Result<(), String> {
    let mut prefix = String::new();
    let segments: Vec<&str> = path.split('/').collect();
    for segment in segments.iter().take(segments.len().saturating_sub(1)) {
        if prefix.is_empty() {
            prefix = (*segment).to_owned();
        } else {
            prefix = format!("{prefix}/{segment}");
        }
        let cache_key = (session.base_url.clone(), prefix.clone());
        if created_folders()
            .lock()
            .map_err(|_| FAILED.to_owned())?
            .contains(&cache_key)
        {
            continue;
        }
        webdav_create_folder(session, &prefix).await?;
        created_folders()
            .lock()
            .map_err(|_| FAILED.to_owned())?
            .insert(cache_key);
    }
    Ok(())
}

/// Create one WebDAV collection, treating `405 Method Not Allowed` (RFC 4918
/// "collection already exists") as success.
async fn webdav_create_folder(session: &Session, folder: &str) -> Result<(), String> {
    cloud_paths::validate_asset_path(folder)?;
    let http = oauth_common::http_client(30, FAILED)?;
    let url = session.item_url(folder, true);
    let response = send_with_retry("mkcol", || {
        session
            .apply_auth(http.request(webdav_method("MKCOL"), &url))
            .send()
    })
    .await?;
    match response.status().as_u16() {
        200 | 201 | 204 | 405 => Ok(()),
        status => check_status(StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR), false),
    }
}

/// The path an asset lives at and the revision it has there.
async fn webdav_existing_asset(
    session: &Session,
    asset_name: &str,
) -> Result<Option<(String, Option<String>)>, String> {
    for path in cloud_paths::candidate_paths(asset_name) {
        match webdav_asset_metadata(session, &path).await? {
            Some(entry) if !entry.is_dir => return Ok(Some((path, entry.rev))),
            _ => continue,
        }
    }
    Ok(None)
}

/// Metadata of the resource at one path via `PROPFIND Depth: 0`, or `None` when 404.
async fn webdav_asset_metadata(
    session: &Session,
    path: &str,
) -> Result<Option<WebDavEntry>, String> {
    cloud_paths::validate_asset_path(path)?;
    let http = oauth_common::http_client(30, FAILED)?;
    let url = session.item_url(path, false);
    let response = send_with_retry("propfind-item", || {
        session
            .apply_auth(http.request(webdav_method("PROPFIND"), &url))
            .header("Depth", "0")
            .header("Content-Type", "application/xml; charset=utf-8")
            .body(PROPFIND_BODY)
            .send()
    })
    .await?;
    match response.status().as_u16() {
        404 => Ok(None),
        200..=299 => {
            let body = response.text().await.map_err(|_| FAILED.to_owned())?;
            let entries = parse_multistatus_xml(&body, &session.base_path);
            let matched = entries
                .into_iter()
                .find(|entry| entry.relative_path == path);
            Ok(matched)
        }
        status => {
            check_status(
                StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
                false,
            )?;
            Ok(None)
        }
    }
}

/// The folder an asset lives in on the drive, found by looking the drive over.
pub(crate) async fn find_named_asset_folder(
    app: &AppHandle,
    asset_name: &str,
) -> Result<Option<String>, String> {
    let Some((_, credential)) = connected_provider(app)? else {
        return Ok(None);
    };
    let session = Session::from_credential(&credential)?;
    let entries = webdav_list_entries(&session).await?;
    for entry in entries {
        if entry.is_dir || entry.name != asset_name {
            continue;
        }
        return Ok(Some(cloud_paths::folder_of(&entry.relative_path).to_owned()));
    }
    Ok(None)
}

/// Remove one file that lives at a path inside the WebDAV folder.
pub(crate) async fn delete_named_asset_path(app: &AppHandle, path: &str) -> Result<(), String> {
    cloud_paths::validate_asset_path(path)?;
    let Some((_, credential)) = connected_provider(app)? else {
        return Ok(());
    };
    let session = Session::from_credential(&credential)?;
    webdav_delete_path(&session, path).await
}

/// The manifest that lists the parts one legacy split asset was divided into.
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct AssetPartsManifest {
    version: u8,
    asset: String,
    digest: String,
    size: u64,
    parts: Vec<String>,
}

/// The name of the manifest of one asset.
pub(crate) fn asset_manifest_name(asset_name: &str) -> String {
    format!("plip-parts-v1-{}.json", digest_bytes(asset_name.as_bytes()))
}

fn digest_bytes(data: &[u8]) -> String {
    format!("{:x}", Sha256::digest(data))
}

/// Store one asset as one WebDAV file.
async fn store_named_asset(
    session: &Session,
    asset_name: &str,
    bytes: Vec<u8>,
) -> Result<(), String> {
    validate_named_asset_name(asset_name)?;
    if bytes.is_empty() {
        return Err(FAILED.to_owned());
    }
    let path = cloud_paths::asset_path(asset_name);
    webdav_upload_path(session, &path, bytes).await
}

/// Store one file from disk as one WebDAV file, streaming large files so mobile
/// devices never have to hold them whole in memory.
async fn store_named_asset_file(
    session: &Session,
    asset_name: &str,
    path: &Path,
) -> Result<(), String> {
    validate_named_asset_name(asset_name)?;
    let size = std::fs::metadata(path)
        .map_err(|_| FAILED.to_owned())?
        .len();
    if size == 0 {
        return Err(FAILED.to_owned());
    }
    let remote_path = cloud_paths::asset_path(asset_name);
    if size <= BUFFERED_UPLOAD_LIMIT {
        let bytes = std::fs::read(path).map_err(|_| FAILED.to_owned())?;
        return webdav_upload_path(session, &remote_path, bytes).await;
    }
    webdav_upload_file_stream(session, &remote_path, path, size).await
}

/// Store one asset whose bytes are read on demand as one WebDAV file.
async fn store_named_asset_reader(
    session: &Session,
    asset_name: &str,
    size: u64,
    read: &(dyn Fn(usize, usize) -> Result<Vec<u8>, String> + Sync),
) -> Result<(), String> {
    validate_named_asset_name(asset_name)?;
    if size == 0 {
        return Err(FAILED.to_owned());
    }
    let remote_path = cloud_paths::asset_path(asset_name);
    if size <= BUFFERED_UPLOAD_LIMIT {
        let bytes = read(0, size as usize)?;
        if bytes.len() as u64 != size {
            return Err(FAILED.to_owned());
        }
        return webdav_upload_path(session, &remote_path, bytes).await;
    }
    // Stream chunks into a temporary file so memory stays bounded to 4 MB while
    // uploading as a single WebDAV file.
    let mut temp = tempfile::NamedTempFile::new().map_err(|_| FAILED.to_owned())?;
    const CHUNK: usize = 4 * 1024 * 1024;
    let mut offset = 0usize;
    while (offset as u64) < size {
        let want = CHUNK.min((size - offset as u64) as usize);
        let chunk = read(offset, want)?;
        if chunk.len() != want {
            return Err(FAILED.to_owned());
        }
        temp.write_all(&chunk).map_err(|_| FAILED.to_owned())?;
        offset += want;
    }
    temp.flush().map_err(|_| FAILED.to_owned())?;
    webdav_upload_file_stream(session, &remote_path, temp.path(), size).await
}

/// Stream a file from disk to WebDAV via `PUT` with bounded memory and retries.
async fn webdav_upload_file_stream(
    session: &Session,
    remote_path: &str,
    local_path: &Path,
    size: u64,
) -> Result<(), String> {
    cloud_paths::validate_asset_path(remote_path)?;
    webdav_ensure_folders(session, remote_path).await?;
    let http = oauth_common::http_client(900, FAILED)?;
    let url = session.item_url(remote_path, false);
    const MAX_ATTEMPTS: usize = 3;
    for attempt in 0..MAX_ATTEMPTS {
        let file = tokio::fs::File::open(local_path)
            .await
            .map_err(|_| FAILED.to_owned())?;
        let body = reqwest::Body::from(file);
        match session
            .apply_auth(http.put(&url))
            .header("Content-Type", "application/octet-stream")
            .header(reqwest::header::CONTENT_LENGTH, size)
            .body(body)
            .send()
            .await
        {
            Ok(response) => {
                if attempt + 1 < MAX_ATTEMPTS && is_retryable_status(response.status()) {
                    let delay = retry_delay_for(attempt, Some(&response));
                    tokio::time::sleep(delay).await;
                    continue;
                }
                check_status(response.status(), false)?;
                return Ok(());
            }
            Err(error) => {
                if attempt + 1 < MAX_ATTEMPTS {
                    let delay = retry_delay_for(attempt, None);
                    eprintln!(
                        "[cloud-sync] WebDAV stream PUT error ({error}), retrying in {}ms",
                        delay.as_millis()
                    );
                    tokio::time::sleep(delay).await;
                    continue;
                }
                return Err(FAILED.to_owned());
            }
        }
    }
    Err(FAILED.to_owned())
}

/// Read one asset back, joining parts when it was split by an older build.
async fn load_named_asset(
    session: &Session,
    asset_name: &str,
) -> Result<Option<Vec<u8>>, String> {
    validate_named_asset_name(asset_name)?;
    let manifest_name = asset_manifest_name(asset_name);
    let manifest_bytes = webdav_download_named(session, &manifest_name).await?;
    if let Some(manifest_bytes) = manifest_bytes {
        let manifest: AssetPartsManifest =
            serde_json::from_slice(&manifest_bytes).map_err(|_| FAILED.to_owned())?;
        if manifest.version != 1 || manifest.asset != asset_name {
            return Err(FAILED.to_owned());
        }
        let mut bytes = Vec::with_capacity(manifest.size as usize);
        for part in &manifest.parts {
            let Some(part_bytes) = webdav_download_named(session, part).await? else {
                return Err(FAILED.to_owned());
            };
            bytes.extend_from_slice(&part_bytes);
        }
        if bytes.len() as u64 != manifest.size || digest_bytes(&bytes) != manifest.digest {
            return Err(FAILED.to_owned());
        }
        return Ok(Some(bytes));
    }
    webdav_download_named(session, asset_name).await
}

/// Remove an asset and, when it was split, its parts and its manifest.
async fn remove_named_asset(session: &Session, asset_name: &str) -> Result<(), String> {
    validate_named_asset_name(asset_name)?;
    let manifest_name = asset_manifest_name(asset_name);
    if let Some(manifest_bytes) = webdav_download_named(session, &manifest_name).await? {
        if let Ok(manifest) = serde_json::from_slice::<AssetPartsManifest>(&manifest_bytes) {
            for part in &manifest.parts {
                webdav_delete_named(session, part).await?;
            }
        }
        webdav_delete_named(session, &manifest_name).await?;
    }
    webdav_delete_named(session, asset_name).await?;
    Ok(())
}

/// Upload one file to one path, creating its parent folders first.
async fn webdav_upload_path(session: &Session, path: &str, bytes: Vec<u8>) -> Result<(), String> {
    cloud_paths::validate_asset_path(path)?;
    webdav_ensure_folders(session, path).await?;
    let http = oauth_common::http_client(180, FAILED)?;
    let url = session.item_url(path, false);
    let response = send_with_retry("upload", || {
        session
            .apply_auth(http.put(&url))
            .header("Content-Type", "application/octet-stream")
            .body(bytes.clone())
            .send()
    })
    .await?;
    check_status(response.status(), false)?;
    Ok(())
}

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

enum SidecarUploadMode {
    Create,
    Update,
    Move,
}

fn is_strong_etag(value: &str) -> bool {
    let trimmed = value.trim();
    trimmed.len() >= 2 && trimmed.starts_with('"') && trimmed.ends_with('"')
}

async fn webdav_upload_sidecar(
    session: &Session,
    asset_name: &str,
    bytes: Vec<u8>,
    version: Option<&str>,
) -> Result<String, String> {
    let existing = webdav_existing_asset(session, asset_name).await?;
    let (path, mode) = sidecar_upload_target(asset_name, existing, version)?;
    cloud_paths::validate_asset_path(&path)?;
    webdav_ensure_folders(session, &path).await?;
    let http = oauth_common::http_client(180, FAILED)?;
    let url = session.item_url(&path, false);
    let if_none_match = matches!(mode, SidecarUploadMode::Create);
    let if_match = match mode {
        SidecarUploadMode::Update => version.filter(|v| is_strong_etag(v)).map(str::to_owned),
        _ => None,
    };
    let response = send_with_retry("upload_sidecar", || {
        let mut req = session
            .apply_auth(http.put(&url))
            .header("Content-Type", "application/octet-stream");
        if if_none_match {
            req = req.header("If-None-Match", "*");
        } else if let Some(ref etag) = if_match {
            req = req.header("If-Match", etag);
        }
        req.body(bytes.clone()).send()
    })
    .await?;
    if matches!(response.status().as_u16(), 409 | 412) {
        return Err(CONFLICT.to_owned());
    }
    check_status(response.status(), false)?;
    let header_etag = response
        .headers()
        .get(reqwest::header::ETAG)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    if matches!(mode, SidecarUploadMode::Move) {
        if let Some(legacy) = cloud_paths::legacy_path(asset_name) {
            let _ = webdav_delete_path(session, &legacy).await;
        }
    }
    if let Some(etag) = header_etag {
        return Ok(etag);
    }
    if let Ok(Some(meta)) = webdav_asset_metadata(session, &path).await {
        if let Some(rev) = meta.rev {
            return Ok(rev);
        }
    }
    Ok(format!("sha256:{}", digest_bytes(&bytes)))
}

async fn named_asset_stored(session: &Session, asset_name: &str) -> Result<Option<bool>, String> {
    validate_named_asset_name(asset_name)?;
    match webdav_path_exists(session, &asset_manifest_name(asset_name)).await? {
        Some(true) => return Ok(Some(true)),
        Some(false) => {}
        None => return Ok(None),
    }
    webdav_path_exists(session, asset_name).await
}

async fn webdav_path_exists(session: &Session, asset_name: &str) -> Result<Option<bool>, String> {
    for path in cloud_paths::candidate_paths(asset_name) {
        match webdav_path_exists_at(session, &path).await? {
            Some(true) => return Ok(Some(true)),
            Some(false) => continue,
            None => return Ok(None),
        }
    }
    Ok(Some(false))
}

async fn webdav_path_exists_at(session: &Session, path: &str) -> Result<Option<bool>, String> {
    cloud_paths::validate_asset_path(path)?;
    let http = oauth_common::http_client(30, FAILED)?;
    let url = session.item_url(path, false);
    let response = send_with_retry("head", || session.apply_auth(http.head(&url)).send()).await?;
    match response.status().as_u16() {
        200..=299 => Ok(Some(true)),
        404 => Ok(Some(false)),
        401 | 403 => Err(EXPIRED.to_owned()),
        _ => Ok(None),
    }
}

async fn webdav_download_named(
    session: &Session,
    asset_name: &str,
) -> Result<Option<Vec<u8>>, String> {
    for path in cloud_paths::candidate_paths(asset_name) {
        if let Some(bytes) = webdav_download_path(session, &path).await? {
            return Ok(Some(bytes));
        }
    }
    Ok(None)
}

async fn webdav_download_path(session: &Session, path: &str) -> Result<Option<Vec<u8>>, String> {
    cloud_paths::validate_asset_path(path)?;
    let http = oauth_common::http_client(180, FAILED)?;
    let url = session.item_url(path, false);
    let response =
        send_with_retry("download", || session.apply_auth(http.get(&url)).send()).await?;
    if response.status().as_u16() == 404 {
        return Ok(None);
    }
    check_status(response.status(), false)?;
    let bytes = response.bytes().await.map_err(|_| FAILED.to_owned())?;
    Ok(Some(bytes.to_vec()))
}

async fn webdav_file_size_at(session: &Session, path: &str) -> Result<Option<u64>, String> {
    cloud_paths::validate_asset_path(path)?;
    let http = oauth_common::http_client(30, FAILED)?;
    let url = session.item_url(path, false);
    let response = send_with_retry("head-size", || session.apply_auth(http.head(&url)).send())
        .await?;
    if response.status().as_u16() == 404 {
        return Ok(None);
    }
    check_status(response.status(), false)?;
    if let Some(len) = response
        .headers()
        .get(reqwest::header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<u64>().ok())
    {
        return Ok(Some(len));
    }
    Ok(webdav_asset_metadata(session, path)
        .await?
        .filter(|e| !e.is_dir)
        .map(|e| e.size))
}

async fn webdav_resolve_size(
    session: &Session,
    asset_name: &str,
) -> Result<Option<(String, u64)>, String> {
    for path in cloud_paths::candidate_paths(asset_name) {
        if let Some(size) = webdav_file_size_at(session, &path).await? {
            return Ok(Some((path, size)));
        }
    }
    Ok(None)
}

/// Download a large WebDAV asset in resumable 4 MB `Range` chunks into `temp_path`.
async fn webdav_download_file_resumable(
    session: &Session,
    asset_name: &str,
    temp_path: &Path,
    report: &mut impl FnMut(u64, u64),
) -> Result<Option<u64>, String> {
    const CHUNK_BYTES: u64 = 4 * 1024 * 1024;
    const CHUNK_RETRIES: usize = 3;
    validate_named_asset_name(asset_name)?;
    let Some((path, total)) = webdav_resolve_size(session, asset_name).await? else {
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

    let url = session.item_url(&path, false);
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

            let response = send_with_retry("download-range", || {
                session
                    .apply_auth(http.get(&url))
                    .header("Range", &range_header)
                    .send()
            })
            .await?;
            let status = response.status();
            if status.as_u16() == 404 {
                return Ok(None);
            }
            check_status(status, false)?;
            let is_full_body = status.as_u16() == 200;
            if is_full_body && offset > 0 {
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

/// Stream one download straight onto disk.
async fn webdav_download_to_file(
    session: &Session,
    asset_name: &str,
    file: &mut std::fs::File,
    mut hasher: Option<&mut Sha256>,
) -> Result<Option<u64>, String> {
    let http = oauth_common::http_client(900, FAILED)?;
    let mut last_missing = false;
    for path in cloud_paths::candidate_paths(asset_name) {
        cloud_paths::validate_asset_path(&path)?;
        let url = session.item_url(&path, false);
        let response =
            send_with_retry("download-file", || session.apply_auth(http.get(&url)).send()).await?;
        let status = response.status();
        if status.as_u16() == 404 {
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

/// Read one asset onto disk, joining parts when it was split by an older build.
async fn load_named_asset_file(
    session: &Session,
    asset_name: &str,
    path: &Path,
) -> Result<Option<()>, String> {
    validate_named_asset_name(asset_name)?;
    let manifest_name = asset_manifest_name(asset_name);
    if let Some(manifest_bytes) = webdav_download_named(session, &manifest_name).await? {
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
                webdav_download_to_file(session, part, &mut file, Some(&mut hasher)).await?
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
    let Some(_) = webdav_download_to_file(session, asset_name, &mut file, None).await? else {
        drop(file);
        let _ = std::fs::remove_file(path);
        return Ok(None);
    };
    file.flush().map_err(|_| FAILED.to_owned())?;
    Ok(Some(()))
}

async fn webdav_delete_named(session: &Session, asset_name: &str) -> Result<(), String> {
    for path in cloud_paths::candidate_paths(asset_name) {
        webdav_delete_path(session, &path).await?;
    }
    Ok(())
}

async fn webdav_delete_path(session: &Session, path: &str) -> Result<(), String> {
    cloud_paths::validate_asset_path(path)?;
    let http = oauth_common::http_client(60, FAILED)?;
    let url = session.item_url(path, false);
    let response =
        send_with_retry("delete", || session.apply_auth(http.delete(&url)).send()).await?;
    if response.status().as_u16() == 404 {
        return Ok(());
    }
    check_status(response.status(), false)?;
    Ok(())
}

/// Upload one file to a folder inside the WebDAV directory.
pub(crate) async fn upload_named_asset_in(
    app: &AppHandle,
    folder: &str,
    asset_name: &str,
    bytes: Vec<u8>,
) -> Result<(), String> {
    validate_named_asset_name(asset_name)?;
    let path = cloud_paths::folder_path(folder, asset_name);
    cloud_paths::validate_asset_path(&path)?;
    let Some((_, credential)) = connected_provider(app)? else {
        return Err(NOT_CONNECTED.to_owned());
    };
    let session = Session::from_credential(&credential)?;
    webdav_upload_path(&session, &path, bytes).await
}

/// Download one file from a folder inside the WebDAV directory.
pub(crate) async fn download_named_asset_in(
    app: &AppHandle,
    folder: &str,
    asset_name: &str,
) -> Result<Option<Vec<u8>>, String> {
    let path = cloud_paths::folder_path(folder, asset_name);
    cloud_paths::validate_asset_path(&path)?;
    let Some((_, credential)) = connected_provider(app)? else {
        return Err(NOT_CONNECTED.to_owned());
    };
    let session = Session::from_credential(&credential)?;
    webdav_download_path(&session, &path).await
}

/// List every independent offline asset inside the connected WebDAV directory.
pub(crate) async fn list_named_assets(app: &AppHandle) -> Result<Vec<String>, String> {
    let Some((_, credential)) = connected_provider(app)? else {
        return Err(NOT_CONNECTED.to_owned());
    };
    let session = Session::from_credential(&credential)?;
    let entries = webdav_list_entries(&session).await?;
    Ok(entries
        .into_iter()
        .filter(|entry| !entry.is_dir)
        .filter(|entry| {
            !entry.name.starts_with("plip-part-v1-") && !entry.name.starts_with("plip-parts-v1-")
        })
        .map(|entry| entry.relative_path)
        .collect())
}

fn should_skip_dir_name(name: &str) -> bool {
    name.is_empty()
        || name.starts_with('.')
        || name.starts_with('@')
        || name.starts_with('#')
}

/// List all Plip files recursively under the WebDAV base URL.
///
/// Uses a single `PROPFIND Depth: infinity` request when supported, and
/// automatically falls back to bounded-concurrency `Depth: 1` BFS traversal on
/// servers that require finite depth (such as Synology Apache `mod_dav` or
/// Jianguoyun) or silently clamp `Depth: infinity` to `Depth: 1`.
async fn webdav_list_entries(session: &Session) -> Result<Vec<WebDavEntry>, String> {
    let http = oauth_common::http_client(60, FAILED)?;
    let known_finite = finite_depth_bases()
        .lock()
        .map(|set| set.contains(&session.base_url))
        .unwrap_or(false);

    if !known_finite {
        let root_url = session.item_url("", true);
        let response = send_with_retry("propfind-infinity", || {
            session
                .apply_auth(http.request(webdav_method("PROPFIND"), &root_url))
                .header("Depth", "infinity")
                .header("Content-Type", "application/xml; charset=utf-8")
                .body(PROPFIND_BODY)
                .send()
        })
        .await?;
        let status = response.status().as_u16();
        if matches!(status, 400 | 403 | 501) {
            if let Ok(mut set) = finite_depth_bases().lock() {
                set.insert(session.base_url.clone());
            }
        } else if status == 404 {
            return Ok(Vec::new());
        } else {
            check_status(response.status(), false)?;
            let body = response.text().await.map_err(|_| FAILED.to_owned())?;
            let entries = parse_multistatus_xml(&body, &session.base_path);
            let mut files = Vec::new();
            let mut depth1_dirs = Vec::new();
            let mut saw_nested = false;
            for entry in entries {
                if entry.relative_path.is_empty() {
                    continue;
                }
                if entry.relative_path.contains('/') {
                    saw_nested = true;
                }
                if entry.is_dir {
                    if !entry.relative_path.contains('/') && !should_skip_dir_name(&entry.name) {
                        depth1_dirs.push(entry.relative_path);
                    }
                } else if cloud_paths::validate_asset_path(&entry.relative_path).is_ok() {
                    files.push(entry);
                }
            }
            if saw_nested || depth1_dirs.is_empty() {
                return Ok(files);
            }
            // Server may have silently clamped `Depth: infinity` to `Depth: 1`:
            // traverse the discovered top-level directories with `Depth: 1`.
            let nested = webdav_list_bfs(session, &http, depth1_dirs).await?;
            files.extend(nested);
            return Ok(files);
        }
    }

    webdav_list_bfs(session, &http, vec![String::new()]).await
}

/// Bounded-concurrency BFS listing using `PROPFIND Depth: 1`.
async fn webdav_list_bfs(
    session: &Session,
    http: &reqwest::Client,
    initial_dirs: Vec<String>,
) -> Result<Vec<WebDavEntry>, String> {
    let mut queue: VecDeque<String> = VecDeque::new();
    let mut visited: HashSet<String> = HashSet::new();
    for dir in initial_dirs {
        let normalized = dir.trim_matches('/').to_owned();
        if visited.insert(normalized.clone()) {
            queue.push_back(normalized);
        }
    }

    let mut files = Vec::new();
    while !queue.is_empty() {
        let mut batch = Vec::with_capacity(LIST_CONCURRENCY);
        while batch.len() < LIST_CONCURRENCY {
            let Some(dir) = queue.pop_front() else {
                break;
            };
            batch.push(dir);
        }
        let mut join_set = tokio::task::JoinSet::new();
        for dir in batch {
            let session_clone = session.clone();
            let http_clone = http.clone();
            join_set.spawn(async move {
                let entries = webdav_propfind_depth1(&session_clone, &http_clone, &dir).await?;
                Ok::<(String, Vec<WebDavEntry>), String>((dir, entries))
            });
        }
        while let Some(joined) = join_set.join_next().await {
            let (parent_dir, entries) = joined.map_err(|_| FAILED.to_owned())??;
            let parent_depth = if parent_dir.is_empty() {
                0
            } else {
                parent_dir.matches('/').count() + 1
            };
            for entry in entries {
                if entry.relative_path.is_empty() || entry.relative_path == parent_dir {
                    continue;
                }
                if entry.is_dir {
                    if parent_depth + 1 < MAX_TRAVERSAL_DEPTH
                        && !should_skip_dir_name(&entry.name)
                        && cloud_paths::validate_asset_path(&entry.relative_path).is_ok()
                        && visited.insert(entry.relative_path.clone())
                    {
                        queue.push_back(entry.relative_path);
                    }
                } else if cloud_paths::validate_asset_path(&entry.relative_path).is_ok() {
                    files.push(entry);
                }
            }
        }
    }
    Ok(files)
}

async fn webdav_propfind_depth1(
    session: &Session,
    http: &reqwest::Client,
    dir: &str,
) -> Result<Vec<WebDavEntry>, String> {
    let url = session.item_url(dir, true);
    let response = send_with_retry("propfind-depth1", || {
        session
            .apply_auth(http.request(webdav_method("PROPFIND"), &url))
            .header("Depth", "1")
            .header("Content-Type", "application/xml; charset=utf-8")
            .body(PROPFIND_BODY)
            .send()
    })
    .await?;
    if response.status().as_u16() == 404 {
        return Ok(Vec::new());
    }
    check_status(response.status(), false)?;
    let body = response.text().await.map_err(|_| FAILED.to_owned())?;
    Ok(parse_multistatus_xml(&body, &session.base_path))
}

// ============================================================================
// WebDAV XML Multistatus Parser (RFC 4918)
// ============================================================================

/// Strip XML namespace prefix (`D:href`, `lp1:getetag`, `href` -> `href`).
fn xml_local_name(raw_name: &str) -> &str {
    raw_name.rsplit(':').next().unwrap_or(raw_name)
}

/// Decode standard XML character & named entities.
fn decode_xml_entities(input: &str) -> String {
    if !input.contains('&') {
        return input.to_owned();
    }
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(amp) = rest.find('&') {
        out.push_str(&rest[..amp]);
        let after = &rest[amp + 1..];
        let Some(semi) = after.find(';') else {
            out.push('&');
            rest = after;
            continue;
        };
        let entity = &after[..semi];
        match entity {
            "amp" => out.push('&'),
            "lt" => out.push('<'),
            "gt" => out.push('>'),
            "quot" => out.push('"'),
            "apos" => out.push('\''),
            _ if entity.starts_with("#x") || entity.starts_with("#X") => {
                if let Some(ch) = u32::from_str_radix(&entity[2..], 16)
                    .ok()
                    .and_then(char::from_u32)
                {
                    out.push(ch);
                }
            }
            _ if entity.starts_with('#') => {
                if let Some(ch) = entity[1..].parse::<u32>().ok().and_then(char::from_u32) {
                    out.push(ch);
                }
            }
            _ => {
                out.push('&');
                out.push_str(entity);
                out.push(';');
            }
        }
        rest = &after[semi + 1..];
    }
    out.push_str(rest);
    out
}

/// Convert an HTTP-date (`Fri, 27 Nov 2026 22:07:03 GMT`) or ISO-8601 timestamp
/// into sortable UTC ISO-8601 (`2026-11-27T22:07:03Z`).
fn normalize_modified_timestamp(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    // Already ISO-8601 (`2026-11-27T22:07:03Z` or similar).
    if trimmed.len() >= 19
        && trimmed.as_bytes().get(4) == Some(&b'-')
        && trimmed.as_bytes().get(7) == Some(&b'-')
        && trimmed.as_bytes().get(10) == Some(&b'T')
    {
        return trimmed.to_owned();
    }
    // RFC 1123: `Fri, 27 Nov 2026 22:07:03 GMT`
    let after_comma = trimmed.split_once(',').map(|(_, r)| r.trim()).unwrap_or(trimmed);
    let parts: Vec<&str> = after_comma.split_whitespace().collect();
    if parts.len() >= 4 {
        let day = parts[0].parse::<u32>().ok();
        let month = match parts[1].to_ascii_lowercase().as_str() {
            "jan" => Some(1u32),
            "feb" => Some(2),
            "mar" => Some(3),
            "apr" => Some(4),
            "may" => Some(5),
            "jun" => Some(6),
            "jul" => Some(7),
            "aug" => Some(8),
            "sep" => Some(9),
            "oct" => Some(10),
            "nov" => Some(11),
            "dec" => Some(12),
            _ => None,
        };
        let year = parts[2].parse::<u32>().ok();
        let time = parts[3];
        if let (Some(day), Some(month), Some(year)) = (day, month, year) {
            if time.len() == 8 && time.as_bytes()[2] == b':' && time.as_bytes()[5] == b':' {
                return format!("{year:04}-{month:02}-{day:02}T{time}Z");
            }
        }
    }
    String::new()
}

fn href_to_relative_path(href: &str, base_path: &str) -> Option<String> {
    let trimmed = href.trim();
    if trimmed.is_empty() {
        return None;
    }
    let raw_path = if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        Url::parse(trimmed).ok()?.path().to_owned()
    } else {
        trimmed.split('?').next().unwrap_or(trimmed).to_owned()
    };
    let decoded = decode_url_path(&raw_path);
    if base_path.is_empty() {
        return Some(decoded.trim_matches('/').to_owned());
    }
    if decoded == base_path {
        return Some(String::new());
    }
    let prefix = format!("{base_path}/");
    decoded
        .strip_prefix(&prefix)
        .map(|rest| rest.trim_matches('/').to_owned())
}

#[derive(Default)]
struct PropStatAcc {
    status: String,
    is_dir: bool,
    etag: Option<String>,
    size: Option<u64>,
    last_modified: Option<String>,
}

/// Parse a WebDAV `207 Multi-Status` XML body into normalized `WebDavEntry` items.
///
/// Namespace-agnostic: works identically with Apache/Synology (`D:`/`lp1:`),
/// Nextcloud/sabre (`d:`), Jianguoyun, nginx, Caddy, rclone, and Alist.
fn parse_multistatus_xml(xml: &str, base_path: &str) -> Vec<WebDavEntry> {
    let mut entries = Vec::new();
    let bytes = xml.as_bytes();
    let mut pos = 0usize;
    let mut stack: Vec<String> = Vec::new();

    let mut in_response = false;
    let mut href = String::new();
    let mut resp_is_dir = false;
    let mut resp_etag: Option<String> = None;
    let mut resp_size: u64 = 0;
    let mut resp_modified = String::new();

    let mut in_propstat = false;
    let mut propstat = PropStatAcc::default();
    let mut text_buf = String::new();

    while pos < bytes.len() {
        if bytes[pos] == b'<' {
            // Comments: <!-- ... -->
            if xml[pos..].starts_with("<!--") {
                if let Some(end) = xml[pos + 4..].find("-->") {
                    pos = pos + 4 + end + 3;
                    continue;
                }
                break;
            }
            // Processing instructions / XML declaration: <? ... ?>
            if xml[pos..].starts_with("<?") {
                if let Some(end) = xml[pos + 2..].find("?>") {
                    pos = pos + 2 + end + 2;
                    continue;
                }
                break;
            }
            // CDATA: <![CDATA[ ... ]]>
            if xml[pos..].starts_with("<![CDATA[") {
                if let Some(end) = xml[pos + 9..].find("]]>") {
                    text_buf.push_str(&xml[pos + 9..pos + 9 + end]);
                    pos = pos + 9 + end + 3;
                    continue;
                }
                break;
            }
            let Some(rel_end) = xml[pos + 1..].find('>') else {
                break;
            };
            let tag_inner = xml[pos + 1..pos + 1 + rel_end].trim();
            pos = pos + 1 + rel_end + 1;
            if tag_inner.is_empty() || tag_inner.starts_with('!') {
                continue;
            }

            let is_closing = tag_inner.starts_with('/');
            let is_self_closing = !is_closing && tag_inner.ends_with('/');
            let raw_name = tag_inner
                .trim_start_matches('/')
                .trim_end_matches('/')
                .split_whitespace()
                .next()
                .unwrap_or("");
            let local = xml_local_name(raw_name).to_ascii_lowercase();

            if !is_closing {
                if local == "response" {
                    in_response = true;
                    href.clear();
                    resp_is_dir = false;
                    resp_etag = None;
                    resp_size = 0;
                    resp_modified.clear();
                } else if in_response && local == "propstat" {
                    in_propstat = true;
                    propstat = PropStatAcc::default();
                } else if in_propstat
                    && local == "collection"
                    && stack.last().map(String::as_str) == Some("resourcetype")
                {
                    propstat.is_dir = true;
                }

                if !is_self_closing {
                    stack.push(local);
                    text_buf.clear();
                }
            } else {
                let text = decode_xml_entities(text_buf.trim());
                if in_response {
                    match local.as_str() {
                        "href" if stack.len() >= 2 && stack[stack.len() - 2] == "response" => {
                            if href.is_empty() {
                                href = text;
                            }
                        }
                        "status" if in_propstat => {
                            propstat.status = text;
                        }
                        "getetag" if in_propstat => {
                            if !text.is_empty() {
                                propstat.etag = Some(text);
                            }
                        }
                        "getcontentlength" if in_propstat => {
                            if let Ok(n) = text.parse::<u64>() {
                                propstat.size = Some(n);
                            }
                        }
                        "getlastmodified" if in_propstat => {
                            if !text.is_empty() {
                                propstat.last_modified = Some(text);
                            }
                        }
                        "propstat" if in_propstat => {
                            let ok = propstat.status.is_empty()
                                || propstat.status.contains(" 200 ");
                            if ok {
                                if propstat.is_dir {
                                    resp_is_dir = true;
                                }
                                if let Some(etag) = propstat.etag.take() {
                                    resp_etag = Some(etag);
                                }
                                if let Some(size) = propstat.size {
                                    resp_size = size;
                                }
                                if let Some(lm) = propstat.last_modified.take() {
                                    resp_modified = normalize_modified_timestamp(&lm);
                                }
                            }
                            in_propstat = false;
                        }
                        "response" => {
                            if let Some(rel_path) = href_to_relative_path(&href, base_path) {
                                let name = rel_path
                                    .rsplit('/')
                                    .next()
                                    .unwrap_or("")
                                    .to_owned();
                                let rev = resp_etag.take().or_else(|| {
                                    if !resp_modified.is_empty() || resp_size > 0 {
                                        Some(format!("m:{resp_modified}:{resp_size}"))
                                    } else {
                                        None
                                    }
                                });
                                entries.push(WebDavEntry {
                                    name,
                                    relative_path: rel_path,
                                    is_dir: resp_is_dir,
                                    rev,
                                    size: resp_size,
                                    modified: std::mem::take(&mut resp_modified),
                                });
                            }
                            in_response = false;
                            in_propstat = false;
                        }
                        _ => {}
                    }
                }
                if let Some(idx) = stack.iter().rposition(|tag| tag == &local) {
                    stack.truncate(idx);
                }
                text_buf.clear();
            }
        } else {
            let next_lt = xml[pos..].find('<').map(|i| pos + i).unwrap_or(bytes.len());
            text_buf.push_str(&xml[pos..next_lt]);
            pos = next_lt;
        }
    }

    entries
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_urls_with_custom_ports_and_remote_paths() {
        let (url, label) =
            normalize_webdav_base_url("https://dav.example.com:5006", Some("/home/Plip/")).unwrap();
        assert_eq!(url, "https://dav.example.com:5006/home/Plip");
        assert_eq!(label, "dav.example.com:5006/home/Plip");

        let (url2, label2) =
            normalize_webdav_base_url("https://dav.example.com:5006/home/Plip/", None).unwrap();
        assert_eq!(url2, url);
        assert_eq!(label2, label);

        let (url3, _) =
            normalize_webdav_base_url("http://192.168.1.10:5244/dav", Some("书籍/Plip")).unwrap();
        assert_eq!(url3, "http://192.168.1.10:5244/dav/%E4%B9%A6%E7%B1%8D/Plip");

        assert!(normalize_webdav_base_url("ftp://example.com/dav", None).is_err());
        assert!(normalize_webdav_base_url("https://example.com", Some("../etc")).is_err());
        assert!(normalize_webdav_base_url("", None).is_err());
    }

    #[test]
    fn parses_synology_apache_multistatus_xml() {
        let xml = r#"<?xml version="1.0" encoding="utf-8"?>
<D:multistatus xmlns:D="DAV:">
<D:response xmlns:lp1="DAV:" xmlns:lp2="http://apache.org/dav/props/">
<D:href>/home/Plip</D:href>
<D:propstat>
<D:prop>
<lp1:resourcetype><D:collection/></lp1:resourcetype>
<lp1:getlastmodified>Fri, 27 Nov 2026 22:07:03 GMT</lp1:getlastmodified>
<lp1:getetag>"1000-6614947b4ea01"</lp1:getetag>
</D:prop>
<D:status>HTTP/1.1 200 OK</D:status>
</D:propstat>
<D:propstat>
<D:prop><D:getcontentlength/></D:prop>
<D:status>HTTP/1.1 404 Not Found</D:status>
</D:propstat>
</D:response>
<D:response xmlns:lp1="DAV:">
<D:href>/home/Plip/books/0123456789abcdef0123456789abcdef/plip-book-v2-0123456789abcdef0123456789abcdef.json</D:href>
<D:propstat>
<D:prop>
<lp1:resourcetype/>
<lp1:getetag>&quot;abc-123&quot;</lp1:getetag>
<lp1:getcontentlength>4096</lp1:getcontentlength>
<lp1:getlastmodified>Sat, 26 Dec 2026 12:30:05 GMT</lp1:getlastmodified>
</D:prop>
<D:status>HTTP/1.1 200 OK</D:status>
</D:propstat>
</D:response>
</D:multistatus>"#;

        let parsed = parse_multistatus_xml(xml, "/home/Plip");
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].relative_path, "");
        assert!(parsed[0].is_dir);

        assert_eq!(
            parsed[1].relative_path,
            "books/0123456789abcdef0123456789abcdef/plip-book-v2-0123456789abcdef0123456789abcdef.json"
        );
        assert_eq!(
            parsed[1].name,
            "plip-book-v2-0123456789abcdef0123456789abcdef.json"
        );
        assert!(!parsed[1].is_dir);
        assert_eq!(parsed[1].rev.as_deref(), Some("\"abc-123\""));
        assert_eq!(parsed[1].size, 4096);
        assert_eq!(parsed[1].modified, "2026-12-26T12:30:05Z");
    }

    #[test]
    fn parses_default_namespace_and_full_url_href() {
        let xml = r#"<multistatus xmlns="DAV:">
          <response>
            <href>https://dav.example.com:5006/%E4%B9%A6%E5%BA%93/Plip/global/plip-agent-v1.json</href>
            <propstat>
              <prop>
                <resourcetype></resourcetype>
                <getetag>W/"weak-etag-1"</getetag>
                <getcontentlength>128</getcontentlength>
              </prop>
              <status>HTTP/1.1 200 OK</status>
            </propstat>
          </response>
        </multistatus>"#;

        let parsed = parse_multistatus_xml(xml, "/书库/Plip");
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].relative_path, "global/plip-agent-v1.json");
        assert_eq!(parsed[0].name, "plip-agent-v1.json");
        assert_eq!(parsed[0].rev.as_deref(), Some("W/\"weak-etag-1\""));
        assert_eq!(parsed[0].size, 128);
        assert!(!is_strong_etag(parsed[0].rev.as_deref().unwrap()));
        assert!(is_strong_etag("\"abc-123\""));
    }

    #[test]
    fn strong_etag_detection_and_skip_dir_rules() {
        assert!(is_strong_etag("\"12345\""));
        assert!(!is_strong_etag("W/\"12345\""));
        assert!(!is_strong_etag("m:2026-12-26T00:00:00Z:100"));
        assert!(should_skip_dir_name("@eaDir"));
        assert!(should_skip_dir_name("#recycle"));
        assert!(should_skip_dir_name(".Trash"));
        assert!(!should_skip_dir_name("books"));
        assert!(!should_skip_dir_name("global"));
    }

    #[tokio::test]
    #[ignore = "live WebDAV smoke test; set PLIP_TEST_WEBDAV_URL, PLIP_TEST_WEBDAV_PATH, PLIP_TEST_WEBDAV_USER, PLIP_TEST_WEBDAV_PASS"]
    async fn live_webdav_roundtrip() {
        let raw_url = std::env::var("PLIP_TEST_WEBDAV_URL").expect("PLIP_TEST_WEBDAV_URL");
        let remote_path = std::env::var("PLIP_TEST_WEBDAV_PATH").ok();
        let username = std::env::var("PLIP_TEST_WEBDAV_USER").unwrap_or_default();
        let password = std::env::var("PLIP_TEST_WEBDAV_PASS").unwrap_or_default();

        // 1. Read-only root check (if remote_path is provided, verify root behavior separately is optional)
        let (base_url, _) =
            normalize_webdav_base_url(&raw_url, remote_path.as_deref()).expect("valid url");
        let cred = Credential {
            provider: Provider::WebDav.name().to_owned(),
            subject: digest_bytes(format!("{base_url}\0{username}").as_bytes()),
            label: None,
            url: base_url.clone(),
            username,
            password,
        };
        let session = Session::from_credential(&cred).expect("session");

        // 2. Connect (auto-MKCOL + write/delete probe)
        verify_webdav_connection(&session)
            .await
            .expect("verify_webdav_connection");

        // 3. Sidecar create, conflict, update, stale-ETag conflict
        let asset = "plip-book-v2-0123456789abcdef0123456789abcdef.json";
        let rev1 = webdav_upload_sidecar(&session, asset, br#"{"v":1}"#.to_vec(), None)
            .await
            .expect("create sidecar");
        assert!(!rev1.is_empty(), "expected non-empty ETag/rev");
        let dup_err = webdav_upload_sidecar(&session, asset, br#"{"v":2}"#.to_vec(), None)
            .await
            .expect_err("duplicate create must conflict");
        assert_eq!(dup_err, CONFLICT);

        let rev2 = webdav_upload_sidecar(&session, asset, br#"{"v":2}"#.to_vec(), Some(&rev1))
            .await
            .expect("update sidecar");
        assert_ne!(rev1, rev2, "expected ETag to change after update");
        let stale_err =
            webdav_upload_sidecar(&session, asset, br#"{"v":3}"#.to_vec(), Some(&rev1))
                .await
                .expect_err("stale update must conflict");
        assert_eq!(stale_err, CONFLICT);

        // 4. Listing (Depth: infinity or BFS Depth: 1 fallback) finds nested sidecar with matching rev2
        let listed = webdav_list_entries(&session)
            .await
            .expect("webdav_list_entries");
        let found = listed
            .iter()
            .find(|e| e.name == asset)
            .expect("listed entries should include sidecar");
        assert_eq!(found.rev.as_deref(), Some(rev2.as_str()));

        // 5. Download + Range resumable download
        let downloaded = webdav_download_named(&session, asset)
            .await
            .expect("download")
            .expect("exists");
        assert_eq!(downloaded, br#"{"v":2}"#);

        let media_asset = "plip-media-v1-0123456789abcdef0123456789abcdef.bin";
        let payload = vec![0x5Au8; 65_536];
        store_named_asset(&session, media_asset, payload.clone())
            .await
            .expect("store media");
        let tmp = tempfile::NamedTempFile::new().expect("tmp");
        let mut last_reported = 0u64;
        let total = webdav_download_file_resumable(
            &session,
            media_asset,
            tmp.path(),
            &mut |r, _| last_reported = r,
        )
        .await
        .expect("resumable")
        .expect("media exists");
        assert_eq!(total, payload.len() as u64);
        assert_eq!(last_reported, payload.len() as u64);
        assert_eq!(std::fs::read(tmp.path()).unwrap(), payload);

        // 6. Delete files and clean up temporary test root directory
        webdav_delete_named(&session, asset).await.expect("delete sidecar");
        webdav_delete_named(&session, media_asset).await.expect("delete media");
        let http = oauth_common::http_client(30, FAILED).unwrap();
        let del_root = session
            .apply_auth(http.delete(session.item_url("", true)))
            .send()
            .await
            .expect("delete test folder");
        assert!(del_root.status().is_success() || del_root.status().as_u16() == 404);
    }

    #[tokio::test]
    #[ignore = "live two-device library_sync E2E test; set PLIP_TEST_WEBDAV_URL, PLIP_TEST_WEBDAV_PATH, PLIP_TEST_WEBDAV_USER, PLIP_TEST_WEBDAV_PASS"]
    async fn live_webdav_full_library_sync_e2e() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc;

        struct CountingTransport {
            inner: WebDavTransport,
            sidecar_uploads: AtomicUsize,
            sidecar_downloads: AtomicUsize,
            shard_uploads: AtomicUsize,
        }

        impl CountingTransport {
            fn new(session: Session) -> Self {
                Self {
                    inner: WebDavTransport::new(session, None),
                    sidecar_uploads: AtomicUsize::new(0),
                    sidecar_downloads: AtomicUsize::new(0),
                    shard_uploads: AtomicUsize::new(0),
                }
            }
            fn counts(&self) -> (usize, usize, usize) {
                (
                    self.sidecar_uploads.load(Ordering::SeqCst),
                    self.sidecar_downloads.load(Ordering::SeqCst),
                    self.shard_uploads.load(Ordering::SeqCst),
                )
            }
            fn reset(&self) {
                self.sidecar_uploads.store(0, Ordering::SeqCst);
                self.sidecar_downloads.store(0, Ordering::SeqCst);
                self.shard_uploads.store(0, Ordering::SeqCst);
            }
        }

        impl Transport for CountingTransport {
            async fn list_cloud_inventory_delta(
                &self,
                target: &SyncTarget<'_>,
                cursor: Option<&str>,
            ) -> Result<CloudInventoryDelta, String> {
                self.inner.list_cloud_inventory_delta(target, cursor).await
            }
            async fn list_cloud_inventory(
                &self,
                target: &SyncTarget<'_>,
            ) -> Result<(Vec<(String, String)>, Option<BTreeSet<String>>), String> {
                self.inner.list_cloud_inventory(target).await
            }
            async fn list_book_sidecars(
                &self,
                target: &SyncTarget<'_>,
            ) -> Result<Vec<(String, String)>, String> {
                self.inner.list_book_sidecars(target).await
            }
            async fn fetch_book_sidecar(
                &self,
                target: &SyncTarget<'_>,
                asset_name: &str,
            ) -> Result<Option<Vec<u8>>, String> {
                self.sidecar_downloads.fetch_add(1, Ordering::SeqCst);
                self.inner.fetch_book_sidecar(target, asset_name).await
            }
            async fn save_book_sidecar(
                &self,
                target: &SyncTarget<'_>,
                asset_name: &str,
                bytes: Vec<u8>,
                version: Option<&str>,
            ) -> Result<String, String> {
                self.sidecar_uploads.fetch_add(1, Ordering::SeqCst);
                self.inner
                    .save_book_sidecar(target, asset_name, bytes, version)
                    .await
            }
            async fn fetch_shard(
                &self,
                target: &SyncTarget<'_>,
                asset_name: &str,
            ) -> Result<Option<Vec<u8>>, String> {
                self.inner.fetch_shard(target, asset_name).await
            }
            async fn fetch_shard_file(
                &self,
                target: &SyncTarget<'_>,
                asset_name: &str,
                path: &Path,
            ) -> Result<Option<()>, String> {
                self.inner.fetch_shard_file(target, asset_name, path).await
            }
            async fn shard_stored(
                &self,
                target: &SyncTarget<'_>,
                asset_name: &str,
            ) -> Result<Option<bool>, String> {
                self.inner.shard_stored(target, asset_name).await
            }
            async fn save_shard(
                &self,
                target: &SyncTarget<'_>,
                asset_name: &str,
                bytes: Vec<u8>,
            ) -> Result<(), String> {
                self.shard_uploads.fetch_add(1, Ordering::SeqCst);
                self.inner.save_shard(target, asset_name, bytes).await
            }
            async fn save_shard_file(
                &self,
                target: &SyncTarget<'_>,
                asset_name: &str,
                path: &Path,
            ) -> Result<(), String> {
                self.shard_uploads.fetch_add(1, Ordering::SeqCst);
                self.inner.save_shard_file(target, asset_name, path).await
            }
            async fn delete_shard(
                &self,
                target: &SyncTarget<'_>,
                asset_name: &str,
            ) -> Result<(), String> {
                self.inner.delete_shard(target, asset_name).await
            }
            async fn save_shard_reader(
                &self,
                target: &SyncTarget<'_>,
                asset_name: &str,
                size: u64,
                read: &(dyn Fn(usize, usize) -> Result<Vec<u8>, String> + Sync),
            ) -> Result<(), String> {
                self.shard_uploads.fetch_add(1, Ordering::SeqCst);
                self.inner
                    .save_shard_reader(target, asset_name, size, read)
                    .await
            }
        }

        let raw_url = std::env::var("PLIP_TEST_WEBDAV_URL").expect("PLIP_TEST_WEBDAV_URL");
        let remote_path = std::env::var("PLIP_TEST_WEBDAV_PATH").expect("PLIP_TEST_WEBDAV_PATH");
        let username = std::env::var("PLIP_TEST_WEBDAV_USER").unwrap_or_default();
        let password = std::env::var("PLIP_TEST_WEBDAV_PASS").unwrap_or_default();

        // A. Wrong password must fail cleanly with cloudAuthFailed
        {
            let (base_url, _) = normalize_webdav_base_url(&raw_url, Some(&remote_path)).unwrap();
            let bad_session = Session::from_credential(&Credential {
                provider: "webdav".into(),
                subject: "bad".into(),
                label: None,
                url: base_url,
                username: username.clone(),
                password: "wrong-password-123".into(),
            })
            .unwrap();
            let err = verify_webdav_connection(&bad_session)
                .await
                .expect_err("wrong password must fail");
            assert_eq!(err, AUTH_FAILED);
            println!("[e2e] wrong password rejected cleanly: {err}");
        }

        // B. Read-only Synology root `/` must fail cleanly with cloudDirectoryUnwritable
        {
            let (root_url, _) = normalize_webdav_base_url(&raw_url, None).unwrap();
            let root_session = Session::from_credential(&Credential {
                provider: "webdav".into(),
                subject: "root".into(),
                label: None,
                url: root_url,
                username: username.clone(),
                password: password.clone(),
            })
            .unwrap();
            let err = verify_webdav_connection(&root_session)
                .await
                .expect_err("read-only Synology root must fail");
            assert_eq!(err, UNWRITABLE);
            println!("[e2e] read-only root rejected cleanly: {err}");
        }

        // C. Valid subfolder connect + full two-device library sync
        let (base_url, _) = normalize_webdav_base_url(&raw_url, Some(&remote_path)).unwrap();
        let subject = digest_bytes(format!("{base_url}\0{username}").as_bytes());
        let session = Session::from_credential(&Credential {
            provider: "webdav".into(),
            subject: subject.clone(),
            label: None,
            url: base_url.clone(),
            username,
            password,
        })
        .unwrap();

        verify_webdav_connection(&session)
            .await
            .expect("verify_webdav_connection");
        println!("[e2e] connected to {base_url}");

        let dir_a = tempfile::tempdir().unwrap();
        let dir_b = tempfile::tempdir().unwrap();
        let archives_a = dir_a.path().join("ComicArchives");
        let archives_b = dir_b.path().join("ComicArchives");
        let originals_a = dir_a.path().join("Originals");
        let originals_b = dir_b.path().join("Originals");
        std::fs::create_dir_all(&archives_a).unwrap();
        std::fs::create_dir_all(&archives_b).unwrap();
        std::fs::create_dir_all(&originals_a).unwrap();
        std::fs::create_dir_all(&originals_b).unwrap();

        let db_a = DbState(Arc::new(Mutex::new(
            crate::db::init_db(dir_a.path().to_path_buf()).unwrap(),
        )));
        let db_b = DbState(Arc::new(Mutex::new(
            crate::db::init_db(dir_b.path().to_path_buf()).unwrap(),
        )));

        let book_id = "book_webdav_e2e_001";
        let orig_bytes = "WebDAV 同步端到端测试原文内容\n".repeat(3000).into_bytes();
        std::fs::write(originals_a.join(format!("{book_id}.txt")), &orig_bytes).unwrap();
        {
            let conn = db_a.0.lock().unwrap();
            let meta = serde_json::json!({
                "id": book_id,
                "title": "WebDAV 测试书籍",
                "author": "Plip",
                "format": "txt",
                "totalChapters": 1,
                "addedAt": 1700000000000u64,
                "lastReadAt": 1700000001000u64,
                "progress": { "chapterIndex": 0, "blockIndex": 0, "percent": 10 }
            })
            .to_string();
            conn.execute(
                "INSERT INTO books (id, updated_at, data) VALUES (?1, ?2, ?3)",
                rusqlite::params![book_id, 1700000001000i64, meta],
            )
            .unwrap();
            let chapter = serde_json::json!({
                "id": format!("{book_id}:0"),
                "bookId": book_id,
                "index": 0,
                "title": "第一章",
                "blocks": [{ "id": "b0", "type": "paragraph", "text": "测试章节内容" }]
            })
            .to_string();
            conn.execute(
                "INSERT INTO chapters (id, book_id, chapter_index, data) VALUES (?1, ?2, 0, ?3)",
                rusqlite::params![format!("{book_id}:0"), book_id, chapter],
            )
            .unwrap();
            let ann = serde_json::json!({
                "id": "ann_e2e_1",
                "bookId": book_id,
                "chapterIndex": 0,
                "quote": "测试划线",
                "note": "WebDAV 笔记",
                "updatedAt": 1700000002000u64
            })
            .to_string();
            conn.execute(
                "INSERT INTO annotations (id, book_id, data) VALUES ('ann_e2e_1', ?1, ?2)",
                rusqlite::params![book_id, ann],
            )
            .unwrap();
            let bm = serde_json::json!({
                "id": "bm_e2e_1",
                "bookId": book_id,
                "chapterIndex": 0,
                "createdAt": 1700000003000u64
            })
            .to_string();
            conn.execute(
                "INSERT INTO bookmarks (id, book_id, data) VALUES ('bm_e2e_1', ?1, ?2)",
                rusqlite::params![book_id, bm],
            )
            .unwrap();
        }

        let guard = || -> Result<(), String> { Ok(()) };
        let opts_a = library_sync::SidecarSyncOptions {
            archives_dir: Some(archives_a.as_path()),
            publish_translations: true,
            auto_download_media: true,
        };
        let opts_b = library_sync::SidecarSyncOptions {
            archives_dir: Some(archives_b.as_path()),
            publish_translations: true,
            auto_download_media: true,
        };

        // Sync #1: Device A pushes book + original file
        let transport_a = CountingTransport::new(session.clone());
        library_sync::sync_book_sidecars_with_media(
            &transport_a,
            &db_a,
            &subject,
            "webdav",
            &guard,
            opts_a,
        )
        .await
        .expect("Sync #1 failed");
        let (up1, dl1, sh1) = transport_a.counts();
        println!("[e2e] Sync #1 (Device A initial push): sidecar_uploads={up1}, sidecar_downloads={dl1}, shard_uploads={sh1}");
        assert_eq!(up1, 1, "expected 1 sidecar upload on initial push");
        assert_eq!(sh1, 1, "expected 1 original file shard upload on initial push");

        // Sync #2: Device A repeat sync with NO changes -> ZERO uploads AND ZERO sidecar downloads!
        transport_a.reset();
        let changed2 = library_sync::sync_book_sidecars_with_media(
            &transport_a,
            &db_a,
            &subject,
            "webdav",
            &guard,
            library_sync::SidecarSyncOptions {
                archives_dir: Some(archives_a.as_path()),
                publish_translations: true,
                auto_download_media: true,
            },
        )
        .await
        .expect("Sync #2 failed");
        let (up2, dl2, sh2) = transport_a.counts();
        println!("[e2e] Sync #2 (Device A idle repeat): changed={changed2}, sidecar_uploads={up2}, sidecar_downloads={dl2}, shard_uploads={sh2}");
        assert_eq!(up2, 0, "idle repeat sync must do 0 sidecar uploads");
        assert_eq!(dl2, 0, "idle repeat sync must skip unchanged sidecars (0 downloads)");
        assert_eq!(sh2, 0, "idle repeat sync must do 0 shard uploads");

        // Sync #3: Device A updates reading progress -> ONLY 1 tiny sidecar upload, 0 binary shard re-uploads!
        {
            let conn = db_a.0.lock().unwrap();
            let raw: String = conn
                .query_row("SELECT data FROM books WHERE id = ?1", [book_id], |r| r.get(0))
                .unwrap();
            let mut v: serde_json::Value = serde_json::from_str(&raw).unwrap();
            v["progress"]["percent"] = serde_json::json!(42);
            v["lastReadAt"] = serde_json::json!(1700000010000u64);
            conn.execute(
                "UPDATE books SET updated_at = ?1, data = ?2 WHERE id = ?3",
                rusqlite::params![1700000010000i64, v.to_string(), book_id],
            )
            .unwrap();
        }
        transport_a.reset();
        library_sync::sync_book_sidecars_with_media(
            &transport_a,
            &db_a,
            &subject,
            "webdav",
            &guard,
            library_sync::SidecarSyncOptions {
                archives_dir: Some(archives_a.as_path()),
                publish_translations: true,
                auto_download_media: true,
            },
        )
        .await
        .expect("Sync #3 failed");
        let (up3, _, sh3) = transport_a.counts();
        println!("[e2e] Sync #3 (Device A progress update): sidecar_uploads={up3}, shard_uploads={sh3}");
        assert_eq!(up3, 1, "progress edit should upload only 1 sidecar");
        assert_eq!(sh3, 0, "progress edit must NOT re-upload original binary file");

        // Sync #4: Device B (fresh DB) pulls everything cleanly with 0 uploads!
        let transport_b = CountingTransport::new(session.clone());
        let changed4 = library_sync::sync_book_sidecars_with_media(
            &transport_b,
            &db_b,
            &subject,
            "webdav",
            &guard,
            opts_b,
        )
        .await
        .expect("Sync #4 failed");
        let (up4, dl4, sh4) = transport_b.counts();
        println!("[e2e] Sync #4 (Device B fresh pull): changed={changed4}, sidecar_uploads={up4}, sidecar_downloads={dl4}, shard_uploads={sh4}");
        assert!(changed4, "Device B should receive new library items");
        assert_eq!(up4, 0, "fresh pull should not upload sidecars");
        assert_eq!(sh4, 0, "fresh pull should not upload shards");

        {
            let conn = db_b.0.lock().unwrap();
            let raw: String = conn
                .query_row("SELECT data FROM books WHERE id = ?1", [book_id], |r| r.get(0))
                .expect("Device B must have synced book");
            let v: serde_json::Value = serde_json::from_str(&raw).unwrap();
            assert_eq!(v["title"], "WebDAV 测试书籍");
            assert_eq!(v["progress"]["percent"], 42);
            let ann_cnt: i64 = conn
                .query_row("SELECT COUNT(*) FROM annotations WHERE book_id = ?1", [book_id], |r| r.get(0))
                .unwrap();
            let bm_cnt: i64 = conn
                .query_row("SELECT COUNT(*) FROM bookmarks WHERE book_id = ?1", [book_id], |r| r.get(0))
                .unwrap();
            assert_eq!(ann_cnt, 1);
            assert_eq!(bm_cnt, 1);
        }
        let pulled_orig = std::fs::read(originals_b.join(format!("{book_id}.txt")))
            .expect("Device B must have downloaded original file");
        assert_eq!(pulled_orig, orig_bytes);

        // Clean up temporary test directory on WebDAV server completely
        let http = oauth_common::http_client(30, FAILED).unwrap();
        let del_root = session
            .apply_auth(http.delete(session.item_url("", true)))
            .send()
            .await
            .expect("delete test folder");
        assert!(del_root.status().is_success() || del_root.status().as_u16() == 404);
        println!("[e2e] cleaned up temporary WebDAV folder {base_url}");
    }
}
