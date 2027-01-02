use rusqlite::{params, Connection, OpenFlags, OptionalExtension};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::borrow::Cow;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;
use tauri::ipc::{InvokeBody, Request, Response};
use tauri::Manager;

pub struct DbState(pub Arc<Mutex<Connection>>);
const DB_FILE: &str = "plip.db";
/// Bumped in the same transaction as a local sidecar record change.
/// A sync that read an older library state retries before applying it.
const LIBRARY_EPOCH_KEY: &str = "library_epoch";
const BOOK_EPOCH_PREFIX: &str = "book_epoch:";
const CHAPTERS_REV_PREFIX: &str = "chapters_rev:";
pub(crate) const DELETED_BOOKS_KV_KEY: &str = "deleted_books_v1";
pub(crate) const DELETED_COLLECTIONS_KV_KEY: &str = "deleted_collections_v1";
pub(crate) const DELETED_ANNOTATIONS_KV_KEY: &str = "deleted_annotations_v1";
pub(crate) const DELETED_BOOKMARKS_KV_KEY: &str = "deleted_bookmarks_v1";
pub(crate) const MAX_BOOK_TOMBSTONES: usize = 500;
pub(crate) const MAX_COLLECTION_TOMBSTONES: usize = 200;
pub(crate) const MAX_CHILD_ENTRY_TOMBSTONES: usize = 500;

pub(crate) fn parse_deletion_tombstones(raw: Option<&str>) -> BTreeMap<String, u64> {
    let Some(raw) = raw else {
        return BTreeMap::new();
    };
    let Ok(serde_json::Value::Object(map)) = serde_json::from_str::<serde_json::Value>(raw) else {
        return BTreeMap::new();
    };
    let mut tombstones = BTreeMap::new();
    for (id, value) in map {
        if id.is_empty() {
            continue;
        }
        let ts = value
            .as_u64()
            .or_else(|| value.as_i64().filter(|n| *n >= 0).map(|n| n as u64));
        if let Some(ts) = ts {
            tombstones.insert(id, ts);
        }
    }
    tombstones
}

pub(crate) fn prune_deletion_tombstones(tombstones: &mut BTreeMap<String, u64>, max_entries: usize) {
    if tombstones.len() <= max_entries {
        return;
    }
    let mut entries: Vec<(String, u64)> = tombstones.iter().map(|(k, v)| (k.clone(), *v)).collect();
    entries.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| b.0.cmp(&a.0)));
    entries.truncate(max_entries);
    *tombstones = entries.into_iter().collect();
}

pub(crate) fn load_deletion_tombstones(
    conn: &Connection,
    kv_key: &str,
) -> rusqlite::Result<BTreeMap<String, u64>> {
    let raw: Option<String> = conn
        .query_row("SELECT value FROM kv WHERE key = ?1", [kv_key], |row| row.get(0))
        .optional()?;
    Ok(parse_deletion_tombstones(raw.as_deref()))
}

pub(crate) fn record_deletion_tombstone(
    tx: &rusqlite::Transaction<'_>,
    kv_key: &str,
    id: &str,
    deleted_at: u64,
    max_entries: usize,
) -> rusqlite::Result<()> {
    if id.is_empty() {
        return Ok(());
    }
    let mut tombstones = load_deletion_tombstones(tx, kv_key)?;
    let next_ts = tombstones.get(id).copied().unwrap_or(0).max(deleted_at);
    tombstones.insert(id.to_owned(), next_ts);
    prune_deletion_tombstones(&mut tombstones, max_entries);
    if let Ok(payload) = serde_json::to_string(&tombstones) {
        tx.execute(
            "INSERT OR REPLACE INTO kv (key, value) VALUES (?1, ?2)",
            params![kv_key, payload],
        )?;
    }
    Ok(())
}

pub(crate) fn clear_deletion_tombstone(
    tx: &rusqlite::Transaction<'_>,
    kv_key: &str,
    id: &str,
) -> rusqlite::Result<()> {
    if id.is_empty() {
        return Ok(());
    }
    let mut tombstones = load_deletion_tombstones(tx, kv_key)?;
    if tombstones.remove(id).is_none() {
        return Ok(());
    }
    if let Ok(payload) = serde_json::to_string(&tombstones) {
        tx.execute(
            "INSERT OR REPLACE INTO kv (key, value) VALUES (?1, ?2)",
            params![kv_key, payload],
        )?;
    }
    Ok(())
}

pub(crate) fn chapters_revs(conn: &Connection) -> rusqlite::Result<BTreeMap<String, u64>> {
    let mut stmt = conn.prepare_cached(
        "SELECT key, value FROM kv WHERE key >= 'chapters_rev:' AND key < 'chapters_rev;'",
    )?;
    let rows = stmt.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))?;
    let mut out = BTreeMap::new();
    for row in rows {
        let (key, value) = row?;
        if let (Some(book_id), Ok(rev)) = (key.strip_prefix(CHAPTERS_REV_PREFIX), value.parse::<u64>()) {
            out.insert(book_id.to_owned(), rev);
        }
    }
    Ok(out)
}

pub(crate) fn library_epoch(conn: &Connection) -> rusqlite::Result<u64> {
    let value: Option<String> = conn
        .query_row(
            "SELECT value FROM kv WHERE key = ?1",
            [LIBRARY_EPOCH_KEY],
            |row| row.get(0),
        )
        .optional()?;
    Ok(value.and_then(|text| text.parse().ok()).unwrap_or(0))
}

