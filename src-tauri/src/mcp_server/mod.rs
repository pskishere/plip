//! Opt-in local loopback MCP server (Streamable HTTP JSON-RPC 2.0, `2025-03-26`).
//!
//! Exposes a strictly read-only (or explicitly opt-in note-writing) view of
//! non-private Plip library books, chapters, RAG chunks, and reading notes to
//! local AI clients (Claude Desktop, Codex, Antigravity, Cursor).
//!
//! Security & privacy invariants:
//! - Binds strictly to `127.0.0.1:<port>` (never `0.0.0.0` or LAN interfaces).
//! - Rejects DNS rebinding via strict `Host` header validation (`127.0.0.1:<port>` or `localhost:<port>`).
//! - Rejects any request carrying an `Origin` header (`403 Forbidden`) so browser tabs cannot probe localhost.
//! - Requires a fresh per-session 32-byte random hex Bearer token verified in constant time (`401 Unauthorized`).
//! - Caps headers (`16 KiB`), request body (`256 KiB`), connection concurrency (`32`), and request timeout (`10s`).
//! - Hard-filters private books (`COALESCE(json_extract(b.data, '$.isPrivate'), 0) != 1`) on every SQL query.
//! - Never exposes `kv` secrets, credentials, OAuth tokens, WebDAV settings, or private shelf data.

use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashSet;
use std::net::Ipv4Addr;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, State};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{oneshot, Mutex as AsyncMutex, Semaphore};
use tokio::task::JoinHandle;
use tokio::time::timeout;

const PROTOCOL_VERSION: &str = "2025-03-26";
const SERVICE_NAME: &str = "plip-local-mcp";
const MAX_HEADER_BYTES: usize = 16 * 1024;
const MAX_BODY_BYTES: usize = 256 * 1024;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_CONCURRENT_CONNECTIONS: usize = 32;
const STOP_WAIT_TIMEOUT: Duration = Duration::from_millis(500);
const MAX_TOC_PREVIEW_ITEMS: usize = 24;
const MAX_LISTED_BOOK_RESOURCES: usize = 200;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpServerStatus {
    pub running: bool,
    pub endpoint: Option<String>,
    pub port: Option<u16>,
    pub token: Option<String>,
    pub allow_writes: bool,
}

impl McpServerStatus {
    fn stopped() -> Self {
        Self {
            running: false,
            endpoint: None,
            port: None,
            token: None,
            allow_writes: false,
        }
    }
}

struct RunningMcpServer {
    shutdown_tx: Option<oneshot::Sender<()>>,
    task: Option<JoinHandle<()>>,
    port: u16,
    token: String,
    allow_writes: bool,
}

impl RunningMcpServer {
    fn is_alive(&self) -> bool {
        self.task.as_ref().is_some_and(|handle| !handle.is_finished())
    }

    fn status(&self) -> McpServerStatus {
        McpServerStatus {
            running: true,
            endpoint: Some(format!("http://127.0.0.1:{}/mcp", self.port)),
            port: Some(self.port),
            token: Some(self.token.clone()),
            allow_writes: self.allow_writes,
        }
    }
}

impl Drop for RunningMcpServer {
    fn drop(&mut self) {
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(());
        }
    }
}

#[derive(Default)]
pub struct McpServerState {
    lifecycle: AsyncMutex<()>,
    running: Mutex<Option<RunningMcpServer>>,
}

#[derive(Clone)]
enum McpDbBackend {
    Tauri(AppHandle),
    #[cfg(test)]
    InMemory(Arc<Mutex<Connection>>),
}

#[derive(Clone)]
struct McpServerConfig {
    port: u16,
    token: String,
    allow_writes: bool,
    backend: McpDbBackend,
}

#[tauri::command]
pub async fn mcp_server_status(
    state: State<'_, McpServerState>,
) -> Result<McpServerStatus, String> {
    let mut guard = state
        .running
        .lock()
        .map_err(|_| "MCP server state lock poisoned".to_owned())?;
    if let Some(active) = guard.as_ref() {
        if active.is_alive() {
            return Ok(active.status());
        }
    }
    *guard = None;
    Ok(McpServerStatus::stopped())
}

