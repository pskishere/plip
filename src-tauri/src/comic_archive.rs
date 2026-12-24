use percent_encoding::percent_decode_str;
use serde::Serialize;
use std::fs::{self, File};
use std::io::{BufReader, Read};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::http::{header, Method, Request, Response, StatusCode};
use tauri::{AppHandle, Manager, UriSchemeContext, UriSchemeResponder, Wry};
use tauri_plugin_fs::FilePath;
use tokio::sync::Semaphore;
use zip::ZipArchive;

#[cfg(target_os = "ios")]
mod apple_preview;

const READ_FAILED: &str = "无法读取所选文件。";
const ENCRYPTED_ARCHIVE: &str = "此漫画压缩包需要密码";
const BAD_ARCHIVE: &str = "漫画压缩包读取超时或已损坏";
const LARGE_PAGE: &str = "漫画单页图片超过 24 MB";
const MAX_PAGE_BYTES: u64 = 24 * 1024 * 1024;
const INLINE_ARCHIVE_BYTES: u64 = 32 * 1024 * 1024;
const HEADER_STEP: u64 = 16 * 1024;
const MAX_HEADER_BYTES: u64 = 256 * 1024;

type ArchiveReader = ZipArchive<BufReader<File>>;

#[derive(Default)]
struct OpenComicArchive {
    archive: Option<(PathBuf, ArchiveReader)>,
}

impl OpenComicArchive {
    fn read_page(&mut self, path: &Path, index: usize) -> Result<(&'static str, Vec<u8>), String> {
        if self.archive.as_ref().is_none_or(|(open, _)| open != path) {
            self.archive = Some((path.to_owned(), open_archive(path)?));
        }
        page(&mut self.archive.as_mut().ok_or(READ_FAILED)?.1, index)
    }
}

pub struct ComicArchiveState {
    reader: Mutex<OpenComicArchive>,
    // Keep both the extracted bytes and native image decoding work bounded.
    preview_slots: Semaphore,
}

impl Default for ComicArchiveState {
    fn default() -> Self {
        Self {
            reader: Mutex::default(),
            preview_slots: Semaphore::new(if cfg!(target_os = "ios") { 1 } else { 2 }),
        }
    }
}

impl ComicArchiveState {
    /// Drop the cached open ZIP reader handle and its central directory buffer
    /// when the OS signals memory pressure.
    pub fn release_reader(&self) {
        if let Ok(mut guard) = self.reader.try_lock() {
            guard.archive = None;
        }
    }
}

/// Where the books' comic archives live inside one app data directory.
///
/// The library sync hands archives downloaded from another device back to
/// this module's folder, so both share one definition of the location.
pub fn archives_root(app: &AppHandle) -> Result<PathBuf, String> {
    root(app)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ComicArchive {
    size: u64,
    pages: Vec<ComicPage>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ComicPage {
    index: usize,
    path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    width: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    height: Option<usize>,
    mime: &'static str,
}

use crate::book_id::valid_book_id;

fn root(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|path| path.join("ComicArchives"))
        .map_err(|_| READ_FAILED.into())
}

fn archive_path(app: &AppHandle, id: &str) -> Result<PathBuf, String> {
    if !valid_book_id(id) {
        return Err(READ_FAILED.into());
    }
    Ok(root(app)?.join(format!("{id}.zip")))
}

fn page_mime(name: &str) -> Option<&'static str> {
    if name
        .split(['/', '\\'])
        .any(|part| part == "__MACOSX" || part.starts_with('.'))
    {
        return None;
    }
    Some(
        match name.rsplit_once('.')?.1.to_ascii_lowercase().as_str() {
            "jpg" | "jpeg" => "image/jpeg",
            "png" => "image/png",
            "gif" => "image/gif",
            "webp" => "image/webp",
            "avif" => "image/avif",
            "bmp" => "image/bmp",
            _ => return None,
        },
    )
}

fn open_archive(path: &Path) -> Result<ArchiveReader, String> {
    let file = File::open(path).map_err(|_| READ_FAILED)?;
    ZipArchive::new(BufReader::new(file)).map_err(|_| BAD_ARCHIVE.into())
}

