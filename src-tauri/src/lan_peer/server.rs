use super::*;
use rusqlite::{Connection, OpenFlags, OptionalExtension};
use serde::Deserialize;
use std::io::SeekFrom;
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};
use std::time::Duration;
use tauri::{AppHandle, Manager};
use tokio::fs;
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{watch, Semaphore};
use tokio::time::timeout;

#[cfg(desktop)]
fn live_tts_semaphore() -> &'static Arc<Semaphore> {
    static SEM: OnceLock<Arc<Semaphore>> = OnceLock::new();
    SEM.get_or_init(|| Arc::new(Semaphore::new(2)))
}


#[derive(Debug, PartialEq, Eq)]
enum ResolvedAsset {
    Found {
        path: PathBuf,
        content_type: &'static str,
    },
    Forbidden,
    NotFound,
}

fn is_book_private(app_data_dir: &Path, book_id: &str) -> bool {
    let db_path = app_data_dir.join("plip.db");
    if !db_path.is_file() {
        return false;
    }
    let Ok(conn) = Connection::open_with_flags(
        &db_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    ) else {
        // Fail closed when the database exists but cannot be inspected.
        return true;
    };
    let _ = conn.busy_timeout(Duration::from_millis(1000));
    let _ = conn.execute_batch("PRAGMA query_only = ON;");
    let row: Result<Option<String>, rusqlite::Error> = conn
        .query_row("SELECT data FROM books WHERE id = ?1", [book_id], |r| {
            r.get(0)
        })
        .optional();
    match row {
        Ok(Some(json)) => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct PrivacyCheck {
                #[serde(default)]
                is_private: bool,
            }
            match serde_json::from_str::<PrivacyCheck>(&json) {
                Ok(meta) => meta.is_private,
                Err(_) => true,
            }
        }
        Ok(None) => false,
        Err(_) => true,
    }
}

fn read_audiobook_pack_book_id(pack_dir: &Path) -> Option<String> {
    let manifest_path = pack_dir.join("manifest.json");
    let meta = std::fs::symlink_metadata(&manifest_path).ok()?;
    if !meta.file_type().is_file() {
        return None;
    }
    let raw = std::fs::read_to_string(&manifest_path).ok()?;
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct PackBookRef {
        book_id: String,
    }
    serde_json::from_str::<PackBookRef>(&raw)
        .ok()
        .map(|m| m.book_id)
}

fn ensure_safe_file_within(base_dir: &Path, candidate: &Path) -> ResolvedAsset {
    let meta = match std::fs::symlink_metadata(candidate) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return ResolvedAsset::NotFound,
        Err(_) => return ResolvedAsset::Forbidden,
    };
    if !meta.file_type().is_file() {
        return ResolvedAsset::Forbidden;
    }
    let (Ok(canon_base), Ok(canon_file)) =
        (std::fs::canonicalize(base_dir), std::fs::canonicalize(candidate))
    else {
        return ResolvedAsset::Forbidden;
    };
    if !canon_file.starts_with(&canon_base) {
        return ResolvedAsset::Forbidden;
    }
    ResolvedAsset::Found {
        path: canon_file,
        content_type: "application/octet-stream",
    }
}

fn find_hashed_book_file(
    dir: &Path,
    expected_hash: &str,
    expected_ext: &str,
) -> Option<(String, PathBuf)> {
    let entries = std::fs::read_dir(dir).ok()?;
    for entry in entries.flatten() {
        let Ok(file_name) = entry.file_name().into_string() else {
            continue;
        };
        let Some((stem, ext)) = file_name.rsplit_once('.') else {
            continue;
        };
        if !ext.eq_ignore_ascii_case(expected_ext) || !crate::book_id::valid_book_id(stem) {
            continue;
        }
        if crate::cloud_paths::book_hash(stem) == expected_hash {
            return Some((stem.to_owned(), entry.path()));
        }
    }
    None
}

fn content_type_for_asset(kind: &LanAssetKind) -> &'static str {
    match kind {
        LanAssetKind::AudiobookManifest { .. } => "application/json",
        LanAssetKind::OriginalPdf { .. } => "application/pdf",
        LanAssetKind::OriginalFile { ext, .. } => match ext.as_str() {
            "epub" => "application/epub+zip",
            "txt" => "text/plain; charset=utf-8",
            "md" => "text/markdown; charset=utf-8",
            "html" => "text/html; charset=utf-8",
            _ => "application/octet-stream",
        },
        LanAssetKind::AudiobookChapter { .. } | LanAssetKind::MediaArchive { .. } => {
            "application/octet-stream"
        }
    }
}

