use crate::db::DbState;
use jieba_rs::Jieba;
use rusqlite::params;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::borrow::Cow;
use std::collections::{BinaryHeap, HashMap, HashSet};
use std::fmt::Write as _;
use std::sync::OnceLock;
use tauri::{AppHandle, Manager};

const TARGET_CHUNK_CHARS: usize = 420;
const MAX_CHUNK_CHARS: usize = 680;
const MIN_CHUNK_CHARS: usize = 80;
const VEC_Q8_MAGIC: [u8; 4] = *b"PLQ8";

fn jieba() -> &'static Jieba {
    static JIEBA: OnceLock<Jieba> = OnceLock::new();
    JIEBA.get_or_init(Jieba::new)
}

fn now_millis() -> i64 {
    crate::oauth_common::now_millis() as i64
}

fn is_cjk(ch: char) -> bool {
    matches!(
        ch as u32,
        0x4E00..=0x9FFF | 0x3400..=0x4DBF | 0xF900..=0xFAFF
    )
}

fn is_hiragana(ch: char) -> bool {
    matches!(ch as u32, 0x3041..=0x3096 | 0x309D..=0x309F)
}

fn is_katakana(ch: char) -> bool {
    matches!(
        ch as u32,
        0x30A1..=0x30FA
            | 0x30FD..=0x30FF
            | 0x31F0..=0x31FF
            | 0xFF66..=0xFF6F
            | 0xFF71..=0xFF9F
    )
}

fn is_kana_extender(ch: char) -> bool {
    // Prolonged sound marks (ー, ｰ) and combining dakuten/handakuten (e.g. NFD macOS text).
    matches!(ch as u32, 0x30FC | 0xFF70 | 0x3099 | 0x309A)
}

fn is_kana(ch: char) -> bool {
    is_hiragana(ch) || is_katakana(ch) || is_kana_extender(ch)
}

fn is_zh_stop(gram: &str) -> bool {
    matches!(
        gram,
        "我们" | "你们" | "他们" | "自己" | "什么" | "怎么" | "为什么" | "一个" | "没有"
            | "不是" | "就是" | "这个" | "那个" | "这些" | "那些" | "但是" | "可是" | "因为"
            | "所以" | "如果" | "虽然" | "已经" | "可以" | "应该" | "可能" | "觉得" | "知道"
            | "时候" | "地方" | "这样" | "那样" | "现在" | "以后" | "以前" | "还是" | "或者"
            | "而且" | "并且" | "以及" | "一切" | "有些" | "一种" | "一样" | "非常" | "开始"
            | "其实" | "不过" | "只是" | "一直" | "一起" | "出来" | "起来" | "下去" | "过来"
    )
}

fn is_zh_single_stop(w: &str) -> bool {
    matches!(
        w,
        "的" | "了" | "在" | "是" | "和" | "与" | "也" | "都" | "就" | "而" | "及" | "或"
            | "把" | "被" | "让" | "对" | "为" | "从" | "到" | "给" | "将" | "于" | "之" | "其"
            | "以" | "这" | "那" | "着" | "过" | "地" | "得" | "吗" | "呢" | "吧" | "啊" | "呀"
            | "很" | "太" | "更" | "最" | "不" | "没" | "并" | "但" | "却" | "又" | "才" | "已"
            | "所" | "则" | "乃" | "亦" | "且" | "若" | "即" | "我" | "你" | "他" | "她" | "它"
            | "个" | "们"
    )
}

