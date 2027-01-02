//! Native background playback for a local video file.
//!
//! The picture stays in the WebView, which the system suspends as soon as the
//! app leaves the foreground. Audiobook playback already survives that by
//! running in a native player with Now Playing info, and that is what puts the
//! controls on the lock screen and the Dynamic Island. A local video hands the
//! same session over: the page keeps the playhead warm while it is visible, and
//! the native player takes the audio (and the island) the moment the app
//! backgrounds.

use tauri::AppHandle;

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoFile {
    path: String,
    mime: &'static str,
}

#[tauri::command]
pub fn video_background_file(app: AppHandle, book_id: String) -> Result<VideoFile, String> {
    let file = crate::media_archive::playback_file(&app, &book_id)?;
    let path = file
        .path
        .to_str()
        .ok_or("无法读取媒体文件。")?
        .to_owned();
    Ok(VideoFile {
        path,
        mime: file.mime,
    })
}

#[cfg(target_os = "ios")]
use serde::Deserialize;

#[cfg(target_os = "ios")]
fn default_rate() -> f64 {
    1.0
}

#[cfg(target_os = "ios")]
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaybackRequest {
    book_id: String,
    session: u64,
    #[serde(default)]
    position: Option<f64>,
    #[serde(default)]
    rate: Option<f64>,
    #[serde(default)]
    duration: Option<f64>,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    author: Option<String>,
    #[serde(default)]
    subtitle: Option<String>,
    #[serde(default)]
    cover_data_url: Option<String>,
    #[serde(default)]
    private_book: bool,
    #[serde(default)]
    playing: bool,
}

#[cfg(target_os = "ios")]
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncRequest {
    session: u64,
    #[serde(default)]
    position: Option<f64>,
    #[serde(default)]
    rate: Option<f64>,
    #[serde(default)]
    duration: Option<f64>,
    #[serde(default)]
    playing: bool,
    #[serde(default)]
    subtitle: Option<String>,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    author: Option<String>,
    #[serde(default)]
    force_seek: bool,
}

#[cfg(target_os = "ios")]
fn finite(value: f64) -> f64 {
    if value.is_finite() && value >= 0.0 {
        value
    } else {
        0.0
    }
}

#[cfg(target_os = "ios")]
fn send(payload: serde_json::Value) -> Result<(), String> {
    let json = std::ffi::CString::new(payload.to_string()).map_err(|error| error.to_string())?;
    // Swift copies the command before hopping to the main queue.
    unsafe { plip_ios_video_background_command(json.as_ptr()) };
    Ok(())
}

#[cfg(target_os = "ios")]
extern "C" {
    fn plip_ios_video_background_command(json: *const std::ffi::c_char);
    fn plip_ios_video_background_takeover() -> *mut std::ffi::c_char;
    fn plip_ios_video_background_status() -> *mut std::ffi::c_char;
    fn free(ptr: *mut std::ffi::c_void);
}

#[cfg(target_os = "ios")]
fn read_c_json(ptr: *mut std::ffi::c_char) -> Result<serde_json::Value, String> {
    if ptr.is_null() {
        return Ok(serde_json::json!({ "active": false }));
    }
    let text = unsafe { std::ffi::CStr::from_ptr(ptr) }
        .to_string_lossy()
        .into_owned();
    unsafe { free(ptr.cast()) };
    serde_json::from_str(&text).map_err(|error| error.to_string())
}

#[cfg(target_os = "ios")]
pub fn attach(app: &AppHandle) {
    let _ = APP.set(app.clone());
}

#[cfg(target_os = "ios")]
static APP: std::sync::OnceLock<AppHandle> = std::sync::OnceLock::new();

#[cfg(target_os = "ios")]
#[no_mangle]
unsafe extern "C" fn plip_ios_video_background_event(json: *const std::ffi::c_char) {
    use std::ffi::CStr;
    use tauri::Emitter;
    let Some(app) = APP.get() else { return };
    if let Ok(snapshot) = serde_json::from_slice::<serde_json::Value>(CStr::from_ptr(json).to_bytes()) {
        let _ = app.emit("video-background-handoff", snapshot);
    }
}

/// Tell the native player which file to pick up, and where the playhead is.
/// Called while the app is still in the foreground, so the handoff does not
/// depend on the WebView surviving the transition.
#[cfg(target_os = "ios")]
#[tauri::command]
pub fn video_background_arm(app: AppHandle, request: PlaybackRequest) -> Result<(), String> {
    let file = crate::media_archive::playback_file(&app, &request.book_id)?;
    if !crate::media_archive::ios_background_supported(file.mime) {
        return Err("unsupported".into());
    }
    let path = file.path.to_str().ok_or("无法读取媒体文件。")?;
    send(serde_json::json!({
        "kind": "arm",
        "session": request.session,
        "path": path,
        "mime": file.mime,
        "position": finite(request.position.unwrap_or(0.0)),
        "rate": finite(request.rate.unwrap_or_else(default_rate)).clamp(0.5, 2.5),
        "duration": finite(request.duration.unwrap_or(0.0)),
        "title": request.title.unwrap_or_default(),
        "author": request.author.unwrap_or_default(),
        "subtitle": request.subtitle.unwrap_or_default(),
        "coverDataUrl": request.cover_data_url,
        "privateBook": request.private_book,
        "playing": request.playing,
    }))
}

#[cfg(target_os = "ios")]
#[tauri::command]
pub fn video_background_sync(request: SyncRequest) -> Result<(), String> {
    send(serde_json::json!({
        "kind": "sync",
        "session": request.session,
        "position": finite(request.position.unwrap_or(0.0)),
        "rate": finite(request.rate.unwrap_or_else(default_rate)).clamp(0.5, 2.5),
        "duration": finite(request.duration.unwrap_or(0.0)),
        "playing": request.playing,
        "subtitle": request.subtitle,
        "title": request.title,
        "author": request.author,
        "forceSeek": request.force_seek,
    }))
}

/// The reader closed. The native player starts now instead of waiting for
/// the app to background, and it keeps going when the app returns.
#[cfg(target_os = "ios")]
#[tauri::command]
pub fn video_background_detach(request: SyncRequest) -> Result<(), String> {
    send(serde_json::json!({
        "kind": "detach",
        "session": request.session,
        "position": finite(request.position.unwrap_or(0.0)),
        "rate": finite(request.rate.unwrap_or_else(default_rate)).clamp(0.5, 2.5),
        "duration": finite(request.duration.unwrap_or(0.0)),
        "playing": request.playing,
        "subtitle": request.subtitle,
        "title": request.title,
        "author": request.author,
        "forceSeek": request.force_seek,
    }))
}

#[cfg(target_os = "ios")]
#[tauri::command]
pub fn video_background_disarm(session: u64) -> Result<(), String> {
    send(serde_json::json!({ "kind": "disarm", "session": session }))
}

/// Stop the native player and report where it finished, so the WebView video
/// can resume from the same frame. Empty when native playback never started.
#[cfg(target_os = "ios")]
#[tauri::command]
pub fn video_background_takeover() -> Result<serde_json::Value, String> {
    read_c_json(unsafe { plip_ios_video_background_takeover() })
}

/// The playhead, without stopping the player. The in-app bar polls this.
#[cfg(target_os = "ios")]
#[tauri::command]
pub fn video_background_status() -> Result<serde_json::Value, String> {
    read_c_json(unsafe { plip_ios_video_background_status() })
}
