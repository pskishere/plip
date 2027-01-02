mod engine;
mod install;
mod prompts;
mod synth;

pub use install::{install, remove, set_model_variant, status};
#[cfg(plip_ios_sherpa_static)]
pub use install::resume_pending_download;
pub use prompts::{delete_prompt, import_prompt, save_recorded_prompt};
pub use synth::{
    synthesize, synthesize_wav_bytes, synthesize_wav_bytes_background_cancellable,
};
#[cfg(target_os = "ios")]
pub use synth::synthesize_wav_bytes_cancellable;

#[cfg(any(target_os = "macos", plip_ios_sherpa_static))]
pub(super) use super::mic::{mic_cancel, mic_start, mic_stop};

use super::audio::*;
use super::ffi::*;
#[cfg(any(plip_ios_sherpa_static, target_os = "windows", target_os = "android"))]
use super::memory::*;
use super::qwen3;
use super::LocalTtsProgress;
#[cfg(target_os = "windows")]
use libloading::Library;
use std::collections::HashMap;
use std::ffi::c_void;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use tauri::{AppHandle, Manager};
use tokio::sync::RwLock;

#[cfg(not(plip_ios_sherpa_static))]
#[allow(dead_code)]
pub(super) const SHERPA_VERSION: &str = "v1.13.8";

#[derive(Clone, Copy)]
pub(super) struct ZipVoiceModelSpec {
    pub(super) id: &'static str,
    pub(super) dir_name: &'static str,
    pub(super) asset: &'static crate::model_download::AssetSpec,
    pub(super) approx_mb: u32,
    /// Whether the weights on disk are quantized.
    ///
    /// Only the builds that ask for the size before the model is on the
    /// disk read this.
    #[cfg_attr(
        not(any(
            plip_ios_sherpa_static,
            target_os = "windows",
            target_os = "android"
        )),
        allow(dead_code)
    )]
    pub(super) quantized: bool,
}

pub(super) const LEGACY_COMPACT_DIR_NAME: &str = "sherpa-onnx-zipvoice-distill-int8-zh-en-emilia";

pub(super) const MODEL_VARIANTS: [ZipVoiceModelSpec; 1] = [ZipVoiceModelSpec {
    id: "fp32",
    dir_name: "sherpa-onnx-zipvoice-distill-fp32-zh-en-emilia",
    asset: &crate::model_download::ASSET_ZIPVOICE_FP32,
    approx_mb: 455,
    quantized: false,
}];

#[derive(Clone, Copy)]
pub(super) enum ModelVariantSelection {
    ZipVoice(&'static ZipVoiceModelSpec),
    Qwen3,
}

impl ModelVariantSelection {
    pub(super) fn id(self) -> &'static str {
        match self {
            Self::ZipVoice(spec) => spec.id,
            Self::Qwen3 => qwen3::QWEN3_VARIANT_ID,
        }
    }
}

pub(super) fn model_spec_by_id(id: &str) -> Option<&'static ZipVoiceModelSpec> {
    let normalized = match id {
        "full" | "compact" => "fp32",
        _ => id,
    };
    MODEL_VARIANTS.iter().find(|spec| spec.id == normalized)
}

pub(super) fn parse_model_variant(id: &str) -> Option<ModelVariantSelection> {
    let trimmed = id.trim();
    if trimmed == qwen3::QWEN3_VARIANT_ID {
        return qwen3::is_supported().then_some(ModelVariantSelection::Qwen3);
    }
    model_spec_by_id(trimmed).map(ModelVariantSelection::ZipVoice)
}

pub(super) fn selected_model_selection(base: &Path) -> ModelVariantSelection {
    let raw = std::fs::read_to_string(base.join("selected-model.txt")).unwrap_or_default();
    parse_model_variant(&raw).unwrap_or(ModelVariantSelection::ZipVoice(&MODEL_VARIANTS[0]))
}

pub(super) fn selected_model_variant(base: &Path) -> &'static ZipVoiceModelSpec {
    match selected_model_selection(base) {
        ModelVariantSelection::ZipVoice(spec) => spec,
        ModelVariantSelection::Qwen3 => &MODEL_VARIANTS[0],
    }
}

// Use the distilled model's four-step profile on mobile so lookahead keeps up.
pub(super) const ZIPVOICE_STEPS: i32 = if cfg!(any(target_os = "ios", target_os = "android")) {
    4
} else {
    6
};

#[cfg(target_os = "macos")]
pub(super) fn runtime_asset() -> &'static crate::model_download::AssetSpec {
    #[cfg(target_arch = "aarch64")]
    {
        &crate::model_download::ASSET_SHERPA_MACOS_ARM64
    }
    #[cfg(not(target_arch = "aarch64"))]
    {
        &crate::model_download::ASSET_SHERPA_MACOS_X64
    }
}

