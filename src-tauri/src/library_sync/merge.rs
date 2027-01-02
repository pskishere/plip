use super::*;


/// Fast local snapshot that skips reading chapter JSON bodies until we know
/// which books actually changed relative to `baseline` + cloud `rev`.
pub(super) fn load_local_light(conn: &Connection) -> Result<Local> {
    let mut local = Local::default();
    // Original PDFs live as standalone files under `Originals/<book_id>.pdf`;
    // also union any unmigrated rows still in legacy `original_pdfs`.
    let mut pdf_books: BTreeSet<String> = crate::db::originals_dir_from_conn(conn)
        .map(|dir| crate::db::list_original_pdf_book_ids(&dir))
        .unwrap_or_default();
    {
        let mut statement = conn
            .prepare_cached("SELECT book_id FROM original_pdfs")
            .map_err(database_error)?;
        let rows = statement
            .query_map([], |row| row.get::<_, String>(0))
            .map_err(database_error)?;
        pdf_books.extend(rows.flatten());
    }
    local.pdf_books = pdf_books;
    local.chapters_revs = crate::db::chapters_revs(conn).map_err(database_error)?;
    local.chapters_revs_loaded = true;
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
    fn load_kv_scoped(
        conn: &Connection,
        sql: &str,
        parse_book_id: fn(&str) -> Option<&str>,
        live_entries: &Entries,
        book_key: &mut String,
        target: &mut BookScopedEntries,
    ) -> Result<()> {
        let mut stmt = conn.prepare_cached(sql).map_err(database_error)?;
        let rows = stmt
            .query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(database_error)?;
        for row in rows {
            let (key, value) = row.map_err(database_error)?;
            let Some(book) = parse_book_id(&key).map(str::to_owned) else {
                continue;
            };
            book_key.clear();
            book_key.push_str("b:");
            book_key.push_str(&book);
            if !live_entries.contains_key(book_key) {
                continue;
            }
            let revision = json_revision_hint(&value);
            target.insert(
                key,
                BookScopedEntry {
                    book,
                    revision,
                    value: Some(value),
                },
            );
        }
        Ok(())
    }
    load_kv_scoped(
        conn,
        "SELECT key, value FROM kv WHERE key >= 'book_translation_v1:' AND key < 'book_translation_v1;'",
        parse_translation_book_id,
        &local.entries,
        &mut book_key,
        &mut local.translations,
    )?;
    load_kv_scoped(
        conn,
        "SELECT key, value FROM kv WHERE key >= 'book_study_v1:' AND key < 'book_study_v1;'",
        parse_study_book_id,
        &local.entries,
        &mut book_key,
        &mut local.study,
    )?;
    load_kv_scoped(
        conn,
        "SELECT key, value FROM kv WHERE key >= 'book_glossary_v1:' AND key < 'book_glossary_v1;'",
        parse_glossary_book_id,
        &local.entries,
        &mut book_key,
        &mut local.glossaries,
    )?;
    local.deleted_books = crate::db::load_deletion_tombstones(conn, crate::db::DELETED_BOOKS_KV_KEY)
        .map_err(database_error)?;
    local.deleted_annotations =
        crate::db::load_deletion_tombstones(conn, crate::db::DELETED_ANNOTATIONS_KV_KEY)
            .map_err(database_error)?;
    local.deleted_bookmarks =
        crate::db::load_deletion_tombstones(conn, crate::db::DELETED_BOOKMARKS_KV_KEY)
            .map_err(database_error)?;
    Ok(local)
}

pub(super) fn hydrate_local_chapters_for(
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

pub(super) fn fingerprint(entry: &Entry) -> Result<String> {
    // Stream directly into SHA-256 with alphabetical key order matching
    // `serde_json::json!({ ... })` (which uses BTreeMap) without allocating a
    // full `Value` AST or serialized `Vec<u8>` buffer for megabyte books.
    #[derive(Serialize)]
    struct BookFingerprintView<'a> {
        chapters: &'a [Chapter],
        kind: &'static str,
        meta: &'a str,
        updated: i64,
    }
    #[derive(Serialize)]
    struct ChildFingerprintView<'a> {
        json: &'a str,
        kind: &'static str,
    }
    match &entry.data {
        Some(Payload::Book { updated, meta, chapters, .. }) => json_digest(&BookFingerprintView {
            chapters,
            kind: "book",
            meta,
            updated: *updated,
        }),
        Some(Payload::Annotation { json }) => json_digest(&ChildFingerprintView {
            json,
            kind: "annotation",
        }),
        Some(Payload::Bookmark { json }) => json_digest(&ChildFingerprintView {
            json,
            kind: "bookmark",
        }),
        None => json_digest(&Value::Null),
    }
}