#[tauri::command]
pub async fn mcp_server_start(
    app: AppHandle,
    state: State<'_, McpServerState>,
    port: Option<u16>,
    allow_writes: Option<bool>,
) -> Result<McpServerStatus, String> {
    let _lifecycle = state.lifecycle.lock().await;

    let requested_port = port.unwrap_or(0);
    if requested_port != 0 && requested_port < 1024 {
        return Err("Port must be 0 (auto) or in the non-privileged range 1024..=65535".to_owned());
    }

    // Stop any previously running instance cleanly before re-binding.
    stop_active_server(&state).await?;

    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, requested_port))
        .await
        .map_err(|e| format!("Failed to bind local MCP server on 127.0.0.1:{requested_port}: {e}"))?;
    let bound_port = listener
        .local_addr()
        .map_err(|e| format!("Failed to inspect bound MCP port: {e}"))?
        .port();
    let token = generate_bearer_token()?;
    let writes_enabled = allow_writes.unwrap_or(false);

    let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();
    let config = McpServerConfig {
        port: bound_port,
        token: token.clone(),
        allow_writes: writes_enabled,
        backend: McpDbBackend::Tauri(app),
    };
    let task = tokio::spawn(run_server_loop(listener, config, shutdown_rx));

    let active = RunningMcpServer {
        shutdown_tx: Some(shutdown_tx),
        task: Some(task),
        port: bound_port,
        token,
        allow_writes: writes_enabled,
    };
    let status = active.status();

    let mut guard = state
        .running
        .lock()
        .map_err(|_| "MCP server state lock poisoned".to_owned())?;
    *guard = Some(active);
    Ok(status)
}

#[tauri::command]
pub async fn mcp_server_stop(
    state: State<'_, McpServerState>,
) -> Result<McpServerStatus, String> {
    let _lifecycle = state.lifecycle.lock().await;
    stop_active_server(&state).await?;
    Ok(McpServerStatus::stopped())
}

async fn stop_active_server(state: &McpServerState) -> Result<(), String> {
    let previous = {
        let mut guard = state
            .running
            .lock()
            .map_err(|_| "MCP server state lock poisoned".to_owned())?;
        guard.take()
    };
    if let Some(mut srv) = previous {
        if let Some(tx) = srv.shutdown_tx.take() {
            let _ = tx.send(());
        }
        if let Some(handle) = srv.task.take() {
            let _ = timeout(STOP_WAIT_TIMEOUT, handle).await;
        }
    }
    Ok(())
}

fn generate_bearer_token() -> Result<String, String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|e| format!("Failed to generate MCP bearer token: {e}"))?;
    let mut hex = String::with_capacity(64);
    for byte in bytes {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    Ok(hex)
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff: u8 = 0;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    std::hint::black_box(diff) == 0
}

fn is_valid_host_header(host: &str, port: u16) -> bool {
    let expected_ip = format!("127.0.0.1:{port}");
    let expected_localhost = format!("localhost:{port}");
    host.eq_ignore_ascii_case(&expected_ip) || host.eq_ignore_ascii_case(&expected_localhost)
}

fn is_valid_bearer_auth(header_value: &str, expected_token: &str) -> bool {
    let Some((scheme, provided)) = header_value.split_once(' ') else {
        return false;
    };
    if !scheme.eq_ignore_ascii_case("bearer") || provided.is_empty() {
        return false;
    }
    constant_time_eq(provided.as_bytes(), expected_token.as_bytes())
}

async fn run_server_loop(
    listener: TcpListener,
    config: McpServerConfig,
    mut shutdown_rx: oneshot::Receiver<()>,
) {
    let permits = Arc::new(Semaphore::new(MAX_CONCURRENT_CONNECTIONS));
    loop {
        tokio::select! {
            _ = &mut shutdown_rx => {
                break;
            }
            accepted = listener.accept() => {
                let Ok((stream, _peer)) = accepted else {
                    continue;
                };
                let Ok(permit) = Arc::clone(&permits).try_acquire_owned() else {
                    let mut busy_stream = stream;
                    let _ = write_json_response(
                        &mut busy_stream,
                        "503 Service Unavailable",
                        &[],
                        &json!({ "error": "server_busy" }),
                    )
                    .await;
                    continue;
                };
                let cfg = config.clone();
                tokio::spawn(async move {
                    let _permit = permit;
                    let mut stream = stream;
                    let _ = timeout(REQUEST_TIMEOUT, handle_http_connection(&mut stream, &cfg)).await;
                    let _ = stream.shutdown().await;
                });
            }
        }
    }
}

struct ParsedRequestHead {
    method: String,
    path: String,
    host_count: usize,
    host: Option<String>,
    has_origin: bool,
    auth_count: usize,
    authorization: Option<String>,
    content_length_count: usize,
    content_length: Option<usize>,
    chunked: bool,
}

