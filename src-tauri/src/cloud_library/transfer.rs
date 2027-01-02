use super::*;


/// Move any legacy flat files at the root into their book folders.
pub(super) async fn reorganize_app_folder(
    session: &Session,
    entries: &[WebDavEntry],
) -> Result<(), String> {
    let rows: Vec<(String, String, u64, String)> = entries
        .iter()
        .filter(|entry| !entry.is_dir)
        .filter(|entry| entry.name.starts_with("plip-"))
        .map(|entry| {
            (
                entry.name.clone(),
                entry.relative_path.clone(),
                entry.size,
                entry.modified.clone(),
            )
        })
        .collect();
    let mut voice_folders: BTreeMap<String, String> = BTreeMap::new();
    let mut manifests: Vec<(String, String)> = Vec::new();
    for (name, path, _, _) in &rows {
        let Some(pack_id) = cloud_paths::audiobook_pack_id(name) else {
            continue;
        };
        if let Some(folder) = cloud_paths::book_folder_of_path(path) {
            voice_folders.insert(pack_id.to_owned(), folder.to_owned());
        } else if name.ends_with("-manifest.json") {
            manifests.push((pack_id.to_owned(), path.clone()));
        }
    }
    for (pack_id, path) in manifests {
        if voice_folders.contains_key(&pack_id) {
            continue;
        }
        let Some(bytes) = webdav_download_path(session, &path).await? else {
            continue;
        };
        let Ok(value) = serde_json::from_slice::<serde_json::Value>(&bytes) else {
            continue;
        };
        let Some(book_id) = value.get("bookId").and_then(serde_json::Value::as_str) else {
            continue;
        };
        if book_id.is_empty() {
            continue;
        }
        voice_folders.insert(
            pack_id,
            format!("{}/{}", cloud_paths::BOOKS_FOLDER, cloud_paths::book_hash(book_id)),
        );
    }
    let listed: Vec<cloud_paths::ListedFile<'_>> = rows
        .iter()
        .map(|(name, path, size, modified)| cloud_paths::ListedFile {
            name,
            path,
            size: *size,
            modified,
        })
        .collect();
    let plan = cloud_paths::plan_layout(&listed, &voice_folders);
    if plan.moves.is_empty()
        && plan.replaces.is_empty()
        && plan.merges.is_empty()
        && plan.removals.is_empty()
    {
        return Ok(());
    }
    eprintln!(
        "[cloud-sync] tidying the drive: {} move, {} replace, {} merge, {} leftover copies go",
        plan.moves.len(),
        plan.replaces.len(),
        plan.merges.len(),
        plan.removals.len()
    );
    for (from, to) in &plan.moves {
        if let Err(err) = webdav_move_path(session, from, to, false).await {
            eprintln!("[cloud-sync] a drive tidy move was skipped ({from} -> {to}): {err}");
        }
    }
    for (from, to) in &plan.replaces {
        if let Err(err) = webdav_move_path(session, from, to, true).await {
            eprintln!("[cloud-sync] a drive tidy replace was skipped ({from} -> {to}): {err}");
        }
    }
    for (from, to) in &plan.merges {
        merge_book_record_copies(session, from, to).await?;
    }
    for path in &plan.removals {
        if cloud_paths::validate_asset_path(path).is_ok() {
            let _ = webdav_delete_path(session, path).await;
        }
    }
    Ok(())
}

/// Keep the edits from both copies of one book's record, then drop the flat one.
pub(super) async fn merge_book_record_copies(session: &Session, from: &str, to: &str) -> Result<(), String> {
    let Some(home_bytes) = webdav_download_path(session, to).await? else {
        return Ok(());
    };
    let Some(flat_bytes) = webdav_download_path(session, from).await? else {
        return Ok(());
    };
    let Ok(home) = serde_json::from_slice::<serde_json::Value>(&home_bytes) else {
        return Ok(());
    };
    let Ok(flat) = serde_json::from_slice::<serde_json::Value>(&flat_bytes) else {
        return Ok(());
    };
    let merged = merge_book_record_json(home, flat);
    let bytes = serde_json::to_vec(&merged).map_err(|_| FAILED.to_owned())?;
    webdav_upload_path(session, to, bytes).await?;
    webdav_delete_path(session, from).await?;
    Ok(())
}

