use super::*;


pub(super) fn shard_content_tag(content_hash: &str) -> String {
    if content_hash.len() >= 16
        && content_hash
            .bytes()
            .take(16)
            .all(|b| b.is_ascii_hexdigit())
    {
        content_hash[..16].to_ascii_lowercase()
    } else {
        digest(content_hash.as_bytes())[..16].to_owned()
    }
}

pub(super) fn book_shard_asset_name(book_id: &str) -> String {
    format!("plip-book-v1-{}.json.gz", crate::cloud_paths::book_hash(book_id))
}

pub(super) fn versioned_book_shard_asset_name(book_id: &str, content_hash: &str) -> String {
    format!(
        "plip-book-v1-{}-{}.json.gz",
        crate::cloud_paths::book_hash(book_id),
        shard_content_tag(content_hash)
    )
}

pub(super) fn book_sidecar_asset_name(book_id: &str) -> String {
    format!("plip-book-v2-{}.json", crate::cloud_paths::book_hash(book_id))
}

pub(super) fn translation_shard_asset_name(book_id: &str) -> String {
    format!("plip-trans-v1-{}.json.gz", crate::cloud_paths::book_hash(book_id))
}

pub(super) fn versioned_translation_shard_asset_name(book_id: &str, translations_hash: &str) -> String {
    format!(
        "plip-trans-v1-{}-{}.json.gz",
        crate::cloud_paths::book_hash(book_id),
        shard_content_tag(translations_hash)
    )
}

pub(super) fn versioned_study_shard_asset_name(book_id: &str, study_hash: &str) -> String {
    format!(
        "plip-study-v1-{}-{}.json.gz",
        crate::cloud_paths::book_hash(book_id),
        shard_content_tag(study_hash)
    )
}

