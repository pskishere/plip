//! sherpa-onnx C API declarations for the offline recognizer.
//!
//! The TTS module already ships the sherpa-onnx runtime; the same library
//! exposes the offline recognizer, so both share one installation.
//!
//! The C structs are large and nested, and their exact layout matters: a
//! single wrong field offset would corrupt the configuration. The layouts
//! below are therefore described as raw byte buffers with explicit field
//! offsets (taken from `offsetof` on the upstream `c-api.h`), which keeps
//! the Rust side independent of the C compiler's padding rules.

#![allow(dead_code)]
use std::os::raw::{c_char, c_float, c_int, c_void};

/// `SherpaOnnxOfflineRecognizerConfig`
pub(super) const RECOGNIZER_CONFIG_SIZE: usize = 608;
pub(super) const RECOGNIZER_FEATURE_OFFSET: usize = 0;
pub(super) const RECOGNIZER_MODEL_OFFSET: usize = 8;
pub(super) const RECOGNIZER_DECODING_METHOD_OFFSET: usize = 528;
pub(super) const RECOGNIZER_MAX_ACTIVE_PATHS_OFFSET: usize = 536;
pub(super) const RECOGNIZER_HOTWORDS_FILE_OFFSET: usize = 544;
pub(super) const RECOGNIZER_HOTWORDS_SCORE_OFFSET: usize = 552;
pub(super) const RECOGNIZER_RULE_FSTS_OFFSET: usize = 560;
pub(super) const RECOGNIZER_RULE_FARS_OFFSET: usize = 568;
pub(super) const RECOGNIZER_BLANK_PENALTY_OFFSET: usize = 576;

/// `SherpaOnnxOfflineModelConfig`
pub(super) const MODEL_CONFIG_SIZE: usize = 504;
pub(super) const MODEL_SENSE_VOICE_OFFSET: usize = 152;
pub(super) const MODEL_TOKENS_OFFSET: usize = 96;
pub(super) const MODEL_NUM_THREADS_OFFSET: usize = 104;
pub(super) const MODEL_DEBUG_OFFSET: usize = 108;
pub(super) const MODEL_PROVIDER_OFFSET: usize = 112;
pub(super) const MODEL_TYPE_OFFSET: usize = 120;

/// `SherpaOnnxOfflineSenseVoiceModelConfig`
pub(super) const SENSE_VOICE_SIZE: usize = 24;
pub(super) const SENSE_VOICE_MODEL_OFFSET: usize = 0;
pub(super) const SENSE_VOICE_LANGUAGE_OFFSET: usize = 8;
pub(super) const SENSE_VOICE_USE_ITN_OFFSET: usize = 16;

/// `SherpaOnnxFeatureConfig`
pub(super) const FEATURE_SAMPLE_RATE_OFFSET: usize = 0;
pub(super) const FEATURE_DIM_OFFSET: usize = 4;

/// `SherpaOnnxOfflineRecognizerResult`
pub(super) const RESULT_TEXT_OFFSET: usize = 0;
pub(super) const RESULT_TIMESTAMPS_OFFSET: usize = 8;
pub(super) const RESULT_COUNT_OFFSET: usize = 16;

pub(super) type FnCreateOfflineRecognizer = unsafe extern "C" fn(*const c_void) -> *const c_void;
pub(super) type FnDestroyOfflineRecognizer = unsafe extern "C" fn(*const c_void);
pub(super) type FnCreateOfflineStream = unsafe extern "C" fn(*const c_void) -> *const c_void;
pub(super) type FnDestroyOfflineStream = unsafe extern "C" fn(*const c_void);
pub(super) type FnAcceptWaveformOffline =
    unsafe extern "C" fn(*const c_void, c_int, *const c_float, c_int);
pub(super) type FnDecodeOfflineStream = unsafe extern "C" fn(*const c_void, *const c_void);
pub(super) type FnGetOfflineStreamResult = unsafe extern "C" fn(*const c_void) -> *const c_void;
pub(super) type FnDestroyOfflineRecognizerResult = unsafe extern "C" fn(*const c_void);

/// Write a NUL-terminated C string pointer into a config buffer.
pub(super) fn write_c_string(buffer: &mut [u8], offset: usize, value: &str) {
    let bytes = value.as_bytes();
    let len = bytes.len().min(buffer.len().saturating_sub(offset + 1));
    buffer[offset..offset + len].copy_from_slice(&bytes[..len]);
    buffer[offset + len] = 0;
}

/// Write a pointer-sized integer into a config buffer.
pub(super) fn write_i32(buffer: &mut [u8], offset: usize, value: i32) {
    buffer[offset..offset + 4].copy_from_slice(&value.to_ne_bytes());
}

/// Write a float into a config buffer.
pub(super) fn write_f32(buffer: &mut [u8], offset: usize, value: f32) {
    buffer[offset..offset + 4].copy_from_slice(&value.to_ne_bytes());
}

/// Read a pointer-sized integer out of a result buffer.
pub(super) fn read_i32(buffer: &[u8], offset: usize) -> i32 {
    let mut bytes = [0u8; 4];
    bytes.copy_from_slice(&buffer[offset..offset + 4]);
    i32::from_ne_bytes(bytes)
}

/// Read a pointer out of a result buffer.
pub(super) fn read_ptr(buffer: &[u8], offset: usize) -> *mut c_void {
    let size = std::mem::size_of::<*mut c_void>();
    let mut bytes = [0u8; std::mem::size_of::<*mut c_void>()];
    let end = offset + size;
    bytes.copy_from_slice(&buffer[offset..end]);
    // SAFETY: the bytes come from a live C struct whose pointer fields stay
    // valid for as long as the result object lives.
    unsafe { std::ptr::read_unaligned(bytes.as_ptr() as *const *mut c_void) }
}

/// Read a C string out of a result buffer.
pub(super) fn read_c_string(buffer: &[u8], offset: usize) -> String {
    let pointer = read_ptr(buffer, offset) as *const c_char;
    if pointer.is_null() {
        return String::new();
    }
    // SAFETY: the pointer is a NUL-terminated C string owned by the result.
    unsafe { std::ffi::CStr::from_ptr(pointer) }
        .to_string_lossy()
        .into_owned()
}

/// Read the float timestamps out of a result buffer.
pub(super) fn read_timestamps(buffer: &[u8], offset: usize, count: usize) -> Vec<f32> {
    let pointer = read_ptr(buffer, offset) as *const c_float;
    if pointer.is_null() || count == 0 {
        return Vec::new();
    }
    // SAFETY: the pointer points to `count` floats owned by the result.
    unsafe { std::slice::from_raw_parts(pointer, count) }.to_vec()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn writes_strings_into_the_buffer() {
        let mut buffer = vec![0u8; 64];
        write_c_string(&mut buffer, 8, "model.onnx");
        assert_eq!(&buffer[8..18], b"model.onnx");
        // The string has to be NUL-terminated.
        assert_eq!(buffer[18], 0);
        assert_eq!(buffer[0], 0);
    }

    #[test]
    fn writes_numbers_into_the_buffer() {
        let mut buffer = vec![0u8; 32];
        write_i32(&mut buffer, 4, 16000);
        write_f32(&mut buffer, 8, 1.5);
        assert_eq!(read_i32(&buffer, 4), 16000);
        assert_eq!(f32::from_ne_bytes(buffer[8..12].try_into().unwrap()), 1.5);
    }
}
