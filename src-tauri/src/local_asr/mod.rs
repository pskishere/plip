//! Local speech recognition for videos that have no captions.
//!
//! Some YouTube videos carry no subtitles at all — the uploader never added
//! them and YouTube generated no automatic track either. The reader still
//! wants a transcript, so the audio is recognised on the machine with the
//! sherpa-onnx offline recognizer (SenseVoice), whose runtime the local TTS
//! installation already ships.
//!
//! Nothing leaves the device: the audio is decoded to PCM, recognised
//! locally and written into the book as regular chapters.

use serde::Serialize;
use std::ffi::CString;
use std::path::{Path, PathBuf};
use std::sync::{
    atomic::{AtomicBool, AtomicU64, Ordering},
    Arc, Mutex, OnceLock,
};
use tauri::{command, AppHandle, Emitter, Manager};

mod ffi;

use ffi::*;

/// The SenseVoice model handles Chinese, English, Japanese, Korean and
/// Cantonese, which covers what the shelf holds.
const MODEL_DIR_NAME: &str = "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17";
const MODEL_ARCHIVE_NAME: &str = "sense-voice.tar.bz2";

/// The recognizer works on 16 kHz mono audio.
const SAMPLE_RATE: i32 = 16_000;
const FEATURE_DIM: i32 = 80;

/// How much audio one recognition pass covers. A longer window would lose
/// the sentence boundaries, a shorter one would cut words in half.
const CHUNK_SECONDS: f64 = 30.0;

/// The overlap between two chunks, so a word at the boundary is still heard.
const OVERLAP_SECONDS: f64 = 1.0;

/// Unload the cached SenseVoice ONNX recognizer (~228 MB) after this much
/// idle time so consecutive transcriptions stay instant without holding RAM
/// indefinitely.
const RECOGNIZER_IDLE_UNLOAD_SECS: u64 = 120;

/// The level below which a passage counts as silence.
///
/// The recogniser makes up a word for a passage that holds no speech at
/// all, so the silent parts of a recording are left out.
const SILENCE_LEVEL: f32 = 0.002;

/// The size of `SherpaOnnxOfflineRecognizerResult` on the platforms we ship.
const RESULT_SIZE: usize = 128;

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct AsrCue {
    pub start: f64,
    pub end: f64,
    pub text: String,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct AsrTranscript {
    pub cues: Vec<AsrCue>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct AsrProgress {
    pub book_id: String,
    pub stage: String,
    pub progress: f64,
    pub message: String,
}

fn emit_progress(app: &AppHandle, book_id: &str, stage: &str, progress: f64, message: &str) {
    let _ = app.emit(
        "asr-progress",
        AsrProgress {
            book_id: book_id.to_owned(),
            stage: stage.to_owned(),
            progress,
            message: message.to_owned(),
        },
    );
}

/// Where the local voice models and runtime live.
fn base_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|dir| dir.join("local-tts"))
        .map_err(|error| format!("无法获取应用目录: {error}"))
}

fn model_dir(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(base_dir(app)?.join("models").join(MODEL_DIR_NAME))
}

fn model_file(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(model_dir(app)?.join("model.int8.onnx"))
}

/// The vocabulary that belongs to the recognition model.
fn tokens_file(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(model_dir(app)?.join("tokens.txt"))
}

fn runtime_library(app: &AppHandle) -> Result<PathBuf, String> {
    let base = base_dir(app)?;
    #[cfg(target_os = "macos")]
    {
        Ok(base.join("runtime/lib/libsherpa-onnx-c-api.dylib"))
    }
    #[cfg(target_os = "windows")]
    {
        Ok(base.join("runtime/lib/sherpa-onnx-c-api.dll"))
    }
    #[cfg(target_os = "android")]
    {
        let _ = base;
        Ok(PathBuf::from("libsherpa-onnx-c-api.so"))
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "android")))]
    {
        let _ = base;
        Err("当前平台暂不支持本地转写。".into())
    }
}

/// Write a line to the app's log file, so a background job can be followed
/// without watching the terminal.
pub(crate) fn trace(app: &AppHandle, line: &str) {
    if let Ok(dir) = app.path().app_data_dir() {
        let path = dir.join("plip-trace.log");
        if let Ok(mut file) = std::fs::OpenOptions::new().create(true).append(true).open(&path) {
            use std::io::Write;
            let _ = writeln!(file, "{line}");
        }
    }
}

/// Whether the recognition model is already installed.
#[command]
pub async fn asr_model_ready(app: AppHandle) -> Result<bool, String> {
    let model = model_file(&app)?;
    Ok(model.is_file() && model.metadata().map(|meta| meta.len() > 0).unwrap_or(false))
}

/// Download the recognition model, so a video without captions can still be
/// transcribed on the device.
#[command]
pub async fn asr_install_model(app: AppHandle) -> Result<bool, String> {
    let model = model_file(&app)?;
    if model.is_file() && model.metadata().map(|meta| meta.len() > 0).unwrap_or(false) {
        return Ok(true);
    }
    let models_root = base_dir(&app)?.join("models");
    std::fs::create_dir_all(&models_root).map_err(|error| error.to_string())?;
    let archive = models_root.join(MODEL_ARCHIVE_NAME);

    emit_progress(&app, "", "model", 0.02, "正在下载离线识别模型…");
    let spec = crate::download_progress::DownloadSpec::new("离线识别模型", "model", 0.02, 0.85);
    crate::model_download::download_verified_asset(
        &app,
        &crate::model_download::ASSET_SENSE_VOICE_INT8,
        &archive,
        &spec,
        |frac, message| emit_progress(&app, "", "model", frac as f64, message),
    )
    .await?;

    emit_progress(&app, "", "model", 0.9, "正在解压离线识别模型…");
    local_asr_state().remove();
    let archive_for_unpack = archive.clone();
    let models_root_for_unpack = models_root.clone();
    tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
        extract_tar_bz2(&archive_for_unpack, &models_root_for_unpack)?;
        let _ = std::fs::remove_file(&archive_for_unpack);
        Ok(())
    })
    .await
    .map_err(|error| error.to_string())??;

    if !model.is_file() {
        return Err("离线识别模型安装失败。".into());
    }
    emit_progress(&app, "", "model", 1.0, "离线识别模型已就绪");
    Ok(true)
}

