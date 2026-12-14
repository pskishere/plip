use serde::Serialize;
use std::process::Stdio;
use tauri::{command, AppHandle};

use crate::youtube::{cookie_file_path, quickjs_binary, ytdlp_binary};

/// A single entry inside a playlist / channel listing.
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct YoutubePlaylistItem {
    pub video_id: String,
    pub title: String,
    pub duration_seconds: u64,
    pub thumbnail: String,
}

/// Metadata plus the full entry list of a playlist or channel.
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct YoutubePlaylistInfo {
    pub title: String,
    pub author: String,
    pub playlist_id: String,
    pub thumbnail: String,
    pub item_count: usize,
    pub items: Vec<YoutubePlaylistItem>,
}

/// A channel the account subscribes to.
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct YoutubeSubscribedChannel {
    pub channel_id: String,
    pub title: String,
    pub handle: String,
    pub thumbnail: String,
}

/// What kind of YouTube source a pasted URL points at.
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct YoutubeSourceKind {
    /// "video" | "playlist" | "channel"
    pub kind: String,
    /// The video id, playlist id (PL…) or channel id, depending on `kind`.
    pub id: String,
    /// A canonical URL that can be handed back to yt-dlp.
    pub url: String,
}

/// Classify a pasted YouTube URL. Playlists and channels are separate
/// collections, not videos, so the importer needs to know which it got.
pub fn classify_source(source: &str) -> Option<YoutubeSourceKind> {
    let trimmed = source.trim();
    if trimmed.is_empty() {
        return None;
    }
    // Bare 11-char id: a video.
    if trimmed.len() == 11 && !trimmed.contains('/') && !trimmed.contains('.') {
        return Some(YoutubeSourceKind {
            kind: "video".into(),
            id: trimmed.to_owned(),
            url: format!("https://www.youtube.com/watch?v={trimmed}"),
        });
    }
    let without_scheme = trimmed
        .split_once("://")
        .map(|(_, rest)| rest)
        .unwrap_or(trimmed);
    let (host, rest) = without_scheme
        .split_once('/')
        .map(|(host, rest)| (host.to_ascii_lowercase(), rest))
        .unwrap_or((without_scheme.to_ascii_lowercase(), ""));
    if !host.contains("youtube.com") && !host.contains("youtu.be") {
        return None;
    }
    let mut query = "";
    let mut path = if let Some((path, query_part)) = rest.split_once('?') {
        query = query_part;
        path
    } else {
        rest
    };
    // Strip a trailing slash so "/playlist/" and "/playlist" behave the same.
    path = path.trim_end_matches('/');

    let param = |name: &str| -> Option<String> {
        query.split('&').find_map(|pair| {
            let (key, value) = pair.split_once('=')?;
            if key == name {
                Some(value.to_owned())
            } else {
                None
            }
        })
    };

    // A watch URL points at a video even when it carries a playlist id:
    // the playlist is just context around the video.
    if let Some(video_id) = param("v") {
        if video_id.len() == 11 {
            return Some(YoutubeSourceKind {
                kind: "video".into(),
                id: video_id.clone(),
                url: format!("https://www.youtube.com/watch?v={video_id}"),
            });
        }
    }
    // /playlist?list=PL…
    if let Some(list) = param("list") {
        if !list.is_empty() && list != "RD" {
            return Some(YoutubeSourceKind {
                kind: "playlist".into(),
                id: list.clone(),
                url: format!("https://www.youtube.com/playlist?list={list}"),
            });
        }
    }
    // /channel/UC… and /@handle
    if let Some(channel_id) = path.strip_prefix("channel/") {
        if !channel_id.is_empty() {
            return Some(YoutubeSourceKind {
                kind: "channel".into(),
                id: channel_id.to_owned(),
                url: format!("https://www.youtube.com/channel/{channel_id}"),
            });
        }
    }
    if let Some(handle) = path.strip_prefix('@') {
        if !handle.is_empty() {
            return Some(YoutubeSourceKind {
                kind: "channel".into(),
                id: handle.to_owned(),
                url: format!("https://www.youtube.com/@{handle}"),
            });
        }
    }
    None
}

/// Run yt-dlp in flat-playlist mode and parse the JSON it prints.
async fn run_ytdlp_flat(app: &AppHandle, url: &str) -> Result<serde_json::Value, String> {
    let bin = ytdlp_binary(app)?;
    let mut args: Vec<String> = vec![
        "--flat-playlist".into(),
        "--dump-single-json".into(),
        "--no-warnings".into(),
    ];
    // yt-dlp needs a JavaScript runtime to solve YouTube's signature
    // challenges, even when only listing entries.
    if let Some(qjs) = quickjs_binary(app) {
        args.push("--js-runtimes".into());
        args.push(format!("quickjs:{qjs}"));
    }
    // Member-only playlists are only visible with the account cookies.
    if let Ok(cookie_file) = cookie_file_path(app) {
        if cookie_file.exists() {
            args.push("--cookies".into());
            args.push(cookie_file.to_string_lossy().into_owned());
        }
    }
    args.push(url.to_owned());

    tauri::async_runtime::spawn_blocking(move || {
        let output = std::process::Command::new(&bin)
            .args(&args)
            .stdin(Stdio::null())
            .output()
            .map_err(|e| format!("无法运行视频解析组件：{e}"))?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            let message = stderr
                .lines()
                .rfind(|line| !line.trim().is_empty())
                .unwrap_or("yt-dlp 未能解析该来源")
                .to_owned();
            return Err(message);
        }
        serde_json::from_slice::<serde_json::Value>(&output.stdout)
            .map_err(|e| format!("yt-dlp 输出无法解析：{e}"))
    })
    .await
    .map_err(|e| e.to_string())?
}

