use super::*;


pub(super) fn allowed_original_ext(ext: &str) -> bool {
    matches!(
        ext,
        "epub" | "mobi" | "fb2" | "azw" | "azw3" | "azw4" | "djvu" | "docx" | "doc" | "txt"
            | "md" | "html" | "rtf" | "odt" | "kfx"
    )
}

pub(crate) fn originals_root(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|path| path.join("Originals"))
        .map_err(|_| "无法保存原文件。".to_owned())
}

/// Write the imported book file next to the database. The bytes are not a row.
#[tauri::command]
pub async fn db_save_original_file(
    app: tauri::AppHandle,
    request: Request<'_>,
) -> Result<(), String> {
    let book_id = request
        .headers()
        .get("x-plip-book-id")
        .and_then(|header| header.to_str().ok())
        .ok_or_else(|| "无法保存原文件。".to_owned())?
        .to_owned();
    let ext = request
        .headers()
        .get("x-plip-ext")
        .and_then(|header| header.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    if !crate::book_id::valid_book_id(&book_id) || !allowed_original_ext(&ext) {
        return Err("无法保存原文件。".into());
    }
    let bytes: Vec<u8> = match request.body() {
        InvokeBody::Raw(bytes) => bytes.clone(),
        InvokeBody::Json(value) => Vec::<u8>::deserialize(value).map_err(|_| "无法保存原文件。")?,
    };
    if bytes.is_empty() {
        return Err("无法保存原文件。".into());
    }
    let dir = originals_root(&app)?;
    tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
        use std::io::Write;
        std::fs::create_dir_all(&dir).map_err(|_| "无法保存原文件。".to_owned())?;
        let path = dir.join(format!("{book_id}.{ext}"));
        let mut temp =
            tempfile::NamedTempFile::new_in(&dir).map_err(|_| "无法保存原文件。".to_owned())?;
        temp.write_all(&bytes)
            .map_err(|_| "无法保存原文件。".to_owned())?;
        temp.persist(&path)
            .map_err(|_| "无法保存原文件。".to_owned())?;
        Ok(())
    })
    .await
    .map_err(|_| "无法保存原文件。".to_owned())?
}

/// Read one original book file back. A missing or rejected file is empty, so a
/// caller can tell "not here" from a failed read.
pub(crate) fn read_original_file_at(dir: &Path, book_id: &str, ext: &str) -> Result<Vec<u8>, String> {
    let ext = ext.to_ascii_lowercase();
    if !crate::book_id::valid_book_id(book_id) || !allowed_original_ext(&ext) {
        return Ok(Vec::new());
    }
    let path = dir.join(format!("{book_id}.{ext}"));
    match std::fs::read(&path) {
        Ok(bytes) => Ok(bytes),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(_) => Err("无法读取原文件。".to_owned()),
    }
}

#[tauri::command]
pub async fn db_read_original_file(
    app: tauri::AppHandle,
    book_id: String,
    ext: String,
) -> Result<Response, String> {
    let dir = originals_root(&app)?;
    let bytes = tauri::async_runtime::spawn_blocking(move || {
        read_original_file_at(&dir, &book_id, &ext)
    })
    .await
    .map_err(|_| "无法读取原文件。".to_owned())??;
    Ok(Response::new(bytes))
}

pub(crate) fn originals_dir_from_conn(conn: &Connection) -> Option<PathBuf> {
    let db_path = conn.path()?;
    if db_path.is_empty() {
        return None;
    }
    let parent = Path::new(db_path).parent()?;
    if parent.as_os_str().is_empty() {
        return None;
    }
    Some(parent.join("Originals"))
}

pub(crate) fn original_pdf_path(originals_dir: &Path, book_id: &str) -> Option<PathBuf> {
    if !crate::book_id::valid_book_id(book_id) {
        return None;
    }
    Some(originals_dir.join(format!("{book_id}.pdf")))
}

