use super::http::handle_client_with_callback;
use super::network::{rank_lan_candidates, LanCandidate};
use super::upload::{sanitize_filename, validate_upload_filename};
use super::*;
use std::net::Ipv4Addr;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::time::timeout;
use std::str::FromStr;

fn ip(s: &str) -> Ipv4Addr {
    Ipv4Addr::from_str(s).unwrap()
}

#[test]
fn sanitize_filename_strips_traversal_control_chars_and_preserves_long_extensions() {
    assert_eq!(sanitize_filename("../../etc/passwd"), "passwd");
    assert_eq!(sanitize_filename("C:\\Books\\三体.epub"), "三体.epub");
    assert_eq!(sanitize_filename("..."), "book.epub");
    assert_eq!(sanitize_filename("a:b\nc.pdf"), "abc.pdf");

    let long_cjk = format!("{}.epub", "三体全集".repeat(40));
    let sanitized = sanitize_filename(&long_cjk);
    assert!(sanitized.ends_with(".epub"));
    assert!(sanitized.len() <= MAX_STAGED_FILENAME_BYTES);

    let long_fb2 = format!("{}.fb2.zip", "测试书籍名称".repeat(30));
    let sanitized_fb2 = sanitize_filename(&long_fb2);
    assert!(sanitized_fb2.ends_with(".fb2.zip"));
    assert!(sanitized_fb2.len() <= MAX_STAGED_FILENAME_BYTES);
}

#[test]
fn rank_lan_candidates_filters_and_ranks_interfaces() {
    let candidates = vec![
        LanCandidate {
            iface: "lo0".into(),
            ip: ip("127.0.0.1"),
            point_to_point: false,
            broadcast: false,
        },
        LanCandidate {
            iface: "utun9".into(),
            ip: ip("198.18.0.1"),
            point_to_point: true,
            broadcast: false,
        },
        LanCandidate {
            iface: "tailscale0".into(),
            ip: ip("100.64.1.2"),
            point_to_point: false,
            broadcast: false,
        },
        LanCandidate {
            iface: "pdp_ip0".into(),
            ip: ip("10.12.34.56"),
            point_to_point: true,
            broadcast: false,
        },
        LanCandidate {
            iface: "rmnet_data0".into(),
            ip: ip("10.45.2.3"),
            point_to_point: false,
            broadcast: false,
        },
        LanCandidate {
            iface: "tun0".into(),
            ip: ip("172.19.0.1"),
            point_to_point: true,
            broadcast: false,
        },
        LanCandidate {
            iface: "docker0".into(),
            ip: ip("172.17.0.1"),
            point_to_point: false,
            broadcast: true,
        },
        LanCandidate {
            iface: "en5".into(),
            ip: ip("169.254.12.34"),
            point_to_point: false,
            broadcast: true,
        },
        LanCandidate {
            iface: "bridge100".into(),
            ip: ip("172.20.10.1"),
            point_to_point: false,
            broadcast: true,
        },
        LanCandidate {
            iface: "eth0".into(),
            ip: ip("10.0.1.5"),
            point_to_point: false,
            broadcast: true,
        },
        LanCandidate {
            iface: "en0".into(),
            ip: ip("192.168.31.171"),
            point_to_point: false,
            broadcast: true,
        },
    ];

    assert_eq!(
        rank_lan_candidates(candidates),
        vec![ip("192.168.31.171"), ip("10.0.1.5"), ip("172.20.10.1")]
    );
}

#[tokio::test]
async fn stop_with_stale_session_id_does_not_kill_active_server() {
    let (tx, mut rx) = watch::channel(false);
    {
        let mut guard = state().lock().unwrap();
        guard.next_session_id = 10;
        guard.server = Some(RunningServer {
            session_id: 10,
            ips: vec!["192.168.1.10".into()],
            port: 18080,
            uploaded_count: Arc::new(Mutex::new(0)),
            shutdown_tx: tx,
        });
    }

    // Stale session id (9) must NOT stop active session (10)
    wifi_transfer_stop(Some(9)).await.unwrap();
    assert!(wifi_transfer_status().unwrap().running);
    assert!(!*rx.borrow());

    // Matching session id (10) stops active session cleanly
    wifi_transfer_stop(Some(10)).await.unwrap();
    assert!(!wifi_transfer_status().unwrap().running);
    assert!(rx.changed().await.is_ok());
    assert!(*rx.borrow());
}