pub(crate) fn bump_library_epoch(tx: &rusqlite::Transaction<'_>) -> rusqlite::Result<()> {
    let next = library_epoch(tx)? + 1;
    tx.execute(
        "INSERT OR REPLACE INTO kv (key, value) VALUES (?1, ?2)",
        params![LIBRARY_EPOCH_KEY, next.to_string()],
    )?;
    Ok(())
}

pub(crate) fn bump_book_epoch(tx: &rusqlite::Transaction<'_>, book_id: &str) -> rusqlite::Result<()> {
    let key = format!("{BOOK_EPOCH_PREFIX}{book_id}");
    let current: Option<String> = tx
        .query_row("SELECT value FROM kv WHERE key = ?1", [&key], |row| row.get(0))
        .optional()?;
    let next = current.and_then(|text| text.parse::<u64>().ok()).unwrap_or(0) + 1;
    tx.execute(
        "INSERT OR REPLACE INTO kv (key, value) VALUES (?1, ?2)",
        params![key, next.to_string()],
    )?;
    Ok(())
}

pub(crate) fn book_epochs(conn: &Connection) -> rusqlite::Result<BTreeMap<String, u64>> {
    let mut stmt = conn.prepare_cached(
        "SELECT key, value FROM kv WHERE key >= 'book_epoch:' AND key < 'book_epoch;'",
    )?;
    let rows = stmt.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))?;
    let mut out = BTreeMap::new();
    for row in rows {
        let (key, value) = row?;
        if let (Some(book_id), Ok(epoch)) = (key.strip_prefix(BOOK_EPOCH_PREFIX), value.parse::<u64>()) {
            out.insert(book_id.to_owned(), epoch);
        }
    }
    Ok(out)
}
const MAX_IDLE_READ_CONNECTIONS: usize = if cfg!(any(target_os = "ios", target_os = "android")) {
    2
} else {
    4
};

fn read_pool() -> &'static Mutex<HashMap<PathBuf, Vec<Connection>>> {
    static POOL: OnceLock<Mutex<HashMap<PathBuf, Vec<Connection>>>> = OnceLock::new();
    POOL.get_or_init(|| Mutex::new(HashMap::new()))
}

fn open_read_connection(path: &Path) -> rusqlite::Result<Connection> {
    let conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let _ = conn.busy_timeout(Duration::from_secs(5));
    let pragmas = if cfg!(any(target_os = "ios", target_os = "android")) {
        "PRAGMA query_only = ON;
         PRAGMA temp_store = MEMORY;
         PRAGMA cache_size = -4000;
         PRAGMA mmap_size = 16777216;"
    } else {
        "PRAGMA query_only = ON;
         PRAGMA temp_store = MEMORY;
         PRAGMA cache_size = -8000;
         PRAGMA mmap_size = 67108864;"
    };
    let _ = conn.execute_batch(pragmas);
    Ok(conn)
}

/// Drop cached read-only connections and shrink SQLite page caches when the
/// OS signals memory pressure.
pub fn release_memory_under_pressure(state: &DbState) {
    if let Ok(mut guard) = read_pool().try_lock() {
        guard.clear();
    }
    if let Ok(conn) = state.0.try_lock() {
        let _ = conn.execute_batch("PRAGMA shrink_memory;");
    }
}

/// Let SQLite refresh query-planner statistics on clean shutdown without
/// blocking app exit if another thread holds the connection.
pub fn optimize_on_shutdown(state: &DbState) {
    if let Ok(mut guard) = read_pool().try_lock() {
        guard.clear();
    }
    if let Ok(conn) = state.0.try_lock() {
        let _ = conn.execute_batch("PRAGMA optimize;");
    }
}

fn checkout_read_connection(path: &Path) -> rusqlite::Result<Connection> {
    if let Ok(mut guard) = read_pool().lock() {
        if let Some(conn) = guard.get_mut(path).and_then(Vec::pop) {
            return Ok(conn);
        }
    }
    open_read_connection(path)
}

fn return_read_connection(path: PathBuf, conn: Connection) {
    if let Ok(mut guard) = read_pool().lock() {
        let bucket = guard.entry(path).or_default();
        if bucket.len() < MAX_IDLE_READ_CONNECTIONS {
            bucket.push(conn);
        }
    }
}

pub(crate) async fn read_database<T: Send + 'static>(
    app: &tauri::AppHandle,
    read: impl FnOnce(&mut Connection) -> rusqlite::Result<T> + Send + 'static,
) -> Result<T, String> {
    let path = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join(DB_FILE);
    tauri::async_runtime::spawn_blocking(move || {
        let mut conn = checkout_read_connection(&path).map_err(|e| e.to_string())?;
        let outcome = read(&mut conn);
        if outcome.is_ok() {
            return_read_connection(path, conn);
        }
        outcome.map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

pub(crate) async fn with_db<T: Send + 'static>(
    app: &tauri::AppHandle,
    work: impl FnOnce(&mut Connection) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<DbState>();
        let mut conn = state.0.lock().map_err(|e| e.to_string())?;
        work(&mut conn)
    })
    .await
    .map_err(|e| e.to_string())?
}

