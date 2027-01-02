use super::*;

pub(super) fn is_write_jsonrpc_request(request: &Value) -> bool {
    request.get("method").and_then(Value::as_str) == Some("tools/call")
        && request
            .get("params")
            .and_then(|p| p.get("name"))
            .and_then(Value::as_str)
            == Some("create_reading_note")
}

pub(super) async fn dispatch_jsonrpc(
    config: &McpServerConfig,
    request: Value,
) -> Result<Option<Value>, String> {
    let allow_writes = config.allow_writes;
    let needs_write = allow_writes && is_write_jsonrpc_request(&request);
    match &config.backend {
        McpDbBackend::Tauri(app) => {
            if needs_write {
                crate::db::with_db(app, move |conn| {
                    Ok(handle_mcp_jsonrpc_conn(conn, allow_writes, &request))
                })
                .await
            } else {
                crate::db::read_database(app, move |conn| {
                    Ok(handle_mcp_jsonrpc_conn(conn, allow_writes, &request))
                })
                .await
            }
        }
        #[cfg(test)]
        McpDbBackend::InMemory(conn_arc) => {
            let mut conn = conn_arc
                .lock()
                .map_err(|_| "In-memory test DB mutex poisoned".to_owned())?;
            Ok(handle_mcp_jsonrpc_conn(&mut conn, allow_writes, &request))
        }
    }
}

pub(super) fn jsonrpc_result(id: Value, result: Value) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "result": result,
    })
}

pub(super) fn jsonrpc_error(id: Value, code: i64, message: &str) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": {
            "code": code,
            "message": message,
        }
    })
}

pub(super) fn mcp_tool_result(payload: Value, is_error: bool) -> Value {
    let text = serde_json::to_string(&payload).unwrap_or_else(|_| "{}".to_owned());
    json!({
        "content": [
            {
                "type": "text",
                "text": text,
            }
        ],
        "isError": is_error,
    })
}

/// Pure, testable JSON-RPC 2.0 MCP handler operating directly on a SQLite connection.
pub(crate) fn handle_mcp_jsonrpc_conn(
    conn: &mut Connection,
    allow_writes: bool,
    request: &Value,
) -> Option<Value> {
    let Some(obj) = request.as_object() else {
        return Some(jsonrpc_error(Value::Null, -32600, "Invalid Request"));
    };
    if obj.get("jsonrpc").and_then(Value::as_str) != Some("2.0") {
        let id = obj.get("id").cloned().unwrap_or(Value::Null);
        return Some(jsonrpc_error(id, -32600, "Invalid Request: jsonrpc must be 2.0"));
    }
    let Some(method) = obj.get("method").and_then(Value::as_str) else {
        let id = obj.get("id").cloned().unwrap_or(Value::Null);
        return Some(jsonrpc_error(id, -32600, "Invalid Request: missing method"));
    };

    // Notifications produce no JSON-RPC response body (HTTP 202 Accepted).
    if method == "notifications/initialized"
        || method == "notifications/cancelled"
        || (method.starts_with("notifications/") && !obj.contains_key("id"))
    {
        return None;
    }

    let id = obj.get("id").cloned().unwrap_or(Value::Null);
    let params = obj.get("params");

    let response = match method {
        "initialize" => jsonrpc_result(
            id,
            json!({
                "protocolVersion": PROTOCOL_VERSION,
                "serverInfo": {
                    "name": SERVICE_NAME,
                    "version": env!("CARGO_PKG_VERSION"),
                },
                "capabilities": {
                    "tools": { "listChanged": false },
                    "resources": { "subscribe": false, "listChanged": false },
                }
            }),
        ),
        "ping" => jsonrpc_result(id, json!({})),
        "tools/list" => jsonrpc_result(id, json!({ "tools": list_tools_schema(allow_writes) })),
        "tools/call" => handle_tools_call(conn, allow_writes, id, params),
        "resources/list" => match list_resources_conn(conn) {
            Ok(resources) => jsonrpc_result(id, json!({ "resources": resources })),
            Err(err) => jsonrpc_error(id, -32603, &err),
        },
        "resources/templates/list" => jsonrpc_result(
            id,
            json!({
                "resourceTemplates": [
                    {
                        "uriTemplate": "plip://book/{book_id}/toc",
                        "name": "Book Table of Contents",
                        "description": "Table of contents for a non-private book in Plip",
                        "mimeType": "application/json"
                    }
                ]
            }),
        ),
        "resources/read" => handle_resources_read(conn, id, params),
        _ => jsonrpc_error(id, -32601, "Method not found"),
    };

    Some(response)
}

