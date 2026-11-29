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
                Some(IncomingBook { id, name })
            })
            .collect();
        books.sort_by(|a, b| a.name.cmp(&b.name).then(a.id.cmp(&b.id)));
        Ok(books)
    })
    .await
    .map_err(|_| UNREADABLE.to_owned())?
}

#[tauri::command]
pub async fn ios_import_read(app: AppHandle, id: String) -> Result<tauri::ipc::Response, String> {
    if !valid_id(&id) {
        return Err(UNREADABLE.to_owned());
    }
    let root = inbox(&app)?;
    let (_, path) = staged_file(&root.join(id)).ok_or(UNREADABLE)?;
    crate::fs_bridge::read_book_file(FilePath::Path(path)).await
}

#[tauri::command]
pub async fn ios_import_finish(app: AppHandle, ids: Vec<String>) -> Result<(), String> {
    let root = inbox(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        for id in ids.into_iter().filter(|id| valid_id(id)) {
            if let Err(error) = fs::remove_dir_all(root.join(id)) {
                if error.kind() != std::io::ErrorKind::NotFound {
                    return Err(UNREADABLE.to_owned());
                }
            }
        }
        Ok(())
    })
    .await
    .map_err(|_| UNREADABLE.to_owned())?
}
