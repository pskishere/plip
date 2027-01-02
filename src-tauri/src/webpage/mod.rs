#[cfg(not(any(target_os = "ios", target_os = "android")))]
mod desktop;
mod fetch;
#[cfg(any(target_os = "ios", target_os = "android"))]
mod mobile;
#[cfg(test)]
mod tests;

#[cfg(not(any(target_os = "ios", target_os = "android")))]
pub use desktop::*;
pub use fetch::*;
#[cfg(any(target_os = "ios", target_os = "android"))]
pub use mobile::*;

#[cfg(not(any(target_os = "ios", target_os = "android")))]
pub(super) const DESKTOP_SAFARI_UA: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15";
pub(super) const DESKTOP_CHROME_UA: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
#[cfg(not(any(target_os = "ios", target_os = "android")))]
pub(super) const MOBILE_SAFARI_UA: &str = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1";

const WEB_SNAPSHOT_COLLECTOR_JS: &str = include_str!("../web_snapshot_collector.js");
const WEB_ELEMENT_PICKER_JS: &str = include_str!("../web_element_picker.js");

#[cfg(not(any(target_os = "ios", target_os = "android")))]
pub(super) const READER_EMBEDDED_WEBVIEW_LABEL: &str = "plip-reader-browser";

#[derive(serde::Serialize, serde::Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct FetchedWebResource {
    pub url: String,
    pub status: u16,
    pub content_type: String,
    pub charset: String,
    pub html: String,
    #[serde(default)]
    pub binary_base64: Option<String>,
    #[serde(default)]
    pub file_name: Option<String>,
}

#[derive(serde::Serialize, serde::Deserialize, Debug, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct WebCapturePagination {
    #[serde(default)]
    pub next_url: Option<String>,
    #[serde(default)]
    pub prev_url: Option<String>,
}

#[derive(serde::Serialize, serde::Deserialize, Debug, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct WebCaptureMetrics {
    #[serde(default)]
    pub text_chars: Option<usize>,
    #[serde(default)]
    pub shadow_roots_flattened: Option<usize>,
    #[serde(default)]
    pub iframes_flattened: Option<usize>,
    #[serde(default)]
    pub hidden_nodes_marked: Option<usize>,
    #[serde(default)]
    pub fixed_overlays_marked: Option<usize>,
    #[serde(default)]
    pub images_hydrated: Option<usize>,
    #[serde(default)]
    pub viewport_width: Option<u32>,
}

#[derive(serde::Serialize, serde::Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ScrapedWebPage {
    pub url: String,
    pub title: String,
    pub html: String,
    #[serde(default)]
    pub canonical_url: Option<String>,
    #[serde(default)]
    pub lang: Option<String>,
    #[serde(default)]
    pub selected_html: Option<String>,
    #[serde(default)]
    pub picked_selector: Option<String>,
    #[serde(default)]
    pub pagination: Option<WebCapturePagination>,
    #[serde(default)]
    pub metrics: Option<WebCaptureMetrics>,
}

#[derive(serde::Serialize, serde::Deserialize, Debug, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct ReaderWebViewNavState {
    pub url: String,
    pub title: String,
    pub loading: bool,
    pub can_go_back: bool,
    pub can_go_forward: bool,
    #[serde(default)]
    pub media_playing: bool,
}

#[derive(serde::Serialize, serde::Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ReaderWebBarState {
    pub visible: bool,
    pub url: String,
    pub placeholder: String,
    pub loading: bool,
    pub submitting: bool,
    pub reader_label: String,
    pub source_label: String,
    pub reload_tooltip: String,
    pub external_tooltip: String,
    pub dismiss_tooltip: String,
    #[serde(default)]
    pub show_extract: bool,
    #[serde(default)]
    pub extract_label: String,
    #[serde(default)]
    pub extract_tooltip: String,
    pub theme: String,
    pub accent_color: String,
    pub top_offset: f64,
    pub banner_phase: String,
    pub banner_text: String,
    pub banner_dismissible: bool,
}