pub(super) fn merge_book_record_json(
    mut home: serde_json::Value,
    flat: serde_json::Value,
) -> serde_json::Value {
    let Some(object) = home.as_object_mut() else {
        return home;
    };
    for field in [
        "entries",
        "translations",
        "translation_shards",
        "study",
        "study_shards",
    ] {
        if !object.contains_key(field) && flat.get(field).is_none() {
            continue;
        }
        let merged = merge_revision_maps(object.get(field), flat.get(field));
        object.insert(field.to_owned(), merged);
    }
    let rev_of = |value: Option<&serde_json::Value>| {
        value
            .and_then(|v| v.get("revision"))
            .and_then(serde_json::Value::as_u64)
            .unwrap_or(0)
    };
    if let Some(flat_glossary) = flat.get("glossary") {
        if !object.contains_key("glossary")
            || rev_of(Some(flat_glossary)) > rev_of(object.get("glossary"))
        {
            object.insert("glossary".to_owned(), flat_glossary.clone());
        }
    }
    let tasks_updated = |value: Option<&serde_json::Value>| {
        value
            .and_then(|tasks| tasks.get("updatedAt"))
            .and_then(serde_json::Value::as_u64)
            .unwrap_or(0)
    };
    if tasks_updated(flat.get("tasks")) > tasks_updated(object.get("tasks")) {
        if let Some(tasks) = flat.get("tasks") {
            object.insert("tasks".to_owned(), tasks.clone());
        }
    }
    home
}

pub(super) fn merge_revision_maps(
    home: Option<&serde_json::Value>,
    flat: Option<&serde_json::Value>,
) -> serde_json::Value {
    let mut out = home
        .and_then(serde_json::Value::as_object)
        .cloned()
        .unwrap_or_default();
    let Some(extra) = flat.and_then(serde_json::Value::as_object) else {
        return serde_json::Value::Object(out);
    };
    for (key, value) in extra {
        let revision = |item: &serde_json::Value| {
            item.get("revision")
                .and_then(serde_json::Value::as_u64)
                .unwrap_or(0)
        };
        let replace = out
            .get(key)
            .map(|home| revision(value) > revision(home))
            .unwrap_or(true);
        if replace {
            out.insert(key.clone(), value.clone());
        }
    }
    serde_json::Value::Object(out)
}

pub(super) async fn webdav_move_path(
    session: &Session,
    from: &str,
    to: &str,
    overwrite: bool,
) -> Result<(), String> {
    cloud_paths::validate_asset_path(from)?;
    cloud_paths::validate_asset_path(to)?;
    webdav_ensure_folders(session, to).await?;
    let http = session.http_client(60)?;
    let from_url = session.item_url(from, false);
    let to_url = session.item_url(to, false);
    let overwrite_flag = if overwrite { "T" } else { "F" };
    let response = send_with_retry("move", || {
        session
            .apply_auth(http.request(webdav_method("MOVE"), &from_url))
            .header("Destination", &to_url)
            .header("Overwrite", overwrite_flag)
            .send()
    })
    .await?;
    if response.status().as_u16() == 404 {
        return Ok(());
    }
    check_status(response.status(), !overwrite)
}

