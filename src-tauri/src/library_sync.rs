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
    sync::{Mutex, OnceLock},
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
const DESKTOP_COMPUTE_JOBS_KEY: &str = "desktop_compute_jobs_v1";

type Result<T> = std::result::Result<T, &'static str>;
type Entries = BTreeMap<String, Entry>;
type BookScopedEntries = BTreeMap<String, BookScopedEntry>;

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
}

/// What a cloud has to offer to keep the library in it.
///
/// The core hands the transport a path to download into and a path to upload
/// from, and the transport answers with the version of the asset it stored.
/// The core keeps that version, so the next run can tell whether the cloud
/// changed since the last one.
pub(crate) trait Transport {
    /// Incremental folder scan starting from a previously persisted cursor.
    /// Defaults to a full `list_cloud_inventory` snapshot for transports without cursors.
    async fn list_cloud_inventory_delta(
        &self,
        target: &SyncTarget<'_>,
        _cursor: Option<&str>,
    ) -> std::result::Result<CloudInventoryDelta, String> {
        let (sidecars, names) = self.list_cloud_inventory(target).await?;
        Ok(CloudInventoryDelta {
            reset: true,
            cursor: None,
            upserted_sidecars: sidecars,
            upserted_names: names.map(|set| set.into_iter().collect()).unwrap_or_default(),
            deleted_names: Vec::new(),
        })
    }

    /// List all non-deleted cloud asset names together with per-book sidecar
    /// `(asset_name, revision)` pairs in a single folder scan when supported.
    async fn list_cloud_inventory(
        &self,
        target: &SyncTarget<'_>,
    ) -> std::result::Result<(Vec<(String, String)>, Option<BTreeSet<String>>), String> {
        Ok((self.list_book_sidecars(target).await?, None))
    }

    /// List the per-book sidecar files stored in the cloud.
    async fn list_book_sidecars(
        &self,
        _target: &SyncTarget<'_>,
    ) -> std::result::Result<Vec<(String, String)>, String> {
        Ok(Vec::new())
    }

    /// Download one per-book sidecar. The byte format is UTF-8 JSON.
    fn fetch_book_sidecar(
        &self,
        _target: &SyncTarget<'_>,
        _asset_name: &str,
    ) -> impl Future<Output = std::result::Result<Option<Vec<u8>>, String>> + Send {
        async { Ok(None) }
    }

    /// Save one per-book sidecar using the Dropbox revision read before merge.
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
        }
    }

    fn from_state(book_id: &str, state: &BookState) -> Self {
        Self {
            version: 1,
            book_id: book_id.to_owned(),
            entries: state.entries.clone(),
            translations: state.translations.clone(),
            translation_shards: state.translation_shards.clone(),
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
    private_books: BTreeSet<String>,
    /// Last synchronized Dropbox revision per book_id, paired with sidecar filename -> book_id.
    #[serde(default)]
    sidecar_revs: BTreeMap<String, String>,
    #[serde(default)]
    sidecar_books: BTreeMap<String, String>,
    #[serde(default)]
    sidecar_tasks: BTreeMap<String, String>,
    #[serde(default)]
    pdf_hashes: BTreeMap<String, String>,
    /// Lightweight per-book metadata fingerprint + SQLite chapter trigger rev so
    /// unchanged books skip reading chapter JSON bodies from SQLite entirely.
    #[serde(default)]
    meta_fingerprints: BTreeMap<String, String>,
    #[serde(default)]
    chapters_revs: BTreeMap<String, u64>,
    /// Persisted Dropbox list_folder delta cursor and cached folder inventory so
    /// subsequent syncs only fetch incremental folder changes via `list_folder/continue`.
    #[serde(default)]
    cloud_cursor: Option<String>,
    #[serde(default)]
    cloud_sidecars: BTreeMap<String, String>,
    #[serde(default)]
    cloud_inventory: BTreeSet<String>,
    pub last_sync: Option<u64>,
}

#[derive(Debug, Default, PartialEq, Clone)]
struct Local {
    entries: Entries,
    translations: BookScopedEntries,
    private: BTreeSet<String>,
    archive_books: BTreeSet<String>,
    incomplete: BTreeSet<String>,
    /// The books whose original PDF this device holds.
    pdf_books: BTreeSet<String>,
    chapters_revs: BTreeMap<String, u64>,
    tasks: Option<String>,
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
type SidecarSaveResult = (String, String, std::result::Result<String, String>);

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

pub(crate) fn write_kv<T: Serialize>(conn: &Connection, key: &str, value: &T) -> Result<()> {
    let value = serde_json::to_string(value).map_err(invalid)?;
    conn.execute(
        "INSERT OR REPLACE INTO kv (key, value) VALUES (?1, ?2)",
        params![key, value],
    )
    .map_err(database_error)?;
    Ok(())
}

pub(crate) fn parse_translation_book_id(key: &str) -> Option<&str> {
    let rest = key.strip_prefix("book_translation_v1:")?;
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
    1
}

fn value_fingerprint(value: &Option<String>) -> Result<String> {
    Ok(digest(serde_json::to_vec(value).map_err(invalid)?))
}

fn book_meta_fingerprint(updated: i64, meta: &str) -> Result<String> {
    let value = serde_json::json!({
        "updated": updated,
        "meta": meta,
    });
    Ok(digest(serde_json::to_vec(&value).map_err(invalid)?))
}

/// Fast local snapshot that skips reading chapter JSON bodies until we know
/// which books actually changed relative to `baseline` + cloud `rev`.
fn load_local_light(conn: &Connection) -> Result<Local> {
    let mut local = Local::default();
    // The original PDFs live in their own table; the records themselves do
    // not say whether a PDF is present, so the table is asked directly.
    let pdf_books: BTreeSet<String> = {
        let mut statement = conn
            .prepare_cached("SELECT book_id FROM original_pdfs")
            .map_err(database_error)?;
        let rows = statement
            .query_map([], |row| row.get::<_, String>(0))
            .map_err(database_error)?;
        rows.flatten().collect()
    };
    local.pdf_books = pdf_books;
    local.chapters_revs = crate::db::chapters_revs(conn).map_err(database_error)?;
    let chapter_counts: HashMap<String, usize> = {
        let mut statement = conn
            .prepare_cached("SELECT book_id, COUNT(*) FROM chapters GROUP BY book_id")
            .map_err(database_error)?;
        let rows = statement
            .query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?.max(0) as usize)))
            .map_err(database_error)?;
        rows.flatten().collect()
    };
    let mut books = conn
        .prepare_cached("SELECT id, updated_at, data FROM books")
        .map_err(database_error)?;
    let rows = books
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, i64>(1)?,
                row.get::<_, String>(2)?,
            ))
        })
        .map_err(database_error)?;
    for row in rows {
        let (id, updated, meta) = row.map_err(database_error)?;
        let parsed: BookMeta = serde_json::from_str(&meta).map_err(invalid)?;
        let archive = parsed
            .local_comic_archive
            .then(|| local.archive_books.insert(id.clone()));
        if parsed.is_private {
            local.private.insert(id);
            continue;
        }
        let chapter_count = chapter_counts.get(&id).copied().unwrap_or(0);
        let original_file = file_is_the_book(&meta, &None);
        if parsed.total_chapters != chapter_count && !original_file {
            local.incomplete.insert(id);
            continue;
        }
        local.entries.insert(
            format!("b:{id}"),
            Entry {
                book: id,
                revision: updated.max(0) as u64,
                data: Some(Payload::Book {
                    updated,
                    meta,
                    chapters: Vec::new(),
                    chapters_asset: None,
                    chapters_hash: None,
                    pdf_asset: None,
                    pdf_hash: None,
                    pages_asset: None,
                    pages_hash: None,
                }),
                archive,
            },
        );
    }
    let mut book_key = String::new();
    for (kind, sql) in [
        ("a", "SELECT id, book_id, data FROM annotations"),
        ("m", "SELECT id, book_id, data FROM bookmarks"),
    ] {
        let mut stmt = conn.prepare_cached(sql).map_err(database_error)?;
        let rows = stmt
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                ))
            })
            .map_err(database_error)?;
        for row in rows {
            let (id, book, json) = row.map_err(database_error)?;
            book_key.clear();
            book_key.push_str("b:");
            book_key.push_str(&book);
            if !local.entries.contains_key(&book_key) {
                continue;
            }
            let meta: ChildMeta = serde_json::from_str(&json).map_err(invalid)?;
            let data = if kind == "a" {
                Payload::Annotation { json }
            } else {
                Payload::Bookmark { json }
            };
            local.entries.insert(
                format!("{kind}:{id}"),
                Entry {
                    book,
                    revision: meta.updated_at.max(meta.created_at),
                    archive: None,
                    data: Some(data),
                },
            );
        }
    }
    // Load per-book translations & translation preferences from kv.
    {
        let mut stmt = conn
            .prepare_cached(
                "SELECT key, value FROM kv WHERE key >= 'book_translation_v1:' AND key < 'book_translation_v1;'",
            )
            .map_err(database_error)?;
        let rows = stmt
            .query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(database_error)?;
        for row in rows {
            let (key, value) = row.map_err(database_error)?;
            let Some(book) = parse_translation_book_id(&key).map(str::to_owned) else {
                continue;
            };
            book_key.clear();
            book_key.push_str("b:");
            book_key.push_str(&book);
            if !local.entries.contains_key(&book_key) {
                continue;
            }
            let revision = json_revision_hint(&value);
            local.translations.insert(
                key,
                BookScopedEntry {
                    book,
                    revision,
                    value: Some(value),
                },
            );
        }
    }
    local.tasks = conn
        .query_row(
            "SELECT value FROM kv WHERE key = ?1",
            [DESKTOP_COMPUTE_JOBS_KEY],
            |row| row.get(0),
        )
        .optional()
        .map_err(database_error)?;
    Ok(local)
}

fn hydrate_local_chapters_for(
    conn: &Connection,
    local: &mut Local,
    book_ids: &BTreeSet<String>,
) -> Result<()> {
    let mut chapters_stmt = conn
        .prepare_cached(
            "SELECT id, chapter_index, data FROM chapters WHERE book_id = ?1 ORDER BY chapter_index, id",
        )
        .map_err(database_error)?;
    for book_id in book_ids {
        let key = format!("b:{book_id}");
        let Some(Entry {
            data: Some(Payload::Book { chapters, .. }),
            ..
        }) = local.entries.get_mut(&key)
        else {
            continue;
        };
        let rows = chapters_stmt
            .query_map([book_id], |row| {
                Ok(Chapter {
                    id: row.get(0)?,
                    index: row.get(1)?,
                    json: row.get(2)?,
                })
            })
            .map_err(database_error)?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(database_error)?;
        *chapters = rows;
    }
    Ok(())
}

fn fingerprint(entry: &Entry) -> Result<String> {
    let value = match &entry.data {
        Some(Payload::Book { updated, meta, chapters, .. }) => serde_json::json!({
            "kind": "book",
            "updated": updated,
            "meta": meta,
            "chapters": chapters,
        }),
        Some(Payload::Annotation { json }) => serde_json::json!({ "kind": "annotation", "json": json }),
        Some(Payload::Bookmark { json }) => serde_json::json!({ "kind": "bookmark", "json": json }),
        None => Value::Null,
    };
    Ok(digest(serde_json::to_vec(&value).map_err(invalid)?))
}

#[allow(clippy::too_many_arguments)]
fn merge_book_scoped(
    remote: &BookScopedEntries,
    local_map: &BookScopedEntries,
    // False when the device withholds this category from the cloud: with an
    // empty local map its baseline entries must not read as deletions,
    // otherwise the device would tombstone what other devices produced.
    local_owns: bool,
    base_fingerprints: &BTreeMap<String, String>,
    base_private: &BTreeSet<String>,
    local: &Local,
    live: &BTreeSet<String>,
    revision: u64,
) -> Result<BookScopedEntries> {
    let mut merged = remote.clone();
    for (key, entry) in local_map {
        let mut candidate = entry.clone();
        if base_private.contains(&entry.book) {
            candidate.revision = revision;
        } else if let Some(previous) = base_fingerprints.get(key) {
            if merged.get(key).is_some_and(|other| other.value.is_none()) {
                continue;
            }
            if merged.contains_key(key) && previous == &value_fingerprint(&entry.value)? {
                continue;
            }
            candidate.revision = revision;
        }
        let take_local = match merged.get(key) {
            Some(other) if candidate.revision == other.revision => {
                other.value.is_some()
                    && value_fingerprint(&candidate.value)? > value_fingerprint(&other.value)?
            }
            Some(other) => candidate.revision > other.revision,
            None => true,
        };
        if take_local {
            merged.insert(key.clone(), candidate);
        }
    }
    for (key, entry) in &mut merged {
        if entry.value.is_none()
            || local.incomplete.contains(&entry.book)
            || local.archive_books.contains(&entry.book)
        {
            continue;
        }
        let removed = local_owns && base_fingerprints.contains_key(key) && !local_map.contains_key(key);
        if removed || local.private.contains(&entry.book) {
            entry.value = None;
            entry.revision = revision;
        }
    }
    for entry in merged.values_mut() {
        if entry.value.is_some() && !live.contains(&entry.book) {
            entry.value = None;
            entry.revision = revision;
        }
    }
    Ok(merged)
}

/// Merge two `desktop_compute_jobs_v1` JSON payloads per job ID (keeping the
/// newer `updatedAt` for each job) so a phone enqueue and a desktop completion
/// never overwrite each other during concurrent syncs.
fn merge_desktop_compute_jobs_json(remote_raw: &str, local_raw: &str) -> Option<String> {
    let remote_val: Value = serde_json::from_str(remote_raw).ok()?;
    let local_val: Value = serde_json::from_str(local_raw).ok()?;
    let mut by_id: BTreeMap<String, (u64, Value)> = BTreeMap::new();
    let mut max_updated = remote_val
        .get("updatedAt")
        .and_then(Value::as_u64)
        .unwrap_or(0)
        .max(
            local_val
                .get("updatedAt")
                .and_then(Value::as_u64)
                .unwrap_or(0),
        );
    for source in [&remote_val, &local_val] {
        let Some(jobs) = source.get("jobs").and_then(Value::as_array) else {
            continue;
        };
        for job in jobs {
            let Some(id) = job.get("id").and_then(Value::as_str) else {
                continue;
            };
            let ts = job
                .get("updatedAt")
                .and_then(Value::as_u64)
                .or_else(|| job.get("createdAt").and_then(Value::as_u64))
                .unwrap_or(0);
            max_updated = max_updated.max(ts);
            fn status_of(job: &Value) -> &str {
                job.get("status").and_then(Value::as_str).unwrap_or("")
            }
            let prev = by_id.get(id).map(|(prev_ts, prev_val)| (*prev_ts, status_of(prev_val).to_owned()));
            let incoming = status_of(job);
            let replace = match &prev {
                Some((prev_ts, prev_state)) => {
                    // An in-flight "still running" write must not undo a pause.
                    // A newer pending write is a resume and wins on its timestamp.
                    if prev_state == "paused" && incoming == "running" {
                        false
                    } else if prev_state == "running" && incoming == "paused" {
                        true
                    } else {
                        ts > *prev_ts || (prev_state == "cancelled" && incoming != "cancelled")
                    }
                }
                None => true,
            };
            if replace {
                let mut job = job.clone();
                // Sticky cancel: an older running/progress write never resurrects
                // a job another device already cancelled.
                if let Some((_, prev_state)) = &prev {
                    if prev_state == "cancelled" && status_of(&job) != "cancelled" {
                        job["status"] = serde_json::json!("cancelled");
                    }
                }
                by_id.insert(id.to_owned(), (ts, job));
            }
        }
    }
    // A cleared finished job stays cleared. The phone records the id in
    // `removedJobs`; without that tombstone the desktop's copy is merged back
    // and the row reappears after the audiobook pack itself is gone.
    let mut removed: BTreeMap<String, u64> = BTreeMap::new();
    for source in [&remote_val, &local_val] {
        let Some(map) = source.get("removedJobs").and_then(Value::as_object) else {
            continue;
        };
        for (id, at) in map {
            let Some(ts) = at.as_u64() else { continue };
            removed
                .entry(id.clone())
                .and_modify(|prev| *prev = (*prev).max(ts))
                .or_insert(ts);
        }
    }
    let mut drop_jobs = Vec::new();
    let mut drop_removed = Vec::new();
    for (id, removed_at) in &removed {
        let Some((ts, job)) = by_id.get(id) else {
            continue;
        };
        let status = job.get("status").and_then(Value::as_str).unwrap_or("");
        // Only a genuinely newer request brings the same id back.
        if status == "pending" && *ts > *removed_at {
            drop_removed.push(id.clone());
        } else {
            drop_jobs.push(id.clone());
        }
    }
    for id in drop_jobs {
        by_id.remove(&id);
    }
    for id in drop_removed {
        removed.remove(&id);
    }
    let mut jobs: Vec<(u64, Value)> = by_id.into_values().collect();
    jobs.sort_by(|a, b| b.0.cmp(&a.0));
    jobs.truncate(50);
    let mut merged = serde_json::json!({
        "updatedAt": max_updated,
        "jobs": jobs.into_iter().map(|(_, v)| v).collect::<Vec<_>>(),
    });
    if !removed.is_empty() {
        let mut kept: Vec<(String, u64)> = removed.into_iter().collect();
        kept.sort_by(|a, b| b.1.cmp(&a.1));
        kept.truncate(120);
        let mut map = serde_json::Map::new();
        for (id, ts) in kept {
            map.insert(id, Value::from(ts));
        }
        merged["removedJobs"] = Value::Object(map);
    }
    serde_json::to_string(&merged).ok()
}

