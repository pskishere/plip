//! Pure-HTTP YouTube collectors.
//!
//! The desktop build ships yt-dlp to list channels and playlists, but the
//! Android build ships no external binary at all. Everything the importer
//! needs is read straight from YouTube's InnerTube browse API instead, so the
//! same listings work on every platform.
//!
//! The web client is used on purpose: it is the only InnerTube client that
//! lists channels and playlists without a PO token, and it is not the player
//! client the caption code mints its URLs with.

use serde::Serialize;
use serde_json::{json, Value};
use tauri::{command, AppHandle};

use crate::http_client;
use crate::youtube::session_cookie_header;
use crate::youtube_collections::{
    classify_source, YoutubePlaylistInfo, YoutubePlaylistItem, YoutubeSubscribedChannel,
};

const CLIENT_VERSION: &str = "2.20240726.00.00";
const CLIENT_NAME_ID: &str = "1";
const USER_AGENT: &str =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
const CONNECT_TIMEOUT_SECS: u64 = 15;
const TIMEOUT_SECS: u64 = 20;
/// How many entries a listing collects before it stops paging.
const MAX_ITEMS: usize = 300;
/// The search filter that restricts the results to channels.
const CHANNEL_SEARCH_PARAMS: &str = "EgIQAg%3D%3D";

/// A playlist a channel publishes.
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct YoutubeChannelPlaylist {
    pub playlist_id: String,
    pub title: String,
    pub item_count: usize,
    pub thumbnail: String,
}

/// An error the interface can put into the reader's own language.
///
/// The message is the sentence that goes into the log and the fallback; the
/// code is what the interface looks up in its translation table. A command
/// that could only fail in Chinese would leave a reader of another language
/// with a sentence they cannot read.
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct YoutubeError {
    pub code: String,
    pub message: String,
}

impl YoutubeError {
    fn new(code: &str, message: impl Into<String>) -> Self {
        Self {
            code: code.to_owned(),
            message: message.into(),
        }
    }
}

/// Any other failure is one the interface has no special sentence for.
impl From<String> for YoutubeError {
    fn from(message: String) -> Self {
        Self::new("unknown", message)
    }
}

fn client_context() -> Value {
    json!({
        "client": {
            "clientName": "WEB",
            "clientVersion": CLIENT_VERSION,
            "hl": "en",
            "gl": "US",
        }
    })
}

/// Call an InnerTube endpoint.
///
/// The session cookie rides along when there is one: it is the only way the
/// subscription feed and member-only playlists become visible.
async fn post(endpoint: &str, body: &Value, cookie: Option<&str>) -> Result<Value, YoutubeError> {
    let client = http_client::no_redirect(CONNECT_TIMEOUT_SECS, TIMEOUT_SECS)
        .map_err(|e| YoutubeError::new("network", e.to_string()))?;
    let url = format!("https://www.youtube.com/youtubei/v1/{endpoint}?prettyPrint=false");
    let mut request = client
        .post(url)
        .header("Content-Type", "application/json")
        .header("User-Agent", USER_AGENT)
        .header("Accept-Language", "en-US,en;q=0.9")
        .header("X-YouTube-Client-Name", CLIENT_NAME_ID)
        .header("X-YouTube-Client-Version", CLIENT_VERSION)
        .json(body);
    if let Some(value) = cookie {
        request = request.header("Cookie", value);
    }
    let response = request
        .send()
        .await
        .map_err(|e| YoutubeError::new("network", format!("YouTube 请求失败：{e}")))?;
    let status = response.status();
    if !status.is_success() {
        return Err(YoutubeError::new(
            "http_status",
            format!("YouTube 返回 {status}"),
        ));
    }
    let text = response
        .text()
        .await
        .map_err(|e| YoutubeError::new("bad_payload", format!("YouTube 返回的数据无法解析：{e}")))?;
    serde_json::from_str(&text)
        .map_err(|e| YoutubeError::new("bad_payload", format!("YouTube 返回的数据无法解析：{e}")))
}

/// Fetch a page of YouTube that needs a signed-in account.
///
/// A request without a valid session is answered with a redirect to the
/// Google sign-in page, and a session that has run out looks exactly the
/// same. Both are reported as a session that has to be renewed, because
/// that is what the reader has to do about it.
async fn get_signed_in_page(url: &str, cookie: &str) -> Result<String, YoutubeError> {
    let client = http_client::no_redirect(CONNECT_TIMEOUT_SECS, TIMEOUT_SECS)
        .map_err(|e| YoutubeError::new("network", e.to_string()))?;
    let response = client
        .get(url)
        .header("User-Agent", USER_AGENT)
        .header("Accept-Language", "en-US,en;q=0.9")
        .header("Cookie", cookie)
        .send()
        .await
        .map_err(|e| YoutubeError::new("network", format!("YouTube 请求失败：{e}")))?;
    let status = response.status();
    if status.is_redirection() {
        return Err(YoutubeError::new(
            "session_expired",
            "YouTube 登录状态已失效，请重新登录后再获取订阅频道。",
        ));
    }
    if !status.is_success() {
        return Err(YoutubeError::new(
            "http_status",
            format!("YouTube 返回 {status}"),
        ));
    }
    response
        .text()
        .await
        .map_err(|e| YoutubeError::new("bad_payload", format!("YouTube 返回的数据无法解析：{e}")))
}

/// The text of a node, whatever shape YouTube used for it.
fn text_of(value: Option<&Value>) -> String {
    let Some(value) = value else { return String::new() };
    match value {
        Value::String(text) => text.clone(),
        Value::Object(map) => {
            if let Some(text) = map.get("content").and_then(|value| value.as_str()) {
                return text.to_owned();
            }
            if let Some(text) = map.get("simpleText").and_then(|value| value.as_str()) {
                return text.to_owned();
            }
            if let Some(runs) = map.get("runs").and_then(|value| value.as_array()) {
                let joined: String = runs
                    .iter()
                    .filter_map(|run| run.get("text").and_then(|text| text.as_str()))
                    .collect::<Vec<_>>()
                    .join("");
                if !joined.is_empty() {
                    return joined;
                }
            }
            String::new()
        }
        _ => String::new(),
    }
}

