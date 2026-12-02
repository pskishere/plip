use crate::db::{delete_book, DailyReading};
use flate2::{read::GzDecoder, write::GzEncoder, Compression};
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
#[cfg(target_os = "ios")]
use std::ffi::c_void;
use std::{
    collections::{BTreeMap, BTreeSet},
    fs::File,
    io::{Read, Write},
    path::Path,
    time::{SystemTime, UNIX_EPOCH},
};

const MAX_ASSET: u64 = 128 * 1024 * 1024;
const MAX_JSON: u64 = 128 * 1024 * 1024;

type Result<T> = std::result::Result<T, &'static str>;
type Entries = BTreeMap<String, Entry>;
type Days = BTreeMap<String, u64>;
type Reading = BTreeMap<String, Days>;

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
struct Entry {
    book: String,
    revision: u64,
    data: Option<Payload>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum Payload {
    Book {
        updated: i64,
        meta: String,
        chapters: Vec<Chapter>,
    },
    Annotation {
        json: String,
    },
    Bookmark {
        json: String,
    },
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

#[derive(Debug, Deserialize, PartialEq, Serialize)]
struct Snapshot {
    version: u8,
    entries: Entries,
    reading: Reading,
}

impl Default for Snapshot {
    fn default() -> Self {
        Self {
            version: 1,
            entries: Entries::new(),
            reading: Reading::new(),
        }
    }
}

#[derive(Default, Deserialize, Serialize)]
pub(super) struct Baseline {
    fingerprints: BTreeMap<String, String>,
    private_books: BTreeSet<String>,
    applied_seconds: Days,
    device_seconds: Days,
    pub last_sync: Option<u64>,
    #[serde(default)]
    cloud_version: Option<String>,
}

#[derive(Debug, Default, PartialEq)]
struct Local {
    entries: Entries,
    private: BTreeSet<String>,
    archive_books: BTreeSet<String>,
    incomplete: BTreeSet<String>,
    days: Days,
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn digest(data: impl AsRef<[u8]>) -> String {
    format!("{:x}", Sha256::digest(data))
}

fn database_error(_: rusqlite::Error) -> &'static str {
    "icloudDatabase"
}
fn invalid(_: serde_json::Error) -> &'static str {
    "icloudInvalid"
}

pub(super) fn read_kv<T: DeserializeOwned>(conn: &Connection, key: &str) -> Result<Option<T>> {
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

pub(super) fn write_kv<T: Serialize>(conn: &Connection, key: &str, value: &T) -> Result<()> {
    let value = serde_json::to_string(value).map_err(invalid)?;
    conn.execute(
        "INSERT OR REPLACE INTO kv (key, value) VALUES (?1, ?2)",
        params![key, value],
    )
    .map_err(database_error)?;
    Ok(())
}

pub(super) fn preference_key(stats: &str) -> String {
    format!("icloud:enabled:{stats}")
}

pub(super) fn read_preference(conn: &Connection, key: &str) -> Result<Option<String>> {
    // Older clients stored JSON null when iCloud sync was turned off.
    Ok(read_kv::<Option<String>>(conn, key)?.flatten())
}

pub(super) fn baseline_key(stats: &str, cloud_user: &str) -> String {
    format!("icloud:baseline:{stats}:{}", digest(cloud_user))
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
    let mut books = conn
        .prepare("SELECT id, updated_at, data FROM books")
        .map_err(database_error)?;
    let mut chapters = conn.prepare(
        "SELECT id, chapter_index, data FROM chapters WHERE book_id = ?1 ORDER BY chapter_index, id"
    ).map_err(database_error)?;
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
        // The chapter records reference pages in a device-local comic archive.
        if parsed.local_comic_archive {
            local.archive_books.insert(id);
            continue;
        }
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
                }),
            },
        );
    }
    for (kind, sql) in [
        ("a", "SELECT id, book_id, data FROM annotations"),
        ("m", "SELECT id, book_id, data FROM bookmarks"),
    ] {
        let mut stmt = conn.prepare(sql).map_err(database_error)?;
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
            if !local.entries.contains_key(&format!("b:{book}")) {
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
                    data: Some(data),
                },
            );
        }
    }
    Ok(local)
}

fn fingerprint(entry: &Entry) -> Result<String> {
    Ok(digest(serde_json::to_vec(&entry.data).map_err(invalid)?))
}