/// Unpack a .tar.bz2 archive into the given directory.
fn extract_tar_bz2(archive: &Path, dest: &Path) -> Result<(), String> {
    let file = std::fs::File::open(archive).map_err(|error| error.to_string())?;
    let decoder = bzip2::read::MultiBzDecoder::new(file);
    let mut tar = tar::Archive::new(decoder);
    tar.unpack(dest).map_err(|error: std::io::Error| error.to_string())
}

/// Audio decoding backend used to feed 16 kHz mono PCM into SenseVoice.
///
/// Standard desktop builds bundle `ffmpeg` (supporting WebM/MKV/OGG as well as MP4/MP3/WAV).
/// Mac App Store builds omit third-party sidecars and decode directly in-process via
/// Apple's native AVFoundation (`MacAudioDecode.swift`).
enum AudioDecoder {
    #[cfg(not(feature = "app-store"))]
    Ffmpeg(PathBuf),
    #[cfg(target_os = "macos")]
    MacosNative { mime: &'static str },
    #[cfg(all(feature = "app-store", not(target_os = "macos")))]
    #[allow(dead_code)]
    Unsupported,
}

#[cfg(target_os = "macos")]
fn macos_audio_duration(path: &Path, mime: &str) -> Option<f64> {
    use std::os::unix::ffi::OsStrExt;
    extern "C" {
        fn plip_macos_audio_duration(
            path: *const std::ffi::c_char,
            mime: *const std::ffi::c_char,
        ) -> f64;
    }
    let c_path = CString::new(path.as_os_str().as_bytes()).ok()?;
    let c_mime = CString::new(mime).ok()?;
    let seconds = unsafe { plip_macos_audio_duration(c_path.as_ptr(), c_mime.as_ptr()) };
    (seconds.is_finite() && seconds > 0.0).then_some(seconds)
}

#[cfg(target_os = "macos")]
fn spawn_macos_pcm_decoder(
    path: PathBuf,
    mime: &'static str,
    sample_rate: i32,
) -> Result<(std::fs::File, std::thread::JoinHandle<i32>), String> {
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::io::{AsRawFd, FromRawFd};

    extern "C" {
        fn plip_macos_decode_pcm16_to_fd(
            path: *const std::ffi::c_char,
            mime: *const std::ffi::c_char,
            sample_rate: i32,
            out_fd: i32,
        ) -> i32;
    }

    let c_path = CString::new(path.as_os_str().as_bytes())
        .map_err(|_| "媒体文件路径无效。".to_owned())?;
    let c_mime = CString::new(mime).map_err(|_| "媒体类型无效。".to_owned())?;

    let mut fds = [0i32; 2];
    if unsafe { libc::pipe(fds.as_mut_ptr()) } != 0 {
        return Err("无法创建音频解码管道。".to_owned());
    }
    unsafe {
        libc::fcntl(fds[1], libc::F_SETNOSIGPIPE, 1);
    }
    let read_file = unsafe { std::fs::File::from_raw_fd(fds[0]) };
    let write_file = unsafe { std::fs::File::from_raw_fd(fds[1]) };

    let handle = std::thread::spawn(move || {
        let code = unsafe {
            plip_macos_decode_pcm16_to_fd(
                c_path.as_ptr(),
                c_mime.as_ptr(),
                sample_rate,
                write_file.as_raw_fd(),
            )
        };
        drop(write_file);
        code
    });
    Ok((read_file, handle))
}

fn select_audio_decoder(app: &AppHandle, book_id: &str) -> Result<AudioDecoder, String> {
    #[cfg(not(feature = "app-store"))]
    if let Some(ffmpeg) = crate::youtube::sidecar_path(app, &["ffmpeg", "ffmpeg.exe"]) {
        let _ = book_id;
        return Ok(AudioDecoder::Ffmpeg(PathBuf::from(ffmpeg)));
    }
    #[cfg(target_os = "macos")]
    {
        let mime = crate::media_archive::playback_file(app, book_id)
            .map(|file| file.mime)
            .unwrap_or("application/octet-stream");
        Ok(AudioDecoder::MacosNative { mime })
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, book_id);
        if cfg!(any(target_os = "android", target_os = "ios")) {
            Err("当前平台不支持从视频提取音轨，请改用字幕导入。".to_owned())
        } else {
            Err("未找到音频解码组件，无法提取音轨。".to_owned())
        }
    }
}

struct AudioChunk {
    start_sample: u64,
    samples: Vec<f32>,
}