/// The URLs of an image node, largest last.
///
/// Two shapes are in use: `thumbnails[]` on the older renderers and
/// `sources[]` on the lockup view models.
fn image_urls(value: Option<&Value>) -> Vec<String> {
    let Some(value) = value else {
        return Vec::new();
    };
    for key in ["sources", "thumbnails"] {
        let Some(list) = value.get(key).and_then(|list| list.as_array()) else {
            continue;
        };
        let urls: Vec<String> = list
            .iter()
            .filter_map(|item| item.get("url").and_then(|url| url.as_str()))
            .map(|url| {
                // Channel avatars come back protocol-relative, which a webview
                // cannot load.
                if url.starts_with("//") {
                    format!("https:{url}")
                } else {
                    url.to_owned()
                }
            })
            .collect();
        if !urls.is_empty() {
            return urls;
        }
    }
    Vec::new()
}

/// The thumbnails of a node, largest last.
fn thumbnail_urls(value: Option<&Value>) -> Vec<String> {
    image_urls(value)
}

/// The thumbnail of a node.
fn thumbnail_of(value: Option<&Value>) -> String {
    thumbnail_urls(value).pop().unwrap_or_default()
}

/// A "1:02:03" or "19:57" badge turned into seconds.
fn duration_seconds(text: &str) -> u64 {
    let text = text.trim();
    if text.is_empty() || !text.chars().all(|ch| ch.is_ascii_digit() || ch == ':') {
        return 0;
    }
    let mut total = 0u64;
    for part in text.split(':') {
        let Ok(value) = part.parse::<u64>() else { return 0 };
        total = total.saturating_mul(60).saturating_add(value);
    }
    total
}

/// The leading number of a badge text like "5 videos".
fn count_of(text: &str) -> usize {
    text.split_whitespace()
        .next()
        .and_then(|value| value.parse::<usize>().ok())
        .unwrap_or(0)
}

/// Every badge text under a node, wherever YouTube put it.
fn badge_texts(value: &Value, out: &mut Vec<String>) {
    match value {
        Value::Object(map) => {
            if let Some(badge) = map.get("thumbnailBadgeViewModel") {
                let text = text_of(badge.get("text"));
                if !text.is_empty() {
                    out.push(text);
                }
            }
            for child in map.values() {
                badge_texts(child, out);
            }
        }
        Value::Array(list) => {
            for child in list {
                badge_texts(child, out);
            }
        }
        _ => {}
    }
}

/// The `lockupViewModel` of a list entry, in either of the two shapes
/// YouTube uses (bare, or wrapped in a rich item).
fn lockup_of(item: &Value) -> Option<&Value> {
    if let Some(lockup) = item.get("lockupViewModel") {
        return Some(lockup);
    }
    item.get("richItemRenderer")
        .and_then(|rich| rich.get("content"))
        .and_then(|content| content.get("lockupViewModel"))
}

/// The id and the kind of a lockup ("video" or "playlist").
fn lockup_identity(lockup: &Value) -> (String, String) {
    let content_id = lockup
        .get("contentId")
        .and_then(|value| value.as_str())
        .unwrap_or_default()
        .to_owned();
    let content_type = lockup
        .get("contentType")
        .and_then(|value| value.as_str())
        .unwrap_or_default()
        .to_owned();
    (content_id, content_type)
}

/// The title of a lockup.
fn lockup_title(lockup: &Value) -> String {
    text_of(
        lockup
            .get("metadata")
            .and_then(|meta| meta.get("lockupMetadataViewModel"))
            .and_then(|meta| meta.get("title")),
    )
}

/// The cover of a lockup: a video thumbnail, or the cover of a collection.
fn lockup_thumbnail(lockup: &Value) -> String {
    let image = lockup.get("contentImage");
    if let Some(thumbnail) = image
        .and_then(|image| image.get("thumbnailViewModel"))
        .and_then(|thumb| thumb.get("image"))
    {
        if let Some(url) = thumbnail_urls(Some(thumbnail)).into_iter().last() {
            return url;
        }
    }
    if let Some(thumbnail) = image
        .and_then(|image| image.get("collectionThumbnailViewModel"))
        .and_then(|collection| collection.get("primaryThumbnail"))
        .and_then(|primary| primary.get("thumbnailViewModel"))
        .and_then(|thumb| thumb.get("image"))
    {
        if let Some(url) = thumbnail_urls(Some(thumbnail)).into_iter().last() {
            return url;
        }
    }
    String::new()
}

/// The duration badge of a video lockup, in seconds.
fn lockup_duration(lockup: &Value) -> u64 {
    let mut badges = Vec::new();
    if let Some(image) = lockup.get("contentImage") {
        badge_texts(image, &mut badges);
    }
    badges
        .iter()
        .find_map(|badge| {
            let seconds = duration_seconds(badge);
            if seconds > 0 {
                Some(seconds)
            } else {
                None
            }
        })
        .unwrap_or(0)
}

/// The entry count badge of a collection lockup.
fn lockup_count(lockup: &Value) -> usize {
    let mut badges = Vec::new();
    if let Some(image) = lockup.get("contentImage") {
        badge_texts(image, &mut badges);
    }
    badges
        .iter()
        .find_map(|badge| {
            let count = count_of(badge);
            if count > 0 {
                Some(count)
            } else {
                None
            }
        })
        .unwrap_or(0)
}

/// A video entry of a lockup grid.
fn video_item(lockup: &Value) -> Option<YoutubePlaylistItem> {
    let (content_id, content_type) = lockup_identity(lockup);
    if content_id.is_empty() {
        return None;
    }
    if !content_type.is_empty() && !content_type.contains("VIDEO") {
        return None;
    }
    let title = lockup_title(lockup);
    if title.is_empty() {
        return None;
    }
    Some(YoutubePlaylistItem {
        video_id: content_id,
        title,
        duration_seconds: lockup_duration(lockup),
        thumbnail: lockup_thumbnail(lockup),
    })
}

