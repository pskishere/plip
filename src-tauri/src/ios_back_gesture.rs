#[tauri::command]
pub fn set_ios_back_gesture(
    window: tauri::WebviewWindow,
    enabled: bool,
    edge_width: Option<f64>,
) -> Result<(), String> {
    #[cfg(target_os = "ios")]
    {
        use std::ffi::c_void;

        extern "C" {
            fn plip_set_ios_back_gesture(webview: *mut c_void, enabled: i32, edge_width: f64);
        }

        window
            .with_webview(move |platform| {
                let view = platform.inner();
                if !view.is_null() {
                    unsafe {
                        plip_set_ios_back_gesture(
                            view,
                            i32::from(enabled),
                            edge_width.unwrap_or(0.0),
                        )
                    };
                }
            })
            .map_err(|error| error.to_string())
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = (window, enabled, edge_width);
        Ok(())
    }
}
