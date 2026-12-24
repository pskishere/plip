use std::ffi::c_void;
use tauri::WebviewWindow;

extern "C" {
    fn plip_set_ios_reader_selection(webview: *mut c_void, active: i32);
}

#[tauri::command]
pub fn set_ios_reader_selection(window: WebviewWindow, active: bool) -> Result<(), String> {
    window
        .with_webview(move |platform| {
            let view = platform.inner();
            if !view.is_null() {
                unsafe { plip_set_ios_reader_selection(view, i32::from(active)) };
            }
        })
        .map_err(|error| error.to_string())
}