pub(crate) fn write_original_pdf_file(
    originals_dir: &Path,
    book_id: &str,
    pdf: &[u8],
) -> Result<(), String> {
    let path = original_pdf_path(originals_dir, book_id)
        .ok_or_else(|| "无法打开 PDF 原文件。".to_owned())?;
    if pdf.is_empty() {
        return Err("无法打开 PDF 原文件。".to_owned());
    }
    std::fs::create_dir_all(originals_dir).map_err(|_| "无法打开 PDF 原文件。".to_owned())?;
    let mut temp = tempfile::NamedTempFile::new_in(originals_dir)
        .map_err(|_| "无法打开 PDF 原文件。".to_owned())?;
    temp.write_all(pdf)
        .map_err(|_| "无法打开 PDF 原文件。".to_owned())?;
    temp.persist(&path)
        .map_err(|_| "无法打开 PDF 原文件。".to_owned())?;
    Ok(())
}

pub(crate) fn read_original_pdf_file(
    originals_dir: &Path,
    book_id: &str,
) -> Result<Option<Vec<u8>>, String> {
    let Some(path) = original_pdf_path(originals_dir, book_id) else {
        return Ok(None);
    };
    match std::fs::read(&path) {
        Ok(bytes) if !bytes.is_empty() => Ok(Some(bytes)),
        Ok(_) => Ok(None),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(_) => Err("无法打开 PDF 原文件。".to_owned()),
    }
}

pub(crate) fn list_original_pdf_book_ids(originals_dir: &Path) -> BTreeSet<String> {
    let mut ids = BTreeSet::new();
    let Ok(entries) = std::fs::read_dir(originals_dir) else {
        return ids;
    };
    for entry in entries.flatten() {
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        let Some(book_id) = name.strip_suffix(".pdf") else {
            continue;
        };
        if crate::book_id::valid_book_id(book_id) && entry.path().is_file() {
            ids.insert(book_id.to_owned());
        }
    }
    ids
}

pub(crate) fn original_pdf_file_size(originals_dir: &Path, book_id: &str) -> Option<u64> {
    let path = original_pdf_path(originals_dir, book_id)?;
    let meta = std::fs::metadata(path).ok()?;
    (meta.is_file() && meta.len() > 0).then_some(meta.len())
}

pub(crate) fn read_original_pdf_file_chunk(
    originals_dir: &Path,
    book_id: &str,
    offset: u64,
    length: usize,
) -> Result<Option<Vec<u8>>, String> {
    let Some(path) = original_pdf_path(originals_dir, book_id) else {
        return Ok(None);
    };
    let mut file = match std::fs::File::open(&path) {
        Ok(file) => file,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(err.to_string()),
    };
    if length == 0 {
        return Ok(Some(Vec::new()));
    }
    file.seek(SeekFrom::Start(offset))
        .map_err(|err| err.to_string())?;
    let mut buf = vec![0u8; length];
    let mut filled = 0;
    while filled < length {
        let n = file.read(&mut buf[filled..]).map_err(|err| err.to_string())?;
        if n == 0 {
            break;
        }
        filled += n;
    }
    buf.truncate(filled);
    Ok(Some(buf))
}

