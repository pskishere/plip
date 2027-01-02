use super::*;


/// Normalize an HTTP/WebDAV ETag for equality comparisons by trimming
/// whitespace, removing an optional weak prefix (`W/` or `w/`), and stripping
/// a single pair of surrounding double quotes.
pub(super) fn normalize_etag_for_compare(raw: &str) -> &str {
    let trimmed = raw.trim();
    let without_weak = trimmed
        .strip_prefix("W/")
        .or_else(|| trimmed.strip_prefix("w/"))
        .unwrap_or(trimmed)
        .trim();
    if without_weak.len() >= 2 && without_weak.starts_with('"') && without_weak.ends_with('"') {
        &without_weak[1..without_weak.len() - 1]
    } else {
        without_weak
    }
}

pub(super) fn is_synthetic_rev(raw: &str) -> bool {
    let trimmed = raw.trim();
    trimmed.starts_with("m:") || trimmed.starts_with("sha256:")
}

pub(super) fn is_valid_sha256_hex(hex: &str) -> bool {
    hex.len() == 64 && hex.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// Split a composite revision token `<base_rev>|sha256:<64-hex>` into its
/// server revision component and optional content SHA-256 digest.
pub(super) fn split_composite_rev(raw: &str) -> (&str, Option<&str>) {
    let trimmed = raw.trim();
    if let Some((base, digest)) = trimmed.rsplit_once(COMPOSITE_SHA256_SEP) {
        let base_trimmed = base.trim();
        if !base_trimmed.is_empty() && is_valid_sha256_hex(digest) {
            return (base_trimmed, Some(digest));
        }
    }
    (trimmed, None)
}

/// Extract a verified 64-hex SHA-256 content digest from either a composite
/// revision (`<etag>|sha256:<hex>`) or a standalone fallback (`sha256:<hex>`).
pub(super) fn rev_content_digest(raw: &str) -> Option<&str> {
    let trimmed = raw.trim();
    if let Some(hex) = trimmed.strip_prefix("sha256:") {
        if is_valid_sha256_hex(hex) {
            return Some(hex);
        }
    }
    split_composite_rev(trimmed).1
}

/// Attach a content SHA-256 digest to a server revision token so equal-length
/// writes within the same wall-clock second remain distinguishable even when a
/// server (such as WsgiDAV 4.4.1) reuses its mtime+size ETag.
pub(super) fn attach_rev_digest(base_rev: String, content_sha256: &str) -> String {
    let trimmed = base_rev.trim();
    if trimmed.starts_with("sha256:") {
        return trimmed.to_owned();
    }
    let (base, _) = split_composite_rev(trimmed);
    format!("{base}{COMPOSITE_SHA256_SEP}{content_sha256}")
}

pub(super) fn format_composite_rev(base_rev: Option<String>, content_sha256: &str) -> String {
    match base_rev {
        Some(base) if !base.trim().is_empty() => attach_rev_digest(base, content_sha256),
        _ => format!("sha256:{content_sha256}"),
    }
}

/// Compare only the base server revision component (ignoring any attached
/// `|sha256:...` digest), tolerating quote/weakness differences between
/// `PROPFIND <getetag>` XML and HTTP `ETag` headers.
pub(super) fn etags_match_base(left: &str, right: &str) -> bool {
    let (left_base, _) = split_composite_rev(left);
    let (right_base, _) = split_composite_rev(right);
    if is_synthetic_rev(left_base) || is_synthetic_rev(right_base) {
        return left_base.trim() == right_base.trim();
    }
    let norm_left = normalize_etag_for_compare(left_base);
    let norm_right = normalize_etag_for_compare(right_base);
    !norm_left.is_empty() && norm_left == norm_right
}

/// Heuristic detecting coarse 1-second mtime+size ETags (such as WsgiDAV's
/// `"<ino>-<unix_seconds>-<size>"` or `"<hash>-<unix_seconds>-<size>"`) where
/// equal-length updates within the same second reuse the identical ETag.
pub(super) fn looks_like_coarse_etag(raw: &str) -> bool {
    let (base, _) = split_composite_rev(raw);
    let opaque = normalize_etag_for_compare(base);
    let mut parts = opaque.rsplit('-');
    let Some(size_part) = parts.next() else {
        return false;
    };
    let Some(mtime_part) = parts.next() else {
        return false;
    };
    let Some(prefix_part) = parts.next() else {
        return false;
    };
    if prefix_part.is_empty()
        || size_part.is_empty()
        || !size_part.bytes().all(|b| b.is_ascii_digit())
    {
        return false;
    }
    let secs_str = mtime_part.strip_suffix(".0").unwrap_or(mtime_part);
    matches!(secs_str.len(), 9 | 10)
        && secs_str.bytes().all(|b| b.is_ascii_digit())
        && secs_str
            .parse::<u64>()
            .is_ok_and(|secs| secs >= 1_000_000_000)
}

/// Compare two WebDAV/cloud revisions while tolerating quote differences
/// between `PROPFIND <getetag>` XML (e.g. unquoted on WsgiDAV) and HTTP `ETag`
/// response headers (quoted per RFC 9110).
///
/// When both revisions carry a `|sha256:...` content digest, those digests must
/// also agree so equal-length rapid writes on coarse-ETag servers never compare
/// equal. When only one side carries a digest (e.g. comparing a stored composite
/// revision with a `PROPFIND` inventory ETag), base ETag comparison still works
/// for inventory cache hits.
pub(crate) fn etags_match(left: &str, right: &str) -> bool {
    let (_, left_sha) = split_composite_rev(left);
    let (_, right_sha) = split_composite_rev(right);
    if let (Some(ls), Some(rs)) = (left_sha, right_sha) {
        if ls != rs {
            return false;
        }
    }
    etags_match_base(left, right)
}

pub(super) fn valid_etag_opaque(opaque: &str) -> bool {
    !opaque.is_empty() && !opaque.bytes().any(|b| b == b'"' || b < 0x20 || b == 0x7f)
}

/// Canonicalize a raw server ETag from HTTP headers or `<D:getetag>` XML into
/// RFC 9110 quoted form (`"..."` or `W/"..."`) so `PUT` and `PROPFIND` yield
/// identical stored revision strings across both Go `x/net/webdav` and WsgiDAV.
pub(super) fn canonicalize_webdav_etag(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed == "*" {
        return None;
    }
    if trimmed.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return None;
    }
    if let Some(rest) = trimmed
        .strip_prefix("W/")
        .or_else(|| trimmed.strip_prefix("w/"))
    {
        let opaque = normalize_etag_for_compare(rest);
        if !valid_etag_opaque(opaque) {
            return None;
        }
        return Some(format!("W/\"{opaque}\""));
    }
    if trimmed.len() >= 2 && trimmed.starts_with('"') && trimmed.ends_with('"') {
        let opaque = &trimmed[1..trimmed.len() - 1];
        if !valid_etag_opaque(opaque) {
            return None;
        }
        return Some(trimmed.to_owned());
    }
    if valid_etag_opaque(trimmed) {
        return Some(format!("\"{trimmed}\""));
    }
    Some(trimmed.to_owned())
}

