use base64::Engine as _;
use std::collections::HashMap;
use std::ffi::{c_char, c_void, CStr, CString};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::oneshot;

static APP: OnceLock<AppHandle> = OnceLock::new();
static LOCAL_SPEECH_GENERATION: AtomicU64 = AtomicU64::new(0);
static LIVE_TTS_REQ_SEQ: AtomicU64 = AtomicU64::new(1);
static ACTIVE_CHAPTER_CTX: OnceLock<Mutex<Option<(String, usize, Option<String>)>>> =
    OnceLock::new();
static PENDING_LIVE_TTS: OnceLock<Mutex<HashMap<String, oneshot::Sender<Option<Vec<u8>>>>>> =
    OnceLock::new();
static PENDING_LIVE_TTS_ACK: OnceLock<Mutex<HashMap<String, oneshot::Sender<()>>>> =
    OnceLock::new();

fn active_chapter_ctx() -> &'static Mutex<Option<(String, usize, Option<String>)>> {
    ACTIVE_CHAPTER_CTX.get_or_init(|| Mutex::new(None))
}

fn pending_live_tts() -> &'static Mutex<HashMap<String, oneshot::Sender<Option<Vec<u8>>>>> {
    PENDING_LIVE_TTS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn pending_live_tts_ack() -> &'static Mutex<HashMap<String, oneshot::Sender<()>>> {
    PENDING_LIVE_TTS_ACK.get_or_init(|| Mutex::new(HashMap::new()))
}

#[tauri::command]
pub fn ios_live_tts_ack(req_id: String) {
    let sender = pending_live_tts_ack()
        .lock()
        .ok()
        .and_then(|mut map| map.remove(&req_id));
    if let Some(tx) = sender {
        let _ = tx.send(());
    }
}

#[tauri::command]
pub fn ios_live_tts_reply(req_id: String, audio_base64: Option<String>) {
    if let Ok(mut map) = pending_live_tts_ack().lock() {
        map.remove(&req_id);
    }
    let sender = pending_live_tts()
        .lock()
        .ok()
        .and_then(|mut map| map.remove(&req_id));
    if let Some(tx) = sender {
        let bytes = audio_base64
            .as_deref()
            .and_then(|b64| base64::engine::general_purpose::STANDARD.decode(b64).ok())
            .filter(|b| !b.is_empty());
        let _ = tx.send(bytes);
    }
}

async fn request_js_live_tts_relay(
    app: &AppHandle,
    text: &str,
    voice: &str,
    model_variant: Option<&str>,
    custom_prompt_text: Option<&str>,
    num_steps: Option<i32>,
) -> Option<Vec<u8>> {
    let seq = LIVE_TTS_REQ_SEQ.fetch_add(1, Ordering::Relaxed);
    let req_id = format!("ios_ltts_{seq}");
    let (tx, mut rx) = oneshot::channel();
    let (ack_tx, ack_rx) = oneshot::channel();
    if let Ok(mut map) = pending_live_tts().lock() {
        map.insert(req_id.clone(), tx);
    } else {
        return None;
    }
    if let Ok(mut map) = pending_live_tts_ack().lock() {
        map.insert(req_id.clone(), ack_tx);
    }
    let payload = serde_json::json!({
        "reqId": req_id,
        "text": text,
        "voice": voice,
        "modelVariant": model_variant,
        "customPromptText": custom_prompt_text,
        "numSteps": num_steps,
    });
    if app.emit("plip:ios-live-tts-request", payload).is_err() {
        if let Ok(mut map) = pending_live_tts().lock() {
            map.remove(&req_id);
        }
        if let Ok(mut map) = pending_live_tts_ack().lock() {
            map.remove(&req_id);
        }
        return None;
    }
    // Wait briefly for JS to acknowledge or reply directly; if WKWebView is
    // suspended in the background, fail fast (~900ms) so the native Rust SSE
    // relay can handle the request immediately without stalling playback.
    let acked = tokio::select! {
        res = &mut rx => {
            if let Ok(mut map) = pending_live_tts_ack().lock() {
                map.remove(&req_id);
            }
            return res.ok().flatten();
        }
        ack = tokio::time::timeout(Duration::from_millis(900), ack_rx) => {
            matches!(ack, Ok(Ok(())))
        }
    };
    if let Ok(mut map) = pending_live_tts_ack().lock() {
        map.remove(&req_id);
    }
    if !acked {
        if let Ok(mut map) = pending_live_tts().lock() {
            map.remove(&req_id);
        }
        return None;
    }
    match tokio::time::timeout(Duration::from_secs(16), rx).await {
        Ok(Ok(bytes)) => bytes,
        _ => {
            if let Ok(mut map) = pending_live_tts().lock() {
                map.remove(&req_id);
            }
            None
        }
    }
}

