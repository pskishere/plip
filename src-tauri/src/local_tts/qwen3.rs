//! Native Qwen3-TTS 0.6B CustomVoice backend powered by `speech.cpp` (`libspeech`).
//!
//! Runs completely offline in-process via C API FFI on desktop targets where
//! `speech.cpp` publishes self-contained native runtimes (macOS Apple Silicon
//! with Metal, and Windows x86_64 with Vulkan/CPU fallback).

use super::audio::{encode_wav_16bit_mono, reserve_playback_headroom, trim_silence_margins};
use super::text::{char_clause_weight, has_cjk, is_cjk_char, is_latin_word_char, is_sentence_end};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};

pub(super) const QWEN3_VARIANT_ID: &str = "qwen3";
pub(super) const QWEN3_MODEL_DIR_NAME: &str = "qwen3-tts-0.6b-customvoice";
pub(super) const QWEN3_MODEL_FILE_NAME: &str = "Qwen3-TTS-12Hz-0.6B-CustomVoice-Q6_K.gguf";
#[allow(dead_code)]
pub(super) const QWEN3_APPROX_MB: u32 = 948;

pub(super) const fn is_supported() -> bool {
    cfg!(any(
        all(target_os = "macos", target_arch = "aarch64"),
        all(target_os = "windows", target_arch = "x86_64")
    ))
}

pub(super) fn model_dir(base: &Path) -> PathBuf {
    base.join("models").join(QWEN3_MODEL_DIR_NAME)
}

pub(super) fn model_file_path(base: &Path) -> PathBuf {
    model_dir(base).join(QWEN3_MODEL_FILE_NAME)
}

pub(super) fn runtime_root_dir(base: &Path) -> PathBuf {
    base.join("speech-runtime")
}

pub(super) fn is_model_ready(base: &Path) -> bool {
    if !is_supported() {
        return false;
    }
    let path = model_file_path(base);
    std::fs::metadata(&path).is_ok_and(|meta| {
        meta.is_file() && meta.len() == crate::model_download::ASSET_QWEN3_TTS_0_6B_Q6_K.size
    })
}

pub(super) fn has_downloads(base: &Path) -> bool {
    model_dir(base).exists()
        || runtime_root_dir(base).exists()
        || base.join("speech-runtime.zip").exists()
        || base.join("speech-runtime.zip.part").exists()
}

pub(super) fn resolve_qwen3_voice(voice: &str, text: &str) -> &'static str {
    let trimmed = voice.trim();
    match trimmed {
        "serena" => "serena",
        "aiden" => "aiden",
        "ryan" => "ryan",
        "ono_anna" => "ono_anna",
        "sohee" => "sohee",
        // Map retired Qwen3 Chinese speakers and ZipVoice Chinese presets cleanly to Serena.
        "vivian" | "uncle_fu" | "dylan" | "eric" | "news-female" | "news-female-2"
        | "tw-female" | "calm-female" | "anchor-female" | "mellow-male" | "broadcast-male"
        | "tw-male" | "leijun" | "calm-male" | "gentle-female" | "youth-male" => "serena",
        // Map ZipVoice English presets cleanly if a caller switches models mid-session.
        "deep-en-male" | "british-male" => "ryan",
        "warm-en-male" | "podcast-male" => "aiden",
        "british-female" | "us-female" => "serena",
        _ => match detect_qwen3_language(text) {
            "ja" => "ono_anna",
            "ko" => "sohee",
            "zh" => "serena",
            _ => "ryan",
        },
    }
}

pub(super) fn detect_qwen3_language(text: &str) -> &'static str {
    let mut kana = 0usize;
    let mut hangul = 0usize;
    let mut cyrillic = 0usize;
    let mut han = 0usize;
    for ch in text.chars() {
        if ('\u{3040}'..='\u{30FF}').contains(&ch) {
            kana += 1;
        } else if ('\u{AC00}'..='\u{D7AF}').contains(&ch) || ('\u{1100}'..='\u{11FF}').contains(&ch)
        {
            hangul += 1;
        } else if ('\u{0400}'..='\u{04FF}').contains(&ch) {
            cyrillic += 1;
        } else if is_cjk_char(ch) {
            han += 1;
        }
    }
    if kana >= 2 {
        "ja"
    } else if hangul >= 2 {
        "ko"
    } else if cyrillic >= 4 {
        "ru"
    } else if han >= 1 {
        "zh"
    } else {
        "auto"
    }
}