/// Stream 16-bit little-endian mono PCM samples from `reader` into bounded
/// overlapping `f32` chunks, stopping promptly if `should_continue` turns false
/// or `on_chunk` signals that the receiver dropped.
#[cfg_attr(all(feature = "app-store", not(target_os = "macos")), allow(dead_code))]
fn stream_pcm_chunks<R: std::io::Read>(
    reader: R,
    chunk_samples: usize,
    overlap_samples: usize,
    should_continue: impl Fn() -> bool,
    mut on_chunk: impl FnMut(AudioChunk) -> bool,
) -> Result<(u64, bool), std::io::Error> {
    use std::io::Read;

    let chunk_samples = chunk_samples.max(1);
    let overlap_samples = overlap_samples.min(chunk_samples.saturating_sub(1));
    let step_samples = chunk_samples.saturating_sub(overlap_samples).max(1);

    let mut reader = std::io::BufReader::with_capacity(64 * 1024, reader);
    let mut raw = [0u8; 64 * 1024];
    let mut pending_byte: Option<u8> = None;
    let mut buf: Vec<f32> = Vec::with_capacity(chunk_samples + 32_768);
    let mut total_samples: u64 = 0;
    let mut chunk_start_sample: u64 = 0;
    let mut sent_any = false;
    let mut stopped_early = false;

    loop {
        if !should_continue() {
            stopped_early = true;
            break;
        }
        let n = reader.read(&mut raw)?;
        if n == 0 {
            break;
        }
        let mut i = 0usize;
        if let Some(lo) = pending_byte.take() {
            let value = i16::from_le_bytes([lo, raw[0]]);
            buf.push(value as f32 / 32768.0);
            total_samples += 1;
            i = 1;
        }
        while i + 1 < n {
            let value = i16::from_le_bytes([raw[i], raw[i + 1]]);
            buf.push(value as f32 / 32768.0);
            total_samples += 1;
            i += 2;
        }
        if i < n {
            pending_byte = Some(raw[i]);
        }

        while buf.len() >= chunk_samples {
            if !should_continue() {
                stopped_early = true;
                break;
            }
            let mut next_buf = Vec::with_capacity(chunk_samples);
            next_buf.extend_from_slice(&buf[step_samples..]);
            buf.truncate(chunk_samples);
            let samples = std::mem::replace(&mut buf, next_buf);
            let accepted = on_chunk(AudioChunk {
                start_sample: chunk_start_sample,
                samples,
            });
            sent_any = true;
            chunk_start_sample += step_samples as u64;
            if !accepted {
                stopped_early = true;
                break;
            }
        }
        if stopped_early {
            break;
        }
    }

    if !stopped_early
        && ((!sent_any && !buf.is_empty()) || (sent_any && buf.len() > overlap_samples))
        && !on_chunk(AudioChunk {
            start_sample: chunk_start_sample,
            samples: buf,
        })
    {
        stopped_early = true;
    }
    Ok((total_samples, stopped_early))
}

fn optimal_asr_threads() -> i32 {
    std::thread::available_parallelism()
        .map(|n| (n.get() / 2).clamp(2, 6) as i32)
        .unwrap_or(4)
}

/// How long the media is, as far as the decoder can tell.
///
/// The answer is only used to report the progress, so a missing length is
/// not an error.
#[cfg(any(not(feature = "app-store"), test))]
fn parse_ffmpeg_duration(report: &str) -> Option<f64> {
    let line = report.lines().find(|line| line.contains("Duration:"))?;
    let stamp = line.split("Duration:").nth(1)?.trim();
    let stamp = stamp.split(',').next()?.trim();
    let mut seconds = 0.0;
    let mut parts = 0usize;
    for part in stamp.split(':') {
        let value = part.parse::<f64>().ok()?;
        if !value.is_finite() || value < 0.0 {
            return None;
        }
        seconds = seconds * 60.0 + value;
        parts += 1;
    }
    (parts > 0).then_some(seconds)
}

#[cfg(not(feature = "app-store"))]
fn media_duration(ffmpeg: &Path, media: &Path) -> Option<f64> {
    let mut cmd = std::process::Command::new(ffmpeg);
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    let output = cmd.arg("-i").arg(media).output().ok()?;
    let report = String::from_utf8_lossy(&output.stderr);
    parse_ffmpeg_duration(&report)
}

/// Load the sherpa-onnx runtime.
///
/// The runtime needs the ONNX Runtime that sits next to it; the shared
/// loader takes care of that, so the runtime is not bound to an older
/// copy from the system directory.
fn load_runtime_library(path: &Path) -> Result<libloading::Library, String> {
    let dir = path
        .parent()
        .ok_or_else(|| "还没下载离线语音，请先下载".to_owned())?;
    crate::sherpa_runtime::load(dir)
}

/// The loaded sherpa-onnx symbols plus the strings the configuration points at.
struct Recognizer {
    // The library has to outlive the function pointers taken from it.
    _library: libloading::Library,
    create: FnCreateOfflineRecognizer,
    destroy: FnDestroyOfflineRecognizer,
    create_stream: FnCreateOfflineStream,
    destroy_stream: FnDestroyOfflineStream,
    accept_waveform: FnAcceptWaveformOffline,
    decode: FnDecodeOfflineStream,
    get_result: FnGetOfflineStreamResult,
    destroy_result: FnDestroyOfflineRecognizerResult,
    /// The C strings the configuration points at; they have to stay alive
    /// for as long as the recognizer exists.
    _model: CString,
    _tokens: CString,
    _language: CString,
    _provider: CString,
    _model_type: CString,
    _decoding: CString,
}

impl Recognizer {
    fn load(app: &AppHandle) -> Result<Self, String> {
        // SAFETY: the sherpa-onnx C API is a stable, documented interface.
        unsafe {
            let library = load_runtime_library(&runtime_library(app)?)?;
            let create: FnCreateOfflineRecognizer = library
                .get(b"SherpaOnnxCreateOfflineRecognizer\0")
                .map(|symbol| *symbol)
                .map_err(|error| format!("运行库缺少识别器接口: {error}"))?;
            let destroy: FnDestroyOfflineRecognizer = library
                .get(b"SherpaOnnxDestroyOfflineRecognizer\0")
                .map(|symbol| *symbol)
                .map_err(|error| format!("运行库缺少识别器接口: {error}"))?;
            let create_stream: FnCreateOfflineStream = library
                .get(b"SherpaOnnxCreateOfflineStream\0")
                .map(|symbol| *symbol)
                .map_err(|error| format!("运行库缺少识别器接口: {error}"))?;
            let destroy_stream: FnDestroyOfflineStream = library
                .get(b"SherpaOnnxDestroyOfflineStream\0")
                .map(|symbol| *symbol)
                .map_err(|error| format!("运行库缺少识别器接口: {error}"))?;
            let accept_waveform: FnAcceptWaveformOffline = library
                .get(b"SherpaOnnxAcceptWaveformOffline\0")
                .map(|symbol| *symbol)
                .map_err(|error| format!("运行库缺少识别器接口: {error}"))?;
            let decode: FnDecodeOfflineStream = library
                .get(b"SherpaOnnxDecodeOfflineStream\0")
                .map(|symbol| *symbol)
                .map_err(|error| format!("运行库缺少识别器接口: {error}"))?;
            let get_result: FnGetOfflineStreamResult = library
                .get(b"SherpaOnnxGetOfflineStreamResult\0")
                .map(|symbol| *symbol)
                .map_err(|error| format!("运行库缺少识别器接口: {error}"))?;
            let destroy_result: FnDestroyOfflineRecognizerResult = library
                .get(b"SherpaOnnxDestroyOfflineRecognizerResult\0")
                .map(|symbol| *symbol)
                .map_err(|error| format!("运行库缺少识别器接口: {error}"))?;

            let model = CString::new(model_file(app)?.to_string_lossy().into_owned())
                .map_err(|error| error.to_string())?;
            // SenseVoice needs the vocabulary next to the model.
            let tokens = CString::new(tokens_file(app)?.to_string_lossy().into_owned())
                .map_err(|error| error.to_string())?;
            let language = CString::new("auto").map_err(|error| error.to_string())?;
            let provider = CString::new("cpu").map_err(|error| error.to_string())?;
            let model_type = CString::new("sense_voice").map_err(|error| error.to_string())?;
            let decoding = CString::new("greedy_search").map_err(|error| error.to_string())?;

            Ok(Recognizer {
                _library: library,
                create,
                destroy,
                create_stream,
                destroy_stream,
                accept_waveform,
                decode,
                get_result,
                destroy_result,
                _model: model,
                _tokens: tokens,
                _language: language,
                _provider: provider,
                _model_type: model_type,
                _decoding: decoding,
            })
        }
    }

