use super::*;
#[cfg(target_os = "windows")]
use crate::local_mt::windows_runtime;
use crate::local_mt::{build_hy_mt_prompt, LOCAL_MT_CANCELLED};
use serde::Deserialize;
#[cfg(target_os = "macos")]
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;
use tauri::AppHandle;
use tokio::sync::watch;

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
    crate::http_client::loopback_no_proxy(5, 120, cfg!(target_os = "windows"))
        .map_err(|e| format!("创建本地推理客户端失败: {e}"))
}

#[cfg(target_os = "macos")]
fn pid_file_path(base: &Path) -> PathBuf {
    base.join("llama-server.pid")
}

#[cfg(target_os = "macos")]
fn process_executable_path(pid: i32) -> Option<PathBuf> {
    extern "C" {
        fn proc_pidpath(
            pid: libc::c_int,
            buffer: *mut libc::c_void,
            buffersize: u32,
        ) -> libc::c_int;
    }
    let mut buf = vec![0u8; 4096];
    let len = unsafe {
        proc_pidpath(
            pid as libc::c_int,
            buf.as_mut_ptr().cast::<libc::c_void>(),
            buf.len() as u32,
        )
    };
    if len <= 0 {
        return None;
    }
    Some(PathBuf::from(
        String::from_utf8_lossy(&buf[..len as usize]).into_owned(),
    ))
}

#[cfg(target_os = "macos")]
pub(crate) fn parse_pid_file(contents: &str) -> Option<u32> {
    contents
        .trim()
        .parse::<u32>()
        .ok()
        .filter(|pid| *pid > 1)
}

#[cfg(target_os = "macos")]
fn cleanup_stale_macos_server(base: &Path) {
    let pid_path = pid_file_path(base);
    let Ok(contents) = std::fs::read_to_string(&pid_path) else {
        return;
    };
    let _ = std::fs::remove_file(&pid_path);
    let Some(pid) = parse_pid_file(&contents) else {
        return;
    };
    if pid == std::process::id() {
        return;
    }
    let Some(expected_bin) = find_llama_server(base) else {
        return;
    };
    let Some(actual_bin) = process_executable_path(pid as i32) else {
        return;
    };
    let same_binary = match (
        std::fs::canonicalize(&actual_bin),
        std::fs::canonicalize(&expected_bin),
    ) {
        (Ok(a), Ok(b)) => a == b,
        _ => actual_bin == expected_bin,
    };
    if !same_binary {
        return;
    }
    let pid_t = pid as libc::pid_t;
    unsafe {
        libc::kill(pid_t, libc::SIGTERM);
    }
    for _ in 0..10 {
        std::thread::sleep(Duration::from_millis(25));
        let alive = unsafe { libc::kill(pid_t, 0) == 0 };
        if !alive {
            return;
        }
    }
    unsafe {
        libc::kill(pid_t, libc::SIGKILL);
    }
}

#[cfg(target_os = "macos")]
pub fn cleanup_orphaned_server(app: &AppHandle) {
    if let Ok(base) = base_dir(app) {
        cleanup_stale_macos_server(&base);
    }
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

    #[cfg(target_os = "macos")]
    cleanup_stale_macos_server(base);

    let bin = find_llama_server(base)
        .ok_or_else(|| "尚未安装本地推理引擎，请先下载混元翻译模型".to_string())?;
    let mpath = model_path(base);
    if !is_model_ready(base) {
        return Err("尚未下载混元 Hy-MT3-1.8B 模型".to_string());
    }

    let parallel_slots = desktop_parallel_slots();
    let ctx_size = desktop_ctx_size(parallel_slots);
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
            &ctx_size.to_string(),
            "--parallel",
            &parallel_slots.to_string(),
            "--n-gpu-layers",
            gpu_layers,
            "--no-webui",
        ]);
    if parallel_slots > 1 {
        cmd.args(["--kv-unified", "--cont-batching"]);
    }
    cmd.stdin(Stdio::null()).stdout(Stdio::null());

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
    start_macos_server(cmd, base, state).await
}