pub(super) fn remove_original_files_in_dir(dir: &Path, book_id: &str) {
    if !crate::book_id::valid_book_id(book_id) {
        return;
    }
    let Ok(read) = std::fs::read_dir(dir) else {
        return;
    };
    let prefix = format!("{book_id}.");
    for entry in read.flatten() {
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        if name.starts_with(&prefix) {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

pub(super) fn remove_original_files(app: &tauri::AppHandle, book_id: &str) {
    let Ok(dir) = originals_root(app) else {
        return;
    };
    remove_original_files_in_dir(&dir, book_id);
}

/// Save a PDF book's original bytes as a standalone file (`Originals/<book_id>.pdf`)
/// instead of storing multi-megabyte BLOBs inside SQLite.
#[tauri::command]
pub async fn db_save_original_pdf(
    app: tauri::AppHandle,
    request: Request<'_>,
) -> Result<(), String> {
    let book_id = request
        .headers()
        .get("x-plip-book-id")
        .and_then(|header| header.to_str().ok())
        .ok_or_else(|| "无法打开 PDF 原文件。".to_owned())?
        .to_owned();
    if !crate::book_id::valid_book_id(&book_id) {
        return Err("无法打开 PDF 原文件。".into());
    }
    let pdf: Vec<u8> = match request.body() {
        InvokeBody::Raw(bytes) => bytes.clone(),
        // Android's postMessage bridge serializes the ArrayBuffer as a JSON array.
        InvokeBody::Json(value) => Vec::<u8>::deserialize(value).map_err(|_| "无法打开 PDF 原文件。")?,
    };
    if pdf.is_empty() {
        return Err("无法打开 PDF 原文件。".into());
    }
    let check_id = book_id.clone();
    let is_pdf_book: bool = read_database(&app, move |conn| {
        conn.query_row(
            "SELECT
               EXISTS (SELECT 1 FROM books WHERE id = ?1 AND json_extract(data, '$.format') = 'pdf')
               OR EXISTS (SELECT 1 FROM pending_book_imports WHERE book_id = ?1 AND json_extract(data, '$.format') = 'pdf')",
            params![check_id],
            |row| row.get(0),
        )
    })
    .await?;
    if !is_pdf_book {
        return Err("无法打开 PDF 原文件。".into());
    }
    let dir = originals_root(&app)?;
    let write_id = book_id.clone();
    tauri::async_runtime::spawn_blocking(move || write_original_pdf_file(&dir, &write_id, &pdf))
        .await
        .map_err(|_| "无法打开 PDF 原文件。".to_owned())??;
    Ok(())
}

/// Read a book's original PDF from `Originals/<book_id>.pdf`, with transparent
/// fallback & lazy migration for any legacy row left in SQLite `original_pdfs`.
#[tauri::command]
pub async fn db_get_original_pdf(
    app: tauri::AppHandle,
    book_id: String,
) -> Result<Response, String> {
    if !crate::book_id::valid_book_id(&book_id) {
        return Ok(Response::new(Vec::new()));
    }
    let dir = originals_root(&app)?;
    let disk_dir = dir.clone();
    let disk_id = book_id.clone();
    if let Some(bytes) = tauri::async_runtime::spawn_blocking(move || {
        read_original_pdf_file(&disk_dir, &disk_id)
    })
    .await
    .map_err(|_| "无法打开 PDF 原文件。".to_owned())??
    {
        return Ok(Response::new(bytes));
    }

    let legacy_id = book_id.clone();
    let legacy: Option<Vec<u8>> = read_database(&app, move |conn| {
        conn.query_row(
            "SELECT data FROM original_pdfs WHERE book_id = ?1",
            params![legacy_id],
            |row| row.get(0),
        )
        .optional()
    })
    .await?;
    if let Some(bytes) = legacy {
        if !bytes.is_empty() {
            let migrate_bytes = bytes.clone();
            let migrate_id = book_id.clone();
            let migrate_app = app.clone();
            tauri::async_runtime::spawn(async move {
                let wrote = tauri::async_runtime::spawn_blocking(move || {
                    write_original_pdf_file(&dir, &migrate_id, &migrate_bytes)
                })
                .await
                .is_ok_and(|res| res.is_ok());
                if wrote {
                    let _ = with_db(&migrate_app, move |conn| {
                        let _ = conn.execute(
                            "DELETE FROM original_pdfs WHERE book_id = ?1",
                            params![book_id],
                        );
                        Ok(())
                    })
                    .await;
                }
            });
        }
        return Ok(Response::new(bytes));
    }
    Ok(Response::new(Vec::new()))
}

/// The SHA-256 digest of a book's original PDF. Reads directly from
/// `Originals/<book_id>.pdf` in streaming chunks, falling back to legacy SQLite
/// `original_pdfs` only if the file has not yet been migrated.
pub(crate) fn original_pdf_digest(conn: &Connection, book_id: &str) -> Result<Option<String>, String> {
    if !crate::book_id::valid_book_id(book_id) {
        return Ok(None);
    }
    if let Some(dir) = originals_dir_from_conn(conn) {
        if let Some(path) = original_pdf_path(&dir, book_id) {
            if path.is_file() {
                let mut file = std::fs::File::open(&path).map_err(|e| e.to_string())?;
                let mut hasher = Sha256::new();
                let mut buf = vec![0u8; 1024 * 1024];
                let mut total = 0usize;
                loop {
                    let n = file.read(&mut buf).map_err(|e| e.to_string())?;
                    if n == 0 {
                        break;
                    }
                    total += n;
                    hasher.update(&buf[..n]);
                }
                if total == 0 {
                    return Ok(None);
                }
                return Ok(Some(format!("{:x}", hasher.finalize())));
            }
        }
    }
    let size = original_pdf_size(conn, book_id)?;
    let Some(size) = size else {
        return Ok(None);
    };
    if size == 0 {
        return Ok(None);
    }
    let mut hasher = Sha256::new();
    let mut offset = 0u64;
    while offset < size {
        let chunk = read_original_pdf_chunk(conn, book_id, offset as usize, PDF_CHUNK_BYTES)?
            .ok_or_else(|| "cloudDatabase".to_owned())?;
        if chunk.is_empty() {
            break;
        }
        hasher.update(&chunk);
        offset += chunk.len() as u64;
    }
    Ok(Some(format!("{:x}", hasher.finalize())))
}

/// How many bytes of an original PDF are read at once.
pub(super) const PDF_CHUNK_BYTES: usize = 4 * 1024 * 1024;

/// Read a chunk of a book's original PDF (disk-first, with legacy SQLite fallback).
pub(crate) fn read_original_pdf_chunk(
    conn: &Connection,
    book_id: &str,
    offset: usize,
    length: usize,
) -> Result<Option<Vec<u8>>, String> {
    if !crate::book_id::valid_book_id(book_id) {
        return Ok(None);
    }
    if let Some(dir) = originals_dir_from_conn(conn) {
        if let Some(chunk) = read_original_pdf_file_chunk(&dir, book_id, offset as u64, length)? {
            return Ok(Some(chunk));
        }
    }
    if length == 0 {
        return Ok(Some(Vec::new()));
    }
    // SQLite counts from one, so the first byte of the blob is at 1.
    let chunk: Option<Vec<u8>> = conn
        .query_row(
            "SELECT substr(data, ?2, ?3) FROM original_pdfs WHERE book_id = ?1",
            params![book_id, offset as i64 + 1, length as i64],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    Ok(chunk)
}

/// The size in bytes of a book's original PDF, when it has one.
pub(crate) fn original_pdf_size(conn: &Connection, book_id: &str) -> Result<Option<u64>, String> {
    if let Some(dir) = originals_dir_from_conn(conn) {
        if let Some(size) = original_pdf_file_size(&dir, book_id) {
            return Ok(Some(size));
        }
    }
    let size: Option<i64> = conn
        .query_row(
            "SELECT length(data) FROM original_pdfs WHERE book_id = ?1",
            params![book_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    Ok(size.map(|value| value.max(0) as u64))
}

/// Verify that `book_id` is a valid PDF book (published or pending import) before
/// saving an incoming cloud PDF to disk.
pub(crate) fn is_known_pdf_book(conn: &Connection, book_id: &str) -> rusqlite::Result<bool> {
    conn.query_row(
        "SELECT
           EXISTS (SELECT 1 FROM books WHERE id = ?1 AND json_extract(data, '$.format') = 'pdf')
           OR EXISTS (SELECT 1 FROM pending_book_imports WHERE book_id = ?1 AND json_extract(data, '$.format') = 'pdf')",
        params![book_id],
        |row| row.get(0),
    )
}