/// Book ids named by the queue, including removals. The queue is not a book,
/// and the device that cleared a task often does not have the book itself.
fn task_book_ids(raw: Option<&str>) -> BTreeSet<String> {
    let mut ids = BTreeSet::new();
    let Some(raw) = raw else {
        return ids;
    };
    let Ok(value) = serde_json::from_str::<Value>(raw) else {
        return ids;
    };
    if let Some(jobs) = value.get("jobs").and_then(Value::as_array) {
        for job in jobs {
            if let Some(book_id) = job.get("bookId").and_then(Value::as_str).filter(|id| !id.is_empty()) {
                ids.insert(book_id.to_owned());
            }
        }
    }
    if let Some(removed) = value.get("removedJobs").and_then(Value::as_object) {
        for id in removed.keys() {
            if let Some(book_id) = book_id_from_desktop_job_id(id) {
                ids.insert(book_id);
            }
        }
    }
    ids
}

fn book_id_from_desktop_job_id(id: &str) -> Option<String> {
    if let Some(rest) = id
        .strip_prefix("youtube_transcript:")
        .or_else(|| id.strip_prefix("youtube_download:"))
    {
        return (!rest.is_empty()).then(|| rest.to_owned());
    }
    let rest = id
        .strip_prefix("book_translation:")
        .or_else(|| id.strip_prefix("book_audiobook:"))?;
    let (book, _) = rest.rsplit_once(':')?;
    (!book.is_empty()).then(|| book.to_owned())
}

fn tasks_need_sync(raw: &str) -> bool {
    let Ok(value) = serde_json::from_str::<Value>(raw) else {
        return false;
    };
    let jobs = value
        .get("jobs")
        .and_then(Value::as_array)
        .is_some_and(|jobs| !jobs.is_empty());
    let removed = value
        .get("removedJobs")
        .and_then(Value::as_object)
        .is_some_and(|jobs| !jobs.is_empty());
    jobs || removed
}

fn tasks_for_book(raw: Option<&str>, book_id: &str) -> Option<String> {
    let raw = raw?;
    let mut value: Value = serde_json::from_str(raw).ok()?;
    let jobs = value.get("jobs")?.as_array()?.iter()
        .filter(|job| job.get("bookId").and_then(Value::as_str) == Some(book_id))
        .cloned()
        .collect::<Vec<_>>();
    let ids: BTreeSet<String> = jobs.iter()
        .filter_map(|job| job.get("id").and_then(Value::as_str).map(str::to_owned))
        .collect();
    let removed = value.get("removedJobs").and_then(Value::as_object).map(|map| {
        map.iter().filter(|(id, _)| ids.contains(*id) || book_id_from_desktop_job_id(id).as_deref() == Some(book_id)).map(|(id, at)| (id.clone(), at.clone())).collect::<serde_json::Map<_, _>>()
    });
    let updated = jobs.iter().filter_map(|job| job.get("updatedAt").and_then(Value::as_u64)).max().unwrap_or(0)
        .max(removed.as_ref().into_iter().flat_map(|entries| entries.values()).filter_map(Value::as_u64).max().unwrap_or(0));
    value["updatedAt"] = Value::from(updated);
    value["jobs"] = Value::Array(jobs);
    if let Some(removed) = removed {
        if removed.is_empty() { value.as_object_mut()?.remove("removedJobs"); }
        else { value["removedJobs"] = Value::Object(removed); }
    }
    serde_json::to_string(&value).ok()
}

fn clear_book_tasks(raw: Option<&str>, book_id: &str) -> Option<String> {
    let scoped = tasks_for_book(raw, book_id)?;
    let mut value: Value = serde_json::from_str(&scoped).ok()?;
    if value.get("jobs").and_then(Value::as_array).is_some_and(Vec::is_empty) {
        return Some(scoped);
    }
    let now = now();
    let mut removed = value.get("removedJobs").and_then(Value::as_object).cloned().unwrap_or_default();
    for job in value.get("jobs").and_then(Value::as_array).into_iter().flatten() {
        if let (Some(id), Some(updated)) = (
            job.get("id").and_then(Value::as_str),
            job.get("updatedAt").and_then(Value::as_u64),
        ) {
            removed.insert(id.to_owned(), Value::from(now.max(updated)));
        }
    }
    value["jobs"] = Value::Array(Vec::new());
    value["updatedAt"] = Value::from(now);
    value["removedJobs"] = Value::Object(removed);
    serde_json::to_string(&value).ok()
}

fn merge(remote: &BookState, local: &Local, base: &Baseline, publish_translations: bool) -> Result<BookState> {
    let newest = remote
        .entries
        .values()
        .map(|entry| entry.revision)
        .chain(remote.translations.values().map(|e| e.revision))
        .max()
        .unwrap_or(0);
    let mut entries = remote.entries.clone();
    let revision = now().max(newest.saturating_add(1));
    for (key, entry) in &local.entries {
        let mut candidate = entry.clone();
        if base.private_books.contains(&entry.book) {
            candidate.revision = revision;
        } else if let Some(previous) = base.fingerprints.get(key) {
            if entries.get(key).is_some_and(|other| other.data.is_none()) {
                continue;
            }
            if entries.contains_key(key) && previous == &fingerprint(entry)? {
                continue;
            }
            candidate.revision = revision;
        }
        // First sync uses existing reading/edit timestamps. Later syncs detect
        // changes against the last local copy synchronized with this account.
        let take_local = match entries.get(key) {
            Some(other) if candidate.revision == other.revision => {
                other.data.is_some() && fingerprint(&candidate)? > fingerprint(other)?
            }
            Some(other) => candidate.revision > other.revision,
            None => true,
        };
        if take_local {
            if let Some(remote) = entries.get(key).cloned() {
                fill_empty_chapters(&mut candidate, &remote);
            }
            // The original PDF's pin belongs to the file, not to the record's
            // edit time. A device whose record happens to be newer must not
            // drop the pin another device wrote, or the file never reaches
            // it.
            if let (Some(Payload::Book { pdf_asset, pdf_hash, .. }), Some(Payload::Book { pdf_asset: remote_asset, pdf_hash: remote_hash, .. })) = (candidate.data.as_mut(), entries.get(key).and_then(|entry| entry.data.as_ref())) {
                if pdf_asset.is_none() && remote_asset.is_some() {
                    *pdf_asset = remote_asset.clone();
                    *pdf_hash = remote_hash.clone();
                }
            }
            if let (Some(Payload::Book { pages_asset, pages_hash, .. }), Some(Payload::Book { pages_asset: remote_asset, pages_hash: remote_hash, .. })) = (candidate.data.as_mut(), entries.get(key).and_then(|entry| entry.data.as_ref())) {
                if pages_asset.is_none() && remote_asset.is_some() {
                    *pages_asset = remote_asset.clone();
                    *pages_hash = remote_hash.clone();
                }
            }
            if let (Some(Payload::Book { meta, .. }), Some(Payload::Book { meta: remote_meta, .. })) = (
                candidate.data.as_mut(), entries.get(key).and_then(|entry| entry.data.as_ref())
            ) {
                if !meta_has_original(meta) {
                    if let Ok(value) = serde_json::from_str::<Value>(remote_meta) {
                        if let (Some(asset), Some(hash)) = (value.get("originalAsset").and_then(Value::as_str), value.get("originalHash").and_then(Value::as_str)) {
                            if let Some(pinned) = pin_original_file(meta, asset, hash) {
                                *meta = pinned;
                            }
                        }
                    }
                }
                if !meta_has_media(meta) {
                    if let Ok(value) = serde_json::from_str::<Value>(remote_meta) {
                        if let (Some(asset), Some(hash)) = (value.get("mediaAsset").and_then(Value::as_str), value.get("mediaHash").and_then(Value::as_str)) {
                            if let Some(pinned) = pin_media_file(meta, asset, hash) {
                                *meta = pinned;
                            }
                        }
                    }
                }
                if let Some(merged) = union_collection_ids(meta, remote_meta) {
                    *meta = merged;
                }
            }
            entries.insert(key.clone(), candidate);
        } else if let Some(kept) = entries.get_mut(key) {
            if let (
                Some(Payload::Book { meta, .. }),
                Some(Payload::Book { meta: local_meta, .. }),
            ) = (kept.data.as_mut(), entry.data.as_ref())
            {
                if let Some(merged) = union_collection_ids(meta, local_meta) {
                    *meta = merged;
                    kept.revision = revision;
                }
            }
        }
    }
    // A newer progress record must not wipe chapter text the other device still
    // has. The original file is the book; empty chapters only mean this device
    // has not parsed it.
    for (key, entry) in &mut entries {
        if let Some(local_entry) = local.entries.get(key) {
            fill_empty_chapters(entry, local_entry);
        }
    }
    for (key, entry) in &mut entries {
        if entry.data.is_none()
            || local.incomplete.contains(&entry.book)
            || local.archive_books.contains(&entry.book)
        {
            continue;
        }
        let removed = base.fingerprints.contains_key(key) && !local.entries.contains_key(key);
        if removed || local.private.contains(&entry.book) {
            entry.data = None;
            entry.revision = revision;
        }
    }
    let live: BTreeSet<_> = entries
        .values()
        .filter_map(|entry| match entry.data {
            Some(Payload::Book { .. }) => Some(entry.book.clone()),
            _ => None,
        })
        .collect();
    for entry in entries.values_mut() {
        if entry.data.is_some() && !live.contains(&entry.book) {
            entry.data = None;
            entry.revision = revision;
        }
    }
    // A device that withholds its translations from the cloud hands the
    // merge an empty local map: nothing of its own goes up, and its local
    // translations can never tombstone what the desktop produced.
    let no_local_translations = BookScopedEntries::new();
    let local_translations = if publish_translations {
        &local.translations
    } else {
        &no_local_translations
    };
    let translations = merge_book_scoped(
        &remote.translations,
        local_translations,
        publish_translations,
        &base.translation_fingerprints,
        &base.private_books,
        local,
        &live,
        revision,
    )?;
    Ok(BookState {
        version: 1,
        entries,
        translations,
        translation_shards: remote.translation_shards.clone(),
    })
}

fn book_shard_asset_name(book_id: &str) -> String {
    let hash = digest(book_id.as_bytes());
    format!("plip-book-v1-{}.json.gz", &hash[..32])
}

fn book_sidecar_asset_name(book_id: &str) -> String {
    let hash = digest(book_id.as_bytes());
    format!("plip-book-v2-{}.json", &hash[..32])
}

fn translation_shard_asset_name(book_id: &str) -> String {
    let hash = digest(book_id.as_bytes());
    format!("plip-trans-v1-{}.json.gz", &hash[..32])
}

/// The name of the cloud asset that holds one book's original PDF.
///
/// The PDF is content-addressed by the digest of its bytes, so the name pins
/// exactly which file the record refers to.
fn pdf_shard_asset_name(book_id: &str) -> String {
    let hash = digest(book_id.as_bytes());
    format!("plip-pdf-v1-{}.pdf", &hash[..32])
}

/// The name of the cloud asset that holds one book's page pictures.
pub(crate) fn page_pack_asset_name(book_id: &str) -> String {
    let hash = digest(book_id.as_bytes());
    format!("plip-pages-v1-{}.zip", &hash[..32])
}

fn chapters_hash(chapters: &[Chapter]) -> Result<String> {
    Ok(digest(serde_json::to_vec(chapters).map_err(invalid)?))
}

fn chapters_serialized_len(chapters: &[Chapter]) -> usize {
    chapters.iter().map(|c| c.id.len() + c.json.len() + 24).sum()
}

fn translations_group_hash(entries: &BookScopedEntries) -> Result<String> {
    let pairs: Vec<(&str, Option<&str>)> = entries
        .iter()
        .map(|(k, e)| (k.as_str(), e.value.as_deref()))
        .collect();
    Ok(digest(serde_json::to_vec(&pairs).map_err(invalid)?))
}

fn translations_group_len(entries: &BookScopedEntries) -> usize {
    entries
        .iter()
        .map(|(k, e)| k.len() + e.value.as_ref().map_or(0, String::len) + 32)
        .sum()
}

fn encode_gzip_json<T: Serialize>(value: &T) -> Result<Vec<u8>> {
    let json = serde_json::to_vec(value).map_err(invalid)?;
    if json.len() as u64 > MAX_SHARD {
        return Err("cloudTooLarge");
    }
    let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
    encoder.write_all(&json).map_err(|_| "cloudFailed")?;
    let out = encoder.finish().map_err(|_| "cloudFailed")?;
    if out.len() as u64 > MAX_SHARD {
        return Err("cloudTooLarge");
    }
    Ok(out)
}

fn encode_book_sidecar_json(sidecar: &BookSidecar) -> Result<Vec<u8>> {
    let bytes = serde_json::to_vec(sidecar).map_err(invalid)?;
    if bytes.len() as u64 > MAX_ASSET {
        return Err("cloudTooLarge");
    }
    Ok(bytes)
}

fn decode_book_sidecar_json(bytes: &[u8]) -> Result<BookSidecar> {
    if bytes.len() as u64 > MAX_ASSET {
        return Err("cloudTooLarge");
    }
    serde_json::from_slice(bytes).map_err(invalid)
}

fn decode_gzip_json<T: DeserializeOwned>(bytes: &[u8]) -> Result<T> {
    if bytes.len() as u64 > MAX_SHARD {
        return Err("cloudTooLarge");
    }
    let decoder = GzDecoder::new(bytes);
    let mut raw = Vec::new();
    decoder
        .take(MAX_SHARD + 1)
        .read_to_end(&mut raw)
        .map_err(|_| "cloudInvalid")?;
    if raw.len() as u64 > MAX_SHARD {
        return Err("cloudTooLarge");
    }
    serde_json::from_slice(&raw).map_err(invalid)
}

