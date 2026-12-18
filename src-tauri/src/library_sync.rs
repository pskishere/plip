//! The library sync core.
//!
//! One snapshot format and one merge rule, several clouds: Google Drive and
//! Dropbox, on every platform the app runs on. The core produces the
//! snapshot out of the local library, merges it with the one the cloud holds
//! and writes the result back into the local library; a transport only moves
//! bytes.
//!
//! The Drive and Dropbox transports live in `crate::cloud_library`.

use crate::db::{delete_book, DailyReading};
use flate2::{read::GzDecoder, write::GzEncoder, Compression};
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs::File,
    io::{Read, Write},
    path::Path,
    path::PathBuf,
};

const MAX_ASSET: u64 = 128 * 1024 * 1024;
const MAX_JSON: u64 = 128 * 1024 * 1024;
/// The size of one externalized shard.
///
/// The shards travel as parts on the cloud, so they are not bound by the
/// size a single upload accepts.
const MAX_SHARD: u64 = 2 * 1024 * 1024 * 1024;
/// Books whose serialized chapter bodies reach this size are stored in their
/// own gzipped cloud shard (`plip-book-v1-<hash>.json.gz`) instead of bloating
/// the main library snapshot on every reading-progress sync.
const INLINE_CHAPTER_THRESHOLD: usize = 32 * 1024;
/// Per-book translations reaching this size are externalized to their own
/// gzipped cloud shard (`plip-trans-v1-<hash>.json.gz`).
const INLINE_TRANSLATION_THRESHOLD: usize = 16 * 1024;
const GLOBAL_AGENT_CHAT_KEY: &str = "__global_agent__";
const AGENT_CONVERSATIONS_KEY: &str = "plip.reader.agent-conversations.v1";
const DESKTOP_COMPUTE_JOBS_KEY: &str = "desktop_compute_jobs_v1";
const DEVICE_BUS_SECRET_KEY: &str = "device_bus_secret_v1";
const CLOUD_SYNC_API_KEYS_KEY: &str = "cloud_sync_api_keys_v1";
const SYNCED_KV_SETTINGS: &[&str] = &[
    "reader_settings",
    "ai_settings",
    "tts_settings",
    "default_translation_preferences_v1",
    AGENT_CONVERSATIONS_KEY,
    DESKTOP_COMPUTE_JOBS_KEY,
    DEVICE_BUS_SECRET_KEY,
];

type Result<T> = std::result::Result<T, &'static str>;
type Entries = BTreeMap<String, Entry>;
type BookScopedEntries = BTreeMap<String, BookScopedEntry>;
type SettingEntries = BTreeMap<String, SettingEntry>;
type Days = BTreeMap<String, u64>;
type Reading = BTreeMap<String, Days>;

/// What a cloud answers when somebody else wrote to it in the meantime.
///
/// The core takes it as a signal to merge again instead of giving up.
pub(crate) const CONFLICT: &str = "cloudConflict";

/// The library a sync run works with.
pub(crate) struct SyncTarget<'a> {
    /// The cloud account the library belongs to.
    pub account: &'a str,
    /// The reading-stats key that names this library.
    pub stats: &'a str,
    /// Whether this device may publish translations to the cloud.
    ///
    /// Phones treat their own translations as temporary reading aid only;
    /// the desktop is the device that produces the authoritative whole-book
    /// translations. A phone still receives translations from the cloud and
    /// keeps its own locally, it just never uploads them.
    pub publish_translations: bool,
}

impl<'a> SyncTarget<'a> {
    /// A target that publishes everything, the historical default.
    pub fn new(account: &'a str, stats: &'a str) -> Self {
        Self {
            account,
            stats,
            publish_translations: true,
        }
    }
}

/// What a cloud has to offer to keep the library in it.
///
/// The core hands the transport a path to download into and a path to upload
/// from, and the transport answers with the version of the asset it stored.
/// The core keeps that version, so the next run can tell whether the cloud
/// changed since the last one.
pub(crate) trait Transport {
    /// The version of the stored asset, empty when there is none yet.
    async fn version(
        &self,
        target: &SyncTarget<'_>,
        path: &Path,
    ) -> std::result::Result<String, String>;

    /// Download the asset into `path` and answer with its version.
    async fn fetch(
        &self,
        target: &SyncTarget<'_>,
        path: &Path,
    ) -> std::result::Result<String, String>;

    /// Store the asset at `path` and answer with its new version.
    ///
    /// `version` is the version the asset was read at. A cloud that finds a
    /// newer one answers with [`CONFLICT`].
    async fn save(
        &self,
        target: &SyncTarget<'_>,
        path: &Path,
        version: Option<&str>,
    ) -> std::result::Result<String, String>;