#[cfg(target_os = "macos")]
async fn start_macos_server(
    mut cmd: Command,
    base: &Path,
    state: &LocalMtState,
) -> Result<ServerEndpoint, String> {
    let port = pick_free_port()?;
    let api_key = crate::oauth_common::random_b64url(32, "无法生成本地推理密钥")
        .map_err(str::to_owned)?;
    let endpoint = ServerEndpoint {
        port,
        api_key: api_key.clone(),
    };
    let child = cmd
        .env("LLAMA_API_KEY", &api_key)
        .args(["--port", &port.to_string()])
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("启动混元本地翻译引擎失败: {e}"))?;
    let pid_file = pid_file_path(base);
    let _ = std::fs::write(&pid_file, child.id().to_string());
    {
        let mut guard = state.server.lock().map_err(|e| e.to_string())?;
        *guard = Some(RunningServer {
            child,
            endpoint: endpoint.clone(),
            pid_file,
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
        if let Ok(resp) = client.get(&health_url).bearer_auth(&api_key).send().await {
            if resp.status().is_success() {
                return Ok(endpoint);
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

async fn translate_one(
    client: &reqwest::Client,
    url: &str,
    api_key: &str,
    clean: &str,
    target_language: &str,
    cancel_rx: &mut watch::Receiver<bool>,
) -> Result<String, String> {
    if *cancel_rx.borrow() {
        return Err(LOCAL_MT_CANCELLED.to_string());
    }
    let prompt = build_hy_mt_prompt(clean, target_language);
    let body = serde_json::json!({
        "model": MODEL_DISPLAY_NAME,
        "messages": [{ "role": "user", "content": prompt }],
        "temperature": 0.4,
        "top_p": 0.6,
        "top_k": 20,
        "repeat_penalty": 1.05,
        "max_tokens": max_tokens_for_text(clean)
    });
    let resp = tokio::select! {
        biased;
        _ = wait_cancelled(cancel_rx) => {
            return Err(LOCAL_MT_CANCELLED.to_string());
        }
        res = client
            .post(url)
            .bearer_auth(api_key)
            .json(&body)
            .send() => {
            res.map_err(|e| format!("混元本地翻译请求失败: {e}"))?
        }
    };
    if !resp.status().is_success() {
        let code = resp.status();
        let err_txt = resp.text().await.unwrap_or_default();
        return Err(format!("混元本地翻译失败 (HTTP {code}): {err_txt}"));
    }
    let parsed: ChatCompletionResp = tokio::select! {
        biased;
        _ = wait_cancelled(cancel_rx) => {
            return Err(LOCAL_MT_CANCELLED.to_string());
        }
        res = resp.json() => {
            res.map_err(|e| format!("解析混元翻译响应失败: {e}"))?
        }
    };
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
    Ok(content)
}

pub async fn translate(
    app: AppHandle,
    state: tauri::State<'_, LocalMtState>,
    texts: Vec<String>,
    target_language: String,
    request_id: Option<String>,
) -> Result<Vec<String>, String> {
    if texts.is_empty() {
        return Ok(Vec::new());
    }
    let req_id = match request_id.filter(|id| !id.trim().is_empty()) {
        Some(id) => {
            if let Ok(mut recent) = state.recently_cancelled.lock() {
                if let Some(pos) = recent.iter().position(|item| item == &id) {
                    recent.remove(pos);
                    return Err(LOCAL_MT_CANCELLED.to_string());
                }
            }
            id
        }
        None => format!(
            "local-mt-{}",
            state.next_request_id.fetch_add(1, Ordering::Relaxed)
        ),
    };
    let (cancel_tx, mut cancel_rx) = watch::channel(false);
    {
        let mut active = state
            .active_requests
            .lock()
            .map_err(|e| e.to_string())?;
        active.insert(req_id.clone(), cancel_tx);
    }
    let _active_guard = ActiveRequestGuard {
        id: req_id,
        active_requests: Arc::clone(&state.active_requests),
    };

    let _operation = state
        .model_access
        .try_read()
        .map_err(|_| MODEL_BUSY.to_string())?;
    // Cancel any pending idle shutdown while a translation is active.
    let active_gen = state
        .idle_generation
        .fetch_add(1, Ordering::AcqRel)
        .wrapping_add(1);
    let base = base_dir(&app)?;
    let endpoint = tokio::select! {
        biased;
        _ = wait_cancelled(&mut cancel_rx) => {
            return Err(LOCAL_MT_CANCELLED.to_string());
        }
        res = ensure_server_endpoint(&base, &state) => res?,
    };
    let client = loopback_client()?;
    let url = format!("http://127.0.0.1:{}/v1/chat/completions", endpoint.port);

    let mut results = vec![String::new(); texts.len()];
    let work: Vec<(usize, String)> = texts
        .into_iter()
        .enumerate()
        .filter_map(|(idx, text)| {
            let clean = text.trim();
            if clean.is_empty() {
                None
            } else {
                Some((idx, clean.to_string()))
            }
        })
        .collect();

    let parallel_slots = desktop_parallel_slots();
    let outcome: Result<(), String> = if parallel_slots <= 1 || work.len() <= 1 {
        async {
            for (idx, clean) in work {
                let content = translate_one(
                    &client,
                    &url,
                    &endpoint.api_key,
                    &clean,
                    &target_language,
                    &mut cancel_rx,
                )
                .await?;
                results[idx] = content;
            }
            Ok(())
        }
        .await
    } else {
        async {
            let semaphore = Arc::new(tokio::sync::Semaphore::new(parallel_slots));
            let mut join_set = tokio::task::JoinSet::new();
            for (idx, clean) in work {
                let sem = Arc::clone(&semaphore);
                let client = client.clone();
                let url = url.clone();
                let api_key = endpoint.api_key.clone();
                let target_lang = target_language.clone();
                let mut task_cancel = cancel_rx.clone();
                join_set.spawn(async move {
                    let _permit = tokio::select! {
                        biased;
                        _ = wait_cancelled(&mut task_cancel) => {
                            return Err(LOCAL_MT_CANCELLED.to_string());
                        }
                        permit = sem.acquire_owned() => {
                            permit.map_err(|_| "混元本地翻译队列已关闭".to_string())?
                        }
                    };
                    let content = translate_one(
                        &client,
                        &url,
                        &api_key,
                        &clean,
                        &target_lang,
                        &mut task_cancel,
                    )
                    .await?;
                    Ok::<(usize, String), String>((idx, content))
                });
            }

            loop {
                let next = tokio::select! {
                    biased;
                    _ = wait_cancelled(&mut cancel_rx) => {
                        join_set.abort_all();
                        return Err(LOCAL_MT_CANCELLED.to_string());
                    }
                    joined = join_set.join_next() => joined,
                };
                match next {
                    Some(Ok(Ok((idx, content)))) => {
                        results[idx] = content;
                    }
                    Some(Ok(Err(error))) => {
                        join_set.abort_all();
                        return Err(error);
                    }
                    Some(Err(join_error)) => {
                        join_set.abort_all();
                        if *cancel_rx.borrow() {
                            return Err(LOCAL_MT_CANCELLED.to_string());
                        }
                        return Err(format!("混元本地翻译任务异常: {join_error}"));
                    }
                    None => break,
                }
            }
            Ok(())
        }
        .await
    };

    // Schedule idle shutdown of `llama-server` after 2 minutes of inactivity
    // (including after a non-unloading cancellation), unless another request
    // or explicit unload already advanced `idle_generation`.
    if state.idle_generation.load(Ordering::Acquire) == active_gen {
        let gen = state
            .idle_generation
            .fetch_add(1, Ordering::AcqRel)
            .wrapping_add(1);
        let idle_gen = Arc::clone(&state.idle_generation);
        let model_access = Arc::clone(&state.model_access);
        let server = Arc::clone(&state.server);
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_secs(DESKTOP_IDLE_UNLOAD_SECS)).await;
            if idle_gen.load(Ordering::Acquire) != gen {
                return;
            }
            if let Ok(_guard) = model_access.try_write() {
                if idle_gen.load(Ordering::Acquire) == gen {
                    kill_server(&server);
                }
            }
        });
    }

    outcome?;
    Ok(results)
}