    /// Build the recognizer configuration for the SenseVoice model.
    fn config(&self) -> Vec<u8> {
        let mut config = vec![0u8; RECOGNIZER_CONFIG_SIZE];

        write_i32(
            &mut config,
            RECOGNIZER_FEATURE_OFFSET + FEATURE_SAMPLE_RATE_OFFSET,
            SAMPLE_RATE,
        );
        write_i32(
            &mut config,
            RECOGNIZER_FEATURE_OFFSET + FEATURE_DIM_OFFSET,
            FEATURE_DIM,
        );

        let model_base = RECOGNIZER_MODEL_OFFSET;
        let sense_base = model_base + MODEL_SENSE_VOICE_OFFSET;

        patch_pointer(
            &mut config,
            sense_base + SENSE_VOICE_MODEL_OFFSET,
            self._model.as_ptr(),
        );
        patch_pointer(
            &mut config,
            sense_base + SENSE_VOICE_LANGUAGE_OFFSET,
            self._language.as_ptr(),
        );
        write_i32(&mut config, sense_base + SENSE_VOICE_USE_ITN_OFFSET, 1);

        write_i32(
            &mut config,
            model_base + MODEL_NUM_THREADS_OFFSET,
            optimal_asr_threads(),
        );
        write_i32(&mut config, model_base + MODEL_DEBUG_OFFSET, 0);
        patch_pointer(
            &mut config,
            model_base + MODEL_TOKENS_OFFSET,
            self._tokens.as_ptr(),
        );
        patch_pointer(
            &mut config,
            model_base + MODEL_PROVIDER_OFFSET,
            self._provider.as_ptr(),
        );
        patch_pointer(
            &mut config,
            model_base + MODEL_TYPE_OFFSET,
            self._model_type.as_ptr(),
        );

        patch_pointer(
            &mut config,
            RECOGNIZER_DECODING_METHOD_OFFSET,
            self._decoding.as_ptr(),
        );
        write_i32(&mut config, RECOGNIZER_MAX_ACTIVE_PATHS_OFFSET, 4);

        config
    }
}

/// Overwrite a pointer field with an actual address.
fn patch_pointer(buffer: &mut [u8], offset: usize, pointer: *const std::os::raw::c_char) {
    let bytes = (pointer as usize).to_ne_bytes();
    buffer[offset..offset + bytes.len()].copy_from_slice(&bytes);
}

fn asr_generations() -> &'static Mutex<std::collections::HashMap<String, u64>> {
    static GENS: OnceLock<Mutex<std::collections::HashMap<String, u64>>> = OnceLock::new();
    GENS.get_or_init(|| Mutex::new(std::collections::HashMap::new()))
}

fn current_asr_generation(book_id: &str) -> u64 {
    asr_generations()
        .lock()
        .ok()
        .and_then(|map| map.get(book_id).copied())
        .unwrap_or(0)
}

fn bump_asr_generation(book_id: &str) -> u64 {
    if let Ok(mut map) = asr_generations().lock() {
        let entry = map.entry(book_id.to_owned()).or_insert(0);
        *entry = entry.wrapping_add(1);
        *entry
    } else {
        0
    }
}

/// Cancel an in-flight local SenseVoice transcription for `book_id`.
#[tauri::command]
pub fn asr_cancel_transcribe(book_id: String) {
    bump_asr_generation(&book_id);
}

/// Where the recogniser is, counted over the whole recording.
///
/// A long video is decoded in ten-minute pieces, and each piece is about
/// twenty chunks. A bare fraction, whether "7 / 21" or "35:12 / 1:06:00",
/// starts over or reads as a counter, so the tray looks stuck on the same
/// work. The words name the two times: how far this pass has reached, and
/// how long the whole recording is. The reached time only moves forward.
/// The tray cuts the tail of a long line, so the reached time comes first.
fn recognition_message(position: f64, duration: Option<f64>) -> String {
    let known = duration.filter(|total| *total > 0.0);
    let at = format_clock(match known {
        Some(total) => position.min(total),
        None => position,
    });
    match known {
        Some(total) if position < 1.0 => format!("正在识别 · 共 {}…", format_clock(total)),
        Some(total) => format!("正在识别 · 已到 {at} / 共 {}…", format_clock(total)),
        None if position < 1.0 => "正在识别语音…".to_owned(),
        None => format!("正在识别 · 已到 {at}…"),
    }
}

fn format_clock(seconds: f64) -> String {
    let total = seconds.max(0.0).round() as u64;
    let hours = total / 3600;
    let minutes = (total % 3600) / 60;
    let secs = total % 60;
    if hours > 0 {
        format!("{hours}:{minutes:02}:{secs:02}")
    } else {
        format!("{minutes}:{secs:02}")
    }
}

