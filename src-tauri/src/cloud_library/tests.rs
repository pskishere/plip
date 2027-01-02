use super::*;

#[test]
fn normalizes_urls_with_custom_ports_and_remote_paths() {
    let (url, label) =
        normalize_webdav_base_url("https://dav.example.com:5006", Some("/home/Plip/")).unwrap();
    assert_eq!(url, "https://dav.example.com:5006/home/Plip");
    assert_eq!(label, "dav.example.com:5006/home/Plip");

    let (url2, label2) =
        normalize_webdav_base_url("https://dav.example.com:5006/home/Plip/", None).unwrap();
    assert_eq!(url2, url);
    assert_eq!(label2, label);

    let (url3, _) =
        normalize_webdav_base_url("http://192.168.1.10:5244/dav", Some("书籍/Plip")).unwrap();
    assert_eq!(url3, "http://192.168.1.10:5244/dav/%E4%B9%A6%E7%B1%8D/Plip");

    assert!(normalize_webdav_base_url("ftp://example.com/dav", None).is_err());
    assert!(normalize_webdav_base_url("https://example.com", Some("../etc")).is_err());
    assert!(normalize_webdav_base_url("", None).is_err());
}

#[test]
fn parses_synology_apache_multistatus_xml() {
    let xml = r#"<?xml version="1.0" encoding="utf-8"?>
<D:multistatus xmlns:D="DAV:">
<D:response xmlns:lp1="DAV:" xmlns:lp2="http://apache.org/dav/props/">
<D:href>/home/Plip</D:href>
<D:propstat>
<D:prop>
<lp1:resourcetype><D:collection/></lp1:resourcetype>
<lp1:getlastmodified>Fri, 27 Nov 2026 22:07:03 GMT</lp1:getlastmodified>
<lp1:getetag>"1000-6614947b4ea01"</lp1:getetag>
</D:prop>
<D:status>HTTP/1.1 200 OK</D:status>
</D:propstat>
<D:propstat>
<D:prop><D:getcontentlength/></D:prop>
<D:status>HTTP/1.1 404 Not Found</D:status>
</D:propstat>
</D:response>
<D:response xmlns:lp1="DAV:">
<D:href>/home/Plip/books/0123456789abcdef0123456789abcdef/plip-book-v2-0123456789abcdef0123456789abcdef.json</D:href>
<D:propstat>
<D:prop>
<lp1:resourcetype/>
<lp1:getetag>&quot;abc-123&quot;</lp1:getetag>
<lp1:getcontentlength>4096</lp1:getcontentlength>
<lp1:getlastmodified>Sat, 26 Dec 2026 12:30:05 GMT</lp1:getlastmodified>
</D:prop>
<D:status>HTTP/1.1 200 OK</D:status>
</D:propstat>
</D:response>
</D:multistatus>"#;

    let parsed = parse_multistatus_xml(xml, "/home/Plip");
    assert_eq!(parsed.len(), 2);
    assert_eq!(parsed[0].relative_path, "");
    assert!(parsed[0].is_dir);

    assert_eq!(
        parsed[1].relative_path,
        "books/0123456789abcdef0123456789abcdef/plip-book-v2-0123456789abcdef0123456789abcdef.json"
    );
    assert_eq!(
        parsed[1].name,
        "plip-book-v2-0123456789abcdef0123456789abcdef.json"
    );
    assert!(!parsed[1].is_dir);
    assert_eq!(parsed[1].rev.as_deref(), Some("\"abc-123\""));
    assert_eq!(parsed[1].size, 4096);
    assert_eq!(parsed[1].modified, "2026-12-26T12:30:05Z");
}