pub fn attach(app: &AppHandle) {
    let _ = APP.set(app.clone());
}

extern "C" {
    fn plip_ios_audiobook_command(json: *const c_char);
}

#[tauri::command]
pub fn ios_audiobook_command(request: serde_json::Value) -> Result<(), String> {
    let json = CString::new(request.to_string()).map_err(|error| error.to_string())?;
    // Swift copies the command before scheduling it on the main queue.
    unsafe { plip_ios_audiobook_command(json.as_ptr()) };
    Ok(())
}

#[no_mangle]
unsafe extern "C" fn plip_ios_audiobook_event(json: *const c_char) {
    let Some(app) = APP.get() else { return };
    if let Ok(snapshot) =
        serde_json::from_slice::<serde_json::Value>(CStr::from_ptr(json).to_bytes())
    {
        let _ = app.emit("ios-audiobook-state", snapshot);
    }
}

#[no_mangle]
unsafe extern "C" fn plip_ios_audiobook_chapter(
    book_id: *const c_char,
    index: u32,
    language: *const c_char,
    context: *mut c_void,
    complete: extern "C" fn(*mut c_void, *const c_char),
) {
    let book_id = CStr::from_ptr(book_id).to_string_lossy().into_owned();
    let language = CStr::from_ptr(language).to_string_lossy().into_owned();
    if let Ok(mut guard) = active_chapter_ctx().lock() {
        let lang_opt = if language.is_empty() {
            None
        } else {
            Some(language.clone())
        };
        *guard = Some((book_id.clone(), index as usize, lang_opt));
    }
    let context = context as usize;
    tauri::async_runtime::spawn_blocking(move || {
        let chapter = APP.get().and_then(|app| {
            let chapter = crate::db::read_chapter(app.state(), &book_id, index as usize).ok()??;
            let result = if language.is_empty() {
                chapter
            } else {
                if !matches!(
                    language.as_str(),
                    "zh-CN"
                        | "zh-TW"
                        | "zh-CN-baihua"
                        | "zh-TW-baihua"
                        | "en"
                        | "ja"
                        | "ko"
                        | "fr"
                        | "es"
                        | "de"
                ) {
                    return None;
                }
                let char_len = book_id.chars().count();
                let prefs_key = format!("book_translation_v1:{char_len}:{book_id}:preferences");
                let active_pack_id = tauri::async_runtime::block_on(crate::db::db_get_kv(
                    app.clone(),
                    prefs_key,
                ))
                .ok()
                .flatten()
                .and_then(|raw| parse_active_translation_pack_id(&raw, &language));
                let pack_cached = match active_pack_id {
                    Some(pack_id) => {
                        let pack_key = format!(
                            "book_translation_v1:{char_len}:{book_id}:pack:{pack_id}:{language}:{index}"
                        );
                        tauri::async_runtime::block_on(crate::db::db_get_kv(app.clone(), pack_key))
                            .ok()
                            .flatten()
                    }
                    None => None,
                };
                let cached = match pack_cached {
                    Some(raw) => Some(raw),
                    None => {
                        let legacy_key =
                            format!("book_translation_v1:{char_len}:{book_id}:{language}:{index}");
                        tauri::async_runtime::block_on(crate::db::db_get_kv(
                            app.clone(),
                            legacy_key,
                        ))
                        .ok()?
                    }
                };
                translated_chapter(&chapter, cached.as_deref())?
            };
            CString::new(result).ok()
        });
        complete(
            context as *mut c_void,
            chapter
                .as_ref()
                .map_or(std::ptr::null(), |json| json.as_ptr()),
        );
    });
}

fn parse_active_translation_pack_id(prefs_json: &str, language: &str) -> Option<String> {
    let prefs: serde_json::Value = serde_json::from_str(prefs_json).ok()?;
    let pack_id = prefs
        .get("activePackByLanguage")?
        .get(language)?
        .as_str()?;
    if pack_id.is_empty()
        || pack_id.len() > 64
        || pack_id == "default"
        || !pack_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
    {
        return None;
    }
    Some(pack_id.to_owned())
}

#[derive(serde::Serialize)]
struct SourceParagraph<'a> {
    index: usize,
    text: &'a str,
}

#[derive(serde::Deserialize)]
struct Translation {
    signature: String,
    paragraphs: std::collections::HashMap<usize, String>,
}

