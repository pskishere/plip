use super::*;
use crate::local_tts::audio::*;
use crate::local_tts::text::*;
use std::ffi::CString;
use std::io::Write;
use std::path::{Path, PathBuf};
#[cfg(target_os = "macos")]
use std::process::Command;
use tauri::AppHandle;

pub(super) const DEFAULT_PRESET_VOICE: &str = "news-female";
const PROMPT_MELLOW_MALE: &[u8] =
    include_bytes!("../../../resources/zipvoice_prompts/mellow-male.wav");
const PROMPT_BROADCAST_MALE: &[u8] =
    include_bytes!("../../../resources/zipvoice_prompts/broadcast-male.wav");
const PROMPT_TW_MALE: &[u8] =
    include_bytes!("../../../resources/zipvoice_prompts/tw-male.wav");
const PROMPT_CALM_FEMALE: &[u8] =
    include_bytes!("../../../resources/zipvoice_prompts/calm-female.wav");
const PROMPT_ANCHOR_FEMALE: &[u8] =
    include_bytes!("../../../resources/zipvoice_prompts/anchor-female.wav");
const PROMPT_TW_FEMALE: &[u8] =
    include_bytes!("../../../resources/zipvoice_prompts/tw-female.wav");
const PROMPT_DEEP_EN_MALE: &[u8] =
    include_bytes!("../../../resources/zipvoice_prompts/deep-en-male.wav");
const PROMPT_BRITISH_FEMALE: &[u8] =
    include_bytes!("../../../resources/zipvoice_prompts/british-female.wav");
const PROMPT_BRITISH_MALE: &[u8] =
    include_bytes!("../../../resources/zipvoice_prompts/british-male.wav");
const PROMPT_WARM_EN_MALE: &[u8] =
    include_bytes!("../../../resources/zipvoice_prompts/warm-en-male.wav");
const PROMPT_US_FEMALE: &[u8] =
    include_bytes!("../../../resources/zipvoice_prompts/us-female.wav");
const PROMPT_PODCAST_MALE: &[u8] =
    include_bytes!("../../../resources/zipvoice_prompts/podcast-male.wav");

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

pub(super) fn preset_prompt(
    base: &Path,
    model_root: &Path,
    voice: &str,
) -> Option<(PathBuf, &'static str)> {
    let wavs = model_root.join("test_wavs");
    match voice {
        DEFAULT_PRESET_VOICE | "gentle-female" => Some((
            wavs.join("news-female.wav"),
            "各位村民, 大家新年好! 近期, 湖北省武汉市等多个地区",
        )),
        "news-female-2" => Some((
            wavs.join("news-female-2.wav"),
            "本台消息, 中共中央国务院, 近日印发关于构建数据基础制度, 更好发挥数据要素作用的意见.",
        )),
        "mellow-male" | "calm-male" => Some((
            ensure_embedded_prompt(base, "mellow-male.wav", PROMPT_MELLOW_MALE)?,
            "并且整个车身和挡风玻璃采用了弧形设计",
        )),
        "broadcast-male" | "youth-male" => Some((
            ensure_embedded_prompt(base, "broadcast-male.wav", PROMPT_BROADCAST_MALE)?,
            "国家电网就利用分布式光伏发电投石问路",
        )),
        "tw-male" => Some((
            ensure_embedded_prompt(base, "tw-male.wav", PROMPT_TW_MALE)?,
            "达尔文的主张说明了物种的进化",
        )),
        "calm-female" => Some((
            ensure_embedded_prompt(base, "calm-female.wav", PROMPT_CALM_FEMALE)?,
            "但是美国自己就可以改变战争未来的走向",
        )),
        "anchor-female" => Some((
            ensure_embedded_prompt(base, "anchor-female.wav", PROMPT_ANCHOR_FEMALE)?,
            "但随着材料的进步这些都已经不成问题了",
        )),
        "tw-female" => Some((
            ensure_embedded_prompt(base, "tw-female.wav", PROMPT_TW_FEMALE)?,
            "夜晚靜下來以後，翻開幾頁喜歡的書，心情也會慢慢變得平靜。",
        )),
        "leijun" => Some((
            wavs.join("leijun-1.wav"),
            "那还是三十六年前, 一九八七年. 我呢考上了武汉大学的计算机系.",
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
                normalized: NormalizedPromptCache::default(),
            },
        );
    }

    let cached = engine
        .prompt_cache
        .get(wav_path)
        .ok_or_else(|| "参考音频缓存缺失".to_string())?;
    Ok((&cached.samples, cached.sample_rate))
}

pub(super) fn load_normalized_prompt_wave<'a>(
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
    let base_samples = &cached.samples;
    let samples = cached
        .normalized
        .get_or_insert_with(key, || wsola_time_stretch(base_samples, sr, factor));
    Ok((samples, sr))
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

pub(super) fn named_custom_prompt_path(base: &Path, voice_id: &str) -> Result<PathBuf, String> {
    let safe = sanitize_custom_voice_id(voice_id)?;
    Ok(base
        .join("prompts")
        .join("custom")
        .join(format!("{safe}.wav")))
}

#[cfg(any(target_os = "windows", target_os = "android"))]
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
        extern "C" {
            fn plip_ios_convert_audio_to_wav(
                src_ptr: *const u8,
                src_len: usize,
                dst_ptr: *const u8,
                dst_len: usize,
            ) -> i32;
        }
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

pub(super) fn resolve_preset_voice_for_text(voice_id: &str, text: &str) -> String {
    if voice_id == "custom" || voice_id.starts_with("custom_") {
        return voice_id.to_string();
    }
    let is_zh = has_cjk(text);
    let latin_count = text.chars().filter(|c| c.is_ascii_alphabetic()).count();
    if is_zh {
        match voice_id {
            "british-female" | "us-female" => "news-female".to_string(),
            "british-male" | "deep-en-male" | "warm-en-male" | "podcast-male" => {
                "mellow-male".to_string()
            }
            _ => voice_id.to_string(),
        }
    } else if latin_count >= 6 {
        match voice_id {
            "gentle-female" | "news-female" | "news-female-2" | "tw-female" | "calm-female"
            | "anchor-female" => "british-female".to_string(),
            "calm-male" | "youth-male" | "mellow-male" | "broadcast-male" | "tw-male"
            | "leijun" => "warm-en-male".to_string(),
            _ => voice_id.to_string(),
        }
    } else {
        voice_id.to_string()
    }
}