fn resolve_local_asset(app_data_dir: &Path, kind: &LanAssetKind) -> ResolvedAsset {
    let content_type = content_type_for_asset(kind);
    match kind {
        LanAssetKind::AudiobookManifest { pack_id } => {
            let root = app_data_dir.join("audiobook_packs");
            let pack_dir = root.join(pack_id);
            let Ok(pack_meta) = std::fs::symlink_metadata(&pack_dir) else {
                return ResolvedAsset::NotFound;
            };
            if !pack_meta.file_type().is_dir() {
                return ResolvedAsset::Forbidden;
            }
            if let Some(book_id) = read_audiobook_pack_book_id(&pack_dir) {
                if is_book_private(app_data_dir, &book_id) {
                    return ResolvedAsset::Forbidden;
                }
            }
            match ensure_safe_file_within(&root, &pack_dir.join("manifest.json")) {
                ResolvedAsset::Found { path, .. } => ResolvedAsset::Found { path, content_type },
                other => other,
            }
        }
        LanAssetKind::AudiobookChapter {
            pack_id,
            chapter_index,
        } => {
            let root = app_data_dir.join("audiobook_packs");
            let pack_dir = root.join(pack_id);
            let Ok(pack_meta) = std::fs::symlink_metadata(&pack_dir) else {
                return ResolvedAsset::NotFound;
            };
            if !pack_meta.file_type().is_dir() {
                return ResolvedAsset::Forbidden;
            }
            if let Some(book_id) = read_audiobook_pack_book_id(&pack_dir) {
                if is_book_private(app_data_dir, &book_id) {
                    return ResolvedAsset::Forbidden;
                }
            }
            // Matches `offline_audiobook::local_chapter_path`: `ch_{index}.plipaud`.
            let chapter_file = pack_dir.join(format!("ch_{chapter_index}.plipaud"));
            match ensure_safe_file_within(&root, &chapter_file) {
                ResolvedAsset::Found { path, .. } => ResolvedAsset::Found { path, content_type },
                other => other,
            }
        }
        LanAssetKind::OriginalPdf { book_hash } => {
            let dir = app_data_dir.join("Originals");
            let Some((book_id, file_path)) = find_hashed_book_file(&dir, book_hash, "pdf") else {
                return ResolvedAsset::NotFound;
            };
            if is_book_private(app_data_dir, &book_id) {
                return ResolvedAsset::Forbidden;
            }
            match ensure_safe_file_within(&dir, &file_path) {
                ResolvedAsset::Found { path, .. } => ResolvedAsset::Found { path, content_type },
                other => other,
            }
        }
        LanAssetKind::OriginalFile { book_hash, ext } => {
            let dir = app_data_dir.join("Originals");
            let Some((book_id, file_path)) = find_hashed_book_file(&dir, book_hash, ext) else {
                return ResolvedAsset::NotFound;
            };
            if is_book_private(app_data_dir, &book_id) {
                return ResolvedAsset::Forbidden;
            }
            match ensure_safe_file_within(&dir, &file_path) {
                ResolvedAsset::Found { path, .. } => ResolvedAsset::Found { path, content_type },
                other => other,
            }
        }
        LanAssetKind::MediaArchive { book_hash } => {
            let dir = app_data_dir.join("MediaArchive");
            let Some((book_id, file_path)) = find_hashed_book_file(&dir, book_hash, "bin") else {
                return ResolvedAsset::NotFound;
            };
            if is_book_private(app_data_dir, &book_id) {
                return ResolvedAsset::Forbidden;
            }
            match ensure_safe_file_within(&dir, &file_path) {
                ResolvedAsset::Found { path, .. } => ResolvedAsset::Found { path, content_type },
                other => other,
            }
        }
    }
}

fn normalize_request_target(raw: &str) -> &str {
    if let Some(rest) = raw
        .strip_prefix("http://")
        .or_else(|| raw.strip_prefix("HTTP://"))
    {
        return rest.find('/').map(|i| &rest[i..]).unwrap_or("/");
    }
    raw
}

