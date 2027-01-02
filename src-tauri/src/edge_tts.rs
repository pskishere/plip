use base64::Engine;
use edge_tts_rust::{EdgeTtsClient, SpeakOptions};
use serde::Serialize;
use std::collections::VecDeque;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;
use tauri::AppHandle;

const DEFAULT_VOICE: &str = "en-US-AvaMultilingualNeural";
const EDGE_OUTPUT_FORMAT: &str = "audio-24khz-48kbitrate-mono-mp3";
const EDGE_CONNECT_TIMEOUT: Duration = Duration::from_secs(8);
const EDGE_RECEIVE_TIMEOUT: Duration = Duration::from_secs(12);
const EDGE_WS_POOL_SIZE: usize = 6;
/// Microsoft's Edge TTS gateway drops idle WebSockets around ~30s; keep pooled
/// sockets well under that threshold to avoid burning attempt #1 on dead peers.
const EDGE_WS_IDLE_TTL: Duration = Duration::from_secs(12);
const MAX_AUDIO_BYTES: usize = 32 * 1024 * 1024;
const PACK_MAX_ATTEMPTS: usize = 5;
const PACK_BACKOFF_BASE_MS: [u64; PACK_MAX_ATTEMPTS - 1] = [500, 1_500, 3_500, 7_000];
const PACK_ATTEMPT_TIMEOUTS_SECS: [u64; PACK_MAX_ATTEMPTS] = [12, 14, 16, 18, 20];
const CANCEL_POLL_INTERVAL: Duration = Duration::from_millis(50);
const PACK_CANCELLED_ERROR: &str = "离线语音生成已取消";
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

pub(crate) fn is_multilingual_voice(voice: &str) -> bool {
    voice
        .trim()
        .as_bytes()
        .windows(b"multilingual".len())
        .any(|window| window.eq_ignore_ascii_case(b"multilingual"))
}

fn should_use_fresh_connection(voice: &str, attempt: usize) -> bool {
    attempt > 0 || is_multilingual_voice(voice)
}

fn pack_backoff_base_ms(retry_index: usize) -> u64 {
    PACK_BACKOFF_BASE_MS
        .get(retry_index)
        .copied()
        .unwrap_or(*PACK_BACKOFF_BASE_MS.last().unwrap_or(&7_000))
}

/// Exponential backoff (`0.5s -> 1.5s -> 3.5s -> 7s`) with bounded +0%..+25%
/// jitter derived from `jitter_byte`.
fn pack_backoff_duration_with_jitter_byte(retry_index: usize, jitter_byte: u8) -> Duration {
    let base_ms = pack_backoff_base_ms(retry_index);
    let max_jitter_ms = base_ms / 4;
    let jitter_ms = (max_jitter_ms * u64::from(jitter_byte)) / 255;
    Duration::from_millis(base_ms + jitter_ms)
}

fn next_jitter_byte() -> u8 {
    let mut byte = [0u8; 1];
    if getrandom::fill(&mut byte).is_ok() {
        byte[0]
    } else {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| (d.subsec_nanos() & 0xff) as u8)
            .unwrap_or(128)
    }
}

fn pack_backoff_duration(retry_index: usize) -> Duration {
    pack_backoff_duration_with_jitter_byte(retry_index, next_jitter_byte())
}

fn is_retryable_edge_error(err: &edge_tts_rust::Error) -> bool {
    !matches!(
        err,
        edge_tts_rust::Error::InvalidRate(_)
            | edge_tts_rust::Error::InvalidVolume(_)
            | edge_tts_rust::Error::InvalidPitch(_)
            | edge_tts_rust::Error::InvalidVoice(_)
            | edge_tts_rust::Error::InvalidOutputFormat(_)
            | edge_tts_rust::Error::InvalidChunkSize
    )
}

