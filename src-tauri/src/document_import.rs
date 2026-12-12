use crate::db::DbState;
#[cfg(target_os = "ios")]
use std::ffi::{c_char, CStr};
use std::fs;
use std::path::{Path, PathBuf};
#[cfg(target_os = "ios")]
use std::sync::OnceLock;
#[cfg(any(target_os = "ios", target_os = "macos"))]
use tauri::Emitter;
use tauri::{AppHandle, Manager};
use tauri_plugin_fs::FilePath;

#[cfg(any(target_os = "ios", target_os = "macos"))]
const EVENT: &str = "document-import";
const OPEN_AFTER_IMPORT: &str = ".open";
const UNREADABLE: &str = "无法读取所选文件。";
#[cfg(target_os = "ios")]
static APP: OnceLock<AppHandle> = OnceLock::new();
#[cfg(target_os = "ios")]
static INSTALL_DOCUMENT_DELEGATE: OnceLock<extern "C" fn()> = OnceLock::new();
#[cfg(target_os = "ios")]
static SCAN_DOCUMENT_INBOX: OnceLock<extern "C" fn()> = OnceLock::new();

#[cfg(target_os = "ios")]
#[no_mangle]
extern "C" fn plip_ios_configure_document_import(install: extern "C" fn(), scan: extern "C" fn()) {
    let _ = INSTALL_DOCUMENT_DELEGATE.set(install);
    let _ = SCAN_DOCUMENT_INBOX.set(scan);
}

#[cfg(target_os = "ios")]
pub fn install_ios_delegate() {
    if let Some(install) = INSTALL_DOCUMENT_DELEGATE.get() {
        install();
    }
}

#[cfg(target_os = "ios")]
pub fn attach(app: &AppHandle) {
    let _ = APP.set(app.clone());
}

#[cfg(target_os = "ios")]
#[no_mangle]
unsafe extern "C" fn plip_ios_import_supported(name: *const c_char) -> bool {
    CStr::from_ptr(name)
        .to_str()
        .is_ok_and(crate::fs_bridge::supported_book_name)
}

#[cfg(target_os = "ios")]
#[no_mangle]
extern "C" fn plip_ios_import_available(failed: bool) {
    if let Some(app) = APP.get() {
        let _ = app.emit(EVENT, failed);
    }
}

#[cfg(target_os = "macos")]
pub fn open_macos(app: &AppHandle, urls: Vec<tauri::Url>) {
    let paths: Vec<_> = urls
        .into_iter()
        .filter_map(|url| url.to_file_path().ok())
        .collect();
    if paths.is_empty() {
        return;
    }
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let Ok(root) = inbox(&app) else {
            let _ = app.emit(EVENT, true);
            return;
        };
        let mut staged = false;
        let mut failed = false;
        for path in paths {
            match stage_file(&root, FilePath::Path(path), true) {
                Ok(_) => staged = true,
                Err(_) => failed = true,
            }
        }
        if staged {
            let _ = app.emit(EVENT, false);
        }
        if failed {
            let _ = app.emit(EVENT, true);
        }
    });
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
#[serde(rename_all = "camelCase")]
pub struct IncomingBook {
    id: String,
    name: String,
    imported: bool,
    open_after_import: bool,
}

#[cfg(any(target_os = "ios", target_os = "macos"))]
fn stage_file(
    root: &Path,
    path: FilePath,
    open_after_import: bool,
) -> Result<IncomingBook, String> {
    let path = path.into_path().map_err(|_| UNREADABLE.to_owned())?;
    let name = path
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or(UNREADABLE)?;
    if !crate::fs_bridge::supported_book_name(name) {
        return Err("暂不支持此文件格式".to_owned());
    }
    if !fs::metadata(&path).is_ok_and(|metadata| metadata.is_file()) {
        return Err(UNREADABLE.to_owned());
    }
    let mut bytes = [0; 16];
    getrandom::fill(&mut bytes).map_err(|_| UNREADABLE.to_owned())?;
    let id = uuid::Builder::from_random_bytes(bytes)
        .into_uuid()
        .to_string();
    let pending = root.join(format!(".{id}"));
    fs::create_dir_all(root).map_err(|_| UNREADABLE.to_owned())?;
    fs::create_dir(&pending).map_err(|_| UNREADABLE.to_owned())?;
    let stage = (|| -> std::io::Result<()> {
        fs::copy(&path, pending.join(name))?;
        if open_after_import {
            fs::write(pending.join(OPEN_AFTER_IMPORT), [])?;
        }
        fs::rename(&pending, root.join(&id))
    })();
    if stage.is_err() {
        let _ = fs::remove_dir_all(&pending);
        return Err(UNREADABLE.to_owned());
    }
    Ok(IncomingBook {
        id,
        name: name.to_owned(),
        imported: false,
        open_after_import,
    })
}

#[cfg(target_os = "ios")]
#[tauri::command]
pub async fn ios_import_stage_selected(
    app: AppHandle,
    paths: Vec<FilePath>,
) -> Result<Vec<Option<IncomingBook>>, String> {
    let root = inbox(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        paths
            .into_iter()
            .map(|path| stage_file(&root, path, false).ok())
            .collect()
    })
    .await
    .map_err(|_| UNREADABLE.to_owned())
}

#[tauri::command]
pub async fn document_import_list(app: AppHandle) -> Result<Vec<IncomingBook>, String> {
    // A cold launch can receive a Files copy after the native startup scan.
    #[cfg(target_os = "ios")]
    if let Some(scan) = SCAN_DOCUMENT_INBOX.get() {
        scan();
    }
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
                Some(IncomingBook {
                    id,
                    name,
                    imported: false,
                    open_after_import: entry.path().join(OPEN_AFTER_IMPORT).is_file(),
                })
            })
            .collect();
        {
            let state = app.state::<DbState>();
            let conn = state.0.lock().map_err(|_| UNREADABLE.to_owned())?;
            let mut receipt = conn
                .prepare("SELECT EXISTS (SELECT 1 FROM ios_import_receipts WHERE inbox_id = ?1)")
                .map_err(|_| UNREADABLE.to_owned())?;
            for book in &mut books {
                book.imported = receipt
                    .query_row([&book.id], |row| row.get(0))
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
pub async fn document_import_read(
    app: AppHandle,
    id: String,
) -> Result<tauri::ipc::Response, String> {
    crate::fs_bridge::read_book_file(FilePath::Path(staged_book_path(&app, &id)?)).await
}

#[tauri::command]
pub async fn document_import_finish(app: AppHandle, ids: Vec<String>) -> Result<(), String> {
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