/// A video entry in the older shapes YouTube still serves.
///
/// The web client answers with `lockupViewModel`, but the same listing
/// arrives as a plain `videoRenderer` in a grid for other clients and for
/// older replies, and a listing that comes back empty is worse than one
/// that is read the other way.
fn classic_video_item(entry: &Value) -> Option<YoutubePlaylistItem> {
    let nested = entry
        .get("richItemRenderer")
        .and_then(|rich| rich.get("content"));
    for name in [
        "videoRenderer",
        "gridVideoRenderer",
        "playlistVideoRenderer",
        "playlistPanelVideoRenderer",
    ] {
        let renderer = entry
            .get(name)
            .or_else(|| nested.and_then(|content| content.get(name)));
        let Some(renderer) = renderer else { continue };
        let video_id = renderer
            .get("videoId")
            .and_then(|value| value.as_str())
            .unwrap_or_default()
            .to_owned();
        if video_id.is_empty() {
            continue;
        }
        let title = text_of(renderer.get("title"));
        if title.is_empty() {
            continue;
        }
        return Some(YoutubePlaylistItem {
            video_id,
            title,
            duration_seconds: duration_seconds(&text_of(renderer.get("lengthText"))),
            thumbnail: thumbnail_of(renderer.get("thumbnail")),
        });
    }
    None
}

/// The token that continues a listing.
fn continuation_token(items: &[Value]) -> Option<String> {
    for item in items {
        if let Some(token) = item
            .get("continuationItemRenderer")
            .and_then(|item| item.get("continuationEndpoint"))
            .and_then(|endpoint| endpoint.get("continuationCommand"))
            .and_then(|command| command.get("token"))
            .and_then(|token| token.as_str())
        {
            return Some(token.to_owned());
        }
        if let Some(token) = item
            .get("continuationItemViewModel")
            .and_then(|item| item.get("continuationEndpoint"))
            .and_then(|endpoint| endpoint.get("continuationCommand"))
            .and_then(|command| command.get("token"))
            .and_then(|token| token.as_str())
        {
            return Some(token.to_owned());
        }
    }
    None
}

/// The items a continuation response adds.
fn continuation_items(response: &Value) -> Vec<Value> {
    let mut items = Vec::new();
    for key in ["onResponseReceivedActions", "onResponseReceivedEndpoints"] {
        let Some(actions) = response.get(key).and_then(|value| value.as_array()) else {
            continue;
        };
        for action in actions {
            if let Some(list) = action
                .get("appendContinuationItemsAction")
                .and_then(|action| action.get("continuationItems"))
                .and_then(|list| list.as_array())
            {
                items.extend(list.iter().cloned());
            }
        }
    }
    if items.is_empty() {
        if let Some(list) = response
            .get("continuationContents")
            .and_then(|contents| contents.get("playlistPanelContinuation"))
            .and_then(|contents| contents.get("continuationItems"))
            .and_then(|list| list.as_array())
        {
            items.extend(list.iter().cloned());
        }
    }
    items
}

/// The tab of a browse response that carries the requested content.
fn selected_tab(response: &Value) -> Option<&Value> {
    let tabs = response
        .get("contents")
        .and_then(|contents| contents.get("twoColumnBrowseResultsRenderer"))
        .and_then(|browse| browse.get("tabs"))
        .and_then(|tabs| tabs.as_array())?;
    tabs.iter()
        .find_map(|tab| {
            let renderer = tab.get("tabRenderer")?;
            if renderer.get("selected").and_then(|value| value.as_bool()) == Some(true) {
                Some(renderer)
            } else {
                None
            }
        })
        .or_else(|| {
            tabs.iter().find_map(|tab| {
                let renderer = tab.get("tabRenderer")?;
                renderer.get("content").map(|_| renderer)
            })
        })
}

/// The entries of a response, whatever shape it arrives in.
///
/// The first page of a listing arrives as a tab with a grid; the pages that
/// follow arrive as continuation items.
fn entries_of(response: &Value) -> Vec<Value> {
    if let Some(tab) = selected_tab(response) {
        let items = grid_items(tab);
        if !items.is_empty() {
            return items;
        }
    }
    continuation_items(response)
}

/// The entries of a grid, wherever the tab keeps them.
fn grid_items(tab: &Value) -> Vec<Value> {
    let Some(content) = tab.get("content") else {
        return Vec::new();
    };
    if let Some(contents) = content
        .get("richGridRenderer")
        .and_then(|grid| grid.get("contents"))
        .and_then(|contents| contents.as_array())
    {
        return contents.clone();
    }
    let Some(sections) = content
        .get("sectionListRenderer")
        .and_then(|list| list.get("contents"))
        .and_then(|contents| contents.as_array())
    else {
        return Vec::new();
    };
    let mut items = Vec::new();
    for section in sections {
        let Some(section_items) = section
            .get("itemSectionRenderer")
            .and_then(|section| section.get("contents"))
            .and_then(|contents| contents.as_array())
        else {
            continue;
        };
        for entry in section_items {
            if let Some(grid) = entry.get("gridRenderer") {
                if let Some(list) = grid.get("items").and_then(|items| items.as_array()) {
                    items.extend(list.iter().cloned());
                }
            }
            if let Some(lockup) = entry.get("lockupViewModel") {
                items.push(json!({ "lockupViewModel": lockup }));
            }
        }
    }
    items
}

/// Decode the base64 blob a tab parameter carries.
///
/// The blob names the tab ("videos", "playlists", ...), which is a steadier
/// signal than the tab title: the titles follow the interface language.
fn decode_tab_name(params: &str) -> Option<String> {
    let decoded = percent_decode(params);
    let bytes = base64_decode(&decoded)?;
    Some(String::from_utf8_lossy(&bytes).into_owned())
}

fn percent_decode(value: &str) -> String {
    let bytes = value.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' && index + 2 < bytes.len() {
            let hex = std::str::from_utf8(&bytes[index + 1..index + 3]).ok();
            if let Some(byte) = hex.and_then(|hex| u8::from_str_radix(hex, 16).ok()) {
                out.push(byte);
                index += 3;
                continue;
            }
        }
        out.push(bytes[index]);
        index += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn base64_decode(value: &str) -> Option<Vec<u8>> {
    const ALPHABET: &[u8; 64] =
        b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = Vec::new();
    let mut buffer = 0u32;
    let mut bits = 0u32;
    for byte in value.bytes() {
        if byte == b'=' || byte == b'\n' || byte == b'\r' {
            continue;
        }
        let Some(index) = ALPHABET.iter().position(|candidate| *candidate == byte) else {
            continue;
        };
        buffer = (buffer << 6) | index as u32;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((buffer >> bits) as u8);
        }
    }
    if out.is_empty() {
        None
    } else {
        Some(out)
    }
}

