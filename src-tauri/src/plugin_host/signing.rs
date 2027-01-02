use super::*;

pub(crate) fn is_safe_public_https_url(target: &Url) -> bool {
    if target.scheme() != "https" || !target.username().is_empty() || target.password().is_some() {
        return false;
    }
    let Some(host) = target.host_str() else {
        return false;
    };
    !is_blocked_hostname(host)
}

pub(super) struct TrustedOfficialKey<'a> {
    pub(super) key_id: &'a str,
    pub(super) publisher: &'a str,
    pub(super) public_key_b64: &'a str,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct TrustedPublisherKey {
    pub(super) key_id: String,
    pub(super) publisher: Option<String>,
    pub(super) public_key_b64: String,
}

pub(super) const BUILTIN_OFFICIAL_PLUGIN_SIGNING_KEYS: &[TrustedOfficialKey<'static>] = &[
    TrustedOfficialKey {
        key_id: "plip-official-2026",
        publisher: "Plip Official",
        public_key_b64: "spNgKyioONYAzs/hd+FerJH7SLfSvN1hJ7OSR7seXMU=",
    },
];

/// Compile-time pinned official Ed25519 plugin signing public keys.
/// Includes the built-in official Plip release key (`plip-official-2026`) so local
/// desktop/iOS builds and CI releases verify signed official packages consistently.
/// Optional `PLIP_OFFICIAL_PLUGIN_SIGNING_KEY_ID` + `PLIP_OFFICIAL_PLUGIN_SIGNING_PUBKEY`
/// env vars can prepend or rotate a key at compile time.
pub(super) fn pinned_official_keys() -> Vec<TrustedOfficialKey<'static>> {
    let mut keys = Vec::with_capacity(BUILTIN_OFFICIAL_PLUGIN_SIGNING_KEYS.len() + 1);
    let mut env_key_id: Option<&'static str> = None;
    if let (Some(key_id), Some(pub_b64)) = (
        option_env!("PLIP_OFFICIAL_PLUGIN_SIGNING_KEY_ID"),
        option_env!("PLIP_OFFICIAL_PLUGIN_SIGNING_PUBKEY"),
    ) {
        let key_id = key_id.trim();
        let pub_b64 = pub_b64.trim();
        if !key_id.is_empty() && !pub_b64.is_empty() {
            env_key_id = Some(key_id);
            keys.push(TrustedOfficialKey {
                key_id,
                publisher: "Plip Official",
                public_key_b64: pub_b64,
            });
        }
    }
    for builtin in BUILTIN_OFFICIAL_PLUGIN_SIGNING_KEYS {
        if env_key_id != Some(builtin.key_id) {
            keys.push(TrustedOfficialKey {
                key_id: builtin.key_id,
                publisher: builtin.publisher,
                public_key_b64: builtin.public_key_b64,
            });
        }
    }
    keys
}

/// Parse optional compile-time trusted third-party feature publisher keys.
/// Entry format (comma, semicolon, or newline separated):
/// `keyId=base64RawEd25519PubKey` or `keyId:Publisher Name=base64RawEd25519PubKey`.
pub(super) fn parse_trusted_publisher_keys(raw: &str) -> Vec<TrustedPublisherKey> {
    let mut out = Vec::new();
    let mut seen_ids = HashSet::new();
    for entry in raw.split([',', ';', '\n']) {
        let trimmed = entry.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Some((lhs, pub_raw)) = trimmed.split_once('=') else {
            continue;
        };
        let (key_id_raw, publisher_raw) = match lhs.split_once(':') {
            Some((k, p)) => (k.trim(), Some(p.trim()).filter(|s| !s.is_empty())),
            None => (lhs.trim(), None),
        };
        let pub_b64 = pub_raw.trim();
        if !is_valid_signature_key_id(key_id_raw) || !seen_ids.insert(key_id_raw.to_owned()) {
            continue;
        }
        let Ok(decoded) = STANDARD.decode(pub_b64) else {
            continue;
        };
        if decoded.len() != 32 {
            continue;
        }
        out.push(TrustedPublisherKey {
            key_id: key_id_raw.to_owned(),
            publisher: publisher_raw.map(str::to_owned),
            public_key_b64: pub_b64.to_owned(),
        });
    }
    out
}

