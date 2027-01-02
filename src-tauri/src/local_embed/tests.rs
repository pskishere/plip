use super::desktop_impl::*;
use std::fs::File;
use std::path::Path;
use std::sync::{Arc, Mutex};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

fn create_sized_file(path: &Path, size: u64) {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).expect("create parent dirs");
    }
    let file = File::create(path).expect("create file");
    file.set_len(size).expect("set file len");
}

fn create_mock_executable(path: &Path) {
    create_sized_file(path, 64);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755))
            .expect("chmod +x");
    }
}

#[test]
fn l2_normalize_produces_unit_vectors_and_handles_zero_and_non_finite() {
    let mut v = vec![3.0_f32, 4.0_f32];
    l2_normalize_in_place(&mut v);
    assert!((v[0] - 0.6).abs() < 1e-6);
    assert!((v[1] - 0.8).abs() < 1e-6);
    let norm = (v[0] * v[0] + v[1] * v[1]).sqrt();
    assert!((norm - 1.0).abs() < 1e-6);

    let mut zeros = vec![0.0_f32, 0.0_f32, 0.0_f32];
    l2_normalize_in_place(&mut zeros);
    assert_eq!(zeros, vec![0.0, 0.0, 0.0]);
    assert!(zeros.iter().all(|x| x.is_finite()));

    let mut mixed_non_finite = vec![f32::NAN, f32::INFINITY, 3.0_f32, 4.0_f32];
    l2_normalize_in_place(&mut mixed_non_finite);
    assert!(mixed_non_finite.iter().all(|x| x.is_finite()));
    assert_eq!(mixed_non_finite[0], 0.0);
    assert_eq!(mixed_non_finite[1], 0.0);
    assert!((mixed_non_finite[2] - 0.6).abs() < 1e-6);
    assert!((mixed_non_finite[3] - 0.8).abs() < 1e-6);

    let mut only_non_finite = vec![f32::NAN, f32::NEG_INFINITY];
    l2_normalize_in_place(&mut only_non_finite);
    assert_eq!(only_non_finite, vec![0.0, 0.0]);
}

#[test]
fn discovers_and_prioritizes_gguf_embedding_models_ignoring_partials() {
    let dir = tempfile::tempdir().expect("tempdir");
    let valid_size = 1024 * 1024 + 128;

    // Valid GGUF files of varying priority
    create_sized_file(&dir.path().join("zzz-custom.gguf"), valid_size);
    create_sized_file(&dir.path().join("aaa-custom.GGUF"), valid_size);
    create_sized_file(&dir.path().join("Qwen3-Embedding-0.6B-Q8_0.gguf"), valid_size);
    create_sized_file(&dir.path().join("nomic-embed-text-v1.5.Q4_K_M.gguf"), valid_size);
    create_sized_file(&dir.path().join("bge-small-zh-v1.5.gguf"), valid_size);
    create_sized_file(&dir.path().join("bge-m3-Q4_K_M.gguf"), valid_size);
    create_sized_file(&dir.path().join("multilingual-e5-small.gguf"), valid_size);
    create_sized_file(&dir.path().join("gte-multilingual-base.gguf"), valid_size);

    // Ignored entries: partials, too small (<= 1 MiB), hidden files, directories, non-gguf
    create_sized_file(&dir.path().join("bge-m3.gguf.part"), valid_size);
    create_sized_file(&dir.path().join("bge-m3.gguf.tmp"), valid_size);
    create_sized_file(&dir.path().join("bge-m3.part.gguf"), valid_size);
    create_sized_file(&dir.path().join("bge-m3.tmp.gguf"), valid_size);
    create_sized_file(&dir.path().join(".hidden-bge-m3.gguf"), valid_size);
    create_sized_file(&dir.path().join("._bge-m3.gguf"), valid_size);
    create_sized_file(&dir.path().join("too-small.gguf"), 1024 * 1024);
    create_sized_file(&dir.path().join("empty.gguf"), 0);
    create_sized_file(&dir.path().join("notes.txt"), valid_size);
    std::fs::create_dir_all(dir.path().join("subdir.gguf")).expect("create dir");

    let found = discover_gguf_models(dir.path());
    assert_eq!(
        found,
        vec![
            "bge-m3-Q4_K_M.gguf",
            "bge-small-zh-v1.5.gguf",
            "nomic-embed-text-v1.5.Q4_K_M.gguf",
            "gte-multilingual-base.gguf",
            "multilingual-e5-small.gguf",
            "Qwen3-Embedding-0.6B-Q8_0.gguf",
            "aaa-custom.GGUF",
            "zzz-custom.gguf",
        ]
    );
}

