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

/// Probe whether the stored media likely contains a video track (MP4 moov box walk).
/// Used by the reader to pick the poster-only layout for audio books.
#[tauri::command]
pub async fn media_archive_info(
    app: AppHandle,
    book_id: String,
) -> Result<serde_json::Value, String> {
    let path = media_path(&app, &book_id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let size = fs::metadata(&path).map_err(|_| READ_FAILED)?.len();
        let has_video = mp4_has_video_track(&path).unwrap_or(true);
        Ok(serde_json::json!({ "size": size, "hasVideo": has_video }))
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

/// Scan top-level MP4 boxes for vide tracks (cheap, header-level only).
fn mp4_has_video_track(path: &std::path::Path) -> Option<bool> {
    let mut file = File::open(path).ok()?;
    let mut header = [0u8; 8];
    let mut depth = 0;
    let mut has_video = false;
    // Walk the top-level boxes only; ftyp/moov/mdat.
    while depth < 64 {
        if file.read_exact(&mut header).is_err() {
            break;
        }
        let size = u32::from_be_bytes([header[0], header[1], header[2], header[3]]) as u64;
        let kind = &header[4..8];
        let size = if size == 1 {
            let mut large = [0u8; 8];
            if file.read_exact(&mut large).is_err() {
                break;
            }
            u64::from_be_bytes(large)
        } else if size == 0 {
            break;
        } else {
            size
        };
        if size < 8 {
            break;
        }
        if kind == b"moov" {
            let mut moov = vec![0u8; size.saturating_sub(8) as usize];
            if file.read_exact(&mut moov).is_err() {
                break;
            }
            has_video = moov
                .chunks_exact(4)
                .any(|tag| tag == b"vide" || tag == b"avc1" || tag == b"hev1" || tag == b"hvc1");
            break;
        }
        file.seek(SeekFrom::Current(size.saturating_sub(8) as i64)).ok()?;
        depth += 1;
    }
    Some(has_video)
}

#[tauri::command]
pub async fn discard_media_archive(app: AppHandle, book_id: String) -> Result<(), String> {
    let path = media_path(&app, &book_id)?;
    tauri::async_runtime::spawn_blocking(move || match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.to_string()),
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
    tauri::async_runtime::spawn(async move {
        let _ = tauri::async_runtime::spawn_blocking(move || {
            serve_media(&app, request, responder);
        })
        .await;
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
    let mime = media_mime(&name);
    let range = request
        .headers()
        .get(header::RANGE)
        .and_then(|value| value.to_str().ok())
        .and_then(parse_range);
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
            let bytes = if is_head {
                Vec::new()
            } else {
                let mut buf = Vec::with_capacity(total.min(MAX_RANGE_CHUNK_BYTES) as usize);
                file.read_to_end(&mut buf)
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

/// "bytes=start-end" | "bytes=start-" (single range only; suffix ranges rarely used by players).
fn parse_range(value: &str) -> Option<(u64, Option<u64>)> {
    let rest = value.trim().strip_prefix("bytes=")?;
    let (start_str, end_str) = rest.split_once('-')?;
    let start = start_str.trim().parse::<u64>().ok()?;
    let end_trimmed = end_str.trim();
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
    fn parses_valid_and_rejects_malformed_ranges() {
        assert_eq!(parse_range("bytes=0-"), Some((0, None)));
        assert_eq!(parse_range("bytes=100-200"), Some((100, Some(200))));
        assert_eq!(parse_range("bytes=0-abc"), None);
        assert_eq!(parse_range("items=0-10"), None);
        assert_eq!(parse_range("bytes=-500"), None);
    }

    #[test]
    fn caps_open_and_oversized_byte_ranges() {
        let total = 200 * 1024 * 1024;
        assert_eq!(
            resolve_byte_range(0, None, total),
            Some((0, OPEN_RANGE_CHUNK_BYTES - 1))
        );
        assert_eq!(
            resolve_byte_range(0, Some(total - 1), total),
            Some((0, MAX_RANGE_CHUNK_BYTES - 1))
        );
        assert_eq!(resolve_byte_range(10, Some(20), total), Some((10, 20)));
        assert_eq!(resolve_byte_range(20, Some(10), total), None);
        assert_eq!(resolve_byte_range(total, None, total), None);
        assert_eq!(resolve_byte_range(0, None, 0), None);
    }
}
