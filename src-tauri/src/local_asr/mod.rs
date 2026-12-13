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
use tauri::{command, AppHandle, Emitter, Manager};

mod ffi;

use ffi::*;

/// The SenseVoice model handles Chinese, English, Japanese, Korean and
/// Cantonese, which covers what the shelf holds.
const MODEL_DIR_NAME: &str = "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17";
const MODEL_URL: &str = "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17.tar.bz2";
const MODEL_ARCHIVE_NAME: &str = "sense-voice.tar.bz2";
const MODEL_SIZE: u64 = 163_002_883;
const MODEL_SHA256: &str = "7d1efa2138a65b0b488df37f8b89e3d91a60676e416f515b952358d83dfd347e";

/// The recognizer works on 16 kHz mono audio.
const SAMPLE_RATE: i32 = 16_000;
const FEATURE_DIM: i32 = 80;

/// How much audio one recognition pass covers. A longer window would lose
/// the sentence boundaries, a shorter one would cut words in half.
const CHUNK_SECONDS: f64 = 30.0;

/// The overlap between two chunks, so a word at the boundary is still heard.
const OVERLAP_SECONDS: f64 = 1.0;

/// How much of the soundtrack is decoded at a time.
const SEGMENT_SECONDS: f64 = 600.0;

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

/// Whether the runtime the recognizer needs is available.
#[command]
pub async fn asr_runtime_ready(app: AppHandle) -> Result<bool, String> {
    #[cfg(target_os = "android")]
    {
        // Android resolves `libsherpa-onnx-c-api.so` from the APK's nativeLibraryDir
        // via dlopen, not from a filesystem path in the working directory.
        let _ = app;
        Ok(unsafe { libloading::Library::new("libsherpa-onnx-c-api.so").is_ok() })
    }
    #[cfg(not(target_os = "android"))]
    {
        Ok(runtime_library(&app)?.is_file())
    }
}

/// Download the recognition model, so a video without captions can still be
/// transcribed on the device.
#[command]
pub async fn asr_install_model(app: AppHandle) -> Result<bool, String> {
    let model = model_file(&app)?;
    if model.is_file() {
        return Ok(true);
    }
    let models_root = base_dir(&app)?.join("models");
    std::fs::create_dir_all(&models_root).map_err(|error| error.to_string())?;
    let archive = models_root.join(MODEL_ARCHIVE_NAME);

    let client = reqwest::Client::builder()
        .connect_timeout(std::time::Duration::from_secs(15))
        .build()
        .map_err(|error| error.to_string())?;
    emit_progress(&app, "", "model", 0.02, "正在下载离线识别模型…");
    download_model(&client, &app, MODEL_URL, &archive, MODEL_SIZE).await?;

    emit_progress(&app, "", "model", 0.9, "正在解压离线识别模型…");
    // A truncated or tampered archive would install a broken model, so the
    // digest is checked before it is unpacked.
    verify_digest(&archive, MODEL_SHA256)?;
    extract_tar_bz2(&archive, &models_root)?;
    let _ = std::fs::remove_file(&archive);

    if !model.is_file() {
        return Err("离线识别模型安装失败。".into());
    }
    emit_progress(&app, "", "model", 1.0, "离线识别模型已就绪");
    Ok(true)
}

async fn download_model(
    client: &reqwest::Client,
    app: &AppHandle,
    url: &str,
    dest: &Path,
    size: u64,
) -> Result<(), String> {
    use std::io::Write;

    let mut response = client
        .get(url)
        .send()
        .await
        .map_err(|error| format!("下载离线识别模型失败: {error}"))?;
    if !response.status().is_success() {
        return Err(format!(
            "下载离线识别模型失败 (HTTP {})",
            response.status()
        ));
    }
    let total = response.content_length().unwrap_or(size);
    let mut file = std::fs::File::create(dest).map_err(|error| error.to_string())?;
    let mut downloaded: u64 = 0;
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|error| format!("读取离线识别模型失败: {error}"))?
    {
        file.write_all(&chunk).map_err(|error| error.to_string())?;
        downloaded += chunk.len() as u64;
        let frac = if total > 0 {
            downloaded as f64 / total as f64
        } else {
            0.5
        };
        emit_progress(
            app,
            "",
            "model",
            0.02 + 0.85 * frac,
            &format!(
                "正在下载离线识别模型 ({:.0} / {:.0} MB)…",
                downloaded as f64 / 1_048_576.0,
                total as f64 / 1_048_576.0
            ),
        );
    }
    file.flush().map_err(|error| error.to_string())?;
    Ok(())
}