pub(super) fn book_unchanged_against_baseline(
    key: &str,
    entry: &Entry,
    local: &Local,
    base: &Baseline,
) -> bool {
    if !local.chapters_revs_loaded || key.strip_prefix("b:") != Some(entry.book.as_str()) {
        return false;
    }
    let Some(Payload::Book { updated, meta, .. }) = &entry.data else {
        return false;
    };
    let Some(base_meta_fp) = base.meta_fingerprints.get(&entry.book) else {
        return false;
    };
    let Some(base_ch_rev) = base.chapters_revs.get(&entry.book) else {
        return false;
    };
    let local_ch_rev = local.chapters_revs.get(&entry.book).copied().unwrap_or(0);
    if *base_ch_rev != local_ch_rev {
        return false;
    }
    book_meta_fingerprint(*updated, meta)
        .map(|fp| fp == *base_meta_fp)
        .unwrap_or(false)
}

/// Non-destructively merge two translation KV JSON payloads:
/// - For per-book pack registries (`:packs`), unions entries by `packId`, keeping
///   the entry with higher `updatedAt` (breaking ties with `prefer_local`).
/// - For chapter translations (legacy `:<lang>:<ch>` and named `:pack:<packId>:<lang>:<ch>`),
///   unions non-empty `paragraphs` when both share the same chapter `signature`.
///
/// Returns `None` for `:preferences`, mismatched signatures, or intentional clears
/// (`paragraphs: {}`), allowing standard revision resolution to decide.
pub(super) fn merge_chapter_translation_json(
    key: &str,
    remote_raw: &str,
    local_raw: &str,
    prefer_local: bool,
) -> Option<String> {
    if key.ends_with(":preferences") {
        return None;
    }
    if key.ends_with(":packs") {
        let remote_val: Value = serde_json::from_str(remote_raw).ok()?;
        let local_val: Value = serde_json::from_str(local_raw).ok()?;
        let remote_obj = remote_val.as_object()?;
        let local_obj = local_val.as_object()?;
        let mut merged = serde_json::Map::new();
        for (pack_id, remote_entry) in remote_obj {
            if remote_entry.is_object() {
                merged.insert(pack_id.clone(), remote_entry.clone());
            }
        }
        for (pack_id, local_entry) in local_obj {
            if !local_entry.is_object() {
                continue;
            }
            match merged.get(pack_id) {
                Some(remote_entry) => {
                    let local_ts = local_entry
                        .get("updatedAt")
                        .and_then(Value::as_u64)
                        .unwrap_or(0);
                    let remote_ts = remote_entry
                        .get("updatedAt")
                        .and_then(Value::as_u64)
                        .unwrap_or(0);
                    if local_ts > remote_ts || (local_ts == remote_ts && prefer_local) {
                        merged.insert(pack_id.clone(), local_entry.clone());
                    }
                }
                None => {
                    merged.insert(pack_id.clone(), local_entry.clone());
                }
            }
        }
        return serde_json::to_string(&Value::Object(merged)).ok();
    }
    let remote_val: Value = serde_json::from_str(remote_raw).ok()?;
    let local_val: Value = serde_json::from_str(local_raw).ok()?;
    let remote_obj = remote_val.as_object()?;
    let local_obj = local_val.as_object()?;
    let remote_sig = remote_obj.get("signature").and_then(Value::as_str)?;
    let local_sig = local_obj.get("signature").and_then(Value::as_str)?;
    if remote_sig.is_empty() || remote_sig != local_sig {
        return None;
    }
    let remote_paras = remote_obj.get("paragraphs").and_then(Value::as_object)?;
    let local_paras = local_obj.get("paragraphs").and_then(Value::as_object)?;
    let has_text = |map: &serde_json::Map<String, Value>| {
        map.values()
            .any(|v| v.as_str().is_some_and(|s| !s.trim().is_empty()))
    };
    if !has_text(remote_paras) || !has_text(local_paras) {
        return None;
    }
    let (primary_obj, primary_paras, secondary_paras) = if prefer_local {
        (local_obj, local_paras, remote_paras)
    } else {
        (remote_obj, remote_paras, local_paras)
    };
    let mut merged_paras = serde_json::Map::new();
    for (idx, val) in secondary_paras {
        if val.as_str().is_some_and(|s| !s.trim().is_empty()) {
            merged_paras.insert(idx.clone(), val.clone());
        }
    }
    for (idx, val) in primary_paras {
        if val.as_str().is_some_and(|s| !s.trim().is_empty()) {
            merged_paras.insert(idx.clone(), val.clone());
        }
    }
    let mut out = primary_obj.clone();
    out.insert("paragraphs".to_owned(), Value::Object(merged_paras));
    let max_updated = remote_obj
        .get("updatedAt")
        .and_then(Value::as_u64)
        .unwrap_or(0)
        .max(
            local_obj
                .get("updatedAt")
                .and_then(Value::as_u64)
                .unwrap_or(0),
        );
    if max_updated > 0 {
        out.insert("updatedAt".to_owned(), Value::from(max_updated));
    }
    serde_json::to_string(&Value::Object(out)).ok()
}

