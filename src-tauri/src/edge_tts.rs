use base64::Engine;
use edge_tts_rust::{EdgeTtsClient, SpeakOptions};
use serde::Serialize;
use std::collections::VecDeque;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;
use tauri::AppHandle;

const DEFAULT_VOICE: &str = "en-US-AvaMultilingualNeural";
const AUDIO_CACHE_MAX_ENTRIES: usize = 64;
const AUDIO_CACHE_MAX_BYTES: usize = 12 * 1024 * 1024;
const AUDIO_CACHE_MAX_ITEM_BYTES: usize = 2 * 1024 * 1024;

#[derive(Default)]
struct EdgeAudioCache {
    entries: VecDeque<(String, Vec<u8>)>,
    total_bytes: usize,
}

impl EdgeAudioCache {
    fn get(&mut self, key: &str) -> Option<Vec<u8>> {
        let pos = self.entries.iter().position(|(k, _)| k == key)?;
        let item = self.entries.remove(pos)?;
        let bytes = item.1.clone();
        self.entries.push_back(item);
        Some(bytes)
    }

    fn insert(&mut self, key: String, bytes: Vec<u8>) {
        if bytes.is_empty() || bytes.len() > AUDIO_CACHE_MAX_ITEM_BYTES {
            return;
        }
        if let Some(pos) = self.entries.iter().position(|(k, _)| k == &key) {
            if let Some((_, prev)) = self.entries.remove(pos) {
                self.total_bytes = self.total_bytes.saturating_sub(prev.len());
            }
        }
        self.total_bytes += bytes.len();
        self.entries.push_back((key, bytes));
        while self.entries.len() > AUDIO_CACHE_MAX_ENTRIES
            || self.total_bytes > AUDIO_CACHE_MAX_BYTES
        {
            let Some((_, evicted)) = self.entries.pop_front() else {
                break;
            };
            self.total_bytes = self.total_bytes.saturating_sub(evicted.len());
        }
    }

    fn clear(&mut self) {
        self.entries.clear();
        self.total_bytes = 0;
    }
}

fn audio_cache() -> &'static Mutex<EdgeAudioCache> {
    static CACHE: OnceLock<Mutex<EdgeAudioCache>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(EdgeAudioCache::default()))
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EdgeTtsStatus {
    pub ready: bool,
    pub message: String,
}

#[derive(Default)]
pub struct EdgeTtsState;

impl EdgeTtsState {
    pub fn shutdown(&self) {
        if let Ok(mut cache) = audio_cache().lock() {
            cache.clear();
        }
    }
}

/// Drop cached Edge TTS clips under memory pressure without blocking.
pub fn clear_cache() {
    if let Ok(mut cache) = audio_cache().try_lock() {
        cache.clear();
    }
}

fn format_rate_percent(rate: f32) -> String {
    let clamped = rate.clamp(0.5, 2.5);
    let pct = ((clamped - 1.0) * 100.0).round() as i32;
    if pct >= 0 {
        format!("+{pct}%")
    } else {
        format!("{pct}%")
    }
}

fn is_kana(c: char) -> bool {
    matches!(c as u32, 0x3040..=0x309F | 0x30A0..=0x30FF | 0x31F0..=0x31FF)
}

fn is_hangul(c: char) -> bool {
    matches!(c as u32, 0xAC00..=0xD7AF | 0x1100..=0x11FF | 0x3130..=0x318F)
}

fn is_han(c: char) -> bool {
    matches!(c as u32, 0x4E00..=0x9FFF | 0x3400..=0x4DBF | 0xF900..=0xFAFF)
}

fn is_cyrillic(c: char) -> bool {
    matches!(c as u32, 0x0400..=0x052F)
}

fn is_arabic(c: char) -> bool {
    matches!(c as u32, 0x0600..=0x06FF | 0x0750..=0x077F | 0x08A0..=0x08FF)
}

fn is_thai(c: char) -> bool {
    matches!(c as u32, 0x0E00..=0x0E7F)
}

fn is_hebrew(c: char) -> bool {
    matches!(c as u32, 0x0590..=0x05FF)
}

fn is_greek(c: char) -> bool {
    matches!(c as u32, 0x0370..=0x03FF)
}

fn is_devanagari(c: char) -> bool {
    matches!(c as u32, 0x0900..=0x097F)
}

