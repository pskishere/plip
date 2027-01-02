use super::*;


pub(super) fn write_entry(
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
            {
                let mut owner_stmt =
                    tx.prepare_cached("SELECT book_id FROM chapters WHERE id = ?1")?;
                for chapter in chapters {
                    if let Some(existing_book_id) = owner_stmt
                        .query_row([&chapter.id], |row| row.get::<_, String>(0))
                        .optional()?
                    {
                        if existing_book_id != id {
                            return Err(rusqlite::Error::SqliteFailure(
                                rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_CONSTRAINT),
                                Some(format!(
                                    "Chapter ID collision: chapter '{}' already belongs to another book",
                                    chapter.id
                                )),
                            ));
                        }
                    }
                }
            }
            tx.execute("DELETE FROM chapters WHERE book_id = ?1", [id])?;
            crate::db::delete_book_rag_chunks(tx, id)?;
            tx.execute(
                "INSERT OR IGNORE INTO pending_rag_indexes (book_id) VALUES (?1)",
                [id],
            )?;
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

/// Pre-indexed per-book key maps built once per sync attempt in O(E + T + S + G) to
/// avoid O(B * (E + T + S + G)) linear scans inside the per-book loop.
pub(super) struct SyncBookIndex<'a> {
    pub(super) local_entries_by_book: HashMap<&'a str, Vec<&'a str>>,
    pub(super) local_translations_by_book: HashMap<&'a str, Vec<&'a str>>,
    pub(super) local_study_by_book: HashMap<&'a str, Vec<&'a str>>,
    pub(super) local_glossaries_by_book: HashMap<&'a str, Vec<&'a str>>,
    pub(super) baseline_entries_by_book: HashMap<&'a str, Vec<&'a str>>,
    pub(super) baseline_translations_by_book: HashMap<&'a str, Vec<&'a str>>,
    pub(super) baseline_study_by_book: HashMap<&'a str, Vec<&'a str>>,
    pub(super) baseline_glossaries_by_book: HashMap<&'a str, Vec<&'a str>>,
    pub(super) has_unindexed_baseline_entries: bool,
}

impl<'a> SyncBookIndex<'a> {
    pub(super) fn build(local: &'a Local, baseline: &'a Baseline) -> Self {
        let mut local_entries_by_book: HashMap<&'a str, Vec<&'a str>> = HashMap::new();
        for (key, entry) in &local.entries {
            local_entries_by_book
                .entry(entry.book.as_str())
                .or_default()
                .push(key.as_str());
        }
        let mut local_translations_by_book: HashMap<&'a str, Vec<&'a str>> = HashMap::new();
        for (key, entry) in &local.translations {
            local_translations_by_book
                .entry(entry.book.as_str())
                .or_default()
                .push(key.as_str());
        }
        let mut local_study_by_book: HashMap<&'a str, Vec<&'a str>> = HashMap::new();
        for (key, entry) in &local.study {
            local_study_by_book
                .entry(entry.book.as_str())
                .or_default()
                .push(key.as_str());
        }
        let mut local_glossaries_by_book: HashMap<&'a str, Vec<&'a str>> = HashMap::new();
        for (key, entry) in &local.glossaries {
            local_glossaries_by_book
                .entry(entry.book.as_str())
                .or_default()
                .push(key.as_str());
        }
        let mut baseline_entries_by_book: HashMap<&'a str, Vec<&'a str>> = HashMap::new();
        let mut has_unindexed_baseline_entries = false;
        for key in baseline.fingerprints.keys() {
            if let Some(book_id) = key.strip_prefix("b:") {
                baseline_entries_by_book
                    .entry(book_id)
                    .or_default()
                    .push(key.as_str());
            } else if let Some(book_id) = baseline.entry_books.get(key) {
                baseline_entries_by_book
                    .entry(book_id.as_str())
                    .or_default()
                    .push(key.as_str());
            } else if let Some(entry) = local.entries.get(key) {
                baseline_entries_by_book
                    .entry(entry.book.as_str())
                    .or_default()
                    .push(key.as_str());
            } else {
                has_unindexed_baseline_entries = true;
            }
        }
        let mut baseline_translations_by_book: HashMap<&'a str, Vec<&'a str>> = HashMap::new();
        for key in baseline.translation_fingerprints.keys() {
            if let Some(book_id) = parse_translation_book_id(key) {
                baseline_translations_by_book
                    .entry(book_id)
                    .or_default()
                    .push(key.as_str());
            } else if let Some(entry) = local.translations.get(key) {
                baseline_translations_by_book
                    .entry(entry.book.as_str())
                    .or_default()
                    .push(key.as_str());
            }
        }
        let mut baseline_study_by_book: HashMap<&'a str, Vec<&'a str>> = HashMap::new();
        for key in baseline.study_fingerprints.keys() {
            if let Some(book_id) = parse_study_book_id(key) {
                baseline_study_by_book
                    .entry(book_id)
                    .or_default()
                    .push(key.as_str());
            } else if let Some(entry) = local.study.get(key) {
                baseline_study_by_book
                    .entry(entry.book.as_str())
                    .or_default()
                    .push(key.as_str());
            }
        }
        let mut baseline_glossaries_by_book: HashMap<&'a str, Vec<&'a str>> = HashMap::new();
        for key in baseline.glossary_fingerprints.keys() {
            if let Some(book_id) = parse_glossary_book_id(key) {
                baseline_glossaries_by_book
                    .entry(book_id)
                    .or_default()
                    .push(key.as_str());
            } else if let Some(entry) = local.glossaries.get(key) {
                baseline_glossaries_by_book
                    .entry(entry.book.as_str())
                    .or_default()
                    .push(key.as_str());
            }
        }
        Self {
            local_entries_by_book,
            local_translations_by_book,
            local_study_by_book,
            local_glossaries_by_book,
            baseline_entries_by_book,
            baseline_translations_by_book,
            baseline_study_by_book,
            baseline_glossaries_by_book,
            has_unindexed_baseline_entries,
        }
    }
}

