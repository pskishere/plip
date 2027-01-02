use std::{
    collections::HashSet,
    sync::{
        atomic::{AtomicU64, Ordering},
        Mutex, OnceLock,
    },
};

#[cfg(any(target_os = "macos", target_os = "ios"))]
use std::ffi::{c_char, CString};

#[cfg(not(any(target_os = "ios", target_os = "android")))]
use tauri::Emitter;

static NEXT_ACTIVITY_ID: AtomicU64 = AtomicU64::new(1);

fn active_tokens() -> &'static Mutex<HashSet<u64>> {
    static TOKENS: OnceLock<Mutex<HashSet<u64>>> = OnceLock::new();
    TOKENS.get_or_init(|| Mutex::new(HashSet::new()))
}

#[cfg(not(any(target_os = "ios", target_os = "android")))]
fn presence_keepalive_tokens() -> &'static Mutex<HashSet<u64>> {
    static TOKENS: OnceLock<Mutex<HashSet<u64>>> = OnceLock::new();
    TOKENS.get_or_init(|| Mutex::new(HashSet::new()))
}

#[cfg(not(any(target_os = "ios", target_os = "android")))]
fn start_desktop_presence_ticker_if_needed(app: tauri::AppHandle, token: u64) {
    let should_spawn = match presence_keepalive_tokens().lock() {
        Ok(mut guard) => {
            let was_empty = guard.is_empty();
            guard.insert(token);
            was_empty
        }
        Err(_) => false,
    };
    if !should_spawn {
        return;
    }
    tauri::async_runtime::spawn(async move {
        let mut interval = tokio::time::interval(std::time::Duration::from_secs(35));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        // Consume the immediate first tick; JS already emits presence on connect.
        interval.tick().await;
        loop {
            interval.tick().await;
            let still_active = presence_keepalive_tokens()
                .lock()
                .map(|guard| !guard.is_empty())
                .unwrap_or(false);
            if !still_active {
                break;
            }
            let _ = app.emit("plip://desktop-presence-tick", ());
        }
    });
}

#[cfg(target_os = "macos")]
extern "C" {
    fn plip_macos_background_activity_begin(id: u64, reason: *const c_char);
    fn plip_macos_background_activity_begin_allowing_idle_sleep(id: u64, reason: *const c_char);
    fn plip_macos_background_activity_end(id: u64);
}

#[cfg(target_os = "ios")]
extern "C" {
    fn plip_ios_background_activity_begin(id: u64, reason: *const c_char);
    fn plip_ios_background_activity_end(id: u64);
}

#[tauri::command]
pub fn begin_background_activity(
    app: tauri::AppHandle,
    reason: Option<String>,
    allow_idle_sleep: Option<bool>,
) -> u64 {
    let id = NEXT_ACTIVITY_ID.fetch_add(1, Ordering::Relaxed);
    if let Ok(mut tokens) = active_tokens().lock() {
        tokens.insert(id);
    }
    let idle_sleep = allow_idle_sleep.unwrap_or(false);

    #[cfg(not(any(target_os = "ios", target_os = "android")))]
    if idle_sleep {
        start_desktop_presence_ticker_if_needed(app, id);
    } else {
        let _ = app;
    }
    #[cfg(any(target_os = "ios", target_os = "android"))]
    let _ = app;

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
                if idle_sleep {
                    plip_macos_background_activity_begin_allowing_idle_sleep(id, c_reason.as_ptr());
                } else {
                    plip_macos_background_activity_begin(id, c_reason.as_ptr());
                }
            }
            #[cfg(target_os = "ios")]
            unsafe {
                let _ = idle_sleep;
                plip_ios_background_activity_begin(id, c_reason.as_ptr());
            }
        }
    }

    #[cfg(not(any(target_os = "macos", target_os = "ios")))]
    let _ = (reason, idle_sleep);

    id
}

#[tauri::command]
pub fn end_background_activity(token: u64) {
    let existed = active_tokens()
        .lock()
        .map(|mut tokens| tokens.remove(&token))
        .unwrap_or(false);
    #[cfg(not(any(target_os = "ios", target_os = "android")))]
    if let Ok(mut guard) = presence_keepalive_tokens().lock() {
        guard.remove(&token);
    }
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
