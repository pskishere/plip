use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use tauri::{command, AppHandle, Emitter, Manager};

use crate::http_client;

/// Last minted caption cues per video id, so the webview can pull them back in
/// small chunks (large single IPC responses have been observed to get dropped
/// on macOS WKWebView).
static CUES_CACHE: OnceLock<Mutex<std::collections::HashMap<String, Vec<YoutubeCue>>>> = OnceLock::new();

fn cues_cache() -> &'static Mutex<std::collections::HashMap<String, Vec<YoutubeCue>>> {
    CUES_CACHE.get_or_init(|| Mutex::new(std::collections::HashMap::new()))
}

const DESKTOP_UA: &str =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36";
const FETCH_TIMEOUT_SECS: u64 = 20;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct YoutubeCaptionTrack {
    pub language_code: String,
    /// "asr" for auto-generated captions; empty for manual tracks.
    pub kind: String,
    pub name: String,
    pub base_url: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct YoutubeVideoInfo {
    pub video_id: String,
    pub title: String,
    pub author: String,
    pub duration_seconds: u64,
    pub thumbnail_url: String,
    /// JPEG bytes of the highest-quality thumbnail (for the shelf cover data URL).
    pub cover_jpeg: Vec<u8>,
    pub caption_tracks: Vec<YoutubeCaptionTrack>,
    /// The owner forbids embedding, or the video is members-only: the embed
    /// will not play it, so a local copy is needed instead.
    pub restricted_playback: bool,
    /// Why the playback is restricted, for the UI to explain.
    pub restriction_reason: Option<String>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct YoutubeCue {
    pub start: f64,
    pub end: f64,
    pub text: String,
}

fn video_id_of(url: &str) -> Option<String> {
    let trimmed = url.trim();
    // Bare 11-char id.
    if trimmed.len() == 11 && !trimmed.contains('/') && !trimmed.contains('.') {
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
        let id = value.split('&').next().unwrap_or(value);
        (id.len() == 11 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_'))
            .then(|| id.to_owned())
    };
    let host = host.to_ascii_lowercase();
    if host == "youtu.be" {
        return id_from(path);
    }
    if host.contains("youtube.com") || host.contains("youtube-nocookie.com") {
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

fn extract_player_response(html: &str) -> Option<serde_json::Value> {
    let marker = "ytInitialPlayerResponse";
    let start = html.find(marker)? + marker.len();
    let rest = &html[start..];
    // Skip to the first '{' then brace-match to avoid the greedy-regex trap.
    let open = rest.find('{')?;
    let bytes = rest.as_bytes();
    let mut depth = 0usize;
    let mut in_string = false;
    let mut escaped = false;
    for index in open..bytes.len() {
        let byte = bytes[index];
        if in_string {
            if escaped {
                escaped = false;
            } else if byte == b'\\' {
                escaped = true;
            } else if byte == b'"' {
                in_string = false;
            }
            continue;
        }
        match byte {
            b'"' => in_string = true,
            b'{' => depth += 1,
            b'}' => {
                depth = depth.saturating_sub(1);
                if depth == 0 {
                    return serde_json::from_slice(&bytes[open..=index]).ok();
                }
            }
            _ => {}
        }
    }
    None
}

/// Build a `Cookie` header from the Netscape jar yt-dlp uses.
///
/// Members-only videos only expose their caption tracks and stream URLs to a
/// signed-in session, so every watch-page request has to carry the jar.
pub(crate) fn cookie_header_from_jar(jar_path: &Path) -> Option<String> {
    let contents = std::fs::read_to_string(jar_path).ok()?;
    let mut pairs: Vec<String> = Vec::new();
    for line in contents.lines() {
        let line = line.trim_end_matches(['\r', '\n']);
        if line.is_empty() {
            continue;
        }
        // Netscape jars mark HttpOnly cookies with a "#HttpOnly_" prefix.
        // The session cookies (SID, SSID, SAPISID) are all HttpOnly, so
        // dropping these lines would drop the whole session.
        let line = line.strip_prefix("#HttpOnly_").unwrap_or(line);
        // Any other "#" line is a comment.
        if line.starts_with('#') {
            continue;
        }
        let mut fields = line.split('\t');
        let domain = fields.next()?;
        let _flag = fields.next()?;
        let path = fields.next()?;
        let _secure = fields.next()?;
        let _expires = fields.next()?;
        let name = fields.next()?;
        let value = fields.next()?;
        if !domain.contains("youtube.com") {
            continue;
        }
        // Only send the cookies the watch page would receive.
        if path != "/" && !path.is_empty() {
            continue;
        }
        if pairs.iter().any(|existing| existing.starts_with(&format!("{name}="))) {
            continue;
        }
        pairs.push(format!("{name}={value}"));
    }
    if pairs.is_empty() {
        None
    } else {
        Some(pairs.join("; "))
    }
}

/// The signed-in session cookie header, when a jar with one exists.
///
/// The header is plain HTTP, so it works the same on every platform: the
/// mobile builds have no cookie jar of their own, they import one.
pub(crate) fn session_cookie_header(app: &AppHandle) -> Option<String> {
    let jar = cookie_file_path(app).ok()?;
    if !jar.exists() {
        return None;
    }
    let header = cookie_header_from_jar(&jar)?;
    // A jar without a session cookie is a signed-out one; sending it would
    // only make YouTube return the "join this channel" paywall page.
    if !header.contains("SID=") && !header.contains("SSID=") && !header.contains("SAPISID=") {
        return None;
    }
    Some(header)
}

/// Fetch a page, optionally with the signed-in YouTube session attached.
async fn get_with_cookies(url: &str, cookie: Option<&str>) -> Result<String, String> {
    let client = http_client::no_redirect(15, FETCH_TIMEOUT_SECS).map_err(|e| e.to_string())?;
    let mut request = client
        .get(url)
        .header("User-Agent", DESKTOP_UA)
        .header("Accept-Language", "en-US,en;q=0.9");
    if let Some(value) = cookie {
        request = request.header("Cookie", value);
    }
    let response = request.send().await.map_err(|e| e.to_string())?;
    response.text().await.map_err(|e| e.to_string())
}

async fn get_bytes(url: &str) -> Result<Vec<u8>, String> {
    let client = http_client::no_redirect(15, FETCH_TIMEOUT_SECS).map_err(|e| e.to_string())?;
    let response = client
        .get(url)
        .header("User-Agent", DESKTOP_UA)
        .send()
        .await
        .map_err(|e| e.to_string())?;
    response.bytes().await.map(|b| b.to_vec()).map_err(|e| e.to_string())
}

/// Whether a video can be played in an embedded player.
///
/// Members-only videos do not raise an error in the embed: the player just
/// shows a paywall. The page knows the reason, so it is checked up front.
#[command]
pub async fn youtube_playback_restricted(app: AppHandle, source: String) -> Result<bool, String> {
    let video_id = video_id_of(&source).ok_or("无法识别的 YouTube 链接")?;
    // The restriction is detected anonymously on purpose: a members-only video
    // shows the paywall to every visitor who is not a member of the channel,
    // even a signed-in one, and the embed never carries the session anyway —
    // so a local copy is the only way to play it.
    let anonymous = get_with_cookies(
        &format!("https://www.youtube.com/watch?v={video_id}&hl=en"),
        None,
    )
    .await?;
    if let Some(player) = extract_player_response(&anonymous) {
        if playability_embed_disabled(&player) || playability_is_members_only(&player) {
            return Ok(true);
        }
    }
    // The owner can also forbid embedding outright, which only shows up once
    // the session is attached.
    let cookie = session_cookie_header(&app);
    let html = get_with_cookies(
        &format!("https://www.youtube.com/watch?v={video_id}&hl=en"),
        cookie.as_deref(),
    )
    .await?;
    let player = extract_player_response(&html).ok_or("无法解析 YouTube 页面")?;
    Ok(playability_embed_disabled(&player))
}

fn playability_blob_lower(player: &serde_json::Value) -> String {
    player
        .get("playabilityStatus")
        .map(|v| v.to_string().to_lowercase())
        .unwrap_or_default()
}

fn playability_embed_disabled(player: &serde_json::Value) -> bool {
    if player
        .pointer("/playabilityStatus/playableInEmbed")
        .and_then(|v| v.as_bool())
        == Some(false)
    {
        return true;
    }
    let blob = playability_blob_lower(player);
    blob.contains("disabled by the video owner")
        || blob.contains("playback on other websites has been disabled")
        || blob.contains("无法在站外播放")
}

/// Whether an anonymous watch-page player response indicates a members-only /
/// channel-paywall video that cannot play inside an unauthenticated embed.
fn playability_is_members_only(anon_player: &serde_json::Value) -> bool {
    let status = anon_player
        .pointer("/playabilityStatus/status")
        .and_then(|v| v.as_str())
        .unwrap_or_default();
    let blob = playability_blob_lower(anon_player);
    if blob.contains("members-only")
        || blob.contains("members only")
        || blob.contains("join this channel")
        || blob.contains("playerlegacydesktopypcofferrenderer")
        || blob.contains("ypcgetoffersendpoint")
        || blob.contains("sponsor")
        || blob.contains("会员专属")
        || blob.contains("加入此频道")
        || blob.contains("加入频道")
    {
        return true;
    }
    // Anonymous paywall/login gate when not OK (e.g. members-only or private).
    matches!(status, "UNPLAYABLE" | "LOGIN_REQUIRED") && blob.contains("member")
}

/// Resolve a pasted YouTube URL into metadata + available caption tracks.
#[command]
pub async fn youtube_video_info(app: AppHandle, source: String) -> Result<YoutubeVideoInfo, String> {
    let video_id = video_id_of(&source).ok_or("无法识别的 YouTube 链接")?;
    crate::local_asr::trace(&app, &format!("youtube_video_info {video_id}"));
    // A members-only video only exposes its caption tracks to the signed-in
    // session, so the cookie jar has to travel with the request.
    let cookie = session_cookie_header(&app);
    let html = get_with_cookies(
        &format!("https://www.youtube.com/watch?v={video_id}&hl=en"),
        cookie.as_deref(),
    )
    .await?;
    let player = extract_player_response(&html).ok_or("无法解析 YouTube 页面")?;
    let status = player
        .pointer("/playabilityStatus/status")
        .and_then(|v| v.as_str())
        .unwrap_or_default();
    if status == "ERROR" {
        return Err("视频不存在或不可用".into());
    }
    // The embed refuses to play some videos: the owner disabled it, or it is
    // members-only. The player shows a paywall instead of an error, so the
    // reason has to come from the page.
    let embed_disabled = playability_embed_disabled(&player);
    // A signed-in session sees "OK" for a members-only video, so the
    // membership check has to be made anonymously: the paywall is what the
    // embed shows anyway, because an embed carries no session.
    let members_only = if embed_disabled {
        false
    } else {
        get_with_cookies(
            &format!("https://www.youtube.com/watch?v={video_id}&hl=en"),
            None,
        )
        .await
        .ok()
        .and_then(|html| extract_player_response(&html))
        .map(|anon| playability_is_members_only(&anon) || playability_embed_disabled(&anon))
        .unwrap_or(false)
    };
    let restricted_playback = embed_disabled || members_only;
    let details = player.get("videoDetails").cloned().unwrap_or_default();
    let title = details
        .get("title")
        .and_then(|v| v.as_str())
        .unwrap_or("YouTube 视频")
        .to_owned();
    let author = details
        .get("author")
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .to_owned();
    let duration = details
        .get("lengthSeconds")
        .and_then(|v| v.as_str())
        .and_then(|v| v.parse::<u64>().ok())
        .unwrap_or(0);
    let thumbnail_url = format!("https://i.ytimg.com/vi/{video_id}/hqdefault.jpg");
    let cover_jpeg = get_bytes(&thumbnail_url).await.unwrap_or_default();

    let mut tracks = Vec::new();
    if let Some(list) = player
        .pointer("/captions/playerCaptionsTracklistRenderer/captionTracks")
        .and_then(|v| v.as_array())
    {
        for track in list {
            let base_url = track.get("baseUrl").and_then(|v| v.as_str()).unwrap_or_default();
            if base_url.is_empty() {
                continue;
            }
            let name = track
                .pointer("/name/simpleText")
                .and_then(|v| v.as_str())
                .or_else(|| {
                    track
                        .pointer("/name/runs")
                        .and_then(|v| v.as_array())
                        .and_then(|runs| runs.first())
                        .and_then(|run| run.get("text"))
                        .and_then(|v| v.as_str())
                })
                .unwrap_or_default()
                .to_owned();
            tracks.push(YoutubeCaptionTrack {
                language_code: track.get("languageCode").and_then(|v| v.as_str()).unwrap_or_default().to_owned(),
                kind: track.get("kind").and_then(|v| v.as_str()).unwrap_or_default().to_owned(),
                name,
                base_url: base_url.to_owned(),
            });
        }
    }
    Ok(YoutubeVideoInfo {
        video_id,
        title,
        author,
        duration_seconds: duration,
        thumbnail_url,
        cover_jpeg,
        caption_tracks: tracks,
        restricted_playback,
        restriction_reason: if restricted_playback {
            Some(if members_only {
                "该视频是频道会员专属内容".to_owned()
            } else {
                "该视频不允许在站外播放".to_owned()
            })
        } else {
            None
        },
    })
}


/// Fallback: fetch captions via the bundled `yt-dlp` binary (handles bot-gated
/// timedtext that the in-app HTTP path cannot reach). Returns json3 cues.
async fn youtube_caption_cues_ytdlp(app: AppHandle, video_id: String) -> Result<Vec<YoutubeCue>, String> {
    let clean_id = video_id_of(&video_id).ok_or_else(|| "无效的 YouTube 视频 ID".to_owned())?;
    tauri::async_runtime::spawn_blocking(move || {
        // Use an isolated per-request temp directory instead of hardcoded `/tmp`
        // so Windows and sandboxed builds work and leftover caption files are always cleaned up.
        let temp_dir = tempfile::Builder::new()
            .prefix("plip-captions-")
            .tempdir()
            .map_err(|e| e.to_string())?;
        let output_template = temp_dir
            .path()
            .join(format!("plip-captions.{clean_id}.%(id)s"))
            .to_string_lossy()
            .into_owned();
        let mut output = None;
        let mut last_error = String::new();
        // Only the binary the app ships with: the machine's own tools are
        // never used, so the behaviour does not depend on what happens to
        // be installed on the host.
        for bin in [ytdlp_binary(&app)?] {
            let mut args: Vec<String> = vec![
                "--skip-download".into(),
                "--write-subs".into(),
                "--write-auto-subs".into(),
                "--sub-langs".into(),
                // Exact language codes only: a glob such as "zh.*" also matches
                // the auto-translated tracks ("en-zh-Hant"), and requesting
                // those at once gets the whole request rate-limited.
                "en,en-orig,zh-Hans,zh-Hant,zh-CN,zh-TW,ja".into(),
                "--sub-format".into(),
                "json3".into(),
                "-o".into(),
                output_template.clone(),
            ];
            // Members-only videos only expose their captions to the signed-in
            // session, so yt-dlp needs the same cookie jar (via a temp copy so
            // yt-dlp's exit rewrite never mutates the master jar).
            let _temp_cookies = stage_cookie_copy(&app);
            if let Some(ref temp_jar) = _temp_cookies {
                args.push("--cookies".into());
                args.push(temp_jar.path().to_string_lossy().into_owned());
            }
            // yt-dlp needs a JavaScript runtime for YouTube's signature
            // challenges; without it the caption request fails too.
            if let Some(qjs) = quickjs_binary(&app) {
                args.push("--js-runtimes".into());
                args.push(format!("quickjs:{qjs}"));
            }
            args.push(format!("https://www.youtube.com/watch?v={clean_id}"));
            let result = std::process::Command::new(&bin)
                .args(&args)
                .stdout(std::process::Stdio::piped())
                .stderr(std::process::Stdio::piped())
                .output();
            match result {
                Ok(out) if out.status.success() => { output = Some(out); break; }
                Ok(out) => { last_error = String::from_utf8_lossy(&out.stderr).to_string(); }
                Err(error) => { last_error = error.to_string(); }
            }
        }
        let _ = output.ok_or_else(|| {
            if last_error.is_empty() {
                "yt-dlp 不可用".to_owned()
            } else {
                format!("yt-dlp 获取字幕失败: {last_error}")
            }
        })?;

        // yt-dlp writes "<name>.<lang>.json3"; pick the newest matching file.
        let mut best: Option<(std::time::SystemTime, PathBuf)> = None;
        let prefix = format!("plip-captions.{clean_id}.");
        let read_dir = std::fs::read_dir(temp_dir.path()).map_err(|e| e.to_string())?;
        for entry in read_dir.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if !name.starts_with(&prefix) || !name.ends_with(".json3") {
                continue;
            }
            if let Ok(meta) = entry.metadata() {
                let modified = meta.modified().unwrap_or(std::time::SystemTime::UNIX_EPOCH);
                if best.as_ref().is_none_or(|(time, _)| modified > *time) {
                    best = Some((modified, entry.path()));
                }
            }
        }
        let (_, path) = best.ok_or_else(|| "yt-dlp 未产出字幕文件".to_owned())?;
        let body = std::fs::read_to_string(&path).map_err(|e| e.to_string())?;
        Ok(parse_timedtext_json3(&body))
    })
    .await
    .map_err(|error| error.to_string())?
}

/// Refresh the stored YouTube session when the browser has rotated it.
///
/// The browser rotates its session cookies every now and then, which
/// leaves the app with a jar that no longer works: every request then comes
/// back as "not a member" / "cookies are no longer valid". The refresh is
/// driven by the failure itself rather than by sniffing the page, because a
/// live session page mentions the sign-in URL too.
///
/// Answers whether the session was actually renewed: a second attempt is
/// only worth its requests when the first failure was a stale session.
async fn refresh_stale_session(app: &AppHandle) -> bool {
    if session_cookie_header(app).is_none() {
        // No session at all: there is nothing to refresh, the user has to
        // sign in first.
        return false;
    }
    match crate::youtube_login::youtube_refresh_session(app.clone()).await {
        Ok(true) => {
            eprintln!("refreshed the stale YouTube session");
            true
        }
        _ => false,
    }
}

/// Fetch a YouTube video transcript end-to-end. Order:
/// 1. direct timedtext baseUrl (works when the session is not gated)
/// 2. InnerTube visionOS mint (native, no external binary)
/// 3. local yt-dlp binary (last resort)
#[command]
pub async fn youtube_transcript_with_fallback(
    app: AppHandle,
    base_url: String,
    video_id: String,
) -> Result<YoutubeCueSummary, String> {
    // The browser rotates its session cookies every now and then, which
    // leaves the app with a jar that no longer works. When that happens the
    // first pass finds nothing, the session is refreshed from the browser
    // and the second pass finds the captions again — all without the user
    // having to sign in by hand.
    match fetch_transcript(&app, &base_url, &video_id).await {
        Some(cues) => {
            cues_cache().lock().map_err(|e| e.to_string())?.insert(video_id.clone(), cues.clone());
            Ok(YoutubeCueSummary { count: cues.len(), chunked: true })
        }
        None => {
            // The second pass only helps when the session was renewed in
            // between. The mobile build has no browser to renew it from, so
            // there it would only repeat the very same two requests.
            if !refresh_stale_session(&app).await {
                return Ok(YoutubeCueSummary { count: 0, chunked: false });
            }
            match fetch_transcript(&app, &base_url, &video_id).await {
                Some(cues) => {
                    cues_cache().lock().map_err(|e| e.to_string())?.insert(video_id.clone(), cues.clone());
                    Ok(YoutubeCueSummary { count: cues.len(), chunked: true })
                }
                None => Ok(YoutubeCueSummary { count: 0, chunked: false }),
            }
        }
    }
}

/// One attempt at reading the transcript: the timedtext URL, the InnerTube
/// mint and finally the bundled yt-dlp.
async fn fetch_transcript(
    app: &AppHandle,
    base_url: &str,
    video_id: &str,
) -> Option<Vec<YoutubeCue>> {
    if let Ok(cues) = youtube_caption_cues(app.clone(), base_url.to_owned()).await {
        if !cues.is_empty() {
            return Some(cues);
        }
    }
    match innertube_flow(app, video_id).await {
        Ok(cues) if !cues.is_empty() => return Some(cues),
        Err(error) => eprintln!("innertube caption flow failed: {error}"),
        _ => {}
    }
    match youtube_caption_cues_ytdlp(app.clone(), video_id.to_owned()).await {
        Ok(cues) if !cues.is_empty() => Some(cues),
        _ => None,
    }
}

/// Small summary returned by youtube_transcript_with_fallback: the full cue list
/// is fetched chunk-by-chunk via youtube_transcript_chunk (large single IPC
/// responses have been observed to never reach the webview on macOS WKWebView).
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct YoutubeCueSummary {
    pub count: usize,
    pub chunked: bool,
}

/// Fetch the cached transcript for a video in small chunks (large IPC payloads
/// can be dropped on macOS WKWebView). `offset` indexes into the cached cue list.
#[command]
pub async fn youtube_transcript_chunk(video_id: String, offset: u32) -> Result<Vec<YoutubeCue>, String> {
    let cache = cues_cache().lock().map_err(|e| e.to_string())?;
    let cues = cache.get(&video_id).ok_or_else(|| "no cached transcript".to_owned())?;
    let start = (offset as usize).min(cues.len());
    let end = (start + 40).min(cues.len());
    Ok(cues[start..end].to_vec())
}

async fn innertube_flow(app: &AppHandle, video_id: &str) -> Result<Vec<YoutubeCue>, String> {
    let cookie = session_cookie_header(app);
    let html = get_with_cookies(
        &format!("https://www.youtube.com/watch?v={video_id}&hl=en"),
        cookie.as_deref(),
    )
    .await?;
    innertube_caption_cues(app, &html, video_id).await
}


// ==================== InnerTube device-client caption minting ====================
// The watch-page caption URLs are minted for browser sessions (PO-Token gated at
// the CDN: valid signature, but 200-with-empty-body for non-browser fetchers).
// URLs minted from a device InnerTube client (visionOS) carry no such gate.
// Flow: watch page -> extract ytcfg VISITOR_DATA -> VISIONOS player API ->
// caption baseUrl -> json3 fetch. Verified against 3b1b (286 cues).

const VISIONOS_UA: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15";

fn extract_visitor_data(html: &str) -> Option<String> {
    // ytcfg embeds VISITOR_DATA as a JSON string with =/& escapes.
    let marker = "\"visitorData\":\"";
    let start = html.find(marker)? + marker.len();
    let rest = &html[start..];
    let end = rest.find('"')?;
    let raw = &rest[..end];
    Some(raw.replace("\\u003d", "=").replace("\\u0026", "&"))
}

#[derive(serde::Deserialize)]
struct InnertubePlayer {
    #[serde(default)]
    captions: Option<InnertubeCaptions>,
}

#[derive(serde::Deserialize)]
struct InnertubeCaptions {
    #[serde(rename = "playerCaptionsTracklistRenderer", default)]
    tracklist: Option<InnertubeTracklist>,
}

#[derive(serde::Deserialize)]
struct InnertubeTracklist {
    #[serde(rename = "captionTracks", default)]
    tracks: Vec<InnertubeTrack>,
}

#[derive(serde::Deserialize, Clone)]
struct InnertubeTrack {
    #[serde(rename = "languageCode", default)]
    language_code: String,
    #[serde(rename = "baseUrl", default)]
    base_url: String,
}

/// Mint caption URLs through the visionOS InnerTube player and fetch the first
/// matching track as cues. `html` is the watch page (for visitorData extraction).
async fn innertube_caption_cues(app: &AppHandle, html: &str, video_id: &str) -> Result<Vec<YoutubeCue>, String> {
    let visitor = extract_visitor_data(html).ok_or("watch 页缺少 visitorData")?;
    let cookie = session_cookie_header(app);
    let payload = serde_json::json!({
        "context": { "client": {
            "clientName": "VISIONOS",
            "clientVersion": "1.02",
            "deviceMake": "Apple",
            "deviceModel": "RealityDevice17,1",
            "osName": "visionOS",
            "osVersion": "26.5.23O471",
            "hl": "en",
            "visitorData": visitor,
        }},
        "videoId": video_id,
        "contentCheckOk": true,
        "racyCheckOk": true,
    });
    let client = http_client::no_redirect(15, FETCH_TIMEOUT_SECS).map_err(|e| e.to_string())?;
    let mut request = client
        .post("https://www.youtube.com/youtubei/v1/player?prettyPrint=false")
        .header("Content-Type", "application/json")
        .header("User-Agent", VISIONOS_UA)
        .header("X-YouTube-Client-Name", "101")
        .header("X-YouTube-Client-Version", "1.02")
        .header("X-Goog-Visitor-Id", &visitor);
    if let Some(value) = cookie.as_deref() {
        request = request
            .header("Cookie", value)
            .header("Origin", "https://www.youtube.com");
    }
    let response = request
        .json(&payload)
        .send()
        .await
        .map_err(|e| e.to_string())?;
    let player: InnertubePlayer = response.json().await.map_err(|e| e.to_string())?;
    let tracks = player
        .captions
        .and_then(|c| c.tracklist)
        .map(|t| t.tracks)
        .unwrap_or_default();
    let english = tracks.iter().position(|track| track.language_code.starts_with("en"));
    let track = tracks
        .into_iter()
        .nth(english.unwrap_or(0))
        .ok_or("InnerTube 未返回字幕轨")?;
    let separator = if track.base_url.contains('?') { "&" } else { "?" };
    let body = get_with_cookies(
        &format!("{}{separator}fmt=json3", track.base_url),
        cookie.as_deref(),
    )
    .await?;
    if body.trim().is_empty() {
        return Err("InnerTube 字幕为空".into());
    }
    Ok(parse_timedtext_json3(&body))
}

fn xml_unescape(text: &str) -> String {
    text.replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&apos;", "'")
}

fn parse_timedtext_xml(body: &str) -> Vec<YoutubeCue> {
    let mut cues = Vec::new();
    for entry in body.split("<text ") {
        let Some(rest) = entry.split_once('>') else { continue };
        let (attrs, text) = rest;
        let Some(end) = text.find("</text>") else { continue };
        let raw = &text[..end];
        if raw.trim().is_empty() {
            continue;
        }
        let start = attrs
            .split("start=\"")
            .nth(1)
            .and_then(|value| value.split('"').next())
            .and_then(|value| value.parse::<f64>().ok());
        let duration = attrs
            .split("dur=\"")
            .nth(1)
            .and_then(|value| value.split('"').next())
            .and_then(|value| value.parse::<f64>().ok());
        let (Some(start), Some(duration)) = (start, duration) else { continue };
        // Strip inline tags like <c>, <c.color...>.
        let clean = xml_unescape(raw)
            .split(['\n'])
            .map(|line| {
                let mut plain = String::new();
                let mut depth = 0usize;
                for ch in line.chars() {
                    match ch {
                        '<' => depth += 1,
                        '>' => depth = depth.saturating_sub(1),
                        _ if depth == 0 => plain.push(ch),
                        _ => {}
                    }
                }
                plain.trim().to_owned()
            })
            .map(|line| line.trim_start_matches(">>").trim().to_owned())
            .filter(|line| !line.is_empty())
            .collect::<Vec<_>>()
            .join("\n");
        if !clean.is_empty() {
            cues.push(YoutubeCue { start, end: start + duration, text: clean });
        }
    }
    cues
}

fn parse_timedtext_json3(body: &str) -> Vec<YoutubeCue> {
    let Ok(value) = serde_json::from_str::<serde_json::Value>(body) else { return Vec::new() };
    let mut cues = Vec::new();
    let Some(events) = value.get("events").and_then(|v| v.as_array()) else { return cues };
    for event in events {
        let Some(segments) = event.get("segs").and_then(|v| v.as_array()) else { continue };
        let text: String = segments
            .iter()
            .filter_map(|seg| seg.get("utf8").and_then(|v| v.as_str()))
            .collect::<String>()
            .lines()
            .map(str::trim)
            .filter(|line| !line.is_empty())
            .collect::<Vec<_>>()
            .join("\n");
        if text.is_empty() {
            continue;
        }
        let start = event.get("tStartMs").and_then(|v| v.as_f64()).unwrap_or(0.0) / 1000.0;
        let duration = event.get("dDurationMs").and_then(|v| v.as_f64()).unwrap_or(0.0) / 1000.0;
        // YouTube marks a new speaker with ">>" at the start of a line; it
        // carries no meaning for the reader and confuses the translation.
        let text = text
            .lines()
            .map(|line| line.trim_start_matches(">>").trim())
            .filter(|line| !line.is_empty())
            .collect::<Vec<_>>()
            .join("\n");
        if text.is_empty() {
            continue;
        }
        cues.push(YoutubeCue { start, end: start + duration.max(0.5), text });
    }
    cues
}

/// Fetch one caption track. YouTube may serve xml (default) or json3 (?fmt=json3).
/// Datacenter IPs and bot-gated sessions can receive an EMPTY body — callers must
/// treat that as "no subtitles" and fall back to the paste-subtitle flow.
#[command]
pub async fn youtube_caption_cues(app: AppHandle, base_url: String) -> Result<Vec<YoutubeCue>, String> {
    // The caption URL is minted for the session that fetched the watch page,
    // so the same cookie has to travel with it.
    let cookie = session_cookie_header(&app);
    let separator = if base_url.contains('?') { "&" } else { "?" };
    let body = get_with_cookies(
        &format!("{base_url}{separator}fmt=json3"),
        cookie.as_deref(),
    )
    .await?;
    if !body.trim().is_empty() {
        let cues = parse_timedtext_json3(&body);
        if !cues.is_empty() {
            return Ok(cues);
        }
    }
    let xml = get_with_cookies(&base_url, cookie.as_deref()).await?;
    let cues = parse_timedtext_xml(&xml);
    if cues.is_empty() {
        return Err("未能获取字幕内容（YouTube 可能暂时限制了访问），可导入后手动粘贴字幕文件。".into());
    }
    Ok(cues)
}

// ---------------------------------------------------------------------------
// Video download for embed-restricted videos (v2: in-app cookie login)
// ---------------------------------------------------------------------------

use serde::Deserialize;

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
pub(crate) fn sidecar_path(app: &AppHandle, names: &[&str]) -> Option<String> {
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
                        let _ = std::fs::set_permissions(&candidate, std::fs::Permissions::from_mode(0o755));
                    }
                    return Some(candidate.to_string_lossy().into_owned());
                }
            }
        }
    }
    None
}

