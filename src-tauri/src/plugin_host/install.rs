use super::*;

pub fn plugins_root(app: &AppHandle) -> Result<PathBuf, String> {
    let base = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("无法获取应用数据目录: {e}"))?;
    Ok(base.join("plugins"))
}

pub fn resolve_plugin_file(root: &Path, plugin_id: &str, rel_path: &str) -> Result<PathBuf, String> {
    if !is_valid_plugin_id(plugin_id) {
        return Err("invalid_plugin_id".into());
    }
    if !is_safe_relative_path(rel_path) {
        return Err("invalid_plugin_path".into());
    }
    Ok(root.join(plugin_id).join(rel_path))
}

pub(super) type ManifestCacheEntry = (u64, u128, SourceManifest);

pub(super) fn manifest_cache() -> &'static Mutex<HashMap<PathBuf, ManifestCacheEntry>> {
    static CACHE: OnceLock<Mutex<HashMap<PathBuf, ManifestCacheEntry>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

pub(super) fn manifest_file_stamp(path: &Path) -> Option<(u64, u128)> {
    let meta = fs::metadata(path).ok()?;
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())?;
    (mtime > 0).then_some((meta.len(), mtime))
}

pub(super) fn invalidate_manifest_cache(dir: &Path) {
    if let Ok(mut cache) = manifest_cache().lock() {
        cache.remove(&dir.join("manifest.json"));
    }
}

pub(super) fn read_manifest_from_dir(dir: &Path) -> Result<SourceManifest, String> {
    let path = dir.join("manifest.json");
    if let Some((len, mtime)) = manifest_file_stamp(&path) {
        if let Ok(cache) = manifest_cache().lock() {
            if let Some((cached_len, cached_mtime, cached_manifest)) = cache.get(&path) {
                if *cached_len == len && *cached_mtime == mtime {
                    return Ok(cached_manifest.clone());
                }
            }
        }
    }
    let raw = fs::read_to_string(&path).map_err(|_| "missing_plugin_manifest".to_owned())?;
    let parsed: SourceManifest =
        serde_json::from_str(&raw).map_err(|_| "invalid_plugin_manifest".to_owned())?;
    let validated = validate_manifest(parsed)?;
    if let Some((len, mtime)) = manifest_file_stamp(&path) {
        if let Ok(mut cache) = manifest_cache().lock() {
            if cache.len() >= 128 {
                cache.clear();
            }
            cache.insert(path, (len, mtime, validated.clone()));
        }
    }
    Ok(validated)
}

#[allow(dead_code)]
pub(crate) fn list_plugins_in_root(root: &Path) -> Result<Vec<InstalledPluginInfo>, String> {
    list_plugins_in_root_with_bundled(root, None)
}

