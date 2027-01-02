//! Host-side YouTube media engine.
//!
//! Only engine work lives here: the bundled `yt-dlp` / QuickJS / ffmpeg sidecars and
//! downloading a video into the media archive for embed-restricted playback. Site
//! protocol (metadata, playability, captions, collections) belongs to the
//! `plip.youtube` source plugin; sign-in cookies come only from its encrypted vault.

use serde::Serialize;
#[cfg(not(feature = "app-store"))]
use std::path::{Path, PathBuf};
#[cfg(not(any(target_os = "android", target_os = "ios", feature = "app-store")))]
use tauri::Emitter;
#[cfg(not(feature = "app-store"))]
use tauri::Manager;
use tauri::{command, AppHandle};

#[cfg(not(any(target_os = "android", target_os = "ios", feature = "app-store")))]
fn video_id_of(url: &str) -> Option<String> {
    let trimmed = url.trim();
    // Bare 11-char id.
    if trimmed.len() == 11
        && trimmed
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Some(trimmed.to_owned());
    }
    let without_scheme = trimmed
        .split_once("://")
        .map(|(_, rest)| rest)
        .unwrap_or(trimmed);
    let (host, path_and_query) = without_scheme.split_once('/')?;
    let (path, query) = path_and_query.split_once('?').unwrap_or((path_and_query, ""));
    let query_param = |name: &str| {
        query.split('&').find_map(|pair| {
            let (key, value) = pair.split_once('=')?;
            (key == name).then(|| value.to_owned())
        })
    };
    let id_from = |value: &str| {
        let id = value.split(['&', '/', '#']).next().unwrap_or(value);
        (id.len() == 11 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_'))
            .then(|| id.to_owned())
    };
    let host = host.split(':').next().unwrap_or(host).trim_end_matches('.').to_ascii_lowercase();
    if host == "youtu.be" || host == "www.youtu.be" {
        return id_from(path);
    }
    let is_youtube_host = host == "youtube.com"
        || host.ends_with(".youtube.com")
        || host == "youtube-nocookie.com"
        || host.ends_with(".youtube-nocookie.com");
    if is_youtube_host {
        if let Some(id) = query_param("v").and_then(|value| id_from(&value)) {
            return Some(id);
        }
        for kind in ["shorts/", "embed/", "live/"] {
            if let Some(rest) = path.strip_prefix(kind) {
                return id_from(rest);
            }
        }
    }
    None
}

// ---------------------------------------------------------------------------
// Video download for embed-restricted videos (v2: in-app cookie login)
// ---------------------------------------------------------------------------

#[cfg(not(any(target_os = "android", target_os = "ios", feature = "app-store")))]
use serde::Deserialize;

#[cfg(not(any(target_os = "android", target_os = "ios", feature = "app-store")))]
#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct YoutubeDownloadProgress {
    pub book_id: String,
    pub phase: String, // "resolving" | "downloading" | "merging" | "done" | "error"
    pub percent: f64,
    pub message: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct YoutubeDownloadResult {
    /// File name inside the media archive (playable via plipmedia://).
    pub file_name: String,
    pub size_bytes: u64,
}

/// Locate a sidecar binary that ships with the app.
///
/// The lookup never falls back to the machine's own installation: what the
/// user happens to have installed must not change how the app behaves. The
/// binary is looked up in the app's own resources first (`bundle.resources`
/// keeps the folder structure, so the helpers sit in `resources/bin`) and
/// then next to the executable, which is where a development build keeps
/// them.
#[cfg(not(feature = "app-store"))]
fn sidecar_cache() -> &'static std::sync::Mutex<std::collections::HashMap<String, String>> {
    static CACHE: std::sync::OnceLock<std::sync::Mutex<std::collections::HashMap<String, String>>> =
        std::sync::OnceLock::new();
    CACHE.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()))
}