#[test]
fn shared_etag_vectors_match_canonicalize_and_format_if_match() {
    assert_eq!(normalize_etag_for_compare("\"abc\""), "abc");
    assert_eq!(normalize_etag_for_compare("  abc  "), "abc");
    assert_eq!(normalize_etag_for_compare("W/\"abc\""), "abc");
    assert_eq!(normalize_etag_for_compare("w/\"abc\""), "abc");
    assert_eq!(normalize_etag_for_compare("W/abc"), "abc");

    // Shared cross-client comparison vectors (`"abc"` vs `abc` vs `W/"abc"` vs mismatch).
    let match_cases = [
        ("\"abc\"", "\"abc\"", true),
        ("\"abc\"", "abc", true),
        ("abc", "\"abc\"", true),
        ("abc", "abc", true),
        ("  \"abc\"  ", "  abc  ", true),
        ("W/\"abc\"", "\"abc\"", true),
        ("W/\"abc\"", "abc", true),
        ("w/\"abc\"", "W/\"abc\"", true),
        ("W/abc", "\"abc\"", true),
        ("\"abc\"", "\"def\"", false),
        ("abc", "def", false),
        ("\"abc\"", "def", false),
        ("W/\"abc\"", "W/\"def\"", false),
        ("W/\"abc\"", "\"def\"", false),
        ("\"\"", "\"\"", false),
        ("\"abc\"", "", false),
        ("m:2026-12-28T00:00:00Z:42", "m:2026-12-28T00:00:00Z:42", true),
        ("m:2026-12-28T00:00:00Z:42", "m:2026-12-28T00:00:00Z:43", false),
        ("\"m:2026-12-28T00:00:00Z:42\"", "m:2026-12-28T00:00:00Z:42", false),
        ("sha256:0123456789abcdef", "sha256:0123456789abcdef", true),
        ("\"sha256:0123456789abcdef\"", "sha256:0123456789abcdef", false),
    ];
    for (left, right, expected) in match_cases {
        assert_eq!(
            etags_match(left, right),
            expected,
            "etags_match({left:?}, {right:?})"
        );
    }

    let canonical_cases = [
        ("\"abc\"", Some("\"abc\"")),
        ("abc", Some("\"abc\"")),
        ("  abc  ", Some("\"abc\"")),
        ("W/\"abc\"", Some("W/\"abc\"")),
        ("w/\"abc\"", Some("W/\"abc\"")),
        ("W/abc", Some("W/\"abc\"")),
        ("", None),
        ("*", None),
        ("\"\"", None),
    ];
    for (raw, expected) in canonical_cases {
        assert_eq!(
            canonicalize_webdav_etag(raw).as_deref(),
            expected,
            "canonicalize_webdav_etag({raw:?})"
        );
    }

    let if_match_cases = [
        ("\"abc\"", Some("\"abc\"")),
        ("abc", Some("\"abc\"")),
        ("  abc  ", Some("\"abc\"")),
        ("W/\"abc\"", None),
        ("w/\"abc\"", None),
        ("W/abc", None),
        ("m:2026-12-28T00:00:00Z:42", None),
        ("sha256:0123456789abcdef", None),
        ("*", None),
        ("", None),
        ("\"\"", None),
        ("bad\"quote", None),
        ("bad\r\nheader", None),
    ];
    for (raw, expected) in if_match_cases {
        assert_eq!(
            format_if_match_etag(raw).as_deref(),
            expected,
            "format_if_match_etag({raw:?})"
        );
        assert_eq!(is_strong_etag(raw), expected.is_some());
    }

    // Composite `<etag>|sha256:<hex>` revision vectors for coarse-ETag servers.
    let sha_a = digest_bytes(br#"{"v":1}"#);
    let sha_b = digest_bytes(br#"{"v":3}"#);
    let comp_a = attach_rev_digest("\"130465794-1798521514-7\"".to_owned(), &sha_a);
    let comp_b = attach_rev_digest("\"130465794-1798521514-7\"".to_owned(), &sha_b);
    assert_eq!(
        split_composite_rev(&comp_a),
        ("\"130465794-1798521514-7\"", Some(sha_a.as_str()))
    );
    // Same server ETag, different content SHA-256 -> MUST NOT match.
    assert!(!etags_match(&comp_a, &comp_b));
    // Same server ETag, same content SHA-256 -> match.
    assert!(etags_match(&comp_a, &comp_a));
    // Composite rev vs raw PROPFIND ETag (no digest) -> match for inventory cache hits.
    assert!(etags_match(&comp_a, "\"130465794-1798521514-7\""));
    assert!(etags_match("130465794-1798521514-7", &comp_a));
    // Different server ETag vs composite -> mismatch.
    assert!(!etags_match(&comp_a, "\"130465794-1798521515-7\""));
    // HTTP If-Match must strip `|sha256:...` and emit ONLY the RFC 9110 quoted ETag.
    assert_eq!(
        format_if_match_etag(&comp_a).as_deref(),
        Some("\"130465794-1798521514-7\"")
    );
    assert!(is_strong_etag(&comp_a));
    // Weak or synthetic base with attached digest must still return None for If-Match.
    let weak_comp = attach_rev_digest("W/\"abc\"".to_owned(), &sha_a);
    assert_eq!(format_if_match_etag(&weak_comp), None);
    let mtime_comp = attach_rev_digest("m:2026-12-28T00:00:00Z:7".to_owned(), &sha_a);
    assert_eq!(format_if_match_etag(&mtime_comp), None);
    assert_eq!(rev_content_digest(&format!("sha256:{sha_a}")), Some(sha_a.as_str()));

    // Coarse 1-second ETag detection.
    assert!(looks_like_coarse_etag("\"130465794-1798521514-7\""));
    assert!(looks_like_coarse_etag(&comp_a));
    assert!(!looks_like_coarse_etag("\"etag-jobs-1\""));
    assert!(!looks_like_coarse_etag("\"188a3b4c5d6e7f807\""));

    // RFC 4918 Lock-Token header & XML extraction (must ignore <D:owner><D:href>).
    assert_eq!(
        parse_lock_token_value("<opaquelocktoken:e71d4fae-5dec-22d6-fea5-00a0c91e6be4>").as_deref(),
        Some("opaquelocktoken:e71d4fae-5dec-22d6-fea5-00a0c91e6be4")
    );
    assert_eq!(parse_lock_token_value("<bad token>"), None);
    let lock_xml = r#"<?xml version="1.0" encoding="utf-8"?>
<D:prop xmlns:D="DAV:"><D:lockdiscovery><D:activelock>
<D:owner><D:href>urn:plip:webdav</D:href></D:owner>
<D:locktoken><D:href>opaquelocktoken:abc-123-def</D:href></D:locktoken>
</D:activelock></D:lockdiscovery></D:prop>"#;
    assert_eq!(
        parse_lock_token_from_xml(lock_xml).as_deref(),
        Some("opaquelocktoken:abc-123-def")
    );
}

struct MockDavReq {
    method: String,
    path: String,
    depth: Option<String>,
    if_match: Option<String>,
    if_none_match: Option<String>,
    if_header: Option<String>,
    lock_token: Option<String>,
    body: Vec<u8>,
}

fn mock_session(url: String, subject: &str) -> Session {
    Session::from_credential(&Credential {
        provider: WEBDAV_PROVIDER.into(),
        subject: subject.into(),
        label: None,
        url,
        username: String::new(),
        password: String::new(),
        bypass_proxy: true,
    })
    .unwrap()
}

async fn spawn_mock_dav_server<F>(
    handler: F,
) -> (std::net::SocketAddr, tokio::task::JoinHandle<()>)
where
    F: Fn(MockDavReq) -> (&'static str, String, Vec<u8>) + Send + Sync + 'static,
{
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let handler = std::sync::Arc::new(handler);
    let server = tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            let handler = std::sync::Arc::clone(&handler);
            tokio::spawn(async move {
                let mut buf = Vec::new();
                let mut tmp = [0u8; 4096];
                let header_end = loop {
                    let n = match stream.read(&mut tmp).await {
                        Ok(0) | Err(_) => return,
                        Ok(n) => n,
                    };
                    buf.extend_from_slice(&tmp[..n]);
                    if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                        break pos + 4;
                    }
                };
                let head = String::from_utf8_lossy(&buf[..header_end]).to_string();
                let mut lines = head.lines();
                let mut parts = lines.next().unwrap_or("").split_whitespace();
                let method = parts.next().unwrap_or("").to_owned();
                let path = parts.next().unwrap_or("/").to_owned();
                let mut content_len = 0usize;
                let mut depth = None;
                let mut if_match = None;
                let mut if_none_match = None;
                let mut if_header = None;
                let mut lock_token = None;
                for line in lines {
                    if let Some((k, v)) = line.split_once(':') {
                        match k.trim().to_ascii_lowercase().as_str() {
                            "content-length" => content_len = v.trim().parse().unwrap_or(0),
                            "depth" => depth = Some(v.trim().to_owned()),
                            "if-match" => if_match = Some(v.trim().to_owned()),
                            "if-none-match" => if_none_match = Some(v.trim().to_owned()),
                            "if" => if_header = Some(v.trim().to_owned()),
                            "lock-token" => lock_token = Some(v.trim().to_owned()),
                            _ => {}
                        }
                    }
                }
                while buf.len() < header_end + content_len {
                    let n = match stream.read(&mut tmp).await {
                        Ok(0) | Err(_) => return,
                        Ok(n) => n,
                    };
                    buf.extend_from_slice(&tmp[..n]);
                }
                let body = buf[header_end..header_end + content_len].to_vec();
                let (status, extra_headers, resp_body) = handler(MockDavReq {
                    method,
                    path,
                    depth,
                    if_match,
                    if_none_match,
                    if_header,
                    lock_token,
                    body,
                });
                let resp = format!(
                    "HTTP/1.1 {status}\r\n{extra_headers}Content-Length: {}\r\nConnection: close\r\n\r\n",
                    resp_body.len()
                );
                let _ = stream.write_all(resp.as_bytes()).await;
                let _ = stream.write_all(&resp_body).await;
            });
        }
    });
    (addr, server)
}