/// Hydrate any externalized book chapter shards and translation shards on
/// `remote` before running the standard 3-way merge. When local SQLite already
/// holds the exact matching content hash, hydration runs purely in memory with
/// zero cloud downloads.
async fn hydrate_remote_shards<T: Transport>(
    transport: &T,
    target: &SyncTarget<'_>,
    remote: &mut BookState,
    local: &Local,
) -> std::result::Result<
    (
        BTreeMap<String, String>,
        BTreeMap<String, String>,
        BTreeMap<String, String>,
    ),
    String,
> {
    let mut remote_book_hashes = BTreeMap::new();
    let mut remote_trans_hashes = BTreeMap::new();
    let mut remote_pdf_hashes = BTreeMap::new();

    for (key, entry) in remote.entries.iter_mut() {
        // The original PDF's pin travels with the record; the file itself is
        // fetched by the placement step, not while the sidecar is read.
        if let Some(Payload::Book {
            pdf_hash: Some(hash),
            ..
        }) = entry.data.as_ref()
        {
            remote_pdf_hashes.insert(entry.book.clone(), hash.clone());
        }
        let Some(Payload::Book {
            chapters,
            chapters_asset,
            chapters_hash: remote_hash,
            ..
        }) = entry.data.as_mut()
        else {
            continue;
        };
        let asset_opt = chapters_asset.take();
        let hash_opt = remote_hash.take();
        let (Some(asset), Some(expected_hash)) = (asset_opt, hash_opt) else {
            continue;
        };
        remote_book_hashes.insert(entry.book.clone(), expected_hash.clone());
        // A comic archive's shard rides on these same two fields; the pages
        // stay inline, but the pin must survive hydration so the placement
        // step can still see what the cloud calls for.
        *chapters_asset = Some(asset.clone());
        *remote_hash = Some(expected_hash.clone());
        if asset.starts_with("plip-comic-v1-") || !chapters.is_empty() {
            continue;
        }
        // Fast path: reuse already-local chapter bodies when content hash matches.
        if let Some(Entry {
            data: Some(Payload::Book {
                chapters: local_chapters,
                ..
            }),
            ..
        }) = local.entries.get(key)
        {
            if chapters_hash(local_chapters).ok().as_deref() == Some(expected_hash.as_str()) {
                *chapters = local_chapters.clone();
                continue;
            }
        }
        let Some(shard_bytes) = transport.fetch_shard(target, &asset).await? else {
            // The chapter file is gone. One missing file must not cancel the
            // library. Copy the text this device already has, so an unchanged
            // baseline cannot write an empty book over it. A device with no
            // text leaves the record empty and the pin in place.
            if let Some(Entry {
                data: Some(Payload::Book {
                    chapters: local_chapters,
                    ..
                }),
                ..
            }) = local.entries.get(key)
            {
                if !local_chapters.is_empty() {
                    *chapters = local_chapters.clone();
                }
            }
            continue;
        };
        let shard: BookContentShard = decode_gzip_json(&shard_bytes)?;
        if shard.version != 1 || shard.book_id != entry.book {
            return Err("cloudInvalid".to_owned());
        }
        *chapters = shard.chapters;
    }

    let shards = std::mem::take(&mut remote.translation_shards);
    let mut unavailable_shards = BTreeMap::new();
    for (book_id, shard_ref) in shards {
        remote_trans_hashes.insert(book_id.clone(), shard_ref.hash.clone());
        let local_group: BookScopedEntries = local
            .translations
            .iter()
            .filter(|(_, e)| e.book == book_id)
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        if !local_group.is_empty()
            && translations_group_hash(&local_group).ok().as_deref() == Some(shard_ref.hash.as_str())
        {
            for (k, v) in local_group {
                remote.translations.entry(k).or_insert(v);
            }
            continue;
        }
        let Some(shard_bytes) = transport.fetch_shard(target, &shard_ref.asset).await? else {
            // A missing shard can be transient. Keep its pin so a later sync
            // retries it instead of rewriting the sidecar without this book's
            // translations.
            unavailable_shards.insert(book_id, shard_ref);
            continue;
        };
        let shard: BookTranslationsShard = decode_gzip_json(&shard_bytes)?;
        if shard.version != 1 || shard.book_id != book_id {
            return Err("cloudInvalid".to_owned());
        }
        for (k, v) in shard.translations {
            remote.translations.entry(k).or_insert(v);
        }
    }

    remote.translation_shards = unavailable_shards;

    Ok((remote_book_hashes, remote_trans_hashes, remote_pdf_hashes))
}

/// Externalize heavy chapter bodies and whole-book translations out of the
/// sidecar so everyday syncs transfer only lightweight metadata, notes,
/// reading progress, and job state. Only uploads shards whose content hash
/// Remember `(namespace, account, asset_name) -> content_hash` for shards
/// already uploaded in this process so a mid-sync retry (`SNAPSHOT_STALE` or
/// `dirty_books` deferral while reading/watching) never re-uploads a multi-MB
/// PDF, original book, media file, or chapter shard that is already on the server.
fn uploaded_shard_cache() -> &'static Mutex<HashMap<(String, String, String), String>> {
    static CACHE: OnceLock<Mutex<HashMap<(String, String, String), String>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn shard_already_uploaded(
    namespace: &str,
    account: &str,
    asset: &str,
    hash: &str,
    uploaded_this_run: &HashMap<String, String>,
    inventory: Option<&BTreeSet<String>>,
) -> bool {
    if uploaded_this_run.get(asset).map(String::as_str) == Some(hash) {
        return true;
    }
    if inventory_has_asset(inventory, asset) == Some(true) {
        if let Ok(guard) = uploaded_shard_cache().lock() {
            let key = (namespace.to_owned(), account.to_owned(), asset.to_owned());
            if guard.get(&key).map(String::as_str) == Some(hash) {
                return true;
            }
        }
    }
    false
}

fn record_uploaded_shard(
    namespace: &str,
    account: &str,
    asset: &str,
    hash: &str,
    uploaded_this_run: &mut HashMap<String, String>,
) {
    uploaded_this_run.insert(asset.to_owned(), hash.to_owned());
    if let Ok(mut guard) = uploaded_shard_cache().lock() {
        if guard.len() >= 4096 {
            guard.clear();
        }
        guard.insert(
            (namespace.to_owned(), account.to_owned(), asset.to_owned()),
            hash.to_owned(),
        );
    }
}

/// Exponential backoff for shards whose upload failed (e.g. a 300 MB video or
/// PDF timing out on a slow link). Without this, swallowing a failed shard
/// upload leaves the book unpinned and causes every subsequent automatic sync
/// to re-upload hundreds of MB in an endless loop.
fn failed_shard_backoff() -> &'static Mutex<HashMap<(String, String, String, String), (u32, u64)>> {
    static BACKOFF: OnceLock<Mutex<HashMap<(String, String, String, String), (u32, u64)>>> =
        OnceLock::new();
    BACKOFF.get_or_init(|| Mutex::new(HashMap::new()))
}

const SHARD_FAILURE_BACKOFF_MS: [u64; 4] = [
    2 * 60 * 1_000,   // 2 min
    10 * 60 * 1_000,  // 10 min
    30 * 60 * 1_000,  // 30 min
    120 * 60 * 1_000, // 2 hours
];

fn shard_upload_backed_off(namespace: &str, account: &str, asset: &str, hash: &str) -> bool {
    let Ok(guard) = failed_shard_backoff().lock() else {
        return false;
    };
    let key = (
        namespace.to_owned(),
        account.to_owned(),
        asset.to_owned(),
        hash.to_owned(),
    );
    guard
        .get(&key)
        .is_some_and(|(_, next_retry_at)| now() < *next_retry_at)
}

fn record_failed_shard_upload(namespace: &str, account: &str, asset: &str, hash: &str) {
    if let Ok(mut guard) = failed_shard_backoff().lock() {
        if guard.len() >= 1024 {
            guard.clear();
        }
        let key = (
            namespace.to_owned(),
            account.to_owned(),
            asset.to_owned(),
            hash.to_owned(),
        );
        let failures = guard.get(&key).map(|(n, _)| n.saturating_add(1)).unwrap_or(1);
        let delay = SHARD_FAILURE_BACKOFF_MS
            [(failures as usize).saturating_sub(1).min(SHARD_FAILURE_BACKOFF_MS.len() - 1)];
        guard.insert(key, (failures, now().saturating_add(delay)));
    }
}

fn clear_failed_shard_upload(namespace: &str, account: &str, asset: &str, hash: &str) {
    if let Ok(mut guard) = failed_shard_backoff().lock() {
        guard.remove(&(
            namespace.to_owned(),
            account.to_owned(),
            asset.to_owned(),
            hash.to_owned(),
        ));
    }
}

/// Reset failed-shard upload backoff (called on manual "Sync now" or disconnect).
pub(crate) fn clear_all_failed_shard_backoffs() {
    if let Ok(mut guard) = failed_shard_backoff().lock() {
        guard.clear();
    }
}

/// Pick one canonical original file per book so multiple files in `Originals/`
/// for the same book never fight and re-upload each other on every sync.
fn select_canonical_original_file<'a>(
    book_id: &str,
    files: &'a [(String, PathBuf)],
    pinned_asset: Option<&str>,
) -> Option<&'a (String, PathBuf)> {
    if let Some(pinned) = pinned_asset {
        if let Some(matched) = files
            .iter()
            .find(|(ext, _)| original_asset_name(book_id, ext) == pinned)
        {
            return Some(matched);
        }
    }
    files.iter().min_by(|(a, _), (b, _)| a.cmp(b))
}

fn forget_uploaded_shard(namespace: &str, account: &str, asset: &str) {
    if let Ok(mut guard) = uploaded_shard_cache().lock() {
        guard.remove(&(namespace.to_owned(), account.to_owned(), asset.to_owned()));
    }
}

/// actually changed, and deletes orphaned shards for tombstoned books.
#[allow(clippy::too_many_arguments)]
async fn externalize_book_shards<T: Transport>(
    transport: &T,
    target: &SyncTarget<'_>,
    namespace: &str,
    merged: &mut BookState,
    remote_book_hashes: &BTreeMap<String, String>,
    remote_trans_hashes: &BTreeMap<String, String>,
    remote_pdf_hashes: &BTreeMap<String, String>,
    inventory: Option<&BTreeSet<String>>,
    uploaded_this_run: &mut HashMap<String, String>,
) -> std::result::Result<BookState, String> {
    let mut wire = std::mem::take(merged);
    let mut deleted_books = BTreeSet::new();

    for (key, entry) in wire.entries.iter_mut() {
        if !key.starts_with("b:") {
            continue;
        }
        match entry.data.as_mut() {
            None => {
                deleted_books.insert(entry.book.clone());
            }
            Some(Payload::Book {
                chapters,
                chapters_asset,
                chapters_hash: out_hash,
                ..
            }) => {
                if chapters_asset
                    .as_deref()
                    .is_some_and(|a| a.starts_with("plip-comic-v1-"))
                {
                    // The comic archive is a separate asset;
                    // the pages belong to the ZIP, not to the chapter
                    // records, so no inline externalization applies.
                    continue;
                }
                if chapters_serialized_len(chapters) >= INLINE_CHAPTER_THRESHOLD {
                    let hash = chapters_hash(chapters)?;
                    let asset = book_shard_asset_name(&entry.book);
                    let already = remote_book_hashes.get(&entry.book) == Some(&hash);
                    // A matching pin only means the bytes were the same last
                    // time. The file itself can be gone, and the device that
                    // still has the text is the one that can put it back.
                    let missing = if already {
                        match inventory_has_asset(inventory, &asset) {
                            Some(stored) => !stored,
                            None => transport.shard_stored(target, &asset).await? == Some(false),
                        }
                    } else {
                        false
                    };
                    if (!already || missing)
                        && !shard_already_uploaded(
                            namespace,
                            target.account,
                            &asset,
                            &hash,
                            uploaded_this_run,
                            inventory,
                        )
                    {
                        let shard = BookContentShard {
                            version: 1,
                            book_id: entry.book.clone(),
                            content_hash: hash.clone(),
                            chapters: chapters.clone(),
                        };
                        let gz = encode_gzip_json(&shard)?;
                        transport.save_shard(target, &asset, gz).await?;
                        record_uploaded_shard(
                            namespace,
                            target.account,
                            &asset,
                            &hash,
                            uploaded_this_run,
                        );
                    }
                    chapters.clear();
                    *chapters_asset = Some(asset);
                    *out_hash = Some(hash);
                } else if chapters.is_empty()
                    && chapters_asset.is_some()
                    && out_hash
                        .as_ref()
                        .is_some_and(|hash| remote_book_hashes.get(&entry.book) == Some(hash))
                {
                    // This device has no text, and the cloud file is not here
                    // to fill it in. Leave the pin: publishing an empty book
                    // would wipe it for every other device.
                } else {
                    *chapters_asset = None;
                    *out_hash = None;
                }
            }
            _ => {}
        }
    }

    // Group translations by book_id and externalize large per-book translation sets.
    let mut by_book: BTreeMap<String, BookScopedEntries> = BTreeMap::new();
    for (k, v) in &wire.translations {
        by_book
            .entry(v.book.clone())
            .or_default()
            .insert(k.clone(), v.clone());
    }
    let mut keep_inline = BookScopedEntries::new();
    for (book_id, group) in by_book {
        if translations_group_len(&group) >= INLINE_TRANSLATION_THRESHOLD {
            let hash = translations_group_hash(&group)?;
            let asset = translation_shard_asset_name(&book_id);
            let max_rev = group.values().map(|e| e.revision).max().unwrap_or(1);
            if remote_trans_hashes.get(&book_id) != Some(&hash)
                && !shard_already_uploaded(
                    namespace,
                    target.account,
                    &asset,
                    &hash,
                    uploaded_this_run,
                    inventory,
                )
            {
                let shard = BookTranslationsShard {
                    version: 1,
                    book_id: book_id.clone(),
                    translations_hash: hash.clone(),
                    translations: group,
                };
                let gz = encode_gzip_json(&shard)?;
                transport.save_shard(target, &asset, gz).await?;
                record_uploaded_shard(
                    namespace,
                    target.account,
                    &asset,
                    &hash,
                    uploaded_this_run,
                );
            }
            wire.translation_shards.insert(
                book_id,
                TranslationShardRef {
                    asset,
                    hash,
                    revision: max_rev,
                },
            );
        } else {
            keep_inline.extend(group);
        }
    }
    wire.translations = keep_inline;

    // Best-effort cleanup of orphaned shards for tombstoned books.
    for book_id in deleted_books {
        if remote_book_hashes.contains_key(&book_id) {
            let asset = book_shard_asset_name(&book_id);
            forget_uploaded_shard(namespace, target.account, &asset);
            let _ = transport.delete_shard(target, &asset).await;
        }
        if remote_trans_hashes.contains_key(&book_id) {
            let asset = translation_shard_asset_name(&book_id);
            forget_uploaded_shard(namespace, target.account, &asset);
            let _ = transport.delete_shard(target, &asset).await;
        }
        // The original PDF goes with the book it belongs to.
        if remote_pdf_hashes.contains_key(&book_id) {
            let asset = pdf_shard_asset_name(&book_id);
            forget_uploaded_shard(namespace, target.account, &asset);
            let _ = transport.delete_shard(target, &asset).await;
        }
        // The page pack is named from the book, so a removed book takes it
        // along even when this device never saw the pictures.
        let _ = transport
            .delete_shard(target, &page_pack_asset_name(&book_id))
            .await;
    }

    Ok(wire)
}