fn is_en_stop(w: &str) -> bool {
    matches!(
        w,
        "the" | "and" | "for" | "that" | "this" | "with" | "from" | "have" | "were" | "they"
            | "their" | "about" | "would" | "there" | "which" | "could" | "into" | "your" | "what"
            | "when" | "where" | "been" | "will" | "more" | "some" | "than" | "then" | "them"
    )
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum KanaScript {
    None,
    Hiragana,
    Katakana,
}

fn is_covered_by_subtokens(tokens: &[jieba_rs::Token<'_>], parent: &jieba_rs::Token<'_>) -> bool {
    let len = parent.end - parent.start;
    if len <= 1 {
        return false;
    }
    if len > 64 {
        let mut flags = vec![false; len];
        for t in tokens {
            if t.start >= parent.start && t.end <= parent.end && (t.end - t.start) < len {
                for slot in &mut flags[(t.start - parent.start)..(t.end - parent.start)] {
                    *slot = true;
                }
            }
        }
        return flags.into_iter().all(|b| b);
    }
    let mut covered = 0u64;
    for t in tokens {
        if t.start >= parent.start && t.end <= parent.end && (t.end - t.start) < len {
            let s = t.start - parent.start;
            let e = t.end - parent.start;
            let span = e - s;
            let mask = if span == 64 {
                u64::MAX
            } else {
                ((1u64 << span) - 1) << s
            };
            covered |= mask;
        }
    }
    let full_mask = if len == 64 {
        u64::MAX
    } else {
        (1u64 << len) - 1
    };
    covered == full_mask
}

/// Tokenize Chinese (`jieba-rs` search segmentation + intra-word 2-gram OOV recall for >=4-char words),
/// Japanese Hiragana/Katakana (full kana words + overlapping 2-grams), and English words into a
/// term-frequency map optimized for Okapi BM25 over multilingual books.
fn tokenize_tf(text: &str) -> HashMap<String, u32> {
    let mut tf: HashMap<String, u32> = HashMap::new();
    let mut zh_run = String::new();
    let mut zh_char_len = 0usize;
    let mut kana_run: Vec<char> = Vec::new();
    let mut kana_script = KanaScript::None;
    let mut en_run = String::new();
    let mut word_chars: Vec<char> = Vec::new();
    let mut scratch = String::with_capacity(32);

    let inc_term = |map: &mut HashMap<String, u32>, term: &str| {
        if let Some(count) = map.get_mut(term) {
            *count += 1;
        } else {
            map.insert(term.to_owned(), 1);
        }
    };

    let flush_zh = |run: &mut String,
                    char_len: &mut usize,
                    w_chars_buf: &mut Vec<char>,
                    buf: &mut String,
                    map: &mut HashMap<String, u32>| {
        let n = *char_len;
        if n == 0 {
            return;
        }
        if n == 1 {
            inc_term(map, run.as_str());
        } else {
            let tokens = jieba().cut_for_search(run.as_str(), true);
            let has_long_word = tokens.iter().any(|t| t.end - t.start >= 4);
            let emitted_words: HashSet<&str> = if has_long_word {
                tokens.iter().map(|t| t.word).collect()
            } else {
                HashSet::new()
            };

            for token in &tokens {
                let word = token.word;
                let w_len = token.end - token.start;
                if w_len >= 2 {
                    if !is_zh_stop(word) {
                        inc_term(map, word);
                    }
                    // For un-decomposed long compounds / transliterated OOV words (>= 4 chars)
                    // not already covered by jieba sub-words, also emit strictly intra-word 2-grams
                    // without ever crossing word or sub-word boundaries.
                    if w_len >= 4 && !is_covered_by_subtokens(&tokens, token) {
                        w_chars_buf.clear();
                        w_chars_buf.extend(word.chars());
                        for window in w_chars_buf.windows(2) {
                            buf.clear();
                            buf.push(window[0]);
                            buf.push(window[1]);
                            if !is_zh_stop(buf.as_str()) && !emitted_words.contains(buf.as_str()) {
                                inc_term(map, buf.as_str());
                            }
                        }
                    }
                } else if w_len == 1 && !is_zh_single_stop(word) {
                    inc_term(map, word);
                }
            }
        }
        run.clear();
        *char_len = 0;
    };

    let flush_kana = |run: &mut Vec<char>,
                      script: &mut KanaScript,
                      buf: &mut String,
                      map: &mut HashMap<String, u32>| {
        let n = run.len();
        if n >= 2 {
            buf.clear();
            for &c in run.iter() {
                buf.push(c);
            }
            inc_term(map, buf.as_str());
            if n >= 3 {
                for window in run.windows(2) {
                    buf.clear();
                    buf.push(window[0]);
                    buf.push(window[1]);
                    inc_term(map, buf.as_str());
                }
            }
        }
        run.clear();
        *script = KanaScript::None;
    };

    let flush_en = |run: &mut String, map: &mut HashMap<String, u32>| {
        if run.len() >= 2 {
            run.make_ascii_lowercase();
            if !is_en_stop(run.as_str()) {
                inc_term(map, run.as_str());
            }
        }
        run.clear();
    };

    for ch in text.chars() {
        if is_cjk(ch) {
            flush_en(&mut en_run, &mut tf);
            flush_kana(&mut kana_run, &mut kana_script, &mut scratch, &mut tf);
            zh_run.push(ch);
            zh_char_len += 1;
        } else if is_hiragana(ch) {
            flush_zh(
                &mut zh_run,
                &mut zh_char_len,
                &mut word_chars,
                &mut scratch,
                &mut tf,
            );
            flush_en(&mut en_run, &mut tf);
            if kana_script == KanaScript::Katakana {
                flush_kana(&mut kana_run, &mut kana_script, &mut scratch, &mut tf);
            }
            kana_script = KanaScript::Hiragana;
            kana_run.push(ch);
        } else if is_katakana(ch) {
            flush_zh(
                &mut zh_run,
                &mut zh_char_len,
                &mut word_chars,
                &mut scratch,
                &mut tf,
            );
            flush_en(&mut en_run, &mut tf);
            if kana_script == KanaScript::Hiragana {
                flush_kana(&mut kana_run, &mut kana_script, &mut scratch, &mut tf);
            }
            kana_script = KanaScript::Katakana;
            kana_run.push(ch);
        } else if is_kana_extender(ch) {
            flush_zh(
                &mut zh_run,
                &mut zh_char_len,
                &mut word_chars,
                &mut scratch,
                &mut tf,
            );
            flush_en(&mut en_run, &mut tf);
            if kana_script == KanaScript::None {
                kana_script = KanaScript::Katakana;
            }
            kana_run.push(ch);
        } else if ch.is_ascii_alphanumeric() {
            flush_zh(
                &mut zh_run,
                &mut zh_char_len,
                &mut word_chars,
                &mut scratch,
                &mut tf,
            );
            flush_kana(&mut kana_run, &mut kana_script, &mut scratch, &mut tf);
            en_run.push(ch);
        } else {
            flush_zh(
                &mut zh_run,
                &mut zh_char_len,
                &mut word_chars,
                &mut scratch,
                &mut tf,
            );
            flush_kana(&mut kana_run, &mut kana_script, &mut scratch, &mut tf);
            flush_en(&mut en_run, &mut tf);
        }
    }
    flush_zh(
        &mut zh_run,
        &mut zh_char_len,
        &mut word_chars,
        &mut scratch,
        &mut tf,
    );
    flush_kana(&mut kana_run, &mut kana_script, &mut scratch, &mut tf);
    flush_en(&mut en_run, &mut tf);

    tf
}

fn query_terms(query: &str) -> Vec<String> {
    let tf = tokenize_tf(query);
    let mut segment_counts: HashMap<String, u32> = HashMap::new();
    // Also keep raw non-empty whitespace segments >= 2 chars for exact concept matching
    for part in query.split_whitespace() {
        let trimmed = part.trim().to_lowercase();
        if trimmed.chars().count() >= 2 && !(is_en_stop(&trimmed) || is_zh_stop(&trimmed)) {
            *segment_counts.entry(trimmed).or_insert(0) += 1;
        }
    }

    let mut term_meta: HashMap<String, (u32, bool)> =
        HashMap::with_capacity(tf.len() + segment_counts.len());
    for (term, freq) in tf {
        let is_segment = segment_counts.contains_key(&term);
        term_meta.insert(term, (freq, is_segment));
    }
    for (segment, freq) in segment_counts {
        term_meta.entry(segment).or_insert((freq, true));
    }

    // When multi-character concepts exist, suppress single-char Chinese stopwords so they
    // never add noise or crowd out real words in FTS5 / BM25 scoring.
    if term_meta.keys().any(|t| t.chars().count() >= 2) {
        term_meta.retain(|term, _| term.chars().count() >= 2 || !is_zh_single_stop(term));
    }

    // Sort deterministically so FTS truncation (`take(24)`) and `matched_terms` are
    // 100% reproducible across runs regardless of HashMap randomization:
    // 1. Higher capped character-length priority (longer concepts / multi-char words before 2-grams / 1-grams),
    // 2. Higher term frequency in the query descending,
    // 3. Exact whitespace segment ahead of sub-gram of equal length & frequency,
    // 4. Lexicographical ascending tie-breaker.
    let mut ranked: Vec<(String, usize, u32, bool)> = term_meta
        .into_iter()
        .map(|(term, (freq, is_segment))| {
            let len_priority = term.chars().count().min(6);
            (term, len_priority, freq, is_segment)
        })
        .collect();

    ranked.sort_by(|a, b| {
        b.1.cmp(&a.1)
            .then_with(|| b.2.cmp(&a.2))
            .then_with(|| b.3.cmp(&a.3))
            .then_with(|| a.0.cmp(&b.0))
    });

    ranked.into_iter().map(|(term, _, _, _)| term).collect()
}

fn compute_content_hash(content: &str) -> String {
    let digest = Sha256::digest(content.as_bytes());
    let mut hex = String::with_capacity(16);
    for byte in &digest[..8] {
        let _ = write!(&mut hex, "{byte:02x}");
    }
    hex
}

#[cfg(test)]
fn encode_f32_vec(vec: &[f32]) -> Vec<u8> {
    let mut bytes = Vec::with_capacity(vec.len() * 4);
    for &v in vec {
        bytes.extend_from_slice(&v.to_le_bytes());
    }
    bytes
}

/// Encode an f32 embedding into the compact symmetric int8 `PLQ8` format:
/// `[4B magic "PLQ8"][4B f32 LE scale = max_abs / 127.0][dim * i8 quantized values]`.
/// Total size is `8 + dim` bytes (~4x smaller than raw `4 * dim` f32 storage).
/// Because `8 + dim == 4 * dim` has no integer solution, `PLQ8` BLOBs are unambiguously
/// distinguished from legacy raw `f32` BLOBs by both byte length and magic header.
fn encode_quantized_vec(vec: &[f32]) -> Vec<u8> {
    let mut bytes = Vec::with_capacity(8 + vec.len());
    bytes.extend_from_slice(&VEC_Q8_MAGIC);
    let max_abs = vec
        .iter()
        .copied()
        .filter(|v| v.is_finite())
        .map(f32::abs)
        .fold(0.0f32, f32::max);
    let scale = max_abs / 127.0;
    if !scale.is_finite() || scale <= 1e-12 {
        bytes.extend_from_slice(&0.0f32.to_le_bytes());
        bytes.resize(8 + vec.len(), 0u8);
        return bytes;
    }
    bytes.extend_from_slice(&scale.to_le_bytes());
    for &v in vec {
        let q = if v.is_finite() {
            (v / scale).round().clamp(-127.0, 127.0) as i8
        } else {
            0i8
        };
        bytes.push(q as u8);
    }
    bytes
}

fn vector_norm(vec: &[f32]) -> f32 {
    // 8-lane unrolled accumulators allow LLVM to auto-vectorize NEON/AVX2
    // without relaxing IEEE-754 floating-point associativity rules.
    let mut s = [0.0f32; 8];
    let mut chunks = vec.chunks_exact(8);
    for c in &mut chunks {
        s[0] += c[0] * c[0];
        s[1] += c[1] * c[1];
        s[2] += c[2] * c[2];
        s[3] += c[3] * c[3];
        s[4] += c[4] * c[4];
        s[5] += c[5] * c[5];
        s[6] += c[6] * c[6];
        s[7] += c[7] * c[7];
    }
    let mut sum = (s[0] + s[1]) + (s[2] + s[3]) + (s[4] + s[5]) + (s[6] + s[7]);
    for &x in chunks.remainder() {
        sum += x * x;
    }
    sum.sqrt()
}

fn cosine_similarity_bytes_with_norm(query: &[f32], query_norm: f32, blob: &[u8]) -> f32 {
    if query.is_empty() || !query_norm.is_finite() || query_norm <= 1e-8 {
        return 0.0;
    }
    let dim = query.len();

    // Compact `PLQ8` symmetric int8 format: 4B magic + 4B LE f32 scale + dim * i8.
    if blob.len() == 8 + dim && blob[..4] == VEC_Q8_MAGIC {
        let scale = f32::from_le_bytes([blob[4], blob[5], blob[6], blob[7]]);
        if !scale.is_finite() || scale <= 1e-12 {
            return 0.0;
        }
        // Positive `scale` cancels out in cosine similarity:
        // dot(query, scale * q) / (||query|| * ||scale * q||) == dot(query, q) / (||query|| * ||q||)
        let q_bytes = &blob[8..];
        let mut dot_lanes = [0.0f32; 8];
        let mut norm_q_sq: i64 = 0;

        // Up to 1_000_000 dims, each of the 8 lanes sums at most 125_000 terms of <= 127*127 = 16_129,
        // max 2.016e9 < i32::MAX, unlocking tight 128/256-bit SIMD integer + float accumulation.
        if dim <= 1_000_000 {
            let mut n_lanes = [0i32; 8];
            let mut q_chunks = query.chunks_exact(8);
            let mut b_chunks = q_bytes.chunks_exact(8);
            for (xc, bc) in (&mut q_chunks).zip(&mut b_chunks) {
                for i in 0..8 {
                    let q = bc[i] as i8;
                    let qi = q as i32;
                    dot_lanes[i] += xc[i] * (qi as f32);
                    n_lanes[i] += qi * qi;
                }
            }
            for n in n_lanes {
                norm_q_sq += n as i64;
            }
            let mut rem_dot = 0.0f32;
            for (&x, &raw_q) in q_chunks.remainder().iter().zip(b_chunks.remainder()) {
                let qi = (raw_q as i8) as i64;
                rem_dot += x * (qi as f32);
                norm_q_sq += qi * qi;
            }
            dot_lanes[0] += rem_dot;
        } else {
            for (&x, &raw_q) in query.iter().zip(q_bytes) {
                let qi = (raw_q as i8) as i64;
                dot_lanes[0] += x * (qi as f32);
                norm_q_sq += qi * qi;
            }
        }
        if norm_q_sq == 0 {
            return 0.0;
        }
        let dot = (dot_lanes[0] + dot_lanes[1])
            + (dot_lanes[2] + dot_lanes[3])
            + (dot_lanes[4] + dot_lanes[5])
            + (dot_lanes[6] + dot_lanes[7]);
        let denom = query_norm * (norm_q_sq as f32).sqrt();
        if !denom.is_finite() || denom <= 1e-8 {
            0.0
        } else {
            (dot / denom).clamp(-1.0, 1.0)
        }
    } else if blob.len() == dim * 4 {
        // Legacy raw little-endian f32 format (100% backward compatible with existing SQLite DBs).
        let mut dot_lanes = [0.0f32; 8];
        let mut nb_lanes = [0.0f32; 8];
        let mut q_chunks = query.chunks_exact(8);
        let mut b_chunks = blob.chunks_exact(32);
        for (xc, bc) in (&mut q_chunks).zip(&mut b_chunks) {
            for i in 0..8 {
                let off = i * 4;
                let y = f32::from_le_bytes([bc[off], bc[off + 1], bc[off + 2], bc[off + 3]]);
                dot_lanes[i] += xc[i] * y;
                nb_lanes[i] += y * y;
            }
        }
        let mut dot = (dot_lanes[0] + dot_lanes[1])
            + (dot_lanes[2] + dot_lanes[3])
            + (dot_lanes[4] + dot_lanes[5])
            + (dot_lanes[6] + dot_lanes[7]);
        let mut nb = (nb_lanes[0] + nb_lanes[1])
            + (nb_lanes[2] + nb_lanes[3])
            + (nb_lanes[4] + nb_lanes[5])
            + (nb_lanes[6] + nb_lanes[7]);
        for (&x, chunk) in q_chunks.remainder().iter().zip(b_chunks.remainder().chunks_exact(4)) {
            let y = f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
            dot += x * y;
            nb += y * y;
        }
        let denom = query_norm * nb.sqrt();
        if !denom.is_finite() || denom <= 1e-8 {
            0.0
        } else {
            (dot / denom).clamp(-1.0, 1.0)
        }
    } else {
        0.0
    }
}

#[derive(Clone, Debug)]
struct MinScoredChunk {
    score: f64,
    id: String,
}

impl PartialEq for MinScoredChunk {
    fn eq(&self, other: &Self) -> bool {
        self.score.to_bits() == other.score.to_bits() && self.id == other.id
    }
}

impl Eq for MinScoredChunk {}

impl PartialOrd for MinScoredChunk {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for MinScoredChunk {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        // Reversed score ordering turns BinaryHeap into a min-heap so `peek()` is the weakest top-K candidate.
        other
            .score
            .total_cmp(&self.score)
            .then_with(|| other.id.cmp(&self.id))
    }
}

struct DraftChunk {
    chapter_index: i64,
    chapter_title: String,
    block_start: usize,
    block_end: usize,
    content: String,
}

fn build_chunks_for_chapter(
    chapter_index: i64,
    chapter_title: &str,
    blocks: &[serde_json::Value],
) -> Vec<DraftChunk> {
    let mut text_blocks: Vec<(usize, String, bool)> = Vec::new();
    for (idx, blk) in blocks.iter().enumerate() {
        let btype = blk.get("type").and_then(|v| v.as_str()).unwrap_or("");
        if let Some(txt) = blk.get("text").and_then(|v| v.as_str()) {
            let trimmed = txt.trim();
            if !trimmed.is_empty() {
                let is_heading = btype == "heading";
                text_blocks.push((idx, trimmed.to_string(), is_heading));
            }
        }
    }

    if text_blocks.is_empty() {
        return Vec::new();
    }

    let mut chunks: Vec<DraftChunk> = Vec::new();
    let mut i = 0usize;

    while i < text_blocks.len() {
        let start_block = text_blocks[i].0;
        let mut end_block = start_block;
        let mut acc = String::new();
        let mut acc_chars = 0usize;
        let mut j = i;

        while j < text_blocks.len() {
            let (b_idx, ref text, is_heading) = text_blocks[j];
            let t_chars = text.chars().count();

            // Start a fresh chunk at a new heading if we already have enough text
            if is_heading && j > i && acc_chars >= MIN_CHUNK_CHARS {
                break;
            }
            if acc_chars > 0 && acc_chars + t_chars > MAX_CHUNK_CHARS && acc_chars >= MIN_CHUNK_CHARS
            {
                break;
            }

            if !acc.is_empty() {
                acc.push('\n');
            }
            acc.push_str(text);
            acc_chars += t_chars;
            end_block = b_idx;
            j += 1;

            if acc_chars >= TARGET_CHUNK_CHARS {
                break;
            }
        }

        // If a single giant paragraph exceeded MAX_CHUNK_CHARS, split it cleanly along sentence boundaries
        if acc.chars().count() > MAX_CHUNK_CHARS * 2 {
            let chars: Vec<char> = acc.chars().collect();
            let mut pos = 0usize;
            while pos < chars.len() {
                let target_end = (pos + TARGET_CHUNK_CHARS + 80).min(chars.len());
                let mut split_at = target_end;
                if target_end < chars.len() {
                    for k in (pos + TARGET_CHUNK_CHARS / 2..target_end).rev() {
                        if matches!(chars[k], '。' | '！' | '？' | '.' | '!' | '?' | '\n' | '；') {
                            split_at = k + 1;
                            break;
                        }
                    }
                }
                let piece: String = chars[pos..split_at].iter().collect();
                let trimmed = piece.trim().to_string();
                if !trimmed.is_empty() {
                    chunks.push(DraftChunk {
                        chapter_index,
                        chapter_title: chapter_title.to_string(),
                        block_start: start_block,
                        block_end: end_block,
                        content: trimmed,
                    });
                }
                if split_at >= chars.len() {
                    break;
                }
                // Slight overlap for sentence continuity
                pos = split_at.saturating_sub(45);
            }
        } else if !acc.trim().is_empty() {
            chunks.push(DraftChunk {
                chapter_index,
                chapter_title: chapter_title.to_string(),
                block_start: start_block,
                block_end: end_block,
                content: acc,
            });
        }

        if j >= text_blocks.len() {
            break;
        }
        // 1-block sliding overlap when multiple blocks were grouped, for strong semantic continuity
        i = if j > i + 1 { j - 1 } else { j };
    }

    chunks
}

fn fts_tokens_from_tf(tf: &HashMap<String, u32>) -> String {
    let mut keys: Vec<&str> = tf.keys().map(String::as_str).collect();
    keys.sort_unstable();
    keys.join(" ")
}

fn is_fts_indexable_term(term: &str) -> bool {
    if term.is_empty() {
        return false;
    }
    if term.is_ascii() {
        return term.len() >= 2 && term.bytes().all(|b| b.is_ascii_alphanumeric());
    }
    let mut cjk_count = 0usize;
    let mut kana_count = 0usize;
    for ch in term.chars() {
        if is_cjk(ch) {
            if kana_count > 0 {
                return false;
            }
            cjk_count += 1;
            if cjk_count > 12 {
                return false;
            }
        } else if is_kana(ch) {
            if cjk_count > 0 {
                return false;
            }
            kana_count += 1;
            if kana_count > 24 {
                return false;
            }
        } else {
            return false;
        }
    }
    cjk_count >= 1 || kana_count >= 2
}

fn build_fts_query(terms: &[String]) -> Option<String> {
    let parts: Vec<String> = terms
        .iter()
        .filter(|t| is_fts_indexable_term(t.trim()))
        .take(24)
        .map(|t| format!("\"{}\"", t.replace('"', "")))
        .collect();
    if parts.is_empty() {
        None
    } else {
        Some(parts.join(" OR "))
    }
}


mod indexer;
#[allow(unused_imports)]
pub use indexer::*;
#[allow(unused_imports)]
pub(crate) use indexer::{recover_pending_indexes};

mod postprocess;

mod search;
#[allow(unused_imports)]
pub use search::*;

#[cfg(test)]
mod tests;