fn entry_id(entry: &serde_json::Value) -> String {
    entry
        .get("id")
        .and_then(|value| value.as_str())
        .map(|value| value.to_owned())
        .or_else(|| {
            entry
                .get("url")
                .and_then(|value| value.as_str())
                .and_then(|url| {
                    url.split('?')
                        .next()
                        .and_then(|path| path.rsplit('/').next())
                        .map(|id| id.to_owned())
                })
        })
        .unwrap_or_default()
}

fn entry_title(entry: &serde_json::Value) -> String {
    entry
        .get("title")
        .and_then(|value| value.as_str())
        .unwrap_or("")
        .to_owned()
}

fn entry_duration(entry: &serde_json::Value) -> u64 {
    entry
        .get("duration")
        .and_then(|value| value.as_f64())
        .filter(|value| value.is_finite() && *value > 0.0)
        .map(|value| value as u64)
        .unwrap_or(0)
}

/// The thumbnail URL of an entry.
///
/// YouTube hands out protocol-relative URLs ("//host/path") for channel
/// avatars, which a webview cannot load, so they get an https prefix.
fn entry_thumbnail(entry: &serde_json::Value) -> String {
    let raw = entry
        .get("thumbnails")
        .and_then(|value| value.as_array())
        .and_then(|list| list.last())
        .and_then(|item| item.get("url"))
        .and_then(|value| value.as_str())
        .unwrap_or("")
        .to_owned();
    if raw.starts_with("//") {
        return format!("https:{raw}");
    }
    raw
}

/// List the entries of a playlist or of a channel's uploads.
#[command]
pub async fn youtube_playlist_info(
    app: AppHandle,
    source: String,
) -> Result<YoutubePlaylistInfo, String> {
    let kind = classify_source(&source).ok_or("无法识别的 YouTube 合集链接")?;
    if kind.kind == "video" {
        return Err("该链接是单个视频，不是合集".into());
    }
    // For a channel we want the uploads tab, not the featured playlist.
    let url = if kind.kind == "channel" {
        format!("{}/videos", kind.url.trim_end_matches('/'))
    } else {
        kind.url.clone()
    };
    let payload = run_ytdlp_flat(&app, &url).await?;
    let entries = payload
        .get("entries")
        .and_then(|value| value.as_array())
        .cloned()
        .unwrap_or_default();
    let items: Vec<YoutubePlaylistItem> = entries
        .iter()
        .filter_map(|entry| {
            let video_id = entry_id(entry);
            if video_id.is_empty() {
                return None;
            }
            Some(YoutubePlaylistItem {
                thumbnail: entry_thumbnail(entry),
                video_id,
                title: entry_title(entry),
                duration_seconds: entry_duration(entry),
            })
        })
        .collect();
    let title = payload
        .get("title")
        .and_then(|value| value.as_str())
        .filter(|value| !value.is_empty())
        .map(|value| value.to_owned())
        .unwrap_or_else(|| kind.id.clone());
    let author = payload
        .get("channel")
        .or_else(|| payload.get("uploader"))
        .and_then(|value| value.as_str())
        .unwrap_or("")
        .to_owned();
    let thumbnail = payload
        .get("thumbnails")
        .and_then(|value| value.as_array())
        .and_then(|list| list.last())
        .and_then(|item| item.get("url"))
        .and_then(|value| value.as_str())
        .map(|url| {
            if url.starts_with("//") {
                format!("https:{url}")
            } else {
                url.to_owned()
            }
        })
        .unwrap_or_default();
    let item_count = items.len();
    Ok(YoutubePlaylistInfo {
        title,
        author,
        playlist_id: kind.id,
        thumbnail,
        item_count,
        items,
    })
}

/// List the channels the signed-in account subscribes to.
///
/// Drop the repeated channels of the subscription feed.
///
/// The feed lists a channel once per subscription, so the same channel can
/// show up several times.
pub(crate) fn dedupe_channels(
    channels: Vec<YoutubeSubscribedChannel>,
) -> Vec<YoutubeSubscribedChannel> {
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    channels
        .into_iter()
        .filter(|channel| seen.insert(channel.channel_id.clone()))
        .collect()
}

