use super::routes::{load_mirror_manifest, probe_preferred_kind, push_unique};
use super::*;
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::path::Path;
use std::time::Instant;
use tauri::AppHandle;

pub(super) fn parse_content_range_total(header: &str) -> Option<u64> {
    let (_, total) = header.trim().split_once('/')?;
    total.trim().parse::<u64>().ok()
}

fn format_speed(bytes_per_sec: f64) -> String {
    if !bytes_per_sec.is_finite() || bytes_per_sec <= 0.0 {
        return String::new();
    }
    let mbps = bytes_per_sec / (1024.0 * 1024.0);
    if mbps >= 0.1 {
        format!(" · {mbps:.1} MB/s")
    } else {
        format!(" · {:.0} KB/s", bytes_per_sec / 1024.0)
    }
}

pub fn verify_file_exact(path: &Path, expected_size: u64, expected_sha256: &str) -> std::io::Result<bool> {
    let mut file = std::fs::File::open(path)?;
    if file.metadata()?.len() != expected_size {
        return Ok(false);
    }
    let mut hasher = Sha256::new();
    let copied = std::io::copy(&mut file, &mut hasher)?;
    Ok(copied == expected_size && format!("{:x}", hasher.finalize()) == expected_sha256)
}

enum SourceAttemptOutcome {
    Complete { inline_sha256: Option<String> },
    RetryableError(String),
    FatalSourceError(String),
}

