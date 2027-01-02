use base64::Engine as _;
use serde::Serialize;
use tauri::{AppHandle, Manager};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompactTtsAudioResult {
    pub audio_base64: String,
    pub mime: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalTtsStatus {
    pub supported: bool,
    pub ready: bool,
    pub installing: bool,
    pub runtime_ready: bool,
    pub model_ready: bool,
    pub removable: bool,
    pub custom_prompt_ready: bool,
    pub qwen3_supported: bool,
    pub model_variant: String,
    pub installed_variants: Vec<String>,
    pub message: String,
    pub progress: Option<LocalTtsProgress>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalMicRecordingResult {
    pub wav_base64: String,
    pub duration_sec: f64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalTtsProgress {
    pub stage: String,
    pub progress: f32,
    pub message: String,
}

// The native ZipVoice runtime ships for these targets. Every module that
// needs the sherpa runtime has to be gated with the same list, otherwise the
// crate fails to compile on the targets left out of it (Linux, Intel Macs,
// Android emulators).
#[cfg(any(
    all(target_os = "macos", target_arch = "aarch64"),
    all(target_os = "ios", target_arch = "aarch64"),
    all(target_os = "windows", target_arch = "x86_64"),
    target_os = "android"
))]
mod audio;
#[cfg(any(
    all(target_os = "macos", target_arch = "aarch64"),
    all(target_os = "ios", target_arch = "aarch64"),
    all(target_os = "windows", target_arch = "x86_64"),
    target_os = "android"
))]
mod ffi;
#[cfg(any(
    all(target_os = "macos", target_arch = "aarch64"),
    all(target_os = "ios", target_arch = "aarch64"),
    all(target_os = "windows", target_arch = "x86_64"),
    target_os = "android"
))]
mod text;
#[cfg(any(
    all(target_os = "macos", target_arch = "aarch64"),
    all(target_os = "ios", target_arch = "aarch64"),
    all(target_os = "windows", target_arch = "x86_64"),
    target_os = "android"
))]
mod memory;
#[cfg(any(
    all(target_os = "macos", target_arch = "aarch64"),
    all(target_os = "ios", target_arch = "aarch64"),
    all(target_os = "windows", target_arch = "x86_64"),
    target_os = "android"
))]
mod qwen3;
#[cfg(any(
    all(target_os = "macos", target_arch = "aarch64"),
    all(target_os = "ios", target_arch = "aarch64", plip_ios_sherpa_static)
))]
mod mic;
#[cfg(any(
    all(target_os = "macos", target_arch = "aarch64"),
    all(target_os = "ios", target_arch = "aarch64"),
    all(target_os = "windows", target_arch = "x86_64"),
    target_os = "android"
))]
mod native_impl;

#[cfg(not(any(
    all(target_os = "macos", target_arch = "aarch64"),
    all(target_os = "ios", target_arch = "aarch64"),
    all(target_os = "windows", target_arch = "x86_64"),
    target_os = "android"
)))]
mod fallback_impl;

#[cfg(not(any(
    all(target_os = "macos", target_arch = "aarch64"),
    all(target_os = "ios", target_arch = "aarch64"),
    all(target_os = "windows", target_arch = "x86_64"),
    target_os = "android"
)))]
use fallback_impl as platform;
#[cfg(any(
    all(target_os = "macos", target_arch = "aarch64"),
    all(target_os = "ios", target_arch = "aarch64"),
    all(target_os = "windows", target_arch = "x86_64"),
    target_os = "android"
))]
use native_impl as platform;

#[cfg(target_os = "ios")]
pub use platform::synthesize_wav_bytes_cancellable;
#[allow(unused_imports)]
pub use platform::{
    synthesize_wav_bytes, synthesize_wav_bytes_background_cancellable, LocalTtsState,
};

#[tauri::command]
pub fn local_tts_status(app: AppHandle, state: tauri::State<'_, LocalTtsState>) -> LocalTtsStatus {
    platform::status(&app, &state)
}

#[cfg(target_os = "ios")]
pub fn resume_pending_download(app: &AppHandle) {
    #[cfg(plip_ios_sherpa_static)]
    native_impl::resume_pending_download(app);
    #[cfg(not(plip_ios_sherpa_static))]
    let _ = app;
}

#[tauri::command]
pub async fn local_tts_install(
    app: AppHandle,
    state: tauri::State<'_, LocalTtsState>,
) -> Result<LocalTtsStatus, String> {
    platform::install(app, state).await
}

#[tauri::command]
pub async fn local_tts_set_model_variant(
    app: AppHandle,
    state: tauri::State<'_, LocalTtsState>,
    variant: String,
) -> Result<LocalTtsStatus, String> {
    platform::set_model_variant(app, state, variant).await
}

#[tauri::command]
pub async fn local_tts_remove(
    app: AppHandle,
    state: tauri::State<'_, LocalTtsState>,
    variant: Option<String>,
) -> Result<LocalTtsStatus, String> {
    platform::remove(app, state, variant).await
}

#[tauri::command]
pub async fn local_tts_unload(state: tauri::State<'_, LocalTtsState>) -> Result<(), String> {
    platform::unload(state).await;
    Ok(())
}

#[tauri::command]
pub async fn local_tts_import_prompt(
    app: AppHandle,
    source_path: String,
    voice_id: Option<String>,
) -> Result<String, String> {
    platform::import_prompt(app, source_path, voice_id).await
}

#[tauri::command]
pub async fn local_tts_save_recorded_prompt(
    app: AppHandle,
    voice_id: String,
    wav_base64: String,
) -> Result<String, String> {
    platform::save_recorded_prompt(app, voice_id, wav_base64).await
}

