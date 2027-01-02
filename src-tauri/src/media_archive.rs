use crate::book_id::valid_book_id;
use percent_encoding::percent_decode_str;
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::path::PathBuf;
use tauri::http::{header, Method, Request, Response, StatusCode};
use tauri::{AppHandle, Manager, UriSchemeContext, UriSchemeResponder, Wry};
use tauri_plugin_fs::FilePath;

const READ_FAILED: &str = "无法读取媒体文件。";
/// Cap open-ended `Range: bytes=start-` chunks so WebView video players stream
/// smoothly instead of loading an entire multi-hundred-MB file into RAM (which
/// can trigger an iOS jetsam OOM kill).
const OPEN_RANGE_CHUNK_BYTES: u64 = 4 * 1024 * 1024;
/// Upper bound on any single 206 Partial Content response.
const MAX_RANGE_CHUNK_BYTES: u64 = 8 * 1024 * 1024;

/// Archive root directory, shared with the video download pipeline.
pub fn root_for(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|path| path.join("MediaArchive"))
        .map_err(|_| READ_FAILED.into())
}

fn media_path(app: &AppHandle, id: &str) -> Result<PathBuf, String> {
    if !valid_book_id(id) {
        return Err(READ_FAILED.into());
    }
    Ok(root_for(app)?.join(format!("{id}.bin")))
}

/// Local file the native background player can open. The archive stores bytes
/// as `{id}.bin`, so the container is sniffed instead of trusted from the name.
#[cfg(any(target_os = "macos", target_os = "ios", target_os = "android"))]
pub struct PlaybackFile {
    pub path: PathBuf,
    pub mime: &'static str,
}

#[cfg(any(target_os = "macos", target_os = "ios", target_os = "android"))]
pub fn playback_file(app: &AppHandle, book_id: &str) -> Result<PlaybackFile, String> {
    let path = media_path(app, book_id)?;
    let meta = fs::metadata(&path).map_err(|_| READ_FAILED)?;
    if !meta.is_file() || meta.len() == 0 {
        return Err(READ_FAILED.into());
    }
    Ok(PlaybackFile {
        mime: sniff_media_mime(&path),
        path,
    })
}

#[cfg(any(target_os = "macos", target_os = "ios", target_os = "android"))]
fn sniff_media_mime(path: &std::path::Path) -> &'static str {
    let mut header = [0u8; 16];
    let Ok(mut file) = File::open(path) else {
        return "application/octet-stream";
    };
    let Ok(read) = file.read(&mut header) else {
        return "application/octet-stream";
    };
    sniff_header(&header[..read])
}

fn sniff_header(header: &[u8]) -> &'static str {
    if header.len() >= 12 && &header[4..8] == b"ftyp" {
        return if &header[8..12] == b"qt  " {
            "video/quicktime"
        } else {
            "video/mp4"
        };
    }
    if header.starts_with(&[0x1A, 0x45, 0xDF, 0xA3]) {
        return "video/webm";
    }
    if header.starts_with(b"ID3") || (header.len() >= 2 && header[0] == 0xFF && header[1] & 0xE0 == 0xE0) {
        return "audio/mpeg";
    }
    if header.len() >= 12 && header.starts_with(b"RIFF") && &header[8..12] == b"WAVE" {
        return "audio/wav";
    }
    if header.len() >= 12 && header.starts_with(b"RIFF") && &header[8..12] == b"AVI " {
        return "video/x-msvideo";
    }
    if header.starts_with(b"OggS") {
        return "audio/ogg";
    }
    if header.starts_with(b"fLaC") {
        return "audio/flac";
    }
    "application/octet-stream"
}

/// AVPlayer cannot decode these containers. Android's player can, so the
/// refusal stays on the iOS side.
#[cfg(target_os = "ios")]
pub(crate) fn ios_background_supported(mime: &str) -> bool {
    !matches!(
        mime,
        "video/webm" | "video/x-msvideo" | "audio/ogg" | "audio/flac"
    )
}

