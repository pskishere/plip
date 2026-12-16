//! OmniVoice sidecar TTS for offline audiobook generation.
//!
//! OmniVoice (k2-fsa/Xiaomi) is a Python-only multilingual zero-shot TTS
//! model, so it runs as a bundled sidecar script (`resources/bin/omnivoice
//! _sidecar.py`) executed by the machine's own `python3`. The script keeps
//! the model loaded per process; this module spawns one invocation per
//! sentence, mirroring how the offline audiobook build already shells out to
//! bundled ffmpeg. The first synthesis downloads the model (~3.3 GB) into
//! `~/.cache/omnivoice`; `PLIP_OMNIVOICE_HOME` overrides that location and
//! `HF_ENDPOINT` is passed through so a Hugging Face mirror can be used.

use std::path::PathBuf;
use std::process::Stdio;use std::io::Read;
use tauri::{AppHandle, Manager};

/// Locate the sidecar script. Mirrors `youtube::sidecar_path`'s lookup
/// (bundled `resources/bin` first, then next to the executable) but keeps a
/// `.py` extension, so it resolves on disk instead of being chmod'ed.
fn sidecar_script(app: &AppHandle) -> Result<PathBuf, String> {
    let mut roots: Vec<PathBuf> = Vec::new();
    if let Ok(resource_dir) = app.path().resource_dir() {
        roots.push(resource_dir);
    }
    if let Ok(exe) = std::env::current_exe() {
        roots.extend(exe.ancestors().map(PathBuf::from));
    }
    for root in roots {
        for layout in ["resources/bin", ""] {
            let candidate = root.join(layout).join("omnivoice_sidecar.py");
            if candidate.is_file() {
                return Ok(candidate);
            }
        }
    }
    Err("OmniVoice 语音脚本未找到，请重新安装应用。".to_owned())
}

/// Find a usable `python3`. Prefers PLIP_PYTHON when set, then PATH.
pub fn python_binary() -> Result<String, String> {
    if let Ok(custom) = std::env::var("PLIP_PYTHON") {
        if !custom.trim().is_empty() {
            return Ok(custom);
        }
    }
    #[cfg(target_os = "windows")]
    {
        Ok("python".to_owned())
    }
    #[cfg(not(target_os = "windows"))]
    {
        Ok("python3".to_owned())
    }
}

fn build_command(app: &AppHandle, args: &[&str]) -> Result<std::process::Command, String> {
    let script = sidecar_script(app)?;
    let python = python_binary()?;
    let mut cmd = std::process::Command::new(python);
    cmd.arg(script).args(args);
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    // The sidecar keeps its model under ~/.cache/omnivoice; make sure it
    // inherits a sane home even when launched from Finder.
    if let Ok(dir) = app.path().app_data_dir() {
        if let Some(parent) = dir.parent() {
            let home: std::path::PathBuf = parent.join("omnivoice");
            cmd.env("PLIP_OMNIVOICE_HOME", home);
        }
    }
    if let Ok(endpoint) = std::env::var("HF_ENDPOINT") {
        cmd.env("HF_ENDPOINT", endpoint);
    }
    // torch MPS can be noisy about fallbacks; keep stderr out of the app log.
    cmd.env("PYTORCH_ENABLE_MPS_FALLBACK", "1");
    Ok(cmd)
}