async fn download_from_url_resumable<F>(
    client: &reqwest::Client,
    url: &str,
    part_path: &Path,
    expected_size: u64,
    label: &str,
    on_progress: &mut F,
) -> SourceAttemptOutcome
where
    F: FnMut(f32, &str),
{
    use tokio::io::AsyncWriteExt;

    let mut received = tokio::fs::metadata(part_path)
        .await
        .map_or(0, |meta| meta.len());
    if expected_size > 0 && received > expected_size {
        let _ = tokio::fs::remove_file(part_path).await;
        received = 0;
    }
    if expected_size > 0 && received == expected_size {
        return SourceAttemptOutcome::Complete { inline_sha256: None };
    }

    let mut request = client
        .get(url)
        .header(reqwest::header::USER_AGENT, "Plip-ModelDownload/1.0");
    if received > 0 {
        request = request.header(reqwest::header::RANGE, format!("bytes={received}-"));
    }

    let mut response = match tokio::time::timeout(Duration::from_secs(20), request.send()).await {
        Ok(Ok(resp)) => resp,
        Ok(Err(error)) => {
            return SourceAttemptOutcome::RetryableError(format!("下载 {label} 失败: {error}"));
        }
        Err(_) => {
            return SourceAttemptOutcome::RetryableError(format!("连接 {label} 下载源超时"));
        }
    };

    let status = response.status();
    if status == reqwest::StatusCode::RANGE_NOT_SATISFIABLE {
        let _ = tokio::fs::remove_file(part_path).await;
        return SourceAttemptOutcome::RetryableError(format!("{label} 断点续传范围失效，正在重试"));
    }
    if !status.is_success() {
        let msg = format!("下载 {label} 失败 (HTTP {status})");
        if status.is_client_error() && status != reqwest::StatusCode::TOO_MANY_REQUESTS {
            return SourceAttemptOutcome::FatalSourceError(msg);
        }
        return SourceAttemptOutcome::RetryableError(msg);
    }

    let mut total = expected_size;
    if status == reqwest::StatusCode::PARTIAL_CONTENT {
        if received > 0 && expected_size > 0 {
            let expected_range = format!("bytes {received}-{}/{expected_size}", expected_size - 1);
            let actual_range = response
                .headers()
                .get(reqwest::header::CONTENT_RANGE)
                .and_then(|v| v.to_str().ok());
            if actual_range != Some(expected_range.as_str()) {
                return SourceAttemptOutcome::FatalSourceError(format!(
                    "{label} 续传范围不匹配，切换下载源"
                ));
            }
        }
    } else {
        // Server ignored Range and returned full 200 OK.
        if let Some(len) = response.content_length() {
            if expected_size > 0 && len != expected_size {
                return SourceAttemptOutcome::FatalSourceError(format!(
                    "{label} 文件大小异常 ({len} != {expected_size})"
                ));
            }
            if total == 0 {
                total = len;
            }
        }
        received = 0;
    }

    let file = match tokio::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(received == 0)
        .append(received > 0)
        .open(part_path)
        .await
    {
        Ok(f) => f,
        Err(error) => {
            return SourceAttemptOutcome::FatalSourceError(format!("无法写入 {label}: {error}"));
        }
    };
    let mut writer = tokio::io::BufWriter::with_capacity(256 * 1024, file);
    let mut inline_hasher = (received == 0).then(Sha256::new);
    let started_at = Instant::now();
    let start_offset = received;
    let mut last_reported = received;
    let mut last_report_at = Instant::now();

    let emit_now = |done: u64, elapsed: Duration, on_progress: &mut F| {
        let frac = if total > 0 {
            (done as f32 / total as f32).clamp(0.0, 1.0)
        } else {
            0.5
        };
        let speed = if elapsed.as_secs_f64() >= 0.35 {
            format_speed((done.saturating_sub(start_offset)) as f64 / elapsed.as_secs_f64())
        } else {
            String::new()
        };
        let mb = done as f64 / (1024.0 * 1024.0);
        let msg = if total > 0 {
            format!(
                "正在下载 {label} ({mb:.1} / {:.1} MB{speed})…",
                total as f64 / (1024.0 * 1024.0)
            )
        } else {
            format!("正在下载 {label} ({mb:.1} MB{speed})…")
        };
        on_progress(frac, &msg);
    };

    emit_now(received, Duration::ZERO, on_progress);

    loop {
        let next_chunk = tokio::time::timeout(CHUNK_STALL_TIMEOUT, response.chunk()).await;
        let chunk = match next_chunk {
            Ok(Ok(Some(bytes))) => bytes,
            Ok(Ok(None)) => break,
            Ok(Err(error)) => {
                let _ = writer.flush().await;
                return SourceAttemptOutcome::RetryableError(format!("读取 {label} 数据流失败: {error}"));
            }
            Err(_) => {
                let _ = writer.flush().await;
                return SourceAttemptOutcome::RetryableError(format!("下载 {label} 超时停滞，正在重试"));
            }
        };

        received += chunk.len() as u64;
        if expected_size > 0 && received > expected_size {
            let _ = tokio::fs::remove_file(part_path).await;
            return SourceAttemptOutcome::FatalSourceError(format!("{label} 下载数据超出预期大小"));
        }
        if let Some(hasher) = inline_hasher.as_mut() {
            hasher.update(&chunk);
        }
        if let Err(error) = writer.write_all(&chunk).await {
            return SourceAttemptOutcome::FatalSourceError(format!("保存 {label} 失败: {error}"));
        }

        if received.saturating_sub(last_reported) >= 512 * 1024
            || last_report_at.elapsed() >= Duration::from_millis(250)
            || (total > 0 && received >= total)
        {
            last_reported = received;
            last_report_at = Instant::now();
            emit_now(received, started_at.elapsed(), on_progress);
        }
    }

    if let Err(error) = writer.flush().await {
        return SourceAttemptOutcome::FatalSourceError(format!("保存 {label} 失败: {error}"));
    }
    let file = writer.into_inner();
    if let Err(error) = file.sync_all().await {
        return SourceAttemptOutcome::FatalSourceError(format!("保存 {label} 失败: {error}"));
    }

    if expected_size > 0 && received != expected_size {
        return SourceAttemptOutcome::RetryableError(format!(
            "{label} 下载中断 ({received} / {expected_size})，正在续传"
        ));
    }

    SourceAttemptOutcome::Complete {
        inline_sha256: inline_hasher.map(|h| format!("{:x}", h.finalize())),
    }
}