#[derive(serde::Serialize, serde::Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ReaderWebBarAction {
    pub action: String,
    #[serde(default)]
    pub url: Option<String>,
}

#[derive(serde::Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct LocalizedWebAsset {
    pub original_url: String,
    pub asset_url: String,
    pub width: Option<u32>,
    pub height: Option<u32>,
}

pub(super) fn collector_eval_expr(include_selection: bool, picked_selector: Option<&str>) -> String {
    let opts = serde_json::json!({
        "maxHtml": 1_800_000,
        "includeSelection": include_selection,
        "pickedSelector": picked_selector,
    });
    format!("({WEB_SNAPSHOT_COLLECTOR_JS})({opts})")
}

pub(super) fn picker_eval_expr(enable: bool) -> String {
    let flag = if enable { "true" } else { "false" };
    format!("({WEB_ELEMENT_PICKER_JS})({flag})")
}

pub(super) fn parse_scraped_payload(payload: &str) -> Result<ScrapedWebPage, String> {
    if payload.len() > 5_000_000 {
        return Err("Embedded browser capture payload too large".to_owned());
    }
    let page = serde_json::from_str::<ScrapedWebPage>(payload)
        .map_err(|err| format!("Failed to decode scraped page: {err}"))?;
    if page.html.trim().is_empty() {
        return Err("Embedded browser captured an empty page".to_owned());
    }
    Ok(page)
}

#[cfg(any(target_os = "macos", target_os = "ios"))]
pub(super) static READER_BAR_APP: std::sync::OnceLock<tauri::AppHandle> = std::sync::OnceLock::new();

#[cfg(any(target_os = "macos", target_os = "ios"))]
pub(super) extern "C" fn reader_bar_action_callback(json: *const std::ffi::c_char) {
    use tauri::Emitter;
    if json.is_null() {
        return;
    }
    let Some(app) = READER_BAR_APP.get() else {
        return;
    };
    let raw = unsafe { std::ffi::CStr::from_ptr(json) };
    if let Ok(action) = serde_json::from_slice::<ReaderWebBarAction>(raw.to_bytes()) {
        let _ = app.emit("reader-webview-bar-action", action);
    }
}


#[cfg(not(target_os = "macos"))]
pub(super) const PAUSE_READER_WEBVIEW_MEDIA_JS: &str = r#"(function(){try{var p=function(r){if(!r)return;var m=r.querySelectorAll('video,audio');for(var i=0;i<m.length;i++){try{if(!m[i].paused)m[i].pause();}catch(_){}}var a=r.querySelectorAll('*');for(var k=0;k<a.length;k++){if(a[k].shadowRoot)p(a[k].shadowRoot);}var f=r.querySelectorAll('iframe');for(var j=0;j<f.length;j++){try{if(f[j].contentDocument)p(f[j].contentDocument);}catch(_){}try{f[j].contentWindow&&f[j].contentWindow.postMessage('{"event":"command","func":"pauseVideo","args":""}','*');}catch(_){}}};p(document);if(window.speechSynthesis&&(window.speechSynthesis.speaking||window.speechSynthesis.pending))window.speechSynthesis.cancel();}catch(_){}})();"#;


#[cfg(any(target_os = "macos", target_os = "ios"))]
pub(super) struct AppleCallbackSlot {
    pub(super) sender: Option<tauri::async_runtime::Sender<Result<String, String>>>,
}

#[cfg(any(target_os = "macos", target_os = "ios"))]
pub(super) extern "C" fn apple_string_complete(
    context: *mut std::ffi::c_void,
    status: i32,
    message: *const std::ffi::c_char,
) {
    if context.is_null() {
        return;
    }
    let mut slot = unsafe { Box::from_raw(context.cast::<AppleCallbackSlot>()) };
    let value = if message.is_null() {
        String::new()
    } else {
        unsafe { std::ffi::CStr::from_ptr(message).to_string_lossy().into_owned() }
    };
    if let Some(sender) = slot.sender.take() {
        let _ = sender.try_send(if status == 0 { Ok(value) } else { Err(value) });
    }
}
