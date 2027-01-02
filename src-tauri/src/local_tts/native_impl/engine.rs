use super::*;
use crate::local_tts::ffi::*;
use crate::local_tts::memory::*;
#[cfg(not(plip_ios_sherpa_static))]
use libloading::Library;
#[cfg(unix)]
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::ffi::CString;
use std::path::{Path, PathBuf};
#[cfg(not(any(target_os = "windows", plip_ios_sherpa_static)))]
use std::sync::OnceLock;

// Keep the bundled Android library and the macOS Objective-C classes resident.
#[cfg(any(target_os = "macos", target_os = "android"))]
static LOADED_LIB: OnceLock<Library> = OnceLock::new();


#[cfg(target_os = "windows")]
pub(super) const WINDOWS_RUNTIME_LIBRARIES: [&str; 3] = [
    "sherpa-onnx-c-api.dll",
    "onnxruntime.dll",
    "onnxruntime_providers_shared.dll",
];

#[cfg(target_os = "windows")]
pub(super) fn load_windows_library(dir: &Path) -> Result<Library, String> {
    crate::sherpa_runtime::load(dir)
}

#[cfg(any(target_os = "macos", target_os = "android"))]
pub(super) fn resident_library(base: &Path) -> Result<&'static Library, String> {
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
        return Err("离线语音缺少必要文件，请重新下载".to_string());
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

pub(super) fn load_engine_with_providers(
    base: &Path,
    providers: &[&'static str],
) -> Result<LoadedZipVoice, String> {
    let dir = model_dir(base);
    if !is_model_ready(base) {
        return Err("还没下载离线语音，请先下载".to_string());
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

pub(super) fn load_engine(base: &Path) -> Result<LoadedZipVoice, String> {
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