fn image_dimensions(mut image: impl Read, header: &mut Vec<u8>) -> Option<(usize, usize)> {
    header.clear();
    let mut step = HEADER_STEP;
    loop {
        let available = MAX_HEADER_BYTES - header.len() as u64;
        let limit = available.min(step);
        let read = (&mut image).take(limit).read_to_end(header).ok()?;
        if let Ok(size) = imagesize::blob_size(header) {
            return (size.width > 0 && size.height > 0).then_some((size.width, size.height));
        }
        if (read as u64) < limit || header.len() as u64 == MAX_HEADER_BYTES {
            return None;
        }
        step *= 2;
    }
}

fn catalog(path: &Path) -> Result<ComicArchive, String> {
    let size = fs::metadata(path).map_err(|_| READ_FAILED)?.len();
    let mut archive = open_archive(path)?;
    let mut pages = Vec::new();
    let mut header = Vec::new();
    for index in 0..archive.len() {
        let entry = archive.by_index_data(index).map_err(|_| BAD_ARCHIVE)?;
        if !entry.is_file() {
            continue;
        }
        let path = entry.name().map_err(|_| BAD_ARCHIVE)?.into_owned();
        let Some(mime) = page_mime(&path) else {
            continue;
        };
        if entry.encrypted() {
            return Err(ENCRYPTED_ARCHIVE.into());
        }
        if entry.size() > MAX_PAGE_BYTES {
            return Err(LARGE_PAGE.into());
        }
        let image = archive.by_index(index).map_err(|_| BAD_ARCHIVE)?;
        let (width, height) = image_dimensions(image, &mut header).unzip();
        pages.push(ComicPage {
            index,
            path,
            width,
            height,
            mime,
        });
    }
    if pages.is_empty() {
        return Err("没有找到可导入的正文或书页".into());
    }
    Ok(ComicArchive { size, pages })
}

fn can_import_inline(source: &Path, size: u64) -> Result<bool, String> {
    if size > INLINE_ARCHIVE_BYTES {
        return Ok(false);
    }
    let archive = open_archive(source)?;
    let mut total_page_bytes = 0u64;
    for index in 0..archive.len() {
        let entry = archive.by_index_data(index).map_err(|_| BAD_ARCHIVE)?;
        if !entry.is_file() || page_mime(&entry.name().map_err(|_| BAD_ARCHIVE)?).is_none() {
            continue;
        }
        if entry.encrypted() {
            return Err(ENCRYPTED_ARCHIVE.into());
        }
        total_page_bytes = total_page_bytes.saturating_add(entry.size());
        if total_page_bytes > INLINE_ARCHIVE_BYTES {
            return Ok(false);
        }
    }
    Ok(true)
}

fn stage_archive(
    target: PathBuf,
    source: PathBuf,
    staged_in_inbox: bool,
) -> Result<Option<ComicArchive>, String> {
    let name = source
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    if !(name.ends_with(".cbz") || (name.ends_with(".zip") && !name.ends_with(".fb2.zip"))) {
        return Err("暂不支持此文件格式".into());
    }
    let metadata = fs::metadata(&source).map_err(|_| READ_FAILED)?;
    if !metadata.is_file() {
        return Err(READ_FAILED.into());
    }
    if can_import_inline(&source, metadata.len())? {
        return Ok(None);
    }
    let directory = target.parent().ok_or(READ_FAILED)?;
    fs::create_dir_all(directory).map_err(|_| READ_FAILED)?;
    let workspace = tempfile::Builder::new()
        .prefix(".import-")
        .tempdir_in(directory)
        .map_err(|_| READ_FAILED)?;
    let pending = workspace.path().join("archive.zip");
    // The inbox file remains a valid retry source until the book has been committed.
    if !staged_in_inbox || fs::hard_link(&source, &pending).is_err() {
        fs::copy(&source, &pending).map_err(|error| error.to_string())?;
    }
    let catalog = catalog(&pending)?;
    tempfile::TempPath::try_from_path(pending)
        .map_err(|_| READ_FAILED)?
        .persist_noclobber(target)
        .map_err(|_| READ_FAILED)?;
    Ok(Some(catalog))
}

