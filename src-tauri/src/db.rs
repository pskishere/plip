use rusqlite::{params, Connection, OpenFlags, OptionalExtension};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::borrow::Cow;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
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
         PRAGMA mmap_size = 33554432;"
    } else {
        "PRAGMA cache_size = -32000;
         PRAGMA mmap_size = 134217728;"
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
        CREATE VIRTUAL TABLE IF NOT EXISTS rag_chunks_fts USING fts5(
            chunk_id UNINDEXED,
            book_id UNINDEXED,
            tokens,
            tokenize='unicode61'
        );
        CREATE TABLE IF NOT EXISTS pending_rag_indexes (
            book_id TEXT PRIMARY KEY
        );
        ",
    )
    .map_err(|e| format!("Failed to initialize DB schema: {e}"))?;
    discard_pending_imports(&mut conn).map_err(|e| format!("Failed to recover book imports: {e}"))?;
    fix_protocol_relative_covers(&mut conn);

    Ok(conn)
}

/// YouTube hands out protocol-relative image URLs ("//host/path") for channel
/// avatars, which a webview cannot load. Older collections stored them as
/// they came, so they are upgraded once here.
fn fix_protocol_relative_covers(conn: &mut Connection) {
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
    for (id, data) in fixes {
        let _ = conn.execute(
            "UPDATE collections SET data = ?2 WHERE id = ?1",
            params![id, data],
        );
    }
}

fn discard_pending_imports(conn: &mut Connection) -> rusqlite::Result<()> {
    let tx = conn.transaction()?;
    tx.execute_batch(
        "DELETE FROM chapters WHERE book_id IN (SELECT book_id FROM pending_book_imports);
         DELETE FROM original_pdfs WHERE book_id IN (SELECT book_id FROM pending_book_imports);
         DELETE FROM pending_book_imports;",
    )?;
    tx.commit()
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
            .map_err(|e| e.to_string())
    })
    .await
}

fn save_book_batch(
    conn: &mut Connection,
    book_id: &str,
    metadata: Option<&BookImportMetadata>,
    chapters: &[(String, i64, String)],
    replace_existing: bool,
) -> rusqlite::Result<()> {
    let tx = conn.transaction()?;
    if let Some(metadata) = metadata {
        let inserted = tx.execute(
            "INSERT INTO pending_book_imports (book_id, updated_at, data)
             SELECT ?1, ?2, ?3 WHERE NOT EXISTS (SELECT 1 FROM books WHERE id = ?1)",
            params![book_id, metadata.updated_at, metadata.json],
        )?;
        if inserted == 0 {
            return Err(rusqlite::Error::InvalidQuery);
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
            return Err(rusqlite::Error::InvalidQuery);
        }
        if published && replace_existing {
            // Subtitle refresh on an already-published video: replace the whole
            // chapter set. A parsed original is saved in batches, so only the
            // first batch replaces; the rest append. In-progress imports append
            // as well.
            tx.execute("DELETE FROM chapters WHERE book_id = ?1", [book_id])?;
        }
    }
    {
        let mut stmt = tx.prepare_cached(
            "INSERT INTO chapters (id, book_id, chapter_index, data) VALUES (?1, ?2, ?3, ?4)",
        )?;
        for (id, index, json) in chapters {
            stmt.execute(params![id, book_id, index, json])?;
        }
    }
    tx.commit()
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
    let tx = conn.transaction()?;
    let inserted = tx.execute(
        "INSERT INTO books (id, updated_at, data)
         SELECT book_id, updated_at, data FROM pending_book_imports WHERE book_id = ?1
         AND (SELECT COUNT(*) FROM chapters WHERE book_id = ?1) = ?2
         AND (NOT ?3 OR EXISTS (SELECT 1 FROM original_pdfs WHERE book_id = ?1))",
        params![book_id, chapter_count, requires_original],
    )?;
    if inserted == 0 {
        return Err(rusqlite::Error::InvalidQuery);
    }
    if let Some(inbox_id) = inbox_id {
        tx.execute("INSERT INTO ios_import_receipts (inbox_id) VALUES (?1)", [inbox_id])?;
    }
    tx.execute("INSERT OR IGNORE INTO pending_rag_indexes (book_id) VALUES (?1)", [book_id])?;
    tx.execute("DELETE FROM pending_book_imports WHERE book_id = ?1", [book_id])?;
    tx.commit()
}