/// Format a revision as an RFC 9110 strong entity-tag (`"..."`) suitable for
/// `If-Match` / `If-Range`. Returns `None` for weak ETags, wildcards, empty
/// tags, or synthetic fallback revisions (`m:...`, `sha256:...`).
pub(super) fn format_if_match_etag(raw: &str) -> Option<String> {
    let (base, _) = split_composite_rev(raw);
    let trimmed = base.trim();
    if trimmed.is_empty() || trimmed == "*" || is_synthetic_rev(trimmed) {
        return None;
    }
    if trimmed.starts_with("W/") || trimmed.starts_with("w/") {
        return None;
    }
    let opaque = if trimmed.len() >= 2 && trimmed.starts_with('"') && trimmed.ends_with('"') {
        &trimmed[1..trimmed.len() - 1]
    } else {
        trimmed
    };
    if !valid_etag_opaque(opaque) {
        return None;
    }
    Some(format!("\"{opaque}\""))
}

pub(super) fn parse_lock_token_value(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    let inner = trimmed
        .strip_prefix('<')
        .and_then(|s| s.strip_suffix('>'))
        .unwrap_or(trimmed)
        .trim();
    if inner.is_empty()
        || inner
            .bytes()
            .any(|b| b <= 0x20 || b == 0x7f || matches!(b, b'<' | b'>' | b'(' | b')' | b'"'))
    {
        return None;
    }
    Some(inner.to_owned())
}

/// Extract `<locktoken><href>...</href></locktoken>` from an RFC 4918 `LOCK`
/// response body (namespace-agnostic fallback when `Lock-Token` header is omitted).
pub(super) fn parse_lock_token_from_xml(xml: &str) -> Option<String> {
    let bytes = xml.as_bytes();
    let mut pos = 0usize;
    let mut stack: Vec<String> = Vec::new();
    let mut text_buf = String::new();

    while pos < bytes.len() {
        if bytes[pos] == b'<' {
            if xml[pos..].starts_with("<!--") {
                pos = pos + 4 + xml[pos + 4..].find("-->")? + 3;
                continue;
            }
            if xml[pos..].starts_with("<?") {
                pos = pos + 2 + xml[pos + 2..].find("?>")? + 2;
                continue;
            }
            if xml[pos..].starts_with("<![CDATA[") {
                let end = xml[pos + 9..].find("]]>")?;
                text_buf.push_str(&xml[pos + 9..pos + 9 + end]);
                pos = pos + 9 + end + 3;
                continue;
            }
            let rel_end = xml[pos + 1..].find('>')?;
            let tag_inner = xml[pos + 1..pos + 1 + rel_end].trim();
            pos = pos + 1 + rel_end + 1;
            if tag_inner.is_empty() || tag_inner.starts_with('!') {
                continue;
            }
            let is_closing = tag_inner.starts_with('/');
            let is_self_closing = !is_closing && tag_inner.ends_with('/');
            let raw_name = tag_inner
                .trim_start_matches('/')
                .trim_end_matches('/')
                .split_whitespace()
                .next()
                .unwrap_or("");
            let local = xml_local_name(raw_name).to_ascii_lowercase();
            if !is_closing {
                if !is_self_closing {
                    stack.push(local);
                    text_buf.clear();
                }
            } else {
                if local == "href"
                    && stack.len() >= 2
                    && stack[stack.len() - 1] == "href"
                    && stack[stack.len() - 2] == "locktoken"
                {
                    let decoded = decode_xml_entities(text_buf.trim());
                    if let Some(token) = parse_lock_token_value(&decoded) {
                        return Some(token);
                    }
                }
                if let Some(idx) = stack.iter().rposition(|tag| tag == &local) {
                    stack.truncate(idx);
                }
                text_buf.clear();
            }
        } else {
            let next_lt = xml[pos..].find('<').map(|i| pos + i).unwrap_or(bytes.len());
            text_buf.push_str(&xml[pos..next_lt]);
            pos = next_lt;
        }
    }
    None
}

