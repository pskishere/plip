use super::upload::{sanitize_filename, staged_file_path, upload_html, validate_upload_filename};
use super::*;
use percent_encoding::percent_decode_str;
use tauri::{AppHandle, Emitter};
use tokio::fs;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::time::timeout;

#[derive(Clone, Copy)]
enum UnreadBodyHint {
    /// Request had no body or its full body was already read.
    None,
    /// Exact number of remaining request body bytes declared by `Content-Length`.
    Exact(u64),
    /// Unknown remaining request bytes (chunked, oversized headers, or `Expect: 100-continue`).
    Unknown,
}

/// Drain unread request bytes after half-closing the write side (`shutdown`) so the OS TCP stack
/// does not emit a `RST` when closing a socket with unread bytes in the receive buffer or in flight.
async fn drain_unread_request_body(stream: &mut TcpStream, hint: UnreadBodyHint) {
    let mut discard = [0u8; 16 * 1024];
    match hint {
        UnreadBodyHint::None => {
            // Non-blocking drain of any trailing bytes already buffered in the kernel without waiting.
            let mut drained: u64 = 0;
            while drained < MAX_ERROR_DRAIN_BYTES {
                match stream.try_read(&mut discard) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => drained = drained.saturating_add(n as u64),
                }
            }
        }
        UnreadBodyHint::Exact(remaining) => {
            if remaining == 0 {
                return;
            }
            let target = remaining.min(MAX_ERROR_DRAIN_BYTES);
            let deadline = tokio::time::Instant::now() + ERROR_DRAIN_TOTAL_TIMEOUT;
            let mut drained: u64 = 0;
            while drained < target {
                let Some(left_time) = deadline.checked_duration_since(tokio::time::Instant::now())
                else {
                    break;
                };
                if left_time.is_zero() {
                    break;
                }
                let step_timeout = left_time.min(ERROR_DRAIN_READ_TIMEOUT);
                let to_read = (discard.len() as u64).min(target - drained) as usize;
                match timeout(step_timeout, stream.read(&mut discard[..to_read])).await {
                    Ok(Ok(0)) | Ok(Err(_)) | Err(_) => break,
                    Ok(Ok(n)) => drained = drained.saturating_add(n as u64),
                }
            }
        }
        UnreadBodyHint::Unknown => {
            let deadline = tokio::time::Instant::now() + ERROR_DRAIN_TOTAL_TIMEOUT;
            let mut drained: u64 = 0;
            while drained < MAX_ERROR_DRAIN_BYTES {
                let Some(left_time) = deadline.checked_duration_since(tokio::time::Instant::now())
                else {
                    break;
                };
                if left_time.is_zero() {
                    break;
                }
                let step_timeout = left_time.min(ERROR_DRAIN_IDLE_TIMEOUT);
                match timeout(step_timeout, stream.read(&mut discard)).await {
                    Ok(Ok(0)) | Ok(Err(_)) | Err(_) => break,
                    Ok(Ok(n)) => drained = drained.saturating_add(n as u64),
                }
            }
        }
    }
}

async fn write_http_response_with_drain(
    stream: &mut TcpStream,
    status: &str,
    content_type: &str,
    body: &[u8],
    extra_headers: &str,
    head_only: bool,
    unread_body: UnreadBodyHint,
) {
    let header = format!(
        "HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\nAccess-Control-Allow-Origin: *\r\n{extra_headers}\r\n",
        body.len()
    );
    let _ = stream.write_all(header.as_bytes()).await;
    if !head_only && !body.is_empty() {
        let _ = stream.write_all(body).await;
    }
    let _ = stream.flush().await;
    let _ = stream.shutdown().await;
    drain_unread_request_body(stream, unread_body).await;
}

async fn write_http_response(
    stream: &mut TcpStream,
    status: &str,
    content_type: &str,
    body: &[u8],
    extra_headers: &str,
    head_only: bool,
) {
    write_http_response_with_drain(
        stream,
        status,
        content_type,
        body,
        extra_headers,
        head_only,
        UnreadBodyHint::None,
    )
    .await;
}

enum ChunkedReadError {
    TooLarge,
    Malformed,
    Io,
}