pub(super) fn is_hex_book_hash_32(s: &str) -> bool {
    s.len() == 32 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

pub(super) fn is_hex_tag_16(s: &str) -> bool {
    s.len() == 16 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// The legacy unversioned cloud name that holds one book's original PDF.
pub(super) fn pdf_shard_asset_name(book_id: &str) -> String {
    format!("plip-pdf-v1-{}.pdf", crate::cloud_paths::book_hash(book_id))
}

/// The content-addressed cloud name that holds one version of a book's original PDF.
pub(super) fn versioned_pdf_shard_asset_name(book_id: &str, content_hash: &str) -> String {
    format!(
        "plip-pdf-v1-{}-{}.pdf",
        crate::cloud_paths::book_hash(book_id),
        shard_content_tag(content_hash)
    )
}

/// Whether `asset` is a valid legacy or versioned original PDF asset name for `book_id`.
/// When `expected_hash` is provided, any versioned tag must match it.
pub(super) fn is_valid_pdf_asset_for_book(book_id: &str, asset: &str, expected_hash: Option<&str>) -> bool {
    if asset.contains("..") || asset.contains('/') {
        return false;
    }
    if asset == pdf_shard_asset_name(book_id) {
        return true;
    }
    if let Some(hash) = expected_hash {
        return asset == versioned_pdf_shard_asset_name(book_id, hash);
    }
    let prefix = format!("plip-pdf-v1-{}-", crate::cloud_paths::book_hash(book_id));
    asset
        .strip_prefix(&prefix)
        .and_then(|rest| rest.strip_suffix(".pdf"))
        .is_some_and(is_hex_tag_16)
}

/// Whether `asset` is a valid legacy or versioned original file asset name for `book_id` and `ext`.
/// When `expected_hash` is provided, any versioned tag must match it.
pub(super) fn is_valid_original_asset_for_book_ext(
    book_id: &str,
    ext: &str,
    asset: &str,
    expected_hash: Option<&str>,
) -> bool {
    if asset.contains("..") || asset.contains('/') {
        return false;
    }
    let ext_lower = ext.to_ascii_lowercase();
    if !allowed_original_ext(&ext_lower) {
        return false;
    }
    if asset == original_asset_name(book_id, &ext_lower) {
        return true;
    }
    if let Some(hash) = expected_hash {
        return asset == versioned_original_asset_name(book_id, &ext_lower, hash);
    }
    let prefix = format!("plip-file-v2-{}-", crate::cloud_paths::book_hash(book_id));
    let suffix = format!(".{ext_lower}");
    asset
        .strip_prefix(&prefix)
        .and_then(|rest| rest.strip_suffix(&suffix))
        .is_some_and(is_hex_tag_16)
}

/// Whether `asset` is a deterministic content-addressed shard whose path is reused
/// when another device reverts or republishes identical content (`a -> b -> a` or
/// delete -> republish). Sync-time cleanup pauses immediate deletion of these
/// shards because a delayed `DELETE` after checking the live sidecar could erase
/// a concurrently republished live shard.
pub(super) fn is_reusable_content_addressed_shard(asset: &str) -> bool {
    let has_book_and_content_hash = |core: &str| {
        let Some((book_hash, content_tag)) = core.split_once('-') else {
            return false;
        };
        is_hex_book_hash_32(book_hash) && is_hex_tag_16(content_tag)
    };
    if let Some(rest) = asset
        .strip_prefix("plip-book-v1-")
        .or_else(|| asset.strip_prefix("plip-trans-v1-"))
        .or_else(|| asset.strip_prefix("plip-study-v1-"))
    {
        return rest
            .strip_suffix(".json.gz")
            .is_some_and(has_book_and_content_hash);
    }
    if let Some(rest) = asset.strip_prefix("plip-pdf-v1-") {
        return rest
            .strip_suffix(".pdf")
            .is_some_and(has_book_and_content_hash);
    }
    if let Some(rest) = asset.strip_prefix("plip-file-v2-") {
        if let Some((core, ext)) = rest.rsplit_once('.') {
            return allowed_original_ext(ext) && has_book_and_content_hash(core);
        }
    }
    false
}

/// The name of the cloud asset that holds one book's page pictures.
pub(crate) fn page_pack_asset_name(book_id: &str) -> String {
    format!("plip-pages-v1-{}.zip", crate::cloud_paths::book_hash(book_id))
}

pub(super) fn chapters_hash(chapters: &[Chapter]) -> Result<String> {
    Ok(digest(serde_json::to_vec(chapters).map_err(invalid)?))
}

pub(super) fn chapters_serialized_len(chapters: &[Chapter]) -> usize {
    chapters.iter().map(|c| c.id.len() + c.json.len() + 24).sum()
}

pub(super) fn translations_group_hash(entries: &BookScopedEntries) -> Result<String> {
    let pairs: Vec<(&str, Option<&str>)> = entries
        .iter()
        .map(|(k, e)| (k.as_str(), e.value.as_deref()))
        .collect();
    Ok(digest(serde_json::to_vec(&pairs).map_err(invalid)?))
}

pub(super) fn translations_group_len(entries: &BookScopedEntries) -> usize {
    entries
        .iter()
        .map(|(k, e)| k.len() + e.value.as_ref().map_or(0, String::len) + 32)
        .sum()
}

pub(super) fn encode_gzip_json<T: Serialize>(value: &T) -> Result<Vec<u8>> {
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

pub(super) fn encode_book_sidecar_json(sidecar: &BookSidecar) -> Result<Vec<u8>> {
    let bytes = serde_json::to_vec(sidecar).map_err(invalid)?;
    if bytes.len() as u64 > MAX_ASSET {
        return Err("cloudTooLarge");
    }
    Ok(bytes)
}

pub(super) fn decode_book_sidecar_json(bytes: &[u8]) -> Result<BookSidecar> {
    if bytes.len() as u64 > MAX_ASSET {
        return Err("cloudTooLarge");
    }
    serde_json::from_slice(bytes).map_err(invalid)
}

pub(super) fn decode_gzip_json<T: DeserializeOwned>(bytes: &[u8]) -> Result<T> {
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

/// Metadata captured from the remote sidecar during shard hydration so
/// externalization can reuse unchanged shards (including legacy fixed-name
/// shards) and schedule superseded shard paths for post-commit cleanup.
#[derive(Default)]
pub(super) struct HydratedRemoteShards {
    pub(super) book_hashes: BTreeMap<String, String>,
    pub(super) book_assets: BTreeMap<String, String>,
    pub(super) trans_hashes: BTreeMap<String, String>,
    pub(super) trans_assets: BTreeMap<String, String>,
    pub(super) study_hashes: BTreeMap<String, String>,
    pub(super) study_assets: BTreeMap<String, String>,
    pub(super) pdf_hashes: BTreeMap<String, String>,
    pub(super) pdf_assets: BTreeMap<String, String>,
}

/// Hydrate any externalized book chapter shards, translation shards, and study
/// shards on `remote` before running the standard 3-way merge. When local SQLite
/// already holds the exact matching content hash, hydration runs purely in memory
/// with zero cloud downloads.
/// Collect remote shard references for a book that is already known to be
/// deleted locally, without downloading multi-megabyte chapter/translation/study
/// shards over mobile networks just to discard them during tombstoning.
pub(super) fn collect_remote_shard_refs_for_delete(remote: &mut BookState) -> HydratedRemoteShards {
    let mut remote_book_hashes = BTreeMap::new();
    let mut remote_book_assets = BTreeMap::new();
    let mut remote_trans_hashes = BTreeMap::new();
    let mut remote_trans_assets = BTreeMap::new();
    let mut remote_study_hashes = BTreeMap::new();
    let mut remote_study_assets = BTreeMap::new();
    let mut remote_pdf_hashes = BTreeMap::new();
    let mut remote_pdf_assets = BTreeMap::new();

    for entry in remote.entries.values() {
        if let Some(Payload::Book {
            chapters_asset,
            chapters_hash,
            pdf_asset,
            pdf_hash,
            ..
        }) = entry.data.as_ref()
        {
            if let Some(hash) = pdf_hash.as_ref().filter(|s| !s.is_empty()) {
                remote_pdf_hashes.insert(entry.book.clone(), hash.clone());
            }
            if let Some(asset) = pdf_asset.as_ref().filter(|s| !s.is_empty()) {
                remote_pdf_assets.insert(entry.book.clone(), asset.clone());
            }
            if let (Some(asset), Some(hash)) = (
                chapters_asset.as_ref().filter(|s| !s.is_empty()),
                chapters_hash.as_ref().filter(|s| !s.is_empty()),
            ) {
                remote_book_hashes.insert(entry.book.clone(), hash.clone());
                if !asset.starts_with("plip-comic-v1-") {
                    remote_book_assets.insert(entry.book.clone(), asset.clone());
                }
            }
        }
    }
    for (book_id, shard_ref) in std::mem::take(&mut remote.translation_shards) {
        remote_trans_hashes.insert(book_id.clone(), shard_ref.hash);
        remote_trans_assets.insert(book_id, shard_ref.asset);
    }
    for (book_id, shard_ref) in std::mem::take(&mut remote.study_shards) {
        remote_study_hashes.insert(book_id.clone(), shard_ref.hash);
        remote_study_assets.insert(book_id, shard_ref.asset);
    }

    HydratedRemoteShards {
        book_hashes: remote_book_hashes,
        book_assets: remote_book_assets,
        trans_hashes: remote_trans_hashes,
        trans_assets: remote_trans_assets,
        study_hashes: remote_study_hashes,
        study_assets: remote_study_assets,
        pdf_hashes: remote_pdf_hashes,
        pdf_assets: remote_pdf_assets,
    }
}

pub(super) async fn hydrate_remote_shards<T: Transport>(
    transport: &T,
    target: &SyncTarget<'_>,
    remote: &mut BookState,
    local: &Local,
) -> std::result::Result<HydratedRemoteShards, String> {
    let mut remote_book_hashes = BTreeMap::new();
    let mut remote_book_assets = BTreeMap::new();
    let mut remote_trans_hashes = BTreeMap::new();
    let mut remote_trans_assets = BTreeMap::new();
    let mut remote_study_hashes = BTreeMap::new();
    let mut remote_study_assets = BTreeMap::new();
    let mut remote_pdf_hashes = BTreeMap::new();
    let mut remote_pdf_assets = BTreeMap::new();

    for (key, entry) in remote.entries.iter_mut() {
        // The original PDF's pin travels with the record; the file itself is
        // fetched by the placement step, not while the sidecar is read.
        if let Some(Payload::Book {
            pdf_asset,
            pdf_hash,
            ..
        }) = entry.data.as_ref()
        {
            if let Some(hash) = pdf_hash.as_ref().filter(|s| !s.is_empty()) {
                remote_pdf_hashes.insert(entry.book.clone(), hash.clone());
            }
            if let Some(asset) = pdf_asset.as_ref().filter(|s| !s.is_empty()) {
                remote_pdf_assets.insert(entry.book.clone(), asset.clone());
            }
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
        if !asset.starts_with("plip-comic-v1-") {
            remote_book_assets.insert(entry.book.clone(), asset.clone());
        }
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
        if shard.version != 1
            || shard.book_id != entry.book
            || shard.content_hash != expected_hash
            || chapters_hash(&shard.chapters)? != expected_hash
        {
            return Err("cloudInvalid".to_owned());
        }
        *chapters = shard.chapters;
    }

    let shards = std::mem::take(&mut remote.translation_shards);
    let mut unavailable_shards = BTreeMap::new();
    for (book_id, shard_ref) in shards {
        remote_trans_hashes.insert(book_id.clone(), shard_ref.hash.clone());
        remote_trans_assets.insert(book_id.clone(), shard_ref.asset.clone());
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
        if shard.version != 1
            || shard.book_id != book_id
            || shard.translations_hash != shard_ref.hash
            || translations_group_hash(&shard.translations)? != shard_ref.hash
        {
            return Err("cloudInvalid".to_owned());
        }
        for (k, v) in shard.translations {
            remote.translations.entry(k).or_insert(v);
        }
    }

    remote.translation_shards = unavailable_shards;

    let study_shards = std::mem::take(&mut remote.study_shards);
    let mut unavailable_study_shards = BTreeMap::new();
    for (book_id, shard_ref) in study_shards {
        remote_study_hashes.insert(book_id.clone(), shard_ref.hash.clone());
        remote_study_assets.insert(book_id.clone(), shard_ref.asset.clone());
        let local_group: BookScopedEntries = local
            .study
            .iter()
            .filter(|(_, e)| e.book == book_id)
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        if !local_group.is_empty()
            && translations_group_hash(&local_group).ok().as_deref() == Some(shard_ref.hash.as_str())
        {
            for (k, v) in local_group {
                remote.study.entry(k).or_insert(v);
            }
            continue;
        }
        let Some(shard_bytes) = transport.fetch_shard(target, &shard_ref.asset).await? else {
            unavailable_study_shards.insert(book_id, shard_ref);
            continue;
        };
        let shard: BookStudyShard = decode_gzip_json(&shard_bytes)?;
        if shard.version != 1
            || shard.book_id != book_id
            || shard.study_hash != shard_ref.hash
            || translations_group_hash(&shard.study)? != shard_ref.hash
        {
            return Err("cloudInvalid".to_owned());
        }
        for (k, v) in shard.study {
            remote.study.entry(k).or_insert(v);
        }
    }

    remote.study_shards = unavailable_study_shards;

    Ok(HydratedRemoteShards {
        book_hashes: remote_book_hashes,
        book_assets: remote_book_assets,
        trans_hashes: remote_trans_hashes,
        trans_assets: remote_trans_assets,
        study_hashes: remote_study_hashes,
        study_assets: remote_study_assets,
        pdf_hashes: remote_pdf_hashes,
        pdf_assets: remote_pdf_assets,
    })
}

/// Remember `(namespace, account, asset_name) -> content_hash` for shards
/// already uploaded in this process so a mid-sync retry (`SNAPSHOT_STALE` or
/// `dirty_books` deferral while reading/watching) never re-uploads a multi-MB
/// PDF, original book, media file, or chapter shard that is already on the server.
pub(super) type UploadedShardCache = HashMap<(String, String, String), String>;
pub(super) type FailedShardBackoffMap = HashMap<(String, String, String, String), (u32, u64)>;

pub(super) fn uploaded_shard_cache() -> &'static Mutex<UploadedShardCache> {
    static CACHE: OnceLock<Mutex<UploadedShardCache>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

pub(super) fn shard_already_uploaded(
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

pub(super) fn record_uploaded_shard(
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
pub(super) fn failed_shard_backoff() -> &'static Mutex<FailedShardBackoffMap> {
    static BACKOFF: OnceLock<Mutex<FailedShardBackoffMap>> = OnceLock::new();
    BACKOFF.get_or_init(|| Mutex::new(HashMap::new()))
}

pub(super) const SHARD_FAILURE_BACKOFF_MS: [u64; 4] = [
    2 * 60 * 1_000,   // 2 min
    10 * 60 * 1_000,  // 10 min
    30 * 60 * 1_000,  // 30 min
    120 * 60 * 1_000, // 2 hours
];

pub(super) fn shard_upload_backed_off(namespace: &str, account: &str, asset: &str, hash: &str) -> bool {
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

pub(super) fn record_failed_shard_upload(namespace: &str, account: &str, asset: &str, hash: &str) {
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

pub(super) fn clear_failed_shard_upload(namespace: &str, account: &str, asset: &str, hash: &str) {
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
pub(super) fn select_canonical_original_file<'a>(
    book_id: &str,
    files: &'a [(String, PathBuf)],
    pinned_asset: Option<&str>,
) -> Option<&'a (String, PathBuf)> {
    if let Some(pinned) = pinned_asset {
        if let Some(matched) = files
            .iter()
            .find(|(ext, _)| is_valid_original_asset_for_book_ext(book_id, ext, pinned, None))
        {
            return Some(matched);
        }
    }
    files.iter().min_by(|(a, _), (b, _)| a.cmp(b))
}

pub(super) fn forget_uploaded_shard(namespace: &str, account: &str, asset: &str) {
    if let Ok(mut guard) = uploaded_shard_cache().lock() {
        guard.remove(&(namespace.to_owned(), account.to_owned(), asset.to_owned()));
    }
}

/// Collect every cloud shard/asset name currently referenced by `sidecar` so
/// deferred cleanup never removes an asset that is still live on the remote.
pub(super) fn sidecar_referenced_assets(sidecar: &BookSidecar) -> BTreeSet<String> {
    let mut assets = BTreeSet::new();
    for entry in sidecar.entries.values() {
        let Some(Payload::Book {
            meta,
            chapters_asset,
            pdf_asset,
            pdf_hash,
            pages_asset,
            ..
        }) = &entry.data
        else {
            continue;
        };
        if let Some(asset) = chapters_asset.as_deref().filter(|s| !s.is_empty()) {
            assets.insert(asset.to_owned());
        }
        if let Some(asset) = pdf_asset.as_deref().filter(|s| !s.is_empty()) {
            assets.insert(asset.to_owned());
        } else if let Some(hash) = pdf_hash.as_deref().filter(|s| !s.is_empty()) {
            assets.insert(versioned_pdf_shard_asset_name(&entry.book, hash));
            assets.insert(pdf_shard_asset_name(&entry.book));
        }
        if let Some(asset) = pages_asset.as_deref().filter(|s| !s.is_empty()) {
            assets.insert(asset.to_owned());
        }
        // A live book may still own a page pack named from its book id even if
        // this device has not populated `pages_asset`.
        assets.insert(page_pack_asset_name(&entry.book));
        if let Ok(value) = serde_json::from_str::<Value>(meta) {
            if let Some(asset) = value
                .get("originalAsset")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                assets.insert(asset.to_owned());
            }
            if let Some(asset) = value
                .get("mediaAsset")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                assets.insert(asset.to_owned());
            }
        }
    }
    for shard_ref in sidecar.translation_shards.values() {
        if !shard_ref.asset.is_empty() {
            assets.insert(shard_ref.asset.clone());
        }
    }
    for shard_ref in sidecar.study_shards.values() {
        if !shard_ref.asset.is_empty() {
            assets.insert(shard_ref.asset.clone());
        }
    }
    assets
}

/// Delete obsolete non-reusable shards ONLY AFTER the conditional sidecar upload
/// succeeds, re-checking the live remote sidecar's rev/ETag, contents, and
/// referenced assets so a conflict or concurrent update from another device
/// never loses a live shard.
///
/// Immediate deletion of reusable content-addressed shards (`plip-book-v1-...`,
/// `plip-trans-v1-...`, `plip-study-v1-...`, versioned `plip-pdf-v1-...`, and
/// versioned `plip-file-v2-...`) is intentionally paused during sync because a
/// delayed `DELETE` after checking the live sidecar could remove a shard that
/// another device just republished at the same deterministic path.
#[allow(clippy::too_many_arguments)]
pub(super) async fn cleanup_obsolete_shards_verified<T: Transport + Sync>(
    transport: &T,
    target: &SyncTarget<'_>,
    namespace: &str,
    sidecar_asset: &str,
    committed_sidecar: &BookSidecar,
    committed_rev: Option<&str>,
    candidates: &BTreeSet<String>,
    uploaded_this_run: &mut HashMap<String, String>,
    cloud_inventory: &mut BTreeSet<String>,
) {
    let deletable: Vec<&String> = candidates
        .iter()
        .filter(|asset| !is_reusable_content_addressed_shard(asset))
        .collect();
    if deletable.is_empty() {
        return;
    }
    let mut still_referenced = sidecar_referenced_assets(committed_sidecar);
    match transport
        .fetch_book_sidecar_with_rev(target, sidecar_asset)
        .await
    {
        Ok(Some((bytes, live_rev))) => {
            if let Some(expected_rev) = committed_rev {
                if let Some(actual_rev) = live_rev.as_deref() {
                    if !crate::cloud_library::etags_match(expected_rev, actual_rev) {
                        // Another device already updated the remote sidecar after our
                        // commit; skip cleanup completely so we never delete newly
                        // referenced shards.
                        return;
                    }
                }
            }
            match decode_book_sidecar_json(&bytes) {
                Ok(live_sidecar) => {
                    if live_sidecar.entries != committed_sidecar.entries
                        || live_sidecar.translation_shards != committed_sidecar.translation_shards
                        || live_sidecar.study_shards != committed_sidecar.study_shards
                    {
                        // Live remote sidecar contents diverged from what we committed
                        // (even if ETag was missing or collided); fail safe.
                        return;
                    }
                    still_referenced.extend(sidecar_referenced_assets(&live_sidecar));
                }
                Err(_) => {
                    // Fail safe: never delete shards if the live remote sidecar cannot be decoded.
                    return;
                }
            }
        }
        Ok(None) => {
            if committed_rev.is_some() {
                // Our committed sidecar is no longer visible at its committed rev;
                // fail safe and skip cleanup.
                return;
            }
        }
        Err(_) => {
            // Fail safe: skip cleanup on read error so a later sync can retry safely.
            return;
        }
    }
    for asset in deletable {
        if still_referenced.contains(asset) {
            continue;
        }
        forget_uploaded_shard(namespace, target.account, asset);
        uploaded_this_run.remove(asset);
        if transport.delete_shard(target, asset).await.is_ok() {
            cloud_inventory.remove(asset);
        }
    }
}

/// Externalize heavy chapter bodies and whole-book translations to immutable
/// content-addressed shard paths when they change, and return orphaned shard
/// candidates for deferred cleanup after the conditional sidecar commit succeeds.
#[allow(clippy::too_many_arguments)]
pub(super) async fn externalize_book_shards<T: Transport>(
    transport: &T,
    target: &SyncTarget<'_>,
    namespace: &str,
    merged: &mut BookState,
    remote_shards: &HydratedRemoteShards,
    inventory: Option<&BTreeSet<String>>,
    uploaded_this_run: &mut HashMap<String, String>,
) -> std::result::Result<(BookState, BTreeSet<String>), String> {
    let remote_book_hashes = &remote_shards.book_hashes;
    let remote_book_assets = &remote_shards.book_assets;
    let remote_trans_hashes = &remote_shards.trans_hashes;
    let remote_trans_assets = &remote_shards.trans_assets;
    let remote_study_hashes = &remote_shards.study_hashes;
    let remote_study_assets = &remote_shards.study_assets;
    let remote_pdf_hashes = &remote_shards.pdf_hashes;
    let remote_pdf_assets = &remote_shards.pdf_assets;

    let mut wire = std::mem::take(merged);
    let mut deleted_books = BTreeSet::new();
    let mut obsolete_shards = BTreeSet::new();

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
                    let prev_asset = remote_book_assets.get(&entry.book);
                    let already = remote_book_hashes.get(&entry.book) == Some(&hash);
                    let asset = if already {
                        prev_asset
                            .cloned()
                            .unwrap_or_else(|| versioned_book_shard_asset_name(&entry.book, &hash))
                    } else {
                        versioned_book_shard_asset_name(&entry.book, &hash)
                    };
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
                    if let Some(prev) = prev_asset {
                        if prev != &asset {
                            obsolete_shards.insert(prev.clone());
                        }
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
                    if let Some(prev) = remote_book_assets.get(&entry.book) {
                        obsolete_shards.insert(prev.clone());
                    } else if remote_book_hashes.contains_key(&entry.book) {
                        obsolete_shards.insert(book_shard_asset_name(&entry.book));
                    }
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
            let prev_asset = remote_trans_assets.get(&book_id);
            let already = remote_trans_hashes.get(&book_id) == Some(&hash);
            let asset = if already {
                prev_asset
                    .cloned()
                    .unwrap_or_else(|| versioned_translation_shard_asset_name(&book_id, &hash))
            } else {
                versioned_translation_shard_asset_name(&book_id, &hash)
            };
            let max_rev = group.values().map(|e| e.revision).max().unwrap_or(1);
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
            if let Some(prev) = prev_asset {
                if prev != &asset {
                    obsolete_shards.insert(prev.clone());
                }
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

    // Queue previous translation shards when translations shrank below threshold
    // or were cleared.
    for (book_id, prev) in remote_trans_assets {
        if !wire.translation_shards.contains_key(book_id) {
            obsolete_shards.insert(prev.clone());
        }
    }
    for book_id in remote_trans_hashes.keys() {
        if !wire.translation_shards.contains_key(book_id)
            && !remote_trans_assets.contains_key(book_id)
        {
            obsolete_shards.insert(translation_shard_asset_name(book_id));
        }
    }

    // Group study entries by book_id and externalize large per-book study sets (> 16 KiB).
    let mut study_by_book: BTreeMap<String, BookScopedEntries> = BTreeMap::new();
    for (k, v) in &wire.study {
        study_by_book
            .entry(v.book.clone())
            .or_default()
            .insert(k.clone(), v.clone());
    }
    let mut keep_study_inline = BookScopedEntries::new();
    for (book_id, group) in study_by_book {
        if translations_group_len(&group) >= INLINE_STUDY_THRESHOLD {
            let hash = translations_group_hash(&group)?;
            let prev_asset = remote_study_assets.get(&book_id);
            let already = remote_study_hashes.get(&book_id) == Some(&hash);
            let asset = if already {
                prev_asset
                    .cloned()
                    .unwrap_or_else(|| versioned_study_shard_asset_name(&book_id, &hash))
            } else {
                versioned_study_shard_asset_name(&book_id, &hash)
            };
            let max_rev = group.values().map(|e| e.revision).max().unwrap_or(1);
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
                let shard = BookStudyShard {
                    version: 1,
                    book_id: book_id.clone(),
                    study_hash: hash.clone(),
                    study: group,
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
            if let Some(prev) = prev_asset {
                if prev != &asset {
                    obsolete_shards.insert(prev.clone());
                }
            }
            wire.study_shards.insert(
                book_id,
                TranslationShardRef {
                    asset,
                    hash,
                    revision: max_rev,
                },
            );
        } else {
            keep_study_inline.extend(group);
        }
    }
    wire.study = keep_study_inline;

    // Queue previous study shards when study shrank below threshold or was cleared.
    for (book_id, prev) in remote_study_assets {
        if !wire.study_shards.contains_key(book_id) {
            obsolete_shards.insert(prev.clone());
        }
    }

    // Defer cleanup of orphaned shards for tombstoned books until after the
    // conditional sidecar upload succeeds and references are re-checked.
    for book_id in deleted_books {
        wire.translation_shards.remove(&book_id);
        wire.study_shards.remove(&book_id);
        if let Some(prev) = remote_book_assets.get(&book_id) {
            obsolete_shards.insert(prev.clone());
        }
        let legacy_book = book_shard_asset_name(&book_id);
        if remote_book_hashes.contains_key(&book_id)
            && (!remote_book_assets.contains_key(&book_id)
                || inventory_has_asset(inventory, &legacy_book) == Some(true))
        {
            obsolete_shards.insert(legacy_book);
        }
        if let Some(prev) = remote_trans_assets.get(&book_id) {
            obsolete_shards.insert(prev.clone());
        }
        let legacy_trans = translation_shard_asset_name(&book_id);
        if remote_trans_hashes.contains_key(&book_id)
            && (!remote_trans_assets.contains_key(&book_id)
                || inventory_has_asset(inventory, &legacy_trans) == Some(true))
        {
            obsolete_shards.insert(legacy_trans);
        }
        if let Some(prev) = remote_study_assets.get(&book_id) {
            obsolete_shards.insert(prev.clone());
        }
        // The original PDF goes with the book it belongs to.
        if let Some(prev) = remote_pdf_assets.get(&book_id) {
            obsolete_shards.insert(prev.clone());
        }
        let legacy_pdf = pdf_shard_asset_name(&book_id);
        if remote_pdf_hashes.contains_key(&book_id)
            && (!remote_pdf_assets.contains_key(&book_id)
                || inventory_has_asset(inventory, &legacy_pdf) == Some(true))
        {
            obsolete_shards.insert(legacy_pdf);
        }
        // The page pack is named from the book, so a removed book takes it
        // along even when this device never saw the pictures.
        let page_pack = page_pack_asset_name(&book_id);
        if inventory_has_asset(inventory, &page_pack) != Some(false) {
            obsolete_shards.insert(page_pack);
        }
    }

    Ok((wire, obsolete_shards))
}