#[tauri::command]
pub async fn local_tts_delete_prompt(app: AppHandle, voice_id: String) -> Result<(), String> {
    platform::delete_prompt(app, voice_id).await
}

#[tauri::command]
pub async fn local_tts_synthesize(
    app: AppHandle,
    state: tauri::State<'_, LocalTtsState>,
    text: String,
    voice: String,
    rate: f32,
    custom_prompt_text: Option<String>,
    num_steps: Option<i32>,
) -> Result<String, String> {
    platform::synthesize(app, state, text, voice, rate, custom_prompt_text, num_steps).await
}

fn is_qwen3_voice_id(voice: &str) -> bool {
    matches!(
        voice.trim(),
        "serena" | "vivian" | "uncle_fu" | "dylan" | "eric" | "ryan" | "aiden" | "ono_anna" | "sohee"
    )
}

fn normalize_selectable_variant(raw: &str) -> &'static str {
    if raw.eq_ignore_ascii_case("qwen3") {
        "qwen3"
    } else {
        "fp32"
    }
}

/// Synthesize a single sentence using the local desktop TTS engine and transcode
/// to compact 32kbps MP3 when ffmpeg is available (falling back to WAV).
/// Automatically switches between installed ZipVoice (`fp32`) and Qwen3 (`qwen3`)
/// variants when requested by a remote mobile peer.
pub(crate) async fn synthesize_live_tts_audio(
    app: &AppHandle,
    text: &str,
    voice: &str,
    model_variant: Option<&str>,
    custom_prompt_text: Option<&str>,
    num_steps: Option<i32>,
) -> Result<(Vec<u8>, &'static str), String> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Err("empty_text".to_string());
    }
    let state = app.state::<LocalTtsState>();
    let mut current = platform::status(app, &state);
    if !current.supported {
        return Err("unsupported".to_string());
    }

    let requested_variant: &'static str = match model_variant {
        Some(v) if v.eq_ignore_ascii_case("qwen3") => "qwen3",
        Some(_) => "fp32",
        None if is_qwen3_voice_id(voice) => "qwen3",
        None => normalize_selectable_variant(&current.model_variant),
    };

    if normalize_selectable_variant(&current.model_variant) != requested_variant
        && current
            .installed_variants
            .iter()
            .any(|v| normalize_selectable_variant(v) == requested_variant)
    {
        current = platform::set_model_variant(
            app.clone(),
            state.clone(),
            requested_variant.to_string(),
        )
        .await?;
    }

    if !current.ready || normalize_selectable_variant(&current.model_variant) != requested_variant {
        return Err(if requested_variant == "qwen3" {
            "qwen3_not_ready".to_string()
        } else {
            "zipvoice_not_ready".to_string()
        });
    }

    let effective_steps = if requested_variant == "qwen3" {
        None
    } else {
        num_steps
    };
    let effective_prompt = if requested_variant == "qwen3" {
        None
    } else {
        custom_prompt_text
    };

    let wav_bytes = platform::synthesize_wav_bytes(
        app,
        &state,
        trimmed,
        voice,
        effective_prompt,
        effective_steps,
    )
    .await?;

    let app_for_mp3 = app.clone();
    let wav_for_mp3 = wav_bytes.clone();
    let maybe_mp3 = tokio::task::spawn_blocking(move || {
        crate::offline_audiobook::transcode_wav_to_mp3(&app_for_mp3, &wav_for_mp3)
    })
    .await
    .ok()
    .flatten();

    if let Some(mp3) = maybe_mp3 {
        Ok((mp3, "audio/mpeg"))
    } else {
        Ok((wav_bytes, "audio/wav"))
    }
}

#[tauri::command]
pub async fn local_tts_synthesize_compact(
    app: AppHandle,
    text: String,
    voice: String,
    model_variant: Option<String>,
    custom_prompt_text: Option<String>,
    num_steps: Option<i32>,
) -> Result<CompactTtsAudioResult, String> {
    let (bytes, mime) = synthesize_live_tts_audio(
        &app,
        &text,
        &voice,
        model_variant.as_deref(),
        custom_prompt_text.as_deref(),
        num_steps,
    )
    .await?;
    let audio_base64 = base64::engine::general_purpose::STANDARD.encode(bytes);
    Ok(CompactTtsAudioResult {
        audio_base64,
        mime: mime.to_string(),
    })
}

#[tauri::command]
pub async fn local_tts_mic_start(app: AppHandle) -> Result<(), String> {
    #[cfg(not(any(target_os = "android", target_os = "windows")))]
    {
        platform::mic_start(app).await
    }
    #[cfg(any(target_os = "android", target_os = "windows"))]
    {
        let _ = app;
        Err("当前平台通过系统网页视图录音".to_string())
    }
}

#[tauri::command]
pub async fn local_tts_mic_stop() -> Result<LocalMicRecordingResult, String> {
    #[cfg(not(any(target_os = "android", target_os = "windows")))]
    {
        platform::mic_stop().await
    }
    #[cfg(any(target_os = "android", target_os = "windows"))]
    {
        Err("当前平台通过系统网页视图录音".to_string())
    }
}

#[tauri::command]
pub async fn local_tts_mic_cancel() -> Result<(), String> {
    #[cfg(not(any(target_os = "android", target_os = "windows")))]
    {
        platform::mic_cancel().await
    }
    #[cfg(any(target_os = "android", target_os = "windows"))]
    {
        Ok(())
    }
}

