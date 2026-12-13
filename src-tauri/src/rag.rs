use crate::db::DbState;
use rusqlite::params;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use tauri::{AppHandle, Manager};

const TARGET_CHUNK_CHARS: usize = 420;
const MAX_CHUNK_CHARS: usize = 680;
const MIN_CHUNK_CHARS: usize = 80;

fn now_millis() -> i64 {
    crate::oauth_common::now_millis() as i64
}

fn is_cjk(ch: char) -> bool {
    matches!(
        ch as u32,
        0x4E00..=0x9FFF | 0x3400..=0x4DBF | 0xF900..=0xFAFF
    )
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

fn is_en_stop(w: &str) -> bool {
    matches!(
        w,
        "the" | "and" | "for" | "that" | "this" | "with" | "from" | "have" | "were" | "they"
            | "their" | "about" | "would" | "there" | "which" | "could" | "into" | "your" | "what"
            | "when" | "where" | "been" | "will" | "more" | "some" | "than" | "then" | "them"
    )
}

/// Tokenize Chinese (overlapping 2-gram + 3-gram + rare 1-gram fallback) and English words
/// into a term-frequency map optimized for Okapi BM25 over mixed Chinese/English books.
fn tokenize_tf(text: &str) -> HashMap<String, u32> {
    let mut tf: HashMap<String, u32> = HashMap::new();
    let mut zh_run: Vec<char> = Vec::new();
    let mut en_run = String::new();

    let flush_zh = |run: &mut Vec<char>, map: &mut HashMap<String, u32>| {
        if run.is_empty() {
            return;
        }
        let n = run.len();
        if n == 1 {
            let s: String = run.iter().collect();
            *map.entry(s).or_insert(0) += 1;
        } else {
            for i in 0..n.saturating_sub(1) {
                let bi: String = run[i..i + 2].iter().collect();
                if !is_zh_stop(&bi) {
                    *map.entry(bi).or_insert(0) += 1;
                }
            }
            if n >= 3 {
                for i in 0..n.saturating_sub(2) {
                    let tri: String = run[i..i + 3].iter().collect();
                    if !is_zh_stop(&tri) {
                        *map.entry(tri).or_insert(0) += 1;
                    }
                }
            }
        }
        run.clear();
    };

    let flush_en = |run: &mut String, map: &mut HashMap<String, u32>| {
        if run.len() >= 2 {
            let lower = run.to_lowercase();
            if !is_en_stop(&lower) {
                *map.entry(lower).or_insert(0) += 1;
            }
        }
        run.clear();
    };

    for ch in text.chars() {
        if is_cjk(ch) {
            flush_en(&mut en_run, &mut tf);
            zh_run.push(ch);
        } else if ch.is_ascii_alphanumeric() {
            flush_zh(&mut zh_run, &mut tf);
            en_run.push(ch);
        } else {
            flush_zh(&mut zh_run, &mut tf);
            flush_en(&mut en_run, &mut tf);
        }
    }
    flush_zh(&mut zh_run, &mut tf);
    flush_en(&mut en_run, &mut tf);

    tf
}

fn query_terms(query: &str) -> Vec<String> {
    let mut terms: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    let tf = tokenize_tf(query);
    for (term, _) in tf {
        if seen.insert(term.clone()) {
            terms.push(term);
        }
    }
    // Also keep raw non-empty whitespace segments >= 2 chars for exact concept matching
    for part in query.split_whitespace() {
        let trimmed = part.trim().to_lowercase();
        if trimmed.chars().count() >= 2 && seen.insert(trimmed.clone()) {
            terms.push(trimmed);
        }
    }
    terms
}

fn encode_f32_vec(vec: &[f32]) -> Vec<u8> {
    let mut bytes = Vec::with_capacity(vec.len() * 4);
    for &v in vec {
        bytes.extend_from_slice(&v.to_le_bytes());
    }
    bytes
}

fn decode_f32_vec(bytes: &[u8]) -> Option<Vec<f32>> {
    if bytes.is_empty() || !bytes.len().is_multiple_of(4) {
        return None;
    }
    let mut out = Vec::with_capacity(bytes.len() / 4);
    for chunk in bytes.chunks_exact(4) {
        out.push(f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]));
    }
    Some(out)
}

