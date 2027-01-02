use serde::Serialize;
#[cfg(any(
    target_os = "macos",
    target_os = "ios",
    target_os = "windows",
    target_os = "android"
))]
use std::{
    io,
    path::{Path, PathBuf},
    sync::atomic::{AtomicBool, Ordering},
};
use tauri::AppHandle;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalMtStatus {
    pub supported: bool,
    pub ready: bool,
    pub installing: bool,
    pub runtime_ready: bool,
    pub model_ready: bool,
    pub removable: bool,
    pub model_name: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub progress: Option<LocalMtProgress>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalMtProgress {
    pub stage: String,
    pub progress: f32,
    pub message: String,
}

const MODEL_DISPLAY_NAME: &str = "Hy-MT3-1.8B";
#[cfg(any(
    target_os = "macos",
    target_os = "ios",
    target_os = "windows",
    target_os = "android"
))]
const MODEL_FILE_NAME: &str = "Hy-MT3-1.8B-Q4_K_M.gguf";
#[cfg(any(
    target_os = "macos",
    target_os = "ios",
    target_os = "windows",
    target_os = "android"
))]
const MODEL_DOWNLOAD_PREFIX: &str = "Hy-MT3-1.8B-download-";
#[cfg(any(
    target_os = "macos",
    target_os = "ios",
    target_os = "windows",
    target_os = "android"
))]
const MODEL_BUSY: &str = "混元本地翻译正在使用或下载，请稍候";
#[cfg(any(
    target_os = "macos",
    target_os = "ios",
    target_os = "windows",
    target_os = "android"
))]
pub(crate) const LOCAL_MT_CANCELLED: &str = "__PLIP_LOCAL_MT_CANCELLED__";
#[cfg(any(target_os = "macos", target_os = "windows", target_os = "android"))]
#[allow(dead_code)]
const MODEL_SIZE: u64 = crate::model_download::ASSET_HY_MT3_Q4.size;
#[cfg(any(target_os = "macos", target_os = "windows", target_os = "android"))]
#[allow(dead_code)]
const MODEL_SHA256: &str = crate::model_download::ASSET_HY_MT3_Q4.sha256;

#[cfg(any(
    target_os = "macos",
    target_os = "ios",
    target_os = "windows",
    target_os = "android"
))]
struct InstallGuard<'a>(&'a AtomicBool);

#[cfg(any(
    target_os = "macos",
    target_os = "ios",
    target_os = "windows",
    target_os = "android"
))]
impl Drop for InstallGuard<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

#[cfg(any(
    target_os = "macos",
    target_os = "ios",
    target_os = "windows",
    target_os = "android"
))]
fn model_files(model: &Path) -> io::Result<Vec<PathBuf>> {
    let mut files = vec![
        model.with_extension("part"),
        model.with_extension("part.resume"),
    ];
    if let Some(directory) = model.parent() {
        match std::fs::read_dir(directory) {
            Ok(entries) => {
                for entry in entries {
                    let entry = entry?;
                    let name = entry.file_name();
                    // Older iOS downloads used tempfile's default name in this model directory.
                    let is_partial = name.to_str().is_some_and(|name| {
                        name.strip_prefix(MODEL_DOWNLOAD_PREFIX)
                            .or_else(|| name.strip_prefix(".tmp"))
                            .is_some_and(|suffix| {
                                suffix.len() == 6
                                    && suffix.bytes().all(|byte| byte.is_ascii_alphanumeric())
                            })
                    });
                    if is_partial && entry.file_type()?.is_file() {
                        files.push(entry.path());
                    }
                }
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(error),
        }
    }
    files.push(model.to_path_buf());
    Ok(files)
}

#[cfg(any(
    target_os = "macos",
    target_os = "ios",
    target_os = "windows",
    target_os = "android"
))]
fn model_is_removable(model: &Path) -> bool {
    model_files(model).is_ok_and(|files| files.iter().any(|file| file.is_file()))
}

#[cfg(any(
    target_os = "macos",
    target_os = "ios",
    target_os = "windows",
    target_os = "android"
))]
fn remove_model_files(model: &Path) -> Result<(), String> {
    (|| -> io::Result<()> {
        for file in model_files(model)? {
            match std::fs::remove_file(file) {
                Ok(()) => {}
                Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                Err(error) => return Err(error),
            }
        }
        Ok(())
    })()
    .map_err(|error| format!("删除混元翻译模型失败: {error}"))
}

#[cfg(any(target_os = "macos", target_os = "ios", target_os = "android", target_os = "windows"))]
#[allow(dead_code)]
fn validate_and_install_model(
    download: &Path,
    model: &Path,
    size: u64,
    checksum: &str,
) -> Result<(), String> {
    use sha2::{Digest, Sha256};

    let mut file = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(download)
        .map_err(|error| format!("无法读取混元翻译模型: {error}"))?;
    let expected_size = file.metadata().map_err(|error| error.to_string())?.len() == size;
    let valid = if expected_size {
        let mut digest = Sha256::new();
        let read = io::copy(&mut file, &mut digest)
            .map_err(|error| format!("无法校验混元翻译模型: {error}"))?;
        read == size && format!("{:x}", digest.finalize()) == checksum
    } else {
        false
    };
    if !valid {
        drop(file);
        std::fs::remove_file(download)
            .map_err(|error| format!("无法清理校验失败的混元模型: {error}"))?;
        return Err("混元翻译模型校验失败，请重新下载".to_string());
    }
    file.sync_all()
        .map_err(|error| format!("无法保存校验后的混元模型: {error}"))?;
    drop(file);
    std::fs::rename(download, model).map_err(|error| format!("无法安装混元翻译模型: {error}"))
}