fn read_json_rows(
    conn: &Connection,
    query: &str,
    arguments: impl rusqlite::Params,
) -> rusqlite::Result<Response> {
    let mut statement = conn.prepare_cached(query)?;
    let mut rows = statement.query(arguments)?;
    // The rows already contain JSON. Return the array as raw UTF-8 to avoid
    // escaping each row as a JSON string and parsing it again in the webview.
    let mut out = Vec::with_capacity(4096);
    out.push(b'[');
    while let Some(row) = rows.next()? {
        if out.len() > 1 {
            out.push(b',');
        }
        let value = row.get_ref(0)?.as_str()?;
        out.extend_from_slice(value.as_bytes());
    }
    out.push(b']');
    Ok(Response::new(out))
}

pub fn init_db(app_dir: PathBuf) -> Result<Connection, String> {
    std::fs::create_dir_all(&app_dir).map_err(|e| format!("Failed to create app dir: {e}"))?;
    let db_path = app_dir.join(DB_FILE);
    let mut conn = Connection::open(db_path).map_err(|e| format!("Failed to open SQLite DB: {e}"))?;

    let writer_memory_pragmas = if cfg!(any(target_os = "ios", target_os = "android")) {
        "PRAGMA cache_size = -12000;
         PRAGMA mmap_size = 33554432;
         PRAGMA journal_size_limit = 16777216;"
    } else {
        "PRAGMA cache_size = -32000;
         PRAGMA mmap_size = 134217728;
         PRAGMA journal_size_limit = 67108864;"
    };
    conn.execute_batch(writer_memory_pragmas)
        .map_err(|e| format!("Failed to configure SQLite memory pragmas: {e}"))?;

    conn.execute_batch(
        "
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        PRAGMA busy_timeout = 5000;
        PRAGMA temp_store = MEMORY;

        CREATE TABLE IF NOT EXISTS books (
            id TEXT PRIMARY KEY,
            updated_at INTEGER NOT NULL,
            data TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_books_updated_at ON books(updated_at DESC, id);

        CREATE TABLE IF NOT EXISTS chapters (
            id TEXT PRIMARY KEY,
            book_id TEXT NOT NULL,
            chapter_index INTEGER NOT NULL,
            data TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_chapters_book ON chapters(book_id, chapter_index);

        CREATE TRIGGER IF NOT EXISTS trg_chapters_insert AFTER INSERT ON chapters
        BEGIN
            INSERT INTO kv (key, value) VALUES ('chapters_rev:' || NEW.book_id, '1')
            ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT);
        END;
        CREATE TRIGGER IF NOT EXISTS trg_chapters_update AFTER UPDATE ON chapters
        BEGIN
            INSERT INTO kv (key, value) VALUES ('chapters_rev:' || NEW.book_id, '1')
            ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT);
        END;
        CREATE TRIGGER IF NOT EXISTS trg_chapters_delete AFTER DELETE ON chapters
        BEGIN
            INSERT INTO kv (key, value) VALUES ('chapters_rev:' || OLD.book_id, '1')
            ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT);
        END;

        CREATE TABLE IF NOT EXISTS collections (
            id TEXT PRIMARY KEY,
            updated_at INTEGER NOT NULL,
            data TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_collections_updated_at ON collections(updated_at DESC, id);

        CREATE TABLE IF NOT EXISTS pending_book_imports (
            book_id TEXT PRIMARY KEY,
            updated_at INTEGER NOT NULL,
            data TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS ios_import_receipts (
            inbox_id TEXT PRIMARY KEY
        );

        CREATE TABLE IF NOT EXISTS original_pdfs (
            book_id TEXT PRIMARY KEY,
            data BLOB NOT NULL
        );

        CREATE TABLE IF NOT EXISTS annotations (
            id TEXT PRIMARY KEY,
            book_id TEXT NOT NULL,
            data TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_annotations_book ON annotations(book_id);

        CREATE TABLE IF NOT EXISTS bookmarks (
            id TEXT PRIMARY KEY,
            book_id TEXT NOT NULL,
            data TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_bookmarks_book ON bookmarks(book_id);

        CREATE TABLE IF NOT EXISTS ai_chats (
            book_id TEXT PRIMARY KEY,
            data TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS kv (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS rag_chunks (
            id TEXT PRIMARY KEY,
            book_id TEXT NOT NULL,
            book_title TEXT NOT NULL,
            chapter_index INTEGER NOT NULL,
            chapter_title TEXT NOT NULL,
            block_start INTEGER NOT NULL,
            block_end INTEGER NOT NULL,
            content TEXT NOT NULL,
            tokens_json TEXT NOT NULL,
            char_count INTEGER NOT NULL,
            embedding BLOB,
            embedding_model TEXT,
            updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_rag_chunks_book ON rag_chunks(book_id);
        CREATE INDEX IF NOT EXISTS idx_rag_chunks_embedded ON rag_chunks(book_id, embedding_model, id) WHERE embedding IS NOT NULL;
        CREATE VIRTUAL TABLE IF NOT EXISTS rag_chunks_fts USING fts5(
            chunk_id UNINDEXED,
            book_id UNINDEXED,
            tokens,
            tokenize='unicode61'
        );
        CREATE TABLE IF NOT EXISTS pending_rag_indexes (
            book_id TEXT PRIMARY KEY
        );
        CREATE TABLE IF NOT EXISTS rag_indexed_books (
            book_id TEXT PRIMARY KEY,
            chunk_count INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
        );
        ",
    )
    .map_err(|e| format!("Failed to initialize DB schema: {e}"))?;
    seed_rag_indexed_books(&mut conn);
    discard_pending_imports(&mut conn).map_err(|e| format!("Failed to recover book imports: {e}"))?;
    migrate_legacy_original_pdfs_to_disk(&mut conn);
    fix_protocol_relative_covers(&mut conn);

    Ok(conn)
}

/// One-time migration: seed `rag_indexed_books` from books that already have
/// chunks in `rag_chunks` (and are not awaiting re-index).
fn seed_rag_indexed_books(conn: &mut Connection) {
    const MIGRATION_KEY: &str = "migration:rag_indexed_books_v1";
    let already_done: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM kv WHERE key = ?1)",
            [MIGRATION_KEY],
            |row| row.get(0),
        )
        .unwrap_or(false);
    if already_done {
        return;
    }
    if let Ok(tx) = conn.transaction() {
        let _ = tx.execute(
            "INSERT OR IGNORE INTO rag_indexed_books (book_id, chunk_count, updated_at)
             SELECT book_id, COUNT(*), MAX(updated_at)
             FROM rag_chunks
             WHERE book_id NOT IN (SELECT book_id FROM pending_rag_indexes)
             GROUP BY book_id",
            [],
        );
        let _ = tx.execute(
            "INSERT OR REPLACE INTO kv (key, value) VALUES (?1, '1')",
            [MIGRATION_KEY],
        );
        let _ = tx.commit();
    }
}

/// YouTube hands out protocol-relative image URLs ("//host/path") for channel
/// avatars, which a webview cannot load. Older collections stored them as
/// they came, so they are upgraded once here.
fn fix_protocol_relative_covers(conn: &mut Connection) {
    const MIGRATION_KEY: &str = "migration:protocol_relative_covers_v1";
    let already_done: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM kv WHERE key = ?1)",
            [MIGRATION_KEY],
            |row| row.get(0),
        )
        .unwrap_or(false);
    if already_done {
        return;
    }
    let Ok(mut statement) = conn.prepare("SELECT id, data FROM collections") else {
        return;
    };
    let Ok(mut rows) = statement.query([]) else { return };
    let mut fixes: Vec<(String, String)> = Vec::new();
    while let Ok(Some(row)) = rows.next() {
        let id: String = row.get(0).unwrap_or_default();
        let data: String = row.get(1).unwrap_or_default();
        if !data.contains("\"cover\":\"//") {
            continue;
        }
        if let Ok(mut value) = serde_json::from_str::<serde_json::Value>(&data) {
            if let Some(cover) = value.get("cover").and_then(|v| v.as_str()) {
                if cover.starts_with("//") {
                    let fixed = format!("https:{cover}");
                    if let Some(cover) = value.get_mut("cover") {
                        *cover = serde_json::Value::String(fixed.clone());
                    }
                    if let Ok(new_data) = serde_json::to_string(&value) {
                        fixes.push((id, new_data));
                    }
                }
            }
        }
    }
    drop(rows);
    drop(statement);
    if let Ok(tx) = conn.transaction() {
        for (id, data) in fixes {
            let _ = tx.execute(
                "UPDATE collections SET data = ?2 WHERE id = ?1",
                params![id, data],
            );
        }
        let _ = tx.execute(
            "INSERT OR REPLACE INTO kv (key, value) VALUES (?1, '1')",
            [MIGRATION_KEY],
        );
        let _ = tx.commit();
    }
}

fn discard_pending_imports(conn: &mut Connection) -> rusqlite::Result<()> {
    let pending_ids: Vec<String> = {
        let mut stmt = conn.prepare("SELECT book_id FROM pending_book_imports")?;
        let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
        rows.flatten().collect()
    };
    let tx = conn.transaction()?;
    tx.execute_batch(
        "DELETE FROM chapters WHERE book_id IN (SELECT book_id FROM pending_book_imports);
         DELETE FROM original_pdfs WHERE book_id IN (SELECT book_id FROM pending_book_imports);
         DELETE FROM pending_book_imports;",
    )?;
    tx.commit()?;
    if let Some(dir) = originals_dir_from_conn(conn) {
        for book_id in pending_ids {
            remove_original_files_in_dir(&dir, &book_id);
        }
    }
    Ok(())
}

/// Move any legacy PDF BLOBs out of SQLite `original_pdfs` into standalone
/// `Originals/<book_id>.pdf` files so `plip.db` stays small and WAL writes stay fast.
fn migrate_legacy_original_pdfs_to_disk(conn: &mut Connection) {
    let Some(dir) = originals_dir_from_conn(conn) else {
        return;
    };
    let legacy_ids: Vec<String> = {
        let Ok(mut stmt) = conn.prepare("SELECT book_id FROM original_pdfs") else {
            return;
        };
        let Ok(rows) = stmt.query_map([], |row| row.get::<_, String>(0)) else {
            return;
        };
        rows.flatten().collect()
    };
    if legacy_ids.is_empty() {
        return;
    }
    for book_id in legacy_ids {
        if !crate::book_id::valid_book_id(&book_id) {
            let _ = conn.execute("DELETE FROM original_pdfs WHERE book_id = ?1", [&book_id]);
            continue;
        }
        let Some(pdf_path) = original_pdf_path(&dir, &book_id) else {
            continue;
        };
        if !pdf_path.is_file() {
            let Ok(Some(bytes)) = conn
                .query_row(
                    "SELECT data FROM original_pdfs WHERE book_id = ?1",
                    [&book_id],
                    |row| row.get::<_, Vec<u8>>(0),
                )
                .optional()
            else {
                continue;
            };
            if bytes.is_empty() {
                let _ = conn.execute("DELETE FROM original_pdfs WHERE book_id = ?1", [&book_id]);
                continue;
            }
            if write_original_pdf_file(&dir, &book_id, &bytes).is_err() {
                continue;
            }
        }
        let _ = conn.execute("DELETE FROM original_pdfs WHERE book_id = ?1", [&book_id]);
    }
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BookImportMetadata {
    updated_at: i64,
    json: String,
}

#[tauri::command]
pub async fn db_save_book_with_chapters(
    app: tauri::AppHandle,
    book_id: String,
    metadata: Option<BookImportMetadata>,
    chapters: Vec<(String, i64, String)>,
    replace_existing: Option<bool>,
) -> Result<(), String> {
    let replace_existing = replace_existing.unwrap_or(true);
    with_db(&app, move |conn| {
        save_book_batch(conn, &book_id, metadata.as_ref(), &chapters, replace_existing)
    })
    .await
}

fn save_book_batch(
    conn: &mut Connection,
    book_id: &str,
    metadata: Option<&BookImportMetadata>,
    chapters: &[(String, i64, String)],
    replace_existing: bool,
) -> Result<(), String> {
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    // Before inserting or replacing chapter rows, verify that no incoming chapter ID
    // already belongs to a different book (and reject duplicate IDs within the same
    // batch). Any collision aborts and rolls back the transaction so existing books
    // remain completely untouched.
    {
        let mut seen_ids = HashSet::with_capacity(chapters.len());
        let mut owner_stmt = tx
            .prepare_cached("SELECT book_id FROM chapters WHERE id = ?1")
            .map_err(|e| e.to_string())?;
        for (id, _, _) in chapters {
            if !seen_ids.insert(id.as_str()) {
                return Err(format!("Duplicate chapter ID in batch: {id}"));
            }
            if let Some(existing_book_id) = owner_stmt
                .query_row([id], |row| row.get::<_, String>(0))
                .optional()
                .map_err(|e| e.to_string())?
            {
                if existing_book_id != book_id {
                    return Err(format!(
                        "Chapter ID collision: chapter '{id}' already belongs to another book"
                    ));
                }
            }
        }
    }
    if let Some(metadata) = metadata {
        let inserted = tx
            .execute(
                "INSERT INTO pending_book_imports (book_id, updated_at, data)
                 SELECT ?1, ?2, ?3 WHERE NOT EXISTS (SELECT 1 FROM books WHERE id = ?1)",
                params![book_id, metadata.updated_at, metadata.json],
            )
            .map_err(|e| e.to_string())?;
        if inserted == 0 {
            return Err(rusqlite::Error::InvalidQuery.to_string());
        }
    }
    // Metadata-less updates must target a book that exists: either a published
    // book row (subtitle refresh on an already-imported video) or an in-progress
    // pending import (second batch of a chunked import). Deleted or unknown books
    // are rejected so they cannot be resurrected; empty chapter sets are rejected
    // to avoid accidental wipes.
    if metadata.is_none() {
        let published = tx
            .query_row("SELECT 1 FROM books WHERE id = ?1", [book_id], |_| Ok(()))
            .is_ok();
        let importing = tx
            .query_row("SELECT 1 FROM pending_book_imports WHERE book_id = ?1", [book_id], |_| Ok(()))
            .is_ok();
        if (!published && !importing) || chapters.is_empty() {
            return Err(rusqlite::Error::InvalidQuery.to_string());
        }
        if published && replace_existing {
            // Subtitle refresh on an already-published video: replace the whole
            // chapter set. A parsed original is saved in batches, so only the
            // first batch replaces; the rest append. In-progress imports append
            // as well.
            tx.execute("DELETE FROM chapters WHERE book_id = ?1", [book_id])
                .map_err(|e| e.to_string())?;
            delete_book_rag_chunks(&tx, book_id).map_err(|e| e.to_string())?;
        }
        if published {
            tx.execute("DELETE FROM rag_indexed_books WHERE book_id = ?1", [book_id])
                .map_err(|e| e.to_string())?;
            tx.execute(
                "INSERT OR IGNORE INTO pending_rag_indexes (book_id) VALUES (?1)",
                [book_id],
            )
            .map_err(|e| e.to_string())?;
        }
    }
    {
        let mut stmt = tx
            .prepare_cached(
                "INSERT INTO chapters (id, book_id, chapter_index, data) VALUES (?1, ?2, ?3, ?4)",
            )
            .map_err(|e| e.to_string())?;
        for (id, index, json) in chapters {
            stmt.execute(params![id, book_id, index, json])
                .map_err(|e| e.to_string())?;
        }
    }
    tx.commit().map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn db_complete_book_import(
    app: tauri::AppHandle,
    book_id: String,
    chapter_count: usize,
    requires_original: bool,
    inbox_id: Option<String>,
) -> Result<(), String> {
    with_db(&app, move |conn| {
        complete_book_import(conn, &book_id, chapter_count, requires_original, inbox_id.as_deref())
            .map_err(|e| e.to_string())
    })
    .await
}

fn complete_book_import(
    conn: &mut Connection,
    book_id: &str,
    chapter_count: usize,
    requires_original: bool,
    inbox_id: Option<&str>,
) -> rusqlite::Result<()> {
    let has_pdf_file = requires_original
        && originals_dir_from_conn(conn)
            .and_then(|dir| original_pdf_path(&dir, book_id))
            .is_some_and(|path| path.is_file());
    let tx = conn.transaction()?;
    let inserted = tx.execute(
        "INSERT INTO books (id, updated_at, data)
         SELECT book_id, updated_at, data FROM pending_book_imports WHERE book_id = ?1
         AND (SELECT COUNT(*) FROM chapters WHERE book_id = ?1) = ?2
         AND (NOT ?3 OR ?4 OR EXISTS (SELECT 1 FROM original_pdfs WHERE book_id = ?1))",
        params![book_id, chapter_count, requires_original, has_pdf_file],
    )?;
    if inserted == 0 {
        return Err(rusqlite::Error::InvalidQuery);
    }
    if let Some(inbox_id) = inbox_id {
        tx.execute("INSERT INTO ios_import_receipts (inbox_id) VALUES (?1)", [inbox_id])?;
    }
    tx.execute("DELETE FROM rag_indexed_books WHERE book_id = ?1", [book_id])?;
    tx.execute("INSERT OR IGNORE INTO pending_rag_indexes (book_id) VALUES (?1)", [book_id])?;
    tx.execute("DELETE FROM pending_book_imports WHERE book_id = ?1", [book_id])?;
    clear_deletion_tombstone(&tx, DELETED_BOOKS_KV_KEY, book_id)?;
    tx.commit()
}

#[tauri::command]
pub async fn db_abort_book_import(app: tauri::AppHandle, book_id: String) -> Result<(), String> {
    let cleanup_app = app.clone();
    let cleanup_id = book_id.clone();
    let staged = with_db(&app, move |conn| {
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        let staged = tx
            .execute("DELETE FROM pending_book_imports WHERE book_id = ?1", [&book_id])
            .map_err(|e| e.to_string())?;
        if staged > 0 {
            delete_book(&tx, &book_id).map_err(|e| e.to_string())?;
        }
        tx.commit().map_err(|e| e.to_string())?;
        Ok(staged)
    })
    .await?;
    if staged > 0 {
        let _ = tauri::async_runtime::spawn_blocking(move || {
            remove_original_files(&cleanup_app, &cleanup_id);
        })
        .await;
    }
    Ok(())
}

fn externalize_cover_for_ipc(app: &tauri::AppHandle, raw_json: String) -> String {
    const INLINE_COVER_CACHE_THRESHOLD: usize = 4096;
    if !raw_json.contains("\"data:image/") || raw_json.len() <= INLINE_COVER_CACHE_THRESHOLD {
        return raw_json;
    }
    let Ok(mut value) = serde_json::from_str::<serde_json::Value>(&raw_json) else {
        return raw_json;
    };
    let Some(book_id) = value.get("id").and_then(|v| v.as_str()).map(str::to_owned) else {
        return raw_json;
    };
    let Some(cover) = value.get("coverDataUrl").and_then(|v| v.as_str()) else {
        return raw_json;
    };
    if !cover.starts_with("data:image/") || cover.len() <= INLINE_COVER_CACHE_THRESHOLD {
        return raw_json;
    }
    let Ok(name) = crate::book_assets::store_data_url(app, &book_id, cover) else {
        return raw_json;
    };
    let url = crate::book_assets::asset_url(&book_id, &name);
    if let Some(slot) = value.get_mut("coverDataUrl") {
        *slot = serde_json::Value::String(url);
    }
    serde_json::to_string(&value).unwrap_or(raw_json)
}

fn sanitize_book_patch_for_storage(patch_json: &str) -> String {
    if !patch_json.contains("plipasset://") {
        return patch_json.to_owned();
    }
    let Ok(mut value) = serde_json::from_str::<serde_json::Value>(patch_json) else {
        return patch_json.to_owned();
    };
    if let Some(obj) = value.as_object_mut() {
        if obj
            .get("coverDataUrl")
            .and_then(|v| v.as_str())
            .is_some_and(|s| s.starts_with("plipasset://"))
        {
            obj.remove("coverDataUrl");
            if let Ok(cleaned) = serde_json::to_string(&value) {
                return cleaned;
            }
        }
    }
    patch_json.to_owned()
}

#[tauri::command]
pub async fn db_get_book(app: tauri::AppHandle, book_id: String) -> Result<Response, String> {
    let asset_app = app.clone();
    read_database(&app, move |conn| {
        let mut stmt = conn.prepare_cached("SELECT data FROM books WHERE id = ?1")?;
        let raw: Option<String> = stmt.query_row([book_id], |row| row.get(0)).optional()?;
        let bytes = raw
            .map(|json| externalize_cover_for_ipc(&asset_app, json).into_bytes())
            .unwrap_or_default();
        Ok(Response::new(bytes))
    })
    .await
}

#[tauri::command]
pub async fn db_get_all_books(app: tauri::AppHandle) -> Result<Response, String> {
    let asset_app = app.clone();
    read_database(&app, move |conn| {
        let mut stmt = conn.prepare("SELECT data FROM books ORDER BY updated_at DESC")?;
        let mut rows = stmt.query([])?;
        let mut payload = Vec::new();
        payload.push(b'[');
        let mut first = true;
        while let Some(row) = rows.next()? {
            let raw: String = row.get(0)?;
            let prepared = externalize_cover_for_ipc(&asset_app, raw);
            if !first {
                payload.push(b',');
            }
            first = false;
            payload.extend_from_slice(prepared.as_bytes());
        }
        payload.push(b']');
        Ok(Response::new(payload))
    })
    .await
}

#[tauri::command]
pub async fn db_get_all_collections(app: tauri::AppHandle) -> Result<Response, String> {
    read_database(&app, |conn| {
        read_json_rows(conn, "SELECT data FROM collections ORDER BY updated_at DESC", [])
    })
    .await
}

/// Create or replace a collection. The whole metadata object is stored as
/// JSON, mirroring how books are stored.
#[tauri::command]
pub async fn db_save_collection(
    app: tauri::AppHandle,
    collection_json: String,
) -> Result<(), String> {
    with_db(&app, move |conn| {
        let meta: serde_json::Value = serde_json::from_str(&collection_json)
            .map_err(|e| format!("Invalid collection payload: {e}"))?;
        let id = meta
            .get("id")
            .and_then(|value| value.as_str())
            .ok_or_else(|| "Collection is missing an id".to_string())?;
        let updated_at = meta
            .get("updatedAt")
            .and_then(|value| value.as_i64())
            .unwrap_or(0);
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        tx.execute(
            "INSERT INTO collections (id, updated_at, data) VALUES (?1, ?2, ?3)
             ON CONFLICT(id) DO UPDATE SET updated_at = excluded.updated_at, data = excluded.data",
            params![id, updated_at, collection_json],
        )
        .map_err(|e| e.to_string())?;
        clear_deletion_tombstone(&tx, DELETED_COLLECTIONS_KV_KEY, id)
            .map_err(|e| e.to_string())?;
        bump_library_epoch(&tx).map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn db_delete_collection(app: tauri::AppHandle, collection_id: String) -> Result<(), String> {
    let deleted_at = crate::oauth_common::now_millis();
    with_db(&app, move |conn| {
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        let existing_updated: u64 = tx
            .query_row(
                "SELECT updated_at FROM collections WHERE id = ?1",
                params![&collection_id],
                |row| row.get::<_, i64>(0),
            )
            .optional()
            .map_err(|e| e.to_string())?
            .unwrap_or(0)
            .max(0) as u64;
        tx.execute(
            "DELETE FROM collections WHERE id = ?1",
            params![&collection_id],
        )
        .map_err(|e| e.to_string())?;
        record_deletion_tombstone(
            &tx,
            DELETED_COLLECTIONS_KV_KEY,
            &collection_id,
            deleted_at.max(existing_updated.saturating_add(1)),
            MAX_COLLECTION_TOMBSTONES,
        )
        .map_err(|e| e.to_string())?;
        bump_library_epoch(&tx).map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn db_update_book(
    app: tauri::AppHandle,
    book_id: String,
    patch_json: String,
    reading_seconds_delta: i64,
    minimum_progress_percent: Option<f64>,
) -> Result<Option<String>, String> {
    let asset_app = app.clone();
    let clean_patch = sanitize_book_patch_for_storage(&patch_json);
    with_db(&app, move |conn| {
        let tx = conn.transaction().map_err(|error| error.to_string())?;
        let updated = update_book(&tx, &book_id, &clean_patch, reading_seconds_delta, minimum_progress_percent)
            .map_err(|error| error.to_string())?;
        if updated.is_some() && (clean_patch != "{}" || minimum_progress_percent.is_some()) {
            bump_book_epoch(&tx, &book_id).map_err(|error| error.to_string())?;
        }
        tx.commit().map_err(|error| error.to_string())?;
        Ok(updated.map(|row| externalize_cover_for_ipc(&asset_app, row)))
    })
    .await
}

fn update_book(
    conn: &Connection,
    book_id: &str,
    patch_json: &str,
    reading_seconds_delta: i64,
    minimum_progress_percent: Option<f64>,
) -> rusqlite::Result<Option<String>> {
    conn.query_row(
        "UPDATE books
         SET data = json_patch(
             json_patch(data, ?2),
             json_patch(
                 CASE WHEN ?3 = 0 THEN '{}' ELSE
                     json_object('readingSeconds', COALESCE(json_extract(data, '$.readingSeconds'), 0) + ?3)
                 END,
                 CASE WHEN ?4 IS NULL THEN '{}' ELSE
                     json_object('progress', json_object(
                         'percent', MAX(COALESCE(json_extract(data, '$.progress.percent'), 0), ?4)
                     ))
                 END
             )
         ),
         updated_at = MAX(updated_at, COALESCE(json_extract(?2, '$.lastReadAt'), updated_at))
         WHERE id = ?1
         RETURNING data",
        params![book_id, patch_json, reading_seconds_delta, minimum_progress_percent],
        |row| row.get(0),
    )
    .optional()
}

#[tauri::command]
pub async fn db_delete_book(app: tauri::AppHandle, book_id: String) -> Result<(), String> {
    let archive_app = app.clone();
    let archive_book_id = book_id.clone();
    let media_app = app.clone();
    let media_book_id = book_id.clone();
    let assets_app = app.clone();
    let assets_book_id = book_id.clone();
    let deleted_at = crate::oauth_common::now_millis();
    with_db(&app, move |conn| {
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        let existing_updated: u64 = tx
            .query_row(
                "SELECT updated_at FROM books WHERE id = ?1",
                params![&book_id],
                |row| row.get::<_, i64>(0),
            )
            .optional()
            .map_err(|e| e.to_string())?
            .unwrap_or(0)
            .max(0) as u64;
        delete_book(&tx, &book_id).map_err(|e| e.to_string())?;
        record_deletion_tombstone(
            &tx,
            DELETED_BOOKS_KV_KEY,
            &book_id,
            deleted_at.max(existing_updated.saturating_add(1)),
            MAX_BOOK_TOMBSTONES,
        )
        .map_err(|e| e.to_string())?;
        // While the lock is still held, so a sync either loaded the old shelf
        // or waits and sees both the bump and the missing row.
        bump_book_epoch(&tx, &book_id).map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())
    })
    .await?;
    tauri::async_runtime::spawn_blocking(move || {
        if let Err(error) = crate::comic_archive::remove_local_archive(&archive_app, &archive_book_id) {
            eprintln!("Failed to remove the book's local comic archive: {error}");
        }
        if let Err(error) = crate::media_archive::remove_local_media(&media_app, &media_book_id) {
            eprintln!("Failed to remove the book's local media archive: {error}");
        }
        if let Err(error) = crate::book_assets::remove_book_assets(&assets_app, &assets_book_id) {
            eprintln!("Failed to remove the book's pictures: {error}");
        }
        remove_original_files(&assets_app, &assets_book_id);
    })
    .await
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// Remove a book's RAG chunks, indexed-book marker, and synchronized FTS5 entries
/// via indexed `rowid` lookup instead of scanning the unindexed `book_id` FTS5 column.
pub(crate) fn delete_book_rag_chunks(conn: &Connection, book_id: &str) -> rusqlite::Result<()> {
    conn.execute(
        "DELETE FROM rag_chunks_fts WHERE rowid IN (SELECT rowid FROM rag_chunks WHERE book_id = ?1)",
        params![book_id],
    )?;
    conn.execute("DELETE FROM rag_chunks WHERE book_id = ?1", params![book_id])?;
    conn.execute("DELETE FROM rag_indexed_books WHERE book_id = ?1", params![book_id])?;
    Ok(())
}

pub(crate) fn delete_book(tx: &rusqlite::Transaction<'_>, book_id: &str) -> rusqlite::Result<()> {
    tx.execute("DELETE FROM books WHERE id = ?1", params![book_id])?;
    tx.execute("DELETE FROM chapters WHERE book_id = ?1", params![book_id])?;
    tx.execute("DELETE FROM original_pdfs WHERE book_id = ?1", params![book_id])?;
    tx.execute("DELETE FROM annotations WHERE book_id = ?1", params![book_id])?;
    tx.execute("DELETE FROM bookmarks WHERE book_id = ?1", params![book_id])?;
    tx.execute("DELETE FROM ai_chats WHERE book_id = ?1", params![book_id])?;
    delete_book_rag_chunks(tx, book_id)?;
    tx.execute("DELETE FROM pending_rag_indexes WHERE book_id = ?1", params![book_id])?;
    let char_count = book_id.chars().count();
    let translation_prefix = format!("book_translation_v1:{char_count}:{book_id}:");
    let translation_upper = format!("book_translation_v1:{char_count}:{book_id};");
    tx.execute(
        "DELETE FROM kv WHERE key >= ?1 AND key < ?2",
        params![translation_prefix, translation_upper],
    )?;
    let study_prefix = format!("book_study_v1:{char_count}:{book_id}:");
    let study_upper = format!("book_study_v1:{char_count}:{book_id};");
    tx.execute(
        "DELETE FROM kv WHERE key >= ?1 AND key < ?2",
        params![study_prefix, study_upper],
    )?;
    let glossary_key = format!("book_glossary_v1:{char_count}:{book_id}");
    tx.execute("DELETE FROM kv WHERE key = ?1", params![glossary_key])?;
    Ok(())
}

mod originals;
#[allow(unused_imports)]
pub(crate) use originals::{
    is_known_pdf_book, list_original_pdf_book_ids, original_pdf_digest, original_pdf_file_size,
    original_pdf_path, original_pdf_size, originals_dir_from_conn, originals_root,
    read_original_file_at, read_original_pdf_chunk, read_original_pdf_file,
    read_original_pdf_file_chunk, write_original_pdf_file,
};
pub use originals::*;

mod comics;
#[cfg(target_os = "ios")]
pub(crate) use comics::read_chapter;
pub use comics::*;

mod annotations_kv;
#[allow(unused_imports)]
pub(crate) use annotations_kv::set_kv;
pub use annotations_kv::*;

mod search;
pub use search::*;

#[cfg(test)]
mod tests;
