use super::engine::{load_engine, load_engine_with_providers};
use super::prompts::{
    load_normalized_prompt_wave, named_custom_prompt_path, preset_prompt,
    resolve_preset_voice_for_text, DEFAULT_PRESET_VOICE,
};
use super::*;
use crate::local_tts::audio::*;
use crate::local_tts::ffi::*;
use crate::local_tts::memory::*;
use crate::local_tts::qwen3;
use crate::local_tts::text::*;
use base64::Engine;
use std::ffi::CString;
use std::io::Write;
use std::sync::Arc;
use tauri::AppHandle;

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
    synthesize_wav_bytes_internal(
        app,
        state,
        text,
        voice,
        custom_prompt_text,
        num_steps,
        false,
        is_current,
    )
    .await
}

pub async fn synthesize_wav_bytes_background_cancellable(
    app: &AppHandle,
    state: &LocalTtsState,
    text: &str,
    voice: &str,
    custom_prompt_text: Option<&str>,
    num_steps: Option<i32>,
    is_current: impl Fn() -> bool + Send + 'static,
) -> Result<Vec<u8>, String> {
    synthesize_wav_bytes_internal(
        app,
        state,
        text,
        voice,
        custom_prompt_text,
        num_steps,
        true,
        is_current,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn synthesize_qwen3_wav_bytes(
    app: &AppHandle,
    state: &LocalTtsState,
    text: &str,
    voice: &str,
    is_background: bool,
    is_current: impl Fn() -> bool + Send + 'static,
) -> Result<Vec<u8>, String> {
    const INTERRUPTED: &str = "播放请求已中断。";
    if !is_current() {
        return Err(INTERRUPTED.into());
    }
    let clean = qwen3::normalize_qwen3_text(text);
    if clean.is_empty() {
        return Err("空文本无法合成".to_string());
    }

    let fg_guard = if !is_background {
        Some(state.priority_gate.enter_foreground())
    } else {
        None
    };
    let priority_gate = Arc::clone(&state.priority_gate);

    let base = base_dir(app)?;
    let files = Arc::clone(&state.files).read_owned().await;
    if !is_current() {
        return Err(INTERRUPTED.into());
    }
    if !qwen3::is_runtime_ready(&base) || !qwen3::is_model_ready(&base) {
        return Err("请先下载 Qwen3 离线语音".to_string());
    }

    let speaker = qwen3::resolve_qwen3_voice(voice, &clean);
    let language = qwen3::detect_qwen3_language(&clean);
    let cache_dir = audio_cache_dir(app)?;
    if !is_background {
        std::fs::create_dir_all(&cache_dir).map_err(|e| e.to_string())?;
    }

    let engine_arc = Arc::clone(&state.engine);
    state.cancel_idle_unload();

    let result = tauri::async_runtime::spawn_blocking(move || -> Result<Vec<u8>, String> {
        let _fg_guard = fg_guard;
        let check_current = || {
            is_current()
                .then_some(())
                .ok_or_else(|| INTERRUPTED.to_owned())
        };
        check_current()?;
        let _files = files;

        let wav_cache_path = cache_dir.join(qwen3::qwen3_cache_key(speaker, language, &clean));
        if let Some(bytes) = read_cached_wav(&wav_cache_path) {
            check_current()?;
            return Ok(bytes);
        }

        if is_background && !priority_gate.wait_for_foreground_idle(&is_current) {
            return Err(INTERRUPTED.to_owned());
        }
        check_current()?;

        let (raw_chunks, out_sr) = {
            let mut guard = engine_arc.lock().map_err(|e| e.to_string())?;
            check_current()?;
            if let Some(bytes) = read_cached_wav(&wav_cache_path) {
                check_current()?;
                return Ok(bytes);
            }
            if !matches!(guard.as_ref(), Some(LoadedEngine::Qwen3(_))) {
                *guard = None;
                *guard = Some(LoadedEngine::Qwen3(qwen3::load_engine(&base)?));
            }
            let qwen_engine = match guard.as_mut() {
                Some(LoadedEngine::Qwen3(engine)) => engine,
                _ => return Err("Qwen3 离线语音引擎未就绪".to_string()),
            };

            let clauses = qwen3::split_for_qwen3(&clean);
            let mut raw_chunks: Vec<(Vec<f32>, usize)> = Vec::with_capacity(clauses.len());
            for (clause, gap_ms) in &clauses {
                check_current()?;
                let clause_lang = qwen3::detect_qwen3_language(clause);
                let samples = qwen_engine.synthesize_clause(
                    clause,
                    speaker,
                    clause_lang,
                    &is_current,
                )?;
                raw_chunks.push((samples, *gap_ms));
            }
            (raw_chunks, qwen_engine.sample_rate())
        };

        check_current()?;
        let wav_bytes = qwen3::finalize_qwen3_wav(raw_chunks, out_sr)?;
        if !is_background {
            if let Ok(mut tmp) = tempfile::NamedTempFile::new_in(&cache_dir) {
                if tmp.write_all(&wav_bytes).is_ok() {
                    check_current()?;
                    if tmp.persist(&wav_cache_path).is_ok() {
                        maybe_schedule_audio_cache_prune(cache_dir.clone());
                    }
                }
            }
        }
        check_current()?;
        Ok(wav_bytes)
    })
    .await
    .map_err(|e| e.to_string())?;

    state.schedule_idle_unload();
    result
}

#[allow(clippy::too_many_arguments)]
async fn synthesize_wav_bytes_internal(
    app: &AppHandle,
    state: &LocalTtsState,
    text: &str,
    voice: &str,
    custom_prompt_text: Option<&str>,
    num_steps: Option<i32>,
    is_background: bool,
    is_current: impl Fn() -> bool + Send + 'static,
) -> Result<Vec<u8>, String> {
    let base = base_dir(app)?;
    if matches!(selected_model_selection(&base), ModelVariantSelection::Qwen3) {
        return synthesize_qwen3_wav_bytes(app, state, text, voice, is_background, is_current)
            .await;
    }
    const INTERRUPTED: &str = "播放请求已中断。";
    if !is_current() {
        return Err(INTERRUPTED.into());
    }
    let clean = normalize_tts_text(text);
    if clean.is_empty() {
        return Err("空文本无法合成".to_string());
    }

    // Foreground playback/preview registers immediately so any running
    // background pack loop pauses before its next sentence and yields the
    // ONNX engine instead of starving live audio.
    let fg_guard = if !is_background {
        Some(state.priority_gate.enter_foreground())
    } else {
        None
    };
    let priority_gate = Arc::clone(&state.priority_gate);

    let spec = selected_model_variant(&base);
    let steps = resolve_zipvoice_steps(spec, num_steps);
    let files = Arc::clone(&state.files).read_owned().await;
    if !is_current() {
        return Err(INTERRUPTED.into());
    }
    if !is_runtime_ready(&base) || !is_model_ready(&base) {
        return Err("请先下载离线语音".to_string());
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
    if !is_background {
        std::fs::create_dir_all(&cache_dir).map_err(|e| e.to_string())?;
    }

    let engine_arc = Arc::clone(&state.engine);
    // Cancel any pending idle unload while a synthesis pass is running.
    state.cancel_idle_unload();

    let result = tauri::async_runtime::spawn_blocking(move || -> Result<Vec<u8>, String> {
        let _fg_guard = fg_guard;
        let check_current = || {
            is_current()
                .then_some(())
                .ok_or_else(|| INTERRUPTED.to_owned())
        };
        check_current()?;
        let _files = files;
        let fingerprint = prompt_fingerprint(&prompt_wav)?;
        let selected_spec = selected_model_variant(&base);
        let variant_id = selected_spec.id;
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

        if is_background && !priority_gate.wait_for_foreground_idle(&is_current) {
            return Err(INTERRUPTED.to_owned());
        }

        check_current()?;
        let (raw_chunks, out_sr, is_compact) = {
            let mut guard = engine_arc.lock().map_err(|e| e.to_string())?;
            check_current()?;
            if let Some(bytes) = read_cached_wav(&wav_cache_path) {
                check_current()?;
                return Ok(bytes);
            }
            let expected_compact = selected_spec.id == "compact";
            let needs_reload = match guard.as_ref() {
                Some(LoadedEngine::ZipVoice(loaded)) => loaded.is_compact != expected_compact,
                Some(LoadedEngine::Qwen3(_)) => true,
                None => true,
            };
            if needs_reload {
                *guard = None;
                *guard = Some(LoadedEngine::ZipVoice(load_engine(&base)?));
            }
            // Re-check live headroom right before inference; if the device cannot hold
            // the flow-matching activation spike, unload the resident engine cleanly
            // instead of letting iOS Jetsam / Android LMK kill the process.
            let loaded_is_compact = match guard.as_ref() {
                Some(LoadedEngine::ZipVoice(loaded)) => loaded.is_compact,
                _ => return Err("本地离线语音引擎未就绪".to_string()),
            };
            let synth_required = synthesis_headroom_bytes(loaded_is_compact);
            let live_available = available_memory_bytes();
            if !memory_budget_satisfied(synth_required, live_available) {
                *guard = None;
                return Err(memory_budget_message(
                    synth_required,
                    live_available.unwrap_or_default(),
                ));
            }
            let engine = match guard.as_mut() {
                Some(LoadedEngine::ZipVoice(loaded)) => loaded,
                _ => return Err("本地离线语音引擎未就绪".to_string()),
            };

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
            let mut raw_chunks: Vec<(Vec<f32>, usize)> = Vec::with_capacity(clauses.len());
            let mut out_sr = 24_000u32;

            for attempt in 0..2 {
                if attempt == 1 {
                    if !reload_on_cpu {
                        break;
                    }
                    // Reload engine on CPU and retry cleanly from the start.
                    *guard = None;
                    *guard = Some(LoadedEngine::ZipVoice(load_engine_with_providers(
                        &base,
                        &["cpu"],
                    )?));
                    let cpu_engine = match guard.as_mut() {
                        Some(LoadedEngine::ZipVoice(loaded)) => loaded,
                        _ => return Err("本地离线语音引擎未就绪".to_string()),
                    };
                    tts_ptr = cpu_engine.tts;
                    active_provider = cpu_engine.provider;
                    reload_on_cpu = false;
                    raw_chunks.clear();
                }

                for (clause, gap_ms) in &clauses {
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
                    let raw_samples = unsafe {
                        let audio = &*audio_ptr;
                        let samples = if audio.samples.is_null() || audio.n <= 0 {
                            &[]
                        } else {
                            std::slice::from_raw_parts(audio.samples, audio.n as usize)
                        };
                        if audio.sample_rate > 0 {
                            out_sr = audio.sample_rate as u32;
                        }
                        let owned = samples.to_vec();
                        destroy_audio_fn(audio_ptr);
                        owned
                    };
                    raw_chunks.push((raw_samples, *gap_ms));
                }
                if !reload_on_cpu {
                    break;
                }
            }
            (raw_chunks, out_sr, is_compact)
        };
        // `engine_arc` mutex is released above; run DSP cleanup, WAV encoding,
        // and disk cache persistence outside the lock so queued foreground/batch
        // requests can enter ONNX inference immediately.

        let mut combined: Vec<f32> = Vec::new();
        let total_chunks = raw_chunks.len();
        for (idx, (raw_samples, gap_ms)) in raw_chunks.into_iter().enumerate() {
            check_current()?;
            let cleaned_chunk =
                clean_chunk_samples_with_profile(&raw_samples, out_sr, is_compact);
            combined.extend_from_slice(&cleaned_chunk);
            if idx + 1 < total_chunks && !cleaned_chunk.is_empty() {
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
        // Background audiobook pack builds transcode WAV -> MP3 directly into
        // `.plipaud` bundles; skip writing thousands of uncompressed WAVs into
        // `tts_cache/` so live playback cache entries aren't churned or evicted.
        if !is_background {
            if let Ok(mut tmp) = tempfile::NamedTempFile::new_in(&cache_dir) {
                if tmp.write_all(&wav_bytes).is_ok() {
                    check_current()?;
                    if tmp.persist(&wav_cache_path).is_ok() {
                        maybe_schedule_audio_cache_prune(cache_dir.clone());
                    }
                }
            }
        }
        check_current()?;
        Ok(wav_bytes)
    })
    .await
    .map_err(|e| e.to_string())?;

    // Schedule a single generation-guarded timer to drop the resident ONNX
    // engine on a blocking thread after idle inactivity (90s mobile, 5m desktop).
    state.schedule_idle_unload();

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