fn page(archive: &mut ArchiveReader, index: usize) -> Result<(&'static str, Vec<u8>), String> {
    let entry = archive.by_index(index).map_err(|_| BAD_ARCHIVE)?;
    let mime = page_mime(&entry.name().map_err(|_| BAD_ARCHIVE)?).ok_or(BAD_ARCHIVE)?;
    if !entry.is_file() {
        return Err(BAD_ARCHIVE.into());
    }
    let size = entry.size();
    if size > MAX_PAGE_BYTES {
        return Err(LARGE_PAGE.into());
    }
    let mut bytes = Vec::with_capacity(size as usize);
    entry
        .take(size + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| BAD_ARCHIVE)?;
    if bytes.len() as u64 != size {
        return Err(BAD_ARCHIVE.into());
    }
    Ok((mime, bytes))
}

#[tauri::command]
pub async fn prepare_comic_archive(
    app: AppHandle,
    book_id: String,
    path: Option<FilePath>,
    inbox_id: Option<String>,
) -> Result<Option<ComicArchive>, String> {
    let target = archive_path(&app, &book_id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let (source, staged) = match (path, inbox_id) {
            (Some(path), None) => (path.into_path().map_err(|_| READ_FAILED)?, false),
            #[cfg(any(target_os = "ios", target_os = "macos", target_os = "android"))]
            (None, Some(id)) => (crate::document_import::staged_book_path(&app, &id)?, true),
            _ => return Err(READ_FAILED.into()),
        };
        stage_archive(target, source, staged)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub fn comic_archive_is_present(app: AppHandle, book_id: String) -> bool {
    archive_path(&app, &book_id)
        .ok()
        .is_some_and(|path| path.is_file())
}

#[tauri::command]
pub async fn read_comic_page(
    app: AppHandle,
    book_id: String,
    entry_index: usize,
) -> Result<tauri::ipc::Response, String> {
    let archive = archive_path(&app, &book_id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<ComicArchiveState>();
        let mut reader = state.reader.lock().map_err(|_| READ_FAILED)?;
        reader
            .read_page(&archive, entry_index)
            .map(|(_, bytes)| tauri::ipc::Response::new(bytes))
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn discard_comic_archive(app: AppHandle, book_id: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let db = app.state::<crate::db::DbState>();
        let conn = db.0.lock().map_err(|error| error.to_string())?;
        let saved = conn
            .query_row(
                "SELECT EXISTS (SELECT 1 FROM books WHERE id = ?1)",
                [&book_id],
                |row| row.get::<_, bool>(0),
            )
            .map_err(|error| error.to_string())?;
        if saved {
            return Ok(());
        }
        remove_local_archive(&app, &book_id)
    })
    .await
    .map_err(|error| error.to_string())?
}

pub fn remove_local_archive(app: &AppHandle, book_id: &str) -> Result<(), String> {
    if !valid_book_id(book_id) {
        return Ok(());
    }
    let path = archive_path(app, book_id)?;
    let state = app.state::<ComicArchiveState>();
    let mut reader = state.reader.lock().map_err(|_| READ_FAILED)?;
    if reader
        .archive
        .as_ref()
        .is_some_and(|(open, _)| *open == path)
    {
        reader.archive = None;
    }
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.to_string()),
    }
}

pub fn serve(
    context: UriSchemeContext<'_, Wry>,
    request: Request<Vec<u8>>,
    responder: UriSchemeResponder,
) {
    let app = context.app_handle().clone();
    tauri::async_runtime::spawn(async move {
        let state = app.state::<ComicArchiveState>();
        let Ok(_slot) = state.preview_slots.acquire().await else {
            return;
        };
        let app = app.clone();
        let _ = tauri::async_runtime::spawn_blocking(move || {
            serve_page(&app, request, responder);
        })
        .await;
    });
}

