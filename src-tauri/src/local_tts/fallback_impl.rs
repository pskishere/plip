use super::LocalTtsStatus;
use tauri::AppHandle;

#[derive(Default)]
pub struct LocalTtsState;

impl LocalTtsState {
    pub fn shutdown(&self) {}
    pub fn release_if_idle(&self) {}
}

pub fn status(_app: &AppHandle, _state: &LocalTtsState) -> LocalTtsStatus {
    LocalTtsStatus {
        supported: false,
        ready: false,
        installing: false,
        runtime_ready: false,
        model_ready: false,
        removable: false,
        custom_prompt_ready: false,
        qwen3_supported: false,
        model_variant: "fp32".to_string(),
        installed_variants: Vec::new(),
        message: "当前平台暂不支持本地 ZipVoice 离线语音".to_string(),
        progress: None,
    }
}

pub async fn install(
    _app: AppHandle,
    _state: tauri::State<'_, LocalTtsState>,
) -> Result<LocalTtsStatus, String> {
    Err("当前平台暂不支持本地 ZipVoice 离线语音".to_string())
}

pub async fn set_model_variant(
    _app: AppHandle,
    _state: tauri::State<'_, LocalTtsState>,
    _variant: String,
) -> Result<LocalTtsStatus, String> {
    Err("当前平台暂不支持本地 ZipVoice 离线语音".to_string())
}

pub async fn remove(
    _app: AppHandle,
    _state: tauri::State<'_, LocalTtsState>,
    _variant: Option<String>,
) -> Result<LocalTtsStatus, String> {
    Err("当前平台暂不支持本地 ZipVoice 离线语音".to_string())
}

pub async fn unload(_state: tauri::State<'_, LocalTtsState>) {}

pub async fn import_prompt(
    _app: AppHandle,
    _source_path: String,
    _voice_id: Option<String>,
) -> Result<String, String> {
    Err("当前平台暂不支持本地 ZipVoice 离线语音".to_string())
}

pub async fn save_recorded_prompt(
    _app: AppHandle,
    _voice_id: String,
    _wav_base64: String,
) -> Result<String, String> {
    Err("当前平台暂不支持本地 ZipVoice 离线语音".to_string())
}

pub async fn delete_prompt(_app: AppHandle, _voice_id: String) -> Result<(), String> {
    Err("当前平台暂不支持本地 ZipVoice 离线语音".to_string())
}

#[allow(dead_code)]
pub async fn synthesize_wav_bytes(
    _app: &AppHandle,
    _state: &LocalTtsState,
    _text: &str,
    _voice: &str,
    _custom_prompt_text: Option<&str>,
    _num_steps: Option<i32>,
) -> Result<Vec<u8>, String> {
    Err("当前平台暂不支持本地 ZipVoice 离线语音".to_string())
}

#[cfg(target_os = "ios")]
pub async fn synthesize_wav_bytes_cancellable(
    app: &AppHandle,
    state: &LocalTtsState,
    text: &str,
    voice: &str,
    custom_prompt_text: Option<&str>,
    num_steps: Option<i32>,
    _is_current: impl Fn() -> bool + Send + 'static,
) -> Result<Vec<u8>, String> {
    synthesize_wav_bytes(app, state, text, voice, custom_prompt_text, num_steps).await
}

#[allow(dead_code)]
pub async fn synthesize_wav_bytes_background_cancellable(
    app: &AppHandle,
    state: &LocalTtsState,
    text: &str,
    voice: &str,
    custom_prompt_text: Option<&str>,
    num_steps: Option<i32>,
    _is_current: impl Fn() -> bool + Send + 'static,
) -> Result<Vec<u8>, String> {
    synthesize_wav_bytes(app, state, text, voice, custom_prompt_text, num_steps).await
}

pub async fn synthesize(
    _app: AppHandle,
    _state: tauri::State<'_, LocalTtsState>,
    _text: String,
    _voice: String,
    _rate: f32,
    _custom_prompt_text: Option<String>,
    _num_steps: Option<i32>,
) -> Result<String, String> {
    Err("当前平台暂不支持本地 ZipVoice 离线语音".to_string())
}

pub async fn mic_start(_app: AppHandle) -> Result<(), String> {
    Err("当前平台暂不支持原生麦克风录音".to_string())
}

pub async fn mic_stop() -> Result<super::LocalMicRecordingResult, String> {
    Err("当前平台暂不支持原生麦克风录音".to_string())
}

pub async fn mic_cancel() -> Result<(), String> {
    Ok(())
}