/// Lightweight text cleanup tailored for Qwen3-TTS: strips invisible control
/// chars, normalizes whitespace, and converts currency prefixes before digits
/// in CJK prose (e.g. `¥1,299.50` -> `1,299.50元`) while preserving natural
/// multilingual punctuation and mixed scripts.
pub(super) fn normalize_qwen3_text(input: &str) -> String {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let contains_cjk = has_cjk(trimmed);
    let mut cleaned = String::with_capacity(trimmed.len());
    let mut prev_space = true;
    for ch in trimmed.chars() {
        if matches!(ch, '\u{200B}' | '\u{200C}' | '\u{200D}' | '\u{FEFF}') {
            continue;
        }
        let mapped = match ch {
            '０'..='９' => char::from_u32(ch as u32 - '０' as u32 + '0' as u32).unwrap_or(ch),
            '％' => '%',
            c if c.is_whitespace() => ' ',
            _ => ch,
        };
        if mapped == ' ' {
            if !prev_space {
                cleaned.push(' ');
                prev_space = true;
            }
        } else {
            cleaned.push(mapped);
            prev_space = false;
        }
    }
    let cleaned = cleaned.trim();
    if !contains_cjk {
        return cleaned.to_string();
    }

    let chars: Vec<char> = cleaned.chars().collect();
    let mut out = String::with_capacity(cleaned.len() + 16);
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        if matches!(c, '¥' | '￥' | '$' | '€' | '£')
            && i + 1 < chars.len()
            && chars[i + 1].is_ascii_digit()
        {
            let unit = match c {
                '$' => "美元",
                '€' => "欧元",
                '£' => "英镑",
                _ => "元",
            };
            i += 1;
            while i < chars.len()
                && (chars[i].is_ascii_digit()
                    || (matches!(chars[i], ',' | '.')
                        && chars.get(i + 1).is_some_and(char::is_ascii_digit)))
            {
                out.push(chars[i]);
                i += 1;
            }
            let next_char = chars.get(i).copied();
            if !matches!(
                next_char,
                Some('元' | '块' | '美' | '欧' | '英' | '刀' | '万' | '亿')
            ) {
                out.push_str(unit);
            }
        } else {
            out.push(c);
            i += 1;
        }
    }
    out.trim().to_string()
}

