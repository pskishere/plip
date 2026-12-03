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
#[cfg(target_os = "macos")]
const MODEL_URL: &str =
    "https://huggingface.co/tencent/Hy-MT3-1.8B-GGUF/resolve/main/Hy-MT3-1.8B-Q4_K_M.gguf";
#[cfg(any(target_os = "windows", target_os = "android"))]
const MODEL_URL: &str =
    "https://huggingface.co/tencent/Hy-MT3-1.8B-GGUF/resolve/02969629feae5b30a9c084179517a5de188f8862/Hy-MT3-1.8B-Q4_K_M.gguf";
#[cfg(any(target_os = "windows", target_os = "android"))]
const MODEL_SIZE: u64 = 1_348_432_160;
#[cfg(any(target_os = "windows", target_os = "android"))]
const MODEL_SHA256: &str = "bae6e591103654ff43ef0de7d1492f6e6df1f955505f6bb2cc52e86fc399a942";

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

#[cfg(any(
    target_os = "ios",
    target_os = "android",
    target_os = "windows",
    all(test, target_os = "macos")
))]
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

#[cfg(all(
    test,
    any(
        target_os = "macos",
        target_os = "ios",
        target_os = "windows",
        target_os = "android"
    )
))]
mod tests {
    use super::*;

    #[test]
    fn removal_clears_only_the_managed_model_and_partial_downloads() {
        let root = tempfile::tempdir().unwrap();
        let models = root.path().join("models");
        std::fs::create_dir(&models).unwrap();
        let model = models.join(MODEL_FILE_NAME);
        let partial = model.with_extension("part");
        let resume = model.with_extension("part.resume");
        let ios_partial = models.join(format!("{MODEL_DOWNLOAD_PREFIX}123AbC"));
        let legacy_ios_partial = models.join(".tmp123AbC");
        let other_model = models.join("other.gguf");
        let translation_db = root.path().join("translations.sqlite");
        std::fs::write(&legacy_ios_partial, b"partial").unwrap();
        assert!(model_is_removable(&model));
        for file in [
            &model,
            &partial,
            &resume,
            &ios_partial,
            &other_model,
            &translation_db,
        ] {
            std::fs::write(file, b"test fixture").unwrap();
        }

        remove_model_files(&model).unwrap();
        remove_model_files(&model).unwrap();

        assert!(!model_is_removable(&model));
        for file in [&model, &partial, &resume, &ios_partial, &legacy_ios_partial] {
            assert!(!file.exists());
        }
        for file in [&other_model, &translation_db] {
            assert_eq!(std::fs::read(file).unwrap(), b"test fixture");
        }
    }

    #[test]
    fn downloads_are_published_only_after_size_and_checksum_validation() {
        use sha2::{Digest, Sha256};

        let directory = tempfile::tempdir().unwrap();
        let model = directory.path().join(MODEL_FILE_NAME);
        let staged = model.with_extension("part");
        let payload = b"GGUF fixture";
        let checksum = format!("{:x}", Sha256::digest(payload));
        std::fs::write(&model, b"previous model").unwrap();

        std::fs::write(&staged, b"short").unwrap();
        assert!(
            validate_and_install_model(&staged, &model, payload.len() as u64, &checksum).is_err()
        );
        assert!(!staged.exists());

        std::fs::write(&staged, vec![0; payload.len()]).unwrap();
        assert!(
            validate_and_install_model(&staged, &model, payload.len() as u64, &checksum).is_err()
        );
        assert!(!staged.exists());
        assert_eq!(std::fs::read(&model).unwrap(), b"previous model");

        std::fs::write(&staged, payload).unwrap();
        validate_and_install_model(&staged, &model, payload.len() as u64, &checksum).unwrap();
        assert!(!staged.exists());
        assert_eq!(std::fs::read(&model).unwrap(), payload);
    }
}