#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
pub fn is_non_zh_en_script(text: &str) -> bool {
    let (mut kana, mut hangul, mut cyrillic, mut arabic, mut thai, mut hebrew, mut greek, mut devanagari) =
        (0usize, 0, 0, 0, 0, 0, 0, 0);
    for c in text.chars() {
        if is_kana(c) {
            kana += 1;
        } else if is_hangul(c) {
            hangul += 1;
        } else if is_cyrillic(c) {
            cyrillic += 1;
        } else if is_arabic(c) {
            arabic += 1;
        } else if is_thai(c) {
            thai += 1;
        } else if is_hebrew(c) {
            hebrew += 1;
        } else if is_greek(c) {
            greek += 1;
        } else if is_devanagari(c) {
            devanagari += 1;
        }
    }
    kana >= 2
        || hangul >= 2
        || thai >= 3
        || cyrillic >= 4
        || arabic >= 4
        || hebrew >= 4
        || greek >= 4
        || devanagari >= 4
}

fn resolve_voice_for_text<'a>(voice: &'a str, text: &str) -> &'a str {
    let selected = if voice.is_empty() { DEFAULT_VOICE } else { voice };
    if selected.contains("Multilingual") {
        return selected;
    }
    let (mut kana, mut hangul, mut han, mut cyrillic, mut arabic, mut thai, mut hebrew, mut greek, mut devanagari, mut latin) =
        (0usize, 0, 0, 0, 0, 0, 0, 0, 0, 0);
    for c in text.chars() {
        if is_kana(c) {
            kana += 1;
        } else if is_hangul(c) {
            hangul += 1;
        } else if is_han(c) {
            han += 1;
        } else if is_cyrillic(c) {
            cyrillic += 1;
        } else if is_arabic(c) {
            arabic += 1;
        } else if is_thai(c) {
            thai += 1;
        } else if is_hebrew(c) {
            hebrew += 1;
        } else if is_greek(c) {
            greek += 1;
        } else if is_devanagari(c) {
            devanagari += 1;
        } else if c.is_ascii_alphabetic() || matches!(c as u32, 0x00C0..=0x024F) {
            latin += 1;
        }
    }
    if kana >= 2 {
        return if selected.starts_with("ja-") { selected } else { "ja-JP-NanamiNeural" };
    }
    if hangul >= 2 {
        return if selected.starts_with("ko-") { selected } else { "ko-KR-SunHiNeural" };
    }
    if thai >= 3 {
        return if selected.starts_with("th-") { selected } else { "th-TH-PremwadeeNeural" };
    }
    if cyrillic >= 4 {
        return if selected.starts_with("ru-") || selected.starts_with("uk-") || selected.starts_with("bg-") {
            selected
        } else {
            "ru-RU-SvetlanaNeural"
        };
    }
    if arabic >= 4 {
        return if selected.starts_with("ar-") || selected.starts_with("fa-") || selected.starts_with("ur-") {
            selected
        } else {
            "ar-SA-ZariyahNeural"
        };
    }
    if hebrew >= 4 {
        return if selected.starts_with("he-") { selected } else { "he-IL-HilaNeural" };
    }
    if greek >= 4 {
        return if selected.starts_with("el-") { selected } else { "el-GR-AthinaNeural" };
    }
    if devanagari >= 4 {
        return if selected.starts_with("hi-") || selected.starts_with("mr-") {
            selected
        } else {
            "hi-IN-SwaraNeural"
        };
    }
    if han >= 2 && han * 3 >= latin {
        return if selected.starts_with("zh-") { selected } else { "zh-CN-XiaoxiaoNeural" };
    }
    if han == 0 && latin >= 12 && selected.starts_with("zh-") {
        return DEFAULT_VOICE;
    }
    selected
}

