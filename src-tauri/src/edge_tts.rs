use base64::Engine;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use tauri::{AppHandle, Manager};

const EDGE_WORKER_SCRIPT: &str = include_str!("../resources/edge_tts_worker.py");

static EDGE_PYTHON_CACHE: OnceLock<Option<String>> = OnceLock::new();
const DEFAULT_VOICE: &str = "en-US-AvaMultilingualNeural";
const USE_NATIVE_EDGE: bool = cfg!(any(target_os = "ios", target_os = "macos"));

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EdgeTtsStatus {
    pub ready: bool,
    pub message: String,
}

#[derive(Debug, Deserialize)]
struct WorkerInitResp {
    ready: bool,
    error: Option<String>,
}

#[derive(Debug, Deserialize)]
struct WorkerSynthResp {
    ok: bool,
    error: Option<String>,
}

struct EdgeWorkerProc {
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
}

pub struct EdgeTtsState {
    worker: Arc<Mutex<Option<EdgeWorkerProc>>>,
    req_counter: AtomicU64,
}

impl Default for EdgeTtsState {
    fn default() -> Self {
        Self {
            worker: Arc::new(Mutex::new(None)),
            req_counter: AtomicU64::new(1),
        }
    }
}

impl EdgeTtsState {
    pub fn shutdown(&self) {
        if let Ok(mut guard) = self.worker.lock() {
            if let Some(mut proc) = guard.take() {
                let _ = proc.child.kill();
                let _ = proc.child.wait();
            }
        }
    }
}

fn find_python_with_edge_tts(app: &AppHandle) -> Option<String> {
    EDGE_PYTHON_CACHE
        .get_or_init(|| {
            let mut candidates: Vec<PathBuf> = Vec::new();
            if let Ok(app_dir) = app.path().app_data_dir() {
                candidates.push(app_dir.join("tts_venv/bin/python"));
                candidates.push(app_dir.join("tts_venv/bin/python3"));
                candidates.push(app_dir.join("tts_venv/Scripts/python.exe"));
            }
            if let Ok(home) = std::env::var("HOME") {
                let home_p = PathBuf::from(&home);
                let pyenv_versions = home_p.join(".pyenv/versions");
                if let Ok(entries) = std::fs::read_dir(&pyenv_versions) {
                    let mut vers: Vec<PathBuf> = entries
                        .flatten()
                        .map(|e| e.path().join("bin/python3"))
                        .filter(|p| p.is_file())
                        .collect();
                    vers.sort();
                    vers.reverse();
                    candidates.extend(vers);
                }
                candidates.push(home_p.join(".pyenv/shims/python3"));
            }
            candidates.push(PathBuf::from("/opt/homebrew/bin/python3"));
            candidates.push(PathBuf::from("/usr/local/bin/python3"));
            candidates.push(PathBuf::from("python3"));

            for cand in candidates {
                if !cand.as_os_str().to_string_lossy().eq("python3") && !cand.is_file() {
                    continue;
                }
                let ok = Command::new(&cand)
                    .arg("-c")
                    .arg("import edge_tts; assert tuple(int(x) for x in edge_tts.__version__.split('.')[:2]) >= (7, 3)")
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .status()
                    .map(|s| s.success())
                    .unwrap_or(false);
                if ok {
                    return Some(cand.to_string_lossy().to_string());
                }
            }
            None
        })
        .clone()
}

fn ensure_edge_worker_script(app: &AppHandle) -> Result<PathBuf, String> {
    let app_dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("无法获取应用目录: {e}"))?;
    std::fs::create_dir_all(&app_dir).map_err(|e| e.to_string())?;
    let script_path = app_dir.join("edge_tts_worker.py");
    std::fs::write(&script_path, EDGE_WORKER_SCRIPT).map_err(|e| e.to_string())?;
    Ok(script_path)
}

fn spawn_edge_worker(python_bin: &str, script_path: &Path) -> Result<EdgeWorkerProc, String> {
    let mut child = Command::new(python_bin)
        .arg(script_path)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("启动微软在线语音引擎失败: {e}"))?;

    let stdin = child
        .stdin
        .take()
        .ok_or_else(|| "无法打开语音输入流".to_string())?;
    let stdout_raw = child
        .stdout
        .take()
        .ok_or_else(|| "无法打开语音输出流".to_string())?;
    let mut stdout = BufReader::new(stdout_raw);

    let mut init_line = String::new();
    stdout
        .read_line(&mut init_line)
        .map_err(|e| format!("读取引擎初始化失败: {e}"))?;
    let init: WorkerInitResp =
        serde_json::from_str(init_line.trim()).map_err(|e| format!("引擎初始化响应异常: {e}"))?;
    if !init.ready {
        let _ = child.kill();
        return Err(init
            .error
            .unwrap_or_else(|| "微软在线语音初始化失败".to_string()));
    }

    Ok(EdgeWorkerProc {
        child,
        stdin,
        stdout,
    })
}

fn format_rate_percent(rate: f32) -> String {
    let pct = ((rate.clamp(0.5, 2.2) - 1.0) * 100.0).round() as i32;
    if pct >= 0 {
        format!("+{pct}%")
    } else {
        format!("{pct}%")
    }
}