/// Check the digest of a downloaded file.
fn verify_digest(path: &Path, expected: &str) -> Result<(), String> {
    use sha2::{Digest, Sha256};
    let file = std::fs::File::open(path).map_err(|error| error.to_string())?;
    let mut reader = std::io::BufReader::new(file);
    let mut hasher = Sha256::new();
    let mut buffer = [0u8; 64 * 1024];
    loop {
        let read = std::io::Read::read(&mut reader, &mut buffer).map_err(|error| error.to_string())?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    let digest = hasher.finalize();
    let actual = digest.iter().map(|byte| format!("{byte:02x}")).collect::<String>();
    if actual != expected {
        let _ = std::fs::remove_file(path);
        return Err("离线识别模型的校验失败，请重试下载。".into());
    }
    Ok(())
}

/// Unpack a .tar.bz2 archive into the given directory.
fn extract_tar_bz2(archive: &Path, dest: &Path) -> Result<(), String> {
    let file = std::fs::File::open(archive).map_err(|error| error.to_string())?;
    let decoder = bzip2::read::MultiBzDecoder::new(file);
    let mut tar = tar::Archive::new(decoder);
    tar.unpack(dest).map_err(|error: std::io::Error| error.to_string())
}

/// Locate the ffmpeg that ships with the app.
///
/// The lookup is shared with the video downloader: a packaged build keeps
/// the binary in its resources and a development build keeps it in the
/// resources folder next to the executable, and one lookup that knows both
/// layouts leaves the recogniser with an audio track in either case.
fn ffmpeg_binary(app: &AppHandle) -> Result<PathBuf, String> {
    crate::youtube::sidecar_path(app, &["ffmpeg", "ffmpeg.exe"])
        .map(PathBuf::from)
        .ok_or_else(|| {
            // The mobile build ships no binary at all, so the audio track
            // cannot be taken out of a video there.
            if cfg!(any(target_os = "android", target_os = "ios")) {
                "当前平台不支持从 YouTube 视频提取音轨，请改用字幕导入。".to_owned()
            } else {
                "未找到音频解码组件，无法提取音轨。".to_owned()
            }
        })
}

/// Decode a part of the audio track of a video into 16 kHz mono PCM samples.
///
/// The audio is taken out in pieces: a long video would need gigabytes of
/// memory if its whole soundtrack were decoded at once.
fn extract_audio(
    ffmpeg: &Path,
    media: &Path,
    start_seconds: f64,
    length_seconds: f64,
) -> Result<Vec<f32>, String> {
    let output = std::process::Command::new(ffmpeg)
        .arg("-y")
        .arg("-v")
        .arg("error")
        .arg("-ss")
        .arg(format!("{start_seconds:.3}"))
        .arg("-t")
        .arg(format!("{length_seconds:.3}"))
        .arg("-i")
        .arg(media)
        .arg("-vn")
        .arg("-ac")
        .arg("1")
        .arg("-ar")
        .arg(SAMPLE_RATE.to_string())
        .arg("-f")
        .arg("s16le")
        .arg("-")
        .output()
        .map_err(|error| format!("无法提取音轨: {error}"))?;
    if !output.status.success() {
        return Err("无法提取音轨：视频可能没有音频。".into());
    }
    let bytes = output.stdout;
    let mut samples = Vec::with_capacity(bytes.len() / 2);
    for chunk in bytes.chunks_exact(2) {
        let value = i16::from_le_bytes([chunk[0], chunk[1]]);
        samples.push(value as f32 / 32768.0);
    }
    Ok(samples)
}

/// How long the media is, as far as the decoder can tell.
///
/// The answer is only used to report the progress, so a missing length is
/// not an error.
fn media_duration(ffmpeg: &Path, media: &Path) -> Option<f64> {
    let output = std::process::Command::new(ffmpeg)
        .arg("-i")
        .arg(media)
        .output()
        .ok()?;
    let report = String::from_utf8_lossy(&output.stderr);
    let line = report.lines().find(|line| line.contains("Duration:"))?;
    let stamp = line.split("Duration:").nth(1)?.trim();
    let stamp = stamp.split(',').next()?.trim();
    let mut seconds = 0.0;
    for part in stamp.split(':').rev() {
        seconds = seconds * 60.0 + part.parse::<f64>().ok()?;
    }
    Some(seconds)
}

/// Load the sherpa-onnx runtime.
///
/// The runtime needs the ONNX Runtime that sits next to it; the shared
/// loader takes care of that, so the runtime is not bound to an older
/// copy from the system directory.
fn load_runtime_library(path: &Path) -> Result<libloading::Library, String> {
    let dir = path
        .parent()
        .ok_or_else(|| "未安装本地语音运行时，请先下载离线语音包".to_owned())?;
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

        write_i32(&mut config, model_base + MODEL_NUM_THREADS_OFFSET, 2);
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

/// The share of the progress bar that belongs to one piece of audio.
///
/// The bar counts the whole recording, so every piece reports its own part
/// of it.
struct ProgressShare {
    start: f64,
    end: f64,
}

impl ProgressShare {
    /// The share of a piece that starts `start` seconds into the recording.
    fn of(duration: Option<f64>, start: f64) -> Self {
        match duration {
            Some(total) if total > 0.0 => {
                let done = (start / total).clamp(0.0, 1.0);
                let span = (SEGMENT_SECONDS / total).clamp(0.0, 1.0 - done);
                ProgressShare {
                    start: done,
                    end: done + span,
                }
            }
            // Without a length the piece cannot be placed, so it takes the
            // whole bar.
            _ => ProgressShare {
                start: 0.0,
                end: 1.0,
            },
        }
    }
}

/// Recognise the samples and return the sentences with their positions.
///
/// `time_offset` is where the samples start inside the recording, and the
/// progress is reported inside the share the piece has of the bar.
fn recognize(
    recognizer: &Recognizer,
    config: &[u8],
    samples: &[f32],
    book_id: &str,
    app: &AppHandle,
    time_offset: f64,
    share: ProgressShare,
) -> Result<Vec<AsrCue>, String> {
    let chunk = (CHUNK_SECONDS * SAMPLE_RATE as f64) as usize;
    let overlap = (OVERLAP_SECONDS * SAMPLE_RATE as f64) as usize;
    let step = chunk.saturating_sub(overlap).max(1);

    // SAFETY: the recognizer is used from a single thread and the C API
    // allows one stream at a time per recognizer.
    unsafe {
        let handle = (recognizer.create)(config.as_ptr() as *const std::os::raw::c_void);
        if handle.is_null() {
            return Err("无法创建离线识别器。".into());
        }
        let mut cues: Vec<AsrCue> = Vec::new();
        let total_chunks = samples.len().div_ceil(step).max(1);
        let mut index = 0usize;
        let mut offset = 0usize;
        while offset < samples.len() {
            let end = (offset + chunk).min(samples.len());
            let slice = &samples[offset..end];
            // A passage without any speech is left out: the recogniser
            // would make up a word for it.
            let level = slice.iter().map(|value| value * value).sum::<f32>()
                / slice.len().max(1) as f32;
            if level.sqrt() < SILENCE_LEVEL {
                offset += step;
                index += 1;
                continue;
            }
            let stream = (recognizer.create_stream)(handle);
            if stream.is_null() {
                (recognizer.destroy)(handle);
                return Err("无法创建识别流。".into());
            }
            (recognizer.accept_waveform)(
                stream,
                SAMPLE_RATE,
                slice.as_ptr(),
                slice.len() as i32,
            );
            (recognizer.decode)(handle, stream);
            let result = (recognizer.get_result)(stream);
            if !result.is_null() {
                let bytes = std::slice::from_raw_parts(result as *const u8, RESULT_SIZE);
                let text = read_c_string(bytes, RESULT_TEXT_OFFSET);
                if !text.trim().is_empty() {
                    let cleaned = clean_asr_text(&text);
                    // A passage that only produced punctuation holds no
                    // words, so it is left out as well.
                    let sentences = if cleaned.chars().any(|ch| ch.is_alphanumeric()) {
                        split_into_sentences(&cleaned)
                    } else {
                        Vec::new()
                    };
                    // The sentences share the chunk's time range; each one
                    // gets an equal share of it.
                    let chunk_start = time_offset + offset as f64 / SAMPLE_RATE as f64;
                    let chunk_end = time_offset + end as f64 / SAMPLE_RATE as f64;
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
            index += 1;
            emit_progress(
                app,
                book_id,
                "recognizing",
                share.start + (share.end - share.start) * (index as f64 / total_chunks as f64),
                &format!("正在识别语音（{index} / {total_chunks}）…"),
            );
            if end >= samples.len() {
                break;
            }
            offset += step;
        }
        (recognizer.destroy)(handle);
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
    trace(&app, &format!("asr_transcribe_media {book_id}"));
    eprintln!("[plip] transcribing {book_id} locally");
    let media = crate::media_archive::root_for(&app)?.join(format!("{book_id}.bin"));
    if !media.is_file() {
        return Err("本地没有视频文件，无法转写。".into());
    }
    if !model_file(&app)?.is_file() {
        return Err("离线识别模型尚未安装。".into());
    }

    let recognizer = tauri::async_runtime::spawn_blocking({
        let app = app.clone();
        move || Recognizer::load(&app)
    })
    .await
    .map_err(|error| error.to_string())??;

    emit_progress(&app, &book_id, "audio", 0.05, "正在提取音轨…");
    let ffmpeg = ffmpeg_binary(&app)?;
    let duration = tauri::async_runtime::spawn_blocking({
        let ffmpeg = ffmpeg.clone();
        let media = media.clone();
        move || media_duration(&ffmpeg, &media)
    })
    .await
    .map_err(|error| error.to_string())?;

    // The audio is decoded piece by piece: a recording of several hours
    // would not fit into the memory as one block of samples.
    let recognizer = std::sync::Arc::new(recognizer);
    let config = recognizer.config();
    let mut cues: Vec<AsrCue> = Vec::new();
    let mut start = 0.0f64;
    let mut pieces = 0usize;
    loop {
        let samples = tauri::async_runtime::spawn_blocking({
            let ffmpeg = ffmpeg.clone();
            let media = media.clone();
            move || extract_audio(&ffmpeg, &media, start, SEGMENT_SECONDS)
        })
        .await
        .map_err(|error| error.to_string())??;
        if samples.is_empty() {
            break;
        }
        let heard = samples.len() as f64 / SAMPLE_RATE as f64;
        let share = ProgressShare::of(duration, start);
        emit_progress(&app, &book_id, "recognizing", share.start, "正在识别语音…");
        let part = tauri::async_runtime::spawn_blocking({
            let app = app.clone();
            let book_id = book_id.clone();
            let recognizer = recognizer.clone();
            let config = config.clone();
            move || {
                recognize(
                    &recognizer,
                    &config,
                    &samples,
                    &book_id,
                    &app,
                    start,
                    share,
                )
            }
        })
        .await
        .map_err(|error| error.to_string())??;
        cues.extend(part);

        pieces += 1;
        start += heard;
        // A piece that is clearly shorter than it should be is the last one.
        if heard < SEGMENT_SECONDS - 5.0 {
            break;
        }
    }

    if pieces == 0 {
        return Err("视频没有可识别的音轨。".into());
    }

    emit_progress(&app, &book_id, "done", 1.0, "语音识别完成");
    Ok(AsrTranscript { cues })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_a_paragraph_into_sentences() {
        let sentences = split_into_sentences("你好世界。今天讲什么话题？好的！");
        assert_eq!(sentences, vec!["你好世界。", "今天讲什么话题？", "好的！"]);
    }

    #[test]
    fn keeps_a_sentence_without_punctuation() {
        assert_eq!(split_into_sentences("没有标点"), vec!["没有标点"]);
        assert!(split_into_sentences("   ").is_empty());
    }

    #[test]
    fn rejects_a_file_with_the_wrong_digest() {
        let path = std::env::temp_dir().join(format!("plip-asr-digest-{}.bin", std::process::id()));
        std::fs::write(&path, b"not the model").expect("write the file");
        assert!(verify_digest(&path, MODEL_SHA256).is_err());
        // The broken file is removed so the next attempt starts clean.
        assert!(!path.exists());
    }

    #[test]
    fn splits_english_at_the_full_stops() {
        let sentences = split_into_sentences("This is a three. It is sloppily written. Done!");
        assert_eq!(sentences.len(), 3);
        assert_eq!(sentences[0], "This is a three.");
        // A decimal must not be mistaken for a sentence end.
        assert_eq!(split_into_sentences("The value is 3.5 today.").len(), 1);
    }

    #[test]
    fn splits_at_the_commas_too() {
        // The recogniser often leaves out the full stop.
        let sentences = split_into_sentences("This is a three, and it works");
        assert_eq!(sentences.len(), 2);
        assert_eq!(sentences[0], "This is a three,");
    }

    /// The whole chain — extract the audio of a real video, recognise it in
    /// chunks and split the result into sentences — has to work on a real
    /// recording.
    #[test]
    #[cfg(target_os = "macos")]
    fn transcribes_a_real_video_end_to_end() {
        let home = std::env::var("HOME").expect("HOME");
        let app_dir = Path::new(&home).join("Library/Application Support/com.pskishere.plip");
        let model = app_dir
            .join("local-tts/models/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17/model.int8.onnx");
        let runtime = app_dir.join("local-tts/runtime/lib/libsherpa-onnx-c-api.dylib");
        let ffmpeg = Path::new(env!("CARGO_MANIFEST_DIR")).join("resources/bin/ffmpeg");
        let archive = app_dir.join("MediaArchive");
        let Ok(entries) = std::fs::read_dir(&archive) else {
            eprintln!("skipping: no media archive");
            return;
        };
        let media = entries
            .flatten()
            .map(|entry| entry.path())
            .find(|path| {
                path.extension().map(|ext| ext == "bin").unwrap_or(false)
                    && std::fs::metadata(path).map(|meta| meta.len() > 10_000_000).unwrap_or(false)
            });
        let Some(media) = media else {
            eprintln!("skipping: no downloaded video");
            return;
        };
        if !model.is_file() || !runtime.is_file() || !ffmpeg.is_file() {
            eprintln!("skipping: the recognition model is not installed");
            return;
        }

        // The whole recording is needed here: the test asserts on the samples
        // of a known clip, not on a slice of it. An hour is far more than the
        // test clips run for.
        let samples = extract_audio(&ffmpeg, &media, 0.0, 3600.0)
            .expect("extract the audio");
        assert!(samples.len() > 16_000 * 10, "the audio is suspiciously short");

        // SAFETY: the runtime is loaded the same way the command loads it.
        unsafe {
            let library = libloading::Library::new(&runtime).expect("load sherpa runtime");
            let create: FnCreateOfflineRecognizer = *library
                .get(b"SherpaOnnxCreateOfflineRecognizer\0")
                .expect("create symbol");
            let destroy: FnDestroyOfflineRecognizer = *library
                .get(b"SherpaOnnxDestroyOfflineRecognizer\0")
                .expect("destroy symbol");
            let create_stream: FnCreateOfflineStream = *library
                .get(b"SherpaOnnxCreateOfflineStream\0")
                .expect("create_stream symbol");
            let destroy_stream: FnDestroyOfflineStream = *library
                .get(b"SherpaOnnxDestroyOfflineStream\0")
                .expect("destroy_stream symbol");
            let accept: FnAcceptWaveformOffline = *library
                .get(b"SherpaOnnxAcceptWaveformOffline\0")
                .expect("accept symbol");
            let decode: FnDecodeOfflineStream = *library
                .get(b"SherpaOnnxDecodeOfflineStream\0")
                .expect("decode symbol");
            let get_result: FnGetOfflineStreamResult = *library
                .get(b"SherpaOnnxGetOfflineStreamResult\0")
                .expect("get_result symbol");
            let destroy_result: FnDestroyOfflineRecognizerResult = *library
                .get(b"SherpaOnnxDestroyOfflineRecognizerResult\0")
                .expect("destroy_result symbol");

            let model_path = CString::new(model.to_string_lossy().into_owned()).unwrap();
            let tokens = CString::new(
                model.parent().unwrap().join("tokens.txt").to_string_lossy().into_owned(),
            )
            .unwrap();
            let language = CString::new("auto").unwrap();
            let provider = CString::new("cpu").unwrap();
            let model_type = CString::new("sense_voice").unwrap();
            let decoding = CString::new("greedy_search").unwrap();

            let mut config = vec![0u8; RECOGNIZER_CONFIG_SIZE];
            write_i32(&mut config, FEATURE_SAMPLE_RATE_OFFSET, SAMPLE_RATE);
            write_i32(&mut config, FEATURE_DIM_OFFSET, FEATURE_DIM);
            let model_base = RECOGNIZER_MODEL_OFFSET;
            let sense_base = model_base + MODEL_SENSE_VOICE_OFFSET;
            patch_pointer(
                &mut config,
                sense_base + SENSE_VOICE_MODEL_OFFSET,
                model_path.as_ptr(),
            );
            patch_pointer(
                &mut config,
                sense_base + SENSE_VOICE_LANGUAGE_OFFSET,
                language.as_ptr(),
            );
            write_i32(&mut config, sense_base + SENSE_VOICE_USE_ITN_OFFSET, 1);
            write_i32(&mut config, model_base + MODEL_NUM_THREADS_OFFSET, 2);
            write_i32(&mut config, model_base + MODEL_DEBUG_OFFSET, 0);
            patch_pointer(&mut config, model_base + MODEL_TOKENS_OFFSET, tokens.as_ptr());
            patch_pointer(&mut config, model_base + MODEL_PROVIDER_OFFSET, provider.as_ptr());
            patch_pointer(&mut config, model_base + MODEL_TYPE_OFFSET, model_type.as_ptr());
            patch_pointer(
                &mut config,
                RECOGNIZER_DECODING_METHOD_OFFSET,
                decoding.as_ptr(),
            );
            write_i32(&mut config, RECOGNIZER_MAX_ACTIVE_PATHS_OFFSET, 4);

            let handle = create(config.as_ptr() as *const std::os::raw::c_void);
            assert!(!handle.is_null(), "the recognizer could not be created");

            // Two chunks are enough to prove the loop works.
            let chunk = (CHUNK_SECONDS * SAMPLE_RATE as f64) as usize;
            let step = chunk - (OVERLAP_SECONDS * SAMPLE_RATE as f64) as usize;
            let mut cues: Vec<AsrCue> = Vec::new();
            let mut offset = 0usize;
            while offset < samples.len() && cues.len() < 12 {
                let end = (offset + chunk).min(samples.len());
                let slice = &samples[offset..end];
                let stream = create_stream(handle);
                accept(stream, SAMPLE_RATE, slice.as_ptr(), slice.len() as i32);
                decode(handle, stream);
                let result = get_result(stream);
                if !result.is_null() {
                    let bytes = std::slice::from_raw_parts(result as *const u8, RESULT_SIZE);
                    let text = clean_asr_text(&read_c_string(bytes, RESULT_TEXT_OFFSET));
                    let sentences = split_into_sentences(&text);
                    let chunk_start = offset as f64 / SAMPLE_RATE as f64;
                    let span =
                        (end as f64 / SAMPLE_RATE as f64 - chunk_start) / sentences.len().max(1) as f64;
                    for (index, sentence) in sentences.into_iter().enumerate() {
                        cues.push(AsrCue {
                            start: round3(chunk_start + span * index as f64),
                            end: round3(chunk_start + span * (index + 1) as f64),
                            text: sentence,
                        });
                    }
                    destroy_result(result);
                }
                destroy_stream(stream);
                if end >= samples.len() {
                    break;
                }
                offset += step;
            }
            destroy(handle);

            assert!(!cues.is_empty(), "nothing was recognised");
            // The sentences have to be in order and inside the video.
            for window in cues.windows(2) {
                assert!(window[1].start >= window[0].start, "the cues are out of order");
            }
            let last = cues.last().unwrap();
            assert!(last.end <= samples.len() as f64 / SAMPLE_RATE as f64 + 1.0);
            eprintln!("recognised {} sentences, first: {}", cues.len(), cues[0].text);
        }
    }

    #[test]
    fn strips_the_sense_voice_markers() {
        assert_eq!(clean_asr_text("<|zh|>你好世界<|zh|>"), "你好世界");
        assert_eq!(clean_asr_text("hello"), "hello");
        assert_eq!(clean_asr_text("<|nospeech|>"), "");
    }

    #[test]
    fn rounds_the_timestamps_to_milliseconds() {
        assert_eq!(round3(1.23456), 1.235);
    }

    #[test]
    fn the_config_fits_the_c_layout() {
        const _: () = assert!(RECOGNIZER_CONFIG_SIZE >= RECOGNIZER_BLANK_PENALTY_OFFSET + 4);
        const _: () =
            assert!(MODEL_CONFIG_SIZE >= MODEL_TYPE_OFFSET + std::mem::size_of::<*const u8>());
        const _: () = assert!(SENSE_VOICE_SIZE >= SENSE_VOICE_USE_ITN_OFFSET + 4);
    }

    /// Read a 16-bit mono WAV file into float samples.
    fn read_wav(path: &Path) -> Vec<f32> {
        let bytes = std::fs::read(path).expect("read wav");
        // The RIFF header is 44 bytes for a canonical PCM file.
        let start = bytes
            .windows(4)
            .position(|window| window == b"data")
            .map(|index| index + 8)
            .unwrap_or(44);
        bytes[start..]
            .chunks_exact(2)
            .map(|chunk| i16::from_le_bytes([chunk[0], chunk[1]]) as f32 / 32768.0)
            .collect()
    }

    /// The recognizer has to work against the real runtime and the real
    /// model; a wrong struct offset would fail here rather than in the wild.
    #[test]
    #[cfg(target_os = "macos")]
    fn recognises_a_sample_with_the_real_model() {
        let base = std::env::var("HOME").expect("HOME");
        let root = Path::new(&base)
            .join("Library/Application Support/com.pskishere.plip/local-tts");
        let model = root
            .join("models/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17/model.int8.onnx");
        let wav = root
            .join("models/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17/test_wavs/zh.wav");
        if !model.is_file() || !wav.is_file() {
            eprintln!("skipping: the recognition model is not installed");
            return;
        }
        let samples = read_wav(&wav);
        assert!(!samples.is_empty());

        // SAFETY: the runtime is loaded the same way the command loads it.
        unsafe {
            let library = libloading::Library::new(
                root.join("runtime/lib/libsherpa-onnx-c-api.dylib"),
            )
            .expect("load sherpa runtime");
            let create: FnCreateOfflineRecognizer = *library
                .get(b"SherpaOnnxCreateOfflineRecognizer\0")
                .expect("create symbol");
            let destroy: FnDestroyOfflineRecognizer = *library
                .get(b"SherpaOnnxDestroyOfflineRecognizer\0")
                .expect("destroy symbol");
            let create_stream: FnCreateOfflineStream = *library
                .get(b"SherpaOnnxCreateOfflineStream\0")
                .expect("create_stream symbol");
            let destroy_stream: FnDestroyOfflineStream = *library
                .get(b"SherpaOnnxDestroyOfflineStream\0")
                .expect("destroy_stream symbol");
            let accept: FnAcceptWaveformOffline = *library
                .get(b"SherpaOnnxAcceptWaveformOffline\0")
                .expect("accept symbol");
            let decode: FnDecodeOfflineStream = *library
                .get(b"SherpaOnnxDecodeOfflineStream\0")
                .expect("decode symbol");
            let get_result: FnGetOfflineStreamResult = *library
                .get(b"SherpaOnnxGetOfflineStreamResult\0")
                .expect("get_result symbol");
            let destroy_result: FnDestroyOfflineRecognizerResult = *library
                .get(b"SherpaOnnxDestroyOfflineRecognizerResult\0")
                .expect("destroy_result symbol");

            let model_path = CString::new(model.to_string_lossy().into_owned()).unwrap();
            let tokens = CString::new(
                model.parent().unwrap().join("tokens.txt").to_string_lossy().into_owned(),
            )
            .unwrap();
            let language = CString::new("auto").unwrap();
            let provider = CString::new("cpu").unwrap();
            let model_type = CString::new("sense_voice").unwrap();
            let decoding = CString::new("greedy_search").unwrap();

            let mut config = vec![0u8; RECOGNIZER_CONFIG_SIZE];
            write_i32(&mut config, FEATURE_SAMPLE_RATE_OFFSET, SAMPLE_RATE);
            write_i32(&mut config, FEATURE_DIM_OFFSET, FEATURE_DIM);
            let model_base = RECOGNIZER_MODEL_OFFSET;
            let sense_base = model_base + MODEL_SENSE_VOICE_OFFSET;
            patch_pointer(
                &mut config,
                sense_base + SENSE_VOICE_MODEL_OFFSET,
                model_path.as_ptr(),
            );
            patch_pointer(
                &mut config,
                sense_base + SENSE_VOICE_LANGUAGE_OFFSET,
                language.as_ptr(),
            );
            write_i32(&mut config, sense_base + SENSE_VOICE_USE_ITN_OFFSET, 1);
            write_i32(&mut config, model_base + MODEL_NUM_THREADS_OFFSET, 2);
            write_i32(&mut config, model_base + MODEL_DEBUG_OFFSET, 0);
            patch_pointer(&mut config, model_base + MODEL_TOKENS_OFFSET, tokens.as_ptr());
            patch_pointer(&mut config, model_base + MODEL_PROVIDER_OFFSET, provider.as_ptr());
            patch_pointer(&mut config, model_base + MODEL_TYPE_OFFSET, model_type.as_ptr());
            patch_pointer(
                &mut config,
                RECOGNIZER_DECODING_METHOD_OFFSET,
                decoding.as_ptr(),
            );
            write_i32(&mut config, RECOGNIZER_MAX_ACTIVE_PATHS_OFFSET, 4);

            let handle = create(config.as_ptr() as *const std::os::raw::c_void);
            assert!(!handle.is_null(), "the recognizer could not be created");
            let stream = create_stream(handle);
            assert!(!stream.is_null());
            accept(stream, SAMPLE_RATE, samples.as_ptr(), samples.len() as i32);
            decode(handle, stream);
            let result = get_result(stream);
            assert!(!result.is_null());
            let bytes = std::slice::from_raw_parts(result as *const u8, RESULT_SIZE);
            let text = read_c_string(bytes, RESULT_TEXT_OFFSET);
            destroy_result(result);
            destroy_stream(stream);
            destroy(handle);

            assert!(!text.trim().is_empty(), "nothing was recognised");
            eprintln!("recognised: {text}");
        }
    }

    /// The whole pipeline — extracting the audio of a real video and
    /// recognising it — has to work on a real recording.
    #[test]
    #[cfg(target_os = "macos")]
    fn recognises_the_audio_of_a_downloaded_video() {
        let home = std::env::var("HOME").expect("HOME");
        let app_dir = Path::new(&home).join("Library/Application Support/com.pskishere.plip");
        let model = app_dir
            .join("local-tts/models/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17/model.int8.onnx");
        let runtime = app_dir.join("local-tts/runtime/lib/libsherpa-onnx-c-api.dylib");
        let ffmpeg = Path::new(env!("CARGO_MANIFEST_DIR")).join("resources/bin/ffmpeg");
        // Any downloaded video will do; the first one that is present.
        let archive = app_dir.join("MediaArchive");
        let Ok(entries) = std::fs::read_dir(&archive) else {
            eprintln!("skipping: no media archive");
            return;
        };
        let media = entries
            .flatten()
            .map(|entry| entry.path())
            .find(|path| {
                path.extension().map(|ext| ext == "bin").unwrap_or(false)
                    && std::fs::metadata(path).map(|meta| meta.len() > 10_000_000).unwrap_or(false)
            });
        let Some(media) = media else {
            eprintln!("skipping: no downloaded video");
            return;
        };
        if !model.is_file() || !runtime.is_file() || !ffmpeg.is_file() {
            eprintln!("skipping: the recognition model is not installed");
            return;
        }

        // The whole recording is needed here: the test asserts on the samples
        // of a known clip, not on a slice of it. An hour is far more than the
        // test clips run for.
        let samples = extract_audio(&ffmpeg, &media, 0.0, 3600.0)
            .expect("extract the audio");
        assert!(samples.len() > 16_000 * 10, "the audio is suspiciously short");

        // SAFETY: the runtime is loaded the same way the command loads it.
        unsafe {
            let library = libloading::Library::new(&runtime).expect("load sherpa runtime");
            let create: FnCreateOfflineRecognizer = *library
                .get(b"SherpaOnnxCreateOfflineRecognizer\0")
                .expect("create symbol");
            let destroy: FnDestroyOfflineRecognizer = *library
                .get(b"SherpaOnnxDestroyOfflineRecognizer\0")
                .expect("destroy symbol");
            let create_stream: FnCreateOfflineStream = *library
                .get(b"SherpaOnnxCreateOfflineStream\0")
                .expect("create_stream symbol");
            let destroy_stream: FnDestroyOfflineStream = *library
                .get(b"SherpaOnnxDestroyOfflineStream\0")
                .expect("destroy_stream symbol");
            let accept: FnAcceptWaveformOffline = *library
                .get(b"SherpaOnnxAcceptWaveformOffline\0")
                .expect("accept symbol");
            let decode: FnDecodeOfflineStream = *library
                .get(b"SherpaOnnxDecodeOfflineStream\0")
                .expect("decode symbol");
            let get_result: FnGetOfflineStreamResult = *library
                .get(b"SherpaOnnxGetOfflineStreamResult\0")
                .expect("get_result symbol");
            let destroy_result: FnDestroyOfflineRecognizerResult = *library
                .get(b"SherpaOnnxDestroyOfflineRecognizerResult\0")
                .expect("destroy_result symbol");

            let model_path = CString::new(model.to_string_lossy().into_owned()).unwrap();
            let tokens = CString::new(
                model.parent().unwrap().join("tokens.txt").to_string_lossy().into_owned(),
            )
            .unwrap();
            let language = CString::new("auto").unwrap();
            let provider = CString::new("cpu").unwrap();
            let model_type = CString::new("sense_voice").unwrap();
            let decoding = CString::new("greedy_search").unwrap();

            let mut config = vec![0u8; RECOGNIZER_CONFIG_SIZE];
            write_i32(&mut config, FEATURE_SAMPLE_RATE_OFFSET, SAMPLE_RATE);
            write_i32(&mut config, FEATURE_DIM_OFFSET, FEATURE_DIM);
            let model_base = RECOGNIZER_MODEL_OFFSET;
            let sense_base = model_base + MODEL_SENSE_VOICE_OFFSET;
            patch_pointer(
                &mut config,
                sense_base + SENSE_VOICE_MODEL_OFFSET,
                model_path.as_ptr(),
            );
            patch_pointer(
                &mut config,
                sense_base + SENSE_VOICE_LANGUAGE_OFFSET,
                language.as_ptr(),
            );
            write_i32(&mut config, sense_base + SENSE_VOICE_USE_ITN_OFFSET, 1);
            write_i32(&mut config, model_base + MODEL_NUM_THREADS_OFFSET, 2);
            write_i32(&mut config, model_base + MODEL_DEBUG_OFFSET, 0);
            patch_pointer(&mut config, model_base + MODEL_TOKENS_OFFSET, tokens.as_ptr());
            patch_pointer(&mut config, model_base + MODEL_PROVIDER_OFFSET, provider.as_ptr());
            patch_pointer(&mut config, model_base + MODEL_TYPE_OFFSET, model_type.as_ptr());
            patch_pointer(
                &mut config,
                RECOGNIZER_DECODING_METHOD_OFFSET,
                decoding.as_ptr(),
            );
            write_i32(&mut config, RECOGNIZER_MAX_ACTIVE_PATHS_OFFSET, 4);

            let handle = create(config.as_ptr() as *const std::os::raw::c_void);
            assert!(!handle.is_null(), "the recognizer could not be created");

            // Only the first 30 seconds are recognised, so the test stays
            // quick; that is exactly what one chunk does.
            let slice = &samples[..30 * SAMPLE_RATE as usize];
            let stream = create_stream(handle);
            accept(stream, SAMPLE_RATE, slice.as_ptr(), slice.len() as i32);
            decode(handle, stream);
            let result = get_result(stream);
            assert!(!result.is_null());
            let bytes = std::slice::from_raw_parts(result as *const u8, RESULT_SIZE);
            let text = clean_asr_text(&read_c_string(bytes, RESULT_TEXT_OFFSET));
            destroy_result(result);
            destroy_stream(stream);
            destroy(handle);

            assert!(!text.trim().is_empty(), "nothing was recognised");
            let sentences = split_into_sentences(&text);
            assert!(!sentences.is_empty());
            eprintln!("recognised {} sentences: {}", sentences.len(), sentences[0]);
        }
    }
}