fn cosine_similarity(a: &[f32], b: &[f32]) -> f32 {
    if a.len() != b.len() || a.is_empty() {
        return 0.0;
    }
    let mut dot = 0.0f32;
    let mut na = 0.0f32;
    let mut nb = 0.0f32;
    for (&x, &y) in a.iter().zip(b.iter()) {
        dot += x * y;
        na += x * x;
        nb += y * y;
    }
    let denom = na.sqrt() * nb.sqrt();
    if denom <= 1e-8 {
        0.0
    } else {
        dot / denom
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

fn build_fts_query(terms: &[String]) -> Option<String> {
    let parts: Vec<String> = terms
        .iter()
        .take(24)
        .filter(|t| !t.trim().is_empty())
        .map(|t| format!("\"{}\"", t.replace('"', "")))
        .collect();
    if parts.is_empty() {
        None
    } else {
        Some(parts.join(" OR "))
    }
}

fn ensure_fts_backfilled(conn: &mut rusqlite::Connection) -> Result<(), String> {
    let has_chunks: bool = conn
        .query_row("SELECT EXISTS(SELECT 1 FROM rag_chunks LIMIT 1)", [], |r| r.get(0))
        .unwrap_or(false);
    if !has_chunks {
        return Ok(());
    }
    let has_fts: bool = conn
        .query_row("SELECT EXISTS(SELECT 1 FROM rag_chunks_fts LIMIT 1)", [], |r| r.get(0))
        .unwrap_or(false);
    if has_fts {
        return Ok(());
    }
    let rows: Vec<(String, String, String)> = {
        let mut stmt = conn
            .prepare("SELECT id, book_id, tokens_json FROM rag_chunks")
            .map_err(|e| e.to_string())?;
        let iter = stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                ))
            })
            .map_err(|e| e.to_string())?;
        iter.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())?
    };
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    {
        let mut stmt = tx
            .prepare("INSERT INTO rag_chunks_fts (chunk_id, book_id, tokens) VALUES (?1, ?2, ?3)")
            .map_err(|e| e.to_string())?;
        for (chunk_id, book_id, tokens_json) in rows {
            let tf: HashMap<String, u32> = serde_json::from_str(&tokens_json).unwrap_or_default();
            let fts_tokens = fts_tokens_from_tf(&tf);
            stmt.execute(params![chunk_id, book_id, fts_tokens])
                .map_err(|e| e.to_string())?;
        }
    }
    tx.commit().map_err(|e| e.to_string())?;
    Ok(())
}