pub(super) fn validate_named_asset_name(name: &str) -> Result<(), String> {
    let allowed_prefix = name.starts_with("plip-audiobook-v1-")
        || name.starts_with("plip-book-v2-")
        || name.starts_with("plip-book-v1-")
        || name.starts_with("plip-comic-v1-")
        || name.starts_with("plip-pdf-v1-")
        || name.starts_with("plip-file-v2-")
        || name.starts_with("plip-media-v1-")
        || name.starts_with("plip-pages-v1-")
        || name.starts_with("plip-trans-v1-")
        || name.starts_with("plip-study-v1-")
        || name.starts_with("plip-part-v1-")
        || name.starts_with("plip-parts-v1-")
        || name == cloud_paths::COLLECTIONS_ASSET
        || name == cloud_paths::AGENT_CONVERSATIONS_ASSET
        || name == cloud_paths::JOBS_ASSET;
    if !allowed_prefix || name.len() > 160 {
        return Err("invalidAssetName".to_owned());
    }
    if name.contains("..")
        || !name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
    {
        return Err("invalidAssetName".to_owned());
    }
    Ok(())
}

/// Folders already known to exist, keyed by `(base_url, folder)`.
pub(super) fn created_folders() -> &'static Mutex<HashSet<(String, String)>> {
    static FOLDERS: OnceLock<Mutex<HashSet<(String, String)>>> = OnceLock::new();
    FOLDERS.get_or_init(|| Mutex::new(HashSet::new()))
}

/// Base URLs known to reject `PROPFIND Depth: infinity` (e.g. Synology Apache
/// `DAVDepthInfinity Off` or Jianguoyun) so subsequent syncs skip the extra
/// round-trip and go straight to concurrent `Depth: 1` traversal.
pub(super) fn finite_depth_bases() -> &'static Mutex<HashSet<String>> {
    static BASES: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
    BASES.get_or_init(|| Mutex::new(HashSet::new()))
}

/// Base URLs known to reject WebDAV `LOCK` (`405`/`501`) so sidecar updates
/// skip redundant `LOCK` probes and fall back directly to digest-verified `GET`
/// + conditional `PUT`.
pub(super) fn no_lock_bases() -> &'static Mutex<HashSet<String>> {
    static BASES: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
    BASES.get_or_init(|| Mutex::new(HashSet::new()))
}

/// Base URLs observed reusing the exact same server ETag across different
/// content writes (e.g. coarse 1-second mtime+size ETags such as WsgiDAV).
pub(super) fn coarse_etag_bases() -> &'static Mutex<HashSet<String>> {
    static BASES: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
    BASES.get_or_init(|| Mutex::new(HashSet::new()))
}

pub(super) fn is_no_lock_base(base_url: &str) -> bool {
    no_lock_bases()
        .lock()
        .map(|set| set.contains(base_url.trim_end_matches('/')))
        .unwrap_or(false)
}

pub(super) fn mark_no_lock_base(base_url: &str) {
    if let Ok(mut set) = no_lock_bases().lock() {
        set.insert(base_url.trim_end_matches('/').to_owned());
    }
}

pub(super) fn is_coarse_etag_base(base_url: &str) -> bool {
    coarse_etag_bases()
        .lock()
        .map(|set| set.contains(base_url.trim_end_matches('/')))
        .unwrap_or(false)
}

pub(super) fn mark_coarse_etag_base(base_url: &str) {
    if let Ok(mut set) = coarse_etag_bases().lock() {
        set.insert(base_url.trim_end_matches('/').to_owned());
    }
}

pub(super) fn clear_folder_cache_for(base_url: &str) {
    let normalized = base_url.trim_end_matches('/');
    if let Ok(mut guard) = created_folders().lock() {
        guard.retain(|(base, _)| base != normalized);
    }
    if let Ok(mut guard) = finite_depth_bases().lock() {
        guard.remove(normalized);
    }
    if let Ok(mut guard) = no_lock_bases().lock() {
        guard.remove(normalized);
    }
    if let Ok(mut guard) = coarse_etag_bases().lock() {
        guard.remove(normalized);
    }
}

