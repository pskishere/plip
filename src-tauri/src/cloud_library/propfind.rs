use super::*;


pub(super) fn should_skip_dir_name(name: &str) -> bool {
    name.is_empty()
        || name.starts_with('.')
        || name.starts_with('@')
        || name.starts_with('#')
}

/// Only crawl directories that belong to Plip's layout (`books`, `books/<hash>`,
/// `global`, `tmp`), so pointing WebDAV at a shared folder never wastes time
/// traversing unrelated directories.
pub(super) fn is_plip_sync_dir(relative_path: &str) -> bool {
    matches!(
        relative_path,
        cloud_paths::BOOKS_FOLDER | cloud_paths::GLOBAL_FOLDER | cloud_paths::TMP_FOLDER
    ) || cloud_paths::book_folder_of_path(relative_path)
        .is_some_and(|folder| folder == relative_path)
}

pub(super) fn cache_discovered_folder(base_url: &str, folder: &str) {
    if folder.is_empty() {
        return;
    }
    if let Ok(mut guard) = created_folders().lock() {
        if guard.len() >= 8192 {
            guard.clear();
        }
        guard.insert((base_url.to_owned(), folder.to_owned()));
    }
}

/// List all Plip files recursively under the WebDAV base URL.
///
/// Uses a single `PROPFIND Depth: infinity` request when supported, and
/// automatically falls back to bounded-concurrency `Depth: 1` BFS traversal on
/// servers that require finite depth (such as Synology Apache `mod_dav` or
/// Jianguoyun) or silently clamp `Depth: infinity` to `Depth: 1`.
pub(super) async fn webdav_list_entries(session: &Session) -> Result<Vec<WebDavEntry>, String> {
    let http = session.http_client(60)?;
    let known_finite = finite_depth_bases()
        .lock()
        .map(|set| set.contains(&session.base_url))
        .unwrap_or(false);

    if !known_finite {
        let root_url = session.item_url("", true);
        let response = send_with_retry("propfind-infinity", || {
            session
                .apply_auth(http.request(webdav_method("PROPFIND"), &root_url))
                .header("Depth", "infinity")
                .header("Content-Type", "application/xml; charset=utf-8")
                .body(PROPFIND_BODY)
                .send()
        })
        .await?;
        let status = response.status().as_u16();
        if matches!(status, 400 | 403 | 501) {
            if let Ok(mut set) = finite_depth_bases().lock() {
                set.insert(session.base_url.clone());
            }
        } else if status == 404 {
            return Ok(Vec::new());
        } else {
            check_status(response.status(), false)?;
            let body = response.text().await.map_err(|_| FAILED.to_owned())?;
            let entries = parse_multistatus_xml(&body, &session.base_path);
            let mut files = Vec::new();
            let mut depth1_dirs = Vec::new();
            let mut saw_nested = false;
            for entry in entries {
                if entry.relative_path.is_empty() {
                    continue;
                }
                if entry.relative_path.contains('/') {
                    saw_nested = true;
                }
                if entry.is_dir {
                    if is_plip_sync_dir(&entry.relative_path) {
                        cache_discovered_folder(&session.base_url, &entry.relative_path);
                        if !entry.relative_path.contains('/') && !should_skip_dir_name(&entry.name) {
                            depth1_dirs.push(entry.relative_path);
                        }
                    }
                } else if cloud_paths::validate_asset_path(&entry.relative_path).is_ok() {
                    files.push(entry);
                }
            }
            if saw_nested || depth1_dirs.is_empty() {
                return Ok(files);
            }
            // Server may have silently clamped `Depth: infinity` to `Depth: 1`:
            // traverse the discovered top-level directories with `Depth: 1`.
            let nested = webdav_list_bfs(session, &http, depth1_dirs).await?;
            files.extend(nested);
            return Ok(files);
        }
    }

    webdav_list_bfs(session, &http, vec![String::new()]).await
}