/// Non-destructively merge two chapter study JSON payloads when both describe
/// the same chapter `signature` (and compatible `explanationLanguage`/`version`)
/// and both carry non-empty `paragraphs`.
/// Returns `None` for preferences, mismatched signatures, or intentional clears
/// (`paragraphs: {}`), allowing standard revision resolution to decide.
pub(super) fn merge_chapter_study_json(
    key: &str,
    remote_raw: &str,
    local_raw: &str,
    prefer_local: bool,
) -> Option<String> {
    if key.ends_with(":preferences") {
        return None;
    }
    let remote_val: Value = serde_json::from_str(remote_raw).ok()?;
    let local_val: Value = serde_json::from_str(local_raw).ok()?;
    let remote_obj = remote_val.as_object()?;
    let local_obj = local_val.as_object()?;
    let remote_sig = remote_obj.get("signature").and_then(Value::as_str)?;
    let local_sig = local_obj.get("signature").and_then(Value::as_str)?;
    if remote_sig.is_empty() || remote_sig != local_sig {
        return None;
    }
    if let (Some(r_lang), Some(l_lang)) = (
        remote_obj.get("explanationLanguage").and_then(Value::as_str),
        local_obj.get("explanationLanguage").and_then(Value::as_str),
    ) {
        if !r_lang.is_empty() && !l_lang.is_empty() && r_lang != l_lang {
            return None;
        }
    }
    if let (Some(r_ver), Some(l_ver)) = (
        remote_obj.get("version").and_then(Value::as_u64),
        local_obj.get("version").and_then(Value::as_u64),
    ) {
        if r_ver != l_ver {
            return None;
        }
    }
    let remote_paras = remote_obj.get("paragraphs").and_then(Value::as_object)?;
    let local_paras = local_obj.get("paragraphs").and_then(Value::as_object)?;
    let has_entries = |map: &serde_json::Map<String, Value>| map.values().any(Value::is_object);
    if !has_entries(remote_paras) || !has_entries(local_paras) {
        return None;
    }
    let (primary_obj, primary_paras, secondary_paras) = if prefer_local {
        (local_obj, local_paras, remote_paras)
    } else {
        (remote_obj, remote_paras, local_paras)
    };
    let mut merged_paras = serde_json::Map::new();
    for (idx, val) in secondary_paras {
        if val.is_object() {
            merged_paras.insert(idx.clone(), val.clone());
        }
    }
    for (idx, val) in primary_paras {
        if val.is_object() {
            merged_paras.insert(idx.clone(), val.clone());
        }
    }
    let mut out = primary_obj.clone();
    out.insert("paragraphs".to_owned(), Value::Object(merged_paras));
    let max_updated = remote_obj
        .get("updatedAt")
        .and_then(Value::as_u64)
        .unwrap_or(0)
        .max(
            local_obj
                .get("updatedAt")
                .and_then(Value::as_u64)
                .unwrap_or(0),
        );
    if max_updated > 0 {
        out.insert("updatedAt".to_owned(), Value::from(max_updated));
    }
    serde_json::to_string(&Value::Object(out)).ok()
}