fn media_mime(name: &str) -> &'static str {
    match name.rsplit_once('.').map(|(_, ext)| ext.to_ascii_lowercase()).as_deref() {
        Some("mp4") | Some("m4v") | Some("m4a") | Some("aac") => "video/mp4",
        Some("webm") => "video/webm",
        Some("mov") => "video/quicktime",
        Some("mkv") => "video/x-matroska",
        Some("avi") => "video/x-msvideo",
        Some("mp3") => "audio/mpeg",
        Some("wav") => "audio/wav",
        Some("flac") => "audio/flac",
        Some("ogg") | Some("opus") => "audio/ogg",
        // Browsers sniff the container anyway; a conservative default keeps playback working.
        _ => "application/octet-stream",
    }
}

/// Copy the picked media file into the archive and report basic playback hints.
/// Mirrors comic_archive::prepare_comic_archive for path/inbox staging.
#[tauri::command]
pub async fn prepare_media_archive(
    app: AppHandle,
    book_id: String,
    path: Option<FilePath>,
    inbox_id: Option<String>,
) -> Result<serde_json::Value, String> {
    let target = media_path(&app, &book_id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let (source, staged) = match (path, inbox_id) {
            (Some(path), None) => (path.into_path().map_err(|_| READ_FAILED)?, false),
            #[cfg(any(target_os = "ios", target_os = "macos", target_os = "android"))]
            (None, Some(id)) => (crate::document_import::staged_book_path(&app, &id)?, true),
            _ => return Err(READ_FAILED.into()),
        };
        let metadata = fs::metadata(&source).map_err(|_| READ_FAILED)?;
        if !metadata.is_file() {
            return Err(READ_FAILED.into());
        }
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent).map_err(|_| READ_FAILED)?;
        }
        // Keep the inbox file as a valid retry source until the book commits.
        if !(staged && fs::hard_link(&source, &target).is_ok()) {
            fs::copy(&source, &target).map_err(|error| error.to_string())?;
        }
        let has_video = mp4_has_video_track(&target).unwrap_or(true);
        Ok(serde_json::json!({
            "size": metadata.len(),
            "hasVideo": has_video,
        }))
    })
    .await
    .map_err(|error| error.to_string())?
}

/// Whether a local copy of the book's media exists in the archive.
///
/// A download that finished before the book was flagged leaves the file on
/// disk without the flag; the reader uses this to repair the record.
#[tauri::command]
pub async fn media_archive_has_media(app: AppHandle, book_id: String) -> Result<bool, String> {
    let path = media_path(&app, &book_id)?;
    Ok(fs::metadata(&path).map(|meta| meta.is_file() && meta.len() > 0).unwrap_or(false))
}

#[tauri::command]
pub async fn media_archive_file_size(app: AppHandle, book_id: String) -> Result<Option<u64>, String> {
    let path = media_path(&app, &book_id)?;
    Ok(fs::metadata(&path)
        .ok()
        .filter(|meta| meta.is_file() && meta.len() > 0)
        .map(|meta| meta.len()))
}

/// Scan top-level MP4 boxes for video tracks using bounded streaming reads
/// (avoids unbounded OOM on malformed `moov` sizes and handles 64-bit extended
/// boxes as well as non-4-byte-aligned child atoms).
fn mp4_has_video_track(path: &std::path::Path) -> Option<bool> {
    const MAX_MOOV_SCAN_BYTES: u64 = 16 * 1024 * 1024;
    const CHUNK_SIZE: usize = 64 * 1024;

    let mut file = File::open(path).ok()?;
    let file_len = file.metadata().ok()?.len();
    let mut header = [0u8; 8];
    let mut depth = 0;
    let mut has_video = false;
    // Walk the top-level boxes only; ftyp/moov/mdat.
    while depth < 64 {
        if file.read_exact(&mut header).is_err() {
            break;
        }
        let raw_size = u32::from_be_bytes([header[0], header[1], header[2], header[3]]) as u64;
        let kind = &header[4..8];
        let (size, header_len) = if raw_size == 1 {
            let mut large = [0u8; 8];
            if file.read_exact(&mut large).is_err() {
                break;
            }
            (u64::from_be_bytes(large), 16u64)
        } else if raw_size == 0 {
            let pos = file.stream_position().ok()?;
            (file_len.saturating_sub(pos).saturating_add(8), 8u64)
        } else {
            (raw_size, 8u64)
        };
        if size < header_len {
            break;
        }
        let payload = size - header_len;
        if kind == b"moov" {
            let mut remaining = payload.min(MAX_MOOV_SCAN_BYTES);
            let mut buf = vec![0u8; CHUNK_SIZE + 3];
            let mut carry = 0usize;
            while remaining > 0 {
                let want = (remaining as usize).min(CHUNK_SIZE);
                let n = file.read(&mut buf[carry..carry + want]).ok()?;
                if n == 0 {
                    break;
                }
                let len = carry + n;
                if buf[..len]
                    .windows(4)
                    .any(|tag| tag == b"vide" || tag == b"avc1" || tag == b"hev1" || tag == b"hvc1")
                {
                    has_video = true;
                    break;
                }
                if len >= 3 {
                    buf.copy_within(len - 3..len, 0);
                    carry = 3;
                } else {
                    carry = len;
                }
                remaining = remaining.saturating_sub(n as u64);
            }
            break;
        }
        let Ok(seek_delta) = i64::try_from(payload) else {
            break;
        };
        file.seek(SeekFrom::Current(seek_delta)).ok()?;
        depth += 1;
    }
    Some(has_video)
}