/// Make sure every parent collection of `path` exists via `MKCOL`.
pub(super) async fn webdav_ensure_folders(session: &Session, path: &str) -> Result<(), String> {
    let mut prefix = String::new();
    let segments: Vec<&str> = path.split('/').collect();
    for segment in segments.iter().take(segments.len().saturating_sub(1)) {
        if prefix.is_empty() {
            prefix = (*segment).to_owned();
        } else {
            prefix = format!("{prefix}/{segment}");
        }
        let cache_key = (session.base_url.clone(), prefix.clone());
        if created_folders()
            .lock()
            .map_err(|_| FAILED.to_owned())?
            .contains(&cache_key)
        {
            continue;
        }
        webdav_create_folder(session, &prefix).await?;
        created_folders()
            .lock()
            .map_err(|_| FAILED.to_owned())?
            .insert(cache_key);
    }
    Ok(())
}

/// Create one WebDAV collection, treating `405 Method Not Allowed` (RFC 4918
/// "collection already exists") as success.
pub(super) async fn webdav_create_folder(session: &Session, folder: &str) -> Result<(), String> {
    cloud_paths::validate_asset_path(folder)?;
    let http = session.http_client(30)?;
    let url = session.item_url(folder, true);
    let response = send_with_retry("mkcol", || {
        session
            .apply_auth(http.request(webdav_method("MKCOL"), &url))
            .send()
    })
    .await?;
    let status = response.status();
    match status.as_u16() {
        200 | 201 | 204 | 405 => Ok(()),
        _ => check_status(status, false),
    }
}

/// The path an asset lives at and the revision it has there.
pub(super) async fn webdav_existing_asset(
    session: &Session,
    asset_name: &str,
) -> Result<Option<(String, Option<String>)>, String> {
    for path in cloud_paths::candidate_paths(asset_name) {
        match webdav_asset_metadata(session, &path).await? {
            Some(entry) if !entry.is_dir => return Ok(Some((path, entry.rev))),
            _ => continue,
        }
    }
    Ok(None)
}

/// Metadata of the resource at one path via `PROPFIND Depth: 0`, or `None` when 404.
pub(super) async fn webdav_asset_metadata(
    session: &Session,
    path: &str,
) -> Result<Option<WebDavEntry>, String> {
    cloud_paths::validate_asset_path(path)?;
    let http = session.http_client(30)?;
    let url = session.item_url(path, false);
    let response = send_with_retry("propfind-item", || {
        session
            .apply_auth(http.request(webdav_method("PROPFIND"), &url))
            .header("Depth", "0")
            .header("Content-Type", "application/xml; charset=utf-8")
            .body(PROPFIND_BODY)
            .send()
    })
    .await?;
    let status = response.status();
    match status.as_u16() {
        404 => Ok(None),
        200..=299 => {
            let body = response.text().await.map_err(|_| FAILED.to_owned())?;
            let entries = parse_multistatus_xml(&body, &session.base_path);
            let matched = entries
                .into_iter()
                .find(|entry| entry.relative_path == path);
            Ok(matched)
        }
        _ => {
            check_status(status, false)?;
            Ok(None)
        }
    }
}

/// The folder an asset lives in on the drive, found by looking the drive over.
pub(crate) async fn find_named_asset_folder(
    app: &AppHandle,
    asset_name: &str,
) -> Result<Option<String>, String> {
    let Some(credential) = connected_credential(app)? else {
        return Ok(None);
    };
    let session = Session::from_credential(&credential)?;
    let entries = webdav_list_entries(&session).await?;
    for entry in entries {
        if entry.is_dir || entry.name != asset_name {
            continue;
        }
        return Ok(Some(cloud_paths::folder_of(&entry.relative_path).to_owned()));
    }
    Ok(None)
}

/// Remove one file that lives at a path inside the WebDAV folder.
pub(crate) async fn delete_named_asset_path(app: &AppHandle, path: &str) -> Result<(), String> {
    cloud_paths::validate_asset_path(path)?;
    let Some(credential) = connected_credential(app)? else {
        return Ok(());
    };
    let session = Session::from_credential(&credential)?;
    webdav_delete_path(&session, path).await
}