enum HeadParseError {
    BadRequest(&'static str),
    HeadersTooLarge,
    Io,
}

fn find_header_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4)
        .position(|window| window == b"\r\n\r\n")
        .map(|pos| pos + 4)
}

async fn read_request_head(
    stream: &mut TcpStream,
) -> Result<(ParsedRequestHead, Vec<u8>), HeadParseError> {
    let mut buf = Vec::with_capacity(2048);
    let mut chunk = [0u8; 2048];
    let header_end = loop {
        if let Some(end) = find_header_end(&buf) {
            break end;
        }
        if buf.len() >= MAX_HEADER_BYTES {
            return Err(HeadParseError::HeadersTooLarge);
        }
        let n = stream.read(&mut chunk).await.map_err(|_| HeadParseError::Io)?;
        if n == 0 {
            return Err(HeadParseError::Io);
        }
        buf.extend_from_slice(&chunk[..n]);
        if buf.len() > MAX_HEADER_BYTES && find_header_end(&buf).is_none() {
            return Err(HeadParseError::HeadersTooLarge);
        }
    };

    let head_bytes = &buf[..header_end - 4];
    let leftover = buf[header_end..].to_vec();
    let head_str = std::str::from_utf8(head_bytes)
        .map_err(|_| HeadParseError::BadRequest("invalid_utf8_headers"))?;

    let mut lines = head_str.split("\r\n");
    let request_line = lines
        .next()
        .ok_or(HeadParseError::BadRequest("empty_request_line"))?;
    let mut parts = request_line.split_whitespace();
    let method = parts
        .next()
        .ok_or(HeadParseError::BadRequest("missing_method"))?
        .to_owned();
    let target = parts
        .next()
        .ok_or(HeadParseError::BadRequest("missing_target"))?;
    let version = parts
        .next()
        .ok_or(HeadParseError::BadRequest("missing_http_version"))?;
    if parts.next().is_some() || (version != "HTTP/1.1" && version != "HTTP/1.0") {
        return Err(HeadParseError::BadRequest("unsupported_http_version"));
    }
    if !target.starts_with('/') || target.starts_with("//") {
        return Err(HeadParseError::BadRequest("invalid_target"));
    }
    let path = target.split_once('?').map_or(target, |(p, _)| p).to_owned();

    let mut host_count = 0usize;
    let mut host: Option<String> = None;
    let mut has_origin = false;
    let mut auth_count = 0usize;
    let mut authorization: Option<String> = None;
    let mut content_length_count = 0usize;
    let mut content_length: Option<usize> = None;
    let mut chunked = false;

    for line in lines {
        if line.is_empty() {
            continue;
        }
        let Some((raw_name, raw_val)) = line.split_once(':') else {
            return Err(HeadParseError::BadRequest("malformed_header"));
        };
        let name = raw_name.trim();
        let val = raw_val.trim();
        if name.eq_ignore_ascii_case("host") {
            host_count += 1;
            host = Some(val.to_owned());
        } else if name.eq_ignore_ascii_case("origin") {
            has_origin = true;
        } else if name.eq_ignore_ascii_case("authorization") {
            auth_count += 1;
            authorization = Some(val.to_owned());
        } else if name.eq_ignore_ascii_case("content-length") {
            content_length_count += 1;
            let parsed = val
                .parse::<usize>()
                .map_err(|_| HeadParseError::BadRequest("invalid_content_length"))?;
            content_length = Some(parsed);
        } else if name.eq_ignore_ascii_case("transfer-encoding") {
            if val
                .split(',')
                .any(|part| part.trim().eq_ignore_ascii_case("chunked"))
            {
                chunked = true;
            } else {
                return Err(HeadParseError::BadRequest("unsupported_transfer_encoding"));
            }
        }
    }

    Ok((
        ParsedRequestHead {
            method,
            path,
            host_count,
            host,
            has_origin,
            auth_count,
            authorization,
            content_length_count,
            content_length,
            chunked,
        },
        leftover,
    ))
}