fn write_entry(
    tx: &Transaction<'_>,
    key: &str,
    entry: &Entry,
    data: &Payload,
    previous: Option<&Payload>,
) -> rusqlite::Result<()> {
    let id = &key[2..];
    match data {
        Payload::Book {
            updated,
            meta,
            chapters,
            pdf_asset,
            ..
        } => {
            tx.execute(
                "INSERT OR REPLACE INTO books (id, updated_at, data) VALUES (?1, ?2, ?3)",
                params![id, updated, meta],
            )?;
            // Progress arrived with the file, and this device already parsed
            // the chapters. Do not replace them with an empty list.
            let kept = if chapters.is_empty() && file_is_the_book(meta, pdf_asset) {
                match previous {
                    Some(Payload::Book { chapters: old, .. }) if !old.is_empty() => Some(old),
                    _ => None,
                }
            } else {
                None
            };
            let chapters = kept.unwrap_or(chapters);
            if matches!(previous, Some(Payload::Book { chapters: old, .. }) if old == chapters) {
                return Ok(());
            }
            tx.execute("DELETE FROM chapters WHERE book_id = ?1", [id])?;
            tx.execute("DELETE FROM rag_chunks WHERE book_id = ?1", [id])?;
            let mut statement = tx.prepare(
                "INSERT INTO chapters (id, book_id, chapter_index, data) VALUES (?1, ?2, ?3, ?4)",
            )?;
            for chapter in chapters {
                statement.execute(params![chapter.id, id, chapter.index, chapter.json])?;
            }
        }
        Payload::Annotation { json } => {
            tx.execute(
                "INSERT OR REPLACE INTO annotations (id, book_id, data) VALUES (?1, ?2, ?3)",
                params![id, entry.book, json],
            )?;
        }
        Payload::Bookmark { json } => {
            tx.execute(
                "INSERT OR REPLACE INTO bookmarks (id, book_id, data) VALUES (?1, ?2, ?3)",
                params![id, entry.book, json],
            )?;
        }
    }
    Ok(())
}

/// Check whether one book is completely unchanged locally relative to `baseline`
/// and its remote sidecar revision still matches the last synchronized revision.
/// When true, the 3-way merge is a guaranteed no-op so we can skip downloading
/// and re-uploading its sidecar.
#[allow(clippy::too_many_arguments)]
fn can_skip_unchanged_book(
    book_id: &str,
    remote_rev: &str,
    namespace: &str,
    account: &str,
    baseline: &Baseline,
    local: &Local,
    publish_translations: bool,
    locally_deleted_child_books: &BTreeSet<String>,
    legacy_unknown_deletions: bool,
    original_files_by_book: &BTreeMap<String, Vec<(String, PathBuf)>>,
    media_files_by_book: &BTreeMap<String, PathBuf>,
    auto_download_media: bool,
    inventory: Option<&BTreeSet<String>>,
) -> bool {
    if legacy_unknown_deletions || locally_deleted_child_books.contains(book_id) {
        return false;
    }
    if baseline.sidecar_revs.get(book_id).map(String::as_str) != Some(remote_rev) {
        return false;
    }
    if local.private.contains(book_id)
        || baseline.private_books.contains(book_id)
        || local.incomplete.contains(book_id)
        || local.archive_books.contains(book_id)
    {
        return false;
    }
    let book_key = format!("b:{book_id}");
    let Some(book_entry) = local.entries.get(&book_key) else {
        return false;
    };
    if !baseline.fingerprints.contains_key(&book_key) {
        return false;
    }
    // Verify book metadata + chapter trigger rev (without reading chapter bodies!)
    // and every child annotation/bookmark entry belonging to this book.
    if let Some(Payload::Book { updated, meta, .. }) = &book_entry.data {
        let Ok(meta_fp) = book_meta_fingerprint(*updated, meta) else {
            return false;
        };
        if baseline.meta_fingerprints.get(book_id).map(String::as_str) != Some(meta_fp.as_str()) {
            return false;
        }
        let local_ch_rev = local.chapters_revs.get(book_id).copied().unwrap_or(0);
        if baseline.chapters_revs.get(book_id).copied() != Some(local_ch_rev) {
            return false;
        }
    } else {
        return false;
    }
    for (key, entry) in &local.entries {
        if entry.book != book_id || key == &book_key {
            continue;
        }
        let Ok(fp) = fingerprint(entry) else {
            return false;
        };
        if baseline.fingerprints.get(key).map(String::as_str) != Some(fp.as_str()) {
            return false;
        }
    }
    // Verify local translations for this book (when desktop publishes translations).
    if publish_translations {
        for (key, entry) in &local.translations {
            if entry.book != book_id {
                continue;
            }
            let Ok(fp) = value_fingerprint(&entry.value) else {
                return false;
            };
            if baseline.translation_fingerprints.get(key).map(String::as_str) != Some(fp.as_str()) {
                return false;
            }
        }
        for key in baseline.translation_fingerprints.keys() {
            if parse_translation_book_id(key) == Some(book_id) && !local.translations.contains_key(key) {
                return false;
            }
        }
    }
    // Verify tasks scoped to this book haven't changed locally.
    let local_book_tasks = tasks_for_book(local.tasks.as_deref(), book_id);
    if local_book_tasks.as_deref() != baseline.sidecar_tasks.get(book_id).map(String::as_str) {
        return false;
    }
    // Verify PDF presence & sync state.
    if let Some(Payload::Book { meta, .. }) = &book_entry.data {
        if meta_is_pdf(meta) && !local.pdf_books.contains(book_id) {
            return false;
        }
        if local.pdf_books.contains(book_id) {
            if !baseline.pdf_hashes.contains_key(book_id) {
                return false;
            }
            let pdf_asset = pdf_shard_asset_name(book_id);
            if inventory_has_asset(inventory, &pdf_asset) == Some(false) {
                return false;
            }
        }
        // Verify local original file is already pinned and present in cloud (or backed off after failure).
        if let Some(files) = original_files_by_book.get(book_id) {
            let Ok(meta_val) = serde_json::from_str::<Value>(meta) else {
                return false;
            };
            let pinned_asset = meta_val.get("originalAsset").and_then(Value::as_str);
            let pinned_hash = meta_val.get("originalHash").and_then(Value::as_str);
            if let Some((ext, path)) = select_canonical_original_file(book_id, files, pinned_asset) {
                let expected_asset = original_asset_name(book_id, ext);
                let Ok(hash) = file_digest_cached(path) else {
                    return false;
                };
                if !shard_upload_backed_off(namespace, account, &expected_asset, &hash) {
                    if pinned_asset != Some(expected_asset.as_str()) {
                        return false;
                    }
                    if inventory_has_asset(inventory, &expected_asset) == Some(false) {
                        return false;
                    }
                    if pinned_hash != Some(hash.as_str()) {
                        return false;
                    }
                }
            }
        } else if meta_has_original(meta) {
            // Cloud has an original file pinned, but this device doesn't have it on disk yet.
            return false;
        }
        // Verify local MediaArchive video/audio file is already pinned and present in cloud (or backed off).
        if let Some(path) = media_files_by_book.get(book_id) {
            let Ok(meta_val) = serde_json::from_str::<Value>(meta) else {
                return false;
            };
            let expected_asset = media_asset_name(book_id);
            let pinned_asset = meta_val.get("mediaAsset").and_then(Value::as_str);
            let pinned_hash = meta_val.get("mediaHash").and_then(Value::as_str);
            let Ok(hash) = file_digest_cached(path) else {
                return false;
            };
            if !shard_upload_backed_off(namespace, account, &expected_asset, &hash) {
                if pinned_asset != Some(expected_asset.as_str()) {
                    return false;
                }
                if inventory_has_asset(inventory, &expected_asset) == Some(false) {
                    return false;
                }
                if pinned_hash != Some(hash.as_str()) {
                    return false;
                }
            }
        } else if auto_download_media && meta_has_media(meta) {
            // Cloud has a video/audio file pinned, but this device doesn't have it on disk yet.
            return false;
        }
    }
    true
}

pub(crate) struct SidecarSyncOptions<'a> {
    pub archives_dir: Option<&'a Path>,
    pub publish_translations: bool,
    pub auto_download_media: bool,
}

