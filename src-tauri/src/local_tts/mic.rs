//! Native Apple (macOS / iOS) microphone recording bridge for custom ZipVoice
//! voice prompt cloning.

use base64::Engine;
use std::ffi::c_void;
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
use tauri::{AppHandle, Manager};

use super::LocalMicRecordingResult;

#[cfg(target_os = "macos")]
extern "C" {
    fn plip_mac_mic_start(
        path_ptr: *const u8,
        path_len: usize,
        callback: extern "C" fn(*mut c_void, i32),
        context: *mut c_void,
    );
    fn plip_mac_mic_stop() -> f64;
    fn plip_mac_mic_cancel();
}

#[cfg(plip_ios_sherpa_static)]
extern "C" {
    fn plip_ios_mic_start(
        path_ptr: *const u8,
        path_len: usize,
        callback: extern "C" fn(*mut c_void, i32),
        context: *mut c_void,
    );
    fn plip_ios_mic_stop() -> f64;
    fn plip_ios_mic_cancel();
}

static ACTIVE_MIC_PATH: OnceLock<Mutex<Option<PathBuf>>> = OnceLock::new();

fn active_mic_slot() -> &'static Mutex<Option<PathBuf>> {
    ACTIVE_MIC_PATH.get_or_init(|| Mutex::new(None))
}

extern "C" fn mic_start_trampoline(ctx: *mut c_void, code: i32) {
    if ctx.is_null() {
        return;
    }
    let tx = unsafe { Box::from_raw(ctx as *mut tokio::sync::oneshot::Sender<i32>) };
    let _ = tx.send(code);
}

pub(super) async fn mic_start(app: AppHandle) -> Result<(), String> {
    let dir = app
        .path()
        .app_cache_dir()
        .unwrap_or_else(|_| std::env::temp_dir());
    let _ = std::fs::create_dir_all(&dir);
    let path = dir.join(format!("plip_mic_{}.wav", uuid::Uuid::new_v4()));
    let path_str = path.to_string_lossy().to_string();

    if let Ok(mut guard) = active_mic_slot().lock() {
        if let Some(old) = guard.take() {
            #[cfg(target_os = "macos")]
            unsafe {
                plip_mac_mic_cancel();
            }
            #[cfg(plip_ios_sherpa_static)]
            unsafe {
                plip_ios_mic_cancel();
            }
            let _ = std::fs::remove_file(old);
        }
        *guard = Some(path.clone());
    }

    let (tx, rx) = tokio::sync::oneshot::channel::<i32>();
    let ctx = Box::into_raw(Box::new(tx)) as *mut c_void;
    #[cfg(target_os = "macos")]
    unsafe {
        plip_mac_mic_start(path_str.as_ptr(), path_str.len(), mic_start_trampoline, ctx);
    }
    #[cfg(plip_ios_sherpa_static)]
    unsafe {
        plip_ios_mic_start(path_str.as_ptr(), path_str.len(), mic_start_trampoline, ctx);
    }

    let code = rx
        .await
        .map_err(|_| "麦克风初始化中断，请重试".to_string())?;
    match code {
        0 => Ok(()),
        1 => {
            if let Ok(mut guard) = active_mic_slot().lock() {
                if let Some(p) = guard.take() {
                    let _ = std::fs::remove_file(p);
                }
            }
            if cfg!(target_os = "ios") {
                Err("未获得麦克风权限，请在「系统设置 → Plip → 麦克风」中允许访问后重试。".to_string())
            } else {
                Err("未获得麦克风权限，请在「系统设置 → 隐私与安全性 → 麦克风」中允许 Plip 访问麦克风后重试。".to_string())
            }
        }
        _ => {
            if let Ok(mut guard) = active_mic_slot().lock() {
                if let Some(p) = guard.take() {
                    let _ = std::fs::remove_file(p);
                }
            }
            Err("无法启动系统麦克风，请检查麦克风设备连接后重试。".to_string())
        }
    }
}

pub(super) async fn mic_stop() -> Result<LocalMicRecordingResult, String> {
    #[cfg(target_os = "macos")]
    let duration_sec = unsafe { plip_mac_mic_stop() };
    #[cfg(plip_ios_sherpa_static)]
    let duration_sec = unsafe { plip_ios_mic_stop() };
    let path = active_mic_slot()
        .lock()
        .ok()
        .and_then(|mut guard| guard.take())
        .ok_or_else(|| "当前没有正在进行的录音".to_string())?;

    if duration_sec < 0.0 {
        let _ = std::fs::remove_file(&path);
        return Err("当前没有正在进行的录音".to_string());
    }

    let bytes = std::fs::read(&path).map_err(|e| format!("读取录音文件失败：{e}"))?;
    let _ = std::fs::remove_file(&path);
    if bytes.len() <= 44 {
        return Err("未录到有效声音，请靠近麦克风重新录制".to_string());
    }
    let wav_base64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
    Ok(LocalMicRecordingResult {
        wav_base64,
        duration_sec,
    })
}

pub(super) async fn mic_cancel() -> Result<(), String> {
    #[cfg(target_os = "macos")]
    unsafe {
        plip_mac_mic_cancel();
    }
    #[cfg(plip_ios_sherpa_static)]
    unsafe {
        plip_ios_mic_cancel();
    }
    if let Ok(mut guard) = active_mic_slot().lock() {
        if let Some(p) = guard.take() {
            let _ = std::fs::remove_file(p);
        }
    }
    Ok(())
}