pub(super) fn list_tools_schema(allow_writes: bool) -> Vec<Value> {
    let mut tools = vec![
        json!({
            "name": "list_library_books",
            "description": "List non-private books in the local Plip library with metadata, reading progress, and a table of contents preview.",
            "inputSchema": {
                "type": "object",
                "properties": {},
                "additionalProperties": false
            },
            "annotations": {
                "readOnlyHint": true,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": false
            }
        }),
        json!({
            "name": "search_library",
            "description": "Search indexed passages across non-private books in the local Plip library.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "query": {
                        "type": "string",
                        "description": "Search query, phrase, or keywords"
                    },
                    "book_id": {
                        "type": "string",
                        "description": "Optional non-private book ID to narrow the search"
                    },
                    "top_k": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 12,
                        "default": 6,
                        "description": "Maximum number of hits to return (1..=12, default 6)"
                    }
                },
                "required": ["query"],
                "additionalProperties": false
            },
            "annotations": {
                "readOnlyHint": true,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": false
            }
        }),
        json!({
            "name": "read_chapter_excerpt",
            "description": "Read paginated text blocks from a chapter of a non-private book.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "book_id": {
                        "type": "string",
                        "description": "Target non-private book ID"
                    },
                    "chapter_index": {
                        "type": "integer",
                        "minimum": 0,
                        "default": 0,
                        "description": "Zero-based chapter index"
                    },
                    "start_block": {
                        "type": "integer",
                        "minimum": 0,
                        "default": 0,
                        "description": "Zero-based starting block index for pagination"
                    },
                    "max_chars": {
                        "type": "integer",
                        "minimum": 400,
                        "maximum": 6000,
                        "default": 2400,
                        "description": "Maximum characters to return (clamped to 400..=6000, default 2400)"
                    }
                },
                "required": ["book_id"],
                "additionalProperties": false
            },
            "annotations": {
                "readOnlyHint": true,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": false
            }
        }),
        json!({
            "name": "search_notes",
            "description": "Search reading highlights and notes across non-private books.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "query": {
                        "type": "string",
                        "description": "Optional keyword filter across quote, chapter title, and note thoughts"
                    },
                    "book_id": {
                        "type": "string",
                        "description": "Optional non-private book ID"
                    },
                    "limit": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 30,
                        "default": 10,
                        "description": "Maximum notes to return (1..=30, default 10)"
                    }
                },
                "additionalProperties": false
            },
            "annotations": {
                "readOnlyHint": true,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": false
            }
        }),
    ];

    if allow_writes {
        tools.push(json!({
            "name": "create_reading_note",
            "description": "Save a reading note anchored to a verbatim quote in a non-private book chapter.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "book_id": {
                        "type": "string",
                        "description": "Target non-private book ID"
                    },
                    "chapter_index": {
                        "type": "integer",
                        "minimum": 0,
                        "description": "Zero-based chapter index"
                    },
                    "block_index": {
                        "type": "integer",
                        "minimum": 0,
                        "description": "Optional zero-based block index hint"
                    },
                    "quote": {
                        "type": "string",
                        "description": "Exact verbatim quote appearing in the target chapter"
                    },
                    "note": {
                        "type": "string",
                        "description": "Reading note or commentary to attach to the quote"
                    }
                },
                "required": ["book_id", "chapter_index", "quote", "note"],
                "additionalProperties": false
            },
            "annotations": {
                "readOnlyHint": false,
                "destructiveHint": false,
                "idempotentHint": false,
                "openWorldHint": false
            }
        }));
    }

    tools
}

pub(super) fn handle_tools_call(
    conn: &mut Connection,
    allow_writes: bool,
    id: Value,
    params: Option<&Value>,
) -> Value {
    let Some(params_obj) = params.and_then(Value::as_object) else {
        return jsonrpc_error(id, -32602, "Invalid params: expected object");
    };
    let Some(tool_name) = params_obj.get("name").and_then(Value::as_str) else {
        return jsonrpc_error(id, -32602, "Invalid params: missing tool name");
    };
    let empty_map = serde_json::Map::new();
    let args = match params_obj.get("arguments") {
        None | Some(Value::Null) => &empty_map,
        Some(Value::Object(map)) => map,
        Some(_) => {
            return jsonrpc_error(id, -32602, "Invalid params: arguments must be an object");
        }
    };

    match tool_name {
        "list_library_books" => match tool_list_library_books(conn) {
            Ok(payload) => jsonrpc_result(id, mcp_tool_result(payload, false)),
            Err(err) => jsonrpc_error(id, -32603, &err),
        },
        "search_library" => match tool_search_library(conn, args) {
            Ok((payload, is_err)) => jsonrpc_result(id, mcp_tool_result(payload, is_err)),
            Err(err) => jsonrpc_error(id, -32603, &err),
        },
        "read_chapter_excerpt" => match tool_read_chapter_excerpt(conn, args) {
            Ok((payload, is_err)) => jsonrpc_result(id, mcp_tool_result(payload, is_err)),
            Err(err) => jsonrpc_error(id, -32603, &err),
        },
        "search_notes" => match tool_search_notes(conn, args) {
            Ok(payload) => jsonrpc_result(id, mcp_tool_result(payload, false)),
            Err(err) => jsonrpc_error(id, -32603, &err),
        },
        "create_reading_note" => {
            if !allow_writes {
                return jsonrpc_error(
                    id,
                    -32602,
                    "Tool 'create_reading_note' is disabled in read-only mode",
                );
            }
            match tool_create_reading_note(conn, args) {
                Ok((payload, is_err)) => jsonrpc_result(id, mcp_tool_result(payload, is_err)),
                Err(err) => jsonrpc_error(id, -32603, &err),
            }
        }
        _ => jsonrpc_error(id, -32602, &format!("Unknown tool: {tool_name}")),
    }
}