/// The browse parameters of the tab the listing needs.
///
/// The parameters name the tab, so the videos and the playlists of a channel
/// are both reachable without guessing an index.
fn tab_params(root: &Value, wanted: &str) -> Option<String> {
    let tabs = root
        .get("contents")
        .and_then(|contents| contents.get("twoColumnBrowseResultsRenderer"))
        .and_then(|browse| browse.get("tabs"))
        .and_then(|tabs| tabs.as_array())?;
    let mut by_title = None;
    for tab in tabs {
        let Some(renderer) = tab.get("tabRenderer") else {
            continue;
        };
        let Some(params) = renderer
            .get("endpoint")
            .and_then(|endpoint| endpoint.get("browseEndpoint"))
            .and_then(|endpoint| endpoint.get("params"))
            .and_then(|params| params.as_str())
        else {
            continue;
        };
        if let Some(name) = decode_tab_name(params) {
            if name.contains(wanted) {
                return Some(params.to_owned());
            }
        }
        let title = text_of(renderer.get("title")).to_lowercase();
        if title == wanted {
            by_title = Some(params.to_owned());
        }
    }
    by_title
}

/// The channel a source points at, as YouTube sees it.
struct ChannelRef {
    id: String,
    title: String,
    thumbnail: String,
}

/// Resolve a channel id or handle into the channel YouTube knows.
async fn resolve_channel(source: &str, cookie: Option<&str>) -> Result<ChannelRef, YoutubeError> {
    let mut id = source.to_owned();
    if !id.starts_with("UC") {
        let url = format!("https://www.youtube.com/@{}", source.trim_start_matches('@'));
        let resolved = post(
            "navigation/resolve_url",
            &json!({ "context": client_context(), "url": url }),
            cookie,
        )
        .await?;
        id = resolved
            .get("endpoint")
            .and_then(|endpoint| endpoint.get("browseEndpoint"))
            .and_then(|endpoint| endpoint.get("browseId"))
            .and_then(|id| id.as_str())
            .unwrap_or_default()
            .to_owned();
        if id.is_empty() {
            return Err(YoutubeError::new("unknown_channel", "无法识别该 YouTube 频道"));
        }
    }
    let root = post(
        "browse",
        &json!({ "context": client_context(), "browseId": id }),
        cookie,
    )
    .await?;
    let metadata = root.get("metadata").and_then(|meta| meta.get("channelMetadataRenderer"));
    let title = text_of(metadata.and_then(|meta| meta.get("title")));
    let thumbnail = thumbnail_of(metadata.and_then(|meta| meta.get("avatar")));
    let external = metadata
        .and_then(|meta| meta.get("externalId"))
        .and_then(|id| id.as_str())
        .unwrap_or(&id)
        .to_owned();
    Ok(ChannelRef {
        id: external,
        title,
        thumbnail,
    })
}

/// The uploads of a channel, newest first.
async fn channel_uploads(
    channel: &ChannelRef,
    cookie: Option<&str>,
    limit: usize,
) -> Result<Vec<YoutubePlaylistItem>, YoutubeError> {
    let root = post(
        "browse",
        &json!({ "context": client_context(), "browseId": channel.id }),
        cookie,
    )
    .await?;
    let Some(params) = tab_params(&root, "videos") else {
        // The channel has no grid for its videos, but its own feed still
        // knows what was published.
        let items = feed_uploads(&channel.id).await?;
        if items.is_empty() {
            return Err(YoutubeError::new("no_uploads", "该频道没有可列出的投稿"));
        }
        return Ok(items);
    };
    let mut items: Vec<YoutubePlaylistItem> = Vec::new();
    let mut token: Option<String> = None;
    let mut request = json!({
        "context": client_context(),
        "browseId": channel.id,
        "params": params,
    });
    loop {
        let response = post("browse", &request, cookie).await?;
        let entries = entries_of(&response);
        for entry in &entries {
            let item = lockup_of(entry)
                .and_then(video_item)
                .or_else(|| classic_video_item(entry));
            if let Some(item) = item {
                items.push(item);
            }
        }
        if items.len() >= limit {
            break;
        }
        let Some(next) = continuation_token(&entries) else {
            break;
        };
        if token.as_deref() == Some(next.as_str()) {
            break;
        }
        token = Some(next.clone());
        request = json!({
            "context": client_context(),
            "browseId": channel.id,
            "params": params,
            "continuation": next,
        });
    }
    if items.is_empty() {
        // The grid answered, but it carried nothing; the channel's own feed
        // still knows what was published.
        items = feed_uploads(&channel.id).await?;
    }
    items.truncate(limit);
    Ok(items)
}

/// The newest uploads of a channel, from the channel's own feed.
///
/// The feed is a plain page that every client can read, so it is the way
/// out when the browse grid answers in a shape nobody knows.
async fn feed_uploads(channel_id: &str) -> Result<Vec<YoutubePlaylistItem>, YoutubeError> {
    let client = http_client::no_redirect(CONNECT_TIMEOUT_SECS, TIMEOUT_SECS)
        .map_err(|e| YoutubeError::new("network", e.to_string()))?;
    let url = format!("https://www.youtube.com/feeds/videos.xml?channel_id={channel_id}");
    let response = client
        .get(url)
        .header("User-Agent", USER_AGENT)
        .header("Accept-Language", "en-US,en;q=0.9")
        .send()
        .await
        .map_err(|e| YoutubeError::new("network", format!("YouTube 请求失败：{e}")))?;
    let status = response.status();
    if !status.is_success() {
        return Err(YoutubeError::new(
            "http_status",
            format!("YouTube 返回 {status}"),
        ));
    }
    let text = response
        .text()
        .await
        .map_err(|e| YoutubeError::new("bad_payload", format!("YouTube 返回的数据无法解析：{e}")))?;
    Ok(parse_feed(&text))
}