/// Cached sherpa-onnx SenseVoice recognizer session (~228 MB) plus the dynamic
/// library and C strings backing it. Dropped via `Drop::drop` before `_library`
/// unloads.
struct CachedRecognizer {
    raw: *const std::os::raw::c_void,
    recognizer: Recognizer,
    model_path: PathBuf,
}

// SAFETY: `CachedRecognizer` is always accessed exclusively under a `Mutex`,
// and sherpa-onnx offline recognizer handles are safe to transfer across
// threads when serialized.
unsafe impl Send for CachedRecognizer {}

impl CachedRecognizer {
    fn load(app: &AppHandle, model_path: PathBuf) -> Result<Self, String> {
        let recognizer = Recognizer::load(app)?;
        let config = recognizer.config();
        // SAFETY: `config` was built from `recognizer`'s live CString pointers.
        let raw = unsafe { (recognizer.create)(config.as_ptr() as *const std::os::raw::c_void) };
        if raw.is_null() {
            return Err("无法创建离线识别器。".into());
        }
        Ok(Self {
            raw,
            recognizer,
            model_path,
        })
    }
}

impl Drop for CachedRecognizer {
    fn drop(&mut self) {
        if !self.raw.is_null() {
            // SAFETY: `raw` was created by `self.recognizer.create` and is
            // destroyed once while `self.recognizer._library` is still loaded.
            unsafe { (self.recognizer.destroy)(self.raw) };
            self.raw = std::ptr::null();
        }
    }
}

/// Keeps the loaded SenseVoice ONNX recognizer warm across consecutive video
/// transcriptions and unloads it on a blocking thread after 120s of inactivity.
pub struct LocalAsrState {
    recognizer: Arc<Mutex<Option<CachedRecognizer>>>,
    idle_generation: Arc<AtomicU64>,
    idle_timer: Mutex<Option<tauri::async_runtime::JoinHandle<()>>>,
}

impl Default for LocalAsrState {
    fn default() -> Self {
        Self {
            recognizer: Arc::new(Mutex::new(None)),
            idle_generation: Arc::new(AtomicU64::new(0)),
            idle_timer: Mutex::new(None),
        }
    }
}

impl LocalAsrState {
    fn cancel_idle_unload(&self) {
        self.idle_generation.fetch_add(1, Ordering::AcqRel);
        if let Ok(mut slot) = self.idle_timer.lock() {
            if let Some(handle) = slot.take() {
                handle.abort();
            }
        }
    }

    fn schedule_idle_unload(&self) {
        let gen = self
            .idle_generation
            .fetch_add(1, Ordering::AcqRel)
            .wrapping_add(1);
        let idle_gen = Arc::clone(&self.idle_generation);
        let recognizer = Arc::clone(&self.recognizer);
        let handle = tauri::async_runtime::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_secs(RECOGNIZER_IDLE_UNLOAD_SECS)).await;
            if idle_gen.load(Ordering::Acquire) != gen {
                return;
            }
            let taken = match recognizer.try_lock() {
                Ok(mut guard) => {
                    if idle_gen.load(Ordering::Acquire) == gen {
                        guard.take()
                    } else {
                        None
                    }
                }
                Err(_) => None,
            };
            if let Some(loaded) = taken {
                let _ = tauri::async_runtime::spawn_blocking(move || {
                    drop(loaded);
                })
                .await;
            }
        });
        if let Ok(mut slot) = self.idle_timer.lock() {
            if let Some(prev) = slot.replace(handle) {
                prev.abort();
            }
        }
    }

    #[allow(dead_code)]
    pub fn shutdown(&self) {
        self.cancel_idle_unload();
        if let Ok(mut guard) = self.recognizer.lock() {
            *guard = None;
        }
    }

    pub fn remove(&self) {
        self.shutdown();
    }
}

fn local_asr_state() -> &'static LocalAsrState {
    static STATE: OnceLock<LocalAsrState> = OnceLock::new();
    STATE.get_or_init(LocalAsrState::default)
}

/// Recognise one streamed audio chunk using a live cached recognizer.
fn recognize_chunk(
    cached: &CachedRecognizer,
    chunk: &AudioChunk,
) -> Result<Vec<AsrCue>, String> {
    let slice = chunk.samples.as_slice();
    if slice.is_empty() {
        return Ok(Vec::new());
    }
    // A passage without any speech is left out: the recogniser would make up a
    // word for it.
    let level = slice.iter().map(|value| value * value).sum::<f32>() / slice.len() as f32;
    if level.sqrt() < SILENCE_LEVEL {
        return Ok(Vec::new());
    }

    let recognizer = &cached.recognizer;
    let raw_handle = cached.raw;
    let chunk_start = chunk.start_sample as f64 / SAMPLE_RATE as f64;
    let chunk_end = (chunk.start_sample + slice.len() as u64) as f64 / SAMPLE_RATE as f64;

    // SAFETY: the cached recognizer is held exclusively under a Mutex on a
    // single thread, and the C API allows one stream at a time per recognizer.
    unsafe {
        let stream = (recognizer.create_stream)(raw_handle);
        if stream.is_null() {
            return Err("无法创建识别流。".into());
        }
        (recognizer.accept_waveform)(stream, SAMPLE_RATE, slice.as_ptr(), slice.len() as i32);
        (recognizer.decode)(raw_handle, stream);
        let result = (recognizer.get_result)(stream);
        let mut cues = Vec::new();
        if !result.is_null() {
            let bytes = std::slice::from_raw_parts(result as *const u8, RESULT_SIZE);
            let text = read_c_string(bytes, RESULT_TEXT_OFFSET);
            if !text.trim().is_empty() {
                let cleaned = clean_asr_text(&text);
                // A passage that only produced punctuation holds no words, so
                // it is left out as well.
                let sentences = if cleaned.chars().any(|ch| ch.is_alphanumeric()) {
                    split_into_sentences(&cleaned)
                } else {
                    Vec::new()
                };
                // The sentences share the chunk's time range; each one gets an
                // equal share of it.
                let span = (chunk_end - chunk_start) / sentences.len().max(1) as f64;
                for (index, sentence) in sentences.into_iter().enumerate() {
                    if sentence.trim().is_empty() {
                        continue;
                    }
                    cues.push(AsrCue {
                        start: round3(chunk_start + span * index as f64),
                        end: round3(chunk_start + span * (index + 1) as f64),
                        text: sentence,
                    });
                }
            }
            (recognizer.destroy_result)(result);
        }
        (recognizer.destroy_stream)(stream);
        Ok(cues)
    }
}