fn pooled_client() -> Result<&'static EdgeTtsClient, String> {
    static CLIENT: OnceLock<Result<EdgeTtsClient, edge_tts_rust::Error>> = OnceLock::new();
    CLIENT
        .get_or_init(|| {
            EdgeTtsClient::builder()
                .connect_timeout(EDGE_CONNECT_TIMEOUT)
                .receive_timeout(EDGE_RECEIVE_TIMEOUT)
                .ws_pool_size(EDGE_WS_POOL_SIZE)
                .ws_idle_ttl(EDGE_WS_IDLE_TTL)
                .ws_warmup(false)
                .build()
        })
        .as_ref()
        .map_err(|err| format!("Edge TTS 客户端初始化失败: {err}"))
}

fn fresh_client() -> Result<&'static EdgeTtsClient, String> {
    static CLIENT: OnceLock<Result<EdgeTtsClient, edge_tts_rust::Error>> = OnceLock::new();
    CLIENT
        .get_or_init(|| {
            EdgeTtsClient::builder()
                .connect_timeout(EDGE_CONNECT_TIMEOUT)
                .receive_timeout(EDGE_RECEIVE_TIMEOUT)
                .ws_pool_size(0)
                .ws_idle_ttl(EDGE_WS_IDLE_TTL)
                .ws_warmup(false)
                .build()
        })
        .as_ref()
        .map_err(|err| format!("Edge TTS 客户端初始化失败: {err}"))
}

fn select_client(voice: &str, attempt: usize) -> Result<&'static EdgeTtsClient, String> {
    if should_use_fresh_connection(voice, attempt) {
        fresh_client()
    } else {
        pooled_client()
    }
}

async fn sleep_cancellable<F>(duration: Duration, is_current: &F) -> bool
where
    F: Fn() -> bool,
{
    let deadline = tokio::time::Instant::now() + duration;
    loop {
        if !is_current() {
            return false;
        }
        let now = tokio::time::Instant::now();
        if now >= deadline {
            return true;
        }
        let step = (deadline - now).min(CANCEL_POLL_INTERVAL);
        tokio::time::sleep(step).await;
    }
}

fn resolve_voice_for_text<'a>(voice: &'a str, text: &str) -> &'a str {
    let selected = if voice.is_empty() { DEFAULT_VOICE } else { voice };
    if is_multilingual_voice(selected) {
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
    // Keep interactive live playback snappy: 2 low-latency attempts, using a
    // fresh WebSocket for *MultilingualNeural voices (7x lower latency than
    // pooled sockets) and on retry (so stale pooled sockets never fail twice).
    let timeouts = [Duration::from_secs(12), Duration::from_secs(16)];
    let mut audio: Option<Vec<u8>> = None;
    let mut last_error: Option<String> = None;
    for (attempt, timeout) in timeouts.into_iter().enumerate() {
        let client = select_client(voice, attempt).map_err(|err| {
            eprintln!("[edge-tts] live client init failed: {err}");
            FAILED.to_owned()
        })?;
        let options = SpeakOptions {
            voice: voice.to_owned(),
            rate: rate_str.clone(),
            output_format: EDGE_OUTPUT_FORMAT.to_owned(),
            ..SpeakOptions::default()
        };
        match tokio::time::timeout(timeout, client.synthesize(text, options)).await {
            Ok(Ok(result)) => {
                if !result.audio.is_empty() && result.audio.len() <= MAX_AUDIO_BYTES {
                    audio = Some(result.audio);
                    break;
                }
                last_error = Some(if result.audio.is_empty() {
                    "empty audio response".to_owned()
                } else {
                    format!("audio payload too large ({} bytes)", result.audio.len())
                });
            }
            Ok(Err(err)) => {
                let retryable = is_retryable_edge_error(&err);
                last_error = Some(err.to_string());
                if !retryable {
                    break;
                }
            }
            Err(_) => {
                last_error = Some(format!("request timed out after {}s", timeout.as_secs()));
            }
        }
        if attempt + 1 < timeouts.len() {
            tokio::time::sleep(Duration::from_millis(350)).await;
        }
    }
    let audio = audio.ok_or_else(|| {
        if let Some(err) = last_error {
            eprintln!("[edge-tts] live synthesis failed (voice={voice}): {err}");
        }
        FAILED.to_owned()
    })?;
    if let Ok(mut cache) = audio_cache().lock() {
        cache.insert(cache_key, audio.clone());
    }
    Ok(audio)
}