fn index_single_book_conn(
    conn: &mut rusqlite::Connection,
    book_id: &str,
) -> Result<usize, String> {
    let book_json: Option<String> = {
        let mut stmt = conn
            .prepare("SELECT data FROM books WHERE id = ?1")
            .map_err(|e| e.to_string())?;
        let mut rows = stmt.query(params![book_id]).map_err(|e| e.to_string())?;
        if let Some(row) = rows.next().map_err(|e| e.to_string())? {
            Some(row.get::<_, String>(0).map_err(|e| e.to_string())?)
        } else {
            None
        }
    };

    let Some(book_str) = book_json else {
        return Ok(0);
    };
    let book_val: serde_json::Value =
        serde_json::from_str(&book_str).map_err(|e| format!("Invalid book JSON: {e}"))?;
    let book_title = book_val
        .get("title")
        .and_then(|v| v.as_str())
        .unwrap_or("未命名书籍")
        .to_string();

    let chapter_rows: Vec<(i64, String)> = {
        let mut stmt = conn
            .prepare("SELECT chapter_index, data FROM chapters WHERE book_id = ?1 ORDER BY chapter_index ASC")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![book_id], |row| {
                Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r.map_err(|e| e.to_string())?);
        }
        out
    };

    let mut all_chunks: Vec<DraftChunk> = Vec::new();
    for (ch_idx, ch_json) in chapter_rows {
        let Ok(ch_val) = serde_json::from_str::<serde_json::Value>(&ch_json) else {
            continue;
        };
        let ch_title = ch_val
            .get("title")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let Some(blocks) = ch_val.get("blocks").and_then(|v| v.as_array()) else {
            continue;
        };
        let mut ch_chunks = build_chunks_for_chapter(ch_idx, &ch_title, blocks);
        all_chunks.append(&mut ch_chunks);
    }

    let ts = now_millis();
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    tx.execute("DELETE FROM rag_chunks WHERE book_id = ?1", params![book_id])
        .map_err(|e| e.to_string())?;
    tx.execute("DELETE FROM rag_chunks_fts WHERE book_id = ?1", params![book_id])
        .map_err(|e| e.to_string())?;

    {
        let mut insert_stmt = tx
            .prepare(
                "INSERT INTO rag_chunks (
                    id, book_id, book_title, chapter_index, chapter_title,
                    block_start, block_end, content, tokens_json, char_count,
                    embedding, embedding_model, updated_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, NULL, NULL, ?11)",
            )
            .map_err(|e| e.to_string())?;
        let mut insert_fts = tx
            .prepare("INSERT INTO rag_chunks_fts (chunk_id, book_id, tokens) VALUES (?1, ?2, ?3)")
            .map_err(|e| e.to_string())?;

        for (seq, ch) in all_chunks.iter().enumerate() {
            let chunk_id = format!("{}_{}_{}", book_id, ch.chapter_index, seq);
            let tf = tokenize_tf(&format!("{}\n{}", ch.chapter_title, ch.content));
            let fts_tokens = fts_tokens_from_tf(&tf);
            let tokens_json = serde_json::to_string(&tf).unwrap_or_else(|_| "{}".to_string());
            let char_count = ch.content.chars().count() as i64;
            insert_stmt
                .execute(params![
                    chunk_id,
                    book_id,
                    book_title,
                    ch.chapter_index,
                    ch.chapter_title,
                    ch.block_start as i64,
                    ch.block_end as i64,
                    ch.content,
                    tokens_json,
                    char_count,
                    ts
                ])
                .map_err(|e| e.to_string())?;
            insert_fts
                .execute(params![chunk_id, book_id, fts_tokens])
                .map_err(|e| e.to_string())?;
        }
    }

    tx.execute("DELETE FROM pending_rag_indexes WHERE book_id = ?1", [book_id])
        .map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(all_chunks.len())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RagBookStatus {
    pub book_id: String,
    pub book_title: String,
    pub chunk_count: usize,
    pub vector_count: usize,
    pub embedding_model: Option<String>,
    pub indexed: bool,
    pub updated_at: Option<i64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RagIndexStats {
    pub total_books: usize,
    pub indexed_books: usize,
    pub total_chunks: usize,
    pub total_vectors: usize,
    pub books: Vec<RagBookStatus>,
}

/// The scores of one document after the two rankings were fused.
struct FusedScore {
    /// The fused score the documents are sorted by.
    score: f64,
    /// The score the keyword ranking gave.
    bm25: f64,
    /// The score the vector ranking gave.
    vector: Option<f64>,
    /// The terms that matched, used to build the snippet.
    matched: Vec<String>,
    /// Whether the keyword ranking found the document.
    from_bm25: bool,
    /// Whether the vector ranking found the document.
    from_vector: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RagSearchResult {
    pub chunk_id: String,
    pub book_id: String,
    pub book_title: String,
    pub chapter_index: i64,
    pub chapter_title: String,
    pub block_start: usize,
    pub block_end: usize,
    pub content: String,
    pub snippet: String,
    pub score: f64,
    pub bm25_score: f64,
    pub vector_score: Option<f64>,
    pub match_mode: String,
    pub matched_terms: Vec<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RagChunkForEmbed {
    pub chunk_id: String,
    pub text: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RagEmbeddingPayload {
    pub chunk_id: String,
    pub embedding: Vec<f32>,
}

#[tauri::command]
pub async fn rag_index_book(app: AppHandle, book_id: String) -> Result<usize, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<DbState>();
        let mut conn = state.0.lock().map_err(|e| e.to_string())?;
        index_single_book_conn(&mut conn, &book_id)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn rag_index_all_books(
    app: AppHandle,
    only_missing: Option<bool>,
) -> Result<RagIndexStats, String> {
    let skip_existing = only_missing.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<DbState>();
        let book_ids = index_book_ids(&state, "SELECT id FROM books ORDER BY updated_at DESC")?;
        for book_id in book_ids {
            let mut conn = state.0.lock().map_err(|e| e.to_string())?;
            if skip_existing {
                let has_index: bool = conn.query_row(
                    "SELECT EXISTS (SELECT 1 FROM rag_chunks WHERE book_id = ?1)",
                    [&book_id],
                    |row| row.get(0),
                ).map_err(|e| e.to_string())?;
                if has_index {
                    continue;
                }
            }
            index_single_book_conn(&mut conn, &book_id)?;
        }
        let conn = state.0.lock().map_err(|e| e.to_string())?;
        collect_stats_conn(&conn)
    })
    .await
    .map_err(|e| e.to_string())?
}

fn index_book_ids(state: &DbState, query: &str) -> Result<Vec<String>, String> {
    let conn = state.0.lock().map_err(|e| e.to_string())?;
    let mut stmt = conn.prepare(query).map_err(|e| e.to_string())?;
    let rows = stmt.query_map([], |row| row.get(0)).map_err(|e| e.to_string())?;
    rows.collect::<rusqlite::Result<_>>().map_err(|e| e.to_string())
}

pub(crate) fn recover_pending_indexes(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<DbState>();
        if let Ok(mut conn) = state.0.lock() {
            if let Err(error) = ensure_fts_backfilled(&mut conn) {
                eprintln!("Could not backfill RAG FTS5 index: {error}");
            }
        }
        let Ok(book_ids) = index_book_ids(&state, "SELECT book_id FROM pending_rag_indexes") else {
            return;
        };
        for book_id in book_ids {
            let Ok(mut conn) = state.0.lock() else { break };
            let pending = conn.query_row(
                "SELECT EXISTS (SELECT 1 FROM pending_rag_indexes WHERE book_id = ?1)",
                [&book_id],
                |row| row.get::<_, bool>(0),
            );
            if matches!(pending, Ok(true)) {
                if let Err(error) = index_single_book_conn(&mut conn, &book_id) {
                    eprintln!("Could not resume book indexing: {error}");
                }
            }
        }
    });
}

