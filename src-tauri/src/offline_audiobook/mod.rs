//! Desktop-generated, cloud-synced, 100% offline audiobook packs.
//!
//! Desktop synthesizes chapter sentences (ZipVoice HD compressed via bundled
//! ffmpeg into 32 kbps MP3, or Edge TTS native MP3) and bundles each chapter
//! into a single compact binary file (`PLIPAUD1` header + concatenated MP3 clips)
//! uploaded as an independent cloud asset so it never
//! bloats the main library sync snapshot.
//!
//! Phones (iOS / Android) and desktops download the manifest + chapter packs
//! locally into `<app_data_dir>/audiobook_packs/<pack_id>/` and play sentences
//! in O(1) seek time completely offline, with zero neural inference and full
//! sentence-level highlight & iOS Lock Screen support.

use base64::Engine;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet, VecDeque};
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::{
    atomic::{AtomicU64, AtomicUsize, Ordering},
    Arc, Mutex, OnceLock,
};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager};

const PACK_MAGIC: &[u8; 8] = b"PLIPAUD1";
const PART_MAGIC: &[u8; 8] = b"PLIPPRT1";
const PART_RECORD_END: &[u8; 4] = b"ENDR";
const MAX_HEADER_BYTES: usize = 8 * 1024 * 1024;
const MAX_PART_META_BYTES: usize = 64 * 1024;
const MAX_SENTENCE_AUDIO_BYTES: u32 = 16 * 1024 * 1024;
const HEADER_CACHE_CAPACITY: usize = 8;
const EDGE_PACK_CONCURRENCY: usize = 3;
const ADAPTIVE_COOLDOWN_STEPS_MS: [u64; 4] = [600, 1_200, 2_000, 3_000];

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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quality: Option<String>,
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
    #[serde(skip_serializing_if = "Option::is_none")]
    pub quality: Option<String>,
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

#[derive(Clone)]
struct IndexedPack {
    pack_id: String,
    book_id: String,
    language: Option<String>,
    voice: String,
    engine: String,
    quality: Option<String>,
    updated_at: u64,
    dir: PathBuf,
    chapters: HashSet<usize>,
}

struct LocalPackIndex {
    root: PathBuf,
    packs: Vec<IndexedPack>,
    by_book: HashMap<String, Vec<usize>>,
    by_pack_id: HashMap<String, usize>,
}

fn parse_chapter_filename(name: &str) -> Option<usize> {
    let rest = name.strip_prefix("ch_")?;
    let idx = rest.strip_suffix(".plipaud")?;
    if idx.is_empty() || !idx.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    idx.parse::<usize>().ok()
}

fn build_pack_index(root: &Path) -> LocalPackIndex {
    let mut packs = Vec::new();
    let mut by_book: HashMap<String, Vec<usize>> = HashMap::new();
    let mut by_pack_id: HashMap<String, usize> = HashMap::new();
    if let Ok(entries) = fs::read_dir(root) {
        for entry in entries.flatten() {
            let dir = entry.path();
            if !dir.is_dir() {
                continue;
            }
            let Some(manifest) = read_manifest(&dir) else {
                continue;
            };
            let mut chapters = HashSet::new();
            if let Ok(files) = fs::read_dir(&dir) {
                for file in files.flatten() {
                    let Some(name) = file.file_name().to_str().map(str::to_owned) else {
                        continue;
                    };
                    if let Some(ch_idx) = parse_chapter_filename(&name) {
                        if file
                            .metadata()
                            .map(|m| m.is_file() && m.len() > 12)
                            .unwrap_or(false)
                        {
                            chapters.insert(ch_idx);
                        }
                    }
                }
            }
            let idx = packs.len();
            by_book
                .entry(manifest.book_id.clone())
                .or_default()
                .push(idx);
            by_pack_id.insert(manifest.pack_id.clone(), idx);
            packs.push(IndexedPack {
                pack_id: manifest.pack_id,
                book_id: manifest.book_id,
                language: manifest.language,
                voice: manifest.voice,
                engine: manifest.engine,
                quality: manifest.quality,
                updated_at: manifest.updated_at,
                dir,
                chapters,
            });
        }
    }
    LocalPackIndex {
        root: root.to_path_buf(),
        packs,
        by_book,
        by_pack_id,
    }
}