fn parse_single_byte_range(header_value: &str, total: u64) -> Option<(u64, u64)> {
    if total == 0 {
        return None;
    }
    let rest = header_value.trim().strip_prefix("bytes=")?;
    if rest.contains(',') {
        return None;
    }
    let (start_str, end_str) = rest.trim().split_once('-')?;
    let start_str = start_str.trim();
    let end_str = end_str.trim();
    if start_str.is_empty() {
        if end_str.is_empty() || !end_str.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        let suffix = end_str.parse::<u64>().ok()?;
        if suffix == 0 {
            return None;
        }
        let clamped = suffix.min(total);
        return Some((total - clamped, total - 1));
    }
    if !start_str.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let start = start_str.parse::<u64>().ok()?;
    if start >= total {
        return None;
    }
    if end_str.is_empty() {
        return Some((start, total - 1));
    }
    if !end_str.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let end = end_str.parse::<u64>().ok()?;
    if end < start {
        return None;
    }
    Some((start, end.min(total - 1)))
}

async fn write_simple_response(
    stream: &mut TcpStream,
    status: &str,
    content_type: &str,
    body: &[u8],
    extra_headers: &str,
    head_only: bool,
) {
    let header = format!(
        "HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n{extra_headers}\r\n",
        body.len()
    );
    let _ = timeout(BODY_WRITE_TIMEOUT, stream.write_all(header.as_bytes())).await;
    if !head_only && !body.is_empty() {
        let _ = timeout(BODY_WRITE_TIMEOUT, stream.write_all(body)).await;
    }
    let _ = stream.flush().await;
    let _ = stream.shutdown().await;
}

async fn serve_file_response(
    stream: &mut TcpStream,
    path: &Path,
    content_type: &str,
    range_header: Option<&str>,
    head_only: bool,
) {
    let Ok(mut file) = fs::File::open(path).await else {
        write_simple_response(
            stream,
            "404 Not Found",
            "application/json",
            br#"{"ok":false,"error":"not_found"}"#,
            "",
            head_only,
        )
        .await;
        return;
    };
    let Ok(meta) = file.metadata().await else {
        write_simple_response(
            stream,
            "404 Not Found",
            "application/json",
            br#"{"ok":false,"error":"not_found"}"#,
            "",
            head_only,
        )
        .await;
        return;
    };
    let total = meta.len();

    let (status, start, length, extra_range_header) = if let Some(raw_range) = range_header {
        let Some((start, end)) = parse_single_byte_range(raw_range, total) else {
            let extra = format!("Accept-Ranges: bytes\r\nContent-Range: bytes */{total}\r\n");
            write_simple_response(
                stream,
                "416 Range Not Satisfiable",
                "application/json",
                b"",
                &extra,
                head_only,
            )
            .await;
            return;
        };
        let len = end - start + 1;
        (
            "206 Partial Content",
            start,
            len,
            format!("Content-Range: bytes {start}-{end}/{total}\r\n"),
        )
    } else {
        ("200 OK", 0, total, String::new())
    };

    let header = format!(
        "HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\nContent-Length: {length}\r\nAccept-Ranges: bytes\r\n{extra_range_header}Cache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n\r\n"
    );
    if timeout(BODY_WRITE_TIMEOUT, stream.write_all(header.as_bytes()))
        .await
        .is_err()
    {
        return;
    }

    if !head_only && length > 0 {
        if start > 0 && file.seek(SeekFrom::Start(start)).await.is_err() {
            return;
        }
        let mut remaining = length;
        let mut buf = vec![0u8; STREAM_CHUNK_BYTES];
        while remaining > 0 {
            let to_read = (buf.len() as u64).min(remaining) as usize;
            let n = match file.read(&mut buf[..to_read]).await {
                Ok(0) | Err(_) => break,
                Ok(n) => n,
            };
            if timeout(BODY_WRITE_TIMEOUT, stream.write_all(&buf[..n]))
                .await
                .is_err()
            {
                return;
            }
            remaining -= n as u64;
        }
    }
    let _ = stream.flush().await;
    let _ = stream.shutdown().await;
}