/// Remove any same-directory iOS background-playback hardlinks for `book_id`
/// (`.plip-bg-{book_id}.*`) so deleting a media book frees its disk blocks immediately.
fn remove_bg_hardlinks(path: &std::path::Path, book_id: &str) {
    let Some(dir) = path.parent() else { return };
    let prefix = format!(".plip-bg-{book_id}.");
    let Ok(entries) = fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        if let Some(name) = entry.file_name().to_str() {
            if name.starts_with(&prefix) {
                let _ = fs::remove_file(entry.path());
            }
        }
    }
}

#[tauri::command]
pub async fn discard_media_archive(app: AppHandle, book_id: String) -> Result<(), String> {
    let path = media_path(&app, &book_id)?;
    tauri::async_runtime::spawn_blocking(move || {
        remove_bg_hardlinks(&path, &book_id);
        match fs::remove_file(path) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(error.to_string()),
        }
    })
    .await
    .map_err(|error| error.to_string())?
}

/// Same cleanup contract as remove_local_archive: only delete if the book is gone.
pub fn remove_local_media(app: &AppHandle, book_id: &str) -> Result<(), String> {
    if !valid_book_id(book_id) {
        return Ok(());
    }
    let db = app.state::<crate::db::DbState>();
    let saved = {
        let conn = db.0.lock().map_err(|error| error.to_string())?;
        conn.query_row(
            "SELECT EXISTS (SELECT 1 FROM books WHERE id = ?1)",
            [book_id],
            |row| row.get::<_, bool>(0),
        )
        .map_err(|error| error.to_string())?
    };
    if saved {
        return Ok(());
    }
    let path = media_path(app, book_id)?;
    remove_bg_hardlinks(&path, book_id);
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.to_string()),
    }
}

/// plipmedia://{bookId}/media?name=x.mp4 — range-aware file server for <video> seeking.
pub fn serve(
    context: UriSchemeContext<'_, Wry>,
    request: Request<Vec<u8>>,
    responder: UriSchemeResponder,
) {
    let app = context.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || {
        serve_media(&app, request, responder);
    });
}

enum MediaError {
    Status(StatusCode),
    RangeNotSatisfiable(u64),
}

impl MediaError {
    fn into_response(self) -> Response<Vec<u8>> {
        match self {
            Self::Status(status) => simple_response(status),
            Self::RangeNotSatisfiable(total) => range_not_satisfiable(total),
        }
    }
}

fn serve_media(app: &AppHandle, request: Request<Vec<u8>>, responder: UriSchemeResponder) {
    let response = serve_media_inner(app, request).unwrap_or_else(MediaError::into_response);
    responder.respond(response);
}

fn resolve_byte_range(start: u64, end: Option<u64>, total: u64) -> Option<(u64, u64)> {
    if total == 0 || start >= total {
        return None;
    }
    let last_byte = total - 1;
    let clamped_end = match end {
        Some(requested_end) => {
            if requested_end < start {
                return None;
            }
            let capped = start.saturating_add(MAX_RANGE_CHUNK_BYTES - 1);
            requested_end.min(last_byte).min(capped)
        }
        None => start
            .saturating_add(OPEN_RANGE_CHUNK_BYTES - 1)
            .min(last_byte),
    };
    Some((start, clamped_end))
}