async fn read_chunked_body(
    stream: &mut TcpStream,
    initial: &[u8],
    out: &mut fs::File,
) -> Result<u64, ChunkedReadError> {
    let mut pending = initial.to_vec();
    let mut total: u64 = 0;
    let mut tmp = vec![0u8; 64 * 1024];

    async fn ensure_bytes(
        stream: &mut TcpStream,
        pending: &mut Vec<u8>,
        tmp: &mut [u8],
        min_len: usize,
    ) -> Result<(), ChunkedReadError> {
        while pending.len() < min_len {
            match timeout(BODY_CHUNK_TIMEOUT, stream.read(tmp)).await {
                Ok(Ok(0)) => return Err(ChunkedReadError::Malformed),
                Ok(Ok(n)) => pending.extend_from_slice(&tmp[..n]),
                Ok(Err(_)) | Err(_) => return Err(ChunkedReadError::Io),
            }
        }
        Ok(())
    }

    loop {
        let line_end = loop {
            if let Some(pos) = pending.windows(2).position(|w| w == b"\r\n") {
                break pos;
            }
            if pending.len() > 8192 {
                return Err(ChunkedReadError::Malformed);
            }
            match timeout(BODY_CHUNK_TIMEOUT, stream.read(&mut tmp)).await {
                Ok(Ok(0)) => return Err(ChunkedReadError::Malformed),
                Ok(Ok(n)) => pending.extend_from_slice(&tmp[..n]),
                Ok(Err(_)) | Err(_) => return Err(ChunkedReadError::Io),
            }
        };

        let size_line = String::from_utf8_lossy(&pending[..line_end]);
        let size_hex = size_line.split(';').next().unwrap_or("").trim();
        let chunk_size =
            u64::from_str_radix(size_hex, 16).map_err(|_| ChunkedReadError::Malformed)?;
        pending.drain(..line_end + 2);

        if chunk_size == 0 {
            return Ok(total);
        }
        if total.saturating_add(chunk_size) > MAX_UPLOAD_BYTES {
            return Err(ChunkedReadError::TooLarge);
        }

        let mut remaining = chunk_size;
        while remaining > 0 {
            if pending.is_empty() {
                match timeout(BODY_CHUNK_TIMEOUT, stream.read(&mut tmp)).await {
                    Ok(Ok(0)) => return Err(ChunkedReadError::Malformed),
                    Ok(Ok(n)) => pending.extend_from_slice(&tmp[..n]),
                    Ok(Err(_)) | Err(_) => return Err(ChunkedReadError::Io),
                }
            }
            let take = (pending.len() as u64).min(remaining) as usize;
            out.write_all(&pending[..take])
                .await
                .map_err(|_| ChunkedReadError::Io)?;
            pending.drain(..take);
            remaining -= take as u64;
            total += take as u64;
        }

        ensure_bytes(stream, &mut pending, &mut tmp, 2).await?;
        if &pending[..2] != b"\r\n" {
            return Err(ChunkedReadError::Malformed);
        }
        pending.drain(..2);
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

pub(super) async fn handle_client_with_callback<F>(
    mut stream: TcpStream,
    dir: PathBuf,
    uploaded_count: Arc<Mutex<usize>>,
    on_uploaded: F,
) where
    F: FnOnce(WifiUploadedFileEvent),
{
    let _ = stream.set_nodelay(true);
    let mut header_buf = Vec::with_capacity(4096);
    let mut chunk = [0u8; 4096];
    let header_end;
    loop {
        match timeout(HEADER_READ_TIMEOUT, stream.read(&mut chunk)).await {
            Ok(Ok(0)) => return,
            Ok(Ok(n)) => {
                header_buf.extend_from_slice(&chunk[..n]);
                // Reject TLS ClientHello (0x16 ...) or non-HTTP binary data immediately
                // instead of waiting 30s for \r\n\r\n, so browsers with HTTPS-First Mode
                // fail TLS in <1ms and fall back cleanly to http://.
                if header_buf[0] == 0x16 || !header_buf[0].is_ascii_alphabetic() {
                    write_http_response(
                        &mut stream,
                        "400 Bad Request",
                        "text/plain; charset=utf-8",
                        b"Plain HTTP only: please open http:// instead of https://",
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
                if header_buf.len() > 32 * 1024 {
                    write_http_response_with_drain(
                        &mut stream,
                        "431 Request Header Fields Too Large",
                        "text/plain",
                        b"Headers too large",
                        "",
                        false,
                        UnreadBodyHint::Unknown,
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
    let request_line = match lines.next() {
        Some(line) => line,
        None => return,
    };
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or("");
    let target = normalize_request_target(parts.next().unwrap_or("/"));

    let mut content_length: Option<u64> = None;
    let mut is_chunked = false;
    let mut expects_continue = false;
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            if k.eq_ignore_ascii_case("content-length") {
                content_length = v.trim().parse::<u64>().ok();
            } else if k.eq_ignore_ascii_case("transfer-encoding")
                && v.to_ascii_lowercase().contains("chunked")
            {
                is_chunked = true;
            } else if k.eq_ignore_ascii_case("expect")
                && v.trim().eq_ignore_ascii_case("100-continue")
            {
                expects_continue = true;
            }
        }
    }

    let initial_body_len = (header_buf.len() - header_end) as u64;
    let unread_body_hint = if (expects_continue && initial_body_len == 0) || is_chunked {
        UnreadBodyHint::Unknown
    } else if let Some(len) = content_length {
        UnreadBodyHint::Exact(len.saturating_sub(initial_body_len))
    } else {
        UnreadBodyHint::None
    };

    if method == "OPTIONS" {
        write_http_response(
            &mut stream,
            "204 No Content",
            "text/plain",
            b"",
            "Access-Control-Allow-Methods: GET, HEAD, POST, OPTIONS\r\nAccess-Control-Allow-Headers: Content-Type\r\n",
            false,
        )
        .await;
        return;
    }

    if (method == "GET" || method == "HEAD") && (target == "/" || target.starts_with("/?")) {
        write_http_response(
            &mut stream,
            "200 OK",
            "text/html; charset=utf-8",
            upload_html().as_bytes(),
            "Cache-Control: no-store\r\n",
            method == "HEAD",
        )
        .await;
        return;
    }

    if (method == "GET" || method == "HEAD") && (target == "/health" || target == "/ping") {
        write_http_response(
            &mut stream,
            "200 OK",
            "application/json",
            br#"{"ok":true}"#,
            "Cache-Control: no-store\r\n",
            method == "HEAD",
        )
        .await;
        return;
    }

    if method == "POST" && target.starts_with("/upload") {
        let raw_name = target
            .split_once('?')
            .and_then(|(_, q)| {
                q.split('&').find_map(|pair| {
                    let (k, v) = pair.split_once('=')?;
                    if k == "name" {
                        Some(percent_decode_str(v).decode_utf8_lossy().into_owned())
                    } else {
                        None
                    }
                })
            })
            .unwrap_or_default();
        let file_name = if raw_name.trim().is_empty() {
            String::new()
        } else {
            sanitize_filename(&raw_name)
        };
        if let Err(code) = validate_upload_filename(
            &file_name,
            cfg!(any(target_os = "ios", target_os = "android")),
        ) {
            let body = format!(r#"{{"ok":false,"error":"{code}"}}"#);
            write_http_response_with_drain(
                &mut stream,
                "415 Unsupported Media Type",
                "application/json",
                body.as_bytes(),
                "",
                false,
                unread_body_hint,
            )
            .await;
            return;
        }

        if !is_chunked {
            match content_length {
                None | Some(0) => {
                    write_http_response_with_drain(
                        &mut stream,
                        "400 Bad Request",
                        "application/json",
                        br#"{"ok":false,"error":"empty_file"}"#,
                        "",
                        false,
                        unread_body_hint,
                    )
                    .await;
                    return;
                }
                Some(len) if len > MAX_UPLOAD_BYTES => {
                    write_http_response_with_drain(
                        &mut stream,
                        "413 Payload Too Large",
                        "application/json",
                        br#"{"ok":false,"error":"file_too_large"}"#,
                        "",
                        false,
                        unread_body_hint,
                    )
                    .await;
                    return;
                }
                Some(_) => {}
            }
        }

        let id = uuid::Uuid::new_v4().to_string();
        let file_path = staged_file_path(&dir, &id, &file_name);

        let mut out = match fs::File::create(&file_path).await {
            Ok(f) => f,
            Err(_) => {
                write_http_response_with_drain(
                    &mut stream,
                    "500 Internal Server Error",
                    "application/json",
                    br#"{"ok":false,"error":"create_failed"}"#,
                    "",
                    false,
                    unread_body_hint,
                )
                .await;
                return;
            }
        };

        let initial = &header_buf[header_end..];
        if expects_continue
            && initial.is_empty()
            && (stream
                .write_all(b"HTTP/1.1 100 Continue\r\n\r\n")
                .await
                .is_err()
                || stream.flush().await.is_err())
        {
            let _ = fs::remove_file(&file_path).await;
            return;
        }

        let total_size: u64;
        if is_chunked {
            match read_chunked_body(&mut stream, initial, &mut out).await {
                Ok(0) => {
                    let _ = fs::remove_file(&file_path).await;
                    write_http_response(
                        &mut stream,
                        "400 Bad Request",
                        "application/json",
                        br#"{"ok":false,"error":"empty_file"}"#,
                        "",
                        false,
                    )
                    .await;
                    return;
                }
                Ok(n) => total_size = n,
                Err(ChunkedReadError::TooLarge) => {
                    let _ = fs::remove_file(&file_path).await;
                    write_http_response_with_drain(
                        &mut stream,
                        "413 Payload Too Large",
                        "application/json",
                        br#"{"ok":false,"error":"file_too_large"}"#,
                        "",
                        false,
                        UnreadBodyHint::Unknown,
                    )
                    .await;
                    return;
                }
                Err(ChunkedReadError::Malformed) => {
                    let _ = fs::remove_file(&file_path).await;
                    write_http_response_with_drain(
                        &mut stream,
                        "400 Bad Request",
                        "application/json",
                        br#"{"ok":false,"error":"malformed_body"}"#,
                        "",
                        false,
                        UnreadBodyHint::Unknown,
                    )
                    .await;
                    return;
                }
                Err(ChunkedReadError::Io) => {
                    let _ = fs::remove_file(&file_path).await;
                    return;
                }
            }
        } else {
            let expected = content_length.unwrap_or(0);
            let mut remaining = expected;
            if !initial.is_empty() {
                let take = (initial.len() as u64).min(remaining) as usize;
                if out.write_all(&initial[..take]).await.is_err() {
                    let _ = fs::remove_file(&file_path).await;
                    return;
                }
                remaining -= take as u64;
            }

            let mut buf = vec![0u8; 64 * 1024];
            while remaining > 0 {
                let to_read = (buf.len() as u64).min(remaining) as usize;
                match timeout(BODY_CHUNK_TIMEOUT, stream.read(&mut buf[..to_read])).await {
                    Ok(Ok(0)) => {
                        let _ = fs::remove_file(&file_path).await;
                        return;
                    }
                    Ok(Ok(n)) => {
                        if out.write_all(&buf[..n]).await.is_err() {
                            let _ = fs::remove_file(&file_path).await;
                            return;
                        }
                        remaining -= n as u64;
                    }
                    Ok(Err(_)) | Err(_) => {
                        let _ = fs::remove_file(&file_path).await;
                        return;
                    }
                }
            }
            total_size = expected;
        }

        if out.flush().await.is_err() {
            let _ = fs::remove_file(&file_path).await;
            write_http_response(
                &mut stream,
                "500 Internal Server Error",
                "application/json",
                br#"{"ok":false,"error":"write_failed"}"#,
                "",
                false,
            )
            .await;
            return;
        }
        drop(out);

        {
            if let Ok(mut guard) = state().lock() {
                guard.staged_files.insert(id.clone(), file_path.clone());
            }
            if let Ok(mut count) = uploaded_count.lock() {
                *count += 1;
            }
        }

        on_uploaded(WifiUploadedFileEvent {
            id,
            name: file_name,
            path: file_path.to_string_lossy().into_owned(),
            size: total_size,
        });

        write_http_response(
            &mut stream,
            "200 OK",
            "application/json",
            br#"{"ok":true}"#,
            "",
            false,
        )
        .await;
        return;
    }

    write_http_response_with_drain(
        &mut stream,
        "404 Not Found",
        "text/plain",
        b"Not Found",
        "",
        false,
        unread_body_hint,
    )
    .await;
}

pub(super) async fn handle_client(
    stream: TcpStream,
    app: AppHandle,
    dir: PathBuf,
    uploaded_count: Arc<Mutex<usize>>,
) {
    handle_client_with_callback(stream, dir, uploaded_count, move |event| {
        let _ = app.emit("plip:wifi-upload", event);
    })
    .await;
}