pub(super) fn explicitly_trusted_publisher_keys() -> Vec<TrustedPublisherKey> {
    option_env!("PLIP_TRUSTED_FEATURE_PUBLISHER_KEYS")
        .map(parse_trusted_publisher_keys)
        .unwrap_or_default()
}

pub(super) fn is_valid_signature_key_id(key_id: &str) -> bool {
    let bytes = key_id.as_bytes();
    if bytes.is_empty() || bytes.len() > 64 {
        return false;
    }
    if !bytes[0].is_ascii_alphanumeric() {
        return false;
    }
    bytes
        .iter()
        .all(|&b| b.is_ascii_alphanumeric() || b == b'.' || b == b'_' || b == b'-')
}

pub(super) fn build_plugin_signing_payload(plugin_id: &str, version: &str, sha256: &str) -> Vec<u8> {
    format!(
        "plip-plugin-v1\n{}\n{}\n{}",
        plugin_id.trim(),
        version.trim(),
        sha256.trim().to_ascii_lowercase()
    )
    .into_bytes()
}

pub(super) fn verify_ed25519_with_b64_key(
    pub_b64: &str,
    payload: &[u8],
    sig_bytes: &[u8],
) -> Result<String, String> {
    let pub_bytes = STANDARD
        .decode(pub_b64.trim())
        .map_err(|_| "invalid_signature".to_owned())?;
    if pub_bytes.len() != 32 {
        return Err("invalid_signature".into());
    }
    UnparsedPublicKey::new(&signature::ED25519, &pub_bytes)
        .verify(payload, sig_bytes)
        .map_err(|_| "invalid_signature".to_owned())?;
    Ok(sha256_hex(&pub_bytes))
}