/// Non-destructively merge two per-book glossary JSON payloads by case-insensitive
/// deduplication on `source`. Primary entries appear first (keeping primary's
/// `source`/`target` when colliding), followed by unique secondary entries, capped
/// at 60 terms. Returns `None` when either side intentionally cleared `entries: []`.
pub(super) fn merge_book_glossary_json(
    remote_raw: &str,
    local_raw: &str,
    prefer_local: bool,
) -> Option<String> {
    let remote_val: Value = serde_json::from_str(remote_raw).ok()?;
    let local_val: Value = serde_json::from_str(local_raw).ok()?;
    let remote_obj = remote_val.as_object()?;
    let local_obj = local_val.as_object()?;
    let remote_entries = remote_obj.get("entries").and_then(Value::as_array)?;
    let local_entries = local_obj.get("entries").and_then(Value::as_array)?;
    let valid_entry = |item: &Value| -> Option<(String, Value)> {
        let obj = item.as_object()?;
        let source = obj.get("source").and_then(Value::as_str)?.trim();
        let target = obj.get("target").and_then(Value::as_str)?.trim();
        if source.is_empty() || target.is_empty() {
            return None;
        }
        let mut cleaned = obj.clone();
        cleaned.insert("source".to_owned(), Value::String(source.to_owned()));
        cleaned.insert("target".to_owned(), Value::String(target.to_owned()));
        Some((source.to_lowercase(), Value::Object(cleaned)))
    };
    let remote_valid: Vec<(String, Value)> = remote_entries.iter().filter_map(valid_entry).collect();
    let local_valid: Vec<(String, Value)> = local_entries.iter().filter_map(valid_entry).collect();
    if remote_valid.is_empty() || local_valid.is_empty() {
        return None;
    }
    let (primary_obj, primary_list, secondary_list) = if prefer_local {
        (local_obj, &local_valid, &remote_valid)
    } else {
        (remote_obj, &remote_valid, &local_valid)
    };
    let mut seen = BTreeSet::new();
    let mut merged_entries = Vec::new();
    for (norm_source, val) in primary_list.iter().chain(secondary_list.iter()) {
        if merged_entries.len() >= 60 {
            break;
        }
        if seen.insert(norm_source.clone()) {
            merged_entries.push(val.clone());
        }
    }
    let mut out = primary_obj.clone();
    out.insert("entries".to_owned(), Value::Array(merged_entries));
    let max_updated = remote_obj
        .get("updatedAt")
        .and_then(Value::as_u64)
        .unwrap_or(0)
        .max(
            local_obj
                .get("updatedAt")
                .and_then(Value::as_u64)
                .unwrap_or(0),
        );
    if max_updated > 0 {
        out.insert("updatedAt".to_owned(), Value::from(max_updated));
    }
    serde_json::to_string(&Value::Object(out)).ok()
}

#[derive(Clone, Copy)]
pub(super) enum ScopedValueMerger {
    Translation,
    Study,
    Glossary,
}

