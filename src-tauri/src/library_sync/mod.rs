//! The per-book sync core.
//!
//! One sidecar format and one merge rule run on every platform. The core
//! produces a sidecar from one local book, merges it with the copy the cloud
//! holds, and writes the result back into the local library. Binary assets are
//! referenced from the sidecar and moved through the same transport.
//!
//! The WebDAV transport lives in `crate::cloud_library`.

use crate::db::delete_book;
use flate2::{read::GzDecoder, write::GzEncoder, Compression};
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet, HashMap},
    fs::File,
    future::Future,
    io::{Read, Write},
    path::{Path, PathBuf},
    pin::Pin,
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex, OnceLock,
    },
    task::{Context, Poll},
    time::UNIX_EPOCH,
};

const MAX_ASSET: u64 = 128 * 1024 * 1024;
/// The size of one externalized shard.
///
/// The shards travel as parts on the cloud, so they are not bound by the
/// size a single upload accepts.
const MAX_SHARD: u64 = 2 * 1024 * 1024 * 1024;
/// Books whose serialized chapter bodies reach this size are stored in their
/// own gzipped cloud shard (`plip-book-v1-<hash>.json.gz`) instead of bloating
/// its sidecar on every reading-progress sync.
const INLINE_CHAPTER_THRESHOLD: usize = 32 * 1024;
/// Per-book translations reaching this size are externalized to their own
/// gzipped cloud shard (`plip-trans-v1-<hash>.json.gz`).
const INLINE_TRANSLATION_THRESHOLD: usize = 16 * 1024;
/// Per-book study annotations reaching this size are externalized to their own
/// gzipped cloud shard (`plip-study-v1-<bookHash32>-<hash16>.json.gz`).
const INLINE_STUDY_THRESHOLD: usize = 16 * 1024;
const DESKTOP_COMPUTE_JOBS_KEY: &str = "desktop_compute_jobs_v1";
const MAX_STORED_JOBS: usize = 60;
const MAX_REMOVED_JOBS: usize = 120;
const REMOVED_JOB_TTL_MS: u64 = 60 * 24 * 60 * 60 * 1000;
const FILE_DIGEST_CACHE_KEY: &str = "file_digest_cache_v1";

type Result<T> = std::result::Result<T, &'static str>;
type Entries = BTreeMap<String, Entry>;
type BookScopedEntries = BTreeMap<String, BookScopedEntry>;
type SidecarWithRev = Option<(Vec<u8>, Option<String>)>;
type PendingSidecarSave = (String, String, Option<String>, Vec<u8>, BookSidecar);

/// What a cloud answers when somebody else wrote to it in the meantime.
///
/// The core takes it as a signal to merge again instead of giving up.
pub(crate) const CONFLICT: &str = "cloudConflict";

/// The library a sync run works with.
pub(crate) struct SyncTarget<'a> {
    /// The cloud account the library belongs to.
    pub account: &'a str,
}

/// Incremental folder listing delta from a cloud drive cursor.
pub(crate) struct CloudInventoryDelta {
    /// When true, replaces the cached inventory completely (initial scan or expired cursor reset).
    pub reset: bool,
    pub cursor: Option<String>,
    pub upserted_sidecars: Vec<(String, String)>,
    pub upserted_names: Vec<String>,
    pub deleted_names: Vec<String>,
    /// Revision/ETag of global shared assets (`plip-collections-v1.json`,
    /// `plip-agent-v1.json`, `plip-jobs-v1.json`) observed during the same folder scan.
    pub global_revs: BTreeMap<String, String>,
}

/// What a cloud has to offer to keep the library in it.
///
/// The core hands the transport a path to download into and a path to upload
/// from, and the transport answers with the version of the asset it stored.
/// The core keeps that version, so the next run can tell whether the cloud
/// changed since the last one.
pub(crate) trait Transport {
    /// Full or incremental folder scan starting from a previously persisted cursor.
    async fn list_cloud_inventory_delta(
        &self,
        target: &SyncTarget<'_>,
        cursor: Option<&str>,
    ) -> std::result::Result<CloudInventoryDelta, String>;