fn merge(remote: &Snapshot, local: &Local, base: &Baseline, device: &str) -> Result<Snapshot> {
    let newest = remote
        .entries
        .values()
        .map(|entry| entry.revision)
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
    })
}

fn validate(snapshot: &Snapshot) -> Result<()> {
    if snapshot.version != 1
        || snapshot
            .reading
            .keys()
            .any(|day| !crate::db::valid_reading_date(day))
    {
        return Err("icloudInvalid");
    }
    for (key, entry) in &snapshot.entries {
        let Some((kind, id)) = key.split_once(':') else {
            return Err("icloudInvalid");
        };
        if entry.book.is_empty()
            || id.is_empty()
            || !matches!(kind, "b" | "a" | "m")
            || (kind == "b" && entry.book != id)
        {
            return Err("icloudInvalid");
        }
        let valid = match (kind, &entry.data) {
            (_, None) => true,
            ("b", Some(Payload::Book { meta, chapters, .. })) => {
                let meta: BookMeta = serde_json::from_str(meta).map_err(invalid)?;
                let mut ids = BTreeSet::new();
                let mut indexes = BTreeSet::new();
                meta.id == id
                    && !meta.is_private
                    && !meta.local_comic_archive
                    && meta.total_chapters == chapters.len()
                    && chapters.iter().all(|c| {
                        ids.insert(&c.id)
                            && indexes.insert(c.index)
                            && serde_json::from_str::<ChapterMeta>(&c.json).is_ok_and(|m| {
                                m.id == c.id && m.book_id == id && m.index == c.index
                            })
                    })
            }
            ("a", Some(Payload::Annotation { json })) | ("m", Some(Payload::Bookmark { json })) => {
                let meta: ChildMeta = serde_json::from_str(json).map_err(invalid)?;
                meta.id == id && meta.book_id == entry.book
            }
            _ => false,
        };
        if !valid {
            return Err("icloudInvalid");
        }
    }
    Ok(())
}

fn read_asset(path: &Path) -> Result<Snapshot> {
    let input = File::open(path).map_err(|_| "icloudInvalid")?;
    if input.metadata().map_err(|_| "icloudInvalid")?.len() > MAX_ASSET {
        return Err("icloudTooLarge");
    }
    let mut bytes = Vec::new();
    GzDecoder::new(input)
        .take(MAX_JSON + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "icloudInvalid")?;
    if bytes.len() as u64 > MAX_JSON {
        return Err("icloudTooLarge");
    }
    let snapshot = serde_json::from_slice(&bytes).map_err(invalid)?;
    validate(&snapshot)?;
    Ok(snapshot)
}