pub async fn synthesize_native(text: &str, voice: &str, rate: f32) -> Result<Vec<u8>, String> {
    const FAILED: &str = "微软在线语音播放失败，已暂停";
    static CLIENT: OnceLock<Result<EdgeTtsClient, edge_tts_rust::Error>> = OnceLock::new();
    let client = CLIENT
        .get_or_init(|| {
            EdgeTtsClient::builder()
                .connect_timeout(Duration::from_secs(8))
                .receive_timeout(Duration::from_secs(12))
                .ws_warmup(false)
                .build()
        })
        .as_ref()
        .map_err(|_| FAILED.to_owned())?;
    if !text.chars().any(char::is_alphanumeric) {
        return Err("空文本无法合成".to_owned());
    }
    let voice = resolve_voice_for_text(voice.trim(), text);
    let rate_str = format_rate_percent(rate);
    let cache_key = format!("{voice}|{rate_str}|{text}");
    if let Ok(mut cache) = audio_cache().lock() {
        if let Some(hit) = cache.get(&cache_key) {
            return Ok(hit);
        }
    }
    // Retry once with a short backoff so transient Edge TTS WebSocket/network
    // drops (especially on mobile networks or wake-from-sleep) don't pause playback.
    let timeouts = [Duration::from_secs(12), Duration::from_secs(16)];
    let mut audio: Option<Vec<u8>> = None;
    for (attempt, timeout) in timeouts.into_iter().enumerate() {
        let options = SpeakOptions {
            voice: voice.to_owned(),
            rate: rate_str.clone(),
            output_format: "audio-24khz-48kbitrate-mono-mp3".to_owned(),
            ..SpeakOptions::default()
        };
        if let Ok(Ok(result)) = tokio::time::timeout(timeout, client.synthesize(text, options)).await
        {
            if !result.audio.is_empty() && result.audio.len() <= 32 * 1024 * 1024 {
                audio = Some(result.audio);
                break;
            }
        }
        if attempt + 1 < timeouts.len() {
            tokio::time::sleep(Duration::from_millis(350)).await;
        }
    }
    let audio = audio.ok_or_else(|| FAILED.to_owned())?;
    if let Ok(mut cache) = audio_cache().lock() {
        cache.insert(cache_key, audio.clone());
    }
    Ok(audio)
}

#[tauri::command]
pub fn edge_tts_status(_app: AppHandle) -> EdgeTtsStatus {
    EdgeTtsStatus {
        ready: true,
        message: "微软在线语音".to_string(),
    }
}

#[tauri::command]
pub async fn edge_tts_synthesize(
    _app: AppHandle,
    _state: tauri::State<'_, EdgeTtsState>,
    text: String,
    voice: String,
    rate: f32,
) -> Result<String, String> {
    let clean = text.trim().to_string();
    if clean.is_empty() {
        return Err("空文本无法合成".to_string());
    }
    let audio = synthesize_native(&clean, &voice, rate).await?;
    let data = base64::engine::general_purpose::STANDARD.encode(audio);
    Ok(format!("data:audio/mpeg;base64,{data}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_voice_per_sentence_script() {
        assert_eq!(
            resolve_voice_for_text("en-US-AvaMultilingualNeural", "吾輩は猫である。"),
            "en-US-AvaMultilingualNeural"
        );
        assert_eq!(
            resolve_voice_for_text("zh-CN-YunjianNeural", "这本书介绍了 React 和 API。"),
            "zh-CN-YunjianNeural"
        );
        assert_eq!(
            resolve_voice_for_text("zh-CN-XiaoxiaoNeural", "Reading deeply opens a quiet door."),
            "en-US-AvaMultilingualNeural"
        );
        assert_eq!(
            resolve_voice_for_text("zh-CN-XiaoxiaoNeural", "吾輩は猫である。"),
            "ja-JP-NanamiNeural"
        );
        assert_eq!(
            resolve_voice_for_text("fr-FR-DeniseNeural", "这是一段中文译文。"),
            "zh-CN-XiaoxiaoNeural"
        );
    }

    #[test]
    fn edge_audio_cache_evicts_least_recently_used_and_bounds_bytes() {
        let mut cache = EdgeAudioCache::default();
        for i in 0..AUDIO_CACHE_MAX_ENTRIES {
            cache.insert(format!("k{i}"), vec![i as u8; 16]);
        }
        // Refresh k0 so k1 becomes the oldest entry.
        assert_eq!(cache.get("k0"), Some(vec![0u8; 16]));
        cache.insert("k_new".to_owned(), vec![99u8; 16]);
        assert_eq!(cache.entries.len(), AUDIO_CACHE_MAX_ENTRIES);
        assert!(cache.get("k0").is_some());
        assert!(cache.get("k1").is_none());
        cache.clear();
        assert_eq!(cache.total_bytes, 0);
    }
}
