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

#[cfg(any(
    target_os = "macos",
    target_os = "android",
    all(
        target_os = "windows",
        any(target_arch = "x86_64", target_arch = "aarch64")
    ),
    plip_ios_sherpa_static
))]
mod native_impl {
    use super::{LocalTtsProgress, LocalTtsStatus};
    use base64::Engine;
    #[cfg(not(plip_ios_sherpa_static))]
    use libloading::Library;
    use sha2::{Digest, Sha256};
    use std::collections::HashMap;
    use std::ffi::{c_char, c_float, c_void, CString};
    use std::io::Write;
    use std::path::{Path, PathBuf};
    #[cfg(target_os = "macos")]
    use std::process::Command;
    use std::sync::atomic::{AtomicBool, Ordering};
    #[cfg(not(target_os = "windows"))]
    use std::sync::OnceLock;
    use std::sync::{Arc, Mutex};
    use tauri::{AppHandle, Emitter, Manager};
    use tokio::sync::RwLock;

    // Keep the bundled Android library and the macOS Objective-C classes resident.
    #[cfg(any(target_os = "macos", target_os = "android"))]
    static LOADED_LIB: OnceLock<Library> = OnceLock::new();

    const SHERPA_VERSION: &str = "v1.13.8";
    const MODEL_DIR_NAME: &str = "sherpa-onnx-zipvoice-distill-int8-zh-en-emilia";
    const MODEL_URL: &str = "https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/sherpa-onnx-zipvoice-distill-int8-zh-en-emilia.tar.bz2";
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