fn write_asset(path: &Path, snapshot: &Snapshot) -> Result<()> {
    validate(snapshot)?;
    let bytes = serde_json::to_vec(snapshot).map_err(invalid)?;
    if bytes.len() as u64 > MAX_JSON {
        return Err("icloudTooLarge");
    }
    let file = File::create(path).map_err(|_| "icloudFailed")?;
    let mut gzip = GzEncoder::new(file, Compression::fast());
    gzip.write_all(&bytes).map_err(|_| "icloudFailed")?;
    let file = gzip.finish().map_err(|_| "icloudFailed")?;
    if file.metadata().map_err(|_| "icloudFailed")?.len() > MAX_ASSET {
        return Err("icloudTooLarge");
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
    {
        return Ok(false);
    }
    for (key, entry) in &local.entries {
        if base.fingerprints.get(key) != Some(&fingerprint(entry)?) {
            return Ok(false);
        }
    }
    Ok(true)
}

pub(super) async fn cloud_account() -> std::result::Result<String, String> {
    super::native::call("cloud:account", "{}").await
}

async fn transfer(
    action: &str,
    account: &str,
    record: &str,
    path: &Path,
    version: Option<&str>,
) -> std::result::Result<String, String> {
    let path = path.to_str().ok_or("icloudFailed")?;
    let payload: Value =
        json!({ "account": account, "record": record, "path": path, "version": version });
    super::native::call(action, &payload.to_string()).await
}

#[cfg(target_os = "ios")]
extern "C" {
    fn plip_icloud_background_begin() -> *mut c_void;
    fn plip_icloud_background_expired(handle: *mut c_void) -> bool;
    fn plip_icloud_background_finish(handle: *mut c_void);
}

struct SyncBackgroundWork {
    #[cfg(target_os = "ios")]
    handle: *mut c_void,
}

// Swift retains the object until Drop, locks expiration checks and dispatches UIKit work to main.
#[cfg(target_os = "ios")]
unsafe impl Send for SyncBackgroundWork {}

impl SyncBackgroundWork {
    fn begin() -> Self {
        Self {
            #[cfg(target_os = "ios")]
            handle: unsafe { plip_icloud_background_begin() },
        }
    }

    fn check(&self) -> Result<()> {
        #[cfg(target_os = "ios")]
        if unsafe { plip_icloud_background_expired(self.handle) } {
            return Err("icloudOffline");
        }
        Ok(())
    }
}

#[cfg(target_os = "ios")]
impl Drop for SyncBackgroundWork {
    fn drop(&mut self) {
        unsafe { plip_icloud_background_finish(self.handle) }
    }
}

pub(super) async fn sync(
    db: &crate::db::DbState,
    stats: &str,
    account: &str,
) -> std::result::Result<bool, String> {
    let background = SyncBackgroundWork::begin();
    let key = baseline_key(stats, account);
    let record = format!("library-v1-{}", digest(stats));
    let dir = tempfile::tempdir().map_err(|_| "icloudFailed")?;
    let incoming = dir.path().join("incoming.gz");
    let outgoing = dir.path().join("outgoing.gz");
    let device = {
        let conn = db.0.lock().map_err(|_| "icloudDatabase")?;
        match read_kv::<String>(&conn, "icloud:device")? {
            Some(id) => id,
            None => {
                let id: String = conn
                    .query_row("SELECT lower(hex(randomblob(16)))", [], |row| row.get(0))
                    .map_err(database_error)?;
                write_kv(&conn, "icloud:device", &id)?;
                id
            }
        }
    };
    for _ in 0..3 {
        background.check()?;
        let (local, mut base) = {
            let conn = db.0.lock().map_err(|_| "icloudDatabase")?;
            (
                load_local(&conn, stats)?,
                read_kv::<Baseline>(&conn, &key)?.unwrap_or_default(),
            )
        };
        let unchanged_version = match &base.cloud_version {
            Some(version) if local_matches_baseline(&local, &base)? => {
                background.check()?;
                transfer("cloud:version", account, &record, &incoming, None).await? == *version
            }
            _ => false,
        };
        background.check()?;
        if unchanged_version {
            let conn = db.0.lock().map_err(|_| "icloudDatabase")?;
            base.last_sync = Some(now());
            write_kv(&conn, &key, &base)?;
            return Ok(false);
        }
        let change = transfer("cloud:fetch", account, &record, &incoming, None).await?;
        background.check()?;
        let remote = if change.is_empty() {
            Snapshot::default()
        } else {
            let snapshot = read_asset(&incoming)?;
            std::fs::remove_file(&incoming).map_err(|_| "icloudFailed")?;
            snapshot
        };
        let merged = merge(&remote, &local, &base, &device)?;
        let uploading = merged != remote;
        let mut saved_version = change.clone();
        if uploading {
            write_asset(&outgoing, &merged)?;
            background.check()?;
            {
                let conn = db.0.lock().map_err(|_| "icloudDatabase")?;
                if load_local(&conn, stats)? != local {
                    continue;
                }
            }
            background.check()?;
            let version = (!change.is_empty()).then_some(change.as_str());
            match transfer("cloud:save", account, &record, &outgoing, version).await {
                Ok(version) => saved_version = version,
                Err(error) if error == "icloudConflict" => continue,
                Err(error) => return Err(error),
            }
            // Reconcile a successful upload locally even if the background deadline passed.
        } else {
            background.check()?;
        }
        let mut conn = db.0.lock().map_err(|_| "icloudDatabase")?;
        let tx = conn.transaction().map_err(database_error)?;
        if load_local(&tx, stats)? != local {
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
                for (date, seconds) in &local.days {
                    base.applied_seconds.insert(date.clone(), *seconds);
                    if let Some(sent) = merged.reading.get(date).and_then(|days| days.get(&device))
                    {
                        base.device_seconds.insert(date.clone(), *sent);
                    }
                }
                base.private_books.extend(local.private.iter().cloned());
                write_kv(&tx, &key, &base)?;
                tx.commit().map_err(database_error)?;
            }
            continue;
        }
        let changed = apply(&tx, &merged, &local, &mut base, &device, stats)?;
        base.cloud_version = Some(saved_version);
        write_kv(&tx, &key, &base)?;
        tx.commit().map_err(database_error)?;
        return Ok(changed);
    }
    Err("icloudConflict".into())
}