pub(super) fn is_private_book_value(book: &Value) -> bool {
    book.get("isPrivate").and_then(Value::as_bool) == Some(true)
        || book.get("isPrivate").and_then(Value::as_i64) == Some(1)
}

pub(super) fn extract_toc_preview(book: &Value, max_items: Option<usize>) -> Vec<Value> {
    let Some(items) = book.get("toc").and_then(Value::as_array) else {
        return Vec::new();
    };
    let iter = items.iter().enumerate();
    let mut out = Vec::new();
    for (idx, item) in iter {
        if let Some(limit) = max_items {
            if out.len() >= limit {
                break;
            }
        }
        let chapter_index = item
            .get("index")
            .and_then(Value::as_u64)
            .unwrap_or(idx as u64);
        let title = item
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or("");
        let level = item.get("level").and_then(Value::as_u64).unwrap_or(0);
        out.push(json!({
            "index": chapter_index,
            "title": title,
            "level": level,
        }));
    }
    out
}

pub(super) fn load_public_books(conn: &Connection) -> Result<Vec<Value>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT b.id, b.data
             FROM books AS b
             WHERE COALESCE(json_extract(b.data, '$.isPrivate'), 0) != 1
             ORDER BY b.updated_at DESC, b.id ASC",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })
        .map_err(|e| e.to_string())?;

    let mut books = Vec::new();
    for row in rows {
        let (id, raw_json) = row.map_err(|e| e.to_string())?;
        let Ok(val) = serde_json::from_str::<Value>(&raw_json) else {
            continue;
        };
        if is_private_book_value(&val) {
            continue;
        }
        let title = val.get("title").and_then(Value::as_str).unwrap_or("");
        let author = val.get("author").and_then(Value::as_str).unwrap_or("");
        let format = val.get("format").and_then(Value::as_str).unwrap_or("");
        let toc_preview = extract_toc_preview(&val, Some(MAX_TOC_PREVIEW_ITEMS));
        let total_chapters = val
            .get("totalChapters")
            .and_then(Value::as_u64)
            .unwrap_or_else(|| {
                val.get("toc")
                    .and_then(Value::as_array)
                    .map_or(0, |arr| arr.len() as u64)
            });
        let progress_percent = val
            .get("progress")
            .and_then(|p| p.get("percent"))
            .and_then(Value::as_f64)
            .unwrap_or(0.0);
        books.push(json!({
            "id": id,
            "title": title,
            "author": author,
            "format": format,
            "totalChapters": total_chapters,
            "progressPercent": (progress_percent * 100.0).round() / 100.0,
            "toc": toc_preview,
        }));
    }
    Ok(books)
}

pub(super) fn tool_list_library_books(conn: &Connection) -> Result<Value, String> {
    let books = load_public_books(conn)?;
    Ok(json!({
        "total": books.len(),
        "books": books,
    }))
}

pub(super) fn is_cjk(ch: char) -> bool {
    matches!(
        ch as u32,
        0x4E00..=0x9FFF | 0x3400..=0x4DBF | 0xF900..=0xFAFF
    )
}

pub(super) fn extract_search_terms(query: &str) -> Vec<String> {
    let mut terms = Vec::new();
    let mut seen = HashSet::new();
    let mut zh_run: Vec<char> = Vec::new();
    let mut en_run = String::new();

    let mut push_term = |term: String| {
        if !term.is_empty() && seen.insert(term.clone()) {
            terms.push(term);
        }
    };

    let flush_zh = |run: &mut Vec<char>, push: &mut dyn FnMut(String)| {
        if run.is_empty() {
            return;
        }
        if run.len() == 1 {
            push(run[0].to_string());
        } else {
            for win in run.windows(2) {
                let mut s = String::with_capacity(6);
                s.push(win[0]);
                s.push(win[1]);
                push(s);
            }
            if run.len() >= 3 {
                for win in run.windows(3) {
                    let mut s = String::with_capacity(9);
                    s.push(win[0]);
                    s.push(win[1]);
                    s.push(win[2]);
                    push(s);
                }
            }
        }
        run.clear();
    };

    let flush_en = |run: &mut String, push: &mut dyn FnMut(String)| {
        if run.len() >= 2 {
            run.make_ascii_lowercase();
            push(std::mem::take(run));
        } else {
            run.clear();
        }
    };

    for ch in query.chars() {
        if is_cjk(ch) {
            flush_en(&mut en_run, &mut push_term);
            zh_run.push(ch);
        } else if ch.is_ascii_alphanumeric() {
            flush_zh(&mut zh_run, &mut push_term);
            en_run.push(ch);
        } else {
            flush_zh(&mut zh_run, &mut push_term);
            flush_en(&mut en_run, &mut push_term);
        }
    }
    flush_zh(&mut zh_run, &mut push_term);
    flush_en(&mut en_run, &mut push_term);

    for part in query.split_whitespace() {
        let cleaned = part
            .trim()
            .chars()
            .filter(|c| !c.is_control() && *c != '"')
            .collect::<String>()
            .to_lowercase();
        if cleaned.chars().count() >= 2 {
            push_term(cleaned);
        }
    }
    terms
}