pub(super) fn verify_plugin_signature_with_trust_stores(
    plugin_id: &str,
    version: &str,
    sha256: &str,
    spec: Option<&PluginSignatureSpec>,
    official_keys: &[TrustedOfficialKey<'_>],
    trusted_publisher_keys: &[TrustedPublisherKey],
) -> Result<(PluginSignatureVerification, &'static str), String> {
    let Some(spec) = spec else {
        return Ok((
            PluginSignatureVerification {
                status: TRUST_LEVEL_UNVERIFIED.to_owned(),
                key_id: None,
                publisher: None,
                public_key_fingerprint: None,
            },
            TRUST_LEVEL_UNVERIFIED,
        ));
    };

    if spec.algorithm.trim() != "ed25519" {
        return Err("invalid_signature".into());
    }
    let key_id = spec.key_id.trim();
    if !is_valid_signature_key_id(key_id) {
        return Err("invalid_signature".into());
    }
    let sig_bytes = STANDARD
        .decode(spec.value.trim())
        .map_err(|_| "invalid_signature".to_owned())?;
    if sig_bytes.len() != 64 {
        return Err("invalid_signature".into());
    }

    let payload = build_plugin_signing_payload(plugin_id, version, sha256);

    // Pinned official key takes absolute precedence: never allow a registry-provided
    // public key to override a pinned official keyId.
    if let Some(pinned) = official_keys.iter().find(|k| k.key_id == key_id) {
        let fingerprint = verify_ed25519_with_b64_key(pinned.public_key_b64, &payload, &sig_bytes)?;
        return Ok((
            PluginSignatureVerification {
                status: TRUST_LEVEL_VERIFIED_OFFICIAL.to_owned(),
                key_id: Some(key_id.to_owned()),
                publisher: Some(pinned.publisher.to_owned()),
                public_key_fingerprint: Some(fingerprint),
            },
            TRUST_LEVEL_VERIFIED_OFFICIAL,
        ));
    }

    // Explicitly trusted publisher keys also cannot be overridden by a registry-supplied key.
    if let Some(trusted) = trusted_publisher_keys.iter().find(|k| k.key_id == key_id) {
        let fingerprint =
            verify_ed25519_with_b64_key(&trusted.public_key_b64, &payload, &sig_bytes)?;
        return Ok((
            PluginSignatureVerification {
                status: TRUST_LEVEL_VERIFIED_PUBLISHER.to_owned(),
                key_id: Some(key_id.to_owned()),
                publisher: trusted.publisher.clone(),
                public_key_fingerprint: Some(fingerprint),
            },
            TRUST_LEVEL_VERIFIED_TRUSTED_PUBLISHER,
        ));
    }

    let Some(pub_b64) = spec.public_key.as_deref().map(str::trim).filter(|s| !s.is_empty()) else {
        return Err("invalid_signature".into());
    };
    let fingerprint = verify_ed25519_with_b64_key(pub_b64, &payload, &sig_bytes)?;

    Ok((
        PluginSignatureVerification {
            status: TRUST_LEVEL_VERIFIED_PUBLISHER.to_owned(),
            key_id: Some(key_id.to_owned()),
            publisher: None,
            public_key_fingerprint: Some(fingerprint),
        },
        TRUST_LEVEL_VERIFIED_PUBLISHER,
    ))
}

#[cfg(test)]
pub(super) fn verify_plugin_signature_with_keys(
    plugin_id: &str,
    version: &str,
    sha256: &str,
    spec: Option<&PluginSignatureSpec>,
    official_keys: &[TrustedOfficialKey<'_>],
) -> Result<PluginSignatureVerification, String> {
    verify_plugin_signature_with_trust_stores(plugin_id, version, sha256, spec, official_keys, &[])
        .map(|(verification, _)| verification)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum PluginStageOrigin {
    RemoteUrl,
    LocalArchive,
    BundledDefault,
    #[cfg(debug_assertions)]
    DevWorkspace,
}

pub(super) fn bundled_default_feature_asset_path(plugin_id: &str) -> Option<&'static str> {
    BUNDLED_DEFAULT_FEATURE_ASSETS
        .iter()
        .find(|(id, _)| *id == plugin_id)
        .map(|(_, path)| *path)
}

pub(super) fn read_bundled_default_asset_bytes(app: &AppHandle, plugin_id: &str) -> Option<Vec<u8>> {
    let asset_path = bundled_default_feature_asset_path(plugin_id)?;
    app.asset_resolver()
        .get(asset_path.to_owned())
        .map(|asset| asset.bytes)
}

pub(super) fn extract_archive_file_digests(bytes: &[u8]) -> Result<(SourceManifest, BTreeMap<String, String>), String> {
    let (manifest, _, _) = inspect_zip_manifest(bytes)?;
    let mut archive = zip::ZipArchive::new(Cursor::new(bytes))
        .map_err(|_| "invalid_plugin_archive".to_owned())?;
    let mut digests = BTreeMap::new();
    for index in 0..archive.len() {
        let mut file = archive
            .by_index(index)
            .map_err(|_| "invalid_plugin_archive".to_owned())?;
        if file.is_dir() {
            continue;
        }
        let name = file
            .name()
            .map_err(|_| "invalid_plugin_path".to_owned())?
            .into_owned();
        let mut buf = Vec::new();
        (&mut file)
            .take(MAX_PLUGIN_UNPACKED_BYTES.saturating_add(1))
            .read_to_end(&mut buf)
            .map_err(|_| "invalid_plugin_archive".to_owned())?;
        digests.insert(name, sha256_hex(&buf));
    }
    Ok((manifest, digests))
}

#[cfg(debug_assertions)]
pub(super) fn matches_dev_workspace_file_digests(
    plugin_id: &str,
    entry_path: &str,
    file_digests: &BTreeMap<String, String>,
) -> bool {
    let folder = match plugin_id {
        "plip.notes" => "notes",
        "plip.ai" => "ai",
        _ => return false,
    };
    let Some(source_dir) = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .map(|root| root.join("src").join("plugins").join(folder).join("source-package"))
    else {
        return false;
    };
    if !source_dir.is_dir() {
        return false;
    }
    for key in ["manifest.json", entry_path] {
        let Ok(disk_bytes) = fs::read(source_dir.join(key)) else {
            return false;
        };
        if file_digests.get(key).map(String::as_str) != Some(sha256_hex(&disk_bytes).as_str()) {
            return false;
        }
    }
    true
}

#[cfg(debug_assertions)]
pub(super) fn matches_dev_workspace_default_feature_archive(plugin_id: &str, bytes: &[u8]) -> bool {
    let Ok((manifest, digests)) = extract_archive_file_digests(bytes) else {
        return false;
    };
    if manifest.id != plugin_id || !is_feature_manifest(&manifest) {
        return false;
    }
    matches_dev_workspace_file_digests(plugin_id, manifest.entry.as_str(), &digests)
}

pub(super) fn matches_bundled_default_feature_archive(app: &AppHandle, bytes: &[u8]) -> bool {
    let Ok((manifest, archive_sha256, _)) = inspect_zip_manifest(bytes) else {
        return false;
    };
    if !is_feature_manifest(&manifest) {
        return false;
    }
    let Some(asset_bytes) = read_bundled_default_asset_bytes(app, &manifest.id) else {
        return false;
    };
    sha256_hex(&asset_bytes) == archive_sha256
}

pub(super) fn resolve_unsigned_zip_stage_origin(
    app: &AppHandle,
    bytes: &[u8],
    fallback: PluginStageOrigin,
) -> PluginStageOrigin {
    if matches_bundled_default_feature_archive(app, bytes) {
        return PluginStageOrigin::BundledDefault;
    }
    #[cfg(debug_assertions)]
    {
        if let Ok((manifest, _, _)) = inspect_zip_manifest(bytes) {
            if is_feature_manifest(&manifest)
                && matches_dev_workspace_default_feature_archive(&manifest.id, bytes)
            {
                return PluginStageOrigin::DevWorkspace;
            }
        }
    }
    fallback
}

pub(super) fn resolve_local_zip_stage_origin(app: &AppHandle, bytes: &[u8]) -> PluginStageOrigin {
    resolve_unsigned_zip_stage_origin(app, bytes, PluginStageOrigin::LocalArchive)
}

#[allow(clippy::too_many_arguments)]
pub(super) fn stage_bytes_with_policy(
    state: &PluginStagingState,
    bytes: Vec<u8>,
    expected_sha256: Option<&str>,
    signature: Option<&PluginSignatureSpec>,
    app_version: &str,
    platform: &str,
    origin: PluginStageOrigin,
    official_keys: &[TrustedOfficialKey<'_>],
    trusted_publisher_keys: &[TrustedPublisherKey],
) -> Result<StagedPluginPreview, String> {
    let (manifest, sha256, icon_data_url) = inspect_zip_manifest(&bytes)?;
    check_manifest_compatibility(&manifest, app_version, platform)?;
    if let Some(expected) = expected_sha256.map(str::trim).filter(|s| !s.is_empty()) {
        if !expected.eq_ignore_ascii_case(&sha256) {
            return Err("sha256_mismatch".into());
        }
    }
    let (signature_verification, trust_level) = match origin {
        PluginStageOrigin::BundledDefault if signature.is_none() => {
            if bundled_default_feature_asset_path(&manifest.id).is_none()
                || !is_feature_manifest(&manifest)
            {
                return Err("untrusted_feature_publisher".into());
            }
            (
                PluginSignatureVerification {
                    status: TRUST_LEVEL_VERIFIED_OFFICIAL.to_owned(),
                    key_id: Some("plip-app-bundle".to_owned()),
                    publisher: Some("Plip Official".to_owned()),
                    public_key_fingerprint: None,
                },
                TRUST_LEVEL_BUNDLED_OFFICIAL,
            )
        }
        #[cfg(debug_assertions)]
        PluginStageOrigin::DevWorkspace if signature.is_none() => (
            PluginSignatureVerification {
                status: TRUST_LEVEL_UNVERIFIED.to_owned(),
                key_id: None,
                publisher: None,
                public_key_fingerprint: None,
            },
            TRUST_LEVEL_DEV_WORKSPACE,
        ),
        _ => verify_plugin_signature_with_trust_stores(
            &manifest.id,
            &manifest.version,
            &sha256,
            signature,
            official_keys,
            trusted_publisher_keys,
        )?,
    };
    enforce_feature_trust_policy(&manifest, trust_level)?;
    let size_bytes = bytes.len();
    let stage_id = uuid::Uuid::new_v4().to_string();
    let mut guard = state.staged.lock().map_err(|_| "staging_error".to_owned())?;
    while guard.entries.len() >= MAX_STAGED_ARCHIVES {
        if let Some(oldest_key) = guard
            .entries
            .iter()
            .min_by_key(|(_, entry)| entry.order)
            .map(|(key, _)| key.clone())
        {
            guard.entries.remove(&oldest_key);
        } else {
            break;
        }
    }
    let order = guard.next_order;
    guard.next_order = guard.next_order.saturating_add(1);
    guard.entries.insert(
        stage_id.clone(),
        StagedArchive {
            bytes,
            manifest: manifest.clone(),
            sha256: sha256.clone(),
            trust_level: trust_level.to_owned(),
            signature_verification: signature_verification.clone(),
            signature: signature.cloned(),
            order,
        },
    );
    Ok(StagedPluginPreview {
        stage_id,
        manifest,
        sha256,
        size_bytes,
        icon_data_url,
        signature_verification,
    })
}

#[cfg(test)]
pub(super) fn stage_bytes(
    state: &PluginStagingState,
    bytes: Vec<u8>,
    expected_sha256: Option<&str>,
    signature: Option<&PluginSignatureSpec>,
    app_version: &str,
    platform: &str,
) -> Result<StagedPluginPreview, String> {
    let official_keys = pinned_official_keys();
    let trusted_publisher_keys = explicitly_trusted_publisher_keys();
    stage_bytes_with_policy(
        state,
        bytes,
        expected_sha256,
        signature,
        app_version,
        platform,
        PluginStageOrigin::LocalArchive,
        &official_keys,
        &trusted_publisher_keys,
    )
}

/// Validate and stage a local `.plipx` archive in memory so the UI can show a permission
/// confirmation dialog before writing anything to disk.
#[tauri::command]
pub fn plugin_stage_zip(
    app: AppHandle,
    state: State<'_, PluginStagingState>,
    bytes: Vec<u8>,
    expected_sha256: Option<String>,
    signature: Option<PluginSignatureSpec>,
) -> Result<StagedPluginPreview, String> {
    let app_version = app.package_info().version.to_string();
    let origin = if signature.is_none() {
        resolve_local_zip_stage_origin(&app, &bytes)
    } else {
        PluginStageOrigin::LocalArchive
    };
    let official_keys = pinned_official_keys();
    let trusted_publisher_keys = explicitly_trusted_publisher_keys();
    stage_bytes_with_policy(
        &state,
        bytes,
        expected_sha256.as_deref(),
        signature.as_ref(),
        &app_version,
        current_plugin_platform(),
        origin,
        &official_keys,
        &trusted_publisher_keys,
    )
}

pub(super) const PLUGIN_HTTP_USER_AGENT: &str = concat!("Plip/", env!("CARGO_PKG_VERSION"));

pub(super) async fn fetch_public_https_bytes_once(
    initial_url: &Url,
    max_bytes: usize,
    timeout_secs: u64,
    accept: &str,
    oversize_error: &'static str,
) -> Result<Vec<u8>, (String, bool)> {
    let mut current = initial_url.clone();
    let client = crate::http_client::https_only_no_redirect(8, timeout_secs)
        .map_err(|_| ("network".to_owned(), true))?;
    for hop in 0..=MAX_PLUGIN_DOWNLOAD_REDIRECTS {
        let mut response = client
            .get(current.clone())
            .header(reqwest::header::USER_AGENT, PLUGIN_HTTP_USER_AGENT)
            .header(reqwest::header::ACCEPT, accept)
            .send()
            .await
            .map_err(|err| {
                let code = if err.is_timeout() {
                    "timeout".to_owned()
                } else {
                    "network".to_owned()
                };
                (code, true)
            })?;
        let status = response.status();
        if status.is_redirection() {
            if hop == MAX_PLUGIN_DOWNLOAD_REDIRECTS {
                return Err(("download_failed".into(), false));
            }
            let Some(loc) = response
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|v| v.to_str().ok())
            else {
                return Err(("download_failed".into(), false));
            };
            let next = current
                .join(loc)
                .map_err(|_| ("invalid_url".to_owned(), false))?;
            if !is_safe_public_https_url(&next) {
                return Err(("invalid_url".into(), false));
            }
            current = next;
            continue;
        }
        if !status.is_success() {
            let code = match status.as_u16() {
                404 => "not_found",
                429 => "rate_limited",
                _ => "download_failed",
            };
            let retryable = status.is_server_error() || status.as_u16() == 408;
            return Err((code.into(), retryable));
        }
        if response
            .content_length()
            .is_some_and(|n| n > max_bytes as u64)
        {
            return Err((oversize_error.into(), false));
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|err| {
            let code = if err.is_timeout() {
                "timeout".to_owned()
            } else {
                "network".to_owned()
            };
            (code, true)
        })? {
            if bytes.len().saturating_add(chunk.len()) > max_bytes {
                return Err((oversize_error.into(), false));
            }
            bytes.extend_from_slice(&chunk);
        }
        return Ok(bytes);
    }
    Err(("download_failed".into(), false))
}

pub(super) async fn fetch_public_https_bytes(
    raw_url: &str,
    max_bytes: usize,
    timeout_secs: u64,
    accept: &str,
    oversize_error: &'static str,
) -> Result<Vec<u8>, String> {
    let initial = Url::parse(raw_url.trim()).map_err(|_| "invalid_url".to_owned())?;
    if !is_safe_public_https_url(&initial) {
        return Err("invalid_url".into());
    }
    let mut last_err = "network".to_owned();
    for attempt in 0..=1 {
        match fetch_public_https_bytes_once(&initial, max_bytes, timeout_secs, accept, oversize_error)
            .await
        {
            Ok(bytes) => return Ok(bytes),
            Err((code, retryable)) => {
                last_err = code;
                if !retryable || attempt == 1 {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(300)).await;
            }
        }
    }
    Err(last_err)
}

/// Download a `.plipx` archive over HTTPS (blocking SSRF targets), verify its manifest and
/// optional SHA-256, and stage it for user permission confirmation.
#[tauri::command]
pub async fn plugin_stage_url(
    app: AppHandle,
    state: State<'_, PluginStagingState>,
    url: String,
    expected_sha256: Option<String>,
    signature: Option<PluginSignatureSpec>,
) -> Result<StagedPluginPreview, String> {
    let bytes = fetch_public_https_bytes(
        &url,
        MAX_PLUGIN_ARCHIVE_BYTES,
        45,
        "application/octet-stream, */*;q=0.1",
        "invalid_plugin_archive_size",
    )
    .await?;
    let app_version = app.package_info().version.to_string();
    let origin = if signature.is_none() {
        resolve_unsigned_zip_stage_origin(&app, &bytes, PluginStageOrigin::RemoteUrl)
    } else {
        PluginStageOrigin::RemoteUrl
    };
    let official_keys = pinned_official_keys();
    let trusted_publisher_keys = explicitly_trusted_publisher_keys();
    stage_bytes_with_policy(
        &state,
        bytes,
        expected_sha256.as_deref(),
        signature.as_ref(),
        &app_version,
        current_plugin_platform(),
        origin,
        &official_keys,
        &trusted_publisher_keys,
    )
}

/// Fetch a user-subscribed `registry.json` index over public HTTPS (no cookies, 1 MB cap).
#[tauri::command]
pub async fn plugin_fetch_registry(url: String) -> Result<String, String> {
    let bytes = fetch_public_https_bytes(
        &url,
        MAX_PLUGIN_REGISTRY_BYTES,
        20,
        "application/json, */*;q=0.1",
        "registry_too_large",
    )
    .await?;
    String::from_utf8(bytes).map_err(|_| "invalid_registry_utf8".to_owned())
}

#[cfg(debug_assertions)]
pub(super) fn dev_workspace_plugins_dir() -> Option<PathBuf> {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()?
        .join("packages")
        .join("plugins");
    dir.is_dir().then_some(dir)
}

/// Debug-only helper allowing `pnpm app:dev` to browse `<workspace>/packages/plugins/registry.json`
/// without weakening production HTTPS/SSRF rules. Compiled out of all release builds.
#[cfg(debug_assertions)]
#[tauri::command]
pub fn plugin_read_dev_registry() -> Result<Option<String>, String> {
    let Some(dir) = dev_workspace_plugins_dir() else {
        return Ok(None);
    };
    let path = dir.join("registry.json");
    if !path.is_file() {
        return Ok(None);
    }
    let bytes = fs::read(&path).map_err(|_| "dev_registry_read_failed".to_owned())?;
    if bytes.len() > MAX_PLUGIN_REGISTRY_BYTES {
        return Err("registry_too_large".to_owned());
    }
    String::from_utf8(bytes)
        .map(Some)
        .map_err(|_| "invalid_registry_utf8".to_owned())
}

/// Debug-only helper staging a `.plipx` archive directly from `<workspace>/packages/plugins/`
/// through the full SHA-256, ZIP-slip, manifest, and syntax verification pipeline.
#[cfg(debug_assertions)]
#[tauri::command]
pub fn plugin_stage_dev_package(
    app: AppHandle,
    state: State<'_, PluginStagingState>,
    file_name: String,
    expected_sha256: Option<String>,
    signature: Option<PluginSignatureSpec>,
) -> Result<StagedPluginPreview, String> {
    let trimmed = file_name.trim();
    if trimmed.is_empty()
        || !trimmed.ends_with(".plipx")
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains("..")
    {
        return Err("invalid_plugin_path".to_owned());
    }
    let dir = dev_workspace_plugins_dir().ok_or_else(|| "dev_plugins_dir_missing".to_owned())?;
    let path = dir.join(trimmed);
    let bytes = fs::read(&path).map_err(|_| "download_failed".to_owned())?;
    let app_version = app.package_info().version.to_string();
    let official_keys = pinned_official_keys();
    let trusted_publisher_keys = explicitly_trusted_publisher_keys();
    stage_bytes_with_policy(
        &state,
        bytes,
        expected_sha256.as_deref(),
        signature.as_ref(),
        &app_version,
        current_plugin_platform(),
        PluginStageOrigin::DevWorkspace,
        &official_keys,
        &trusted_publisher_keys,
    )
}

pub(super) fn reconcile_vault_for_manifest(
    secrets_dir: &Path,
    manifest: &SourceManifest,
) -> Result<(), String> {
    let auth_kind = crate::plugin_secrets::manifest_auth_kind(manifest);
    if auth_kind != "form" {
        crate::plugin_secrets::clear_remembered_form(secrets_dir, &manifest.id)?;
    }
    if auth_kind == "none" {
        crate::plugin_secrets::clear_plugin_auth_cookies(secrets_dir, &manifest.id)
    } else {
        crate::plugin_secrets::prune_vault_origins(secrets_dir, &manifest.id, &manifest.domains)
    }
}

pub(super) fn commit_staged_archive_with_keys(
    root: &Path,
    staged: StagedArchive,
    app_version: &str,
    platform: &str,
    official_keys: &[TrustedOfficialKey<'_>],
    trusted_publisher_keys: &[TrustedPublisherKey],
) -> Result<SourceManifest, String> {
    let actual_sha256 = sha256_hex(&staged.bytes);
    if actual_sha256 != staged.sha256 {
        return Err("sha256_mismatch".into());
    }
    // Re-verify signature and feature trust policy right before writing to disk.
    let (verification, trust_level) = if staged.signature.is_some()
        || matches!(
            staged.trust_level.as_str(),
            TRUST_LEVEL_VERIFIED_OFFICIAL | TRUST_LEVEL_VERIFIED_TRUSTED_PUBLISHER
        ) {
        let (reverified, reverified_level) = verify_plugin_signature_with_trust_stores(
            &staged.manifest.id,
            &staged.manifest.version,
            &actual_sha256,
            staged.signature.as_ref(),
            official_keys,
            trusted_publisher_keys,
        )?;
        if reverified_level != staged.trust_level || reverified != staged.signature_verification {
            return Err("invalid_signature".into());
        }
        (reverified, reverified_level.to_owned())
    } else {
        (staged.signature_verification, staged.trust_level)
    };
    enforce_feature_trust_policy(&staged.manifest, &trust_level)?;
    let trust_input = PluginInstallTrustInput {
        trust_level,
        signature_verification: verification,
        signature: staged.signature,
    };
    invalidate_manifest_cache(&root.join(&staged.manifest.id));
    install_zip_into_root_with_trust(
        root,
        staged.bytes,
        Some((&staged.manifest.id, &staged.manifest.version)),
        Some((app_version, platform)),
        &trust_input,
    )
}

#[tauri::command]
pub async fn plugin_commit_staged(
    app: AppHandle,
    state: State<'_, PluginStagingState>,
    stage_id: String,
) -> Result<SourceManifest, String> {
    let staged = {
        let mut guard = state.staged.lock().map_err(|_| "staging_error".to_owned())?;
        guard
            .entries
            .remove(&stage_id)
            .ok_or_else(|| "staged_plugin_missing".to_owned())?
    };
    let app_version = app.package_info().version.to_string();
    let platform = current_plugin_platform();
    check_manifest_compatibility(&staged.manifest, &app_version, platform)?;
    crate::plugin_secrets::close_plugin_login_window(&app, &staged.manifest.id);
    let root = plugins_root(&app)?;
    let secrets_dir = crate::plugin_secrets::secrets_root(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let official_keys = pinned_official_keys();
        let trusted_publisher_keys = explicitly_trusted_publisher_keys();
        let manifest = commit_staged_archive_with_keys(
            &root,
            staged,
            &app_version,
            platform,
            &official_keys,
            &trusted_publisher_keys,
        )?;
        let _ = reconcile_vault_for_manifest(&secrets_dir, &manifest);
        Ok(manifest)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn plugin_discard_staged(
    state: State<'_, PluginStagingState>,
    stage_id: String,
) -> Result<(), String> {
    let mut guard = state.staged.lock().map_err(|_| "staging_error".to_owned())?;
    guard.entries.remove(&stage_id);
    Ok(())
}

/// Remove orphaned staging directories, legacy `.bak`/`.rollback` folders, and temporary secret
/// files left behind by an interrupted install, vault write, or browser cookie import.
/// Preserves verified previous-version rollback snapshots under `.prev/`.
pub(super) fn prune_orphan_plugin_temp_files_in(plugins_dir: &Path, secrets_dir: &Path) -> Result<(), String> {
    if plugins_dir.is_dir() {
        for entry in fs::read_dir(plugins_dir).map_err(|e| e.to_string())? {
            let entry = entry.map_err(|e| e.to_string())?;
            let name = entry.file_name().to_string_lossy().into_owned();
            if name == PLUGIN_PREV_ROOT_DIR {
                continue;
            }
            if name.starts_with(".staging-")
                || name == ".downloads"
                || name == ".rollback"
                || name.ends_with(".bak")
            {
                let path = entry.path();
                if path.is_dir() {
                    let _ = fs::remove_dir_all(&path);
                } else {
                    let _ = fs::remove_file(&path);
                }
            }
        }
    }
    if secrets_dir.is_dir() {
        for entry in fs::read_dir(secrets_dir).map_err(|e| e.to_string())? {
            let entry = entry.map_err(|e| e.to_string())?;
            let name = entry.file_name().to_string_lossy().into_owned();
            let is_temp =
                name.starts_with(".tmp-") || (name.starts_with(".browser-") && name.ends_with(".tmp"));
            if is_temp {
                let path = entry.path();
                if path.is_dir() {
                    let _ = fs::remove_dir_all(&path);
                } else {
                    let _ = fs::remove_file(&path);
                }
            }
        }
    }
    Ok(())
}

pub fn prune_orphan_plugin_temp_files(app: &AppHandle) -> Result<(), String> {
    let plugins_dir = plugins_root(app)?;
    let secrets_dir = crate::plugin_secrets::secrets_root(app)?;
    prune_orphan_plugin_temp_files_in(&plugins_dir, &secrets_dir)
}