/// The entries of a channel feed.
fn parse_feed(xml: &str) -> Vec<YoutubePlaylistItem> {
    let mut items = Vec::new();
    for chunk in xml.split("<entry>").skip(1) {
        let Some(end) = chunk.find("</entry>") else {
            continue;
        };
        let entry = &chunk[..end];
        let video_id = tag_text(entry, "yt:videoId").unwrap_or_default();
        if video_id.is_empty() {
            continue;
        }
        let title = tag_text(entry, "title").unwrap_or_default();
        let thumbnail = tag_attribute(entry, "media:thumbnail", "url").unwrap_or_default();
        items.push(YoutubePlaylistItem {
            video_id,
            title,
            duration_seconds: 0,
            thumbnail,
        });
    }
    items
}

/// The text of a tag, with the entities of the feed undone.
fn tag_text(xml: &str, tag: &str) -> Option<String> {
    let open = format!("<{tag}>");
    let close = format!("</{tag}>");
    let start = xml.find(&open)? + open.len();
    let end = xml[start..].find(&close)? + start;
    Some(unescape_xml(&xml[start..end]))
}

/// The value of an attribute of a tag.
fn tag_attribute(xml: &str, tag: &str, attribute: &str) -> Option<String> {
    let open = format!("<{tag}");
    let start = xml.find(&open)?;
    let rest = &xml[start..];
    let end = rest.find('>')?;
    let tag_text = &rest[..end];
    let key = format!("{attribute}=\"");
    let value_start = tag_text.find(&key)? + key.len();
    let value_end = tag_text[value_start..].find('"')? + value_start;
    Some(unescape_xml(&tag_text[value_start..value_end]))
}

/// The few entities a feed uses.
fn unescape_xml(text: &str) -> String {
    text.replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&apos;", "'")
        .replace("&amp;", "&")
}

/// The playlists a channel publishes.
async fn channel_playlists(
    channel: &ChannelRef,
    cookie: Option<&str>,
    limit: usize,
) -> Result<Vec<YoutubeChannelPlaylist>, YoutubeError> {
    let root = post(
        "browse",
        &json!({ "context": client_context(), "browseId": channel.id }),
        cookie,
    )
    .await?;
    let Some(params) = tab_params(&root, "playlists") else {
        return Ok(Vec::new());
    };
    let mut playlists: Vec<YoutubeChannelPlaylist> = Vec::new();
    let mut token: Option<String> = None;
    let mut request = json!({
        "context": client_context(),
        "browseId": channel.id,
        "params": params,
    });
    loop {
        let response = post("browse", &request, cookie).await?;
        let entries = entries_of(&response);
        for entry in &entries {
            let Some(lockup) = lockup_of(entry) else {
                continue;
            };
            let (content_id, content_type) = lockup_identity(lockup);
            if content_id.is_empty() || !content_type.contains("PLAYLIST") {
                continue;
            }
            let title = lockup_title(lockup);
            if title.is_empty() {
                continue;
            }
            playlists.push(YoutubeChannelPlaylist {
                playlist_id: content_id,
                title,
                item_count: lockup_count(lockup),
                thumbnail: lockup_thumbnail(lockup),
            });
        }
        if playlists.len() >= limit {
            break;
        }
        let Some(next) = continuation_token(&entries) else {
            break;
        };
        if token.as_deref() == Some(next.as_str()) {
            break;
        }
        token = Some(next.clone());
        request = json!({
            "context": client_context(),
            "browseId": channel.id,
            "params": params,
            "continuation": next,
        });
    }
    playlists.truncate(limit);
    Ok(playlists)
}

/// The videos of a playlist.
async fn playlist_items(
    playlist_id: &str,
    cookie: Option<&str>,
) -> Result<YoutubePlaylistInfo, YoutubeError> {
    let response = post(
        "next",
        &json!({
            "context": client_context(),
            "videoId": "",
            "playlistId": playlist_id,
        }),
        cookie,
    )
    .await?;
    let playlist = response
        .get("contents")
        .and_then(|contents| contents.get("twoColumnWatchNextResults"))
        .and_then(|results| results.get("playlist"))
        .and_then(|playlist| playlist.get("playlist"));
    let Some(playlist) = playlist else {
        return Err(YoutubeError::new("unreadable_playlist", "无法读取该播放列表"));
    };
    let title = text_of(playlist.get("title"));
    let author = text_of(playlist.get("ownerName"));
    let total = playlist
        .get("totalVideos")
        .and_then(|value| value.as_u64())
        .unwrap_or(0);
    let mut items: Vec<YoutubePlaylistItem> = Vec::new();
    if let Some(contents) = playlist.get("contents").and_then(|value| value.as_array()) {
        for entry in contents {
            let Some(renderer) = entry.get("playlistPanelVideoRenderer") else {
                continue;
            };
            let video_id = renderer
                .get("videoId")
                .and_then(|value| value.as_str())
                .unwrap_or_default()
                .to_owned();
            if video_id.is_empty() {
                continue;
            }
            let item_title = text_of(renderer.get("title"));
            items.push(YoutubePlaylistItem {
                video_id,
                title: item_title,
                duration_seconds: duration_seconds(&text_of(renderer.get("lengthText"))),
                thumbnail: thumbnail_of(renderer.get("thumbnail")),
            });
        }
    }
    let thumbnail = items
        .first()
        .map(|item| item.thumbnail.clone())
        .unwrap_or_default();
    Ok(YoutubePlaylistInfo {
        title,
        author,
        playlist_id: playlist_id.to_owned(),
        thumbnail,
        item_count: if total > 0 {
            total as usize
        } else {
            items.len()
        },
        items,
    })
}

/// The channels the signed-in account subscribes to.
///
/// The subscription feed is a plain page that only renders for a signed-in
/// account, so the session cookie is mandatory here.
async fn subscribed_channels(cookie: &str) -> Result<Vec<YoutubeSubscribedChannel>, YoutubeError> {
    let html = get_signed_in_page("https://www.youtube.com/feed/channels", cookie).await?;
    let Some(initial) = extract_initial_data(&html) else {
        return Err(YoutubeError::new("unreadable_subscriptions", "无法读取订阅频道列表"));
    };
    let mut renderers = Vec::new();
    find_channel_renderers(&initial, &mut renderers);
    let channels: Vec<YoutubeSubscribedChannel> = renderers
        .iter()
        .filter_map(channel_from_renderer)
        .collect();
    Ok(crate::youtube_collections::dedupe_channels(channels))
}