fn score_indexed_pack(pack: &IndexedPack, query: &SentenceLookup<'_>) -> i32 {
    let mut score = 0;
    if query.preferred_pack_id.is_some_and(|pid| pack.pack_id == pid) {
        score += 100;
    }
    if query.preferred_voice.is_some_and(|v| pack.voice == v) {
        score += 50;
    }
    if query.preferred_engine.is_some_and(|e| pack.engine == e) {
        score += 25;
    }
    if query
        .preferred_quality
        .is_some_and(|q| pack.quality.as_deref() == Some(q))
    {
        score += 10;
    }
    score
}

fn lookup_candidates_in_index(
    index: &LocalPackIndex,
    query: &SentenceLookup<'_>,
) -> Vec<(PathBuf, String)> {
    let mut candidates: Vec<(i32, u64, PathBuf, String)> = Vec::new();
    let mut seen_idx: Option<usize> = None;

    if let Some(pid) = query.preferred_pack_id {
        if let Some(&idx) = index.by_pack_id.get(pid) {
            let pack = &index.packs[idx];
            if pack.book_id == query.book_id
                && pack.language.as_deref() == query.language
                && pack.chapters.contains(&query.chapter_index)
            {
                let score = score_indexed_pack(pack, query);
                candidates.push((
                    score,
                    pack.updated_at,
                    local_chapter_path(&pack.dir, query.chapter_index),
                    pack.pack_id.clone(),
                ));
                seen_idx = Some(idx);
            }
        }
    }

    if let Some(book_indices) = index.by_book.get(query.book_id) {
        for &idx in book_indices {
            if seen_idx == Some(idx) {
                continue;
            }
            let pack = &index.packs[idx];
            if pack.language.as_deref() != query.language {
                continue;
            }
            if !pack.chapters.contains(&query.chapter_index) {
                continue;
            }
            let score = score_indexed_pack(pack, query);
            candidates.push((
                score,
                pack.updated_at,
                local_chapter_path(&pack.dir, query.chapter_index),
                pack.pack_id.clone(),
            ));
        }
    }

    candidates.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.cmp(&a.1)));
    candidates
        .into_iter()
        .map(|(_, _, path, pack_id)| (path, pack_id))
        .collect()
}

fn pack_index() -> &'static Mutex<Option<LocalPackIndex>> {
    static INDEX: OnceLock<Mutex<Option<LocalPackIndex>>> = OnceLock::new();
    INDEX.get_or_init(|| Mutex::new(None))
}

fn invalidate_pack_index() {
    if let Ok(mut guard) = pack_index().lock() {
        *guard = None;
    }
}

struct PackIndexInvalidationGuard;

impl Drop for PackIndexInvalidationGuard {
    fn drop(&mut self) {
        invalidate_pack_index();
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
    invalidate_pack_index();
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

fn packs_root_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_data_dir()
        .map_err(|e| format!("无法访问应用数据目录: {e}"))?
        .join("audiobook_packs"))
}

fn ensure_packs_root(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = packs_root_path(app)?;
    fs::create_dir_all(&dir).map_err(|e| format!("无法创建离线语音目录: {e}"))?;
    Ok(dir)
}

fn pack_dir_readonly(app: &AppHandle, pack_id: &str) -> Result<PathBuf, String> {
    validate_pack_id(pack_id)?;
    Ok(packs_root_path(app)?.join(pack_id))
}

fn ensure_pack_dir(app: &AppHandle, pack_id: &str) -> Result<PathBuf, String> {
    validate_pack_id(pack_id)?;
    Ok(ensure_packs_root(app)?.join(pack_id))
}