fn serve_page(app: &AppHandle, request: Request<Vec<u8>>, responder: UriSchemeResponder) {
    let result = (|| {
        if request.method() != Method::GET {
            return None;
        }
        let decoded = percent_decode_str(request.uri().path().trim_start_matches('/'))
            .decode_utf8()
            .ok()?;
        let (id, index) = decoded.split_once('/')?;
        let archive = archive_path(app, id).ok()?;
        let index = index.parse::<usize>().ok()?;
        let state = app.state::<ComicArchiveState>();
        let (mime, bytes) = state.reader.lock().ok()?.read_page(&archive, index).ok()?;
        #[cfg(target_os = "ios")]
        return apple_preview::page_for_display(request.uri().query(), mime, bytes);
        #[cfg(not(target_os = "ios"))]
        Some((mime, bytes))
    })();
    let mut response = Response::builder()
        .header(header::CACHE_CONTROL, "no-store")
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff");
    let bytes = if let Some((mime, bytes)) = result {
        response = response.header(header::CONTENT_TYPE, mime);
        bytes
    } else {
        response = response.status(StatusCode::NOT_FOUND);
        Vec::new()
    };
    if let Ok(response) = response.body(bytes) {
        responder.respond(response);
    }
}

pub fn prune_orphan_archives(app: &AppHandle, conn: &rusqlite::Connection) -> Result<(), String> {
    let archives = match fs::read_dir(root(app)?) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error.to_string()),
    };
    let mut exists = conn
        .prepare("SELECT EXISTS (SELECT 1 FROM books WHERE id = ?1)")
        .map_err(|error| error.to_string())?;
    for entry in archives.flatten() {
        let path = entry.path();
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        if kind.is_dir() && entry.file_name().to_string_lossy().starts_with(".import-") {
            let _ = fs::remove_dir_all(path);
        } else if kind.is_file() && path.extension().is_some_and(|ext| ext == "zip") {
            let Some(id) = path
                .file_stem()
                .and_then(|id| id.to_str())
                .filter(|id| valid_book_id(id))
            else {
                continue;
            };
            let present: bool = exists
                .query_row([id], |row| row.get(0))
                .map_err(|error| error.to_string())?;
            if !present {
                let _ = fs::remove_file(path);
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use zip::write::SimpleFileOptions;
    use zip::{CompressionMethod, ZipWriter};

    fn sample_archive(path: &Path, page_bytes: usize, pages: usize) {
        let mut image = vec![0; page_bytes];
        image[..24].copy_from_slice(&[
            137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 4, 0, 0, 0, 7,
        ]);
        let mut zip = ZipWriter::new(File::create(path).unwrap());
        let options = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
        zip.start_file("__MACOSX/almost-a-page.jpg", options)
            .unwrap();
        zip.write_all(b"resource fork").unwrap();
        for index in 1..=pages {
            zip.start_file(format!("chapter/{index}.png"), options)
                .unwrap();
            zip.write_all(&image).unwrap();
        }
        zip.finish().unwrap();
    }

    #[test]
    fn small_comic_keeps_inline_import() {
        let directory = tempfile::tempdir().unwrap();
        let source = directory.path().join("comic.zip");
        let target = directory.path().join("stored.zip");
        sample_archive(&source, 24, 2);
        assert!(stage_archive(target.clone(), source, true)
            .unwrap()
            .is_none());
        assert!(!target.exists());
    }

    #[test]
    fn small_compressed_zip_can_require_file_backed_pages() {
        let directory = tempfile::tempdir().unwrap();
        let source = directory.path().join("comic.ZIP");
        let target = directory.path().join("stored.zip");
        sample_archive(&source, 1024 * 1024, 33);
        assert!(fs::metadata(&source).unwrap().len() < INLINE_ARCHIVE_BYTES);
        let metadata = stage_archive(target.clone(), source.clone(), true)
            .unwrap()
            .unwrap();
        assert_eq!(metadata.pages.len(), 33);
        let first = &metadata.pages[0];
        assert_eq!(
            (first.index, first.width, first.height),
            (1, Some(4), Some(7))
        );
        assert!(source.exists());
        fs::remove_file(source).unwrap();
        let mut reader = OpenComicArchive::default();
        assert_eq!(
            reader.read_page(&target, first.index).unwrap().1.len(),
            1024 * 1024
        );
        assert!(reader.read_page(&target, 0).is_err());
        assert!(reader.read_page(&target, 64).is_err());
    }
}
