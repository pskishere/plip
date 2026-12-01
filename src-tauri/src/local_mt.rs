use serde::Serialize;
use tauri::AppHandle;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalMtStatus {
    pub supported: bool,
    pub ready: bool,
    pub installing: bool,
    pub runtime_ready: bool,
    pub model_ready: bool,
    pub model_name: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalMtProgress {
    pub stage: String,
    pub progress: f32,
    pub message: String,
}

#[cfg(target_os = "macos")]
mod macos_impl {
    use super::{LocalMtProgress, LocalMtStatus};
    use serde::Deserialize;
    use std::io::Write;
    use std::net::TcpListener;
    use std::path::{Path, PathBuf};
    use std::process::{Child, Command, Stdio};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex};
    use std::time::Duration;
    use tauri::{AppHandle, Emitter, Manager};

    const MODEL_FILE_NAME: &str = "Hy-MT3-1.8B-Q4_K_M.gguf";
    const MODEL_DISPLAY_NAME: &str = "Hy-MT3-1.8B";
    const MODEL_URL: &str =
        "https://huggingface.co/tencent/Hy-MT3-1.8B-GGUF/resolve/main/Hy-MT3-1.8B-Q4_K_M.gguf";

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

    struct RunningServer {
        child: Child,
        port: u16,
    }

    pub struct LocalMtState {
        server: Arc<Mutex<Option<RunningServer>>>,
        start_lock: Arc<tokio::sync::Mutex<()>>,
        installing: Arc<AtomicBool>,
    }

    impl Default for LocalMtState {
        fn default() -> Self {
            Self {
                server: Arc::new(Mutex::new(None)),
                start_lock: Arc::new(tokio::sync::Mutex::new(())),
                installing: Arc::new(AtomicBool::new(false)),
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

    fn is_model_ready(base: &Path) -> bool {
        std::fs::metadata(model_path(base))
            .map(|m| m.is_file() && m.len() > 100 * 1024 * 1024)
            .unwrap_or(false)
    }

    fn emit_progress(app: &AppHandle, stage: &str, progress: f32, message: &str) {
        let _ = app.emit(
            "local-mt-download-progress",
            LocalMtProgress {
                stage: stage.to_string(),
                progress: progress.clamp(0.0, 1.0),
                message: message.to_string(),
            },
        );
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
        let tmp = dest.with_extension("part");
        let mut resp = client
            .get(url)
            .send()
            .await
            .map_err(|e| format!("下载 {label} 失败: {e}"))?;
        if !resp.status().is_success() {
            return Err(format!("下载 {label} 失败 (HTTP {})", resp.status()));
        }
        let total = resp.content_length().unwrap_or(0);
        let mut file = std::fs::File::create(&tmp).map_err(|e| e.to_string())?;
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
        std::fs::rename(&tmp, dest).map_err(|e| e.to_string())?;
        Ok(())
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
                    model_name: MODEL_DISPLAY_NAME.to_string(),
                    message: e,
                };
            }
        };
        let runtime_ready = find_llama_server(&base).is_some();
        let model_ready = is_model_ready(&base);
        let installing = state.installing.load(Ordering::SeqCst);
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
            model_name: MODEL_DISPLAY_NAME.to_string(),
            message: message.to_string(),
        }
    }

    pub async fn install(
        app: AppHandle,
        state: tauri::State<'_, LocalMtState>,
    ) -> Result<LocalMtStatus, String> {
        if state
            .installing
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            return Err("混元翻译模型正在下载中，请稍候".to_string());
        }

        let installing_flag = Arc::clone(&state.installing);
        let server_arc = Arc::clone(&state.server);

        let result: Result<(), String> = async {
            let base = base_dir(&app)?;
            std::fs::create_dir_all(base.join("runtime")).map_err(|e| e.to_string())?;
            std::fs::create_dir_all(base.join("models")).map_err(|e| e.to_string())?;

            let client = reqwest::Client::builder()
                .user_agent("Plip-LocalMT/1.0")
                .build()
                .map_err(|e| format!("创建网络客户端失败: {e}"))?;

            if find_llama_server(&base).is_none() {
                let archive = base.join("llama-runtime.tar.gz");
                download_file(
                    &client,
                    &app,
                    runtime_url(),
                    &archive,
                    "runtime",
                    0.0,
                    0.06,
                    "llama.cpp Metal 推理引擎",
                )
                .await?;
                emit_progress(&app, "runtime", 0.07, "正在解压推理引擎…");
                let runtime_dir = base.join("runtime");
                let archive_clone = archive.clone();
                let runtime_clone = runtime_dir.clone();
                tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
                    let _ = std::fs::remove_dir_all(&runtime_clone);
                    std::fs::create_dir_all(&runtime_clone).map_err(|e| e.to_string())?;
                    let out = Command::new("/usr/bin/tar")
                        .args(["-xzf"])
                        .arg(&archive_clone)
                        .arg("-C")
                        .arg(&runtime_clone)
                        .arg("--strip-components=1")
                        .output()
                        .map_err(|e| format!("解压 llama.cpp 失败: {e}"))?;
                    let _ = std::fs::remove_file(&archive_clone);
                    if !out.status.success() {
                        return Err(format!(
                            "解压 llama.cpp 失败: {}",
                            String::from_utf8_lossy(&out.stderr)
                        ));
                    }
                    Ok(())
                })
                .await
                .map_err(|e| e.to_string())??;
            }

            if !is_model_ready(&base) {
                let mpath = model_path(&base);
                download_file(
                    &client,
                    &app,
                    MODEL_URL,
                    &mpath,
                    "model",
                    0.08,
                    0.91,
                    "腾讯混元 Hy-MT3-1.8B (Q4_K_M)",
                )
                .await?;
            }

            if let Ok(mut guard) = server_arc.lock() {
                if let Some(mut srv) = guard.take() {
                    let _ = srv.child.kill();
                    let _ = srv.child.wait();
                }
            }
            emit_progress(&app, "done", 1.0, "混元 Hy-MT3-1.8B 本地翻译模型安装完成");
            Ok(())
        }
        .await;

        installing_flag.store(false, Ordering::SeqCst);
        result?;
        Ok(status(&app, &state))
    }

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
        reqwest::Client::builder()
            .no_proxy()
            .connect_timeout(Duration::from_secs(5))
            .timeout(Duration::from_secs(90))
            .build()
            .map_err(|e| format!("创建本地推理客户端失败: {e}"))
    }

    async fn ensure_server_port(
        base: &Path,
        state: &LocalMtState,
    ) -> Result<u16, String> {
        // Fast path: already running.
        {
            let mut guard = state.server.lock().map_err(|e| e.to_string())?;
            if let Some(srv) = guard.as_mut() {
                if srv.child.try_wait().ok().flatten().is_none() {
                    return Ok(srv.port);
                }
                *guard = None;
            }
        }

        let _start_guard = state.start_lock.lock().await;
        {
            let mut guard = state.server.lock().map_err(|e| e.to_string())?;
            if let Some(srv) = guard.as_mut() {
                if srv.child.try_wait().ok().flatten().is_none() {
                    return Ok(srv.port);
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

        let port = pick_free_port()?;
        let mut cmd = Command::new(&bin);
        if let Some(parent) = bin.parent() {
            cmd.current_dir(parent);
        }
        let child = cmd
            .args([
                "--model",
                &mpath.to_string_lossy(),
                "--host",
                "127.0.0.1",
                "--port",
                &port.to_string(),
                "--ctx-size",
                "4096",
                "--parallel",
                "1",
                "--n-gpu-layers",
                "99",
                "--no-webui",
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("启动混元本地翻译引擎失败: {e}"))?;

        {
            let mut guard = state.server.lock().map_err(|e| e.to_string())?;
            *guard = Some(RunningServer { child, port });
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
                    return Ok(port);
                }
            }
        }

        state.shutdown();
        Err("等待混元本地翻译引擎就绪超时".to_string())
    }

    fn target_lang_zh(code: &str) -> &'static str {
        match code {
            "zh-CN" => "简体中文",
            "zh-TW" => "繁体中文",
            "en" => "英语",
            "ja" => "日语",
            "ko" => "韩语",
            "fr" => "法语",
            "es" => "西班牙语",
            "de" => "德语",
            _ => "简体中文",
        }
    }

    fn target_lang_en(code: &str) -> &'static str {
        match code {
            "zh-CN" => "Simplified Chinese",
            "zh-TW" => "Traditional Chinese",
            "en" => "English",
            "ja" => "Japanese",
            "ko" => "Korean",
            "fr" => "French",
            "es" => "Spanish",
            "de" => "German",
            _ => "English",
        }
    }

    fn contains_cjk(text: &str) -> bool {
        text.chars()
            .any(|c| ('\u{4E00}'..='\u{9FFF}').contains(&c) || ('\u{3400}'..='\u{4DBF}').contains(&c))
    }

    fn build_hy_mt_prompt(text: &str, target_language: &str) -> String {
        let involves_zh = matches!(target_language, "zh-CN" | "zh-TW") || contains_cjk(text);
        if involves_zh {
            format!(
                "将以下文本翻译为{}，注意只需要输出翻译后的结果，不要额外解释：\n\n{}",
                target_lang_zh(target_language),
                text
            )
        } else {
            format!(
                "Translate the following text into {}. Note that you should only output the translated result without any additional explanation:\n\n{}",
                target_lang_en(target_language),
                text
            )
        }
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
        let base = base_dir(&app)?;
        let port = ensure_server_port(&base, &state).await?;
        let client = loopback_client()?;
        let url = format!("http://127.0.0.1:{port}/v1/chat/completions");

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
            let resp = client
                .post(&url)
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

#[cfg(not(target_os = "macos"))]
mod fallback_impl {
    use super::LocalMtStatus;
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
            model_name: "Hy-MT3-1.8B".to_string(),
            message: "当前平台暂不支持混元本地翻译模型".to_string(),
        }
    }

    pub async fn install(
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

#[cfg(target_os = "macos")]
pub use macos_impl::LocalMtState;
#[cfg(not(target_os = "macos"))]
pub use fallback_impl::LocalMtState;

#[tauri::command]
pub fn local_mt_status(
    app: AppHandle,
    state: tauri::State<'_, LocalMtState>,
) -> LocalMtStatus {
    #[cfg(target_os = "macos")]
    {
        macos_impl::status(&app, &state)
    }
    #[cfg(not(target_os = "macos"))]
    {
        fallback_impl::status(&app, &state)
    }
}

#[tauri::command]
pub async fn local_mt_install(
    app: AppHandle,
    state: tauri::State<'_, LocalMtState>,
) -> Result<LocalMtStatus, String> {
    #[cfg(target_os = "macos")]
    {
        macos_impl::install(app, state).await
    }
    #[cfg(not(target_os = "macos"))]
    {
        fallback_impl::install(app, state).await
    }
}

#[tauri::command]
pub async fn local_mt_translate(
    app: AppHandle,
    state: tauri::State<'_, LocalMtState>,
    texts: Vec<String>,
    target_language: String,
) -> Result<Vec<String>, String> {
    #[cfg(target_os = "macos")]
    {
        macos_impl::translate(app, state, texts, target_language).await
    }
    #[cfg(not(target_os = "macos"))]
    {
        fallback_impl::translate(app, state, texts, target_language).await
    }
}