fn local_chapter_path(pack_dir: &Path, chapter_index: usize) -> PathBuf {
    pack_dir.join(format!("ch_{chapter_index}.plipaud"))
}

fn local_chapter_part_path(pack_dir: &Path, chapter_index: usize) -> PathBuf {
    pack_dir.join(format!("ch_{chapter_index}.plipaud.part"))
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PartialChapterMeta {
    version: u32,
    pack_id: String,
    book_id: String,
    chapter_index: usize,
    engine: String,
    voice: String,
    fallback_edge_voice: String,
    num_steps: Option<i32>,
    prompt_hash: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PartialSentenceRecord {
    pos: usize,
    index: usize,
    block_index: usize,
    text_hash: String,
    used_fallback: bool,
    audio_len: u32,
}

struct RecoveredSentence {
    index: usize,
    block_index: usize,
    text_hash: String,
    used_fallback: bool,
    bytes: Vec<u8>,
}

fn partial_audio_checksum(bytes: &[u8]) -> [u8; 4] {
    let digest = Sha256::digest(bytes);
    [digest[0], digest[1], digest[2], digest[3]]
}

struct PartialChapterWriter {
    file: File,
}

impl PartialChapterWriter {
    fn create_fresh(path: &Path, meta: &PartialChapterMeta) -> Result<Self, String> {
        let meta_bytes =
            serde_json::to_vec(meta).map_err(|e| format!("离线语音断点元数据序列化失败: {e}"))?;
        let meta_len: u32 = meta_bytes
            .len()
            .try_into()
            .map_err(|_| "离线语音断点元数据过大".to_owned())?;
        let mut file = fs::OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .open(path)
            .map_err(|e| format!("无法创建离线语音断点文件: {e}"))?;
        let mut header = Vec::with_capacity(12 + meta_bytes.len());
        header.extend_from_slice(PART_MAGIC);
        header.extend_from_slice(&meta_len.to_be_bytes());
        header.extend_from_slice(&meta_bytes);
        file.write_all(&header)
            .and_then(|()| file.flush())
            .map_err(|e| format!("写入离线语音断点文件头失败: {e}"))?;
        Ok(Self { file })
    }

    fn open_or_reset(
        path: &Path,
        expected_meta: &PartialChapterMeta,
    ) -> (HashMap<usize, RecoveredSentence>, Option<Self>) {
        if let Some((recovered, valid_end)) = load_partial_chapter(path, expected_meta) {
            if let Ok(file) = fs::OpenOptions::new().write(true).open(path) {
                let needs_truncate = file
                    .metadata()
                    .map(|m| m.len() != valid_end)
                    .unwrap_or(true);
                let ready = if needs_truncate {
                    file.set_len(valid_end).is_ok()
                } else {
                    true
                };
                if ready {
                    drop(file);
                    if let Ok(append_file) = fs::OpenOptions::new().append(true).open(path) {
                        return (recovered, Some(Self { file: append_file }));
                    }
                }
            }
        }
        let writer = Self::create_fresh(path, expected_meta).ok();
        (HashMap::new(), writer)
    }

    fn append(
        &mut self,
        pos: usize,
        index: usize,
        block_index: usize,
        text_hash: &str,
        used_fallback: bool,
        audio_bytes: &[u8],
    ) -> Result<(), String> {
        let audio_len: u32 = audio_bytes
            .len()
            .try_into()
            .map_err(|_| "单句音频过大".to_owned())?;
        if audio_len == 0 || audio_len > MAX_SENTENCE_AUDIO_BYTES {
            return Err("离线语音片段长度异常".to_owned());
        }
        let rec = PartialSentenceRecord {
            pos,
            index,
            block_index,
            text_hash: text_hash.to_owned(),
            used_fallback,
            audio_len,
        };
        let rec_bytes =
            serde_json::to_vec(&rec).map_err(|e| format!("离线语音断点记录序列化失败: {e}"))?;
        let rec_len: u32 = rec_bytes
            .len()
            .try_into()
            .map_err(|_| "离线语音断点记录过大".to_owned())?;
        let checksum = partial_audio_checksum(audio_bytes);
        let mut frame = Vec::with_capacity(4 + rec_bytes.len() + audio_bytes.len() + 8);
        frame.extend_from_slice(&rec_len.to_be_bytes());
        frame.extend_from_slice(&rec_bytes);
        frame.extend_from_slice(audio_bytes);
        frame.extend_from_slice(PART_RECORD_END);
        frame.extend_from_slice(&checksum);
        self.file
            .write_all(&frame)
            .and_then(|()| self.file.flush())
            .map_err(|e| format!("写入离线语音断点记录失败: {e}"))
    }
}

fn read_exact_or_eof(file: &mut File, buf: &mut [u8]) -> std::io::Result<bool> {
    let mut read_total = 0;
    while read_total < buf.len() {
        match file.read(&mut buf[read_total..])? {
            0 => return Ok(read_total == 0),
            n => read_total += n,
        }
    }
    Ok(false)
}

fn load_partial_chapter(
    path: &Path,
    expected_meta: &PartialChapterMeta,
) -> Option<(HashMap<usize, RecoveredSentence>, u64)> {
    let mut file = File::open(path).ok()?;
    let mut prefix = [0u8; 12];
    file.read_exact(&mut prefix).ok()?;
    if &prefix[..8] != PART_MAGIC {
        return None;
    }
    let meta_len = u32::from_be_bytes([prefix[8], prefix[9], prefix[10], prefix[11]]) as usize;
    if meta_len == 0 || meta_len > MAX_PART_META_BYTES {
        return None;
    }
    let mut meta_bytes = vec![0u8; meta_len];
    file.read_exact(&mut meta_bytes).ok()?;
    let meta: PartialChapterMeta = serde_json::from_slice(&meta_bytes).ok()?;
    if &meta != expected_meta {
        return None;
    }

    let mut valid_end = (12 + meta_len) as u64;
    let mut recovered: HashMap<usize, RecoveredSentence> = HashMap::new();
    loop {
        let mut len_buf = [0u8; 4];
        match read_exact_or_eof(&mut file, &mut len_buf) {
            Ok(true) => break, // clean EOF at record boundary
            Ok(false) => {}
            Err(_) => break,
        }
        let rec_len = u32::from_be_bytes(len_buf) as usize;
        if rec_len == 0 || rec_len > MAX_PART_META_BYTES {
            break;
        }
        let mut rec_bytes = vec![0u8; rec_len];
        if file.read_exact(&mut rec_bytes).is_err() {
            break;
        }
        let Ok(rec) = serde_json::from_slice::<PartialSentenceRecord>(&rec_bytes) else {
            break;
        };
        if rec.audio_len == 0 || rec.audio_len > MAX_SENTENCE_AUDIO_BYTES {
            break;
        }
        let mut audio_bytes = vec![0u8; rec.audio_len as usize];
        if file.read_exact(&mut audio_bytes).is_err() {
            break;
        }
        let mut trailer = [0u8; 8];
        if file.read_exact(&mut trailer).is_err() {
            break;
        }
        if &trailer[..4] != PART_RECORD_END || trailer[4..8] != partial_audio_checksum(&audio_bytes) {
            break;
        }
        let Some(next_end) = valid_end
            .checked_add(4)
            .and_then(|v| v.checked_add(rec_len as u64))
            .and_then(|v| v.checked_add(rec.audio_len as u64))
            .and_then(|v| v.checked_add(8))
        else {
            break;
        };
        valid_end = next_end;
        recovered.insert(
            rec.pos,
            RecoveredSentence {
                index: rec.index,
                block_index: rec.block_index,
                text_hash: rec.text_hash,
                used_fallback: rec.used_fallback,
                bytes: audio_bytes,
            },
        );
    }

    Some((recovered, valid_end))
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
    if entry.length == 0 || entry.length > MAX_SENTENCE_AUDIO_BYTES {
        return Err("离线语音片段长度异常".to_owned());
    }
    let seek_pos = data_offset
        .checked_add(entry.offset)
        .ok_or_else(|| "离线语音片段偏移异常".to_owned())?;
    let mut file = File::open(path).map_err(|e| format!("无法读取离线语音: {e}"))?;
    file.seek(SeekFrom::Start(seek_pos))
        .map_err(|e| format!("无法定位离线语音片段: {e}"))?;
    let mut buf = vec![0u8; entry.length as usize];
    file.read_exact(&mut buf)
        .map_err(|e| format!("离线语音片段读取失败: {e}"))?;
    Ok(buf)
}

#[cfg(all(desktop, not(feature = "app-store")))]
pub(crate) fn transcode_wav_to_mp3(app: &AppHandle, wav_bytes: &[u8]) -> Option<Vec<u8>> {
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

#[cfg(not(all(desktop, not(feature = "app-store"))))]
pub(crate) fn transcode_wav_to_mp3(_app: &AppHandle, _wav_bytes: &[u8]) -> Option<Vec<u8>> {
    None
}

fn next_tmp_seq() -> u64 {
    static TMP_SEQ: AtomicU64 = AtomicU64::new(1);
    TMP_SEQ.fetch_add(1, Ordering::Relaxed)
}

fn unique_tmp_path(dir: &Path, stem: &str) -> PathBuf {
    dir.join(format!("{stem}.{}.{}.tmp", std::process::id(), next_tmp_seq()))
}

fn atomic_write_bytes(dir: &Path, target: &Path, stem: &str, bytes: &[u8]) -> Result<(), String> {
    let tmp = unique_tmp_path(dir, stem);
    fs::write(&tmp, bytes).map_err(|e| format!("写入临时离线语音文件失败: {e}"))?;
    if let Err(err) = fs::rename(&tmp, target) {
        let _ = fs::remove_file(&tmp);
        return Err(format!("保存离线语音文件失败: {e}", e = err));
    }
    Ok(())
}

fn should_replace_local_manifest(
    existing: Option<&OfflineAudiobookManifest>,
    incoming: &OfflineAudiobookManifest,
) -> bool {
    let Some(local) = existing else {
        return true;
    };
    if local.pack_id != incoming.pack_id {
        return true;
    }
    if local.finalized && !incoming.finalized {
        return false;
    }
    if !local.finalized && incoming.finalized {
        return true;
    }
    if incoming.chapters.len() != local.chapters.len() {
        return incoming.chapters.len() > local.chapters.len();
    }
    incoming.updated_at >= local.updated_at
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

fn build_generations() -> &'static Mutex<HashMap<String, tokio::sync::watch::Sender<u64>>> {
    static GENERATIONS: OnceLock<Mutex<HashMap<String, tokio::sync::watch::Sender<u64>>>> =
        OnceLock::new();
    GENERATIONS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn current_build_generation(pack_id: &str) -> u64 {
    build_generations()
        .lock()
        .ok()
        .and_then(|map| map.get(pack_id).map(|tx| *tx.borrow()))
        .unwrap_or(0)
}

#[cfg(test)]
fn subscribe_build_generation(pack_id: &str) -> (u64, tokio::sync::watch::Receiver<u64>) {
    if let Ok(mut map) = build_generations().lock() {
        let tx = map
            .entry(pack_id.to_owned())
            .or_insert_with(|| tokio::sync::watch::channel(0).0);
        let current = *tx.borrow();
        (current, tx.subscribe())
    } else {
        let (_tx, rx) = tokio::sync::watch::channel(0);
        (0, rx)
    }
}

/// Atomically advance the generation counter for `pack_id` and return the new
/// generation + watcher so starting a build cancels any orphaned prior build
/// (for instance after a WebView reload or Vite HMR) before exclusive work starts.
fn start_build_generation(pack_id: &str) -> (u64, tokio::sync::watch::Receiver<u64>) {
    if let Ok(mut map) = build_generations().lock() {
        let tx = map
            .entry(pack_id.to_owned())
            .or_insert_with(|| tokio::sync::watch::channel(0).0);
        tx.send_modify(|gen_val| {
            *gen_val = gen_val.wrapping_add(1);
        });
        let current = *tx.borrow();
        (current, tx.subscribe())
    } else {
        let (_tx, rx) = tokio::sync::watch::channel(0);
        (0, rx)
    }
}

fn pack_build_mutex(pack_id: &str) -> Arc<tokio::sync::Mutex<()>> {
    static LOCKS: OnceLock<Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>> = OnceLock::new();
    let map = LOCKS.get_or_init(|| Mutex::new(HashMap::new()));
    match map.lock() {
        Ok(mut guard) => Arc::clone(
            guard
                .entry(pack_id.to_owned())
                .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(()))),
        ),
        Err(_) => Arc::new(tokio::sync::Mutex::new(())),
    }
}

fn bump_build_generation(pack_id: &str) -> u64 {
    if let Ok(mut map) = build_generations().lock() {
        let tx = map
            .entry(pack_id.to_owned())
            .or_insert_with(|| tokio::sync::watch::channel(0).0);
        tx.send_modify(|gen_val| {
            *gen_val = gen_val.wrapping_add(1);
        });
        *tx.borrow()
    } else {
        0
    }
}

fn adaptive_cooldown_duration(consecutive_errors: u32) -> Duration {
    if consecutive_errors == 0 {
        return Duration::ZERO;
    }
    let idx = (consecutive_errors as usize)
        .saturating_sub(1)
        .min(ADAPTIVE_COOLDOWN_STEPS_MS.len() - 1);
    Duration::from_millis(ADAPTIVE_COOLDOWN_STEPS_MS[idx])
}

#[derive(Default)]
struct AdaptiveCooldownState {
    consecutive_errors: u32,
    cooldown_until: Option<tokio::time::Instant>,
}

#[derive(Default)]
struct EdgePackAdaptiveCooldown {
    state: Mutex<AdaptiveCooldownState>,
}

impl EdgePackAdaptiveCooldown {
    fn record_transient_error(&self) -> Duration {
        let mut guard = match self.state.lock() {
            Ok(guard) => guard,
            Err(_) => return Duration::ZERO,
        };
        guard.consecutive_errors = guard.consecutive_errors.saturating_add(1).min(8);
        let delay = adaptive_cooldown_duration(guard.consecutive_errors);
        let target = tokio::time::Instant::now() + delay;
        guard.cooldown_until = Some(match guard.cooldown_until {
            Some(existing) if existing > target => existing,
            _ => target,
        });
        delay
    }

    fn record_clean_success(&self) {
        let Ok(mut guard) = self.state.lock() else {
            return;
        };
        guard.consecutive_errors = guard.consecutive_errors.saturating_sub(1);
        if guard.consecutive_errors == 0
            && guard
                .cooldown_until
                .is_some_and(|until| until <= tokio::time::Instant::now())
        {
            guard.cooldown_until = None;
        }
    }

    fn remaining_cooldown(&self) -> Option<Duration> {
        let Ok(mut guard) = self.state.lock() else {
            return None;
        };
        let until = guard.cooldown_until?;
        let now = tokio::time::Instant::now();
        if until > now {
            Some(until - now)
        } else {
            guard.cooldown_until = None;
            None
        }
    }
}

async fn sleep_until_or_cancel(
    duration: Duration,
    cancel_rx: &mut tokio::sync::watch::Receiver<u64>,
    build_gen: u64,
) -> bool {
    if *cancel_rx.borrow() != build_gen {
        return false;
    }
    if duration.is_zero() {
        return true;
    }
    let slept = tokio::select! {
        biased;
        _ = cancel_rx.wait_for(|g| *g != build_gen) => false,
        _ = tokio::time::sleep(duration) => true,
    };
    slept && *cancel_rx.borrow() == build_gen
}

/// Cancel any in-flight `offline_audiobook_build_and_upload_chapter` synthesis
/// for `pack_id` so the user's cancel button stops background TTS promptly.
#[tauri::command]
pub fn offline_audiobook_cancel_build(pack_id: String) -> Result<(), String> {
    validate_pack_id(&pack_id)?;
    bump_build_generation(&pack_id);
    Ok(())
}

fn file_mtime_millis(meta: &fs::Metadata) -> u64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or_else(now_millis)
}

fn validate_chapter_pack_file(
    path: &Path,
    expected_pack_id: &str,
    expected_book_id: &str,
    expected_chapter_index: usize,
) -> Option<(ChapterPackHeader, u64, u64)> {
    let meta = fs::metadata(path).ok()?;
    if !meta.is_file() || meta.len() <= 12 {
        return None;
    }
    let file_len = meta.len();
    let (header, data_offset) = read_chapter_pack_header(path).ok()?;
    if header.pack_id != expected_pack_id
        || header.book_id != expected_book_id
        || header.chapter_index != expected_chapter_index
        || header.sentences.is_empty()
    {
        return None;
    }
    for entry in &header.sentences {
        let end = data_offset
            .checked_add(entry.offset)?
            .checked_add(entry.length as u64)?;
        if end > file_len || entry.length == 0 {
            return None;
        }
    }
    Some((header, file_len, file_mtime_millis(&meta)))
}

/// Reconcile `manifest.chapters` with valid `ch_<N>.plipaud` files on disk so a
/// chapter whose synthesis completed before an interrupted upload or restart is
/// automatically recovered and never re-synthesized.
fn recover_disk_chapters(dir: &Path, manifest: &mut OfflineAudiobookManifest) -> usize {
    let mut by_chapter: HashMap<usize, OfflineAudiobookChapterInfo> = HashMap::new();
    for mut ch in manifest.chapters.drain(..) {
        let path = local_chapter_path(dir, ch.chapter_index);
        if let Ok(meta) = fs::metadata(&path) {
            if meta.is_file() && meta.len() > 12 {
                ch.bytes = meta.len();
                by_chapter.insert(ch.chapter_index, ch);
            }
        }
    }
    let mut recovered = 0usize;
    if let Ok(entries) = fs::read_dir(dir) {
        for entry in entries.flatten() {
            let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
                continue;
            };
            let Some(ch_idx) = parse_chapter_filename(&name) else {
                continue;
            };
            if by_chapter.contains_key(&ch_idx) {
                continue;
            }
            let path = entry.path();
            if let Some((header, file_len, mtime)) =
                validate_chapter_pack_file(&path, &manifest.pack_id, &manifest.book_id, ch_idx)
            {
                by_chapter.insert(
                    ch_idx,
                    OfflineAudiobookChapterInfo {
                        chapter_index: ch_idx,
                        title: format!("第 {} 章", ch_idx + 1),
                        sentence_count: header.sentences.len(),
                        bytes: file_len,
                        asset_name: chapter_asset_name(&manifest.pack_id, ch_idx),
                        updated_at: mtime,
                    },
                );
                recovered += 1;
            }
        }
    }
    let mut chapters: Vec<OfflineAudiobookChapterInfo> = by_chapter.into_values().collect();
    chapters.sort_by_key(|c| c.chapter_index);
    manifest.total_bytes = chapters.iter().map(|c| c.bytes).sum();
    manifest.chapters = chapters;
    recovered
}

