//! Desktop-generated, cloud-synced, 100% offline audiobook packs.
//!
//! Desktop synthesizes chapter sentences (ZipVoice HD compressed via bundled
//! ffmpeg into 32 kbps MP3, or Edge TTS native MP3) and bundles each chapter
//! into a single compact binary file (`PLIPAUD1` header + concatenated MP3 clips)
//! uploaded as an independent cloud asset (the Dropbox App Folder) so it never
//! bloats the main library sync snapshot.
//!
//! Phones (iOS / Android) and desktops download the manifest + chapter packs
//! locally into `<app_data_dir>/audiobook_packs/<pack_id>/` and play sentences
//! in O(1) seek time completely offline, with zero neural inference and full
//! sentence-level highlight & iOS Lock Screen support.

use base64::Engine;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, VecDeque};
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{
    atomic::{AtomicU64, AtomicUsize, Ordering},
    Arc, Mutex, OnceLock,
};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager};

const PACK_MAGIC: &[u8; 8] = b"PLIPAUD1";
const MAX_HEADER_BYTES: usize = 8 * 1024 * 1024;
const HEADER_CACHE_CAPACITY: usize = 8;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OfflineAudiobookChapterInfo {
    pub chapter_index: usize,
    pub title: String,
    pub sentence_count: usize,
    pub bytes: u64,
    pub asset_name: String,
    pub updated_at: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OfflineAudiobookManifest {
    pub version: u32,
    pub pack_id: String,
    pub book_id: String,
    pub book_title: String,
    pub engine: String,
    pub voice: String,
    pub voice_label: String,
    pub language: Option<String>,
    pub mime: String,
    pub total_chapters: usize,
    pub total_bytes: u64,
    pub updated_at: u64,
    #[serde(default)]
    pub finalized: bool,
    pub chapters: Vec<OfflineAudiobookChapterInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SentenceAudioEntry {
    pub index: usize,
    pub block_index: usize,
    pub text_hash: String,
    pub offset: u64,
    pub length: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChapterPackHeader {
    pub version: u32,
    pub pack_id: String,
    pub book_id: String,
    pub chapter_index: usize,
    pub mime: String,
    pub sentences: Vec<SentenceAudioEntry>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BuildChapterSentence {
    pub index: usize,
    pub block_index: usize,
    pub text: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BuildChapterRequest {
    pub pack_id: String,
    pub book_id: String,
    pub chapter_index: usize,
    pub chapter_title: String,
    pub engine: String,
    pub voice: String,
    pub fallback_edge_voice: Option<String>,
    pub custom_prompt_text: Option<String>,
    pub num_steps: Option<i32>,
    pub upload_to_cloud: Option<bool>,
    pub sentences: Vec<BuildChapterSentence>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalAudiobookPackSummary {
    pub pack_id: String,
    pub book_id: String,
    pub book_title: String,
    pub engine: String,
    pub voice: String,
    pub voice_label: String,
    pub language: Option<String>,
    pub mime: String,
    pub downloaded_chapters: Vec<usize>,
    pub available_chapters: Vec<usize>,
    pub total_chapters: usize,
    pub local_bytes: u64,
    pub total_bytes: u64,
    pub complete: bool,
    pub updated_at: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OfflineSentenceAudioResult {
    pub data_url: String,
    pub mime: String,
    pub pack_id: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DownloadProgressPayload {
    pack_id: String,
    book_id: String,
    completed: usize,
    total: usize,
    downloaded_bytes: u64,
    total_bytes: u64,
}

struct CachedChapterIndex {
    header: ChapterPackHeader,
    data_offset: u64,
    by_hash: HashMap<String, usize>,
}

#[derive(Default)]
struct ChapterIndexCache {
    order: VecDeque<PathBuf>,
    entries: HashMap<PathBuf, CachedChapterIndex>,
}

impl ChapterIndexCache {
    fn get_or_load(&mut self, path: &Path) -> Option<&CachedChapterIndex> {
        if !self.entries.contains_key(path) {
            let (header, data_offset) = read_chapter_pack_header(path).ok()?;
            let mut by_hash = HashMap::with_capacity(header.sentences.len());
            for (pos, entry) in header.sentences.iter().enumerate() {
                by_hash.entry(entry.text_hash.clone()).or_insert(pos);
            }
            let key = path.to_path_buf();
            self.order.push_back(key.clone());
            self.entries.insert(
                key,
                CachedChapterIndex {
                    header,
                    data_offset,
                    by_hash,
                },
            );
            while self.order.len() > HEADER_CACHE_CAPACITY {
                if let Some(evicted) = self.order.pop_front() {
                    self.entries.remove(&evicted);
                }
            }
        }
        self.entries.get(path)
    }

    fn invalidate_prefix(&mut self, dir: &Path) {
        self.order.retain(|p| !p.starts_with(dir));
        self.entries.retain(|p, _| !p.starts_with(dir));
    }
}

fn index_cache() -> &'static Mutex<ChapterIndexCache> {
    static CACHE: OnceLock<Mutex<ChapterIndexCache>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(ChapterIndexCache::default()))
}

pub fn clear_cache() {
    if let Ok(mut cache) = index_cache().lock() {
        cache.order.clear();
        cache.entries.clear();
    }
}

fn now_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn validate_pack_id(pack_id: &str) -> Result<(), String> {
    if pack_id.len() < 4
        || pack_id.len() > 64
        || !pack_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
    {
        return Err("无效的离线语音标识".to_owned());
    }
    Ok(())
}

pub fn normalize_sentence_hash(text: &str) -> String {
    let mut normalized = String::with_capacity(text.len());
    let mut prev_space = true;
    for ch in text.chars() {
        if ch.is_whitespace() {
            if !prev_space {
                normalized.push(' ');
                prev_space = true;
            }
        } else {
            normalized.push(ch);
            prev_space = false;
        }
    }
    let trimmed = normalized.trim();
    let digest = Sha256::digest(trimmed.as_bytes());
    let hex = format!("{:x}", digest);
    hex[..24].to_owned()
}

pub fn chapter_asset_name(pack_id: &str, chapter_index: usize) -> String {
    format!("plip-audiobook-v1-{pack_id}-ch{chapter_index}.plipaud")
}

pub fn manifest_asset_name(pack_id: &str) -> String {
    format!("plip-audiobook-v1-{pack_id}-manifest.json")
}

/// The folder of the cloud drive that holds the files of one book.
///
/// The offline voice of a book belongs to the folder of that book, next to its
/// translation and its own files.
fn book_cloud_folder(book_id: &str) -> String {
    format!("{}/{}", crate::cloud_paths::BOOKS_FOLDER, crate::cloud_paths::book_hash(book_id))
}

/// A chapter blob for this pack, and not a longer pack id that shares the prefix.
fn is_pack_chapter_asset(name: &str, pack_id: &str) -> bool {
    let prefix = format!("plip-audiobook-v1-{pack_id}-ch");
    let Some(rest) = name.strip_prefix(&prefix) else {
        return false;
    };
    let Some(index) = rest.strip_suffix(".plipaud") else {
        return false;
    };
    !index.is_empty() && index.bytes().all(|b| b.is_ascii_digit())
}

fn packs_root(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("无法访问应用数据目录: {e}"))?
        .join("audiobook_packs");
    fs::create_dir_all(&dir).map_err(|e| format!("无法创建离线语音目录: {e}"))?;
    Ok(dir)
}

fn pack_dir(app: &AppHandle, pack_id: &str) -> Result<PathBuf, String> {
    validate_pack_id(pack_id)?;
    Ok(packs_root(app)?.join(pack_id))
}

fn local_chapter_path(pack_dir: &Path, chapter_index: usize) -> PathBuf {
    pack_dir.join(format!("ch_{chapter_index}.plipaud"))
}

fn encode_chapter_pack(header: &ChapterPackHeader, audio_blob: &[u8]) -> Result<Vec<u8>, String> {
    let header_bytes =
        serde_json::to_vec(header).map_err(|e| format!("离线语音索引序列化失败: {e}"))?;
    let header_len: u32 = header_bytes
        .len()
        .try_into()
        .map_err(|_| "离线语音索引过大".to_owned())?;
    let mut out = Vec::with_capacity(8 + 4 + header_bytes.len() + audio_blob.len());
    out.extend_from_slice(PACK_MAGIC);
    out.extend_from_slice(&header_len.to_be_bytes());
    out.extend_from_slice(&header_bytes);
    out.extend_from_slice(audio_blob);
    Ok(out)
}

fn read_chapter_pack_header(path: &Path) -> Result<(ChapterPackHeader, u64), String> {
    let mut file = File::open(path).map_err(|e| format!("无法打开离线语音: {e}"))?;
    let mut prefix = [0u8; 12];
    file.read_exact(&mut prefix)
        .map_err(|_| "离线语音文件头损坏".to_owned())?;
    if &prefix[..8] != PACK_MAGIC {
        return Err("不支持的离线语音格式".to_owned());
    }
    let header_len = u32::from_be_bytes([prefix[8], prefix[9], prefix[10], prefix[11]]) as usize;
    if header_len == 0 || header_len > MAX_HEADER_BYTES {
        return Err("离线语音索引长度异常".to_owned());
    }
    let mut header_bytes = vec![0u8; header_len];
    file.read_exact(&mut header_bytes)
        .map_err(|_| "离线语音索引读取失败".to_owned())?;
    let header: ChapterPackHeader =
        serde_json::from_slice(&header_bytes).map_err(|_| "离线语音索引解析失败".to_owned())?;
    Ok((header, (12 + header_len) as u64))
}

fn read_sentence_slice(
    path: &Path,
    data_offset: u64,
    entry: &SentenceAudioEntry,
) -> Result<Vec<u8>, String> {
    let mut file = File::open(path).map_err(|e| format!("无法读取离线语音: {e}"))?;
    file.seek(SeekFrom::Start(data_offset + entry.offset))
        .map_err(|e| format!("无法定位离线语音片段: {e}"))?;
    let mut buf = vec![0u8; entry.length as usize];
    file.read_exact(&mut buf)
        .map_err(|e| format!("离线语音片段读取失败: {e}"))?;
    Ok(buf)
}

#[cfg(desktop)]
fn transcode_wav_to_mp3(app: &AppHandle, wav_bytes: &[u8]) -> Option<Vec<u8>> {
    use std::io::Write;
    use std::process::{Command, Stdio};
    let ffmpeg = crate::youtube::sidecar_path(app, &["ffmpeg", "ffmpeg.exe"])?;
    let mut cmd = Command::new(ffmpeg);
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    let mut child = cmd
        .args([
            "-hide_banner",
            "-loglevel",
            "error",
            "-f",
            "wav",
            "-i",
            "pipe:0",
            "-ac",
            "1",
            "-ar",
            "24000",
            "-c:a",
            "libmp3lame",
            "-b:a",
            "32k",
            "-f",
            "mp3",
            "pipe:1",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let wav_owned = wav_bytes.to_vec();
    let writer = child.stdin.take().map(|mut stdin| {
        std::thread::spawn(move || {
            let _ = stdin.write_all(&wav_owned);
        })
    });
    let output = child.wait_with_output().ok()?;
    if let Some(handle) = writer {
        let _ = handle.join();
    }
    if output.status.success() && !output.stdout.is_empty() {
        Some(output.stdout)
    } else {
        None
    }
}

#[cfg(not(desktop))]
fn transcode_wav_to_mp3(_app: &AppHandle, _wav_bytes: &[u8]) -> Option<Vec<u8>> {
    None
}

fn read_manifest(dir: &Path) -> Option<OfflineAudiobookManifest> {
    let raw = fs::read_to_string(dir.join("manifest.json")).ok()?;
    serde_json::from_str(&raw).ok()
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct BuildChapterProgressPayload {
    pack_id: String,
    book_id: String,
    chapter_index: usize,
    completed_sentences: usize,
    total_sentences: usize,
}

fn build_generations() -> &'static Mutex<HashMap<String, u64>> {
    static GENERATIONS: OnceLock<Mutex<HashMap<String, u64>>> = OnceLock::new();
    GENERATIONS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn current_build_generation(pack_id: &str) -> u64 {
    build_generations()
        .lock()
        .ok()
        .and_then(|map| map.get(pack_id).copied())
        .unwrap_or(0)
}

fn bump_build_generation(pack_id: &str) -> u64 {
    if let Ok(mut map) = build_generations().lock() {
        let entry = map.entry(pack_id.to_owned()).or_insert(0);
        *entry = entry.wrapping_add(1);
        *entry
    } else {
        0
    }
}

/// Cancel any in-flight `offline_audiobook_build_and_upload_chapter` synthesis
/// for `pack_id` so the user's cancel button stops background TTS promptly.
#[tauri::command]
pub fn offline_audiobook_cancel_build(pack_id: String) -> Result<(), String> {
    validate_pack_id(&pack_id)?;
    bump_build_generation(&pack_id);
    Ok(())
}

fn summarize_pack_dir(dir: &Path) -> Option<LocalAudiobookPackSummary> {
    let manifest = read_manifest(dir)?;
    let mut downloaded_chapters = Vec::new();
    let mut local_bytes = 0u64;
    for ch in &manifest.chapters {
        let path = local_chapter_path(dir, ch.chapter_index);
        if let Ok(meta) = fs::metadata(&path) {
            if meta.is_file() && meta.len() > 12 {
                downloaded_chapters.push(ch.chapter_index);
                local_bytes += meta.len();
            }
        }
    }
    let available_chapters: Vec<usize> = manifest.chapters.iter().map(|c| c.chapter_index).collect();
    let complete = if manifest.finalized {
        !available_chapters.is_empty() && downloaded_chapters.len() >= available_chapters.len()
    } else {
        let expected_chapters = manifest.total_chapters.max(available_chapters.len());
        expected_chapters > 0 && downloaded_chapters.len() >= expected_chapters
    };
    Some(LocalAudiobookPackSummary {
        pack_id: manifest.pack_id,
        book_id: manifest.book_id,
        book_title: manifest.book_title,
        engine: manifest.engine,
        voice: manifest.voice,
        voice_label: manifest.voice_label,
        language: manifest.language,
        mime: manifest.mime,
        downloaded_chapters,
        available_chapters,
        total_chapters: manifest.total_chapters,
        local_bytes,
        total_bytes: manifest.total_bytes,
        complete,
        updated_at: manifest.updated_at,
    })
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadSentenceRequest {
    pub book_id: String,
    pub chapter_index: usize,
    pub text: String,
    pub language: Option<String>,
    pub preferred_voice: Option<String>,
    pub preferred_pack_id: Option<String>,
    pub sentence_index: Option<usize>,
}

pub struct SentenceLookup<'a> {
    pub book_id: &'a str,
    pub chapter_index: usize,
    pub language: Option<&'a str>,
    pub preferred_voice: Option<&'a str>,
    pub preferred_pack_id: Option<&'a str>,
    pub sentence_index: Option<usize>,
    pub text: &'a str,
}

/// Fast O(1) lookup for a sentence's pre-synthesized audio bytes inside any
/// locally downloaded offline audiobook pack matching the book/chapter/language.
/// Used by both desktop/mobile WebView playback and iOS native AVAudioPlayer.
pub fn lookup_local_sentence_audio(
    app: &AppHandle,
    query: SentenceLookup<'_>,
) -> Option<(Vec<u8>, String, String)> {
    let root = packs_root(app).ok()?;
    let entries = fs::read_dir(root).ok()?;
    let mut candidates: Vec<(i32, PathBuf, OfflineAudiobookManifest)> = Vec::new();
    for entry in entries.flatten() {
        let dir = entry.path();
        if !dir.is_dir() {
            continue;
        }
        let Some(manifest) = read_manifest(&dir) else {
            continue;
        };
        if manifest.book_id != query.book_id {
            continue;
        }
        if manifest.language.as_deref() != query.language {
            continue;
        }
        let ch_path = local_chapter_path(&dir, query.chapter_index);
        if !ch_path.is_file() {
            continue;
        }
        let mut score = 0;
        if let Some(pid) = query.preferred_pack_id {
            if manifest.pack_id == pid {
                score += 100;
            }
        }
        if let Some(voice) = query.preferred_voice {
            if manifest.voice == voice {
                score += 50;
            }
        }
        candidates.push((score, ch_path, manifest));
    }
    candidates.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.2.updated_at.cmp(&a.2.updated_at)));
    let text_hash = normalize_sentence_hash(query.text);

    for (_score, ch_path, manifest) in candidates {
        let lookup = {
            let mut guard = index_cache().lock().ok()?;
            let cached = guard.get_or_load(&ch_path)?;
            let matched = query
                .sentence_index
                .and_then(|idx| cached.header.sentences.get(idx))
                .filter(|s| s.text_hash == text_hash)
                .or_else(|| {
                    cached
                        .by_hash
                        .get(&text_hash)
                        .and_then(|&pos| cached.header.sentences.get(pos))
                });
            matched.map(|entry| (cached.data_offset, entry.clone(), cached.header.mime.clone()))
        };
        if let Some((data_offset, entry, mime)) = lookup {
            if let Ok(bytes) = read_sentence_slice(&ch_path, data_offset, &entry) {
                if !bytes.is_empty() {
                    return Some((bytes, mime, manifest.pack_id));
                }
            }
        }
    }
    None
}

/// Desktop command: synthesize all sentences of one chapter, compress WAV -> 32kbps MP3
/// via bundled ffmpeg, write the `.plipaud` chapter bundle locally, and upload it to
/// the user's connected cloud drive.
#[tauri::command]
pub async fn offline_audiobook_build_and_upload_chapter(
    app: AppHandle,
    local_tts_state: tauri::State<'_, crate::local_tts::LocalTtsState>,
    request: BuildChapterRequest,
) -> Result<OfflineAudiobookChapterInfo, String> {
    validate_pack_id(&request.pack_id)?;
    let dir = pack_dir(&app, &request.pack_id)?;
    fs::create_dir_all(&dir).map_err(|e| format!("无法创建离线语音目录: {e}"))?;

    let mut entries = Vec::with_capacity(request.sentences.len());
    let mut blob = Vec::new();
    let mut has_wav_fallback = false;
    let use_local = request.engine == "local_zipvoice";
    let fallback_edge = request
        .fallback_edge_voice
        .as_deref()
        .unwrap_or("zh-CN-XiaoxiaoNeural");

    let build_gen = current_build_generation(&request.pack_id);
    let total_sentences = request
        .sentences
        .iter()
        .filter(|s| !s.text.trim().is_empty())
        .count();
    let mut completed_sentences = 0usize;

    // Overlap sentence `i`'s ffmpeg MP3 transcode with sentence `i+1`'s neural
    // ZipVoice synthesis so ffmpeg never stalls the TTS pipeline.
    type PendingTranscode = (
        usize,
        usize,
        String,
        tauri::async_runtime::JoinHandle<(Vec<u8>, bool)>,
    );
    async fn flush_pending(
        pending: Option<PendingTranscode>,
        app: &AppHandle,
        request: &BuildChapterRequest,
        total_sentences: usize,
        blob: &mut Vec<u8>,
        entries: &mut Vec<SentenceAudioEntry>,
        has_wav_fallback: &mut bool,
        completed_sentences: &mut usize,
    ) -> Result<(), String> {
        let Some((index, block_index, text_hash, handle)) = pending else {
            return Ok(());
        };
        let (clip_bytes, used_fallback) = handle
            .await
            .map_err(|e| format!("音频压缩失败: {e}"))?;
        if used_fallback {
            *has_wav_fallback = true;
        }
        let offset = blob.len() as u64;
        let length = u32::try_from(clip_bytes.len()).map_err(|_| "单句音频过大".to_owned())?;
        blob.extend_from_slice(&clip_bytes);
        entries.push(SentenceAudioEntry {
            index,
            block_index,
            text_hash,
            offset,
            length,
        });
        *completed_sentences += 1;
        let _ = app.emit(
            "offline-audiobook-build-progress",
            BuildChapterProgressPayload {
                pack_id: request.pack_id.clone(),
                book_id: request.book_id.clone(),
                chapter_index: request.chapter_index,
                completed_sentences: *completed_sentences,
                total_sentences,
            },
        );
        Ok(())
    }

    let mut pending_transcode: Option<PendingTranscode> = None;

    for sentence in &request.sentences {
        if current_build_generation(&request.pack_id) != build_gen {
            return Err("离线语音生成已取消".to_owned());
        }
        let trimmed = sentence.text.trim();
        if trimmed.is_empty() {
            continue;
        }
        if use_local && !crate::edge_tts::is_non_zh_en_script(trimmed) {
            let pack_id_check = request.pack_id.clone();
            let wav = crate::local_tts::synthesize_wav_bytes_background_cancellable(
                &app,
                &local_tts_state,
                trimmed,
                &request.voice,
                request.custom_prompt_text.as_deref(),
                request.num_steps,
                move || current_build_generation(&pack_id_check) == build_gen,
            )
            .await
            .map_err(|err| {
                if current_build_generation(&request.pack_id) != build_gen {
                    "离线语音生成已取消".to_owned()
                } else {
                    err
                }
            })?;
            flush_pending(
                pending_transcode.take(),
                &app,
                &request,
                total_sentences,
                &mut blob,
                &mut entries,
                &mut has_wav_fallback,
                &mut completed_sentences,
            )
            .await?;
            let app_clone = app.clone();
            let handle = tauri::async_runtime::spawn_blocking(move || {
                match transcode_wav_to_mp3(&app_clone, &wav) {
                    Some(mp3) => (mp3, false),
                    None => (wav, true),
                }
            });
            pending_transcode = Some((
                sentence.index,
                sentence.block_index,
                normalize_sentence_hash(trimmed),
                handle,
            ));
        } else {
            flush_pending(
                pending_transcode.take(),
                &app,
                &request,
                total_sentences,
                &mut blob,
                &mut entries,
                &mut has_wav_fallback,
                &mut completed_sentences,
            )
            .await?;
            let edge_voice = if use_local {
                fallback_edge
            } else {
                request.voice.as_str()
            };
            let clip_bytes = crate::edge_tts::synthesize_native(trimmed, edge_voice, 1.0).await?;
            let offset = blob.len() as u64;
            let length = u32::try_from(clip_bytes.len()).map_err(|_| "单句音频过大".to_owned())?;
            blob.extend_from_slice(&clip_bytes);
            entries.push(SentenceAudioEntry {
                index: sentence.index,
                block_index: sentence.block_index,
                text_hash: normalize_sentence_hash(trimmed),
                offset,
                length,
            });
            completed_sentences += 1;
            let _ = app.emit(
                "offline-audiobook-build-progress",
                BuildChapterProgressPayload {
                    pack_id: request.pack_id.clone(),
                    book_id: request.book_id.clone(),
                    chapter_index: request.chapter_index,
                    completed_sentences,
                    total_sentences,
                },
            );
        }
    }
    flush_pending(
        pending_transcode.take(),
        &app,
        &request,
        total_sentences,
        &mut blob,
        &mut entries,
        &mut has_wav_fallback,
        &mut completed_sentences,
    )
    .await?;

    if current_build_generation(&request.pack_id) != build_gen {
        return Err("离线语音生成已取消".to_owned());
    }

    let mime = if has_wav_fallback {
        "audio/wav".to_owned()
    } else {
        "audio/mpeg".to_owned()
    };
    let header = ChapterPackHeader {
        version: 1,
        pack_id: request.pack_id.clone(),
        book_id: request.book_id.clone(),
        chapter_index: request.chapter_index,
        mime,
        sentences: entries,
    };
    let packed = encode_chapter_pack(&header, &blob)?;
    let bytes = packed.len() as u64;
    let local_path = local_chapter_path(&dir, request.chapter_index);
    let tmp_path = dir.join(format!("ch_{}.plipaud.tmp", request.chapter_index));
    fs::write(&tmp_path, &packed).map_err(|e| format!("写入本地离线语音失败: {e}"))?;
    fs::rename(&tmp_path, &local_path).map_err(|e| format!("保存本地离线语音失败: {e}"))?;
    if let Ok(mut cache) = index_cache().lock() {
        cache.invalidate_prefix(&dir);
    }

    let asset_name = chapter_asset_name(&request.pack_id, request.chapter_index);
    if request.upload_to_cloud.unwrap_or(true) {
        let folder = book_cloud_folder(&request.book_id);
        crate::cloud_library::upload_named_asset_in(&app, &folder, &asset_name, packed).await?;
    }

    Ok(OfflineAudiobookChapterInfo {
        chapter_index: request.chapter_index,
        title: request.chapter_title,
        sentence_count: header.sentences.len(),
        bytes,
        asset_name,
        updated_at: now_millis(),
    })
}

/// Save a pack manifest locally and upload it to the connected cloud drive.
#[tauri::command]
pub async fn offline_audiobook_save_manifest(
    app: AppHandle,
    manifest: OfflineAudiobookManifest,
    upload_to_cloud: Option<bool>,
) -> Result<LocalAudiobookPackSummary, String> {
    validate_pack_id(&manifest.pack_id)?;
    let dir = pack_dir(&app, &manifest.pack_id)?;
    fs::create_dir_all(&dir).map_err(|e| format!("无法创建离线语音目录: {e}"))?;
    let json = serde_json::to_vec_pretty(&manifest).map_err(|e| format!("清单序列化失败: {e}"))?;
    fs::write(dir.join("manifest.json"), &json).map_err(|e| format!("写入离线语音清单失败: {e}"))?;
    if upload_to_cloud.unwrap_or(true) {
        let name = manifest_asset_name(&manifest.pack_id);
        let folder = book_cloud_folder(&manifest.book_id);
        crate::cloud_library::upload_named_asset_in(&app, &folder, &name, json).await?;
    }
    summarize_pack_dir(&dir).ok_or_else(|| "无法读取离线语音状态".to_owned())
}

/// Download a desktop-generated audiobook pack (manifest + chapters) from the
/// user's cloud drive into local app storage for 100% offline playback.
#[tauri::command]
pub async fn offline_audiobook_download_pack(
    app: AppHandle,
    pack_id: String,
    chapter_indices: Option<Vec<usize>>,
) -> Result<LocalAudiobookPackSummary, String> {
    validate_pack_id(&pack_id)?;
    let dir = pack_dir(&app, &pack_id)?;
    fs::create_dir_all(&dir).map_err(|e| format!("无法创建离线语音目录: {e}"))?;

    let remote_manifest_name = manifest_asset_name(&pack_id);
    // The offline voice of a book lives in the folder of that book, so the
    // drive is asked where the pack was put.
    let folder = crate::cloud_library::find_named_asset_folder(&app, &remote_manifest_name)
        .await?
        .unwrap_or_default();
    let manifest_bytes =
        crate::cloud_library::download_named_asset_in(&app, &folder, &remote_manifest_name)
            .await?
            .ok_or_else(|| "云端尚未找到该离线语音，请先在电脑端完成生成".to_owned())?;
    let manifest: OfflineAudiobookManifest =
        serde_json::from_slice(&manifest_bytes).map_err(|_| "云端离线语音清单损坏".to_owned())?;
    fs::write(dir.join("manifest.json"), &manifest_bytes)
        .map_err(|e| format!("保存本地离线语音清单失败: {e}"))?;

    let selected: Vec<OfflineAudiobookChapterInfo> = match chapter_indices {
        Some(ref list) if !list.is_empty() => manifest
            .chapters
            .iter()
            .filter(|ch| list.contains(&ch.chapter_index))
            .cloned()
            .collect(),
        _ => manifest.chapters.clone(),
    };
    let total = selected.len();
    let total_bytes: u64 = selected.iter().map(|c| c.bytes).sum();

    let _ = app.emit(
        "offline-audiobook-download-progress",
        DownloadProgressPayload {
            pack_id: pack_id.clone(),
            book_id: manifest.book_id.clone(),
            completed: 0,
            total,
            downloaded_bytes: 0,
            total_bytes,
        },
    );

    let sem = Arc::new(tokio::sync::Semaphore::new(4));
    let completed = Arc::new(AtomicUsize::new(0));
    let downloaded_bytes = Arc::new(AtomicU64::new(0));
    let mut set = tokio::task::JoinSet::new();

    for ch in selected {
        let sem = Arc::clone(&sem);
        let completed = Arc::clone(&completed);
        let downloaded_bytes = Arc::clone(&downloaded_bytes);
        let app = app.clone();
        let dir = dir.clone();
        let pack_id = pack_id.clone();
        let book_id = manifest.book_id.clone();
        let folder = folder.clone();
        set.spawn(async move {
            let _permit = sem.acquire_owned().await.map_err(|_| "下载已中止".to_owned())?;
            let target = local_chapter_path(&dir, ch.chapter_index);
            let already_present = fs::metadata(&target)
                .map(|m| m.is_file() && m.len() == ch.bytes && ch.bytes > 12)
                .unwrap_or(false);
            if !already_present {
                let bytes = crate::cloud_library::download_named_asset_in(&app, &folder, &ch.asset_name)
                    .await?
                    .ok_or_else(|| format!("缺少第 {} 章离线语音文件", ch.chapter_index + 1))?;
                let tmp = dir.join(format!("ch_{}.plipaud.tmp", ch.chapter_index));
                let write_target = target.clone();
                tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
                    fs::write(&tmp, &bytes).map_err(|e| format!("写入本地章节语音失败: {e}"))?;
                    fs::rename(&tmp, &write_target).map_err(|e| format!("保存本地章节语音失败: {e}"))?;
                    Ok(())
                })
                .await
                .map_err(|e| format!("保存本地章节语音失败: {e}"))??;
            }
            let done = completed.fetch_add(1, Ordering::SeqCst) + 1;
            let bytes_now = downloaded_bytes.fetch_add(ch.bytes, Ordering::SeqCst) + ch.bytes;
            let _ = app.emit(
                "offline-audiobook-download-progress",
                DownloadProgressPayload {
                    pack_id,
                    book_id,
                    completed: done,
                    total,
                    downloaded_bytes: bytes_now,
                    total_bytes,
                },
            );
            Ok::<(), String>(())
        });
    }

    while let Some(res) = set.join_next().await {
        match res {
            Ok(Ok(())) => {}
            Ok(Err(err)) => {
                set.abort_all();
                return Err(err);
            }
            Err(err) => {
                set.abort_all();
                return Err(format!("下载任务异常: {err}"));
            }
        }
    }

    if let Ok(mut cache) = index_cache().lock() {
        cache.invalidate_prefix(&dir);
    }
    summarize_pack_dir(&dir).ok_or_else(|| "离线语音下载后校验失败".to_owned())
}

/// List all locally downloaded offline audiobook packs (optionally filtered by book_id).
#[tauri::command]
pub async fn offline_audiobook_list_local(
    app: AppHandle,
    book_id: Option<String>,
) -> Result<Vec<LocalAudiobookPackSummary>, String> {
    let root = packs_root(&app)?;
    let mut out = Vec::new();
    if let Ok(entries) = fs::read_dir(root) {
        for entry in entries.flatten() {
            let dir = entry.path();
            if !dir.is_dir() {
                continue;
            }
            if let Some(summary) = summarize_pack_dir(&dir) {
                if book_id.as_deref().is_none_or(|id| summary.book_id == id) {
                    out.push(summary);
                }
            }
        }
    }
    out.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
    Ok(out)
}

/// Return the local manifest for a pack filtered to chapters whose `.plipaud`
/// file actually exists on disk, enabling fast chapter-level resume on desktop.
#[tauri::command]
pub async fn offline_audiobook_get_manifest(
    app: AppHandle,
    pack_id: String,
) -> Result<Option<OfflineAudiobookManifest>, String> {
    validate_pack_id(&pack_id)?;
    let dir = pack_dir(&app, &pack_id)?;
    let Some(mut manifest) = read_manifest(&dir) else {
        return Ok(None);
    };
    manifest.chapters.retain(|ch| {
        let path = local_chapter_path(&dir, ch.chapter_index);
        fs::metadata(&path)
            .map(|m| m.is_file() && m.len() == ch.bytes && ch.bytes > 12)
            .unwrap_or(false)
    });
    manifest.total_bytes = manifest.chapters.iter().map(|c| c.bytes).sum();
    Ok(Some(manifest))
}

/// A desktop-prepared audiobook pack discovered in the connected cloud drive,
/// summarized against what is already downloaded locally. Lets phones surface
/// "desktop generated this for you in the cloud" even when the live device bus
/// or sync loop has not delivered the pack yet.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudAudiobookPackSummary {
    pub pack_id: String,
    pub book_id: String,
    pub book_title: String,
    pub engine: String,
    pub voice: String,
    pub voice_label: String,
    pub language: Option<String>,
    pub mime: String,
    pub total_chapters: usize,
    pub total_bytes: u64,
    pub finalized: bool,
    pub updated_at: u64,
    pub downloaded_chapters: Vec<usize>,
    pub missing_chapters: Vec<usize>,
    pub local_bytes: u64,
    pub complete: bool,
}

/// Extract `pack_id` from a manifest asset name like
/// `plip-audiobook-v1-<pack_id>-manifest.json`.
fn parse_manifest_asset_name(name: &str) -> Option<&str> {
    let rest = name.strip_prefix("plip-audiobook-v1-")?;
    let pack_id = rest.strip_suffix("-manifest.json")?;
    validate_pack_id(pack_id).ok()?;
    Some(pack_id)
}

/// List desktop-generated audiobook packs waiting in the connected cloud drive
/// (optionally filtered by book_id), each compared against local storage so the
/// caller knows which chapters are still missing.
#[tauri::command]
pub async fn offline_audiobook_list_cloud(
    app: AppHandle,
    book_id: Option<String>,
) -> Result<Vec<CloudAudiobookPackSummary>, String> {
    let names = crate::cloud_library::list_named_assets(&app).await?;
    let local_packs: HashMap<String, LocalAudiobookPackSummary> = {
        let app_clone = app.clone();
        tauri::async_runtime::spawn_blocking(move || match packs_root(&app_clone) {
            Ok(root) => {
                let mut map = HashMap::new();
                if let Ok(entries) = fs::read_dir(root) {
                    for entry in entries.flatten() {
                        let dir = entry.path();
                        if dir.is_dir() {
                            if let Some(summary) = summarize_pack_dir(&dir) {
                                map.insert(summary.pack_id.clone(), summary);
                            }
                        }
                    }
                }
                map
            }
            Err(_) => HashMap::new(),
        })
        .await
        .map_err(|e| format!("读取本地离线语音失败: {e}"))?
    };

    let mut manifest_targets: Vec<(String, String, String)> = Vec::new();
    let mut seen_packs: std::collections::HashSet<String> = std::collections::HashSet::new();
    for path in names {
        let Some(file_name) = path.rsplit('/').next() else {
            continue;
        };
        let Some(pack_id) = parse_manifest_asset_name(file_name) else {
            continue;
        };
        if seen_packs.insert(pack_id.to_owned()) {
            let folder = match path.rfind('/') {
                Some(index) => path[..index].to_owned(),
                None => String::new(),
            };
            manifest_targets.push((pack_id.to_owned(), file_name.to_owned(), folder));
        }
    }

    let sem = Arc::new(tokio::sync::Semaphore::new(6));
    let mut set = tokio::task::JoinSet::new();
    for (pack_id, name, folder) in manifest_targets {
        let sem = Arc::clone(&sem);
        let app = app.clone();
        set.spawn(async move {
            let _permit = sem.acquire_owned().await.ok()?;
            let manifest_bytes = crate::cloud_library::download_named_asset_in(&app, &folder, &name)
                .await
                .ok()
                .flatten()?;
            let manifest: OfflineAudiobookManifest = serde_json::from_slice(&manifest_bytes).ok()?;
            Some((pack_id, manifest))
        });
    }

    let mut out = Vec::new();
    while let Some(res) = set.join_next().await {
        let Ok(Some((pack_id, manifest))) = res else {
            continue;
        };
        if book_id.as_deref().is_some_and(|id| manifest.book_id != id) {
            continue;
        }
        let local = local_packs.get(&pack_id);
        let downloaded_chapters: Vec<usize> = local
            .map(|summary| summary.downloaded_chapters.clone())
            .unwrap_or_default();
        let local_bytes = local.map(|summary| summary.local_bytes).unwrap_or(0);
        let missing_chapters: Vec<usize> = manifest
            .chapters
            .iter()
            .map(|ch| ch.chapter_index)
            .filter(|idx| {
                local
                    .map(|summary| !summary.downloaded_chapters.contains(idx))
                    .unwrap_or(true)
            })
            .collect();
        let complete = if manifest.finalized {
            missing_chapters.is_empty() && !manifest.chapters.is_empty()
        } else {
            let expected = manifest.total_chapters.max(manifest.chapters.len());
            expected > 0 && downloaded_chapters.len() >= expected
        };
        out.push(CloudAudiobookPackSummary {
            pack_id: pack_id.to_owned(),
            book_id: manifest.book_id,
            book_title: manifest.book_title,
            engine: manifest.engine,
            voice: manifest.voice,
            voice_label: manifest.voice_label,
            language: manifest.language,
            mime: manifest.mime,
            total_chapters: manifest.total_chapters,
            total_bytes: manifest.total_bytes,
            finalized: manifest.finalized,
            updated_at: manifest.updated_at,
            downloaded_chapters,
            missing_chapters,
            local_bytes,
            complete,
        });
    }
    out.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
    Ok(out)
}

/// Delete a locally downloaded offline audiobook pack (and optionally its cloud assets).
#[tauri::command]
pub async fn offline_audiobook_delete_pack(
    app: AppHandle,
    pack_id: String,
    delete_cloud: Option<bool>,
) -> Result<(), String> {
    validate_pack_id(&pack_id)?;
    let dir = pack_dir(&app, &pack_id)?;
    let manifest = read_manifest(&dir);
    if delete_cloud.unwrap_or(false) {
        // Cloud-only packs have no local manifest. List the drive so chapter
        // blobs are removed with the manifest, not left behind.
        let listed = crate::cloud_library::list_named_assets(&app).await?;
        let manifest_name = manifest_asset_name(&pack_id);
        let mut paths: Vec<String> = Vec::new();
        let mut folder = String::new();
        for path in listed {
            let Some(file_name) = path.rsplit('/').next() else {
                continue;
            };
            if file_name == manifest_name {
                folder = match path.rfind('/') {
                    Some(index) => path[..index].to_owned(),
                    None => String::new(),
                };
                paths.push(path);
            } else if is_pack_chapter_asset(file_name, &pack_id) {
                paths.push(path);
            }
        }
        if let Some(manifest) = manifest.as_ref() {
            for chapter in &manifest.chapters {
                let file_name = chapter
                    .asset_name
                    .rsplit('/')
                    .next()
                    .unwrap_or(&chapter.asset_name);
                paths.push(crate::cloud_paths::folder_path(&folder, file_name));
            }
        }
        paths.push(crate::cloud_paths::folder_path(&folder, &manifest_name));
        paths.sort();
        paths.dedup();
        for path in paths {
            crate::cloud_library::delete_named_asset_path(&app, &path).await?;
        }
    }
    if dir.exists() {
        fs::remove_dir_all(&dir).map_err(|e| format!("删除本地离线语音失败: {e}"))?;
    }
    if let Ok(mut cache) = index_cache().lock() {
        cache.invalidate_prefix(&dir);
    }
    Ok(())
}

/// Read a single sentence's audio clip from a locally downloaded offline audiobook pack
/// as a data URL for direct `<audio>` playback (works 100% offline with zero TTS inference).
#[tauri::command]
pub async fn offline_audiobook_read_sentence(
    app: AppHandle,
    request: ReadSentenceRequest,
) -> Result<Option<OfflineSentenceAudioResult>, String> {
    let result = tauri::async_runtime::spawn_blocking(move || {
        lookup_local_sentence_audio(
            &app,
            SentenceLookup {
                book_id: &request.book_id,
                chapter_index: request.chapter_index,
                language: request.language.as_deref(),
                preferred_voice: request.preferred_voice.as_deref(),
                preferred_pack_id: request.preferred_pack_id.as_deref(),
                sentence_index: request.sentence_index,
                text: &request.text,
            },
        )
    })
    .await
    .map_err(|e| format!("读取离线语音失败: {e}"))?;

    Ok(result.map(|(bytes, mime, pack_id)| {
        let encoded = base64::engine::general_purpose::STANDARD.encode(bytes);
        OfflineSentenceAudioResult {
            data_url: format!("data:{mime};base64,{encoded}"),
            mime,
            pack_id,
        }
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chapter_asset_match_does_not_cross_pack_ids() {
        let pack = "ab12";
        assert!(is_pack_chapter_asset(
            "plip-audiobook-v1-ab12-ch0.plipaud",
            pack
        ));
        assert!(is_pack_chapter_asset(
            "plip-audiobook-v1-ab12-ch12.plipaud",
            pack
        ));
        assert!(!is_pack_chapter_asset(
            "plip-audiobook-v1-ab12-ch9-ch0.plipaud",
            pack
        ));
        assert!(!is_pack_chapter_asset(
            "plip-audiobook-v1-ab12-manifest.json",
            pack
        ));
    }

    #[test]
    fn pack_round_trip_and_random_access_seek() {
        let dir = tempfile::tempdir().unwrap();
        let clip_a = b"FAKE_MP3_FRAME_A_1234567890".to_vec();
        let clip_b = b"FAKE_MP3_FRAME_B_ABCDEFGHIJKLMN".to_vec();
        let mut blob = Vec::new();
        let entry_a = SentenceAudioEntry {
            index: 0,
            block_index: 1,
            text_hash: normalize_sentence_hash("Hello   world."),
            offset: 0,
            length: clip_a.len() as u32,
        };
        blob.extend_from_slice(&clip_a);
        let entry_b = SentenceAudioEntry {
            index: 1,
            block_index: 2,
            text_hash: normalize_sentence_hash("Second sentence!"),
            offset: blob.len() as u64,
            length: clip_b.len() as u32,
        };
        blob.extend_from_slice(&clip_b);

        let header = ChapterPackHeader {
            version: 1,
            pack_id: "ab_0123456789abcdef".to_owned(),
            book_id: "book-1".to_owned(),
            chapter_index: 0,
            mime: "audio/mpeg".to_owned(),
            sentences: vec![entry_a.clone(), entry_b.clone()],
        };
        let packed = encode_chapter_pack(&header, &blob).unwrap();
        let file_path = dir.path().join("ch_0.plipaud");
        fs::write(&file_path, &packed).unwrap();

        let (decoded, data_offset) = read_chapter_pack_header(&file_path).unwrap();
        assert_eq!(decoded.sentences.len(), 2);
        assert_eq!(
            normalize_sentence_hash("Hello world."),
            decoded.sentences[0].text_hash
        );
        let got_b = read_sentence_slice(&file_path, data_offset, &decoded.sentences[1]).unwrap();
        assert_eq!(got_b, clip_b);
        let got_a = read_sentence_slice(&file_path, data_offset, &decoded.sentences[0]).unwrap();
        assert_eq!(got_a, clip_a);
    }

    #[test]
    fn summarize_pack_dir_distinguishes_in_progress_and_finalized_packs() {
        let dir = tempfile::tempdir().unwrap();
        let make_chapter = |idx: usize| OfflineAudiobookChapterInfo {
            chapter_index: idx,
            title: format!("Chapter {idx}"),
            sentence_count: 5,
            bytes: 128,
            asset_name: chapter_asset_name("ab_0123456789abcdef", idx),
            updated_at: 1,
        };
        // Write two valid chapter files (> 12 bytes) on disk.
        fs::write(local_chapter_path(dir.path(), 0), vec![1u8; 64]).unwrap();
        fs::write(local_chapter_path(dir.path(), 1), vec![1u8; 64]).unwrap();

        // 2 of 5 chapters written while generation is still running -> NOT complete.
        let partial = OfflineAudiobookManifest {
            version: 1,
            pack_id: "ab_0123456789abcdef".to_owned(),
            book_id: "book-1".to_owned(),
            book_title: "Test".to_owned(),
            engine: "local_zipvoice".to_owned(),
            voice: "tw-female".to_owned(),
            voice_label: "台湾女声".to_owned(),
            language: Some("zh-CN".to_owned()),
            mime: "audio/mpeg".to_owned(),
            total_chapters: 5,
            total_bytes: 256,
            updated_at: 1,
            finalized: false,
            chapters: vec![make_chapter(0), make_chapter(1)],
        };
        fs::write(
            dir.path().join("manifest.json"),
            serde_json::to_vec(&partial).unwrap(),
        )
        .unwrap();
        let summary = summarize_pack_dir(dir.path()).unwrap();
        assert!(!summary.complete);
        assert_eq!(summary.downloaded_chapters.len(), 2);
        assert_eq!(summary.total_chapters, 5);

        // Finalized with 2 non-empty chapters (e.g. other 3 chapters had no text) -> complete.
        let finalized = OfflineAudiobookManifest {
            finalized: true,
            ..partial.clone()
        };
        fs::write(
            dir.path().join("manifest.json"),
            serde_json::to_vec(&finalized).unwrap(),
        )
        .unwrap();
        let summary_done = summarize_pack_dir(dir.path()).unwrap();
        assert!(summary_done.complete);

        // Finalized with 3 available chapters but only 2 downloaded locally -> NOT complete.
        let partial_mobile = OfflineAudiobookManifest {
            finalized: true,
            chapters: vec![make_chapter(0), make_chapter(1), make_chapter(2)],
            ..partial
        };
        fs::write(
            dir.path().join("manifest.json"),
            serde_json::to_vec(&partial_mobile).unwrap(),
        )
        .unwrap();
        let summary_mobile = summarize_pack_dir(dir.path()).unwrap();
        assert!(!summary_mobile.complete);
    }
}

#[cfg(test)]
pub(crate) fn dropbox_test_pack(header: &ChapterPackHeader, bytes: &[u8]) -> Result<Vec<u8>, String> {
    encode_chapter_pack(header, bytes)
}

#[cfg(test)]
pub(crate) fn dropbox_test_read_clip(path: &Path, book: &str, text: &str) -> Result<Vec<u8>, String> {
    let (header, offset) = read_chapter_pack_header(path)?;
    if header.book_id != book { return Err("wrong audiobook book".to_owned()); }
    let hash = normalize_sentence_hash(text);
    let sentence = header.sentences.iter().find(|entry| entry.text_hash == hash).ok_or("missing sentence")?;
    read_sentence_slice(path, offset, sentence)
}