/// The `ytInitialData` blob a YouTube page carries.
fn extract_initial_data(html: &str) -> Option<Value> {
    let mut offset = 0;
    while let Some(position) = html[offset..].find("ytInitialData") {
        let start = offset + position + "ytInitialData".len();
        let brace = html[start..].find('{')?;
        let begin = start + brace;
        if let Some(value) = parse_balanced(&html[begin..]) {
            return Some(value);
        }
        offset = start;
    }
    None
}

/// Read the JSON object that starts at the beginning of a text.
fn parse_balanced(text: &str) -> Option<Value> {
    let mut depth = 0usize;
    let mut in_string = false;
    let mut escaped = false;
    let mut end = None;
    for (index, byte) in text.bytes().enumerate() {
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
                depth = depth.checked_sub(1)?;
                if depth == 0 {
                    end = Some(index + 1);
                    break;
                }
            }
            _ => {}
        }
    }
    let end = end?;
    serde_json::from_str(&text[..end]).ok()
}

/// Every channel renderer of a page, wherever it sits.
fn find_channel_renderers(value: &Value, out: &mut Vec<Value>) {
    match value {
        Value::Object(map) => {
            for (key, child) in map {
                if key == "channelRenderer" || key == "gridChannelRenderer" {
                    if let Some(renderer) = child.as_object() {
                        if renderer.get("channelId").is_some() {
                            out.push(child.clone());
                        }
                    }
                }
                find_channel_renderers(child, out);
            }
        }
        Value::Array(list) => {
            for child in list {
                find_channel_renderers(child, out);
            }
        }
        _ => {}
    }
}

/// The channel a renderer points at.
fn channel_from_renderer(renderer: &Value) -> Option<YoutubeSubscribedChannel> {
    let channel_id = renderer
        .get("channelId")
        .and_then(|value| value.as_str())
        .filter(|id| id.starts_with("UC"))
        .unwrap_or_default()
        .to_owned();
    if channel_id.is_empty() {
        return None;
    }
    let title = text_of(renderer.get("title"));
    if title.is_empty() {
        return None;
    }
    let handle = renderer
        .get("navigationEndpoint")
        .and_then(|endpoint| endpoint.get("commandMetadata"))
        .and_then(|command| command.get("webCommandMetadata"))
        .and_then(|metadata| metadata.get("url"))
        .and_then(|url| url.as_str())
        .map(|url| url.trim_start_matches('/').to_owned())
        .filter(|part| part.starts_with('@'))
        // In the search results the handle sits in the subscriber count.
        .or_else(|| {
            text_of(renderer.get("subscriberCountText"))
                .trim()
                .to_owned()
                .strip_prefix('@')
                .map(|handle| format!("@{handle}"))
        })
        .unwrap_or_default();
    Some(YoutubeSubscribedChannel {
        channel_id,
        title,
        handle,
        thumbnail: thumbnail_of(renderer.get("thumbnail")),
    })
}

/// List the entries of a playlist or of a channel's uploads, without yt-dlp.
///
/// This is the Android counterpart of `youtube_playlist_info`: the mobile
/// build ships no external binary, so the listing is read from InnerTube.
#[command]
pub async fn youtube_playlist_info_http(
    app: AppHandle,
    source: String,
) -> Result<YoutubePlaylistInfo, YoutubeError> {
    let kind = classify_source(&source)
        .ok_or_else(|| YoutubeError::new("unknown_source", "无法识别的 YouTube 合集链接"))?;
    if kind.kind == "video" {
        return Err(YoutubeError::new("not_a_collection", "该链接是单个视频，不是合集"));
    }
    let cookie = session_cookie_header(&app);
    if kind.kind == "playlist" {
        return playlist_items(&kind.id, cookie.as_deref()).await;
    }
    let channel = resolve_channel(&kind.id, cookie.as_deref()).await?;
    let items = channel_uploads(&channel, cookie.as_deref(), MAX_ITEMS).await?;
    Ok(YoutubePlaylistInfo {
        title: channel.title.clone(),
        author: channel.title.clone(),
        playlist_id: channel.id.clone(),
        thumbnail: channel.thumbnail.clone(),
        item_count: items.len(),
        items,
    })
}

/// List the playlists a channel publishes, without yt-dlp.
#[command]
pub async fn youtube_channel_playlists_http(
    app: AppHandle,
    source: String,
) -> Result<Vec<YoutubeChannelPlaylist>, YoutubeError> {
    let kind = classify_source(&source)
        .ok_or_else(|| YoutubeError::new("unknown_source", "无法识别的 YouTube 频道链接"))?;
    if kind.kind != "channel" {
        return Err(YoutubeError::new("not_a_channel", "该链接不是 YouTube 频道"));
    }
    let cookie = session_cookie_header(&app);
    let channel = resolve_channel(&kind.id, cookie.as_deref()).await?;
    channel_playlists(&channel, cookie.as_deref(), MAX_ITEMS).await
}

/// Search YouTube for channels, without yt-dlp.
#[command]
pub async fn youtube_channel_search_http(
    app: AppHandle,
    query: String,
) -> Result<Vec<YoutubeSubscribedChannel>, YoutubeError> {
    let query = query.trim().to_owned();
    if query.is_empty() {
        return Ok(Vec::new());
    }
    let cookie = session_cookie_header(&app);
    let response = post(
        "search",
        &json!({
            "context": client_context(),
            "query": query,
            "params": CHANNEL_SEARCH_PARAMS,
        }),
        cookie.as_deref(),
    )
    .await?;
    let mut renderers = Vec::new();
    if let Some(results) = response
        .get("contents")
        .and_then(|contents| contents.get("twoColumnSearchResultsRenderer"))
    {
        find_channel_renderers(results, &mut renderers);
    }
    let channels: Vec<YoutubeSubscribedChannel> = renderers
        .iter()
        .filter_map(channel_from_renderer)
        .collect();
    Ok(crate::youtube_collections::dedupe_channels(channels))
}