/// Download a verified asset from a ranked list of candidate URLs, with HTTP Range
/// resume, stall detection, automatic failover across mirrors, and strict SHA-256
/// verification before atomically moving the file into `dest`.
pub async fn download_verified_from_candidates<F>(
    client: &reqwest::Client,
    candidates: &[CandidateSource],
    dest: &Path,
    expected_size: u64,
    expected_sha256: &str,
    label: &str,
    mut on_progress: F,
) -> Result<(), String>
where
    F: FnMut(f32, &str),
{
    if dest.is_file() {
        let dest_clone = dest.to_path_buf();
        let expected_sha = expected_sha256.to_owned();
        if tokio::task::spawn_blocking(move || {
            verify_file_exact(&dest_clone, expected_size, &expected_sha).unwrap_or(false)
        })
        .await
        .unwrap_or(false)
        {
            on_progress(1.0, &format!("{label} 已就绪"));
            return Ok(());
        }
        let _ = tokio::fs::remove_file(dest).await;
    }

    if let Some(parent) = dest.parent() {
        tokio::fs::create_dir_all(parent)
            .await
            .map_err(|error| error.to_string())?;
    }
    let part_path = dest.with_extension("part");
    let mut last_error = format!("下载 {label} 失败：没有可用的下载源");

    for (index, candidate) in candidates.iter().enumerate() {
        if index > 0 {
            let existing = tokio::fs::metadata(&part_path)
                .await
                .map_or(0, |meta| meta.len());
            let frac = if expected_size > 0 {
                (existing as f32 / expected_size as f32).clamp(0.0, 0.99)
            } else {
                0.0
            };
            on_progress(frac, &format!("正在切换 {label} 下载线路…"));
        }
        for attempt in 0..=MAX_SAME_SOURCE_RETRIES {
            let before_bytes = tokio::fs::metadata(&part_path)
                .await
                .map_or(0, |meta| meta.len());
            match download_from_url_resumable(
                client,
                &candidate.url,
                &part_path,
                expected_size,
                label,
                &mut on_progress,
            )
            .await
            {
                SourceAttemptOutcome::Complete { inline_sha256 } => {
                    let verified = if let Some(hex) = inline_sha256 {
                        let actual_size = tokio::fs::metadata(&part_path)
                            .await
                            .map_or(0, |meta| meta.len());
                        actual_size == expected_size && hex == expected_sha256
                    } else {
                        let part_clone = part_path.clone();
                        let expected_sha = expected_sha256.to_owned();
                        tokio::task::spawn_blocking(move || {
                            verify_file_exact(&part_clone, expected_size, &expected_sha)
                                .unwrap_or(false)
                        })
                        .await
                        .unwrap_or(false)
                    };

                    if verified {
                        tokio::fs::rename(&part_path, dest)
                            .await
                            .map_err(|error| format!("安装 {label} 失败: {error}"))?;
                        on_progress(1.0, &format!("{label} 下载完成"));
                        return Ok(());
                    }

                    // Checksum failed — delete partial file and fail over to the next mirror.
                    let _ = tokio::fs::remove_file(&part_path).await;
                    invalidate_probe_cache();
                    last_error = format!("{label} 校验失败，请重试下载");
                    break;
                }
                SourceAttemptOutcome::RetryableError(err) => {
                    last_error = err;
                    let after_bytes = tokio::fs::metadata(&part_path)
                        .await
                        .map_or(0, |meta| meta.len());
                    let made_progress = after_bytes > before_bytes;
                    if attempt < MAX_SAME_SOURCE_RETRIES && made_progress {
                        tokio::time::sleep(Duration::from_millis(600 * (attempt as u64 + 1))).await;
                        continue;
                    }
                    // No progress or retries exhausted on this source -> switch to next source.
                    if index == 0 {
                        invalidate_probe_cache();
                    }
                    break;
                }
                SourceAttemptOutcome::FatalSourceError(err) => {
                    last_error = err;
                    if index == 0 {
                        invalidate_probe_cache();
                    }
                    break;
                }
            }
        }
    }

    Err(last_error)
}

#[allow(dead_code)]
pub async fn download_verified_asset<F>(
    app: &AppHandle,
    spec: &AssetSpec,
    dest: &Path,
    progress_spec: &crate::download_progress::DownloadSpec<'_>,
    mut on_progress: F,
) -> Result<(), String>
where
    F: FnMut(f32, &str),
{
    let client = crate::http_client::public_download(15)
        .map_err(|error| format!("创建网络客户端失败: {error}"))?;
    let candidates = resolve_candidates(app, spec).await;
    download_verified_from_candidates(
        &client,
        &candidates,
        dest,
        spec.size,
        spec.sha256,
        progress_spec.label,
        |frac, message| {
            let percent = (progress_spec.base_pct + progress_spec.span_pct * frac).clamp(0.0, 1.0);
            on_progress(percent, message);
        },
    )
    .await
}

pub(super) fn is_valid_bergamot_asset_path(path: &str) -> bool {
    if path == "db/models.json" {
        return true;
    }
    let Some(rest) = path.strip_prefix("models/") else {
        return false;
    };
    let mut parts = rest.split('/');
    let Some(pair) = parts.next() else {
        return false;
    };
    let tail: Vec<&str> = parts.collect();
    if tail.is_empty() || tail.len() > 6 {
        return false;
    }
    let valid_pair = pair.contains('-')
        && pair.len() <= 24
        && pair
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b == b'-' || b == b'_');
    let valid_tail = tail.iter().all(|seg| {
        !seg.is_empty()
            && *seg != "."
            && *seg != ".."
            && !seg.starts_with('.')
            && seg.len() <= 128
            && seg
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
    });
    let ends_gz = tail.last().is_some_and(|file| file.ends_with(".gz"));
    valid_pair && valid_tail && ends_gz
}