pub(crate) async fn sync_book_sidecars_with_media<T: Transport + Sync>(
    transport: &T,
    db: &crate::db::DbState,
    account: &str,
    namespace: &str,
    guard: &(dyn Fn() -> std::result::Result<(), String> + Sync),
    options: SidecarSyncOptions<'_>,
) -> std::result::Result<bool, String> {
    let SidecarSyncOptions {
        archives_dir,
        publish_translations,
        auto_download_media,
    } = options;
    const SIDECAR_CONCURRENCY: usize = 6;
    let target = SyncTarget { account };
    let db_arc = std::sync::Arc::clone(&db.0);
    let baseline_key = sidecar_baseline_key(namespace, account);
    // Collections are not books. Without this file a channel that exists on the
    // Mac never arrives on the phone, and the videos filed into it have nowhere
    // to show.
    let collections_changed = sync_shared_collections(transport, db, &target).await?;
    // The AI conversations are not a book either: one file carries every
    // conversation, so a chat started on the phone is there on the desktop.
    let conversations_changed = sync_shared_conversations(transport, db, &target).await?;
    let mut any_changed = collections_changed || conversations_changed;
    let mut uploaded_this_run: HashMap<String, String> = HashMap::new();
    'attempts: for _ in 0..4 {
        guard()?;
        let (mut local, baseline, snapshot_epoch, snapshot_book_epochs) = {
            let db_arc = std::sync::Arc::clone(&db_arc);
            let key = baseline_key.clone();
            tauri::async_runtime::spawn_blocking(
                move || -> std::result::Result<(Local, Baseline, u64, BTreeMap<String, u64>), String> {
                    let conn = db_arc.lock().map_err(|_| "cloudDatabase".to_owned())?;
                    // Read under the same lock as the shelf, so a removal that
                    // already committed is either in this snapshot or still ahead of it.
                    let snapshot_epoch = crate::db::library_epoch(&conn).map_err(database_error)?;
                    let snapshot_book_epochs = crate::db::book_epochs(&conn).map_err(database_error)?;
                    let local = load_local_light(&conn)?;
                    let baseline = read_kv::<Baseline>(&conn, &key)?.unwrap_or_default();
                    Ok((local, baseline, snapshot_epoch, snapshot_book_epochs))
                },
            )
            .await
            .map_err(|_| "cloudFailed".to_owned())??
        };
        let original_files_by_book: BTreeMap<String, Vec<(String, PathBuf)>> =
            if let Some(dir) = archives_dir.and_then(originals_dir) {
                let files = tauri::async_runtime::spawn_blocking(move || list_original_files(&dir))
                    .await
                    .map_err(|_| "cloudFailed".to_owned())?;
                let mut grouped: BTreeMap<String, Vec<(String, PathBuf)>> = BTreeMap::new();
                for (book_id, ext, path) in files {
                    grouped.entry(book_id).or_default().push((ext, path));
                }
                grouped
            } else {
                BTreeMap::new()
            };
        let media_files_by_book: BTreeMap<String, PathBuf> =
            if let Some(dir) = archives_dir.and_then(media_archive_dir) {
                tauri::async_runtime::spawn_blocking(move || list_media_files(&dir))
                    .await
                    .map_err(|_| "cloudFailed".to_owned())?
            } else {
                BTreeMap::new()
            };

        let delta = transport
            .list_cloud_inventory_delta(&target, baseline.cloud_cursor.as_deref())
            .await?;
        let mut next_cloud_sidecars = if delta.reset {
            BTreeMap::new()
        } else {
            baseline.cloud_sidecars.clone()
        };
        let mut next_cloud_inventory = if delta.reset {
            BTreeSet::new()
        } else {
            baseline.cloud_inventory.clone()
        };
        for deleted in &delta.deleted_names {
            next_cloud_sidecars.remove(deleted);
            next_cloud_inventory.remove(deleted);
        }
        for (name, rev) in &delta.upserted_sidecars {
            next_cloud_sidecars.insert(name.clone(), rev.clone());
        }
        for name in &delta.upserted_names {
            next_cloud_inventory.insert(name.clone());
        }
        let next_cloud_cursor = delta.cursor.clone();
        let remote_files: Vec<(String, String)> = next_cloud_sidecars
            .iter()
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        let inventory: Option<BTreeSet<String>> = if next_cloud_cursor.is_some() || !next_cloud_inventory.is_empty() {
            Some(next_cloud_inventory.clone())
        } else {
            None
        };

        // Detect books that have local annotation/bookmark deletions relative to baseline.
        let mut locally_deleted_child_books = BTreeSet::new();
        let mut legacy_unknown_deletions = false;
        for key in baseline.fingerprints.keys() {
            if local.entries.contains_key(key) {
                continue;
            }
            if let Some(book_id) = key.strip_prefix("b:") {
                locally_deleted_child_books.insert(book_id.to_owned());
            } else if let Some(book_id) = baseline.entry_books.get(key) {
                locally_deleted_child_books.insert(book_id.clone());
            } else {
                legacy_unknown_deletions = true;
            }
        }

        // Skip downloading remote sidecars whose Dropbox `rev` and local state are both unchanged.
        let mut skipped_unchanged_books: BTreeSet<String> = BTreeSet::new();
        let mut files_to_fetch: Vec<(String, String)> = Vec::new();
        for (name, revision) in remote_files {
            if let Some(book_id) = baseline.sidecar_books.get(&name) {
                if can_skip_unchanged_book(
                    book_id,
                    &revision,
                    namespace,
                    account,
                    &baseline,
                    &local,
                    publish_translations,
                    &locally_deleted_child_books,
                    legacy_unknown_deletions,
                    &original_files_by_book,
                    &media_files_by_book,
                    auto_download_media,
                    inventory.as_ref(),
                ) {
                    skipped_unchanged_books.insert(book_id.clone());
                    continue;
                }
            }
            files_to_fetch.push((name, revision));
        }

        // Download changed/uncached sidecars concurrently with bounded parallelism.
        let fetch_futs: Vec<BoxedFuture<'_, SidecarFetchResult>> = files_to_fetch
            .into_iter()
            .map(|(name, revision)| {
                let target_ref = &target;
                Box::pin(async move {
                    let bytes = transport.fetch_book_sidecar(target_ref, &name).await?;
                    Ok((name, revision, bytes))
                }) as BoxedFuture<'_, SidecarFetchResult>
            })
            .collect();
        let fetched = run_bounded(SIDECAR_CONCURRENCY, fetch_futs).await;

        let mut remote = BTreeMap::new();
        for item in fetched {
            let (name, revision, bytes_opt) = item?;
            let Some(bytes) = bytes_opt else {
                continue;
            };
            let sidecar: BookSidecar = match decode_book_sidecar_json(&bytes) {
                Ok(sidecar) => sidecar,
                Err(error) => {
                    eprintln!("[cloud-sync] skipping malformed sidecar {name}: {error}");
                    continue;
                }
            };
            if sidecar.version != 1 || name != book_sidecar_asset_name(&sidecar.book_id) {
                eprintln!("[cloud-sync] skipping mismatched sidecar {name}");
                continue;
            }
            remote.insert(sidecar.book_id.clone(), (revision, sidecar));
        }

        let mut ids = BTreeSet::new();
        ids.extend(local.entries.keys().filter_map(|key| key.strip_prefix("b:")).map(str::to_owned));
        ids.extend(baseline.fingerprints.keys().filter_map(|key| key.strip_prefix("b:")).map(str::to_owned));
        ids.extend(local.private.iter().cloned());
        ids.extend(remote.keys().cloned());
        ids.extend(task_book_ids(local.tasks.as_deref()));
        for unchanged in &skipped_unchanged_books {
            ids.remove(unchanged);
        }

        // Hydrate local chapter bodies from SQLite ONLY for books that are actually
        // participating in this sync (not skipped via rev + chapters_rev cache).
        if !ids.is_empty() {
            let needed: BTreeSet<String> = ids
                .iter()
                .filter(|id| local.entries.contains_key(&format!("b:{id}")))
                .cloned()
                .collect();
            if !needed.is_empty() {
                let db_arc = std::sync::Arc::clone(&db_arc);
                local = tauri::async_runtime::spawn_blocking(move || -> std::result::Result<Local, String> {
                    let conn = db_arc.lock().map_err(|_| "cloudDatabase".to_owned())?;
                    hydrate_local_chapters_for(&conn, &mut local, &needed)?;
                    Ok(local)
                })
                .await
                .map_err(|_| "cloudFailed".to_owned())??;
            }
        }
        let local_tasks = local.tasks.as_deref();

        let mut merged_all = BookState::default();
        let mut sidecars_to_save: Vec<(String, String, Option<String>, Vec<u8>)> = Vec::new();
        let mut confirmed_revs: BTreeMap<String, (String, String)> = BTreeMap::new();
        let mut confirmed_pdf_hashes: BTreeMap<String, String> = BTreeMap::new();
        let mut deleted_originals = BTreeSet::new();
        let mut merged_tasks = BTreeMap::new();
        let mut changed = false;

        for book_id in ids {
            let has_local = local.entries.contains_key(&format!("b:{book_id}"));
            let has_baseline = baseline.fingerprints.contains_key(&format!("b:{book_id}"));
            let remote_row = remote.get(&book_id);
            if !has_local && !has_baseline && remote_row.is_none() {
                // Nothing of the book is here, but the queue still has a removal
                // or a request. Publish that on its own so the phone can drop
                // the row. An empty entry list is not a deletion: this device
                // never had a baseline for the book.
                if let Some(tasks) = tasks_for_book(local_tasks, &book_id).filter(|tasks| tasks_need_sync(tasks)) {
                    let sidecar = BookSidecar {
                        version: 1,
                        book_id: book_id.clone(),
                        entries: Entries::new(),
                        translations: BookScopedEntries::new(),
                        translation_shards: BTreeMap::new(),
                        tasks: Some(tasks.clone()),
                        plugins: BTreeMap::new(),
                        extra: BTreeMap::new(),
                    };
                    if let Ok(bytes) = encode_book_sidecar_json(&sidecar) {
                        merged_tasks.insert(book_id.clone(), tasks);
                        sidecars_to_save.push((book_id.clone(), book_sidecar_asset_name(&book_id), None, bytes));
                        changed = true;
                    }
                }
                continue;
            }
            if local.private.contains(&book_id) && !has_baseline && remote_row.is_none() {
                continue;
            }
            let remote_state = if let Some((_, sidecar)) = remote_row {
                sidecar.state()
            } else if !has_local && has_baseline {
                let mut deleted = BookState::default();
                deleted.entries.insert(
                    format!("b:{book_id}"),
                    Entry { book: book_id.clone(), revision: now(), data: None, archive: None },
                );
                deleted
            } else {
                BookState::default()
            };
            let mut hydrated = remote_state.clone();
            let local_book = local_for_book(&local, &book_id);
            let (book_hashes, trans_hashes, pdf_hashes) = hydrate_remote_shards(
                transport,
                &target,
                &mut hydrated,
                &local_book,
            )
            .await?;
            let base_book = baseline_for_book(&baseline, &book_id, &local, &hydrated);
            let merged = tauri::async_runtime::spawn_blocking({
                let hydrated = hydrated.clone();
                let local_book = local_book.clone();
                let base_book = base_book.clone();
                move || merge(&hydrated, &local_book, &base_book, publish_translations)
            })
            .await
            .map_err(|_| "cloudFailed".to_owned())??;
            let mut wire = merged.clone();
            upload_original_pdfs(
                transport,
                &target,
                namespace,
                db,
                &mut wire,
                &local_book,
                &pdf_hashes,
                inventory.as_ref(),
                &mut uploaded_this_run,
            )
            .await?;
            if let Some(files) = original_files_by_book.get(&book_id) {
                upload_original_files(
                    transport,
                    &target,
                    namespace,
                    &mut wire,
                    &local_book,
                    &book_id,
                    files,
                    inventory.as_ref(),
                    &mut uploaded_this_run,
                )
                .await?;
            }
            if let Some(media_path) = media_files_by_book.get(&book_id) {
                upload_media_archive(
                    transport,
                    &target,
                    namespace,
                    &mut wire,
                    &local_book,
                    &book_id,
                    media_path,
                    inventory.as_ref(),
                    &mut uploaded_this_run,
                )
                .await?;
            }
            let wire = externalize_book_shards(
                transport,
                &target,
                namespace,
                &mut wire,
                &book_hashes,
                &trans_hashes,
                &pdf_hashes,
                inventory.as_ref(),
                &mut uploaded_this_run,
            )
            .await?;
            let local_book_tasks = tasks_for_book(local_tasks, &book_id);
            let combined_tasks = match (remote_row.and_then(|(_, sidecar)| sidecar.tasks.as_deref()), local_book_tasks.as_deref()) {
                (Some(remote), Some(local)) => merge_desktop_compute_jobs_json(remote, local),
                (Some(remote), None) => Some(remote.to_owned()),
                (None, Some(local)) => Some(local.to_owned()),
                (None, None) => None,
            };
            let task_json = if merged.entries.get(&format!("b:{book_id}")).is_some_and(|entry| entry.data.is_none()) {
                clear_book_tasks(combined_tasks.as_deref(), &book_id)
            } else {
                combined_tasks
            };
            if let Some(tasks) = task_json {
                merged_tasks.insert(book_id.clone(), tasks.clone());
            }
            if let Some(Payload::Book { pdf_hash: Some(hash), .. }) =
                wire.entries.get(&format!("b:{book_id}")).and_then(|e| e.data.as_ref())
            {
                confirmed_pdf_hashes.insert(book_id.clone(), hash.clone());
            }
            // Apply hydrated translations and text locally. The cloud wire record
            // may only carry a shard pointer or the original file reference.
            for (key, entry) in &wire.entries {
                let mut applied_entry = entry.clone();
                if let Some(Payload::Book { chapters, chapters_asset: Some(asset), .. }) = applied_entry.data.as_mut() {
                    if asset.starts_with("plip-book-v1-") {
                        if let Some(Payload::Book { chapters: hydrated, .. }) = merged.entries.get(key).and_then(|entry| entry.data.as_ref()) {
                            chapters.clone_from(hydrated);
                        }
                    }
                }
                merged_all.entries.insert(key.clone(), applied_entry);
            }
            for (key, entry) in &merged.translations {
                merged_all.translations.insert(key.clone(), entry.clone());
            }
            for (key, entry) in &wire.translation_shards {
                merged_all.translation_shards.insert(key.clone(), entry.clone());
            }
            let book_tasks = merged_tasks.get(&book_id).cloned();
            let is_deleted = merged
                .entries
                .get(&format!("b:{book_id}"))
                .is_some_and(|entry| entry.data.is_none());
            let mut sidecar = BookSidecar::from_state_preserving(
                &book_id,
                &wire,
                remote_row.map(|(_, old)| old),
                is_deleted,
            );
            sidecar.tasks = book_tasks;
            let sidecar_changed = remote_row.is_none()
                || remote_row.is_some_and(|(_, old)| {
                    old.entries != sidecar.entries
                        || old.translations != sidecar.translations
                        || old.translation_shards != sidecar.translation_shards
                        || old.tasks != sidecar.tasks
                        || old.plugins != sidecar.plugins
                        || old.extra != sidecar.extra
                });
            let asset_name = book_sidecar_asset_name(&book_id);
            if sidecar_changed {
                changed = true;
                sidecars_to_save.push((
                    book_id.clone(),
                    asset_name,
                    remote_row.map(|(revision, _)| revision.clone()),
                    encode_book_sidecar_json(&sidecar)?,
                ));
            } else if let Some((rev, _)) = remote_row {
                confirmed_revs.insert(book_id.clone(), (asset_name, rev.clone()));
            }
            if merged.entries.get(&format!("b:{book_id}")).is_some_and(|entry| entry.data.is_none()) {
                if let Some(Payload::Book { meta, .. }) = remote_state.entries.get(&format!("b:{book_id}")).and_then(|entry| entry.data.as_ref()) {
                    if let Ok(value) = serde_json::from_str::<Value>(meta) {
                        if let Some(asset) = value.get("originalAsset").and_then(Value::as_str) {
                            if let Some((_, ext)) = asset.rsplit_once('.') {
                                if allowed_original_ext(ext) && asset == original_asset_name(&book_id, ext) {
                                    deleted_originals.insert(asset.to_owned());
                                }
                            }
                        }
                        if let Some(asset) = value.get("mediaAsset").and_then(Value::as_str) {
                            if asset == media_asset_name(&book_id) {
                                deleted_originals.insert(asset.to_owned());
                            }
                        }
                    }
                }
            }
        }

        // Check epochs before uploading: global epoch mismatch retries the whole
        // attempt; per-book epoch mismatch only defers that book so unaffected
        // books still commit cleanly.
        let (now_global, now_books) = library_epochs_of(db).await?;
        if now_global != snapshot_epoch {
            continue 'attempts;
        }
        let mut dirty_books: BTreeSet<String> = BTreeSet::new();
        for (book_id, epoch) in &now_books {
            if book_id != "__tasks__" && snapshot_book_epochs.get(book_id) != Some(epoch) {
                dirty_books.insert(book_id.clone());
            }
        }
        let mut clean_saves = Vec::new();
        let mut deferred_dirty = false;
        for (book_id, asset, revision, bytes) in sidecars_to_save {
            if dirty_books.contains(&book_id) {
                deferred_dirty = true;
                continue;
            }
            clean_saves.push((book_id, asset, revision, bytes));
        }
        if !clean_saves.is_empty() {
            guard()?;
            let (now_global, now_books_again) = library_epochs_of(db).await?;
            if now_global != snapshot_epoch {
                continue 'attempts;
            }
            for (book_id, epoch) in &now_books_again {
                if book_id != "__tasks__" && snapshot_book_epochs.get(book_id) != Some(epoch) {
                    dirty_books.insert(book_id.clone());
                }
            }
            let mut ready_saves = Vec::new();
            for item in clean_saves {
                if dirty_books.contains(&item.0) {
                    deferred_dirty = true;
                    continue;
                }
                ready_saves.push(item);
            }
            let save_futs: Vec<BoxedFuture<'_, SidecarSaveResult>> = ready_saves
                .into_iter()
                .map(|(book_id, asset, revision, bytes)| {
                    let target_ref = &target;
                    Box::pin(async move {
                        let res = transport
                            .save_book_sidecar(target_ref, &asset, bytes, revision.as_deref())
                            .await;
                        (book_id, asset, res)
                    }) as BoxedFuture<'_, SidecarSaveResult>
                })
                .collect();
            let saved = run_bounded(SIDECAR_CONCURRENCY, save_futs).await;
            let mut saw_conflict = false;
            for (book_id, asset, result) in saved {
                match result {
                    Ok(new_rev) => {
                        confirmed_revs.insert(book_id, (asset, new_rev));
                    }
                    Err(error) if error == CONFLICT => {
                        saw_conflict = true;
                    }
                    Err(error) => return Err(error),
                }
            }
            if saw_conflict {
                continue 'attempts;
            }
        }
        guard()?;
        let (now_global, _) = library_epochs_of(db).await?;
        if now_global != snapshot_epoch {
            continue 'attempts;
        }
        let merged_for_apply = merged_all.clone();
        let merged_tasks_for_apply = merged_tasks.clone();
        let confirmed_revs_for_apply = confirmed_revs.clone();
        let confirmed_pdf_for_apply = confirmed_pdf_hashes.clone();
        let snapshot_book_epochs_for_apply = snapshot_book_epochs.clone();
        let next_cloud_cursor_for_apply = next_cloud_cursor.clone();
        let mut next_cloud_sidecars_for_apply = next_cloud_sidecars.clone();
        let mut next_cloud_inventory_for_apply = next_cloud_inventory.clone();
        for (asset, rev) in confirmed_revs.values() {
            next_cloud_sidecars_for_apply.insert(asset.clone(), rev.clone());
            next_cloud_inventory_for_apply.insert(asset.clone());
        }
        for asset in uploaded_this_run.keys() {
            next_cloud_inventory_for_apply.insert(asset.clone());
        }
        let applied = {
            let db_arc = std::sync::Arc::clone(&db_arc);
            let baseline_key = baseline_key.clone();
            let local_for_apply = local.clone();
            tauri::async_runtime::spawn_blocking(
                move || -> std::result::Result<(bool, bool, BTreeSet<String>), String> {
                    let mut conn = db_arc.lock().map_err(|_| "cloudDatabase".to_owned())?;
                    let tx = conn.transaction().map_err(database_error)?;
                    // The shelf lock is held, so a global bump cannot commit between
                    // this check and the writes below.
                    if crate::db::library_epoch(&tx).map_err(database_error)? != snapshot_epoch {
                        return Err(SNAPSHOT_STALE.to_owned());
                    }
                    let current_book_epochs = crate::db::book_epochs(&tx).map_err(database_error)?;
                    let mut skipped_dirty: BTreeSet<String> = BTreeSet::new();
                    for (book_id, epoch) in &current_book_epochs {
                        if book_id != "__tasks__" && snapshot_book_epochs_for_apply.get(book_id) != Some(epoch) {
                            skipped_dirty.insert(book_id.clone());
                        }
                    }
                    let mut next = baseline.clone();
                    let mut applied_changed = apply_book_state(
                        &tx,
                        &merged_for_apply,
                        &local_for_apply,
                        &mut next,
                        &skipped_dirty,
                    )?;
                    let post_chapters_revs = crate::db::chapters_revs(&tx).map_err(database_error)?;
                    for (book_id, (asset, rev)) in &confirmed_revs_for_apply {
                        if skipped_dirty.contains(book_id) {
                            continue;
                        }
                        if merged_for_apply
                            .entries
                            .get(&format!("b:{book_id}"))
                            .is_some_and(|e| e.data.is_none())
                        {
                            next.sidecar_revs.remove(book_id);
                            next.sidecar_books.remove(asset);
                            next.sidecar_tasks.remove(book_id);
                            next.pdf_hashes.remove(book_id);
                            next.meta_fingerprints.remove(book_id);
                            next.chapters_revs.remove(book_id);
                        } else {
                            next.sidecar_revs.insert(book_id.clone(), rev.clone());
                            next.sidecar_books.insert(asset.clone(), book_id.clone());
                            if let Some(Payload::Book { updated, meta, .. }) = merged_for_apply
                                .entries
                                .get(&format!("b:{book_id}"))
                                .and_then(|e| e.data.as_ref())
                            {
                                if let Ok(fp) = book_meta_fingerprint(*updated, meta) {
                                    next.meta_fingerprints.insert(book_id.clone(), fp);
                                }
                            }
                            let ch_rev = post_chapters_revs.get(book_id).copied().unwrap_or(0);
                            next.chapters_revs.insert(book_id.clone(), ch_rev);
                            if let Some(tasks) = merged_tasks_for_apply.get(book_id) {
                                next.sidecar_tasks.insert(book_id.clone(), tasks.clone());
                            } else {
                                next.sidecar_tasks.remove(book_id);
                            }
                            if let Some(pdf_hash) = confirmed_pdf_for_apply.get(book_id) {
                                next.pdf_hashes.insert(book_id.clone(), pdf_hash.clone());
                            }
                        }
                    }
                    // Always merge remote tasks against the live local task store inside the
                    // transaction so concurrent worker progress updates are never clobbered.
                    let live_tasks: Option<String> = tx
                        .query_row(
                            "SELECT value FROM kv WHERE key = ?1",
                            [DESKTOP_COMPUTE_JOBS_KEY],
                            |row| row.get(0),
                        )
                        .optional()
                        .map_err(database_error)?;
                    let mut full_tasks = live_tasks.clone();
                    for (book_id, tasks) in &merged_tasks_for_apply {
                        if skipped_dirty.contains(book_id) {
                            continue;
                        }
                        full_tasks = match (full_tasks.as_deref(), Some(tasks.as_str())) {
                            (Some(left), Some(right)) => merge_desktop_compute_jobs_json(left, right),
                            (None, Some(right)) => Some(right.to_owned()),
                            (Some(left), None) => Some(left.to_owned()),
                            (None, None) => None,
                        };
                    }
                    if let Some(tasks) = full_tasks {
                        if live_tasks.as_deref() != Some(tasks.as_str()) {
                            tx.execute(
                                "INSERT OR REPLACE INTO kv (key, value) VALUES (?1, ?2)",
                                params![DESKTOP_COMPUTE_JOBS_KEY, tasks],
                            )
                            .map_err(database_error)?;
                            applied_changed = true;
                        }
                    }
                    next.private_books = local_for_apply.private.clone();
                    next.cloud_cursor = next_cloud_cursor_for_apply;
                    next.cloud_sidecars = next_cloud_sidecars_for_apply;
                    next.cloud_inventory = next_cloud_inventory_for_apply;
                    next.last_sync = Some(now());
                    write_kv(&tx, &baseline_key, &next)?;
                    tx.commit().map_err(database_error)?;
                    let had_dirty = !skipped_dirty.is_empty();
                    Ok((applied_changed, had_dirty, skipped_dirty))
                },
            )
            .await
            .map_err(|_| "cloudFailed".to_owned())?
        };
        let (applied_changed, had_dirty, skipped_dirty) = match applied {
            Err(error) if error == SNAPSHOT_STALE => continue 'attempts,
            Err(error) => return Err(error),
            Ok(res) => res,
        };
        any_changed = any_changed || applied_changed || changed;
        for asset in deleted_originals {
            forget_uploaded_shard(namespace, target.account, &asset);
            let _ = transport.delete_shard(&target, &asset).await;
        }
        if archives_dir.is_some() {
            for (book_id, files) in &original_files_by_book {
                if !skipped_dirty.contains(book_id)
                    && !local.private.contains(book_id)
                    && merged_all
                        .entries
                        .get(&format!("b:{book_id}"))
                        .is_some_and(|entry| entry.data.is_none())
                {
                    for (_, path) in files {
                        let _ = std::fs::remove_file(path);
                    }
                }
            }
            for (book_id, path) in &media_files_by_book {
                if !skipped_dirty.contains(book_id)
                    && !local.private.contains(book_id)
                    && merged_all
                        .entries
                        .get(&format!("b:{book_id}"))
                        .is_some_and(|entry| entry.data.is_none())
                {
                    let _ = std::fs::remove_file(path);
                }
            }
        }
        let pdf_refs: BTreeMap<String, (String, String)> = merged_all
            .entries
            .iter()
            .filter_map(|(key, entry)| {
                let book_id = key.strip_prefix("b:")?.to_owned();
                if skipped_dirty.contains(&book_id) {
                    return None;
                }
                match entry.data.as_ref() {
                    Some(Payload::Book { pdf_asset: Some(asset), pdf_hash: Some(hash), .. }) => {
                        Some((book_id, (asset.clone(), hash.clone())))
                    }
                    _ => None,
                }
            })
            .collect();
        place_original_pdfs(transport, &target, db, &merged_all, &pdf_refs).await?;
        if let Some(dir) = archives_dir.and_then(originals_dir) {
            place_original_files(transport, &target, &merged_all, &dir).await?;
        }
        if auto_download_media {
            if let Some(dir) = archives_dir.and_then(media_archive_dir) {
                place_media_archives(transport, &target, &merged_all, &dir).await?;
            }
        }
        if deferred_dirty || had_dirty {
            // Re-run once for only the books mutated mid-sync (already-committed
            // books will be skipped via sidecar_revs cache).
            continue 'attempts;
        }
        return Ok(any_changed);
    }
    Err(CONFLICT.to_owned())
}