pub(super) enum LockAttempt {
    Acquired(String),
    CreatedEmpty(Option<String>),
    NotFoundOrMissingParent,
    Locked,
    Unsupported,
}

pub(super) async fn try_acquire_webdav_lock(
    session: &Session,
    http: &reqwest::Client,
    url: &str,
) -> Result<LockAttempt, String> {
    if is_no_lock_base(&session.base_url) {
        return Ok(LockAttempt::Unsupported);
    }
    let response = session
        .apply_auth(http.request(webdav_method("LOCK"), url))
        .header("Depth", "0")
        .header("Timeout", "Second-60")
        .header("Content-Type", "application/xml; charset=utf-8")
        .body(LOCK_BODY)
        .send()
        .await
        .map_err(|_| FAILED.to_owned())?;
    let status = response.status();
    let header_token = response
        .headers()
        .get("Lock-Token")
        .and_then(|v| v.to_str().ok())
        .and_then(parse_lock_token_value);
    match status.as_u16() {
        200 | 202 | 204 => {
            let token = if let Some(tok) = header_token {
                Some(tok)
            } else {
                let body = response.text().await.unwrap_or_default();
                parse_lock_token_from_xml(&body)
            };
            Ok(match token {
                Some(tok) => LockAttempt::Acquired(tok),
                None => LockAttempt::Unsupported,
            })
        }
        201 => {
            let token = if let Some(tok) = header_token {
                Some(tok)
            } else {
                let body = response.text().await.unwrap_or_default();
                parse_lock_token_from_xml(&body)
            };
            Ok(LockAttempt::CreatedEmpty(token))
        }
        401 => Err(EXPIRED.to_owned()),
        404 | 409 => Ok(LockAttempt::NotFoundOrMissingParent),
        423 => Ok(LockAttempt::Locked),
        405 | 501 => {
            mark_no_lock_base(&session.base_url);
            Ok(LockAttempt::Unsupported)
        }
        400 | 403 | 412 | 415 | 422 => Ok(LockAttempt::Unsupported),
        _ => {
            check_status(status, false)?;
            Ok(LockAttempt::Unsupported)
        }
    }
}

pub(super) async fn release_webdav_lock(
    session: &Session,
    http: &reqwest::Client,
    url: &str,
    token: &str,
) {
    let _ = session
        .apply_auth(http.request(webdav_method("UNLOCK"), url))
        .header("Lock-Token", format!("<{token}>"))
        .send()
        .await;
}

pub(super) async fn cleanup_lock_created_resource(
    session: &Session,
    http: &reqwest::Client,
    url: &str,
    token: Option<&str>,
) {
    let mut del = session.apply_auth(http.delete(url));
    if let Some(tok) = token {
        del = del.header("If", format!("(<{tok}>)"));
    }
    let _ = del.send().await;
    if let Some(tok) = token {
        release_webdav_lock(session, http, url, tok).await;
    }
}

pub(super) enum VerifiedUpdateOutcome {
    Uploaded(String),
    MissingAtPath,
}