/// Check whether one book is completely unchanged locally relative to `baseline`
/// and its remote sidecar revision still matches the last synchronized revision.
/// When true, the 3-way merge is a guaranteed no-op so we can skip downloading
/// and re-uploading its sidecar.
#[allow(clippy::too_many_arguments)]
pub(super) fn can_skip_unchanged_book(
    book_id: &str,
    remote_rev: &str,
    namespace: &str,
    account: &str,
    baseline: &Baseline,
    local: &Local,
    index: &SyncBookIndex<'_>,
    publish_translations: bool,
    locally_deleted_child_books: &BTreeSet<String>,
    legacy_unknown_deletions: bool,
    original_files_by_book: &BTreeMap<String, Vec<(String, PathBuf)>>,
    pdf_files_by_book: &BTreeMap<String, PathBuf>,
    media_files_by_book: &BTreeMap<String, PathBuf>,
    precomputed_file_hashes: &HashMap<PathBuf, String>,
    auto_download_media: bool,
    inventory: Option<&BTreeSet<String>>,
) -> bool {
    if legacy_unknown_deletions || locally_deleted_child_books.contains(book_id) {
        return false;
    }
    if !baseline
        .sidecar_revs
        .get(book_id)
        .is_some_and(|base_rev| crate::cloud_library::etags_match(base_rev, remote_rev))
    {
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
    if let Some(keys) = index.local_entries_by_book.get(book_id) {
        for &key in keys {
            if key == book_key {
                continue;
            }
            let Some(entry) = local.entries.get(key) else {
                continue;
            };
            let Ok(fp) = fingerprint(entry) else {
                return false;
            };
            if baseline.fingerprints.get(key).map(String::as_str) != Some(fp.as_str()) {
                return false;
            }
        }
    }
    fn scoped_entries_unchanged(
        local_keys: Option<&Vec<&str>>,
        base_keys: Option<&Vec<&str>>,
        local_map: &BookScopedEntries,
        base_fps: &BTreeMap<String, String>,
    ) -> bool {
        if let Some(keys) = local_keys {
            for &key in keys {
                let Some(entry) = local_map.get(key) else {
                    continue;
                };
                let Ok(fp) = value_fingerprint(&entry.value) else {
                    return false;
                };
                if base_fps.get(key).map(String::as_str) != Some(fp.as_str()) {
                    return false;
                }
            }
        }
        if let Some(base_keys) = base_keys {
            for &key in base_keys {
                if !local_map.contains_key(key) {
                    return false;
                }
            }
        }
        true
    }
    if publish_translations
        && !scoped_entries_unchanged(
            index.local_translations_by_book.get(book_id),
            index.baseline_translations_by_book.get(book_id),
            &local.translations,
            &baseline.translation_fingerprints,
        )
    {
        return false;
    }
    if !scoped_entries_unchanged(
        index.local_study_by_book.get(book_id),
        index.baseline_study_by_book.get(book_id),
        &local.study,
        &baseline.study_fingerprints,
    ) {
        return false;
    }
    if !scoped_entries_unchanged(
        index.local_glossaries_by_book.get(book_id),
        index.baseline_glossaries_by_book.get(book_id),
        &local.glossaries,
        &baseline.glossary_fingerprints,
    ) {
        return false;
    }
    // Verify PDF presence & sync state.
    if let Some(Payload::Book { meta, .. }) = &book_entry.data {
        if meta_is_pdf(meta) && !local.pdf_books.contains(book_id) {
            return false;
        }
        if local.pdf_books.contains(book_id) {
            let Some(base_pdf_hash) = baseline.pdf_hashes.get(book_id) else {
                return false;
            };
            if let Some(local_pdf_hash) = pdf_files_by_book
                .get(book_id)
                .and_then(|path| precomputed_file_hashes.get(path))
            {
                if local_pdf_hash != base_pdf_hash {
                    let next_asset = versioned_pdf_shard_asset_name(book_id, local_pdf_hash);
                    if !shard_upload_backed_off(namespace, account, &next_asset, local_pdf_hash) {
                        return false;
                    }
                }
            }
            let versioned_asset = versioned_pdf_shard_asset_name(book_id, base_pdf_hash);
            let legacy_asset = pdf_shard_asset_name(book_id);
            let asset_missing = match baseline.pdf_assets.get(book_id) {
                Some(asset) => inventory_has_asset(inventory, asset) == Some(false),
                None => {
                    inventory_has_asset(inventory, &versioned_asset) == Some(false)
                        && inventory_has_asset(inventory, &legacy_asset) == Some(false)
                }
            };
            if asset_missing {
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
                let Some(hash) = precomputed_file_hashes.get(path) else {
                    return false;
                };
                let versioned_asset = versioned_original_asset_name(book_id, ext, hash);
                let valid_pinned = pinned_asset.filter(|&asset| {
                    is_valid_original_asset_for_book_ext(book_id, ext, asset, Some(hash))
                });
                if !shard_upload_backed_off(namespace, account, &versioned_asset, hash) {
                    let Some(active_asset) = valid_pinned else {
                        return false;
                    };
                    if inventory_has_asset(inventory, active_asset) == Some(false) {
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
            let Some(hash) = precomputed_file_hashes.get(path) else {
                return false;
            };
            if !shard_upload_backed_off(namespace, account, &expected_asset, hash) {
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
    pub target_book_ids: Option<BTreeSet<String>>,
    pub jobs_only: bool,
}

impl Default for SidecarSyncOptions<'_> {
    fn default() -> Self {
        Self {
            archives_dir: None,
            publish_translations: true,
            auto_download_media: false,
            target_book_ids: None,
            jobs_only: false,
        }
    }
}

/// Fast-path jobs-only sync that ONLY touches `global/plip-jobs-v1.json` (1-2
/// HTTP requests, zero `books/` PROPFINDs, zero book sidecar reads/writes) and
/// returns whether local `desktop_compute_jobs_v1` changed.
pub(crate) async fn sync_jobs_only<T: Transport + Sync>(
    transport: &T,
    db: &crate::db::DbState,
    account: &str,
    namespace: &str,
    guard: &(dyn Fn() -> std::result::Result<(), String> + Sync),
) -> std::result::Result<bool, String> {
    guard()?;
    let target = SyncTarget { account };
    let db_arc = std::sync::Arc::clone(&db.0);
    let baseline_key = sidecar_baseline_key(namespace, account);
    let (local_raw, baseline) = {
        let db_arc = std::sync::Arc::clone(&db_arc);
        let key = baseline_key.clone();
        tauri::async_runtime::spawn_blocking(
            move || -> std::result::Result<(Option<String>, Baseline), String> {
                let conn = db_arc.lock().map_err(|_| "cloudDatabase".to_owned())?;
                let local_raw: Option<String> = conn
                    .query_row(
                        "SELECT value FROM kv WHERE key = ?1",
                        [DESKTOP_COMPUTE_JOBS_KEY],
                        |row| row.get(0),
                    )
                    .optional()
                    .map_err(database_error)?;
                let baseline = read_kv::<Baseline>(&conn, &key)?.unwrap_or_default();
                Ok((local_raw, baseline))
            },
        )
        .await
        .map_err(|_| "cloudFailed".to_owned())??
    };
    let local_fp = jobs_canonical_fingerprint(local_raw.as_deref());
    let local_has_jobs = local_raw.as_deref().is_some_and(tasks_need_sync);
    let local_unchanged =
        baseline.jobs_fingerprint.is_some() && local_fp == baseline.jobs_fingerprint;

    let mut known_remote_rev: Option<String> = None;
    let mut inventory_known = false;
    if (local_unchanged && baseline.jobs_rev.is_some())
        || (!local_has_jobs && baseline.jobs_rev.is_none())
    {
        if let Some(probed) = transport
            .fetch_asset_rev(&target, crate::cloud_paths::JOBS_ASSET)
            .await?
        {
            inventory_known = true;
            known_remote_rev = probed;
        }
    }

    let (jobs_changed, (next_rev, next_fp)) = sync_shared_jobs_cached(
        transport,
        db,
        &target,
        inventory_known,
        known_remote_rev.as_deref(),
        baseline.jobs_rev.as_deref(),
        baseline.jobs_fingerprint.as_deref(),
        &[],
        &BTreeSet::new(),
    )
    .await?;

    if next_rev != baseline.jobs_rev || next_fp != baseline.jobs_fingerprint {
        let db_arc = std::sync::Arc::clone(&db_arc);
        let key = baseline_key.clone();
        tauri::async_runtime::spawn_blocking(move || -> std::result::Result<(), String> {
            let mut conn = db_arc.lock().map_err(|_| "cloudDatabase".to_owned())?;
            let tx = conn.transaction().map_err(database_error)?;
            let mut latest = read_kv::<Baseline>(&tx, &key)?.unwrap_or_default();
            latest.jobs_rev = next_rev;
            latest.jobs_fingerprint = next_fp;
            write_kv(&tx, &key, &latest)?;
            tx.commit().map_err(database_error)?;
            Ok(())
        })
        .await
        .map_err(|_| "cloudFailed".to_owned())??;
    }
    Ok(jobs_changed)
}

/// Sync the independent global job queue `global/plip-jobs-v1.json` via
/// conditional `If-Match` PUT with up to 3 conflict retries (re-GET, merge via
/// `merge_desktop_compute_jobs_json_at`, retry PUT). Skips both download and
/// upload when remote ETag matches `baseline_rev` and local canonical
/// fingerprint matches `baseline_fp`.
#[allow(clippy::too_many_arguments)]
pub(super) async fn sync_shared_jobs_cached<T: Transport + Sync>(
    transport: &T,
    db: &crate::db::DbState,
    target: &SyncTarget<'_>,
    inventory_known: bool,
    remote_rev: Option<&str>,
    baseline_rev: Option<&str>,
    baseline_fp: Option<&str>,
    extra_remote_tasks: &[String],
    deleted_books: &BTreeSet<String>,
) -> std::result::Result<(bool, (Option<String>, Option<String>)), String> {
    const MAX_CONFLICT_RETRIES: usize = 3;
    let load_local_jobs = || {
        let db_arc = std::sync::Arc::clone(&db.0);
        async move {
            tauri::async_runtime::spawn_blocking(move || -> std::result::Result<Option<String>, String> {
                let conn = db_arc.lock().map_err(|_| "cloudDatabase".to_owned())?;
                let raw: Option<String> = conn
                    .query_row(
                        "SELECT value FROM kv WHERE key = ?1",
                        [DESKTOP_COMPUTE_JOBS_KEY],
                        |row| row.get(0),
                    )
                    .optional()
                    .map_err(database_error)?;
                Ok(raw)
            })
            .await
            .map_err(|_| "cloudFailed".to_owned())?
        }
    };

    let initial_local = load_local_jobs().await?;
    let initial_local_fp = jobs_canonical_fingerprint(initial_local.as_deref());
    let local_has_jobs = initial_local.as_deref().is_some_and(tasks_need_sync);
    let has_extra = !extra_remote_tasks.is_empty() || !deleted_books.is_empty();

    if !has_extra {
        if inventory_known && remote_rev.is_none() && !local_has_jobs {
            return Ok((false, (None, initial_local_fp)));
        }
        if let (Some(remote), Some(base)) = (remote_rev, baseline_rev) {
            if crate::cloud_library::etags_match(remote, base)
                && initial_local_fp.as_deref() == baseline_fp
            {
                return Ok((false, (Some(remote.to_owned()), initial_local_fp)));
            }
        }
    }

    let empty_store = r#"{"updatedAt":0,"jobs":[]}"#;
    let mut final_rev: Option<String> = None;
    let mut final_merged: Option<String> = None;

    for attempt in 0..=MAX_CONFLICT_RETRIES {
        let fetched = transport
            .fetch_book_sidecar_with_rev(target, crate::cloud_paths::JOBS_ASSET)
            .await?;
        let (remote_raw, fetched_rev) = match fetched {
            Some((bytes, rev)) => {
                let text = String::from_utf8(bytes)
                    .ok()
                    .filter(|s| serde_json::from_str::<Value>(s).is_ok_and(|v| v.is_object()));
                (text, rev)
            }
            None => (None, None),
        };
        let local_raw = if attempt == 0 {
            initial_local.clone()
        } else {
            load_local_jobs().await?
        };
        let now_ms = now();
        let mut merged_opt: Option<String> = match (remote_raw.as_deref(), local_raw.as_deref()) {
            (Some(r), Some(l)) => merge_desktop_compute_jobs_json_at(r, l, Some(now_ms)),
            (Some(r), None) => merge_desktop_compute_jobs_json_at(r, empty_store, Some(now_ms)),
            (None, Some(l)) => merge_desktop_compute_jobs_json_at(empty_store, l, Some(now_ms)),
            (None, None) => None,
        };
        for extra in extra_remote_tasks {
            merged_opt = match merged_opt.as_deref() {
                Some(curr) => merge_desktop_compute_jobs_json_at(curr, extra, Some(now_ms)),
                None => merge_desktop_compute_jobs_json_at(empty_store, extra, Some(now_ms)),
            };
        }
        if !deleted_books.is_empty() {
            if let Some(curr) = merged_opt.as_deref() {
                if let Some(cleared) = clear_deleted_book_tasks_in_store(curr, deleted_books, now_ms)
                {
                    merged_opt = Some(cleared);
                }
            }
        }

        let needs_upload = match (remote_raw.as_deref(), merged_opt.as_deref()) {
            (None, Some(merged)) => tasks_need_sync(merged),
            (Some(remote), Some(merged)) => {
                let r_val = serde_json::from_str::<Value>(remote).ok();
                let m_val = serde_json::from_str::<Value>(merged).ok();
                r_val != m_val
            }
            _ => false,
        };

        if needs_upload {
            let Some(merged_str) = merged_opt.as_ref() else {
                break;
            };
            let bytes = merged_str.as_bytes().to_vec();
            match transport
                .save_book_sidecar(
                    target,
                    crate::cloud_paths::JOBS_ASSET,
                    bytes,
                    fetched_rev.as_deref(),
                )
                .await
            {
                Ok(new_rev) => {
                    final_rev = Some(new_rev);
                    final_merged = merged_opt;
                    break;
                }
                Err(error) if error == CONFLICT && attempt < MAX_CONFLICT_RETRIES => {
                    continue;
                }
                Err(error) => return Err(error),
            }
        } else {
            final_rev = fetched_rev.or_else(|| remote_rev.map(str::to_owned));
            final_merged = merged_opt;
            break;
        }
    }

    let mut local_changed = false;
    let synced_fp = if let Some(merged_str) = final_merged {
        let merged_for_tx = merged_str.clone();
        let db_arc = std::sync::Arc::clone(&db.0);
        let (changed_local, _) = tauri::async_runtime::spawn_blocking(
            move || -> std::result::Result<(bool, Option<String>), String> {
                let mut conn = db_arc.lock().map_err(|_| "cloudDatabase".to_owned())?;
                let tx = conn.transaction().map_err(database_error)?;
                let live_tasks: Option<String> = tx
                    .query_row(
                        "SELECT value FROM kv WHERE key = ?1",
                        [DESKTOP_COMPUTE_JOBS_KEY],
                        |row| row.get(0),
                    )
                    .optional()
                    .map_err(database_error)?;
                let effective = match live_tasks.as_deref() {
                    Some(live) => {
                        merge_desktop_compute_jobs_json_at(live, &merged_for_tx, Some(now()))
                            .unwrap_or_else(|| merged_for_tx.clone())
                    }
                    None => merged_for_tx.clone(),
                };
                let live_val = live_tasks
                    .as_deref()
                    .and_then(|s| serde_json::from_str::<Value>(s).ok());
                let eff_val = serde_json::from_str::<Value>(&effective).ok();
                let mut wrote = false;
                if live_val != eff_val && (live_tasks.is_some() || tasks_need_sync(&effective)) {
                    tx.execute(
                        "INSERT OR REPLACE INTO kv (key, value) VALUES (?1, ?2)",
                        params![DESKTOP_COMPUTE_JOBS_KEY, effective],
                    )
                    .map_err(database_error)?;
                    wrote = true;
                }
                tx.commit().map_err(database_error)?;
                Ok((wrote, Some(effective)))
            },
        )
        .await
        .map_err(|_| "cloudFailed".to_owned())??;
        local_changed = changed_local;
        // Record the canonical fingerprint of what is synced on the cloud; if a
        // local worker mutated `kv` concurrently after PUT, the next sync will
        // observe a fingerprint mismatch and upload that mutation.
        jobs_canonical_fingerprint(Some(merged_str.as_str()))
    } else {
        initial_local_fp
    };

    Ok((local_changed, (final_rev, synced_fp)))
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
        target_book_ids,
        jobs_only,
    } = options;
    if jobs_only {
        return sync_jobs_only(transport, db, account, namespace, guard).await;
    }
    let target_book_ids = target_book_ids.filter(|ids| !ids.is_empty());
    let is_targeted = target_book_ids.is_some();
    const SIDECAR_CONCURRENCY: usize = 6;
    let target = SyncTarget { account };
    let db_arc = std::sync::Arc::clone(&db.0);
    let baseline_key = sidecar_baseline_key(namespace, account);
    let mut any_changed = false;
    let mut globals_synced = false;
    let mut next_collections_cache: Option<(Option<String>, Option<String>)> = None;
    let mut next_conversations_cache: Option<(Option<String>, Option<String>)> = None;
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
                    hydrate_file_digest_cache_from_db(&conn);
                    let local = load_local_light(&conn)?;
                    let baseline = read_kv::<Baseline>(&conn, &key)?.unwrap_or_default();
                    Ok((local, baseline, snapshot_epoch, snapshot_book_epochs))
                },
            )
            .await
            .map_err(|_| "cloudFailed".to_owned())??
        };
        let resolved_originals_dir = archives_dir.and_then(originals_dir).or_else(|| {
            db_arc
                .lock()
                .ok()
                .and_then(|conn| crate::db::originals_dir_from_conn(&conn))
        });
        let (original_files_by_book, pdf_files_by_book, media_files_by_book, precomputed_file_hashes) = {
            let orig_dir = resolved_originals_dir.clone();
            let media_dir = archives_dir.and_then(media_archive_dir);
            let db_for_cache = std::sync::Arc::clone(&db_arc);
            let filter_targets = target_book_ids.clone();
            tauri::async_runtime::spawn_blocking(move || {
                let mut grouped: BTreeMap<String, Vec<(String, PathBuf)>> = BTreeMap::new();
                let mut pdf_map: BTreeMap<String, PathBuf> = BTreeMap::new();
                let mut hashes: HashMap<PathBuf, String> = HashMap::new();
                if let Some(dir) = orig_dir {
                    for (book_id, ext, path) in list_original_files(&dir) {
                        if let Some(ref targets) = filter_targets {
                            if !targets.contains(&book_id) {
                                continue;
                            }
                        }
                        if let Ok(h) = file_digest_cached(&path) {
                            hashes.insert(path.clone(), h);
                        }
                        grouped.entry(book_id).or_default().push((ext, path));
                    }
                    for book_id in crate::db::list_original_pdf_book_ids(&dir) {
                        if let Some(ref targets) = filter_targets {
                            if !targets.contains(&book_id) {
                                continue;
                            }
                        }
                        if let Some(path) = crate::db::original_pdf_path(&dir, &book_id) {
                            if path.is_file() {
                                if let Ok(h) = file_digest_cached(&path) {
                                    hashes.insert(path.clone(), h);
                                }
                                pdf_map.insert(book_id, path);
                            }
                        }
                    }
                }
                let media_map = if let Some(dir) = media_dir {
                    let mut map = list_media_files(&dir);
                    if let Some(ref targets) = filter_targets {
                        map.retain(|book_id, _| targets.contains(book_id));
                    }
                    for path in map.values() {
                        if let Ok(h) = file_digest_cached(path) {
                            hashes.insert(path.clone(), h);
                        }
                    }
                    map
                } else {
                    BTreeMap::new()
                };
                if let Ok(conn) = db_for_cache.lock() {
                    persist_file_digest_cache_if_dirty(&conn);
                }
                (grouped, pdf_map, media_map, hashes)
            })
            .await
            .map_err(|_| "cloudFailed".to_owned())?
        };

        let delta = if let Some(ref targets) = target_book_ids {
            let hashes: Vec<String> = targets
                .iter()
                .map(|id| crate::cloud_paths::book_hash(id))
                .collect();
            transport
                .list_targeted_book_inventory(&target, &hashes)
                .await?
        } else {
            transport
                .list_cloud_inventory_delta(&target, baseline.cloud_cursor.as_deref())
                .await?
        };
        let remote_jobs_rev = delta
            .global_revs
            .get(crate::cloud_paths::JOBS_ASSET)
            .cloned();
        let jobs_inventory_known = delta.reset || is_targeted;
        if !globals_synced && !is_targeted {
            globals_synced = true;
            let remote_collections_rev = delta
                .global_revs
                .get(crate::cloud_paths::COLLECTIONS_ASSET)
                .cloned();
            let remote_conversations_rev = delta
                .global_revs
                .get(crate::cloud_paths::AGENT_CONVERSATIONS_ASSET)
                .cloned();
            let (col_changed, col_cache) = sync_shared_collections_cached(
                transport,
                db,
                &target,
                delta.reset,
                remote_collections_rev.as_deref(),
                baseline.collections_rev.as_deref(),
                baseline.collections_fp.as_deref(),
            )
            .await?;
            let (conv_changed, conv_cache) = sync_shared_conversations_cached(
                transport,
                db,
                &target,
                delta.reset,
                remote_conversations_rev.as_deref(),
                baseline.conversations_rev.as_deref(),
                baseline.conversations_fp.as_deref(),
            )
            .await?;
            next_collections_cache = Some(col_cache);
            next_conversations_cache = Some(conv_cache);
            if col_changed || conv_changed {
                any_changed = true;
            }
        }
        let target_sidecar_names: Option<BTreeSet<String>> = target_book_ids.as_ref().map(|ids| {
            ids.iter()
                .map(|id| book_sidecar_asset_name(id))
                .collect()
        });
        let mut next_cloud_sidecars = if is_targeted || !delta.reset {
            baseline.cloud_sidecars.clone()
        } else {
            BTreeMap::new()
        };
        let mut next_cloud_inventory = if is_targeted || !delta.reset {
            baseline.cloud_inventory.clone()
        } else {
            BTreeSet::new()
        };
        if !is_targeted {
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
        }
        let next_cloud_cursor = if is_targeted {
            baseline.cloud_cursor.clone()
        } else {
            delta.cursor.clone()
        };
        let remote_files: Vec<(String, String)> = if let Some(ref wanted) = target_sidecar_names {
            delta
                .upserted_sidecars
                .iter()
                .filter(|(name, _)| wanted.contains(name))
                .map(|(k, v)| (k.clone(), v.clone()))
                .collect()
        } else {
            next_cloud_sidecars
                .iter()
                .map(|(k, v)| (k.clone(), v.clone()))
                .collect()
        };
        let inventory: Option<BTreeSet<String>> = if is_targeted {
            Some(delta.upserted_names.iter().cloned().collect())
        } else if next_cloud_cursor.is_some() || !next_cloud_inventory.is_empty() {
            Some(next_cloud_inventory.clone())
        } else {
            None
        };

        // Detect books that have local book/annotation/bookmark deletions relative
        // to baseline or durable local deletion tombstones.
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
        for book_id in local.deleted_books.keys() {
            if !local.entries.contains_key(&format!("b:{book_id}")) {
                locally_deleted_child_books.insert(book_id.clone());
            }
        }

        // Skip downloading remote sidecars whose cloud `rev` and local state are both unchanged.
        let mut skipped_unchanged_books: BTreeSet<String> = BTreeSet::new();
        let mut files_to_fetch: Vec<(String, String)> = Vec::new();
        {
            let skip_index = SyncBookIndex::build(&local, &baseline);
            for (name, revision) in remote_files {
                if let Some(book_id) = baseline.sidecar_books.get(&name) {
                    if can_skip_unchanged_book(
                        book_id,
                        &revision,
                        namespace,
                        account,
                        &baseline,
                        &local,
                        &skip_index,
                        publish_translations,
                        &locally_deleted_child_books,
                        legacy_unknown_deletions,
                        &original_files_by_book,
                        &pdf_files_by_book,
                        &media_files_by_book,
                        &precomputed_file_hashes,
                        auto_download_media,
                        inventory.as_ref(),
                    ) {
                        skipped_unchanged_books.insert(book_id.clone());
                        continue;
                    }
                }
                files_to_fetch.push((name, revision));
            }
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
            if let Some(ref targets) = target_book_ids {
                if !targets.contains(&sidecar.book_id) {
                    continue;
                }
            }
            remote.insert(sidecar.book_id.clone(), (revision, sidecar));
        }

        let mut ids = BTreeSet::new();
        ids.extend(local.entries.keys().filter_map(|key| key.strip_prefix("b:")).map(str::to_owned));
        ids.extend(baseline.fingerprints.keys().filter_map(|key| key.strip_prefix("b:")).map(str::to_owned));
        ids.extend(local.private.iter().cloned());
        ids.extend(remote.keys().cloned());
        if let Some(ref targets) = target_book_ids {
            ids.retain(|id| targets.contains(id));
        }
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
        let sync_index = SyncBookIndex::build(&local, &baseline);

        let mut merged_all = BookState::default();
        let mut merged_glossaries = BookScopedEntries::new();
        let mut sidecars_to_save: Vec<PendingSidecarSave> = Vec::new();
        let mut confirmed_revs: BTreeMap<String, (String, String)> = BTreeMap::new();
        let mut confirmed_pdf_hashes: BTreeMap<String, String> = BTreeMap::new();
        let mut confirmed_pdf_assets: BTreeMap<String, String> = BTreeMap::new();
        let mut obsolete_shards_by_book: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
        let mut unchanged_cleanup_sidecars: BTreeMap<String, (String, String, BookSidecar)> =
            BTreeMap::new();
        let mut legacy_sidecar_tasks: Vec<(String, String)> = Vec::new();
        let mut deleted_books_for_tasks: BTreeSet<String> = BTreeSet::new();
        let mut changed = false;

        for book_id in ids {
            let has_local = local.entries.contains_key(&format!("b:{book_id}"));
            let has_baseline = baseline.fingerprints.contains_key(&format!("b:{book_id}"));
            let remote_row = remote.get(&book_id);
            if !has_local && !has_baseline && remote_row.is_none() {
                continue;
            }
            if local.private.contains(&book_id) && !has_baseline && remote_row.is_none() {
                continue;
            }
            let mut hydrated = if let Some((_, sidecar)) = remote_row {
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
            let local_book = local_for_book_indexed(&local, &sync_index, &book_id);
            let skip_heavy_hydration = !has_local
                && !local.incomplete.contains(&book_id)
                && !local.archive_books.contains(&book_id)
                && (has_baseline
                    || local.private.contains(&book_id)
                    || local.deleted_books.get(&book_id).is_some_and(|&deleted_at| {
                        hydrated
                            .entries
                            .get(&format!("b:{book_id}"))
                            .is_some_and(|entry| entry.data.is_some() && deleted_at >= entry.revision)
                    }));
            let remote_shards = if skip_heavy_hydration {
                collect_remote_shard_refs_for_delete(&mut hydrated)
            } else {
                hydrate_remote_shards(transport, &target, &mut hydrated, &local_book).await?
            };
            let base_book = baseline_for_book_indexed(&baseline, &sync_index, &book_id, &hydrated);
            let (local_book, merged) = tauri::async_runtime::spawn_blocking(move || {
                let merged = merge(&hydrated, &local_book, &base_book, publish_translations)?;
                Ok::<(Local, BookState), String>((local_book, merged))
            })
            .await
            .map_err(|_| "cloudFailed".to_owned())??;
            let mut wire = merged.clone();
            let mut book_obsolete_shards = BTreeSet::new();
            upload_original_pdfs(
                transport,
                &target,
                namespace,
                db,
                resolved_originals_dir.as_deref(),
                &mut wire,
                &local_book,
                &remote_shards.pdf_hashes,
                &remote_shards.pdf_assets,
                inventory.as_ref(),
                &mut uploaded_this_run,
                &mut book_obsolete_shards,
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
                    &remote_shards.book_hashes,
                    &remote_shards.book_assets,
                    inventory.as_ref(),
                    &mut uploaded_this_run,
                    &mut book_obsolete_shards,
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
            let (wire, externalize_obsolete) = externalize_book_shards(
                transport,
                &target,
                namespace,
                &mut wire,
                &remote_shards,
                inventory.as_ref(),
                &mut uploaded_this_run,
            )
            .await?;
            book_obsolete_shards.extend(externalize_obsolete);
            // Keep reading & migrating legacy `sidecar.tasks` from older clients,
            // while never duplicating `tasks` onto newly uploaded book sidecars.
            if let Some(legacy_tasks) = remote_row
                .and_then(|(_, sidecar)| sidecar.tasks.as_deref())
                .filter(|raw| tasks_need_sync(raw))
            {
                legacy_sidecar_tasks.push((book_id.clone(), legacy_tasks.to_owned()));
            }
            if let Some(Payload::Book {
                pdf_asset,
                pdf_hash: Some(hash),
                ..
            }) = wire
                .entries
                .get(&format!("b:{book_id}"))
                .and_then(|e| e.data.as_ref())
            {
                confirmed_pdf_hashes.insert(book_id.clone(), hash.clone());
                if let Some(asset) = pdf_asset.as_ref().filter(|s| !s.is_empty()) {
                    confirmed_pdf_assets.insert(book_id.clone(), asset.clone());
                }
            }
            // Apply hydrated translations, study annotations, glossaries, and text locally.
            // The cloud wire record may only carry a shard pointer or original file reference.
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
            for (key, entry) in &merged.study {
                merged_all.study.insert(key.clone(), entry.clone());
            }
            for (key, entry) in &wire.study_shards {
                merged_all.study_shards.insert(key.clone(), entry.clone());
            }
            if let Some(glossary_entry) = &merged.glossary {
                merged_glossaries.insert(glossary_kv_key(&glossary_entry.book), glossary_entry.clone());
            }
            let is_deleted = merged
                .entries
                .get(&format!("b:{book_id}"))
                .is_some_and(|entry| entry.data.is_none());
            if is_deleted {
                deleted_books_for_tasks.insert(book_id.clone());
                if let Some(Payload::Book { meta, .. }) = remote_row
                    .and_then(|(_, sidecar)| sidecar.entries.get(&format!("b:{book_id}")))
                    .and_then(|entry| entry.data.as_ref())
                {
                    if let Ok(value) = serde_json::from_str::<Value>(meta) {
                        if let Some(asset) = value.get("originalAsset").and_then(Value::as_str) {
                            if let Some((_, ext)) = asset.rsplit_once('.') {
                                if is_valid_original_asset_for_book_ext(&book_id, ext, asset, None)
                                {
                                    book_obsolete_shards.insert(asset.to_owned());
                                }
                            }
                        }
                        if let Some(asset) = value.get("mediaAsset").and_then(Value::as_str) {
                            if asset == media_asset_name(&book_id) {
                                book_obsolete_shards.insert(asset.to_owned());
                            }
                        }
                    }
                }
            }
            let sidecar = BookSidecar::from_state_preserving(
                &book_id,
                &wire,
                remote_row.map(|(_, old)| old),
                is_deleted,
            );
            let sidecar_changed = remote_row.is_none()
                || remote_row.is_some_and(|(_, old)| {
                    old.entries != sidecar.entries
                        || old.translations != sidecar.translations
                        || old.translation_shards != sidecar.translation_shards
                        || old.study != sidecar.study
                        || old.study_shards != sidecar.study_shards
                        || old.glossary != sidecar.glossary
                        || old.plugins != sidecar.plugins
                        || old.extra != sidecar.extra
                });
            let asset_name = book_sidecar_asset_name(&book_id);
            if sidecar_changed {
                changed = true;
                if !book_obsolete_shards.is_empty() {
                    obsolete_shards_by_book.insert(book_id.clone(), book_obsolete_shards);
                }
                sidecars_to_save.push((
                    book_id.clone(),
                    asset_name,
                    remote_row.map(|(revision, _)| revision.clone()),
                    encode_book_sidecar_json(&sidecar)?,
                    sidecar,
                ));
            } else if let Some((rev, _)) = remote_row {
                confirmed_revs.insert(book_id.clone(), (asset_name.clone(), rev.clone()));
                // If an earlier sync crashed after committing a tombstoned/migrated
                // sidecar, only retry cleanup for shards confirmed present in the
                // cloud inventory (after re-verifying the live remote sidecar).
                book_obsolete_shards
                    .retain(|asset| inventory_has_asset(inventory.as_ref(), asset) == Some(true));
                if !book_obsolete_shards.is_empty() {
                    obsolete_shards_by_book.insert(book_id.clone(), book_obsolete_shards);
                    unchanged_cleanup_sidecars.insert(
                        book_id.clone(),
                        (asset_name, rev.clone(), sidecar),
                    );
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
        for (book_id, asset, revision, bytes, sidecar) in sidecars_to_save {
            if dirty_books.contains(&book_id) {
                deferred_dirty = true;
                continue;
            }
            clean_saves.push((book_id, asset, revision, bytes, sidecar));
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
                .map(|(book_id, asset, revision, bytes, sidecar)| {
                    let target_ref = &target;
                    Box::pin(async move {
                        let res = transport
                            .save_book_sidecar(target_ref, &asset, bytes, revision.as_deref())
                            .await;
                        (book_id, asset, sidecar, res)
                    }) as BoxedFuture<'_, SidecarSaveResult>
                })
                .collect();
            let saved = run_bounded(SIDECAR_CONCURRENCY, save_futs).await;
            let mut saw_conflict = false;
            let mut committed_cleanups: Vec<(String, String, String, BookSidecar)> = Vec::new();
            for (book_id, asset, sidecar, result) in saved {
                match result {
                    Ok(new_rev) => {
                        confirmed_revs.insert(book_id.clone(), (asset.clone(), new_rev.clone()));
                        if obsolete_shards_by_book.contains_key(&book_id) {
                            committed_cleanups.push((book_id, asset, new_rev, sidecar));
                        }
                    }
                    Err(error) if error == CONFLICT => {
                        saw_conflict = true;
                    }
                    Err(error) => return Err(error),
                }
            }
            // Only delete obsolete shards for books whose conditional sidecar
            // upload succeeded, re-checking both live rev/ETag and references
            // against the live remote sidecar before deleting.
            for (book_id, sidecar_asset, committed_rev, committed_sidecar) in committed_cleanups {
                if let Some(obsolete) = obsolete_shards_by_book.remove(&book_id) {
                    cleanup_obsolete_shards_verified(
                        transport,
                        &target,
                        namespace,
                        &sidecar_asset,
                        &committed_sidecar,
                        Some(committed_rev.as_str()),
                        &obsolete,
                        &mut uploaded_this_run,
                        &mut next_cloud_inventory,
                    )
                    .await;
                }
            }
            if saw_conflict {
                continue 'attempts;
            }
        }
        guard()?;
        let (now_global, now_books_post) = library_epochs_of(db).await?;
        if now_global != snapshot_epoch {
            continue 'attempts;
        }
        for (book_id, epoch) in &now_books_post {
            if book_id != "__tasks__" && snapshot_book_epochs.get(book_id) != Some(epoch) {
                dirty_books.insert(book_id.clone());
            }
        }
        for (book_id, (sidecar_asset, existing_rev, existing_sidecar)) in unchanged_cleanup_sidecars
        {
            if dirty_books.contains(&book_id) {
                continue;
            }
            if let Some(obsolete) = obsolete_shards_by_book.remove(&book_id) {
                cleanup_obsolete_shards_verified(
                    transport,
                    &target,
                    namespace,
                    &sidecar_asset,
                    &existing_sidecar,
                    Some(existing_rev.as_str()),
                    &obsolete,
                    &mut uploaded_this_run,
                    &mut next_cloud_inventory,
                )
                .await;
            }
        }
        // Sync global `global/plip-jobs-v1.json` (also migrating any legacy
        // `sidecar.tasks` from non-dirty books and clearing tasks of deleted books).
        let active_legacy_tasks: Vec<String> = legacy_sidecar_tasks
            .iter()
            .filter(|(book_id, _)| !dirty_books.contains(book_id))
            .map(|(_, tasks)| tasks.clone())
            .collect();
        let active_deleted_for_tasks: BTreeSet<String> = deleted_books_for_tasks
            .iter()
            .filter(|book_id| !dirty_books.contains(*book_id))
            .cloned()
            .collect();
        let (jobs_changed, next_jobs_cache) = sync_shared_jobs_cached(
            transport,
            db,
            &target,
            jobs_inventory_known,
            remote_jobs_rev.as_deref(),
            baseline.jobs_rev.as_deref(),
            baseline.jobs_fingerprint.as_deref(),
            &active_legacy_tasks,
            &active_deleted_for_tasks,
        )
        .await?;
        if jobs_changed {
            any_changed = true;
        }
        for (asset, rev) in confirmed_revs.values() {
            next_cloud_sidecars.insert(asset.clone(), rev.clone());
            next_cloud_inventory.insert(asset.clone());
        }
        for asset in uploaded_this_run.keys() {
            next_cloud_inventory.insert(asset.clone());
        }
        let merged_for_apply = merged_all.clone();
        let next_collections_for_apply = next_collections_cache.clone();
        let next_conversations_for_apply = next_conversations_cache.clone();
        let target_book_ids_for_apply = target_book_ids.clone();
        let local_private = local.private.clone();
        let local_pdf_books = local.pdf_books.clone();
        let applied = {
            let db_arc = std::sync::Arc::clone(&db_arc);
            let baseline_key = baseline_key.clone();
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
                        if book_id != "__tasks__" && snapshot_book_epochs.get(book_id) != Some(epoch) {
                            skipped_dirty.insert(book_id.clone());
                        }
                    }
                    let mut next = baseline.clone();
                    let applied_changed = apply_book_state(
                        &tx,
                        &merged_for_apply,
                        &merged_glossaries,
                        &local,
                        &mut next,
                        &skipped_dirty,
                        publish_translations,
                    )?;
                    let post_chapters_revs = crate::db::chapters_revs(&tx).map_err(database_error)?;
                    for (book_id, (asset, rev)) in &confirmed_revs {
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
                            next.pdf_hashes.remove(book_id);
                            next.pdf_assets.remove(book_id);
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
                            if let Some(pdf_hash) = confirmed_pdf_hashes.get(book_id) {
                                next.pdf_hashes.insert(book_id.clone(), pdf_hash.clone());
                            }
                            if let Some(pdf_asset) = confirmed_pdf_assets.get(book_id) {
                                next.pdf_assets.insert(book_id.clone(), pdf_asset.clone());
                            }
                        }
                    }
                    if let Some(ref targets) = target_book_ids_for_apply {
                        // Targeted sync must preserve full-library baseline cursor,
                        // inventory, private books outside targets, and other globals.
                        for book_id in targets {
                            if skipped_dirty.contains(book_id) {
                                continue;
                            }
                            if local.private.contains(book_id) {
                                next.private_books.insert(book_id.clone());
                            } else {
                                next.private_books.remove(book_id);
                            }
                        }
                        for (book_id, (asset, rev)) in &confirmed_revs {
                            if skipped_dirty.contains(book_id) {
                                continue;
                            }
                            next.cloud_sidecars.insert(asset.clone(), rev.clone());
                            next.cloud_inventory.insert(asset.clone());
                        }
                        for asset in &next_cloud_inventory {
                            if !baseline.cloud_inventory.contains(asset) {
                                next.cloud_inventory.insert(asset.clone());
                            }
                        }
                    } else {
                        next.private_books = local.private;
                        next.cloud_cursor = next_cloud_cursor;
                        next.cloud_sidecars = next_cloud_sidecars;
                        next.cloud_inventory = next_cloud_inventory;
                        if let Some((rev, fp)) = next_collections_for_apply {
                            next.collections_rev = rev;
                            next.collections_fp = fp;
                        }
                        if let Some((rev, fp)) = next_conversations_for_apply {
                            next.conversations_rev = rev;
                            next.conversations_fp = fp;
                        }
                    }
                    next.jobs_rev = next_jobs_cache.0;
                    next.jobs_fingerprint = next_jobs_cache.1;
                    next.last_sync = Some(now());
                    write_kv(&tx, &baseline_key, &next)?;
                    tx.commit().map_err(database_error)?;
                    let had_dirty = match &target_book_ids_for_apply {
                        Some(targets) => skipped_dirty.iter().any(|id| targets.contains(id)),
                        None => !skipped_dirty.is_empty(),
                    };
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
        if archives_dir.is_some() {
            for (book_id, files) in &original_files_by_book {
                if !skipped_dirty.contains(book_id)
                    && target_book_ids.as_ref().is_none_or(|set| set.contains(book_id))
                    && !local_private.contains(book_id)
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
                    && target_book_ids.as_ref().is_none_or(|set| set.contains(book_id))
                    && !local_private.contains(book_id)
                    && merged_all
                        .entries
                        .get(&format!("b:{book_id}"))
                        .is_some_and(|entry| entry.data.is_none())
                {
                    let _ = std::fs::remove_file(path);
                }
            }
            if let Some(orig_dir) = resolved_originals_dir.as_deref() {
                for book_id in &local_pdf_books {
                    if !skipped_dirty.contains(book_id)
                        && target_book_ids.as_ref().is_none_or(|set| set.contains(book_id))
                        && !local_private.contains(book_id)
                        && merged_all
                            .entries
                            .get(&format!("b:{book_id}"))
                            .is_some_and(|entry| entry.data.is_none())
                    {
                        if let Some(pdf_path) = crate::db::original_pdf_path(orig_dir, book_id) {
                            let _ = std::fs::remove_file(pdf_path);
                        }
                    }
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
        place_original_pdfs(
            transport,
            &target,
            db,
            resolved_originals_dir.as_deref(),
            &merged_all,
            &pdf_refs,
        )
        .await?;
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

