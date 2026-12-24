use std::ffi::{c_char, c_void, CStr, CString};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::OnceLock;
use tauri::{AppHandle, Emitter, Manager};

static APP: OnceLock<AppHandle> = OnceLock::new();
static LOCAL_SPEECH_GENERATION: AtomicU64 = AtomicU64::new(0);
static ACTIVE_CHAPTER_CTX: OnceLock<std::sync::Mutex<Option<(String, usize, Option<String>)>>> =
    OnceLock::new();

fn active_chapter_ctx() -> &'static std::sync::Mutex<Option<(String, usize, Option<String>)>> {
    ACTIVE_CHAPTER_CTX.get_or_init(|| std::sync::Mutex::new(None))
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
                    "zh-CN" | "zh-TW" | "en" | "ja" | "ko" | "fr" | "es" | "de"
                ) {
                    return None;
                }
                let key = format!(
                    "book_translation_v1:{}:{book_id}:{language}:{index}",
                    book_id.chars().count()
                );
                let cached = tauri::async_runtime::block_on(crate::db::db_get_kv(app.clone(), key)).ok()?;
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
                custom_prompt_text,
                num_steps,
                ..
            }) => {
                // First check if the user downloaded a desktop-generated offline
                // audiobook pack for this book & chapter: zero inference, zero
                // network, instant native AVAudioPlayer playback!
                let offline_hit = APP.get().and_then(|app| {
                    let ctx = active_chapter_ctx().lock().ok()?.clone()?;
                    crate::offline_audiobook::lookup_local_sentence_audio(
                        app,
                        crate::offline_audiobook::SentenceLookup {
                            book_id: &ctx.0,
                            chapter_index: ctx.1,
                            language: ctx.2.as_deref(),
                            preferred_voice: Some(&voice),
                            preferred_pack_id: None,
                            sentence_index: None,
                            text: &text,
                        },
                    )
                    .map(|(bytes, _, _)| bytes)
                });
                if let Some(bytes) = offline_hit {
                    Some(bytes)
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