#[allow(clippy::too_many_arguments)]
pub(super) fn merge_book_scoped(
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
    merger: ScopedValueMerger,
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
        if let (Some(other), Some(local_raw)) = (merged.get(key), candidate.value.as_deref()) {
            if let Some(remote_raw) = other.value.as_deref() {
                if remote_raw != local_raw {
                    let combined = match merger {
                        ScopedValueMerger::Translation => {
                            merge_chapter_translation_json(key, remote_raw, local_raw, take_local)
                        }
                        ScopedValueMerger::Study => {
                            merge_chapter_study_json(key, remote_raw, local_raw, take_local)
                        }
                        ScopedValueMerger::Glossary => {
                            merge_book_glossary_json(remote_raw, local_raw, take_local)
                        }
                    };
                    if let Some(combined) = combined {
                        let combined_rev = if combined == remote_raw {
                            other.revision
                        } else {
                            revision.max(other.revision).max(candidate.revision)
                        };
                        merged.insert(
                            key.clone(),
                            BookScopedEntry {
                                book: candidate.book,
                                revision: combined_rev,
                                value: Some(combined),
                            },
                        );
                        continue;
                    }
                }
            }
        }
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

pub(super) fn job_status_rank(status: &str) -> u8 {
    match status {
        "done" => 6,
        "cancelled" => 5,
        "failed" => 4,
        "running" => 3,
        "paused" => 2,
        "pending" => 1,
        _ => 0,
    }
}

/// Deterministic tiebreak between two job records with equal `updatedAt`,
/// matching the shared Web/Native wire contract:
/// 1) status rank: done (6) > cancelled (5) > failed (4) > running (3) > paused (2) > pending (1)
/// 2) completedChapters (`Option<u64>`, None < Some(0))
/// 3) lexicographically greater `claimedBy`
/// 4) higher `leaseExpiresAt`
pub(super) fn job_tiebreak_cmp(a: &Value, b: &Value) -> std::cmp::Ordering {
    let status_a = a.get("status").and_then(Value::as_str).unwrap_or("");
    let status_b = b.get("status").and_then(Value::as_str).unwrap_or("");
    let completed_a = a.get("completedChapters").and_then(Value::as_u64);
    let completed_b = b.get("completedChapters").and_then(Value::as_u64);
    let claimed_a = a.get("claimedBy").and_then(Value::as_str).unwrap_or("");
    let claimed_b = b.get("claimedBy").and_then(Value::as_str).unwrap_or("");
    let lease_a = a.get("leaseExpiresAt").and_then(Value::as_u64).unwrap_or(0);
    let lease_b = b.get("leaseExpiresAt").and_then(Value::as_u64).unwrap_or(0);
    job_status_rank(status_a)
        .cmp(&job_status_rank(status_b))
        .then_with(|| completed_a.cmp(&completed_b))
        .then_with(|| claimed_a.cmp(claimed_b))
        .then_with(|| lease_a.cmp(&lease_b))
}

/// Merge two `desktop_compute_jobs_v1` JSON payloads per job ID using the max
/// observed timestamp in the payloads as the tombstone pruning reference (pure
/// and deterministic for cross-language tests).
#[cfg(test)]
pub(super) fn merge_desktop_compute_jobs_json(remote_raw: &str, local_raw: &str) -> Option<String> {
    merge_desktop_compute_jobs_json_at(remote_raw, local_raw, None)
}

/// Merge two `desktop_compute_jobs_v1` JSON payloads per job ID (keeping the
/// newer `updatedAt` for each job and breaking equal-timestamp ties
/// deterministically across Web and Native) so concurrent device updates never
/// clobber each other.
pub(super) fn merge_desktop_compute_jobs_json_at(
    remote_raw: &str,
    local_raw: &str,
    reference_now: Option<u64>,
) -> Option<String> {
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
    fn status_of(job: &Value) -> &str {
        job.get("status").and_then(Value::as_str).unwrap_or("")
    }
    for source in [&remote_val, &local_val] {
        let Some(jobs) = source.get("jobs").and_then(Value::as_array) else {
            continue;
        };
        for job in jobs {
            let Some(id) = job.get("id").and_then(Value::as_str) else {
                continue;
            };
            if id.is_empty() {
                continue;
            }
            let ts = job
                .get("updatedAt")
                .and_then(Value::as_u64)
                .or_else(|| job.get("createdAt").and_then(Value::as_u64))
                .unwrap_or(0);
            max_updated = max_updated.max(ts);
            let incoming = status_of(job);
            match by_id.get(id).cloned() {
                None => {
                    by_id.insert(id.to_owned(), (ts, job.clone()));
                }
                Some((prev_ts, prev_val)) => {
                    let prev_state = status_of(&prev_val);
                    // An in-flight "still running" write must not undo a pause.
                    // Keep the pause and the further chapter progress. A newer
                    // pending write is a resume and wins on its timestamp.
                    if (prev_state == "paused" && incoming == "running")
                        || (prev_state == "running" && incoming == "paused")
                    {
                        let (paused, running) = if prev_state == "paused" {
                            (prev_val, job.clone())
                        } else {
                            (job.clone(), prev_val)
                        };
                        let mut merged_job = paused;
                        let completed = merged_job
                            .get("completedChapters")
                            .and_then(Value::as_u64)
                            .unwrap_or(0)
                            .max(
                                running
                                    .get("completedChapters")
                                    .and_then(Value::as_u64)
                                    .unwrap_or(0),
                            );
                        if completed > 0 {
                            merged_job["completedChapters"] = Value::from(completed);
                        }
                        let merged_ts = merged_job
                            .get("updatedAt")
                            .and_then(Value::as_u64)
                            .or_else(|| merged_job.get("createdAt").and_then(Value::as_u64))
                            .unwrap_or(0);
                        by_id.insert(id.to_owned(), (merged_ts, merged_job));
                    } else if ts > prev_ts {
                        let mut next = job.clone();
                        // Sticky cancel: a newer in-flight write never resurrects
                        // a job another device already cancelled (unless completed).
                        if prev_state == "cancelled"
                            && incoming != "cancelled"
                            && incoming != "done"
                        {
                            next["status"] = serde_json::json!("cancelled");
                        }
                        by_id.insert(id.to_owned(), (ts, next));
                    } else if ts == prev_ts {
                        if job_tiebreak_cmp(job, &prev_val) == std::cmp::Ordering::Greater {
                            by_id.insert(id.to_owned(), (ts, job.clone()));
                        }
                    } else if incoming == "cancelled"
                        && prev_state != "cancelled"
                        && prev_state != "done"
                    {
                        let mut next = prev_val;
                        next["status"] = serde_json::json!("cancelled");
                        by_id.insert(id.to_owned(), (prev_ts, next));
                    }
                }
            }
        }
    }
    // Preserve `removedJobs` tombstones (newer timestamp wins, prune entries
    // older than 60 days relative to reference_now / max timestamp, cap 120).
    let mut removed: BTreeMap<String, u64> = BTreeMap::new();
    let mut max_removed_ts = 0u64;
    for source in [&remote_val, &local_val] {
        let Some(map) = source.get("removedJobs").and_then(Value::as_object) else {
            continue;
        };
        for (id, at) in map {
            if id.is_empty() {
                continue;
            }
            let Some(ts) = at.as_u64() else { continue };
            max_removed_ts = max_removed_ts.max(ts);
            removed
                .entry(id.clone())
                .and_modify(|prev| *prev = (*prev).max(ts))
                .or_insert(ts);
        }
    }
    let effective_now = reference_now
        .unwrap_or(0)
        .max(max_updated)
        .max(max_removed_ts);
    removed.retain(|_, ts| effective_now.saturating_sub(*ts) <= REMOVED_JOB_TTL_MS);

    let mut drop_jobs = Vec::new();
    let mut drop_removed = Vec::new();
    for (id, removed_at) in &removed {
        let Some((ts, job)) = by_id.get(id) else {
            continue;
        };
        let status = status_of(job);
        // Only a genuinely newer pending request brings the same id back.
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
    jobs.sort_by(|a, b| {
        b.0.cmp(&a.0)
            .then_with(|| job_tiebreak_cmp(&b.1, &a.1))
            .then_with(|| {
                let id_a = a.1.get("id").and_then(Value::as_str).unwrap_or("");
                let id_b = b.1.get("id").and_then(Value::as_str).unwrap_or("");
                id_a.cmp(id_b)
            })
    });
    jobs.truncate(MAX_STORED_JOBS);
    let mut merged = serde_json::json!({
        "updatedAt": max_updated,
        "jobs": jobs.into_iter().map(|(_, v)| v).collect::<Vec<_>>(),
    });
    if !removed.is_empty() {
        let mut kept: Vec<(String, u64)> = removed.into_iter().collect();
        kept.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| b.0.cmp(&a.0)));
        kept.truncate(MAX_REMOVED_JOBS);
        let mut map = serde_json::Map::new();
        for (id, ts) in kept {
            map.insert(id, Value::from(ts));
        }
        merged["removedJobs"] = Value::Object(map);
    }
    serde_json::to_string(&merged).ok()
}