pub(super) struct CachedPromptWave {
    pub(super) samples: Vec<f32>,
    pub(super) sample_rate: i32,
    pub(super) fingerprint: [u8; 32],
    pub(super) normalized: NormalizedPromptCache,
}

pub(super) struct LoadedZipVoice {
    pub(super) tts: *const c_void,
    pub(super) destroy_tts: FnDestroyOfflineTts,
    pub(super) read_wave: FnReadWave,
    pub(super) free_wave: FnFreeWave,
    pub(super) generate: FnGenerateWithConfig,
    pub(super) destroy_audio: FnDestroyGeneratedAudio,
    pub(super) prompt_cache: HashMap<PathBuf, CachedPromptWave>,
    pub(super) is_compact: bool,
    pub(super) provider: &'static str,
    #[cfg(target_os = "windows")]
    pub(super) _library: Library,
}

// SAFETY: LoadedZipVoice is always accessed under a Mutex, and sherpa-onnx handles
// are thread-safe to transfer across threads when serialized.
unsafe impl Send for LoadedZipVoice {}

impl Drop for LoadedZipVoice {
    fn drop(&mut self) {
        if !self.tts.is_null() {
            unsafe { (self.destroy_tts)(self.tts) };
            self.tts = std::ptr::null();
        }
    }
}

/// Unload the resident ZipVoice ONNX engine after inactivity on every platform:
/// 90s on mobile (tight Jetsam/LMK budget) and 5 min on desktop (keeps pauses
/// instant while reclaiming ~350 MB – 1.1 GB when left idle in the background).
const ENGINE_IDLE_UNLOAD_SECS: u64 = if cfg!(any(target_os = "ios", target_os = "android")) {
    90
} else {
    300
};

/// Coordinates interactive foreground TTS (live playback & voice previews)
/// against background batch jobs (offline audiobook pack building).
///
/// macOS `pthread_mutex` uses unfair first-fit acquisition, so a tight
/// background chapter loop would otherwise starve foreground playback on
/// `LocalTtsState::engine`. Interactive requests increment `foreground_active`
/// via an RAII guard; background synthesis waits on the condvar until
/// `foreground_active == 0` before locking the engine.
pub(super) struct ForegroundPriorityGate {
    foreground_active: Mutex<usize>,
    cv: Condvar,
}

impl Default for ForegroundPriorityGate {
    fn default() -> Self {
        Self {
            foreground_active: Mutex::new(0),
            cv: Condvar::new(),
        }
    }
}

pub(super) struct ForegroundGuard {
    gate: Arc<ForegroundPriorityGate>,
}

impl Drop for ForegroundGuard {
    fn drop(&mut self) {
        if let Ok(mut count) = self.gate.foreground_active.lock() {
            *count = count.saturating_sub(1);
            if *count == 0 {
                self.gate.cv.notify_all();
            }
        }
    }
}

impl ForegroundPriorityGate {
    pub(super) fn enter_foreground(self: &Arc<Self>) -> ForegroundGuard {
        if let Ok(mut count) = self.foreground_active.lock() {
            *count = count.saturating_add(1);
        }
        ForegroundGuard {
            gate: Arc::clone(self),
        }
    }

    pub(super) fn wait_for_foreground_idle(
        &self,
        is_current: &(impl Fn() -> bool + ?Sized),
    ) -> bool {
        let Ok(mut count) = self.foreground_active.lock() else {
            return is_current();
        };
        while *count > 0 {
            if !is_current() {
                return false;
            }
            let Ok((next, _)) = self
                .cv
                .wait_timeout(count, std::time::Duration::from_millis(120))
            else {
                return is_current();
            };
            count = next;
        }
        is_current()
    }
}

pub(super) enum LoadedEngine {
    ZipVoice(LoadedZipVoice),
    Qwen3(qwen3::LoadedQwen3),
}

pub struct LocalTtsState {
    pub(super) engine: Arc<Mutex<Option<LoadedEngine>>>,
    pub(super) installing: Arc<AtomicBool>,
    pub(super) files: Arc<RwLock<()>>,
    pub(super) progress: Mutex<Option<LocalTtsProgress>>,
    idle_generation: Arc<AtomicU64>,
    idle_timer: Mutex<Option<tauri::async_runtime::JoinHandle<()>>>,
    pub(super) priority_gate: Arc<ForegroundPriorityGate>,
}

impl Drop for LocalTtsState {
    fn drop(&mut self) {
        self.shutdown();
    }
}

impl Default for LocalTtsState {
    fn default() -> Self {
        Self {
            engine: Arc::new(Mutex::new(None)),
            installing: Arc::new(AtomicBool::new(false)),
            files: Arc::new(RwLock::new(())),
            progress: Mutex::new(None),
            idle_generation: Arc::new(AtomicU64::new(0)),
            idle_timer: Mutex::new(None),
            priority_gate: Arc::new(ForegroundPriorityGate::default()),
        }
    }
}