pub(super) fn build_fts_query(query: &str) -> Option<String> {
    let terms = extract_search_terms(query);
    let parts: Vec<String> = terms
        .into_iter()
        .take(24)
        .map(|t| t.replace('"', ""))
        .filter(|t| !t.trim().is_empty())
        .map(|t| format!("\"{t}\""))
        .collect();
    if parts.is_empty() {
        None
    } else {
        Some(parts.join(" OR "))
    }
}

pub(super) fn escape_like_pattern(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len() + 4);
    out.push('%');
    for ch in raw.chars() {
        match ch {
            '\\' | '%' | '_' => {
                out.push('\\');
                out.push(ch);
            }
            _ => out.push(ch),
        }
    }
    out.push('%');
    out
}

pub(super) fn build_snippet(content: &str, query: &str) -> String {
    const MAX_SNIPPET_CHARS: usize = 220;
    let chars: Vec<char> = content.chars().collect();
    if chars.len() <= MAX_SNIPPET_CHARS {
        return content.to_owned();
    }

    let lower_content = content.to_lowercase();
    let lower_query = query.trim().to_lowercase();
    let mut match_char_pos: Option<usize> = None;
    if !lower_query.is_empty() {
        if let Some(byte_idx) = lower_content.find(&lower_query) {
            match_char_pos = Some(lower_content[..byte_idx].chars().count());
        } else {
            for part in lower_query.split_whitespace() {
                if part.chars().count() >= 2 {
                    if let Some(byte_idx) = lower_content.find(part) {
                        match_char_pos = Some(lower_content[..byte_idx].chars().count());
                        break;
                    }
                }
            }
        }
    }

    let center = match_char_pos.unwrap_or(0).min(chars.len());
    let start = center
        .saturating_sub(50)
        .min(chars.len().saturating_sub(MAX_SNIPPET_CHARS));
    let end = (start + MAX_SNIPPET_CHARS).min(chars.len());
    let mut out = String::with_capacity(MAX_SNIPPET_CHARS * 3);
    if start > 0 {
        out.push('…');
    }
    out.extend(&chars[start..end]);
    if end < chars.len() {
        out.push('…');
    }
    out
}

pub(super) fn map_search_hit(row: &rusqlite::Row<'_>, query: &str) -> rusqlite::Result<Value> {
    let book_id: String = row.get(0)?;
    let book_title: String = row.get(1)?;
    let chapter_index: i64 = row.get(2)?;
    let chapter_title: String = row.get(3)?;
    let block_start: i64 = row.get(4)?;
    let block_end: i64 = row.get(5)?;
    let content: String = row.get(6)?;
    Ok(json!({
        "book_id": book_id,
        "book_title": book_title,
        "chapter_index": chapter_index,
        "chapter_title": chapter_title,
        "block_start": block_start,
        "block_end": block_end,
        "snippet": build_snippet(&content, query),
    }))
}