pub(super) async fn verified_update_at_path(
    session: &Session,
    http: &reqwest::Client,
    path: &str,
    bytes: &[u8],
    version: &str,
    expected_digest: &str,
    lock_token: Option<&str>,
) -> Result<VerifiedUpdateOutcome, String> {
    let url = session.item_url(path, false);
    let Some((live_bytes, live_etag)) = webdav_download_path_with_header_etag(session, path).await?
    else {
        return Ok(VerifiedUpdateOutcome::MissingAtPath);
    };
    if let Some(ref etag) = live_etag {
        if !etags_match_base(etag, version) {
            return Err(CONFLICT.to_owned());
        }
    }
    if digest_bytes(&live_bytes) != expected_digest {
        return Err(CONFLICT.to_owned());
    }
    let use_if_match = match live_etag.as_deref() {
        Some(etag) => is_strong_etag(etag),
        None => is_strong_etag(version),
    };
    let if_match = if use_if_match {
        format_if_match_etag(version)
    } else {
        None
    };
    let lock_if_header = lock_token.map(|tok| format!("(<{tok}>)"));
    let response = send_with_retry("upload_sidecar", || {
        let mut req = session
            .apply_auth(http.put(&url))
            .header("Content-Type", "application/octet-stream");
        if let Some(ref etag) = if_match {
            req = req.header("If-Match", etag);
        }
        if let Some(ref if_lock) = lock_if_header {
            req = req.header("If", if_lock);
        }
        req.body(bytes.to_vec()).send()
    })
    .await?;
    if matches!(response.status().as_u16(), 409 | 412 | 423) {
        return Err(CONFLICT.to_owned());
    }
    check_status(response.status(), false)?;
    let header_etag = response
        .headers()
        .get(reqwest::header::ETAG)
        .and_then(|v| v.to_str().ok())
        .and_then(canonicalize_webdav_etag);
    let server_rev = if header_etag.is_some() {
        header_etag
    } else {
        webdav_asset_metadata(session, path)
            .await
            .ok()
            .flatten()
            .and_then(|meta| meta.rev)
    };
    let new_digest = digest_bytes(bytes);
    if new_digest != expected_digest
        && server_rev
            .as_deref()
            .is_some_and(|rev| etags_match_base(rev, version))
    {
        mark_coarse_etag_base(&session.base_url);
    }
    Ok(VerifiedUpdateOutcome::Uploaded(format_composite_rev(
        server_rev,
        &new_digest,
    )))
}

