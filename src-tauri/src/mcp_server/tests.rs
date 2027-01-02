use super::*;

fn setup_test_db() -> Connection {
    let conn = Connection::open_in_memory().expect("open in-memory sqlite");
    conn.execute_batch(
        "
        CREATE TABLE books (
            id TEXT PRIMARY KEY,
            updated_at INTEGER NOT NULL,
            data TEXT NOT NULL
        );
        CREATE TABLE chapters (
            id TEXT PRIMARY KEY,
            book_id TEXT NOT NULL,
            chapter_index INTEGER NOT NULL,
            data TEXT NOT NULL
        );
        CREATE TABLE annotations (
            id TEXT PRIMARY KEY,
            book_id TEXT NOT NULL,
            data TEXT NOT NULL
        );
        CREATE TABLE kv (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );
        CREATE TABLE rag_chunks (
            id TEXT PRIMARY KEY,
            book_id TEXT NOT NULL,
            book_title TEXT NOT NULL,
            chapter_index INTEGER NOT NULL,
            chapter_title TEXT NOT NULL,
            block_start INTEGER NOT NULL,
            block_end INTEGER NOT NULL,
            content TEXT NOT NULL,
            tokens_json TEXT NOT NULL,
            char_count INTEGER NOT NULL,
            embedding BLOB,
            embedding_model TEXT,
            updated_at INTEGER NOT NULL
        );
        CREATE VIRTUAL TABLE rag_chunks_fts USING fts5(
            chunk_id UNINDEXED,
            book_id UNINDEXED,
            tokens,
            tokenize='unicode61'
        );
        ",
    )
    .expect("create schema");

    // Secret kv entries that must NEVER be exposed.
    conn.execute(
        "INSERT INTO kv (key, value) VALUES ('webdav_secret', 'SUPER_SECRET_PASSWORD')",
        [],
    )
    .unwrap();

    // Public book.
    let pub_book = json!({
        "id": "pub-1",
        "title": "Tidal Handbook",
        "author": "Lin Hai",
        "format": "epub",
        "totalChapters": 2,
        "isPrivate": false,
        "progress": { "chapterIndex": 0, "blockIndex": 1, "scrollRatio": 0.2, "percent": 35.5 },
        "toc": [
            { "index": 0, "title": "North Pier Calibration", "level": 1, "charCount": 500 },
            { "index": 1, "title": "Harbor Currents", "level": 1, "charCount": 600 }
        ]
    });
    conn.execute(
        "INSERT INTO books (id, updated_at, data) VALUES ('pub-1', 200, ?1)",
        [pub_book.to_string()],
    )
    .unwrap();

    let pub_ch0 = json!({
        "id": "pub-1:0",
        "bookId": "pub-1",
        "index": 0,
        "title": "North Pier Calibration",
        "blocks": [
            { "type": "heading", "level": 1, "text": "North Pier Calibration" },
            { "type": "paragraph", "text": "The North Pier gauge calibration code is NP-4027 and must be checked every equinox." },
            { "type": "paragraph", "text": "北堤潮位校准编号为 NP-4027，每次春分秋分均需复核。" },
            { "type": "paragraph", "text": "Secondary harbor notes describe spring tide amplification along the eastern breakwater." }
        ]
    });
    conn.execute(
        "INSERT INTO chapters (id, book_id, chapter_index, data) VALUES ('pub-1:0', 'pub-1', 0, ?1)",
        [pub_ch0.to_string()],
    )
    .unwrap();

    conn.execute(
        "INSERT INTO rag_chunks (
            id, book_id, book_title, chapter_index, chapter_title,
            block_start, block_end, content, tokens_json, char_count, updated_at
         ) VALUES (
            'pub-1_0_0', 'pub-1', 'Tidal Handbook', 0, 'North Pier Calibration',
            1, 2,
            'The North Pier gauge calibration code is NP-4027. 北堤潮位校准编号为 NP-4027。',
            '{}', 74, 200
         )",
        [],
    )
    .unwrap();
    let pub_rowid = conn.last_insert_rowid();
    conn.execute(
        "INSERT INTO rag_chunks_fts (rowid, chunk_id, book_id, tokens)
         VALUES (?1, 'pub-1_0_0', 'pub-1', 'north pier gauge calibration code np 4027 北堤 潮位 校准 编号')",
        [pub_rowid],
    )
    .unwrap();

    let pub_anno = json!({
        "id": "anno_pub_1",
        "bookId": "pub-1",
        "chapterIndex": 0,
        "chapterTitle": "North Pier Calibration",
        "blockIndex": 1,
        "startOffset": 0,
        "endOffset": 48,
        "quote": "The North Pier gauge calibration code is NP-4027",
        "style": "wavy",
        "color": "purple",
        "thoughts": [
            { "id": "th_1", "content": "Verify NP-4027 at next visit", "createdAt": 100, "updatedAt": 100, "isAi": false }
        ],
        "createdAt": 100,
        "updatedAt": 150
    });
    conn.execute(
        "INSERT INTO annotations (id, book_id, data) VALUES ('anno_pub_1', 'pub-1', ?1)",
        [pub_anno.to_string()],
    )
    .unwrap();

    // Private book (`isPrivate: true`) sharing overlapping keywords ("calibration", "NP-4027", "secret").
    let priv_book = json!({
        "id": "priv-1",
        "title": "Classified Diary Vault",
        "author": "Secret Author",
        "format": "epub",
        "totalChapters": 1,
        "isPrivate": true,
        "progress": { "chapterIndex": 0, "blockIndex": 0, "scrollRatio": 0.0, "percent": 10.0 },
        "toc": [
            { "index": 0, "title": "Private Calibration Secret", "level": 1, "charCount": 200 }
        ]
    });
    conn.execute(
        "INSERT INTO books (id, updated_at, data) VALUES ('priv-1', 300, ?1)",
        [priv_book.to_string()],
    )
    .unwrap();

    let priv_ch0 = json!({
        "id": "priv-1:0",
        "bookId": "priv-1",
        "index": 0,
        "title": "Private Calibration Secret",
        "blocks": [
            { "type": "paragraph", "text": "TOP_SECRET_DIARY_ENTRY calibration NP-4027 private vault code." }
        ]
    });
    conn.execute(
        "INSERT INTO chapters (id, book_id, chapter_index, data) VALUES ('priv-1:0', 'priv-1', 0, ?1)",
        [priv_ch0.to_string()],
    )
    .unwrap();

    conn.execute(
        "INSERT INTO rag_chunks (
            id, book_id, book_title, chapter_index, chapter_title,
            block_start, block_end, content, tokens_json, char_count, updated_at
         ) VALUES (
            'priv-1_0_0', 'priv-1', 'Classified Diary Vault', 0, 'Private Calibration Secret',
            0, 0,
            'TOP_SECRET_DIARY_ENTRY calibration NP-4027 private vault code.',
            '{}', 62, 300
         )",
        [],
    )
    .unwrap();
    let priv_rowid = conn.last_insert_rowid();
    conn.execute(
        "INSERT INTO rag_chunks_fts (rowid, chunk_id, book_id, tokens)
         VALUES (?1, 'priv-1_0_0', 'priv-1', 'top secret diary entry calibration np 4027 private vault')",
        [priv_rowid],
    )
    .unwrap();

    let priv_anno = json!({
        "id": "anno_priv_1",
        "bookId": "priv-1",
        "chapterIndex": 0,
        "chapterTitle": "Private Calibration Secret",
        "blockIndex": 0,
        "startOffset": 0,
        "endOffset": 22,
        "quote": "TOP_SECRET_DIARY_ENTRY",
        "style": "wavy",
        "color": "purple",
        "thoughts": [
            { "id": "th_priv", "content": "Never leak calibration secret", "createdAt": 200, "updatedAt": 250, "isAi": false }
        ],
        "createdAt": 200,
        "updatedAt": 250
    });
    conn.execute(
        "INSERT INTO annotations (id, book_id, data) VALUES ('anno_priv_1', 'priv-1', ?1)",
        [priv_anno.to_string()],
    )
    .unwrap();

    conn
}