pub(super) fn search_library_fts_conn(
    conn: &Connection,
    fts_query: &str,
    raw_query: &str,
    book_id_filter: Option<&str>,
    top_k: i64,
) -> rusqlite::Result<Vec<Value>> {
    if let Some(book_id) = book_id_filter {
        let mut stmt = conn.prepare(
            "SELECT c.book_id,
                    COALESCE(NULLIF(json_extract(b.data, '$.title'), ''), c.book_title),
                    c.chapter_index,
                    c.chapter_title,
                    c.block_start,
                    c.block_end,
                    c.content
             FROM rag_chunks_fts AS f
             JOIN rag_chunks AS c ON c.id = f.chunk_id
             JOIN books AS b ON b.id = c.book_id
             WHERE rag_chunks_fts MATCH ?1
               AND COALESCE(json_extract(b.data, '$.isPrivate'), 0) != 1
               AND c.book_id = ?2
             ORDER BY bm25(rag_chunks_fts)
             LIMIT ?3",
        )?;
        let rows = stmt.query_map(params![fts_query, book_id, top_k], |row| {
            map_search_hit(row, raw_query)
        })?;
        rows.collect()
    } else {
        let mut stmt = conn.prepare(
            "SELECT c.book_id,
                    COALESCE(NULLIF(json_extract(b.data, '$.title'), ''), c.book_title),
                    c.chapter_index,
                    c.chapter_title,
                    c.block_start,
                    c.block_end,
                    c.content
             FROM rag_chunks_fts AS f
             JOIN rag_chunks AS c ON c.id = f.chunk_id
             JOIN books AS b ON b.id = c.book_id
             WHERE rag_chunks_fts MATCH ?1
               AND COALESCE(json_extract(b.data, '$.isPrivate'), 0) != 1
             ORDER BY bm25(rag_chunks_fts)
             LIMIT ?2",
        )?;
        let rows = stmt.query_map(params![fts_query, top_k], |row| {
            map_search_hit(row, raw_query)
        })?;
        rows.collect()
    }
}

pub(super) fn tool_search_library(
    conn: &Connection,
    args: &serde_json::Map<String, Value>,
) -> Result<(Value, bool), String> {
    let Some(raw_query) = args.get("query").and_then(Value::as_str) else {
        return Ok((json!({ "error": "missing_query" }), true));
    };
    let query = raw_query.trim();
    if query.is_empty() {
        return Ok((json!({ "query": "", "total": 0, "hits": [] }), false));
    }

    let book_id_filter = args
        .get("book_id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let top_k = args
        .get("top_k")
        .and_then(Value::as_u64)
        .unwrap_or(6)
        .clamp(1, 12) as i64;

    let mut hits: Vec<Value> = Vec::new();

    // 1. Prefer FTS5 index joined with rag_chunks and public books.
    let fts_available: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM rag_chunks_fts LIMIT 1)",
            [],
            |row| row.get(0),
        )
        .unwrap_or(false);

    if fts_available {
        if let Some(fts_query) = build_fts_query(query) {
            if let Ok(found) =
                search_library_fts_conn(conn, &fts_query, query, book_id_filter, top_k)
            {
                hits = found;
            }
        }
    }

    // 2. Fallback to LIKE over rag_chunks joined with public books.
    if hits.is_empty() {
        let pattern = escape_like_pattern(query);
        hits = if let Some(book_id) = book_id_filter {
            let mut stmt = conn
                .prepare(
                    "SELECT c.book_id,
                            COALESCE(NULLIF(json_extract(b.data, '$.title'), ''), c.book_title),
                            c.chapter_index,
                            c.chapter_title,
                            c.block_start,
                            c.block_end,
                            c.content
                     FROM rag_chunks AS c
                     JOIN books AS b ON b.id = c.book_id
                     WHERE COALESCE(json_extract(b.data, '$.isPrivate'), 0) != 1
                       AND c.book_id = ?1
                       AND (c.content LIKE ?2 ESCAPE '\\' OR c.chapter_title LIKE ?2 ESCAPE '\\')
                     ORDER BY c.chapter_index ASC, c.block_start ASC
                     LIMIT ?3",
                )
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map(params![book_id, pattern, top_k], |row| {
                    map_search_hit(row, query)
                })
                .map_err(|e| e.to_string())?;
            rows.collect::<rusqlite::Result<Vec<_>>>()
                .map_err(|e| e.to_string())?
        } else {
            let mut stmt = conn
                .prepare(
                    "SELECT c.book_id,
                            COALESCE(NULLIF(json_extract(b.data, '$.title'), ''), c.book_title),
                            c.chapter_index,
                            c.chapter_title,
                            c.block_start,
                            c.block_end,
                            c.content
                     FROM rag_chunks AS c
                     JOIN books AS b ON b.id = c.book_id
                     WHERE COALESCE(json_extract(b.data, '$.isPrivate'), 0) != 1
                       AND (c.content LIKE ?1 ESCAPE '\\' OR c.chapter_title LIKE ?1 ESCAPE '\\')
                     ORDER BY c.book_id ASC, c.chapter_index ASC, c.block_start ASC
                     LIMIT ?2",
                )
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map(params![pattern, top_k], |row| map_search_hit(row, query))
                .map_err(|e| e.to_string())?;
            rows.collect::<rusqlite::Result<Vec<_>>>()
                .map_err(|e| e.to_string())?
        };
    }

    Ok((
        json!({
            "query": query,
            "total": hits.len(),
            "hits": hits,
        }),
        false,
    ))
}