pub(super) fn tasks_need_sync(raw: &str) -> bool {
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

/// Tombstone any jobs belonging to books in `deleted_books` inside the global
/// desktop compute job store without disturbing jobs for other books.
pub(super) fn clear_deleted_book_tasks_in_store(
    raw: &str,
    deleted_books: &BTreeSet<String>,
    now_ms: u64,
) -> Option<String> {
    if deleted_books.is_empty() {
        return Some(raw.to_owned());
    }
    let mut value: Value = serde_json::from_str(raw).ok()?;
    let jobs_arr = value.get("jobs").and_then(Value::as_array)?.clone();
    let mut kept_jobs = Vec::with_capacity(jobs_arr.len());
    let mut removed = value
        .get("removedJobs")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let mut changed = false;
    for job in jobs_arr {
        let is_deleted_book = job
            .get("bookId")
            .and_then(Value::as_str)
            .is_some_and(|book_id| deleted_books.contains(book_id));
        if is_deleted_book {
            if let Some(id) = job.get("id").and_then(Value::as_str) {
                let job_ts = job.get("updatedAt").and_then(Value::as_u64).unwrap_or(0);
                let prev = removed.get(id).and_then(Value::as_u64).unwrap_or(0);
                removed.insert(id.to_owned(), Value::from(now_ms.max(job_ts).max(prev)));
            }
            changed = true;
        } else {
            kept_jobs.push(job);
        }
    }
    if !changed {
        return Some(raw.to_owned());
    }
    let prev_updated = value.get("updatedAt").and_then(Value::as_u64).unwrap_or(0);
    value["updatedAt"] = Value::from(prev_updated.max(now_ms));
    value["jobs"] = Value::Array(kept_jobs);
    if !removed.is_empty() {
        value["removedJobs"] = Value::Object(removed);
    }
    serde_json::to_string(&value).ok()
}

/// Canonical JSON digest for `desktop_compute_jobs_v1` independent of key order
/// or whitespace so TS and Rust representations hash identically.
pub(super) fn jobs_canonical_fingerprint(raw: Option<&str>) -> Option<String> {
    let Some(raw) = raw else {
        return json_digest(&Value::Null).ok();
    };
    if let Ok(val) = serde_json::from_str::<Value>(raw) {
        return json_digest(&val).ok();
    }
    value_fingerprint(&Some(raw.to_owned())).ok()
}

pub(super) fn merge(remote: &BookState, local: &Local, base: &Baseline, publish_translations: bool) -> Result<BookState> {
    let newest = remote
        .entries
        .values()
        .map(|entry| entry.revision)
        .chain(remote.translations.values().map(|e| e.revision))
        .chain(remote.study.values().map(|e| e.revision))
        .chain(remote.glossary.iter().map(|e| e.revision))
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
            if entries.contains_key(key)
                && (book_unchanged_against_baseline(key, entry, local, base)
                    || previous == &fingerprint(entry)?)
            {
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
        let local_deleted_ts = match key.split_once(':') {
            Some(("b", id)) => local.deleted_books.get(id).copied(),
            Some(("a", id)) => local.deleted_annotations.get(id).copied(),
            Some(("m", id)) => local.deleted_bookmarks.get(id).copied(),
            _ => None,
        };
        let missing_locally = !local.entries.contains_key(key);
        let tombstoned_locally = missing_locally
            && local_deleted_ts.is_some_and(|deleted_at| deleted_at >= entry.revision);
        let removed = (base.fingerprints.contains_key(key) && missing_locally) || tombstoned_locally;
        if removed || local.private.contains(&entry.book) {
            entry.data = None;
            entry.revision = revision.max(local_deleted_ts.unwrap_or(0));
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
        ScopedValueMerger::Translation,
    )?;
    let study = merge_book_scoped(
        &remote.study,
        &local.study,
        true,
        &base.study_fingerprints,
        &base.private_books,
        local,
        &live,
        revision,
        ScopedValueMerger::Study,
    )?;
    let mut remote_glossary = BookScopedEntries::new();
    if let Some(entry) = &remote.glossary {
        remote_glossary.insert(glossary_kv_key(&entry.book), entry.clone());
    }
    let merged_glossary_map = merge_book_scoped(
        &remote_glossary,
        &local.glossaries,
        true,
        &base.glossary_fingerprints,
        &base.private_books,
        local,
        &live,
        revision,
        ScopedValueMerger::Glossary,
    )?;
    let glossary = merged_glossary_map.into_values().next();
    Ok(BookState {
        version: 1,
        entries,
        translations,
        translation_shards: remote.translation_shards.clone(),
        study,
        study_shards: remote.study_shards.clone(),
        glossary,
    })
}