#[tokio::test]
async fn http_upload_supports_content_length_expect_continue_and_chunked() {
    let tmp_dir = tempfile::tempdir().unwrap();
    let dir_path = tmp_dir.path().to_path_buf();
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let addr = listener.local_addr().unwrap();
    let uploaded_count = Arc::new(Mutex::new(0usize));
    let received = Arc::new(Mutex::new(Vec::<WifiUploadedFileEvent>::new()));

    let server_dir = dir_path.clone();
    let server_count = Arc::clone(&uploaded_count);
    let server_received = Arc::clone(&received);
    let server_task = tokio::spawn(async move {
        for _ in 0..5 {
            let (stream, _) = listener.accept().await.unwrap();
            let d = server_dir.clone();
            let c = Arc::clone(&server_count);
            let r = Arc::clone(&server_received);
            handle_client_with_callback(stream, d, c, move |ev| {
                r.lock().unwrap().push(ev);
            })
            .await;
        }
    });

    // 1. GET / returns HTML page
    {
        let mut client = TcpStream::connect(addr).await.unwrap();
        client
            .write_all(b"GET / HTTP/1.1\r\nHost: localhost\r\n\r\n")
            .await
            .unwrap();
        let mut resp = String::new();
        client.read_to_string(&mut resp).await.unwrap();
        assert!(resp.starts_with("HTTP/1.1 200 OK"));
        assert!(resp.contains("Plip 局域网 Wi-Fi 传书"));
        assert!(resp.contains(".drop{display:block"));
    }

    // 2. HEAD / returns 200 with no body
    {
        let mut client = TcpStream::connect(addr).await.unwrap();
        client
            .write_all(b"HEAD / HTTP/1.1\r\nHost: localhost\r\n\r\n")
            .await
            .unwrap();
        let mut resp = String::new();
        client.read_to_string(&mut resp).await.unwrap();
        assert!(resp.starts_with("HTTP/1.1 200 OK"));
        assert!(resp.ends_with("\r\n\r\n"));
    }

    // 3. POST /upload with Content-Length
    {
        let payload = b"hello epub bytes";
        let mut client = TcpStream::connect(addr).await.unwrap();
        let req = format!(
            "POST /upload?name=%E4%B8%89%E4%BD%93.epub HTTP/1.1\r\nHost: localhost\r\nContent-Length: {}\r\n\r\n",
            payload.len()
        );
        client.write_all(req.as_bytes()).await.unwrap();
        client.write_all(payload).await.unwrap();
        let mut resp = String::new();
        client.read_to_string(&mut resp).await.unwrap();
        assert!(resp.starts_with("HTTP/1.1 200 OK"), "resp={resp}");
        assert!(resp.contains(r#"{"ok":true}"#));
    }

    // 4. POST /upload with Expect: 100-continue
    {
        let payload = b"continued body";
        let mut client = TcpStream::connect(addr).await.unwrap();
        let req = format!(
            "POST /upload?name=test.txt HTTP/1.1\r\nHost: localhost\r\nExpect: 100-continue\r\nContent-Length: {}\r\n\r\n",
            payload.len()
        );
        client.write_all(req.as_bytes()).await.unwrap();
        let mut cont = [0u8; 25];
        client.read_exact(&mut cont).await.unwrap();
        assert_eq!(&cont, b"HTTP/1.1 100 Continue\r\n\r\n");
        client.write_all(payload).await.unwrap();
        let mut resp = String::new();
        client.read_to_string(&mut resp).await.unwrap();
        assert!(resp.starts_with("HTTP/1.1 200 OK"), "resp={resp}");
    }

    // 5. POST /upload with Transfer-Encoding: chunked
    {
        let mut client = TcpStream::connect(addr).await.unwrap();
        let req = concat!(
            "POST /upload?name=chunked.md HTTP/1.1\r\n",
            "Host: localhost\r\n",
            "Transfer-Encoding: chunked\r\n\r\n",
            "5\r\nhello\r\n",
            "6\r\n world\r\n",
            "0\r\n\r\n",
        );
        client.write_all(req.as_bytes()).await.unwrap();
        let mut resp = String::new();
        client.read_to_string(&mut resp).await.unwrap();
        assert!(resp.starts_with("HTTP/1.1 200 OK"), "resp={resp}");
    }

    server_task.await.unwrap();
    let events = received.lock().unwrap().clone();
    assert_eq!(events.len(), 3);
    assert_eq!(events[0].name, "三体.epub");
    assert_eq!(std::fs::read(&events[0].path).unwrap(), b"hello epub bytes");
    assert_eq!(events[1].name, "test.txt");
    assert_eq!(std::fs::read(&events[1].path).unwrap(), b"continued body");
    assert_eq!(events[2].name, "chunked.md");
    assert_eq!(std::fs::read(&events[2].path).unwrap(), b"hello world");

    // Clean up global staged_files map entries created by this test.
    for ev in events {
        let _ = wifi_transfer_discard_file(ev.id).await;
    }
}

#[tokio::test]
async fn tls_client_hello_fails_fast_and_absolute_uri_is_supported() {
    let tmp_dir = tempfile::tempdir().unwrap();
    let dir_path = tmp_dir.path().to_path_buf();
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let addr = listener.local_addr().unwrap();
    let uploaded_count = Arc::new(Mutex::new(0usize));

    let server_dir = dir_path.clone();
    let server_count = Arc::clone(&uploaded_count);
    let server_task = tokio::spawn(async move {
        for _ in 0..2 {
            let (stream, _) = listener.accept().await.unwrap();
            let d = server_dir.clone();
            let c = Arc::clone(&server_count);
            handle_client_with_callback(stream, d, c, |_| {}).await;
        }
    });

    // 1. Simulated TLS ClientHello must be rejected immediately (not hang for 30s).
    {
        let mut client = TcpStream::connect(addr).await.unwrap();
        client
            .write_all(&[0x16, 0x03, 0x01, 0x00, 0x05, 0x01, 0x00, 0x00, 0x01, 0x00])
            .await
            .unwrap();
        let mut resp = String::new();
        timeout(Duration::from_secs(2), client.read_to_string(&mut resp))
            .await
            .expect("TLS ClientHello must not hang")
            .unwrap();
        assert!(resp.starts_with("HTTP/1.1 400 Bad Request"), "resp={resp}");
        assert!(resp.contains("http://"));
    }

    // 2. Absolute-form HTTP URI (e.g. via local HTTP proxy) works cleanly.
    {
        let mut client = TcpStream::connect(addr).await.unwrap();
        client
            .write_all(b"GET http://192.168.31.171:18080/ HTTP/1.1\r\nHost: 192.168.31.171:18080\r\n\r\n")
            .await
            .unwrap();
        let mut resp = String::new();
        client.read_to_string(&mut resp).await.unwrap();
        assert!(resp.starts_with("HTTP/1.1 200 OK"), "resp={resp}");
        assert!(resp.contains("Plip 局域网 Wi-Fi 传书"));
        assert!(resp.contains("accept=\""));
        assert!(resp.contains("\"epub\""));
        assert!(resp.contains("\"fb2.zip\""));
    }

    server_task.await.unwrap();
}

#[test]
fn validate_upload_filename_checks_supported_and_desktop_only_formats() {
    assert_eq!(validate_upload_filename("三体.epub", false), Ok(()));
    assert_eq!(validate_upload_filename("BOOK.PDF", true), Ok(()));
    assert_eq!(validate_upload_filename("story.fb2.zip", true), Ok(()));
    assert_eq!(validate_upload_filename("comic.cbz", true), Ok(()));
    assert_eq!(validate_upload_filename("audio.mp3", true), Ok(()));
    assert_eq!(validate_upload_filename("manual.chm", false), Ok(()));
    assert_eq!(
        validate_upload_filename("manual.chm", true),
        Err("desktop_only_format")
    );
    assert_eq!(
        validate_upload_filename("legacy.doc", true),
        Err("desktop_only_format")
    );
    assert_eq!(
        validate_upload_filename("photo.png", false),
        Err("unsupported_format")
    );
    assert_eq!(
        validate_upload_filename("installer.dmg", false),
        Err("unsupported_format")
    );
    assert_eq!(
        validate_upload_filename("noextension", false),
        Err("unsupported_format")
    );
    assert_eq!(
        validate_upload_filename(".epub", false),
        Err("unsupported_format")
    );
}

#[tokio::test]
async fn post_upload_415_drains_delayed_large_and_chunked_bodies_without_reset() {
    let tmp_dir = tempfile::tempdir().unwrap();
    let dir_path = tmp_dir.path().to_path_buf();
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let addr = listener.local_addr().unwrap();
    let uploaded_count = Arc::new(Mutex::new(0usize));
    let received = Arc::new(Mutex::new(Vec::<WifiUploadedFileEvent>::new()));

    let server_dir = dir_path.clone();
    let server_count = Arc::clone(&uploaded_count);
    let server_received = Arc::clone(&received);
    let server_task = tokio::spawn(async move {
        for _ in 0..4 {
            let (stream, _) = listener.accept().await.unwrap();
            let r = Arc::clone(&server_received);
            handle_client_with_callback(stream, server_dir.clone(), Arc::clone(&server_count), move |ev| {
                r.lock().unwrap().push(ev);
            })
            .await;
        }
    });

    // 1. Delayed body arriving after headers (reproduces the TCP RST race if server closes early).
    {
        let payload = b"late unread body bytes";
        let mut client = TcpStream::connect(addr).await.unwrap();
        let req = format!(
            "POST /upload?name=photo.png HTTP/1.1\r\nHost: localhost\r\nContent-Length: {}\r\n\r\n",
            payload.len()
        );
        client.write_all(req.as_bytes()).await.unwrap();
        tokio::time::sleep(Duration::from_millis(15)).await;
        client.write_all(payload).await.unwrap();
        let mut resp = String::new();
        client.read_to_string(&mut resp).await.unwrap();
        assert!(resp.starts_with("HTTP/1.1 415 Unsupported Media Type"), "resp={resp}");
        assert!(resp.contains(r#""unsupported_format""#));
    }

    // 2. Larger unread payload (128 KiB) sent across multiple writes.
    {
        let payload = vec![b'X'; 128 * 1024];
        let mut client = TcpStream::connect(addr).await.unwrap();
        let req = format!(
            "POST /upload?name=archive.dmg HTTP/1.1\r\nHost: localhost\r\nContent-Length: {}\r\n\r\n",
            payload.len()
        );
        client.write_all(req.as_bytes()).await.unwrap();
        for chunk in payload.chunks(16 * 1024) {
            client.write_all(chunk).await.unwrap();
        }
        let mut resp = String::new();
        client.read_to_string(&mut resp).await.unwrap();
        assert!(resp.starts_with("HTTP/1.1 415 Unsupported Media Type"), "resp={resp}");
        assert!(resp.contains(r#""unsupported_format""#));
    }

    // 3. Expect: 100-continue rejected with 415 without deadlocking waiting for body.
    {
        let mut client = TcpStream::connect(addr).await.unwrap();
        let req = "POST /upload?name=photo.png HTTP/1.1\r\nHost: localhost\r\nExpect: 100-continue\r\nContent-Length: 4096\r\n\r\n";
        client.write_all(req.as_bytes()).await.unwrap();
        let mut resp = String::new();
        timeout(Duration::from_secs(2), client.read_to_string(&mut resp))
            .await
            .expect("415 with Expect: 100-continue must not stall")
            .unwrap();
        assert!(resp.starts_with("HTTP/1.1 415 Unsupported Media Type"), "resp={resp}");
    }

    // 4. Chunked body rejected with 415.
    {
        let mut client = TcpStream::connect(addr).await.unwrap();
        let req = concat!(
            "POST /upload?name=photo.png HTTP/1.1\r\n",
            "Host: localhost\r\n",
            "Transfer-Encoding: chunked\r\n\r\n",
            "a\r\nnot a book\r\n",
            "0\r\n\r\n",
        );
        client.write_all(req.as_bytes()).await.unwrap();
        let mut resp = String::new();
        client.read_to_string(&mut resp).await.unwrap();
        assert!(resp.starts_with("HTTP/1.1 415 Unsupported Media Type"), "resp={resp}");
    }

    server_task.await.unwrap();
    assert!(received.lock().unwrap().is_empty());
    assert_eq!(*uploaded_count.lock().unwrap(), 0);
    assert_eq!(std::fs::read_dir(&dir_path).unwrap().count(), 0);
}