/// Split a recognised paragraph into the short sentences the reader shows.
///
/// The recogniser returns a whole paragraph per chunk; the reader works with
/// one sentence at a time, so the paragraph is cut at the punctuation and
/// the sentences share the chunk's time range.
fn split_into_sentences(text: &str) -> Vec<String> {
    let mut sentences = Vec::new();
    let mut current = String::new();
    let chars: Vec<char> = text.chars().collect();
    for (index, ch) in chars.iter().enumerate() {
        current.push(*ch);
        let chinese_break = matches!(ch, '。' | '？' | '！' | '；' | '\n' | '?' | '!');
        // The recogniser often leaves out the full stop and separates the
        // clauses with commas, so a comma is a sentence boundary as well.
        let comma_break = *ch == ',' || *ch == '，';
        // An English full stop only ends a sentence when a space follows, so
        // decimals and abbreviations stay in one piece.
        let english_break = *ch == '.'
            && chars
                .get(index + 1)
                .map(|next| next.is_whitespace())
                .unwrap_or(false);
        if chinese_break || comma_break || english_break {
            let trimmed = current.trim();
            if !trimmed.is_empty() {
                sentences.push(trimmed.to_owned());
            }
            current.clear();
        }
    }
    let rest = current.trim();
    if !rest.is_empty() {
        sentences.push(rest.to_owned());
    }
    sentences
}

/// SenseVoice wraps its output in language markers.
fn clean_asr_text(text: &str) -> String {
    let mut cleaned = text.to_owned();
    for marker in [
        "<|zh|>", "<|en|>", "<|ja|>", "<|ko|>", "<|yue|>", "<|nospeech|>", "<|woitn|>",
    ] {
        cleaned = cleaned.replace(marker, "");
    }
    // The model appends the language tag at the end of the text.
    if let Some(index) = cleaned.rfind("<|") {
        cleaned.truncate(index);
    }
    cleaned.trim().to_owned()
}

fn round3(value: f64) -> f64 {
    (value * 1000.0).round() / 1000.0
}