/// Batch synthesis helper for offline audiobook pack builds:
/// - Up to 5 attempts with exponential backoff + jitter (`0.5s -> 1.5s -> 3.5s -> 7s`)
/// - Fresh WebSocket connection (`ws_pool_size(0)`) for `*MultilingualNeural` voices
///   and for every retry attempt
/// - Checks `is_current()` before each attempt and throughout backoff sleeps so
///   cancellation aborts promptly
/// - Preserves and logs the real underlying error instead of swallowing it into a
///   live-playback pause message.
pub async fn synthesize_edge_tts_mp3_for_pack<FCancel, FRetry>(
    text: &str,
    voice: &str,
    rate: f32,
    is_current: FCancel,
    mut on_transient_error: FRetry,
) -> Result<Vec<u8>, String>
where
    FCancel: Fn() -> bool,
    FRetry: FnMut(usize, &str),
{
    if !is_current() {
        return Err(PACK_CANCELLED_ERROR.to_owned());
    }
    if !text.chars().any(char::is_alphanumeric) {
        return Err("空文本无法合成".to_owned());
    }
    let voice = resolve_voice_for_text(voice.trim(), text);
    let rate_str = format_rate_percent(rate);

    let mut last_error = String::new();
    for (attempt, timeout_secs) in PACK_ATTEMPT_TIMEOUTS_SECS.into_iter().enumerate() {
        if !is_current() {
            return Err(PACK_CANCELLED_ERROR.to_owned());
        }
        let use_fresh = should_use_fresh_connection(voice, attempt);
        let client = select_client(voice, attempt)?;
        let timeout = Duration::from_secs(timeout_secs);
        let options = SpeakOptions {
            voice: voice.to_owned(),
            rate: rate_str.clone(),
            output_format: EDGE_OUTPUT_FORMAT.to_owned(),
            ..SpeakOptions::default()
        };

        let attempt_err: String;
        let retryable: bool;
        match tokio::time::timeout(timeout, client.synthesize(text, options)).await {
            Ok(Ok(result)) => {
                if !result.audio.is_empty() && result.audio.len() <= MAX_AUDIO_BYTES {
                    return Ok(result.audio);
                }
                attempt_err = if result.audio.is_empty() {
                    "service returned empty audio".to_owned()
                } else {
                    format!("audio payload too large ({} bytes)", result.audio.len())
                };
                retryable = true;
            }
            Ok(Err(err)) => {
                retryable = is_retryable_edge_error(&err);
                attempt_err = err.to_string();
            }
            Err(_) => {
                retryable = true;
                attempt_err = format!("request timed out after {timeout_secs}s");
            }
        }

        if !is_current() {
            return Err(PACK_CANCELLED_ERROR.to_owned());
        }
        eprintln!(
            "[edge-tts] pack synthesis attempt {}/{PACK_MAX_ATTEMPTS} failed (voice={voice}, fresh={use_fresh}): {attempt_err}",
            attempt + 1
        );
        if !retryable {
            return Err(format!("微软在线语音合成失败: {voice}: {attempt_err}"));
        }
        on_transient_error(attempt + 1, &attempt_err);
        last_error = attempt_err;

        if attempt + 1 < PACK_MAX_ATTEMPTS {
            let backoff = pack_backoff_duration(attempt);
            if !sleep_cancellable(backoff, &is_current).await {
                return Err(PACK_CANCELLED_ERROR.to_owned());
            }
        }
    }

    eprintln!(
        "[edge-tts] pack synthesis exhausted {PACK_MAX_ATTEMPTS} attempts (voice={voice}): {last_error}"
    );
    Err(format!(
        "微软在线语音合成失败: {voice} ({PACK_MAX_ATTEMPTS} attempts): {last_error}"
    ))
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
    use std::sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    };

    #[test]
    fn multilingual_voice_detection_and_fresh_connection_policy() {
        assert!(is_multilingual_voice("en-US-AvaMultilingualNeural"));
        assert!(is_multilingual_voice("en-US-AndrewMultilingualNeural"));
        assert!(is_multilingual_voice("zh-CN-XiaoxiaoMultilingualNeural"));
        assert!(is_multilingual_voice("  fr-FR-VivienneMultilingualNeural  "));
        assert!(is_multilingual_voice("en-US-avamultilingualneural"));

        assert!(!is_multilingual_voice("zh-CN-XiaoxiaoNeural"));
        assert!(!is_multilingual_voice("en-US-JennyNeural"));
        assert!(!is_multilingual_voice("ja-JP-NanamiNeural"));
        assert!(!is_multilingual_voice(""));

        // Multilingual voices always use a fresh socket even on attempt 0.
        assert!(should_use_fresh_connection("en-US-AvaMultilingualNeural", 0));
        assert!(should_use_fresh_connection("en-US-AvaMultilingualNeural", 1));

        // Standard voices use the pooled client on attempt 0, and a fresh socket on retries.
        assert!(!should_use_fresh_connection("zh-CN-XiaoxiaoNeural", 0));
        assert!(should_use_fresh_connection("zh-CN-XiaoxiaoNeural", 1));
        assert!(should_use_fresh_connection("zh-CN-XiaoxiaoNeural", 4));
    }

    #[test]
    fn pack_backoff_schedule_matches_expected_base_and_bounded_jitter() {
        assert_eq!(PACK_MAX_ATTEMPTS, 5);
        assert_eq!(EDGE_WS_IDLE_TTL, Duration::from_secs(12));

        let expected_bases = [500u64, 1_500, 3_500, 7_000];
        for (idx, expected_base) in expected_bases.into_iter().enumerate() {
            assert_eq!(pack_backoff_base_ms(idx), expected_base);

            let min_dur = pack_backoff_duration_with_jitter_byte(idx, 0);
            let mid_dur = pack_backoff_duration_with_jitter_byte(idx, 128);
            let max_dur = pack_backoff_duration_with_jitter_byte(idx, 255);

            assert_eq!(min_dur, Duration::from_millis(expected_base));
            assert_eq!(
                max_dur,
                Duration::from_millis(expected_base + expected_base / 4)
            );
            assert!(mid_dur >= min_dur && mid_dur <= max_dur);
        }

        // Strict monotonic progression even across worst-case jitter bounds.
        for idx in 0..(expected_bases.len() - 1) {
            let prev_max = pack_backoff_duration_with_jitter_byte(idx, 255);
            let next_min = pack_backoff_duration_with_jitter_byte(idx + 1, 0);
            assert!(prev_max < next_min);
        }

        // Out-of-range retry index clamps to the final base backoff.
        assert_eq!(pack_backoff_base_ms(99), 7_000);
    }

    #[test]
    fn retryable_error_classification() {
        assert!(!is_retryable_edge_error(&edge_tts_rust::Error::InvalidVoice(
            "bad".to_owned()
        )));
        assert!(!is_retryable_edge_error(&edge_tts_rust::Error::InvalidRate(
            "bad".to_owned()
        )));
        assert!(!is_retryable_edge_error(
            &edge_tts_rust::Error::InvalidOutputFormat("bad".to_owned())
        ));
        assert!(is_retryable_edge_error(
            &edge_tts_rust::Error::NoAudioReceived
        ));
        assert!(is_retryable_edge_error(
            &edge_tts_rust::Error::MissingHeaders
        ));
        assert!(is_retryable_edge_error(
            &edge_tts_rust::Error::UnexpectedResponse("closed")
        ));
    }

    #[tokio::test]
    async fn sleep_cancellable_aborts_promptly_when_cancelled() {
        let active = Arc::new(AtomicBool::new(true));
        let active_clone = Arc::clone(&active);
        let cancel_task = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(30)).await;
            active_clone.store(false, Ordering::SeqCst);
        });

        let started = tokio::time::Instant::now();
        let completed = sleep_cancellable(Duration::from_secs(5), &|| {
            active.load(Ordering::SeqCst)
        })
        .await;
        let elapsed = started.elapsed();
        cancel_task.await.unwrap();

        assert!(!completed);
        assert!(
            elapsed < Duration::from_secs(1),
            "expected prompt cancellation, took {elapsed:?}"
        );

        assert!(sleep_cancellable(Duration::from_millis(10), &|| true).await);
    }
}
