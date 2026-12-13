use serde::Serialize;
use tauri::AppHandle;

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
mod native_impl {
    use super::audio::*;
    use super::ffi::*;
    use super::text::*;
    use super::{LocalTtsProgress, LocalTtsStatus};
    use base64::Engine;
    #[cfg(not(plip_ios_sherpa_static))]
    use libloading::Library;
    #[cfg(any(unix, test))]
    use sha2::{Digest, Sha256};
    use std::collections::HashMap;
    use std::ffi::{c_void, CString};
    use std::io::Write;
    use std::path::{Path, PathBuf};
    #[cfg(target_os = "macos")]
    use std::process::Command;
    use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
    #[cfg(not(target_os = "windows"))]
    use std::sync::OnceLock;
    use std::sync::{Arc, Mutex};
    use tauri::{AppHandle, Emitter, Manager};
    use tokio::sync::RwLock;

    // Keep the bundled Android library and the macOS Objective-C classes resident.
    #[cfg(any(target_os = "macos", target_os = "android"))]
    static LOADED_LIB: OnceLock<Library> = OnceLock::new();

    #[cfg(not(any(plip_ios_sherpa_static, target_os = "android")))]
    const SHERPA_VERSION: &str = "v1.13.8";

    #[derive(Clone, Copy)]
    struct ZipVoiceModelSpec {
        id: &'static str,
        dir_name: &'static str,
        url: &'static str,
        #[cfg_attr(target_os = "macos", allow(dead_code))]
        size: u64,
        #[cfg_attr(target_os = "macos", allow(dead_code))]
        sha256: &'static str,
        approx_mb: u32,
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
        quantized: bool,
    }

    const MODEL_VARIANTS: [ZipVoiceModelSpec; 2] = [
        ZipVoiceModelSpec {
            id: "compact",
            dir_name: "sherpa-onnx-zipvoice-distill-int8-zh-en-emilia",
            url: "https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/sherpa-onnx-zipvoice-distill-int8-zh-en-emilia.tar.bz2",
            size: 109_162_785,
            sha256: "77219c8b40f4ee8d73a7f902305ff6c1128ef9b54461c41b4ca6ed890b6c2803",
            approx_mb: 104,
            quantized: true,
        },
        ZipVoiceModelSpec {
            id: "fp32",
            dir_name: "sherpa-onnx-zipvoice-distill-fp32-zh-en-emilia",
            url: "https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/sherpa-onnx-zipvoice-distill-fp32-zh-en-emilia.tar.bz2",
            size: 477_800_463,
            sha256: "3b6729d03bf4ba64deeec113048bdbbe55dbc30580b609be76342e0099fd23a8",
            approx_mb: 455,
            quantized: false,
        },
    ];