#[cfg(not(feature = "app-store"))]
pub(crate) fn sidecar_path(app: &AppHandle, names: &[&str]) -> Option<String> {
    let cache_key = names.join("\0");
    if let Ok(guard) = sidecar_cache().lock() {
        if let Some(cached) = guard.get(&cache_key) {
            if Path::new(cached).is_file() {
                return Some(cached.clone());
            }
        }
    }
    const LAYOUTS: [&str; 2] = ["resources/bin", ""];
    let mut roots: Vec<PathBuf> = Vec::new();
    if let Ok(resource_dir) = app.path().resource_dir() {
        roots.push(resource_dir);
    }
    if let Ok(exe) = std::env::current_exe() {
        roots.extend(exe.ancestors().map(Path::to_path_buf));
    }
    for root in roots {
        for layout in LAYOUTS {
            for name in names {
                let candidate = root.join(layout).join(name);
                if candidate.is_file() {
                    #[cfg(unix)]
                    {
                        use std::os::unix::fs::PermissionsExt;
                        if let Ok(meta) = std::fs::metadata(&candidate) {
                            if (meta.permissions().mode() & 0o111) == 0 {
                                let _ = std::fs::set_permissions(
                                    &candidate,
                                    std::fs::Permissions::from_mode(0o755),
                                );
                            }
                        }
                    }
                    let resolved = candidate.to_string_lossy().into_owned();
                    if let Ok(mut guard) = sidecar_cache().lock() {
                        guard.insert(cache_key, resolved.clone());
                    }
                    return Some(resolved);
                }
            }
        }
    }
    None
}

/// Resolve the yt-dlp binary.
#[cfg(not(any(target_os = "android", target_os = "ios", feature = "app-store")))]
pub(crate) fn ytdlp_binary(app: &AppHandle) -> Result<String, String> {
    sidecar_path(app, &["yt-dlp", "yt-dlp-macos", "yt-dlp.exe"])
        .ok_or_else(|| "视频下载组件未就绪，请重新安装应用或稍后再试。".to_owned())
}

/// The JavaScript engine yt-dlp needs to solve YouTube's signature
/// challenges. Without one it cannot even select a progressive MP4.
#[cfg(not(any(target_os = "android", target_os = "ios", feature = "app-store")))]
pub(crate) fn quickjs_binary(app: &AppHandle) -> Option<String> {
    sidecar_path(app, &["qjs", "qjs.exe", "quickjs"])
}

/// The static ffmpeg build yt-dlp uses to merge separate streams.
#[cfg(not(any(target_os = "android", target_os = "ios", feature = "app-store")))]
fn ffmpeg_binary(app: &AppHandle) -> Option<String> {
    sidecar_path(app, &["ffmpeg", "ffmpeg.exe"])
}

/// Render a short-lived Netscape cookie file from the encrypted vault of an installed
/// YouTube media plugin, so `yt-dlp` can fetch members-only streams without plaintext
/// cookies ever persisting on disk. The temp file is removed when dropped.
#[cfg(not(any(target_os = "android", target_os = "ios", feature = "app-store")))]
fn stage_cookie_copy(app: &AppHandle) -> Option<tempfile::NamedTempFile> {
    let netscape = crate::plugin_secrets::youtube_plugin_export_netscape_cookies(app)?;
    let temp = tempfile::Builder::new()
        .prefix("plip-yt-cookies-")
        .suffix(".txt")
        .tempfile()
        .ok()?;
    std::fs::write(temp.path(), netscape).ok()?;
    Some(temp)
}

#[cfg(not(any(target_os = "android", target_os = "ios", feature = "app-store")))]
type DownloadCancelMap = std::collections::HashMap<String, (u64, tokio::sync::watch::Sender<bool>)>;

#[cfg(not(any(target_os = "android", target_os = "ios", feature = "app-store")))]
fn download_cancels() -> &'static std::sync::Mutex<DownloadCancelMap> {
    static CANCELS: std::sync::OnceLock<std::sync::Mutex<DownloadCancelMap>> =
        std::sync::OnceLock::new();
    CANCELS.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()))
}

#[cfg(not(any(target_os = "android", target_os = "ios", feature = "app-store")))]
fn next_download_token() -> u64 {
    static SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
    SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
}