fn serve_media_inner(
    app: &AppHandle,
    request: Request<Vec<u8>>,
) -> Result<Response<Vec<u8>>, MediaError> {
    let is_head = request.method() == Method::HEAD;
    if request.method() != Method::GET && !is_head {
        return Err(MediaError::Status(StatusCode::METHOD_NOT_ALLOWED));
    }
    let decoded = percent_decode_str(request.uri().path().trim_start_matches('/'))
        .decode_utf8()
        .map_err(|_| MediaError::Status(StatusCode::BAD_REQUEST))?
        .into_owned();
    let (book_id, _) = decoded
        .split_once('/')
        .ok_or(MediaError::Status(StatusCode::NOT_FOUND))?;
    let path = media_path(app, book_id).map_err(|_| MediaError::Status(StatusCode::INTERNAL_SERVER_ERROR))?;
    let mut file = File::open(&path).map_err(|_| MediaError::Status(StatusCode::NOT_FOUND))?;
    let total = file
        .metadata()
        .map_err(|_| MediaError::Status(StatusCode::NOT_FOUND))?
        .len();
    let name = request
        .uri()
        .query()
        .and_then(|query| {
            query.split('&').find_map(|pair| {
                let (key, value) = pair.split_once('=')?;
                (key == "name").then(|| value.to_owned())
            })
        })
        .and_then(|value| {
            percent_decode_str(&value)
                .decode_utf8()
                .ok()
                .map(|decoded| decoded.into_owned())
        })
        .unwrap_or_default();
    let mut magic = [0u8; 16];
    let sniffed_len = file.read(&mut magic).unwrap_or(0);
    let sniffed = sniff_header(&magic[..sniffed_len]);
    let mime = if sniffed != "application/octet-stream" {
        sniffed
    } else {
        media_mime(&name)
    };
    let range = match request.headers().get(header::RANGE) {
        Some(value) => {
            let raw = value
                .to_str()
                .map_err(|_| MediaError::RangeNotSatisfiable(total))?;
            Some(parse_range(raw, total).ok_or(MediaError::RangeNotSatisfiable(total))?)
        }
        None => None,
    };
    let mut response = Response::builder()
        .header(header::CACHE_CONTROL, "no-store")
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header(header::ACCEPT_RANGES, "bytes");
    match range {
        Some((start, end)) => {
            let (start, end) =
                resolve_byte_range(start, end, total).ok_or(MediaError::RangeNotSatisfiable(total))?;
            let length = end - start + 1;
            let bytes = if is_head {
                Vec::new()
            } else {
                file.seek(SeekFrom::Start(start))
                    .map_err(|_| MediaError::Status(StatusCode::INTERNAL_SERVER_ERROR))?;
                let mut buf = vec![0u8; length as usize];
                file.read_exact(&mut buf)
                    .map_err(|_| MediaError::Status(StatusCode::INTERNAL_SERVER_ERROR))?;
                buf
            };
            response = response
                .status(StatusCode::PARTIAL_CONTENT)
                .header(header::CONTENT_TYPE, mime)
                .header(header::CONTENT_RANGE, format!("bytes {start}-{end}/{total}"))
                .header(header::CONTENT_LENGTH, length);
            Ok(response.body(bytes).expect("media response"))
        }
        None => {
            const MAX_NON_RANGE_BYTES: u64 = 64 * 1024 * 1024;
            if !is_head && total > MAX_NON_RANGE_BYTES {
                return Err(MediaError::RangeNotSatisfiable(total));
            }
            let bytes = if is_head {
                Vec::new()
            } else {
                file.seek(SeekFrom::Start(0))
                    .map_err(|_| MediaError::Status(StatusCode::INTERNAL_SERVER_ERROR))?;
                let mut buf = vec![0u8; total as usize];
                file.read_exact(&mut buf)
                    .map_err(|_| MediaError::Status(StatusCode::INTERNAL_SERVER_ERROR))?;
                buf
            };
            response = response
                .status(StatusCode::OK)
                .header(header::CONTENT_TYPE, mime)
                .header(header::CONTENT_LENGTH, total);
            Ok(response.body(bytes).expect("media response"))
        }
    }
}