    fn model_spec_by_id(id: &str) -> Option<&'static ZipVoiceModelSpec> {
        let normalized = if id == "full" { "fp32" } else { id };
        MODEL_VARIANTS.iter().find(|spec| spec.id == normalized)
    }

    fn selected_model_variant(base: &Path) -> &'static ZipVoiceModelSpec {
        let raw = std::fs::read_to_string(base.join("selected-model.txt")).unwrap_or_default();
        model_spec_by_id(raw.trim()).unwrap_or(&MODEL_VARIANTS[0])
    }

    const VOCODER_URL: &str =
        "https://github.com/k2-fsa/sherpa-onnx/releases/download/vocoder-models/vocos_24khz.onnx";
    // Use the distilled model's four-step profile on mobile so lookahead keeps up.
    const ZIPVOICE_STEPS: i32 = if cfg!(any(target_os = "ios", target_os = "android")) {
        4
    } else {
        6
    };

    #[cfg(target_os = "macos")]
    fn runtime_url() -> &'static str {
        #[cfg(target_arch = "aarch64")]
        {
            "https://github.com/k2-fsa/sherpa-onnx/releases/download/v1.13.8/sherpa-onnx-v1.13.8-osx-arm64-shared-lib.tar.bz2"
        }
        #[cfg(not(target_arch = "aarch64"))]
        {
            "https://github.com/k2-fsa/sherpa-onnx/releases/download/v1.13.8/sherpa-onnx-v1.13.8-osx-x64-shared-lib.tar.bz2"
        }
    }

    struct CachedPromptWave {
        samples: Vec<f32>,
        sample_rate: i32,
        fingerprint: [u8; 32],
        normalized: HashMap<i32, Vec<f32>>,
    }

    struct LoadedZipVoice {
        tts: *const c_void,
        destroy_tts: FnDestroyOfflineTts,
        read_wave: FnReadWave,
        free_wave: FnFreeWave,
        generate: FnGenerateWithConfig,
        destroy_audio: FnDestroyGeneratedAudio,
        prompt_cache: HashMap<PathBuf, CachedPromptWave>,
        is_compact: bool,
        provider: &'static str,
        #[cfg(target_os = "windows")]
        _library: Library,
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

    pub struct LocalTtsState {
        engine: Arc<Mutex<Option<LoadedZipVoice>>>,
        installing: Arc<AtomicBool>,
        files: Arc<RwLock<()>>,
        progress: Mutex<Option<LocalTtsProgress>>,
        idle_generation: Arc<AtomicU64>,
    }

    impl Default for LocalTtsState {
        fn default() -> Self {
            Self {
                engine: Arc::new(Mutex::new(None)),
                installing: Arc::new(AtomicBool::new(false)),
                files: Arc::new(RwLock::new(())),
                progress: Mutex::new(None),
                idle_generation: Arc::new(AtomicU64::new(0)),
            }
        }
    }

    impl LocalTtsState {
        pub fn shutdown(&self) {
            if let Ok(mut guard) = self.engine.lock() {
                *guard = None;
            }
        }

        /// Drop the resident ZipVoice ONNX engine if no synthesis is currently
        /// running, handing 350–1,000 MB back to the OS under memory pressure.
        pub fn release_if_idle(&self) {
            if let Ok(mut guard) = self.engine.try_lock() {
                *guard = None;
            }
        }
    }

    fn base_dir(app: &AppHandle) -> Result<PathBuf, String> {
        let dir = app
            .path()
            .app_data_dir()
            .map_err(|e| format!("无法获取应用目录: {e}"))?
            .join("local-tts");
        Ok(dir)
    }

    #[cfg(target_os = "macos")]
    fn runtime_dylib_path(base: &Path) -> PathBuf {
        base.join("runtime/lib/libsherpa-onnx-c-api.dylib")
    }

    #[cfg(target_os = "windows")]
    const WINDOWS_RUNTIME_LIBRARIES: [&str; 3] = [
        "sherpa-onnx-c-api.dll",
        "onnxruntime.dll",
        "onnxruntime_providers_shared.dll",
    ];

    #[cfg(target_os = "windows")]
    fn load_windows_library(dir: &Path) -> Result<Library, String> {
        crate::sherpa_runtime::load(dir)
    }

    #[cfg(any(target_os = "macos", target_os = "android"))]
    fn resident_library(base: &Path) -> Result<&'static Library, String> {
        if let Some(library) = LOADED_LIB.get() {
            return Ok(library);
        }
        #[cfg(target_os = "macos")]
        let path = runtime_dylib_path(base);
        #[cfg(target_os = "android")]
        let path = {
            let _ = base;
            PathBuf::from("libsherpa-onnx-c-api.so")
        };
        let library = unsafe { Library::new(path) }
            .map_err(|error| format!("加载 sherpa-onnx 运行库失败: {error}"))?;
        Ok(LOADED_LIB.get_or_init(|| library))
    }

    fn model_dir_for(base: &Path, spec: &ZipVoiceModelSpec) -> PathBuf {
        base.join("models").join(spec.dir_name)
    }

    fn model_dir(base: &Path) -> PathBuf {
        model_dir_for(base, selected_model_variant(base))
    }

    fn installed_variants(base: &Path) -> Vec<String> {
        MODEL_VARIANTS
            .iter()
            .filter(|spec| {
                let dir = model_dir_for(base, spec);
                zipvoice_model_files_ready(&dir) && dir.join("vocos_24khz.onnx").is_file()
            })
            .map(|spec| spec.id.to_string())
            .collect()
    }

    fn existing_vocoder_path(base: &Path) -> Option<PathBuf> {
        MODEL_VARIANTS
            .iter()
            .map(|spec| model_dir_for(base, spec).join("vocos_24khz.onnx"))
            .find(|path| path.is_file())
    }

    #[cfg(plip_ios_sherpa_static)]
    fn ios_install_dir(base: &Path) -> PathBuf {
        base.join("background-install")
    }

    #[cfg(any(target_os = "android", target_os = "windows"))]
    fn portable_install_dir(base: &Path) -> PathBuf {
        base.join("portable-install")
    }

    fn download_archives(base: &Path) -> impl Iterator<Item = PathBuf> + '_ {
        #[cfg(not(target_os = "macos"))]
        let archives = ["zipvoice.tar.bz2"];
        #[cfg(target_os = "macos")]
        let archives = ["zipvoice.tar.bz2", "runtime.tar.bz2"];
        archives.into_iter().flat_map(move |name| {
            let archive = base.join(name);
            [archive.with_extension("part"), archive]
        })
    }

    fn has_downloads(base: &Path) -> bool {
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
            || (cfg!(any(target_os = "macos", target_os = "windows"))
                && base.join("runtime").exists())
            || download_archives(base).any(|path| path.exists())
    }

    fn custom_prompt_path(base: &Path) -> PathBuf {
        base.join("prompts/custom.wav")
    }

    fn is_runtime_ready(base: &Path) -> bool {
        #[cfg(target_os = "macos")]
        {
            runtime_dylib_path(base).is_file()
                && base.join("runtime/lib/libonnxruntime.dylib").is_file()
        }
        #[cfg(target_os = "windows")]
        {
            let dir = base.join("runtime/lib");
            WINDOWS_RUNTIME_LIBRARIES
                .iter()
                .all(|name| dir.join(name).is_file())
        }
        #[cfg(target_os = "android")]
        {
            resident_library(base).is_ok()
        }
        #[cfg(plip_ios_sherpa_static)]
        {
            let _ = base;
            true
        }
    }

    fn is_model_ready(base: &Path) -> bool {
        let dir = model_dir(base);
        zipvoice_model_files_ready(&dir) && dir.join("vocos_24khz.onnx").is_file()
    }

    fn zipvoice_encoder_decoder_paths(dir: &Path) -> Option<(PathBuf, PathBuf)> {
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

    fn zipvoice_model_files_ready(dir: &Path) -> bool {
        zipvoice_encoder_decoder_paths(dir).is_some()
            && dir.join("tokens.txt").is_file()
            && dir.join("lexicon.txt").is_file()
            && dir.join("espeak-ng-data").is_dir()
    }

    const DEFAULT_PRESET_VOICE: &str = "gentle-female";
    const PROMPT_GENTLE_FEMALE: &[u8] =
        include_bytes!("../../resources/zipvoice_prompts/gentle-female.wav");
    const PROMPT_CALM_MALE: &[u8] =
        include_bytes!("../../resources/zipvoice_prompts/calm-male.wav");
    const PROMPT_DEEP_EN_MALE: &[u8] =
        include_bytes!("../../resources/zipvoice_prompts/deep-en-male.wav");
    const PROMPT_BRITISH_FEMALE: &[u8] =
        include_bytes!("../../resources/zipvoice_prompts/british-female.wav");
    const PROMPT_BRITISH_MALE: &[u8] =
        include_bytes!("../../resources/zipvoice_prompts/british-male.wav");
    const PROMPT_WARM_EN_MALE: &[u8] =
        include_bytes!("../../resources/zipvoice_prompts/warm-en-male.wav");
    const PROMPT_YOUTH_MALE: &[u8] =
        include_bytes!("../../resources/zipvoice_prompts/youth-male.wav");
    const PROMPT_TW_FEMALE: &[u8] =
        include_bytes!("../../resources/zipvoice_prompts/tw-female.wav");
    const PROMPT_US_FEMALE: &[u8] =
        include_bytes!("../../resources/zipvoice_prompts/us-female.wav");
    const PROMPT_PODCAST_MALE: &[u8] =
        include_bytes!("../../resources/zipvoice_prompts/podcast-male.wav");

    fn ensure_embedded_prompt(base: &Path, filename: &str, bytes: &[u8]) -> Option<PathBuf> {
        let dir = base.join("prompts");
        std::fs::create_dir_all(&dir).ok()?;
        let path = dir.join(filename);
        let up_to_date = std::fs::metadata(&path)
            .map(|m| m.is_file() && m.len() == bytes.len() as u64)
            .unwrap_or(false);
        if !up_to_date {
            let mut tmp = tempfile::NamedTempFile::new_in(&dir).ok()?;
            tmp.write_all(bytes).ok()?;
            tmp.persist(&path).ok()?;
        }
        Some(path)
    }

    fn preset_prompt(
        base: &Path,
        model_root: &Path,
        voice: &str,
    ) -> Option<(PathBuf, &'static str)> {
        let wavs = model_root.join("test_wavs");
        match voice {
            "news-female" => Some((
                wavs.join("news-female.wav"),
                "各位村民, 大家新年好! 近期, 湖北省武汉市等多个地区",
            )),
            DEFAULT_PRESET_VOICE => Some((
                ensure_embedded_prompt(base, "gentle-female.wav", PROMPT_GENTLE_FEMALE)?,
                "希望你以后能够做的比我还好哟。",
            )),
            "calm-male" => Some((
                ensure_embedded_prompt(base, "calm-male.wav", PROMPT_CALM_MALE)?,
                "在那之后完全收购那家公司，因此保持管理层的一致性。",
            )),
            "deep-en-male" => Some((
                ensure_embedded_prompt(base, "deep-en-male.wav", PROMPT_DEEP_EN_MALE)?,
                "Some call me nature, others call me mother nature.",
            )),
            "british-female" => Some((
                ensure_embedded_prompt(base, "british-female.wav", PROMPT_BRITISH_FEMALE)?,
                "Six spoons of fresh snow peas, five thick slabs of blue cheese, and maybe a snack for her brother Bob.",
            )),
            "british-male" => Some((
                ensure_embedded_prompt(base, "british-male.wav", PROMPT_BRITISH_MALE)?,
                "The difference in the rainbow depends considerably upon the size of the drops.",
            )),
            "warm-en-male" => Some((
                ensure_embedded_prompt(base, "warm-en-male.wav", PROMPT_WARM_EN_MALE)?,
                "Six spoons of fresh snow peas, five thick slabs of blue cheese, and maybe a snack for her brother Bob.",
            )),
            "leijun" => Some((
                wavs.join("leijun-1.wav"),
                "那还是三十六年前, 一九八七年. 我呢考上了武汉大学的计算机系.",
            )),
            "youth-male" => Some((
                ensure_embedded_prompt(base, "youth-male.wav", PROMPT_YOUTH_MALE)?,
                "清晨的阳光照在书页上，每一段文字都像一次安静而真诚的相遇。",
            )),
            "tw-female" => Some((
                ensure_embedded_prompt(base, "tw-female.wav", PROMPT_TW_FEMALE)?,
                "夜晚靜下來以後，翻開幾頁喜歡的書，心情也會慢慢變得平靜。",
            )),
            "us-female" => Some((
                ensure_embedded_prompt(base, "us-female.wav", PROMPT_US_FEMALE)?,
                "A good book turns an ordinary quiet afternoon into a journey you never want to rush.",
            )),
            "podcast-male" => Some((
                ensure_embedded_prompt(base, "podcast-male.wav", PROMPT_PODCAST_MALE)?,
                "Every great story begins with a single curious question that invites you to look a little closer.",
            )),
            _ => None,
        }
    }

    fn candidate_providers(is_compact: bool) -> &'static [&'static str] {
        #[cfg(target_os = "macos")]
        {
            // FP32 HD models benefit from CoreML (Apple GPU / Neural Engine) with automatic CPU fallback.
            // INT8 compact models run faster and cleaner on Apple Silicon NEON CPU without CoreML quant copies.
            if is_compact {
                &["cpu"]
            } else {
                &["coreml", "cpu"]
            }
        }
        #[cfg(target_os = "ios")]
        {
            // iOS runs the HD model on the CPU as well. Turning its 455 MB decoder into a
            // CoreML model while the app is running needs more memory than a phone can
            // spare, and the system kills the app in the middle of it.
            let _ = is_compact;
            &["cpu"]
        }
        #[cfg(target_os = "windows")]
        {
            let _ = is_compact;
            &["directml", "cuda", "cpu"]
        }
        #[cfg(target_os = "linux")]
        {
            let _ = is_compact;
            &["cuda", "cpu"]
        }
        #[cfg(target_os = "android")]
        {
            let _ = is_compact;
            &["cpu"]
        }
    }

    fn optimal_cpu_threads() -> i32 {
        let cores = std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(4);
        #[cfg(any(target_os = "ios", target_os = "android"))]
        {
            (cores / 2).clamp(2, 4) as i32
        }
        #[cfg(not(any(target_os = "ios", target_os = "android")))]
        {
            (cores / 2).clamp(2, 6) as i32
        }
    }

    /// The room kept on top of the engine for the reader, the WebView and the system.
    const MEMORY_RESERVE_BYTES: u64 = 256 * 1024 * 1024;

    /// The size of the vocoder that every model needs.
    #[cfg(any(
        plip_ios_sherpa_static,
        target_os = "windows",
        target_os = "android",
        test
    ))]
    const VOCODER_SIZE_BYTES: u64 = 54_157_409;

    /// Weights from this size on belong to the HD model.
    const HD_MODEL_WEIGHT_BYTES: u64 = 300 * 1024 * 1024;

    /// The RAM a phone needs before the HD model is worth trying.
    ///
    /// The HD engine holds about a gigabyte of memory while it runs, and a phone
    /// that is asked for more than it can give is killed by the system instead of
    /// reporting the problem, so a small phone never starts the HD engine at all.
    const HD_MODEL_MIN_DEVICE_RAM_BYTES: u64 = 6 * 1024 * 1024 * 1024;

    /// Peak RAM the engine needs while loaded and synthesizing a mobile-bounded clause.
    ///
    /// Measured against real sherpa-onnx ZipVoice weights on Apple Silicon:
    /// - fp32 HD (509 MB weights): ~692 MB loaded + ~360 MB inference arena (~2.0x weights).
    /// - int8 compact (176 MB weights): ~401 MB loaded + ~350 MB inference arena (~2.1x+ weights).
    fn engine_memory_estimate_bytes(weight_bytes: u64, quantized: bool) -> u64 {
        if quantized {
            weight_bytes * 2 + weight_bytes / 10
        } else {
            weight_bytes * 2
        }
    }

    /// Extra headroom needed while running a synthesis pass on an already-loaded engine.
    fn synthesis_headroom_bytes(is_compact: bool) -> u64 {
        let inference_peak = if is_compact {
            320 * 1024 * 1024
        } else {
            420 * 1024 * 1024
        };
        inference_peak + 128 * 1024 * 1024
    }

    /// The weight files the engine loads: encoder, decoder and the vocoder.
    ///
    /// The answer carries whether the weights are quantized, because that decides
    /// how much heap the runtime needs for them.
    fn model_weight_bytes(dir: &Path) -> (u64, bool) {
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
    #[cfg(any(
        plip_ios_sherpa_static,
        target_os = "windows",
        target_os = "android",
        test
    ))]
    fn spec_weight_bytes(spec: &ZipVoiceModelSpec) -> (u64, bool) {
        (
            spec.approx_mb as u64 * 1024 * 1024 + VOCODER_SIZE_BYTES,
            spec.quantized,
        )
    }

    /// The memory the engine needs, plus the room the app itself needs.
    fn required_memory_bytes(weight_bytes: u64, quantized: bool) -> u64 {
        engine_memory_estimate_bytes(weight_bytes, quantized) + MEMORY_RESERVE_BYTES
    }

    /// Whether the device has the room for the engine.
    fn memory_budget_satisfied(required: u64, available: Option<u64>) -> bool {
        match available {
            Some(available) => available >= required,
            None => true,
        }
    }

    /// The error a phone gets when it cannot hold the engine.
    fn memory_budget_message(required: u64, available: u64) -> String {
        format!(
            "设备内存不足：离线语音约需 {} MB，当前可用 {} MB，请改用轻量版离线语音",
            required / (1024 * 1024),
            available / (1024 * 1024),
        )
    }

    /// The error a phone gets when it is too small for the HD model at all.
    fn device_ram_message(required: u64, device_ram: u64) -> String {
        format!(
            "设备内存不足：高清版离线语音需要 {} MB 内存的设备，本机只有 {} MB，请改用轻量版离线语音",
            required / (1024 * 1024),
            device_ram / (1024 * 1024),
        )
    }

    /// The memory the device can still hand to this app.
    #[cfg(target_os = "android")]
    fn available_memory_bytes() -> Option<u64> {
        meminfo_bytes("MemAvailable:")
    }

    #[cfg(target_os = "ios")]
    fn available_memory_bytes() -> Option<u64> {
        extern "C" {
            fn plip_ios_available_memory() -> u64;
        }
        Some(unsafe { plip_ios_available_memory() })
    }

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    fn available_memory_bytes() -> Option<u64> {
        None
    }

    /// How much RAM the device has in total.
    #[cfg(target_os = "android")]
    fn device_ram_bytes() -> Option<u64> {
        meminfo_bytes("MemTotal:")
    }

    #[cfg(target_os = "ios")]
    fn device_ram_bytes() -> Option<u64> {
        extern "C" {
            fn plip_ios_physical_memory() -> u64;
        }
        let ram = unsafe { plip_ios_physical_memory() };
        (ram > 0).then_some(ram)
    }

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    fn device_ram_bytes() -> Option<u64> {
        None
    }

    /// Read one of the counters in /proc/meminfo.
    #[cfg(target_os = "android")]
    fn meminfo_bytes(key: &str) -> Option<u64> {
        let info = std::fs::read_to_string("/proc/meminfo").ok()?;
        info.lines().find_map(|line| {
            let rest = line.strip_prefix(key)?;
            let kilobytes: u64 = rest.split_whitespace().next()?.parse().ok()?;
            Some(kilobytes * 1024)
        })
    }

    /// The RAM the device needs before the HD model is tried at all.
    fn hd_model_min_device_ram_bytes(weight_bytes: u64) -> Option<u64> {
        if weight_bytes >= HD_MODEL_WEIGHT_BYTES {
            Some(HD_MODEL_MIN_DEVICE_RAM_BYTES)
        } else {
            None
        }
    }

    /// Refuse to build an engine the phone cannot hold.
    ///
    /// Only phones answer this. A desktop has the room for the HD model, and a phone
    /// that runs out of memory is killed by the system long before it can report the
    /// problem itself, so the engine is refused with a readable error instead.
    fn ensure_memory_budget(weight_bytes: u64, quantized: bool) -> Result<(), String> {
        if let (Some(min_device_ram), Some(device_ram)) = (
            hd_model_min_device_ram_bytes(weight_bytes),
            device_ram_bytes(),
        ) {
            if device_ram < min_device_ram {
                return Err(device_ram_message(min_device_ram, device_ram));
            }
        }
        let required = required_memory_bytes(weight_bytes, quantized);
        let available = available_memory_bytes();
        if !memory_budget_satisfied(required, available) {
            return Err(memory_budget_message(required, available.unwrap_or_default()));
        }
        Ok(())
    }

    /// `espeak-ng` bundled inside sherpa-onnx copies `data_dir` into a fixed
    /// `N_PATH_HOME = 160` byte buffer and appends internal subpaths such as
    /// `"/phontab"` or `"/voices/!v/..."`. When the model directory exceeds
    /// that limit — which happens on every real iOS device (~184 bytes) and
    /// iOS Simulator (~278 bytes) — `espeak-ng` falls back to
    /// `/usr/share/espeak-ng-data/phontab` and calls `exit(1)`, terminating
    /// the app with no crash report.
    ///
    /// Keep the FFI path <= 110 bytes via a short symlink in `temp_dir()`
    /// (real iOS ~96 bytes, Android ~45 bytes), falling back to `/tmp` when
    /// `temp_dir()` itself is deep (iOS Simulator).
    const ESPEAK_DATA_DIR_MAX_BYTES: usize = 110;

    fn resolve_espeak_data_dir(espeak_dir: &Path) -> Result<PathBuf, String> {
        if !espeak_dir.join("phontab").is_file() {
            return Err("离线语音音素数据缺失（espeak-ng-data），请重新下载语音包".to_string());
        }
        let raw = espeak_dir.to_string_lossy();
        if raw.len() <= ESPEAK_DATA_DIR_MAX_BYTES {
            return Ok(espeak_dir.to_path_buf());
        }

        #[cfg(unix)]
        {
            let mut hasher = Sha256::new();
            hasher.update(raw.as_bytes());
            let digest = hasher.finalize();
            let tag = format!("e{:02x}{:02x}{:02x}", digest[0], digest[1], digest[2]);

            let candidates = [
                std::env::temp_dir().join(&tag),
                PathBuf::from("/tmp").join(format!("p{tag}")),
            ];
            for candidate in candidates {
                if candidate.to_string_lossy().len() > ESPEAK_DATA_DIR_MAX_BYTES {
                    continue;
                }
                if let Some(parent) = candidate.parent() {
                    let _ = std::fs::create_dir_all(parent);
                }
                let already_valid = std::fs::symlink_metadata(&candidate).is_ok_and(|meta| {
                    meta.file_type().is_symlink()
                        && std::fs::read_link(&candidate)
                            .is_ok_and(|target| target == espeak_dir)
                });
                if !already_valid {
                    if let Ok(meta) = std::fs::symlink_metadata(&candidate) {
                        if meta.file_type().is_dir() {
                            let _ = std::fs::remove_dir_all(&candidate);
                        } else {
                            let _ = std::fs::remove_file(&candidate);
                        }
                    }
                    if std::os::unix::fs::symlink(espeak_dir, &candidate).is_err() {
                        continue;
                    }
                }
                if candidate.join("phontab").is_file() {
                    return Ok(candidate);
                }
            }
            Err(format!(
                "离线语音数据路径过长（{} 字节）且无法建立短链接",
                raw.len()
            ))
        }

        #[cfg(not(unix))]
        {
            Ok(espeak_dir.to_path_buf())
        }
    }

    fn load_engine_with_providers(
        base: &Path,
        providers: &[&'static str],
    ) -> Result<LoadedZipVoice, String> {
        let dir = model_dir(base);
        if !is_model_ready(base) {
            return Err("未安装离线语音包，请先下载".to_string());
        }
        // The engine holds the weights in memory, so a phone that cannot hold them
        // is refused here rather than killed by the system halfway through.
        let (weight_bytes, quantized) = model_weight_bytes(&dir);
        ensure_memory_budget(weight_bytes, quantized)?;

        #[cfg(any(target_os = "macos", target_os = "android"))]
        let library = resident_library(base)?;
        #[cfg(target_os = "windows")]
        let library = load_windows_library(&base.join("runtime/lib"))?;
        #[cfg(not(plip_ios_sherpa_static))]
        let (create_tts, destroy_tts, read_wave, free_wave, generate, destroy_audio) = {
            unsafe {
                let create_tts: FnCreateOfflineTts = *library
                    .get(b"SherpaOnnxCreateOfflineTts\0")
                    .map_err(|e| format!("缺少符号 SherpaOnnxCreateOfflineTts: {e}"))?;
                let destroy_tts: FnDestroyOfflineTts = *library
                    .get(b"SherpaOnnxDestroyOfflineTts\0")
                    .map_err(|e| format!("缺少符号 SherpaOnnxDestroyOfflineTts: {e}"))?;
                let read_wave: FnReadWave = *library
                    .get(b"SherpaOnnxReadWave\0")
                    .map_err(|e| format!("缺少符号 SherpaOnnxReadWave: {e}"))?;
                let free_wave: FnFreeWave = *library
                    .get(b"SherpaOnnxFreeWave\0")
                    .map_err(|e| format!("缺少符号 SherpaOnnxFreeWave: {e}"))?;
                let generate: FnGenerateWithConfig = *library
                    .get(b"SherpaOnnxOfflineTtsGenerateWithConfig\0")
                    .map_err(|e| format!("缺少符号 SherpaOnnxOfflineTtsGenerateWithConfig: {e}"))?;
                let destroy_audio: FnDestroyGeneratedAudio = *library
                    .get(b"SherpaOnnxDestroyOfflineTtsGeneratedAudio\0")
                    .map_err(|e| {
                        format!("缺少符号 SherpaOnnxDestroyOfflineTtsGeneratedAudio: {e}")
                    })?;
                (
                    create_tts,
                    destroy_tts,
                    read_wave,
                    free_wave,
                    generate,
                    destroy_audio,
                )
            }
        };

        #[cfg(plip_ios_sherpa_static)]
        let (create_tts, destroy_tts, read_wave, free_wave, generate, destroy_audio): (
            FnCreateOfflineTts,
            FnDestroyOfflineTts,
            FnReadWave,
            FnFreeWave,
            FnGenerateWithConfig,
            FnDestroyGeneratedAudio,
        ) = (
            SherpaOnnxCreateOfflineTts,
            SherpaOnnxDestroyOfflineTts,
            SherpaOnnxReadWave,
            SherpaOnnxFreeWave,
            SherpaOnnxOfflineTtsGenerateWithConfig,
            SherpaOnnxDestroyOfflineTtsGeneratedAudio,
        );

        let (encoder_path, decoder_path) = zipvoice_encoder_decoder_paths(&dir)
            .ok_or_else(|| "ZipVoice 模型文件缺失，请重新下载".to_string())?;
        let c_encoder = CString::new(encoder_path.to_string_lossy().as_ref())
            .map_err(|e| e.to_string())?;
        let c_decoder = CString::new(decoder_path.to_string_lossy().as_ref())
            .map_err(|e| e.to_string())?;
        let c_vocoder = CString::new(dir.join("vocos_24khz.onnx").to_string_lossy().as_ref())
            .map_err(|e| e.to_string())?;
        let c_tokens = CString::new(dir.join("tokens.txt").to_string_lossy().as_ref())
            .map_err(|e| e.to_string())?;
        let c_lexicon = CString::new(dir.join("lexicon.txt").to_string_lossy().as_ref())
            .map_err(|e| e.to_string())?;
        let espeak_dir = resolve_espeak_data_dir(&dir.join("espeak-ng-data"))?;
        let c_data_dir = CString::new(espeak_dir.to_string_lossy().as_ref())
            .map_err(|e| e.to_string())?;
        let is_compact = decoder_path
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|name| name.contains("int8"));

        let mut cfg: SherpaOnnxOfflineTtsConfig = unsafe { std::mem::zeroed() };
        cfg.model.zipvoice.encoder = c_encoder.as_ptr();
        cfg.model.zipvoice.decoder = c_decoder.as_ptr();
        cfg.model.zipvoice.vocoder = c_vocoder.as_ptr();
        cfg.model.zipvoice.tokens = c_tokens.as_ptr();
        cfg.model.zipvoice.lexicon = c_lexicon.as_ptr();
        cfg.model.zipvoice.data_dir = c_data_dir.as_ptr();
        cfg.model.num_threads = optimal_cpu_threads();
        cfg.model.debug = 0;
        cfg.max_num_sentences = 1;

        let mut tts = std::ptr::null();
        let mut active_provider: &'static str = "cpu";
        for &provider in providers {
            let c_provider = CString::new(provider).map_err(|e| e.to_string())?;
            cfg.model.provider = c_provider.as_ptr();
            let candidate = unsafe { create_tts(&cfg) };
            if !candidate.is_null() {
                tts = candidate;
                active_provider = provider;
                break;
            }
        }
        if tts.is_null() {
            return Err("初始化本地离线语音引擎失败".to_string());
        }

        Ok(LoadedZipVoice {
            tts,
            destroy_tts,
            read_wave,
            free_wave,
            generate,
            destroy_audio,
            prompt_cache: HashMap::new(),
            is_compact,
            provider: active_provider,
            #[cfg(target_os = "windows")]
            _library: library,
        })
    }

    fn load_engine(base: &Path) -> Result<LoadedZipVoice, String> {
        let dir = model_dir(base);
        let is_compact = zipvoice_encoder_decoder_paths(&dir)
            .and_then(|(_, decoder)| {
                decoder
                    .file_name()
                    .and_then(|n| n.to_str())
                    .map(|name| name.contains("int8"))
            })
            .unwrap_or(true);
        load_engine_with_providers(base, candidate_providers(is_compact))
    }

    fn load_prompt_wave<'a>(
        engine: &'a mut LoadedZipVoice,
        wav_path: &Path,
        fingerprint: [u8; 32],
    ) -> Result<(&'a [f32], i32), String> {
        let needs_load = match engine.prompt_cache.get(wav_path) {
            Some(cached) => cached.fingerprint != fingerprint,
            None => true,
        };

        if needs_load {
            let c_path =
                CString::new(wav_path.to_string_lossy().as_ref()).map_err(|e| e.to_string())?;
            let mut wave_ptr = unsafe { (engine.read_wave)(c_path.as_ptr()) };
            if wave_ptr.is_null() {
                // Read a converted copy of legacy prompts without changing the source snapshot.
                let temp = tempfile::tempdir().map_err(|error| error.to_string())?;
                let converted = temp.path().join("prompt.wav");
                if convert_and_validate_prompt(wav_path, &converted).is_ok() {
                    let c_converted = CString::new(converted.to_string_lossy().as_ref())
                        .map_err(|error| error.to_string())?;
                    wave_ptr = unsafe { (engine.read_wave)(c_converted.as_ptr()) };
                }
            }
            if wave_ptr.is_null() {
                return Err(format!("无法读取参考音频: {}", wav_path.display()));
            }
            let (samples, sample_rate) = unsafe {
                let wave = &*wave_ptr;
                let slice = if wave.samples.is_null() || wave.num_samples <= 0 {
                    &[]
                } else {
                    std::slice::from_raw_parts(wave.samples, wave.num_samples as usize)
                };
                let vec = slice.to_vec();
                let sr = wave.sample_rate;
                (engine.free_wave)(wave_ptr);
                (vec, sr)
            };
            if samples.is_empty() || sample_rate <= 0 {
                return Err("参考音频内容为空或格式不受支持".to_string());
            }
            // Trim dead leading/trailing silence from prompt waves so ZipVoice doesn't
            // spend attention frames on silent padding or imitate a silent intro.
            let trimmed_prompt = trim_silence_margins(&samples, sample_rate as u32, 40, 60);
            let samples = if trimmed_prompt.len() < samples.len() {
                trimmed_prompt.to_vec()
            } else {
                samples
            };
            engine.prompt_cache.insert(
                wav_path.to_path_buf(),
                CachedPromptWave {
                    samples,
                    sample_rate,
                    fingerprint,
                    normalized: HashMap::new(),
                },
            );
        }

        let cached = engine
            .prompt_cache
            .get(wav_path)
            .ok_or_else(|| "参考音频缓存缺失".to_string())?;
        Ok((&cached.samples, cached.sample_rate))
    }

    fn load_normalized_prompt_wave<'a>(
        engine: &'a mut LoadedZipVoice,
        wav_path: &Path,
        fingerprint: [u8; 32],
        prompt_text: &str,
        target_text: &str,
    ) -> Result<(&'a [f32], i32), String> {
        let _ = load_prompt_wave(engine, wav_path, fingerprint)?;
        let cached = engine
            .prompt_cache
            .get_mut(wav_path)
            .ok_or_else(|| "参考音频缓存缺失".to_string())?;
        let sr = cached.sample_rate;
        let prompt_dur_sec = cached.samples.len() as f32 / sr.max(1) as f32;
        let factor = zipvoice_prompt_stretch_factor(prompt_dur_sec, prompt_text, target_text);
        if (factor - 1.0).abs() < 0.02 {
            return Ok((&cached.samples, sr));
        }
        let key = (factor * 20.0).round() as i32;
        if !cached.normalized.contains_key(&key) {
            if cached.normalized.len() >= 8 {
                cached.normalized.clear();
            }
            let stretched = wsola_time_stretch(&cached.samples, sr, factor);
            cached.normalized.insert(key, stretched);
        }
        let samples = cached
            .normalized
            .get(&key)
            .map(Vec::as_slice)
            .unwrap_or(&cached.samples);
        Ok((samples, sr))
    }

    fn emit_progress(app: &AppHandle, stage: &str, progress: f32, message: &str) {
        let payload = LocalTtsProgress {
            stage: stage.to_string(),
            progress: progress.clamp(0.0, 1.0),
            message: message.to_string(),
        };
        let state = app.state::<LocalTtsState>();
        if let Ok(mut progress) = state.progress.lock() {
            *progress = Some(payload.clone());
        }
        let _ = app.emit("local-tts-download-progress", payload);
    }

    #[cfg(not(plip_ios_sherpa_static))]
    async fn download_file(
        client: &reqwest::Client,
        app: &AppHandle,
        url: &str,
        dest: &Path,
        spec: &crate::download_progress::DownloadSpec<'_>,
    ) -> Result<(), String> {
        let stage = spec.stage;
        crate::download_progress::download_asset(client, url, dest, spec, |frac, message| {
            emit_progress(app, stage, frac, message)
        })
        .await
    }

    #[cfg(any(plip_ios_sherpa_static, target_os = "windows", target_os = "android"))]
    struct DownloadAsset {
        filename: &'static str,
        url: &'static str,
        size: u64,
        sha256: &'static str,
    }

    // Pin the upstream release digests, including for files reused from a prior attempt.
    #[cfg(any(plip_ios_sherpa_static, target_os = "windows", target_os = "android"))]
    fn zipvoice_model_asset(spec: &'static ZipVoiceModelSpec) -> DownloadAsset {
        DownloadAsset {
            filename: "zipvoice.tar.bz2",
            url: spec.url,
            size: spec.size,
            sha256: spec.sha256,
        }
    }

    #[cfg(any(plip_ios_sherpa_static, target_os = "windows", target_os = "android"))]
    const ZIPVOICE_VOCODER: DownloadAsset = DownloadAsset {
        filename: "vocos_24khz.onnx",
        url: VOCODER_URL,
        size: 54_157_409,
        sha256: "bcb3b970e384161c4d634f0bb9e999ff1c471b34c9bc0b1049a5014065ed3cc0",
    };

    #[cfg(plip_ios_sherpa_static)]
    async fn download_ios_asset(
        app: &AppHandle,
        staging: &Path,
        asset: &DownloadAsset,
        slot: usize,
        total_bytes: u64,
        counters: Arc<Mutex<[u64; 2]>>,
    ) -> Result<(), String> {
        let path = staging.join(asset.filename);
        let reporter = app.clone();
        let size = asset.size;
        let progress = move |received: u64, _: u64| {
            let received = received.min(size);
            if let Ok(mut counts) = counters.lock() {
                if received <= counts[slot]
                    || (received != size && received - counts[slot] < 512 * 1024)
                {
                    return;
                }
                counts[slot] = received;
                let downloaded = counts.iter().sum::<u64>();
                let total = total_bytes.max(1);
                emit_progress(
                    &reporter,
                    "model",
                    0.02 + 0.88 * downloaded as f32 / total as f32,
                    &format!(
                        "正在下载离线语音包（{:.1} / {:.1} MB）…",
                        downloaded as f32 / 1_048_576.0,
                        total as f32 / 1_048_576.0
                    ),
                );
            }
        };
        crate::ios_model_downloads::download(asset.url, &path, progress.clone()).await?;
        progress(size, size);
        Ok(())
    }

    #[cfg(plip_ios_sherpa_static)]
    fn verify_ios_asset(staging: &Path, asset: &DownloadAsset) -> Result<(), String> {
        let path = staging.join(asset.filename);
        match verify_download(&path, asset.size, asset.sha256) {
            Ok(true) => Ok(()),
            Ok(false) => {
                let _ = std::fs::remove_file(&path);
                Err("离线语音包校验失败，请重新下载".to_string())
            }
            Err(error) => Err(format!("读取离线语音包失败: {error}")),
        }
    }

    #[cfg(any(
        plip_ios_sherpa_static,
        target_os = "windows",
        target_os = "android",
        test
    ))]
    fn verify_download(path: &Path, size: u64, expected: &str) -> std::io::Result<bool> {
        use sha2::{Digest, Sha256};
        let mut file = std::fs::File::open(path)?;
        if file.metadata()?.len() != size {
            return Ok(false);
        }
        let mut hash = Sha256::new();
        std::io::copy(&mut file, &mut hash)?;
        Ok(format!("{:x}", hash.finalize()) == expected)
    }

    #[cfg(plip_ios_sherpa_static)]
    async fn install_ios(app: &AppHandle, base: &Path) -> Result<(), String> {
        let staging = ios_install_dir(base);
        std::fs::create_dir_all(&staging).map_err(|e| e.to_string())?;
        let pending = staging.join("pending");
        std::fs::write(&pending, b"1").map_err(|e| e.to_string())?;

        let result = async {
            let spec = selected_model_variant(base);
            // A phone that cannot hold the model should not download it in the first place.
            let (weight_bytes, quantized) = spec_weight_bytes(spec);
            ensure_memory_budget(weight_bytes, quantized)?;
            let model_asset = zipvoice_model_asset(spec);
            let model = model_dir_for(base, spec);
            let vocoder = model.join(ZIPVOICE_VOCODER.filename);
            let existing_vocoder = existing_vocoder_path(base);
            let needs_model = !zipvoice_model_files_ready(&model);
            let needs_vocoder = !vocoder.is_file() && existing_vocoder.is_none();
            let counters = Arc::new(Mutex::new([
                if needs_model { 0 } else { model_asset.size },
                if needs_vocoder {
                    0
                } else {
                    ZIPVOICE_VOCODER.size
                },
            ]));
            emit_progress(app, "model", 0.02, "正在准备下载离线语音包…");

            let total_bytes = model_asset.size + ZIPVOICE_VOCODER.size;
            // Schedule both system transfers before waiting for either of them.
            // This allows the two files to finish downloading while iOS suspends Plip.
            let (model_result, vocoder_result) = tokio::join!(
                async {
                    if needs_model {
                        download_ios_asset(app, &staging, &model_asset, 0, total_bytes, counters.clone())
                            .await
                    } else {
                        Ok(())
                    }
                },
                async {
                    if needs_vocoder {
                        download_ios_asset(app, &staging, &ZIPVOICE_VOCODER, 1, total_bytes, counters.clone())
                            .await
                    } else {
                        Ok(())
                    }
                },
            );
            model_result?;
            vocoder_result?;
            let _activity = crate::ios_model_downloads::InstallationActivity::begin();
            emit_progress(app, "verify", 0.93, "正在校验离线语音包…");

            let staging = staging.clone();
            let reporter = app.clone();
            tauri::async_runtime::spawn_blocking(move || {
                if needs_model {
                    verify_ios_asset(&staging, &model_asset)?;
                }
                if needs_vocoder {
                    verify_ios_asset(&staging, &ZIPVOICE_VOCODER)?;
                }
                emit_progress(&reporter, "model", 0.95, "正在安装离线语音包…");
                let finalize = (|| -> std::io::Result<()> {
                    if needs_model {
                        let unpacked = staging.join("unpacked");
                        remove_dir_if_present(&unpacked)?;
                        std::fs::create_dir_all(&unpacked)?;
                        let file = std::fs::File::open(staging.join(model_asset.filename))?;
                        let decoder = bzip2::read::MultiBzDecoder::new(file);
                        tar::Archive::new(decoder).unpack(&unpacked)?;
                        let complete_model = unpacked.join(spec.dir_name);
                        if !zipvoice_model_files_ready(&complete_model) {
                            return Err(std::io::Error::new(
                                std::io::ErrorKind::InvalidData,
                                "ZipVoice",
                            ));
                        }
                        // Keep a corrupt or interrupted extraction out of the installed directory.
                        remove_dir_if_present(&model)?;
                        std::fs::rename(&complete_model, &model)?;
                    }
                    if needs_vocoder {
                        std::fs::rename(staging.join(ZIPVOICE_VOCODER.filename), &vocoder)?;
                    } else if !vocoder.is_file() {
                        if let Some(src) = existing_vocoder {
                            std::fs::copy(src, &vocoder)?;
                        }
                    }
                    Ok(())
                })();
                finalize.map_err(|error| format!("安装离线语音包失败: {error}"))
            })
            .await
            .map_err(|e| e.to_string())?
        }
        .await;

        // On process termination this marker survives and the next launch reattaches.
        let _ = std::fs::remove_file(pending);
        if result.is_ok() {
            let _ = std::fs::remove_dir_all(staging);
        }
        result
    }

    #[cfg(any(plip_ios_sherpa_static, target_os = "windows", target_os = "android"))]
    fn remove_dir_if_present(path: &Path) -> std::io::Result<()> {
        match std::fs::remove_dir_all(path) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            result => result,
        }
    }

    pub fn status(app: &AppHandle, state: &LocalTtsState) -> LocalTtsStatus {
        let base = match base_dir(app) {
            Ok(b) => b,
            Err(e) => {
                return LocalTtsStatus {
                    supported: true,
                    ready: false,
                    installing: false,
                    runtime_ready: false,
                    model_ready: false,
                    removable: false,
                    custom_prompt_ready: false,
                    model_variant: MODEL_VARIANTS[0].id.to_string(),
                    installed_variants: Vec::new(),
                    message: e,
                    progress: None,
                };
            }
        };
        let spec = selected_model_variant(&base);
        let runtime_ready = is_runtime_ready(&base);
        let model_ready = is_model_ready(&base);
        let custom_prompt_ready = custom_prompt_path(&base).is_file();
        let installing = state.installing.load(Ordering::SeqCst);
        let supported = !cfg!(target_os = "android") || runtime_ready;
        let ready = runtime_ready && model_ready;
        let vocoder_mb = if existing_vocoder_path(&base).is_some() { 0 } else { 52 };
        let runtime_mb = if runtime_ready || cfg!(any(plip_ios_sherpa_static, target_os = "android")) { 0 } else { 12 };
        let needed_mb = spec.approx_mb + vocoder_mb + runtime_mb;
        let message = if installing {
            "正在下载离线语音包…".to_string()
        } else if ready {
            "本机 ZipVoice 离线语音已就绪".to_string()
        } else if !supported {
            "此安装包缺少可用的 ZipVoice 运行库".to_string()
        } else {
            format!("需下载离线语音模型（约 {needed_mb} MB）")
        };
        LocalTtsStatus {
            supported,
            ready,
            installing,
            runtime_ready,
            model_ready,
            removable: has_downloads(&base),
            custom_prompt_ready,
            model_variant: spec.id.to_string(),
            installed_variants: installed_variants(&base),
            message,
            progress: state.progress.lock().ok().and_then(|progress| progress.clone()),
        }
    }

    struct InstallGuard(Arc<AtomicBool>);

    impl InstallGuard {
        fn acquire(state: &LocalTtsState) -> Result<Self, String> {
            state
                .installing
                .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
                .map_err(|_| "离线语音包正在下载中，请稍候".to_string())?;
            Ok(Self(Arc::clone(&state.installing)))
        }
    }

    impl Drop for InstallGuard {
        fn drop(&mut self) {
            self.0.store(false, Ordering::SeqCst);
        }
    }

    pub async fn install(
        app: AppHandle,
        state: tauri::State<'_, LocalTtsState>,
    ) -> Result<LocalTtsStatus, String> {
        let guard = InstallGuard::acquire(&state)?;
        run_install(&app, &state, guard).await?;
        Ok(status(&app, &state))
    }

    #[cfg(plip_ios_sherpa_static)]
    pub fn resume_pending_download(app: &AppHandle) {
        let Ok(base) = base_dir(app) else { return };
        if !ios_install_dir(&base).join("pending").is_file() {
            return;
        }
        let state = app.state::<LocalTtsState>();
        let Ok(guard) = InstallGuard::acquire(&state) else {
            return;
        };
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            let state = app.state::<LocalTtsState>();
            let _ = run_install(&app, &state, guard).await;
        });
    }

    async fn run_install(
        app: &AppHandle,
        state: &LocalTtsState,
        guard: InstallGuard,
    ) -> Result<(), String> {
        let result: Result<(), String> = async {
            // Release the resident engine before the install runs. The HD engine
            // alone holds several hundred megabytes, and the install unpacks and
            // hashes the model on top of it.
            state.shutdown();
            let _files = state.files.write().await;
            let base = base_dir(app)?;
            std::fs::create_dir_all(base.join("models")).map_err(|e| e.to_string())?;
            #[cfg(target_os = "macos")]
            install_macos(app, &base).await?;
            #[cfg(plip_ios_sherpa_static)]
            install_ios(app, &base).await?;
            #[cfg(any(target_os = "windows", target_os = "android"))]
            install_portable(app, &base).await?;
            // Reset any previously loaded handle so next synthesis picks up fresh files.
            state.shutdown();
            Ok(())
        }
        .await;

        drop(guard);
        match &result {
            Ok(()) => emit_progress(app, "done", 1.0, "离线语音包安装完成"),
            Err(error) => emit_progress(app, "error", 0.0, error),
        }
        result
    }

    #[cfg(target_os = "macos")]
    async fn install_macos(app: &AppHandle, base: &Path) -> Result<(), String> {
        std::fs::create_dir_all(base.join("runtime")).map_err(|e| e.to_string())?;
        let client = reqwest::Client::builder()
            .connect_timeout(std::time::Duration::from_secs(15))
            .user_agent(format!("Plip-LocalTTS/{SHERPA_VERSION}"))
            .build()
            .map_err(|e| format!("创建网络客户端失败: {e}"))?;
        if !is_runtime_ready(base) {
            let archive = base.join("runtime.tar.bz2");
            download_file(
                &client,
                app,
                runtime_url(),
                &archive,
                &crate::download_progress::DownloadSpec::new("sherpa-onnx 运行库", "runtime", 0.0, 0.12),
            )
            .await?;
            emit_progress(app, "runtime", 0.13, "正在解压运行库…");
            let runtime = base.join("runtime");
            tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
                let _ = std::fs::remove_dir_all(&runtime);
                std::fs::create_dir_all(&runtime).map_err(|e| e.to_string())?;
                let out = Command::new("/usr/bin/tar")
                    .arg("-xjf")
                    .arg(&archive)
                    .arg("-C")
                    .arg(&runtime)
                    .arg("--strip-components=1")
                    .output()
                    .map_err(|e| format!("解压运行库失败: {e}"))?;
                let _ = std::fs::remove_file(&archive);
                if !out.status.success() {
                    return Err(format!(
                        "解压运行库失败: {}",
                        String::from_utf8_lossy(&out.stderr)
                    ));
                }
                Ok(())
            })
            .await
            .map_err(|e| e.to_string())??;
        }

        let spec = selected_model_variant(base);
        let model = model_dir_for(base, spec);
        if !zipvoice_model_files_ready(&model) {
            let archive = base.join("zipvoice.tar.bz2");
            download_file(
                &client,
                app,
                spec.url,
                &archive,
                &crate::download_progress::DownloadSpec::new("ZipVoice 中英模型", "model", 0.15, 0.55),
            )
            .await?;
            emit_progress(app, "model", 0.72, "正在解压 ZipVoice 模型…");
            let models_dir = base.join("models");
            tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
                let out = Command::new("/usr/bin/tar")
                    .arg("-xjf")
                    .arg(&archive)
                    .arg("-C")
                    .arg(&models_dir)
                    .output()
                    .map_err(|e| format!("解压模型失败: {e}"))?;
                let _ = std::fs::remove_file(&archive);
                if !out.status.success() {
                    return Err(format!(
                        "解压模型失败: {}",
                        String::from_utf8_lossy(&out.stderr)
                    ));
                }
                Ok(())
            })
            .await
            .map_err(|e| e.to_string())??;
        }

        let vocoder = model.join("vocos_24khz.onnx");
        if !vocoder.is_file() {
            if let Some(existing) = existing_vocoder_path(base) {
                std::fs::copy(existing, &vocoder).map_err(|e| format!("复制声码器失败: {e}"))?;
            }
        }
        if !vocoder.is_file() {
            download_file(
                &client,
                app,
                VOCODER_URL,
                &vocoder,
                &crate::download_progress::DownloadSpec::new("Vocos 24kHz 声码器", "vocoder", 0.75, 0.23),
            )
            .await?;
        }
        Ok(())
    }

    #[cfg(all(target_os = "windows", target_arch = "x86_64"))]
    const WINDOWS_RUNTIME: DownloadAsset = DownloadAsset {
        filename: "runtime.tar.bz2",
        url: "https://github.com/k2-fsa/sherpa-onnx/releases/download/v1.13.8/sherpa-onnx-v1.13.8-win-x64-shared-MT-Release-lib.tar.bz2",
        size: 8_032_957,
        sha256: "b8eedf41bd6d3779218887b48367bb7a3ece5aaa7667f01f69ee823a12b0a9e7",
    };

    #[cfg(all(target_os = "windows", target_arch = "aarch64"))]
    const WINDOWS_RUNTIME: DownloadAsset = DownloadAsset {
        filename: "runtime.tar.bz2",
        url: "https://github.com/k2-fsa/sherpa-onnx/releases/download/v1.13.8/sherpa-onnx-v1.13.8-win-arm64-shared-MT-Release-lib.tar.bz2",
        size: 7_622_849,
        sha256: "22cd2b2b5e35c1132abc74a91ee77f683645437382617af6a4bd5818b9c509f4",
    };

    #[cfg(any(target_os = "windows", target_os = "android"))]
    async fn download_portable_asset(
        client: &reqwest::Client,
        app: &AppHandle,
        dir: &Path,
        asset: &DownloadAsset,
        stage: &str,
        progress: std::ops::Range<f32>,
        label: &str,
    ) -> Result<(), String> {
        let path = dir.join(asset.filename);
        let check = || {
            let path = path.clone();
            let (size, sha256) = (asset.size, asset.sha256);
            tauri::async_runtime::spawn_blocking(move || {
                verify_download(&path, size, sha256).unwrap_or(false)
            })
        };
        if check().await.map_err(|error| error.to_string())? {
            return Ok(());
        }
        if path.exists() {
            std::fs::remove_file(&path).map_err(|error| error.to_string())?;
        }
        download_file(
            client,
            app,
            asset.url,
            &path,
            &crate::download_progress::DownloadSpec::new(
                label,
                stage,
                progress.start,
                progress.end - progress.start,
            ),
        )
        .await?;
        if check().await.map_err(|error| error.to_string())? {
            return Ok(());
        }
        let _ = std::fs::remove_file(path);
        Err(format!("{label} 校验失败，请重新下载"))
    }

    #[cfg(any(target_os = "windows", target_os = "android"))]
    fn bzip2_archive(
        path: &Path,
    ) -> std::io::Result<tar::Archive<bzip2::read::MultiBzDecoder<std::fs::File>>> {
        let file = std::fs::File::open(path)?;
        Ok(tar::Archive::new(bzip2::read::MultiBzDecoder::new(file)))
    }

    #[cfg(target_os = "windows")]
    fn install_windows_runtime(base: &Path, staging: &Path) -> Result<(), String> {
        let finalize = || -> std::io::Result<()> {
            let unpacked = tempfile::tempdir_in(staging)?;
            let lib = unpacked.path().join("lib");
            std::fs::create_dir(&lib)?;
            for entry in bzip2_archive(&staging.join(WINDOWS_RUNTIME.filename))?.entries()? {
                let mut entry = entry?;
                let path = entry.path()?;
                let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
                    continue;
                };
                if entry.header().entry_type().is_file()
                    && WINDOWS_RUNTIME_LIBRARIES.contains(&name)
                {
                    entry.unpack(lib.join(name))?;
                }
            }
            if !WINDOWS_RUNTIME_LIBRARIES
                .iter()
                .all(|name| lib.join(name).is_file())
            {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidData,
                    "sherpa-onnx DLLs",
                ));
            }
            let _ = load_windows_library(&lib).map_err(std::io::Error::other)?;
            let runtime = base.join("runtime");
            remove_dir_if_present(&runtime)?;
            let completed = unpacked.keep();
            let result = std::fs::rename(&completed, &runtime);
            if result.is_err() {
                let _ = remove_dir_if_present(&completed);
            }
            result
        };
        finalize().map_err(|error| format!("安装本地语音运行库失败: {error}"))
    }

    #[cfg(any(target_os = "windows", target_os = "android"))]
    async fn install_portable(app: &AppHandle, base: &Path) -> Result<(), String> {
        #[cfg(target_os = "android")]
        resident_library(base)?;
        let staging = portable_install_dir(base);
        let client = reqwest::Client::builder()
            .connect_timeout(std::time::Duration::from_secs(15))
            .user_agent(format!("Plip-LocalTTS/{SHERPA_VERSION}"))
            .build()
            .map_err(|error| format!("创建网络客户端失败: {error}"))?;

        #[cfg(target_os = "windows")]
        if !is_runtime_ready(base) || load_windows_library(&base.join("runtime/lib")).is_err() {
            download_portable_asset(
                &client,
                app,
                &staging,
                &WINDOWS_RUNTIME,
                "runtime",
                0.0..0.08,
                "sherpa-onnx 运行库",
            )
            .await?;
            let (base, staging) = (base.to_path_buf(), staging.clone());
            tauri::async_runtime::spawn_blocking(move || install_windows_runtime(&base, &staging))
                .await
                .map_err(|error| error.to_string())??;
        }

        let spec = selected_model_variant(base);
        // A phone that cannot hold the model should not download it in the first place.
        let (weight_bytes, quantized) = spec_weight_bytes(spec);
        ensure_memory_budget(weight_bytes, quantized)?;
        let model_asset = zipvoice_model_asset(spec);
        let model = model_dir_for(base, spec);
        if !is_model_ready(base) {
            download_portable_asset(
                &client,
                app,
                &staging,
                &model_asset,
                "model",
                0.08..0.64,
                "ZipVoice 中英模型",
            )
            .await?;
            let existing_vocoder = existing_vocoder_path(base);
            if existing_vocoder.is_none() {
                download_portable_asset(
                    &client,
                    app,
                    &staging,
                    &ZIPVOICE_VOCODER,
                    "vocoder",
                    0.64..0.94,
                    "Vocos 24kHz 声码器",
                )
                .await?;
            }
            emit_progress(app, "model", 0.95, "正在安装离线语音包…");
            let staging = staging.clone();
            tauri::async_runtime::spawn_blocking(move || {
                let finalize = || -> std::io::Result<()> {
                    let unpacked = tempfile::tempdir_in(&staging)?;
                    let archive = staging.join(model_asset.filename);
                    for entry in bzip2_archive(&archive)?.entries()? {
                        let mut entry = entry?;
                        let kind = entry.header().entry_type();
                        if !(kind.is_file() || kind.is_dir())
                            || !entry.unpack_in(unpacked.path())?
                        {
                            return Err(std::io::Error::new(
                                std::io::ErrorKind::InvalidData,
                                "ZipVoice archive entry",
                            ));
                        }
                    }
                    let complete_model = unpacked.path().join(spec.dir_name);
                    if !zipvoice_model_files_ready(&complete_model) {
                        return Err(std::io::Error::new(
                            std::io::ErrorKind::InvalidData,
                            "ZipVoice model",
                        ));
                    }
                    let vocoder_src = existing_vocoder
                        .unwrap_or_else(|| staging.join(ZIPVOICE_VOCODER.filename));
                    std::fs::copy(vocoder_src, complete_model.join(ZIPVOICE_VOCODER.filename))?;
                    remove_dir_if_present(&model)?;
                    std::fs::rename(complete_model, model)
                };
                finalize().map_err(|error| format!("安装离线语音包失败: {error}"))
            })
            .await
            .map_err(|error| error.to_string())??;
        }
        let _ = remove_dir_if_present(&staging);
        Ok(())
    }

    fn remove_model_files(base: &Path, cache_dir: &Path) -> std::io::Result<()> {
        fn ignore_missing(result: std::io::Result<()>) -> std::io::Result<()> {
            match result {
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
                result => result,
            }
        }

        match std::fs::read_dir(cache_dir) {
            Ok(entries) => {
                for entry in entries {
                    let entry = entry?;
                    let name = entry.file_name();
                    if name
                        .to_str()
                        .and_then(|name| name.strip_prefix("zipvoice_"))
                        .and_then(|name| name.strip_suffix(".wav"))
                        .is_some_and(|hash| {
                            hash.len() == 24 && hash.bytes().all(|b| b.is_ascii_hexdigit())
                        })
                    {
                        ignore_missing(std::fs::remove_file(entry.path()))?;
                    }
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error),
        }
        for archive in download_archives(base) {
            ignore_missing(std::fs::remove_file(archive))?;
        }
        #[cfg(plip_ios_sherpa_static)]
        remove_dir_if_present(&ios_install_dir(base))?;
        for spec in MODEL_VARIANTS {
            ignore_missing(std::fs::remove_dir_all(model_dir_for(base, &spec)))?;
        }
        ignore_missing(std::fs::remove_dir_all(
            base.join("models").join("sherpa-onnx-zipvoice-zh-en-emilia"),
        ))?;
        #[cfg(any(target_os = "macos", target_os = "windows"))]
        ignore_missing(std::fs::remove_dir_all(base.join("runtime")))?;
        #[cfg(any(target_os = "android", target_os = "windows"))]
        remove_dir_if_present(&portable_install_dir(base))?;
        Ok(())
    }

    pub async fn set_model_variant(
        app: AppHandle,
        state: tauri::State<'_, LocalTtsState>,
        variant: String,
    ) -> Result<LocalTtsStatus, String> {
        let spec = model_spec_by_id(variant.trim())
            .ok_or_else(|| "不支持的离线语音模型规格".to_string())?;
        if state.installing.load(Ordering::SeqCst) {
            return Err("离线语音包正在下载中，请稍候".to_string());
        }
        let _files = Arc::clone(&state.files).write_owned().await;
        if state.installing.load(Ordering::SeqCst) {
            return Err("离线语音包正在下载中，请稍候".to_string());
        }
        let base = base_dir(&app)?;
        std::fs::create_dir_all(&base).map_err(|e| e.to_string())?;
        std::fs::write(base.join("selected-model.txt"), spec.id).map_err(|e| e.to_string())?;
        *state.engine.lock().map_err(|e| e.to_string())? = None;
        Ok(status(&app, &state))
    }

    pub async fn remove(
        app: AppHandle,
        state: tauri::State<'_, LocalTtsState>,
    ) -> Result<LocalTtsStatus, String> {
        if state.installing.load(Ordering::SeqCst) {
            return Err("离线语音包正在下载中，请稍候".to_string());
        }
        let files = Arc::clone(&state.files).write_owned().await;
        if state.installing.load(Ordering::SeqCst) {
            return Err("离线语音包正在下载中，请稍候".to_string());
        }
        let base = base_dir(&app)?;
        let cache_dir = audio_cache_dir(&app)?;
        let engine = Arc::clone(&state.engine);
        let _files = tauri::async_runtime::spawn_blocking(move || -> Result<_, String> {
            *engine.lock().map_err(|error| error.to_string())? = None;
            remove_model_files(&base, &cache_dir)
                .map_err(|error| format!("删除离线语音包失败: {error}"))?;
            Ok(files)
        })
        .await
        .map_err(|error| error.to_string())??;
        if let Ok(mut progress) = state.progress.lock() {
            *progress = None;
        }
        Ok(status(&app, &state))
    }

    fn audio_cache_dir(app: &AppHandle) -> Result<PathBuf, String> {
        app.path()
            .app_data_dir()
            .map(|path| path.join("tts_cache"))
            .map_err(|error| error.to_string())
    }

    fn sanitize_custom_voice_id(voice_id: &str) -> Result<String, String> {
        let trimmed = voice_id.trim();
        if trimmed.is_empty()
            || trimmed.len() > 64
            || !trimmed.starts_with("custom_")
            || !trimmed
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        {
            return Err("无效的自定义音色 ID".to_string());
        }
        Ok(trimmed.to_string())
    }

    fn named_custom_prompt_path(base: &Path, voice_id: &str) -> Result<PathBuf, String> {
        let safe = sanitize_custom_voice_id(voice_id)?;
        Ok(base
            .join("prompts")
            .join("custom")
            .join(format!("{safe}.wav")))
    }

    #[cfg(any(target_os = "windows", target_os = "android", test))]
    fn mono_pcm_wav_duration(bytes: &[u8]) -> Option<f64> {
        if bytes.get(..4)? != b"RIFF" || bytes.get(8..12)? != b"WAVE" {
            return None;
        }
        let mut chunks = bytes.get(12..)?;
        let mut sample_rate = None;
        let mut data_length = None;
        while chunks.len() >= 8 {
            let size = u32::from_le_bytes(chunks[4..8].try_into().ok()?) as usize;
            let body = chunks.get(8..)?.get(..size)?;
            match &chunks[..4] {
                b"fmt " if body.len() >= 16 => {
                    if body[..4] != [1, 0, 1, 0] || body[12..16] != [2, 0, 16, 0] {
                        return None;
                    }
                    sample_rate = Some(u32::from_le_bytes(body[4..8].try_into().ok()?));
                }
                b"data" if size > 0 && size.is_multiple_of(2) => data_length = Some(size),
                _ => {}
            }
            chunks = chunks.get(8..)?.get(size + size % 2..)?;
        }
        let rate = sample_rate?;
        (8_000..=96_000)
            .contains(&rate)
            .then_some(data_length? as f64 / (f64::from(rate) * 2.0))
    }

    #[cfg(any(target_os = "windows", target_os = "android"))]
    fn copy_pcm_prompt(reader: impl std::io::Read, dest: &Path) -> Result<(), String> {
        use std::io::Read;
        const MAX_PROMPT_BYTES: u64 = 4_000_000;
        let mut bytes = Vec::new();
        reader.take(MAX_PROMPT_BYTES + 1).read_to_end(&mut bytes)
            .map_err(|error| format!("读取参考音频失败: {error}"))?;
        if bytes.len() as u64 > MAX_PROMPT_BYTES {
            return Err("参考音频过长（建议 3～10 秒，不超过 20 秒）".to_string());
        }
        let duration = mono_pcm_wav_duration(&bytes)
            .ok_or_else(|| "请使用 16 位单声道 PCM WAV 参考音频".to_string())?;
        if !(0.1..=20.0).contains(&duration) {
            return Err("参考音频建议使用 3～10 秒清晰人声，最长 20 秒".to_string());
        }
        if let Some(parent) = dest.parent() {
            std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
        }
        let tmp = dest.with_extension("wav.part");
        std::fs::write(&tmp, bytes).map_err(|error| error.to_string())?;
        std::fs::rename(&tmp, dest).map_err(|error| error.to_string())
    }

    #[cfg(any(target_os = "windows", target_os = "android"))]
    fn convert_and_validate_prompt(src: &Path, dest: &Path) -> Result<(), String> {
        let reader = std::fs::File::open(src).map_err(|error| error.to_string())?;
        copy_pcm_prompt(reader, dest)
    }

    #[cfg(any(target_os = "macos", plip_ios_sherpa_static))]
    fn convert_and_validate_prompt(src: &Path, dest: &Path) -> Result<(), String> {
        if let Some(parent) = dest.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let tmp = dest.with_extension("wav.part");
        #[cfg(target_os = "macos")]
        {
            // Convert any macOS-supported audio (m4a, mp3, wav, aac, flac, aiff) to 24kHz mono 16-bit PCM WAV.
            let out = Command::new("/usr/bin/afconvert")
                .args(["-f", "WAVE", "-d", "LEI16@24000", "-c", "1"])
                .arg(src)
                .arg(&tmp)
                .output()
                .map_err(|e| format!("转换参考音频失败: {e}"))?;
            if !out.status.success() {
                let _ = std::fs::remove_file(&tmp);
                return Err(format!(
                    "转换参考音频失败，请使用常见音频格式 (wav/m4a/mp3): {}",
                    String::from_utf8_lossy(&out.stderr).trim()
                ));
            }
        }
        #[cfg(plip_ios_sherpa_static)]
        {
            let src_str = src.to_string_lossy();
            let tmp_str = tmp.to_string_lossy();
            let code = unsafe {
                plip_ios_convert_audio_to_wav(
                    src_str.as_ptr(),
                    src_str.len(),
                    tmp_str.as_ptr(),
                    tmp_str.len(),
                )
            };
            if code != 0 {
                let _ = std::fs::remove_file(&tmp);
                return Err(format!(
                    "转换参考音频失败，请使用常见音频格式 (wav/m4a/mp3) [code={code}]"
                ));
            }
        }
        let meta = std::fs::metadata(&tmp).map_err(|e| e.to_string())?;
        if meta.len() < 4_800 {
            let _ = std::fs::remove_file(&tmp);
            return Err("参考音频过短，请提供 3～10 秒清晰人声".to_string());
        }
        if meta.len() > 1_200_000 {
            let _ = std::fs::remove_file(&tmp);
            return Err("参考音频过长（建议 3～10 秒，不超过 20 秒）".to_string());
        }
        std::fs::rename(&tmp, dest).map_err(|e| e.to_string())?;
        Ok(())
    }

    pub async fn import_prompt(
        app: AppHandle,
        source_path: String,
        voice_id: Option<String>,
    ) -> Result<String, String> {
        let trimmed = source_path.trim();
        let src = PathBuf::from(trimmed);
        let is_file_url = trimmed.starts_with("file://");
        let is_content_url = cfg!(target_os = "android") && trimmed.starts_with("content://");
        if !is_file_url && !is_content_url && !src.is_file() {
            return Err("找不到所选的参考音频文件".to_string());
        }
        let base = base_dir(&app)?;
        let dest = match voice_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            Some(id) => named_custom_prompt_path(&base, id)?,
            None => custom_prompt_path(&base),
        };

        let file_name = src
            .file_name()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_else(|| "custom.wav".to_string());

        let dest_clone = dest.clone();
        let files = Arc::clone(&app.state::<LocalTtsState>().files).write_owned().await;
        tauri::async_runtime::spawn_blocking(move || {
            let _files = files;
            #[cfg(target_os = "android")]
            if is_content_url {
                use tauri_plugin_fs::{FilePath, FsExt, OpenOptions};
                let url = tauri::Url::parse(source_path.trim()).map_err(|error| error.to_string())?;
                let mut options = OpenOptions::new();
                options.read(true);
                let reader = app.fs().open(FilePath::Url(url), options)
                    .map_err(|error| format!("读取参考音频失败: {error}"))?;
                return copy_pcm_prompt(reader, &dest_clone);
            }
            #[cfg(any(target_os = "android", target_os = "windows"))]
            if is_file_url {
                let path = tauri::Url::parse(source_path.trim())
                    .ok()
                    .and_then(|url| url.to_file_path().ok())
                    .ok_or_else(|| "参考音频文件地址无效".to_string())?;
                return convert_and_validate_prompt(&path, &dest_clone);
            }
            convert_and_validate_prompt(&src, &dest_clone)
        })
        .await
        .map_err(|e| e.to_string())??;

        Ok(file_name)
    }

    pub async fn save_recorded_prompt(
        app: AppHandle,
        voice_id: String,
        wav_base64: String,
    ) -> Result<String, String> {
        use base64::Engine as _;
        let base = base_dir(&app)?;
        let trimmed_id = voice_id.trim();
        let dest = if trimmed_id.is_empty() || trimmed_id == "custom" {
            custom_prompt_path(&base)
        } else {
            named_custom_prompt_path(&base, trimmed_id)?
        };
        let raw_b64 = wav_base64
            .split_once(",")
            .map(|(_, rhs)| rhs)
            .unwrap_or(wav_base64.as_str())
            .trim();
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(raw_b64)
            .map_err(|e| format!("解码录音数据失败: {e}"))?;
        if bytes.len() < 4_800 {
            return Err("录音时间过短，请录制 3～10 秒清晰人声".to_string());
        }
        if bytes.len() > 4_000_000 {
            return Err("录音文件过大，请控制在 10 秒以内".to_string());
        }
        let dest_clone = dest.clone();
        let files = Arc::clone(&app.state::<LocalTtsState>().files).write_owned().await;
        tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
            let _files = files;
            if let Some(parent) = dest_clone.parent() {
                std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
            }
            let tmp_in = dest_clone.with_extension("rec.wav");
            std::fs::write(&tmp_in, &bytes).map_err(|e| format!("写入临时录音失败: {e}"))?;
            let res = convert_and_validate_prompt(&tmp_in, &dest_clone);
            let _ = std::fs::remove_file(&tmp_in);
            res
        })
        .await
        .map_err(|e| e.to_string())??;

        Ok("麦克风录制.wav".to_string())
    }

    pub async fn delete_prompt(app: AppHandle, voice_id: String) -> Result<(), String> {
        let base = base_dir(&app)?;
        let path = named_custom_prompt_path(&base, &voice_id)?;
        let files = Arc::clone(&app.state::<LocalTtsState>().files);
        let _files = files.write().await;
        if path.is_file() {
            std::fs::remove_file(&path).map_err(|e| format!("删除自定义音色文件失败: {e}"))?;
        }
        Ok(())
    }

    fn resolve_preset_voice_for_text(voice_id: &str, text: &str) -> String {
        if voice_id == "custom" || voice_id.starts_with("custom_") {
            return voice_id.to_string();
        }
        let is_zh = has_cjk(text);
        let latin_count = text.chars().filter(|c| c.is_ascii_alphabetic()).count();
        if is_zh {
            match voice_id {
                "british-female" | "us-female" => "gentle-female".to_string(),
                "british-male" | "deep-en-male" | "warm-en-male" | "podcast-male" => {
                    "calm-male".to_string()
                }
                _ => voice_id.to_string(),
            }
        } else if latin_count >= 6 {
            match voice_id {
                "gentle-female" | "news-female" | "tw-female" => "british-female".to_string(),
                "calm-male" | "youth-male" | "leijun" => "warm-en-male".to_string(),
                _ => voice_id.to_string(),
            }
        } else {
            voice_id.to_string()
        }
    }

    fn resolve_zipvoice_steps(_spec: &ZipVoiceModelSpec, num_steps: Option<i32>) -> i32 {
        num_steps.unwrap_or(ZIPVOICE_STEPS).clamp(4, 8)
    }

    pub async fn synthesize_wav_bytes(
        app: &AppHandle,
        state: &LocalTtsState,
        text: &str,
        voice: &str,
        custom_prompt_text: Option<&str>,
        num_steps: Option<i32>,
    ) -> Result<Vec<u8>, String> {
        synthesize_wav_bytes_cancellable(
            app,
            state,
            text,
            voice,
            custom_prompt_text,
            num_steps,
            || true,
        )
        .await
    }

    pub async fn synthesize_wav_bytes_cancellable(
        app: &AppHandle,
        state: &LocalTtsState,
        text: &str,
        voice: &str,
        custom_prompt_text: Option<&str>,
        num_steps: Option<i32>,
        is_current: impl Fn() -> bool + Send + 'static,
    ) -> Result<Vec<u8>, String> {
        const INTERRUPTED: &str = "播放请求已中断。";
        if !is_current() {
            return Err(INTERRUPTED.into());
        }
        let clean = normalize_tts_text(text);
        if clean.is_empty() {
            return Err("空文本无法合成".to_string());
        }

        let base = base_dir(app)?;
        let spec = selected_model_variant(&base);
        let steps = resolve_zipvoice_steps(spec, num_steps);
        let files = Arc::clone(&state.files).read_owned().await;
        if !is_current() {
            return Err(INTERRUPTED.into());
        }
        if !is_runtime_ready(&base) || !is_model_ready(&base) {
            return Err("请先下载离线语音包".to_string());
        }
        let mdir = model_dir(&base);
        let raw_voice_id = if voice.trim().is_empty() {
            DEFAULT_PRESET_VOICE
        } else {
            voice.trim()
        };
        let voice_id = resolve_preset_voice_for_text(raw_voice_id, &clean);

        let (prompt_wav, prompt_text) = if voice_id == "custom" || voice_id.starts_with("custom_") {
            let p = if voice_id == "custom" {
                custom_prompt_path(&base)
            } else {
                named_custom_prompt_path(&base, &voice_id)?
            };
            if !p.is_file() {
                return Err("请先导入或录制一段 3～10 秒的参考人声音频".to_string());
            }
            let raw_txt = custom_prompt_text.map(str::trim).unwrap_or("");
            let txt = normalize_tts_text(raw_txt);
            if txt.is_empty() {
                return Err("请填写与参考音频完全一致的参考文本".to_string());
            }
            (p, txt)
        } else {
            let (p, txt) = preset_prompt(&base, &mdir, &voice_id)
                .or_else(|| preset_prompt(&base, &mdir, DEFAULT_PRESET_VOICE))
                .ok_or_else(|| "未找到内置离线音色".to_string())?;
            (p, txt.to_string())
        };

        let cache_dir = audio_cache_dir(app)?;
        std::fs::create_dir_all(&cache_dir).map_err(|e| e.to_string())?;

        let engine_arc = Arc::clone(&state.engine);
        // Cancel any pending idle unload while a synthesis pass is running.
        state.idle_generation.fetch_add(1, Ordering::AcqRel);

        let result = tauri::async_runtime::spawn_blocking(move || -> Result<Vec<u8>, String> {
            let check_current = || {
                is_current()
                    .then_some(())
                    .ok_or_else(|| INTERRUPTED.to_owned())
            };
            check_current()?;
            let _files = files;
            let fingerprint = prompt_fingerprint(&prompt_wav)?;
            let variant_id = selected_model_variant(&base).id;
            let wav_cache_path = cache_dir.join(zipvoice_cache_key(
                variant_id,
                steps,
                &voice_id,
                &fingerprint,
                &prompt_text,
                &clean,
            ));
            if let Some(bytes) = read_cached_wav(&wav_cache_path) {
                check_current()?;
                return Ok(bytes);
            }

            check_current()?;
            let mut guard = engine_arc.lock().map_err(|e| e.to_string())?;
            check_current()?;
            if let Some(bytes) = read_cached_wav(&wav_cache_path) {
                check_current()?;
                return Ok(bytes);
            }
            if guard.is_none() {
                *guard = Some(load_engine(&base)?);
            }
            // Re-check live headroom right before inference; if the device cannot hold
            // the flow-matching activation spike, unload the resident engine cleanly
            // instead of letting iOS Jetsam / Android LMK kill the process.
            let loaded_is_compact = guard
                .as_ref()
                .ok_or_else(|| "本地离线语音引擎未就绪".to_string())?
                .is_compact;
            let synth_required = synthesis_headroom_bytes(loaded_is_compact);
            let live_available = available_memory_bytes();
            if !memory_budget_satisfied(synth_required, live_available) {
                *guard = None;
                return Err(memory_budget_message(
                    synth_required,
                    live_available.unwrap_or_default(),
                ));
            }
            let engine = guard
                .as_mut()
                .ok_or_else(|| "本地离线语音引擎未就绪".to_string())?;

            let c_prompt_text = CString::new(prompt_text.as_str()).map_err(|e| e.to_string())?;
            // Clauses are already split cleanly by `split_for_zipvoice`; avoid having
            // sherpa-onnx re-chop English clauses on semicolons or short sentences.
            let c_extra = CString::new(r#"{"min_char_in_sentence": 200}"#)
                .map_err(|e| e.to_string())?;

            let generate_fn = engine.generate;
            let destroy_audio_fn = engine.destroy_audio;
            let mut tts_ptr = engine.tts;
            let is_compact = engine.is_compact;
            let mut active_provider = engine.provider;
            let mut reload_on_cpu = false;

            let (prompt_samples, prompt_sr) = {
                let (samples, sr) = load_normalized_prompt_wave(
                    engine,
                    &prompt_wav,
                    fingerprint,
                    &prompt_text,
                    &clean,
                )?;
                (samples.to_vec(), sr)
            };

            let gen_cfg = SherpaOnnxGenerationConfig {
                // Preserve the pauses predicted by ZipVoice and avoid splicing quiet audio.
                silence_scale: 1.0,
                speed: 1.0,
                sid: 0,
                reference_audio: prompt_samples.as_ptr(),
                reference_audio_len: prompt_samples.len() as i32,
                reference_sample_rate: prompt_sr,
                reference_text: c_prompt_text.as_ptr(),
                num_steps: steps,
                extra: c_extra.as_ptr(),
            };

            #[cfg(any(target_os = "ios", target_os = "android"))]
            let clauses = split_for_zipvoice_mobile(&clean);
            #[cfg(not(any(target_os = "ios", target_os = "android")))]
            let clauses = split_for_zipvoice(&clean);
            let mut combined: Vec<f32> = Vec::new();
            let mut out_sr = 24_000u32;

            for attempt in 0..2 {
                if attempt == 1 {
                    if !reload_on_cpu {
                        break;
                    }
                    // Reload engine on CPU and retry cleanly from the start.
                    *guard = None;
                    *guard = Some(load_engine_with_providers(&base, &["cpu"])?);
                    let cpu_engine = guard
                        .as_mut()
                        .ok_or_else(|| "本地离线语音引擎未就绪".to_string())?;
                    tts_ptr = cpu_engine.tts;
                    active_provider = cpu_engine.provider;
                    reload_on_cpu = false;
                    combined.clear();
                }

                for (idx, (clause, gap_ms)) in clauses.iter().enumerate() {
                    check_current()?;
                    let c_clause = CString::new(clause.as_str()).map_err(|e| e.to_string())?;
                    let audio_ptr = unsafe {
                        generate_fn(
                            tts_ptr,
                            c_clause.as_ptr(),
                            &gen_cfg,
                            std::ptr::null(),
                            std::ptr::null(),
                        )
                    };
                    if audio_ptr.is_null() && active_provider != "cpu" {
                        reload_on_cpu = true;
                        break;
                    }
                    if audio_ptr.is_null() {
                        return Err("本地离线语音播放失败".to_string());
                    }
                    if let Err(error) = check_current() {
                        unsafe { destroy_audio_fn(audio_ptr) };
                        return Err(error);
                    }
                    let cleaned_chunk = unsafe {
                        let audio = &*audio_ptr;
                        let samples = if audio.samples.is_null() || audio.n <= 0 {
                            &[]
                        } else {
                            std::slice::from_raw_parts(audio.samples, audio.n as usize)
                        };
                        if audio.sample_rate > 0 {
                            out_sr = audio.sample_rate as u32;
                        }
                        let chunk = clean_chunk_samples_with_profile(samples, out_sr, is_compact);
                        destroy_audio_fn(audio_ptr);
                        chunk
                    };
                    combined.extend_from_slice(&cleaned_chunk);
                    if idx + 1 < clauses.len() && !cleaned_chunk.is_empty() {
                        let gap_samples = (out_sr as usize) * gap_ms / 1000;
                        combined.resize(combined.len() + gap_samples, 0.0);
                    }
                }
                if !reload_on_cpu {
                    break;
                }
            }

            if combined.is_empty() {
                return Err("本地 ZipVoice 返回空音频".to_string());
            }

            check_current()?;
            reserve_playback_headroom(&mut combined);
            let wav_bytes = encode_wav_16bit_mono(&combined, out_sr);
            if let Ok(mut tmp) = tempfile::NamedTempFile::new_in(&cache_dir) {
                if tmp.write_all(&wav_bytes).is_ok() {
                    check_current()?;
                    if tmp.persist(&wav_cache_path).is_ok() {
                        maybe_schedule_audio_cache_prune(cache_dir.clone());
                    }
                }
            }
            check_current()?;
            Ok(wav_bytes)
        })
        .await
        .map_err(|e| e.to_string())?;

        // Release the resident ZipVoice ONNX engine after idle inactivity across
        // all platforms (90s mobile, 5 min desktop) without interrupting active synthesis.
        {
            let gen = state
                .idle_generation
                .fetch_add(1, Ordering::AcqRel)
                .wrapping_add(1);
            let idle_gen = Arc::clone(&state.idle_generation);
            let engine_for_idle = Arc::clone(&state.engine);
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_secs(ENGINE_IDLE_UNLOAD_SECS)).await;
                if idle_gen.load(Ordering::Acquire) != gen {
                    return;
                }
                if let Ok(mut guard) = engine_for_idle.try_lock() {
                    if idle_gen.load(Ordering::Acquire) == gen {
                        *guard = None;
                    }
                }
            });
        }

        result
    }

    pub async fn synthesize(
        app: AppHandle,
        state: tauri::State<'_, LocalTtsState>,
        text: String,
        voice: String,
        rate: f32,
        custom_prompt_text: Option<String>,
        num_steps: Option<i32>,
    ) -> Result<String, String> {
        let _ = rate; // ZipVoice duration predictor is unstable when speed != 1.0; speed is applied cleanly at playback.
        let wav_bytes = synthesize_wav_bytes(
            &app,
            &state,
            &text,
            &voice,
            custom_prompt_text.as_deref(),
            num_steps,
        )
        .await?;
        let b64 = base64::engine::general_purpose::STANDARD.encode(wav_bytes);
        Ok(format!("data:audio/wav;base64,{b64}"))
    }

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
        fn plip_ios_convert_audio_to_wav(
            src_ptr: *const u8,
            src_len: usize,
            dst_ptr: *const u8,
            dst_len: usize,
        ) -> i32;
    }

    #[cfg(any(target_os = "macos", plip_ios_sherpa_static))]
    static ACTIVE_MIC_PATH: OnceLock<Mutex<Option<PathBuf>>> = OnceLock::new();

    #[cfg(any(target_os = "macos", plip_ios_sherpa_static))]
    fn active_mic_slot() -> &'static Mutex<Option<PathBuf>> {
        ACTIVE_MIC_PATH.get_or_init(|| Mutex::new(None))
    }

    #[cfg(any(target_os = "macos", plip_ios_sherpa_static))]
    extern "C" fn mic_start_trampoline(ctx: *mut c_void, code: i32) {
        if ctx.is_null() {
            return;
        }
        let tx = unsafe { Box::from_raw(ctx as *mut tokio::sync::oneshot::Sender<i32>) };
        let _ = tx.send(code);
    }

    #[cfg(any(target_os = "macos", plip_ios_sherpa_static))]
    pub async fn mic_start(app: AppHandle) -> Result<(), String> {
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
                unsafe { plip_mac_mic_cancel() };
                #[cfg(plip_ios_sherpa_static)]
                unsafe { plip_ios_mic_cancel() };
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
                    Err(
                        "未获得麦克风权限，请在「系统设置 → Plip → 麦克风」中允许访问后重试。"
                            .to_string(),
                    )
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

    #[cfg(any(target_os = "macos", plip_ios_sherpa_static))]
    pub async fn mic_stop() -> Result<super::LocalMicRecordingResult, String> {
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
        Ok(super::LocalMicRecordingResult {
            wav_base64,
            duration_sec,
        })
    }

    #[cfg(any(target_os = "macos", plip_ios_sherpa_static))]
    pub async fn mic_cancel() -> Result<(), String> {
        #[cfg(target_os = "macos")]
        unsafe { plip_mac_mic_cancel() };
        #[cfg(plip_ios_sherpa_static)]
        unsafe { plip_ios_mic_cancel() };
        if let Ok(mut guard) = active_mic_slot().lock() {
            if let Some(p) = guard.take() {
                let _ = std::fs::remove_file(p);
            }
        }
        Ok(())
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        #[cfg(target_os = "macos")]
        use std::time::Instant;

        #[test]
        fn accepts_webview_recorded_pcm_and_rejects_truncation() {
            let mut wav = encode_wav_16bit_mono(&vec![0.2; 48_000], 48_000);
            assert_eq!(mono_pcm_wav_duration(&wav), Some(1.0));
            wav.pop();
            assert_eq!(mono_pcm_wav_duration(&wav), None);
        }

        #[test]
        fn resumed_download_checks_size_and_content() -> std::io::Result<()> {
            let staging = tempfile::tempdir()?;
            let asset = staging.path().join("downloaded");
            let expected = format!("{:x}", Sha256::digest(b"complete"));
            std::fs::write(&asset, b"complete")?;
            assert!(verify_download(&asset, 8, &expected)?);
            std::fs::write(&asset, b"partial")?;
            assert!(!verify_download(&asset, 8, &expected)?);
            std::fs::write(&asset, b"modified")?;
            assert!(!verify_download(&asset, 8, &expected)?);
            Ok(())
        }
        #[test]
        fn removing_zipvoice_preserves_custom_voices_and_online_audio() -> std::io::Result<()> {
            let app_data = tempfile::tempdir()?;
            let base = app_data.path().join("local-tts");
            let cache_dir = app_data.path().join("tts_cache");
            let partial_archive = base.join("zipvoice.tar.part");
            let partial_model = model_dir(&base).join("encoder.int8.onnx");
            let runtime = base.join("runtime/lib/library");
            let zipvoice = cache_dir.join("zipvoice_0123456789abcdef01234567.wav");
            let preserved = [
                cache_dir.join("edge_0123456789abcdef01234567.mp3"),
                custom_prompt_path(&base),
                base.join("prompts/custom/custom_personal.wav"),
                base.join("models/other/model.onnx"),
            ];
            std::fs::create_dir_all(&base)?;
            std::fs::write(&partial_archive, b"part")?;
            assert!(has_downloads(&base));
            assert!(!is_model_ready(&base));
            for path in preserved.iter().chain([&partial_model, &runtime, &zipvoice]) {
                std::fs::create_dir_all(path.parent().unwrap())?;
                std::fs::write(path, b"fixture")?;
            }

            remove_model_files(&base, &cache_dir)?;
            assert!(!has_downloads(&base));
            assert!(!partial_archive.exists());
            assert!(!zipvoice.exists());
            assert_eq!(
                runtime.exists(),
                !cfg!(any(target_os = "macos", target_os = "windows"))
            );
            for path in preserved {
                assert_eq!(std::fs::read(path)?, b"fixture");
            }
            remove_model_files(&base, &cache_dir)
        }

        #[test]
        fn zipvoice_cache_distinguishes_text_boundaries_and_prompt_replacements() -> std::io::Result<()> {
            let dir = tempfile::tempdir()?;
            let prompt = dir.path().join("prompt.wav");
            std::fs::write(&prompt, b"first reference")?;
            let first = prompt_fingerprint(&prompt).unwrap();
            std::fs::write(&prompt, b"other reference")?;
            let second = prompt_fingerprint(&prompt).unwrap();
            let voice = "custom_voice";
            let key = zipvoice_cache_key("compact", 6, voice, &first, "P:Q", "R");
            assert_ne!(key, zipvoice_cache_key("compact", 6, voice, &first, "P", "Q:R"));
            assert_ne!(key, zipvoice_cache_key("compact", 6, voice, &second, "P:Q", "R"));
            Ok(())
        }

        #[test]
        fn zipvoice_prompt_normalization_balances_voice_and_language_pace() {
            let zh = "真正的阅读是一场跨越时间与空间的深度对话，欢迎使用本地离线语音。";
            let en = "Reading deeply opens a quiet door into another world of ideas and calm reflection.";
            let british_male_prompt =
                "The difference in the rainbow depends considerably upon the size of the drops.";
            let gentle_female_prompt = "希望你以后能够做的比我还好哟。";
            let calm_male_prompt = "在那之后完全收购那家公司，因此保持管理层的一致性。";

            // Fast English prompt reading Chinese should be stretched > 2.0x to avoid rushed playback.
            let bm_zh = zipvoice_prompt_stretch_factor(3.77, british_male_prompt, zh);
            assert!((2.0..=2.35).contains(&bm_zh), "bm_zh={bm_zh}");
            // Naturally paced Chinese prompt reading Chinese stays 1.0x.
            assert_eq!(zipvoice_prompt_stretch_factor(5.35, calm_male_prompt, zh), 1.0);
            // Slow Chinese prompt reading English should be compressed ~0.5x to avoid dragging.
            let gf_en = zipvoice_prompt_stretch_factor(3.48, gentle_female_prompt, en);
            assert!((0.45..=0.60).contains(&gf_en), "gf_en={gf_en}");

            // WSOLA stretch preserves finiteness and scales length smoothly.
            let sr = 16_000;
            let wave: Vec<f32> = (0..sr * 2)
                .map(|i| (2.0 * std::f32::consts::PI * 220.0 * i as f32 / sr as f32).sin() * 0.5)
                .collect();
            let stretched = wsola_time_stretch(&wave, sr, 1.8);
            assert!(stretched.iter().all(|s| s.is_finite()));
            let ratio = stretched.len() as f32 / wave.len() as f32;
            assert!((ratio - 1.8).abs() < 0.1, "ratio={ratio}");

            let compressed = wsola_time_stretch(&wave, sr, 0.55);
            assert!(compressed.iter().all(|s| s.is_finite()));
            let ratio_c = compressed.len() as f32 / wave.len() as f32;
            assert!((ratio_c - 0.55).abs() < 0.1, "ratio_c={ratio_c}");
        }

        #[test]
        fn zipvoice_ignores_truncated_cached_audio() -> std::io::Result<()> {
            let dir = tempfile::tempdir()?;
            let path = dir.path().join("audio.wav");
            let wav = encode_wav_16bit_mono(&[0.1, -0.1, 0.2], 24_000);
            std::fs::write(&path, &wav)?;
            assert_eq!(read_cached_wav(&path), Some(wav.clone()));
            std::fs::write(&path, &wav[..wav.len() - 2])?;
            assert!(read_cached_wav(&path).is_none());
            Ok(())
        }

        #[test]
        fn zh_number_and_symbol_normalization() {
            assert_eq!(
                normalize_tts_text("第12章：1987年，气温36.5度，增长25%，共3-5天。"),
                "第十二章：一九八七年，气温三十六点五度，增长百分之二十五，共三到五天。"
            );
            assert_eq!(
                normalize_tts_text("4.“肌肉解利”——一个『药罐子』……"),
                "四，肌肉解利，一个药罐子，"
            );
            assert_eq!(
                normalize_tts_text("共205页，10000字，10500人。"),
                "共二百零五页，一万字，一万零五百人。"
            );
            // Pure English should keep English numbers untouched
            assert_eq!(
                normalize_tts_text("Chapter 12 in 1987 had 25% growth."),
                "Chapter 12 in 1987 had 25% growth."
            );
            assert_eq!(
                normalize_tts_text("She can’t wait — it’s here."),
                "She can't wait, it's here."
            );
            assert_eq!(
                normalize_tts_text("chapter–that specs encode intent and intent is durable–to its logical conclusion."),
                "chapter, that specs encode intent and intent is durable, to its logical conclusion."
            );
            assert_eq!(
                normalize_tts_text("他读到 ‘I’m here’ 就停了。"),
                "他读到 I'm here 就停了。"
            );
            // Thousands commas, currency, negative temperatures, 亿, and Chinese book punctuation
            assert_eq!(
                normalize_tts_text("史蒂夫·乔布斯（1955年）曾投入¥1,000,000，营收超100000000，气温-5℃，折扣$20。"),
                "史蒂夫乔布斯，一九五五年，曾投入一百万元，营收超一亿，气温负五摄氏度，折扣二十美元。"
            );
            assert_eq!(
                normalize_tts_text("他说：“好吧……”（其实并不是），然后走了。――见〔注1〕"),
                "他说：好吧，其实并不是，然后走了。见注一"
            );
            assert_eq!(
                normalize_tts_text("票价€50或£30，室温22.5°C，最高98°F，\"不错\"★"),
                "票价五十欧元或三十英镑，室温二十二点五摄氏度，最高九十八华氏度，不错"
            );
            // Collapse NBSP, full-width spaces, newlines, and stray inter-CJK spaces while keeping English spaces.
            assert_eq!(
                normalize_tts_text("叶\u{00A0}文　洁\n看着  雷达   天线，读到  Hello\u{00A0}world。"),
                "叶文洁看着雷达天线，读到 Hello world。"
            );
        }

        #[test]
        fn zipvoice_clauses_keep_words_and_punctuation() {
            let text = normalize_tts_text(
                "The philosophical shift Spec-as-source takes the principle from earlier in this chapter–that specs encode intent and intent is durable–to its logical conclusion. If your specifications are complete and correct, the implementation is recoverable. If your implementation is complete but your intentions aren’t written down anywhere, you’ve built something you can’t reliably evolve.",
            );
            let clauses = split_for_zipvoice(&text);
            assert!(clauses.len() <= 4, "clauses={clauses:?}");
            assert!(!text.contains('–'));
            assert!(text.contains("aren't") && text.contains("you've") && text.contains("can't"));
            assert!(clauses.iter().all(|(c, _)| !c.is_empty()));

            let long_en = "The decimal is 3.14. Dr. Chen acknowledged the result previously in a very comprehensive monograph that explored how long English sentences should split cleanly at sentence boundaries without chopping short phrases.";
            let clauses = split_for_zipvoice(long_en);
            assert_eq!(clauses[0], ("The decimal is 3.14.".into(), 160));
            assert!(clauses[1].0.starts_with("Dr. Chen"));

            let text = "上午出门的时候天色还很晴朗，到了中午天空逐渐阴沉下来。回家后大家便决定一起吃晚饭。";
            let clauses = split_for_zipvoice(text);
            assert_eq!(
                clauses.iter().map(|(clause, _)| clause.as_str()).collect::<String>(),
                text
            );
            assert_eq!(clauses[0].1, 160);

            // Mixed Chinese-English sentence should stay intact instead of chopping at 38 chars.
            let mixed = "所谓 Spec-as-source 理念，就是把 specification 当作 single source of truth 来维护。";
            let mixed_clauses = split_for_zipvoice(mixed);
            assert_eq!(mixed_clauses.len(), 1, "mixed_clauses={mixed_clauses:?}");

            // Technical diagram description with parentheses, semicolons, and tight punctuation
            let diagram = normalize_tts_text(
                "(description: “Spec lives in the repo; evolves with the code; checked into version control”), Level 3 “Spec-as-Source”(description: “Spec is the primary artifact; code is generated from it”). An arrow or staircase visual suggests progression upward. Style:clean, minimal technical diagram,black on white, suitable for a technical book.",
            );
            assert!(diagram.contains("Style: clean, minimal technical diagram, black on white"), "diagram={diagram}");
            assert!(!diagram.contains('(') && !diagram.contains(')'));
            let diagram_clauses = split_for_zipvoice(&diagram);
            assert!(diagram_clauses.len() <= 4, "diagram_clauses={diagram_clauses:?}");
            assert!(diagram_clauses.iter().all(|(c, _)| c.len() >= 35), "diagram_clauses={diagram_clauses:?}");
        }

        #[test]
        fn hot_zipvoice_clips_are_attenuated_without_distorting_the_waveform() {
            let mut peaks = [1.2, 0.6, -0.3, f32::NAN];
            reserve_playback_headroom(&mut peaks);
            assert!(peaks[0] <= 0.707 && peaks[0] > 0.706);
            assert!((peaks[1] - peaks[0] * 0.5).abs() < 1e-6);
            assert!((peaks[2] + peaks[0] * 0.25).abs() < 1e-6);
            assert_eq!(peaks[3], 0.0);
            let mut quiet = [-0.12, 0.0, 0.1];
            reserve_playback_headroom(&mut quiet);
            assert_eq!(quiet, [-0.12, 0.0, 0.1]);
        }

        #[test]
        fn zipvoice_clip_edges_fade_to_silence() {
            let samples: Vec<_> = (0..2_400)
                .map(|index| 0.1 + 0.6 * (index as f32 * std::f32::consts::TAU / 11.0).cos())
                .collect();
            let cleaned = clean_chunk_samples(&samples, 24_000);
            assert_eq!(cleaned.first(), Some(&0.0));
            assert_eq!(cleaned.last(), Some(&0.0));
            assert!(cleaned.iter().all(|sample| sample.is_finite()));
            assert!(cleaned[240..2_160].iter().any(|sample| sample.abs() > 0.5));
        }

        #[test]
        fn compact_denoising_suppresses_hiss_and_quiet_floor_while_preserving_speech() {
            let sr = 24_000u32;
            let len = 4_800usize;
            // 1 kHz speech-band sine should pass cleanly (> 85% amplitude).
            let speech: Vec<f32> = (0..len)
                .map(|i| 0.5 * (std::f32::consts::TAU * 1_000.0 * i as f32 / sr as f32).sin())
                .collect();
            let speech_out = clean_chunk_samples_with_profile(&speech, sr, true);
            let speech_peak = speech_out[600..len - 600]
                .iter()
                .fold(0.0_f32, |a, &b| a.max(b.abs()));
            assert!(speech_peak > 0.43, "speech_peak={speech_peak}");

            // 10.5 kHz quantization hiss should be strongly attenuated (> 12 dB).
            let hiss: Vec<f32> = (0..len)
                .map(|i| 0.5 * (std::f32::consts::TAU * 10_500.0 * i as f32 / sr as f32).sin())
                .collect();
            let hiss_out = clean_chunk_samples_with_profile(&hiss, sr, true);
            let hiss_peak = hiss_out[600..len - 600]
                .iter()
                .fold(0.0_f32, |a, &b| a.max(b.abs()));
            assert!(hiss_peak < 0.12, "hiss_peak={hiss_peak}");

            // Quiet -42 dB pause noise floor should be pushed down by the soft gate.
            let floor: Vec<f32> = (0..len)
                .map(|i| 0.008 * (std::f32::consts::TAU * 800.0 * i as f32 / sr as f32).sin())
                .collect();
            let floor_out = clean_chunk_samples_with_profile(&floor, sr, true);
            let floor_peak = floor_out[len / 2..len - 600]
                .iter()
                .fold(0.0_f32, |a, &b| a.max(b.abs()));
            assert!(floor_peak < 0.0035, "floor_peak={floor_peak}");
        }

        #[test]
        fn candidate_providers_always_ends_with_cpu() {
            assert_eq!(candidate_providers(true).last(), Some(&"cpu"));
            assert_eq!(candidate_providers(false).last(), Some(&"cpu"));
            assert!(optimal_cpu_threads() >= 2);
        }

        #[test]
        fn engine_memory_estimate_covers_the_weights_and_the_room_around_them() {
            // The fp32 runtime holds the weights plus inference activation arenas (~2x).
            assert_eq!(engine_memory_estimate_bytes(300, false), 600);
            assert_eq!(engine_memory_estimate_bytes(0, false), 0);
            // The int8 runtime works on float copies and needs more than the files weigh.
            assert_eq!(engine_memory_estimate_bytes(300, true), 630);
            assert_eq!(
                required_memory_bytes(300, false),
                600 + MEMORY_RESERVE_BYTES
            );
            assert!(synthesis_headroom_bytes(false) > synthesis_headroom_bytes(true));
        }

        #[test]
        fn mobile_clause_splitting_caps_clause_length_for_low_peak_memory() {
            let long_zh = "这是一段较长的中文测试文本，用来模拟真实阅读器里一整段需要连续合成的句子，检验高清版离线语音在生成音频时的真实峰值内存占用情况。";
            let desktop = split_for_zipvoice(long_zh);
            let mobile = split_for_zipvoice_mobile(long_zh);
            assert!(mobile.len() > desktop.len());
            assert!(mobile.iter().all(|(clause, _)| clause.chars().count() <= 24));

            // Normal English sentences with spaces stay intact on mobile instead of splitting mid-sentence.
            let en = "He had always intended to visit him, though to the last always assuring his wife that he should not go.";
            assert_eq!(split_for_zipvoice_mobile(en).len(), 1);
            let en2 = "We are not in a way to know what Mr. Bingley likes, said her mother resentfully.";
            assert_eq!(split_for_zipvoice_mobile(en2).len(), 1);
        }

        #[test]
        fn trim_silence_margins_removes_excess_padding_and_keeps_breath() {
            let sr = 24_000u32;
            let mut clip = vec![0.0_f32; sr as usize]; // 1.0s
            // Speech burst from 0.40s to 0.60s
            for s in &mut clip[9_600..14_400] {
                *s = 0.25;
            }
            let trimmed = trim_silence_margins(&clip, sr, 25, 55);
            // Expect ~0.025 + 0.20 + 0.055 = 0.28s (±0.02s window quantization)
            let dur = trimmed.len() as f32 / sr as f32;
            assert!((0.26..=0.31).contains(&dur), "dur={dur}");
            // Pure silence stays intact rather than collapsing to empty.
            let silent = vec![0.0_f32; sr as usize / 2];
            assert_eq!(trim_silence_margins(&silent, sr, 25, 55).len(), silent.len());
        }

        #[test]
        fn espeak_data_dir_shortens_deep_ios_paths_within_espeak_buffer() {
            let root = tempfile::tempdir().expect("tempdir");
            let deep = root
                .path()
                .join("Containers/Data/Application/12345678-1234-1234-1234-1234567890AB")
                .join("Library/Application Support/com.pskishere.plip/local-tts/models")
                .join("sherpa-onnx-zipvoice-distill-fp32-zh-en-emilia/espeak-ng-data");
            std::fs::create_dir_all(&deep).expect("mkdir deep");

            // Missing phontab must fail cleanly instead of letting espeak-ng call exit(1).
            assert!(resolve_espeak_data_dir(&deep).is_err());

            std::fs::write(deep.join("phontab"), b"phontab").expect("write phontab");
            assert!(deep.to_string_lossy().len() > 160);

            let resolved = resolve_espeak_data_dir(&deep).expect("resolve deep espeak path");
            #[cfg(unix)]
            {
                assert!(
                    resolved.to_string_lossy().len() <= ESPEAK_DATA_DIR_MAX_BYTES,
                    "resolved path too long: {}",
                    resolved.display()
                );
                assert!(resolved.join("phontab").is_file());
                let _ = std::fs::remove_file(&resolved);
            }
        }

        #[test]
        fn memory_budget_refuses_an_engine_the_device_cannot_hold() {
            let hd = model_spec_by_id("fp32").expect("hd model");
            let (weight_bytes, quantized) = spec_weight_bytes(hd);
            let required = required_memory_bytes(weight_bytes, quantized);
            // The HD model needs more than the room the phones give the app.
            assert!(required > 900 * 1024 * 1024);
            assert!(!memory_budget_satisfied(required, Some(required - 1)));
            assert!(memory_budget_satisfied(required, Some(required)));
            // A device that cannot say how much it has left is given the benefit of the doubt.
            assert!(memory_budget_satisfied(required, None));

            let message = memory_budget_message(required, 128 * 1024 * 1024);
            assert!(message.starts_with("设备内存不足"));
            assert!(message.contains("轻量版"));
            assert!(message.contains(&format!("{} MB", required / (1024 * 1024))));
        }

        #[test]
        fn compact_model_asks_for_far_less_memory_than_the_hd_one() {
            let compact = model_spec_by_id("compact").expect("compact model");
            let hd = model_spec_by_id("fp32").expect("hd model");
            let (compact_bytes, compact_quantized) = spec_weight_bytes(compact);
            let (hd_bytes, hd_quantized) = spec_weight_bytes(hd);
            assert!(
                required_memory_bytes(compact_bytes, compact_quantized)
                    < required_memory_bytes(hd_bytes, hd_quantized)
            );
            // The int8 model is quantized on disk, the HD model is not.
            assert!(compact_quantized);
            assert!(!hd_quantized);
        }

        #[test]
        fn only_the_hd_model_needs_a_roomy_phone() {
            let compact = model_spec_by_id("compact").expect("compact model");
            let hd = model_spec_by_id("fp32").expect("hd model");
            // The compact model runs on a small phone, the HD one does not.
            assert_eq!(
                hd_model_min_device_ram_bytes(spec_weight_bytes(compact).0),
                None
            );
            assert_eq!(
                hd_model_min_device_ram_bytes(spec_weight_bytes(hd).0),
                Some(HD_MODEL_MIN_DEVICE_RAM_BYTES)
            );
            // A phone with four gigabytes is asked for the compact model instead.
            let small_phone = 4 * 1024 * 1024 * 1024;
            assert!(small_phone < HD_MODEL_MIN_DEVICE_RAM_BYTES);
        }

        #[test]
        fn preset_local_voices_match_zh_and_en_text_while_preserving_custom() {
            // English preset reading Chinese switches to matching-gender Chinese preset.
            assert_eq!(
                resolve_preset_voice_for_text("british-male", "这是一段中文书的正文。"),
                "calm-male"
            );
            assert_eq!(
                resolve_preset_voice_for_text("british-female", "这是一段中文书的正文。"),
                "gentle-female"
            );
            // Chinese preset reading English switches to matching-gender English preset.
            assert_eq!(
                resolve_preset_voice_for_text("gentle-female", "Pride and Prejudice begins with a famous line."),
                "british-female"
            );
            assert_eq!(
                resolve_preset_voice_for_text("calm-male", "Pride and Prejudice begins with a famous line."),
                "warm-en-male"
            );
            // Same-language presets stay unchanged.
            assert_eq!(
                resolve_preset_voice_for_text("british-male", "It is a truth universally acknowledged."),
                "british-male"
            );
            assert_eq!(
                resolve_preset_voice_for_text("calm-male", "这是一段中文书的正文。"),
                "calm-male"
            );
            // Custom voices always stay unchanged.
            assert_eq!(
                resolve_preset_voice_for_text("custom", "这是一段中文。"),
                "custom"
            );
            assert_eq!(
                resolve_preset_voice_for_text("custom_123", "Hello world from Plip."),
                "custom_123"
            );
        }

        #[cfg(target_os = "macos")]
        #[test]
        fn rust_zipvoice_end_to_end_synthesis() {
            let home = std::env::var("HOME").expect("HOME env");
            let base = PathBuf::from(home)
                .join("Library/Application Support/com.pskishere.plip/local-tts");
            if !is_runtime_ready(&base) || !is_model_ready(&base) {
                eprintln!("Skipping test: local-tts not installed yet");
                return;
            }
            let t0 = Instant::now();
            let mut engine = load_engine(&base).expect("load_engine");
            let init_sec = t0.elapsed().as_secs_f32();

            let mdir = model_dir(&base);
            let (prompt_wav, prompt_txt) =
                preset_prompt(&base, &mdir, DEFAULT_PRESET_VOICE).expect("preset prompt");
            let raw = "第12章：1987年，黄帝曰：其气之盛衰，以至其死，可得闻乎？岐伯曰：人生10岁，五脏始定，血气已通，其气在下，故好走，约占35.5%。";
            let clean = normalize_tts_text(raw);
            let c_prompt = CString::new(prompt_txt).unwrap();
            let c_extra = CString::new(r#"{"min_char_in_sentence": 10}"#).unwrap();

            let generate_fn = engine.generate;
            let destroy_audio_fn = engine.destroy_audio;
            let tts_ptr = engine.tts;
            let _ = engine.provider;
            let fingerprint = prompt_fingerprint(&prompt_wav).expect("prompt fingerprint");
            let (samples, sr) =
                load_prompt_wave(&mut engine, &prompt_wav, fingerprint).expect("prompt wave");

            let gen_cfg = SherpaOnnxGenerationConfig {
                silence_scale: 1.0,
                speed: 1.0,
                sid: 0,
                reference_audio: samples.as_ptr(),
                reference_audio_len: samples.len() as i32,
                reference_sample_rate: sr,
                reference_text: c_prompt.as_ptr(),
                num_steps: ZIPVOICE_STEPS,
                extra: c_extra.as_ptr(),
            };

            let t1 = Instant::now();
            #[cfg(any(target_os = "ios", target_os = "android"))]
            let clauses = split_for_zipvoice_mobile(&clean);
            #[cfg(not(any(target_os = "ios", target_os = "android")))]
            let clauses = split_for_zipvoice(&clean);
            let mut combined: Vec<f32> = Vec::new();
            let mut out_sr = 24_000u32;
            for (idx, (clause, gap_ms)) in clauses.iter().enumerate() {
                let c_clause = CString::new(clause.as_str()).unwrap();
                let audio_ptr = unsafe {
                    generate_fn(
                        tts_ptr,
                        c_clause.as_ptr(),
                        &gen_cfg,
                        std::ptr::null(),
                        std::ptr::null(),
                    )
                };
                assert!(!audio_ptr.is_null());
                let chunk = unsafe {
                    let audio = &*audio_ptr;
                    assert!(audio.n > 0 && !audio.samples.is_null());
                    out_sr = audio.sample_rate as u32;
                    let slice = std::slice::from_raw_parts(audio.samples, audio.n as usize);
                    let cleaned = clean_chunk_samples(slice, out_sr);
                    destroy_audio_fn(audio_ptr);
                    cleaned
                };
                combined.extend_from_slice(&chunk);
                if idx + 1 < clauses.len() {
                    combined.resize(combined.len() + (out_sr as usize) * gap_ms / 1000, 0.0);
                }
            }
            let synth_sec = t1.elapsed().as_secs_f32();
            let dur_sec = combined.len() as f32 / out_sr as f32;
            reserve_playback_headroom(&mut combined);
            let wav_bytes = encode_wav_16bit_mono(&combined, out_sr);

            assert_eq!(&wav_bytes[0..4], b"RIFF");
            assert_eq!(&wav_bytes[8..12], b"WAVE");
            assert!(dur_sec > 5.0, "expected >5s audio, got {dur_sec:.2}s");
            let out_path = std::env::temp_dir().join("plip_zipvoice_e2e.wav");
            std::fs::write(&out_path, &wav_bytes).expect("write wav");
            println!(
                "RUST_E2E_OK clauses={} init={init_sec:.2}s synth={synth_sec:.2}s dur={dur_sec:.2}s rtf={:.2} sr={out_sr} bytes={} out={}",
                clauses.len(),
                synth_sec / dur_sec,
                wav_bytes.len(),
                out_path.display()
            );
        }
    }
}

#[cfg(not(any(
    all(target_os = "macos", target_arch = "aarch64"),
    all(target_os = "ios", target_arch = "aarch64"),
    all(target_os = "windows", target_arch = "x86_64"),
    target_os = "android"
)))]
mod fallback_impl {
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
            model_variant: "compact".to_string(),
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
    ) -> Result<LocalTtsStatus, String> {
        Err("当前平台暂不支持本地 ZipVoice 离线语音".to_string())
    }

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
}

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
pub use platform::{synthesize_wav_bytes, LocalTtsState};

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
) -> Result<LocalTtsStatus, String> {
    platform::remove(app, state).await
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