    /// Targeted folder scan covering only `global/` and the requested `books/<hash>/`
    /// folders so single-book sync avoids enumerating the entire library tree.
    async fn list_targeted_book_inventory(
        &self,
        target: &SyncTarget<'_>,
        book_hashes: &[String],
    ) -> std::result::Result<CloudInventoryDelta, String> {
        let mut delta = self.list_cloud_inventory_delta(target, None).await?;
        let wanted_sidecars: BTreeSet<String> = book_hashes
            .iter()
            .map(|hash| format!("plip-book-v2-{hash}.json"))
            .collect();
        delta
            .upserted_sidecars
            .retain(|(name, _)| wanted_sidecars.contains(name));
        delta.upserted_names.retain(|name| {
            name == crate::cloud_paths::COLLECTIONS_ASSET
                || name == crate::cloud_paths::AGENT_CONVERSATIONS_ASSET
                || name == crate::cloud_paths::JOBS_ASSET
                || book_hashes.iter().any(|hash| name.contains(hash.as_str()))
        });
        delta.reset = false;
        delta.cursor = None;
        Ok(delta)
    }

    /// Lightweight metadata lookup for one named asset's remote revision/ETag.
    /// Returns `Ok(Some(Some(rev)))` if present with a revision, `Ok(Some(None))`
    /// if confirmed absent (404), or `Ok(None)` if unsupported/unknown.
    async fn fetch_asset_rev(
        &self,
        _target: &SyncTarget<'_>,
        _asset_name: &str,
    ) -> std::result::Result<Option<Option<String>>, String> {
        Ok(None)
    }

    /// Download one per-book sidecar. The byte format is UTF-8 JSON.
    fn fetch_book_sidecar(
        &self,
        _target: &SyncTarget<'_>,
        _asset_name: &str,
    ) -> impl Future<Output = std::result::Result<Option<Vec<u8>>, String>> + Send {
        async { Ok(None) }
    }

    /// Download one per-book sidecar together with its live remote revision/ETag
    /// when available, used by post-commit shard cleanup to verify no concurrent
    /// update occurred after commit.
    fn fetch_book_sidecar_with_rev(
        &self,
        target: &SyncTarget<'_>,
        asset_name: &str,
    ) -> impl Future<Output = std::result::Result<SidecarWithRev, String>> + Send
    where
        Self: Sync,
    {
        async move {
            Ok(self
                .fetch_book_sidecar(target, asset_name)
                .await?
                .map(|bytes| (bytes, None)))
        }
    }

    /// Save one per-book sidecar using the revision/ETag read before merge.
    fn save_book_sidecar(
        &self,
        _target: &SyncTarget<'_>,
        _asset_name: &str,
        _bytes: Vec<u8>,
        _version: Option<&str>,
    ) -> impl Future<Output = std::result::Result<String, String>> + Send {
        async { Err("cloudFailed".to_owned()) }
    }

    /// Download an externalized shard asset (`plip-book-v1-*` / `plip-trans-v1-*`).
    fn fetch_shard(
        &self,
        _target: &SyncTarget<'_>,
        _asset_name: &str,
    ) -> impl Future<Output = std::result::Result<Option<Vec<u8>>, String>> + Send {
        async { Ok(None) }
    }

    /// Download a shard straight into a file.
    ///
    /// Page pictures are far larger than the text. The default still pulls the
    /// bytes and writes them; a transport that can stream overrides this so a
    /// phone never has to hold the whole pack in memory.
    fn fetch_shard_file(
        &self,
        target: &SyncTarget<'_>,
        asset_name: &str,
        path: &Path,
    ) -> impl Future<Output = std::result::Result<Option<()>, String>> + Send
    where
        Self: Sync,
    {
        async move {
            match self.fetch_shard(target, asset_name).await? {
                Some(bytes) => {
                    if let Some(parent) = path.parent() {
                        let _ = std::fs::create_dir_all(parent);
                    }
                    std::fs::write(path, bytes).map_err(|_| "cloudFailed".to_owned())?;
                    Ok(Some(()))
                }
                None => Ok(None),
            }
        }
    }