/// Split only very long inputs at sentence/clause boundaries so Qwen3-TTS keeps
/// natural multi-clause prosody without exceeding memory or hitting long-clip
/// voice drift (~180 CJK chars or ~450 Latin chars per chunk).
pub(super) fn split_for_qwen3(text: &str) -> Vec<(String, usize)> {
    const MAX_WEIGHT: usize = 6_600;
    const MIN_WEIGHT: usize = 2_400;
    const MIN_TAIL_WEIGHT: usize = 450;

    let chars: Vec<char> = text.trim().chars().collect();
    let mut remaining = chars.as_slice();
    let mut chunks = Vec::new();
    let mut prefix_weights = Vec::with_capacity(remaining.len() + 1);
    loop {
        prefix_weights.clear();
        prefix_weights.push(0usize);
        let mut total_weight = 0usize;
        for &ch in remaining {
            total_weight += char_clause_weight(ch);
            prefix_weights.push(total_weight);
        }
        if total_weight <= MAX_WEIGHT {
            break;
        }

        let max_clause_chars = (1..=remaining.len())
            .rfind(|&idx| prefix_weights[idx] <= MAX_WEIGHT)
            .unwrap_or(1);
        let min_clause_chars = (0..max_clause_chars)
            .find(|&idx| prefix_weights[idx] >= MIN_WEIGHT)
            .unwrap_or(max_clause_chars);

        let sentence_end = (0..max_clause_chars).rfind(|&index| is_sentence_end(remaining, index));
        let clause_end = (min_clause_chars..max_clause_chars)
            .rfind(|&index| matches!(remaining[index], '，' | ',' | '：' | ':' | '、' | '；' | ';'));
        let (end, gap_ms) = if let Some(index) = sentence_end {
            (index + 1, 150)
        } else if let Some(index) = clause_end {
            (index + 1, 80)
        } else {
            let tail_limit = (1..=max_clause_chars)
                .rfind(|&idx| total_weight - prefix_weights[idx] >= MIN_TAIL_WEIGHT)
                .unwrap_or(max_clause_chars);
            let limit = max_clause_chars.min(tail_limit).max(1);
            let is_word_boundary = |&index: &usize| {
                !is_latin_word_char(remaining[index - 1]) || !is_latin_word_char(remaining[index])
            };
            let end = (1..=limit)
                .rfind(is_word_boundary)
                .or_else(|| {
                    (limit + 1..remaining.len().min(max_clause_chars + 24)).find(is_word_boundary)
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

pub(super) fn qwen3_cache_key(voice: &str, language: &str, text: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"qwen3_customvoice_q6k_v1");
    for field in [voice.as_bytes(), language.as_bytes(), text.as_bytes()] {
        hasher.update((field.len() as u64).to_be_bytes());
        hasher.update(field);
    }
    let hash = format!("{:x}", hasher.finalize());
    format!("qwen3_{}.wav", &hash[..24])
}

#[allow(dead_code)]
pub(super) fn deterministic_seed(voice: &str, language: &str, clause: &str) -> i64 {
    let mut hasher = Sha256::new();
    hasher.update(b"plip_qwen3_seed_v1");
    for field in [voice.as_bytes(), language.as_bytes(), clause.as_bytes()] {
        hasher.update((field.len() as u64).to_be_bytes());
        hasher.update(field);
    }
    let digest = hasher.finalize();
    let raw = u64::from_be_bytes([
        digest[0], digest[1], digest[2], digest[3], digest[4], digest[5], digest[6], digest[7],
    ]);
    // speech.cpp accepts seeds in [0, 2^53 - 1].
    (raw & ((1u64 << 53) - 1)) as i64
}

/// Clean Qwen3-TTS 24 kHz output without heavy low-pass filtering: remove DC
/// offset, trim excess leading/trailing silence (Qwen3 0.6B often starts with
/// 240–500 ms of silence), and apply a 5 ms cosine edge fade to avoid clicks.
pub(super) fn clean_qwen3_samples(samples: &[f32], sample_rate: u32) -> Vec<f32> {
    if samples.is_empty() {
        return Vec::new();
    }
    let mut sum = 0.0_f64;
    for &s in samples {
        if s.is_finite() {
            sum += f64::from(s);
        }
    }
    let mean = (sum / samples.len() as f64) as f32;
    let mut out: Vec<f32> = samples
        .iter()
        .map(|&s| if s.is_finite() { s - mean } else { 0.0 })
        .collect();

    let trimmed = trim_silence_margins(&out, sample_rate, 25, 55);
    if trimmed.len() < out.len() {
        out = trimmed.to_vec();
    }

    let fade = ((sample_rate as usize) / 200).min(out.len() / 2);
    for i in 0..fade {
        let gain = 0.5 * (1.0 - (std::f32::consts::PI * i as f32 / fade as f32).cos());
        out[i] *= gain;
        let tail = out.len() - 1 - i;
        out[tail] *= gain;
    }
    out
}

pub(super) fn finalize_qwen3_wav(chunks: Vec<(Vec<f32>, usize)>, sample_rate: u32) -> Result<Vec<u8>, String> {
    let mut combined: Vec<f32> = Vec::new();
    let total = chunks.len();
    for (idx, (raw_samples, gap_ms)) in chunks.into_iter().enumerate() {
        let cleaned = clean_qwen3_samples(&raw_samples, sample_rate);
        combined.extend_from_slice(&cleaned);
        if idx + 1 < total && !cleaned.is_empty() && gap_ms > 0 {
            let gap_samples = (sample_rate as usize) * gap_ms / 1000;
            combined.resize(combined.len() + gap_samples, 0.0);
        }
    }
    if combined.is_empty() {
        return Err("本地 Qwen3 语音返回空音频".to_string());
    }
    reserve_playback_headroom(&mut combined);
    Ok(encode_wav_16bit_mono(&combined, sample_rate))
}

#[cfg(any(
    all(target_os = "macos", target_arch = "aarch64"),
    all(target_os = "windows", target_arch = "x86_64")
))]
mod desktop_impl {
    use super::*;
    use crate::local_tts::memory::optimal_cpu_threads;
    use libloading::Library;
    use std::ffi::{CStr, CString};
    use std::fs::{self, File, OpenOptions};
    use std::io;
    use std::os::raw::{c_char, c_float, c_int, c_void};
    #[cfg(target_os = "macos")]
    use std::sync::OnceLock;
    use tauri::AppHandle;

    const SPEECH_RUNTIME_VERSION: &str = "v0.20.3";
    const MAX_RUNTIME_EXTRACT_BYTES: u64 = 256 * 1024 * 1024;

    const SPEECH_OK: c_int = 0;
    const SPEECH_CANCELLED: c_int = 1;
    const SPEECH_OPT_VOICE: c_int = 0;
    const SPEECH_OPT_LANGUAGE: c_int = 1;
    const SPEECH_OPT_SEED: c_int = 2;
    const SPEECH_OPT_MAX_SECONDS: c_int = 7;

    type FnLastError = unsafe extern "C" fn() -> *const c_char;
    type FnLoadParamsNew = unsafe extern "C" fn(*mut *mut c_void) -> c_int;
    type FnLoadParamsFree = unsafe extern "C" fn(*mut c_void);
    type FnLoadParamsSetDevice = unsafe extern "C" fn(*mut c_void, *const c_char) -> c_int;
    type FnLoadParamsSetThreads = unsafe extern "C" fn(*mut c_void, c_int) -> c_int;
    type FnLoadParamsSetWarmup = unsafe extern "C" fn(*mut c_void, c_int) -> c_int;
    type FnModelLoad =
        unsafe extern "C" fn(*const c_char, *const c_void, *mut *mut c_void) -> c_int;
    type FnModelFree = unsafe extern "C" fn(*mut c_void);
    type FnModelGetInfo = unsafe extern "C" fn(*const c_void, *mut *mut c_void) -> c_int;
    type FnModelInfoFree = unsafe extern "C" fn(*mut c_void);
    type FnModelInfoSampleRate = unsafe extern "C" fn(*const c_void) -> c_int;
    type FnRequestNew = unsafe extern "C" fn(*mut c_void, *mut *mut c_void) -> c_int;
    type FnRequestFree = unsafe extern "C" fn(*mut c_void);
    type FnRequestSetText = unsafe extern "C" fn(*mut c_void, *const c_char) -> c_int;
    type FnRequestSetString = unsafe extern "C" fn(*mut c_void, c_int, *const c_char) -> c_int;
    type FnRequestSetInt = unsafe extern "C" fn(*mut c_void, c_int, i64) -> c_int;
    type FnRequestSetFloat = unsafe extern "C" fn(*mut c_void, c_int, f64) -> c_int;
    type FnAudioCallback =
        unsafe extern "C" fn(*const c_float, usize, *mut c_void) -> c_int;
    type FnSynthesize =
        unsafe extern "C" fn(*mut c_void, FnAudioCallback, *mut c_void) -> c_int;

    #[cfg(target_os = "macos")]
    static SPEECH_LIB: OnceLock<Library> = OnceLock::new();

    fn runtime_version_dir(base: &Path) -> PathBuf {
        runtime_root_dir(base).join(SPEECH_RUNTIME_VERSION)
    }

    #[cfg(target_os = "macos")]
    fn runtime_library_path(base: &Path) -> PathBuf {
        runtime_version_dir(base).join("libspeech.4.dylib")
    }

    #[cfg(target_os = "windows")]
    fn runtime_library_path(base: &Path) -> PathBuf {
        runtime_version_dir(base).join("speech.dll")
    }

    #[cfg(target_os = "macos")]
    fn runtime_asset() -> &'static crate::model_download::AssetSpec {
        &crate::model_download::ASSET_SPEECH_CPP_MACOS_ARM64
    }

    #[cfg(target_os = "windows")]
    fn runtime_asset() -> &'static crate::model_download::AssetSpec {
        &crate::model_download::ASSET_SPEECH_CPP_WIN_X64
    }

    pub(in crate::local_tts) fn is_runtime_ready(base: &Path) -> bool {
        #[cfg(target_os = "macos")]
        {
            runtime_library_path(base).is_file()
        }
        #[cfg(target_os = "windows")]
        {
            let dir = runtime_version_dir(base);
            ["speech.dll", "ggml.dll", "ggml-base.dll"]
                .iter()
                .all(|name| dir.join(name).is_file())
        }
    }

    fn unpack_runtime_zip(archive_path: &Path, dest_dir: &Path) -> Result<(), String> {
        let file = File::open(archive_path)
            .map_err(|e| format!("打开 speech.cpp 运行库压缩包失败: {e}"))?;
        let mut archive = zip::ZipArchive::new(file)
            .map_err(|e| format!("解析 speech.cpp 运行库压缩包失败: {e}"))?;

        let parent = dest_dir
            .parent()
            .ok_or_else(|| "无法确定 speech.cpp 运行库目录".to_string())?;
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        let staging = tempfile::tempdir_in(parent).map_err(|e| e.to_string())?;
        let mut remaining = MAX_RUNTIME_EXTRACT_BYTES;

        for idx in 0..archive.len() {
            let mut entry = archive
                .by_index(idx)
                .map_err(|e| format!("读取 speech.cpp 压缩条目失败: {e}"))?;
            let Some(enclosed) = entry.enclosed_name() else {
                return Err("speech.cpp 安装包包含无效路径".to_string());
            };
            if !entry.is_file() || entry.is_symlink() {
                continue;
            }
            let Some(name) = enclosed.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            let keep = {
                #[cfg(target_os = "macos")]
                {
                    name.starts_with("libspeech.") && name.ends_with(".dylib") && entry.size() > 1024
                }
                #[cfg(target_os = "windows")]
                {
                    let lower = name.to_ascii_lowercase();
                    lower == "speech.dll" || (lower.starts_with("ggml") && lower.ends_with(".dll"))
                }
            };
            if !keep {
                continue;
            }
            remaining = remaining
                .checked_sub(entry.size())
                .ok_or_else(|| "speech.cpp 安装包超出解压大小限制".to_string())?;
            let target = staging.path().join(name);
            let mut out = OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&target)
                .map_err(|e| format!("写入运行库文件失败: {e}"))?;
            io::copy(&mut entry, &mut out)
                .map_err(|e| format!("解压运行库文件失败: {e}"))?;
        }

        #[cfg(target_os = "macos")]
        if !staging.path().join("libspeech.4.dylib").is_file() {
            return Err("speech.cpp 安装包缺少 libspeech.4.dylib".to_string());
        }
        #[cfg(target_os = "windows")]
        if !["speech.dll", "ggml.dll", "ggml-base.dll"]
            .iter()
            .all(|name| staging.path().join(name).is_file())
        {
            return Err("speech.cpp 安装包缺少必要的 DLL 文件".to_string());
        }

        if dest_dir.exists() {
            fs::remove_dir_all(dest_dir)
                .map_err(|e| format!("清理旧版 speech.cpp 运行库失败: {e}"))?;
        }
        let completed = staging.keep();
        if let Err(error) = fs::rename(&completed, dest_dir) {
            let _ = fs::remove_dir_all(&completed);
            return Err(format!("安装 speech.cpp 运行库失败: {error}"));
        }
        Ok(())
    }

    pub(in crate::local_tts) async fn install(
        app: &AppHandle,
        base: &Path,
        emit_progress: fn(&AppHandle, &str, f32, &str),
    ) -> Result<(), String> {
        fs::create_dir_all(runtime_root_dir(base)).map_err(|e| e.to_string())?;
        fs::create_dir_all(model_dir(base)).map_err(|e| e.to_string())?;

        if !is_runtime_ready(base) {
            let archive = base.join("speech-runtime.zip");
            let runtime_spec = crate::download_progress::DownloadSpec::new(
                "Qwen3 离线语音运行库",
                "runtime",
                0.0,
                0.08,
            );
            crate::model_download::download_verified_asset(
                app,
                runtime_asset(),
                &archive,
                &runtime_spec,
                |frac, msg| emit_progress(app, "runtime", frac, msg),
            )
            .await?;

            emit_progress(app, "runtime", 0.09, "正在解压 Qwen3 运行库…");
            let dest_dir = runtime_version_dir(base);
            let archive_clone = archive.clone();
            tauri::async_runtime::spawn_blocking(move || {
                let res = unpack_runtime_zip(&archive_clone, &dest_dir);
                let _ = fs::remove_file(&archive_clone);
                res
            })
            .await
            .map_err(|e| e.to_string())??;
        }

        if !is_model_ready(base) {
            let dest = model_file_path(base);
            let model_spec = crate::download_progress::DownloadSpec::new(
                "Qwen3-TTS 0.6B 模型",
                "model",
                0.10,
                0.88,
            );
            crate::model_download::download_verified_asset(
                app,
                &crate::model_download::ASSET_QWEN3_TTS_0_6B_Q6_K,
                &dest,
                &model_spec,
                |frac, msg| emit_progress(app, "model", frac, msg),
            )
            .await?;
        }

        Ok(())
    }

    pub(in crate::local_tts) fn remove_files(base: &Path) -> io::Result<()> {
        for path in [
            base.join("speech-runtime.zip"),
            base.join("speech-runtime.zip.part"),
        ] {
            match fs::remove_file(path) {
                Ok(()) => {}
                Err(err) if err.kind() == io::ErrorKind::NotFound => {}
                Err(err) => return Err(err),
            }
        }
        for dir in [model_dir(base), runtime_root_dir(base)] {
            match fs::remove_dir_all(dir) {
                Ok(()) => {}
                Err(err) if err.kind() == io::ErrorKind::NotFound => {}
                Err(err) => return Err(err),
            }
        }
        Ok(())
    }

    #[cfg(target_os = "macos")]
    fn load_library(base: &Path) -> Result<&'static Library, String> {
        if let Some(lib) = SPEECH_LIB.get() {
            return Ok(lib);
        }
        let path = runtime_library_path(base);
        if !path.is_file() {
            return Err("还没下载 Qwen3 离线语音，请先下载".to_string());
        }
        let lib = unsafe { Library::new(&path) }
            .map_err(|error| format!("加载 Qwen3 离线语音运行库失败: {error}"))?;
        Ok(SPEECH_LIB.get_or_init(|| lib))
    }

    #[cfg(target_os = "windows")]
    fn load_library(base: &Path) -> Result<Library, String> {
        use libloading::os::windows::{
            Library as WindowsLibrary, LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR,
            LOAD_LIBRARY_SEARCH_SYSTEM32,
        };
        let path = runtime_library_path(base);
        if !path.is_file() {
            return Err("还没下载 Qwen3 离线语音，请先下载".to_string());
        }
        let flags = LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_SYSTEM32;
        unsafe { WindowsLibrary::load_with_flags(&path, flags) }
            .map(Library::from)
            .map_err(|error| format!("加载 Qwen3 离线语音运行库失败: {error}"))
    }

    struct SpeechSymbols {
        last_error: FnLastError,
        load_params_new: FnLoadParamsNew,
        load_params_free: FnLoadParamsFree,
        load_params_set_device: FnLoadParamsSetDevice,
        load_params_set_threads: FnLoadParamsSetThreads,
        load_params_set_warmup: FnLoadParamsSetWarmup,
        model_load: FnModelLoad,
        model_free: FnModelFree,
        model_get_info: FnModelGetInfo,
        model_info_free: FnModelInfoFree,
        model_info_sample_rate: FnModelInfoSampleRate,
        request_new: FnRequestNew,
        request_free: FnRequestFree,
        request_set_text: FnRequestSetText,
        request_set_string: FnRequestSetString,
        request_set_int: FnRequestSetInt,
        request_set_float: FnRequestSetFloat,
        synthesize: FnSynthesize,
    }

    unsafe fn resolve_symbols(library: &Library) -> Result<SpeechSymbols, String> {
        macro_rules! sym {
            ($name:literal, $ty:ty) => {
                *library
                    .get::<$ty>($name)
                    .map_err(|e| format!("Qwen3 运行库缺少符号 {}: {e}", String::from_utf8_lossy($name)))?
            };
        }
        Ok(SpeechSymbols {
            last_error: sym!(b"speech_last_error\0", FnLastError),
            load_params_new: sym!(b"speech_load_params_new\0", FnLoadParamsNew),
            load_params_free: sym!(b"speech_load_params_free\0", FnLoadParamsFree),
            load_params_set_device: sym!(b"speech_load_params_set_device\0", FnLoadParamsSetDevice),
            load_params_set_threads: sym!(b"speech_load_params_set_threads\0", FnLoadParamsSetThreads),
            load_params_set_warmup: sym!(b"speech_load_params_set_warmup\0", FnLoadParamsSetWarmup),
            model_load: sym!(b"speech_model_load\0", FnModelLoad),
            model_free: sym!(b"speech_model_free\0", FnModelFree),
            model_get_info: sym!(b"speech_model_get_info\0", FnModelGetInfo),
            model_info_free: sym!(b"speech_model_info_free\0", FnModelInfoFree),
            model_info_sample_rate: sym!(b"speech_model_info_sample_rate\0", FnModelInfoSampleRate),
            request_new: sym!(b"speech_request_new\0", FnRequestNew),
            request_free: sym!(b"speech_request_free\0", FnRequestFree),
            request_set_text: sym!(b"speech_request_set_text\0", FnRequestSetText),
            request_set_string: sym!(b"speech_request_set_string\0", FnRequestSetString),
            request_set_int: sym!(b"speech_request_set_int\0", FnRequestSetInt),
            request_set_float: sym!(b"speech_request_set_float\0", FnRequestSetFloat),
            synthesize: sym!(b"speech_synthesize\0", FnSynthesize),
        })
    }

    fn read_last_error(last_error_fn: FnLastError) -> String {
        let ptr = unsafe { last_error_fn() };
        if ptr.is_null() {
            return "未知错误".to_string();
        }
        unsafe { CStr::from_ptr(ptr) }
            .to_string_lossy()
            .trim()
            .to_string()
    }

    struct LoadParamsGuard {
        ptr: *mut c_void,
        free_fn: FnLoadParamsFree,
    }

    impl Drop for LoadParamsGuard {
        fn drop(&mut self) {
            if !self.ptr.is_null() {
                unsafe { (self.free_fn)(self.ptr) };
                self.ptr = std::ptr::null_mut();
            }
        }
    }

    struct RequestGuard {
        ptr: *mut c_void,
        free_fn: FnRequestFree,
    }

    impl Drop for RequestGuard {
        fn drop(&mut self) {
            if !self.ptr.is_null() {
                unsafe { (self.free_fn)(self.ptr) };
                self.ptr = std::ptr::null_mut();
            }
        }
    }

    pub(in crate::local_tts) struct LoadedQwen3 {
        model: *mut c_void,
        sample_rate: u32,
        symbols: SpeechSymbols,
        #[cfg(target_os = "windows")]
        _library: Library,
    }

    // SAFETY: LoadedQwen3 is only accessed while holding LocalTtsState's Mutex.
    unsafe impl Send for LoadedQwen3 {}

    impl Drop for LoadedQwen3 {
        fn drop(&mut self) {
            if !self.model.is_null() {
                // speech.h requires freeing the model before process exit so
                // ggml Metal never aborts during teardown.
                unsafe { (self.symbols.model_free)(self.model) };
                self.model = std::ptr::null_mut();
            }
        }
    }

    pub(in crate::local_tts) fn load_engine(base: &Path) -> Result<LoadedQwen3, String> {
        if !is_model_ready(base) {
            return Err("还没下载 Qwen3 离线语音，请先下载".to_string());
        }
        #[cfg(target_os = "macos")]
        let library = load_library(base)?;
        #[cfg(target_os = "windows")]
        let library = load_library(base)?;

        #[cfg(target_os = "macos")]
        let symbols = unsafe { resolve_symbols(library)? };
        #[cfg(target_os = "windows")]
        let symbols = unsafe { resolve_symbols(&library)? };

        let model_path = model_file_path(base);
        let c_model_path = CString::new(model_path.to_string_lossy().as_ref())
            .map_err(|e| format!("模型路径无效: {e}"))?;

        let threads = optimal_cpu_threads().max(1);
        let mut model: *mut c_void = std::ptr::null_mut();
        let mut last_err = String::new();

        for device in ["auto", "cpu"] {
            let mut params_ptr: *mut c_void = std::ptr::null_mut();
            let status = unsafe { (symbols.load_params_new)(&mut params_ptr) };
            if status < 0 || params_ptr.is_null() {
                last_err = read_last_error(symbols.last_error);
                continue;
            }
            let params = LoadParamsGuard {
                ptr: params_ptr,
                free_fn: symbols.load_params_free,
            };
            let c_device = CString::new(device).map_err(|e| e.to_string())?;
            let _ = unsafe { (symbols.load_params_set_device)(params.ptr, c_device.as_ptr()) };
            let _ = unsafe { (symbols.load_params_set_threads)(params.ptr, threads) };
            let _ = unsafe { (symbols.load_params_set_warmup)(params.ptr, 0) };

            let mut candidate: *mut c_void = std::ptr::null_mut();
            let load_status =
                unsafe { (symbols.model_load)(c_model_path.as_ptr(), params.ptr, &mut candidate) };
            if load_status == SPEECH_OK && !candidate.is_null() {
                model = candidate;
                break;
            }
            last_err = read_last_error(symbols.last_error);
        }

        if model.is_null() {
            return Err(format!("初始化 Qwen3 离线语音引擎失败: {last_err}"));
        }

        let mut sample_rate = 24_000u32;
        let mut info_ptr: *mut c_void = std::ptr::null_mut();
        if unsafe { (symbols.model_get_info)(model, &mut info_ptr) } == SPEECH_OK
            && !info_ptr.is_null()
        {
            let sr = unsafe { (symbols.model_info_sample_rate)(info_ptr) };
            if sr > 0 {
                sample_rate = sr as u32;
            }
            unsafe { (symbols.model_info_free)(info_ptr) };
        }

        Ok(LoadedQwen3 {
            model,
            sample_rate,
            symbols,
            #[cfg(target_os = "windows")]
            _library: library,
        })
    }

    struct CallbackContext<'a> {
        samples: Vec<f32>,
        cancelled: bool,
        is_current: &'a dyn Fn() -> bool,
    }

    unsafe extern "C" fn on_audio_chunk(
        samples: *const c_float,
        n_samples: usize,
        user_data: *mut c_void,
    ) -> c_int {
        if user_data.is_null() {
            return 1;
        }
        let ctx = &mut *(user_data as *mut CallbackContext<'_>);
        if !(ctx.is_current)() {
            ctx.cancelled = true;
            return 1;
        }
        if !samples.is_null() && n_samples > 0 {
            let slice = std::slice::from_raw_parts(samples, n_samples);
            ctx.samples.extend_from_slice(slice);
        }
        0
    }

    impl LoadedQwen3 {
        pub(in crate::local_tts) fn sample_rate(&self) -> u32 {
            self.sample_rate
        }

        pub(in crate::local_tts) fn synthesize_clause(
            &mut self,
            clause: &str,
            voice: &str,
            language: &str,
            is_current: &dyn Fn() -> bool,
        ) -> Result<Vec<f32>, String> {
            const INTERRUPTED: &str = "播放请求已中断。";
            if !is_current() {
                return Err(INTERRUPTED.to_owned());
            }

            let mut req_ptr: *mut c_void = std::ptr::null_mut();
            let status = unsafe { (self.symbols.request_new)(self.model, &mut req_ptr) };
            if status < 0 || req_ptr.is_null() {
                return Err(format!(
                    "创建 Qwen3 合成请求失败: {}",
                    read_last_error(self.symbols.last_error)
                ));
            }
            let req = RequestGuard {
                ptr: req_ptr,
                free_fn: self.symbols.request_free,
            };

            let c_text = CString::new(clause).map_err(|e| e.to_string())?;
            let c_voice = CString::new(voice).map_err(|e| e.to_string())?;
            let c_lang = CString::new(language).map_err(|e| e.to_string())?;

            let set_status = unsafe { (self.symbols.request_set_text)(req.ptr, c_text.as_ptr()) };
            if set_status < 0 {
                return Err(format!(
                    "设置 Qwen3 文本失败: {}",
                    read_last_error(self.symbols.last_error)
                ));
            }
            let voice_status = unsafe {
                (self.symbols.request_set_string)(req.ptr, SPEECH_OPT_VOICE, c_voice.as_ptr())
            };
            if voice_status < 0 {
                return Err(format!(
                    "设置 Qwen3 音色失败: {}",
                    read_last_error(self.symbols.last_error)
                ));
            }
            let lang_status = unsafe {
                (self.symbols.request_set_string)(req.ptr, SPEECH_OPT_LANGUAGE, c_lang.as_ptr())
            };
            if lang_status < 0 {
                return Err(format!(
                    "设置 Qwen3 语种失败: {}",
                    read_last_error(self.symbols.last_error)
                ));
            }

            let seed = deterministic_seed(voice, language, clause);
            let _ = unsafe { (self.symbols.request_set_int)(req.ptr, SPEECH_OPT_SEED, seed) };
            let max_seconds = ((clause.chars().count() as f64) * 0.45 + 10.0).clamp(12.0, 90.0);
            let _ = unsafe {
                (self.symbols.request_set_float)(req.ptr, SPEECH_OPT_MAX_SECONDS, max_seconds)
            };

            let mut ctx = CallbackContext {
                samples: Vec::with_capacity(self.sample_rate as usize * 4),
                cancelled: false,
                is_current,
            };
            let synth_status = unsafe {
                (self.symbols.synthesize)(
                    req.ptr,
                    on_audio_chunk,
                    (&mut ctx as *mut CallbackContext<'_>).cast::<c_void>(),
                )
            };
            if ctx.cancelled || synth_status == SPEECH_CANCELLED || !is_current() {
                return Err(INTERRUPTED.to_owned());
            }
            if synth_status < 0 {
                return Err(format!(
                    "Qwen3 离线语音合成失败: {}",
                    read_last_error(self.symbols.last_error)
                ));
            }
            Ok(ctx.samples)
        }
    }
}

#[cfg(not(any(
    all(target_os = "macos", target_arch = "aarch64"),
    all(target_os = "windows", target_arch = "x86_64")
)))]
mod desktop_impl {
    use super::*;
    use std::io;
    use tauri::AppHandle;