pub(super) fn load_public_book_json(conn: &Connection, book_id: &str) -> Result<Option<Value>, String> {
    let raw: Option<String> = conn
        .query_row(
            "SELECT b.data
             FROM books AS b
             WHERE b.id = ?1
               AND COALESCE(json_extract(b.data, '$.isPrivate'), 0) != 1",
            params![book_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let Some(json_str) = raw else {
        return Ok(None);
    };
    let val: Value = serde_json::from_str(&json_str).map_err(|e| e.to_string())?;
    if is_private_book_value(&val) {
        return Ok(None);
    }
    Ok(Some(val))
}

pub(super) fn load_public_chapter_json(
    conn: &Connection,
    book_id: &str,
    chapter_index: i64,
) -> Result<Option<Value>, String> {
    let raw: Option<String> = conn
        .query_row(
            "SELECT ch.data
             FROM chapters AS ch
             JOIN books AS b ON b.id = ch.book_id
             WHERE ch.book_id = ?1
               AND ch.chapter_index = ?2
               AND COALESCE(json_extract(b.data, '$.isPrivate'), 0) != 1",
            params![book_id, chapter_index],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let Some(json_str) = raw else {
        return Ok(None);
    };
    let val: Value = serde_json::from_str(&json_str).map_err(|e| e.to_string())?;
    Ok(Some(val))
}

pub(super) fn tool_read_chapter_excerpt(
    conn: &Connection,
    args: &serde_json::Map<String, Value>,
) -> Result<(Value, bool), String> {
    let Some(book_id) = args
        .get("book_id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return Ok((json!({ "error": "missing_book_id" }), true));
    };

    let Some(book_val) = load_public_book_json(conn, book_id)? else {
        return Ok((json!({ "error": "book_not_found" }), true));
    };
    let book_title = book_val
        .get("title")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();

    let chapter_index = args
        .get("chapter_index")
        .and_then(Value::as_u64)
        .unwrap_or(0) as i64;
    let start_block = args
        .get("start_block")
        .and_then(Value::as_u64)
        .unwrap_or(0) as usize;
    let max_chars = args
        .get("max_chars")
        .and_then(Value::as_u64)
        .unwrap_or(2400)
        .clamp(400, 6000) as usize;

    let Some(chapter_val) = load_public_chapter_json(conn, book_id, chapter_index)? else {
        return Ok((json!({ "error": "chapter_not_found" }), true));
    };
    let chapter_title = chapter_val
        .get("title")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    let blocks = chapter_val
        .get("blocks")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);

    let mut excerpt = String::new();
    let mut excerpt_chars = 0usize;
    let mut first_block: Option<usize> = None;
    let mut last_block: Option<usize> = None;
    let mut next_block: Option<usize> = None;

    for (idx, block) in blocks.iter().enumerate().skip(start_block) {
        let Some(text) = block.get("text").and_then(Value::as_str) else {
            continue;
        };
        let trimmed = text.trim();
        if trimmed.is_empty() {
            continue;
        }
        let piece_chars = trimmed.chars().count();
        let sep_chars = usize::from(!excerpt.is_empty());

        if excerpt_chars > 0 && excerpt_chars + sep_chars + piece_chars > max_chars {
            next_block = Some(idx);
            break;
        }

        if excerpt_chars == 0 && piece_chars > max_chars {
            let truncated: String = trimmed.chars().take(max_chars).collect();
            excerpt.push_str(&truncated);
            first_block = Some(idx);
            last_block = Some(idx);
            next_block = blocks
                .iter()
                .enumerate()
                .skip(idx + 1)
                .find(|(_, b)| {
                    b.get("text")
                        .and_then(Value::as_str)
                        .is_some_and(|t| !t.trim().is_empty())
                })
                .map(|(next_idx, _)| next_idx);
            break;
        }

        if !excerpt.is_empty() {
            excerpt.push('\n');
            excerpt_chars += 1;
        }
        excerpt.push_str(trimmed);
        excerpt_chars += piece_chars;
        if first_block.is_none() {
            first_block = Some(idx);
        }
        last_block = Some(idx);
    }

    Ok((
        json!({
            "book_id": book_id,
            "book_title": book_title,
            "chapter_index": chapter_index,
            "chapter_title": chapter_title,
            "excerpt": excerpt,
            "block_start": first_block,
            "block_end": last_block,
            "next_block": next_block,
        }),
        false,
    ))
}

pub(super) fn tool_search_notes(
    conn: &Connection,
    args: &serde_json::Map<String, Value>,
) -> Result<Value, String> {
    let query_lower = args
        .get("query")
        .and_then(Value::as_str)
        .map(|s| s.trim().to_lowercase())
        .filter(|s| !s.is_empty());
    let book_id_filter = args
        .get("book_id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let limit = args
        .get("limit")
        .and_then(Value::as_u64)
        .unwrap_or(10)
        .clamp(1, 30) as usize;

    let raw_rows: Vec<(String, String, String, String)> = if let Some(book_id) = book_id_filter {
        let mut stmt = conn
            .prepare(
                "SELECT a.id, a.book_id, COALESCE(json_extract(b.data, '$.title'), ''), a.data
                 FROM annotations AS a
                 JOIN books AS b ON b.id = a.book_id
                 WHERE COALESCE(json_extract(b.data, '$.isPrivate'), 0) != 1
                   AND a.book_id = ?1",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![book_id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                ))
            })
            .map_err(|e| e.to_string())?;
        rows.collect::<rusqlite::Result<Vec<_>>>()
            .map_err(|e| e.to_string())?
    } else {
        let mut stmt = conn
            .prepare(
                "SELECT a.id, a.book_id, COALESCE(json_extract(b.data, '$.title'), ''), a.data
                 FROM annotations AS a
                 JOIN books AS b ON b.id = a.book_id
                 WHERE COALESCE(json_extract(b.data, '$.isPrivate'), 0) != 1",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                ))
            })
            .map_err(|e| e.to_string())?;
        rows.collect::<rusqlite::Result<Vec<_>>>()
            .map_err(|e| e.to_string())?
    };

    let mut matched: Vec<(i64, String, Value)> = Vec::new();
    for (annotation_id, book_id, book_title, raw_data) in raw_rows {
        let Ok(val) = serde_json::from_str::<Value>(&raw_data) else {
            continue;
        };
        let chapter_title = val
            .get("chapterTitle")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        let quote = val
            .get("quote")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        let thoughts: Vec<String> = val
            .get("thoughts")
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(|item| item.get("content").and_then(Value::as_str))
                    .map(str::to_owned)
                    .collect()
            })
            .unwrap_or_default();
        let updated_at = val.get("updatedAt").and_then(Value::as_i64).unwrap_or(0);

        if let Some(ref q) = query_lower {
            let matches_query = quote.to_lowercase().contains(q)
                || chapter_title.to_lowercase().contains(q)
                || thoughts.iter().any(|t| t.to_lowercase().contains(q));
            if !matches_query {
                continue;
            }
        }

        matched.push((
            updated_at,
            annotation_id.clone(),
            json!({
                "annotation_id": annotation_id,
                "book_id": book_id,
                "book_title": book_title,
                "chapter_title": chapter_title,
                "quote": quote,
                "thoughts": thoughts,
            }),
        ));
    }

    matched.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    let total = matched.len();
    let notes: Vec<Value> = matched.into_iter().take(limit).map(|(_, _, v)| v).collect();

    Ok(json!({
        "total": total,
        "notes": notes,
    }))
}