#[test]
fn rejects_path_traversal_model_names() {
    for invalid in [
        "",
        "   ",
        ".gguf",
        ".hidden.gguf",
        "../bge-m3.gguf",
        "..\\bge-m3.gguf",
        "sub/bge-m3.gguf",
        "sub\\bge-m3.gguf",
        "/etc/passwd.gguf",
        "bge..m3.gguf",
        "C:bge-m3.gguf",
        "bge-m3.bin",
        "bge-m3.gguf.part",
        "bge-m3.part.gguf",
        "bge-m3.tmp.gguf",
        "bad\0name.gguf",
        "bad\nname.gguf",
    ] {
        assert!(
            validate_model_name(invalid).is_err(),
            "expected invalid model name to be rejected: {invalid:?}"
        );
    }

    for valid in [
        "bge-m3.gguf",
        "nomic-embed-text-v1.5.Q4_K_M.GGUF",
        "  Qwen3-Embedding-0.6B.gguf  ",
    ] {
        assert!(
            validate_model_name(valid).is_ok(),
            "expected valid model name to pass: {valid:?}"
        );
    }
}

#[test]
fn parses_openai_embeddings_response_in_index_order_and_rejects_mismatched_dims() {
    let out_of_order = r#"{
        "data": [
            { "index": 2, "embedding": [7.0, 8.0, 9.0] },
            { "index": 0, "embedding": [1.0, 2.0, 3.0] },
            { "index": 1, "embedding": [4.0, 5.0, 6.0] }
        ]
    }"#;
    let (dims, vecs) =
        parse_openai_embeddings_response(out_of_order, 3, None).expect("valid response");
    assert_eq!(dims, 3);
    assert_eq!(
        vecs,
        vec![
            vec![1.0, 2.0, 3.0],
            vec![4.0, 5.0, 6.0],
            vec![7.0, 8.0, 9.0],
        ]
    );

    let mismatched_dims = r#"{
        "data": [
            { "index": 0, "embedding": [1.0, 2.0, 3.0] },
            { "index": 1, "embedding": [4.0, 5.0] }
        ]
    }"#;
    assert!(parse_openai_embeddings_response(mismatched_dims, 2, None).is_err());

    let cross_batch_mismatch = r#"{
        "data": [
            { "index": 0, "embedding": [1.0, 2.0] }
        ]
    }"#;
    assert!(parse_openai_embeddings_response(cross_batch_mismatch, 1, Some(3)).is_err());

    let duplicate_idx = r#"{
        "data": [
            { "index": 0, "embedding": [1.0, 2.0] },
            { "index": 0, "embedding": [3.0, 4.0] }
        ]
    }"#;
    assert!(parse_openai_embeddings_response(duplicate_idx, 2, None).is_err());

    let wrong_count = r#"{
        "data": [
            { "index": 0, "embedding": [1.0, 2.0] }
        ]
    }"#;
    assert!(parse_openai_embeddings_response(wrong_count, 2, None).is_err());
}

#[test]
fn discovers_llama_server_in_priority_order() {
    let root = tempfile::tempdir().expect("tempdir");
    let app_data = root.path().join("app-data");
    let res_dir = root.path().join("resources");
    let path_dir = root.path().join("path-bin");

    #[cfg(target_os = "windows")]
    let bin_name = "llama-server.exe";
    #[cfg(not(target_os = "windows"))]
    let bin_name = "llama-server";

    let path_bin = path_dir.join(bin_name);
    create_mock_executable(&path_bin);
    assert_eq!(
        discover_llama_server(Some(&app_data), Some(&res_dir), Some(path_dir.as_os_str())),
        Some(path_bin)
    );

    let res_bin = res_dir.join("local-mt").join(bin_name);
    create_mock_executable(&res_bin);
    assert_eq!(
        discover_llama_server(Some(&app_data), Some(&res_dir), Some(path_dir.as_os_str())),
        Some(res_bin)
    );

    let mt_bin = app_data.join("local-mt/runtime").join(bin_name);
    create_mock_executable(&mt_bin);
    assert_eq!(
        discover_llama_server(Some(&app_data), Some(&res_dir), Some(path_dir.as_os_str())),
        Some(mt_bin)
    );

    let embed_bin = app_data.join("local-embed").join(bin_name);
    create_mock_executable(&embed_bin);
    assert_eq!(
        discover_llama_server(Some(&app_data), Some(&res_dir), Some(path_dir.as_os_str())),
        Some(embed_bin)
    );
}