fn collect_stats_conn(conn: &rusqlite::Connection) -> Result<RagIndexStats, String> {
    let books_raw: Vec<(String, String)> = {
        let mut stmt = conn
            .prepare_cached("SELECT id, data FROM books ORDER BY updated_at DESC")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))
            .map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r.map_err(|e| e.to_string())?);
        }
        out
    };

    let mut chunk_map: HashMap<String, (usize, usize, Option<String>, Option<i64>)> = HashMap::new();
    {
        let mut stmt = conn
            .prepare_cached(
                "SELECT book_id, COUNT(*),
                        SUM(CASE WHEN embedding IS NOT NULL THEN 1 ELSE 0 END),
                        MAX(embedding_model),
                        MAX(updated_at)
                 FROM rag_chunks
                 GROUP BY book_id",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, i64>(1)? as usize,
                    row.get::<_, Option<i64>>(2)?.unwrap_or(0) as usize,
                    row.get::<_, Option<String>>(3)?,
                    row.get::<_, Option<i64>>(4)?,
                ))
            })
            .map_err(|e| e.to_string())?;
        for r in rows {
            let (bid, cnt, vec_cnt, model, ts) = r.map_err(|e| e.to_string())?;
            chunk_map.insert(bid, (cnt, vec_cnt, model, ts));
        }
    }

    let mut statuses = Vec::with_capacity(books_raw.len());
    let mut indexed_books = 0usize;
    let mut total_chunks = 0usize;
    let mut total_vectors = 0usize;

    for (bid, bjson) in books_raw {
        let title = serde_json::from_str::<serde_json::Value>(&bjson)
            .ok()
            .and_then(|v| v.get("title").and_then(|t| t.as_str()).map(|s| s.to_string()))
            .unwrap_or_else(|| "未命名书籍".to_string());
        let (chunk_count, vector_count, embedding_model, updated_at) = chunk_map
            .get(&bid)
            .cloned()
            .unwrap_or((0, 0, None, None));
        let indexed = chunk_count > 0;
        if indexed {
            indexed_books += 1;
        }
        total_chunks += chunk_count;
        total_vectors += vector_count;
        statuses.push(RagBookStatus {
            book_id: bid,
            book_title: title,
            chunk_count,
            vector_count,
            embedding_model,
            indexed,
            updated_at,
        });
    }

    Ok(RagIndexStats {
        total_books: statuses.len(),
        indexed_books,
        total_chunks,
        total_vectors,
        books: statuses,
    })
}

#[tauri::command]
pub async fn rag_get_stats(app: AppHandle) -> Result<RagIndexStats, String> {
    crate::db::read_database(&app, |conn| {
        collect_stats_conn(conn).map_err(|_| rusqlite::Error::InvalidQuery)
    })
    .await
    .or_else(|_| {
        let state = app.state::<DbState>();
        let conn = state.0.lock().map_err(|e| e.to_string())?;
        collect_stats_conn(&conn)
    })
}

#[tauri::command]
pub async fn rag_get_chunks_for_embedding(
    app: AppHandle,
    book_id: Option<String>,
    embedding_model: String,
    limit: Option<usize>,
) -> Result<Vec<RagChunkForEmbed>, String> {
    let max_items = limit.unwrap_or(64).min(256) as i64;
    crate::db::read_database(&app, move |conn| {
        let mut out = Vec::new();
        if let Some(bid) = book_id {
            let mut stmt = conn.prepare(
                "SELECT id, chapter_title, content FROM rag_chunks
                 WHERE book_id = ?1 AND (embedding IS NULL OR embedding_model IS NULL OR embedding_model != ?2)
                 ORDER BY chapter_index ASC, block_start ASC
                 LIMIT ?3",
            )?;
            let rows = stmt.query_map(params![bid, embedding_model, max_items], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                ))
            })?;
            for r in rows {
                let (id, ch_title, content) = r?;
                out.push(RagChunkForEmbed {
                    chunk_id: id,
                    text: format!("{ch_title}\n{content}"),
                });
            }
        } else {
            let mut stmt = conn.prepare(
                "SELECT id, book_title, chapter_title, content FROM rag_chunks
                 WHERE embedding IS NULL OR embedding_model IS NULL OR embedding_model != ?1
                 ORDER BY book_id, chapter_index ASC, block_start ASC
                 LIMIT ?2",
            )?;
            let rows = stmt.query_map(params![embedding_model, max_items], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                ))
            })?;
            for r in rows {
                let (id, btitle, ch_title, content) = r?;
                out.push(RagChunkForEmbed {
                    chunk_id: id,
                    text: format!("《{btitle}》 {ch_title}\n{content}"),
                });
            }
        }
        Ok(out)
    })
    .await
}