const COLLECTIONS_ASSET: &str = "plip-collections-v1.json";

#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq)]
struct SyncedCollections {
    version: u8,
    #[serde(default)]
    items: BTreeMap<String, SyncedCollection>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
struct SyncedCollection {
    revision: u64,
    data: String,
}

fn load_local_collections(conn: &Connection) -> std::result::Result<BTreeMap<String, SyncedCollection>, String> {
    let mut statement = conn
        .prepare("SELECT id, updated_at, data FROM collections")
        .map_err(database_error)?;
    let rows = statement
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, i64>(1)?,
                row.get::<_, String>(2)?,
            ))
        })
        .map_err(database_error)?;
    let mut items = BTreeMap::new();
    for row in rows {
        let (id, updated, data) = row.map_err(database_error)?;
        if id.is_empty() || data.is_empty() {
            continue;
        }
        items.insert(
            id,
            SyncedCollection {
                revision: updated.max(0) as u64,
                data,
            },
        );
    }
    Ok(items)
}

fn apply_remote_collections(
    conn: &mut Connection,
    apply: &[(String, SyncedCollection)],
) -> std::result::Result<(), String> {
    let tx = conn.transaction().map_err(database_error)?;
    for (id, item) in apply {
        tx.execute(
            "INSERT INTO collections (id, updated_at, data) VALUES (?1, ?2, ?3)
             ON CONFLICT(id) DO UPDATE SET updated_at = excluded.updated_at, data = excluded.data",
            params![id, item.revision as i64, item.data],
        )
        .map_err(database_error)?;
    }
    tx.commit().map_err(database_error)?;
    Ok(())
}

/// Upload this device's collections and pull the ones the other device has.
///
/// A newer `updatedAt` wins. The same timestamp with different bodies picks one
/// side and stays there, so the two devices cannot trade the row forever.
async fn sync_shared_collections<T: Transport>(
    transport: &T,
    db: &crate::db::DbState,
    target: &SyncTarget<'_>,
) -> std::result::Result<bool, String> {
    let local = {
        let db_arc = std::sync::Arc::clone(&db.0);
        tauri::async_runtime::spawn_blocking(move || {
            let conn = db_arc.lock().map_err(|_| "cloudDatabase".to_owned())?;
            load_local_collections(&conn)
        })
        .await
        .map_err(|_| "cloudFailed".to_owned())??
    };
    let remote_bytes = transport.fetch_shard(target, COLLECTIONS_ASSET).await?;
    let had_remote = remote_bytes.is_some();
    let remote = match remote_bytes {
        Some(bytes) => serde_json::from_slice::<SyncedCollections>(&bytes)
            .unwrap_or_default()
            .items,
        None => BTreeMap::new(),
    };
    let mut merged = remote.clone();
    let mut upload = !had_remote && !local.is_empty();
    let mut apply = Vec::new();
    for (id, local_item) in &local {
        match remote.get(id) {
            Some(remote_item) if remote_item.revision > local_item.revision => {
                apply.push((id.clone(), remote_item.clone()));
            }
            Some(remote_item) if remote_item.revision == local_item.revision && remote_item.data == local_item.data => {}
            Some(remote_item) if remote_item.revision == local_item.revision => {
                if local_item.data > remote_item.data {
                    merged.insert(id.clone(), local_item.clone());
                    upload = true;
                } else {
                    apply.push((id.clone(), remote_item.clone()));
                }
            }
            _ => {
                merged.insert(id.clone(), local_item.clone());
                upload = true;
            }
        }
    }
    for (id, remote_item) in &remote {
        if !local.contains_key(id) {
            apply.push((id.clone(), remote_item.clone()));
        }
    }
    if !apply.is_empty() {
        let db_arc = std::sync::Arc::clone(&db.0);
        let apply = apply.clone();
        tauri::async_runtime::spawn_blocking(move || {
            let mut conn = db_arc.lock().map_err(|_| "cloudDatabase".to_owned())?;
            apply_remote_collections(&mut conn, &apply)
        })
        .await
        .map_err(|_| "cloudFailed".to_owned())??;
    }
    if upload {
        let file = SyncedCollections { version: 1, items: merged };
        let bytes = serde_json::to_vec(&file).map_err(|_| "cloudFailed".to_owned())?;
        transport.save_shard(target, COLLECTIONS_ASSET, bytes).await?;
    }
    Ok(!apply.is_empty())
}

/// The key the AI conversations are kept under on every device.
const AGENT_CONVERSATIONS_KEY: &str = "plip.reader.agent-conversations.v1";

/// How many conversations one device keeps, and how many messages each holds.
const MAX_CONVERSATIONS: usize = 50;
const MAX_CONVERSATION_MESSAGES: usize = 60;

#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq)]
struct SyncedConversations {
    version: u8,
    #[serde(default)]
    items: BTreeMap<String, SyncedConversation>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
struct SyncedConversation {
    revision: u64,
    data: String,
}

/// The conversations this device holds, one per id.
///
/// A conversation that does not parse, or that has no id, is dropped, so one
/// bad record cannot stop the rest from travelling.
fn load_local_conversations(conn: &Connection) -> std::result::Result<BTreeMap<String, SyncedConversation>, String> {
    let raw: Option<String> = conn
        .query_row(
            "SELECT value FROM kv WHERE key = ?1",
            [AGENT_CONVERSATIONS_KEY],
            |row| row.get(0),
        )
        .optional()
        .map_err(database_error)?;
    let Some(raw) = raw else {
        return Ok(BTreeMap::new());
    };
    let parsed: Vec<Value> = serde_json::from_str(&raw).unwrap_or_default();
    let mut items = BTreeMap::new();
    for mut value in parsed {
        let Some(id) = value.get("id").and_then(Value::as_str).map(str::to_owned) else {
            continue;
        };
        if id.is_empty() {
            continue;
        }
        // Keep the same canonical shape as `apply_remote_conversations`: never
        // upload multi-MB base64 screenshots or unbounded message history.
        if let Some(messages) = value.get_mut("messages").and_then(Value::as_array_mut) {
            if messages.len() > MAX_CONVERSATION_MESSAGES {
                let keep = messages.split_off(messages.len() - MAX_CONVERSATION_MESSAGES);
                *messages = keep;
            }
            for message in messages {
                if let Some(object) = message.as_object_mut() {
                    object.remove("imageDataUrl");
                }
            }
        }
        let revision = value
            .get("updatedAt")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        let data = serde_json::to_string(&value).map_err(|_| "cloudFailed".to_owned())?;
        items.insert(id, SyncedConversation { revision, data });
    }
    Ok(items)
}

/// Write the conversations that came from the other device.
///
/// The list is read again inside the transaction, so a message the user sent
/// while the sync was running is not written over.
fn apply_remote_conversations(
    conn: &mut Connection,
    apply: &[(String, SyncedConversation)],
) -> std::result::Result<(), String> {
    let tx = conn.transaction().map_err(database_error)?;
    let current: Option<String> = tx
        .query_row(
            "SELECT value FROM kv WHERE key = ?1",
            [AGENT_CONVERSATIONS_KEY],
            |row| row.get(0),
        )
        .optional()
        .map_err(database_error)?;
    let mut by_id: BTreeMap<String, Value> = BTreeMap::new();
    if let Some(current) = current.as_deref() {
        let parsed: Vec<Value> = serde_json::from_str(current).unwrap_or_default();
        for value in parsed {
            if let Some(id) = value.get("id").and_then(Value::as_str) {
                by_id.insert(id.to_owned(), value);
            }
        }
    }
    for (id, item) in apply {
        let Ok(value) = serde_json::from_str::<Value>(&item.data) else {
            continue;
        };
        let local_revision = by_id
            .get(id)
            .and_then(|value| value.get("updatedAt"))
            .and_then(Value::as_u64)
            .unwrap_or(0);
        // A newer local write wins: the conversation moved on while we synced.
        if local_revision > item.revision {
            continue;
        }
        by_id.insert(id.clone(), value);
    }
    let mut items: Vec<Value> = by_id.into_values().collect();
    items.sort_by(|a, b| {
        let at = |value: &Value| value.get("updatedAt").and_then(Value::as_u64).unwrap_or(0);
        at(b).cmp(&at(a))
    });
    items.truncate(MAX_CONVERSATIONS);
    for item in &mut items {
        let Some(messages) = item.get_mut("messages").and_then(Value::as_array_mut) else {
            continue;
        };
        if messages.len() > MAX_CONVERSATION_MESSAGES {
            let keep = messages.split_off(messages.len() - MAX_CONVERSATION_MESSAGES);
            *messages = keep;
        }
        for message in messages {
            if let Some(object) = message.as_object_mut() {
                object.remove("imageDataUrl");
            }
        }
    }
    let payload = serde_json::to_string(&items).map_err(|_| "cloudFailed".to_owned())?;
    tx.execute(
        "INSERT OR REPLACE INTO kv (key, value) VALUES (?1, ?2)",
        params![AGENT_CONVERSATIONS_KEY, payload],
    )
    .map_err(database_error)?;
    tx.commit().map_err(database_error)?;
    Ok(())
}

/// Upload this device's conversations and pull the ones the other device has.
///
/// A newer `updatedAt` wins. The same timestamp with different bodies picks one
/// side and stays there, so the two devices cannot trade the conversation.
async fn sync_shared_conversations<T: Transport>(
    transport: &T,
    db: &crate::db::DbState,
    target: &SyncTarget<'_>,
) -> std::result::Result<bool, String> {
    let local = {
        let db_arc = std::sync::Arc::clone(&db.0);
        tauri::async_runtime::spawn_blocking(move || {
            let conn = db_arc.lock().map_err(|_| "cloudDatabase".to_owned())?;
            load_local_conversations(&conn)
        })
        .await
        .map_err(|_| "cloudFailed".to_owned())??
    };
    let remote_bytes = transport
        .fetch_shard(target, crate::cloud_paths::AGENT_CONVERSATIONS_ASSET)
        .await?;
    let had_remote = remote_bytes.is_some();
    let remote = match remote_bytes {
        Some(bytes) => serde_json::from_slice::<SyncedConversations>(&bytes)
            .unwrap_or_default()
            .items,
        None => BTreeMap::new(),
    };
    let mut merged = remote.clone();
    let mut upload = !had_remote && !local.is_empty();
    let mut apply = Vec::new();
    for (id, local_item) in &local {
        match remote.get(id) {
            Some(remote_item) if remote_item.revision > local_item.revision => {
                apply.push((id.clone(), remote_item.clone()));
            }
            Some(remote_item) if remote_item.revision == local_item.revision && remote_item.data == local_item.data => {}
            Some(remote_item) if remote_item.revision == local_item.revision => {
                if local_item.data > remote_item.data {
                    merged.insert(id.clone(), local_item.clone());
                    upload = true;
                } else {
                    apply.push((id.clone(), remote_item.clone()));
                }
            }
            _ => {
                merged.insert(id.clone(), local_item.clone());
                upload = true;
            }
        }
    }
    for (id, remote_item) in &remote {
        if !local.contains_key(id) {
            apply.push((id.clone(), remote_item.clone()));
        }
    }
    if !apply.is_empty() {
        let db_arc = std::sync::Arc::clone(&db.0);
        let apply = apply.clone();
        tauri::async_runtime::spawn_blocking(move || {
            let mut conn = db_arc.lock().map_err(|_| "cloudDatabase".to_owned())?;
            apply_remote_conversations(&mut conn, &apply)
        })
        .await
        .map_err(|_| "cloudFailed".to_owned())??;
    }
    if upload {
        let file = SyncedConversations { version: 1, items: merged };
        let bytes = serde_json::to_vec(&file).map_err(|_| "cloudFailed".to_owned())?;
        transport
            .save_shard(target, crate::cloud_paths::AGENT_CONVERSATIONS_ASSET, bytes)
            .await?;
    }
    Ok(!apply.is_empty())
}

fn local_for_book(local: &Local, book_id: &str) -> Local {
    let mut result = Local {
        private: local.private.iter().filter(|id| id.as_str() == book_id).cloned().collect(),
        archive_books: local.archive_books.iter().filter(|id| id.as_str() == book_id).cloned().collect(),
        incomplete: local.incomplete.iter().filter(|id| id.as_str() == book_id).cloned().collect(),
        pdf_books: local.pdf_books.iter().filter(|id| id.as_str() == book_id).cloned().collect(),
        ..Local::default()
    };
    for (key, entry) in &local.entries {
        if entry.book == book_id {
            result.entries.insert(key.clone(), entry.clone());
        }
    }
    for (key, entry) in &local.translations {
        if entry.book == book_id {
            result.translations.insert(key.clone(), entry.clone());
        }
    }
    result
}

fn baseline_for_book(base: &Baseline, book_id: &str, local: &Local, remote: &BookState) -> Baseline {
    let mut result = Baseline {
        private_books: local_for_book(local, book_id).private,
        ..Baseline::default()
    };
    for (key, value) in &base.fingerprints {
        if key == &format!("b:{book_id}")
            || local.entries.get(key).is_some_and(|entry| entry.book == book_id)
            || remote.entries.get(key).is_some_and(|entry| entry.book == book_id)
        {
            result.fingerprints.insert(key.clone(), value.clone());
        }
    }
    for (key, value) in &base.translation_fingerprints {
        if local.translations.get(key).is_some_and(|entry| entry.book == book_id)
            || remote.translations.get(key).is_some_and(|entry| entry.book == book_id)
        {
            result.translation_fingerprints.insert(key.clone(), value.clone());
        }
    }
    result
}

fn apply_book_state(
    tx: &Transaction<'_>,
    state: &BookState,
    local: &Local,
    base: &mut Baseline,
    skipped_books: &BTreeSet<String>,
) -> Result<bool> {
    let mut changed = false;
    for (key, entry) in &state.entries {
        if skipped_books.contains(&entry.book) {
            continue;
        }
        if local.private.contains(&entry.book) || local.archive_books.contains(&entry.book) {
            base.fingerprints.remove(key);
            base.entry_books.remove(key);
            continue;
        }
        let previous = local.entries.get(key).and_then(|entry| entry.data.as_ref());
        if let Some(data) = &entry.data {
            base.fingerprints.insert(key.clone(), fingerprint(entry)?);
            if !key.starts_with("b:") {
                base.entry_books.insert(key.clone(), entry.book.clone());
            }
            if previous != Some(data) {
                write_entry(tx, key, entry, data, previous).map_err(database_error)?;
                changed = true;
            }
        } else {
            base.fingerprints.remove(key);
            base.entry_books.remove(key);
            if previous.is_none() { continue; }
            let id = &key[2..];
            match &key[..1] {
                "b" => delete_book(tx, id),
                "a" => tx.execute("DELETE FROM annotations WHERE id = ?1", [id]).map(|_| ()),
                _ => tx.execute("DELETE FROM bookmarks WHERE id = ?1", [id]).map(|_| ()),
            }.map_err(database_error)?;
            changed = true;
        }
    }
    for (key, entry) in &state.translations {
        if skipped_books.contains(&entry.book) {
            continue;
        }
        if local.private.contains(&entry.book) || local.archive_books.contains(&entry.book) { continue; }
        let previous = local.translations.get(key).and_then(|e| e.value.as_ref());
        if let Some(value) = &entry.value {
            base.translation_fingerprints.insert(key.clone(), value_fingerprint(&entry.value)?);
            if previous != Some(value) {
                tx.execute("INSERT OR REPLACE INTO kv (key, value) VALUES (?1, ?2)", params![key, value]).map_err(database_error)?;
                changed = true;
            }
        } else {
            base.translation_fingerprints.remove(key);
            if previous.is_some() {
                tx.execute("DELETE FROM kv WHERE key = ?1", [key]).map_err(database_error)?;
                changed = true;
            }
        }
    }
    Ok(changed)
}

/// Upload the page pictures this device holds and pin them onto the wire.
///
/// A book whose pictures are incomplete on this device keeps the pin another
/// device already published, so the placement step can fetch them. A private
/// book never sends its pictures.
fn originals_dir(archives_dir: &Path) -> Option<PathBuf> {
    let parent = archives_dir.parent()?;
    if parent.as_os_str().is_empty() {
        return None;
    }
    Some(parent.join("Originals"))
}

fn media_archive_dir(archives_dir: &Path) -> Option<PathBuf> {
    let parent = archives_dir.parent()?;
    if parent.as_os_str().is_empty() {
        return None;
    }
    Some(parent.join("MediaArchive"))
}

pub(crate) fn media_asset_name(book_id: &str) -> String {
    let hash = digest(book_id.as_bytes());
    format!("plip-media-v1-{}.bin", &hash[..32])
}

fn meta_has_media(meta: &str) -> bool {
    serde_json::from_str::<serde_json::Value>(meta)
        .ok()
        .and_then(|value| {
            value
                .get("mediaAsset")
                .and_then(|item| item.as_str())
                .map(|asset| asset.starts_with("plip-media-v1-"))
        })
        .unwrap_or(false)
}

fn pin_media_file(meta: &str, asset: &str, hash: &str) -> Option<String> {
    let mut value: serde_json::Value = serde_json::from_str(meta).ok()?;
    let object = value.as_object_mut()?;
    if object.get("mediaAsset").and_then(|item| item.as_str()) == Some(asset)
        && object.get("mediaHash").and_then(|item| item.as_str()) == Some(hash)
        && object.get("downloadedVideo").and_then(|item| item.as_bool()) == Some(true)
    {
        return None;
    }
    object.insert(
        "mediaAsset".to_owned(),
        serde_json::Value::String(asset.to_owned()),
    );
    object.insert(
        "mediaHash".to_owned(),
        serde_json::Value::String(hash.to_owned()),
    );
    object.insert("downloadedVideo".to_owned(), serde_json::Value::Bool(true));
    Some(value.to_string())
}

/// Keep collection membership from both devices.
///
/// A newer progress write used to replace the whole book record, so a video
/// added to a channel on the phone disappeared from that channel on the Mac.
/// Membership is a set: the side that wins the record still keeps the other's ids.
fn union_collection_ids(meta: &str, other: &str) -> Option<String> {
    let mut value: Value = serde_json::from_str(meta).ok()?;
    let object = value.as_object_mut()?;
    let other_value: Value = serde_json::from_str(other).ok()?;
    let other_ids = other_value.get("collectionIds")?.as_array()?;
    let mut ids: Vec<String> = object
        .get("collectionIds")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| item.as_str().map(str::to_owned))
                .filter(|id| !id.is_empty())
                .collect()
        })
        .unwrap_or_default();
    let mut changed = false;
    for item in other_ids {
        let Some(id) = item.as_str() else {
            continue;
        };
        if id.is_empty() || ids.iter().any(|existing| existing == id) {
            continue;
        }
        ids.push(id.to_owned());
        changed = true;
    }
    if !changed {
        return None;
    }
    object.insert(
        "collectionIds".to_owned(),
        Value::Array(ids.into_iter().map(Value::String).collect()),
    );
    Some(value.to_string())
}