pub(super) fn list_plugins_in_root_with_bundled(
    root: &Path,
    bundled_assets: Option<&HashMap<String, Vec<u8>>>,
) -> Result<Vec<InstalledPluginInfo>, String> {
    if !root.exists() {
        return Ok(Vec::new());
    }
    let mut items = Vec::new();
    for entry in fs::read_dir(root).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if !entry.path().is_dir()
            || name == PLUGIN_PREV_ROOT_DIR
            || !is_valid_plugin_id(&name)
            || name.ends_with(".bak")
        {
            continue;
        }
        if let Ok(manifest) = read_manifest_from_dir(&entry.path()) {
            let enabled = is_plugin_enabled_in_root(root, &manifest.id);
            let has_rollback = match bundled_assets {
                Some(map) => is_rollback_snapshot_usable_with_bundled(
                    root,
                    &manifest.id,
                    map.get(&manifest.id).map(Vec::as_slice),
                ),
                None => has_rollback_in_root(root, &manifest.id),
            };
            let icon_data_url = manifest
                .icon
                .as_deref()
                .and_then(|rel| read_icon_data_url_from_dir(&entry.path(), rel).ok());
            let raw_trust_record = read_trust_record_from_dir(&entry.path());
            let trust_record = raw_trust_record
                .as_ref()
                .ok()
                .and_then(|opt| opt.as_ref())
                .filter(|record| {
                    record.schema_version == PLUGIN_TRUST_SCHEMA_VERSION
                        && record.plugin_id == manifest.id
                        && record.version == manifest.version
                        && record.kind == manifest_kind_str(&manifest)
                })
                .cloned();
            #[cfg(not(debug_assertions))]
            let is_stale_dev_record = trust_record
                .as_ref()
                .is_some_and(|record| record.trust_level == TRUST_LEVEL_DEV_WORKSPACE)
                && bundled_default_feature_asset_path(&manifest.id).is_some();
            #[cfg(debug_assertions)]
            let is_stale_dev_record = false;
            let needs_trust_migration = is_feature_manifest(&manifest)
                && (matches!(raw_trust_record, Ok(None)) || is_stale_dev_record);
            let (signature_verification, archive_sha256) = match trust_record {
                Some(record) => (Some(record.signature_verification), Some(record.archive_sha256)),
                None => (None, None),
            };
            items.push(InstalledPluginInfo {
                manifest,
                enabled,
                icon_data_url,
                signature_verification,
                archive_sha256,
                needs_trust_migration,
                has_rollback,
            });
        }
    }
    items.sort_by(|a, b| a.manifest.id.cmp(&b.manifest.id));
    Ok(items)
}