enum BodyReadError {
    BadRequest(&'static str),
    PayloadTooLarge,
    Io,
}

async fn read_fixed_body(
    stream: &mut TcpStream,
    leftover: Vec<u8>,
    expected_len: usize,
) -> Result<Vec<u8>, BodyReadError> {
    if expected_len > MAX_BODY_BYTES {
        return Err(BodyReadError::PayloadTooLarge);
    }
    if leftover.len() > expected_len {
        return Ok(leftover[..expected_len].to_vec());
    }
    let mut body = Vec::with_capacity(expected_len);
    body.extend_from_slice(&leftover);
    while body.len() < expected_len {
        let remaining = expected_len - body.len();
        let mut buf = vec![0u8; remaining.min(8192)];
        let n = stream.read(&mut buf).await.map_err(|_| BodyReadError::Io)?;
        if n == 0 {
            return Err(BodyReadError::BadRequest("truncated_body"));
        }
        body.extend_from_slice(&buf[..n]);
    }
    Ok(body)
}

async fn read_chunked_body(
    stream: &mut TcpStream,
    mut buf: Vec<u8>,
) -> Result<Vec<u8>, BodyReadError> {
    let mut decoded = Vec::new();
    let mut scratch = [0u8; 4096];

    loop {
        let line_end = loop {
            if let Some(pos) = buf.windows(2).position(|w| w == b"\r\n") {
                break pos;
            }
            if buf.len() > 256 {
                return Err(BodyReadError::BadRequest("invalid_chunk_header"));
            }
            let n = stream.read(&mut scratch).await.map_err(|_| BodyReadError::Io)?;
            if n == 0 {
                return Err(BodyReadError::BadRequest("truncated_chunked_body"));
            }
            buf.extend_from_slice(&scratch[..n]);
        };

        let size_line = std::str::from_utf8(&buf[..line_end])
            .map_err(|_| BodyReadError::BadRequest("invalid_chunk_header"))?;
        let size_hex = size_line.split(';').next().unwrap_or("").trim();
        let chunk_size = usize::from_str_radix(size_hex, 16)
            .map_err(|_| BodyReadError::BadRequest("invalid_chunk_size"))?;
        buf.drain(..line_end + 2);

        if chunk_size == 0 {
            break;
        }
        if decoded.len().saturating_add(chunk_size) > MAX_BODY_BYTES {
            return Err(BodyReadError::PayloadTooLarge);
        }

        let needed = chunk_size + 2;
        while buf.len() < needed {
            let n = stream.read(&mut scratch).await.map_err(|_| BodyReadError::Io)?;
            if n == 0 {
                return Err(BodyReadError::BadRequest("truncated_chunk_data"));
            }
            buf.extend_from_slice(&scratch[..n]);
            if buf.len() > MAX_BODY_BYTES + 1024 {
                return Err(BodyReadError::PayloadTooLarge);
            }
        }
        if &buf[chunk_size..chunk_size + 2] != b"\r\n" {
            return Err(BodyReadError::BadRequest("missing_chunk_crlf"));
        }
        decoded.extend_from_slice(&buf[..chunk_size]);
        buf.drain(..needed);
    }

    Ok(decoded)
}

async fn write_http_response(
    stream: &mut TcpStream,
    status: &str,
    extra_headers: &[(&str, &str)],
    content_type: Option<&str>,
    body: &[u8],
) -> std::io::Result<()> {
    let mut response = Vec::with_capacity(256 + body.len());
    response.extend_from_slice(format!("HTTP/1.1 {status}\r\n").as_bytes());
    if let Some(ct) = content_type {
        response.extend_from_slice(format!("Content-Type: {ct}\r\n").as_bytes());
    }
    response.extend_from_slice(b"Cache-Control: no-store\r\n");
    response.extend_from_slice(b"X-Content-Type-Options: nosniff\r\n");
    for (name, value) in extra_headers {
        response.extend_from_slice(format!("{name}: {value}\r\n").as_bytes());
    }
    response.extend_from_slice(format!("Content-Length: {}\r\n", body.len()).as_bytes());
    response.extend_from_slice(b"Connection: close\r\n\r\n");
    response.extend_from_slice(body);
    stream.write_all(&response).await?;
    stream.flush().await
}

async fn write_json_response(
    stream: &mut TcpStream,
    status: &str,
    extra_headers: &[(&str, &str)],
    payload: &Value,
) -> std::io::Result<()> {
    let bytes = serde_json::to_vec(payload).unwrap_or_else(|_| b"{}".to_vec());
    write_http_response(
        stream,
        status,
        extra_headers,
        Some("application/json; charset=utf-8"),
        &bytes,
    )
    .await
}

async fn handle_http_connection(stream: &mut TcpStream, config: &McpServerConfig) {
    let (head, leftover) = match read_request_head(stream).await {
        Ok(parsed) => parsed,
        Err(HeadParseError::HeadersTooLarge) => {
            let _ = write_json_response(
                stream,
                "431 Request Header Fields Too Large",
                &[],
                &json!({ "error": "headers_too_large" }),
            )
            .await;
            return;
        }
        Err(HeadParseError::BadRequest(code)) => {
            let _ = write_json_response(
                stream,
                "400 Bad Request",
                &[],
                &json!({ "error": code }),
            )
            .await;
            return;
        }
        Err(HeadParseError::Io) => return,
    };

    // 1. Strict Host header check (DNS rebinding protection).
    let host_ok = head.host_count == 1
        && head
            .host
            .as_deref()
            .is_some_and(|h| is_valid_host_header(h, config.port));
    if !host_ok {
        let _ = write_json_response(
            stream,
            "403 Forbidden",
            &[],
            &json!({ "error": "invalid_host" }),
        )
        .await;
        return;
    }

    // 2. Reject any request carrying an Origin header (blocks browser tab probing).
    if head.has_origin {
        let _ = write_json_response(
            stream,
            "403 Forbidden",
            &[],
            &json!({ "error": "origin_not_allowed" }),
        )
        .await;
        return;
    }

    // 3. Unauthenticated health check returning non-sensitive liveness info only.
    if head.method == "GET" && head.path == "/health" {
        let _ = write_json_response(
            stream,
            "200 OK",
            &[],
            &json!({
                "ok": true,
                "service": SERVICE_NAME
            }),
        )
        .await;
        return;
    }

    // 4. Constant-time Bearer token authentication on all non-health endpoints.
    let auth_ok = head.auth_count == 1
        && head
            .authorization
            .as_deref()
            .is_some_and(|auth| is_valid_bearer_auth(auth, &config.token));
    if !auth_ok {
        let _ = write_json_response(
            stream,
            "401 Unauthorized",
            &[("WWW-Authenticate", "Bearer")],
            &json!({ "error": "unauthorized" }),
        )
        .await;
        return;
    }

    // 5. Route validation for Streamable HTTP MCP endpoint.
    if head.path != "/mcp" {
        let _ = write_json_response(
            stream,
            "404 Not Found",
            &[],
            &json!({ "error": "not_found" }),
        )
        .await;
        return;
    }
    if head.method != "POST" {
        let _ = write_json_response(
            stream,
            "405 Method Not Allowed",
            &[("Allow", "POST")],
            &json!({ "error": "method_not_allowed" }),
        )
        .await;
        return;
    }

    // 6. Read request body with strict 256 KiB cap and anti-smuggling header checks.
    if head.content_length_count > 1 || (head.chunked && head.content_length_count > 0) {
        let _ = write_json_response(
            stream,
            "400 Bad Request",
            &[],
            &json!({ "error": "conflicting_body_length" }),
        )
        .await;
        return;
    }

    let body = if head.chunked {
        read_chunked_body(stream, leftover).await
    } else if let Some(len) = head.content_length {
        read_fixed_body(stream, leftover, len).await
    } else {
        Ok(Vec::new())
    };

    let body = match body {
        Ok(bytes) => bytes,
        Err(BodyReadError::PayloadTooLarge) => {
            let _ = write_json_response(
                stream,
                "413 Payload Too Large",
                &[],
                &json!({ "error": "payload_too_large" }),
            )
            .await;
            return;
        }
        Err(BodyReadError::BadRequest(code)) => {
            let _ = write_json_response(
                stream,
                "400 Bad Request",
                &[],
                &json!({ "error": code }),
            )
            .await;
            return;
        }
        Err(BodyReadError::Io) => return,
    };

    let request: Value = match serde_json::from_slice(&body) {
        Ok(val) => val,
        Err(_) => {
            let _ = write_json_response(
                stream,
                "400 Bad Request",
                &[],
                &jsonrpc_error(Value::Null, -32700, "Parse error"),
            )
            .await;
            return;
        }
    };

    // 7. Dispatch JSON-RPC 2.0 request against SQLite backend.
    let response = match dispatch_jsonrpc(config, request).await {
        Ok(resp) => resp,
        Err(err) => Some(jsonrpc_error(Value::Null, -32603, &err)),
    };

    match response {
        None => {
            let _ = write_http_response(stream, "202 Accepted", &[], None, &[]).await;
        }
        Some(payload) => {
            let _ = write_json_response(stream, "200 OK", &[], &payload).await;
        }
    }
}


mod handlers;
#[allow(unused_imports)]
use handlers::*;
#[allow(unused_imports)]
pub(crate) use handlers::{handle_mcp_jsonrpc_conn};

#[cfg(test)]
mod tests;