fn translated_chapter(chapter: &str, cache: Option<&str>) -> Option<String> {
    let mut chapter: serde_json::Value = serde_json::from_str(chapter).ok()?;
    let blocks = chapter.get_mut("blocks")?.as_array_mut()?;
    let source: Vec<_> = blocks
        .iter()
        .enumerate()
        .filter_map(|(index, block)| {
            let text = block.get("text")?.as_str()?;
            (block.get("type")?.as_str()? != "code"
                && !text.trim_matches(is_javascript_whitespace).is_empty())
            .then_some(SourceParagraph { index, text })
        })
        .collect();
    let serialized = serde_json::to_string(&source).ok()?;
    // Match chapterSignature in bookTranslation.ts, including JS UTF-16 length.
    let (length, hash) = serialized
        .encode_utf16()
        .fold((0, 2_166_136_261u32), |(len, hash), unit| {
            (len + 1, (hash ^ u32::from(unit)).wrapping_mul(16_777_619))
        });
    let mut paragraphs = cache
        .and_then(|cache| serde_json::from_str::<Translation>(cache).ok())
        .filter(|translation| translation.signature == format!("{length}:{hash}"))
        .map(|translation| translation.paragraphs)
        .unwrap_or_default();
    let source_indices: std::collections::HashSet<_> = source.iter().map(|part| part.index).collect();
    paragraphs.retain(|index, text| {
        source_indices.contains(index) && !text.trim_matches(is_javascript_whitespace).is_empty()
    });
    let untranslated: Vec<_> = source.iter()
        .filter_map(|part| {
            (part.text.chars().any(char::is_alphanumeric) && !paragraphs.contains_key(&part.index))
                .then_some(part.index)
        })
        .collect();
    for (index, block) in blocks.iter_mut().enumerate() {
        let Some(fields) = block.as_object_mut() else {
            continue;
        };
        if let Some(paragraph) = paragraphs.remove(&index) {
            fields.insert("text".to_owned(), serde_json::Value::String(paragraph));
        } else {
            fields.remove("text");
        }
    }
    chapter["untranslatedBlocks"] = serde_json::json!(untranslated);
    serde_json::to_string(&chapter).ok()
}

