use super::*;

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginHttpAuthSpec {
    pub kind: String,
    #[serde(default)]
    pub origin: Option<String>,
    #[serde(default)]
    pub secret_key: Option<String>,
    #[serde(default)]
    pub username_key: Option<String>,
    #[serde(default)]
    pub header_name: Option<String>,
    #[serde(default)]
    pub prefix: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginHttpRequest {
    pub url: String,
    #[serde(default)]
    pub method: Option<String>,
    #[serde(default)]
    pub headers: HashMap<String, String>,
    #[serde(default)]
    pub body: Option<String>,
    #[serde(default)]
    pub timeout_ms: Option<u64>,
    #[serde(default)]
    pub credentials: Option<String>,
    #[serde(default)]
    pub auth: Option<PluginHttpAuthSpec>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginHttpResponse {
    pub status: u16,
    pub url: String,
    pub headers: HashMap<String, String>,
    pub body_text: String,
}

pub(super) fn is_forbidden_plugin_header(name: &str) -> bool {
    matches!(
        name.to_ascii_lowercase().as_str(),
        "host"
            | "cookie"
            | "cookie2"
            | "authorization"
            | "proxy-authorization"
            | "content-length"
            | "origin"
            | "referer"
            | "transfer-encoding"
            | "connection"
            | "keep-alive"
            | "upgrade"
            | "te"
            | "trailer"
    )
}

pub fn plugin_kv_key(plugin_id: &str, key: &str) -> Result<String, String> {
    if !is_valid_plugin_id(plugin_id) {
        return Err("invalid_plugin_id".into());
    }
    let trimmed = key.trim();
    if trimmed.is_empty()
        || trimmed.len() > 128
        || !trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-' | b':'))
    {
        return Err("invalid_plugin_storage_key".into());
    }
    Ok(format!("plugin:{plugin_id}:{trimmed}"))
}

pub(crate) fn read_installed_manifest(app: &AppHandle, plugin_id: &str) -> Result<SourceManifest, String> {
    if !is_valid_plugin_id(plugin_id) {
        return Err("invalid_plugin_id".into());
    }
    let root = plugins_root(app)?;
    read_manifest_from_dir(&root.join(plugin_id))
}

pub(super) fn collect_dir_file_digests(
    current_dir: &Path,
    rel_prefix: &str,
    out: &mut BTreeMap<String, String>,
    total_bytes: &mut u64,
) -> Result<(), String> {
    let entries = fs::read_dir(current_dir).map_err(|_| "plugin_integrity_mismatch".to_owned())?;
    for entry in entries {
        let entry = entry.map_err(|_| "plugin_integrity_mismatch".to_owned())?;
        let file_name = entry.file_name().to_string_lossy().into_owned();
        let path = entry.path();
        let meta = fs::symlink_metadata(&path).map_err(|_| "plugin_integrity_mismatch".to_owned())?;
        if meta.file_type().is_symlink() {
            return Err("plugin_integrity_mismatch".into());
        }
        let rel = if rel_prefix.is_empty() {
            file_name
        } else {
            format!("{rel_prefix}/{file_name}")
        };
        if rel_prefix.is_empty() && rel.eq_ignore_ascii_case(PLUGIN_TRUST_RECORD_FILE) {
            continue;
        }
        if !is_safe_relative_path(&rel) || is_reserved_plugin_archive_path(&rel) {
            return Err("plugin_integrity_mismatch".into());
        }
        if meta.is_dir() {
            collect_dir_file_digests(&path, &rel, out, total_bytes)?;
        } else if meta.is_file() {
            if out.len() >= MAX_PLUGIN_FILES {
                return Err("plugin_integrity_mismatch".into());
            }
            let bytes = fs::read(&path).map_err(|_| "plugin_integrity_mismatch".to_owned())?;
            *total_bytes = total_bytes.saturating_add(bytes.len() as u64);
            if *total_bytes > MAX_PLUGIN_UNPACKED_BYTES {
                return Err("plugin_integrity_mismatch".into());
            }
            out.insert(rel, sha256_hex(&bytes));
        } else {
            return Err("plugin_integrity_mismatch".into());
        }
    }
    Ok(())
}

pub(super) fn verify_installed_plugin_dir(
    plugin_dir: &Path,
    expected_plugin_id: &str,
    official_keys: &[TrustedOfficialKey<'_>],
    trusted_publisher_keys: &[TrustedPublisherKey],
    bundled_asset_bytes: Option<&[u8]>,
) -> Result<String, String> {
    if !plugin_dir.is_dir() {
        return Err("missing_plugin_manifest".into());
    }
    let manifest_bytes = fs::read(plugin_dir.join("manifest.json"))
        .map_err(|_| "missing_plugin_manifest".to_owned())?;
    let manifest_sha256 = sha256_hex(&manifest_bytes);
    let manifest_raw =
        String::from_utf8(manifest_bytes).map_err(|_| "invalid_plugin_manifest".to_owned())?;
    let parsed: SourceManifest =
        serde_json::from_str(&manifest_raw).map_err(|_| "invalid_plugin_manifest".to_owned())?;
    let manifest = validate_manifest(parsed)?;
    if manifest.id != expected_plugin_id {
        return Err("plugin_integrity_mismatch".into());
    }
    let (entry_source, entry_sha256) = if is_resource_manifest(&manifest) {
        for rel_path in declared_resource_paths(&manifest) {
            let full_path = match plugin_dir.parent() {
                Some(parent) => resolve_plugin_file(parent, &manifest.id, rel_path)?,
                None => return Err("invalid_plugin_path".into()),
            };
            read_and_validate_resource_json_file(&full_path)?;
        }
        (String::new(), String::new())
    } else {
        let entry_path = match plugin_dir.parent() {
            Some(parent) => resolve_plugin_file(parent, &manifest.id, &manifest.entry)?,
            None => return Err("invalid_plugin_path".into()),
        };
        let src = read_and_validate_entry_file(&entry_path)?;
        let sha = sha256_hex(src.as_bytes());
        (src, sha)
    };

    let trust_record = read_trust_record_from_dir(plugin_dir)?;
    if let Some(record) = trust_record {
        if record.schema_version != PLUGIN_TRUST_SCHEMA_VERSION
            || record.plugin_id != manifest.id
            || record.version != manifest.version
            || record.kind != manifest_kind_str(&manifest)
            || record.entry_path != manifest.entry
            || record.capabilities != manifest.capabilities
            || record.manifest_sha256 != manifest_sha256
            || record.entry_sha256 != entry_sha256
        {
            return Err("plugin_integrity_mismatch".into());
        }

        let mut actual_digests = BTreeMap::new();
        let mut total_bytes = 0u64;
        collect_dir_file_digests(plugin_dir, "", &mut actual_digests, &mut total_bytes)?;
        if is_resource_manifest(&manifest)
            && !actual_digests
                .keys()
                .all(|rel| is_allowed_resource_pack_file_path(rel))
        {
            return Err("resource_pack_forbidden_file".into());
        }
        if actual_digests != record.file_digests {
            return Err("plugin_integrity_mismatch".into());
        }

        enforce_feature_trust_policy(&manifest, &record.trust_level)?;

        match record.trust_level.as_str() {
            TRUST_LEVEL_VERIFIED_OFFICIAL
            | TRUST_LEVEL_VERIFIED_TRUSTED_PUBLISHER
            | TRUST_LEVEL_VERIFIED_PUBLISHER => {
                let Some(ref sig_spec) = record.signature else {
                    return Err("plugin_integrity_mismatch".into());
                };
                let (reverified, reverified_level) = verify_plugin_signature_with_trust_stores(
                    &manifest.id,
                    &manifest.version,
                    &record.archive_sha256,
                    Some(sig_spec),
                    official_keys,
                    trusted_publisher_keys,
                )?;
                if reverified_level != record.trust_level
                    || reverified != record.signature_verification
                {
                    return Err("untrusted_feature_publisher".into());
                }
            }
            TRUST_LEVEL_BUNDLED_OFFICIAL => {
                if bundled_default_feature_asset_path(&manifest.id).is_none()
                    || !is_feature_manifest(&manifest)
                {
                    return Err("untrusted_feature_publisher".into());
                }
                let bundled_check = match bundled_asset_bytes {
                    Some(asset_bytes) => {
                        let (bundled_manifest, bundled_digests) =
                            extract_archive_file_digests(asset_bytes)?;
                        if bundled_manifest.id != manifest.id {
                            Err("plugin_integrity_mismatch".to_owned())
                        } else {
                            match compare_semver(&manifest.version, &bundled_manifest.version) {
                                std::cmp::Ordering::Equal => {
                                    if sha256_hex(asset_bytes) != record.archive_sha256
                                        || bundled_digests != actual_digests
                                    {
                                        Err("plugin_integrity_mismatch".to_owned())
                                    } else {
                                        Ok(())
                                    }
                                }
                                std::cmp::Ordering::Less => Err("untrusted_feature_plugin".to_owned()),
                                std::cmp::Ordering::Greater => Err("plugin_integrity_mismatch".to_owned()),
                            }
                        }
                    }
                    None => Err("untrusted_feature_plugin".to_owned()),
                };
                if let Err(err) = bundled_check {
                    #[cfg(debug_assertions)]
                    let dev_fallback_ok = matches_dev_workspace_file_digests(
                        &manifest.id,
                        &manifest.entry,
                        &actual_digests,
                    );
                    #[cfg(not(debug_assertions))]
                    let dev_fallback_ok = false;
                    if !dev_fallback_ok {
                        return Err(err);
                    }
                }
            }
            #[cfg(debug_assertions)]
            TRUST_LEVEL_DEV_WORKSPACE => {}
            TRUST_LEVEL_UNVERIFIED => {}
            _ => return Err("plugin_integrity_mismatch".into()),
        }

        return Ok(entry_source);
    }

    // Legacy installed plugins created before `.plip-trust.json` existed:
    // High-privilege feature plugins must still match the signed app bundle byte-for-byte;
    // any untrusted or tampered feature plugin without trust metadata is rejected.
    if is_feature_manifest(&manifest) {
        if let Some(asset_bytes) = bundled_asset_bytes {
            if bundled_default_feature_asset_path(&manifest.id).is_some() {
                let (bundled_manifest, bundled_digests) =
                    extract_archive_file_digests(asset_bytes)?;
                let mut actual_digests = BTreeMap::new();
                let mut total_bytes = 0u64;
                collect_dir_file_digests(plugin_dir, "", &mut actual_digests, &mut total_bytes)?;
                if bundled_manifest.id == manifest.id
                    && bundled_manifest.version == manifest.version
                    && bundled_digests == actual_digests
                {
                    return Ok(entry_source);
                }
            }
        }
        return Err("untrusted_feature_plugin".into());
    }

    Ok(entry_source)
}

pub(super) fn read_entry_for_activation_with_keys(
    root: &Path,
    plugin_id: &str,
    official_keys: &[TrustedOfficialKey<'_>],
    trusted_publisher_keys: &[TrustedPublisherKey],
    bundled_asset_bytes: Option<&[u8]>,
) -> Result<String, String> {
    if !is_valid_plugin_id(plugin_id) {
        return Err("invalid_plugin_id".into());
    }
    if !is_plugin_enabled_in_root(root, plugin_id) {
        return Err("plugin_disabled".into());
    }
    verify_installed_plugin_dir(
        &root.join(plugin_id),
        plugin_id,
        official_keys,
        trusted_publisher_keys,
        bundled_asset_bytes,
    )
}

#[tauri::command]
pub async fn plugin_read_entry(app: AppHandle, plugin_id: String) -> Result<String, String> {
    let root = plugins_root(&app)?;
    let bundled_asset_bytes = read_bundled_default_asset_bytes(&app, &plugin_id);
    tauri::async_runtime::spawn_blocking(move || {
        let official_keys = pinned_official_keys();
        let trusted_publisher_keys = explicitly_trusted_publisher_keys();
        read_entry_for_activation_with_keys(
            &root,
            &plugin_id,
            &official_keys,
            &trusted_publisher_keys,
            bundled_asset_bytes.as_deref(),
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

pub(super) fn is_forbidden_secret_auth_header(name: &str) -> bool {
    matches!(
        name.to_ascii_lowercase().as_str(),
        "host"
            | "cookie"
            | "cookie2"
            | "content-length"
            | "origin"
            | "referer"
            | "transfer-encoding"
            | "connection"
            | "keep-alive"
            | "upgrade"
            | "te"
            | "trailer"
    )
}

pub(super) fn is_safe_secret_auth_header_name(name: &str) -> bool {
    let trimmed = name.trim();
    !trimmed.is_empty()
        && trimmed.len() <= 64
        && !is_forbidden_secret_auth_header(trimmed)
        && trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

pub(super) fn build_secret_auth_header(
    auth: &PluginHttpAuthSpec,
    secret_value: &str,
    username_value: Option<&str>,
) -> Result<(HeaderName, HeaderValue), String> {
    match auth.kind.as_str() {
        "bearer" => {
            let val = HeaderValue::from_str(&format!("Bearer {secret_value}"))
                .map_err(|_| "invalid_auth_header".to_owned())?;
            Ok((reqwest::header::AUTHORIZATION, val))
        }
        "basic" => {
            let raw = match username_value {
                Some(user) => format!("{user}:{secret_value}"),
                None => secret_value.to_owned(),
            };
            let encoded = STANDARD.encode(raw.as_bytes());
            let val = HeaderValue::from_str(&format!("Basic {encoded}"))
                .map_err(|_| "invalid_auth_header".to_owned())?;
            Ok((reqwest::header::AUTHORIZATION, val))
        }
        "header" => {
            let Some(ref raw_name) = auth.header_name else {
                return Err("invalid_auth_header".into());
            };
            if !is_safe_secret_auth_header_name(raw_name) {
                return Err("invalid_auth_header".into());
            }
            let prefix = auth.prefix.as_deref().unwrap_or("");
            if prefix.len() > 64 || prefix.bytes().any(|b| b == b'\r' || b == b'\n' || b == 0) {
                return Err("invalid_auth_header".into());
            }
            let name = HeaderName::from_bytes(raw_name.trim().as_bytes())
                .map_err(|_| "invalid_auth_header".to_owned())?;
            let val = HeaderValue::from_str(&format!("{prefix}{secret_value}"))
                .map_err(|_| "invalid_auth_header".to_owned())?;
            Ok((name, val))
        }
        _ => Err("invalid_auth_kind".into()),
    }
}

/// YouTube's native mobile InnerTube clients (e.g. ANDROID `3`, IOS `5`, ANDROID_VR `28`)
/// reject web `Cookie` + `SAPISIDHASH` headers with HTTP 400 (`INVALID_ARGUMENT`), whereas
/// web clients (`1` WEB, `2` MWEB, etc.) expect them. When a plugin invokes a mobile InnerTube
/// client while signed-in web cookies are stored in its vault, retry once without web auth.
pub(super) fn should_retry_without_web_auth(
    used_web_auth: bool,
    status: u16,
    request_url: &str,
    request_headers: &HashMap<String, String>,
) -> bool {
    if !used_web_auth || status != 400 {
        return false;
    }
    let Ok(parsed) = Url::parse(request_url) else {
        return false;
    };
    let host = parsed
        .host_str()
        .unwrap_or("")
        .trim_end_matches('.')
        .to_ascii_lowercase();
    let is_youtube_host = host == "youtube.com" || host.ends_with(".youtube.com");
    if !is_youtube_host || !parsed.path().starts_with("/youtubei/v1/") {
        return false;
    }
    let client_name = request_headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case("x-youtube-client-name"))
        .map(|(_, v)| v.trim());
    matches!(
        client_name,
        Some("3" | "5" | "19" | "20" | "21" | "26" | "28" | "29" | "30")
    )
}

#[tauri::command]
pub async fn plugin_http_fetch(
    app: AppHandle,
    plugin_id: String,
    request: PluginHttpRequest,
) -> Result<PluginHttpResponse, String> {
    ensure_plugin_enabled(&app, &plugin_id)?;
    let manifest = read_installed_manifest(&app, &plugin_id)?;
    if !is_https_url_allowed(&request.url, &manifest.domains) {
        return Err("domain_not_allowed".into());
    }
    let omit_credentials = match request.credentials.as_deref() {
        None | Some("include") => false,
        Some("omit") => true,
        Some(_) => return Err("invalid_credentials".into()),
    };
    let method = match request.method.as_deref().unwrap_or("GET").to_ascii_uppercase().as_str() {
        "GET" => Method::GET,
        "POST" => Method::POST,
        "PUT" => Method::PUT,
        "PATCH" => Method::PATCH,
        "DELETE" => Method::DELETE,
        "HEAD" => Method::HEAD,
        _ => return Err("method_not_allowed".into()),
    };
    let mut normalized_sapisid_origin: Option<String> = None;
    let mut secret_auth_spec: Option<&PluginHttpAuthSpec> = None;
    if let Some(auth) = &request.auth {
        match auth.kind.as_str() {
            "sapisidhash" => {
                if omit_credentials {
                    return Err("invalid_credentials".into());
                }
                let Some(ref origin) = auth.origin else {
                    return Err("invalid_auth_origin".into());
                };
                if !should_inject_cookie(&request.url, origin) {
                    return Err("invalid_auth_origin".into());
                }
                let parsed_origin =
                    Url::parse(origin).map_err(|_| "invalid_auth_origin".to_owned())?;
                if parsed_origin.scheme() != "https" {
                    return Err("invalid_auth_origin".into());
                }
                normalized_sapisid_origin = Some(parsed_origin.origin().ascii_serialization());
            }
            "bearer" | "basic" | "header" => {
                let Some(ref secret_key) = auth.secret_key else {
                    return Err("invalid_auth_secret".into());
                };
                let declared = manifest
                    .settings
                    .iter()
                    .any(|field| field.key == *secret_key && field.field_type == "secret");
                if !declared {
                    return Err("undeclared_setting_secret".into());
                }
                if let Some(ref user_key) = auth.username_key {
                    let user_declared = manifest
                        .settings
                        .iter()
                        .any(|field| field.key == *user_key && field.field_type != "secret");
                    if !user_declared {
                        return Err("invalid_setting_key".into());
                    }
                }
                secret_auth_spec = Some(auth);
            }
            _ => return Err("invalid_auth_kind".into()),
        }
    }
    if let Some(ref body) = request.body {
        if body.len() > MAX_PLUGIN_HTTP_BODY_BYTES {
            return Err("request_too_large".into());
        }
    }
    let timeout_secs = request
        .timeout_ms
        .unwrap_or(15_000)
        .div_ceil(1000)
        .clamp(1, 30);
    let client = crate::http_client::https_only_no_redirect(8, timeout_secs)
        .map_err(|_| "network".to_owned())?;
    let secrets_dir = crate::plugin_secrets::secrets_root(&app)?;
    let mut base_headers = HeaderMap::new();
    for (k, v) in &request.headers {
        if is_forbidden_plugin_header(k) {
            continue;
        }
        if let (Ok(name), Ok(value)) = (HeaderName::from_bytes(k.as_bytes()), HeaderValue::from_str(v)) {
            base_headers.insert(name, value);
        }
    }
    let mut headers = base_headers.clone();
    let mut used_web_auth = false;
    if !omit_credentials {
        if let Some(cookie_header) =
            crate::plugin_secrets::cookie_header_for_request(&secrets_dir, &plugin_id, &request.url)
        {
            if let Ok(value) = HeaderValue::from_str(&cookie_header) {
                headers.insert(reqwest::header::COOKIE, value);
                used_web_auth = true;
            }
        }
        for (k, v) in
            crate::plugin_secrets::headers_for_request(&secrets_dir, &plugin_id, &request.url)
        {
            if let (Ok(name), Ok(value)) = (HeaderName::from_bytes(k.as_bytes()), HeaderValue::from_str(&v)) {
                headers.insert(name, value);
            }
        }
    }
    if let Some(ref origin) = normalized_sapisid_origin {
        let Some(tokens) =
            crate::plugin_secrets::sapisid_tokens_for_origin(&secrets_dir, &plugin_id, origin)
        else {
            return Err("auth_required".into());
        };
        let ts = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_err(|_| "network".to_owned())?
            .as_secs();
        let Some(sig) = build_sapisid_authorization_header(&tokens, origin, ts) else {
            return Err("auth_required".into());
        };
        if let Ok(value) = HeaderValue::from_str(&sig) {
            headers.insert(reqwest::header::AUTHORIZATION, value);
        }
        if let Ok(origin_value) = HeaderValue::from_str(origin) {
            headers.insert(reqwest::header::ORIGIN, origin_value.clone());
            headers.insert(HeaderName::from_static("x-origin"), origin_value);
        }
        if let Ok(referer_value) = HeaderValue::from_str(&format!("{origin}/")) {
            headers.insert(reqwest::header::REFERER, referer_value);
        }
        headers.insert(
            HeaderName::from_static("x-goog-authuser"),
            HeaderValue::from_static("0"),
        );
        used_web_auth = true;
    } else if let Some(auth) = secret_auth_spec {
        let secret_key = auth.secret_key.as_deref().unwrap_or("");
        let Some(secret_val) =
            crate::plugin_secrets::get_setting_secret(&secrets_dir, &plugin_id, secret_key)
        else {
            return Err("auth_required".into());
        };
        let username_val = if let Some(ref user_key) = auth.username_key {
            let scoped_settings = plugin_kv_key(&plugin_id, "__settings")?;
            let raw_settings = crate::db::read_database(&app, move |conn| {
                conn.query_row(
                    "SELECT value FROM kv WHERE key = ?1",
                    params![scoped_settings],
                    |row| row.get::<_, String>(0),
                )
                .optional()
            })
            .await?;
            let parsed = raw_settings
                .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
                .and_then(|v| v.get(user_key).and_then(|val| val.as_str()).map(str::to_owned));
            let default_user = manifest
                .settings
                .iter()
                .find(|f| f.key == *user_key)
                .and_then(|f| f.default.as_ref())
                .and_then(|d| d.as_str())
                .map(str::to_owned);
            parsed.or(default_user)
        } else {
            None
        };
        let (header_name, header_val) =
            build_secret_auth_header(auth, &secret_val, username_val.as_deref())?;
        headers.insert(header_name, header_val);
    }
    let mut builder = client.request(method.clone(), &request.url).headers(headers);
    if let Some(ref body) = request.body {
        builder = builder.body(body.clone());
    }
    let mut response = builder.send().await.map_err(|err| {
        if err.is_timeout() {
            "timeout".to_owned()
        } else {
            "network".to_owned()
        }
    })?;
    let mut status = response.status().as_u16();
    let mut unauthenticated_retry = false;
    if should_retry_without_web_auth(used_web_auth, status, &request.url, &request.headers) {
        let mut retry_builder = client.request(method, &request.url).headers(base_headers);
        if let Some(body) = request.body {
            retry_builder = retry_builder.body(body);
        }
        if let Ok(retry_response) = retry_builder.send().await {
            response = retry_response;
            status = response.status().as_u16();
            unauthenticated_retry = true;
        }
    }
    let final_url = response.url().to_string();
    let mut set_cookies = Vec::new();
    let mut resp_headers = HashMap::new();
    for (name, value) in response.headers() {
        if name.as_str().eq_ignore_ascii_case("set-cookie") {
            if let Ok(raw_cookie) = value.to_str() {
                set_cookies.push(raw_cookie.to_owned());
            }
            continue;
        }
        if let Ok(text) = value.to_str() {
            resp_headers.insert(name.as_str().to_ascii_lowercase(), text.to_owned());
        }
    }
    if !omit_credentials
        && !unauthenticated_retry
        && !set_cookies.is_empty()
        && crate::plugin_secrets::should_persist_response_set_cookies(
            &secrets_dir,
            &plugin_id,
            &manifest,
        )
    {
        let _ = crate::plugin_secrets::merge_origin_set_cookies(
            &secrets_dir,
            &plugin_id,
            &final_url,
            &set_cookies,
        );
    }
    let mut buf = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| "network".to_owned())? {
        if buf.len().saturating_add(chunk.len()) > MAX_PLUGIN_HTTP_BODY_BYTES {
            return Err("response_too_large".into());
        }
        buf.extend_from_slice(&chunk);
    }
    let body_text = String::from_utf8(buf).map_err(|_| "invalid_response".to_owned())?;
    Ok(PluginHttpResponse {
        status,
        url: final_url,
        headers: resp_headers,
        body_text,
    })
}

pub(super) fn is_allowed_asset_mime(mime: &str) -> bool {
    matches!(
        mime,
        "image/jpeg" | "image/png" | "image/webp" | "image/gif"
    )
}

pub(super) fn is_safe_download_target(target: &Url, manifest: &SourceManifest) -> bool {
    // Book download APIs (e.g. Z-Library EAPI) frequently return signed temporary CDN URLs
    // on dedicated file hosts outside `manifest.domains`, matching redirected download hops.
    // Require `book-download` capability and a safe public HTTPS target; vault cookies and
    // auth headers remain strictly gated to `manifest.domains` in `send_plugin_download_request`.
    manifest
        .capabilities
        .iter()
        .any(|cap| cap == "book-download")
        && is_safe_public_https_url(target)
}

/// Fetch a bounded cover/thumbnail image declared under `manifest.asset_domains`.
/// Never injects cookies or follows redirects.
#[tauri::command]
pub async fn plugin_fetch_asset(
    app: AppHandle,
    plugin_id: String,
    url: String,
) -> Result<String, String> {
    ensure_plugin_enabled(&app, &plugin_id)?;
    let manifest = read_installed_manifest(&app, &plugin_id)?;
    if manifest.asset_domains.is_empty() || !is_https_url_allowed(&url, &manifest.asset_domains) {
        return Err("asset_domain_not_allowed".into());
    }
    let client = crate::http_client::https_only_no_redirect(5, 8)
        .map_err(|_| "network".to_owned())?;
    let mut response = client
        .get(&url)
        .send()
        .await
        .map_err(|_| "cover_unavailable".to_owned())?;
    let mime = response
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(';').next())
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    if !response.status().is_success()
        || response
            .content_length()
            .is_some_and(|n| n > MAX_PLUGIN_ASSET_BYTES as u64)
        || !is_allowed_asset_mime(&mime)
    {
        return Err("cover_unavailable".into());
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| "cover_unavailable".to_owned())?
    {
        if bytes.len().saturating_add(chunk.len()) > MAX_PLUGIN_ASSET_BYTES {
            return Err("cover_unavailable".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    if bytes.is_empty() {
        return Err("cover_unavailable".into());
    }
    Ok(format!("data:{mime};base64,{}", STANDARD.encode(bytes)))
}

/// Follow verified HTTPS redirects for a plugin download, binding custom headers +
/// Referer strictly to the initial origin and auth cookies/headers strictly to allowed
/// manifest origins. Shared by `plugin_download_file` and `plugin_download_to_temp`.
#[allow(clippy::too_many_arguments)]
pub(super) async fn send_plugin_download_request(
    client: &reqwest::Client,
    manifest: &SourceManifest,
    secrets_dir: &Path,
    plugin_id: &str,
    url: &str,
    custom_headers: &HashMap<String, String>,
    mut cancel_rx: Option<&mut tokio::sync::watch::Receiver<bool>>,
) -> Result<reqwest::Response, String> {
    let mut current = Url::parse(url).map_err(|_| "invalid_response".to_owned())?;
    let initial_origin = current.origin();
    let initial_referer = format!("{}/", initial_origin.ascii_serialization());

    for hop in 0..=MAX_PLUGIN_DOWNLOAD_REDIRECTS {
        if cancel_rx.as_ref().is_some_and(|rx| *rx.borrow()) {
            return Err("cancelled".into());
        }
        let mut req_headers = HeaderMap::new();
        if current.origin() == initial_origin {
            for (k, v) in custom_headers {
                if is_forbidden_plugin_header(k) {
                    continue;
                }
                if let (Ok(name), Ok(val)) =
                    (HeaderName::from_bytes(k.as_bytes()), HeaderValue::from_str(v))
                {
                    req_headers.insert(name, val);
                }
            }
            if let Ok(val) = HeaderValue::from_str(&initial_referer) {
                req_headers.insert(reqwest::header::REFERER, val);
            }
        }
        if is_https_url_allowed(current.as_str(), &manifest.domains) {
            if let Some(cookie_header) = crate::plugin_secrets::cookie_header_for_request(
                secrets_dir,
                plugin_id,
                current.as_str(),
            ) {
                if let Ok(val) = HeaderValue::from_str(&cookie_header) {
                    req_headers.insert(reqwest::header::COOKIE, val);
                }
            }
            for (k, v) in
                crate::plugin_secrets::headers_for_request(secrets_dir, plugin_id, current.as_str())
            {
                if let (Ok(name), Ok(val)) =
                    (HeaderName::from_bytes(k.as_bytes()), HeaderValue::from_str(&v))
                {
                    req_headers.insert(name, val);
                }
            }
        }

        let send_fut = client.get(current.clone()).headers(req_headers).send();
        let response = if let Some(rx) = cancel_rx.as_deref_mut() {
            tokio::select! {
                biased;
                _ = rx.changed() => return Err("cancelled".into()),
                res = send_fut => res.map_err(|err| {
                    if err.is_timeout() { "timeout".to_owned() } else { "network".to_owned() }
                })?,
            }
        } else {
            send_fut.await.map_err(|err| {
                if err.is_timeout() {
                    "timeout".to_owned()
                } else {
                    "network".to_owned()
                }
            })?
        };

        if response.status().is_redirection() {
            if hop == MAX_PLUGIN_DOWNLOAD_REDIRECTS {
                return Err("file_unavailable".into());
            }
            let Some(loc) = response
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|v| v.to_str().ok())
            else {
                return Err("file_unavailable".into());
            };
            let next = current
                .join(loc)
                .map_err(|_| "file_unavailable".to_owned())?;
            // Book download mirrors may redirect to dedicated CDN hosts; allow only non-private
            // HTTPS targets (vault cookies/headers remain gated to `manifest.domains` above).
            if !is_safe_public_https_url(&next) {
                return Err("domain_not_allowed".into());
            }
            current = next;
            continue;
        }

        if response.status().as_u16() == 401 || response.status().as_u16() == 403 {
            return Err("auth_required".into());
        }
        if response.status().as_u16() == 429 {
            return Err("rate_limited".into());
        }
        if !response.status().is_success() {
            return Err("file_unavailable".into());
        }
        let mime = response
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_ascii_lowercase();
        if mime.contains("text/html") || mime.contains("application/json") {
            return Err("file_unavailable".into());
        }
        if response
            .content_length()
            .is_some_and(|n| n > MAX_PLUGIN_DOWNLOAD_BYTES as u64)
        {
            return Err("too_large".into());
        }
        return Ok(response);
    }
    Err("file_unavailable".into())
}

/// Download a bounded binary book/file returned by a plugin without buffering it inside
/// the sandbox JS runtime. Target URL must be a safe public HTTPS URL for a `book-download`
/// plugin; vault cookies and auth headers stay bound strictly to exact matching origins
/// declared in `manifest.domains`.
#[tauri::command]
pub async fn plugin_download_file(
    app: AppHandle,
    plugin_id: String,
    url: String,
    headers: Option<HashMap<String, String>>,
) -> Result<ipc::Response, String> {
    ensure_plugin_enabled(&app, &plugin_id)?;
    let manifest = read_installed_manifest(&app, &plugin_id)?;
    let parsed_url = Url::parse(&url).map_err(|_| "domain_not_allowed".to_owned())?;
    if !is_safe_download_target(&parsed_url, &manifest) {
        return Err("domain_not_allowed".into());
    }
    let secrets_dir = crate::plugin_secrets::secrets_root(&app)?;
    let client = crate::http_client::https_only_no_redirect(10, 270)
        .map_err(|_| "network".to_owned())?;
    let custom_headers = headers.unwrap_or_default();

    let mut response = send_plugin_download_request(
        &client,
        &manifest,
        &secrets_dir,
        &plugin_id,
        &url,
        &custom_headers,
        None,
    )
    .await?;

    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| "network".to_owned())? {
        if bytes.len().saturating_add(chunk.len()) > MAX_PLUGIN_DOWNLOAD_BYTES {
            return Err("too_large".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    if bytes.is_empty() {
        return Err("file_unavailable".into());
    }
    Ok(ipc::Response::new(bytes))
}

/// Immediately abort an in-flight `plugin_download_to_temp` transfer.
#[tauri::command]
pub fn plugin_cancel_download(download_id: String) {
    if let Ok(map) = plugin_download_cancels().lock() {
        if let Some(tx) = map.get(&download_id) {
            let _ = tx.send(true);
        }
    }
}

pub(super) fn find_staged_download_file(dl_dir: &Path) -> Result<PathBuf, String> {
    let entries = fs::read_dir(dl_dir).map_err(|_| "download_missing".to_owned())?;
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') {
            continue;
        }
        let path = entry.path();
        if path.is_file() {
            return Ok(path);
        }
    }
    Err("download_missing".into())
}

/// Stream a plugin-resolved file directly to a temporary file under
/// `<app_data_dir>/plugins/.downloads/<download_id>/<safe_file_name>`, emitting
/// `plugin-download-progress` events and honoring `plugin_cancel_download`.
#[tauri::command]
pub async fn plugin_download_to_temp(
    app: AppHandle,
    plugin_id: String,
    url: String,
    file_name: String,
    download_id: String,
    headers: Option<HashMap<String, String>>,
) -> Result<PluginStagedDownload, String> {
    if !is_valid_download_id(&download_id) {
        return Err("invalid_download_id".into());
    }
    ensure_plugin_enabled(&app, &plugin_id)?;
    let manifest = read_installed_manifest(&app, &plugin_id)?;
    let parsed_url = Url::parse(&url).map_err(|_| "domain_not_allowed".to_owned())?;
    if !is_safe_download_target(&parsed_url, &manifest) {
        return Err("domain_not_allowed".into());
    }
    let root = plugins_root(&app)?;
    let secrets_dir = crate::plugin_secrets::secrets_root(&app)?;
    let safe_name = sanitize_download_filename(&file_name);

    let (cancel_tx, mut cancel_rx) = tokio::sync::watch::channel(false);
    {
        let mut map = plugin_download_cancels()
            .lock()
            .map_err(|_| "download_lock_error".to_owned())?;
        if map.contains_key(&download_id) {
            return Err("download_already_active".into());
        }
        map.insert(download_id.clone(), cancel_tx);
    }
    let _cancel_guard = DownloadCancelGuard {
        download_id: download_id.clone(),
    };

    let client = crate::http_client::https_only_no_redirect(10, 270)
        .map_err(|_| "network".to_owned())?;
    let custom_headers = headers.unwrap_or_default();

    let _ = app.emit(
        "plugin-download-progress",
        PluginDownloadProgress {
            download_id: download_id.clone(),
            plugin_id: plugin_id.clone(),
            downloaded_bytes: 0,
            total_bytes: None,
            percent: Some(0),
        },
    );

    let mut response = send_plugin_download_request(
        &client,
        &manifest,
        &secrets_dir,
        &plugin_id,
        &url,
        &custom_headers,
        Some(&mut cancel_rx),
    )
    .await?;

    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());
    let total_bytes = response.content_length();

    let dl_dir = plugin_downloads_root(&root).join(&download_id);
    let _ = tokio::fs::remove_dir_all(&dl_dir).await;
    tokio::fs::create_dir_all(&dl_dir)
        .await
        .map_err(|e| e.to_string())?;
    let part_path = dl_dir.join(".part");
    let file = tokio::fs::File::create(&part_path).await.map_err(|e| e.to_string())?;
    let mut writer = tokio::io::BufWriter::with_capacity(64 * 1024, file);
    let mut downloaded: u64 = 0;
    let mut last_emit = Instant::now();
    let mut last_emitted_bytes: u64 = 0;

    let _ = app.emit(
        "plugin-download-progress",
        PluginDownloadProgress {
            download_id: download_id.clone(),
            plugin_id: plugin_id.clone(),
            downloaded_bytes: 0,
            total_bytes,
            percent: total_bytes.map(|_| 0),
        },
    );

    let stream_result: Result<(), String> = async {
        use tokio::io::AsyncWriteExt as _;
        loop {
            let chunk_opt = tokio::select! {
                biased;
                _ = cancel_rx.changed() => return Err("cancelled".into()),
                res = response.chunk() => res.map_err(|err| {
                    if err.is_timeout() {
                        "timeout".to_owned()
                    } else {
                        "network".to_owned()
                    }
                })?,
            };
            let Some(chunk) = chunk_opt else {
                break;
            };
            downloaded = downloaded.saturating_add(chunk.len() as u64);
            if downloaded > MAX_PLUGIN_DOWNLOAD_BYTES as u64 {
                return Err("too_large".into());
            }
            writer.write_all(&chunk).await.map_err(|e| e.to_string())?;

            if last_emit.elapsed() >= Duration::from_millis(120)
                || downloaded.saturating_sub(last_emitted_bytes) >= 128 * 1024
            {
                last_emit = Instant::now();
                last_emitted_bytes = downloaded;
                let percent = total_bytes.and_then(|total| {
                    if total > 0 {
                        Some(((downloaded.saturating_mul(100)) / total).min(99) as u8)
                    } else {
                        None
                    }
                });
                let _ = app.emit(
                    "plugin-download-progress",
                    PluginDownloadProgress {
                        download_id: download_id.clone(),
                        plugin_id: plugin_id.clone(),
                        downloaded_bytes: downloaded,
                        total_bytes,
                        percent,
                    },
                );
            }
        }
        writer.flush().await.map_err(|e| e.to_string())?;
        Ok(())
    }
    .await;

    drop(writer);
    if let Err(err) = stream_result {
        let _ = tokio::fs::remove_dir_all(&dl_dir).await;
        return Err(err);
    }
    if downloaded == 0 {
        let _ = tokio::fs::remove_dir_all(&dl_dir).await;
        return Err("file_unavailable".into());
    }

    let final_path = dl_dir.join(&safe_name);
    if let Err(err) = tokio::fs::rename(&part_path, &final_path).await {
        let _ = tokio::fs::remove_dir_all(&dl_dir).await;
        return Err(err.to_string());
    }

    let _ = app.emit(
        "plugin-download-progress",
        PluginDownloadProgress {
            download_id: download_id.clone(),
            plugin_id: plugin_id.clone(),
            downloaded_bytes: downloaded,
            total_bytes: total_bytes.or(Some(downloaded)),
            percent: Some(100),
        },
    );

    Ok(PluginStagedDownload {
        download_id,
        path: final_path.to_string_lossy().into_owned(),
        size_bytes: downloaded,
        content_type,
    })
}

/// Copy a streamed temporary plugin download directly to a user-chosen destination path
/// without loading the file into WebView memory.
#[tauri::command]
pub async fn plugin_save_downloaded_file(
    app: AppHandle,
    download_id: String,
    target_path: FilePath,
) -> Result<(), String> {
    if !is_valid_download_id(&download_id) {
        return Err("invalid_download_id".into());
    }
    let root = plugins_root(&app)?;
    let dl_dir = plugin_downloads_root(&root).join(&download_id);
    let dest = target_path
        .into_path()
        .map_err(|_| "invalid_target_path".to_owned())?;
    tauri::async_runtime::spawn_blocking(move || {
        let src = find_staged_download_file(&dl_dir)?;
        fs::copy(&src, &dest)
            .map(|_| ())
            .map_err(|e| format!("保存文件失败: {e}"))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Read a streamed temporary plugin download into an IPC response for import or SAF save.
#[tauri::command]
pub async fn plugin_read_downloaded_file(
    app: AppHandle,
    download_id: String,
) -> Result<ipc::Response, String> {
    if !is_valid_download_id(&download_id) {
        return Err("invalid_download_id".into());
    }
    let root = plugins_root(&app)?;
    let dl_dir = plugin_downloads_root(&root).join(&download_id);
    tauri::async_runtime::spawn_blocking(move || {
        let src = find_staged_download_file(&dl_dir)?;
        fs::read(&src)
            .map(ipc::Response::new)
            .map_err(|e| format!("读取下载文件失败: {e}"))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Remove a temporary streamed plugin download directory once imported or saved.
#[tauri::command]
pub async fn plugin_cleanup_download(app: AppHandle, download_id: String) -> Result<(), String> {
    if !is_valid_download_id(&download_id) {
        return Err("invalid_download_id".into());
    }
    let root = plugins_root(&app)?;
    let dl_dir = plugin_downloads_root(&root).join(&download_id);
    tauri::async_runtime::spawn_blocking(move || {
        if let Err(err) = fs::remove_dir_all(&dl_dir) {
            if err.kind() != io::ErrorKind::NotFound {
                return Err(err.to_string());
            }
        }
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn plugin_storage_get(
    app: AppHandle,
    plugin_id: String,
    key: String,
) -> Result<Option<String>, String> {
    let scoped = plugin_kv_key(&plugin_id, &key)?;
    crate::db::read_database(&app, move |conn| {
        let mut statement = conn.prepare_cached("SELECT value FROM kv WHERE key = ?1")?;
        statement.query_row(params![scoped], |row| row.get(0)).optional()
    })
    .await
}

#[tauri::command]
pub async fn plugin_storage_set(
    app: AppHandle,
    plugin_id: String,
    key: String,
    value: String,
) -> Result<(), String> {
    if value.len() > MAX_PLUGIN_KV_VALUE_BYTES {
        return Err("plugin_storage_value_too_large".into());
    }
    let _ = read_installed_manifest(&app, &plugin_id)?;
    let scoped = plugin_kv_key(&plugin_id, &key)?;
    let start = format!("plugin:{plugin_id}:");
    let end = format!("plugin:{plugin_id};");
    crate::db::with_db(&app, move |conn| {
        let exists = conn
            .query_row(
                "SELECT 1 FROM kv WHERE key = ?1",
                params![scoped],
                |_| Ok(true),
            )
            .optional()
            .map_err(|e| e.to_string())?
            .unwrap_or(false);
        if !exists {
            let count: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM kv WHERE key >= ?1 AND key < ?2",
                    params![start, end],
                    |row| row.get(0),
                )
                .map_err(|e| e.to_string())?;
            if count >= MAX_PLUGIN_KV_KEYS {
                return Err("plugin_storage_quota_exceeded".into());
            }
        }
        conn.execute(
            "INSERT OR REPLACE INTO kv (key, value) VALUES (?1, ?2)",
            params![scoped, value],
        )
        .map(|_| ())
        .map_err(|e| e.to_string())
    })
    .await
}

#[tauri::command]
pub async fn plugin_storage_remove(
    app: AppHandle,
    plugin_id: String,
    key: String,
) -> Result<(), String> {
    let scoped = plugin_kv_key(&plugin_id, &key)?;
    crate::db::with_db(&app, move |conn| {
        conn.execute("DELETE FROM kv WHERE key = ?1", params![scoped])
            .map(|_| ())
            .map_err(|e| e.to_string())
    })
    .await
}

#[allow(clippy::too_many_arguments)]
pub(super) fn rollback_plugin_in_root_with_keys(
    root: &Path,
    plugin_id: &str,
    app_version: &str,
    platform: &str,
    official_keys: &[TrustedOfficialKey<'_>],
    trusted_publisher_keys: &[TrustedPublisherKey],
    bundled_asset_bytes: Option<&[u8]>,
) -> Result<SourceManifest, String> {
    if !is_valid_plugin_id(plugin_id) {
        return Err("invalid_plugin_id".into());
    }
    let _lifecycle_guard = LIFECYCLE_LOCK
        .lock()
        .map_err(|_| "lifecycle_lock_error".to_owned())?;
    let prev_root = root.join(PLUGIN_PREV_ROOT_DIR);
    if fs::symlink_metadata(&prev_root)
        .map(|m| m.file_type().is_symlink())
        .unwrap_or(false)
    {
        return Err("plugin_integrity_mismatch".into());
    }
    let prev_dir = prev_root.join(plugin_id);
    let Ok(prev_meta) = fs::symlink_metadata(&prev_dir) else {
        return Err("no_rollback_available".into());
    };
    if prev_meta.file_type().is_symlink() {
        return Err("plugin_integrity_mismatch".into());
    }
    if !prev_meta.is_dir() {
        return Err("no_rollback_available".into());
    }

    // Crucial security check: verify integrity, digests, trust policy, and signatures
    // BEFORE swapping the snapshot back into place.
    verify_installed_plugin_dir(
        &prev_dir,
        plugin_id,
        official_keys,
        trusted_publisher_keys,
        bundled_asset_bytes,
    )?;
    invalidate_manifest_cache(&prev_dir);
    let prev_manifest = read_manifest_from_dir(&prev_dir)?;
    if prev_manifest.id != plugin_id {
        return Err("plugin_integrity_mismatch".into());
    }
    check_manifest_compatibility(&prev_manifest, app_version, platform)?;

    let dest = root.join(plugin_id);
    let replaced = root.join(format!(".staging-rollback-replace-{}", uuid::Uuid::new_v4()));
    let existed = dest.exists();
    if existed {
        fs::rename(&dest, &replaced).map_err(|e| e.to_string())?;
    }
    if let Err(err) = fs::rename(&prev_dir, &dest) {
        if existed && replaced.exists() {
            let _ = fs::rename(&replaced, &dest);
        }
        return Err(err.to_string());
    }
    if existed && replaced.exists() {
        let _ = fs::remove_dir_all(&replaced);
    }
    invalidate_manifest_cache(&prev_dir);
    invalidate_manifest_cache(&dest);
    Ok(prev_manifest)
}

#[allow(dead_code)]
#[tauri::command]
pub fn plugin_has_rollback(app: AppHandle, plugin_id: String) -> Result<bool, String> {
    if !is_valid_plugin_id(&plugin_id) {
        return Err("invalid_plugin_id".into());
    }
    let root = plugins_root(&app)?;
    let bundled_asset_bytes = read_bundled_default_asset_bytes(&app, &plugin_id);
    Ok(is_rollback_snapshot_usable_with_bundled(
        &root,
        &plugin_id,
        bundled_asset_bytes.as_deref(),
    ))
}

#[allow(dead_code)]
#[tauri::command]
pub async fn plugin_rollback(
    app: AppHandle,
    plugin_id: String,
) -> Result<SourceManifest, String> {
    if !is_valid_plugin_id(&plugin_id) {
        return Err("invalid_plugin_id".into());
    }
    let app_version = app.package_info().version.to_string();
    let platform = current_plugin_platform();
    crate::plugin_secrets::close_plugin_login_window(&app, &plugin_id);
    let root = plugins_root(&app)?;
    let secrets_dir = crate::plugin_secrets::secrets_root(&app)?;
    let bundled_asset_bytes = read_bundled_default_asset_bytes(&app, &plugin_id);
    tauri::async_runtime::spawn_blocking(move || {
        let official_keys = pinned_official_keys();
        let trusted_publisher_keys = explicitly_trusted_publisher_keys();
        let manifest = rollback_plugin_in_root_with_keys(
            &root,
            &plugin_id,
            &app_version,
            platform,
            &official_keys,
            &trusted_publisher_keys,
            bundled_asset_bytes.as_deref(),
        )?;
        let _ = reconcile_vault_for_manifest(&secrets_dir, &manifest);
        Ok(manifest)
    })
    .await
    .map_err(|e| e.to_string())?
}

pub(super) fn uninstall_plugin_files_in_root(
    root: &Path,
    plugin_id: &str,
    secrets_dir: Option<&Path>,
) -> Result<(), String> {
    if !is_valid_plugin_id(plugin_id) {
        return Err("invalid_plugin_id".into());
    }
    let _lifecycle_guard = LIFECYCLE_LOCK
        .lock()
        .map_err(|_| "lifecycle_lock_error".to_owned())?;
    let dest = root.join(plugin_id);
    let backup = root.join(format!("{plugin_id}.bak"));
    let prev = plugin_prev_dir(root, plugin_id);
    invalidate_manifest_cache(&dest);
    invalidate_manifest_cache(&prev);
    if dest.exists() {
        fs::remove_dir_all(&dest).map_err(|e| e.to_string())?;
    }
    if backup.exists() {
        fs::remove_dir_all(&backup).map_err(|e| e.to_string())?;
    }
    if prev.is_dir() {
        fs::remove_dir_all(&prev).map_err(|e| e.to_string())?;
    } else if prev.exists() {
        fs::remove_file(&prev).map_err(|e| e.to_string())?;
    }
    let _ = fs::remove_file(disabled_marker_path(root, plugin_id));
    if let Some(secrets_dir) = secrets_dir {
        crate::plugin_secrets::clear_plugin_secrets(secrets_dir, plugin_id)?;
    }
    Ok(())
}

#[tauri::command]
pub async fn plugin_uninstall(
    app: AppHandle,
    plugin_id: String,
    clear_auth: Option<bool>,
) -> Result<(), String> {
    if !is_valid_plugin_id(&plugin_id) {
        return Err("invalid_plugin_id".into());
    }
    crate::plugin_secrets::close_plugin_login_window(&app, &plugin_id);
    let should_clear_auth = clear_auth.unwrap_or(false);
    let root = plugins_root(&app)?;
    let secrets_dir = if should_clear_auth {
        Some(crate::plugin_secrets::secrets_root(&app)?)
    } else {
        None
    };
    let rm_plugin_id = plugin_id.clone();
    tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
        uninstall_plugin_files_in_root(&root, &rm_plugin_id, secrets_dir.as_deref())
    })
    .await
    .map_err(|e| e.to_string())??;
    let start = format!("plugin:{plugin_id}:");
    let end = format!("plugin:{plugin_id};");
    let session_key = format!("plugin:{plugin_id}:__session");
    crate::db::with_db(&app, move |conn| {
        if should_clear_auth {
            conn.execute(
                "DELETE FROM kv WHERE key >= ?1 AND key < ?2",
                params![start, end],
            )
            .map(|_| ())
            .map_err(|e| e.to_string())
        } else {
            conn.execute(
                "DELETE FROM kv WHERE key >= ?1 AND key < ?2 AND key != ?3",
                params![start, end, session_key],
            )
            .map(|_| ())
            .map_err(|e| e.to_string())
        }
    })
    .await
}