impl LocalTtsState {
    pub(super) fn cancel_idle_unload(&self) -> u64 {
        let gen = self
            .idle_generation
            .fetch_add(1, Ordering::AcqRel)
            .wrapping_add(1);
        if let Ok(mut slot) = self.idle_timer.lock() {
            if let Some(prev) = slot.take() {
                prev.abort();
            }
        }
        gen
    }

    pub(super) fn schedule_idle_unload(&self) {
        let gen = self.cancel_idle_unload();
        let idle_gen = Arc::clone(&self.idle_generation);
        let engine_for_idle = Arc::clone(&self.engine);
        let handle = tauri::async_runtime::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_secs(ENGINE_IDLE_UNLOAD_SECS)).await;
            if idle_gen.load(Ordering::Acquire) != gen {
                return;
            }
            let taken = match engine_for_idle.try_lock() {
                Ok(mut guard) => {
                    if idle_gen.load(Ordering::Acquire) == gen {
                        guard.take()
                    } else {
                        None
                    }
                }
                Err(_) => None,
            };
            if let Some(loaded) = taken {
                // Drop the 350 MB – 1.1 GB ONNX session on a blocking thread so
                // Tokio async workers never stall during teardown.
                let _ = tauri::async_runtime::spawn_blocking(move || {
                    drop(loaded);
                })
                .await;
            }
        });
        if let Ok(mut slot) = self.idle_timer.lock() {
            if let Some(prev) = slot.replace(handle) {
                prev.abort();
            }
        }
    }

    pub fn shutdown(&self) {
        self.cancel_idle_unload();
        if let Ok(mut guard) = self.engine.lock() {
            *guard = None;
        }
    }

    /// Drop the resident ZipVoice ONNX engine if no synthesis is currently
    /// running, handing 350–1,000 MB back to the OS under memory pressure.
    pub fn release_if_idle(&self) {
        if let Ok(mut guard) = self.engine.try_lock() {
            if let Some(loaded) = guard.take() {
                drop(guard);
                self.cancel_idle_unload();
                tauri::async_runtime::spawn_blocking(move || {
                    drop(loaded);
                });
            }
        }
    }
}

pub async fn unload(state: tauri::State<'_, LocalTtsState>) {
    let gen = state.cancel_idle_unload();
    let idle_gen = Arc::clone(&state.idle_generation);
    let engine = Arc::clone(&state.engine);
    for _ in 0..16 {
        if idle_gen.load(Ordering::Acquire) != gen {
            return;
        }
        let taken = match engine.try_lock() {
            Ok(mut guard) => {
                if idle_gen.load(Ordering::Acquire) != gen {
                    return;
                }
                Some(guard.take())
            }
            Err(_) => None,
        };
        if let Some(loaded) = taken {
            if let Some(loaded) = loaded {
                let _ = tauri::async_runtime::spawn_blocking(move || {
                    drop(loaded);
                })
                .await;
            }
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
}

pub(super) fn base_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("无法获取应用目录: {e}"))?
        .join("local-tts");
    Ok(dir)
}

#[cfg(target_os = "macos")]
pub(super) fn runtime_dylib_path(base: &Path) -> PathBuf {
    base.join("runtime/lib/libsherpa-onnx-c-api.dylib")
}


pub(super) fn model_dir_for(base: &Path, spec: &ZipVoiceModelSpec) -> PathBuf {
    base.join("models").join(spec.dir_name)
}

pub(super) fn model_dir(base: &Path) -> PathBuf {
    model_dir_for(base, selected_model_variant(base))
}

pub(super) fn installed_zipvoice_variants(base: &Path) -> Vec<String> {
    MODEL_VARIANTS
        .iter()
        .filter(|spec| {
            let dir = model_dir_for(base, spec);
            zipvoice_model_files_ready(&dir) && dir.join("vocos_24khz.onnx").is_file()
        })
        .map(|spec| spec.id.to_string())
        .collect()
}

pub(super) fn installed_variants(base: &Path) -> Vec<String> {
    let mut list = installed_zipvoice_variants(base);
    if qwen3::is_supported() && qwen3::is_runtime_ready(base) && qwen3::is_model_ready(base) {
        list.push(qwen3::QWEN3_VARIANT_ID.to_string());
    }
    list
}

pub(super) fn existing_vocoder_path(base: &Path) -> Option<PathBuf> {
    MODEL_VARIANTS
        .iter()
        .map(|spec| model_dir_for(base, spec).join("vocos_24khz.onnx"))
        .find(|path| path.is_file())
}