/// Bounded-concurrency BFS listing using `PROPFIND Depth: 1`.
pub(super) async fn webdav_list_bfs(
    session: &Session,
    http: &reqwest::Client,
    initial_dirs: Vec<String>,
) -> Result<Vec<WebDavEntry>, String> {
    let mut queue: VecDeque<String> = VecDeque::new();
    let mut visited: HashSet<String> = HashSet::new();
    for dir in initial_dirs {
        let normalized = dir.trim_matches('/').to_owned();
        if visited.insert(normalized.clone()) {
            queue.push_back(normalized);
        }
    }

    let mut files = Vec::new();
    while !queue.is_empty() {
        let mut batch = Vec::with_capacity(LIST_CONCURRENCY);
        while batch.len() < LIST_CONCURRENCY {
            let Some(dir) = queue.pop_front() else {
                break;
            };
            batch.push(dir);
        }
        let mut join_set = tokio::task::JoinSet::new();
        for dir in batch {
            let session_clone = session.clone();
            let http_clone = http.clone();
            join_set.spawn(async move {
                let entries = webdav_propfind_depth1(&session_clone, &http_clone, &dir).await?;
                Ok::<(String, Vec<WebDavEntry>), String>((dir, entries))
            });
        }
        while let Some(joined) = join_set.join_next().await {
            let (parent_dir, entries) = joined.map_err(|_| FAILED.to_owned())??;
            let parent_depth = if parent_dir.is_empty() {
                0
            } else {
                parent_dir.matches('/').count() + 1
            };
            for entry in entries {
                if entry.relative_path.is_empty() || entry.relative_path == parent_dir {
                    continue;
                }
                if entry.is_dir {
                    if parent_depth + 1 < MAX_TRAVERSAL_DEPTH
                        && !should_skip_dir_name(&entry.name)
                        && is_plip_sync_dir(&entry.relative_path)
                        && cloud_paths::validate_asset_path(&entry.relative_path).is_ok()
                        && visited.insert(entry.relative_path.clone())
                    {
                        cache_discovered_folder(&session.base_url, &entry.relative_path);
                        queue.push_back(entry.relative_path);
                    }
                } else if cloud_paths::validate_asset_path(&entry.relative_path).is_ok() {
                    files.push(entry);
                }
            }
        }
    }
    Ok(files)
}

/// Targeted listing that ONLY `PROPFIND Depth: 1`s `global/` and each requested
/// `books/<hash>/` directory (with a flat-root fallback for any book whose
/// foldered sidecar was not present), avoiding BFS traversal of untouched books.
pub(super) async fn webdav_list_targeted_entries(
    session: &Session,
    book_hashes: &[String],
) -> Result<Vec<WebDavEntry>, String> {
    let http = session.http_client(60)?;
    let mut dirs: Vec<String> = Vec::with_capacity(book_hashes.len() + 1);
    let mut seen: HashSet<String> = HashSet::new();
    let global_dir = cloud_paths::GLOBAL_FOLDER.to_owned();
    if seen.insert(global_dir.clone()) {
        dirs.push(global_dir);
    }
    let mut valid_hashes: Vec<String> = Vec::new();
    for hash in book_hashes {
        if hash.len() == 32 && hash.bytes().all(|b| b.is_ascii_hexdigit()) {
            let folder = format!("{}/{hash}", cloud_paths::BOOKS_FOLDER);
            if seen.insert(folder.clone()) {
                dirs.push(folder);
                valid_hashes.push(hash.clone());
            }
        }
    }

    let mut files = Vec::new();
    let mut found_sidecars: HashSet<String> = HashSet::new();
    let mut queue: VecDeque<String> = dirs.into_iter().collect();
    while !queue.is_empty() {
        let mut batch = Vec::with_capacity(LIST_CONCURRENCY);
        while batch.len() < LIST_CONCURRENCY {
            let Some(dir) = queue.pop_front() else {
                break;
            };
            batch.push(dir);
        }
        let mut join_set = tokio::task::JoinSet::new();
        for dir in batch {
            let session_clone = session.clone();
            let http_clone = http.clone();
            join_set.spawn(async move {
                let entries = webdav_propfind_depth1(&session_clone, &http_clone, &dir).await?;
                Ok::<(String, Vec<WebDavEntry>), String>((dir, entries))
            });
        }
        while let Some(joined) = join_set.join_next().await {
            let (parent_dir, entries) = joined.map_err(|_| FAILED.to_owned())??;
            if !entries.is_empty() {
                cache_discovered_folder(&session.base_url, &parent_dir);
            }
            for entry in entries {
                if entry.relative_path.is_empty() || entry.relative_path == parent_dir || entry.is_dir {
                    continue;
                }
                if cloud_paths::validate_asset_path(&entry.relative_path).is_ok() {
                    if entry.name.starts_with("plip-book-v2-") && entry.name.ends_with(".json") {
                        found_sidecars.insert(entry.name.clone());
                    }
                    files.push(entry);
                }
            }
        }
    }

    // Flat-root fallback only for targeted books missing from `books/<hash>/`.
    for hash in valid_hashes {
        let sidecar_name = format!("plip-book-v2-{hash}.json");
        if found_sidecars.contains(&sidecar_name) {
            continue;
        }
        if let Some(entry) = webdav_asset_metadata(session, &sidecar_name).await? {
            if !entry.is_dir && cloud_paths::validate_asset_path(&entry.relative_path).is_ok() {
                files.push(entry);
            }
        }
    }

    Ok(files)
}