async fn handle_client(
    mut stream: TcpStream,
    app_data_dir: Arc<PathBuf>,
    expected_token: Arc<String>,
    app: Option<AppHandle>,
) {
    let _ = stream.set_nodelay(true);
    let mut header_buf = Vec::with_capacity(2048);
    let mut chunk = [0u8; 2048];
    let header_end;
    loop {
        match timeout(HEADER_READ_TIMEOUT, stream.read(&mut chunk)).await {
            Ok(Ok(0)) => return,
            Ok(Ok(n)) => {
                header_buf.extend_from_slice(&chunk[..n]);
                if header_buf[0] == 0x16 || !header_buf[0].is_ascii_alphabetic() {
                    write_simple_response(
                        &mut stream,
                        "400 Bad Request",
                        "text/plain; charset=utf-8",
                        b"Plain HTTP only",
                        "",
                        false,
                    )
                    .await;
                    return;
                }
                if let Some(pos) = header_buf.windows(4).position(|w| w == b"\r\n\r\n") {
                    header_end = pos + 4;
                    break;
                }
                if header_buf.len() > MAX_REQUEST_HEADER_BYTES {
                    write_simple_response(
                        &mut stream,
                        "431 Request Header Fields Too Large",
                        "text/plain",
                        b"Headers too large",
                        "",
                        false,
                    )
                    .await;
                    return;
                }
            }
            Ok(Err(_)) | Err(_) => return,
        }
    }

    let header_text = String::from_utf8_lossy(&header_buf[..header_end]);
    let mut lines = header_text.lines();
    let Some(request_line) = lines.next() else {
        return;
    };
    let mut parts = request_line.split_whitespace();
    let (Some(method), Some(raw_target), Some(version), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        write_simple_response(
            &mut stream,
            "400 Bad Request",
            "application/json",
            br#"{"ok":false,"error":"bad_request"}"#,
            "",
            false,
        )
        .await;
        return;
    };
    if !version.starts_with("HTTP/1.") {
        write_simple_response(
            &mut stream,
            "400 Bad Request",
            "application/json",
            br#"{"ok":false,"error":"bad_request"}"#,
            "",
            false,
        )
        .await;
        return;
    }

    let mut auth_header: Option<String> = None;
    let mut duplicate_auth = false;
    let mut range_header: Option<String> = None;
    let mut content_length: Option<usize> = None;
    let mut has_chunked_te = false;
    for line in lines {
        let line = line.trim_end_matches('\r');
        if line.is_empty() {
            break;
        }
        if let Some((k, v)) = line.split_once(':') {
            if k.eq_ignore_ascii_case("authorization") {
                if auth_header.is_some() {
                    duplicate_auth = true;
                } else {
                    auth_header = Some(v.trim().to_owned());
                }
            } else if k.eq_ignore_ascii_case("range") && range_header.is_none() {
                range_header = Some(v.trim().to_owned());
            } else if k.eq_ignore_ascii_case("content-length") && content_length.is_none() {
                content_length = v.trim().parse::<usize>().ok();
            } else if k.eq_ignore_ascii_case("transfer-encoding")
                && v.to_ascii_lowercase().contains("chunked")
            {
                has_chunked_te = true;
            }
        }
    }

    let head_only = method == "HEAD";
    if duplicate_auth || !verify_bearer_auth(auth_header.as_deref(), expected_token.as_str()) {
        write_simple_response(
            &mut stream,
            "401 Unauthorized",
            "application/json",
            br#"{"ok":false,"error":"unauthorized"}"#,
            "WWW-Authenticate: Bearer realm=\"plip-lan-peer\"\r\n",
            head_only,
        )
        .await;
        return;
    }

    let target = normalize_request_target(raw_target);

    if method == "POST" && target == "/live-tts" {
        if has_chunked_te {
            write_simple_response(
                &mut stream,
                "400 Bad Request",
                "application/json",
                br#"{"ok":false,"error":"chunked_unsupported"}"#,
                "",
                false,
            )
            .await;
            return;
        }
        let Some(expected_len) = content_length else {
            write_simple_response(
                &mut stream,
                "411 Length Required",
                "application/json",
                br#"{"ok":false,"error":"length_required"}"#,
                "",
                false,
            )
            .await;
            return;
        };
        if expected_len == 0 || expected_len > LAN_LIVE_TTS_REQUEST_MAX_BYTES {
            write_simple_response(
                &mut stream,
                "413 Payload Too Large",
                "application/json",
                br#"{"ok":false,"error":"payload_too_large"}"#,
                "",
                false,
            )
            .await;
            return;
        }
        let mut body_bytes = header_buf[header_end..].to_vec();
        if body_bytes.len() > expected_len {
            body_bytes.truncate(expected_len);
        }
        while body_bytes.len() < expected_len {
            let remaining = expected_len - body_bytes.len();
            let mut tmp = vec![0u8; remaining.min(2048)];
            match timeout(HEADER_READ_TIMEOUT, stream.read(&mut tmp)).await {
                Ok(Ok(0)) | Ok(Err(_)) | Err(_) => return,
                Ok(Ok(n)) => body_bytes.extend_from_slice(&tmp[..n]),
            }
        }
        let Ok(req) = serde_json::from_slice::<LanLiveTtsRequest>(&body_bytes) else {
            write_simple_response(
                &mut stream,
                "400 Bad Request",
                "application/json",
                br#"{"ok":false,"error":"invalid_json"}"#,
                "",
                false,
            )
            .await;
            return;
        };
        let trimmed_text = req.text.trim();
        if trimmed_text.is_empty()
            || trimmed_text.chars().count() > LAN_LIVE_TTS_TEXT_MAX_CHARS
            || req.voice.trim().is_empty()
            || req.voice.len() > 80
        {
            write_simple_response(
                &mut stream,
                "400 Bad Request",
                "application/json",
                br#"{"ok":false,"error":"invalid_request"}"#,
                "",
                false,
            )
            .await;
            return;
        }

        #[cfg(desktop)]
        {
            let Some(app_handle) = app else {
                write_simple_response(
                    &mut stream,
                    "503 Service Unavailable",
                    "application/json",
                    br#"{"ok":false,"error":"unavailable"}"#,
                    "",
                    false,
                )
                .await;
                return;
            };
            let Some(_permit) = timeout(
                Duration::from_secs(12),
                Arc::clone(live_tts_semaphore()).acquire_owned(),
            )
            .await
            .ok()
            .and_then(|res| res.ok()) else {
                write_simple_response(
                    &mut stream,
                    "503 Service Unavailable",
                    "application/json",
                    br#"{"ok":false,"error":"busy"}"#,
                    "",
                    false,
                )
                .await;
                return;
            };
            let synth = timeout(
                LAN_LIVE_TTS_RESPONSE_TIMEOUT,
                crate::local_tts::synthesize_live_tts_audio(
                    &app_handle,
                    trimmed_text,
                    req.voice.trim(),
                    req.model_variant.as_deref(),
                    req.custom_prompt_text.as_deref(),
                    req.num_steps,
                ),
            )
            .await;
            match synth {
                Ok(Ok((audio_bytes, mime))) => {
                    write_simple_response(&mut stream, "200 OK", mime, &audio_bytes, "", false)
                        .await;
                }
                Ok(Err(err)) => {
                    let body = serde_json::json!({ "ok": false, "error": err }).to_string();
                    write_simple_response(
                        &mut stream,
                        "503 Service Unavailable",
                        "application/json",
                        body.as_bytes(),
                        "",
                        false,
                    )
                    .await;
                }
                Err(_) => {
                    write_simple_response(
                        &mut stream,
                        "504 Gateway Timeout",
                        "application/json",
                        br#"{"ok":false,"error":"timeout"}"#,
                        "",
                        false,
                    )
                    .await;
                }
            }
            return;
        }
        #[cfg(not(desktop))]
        {
            let _ = app;
            write_simple_response(
                &mut stream,
                "503 Service Unavailable",
                "application/json",
                br#"{"ok":false,"error":"unsupported"}"#,
                "",
                false,
            )
            .await;
            return;
        }
    }

    if method != "GET" && method != "HEAD" {
        write_simple_response(
            &mut stream,
            "405 Method Not Allowed",
            "application/json",
            br#"{"ok":false,"error":"method_not_allowed"}"#,
            "Allow: GET, HEAD, POST\r\n",
            false,
        )
        .await;
        return;
    }

    if target == "/health" {
        write_simple_response(
            &mut stream,
            "200 OK",
            "application/json",
            br#"{"ok":true}"#,
            "",
            head_only,
        )
        .await;
        return;
    }

    let Some(raw_asset_name) = target.strip_prefix('/') else {
        write_simple_response(
            &mut stream,
            "403 Forbidden",
            "application/json",
            br#"{"ok":false,"error":"forbidden"}"#,
            "",
            head_only,
        )
        .await;
        return;
    };

    let Ok(asset_kind) = validate_lan_asset_name(raw_asset_name) else {
        write_simple_response(
            &mut stream,
            "403 Forbidden",
            "application/json",
            br#"{"ok":false,"error":"forbidden"}"#,
            "",
            head_only,
        )
        .await;
        return;
    };

    let dir_for_lookup = Arc::clone(&app_data_dir);
    let resolved = tokio::task::spawn_blocking(move || resolve_local_asset(&dir_for_lookup, &asset_kind))
        .await
        .unwrap_or(ResolvedAsset::NotFound);

    match resolved {
        ResolvedAsset::Found { path, content_type } => {
            serve_file_response(
                &mut stream,
                &path,
                content_type,
                range_header.as_deref(),
                head_only,
            )
            .await;
        }
        ResolvedAsset::Forbidden => {
            write_simple_response(
                &mut stream,
                "403 Forbidden",
                "application/json",
                br#"{"ok":false,"error":"forbidden"}"#,
                "",
                head_only,
            )
            .await;
        }
        ResolvedAsset::NotFound => {
            write_simple_response(
                &mut stream,
                "404 Not Found",
                "application/json",
                br#"{"ok":false,"error":"not_found"}"#,
                "",
                head_only,
            )
            .await;
        }
    }
}