pub(super) fn tool_create_reading_note(
    conn: &mut Connection,
    args: &serde_json::Map<String, Value>,
) -> Result<(Value, bool), String> {
    let Some(book_id) = args
        .get("book_id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return Ok((json!({ "saved": false, "error": "missing_book_id" }), true));
    };
    let Some(chapter_index_u64) = args.get("chapter_index").and_then(Value::as_u64) else {
        return Ok((json!({ "saved": false, "error": "missing_chapter_index" }), true));
    };
    let chapter_index = chapter_index_u64 as i64;
    let hinted_block = args
        .get("block_index")
        .and_then(Value::as_u64)
        .map(|v| v as usize);

    let clean_quote = args
        .get("quote")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    if clean_quote.chars().count() < 2 {
        return Ok((json!({ "saved": false, "error": "invalid_quote" }), true));
    }

    let clean_note = args
        .get("note")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    if clean_note.is_empty() {
        return Ok((json!({ "saved": false, "error": "invalid_note" }), true));
    }

    let Some(book_val) = load_public_book_json(conn, book_id)? else {
        return Ok((json!({ "saved": false, "error": "book_not_found" }), true));
    };
    let book_title = book_val
        .get("title")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();

    let Some(chapter_val) = load_public_chapter_json(conn, book_id, chapter_index)? else {
        return Ok((json!({ "saved": false, "error": "chapter_not_found" }), true));
    };
    let chapter_title = chapter_val
        .get("title")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    let blocks = chapter_val
        .get("blocks")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);

    // Verify `quote` appears verbatim in the target chapter's block text.
    let mut matched: Option<(usize, usize)> = None;
    if let Some(hint_idx) = hinted_block {
        if let Some(text) = blocks
            .get(hint_idx)
            .and_then(|b| b.get("text"))
            .and_then(Value::as_str)
        {
            if let Some(byte_pos) = text.find(clean_quote) {
                let utf16_start = text[..byte_pos].encode_utf16().count();
                matched = Some((hint_idx, utf16_start));
            }
        }
    }
    if matched.is_none() {
        for (idx, block) in blocks.iter().enumerate() {
            let Some(text) = block.get("text").and_then(Value::as_str) else {
                continue;
            };
            if let Some(byte_pos) = text.find(clean_quote) {
                let utf16_start = text[..byte_pos].encode_utf16().count();
                matched = Some((idx, utf16_start));
                break;
            }
        }
    }

    let Some((matched_block_index, start_offset)) = matched else {
        return Ok((json!({ "saved": false, "error": "quote_not_found" }), true));
    };
    let end_offset = start_offset + clean_quote.encode_utf16().count();
    let now = crate::oauth_common::now_millis() as i64;
    let annotation_id = format!("anno_{}", uuid::Uuid::new_v4().simple());
    let thought_id = format!("th_{}", uuid::Uuid::new_v4().simple());

    let annotation = json!({
        "id": annotation_id,
        "bookId": book_id,
        "chapterIndex": chapter_index,
        "chapterTitle": chapter_title,
        "blockIndex": matched_block_index,
        "startOffset": start_offset,
        "endOffset": end_offset,
        "quote": clean_quote,
        "style": "wavy",
        "color": "purple",
        "thoughts": [
            {
                "id": thought_id,
                "content": clean_note,
                "createdAt": now,
                "updatedAt": now,
                "isAi": true,
            }
        ],
        "createdAt": now,
        "updatedAt": now,
    });
    let annotation_json = serde_json::to_string(&annotation).map_err(|e| e.to_string())?;

    let tx = conn.transaction().map_err(|e| e.to_string())?;
    tx.execute(
        "INSERT INTO annotations (id, book_id, data) VALUES (?1, ?2, ?3)",
        params![annotation_id, book_id, annotation_json],
    )
    .map_err(|e| e.to_string())?;
    crate::db::bump_book_epoch(&tx, book_id).map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())?;

    Ok((
        json!({
            "saved": true,
            "annotation_id": annotation_id,
            "book_title": book_title,
            "chapter_title": chapter_title,
        }),
        false,
    ))
}