/// Parse single or first HTTP byte range:
/// - "bytes=start-end"
/// - "bytes=start-"
/// - "bytes=-suffix" (used by players probing trailing MP4 `moov` atoms)
fn parse_range(value: &str, total: u64) -> Option<(u64, Option<u64>)> {
    let rest = value.trim().strip_prefix("bytes=")?;
    let first = rest.split(',').next()?.trim();
    let (start_str, end_str) = first.split_once('-')?;
    let start_trimmed = start_str.trim();
    let end_trimmed = end_str.trim();
    if start_trimmed.is_empty() {
        let suffix = end_trimmed.parse::<u64>().ok()?;
        if suffix == 0 || total == 0 {
            return None;
        }
        let clamped = suffix.min(total);
        return Some((total - clamped, Some(total - 1)));
    }
    let start = start_trimmed.parse::<u64>().ok()?;
    let end = if end_trimmed.is_empty() {
        None
    } else {
        Some(end_trimmed.parse::<u64>().ok()?)
    };
    Some((start, end))
}

fn simple_response(status: StatusCode) -> Response<Vec<u8>> {
    Response::builder().status(status).body(Vec::new()).expect("static response")
}

/// A JPEG of the frame at `seconds`, as a data URL. The page cannot read
/// pixels from a `plipmedia` video, which is why the system card showed the
/// app icon instead of the picture.
#[cfg(target_os = "macos")]
#[tauri::command]
pub async fn video_now_playing_frame(app: AppHandle, book_id: String, seconds: f64) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let file = playback_file(&app, &book_id)?;
        let jpeg = macos_video_frame(&file.path, file.mime, seconds).ok_or(READ_FAILED)?;
        use base64::Engine;
        Ok(format!(
            "data:image/jpeg;base64,{}",
            base64::engine::general_purpose::STANDARD.encode(jpeg)
        ))
    })
    .await
    .map_err(|error| error.to_string())?
}

#[cfg(target_os = "macos")]
fn macos_video_frame(path: &std::path::Path, mime: &str, seconds: f64) -> Option<Vec<u8>> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;

    extern "C" {
        fn plip_macos_video_frame(
            path: *const std::ffi::c_char,
            mime: *const std::ffi::c_char,
            seconds: f64,
            out_length: *mut usize,
        ) -> *mut u8;
    }

    let path = CString::new(path.as_os_str().as_bytes()).ok()?;
    let mime = CString::new(mime).ok()?;
    let mut length = 0usize;
    let pointer = unsafe {
        plip_macos_video_frame(path.as_ptr(), mime.as_ptr(), seconds.max(0.0), &mut length)
    };
    if pointer.is_null() || length == 0 {
        return None;
    }
    let bytes = unsafe { std::slice::from_raw_parts(pointer, length) }.to_vec();
    unsafe {
        extern "C" {
            fn free(pointer: *mut std::ffi::c_void);
        }
        free(pointer.cast());
    }
    Some(bytes)
}

fn range_not_satisfiable(total: u64) -> Response<Vec<u8>> {
    Response::builder()
        .status(StatusCode::RANGE_NOT_SATISFIABLE)
        .header(header::CONTENT_RANGE, format!("bytes */{total}"))
        .body(Vec::new())
        .expect("static response")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_open_explicit_and_suffix_byte_ranges() {
        assert_eq!(parse_range("bytes=0-", 1000), Some((0, None)));
        assert_eq!(parse_range("bytes=100-199", 1000), Some((100, Some(199))));
        assert_eq!(parse_range("bytes=-64", 1000), Some((936, Some(999))));
        assert_eq!(parse_range("bytes=-5000", 1000), Some((0, Some(999))));
        assert_eq!(parse_range("bytes=0-1, 10-20", 1000), Some((0, Some(1))));
        assert_eq!(parse_range("bytes=-0", 1000), None);
    }

    #[test]
    fn clamps_large_open_and_suffix_ranges() {
        let total = 100 * 1024 * 1024;
        assert_eq!(
            resolve_byte_range(0, None, total),
            Some((0, OPEN_RANGE_CHUNK_BYTES - 1))
        );
        let (start, end) = parse_range("bytes=-20000000", total).unwrap();
        assert_eq!(
            resolve_byte_range(start, end, total),
            Some((start, start + MAX_RANGE_CHUNK_BYTES - 1))
        );
    }
}