#[tauri::command]
pub async fn rag_save_embeddings(
    app: AppHandle,
    embedding_model: String,
    items: Vec<RagEmbeddingPayload>,
) -> Result<usize, String> {
    crate::db::with_db(&app, move |conn| {
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        let mut updated = 0usize;
        {
            let mut stmt = tx
                .prepare("UPDATE rag_chunks SET embedding = ?1, embedding_model = ?2 WHERE id = ?3")
                .map_err(|e| e.to_string())?;
            for item in items {
                if item.embedding.is_empty() {
                    continue;
                }
                let blob = encode_f32_vec(&item.embedding);
                let n = stmt
                    .execute(params![blob, embedding_model, item.chunk_id])
                    .map_err(|e| e.to_string())?;
                updated += n;
            }
        }
        tx.commit().map_err(|e| e.to_string())?;
        Ok(updated)
    })
    .await
}

fn make_snippet(content: &str, terms: &[String], raw_query: &str) -> String {
    let lower = content.to_lowercase();
    let mut best_byte_pos: Option<usize> = None;

    let raw_q = raw_query.trim().to_lowercase();
    if raw_q.chars().count() >= 2 {
        best_byte_pos = lower.find(&raw_q);
    }
    if best_byte_pos.is_none() {
        for t in terms {
            if let Some(pos) = lower.find(t) {
                best_byte_pos = Some(pos);
                break;
            }
        }
    }

    let chars: Vec<char> = content.chars().collect();
    if chars.len() <= 170 {
        return content.to_string();
    }

    let center_char = match best_byte_pos {
        Some(bp) => lower[..bp].chars().count(),
        None => 0,
    };
    let start = center_char.saturating_sub(42).min(chars.len().saturating_sub(170));
    let end = (start + 170).min(chars.len());
    let mut s = String::new();
    if start > 0 {
        s.push('…');
    }
    s.extend(&chars[start..end]);
    if end < chars.len() {
        s.push('…');
    }
    s
}

/// Read only the text in a citation's block range. Images stay in SQLite.
#[tauri::command]
pub async fn rag_source_texts(
    app: AppHandle,
    book_id: String,
    chapter_index: i64,
    block_start: usize,
    block_end: usize,
) -> Result<Vec<String>, String> {
    crate::db::read_database(&app, move |conn| {
        let mut stmt = conn.prepare_cached(
            "SELECT COALESCE(json_extract(block.value, '$.text'), '')
             FROM chapters AS ch, json_each(ch.data, '$.blocks') AS block
             WHERE ch.book_id = ?1 AND ch.chapter_index = ?2 AND block.key BETWEEN ?3 AND ?4
             ORDER BY block.key",
        )?;
        let rows = stmt.query_map(params![book_id, chapter_index, block_start, block_end], |row| {
            row.get(0)
        })?;
        rows.collect::<Result<Vec<String>, _>>()
    })
    .await
}

type RawChunkRow = (
    String,
    String,
    String,
    i64,
    String,
    usize,
    usize,
    String,
    String,
    f64,
    Option<Vec<u8>>,
    Option<String>,
);

fn map_raw_chunk_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<RawChunkRow> {
    Ok((
        row.get::<_, String>(0)?,
        row.get::<_, String>(1)?,
        row.get::<_, String>(2)?,
        row.get::<_, i64>(3)?,
        row.get::<_, String>(4)?,
        row.get::<_, i64>(5)? as usize,
        row.get::<_, i64>(6)? as usize,
        row.get::<_, String>(7)?,
        row.get::<_, String>(8)?,
        row.get::<_, i64>(9)? as f64,
        row.get::<_, Option<Vec<u8>>>(10)?,
        row.get::<_, Option<String>>(11)?,
    ))
}