#[cfg(any(
    target_os = "macos",
    target_os = "ios",
    target_os = "windows",
    target_os = "android"
))]
fn build_hy_mt_prompt(text: &str, target_language: &str) -> String {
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
mod desktop_impl {
    #[cfg(target_os = "windows")]
    use super::windows_runtime;
    use super::{
        build_hy_mt_prompt, model_is_removable, remove_model_files, InstallGuard, LocalMtProgress,
        LocalMtStatus, MODEL_BUSY, MODEL_DISPLAY_NAME, MODEL_FILE_NAME, MODEL_URL,
    };
    #[cfg(target_os = "windows")]
    use super::{validate_and_install_model, MODEL_SHA256, MODEL_SIZE};
    use serde::Deserialize;
    use std::io::Write;
    #[cfg(target_os = "macos")]
    use std::net::TcpListener;
    use std::path::{Path, PathBuf};
    use std::process::{Child, Command, Stdio};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex};
    use std::time::Duration;
    use tauri::{AppHandle, Emitter, Manager};

    #[cfg(target_os = "macos")]
    fn runtime_url() -> &'static str {
        #[cfg(target_arch = "aarch64")]
        {
            "https://github.com/ggml-org/llama.cpp/releases/download/b12894/llama-b12894-bin-macos-arm64.tar.gz"
        }
        #[cfg(not(target_arch = "aarch64"))]
        {
            "https://github.com/ggml-org/llama.cpp/releases/download/b12894/llama-b12894-bin-macos-x64.tar.gz"
        }
    }

    #[derive(Clone)]
    struct ServerEndpoint {
        port: u16,
        #[cfg(target_os = "windows")]
        api_key: String,
    }

    struct RunningServer {
        child: Child,
        endpoint: ServerEndpoint,
        #[cfg(target_os = "windows")]
        _job: std::os::windows::io::OwnedHandle,
    }

    pub struct LocalMtState {
        server: Arc<Mutex<Option<RunningServer>>>,
        start_lock: Arc<tokio::sync::Mutex<()>>,
        model_access: tokio::sync::RwLock<()>,
        installing: AtomicBool,
        progress: Mutex<Option<LocalMtProgress>>,
    }

    impl Default for LocalMtState {
        fn default() -> Self {
            Self {
                server: Arc::new(Mutex::new(None)),
                start_lock: Arc::new(tokio::sync::Mutex::new(())),
                model_access: tokio::sync::RwLock::new(()),
                installing: AtomicBool::new(false),
                progress: Mutex::new(None),
            }
        }
    }

    impl LocalMtState {
        pub fn shutdown(&self) {
            if let Ok(mut guard) = self.server.lock() {
                if let Some(mut srv) = guard.take() {
                    let _ = srv.child.kill();
                    let _ = srv.child.wait();
                }
            }
        }
    }

    fn base_dir(app: &AppHandle) -> Result<PathBuf, String> {
        Ok(app
            .path()
            .app_data_dir()
            .map_err(|e| format!("无法获取应用目录: {e}"))?
            .join("local-mt"))
    }

    fn model_path(base: &Path) -> PathBuf {
        base.join("models").join(MODEL_FILE_NAME)
    }

    #[cfg(target_os = "macos")]
    fn find_llama_server(base: &Path) -> Option<PathBuf> {
        let candidates = [
            base.join("runtime/llama-server"),
            base.join("runtime/bin/llama-server"),
            base.join("runtime/build/bin/llama-server"),
            PathBuf::from("/opt/homebrew/bin/llama-server"),
            PathBuf::from("/usr/local/bin/llama-server"),
        ];
        for cand in candidates {
            if cand.is_file() {
                return Some(cand);
            }
        }
        None
    }

    #[cfg(target_os = "windows")]
    use super::windows_runtime::find_llama_server;

    fn is_model_ready(base: &Path) -> bool {
        std::fs::metadata(model_path(base)).is_ok_and(|metadata| {
            #[cfg(target_os = "windows")]
            let valid_size = metadata.len() == MODEL_SIZE;
            #[cfg(target_os = "macos")]
            let valid_size = metadata.len() > 100 * 1024 * 1024;
            metadata.is_file() && valid_size
        })
    }

    fn emit_progress(app: &AppHandle, stage: &str, progress: f32, message: &str) {
        let payload = LocalMtProgress {
            stage: stage.to_string(),
            progress: progress.clamp(0.0, 1.0),
            message: message.to_string(),
        };
        let state = app.state::<LocalMtState>();
        if let Ok(mut progress) = state.progress.lock() {
            *progress = Some(payload.clone());
        }
        let _ = app.emit("local-mt-download-progress", payload);
    }

    async fn download_file(
        client: &reqwest::Client,
        app: &AppHandle,
        url: &str,
        dest: &Path,
        stage: &str,
        base_pct: f32,
        span_pct: f32,
        label: &str,
    ) -> Result<(), String> {
        if let Some(parent) = dest.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let mut resp = client
            .get(url)
            .send()
            .await
            .map_err(|e| format!("下载 {label} 失败: {e}"))?;
        if !resp.status().is_success() {
            return Err(format!("下载 {label} 失败 (HTTP {})", resp.status()));
        }
        let total = resp.content_length().unwrap_or(0);
        let mut file = std::fs::File::create(dest).map_err(|e| e.to_string())?;
        let mut downloaded: u64 = 0;
        let mut last_emit: u64 = 0;

        emit_progress(app, stage, base_pct, &format!("正在下载 {label}…"));
        while let Some(chunk) = resp
            .chunk()
            .await
            .map_err(|e| format!("读取 {label} 数据流失败: {e}"))?
        {
            file.write_all(&chunk).map_err(|e| e.to_string())?;
            downloaded += chunk.len() as u64;
            if downloaded - last_emit >= 2 * 1024 * 1024 || (total > 0 && downloaded >= total) {
                last_emit = downloaded;
                let frac = if total > 0 {
                    (downloaded as f32 / total as f32).clamp(0.0, 1.0)
                } else {
                    0.5
                };
                let mb = downloaded as f32 / (1024.0 * 1024.0);
                let msg = if total > 0 {
                    format!(
                        "正在下载 {label} ({:.0} / {:.0} MB)…",
                        mb,
                        total as f32 / (1024.0 * 1024.0)
                    )
                } else {
                    format!("正在下载 {label} ({:.0} MB)…", mb)
                };
                emit_progress(app, stage, base_pct + span_pct * frac, &msg);
            }
        }
        file.flush().map_err(|e| e.to_string())?;
        drop(file);
        Ok(())
    }

    #[cfg(target_os = "macos")]
    async fn install_macos_runtime(
        client: &reqwest::Client,
        app: &AppHandle,
        base: &Path,
    ) -> Result<(), String> {
        let archive = base.join("llama-runtime.part");
        download_file(
            client,
            app,
            runtime_url(),
            &archive,
            "runtime",
            0.0,
            0.06,
            "llama.cpp Metal 推理引擎",
        )
        .await?;
        emit_progress(app, "runtime", 0.07, "正在解压推理引擎…");
        let runtime_dir = base.join("runtime");
        tauri::async_runtime::spawn_blocking(move || {
            let _ = std::fs::remove_dir_all(&runtime_dir);
            std::fs::create_dir_all(&runtime_dir).map_err(|e| e.to_string())?;
            let out = Command::new("/usr/bin/tar")
                .arg("-xzf")
                .arg(&archive)
                .arg("-C")
                .arg(&runtime_dir)
                .arg("--strip-components=1")
                .output()
                .map_err(|e| format!("解压 llama.cpp 失败: {e}"))?;
            let _ = std::fs::remove_file(&archive);
            if !out.status.success() {
                return Err(format!(
                    "解压 llama.cpp 失败: {}",
                    String::from_utf8_lossy(&out.stderr)
                ));
            }
            Ok(())
        })
        .await
        .map_err(|e| e.to_string())?
    }

    #[cfg(target_os = "windows")]
    async fn install_windows_runtime(
        client: &reqwest::Client,
        app: &AppHandle,
        base: &Path,
    ) -> Result<(), String> {
        let (url, sha256) = windows_runtime::asset();
        let archive = base.join("llama-runtime.part");
        download_file(
            client,
            app,
            url,
            &archive,
            "runtime",
            0.0,
            0.06,
            "llama.cpp CPU 推理引擎",
        )
        .await?;
        emit_progress(app, "runtime", 0.07, "正在校验并解压推理引擎…");
        let base = base.to_path_buf();
        tauri::async_runtime::spawn_blocking(move || {
            let result = windows_runtime::install_archive(&archive, &base, sha256);
            let _ = std::fs::remove_file(archive);
            result
        })
        .await
        .map_err(|error| error.to_string())?
    }

    pub fn status(app: &AppHandle, state: &LocalMtState) -> LocalMtStatus {
        let base = match base_dir(app) {
            Ok(b) => b,
            Err(e) => {
                return LocalMtStatus {
                    supported: true,
                    ready: false,
                    installing: false,
                    runtime_ready: false,
                    model_ready: false,
                    removable: false,
                    model_name: MODEL_DISPLAY_NAME.to_string(),
                    message: e,
                    progress: None,
                };
            }
        };
        let runtime_ready = find_llama_server(&base).is_some();
        let model_ready = is_model_ready(&base);
        let removable = model_is_removable(&model_path(&base));
        let installing = state.installing.load(Ordering::Acquire);
        let ready = runtime_ready && model_ready;
        let message = if installing {
            "正在下载混元 Hy-MT3-1.8B 本地翻译模型…"
        } else if ready {
            "混元 Hy-MT3-1.8B 本地翻译已就绪"
        } else {
            "需下载混元 Hy-MT3-1.8B 离线模型（约 1.26 GB）"
        };
        LocalMtStatus {
            supported: true,
            ready,
            installing,
            runtime_ready,
            model_ready,
            removable,
            model_name: MODEL_DISPLAY_NAME.to_string(),
            message: message.to_string(),
            progress: state
                .progress
                .lock()
                .ok()
                .and_then(|progress| progress.clone()),
        }
    }

    pub async fn install(
        app: AppHandle,
        state: tauri::State<'_, LocalMtState>,
    ) -> Result<LocalMtStatus, String> {
        let _operation = state
            .model_access
            .try_write()
            .map_err(|_| MODEL_BUSY.to_string())?;
        state.installing.store(true, Ordering::Release);
        let installing = InstallGuard(&state.installing);
        emit_progress(&app, "prepare", 0.0, "正在准备下载混元翻译模型…");

        let result: Result<(), String> = async {
            let base = base_dir(&app)?;
            std::fs::create_dir_all(base.join("runtime")).map_err(|e| e.to_string())?;
            std::fs::create_dir_all(base.join("models")).map_err(|e| e.to_string())?;

            let client = reqwest::Client::builder()
                .user_agent("Plip-LocalMT/1.0")
                .build()
                .map_err(|e| format!("创建网络客户端失败: {e}"))?;

            if find_llama_server(&base).is_none() {
                #[cfg(target_os = "macos")]
                install_macos_runtime(&client, &app, &base).await?;
                #[cfg(target_os = "windows")]
                install_windows_runtime(&client, &app, &base).await?;
            }

            if !is_model_ready(&base) {
                let mpath = model_path(&base);
                let staged = mpath.with_extension("part");
                download_file(
                    &client,
                    &app,
                    MODEL_URL,
                    &staged,
                    "model",
                    0.08,
                    0.91,
                    "腾讯混元 Hy-MT3-1.8B (Q4_K_M)",
                )
                .await?;
                #[cfg(target_os = "macos")]
                std::fs::rename(&staged, &mpath).map_err(|error| error.to_string())?;
                #[cfg(target_os = "windows")]
                {
                    emit_progress(&app, "verify", 0.99, "正在校验混元翻译模型…");
                    tauri::async_runtime::spawn_blocking(move || {
                        validate_and_install_model(&staged, &mpath, MODEL_SIZE, MODEL_SHA256)
                    })
                    .await
                    .map_err(|error| error.to_string())??;
                }
            }

            state.shutdown();
            Ok(())
        }
        .await;

        drop(installing);
        if let Err(error) = result {
            emit_progress(&app, "error", 0.0, &error);
            return Err(error);
        }
        emit_progress(&app, "done", 1.0, "混元 Hy-MT3-1.8B 本地翻译模型安装完成");
        Ok(status(&app, &state))
    }

    pub async fn remove(
        app: AppHandle,
        state: tauri::State<'_, LocalMtState>,
    ) -> Result<LocalMtStatus, String> {
        let _operation = state
            .model_access
            .try_write()
            .map_err(|_| MODEL_BUSY.to_string())?;
        let path = model_path(&base_dir(&app)?);
        state.shutdown();
        remove_model_files(&path)?;
        if let Ok(mut progress) = state.progress.lock() {
            *progress = None;
        }
        Ok(status(&app, &state))
    }

    #[cfg(target_os = "macos")]
    fn pick_free_port() -> Result<u16, String> {
        let listener =
            TcpListener::bind("127.0.0.1:0").map_err(|e| format!("无法分配本地端口: {e}"))?;
        let port = listener
            .local_addr()
            .map_err(|e| format!("无法读取本地端口: {e}"))?
            .port();
        drop(listener);
        Ok(port)
    }

    fn loopback_client() -> Result<reqwest::Client, String> {
        let builder = reqwest::Client::builder().no_proxy();
        #[cfg(target_os = "windows")]
        let builder = builder.redirect(reqwest::redirect::Policy::none());
        builder
            .connect_timeout(Duration::from_secs(5))
            .timeout(Duration::from_secs(90))
            .build()
            .map_err(|e| format!("创建本地推理客户端失败: {e}"))
    }

    async fn ensure_server_endpoint(
        base: &Path,
        state: &LocalMtState,
    ) -> Result<ServerEndpoint, String> {
        let _start_guard = state.start_lock.lock().await;
        {
            let mut guard = state.server.lock().map_err(|e| e.to_string())?;
            if let Some(srv) = guard.as_mut() {
                if matches!(srv.child.try_wait(), Ok(None)) {
                    return Ok(srv.endpoint.clone());
                }
                *guard = None;
            }
        }

        let bin = find_llama_server(base)
            .ok_or_else(|| "尚未安装本地推理引擎，请先下载混元翻译模型".to_string())?;
        let mpath = model_path(base);
        if !is_model_ready(base) {
            return Err("尚未下载混元 Hy-MT3-1.8B 模型".to_string());
        }

        let mut cmd = Command::new(&bin);
        if let Some(parent) = bin.parent() {
            cmd.current_dir(parent);
        }
        let gpu_layers = if cfg!(target_os = "windows") {
            "0"
        } else {
            "99"
        };
        cmd.arg("--model")
            .arg(&mpath)
            .args([
                "--host",
                "127.0.0.1",
                "--ctx-size",
                "4096",
                "--parallel",
                "1",
                "--n-gpu-layers",
                gpu_layers,
                "--no-webui",
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::null());

        #[cfg(target_os = "windows")]
        {
            let (child, port, api_key, job) = windows_runtime::start_server(cmd).await?;
            let endpoint = ServerEndpoint { port, api_key };
            let mut guard = state.server.lock().map_err(|error| error.to_string())?;
            *guard = Some(RunningServer {
                child,
                endpoint: endpoint.clone(),
                _job: job,
            });
            Ok(endpoint)
        }
        #[cfg(target_os = "macos")]
        start_macos_server(cmd, state).await
    }

    #[cfg(target_os = "macos")]
    async fn start_macos_server(
        mut cmd: Command,
        state: &LocalMtState,
    ) -> Result<ServerEndpoint, String> {
        let port = pick_free_port()?;
        let child = cmd
            .args(["--port", &port.to_string()])
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("启动混元本地翻译引擎失败: {e}"))?;
        {
            let mut guard = state.server.lock().map_err(|e| e.to_string())?;
            *guard = Some(RunningServer {
                child,
                endpoint: ServerEndpoint { port },
            });
        }

        let client = loopback_client()?;
        let health_url = format!("http://127.0.0.1:{port}/health");
        for _ in 0..160 {
            tokio::time::sleep(Duration::from_millis(150)).await;
            {
                let mut guard = state.server.lock().map_err(|e| e.to_string())?;
                if let Some(srv) = guard.as_mut() {
                    if let Ok(Some(exit)) = srv.child.try_wait() {
                        *guard = None;
                        return Err(format!("混元本地翻译引擎启动异常退出 ({exit})"));
                    }
                }
            }
            if let Ok(resp) = client.get(&health_url).send().await {
                if resp.status().is_success() {
                    return Ok(ServerEndpoint { port });
                }
            }
        }

        state.shutdown();
        Err("等待混元本地翻译引擎就绪超时".to_string())
    }

    #[derive(Deserialize)]
    struct ChatCompletionResp {
        choices: Vec<ChatChoice>,
    }

    #[derive(Deserialize)]
    struct ChatChoice {
        message: ChatMessage,
    }

    #[derive(Deserialize)]
    struct ChatMessage {
        content: Option<String>,
    }

    pub async fn translate(
        app: AppHandle,
        state: tauri::State<'_, LocalMtState>,
        texts: Vec<String>,
        target_language: String,
    ) -> Result<Vec<String>, String> {
        if texts.is_empty() {
            return Ok(Vec::new());
        }
        let _operation = state
            .model_access
            .try_read()
            .map_err(|_| MODEL_BUSY.to_string())?;
        let base = base_dir(&app)?;
        let endpoint = ensure_server_endpoint(&base, &state).await?;
        let client = loopback_client()?;
        let url = format!("http://127.0.0.1:{}/v1/chat/completions", endpoint.port);

        let mut results = Vec::with_capacity(texts.len());
        for text in texts {
            let clean = text.trim();
            if clean.is_empty() {
                results.push(String::new());
                continue;
            }
            let prompt = build_hy_mt_prompt(clean, &target_language);
            let body = serde_json::json!({
                "model": MODEL_DISPLAY_NAME,
                "messages": [{ "role": "user", "content": prompt }],
                "temperature": 0.4,
                "top_p": 0.6,
                "top_k": 20,
                "repeat_penalty": 1.05,
                "max_tokens": 2048
            });
            let request = client.post(&url);
            #[cfg(target_os = "windows")]
            let request = request.bearer_auth(&endpoint.api_key);
            let resp = request
                .json(&body)
                .send()
                .await
                .map_err(|e| format!("混元本地翻译请求失败: {e}"))?;
            if !resp.status().is_success() {
                let code = resp.status();
                let err_txt = resp.text().await.unwrap_or_default();
                return Err(format!("混元本地翻译失败 (HTTP {code}): {err_txt}"));
            }
            let parsed: ChatCompletionResp = resp
                .json()
                .await
                .map_err(|e| format!("解析混元翻译响应失败: {e}"))?;
            let content = parsed
                .choices
                .into_iter()
                .next()
                .and_then(|c| c.message.content)
                .unwrap_or_default()
                .trim()
                .to_string();
            if content.is_empty() {
                return Err("混元本地翻译返回空结果".to_string());
            }
            results.push(content);
        }
        Ok(results)
    }
}

#[cfg(target_os = "ios")]
#[path = "local_mt_ios.rs"]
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
    ) -> Result<Vec<String>, String> {
        Err("当前平台暂不支持混元本地翻译模型".to_string())
    }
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
#[path = "local_mt_android.rs"]
mod android_impl;
#[cfg(target_os = "windows")]
#[path = "local_mt_windows.rs"]
mod windows_runtime;
#[cfg(target_os = "android")]
use android_impl as platform;
pub use platform::LocalMtState;

#[cfg(target_os = "ios")]
pub(crate) use ios_impl::resume_ios_download;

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
) -> Result<Vec<String>, String> {
    platform::translate(app, state, texts, target_language).await
}