    /// Whether an externalized shard is stored.
    ///
    /// `Ok(Some(false))` means the file is not there, so a device that still
    /// has the bytes uploads them again. `Ok(None)` means this transport
    /// cannot tell; the caller then leaves a matching shard where it is.
    async fn shard_stored(
        &self,
        _target: &SyncTarget<'_>,
        _asset_name: &str,
    ) -> std::result::Result<Option<bool>, String> {
        Ok(None)
    }

    /// Upload an externalized shard asset (`plip-book-v1-*` / `plip-trans-v1-*`).
    async fn save_shard(
        &self,
        _target: &SyncTarget<'_>,
        _asset_name: &str,
        _bytes: Vec<u8>,
    ) -> std::result::Result<(), String> {
        Ok(())
    }

    /// Upload an externalized shard that lives in a file on this device.
    ///
    /// A comic archive can be far larger than the memory a phone has to
    /// spare, so it travels straight from the file to the cloud without ever
    /// being held whole.
    async fn save_shard_file(
        &self,
        _target: &SyncTarget<'_>,
        _asset_name: &str,
        _path: &Path,
    ) -> std::result::Result<(), String> {
        Ok(())
    }

    /// Delete an orphaned externalized shard asset when a book is tombstoned.
    async fn delete_shard(
        &self,
        _target: &SyncTarget<'_>,
        _asset_name: &str,
    ) -> std::result::Result<(), String> {
        Ok(())
    }

