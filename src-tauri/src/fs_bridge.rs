use base64::Engine;
use std::collections::HashMap;
use std::sync::OnceLock;
use tauri::ipc::Response;
use tauri_plugin_fs::FilePath;

pub(crate) fn supported_book_name(name: &str) -> bool {
    static FORMATS: OnceLock<HashMap<&'static str, Vec<&'static str>>> = OnceLock::new();
    let formats = FORMATS.get_or_init(|| {
        serde_json::from_str(include_str!("../../src/lib/parsers/book-formats.json"))
            .expect("book format registry must be valid JSON")
    });
    let name = name.to_ascii_lowercase();
    formats.values().flatten().any(|extension| {
        name.strip_suffix(extension).is_some_and(|stem| stem.ends_with('.'))
    })
}

#[tauri::command]
pub async fn read_book_file(path: FilePath) -> Result<Response, String> {
    let path = path.into_path().map_err(|_| "无法读取所选文件。")?;
    tauri::async_runtime::spawn_blocking(move || {
        let name = path.file_name().and_then(|name| name.to_str()).unwrap_or_default();
        if !supported_book_name(name) {
            return Err("暂不支持此文件格式".into());
        }
        let metadata = std::fs::metadata(&path).map_err(|e| format!("读取文件失败 {name}: {e}"))?;
        if !metadata.is_file() {
            return Err("无法读取所选文件。".into());
        }
        std::fs::read(&path).map(Response::new).map_err(|e| format!("读取文件失败 {name}: {e}"))
    }).await.map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn write_text_path(path: FilePath, content: String) -> Result<(), String> {
    let path = path.into_path().map_err(|_| "保存路径无效。".to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        std::fs::write(&path, content.as_bytes()).map_err(|e| format!("保存文件失败: {e}"))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn write_base64_path(path: FilePath, base64_data: String) -> Result<(), String> {
    let path = path.into_path().map_err(|_| "保存路径无效。".to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        let clean = match base64_data.split_once(",") {
            Some((_, b64)) => b64,
            None => &base64_data,
        };
        let decoded = base64::engine::general_purpose::STANDARD
            .decode(clean)
            .map_err(|e| format!("解码图片数据失败: {e}"))?;
        std::fs::write(&path, decoded).map_err(|e| format!("保存图片失败: {e}"))
    })
    .await
    .map_err(|e| e.to_string())?
}