    /// Download an externalized shard asset (`plip-book-v1-*` / `plip-trans-v1-*`).
    async fn fetch_shard(
        &self,
        _target: &SyncTarget<'_>,
        _asset_name: &str,
    ) -> std::result::Result<Option<Vec<u8>>, String> {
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
struct SettingEntry {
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
        /// The file itself is far too large for the wire snapshot, so the
        /// record only pins the asset and its content address.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pdf_asset: Option<String>,
        /// The digest of the original PDF, so both devices can tell whether
        /// they already hold the same bytes.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pdf_hash: Option<String>,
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
    id: String,
    #[serde(default)]
    is_private: bool,
    #[serde(default)]
    local_comic_archive: bool,
    total_chapters: usize,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ChildMeta {
    id: String,
    book_id: String,
    #[serde(default)]
    created_at: u64,
    #[serde(default)]
    updated_at: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ChapterMeta {
    id: String,
    book_id: String,
    index: i64,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
struct Snapshot {
    version: u8,
    entries: Entries,
    reading: Reading,
    #[serde(default)]
    translations: BookScopedEntries,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    translation_shards: BTreeMap<String, TranslationShardRef>,
    #[serde(default)]
    ai_chats: BookScopedEntries,
    #[serde(default)]
    settings: SettingEntries,
}

impl Default for Snapshot {
    fn default() -> Self {
        Self {
            version: 1,
            entries: Entries::new(),
            reading: Reading::new(),
            translations: BookScopedEntries::new(),
            translation_shards: BTreeMap::new(),
            ai_chats: BookScopedEntries::new(),
            settings: SettingEntries::new(),
        }
    }
}

#[derive(Clone, Default, Deserialize, Serialize)]
pub(crate) struct Baseline {
    fingerprints: BTreeMap<String, String>,
    #[serde(default)]
    translation_fingerprints: BTreeMap<String, String>,
    #[serde(default)]
    ai_chat_fingerprints: BTreeMap<String, String>,
    #[serde(default)]
    setting_fingerprints: BTreeMap<String, String>,
    private_books: BTreeSet<String>,
    applied_seconds: Days,
    device_seconds: Days,
    pub last_sync: Option<u64>,
    #[serde(default)]
    cloud_version: Option<String>,
}

#[derive(Debug, Default, PartialEq, Clone)]
struct Local {
    entries: Entries,
    translations: BookScopedEntries,
    ai_chats: BookScopedEntries,
    settings: SettingEntries,
    private: BTreeSet<String>,
    archive_books: BTreeSet<String>,
    incomplete: BTreeSet<String>,
    days: Days,
    /// The books whose original PDF this device holds.
    pdf_books: BTreeSet<String>,
}

fn now() -> u64 {
    crate::oauth_common::now_millis()
}

fn digest(data: impl AsRef<[u8]>) -> String {
    format!("{:x}", Sha256::digest(data))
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

/// The key the baseline of one library in one cloud is stored under.
///
/// Every cloud keeps a baseline of its own, so switching clouds starts from
/// a clean slate instead of comparing against another cloud's fingerprints.
pub(crate) fn baseline_key(namespace: &str, stats: &str, cloud_user: &str) -> String {
    format!("{namespace}:baseline:{stats}:{}", digest(cloud_user))
}

fn parse_translation_book_id(key: &str) -> Option<&str> {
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

fn strip_ai_api_keys(raw: &str) -> String {
    let Ok(mut val) = serde_json::from_str::<Value>(raw) else {
        return raw.to_owned();
    };
    if let Some(obj) = val.as_object_mut() {
        obj.remove("apiKey");
        obj.remove("embeddingApiKey");
    }
    serde_json::to_string(&val).unwrap_or_else(|_| raw.to_owned())
}

fn preserve_local_ai_api_keys(incoming: &str, existing_local: Option<&str>) -> String {
    let (Ok(mut next), Some(local_raw)) = (serde_json::from_str::<Value>(incoming), existing_local) else {
        return incoming.to_owned();
    };
    let Ok(local_val) = serde_json::from_str::<Value>(local_raw) else {
        return incoming.to_owned();
    };
    if let (Some(next_obj), Some(local_obj)) = (next.as_object_mut(), local_val.as_object()) {
        for field in ["apiKey", "embeddingApiKey"] {
            let incoming_empty = next_obj
                .get(field)
                .and_then(Value::as_str)
                .map(|s| s.trim().is_empty())
                .unwrap_or(true);
            if incoming_empty {
                if let Some(local_secret) = local_obj.get(field).and_then(Value::as_str) {
                    if !local_secret.trim().is_empty() {
                        next_obj.insert(field.to_owned(), Value::String(local_secret.to_owned()));
                    }
                }
            }
        }
    }
    serde_json::to_string(&next).unwrap_or_else(|_| incoming.to_owned())
}

fn is_allowed_setting_key(key: &str) -> bool {
    key == GLOBAL_AGENT_CHAT_KEY || SYNCED_KV_SETTINGS.contains(&key)
}

fn load_local(conn: &Connection, stats: &str) -> Result<Local> {
    let days = read_kv::<Vec<DailyReading>>(conn, stats)?
        .unwrap_or_default()
        .into_iter()
        .map(|day| (day.date, day.seconds))
        .collect();
    let mut local = Local {
        days,
        ..Local::default()
    };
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
    let mut books = conn
        .prepare_cached("SELECT id, updated_at, data FROM books")
        .map_err(database_error)?;
    let mut chapters = conn
        .prepare_cached(
            "SELECT id, chapter_index, data FROM chapters WHERE book_id = ?1 ORDER BY chapter_index, id",
        )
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
        // The chapter records reference pages in a device-local comic
        // archive. The record now travels with its ZIP shard, so the
        // chapter bodies stay on the device and the entry carries the flag.
        let archive = parsed
            .local_comic_archive
            .then(|| local.archive_books.insert(id.clone()));
        if parsed.is_private {
            local.private.insert(id);
            continue;
        }
        let rows = chapters
            .query_map([&id], |row| {
                Ok(Chapter {
                    id: row.get(0)?,
                    index: row.get(1)?,
                    json: row.get(2)?,
                })
            })
            .map_err(database_error)?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(database_error)?;
        if parsed.total_chapters != rows.len() {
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
                    chapters: rows,
                    chapters_asset: None,
                    chapters_hash: None,
                    pdf_asset: None,
                    pdf_hash: None,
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
    // Use an exact ASCII range scan instead of LIKE so SQLite uses the PRIMARY KEY index.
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
    // Load per-book AI chats and legacy global agent chat from ai_chats
    {
        let mut stmt = conn
            .prepare_cached("SELECT book_id, data FROM ai_chats")
            .map_err(database_error)?;
        let rows = stmt
            .query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(database_error)?;
        for row in rows {
            let (book_id, data) = row.map_err(database_error)?;
            let revision = json_revision_hint(&data);
            if book_id == GLOBAL_AGENT_CHAT_KEY {
                local.settings.insert(
                    GLOBAL_AGENT_CHAT_KEY.to_owned(),
                    SettingEntry {
                        revision,
                        value: Some(data),
                    },
                );
                continue;
            }
            book_key.clear();
            book_key.push_str("b:");
            book_key.push_str(&book_id);
            if !local.entries.contains_key(&book_key) {
                continue;
            }
            local.ai_chats.insert(
                book_id.clone(),
                BookScopedEntry {
                    book: book_id,
                    revision,
                    value: Some(data),
                },
            );
        }
    }
    // Load synced global settings & agent conversations from kv
    let sync_api_keys = read_kv::<bool>(conn, CLOUD_SYNC_API_KEYS_KEY)?.unwrap_or(false);
    for &setting_key in SYNCED_KV_SETTINGS {
        let value: Option<String> = conn
            .query_row("SELECT value FROM kv WHERE key = ?1", [setting_key], |row| {
                row.get(0)
            })
            .optional()
            .map_err(database_error)?;
        if let Some(raw_value) = value {
            let value = if setting_key == "ai_settings" && !sync_api_keys {
                strip_ai_api_keys(&raw_value)
            } else {
                raw_value
            };
            let revision = json_revision_hint(&value);
            local.settings.insert(
                setting_key.to_owned(),
                SettingEntry {
                    revision,
                    value: Some(value),
                },
            );
        }
    }
    Ok(local)
}

fn fingerprint(entry: &Entry) -> Result<String> {
    Ok(digest(serde_json::to_vec(&entry.data).map_err(invalid)?))
}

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
            let replace = match &prev {
                Some((prev_ts, prev_state)) => {
                    ts > *prev_ts || (prev_state == "cancelled" && status_of(job) != "cancelled")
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
    let mut jobs: Vec<(u64, Value)> = by_id.into_values().collect();
    jobs.sort_by(|a, b| b.0.cmp(&a.0));
    jobs.truncate(50);
    let merged = serde_json::json!({
        "updatedAt": max_updated,
        "jobs": jobs.into_iter().map(|(_, v)| v).collect::<Vec<_>>(),
    });
    serde_json::to_string(&merged).ok()
}

/// Deterministically pick one `device_bus_secret_v1` when two devices
/// independently generated secrets before their first cloud sync.
fn merge_device_bus_secret_json(a: &str, b: &str) -> Option<String> {
    let parse = |raw: &str| -> Option<(u64, String, Value)> {
        let val = serde_json::from_str::<Value>(raw).ok()?;
        let secret = val.get("secret")?.as_str()?.trim();
        if secret.len() < 16 {
            return None;
        }
        let created = val.get("createdAt").and_then(Value::as_u64).unwrap_or(u64::MAX);
        Some((created, secret.to_owned(), val))
    };
    match (parse(a), parse(b)) {
        (Some(left), Some(right)) => {
            let winner = if (left.0, &left.1) <= (right.0, &right.1) {
                left.2
            } else {
                right.2
            };
            serde_json::to_string(&winner).ok()
        }
        (Some(left), None) => serde_json::to_string(&left.2).ok(),
        (None, Some(right)) => serde_json::to_string(&right.2).ok(),
        (None, None) => None,
    }
}

fn merge_settings(
    remote: &SettingEntries,
    local_map: &SettingEntries,
    base_fingerprints: &BTreeMap<String, String>,
    revision: u64,
) -> Result<SettingEntries> {
    let mut merged = remote.clone();
    for (key, entry) in local_map {
        let mut candidate = entry.clone();
        if let Some(previous) = base_fingerprints.get(key) {
            if merged.get(key).is_some_and(|other| other.value.is_none()) {
                continue;
            }
            if merged.contains_key(key) && previous == &value_fingerprint(&entry.value)? {
                continue;
            }
            candidate.revision = revision;
        }
        if key == DEVICE_BUS_SECRET_KEY {
            if let (Some(other_val), Some(local_val)) = (
                merged.get(key).and_then(|o| o.value.as_deref()),
                candidate.value.as_deref(),
            ) {
                if let Some(chosen) = merge_device_bus_secret_json(other_val, local_val) {
                    let rev = merged
                        .get(key)
                        .map(|o| o.revision.max(candidate.revision))
                        .unwrap_or(candidate.revision);
                    merged.insert(
                        key.clone(),
                        SettingEntry {
                            revision: rev,
                            value: Some(chosen),
                        },
                    );
                    continue;
                }
            }
        }
        if key == DESKTOP_COMPUTE_JOBS_KEY {
            if let (Some(other_val), Some(local_val)) = (
                merged.get(key).and_then(|o| o.value.as_deref()),
                candidate.value.as_deref(),
            ) {
                if let Some(combined) = merge_desktop_compute_jobs_json(other_val, local_val) {
                    let rev = merged
                        .get(key)
                        .map_or(candidate.revision, |o| o.revision.max(candidate.revision));
                    merged.insert(
                        key.clone(),
                        SettingEntry {
                            revision: rev,
                            value: Some(combined),
                        },
                    );
                    continue;
                }
            }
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
        if entry.value.is_none() {
            continue;
        }
        if base_fingerprints.contains_key(key) && !local_map.contains_key(key) {
            entry.value = None;
            entry.revision = revision;
        }
    }
    Ok(merged)
}

fn merge(remote: &Snapshot, local: &Local, base: &Baseline, device: &str, publish_translations: bool) -> Result<Snapshot> {
    let newest = remote
        .entries
        .values()
        .map(|entry| entry.revision)
        .chain(remote.translations.values().map(|e| e.revision))
        .chain(remote.ai_chats.values().map(|e| e.revision))
        .chain(remote.settings.values().map(|e| e.revision))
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
            entries.insert(key.clone(), candidate);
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
    let ai_chats = merge_book_scoped(
        &remote.ai_chats,
        &local.ai_chats,
        true,
        &base.ai_chat_fingerprints,
        &base.private_books,
        local,
        &live,
        revision,
    )?;
    let settings = merge_settings(
        &remote.settings,
        &local.settings,
        &base.setting_fingerprints,
        revision,
    )?;
    let mut reading = remote.reading.clone();
    for (date, local_seconds) in &local.days {
        let delta = local_seconds.saturating_sub(*base.applied_seconds.get(date).unwrap_or(&0));
        let device_seconds = base
            .device_seconds
            .get(date)
            .copied()
            .unwrap_or(0)
            .saturating_add(delta);
        let seconds = reading
            .entry(date.clone())
            .or_default()
            .entry(device.to_owned())
            .or_default();
        *seconds = (*seconds).max(device_seconds);
    }
    Ok(Snapshot {
        version: 1,
        entries,
        reading,
        translations,
        translation_shards: BTreeMap::new(),
        ai_chats,
        settings,
    })
}

fn validate(snapshot: &Snapshot) -> Result<()> {
    if snapshot.version != 1
        || snapshot
            .reading
            .keys()
            .any(|day| !crate::db::valid_reading_date(day))
    {
        return Err("cloudInvalid");
    }
    for (key, entry) in &snapshot.entries {
        let Some((kind, id)) = key.split_once(':') else {
            return Err("cloudInvalid");
        };
        if entry.book.is_empty()
            || id.is_empty()
            || !matches!(kind, "b" | "a" | "m")
            || (kind == "b" && entry.book != id)
        {
            return Err("cloudInvalid");
        }
        let valid = match (kind, &entry.data) {
            (_, None) => true,
            ("b", Some(Payload::Book { meta, chapters, chapters_asset, chapters_hash, pdf_asset, pdf_hash, .. })) => {
                let meta: BookMeta = serde_json::from_str(meta).map_err(invalid)?;
                // The original PDF's pin is only valid when it names the asset
                // this app writes and carries the digest of its bytes.
                let pdf_ok = match (pdf_asset.as_deref(), pdf_hash.as_deref()) {
                    (None, None) => true,
                    (Some(asset), Some(hash)) => {
                        asset.starts_with("plip-pdf-v1-") && !hash.is_empty()
                    }
                    _ => false,
                };
                if !pdf_ok {
                    return Err("cloudInvalid");
                }
                let mut ids = BTreeSet::new();
                let mut indexes = BTreeSet::new();
                let externalized = chapters.is_empty()
                    && chapters_asset
                        .as_deref()
                        .is_some_and(|a| {
                            a.starts_with("plip-book-v1-")
                                || a.starts_with("plip-comic-v1-")
                        })
                    && chapters_hash
                        .as_deref()
                        .is_some_and(|h| !h.is_empty());
                let inline_ok = meta.total_chapters == chapters.len()
                    && chapters.iter().all(|c| {
                        ids.insert(&c.id)
                            && indexes.insert(c.index)
                            && serde_json::from_str::<ChapterMeta>(&c.json).is_ok_and(|m| {
                                m.id == c.id && m.book_id == id && m.index == c.index
                            })
                    });
                meta.id == id
                    && !meta.is_private
                    && (externalized || inline_ok)
            }
            ("a", Some(Payload::Annotation { json })) | ("m", Some(Payload::Bookmark { json })) => {
                let meta: ChildMeta = serde_json::from_str(json).map_err(invalid)?;
                meta.id == id && meta.book_id == entry.book
            }
            _ => false,
        };
        if !valid {
            return Err("cloudInvalid");
        }
    }
    for (key, entry) in &snapshot.translations {
        let Some(book) = parse_translation_book_id(key) else {
            return Err("cloudInvalid");
        };
        if entry.book != book {
            return Err("cloudInvalid");
        }
        if let Some(value) = &entry.value {
            serde_json::from_str::<Value>(value).map_err(invalid)?;
        }
    }
    for (book_id, shard) in &snapshot.translation_shards {
        if book_id.is_empty()
            || !shard.asset.starts_with("plip-trans-v1-")
            || shard.hash.is_empty()
        {
            return Err("cloudInvalid");
        }
    }
    for (key, entry) in &snapshot.ai_chats {
        if key.is_empty() || entry.book != *key {
            return Err("cloudInvalid");
        }
        if let Some(value) = &entry.value {
            let parsed: Value = serde_json::from_str(value).map_err(invalid)?;
            if !parsed.is_array() {
                return Err("cloudInvalid");
            }
        }
    }
    for (key, entry) in &snapshot.settings {
        if !is_allowed_setting_key(key) {
            return Err("cloudInvalid");
        }
        if let Some(value) = &entry.value {
            serde_json::from_str::<Value>(value).map_err(invalid)?;
        }
    }
    Ok(())
}

fn book_shard_asset_name(book_id: &str) -> String {
    let hash = digest(book_id.as_bytes());
    format!("plip-book-v1-{}.json.gz", &hash[..32])
}

fn translation_shard_asset_name(book_id: &str) -> String {
    let hash = digest(book_id.as_bytes());
    format!("plip-trans-v1-{}.json.gz", &hash[..32])
}
/// The name of the cloud asset that holds one book's comic archive.
///
/// The ZIP is already compressed, so the shard carries the raw bytes and the
/// book ID's digest pins the name — the same content address the record
/// itself carries.
fn comic_shard_asset_name(book_id: &str) -> String {
    let hash = digest(book_id.as_bytes());
    format!("plip-comic-v1-{}.zip", &hash[..32])
}

/// The name of the cloud asset that holds one book's original PDF.
///
/// The PDF is content-addressed by the digest of its bytes, so the name pins
/// exactly which file the record refers to.
fn pdf_shard_asset_name(book_id: &str) -> String {
    let hash = digest(book_id.as_bytes());
    format!("plip-pdf-v1-{}.pdf", &hash[..32])
}

/// The size above which a comic archive is split into parts on the cloud.
///
/// The clouds refuse a single upload of that size, so the archive travels as
/// several parts; the local file itself has no such limit.
const MAX_COMIC_ARCHIVE_BYTES: u64 = 2 * 1024 * 1024 * 1024;

/// The hash of one device-local comic archive, read in pieces.
///
/// The archive can be much larger than the memory of the device, so the
/// digest is computed over the file instead of over the bytes of the file.
fn local_comic_archive_digest(
    dir: &Path,
    book_id: &str,
) -> std::result::Result<Option<String>, &'static str> {
    if !crate::book_id::valid_book_id(book_id) {
        return Ok(None);
    }
    let path = dir.join(format!("{book_id}.zip"));
    let mut file = match File::open(&path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("cloudFailed"),
    };
    if file.metadata().map_err(|_| "cloudFailed")?.len() > MAX_COMIC_ARCHIVE_BYTES {
        return Err("cloudTooLarge");
    }
    let mut hasher = Sha256::new();
    let mut buffer = vec![0u8; 1024 * 1024];
    loop {
        let read = file
            .read(&mut buffer)
            .map_err(|_| "cloudFailed")?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(Some(format!("{:x}", hasher.finalize())))
}

/// The book ids of every comic archive ZIP sitting in the directory.
///
/// Used alongside the local records so a ZIP whose record is gone - the
/// book was deleted on this device or on another one - still gets seen.
fn list_local_comic_archives(dir: &Path) -> BTreeSet<String> {
    let mut ids = BTreeSet::new();
    let Ok(read) = std::fs::read_dir(dir) else {
        return ids;
    };
    for entry in read.flatten() {
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        let Some(book_id) = name.strip_suffix(".zip") else {
            continue;
        };
        if crate::book_id::valid_book_id(book_id) {
            ids.insert(book_id.to_owned());
        }
    }
    ids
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
    remote: &mut Snapshot,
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
        // fetched by the placement step, not while the snapshot is read.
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
            return Err("cloudInvalid".to_owned());
        };
        let shard: BookContentShard = decode_gzip_json(&shard_bytes)?;
        if shard.version != 1 || shard.book_id != entry.book {
            return Err("cloudInvalid".to_owned());
        }
        *chapters = shard.chapters;
    }

    let shards = std::mem::take(&mut remote.translation_shards);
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

    Ok((remote_book_hashes, remote_trans_hashes, remote_pdf_hashes))
}

/// Externalize heavy chapter bodies and whole-book translations out of the
/// wire snapshot so everyday syncs transfer only lightweight metadata, notes,
/// reading progress, and job state. Only uploads shards whose content hash
/// actually changed, and deletes orphaned shards for tombstoned books.
async fn externalize_snapshot_shards<T: Transport>(
    transport: &T,
    target: &SyncTarget<'_>,
    merged: &mut Snapshot,
    remote_book_hashes: &BTreeMap<String, String>,
    remote_trans_hashes: &BTreeMap<String, String>,
    remote_pdf_hashes: &BTreeMap<String, String>,
    chapter_threshold: usize,
    translation_threshold: usize,
) -> std::result::Result<Snapshot, String> {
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
                    // The comic archive shard was placed by `sync_with`;
                    // the pages belong to the ZIP, not to the chapter
                    // records, so no inline externalization applies.
                    continue;
                }
                if chapters_serialized_len(chapters) >= chapter_threshold {
                    let hash = chapters_hash(chapters)?;
                    let asset = book_shard_asset_name(&entry.book);
                    if remote_book_hashes.get(&entry.book) != Some(&hash) {
                        let shard = BookContentShard {
                            version: 1,
                            book_id: entry.book.clone(),
                            content_hash: hash.clone(),
                            chapters: chapters.clone(),
                        };
                        let gz = encode_gzip_json(&shard)?;
                        transport.save_shard(target, &asset, gz).await?;
                    }
                    chapters.clear();
                    *chapters_asset = Some(asset);
                    *out_hash = Some(hash);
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
        if translations_group_len(&group) >= translation_threshold {
            let hash = translations_group_hash(&group)?;
            let asset = translation_shard_asset_name(&book_id);
            let max_rev = group.values().map(|e| e.revision).max().unwrap_or(1);
            if remote_trans_hashes.get(&book_id) != Some(&hash) {
                let shard = BookTranslationsShard {
                    version: 1,
                    book_id: book_id.clone(),
                    translations_hash: hash.clone(),
                    translations: group,
                };
                let gz = encode_gzip_json(&shard)?;
                transport.save_shard(target, &asset, gz).await?;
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
            let _ = transport
                .delete_shard(target, &book_shard_asset_name(&book_id))
                .await;
        }
        if remote_trans_hashes.contains_key(&book_id) {
            let _ = transport
                .delete_shard(target, &translation_shard_asset_name(&book_id))
                .await;
        }
        // The original PDF goes with the book it belongs to.
        if remote_pdf_hashes.contains_key(&book_id) {
            let _ = transport
                .delete_shard(target, &pdf_shard_asset_name(&book_id))
                .await;
        }
    }

    Ok(wire)
}

fn read_asset(path: &Path) -> Result<Snapshot> {
    let input = File::open(path).map_err(|_| "cloudInvalid")?;
    if input.metadata().map_err(|_| "cloudInvalid")?.len() > MAX_ASSET {
        return Err("cloudTooLarge");
    }
    let mut bytes = Vec::new();
    GzDecoder::new(input)
        .take(MAX_JSON + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "cloudInvalid")?;
    if bytes.len() as u64 > MAX_JSON {
        return Err("cloudTooLarge");
    }
    let snapshot = serde_json::from_slice(&bytes).map_err(invalid)?;
    validate(&snapshot)?;
    Ok(snapshot)
}

fn write_asset(path: &Path, snapshot: &Snapshot) -> Result<()> {
    validate(snapshot)?;
    let bytes = serde_json::to_vec(snapshot).map_err(invalid)?;
    if bytes.len() as u64 > MAX_JSON {
        return Err("cloudTooLarge");
    }
    let file = File::create(path).map_err(|_| "cloudFailed")?;
    let mut gzip = GzEncoder::new(file, Compression::fast());
    gzip.write_all(&bytes).map_err(|_| "cloudFailed")?;
    let file = gzip.finish().map_err(|_| "cloudFailed")?;
    if file.metadata().map_err(|_| "cloudFailed")?.len() > MAX_ASSET {
        return Err("cloudTooLarge");
    }
    Ok(())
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
            ..
        } => {
            tx.execute(
                "INSERT OR REPLACE INTO books (id, updated_at, data) VALUES (?1, ?2, ?3)",
                params![id, updated, meta],
            )?;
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

fn apply(
    tx: &Transaction<'_>,
    snapshot: &Snapshot,
    local: &Local,
    base: &mut Baseline,
    device: &str,
    stats: &str,
) -> Result<bool> {
    let mut changed = false;
    for (key, entry) in &snapshot.entries {
        if local.incomplete.contains(&entry.book) {
            continue;
        }
        if local.private.contains(&entry.book) || local.archive_books.contains(&entry.book) {
            base.fingerprints.remove(key);
            continue;
        }
        let previous = local.entries.get(key).and_then(|entry| entry.data.as_ref());
        if let Some(data) = &entry.data {
            base.fingerprints.insert(key.clone(), fingerprint(entry)?);
            if previous != Some(data) {
                write_entry(tx, key, entry, data, previous).map_err(database_error)?;
                changed = true;
            }
        } else {
            base.fingerprints.remove(key);
            if previous.is_none() {
                continue;
            }
            let id = &key[2..];
            match &key[..1] {
                "b" => delete_book(tx, id),
                "a" => tx
                    .execute("DELETE FROM annotations WHERE id = ?1", [id])
                    .map(|_| ()),
                _ => tx
                    .execute("DELETE FROM bookmarks WHERE id = ?1", [id])
                    .map(|_| ()),
            }
            .map_err(database_error)?;
            changed = true;
        }
    }
    // Apply per-book translations
    for (key, entry) in &snapshot.translations {
        if local.incomplete.contains(&entry.book) {
            continue;
        }
        if local.private.contains(&entry.book) || local.archive_books.contains(&entry.book) {
            base.translation_fingerprints.remove(key);
            continue;
        }
        let previous = local
            .translations
            .get(key)
            .and_then(|e| e.value.as_ref());
        if let Some(value) = &entry.value {
            base.translation_fingerprints
                .insert(key.clone(), value_fingerprint(&entry.value)?);
            if previous != Some(value) {
                tx.execute(
                    "INSERT OR REPLACE INTO kv (key, value) VALUES (?1, ?2)",
                    params![key, value],
                )
                .map_err(database_error)?;
                changed = true;
            }
        } else {
            base.translation_fingerprints.remove(key);
            if previous.is_some() {
                tx.execute("DELETE FROM kv WHERE key = ?1", [key])
                    .map_err(database_error)?;
                changed = true;
            }
        }
    }
    // Apply per-book AI chats
    for (book_id, entry) in &snapshot.ai_chats {
        if local.incomplete.contains(&entry.book) {
            continue;
        }
        if local.private.contains(&entry.book) || local.archive_books.contains(&entry.book) {
            base.ai_chat_fingerprints.remove(book_id);
            continue;
        }
        let previous = local.ai_chats.get(book_id).and_then(|e| e.value.as_ref());
        if let Some(value) = &entry.value {
            base.ai_chat_fingerprints
                .insert(book_id.clone(), value_fingerprint(&entry.value)?);
            if previous != Some(value) {
                tx.execute(
                    "INSERT OR REPLACE INTO ai_chats (book_id, data) VALUES (?1, ?2)",
                    params![book_id, value],
                )
                .map_err(database_error)?;
                changed = true;
            }
        } else {
            base.ai_chat_fingerprints.remove(book_id);
            if previous.is_some() {
                tx.execute("DELETE FROM ai_chats WHERE book_id = ?1", [book_id])
                    .map_err(database_error)?;
                changed = true;
            }
        }
    }
    // Apply global settings & AI conversations
    for (key, entry) in &snapshot.settings {
        let previous = local.settings.get(key).and_then(|e| e.value.as_ref());
        if let Some(value) = &entry.value {
            base.setting_fingerprints
                .insert(key.clone(), value_fingerprint(&entry.value)?);
            if previous != Some(value) {
                if key == GLOBAL_AGENT_CHAT_KEY {
                    tx.execute(
                        "INSERT OR REPLACE INTO ai_chats (book_id, data) VALUES (?1, ?2)",
                        params![GLOBAL_AGENT_CHAT_KEY, value],
                    )
                    .map_err(database_error)?;
                } else if key == "ai_settings" {
                    let existing_local: Option<String> = tx
                        .query_row("SELECT value FROM kv WHERE key = 'ai_settings'", [], |row| {
                            row.get(0)
                        })
                        .optional()
                        .map_err(database_error)?;
                    let merged_ai = preserve_local_ai_api_keys(value, existing_local.as_deref());
                    tx.execute(
                        "INSERT OR REPLACE INTO kv (key, value) VALUES (?1, ?2)",
                        params![key, merged_ai],
                    )
                    .map_err(database_error)?;
                } else {
                    tx.execute(
                        "INSERT OR REPLACE INTO kv (key, value) VALUES (?1, ?2)",
                        params![key, value],
                    )
                    .map_err(database_error)?;
                }
                changed = true;
            }
        } else {
            base.setting_fingerprints.remove(key);
            if previous.is_some() {
                if key == GLOBAL_AGENT_CHAT_KEY {
                    tx.execute(
                        "DELETE FROM ai_chats WHERE book_id = ?1",
                        [GLOBAL_AGENT_CHAT_KEY],
                    )
                    .map_err(database_error)?;
                } else {
                    tx.execute("DELETE FROM kv WHERE key = ?1", [key])
                        .map_err(database_error)?;
                }
                changed = true;
            }
        }
    }
    base.private_books.clone_from(&local.private);
    base.applied_seconds.clear();
    base.device_seconds.clear();
    for (date, devices) in &snapshot.reading {
        let total = devices.values().copied().fold(0u64, u64::saturating_add);
        base.applied_seconds.insert(date.clone(), total);
        if let Some(seconds) = devices.get(device) {
            base.device_seconds.insert(date.clone(), *seconds);
        }
    }
    if base.applied_seconds != local.days {
        let days: Vec<_> = base
            .applied_seconds
            .iter()
            .map(|(date, seconds)| DailyReading {
                date: date.clone(),
                seconds: *seconds,
            })
            .collect();
        write_kv(tx, stats, &days)?;
        changed = true;
    }
    base.last_sync = Some(now());
    Ok(changed)
}

fn local_matches_baseline(local: &Local, base: &Baseline) -> Result<bool> {
    if !local.incomplete.is_empty()
        || local.private != base.private_books
        || local.days != base.applied_seconds
        || local.entries.len() != base.fingerprints.len()
        || local.translations.len() != base.translation_fingerprints.len()
        || local.ai_chats.len() != base.ai_chat_fingerprints.len()
        || local.settings.len() != base.setting_fingerprints.len()
    {
        return Ok(false);
    }
    for (key, entry) in &local.entries {
        if base.fingerprints.get(key) != Some(&fingerprint(entry)?) {
            return Ok(false);
        }
    }
    for (key, entry) in &local.translations {
        if base.translation_fingerprints.get(key) != Some(&value_fingerprint(&entry.value)?) {
            return Ok(false);
        }
    }
    for (key, entry) in &local.ai_chats {
        if base.ai_chat_fingerprints.get(key) != Some(&value_fingerprint(&entry.value)?) {
            return Ok(false);
        }
    }
    for (key, entry) in &local.settings {
        if base.setting_fingerprints.get(key) != Some(&value_fingerprint(&entry.value)?) {
            return Ok(false);
        }
    }
    Ok(true)
}

/// Sync the local library with the cloud.
///
/// The transport moves the bytes; the merge, the conflict handling and the
/// write-back into the local library happen here.
pub(crate) async fn sync_with<T: Transport>(
    transport: &T,
    db: &crate::db::DbState,
    stats: &str,
    account: &str,
    namespace: &str,
    guard: &(dyn Fn() -> std::result::Result<(), String> + Sync),
    archives_dir: Option<&Path>,
) -> std::result::Result<bool, String> {
    sync_with_role(transport, db, stats, account, namespace, guard, archives_dir, true).await
}

/// [`sync_with`] for a device that may withhold its own translations from
/// the cloud. Everything else about the run is identical: the device still
/// receives every translation the cloud carries.
pub(crate) async fn sync_with_role<T: Transport>(
    transport: &T,
    db: &crate::db::DbState,
    stats: &str,
    account: &str,
    namespace: &str,
    guard: &(dyn Fn() -> std::result::Result<(), String> + Sync),
    archives_dir: Option<&Path>,
    publish_translations: bool,
) -> std::result::Result<bool, String> {
    let target = SyncTarget { account, stats, publish_translations };
    let key = baseline_key(namespace, stats, account);
    let dir = tempfile::tempdir().map_err(|_| "cloudFailed")?;
    let incoming = dir.path().join("incoming.gz");
    let outgoing = dir.path().join("outgoing.gz");
    let db_arc = std::sync::Arc::clone(&db.0);
    let device = {
        let db_arc = std::sync::Arc::clone(&db_arc);
        tauri::async_runtime::spawn_blocking(move || -> std::result::Result<String, String> {
            let conn = db_arc.lock().map_err(|_| "cloudDatabase")?;
            // The key still carries the name of the sync that introduced it.
            match read_kv::<String>(&conn, "icloud:device")? {
                Some(id) => Ok(id),
                None => {
                    let id: String = conn
                        .query_row("SELECT lower(hex(randomblob(16)))", [], |row| row.get(0))
                        .map_err(database_error)?;
                    write_kv(&conn, "icloud:device", &id)?;
                    Ok(id)
                }
            }
        })
        .await
        .map_err(|_| "cloudFailed")??
    };
    for _ in 0..3 {
        guard()?;
        let (local, mut base, local_matches) = {
            let db_arc = std::sync::Arc::clone(&db_arc);
            let stats_owned = stats.to_string();
            let key_owned = key.clone();
            tauri::async_runtime::spawn_blocking(
                move || -> std::result::Result<(Local, Baseline, bool), String> {
                    let conn = db_arc.lock().map_err(|_| "cloudDatabase")?;
                    let local = load_local(&conn, &stats_owned)?;
                    let base = read_kv::<Baseline>(&conn, &key_owned)?.unwrap_or_default();
                    let matches = base.cloud_version.is_some()
                        && local_matches_baseline(&local, &base)?;
                    Ok((local, base, matches))
                },
            )
            .await
            .map_err(|_| "cloudFailed")??
        };
        let archive_books = local.archive_books.clone();

        let unchanged_version = match &base.cloud_version {
            Some(version) if local_matches => {
                guard()?;
                transport.version(&target, &incoming).await? == *version
            }
            _ => false,
        };
        guard()?;
        if unchanged_version {
            let db_arc = std::sync::Arc::clone(&db_arc);
            let key_owned = key.clone();
            base.last_sync = Some(now());
            tauri::async_runtime::spawn_blocking(move || -> std::result::Result<(), String> {
                let conn = db_arc.lock().map_err(|_| "cloudDatabase")?;
                write_kv(&conn, &key_owned, &base)?;
                Ok(())
            })
            .await
            .map_err(|_| "cloudFailed")??;
            return Ok(false);
        }
        let change = transport.fetch(&target, &incoming).await?;
        guard()?;
        let raw_remote = {
            let change_empty = change.is_empty();
            let incoming_path = incoming.clone();
            tauri::async_runtime::spawn_blocking(move || -> std::result::Result<Snapshot, String> {
                if change_empty {
                    Ok(Snapshot::default())
                } else {
                    let snapshot = read_asset(&incoming_path)?;
                    std::fs::remove_file(&incoming_path).map_err(|_| "cloudFailed")?;
                    Ok(snapshot)
                }
            })
            .await
            .map_err(|_| "cloudFailed")??
        };
        let mut hydrated_remote = raw_remote.clone();
        let (remote_book_hashes, remote_trans_hashes, remote_pdf_hashes) =
            hydrate_remote_shards(transport, &target, &mut hydrated_remote, &local).await?;
        guard()?;
        // A comic book's pages live in the ZIP beside the database, not in
        // the chapter records. Read the device's copy of every comic archive
        // now; the externalization step uploads the ones whose bytes changed.
        // The scan covers every ZIP in the directory, not only the books the
        // device still carries a record for: a comic another device removed
        // leaves its record gone but its ZIP behind until the placement
        // step below deletes it, and a rescan keyed on local records alone
        // would upload the stale bytes again.
        let local_comic_archives: BTreeMap<String, PathBuf> = if let Some(dir) = archives_dir {
            let mut comics: BTreeSet<String> = local
                .entries
                .iter()
                .filter(|(_, entry)| entry.archive == Some(true))
                .map(|(_, entry)| entry.book.clone())
                .collect();
            comics.extend(list_local_comic_archives(dir));
            let mut archives = BTreeMap::new();
            for book_id in comics {
                let dir = dir.to_path_buf();
                let read_id = book_id.clone();
                // The archive stays on the disk; only its path travels, so a
                // comic far bigger than the memory of the device can still
                // be synced.
                let path = tauri::async_runtime::spawn_blocking(move || {
                    let path = dir.join(format!("{read_id}.zip"));
                    if path.is_file() { Some(path) } else { None }
                })
                .await
                .map_err(|_| "cloudFailed")?;
                if let Some(path) = path {
                    archives.insert(book_id, path);
                }
            }
            archives
        } else {
            BTreeMap::new()
        };
        let merged = {
            let remote_for_merge = hydrated_remote;
            let local_clone = local.clone();
            let base_clone = base.clone();
            let device_clone = device.clone();
            tauri::async_runtime::spawn_blocking(move || -> std::result::Result<Snapshot, String> {
                Ok(merge(&remote_for_merge, &local_clone, &base_clone, &device_clone, publish_translations)?)
            })
            .await
            .map_err(|_| "cloudFailed")??
        };
        // Keep a copy of the merged snapshot for the comic-archive placement
        // after the apply step moves its own.
        let merged_clone = merged.clone();
        // Push the comic archives the cloud has not seen yet and pin their
        // content addresses onto the wire entries. A comic book whose ZIP is
        // not on the device instead takes the shard another device already
        // pinned, so the placement step downloads it. A tombstoned comic book
        // takes its ZIP shard with it. The pins are recorded separately
        // because they land on the wire snapshot only, and the placement step
        // needs them after the wire copy has moved away.
        let mut wire_merged = merged.clone();
        let mut comic_refs: BTreeMap<String, (String, String)> = BTreeMap::new();
        if archives_dir.is_some() {
            // Every comic this device knows about, whether the merged
            // snapshot still carries its record or not: the entries the
            // device itself flagged, plus the ones the snapshot carries.
            let mut comics: BTreeSet<String> = local
                .entries
                .iter()
                .filter(|(_, entry)| entry.archive == Some(true))
                .map(|(_, entry)| entry.book.clone())
                .collect();
            comics.extend(
                merged_clone
                    .entries
                    .iter()
                    .filter(|(_, entry)| entry.archive == Some(true))
                    .map(|(_, entry)| entry.book.clone()),
            );
            for book_id in comics {
                let alive = wire_merged
                    .entries
                    .get(&format!("b:{book_id}"))
                    .is_some_and(|entry| entry.data.is_some());
                if !alive {
                    // The merged snapshot no longer carries the record. The
                    // device that deleted the comic removed its shard; every
                    // other device drops its own copy of the shard and of the
                    // local ZIP, even when it holds no bytes anymore (a
                    // device that deleted the comic itself never flagged the
                    // book, so the flag set misses it).
                    let _ = transport
                        .delete_shard(&target, &comic_shard_asset_name(&book_id))
                        .await;
                    if let Some(dir) = archives_dir {
                        let dir = dir.to_path_buf();
                        let removed_book = book_id.clone();
                        let _ = tauri::async_runtime::spawn_blocking(
                            move || -> std::result::Result<(), String> {
                                let path = dir.join(format!("{removed_book}.zip"));
                                match std::fs::remove_file(&path) {
                                    Ok(()) => Ok(()),
                                    Err(error)
                                        if error.kind() == std::io::ErrorKind::NotFound =>
                                    {
                                        Ok(())
                                    }
                                    Err(error) => Err(error.to_string()),
                                }
                            },
                        )
                        .await;
                    }
                    continue;
                }
                // The device holds no ZIP yet: take the shard another device
                // pinned so the placement step can download it.
                let Some(path) = local_comic_archives.get(&book_id) else {
                    let pinned = match wire_merged.entries.get(&format!("b:{book_id}")) {
                        Some(entry) => entry.data.as_ref().and_then(|payload| match payload {
                            Payload::Book {
                                chapters_asset,
                                chapters_hash,
                                ..
                            } => match (chapters_asset, chapters_hash) {
                                (Some(asset), Some(hash)) => Some((asset, hash)),
                                _ => None,
                            },
                            _ => None,
                        }),
                        None => None,
                    };
                    if let Some((asset, hash)) = pinned {
                        if asset.starts_with("plip-comic-v1-") {
                            comic_refs.insert(book_id, (asset.clone(), hash.clone()));
                        }
                    }
                    continue;
                };
                // The digest is taken over the file, and the file itself is
                // what travels to the cloud, so a comic of any size syncs
                // without being held in memory.
                let hash = {
                    let dir = path.parent().unwrap_or(Path::new(".")).to_path_buf();
                    let read_id = book_id.clone();
                    tauri::async_runtime::spawn_blocking(move || {
                        local_comic_archive_digest(&dir, &read_id)
                    })
                    .await
                    .map_err(|_| "cloudFailed")?
                    .map_err(|error| error.to_owned())?
                    .ok_or("cloudFailed")?
                };
                let asset = comic_shard_asset_name(&book_id);
                if remote_book_hashes.get(&book_id).map(String::as_str) != Some(hash.as_str()) {
                    transport
                        .save_shard_file(&target, &asset, path)
                        .await?;
                }
                comic_refs.insert(book_id.clone(), (asset.clone(), hash.clone()));
                if let Some(Payload::Book {
                    chapters_asset,
                    chapters_hash,
                    ..
                }) = wire_merged
                    .entries
                    .get_mut(&format!("b:{book_id}"))
                    .and_then(|entry| entry.data.as_mut())
                {
                    *chapters_asset = Some(asset);
                    *chapters_hash = Some(hash);
                }
            }
        }
        // The original PDFs travel as their own cloud assets. The device
        // that holds the file uploads it, and every device pins the asset
        // onto the record so the placement step can fetch it.
        upload_original_pdfs(
            transport,
            &target,
            &db,
            &mut wire_merged,
            &local,
            &remote_pdf_hashes,
        )
        .await?;
        // The pins live on the records themselves, so they are read back
        // from the wire snapshot: a device that holds no PDF of its own
        // still learns which asset the cloud calls for.
        let pdf_refs: BTreeMap<String, (String, String)> = wire_merged
            .entries
            .iter()
            .filter_map(|(key, entry)| {
                let book_id = key.strip_prefix("b:")?.to_owned();
                match entry.data.as_ref() {
                    Some(Payload::Book {
                        pdf_asset: Some(asset),
                        pdf_hash: Some(hash),
                        ..
                    }) => Some((book_id, (asset.clone(), hash.clone()))),
                    _ => None,
                }
            })
            .collect();
        let wire_merged = externalize_snapshot_shards(
            transport,
            &target,
            &mut wire_merged,
            &remote_book_hashes,
            &remote_trans_hashes,
            &remote_pdf_hashes,
            INLINE_CHAPTER_THRESHOLD,
            INLINE_TRANSLATION_THRESHOLD,
        )
        .await?;
        let uploading = wire_merged != raw_remote || wire_merged != merged;
        if uploading {
            let outgoing_path = outgoing.clone();
            let wire_for_write = wire_merged;
            tauri::async_runtime::spawn_blocking(move || -> std::result::Result<(), String> {
                write_asset(&outgoing_path, &wire_for_write)?;
                Ok(())
            })
            .await
            .map_err(|_| "cloudFailed")??;
        }
        let mut saved_version = change.clone();
        if uploading {
            guard()?;
            let local_still_same = {
                let db_arc = std::sync::Arc::clone(&db_arc);
                let stats_owned = stats.to_string();
                let local_check = local.clone();
                tauri::async_runtime::spawn_blocking(move || -> std::result::Result<bool, String> {
                    let conn = db_arc.lock().map_err(|_| "cloudDatabase")?;
                    Ok(load_local(&conn, &stats_owned)? == local_check)
                })
                .await
                .map_err(|_| "cloudFailed")??
            };
            if !local_still_same {
                continue;
            }
            guard()?;
            let version = (!change.is_empty()).then_some(change.as_str());
            match transport.save(&target, &outgoing, version).await {
                Ok(version) => saved_version = version,
                Err(error) if error == CONFLICT => continue,
                Err(error) => return Err(error),
            }
            // Reconcile a successful upload locally even if the background deadline passed.
        } else {
            guard()?;
        }
        let apply_result = {
            let db_arc = std::sync::Arc::clone(&db_arc);
            let stats_owned = stats.to_string();
            let key_owned = key.clone();
            let device_owned = device.clone();
            let saved_version_owned = saved_version.clone();
            tauri::async_runtime::spawn_blocking(
                move || -> std::result::Result<Option<bool>, String> {
                    let mut conn = db_arc.lock().map_err(|_| "cloudDatabase")?;
                    let tx = conn.transaction().map_err(database_error)?;
                    if load_local(&tx, &stats_owned)? != local {
                        if uploading {
                            // The upload succeeded, but the local library changed in flight.
                            // Record contributions we sent so a retry sees the new edits.
                            for (key, entry) in &local.entries {
                                if merged
                                    .entries
                                    .get(key)
                                    .is_some_and(|sent| sent.data == entry.data)
                                {
                                    base.fingerprints.insert(key.clone(), fingerprint(entry)?);
                                }
                            }
                            for (key, entry) in &local.translations {
                                if merged
                                    .translations
                                    .get(key)
                                    .is_some_and(|sent| sent.value == entry.value)
                                {
                                    base.translation_fingerprints
                                        .insert(key.clone(), value_fingerprint(&entry.value)?);
                                }
                            }
                            for (key, entry) in &local.ai_chats {
                                if merged
                                    .ai_chats
                                    .get(key)
                                    .is_some_and(|sent| sent.value == entry.value)
                                {
                                    base.ai_chat_fingerprints
                                        .insert(key.clone(), value_fingerprint(&entry.value)?);
                                }
                            }
                            for (key, entry) in &local.settings {
                                if merged
                                    .settings
                                    .get(key)
                                    .is_some_and(|sent| sent.value == entry.value)
                                {
                                    base.setting_fingerprints
                                        .insert(key.clone(), value_fingerprint(&entry.value)?);
                                }
                            }
                            for (date, seconds) in &local.days {
                                base.applied_seconds.insert(date.clone(), *seconds);
                                if let Some(sent) =
                                    merged.reading.get(date).and_then(|days| days.get(&device_owned))
                                {
                                    base.device_seconds.insert(date.clone(), *sent);
                                }
                            }
                            base.private_books.extend(local.private.iter().cloned());
                            write_kv(&tx, &key_owned, &base)?;
                            tx.commit().map_err(database_error)?;
                        }
                        return Ok(None);
                    }
                    let changed =
                        apply(&tx, &merged, &local, &mut base, &device_owned, &stats_owned)?;
                    base.cloud_version = Some(saved_version_owned);
                    write_kv(&tx, &key_owned, &base)?;
                    tx.commit().map_err(database_error)?;
                    Ok(Some(changed))
                },
            )
            .await
            .map_err(|_| "cloudFailed")??
        };
        if let Some(changed) = apply_result {
            if let Some(dir) = archives_dir {
                place_comic_archives(
                    transport,
                    &target,
                    &merged_clone,
                    &archive_books,
                    &comic_refs,
                    dir,
                )
                .await?;
            }
            // The original PDFs land on the device after the records do, so
            // the file always has a book to belong to.
            place_original_pdfs(transport, &target, &db, &merged_clone, &pdf_refs).await?;
            return Ok(changed);
        }
    }
    Err(CONFLICT.to_owned())
}

/// Upload the original PDFs this device holds and pin them onto the wire
/// entries.
///
/// The PDF travels as its own cloud asset, so the record only names it. The
/// file is read from the database in chunks, which keeps a book-sized PDF
/// out of the device's memory. A device that already holds the same bytes
/// does not upload them again.
async fn upload_original_pdfs<T: Transport>(
    transport: &T,
    target: &SyncTarget<'_>,
    db: &crate::db::DbState,
    wire_merged: &mut Snapshot,
    local: &Local,
    remote_pdf_hashes: &BTreeMap<String, String>,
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
        if !wire_merged
            .entries
            .get(&format!("b:{book_id}"))
            .is_some_and(|entry| entry.data.is_some())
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
        if remote_pdf_hashes.get(book_id).map(String::as_str) != Some(hash.as_str()) {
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
            transport
                .save_shard_reader(target, &asset, size, &reader)
                .await?;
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

/// Write the original PDFs the merged snapshot calls for onto the device.
///
/// A PDF book can land in the library on a device that has never seen the
/// file itself. The asset whose digest the record names is downloaded when
/// the device does not hold the same bytes yet. A missing download only
/// delays the file — the next sync tries again.
async fn place_original_pdfs<T: Transport>(
    transport: &T,
    target: &SyncTarget<'_>,
    db: &crate::db::DbState,
    merged: &Snapshot,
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
        let Some(bytes) = transport.fetch_shard(target, asset).await? else {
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

/// Write the comic archives the merged snapshot calls for onto the device.
///
/// The record and its ZIP travel separately, so a book can land in the
/// library on a device that has never seen its pages. The archive whose
/// hash the record names is downloaded when the device does not hold the
/// same bytes yet, and an archive another device deleted is dropped. A
/// missing download only delays the book — the next sync tries again — but
/// a deleted archive is removed at once.
async fn place_comic_archives<T: Transport>(
    transport: &T,
    target: &SyncTarget<'_>,
    merged: &Snapshot,
    archive_books: &BTreeSet<String>,
    comic_refs: &BTreeMap<String, (String, String)>,
    dir: &Path,
) -> std::result::Result<(), String> {
    for (book_id, (asset, hash)) in comic_refs {
        let already_local = local_comic_archive_hash(dir, book_id).ok().flatten()
            == Some(hash.clone());
        if already_local {
            continue;
        }
        let Some(bytes) = transport.fetch_shard(target, asset).await? else {
            continue;
        };
        if digest(&bytes) != *hash {
            continue;
        }
        let dir = dir.to_path_buf();
        let book = book_id.clone();
        tauri::async_runtime::spawn_blocking(move || -> std::result::Result<(), String> {
            std::fs::create_dir_all(&dir).map_err(|_| "cloudFailed")?;
            let path = dir.join(format!("{book}.zip"));
            let temporary = dir.join(format!(".{book}.zip.download"));
            std::fs::write(&temporary, &bytes).map_err(|_| "cloudFailed")?;
            std::fs::rename(&temporary, &path).map_err(|_| "cloudFailed")?;
            Ok(())
        })
        .await
        .map_err(|_| "cloudFailed")??;
    }
    // An archive this device holds but the merged snapshot no longer calls
    // for belonged to a comic book another device removed.
    let removed: BTreeSet<String> = archive_books
        .iter()
        .filter(|book_id| {
            !comic_refs.contains_key(*book_id)
                && merged
                    .entries
                    .get(&format!("b:{book_id}"))
                    .is_none_or(|entry| entry.data.is_none())
        })
        .cloned()
        .collect();
    for book_id in removed {
        let dir = dir.to_path_buf();
        let removed_book = book_id;
        tauri::async_runtime::spawn_blocking(move || -> std::result::Result<(), String> {
            let path = dir.join(format!("{removed_book}.zip"));
            match std::fs::remove_file(&path) {
                Ok(()) => Ok(()),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
                Err(error) => Err(error.to_string()),
            }
        })
        .await
        .map_err(|_| "cloudFailed")??;
    }
    Ok(())
}

/// The hash of one device-local comic archive, `Ok(None)` when absent.
fn local_comic_archive_hash(
    dir: &Path,
    book_id: &str,
) -> std::result::Result<Option<String>, &'static str> {
    local_comic_archive_digest(dir, book_id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const STATS: &str = "daily_stats:apple:test";
    const DAY: &str = "2026-11-28";

    fn add_book(db: &Connection, id: &str, updated: i64, private: bool) {
        let chapter = format!("{id}-0");
        let meta =
            json!({ "id": id, "totalChapters": 1, "isPrivate": private, "lastReadAt": updated });
        let body = json!({ "id": chapter, "bookId": id, "index": 0, "blocks": [] });
        db.execute(
            "INSERT OR REPLACE INTO books VALUES (?1, ?2, ?3)",
            params![id, updated, meta.to_string()],
        )
        .unwrap();
        db.execute(
            "INSERT OR REPLACE INTO chapters VALUES (?1, ?2, 0, ?3)",
            params![chapter, id, body.to_string()],
        )
        .unwrap();
    }

    /// A PDF book with its original file, the way the app stores one.
    fn add_pdf_book(db: &Connection, id: &str, updated: i64, pdf: &[u8]) {
        add_book(db, id, updated, false);
        db.execute(
            "UPDATE books SET data = json_set(data, '$.format', 'pdf') WHERE id = ?1",
            [id],
        )
        .unwrap();
        db.execute(
            "INSERT OR REPLACE INTO original_pdfs (book_id, data) VALUES (?1, ?2)",
            params![id, pdf],
        )
        .unwrap();
    }

    fn update_note(db: &Connection, book: &str, id: &str, updated: u64) {
        let note = json!({ "id": id, "bookId": book, "createdAt": 1, "updatedAt": updated });
        db.execute(
            "INSERT OR REPLACE INTO annotations VALUES (?1, ?2, ?3)",
            params![id, book, note.to_string()],
        )
        .unwrap();
    }

    fn add_time(db: &Connection, seconds: u64) {
        write_kv(
            db,
            STATS,
            &vec![DailyReading {
                date: DAY.into(),
                seconds,
            }],
        )
        .unwrap();
    }

    fn exchange(db: &mut Connection, remote: &mut Snapshot, baseline: &mut Baseline, device: &str) {
        exchange_as(db, remote, baseline, device, true);
    }

    fn exchange_as(
        db: &mut Connection,
        remote: &mut Snapshot,
        baseline: &mut Baseline,
        device: &str,
        publish_translations: bool,
    ) {
        let local = load_local(db, STATS).unwrap();
        let merged = merge(remote, &local, baseline, device, publish_translations).unwrap();
        validate(&merged).unwrap();
        let tx = db.transaction().unwrap();
        apply(&tx, &merged, &local, baseline, device, STATS).unwrap();
        tx.commit().unwrap();
        *remote = merged;
    }

    #[test]
    fn two_devices_merge_reading_time_and_notes_without_counting_again() {
        let a_dir = tempfile::tempdir().unwrap();
        let b_dir = tempfile::tempdir().unwrap();
        let mut a = crate::db::init_db(a_dir.path().into()).unwrap();
        let mut b = crate::db::init_db(b_dir.path().into()).unwrap();
        let mut cloud = Snapshot::default();
        let (mut a_base, mut b_base) = (Baseline::default(), Baseline::default());

        add_book(&a, "public", 10, false);
        add_time(&a, 60);
        exchange(&mut a, &mut cloud, &mut a_base, "a");
        exchange(&mut b, &mut cloud, &mut b_base, "b");

        update_note(&a, "public", "a-note", 11);
        update_note(&b, "public", "b-note", 12);
        add_book(&b, "public", 20, false);
        add_time(&a, 90);
        add_time(&b, 80);
        exchange(&mut a, &mut cloud, &mut a_base, "a");
        exchange(&mut b, &mut cloud, &mut b_base, "b");
        exchange(&mut a, &mut cloud, &mut a_base, "a");
        exchange(&mut b, &mut cloud, &mut b_base, "b");

        for db in [&a, &b] {
            let local = load_local(db, STATS).unwrap();
            assert_eq!(local.days[DAY], 110);
            assert!(
                local.entries.contains_key("a:a-note") && local.entries.contains_key("a:b-note")
            );
            assert!(matches!(
                local.entries["b:public"].data,
                Some(Payload::Book { updated: 20, .. })
            ));
        }
    }

    #[test]
    fn private_books_and_book_deletions_apply_without_exposing_private_content() {
        let a_dir = tempfile::tempdir().unwrap();
        let b_dir = tempfile::tempdir().unwrap();
        let mut a = crate::db::init_db(a_dir.path().into()).unwrap();
        let mut b = crate::db::init_db(b_dir.path().into()).unwrap();
        let mut cloud = Snapshot::default();
        let (mut a_base, mut b_base) = (Baseline::default(), Baseline::default());
        add_book(&a, "secret", 10, true);
        update_note(&a, "secret", "secret-note", 11);
        add_book(&a, "public", 10, false);
        exchange(&mut a, &mut cloud, &mut a_base, "a");
        assert!(!cloud.entries.values().any(|entry| entry.book == "secret"));

        exchange(&mut b, &mut cloud, &mut b_base, "b");
        assert_eq!(load_local(&b, STATS).unwrap().entries.len(), 1);
        let tx = a.transaction().unwrap();
        delete_book(&tx, "public").unwrap();
        tx.commit().unwrap();
        exchange(&mut a, &mut cloud, &mut a_base, "a");
        add_book(&b, "public", 22, false);
        exchange(&mut b, &mut cloud, &mut b_base, "b");
        assert!(cloud.entries["b:public"].data.is_none());
        assert!(load_local(&b, STATS).unwrap().entries.is_empty());
        assert!(load_local(&a, STATS).unwrap().private.contains("secret"));
    }

    #[test]
    fn original_pdfs_are_read_in_pieces_and_digested_over_the_whole_file() {
        let directory = tempfile::tempdir().unwrap();
        let db = crate::db::init_db(directory.path().into()).unwrap();
        // A file larger than one chunk, so the chunked read has to stitch the
        // pieces back together.
        let pdf: Vec<u8> = (0..(3 * 1024 * 1024 + 17)).map(|i| (i % 251) as u8).collect();
        add_pdf_book(&db, "pdf", 10, &pdf);

        let file_digest = crate::db::original_pdf_digest(&db, "pdf").unwrap().unwrap();
        assert_eq!(file_digest, digest(&pdf));

        let size = crate::db::original_pdf_size(&db, "pdf").unwrap().unwrap();
        assert_eq!(size, pdf.len() as u64);

        // Reading the file in pieces has to produce the very same bytes.
        let mut assembled = Vec::new();
        let mut offset = 0usize;
        while offset < pdf.len() {
            let chunk = crate::db::read_original_pdf_chunk(&db, "pdf", offset, 1024 * 1024)
                .unwrap()
                .unwrap();
            assert!(!chunk.is_empty());
            assembled.extend_from_slice(&chunk);
            offset += chunk.len();
        }
        assert_eq!(assembled, pdf);
    }

    #[test]
    fn a_pdf_book_pins_its_cloud_asset_and_the_pin_survives_the_merge() {
        let directory = tempfile::tempdir().unwrap();
        let db = crate::db::init_db(directory.path().into()).unwrap();
        let cloud = Snapshot::default();
        let baseline = Baseline::default();
        let pdf: Vec<u8> = (0..4096).map(|i| (i % 251) as u8).collect();
        add_pdf_book(&db, "pdf", 10, &pdf);

        // The device that holds the file reads the digest and names the
        // asset the file travels as.
        let hash = crate::db::original_pdf_digest(&db, "pdf").unwrap().unwrap();
        let asset = pdf_shard_asset_name("pdf");
        assert!(asset.starts_with("plip-pdf-v1-"));

        let local = load_local(&db, STATS).unwrap();
        assert!(local.pdf_books.contains("pdf"));
        let mut merged = merge(&cloud, &local, &baseline, "device", true).unwrap();
        let Some(Payload::Book {
            pdf_asset,
            pdf_hash,
            ..
        }) = merged.entries.get_mut("b:pdf").unwrap().data.as_mut()
        else {
            panic!("missing pdf book");
        };
        *pdf_asset = Some(asset.clone());
        *pdf_hash = Some(hash.clone());
        assert_eq!(validate(&merged), Ok(()));

        // A pin without a digest is not a pin.
        let mut broken = merged.clone();
        if let Some(Payload::Book { pdf_hash, .. }) = broken
            .entries
            .get_mut("b:pdf")
            .unwrap()
            .data
            .as_mut()
        {
            *pdf_hash = None;
        }
        assert_eq!(validate(&broken), Err("cloudInvalid"));
    }

    #[test]
    fn local_comic_archives_sync_with_their_zip_shards() {
        let directory = tempfile::tempdir().unwrap();
        let db = crate::db::init_db(directory.path().into()).unwrap();
        let cloud = Snapshot::default();
        let baseline = Baseline::default();
        add_book(&db, "comic", 10, false);
        update_note(&db, "comic", "comic-note", 11);
        add_book(&db, "public", 12, false);
        add_time(&db, 60);

        // The record alone is enough for the cloud: the pages travel as the
        // `plip-comic-v1-*` shard, so the pinned record stays valid even
        // though the chapter bodies are gone.
        let local = load_local(&db, STATS).unwrap();
        let mut archive_in_cloud = merge(&cloud, &local, &baseline, "device", true).unwrap();
        let Some(Payload::Book {
            chapters,
            chapters_asset,
            chapters_hash,
            ..
        }) = archive_in_cloud.entries.get_mut("b:comic").unwrap().data.as_mut()
        else {
            panic!("missing comic");
        };
        chapters.clear();
        *chapters_asset = Some(comic_shard_asset_name("comic"));
        *chapters_hash = Some("a-comic-hash".to_owned());
        assert_eq!(validate(&archive_in_cloud), Ok(()));

        // A comic book without a content address is not one yet.
        let mut unsharded_in_cloud = archive_in_cloud.clone();
        if let Some(Payload::Book {
            chapters_asset,
            chapters_hash,
            ..
        }) = unsharded_in_cloud
            .entries
            .get_mut("b:comic")
            .unwrap()
            .data
            .as_mut()
        {
            *chapters_asset = None;
            *chapters_hash = None;
        }
        assert_eq!(validate(&unsharded_in_cloud), Err("cloudInvalid"));

        // The device flags its record as a comic archive; the record keeps
        // riding in the library and only the ZIP stays on the device.
        let Some(Payload::Book { meta, .. }) = local.entries["b:comic"].data.as_ref() else {
            panic!("missing comic");
        };
        let mut archive_meta: Value = serde_json::from_str(meta).unwrap();
        archive_meta["localComicArchive"] = json!(true);
        db.execute(
            "UPDATE books SET data = ?1 WHERE id = 'comic'",
            [archive_meta.to_string()],
        )
        .unwrap();
        let local = load_local(&db, STATS).unwrap();
        assert!(local.archive_books.contains("comic"));
        let merged = merge(&cloud, &local, &baseline, "device", true).unwrap();
        assert!(merged.entries.contains_key("b:comic"));
        assert!(merged.entries.contains_key("b:public"));
        assert_eq!(merged.reading[DAY]["device"], 60);
    }

    #[test]
    fn syncs_translations_settings_and_ai_chats_while_protecting_private_books() {
        let a_dir = tempfile::tempdir().unwrap();
        let b_dir = tempfile::tempdir().unwrap();
        let mut a = crate::db::init_db(a_dir.path().into()).unwrap();
        let mut b = crate::db::init_db(b_dir.path().into()).unwrap();
        let mut cloud = Snapshot::default();
        let (mut a_base, mut b_base) = (Baseline::default(), Baseline::default());

        add_book(&a, "public", 10, false);
        add_book(&a, "secret", 10, true);

        let pub_trans_key = "book_translation_v1:6:public:zh:0";
        let sec_trans_key = "book_translation_v1:6:secret:zh:0";
        let trans_val = json!({ "chapterIndex": 0, "language": "zh", "blocks": [], "updatedAt": 100 });
        write_kv(&a, pub_trans_key, &trans_val).unwrap();
        write_kv(&a, sec_trans_key, &trans_val).unwrap();
        write_kv(&a, "reader_settings", &json!({ "fontSize": 22 })).unwrap();
        write_kv(&a, "ai_settings", &json!({ "model": "gpt-5", "apiKey": "sk-test" })).unwrap();
        write_kv(&a, "tts_settings", &json!({ "rate": 1.2 })).unwrap();
        write_kv(
            &a,
            "default_translation_preferences_v1",
            &json!({ "targetLanguage": "zh" }),
        )
        .unwrap();
        write_kv(
            &a,
            AGENT_CONVERSATIONS_KEY,
            &json!([{ "id": "conv-1", "title": "Hello", "messages": [], "createdAt": 10, "updatedAt": 50 }]),
        )
        .unwrap();
        a.execute(
            "INSERT OR REPLACE INTO ai_chats (book_id, data) VALUES (?1, ?2)",
            params!["public", json!([{ "id": "m1", "role": "user", "content": "hi", "createdAt": 20 }]).to_string()],
        )
        .unwrap();
        a.execute(
            "INSERT OR REPLACE INTO ai_chats (book_id, data) VALUES (?1, ?2)",
            params!["secret", json!([{ "id": "m2", "role": "user", "content": "top secret", "createdAt": 20 }]).to_string()],
        )
        .unwrap();

        exchange(&mut a, &mut cloud, &mut a_base, "a");
        assert!(cloud.translations.contains_key(pub_trans_key));
        assert!(!cloud.translations.contains_key(sec_trans_key));
        assert!(cloud.ai_chats.contains_key("public"));
        assert!(!cloud.ai_chats.contains_key("secret"));
        assert!(cloud.settings.contains_key("reader_settings"));
        assert!(cloud.settings.contains_key("ai_settings"));
        assert!(cloud.settings.contains_key("tts_settings"));
        assert!(cloud.settings.contains_key("default_translation_preferences_v1"));
        assert!(cloud.settings.contains_key(AGENT_CONVERSATIONS_KEY));

        exchange(&mut b, &mut cloud, &mut b_base, "b");
        assert!(read_kv::<Value>(&b, pub_trans_key).unwrap().is_some());
        assert!(read_kv::<Value>(&b, sec_trans_key).unwrap().is_none());
        assert_eq!(
            read_kv::<Value>(&b, "reader_settings").unwrap().unwrap()["fontSize"],
            22
        );
        assert_eq!(
            read_kv::<Value>(&b, "ai_settings").unwrap().unwrap()["model"],
            "gpt-5"
        );
        assert_eq!(
            read_kv::<Value>(&b, AGENT_CONVERSATIONS_KEY).unwrap().unwrap()[0]["id"],
            "conv-1"
        );
        let b_chat: String = b
            .query_row("SELECT data FROM ai_chats WHERE book_id = 'public'", [], |r| r.get(0))
            .unwrap();
        assert!(b_chat.contains("\"hi\""));

        // Deleting the book tombstones its translations and AI chat on other devices.
        let tx = a.transaction().unwrap();
        delete_book(&tx, "public").unwrap();
        tx.commit().unwrap();
        exchange(&mut a, &mut cloud, &mut a_base, "a");
        exchange(&mut b, &mut cloud, &mut b_base, "b");
        assert!(read_kv::<Value>(&b, pub_trans_key).unwrap().is_none());
        let b_chat_after: Option<String> = b
            .query_row("SELECT data FROM ai_chats WHERE book_id = 'public'", [], |r| r.get(0))
            .optional()
            .unwrap();
        assert!(b_chat_after.is_none());

        // Legacy v1 snapshots without the new fields still deserialize cleanly.
        let legacy: Snapshot =
            serde_json::from_str(r#"{"version":1,"entries":{},"reading":{}}"#).unwrap();
        assert!(validate(&legacy).is_ok());
    }

    #[test]
    fn cancelled_compute_job_stays_cancelled_against_newer_running_writes() {
        let phone_cancel = r#"{"updatedAt":120,"jobs":[{"id":"book_translation:book-a","kind":"book_translation","bookId":"book-a","bookTitle":"A","targetLanguage":"zh-CN","status":"cancelled","createdAt":100,"updatedAt":120}]}"#;
        let desktop_running = r#"{"updatedAt":130,"jobs":[{"id":"book_translation:book-a","kind":"book_translation","bookId":"book-a","bookTitle":"A","targetLanguage":"zh-CN","status":"running","claimedBy":"dev_mac_1","createdAt":100,"updatedAt":130}]}"#;
        // The desktop's newer progress write must not resurrect the cancelled job.
        let merged: Value =
            serde_json::from_str(&merge_desktop_compute_jobs_json(phone_cancel, desktop_running).unwrap()).unwrap();
        let list = merged["jobs"].as_array().unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0]["status"], "cancelled");
        // A genuinely newer write still wins (cancel only blocks *older*
        // running/progress writes from resurrecting a cancelled job).
        let cancelled_late = merge_desktop_compute_jobs_json(desktop_running, phone_cancel).unwrap();
        let merged_late: Value = serde_json::from_str(&cancelled_late).unwrap();
        assert_eq!(merged_late["jobs"][0]["status"], "running");
    }

    #[test]
    fn merges_desktop_compute_jobs_per_job_id_across_devices() {
        let phone_dir = tempfile::tempdir().unwrap();
        let desktop_dir = tempfile::tempdir().unwrap();
        let mut phone = crate::db::init_db(phone_dir.path().into()).unwrap();
        let mut desktop = crate::db::init_db(desktop_dir.path().into()).unwrap();
        let mut cloud = Snapshot::default();
        let mut phone_base = Baseline::default();
        let mut desktop_base = Baseline::default();

        // Phone enqueues job A and syncs to cloud.
        let job_a_pending = r#"{"updatedAt":100,"jobs":[{"id":"youtube_transcript:book-a","kind":"youtube_transcript","bookId":"book-a","bookTitle":"A","videoId":"aaaaaaaaaaa","status":"pending","createdAt":100,"updatedAt":100}]}"#;
        phone
            .execute(
                "INSERT OR REPLACE INTO kv (key, value) VALUES (?1, ?2)",
                params![DESKTOP_COMPUTE_JOBS_KEY, job_a_pending],
            )
            .unwrap();
        exchange(&mut phone, &mut cloud, &mut phone_base, "phone");
        exchange(&mut desktop, &mut cloud, &mut desktop_base, "desktop");

        // Concurrently: desktop marks job A done, while phone enqueues job B.
        let job_a_done = r#"{"updatedAt":200,"jobs":[{"id":"youtube_transcript:book-a","kind":"youtube_transcript","bookId":"book-a","bookTitle":"A","videoId":"aaaaaaaaaaa","status":"done","createdAt":100,"updatedAt":200,"cueCount":42}]}"#;
        desktop
            .execute(
                "INSERT OR REPLACE INTO kv (key, value) VALUES (?1, ?2)",
                params![DESKTOP_COMPUTE_JOBS_KEY, job_a_done],
            )
            .unwrap();
        let phone_with_b = r#"{"updatedAt":210,"jobs":[{"id":"youtube_transcript:book-a","kind":"youtube_transcript","bookId":"book-a","bookTitle":"A","videoId":"aaaaaaaaaaa","status":"pending","createdAt":100,"updatedAt":100},{"id":"youtube_transcript:book-b","kind":"youtube_transcript","bookId":"book-b","bookTitle":"B","videoId":"bbbbbbbbbbb","status":"pending","createdAt":210,"updatedAt":210}]}"#;
        phone
            .execute(
                "INSERT OR REPLACE INTO kv (key, value) VALUES (?1, ?2)",
                params![DESKTOP_COMPUTE_JOBS_KEY, phone_with_b],
            )
            .unwrap();

        exchange(&mut desktop, &mut cloud, &mut desktop_base, "desktop");
        exchange(&mut phone, &mut cloud, &mut phone_base, "phone");
        exchange(&mut desktop, &mut cloud, &mut desktop_base, "desktop");

        let desktop_jobs = read_kv::<Value>(&desktop, DESKTOP_COMPUTE_JOBS_KEY)
            .unwrap()
            .unwrap();
        let list = desktop_jobs["jobs"].as_array().unwrap();
        assert_eq!(list.len(), 2);
        let a = list
            .iter()
            .find(|j| j["bookId"] == "book-a")
            .expect("book-a job");
        let b = list
            .iter()
            .find(|j| j["bookId"] == "book-b")
            .expect("book-b job");
        assert_eq!(a["status"], "done");
        assert_eq!(a["cueCount"], 42);
        assert_eq!(b["status"], "pending");
    }

    #[test]
    fn phone_role_keeps_its_translations_local_but_still_receives_the_desktop() {
        let desktop_dir = tempfile::tempdir().unwrap();
        let phone_dir = tempfile::tempdir().unwrap();
        let mut desktop = crate::db::init_db(desktop_dir.path().into()).unwrap();
        let mut phone = crate::db::init_db(phone_dir.path().into()).unwrap();
        let mut cloud = Snapshot::default();
        let mut desktop_base = Baseline::default();
        let mut phone_base = Baseline::default();

        add_book(&desktop, "public", 10, false);
        add_book(&phone, "public", 10, false);

        let desktop_key = "book_translation_v1:6:public:zh:0";
        let desktop_val = json!({ "chapterIndex": 0, "language": "zh", "blocks": [], "updatedAt": 100 });
        write_kv(&desktop, desktop_key, &desktop_val).unwrap();

        // The desktop publishes its translation to the cloud.
        exchange(&mut desktop, &mut cloud, &mut desktop_base, "desktop");
        assert!(cloud.translations.contains_key(desktop_key));

        // The phone produces its own translation but never uploads it…
        let phone_key = "book_translation_v1:6:public:en:0";
        let phone_val = json!({ "chapterIndex": 0, "language": "en", "blocks": [], "updatedAt": 200 });
        write_kv(&phone, phone_key, &phone_val).unwrap();
        exchange_as(&mut phone, &mut cloud, &mut phone_base, "phone", false);
        assert!(
            !cloud.translations.contains_key(phone_key),
            "the phone's temporary translation must stay off the cloud"
        );
        // …and never tombstones what the desktop produced either.
        assert!(cloud.translations.contains_key(desktop_key));

        // The phone still receives the desktop's translation.
        assert!(read_kv::<Value>(&phone, desktop_key).unwrap().is_some());
        assert!(read_kv::<Value>(&phone, phone_key).unwrap().is_some());

        // A later desktop sync does not clobber the phone's local entry.
        exchange_as(&mut phone, &mut cloud, &mut phone_base, "phone", false);
        assert!(read_kv::<Value>(&phone, desktop_key).unwrap().is_some());
        assert!(read_kv::<Value>(&phone, phone_key).unwrap().is_some());
    }

    #[test]
    fn converges_device_bus_secret_and_protects_ai_api_keys_by_default() {
        let dir_a = tempfile::tempdir().unwrap();
        let dir_b = tempfile::tempdir().unwrap();
        let mut dev_a = crate::db::init_db(dir_a.path().to_path_buf()).unwrap();
        let mut dev_b = crate::db::init_db(dir_b.path().to_path_buf()).unwrap();
        let mut cloud = Snapshot::default();
        let mut base_a = Baseline::default();
        let mut base_b = Baseline::default();

        // Both devices independently generate bus secrets and have local AI API keys.
        write_kv(
            &dev_a,
            DEVICE_BUS_SECRET_KEY,
            &json!({ "secret": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "createdAt": 100 }),
        )
        .unwrap();
        write_kv(
            &dev_b,
            DEVICE_BUS_SECRET_KEY,
            &json!({ "secret": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", "createdAt": 200 }),
        )
        .unwrap();
        write_kv(
            &dev_a,
            "ai_settings",
            &json!({ "model": "gpt-5", "apiKey": "sk-secret-from-a" }),
        )
        .unwrap();
        write_kv(
            &dev_b,
            "ai_settings",
            &json!({ "model": "gpt-4o", "apiKey": "sk-local-on-b" }),
        )
        .unwrap();

        exchange(&mut dev_a, &mut cloud, &mut base_a, "dev-a");
        exchange(&mut dev_b, &mut cloud, &mut base_b, "dev-b");
        exchange(&mut dev_a, &mut cloud, &mut base_a, "dev-a");

        // Both converge on the older deterministic bus secret.
        let sec_a = read_kv::<Value>(&dev_a, DEVICE_BUS_SECRET_KEY).unwrap().unwrap();
        let sec_b = read_kv::<Value>(&dev_b, DEVICE_BUS_SECRET_KEY).unwrap().unwrap();
        assert_eq!(sec_a["secret"], "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
        assert_eq!(sec_b["secret"], "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");

        // Cloud snapshot stripped apiKey by default, and device B kept its own local apiKey.
        let cloud_ai: Value =
            serde_json::from_str(cloud.settings["ai_settings"].value.as_deref().unwrap()).unwrap();
        assert!(cloud_ai.get("apiKey").is_none());
        let local_b_ai = read_kv::<Value>(&dev_b, "ai_settings").unwrap().unwrap();
        assert_eq!(local_b_ai["apiKey"], "sk-local-on-b");
    }
}