pub(super) async fn spawn_server_on(
    bind_addr: (&str, u16),
    app_data_dir: PathBuf,
    token: String,
    app: Option<AppHandle>,
) -> Result<(u16, watch::Sender<bool>), String> {
    let listener = TcpListener::bind(bind_addr)
        .await
        .map_err(|e| format!("failed to bind LAN peer server: {e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("failed to read LAN peer local_addr: {e}"))?
        .port();
    let (shutdown_tx, mut shutdown_rx) = watch::channel(false);
    let dir_arc = Arc::new(app_data_dir);
    let token_arc = Arc::new(token);
    let conn_sem = Arc::new(Semaphore::new(MAX_CONCURRENT_CONNECTIONS));

    tokio::spawn(async move {
        loop {
            tokio::select! {
                changed = shutdown_rx.changed() => {
                    if changed.is_err() || *shutdown_rx.borrow() {
                        break;
                    }
                }
                accept = listener.accept() => {
                    match accept {
                        Ok((stream, _addr)) => {
                            let Ok(permit) = Arc::clone(&conn_sem).try_acquire_owned() else {
                                drop(stream);
                                continue;
                            };
                            let dir_clone = Arc::clone(&dir_arc);
                            let token_clone = Arc::clone(&token_arc);
                            let app_clone = app.clone();
                            tokio::spawn(async move {
                                let _permit = permit;
                                handle_client(stream, dir_clone, token_clone, app_clone).await;
                            });
                        }
                        Err(_) => break,
                    }
                }
            }
        }
    });

    Ok((port, shutdown_tx))
}

/// Start (or reuse if already running with the same secret) the authenticated
/// LAN peer HTTP server bound to `0.0.0.0:0`.
#[tauri::command]
pub async fn lan_peer_start(app: AppHandle, secret: String) -> Result<LanPeerServerInfo, String> {
    let _lifecycle = lifecycle_lock().lock().await;
    let token = derive_lan_peer_token(&secret)?;
    let detected_ips = crate::wifi_transfer::detect_lan_ipv4_candidates();

    {
        let mut guard = state().lock().map_err(|_| "lock poisoned".to_owned())?;
        if let Some(ref mut srv) = guard.server {
            if constant_time_eq(srv.token.as_bytes(), token.as_bytes()) {
                let urls = build_lan_urls(&detected_ips, srv.port);
                srv.urls = urls.clone();
                return Ok(LanPeerServerInfo {
                    port: srv.port,
                    urls,
                    token: srv.token.clone(),
                });
            }
            // Secret changed: shut down previous listener before starting a new one.
            let _ = srv.shutdown_tx.send(true);
            guard.server = None;
        }
    }

    let app_data_dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("failed to resolve app_data_dir: {e}"))?;

    let (port, shutdown_tx) =
        spawn_server_on(("0.0.0.0", 0), app_data_dir, token.clone(), Some(app.clone())).await?;
    let urls = build_lan_urls(&detected_ips, port);

    {
        let mut guard = state().lock().map_err(|_| "lock poisoned".to_owned())?;
        guard.server = Some(RunningLanServer {
            port,
            urls: urls.clone(),
            token: token.clone(),
            shutdown_tx,
        });
    }

    Ok(LanPeerServerInfo { port, urls, token })
}

/// Gracefully stop the local LAN peer HTTP server if running.
#[tauri::command]
pub async fn lan_peer_stop() -> Result<(), String> {
    let _lifecycle = lifecycle_lock().lock().await;
    let mut guard = state().lock().map_err(|_| "lock poisoned".to_owned())?;
    if let Some(srv) = guard.server.take() {
        let _ = srv.shutdown_tx.send(true);
    }
    Ok(())
}