fn parse_tool_payload(resp: &Value) -> (Value, bool) {
    let result = resp.get("result").expect("jsonrpc result");
    let is_error = result
        .get("isError")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let text = result["content"][0]["text"]
        .as_str()
        .expect("tool content text");
    let payload: Value = serde_json::from_str(text).expect("tool json payload");
    (payload, is_error)
}

#[test]
fn mcp_initialize_ping_notifications_and_tool_listing() {
    let mut conn = setup_test_db();

    let init = handle_mcp_jsonrpc_conn(
        &mut conn,
        false,
        &json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {} }),
    )
    .expect("initialize response");
    assert_eq!(init["result"]["protocolVersion"], "2025-03-26");
    assert_eq!(init["result"]["serverInfo"]["name"], "plip-local-mcp");
    assert_eq!(init["result"]["capabilities"]["tools"]["listChanged"], false);
    assert_eq!(
        init["result"]["capabilities"]["resources"]["subscribe"],
        false
    );

    let notif = handle_mcp_jsonrpc_conn(
        &mut conn,
        false,
        &json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }),
    );
    assert!(notif.is_none());

    let ping = handle_mcp_jsonrpc_conn(
        &mut conn,
        false,
        &json!({ "jsonrpc": "2.0", "id": 2, "method": "ping" }),
    )
    .expect("ping response");
    assert_eq!(ping["result"], json!({}));

    // Read-only mode omits create_reading_note.
    let ro_tools = handle_mcp_jsonrpc_conn(
        &mut conn,
        false,
        &json!({ "jsonrpc": "2.0", "id": 3, "method": "tools/list" }),
    )
    .expect("ro tools/list");
    let ro_names: Vec<&str> = ro_tools["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|t| t["name"].as_str())
        .collect();
    assert_eq!(
        ro_names,
        vec![
            "list_library_books",
            "search_library",
            "read_chapter_excerpt",
            "search_notes"
        ]
    );

    // Write-enabled mode includes create_reading_note.
    let rw_tools = handle_mcp_jsonrpc_conn(
        &mut conn,
        true,
        &json!({ "jsonrpc": "2.0", "id": 4, "method": "tools/list" }),
    )
    .expect("rw tools/list");
    let rw_names: Vec<&str> = rw_tools["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|t| t["name"].as_str())
        .collect();
    assert_eq!(
        rw_names,
        vec![
            "list_library_books",
            "search_library",
            "read_chapter_excerpt",
            "search_notes",
            "create_reading_note"
        ]
    );
}

#[test]
fn private_shelf_zero_leakage_across_all_read_tools_and_resources() {
    let mut conn = setup_test_db();

    // 1. list_library_books
    let list_resp = handle_mcp_jsonrpc_conn(
        &mut conn,
        false,
        &json!({
            "jsonrpc": "2.0",
            "id": 10,
            "method": "tools/call",
            "params": { "name": "list_library_books", "arguments": {} }
        }),
    )
    .unwrap();
    let (list_payload, is_err) = parse_tool_payload(&list_resp);
    assert!(!is_err);
    assert_eq!(list_payload["total"], 1);
    assert_eq!(list_payload["books"][0]["id"], "pub-1");
    assert!(!list_resp.to_string().contains("Classified Diary Vault"));
    assert!(!list_resp.to_string().contains("priv-1"));

    // 2. search_library (FTS5 hit for shared keyword "calibration")
    let search_resp = handle_mcp_jsonrpc_conn(
        &mut conn,
        false,
        &json!({
            "jsonrpc": "2.0",
            "id": 11,
            "method": "tools/call",
            "params": { "name": "search_library", "arguments": { "query": "calibration", "top_k": 10 } }
        }),
    )
    .unwrap();
    let (search_payload, is_err) = parse_tool_payload(&search_resp);
    assert!(!is_err);
    assert_eq!(search_payload["total"], 1);
    assert_eq!(search_payload["hits"][0]["book_id"], "pub-1");
    assert!(!search_resp.to_string().contains("TOP_SECRET_DIARY_ENTRY"));
    assert!(!search_resp.to_string().contains("Classified Diary Vault"));

    // 2b. search_library specifically targeting private book or private-only token (triggers LIKE fallback too)
    let priv_search_resp = handle_mcp_jsonrpc_conn(
        &mut conn,
        false,
        &json!({
            "jsonrpc": "2.0",
            "id": 12,
            "method": "tools/call",
            "params": { "name": "search_library", "arguments": { "query": "TOP_SECRET_DIARY_ENTRY" } }
        }),
    )
    .unwrap();
    let (priv_search_payload, is_err) = parse_tool_payload(&priv_search_resp);
    assert!(!is_err);
    assert_eq!(priv_search_payload["total"], 0);

    // 3. read_chapter_excerpt: public succeeds, private returns book_not_found
    let pub_excerpt_resp = handle_mcp_jsonrpc_conn(
        &mut conn,
        false,
        &json!({
            "jsonrpc": "2.0",
            "id": 13,
            "method": "tools/call",
            "params": {
                "name": "read_chapter_excerpt",
                "arguments": { "book_id": "pub-1", "chapter_index": 0, "start_block": 0, "max_chars": 400 }
            }
        }),
    )
    .unwrap();
    let (pub_excerpt, is_err) = parse_tool_payload(&pub_excerpt_resp);
    assert!(!is_err);
    assert!(pub_excerpt["excerpt"]
        .as_str()
        .unwrap()
        .contains("NP-4027"));

    let priv_excerpt_resp = handle_mcp_jsonrpc_conn(
        &mut conn,
        false,
        &json!({
            "jsonrpc": "2.0",
            "id": 14,
            "method": "tools/call",
            "params": {
                "name": "read_chapter_excerpt",
                "arguments": { "book_id": "priv-1", "chapter_index": 0 }
            }
        }),
    )
    .unwrap();
    let (priv_excerpt, is_err) = parse_tool_payload(&priv_excerpt_resp);
    assert!(is_err);
    assert_eq!(priv_excerpt["error"], "book_not_found");
    assert!(!priv_excerpt_resp.to_string().contains("TOP_SECRET_DIARY_ENTRY"));

    // 4. search_notes: never returns private annotations
    let notes_resp = handle_mcp_jsonrpc_conn(
        &mut conn,
        false,
        &json!({
            "jsonrpc": "2.0",
            "id": 15,
            "method": "tools/call",
            "params": { "name": "search_notes", "arguments": { "limit": 20 } }
        }),
    )
    .unwrap();
    let (notes_payload, is_err) = parse_tool_payload(&notes_resp);
    assert!(!is_err);
    assert_eq!(notes_payload["total"], 1);
    assert_eq!(notes_payload["notes"][0]["annotation_id"], "anno_pub_1");
    assert!(!notes_resp.to_string().contains("anno_priv_1"));
    assert!(!notes_resp.to_string().contains("TOP_SECRET_DIARY_ENTRY"));

    // 5. resources/list and resources/read
    let res_list = handle_mcp_jsonrpc_conn(
        &mut conn,
        false,
        &json!({ "jsonrpc": "2.0", "id": 16, "method": "resources/list" }),
    )
    .unwrap();
    assert!(!res_list.to_string().contains("priv-1"));
    assert!(!res_list.to_string().contains("Classified Diary Vault"));
    assert!(res_list.to_string().contains("plip://library"));
    assert!(res_list.to_string().contains("plip://book/pub-1/toc"));

    let lib_res = handle_mcp_jsonrpc_conn(
        &mut conn,
        false,
        &json!({
            "jsonrpc": "2.0",
            "id": 17,
            "method": "resources/read",
            "params": { "uri": "plip://library" }
        }),
    )
    .unwrap();
    assert!(lib_res.to_string().contains("Tidal Handbook"));
    assert!(!lib_res.to_string().contains("Classified Diary Vault"));

    let pub_toc = handle_mcp_jsonrpc_conn(
        &mut conn,
        false,
        &json!({
            "jsonrpc": "2.0",
            "id": 18,
            "method": "resources/read",
            "params": { "uri": "plip://book/pub-1/toc" }
        }),
    )
    .unwrap();
    assert!(pub_toc["result"]["contents"][0]["text"]
        .as_str()
        .unwrap()
        .contains("North Pier Calibration"));

    let priv_toc = handle_mcp_jsonrpc_conn(
        &mut conn,
        false,
        &json!({
            "jsonrpc": "2.0",
            "id": 19,
            "method": "resources/read",
            "params": { "uri": "plip://book/priv-1/toc" }
        }),
    )
    .unwrap();
    assert_eq!(priv_toc["error"]["code"], -32002);
    assert!(!priv_toc.to_string().contains("Private Calibration Secret"));
}

#[test]
fn create_reading_note_enforces_write_flag_privacy_and_verbatim_quotes() {
    let mut conn = setup_test_db();

    // 1. Rejected when allow_writes == false
    let ro_call = handle_mcp_jsonrpc_conn(
        &mut conn,
        false,
        &json!({
            "jsonrpc": "2.0",
            "id": 20,
            "method": "tools/call",
            "params": {
                "name": "create_reading_note",
                "arguments": {
                    "book_id": "pub-1",
                    "chapter_index": 0,
                    "quote": "NP-4027",
                    "note": "Should be rejected"
                }
            }
        }),
    )
    .unwrap();
    assert_eq!(ro_call["error"]["code"], -32602);

    // 2. Rejected for private book even when allow_writes == true
    let priv_call = handle_mcp_jsonrpc_conn(
        &mut conn,
        true,
        &json!({
            "jsonrpc": "2.0",
            "id": 21,
            "method": "tools/call",
            "params": {
                "name": "create_reading_note",
                "arguments": {
                    "book_id": "priv-1",
                    "chapter_index": 0,
                    "quote": "TOP_SECRET_DIARY_ENTRY",
                    "note": "Must not write to private book"
                }
            }
        }),
    )
    .unwrap();
    let (priv_payload, is_err) = parse_tool_payload(&priv_call);
    assert!(is_err);
    assert_eq!(priv_payload["saved"], false);
    assert_eq!(priv_payload["error"], "book_not_found");

    // 3. Rejected for hallucinated quote on public book
    let fake_quote_call = handle_mcp_jsonrpc_conn(
        &mut conn,
        true,
        &json!({
            "jsonrpc": "2.0",
            "id": 22,
            "method": "tools/call",
            "params": {
                "name": "create_reading_note",
                "arguments": {
                    "book_id": "pub-1",
                    "chapter_index": 0,
                    "quote": "This sentence does not exist anywhere in the chapter",
                    "note": "Hallucinated quote"
                }
            }
        }),
    )
    .unwrap();
    let (fake_payload, is_err) = parse_tool_payload(&fake_quote_call);
    assert!(is_err);
    assert_eq!(fake_payload["saved"], false);
    assert_eq!(fake_payload["error"], "quote_not_found");

    // 4. Succeeds for real verbatim CJK quote on public book with exact UTF-16 offsets & schema
    let ok_call = handle_mcp_jsonrpc_conn(
        &mut conn,
        true,
        &json!({
            "jsonrpc": "2.0",
            "id": 23,
            "method": "tools/call",
            "params": {
                "name": "create_reading_note",
                "arguments": {
                    "book_id": "pub-1",
                    "chapter_index": 0,
                    "quote": "校准编号为 NP-4027",
                    "note": "春分秋分复查"
                }
            }
        }),
    )
    .unwrap();
    let (ok_payload, is_err) = parse_tool_payload(&ok_call);
    assert!(!is_err);
    assert_eq!(ok_payload["saved"], true);
    assert_eq!(ok_payload["book_title"], "Tidal Handbook");
    assert_eq!(ok_payload["chapter_title"], "North Pier Calibration");
    let saved_id = ok_payload["annotation_id"].as_str().unwrap().to_owned();

    // Verify exact Annotation JSON stored in SQLite.
    let stored_raw: String = conn
        .query_row(
            "SELECT data FROM annotations WHERE id = ?1",
            [&saved_id],
            |row| row.get(0),
        )
        .expect("annotation persisted");
    let stored: Value = serde_json::from_str(&stored_raw).unwrap();
    assert_eq!(stored["id"], saved_id);
    assert_eq!(stored["bookId"], "pub-1");
    assert_eq!(stored["chapterIndex"], 0);
    assert_eq!(stored["chapterTitle"], "North Pier Calibration");
    assert_eq!(stored["blockIndex"], 2);
    // "北堤潮位" = 4 UTF-16 code units; "校准编号为 NP-4027" = 13 UTF-16 code units.
    assert_eq!(stored["startOffset"], 4);
    assert_eq!(stored["endOffset"], 17);
    assert_eq!(stored["quote"], "校准编号为 NP-4027");
    assert_eq!(stored["style"], "wavy");
    assert_eq!(stored["color"], "purple");
    assert_eq!(stored["thoughts"][0]["content"], "春分秋分复查");
    assert_eq!(stored["thoughts"][0]["isAi"], true);
    assert!(stored["createdAt"].as_i64().unwrap() > 0);
    assert_eq!(stored["createdAt"], stored["updatedAt"]);
}

async fn send_raw_http(port: u16, raw_request: &str) -> String {
    let mut stream = TcpStream::connect((Ipv4Addr::LOCALHOST, port))
        .await
        .expect("connect to local mcp server");
    stream
        .write_all(raw_request.as_bytes())
        .await
        .expect("write request");
    stream.flush().await.expect("flush request");
    let mut response = Vec::new();
    stream
        .read_to_end(&mut response)
        .await
        .expect("read response");
    String::from_utf8(response).expect("utf8 http response")
}

#[tokio::test]
async fn http_security_guards_host_origin_bearer_health_and_rpc() {
    let conn = Arc::new(Mutex::new(setup_test_db()));
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
        .await
        .expect("bind ephemeral port");
    let port = listener.local_addr().unwrap().port();
    let token = generate_bearer_token().expect("generate token");
    assert_eq!(token.len(), 64);

    let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();
    let server_task = tokio::spawn(run_server_loop(
        listener,
        McpServerConfig {
            port,
            token: token.clone(),
            allow_writes: false,
            backend: McpDbBackend::InMemory(conn),
        },
        shutdown_rx,
    ));

    let ping_body = r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#;

    // 1. Invalid Host header (DNS rebinding) -> 403 Forbidden
    let bad_host_req = format!(
        "POST /mcp HTTP/1.1\r\nHost: evil.example:{port}\r\nAuthorization: Bearer {token}\r\nContent-Length: {}\r\n\r\n{ping_body}",
        ping_body.len()
    );
    let bad_host_res = send_raw_http(port, &bad_host_req).await;
    assert!(bad_host_res.starts_with("HTTP/1.1 403 Forbidden\r\n"));

    // 2. Present Origin header (browser tab probe) -> 403 Forbidden
    let origin_req = format!(
        "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: https://evil.example\r\nAuthorization: Bearer {token}\r\nContent-Length: {}\r\n\r\n{ping_body}",
        ping_body.len()
    );
    let origin_res = send_raw_http(port, &origin_req).await;
    assert!(origin_res.starts_with("HTTP/1.1 403 Forbidden\r\n"));

    // 3. Missing Bearer token -> 401 Unauthorized
    let missing_auth_req = format!(
        "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Length: {}\r\n\r\n{ping_body}",
        ping_body.len()
    );
    let missing_auth_res = send_raw_http(port, &missing_auth_req).await;
    assert!(missing_auth_res.starts_with("HTTP/1.1 401 Unauthorized\r\n"));

    // 4. Wrong Bearer token -> 401 Unauthorized
    let wrong_token = "0".repeat(64);
    let wrong_auth_req = format!(
        "POST /mcp HTTP/1.1\r\nHost: localhost:{port}\r\nAuthorization: Bearer {wrong_token}\r\nContent-Length: {}\r\n\r\n{ping_body}",
        ping_body.len()
    );
    let wrong_auth_res = send_raw_http(port, &wrong_auth_req).await;
    assert!(wrong_auth_res.starts_with("HTTP/1.1 401 Unauthorized\r\n"));

    // 5. GET /health -> 200 OK with non-sensitive payload only
    let health_req = format!("GET /health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n\r\n");
    let health_res = send_raw_http(port, &health_req).await;
    assert!(health_res.starts_with("HTTP/1.1 200 OK\r\n"));
    assert!(health_res.contains(r#""ok":true"#));
    assert!(health_res.contains(r#""service":"plip-local-mcp""#));
    assert!(!health_res.contains(&token));

    // 6. Valid Bearer token + Host -> 200 OK
    let valid_req = format!(
        "POST /mcp HTTP/1.1\r\nHost: localhost:{port}\r\nAuthorization: Bearer {token}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{ping_body}",
        ping_body.len()
    );
    let valid_res = send_raw_http(port, &valid_req).await;
    assert!(valid_res.starts_with("HTTP/1.1 200 OK\r\n"));
    assert!(valid_res.contains(r#""result":{}"#));

    // 7. notifications/initialized -> 202 Accepted with empty body
    let notif_body = r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#;
    let notif_req = format!(
        "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {token}\r\nContent-Length: {}\r\n\r\n{notif_body}",
        notif_body.len()
    );
    let notif_res = send_raw_http(port, &notif_req).await;
    assert!(notif_res.starts_with("HTTP/1.1 202 Accepted\r\n"));
    assert!(notif_res.ends_with("\r\n\r\n"));

    // 8. Oversized body (> 256 KiB) -> 413 Payload Too Large
    let oversize_req = format!(
        "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {token}\r\nContent-Length: {}\r\n\r\n",
        MAX_BODY_BYTES + 1
    );
    let oversize_res = send_raw_http(port, &oversize_req).await;
    assert!(oversize_res.starts_with("HTTP/1.1 413 Payload Too Large\r\n"));

    // 9. GET /health with Origin or bad Host -> 403 Forbidden
    let health_origin = format!(
        "GET /health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: https://evil.example\r\n\r\n"
    );
    assert!(send_raw_http(port, &health_origin)
        .await
        .starts_with("HTTP/1.1 403 Forbidden\r\n"));
    let health_bad_host =
        format!("GET /health HTTP/1.1\r\nHost: evil.example:{port}\r\n\r\n");
    assert!(send_raw_http(port, &health_bad_host)
        .await
        .starts_with("HTTP/1.1 403 Forbidden\r\n"));

    // 10. Chunked POST /mcp -> 200 OK
    let chunked_req = format!(
        "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {token}\r\nTransfer-Encoding: chunked\r\n\r\n{:x}\r\n{ping_body}\r\n0\r\n\r\n",
        ping_body.len()
    );
    let chunked_res = send_raw_http(port, &chunked_req).await;
    assert!(chunked_res.starts_with("HTTP/1.1 200 OK\r\n"));
    assert!(chunked_res.contains(r#""result":{}"#));

    let _ = shutdown_tx.send(());
    let _ = timeout(Duration::from_secs(2), server_task).await;
}

#[test]
fn search_library_like_fallback_and_chapter_pagination() {
    let mut conn = setup_test_db();

    // Clear FTS table to exercise LIKE fallback over rag_chunks joined with public books.
    conn.execute("DELETE FROM rag_chunks_fts", []).unwrap();
    let like_resp = handle_mcp_jsonrpc_conn(
        &mut conn,
        false,
        &json!({
            "jsonrpc": "2.0",
            "id": 30,
            "method": "tools/call",
            "params": { "name": "search_library", "arguments": { "query": "NP-4027", "top_k": 6 } }
        }),
    )
    .unwrap();
    let (like_payload, is_err) = parse_tool_payload(&like_resp);
    assert!(!is_err);
    assert_eq!(like_payload["total"], 1);
    assert_eq!(like_payload["hits"][0]["book_id"], "pub-1");
    assert!(!like_resp.to_string().contains("priv-1"));
    assert!(!like_resp.to_string().contains("TOP_SECRET_DIARY_ENTRY"));

    // Chapter pagination: insert a multi-block chapter exceeding 400 chars.
    let long_ch = json!({
        "id": "pub-1:1",
        "bookId": "pub-1",
        "index": 1,
        "title": "Harbor Currents",
        "blocks": [
            { "type": "paragraph", "text": "A".repeat(260) },
            { "type": "paragraph", "text": "B".repeat(260) },
            { "type": "paragraph", "text": "C".repeat(120) }
        ]
    });
    conn.execute(
        "INSERT INTO chapters (id, book_id, chapter_index, data) VALUES ('pub-1:1', 'pub-1', 1, ?1)",
        [long_ch.to_string()],
    )
    .unwrap();

    let page1_resp = handle_mcp_jsonrpc_conn(
        &mut conn,
        false,
        &json!({
            "jsonrpc": "2.0",
            "id": 31,
            "method": "tools/call",
            "params": {
                "name": "read_chapter_excerpt",
                "arguments": { "book_id": "pub-1", "chapter_index": 1, "start_block": 0, "max_chars": 400 }
            }
        }),
    )
    .unwrap();
    let (page1, is_err) = parse_tool_payload(&page1_resp);
    assert!(!is_err);
    assert_eq!(page1["block_start"], 0);
    assert_eq!(page1["block_end"], 0);
    assert_eq!(page1["next_block"], 1);

    let page2_resp = handle_mcp_jsonrpc_conn(
        &mut conn,
        false,
        &json!({
            "jsonrpc": "2.0",
            "id": 32,
            "method": "tools/call",
            "params": {
                "name": "read_chapter_excerpt",
                "arguments": { "book_id": "pub-1", "chapter_index": 1, "start_block": 1, "max_chars": 400 }
            }
        }),
    )
    .unwrap();
    let (page2, is_err) = parse_tool_payload(&page2_resp);
    assert!(!is_err);
    assert_eq!(page2["block_start"], 1);
    assert_eq!(page2["block_end"], 2);
    assert!(page2["next_block"].is_null());

    // search_notes filtered by private book_id returns 0 notes; public query matches.
    let priv_notes_resp = handle_mcp_jsonrpc_conn(
        &mut conn,
        false,
        &json!({
            "jsonrpc": "2.0",
            "id": 33,
            "method": "tools/call",
            "params": { "name": "search_notes", "arguments": { "book_id": "priv-1" } }
        }),
    )
    .unwrap();
    let (priv_notes, is_err) = parse_tool_payload(&priv_notes_resp);
    assert!(!is_err);
    assert_eq!(priv_notes["total"], 0);
}