#[cfg(plip_ios_sherpa_static)]
pub(super) fn ios_install_dir(base: &Path) -> PathBuf {
    base.join("background-install")
}

#[cfg(any(target_os = "android", target_os = "windows"))]
pub(super) fn portable_install_dir(base: &Path) -> PathBuf {
    base.join("portable-install")
}

pub(super) fn download_archives(base: &Path) -> impl Iterator<Item = PathBuf> + '_ {
    #[cfg(not(target_os = "macos"))]
    let archives = ["zipvoice.tar.bz2"];
    #[cfg(target_os = "macos")]
    let archives = ["zipvoice.tar.bz2", "runtime.tar.bz2"];
    archives.into_iter().flat_map(move |name| {
        let archive = base.join(name);
        [archive.with_extension("part"), archive]
    })
}

pub(super) fn has_downloads(base: &Path) -> bool {
    #[cfg(plip_ios_sherpa_static)]
    if ios_install_dir(base).exists() {
        return true;
    }
    #[cfg(any(target_os = "android", target_os = "windows"))]
    if portable_install_dir(base).exists() {
        return true;
    }
    MODEL_VARIANTS
        .iter()
        .any(|spec| model_dir_for(base, spec).exists())
        || base.join("models").join(LEGACY_COMPACT_DIR_NAME).exists()
        || (cfg!(any(target_os = "macos", target_os = "windows"))
            && base.join("runtime").exists())
        || download_archives(base).any(|path| path.exists())
        || qwen3::has_downloads(base)
}

pub(super) fn custom_prompt_path(base: &Path) -> PathBuf {
    base.join("prompts/custom.wav")
}

pub(super) fn is_runtime_ready(base: &Path) -> bool {
    #[cfg(target_os = "macos")]
    {
        runtime_dylib_path(base).is_file()
            && base.join("runtime/lib/libonnxruntime.dylib").is_file()
    }
    #[cfg(target_os = "windows")]
    {
        let dir = base.join("runtime/lib");
        engine::WINDOWS_RUNTIME_LIBRARIES
            .iter()
            .all(|name| dir.join(name).is_file())
    }
    #[cfg(target_os = "android")]
    {
        engine::resident_library(base).is_ok()
    }
    #[cfg(plip_ios_sherpa_static)]
    {
        let _ = base;
        true
    }
}

pub(super) fn is_model_ready(base: &Path) -> bool {
    let dir = model_dir(base);
    zipvoice_model_files_ready(&dir) && dir.join("vocos_24khz.onnx").is_file()
}

pub(super) fn zipvoice_encoder_decoder_paths(dir: &Path) -> Option<(PathBuf, PathBuf)> {
    let encoder = ["encoder.int8.onnx", "encoder.onnx"]
        .into_iter()
        .map(|name| dir.join(name))
        .find(|path| path.is_file())?;
    let decoder = ["decoder.int8.onnx", "decoder.onnx"]
        .into_iter()
        .map(|name| dir.join(name))
        .find(|path| path.is_file())?;
    Some((encoder, decoder))
}

pub(super) fn zipvoice_model_files_ready(dir: &Path) -> bool {
    zipvoice_encoder_decoder_paths(dir).is_some()
        && dir.join("tokens.txt").is_file()
        && dir.join("lexicon.txt").is_file()
        && dir.join("espeak-ng-data").is_dir()
}


/// The weight files the engine loads: encoder, decoder and the vocoder.
///
/// The answer carries whether the weights are quantized, because that decides
/// how much heap the runtime needs for them.
pub(super) fn model_weight_bytes(dir: &Path) -> (u64, bool) {
    fn file_len(path: &Path) -> u64 {
        std::fs::metadata(path).map(|meta| meta.len()).unwrap_or(0)
    }
    let mut total = 0;
    let mut quantized = false;
    if let Some((encoder, decoder)) = zipvoice_encoder_decoder_paths(dir) {
        total += file_len(&encoder) + file_len(&decoder);
        quantized = encoder
            .file_name()
            .and_then(|name| name.to_str())
            .map(|name| name.contains("int8"))
            .unwrap_or(false);
    }
    (
        total + file_len(&dir.join("vocos_24khz.onnx")),
        quantized,
    )
}

/// The weight size of a variant that is not installed yet.
///
/// Only the phones and the portable builds ask this before the model is
/// on the disk; a desktop measures the weights it already has.
#[cfg(any(plip_ios_sherpa_static, target_os = "windows", target_os = "android"))]
pub(super) fn spec_weight_bytes(spec: &ZipVoiceModelSpec) -> (u64, bool) {
    (
        spec.approx_mb as u64 * 1024 * 1024 + VOCODER_SIZE_BYTES,
        spec.quantized,
    )
}

pub(super) fn audio_cache_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|path| path.join("tts_cache"))
        .map_err(|error| error.to_string())
}