fn upsert_chapter_in_local_manifest(dir: &Path, info: &OfflineAudiobookChapterInfo) {
    let Some(mut manifest) = read_manifest(dir) else {
        return;
    };
    if let Some(slot) = manifest
        .chapters
        .iter_mut()
        .find(|c| c.chapter_index == info.chapter_index)
    {
        *slot = info.clone();
    } else {
        manifest.chapters.push(info.clone());
    }
    manifest.chapters.sort_by_key(|c| c.chapter_index);
    manifest.total_bytes = manifest.chapters.iter().map(|c| c.bytes).sum();
    manifest.updated_at = now_millis();
    if let Ok(json) = serde_json::to_vec_pretty(&manifest) {
        let _ = atomic_write_bytes(dir, &dir.join("manifest.json"), "manifest.json", &json);
        invalidate_pack_index();
    }
}

fn summarize_pack_dir(dir: &Path) -> Option<LocalAudiobookPackSummary> {
    let mut manifest = read_manifest(dir)?;
    let _ = recover_disk_chapters(dir, &mut manifest);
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
        quality: manifest.quality,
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
    #[serde(default)]
    pub preferred_engine: Option<String>,
    #[serde(default)]
    pub preferred_quality: Option<String>,
    pub sentence_index: Option<usize>,
}