#[tokio::test]
async fn wsgidav_quoted_put_and_unquoted_propfind_roundtrip_over_http() {
    #[derive(Default)]
    struct ServerState {
        body: Option<Vec<u8>>,
        etag_num: u64,
        saw_if_match_headers: Vec<String>,
    }

    let state = std::sync::Arc::new(Mutex::new(ServerState::default()));
    let server_state = std::sync::Arc::clone(&state);
    let (addr, server) = spawn_mock_dav_server(move |req| match req.method.as_str() {
        "MKCOL" => ("201 Created", String::new(), Vec::new()),
        "PUT" => {
            let mut guard = server_state.lock().unwrap();
            if req.if_none_match.as_deref() == Some("*") && guard.body.is_some() {
                ("412 Precondition Failed", String::new(), Vec::new())
            } else if let Some(im) = req.if_match {
                guard.saw_if_match_headers.push(im.clone());
                let expected = format!("\"wsgidav-etag-{}\"", guard.etag_num);
                if guard.body.is_some() && im == expected {
                    guard.etag_num += 1;
                    guard.body = Some(req.body);
                    let etag = format!("\"wsgidav-etag-{}\"", guard.etag_num);
                    ("204 No Content", format!("ETag: {etag}\r\n"), Vec::new())
                } else {
                    ("412 Precondition Failed", String::new(), Vec::new())
                }
            } else {
                guard.etag_num += 1;
                guard.body = Some(req.body);
                let etag = format!("\"wsgidav-etag-{}\"", guard.etag_num);
                ("201 Created", format!("ETag: {etag}\r\n"), Vec::new())
            }
        }
        "GET" => {
            let guard = server_state.lock().unwrap();
            if let Some(ref stored) = guard.body {
                let etag = format!("\"wsgidav-etag-{}\"", guard.etag_num);
                ("200 OK", format!("ETag: {etag}\r\n"), stored.clone())
            } else {
                ("404 Not Found", String::new(), Vec::new())
            }
        }
        "PROPFIND" => {
            let guard = server_state.lock().unwrap();
            if let Some(ref stored) = guard.body {
                // WsgiDAV quirk: <D:getetag> is UNQUOTED in XML.
                let unquoted = format!("wsgidav-etag-{}", guard.etag_num);
                let href = if req.path.ends_with(".json") {
                    req.path
                } else {
                    "/dav/books/0123456789abcdef0123456789abcdef/plip-book-v2-0123456789abcdef0123456789abcdef.json".to_owned()
                };
                let xml = format!(
                    r#"<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:"><D:response><D:href>{href}</D:href><D:propstat><D:prop><D:resourcetype/><D:getetag>{unquoted}</D:getetag><D:getcontentlength>{}</D:getcontentlength></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>"#,
                    stored.len()
                );
                (
                    "207 Multi-Status",
                    "Content-Type: application/xml; charset=utf-8\r\n".to_owned(),
                    xml.into_bytes(),
                )
            } else {
                ("404 Not Found", String::new(), Vec::new())
            }
        }
        _ => ("405 Method Not Allowed", String::new(), Vec::new()),
    })
    .await;

    let session = mock_session(format!("http://{addr}/dav"), "wsgidav-mock");
    let asset = "plip-book-v2-0123456789abcdef0123456789abcdef.json";

    // 1. Create returns canonical quoted ETag with content SHA-256 digest.
    let rev1 = webdav_upload_sidecar(&session, asset, br#"{"v":1}"#.to_vec(), None)
        .await
        .expect("create should succeed");
    assert_eq!(
        rev1,
        attach_rev_digest("\"wsgidav-etag-1\"".to_owned(), &digest_bytes(br#"{"v":1}"#))
    );

    // 2. Update with rev1 succeeds and sends RFC 9110 quoted If-Match (without digest suffix).
    let rev2 = webdav_upload_sidecar(&session, asset, br#"{"v":2}"#.to_vec(), Some(&rev1))
        .await
        .expect("update with matching rev1 must succeed on WsgiDAV");
    assert_eq!(
        rev2,
        attach_rev_digest("\"wsgidav-etag-2\"".to_owned(), &digest_bytes(br#"{"v":2}"#))
    );

    // 3. Stale update with old rev1 still fails with cloudConflict.
    let stale_err =
        webdav_upload_sidecar(&session, asset, br#"{"v":3}"#.to_vec(), Some(&rev1))
            .await
            .expect_err("stale rev1 must conflict");
    assert_eq!(stale_err, CONFLICT);

    // 4. Direct atomic update via hint sends quoted If-Match and surfaces server 412 conflict.
    let foldered = cloud_paths::asset_path(asset);
    let atomic_conflict = webdav_upload_sidecar_with_hint(
        &session,
        asset,
        br#"{"v":4}"#.to_vec(),
        Some("wsgidav-etag-1"),
        Some(Some((foldered, Some("wsgidav-etag-1".to_owned())))),
    )
    .await
    .expect_err("server 412 conflict must be surfaced as cloudConflict");
    assert_eq!(atomic_conflict, CONFLICT);

    // 5. PROPFIND listing returns canonical base ETag that matches composite rev2.
    let listed = webdav_list_entries(&session).await.unwrap();
    let found = listed.iter().find(|e| e.name == asset).expect("listed sidecar");
    assert_eq!(found.rev.as_deref(), Some("\"wsgidav-etag-2\""));
    assert!(etags_match(found.rev.as_deref().unwrap(), &rev2));

    // 6. Live GET with rev returns body and composite ETag matching rev2.
    let (downloaded, live_rev) = webdav_download_named_with_rev(&session, asset)
        .await
        .unwrap()
        .expect("sidecar should exist on GET");
    assert_eq!(downloaded, br#"{"v":2}"#);
    assert_eq!(live_rev.as_deref(), Some(rev2.as_str()));

    assert_eq!(
        state.lock().unwrap().saw_if_match_headers,
        vec!["\"wsgidav-etag-1\"", "\"wsgidav-etag-1\""]
    );
    server.abort();
}

#[tokio::test]
async fn wsgidav_rapid_equal_length_etag_reuse_rejected_with_lock() {
    #[derive(Default)]
    struct WsgiMock {
        files: HashMap<String, Vec<u8>>,
        locks: HashMap<String, String>,
        lock_seq: u64,
        methods: Vec<String>,
        put_if_match: Vec<Option<String>>,
        put_if_headers: Vec<Option<String>>,
    }

    const FIXED_UNIX_SEC: u64 = 1798521514;
    let state = std::sync::Arc::new(Mutex::new(WsgiMock::default()));
    let server_state = std::sync::Arc::clone(&state);
    let (addr, server) = spawn_mock_dav_server(move |req| {
        let mut guard = server_state.lock().unwrap();
        guard.methods.push(req.method.clone());
        // WsgiDAV 4.4.1 coarse 1-second ETag: "<ino>-<int(mtime)>-<size>".
        let etag_for = |len: usize| format!("130465794-{FIXED_UNIX_SEC}-{len}");
        match req.method.as_str() {
            "MKCOL" => ("201 Created", String::new(), Vec::new()),
            "LOCK" => {
                if guard.locks.contains_key(&req.path) {
                    return ("423 Locked", String::new(), Vec::new());
                }
                guard.lock_seq += 1;
                let token = format!("opaquelocktoken:wsgi-lock-{}", guard.lock_seq);
                guard.locks.insert(req.path.clone(), token.clone());
                let existed = guard.files.contains_key(&req.path);
                if !existed {
                    guard.files.insert(req.path.clone(), Vec::new());
                }
                let xml = format!(
                    r#"<?xml version="1.0" encoding="utf-8"?><D:prop xmlns:D="DAV:"><D:lockdiscovery><D:activelock><D:locktoken><D:href>{token}</D:href></D:locktoken></D:activelock></D:lockdiscovery></D:prop>"#
                );
                let status = if existed { "200 OK" } else { "201 Created" };
                (
                    status,
                    format!("Lock-Token: <{token}>\r\nContent-Type: application/xml\r\n"),
                    xml.into_bytes(),
                )
            }
            "UNLOCK" => {
                let expected = guard.locks.get(&req.path).map(|t| format!("<{t}>"));
                if expected.is_some() && req.lock_token == expected {
                    guard.locks.remove(&req.path);
                    ("204 No Content", String::new(), Vec::new())
                } else {
                    ("409 Conflict", String::new(), Vec::new())
                }
            }
            "DELETE" => {
                if let Some(tok) = guard.locks.get(&req.path) {
                    if req.if_header.as_deref() != Some(&format!("(<{tok}>)")) {
                        return ("423 Locked", String::new(), Vec::new());
                    }
                    guard.locks.remove(&req.path);
                }
                if guard.files.remove(&req.path).is_some() {
                    ("204 No Content", String::new(), Vec::new())
                } else {
                    ("404 Not Found", String::new(), Vec::new())
                }
            }
            "GET" => match guard.files.get(&req.path) {
                Some(bytes) => {
                    let etag = format!("\"{}\"", etag_for(bytes.len()));
                    ("200 OK", format!("ETag: {etag}\r\n"), bytes.clone())
                }
                None => ("404 Not Found", String::new(), Vec::new()),
            },
            "PUT" => {
                if let Some(tok) = guard.locks.get(&req.path) {
                    if req.if_header.as_deref() != Some(&format!("(<{tok}>)")) {
                        return ("423 Locked", String::new(), Vec::new());
                    }
                }
                guard.put_if_match.push(req.if_match.clone());
                guard.put_if_headers.push(req.if_header.clone());
                if req.if_none_match.as_deref() == Some("*")
                    && guard.files.contains_key(&req.path)
                {
                    return ("412 Precondition Failed", String::new(), Vec::new());
                }
                if let Some(im) = req.if_match {
                    let current = guard
                        .files
                        .get(&req.path)
                        .map(|b| format!("\"{}\"", etag_for(b.len())));
                    if current.as_deref() != Some(im.as_str()) {
                        return ("412 Precondition Failed", String::new(), Vec::new());
                    }
                }
                let existed = guard.files.contains_key(&req.path);
                let etag = format!("\"{}\"", etag_for(req.body.len()));
                guard.files.insert(req.path, req.body);
                let status = if existed { "204 No Content" } else { "201 Created" };
                (status, format!("ETag: {etag}\r\n"), Vec::new())
            }
            "PROPFIND" => match guard.files.get(&req.path) {
                Some(bytes) => {
                    let unquoted = etag_for(bytes.len());
                    let xml = format!(
                        r#"<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:"><D:response><D:href>{}</D:href><D:propstat><D:prop><D:resourcetype/><D:getetag>{unquoted}</D:getetag><D:getcontentlength>{}</D:getcontentlength></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>"#,
                        req.path,
                        bytes.len()
                    );
                    (
                        "207 Multi-Status",
                        "Content-Type: application/xml; charset=utf-8\r\n".to_owned(),
                        xml.into_bytes(),
                    )
                }
                None => ("404 Not Found", String::new(), Vec::new()),
            },
            _ => ("405 Method Not Allowed", String::new(), Vec::new()),
        }
    })
    .await;

    let session = mock_session(format!("http://{addr}/home/review"), "wsgi-equal-lock");
    let asset = "plip-book-v2-0123456789abcdef0123456789abcdef.json";

    // Reproduce `equal-test.rs`: 7-byte create -> duplicate create conflict -> 7-byte update -> stale 7-byte write.
    let rev1 = webdav_upload_sidecar(&session, asset, br#"{"v":1}"#.to_vec(), None)
        .await
        .expect("create sidecar");
    assert_eq!(
        webdav_upload_sidecar(&session, asset, br#"{"v":2}"#.to_vec(), None)
            .await
            .unwrap_err(),
        CONFLICT
    );
    let updated = br#"{"v":3}"#;
    let rev2 = webdav_upload_sidecar(&session, asset, updated.to_vec(), Some(&rev1))
        .await
        .expect("equal-length update should succeed");
    assert!(!etags_match(&rev1, &rev2));

    let stale = webdav_upload_sidecar(&session, asset, br#"{"v":4}"#.to_vec(), Some(&rev1)).await;
    assert_eq!(stale.unwrap_err(), CONFLICT);
    let body = webdav_download_named(&session, asset).await.unwrap().unwrap();
    assert_eq!(body, updated.as_slice());

    // Verify lock hygiene, RFC 4918 `If` + `If-Match` headers, and zero lingering locks.
    {
        let guard = state.lock().unwrap();
        assert!(guard.locks.is_empty(), "all locks must be released");
        assert_eq!(guard.put_if_match.len(), 2, "stale write must not send PUT");
        assert_eq!(
            guard.put_if_match[1].as_deref(),
            Some("\"130465794-1798521514-7\"")
        );
        assert_eq!(
            guard.put_if_headers[1].as_deref(),
            Some("(<opaquelocktoken:wsgi-lock-1>)")
        );
    }

    // Concurrent writer holding a lock (`423 Locked`) must surface `CONFLICT`.
    let asset_url_path = format!("/home/review/{}", cloud_paths::asset_path(asset));
    state
        .lock()
        .unwrap()
        .locks
        .insert(asset_url_path.clone(), "opaquelocktoken:other-client".to_owned());
    let locked_err =
        webdav_upload_sidecar(&session, asset, br#"{"v":5}"#.to_vec(), Some(&rev2))
            .await
            .expect_err("423 Locked must return CONFLICT");
    assert_eq!(locked_err, CONFLICT);
    state.lock().unwrap().locks.remove(&asset_url_path);

    // If the target file was deleted concurrently and LOCK returns `201 Created`,
    // we clean up the empty lock-created file and recreate cleanly with `If-None-Match: *`.
    state.lock().unwrap().files.remove(&asset_url_path);
    let recreated_rev =
        webdav_upload_sidecar(&session, asset, br#"{"v":6}"#.to_vec(), Some(&rev2))
            .await
            .expect("deleted file should cleanly recreate after lock-null cleanup");
    assert_eq!(
        webdav_download_named(&session, asset).await.unwrap().as_deref(),
        Some(br#"{"v":6}"#.as_slice())
    );
    assert!(!etags_match(&rev2, &recreated_rev));
    assert!(state.lock().unwrap().locks.is_empty());

    server.abort();
}

#[tokio::test]
async fn equal_length_etag_reuse_rejected_without_lock_support() {
    #[derive(Default)]
    struct NoLockMock {
        body: Option<Vec<u8>>,
        lock_attempts: usize,
        put_count: usize,
    }

    let state = std::sync::Arc::new(Mutex::new(NoLockMock::default()));
    let server_state = std::sync::Arc::clone(&state);
    let (addr, server) = spawn_mock_dav_server(move |req| {
        let mut guard = server_state.lock().unwrap();
        let fixed_etag = "\"static-coarse-etag\"";
        match req.method.as_str() {
            "MKCOL" => ("201 Created", String::new(), Vec::new()),
            "LOCK" => {
                guard.lock_attempts += 1;
                ("405 Method Not Allowed", String::new(), Vec::new())
            }
            "GET" => match guard.body {
                Some(ref bytes) => ("200 OK", format!("ETag: {fixed_etag}\r\n"), bytes.clone()),
                None => ("404 Not Found", String::new(), Vec::new()),
            },
            "PUT" => {
                guard.put_count += 1;
                if req.if_none_match.as_deref() == Some("*") && guard.body.is_some() {
                    return ("412 Precondition Failed", String::new(), Vec::new());
                }
                if let Some(im) = req.if_match {
                    if guard.body.is_none() || im != fixed_etag {
                        return ("412 Precondition Failed", String::new(), Vec::new());
                    }
                }
                guard.body = Some(req.body);
                ("204 No Content", format!("ETag: {fixed_etag}\r\n"), Vec::new())
            }
            "PROPFIND" => match guard.body {
                Some(ref bytes) => {
                    let xml = format!(
                        r#"<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:"><D:response><D:href>{}</D:href><D:propstat><D:prop><D:resourcetype/><D:getetag>static-coarse-etag</D:getetag><D:getcontentlength>{}</D:getcontentlength></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>"#,
                        req.path,
                        bytes.len()
                    );
                    (
                        "207 Multi-Status",
                        "Content-Type: application/xml; charset=utf-8\r\n".to_owned(),
                        xml.into_bytes(),
                    )
                }
                None => ("404 Not Found", String::new(), Vec::new()),
            },
            _ => ("405 Method Not Allowed", String::new(), Vec::new()),
        }
    })
    .await;

    let session = mock_session(format!("http://{addr}/dav"), "nolock-coarse");
    let asset = "plip-book-v2-fedcba9876543210fedcba9876543210.json";

    let rev1 = webdav_upload_sidecar(&session, asset, br#"{"v":1}"#.to_vec(), None)
        .await
        .expect("create");
    let rev2 = webdav_upload_sidecar(&session, asset, br#"{"v":3}"#.to_vec(), Some(&rev1))
        .await
        .expect("update without lock");
    assert!(!etags_match(&rev1, &rev2));

    let stale = webdav_upload_sidecar(&session, asset, br#"{"v":4}"#.to_vec(), Some(&rev1)).await;
    assert_eq!(stale.unwrap_err(), CONFLICT);
    assert_eq!(
        webdav_download_named(&session, asset).await.unwrap().as_deref(),
        Some(br#"{"v":3}"#.as_slice())
    );

    let guard = state.lock().unwrap();
    assert_eq!(
        guard.lock_attempts, 1,
        "405 LOCK must be cached so subsequent updates skip LOCK"
    );
    assert_eq!(guard.put_count, 2, "stale equal-length write must not PUT");

    server.abort();
}

#[tokio::test]
async fn webdav_transport_rejects_stale_equal_length_write_across_clients() {
    #[derive(Default)]
    struct MultiDeviceMock {
        body: Vec<u8>,
        locks: HashMap<String, String>,
        lock_seq: u64,
    }

    let asset = "plip-book-v2-11112222333344445555666677778888.json";
    let asset_rel = cloud_paths::asset_path(asset);
    let state = std::sync::Arc::new(Mutex::new(MultiDeviceMock {
        body: br#"{"v":1}"#.to_vec(),
        ..Default::default()
    }));
    let server_state = std::sync::Arc::clone(&state);
    let asset_rel_for_server = asset_rel.clone();
    let (addr, server) = spawn_mock_dav_server(move |req| {
        let mut guard = server_state.lock().unwrap();
        let raw_etag = format!("998877-1798521514-{}", guard.body.len());
        match req.method.as_str() {
            "MKCOL" => ("201 Created", String::new(), Vec::new()),
            "LOCK" => {
                if guard.locks.contains_key(&req.path) {
                    return ("423 Locked", String::new(), Vec::new());
                }
                guard.lock_seq += 1;
                let tok = format!("opaquelocktoken:sync-{}", guard.lock_seq);
                guard.locks.insert(req.path, tok.clone());
                ("200 OK", format!("Lock-Token: <{tok}>\r\n"), Vec::new())
            }
            "UNLOCK" => {
                guard.locks.remove(&req.path);
                ("204 No Content", String::new(), Vec::new())
            }
            "GET" => (
                "200 OK",
                format!("ETag: \"{raw_etag}\"\r\n"),
                guard.body.clone(),
            ),
            "PUT" => {
                if let Some(tok) = guard.locks.get(&req.path) {
                    if req.if_header.as_deref() != Some(&format!("(<{tok}>)")) {
                        return ("423 Locked", String::new(), Vec::new());
                    }
                }
                guard.body = req.body;
                let next_etag = format!("998877-1798521514-{}", guard.body.len());
                ("204 No Content", format!("ETag: \"{next_etag}\"\r\n"), Vec::new())
            }
            "PROPFIND" => {
                let xml = format!(
                    r#"<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:"><D:response><D:href>/dav/{asset_rel_for_server}</D:href><D:propstat><D:prop><D:resourcetype/><D:getetag>{raw_etag}</D:getetag><D:getcontentlength>{}</D:getcontentlength></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>"#,
                    guard.body.len()
                );
                (
                    "207 Multi-Status",
                    "Content-Type: application/xml; charset=utf-8\r\n".to_owned(),
                    xml.into_bytes(),
                )
            }
            _ => ("405 Method Not Allowed", String::new(), Vec::new()),
        }
    })
    .await;

    let transport_b = WebDavTransport::new(
        mock_session(format!("http://{addr}/dav"), "device-b"),
        None,
    );
    let target_b = SyncTarget {
        account: "device-b",
    };

    // Device B scans inventory (receives raw PROPFIND ETag) and downloads v1.
    let delta = transport_b
        .list_cloud_inventory_delta(&target_b, None)
        .await
        .unwrap();
    let propfind_rev = delta
        .upserted_sidecars
        .iter()
        .find(|(name, _)| name == asset)
        .map(|(_, rev)| rev.clone())
        .expect("listed sidecar");
    let downloaded = transport_b
        .fetch_book_sidecar(&target_b, asset)
        .await
        .unwrap()
        .expect("downloaded v1");
    assert_eq!(downloaded, br#"{"v":1}"#);

    // Device A concurrently overwrites the server with equal-length v3 in the same second,
    // so the server's coarse ETag stays identical (`"998877-1798521514-7"`).
    state.lock().unwrap().body = br#"{"v":3}"#.to_vec();

    // Device B attempts to save v4 using the raw PROPFIND ETag (`propfind_rev`):
    // WebDavTransport enriches it with the fetched digest and rejects the stale write.
    let err = transport_b
        .save_book_sidecar(&target_b, asset, br#"{"v":4}"#.to_vec(), Some(&propfind_rev))
        .await
        .expect_err("stale equal-length write via WebDavTransport must conflict");
    assert_eq!(err, CONFLICT);
    assert_eq!(state.lock().unwrap().body, br#"{"v":3}"#);
    assert!(state.lock().unwrap().locks.is_empty());

    server.abort();
}

#[tokio::test]
#[ignore = "live WebDAV smoke test; set PLIP_TEST_WEBDAV_URL, PLIP_TEST_WEBDAV_PATH, PLIP_TEST_WEBDAV_USER, PLIP_TEST_WEBDAV_PASS"]
async fn live_webdav_roundtrip() {
    let raw_url = std::env::var("PLIP_TEST_WEBDAV_URL").expect("PLIP_TEST_WEBDAV_URL");
    let remote_path = std::env::var("PLIP_TEST_WEBDAV_PATH").ok();
    let username = std::env::var("PLIP_TEST_WEBDAV_USER").unwrap_or_default();
    let password = std::env::var("PLIP_TEST_WEBDAV_PASS").unwrap_or_default();
    let (base_url, _) =
        normalize_webdav_base_url(&raw_url, remote_path.as_deref()).expect("valid url");
    let session = Session::from_credential(&Credential {
        provider: WEBDAV_PROVIDER.to_owned(),
        subject: digest_bytes(format!("{base_url}\0{username}").as_bytes()),
        label: None,
        url: base_url,
        username,
        password,
        bypass_proxy: true,
    })
    .expect("session");
    verify_webdav_connection(&session).await.expect("connect");

    let asset = "plip-book-v2-0123456789abcdef0123456789abcdef.json";
    let rev1 = webdav_upload_sidecar(&session, asset, br#"{"v":1}"#.to_vec(), None)
        .await
        .expect("create sidecar");
    assert_eq!(
        webdav_upload_sidecar(&session, asset, br#"{"v":2}"#.to_vec(), None)
            .await
            .unwrap_err(),
        CONFLICT
    );
    // Rapid equal-length update must produce a distinct revision and reject stale rev1.
    let equal_updated = br#"{"v":3}"#;
    let rev_eq = webdav_upload_sidecar(&session, asset, equal_updated.to_vec(), Some(&rev1))
        .await
        .expect("equal-length update sidecar");
    assert!(!etags_match(&rev1, &rev_eq));
    assert_eq!(
        webdav_upload_sidecar(&session, asset, br#"{"v":4}"#.to_vec(), Some(&rev1))
            .await
            .unwrap_err(),
        CONFLICT
    );
    assert_eq!(
        webdav_download_named(&session, asset).await.unwrap().as_deref(),
        Some(equal_updated.as_slice())
    );

    let updated = br#"{"v":5,"note":"expanded"}"#;
    let rev2 = webdav_upload_sidecar(&session, asset, updated.to_vec(), Some(&rev_eq))
        .await
        .expect("update sidecar");
    assert!(!etags_match(&rev_eq, &rev2));
    assert_eq!(
        webdav_upload_sidecar(&session, asset, br#"{"v":6}"#.to_vec(), Some(&rev_eq))
            .await
            .unwrap_err(),
        CONFLICT
    );
    let listed = webdav_list_entries(&session).await.expect("list");
    let listed_rev = listed
        .iter()
        .find(|e| e.name == asset)
        .and_then(|e| e.rev.as_deref())
        .expect("listed sidecar rev");
    assert!(etags_match(listed_rev, &rev2));
    assert_eq!(
        webdav_download_named(&session, asset).await.unwrap().as_deref(),
        Some(updated.as_slice())
    );

    let media_asset = "plip-media-v1-0123456789abcdef0123456789abcdef.bin";
    let payload = vec![0x5Au8; 65_536];
    store_named_asset(&session, media_asset, payload.clone()).await.unwrap();
    let tmp = tempfile::NamedTempFile::new().unwrap();
    let total = webdav_download_file_resumable(&session, media_asset, tmp.path(), &mut |_, _| {})
        .await
        .unwrap()
        .unwrap();
    assert_eq!(total, payload.len() as u64);
    assert_eq!(std::fs::read(tmp.path()).unwrap(), payload);

    let _ = webdav_delete_named(&session, asset).await;
    let _ = webdav_delete_named(&session, media_asset).await;
    let http = session.http_client(30).unwrap();
    let _ = session.apply_auth(http.delete(session.item_url("", true))).send().await;
}

#[tokio::test]
#[ignore = "live two-device library_sync E2E test; set PLIP_TEST_WEBDAV_URL, PLIP_TEST_WEBDAV_PATH, PLIP_TEST_WEBDAV_USER, PLIP_TEST_WEBDAV_PASS"]
async fn live_webdav_full_library_sync_e2e() {
    let raw_url = std::env::var("PLIP_TEST_WEBDAV_URL").expect("PLIP_TEST_WEBDAV_URL");
    let remote_path = std::env::var("PLIP_TEST_WEBDAV_PATH").expect("PLIP_TEST_WEBDAV_PATH");
    let username = std::env::var("PLIP_TEST_WEBDAV_USER").unwrap_or_default();
    let password = std::env::var("PLIP_TEST_WEBDAV_PASS").unwrap_or_default();
    let (base_url, _) = normalize_webdav_base_url(&raw_url, Some(&remote_path)).unwrap();
    let subject = digest_bytes(format!("{base_url}\0{username}").as_bytes());
    let session = Session::from_credential(&Credential {
        provider: WEBDAV_PROVIDER.into(),
        subject: subject.clone(),
        label: None,
        url: base_url,
        username,
        password,
        bypass_proxy: true,
    })
    .unwrap();
    verify_webdav_connection(&session).await.expect("connect");

    let dir_a = tempfile::tempdir().unwrap();
    let dir_b = tempfile::tempdir().unwrap();
    let (archives_a, originals_a) = (dir_a.path().join("ComicArchives"), dir_a.path().join("Originals"));
    let (archives_b, originals_b) = (dir_b.path().join("ComicArchives"), dir_b.path().join("Originals"));
    for d in [&archives_a, &originals_a, &archives_b, &originals_b] {
        std::fs::create_dir_all(d).unwrap();
    }
    let db_a = DbState(std::sync::Arc::new(Mutex::new(
        crate::db::init_db(dir_a.path().to_path_buf()).unwrap(),
    )));
    let db_b = DbState(std::sync::Arc::new(Mutex::new(
        crate::db::init_db(dir_b.path().to_path_buf()).unwrap(),
    )));

    let book_id = "book_webdav_e2e_001";
    let orig_bytes = "WebDAV E2E content\n".repeat(1000).into_bytes();
    std::fs::write(originals_a.join(format!("{book_id}.txt")), &orig_bytes).unwrap();
    {
        let conn = db_a.0.lock().unwrap();
        let meta = serde_json::json!({
            "id": book_id, "title": "WebDAV E2E", "format": "txt",
            "totalChapters": 1, "addedAt": 1700000000000u64, "lastReadAt": 1700000001000u64
        })
        .to_string();
        conn.execute(
            "INSERT INTO books (id, updated_at, data) VALUES (?1, 1700000001000, ?2)",
            rusqlite::params![book_id, meta],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO chapters (id, book_id, chapter_index, data) VALUES (?1, ?2, 0, ?3)",
            rusqlite::params![format!("{book_id}:0"), book_id, r#"{"id":"book_webdav_e2e_001:0","blocks":[]}"#],
        )
        .unwrap();
    }
    let guard = || -> Result<(), String> { Ok(()) };
    fn e2e_opts(dir: &Path) -> library_sync::SidecarSyncOptions<'_> {
        library_sync::SidecarSyncOptions {
            archives_dir: Some(dir),
            publish_translations: true,
            auto_download_media: true,
            ..Default::default()
        }
    }
    let transport_a = WebDavTransport::new(session.clone(), None);
    library_sync::sync_book_sidecars_with_media(&transport_a, &db_a, &subject, WEBDAV_PROVIDER, &guard, e2e_opts(&archives_a))
        .await
        .expect("Device A push");
    assert!(!library_sync::sync_book_sidecars_with_media(&transport_a, &db_a, &subject, WEBDAV_PROVIDER, &guard, e2e_opts(&archives_a))
        .await
        .expect("Device A idle repeat"));

    let transport_b = WebDavTransport::new(session.clone(), None);
    assert!(library_sync::sync_book_sidecars_with_media(&transport_b, &db_b, &subject, WEBDAV_PROVIDER, &guard, e2e_opts(&archives_b))
        .await
        .expect("Device B pull"));
    assert_eq!(std::fs::read(originals_b.join(format!("{book_id}.txt"))).unwrap(), orig_bytes);

    let http = session.http_client(30).unwrap();
    let _ = session.apply_auth(http.delete(session.item_url("", true))).send().await;
}

#[test]
fn validate_named_asset_accepts_jobs_and_study_shards() {
    assert!(validate_named_asset_name(cloud_paths::JOBS_ASSET).is_ok());
    assert!(validate_named_asset_name(
        "plip-study-v1-0123456789abcdef0123456789abcdef-fedcba9876543210.json.gz"
    )
    .is_ok());
    assert!(validate_named_asset_name("../plip-jobs-v1.json").is_err());
}

#[tokio::test]
async fn webdav_targeted_inventory_and_jobs_only_avoid_full_books_scan() {
    #[derive(Default)]
    struct DavMock {
        files: HashMap<String, (String, Vec<u8>)>,
        requests: Vec<(String, String, Option<String>)>,
        etag_seq: u64,
    }

    let target_hash = cloud_paths::book_hash("book_target_1");
    let other_hash = cloud_paths::book_hash("book_untouched_2");
    let target_sidecar_path = format!("books/{target_hash}/plip-book-v2-{target_hash}.json");
    let other_sidecar_path = format!("books/{other_hash}/plip-book-v2-{other_hash}.json");
    let jobs_path = cloud_paths::asset_path(cloud_paths::JOBS_ASSET);
    let initial_jobs = serde_json::json!({
        "updatedAt": 1750000010000u64,
        "jobs": [{
            "id": "book_translation:book_target_1:zh-CN",
            "kind": "book_translation",
            "bookId": "book_target_1",
            "bookTitle": "Target",
            "status": "pending",
            "createdAt": 1750000010000u64,
            "updatedAt": 1750000010000u64,
            "targetLanguage": "zh-CN"
        }]
    })
    .to_string()
    .into_bytes();

    let state = std::sync::Arc::new(Mutex::new(DavMock::default()));
    {
        let mut guard = state.lock().unwrap();
        guard.files.insert(
            target_sidecar_path,
            ("\"etag-target-1\"".to_owned(), b"{}".to_vec()),
        );
        guard.files.insert(
            other_sidecar_path,
            ("\"etag-other-1\"".to_owned(), b"{}".to_vec()),
        );
        guard.files.insert(
            jobs_path.clone(),
            ("\"etag-jobs-1\"".to_owned(), initial_jobs),
        );
        guard.etag_seq = 1;
    }

    let server_state = std::sync::Arc::clone(&state);
    let (addr, server) = spawn_mock_dav_server(move |req| {
        let rel = req
            .path
            .strip_prefix("/dav/")
            .unwrap_or(req.path.trim_start_matches('/'))
            .trim_matches('/')
            .to_owned();
        let mut guard = server_state.lock().unwrap();
        guard
            .requests
            .push((req.method.clone(), rel.clone(), req.depth.clone()));
        match req.method.as_str() {
            "MKCOL" => ("201 Created", String::new(), Vec::new()),
            "GET" => match guard.files.get(&rel) {
                Some((etag, bytes)) => ("200 OK", format!("ETag: {etag}\r\n"), bytes.clone()),
                None => ("404 Not Found", String::new(), Vec::new()),
            },
            "PUT" => {
                if let Some(expected) = req.if_match {
                    if guard.files.get(&rel).map(|(e, _)| e.as_str()) != Some(expected.as_str())
                    {
                        return ("412 Precondition Failed", String::new(), Vec::new());
                    }
                    guard.etag_seq += 1;
                    let etag = format!("\"etag-jobs-{}\"", guard.etag_seq);
                    guard.files.insert(rel, (etag.clone(), req.body));
                    ("204 No Content", format!("ETag: {etag}\r\n"), Vec::new())
                } else {
                    guard.etag_seq += 1;
                    let etag = format!("\"etag-jobs-{}\"", guard.etag_seq);
                    guard.files.insert(rel, (etag.clone(), req.body));
                    ("201 Created", format!("ETag: {etag}\r\n"), Vec::new())
                }
            }
            "PROPFIND" if req.depth.as_deref() == Some("0") => match guard.files.get(&rel) {
                Some((etag, bytes)) => {
                    let xml = format!(
                        r#"<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:"><D:response><D:href>/dav/{rel}</D:href><D:propstat><D:prop><D:resourcetype/><D:getetag>{etag}</D:getetag><D:getcontentlength>{}</D:getcontentlength></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>"#,
                        bytes.len()
                    );
                    (
                        "207 Multi-Status",
                        "Content-Type: application/xml; charset=utf-8\r\n".to_owned(),
                        xml.into_bytes(),
                    )
                }
                None => ("404 Not Found", String::new(), Vec::new()),
            },
            "PROPFIND" => {
                let prefix = if rel.is_empty() {
                    String::new()
                } else {
                    format!("{rel}/")
                };
                let mut responses = String::new();
                for (path, (etag, bytes)) in &guard.files {
                    if let Some(rest) = path.strip_prefix(&prefix) {
                        if !rest.contains('/') {
                            responses.push_str(&format!(
                                r#"<D:response><D:href>/dav/{path}</D:href><D:propstat><D:prop><D:resourcetype/><D:getetag>{etag}</D:getetag><D:getcontentlength>{}</D:getcontentlength></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>"#,
                                bytes.len()
                            ));
                        }
                    }
                }
                if responses.is_empty() {
                    ("404 Not Found", String::new(), Vec::new())
                } else {
                    let xml = format!(
                        r#"<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">{responses}</D:multistatus>"#
                    );
                    (
                        "207 Multi-Status",
                        "Content-Type: application/xml; charset=utf-8\r\n".to_owned(),
                        xml.into_bytes(),
                    )
                }
            }
            _ => ("405 Method Not Allowed", String::new(), Vec::new()),
        }
    })
    .await;

    let transport = WebDavTransport::new(
        mock_session(format!("http://{addr}/dav"), "targeted-mock"),
        None,
    );
    let target = SyncTarget {
        account: "targeted-mock",
    };

    // 1. Targeted inventory listing ONLY touches `global/` and `books/<target_hash>/`.
    let delta = transport
        .list_targeted_book_inventory(&target, std::slice::from_ref(&target_hash))
        .await
        .unwrap();
    assert_eq!(delta.upserted_sidecars.len(), 1);
    assert_eq!(
        delta.upserted_sidecars[0].0,
        format!("plip-book-v2-{target_hash}.json")
    );
    assert_eq!(
        delta.global_revs.get(cloud_paths::JOBS_ASSET).map(String::as_str),
        Some("\"etag-jobs-1\"")
    );
    {
        let reqs = &state.lock().unwrap().requests;
        assert_eq!(reqs.len(), 2, "expected only 2 PROPFINDs (global + target book)");
        assert!(reqs.iter().all(|(m, p, d)| {
            m == "PROPFIND"
                && d.as_deref() == Some("1")
                && (p == "global" || p == &format!("books/{target_hash}"))
        }));
        assert!(!reqs.iter().any(|(_, p, _)| p.contains(&other_hash)));
    }

    // 2. `sync_jobs_only` pulls remote jobs, then idle repeat makes 1 PROPFIND Depth: 0.
    let dir = tempfile::tempdir().unwrap();
    let db = DbState(std::sync::Arc::new(Mutex::new(
        crate::db::init_db(dir.path().to_path_buf()).unwrap(),
    )));
    let guard = || -> Result<(), String> { Ok(()) };

    state.lock().unwrap().requests.clear();
    assert!(library_sync::sync_jobs_only(&transport, &db, "targeted-mock", WEBDAV_PROVIDER, &guard)
        .await
        .unwrap());
    {
        let reqs = &state.lock().unwrap().requests;
        assert!(reqs.len() <= 2, "expected <= 2 HTTP requests on jobs_only pull, got {reqs:?}");
        assert!(!reqs.iter().any(|(_, p, _)| p.starts_with("books")));
    }

    state.lock().unwrap().requests.clear();
    assert!(!library_sync::sync_jobs_only(&transport, &db, "targeted-mock", WEBDAV_PROVIDER, &guard)
        .await
        .unwrap());
    {
        let reqs = &state.lock().unwrap().requests;
        assert_eq!(reqs.len(), 1, "idle jobs_only must perform exactly 1 HTTP request");
        assert_eq!(reqs[0].0, "PROPFIND");
        assert_eq!(reqs[0].1, jobs_path);
        assert_eq!(reqs[0].2.as_deref(), Some("0"));
    }

    // 3. Local job update -> GET + atomic PUT If-Match (<= 2 HTTP requests, zero books/ scan).
    let now_ms = crate::oauth_common::now_millis();
    {
        let mut conn = db.0.lock().unwrap();
        let updated_jobs = serde_json::json!({
            "updatedAt": now_ms,
            "jobs": [{
                "id": "book_translation:book_target_1:zh-CN",
                "kind": "book_translation",
                "bookId": "book_target_1",
                "bookTitle": "Target",
                "status": "running",
                "createdAt": 1750000010000u64,
                "updatedAt": now_ms,
                "targetLanguage": "zh-CN",
                "claimedBy": "dev-local",
                "leaseExpiresAt": now_ms + 30_000
            }]
        })
        .to_string();
        crate::db::set_kv(&mut conn, "desktop_compute_jobs_v1", &updated_jobs).unwrap();
    }
    state.lock().unwrap().requests.clear();
    assert!(!library_sync::sync_jobs_only(&transport, &db, "targeted-mock", WEBDAV_PROVIDER, &guard)
        .await
        .unwrap());
    {
        let reqs = &state.lock().unwrap().requests;
        assert!(
            reqs.len() <= 2,
            "jobs_only local push should take <= 2 HTTP requests (GET + PUT), got {reqs:?}"
        );
        assert!(reqs.iter().any(|(m, p, _)| m == "PUT" && p == &jobs_path));
        assert!(!reqs.iter().any(|(_, p, _)| p.starts_with("books")));
    }

    server.abort();
}
