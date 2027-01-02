use super::*;


pub(super) fn originals_dir(archives_dir: &Path) -> Option<PathBuf> {
    let parent = archives_dir.parent()?;
    if parent.as_os_str().is_empty() {
        return None;
    }
    Some(parent.join("Originals"))
}

pub(super) fn media_archive_dir(archives_dir: &Path) -> Option<PathBuf> {
    let parent = archives_dir.parent()?;
    if parent.as_os_str().is_empty() {
        return None;
    }
    Some(parent.join("MediaArchive"))
}

pub(crate) fn media_asset_name(book_id: &str) -> String {
    format!("plip-media-v1-{}.bin", crate::cloud_paths::book_hash(book_id))
}

pub(super) fn meta_has_media(meta: &str) -> bool {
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

pub(super) fn pin_media_file(meta: &str, asset: &str, hash: &str) -> Option<String> {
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
pub(super) fn union_collection_ids(meta: &str, other: &str) -> Option<String> {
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

pub(super) fn list_media_files(dir: &Path) -> BTreeMap<String, PathBuf> {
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

pub(super) fn allowed_original_ext(ext: &str) -> bool {
    matches!(
        ext,
        "epub" | "mobi" | "fb2" | "azw" | "azw3" | "azw4" | "djvu" | "docx" | "doc" | "txt"
            | "md" | "html" | "rtf" | "odt" | "kfx"
    )
}

/// The legacy unversioned cloud name of one original book file.
pub(super) fn original_asset_name(book_id: &str, ext: &str) -> String {
    format!(
        "plip-file-v2-{}.{}",
        crate::cloud_paths::book_hash(book_id),
        ext.to_ascii_lowercase()
    )
}

/// The content-addressed cloud name of one version of an original book file.
pub(super) fn versioned_original_asset_name(book_id: &str, ext: &str, content_hash: &str) -> String {
    format!(
        "plip-file-v2-{}-{}.{}",
        crate::cloud_paths::book_hash(book_id),
        shard_content_tag(content_hash),
        ext.to_ascii_lowercase()
    )
}

pub(super) fn meta_has_original(meta: &str) -> bool {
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

pub(super) fn meta_is_pdf(meta: &str) -> bool {
    let Ok(value) = serde_json::from_str::<serde_json::Value>(meta) else {
        return false;
    };
    value.get("format").and_then(|item| item.as_str()) == Some("pdf")
}

/// The file is the book. Empty chapters mean this device has not parsed it.
pub(super) fn file_is_the_book(meta: &str, pdf_asset: &Option<String>) -> bool {
    meta_has_original(meta)
        || pdf_asset.as_deref().is_some_and(|asset| !asset.is_empty())
        || meta_is_pdf(meta)
}

/// Keep chapter text when the other side only sent progress for a file-backed book.
pub(super) fn fill_empty_chapters(entry: &mut Entry, source: &Entry) {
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

pub(super) fn list_original_files(dir: &Path) -> Vec<(String, String, PathBuf)> {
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

pub(super) type FileDigestEntry = (u64, u128, String);
pub(super) type FileDigestCache = Mutex<HashMap<PathBuf, FileDigestEntry>>;

static FILE_DIGEST_CACHE_HYDRATED: AtomicBool = AtomicBool::new(false);
static FILE_DIGEST_CACHE_DIRTY: AtomicBool = AtomicBool::new(false);

pub(super) fn file_digest_cache() -> &'static FileDigestCache {
    static CACHE: OnceLock<FileDigestCache> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

pub(super) fn hydrate_file_digest_cache_from_db(conn: &Connection) {
    if FILE_DIGEST_CACHE_HYDRATED.swap(true, Ordering::AcqRel) {
        return;
    }
    let Ok(Some(saved)) = read_kv::<HashMap<String, FileDigestEntry>>(conn, FILE_DIGEST_CACHE_KEY) else {
        return;
    };
    if let Ok(mut guard) = file_digest_cache().lock() {
        for (path, entry) in saved {
            if guard.len() >= 2048 {
                break;
            }
            guard.entry(PathBuf::from(path)).or_insert(entry);
        }
    }
}

pub(super) fn persist_file_digest_cache_if_dirty(conn: &Connection) {
    if !FILE_DIGEST_CACHE_DIRTY.swap(false, Ordering::AcqRel) {
        return;
    }
    let snapshot: HashMap<String, FileDigestEntry> = match file_digest_cache().lock() {
        Ok(guard) => guard
            .iter()
            .filter_map(|(path, entry)| path.to_str().map(|s| (s.to_owned(), entry.clone())))
            .collect(),
        Err(_) => return,
    };
    if write_kv(conn, FILE_DIGEST_CACHE_KEY, &snapshot).is_err() {
        FILE_DIGEST_CACHE_DIRTY.store(true, Ordering::Release);
    }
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
pub(super) fn file_digest_cached(path: &Path) -> std::result::Result<String, String> {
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
            FILE_DIGEST_CACHE_DIRTY.store(true, Ordering::Release);
        }
    }
    Ok(hash)
}

/// Record which cloud file holds this book's original, without copying the bytes
/// into the record. `None` means the record already points at this file.
pub(super) fn pin_original_file(meta: &str, asset: &str, hash: &str) -> Option<String> {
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
pub(super) async fn upload_original_files<T: Transport>(
    transport: &T,
    target: &SyncTarget<'_>,
    namespace: &str,
    wire: &mut BookState,
    local: &Local,
    book_id: &str,
    files: &[(String, PathBuf)],
    remote_book_hashes: &BTreeMap<String, String>,
    remote_book_assets: &BTreeMap<String, String>,
    inventory: Option<&BTreeSet<String>>,
    uploaded_this_run: &mut HashMap<String, String>,
    obsolete_shards: &mut BTreeSet<String>,
) -> std::result::Result<(), String> {
    if local.private.contains(book_id) {
        return Ok(());
    }
    let key = format!("b:{book_id}");
    if wire.entries.get(&key).is_none_or(|entry| entry.data.is_none()) {
        return Ok(());
    }
    let (existing_pinned_asset, existing_pinned_hash) = wire
        .entries
        .get(&key)
        .and_then(|entry| match &entry.data {
            Some(Payload::Book { meta, .. }) => serde_json::from_str::<Value>(meta).ok(),
            _ => None,
        })
        .map(|value| {
            (
                value
                    .get("originalAsset")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                value
                    .get("originalHash")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
            )
        })
        .unwrap_or((None, None));
    let Some((ext, path)) =
        select_canonical_original_file(book_id, files, existing_pinned_asset.as_deref())
    else {
        return Ok(());
    };
    let hash = {
        let path = path.clone();
        tauri::async_runtime::spawn_blocking(move || file_digest_cached(&path))
            .await
            .map_err(|_| "cloudFailed")?
    };
    let Ok(hash) = hash else {
        return Ok(());
    };
    let versioned_asset = versioned_original_asset_name(book_id, ext, &hash);
    let reusable_existing_asset = if existing_pinned_hash.as_deref() == Some(hash.as_str()) {
        match existing_pinned_asset.as_deref() {
            Some(existing)
                if is_valid_original_asset_for_book_ext(book_id, ext, existing, Some(&hash)) =>
            {
                let stored = match inventory_has_asset(inventory, existing) {
                    Some(found) => Some(found),
                    None => transport.shard_stored(target, existing).await.ok().flatten(),
                };
                (stored != Some(false)).then(|| existing.to_owned())
            }
            _ => None,
        }
    } else {
        None
    };
    let asset = reusable_existing_asset
        .clone()
        .unwrap_or_else(|| versioned_asset.clone());
    let already = reusable_existing_asset.is_some()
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
    if let Some(prev) = existing_pinned_asset.as_deref() {
        if prev != asset
            && prev
                .rsplit_once('.')
                .is_some_and(|(_, prev_ext)| {
                    is_valid_original_asset_for_book_ext(book_id, prev_ext, prev, None)
                })
        {
            obsolete_shards.insert(prev.to_owned());
        }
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
            entry.revision = entry.revision.saturating_add(1).max(stamp);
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
    if let Some(prev) = remote_book_assets.get(book_id) {
        obsolete_shards.insert(prev.clone());
    }
    let legacy_shard = book_shard_asset_name(book_id);
    let in_inventory = inventory_has_asset(inventory, &legacy_shard);
    if (remote_book_hashes.contains_key(book_id) && !remote_book_assets.contains_key(book_id))
        || in_inventory == Some(true)
        || (pinned && in_inventory != Some(false))
    {
        obsolete_shards.insert(legacy_shard);
    }
    Ok(())
}

pub(super) async fn download_verified_shard_file<T: Transport + Sync>(
    transport: &T,
    target: &SyncTarget<'_>,
    asset: String,
    hash: String,
    dest: PathBuf,
    temp: PathBuf,
) {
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
        let expected = hash;
        tauri::async_runtime::spawn_blocking(move || {
            file_digest(&temp_clone).ok().as_deref() == Some(expected.as_str())
        })
        .await
        .unwrap_or(false)
    };
    if !verified || std::fs::rename(&temp, &dest).is_err() {
        let _ = std::fs::remove_file(&temp);
    }
}

/// Download original book files onto this device with bounded concurrency.
///
/// A missing file waits for the next sync. The book record is already saved.
pub(super) async fn place_original_files<T: Transport + Sync>(
    transport: &T,
    target: &SyncTarget<'_>,
    state: &BookState,
    dir: &Path,
) -> std::result::Result<(), String> {
    const ORIGINAL_DOWNLOAD_CONCURRENCY: usize = 4;
    let _ = std::fs::create_dir_all(dir);
    let mut downloads: Vec<(String, String, PathBuf, PathBuf)> = Vec::new();
    for entry in state.entries.values() {
        let Some(Payload::Book { meta, .. }) = &entry.data else {
            continue;
        };
        let Ok(value) = serde_json::from_str::<Value>(meta) else {
            continue;
        };
        let Some(asset) = value.get("originalAsset").and_then(Value::as_str) else {
            continue;
        };
        let Some(hash) = value.get("originalHash").and_then(Value::as_str) else {
            continue;
        };
        if !asset.starts_with("plip-file-v2-") || asset.contains("..") || asset.contains('/') {
            continue;
        }
        let Some(ext) = asset.rsplit_once('.').map(|(_, ext)| ext) else {
            continue;
        };
        if !allowed_original_ext(ext)
            || !crate::book_id::valid_book_id(&entry.book)
            || !is_valid_original_asset_for_book_ext(&entry.book, ext, asset, Some(hash))
        {
            continue;
        }
        let dest = dir.join(format!("{}.{ext}", entry.book));
        let temp = dir.join(format!("{}.{ext}.partial", entry.book));
        downloads.push((asset.to_owned(), hash.to_owned(), dest, temp));
    }
    let futs: Vec<BoxedFuture<'_, ()>> = downloads
        .into_iter()
        .map(|(asset, hash, dest, temp)| {
            Box::pin(download_verified_shard_file(
                transport, target, asset, hash, dest, temp,
            )) as BoxedFuture<'_, ()>
        })
        .collect();
    run_bounded(ORIGINAL_DOWNLOAD_CONCURRENCY, futs).await;
    Ok(())
}

/// Upload one downloaded video/audio file from `MediaArchive/{book_id}.bin`
/// without clearing the book's subtitle chapters.
#[allow(clippy::too_many_arguments)]
pub(super) async fn upload_media_archive<T: Transport>(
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
pub(super) async fn place_media_archives<T: Transport + Sync>(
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
    let futs: Vec<BoxedFuture<'_, ()>> = downloads
        .into_iter()
        .map(|(asset, hash, dest, temp)| {
            Box::pin(download_verified_shard_file(
                transport, target, asset, hash, dest, temp,
            )) as BoxedFuture<'_, ()>
        })
        .collect();
    run_bounded(MEDIA_DOWNLOAD_CONCURRENCY, futs).await;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn upload_original_pdfs<T: Transport>(
    transport: &T,
    target: &SyncTarget<'_>,
    namespace: &str,
    db: &crate::db::DbState,
    originals_dir: Option<&Path>,
    wire_merged: &mut BookState,
    local: &Local,
    remote_pdf_hashes: &BTreeMap<String, String>,
    remote_pdf_assets: &BTreeMap<String, String>,
    inventory: Option<&BTreeSet<String>>,
    uploaded_this_run: &mut HashMap<String, String>,
    obsolete_shards: &mut BTreeSet<String>,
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
        let disk_path = originals_dir
            .and_then(|dir| crate::db::original_pdf_path(dir, book_id))
            .filter(|path| path.is_file());

        // Compute SHA-256 directly from disk file (with size+mtime cache and zero DB lock)
        // when stored in Originals/<book_id>.pdf; fall back to legacy SQLite only if needed.
        let hash = if let Some(ref path) = disk_path {
            let hash_path = path.clone();
            tauri::async_runtime::spawn_blocking(move || file_digest_cached(&hash_path))
                .await
                .map_err(|_| "cloudFailed".to_owned())?
                .ok()
        } else {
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
        let versioned_asset = versioned_pdf_shard_asset_name(book_id, &hash);
        let prev_asset = remote_pdf_assets.get(book_id).cloned().or_else(|| {
            wire_merged
                .entries
                .get(&format!("b:{book_id}"))
                .and_then(|entry| match &entry.data {
                    Some(Payload::Book { pdf_asset, .. }) => pdf_asset.clone(),
                    _ => None,
                })
        });
        let remote_hash_matches =
            remote_pdf_hashes.get(book_id).map(String::as_str) == Some(hash.as_str());
        let reusable_prev_asset = if remote_hash_matches {
            match prev_asset.as_deref() {
                Some(existing) if is_valid_pdf_asset_for_book(book_id, existing, Some(&hash)) => {
                    let stored = match inventory_has_asset(inventory, existing) {
                        Some(found) => Some(found),
                        None => transport.shard_stored(target, existing).await.ok().flatten(),
                    };
                    (stored != Some(false)).then(|| existing.to_owned())
                }
                _ => None,
            }
        } else {
            None
        };
        let asset = reusable_prev_asset
            .clone()
            .unwrap_or_else(|| versioned_asset.clone());
        let already = reusable_prev_asset.is_some()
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
                continue;
            }
            let uploaded_ok = if let Some(orig_dir) = originals_dir.filter(|_| disk_path.is_some()) {
                let size = crate::db::original_pdf_file_size(orig_dir, book_id).unwrap_or(0);
                if size == 0 {
                    continue;
                }
                let dir_buf = orig_dir.to_path_buf();
                let read_id = book_id.clone();
                let reader = move |offset: usize, length: usize| -> std::result::Result<Vec<u8>, String> {
                    crate::db::read_original_pdf_file_chunk(&dir_buf, &read_id, offset as u64, length)?
                        .ok_or_else(|| "cloudFailed".to_owned())
                };
                transport
                    .save_shard_reader(target, &asset, size, &reader)
                    .await
                    .is_ok()
            } else {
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
                let Some(size) = size.filter(|&s| s > 0) else {
                    continue;
                };
                let db_arc = std::sync::Arc::clone(&db.0);
                let read_id = book_id.clone();
                let reader = move |offset: usize, length: usize| -> std::result::Result<Vec<u8>, String> {
                    let conn = db_arc.lock().map_err(|_| "cloudDatabase".to_owned())?;
                    crate::db::read_original_pdf_chunk(&conn, &read_id, offset, length)?
                        .ok_or_else(|| "cloudDatabase".to_owned())
                };
                transport
                    .save_shard_reader(target, &asset, size, &reader)
                    .await
                    .is_ok()
            };
            if !uploaded_ok {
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
        if let Some(prev) = prev_asset.as_deref() {
            if prev != asset && is_valid_pdf_asset_for_book(book_id, prev, None) {
                obsolete_shards.insert(prev.to_owned());
            }
        }
        if let Some(entry) = wire_merged.entries.get_mut(&format!("b:{book_id}")) {
            if let Some(Payload::Book {
                pdf_asset, pdf_hash, ..
            }) = entry.data.as_mut()
            {
                let changed = pdf_asset.as_deref() != Some(asset.as_str())
                    || pdf_hash.as_deref() != Some(hash.as_str());
                *pdf_asset = Some(asset);
                *pdf_hash = Some(hash);
                if changed {
                    entry.revision = entry.revision.saturating_add(1).max(now());
                }
            }
        }
    }
    Ok(())
}

/// Write the original PDFs referenced by the merged book records onto the device
/// as standalone files under `Originals/<book_id>.pdf` (never bloating SQLite).
pub(super) async fn place_original_pdfs<T: Transport>(
    transport: &T,
    target: &SyncTarget<'_>,
    db: &crate::db::DbState,
    originals_dir: Option<&Path>,
    merged: &BookState,
    pdf_refs: &BTreeMap<String, (String, String)>,
) -> std::result::Result<(), String> {
    let Some(dir) = originals_dir else {
        return Ok(());
    };
    for (book_id, (asset, hash)) in pdf_refs {
        if !crate::book_id::valid_book_id(book_id)
            || !is_valid_pdf_asset_for_book(book_id, asset, Some(hash))
        {
            continue;
        }
        // The device already holds these bytes on disk: nothing has to travel.
        let disk_path = crate::db::original_pdf_path(dir, book_id);
        let already_local = if let Some(path) = disk_path.filter(|p| p.is_file()) {
            tauri::async_runtime::spawn_blocking(move || file_digest_cached(&path).ok())
                .await
                .map_err(|_| "cloudFailed".to_owned())?
                .as_deref()
                == Some(hash.as_str())
        } else {
            false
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
        // The book has to exist on this device as a PDF before the file joins it.
        let exists = merged
            .entries
            .get(&format!("b:{book_id}"))
            .is_some_and(|entry| entry.data.is_some());
        if !exists {
            continue;
        }
        let is_pdf = {
            let db_arc = std::sync::Arc::clone(&db.0);
            let check_id = book_id.clone();
            tauri::async_runtime::spawn_blocking(move || {
                let conn = db_arc.lock().map_err(|_| "cloudDatabase".to_owned())?;
                crate::db::is_known_pdf_book(&conn, &check_id)
                    .map_err(|_| "cloudDatabase".to_owned())
            })
            .await
            .map_err(|_| "cloudFailed".to_owned())??
        };
        if !is_pdf {
            continue;
        }
        let write_dir = dir.to_path_buf();
        let write_id = book_id.clone();
        tauri::async_runtime::spawn_blocking(move || {
            crate::db::write_original_pdf_file(&write_dir, &write_id, &bytes)
        })
        .await
        .map_err(|_| "cloudFailed".to_owned())??;
    }
    Ok(())
}