pub struct SentenceLookup<'a> {
    pub book_id: &'a str,
    pub chapter_index: usize,
    pub language: Option<&'a str>,
    pub preferred_voice: Option<&'a str>,
    pub preferred_pack_id: Option<&'a str>,
    pub preferred_engine: Option<&'a str>,
    pub preferred_quality: Option<&'a str>,
    pub sentence_index: Option<usize>,
    pub text: &'a str,
}

fn read_sentence_from_chapter_pack(
    ch_path: &Path,
    pack_id: &str,
    sentence_index: Option<usize>,
    text_hash: &str,
) -> Option<(Vec<u8>, String, String)> {
    let lookup = {
        let mut guard = index_cache().lock().ok()?;
        let cached = guard.get_or_load(ch_path)?;
        let matched = sentence_index
            .and_then(|idx| cached.header.sentences.get(idx))
            .filter(|s| s.text_hash == text_hash)
            .or_else(|| {
                cached
                    .by_hash
                    .get(text_hash)
                    .and_then(|&pos| cached.header.sentences.get(pos))
            });
        matched.map(|entry| (cached.data_offset, entry.clone(), cached.header.mime.clone()))
    };
    let (data_offset, entry, mime) = lookup?;
    let bytes = read_sentence_slice(ch_path, data_offset, &entry).ok()?;
    (!bytes.is_empty()).then(|| (bytes, mime, pack_id.to_owned()))
}

