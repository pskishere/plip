use super::*;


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
            params![&id, &book_id, data_json],
        )
        .map_err(|e| e.to_string())?;
        clear_deletion_tombstone(&tx, DELETED_ANNOTATIONS_KV_KEY, &id)
            .map_err(|e| e.to_string())?;
        bump_book_epoch(&tx, &book_id).map_err(|error| error.to_string())?;
        tx.commit().map_err(|error| error.to_string())?;
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn db_delete_annotation(app: tauri::AppHandle, id: String) -> Result<(), String> {
    let deleted_at = crate::oauth_common::now_millis();
    with_db(&app, move |conn| {
        let tx = conn.transaction().map_err(|error| error.to_string())?;
        let book_id: Option<String> = tx
            .query_row("SELECT book_id FROM annotations WHERE id = ?1", params![&id], |row| row.get(0))
            .optional()
            .map_err(|e| e.to_string())?;
        tx.execute("DELETE FROM annotations WHERE id = ?1", params![&id])
            .map_err(|e| e.to_string())?;
        record_deletion_tombstone(
            &tx,
            DELETED_ANNOTATIONS_KV_KEY,
            &id,
            deleted_at,
            MAX_CHILD_ENTRY_TOMBSTONES,
        )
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
            params![&id, &book_id, data_json],
        )
        .map_err(|e| e.to_string())?;
        clear_deletion_tombstone(&tx, DELETED_BOOKMARKS_KV_KEY, &id)
            .map_err(|e| e.to_string())?;
        bump_book_epoch(&tx, &book_id).map_err(|error| error.to_string())?;
        tx.commit().map_err(|error| error.to_string())?;
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn db_delete_bookmark(app: tauri::AppHandle, id: String) -> Result<(), String> {
    let deleted_at = crate::oauth_common::now_millis();
    with_db(&app, move |conn| {
        let tx = conn.transaction().map_err(|error| error.to_string())?;
        let book_id: Option<String> = tx
            .query_row("SELECT book_id FROM bookmarks WHERE id = ?1", params![&id], |row| row.get(0))
            .optional()
            .map_err(|e| e.to_string())?;
        tx.execute("DELETE FROM bookmarks WHERE id = ?1", params![&id])
            .map_err(|e| e.to_string())?;
        record_deletion_tombstone(
            &tx,
            DELETED_BOOKMARKS_KV_KEY,
            &id,
            deleted_at,
            MAX_CHILD_ENTRY_TOMBSTONES,
        )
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

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KvPrefixEntryStat {
    pub key: String,
    pub bytes: u64,
}

pub(super) fn next_prefix_bound(prefix: &str) -> Option<String> {
    let mut bytes = prefix.as_bytes().to_vec();
    while let Some(last) = bytes.pop() {
        if last < u8::MAX {
            bytes.push(last + 1);
            if let Ok(next) = String::from_utf8(bytes.clone()) {
                return Some(next);
            }
        }
    }
    None
}

#[tauri::command]
pub async fn db_kv_prefix_stats(
    app: tauri::AppHandle,
    prefix: String,
) -> Result<Vec<KvPrefixEntryStat>, String> {
    if prefix.is_empty() {
        return Ok(Vec::new());
    }
    read_database(&app, move |conn| {
        let mut out = Vec::new();
        if let Some(upper) = next_prefix_bound(&prefix) {
            let mut stmt = conn.prepare_cached(
                "SELECT key, LENGTH(CAST(value AS BLOB)) FROM kv WHERE key >= ?1 AND key < ?2 ORDER BY key",
            )?;
            let rows = stmt.query_map(params![prefix, upper], |row| {
                let key: String = row.get(0)?;
                let len: i64 = row.get(1)?;
                Ok(KvPrefixEntryStat {
                    key,
                    bytes: len.max(0) as u64,
                })
            })?;
            for item in rows {
                out.push(item?);
            }
        } else {
            let mut stmt = conn.prepare_cached(
                "SELECT key, LENGTH(CAST(value AS BLOB)) FROM kv WHERE key >= ?1 ORDER BY key",
            )?;
            let rows = stmt.query_map(params![prefix], |row| {
                let key: String = row.get(0)?;
                let len: i64 = row.get(1)?;
                Ok(KvPrefixEntryStat {
                    key,
                    bytes: len.max(0) as u64,
                })
            })?;
            for item in rows {
                out.push(item?);
            }
        }
        Ok(out)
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

fn bump_epoch_for_kv_key(
    tx: &rusqlite::Transaction<'_>,
    key: &str,
    bumped_books: &mut HashSet<String>,
    bumped_library: &mut bool,
) -> rusqlite::Result<()> {
    if key == "desktop_compute_jobs_v1" {
        if bumped_books.insert("__tasks__".to_string()) {
            bump_book_epoch(tx, "__tasks__")?;
        }
    } else if key == "plip.reader.agent-conversations.v1"
        || key == "plip.reader.agent-conversations.deleted.v1"
    {
        if !*bumped_library {
            *bumped_library = true;
            bump_library_epoch(tx)?;
        }
    } else if let Some(book_id) = crate::library_sync::parse_translation_book_id(key)
        .or_else(|| crate::library_sync::parse_study_book_id(key))
        .or_else(|| crate::library_sync::parse_glossary_book_id(key))
    {
        if bumped_books.insert(book_id.to_string()) {
            bump_book_epoch(tx, book_id)?;
        }
    } else if !*bumped_library
        && (key.starts_with("book_translation_v1:")
            || key.starts_with("book_study_v1:")
            || key.starts_with("book_glossary_v1:"))
    {
        *bumped_library = true;
        bump_library_epoch(tx)?;
    }
    Ok(())
}

pub(crate) fn set_kv(conn: &mut Connection, key: &str, value: &str) -> rusqlite::Result<()> {
    let tx = conn.transaction()?;
    tx.execute(
        "INSERT OR REPLACE INTO kv (key, value) VALUES (?1, ?2)",
        params![key, value],
    )?;
    let mut bumped_books = HashSet::new();
    let mut bumped_library = false;
    bump_epoch_for_kv_key(&tx, key, &mut bumped_books, &mut bumped_library)?;
    tx.commit()
}

pub(crate) fn set_kv_batch(
    conn: &mut Connection,
    entries: &[(String, String)],
) -> rusqlite::Result<()> {
    if entries.is_empty() {
        return Ok(());
    }
    let tx = conn.transaction()?;
    let mut bumped_books = HashSet::new();
    let mut bumped_library = false;
    {
        let mut stmt = tx.prepare_cached("INSERT OR REPLACE INTO kv (key, value) VALUES (?1, ?2)")?;
        for (key, value) in entries {
            stmt.execute(params![key, value])?;
            bump_epoch_for_kv_key(&tx, key, &mut bumped_books, &mut bumped_library)?;
        }
    }
    tx.commit()
}

#[tauri::command]
pub async fn db_set_kv(
    app: tauri::AppHandle,
    key: String,
    value: String,
) -> Result<(), String> {
    with_db(&app, move |conn| set_kv(conn, &key, &value).map_err(|error| error.to_string())).await
}

#[tauri::command]
pub async fn db_set_kv_batch(
    app: tauri::AppHandle,
    entries: Vec<(String, String)>,
) -> Result<(), String> {
    if entries.is_empty() {
        return Ok(());
    }
    with_db(&app, move |conn| {
        set_kv_batch(conn, &entries).map_err(|error| error.to_string())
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