pub(super) fn sidecar_upload_target(
    asset_name: &str,
    existing: Option<(String, Option<String>)>,
    version: Option<&str>,
) -> Result<(String, SidecarUploadMode), String> {
    let foldered = cloud_paths::asset_path(asset_name);
    let Some((existing_path, existing_rev)) = existing else {
        return Ok((foldered, SidecarUploadMode::Create));
    };
    match version {
        None => return Err(CONFLICT.to_owned()),
        Some(version) => {
            let matches = existing_rev
                .as_deref()
                .is_some_and(|rev| etags_match(rev, version));
            if !matches {
                return Err(CONFLICT.to_owned());
            }
        }
    }
    if existing_path == foldered {
        Ok((foldered, SidecarUploadMode::Update))
    } else {
        Ok((foldered, SidecarUploadMode::Move))
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum SidecarUploadMode {
    Create,
    Update,
    Move,
}

pub(super) fn is_strong_etag(value: &str) -> bool {
    format_if_match_etag(value).is_some()
}

pub(super) async fn webdav_upload_sidecar(
    session: &Session,
    asset_name: &str,
    bytes: Vec<u8>,
    version: Option<&str>,
) -> Result<String, String> {
    webdav_upload_sidecar_with_hint(session, asset_name, bytes, version, None).await
}

/// Upload a sidecar with optimistic concurrency.
///
/// Returned revisions embed the uploaded content's SHA-256 alongside the server
/// ETag (`"<etag>"|sha256:<hex>`). On updates where `version` carries an
/// expected content digest, acquire an exclusive RFC 4918 `LOCK` (when
/// supported by the server) and verify the live bytes before `PUT` so servers
/// with coarse 1-second mtime+size ETags (such as WsgiDAV 4.4.1) cannot accept
/// stale equal-length writes.
pub(super) async fn webdav_upload_sidecar_with_hint(
    session: &Session,
    asset_name: &str,
    bytes: Vec<u8>,
    version: Option<&str>,
    known_existing: Option<Option<(String, Option<String>)>>,
) -> Result<String, String> {
    let foldered = cloud_paths::asset_path(asset_name);
    let expected_digest = version.and_then(rev_content_digest);
    let can_skip_preflight = match (&known_existing, version) {
        (Some(None), None) => true,
        (Some(Some((path, Some(rev)))), Some(ver))
            if path == &foldered
                && etags_match(rev, ver)
                && is_strong_etag(rev)
                && is_strong_etag(ver)
                && (expected_digest.is_none()
                    || (asset_name == cloud_paths::JOBS_ASSET
                        && !is_coarse_etag_base(&session.base_url)
                        && !looks_like_coarse_etag(ver))) =>
        {
            true
        }
        _ => false,
    };

    if !can_skip_preflight {
        if let (Some(ver), Some(expected_hex)) = (version, expected_digest) {
            let hint_is_legacy = matches!(&known_existing, Some(Some((p, _))) if p != &foldered);
            if !hint_is_legacy {
                cloud_paths::validate_asset_path(&foldered)?;
                let http = session.http_client(180)?;
                let foldered_url = session.item_url(&foldered, false);
                match try_acquire_webdav_lock(session, &http, &foldered_url).await? {
                    LockAttempt::Acquired(token) => {
                        let outcome = verified_update_at_path(
                            session,
                            &http,
                            &foldered,
                            &bytes,
                            ver,
                            expected_hex,
                            Some(&token),
                        )
                        .await;
                        release_webdav_lock(session, &http, &foldered_url, &token).await;
                        match outcome? {
                            VerifiedUpdateOutcome::Uploaded(rev) => return Ok(rev),
                            VerifiedUpdateOutcome::MissingAtPath => {}
                        }
                    }
                    LockAttempt::CreatedEmpty(token) => {
                        cleanup_lock_created_resource(
                            session,
                            &http,
                            &foldered_url,
                            token.as_deref(),
                        )
                        .await;
                    }
                    LockAttempt::NotFoundOrMissingParent => {}
                    LockAttempt::Locked => return Err(CONFLICT.to_owned()),
                    LockAttempt::Unsupported => {
                        match verified_update_at_path(
                            session,
                            &http,
                            &foldered,
                            &bytes,
                            ver,
                            expected_hex,
                            None,
                        )
                        .await?
                        {
                            VerifiedUpdateOutcome::Uploaded(rev) => return Ok(rev),
                            VerifiedUpdateOutcome::MissingAtPath => {}
                        }
                    }
                }
            }
        }
    }

    let existing = if can_skip_preflight {
        known_existing.flatten()
    } else {
        webdav_existing_asset(session, asset_name).await?
    };
    let existing_path_ref = existing.as_ref().map(|(p, _)| p.clone());
    let existing_is_strong = existing
        .as_ref()
        .and_then(|(_, rev)| rev.as_deref())
        .is_some_and(is_strong_etag);
    let (path, mode) = sidecar_upload_target(asset_name, existing, version)?;
    if matches!(mode, SidecarUploadMode::Update) && !can_skip_preflight && expected_digest.is_some()
    {
        // File was absent when we probed `foldered`, then appeared concurrently.
        return Err(CONFLICT.to_owned());
    }
    if matches!(mode, SidecarUploadMode::Move) {
        if let (Some(expected_hex), Some(legacy_path)) = (expected_digest, existing_path_ref) {
            let Some(live_bytes) = webdav_download_path(session, &legacy_path).await? else {
                return Err(CONFLICT.to_owned());
            };
            if digest_bytes(&live_bytes) != expected_hex {
                return Err(CONFLICT.to_owned());
            }
        }
    }
    cloud_paths::validate_asset_path(&path)?;
    webdav_ensure_folders(session, &path).await?;
    let http = session.http_client(180)?;
    let url = session.item_url(&path, false);
    let if_none_match = matches!(mode, SidecarUploadMode::Create);
    let if_match = match mode {
        SidecarUploadMode::Update if existing_is_strong => version.and_then(format_if_match_etag),
        _ => None,
    };
    let response = send_with_retry("upload_sidecar", || {
        let mut req = session
            .apply_auth(http.put(&url))
            .header("Content-Type", "application/octet-stream");
        if if_none_match {
            req = req.header("If-None-Match", "*");
        } else if let Some(ref etag) = if_match {
            req = req.header("If-Match", etag);
        }
        req.body(bytes.clone()).send()
    })
    .await?;
    if matches!(response.status().as_u16(), 409 | 412 | 423) {
        return Err(CONFLICT.to_owned());
    }
    check_status(response.status(), false)?;
    let header_etag = response
        .headers()
        .get(reqwest::header::ETAG)
        .and_then(|v| v.to_str().ok())
        .and_then(canonicalize_webdav_etag);
    if matches!(mode, SidecarUploadMode::Move) {
        if let Some(legacy) = cloud_paths::legacy_path(asset_name) {
            let _ = webdav_delete_path(session, &legacy).await;
        }
    }
    let server_rev = if header_etag.is_some() {
        header_etag
    } else {
        webdav_asset_metadata(session, &path)
            .await
            .ok()
            .flatten()
            .and_then(|meta| meta.rev)
    };
    let new_digest = digest_bytes(&bytes);
    if matches!(mode, SidecarUploadMode::Update) {
        if let (Some(ver), Some(old_hex)) = (version, expected_digest) {
            if new_digest != old_hex
                && server_rev
                    .as_deref()
                    .is_some_and(|rev| etags_match_base(rev, ver))
            {
                mark_coarse_etag_base(&session.base_url);
            }
        }
    }
    Ok(format_composite_rev(server_rev, &new_digest))
}

pub(super) async fn named_asset_stored(session: &Session, asset_name: &str) -> Result<Option<bool>, String> {
    validate_named_asset_name(asset_name)?;
    match webdav_path_exists(session, &asset_manifest_name(asset_name)).await? {
        Some(true) => return Ok(Some(true)),
        Some(false) => {}
        None => return Ok(None),
    }
    webdav_path_exists(session, asset_name).await
}

pub(super) async fn webdav_path_exists(session: &Session, asset_name: &str) -> Result<Option<bool>, String> {
    for path in cloud_paths::candidate_paths(asset_name) {
        match webdav_path_exists_at(session, &path).await? {
            Some(true) => return Ok(Some(true)),
            Some(false) => continue,
            None => return Ok(None),
        }
    }
    Ok(Some(false))
}

pub(super) async fn webdav_path_exists_at(session: &Session, path: &str) -> Result<Option<bool>, String> {
    cloud_paths::validate_asset_path(path)?;
    let http = session.http_client(30)?;
    let url = session.item_url(path, false);
    let response = send_with_retry("head", || session.apply_auth(http.head(&url)).send()).await?;
    match response.status().as_u16() {
        200..=299 => Ok(Some(true)),
        404 => Ok(Some(false)),
        401 | 403 => Err(EXPIRED.to_owned()),
        _ => Ok(None),
    }
}

pub(super) async fn webdav_download_named(
    session: &Session,
    asset_name: &str,
) -> Result<Option<Vec<u8>>, String> {
    for path in cloud_paths::candidate_paths(asset_name) {
        if let Some(bytes) = webdav_download_path(session, &path).await? {
            return Ok(Some(bytes));
        }
    }
    Ok(None)
}

pub(super) async fn webdav_download_named_with_rev(
    session: &Session,
    asset_name: &str,
) -> Result<Option<(Vec<u8>, Option<String>)>, String> {
    for path in cloud_paths::candidate_paths(asset_name) {
        if let Some(found) = webdav_download_path_with_rev(session, &path).await? {
            return Ok(Some(found));
        }
    }
    Ok(None)
}

pub(super) async fn webdav_download_path(session: &Session, path: &str) -> Result<Option<Vec<u8>>, String> {
    cloud_paths::validate_asset_path(path)?;
    let http = session.http_client(180)?;
    let url = session.item_url(path, false);
    let response =
        send_with_retry("download", || session.apply_auth(http.get(&url)).send()).await?;
    if response.status().as_u16() == 404 {
        return Ok(None);
    }
    check_status(response.status(), false)?;
    let bytes = response.bytes().await.map_err(|_| FAILED.to_owned())?;
    Ok(Some(bytes.to_vec()))
}

pub(super) async fn webdav_download_named_with_header_etag(
    session: &Session,
    asset_name: &str,
) -> Result<Option<(String, Vec<u8>, Option<String>)>, String> {
    for path in cloud_paths::candidate_paths(asset_name) {
        if let Some((bytes, etag)) = webdav_download_path_with_header_etag(session, &path).await? {
            return Ok(Some((path, bytes, etag)));
        }
    }
    Ok(None)
}

pub(super) async fn webdav_download_path_with_header_etag(
    session: &Session,
    path: &str,
) -> Result<Option<(Vec<u8>, Option<String>)>, String> {
    cloud_paths::validate_asset_path(path)?;
    let http = session.http_client(180)?;
    let url = session.item_url(path, false);
    let response =
        send_with_retry("download", || session.apply_auth(http.get(&url)).send()).await?;
    if response.status().as_u16() == 404 {
        return Ok(None);
    }
    check_status(response.status(), false)?;
    let header_etag = response
        .headers()
        .get(reqwest::header::ETAG)
        .and_then(|v| v.to_str().ok())
        .and_then(canonicalize_webdav_etag);
    let bytes = response.bytes().await.map_err(|_| FAILED.to_owned())?.to_vec();
    Ok(Some((bytes, header_etag)))
}

pub(super) async fn webdav_download_path_with_rev(
    session: &Session,
    path: &str,
) -> Result<Option<(Vec<u8>, Option<String>)>, String> {
    let Some((bytes, header_etag)) = webdav_download_path_with_header_etag(session, path).await?
    else {
        return Ok(None);
    };
    let content_digest = digest_bytes(&bytes);
    let base_rev = if header_etag.is_some() {
        header_etag
    } else {
        webdav_asset_metadata(session, path)
            .await
            .ok()
            .flatten()
            .and_then(|meta| meta.rev)
    };
    let rev = Some(format_composite_rev(base_rev, &content_digest));
    Ok(Some((bytes, rev)))
}

pub(super) async fn webdav_file_size_and_etag_at(
    session: &Session,
    path: &str,
) -> Result<Option<(u64, Option<String>)>, String> {
    cloud_paths::validate_asset_path(path)?;
    let http = session.http_client(30)?;
    let url = session.item_url(path, false);
    let response = send_with_retry("head-size", || session.apply_auth(http.head(&url)).send())
        .await?;
    if response.status().as_u16() == 404 {
        return Ok(None);
    }
    check_status(response.status(), false)?;
    let etag = response
        .headers()
        .get(reqwest::header::ETAG)
        .and_then(|v| v.to_str().ok())
        .and_then(canonicalize_webdav_etag);
    if let Some(len) = response
        .headers()
        .get(reqwest::header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<u64>().ok())
    {
        return Ok(Some((len, etag)));
    }
    Ok(webdav_asset_metadata(session, path)
        .await?
        .filter(|e| !e.is_dir)
        .map(|e| (e.size, e.rev.or(etag))))
}

pub(super) async fn webdav_resolve_size_and_etag(
    session: &Session,
    asset_name: &str,
) -> Result<Option<(String, u64, Option<String>)>, String> {
    for path in cloud_paths::candidate_paths(asset_name) {
        if let Some((size, etag)) = webdav_file_size_and_etag_at(session, &path).await? {
            return Ok(Some((path, size, etag)));
        }
    }
    Ok(None)
}

/// Download a large WebDAV asset in resumable 4 MB `Range` chunks into `temp_path`,
/// guarding resume integrity with RFC 9110 `If-Range` when a strong ETag exists.
pub(super) async fn webdav_download_file_resumable(
    session: &Session,
    asset_name: &str,
    temp_path: &Path,
    report: &mut impl FnMut(u64, u64),
) -> Result<Option<u64>, String> {
    const CHUNK_BYTES: u64 = 4 * 1024 * 1024;
    const CHUNK_RETRIES: usize = 3;
    validate_named_asset_name(asset_name)?;
    let Some((path, total, remote_etag)) = webdav_resolve_size_and_etag(session, asset_name).await?
    else {
        return Ok(None);
    };
    let if_range_etag = remote_etag.as_deref().and_then(format_if_match_etag);
    if total == 0 {
        return Ok(None);
    }
    if let Some(parent) = temp_path.parent() {
        std::fs::create_dir_all(parent).map_err(|_| FAILED.to_owned())?;
    }
    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(temp_path)
        .map_err(|_| FAILED.to_owned())?;
    let existing = file.metadata().map_err(|_| FAILED.to_owned())?.len();
    let mut offset = if existing > total {
        file.set_len(0).map_err(|_| FAILED.to_owned())?;
        0
    } else {
        existing
    };
    file.seek(SeekFrom::Start(offset))
        .map_err(|_| FAILED.to_owned())?;
    report(offset, total);

    let url = session.item_url(&path, false);
    let http = session.http_client(120)?;

    while offset < total {
        let end = offset.saturating_add(CHUNK_BYTES - 1).min(total - 1);
        let expected = end - offset + 1;
        let range_header = format!("bytes={offset}-{end}");
        let mut chunk_ok = false;

        for retry in 0..CHUNK_RETRIES {
            file.set_len(offset).map_err(|_| FAILED.to_owned())?;
            file.seek(SeekFrom::Start(offset))
                .map_err(|_| FAILED.to_owned())?;

            let response = send_with_retry("download-range", || {
                let mut req = session
                    .apply_auth(http.get(&url))
                    .header("Range", &range_header);
                if let Some(ref etag) = if_range_etag {
                    req = req.header("If-Range", etag);
                }
                req.send()
            })
            .await?;
            let status = response.status();
            if status.as_u16() == 404 {
                return Ok(None);
            }
            check_status(status, false)?;
            let is_full_body = status.as_u16() == 200;
            if is_full_body && offset > 0 {
                offset = 0;
                file.set_len(0).map_err(|_| FAILED.to_owned())?;
                file.seek(SeekFrom::Start(0))
                    .map_err(|_| FAILED.to_owned())?;
            }
            let target_len = if is_full_body { total } else { expected };
            let mut response = response;
            let mut written = 0u64;
            let mut last_reported = offset;
            let mut stream_err = false;
            loop {
                match response.chunk().await {
                    Ok(Some(bytes)) => {
                        if file.write_all(&bytes).is_err() {
                            return Err(FAILED.to_owned());
                        }
                        written += bytes.len() as u64;
                        let now_received = offset + written;
                        if now_received.saturating_sub(last_reported) >= 256 * 1024
                            || now_received >= total
                        {
                            last_reported = now_received;
                            report(now_received.min(total), total);
                        }
                    }
                    Ok(None) => break,
                    Err(error) => {
                        eprintln!(
                            "[cloud-sync] media chunk {offset}-{end} stream error (attempt {}): {error}",
                            retry + 1
                        );
                        stream_err = true;
                        break;
                    }
                }
            }
            if !stream_err && written == target_len {
                file.flush().map_err(|_| FAILED.to_owned())?;
                offset += written;
                report(offset.min(total), total);
                chunk_ok = true;
                break;
            }
            let _ = file.set_len(offset);
            let _ = file.seek(SeekFrom::Start(offset));
            if retry + 1 < CHUNK_RETRIES {
                tokio::time::sleep(Duration::from_millis(800 * (retry as u64 + 1))).await;
            }
        }
        if !chunk_ok {
            return Err(FAILED.to_owned());
        }
    }
    Ok(Some(total))
}

pub(super) async fn webdav_download_path_to_file(
    session: &Session,
    path: &str,
    file: &mut std::fs::File,
    mut hasher: Option<&mut Sha256>,
) -> Result<Option<u64>, String> {
    cloud_paths::validate_asset_path(path)?;
    let http = session.http_client(900)?;
    let url = session.item_url(path, false);
    let response =
        send_with_retry("download-file", || session.apply_auth(http.get(&url)).send()).await?;
    let status = response.status();
    if status.as_u16() == 404 {
        return Ok(None);
    }
    check_status(status, false)?;
    let mut response = response;
    let mut size = 0u64;
    loop {
        let Some(chunk) = response.chunk().await.map_err(|_| FAILED.to_owned())? else {
            break;
        };
        file.write_all(&chunk).map_err(|_| FAILED.to_owned())?;
        if let Some(h) = hasher.as_deref_mut() {
            h.update(&chunk);
        }
        size += chunk.len() as u64;
    }
    Ok(Some(size))
}

/// Stream one download straight onto disk.
pub(super) async fn webdav_download_to_file(
    session: &Session,
    asset_name: &str,
    file: &mut std::fs::File,
    mut hasher: Option<&mut Sha256>,
) -> Result<Option<u64>, String> {
    for path in cloud_paths::candidate_paths(asset_name) {
        if let Some(size) =
            webdav_download_path_to_file(session, &path, file, hasher.as_deref_mut()).await?
        {
            return Ok(Some(size));
        }
    }
    Ok(None)
}

/// Read one asset onto disk, joining parts when it was split by an older build.
pub(super) async fn load_named_asset_file(
    session: &Session,
    asset_name: &str,
    path: &Path,
) -> Result<Option<()>, String> {
    validate_named_asset_name(asset_name)?;
    let manifest_name = asset_manifest_name(asset_name);
    if let Some(manifest_bytes) = webdav_download_named(session, &manifest_name).await? {
        let manifest: AssetPartsManifest =
            serde_json::from_slice(&manifest_bytes).map_err(|_| FAILED.to_owned())?;
        if manifest.version != 1 || manifest.asset != asset_name {
            return Err(FAILED.to_owned());
        }
        let mut file = std::fs::File::create(path).map_err(|_| FAILED.to_owned())?;
        let mut hasher = Sha256::new();
        let mut size = 0u64;
        for part in &manifest.parts {
            let Some(part_size) =
                webdav_download_to_file(session, part, &mut file, Some(&mut hasher)).await?
            else {
                return Err(FAILED.to_owned());
            };
            size += part_size;
        }
        file.flush().map_err(|_| FAILED.to_owned())?;
        if size != manifest.size || format!("{:x}", hasher.finalize()) != manifest.digest {
            return Err(FAILED.to_owned());
        }
        return Ok(Some(()));
    }
    let mut file = std::fs::File::create(path).map_err(|_| FAILED.to_owned())?;
    let Some(_) = webdav_download_to_file(session, asset_name, &mut file, None).await? else {
        drop(file);
        let _ = std::fs::remove_file(path);
        return Ok(None);
    };
    file.flush().map_err(|_| FAILED.to_owned())?;
    Ok(Some(()))
}

pub(super) async fn webdav_delete_named(session: &Session, asset_name: &str) -> Result<(), String> {
    for path in cloud_paths::candidate_paths(asset_name) {
        webdav_delete_path(session, &path).await?;
    }
    Ok(())
}

pub(super) async fn webdav_delete_path(session: &Session, path: &str) -> Result<(), String> {
    cloud_paths::validate_asset_path(path)?;
    let http = session.http_client(60)?;
    let url = session.item_url(path, false);
    let response =
        send_with_retry("delete", || session.apply_auth(http.delete(&url)).send()).await?;
    if response.status().as_u16() == 404 {
        return Ok(());
    }
    check_status(response.status(), false)?;
    Ok(())
}

/// Upload one file to a folder inside the WebDAV directory.
pub(crate) async fn upload_named_asset_in(
    app: &AppHandle,
    folder: &str,
    asset_name: &str,
    bytes: Vec<u8>,
) -> Result<(), String> {
    validate_named_asset_name(asset_name)?;
    let path = cloud_paths::folder_path(folder, asset_name);
    cloud_paths::validate_asset_path(&path)?;
    let Some(credential) = connected_credential(app)? else {
        return Err(NOT_CONNECTED.to_owned());
    };
    let session = Session::from_credential(&credential)?;
    webdav_upload_path(&session, &path, bytes).await
}

/// Download one file from a folder inside the WebDAV directory.
pub(crate) async fn download_named_asset_in(
    app: &AppHandle,
    folder: &str,
    asset_name: &str,
) -> Result<Option<Vec<u8>>, String> {
    let path = cloud_paths::folder_path(folder, asset_name);
    cloud_paths::validate_asset_path(&path)?;
    let Some(credential) = connected_credential(app)? else {
        return Err(NOT_CONNECTED.to_owned());
    };
    let session = Session::from_credential(&credential)?;
    webdav_download_path(&session, &path).await
}

/// List every independent offline asset inside the connected WebDAV directory.
pub(crate) async fn list_named_assets(app: &AppHandle) -> Result<Vec<String>, String> {
    let Some(credential) = connected_credential(app)? else {
        return Err(NOT_CONNECTED.to_owned());
    };
    let session = Session::from_credential(&credential)?;
    let entries = webdav_list_entries(&session).await?;
    Ok(entries
        .into_iter()
        .filter(|entry| !entry.is_dir)
        .filter(|entry| {
            !entry.name.starts_with("plip-part-v1-") && !entry.name.starts_with("plip-parts-v1-")
        })
        .map(|entry| entry.relative_path)
        .collect())
}