/// Fast O(1) lookup for a sentence's pre-synthesized audio bytes inside any
/// locally downloaded offline audiobook pack matching the book/chapter/language.
/// Uses an in-memory pack index so misses perform zero `fs::read_dir`, zero
/// `fs::create_dir_all`, and zero `manifest.json` parses.
pub fn lookup_local_sentence_audio(
    app: &AppHandle,
    query: SentenceLookup<'_>,
) -> Option<(Vec<u8>, String, String)> {
    let root = packs_root_path(app).ok()?;
    let candidates = {
        let mut guard = pack_index().lock().ok()?;
        let needs_rebuild = guard.as_ref().is_none_or(|idx| idx.root != root);
        if needs_rebuild {
            *guard = Some(build_pack_index(&root));
        }
        let idx = guard.as_ref()?;
        lookup_candidates_in_index(idx, &query)
    };
    if candidates.is_empty() {
        return None;
    }

    let text_hash = normalize_sentence_hash(query.text);
    for (ch_path, pack_id) in candidates {
        if let Some(hit) = read_sentence_from_chapter_pack(
            &ch_path,
            &pack_id,
            query.sentence_index,
            &text_hash,
        ) {
            return Some(hit);
        }
    }
    None
}


mod commands;
#[allow(unused_imports)]
pub use commands::*;

#[cfg(test)]
mod tests;
