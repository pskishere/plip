use super::*;
use reqwest::{Client, StatusCode};
use rusqlite::Connection;
use sha2::{Digest, Sha256};
use tempfile::TempDir;

#[test]
fn derives_deterministic_token_and_verifies_constant_time_auth() {
    let token_a = derive_lan_peer_token("  my-shared-secret  ").unwrap();
    let token_b = derive_lan_peer_token("my-shared-secret").unwrap();
    assert_eq!(token_a, token_b);
    assert_eq!(token_a.len(), 64);
    assert!(token_a.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')));

    let expected = format!(
        "{:x}",
        Sha256::digest(b"plip-lan-peer-v1:my-shared-secret")
    );
    assert_eq!(token_a, expected);
    assert!(derive_lan_peer_token("   ").is_err());

    let header = format!("Bearer {token_a}");
    assert!(verify_bearer_auth(Some(&header), &token_a));
    assert!(verify_bearer_auth(Some(&format!("bearer {token_a}")), &token_a));
    assert!(!verify_bearer_auth(None, &token_a));
    assert!(!verify_bearer_auth(Some(""), &token_a));
    assert!(!verify_bearer_auth(Some(&token_a), &token_a));
    assert!(!verify_bearer_auth(Some("Basic dXNlcjpwYXNz"), &token_a));
    assert!(!verify_bearer_auth(
        Some(&format!("Bearer {}0", &token_a[..63])),
        &token_a
    ));
}

#[test]
fn rejects_path_traversal_and_disallowed_asset_names() {
    let valid_hash = "0123456789abcdef0123456789abcdef";
    assert_eq!(
        validate_lan_asset_name("plip-audiobook-v1-pack_01-manifest.json").unwrap(),
        LanAssetKind::AudiobookManifest {
            pack_id: "pack_01".to_owned(),
        }
    );
    assert_eq!(
        validate_lan_asset_name("plip-audiobook-v1-pack-ch1-ch12.plipaud").unwrap(),
        LanAssetKind::AudiobookChapter {
            pack_id: "pack-ch1".to_owned(),
            chapter_index: 12,
        }
    );
    assert_eq!(
        validate_lan_asset_name(&format!("plip-pdf-v1-{valid_hash}.pdf")).unwrap(),
        LanAssetKind::OriginalPdf {
            book_hash: valid_hash.to_owned(),
        }
    );
    assert_eq!(
        validate_lan_asset_name(&format!("plip-file-v2-{valid_hash}.epub")).unwrap(),
        LanAssetKind::OriginalFile {
            book_hash: valid_hash.to_owned(),
            ext: "epub".to_owned(),
        }
    );
    assert_eq!(
        validate_lan_asset_name(&format!("plip-media-v1-{valid_hash}.bin")).unwrap(),
        LanAssetKind::MediaArchive {
            book_hash: valid_hash.to_owned(),
        }
    );

    for bad in [
        "",
        ".",
        "..",
        "../plip.db",
        "foo.txt",
        "plip.db",
        "plip-audiobook-v1-../secret-manifest.json",
        "plip-audiobook-v1-pack%2f01-manifest.json",
        "plip-audiobook-v1-pack/01-manifest.json",
        "plip-audiobook-v1-pack\\01-manifest.json",
        "plip-audiobook-v1-pack01-ch00.plipaud",
        "plip-audiobook-v1-a-manifest.json", // pack_id < 4 chars
        "plip-audiobook-v1-pack01-manifest.json\0",
        "plip-pdf-v1-notahash.pdf",
        "plip-pdf-v1-0123456789ABCDEF0123456789ABCDEF.pdf", // uppercase hex
        "plip-file-v2-0123456789abcdef0123456789abcdef.exe",
        "plip-file-v2-0123456789abcdef0123456789abcdef.epub.bak",
        "plip-media-v1-0123456789abcdef0123456789abcdef.mp4",
        "plip-agent-v1.json",
    ] {
        assert!(
            validate_lan_asset_name(bad).is_err(),
            "expected asset name to be rejected: {bad:?}"
        );
    }
}

#[test]
fn enforces_ssrf_guard_on_lan_peer_urls_and_targets() {
    for ok in [
        "http://192.168.1.10:54321",
        "http://10.0.0.5:8080",
        "http://172.16.0.1:1234",
        "http://172.31.255.254:65535",
    ] {
        assert_eq!(validate_lan_peer_url(ok).unwrap(), ok);
    }

    for bad in [
        "http://169.254.169.254:80",
        "http://127.0.0.1:8080",
        "http://0.0.0.0:8080",
        "http://8.8.8.8:80",
        "http://100.64.0.1:8080",
        "http://198.18.0.1:8080",
        "http://172.15.0.1:8080",
        "http://172.32.0.1:8080",
        "https://192.168.1.10:54321",
        "https://evil.com",
        "http://evil.com:80",
        "http://192.168.1.10",
        "http://192.168.1.10:0",
        "http://192.168.1.10:08080",
        "http://192.168.1.10:54321/path",
        "http://192.168.1.10:54321?x=1",
        "http://192.168.1.10:54321#frag",
        "http://user:pass@192.168.1.10:54321",
        "http://[::1]:8080",
        "http://0x7f000001:80",
    ] {
        assert!(
            validate_lan_peer_url(bad).is_err(),
            "expected SSRF URL to be rejected: {bad}"
        );
    }

    let token = derive_lan_peer_token("secret-for-targets").unwrap();
    // Reject bad URL in lan_peer_set_targets
    assert!(lan_peer_set_targets(vec![LanPeerTarget {
        device_id: "dev_bad".to_owned(),
        urls: vec!["http://169.254.169.254:80".to_owned()],
        token: token.clone(),
    }])
    .is_err());

    // Deduplicates devices & caps at MAX_LAN_PEERS (8)
    let mut many = Vec::new();
    for i in 0..12u8 {
        many.push(LanPeerTarget {
            device_id: format!("dev_{}", i % 10),
            urls: vec![
                format!("http://192.168.1.{}:5000", 10 + i),
                format!("http://192.168.1.{}:5000", 10 + i),
            ],
            token: token.clone(),
        });
    }
    lan_peer_set_targets(many).unwrap();
    let stored = snapshot_targets();
    assert_eq!(stored.len(), MAX_LAN_PEERS);
    assert_eq!(stored[0].urls.len(), 1);
    lan_peer_set_targets(Vec::new()).unwrap();
    assert!(snapshot_targets().is_empty());

    // build_lan_urls strictly restricts advertised URLs to RFC 1918 private IPv4.
    let advertised = build_lan_urls(
        &[
            Ipv4Addr::new(127, 0, 0, 1),
            Ipv4Addr::new(100, 64, 1, 2),
            Ipv4Addr::new(169, 254, 10, 20),
            Ipv4Addr::new(198, 18, 0, 1),
            Ipv4Addr::new(8, 8, 8, 8),
            Ipv4Addr::new(192, 168, 1, 42),
            Ipv4Addr::new(10, 0, 0, 25),
        ],
        54321,
    );
    assert_eq!(
        advertised,
        vec!["http://192.168.1.42:54321", "http://10.0.0.25:54321"]
    );
}

#[tokio::test]
async fn end_to_end_authenticated_get_head_range_and_privacy_checks() {
    let tmp = TempDir::new().unwrap();
    let app_dir = tmp.path().to_path_buf();

    // Seed a SQLite plip.db with one public book and one private book.
    {
        let conn = Connection::open(app_dir.join("plip.db")).unwrap();
        conn.execute(
            "CREATE TABLE books (id TEXT PRIMARY KEY, updated_at INTEGER NOT NULL, data TEXT NOT NULL)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO books (id, updated_at, data) VALUES (?1, 1, ?2)",
            ["book_public", r#"{"title":"Public Book","isPrivate":false}"#],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO books (id, updated_at, data) VALUES (?1, 1, ?2)",
            ["book_secret", r#"{"title":"Private Book","isPrivate":true}"#],
        )
        .unwrap();
    }

    // Seed offline audiobook pack under `<app_data_dir>/audiobook_packs/<pack>/`.
    let pack_id = "pack_demo_1";
    let pack_dir = app_dir.join("audiobook_packs").join(pack_id);
    std::fs::create_dir_all(&pack_dir).unwrap();
    let manifest_bytes = br#"{"packId":"pack_demo_1","bookId":"book_public","chapters":[]}"#;
    let chapter_bytes = b"PLIPAUD1-chapter-0-payload-bytes";
    std::fs::write(pack_dir.join("manifest.json"), manifest_bytes).unwrap();
    std::fs::write(pack_dir.join("ch_0.plipaud"), chapter_bytes).unwrap();

    // Seed public & private PDFs + EPUB in `Originals/` and media in `MediaArchive/`.
    let originals_dir = app_dir.join("Originals");
    std::fs::create_dir_all(&originals_dir).unwrap();
    std::fs::write(originals_dir.join("book_public.pdf"), b"%PDF-1.7-public").unwrap();
    std::fs::write(originals_dir.join("book_public.epub"), b"PK\x03\x04epub-bytes").unwrap();
    std::fs::write(originals_dir.join("book_secret.pdf"), b"%PDF-1.7-secret").unwrap();

    // Seed a private audiobook pack that MUST be forbidden.
    let private_pack_id = "pack_private_1";
    let private_pack_dir = app_dir.join("audiobook_packs").join(private_pack_id);
    std::fs::create_dir_all(&private_pack_dir).unwrap();
    std::fs::write(
        private_pack_dir.join("manifest.json"),
        br#"{"packId":"pack_private_1","bookId":"book_secret","chapters":[]}"#,
    )
    .unwrap();
    std::fs::write(private_pack_dir.join("ch_0.plipaud"), b"PLIPAUD1-secret").unwrap();

    // Seed a symlink escape attempt inside `Originals/` (Unix).
    #[cfg(unix)]
    {
        let outside_secret = app_dir.join("outside.txt");
        std::fs::write(&outside_secret, b"DO-NOT-SERVE").unwrap();
        std::os::unix::fs::symlink(
            &outside_secret,
            originals_dir.join("book_symlink.pdf"),
        )
        .unwrap();
    }

    let media_dir = app_dir.join("MediaArchive");
    std::fs::create_dir_all(&media_dir).unwrap();
    std::fs::write(media_dir.join("book_public.bin"), b"MEDIA-DATA-0123456789").unwrap();

    let token = derive_lan_peer_token("test-bus-secret").unwrap();
    let (port, shutdown_tx) = spawn_server_on(("127.0.0.1", 0), app_dir.clone(), token.clone(), None)
        .await
        .unwrap();
    let base = format!("http://127.0.0.1:{port}");
    let client = Client::builder().no_proxy().build().unwrap();
    let auth_value = format!("Bearer {token}");

    // 1. Missing or wrong Authorization header MUST return 401 (including /health).
    let unauth_health = client.get(format!("{base}/health")).send().await.unwrap();
    assert_eq!(unauth_health.status(), StatusCode::UNAUTHORIZED);

    let wrong_auth = client
        .get(format!("{base}/plip-audiobook-v1-{pack_id}-manifest.json"))
        .header("Authorization", "Bearer deadbeef")
        .send()
        .await
        .unwrap();
    assert_eq!(wrong_auth.status(), StatusCode::UNAUTHORIZED);

    // 2. Authenticated GET /health returns 200 {"ok":true}.
    let health = client
        .get(format!("{base}/health"))
        .header("Authorization", &auth_value)
        .send()
        .await
        .unwrap();
    assert_eq!(health.status(), StatusCode::OK);
    assert_eq!(health.text().await.unwrap(), r#"{"ok":true}"#);

    // 3. Authenticated GET manifest.json succeeds.
    let manifest_asset = format!("plip-audiobook-v1-{pack_id}-manifest.json");
    let manifest_resp = client
        .get(format!("{base}/{manifest_asset}"))
        .header("Authorization", &auth_value)
        .send()
        .await
        .unwrap();
    assert_eq!(manifest_resp.status(), StatusCode::OK);
    assert_eq!(
        manifest_resp
            .headers()
            .get("accept-ranges")
            .and_then(|v| v.to_str().ok()),
        Some("bytes")
    );
    assert_eq!(manifest_resp.bytes().await.unwrap().as_ref(), manifest_bytes);

    // 4. Authenticated HEAD on ch0.plipaud returns Content-Length without body.
    let chapter_asset = format!("plip-audiobook-v1-{pack_id}-ch0.plipaud");
    let head_resp = client
        .head(format!("{base}/{chapter_asset}"))
        .header("Authorization", &auth_value)
        .send()
        .await
        .unwrap();
    assert_eq!(head_resp.status(), StatusCode::OK);
    assert_eq!(
        head_resp
            .headers()
            .get("content-length")
            .and_then(|v| v.to_str().ok()),
        Some(chapter_bytes.len().to_string().as_str())
    );
    assert!(head_resp.bytes().await.unwrap().is_empty());

    // 5. Authenticated Range: bytes=0-3 returns 206 Partial Content.
    let range_resp = client
        .get(format!("{base}/{chapter_asset}"))
        .header("Authorization", &auth_value)
        .header("Range", "bytes=0-3")
        .send()
        .await
        .unwrap();
    assert_eq!(range_resp.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(
        range_resp
            .headers()
            .get("content-range")
            .and_then(|v| v.to_str().ok()),
        Some(format!("bytes 0-3/{}", chapter_bytes.len()).as_str())
    );
    assert_eq!(
        range_resp
            .headers()
            .get("accept-ranges")
            .and_then(|v| v.to_str().ok()),
        Some("bytes")
    );
    assert_eq!(range_resp.bytes().await.unwrap().as_ref(), &chapter_bytes[0..4]);

    // 5b. Open-ended, suffix, unsatisfiable, and multi-range checks.
    let open_range = client
        .get(format!("{base}/{chapter_asset}"))
        .header("Authorization", &auth_value)
        .header("Range", "bytes=10-")
        .send()
        .await
        .unwrap();
    assert_eq!(open_range.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(open_range.bytes().await.unwrap().as_ref(), &chapter_bytes[10..]);

    let suffix_range = client
        .get(format!("{base}/{chapter_asset}"))
        .header("Authorization", &auth_value)
        .header("Range", "bytes=-5")
        .send()
        .await
        .unwrap();
    assert_eq!(suffix_range.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(
        suffix_range.bytes().await.unwrap().as_ref(),
        &chapter_bytes[chapter_bytes.len() - 5..]
    );

    let bad_range = client
        .get(format!("{base}/{chapter_asset}"))
        .header("Authorization", &auth_value)
        .header("Range", "bytes=9999-10000")
        .send()
        .await
        .unwrap();
    assert_eq!(bad_range.status(), StatusCode::RANGE_NOT_SATISFIABLE);

    let multi_range = client
        .get(format!("{base}/{chapter_asset}"))
        .header("Authorization", &auth_value)
        .header("Range", "bytes=0-1, 2-3")
        .send()
        .await
        .unwrap();
    assert_eq!(multi_range.status(), StatusCode::RANGE_NOT_SATISFIABLE);

    // 5c. Non-GET/HEAD rejected: 401 without auth, 405 with auth.
    let post_unauth = client.post(format!("{base}/health")).send().await.unwrap();
    assert_eq!(post_unauth.status(), StatusCode::UNAUTHORIZED);
    let post_auth = client
        .post(format!("{base}/health"))
        .header("Authorization", &auth_value)
        .send()
        .await
        .unwrap();
    assert_eq!(post_auth.status(), StatusCode::METHOD_NOT_ALLOWED);

    // 6. Public PDF, EPUB & MediaArchive succeed; Private PDF, Private Audiobook & Symlink MUST be forbidden!
    let public_pdf_asset = format!(
        "plip-pdf-v1-{}.pdf",
        crate::cloud_paths::book_hash("book_public")
    );
    let public_epub_asset = format!(
        "plip-file-v2-{}.epub",
        crate::cloud_paths::book_hash("book_public")
    );
    let private_pdf_asset = format!(
        "plip-pdf-v1-{}.pdf",
        crate::cloud_paths::book_hash("book_secret")
    );
    let public_media_asset = format!(
        "plip-media-v1-{}.bin",
        crate::cloud_paths::book_hash("book_public")
    );

    let pdf_ok = client
        .get(format!("{base}/{public_pdf_asset}"))
        .header("Authorization", &auth_value)
        .send()
        .await
        .unwrap();
    assert_eq!(pdf_ok.status(), StatusCode::OK);
    assert_eq!(pdf_ok.bytes().await.unwrap().as_ref(), b"%PDF-1.7-public");

    let epub_ok = client
        .get(format!("{base}/{public_epub_asset}"))
        .header("Authorization", &auth_value)
        .send()
        .await
        .unwrap();
    assert_eq!(epub_ok.status(), StatusCode::OK);
    assert_eq!(epub_ok.bytes().await.unwrap().as_ref(), b"PK\x03\x04epub-bytes");

    let pdf_private = client
        .get(format!("{base}/{private_pdf_asset}"))
        .header("Authorization", &auth_value)
        .send()
        .await
        .unwrap();
    assert_eq!(pdf_private.status(), StatusCode::FORBIDDEN);

    let audiobook_private = client
        .get(format!("{base}/plip-audiobook-v1-{private_pack_id}-ch0.plipaud"))
        .header("Authorization", &auth_value)
        .send()
        .await
        .unwrap();
    assert_eq!(audiobook_private.status(), StatusCode::FORBIDDEN);

    #[cfg(unix)]
    {
        let symlink_pdf_asset = format!(
            "plip-pdf-v1-{}.pdf",
            crate::cloud_paths::book_hash("book_symlink")
        );
        let symlink_resp = client
            .get(format!("{base}/{symlink_pdf_asset}"))
            .header("Authorization", &auth_value)
            .send()
            .await
            .unwrap();
        assert_eq!(symlink_resp.status(), StatusCode::FORBIDDEN);
    }

    // 7. Path traversal, URL-encoded %2f, & arbitrary files rejected with 403.
    for bad_path in [
        "/plip.db",
        "/plip-audiobook-v1-pack%2f..%2fsecret-manifest.json",
        "/foo.txt",
    ] {
        let bad_resp = client
            .get(format!("{base}{bad_path}"))
            .header("Authorization", &auth_value)
            .send()
            .await
            .unwrap();
        assert_eq!(
            bad_resp.status(),
            StatusCode::FORBIDDEN,
            "expected 403 for {bad_path}"
        );
    }

    // 8. Client helpers fetch bytes and stream atomically to file.
    let test_targets = vec![LanPeerTarget {
        device_id: "dev_local".to_owned(),
        urls: vec![base.clone()],
        token: token.clone(),
    }];
    let fetched =
        fetch_lan_asset_bytes_from_targets(&chapter_asset, &test_targets, false)
            .await
            .unwrap();
    assert_eq!(fetched.as_slice(), chapter_bytes);

    let dest_file = tmp.path().join("downloaded").join("media.bin");
    let written = download_lan_asset_to_file_from_targets(
        &public_media_asset,
        &dest_file,
        &test_targets,
        false,
    )
    .await
    .unwrap();
    assert_eq!(written, b"MEDIA-DATA-0123456789".len() as u64);
    assert_eq!(
        std::fs::read(&dest_file).unwrap().as_slice(),
        b"MEDIA-DATA-0123456789"
    );

    let _ = shutdown_tx.send(true);
}

#[tokio::test]
async fn live_tts_fails_over_to_next_lan_peer_on_503_and_stops_on_400() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    async fn spawn_mock_tts_peer(status_line: &'static str, body: &'static [u8], content_type: &'static str) -> String {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            if let Ok((mut stream, _)) = listener.accept().await {
                let mut buf = [0u8; 2048];
                let _ = stream.read(&mut buf).await;
                let resp = format!(
                    "HTTP/1.1 {status_line}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                let _ = stream.write_all(resp.as_bytes()).await;
                let _ = stream.write_all(body).await;
            }
        });
        format!("http://127.0.0.1:{port}")
    }

    let token = derive_lan_peer_token("multi-desktop-secret").unwrap();
    let req = LanLiveTtsRequest {
        text: "Hello from multi-desktop test".to_owned(),
        voice: "serena".to_owned(),
        model_variant: Some("qwen3".to_owned()),
        custom_prompt_text: None,
        num_steps: None,
    };

    // Peer 1 returns 503 (busy or model not ready); Peer 2 returns 200 audio/mpeg.
    let busy_peer = spawn_mock_tts_peer("503 Service Unavailable", br#"{"ok":false}"#, "application/json").await;
    let ready_peer = spawn_mock_tts_peer("200 OK", b"FAKE-MP3-FROM-PEER-2", "audio/mpeg").await;
    let targets = vec![
        LanPeerTarget {
            device_id: "dev_busy".to_owned(),
            urls: vec![busy_peer],
            token: token.clone(),
        },
        LanPeerTarget {
            device_id: "dev_ready".to_owned(),
            urls: vec![ready_peer],
            token: token.clone(),
        },
    ];

    let (audio, mime) = try_request_lan_live_tts_from_targets(&req, &targets, false)
        .await
        .expect("should fail over to second LAN desktop on 503");
    assert_eq!(audio, b"FAKE-MP3-FROM-PEER-2");
    assert_eq!(mime, "audio/mpeg");

    // 400 Bad Request should stop immediately without falling through.
    let bad_req_peer = spawn_mock_tts_peer("400 Bad Request", br#"{"ok":false}"#, "application/json").await;
    let fallback_peer = spawn_mock_tts_peer("200 OK", b"SHOULD-NOT-BE-USED", "audio/mpeg").await;
    let bad_targets = vec![
        LanPeerTarget {
            device_id: "dev_bad".to_owned(),
            urls: vec![bad_req_peer],
            token: token.clone(),
        },
        LanPeerTarget {
            device_id: "dev_unused".to_owned(),
            urls: vec![fallback_peer],
            token,
        },
    ];
    let result = try_request_lan_live_tts_from_targets(&req, &bad_targets, false).await;
    assert!(result.is_none());
}