fn is_javascript_whitespace(c: char) -> bool {
    (c.is_whitespace() && c != '\u{0085}') || c == '\u{feff}'
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct SpeechRequest {
    voice: String,
    text: String,
    #[serde(default)]
    engine: Option<String>,
    #[serde(default)]
    model_variant: Option<String>,
    #[serde(default)]
    fallback_edge_voice: Option<String>,
    #[serde(default)]
    custom_prompt_text: Option<String>,
    #[serde(default)]
    num_steps: Option<i32>,
}

#[no_mangle]
unsafe extern "C" fn plip_ios_audiobook_speech(
    json: *const c_char,
    context: *mut c_void,
    complete: extern "C" fn(*mut c_void, *const u8, usize),
) {
    let input = serde_json::from_slice::<SpeechRequest>(CStr::from_ptr(json).to_bytes()).ok();
    let context = context as usize;
    let local_generation = input
        .as_ref()
        .filter(|input| input.engine.as_deref() == Some("local_zipvoice"))
        .map(|_| {
            LOCAL_SPEECH_GENERATION
                .fetch_add(1, Ordering::Relaxed)
                .wrapping_add(1)
        });
    tauri::async_runtime::spawn(async move {
        let audio = match input {
            Some(SpeechRequest {
                voice,
                text,
                engine,
                model_variant,
                fallback_edge_voice,
                custom_prompt_text,
                num_steps,
            }) => {
                let is_live_desktop_tts = engine.as_deref() == Some("live_desktop_tts");
                // First check if the user downloaded a desktop-generated offline
                // audiobook pack for this book & chapter: zero inference, zero
                // network, instant native AVAudioPlayer playback!
                // Run the synchronous pack lookup on a blocking thread so it
                // never stalls Tokio async worker threads.
                let offline_hit = if let Some(app) = APP.get().cloned() {
                    let ctx = active_chapter_ctx().lock().ok().and_then(|guard| guard.clone());
                    if let Some((book_id, chapter_index, language)) = ctx {
                        let voice_for_lookup = voice.clone();
                        let engine_for_lookup = if is_live_desktop_tts {
                            Some("local_zipvoice".to_string())
                        } else {
                            engine.clone().filter(|s| !s.is_empty())
                        };
                        let text_for_lookup = text.clone();
                        tokio::task::spawn_blocking(move || {
                            crate::offline_audiobook::lookup_local_sentence_audio(
                                &app,
                                crate::offline_audiobook::SentenceLookup {
                                    book_id: &book_id,
                                    chapter_index,
                                    language: language.as_deref(),
                                    preferred_voice: Some(&voice_for_lookup),
                                    preferred_pack_id: None,
                                    preferred_engine: engine_for_lookup.as_deref(),
                                    preferred_quality: None,
                                    sentence_index: None,
                                    text: &text_for_lookup,
                                },
                            )
                            .map(|(bytes, _, _)| bytes)
                        })
                        .await
                        .ok()
                        .flatten()
                    } else {
                        None
                    }
                } else {
                    None
                };
                if let Some(bytes) = offline_hit {
                    Some(bytes)
                } else if is_live_desktop_tts {
                    let lan_req = crate::lan_peer::LanLiveTtsRequest {
                        text: text.clone(),
                        voice: voice.clone(),
                        model_variant: model_variant.clone(),
                        custom_prompt_text: custom_prompt_text.clone(),
                        num_steps,
                    };
                    let mut live_bytes = crate::lan_peer::try_request_lan_live_tts(&lan_req)
                        .await
                        .map(|(bytes, _)| bytes);
                    let bus_req = crate::device_bus_relay::LiveTtsBusRequest {
                        text: text.clone(),
                        voice: voice.clone(),
                        model_variant: model_variant.clone(),
                        custom_prompt_text: custom_prompt_text.clone(),
                        num_steps,
                    };
                    if live_bytes.is_none() && crate::device_bus_relay::is_sse_warm() {
                        live_bytes = crate::device_bus_relay::request_live_tts(&bus_req).await;
                    }
                    if live_bytes.is_none() {
                        if let Some(app) = APP.get() {
                            live_bytes = request_js_live_tts_relay(
                                app,
                                &text,
                                &voice,
                                model_variant.as_deref(),
                                custom_prompt_text.as_deref(),
                                num_steps,
                            )
                            .await;
                        }
                    }
                    if live_bytes.is_none() && crate::device_bus_relay::is_configured() {
                        live_bytes = crate::device_bus_relay::request_live_tts(&bus_req).await;
                    }
                    if let Some(bytes) = live_bytes {
                        Some(bytes)
                    } else {
                        let edge_voice = fallback_edge_voice
                            .as_deref()
                            .filter(|v| !v.is_empty())
                            .unwrap_or("en-US-AvaMultilingualNeural");
                        crate::edge_tts::synthesize_native(&text, edge_voice, 1.0)
                            .await
                            .ok()
                    }
                } else if let Some(generation) = local_generation.filter(|_| !crate::edge_tts::is_non_zh_en_script(&text)) {
                    if let Some(app) = APP.get() {
                        let state = app.state::<crate::local_tts::LocalTtsState>();
                        // Cache hits don't wait for the engine. A superseded generation
                        // releases it after the running clause instead of finishing the clip.
                        crate::local_tts::synthesize_wav_bytes_cancellable(
                            app,
                            &state,
                            &text,
                            &voice,
                            custom_prompt_text.as_deref(),
                            num_steps,
                            move || generation == LOCAL_SPEECH_GENERATION.load(Ordering::Relaxed),
                        )
                        .await
                        .ok()
                    } else {
                        None
                    }
                } else {
                    // When a local ZipVoice session encounters a non-zh/en sentence
                    // (e.g. Japanese or Korean quote), `voice` is a ZipVoice voice ID
                    // rather than an Edge TTS voice name; fall back to a multilingual Edge voice.
                    let edge_voice = if local_generation.is_some() {
                        "en-US-AvaMultilingualNeural"
                    } else {
                        voice.as_str()
                    };
                    crate::edge_tts::synthesize_native(&text, edge_voice, 1.0)
                        .await
                        .ok()
                }
            }
            None => None,
        };
        if let Some(audio) = audio {
            complete(context as *mut c_void, audio.as_ptr(), audio.len());
        } else {
            complete(context as *mut c_void, std::ptr::null(), 0);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_active_translation_pack_id_validates_format_and_skips_default() {
        let prefs = r#"{"activePackByLanguage":{"zh-CN":"llm_gpt4o-1","en":"default","ja":"","fr":"bad/pack","de":"ok_pack"}}"#;
        assert_eq!(
            parse_active_translation_pack_id(prefs, "zh-CN").as_deref(),
            Some("llm_gpt4o-1")
        );
        assert_eq!(parse_active_translation_pack_id(prefs, "en"), None);
        assert_eq!(parse_active_translation_pack_id(prefs, "ja"), None);
        assert_eq!(parse_active_translation_pack_id(prefs, "fr"), None);
        assert_eq!(
            parse_active_translation_pack_id(prefs, "de").as_deref(),
            Some("ok_pack")
        );
        assert_eq!(parse_active_translation_pack_id(prefs, "ko"), None);

        let too_long = format!(r#"{{"activePackByLanguage":{{"zh-CN":"{}"}}}}"#, "a".repeat(65));
        assert_eq!(parse_active_translation_pack_id(&too_long, "zh-CN"), None);
        let max_len = format!(r#"{{"activePackByLanguage":{{"zh-CN":"{}"}}}}"#, "a".repeat(64));
        assert_eq!(
            parse_active_translation_pack_id(&max_len, "zh-CN").as_deref(),
            Some("a".repeat(64).as_str())
        );
    }
}
