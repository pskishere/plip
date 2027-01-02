#![allow(dead_code)]

use std::path::Path;
use tokio::io::{AsyncWriteExt, BufWriter};

/// What a download is for, and where its progress sits on the scale.
///
/// A model download shares one progress bar with the rest of the setup, so
/// every file reports into its own slice of it.
pub struct DownloadSpec<'a> {
    /// The name of the file, shown in the progress message.
    pub label: &'a str,
    /// The step of the setup this file belongs to.
    pub stage: &'a str,
    /// Where this file's slice of the bar starts.
    pub base_pct: f32,
    /// How much of the bar this file covers.
    pub span_pct: f32,
}

impl<'a> DownloadSpec<'a> {
    /// A file that owns a slice of the bar.
    pub fn new(label: &'a str, stage: &'a str, base_pct: f32, span_pct: f32) -> Self {
        Self {
            label,
            stage,
            base_pct,
            span_pct,
        }
    }
}

/// Download a file and report how far along it is.
///
/// The download goes to a `.part` file first and is only moved into place
/// when it is complete, so an interrupted download never leaves a broken
/// file behind.
///
/// `on_progress` receives the fraction that is done, between 0 and 1.
pub async fn download_with_progress<F>(
    client: &reqwest::Client,
    url: &str,
    dest: &Path,
    label: &str,
    mut on_progress: F,
) -> Result<(), String>
where
    F: FnMut(f32, &str),
{
    if let Some(parent) = dest.parent() {
        tokio::fs::create_dir_all(parent)
            .await
            .map_err(|e| e.to_string())?;
    }
    let tmp = dest.with_extension("part");
    let mut resp = client
        .get(url)
        .send()
        .await
        .map_err(|e| format!("下载 {label} 失败: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("下载 {label} 失败 (HTTP {})", resp.status()));
    }
    let total = resp.content_length().unwrap_or(0);
    let file = tokio::fs::File::create(&tmp)
        .await
        .map_err(|e| e.to_string())?;
    let mut writer = BufWriter::with_capacity(256 * 1024, file);
    let mut downloaded: u64 = 0;
    let mut last_emit: u64 = 0;

    on_progress(0.0, &format!("正在下载 {label}…"));
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|e| format!("读取 {label} 数据流失败: {e}"))?
    {
        writer.write_all(&chunk).await.map_err(|e| e.to_string())?;
        downloaded += chunk.len() as u64;
        // The progress is reported every half a megabyte: often enough to
        // feel alive, rare enough not to drown the event channel.
        if downloaded - last_emit >= 512 * 1024 || (total > 0 && downloaded >= total) {
            last_emit = downloaded;
            let frac = if total > 0 {
                (downloaded as f32 / total as f32).clamp(0.0, 1.0)
            } else {
                0.5
            };
            let mb = downloaded as f32 / (1024.0 * 1024.0);
            let msg = if total > 0 {
                format!(
                    "正在下载 {label} ({:.1} / {:.1} MB)…",
                    mb,
                    total as f32 / (1024.0 * 1024.0)
                )
            } else {
                format!("正在下载 {label} ({:.1} MB)…", mb)
            };
            on_progress(frac, &msg);
        }
    }
    writer.flush().await.map_err(|e| e.to_string())?;
    drop(writer);
    tokio::fs::rename(&tmp, dest)
        .await
        .map_err(|e| e.to_string())?;
    Ok(())
}

/// Download a file and report its place on the whole progress bar.
///
/// The model setup downloads several files that share one bar, so every
/// file is told which slice of it it owns.
pub async fn download_asset<F>(
    client: &reqwest::Client,
    url: &str,
    dest: &Path,
    spec: &DownloadSpec<'_>,
    mut on_progress: F,
) -> Result<(), String>
where
    F: FnMut(f32, &str),
{
    download_with_progress(client, url, dest, spec.label, |frac, message| {
        let percent = (spec.base_pct + spec.span_pct * frac).clamp(0.0, 1.0);
        on_progress(percent, message);
    })
    .await
}