pub(super) async fn webdav_propfind_depth1(
    session: &Session,
    http: &reqwest::Client,
    dir: &str,
) -> Result<Vec<WebDavEntry>, String> {
    let url = session.item_url(dir, true);
    let response = send_with_retry("propfind-depth1", || {
        session
            .apply_auth(http.request(webdav_method("PROPFIND"), &url))
            .header("Depth", "1")
            .header("Content-Type", "application/xml; charset=utf-8")
            .body(PROPFIND_BODY)
            .send()
    })
    .await?;
    if response.status().as_u16() == 404 {
        return Ok(Vec::new());
    }
    check_status(response.status(), false)?;
    let body = response.text().await.map_err(|_| FAILED.to_owned())?;
    Ok(parse_multistatus_xml(&body, &session.base_path))
}

// ============================================================================
// WebDAV XML Multistatus Parser (RFC 4918)
// ============================================================================

/// Strip XML namespace prefix (`D:href`, `lp1:getetag`, `href` -> `href`).
pub(super) fn xml_local_name(raw_name: &str) -> &str {
    raw_name.rsplit(':').next().unwrap_or(raw_name)
}

/// Decode standard XML character & named entities.
pub(super) fn decode_xml_entities(input: &str) -> String {
    if !input.contains('&') {
        return input.to_owned();
    }
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(amp) = rest.find('&') {
        out.push_str(&rest[..amp]);
        let after = &rest[amp + 1..];
        let Some(semi) = after.find(';') else {
            out.push('&');
            rest = after;
            continue;
        };
        let entity = &after[..semi];
        match entity {
            "amp" => out.push('&'),
            "lt" => out.push('<'),
            "gt" => out.push('>'),
            "quot" => out.push('"'),
            "apos" => out.push('\''),
            _ if entity.starts_with("#x") || entity.starts_with("#X") => {
                if let Some(ch) = u32::from_str_radix(&entity[2..], 16)
                    .ok()
                    .and_then(char::from_u32)
                {
                    out.push(ch);
                }
            }
            _ if entity.starts_with('#') => {
                if let Some(ch) = entity[1..].parse::<u32>().ok().and_then(char::from_u32) {
                    out.push(ch);
                }
            }
            _ => {
                out.push('&');
                out.push_str(entity);
                out.push(';');
            }
        }
        rest = &after[semi + 1..];
    }
    out.push_str(rest);
    out
}

/// Convert an HTTP-date (`Fri, 27 Nov 2026 22:07:03 GMT`) or ISO-8601 timestamp
/// into sortable UTC ISO-8601 (`2026-11-27T22:07:03Z`).
pub(super) fn normalize_modified_timestamp(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    // Already ISO-8601 (`2026-11-27T22:07:03Z` or similar).
    if trimmed.len() >= 19
        && trimmed.as_bytes().get(4) == Some(&b'-')
        && trimmed.as_bytes().get(7) == Some(&b'-')
        && trimmed.as_bytes().get(10) == Some(&b'T')
    {
        return trimmed.to_owned();
    }
    // RFC 1123: `Fri, 27 Nov 2026 22:07:03 GMT`
    let after_comma = trimmed.split_once(',').map(|(_, r)| r.trim()).unwrap_or(trimmed);
    let parts: Vec<&str> = after_comma.split_whitespace().collect();
    if parts.len() >= 4 {
        let day = parts[0].parse::<u32>().ok();
        let month = match parts[1].to_ascii_lowercase().as_str() {
            "jan" => Some(1u32),
            "feb" => Some(2),
            "mar" => Some(3),
            "apr" => Some(4),
            "may" => Some(5),
            "jun" => Some(6),
            "jul" => Some(7),
            "aug" => Some(8),
            "sep" => Some(9),
            "oct" => Some(10),
            "nov" => Some(11),
            "dec" => Some(12),
            _ => None,
        };
        let year = parts[2].parse::<u32>().ok();
        let time = parts[3];
        if let (Some(day), Some(month), Some(year)) = (day, month, year) {
            if time.len() == 8 && time.as_bytes()[2] == b':' && time.as_bytes()[5] == b':' {
                return format!("{year:04}-{month:02}-{day:02}T{time}Z");
            }
        }
    }
    String::new()
}

pub(super) fn href_to_relative_path(href: &str, base_path: &str) -> Option<String> {
    let trimmed = href.trim();
    if trimmed.is_empty() {
        return None;
    }
    let raw_path = if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        Url::parse(trimmed).ok()?.path().to_owned()
    } else {
        trimmed.split('?').next().unwrap_or(trimmed).to_owned()
    };
    let decoded = decode_url_path(&raw_path);
    if base_path.is_empty() {
        return Some(decoded.trim_matches('/').to_owned());
    }
    if decoded == base_path {
        return Some(String::new());
    }
    let prefix = format!("{base_path}/");
    decoded
        .strip_prefix(&prefix)
        .map(|rest| rest.trim_matches('/').to_owned())
}

#[derive(Default)]
pub(super) struct PropStatAcc {
    status: String,
    is_dir: bool,
    etag: Option<String>,
    size: Option<u64>,
    last_modified: Option<String>,
}