#[tokio::test]
async fn loopback_embeddings_http_roundtrip_batches_and_normalizes() {
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind loopback listener");
    let port = listener.local_addr().expect("local addr").port();
    let expected_token = "test-random-bearer-token-32bytes";
    let observed_batches: Arc<Mutex<Vec<usize>>> = Arc::new(Mutex::new(Vec::new()));
    let observed_batches_srv = Arc::clone(&observed_batches);

    let server_task = tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            let batches = Arc::clone(&observed_batches_srv);
            tokio::spawn(async move {
                let mut buf = Vec::new();
                let mut temp = [0u8; 4096];
                let header_end = loop {
                    let Ok(n) = stream.read(&mut temp).await else {
                        return;
                    };
                    if n == 0 {
                        return;
                    }
                    buf.extend_from_slice(&temp[..n]);
                    if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                        break pos + 4;
                    }
                };

                let headers = String::from_utf8_lossy(&buf[..header_end]).to_string();
                let content_length = headers
                    .lines()
                    .find_map(|line| {
                        let (k, v) = line.split_once(':')?;
                        if k.eq_ignore_ascii_case("content-length") {
                            v.trim().parse::<usize>().ok()
                        } else {
                            None
                        }
                    })
                    .unwrap_or(0);

                while buf.len() < header_end + content_length {
                    let Ok(n) = stream.read(&mut temp).await else {
                        return;
                    };
                    if n == 0 {
                        break;
                    }
                    buf.extend_from_slice(&temp[..n]);
                }

                let auth_ok = headers.lines().any(|line| {
                    line.split_once(':').is_some_and(|(k, v)| {
                        k.eq_ignore_ascii_case("authorization")
                            && v.trim() == format!("Bearer {expected_token}")
                    })
                });

                if !auth_ok {
                    let body = r#"{"error":"unauthorized"}"#;
                    let resp = format!(
                        "HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    let _ = stream.write_all(resp.as_bytes()).await;
                    return;
                }

                let req_json: serde_json::Value =
                    serde_json::from_slice(&buf[header_end..header_end + content_length])
                        .expect("valid json body");
                let inputs = req_json["input"].as_array().expect("input array");
                batches.lock().unwrap().push(inputs.len());

                // Return items in reversed index order with non-unit vectors derived from text id.
                let mut data = Vec::with_capacity(inputs.len());
                for (idx, item) in inputs.iter().enumerate().rev() {
                    let text = item.as_str().expect("string input");
                    let n: f32 = text
                        .strip_prefix("item-")
                        .and_then(|s| s.parse::<f32>().ok())
                        .unwrap_or(1.0);
                    data.push(serde_json::json!({
                        "index": idx,
                        "embedding": [3.0 * (n + 1.0), 4.0 * (n + 1.0), 0.0],
                    }));
                }
                let resp_body = serde_json::json!({ "data": data }).to_string();
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    resp_body.len(),
                    resp_body
                );
                let _ = stream.write_all(resp.as_bytes()).await;
            });
        }
    });

    let client = crate::http_client::loopback_no_proxy(5, 30, true).expect("loopback client");
    let texts: Vec<String> = (0..35).map(|i| format!("item-{i}")).collect();

    let res = embed_texts_via_endpoint(
        &client,
        port,
        expected_token,
        "bge-m3.gguf",
        &texts,
        true,
    )
    .await
    .expect("batched loopback roundtrip should succeed");

    assert_eq!(res.model_name, "bge-m3.gguf");
    assert_eq!(res.dimensions, 3);
    assert_eq!(res.embeddings.len(), 35);
    assert_eq!(*observed_batches.lock().unwrap(), vec![16, 16, 3]);

    for vec in &res.embeddings {
        assert!((vec[0] - 0.6).abs() < 1e-5);
        assert!((vec[1] - 0.8).abs() < 1e-5);
        assert!(vec[2].abs() < 1e-6);
        let norm = (vec[0] * vec[0] + vec[1] * vec[1] + vec[2] * vec[2]).sqrt();
        assert!((norm - 1.0).abs() < 1e-5);
    }

    // Verify unauthorized Bearer token is rejected.
    let unauth = embed_texts_via_endpoint(
        &client,
        port,
        "wrong-token",
        "bge-m3.gguf",
        &["item-0".to_string()],
        true,
    )
    .await;
    assert!(unauth.is_err());

    server_task.abort();
}