    /// Upload an externalized shard whose bytes are read on demand.
    ///
    /// An original PDF lives in the database and can be far larger than the
    /// memory of the device, so the cloud asks for one chunk at a time
    /// instead of taking the whole file at once.
    async fn save_shard_reader(
        &self,
        _target: &SyncTarget<'_>,
        _asset_name: &str,
        _size: u64,
        _read: &(dyn Fn(usize, usize) -> std::result::Result<Vec<u8>, String> + Sync),
    ) -> std::result::Result<(), String> {
        Ok(())
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
struct BookScopedEntry {
    book: String,
    revision: u64,
    value: Option<String>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
struct Entry {
    book: String,
    revision: u64,
    data: Option<Payload>,
    /// The device-side comic archive the record describes, when it has one.
    ///
    /// Only ever set in `load_local`; the archive itself is content-addressed
    /// by the book ID, so nothing about it rides along in the entry.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    archive: Option<bool>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum Payload {
    Book {
        updated: i64,
        meta: String,
        #[serde(default)]
        chapters: Vec<Chapter>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        chapters_asset: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        chapters_hash: Option<String>,
        /// The cloud asset that holds this book's original PDF.
        ///
        /// The file itself is far too large for the sidecar, so the
        /// record only pins the asset and its content address.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pdf_asset: Option<String>,
        /// The digest of the original PDF, so both devices can tell whether
        /// they already hold the same bytes.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pdf_hash: Option<String>,
        /// The cloud asset that holds this book's page pictures.
        ///
        /// The pictures live beside the database, not in the chapter records.
        /// The record only pins the pack and the digest of those pictures.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pages_asset: Option<String>,
        /// The digest of the pictures, so a device that already has them can
        /// skip the download.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pages_hash: Option<String>,
    },
    Annotation {
        json: String,
    },
    Bookmark {
        json: String,
    },
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
struct TranslationShardRef {
    asset: String,
    hash: String,
    revision: u64,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct BookContentShard {
    version: u8,
    book_id: String,
    content_hash: String,
    chapters: Vec<Chapter>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct BookTranslationsShard {
    version: u8,
    book_id: String,
    translations_hash: String,
    translations: BookScopedEntries,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct BookStudyShard {
    version: u8,
    book_id: String,
    study_hash: String,
    study: BookScopedEntries,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
struct Chapter {
    id: String,
    index: i64,
    json: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BookMeta {
    #[serde(default)]
    is_private: bool,
    #[serde(default)]
    local_comic_archive: bool,
    total_chapters: usize,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ChildMeta {
    #[serde(default)]
    created_at: u64,
    #[serde(default)]
    updated_at: u64,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
struct BookState {
    version: u8,
    entries: Entries,
    #[serde(default)]
    translations: BookScopedEntries,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    translation_shards: BTreeMap<String, TranslationShardRef>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    study: BookScopedEntries,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    study_shards: BTreeMap<String, TranslationShardRef>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    glossary: Option<BookScopedEntry>,
}

/// The cloud record for one book. Every book owns one sidecar, so there is no
/// shared book catalog.
#[derive(Clone, Debug, Deserialize, Serialize)]
struct BookSidecar {
    version: u8,
    book_id: String,
    entries: Entries,
    #[serde(default)]
    translations: BookScopedEntries,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    translation_shards: BTreeMap<String, TranslationShardRef>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    study: BookScopedEntries,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    study_shards: BTreeMap<String, TranslationShardRef>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    glossary: Option<BookScopedEntry>,
    #[serde(default, skip_serializing_if = "Option::is_none", serialize_with = "serialize_tasks", deserialize_with = "deserialize_tasks")]
    tasks: Option<String>,
    /// Plugin-scoped per-book namespaces preserved losslessly when this client does not know them.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    plugins: BTreeMap<String, Value>,
    /// Unknown top-level wire keys preserved across read/write cycles.
    #[serde(flatten)]
    extra: BTreeMap<String, Value>,
}

fn serialize_tasks<S: serde::Serializer>(tasks: &Option<String>, serializer: S) -> std::result::Result<S::Ok, S::Error> {
    let value = tasks.as_deref().map(serde_json::from_str::<Value>).transpose().map_err(serde::ser::Error::custom)?;
    value.serialize(serializer)
}

fn deserialize_tasks<'de, D: serde::Deserializer<'de>>(deserializer: D) -> std::result::Result<Option<String>, D::Error> {
    let value = Option::<Value>::deserialize(deserializer)?;
    match value {
        Some(Value::String(raw)) => Ok(Some(raw)),
        Some(value @ Value::Object(_)) => serde_json::to_string(&value).map(Some).map_err(serde::de::Error::custom),
        None => Ok(None),
        _ => Err(serde::de::Error::custom("invalid book tasks")),
    }
}

impl BookSidecar {
    fn state(&self) -> BookState {
        BookState {
            version: 1,
            entries: self.entries.clone(),
            translations: self.translations.clone(),
            translation_shards: self.translation_shards.clone(),
            study: self.study.clone(),
            study_shards: self.study_shards.clone(),
            glossary: self.glossary.clone(),
        }
    }

    fn from_state(book_id: &str, state: &BookState) -> Self {
        Self {
            version: 1,
            book_id: book_id.to_owned(),
            entries: state.entries.clone(),
            translations: state.translations.clone(),
            translation_shards: state.translation_shards.clone(),
            study: state.study.clone(),
            study_shards: state.study_shards.clone(),
            glossary: state.glossary.clone(),
            tasks: None,
            plugins: BTreeMap::new(),
            extra: BTreeMap::new(),
        }
    }

    fn from_state_preserving(
        book_id: &str,
        state: &BookState,
        previous: Option<&BookSidecar>,
        clear_plugins: bool,
    ) -> Self {
        let mut next = Self::from_state(book_id, state);
        if !clear_plugins {
            if let Some(old) = previous {
                next.plugins = old.plugins.clone();
                next.extra = old.extra.clone();
            }
        }
        next
    }
}

impl Default for BookState {
    fn default() -> Self {
        Self {
            version: 1,
            entries: Entries::new(),
            translations: BookScopedEntries::new(),
            translation_shards: BTreeMap::new(),
            study: BookScopedEntries::new(),
            study_shards: BTreeMap::new(),
            glossary: None,
        }
    }
}

#[derive(Clone, Default, Deserialize, Serialize)]
pub(crate) struct Baseline {
    fingerprints: BTreeMap<String, String>,
    #[serde(default)]
    entry_books: BTreeMap<String, String>,
    #[serde(default)]
    translation_fingerprints: BTreeMap<String, String>,
    #[serde(default)]
    study_fingerprints: BTreeMap<String, String>,
    #[serde(default)]
    glossary_fingerprints: BTreeMap<String, String>,
    private_books: BTreeSet<String>,
    /// Last synchronized cloud revision per book_id, paired with sidecar filename -> book_id.
    #[serde(default)]
    sidecar_revs: BTreeMap<String, String>,
    #[serde(default)]
    sidecar_books: BTreeMap<String, String>,
    #[serde(default)]
    pdf_hashes: BTreeMap<String, String>,
    #[serde(default)]
    pdf_assets: BTreeMap<String, String>,
    /// Lightweight per-book metadata fingerprint + SQLite chapter trigger rev so
    /// unchanged books skip reading chapter JSON bodies from SQLite entirely.
    #[serde(default)]
    meta_fingerprints: BTreeMap<String, String>,
    #[serde(default)]
    chapters_revs: BTreeMap<String, u64>,
    /// Persisted list_folder delta cursor and cached folder inventory so
    /// subsequent syncs only fetch incremental folder changes.
    #[serde(default)]
    cloud_cursor: Option<String>,
    #[serde(default)]
    cloud_sidecars: BTreeMap<String, String>,
    #[serde(default)]
    cloud_inventory: BTreeSet<String>,
    #[serde(default)]
    collections_rev: Option<String>,
    #[serde(default)]
    collections_fp: Option<String>,
    #[serde(default)]
    conversations_rev: Option<String>,
    #[serde(default)]
    conversations_fp: Option<String>,
    #[serde(default)]
    jobs_rev: Option<String>,
    #[serde(default)]
    jobs_fingerprint: Option<String>,
    pub last_sync: Option<u64>,
}

#[derive(Debug, Default, PartialEq, Clone)]
struct Local {
    entries: Entries,
    translations: BookScopedEntries,
    study: BookScopedEntries,
    glossaries: BookScopedEntries,
    private: BTreeSet<String>,
    archive_books: BTreeSet<String>,
    incomplete: BTreeSet<String>,
    /// The books whose original PDF this device holds.
    pdf_books: BTreeSet<String>,
    chapters_revs: BTreeMap<String, u64>,
    chapters_revs_loaded: bool,
    /// Durable local deletion tombstones (`id -> deleted_at_ms`) kept in SQLite
    /// `kv` so deleted items never resurrect even if the sync baseline was reset.
    deleted_books: BTreeMap<String, u64>,
    deleted_annotations: BTreeMap<String, u64>,
    deleted_bookmarks: BTreeMap<String, u64>,
}

fn now() -> u64 {
    crate::oauth_common::now_millis()
}

async fn library_epochs_of(
    db: &crate::db::DbState,
) -> std::result::Result<(u64, BTreeMap<String, u64>), String> {
    let db_arc = std::sync::Arc::clone(&db.0);
    tauri::async_runtime::spawn_blocking(
        move || -> std::result::Result<(u64, BTreeMap<String, u64>), String> {
            let conn = db_arc.lock().map_err(|_| "cloudDatabase".to_owned())?;
            let global = crate::db::library_epoch(&conn).map_err(|error| database_error(error).to_owned())?;
            let per_book = crate::db::book_epochs(&conn).map_err(|error| database_error(error).to_owned())?;
            Ok((global, per_book))
        },
    )
    .await
    .map_err(|_| "cloudFailed".to_owned())?
}

type BoxedFuture<'a, O> = Pin<Box<dyn Future<Output = O> + Send + 'a>>;
type IndexedFuture<'a, O> = (usize, BoxedFuture<'a, O>);
type SidecarFetchResult = std::result::Result<(String, String, Option<Vec<u8>>), String>;
type SidecarSaveResult = (String, String, BookSidecar, std::result::Result<String, String>);

/// Drive a collection of futures with bounded concurrency without requiring `'static`
/// or extra crate dependencies, preserving the input order in the output vector.
async fn run_bounded<'a, O>(limit: usize, futs: Vec<BoxedFuture<'a, O>>) -> Vec<O> {
    struct Bounded<'a, O> {
        limit: usize,
        pending: std::collections::VecDeque<IndexedFuture<'a, O>>,
        in_flight: Vec<IndexedFuture<'a, O>>,
        results: Vec<Option<O>>,
    }

    impl<'a, O> Unpin for Bounded<'a, O> {}

    impl<'a, O> Future for Bounded<'a, O> {
        type Output = Vec<O>;

        fn poll(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Self::Output> {
            let this = &mut *self;
            loop {
                while this.in_flight.len() < this.limit {
                    let Some(next) = this.pending.pop_front() else {
                        break;
                    };
                    this.in_flight.push(next);
                }
                if this.in_flight.is_empty() {
                    let out = this
                        .results
                        .iter_mut()
                        .map(|slot| slot.take().expect("bounded future missing output"))
                        .collect();
                    return Poll::Ready(out);
                }
                let mut progressed = false;
                let mut idx = 0;
                while idx < this.in_flight.len() {
                    match this.in_flight[idx].1.as_mut().poll(cx) {
                        Poll::Ready(output) => {
                            let (pos, _) = this.in_flight.swap_remove(idx);
                            this.results[pos] = Some(output);
                            progressed = true;
                        }
                        Poll::Pending => {
                            idx += 1;
                        }
                    }
                }
                if !progressed {
                    return Poll::Pending;
                }
            }
        }
    }

    let total = futs.len();
    let mut results = Vec::with_capacity(total);
    results.resize_with(total, || None);
    Bounded {
        limit: limit.max(1),
        pending: futs.into_iter().enumerate().collect(),
        in_flight: Vec::with_capacity(limit.max(1)),
        results,
    }
    .await
}

fn inventory_has_asset(inventory: Option<&BTreeSet<String>>, asset_name: &str) -> Option<bool> {
    let names = inventory?;
    let manifest = crate::cloud_library::asset_manifest_name(asset_name);
    Some(names.contains(asset_name) || names.contains(&manifest))
}

/// The shelf changed after this attempt loaded it. Retry from a fresh read
/// instead of writing the stale snapshot back over a deletion.
const SNAPSHOT_STALE: &str = "snapshot-stale";

fn digest(data: impl AsRef<[u8]>) -> String {
    format!("{:x}", Sha256::digest(data))
}

pub(crate) fn sidecar_baseline_key(namespace: &str, cloud_user: &str) -> String {
    format!("{namespace}:book-sidecars:{}", digest(cloud_user))
}

fn database_error(_: rusqlite::Error) -> &'static str {
    "cloudDatabase"
}
fn invalid(_: serde_json::Error) -> &'static str {
    "cloudInvalid"
}

pub(crate) fn read_kv<T: DeserializeOwned>(conn: &Connection, key: &str) -> Result<Option<T>> {
    let value: Option<String> = conn
        .query_row("SELECT value FROM kv WHERE key = ?1", [key], |row| {
            row.get(0)
        })
        .optional()
        .map_err(database_error)?;
    value
        .map(|json| serde_json::from_str(&json).map_err(invalid))
        .transpose()
}

fn write_kv<T: Serialize>(conn: &Connection, key: &str, value: &T) -> Result<()> {
    let value = serde_json::to_string(value).map_err(invalid)?;
    conn.execute(
        "INSERT OR REPLACE INTO kv (key, value) VALUES (?1, ?2)",
        params![key, value],
    )
    .map_err(database_error)?;
    Ok(())
}

fn parse_prefixed_book_id_with_suffix<'a>(key: &'a str, prefix: &str) -> Option<&'a str> {
    let rest = key.strip_prefix(prefix)?;
    let (len_str, after_len) = rest.split_once(':')?;
    let char_len: usize = len_str.parse().ok()?;
    if char_len == 0 {
        return None;
    }
    let mut byte_end = 0usize;
    let mut chars = after_len.chars();
    for _ in 0..char_len {
        let ch = chars.next()?;
        byte_end += ch.len_utf8();
    }
    let book_id = &after_len[..byte_end];
    let suffix = after_len[byte_end..].strip_prefix(':')?;
    if book_id.is_empty() || suffix.is_empty() {
        return None;
    }
    Some(book_id)
}

pub(crate) fn parse_translation_book_id(key: &str) -> Option<&str> {
    parse_prefixed_book_id_with_suffix(key, "book_translation_v1:")
}

pub(crate) fn parse_study_book_id(key: &str) -> Option<&str> {
    parse_prefixed_book_id_with_suffix(key, "book_study_v1:")
}

pub(crate) fn parse_glossary_book_id(key: &str) -> Option<&str> {
    let rest = key.strip_prefix("book_glossary_v1:")?;
    let (len_str, after_len) = rest.split_once(':')?;
    let char_len: usize = len_str.parse().ok()?;
    if char_len == 0 {
        return None;
    }
    let mut byte_end = 0usize;
    let mut chars = after_len.chars();
    for _ in 0..char_len {
        let ch = chars.next()?;
        byte_end += ch.len_utf8();
    }
    if byte_end != after_len.len() {
        return None;
    }
    let book_id = &after_len[..byte_end];
    if book_id.is_empty() {
        return None;
    }
    Some(book_id)
}

fn glossary_kv_key(book_id: &str) -> String {
    format!("book_glossary_v1:{}:{book_id}", book_id.chars().count())
}

fn json_revision_hint(raw: &str) -> u64 {
    let Ok(val) = serde_json::from_str::<Value>(raw) else {
        return 1;
    };
    if let Some(updated) = val.get("updatedAt").and_then(Value::as_u64) {
        return updated.max(1);
    }
    if let Some(arr) = val.as_array() {
        let max_ts = arr
            .iter()
            .filter_map(|item| {
                item.get("updatedAt")
                    .and_then(Value::as_u64)
                    .or_else(|| item.get("createdAt").and_then(Value::as_u64))
            })
            .max()
            .unwrap_or(1);
        return max_ts.max(1);
    }
    if let Some(obj) = val.as_object() {
        let max_ts = obj
            .values()
            .filter_map(|item| {
                item.get("updatedAt")
                    .and_then(Value::as_u64)
                    .or_else(|| item.get("createdAt").and_then(Value::as_u64))
            })
            .max()
            .unwrap_or(1);
        return max_ts.max(1);
    }
    1
}

struct Sha256Writer(Sha256);

impl Write for Sha256Writer {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0.update(buf);
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

fn json_digest<T: Serialize>(value: &T) -> Result<String> {
    let mut writer = Sha256Writer(Sha256::new());
    serde_json::to_writer(&mut writer, value).map_err(invalid)?;
    Ok(format!("{:x}", writer.0.finalize()))
}

fn value_fingerprint(value: &Option<String>) -> Result<String> {
    json_digest(value)
}

fn book_meta_fingerprint(updated: i64, meta: &str) -> Result<String> {
    // Field order matches `serde_json::Map` (alphabetical) for byte-identical hashes.
    #[derive(Serialize)]
    struct MetaView<'a> {
        meta: &'a str,
        updated: i64,
    }
    json_digest(&MetaView { meta, updated })
}

mod merge;
use merge::*;

mod shards;
use shards::*;
pub(crate) use shards::{page_pack_asset_name, clear_all_failed_shard_backoffs};

mod engine;
use engine::*;
pub(crate) use engine::{SidecarSyncOptions, sync_jobs_only, sync_book_sidecars_with_media};

mod shared_assets;
use shared_assets::*;

mod files;
use files::*;
pub(crate) use files::{media_asset_name, file_digest};

#[cfg(test)]
mod tests;