#[cfg(any(target_os = "ios", target_os = "macos"))]
pub async fn synthesize_native(text: &str, voice: &str, rate: f32) -> Result<Vec<u8>, String> {
    use edge_tts_rust::{EdgeTtsClient, SpeakOptions};
    use std::time::Duration;

    const FAILED: &str = "微软在线语音播放失败，已暂停";
    static CLIENT: OnceLock<Result<EdgeTtsClient, edge_tts_rust::Error>> = OnceLock::new();
    let client = CLIENT
        .get_or_init(|| {
            EdgeTtsClient::builder()
                .connect_timeout(Duration::from_secs(8))
                .receive_timeout(Duration::from_secs(12))
                .ws_warmup(false)
                .build()
        })
        .as_ref()
        .map_err(|_| FAILED.to_owned())?;
    let voice = voice.trim();
    let options = SpeakOptions {
        voice: if voice.is_empty() {
            DEFAULT_VOICE
        } else {
            voice
        }
        .to_owned(),
        rate: format_rate_percent(rate),
        output_format: "audio-24khz-48kbitrate-mono-mp3".to_owned(),
        ..SpeakOptions::default()
    };
    let result = tokio::time::timeout(Duration::from_secs(20), client.synthesize(text, options))
        .await
        .map_err(|_| FAILED.to_owned())?
        .map_err(|_| FAILED.to_owned())?;
    if result.audio.is_empty() || result.audio.len() > 32 * 1024 * 1024 {
        return Err(FAILED.to_owned());
    }
    Ok(result.audio)
}

#[tauri::command]
pub fn edge_tts_status(app: AppHandle) -> EdgeTtsStatus {
    let ready = USE_NATIVE_EDGE || find_python_with_edge_tts(&app).is_some();
    let message = if ready {
        "微软在线语音"
    } else {
        "未检测到 edge-tts 7.3+ 运行环境"
    };
    EdgeTtsStatus {
        ready,
        message: message.to_string(),
    }
}

#[tauri::command]
pub async fn edge_tts_synthesize(
    app: AppHandle,
    state: tauri::State<'_, EdgeTtsState>,
    text: String,
    voice: String,
    rate: f32,
) -> Result<String, String> {
    let clean = text.trim().to_string();
    if clean.is_empty() {
        return Err("空文本无法合成".to_string());
    }
    #[cfg(any(target_os = "ios", target_os = "macos"))]
    if USE_NATIVE_EDGE {
        let audio = synthesize_native(&clean, &voice, rate).await?;
        let data = base64::engine::general_purpose::STANDARD.encode(audio);
        return Ok(format!("data:audio/mpeg;base64,{data}"));
    }

    let python_bin = find_python_with_edge_tts(&app)
        .ok_or_else(|| "未检测到 edge-tts 7.3+ 运行环境".to_string())?;
    let script_path = ensure_edge_worker_script(&app)?;

    let cache_dir = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("tts_cache");
    std::fs::create_dir_all(&cache_dir).map_err(|e| e.to_string())?;

    let voice_name = if voice.trim().is_empty() {
        DEFAULT_VOICE.to_string()
    } else {
        voice.trim().to_string()
    };
    let rate_str = format_rate_percent(rate);

    let mut hasher = Sha256::new();
    hasher.update(format!("edge_v73:{voice_name}:{rate_str}:{clean}").as_bytes());
    let hash_hex = format!("{:x}", hasher.finalize());
    let mp3_path = cache_dir.join(format!("edge_{}.mp3", &hash_hex[..24]));

    let worker_arc = Arc::clone(&state.worker);
    let req_id = state.req_counter.fetch_add(1, Ordering::SeqCst);

    tauri::async_runtime::spawn_blocking(move || -> Result<String, String> {
        if !mp3_path.is_file() {
            let mut guard = worker_arc.lock().map_err(|e| e.to_string())?;
            let need_spawn = match guard.as_mut() {
                Some(proc) => proc.child.try_wait().ok().flatten().is_some(),
                None => true,
            };
            if need_spawn {
                *guard = Some(spawn_edge_worker(&python_bin, &script_path)?);
            }

            let proc = guard
                .as_mut()
                .ok_or_else(|| "微软在线语音未就绪".to_string())?;
            let payload = serde_json::json!({
                "id": req_id,
                "text": clean,
                "voice": voice_name,
                "rate": rate_str,
                "outPath": mp3_path.to_string_lossy().to_string(),
            });
            writeln!(proc.stdin, "{payload}").map_err(|e| format!("发送语音请求失败: {e}"))?;
            proc.stdin.flush().map_err(|e| e.to_string())?;

            let mut resp_line = String::new();
            proc.stdout
                .read_line(&mut resp_line)
                .map_err(|e| format!("读取语音响应失败: {e}"))?;

            if resp_line.trim().is_empty() {
                *guard = None;
                return Err("微软在线语音进程意外关闭，请重试".to_string());
            }

            let resp: WorkerSynthResp = serde_json::from_str(resp_line.trim())
                .map_err(|e| format!("解析语音响应失败: {e}"))?;
            if !resp.ok {
                return Err(resp
                    .error
                    .unwrap_or_else(|| "微软在线语音合成失败".to_string()));
            }
        }

        let bytes = std::fs::read(&mp3_path).map_err(|e| format!("读取音频缓存失败: {e}"))?;
        let b64 = base64::engine::general_purpose::STANDARD.encode(bytes);
        Ok(format!("data:audio/mpeg;base64,{b64}"))
    })
    .await
    .map_err(|e| e.to_string())?
}