/// The manifest that lists the parts one legacy split asset was divided into.
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct AssetPartsManifest {
    pub(super) version: u8,
    pub(super) asset: String,
    pub(super) digest: String,
    pub(super) size: u64,
    pub(super) parts: Vec<String>,
}

/// The name of the manifest of one asset.
pub(crate) fn asset_manifest_name(asset_name: &str) -> String {
    format!("plip-parts-v1-{}.json", digest_bytes(asset_name.as_bytes()))
}

pub(super) fn digest_bytes(data: &[u8]) -> String {
    format!("{:x}", Sha256::digest(data))
}

/// Store one asset as one WebDAV file.
pub(super) async fn store_named_asset(
    session: &Session,
    asset_name: &str,
    bytes: Vec<u8>,
) -> Result<(), String> {
    validate_named_asset_name(asset_name)?;
    if bytes.is_empty() {
        return Err(FAILED.to_owned());
    }
    let path = cloud_paths::asset_path(asset_name);
    webdav_upload_path(session, &path, bytes).await
}

/// Store one file from disk as one WebDAV file, streaming large files so mobile
/// devices never have to hold them whole in memory.
pub(super) async fn store_named_asset_file(
    session: &Session,
    asset_name: &str,
    path: &Path,
) -> Result<(), String> {
    validate_named_asset_name(asset_name)?;
    let size = tokio::fs::metadata(path)
        .await
        .map_err(|_| FAILED.to_owned())?
        .len();
    if size == 0 {
        return Err(FAILED.to_owned());
    }
    let remote_path = cloud_paths::asset_path(asset_name);
    if size <= BUFFERED_UPLOAD_LIMIT {
        let bytes = tokio::fs::read(path)
            .await
            .map_err(|_| FAILED.to_owned())?;
        return webdav_upload_path(session, &remote_path, bytes).await;
    }
    webdav_upload_file_stream(session, &remote_path, path, size).await
}

/// Store one asset whose bytes are read on demand as one WebDAV file.
pub(super) async fn store_named_asset_reader(
    session: &Session,
    asset_name: &str,
    size: u64,
    read: &(dyn Fn(usize, usize) -> Result<Vec<u8>, String> + Sync),
) -> Result<(), String> {
    validate_named_asset_name(asset_name)?;
    if size == 0 {
        return Err(FAILED.to_owned());
    }
    let remote_path = cloud_paths::asset_path(asset_name);
    if size <= BUFFERED_UPLOAD_LIMIT {
        let bytes = read(0, size as usize)?;
        if bytes.len() as u64 != size {
            return Err(FAILED.to_owned());
        }
        return webdav_upload_path(session, &remote_path, bytes).await;
    }
    // Stream chunks into a temporary file so memory stays bounded to 4 MB while
    // uploading as a single WebDAV file.
    let mut temp = tempfile::NamedTempFile::new().map_err(|_| FAILED.to_owned())?;
    const CHUNK: usize = 4 * 1024 * 1024;
    let mut offset = 0usize;
    while (offset as u64) < size {
        let want = CHUNK.min((size - offset as u64) as usize);
        let chunk = read(offset, want)?;
        if chunk.len() != want {
            return Err(FAILED.to_owned());
        }
        temp.write_all(&chunk).map_err(|_| FAILED.to_owned())?;
        offset += want;
    }
    temp.flush().map_err(|_| FAILED.to_owned())?;
    webdav_upload_file_stream(session, &remote_path, temp.path(), size).await
}

