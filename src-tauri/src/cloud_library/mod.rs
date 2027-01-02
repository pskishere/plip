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
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque};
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
const LIST_CONCURRENCY: usize = 12;

/// Maximum directory nesting depth scanned under the configured WebDAV root.
/// Plip stores files at depth 0 (root), 1 (`global/`, `tmp/`), or 2
/// (`books/<hash>/`), so 4 gives headroom while preventing symlink cycles.
const MAX_TRAVERSAL_DEPTH: usize = 4;

const PROPFIND_BODY: &str = r#"<?xml version="1.0" encoding="utf-8"?><D:propfind xmlns:D="DAV:"><D:prop><D:resourcetype/><D:getetag/><D:getcontentlength/><D:getlastmodified/></D:prop></D:propfind>"#;
const LOCK_BODY: &str = r#"<?xml version="1.0" encoding="utf-8"?><D:lockinfo xmlns:D="DAV:"><D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:write/></D:locktype><D:owner><D:href>urn:plip:webdav</D:href></D:owner></D:lockinfo>"#;
const COMPOSITE_SHA256_SEP: &str = "|sha256:";

const WEBDAV_PROVIDER: &str = "webdav";

/// What the settings panel needs to know about the cloud sync.
#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudLibraryStatus {
    pub webdav_supported: bool,
    pub provider: Option<String>,
    pub server_url: Option<String>,
    pub username: Option<String>,
    pub bypass_proxy: bool,
    pub account: Option<String>,
    pub account_id: Option<String>,
    pub connected: bool,
    pub last_sync: Option<u64>,
    pub library_changed: bool,
}