fn load_rag_candidate_rows(
    conn: &rusqlite::Connection,
    load_embeddings: bool,
    bindings: &[String],
    fts_query: Option<&str>,
) -> rusqlite::Result<Vec<RawChunkRow>> {
    if !load_embeddings {
        if let Some(fts_q) = fts_query {
            let has_fts: bool = conn
                .query_row("SELECT EXISTS(SELECT 1 FROM rag_chunks_fts LIMIT 1)", [], |r| r.get(0))
                .unwrap_or(false);
            if has_fts {
                let mut fts_sql = String::from(
                    "SELECT c.id, c.book_id, c.book_title, c.chapter_index, c.chapter_title,
                     c.block_start, c.block_end, c.content, c.tokens_json, c.char_count,
                     NULL, NULL
                     FROM rag_chunks_fts AS f
                     JOIN rag_chunks AS c ON c.id = f.chunk_id
                     WHERE rag_chunks_fts MATCH ?1",
                );
                let mut fts_bindings = vec![fts_q.to_string()];
                if let Some(book_ids_json) = bindings.first() {
                    fts_sql.push_str(" AND f.book_id IN (SELECT value FROM json_each(?2))");
                    fts_bindings.push(book_ids_json.clone());
                }
                fts_sql.push_str(" ORDER BY bm25(rag_chunks_fts) LIMIT 250");
                if let Ok(mut stmt) = conn.prepare_cached(&fts_sql) {
                    if let Ok(rows) = stmt.query_map(rusqlite::params_from_iter(&fts_bindings), map_raw_chunk_row) {
                        if let Ok(collected) = rows.collect::<Result<Vec<_>, _>>() {
                            return Ok(collected);
                        }
                    }
                }
            }
        }
    }

    let mut sql = String::from(
        "SELECT id, book_id, book_title, chapter_index, chapter_title,
         block_start, block_end, content, tokens_json, char_count, ",
    );
    sql.push_str(if load_embeddings {
        "embedding, embedding_model"
    } else {
        "NULL, NULL"
    });
    sql.push_str(" FROM rag_chunks");
    if !bindings.is_empty() {
        sql.push_str(" WHERE book_id IN (SELECT value FROM json_each(?1))");
    }
    let mut stmt = conn.prepare_cached(&sql)?;
    let rows = stmt.query_map(rusqlite::params_from_iter(bindings), map_raw_chunk_row)?;
    rows.collect::<Result<Vec<_>, _>>()
}