/// Whether a python3 that can run the sidecar is available on this machine.
#[tauri::command]
pub async fn omnivoice_status(app: AppHandle) -> Result<serde_json::Value, String> {
    tauri::async_runtime::spawn_blocking(move || -> Result<serde_json::Value, String> {
        let script = match sidecar_script(&app) {
            Ok(path) => path,
            Err(err) => {
                return Ok(serde_json::json!({
                    "supported": false, "ready": false, "message": err
                }));
            }
        };
        let mut cmd = std::process::Command::new(python_binary()?);
        cmd.arg(&script).arg("--mode").arg("check");
        cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
        let output = tokio::task::block_in_place(|| cmd.output())
            .map_err(|e| format!("无法启动 python3: {e}"))?;
        let stdout = String::from_utf8_lossy(&output.stdout);
        let parsed: serde_json::Value = serde_json::from_str(stdout.trim()).unwrap_or_default();
        let ready = parsed.get("ready").and_then(|v| v.as_bool()).unwrap_or(false);
        let message = parsed
            .get("error")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .unwrap_or("");
        Ok(serde_json::json!({
            "supported": true,
            "ready": ready,
            "scriptPath": script.to_string_lossy(),
            "message": if ready { String::new() } else { message.to_owned() },
        }))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Synthesize one sentence via the OmniVoice sidecar and return WAV bytes.
///
/// `cancel` is polled between attempts; when it flips true the synthesis is
/// abandoned with the standard cancellation error so the build loop can bail.
pub async fn synthesize_wav_bytes(
    app: &AppHandle,
    text: &str,
    instruct: Option<&str>,
    ref_audio: Option<&str>,
    ref_text: Option<&str>,
    num_step: Option<i32>,
    speed: Option<f32>,
    cancel: impl Fn() -> bool + Send + 'static,
) -> Result<Vec<u8>, String> {
    const CANCELLED: &str = "离线语音包生成已取消";
    let app = app.clone();
    let text = text.to_owned();
    let instruct = instruct.map(str::to_owned);
    let ref_audio = ref_audio.map(str::to_owned);
    let ref_text = ref_text.map(str::to_owned);

    tauri::async_runtime::spawn_blocking(move || {
        if cancel() {
            return Err(CANCELLED.to_owned());
        }
        let dir = match app.path().app_data_dir() {
            Ok(dir) => dir,
            Err(_) => return Err("无法定位应用数据目录".to_owned()),
        };
        let work = dir.join("omnivoice_tmp");
        if let Err(err) = std::fs::create_dir_all(&work) {
            return Err(format!("无法创建临时目录: {err}"));
        }
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0);
        let out_wav = work.join(format!("omnivoice_{stamp}.wav"));

        let mut request = serde_json::json!({ "outPath": out_wav.to_string_lossy() });
        request["text"] = serde_json::Value::String(text.clone());
        if let Some(v) = instruct.filter(|s| !s.is_empty()) {
            request["instruct"] = serde_json::Value::String(v.to_owned());
        }
        if let Some(v) = ref_audio.filter(|s| !s.is_empty()) {
            request["refAudio"] = serde_json::Value::String(v.to_owned());
        }
        if let Some(v) = ref_text.filter(|s| !s.is_empty()) {
            request["refText"] = serde_json::Value::String(v.to_owned());
        }
        if let Some(steps) = num_step.filter(|n| *n > 0) {
            request["numStep"] = serde_json::Value::from(steps);
        }
        if let Some(rate) = speed.filter(|s| *s > 0.0) {
            request["speed"] = serde_json::Value::from(rate);
        }

        let run = || -> Result<Vec<u8>, String> {
            let mut cmd = build_command(&app, &["--mode", "tts"])
                .map_err(|e| if cancel() { CANCELLED.to_owned() } else { e })?;
            let mut child = cmd
                .stdin(Stdio::piped())
                .spawn()
                .map_err(|e| format!("无法启动 OmniVoice: {e}"))?;
            {
                use std::io::Write;
                let mut stdin = child
                    .stdin
                    .take()
                    .ok_or_else(|| "sidecar stdin 不可用".to_owned())?;
                stdin
                    .write_all(request.to_string().as_bytes())
                    .map_err(|e| format!("写入请求失败: {e}"))?;
            }
            let output = child
                .wait_with_output()
                .map_err(|e| format!("OmniVoice 运行失败: {e}"))?;
            let stdout = String::from_utf8_lossy(&output.stdout);
            let parsed: serde_json::Value = serde_json::from_str(stdout.trim()).unwrap_or_default();
            if parsed.get("ok").and_then(|v| v.as_bool()) == Some(true) {
                let mut wav = Vec::new();
                std::fs::File::open(&out_wav)
                    .map_err(|e| format!("无法读取合成结果: {e}"))?
                    .read_to_end(&mut wav)
                    .map_err(|e| format!("无法读取合成结果: {e}"))?;
                if wav.is_empty() {
                    return Err("OmniVoice 未产生音频".to_owned());
                }
                return Ok(wav);
            }
            let stderr = String::from_utf8_lossy(&output.stderr);
            let detail = parsed
                .get("error")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let detail = if detail.is_empty() {
                stderr.lines().last().unwrap_or("OmniVoice 合成失败").to_owned()
            } else {
                detail.to_owned()
            };
            Err(detail)
        };

        let result = run();
        let _ = std::fs::remove_file(&out_wav);
        match result {
            Ok(bytes) => Ok(bytes),
            Err(err) => {
                if cancel() {
                    Err(CANCELLED.to_owned())
                } else {
                    Err(err)
                }
            }
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

use std::time::{SystemTime, UNIX_EPOCH};