/// Transcribe a downloaded video and return its sentences.
#[command]
pub async fn asr_transcribe_media(app: AppHandle, book_id: String) -> Result<AsrTranscript, String> {
    if !crate::book_id::valid_book_id(&book_id) {
        return Err("无效的书籍标识。".into());
    }
    trace(&app, &format!("asr_transcribe_media {book_id}"));
    eprintln!("[plip] transcribing {book_id} locally");
    let media = crate::media_archive::root_for(&app)?.join(format!("{book_id}.bin"));
    if !media.is_file() {
        return Err("本地没有视频文件，无法转写。".into());
    }
    let model_path = model_file(&app)?;
    if !model_path.is_file() {
        return Err("离线识别模型尚未安装。".into());
    }

    emit_progress(&app, &book_id, "audio", 0.05, "正在提取音轨…");
    let decoder = select_audio_decoder(&app, &book_id)?;
    let asr_gen = current_asr_generation(&book_id);
    let state = local_asr_state();
    state.cancel_idle_unload();
    let recognizer_slot = Arc::clone(&state.recognizer);

    // Stream decoded 16 kHz mono PCM into a bounded channel (depth 2) so audio
    // decoding overlaps with both model loading and ONNX inference while
    // keeping peak audio RAM under ~6 MB.
    let run_result = tauri::async_runtime::spawn_blocking({
        let app = app.clone();
        let book_id = book_id.clone();
        move || -> Result<(Vec<AsrCue>, usize), String> {
            let duration = match &decoder {
                #[cfg(not(feature = "app-store"))]
                AudioDecoder::Ffmpeg(ffmpeg) => media_duration(ffmpeg, &media),
                #[cfg(target_os = "macos")]
                AudioDecoder::MacosNative { mime } => macos_audio_duration(&media, mime),
                #[cfg(all(feature = "app-store", not(target_os = "macos")))]
                AudioDecoder::Unsupported => None,
            };

            let (tx, rx) = std::sync::mpsc::sync_channel::<AudioChunk>(2);
            let stop_flag = Arc::new(AtomicBool::new(false));
            let stop_flag_prod = Arc::clone(&stop_flag);
            let book_id_prod = book_id.clone();
            let chunk_samples = (CHUNK_SECONDS * SAMPLE_RATE as f64) as usize;
            let overlap_samples = (OVERLAP_SECONDS * SAMPLE_RATE as f64) as usize;

            let producer: std::thread::JoinHandle<Result<u64, String>> = match decoder {
                #[cfg(all(feature = "app-store", not(target_os = "macos")))]
                AudioDecoder::Unsupported => {
                    let _ = (
                        tx,
                        stop_flag_prod,
                        book_id_prod,
                        chunk_samples,
                        overlap_samples,
                    );
                    std::thread::spawn(|| {
                        Err("当前平台不支持从视频提取音轨，请改用字幕导入。".to_owned())
                    })
                }
                #[cfg(not(feature = "app-store"))]
                AudioDecoder::Ffmpeg(ffmpeg) => {
                    use std::process::{Command, Stdio};
                    let mut cmd = Command::new(&ffmpeg);
                    #[cfg(target_os = "windows")]
                    {
                        use std::os::windows::process::CommandExt;
                        cmd.creation_flags(0x08000000);
                    }
                    let mut child = cmd
                        .args(["-y", "-v", "error", "-i"])
                        .arg(&media)
                        .args([
                            "-vn",
                            "-ac",
                            "1",
                            "-ar",
                            &SAMPLE_RATE.to_string(),
                            "-f",
                            "s16le",
                            "pipe:1",
                        ])
                        .stdin(Stdio::null())
                        .stdout(Stdio::piped())
                        .stderr(Stdio::null())
                        .spawn()
                        .map_err(|error| format!("无法提取音轨: {error}"))?;
                    let stdout = child
                        .stdout
                        .take()
                        .ok_or_else(|| "无法读取音频解码输出。".to_owned())?;
                    std::thread::spawn(move || -> Result<u64, String> {
                        let stream_res = stream_pcm_chunks(
                            stdout,
                            chunk_samples,
                            overlap_samples,
                            || {
                                !stop_flag_prod.load(Ordering::Acquire)
                                    && current_asr_generation(&book_id_prod) == asr_gen
                            },
                            |chunk| tx.send(chunk).is_ok(),
                        );
                        drop(tx);
                        let cancelled = stop_flag_prod.load(Ordering::Acquire)
                            || current_asr_generation(&book_id_prod) != asr_gen;
                        match stream_res {
                            Ok((total, stopped_early)) => {
                                if stopped_early || cancelled {
                                    let _ = child.kill();
                                    let _ = child.wait();
                                    return Ok(total);
                                }
                                let status = child
                                    .wait()
                                    .map_err(|error| format!("无法提取音轨: {error}"))?;
                                if !status.success() {
                                    return Err("无法提取音轨：视频可能没有音频。".into());
                                }
                                Ok(total)
                            }
                            Err(error) => {
                                let _ = child.kill();
                                let _ = child.wait();
                                if cancelled {
                                    Ok(0)
                                } else {
                                    Err(format!("无法提取音轨: {error}"))
                                }
                            }
                        }
                    })
                }
                #[cfg(target_os = "macos")]
                AudioDecoder::MacosNative { mime } => {
                    let (read_pipe, decode_handle) =
                        spawn_macos_pcm_decoder(media.clone(), mime, SAMPLE_RATE)?;
                    std::thread::spawn(move || -> Result<u64, String> {
                        let stream_res = stream_pcm_chunks(
                            read_pipe,
                            chunk_samples,
                            overlap_samples,
                            || {
                                !stop_flag_prod.load(Ordering::Acquire)
                                    && current_asr_generation(&book_id_prod) == asr_gen
                            },
                            |chunk| tx.send(chunk).is_ok(),
                        );
                        drop(tx);
                        let cancelled = stop_flag_prod.load(Ordering::Acquire)
                            || current_asr_generation(&book_id_prod) != asr_gen;
                        let decode_code = decode_handle.join().unwrap_or(2);
                        match stream_res {
                            Ok((total, stopped_early)) => {
                                if stopped_early || cancelled {
                                    return Ok(total);
                                }
                                match decode_code {
                                    0 => Ok(total),
                                    1 => Err("无法提取音轨：视频可能没有音频。".into()),
                                    _ => Err("无法解码该音视频格式（macOS 原生解码支持 MP4/MOV/M4A/MP3/WAV/FLAC）。".into()),
                                }
                            }
                            Err(error) => {
                                if cancelled {
                                    Ok(0)
                                } else {
                                    Err(format!("无法提取音轨: {error}"))
                                }
                            }
                        }
                    })
                }
            };

            let consumer_result = (|| -> Result<(Vec<AsrCue>, usize), String> {
                if current_asr_generation(&book_id) != asr_gen {
                    return Err("语音识别已取消".into());
                }
                let mut guard = recognizer_slot
                    .lock()
                    .map_err(|_| "离线识别器状态异常。".to_owned())?;
                if guard
                    .as_ref()
                    .is_some_and(|cached| cached.model_path != model_path)
                {
                    *guard = None;
                }
                if guard.is_none() {
                    *guard = Some(CachedRecognizer::load(&app, model_path)?);
                }
                let cached = guard
                    .as_ref()
                    .ok_or_else(|| "无法创建离线识别器。".to_owned())?;

                emit_progress(
                    &app,
                    &book_id,
                    "recognizing",
                    0.0,
                    &recognition_message(0.0, duration),
                );

                let mut cues: Vec<AsrCue> = Vec::new();
                let mut chunk_count = 0usize;
                for chunk in rx.iter() {
                    if current_asr_generation(&book_id) != asr_gen {
                        return Err("语音识别已取消".into());
                    }
                    let chunk_end =
                        (chunk.start_sample + chunk.samples.len() as u64) as f64 / SAMPLE_RATE as f64;
                    let part = recognize_chunk(cached, &chunk)?;
                    cues.extend(part);
                    chunk_count += 1;
                    let progress = match duration {
                        Some(total) if total > 0.0 => (chunk_end / total).clamp(0.0, 0.99),
                        _ => (1.0 - 0.95 / (1.0 + chunk_count as f64 * 0.1)).clamp(0.05, 0.95),
                    };
                    emit_progress(
                        &app,
                        &book_id,
                        "recognizing",
                        progress,
                        &recognition_message(chunk_end, duration),
                    );
                }
                Ok((cues, chunk_count))
            })();

            if consumer_result.is_err() {
                stop_flag.store(true, Ordering::Release);
            }
            drop(rx);
            let producer_result = producer
                .join()
                .map_err(|_| "音频解码线程异常终止。".to_owned())?;

            let (cues, chunk_count) = consumer_result?;
            let total_samples = producer_result?;
            if chunk_count == 0 || total_samples == 0 {
                return Err("视频没有可识别的音轨。".into());
            }
            Ok((cues, chunk_count))
        }
    })
    .await
    .map_err(|error| error.to_string())?;

    state.schedule_idle_unload();
    let (cues, _chunks) = run_result?;

    emit_progress(&app, &book_id, "done", 1.0, "语音识别完成");
    Ok(AsrTranscript { cues })
}

const _: () = assert!(RECOGNIZER_CONFIG_SIZE >= RECOGNIZER_BLANK_PENALTY_OFFSET + 4);
const _: () = assert!(MODEL_CONFIG_SIZE >= MODEL_TYPE_OFFSET + std::mem::size_of::<*const u8>());
const _: () = assert!(SENSE_VOICE_SIZE >= SENSE_VOICE_USE_ITN_OFFSET + 4);

#[cfg(test)]
mod tests {
    use super::{optimal_asr_threads, parse_ffmpeg_duration, stream_pcm_chunks};
    use std::io::Cursor;