/// Hybrid Okapi BM25 + Cosine Vector Similarity RAG Search fused with Reciprocal Rank Fusion (RRF).
#[tauri::command]
pub async fn rag_search(
    app: AppHandle,
    query: String,
    book_ids: Option<Vec<String>>,
    top_k: Option<usize>,
    query_embedding: Option<Vec<f32>>,
    embedding_model: Option<String>,
) -> Result<Vec<RagSearchResult>, String> {
    let q_trimmed = query.trim().to_string();
    if q_trimmed.is_empty() && query_embedding.is_none() {
        return Ok(Vec::new());
    }
    if book_ids.as_ref().is_some_and(Vec::is_empty) {
        return Ok(Vec::new());
    }

    let limit = top_k.unwrap_or(6).clamp(1, 24);
    let q_terms = query_terms(&q_trimmed);
    let q_lower = q_trimmed.to_lowercase();
    let load_embeddings = query_embedding.is_some();

    let bindings = match book_ids {
        Some(ids) => vec![serde_json::to_string(&ids).map_err(|e| e.to_string())?],
        None => Vec::new(),
    };
    let fts_query = if !load_embeddings {
        build_fts_query(&q_terms)
    } else {
        None
    };

    // Read raw rows using a dedicated WAL read-only connection so writes are never blocked,
    // then immediately release the connection before JSON/vector parsing and BM25/RRF scoring.
    // For lexical-only queries, use SQLite FTS5 to pre-filter candidates instead of scanning all chunks.
    let raw_rows: Vec<RawChunkRow> = crate::db::read_database(&app, move |conn| {
        load_rag_candidate_rows(conn, load_embeddings, &bindings, fts_query.as_deref())
    })
    .await?;

    if raw_rows.is_empty() {
        return Ok(Vec::new());
    }

    tauri::async_runtime::spawn_blocking(move || {
        struct LoadedChunk {
            id: String,
            book_id: String,
            book_title: String,
            chapter_index: i64,
            chapter_title: String,
            block_start: usize,
            block_end: usize,
            content: String,
            tf: HashMap<String, u32>,
            doc_len: f64,
            embedding: Option<Vec<f32>>,
            embedding_model: Option<String>,
        }

        let mut docs: Vec<LoadedChunk> = Vec::with_capacity(raw_rows.len());
        let mut df: HashMap<&str, usize> = HashMap::with_capacity(q_terms.len());
        let mut total_len = 0.0f64;
        let has_lexical_terms = !q_terms.is_empty();

        for (
            id,
            book_id,
            book_title,
            chapter_index,
            chapter_title,
            block_start,
            block_end,
            content,
            tokens_json,
            char_count,
            emb_blob,
            emb_model,
        ) in raw_rows
        {
            let tf: HashMap<String, u32> = if has_lexical_terms {
                serde_json::from_str(&tokens_json).unwrap_or_default()
            } else {
                HashMap::new()
            };
            for term in &q_terms {
                if tf.contains_key(term) {
                    *df.entry(term.as_str()).or_insert(0) += 1;
                }
            }
            let doc_len = char_count.max(1.0);
            total_len += doc_len;

            let embedding = emb_blob.and_then(|b| decode_f32_vec(&b));
            docs.push(LoadedChunk {
                id,
                book_id,
                book_title,
                chapter_index,
                chapter_title,
                block_start,
                block_end,
                content,
                tf,
                doc_len,
                embedding,
                embedding_model: emb_model,
            });
        }

        let n_docs = docs.len() as f64;
        let avgdl = (total_len / n_docs).max(1.0);
        let k1 = 1.5f64;
        let b = 0.75f64;
        // Precompute term_weight * idf once per query term instead of repeating
        // ln() and UTF-8 char counts for every candidate chunk.
        let weighted_terms: Vec<(&str, f64)> = q_terms
            .iter()
            .map(|term| {
                let doc_freq = *df.get(term.as_str()).unwrap_or(&0) as f64;
                let idf = ((n_docs - doc_freq + 0.5) / (doc_freq + 0.5) + 1.0).ln();
                let term_weight = if term.chars().count() >= 3 { 1.35 } else { 1.0 };
                (term.as_str(), term_weight * idf)
            })
            .collect();
        let check_exact_phrase = q_lower.chars().count() >= 2;

        let mut bm25_scores: Vec<(usize, f64, Vec<String>)> = Vec::new();
        let mut vector_scores: Vec<(usize, f64)> = Vec::new();

        for (idx, doc) in docs.iter().enumerate() {
            let mut score = 0.0f64;
            let mut matched: Vec<String> = Vec::new();
            let length_norm = k1 * (1.0 - b + b * doc.doc_len / avgdl);

            for &(term, weighted_idf) in &weighted_terms {
                if let Some(&freq) = doc.tf.get(term) {
                    let f = freq as f64;
                    score += weighted_idf * (f * (k1 + 1.0)) / (f + length_norm);
                    if matched.len() < 8 {
                        matched.push(term.to_owned());
                    }
                }
            }

            // Exact phrase bonus
            if check_exact_phrase {
                let content_lower = doc.content.to_lowercase();
                if content_lower.contains(&q_lower) {
                    score += 4.5;
                    if !matched.iter().any(|m| m == &q_lower) {
                        matched.insert(0, q_trimmed.clone());
                    }
                } else if doc.chapter_title.to_lowercase().contains(&q_lower) {
                    score += 3.0;
                }
            }

            if score > 0.0 {
                bm25_scores.push((idx, score, matched));
            }

            if let (Some(ref q_vec), Some(ref d_vec)) = (&query_embedding, &doc.embedding) {
                let model_ok = match (&embedding_model, &doc.embedding_model) {
                    (Some(qm), Some(dm)) => qm == dm,
                    _ => true,
                };
                if model_ok && q_vec.len() == d_vec.len() {
                    let sim = cosine_similarity(q_vec, d_vec) as f64;
                    if sim > 0.12 {
                        vector_scores.push((idx, sim));
                    }
                }
            }
        }

        bm25_scores.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
        vector_scores.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));

        // Fuse BM25 + Vector ranks with Reciprocal Rank Fusion (RRF, k = 60)
        let mut fused: HashMap<usize, FusedScore> = HashMap::new();
        let rrf_k = 60.0f64;

        let max_bm25 = bm25_scores.first().map(|x| x.1).unwrap_or(1.0).max(1e-6);
        for (rank, (doc_idx, b_score, matched)) in bm25_scores.iter().take(limit * 4).enumerate() {
            let rrf = 1.0 / (rrf_k + (rank as f64) + 1.0);
            let norm_bm25 = b_score / max_bm25;
            fused.insert(
                *doc_idx,
                FusedScore {
                    score: rrf + norm_bm25 * 0.015,
                    bm25: *b_score,
                    vector: None,
                    matched: matched.clone(),
                    from_bm25: true,
                    from_vector: false,
                },
            );
        }

        for (rank, (doc_idx, v_sim)) in vector_scores.iter().take(limit * 4).enumerate() {
            let rrf = 1.15 / (rrf_k + (rank as f64) + 1.0);
            fused
                .entry(*doc_idx)
                .and_modify(|entry| {
                    entry.score += rrf + v_sim * 0.02;
                    entry.vector = Some(*v_sim);
                    entry.from_vector = true;
                })
                .or_insert(FusedScore {
                    score: rrf + v_sim * 0.02,
                    bm25: 0.0,
                    vector: Some(*v_sim),
                    matched: Vec::new(),
                    from_bm25: false,
                    from_vector: true,
                });
        }

        let mut ranked: Vec<(usize, FusedScore)> = fused.into_iter().collect();
        ranked.sort_by(|a, b| {
            b.1.score
                .partial_cmp(&a.1.score)
                .unwrap_or(std::cmp::Ordering::Equal)
        });

        let top_fused = ranked.first().map(|x| x.1.score).unwrap_or(1.0).max(1e-6);

        let results = ranked
            .into_iter()
            .take(limit)
            .map(|(doc_idx, fused)| {
                let doc = &docs[doc_idx];
                let match_mode = match (fused.from_bm25, fused.from_vector) {
                    (true, true) => "hybrid",
                    (false, true) => "vector",
                    _ => "bm25",
                };
                let normalized_pct = ((fused.score / top_fused) * 0.96).min(0.99);
                RagSearchResult {
                    chunk_id: doc.id.clone(),
                    book_id: doc.book_id.clone(),
                    book_title: doc.book_title.clone(),
                    chapter_index: doc.chapter_index,
                    chapter_title: doc.chapter_title.clone(),
                    block_start: doc.block_start,
                    block_end: doc.block_end,
                    snippet: make_snippet(&doc.content, &fused.matched, &q_trimmed),
                    content: doc.content.clone(),
                    score: (normalized_pct * 100.0).round() / 100.0,
                    bm25_score: (fused.bm25 * 100.0).round() / 100.0,
                    vector_score: fused.vector.map(|v| (v * 1000.0).round() / 1000.0),
                    match_mode: match_mode.to_string(),
                    matched_terms: fused.matched,
                }
            })
            .collect();

        Ok(results)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::{delete_book, init_db};

    #[test]
    fn rag_fts5_indexes_prefilters_and_cleans_up() {
        let dir = tempfile::tempdir().unwrap();
        let mut conn = init_db(dir.path().to_path_buf()).unwrap();
        let book_json = serde_json::json!({ "id": "b1", "title": "三体" }).to_string();
        let chapter_json = serde_json::json!({
            "id": "b1-0",
            "title": "第一章",
            "blocks": [
                { "type": "paragraph", "text": "叶文洁在红岸基地向宇宙发送了信号，三体舰队由此启航。" },
                { "type": "paragraph", "text": "The dark forest deterrence theory explains cosmic sociology." }
            ]
        })
        .to_string();
        conn.execute(
            "INSERT INTO books (id, updated_at, data) VALUES (?1, ?2, ?3)",
            params!["b1", 1_i64, book_json],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO chapters (id, book_id, chapter_index, data) VALUES (?1, ?2, 0, ?3)",
            params!["b1-0", "b1", chapter_json],
        )
        .unwrap();

        let indexed = index_single_book_conn(&mut conn, "b1").unwrap();
        assert!(indexed >= 1);

        let zh_terms = query_terms("红岸基地");
        let zh_fts = build_fts_query(&zh_terms).unwrap();
        let zh_rows = load_rag_candidate_rows(&conn, false, &[], Some(&zh_fts)).unwrap();
        assert_eq!(zh_rows.len(), indexed);

        let en_terms = query_terms("dark forest");
        let en_fts = build_fts_query(&en_terms).unwrap();
        let en_rows = load_rag_candidate_rows(&conn, false, &[], Some(&en_fts)).unwrap();
        assert_eq!(en_rows.len(), indexed);

        let miss_terms = query_terms("量子纠缠实验");
        let miss_fts = build_fts_query(&miss_terms).unwrap();
        let miss_rows = load_rag_candidate_rows(&conn, false, &[], Some(&miss_fts)).unwrap();
        assert!(miss_rows.is_empty());

        let tx = conn.transaction().unwrap();
        delete_book(&tx, "b1").unwrap();
        tx.commit().unwrap();
        let remaining_fts: i64 = conn
            .query_row("SELECT COUNT(*) FROM rag_chunks_fts", [], |r| r.get(0))
            .unwrap();
        assert_eq!(remaining_fts, 0);
    }
}
