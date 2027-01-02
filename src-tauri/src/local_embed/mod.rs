//! Native local GGUF embedding runtime backed by Plip's shared `llama-server`
//! binary (zero duplicate runtime binaries, loopback-only `127.0.0.1`, random
//! 32-byte Bearer API key, and automatic 2-minute idle shutdown).
//!
//! Only enabled on desktop non-App-Store builds (`macos` / `windows` / `linux`
//! without `feature = "app-store"`). Mobile and App Store builds compile a
//! zero-warning stub that reports `supported: false` and never spawns
//! subprocesses.

use serde::Serialize;
use tauri::AppHandle;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalEmbedStatus {
    pub supported: bool,
    pub ready: bool,
    pub runtime_ready: bool,
    pub model_ready: bool,
    pub running: bool,
    pub runtime_path: Option<String>,
    pub models_dir: Option<String>,
    pub active_model: Option<String>,
    pub selected_model: Option<String>,
    pub available_models: Vec<String>,
    pub message: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalEmbedResponse {
    pub model_name: String,
    pub dimensions: usize,
    pub embeddings: Vec<Vec<f32>>,
}


#[cfg(all(
    any(target_os = "macos", target_os = "windows", target_os = "linux"),
    not(feature = "app-store")
))]
mod desktop_impl;

#[cfg(all(
    test,
    any(target_os = "macos", target_os = "windows", target_os = "linux"),
    not(feature = "app-store")
))]
mod tests;

#[cfg(not(all(
    any(target_os = "macos", target_os = "windows", target_os = "linux"),
    not(feature = "app-store")
)))]
mod stub_impl {
    use super::{LocalEmbedResponse, LocalEmbedStatus};
    use tauri::AppHandle;

    #[derive(Default)]
    pub struct LocalEmbedState;

    impl LocalEmbedState {
        pub fn new() -> Self {
            Self
        }

        pub fn shutdown(&self) {}
    }

    pub fn status(_app: &AppHandle, _state: &LocalEmbedState) -> LocalEmbedStatus {
        LocalEmbedStatus {
            supported: false,
            ready: false,
            runtime_ready: false,
            model_ready: false,
            running: false,
            runtime_path: None,
            models_dir: None,
            active_model: None,
            selected_model: None,
            available_models: Vec::new(),
            message: "Local GGUF embeddings are not supported on this build/platform.".to_string(),
        }
    }

    pub async fn embed_texts(
        _app: AppHandle,
        _state: tauri::State<'_, LocalEmbedState>,
        _texts: Vec<String>,
        _model_name: Option<String>,
        _normalize: Option<bool>,
    ) -> Result<LocalEmbedResponse, String> {
        Err("Local GGUF embeddings are not supported on this build/platform.".to_string())
    }

    pub fn shutdown(_state: &LocalEmbedState) -> Result<(), String> {
        Ok(())
    }
}

#[cfg(all(
    any(target_os = "macos", target_os = "windows", target_os = "linux"),
    not(feature = "app-store")
))]
use desktop_impl as platform;
#[cfg(not(all(
    any(target_os = "macos", target_os = "windows", target_os = "linux"),
    not(feature = "app-store")
)))]
use stub_impl as platform;

pub use platform::LocalEmbedState;

#[tauri::command]
pub fn local_embed_status(
    app: AppHandle,
    state: tauri::State<'_, LocalEmbedState>,
) -> LocalEmbedStatus {
    platform::status(&app, &state)
}

#[tauri::command]
pub async fn local_embed_texts(
    app: AppHandle,
    state: tauri::State<'_, LocalEmbedState>,
    texts: Vec<String>,
    model_name: Option<String>,
    normalize: Option<bool>,
) -> Result<LocalEmbedResponse, String> {
    platform::embed_texts(app, state, texts, model_name, normalize).await
}

#[tauri::command]
pub fn local_embed_shutdown(state: tauri::State<'_, LocalEmbedState>) -> Result<(), String> {
    platform::shutdown(&state)
}