pub(super) fn list_resources_conn(conn: &Connection) -> Result<Vec<Value>, String> {
    let mut resources = vec![json!({
        "uri": "plip://library",
        "name": "Plip Library",
        "description": "Non-private books in the local Plip library",
        "mimeType": "application/json",
    })];

    let books = load_public_books(conn)?;
    for book in books.into_iter().take(MAX_LISTED_BOOK_RESOURCES) {
        let Some(book_id) = book.get("id").and_then(Value::as_str) else {
            continue;
        };
        let title = book.get("title").and_then(Value::as_str).unwrap_or(book_id);
        resources.push(json!({
            "uri": format!("plip://book/{book_id}/toc"),
            "name": format!("{title} — Table of Contents"),
            "description": format!("Table of contents for {title}"),
            "mimeType": "application/json",
        }));
    }
    Ok(resources)
}

pub(super) fn handle_resources_read(conn: &Connection, id: Value, params: Option<&Value>) -> Value {
    let Some(uri) = params
        .and_then(Value::as_object)
        .and_then(|obj| obj.get("uri"))
        .and_then(Value::as_str)
    else {
        return jsonrpc_error(id, -32602, "Invalid params: missing resource uri");
    };

    if uri == "plip://library" {
        return match load_public_books(conn) {
            Ok(books) => {
                let text = serde_json::to_string(&json!({
                    "total": books.len(),
                    "books": books,
                }))
                .unwrap_or_else(|_| "{}".to_owned());
                jsonrpc_result(
                    id,
                    json!({
                        "contents": [
                            {
                                "uri": uri,
                                "mimeType": "application/json",
                                "text": text,
                            }
                        ]
                    }),
                )
            }
            Err(err) => jsonrpc_error(id, -32603, &err),
        };
    }

    if let Some(rest) = uri.strip_prefix("plip://book/") {
        if let Some(book_id) = rest.strip_suffix("/toc") {
            if !book_id.is_empty() && !book_id.contains('/') {
                return match load_public_book_json(conn, book_id) {
                    Ok(Some(book_val)) => {
                        let title = book_val.get("title").and_then(Value::as_str).unwrap_or("");
                        let author = book_val.get("author").and_then(Value::as_str).unwrap_or("");
                        let toc = extract_toc_preview(&book_val, None);
                        let total_chapters = book_val
                            .get("totalChapters")
                            .and_then(Value::as_u64)
                            .unwrap_or(toc.len() as u64);
                        let text = serde_json::to_string(&json!({
                            "bookId": book_id,
                            "title": title,
                            "author": author,
                            "totalChapters": total_chapters,
                            "toc": toc,
                        }))
                        .unwrap_or_else(|_| "{}".to_owned());
                        jsonrpc_result(
                            id,
                            json!({
                                "contents": [
                                    {
                                        "uri": uri,
                                        "mimeType": "application/json",
                                        "text": text,
                                    }
                                ]
                            }),
                        )
                    }
                    Ok(None) => jsonrpc_error(id, -32002, "Resource not found"),
                    Err(err) => jsonrpc_error(id, -32603, &err),
                };
            }
        }
    }

    jsonrpc_error(id, -32002, "Resource not found")
}