fn list_media_files(dir: &Path) -> BTreeMap<String, PathBuf> {
    let mut files = BTreeMap::new();
    let Ok(read) = std::fs::read_dir(dir) else {
        return files;
    };
    for entry in read.flatten() {
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        let Some(book_id) = name.strip_suffix(".bin") else {
            continue;
        };
        if !crate::book_id::valid_book_id(book_id) {
            continue;
        }
        let path = entry.path();
        if path
            .metadata()
            .is_ok_and(|meta| meta.is_file() && meta.len() > 0)
        {
            files.insert(book_id.to_owned(), path);
        }
    }
    files
}

fn allowed_original_ext(ext: &str) -> bool {
    matches!(
        ext,
        "epub" | "mobi" | "fb2" | "azw" | "azw3" | "azw4" | "djvu" | "docx" | "doc" | "txt"
            | "md" | "html" | "rtf" | "odt" | "kfx"
    )
}

/// The cloud name of one original book file. One book, one file.
fn original_asset_name(book_id: &str, ext: &str) -> String {
    let hash = digest(book_id.as_bytes());
    format!("plip-file-v2-{}.{ext}", &hash[..32])
}

fn meta_has_original(meta: &str) -> bool {
    serde_json::from_str::<serde_json::Value>(meta)
        .ok()
        .and_then(|value| {
            value
                .get("originalAsset")
                .and_then(|item| item.as_str())
                .map(|asset| asset.starts_with("plip-file-v2-"))
        })
        .unwrap_or(false)
}

fn meta_is_pdf(meta: &str) -> bool {
    let Ok(value) = serde_json::from_str::<serde_json::Value>(meta) else {
        return false;
    };
    value.get("format").and_then(|item| item.as_str()) == Some("pdf")
}

/// The file is the book. Empty chapters mean this device has not parsed it.
fn file_is_the_book(meta: &str, pdf_asset: &Option<String>) -> bool {
    meta_has_original(meta)
        || pdf_asset.as_deref().is_some_and(|asset| !asset.is_empty())
        || meta_is_pdf(meta)
}

/// Keep chapter text when the other side only sent progress for a file-backed book.
fn fill_empty_chapters(entry: &mut Entry, source: &Entry) {
    let Some(Payload::Book { chapters, meta, pdf_asset, .. }) = entry.data.as_mut() else {
        return;
    };
    if !chapters.is_empty() || !file_is_the_book(meta, pdf_asset) {
        return;
    }
    let Some(Payload::Book {
        chapters: found, ..
    }) = source.data.as_ref()
    else {
        return;
    };
    if !found.is_empty() {
        *chapters = found.clone();
    }
}

fn list_original_files(dir: &Path) -> Vec<(String, String, PathBuf)> {
    let mut files = Vec::new();
    let Ok(read) = std::fs::read_dir(dir) else {
        return files;
    };
    for entry in read.flatten() {
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        let Some((book_id, ext)) = name.rsplit_once('.') else {
            continue;
        };
        if !crate::book_id::valid_book_id(book_id) || !allowed_original_ext(ext) {
            continue;
        }
        let path = entry.path();
        if path.is_file() {
            files.push((book_id.to_owned(), ext.to_owned(), path));
        }
    }
    files
}

type FileDigestEntry = (u64, u128, String);
type FileDigestCache = Mutex<HashMap<PathBuf, FileDigestEntry>>;

fn file_digest_cache() -> &'static FileDigestCache {
    static CACHE: OnceLock<FileDigestCache> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

pub(crate) fn file_digest(path: &Path) -> std::result::Result<String, String> {
    let mut file = File::open(path).map_err(|_| "cloudFailed".to_owned())?;
    let mut hasher = Sha256::new();
    let mut buffer = vec![0u8; 1024 * 1024];
    loop {
        let read = file.read(&mut buffer).map_err(|_| "cloudFailed".to_owned())?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(format!("{:x}", hasher.finalize()))
}

/// Compute a file's SHA-256 while reusing the cached digest when size + mtime match.
fn file_digest_cached(path: &Path) -> std::result::Result<String, String> {
    let meta = std::fs::metadata(path).map_err(|_| "cloudFailed".to_owned())?;
    let len = meta.len();
    let mtime = meta
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|span| span.as_nanos())
        .unwrap_or(0);
    if mtime > 0 {
        if let Ok(guard) = file_digest_cache().lock() {
            if let Some((cached_len, cached_mtime, cached_hash)) = guard.get(path) {
                if *cached_len == len && *cached_mtime == mtime {
                    return Ok(cached_hash.clone());
                }
            }
        }
    }
    let hash = file_digest(path)?;
    if mtime > 0 {
        if let Ok(mut guard) = file_digest_cache().lock() {
            if guard.len() >= 2048 {
                guard.clear();
            }
            guard.insert(path.to_path_buf(), (len, mtime, hash.clone()));
        }
    }
    Ok(hash)
}

/// Record which cloud file holds this book's original, without copying the bytes
/// into the record. `None` means the record already points at this file.
fn pin_original_file(meta: &str, asset: &str, hash: &str) -> Option<String> {
    let mut value: serde_json::Value = serde_json::from_str(meta).ok()?;
    let object = value.as_object_mut()?;
    if object.get("originalAsset").and_then(|item| item.as_str()) == Some(asset)
        && object.get("originalHash").and_then(|item| item.as_str()) == Some(hash)
    {
        return None;
    }
    object.insert(
        "originalAsset".to_owned(),
        serde_json::Value::String(asset.to_owned()),
    );
    object.insert(
        "originalHash".to_owned(),
        serde_json::Value::String(hash.to_owned()),
    );
    Some(value.to_string())
}

/// Upload each original book file as one cloud file.
///
/// PDF bytes still travel through their own asset. A failed file does not
/// cancel the rest of the sync.
#[allow(clippy::too_many_arguments)]
async fn upload_original_files<T: Transport>(
    transport: &T,
    target: &SyncTarget<'_>,
    namespace: &str,
    wire: &mut BookState,
    local: &Local,
    book_id: &str,
    files: &[(String, PathBuf)],
    inventory: Option<&BTreeSet<String>>,
    uploaded_this_run: &mut HashMap<String, String>,
) -> std::result::Result<(), String> {
    if local.private.contains(book_id) {
        return Ok(());
    }
    let key = format!("b:{book_id}");
    if wire.entries.get(&key).is_none_or(|entry| entry.data.is_none()) {
        return Ok(());
    }
    let existing_pinned_asset = wire
        .entries
        .get(&key)
        .and_then(|entry| match &entry.data {
            Some(Payload::Book { meta, .. }) => serde_json::from_str::<serde_json::Value>(meta).ok(),
            _ => None,
        })
        .and_then(|value| {
            value
                .get("originalAsset")
                .and_then(|item| item.as_str())
                .map(str::to_owned)
        });
    let Some((ext, path)) =
        select_canonical_original_file(book_id, files, existing_pinned_asset.as_deref())
    else {
        return Ok(());
    };
    {
        let hash = {
            let path = path.clone();
            tauri::async_runtime::spawn_blocking(move || file_digest_cached(&path))
                .await
                .map_err(|_| "cloudFailed")?
        };
        let Ok(hash) = hash else {
            return Ok(());
        };
        let asset = original_asset_name(book_id, ext);
        let recorded = wire
            .entries
            .get(&key)
            .and_then(|entry| match &entry.data {
                Some(Payload::Book { meta, .. }) => serde_json::from_str::<serde_json::Value>(meta).ok(),
                _ => None,
            })
            .and_then(|value| {
                if value.get("originalAsset").and_then(|item| item.as_str()) != Some(asset.as_str()) {
                    return None;
                }
                value.get("originalHash").and_then(|item| item.as_str()).map(str::to_owned)
            });
        let stored = match inventory_has_asset(inventory, &asset) {
            Some(found) => Some(found),
            None => transport.shard_stored(target, &asset).await.ok().flatten(),
        };
        let already = (recorded.as_deref() == Some(hash.as_str()) && stored != Some(false))
            || shard_already_uploaded(
                namespace,
                target.account,
                &asset,
                &hash,
                uploaded_this_run,
                inventory,
            );
        if !already {
            if shard_upload_backed_off(namespace, target.account, &asset, &hash) {
                return Ok(());
            }
            if transport
                .save_shard_file(target, &asset, path)
                .await
                .is_err()
            {
                record_failed_shard_upload(namespace, target.account, &asset, &hash);
                return Ok(());
            }
            clear_failed_shard_upload(namespace, target.account, &asset, &hash);
            record_uploaded_shard(
                namespace,
                target.account,
                &asset,
                &hash,
                uploaded_this_run,
            );
        }
        let stamp = now();
        let mut pinned = false;
        if let Some(Payload::Book { updated, meta, .. }) = wire
            .entries
            .get_mut(&key)
            .and_then(|entry| entry.data.as_mut())
        {
            if let Some(new_meta) = pin_original_file(meta, &asset, &hash) {
                *meta = new_meta;
                *updated = stamp as i64;
                pinned = true;
            }
        }
        if pinned {
            if let Some(entry) = wire.entries.get_mut(&key) {
                entry.revision = stamp;
            }
        }
        // The original file is the book. The library record keeps the pointer
        // and the software data, not a second copy of the chapter text.
        if let Some(Payload::Book {
            chapters,
            chapters_asset,
            chapters_hash,
            ..
        }) = wire
            .entries
            .get_mut(&key)
            .and_then(|entry| entry.data.as_mut())
        {
            chapters.clear();
            *chapters_asset = None;
            *chapters_hash = None;
        }
        let legacy_shard = book_shard_asset_name(book_id);
        if inventory_has_asset(inventory, &legacy_shard) != Some(false) {
            let _ = transport.delete_shard(target, &legacy_shard).await;
        }
    }
    Ok(())
}