    pub(in crate::local_tts) struct LoadedQwen3;

    pub(in crate::local_tts) fn is_runtime_ready(_base: &Path) -> bool {
        false
    }

    pub(in crate::local_tts) async fn install(
        _app: &AppHandle,
        _base: &Path,
        _emit_progress: fn(&AppHandle, &str, f32, &str),
    ) -> Result<(), String> {
        Err("当前平台暂不支持 Qwen3 离线语音".to_string())
    }

    pub(in crate::local_tts) fn remove_files(_base: &Path) -> io::Result<()> {
        Ok(())
    }

    pub(in crate::local_tts) fn load_engine(_base: &Path) -> Result<LoadedQwen3, String> {
        Err("当前平台暂不支持 Qwen3 离线语音".to_string())
    }

    impl LoadedQwen3 {
        pub(in crate::local_tts) fn sample_rate(&self) -> u32 {
            24_000
        }

        pub(in crate::local_tts) fn synthesize_clause(
            &mut self,
            _clause: &str,
            _voice: &str,
            _language: &str,
            _is_current: &dyn Fn() -> bool,
        ) -> Result<Vec<f32>, String> {
            Err("当前平台暂不支持 Qwen3 离线语音".to_string())
        }
    }
}

pub(super) use desktop_impl::{
    install, is_runtime_ready, load_engine, remove_files, LoadedQwen3,
};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_builtin_and_legacy_voices() {
        assert_eq!(resolve_qwen3_voice("serena", "你好"), "serena");
        assert_eq!(resolve_qwen3_voice("ryan", "Hello"), "ryan");
        assert_eq!(resolve_qwen3_voice("ono_anna", "こんにちは"), "ono_anna");
        assert_eq!(resolve_qwen3_voice("sohee", "안녕하세요"), "sohee");
        assert_eq!(resolve_qwen3_voice("uncle_fu", "你好"), "serena");
        assert_eq!(resolve_qwen3_voice("vivian", "你好"), "serena");
        assert_eq!(resolve_qwen3_voice("calm-male", "你好"), "serena");
        assert_eq!(resolve_qwen3_voice("mellow-male", "你好"), "serena");
        assert_eq!(resolve_qwen3_voice("british-male", "Hello"), "ryan");
        assert_eq!(resolve_qwen3_voice("custom_123", "你好世界"), "serena");
        assert_eq!(resolve_qwen3_voice("custom_123", "こんにちは世界"), "ono_anna");
    }

    #[test]
    fn detects_languages_cleanly() {
        assert_eq!(detect_qwen3_language("这是一段中文和 Apache 2.0 混读。"), "zh");
        assert_eq!(detect_qwen3_language("明日の東京は晴れです。"), "ja");
        assert_eq!(detect_qwen3_language("깊이 있는 독서는 즐겁습니다."), "ko");
        assert_eq!(detect_qwen3_language("Привет мир, как дела?"), "ru");
        assert_eq!(detect_qwen3_language("Hello world from Plip."), "auto");
    }

    #[test]
    fn normalizes_currency_in_cjk_without_breaking_english() {
        assert_eq!(
            normalize_qwen3_text("售价 ¥1,299.50，折合 $180。"),
            "售价 1,299.50元，折合 180美元。"
        );
        assert_eq!(normalize_qwen3_text("Price is $19.99 today."), "Price is $19.99 today.");
    }

    #[test]
    fn splits_only_very_long_qwen3_text() {
        let short = "真正的阅读是一场跨越时间与空间的深度对话，窗外微风拂过，书页轻轻翻动。";
        assert_eq!(split_for_qwen3(short).len(), 1);
        let long = short.repeat(8);
        let chunks = split_for_qwen3(&long);
        assert!(chunks.len() >= 2);
    }
}