/// The subscription feed is a normal page that only renders for a signed-in
/// account, so the login cookies are mandatory here.
#[command]
pub async fn youtube_subscriptions(app: AppHandle) -> Result<Vec<YoutubeSubscribedChannel>, String> {
    let cookie_file = cookie_file_path(&app).map_err(|e| e.to_string())?;
    if !cookie_file.exists() {
        return Err("请先登录 YouTube 账号后再获取订阅频道。".into());
    }
    let bin = ytdlp_binary(&app)?;
    let url = "https://www.youtube.com/feed/channels";
    tauri::async_runtime::spawn_blocking(move || {
        // yt-dlp rewrites the `--cookies` file on exit; pass a temporary copy
        // so concurrent runs or transient Set-Cookie headers never corrupt the
        // master jar or strip its `# browser:` metadata.
        let temp_jar = tempfile::Builder::new()
            .prefix("plip-yt-subs-")
            .suffix(".txt")
            .tempfile()
            .map_err(|e| format!("无法准备登录信息临时文件：{e}"))?;
        std::fs::copy(&cookie_file, temp_jar.path())
            .map_err(|e| format!("无法读取登录信息：{e}"))?;
        let cookie_path = temp_jar.path().to_string_lossy().into_owned();
        let output = std::process::Command::new(&bin)
            .args([
                "--flat-playlist",
                "--dump-single-json",
                "--no-warnings",
                "--extractor-retries",
                "1",
                "--cookies",
                &cookie_path,
                url,
            ])
            .stdin(Stdio::null())
            .output()
            .map_err(|e| format!("无法运行视频解析组件：{e}"))?;
        if !output.status.success() {
            return Err("获取订阅频道失败，请重新登录 YouTube 账号。".to_owned());
        }
        let payload: serde_json::Value = serde_json::from_slice(&output.stdout)
            .map_err(|e| format!("yt-dlp 输出无法解析：{e}"))?;
        let entries = payload
            .get("entries")
            .and_then(|value| value.as_array())
            .cloned()
            .unwrap_or_default();
        let channels: Vec<YoutubeSubscribedChannel> = entries
            .iter()
            .filter_map(|entry| {
                let channel_id = entry
                    .get("channel_id")
                    .or_else(|| entry.get("uploader_id"))
                    .and_then(|value| value.as_str())
                    .map(|value| value.to_owned())
                    .or_else(|| {
                        entry
                            .get("url")
                            .and_then(|value| value.as_str())
                            .and_then(|url| {
                                url.split('/')
                                    .find(|part| part.starts_with("UC"))
                                    .map(|part| part.to_owned())
                            })
                    })?;
                let title = entry
                    .get("channel")
                    .or_else(|| entry.get("uploader"))
                    .or_else(|| entry.get("title"))
                    .and_then(|value| value.as_str())
                    .unwrap_or("")
                    .to_owned();
                // uploader_url is a full channel URL; only the @handle part
                // is useful for display.
                let handle = entry
                    .get("uploader_url")
                    .and_then(|value| value.as_str())
                    .and_then(|url| url.rsplit('/').next())
                    .filter(|part| part.starts_with('@'))
                    .map(|part| part.to_owned())
                    .unwrap_or_default();
                Some(YoutubeSubscribedChannel {
                    channel_id,
                    title,
                    handle,
                    thumbnail: entry_thumbnail(entry),
                })
            })
            .collect();
        // The feed lists a channel once per subscription, so the same
        // channel can show up several times.
        Ok(dedupe_channels(channels))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::classify_source;

    #[test]
    fn drops_a_repeated_channel() {
        use super::{dedupe_channels, YoutubeSubscribedChannel};
        let channel = |id: &str| YoutubeSubscribedChannel {
            channel_id: id.to_owned(),
            title: "X".to_owned(),
            handle: "@x".to_owned(),
            thumbnail: String::new(),
        };
        let channels = dedupe_channels(vec![channel("UC1"), channel("UC2"), channel("UC1")]);
        assert_eq!(channels.len(), 2);
        assert_eq!(channels[0].channel_id, "UC1");
        assert_eq!(channels[1].channel_id, "UC2");
    }
    #[test]
    fn classifies_a_playlist_url() {
        let kind = classify_source("https://www.youtube.com/playlist?list=PLabcdef123").unwrap();
        assert_eq!(kind.kind, "playlist");
        assert_eq!(kind.id, "PLabcdef123");
    }

    #[test]
    fn classifies_a_channel_handle() {
        let kind = classify_source("https://www.youtube.com/@OpenAI").unwrap();
        assert_eq!(kind.kind, "channel");
        assert_eq!(kind.id, "OpenAI");
    }

    #[test]
    fn classifies_a_channel_id() {
        let kind = classify_source("https://www.youtube.com/channel/UCabcdefgh").unwrap();
        assert_eq!(kind.kind, "channel");
        assert_eq!(kind.id, "UCabcdefgh");
    }

    #[test]
    fn a_watch_url_stays_a_video_even_with_a_playlist() {
        let kind = classify_source("https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PLxyz").unwrap();
        assert_eq!(kind.kind, "video");
        assert_eq!(kind.id, "dQw4w9WgXcQ");
    }

    #[test]
    fn classifies_a_bare_video_id() {
        let kind = classify_source("dQw4w9WgXcQ").unwrap();
        assert_eq!(kind.kind, "video");
    }

    #[test]
    fn rejects_non_youtube_links() {
        assert!(classify_source("https://example.com/playlist?list=PL1").is_none());
    }
}