/// Download original book files onto this device with bounded concurrency.
///
/// A missing file waits for the next sync. The book record is already saved.
async fn place_original_files<T: Transport + Sync>(
    transport: &T,
    target: &SyncTarget<'_>,
    state: &BookState,
    dir: &Path,
) -> std::result::Result<(), String> {
    const ORIGINAL_DOWNLOAD_CONCURRENCY: usize = 4;
    let _ = std::fs::create_dir_all(dir);
    let mut downloads: Vec<(String, String, String, PathBuf, PathBuf)> = Vec::new();
    for entry in state.entries.values() {
        let Some(Payload::Book { meta, .. }) = &entry.data else {
            continue;
        };
        let Ok(value) = serde_json::from_str::<serde_json::Value>(meta) else {
            continue;
        };
        let Some(asset) = value.get("originalAsset").and_then(|item| item.as_str()) else {
            continue;
        };
        let Some(hash) = value.get("originalHash").and_then(|item| item.as_str()) else {
            continue;
        };
        if !asset.starts_with("plip-file-v2-") || asset.contains("..") || asset.contains('/') {
            continue;
        }
        let Some(ext) = asset.rsplit_once('.').map(|(_, ext)| ext) else {
            continue;
        };
        if !allowed_original_ext(ext) || !crate::book_id::valid_book_id(&entry.book) {
            continue;
        }
        let dest = dir.join(format!("{}.{ext}", entry.book));
        let temp = dir.join(format!("{}.{ext}.partial", entry.book));
        downloads.push((entry.book.clone(), asset.to_owned(), hash.to_owned(), dest, temp));
    }
    let futs: Vec<Pin<Box<dyn Future<Output = ()> + Send + '_>>> = downloads
        .into_iter()
        .map(|(_book, asset, hash, dest, temp)| {
            Box::pin(async move {
                let already_matches = {
                    let dest_clone = dest.clone();
                    let expected = hash.clone();
                    tauri::async_runtime::spawn_blocking(move || {
                        dest_clone.is_file()
                            && file_digest_cached(&dest_clone).ok().as_deref() == Some(expected.as_str())
                    })
                    .await
                    .unwrap_or(false)
                };
                if already_matches {
                    return;
                }
                if transport
                    .fetch_shard_file(target, &asset, &temp)
                    .await
                    .ok()
                    .flatten()
                    .is_none()
                {
                    let _ = std::fs::remove_file(&temp);
                    return;
                }
                let verified = {
                    let temp_clone = temp.clone();
                    let expected = hash.clone();
                    tauri::async_runtime::spawn_blocking(move || {
                        file_digest(&temp_clone).ok().as_deref() == Some(expected.as_str())
                    })
                    .await
                    .unwrap_or(false)
                };
                if !verified {
                    let _ = std::fs::remove_file(&temp);
                    return;
                }
                if std::fs::rename(&temp, &dest).is_err() {
                    let _ = std::fs::remove_file(&temp);
                }
            }) as Pin<Box<dyn Future<Output = ()> + Send + '_>>
        })
        .collect();
    run_bounded(ORIGINAL_DOWNLOAD_CONCURRENCY, futs).await;
    Ok(())
}

/// Upload one downloaded video/audio file from `MediaArchive/{book_id}.bin`
/// without clearing the book's subtitle chapters.
#[allow(clippy::too_many_arguments)]
async fn upload_media_archive<T: Transport>(
    transport: &T,
    target: &SyncTarget<'_>,
    namespace: &str,
    wire: &mut BookState,
    local: &Local,
    book_id: &str,
    path: &Path,
    inventory: Option<&BTreeSet<String>>,
    uploaded_this_run: &mut HashMap<String, String>,
) -> std::result::Result<(), String> {
    if local.private.contains(book_id) {
        return Ok(());
    }
    let key = format!("b:{book_id}");
    if wire.entries.get(&key).is_none_or(|entry| entry.data.is_none()) {
        return Ok(());
    }
    let hash = {
        let path = path.to_path_buf();
        tauri::async_runtime::spawn_blocking(move || file_digest_cached(&path))
            .await
            .map_err(|_| "cloudFailed")?
    };
    let Ok(hash) = hash else {
        return Ok(());
    };
    let asset = media_asset_name(book_id);
    let recorded = wire
        .entries
        .get(&key)
        .and_then(|entry| match &entry.data {
            Some(Payload::Book { meta, .. }) => serde_json::from_str::<serde_json::Value>(meta).ok(),
            _ => None,
        })
        .and_then(|value| {
            if value.get("mediaAsset").and_then(|item| item.as_str()) != Some(asset.as_str()) {
                return None;
            }
            value
                .get("mediaHash")
                .and_then(|item| item.as_str())
                .map(str::to_owned)
        });
    let stored = match inventory_has_asset(inventory, &asset) {
        Some(found) => Some(found),
        None => transport.shard_stored(target, &asset).await.ok().flatten(),
    };
    let already = (recorded.as_deref() == Some(hash.as_str()) && stored != Some(false))
        || shard_already_uploaded(
            namespace,
            target.account,
            &asset,
            &hash,
            uploaded_this_run,
            inventory,
        );
    if !already {
        if shard_upload_backed_off(namespace, target.account, &asset, &hash) {
            return Ok(());
        }
        if transport
            .save_shard_file(target, &asset, path)
            .await
            .is_err()
        {
            record_failed_shard_upload(namespace, target.account, &asset, &hash);
            return Ok(());
        }
        clear_failed_shard_upload(namespace, target.account, &asset, &hash);
        record_uploaded_shard(
            namespace,
            target.account,
            &asset,
            &hash,
            uploaded_this_run,
        );
    }
    let stamp = now();
    let mut pinned = false;
    if let Some(Payload::Book { updated, meta, .. }) = wire
        .entries
        .get_mut(&key)
        .and_then(|entry| entry.data.as_mut())
    {
        if let Some(new_meta) = pin_media_file(meta, &asset, &hash) {
            *meta = new_meta;
            *updated = stamp as i64;
            pinned = true;
        }
    }
    if pinned {
        if let Some(entry) = wire.entries.get_mut(&key) {
            entry.revision = stamp;
        }
    }
    Ok(())
}

/// Download pinned `MediaArchive/{book_id}.bin` files onto this device with
/// bounded streaming concurrency so large videos never sit in RAM.
async fn place_media_archives<T: Transport + Sync>(
    transport: &T,
    target: &SyncTarget<'_>,
    state: &BookState,
    dir: &Path,
) -> std::result::Result<(), String> {
    const MEDIA_DOWNLOAD_CONCURRENCY: usize = 2;
    let _ = std::fs::create_dir_all(dir);
    let mut downloads: Vec<(String, String, PathBuf, PathBuf)> = Vec::new();
    for entry in state.entries.values() {
        let Some(Payload::Book { meta, .. }) = &entry.data else {
            continue;
        };
        let Ok(value) = serde_json::from_str::<serde_json::Value>(meta) else {
            continue;
        };
        let Some(asset) = value.get("mediaAsset").and_then(|item| item.as_str()) else {
            continue;
        };
        let Some(hash) = value.get("mediaHash").and_then(|item| item.as_str()) else {
            continue;
        };
        if !crate::book_id::valid_book_id(&entry.book)
            || asset != media_asset_name(&entry.book)
            || asset.contains("..")
            || asset.contains('/')
        {
            continue;
        }
        let dest = dir.join(format!("{}.bin", entry.book));
        let temp = dir.join(format!("{}.bin.partial", entry.book));
        downloads.push((asset.to_owned(), hash.to_owned(), dest, temp));
    }
    let futs: Vec<Pin<Box<dyn Future<Output = ()> + Send + '_>>> = downloads
        .into_iter()
        .map(|(asset, hash, dest, temp)| {
            Box::pin(async move {
                let already_matches = {
                    let dest_clone = dest.clone();
                    let expected = hash.clone();
                    tauri::async_runtime::spawn_blocking(move || {
                        dest_clone.is_file()
                            && file_digest_cached(&dest_clone).ok().as_deref() == Some(expected.as_str())
                    })
                    .await
                    .unwrap_or(false)
                };
                if already_matches {
                    return;
                }
                if transport
                    .fetch_shard_file(target, &asset, &temp)
                    .await
                    .ok()
                    .flatten()
                    .is_none()
                {
                    let _ = std::fs::remove_file(&temp);
                    return;
                }
                let verified = {
                    let temp_clone = temp.clone();
                    let expected = hash.clone();
                    tauri::async_runtime::spawn_blocking(move || {
                        file_digest(&temp_clone).ok().as_deref() == Some(expected.as_str())
                    })
                    .await
                    .unwrap_or(false)
                };
                if !verified {
                    let _ = std::fs::remove_file(&temp);
                    return;
                }
                if std::fs::rename(&temp, &dest).is_err() {
                    let _ = std::fs::remove_file(&temp);
                }
            }) as Pin<Box<dyn Future<Output = ()> + Send + '_>>
        })
        .collect();
    run_bounded(MEDIA_DOWNLOAD_CONCURRENCY, futs).await;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn upload_original_pdfs<T: Transport>(
    transport: &T,
    target: &SyncTarget<'_>,
    namespace: &str,
    db: &crate::db::DbState,
    wire_merged: &mut BookState,
    local: &Local,
    remote_pdf_hashes: &BTreeMap<String, String>,
    inventory: Option<&BTreeSet<String>>,
    uploaded_this_run: &mut HashMap<String, String>,
) -> std::result::Result<(), String> {
    if local.pdf_books.is_empty() {
        return Ok(());
    }
    // A private book never leaves the device, so its PDF never reaches the
    // cloud either.
    for book_id in local.pdf_books.iter() {
        if local.private.contains(book_id) {
            continue;
        }
        if wire_merged
            .entries
            .get(&format!("b:{book_id}"))
            .is_none_or(|entry| entry.data.is_none())
        {
            continue;
        }
        let asset = pdf_shard_asset_name(book_id);
        // The hash decides who wins: the local file is the authoritative one,
        // and the cloud is only asked to store it when it holds different
        // bytes.
        let hash = {
            let db_arc = std::sync::Arc::clone(&db.0);
            let read_id = book_id.clone();
            tauri::async_runtime::spawn_blocking(move || {
                let conn = db_arc.lock().map_err(|_| "cloudDatabase")?;
                crate::db::original_pdf_digest(&conn, &read_id)
            })
            .await
            .map_err(|_| "cloudFailed")??
        };
        let Some(hash) = hash else {
            continue;
        };
        if remote_pdf_hashes.get(book_id).map(String::as_str) != Some(hash.as_str())
            && !shard_already_uploaded(
                namespace,
                target.account,
                &asset,
                &hash,
                uploaded_this_run,
                inventory,
            )
        {
            if shard_upload_backed_off(namespace, target.account, &asset, &hash) {
                continue;
            }
            let size = {
                let db_arc = std::sync::Arc::clone(&db.0);
                let read_id = book_id.clone();
                tauri::async_runtime::spawn_blocking(move || {
                    let conn = db_arc.lock().map_err(|_| "cloudDatabase")?;
                    crate::db::original_pdf_size(&conn, &read_id)
                })
                .await
                .map_err(|_| "cloudFailed")??
            };
            let Some(size) = size else {
                continue;
            };
            if size == 0 {
                continue;
            }
            // The reader holds the database lock while it serves a chunk, so
            // the PDF never has to fit in the device's memory.
            let db_arc = std::sync::Arc::clone(&db.0);
            let read_id = book_id.clone();
            let reader = move |offset: usize, length: usize| -> std::result::Result<Vec<u8>, String> {
                let conn = db_arc.lock().map_err(|_| "cloudDatabase".to_owned())?;
                crate::db::read_original_pdf_chunk(&conn, &read_id, offset, length)
                    .map_err(|error| error.to_owned())?
                    .ok_or_else(|| "cloudDatabase".to_owned())
            };
            // The file can go up on the next sync. A failed upload must not
            // stop the rest of the library from landing on this device.
            if transport
                .save_shard_reader(target, &asset, size, &reader)
                .await
                .is_err()
            {
                record_failed_shard_upload(namespace, target.account, &asset, &hash);
                continue;
            }
            clear_failed_shard_upload(namespace, target.account, &asset, &hash);
            record_uploaded_shard(
                namespace,
                target.account,
                &asset,
                &hash,
                uploaded_this_run,
            );
        }
        if let Some(Payload::Book {
            pdf_asset, pdf_hash, ..
        }) = wire_merged
            .entries
            .get_mut(&format!("b:{book_id}"))
            .and_then(|entry| entry.data.as_mut())
        {
            *pdf_asset = Some(asset);
            *pdf_hash = Some(hash);
        }
    }
    Ok(())
}

/// Write the original PDFs referenced by the merged book records onto the device.
///
/// A PDF book can land in the library on a device that has never seen the
/// file itself. The asset whose digest the record names is downloaded when
/// the device does not hold the same bytes yet. A missing download only
/// delays the file — the next sync tries again.
async fn place_original_pdfs<T: Transport>(
    transport: &T,
    target: &SyncTarget<'_>,
    db: &crate::db::DbState,
    merged: &BookState,
    pdf_refs: &BTreeMap<String, (String, String)>,
) -> std::result::Result<(), String> {
    for (book_id, (asset, hash)) in pdf_refs {
        // The device already holds these bytes: nothing has to travel.
        let already_local = {
            let db_arc = std::sync::Arc::clone(&db.0);
            let read_id = book_id.clone();
            tauri::async_runtime::spawn_blocking(move || {
                let conn = db_arc.lock().map_err(|_| "cloudDatabase")?;
                crate::db::original_pdf_digest(&conn, &read_id)
            })
            .await
            .map_err(|_| "cloudFailed")??
            == Some(hash.clone())
        };
        if already_local {
            continue;
        }
        // A download that fails only delays this file. The book record is
        // already saved, and the next sync tries the file again.
        let Ok(Some(bytes)) = transport.fetch_shard(target, asset).await else {
            continue;
        };
        if digest(&bytes) != *hash {
            continue;
        }
        // The book has to exist on this device before the file can join it.
        let exists = merged
            .entries
            .get(&format!("b:{book_id}"))
            .is_some_and(|entry| entry.data.is_some());
        if !exists {
            continue;
        }
        let db_arc = std::sync::Arc::clone(&db.0);
        let write_id = book_id.clone();
        tauri::async_runtime::spawn_blocking(move || {
            let mut conn = db_arc.lock().map_err(|_| "cloudDatabase".to_owned())?;
            let tx = conn.transaction().map_err(|_| "cloudDatabase".to_owned())?;
            crate::db::store_original_pdf_blob(&tx, &write_id, &bytes)
                .map_err(|_| "cloudDatabase".to_owned())?;
            tx.commit().map_err(|_| "cloudDatabase".to_owned())
        })
        .await
        .map_err(|_| "cloudFailed")??;
    }
    Ok(())
}