#[tauri::command]
pub async fn db_abort_book_import(app: tauri::AppHandle, book_id: String) -> Result<(), String> {
    with_db(&app, move |conn| {
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        let staged = tx
            .execute("DELETE FROM pending_book_imports WHERE book_id = ?1", [&book_id])
            .map_err(|e| e.to_string())?;
        if staged > 0 {
            delete_book(&tx, &book_id).map_err(|e| e.to_string())?;
        }
        tx.commit().map_err(|e| e.to_string())
    })
    .await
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
        conn.execute(
            "INSERT INTO collections (id, updated_at, data) VALUES (?1, ?2, ?3)
             ON CONFLICT(id) DO UPDATE SET updated_at = excluded.updated_at, data = excluded.data",
            params![id, updated_at, collection_json],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn db_delete_collection(app: tauri::AppHandle, collection_id: String) -> Result<(), String> {
    with_db(&app, move |conn| {
        conn.execute(
            "DELETE FROM collections WHERE id = ?1",
            params![collection_id],
        )
        .map_err(|e| e.to_string())?;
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
    with_db(&app, move |conn| {
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        delete_book(&tx, &book_id).map_err(|e| e.to_string())?;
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

pub(crate) fn delete_book(tx: &rusqlite::Transaction<'_>, book_id: &str) -> rusqlite::Result<()> {
    tx.execute("DELETE FROM books WHERE id = ?1", params![book_id])?;
    tx.execute("DELETE FROM chapters WHERE book_id = ?1", params![book_id])?;
    tx.execute("DELETE FROM original_pdfs WHERE book_id = ?1", params![book_id])?;
    tx.execute("DELETE FROM annotations WHERE book_id = ?1", params![book_id])?;
    tx.execute("DELETE FROM bookmarks WHERE book_id = ?1", params![book_id])?;
    tx.execute("DELETE FROM ai_chats WHERE book_id = ?1", params![book_id])?;
    tx.execute("DELETE FROM rag_chunks WHERE book_id = ?1", params![book_id])?;
    tx.execute("DELETE FROM rag_chunks_fts WHERE book_id = ?1", params![book_id])?;
    tx.execute("DELETE FROM pending_rag_indexes WHERE book_id = ?1", params![book_id])?;
    let translation_prefix = format!("book_translation_v1:{}:{book_id}:", book_id.chars().count());
    let translation_upper = format!("book_translation_v1:{}:{book_id};", book_id.chars().count());
    tx.execute(
        "DELETE FROM kv WHERE key >= ?1 AND key < ?2",
        params![translation_prefix, translation_upper],
    )?;
    Ok(())
}

fn allowed_original_ext(ext: &str) -> bool {
    matches!(
        ext,
        "epub" | "mobi" | "fb2" | "azw" | "azw3" | "azw4" | "djvu" | "docx" | "doc" | "txt"
            | "md" | "html" | "rtf" | "odt" | "kfx"
    )
}

pub(crate) fn originals_root(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|path| path.join("Originals"))
        .map_err(|_| "无法保存原文件。".to_owned())
}

/// Write the imported book file next to the database. The bytes are not a row.
#[tauri::command]
pub async fn db_save_original_file(
    app: tauri::AppHandle,
    request: Request<'_>,
) -> Result<(), String> {
    let book_id = request
        .headers()
        .get("x-plip-book-id")
        .and_then(|header| header.to_str().ok())
        .ok_or_else(|| "无法保存原文件。".to_owned())?
        .to_owned();
    let ext = request
        .headers()
        .get("x-plip-ext")
        .and_then(|header| header.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    if !crate::book_id::valid_book_id(&book_id) || !allowed_original_ext(&ext) {
        return Err("无法保存原文件。".into());
    }
    let bytes: Vec<u8> = match request.body() {
        InvokeBody::Raw(bytes) => bytes.clone(),
        InvokeBody::Json(value) => Vec::<u8>::deserialize(value).map_err(|_| "无法保存原文件。")?,
    };
    if bytes.is_empty() {
        return Err("无法保存原文件。".into());
    }
    let dir = originals_root(&app)?;
    std::fs::create_dir_all(&dir).map_err(|_| "无法保存原文件。".to_owned())?;
    let path = dir.join(format!("{book_id}.{ext}"));
    std::fs::write(&path, bytes).map_err(|_| "无法保存原文件。".to_owned())?;
    Ok(())
}

/// Read one original book file back. A missing or rejected file is empty, so a
/// caller can tell "not here" from a failed read.
pub(crate) fn read_original_file_at(dir: &Path, book_id: &str, ext: &str) -> Result<Vec<u8>, String> {
    let ext = ext.to_ascii_lowercase();
    if !crate::book_id::valid_book_id(book_id) || !allowed_original_ext(&ext) {
        return Ok(Vec::new());
    }
    let path = dir.join(format!("{book_id}.{ext}"));
    match std::fs::read(&path) {
        Ok(bytes) => Ok(bytes),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(_) => Err("无法读取原文件。".to_owned()),
    }
}

#[tauri::command]
pub async fn db_read_original_file(
    app: tauri::AppHandle,
    book_id: String,
    ext: String,
) -> Result<Response, String> {
    let dir = originals_root(&app)?;
    let bytes = read_original_file_at(&dir, &book_id, &ext)?;
    Ok(Response::new(bytes))
}

fn remove_original_files(app: &tauri::AppHandle, book_id: &str) {
    if !crate::book_id::valid_book_id(book_id) {
        return;
    }
    let Ok(dir) = originals_root(app) else {
        return;
    };
    let Ok(read) = std::fs::read_dir(&dir) else {
        return;
    };
    let prefix = format!("{book_id}.");
    for entry in read.flatten() {
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        if name.starts_with(&prefix) {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

#[tauri::command]
pub async fn db_save_original_pdf(
    app: tauri::AppHandle,
    request: Request<'_>,
) -> Result<(), String> {
    let book_id = request
        .headers()
        .get("x-plip-book-id")
        .and_then(|header| header.to_str().ok())
        .ok_or_else(|| "无法打开 PDF 原文件。".to_owned())?
        .to_owned();
    let pdf: Vec<u8> = match request.body() {
        InvokeBody::Raw(bytes) => bytes.clone(),
        // Android's postMessage bridge serializes the ArrayBuffer as a JSON array.
        InvokeBody::Json(value) => Vec::<u8>::deserialize(value).map_err(|_| "无法打开 PDF 原文件。")?,
    };
    with_db(&app, move |conn| {
        let changed = conn
            .execute(
                "INSERT OR REPLACE INTO original_pdfs (book_id, data)
                 SELECT ?1, ?2 WHERE
                   EXISTS (SELECT 1 FROM books WHERE id = ?1 AND json_extract(data, '$.format') = 'pdf')
                   OR EXISTS (SELECT 1 FROM pending_book_imports WHERE book_id = ?1 AND json_extract(data, '$.format') = 'pdf')",
                params![book_id, pdf],
            )
            .map_err(|e| e.to_string())?;
        if changed == 0 {
            return Err("无法打开 PDF 原文件。".into());
        }
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn db_get_original_pdf(
    app: tauri::AppHandle,
    book_id: String,
) -> Result<Response, String> {
    read_database(&app, move |conn| {
        let pdf: Option<Vec<u8>> = conn
            .query_row(
                "SELECT data FROM original_pdfs WHERE book_id = ?1",
                params![book_id],
                |row| row.get(0),
            )
            .optional()?;
        Ok(Response::new(pdf.unwrap_or_default()))
    })
    .await
}

/// The digest of a book's original PDF, read from the database in pieces.
///
/// The PDF can be hundreds of megabytes, so the blob is hashed one chunk at a
/// time instead of being loaded whole. The cloud compares this digest to
/// decide whether the file still has to travel.
pub(crate) fn original_pdf_digest(conn: &Connection, book_id: &str) -> Result<Option<String>, String> {
    if !crate::book_id::valid_book_id(book_id) {
        return Ok(None);
    }
    let size = original_pdf_size(conn, book_id)?;
    let Some(size) = size else {
        return Ok(None);
    };
    if size == 0 {
        return Ok(None);
    }
    let mut hasher = Sha256::new();
    let mut offset = 0u64;
    while offset < size {
        let chunk = read_original_pdf_chunk(conn, book_id, offset as usize, PDF_CHUNK_BYTES)?
            .ok_or_else(|| "cloudDatabase".to_owned())?;
        if chunk.is_empty() {
            break;
        }
        hasher.update(&chunk);
        offset += chunk.len() as u64;
    }
    Ok(Some(format!("{:x}", hasher.finalize())))
}

/// How many bytes of an original PDF are read at once.
const PDF_CHUNK_BYTES: usize = 4 * 1024 * 1024;

/// Read a book's original PDF out of the database in pieces.
///
/// The cloud uploads the file in parts, so the caller reads one chunk at a
/// time instead of holding the whole PDF in memory. SQLite's `substr` slices
/// the blob without copying the rest of it.
pub(crate) fn read_original_pdf_chunk(
    conn: &Connection,
    book_id: &str,
    offset: usize,
    length: usize,
) -> Result<Option<Vec<u8>>, String> {
    if !crate::book_id::valid_book_id(book_id) {
        return Ok(None);
    }
    if length == 0 {
        return Ok(Some(Vec::new()));
    }
    // SQLite counts from one, so the first byte of the blob is at 1.
    let chunk: Option<Vec<u8>> = conn
        .query_row(
            "SELECT substr(data, ?2, ?3) FROM original_pdfs WHERE book_id = ?1",
            params![book_id, offset as i64 + 1, length as i64],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    Ok(chunk)
}

/// The size in bytes of a book's original PDF, when it has one.
pub(crate) fn original_pdf_size(conn: &Connection, book_id: &str) -> Result<Option<u64>, String> {
    let size: Option<i64> = conn
        .query_row(
            "SELECT length(data) FROM original_pdfs WHERE book_id = ?1",
            params![book_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    Ok(size.map(|value| value.max(0) as u64))
}

/// Store a book's original PDF that arrived from the cloud.
///
/// The book has to exist on this device with the PDF format, otherwise the
/// file would sit in the database without a book to belong to.
pub(crate) fn store_original_pdf_blob(
    tx: &rusqlite::Transaction<'_>,
    book_id: &str,
    pdf: &[u8],
) -> rusqlite::Result<()> {
    tx.execute(
        "INSERT OR REPLACE INTO original_pdfs (book_id, data)
         SELECT ?1, ?2 WHERE
           EXISTS (SELECT 1 FROM books WHERE id = ?1 AND json_extract(data, '$.format') = 'pdf')
           OR EXISTS (SELECT 1 FROM pending_book_imports WHERE book_id = ?1 AND json_extract(data, '$.format') = 'pdf')",
        params![book_id, pdf],
    )?;
    Ok(())
}

#[tauri::command]
pub async fn db_get_chapters_for_book(
    app: tauri::AppHandle,
    book_id: String,
) -> Result<Response, String> {
    read_database(&app, move |conn| {
        read_json_rows(
            conn,
            "SELECT data FROM chapters WHERE book_id = ?1 ORDER BY chapter_index ASC",
            [book_id],
        )
    })
    .await
}

#[tauri::command]
pub async fn db_get_chapter(
    app: tauri::AppHandle,
    book_id: String,
    chapter_index: usize,
) -> Result<Response, String> {
    read_database(&app, move |conn| {
        let json = select_chapter(conn, &book_id, chapter_index)?;
        Ok(Response::new(json.unwrap_or_default().into_bytes()))
    })
    .await
}

#[derive(Deserialize)]
struct ImageBookChapter<'a> {
    #[serde(borrow)]
    title: Cow<'a, str>,
    #[serde(borrow)]
    blocks: Vec<ImageBookBlock<'a>>,
}

#[derive(Deserialize)]
struct ImageBookBlock<'a> {
    #[serde(rename = "type")]
    kind: &'a str,
    #[serde(default, borrow)]
    text: Cow<'a, str>,
}

fn is_comic_digit(ch: char) -> bool {
    ch.is_ascii_digit() || ('０'..='９').contains(&ch)
}

fn is_cjk_numeral_or_digit(ch: char) -> bool {
    is_comic_digit(ch) || "一二三四五六七八九十百千万〇零兩两".contains(ch)
}

fn is_cjk_number_body(text: &str) -> bool {
    text.chars().any(is_cjk_numeral_or_digit)
        && text.chars().all(|ch| {
            is_cjk_numeral_or_digit(ch)
                || matches!(
                    ch,
                    ' ' | '\t' | '.' | '_' | '-' | '−' | '—' | '–' | '/' | '(' | ')' | '（' | '）'
                )
        })
}

fn is_comic_label_word(word: &str) -> bool {
    matches!(
        word,
        "page"
            | "pg"
            | "p"
            | "image"
            | "img"
            | "pic"
            | "picture"
            | "photo"
            | "scan"
            | "fig"
            | "figure"
            | "plate"
            | "slide"
            | "frame"
            | "panel"
            | "spread"
            | "sheet"
            | "vol"
            | "volume"
            | "v"
            | "ch"
            | "chap"
            | "chapter"
            | "c"
            | "ep"
            | "episode"
            | "part"
            | "pt"
            | "no"
            | "num"
            | "issue"
            | "book"
            | "bk"
            | "sec"
            | "section"
            | "file"
            | "cover"
            | "front"
            | "back"
            | "title"
            | "toc"
            | "index"
            | "split"
            | "text"
            | "item"
            | "left"
            | "right"
            | "l"
            | "r"
            | "a"
            | "b"
            | "end"
            | "fin"
            | "extra"
            | "omake"
            | "bonus"
            | "color"
            | "colour"
            | "raw"
            | "hq"
            | "hd"
    )
}

fn comic_page_label(text: &str, kind: &str, chapter_title: &str, book_title: &str) -> bool {
    let text = text.trim();
    if text.is_empty() {
        return true;
    }
    if !matches!(kind, "paragraph" | "heading") {
        return false;
    }
    let char_count = text.chars().count();
    if text == chapter_title.trim() && char_count <= 48 {
        return true;
    }
    if char_count > 24 {
        return false;
    }
    if char_count >= 2 && book_title.starts_with(text) {
        return true;
    }
    if matches!(
        text,
        "封面"
            | "总封面"
            | "總封面"
            | "封底"
            | "书名页"
            | "書名頁"
            | "扉页"
            | "扉頁"
            | "版权页"
            | "版權頁"
            | "目录"
            | "目錄"
            | "插图"
            | "插圖"
            | "彩页"
            | "彩頁"
            | "卷首"
            | "卷末"
            | "完"
            | "表紙"
            | "裏表紙"
            | "中表紙"
            | "目次"
            | "奥付"
    ) {
        return true;
    }
    let lower = text.to_ascii_lowercase();
    if matches!(
        lower.as_str(),
        "cover"
            | "front cover"
            | "back cover"
            | "title"
            | "title page"
            | "toc"
            | "contents"
            | "table of contents"
            | "copyright"
            | "credits"
            | "colophon"
            | "index"
            | "end"
            | "fin"
            | "blank"
    ) {
        return true;
    }
    if let Some(rest) = text.strip_prefix('卷') {
        let volume = rest
            .strip_suffix("目录")
            .or_else(|| rest.strip_suffix("目錄"))
            .unwrap_or(rest);
        if is_cjk_number_body(volume) {
            return true;
        }
    }
    if let Some(last) = text.chars().last() {
        if matches!(
            last,
            '页' | '頁' | '话' | '話' | '回' | '章' | '卷' | '集' | '册' | '冊' | '部' | '篇'
        ) {
            let without_unit = &text[..text.len() - last.len_utf8()];
            let inner = without_unit.strip_prefix('第').unwrap_or(without_unit);
            if is_cjk_number_body(inner) {
                return true;
            }
        }
    }

    const EXTENSIONS: [&str; 11] = [
        ".jpeg", ".jpg", ".png", ".gif", ".webp", ".bmp", ".avif", ".svg", ".xhtml", ".html",
        ".htm",
    ];
    let mut stem = lower.as_str();
    let mut had_extension = false;
    for ext in EXTENSIONS {
        if let Some(stripped) = stem.strip_suffix(ext) {
            if !stripped.is_empty() {
                stem = stripped;
                had_extension = true;
                break;
            }
        }
    }

    if had_extension
        && stem.chars().any(is_comic_digit)
        && stem
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || is_comic_digit(ch) || matches!(ch, '.' | '_' | '-'))
    {
        return true;
    }

    let mut has_digit = false;
    let mut has_word = false;
    let mut word_start: Option<usize> = None;
    for (idx, ch) in stem.char_indices() {
        if ch.is_ascii_alphabetic() {
            if word_start.is_none() {
                word_start = Some(idx);
            }
            continue;
        }
        if let Some(start) = word_start.take() {
            if !is_comic_label_word(&stem[start..idx]) {
                return false;
            }
            has_word = true;
        }
        if is_comic_digit(ch) {
            has_digit = true;
        } else if !matches!(
            ch,
            ' ' | '\t'
                | '.'
                | '_'
                | '-'
                | '−'
                | '—'
                | '–'
                | '/'
                | '#'
                | '('
                | ')'
                | '（'
                | '）'
                | '['
                | ']'
                | '【'
                | '】'
                | ':'
        ) {
            return false;
        }
    }
    if let Some(start) = word_start {
        if !is_comic_label_word(&stem[start..]) {
            return false;
        }
        has_word = true;
    }

    has_digit || (had_extension && has_word)
}

fn read_comic_page_blocks(
    conn: &Connection,
    book_id: &str,
    book_title: &str,
    chapter_count: usize,
) -> rusqlite::Result<Option<Vec<Vec<usize>>>> {
    let mut statement =
        conn.prepare_cached("SELECT chapter_index, data FROM chapters WHERE book_id = ?1 ORDER BY chapter_index")?;
    let mut rows = statement.query([book_id])?;
    let mut index = Vec::with_capacity(chapter_count.min(4096));
    let mut pages = 0usize;
    while let Some(row) = rows.next()? {
        if row.get::<_, usize>(0)? != index.len() || index.len() >= chapter_count {
            return Ok(None);
        }
        // Deserialize only the shape. Serde skips embedded image data rather
        // than allocating or sending those strings to the webview.
        let data = row.get_ref(1)?.as_str()?;
        let Ok(chapter) = serde_json::from_str::<ImageBookChapter<'_>>(data) else {
            return Ok(None);
        };
        let mut image_blocks = Vec::new();
        let mut labels = 0;
        for (block_index, block) in chapter.blocks.iter().enumerate() {
            match block.kind {
                "image" => image_blocks.push(block_index),
                "divider" => {}
                "heading" | "paragraph"
                    if comic_page_label(&block.text, block.kind, &chapter.title, book_title) =>
                {
                    if !block.text.trim().is_empty() {
                        labels += 1;
                    }
                }
                _ => return Ok(None),
            }
        }
        if labels > image_blocks.len().max(1) {
            return Ok(None);
        }
        pages += image_blocks.len();
        index.push(image_blocks);
    }
    Ok((index.len() == chapter_count && pages >= 2).then_some(index))
}

#[tauri::command]
pub async fn db_get_comic_page_blocks(
    app: tauri::AppHandle,
    book_id: String,
    book_title: String,
    chapter_count: usize,
) -> Result<Option<Vec<Vec<usize>>>, String> {
    read_database(&app, move |conn| {
        read_comic_page_blocks(conn, &book_id, &book_title, chapter_count)
    })
    .await
}

#[cfg(target_os = "ios")]
pub(crate) fn read_chapter(
    state: tauri::State<'_, DbState>,
    book_id: &str,
    chapter_index: usize,
) -> Result<Option<String>, String> {
    let conn = state.0.lock().map_err(|e| e.to_string())?;
    select_chapter(&conn, book_id, chapter_index).map_err(|e| e.to_string())
}

fn select_chapter(
    conn: &Connection,
    book_id: &str,
    chapter_index: usize,
) -> rusqlite::Result<Option<String>> {
    let mut statement = conn.prepare_cached(
        "SELECT data FROM chapters WHERE book_id = ?1 AND chapter_index = ?2",
    )?;
    statement
        .query_row(params![book_id, chapter_index], |row| row.get(0))
        .optional()
}

#[tauri::command]
pub async fn db_get_annotations(
    app: tauri::AppHandle,
    book_id: Option<String>,
) -> Result<Response, String> {
    read_database(&app, move |conn| match book_id {
        Some(id) => read_json_rows(
            conn,
            "SELECT data FROM annotations WHERE book_id = ?1",
            [id],
        ),
        None => read_json_rows(conn, "SELECT data FROM annotations", []),
    })
    .await
}

#[tauri::command]
pub async fn db_save_annotation(
    app: tauri::AppHandle,
    id: String,
    book_id: String,
    data_json: String,
) -> Result<(), String> {
    with_db(&app, move |conn| {
        let tx = conn.transaction().map_err(|error| error.to_string())?;
        tx.execute(
            "INSERT OR REPLACE INTO annotations (id, book_id, data) VALUES (?1, ?2, ?3)",
            params![id, book_id, data_json],
        )
        .map_err(|e| e.to_string())?;
        bump_book_epoch(&tx, &book_id).map_err(|error| error.to_string())?;
        tx.commit().map_err(|error| error.to_string())?;
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn db_delete_annotation(app: tauri::AppHandle, id: String) -> Result<(), String> {
    with_db(&app, move |conn| {
        let tx = conn.transaction().map_err(|error| error.to_string())?;
        let book_id: Option<String> = tx
            .query_row("SELECT book_id FROM annotations WHERE id = ?1", params![&id], |row| row.get(0))
            .optional()
            .map_err(|e| e.to_string())?;
        tx.execute("DELETE FROM annotations WHERE id = ?1", params![id])
            .map_err(|e| e.to_string())?;
        if let Some(book_id) = book_id {
            bump_book_epoch(&tx, &book_id).map_err(|error| error.to_string())?;
        } else {
            bump_library_epoch(&tx).map_err(|error| error.to_string())?;
        }
        tx.commit().map_err(|error| error.to_string())?;
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn db_get_bookmarks(
    app: tauri::AppHandle,
    book_id: Option<String>,
) -> Result<Response, String> {
    read_database(&app, move |conn| match book_id {
        Some(id) => read_json_rows(
            conn,
            "SELECT data FROM bookmarks WHERE book_id = ?1",
            [id],
        ),
        None => read_json_rows(conn, "SELECT data FROM bookmarks", []),
    })
    .await
}

#[tauri::command]
pub async fn db_save_bookmark(
    app: tauri::AppHandle,
    id: String,
    book_id: String,
    data_json: String,
) -> Result<(), String> {
    with_db(&app, move |conn| {
        let tx = conn.transaction().map_err(|error| error.to_string())?;
        tx.execute(
            "INSERT OR REPLACE INTO bookmarks (id, book_id, data) VALUES (?1, ?2, ?3)",
            params![id, book_id, data_json],
        )
        .map_err(|e| e.to_string())?;
        bump_book_epoch(&tx, &book_id).map_err(|error| error.to_string())?;
        tx.commit().map_err(|error| error.to_string())?;
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn db_delete_bookmark(app: tauri::AppHandle, id: String) -> Result<(), String> {
    with_db(&app, move |conn| {
        let tx = conn.transaction().map_err(|error| error.to_string())?;
        let book_id: Option<String> = tx
            .query_row("SELECT book_id FROM bookmarks WHERE id = ?1", params![&id], |row| row.get(0))
            .optional()
            .map_err(|e| e.to_string())?;
        tx.execute("DELETE FROM bookmarks WHERE id = ?1", params![id])
            .map_err(|e| e.to_string())?;
        if let Some(book_id) = book_id {
            bump_book_epoch(&tx, &book_id).map_err(|error| error.to_string())?;
        } else {
            bump_library_epoch(&tx).map_err(|error| error.to_string())?;
        }
        tx.commit().map_err(|error| error.to_string())?;
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn db_get_ai_chat(app: tauri::AppHandle, book_id: String) -> Result<Response, String> {
    read_database(&app, move |conn| {
        let mut statement = conn.prepare_cached("SELECT data FROM ai_chats WHERE book_id = ?1")?;
        let json: Option<String> = statement.query_row([book_id], |row| row.get(0)).optional()?;
        Ok(Response::new(json.unwrap_or_default().into_bytes()))
    })
    .await
}

#[tauri::command]
pub async fn db_save_ai_chat(
    app: tauri::AppHandle,
    book_id: String,
    data_json: String,
) -> Result<(), String> {
    with_db(&app, move |conn| {
        conn.execute(
            "INSERT OR REPLACE INTO ai_chats (book_id, data) VALUES (?1, ?2)",
            params![book_id, data_json],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn db_get_kv(app: tauri::AppHandle, key: String) -> Result<Option<String>, String> {
    read_database(&app, move |conn| {
        let mut statement = conn.prepare_cached("SELECT value FROM kv WHERE key = ?1")?;
        statement.query_row(params![key], |row| row.get(0)).optional()
    })
    .await
}

#[tauri::command]
pub async fn db_set_kv(
    app: tauri::AppHandle,
    key: String,
    value: String,
) -> Result<(), String> {
    with_db(&app, move |conn| {
        let tx = conn.transaction().map_err(|error| error.to_string())?;
        tx.execute(
            "INSERT OR REPLACE INTO kv (key, value) VALUES (?1, ?2)",
            params![key, value],
        )
        .map_err(|e| e.to_string())?;
        if key == "desktop_compute_jobs_v1" {
            bump_book_epoch(&tx, "__tasks__").map_err(|error| error.to_string())?;
        } else if key == "plip.reader.agent-conversations.v1" {
            bump_library_epoch(&tx).map_err(|error| error.to_string())?;
        } else if let Some(book_id) = crate::library_sync::parse_translation_book_id(&key) {
            bump_book_epoch(&tx, book_id).map_err(|error| error.to_string())?;
        } else if key.starts_with("book_translation_v1:") {
            bump_library_epoch(&tx).map_err(|error| error.to_string())?;
        }
        tx.commit().map_err(|error| error.to_string())?;
        Ok(())
    })
    .await
}

#[derive(serde::Deserialize, serde::Serialize)]
pub struct DailyReading {
    pub date: String,
    pub seconds: u64,
}

pub fn valid_reading_date(date: &str) -> bool {
    date.len() == 10 && date.bytes().enumerate().all(|(i, byte)| match i {
        4 | 7 => byte == b'-',
        _ => byte.is_ascii_digit(),
    })
}

#[tauri::command]
pub async fn db_add_reading_seconds(
    app: tauri::AppHandle,
    key: String,
    date: String,
    seconds: u64,
) -> Result<Vec<DailyReading>, String> {
    let valid_key = key.strip_prefix("daily_stats:apple:")
        .or_else(|| key.strip_prefix("daily_stats:google:"))
        .or_else(|| key.strip_prefix("daily_stats:dropbox:"))
        .is_some_and(|id| id.len() == 64 && id.bytes().all(|byte| byte.is_ascii_hexdigit()));
    if !valid_key || !valid_reading_date(&date) {
        return Err("Invalid reading statistics entry".into());
    }
    with_db(&app, move |conn| {
        let tx = conn.transaction().map_err(|error| error.to_string())?;
        let value: Option<String> = tx
            .query_row("SELECT value FROM kv WHERE key = ?1", [&key], |row| row.get(0))
            .optional()
            .map_err(|error| error.to_string())?;
        let mut days: Vec<DailyReading> = value
            .as_deref()
            .map(serde_json::from_str)
            .transpose()
            .map_err(|error| error.to_string())?
            .unwrap_or_default();
        if let Some(day) = days.iter_mut().find(|day| day.date == date) {
            day.seconds = day.seconds.saturating_add(seconds);
        } else {
            days.push(DailyReading { date, seconds });
        }
        let value = serde_json::to_string(&days).map_err(|error| error.to_string())?;
        tx.execute("INSERT OR REPLACE INTO kv (key, value) VALUES (?1, ?2)", params![key, value])
            .map_err(|error| error.to_string())?;
        tx.commit().map_err(|error| error.to_string())?;
        Ok(days)
    })
    .await
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GlobalSearchHit {
    pub book_id: String,
    pub chapter_index: i64,
    pub chapter_title: String,
    pub block_index: usize,
    pub text_offset: usize,
    pub snippet: String,
}

#[tauri::command]
pub async fn db_search_all_chapters(
    app: tauri::AppHandle,
    query: String,
    limit: Option<usize>,
    book_ids: Option<Vec<String>>,
) -> Result<Vec<GlobalSearchHit>, String> {
    let q = fold_search_text(query.trim());
    let max_hits = limit.unwrap_or(80).min(200);
    if q.is_empty() || max_hits == 0 || book_ids.as_ref().is_some_and(Vec::is_empty) {
        return Ok(Vec::new());
    }
    read_database(&app, move |conn| {
        let tx = conn.transaction()?;
        search_chapters(&tx, &q, max_hits, book_ids)
    })
    .await
}

fn fold_search_text(text: &str) -> String {
    let folded = text.to_lowercase();
    if folded.contains('ς') {
        folded.replace('ς', "σ")
    } else {
        folded
    }
}

fn find_ascii_case_insensitive(haystack: &[u8], needle_lower: &[u8]) -> Option<usize> {
    if needle_lower.is_empty() || needle_lower.len() > haystack.len() {
        return None;
    }
    let first = needle_lower[0];
    let last_start = haystack.len() - needle_lower.len();
    (0..=last_start).find(|&start| {
        haystack[start].to_ascii_lowercase() == first
            && haystack[start..start + needle_lower.len()].eq_ignore_ascii_case(needle_lower)
    })
}

fn find_search_match(text: &str, folded_query: &str) -> Option<(usize, String)> {
    if text.len() < folded_query.len() {
        return None;
    }
    // Fast path: avoid lowercasing and Vec<char> allocation on pure-ASCII paragraphs
    // (the common case when scanning English/code books across a large library).
    if text.is_ascii() && folded_query.is_ascii() {
        let match_start = find_ascii_case_insensitive(text.as_bytes(), folded_query.as_bytes())?;
        let match_end = match_start + folded_query.len();
        let start = match_start.saturating_sub(24);
        let end = (match_end + 48).min(text.len());
        let mut snippet = String::with_capacity((end - start) + 6);
        if start > 0 {
            snippet.push('…');
        }
        snippet.push_str(&text[start..end]);
        if end < text.len() {
            snippet.push('…');
        }
        return Some((match_start, snippet));
    }

    // Fast path for caseless queries (e.g. CJK ideographs, digits, symbols):
    // match directly on the borrowed slice without allocating a lowercased copy
    // of every non-matching paragraph across the library.
    if !folded_query.chars().any(|ch| ch.is_lowercase() || ch.is_uppercase()) {
        let match_start = text.find(folded_query)?;
        let match_end = match_start + folded_query.len();
        let before = &text[..match_start];
        let after = &text[match_end..];
        let start_byte = before
            .char_indices()
            .rev()
            .nth(23)
            .map(|(idx, _)| idx)
            .unwrap_or(0);
        let end_rel = after
            .char_indices()
            .nth(48)
            .map(|(idx, _)| idx)
            .unwrap_or(after.len());
        let end_byte = match_end + end_rel;
        let mut snippet = String::with_capacity((end_byte - start_byte) + 6);
        if start_byte > 0 {
            snippet.push('…');
        }
        snippet.push_str(&text[start_byte..end_byte]);
        if end_byte < text.len() {
            snippet.push('…');
        }
        let text_offset = before.encode_utf16().count();
        return Some((text_offset, snippet));
    }

    let match_start = fold_search_text(text).find(folded_query)?;
    let match_end = match_start + folded_query.len();
    // Locate the original characters even when lowercasing expands a character such as İ.
    let characters: Vec<char> = text.chars().collect();
    let mut folded_offset = 0;
    let mut start_character: usize = 0;
    let mut end_character = 0;
    while end_character < characters.len() && folded_offset < match_end {
        folded_offset += characters[end_character]
            .to_lowercase()
            .map(char::len_utf8)
            .sum::<usize>();
        end_character += 1;
        if folded_offset <= match_start {
            start_character = end_character;
        }
    }

    let start = start_character.saturating_sub(24);
    let end = (end_character + 48).min(characters.len());
    let mut snippet = String::new();
    if start > 0 {
        snippet.push('…');
    }
    snippet.extend(&characters[start..end]);
    if end < characters.len() {
        snippet.push('…');
    }
    let text_offset = characters[..start_character]
        .iter()
        .map(|character| character.len_utf16())
        .sum();
    Some((text_offset, snippet))
}

fn search_chapters(
    conn: &Connection,
    folded_query: &str,
    max_hits: usize,
    book_ids: Option<Vec<String>>,
) -> rusqlite::Result<Vec<GlobalSearchHit>> {
    let ids = match book_ids {
        Some(ids) => ids,
        None => {
            let mut stmt =
                conn.prepare_cached("SELECT id FROM books ORDER BY updated_at DESC, id")?;
            let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
            rows.collect::<rusqlite::Result<Vec<_>>>()?
        }
    };
    let mut stmt = conn.prepare_cached(
        "SELECT chapter_index,
                CASE WHEN json_valid(chapters.data) THEN
                    CASE WHEN json_type(chapters.data, '$.title') = 'text'
                         THEN json_extract(chapters.data, '$.title') END
                END,
                blocks.key,
                CASE blocks.type WHEN 'object' THEN
                    CASE WHEN json_type(blocks.value, '$.text') = 'text'
                         THEN json_extract(blocks.value, '$.text') END
                END
         FROM chapters
         JOIN json_each(CASE WHEN json_valid(chapters.data) THEN chapters.data ELSE '{}' END, '$.blocks') AS blocks
         WHERE book_id = ?1 AND typeof(blocks.key) = 'integer'
         ORDER BY chapter_index, blocks.key",
    )?;
    let mut seen = HashSet::new();
    let mut hits = Vec::new();
    for book_id in &ids {
        if !seen.insert(book_id) {
            continue;
        }
        let mut rows = stmt.query([book_id])?;
        while let Some(row) = rows.next()? {
            let Some(text) = row.get::<_, Option<String>>(3)? else {
                continue;
            };
            let Some((text_offset, snippet)) = find_search_match(&text, folded_query) else {
                continue;
            };
            hits.push(GlobalSearchHit {
                book_id: book_id.clone(),
                chapter_index: row.get(0)?,
                chapter_title: row.get::<_, Option<String>>(1)?.unwrap_or_default(),
                block_index: row.get(2)?,
                text_offset,
                snippet,
            });
            if hits.len() >= max_hits {
                return Ok(hits);
            }
        }
    }
    Ok(hits)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    #[test]
    fn comic_index_keeps_image_block_positions_and_rejects_text_ebooks(
    ) -> Result<(), Box<dyn std::error::Error>> {
        let directory = tempfile::tempdir()?;
        let conn = init_db(directory.path().to_path_buf())?;
        let image = json!({"type": "image", "src": "data:image/jpeg;base64,abc"});
        let chapters = [
            json!([{"type": "paragraph", "text": "cover"}]),
            json!([{"type": "paragraph", "text": "0008"}, image]),
            json!([{"type": "paragraph", "text": "卷一目录"}, image]),
            json!([image, {"type": "paragraph", "text": "63- (19)"}, image]),
            json!([{"type": "paragraph", "text": "Demo"}, image]),
            json!([{"type": "paragraph", "text": "Page-6"}, image]),
            json!([{"type": "paragraph", "text": "db29_001.jpg"}, image]),
            json!([{"type": "paragraph", "text": "Vol.29 Ch.1 - Page 6"}, image]),
            json!([{"type": "paragraph", "text": "版权页"}, image]),
        ];
        for (index, blocks) in chapters.iter().enumerate() {
            let data = json!({"title": "Page", "blocks": blocks}).to_string();
            conn.execute(
                "INSERT INTO chapters VALUES (?1, 'book', ?2, ?3)",
                params![index.to_string(), index, data],
            )?;
        }
        assert_eq!(
            read_comic_page_blocks(&conn, "book", "Demo (Volume 1)", chapters.len())?,
            Some(vec![
                vec![],
                vec![1],
                vec![1],
                vec![0, 2],
                vec![1],
                vec![1],
                vec![1],
                vec![1],
                vec![1],
            ])
        );

        let text_chapter = json!({
            "title": "Part 2",
            "blocks": [image, {"type": "paragraph", "text": "A real paragraph."}],
        });
        conn.execute(
            "UPDATE chapters SET data = ?1 WHERE chapter_index = 2",
            [text_chapter.to_string()],
        )?;
        assert!(read_comic_page_blocks(&conn, "book", "Demo (Volume 1)", chapters.len())?.is_none());

        let prose_with_page = json!({
            "title": "Part 2",
            "blocks": [image, {"type": "paragraph", "text": "Page 6 shows the map."}],
        });
        conn.execute(
            "UPDATE chapters SET data = ?1 WHERE chapter_index = 2",
            [prose_with_page.to_string()],
        )?;
        assert!(read_comic_page_blocks(&conn, "book", "Demo (Volume 1)", chapters.len())?.is_none());
        Ok(())
    }

    #[test]
    fn full_text_search_matches_literal_decoded_text_and_respects_book_order(
    ) -> Result<(), Box<dyn std::error::Error>> {
        let directory = tempfile::tempdir()?;
        let conn = init_db(directory.path().to_path_buf())?;
        let text = r#"😀İ Vale "ÉCHO" \ _% et ΟΣ"#;
        let chapter = json!({
            "title": "Chapter",
            "blocks": [
                {"type": "image", "src": text},
                "legacy block",
                {"type": "paragraph", "text": "Vale ÉCHO et ΟΣ"},
                {"type": "paragraph", "text": text}
            ]
        });
        for id in ["a", "b", "private"] {
            conn.execute(
                "INSERT INTO chapters VALUES (?1, ?2, 2, ?3)",
                params![format!("{id}:2"), id, chapter.to_string()],
            )?;
        }
        conn.execute("INSERT INTO chapters VALUES ('b:1', 'b', 1, 'invalid')", [])?;
        let conn = Connection::open_with_flags(
            directory.path().join(DB_FILE),
            OpenFlags::SQLITE_OPEN_READ_ONLY,
        )?;
        let scope = Some(vec!["b".into(), "a".into(), "b".into()]);
        let query = fold_search_text(r#""écho" \ _%"#);
        let hits = search_chapters(&conn, &query, 80, scope.clone())?;
        assert_eq!(
            hits.iter()
                .map(|hit| hit.book_id.as_str())
                .collect::<Vec<_>>(),
            ["b", "a"]
        );
        assert!(hits.iter().all(|hit| {
            hit.chapter_index == 2
                && hit.block_index == 3
                && hit.text_offset == 9
                && hit.snippet == text
        }));
        assert_eq!(serde_json::to_value(&hits[0])?["textOffset"], 9);
        assert_eq!(search_chapters(&conn, &query, 1, scope.clone())?.len(), 1);
        assert_eq!(
            search_chapters(&conn, &fold_search_text("οσ"), 80, scope)?.len(),
            4
        );
        assert!(search_chapters(&conn, &query, 80, Some(vec![]))?.is_empty());
        Ok(())
    }

    #[test]
    fn full_text_snippets_preserve_character_boundaries_after_lowercasing() {
        let prefix = "😀".repeat(10) + &"İ".repeat(30);
        let text = format!("{prefix}\"ÉCHO\"{}", "🙂".repeat(60));
        let expected = format!("…{}\"ÉCHO\"{}…", "İ".repeat(24), "🙂".repeat(48));
        assert_eq!(
            find_search_match(&text, &fold_search_text("\"écho\"")),
            Some((50, expected))
        );
    }

    #[test]
    fn import_remains_hidden_until_chapters_and_original_are_saved(
    ) -> Result<(), Box<dyn std::error::Error>> {
        let directory = tempfile::tempdir()?;
        let mut conn = init_db(directory.path().to_path_buf())?;
        let metadata = BookImportMetadata {
            updated_at: 10,
            json: r#"{"title":"Original","format":"pdf"}"#.into(),
        };
        let first = [("book:0".into(), 0, "{}".into())];
        let second = [("book:1".into(), 1, "{}".into())];
        save_book_batch(&mut conn, "book", Some(&metadata), &first, true)?;
        assert!(update_book(&conn, "book", r#"{"title":"Edited"}"#, 0, None)?.is_none());
        assert!(complete_book_import(&mut conn, "book", 2, true, Some("inbox")).is_err());
        save_book_batch(&mut conn, "book", None, &second, true)?;
        assert!(complete_book_import(&mut conn, "book", 2, true, Some("inbox")).is_err());
        conn.execute("INSERT INTO original_pdfs VALUES ('book', X'01')", [])?;
        complete_book_import(&mut conn, "book", 2, true, Some("inbox"))?;
        assert!(save_book_batch(&mut conn, "book", None, &[], true).is_err());
        assert!(save_book_batch(&mut conn, "book", Some(&metadata), &[], true).is_err());

        let title: String = conn.query_row(
            "SELECT json_extract(data, '$.title') FROM books WHERE id = 'book'",
            [],
            |row| row.get(0),
        )?;
        let count: i64 = conn.query_row("SELECT COUNT(*) FROM chapters", [], |row| row.get(0))?;
        assert_eq!(title, "Original");
        assert_eq!(count, 2);
        save_book_batch(&mut conn, "duplicate", Some(&metadata), &[], true)?;
        assert!(complete_book_import(&mut conn, "duplicate", 0, false, Some("inbox")).is_err());
        assert_eq!(conn.query_row("SELECT COUNT(*) FROM books", [], |row| row.get::<_, i64>(0))?, 1);

        let tx = conn.transaction()?;
        delete_book(&tx, "book")?;
        tx.commit()?;
        assert!(save_book_batch(&mut conn, "book", None, &second, true).is_err());
        let count: i64 = conn.query_row("SELECT COUNT(*) FROM chapters", [], |row| row.get(0))?;
        assert_eq!(count, 0);
        Ok(())
    }

    #[test]
    fn published_chapters_replace_on_the_first_batch_and_append_after_that(
    ) -> Result<(), Box<dyn std::error::Error>> {
        let directory = tempfile::tempdir()?;
        let mut conn = init_db(directory.path().to_path_buf())?;
        let metadata = BookImportMetadata {
            updated_at: 10,
            json: r#"{"title":"Parsed","format":"epub"}"#.into(),
        };
        let original = [("book:0".into(), 0, "{\"index\":0}".into())];
        save_book_batch(&mut conn, "book", Some(&metadata), &original, true)?;
        complete_book_import(&mut conn, "book", 1, false, None)?;

        let first = [("book:0".into(), 0, "{\"index\":0,\"title\":\"one\"}".into())];
        let second = [("book:1".into(), 1, "{\"index\":1,\"title\":\"two\"}".into())];
        save_book_batch(&mut conn, "book", None, &first, true)?;
        save_book_batch(&mut conn, "book", None, &second, false)?;
        let count: i64 = conn.query_row(
            "SELECT COUNT(*) FROM chapters WHERE book_id = 'book'",
            [],
            |row| row.get(0),
        )?;
        let title: String = conn.query_row(
            "SELECT data FROM chapters WHERE id = 'book:0'",
            [],
            |row| row.get(0),
        )?;
        assert_eq!(count, 2);
        assert_eq!(title, "{\"index\":0,\"title\":\"one\"}");
        Ok(())
    }

    #[test]
    fn original_file_read_rejects_a_bad_name_and_returns_the_bytes() -> Result<(), Box<dyn std::error::Error>> {
        let directory = tempfile::tempdir()?;
        let originals = directory.path().join("Originals");
        std::fs::create_dir(&originals)?;
        std::fs::write(originals.join("book_ok.epub"), b"epub-bytes")?;
        assert_eq!(read_original_file_at(&originals, "book_ok", "epub")?, b"epub-bytes");
        assert_eq!(read_original_file_at(&originals, "book_ok", "EPUB")?, b"epub-bytes");
        assert!(read_original_file_at(&originals, "book_ok", "pdf")?.is_empty());
        assert!(read_original_file_at(&originals, "../book_ok", "epub")?.is_empty());
        assert!(read_original_file_at(&originals, "missing", "epub")?.is_empty());
        Ok(())
    }

    #[test]
    fn reopening_discards_interrupted_imports_but_keeps_published_books_and_receipts(
    ) -> Result<(), Box<dyn std::error::Error>> {
        let directory = tempfile::tempdir()?;
        let mut conn = init_db(directory.path().to_path_buf())?;
        let metadata = BookImportMetadata { updated_at: 0, json: "{}".into() };
        for id in ["published", "interrupted"] {
            let first = [(format!("{id}:0"), 0, "{}".into())];
            save_book_batch(&mut conn, id, Some(&metadata), &first, true)?;
            conn.execute("INSERT INTO original_pdfs VALUES (?1, X'01')", [id])?;
        }
        complete_book_import(&mut conn, "published", 1, true, Some("source"))?;
        drop(conn);

        let conn = init_db(directory.path().to_path_buf())?;
        for (table, id_column) in [("books", "id"), ("chapters", "book_id"), ("original_pdfs", "book_id")] {
            let id: String = conn.query_row(&format!("SELECT {id_column} FROM {table}"), [], |row| row.get(0))?;
            assert_eq!(id, "published");
        }
        let receipt: String = conn.query_row("SELECT inbox_id FROM ios_import_receipts", [], |row| row.get(0))?;
        assert_eq!(receipt, "source");
        let pending: String = conn.query_row("SELECT book_id FROM pending_rag_indexes", [], |row| row.get(0))?;
        assert_eq!(pending, "published");
        assert_eq!(conn.query_row("SELECT COUNT(*) FROM pending_book_imports", [], |row| row.get::<_, i64>(0))?, 0);
        Ok(())
    }

    #[test]
    fn book_updates_preserve_metadata_and_accumulate_reading_time(
    ) -> Result<(), Box<dyn std::error::Error>> {
        let directory = tempfile::tempdir()?;
        let conn = init_db(directory.path().to_path_buf())?;
        let initial = json!({
            "id": "book",
            "title": "Original title",
            "coverDataUrl": "old cover",
            "lastReadAt": 10,
            "progress": { "chapterIndex": 1, "blockIndex": 5, "pageIndex": 3, "percent": 35 },
        });
        conn.execute(
            "INSERT INTO books VALUES ('book', 10, ?1)",
            [initial.to_string()],
        )?;
        update_book(
            &conn,
            "book",
            r#"{"title":"New title","coverDataUrl":null,"isPrivate":true}"#,
            0,
            None,
        )?;
        update_book(&conn, "book", r#"{"lastReadAt":20}"#, 15, None)?;
        update_book(
            &conn,
            "book",
            r#"{"lastReadAt":30,"progress":{"chapterIndex":2,"blockIndex":1,"pageIndex":null}}"#,
            15,
            Some(45.0),
        )?;
        let stored = update_book(
            &conn,
            "book",
            r#"{"progress":{"blockIndex":2}}"#,
            0,
            Some(20.0),
        )?
        .expect("updated book");
        let book: Value = serde_json::from_str(&stored)?;
        assert_eq!(
            book,
            json!({
                "id": "book",
                "title": "New title",
                "isPrivate": true,
                "lastReadAt": 30,
                "readingSeconds": 30,
                "progress": { "chapterIndex": 2, "blockIndex": 2, "percent": 45.0 },
            })
        );
        Ok(())
    }

    #[test]
    fn book_update_cannot_restore_deleted_book() -> Result<(), Box<dyn std::error::Error>> {
        let directory = tempfile::tempdir()?;
        let mut conn = init_db(directory.path().to_path_buf())?;
        conn.execute("INSERT INTO books VALUES ('book', 10, '{}')", [])?;
        let tx = conn.transaction()?;
        delete_book(&tx, "book")?;
        tx.commit()?;
        assert!(update_book(&conn, "book", r#"{"lastReadAt":20}"#, 15, None)?.is_none());
        Ok(())
    }

    #[test]
    fn read_pool_reuses_read_only_connections_and_blocks_writes() -> Result<(), Box<dyn std::error::Error>> {
        let directory = tempfile::tempdir()?;
        let conn = init_db(directory.path().to_path_buf())?;
        conn.execute("INSERT INTO kv VALUES ('k', 'v')", [])?;
        let db_path = directory.path().join(DB_FILE);

        let reader = checkout_read_connection(&db_path)?;
        let val: String = reader.query_row("SELECT value FROM kv WHERE key = 'k'", [], |r| r.get(0))?;
        assert_eq!(val, "v");
        assert!(reader.execute("INSERT INTO kv VALUES ('w', 'x')", []).is_err());
        return_read_connection(db_path.clone(), reader);

        let pooled_count = read_pool().lock().unwrap().get(&db_path).map_or(0, Vec::len);
        assert_eq!(pooled_count, 1);

        let reused = checkout_read_connection(&db_path)?;
        let val2: String = reused.query_row("SELECT value FROM kv WHERE key = 'k'", [], |r| r.get(0))?;
        assert_eq!(val2, "v");
        drop(reused);
        read_pool().lock().unwrap().remove(&db_path);
        Ok(())
    }

    #[test]
    fn find_search_match_handles_ascii_cjk_greek_and_expanding_case() {
        let (off, snip) = find_search_match("Hello World from Plip", &fold_search_text("world"))
            .expect("ascii match");
        assert_eq!(off, 6);
        assert_eq!(snip, "Hello World from Plip");

        let (off_cjk, snip_cjk) = find_search_match("本地离线阅读体验", &fold_search_text("离线"))
            .expect("cjk match");
        assert_eq!(off_cjk, 2);
        assert_eq!(snip_cjk, "本地离线阅读体验");

        // Long CJK paragraph with a leading emoji (2 UTF-16 code units) exercises
        // the caseless fast-path snippet windowing and UTF-16 offset calculation.
        let long_cjk = format!("📖{}三体世界{}", "前".repeat(30), "后".repeat(60));
        let (off_long, snip_long) = find_search_match(&long_cjk, &fold_search_text("三体世界"))
            .expect("long cjk match");
        assert_eq!(off_long, 32);
        assert!(snip_long.starts_with('…'));
        assert!(snip_long.ends_with('…'));
        assert!(snip_long.contains("三体世界"));

        let (off_greek, _) = find_search_match("λόγος", &fold_search_text("ΛΌΓΟΣ"))
            .expect("greek final sigma match");
        assert_eq!(off_greek, 0);

        let (off_exp, _) = find_search_match("İSTANBUL city", &fold_search_text("city"))
            .expect("expanding lowercase match");
        assert_eq!(off_exp, 9);

        assert!(find_search_match("short", &fold_search_text("much longer query")).is_none());
    }
}
