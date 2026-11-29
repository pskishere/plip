use std::ffi::{c_char, c_void, CStr, CString};
use std::sync::OnceLock;
use tauri::{AppHandle, Emitter, Manager};

static APP: OnceLock<AppHandle> = OnceLock::new();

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
    context: *mut c_void,
    complete: extern "C" fn(*mut c_void, *const c_char),
) {
    let book_id = CStr::from_ptr(book_id).to_string_lossy().into_owned();
    let context = context as usize;
    tauri::async_runtime::spawn_blocking(move || {
        let chapter = APP.get().and_then(|app| {
            crate::db::db_get_chapter(app.state(), book_id, index as usize)
                .ok()?
                .and_then(|json| CString::new(json).ok())
        });
        complete(
            context as *mut c_void,
            chapter
                .as_ref()
                .map_or(std::ptr::null(), |json| json.as_ptr()),
        );
    });
}

#[derive(serde::Deserialize)]
struct SpeechRequest {
    voice: String,
    text: String,
}

#[no_mangle]
unsafe extern "C" fn plip_ios_audiobook_speech(
    json: *const c_char,
    context: *mut c_void,
    complete: extern "C" fn(*mut c_void, *const u8, usize),
) {
    let input = serde_json::from_slice::<SpeechRequest>(CStr::from_ptr(json).to_bytes()).ok();
    let context = context as usize;
    tauri::async_runtime::spawn(async move {
        let audio = match input {
            Some(SpeechRequest { voice, text }) => {
                crate::edge_tts::synthesize_native(&text, &voice, 1.0)
                    .await
                    .ok()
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
