use super::download::is_valid_bergamot_asset_path;
use super::routes::sanitize_manifest;
use super::*;
use sha2::{Digest, Sha256};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

#[test]
fn route_parsing_and_bergamot_path_validation() {
    assert_eq!(DownloadRoute::parse("auto"), Some(DownloadRoute::Auto));
    assert_eq!(DownloadRoute::parse("cn"), Some(DownloadRoute::Cn));
    assert_eq!(DownloadRoute::parse("official"), Some(DownloadRoute::Official));
    assert_eq!(DownloadRoute::parse("invalid"), None);

    assert!(is_valid_bergamot_asset_path("db/models.json"));
    assert!(is_valid_bergamot_asset_path("models/en-zh/model.enzh.intgemm.alphas.bin.gz"));
    assert!(is_valid_bergamot_asset_path(
        "models/en-zh/llmaat_finetune10M_qe8_f2_ByQcSxGXQRqGi-UTxYE43g/exported/model.enzh.intgemm.alphas.bin.gz"
    ));
    assert!(!is_valid_bergamot_asset_path("models/../secret.gz"));
    assert!(!is_valid_bergamot_asset_path("models/en-zh//a.gz"));
    assert!(!is_valid_bergamot_asset_path("models/en-zh/a/../b.gz"));
    assert!(!is_valid_bergamot_asset_path("models/en-zh/model.bin"));
}

#[test]
fn manifest_sanitization_and_github_prefix_expansion() {
    let raw = MirrorManifest {
        assets: HashMap::from([(
            "sherpa-vocos-24khz".to_string(),
            vec![
                "https://www.modelscope.cn/models/u/r/resolve/master/models/vocos_24khz.onnx"
                    .to_string(),
                "http://insecure.example/vocos.onnx".to_string(),
                "https://127.0.0.1/vocos.onnx".to_string(),
            ],
        )]),
        bergamot_bases: vec![
            "https://www.modelscope.cn/models/u/r/resolve/master/bergamot".to_string(),
            "https://localhost/bergamot/".to_string(),
        ],
        github_prefixes: vec!["https://gh.example.cn/".to_string()],
    };
    let clean = sanitize_manifest(raw);
    assert_eq!(clean.assets["sherpa-vocos-24khz"].len(), 1);
    assert_eq!(
        clean.bergamot_bases,
        vec!["https://www.modelscope.cn/models/u/r/resolve/master/bergamot/"]
    );

    let cn_first = build_candidates_for_spec(&ASSET_ZIPVOICE_VOCODER, &clean, SourceKind::Domestic);
    assert_eq!(cn_first.len(), 3);
    assert_eq!(cn_first[0].kind, SourceKind::Domestic);
    assert!(cn_first[0].url.contains("modelscope.cn"));
    assert!(cn_first[1].url.starts_with("https://gh.example.cn/https://github.com/"));
    assert_eq!(cn_first[2].kind, SourceKind::Official);

    let official_first =
        build_candidates_for_spec(&ASSET_ZIPVOICE_VOCODER, &clean, SourceKind::Official);
    assert_eq!(official_first[0].kind, SourceKind::Official);
    assert_eq!(official_first[1].kind, SourceKind::Domestic);
}

async fn spawn_test_server(
    payload: Vec<u8>,
    mode: &'static str,
    hits: Arc<AtomicUsize>,
) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            let payload = payload.clone();
            let hits = Arc::clone(&hits);
            tokio::spawn(async move {
                let mut req_buf = [0u8; 2048];
                let n = socket.read(&mut req_buf).await.unwrap_or(0);
                let req = String::from_utf8_lossy(&req_buf[..n]);
                let hit = hits.fetch_add(1, Ordering::SeqCst);
                let range_start = req
                    .lines()
                    .find_map(|line| {
                        let lower = line.to_ascii_lowercase();
                        lower
                            .strip_prefix("range: bytes=")
                            .and_then(|rest| rest.split('-').next())
                            .and_then(|num| num.trim().parse::<usize>().ok())
                    });
                match mode {
                    "corrupt" => {
                        let bad = vec![b'X'; payload.len()];
                        let header = format!(
                            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            bad.len()
                        );
                        let _ = socket.write_all(header.as_bytes()).await;
                        let _ = socket.write_all(&bad).await;
                    }
                    "cut_then_resume" => {
                        let start = range_start.unwrap_or(0);
                        if hit == 0 && start == 0 {
                            // Send half the file and abruptly close.
                            let half = payload.len() / 2;
                            let header = format!(
                                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nAccept-Ranges: bytes\r\nConnection: close\r\n\r\n",
                                payload.len()
                            );
                            let _ = socket.write_all(header.as_bytes()).await;
                            let _ = socket.write_all(&payload[..half]).await;
                        } else if let Some(start) = range_start {
                            let slice = &payload[start..];
                            let header = format!(
                                "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes {}-{}/{}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                                start,
                                payload.len() - 1,
                                payload.len(),
                                slice.len()
                            );
                            let _ = socket.write_all(header.as_bytes()).await;
                            let _ = socket.write_all(slice).await;
                        } else {
                            let header = format!(
                                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                                payload.len()
                            );
                            let _ = socket.write_all(header.as_bytes()).await;
                            let _ = socket.write_all(&payload).await;
                        }
                    }
                    _ => {
                        if let Some(start) = range_start {
                            let slice = &payload[start..];
                            let header = format!(
                                "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes {}-{}/{}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                                start,
                                payload.len() - 1,
                                payload.len(),
                                slice.len()
                            );
                            let _ = socket.write_all(header.as_bytes()).await;
                            let _ = socket.write_all(slice).await;
                        } else {
                            let header = format!(
                                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                                payload.len()
                            );
                            let _ = socket.write_all(header.as_bytes()).await;
                            let _ = socket.write_all(&payload).await;
                        }
                    }
                }
            });
        }
    });
    format!("http://{addr}/model.bin")
}

#[tokio::test]
async fn download_fails_over_on_corrupt_mirror_and_resumes_across_interruptions() {
    let payload: Vec<u8> = (0..(128 * 1024)).map(|i| (i % 251) as u8).collect();
    let expected_sha = format!("{:x}", Sha256::digest(&payload));

    let corrupt_hits = Arc::new(AtomicUsize::new(0));
    let good_hits = Arc::new(AtomicUsize::new(0));
    let corrupt_url = spawn_test_server(payload.clone(), "corrupt", corrupt_hits.clone()).await;
    let resume_url =
        spawn_test_server(payload.clone(), "cut_then_resume", good_hits.clone()).await;

    let dir = tempfile::tempdir().unwrap();
    let dest = dir.path().join("model.bin");
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let candidates = vec![
        CandidateSource {
            url: corrupt_url,
            kind: SourceKind::Domestic,
        },
        CandidateSource {
            url: resume_url,
            kind: SourceKind::Official,
        },
    ];

    download_verified_from_candidates(
        &client,
        &candidates,
        &dest,
        payload.len() as u64,
        &expected_sha,
        "test-model",
        |_, _| {},
    )
    .await
    .expect("should reject corrupt mirror, resume on second source, and verify sha256");

    assert_eq!(corrupt_hits.load(Ordering::SeqCst), 1);
    assert_eq!(good_hits.load(Ordering::SeqCst), 2);
    assert_eq!(std::fs::read(&dest).unwrap(), payload);
    assert!(!dest.with_extension("part").exists());
}