#[cfg(any(
    target_os = "macos",
    target_os = "ios",
    target_os = "windows",
    target_os = "android"
))]
fn build_hy_mt_prompt(text: &str, target_language: &str) -> String {
    match target_language {
        "zh-CN-baihua" => {
            return format!(
                "将以下文言文或古文准确流畅地翻译为现代简体白话文，注意只需要输出翻译后的白话正文，不要额外解释或加注：\n\n{text}"
            );
        }
        "zh-TW-baihua" => {
            return format!(
                "將以下文言文或古文準確流暢地翻譯為現代繁體白話文，注意只需要輸出翻譯後的白話正文，不要額外解釋或加註：\n\n{text}"
            );
        }
        _ => {}
    }
    let (chinese_name, english_name) = match target_language {
        "zh-CN" => ("简体中文", "Simplified Chinese"),
        "zh-TW" => ("繁体中文", "Traditional Chinese"),
        "en" => ("英语", "English"),
        "ja" => ("日语", "Japanese"),
        "ko" => ("韩语", "Korean"),
        "fr" => ("法语", "French"),
        "es" => ("西班牙语", "Spanish"),
        "de" => ("德语", "German"),
        _ => ("简体中文", "English"),
    };
    let contains_cjk = text.chars().any(|character| {
        ('\u{4E00}'..='\u{9FFF}').contains(&character)
            || ('\u{3400}'..='\u{4DBF}').contains(&character)
    });
    if matches!(target_language, "zh-CN" | "zh-TW") || contains_cjk {
        format!(
            "将以下文本翻译为{chinese_name}，注意只需要输出翻译后的结果，不要额外解释：\n\n{text}"
        )
    } else {
        format!("Translate the following text into {english_name}. Note that you should only output the translated result without any additional explanation:\n\n{text}")
    }
}


#[cfg(any(target_os = "macos", target_os = "windows"))]
mod desktop_impl;

#[cfg(all(test, any(target_os = "macos", target_os = "windows")))]
mod tests;

#[cfg(target_os = "ios")]
#[path = "../local_mt_ios.rs"]
mod ios_impl;

#[cfg(not(any(
    target_os = "macos",
    target_os = "ios",
    target_os = "windows",
    target_os = "android"
)))]
mod fallback_impl {
    use super::{LocalMtStatus, MODEL_DISPLAY_NAME};
    use tauri::AppHandle;

    #[derive(Default)]
    pub struct LocalMtState;

    impl LocalMtState {
        pub fn shutdown(&self) {}
    }

    pub fn status(_app: &AppHandle, _state: &LocalMtState) -> LocalMtStatus {
        LocalMtStatus {
            supported: false,
            ready: false,
            installing: false,
            runtime_ready: false,
            model_ready: false,
            removable: false,
            model_name: MODEL_DISPLAY_NAME.to_string(),
            message: "当前平台暂不支持混元本地翻译模型".to_string(),
            progress: None,
        }
    }

    pub async fn install(
        _app: AppHandle,
        _state: tauri::State<'_, LocalMtState>,
    ) -> Result<LocalMtStatus, String> {
        Err("当前平台暂不支持混元本地翻译模型".to_string())
    }

    pub async fn remove(
        _app: AppHandle,
        _state: tauri::State<'_, LocalMtState>,
    ) -> Result<LocalMtStatus, String> {
        Err("当前平台暂不支持混元本地翻译模型".to_string())
    }

    pub async fn translate(
        _app: AppHandle,
        _state: tauri::State<'_, LocalMtState>,
        _texts: Vec<String>,
        _target_language: String,
        _request_id: Option<String>,
    ) -> Result<Vec<String>, String> {
        Err("当前平台暂不支持混元本地翻译模型".to_string())
    }

    pub fn cancel(_state: &LocalMtState, _request_id: Option<String>, _unload: bool) {}
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
use desktop_impl as platform;
#[cfg(not(any(
    target_os = "macos",
    target_os = "ios",
    target_os = "windows",
    target_os = "android"
)))]
use fallback_impl as platform;
#[cfg(target_os = "ios")]
use ios_impl as platform;
#[cfg(target_os = "android")]
#[path = "../local_mt_android.rs"]
mod android_impl;
#[cfg(target_os = "windows")]
#[path = "../local_mt_windows.rs"]
mod windows_runtime;
#[cfg(target_os = "android")]
use android_impl as platform;
pub use platform::LocalMtState;

#[cfg(target_os = "ios")]
pub(crate) use ios_impl::resume_ios_download;

#[cfg(target_os = "macos")]
pub(crate) use desktop_impl::cleanup_orphaned_server;


#[tauri::command]
pub fn local_mt_status(app: AppHandle, state: tauri::State<'_, LocalMtState>) -> LocalMtStatus {
    platform::status(&app, &state)
}

#[tauri::command]
pub async fn local_mt_install(
    app: AppHandle,
    state: tauri::State<'_, LocalMtState>,
) -> Result<LocalMtStatus, String> {
    platform::install(app, state).await
}

#[tauri::command]
pub async fn local_mt_remove(
    app: AppHandle,
    state: tauri::State<'_, LocalMtState>,
) -> Result<LocalMtStatus, String> {
    platform::remove(app, state).await
}

#[tauri::command]
pub async fn local_mt_translate(
    app: AppHandle,
    state: tauri::State<'_, LocalMtState>,
    texts: Vec<String>,
    target_language: String,
    request_id: Option<String>,
) -> Result<Vec<String>, String> {
    platform::translate(app, state, texts, target_language, request_id).await
}

#[tauri::command]
pub fn local_mt_cancel(
    state: tauri::State<'_, LocalMtState>,
    request_id: Option<String>,
    unload: Option<bool>,
) {
    platform::cancel(&state, request_id, unload.unwrap_or(false));
}