#[tauri::command]
pub async fn plugin_list(app: AppHandle) -> Result<Vec<InstalledPluginInfo>, String> {
    let root = plugins_root(&app)?;
    let bundled_assets: HashMap<String, Vec<u8>> = BUNDLED_DEFAULT_FEATURE_ASSETS
        .iter()
        .filter_map(|(id, _)| {
            read_bundled_default_asset_bytes(&app, id).map(|bytes| ((*id).to_owned(), bytes))
        })
        .collect();
    tauri::async_runtime::spawn_blocking(move || {
        list_plugins_in_root_with_bundled(&root, Some(&bundled_assets))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn plugin_set_enabled(
    app: AppHandle,
    plugin_id: String,
    enabled: bool,
) -> Result<bool, String> {
    if !enabled {
        crate::plugin_secrets::close_plugin_login_window(&app, &plugin_id);
    }
    let root = plugins_root(&app)?;
    set_plugin_enabled_in_root(&root, &plugin_id, enabled)
}

pub(super) fn is_feature_manifest(manifest: &SourceManifest) -> bool {
    manifest.kind.as_deref() == Some("feature")
}

pub(super) fn is_resource_manifest(manifest: &SourceManifest) -> bool {
    manifest.kind.as_deref() == Some("resource")
}

pub(super) fn manifest_kind_str(manifest: &SourceManifest) -> &'static str {
    match manifest.kind.as_deref() {
        Some("feature") => "feature",
        Some("resource") => "resource",
        _ => "source",
    }
}

pub(super) fn is_official_namespace(plugin_id: &str) -> bool {
    plugin_id.starts_with("plip.")
}

pub(super) fn is_reserved_plugin_archive_path(rel: &str) -> bool {
    Path::new(rel).components().any(|component| match component {
        Component::Normal(part) => {
            let lower = part.to_string_lossy().to_ascii_lowercase();
            lower == PLUGIN_TRUST_RECORD_FILE
                || lower == PLUGIN_PREV_ROOT_DIR
                || lower.starts_with(".plip-")
        }
        _ => true,
    })
}

pub(super) fn read_trust_record_from_dir(dir: &Path) -> Result<Option<InstalledPluginTrustRecord>, String> {
    let path = dir.join(PLUGIN_TRUST_RECORD_FILE);
    match fs::read_to_string(&path) {
        Ok(raw) => serde_json::from_str::<InstalledPluginTrustRecord>(&raw)
            .map(Some)
            .map_err(|_| "plugin_integrity_mismatch".to_owned()),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(_) => Err("plugin_integrity_mismatch".to_owned()),
    }
}

#[derive(Clone, Debug)]
pub(super) struct PluginInstallTrustInput {
    pub(super) trust_level: String,
    pub(super) signature_verification: PluginSignatureVerification,
    pub(super) signature: Option<PluginSignatureSpec>,
}

impl PluginInstallTrustInput {
    #[cfg(test)]
    pub(super) fn unverified() -> Self {
        Self {
            trust_level: TRUST_LEVEL_UNVERIFIED.to_owned(),
            signature_verification: PluginSignatureVerification {
                status: TRUST_LEVEL_UNVERIFIED.to_owned(),
                key_id: None,
                publisher: None,
                public_key_fingerprint: None,
            },
            signature: None,
        }
    }
}

pub(super) fn enforce_feature_trust_policy(
    manifest: &SourceManifest,
    trust_level: &str,
) -> Result<(), String> {
    if !is_feature_manifest(manifest) {
        return Ok(());
    }
    match trust_level {
        TRUST_LEVEL_BUNDLED_OFFICIAL | TRUST_LEVEL_VERIFIED_OFFICIAL => Ok(()),
        TRUST_LEVEL_VERIFIED_TRUSTED_PUBLISHER => {
            if is_official_namespace(&manifest.id) {
                return Err("untrusted_feature_publisher".into());
            }
            Ok(())
        }
        #[cfg(debug_assertions)]
        TRUST_LEVEL_DEV_WORKSPACE => Ok(()),
        #[cfg(not(debug_assertions))]
        TRUST_LEVEL_DEV_WORKSPACE if bundled_default_feature_asset_path(&manifest.id).is_some() => {
            Err("untrusted_feature_plugin".into())
        }
        TRUST_LEVEL_UNVERIFIED => Err("feature_signature_required".into()),
        _ => Err("untrusted_feature_publisher".into()),
    }
}

pub(super) fn check_publisher_continuity(
    existing: &InstalledPluginTrustRecord,
    incoming_trust_level: &str,
    incoming_verification: &PluginSignatureVerification,
) -> Result<(), String> {
    match existing.trust_level.as_str() {
        TRUST_LEVEL_VERIFIED_OFFICIAL | TRUST_LEVEL_BUNDLED_OFFICIAL => {
            let allowed = matches!(
                incoming_trust_level,
                TRUST_LEVEL_VERIFIED_OFFICIAL | TRUST_LEVEL_BUNDLED_OFFICIAL
            );
            #[cfg(debug_assertions)]
            let allowed = allowed || incoming_trust_level == TRUST_LEVEL_DEV_WORKSPACE;
            if !allowed {
                return Err("publisher_mismatch".into());
            }
            Ok(())
        }
        TRUST_LEVEL_VERIFIED_TRUSTED_PUBLISHER => {
            if matches!(
                incoming_trust_level,
                TRUST_LEVEL_VERIFIED_OFFICIAL | TRUST_LEVEL_BUNDLED_OFFICIAL
            ) {
                return Ok(());
            }
            if incoming_trust_level == TRUST_LEVEL_VERIFIED_TRUSTED_PUBLISHER
                && existing.signature_verification.public_key_fingerprint.is_some()
                && existing.signature_verification.public_key_fingerprint
                    == incoming_verification.public_key_fingerprint
            {
                return Ok(());
            }
            Err("publisher_mismatch".into())
        }
        TRUST_LEVEL_VERIFIED_PUBLISHER => {
            if matches!(
                incoming_trust_level,
                TRUST_LEVEL_VERIFIED_OFFICIAL
                    | TRUST_LEVEL_BUNDLED_OFFICIAL
                    | TRUST_LEVEL_VERIFIED_TRUSTED_PUBLISHER
            ) {
                return Ok(());
            }
            if incoming_trust_level == TRUST_LEVEL_VERIFIED_PUBLISHER
                && existing.signature_verification.public_key_fingerprint.is_some()
                && existing.signature_verification.public_key_fingerprint
                    == incoming_verification.public_key_fingerprint
            {
                return Ok(());
            }
            Err("publisher_mismatch".into())
        }
        _ => Ok(()),
    }
}

pub(super) fn preserve_rollback_snapshot(root: &Path, plugin_id: &str, replaced: &Path) {
    if !replaced.is_dir() {
        if replaced.exists() {
            let _ = fs::remove_file(replaced);
        }
        return;
    }
    let prev_root = root.join(PLUGIN_PREV_ROOT_DIR);
    if fs::create_dir_all(&prev_root).is_err() {
        let _ = fs::remove_dir_all(replaced);
        return;
    }
    let prev_dest = prev_root.join(plugin_id);
    let old_prev = root.join(format!(".staging-prev-old-{}", uuid::Uuid::new_v4()));
    let prev_existed = prev_dest.exists();
    if prev_existed && fs::rename(&prev_dest, &old_prev).is_err() {
        let removed = if prev_dest.is_dir() {
            fs::remove_dir_all(&prev_dest)
        } else {
            fs::remove_file(&prev_dest)
        };
        if removed.is_err() {
            let _ = fs::remove_dir_all(replaced);
            return;
        }
    }
    if fs::rename(replaced, &prev_dest).is_err() {
        if prev_existed && old_prev.exists() {
            let _ = fs::rename(&old_prev, &prev_dest);
        }
        if replaced.exists() {
            let _ = fs::remove_dir_all(replaced);
        }
        return;
    }
    invalidate_manifest_cache(&prev_dest);
    if old_prev.exists() {
        if old_prev.is_dir() {
            let _ = fs::remove_dir_all(&old_prev);
        } else {
            let _ = fs::remove_file(&old_prev);
        }
    }
}

pub(super) fn install_zip_into_root_with_trust(
    root: &Path,
    bytes: Vec<u8>,
    expected: Option<(&str, &str)>,
    compat: Option<(&str, &str)>,
    trust: &PluginInstallTrustInput,
) -> Result<SourceManifest, String> {
    if bytes.is_empty() || bytes.len() > MAX_PLUGIN_ARCHIVE_BYTES {
        return Err("invalid_plugin_archive_size".into());
    }
    let archive_sha256 = sha256_hex(&bytes);
    let _lifecycle_guard = LIFECYCLE_LOCK
        .lock()
        .map_err(|_| "lifecycle_lock_error".to_owned())?;
    fs::create_dir_all(root).map_err(|e| e.to_string())?;

    let mut archive = zip::ZipArchive::new(Cursor::new(bytes))
        .map_err(|_| "invalid_plugin_archive".to_owned())?;
    if archive.is_empty() || archive.len() > MAX_PLUGIN_FILES {
        return Err("invalid_plugin_archive_entries".into());
    }

    let staging = root.join(format!(".staging-{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(&staging).map_err(|e| e.to_string())?;
    let result = (|| -> Result<SourceManifest, String> {
        let mut total_unpacked: u64 = 0;
        let mut seen_lower: HashSet<String> = HashSet::new();
        let mut exact_names: HashSet<String> = HashSet::new();
        let mut file_digests: BTreeMap<String, String> = BTreeMap::new();
        for index in 0..archive.len() {
            let mut file = archive
                .by_index(index)
                .map_err(|_| "invalid_plugin_archive".to_owned())?;
            if file.is_symlink()
                || file
                    .unix_mode()
                    .is_some_and(|m| (m & 0o170000) == 0o120000)
            {
                return Err("invalid_plugin_archive".into());
            }
            if file.is_dir() {
                continue;
            }
            let name = file
                .name()
                .map_err(|_| "invalid_plugin_path".to_owned())?
                .into_owned();
            if !is_safe_relative_path(&name) || is_reserved_plugin_archive_path(&name) {
                return Err("invalid_plugin_path".into());
            }
            if !seen_lower.insert(name.to_ascii_lowercase()) {
                return Err("duplicate_plugin_path".into());
            }
            let target = staging.join(&name);
            if let Some(parent) = target.parent() {
                fs::create_dir_all(parent).map_err(|e| e.to_string())?;
            }
            let remaining = MAX_PLUGIN_UNPACKED_BYTES
                .saturating_sub(total_unpacked)
                .saturating_add(1);
            let mut buf = Vec::new();
            (&mut file)
                .take(remaining)
                .read_to_end(&mut buf)
                .map_err(|e| e.to_string())?;
            let written = buf.len() as u64;
            total_unpacked = total_unpacked.saturating_add(written);
            if total_unpacked > MAX_PLUGIN_UNPACKED_BYTES {
                return Err("plugin_archive_too_large".into());
            }
            fs::write(&target, &buf).map_err(|e| e.to_string())?;
            file_digests.insert(name.clone(), sha256_hex(&buf));
            exact_names.insert(name);
        }
        if !exact_names.contains("manifest.json") {
            return Err("missing_plugin_manifest".into());
        }
        let manifest = read_manifest_from_dir(&staging)?;
        enforce_feature_trust_policy(&manifest, &trust.trust_level)?;
        if let Some((expected_id, expected_version)) = expected {
            if manifest.id != expected_id || manifest.version != expected_version {
                return Err("staged_plugin_mismatch".into());
            }
        }
        if let Some((app_version, platform)) = compat {
            check_manifest_compatibility(&manifest, app_version, platform)?;
        }
        if is_resource_manifest(&manifest) {
            for name in &exact_names {
                if !is_allowed_resource_pack_file_path(name) {
                    return Err("resource_pack_forbidden_file".into());
                }
            }
            for rel_path in declared_resource_paths(&manifest) {
                if !exact_names.contains(rel_path) {
                    return Err("missing_resource_file".into());
                }
                read_and_validate_resource_json_file(&staging.join(rel_path))?;
            }
            for name in &exact_names {
                let lower = name.to_ascii_lowercase();
                if lower.ends_with(".json") && name != "manifest.json" {
                    read_and_validate_resource_json_file(&staging.join(name))?;
                } else if lower.ends_with(".svg") && manifest.icon.as_deref() != Some(name.as_str()) {
                    let bytes =
                        fs::read(staging.join(name)).map_err(|_| "resource_pack_forbidden_file".to_owned())?;
                    let text = std::str::from_utf8(&bytes)
                        .map_err(|_| "resource_pack_forbidden_file".to_owned())?;
                    if !is_safe_svg_markup(text) {
                        return Err("resource_pack_forbidden_file".into());
                    }
                }
            }
        } else {
            if !exact_names.contains(&manifest.entry) {
                return Err("missing_plugin_entry".into());
            }
            read_and_validate_entry_file(&staging.join(&manifest.entry))?;
        }
        if let Some(ref icon_rel) = manifest.icon {
            if !exact_names.contains(icon_rel) {
                return Err("missing_plugin_icon".into());
            }
            read_icon_data_url_from_dir(&staging, icon_rel)?;
        }

        let dest = root.join(&manifest.id);
        let mut existing_trust_record: Option<InstalledPluginTrustRecord> = None;
        if dest.is_dir() {
            if let Some(existing_trust) = read_trust_record_from_dir(&dest)? {
                check_publisher_continuity(
                    &existing_trust,
                    &trust.trust_level,
                    &trust.signature_verification,
                )?;
                existing_trust_record = Some(existing_trust);
            } else if let Ok(existing_manifest) = read_manifest_from_dir(&dest) {
                if is_feature_manifest(&existing_manifest)
                    && is_official_namespace(&existing_manifest.id)
                {
                    let allowed = matches!(
                        trust.trust_level.as_str(),
                        TRUST_LEVEL_BUNDLED_OFFICIAL | TRUST_LEVEL_VERIFIED_OFFICIAL
                    );
                    #[cfg(debug_assertions)]
                    let allowed = allowed || trust.trust_level == TRUST_LEVEL_DEV_WORKSPACE;
                    if !allowed {
                        return Err("publisher_mismatch".into());
                    }
                }
            }
        }
        let same_archive_reinstall = existing_trust_record.as_ref().is_some_and(|existing| {
            existing.version == manifest.version && existing.archive_sha256 == archive_sha256
        });
        let superseded_bundled_official = trust.trust_level == TRUST_LEVEL_BUNDLED_OFFICIAL
            && existing_trust_record
                .as_ref()
                .is_none_or(|existing| existing.trust_level == TRUST_LEVEL_BUNDLED_OFFICIAL);

        let manifest_sha256 = file_digests
            .get("manifest.json")
            .cloned()
            .ok_or_else(|| "missing_plugin_manifest".to_owned())?;
        let entry_sha256 = if is_resource_manifest(&manifest) {
            String::new()
        } else {
            file_digests
                .get(&manifest.entry)
                .cloned()
                .ok_or_else(|| "missing_plugin_entry".to_owned())?
        };
        let trust_record = InstalledPluginTrustRecord {
            schema_version: PLUGIN_TRUST_SCHEMA_VERSION,
            plugin_id: manifest.id.clone(),
            kind: manifest_kind_str(&manifest).to_owned(),
            version: manifest.version.clone(),
            archive_sha256,
            manifest_sha256,
            entry_path: if is_resource_manifest(&manifest) {
                String::new()
            } else {
                manifest.entry.clone()
            },
            entry_sha256,
            file_digests,
            trust_level: trust.trust_level.clone(),
            signature_verification: trust.signature_verification.clone(),
            signature: trust.signature.clone(),
            capabilities: manifest.capabilities.clone(),
        };
        let trust_json = serde_json::to_vec_pretty(&trust_record)
            .map_err(|_| "plugin_integrity_mismatch".to_owned())?;
        fs::write(staging.join(PLUGIN_TRUST_RECORD_FILE), trust_json)
            .map_err(|e| e.to_string())?;

        let legacy_backup = root.join(format!("{}.bak", manifest.id));
        if legacy_backup.exists() {
            let _ = fs::remove_dir_all(&legacy_backup);
        }
        let replaced = root.join(format!(".staging-replace-{}", uuid::Uuid::new_v4()));
        let existed = dest.exists();
        if existed {
            fs::rename(&dest, &replaced).map_err(|e| e.to_string())?;
        }
        if let Err(err) = fs::rename(&staging, &dest) {
            if existed && replaced.exists() {
                let _ = fs::rename(&replaced, &dest);
            }
            return Err(err.to_string());
        }
        if existed && replaced.exists() {
            if same_archive_reinstall {
                let _ = fs::remove_dir_all(&replaced);
            } else if superseded_bundled_official {
                let _ = fs::remove_dir_all(&replaced);
                remove_rollback_snapshot(root, &manifest.id);
            } else {
                preserve_rollback_snapshot(root, &manifest.id, &replaced);
            }
        }
        if !existed {
            let _ = fs::remove_file(disabled_marker_path(root, &manifest.id));
            remove_rollback_snapshot(root, &manifest.id);
        }
        invalidate_manifest_cache(&dest);
        Ok(manifest)
    })();
    if result.is_err() && staging.exists() {
        let _ = fs::remove_dir_all(&staging);
    }
    result
}

#[cfg(test)]
pub(super) fn install_zip_into_root(root: &Path, bytes: Vec<u8>) -> Result<SourceManifest, String> {
    install_zip_into_root_with_trust(root, bytes, None, None, &PluginInstallTrustInput::unverified())
}

pub(super) fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut hex = String::with_capacity(64);
    for byte in digest {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    hex
}

pub(super) fn inspect_zip_manifest(bytes: &[u8]) -> Result<(SourceManifest, String, Option<String>), String> {
    if bytes.is_empty() || bytes.len() > MAX_PLUGIN_ARCHIVE_BYTES {
        return Err("invalid_plugin_archive_size".into());
    }
    let mut archive = zip::ZipArchive::new(Cursor::new(bytes))
        .map_err(|_| "invalid_plugin_archive".to_owned())?;
    if archive.is_empty() || archive.len() > MAX_PLUGIN_FILES {
        return Err("invalid_plugin_archive_entries".into());
    }
    let mut total_unpacked: u64 = 0;
    let mut manifest_raw: Option<String> = None;
    let mut seen_lower: HashSet<String> = HashSet::new();
    let mut file_sizes: HashMap<String, u64> = HashMap::new();
    for index in 0..archive.len() {
        let mut file = archive
            .by_index(index)
            .map_err(|_| "invalid_plugin_archive".to_owned())?;
        if file.is_symlink()
            || file
                .unix_mode()
                .is_some_and(|m| (m & 0o170000) == 0o120000)
        {
            return Err("invalid_plugin_archive".into());
        }
        if file.is_dir() {
            continue;
        }
        let name = file
            .name()
            .map_err(|_| "invalid_plugin_path".to_owned())?
            .into_owned();
        if !is_safe_relative_path(&name) || is_reserved_plugin_archive_path(&name) {
            return Err("invalid_plugin_path".into());
        }
        if !seen_lower.insert(name.to_ascii_lowercase()) {
            return Err("duplicate_plugin_path".into());
        }
        let remaining = MAX_PLUGIN_UNPACKED_BYTES
            .saturating_sub(total_unpacked)
            .saturating_add(1);
        let mut limited = (&mut file).take(remaining);
        let actual_size = if name == "manifest.json" {
            let mut buf = Vec::new();
            limited
                .read_to_end(&mut buf)
                .map_err(|_| "invalid_plugin_archive".to_owned())?;
            if buf.len() > 256 * 1024 {
                return Err("invalid_plugin_manifest".into());
            }
            let len = buf.len() as u64;
            manifest_raw = Some(
                String::from_utf8(buf).map_err(|_| "invalid_plugin_manifest".to_owned())?,
            );
            len
        } else {
            io::copy(&mut limited, &mut io::sink())
                .map_err(|_| "invalid_plugin_archive".to_owned())?
        };
        total_unpacked = total_unpacked.saturating_add(actual_size);
        if total_unpacked > MAX_PLUGIN_UNPACKED_BYTES {
            return Err("plugin_archive_too_large".into());
        }
        file_sizes.insert(name, actual_size);
    }
    let raw = manifest_raw.ok_or_else(|| "missing_plugin_manifest".to_owned())?;
    let parsed: SourceManifest =
        serde_json::from_str(&raw).map_err(|_| "invalid_plugin_manifest".to_owned())?;
    let manifest = validate_manifest(parsed)?;
    if is_resource_manifest(&manifest) {
        for name in file_sizes.keys() {
            if !is_allowed_resource_pack_file_path(name) {
                return Err("resource_pack_forbidden_file".into());
            }
        }
        let mut validated_json_files: HashSet<&str> = HashSet::new();
        validated_json_files.insert("manifest.json");
        for rel_path in declared_resource_paths(&manifest) {
            let Some(&res_size) = file_sizes.get(rel_path) else {
                return Err("missing_resource_file".into());
            };
            if res_size == 0 || res_size as usize > MAX_PLUGIN_ENTRY_BYTES {
                return Err("invalid_resource_file".into());
            }
            let mut res_file = archive
                .by_name(rel_path)
                .map_err(|_| "missing_resource_file".to_owned())?;
            let mut res_buf = Vec::with_capacity(res_size as usize);
            (&mut res_file)
                .take((MAX_PLUGIN_ENTRY_BYTES as u64).saturating_add(1))
                .read_to_end(&mut res_buf)
                .map_err(|_| "invalid_resource_file".to_owned())?;
            validate_resource_json_bytes(&res_buf)?;
            validated_json_files.insert(rel_path);
        }
        for (name, &size) in &file_sizes {
            let lower = name.to_ascii_lowercase();
            if lower.ends_with(".json") && !validated_json_files.contains(name.as_str()) {
                if size == 0 || size as usize > MAX_PLUGIN_ENTRY_BYTES {
                    return Err("invalid_resource_file".into());
                }
                let mut json_file = archive
                    .by_name(name)
                    .map_err(|_| "invalid_resource_file".to_owned())?;
                let mut json_buf = Vec::with_capacity(size as usize);
                (&mut json_file)
                    .take((MAX_PLUGIN_ENTRY_BYTES as u64).saturating_add(1))
                    .read_to_end(&mut json_buf)
                    .map_err(|_| "invalid_resource_file".to_owned())?;
                validate_resource_json_bytes(&json_buf)?;
            } else if lower.ends_with(".svg") && manifest.icon.as_deref() != Some(name.as_str()) {
                if size == 0 || size as usize > MAX_PLUGIN_ICON_BYTES {
                    return Err("resource_pack_forbidden_file".into());
                }
                let mut svg_file = archive
                    .by_name(name)
                    .map_err(|_| "resource_pack_forbidden_file".to_owned())?;
                let mut svg_buf = Vec::with_capacity(size as usize);
                (&mut svg_file)
                    .take((MAX_PLUGIN_ICON_BYTES as u64).saturating_add(1))
                    .read_to_end(&mut svg_buf)
                    .map_err(|_| "resource_pack_forbidden_file".to_owned())?;
                let svg_text = std::str::from_utf8(&svg_buf)
                    .map_err(|_| "resource_pack_forbidden_file".to_owned())?;
                if !is_safe_svg_markup(svg_text) {
                    return Err("resource_pack_forbidden_file".into());
                }
            }
        }
    } else {
        let Some(&entry_size) = file_sizes.get(&manifest.entry) else {
            return Err("missing_plugin_entry".into());
        };
        if entry_size as usize > MAX_PLUGIN_ENTRY_BYTES {
            return Err("invalid_plugin_entry".into());
        }
        {
            let mut entry_file = archive
                .by_name(&manifest.entry)
                .map_err(|_| "missing_plugin_entry".to_owned())?;
            let mut entry_buf = Vec::with_capacity(entry_size as usize);
            (&mut entry_file)
                .take((MAX_PLUGIN_ENTRY_BYTES as u64).saturating_add(1))
                .read_to_end(&mut entry_buf)
                .map_err(|_| "invalid_plugin_entry".to_owned())?;
            if entry_buf.len() > MAX_PLUGIN_ENTRY_BYTES {
                return Err("invalid_plugin_entry".into());
            }
            let entry_source =
                String::from_utf8(entry_buf).map_err(|_| "invalid_plugin_entry".to_owned())?;
            validate_entry_source(&entry_source)?;
        }
    }
    let icon_data_url = if let Some(ref icon_rel) = manifest.icon {
        let Some(&icon_size) = file_sizes.get(icon_rel) else {
            return Err("missing_plugin_icon".into());
        };
        if icon_size as usize > MAX_PLUGIN_ICON_BYTES {
            return Err("invalid_plugin_icon".into());
        }
        let mut icon_file = archive
            .by_name(icon_rel)
            .map_err(|_| "missing_plugin_icon".to_owned())?;
        let mut icon_buf = Vec::with_capacity(icon_size as usize);
        (&mut icon_file)
            .take((MAX_PLUGIN_ICON_BYTES as u64).saturating_add(1))
            .read_to_end(&mut icon_buf)
            .map_err(|_| "invalid_plugin_icon".to_owned())?;
        Some(encode_plugin_icon_data_url(icon_rel, &icon_buf)?)
    } else {
        None
    };
    Ok((manifest, sha256_hex(bytes), icon_data_url))
}

