#[cfg(any(target_os = "macos", target_os = "ios"))]
mod apple {
    use std::ffi::{c_char, CStr, CString};

    extern "C" {
        fn plip_apple_vision_ocr(
            bytes: *const u8,
            len: usize,
            language_hint: *const c_char,
            out_json: *mut *mut c_char,
            out_err: *mut *mut c_char,
        ) -> i32;
        fn plip_apple_vision_free_string(ptr: *mut c_char);
    }

    pub fn run_ocr(image_bytes: Vec<u8>, language: Option<String>) -> Result<String, String> {
        let lang_cstr = language
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .and_then(|s| CString::new(s).ok());
        let lang_ptr = lang_cstr
            .as_ref()
            .map_or(std::ptr::null(), |value| value.as_ptr());
        let mut out_json: *mut c_char = std::ptr::null_mut();
        let mut out_err: *mut c_char = std::ptr::null_mut();
        let code = unsafe {
            plip_apple_vision_ocr(
                image_bytes.as_ptr(),
                image_bytes.len(),
                lang_ptr,
                &mut out_json,
                &mut out_err,
            )
        };
        if code == 0 && !out_json.is_null() {
            let text = unsafe { CStr::from_ptr(out_json) }
                .to_string_lossy()
                .into_owned();
            unsafe { plip_apple_vision_free_string(out_json) };
            if !out_err.is_null() {
                unsafe { plip_apple_vision_free_string(out_err) };
            }
            Ok(text)
        } else {
            let err = if !out_err.is_null() {
                let s = unsafe { CStr::from_ptr(out_err) }
                    .to_string_lossy()
                    .into_owned();
                unsafe { plip_apple_vision_free_string(out_err) };
                s
            } else {
                "Apple Vision OCR failed".to_string()
            };
            if !out_json.is_null() {
                unsafe { plip_apple_vision_free_string(out_json) };
            }
            Err(err)
        }
    }
}

#[tauri::command]
pub fn native_ocr_supported() -> bool {
    cfg!(any(target_os = "macos", target_os = "ios"))
}

#[tauri::command]
pub async fn ocr_image_native(
    image_base64: String,
    language: Option<String>,
) -> Result<String, String> {
    let clean = match image_base64.split_once(',') {
        Some((_, b64)) => b64,
        None => image_base64.as_str(),
    };
    if clean.is_empty() {
        return Err("empty_image".to_string());
    }
    #[cfg(any(target_os = "macos", target_os = "ios"))]
    {
        use base64::Engine;
        let image_bytes = base64::engine::general_purpose::STANDARD
            .decode(clean)
            .map_err(|e| format!("invalid_base64: {e}"))?;
        if image_bytes.is_empty() {
            return Err("empty_image".to_string());
        }
        tokio::task::spawn_blocking(move || apple::run_ocr(image_bytes, language))
            .await
            .map_err(|e| format!("ocr join error: {e}"))?
    }
    #[cfg(not(any(target_os = "macos", target_os = "ios")))]
    {
        let _ = (clean, language);
        Err("unsupported_platform".to_string())
    }
}