#[cfg(not(any(target_os = "android", target_os = "ios", feature = "app-store")))]
struct DownloadCancelGuard {
    book_id: String,
    token: u64,
}

#[cfg(not(any(target_os = "android", target_os = "ios", feature = "app-store")))]
impl Drop for DownloadCancelGuard {
    fn drop(&mut self) {
        if let Ok(mut map) = download_cancels().lock() {
            if map.get(&self.book_id).is_some_and(|(tok, _)| *tok == self.token) {
                map.remove(&self.book_id);
            }
        }
    }
}

/// Immediately terminate any in-flight `yt-dlp` download for `book_id`.
#[command]
pub fn youtube_cancel_download(book_id: String) {
    #[cfg(not(any(target_os = "android", target_os = "ios", feature = "app-store")))]
    if let Ok(mut map) = download_cancels().lock() {
        if let Some((_, tx)) = map.remove(&book_id) {
            let _ = tx.send(true);
        }
    }
    #[cfg(any(target_os = "android", target_os = "ios", feature = "app-store"))]
    let _ = book_id;
}

/// Download a YouTube video into the media archive. Emits progress events on
/// the "youtube-download" channel. Supports cookie-based member content.
#[command]
pub async fn youtube_download_video(
    app: AppHandle,
    video_id: String,
    book_id: String,
    audio_only: bool,
) -> Result<YoutubeDownloadResult, String> {
    // Mobile and App Store builds ship no video downloader sidecar.
    #[cfg(any(target_os = "android", target_os = "ios", feature = "app-store"))]
    {
        let _ = (app, video_id, book_id, audio_only);
        return Err("当前版本不支持下载在线视频，请改用本地音视频或字幕导入。".into());
    }

    #[cfg(not(any(target_os = "android", target_os = "ios", feature = "app-store")))]
    {
        if !crate::book_id::valid_book_id(&book_id) {
            return Err("invalid_book_id".into());
        }
        let clean_video_id = video_id_of(&video_id)
            .ok_or_else(|| "无效的 YouTube 视频 ID".to_owned())?;
        let bin = ytdlp_binary(&app)?;
        let _temp_cookies = stage_cookie_copy(&app);

        let archive_dir = crate::media_archive::root_for(&app)?;
        std::fs::create_dir_all(&archive_dir).map_err(|e| e.to_string())?;
        // Download to a temp name then rename so partial downloads never pollute the archive.
        let staging = archive_dir.join(format!("staging-{book_id}.%(ext)s"));
        // The plipmedia:// protocol serves "{book_id}.bin"; the real container is
        // conveyed through the ?name= query, so the stored extension is irrelevant.
        let final_path = archive_dir.join(format!("{book_id}.bin"));
        // Reported back to the player so the protocol picks the right MIME type.
        let final_name = if audio_only { format!("{book_id}.m4a") } else { format!("{book_id}.mp4") };

        let app_for_progress = app.clone();
        let book_for_progress = book_id.clone();
        let emit = move |phase: &str, percent: f64, message: &str| {
            let _ = app_for_progress.emit(
                "youtube-download",
                YoutubeDownloadProgress {
                    book_id: book_for_progress.clone(),
                    phase: phase.to_owned(),
                    percent,
                    message: message.to_owned(),
                },
            );
        };

        // A copy may already sit in the archive from an earlier run. Downloading a
        // second one would waste hundreds of megabytes, so reuse it and just
        // make sure the book is flagged as downloaded.
        if let Ok(meta) = std::fs::metadata(&final_path) {
            if meta.is_file() && meta.len() > 0 {
                let size = meta.len();
                let _ = crate::db::db_update_book(
                    app.clone(),
                    book_id.clone(),
                    serde_json::json!({ "downloadedVideo": true }).to_string(),
                    0,
                    None,
                )
                .await;
                emit("done", 100.0, "已存在本地副本");
                return Ok(YoutubeDownloadResult { file_name: final_name, size_bytes: size });
            }
        }

        emit("resolving", 0.0, "正在解析视频信息…");

        let mut args: Vec<String> = vec![
            "--no-playlist".into(),
            "--newline".into(),
            "--no-part".into(),
            "-o".into(),
            staging.to_string_lossy().into_owned(),
        ];
        // yt-dlp needs a JavaScript runtime to solve YouTube's signature
        // challenges; without it not even a progressive MP4 can be selected.
        if let Some(qjs) = quickjs_binary(&app) {
            args.push("--js-runtimes".into());
            args.push(format!("quickjs:{qjs}"));
        }
        // Merging the separate video/audio streams requires ffmpeg.
        if let Some(ffmpeg) = ffmpeg_binary(&app) {
            args.push("--ffmpeg-location".into());
            args.push(ffmpeg);
        }
        if audio_only {
            args.push("-f".into());
            args.push("bestaudio[ext=m4a]/bestaudio".into());
        } else {
            // Prefer an H.264 MP4 up to 1080p; fall back to a progressive file and
            // finally to any stream pair. AV1/VP9 are skipped on purpose: some
            // players handle them poorly, and MP4 is the safest container.
            const VIDEO_FORMAT: &str = "bv*[ext=mp4][vcodec^=avc1][height<=1080]+ba[ext=m4a]/b[ext=mp4][vcodec!*=av01][height<=1080]/bv*+ba/b";
            args.push("-f".into());
            args.push(VIDEO_FORMAT.to_owned());
            args.push("--merge-output-format".into());
            args.push("mp4".into());
        }
        if let Some(ref temp_jar) = _temp_cookies {
            args.push("--cookies".into());
            args.push(temp_jar.path().to_string_lossy().into_owned());
        }
        args.push("--".into());
        args.push(format!("https://www.youtube.com/watch?v={clean_video_id}"));

        // Keep yt-dlp's stderr log outside the `staging-{book_id}.*` namespace so
        // it can never be selected as the downloaded media payload.
        let log_path = archive_dir.join(format!("staging-log-{book_id}.log"));

        let download_result: Result<(), String> = {
            use tokio::io::{AsyncBufReadExt, BufReader};
            let (cancel_tx, mut cancel_rx) = tokio::sync::watch::channel(false);
            let cancel_token = next_download_token();
            if let Ok(mut map) = download_cancels().lock() {
                if let Some((_, prev)) = map.insert(book_id.clone(), (cancel_token, cancel_tx)) {
                    let _ = prev.send(true);
                }
            }
            let _cancel_guard = DownloadCancelGuard {
                book_id: book_id.clone(),
                token: cancel_token,
            };
            let log_file = std::fs::File::create(&log_path).map_err(|e| e.to_string())?;
            let mut cmd = tokio::process::Command::new(&bin);
            #[cfg(target_os = "windows")]
            cmd.creation_flags(0x08000000);
            let mut child = cmd
                .args(&args)
                .stdout(std::process::Stdio::piped())
                .stderr(std::process::Stdio::from(log_file))
                .kill_on_drop(true)
                .spawn()
                .map_err(|e| format!("启动 yt-dlp 失败: {e}"))?;

            let mut cancelled = false;
            if let Some(stdout) = child.stdout.take() {
                let mut lines = BufReader::new(stdout).lines();
                loop {
                    tokio::select! {
                        biased;
                        changed = cancel_rx.changed() => {
                            if changed.is_ok() && *cancel_rx.borrow() {
                                cancelled = true;
                                let _ = child.kill().await;
                                break;
                            }
                        }
                        next = lines.next_line() => {
                            match next {
                                Ok(Some(line)) => {
                                    if let Some(rest) = line.strip_prefix("[download]") {
                                        let rest = rest.trim();
                                        if let Some(percent_str) = rest.split('%').next() {
                                            if let Ok(percent) = percent_str.trim().parse::<f64>() {
                                                emit("downloading", percent.clamp(0.0, 100.0), "正在下载视频…");
                                            }
                                        }
                                    } else if line.contains("Merging formats") || line.contains("Merger") {
                                        emit("merging", 99.0, "正在合并音视频…");
                                    }
                                }
                                Ok(None) | Err(_) => break,
                            }
                        }
                    }
                }
            }
            let status = if cancelled {
                let _ = child.wait().await;
                None
            } else {
                tokio::select! {
                    biased;
                    changed = cancel_rx.changed() => {
                        if changed.is_ok() && *cancel_rx.borrow() {
                            cancelled = true;
                            let _ = child.kill().await;
                            let _ = child.wait().await;
                            None
                        } else {
                            Some(child.wait().await.map_err(|e| e.to_string())?)
                        }
                    }
                    res = child.wait() => Some(res.map_err(|e| e.to_string())?),
                }
            };
            drop(_cancel_guard);
            if cancelled {
                if let Ok(entries) = std::fs::read_dir(&archive_dir) {
                    for entry in entries.flatten() {
                        let name = entry.file_name().to_string_lossy().into_owned();
                        if name.starts_with(&format!("staging-{book_id}.")) {
                            let _ = std::fs::remove_file(entry.path());
                        }
                    }
                }
                let _ = std::fs::remove_file(&log_path);
                Err("视频下载已取消".to_owned())
            } else if let Some(status) = status {
                if !status.success() {
                    let detail = std::fs::read_to_string(&log_path)
                        .ok()
                        .and_then(|log| {
                            let lines: Vec<&str> = log.lines().map(str::trim).collect();
                            lines
                                .iter()
                                .rev()
                                .find(|line| line.starts_with("ERROR"))
                                .or_else(|| lines.iter().rev().find(|line| !line.is_empty()))
                                .map(|line| (*line).to_owned())
                        })
                        .unwrap_or_default();
                    Err(if detail.is_empty() {
                        "下载失败：视频可能受限制、地区锁定或 cookies 已过期。".to_owned()
                    } else {
                        format!("下载失败：{detail}")
                    })
                } else {
                    Ok(())
                }
            } else {
                Err("视频下载已取消".to_owned())
            }
        };

        if let Err(error) = download_result {
            emit("error", 0.0, &error);
            let _ = std::fs::remove_file(&log_path);
            return Err(error);
        }

        // yt-dlp may append its own extension; find the staging media output while
        // explicitly excluding any `.log` files.
        let staging_prefix = format!("staging-{book_id}.");
        let downloaded = std::fs::read_dir(&archive_dir)
            .map_err(|e| e.to_string())?
            .flatten()
            .filter(|entry| {
                let name = entry.file_name().to_string_lossy().into_owned();
                name.starts_with(&staging_prefix)
                    && !name.ends_with(".log")
                    && entry.metadata().is_ok_and(|m| m.is_file() && m.len() > 0)
            })
            .max_by_key(|entry| entry.metadata().and_then(|m| m.modified()).unwrap_or(std::time::SystemTime::UNIX_EPOCH))
            .ok_or_else(|| "下载输出未找到".to_owned())?;

        std::fs::rename(downloaded.path(), &final_path).map_err(|e| e.to_string())?;
        // Clean any sibling leftovers from the staging pattern.
        for entry in std::fs::read_dir(&archive_dir).map_err(|e| e.to_string())?.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.starts_with(&staging_prefix) {
                let _ = std::fs::remove_file(entry.path());
            }
        }

        let size = std::fs::metadata(&final_path).map_err(|e| e.to_string())?.len();
        let _ = std::fs::remove_file(&log_path);
        // Flag the book as downloaded right here: the webview may have gone away
        // (or the event may have been missed), and the player decides between the
        // local copy and the YouTube embed from this flag alone.
        if let Err(error) = crate::db::db_update_book(
            app.clone(),
            book_id.clone(),
            serde_json::json!({ "downloadedVideo": true }).to_string(),
            0,
            None,
        )
        .await
        {
            eprintln!("could not flag {book_id} as downloaded: {error}");
        }
        emit("done", 100.0, "下载完成");
        Ok(YoutubeDownloadResult { file_name: final_name, size_bytes: size })
    }
}