/// Stream a file from disk to WebDAV via `PUT` with bounded memory and retries.
pub(super) async fn webdav_upload_file_stream(
    session: &Session,
    remote_path: &str,
    local_path: &Path,
    size: u64,
) -> Result<(), String> {
    cloud_paths::validate_asset_path(remote_path)?;
    webdav_ensure_folders(session, remote_path).await?;
    let http = session.http_client(900)?;
    let url = session.item_url(remote_path, false);
    const MAX_ATTEMPTS: usize = 3;
    for attempt in 0..MAX_ATTEMPTS {
        let file = tokio::fs::File::open(local_path)
            .await
            .map_err(|_| FAILED.to_owned())?;
        let body = reqwest::Body::from(file);
        match session
            .apply_auth(http.put(&url))
            .header("Content-Type", "application/octet-stream")
            .header(reqwest::header::CONTENT_LENGTH, size)
            .body(body)
            .send()
            .await
        {
            Ok(response) => {
                if attempt + 1 < MAX_ATTEMPTS && is_retryable_status(response.status()) {
                    let delay = retry_delay_for(attempt, Some(&response));
                    tokio::time::sleep(delay).await;
                    continue;
                }
                check_status(response.status(), false)?;
                return Ok(());
            }
            Err(error) => {
                if attempt + 1 < MAX_ATTEMPTS {
                    let delay = retry_delay_for(attempt, None);
                    eprintln!(
                        "[cloud-sync] WebDAV stream PUT error ({error}), retrying in {}ms",
                        delay.as_millis()
                    );
                    tokio::time::sleep(delay).await;
                    continue;
                }
                return Err(FAILED.to_owned());
            }
        }
    }
    Err(FAILED.to_owned())
}

/// Read one asset back, joining parts when it was split by an older build.
pub(super) async fn load_named_asset(
    session: &Session,
    asset_name: &str,
) -> Result<Option<Vec<u8>>, String> {
    validate_named_asset_name(asset_name)?;
    let manifest_name = asset_manifest_name(asset_name);
    let manifest_bytes = webdav_download_named(session, &manifest_name).await?;
    if let Some(manifest_bytes) = manifest_bytes {
        let manifest: AssetPartsManifest =
            serde_json::from_slice(&manifest_bytes).map_err(|_| FAILED.to_owned())?;
        if manifest.version != 1
            || manifest.asset != asset_name
            || manifest.size > MAX_BUFFERED_NAMED_ASSET_BYTES
        {
            return Err(FAILED.to_owned());
        }
        let mut bytes =
            Vec::with_capacity((manifest.size as usize).min(MAX_INITIAL_ASSET_CAPACITY));
        for part in &manifest.parts {
            let Some(part_bytes) = webdav_download_named(session, part).await? else {
                return Err(FAILED.to_owned());
            };
            if (bytes.len() as u64).saturating_add(part_bytes.len() as u64) > manifest.size {
                return Err(FAILED.to_owned());
            }
            bytes.extend_from_slice(&part_bytes);
        }
        if bytes.len() as u64 != manifest.size || digest_bytes(&bytes) != manifest.digest {
            return Err(FAILED.to_owned());
        }
        return Ok(Some(bytes));
    }
    webdav_download_named(session, asset_name).await
}

/// Remove an asset and, when it was split, its parts and its manifest.
pub(super) async fn remove_named_asset(session: &Session, asset_name: &str) -> Result<(), String> {
    validate_named_asset_name(asset_name)?;
    let manifest_name = asset_manifest_name(asset_name);
    if let Some(manifest_bytes) = webdav_download_named(session, &manifest_name).await? {
        if let Ok(manifest) = serde_json::from_slice::<AssetPartsManifest>(&manifest_bytes) {
            for part in &manifest.parts {
                webdav_delete_named(session, part).await?;
            }
        }
        webdav_delete_named(session, &manifest_name).await?;
    }
    webdav_delete_named(session, asset_name).await?;
    Ok(())
}

/// Upload one file to one path, creating its parent folders first.
pub(super) async fn webdav_upload_path(session: &Session, path: &str, bytes: Vec<u8>) -> Result<(), String> {
    cloud_paths::validate_asset_path(path)?;
    webdav_ensure_folders(session, path).await?;
    let http = session.http_client(180)?;
    let url = session.item_url(path, false);
    let response = send_with_retry("upload", || {
        session
            .apply_auth(http.put(&url))
            .header("Content-Type", "application/octet-stream")
            .body(bytes.clone())
            .send()
    })
    .await?;
    check_status(response.status(), false)?;
    Ok(())
}
