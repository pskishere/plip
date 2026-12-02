use crate::db::DbState;
use std::ffi::{c_char, CStr, CString};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_fs::FilePath;

const EVENT: &str = "ios-book-import";
const UNREADABLE: &str = "无法读取所选文件。";
static APP: OnceLock<AppHandle> = OnceLock::new();
static OPEN_DOCUMENT: OnceLock<extern "C" fn(*const c_char)> = OnceLock::new();

#[no_mangle]
extern "C" fn plip_ios_register_import_opener(open: extern "C" fn(*const c_char)) {
    let _ = OPEN_DOCUMENT.set(open);
}

pub fn attach(app: &AppHandle) {
    let _ = APP.set(app.clone());
}

pub fn open(url: &tauri::Url) {
    if url.scheme() != "file" {
        return;
    }
    if let (Some(open), Ok(value)) = (OPEN_DOCUMENT.get(), CString::new(url.as_str())) {
        // The Swift bridge copies the URL before returning.
        open(value.as_ptr());
    }
}

#[no_mangle]
unsafe extern "C" fn plip_ios_import_supported(name: *const c_char) -> bool {
    CStr::from_ptr(name)
        .to_str()
        .is_ok_and(crate::fs_bridge::supported_book_name)
}

#[no_mangle]
extern "C" fn plip_ios_import_available(failed: bool) {
    if let Some(app) = APP.get() {
        let _ = app.emit(EVENT, failed);
    }
}

fn inbox(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|path| path.join("ImportInbox"))
        .map_err(|_| UNREADABLE.to_owned())
}

fn valid_id(id: &str) -> bool {
    id.len() == 36
        && id.bytes().enumerate().all(|(i, byte)| match i {
            8 | 13 | 18 | 23 => byte == b'-',
            _ => byte.is_ascii_hexdigit(),
        })
}

fn staged_file(dir: &Path) -> Option<(String, PathBuf)> {
    if !fs::symlink_metadata(dir).ok()?.is_dir() {
        return None;
    }
    for entry in fs::read_dir(dir).ok()?.flatten() {
        if !entry.file_type().is_ok_and(|kind| kind.is_file()) {
            continue;
        }
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        if crate::fs_bridge::supported_book_name(&name) {
            return Some((name, entry.path()));
        }
    }
    None
}

#[derive(serde::Serialize)]
pub struct IncomingBook {
    id: String,
    name: String,
    imported: bool,
}

fn stage_selected_file(root: &Path, path: FilePath) -> Result<IncomingBook, String> {
    let path = path.into_path().map_err(|_| UNREADABLE.to_owned())?;
    let name = path.file_name().and_then(|name| name.to_str()).ok_or(UNREADABLE)?;
    if !crate::fs_bridge::supported_book_name(name) {
        return Err("暂不支持此文件格式".to_owned());
    }
    if !fs::metadata(&path).is_ok_and(|metadata| metadata.is_file()) {
        return Err(UNREADABLE.to_owned());
    }
    let mut bytes = [0; 16];
    getrandom::fill(&mut bytes).map_err(|_| UNREADABLE.to_owned())?;
    let id = uuid::Builder::from_random_bytes(bytes).into_uuid().to_string();
    let pending = root.join(format!(".{id}"));
    fs::create_dir_all(root).map_err(|_| UNREADABLE.to_owned())?;
    fs::create_dir(&pending).map_err(|_| UNREADABLE.to_owned())?;
    let stage = fs::copy(&path, pending.join(name)).and_then(|_| fs::rename(&pending, root.join(&id)));
    if stage.is_err() {
        let _ = fs::remove_dir_all(&pending);
        return Err(UNREADABLE.to_owned());
    }
    Ok(IncomingBook { id, name: name.to_owned(), imported: false })
}

#[tauri::command]
pub async fn ios_import_stage_selected(
    app: AppHandle,
    paths: Vec<FilePath>,
) -> Result<Vec<Option<IncomingBook>>, String> {
    let root = inbox(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        paths.into_iter().map(|path| stage_selected_file(&root, path).ok()).collect()
    })
    .await
    .map_err(|_| UNREADABLE.to_owned())
}

#[tauri::command]
pub async fn ios_import_list(app: AppHandle) -> Result<Vec<IncomingBook>, String> {
    let root = inbox(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let entries = match fs::read_dir(root) {
            Ok(entries) => entries,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(_) => return Err(UNREADABLE.to_owned()),
        };
        let mut books: Vec<_> = entries
            .flatten()
            .filter_map(|entry| {
                let id = entry.file_name().into_string().ok()?;
                if !valid_id(&id) {
                    return None;
                }
                let (name, _) = staged_file(&entry.path())?;
                Some(IncomingBook { id, name, imported: false })
            })
            .collect();
        {
            let state = app.state::<DbState>();
            let conn = state.0.lock().map_err(|_| UNREADABLE.to_owned())?;
            let mut receipt = conn.prepare("SELECT EXISTS (SELECT 1 FROM ios_import_receipts WHERE inbox_id = ?1)")
                .map_err(|_| UNREADABLE.to_owned())?;
            for book in &mut books {
                book.imported = receipt.query_row([&book.id], |row| row.get(0))
                    .map_err(|_| UNREADABLE.to_owned())?;
            }
        }
        books.sort_by(|a, b| a.name.cmp(&b.name).then(a.id.cmp(&b.id)));
        Ok(books)
    })
    .await
    .map_err(|_| UNREADABLE.to_owned())?
}

pub(crate) fn staged_book_path(app: &AppHandle, id: &str) -> Result<PathBuf, String> {
    if !valid_id(id) {
        return Err(UNREADABLE.to_owned());
    }
    let root = inbox(app)?;
    let (_, path) = staged_file(&root.join(id)).ok_or(UNREADABLE)?;
    Ok(path)
}

#[tauri::command]
pub async fn ios_import_read(app: AppHandle, id: String) -> Result<tauri::ipc::Response, String> {
    crate::fs_bridge::read_book_file(FilePath::Path(staged_book_path(&app, &id)?)).await
}

#[tauri::command]
pub async fn ios_import_finish(app: AppHandle, ids: Vec<String>) -> Result<(), String> {
    let root = inbox(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        for id in ids.into_iter().filter(|id| valid_id(id)) {
            if let Err(error) = fs::remove_dir_all(root.join(&id)) {
                if error.kind() != std::io::ErrorKind::NotFound {
                    return Err(UNREADABLE.to_owned());
                }
            }
            let state = app.state::<DbState>();
            let conn = state.0.lock().map_err(|_| UNREADABLE.to_owned())?;
            conn.execute("DELETE FROM ios_import_receipts WHERE inbox_id = ?1", [&id])
                .map_err(|_| UNREADABLE.to_owned())?;
        }
        Ok(())
    })
    .await
    .map_err(|_| UNREADABLE.to_owned())?
}