fn default_bypass_proxy() -> bool {
    true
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
    #[serde(default = "default_bypass_proxy")]
    bypass_proxy: bool,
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
    bypass_proxy: bool,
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
            bypass_proxy: credential.bypass_proxy,
        })
    }

    fn http_client(&self, timeout_secs: u64) -> Result<reqwest::Client, String> {
        if self.bypass_proxy {
            crate::http_client::direct_no_redirect(12, timeout_secs).map_err(|_| FAILED.to_owned())
        } else {
            oauth_common::http_client(timeout_secs, FAILED).map_err(str::to_owned)
        }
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

type KnownFilesMap = HashMap<String, (String, Option<String>)>;

/// Maximum size allowed for in-memory multi-part asset reassembly (protects
/// against corrupt or tampered remote manifests triggering OOM).
const MAX_BUFFERED_NAMED_ASSET_BYTES: u64 = 512 * 1024 * 1024;
const MAX_INITIAL_ASSET_CAPACITY: usize = 4 * 1024 * 1024;

/// The WebDAV transport.
struct WebDavTransport {
    session: Session,
    /// Optional initial full-tree listing captured during sync pre-check so we
    /// never scan the WebDAV tree twice when there are no legacy files to move.
    prefetched: Mutex<Option<Vec<WebDavEntry>>>,
    /// Snapshot of `asset_name -> (relative_path, rev)` from the latest
    /// `PROPFIND` scan so downloads, existence checks, and atomic `If-Match`
    /// sidecar writes avoid redundant 404/PROPFIND round-trips.
    known_files: Mutex<Option<KnownFilesMap>>,
    /// Composite `<etag>|sha256:<hex>` revisions observed from recent sidecar
    /// downloads or saves, so `save_book_sidecar` still carries the exact
    /// downloaded content digest even when `library_sync` passes a raw
    /// `PROPFIND` ETag.
    fetched_sidecar_revs: Mutex<HashMap<String, String>>,
}

impl WebDavTransport {
    fn new(session: Session, prefetched: Option<Vec<WebDavEntry>>) -> Self {
        let initial_known = prefetched.as_deref().map(build_known_files_snapshot);
        Self {
            session,
            prefetched: Mutex::new(prefetched),
            known_files: Mutex::new(initial_known),
            fetched_sidecar_revs: Mutex::new(HashMap::new()),
        }
    }

    fn check_account(&self, target: &SyncTarget<'_>) -> Result<(), String> {
        if target.account != self.session.subject() {
            return Err(FAILED.to_owned());
        }
        Ok(())
    }

    async fn list_entries(&self) -> Result<Vec<WebDavEntry>, String> {
        let entries = if let Some(prefetched) = self
            .prefetched
            .lock()
            .ok()
            .and_then(|mut guard| guard.take())
        {
            prefetched
        } else {
            webdav_list_entries(&self.session).await?
        };
        let snapshot = build_known_files_snapshot(&entries);
        if let Ok(mut guard) = self.known_files.lock() {
            *guard = Some(snapshot);
        }
        Ok(entries)
    }

    fn known_lookup(&self, asset_name: &str) -> Option<Option<(String, Option<String>)>> {
        let guard = self.known_files.lock().ok()?;
        let map = guard.as_ref()?;
        Some(map.get(asset_name).cloned())
    }

    fn record_known(&self, asset_name: &str, relative_path: String, rev: Option<String>) {
        if let Ok(mut guard) = self.known_files.lock() {
            if let Some(map) = guard.as_mut() {
                map.insert(asset_name.to_owned(), (relative_path, rev));
            }
        }
    }

    fn record_fetched_sidecar_rev(&self, asset_name: &str, rev: &str) {
        if rev_content_digest(rev).is_none() {
            return;
        }
        if let Ok(mut guard) = self.fetched_sidecar_revs.lock() {
            guard.insert(asset_name.to_owned(), rev.to_owned());
        }
    }

    fn fetched_sidecar_rev(&self, asset_name: &str) -> Option<String> {
        self.fetched_sidecar_revs
            .lock()
            .ok()
            .and_then(|guard| guard.get(asset_name).cloned())
    }

    fn forget_fetched_sidecar_rev(&self, asset_name: &str) {
        if let Ok(mut guard) = self.fetched_sidecar_revs.lock() {
            guard.remove(asset_name);
        }
    }

    fn forget_known(&self, asset_name: &str) {
        if let Ok(mut guard) = self.known_files.lock() {
            if let Some(map) = guard.as_mut() {
                map.remove(asset_name);
            }
        }
    }
}

/// Build a `known_files` lookup snapshot by borrowing `&[WebDavEntry]` without
/// cloning the full entry vector.
fn build_known_files_snapshot(entries: &[WebDavEntry]) -> KnownFilesMap {
    let mut best: HashMap<&str, (&WebDavEntry, usize)> = HashMap::with_capacity(entries.len());
    for entry in entries {
        if entry.is_dir {
            continue;
        }
        let depth = folder_depth(entry);
        match best.get(entry.name.as_str()) {
            Some((_, prev_depth)) if depth <= *prev_depth => {}
            _ => {
                best.insert(entry.name.as_str(), (entry, depth));
            }
        }
    }
    best.into_iter()
        .map(|(name, (entry, _))| {
            (
                name.to_owned(),
                (entry.relative_path.clone(), entry.rev.clone()),
            )
        })
        .collect()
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

fn build_inventory_delta(entries: Vec<WebDavEntry>, reset: bool) -> CloudInventoryDelta {
    let mut upserted_sidecars = Vec::new();
    let mut upserted_names = Vec::new();
    let mut global_revs = BTreeMap::new();
    for (name, entry) in newest_entries(entries) {
        if name.starts_with("plip-book-v2-") && name.ends_with(".json") {
            if let Some(rev) = entry.rev {
                upserted_sidecars.push((name.clone(), rev));
            }
        } else if name == cloud_paths::COLLECTIONS_ASSET
            || name == cloud_paths::AGENT_CONVERSATIONS_ASSET
            || name == cloud_paths::JOBS_ASSET
        {
            if let Some(rev) = entry.rev {
                global_revs.insert(name.clone(), rev);
            }
        }
        upserted_names.push(name);
    }
    CloudInventoryDelta {
        reset,
        cursor: None,
        upserted_sidecars,
        upserted_names,
        deleted_names: Vec::new(),
        global_revs,
    }
}

impl Transport for WebDavTransport {
    async fn list_cloud_inventory_delta(
        &self,
        target: &SyncTarget<'_>,
        _cursor: Option<&str>,
    ) -> Result<CloudInventoryDelta, String> {
        self.check_account(target)?;
        let entries = self.list_entries().await?;
        Ok(build_inventory_delta(entries, true))
    }

    async fn list_targeted_book_inventory(
        &self,
        target: &SyncTarget<'_>,
        book_hashes: &[String],
    ) -> Result<CloudInventoryDelta, String> {
        self.check_account(target)?;
        let entries = webdav_list_targeted_entries(&self.session, book_hashes).await?;
        Ok(build_inventory_delta(entries, false))
    }

    async fn fetch_asset_rev(
        &self,
        target: &SyncTarget<'_>,
        asset_name: &str,
    ) -> Result<Option<Option<String>>, String> {
        self.check_account(target)?;
        let path = cloud_paths::asset_path(asset_name);
        match webdav_asset_metadata(&self.session, &path).await? {
            Some(entry) if !entry.is_dir => match entry.rev {
                Some(rev) => Ok(Some(Some(rev))),
                None => Ok(None),
            },
            _ => Ok(Some(None)),
        }
    }

    async fn fetch_book_sidecar(
        &self,
        target: &SyncTarget<'_>,
        asset_name: &str,
    ) -> Result<Option<Vec<u8>>, String> {
        self.check_account(target)?;
        if let Some(known) = self.known_lookup(asset_name) {
            return match known {
                Some((path, known_rev)) => {
                    let Some((bytes, header_etag)) =
                        webdav_download_path_with_header_etag(&self.session, &path).await?
                    else {
                        return Ok(None);
                    };
                    let digest = digest_bytes(&bytes);
                    let composite = format_composite_rev(header_etag.or(known_rev), &digest);
                    self.record_fetched_sidecar_rev(asset_name, &composite);
                    self.record_known(asset_name, path, Some(composite));
                    Ok(Some(bytes))
                }
                None => Ok(None),
            };
        }
        let Some((path, bytes, header_etag)) =
            webdav_download_named_with_header_etag(&self.session, asset_name).await?
        else {
            return Ok(None);
        };
        let digest = digest_bytes(&bytes);
        let composite = format_composite_rev(header_etag, &digest);
        self.record_fetched_sidecar_rev(asset_name, &composite);
        self.record_known(asset_name, path, Some(composite));
        Ok(Some(bytes))
    }

    async fn fetch_book_sidecar_with_rev(
        &self,
        target: &SyncTarget<'_>,
        asset_name: &str,
    ) -> Result<Option<(Vec<u8>, Option<String>)>, String> {
        self.check_account(target)?;
        if let Some(Some((path, _))) = self.known_lookup(asset_name) {
            if let Some((bytes, rev)) = webdav_download_path_with_rev(&self.session, &path).await? {
                if let Some(ref r) = rev {
                    self.record_fetched_sidecar_rev(asset_name, r);
                }
                self.record_known(asset_name, path, rev.clone());
                return Ok(Some((bytes, rev)));
            }
        }
        let found = webdav_download_named_with_rev(&self.session, asset_name).await?;
        if let Some((_, ref rev)) = found {
            if let Some(ref r) = rev {
                self.record_fetched_sidecar_rev(asset_name, r);
            }
            self.record_known(asset_name, cloud_paths::asset_path(asset_name), rev.clone());
        }
        Ok(found)
    }

    async fn save_book_sidecar(
        &self,
        target: &SyncTarget<'_>,
        asset_name: &str,
        bytes: Vec<u8>,
        version: Option<&str>,
    ) -> Result<String, String> {
        self.check_account(target)?;
        let enriched_version = version.map(|ver| {
            if rev_content_digest(ver).is_some() {
                return ver.to_owned();
            }
            if let Some(cached) = self.fetched_sidecar_rev(asset_name) {
                if let Some(digest) = rev_content_digest(&cached) {
                    if etags_match_base(&cached, ver) || cached.starts_with("sha256:") {
                        return attach_rev_digest(ver.to_owned(), digest);
                    }
                }
            }
            ver.to_owned()
        });
        let effective_version = enriched_version.as_deref();
        let known_existing = self.known_lookup(asset_name).or_else(|| {
            if asset_name == cloud_paths::JOBS_ASSET {
                match effective_version {
                    None => Some(None),
                    Some(ver) if is_strong_etag(ver) => Some(Some((
                        cloud_paths::asset_path(asset_name),
                        Some(ver.to_owned()),
                    ))),
                    Some(_) => None,
                }
            } else {
                None
            }
        });
        let result = webdav_upload_sidecar_with_hint(
            &self.session,
            asset_name,
            bytes,
            effective_version,
            known_existing,
        )
        .await;
        match result {
            Ok(new_rev) => {
                self.record_fetched_sidecar_rev(asset_name, &new_rev);
                self.record_known(
                    asset_name,
                    cloud_paths::asset_path(asset_name),
                    Some(new_rev.clone()),
                );
                Ok(new_rev)
            }
            Err(err) => {
                if err == CONFLICT {
                    self.forget_fetched_sidecar_rev(asset_name);
                }
                Err(err)
            }
        }
    }

    async fn fetch_shard(
        &self,
        target: &SyncTarget<'_>,
        asset_name: &str,
    ) -> Result<Option<Vec<u8>>, String> {
        self.check_account(target)?;
        validate_named_asset_name(asset_name)?;
        if let Some(manifest_known) = self.known_lookup(&asset_manifest_name(asset_name)) {
            if manifest_known.is_none() {
                if let Some(asset_known) = self.known_lookup(asset_name) {
                    return match asset_known {
                        Some((path, _)) => webdav_download_path(&self.session, &path).await,
                        None => Ok(None),
                    };
                }
            }
        }
        load_named_asset(&self.session, asset_name).await
    }

    async fn fetch_shard_file(
        &self,
        target: &SyncTarget<'_>,
        asset_name: &str,
        path: &Path,
    ) -> Result<Option<()>, String> {
        self.check_account(target)?;
        validate_named_asset_name(asset_name)?;
        if crate::lan_peer::try_download_lan_asset_to_file(asset_name, path)
            .await
            .is_some()
        {
            return Ok(Some(()));
        }
        if let Some(manifest_known) = self.known_lookup(&asset_manifest_name(asset_name)) {
            if manifest_known.is_none() {
                if let Some(asset_known) = self.known_lookup(asset_name) {
                    let Some((remote_path, _)) = asset_known else {
                        return Ok(None);
                    };
                    let mut file = std::fs::File::create(path).map_err(|_| FAILED.to_owned())?;
                    let Some(_) =
                        webdav_download_path_to_file(&self.session, &remote_path, &mut file, None)
                            .await?
                    else {
                        drop(file);
                        let _ = std::fs::remove_file(path);
                        return Ok(None);
                    };
                    file.flush().map_err(|_| FAILED.to_owned())?;
                    return Ok(Some(()));
                }
            }
        }
        load_named_asset_file(&self.session, asset_name, path).await
    }

    async fn shard_stored(
        &self,
        target: &SyncTarget<'_>,
        asset_name: &str,
    ) -> Result<Option<bool>, String> {
        self.check_account(target)?;
        validate_named_asset_name(asset_name)?;
        if let Some(asset_known) = self.known_lookup(asset_name) {
            if asset_known.is_some() {
                return Ok(Some(true));
            }
            if let Some(manifest_known) = self.known_lookup(&asset_manifest_name(asset_name)) {
                return Ok(Some(manifest_known.is_some()));
            }
        }
        named_asset_stored(&self.session, asset_name).await
    }

    async fn save_shard(
        &self,
        target: &SyncTarget<'_>,
        asset_name: &str,
        bytes: Vec<u8>,
    ) -> Result<(), String> {
        self.check_account(target)?;
        store_named_asset(&self.session, asset_name, bytes).await?;
        self.record_known(asset_name, cloud_paths::asset_path(asset_name), None);
        Ok(())
    }

    async fn save_shard_file(
        &self,
        target: &SyncTarget<'_>,
        asset_name: &str,
        path: &Path,
    ) -> Result<(), String> {
        self.check_account(target)?;
        store_named_asset_file(&self.session, asset_name, path).await?;
        self.record_known(asset_name, cloud_paths::asset_path(asset_name), None);
        Ok(())
    }

    async fn delete_shard(
        &self,
        target: &SyncTarget<'_>,
        asset_name: &str,
    ) -> Result<(), String> {
        self.check_account(target)?;
        remove_named_asset(&self.session, asset_name).await?;
        self.forget_known(asset_name);
        self.forget_known(&asset_manifest_name(asset_name));
        Ok(())
    }

    async fn save_shard_reader(
        &self,
        target: &SyncTarget<'_>,
        asset_name: &str,
        size: u64,
        read: &(dyn Fn(usize, usize) -> Result<Vec<u8>, String> + Sync),
    ) -> Result<(), String> {
        self.check_account(target)?;
        store_named_asset_reader(&self.session, asset_name, size, read).await?;
        self.record_known(asset_name, cloud_paths::asset_path(asset_name), None);
        Ok(())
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

/// The keyring entry the WebDAV credential is kept in.
fn credential_entry(app: &AppHandle) -> Result<keyring::Entry, String> {
    oauth_common::keyring_entry(app, "cloud-library", WEBDAV_PROVIDER)
        .map_err(|_| STORAGE.to_owned())
}

/// The connected WebDAV credential, if there is one.
fn connected_credential(app: &AppHandle) -> Result<Option<Credential>, String> {
    let entry = credential_entry(app)?;
    oauth_common::load_secret::<Credential>(&entry).map_err(|_| STORAGE.to_owned())
}

/// The state of the cloud sync.
async fn status(app: &AppHandle, db: &DbState) -> Result<CloudLibraryStatus, String> {
    let mut status = CloudLibraryStatus {
        webdav_supported: true,
        ..Default::default()
    };
    let Some(credential) = connected_credential(app)? else {
        return Ok(status);
    };
    status.provider = Some(WEBDAV_PROVIDER.to_owned());
    status.server_url = Some(credential.url.clone());
    status.username = (!credential.username.is_empty()).then(|| credential.username.clone());
    status.bypass_proxy = credential.bypass_proxy;
    status.account = Some(
        credential
            .label
            .clone()
            .unwrap_or_else(|| credential.url.clone()),
    );
    status.account_id = Some(credential.subject.clone());
    status.connected = true;
    let key = library_sync::sidecar_baseline_key(WEBDAV_PROVIDER, &credential.subject);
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
    let Some(credential) = connected_credential(&app)? else {
        return Err(NOT_CONNECTED.to_owned());
    };
    let cache_key = format!(
        "{WEBDAV_PROVIDER}-device-secret-{}",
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
    bypass_proxy: Option<bool>,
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
        provider: WEBDAV_PROVIDER.to_owned(),
        subject,
        label: Some(label),
        url: base_url,
        username: trimmed_user,
        password,
        bypass_proxy: bypass_proxy.unwrap_or_else(default_bypass_proxy),
    };
    let session = Session::from_credential(&credential)?;
    verify_webdav_connection(&session).await?;
    clear_folder_cache_for(&session.base_url);
    let entry = credential_entry(&app)?;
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
    if let Some(credential) = connected_credential(&app)? {
        clear_folder_cache_for(&credential.url);
        let entry = credential_entry(&app)?;
        oauth_common::delete_secret(&entry).map_err(|_| STORAGE.to_owned())?;
        let cache_key = format!(
            "{WEBDAV_PROVIDER}-device-secret-{}",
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
    let http = session.http_client(20)?;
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
    let Some(credential) = connected_credential(&app)? else {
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

    // Try authenticated LAN direct transfer from an online desktop peer first;
    // verify digest before accepting and fall back transparently to WebDAV.
    let mut lan_total: Option<u64> = None;
    if let Some(bytes) = crate::lan_peer::try_download_lan_asset_to_file(&expected_asset, &temp).await {
        let lan_ok = match expected_hash.as_deref() {
            Some(expected) => {
                let temp_clone = temp.clone();
                let expected_owned = expected.to_owned();
                tauri::async_runtime::spawn_blocking(move || {
                    library_sync::file_digest(&temp_clone).ok().as_deref() == Some(expected_owned.as_str())
                })
                .await
                .unwrap_or(false)
            }
            None => bytes > 0,
        };
        if lan_ok {
            lan_total = Some(bytes);
        } else {
            let _ = std::fs::remove_file(&temp);
        }
    }

    let total = if let Some(bytes) = lan_total {
        bytes
    } else {
        let Some(credential) = connected_credential(&app)? else {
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
        total
    };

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
            || manifest.size > MAX_BUFFERED_NAMED_ASSET_BYTES
            || manifest.parts.is_empty()
        {
            return Err(FAILED.to_owned());
        }
        let mut bytes =
            Vec::with_capacity((manifest.size as usize).min(MAX_INITIAL_ASSET_CAPACITY));
        report(0, manifest.size);
        for part in &manifest.parts {
            if !append_named_download(session, part, &mut bytes, manifest.size, report).await? {
                return Err(FAILED.to_owned());
            }
            if bytes.len() as u64 > manifest.size {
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
    let http = session.http_client(180)?;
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
    book_ids: Option<Vec<String>>,
    jobs_only: Option<bool>,
) -> Result<CloudLibraryStatus, String> {
    if manual == Some(true) {
        library_sync::clear_all_failed_shard_backoffs();
    }
    let Some(credential) = connected_credential(&app)? else {
        return Err(NOT_CONNECTED.to_owned());
    };
    let subject = credential.subject.clone();
    let guard = || -> Result<(), String> { Ok(()) };
    let auto_download_media = !(cfg!(target_os = "ios") || cfg!(target_os = "android"));
    let archives = crate::comic_archive::archives_root(&app).unwrap_or_default();
    let jobs_only_flag = jobs_only == Some(true);
    let target_book_ids: Option<BTreeSet<String>> = if jobs_only_flag {
        None
    } else {
        book_ids.and_then(|ids| {
            let filtered: BTreeSet<String> = ids
                .into_iter()
                .map(|id| id.trim().to_owned())
                .filter(|id| !id.is_empty())
                .collect();
            (!filtered.is_empty()).then_some(filtered)
        })
    };
    let changed = {
        let session = Session::from_credential(&credential)?;
        if jobs_only_flag {
            let transport = WebDavTransport::new(session, None);
            library_sync::sync_jobs_only(&transport, &db, &subject, WEBDAV_PROVIDER, &guard).await?
        } else {
            let prefetched = if target_book_ids.is_some() {
                None
            } else {
                let initial_entries = webdav_list_entries(&session).await?;
                let has_legacy_flat = initial_entries.iter().any(|entry| {
                    !entry.is_dir
                        && !entry.relative_path.contains('/')
                        && entry.name.starts_with("plip-")
                        && entry.name != "plip-device-channel-v1.key"
                });
                if has_legacy_flat {
                    if let Err(error) = reorganize_app_folder(&session, &initial_entries).await {
                        eprintln!("[cloud-sync] could not tidy the drive into folders: {error}");
                    }
                    None
                } else {
                    Some(initial_entries)
                }
            };
            let transport = WebDavTransport::new(session, prefetched);
            library_sync::sync_book_sidecars_with_media(
                &transport,
                &db,
                &subject,
                WEBDAV_PROVIDER,
                &guard,
                library_sync::SidecarSyncOptions {
                    archives_dir: Some(archives.as_path()),
                    publish_translations: true,
                    auto_download_media,
                    target_book_ids,
                    jobs_only: false,
                },
            )
            .await?
        }
    };
    let mut status = status(&app, &db).await?;
    status.library_changed = changed;
    Ok(status)
}

mod transfer;
use transfer::*;
pub(crate) use transfer::{find_named_asset_folder, delete_named_asset_path, asset_manifest_name};

mod etag_lock;
use etag_lock::*;
pub(crate) use etag_lock::{etags_match, upload_named_asset_in, download_named_asset_in, list_named_assets};

mod propfind;
use propfind::*;

#[cfg(test)]
mod tests;