pub(super) fn build_bergamot_candidates(
    asset_path: &str,
    manifest: &MirrorManifest,
    prefer: SourceKind,
) -> Vec<CandidateSource> {
    let mut domestic = Vec::new();
    let mut official = Vec::new();
    let mut seen = HashSet::new();

    for base in &manifest.bergamot_bases {
        if let Some(url) = normalize_public_https_url(&format!("{base}{asset_path}")) {
            push_unique(&mut domestic, &mut seen, url, SourceKind::Domestic);
        }
    }
    if let Some(url) = normalize_public_https_url(&format!("{SITE_BERGAMOT_BASE}{asset_path}")) {
        push_unique(&mut domestic, &mut seen, url, SourceKind::Domestic);
    }
    if let Some(url) = normalize_public_https_url(&format!("{OFFICIAL_BERGAMOT_BASE}{asset_path}")) {
        push_unique(&mut official, &mut seen, url, SourceKind::Official);
    }

    match prefer {
        SourceKind::Domestic => {
            domestic.extend(official);
            domestic
        }
        SourceKind::Official => {
            official.extend(domestic);
            official
        }
    }
}

/// Fetch a Mozilla Bergamot translation registry or `.gz` model file from the
/// best reachable source (domestic mirror -> site proxy -> official GCS) on
/// native Tauri clients.
#[tauri::command]
pub async fn fetch_translation_model_asset(
    app: AppHandle,
    asset_path: String,
) -> Result<Vec<u8>, String> {
    let clean = asset_path.trim().trim_start_matches('/');
    if !is_valid_bergamot_asset_path(clean) {
        return Err("Invalid translation model asset path".to_string());
    }
    let route = current_route(&app);
    let (manifest, _) = load_mirror_manifest(&app, false).await;
    let client = crate::http_client::public_download(15).map_err(|e| e.to_string())?;

    let prefer = match route {
        DownloadRoute::Cn => SourceKind::Domestic,
        DownloadRoute::Official => SourceKind::Official,
        DownloadRoute::Auto => {
            let domestic_probe = manifest
                .bergamot_bases
                .first()
                .map(|b| format!("{b}db/models.json"))
                .unwrap_or_else(|| format!("{SITE_BERGAMOT_BASE}db/models.json"));
            let official_probe = format!("{OFFICIAL_BERGAMOT_BASE}db/models.json");
            probe_preferred_kind(&client, &domestic_probe, &official_probe, None, false)
                .await
                .preferred
        }
    };

    let candidates = build_bergamot_candidates(clean, &manifest, prefer);
    let mut last_err = "Could not download translation model asset".to_string();

    for (idx, candidate) in candidates.iter().enumerate() {
        let req = client
            .get(&candidate.url)
            .header(reqwest::header::USER_AGENT, "Plip-TranslationModel/1.0")
            .send();
        let response = match tokio::time::timeout(Duration::from_secs(20), req).await {
            Ok(Ok(resp)) => resp,
            Ok(Err(err)) => {
                last_err = format!("HTTP error: {err}");
                if idx == 0 {
                    invalidate_probe_cache();
                }
                continue;
            }
            Err(_) => {
                last_err = "Download timed out".to_string();
                if idx == 0 {
                    invalidate_probe_cache();
                }
                continue;
            }
        };
        if !response.status().is_success() {
            last_err = format!("HTTP {}", response.status());
            if idx == 0 {
                invalidate_probe_cache();
            }
            continue;
        }
        if let Some(len) = response.content_length() {
            if len as usize > MAX_BERGAMOT_ASSET_BYTES {
                last_err = "Asset exceeds size limit".to_string();
                continue;
            }
        }
        let mut buf = Vec::new();
        let mut response = response;
        let mut failed = false;
        loop {
            match tokio::time::timeout(CHUNK_STALL_TIMEOUT, response.chunk()).await {
                Ok(Ok(Some(chunk))) => {
                    if buf.len().saturating_add(chunk.len()) > MAX_BERGAMOT_ASSET_BYTES {
                        last_err = "Asset exceeds size limit".to_string();
                        failed = true;
                        break;
                    }
                    buf.extend_from_slice(&chunk);
                }
                Ok(Ok(None)) => break,
                Ok(Err(err)) => {
                    last_err = format!("Stream error: {err}");
                    failed = true;
                    break;
                }
                Err(_) => {
                    last_err = "Stream stalled".to_string();
                    failed = true;
                    break;
                }
            }
        }
        if !failed && !buf.is_empty() {
            return Ok(buf);
        }
        if idx == 0 {
            invalidate_probe_cache();
        }
    }

    Err(last_err)
}