/// Parse a WebDAV `207 Multi-Status` XML body into normalized `WebDavEntry` items.
///
/// Namespace-agnostic: works identically with Apache/Synology (`D:`/`lp1:`),
/// Nextcloud/sabre (`d:`), Jianguoyun, nginx, Caddy, rclone, and Alist.
pub(super) fn parse_multistatus_xml(xml: &str, base_path: &str) -> Vec<WebDavEntry> {
    let mut entries = Vec::new();
    let bytes = xml.as_bytes();
    let mut pos = 0usize;
    let mut stack: Vec<String> = Vec::new();

    let mut in_response = false;
    let mut href = String::new();
    let mut resp_is_dir = false;
    let mut resp_etag: Option<String> = None;
    let mut resp_size: u64 = 0;
    let mut resp_modified = String::new();

    let mut in_propstat = false;
    let mut propstat = PropStatAcc::default();
    let mut text_buf = String::new();

    while pos < bytes.len() {
        if bytes[pos] == b'<' {
            // Comments: <!-- ... -->
            if xml[pos..].starts_with("<!--") {
                if let Some(end) = xml[pos + 4..].find("-->") {
                    pos = pos + 4 + end + 3;
                    continue;
                }
                break;
            }
            // Processing instructions / XML declaration: <? ... ?>
            if xml[pos..].starts_with("<?") {
                if let Some(end) = xml[pos + 2..].find("?>") {
                    pos = pos + 2 + end + 2;
                    continue;
                }
                break;
            }
            // CDATA: <![CDATA[ ... ]]>
            if xml[pos..].starts_with("<![CDATA[") {
                if let Some(end) = xml[pos + 9..].find("]]>") {
                    text_buf.push_str(&xml[pos + 9..pos + 9 + end]);
                    pos = pos + 9 + end + 3;
                    continue;
                }
                break;
            }
            let Some(rel_end) = xml[pos + 1..].find('>') else {
                break;
            };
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
                if local == "response" {
                    in_response = true;
                    href.clear();
                    resp_is_dir = false;
                    resp_etag = None;
                    resp_size = 0;
                    resp_modified.clear();
                } else if in_response && local == "propstat" {
                    in_propstat = true;
                    propstat = PropStatAcc::default();
                } else if in_propstat
                    && local == "collection"
                    && stack.last().map(String::as_str) == Some("resourcetype")
                {
                    propstat.is_dir = true;
                }

                if !is_self_closing {
                    stack.push(local);
                    text_buf.clear();
                }
            } else {
                let text = decode_xml_entities(text_buf.trim());
                if in_response {
                    match local.as_str() {
                        "href" if stack.len() >= 2 && stack[stack.len() - 2] == "response" => {
                            if href.is_empty() {
                                href = text;
                            }
                        }
                        "status" if in_propstat => {
                            propstat.status = text;
                        }
                        "getetag" if in_propstat => {
                            if let Some(etag) = canonicalize_webdav_etag(&text) {
                                propstat.etag = Some(etag);
                            }
                        }
                        "getcontentlength" if in_propstat => {
                            if let Ok(n) = text.parse::<u64>() {
                                propstat.size = Some(n);
                            }
                        }
                        "getlastmodified" if in_propstat => {
                            if !text.is_empty() {
                                propstat.last_modified = Some(text);
                            }
                        }
                        "propstat" if in_propstat => {
                            let ok = propstat.status.is_empty()
                                || propstat.status.contains(" 200 ");
                            if ok {
                                if propstat.is_dir {
                                    resp_is_dir = true;
                                }
                                if let Some(etag) = propstat.etag.take() {
                                    resp_etag = Some(etag);
                                }
                                if let Some(size) = propstat.size {
                                    resp_size = size;
                                }
                                if let Some(lm) = propstat.last_modified.take() {
                                    resp_modified = normalize_modified_timestamp(&lm);
                                }
                            }
                            in_propstat = false;
                        }
                        "response" => {
                            if let Some(rel_path) = href_to_relative_path(&href, base_path) {
                                let name = rel_path
                                    .rsplit('/')
                                    .next()
                                    .unwrap_or("")
                                    .to_owned();
                                let rev = resp_etag.take().or_else(|| {
                                    if !resp_modified.is_empty() || resp_size > 0 {
                                        Some(format!("m:{resp_modified}:{resp_size}"))
                                    } else {
                                        None
                                    }
                                });
                                entries.push(WebDavEntry {
                                    name,
                                    relative_path: rel_path,
                                    is_dir: resp_is_dir,
                                    rev,
                                    size: resp_size,
                                    modified: std::mem::take(&mut resp_modified),
                                });
                            }
                            in_response = false;
                            in_propstat = false;
                        }
                        _ => {}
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

    entries
}