/// Resolve the yt-dlp binary.
pub(crate) fn ytdlp_binary(app: &AppHandle) -> Result<String, String> {
    sidecar_path(app, &["yt-dlp", "yt-dlp-macos", "yt-dlp.exe"])
        .ok_or_else(|| {
            // The mobile build ships no binary and never will grow one: the
            // import there runs over plain HTTP. Telling the reader that a
            // component is "not ready yet" would send them looking for a
            // reinstall that cannot help.
            if cfg!(any(target_os = "android", target_os = "ios")) {
                "当前平台没有 YouTube 下载组件，请改用应用内的导入方式。".to_owned()
            } else {
                "视频下载组件未就绪，请重新安装应用或稍后再试。".to_owned()
            }
        })
}

/// The JavaScript engine yt-dlp needs to solve YouTube's signature
/// challenges. Without one it cannot even select a progressive MP4.
pub(crate) fn quickjs_binary(app: &AppHandle) -> Option<String> {
    sidecar_path(app, &["qjs", "qjs.exe", "quickjs"])
}

/// The static ffmpeg build yt-dlp uses to merge separate streams.
fn ffmpeg_binary(app: &AppHandle) -> Option<String> {
    sidecar_path(app, &["ffmpeg", "ffmpeg.exe"])
}

/// Extract the Netscape cookie jar stored by the in-app login window.
pub(crate) fn cookie_file_path(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|path| path.join("youtube-cookies.txt"))
        .map_err(|e| e.to_string())
}

