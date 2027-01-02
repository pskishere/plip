use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime};

pub(super) fn encode_wav_16bit_mono(samples: &[f32], sample_rate: u32) -> Vec<u8> {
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

/// Trim excess leading and trailing silence from a PCM clip while keeping natural
/// breath margins (`keep_lead_ms` / `keep_trail_ms`). Returns the original slice
/// unchanged if the entire clip is below threshold.
pub(super) fn trim_silence_margins(
    samples: &[f32],
    sample_rate: u32,
    keep_lead_ms: usize,
    keep_trail_ms: usize,
) -> &[f32] {
    let sr = sample_rate.max(8_000) as usize;
    let win = (sr / 100).max(16); // 10ms RMS window
    if samples.len() <= win * 2 {
        return samples;
    }
    const RMS_THRESHOLD: f64 = 0.012;
    let window_rms = |start: usize, end: usize| -> f64 {
        let slice = &samples[start..end];
        let energy: f64 = slice
            .iter()
            .map(|&s| {
                let v = if s.is_finite() { f64::from(s) } else { 0.0 };
                v * v
            })
            .sum();
        (energy / slice.len().max(1) as f64).sqrt()
    };

    let mut first_active: Option<usize> = None;
    let mut pos = 0;
    while pos + win <= samples.len() {
        if window_rms(pos, pos + win) >= RMS_THRESHOLD {
            first_active = Some(pos);
            break;
        }
        pos += win;
    }
    let Some(first) = first_active else {
        return samples;
    };

    let mut last_active = samples.len();
    let mut end = samples.len();
    while end >= first + win {
        let start = end - win;
        if window_rms(start, end) >= RMS_THRESHOLD {
            last_active = end;
            break;
        }
        end = start;
    }

    let lead_pad = sr * keep_lead_ms / 1000;
    let trail_pad = sr * keep_trail_ms / 1000;
    let slice_start = first.saturating_sub(lead_pad);
    let slice_end = last_active.saturating_add(trail_pad).min(samples.len());
    if slice_end <= slice_start {
        samples
    } else {
        &samples[slice_start..slice_end]
    }
}

pub(super) fn clean_chunk_samples_with_profile(
    samples: &[f32],
    sample_rate: u32,
    is_compact: bool,
) -> Vec<f32> {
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

    // 2. Apply a 35 Hz DC-blocking high-pass and a cascaded 4th-order Butterworth low-pass
    //    (7.6 kHz for int8 compact to suppress quantization hiss; 9.4 kHz for fp32 HD).
    let sr = f64::from(sample_rate.max(8_000));
    let hp_decay = (-2.0 * std::f64::consts::PI * 35.0 / sr).exp();
    let cutoff_hz: f64 = if is_compact { 7_600.0 } else { 9_400.0 };
    let fc = cutoff_hz.min(sr * 0.44);
    let w0 = 2.0 * std::f64::consts::PI * fc / sr;
    let cos_w0 = w0.cos();
    let sin_w0 = w0.sin();

    // Two cascaded 2nd-order sections for a maximally flat 4th-order Butterworth response.
    let biquad = |q: f64| {
        let alpha = sin_w0 / (2.0 * q);
        let a0 = 1.0 + alpha;
        let b0 = ((1.0 - cos_w0) * 0.5) / a0;
        let b1 = (1.0 - cos_w0) / a0;
        let b2 = b0;
        let a1 = (-2.0 * cos_w0) / a0;
        let a2 = (1.0 - alpha) / a0;
        (b0, b1, b2, a1, a2)
    };
    let (s1_b0, s1_b1, s1_b2, s1_a1, s1_a2) = biquad(0.5411961);
    let (s2_b0, s2_b1, s2_b2, s2_a1, s2_a2) = biquad(1.3065630);

    let mut hp_prev_x = 0.0_f64;
    let mut hp_prev_y = 0.0_f64;
    let (mut s1_x1, mut s1_x2, mut s1_y1, mut s1_y2) = (0.0_f64, 0.0, 0.0, 0.0);
    let (mut s2_x1, mut s2_x2, mut s2_y1, mut s2_y2) = (0.0_f64, 0.0, 0.0, 0.0);

    // 3. Smooth downward expander (soft noise gate) to suppress int8 quantization hiss
    //    during pauses and sentence tails without clipping consonant onsets.
    let env_attack = (-1.0 / (0.010 * sr)).exp();
    let env_release = (-1.0 / (0.065 * sr)).exp();
    let gain_smooth = (-1.0 / (0.012 * sr)).exp();
    let threshold = if is_compact { 0.016_f64 } else { 0.008_f64 };
    let floor_gain = if is_compact { 0.16_f64 } else { 0.25_f64 };
    let mut env = 0.0_f64;
    let mut gate_gain = 1.0_f64;

    let mut out = Vec::with_capacity(samples.len());
    for &raw in samples {
        let x = if raw.is_finite() { (raw - mean) as f64 } else { 0.0 };
        let hp = x - hp_prev_x + hp_decay * hp_prev_y;
        hp_prev_x = x;
        hp_prev_y = hp;

        let y1 = s1_b0 * hp + s1_b1 * s1_x1 + s1_b2 * s1_x2 - s1_a1 * s1_y1 - s1_a2 * s1_y2;
        s1_x2 = s1_x1;
        s1_x1 = hp;
        s1_y2 = s1_y1;
        s1_y1 = y1;

        let lp = s2_b0 * y1 + s2_b1 * s2_x1 + s2_b2 * s2_x2 - s2_a1 * s2_y1 - s2_a2 * s2_y2;
        s2_x2 = s2_x1;
        s2_x1 = y1;
        s2_y2 = s2_y1;
        s2_y1 = lp;

        let abs_lp = lp.abs();
        let coeff = if abs_lp > env { env_attack } else { env_release };
        env = coeff * env + (1.0 - coeff) * abs_lp;
        let target_gain = if env >= threshold {
            1.0
        } else {
            let ratio = (env / threshold).clamp(0.0, 1.0);
            floor_gain + (1.0 - floor_gain) * ratio * ratio
        };
        gate_gain = gain_smooth * gate_gain + (1.0 - gain_smooth) * target_gain;

        out.push((lp * gate_gain) as f32);
    }
    // 4. Trim excess leading/trailing silence generated by ZipVoice (often 300-420ms)
    //    so multi-clause joins and sentence transitions don't stutter.
    let trimmed = trim_silence_margins(&out, sample_rate, 25, 55);
    let mut out = if trimmed.len() < out.len() {
        trimmed.to_vec()
    } else {
        out
    };
    // 5. 5ms cosine fade-in and fade-out to prevent inter-chunk clicks.
    let fade = ((sample_rate as usize) / 200).min(out.len() / 2);
    for i in 0..fade {
        let gain = 0.5 * (1.0 - (std::f32::consts::PI * i as f32 / fade as f32).cos());
        out[i] *= gain;
        let tail = out.len() - 1 - i;
        out[tail] *= gain;
    }
    out
}

pub(super) fn reserve_playback_headroom(samples: &mut [f32]) {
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


pub(super) fn zipvoice_token_breakdown(text: &str) -> (f32, f32, f32) {
    let mut cjk = 0.0_f32;
    let mut latin = 0.0_f32;
    let mut punct = 0.0_f32;
    let mut in_space = false;
    for ch in text.chars() {
        if ('\u{4E00}'..='\u{9FFF}').contains(&ch) || ('\u{3400}'..='\u{4DBF}').contains(&ch) {
            cjk += 2.0;
            in_space = false;
        } else if ch.is_ascii_alphabetic() {
            latin += 1.15;
            in_space = false;
        } else if ch.is_whitespace() {
            if !in_space {
                latin += 1.0;
                in_space = true;
            }
        } else if matches!(
            ch,
            ',' | '.' | '?' | '!' | '，' | '。' | '！' | '？' | '；' | ';' | '：' | ':'
        ) {
            punct += 1.0;
            in_space = false;
        }
    }
    (cjk, latin, punct)
}

/// ZipVoice's exported encoder predicts target duration linearly from
/// `prompt_duration / prompt_tokens` (and misaligns `prompt_tokens` vs `prompt_features`
/// whenever `speed != 1.0`). Normalizing the prompt audio's speaking pace with pitch-preserving
/// WSOLA keeps `speed = 1.0` aligned while giving every voice a consistent natural 1.0x pace
/// across both Chinese and English text.
pub(super) fn zipvoice_prompt_stretch_factor(
    prompt_dur_sec: f32,
    prompt_text: &str,
    target_text: &str,
) -> f32 {
    if !prompt_dur_sec.is_finite() || prompt_dur_sec <= 0.1 {
        return 1.0;
    }
    let (pc, pl, pp) = zipvoice_token_breakdown(prompt_text);
    let prompt_tokens = (pc + pl + pp).max(1.0);
    let prompt_spt = prompt_dur_sec / prompt_tokens;

    let (tc, tl, tp) = zipvoice_token_breakdown(target_text);
    let target_tokens = (tc + tl + tp).max(1.0);
    let desired_spt = (tc * 0.110 + tl * 0.055 + tp * 0.085) / target_tokens;

    let mut factor = (desired_spt / prompt_spt.max(0.01)).clamp(0.45, 2.35);
    const MAX_NORMALIZED_PROMPT_SEC: f32 = 15.0;
    if prompt_dur_sec * factor > MAX_NORMALIZED_PROMPT_SEC {
        factor = (MAX_NORMALIZED_PROMPT_SEC / prompt_dur_sec)
            .max(1.0)
            .min(factor);
    }
    let quantized = (factor * 20.0).round() / 20.0;
    if (quantized - 1.0).abs() < 0.06 {
        1.0
    } else {
        quantized
    }
}

pub(super) fn wsola_time_stretch(samples: &[f32], sample_rate: i32, factor: f32) -> Vec<f32> {
    if !factor.is_finite() || (factor - 1.0).abs() < 0.02 || sample_rate <= 0 {
        return samples.to_vec();
    }
    let n = samples.len();
    let mut win_len = ((sample_rate as f32) * 0.036).round() as usize;
    if win_len % 2 == 1 {
        win_len += 1;
    }
    if win_len < 64 || n < win_len * 2 {
        return samples.to_vec();
    }
    let syn_hop = win_len / 2;
    let ana_hop = (syn_hop as f64) / f64::from(factor);
    let search = (((sample_rate as f32) * 0.010).round() as usize).max(1);

    let hann: Vec<f32> = (0..win_len)
        .map(|i| {
            0.5 * (1.0 - (2.0 * std::f32::consts::PI * i as f32 / (win_len - 1) as f32).cos())
        })
        .collect();

    let out_cap = ((n as f64 * f64::from(factor)).round() as usize).saturating_add(win_len + syn_hop);
    let mut out = vec![0.0_f32; out_cap];
    let mut norm = vec![0.0_f32; out_cap];

    for i in 0..win_len {
        out[i] += samples[i] * hann[i];
        norm[i] += hann[i];
    }
    let mut prev_ana_end = win_len;
    let mut out_pos = syn_hop;
    let mut frame_idx: usize = 1;

    while out_pos + win_len <= out_cap {
        let target_ana = (frame_idx as f64 * ana_hop).round() as usize;
        if target_ana + win_len >= n {
            break;
        }
        let ref_start = prev_ana_end.saturating_sub(syn_hop).min(n - win_len);
        let ref_ov = &samples[ref_start..ref_start + syn_hop];

        let lo = target_ana.saturating_sub(search);
        let hi = (target_ana + search).min(n - win_len);
        let mut best_pos = target_ana;
        if hi > lo {
            let mut best_score = f32::NEG_INFINITY;
            let mut cand = lo;
            while cand <= hi {
                let seg = &samples[cand..cand + syn_hop];
                let score: f32 = ref_ov.iter().zip(seg.iter()).map(|(a, b)| a * b).sum();
                if score > best_score {
                    best_score = score;
                    best_pos = cand;
                }
                cand += 2;
            }
        }

        let frame = &samples[best_pos..best_pos + win_len];
        for i in 0..win_len {
            out[out_pos + i] += frame[i] * hann[i];
            norm[out_pos + i] += hann[i];
        }
        prev_ana_end = best_pos + win_len;
        out_pos += syn_hop;
        frame_idx += 1;
    }

    let valid = (out_pos + syn_hop).min(out_cap);
    out.truncate(valid);
    for i in 0..valid {
        if norm[i] > 1e-4 {
            out[i] /= norm[i];
        }
    }
    out
}

pub(super) const NORMALIZED_PROMPT_CACHE_CAP: usize = 24;

/// Bounded LRU cache for WSOLA time-stretched prompt waveforms keyed by
/// quantized stretch factor. Evicts only the least-recently-used entry at cap
/// instead of flushing the entire cache.
#[derive(Default)]
pub(super) struct NormalizedPromptCache {
    entries: Vec<(i32, Vec<f32>)>,
}

impl NormalizedPromptCache {
    pub(super) fn get_or_insert_with(
        &mut self,
        key: i32,
        compute: impl FnOnce() -> Vec<f32>,
    ) -> &[f32] {
        if let Some(pos) = self.entries.iter().position(|(k, _)| *k == key) {
            let last = self.entries.len() - 1;
            if pos != last {
                let item = self.entries.remove(pos);
                self.entries.push(item);
            }
            return &self.entries[last].1;
        }
        let value = compute();
        if self.entries.len() >= NORMALIZED_PROMPT_CACHE_CAP {
            self.entries.remove(0);
        }
        self.entries.push((key, value));
        &self.entries[self.entries.len() - 1].1
    }
}

type PromptStamp = (u64, SystemTime);
type PromptFingerprintCache = HashMap<PathBuf, (PromptStamp, [u8; 32])>;

fn prompt_fingerprint_cache() -> &'static Mutex<PromptFingerprintCache> {
    static CACHE: OnceLock<Mutex<PromptFingerprintCache>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

pub(super) fn prompt_fingerprint(path: &Path) -> Result<[u8; 32], String> {
    // Only reuse cached digests when the file's mtime is safely in the past (>2s)
    // so rapid overwrites within coarse filesystem mtime granularity never serve a stale hash.
    let cache_stamp = std::fs::metadata(path).ok().and_then(|meta| {
        let modified = meta.modified().ok()?;
        let age = SystemTime::now().duration_since(modified).ok()?;
        (age >= Duration::from_secs(2)).then_some((meta.len(), modified))
    });
    if let Some(stamp) = cache_stamp {
        if let Ok(guard) = prompt_fingerprint_cache().lock() {
            if let Some((cached_stamp, digest)) = guard.get(path) {
                if *cached_stamp == stamp {
                    return Ok(*digest);
                }
            }
        }
    }

    let bytes = std::fs::read(path).map_err(|error| format!("读取参考音频失败: {error}"))?;
    let digest: [u8; 32] = Sha256::digest(bytes).into();
    if let Some(stamp) = cache_stamp {
        if let Ok(mut guard) = prompt_fingerprint_cache().lock() {
            if guard.len() >= 32 {
                guard.clear();
            }
            guard.insert(path.to_path_buf(), (stamp, digest));
        }
    }
    Ok(digest)
}

pub(super) fn zipvoice_cache_key(
    variant: &str,
    steps: i32,
    voice: &str,
    prompt_fingerprint: &[u8; 32],
    prompt_text: &str,
    text: &str,
) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"zipvoice_v15");
    hasher.update(steps.to_be_bytes());
    for field in [
        variant.as_bytes(),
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

pub(super) const AUDIO_CACHE_MAX_BYTES: u64 = 200 * 1024 * 1024;
pub(super) const AUDIO_CACHE_TARGET_BYTES: u64 = 160 * 1024 * 1024;
pub(super) const AUDIO_CACHE_MAX_FILES: usize = 1500;
pub(super) const AUDIO_CACHE_TARGET_FILES: usize = 1200;
pub(super) const AUDIO_CACHE_PRUNE_INTERVAL: usize = 16;

pub(super) fn touch_cache_entry(path: &Path) {
    if let Ok(file) = std::fs::OpenOptions::new().write(true).open(path) {
        let _ = file.set_modified(std::time::SystemTime::now());
    }
}

pub(super) fn prune_audio_cache_dir(cache_dir: &Path) {
    let Ok(entries) = std::fs::read_dir(cache_dir) else {
        return;
    };
    let mut files: Vec<(PathBuf, u64, std::time::SystemTime)> = Vec::new();
    let mut total_bytes: u64 = 0;
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("wav") {
            continue;
        }
        let Ok(meta) = entry.metadata() else { continue };
        if !meta.is_file() {
            continue;
        }
        let len = meta.len();
        let modified = meta.modified().unwrap_or(std::time::SystemTime::UNIX_EPOCH);
        total_bytes = total_bytes.saturating_add(len);
        files.push((path, len, modified));
    }
    if files.len() <= AUDIO_CACHE_MAX_FILES && total_bytes <= AUDIO_CACHE_MAX_BYTES {
        return;
    }
    files.sort_by_key(|(_, _, modified)| *modified);
    let mut remaining_files = files.len();
    for (path, len, _) in files {
        if remaining_files <= AUDIO_CACHE_TARGET_FILES && total_bytes <= AUDIO_CACHE_TARGET_BYTES
        {
            break;
        }
        if std::fs::remove_file(&path).is_ok() {
            remaining_files = remaining_files.saturating_sub(1);
            total_bytes = total_bytes.saturating_sub(len);
        }
    }
}

pub(super) fn maybe_schedule_audio_cache_prune(cache_dir: PathBuf) {
    static WRITE_COUNTER: std::sync::atomic::AtomicUsize =
        std::sync::atomic::AtomicUsize::new(0);
    let count = WRITE_COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1;
    if !count.is_multiple_of(AUDIO_CACHE_PRUNE_INTERVAL) {
        return;
    }
    tauri::async_runtime::spawn_blocking(move || {
        prune_audio_cache_dir(&cache_dir);
    });
}

pub(super) fn read_cached_wav(path: &Path) -> Option<Vec<u8>> {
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
        touch_cache_entry(path);
        Some(bytes)
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::{NormalizedPromptCache, NORMALIZED_PROMPT_CACHE_CAP};

    #[test]
    fn normalized_prompt_cache_evicts_lru_only_at_cap() {
        let mut cache = NormalizedPromptCache::default();
        let mut compute_calls = 0usize;
        for key in 0..NORMALIZED_PROMPT_CACHE_CAP as i32 {
            let v = cache.get_or_insert_with(key, || {
                compute_calls += 1;
                vec![key as f32]
            });
            assert_eq!(v, &[key as f32]);
        }
        assert_eq!(compute_calls, NORMALIZED_PROMPT_CACHE_CAP);

        // Touch key 0 so it becomes MRU; key 1 is now the LRU entry.
        let hit = cache.get_or_insert_with(0, || {
            compute_calls += 1;
            vec![999.0]
        });
        assert_eq!(hit, &[0.0]);
        assert_eq!(compute_calls, NORMALIZED_PROMPT_CACHE_CAP);

        // Insert a 25th key: key 1 should be evicted while key 0 and key 2 remain cached.
        let inserted = cache.get_or_insert_with(100, || {
            compute_calls += 1;
            vec![100.0]
        });
        assert_eq!(inserted, &[100.0]);
        assert_eq!(compute_calls, NORMALIZED_PROMPT_CACHE_CAP + 1);

        // Key 0 and key 2 are still hits.
        assert_eq!(
            cache.get_or_insert_with(0, || {
                compute_calls += 1;
                vec![-1.0]
            }),
            &[0.0]
        );
        assert_eq!(
            cache.get_or_insert_with(2, || {
                compute_calls += 1;
                vec![-2.0]
            }),
            &[2.0]
        );
        assert_eq!(compute_calls, NORMALIZED_PROMPT_CACHE_CAP + 1);

        // Key 1 was evicted and must be recomputed.
        assert_eq!(
            cache.get_or_insert_with(1, || {
                compute_calls += 1;
                vec![1.5]
            }),
            &[1.5]
        );
        assert_eq!(compute_calls, NORMALIZED_PROMPT_CACHE_CAP + 2);
    }
}