    fn pcm_bytes(samples: usize) -> Vec<u8> {
        let mut bytes = Vec::with_capacity(samples * 2);
        for i in 0..samples {
            let v = ((i % 1000) as i16).wrapping_sub(500);
            bytes.extend_from_slice(&v.to_le_bytes());
        }
        bytes
    }

    #[test]
    fn parses_ffmpeg_hh_mm_ss_duration_in_forward_order() {
        let short = "  Duration: 00:00:59.50, start: 0.000000, bitrate: 128 kb/s\n";
        assert!((parse_ffmpeg_duration(short).unwrap() - 59.5).abs() < 1e-6);

        let long = "  Duration: 01:02:03.25, start: 0.000000, bitrate: 128 kb/s\n";
        assert!((parse_ffmpeg_duration(long).unwrap() - 3723.25).abs() < 1e-6);

        assert_eq!(parse_ffmpeg_duration("no duration line"), None);
        assert_eq!(parse_ffmpeg_duration("  Duration: N/A, start: 0.0\n"), None);
    }

    #[test]
    fn scales_asr_threads_within_bounds() {
        let threads = optimal_asr_threads();
        assert!((2..=6).contains(&threads));
    }

    #[test]
    fn streams_overlapping_pcm_chunks_at_exact_and_partial_boundaries() {
        // Exact single chunk: must emit 1 chunk and NOT duplicate the overlap tail.
        let mut chunks = Vec::new();
        let (total, stopped) = stream_pcm_chunks(
            Cursor::new(pcm_bytes(100)),
            100,
            10,
            || true,
            |c| {
                chunks.push((c.start_sample, c.samples.len()));
                true
            },
        )
        .unwrap();
        assert_eq!((total, stopped), (100, false));
        assert_eq!(chunks, vec![(0, 100)]);

        // One sample past a full chunk: emits [0..100) and [90..101).
        chunks.clear();
        let (total, stopped) = stream_pcm_chunks(
            Cursor::new(pcm_bytes(101)),
            100,
            10,
            || true,
            |c| {
                chunks.push((c.start_sample, c.samples.len()));
                true
            },
        )
        .unwrap();
        assert_eq!((total, stopped), (101, false));
        assert_eq!(chunks, vec![(0, 100), (90, 11)]);

        // Shorter than a chunk: emits a single partial chunk.
        chunks.clear();
        let (total, stopped) = stream_pcm_chunks(
            Cursor::new(pcm_bytes(42)),
            100,
            10,
            || true,
            |c| {
                chunks.push((c.start_sample, c.samples.len()));
                true
            },
        )
        .unwrap();
        assert_eq!((total, stopped), (42, false));
        assert_eq!(chunks, vec![(0, 42)]);

        // Empty stream: emits zero chunks.
        chunks.clear();
        let (total, stopped) = stream_pcm_chunks(
            Cursor::new(Vec::<u8>::new()),
            100,
            10,
            || true,
            |c| {
                chunks.push((c.start_sample, c.samples.len()));
                true
            },
        )
        .unwrap();
        assert_eq!((total, stopped), (0, false));
        assert!(chunks.is_empty());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_avfoundation_decodes_bin_wav_with_out_of_band_mime_and_handles_early_cancel() {
        use super::{macos_audio_duration, spawn_macos_pcm_decoder, SAMPLE_RATE};

        let sample_rate: u32 = 24_000;
        let num_samples: usize = 12_000; // 0.5 seconds
        let data_bytes = (num_samples * 2) as u32;
        let mut wav = Vec::with_capacity(44 + data_bytes as usize);
        wav.extend_from_slice(b"RIFF");
        wav.extend_from_slice(&(36 + data_bytes).to_le_bytes());
        wav.extend_from_slice(b"WAVE");
        wav.extend_from_slice(b"fmt ");
        wav.extend_from_slice(&16u32.to_le_bytes());
        wav.extend_from_slice(&1u16.to_le_bytes()); // PCM
        wav.extend_from_slice(&1u16.to_le_bytes()); // mono
        wav.extend_from_slice(&sample_rate.to_le_bytes());
        wav.extend_from_slice(&(sample_rate * 2).to_le_bytes());
        wav.extend_from_slice(&2u16.to_le_bytes());
        wav.extend_from_slice(&16u16.to_le_bytes());
        wav.extend_from_slice(b"data");
        wav.extend_from_slice(&data_bytes.to_le_bytes());
        for i in 0..num_samples {
            let phase = 2.0 * std::f32::consts::PI * 440.0 * (i as f32) / (sample_rate as f32);
            let sample = (phase.sin() * 12000.0) as i16;
            wav.extend_from_slice(&sample.to_le_bytes());
        }

        // Store with `.bin` suffix just like MediaArchive so out-of-band MIME sniffing is exercised.
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("sample.bin");
        std::fs::write(&path, &wav).unwrap();

        let duration = macos_audio_duration(&path, "audio/wav").expect("duration should be detected");
        assert!((duration - 0.5).abs() < 0.05, "unexpected duration: {duration}");

        let (read_pipe, handle) = spawn_macos_pcm_decoder(path.clone(), "audio/wav", SAMPLE_RATE).unwrap();
        let mut emitted_samples = 0usize;
        let (total, stopped) = stream_pcm_chunks(
            read_pipe,
            4000,
            0,
            || true,
            |chunk| {
                emitted_samples += chunk.samples.len();
                true
            },
        )
        .unwrap();
        assert_eq!(handle.join().unwrap(), 0);
        assert!(!stopped);
        assert_eq!(total as usize, emitted_samples);
        // 0.5s resampled from 24 kHz to 16 kHz -> ~8000 samples.
        assert!((7_500..=8_500).contains(&total), "unexpected resampled count: {total}");

        // Closing the read pipe early must terminate cleanly without SIGPIPE.
        let (read_pipe_cancel, cancel_handle) =
            spawn_macos_pcm_decoder(path, "audio/wav", SAMPLE_RATE).unwrap();
        drop(read_pipe_cancel);
        assert_eq!(cancel_handle.join().unwrap(), 0);
    }
}