#[cfg(test)]
mod tests {
    use super::*;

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
        let local = load_local(db, STATS).unwrap();
        let merged = merge(remote, &local, baseline, device).unwrap();
        validate(&merged).unwrap();
        let tx = db.transaction().unwrap();
        apply(&tx, &merged, &local, baseline, device, STATS).unwrap();
        tx.commit().unwrap();
        *remote = merged;
    }

    #[test]
    fn sync_can_be_reenabled_after_saving_a_disabled_preference() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
            .unwrap();
        let key = preference_key("test-account");

        assert_eq!(read_preference(&db, &key).unwrap(), None);

        write_kv(&db, &key, &"cloud-account").unwrap();
        assert_eq!(
            read_preference(&db, &key).unwrap().as_deref(),
            Some("cloud-account")
        );

        write_kv(&db, &key, &Option::<String>::None).unwrap();
        assert_eq!(read_preference(&db, &key).unwrap(), None);

        write_kv(&db, &key, &"cloud-account").unwrap();
        assert_eq!(
            read_preference(&db, &key).unwrap().as_deref(),
            Some("cloud-account")
        );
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
    fn local_comic_archives_and_their_notes_stay_on_the_device() {
        let directory = tempfile::tempdir().unwrap();
        let mut db = crate::db::init_db(directory.path().into()).unwrap();
        let mut cloud = Snapshot::default();
        let mut baseline = Baseline::default();
        add_book(&db, "comic", 10, false);
        update_note(&db, "comic", "comic-note", 11);
        add_book(&db, "public", 12, false);
        add_time(&db, 60);

        let local = load_local(&db, STATS).unwrap();
        let mut archive_in_cloud = merge(&cloud, &local, &baseline, "device").unwrap();
        let Some(Payload::Book { meta, .. }) =
            &mut archive_in_cloud.entries.get_mut("b:comic").unwrap().data
        else {
            panic!("missing comic");
        };
        let mut archive_meta: Value = serde_json::from_str(meta).unwrap();
        archive_meta["localComicArchive"] = json!(true);
        *meta = archive_meta.to_string();
        assert_eq!(validate(&archive_in_cloud), Err("icloudInvalid"));

        db.execute(
            "UPDATE books SET data = ?1 WHERE id = 'comic'",
            [archive_meta.to_string()],
        )
        .unwrap();
        exchange(&mut db, &mut cloud, &mut baseline, "device");
        assert!(!cloud.entries.values().any(|entry| entry.book == "comic"));
        assert!(cloud.entries.contains_key("b:public"));
        assert_eq!(cloud.reading[DAY]["device"], 60);

        // An ordinary record with the same ID must not replace the archive or its notes.
        let mut remote_book = local.entries["b:comic"].clone();
        remote_book.revision += 1;
        cloud.entries.insert("b:comic".to_owned(), remote_book);
        let mut remote_note = local.entries["a:comic-note"].clone();
        remote_note.data = Some(Payload::Annotation {
            json: json!({ "id": "comic-note", "bookId": "comic", "updatedAt": 21 }).to_string(),
        });
        cloud.entries.insert("a:comic-note".to_owned(), remote_note);
        exchange(&mut db, &mut cloud, &mut baseline, "device");

        let stored_meta: String = db
            .query_row("SELECT data FROM books WHERE id = 'comic'", [], |row| {
                row.get(0)
            })
            .unwrap();
        let stored_note: String = db
            .query_row(
                "SELECT data FROM annotations WHERE id = 'comic-note'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert!(
            serde_json::from_str::<BookMeta>(&stored_meta)
                .unwrap()
                .local_comic_archive
        );
        assert_eq!(
            serde_json::from_str::<ChildMeta>(&stored_note)
                .unwrap()
                .updated_at,
            11
        );
        assert!(cloud.entries["b:comic"].data.is_some());
    }
}
