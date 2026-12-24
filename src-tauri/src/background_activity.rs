use std::{
    collections::HashSet,
    sync::{
        atomic::{AtomicU64, Ordering},
        Mutex, OnceLock,
    },
};

#[cfg(any(target_os = "macos", target_os = "ios"))]
use std::ffi::{c_char, CString};

static NEXT_ACTIVITY_ID: AtomicU64 = AtomicU64::new(1);

fn active_tokens() -> &'static Mutex<HashSet<u64>> {
    static TOKENS: OnceLock<Mutex<HashSet<u64>>> = OnceLock::new();
    TOKENS.get_or_init(|| Mutex::new(HashSet::new()))
}

#[cfg(target_os = "macos")]
extern "C" {
    fn plip_macos_background_activity_begin(id: u64, reason: *const c_char);
    fn plip_macos_background_activity_end(id: u64);
}

#[cfg(target_os = "ios")]
extern "C" {
    fn plip_ios_background_activity_begin(id: u64, reason: *const c_char);
    fn plip_ios_background_activity_end(id: u64);
}

#[tauri::command]
pub fn begin_background_activity(reason: Option<String>) -> u64 {
    let id = NEXT_ACTIVITY_ID.fetch_add(1, Ordering::Relaxed);
    if let Ok(mut tokens) = active_tokens().lock() {
        tokens.insert(id);
    }

    #[cfg(any(target_os = "macos", target_os = "ios"))]
    {
        let label = reason
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .unwrap_or("Translate book in background");
        let sanitized = label.replace('\0', " ");
        if let Ok(c_reason) = CString::new(sanitized) {
            #[cfg(target_os = "macos")]
            unsafe {
                plip_macos_background_activity_begin(id, c_reason.as_ptr());
            }
            #[cfg(target_os = "ios")]
            unsafe {
                plip_ios_background_activity_begin(id, c_reason.as_ptr());
            }
        }
    }

    #[cfg(not(any(target_os = "macos", target_os = "ios")))]
    let _ = reason;

    id
}

#[tauri::command]
pub fn end_background_activity(token: u64) {
    let existed = active_tokens()
        .lock()
        .map(|mut tokens| tokens.remove(&token))
        .unwrap_or(false);
    if !existed {
        return;
    }

    #[cfg(target_os = "macos")]
    unsafe {
        plip_macos_background_activity_end(token);
    }

    #[cfg(target_os = "ios")]
    unsafe {
        plip_ios_background_activity_end(token);
    }
}