/// List the channels the signed-in account subscribes to, without yt-dlp.
#[command]
pub async fn youtube_subscriptions_http(
    app: AppHandle,
) -> Result<Vec<YoutubeSubscribedChannel>, YoutubeError> {
    let cookie = session_cookie_header(&app).ok_or_else(|| {
        YoutubeError::new("not_signed_in", "请先登录 YouTube 账号后再获取订阅频道。")
    })?;
    subscribed_channels(&cookie).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_a_duration() {
        assert_eq!(duration_seconds("19:57"), 1197);
        assert_eq!(duration_seconds("1:02:03"), 3723);
        assert_eq!(duration_seconds("LIVE"), 0);
        assert_eq!(duration_seconds(""), 0);
    }

    #[test]
    fn reads_a_count() {
        assert_eq!(count_of("5 videos"), 5);
        assert_eq!(count_of("12"), 12);
        assert_eq!(count_of("videos"), 0);
    }

    #[test]
    fn decodes_a_tab_name() {
        // The parameters of the videos tab of a channel.
        let name = decode_tab_name("EgZ2aWRlb3PyBgQKAjoB").unwrap();
        assert!(name.contains("videos"));
        let name = decode_tab_name("EglwbGF5bGlzdHPyBgoKCEIGCgIQaCIA").unwrap();
        assert!(name.contains("playlists"));
    }

    #[test]
    fn reads_the_text_of_a_node() {
        let value = json!({ "simpleText": "Hello" });
        assert_eq!(text_of(Some(&value)), "Hello");
        let value = json!({ "content": "World" });
        assert_eq!(text_of(Some(&value)), "World");
        let value = json!({ "runs": [{ "text": "a" }, { "text": "b" }] });
        assert_eq!(text_of(Some(&value)), "ab");
        assert_eq!(text_of(None), "");
    }

    #[test]
    fn reads_a_balanced_object() {
        let value = parse_balanced("{\"a\":{\"b\":1}} trailing").unwrap();
        assert_eq!(value["a"]["b"], 1);
        assert!(parse_balanced("{\"a\":1").is_none());
    }

    #[test]
    fn finds_the_continuation_token() {
        let items = vec![json!({
            "continuationItemRenderer": {
                "continuationEndpoint": {
                    "continuationCommand": { "token": "TOKEN" }
                }
            }
        })];
        assert_eq!(continuation_token(&items).as_deref(), Some("TOKEN"));
        assert!(continuation_token(&[]).is_none());
    }

    /// The metadata rows of a lockup, as plain text ("996K views").
    fn lockup_metadata(lockup: &Value) -> Vec<String> {
        let Some(rows) = lockup
            .get("metadata")
            .and_then(|meta| meta.get("lockupMetadataViewModel"))
            .and_then(|meta| meta.get("metadata"))
            .and_then(|meta| meta.get("contentMetadataViewModel"))
            .and_then(|meta| meta.get("metadataRows"))
            .and_then(|rows| rows.as_array())
        else {
            return Vec::new();
        };
        rows.iter()
            .map(|row| {
                row.get("metadataParts")
                    .and_then(|parts| parts.as_array())
                    .map(|parts| {
                        parts
                            .iter()
                            .map(|part| text_of(part.get("text")))
                            .filter(|text| !text.is_empty())
                            .collect::<Vec<_>>()
                            .join(" • ")
                    })
                    .unwrap_or_default()
            })
            .filter(|row| !row.is_empty())
            .collect()
    }

    #[test]
    fn reads_a_video_lockup() {
        let lockup = json!({
            "contentId": "dDTqIbV0tX0",
            "contentType": "LOCKUP_CONTENT_TYPE_VIDEO",
            "metadata": {
                "lockupMetadataViewModel": {
                    "title": { "content": "A video" },
                    "metadata": {
                        "contentMetadataViewModel": {
                            "metadataRows": [{
                                "metadataParts": [{ "text": { "content": "996K views" } }]
                            }]
                        }
                    }
                }
            },
            "contentImage": {
                "thumbnailViewModel": {
                    "image": { "sources": [{ "url": "https://i.ytimg.com/vi/x/hq.jpg" }] },
                    "overlays": [{
                        "thumbnailBottomOverlayViewModel": {
                            "badges": [{ "thumbnailBadgeViewModel": { "text": "16:53" } }]
                        }
                    }]
                }
            }
        });
        let item = video_item(&lockup).unwrap();
        assert_eq!(item.video_id, "dDTqIbV0tX0");
        assert_eq!(item.title, "A video");
        assert_eq!(item.duration_seconds, 1013);
        assert_eq!(item.thumbnail, "https://i.ytimg.com/vi/x/hq.jpg");
        assert_eq!(lockup_metadata(&lockup), vec!["996K views".to_owned()]);
    }

    #[test]
    fn reads_a_channel_renderer() {
        let renderer = json!({
            "channelId": "UCYO_jab_esuFRV4b17AJtAw",
            "title": { "simpleText": "3Blue1Brown" },
            "navigationEndpoint": {
                "commandMetadata": {
                    "webCommandMetadata": { "url": "/@3blue1brown" }
                }
            },
            "thumbnail": {
                "thumbnails": [{ "url": "//yt3.googleusercontent.com/a.jpg" }]
            }
        });
        let channel = channel_from_renderer(&renderer).unwrap();
        assert_eq!(channel.channel_id, "UCYO_jab_esuFRV4b17AJtAw");
        assert_eq!(channel.title, "3Blue1Brown");
        assert_eq!(channel.handle, "@3blue1brown");
        assert_eq!(channel.thumbnail, "https://yt3.googleusercontent.com/a.jpg");
    }

    /// A live check of the collectors, against the real YouTube.
    ///
    /// It needs the network, so it stays off by default.
    #[test]
    #[ignore = "needs the network"]
    fn reads_a_live_channel() {
        let channel = tauri::async_runtime::block_on(resolve_channel(
            "UCYO_jab_esuFRV4b17AJtAw",
            None,
        ))
        .expect("the channel resolves");
        assert_eq!(channel.id, "UCYO_jab_esuFRV4b17AJtAw");
        assert!(!channel.title.is_empty());

        let uploads = tauri::async_runtime::block_on(channel_uploads(&channel, None, 60))
            .expect("the uploads list");
        assert!(uploads.len() >= 10, "only {} uploads", uploads.len());
        assert!(uploads.iter().all(|item| !item.video_id.is_empty()));
        assert!(uploads.iter().all(|item| !item.title.is_empty()));
        assert!(uploads.iter().any(|item| item.duration_seconds > 0));
        assert!(uploads.iter().any(|item| item.thumbnail.starts_with("http")));

        let playlists = tauri::async_runtime::block_on(channel_playlists(&channel, None, 20))
            .expect("the playlist list");
        assert!(!playlists.is_empty());
        assert!(playlists.iter().all(|item| !item.playlist_id.is_empty()));
        assert!(playlists.iter().any(|item| item.item_count > 0));

        let items = tauri::async_runtime::block_on(playlist_items(
            &playlists[0].playlist_id,
            None,
        ))
        .expect("the playlist entries");
        assert!(!items.items.is_empty());
        assert!(items.items.iter().all(|item| !item.video_id.is_empty()));

        let found = tauri::async_runtime::block_on(post(
            "search",
            &json!({
                "context": client_context(),
                "query": "3blue1brown",
                "params": CHANNEL_SEARCH_PARAMS,
            }),
            None,
        ))
        .expect("the search answers");
        let mut renderers = Vec::new();
        find_channel_renderers(&found, &mut renderers);
        let channels: Vec<YoutubeSubscribedChannel> = renderers
            .iter()
            .filter_map(|renderer| channel_from_renderer(renderer))
            .collect();
        assert!(!channels.is_empty(), "the search finds no channel");
    }

    /// A request without a session is answered with a redirect to the Google
    /// sign-in page. That has to be reported as a session that has to be
    /// renewed, because the reader can do something about it.
    #[test]
    #[ignore]
    fn a_signed_out_request_asks_for_a_new_login() {
        let error = match tauri::async_runtime::block_on(subscribed_channels("")) {
            Ok(_) => panic!("a signed-out request cannot list channels"),
            Err(error) => error,
        };
        assert_eq!(error.code, "session_expired");
        assert!(
            error.message.contains("登录状态已失效"),
            "unexpected error: {}",
            error.message
        );
    }

    /// The real YouTube, read with the cookie jar the app keeps.
    ///
    /// The jar lives next to the app's data. It is the session the user
    /// signed in with, so this answers the question the reader asks: does
    /// the list of subscribed channels actually come back?
    ///
    /// ```text
    /// cargo test --lib youtube_innertube::tests::live -- --ignored --nocapture
    /// ```
    mod live {
        use super::*;

        fn cookie_jar() -> Option<std::path::PathBuf> {
            let home = std::env::var_os("HOME")?;
            let jar = std::path::PathBuf::from(home).join(
                "Library/Application Support/com.pskishere.plip/youtube-cookies.txt",
            );
            jar.is_file().then_some(jar)
        }

        fn cookie_header() -> Option<String> {
            let jar = cookie_jar()?;
            // The app has its own reader for the jar; it knows about the
            // HttpOnly prefix and the domains that matter.
            crate::youtube::cookie_header_from_jar(&jar)
        }

        #[test]
        #[ignore]
        fn the_signed_in_session_still_lists_the_subscribed_channels() {
            let cookie = cookie_header().expect("no YouTube cookie jar on this machine");
            let channels = match tauri::async_runtime::block_on(subscribed_channels(&cookie)) {
                Ok(channels) => channels,
                // The jar keeps its cookies long after Google has thrown the
                // session away, so an expired session is a state of the
                // account, not a fault in the code.
                Err(error) if error.code == "session_expired" => {
                    println!("the session has expired, sign in again to test this");
                    return;
                }
                Err(error) => panic!("the subscription list did not come back: {error:?}"),
            };
            assert!(
                !channels.is_empty(),
                "the signed-in account has no subscribed channels"
            );
            // Every channel has to carry the fields the shelf shows.
            for channel in &channels {
                assert!(!channel.channel_id.is_empty(), "a channel without an id");
                assert!(!channel.title.is_empty(), "a channel without a title");
            }
            println!("{} subscribed channels", channels.len());
        }

        #[test]
        #[ignore]
        fn a_playlist_page_carries_its_videos() {
            // A public playlist, so the test needs no session of its own.
            let html = tauri::async_runtime::block_on(get_signed_in_page(
                "https://www.youtube.com/playlist?list=PLrAXtmErZgOeiKm4sgNOknGvNjby9efdf",
                "",
            ))
            .expect("the playlist page did not come back");
            let initial =
                extract_initial_data(&html).expect("the playlist page carries no data");
            assert!(
                initial.get("contents").is_some(),
                "the playlist page carries no contents"
            );
        }

        #[test]
        #[ignore]
        fn a_public_channel_page_carries_its_videos() {
            let html = tauri::async_runtime::block_on(get_signed_in_page(
                "https://www.youtube.com/@3blue1brown/videos",
                "",
            ))
            .expect("the channel page did not come back");
            let initial =
                extract_initial_data(&html).expect("the channel page carries no data");
            assert!(
                initial.get("contents").is_some(),
                "the channel page carries no contents"
            );
        }

        #[test]
        #[ignore]
        fn the_channel_videos_are_read_without_a_session() {
            // The InnerTube call that lists a channel's videos does not need
            // an account, so it works even when the session has expired.
            let channel = tauri::async_runtime::block_on(resolve_channel("@3blue1brown", None))
                .expect("the channel was not found");
            let videos = tauri::async_runtime::block_on(channel_uploads(&channel, None, 10))
                .expect("the channel's videos did not come back");
            assert!(
                !videos.is_empty(),
                "the channel reported no videos at all"
            );
            for video in &videos {
                assert!(!video.video_id.is_empty(), "a video without an id");
                assert!(!video.title.is_empty(), "a video without a title");
            }
            println!("{} videos on the channel", videos.len());
        }

        #[test]
        #[ignore]
        fn a_signed_out_session_is_reported_as_expired() {
            // The jar of a signed-out account still carries cookies, so the
            // request goes out and YouTube sends it to the sign-in page. The
            // reader has to be told that, not that the network is down.
            let Some(cookie) = cookie_header() else {
                return;
            };
            let error = match tauri::async_runtime::block_on(subscribed_channels(&cookie)) {
                Ok(_) => return,
                Err(error) => error,
            };
            assert_eq!(
                error.code, "session_expired",
                "unexpected error: {}",
                error.message
            );
        }
    }
}