    // ---- sherpa-onnx v1.13.8 C API structs ----

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct SherpaOnnxOfflineTtsVitsModelConfig {
        model: *const c_char,
        lexicon: *const c_char,
        tokens: *const c_char,
        data_dir: *const c_char,
        noise_scale: c_float,
        noise_scale_w: c_float,
        length_scale: c_float,
        dict_dir: *const c_char,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct SherpaOnnxOfflineTtsMatchaModelConfig {
        acoustic_model: *const c_char,
        vocoder: *const c_char,
        lexicon: *const c_char,
        tokens: *const c_char,
        data_dir: *const c_char,
        noise_scale: c_float,
        length_scale: c_float,
        dict_dir: *const c_char,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct SherpaOnnxOfflineTtsKokoroModelConfig {
        model: *const c_char,
        voices: *const c_char,
        tokens: *const c_char,
        data_dir: *const c_char,
        length_scale: c_float,
        dict_dir: *const c_char,
        lexicon: *const c_char,
        lang: *const c_char,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct SherpaOnnxOfflineTtsKittenModelConfig {
        model: *const c_char,
        voices: *const c_char,
        tokens: *const c_char,
        data_dir: *const c_char,
        length_scale: c_float,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct SherpaOnnxOfflineTtsZipvoiceModelConfig {
        tokens: *const c_char,
        encoder: *const c_char,
        decoder: *const c_char,
        vocoder: *const c_char,
        data_dir: *const c_char,
        lexicon: *const c_char,
        feat_scale: c_float,
        t_shift: c_float,
        target_rms: c_float,
        guidance_scale: c_float,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct SherpaOnnxOfflineTtsPocketModelConfig {
        lm_flow: *const c_char,
        lm_main: *const c_char,
        encoder: *const c_char,
        decoder: *const c_char,
        text_conditioner: *const c_char,
        vocab_json: *const c_char,
        token_scores_json: *const c_char,
        voice_embedding_cache_capacity: i32,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct SherpaOnnxOfflineTtsSupertonicModelConfig {
        duration_predictor: *const c_char,
        text_encoder: *const c_char,
        vector_estimator: *const c_char,
        vocoder: *const c_char,
        tts_json: *const c_char,
        unicode_indexer: *const c_char,
        voice_style: *const c_char,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct SherpaOnnxOfflineTtsModelConfig {
        vits: SherpaOnnxOfflineTtsVitsModelConfig,
        num_threads: i32,
        debug: i32,
        provider: *const c_char,
        matcha: SherpaOnnxOfflineTtsMatchaModelConfig,
        kokoro: SherpaOnnxOfflineTtsKokoroModelConfig,
        kitten: SherpaOnnxOfflineTtsKittenModelConfig,
        zipvoice: SherpaOnnxOfflineTtsZipvoiceModelConfig,
        pocket: SherpaOnnxOfflineTtsPocketModelConfig,
        supertonic: SherpaOnnxOfflineTtsSupertonicModelConfig,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct SherpaOnnxOfflineTtsConfig {
        model: SherpaOnnxOfflineTtsModelConfig,
        rule_fsts: *const c_char,
        max_num_sentences: i32,
        rule_fars: *const c_char,
        silence_scale: c_float,
    }

    #[repr(C)]
    struct SherpaOnnxWave {
        samples: *const c_float,
        sample_rate: i32,
        num_samples: i32,
    }

    #[repr(C)]
    struct SherpaOnnxGeneratedAudio {
        samples: *const c_float,
        n: i32,
        sample_rate: i32,
    }

    #[repr(C)]
    struct SherpaOnnxGenerationConfig {
        silence_scale: c_float,
        speed: c_float,
        sid: i32,
        reference_audio: *const c_float,
        reference_audio_len: i32,
        reference_sample_rate: i32,
        reference_text: *const c_char,
        num_steps: i32,
        extra: *const c_char,
    }

    type FnCreateOfflineTts =
        unsafe extern "C" fn(*const SherpaOnnxOfflineTtsConfig) -> *const c_void;
    type FnDestroyOfflineTts = unsafe extern "C" fn(*const c_void);
    type FnReadWave = unsafe extern "C" fn(*const c_char) -> *const SherpaOnnxWave;
    type FnFreeWave = unsafe extern "C" fn(*const SherpaOnnxWave);
    type FnGenerateWithConfig = unsafe extern "C" fn(
        *const c_void,
        *const c_char,
        *const SherpaOnnxGenerationConfig,
        *const c_void,
        *const c_void,
    ) -> *const SherpaOnnxGeneratedAudio;
    type FnDestroyGeneratedAudio = unsafe extern "C" fn(*const SherpaOnnxGeneratedAudio);

    #[cfg(plip_ios_sherpa_static)]
    extern "C" {
        fn SherpaOnnxCreateOfflineTts(config: *const SherpaOnnxOfflineTtsConfig) -> *const c_void;
        fn SherpaOnnxDestroyOfflineTts(tts: *const c_void);
        fn SherpaOnnxReadWave(filename: *const c_char) -> *const SherpaOnnxWave;
        fn SherpaOnnxFreeWave(wave: *const SherpaOnnxWave);
        fn SherpaOnnxOfflineTtsGenerateWithConfig(
            tts: *const c_void,
            text: *const c_char,
            config: *const SherpaOnnxGenerationConfig,
            callback: *const c_void,
            arg: *const c_void,
        ) -> *const SherpaOnnxGeneratedAudio;
        fn SherpaOnnxDestroyOfflineTtsGeneratedAudio(audio: *const SherpaOnnxGeneratedAudio);
    }

    struct CachedPromptWave {
        samples: Vec<f32>,
        sample_rate: i32,
        fingerprint: [u8; 32],
    }

    struct LoadedZipVoice {
        tts: *const c_void,
        destroy_tts: FnDestroyOfflineTts,
        read_wave: FnReadWave,
        free_wave: FnFreeWave,
        generate: FnGenerateWithConfig,
        destroy_audio: FnDestroyGeneratedAudio,
        prompt_cache: HashMap<PathBuf, CachedPromptWave>,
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

    pub struct LocalTtsState {
        engine: Arc<Mutex<Option<LoadedZipVoice>>>,
        installing: Arc<AtomicBool>,
        files: Arc<RwLock<()>>,
        progress: Mutex<Option<LocalTtsProgress>>,
    }

    impl Default for LocalTtsState {
        fn default() -> Self {
            Self {
                engine: Arc::new(Mutex::new(None)),
                installing: Arc::new(AtomicBool::new(false)),
                files: Arc::new(RwLock::new(())),
                progress: Mutex::new(None),
            }
        }
    }

    impl LocalTtsState {
        pub fn shutdown(&self) {
            if let Ok(mut guard) = self.engine.lock() {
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
        use libloading::os::windows::{
            Library as WindowsLibrary, LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR,
            LOAD_LIBRARY_SEARCH_SYSTEM32,
        };
        let path = dir.join(WINDOWS_RUNTIME_LIBRARIES[0]);
        if !path.is_file() {
            return Err("未安装本地语音运行时，请先下载离线语音包".to_string());
        }
        // Resolve dependencies from the runtime directory and Windows itself.
        unsafe {
            WindowsLibrary::load_with_flags(
                path,
                LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_SYSTEM32,
            )
        }
        .map(Library::from)
        .map_err(|error| format!("加载 sherpa-onnx 运行库失败: {error}"))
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

    fn model_dir(base: &Path) -> PathBuf {
        base.join("models").join(MODEL_DIR_NAME)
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
        model_dir(base).exists()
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

    fn zipvoice_model_files_ready(dir: &Path) -> bool {
        dir.join("encoder.int8.onnx").is_file()
            && dir.join("decoder.int8.onnx").is_file()
            && dir.join("tokens.txt").is_file()
            && dir.join("lexicon.txt").is_file()
            && dir.join("espeak-ng-data").is_dir()
    }

    const DEFAULT_PRESET_VOICE: &str = "gentle-female";
    const PROMPT_GENTLE_FEMALE: &[u8] =
        include_bytes!("../resources/zipvoice_prompts/gentle-female.wav");
    const PROMPT_CALM_MALE: &[u8] =
        include_bytes!("../resources/zipvoice_prompts/calm-male.wav");
    const PROMPT_DEEP_EN_MALE: &[u8] =
        include_bytes!("../resources/zipvoice_prompts/deep-en-male.wav");
    const PROMPT_BRITISH_FEMALE: &[u8] =
        include_bytes!("../resources/zipvoice_prompts/british-female.wav");
    const PROMPT_BRITISH_MALE: &[u8] =
        include_bytes!("../resources/zipvoice_prompts/british-male.wav");
    const PROMPT_WARM_EN_MALE: &[u8] =
        include_bytes!("../resources/zipvoice_prompts/warm-en-male.wav");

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
            _ => None,
        }
    }

    fn encode_wav_16bit_mono(samples: &[f32], sample_rate: u32) -> Vec<u8> {
        let data_bytes = (samples.len() * 2) as u32;
        let riff_size = 36u32.saturating_add(data_bytes);
        let byte_rate = sample_rate * 2;
        let mut out = Vec::with_capacity(44 + data_bytes as usize);
        out.extend_from_slice(b"RIFF");
        out.extend_from_slice(&riff_size.to_le_bytes());
        out.extend_from_slice(b"WAVE");
        out.extend_from_slice(b"fmt ");
        out.extend_from_slice(&16u32.to_le_bytes()); // PCM chunk size
        out.extend_from_slice(&1u16.to_le_bytes()); // PCM format
        out.extend_from_slice(&1u16.to_le_bytes()); // mono
        out.extend_from_slice(&sample_rate.to_le_bytes());
        out.extend_from_slice(&byte_rate.to_le_bytes());
        out.extend_from_slice(&2u16.to_le_bytes()); // block align
        out.extend_from_slice(&16u16.to_le_bytes()); // bits per sample
        out.extend_from_slice(b"data");
        out.extend_from_slice(&data_bytes.to_le_bytes());
        for &raw in samples {
            let s = if raw.is_finite() { raw } else { 0.0 };
            let clamped = s.clamp(-1.0, 1.0);
            let pcm = (clamped * 32767.0).round() as i16;
            out.extend_from_slice(&pcm.to_le_bytes());
        }
        out
    }

    fn clean_chunk_samples(samples: &[f32], sample_rate: u32) -> Vec<f32> {
        if samples.is_empty() {
            return Vec::new();
        }
        // 1. Remove DC offset and sanitize any non-finite samples.
        let mut sum = 0.0f64;
        for &s in samples {
            if s.is_finite() {
                sum += s as f64;
            }
        }
        let mean = (sum / samples.len() as f64) as f32;

        // 2. Apply a 30 Hz DC-blocking high-pass and a maximally flat 2nd-order Butterworth
        //    low-pass at 9.2 kHz to suppress high-frequency Vocos / flow-matching electric buzz
        //    near the 12 kHz Nyquist limit while preserving full speech clarity.
        let sr = f64::from(sample_rate.max(8_000));
        let hp_decay = (-2.0 * std::f64::consts::PI * 30.0 / sr).exp();
        let fc = 9_200.0_f64.min(sr * 0.44);
        let w0 = 2.0 * std::f64::consts::PI * fc / sr;
        let cos_w0 = w0.cos();
        let alpha = w0.sin() / std::f64::consts::SQRT_2;
        let a0 = 1.0 + alpha;
        let b0 = ((1.0 - cos_w0) * 0.5) / a0;
        let b1 = (1.0 - cos_w0) / a0;
        let b2 = b0;
        let a1 = (-2.0 * cos_w0) / a0;
        let a2 = (1.0 - alpha) / a0;

        let mut hp_prev_x = 0.0_f64;
        let mut hp_prev_y = 0.0_f64;
        let mut lp_x1 = 0.0_f64;
        let mut lp_x2 = 0.0_f64;
        let mut lp_y1 = 0.0_f64;
        let mut lp_y2 = 0.0_f64;

        let mut out = Vec::with_capacity(samples.len());
        for &raw in samples {
            let x = if raw.is_finite() { (raw - mean) as f64 } else { 0.0 };
            let hp = x - hp_prev_x + hp_decay * hp_prev_y;
            hp_prev_x = x;
            hp_prev_y = hp;

            let lp = b0 * hp + b1 * lp_x1 + b2 * lp_x2 - a1 * lp_y1 - a2 * lp_y2;
            lp_x2 = lp_x1;
            lp_x1 = hp;
            lp_y2 = lp_y1;
            lp_y1 = lp;

            out.push(lp as f32);
        }
        // 5ms cosine fade-in and fade-out to prevent inter-chunk clicks.
        let fade = ((sample_rate as usize) / 200).min(out.len() / 2);
        for i in 0..fade {
            let gain = 0.5 * (1.0 - (std::f32::consts::PI * i as f32 / fade as f32).cos());
            out[i] *= gain;
            let tail = out.len() - 1 - i;
            out[tail] *= gain;
        }
        out
    }

    fn reserve_playback_headroom(samples: &mut [f32]) {
        // Leave about 3 dB of room for routing, sample rate conversion and
        // time stretching. Only turn down hot clips and use a linear gain
        // across the whole clip so the limiter does not add its own harmonics.
        const MAX_PEAK: f32 = 0.707;
        let peak = samples.iter_mut().fold(0.0_f32, |peak, sample| {
            if !sample.is_finite() {
                *sample = 0.0;
            }
            peak.max(sample.abs())
        });
        if peak > MAX_PEAK {
            let gain = MAX_PEAK / peak;
            for sample in samples {
                *sample *= gain;
            }
        }
    }

    fn has_cjk(text: &str) -> bool {
        text.chars().any(|c| {
            ('\u{4E00}'..='\u{9FFF}').contains(&c) || ('\u{3400}'..='\u{4DBF}').contains(&c)
        })
    }

    fn digit_to_zh(d: char) -> &'static str {
        match d {
            '0' => "零",
            '1' => "一",
            '2' => "二",
            '3' => "三",
            '4' => "四",
            '5' => "五",
            '6' => "六",
            '7' => "七",
            '8' => "八",
            '9' => "九",
            _ => "",
        }
    }

    fn digits_read_individually(s: &str) -> String {
        let mut out = String::new();
        for ch in s.chars() {
            out.push_str(digit_to_zh(ch));
        }
        out
    }

    fn section_to_zh(mut n: u64) -> String {
        const DIGITS: [&str; 10] = ["零", "一", "二", "三", "四", "五", "六", "七", "八", "九"];
        const UNITS: [&str; 4] = ["", "十", "百", "千"];
        let mut parts: Vec<String> = Vec::new();
        let mut unit_idx = 0usize;
        let mut need_zero = false;
        while n > 0 && unit_idx < 4 {
            let d = (n % 10) as usize;
            if d == 0 {
                if !parts.is_empty() {
                    need_zero = true;
                }
            } else {
                if need_zero {
                    parts.push("零".to_string());
                    need_zero = false;
                }
                parts.push(format!("{}{}", DIGITS[d], UNITS[unit_idx]));
            }
            n /= 10;
            unit_idx += 1;
        }
        parts.reverse();
        parts.concat()
    }

    fn integer_to_zh(raw: &str) -> String {
        let trimmed = raw.trim_start_matches('0');
        if trimmed.is_empty() {
            return "零".to_string();
        }
        if raw.len() > 1 && raw.starts_with('0') {
            return digits_read_individually(raw);
        }
        if trimmed.len() > 8 {
            return digits_read_individually(trimmed);
        }
        let n: u64 = match trimmed.parse() {
            Ok(v) => v,
            Err(_) => return digits_read_individually(trimmed),
        };
        if n == 0 {
            return "零".to_string();
        }
        let high = n / 10_000;
        let low = n % 10_000;
        let mut res = String::new();
        if high > 0 {
            let h_str = section_to_zh(high);
            if high >= 10 && high < 20 {
                res.push_str(h_str.trim_start_matches('一'));
            } else {
                res.push_str(&h_str);
            }
            res.push('万');
            if low > 0 && low < 1000 {
                res.push('零');
            }
        }
        if low > 0 {
            let l_str = section_to_zh(low);
            if high == 0 && low >= 10 && low < 20 {
                res.push_str(l_str.trim_start_matches('一'));
            } else {
                res.push_str(&l_str);
            }
        }
        res
    }

    fn number_token_to_zh(
        int_part: &str,
        frac_part: Option<&str>,
        next_char: Option<char>,
    ) -> String {
        // 4-digit year followed by '年' -> read digit-by-digit (e.g. 1987年 -> 一九八七年).
        if frac_part.is_none()
            && int_part.len() == 4
            && matches!(next_char, Some('年'))
            && (int_part.starts_with("18")
                || int_part.starts_with("19")
                || int_part.starts_with("20")
                || int_part.starts_with("21"))
        {
            return digits_read_individually(int_part);
        }
        let mut out = integer_to_zh(int_part);
        if let Some(frac) = frac_part {
            out.push('点');
            out.push_str(&digits_read_individually(frac));
        }
        out
    }

    /// Normalize Chinese numbers, percentages, years, ranges and OOV book punctuation
    /// so ZipVoice never hands Arabic digits to English espeak-ng or stalls on rare symbols.
    pub(crate) fn normalize_tts_text(input: &str) -> String {
        let input = input.trim();
        let contains_cjk = has_cjk(input);
        let comma = if contains_cjk { "，" } else { "," };
        let mut text = String::with_capacity(input.len());
        let mut chars = input.chars().peekable();
        let mut previous = ' ';
        while let Some(c) = chars.next() {
            text.push(match c {
                '０'..='９' => char::from_u32(c as u32 - '０' as u32 + '0' as u32).unwrap_or(c),
                '％' => '%',
                '’' if previous.is_ascii_alphabetic()
                    && chars.peek().is_some_and(char::is_ascii_alphabetic) =>
                {
                    '\''
                }
                _ => c,
            });
            previous = c;
        }

        // Replace punctuation that ZipVoice's lexicon treats as OOV (which causes timing/buzz artifacts).
        let replacements = [
            ("……", comma),
            ("...", comma),
            ("…", comma),
            ("——", comma),
            ("—", comma),
            ("『", ""),
            ("』", ""),
            ("「", ""),
            ("」", ""),
            ("《", ""),
            ("》", ""),
            ("【", ""),
            ("】", ""),
            ("（", comma),
            ("）", comma),
            ("“", ""),
            ("”", ""),
            ("‘", ""),
            ("’", ""),
            ("*", ""),
        ];
        for (from, to) in replacements {
            text = text.replace(from, to);
        }

        if !contains_cjk {
            return text;
        }

        let chars: Vec<char> = text.chars().collect();
        let mut out = String::with_capacity(text.len() + 32);
        let mut i = 0;
        while i < chars.len() {
            let c = chars[i];
            if c.is_ascii_digit() {
                let start = i;
                while i < chars.len() && chars[i].is_ascii_digit() {
                    i += 1;
                }
                let int_part: String = chars[start..i].iter().collect();

                // Optional decimal part: e.g. 3.14 (not "4. 肌肉" list marker)
                let mut frac_part: Option<String> = None;
                if i + 1 < chars.len() && chars[i] == '.' && chars[i + 1].is_ascii_digit() {
                    let f_start = i + 1;
                    let mut j = f_start;
                    while j < chars.len() && chars[j].is_ascii_digit() {
                        j += 1;
                    }
                    frac_part = Some(chars[f_start..j].iter().collect());
                    i = j;
                }

                // Percentage: 35.5% -> 百分之三十五点五
                if i < chars.len() && chars[i] == '%' {
                    out.push_str("百分之");
                    out.push_str(&number_token_to_zh(&int_part, frac_part.as_deref(), None));
                    i += 1;
                    continue;
                }

                // Range: 3-5 / 3～10 / 3~10 -> 三到五 / 三到十
                if i + 1 < chars.len()
                    && matches!(chars[i], '-' | '~' | '～' | '－')
                    && chars[i + 1].is_ascii_digit()
                {
                    out.push_str(&number_token_to_zh(&int_part, frac_part.as_deref(), None));
                    out.push('到');
                    i += 1;
                    continue;
                }

                let next_char = chars.get(i).copied();
                out.push_str(&number_token_to_zh(
                    &int_part,
                    frac_part.as_deref(),
                    next_char,
                ));
                // Strip heading-numbering dot like "4.肌肉" -> "四，肌肉"
                if next_char == Some('.') {
                    out.push('，');
                    i += 1;
                }
            } else {
                out.push(c);
                i += 1;
            }
        }
        out
    }

    fn is_sentence_end(text: &[char], index: usize) -> bool {
        let c = text[index];
        if c != '.' {
            return matches!(c, '。' | '！' | '？' | '!' | '?' | '；' | ';');
        }
        if text.get(index + 1).is_some_and(|next| !next.is_whitespace()) {
            return false;
        }
        let mut start = index;
        while start > 0 && text[start - 1].is_ascii_alphabetic() {
            start -= 1;
        }
        let preceding_word: String = text[start..index].iter().collect();
        preceding_word.len() != 1
            && !matches!(
                preceding_word.to_ascii_lowercase().as_str(),
                "mr" | "mrs" | "ms" | "dr" | "st" | "prof" | "vs"
            )
    }

    fn is_latin_word_char(c: char) -> bool {
        c.is_ascii_alphanumeric() || matches!(c, '\'' | '-' | '_' | '.')
    }

    /// Keep clauses short enough for ZipVoice to render cleanly. Prefer punctuation
    /// and keep Latin words together so synthetic cuts do not change pronunciation.
    fn split_for_zipvoice(text: &str) -> Vec<(String, usize)> {
        const MAX_CLAUSE_CHARS: usize = 38;
        let chars: Vec<char> = text.trim().chars().collect();
        let mut remaining = chars.as_slice();
        let mut chunks = Vec::new();
        while remaining.len() > MAX_CLAUSE_CHARS {
            let sentence_end = (0..MAX_CLAUSE_CHARS)
                .rfind(|&index| is_sentence_end(remaining, index));
            let clause_end = (17..MAX_CLAUSE_CHARS)
                .rfind(|&index| matches!(remaining[index], '，' | ',' | '：' | ':' | '、'));
            let (end, gap_ms) = if let Some(index) = sentence_end {
                (index + 1, 160)
            } else if let Some(index) = clause_end {
                (index + 1, 85)
            } else {
                // Do not strand a short tail just to fill the preceding clause.
                let limit = MAX_CLAUSE_CHARS.min(remaining.len() - 7);
                let is_word_boundary = |&index: &usize| {
                    !is_latin_word_char(remaining[index - 1])
                        || !is_latin_word_char(remaining[index])
                };
                let end = (1..=limit)
                    .rfind(is_word_boundary)
                    .or_else(|| {
                        // Allow an unusually long word a little room before falling back
                        // to a forced cut for unbroken strings like URLs.
                        (limit + 1..remaining.len().min(MAX_CLAUSE_CHARS + 13))
                            .find(is_word_boundary)
                    })
                    .unwrap_or(limit);
                (end, 35)
            };
            let clause: String = remaining[..end].iter().collect();
            if clause.chars().any(char::is_alphanumeric) {
                chunks.push((clause.trim().to_string(), gap_ms));
            }
            remaining = &remaining[end..];
            while remaining.first().is_some_and(|c| c.is_whitespace()) {
                remaining = &remaining[1..];
            }
        }
        if remaining.iter().any(|c| c.is_alphanumeric()) {
            chunks.push((remaining.iter().collect(), 0));
        }
        if chunks.is_empty() {
            vec![(text.to_string(), 0)]
        } else {
            chunks
        }
    }

    fn load_engine(base: &Path) -> Result<LoadedZipVoice, String> {
        let dir = model_dir(base);
        if !is_model_ready(base) {
            return Err("未安装 ZipVoice 模型，请先下载离线语音包".to_string());
        }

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

        let c_encoder = CString::new(dir.join("encoder.int8.onnx").to_string_lossy().as_ref())
            .map_err(|e| e.to_string())?;
        let c_decoder = CString::new(dir.join("decoder.int8.onnx").to_string_lossy().as_ref())
            .map_err(|e| e.to_string())?;
        let c_vocoder = CString::new(dir.join("vocos_24khz.onnx").to_string_lossy().as_ref())
            .map_err(|e| e.to_string())?;
        let c_tokens = CString::new(dir.join("tokens.txt").to_string_lossy().as_ref())
            .map_err(|e| e.to_string())?;
        let c_lexicon = CString::new(dir.join("lexicon.txt").to_string_lossy().as_ref())
            .map_err(|e| e.to_string())?;
        let c_data_dir = CString::new(dir.join("espeak-ng-data").to_string_lossy().as_ref())
            .map_err(|e| e.to_string())?;
        let c_provider = CString::new("cpu").map_err(|e| e.to_string())?;

        let mut cfg: SherpaOnnxOfflineTtsConfig = unsafe { std::mem::zeroed() };
        cfg.model.zipvoice.encoder = c_encoder.as_ptr();
        cfg.model.zipvoice.decoder = c_decoder.as_ptr();
        cfg.model.zipvoice.vocoder = c_vocoder.as_ptr();
        cfg.model.zipvoice.tokens = c_tokens.as_ptr();
        cfg.model.zipvoice.lexicon = c_lexicon.as_ptr();
        cfg.model.zipvoice.data_dir = c_data_dir.as_ptr();
        cfg.model.num_threads = if cfg!(any(target_os = "ios", target_os = "android")) {
            2
        } else {
            4
        };
        cfg.model.debug = 0;
        cfg.model.provider = c_provider.as_ptr();
        cfg.max_num_sentences = 1;

        let tts = unsafe { create_tts(&cfg) };
        if tts.is_null() {
            return Err("初始化 ZipVoice 本地语音引擎失败".to_string());
        }

        Ok(LoadedZipVoice {
            tts,
            destroy_tts,
            read_wave,
            free_wave,
            generate,
            destroy_audio,
            prompt_cache: HashMap::new(),
            #[cfg(target_os = "windows")]
            _library: library,
        })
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
            engine.prompt_cache.insert(
                wav_path.to_path_buf(),
                CachedPromptWave {
                    samples,
                    sample_rate,
                    fingerprint,
                },
            );
        }

        let cached = engine
            .prompt_cache
            .get(wav_path)
            .ok_or_else(|| "参考音频缓存缺失".to_string())?;
        Ok((&cached.samples, cached.sample_rate))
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
            if downloaded - last_emit >= 512 * 1024 || (total > 0 && downloaded >= total) {
                last_emit = downloaded;
                let frac = if total > 0 {
                    (downloaded as f32 / total as f32).clamp(0.0, 1.0)
                } else {
                    0.5
                };
                let mb = downloaded as f32 / (1024.0 * 1024.0);
                let msg = if total > 0 {
                    format!(
                        "正在下载 {label} ({:.1} / {:.1} MB)…",
                        mb,
                        total as f32 / (1024.0 * 1024.0)
                    )
                } else {
                    format!("正在下载 {label} ({:.1} MB)…", mb)
                };
                emit_progress(app, stage, base_pct + span_pct * frac, &msg);
            }
        }
        file.flush().map_err(|e| e.to_string())?;
        drop(file);
        std::fs::rename(&tmp, dest).map_err(|e| e.to_string())?;
        Ok(())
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
    const ZIPVOICE_MODEL: DownloadAsset = DownloadAsset {
        filename: "zipvoice.tar.bz2",
        url: MODEL_URL,
        size: 109_162_785,
        sha256: "77219c8b40f4ee8d73a7f902305ff6c1128ef9b54461c41b4ca6ed890b6c2803",
    };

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
                let total = ZIPVOICE_MODEL.size + ZIPVOICE_VOCODER.size;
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
            let model = model_dir(base);
            let vocoder = model.join(ZIPVOICE_VOCODER.filename);
            let needs_model = !zipvoice_model_files_ready(&model);
            let needs_vocoder = needs_model || !vocoder.is_file();
            let counters = Arc::new(Mutex::new([
                if needs_model { 0 } else { ZIPVOICE_MODEL.size },
                if needs_vocoder {
                    0
                } else {
                    ZIPVOICE_VOCODER.size
                },
            ]));
            emit_progress(app, "model", 0.02, "正在准备下载离线语音包…");

            // Schedule both system transfers before waiting for either of them.
            // This allows the two files to finish downloading while iOS suspends Plip.
            let (model_result, vocoder_result) = tokio::join!(
                async {
                    if needs_model {
                        download_ios_asset(app, &staging, &ZIPVOICE_MODEL, 0, counters.clone())
                            .await
                    } else {
                        Ok(())
                    }
                },
                async {
                    if needs_vocoder {
                        download_ios_asset(app, &staging, &ZIPVOICE_VOCODER, 1, counters.clone())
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
                    verify_ios_asset(&staging, &ZIPVOICE_MODEL)?;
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
                        let file = std::fs::File::open(staging.join(ZIPVOICE_MODEL.filename))?;
                        let decoder = bzip2_rs::DecoderReader::new(std::io::BufReader::new(file));
                        tar::Archive::new(decoder).unpack(&unpacked)?;
                        let complete_model = unpacked.join(MODEL_DIR_NAME);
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
                    message: e,
                    progress: None,
                };
            }
        };
        let runtime_ready = is_runtime_ready(&base);
        let model_ready = is_model_ready(&base);
        let custom_prompt_ready = custom_prompt_path(&base).is_file();
        let installing = state.installing.load(Ordering::SeqCst);
        let supported = !cfg!(target_os = "android") || runtime_ready;
        let ready = runtime_ready && model_ready;
        let message = if installing {
            "正在下载离线语音包…"
        } else if ready {
            "本机 ZipVoice 离线语音已就绪"
        } else if !supported {
            "此安装包缺少可用的 ZipVoice 运行库"
        } else if cfg!(any(plip_ios_sherpa_static, target_os = "android")) {
            "需下载离线语音模型（约 155 MB）"
        } else {
            "需下载离线语音包（约 165 MB）"
        };
        LocalTtsStatus {
            supported,
            ready,
            installing,
            runtime_ready,
            model_ready,
            removable: has_downloads(&base),
            custom_prompt_ready,
            message: message.to_string(),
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
                "runtime",
                0.0,
                0.12,
                "sherpa-onnx 运行库",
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

        let model = model_dir(base);
        if !model.join("encoder.int8.onnx").is_file() || !model.join("espeak-ng-data").is_dir() {
            let archive = base.join("zipvoice.tar.bz2");
            download_file(
                &client,
                app,
                MODEL_URL,
                &archive,
                "model",
                0.15,
                0.55,
                "ZipVoice 中英模型",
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
            download_file(
                &client,
                app,
                VOCODER_URL,
                &vocoder,
                "vocoder",
                0.75,
                0.23,
                "Vocos 24kHz 声码器",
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
            stage,
            progress.start,
            progress.end - progress.start,
            label,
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
    ) -> std::io::Result<tar::Archive<bzip2_rs::DecoderReader<std::io::BufReader<std::fs::File>>>>
    {
        let file = std::fs::File::open(path)?;
        Ok(tar::Archive::new(bzip2_rs::DecoderReader::new(
            std::io::BufReader::new(file),
        )))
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

        let model = model_dir(base);
        if !is_model_ready(base) {
            download_portable_asset(
                &client,
                app,
                &staging,
                &ZIPVOICE_MODEL,
                "model",
                0.08..0.64,
                "ZipVoice 中英模型",
            )
            .await?;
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
            emit_progress(app, "model", 0.95, "正在安装离线语音包…");
            let staging = staging.clone();
            tauri::async_runtime::spawn_blocking(move || {
                let finalize = || -> std::io::Result<()> {
                    let unpacked = tempfile::tempdir_in(&staging)?;
                    let archive = staging.join(ZIPVOICE_MODEL.filename);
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
                    let complete_model = unpacked.path().join(MODEL_DIR_NAME);
                    if !zipvoice_model_files_ready(&complete_model) {
                        return Err(std::io::Error::new(
                            std::io::ErrorKind::InvalidData,
                            "ZipVoice model",
                        ));
                    }
                    std::fs::copy(
                        staging.join(ZIPVOICE_VOCODER.filename),
                        complete_model.join(ZIPVOICE_VOCODER.filename),
                    )?;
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
        ignore_missing(std::fs::remove_dir_all(model_dir(base)))?;
        #[cfg(any(target_os = "macos", target_os = "windows"))]
        ignore_missing(std::fs::remove_dir_all(base.join("runtime")))?;
        #[cfg(any(target_os = "android", target_os = "windows"))]
        remove_dir_if_present(&portable_install_dir(base))?;
        Ok(())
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
                b"data" if size > 0 && size % 2 == 0 => data_length = Some(size),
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
        let dest = named_custom_prompt_path(&base, &voice_id)?;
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

    fn prompt_fingerprint(path: &Path) -> Result<[u8; 32], String> {
        let bytes = std::fs::read(path).map_err(|error| format!("读取参考音频失败: {error}"))?;
        Ok(Sha256::digest(bytes).into())
    }

    fn zipvoice_cache_key(
        steps: i32,
        voice: &str,
        prompt_fingerprint: &[u8; 32],
        prompt_text: &str,
        text: &str,
    ) -> String {
        let mut hasher = Sha256::new();
        hasher.update(b"zipvoice_v8");
        hasher.update(steps.to_be_bytes());
        for field in [
            voice.as_bytes(),
            prompt_fingerprint,
            prompt_text.as_bytes(),
            text.as_bytes(),
        ] {
            hasher.update((field.len() as u64).to_be_bytes());
            hasher.update(field);
        }
        let hash = format!("{:x}", hasher.finalize());
        format!("zipvoice_{}.wav", &hash[..24])
    }

    fn read_cached_wav(path: &Path) -> Option<Vec<u8>> {
        let bytes = std::fs::read(path).ok()?;
        let size = bytes.len().checked_sub(44)?;
        let data_size = u32::from_le_bytes(bytes[40..44].try_into().ok()?) as usize;
        if bytes.starts_with(b"RIFF")
            && &bytes[8..12] == b"WAVE"
            && &bytes[36..40] == b"data"
            && size > 0
            && size % 2 == 0
            && data_size == size
        {
            Some(bytes)
        } else {
            None
        }
    }

    pub async fn synthesize_wav_bytes(
        app: &AppHandle,
        state: &LocalTtsState,
        text: &str,
        voice: &str,
        custom_prompt_text: Option<&str>,
    ) -> Result<Vec<u8>, String> {
        synthesize_wav_bytes_cancellable(app, state, text, voice, custom_prompt_text, || true).await
    }

    pub async fn synthesize_wav_bytes_cancellable(
        app: &AppHandle,
        state: &LocalTtsState,
        text: &str,
        voice: &str,
        custom_prompt_text: Option<&str>,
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
        let files = Arc::clone(&state.files).read_owned().await;
        if !is_current() {
            return Err(INTERRUPTED.into());
        }
        if !is_runtime_ready(&base) || !is_model_ready(&base) {
            return Err("请先下载离线语音包".to_string());
        }
        let mdir = model_dir(&base);
        let voice_id = if voice.trim().is_empty() {
            DEFAULT_PRESET_VOICE.to_string()
        } else {
            voice.trim().to_string()
        };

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

        tauri::async_runtime::spawn_blocking(move || -> Result<Vec<u8>, String> {
            let check_current = || {
                is_current()
                    .then_some(())
                    .ok_or_else(|| INTERRUPTED.to_owned())
            };
            check_current()?;
            let _files = files;
            let fingerprint = prompt_fingerprint(&prompt_wav)?;
            let wav_cache_path = cache_dir.join(zipvoice_cache_key(
                ZIPVOICE_STEPS,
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
            let engine = guard
                .as_mut()
                .ok_or_else(|| "本地离线语音引擎未就绪".to_string())?;

            let c_prompt_text = CString::new(prompt_text.as_str()).map_err(|e| e.to_string())?;
            let c_extra = CString::new(r#"{"min_char_in_sentence": 10}"#)
                .map_err(|e| e.to_string())?;

            let generate_fn = engine.generate;
            let destroy_audio_fn = engine.destroy_audio;
            let tts_ptr = engine.tts;

            let (prompt_samples, prompt_sr) = load_prompt_wave(engine, &prompt_wav, fingerprint)?;

            let gen_cfg = SherpaOnnxGenerationConfig {
                // Preserve the pauses predicted by ZipVoice and avoid splicing quiet audio.
                silence_scale: 1.0,
                speed: 1.0,
                sid: 0,
                reference_audio: prompt_samples.as_ptr(),
                reference_audio_len: prompt_samples.len() as i32,
                reference_sample_rate: prompt_sr,
                reference_text: c_prompt_text.as_ptr(),
                num_steps: ZIPVOICE_STEPS,
                extra: c_extra.as_ptr(),
            };

            let clauses = split_for_zipvoice(&clean);
            let mut combined: Vec<f32> = Vec::new();
            let mut out_sr = 24_000u32;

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
                if audio_ptr.is_null() {
                    return Err("本地 ZipVoice 语音合成失败".to_string());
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
                    let chunk = clean_chunk_samples(samples, out_sr);
                    destroy_audio_fn(audio_ptr);
                    chunk
                };
                combined.extend_from_slice(&cleaned_chunk);
                if idx + 1 < clauses.len() && !cleaned_chunk.is_empty() {
                    let gap_samples = (out_sr as usize) * gap_ms / 1000;
                    combined.resize(combined.len() + gap_samples, 0.0);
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
                    let _ = tmp.persist(&wav_cache_path);
                }
            }
            check_current()?;
            Ok(wav_bytes)
        })
        .await
        .map_err(|e| e.to_string())?
    }

    pub async fn synthesize(
        app: AppHandle,
        state: tauri::State<'_, LocalTtsState>,
        text: String,
        voice: String,
        rate: f32,
        custom_prompt_text: Option<String>,
    ) -> Result<String, String> {
        let _ = rate; // ZipVoice duration predictor is unstable when speed != 1.0; speed is applied cleanly at playback.
        let wav_bytes =
            synthesize_wav_bytes(&app, &state, &text, &voice, custom_prompt_text.as_deref())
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
            let key = zipvoice_cache_key(6, voice, &first, "P:Q", "R");
            assert_ne!(key, zipvoice_cache_key(6, voice, &first, "P", "Q:R"));
            assert_ne!(key, zipvoice_cache_key(6, voice, &second, "P:Q", "R"));
            Ok(())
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
                "She can't wait , it's here."
            );
            assert_eq!(
                normalize_tts_text("他读到 ‘I’m here’ 就停了。"),
                "他读到 I'm here 就停了。"
            );
        }

        #[test]
        fn zipvoice_clauses_keep_words_and_punctuation() {
            let text = "A reader will surely find the newer encyclopedic guide. It adds context to the material.";
            let clauses = split_for_zipvoice(text);
            assert_eq!(
                clauses,
                [
                    ("A reader will surely find the newer".into(), 35),
                    ("encyclopedic guide.".into(), 160),
                    ("It adds context to the material.".into(), 0),
                ]
            );

            let text = "The decimal is 3.14. Dr. Chen acknowledged the result previously.";
            let clauses = split_for_zipvoice(text);
            assert_eq!(clauses[0], ("The decimal is 3.14.".into(), 160));
            assert!(clauses[1].0.starts_with("Dr. Chen"));

            let text = "上午出门的时候天色还很晴朗，到了中午天空逐渐阴沉下来。回家后大家便决定一起吃晚饭。";
            let clauses = split_for_zipvoice(text);
            assert_eq!(
                clauses.iter().map(|(clause, _)| clause.as_str()).collect::<String>(),
                text
            );
            assert_eq!(clauses[0].1, 160);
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
    target_os = "macos",
    target_os = "android",
    all(
        target_os = "windows",
        any(target_arch = "x86_64", target_arch = "aarch64")
    ),
    plip_ios_sherpa_static
)))]
mod fallback_impl {
    use super::LocalTtsStatus;
    use tauri::AppHandle;

    #[derive(Default)]
    pub struct LocalTtsState;

    impl LocalTtsState {
        pub fn shutdown(&self) {}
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
        _is_current: impl Fn() -> bool + Send + 'static,
    ) -> Result<Vec<u8>, String> {
        synthesize_wav_bytes(app, state, text, voice, custom_prompt_text).await
    }

    pub async fn synthesize(
        _app: AppHandle,
        _state: tauri::State<'_, LocalTtsState>,
        _text: String,
        _voice: String,
        _rate: f32,
        _custom_prompt_text: Option<String>,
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
    target_os = "macos",
    target_os = "android",
    all(
        target_os = "windows",
        any(target_arch = "x86_64", target_arch = "aarch64")
    ),
    plip_ios_sherpa_static
)))]
use fallback_impl as platform;
#[cfg(any(
    target_os = "macos",
    target_os = "android",
    all(
        target_os = "windows",
        any(target_arch = "x86_64", target_arch = "aarch64")
    ),
    plip_ios_sherpa_static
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
) -> Result<String, String> {
    platform::synthesize(app, state, text, voice, rate, custom_prompt_text).await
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