/// Copy the master Netscape cookie jar into a temporary file so `yt-dlp`
/// (which rewrites its `--cookies` file on exit) never mutates, strips
/// `# browser:` metadata from, or races on `youtube-cookies.txt`.
pub(crate) fn stage_cookie_copy(app: &AppHandle) -> Option<tempfile::NamedTempFile> {
    let master = cookie_file_path(app).ok()?;
    if !master.exists() {
        return None;
    }
    let temp = tempfile::Builder::new()
        .prefix("plip-yt-cookies-")
        .suffix(".txt")
        .tempfile()
        .ok()?;
    std::fs::copy(&master, temp.path()).ok()?;
    Some(temp)
}

fn download_cancels() -> &'static std::sync::Mutex<std::collections::HashMap<String, tokio::sync::watch::Sender<bool>>> {
    static CANCELS: std::sync::OnceLock<std::sync::Mutex<std::collections::HashMap<String, tokio::sync::watch::Sender<bool>>>> =
        std::sync::OnceLock::new();
    CANCELS.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()))
}

/// Immediately terminate any in-flight `yt-dlp` download for `book_id`.
#[command]
pub fn youtube_cancel_download(book_id: String) {
    if let Ok(mut map) = download_cancels().lock() {
        if let Some(tx) = map.remove(&book_id) {
            let _ = tx.send(true);
        }
    }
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
    // The mobile build ships no downloader at all: the video is played
    // through the embed, and a local copy is not an option there.
    if cfg!(any(target_os = "android", target_os = "ios")) {
        return Err("当前平台不支持下载 YouTube 视频，请改用字幕导入。".into());
    }
    if !crate::book_id::valid_book_id(&book_id) {
        return Err("invalid_book_id".into());
    }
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
    args.push(format!("https://www.youtube.com/watch?v={video_id}"));

    let log_path = archive_dir.join(format!("staging-{book_id}.log"));

    #[cfg(any(target_os = "android", target_os = "ios"))]
    let download_result: Result<(), String> =
        Err("当前平台不支持下载 YouTube 视频，请改用字幕导入。".into());

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    let download_result: Result<(), String> = {
        use tokio::io::{AsyncBufReadExt, BufReader};
        let (cancel_tx, mut cancel_rx) = tokio::sync::watch::channel(false);
        if let Ok(mut map) = download_cancels().lock() {
            if let Some(prev) = map.insert(book_id.clone(), cancel_tx) {
                let _ = prev.send(true);
            }
        }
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
        if let Ok(mut map) = download_cancels().lock() {
            map.remove(&book_id);
        }
        if cancelled {
            if let Ok(entries) = std::fs::read_dir(&archive_dir) {
                for entry in entries.flatten() {
                    let name = entry.file_name().to_string_lossy().into_owned();
                    if name.starts_with(&format!("staging-{book_id}.")) {
                        let _ = std::fs::remove_file(entry.path());
                    }
                }
            }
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

    // yt-dlp may append its own extension; find the staging output.
    let downloaded = std::fs::read_dir(&archive_dir)
        .map_err(|e| e.to_string())?
        .flatten()
        .filter(|entry| {
            let name = entry.file_name().to_string_lossy().into_owned();
            name.starts_with(&format!("staging-{book_id}."))
        })
        .max_by_key(|entry| entry.metadata().and_then(|m| m.modified()).unwrap_or(std::time::SystemTime::UNIX_EPOCH))
        .ok_or_else(|| "下载输出未找到".to_owned())?;

    std::fs::rename(downloaded.path(), &final_path).map_err(|e| e.to_string())?;
    // Clean any sibling leftovers from the staging pattern.
    for entry in std::fs::read_dir(&archive_dir).map_err(|e| e.to_string())?.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with(&format!("staging-{book_id}.")) {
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

/// Check whether a usable cookie jar exists.
#[command]
pub fn youtube_has_cookies(app: AppHandle) -> bool {
    cookie_file_path(&app)
        .map(|p| crate::youtube_login::jar_is_signed_in(&p))
        .unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write_jar(contents: &str) -> PathBuf {
        let path = std::env::temp_dir().join(format!(
            "plip-jar-test-{}-{}.txt",
            std::process::id(),
            contents.len()
        ));
        std::fs::write(&path, contents).expect("write jar");
        path
    }

    #[test]
    fn http_only_session_cookies_are_kept() {
        // The session cookies are HttpOnly, so a jar parser that skips every
        // "#" line would silently drop the whole session.
        let path = write_jar(
            "# Netscape HTTP Cookie File\n\
             .youtube.com\tTRUE\t/\tFALSE\t0\tSID\tsecret\n\
             #HttpOnly_.youtube.com\tTRUE\t/\tFALSE\t0\tSSID\tsecret2\n\
             .youtube.com\tTRUE\t/\tFALSE\t0\tPREF\tpublic\n",
        );
        let header = cookie_header_from_jar(&path).expect("header");
        let _ = std::fs::remove_file(&path);
        assert!(header.contains("SID=secret"), "header: {header}");
        assert!(header.contains("SSID=secret2"), "header: {header}");
        assert!(header.contains("PREF=public"), "header: {header}");
    }

    #[test]
    fn cookies_of_other_domains_are_left_out() {
        let path = write_jar(
            ".youtube.com\tTRUE\t/\tFALSE\t0\tSID\tsecret\n\
             .reddit.com\tTRUE\t/\tFALSE\t0\ttoken\tother\n",
        );
        let header = cookie_header_from_jar(&path).expect("header");
        let _ = std::fs::remove_file(&path);
        assert!(header.contains("SID=secret"), "header: {header}");
        assert!(!header.contains("token"), "header: {header}");
    }

    #[test]
    fn the_session_of_the_mobile_window_reaches_the_request() {
        // The mobile sign-in window hands back a cookie header; the app
        // stores it as a jar, and every request has to carry the session.
        let lines = crate::youtube_login::session_cookie_lines("SID=secret; SSID=secret2; PREF=public");
        let path = write_jar(&format!(
            "# Netscape HTTP Cookie File\n{}\n",
            lines.join("\n")
        ));
        let header = cookie_header_from_jar(&path).expect("header");
        let _ = std::fs::remove_file(&path);
        assert!(header.contains("SID=secret"), "header: {header}");
        assert!(header.contains("SSID=secret2"), "header: {header}");
    }

    #[test]
    fn extracts_video_ids_from_common_url_shapes() {
        for url in [
            "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
            "https://youtu.be/dQw4w9WgXcQ",
            "https://www.youtube.com/shorts/dQw4w9WgXcQ",
            "https://www.youtube.com/embed/dQw4w9WgXcQ",
            "https://music.youtube.com/watch?v=dQw4w9WgXcQ&list=x",
            "dQw4w9WgXcQ",
        ] {
            assert_eq!(video_id_of(url).as_deref(), Some("dQw4w9WgXcQ"), "url: {url}");
        }
        for bad in ["https://example.com/watch?v=x", "not a url", "https://youtu.be/short-id"] {
            assert_eq!(video_id_of(bad), None, "url: {bad}");
        }
    }

    #[test]
    fn parses_timedtext_xml_entries() {
        let xml = r#"<transcript>
            <text start="1.5" dur="2.25">Hello &amp; <c>world</c></text>
            <text start="4" dur="1">&gt;&gt; Second</text>
        </transcript>"#;
        let cues = parse_timedtext_xml(xml);
        assert_eq!(cues.len(), 2);
        assert_eq!(cues[0].text, "Hello & world");
        assert!((cues[0].end - 3.75).abs() < 1e-9);
        assert_eq!(cues[1].text, "Second");
    }

    #[test]
    fn parses_timedtext_json3_events() {
        let body = r#"{"events":[
            {"tStartMs":1000,"dDurationMs":2500,"segs":[{"utf8":">> Hi "},{"utf8":"there"}]},
            {"tStartMs":5000,"dDurationMs":1200,"segs":[{"utf8":"Next\nline"}]}
        ]}"#;
        let cues = parse_timedtext_json3(body);
        assert_eq!(cues.len(), 2);
        assert_eq!(cues[0].text, "Hi there");
        assert!((cues[0].start - 1.0).abs() < 1e-9);
        assert_eq!(cues[1].text, "Next\nline");
    }

    #[test]
    fn brace_matching_survives_strings_with_braces() {
        let html = r#"<script>var ytInitialPlayerResponse = {"a":"}{ silly ","playabilityStatus":{"status":"OK"}};var meta = {"x":1};</script>"#;
        let value = extract_player_response(html).expect("parse");
        assert_eq!(value.pointer("/playabilityStatus/status").and_then(|v| v.as_str()), Some("OK"));
    }

    #[test]
    fn detects_members_only_and_embed_disabled_case_insensitively() {
        let cap_members = serde_json::json!({
            "playabilityStatus": {
                "status": "UNPLAYABLE",
                "reason": "Members-only content"
            }
        });
        assert!(playability_is_members_only(&cap_members));

        let ypc_paywall = serde_json::json!({
            "playabilityStatus": {
                "status": "UNPLAYABLE",
                "errorScreen": {
                    "playerLegacyDesktopYpcOfferRenderer": {
                        "itemTitle": "Join this channel to get access to members-only content"
                    }
                }
            }
        });
        assert!(playability_is_members_only(&ypc_paywall));

        let no_embed = serde_json::json!({
            "playabilityStatus": {
                "status": "OK",
                "playableInEmbed": false
            }
        });
        assert!(playability_embed_disabled(&no_embed));

        let public_ok = serde_json::json!({
            "playabilityStatus": {
                "status": "OK",
                "playableInEmbed": true
            }
        });
        assert!(!playability_is_members_only(&public_ok));
        assert!(!playability_embed_disabled(&public_ok));
    }
}
