use super::*;

pub(super) const FTS_ROWID_SYNC_KEY: &str = "migration:rag_fts_rowid_v1";
pub(super) const FTS_BACKFILL_BATCH_SIZE: i64 = 500;

/// Async FTS5 backfill that checks status and prepares token batches on a
/// WAL read-only connection, holding the global write lock only for brief
/// bounded batch transactions.
pub(super) async fn ensure_fts_backfilled_async(app: &AppHandle) -> Result<(), String> {
    let (has_chunks, already_synced): (bool, bool) = crate::db::read_database(app, |conn| {
        let has_chunks: bool = conn
            .query_row("SELECT EXISTS(SELECT 1 FROM rag_chunks LIMIT 1)", [], |r| {
                r.get(0)
            })
            .unwrap_or(false);
        if !has_chunks {
            return Ok((false, false));
        }
        let rowid_synced: bool = conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM kv WHERE key = ?1)",
                [FTS_ROWID_SYNC_KEY],
                |r| r.get(0),
            )
            .unwrap_or(false);
        let has_fts: bool = conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM rag_chunks_fts LIMIT 1)",
                [],
                |r| r.get(0),
            )
            .unwrap_or(false);
        Ok((true, rowid_synced && has_fts))
    })
    .await?;

    if !has_chunks {
        let _ = crate::db::with_db(app, |conn| {
            let _ = conn.execute(
                "INSERT OR REPLACE INTO kv (key, value) VALUES (?1, '1')",
                [FTS_ROWID_SYNC_KEY],
            );
            Ok(())
        })
        .await;
        return Ok(());
    }
    if already_synced {
        return Ok(());
    }

    // Clear stale FTS rows in one short write transaction.
    crate::db::with_db(app, |conn| {
        conn.execute("DELETE FROM rag_chunks_fts", [])
            .map_err(|e| e.to_string())?;
        Ok(())
    })
    .await?;

    // Stream and pre-tokenize chunks in bounded batches on the read connection,
    // committing each batch in a short write transaction.
    let mut last_rowid: i64 = 0;
    loop {
        let cursor = last_rowid;
        let batch: Vec<(i64, String, String, String)> =
            crate::db::read_database(app, move |conn| {
                let mut stmt = conn.prepare_cached(
                    "SELECT rowid, id, book_id, tokens_json
                     FROM rag_chunks
                     WHERE rowid > ?1
                     ORDER BY rowid ASC
                     LIMIT ?2",
                )?;
                let iter = stmt.query_map(params![cursor, FTS_BACKFILL_BATCH_SIZE], |r| {
                    let rowid = r.get::<_, i64>(0)?;
                    let chunk_id = r.get::<_, String>(1)?;
                    let book_id = r.get::<_, String>(2)?;
                    let tokens_json = r.get::<_, String>(3)?;
                    let tf: HashMap<String, u32> =
                        serde_json::from_str(&tokens_json).unwrap_or_default();
                    let fts_tokens = fts_tokens_from_tf(&tf);
                    Ok((rowid, chunk_id, book_id, fts_tokens))
                })?;
                iter.collect::<rusqlite::Result<Vec<_>>>()
            })
            .await?;

        if batch.is_empty() {
            break;
        }
        last_rowid = batch.last().map(|r| r.0).unwrap_or(last_rowid);
        let batch_len = batch.len();

        crate::db::with_db(app, move |conn| {
            let tx = conn.transaction().map_err(|e| e.to_string())?;
            {
                let mut stmt = tx
                    .prepare_cached(
                        "INSERT OR REPLACE INTO rag_chunks_fts (rowid, chunk_id, book_id, tokens)
                         SELECT ?1, ?2, ?3, ?4
                         WHERE EXISTS (SELECT 1 FROM rag_chunks WHERE rowid = ?1 AND id = ?2)",
                    )
                    .map_err(|e| e.to_string())?;
                for (rowid, chunk_id, book_id, fts_tokens) in batch {
                    stmt.execute(params![rowid, chunk_id, book_id, fts_tokens])
                        .map_err(|e| e.to_string())?;
                }
            }
            tx.commit().map_err(|e| e.to_string())?;
            Ok(())
        })
        .await?;

        if (batch_len as i64) < FTS_BACKFILL_BATCH_SIZE {
            break;
        }
    }

    crate::db::with_db(app, |conn| {
        conn.execute(
            "INSERT OR REPLACE INTO kv (key, value) VALUES (?1, '1')",
            [FTS_ROWID_SYNC_KEY],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    })
    .await
}

pub(super) struct PreparedRagChunk {
    pub(super) chunk_id: String,
    pub(super) chapter_index: i64,
    pub(super) chapter_title: String,
    pub(super) block_start: i64,
    pub(super) block_end: i64,
    pub(super) content: String,
    pub(super) tokens_json: String,
    pub(super) fts_tokens: String,
    pub(super) char_count: i64,
}

pub(super) struct PreparedBookIndex {
    pub(super) book_title: String,
    pub(super) chunks: Vec<PreparedRagChunk>,
}

/// Phase 1 (read-only + CPU): load book/chapters and tokenize completely outside
/// the global SQLite write mutex so interactive reads/writes stay unblocked.
pub(super) fn prepare_book_index_from_reader(
    conn: &rusqlite::Connection,
    book_id: &str,
) -> Result<Option<PreparedBookIndex>, String> {
    let book_json: Option<String> = {
        let mut stmt = conn
            .prepare_cached("SELECT data FROM books WHERE id = ?1")
            .map_err(|e| e.to_string())?;
        let mut rows = stmt.query(params![book_id]).map_err(|e| e.to_string())?;
        if let Some(row) = rows.next().map_err(|e| e.to_string())? {
            Some(row.get::<_, String>(0).map_err(|e| e.to_string())?)
        } else {
            None
        }
    };

    let Some(book_str) = book_json else {
        return Ok(None);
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
            .prepare_cached(
                "SELECT chapter_index, data FROM chapters WHERE book_id = ?1 ORDER BY chapter_index ASC",
            )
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

    let mut draft_chunks: Vec<DraftChunk> = Vec::new();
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
        draft_chunks.append(&mut ch_chunks);
    }

    let mut prepared = Vec::with_capacity(draft_chunks.len());
    for (seq, ch) in draft_chunks.into_iter().enumerate() {
        let chunk_id = format!("{}_{}_{}", book_id, ch.chapter_index, seq);
        let tf = tokenize_tf(&format!("{}\n{}", ch.chapter_title, ch.content));
        let fts_tokens = fts_tokens_from_tf(&tf);
        let tokens_json = serde_json::to_string(&tf).unwrap_or_else(|_| "{}".to_string());
        let char_count = ch.content.chars().count() as i64;
        prepared.push(PreparedRagChunk {
            chunk_id,
            chapter_index: ch.chapter_index,
            chapter_title: ch.chapter_title,
            block_start: ch.block_start as i64,
            block_end: ch.block_end as i64,
            content: ch.content,
            tokens_json,
            fts_tokens,
            char_count,
        });
    }

    Ok(Some(PreparedBookIndex {
        book_title,
        chunks: prepared,
    }))
}

/// Phase 2 (short write transaction): persist pre-tokenized chunks with synchronized
/// `rag_chunks_fts.rowid = rag_chunks.rowid`.
pub(super) fn commit_book_index_conn(
    conn: &mut rusqlite::Connection,
    book_id: &str,
    prepared: PreparedBookIndex,
) -> Result<usize, String> {
    let ts = now_millis();
    let count = prepared.chunks.len();
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    crate::db::delete_book_rag_chunks(&tx, book_id).map_err(|e| e.to_string())?;

    {
        let mut insert_stmt = tx
            .prepare_cached(
                "INSERT INTO rag_chunks (
                    id, book_id, book_title, chapter_index, chapter_title,
                    block_start, block_end, content, tokens_json, char_count,
                    embedding, embedding_model, updated_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, NULL, NULL, ?11)",
            )
            .map_err(|e| e.to_string())?;
        let mut insert_fts = tx
            .prepare_cached(
                "INSERT INTO rag_chunks_fts (rowid, chunk_id, book_id, tokens) VALUES (?1, ?2, ?3, ?4)",
            )
            .map_err(|e| e.to_string())?;

        for ch in &prepared.chunks {
            insert_stmt
                .execute(params![
                    ch.chunk_id,
                    book_id,
                    prepared.book_title,
                    ch.chapter_index,
                    ch.chapter_title,
                    ch.block_start,
                    ch.block_end,
                    ch.content,
                    ch.tokens_json,
                    ch.char_count,
                    ts
                ])
                .map_err(|e| e.to_string())?;
            let rowid = tx.last_insert_rowid();
            insert_fts
                .execute(params![rowid, ch.chunk_id, book_id, ch.fts_tokens])
                .map_err(|e| e.to_string())?;
        }
    }

    // Record completion even when `chunks.is_empty()` so zero-text books
    // (comics, scanned PDFs, image books, videos without subtitles) are not
    // re-scanned on every future RAG search.
    tx.execute(
        "INSERT INTO rag_indexed_books (book_id, chunk_count, updated_at)
         VALUES (?1, ?2, ?3)
         ON CONFLICT(book_id) DO UPDATE SET
           chunk_count = excluded.chunk_count,
           updated_at = excluded.updated_at",
        params![book_id, count as i64, ts],
    )
    .map_err(|e| e.to_string())?;
    tx.execute("DELETE FROM pending_rag_indexes WHERE book_id = ?1", [book_id])
        .map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(count)
}

pub(super) async fn index_single_book_unlocked(app: &AppHandle, book_id: String) -> Result<usize, String> {
    let read_id = book_id.clone();
    let prepared = crate::db::read_database(app, move |conn| {
        prepare_book_index_from_reader(conn, &read_id)
            .map_err(|msg| rusqlite::Error::ToSqlConversionFailure(msg.into()))
    })
    .await?;
    let Some(prepared) = prepared else {
        return Ok(0);
    };
    let app_clone = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let state = app_clone.state::<DbState>();
        let mut conn = state.0.lock().map_err(|e| e.to_string())?;
        commit_book_index_conn(&mut conn, &book_id, prepared)
    })
    .await
    .map_err(|e| e.to_string())?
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

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum ExactPhraseMatch {
    None,
    Title,
    Content,
}

/// The scores of one document after the two rankings were fused.
pub(super) struct FusedScore {
    /// The fused ranking score the documents are sorted by.
    pub(super) score: f64,
    /// Pure Reciprocal Rank Fusion score across BM25 and Vector rankings.
    pub(super) raw_rrf_score: f64,
    /// Honest bounded relevance confidence score in (0.0, 0.99].
    pub(super) honest_score: f64,
    /// The score the keyword ranking gave.
    pub(super) bm25: f64,
    /// The score the vector ranking gave.
    pub(super) vector: Option<f64>,
    /// 1-based rank in the BM25 candidate ranking, if matched lexically.
    pub(super) bm25_rank: Option<usize>,
    /// 1-based rank in the vector candidate ranking, if matched semantically.
    pub(super) vector_rank: Option<usize>,
    /// Distinct active query terms matched in this document.
    pub(super) matched_active_count: usize,
    /// Exact query phrase match level.
    pub(super) exact_match: ExactPhraseMatch,
    /// The terms that matched, used to build the snippet.
    pub(super) matched: Vec<String>,
    /// Whether the keyword ranking found the document.
    pub(super) from_bm25: bool,
    /// Whether the vector ranking found the document.
    pub(super) from_vector: bool,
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
    pub content_hash: String,
    pub raw_rrf_score: f64,
    pub bm25_rank: Option<usize>,
    pub vector_rank: Option<usize>,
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
    index_single_book_unlocked(&app, book_id).await
}

pub(super) fn select_books_to_index_conn(
    conn: &rusqlite::Connection,
    skip_existing: bool,
) -> rusqlite::Result<Vec<String>> {
    let sql = if skip_existing {
        "SELECT b.id FROM books AS b
         WHERE (NOT EXISTS (SELECT 1 FROM rag_indexed_books AS ri WHERE ri.book_id = b.id)
                AND NOT EXISTS (SELECT 1 FROM rag_chunks AS c WHERE c.book_id = b.id))
            OR EXISTS (SELECT 1 FROM pending_rag_indexes AS p WHERE p.book_id = b.id)
         ORDER BY b.updated_at DESC"
    } else {
        "SELECT id FROM books ORDER BY updated_at DESC"
    };
    let mut stmt = conn.prepare_cached(sql)?;
    let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
    rows.collect::<rusqlite::Result<Vec<_>>>()
}

#[tauri::command]
pub async fn rag_index_all_books(
    app: AppHandle,
    only_missing: Option<bool>,
) -> Result<RagIndexStats, String> {
    let skip_existing = only_missing.unwrap_or(false);
    let book_ids: Vec<String> = crate::db::read_database(&app, move |conn| {
        select_books_to_index_conn(conn, skip_existing)
    })
    .await?;

    for book_id in book_ids {
        index_single_book_unlocked(&app, book_id).await?;
    }
    rag_get_stats(app).await
}

pub(crate) fn recover_pending_indexes(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        if let Err(error) = ensure_fts_backfilled_async(&app).await {
            eprintln!("Could not backfill RAG FTS5 index: {error}");
        }

        let Ok(book_ids) = crate::db::read_database(&app, |conn| {
            let mut stmt = conn.prepare_cached("SELECT book_id FROM pending_rag_indexes")?;
            let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
            rows.collect::<rusqlite::Result<Vec<_>>>()
        })
        .await
        else {
            return;
        };

        for book_id in book_ids {
            let check_id = book_id.clone();
            let pending = crate::db::read_database(&app, move |conn| {
                conn.query_row(
                    "SELECT EXISTS (SELECT 1 FROM pending_rag_indexes WHERE book_id = ?1)",
                    [&check_id],
                    |row| row.get::<_, bool>(0),
                )
            })
            .await;
            if matches!(pending, Ok(true)) {
                if let Err(error) = index_single_book_unlocked(&app, book_id).await {
                    eprintln!("Could not resume book indexing: {error}");
                }
            }
        }
    });
}

pub(super) fn collect_stats_conn(conn: &rusqlite::Connection) -> Result<RagIndexStats, String> {
    let books_raw: Vec<(String, Option<String>)> = {
        let mut stmt = conn
            .prepare_cached(
                "SELECT id, json_extract(data, '$.title') FROM books ORDER BY updated_at DESC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?))
            })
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

    let mut indexed_map: HashMap<String, i64> = HashMap::new();
    {
        let mut stmt = conn
            .prepare_cached("SELECT book_id, updated_at FROM rag_indexed_books")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
            })
            .map_err(|e| e.to_string())?;
        for r in rows {
            let (bid, ts) = r.map_err(|e| e.to_string())?;
            indexed_map.insert(bid, ts);
        }
    }

    let mut pending_books: HashSet<String> = HashSet::new();
    {
        let mut stmt = conn
            .prepare_cached("SELECT book_id FROM pending_rag_indexes")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |row| row.get::<_, String>(0))
            .map_err(|e| e.to_string())?;
        for r in rows {
            pending_books.insert(r.map_err(|e| e.to_string())?);
        }
    }

    let mut statuses = Vec::with_capacity(books_raw.len());
    let mut indexed_books = 0usize;
    let mut total_chunks = 0usize;
    let mut total_vectors = 0usize;

    for (bid, title_opt) in books_raw {
        let title = title_opt
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "未命名书籍".to_string());
        let (chunk_count, vector_count, embedding_model, chunk_updated_at) = chunk_map
            .get(&bid)
            .cloned()
            .unwrap_or((0, 0, None, None));
        let indexed_ts = indexed_map.get(&bid).copied();
        let indexed = !pending_books.contains(&bid) && (chunk_count > 0 || indexed_ts.is_some());
        let updated_at = chunk_updated_at.or(indexed_ts);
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
    match crate::db::read_database(&app, |conn| {
        collect_stats_conn(conn).map_err(|_| rusqlite::Error::InvalidQuery)
    })
    .await
    {
        Ok(stats) => Ok(stats),
        Err(_) => crate::db::with_db(&app, |conn| collect_stats_conn(conn)).await,
    }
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
                let blob = encode_quantized_vec(&item.embedding);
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

pub(super) fn make_snippet(content: &str, terms: &[String], raw_query: &str) -> String {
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
        Some(bp) => lower[..bp].chars().count().min(chars.len()),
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

pub(super) struct SourceTextBlock {
    pub(super) text: String,
}

impl<'de> serde::Deserialize<'de> for SourceTextBlock {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        struct Visitor;

        impl<'de> serde::de::Visitor<'de> for Visitor {
            type Value = SourceTextBlock;

            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("a chapter block")
            }

            fn visit_map<A>(self, mut map: A) -> Result<Self::Value, A::Error>
            where
                A: serde::de::MapAccess<'de>,
            {
                let mut text = String::new();
                while let Some(key) = map.next_key::<Cow<'de, str>>()? {
                    if key == "text" {
                        if let Ok(Some(val)) = map.next_value::<Option<serde_json::Value>>() {
                            if let Some(s) = val.as_str() {
                                text = s.to_owned();
                            }
                        }
                    } else {
                        let _ = map.next_value::<serde::de::IgnoredAny>()?;
                    }
                }
                Ok(SourceTextBlock { text })
            }

            fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
                Ok(SourceTextBlock { text: String::new() })
            }
            fn visit_i64<E>(self, _: i64) -> Result<Self::Value, E> {
                Ok(SourceTextBlock { text: String::new() })
            }
            fn visit_u64<E>(self, _: u64) -> Result<Self::Value, E> {
                Ok(SourceTextBlock { text: String::new() })
            }
            fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
                Ok(SourceTextBlock { text: String::new() })
            }
            fn visit_str<E>(self, _: &str) -> Result<Self::Value, E> {
                Ok(SourceTextBlock { text: String::new() })
            }
            fn visit_unit<E>(self) -> Result<Self::Value, E> {
                Ok(SourceTextBlock { text: String::new() })
            }
            fn visit_seq<A>(self, mut seq: A) -> Result<Self::Value, A::Error>
            where
                A: serde::de::SeqAccess<'de>,
            {
                while seq.next_element::<serde::de::IgnoredAny>()?.is_some() {}
                Ok(SourceTextBlock { text: String::new() })
            }
        }

        deserializer.deserialize_any(Visitor)
    }
}

#[derive(Deserialize)]
pub(super) struct SourceTextChapter {
    #[serde(default)]
    pub(super) blocks: Vec<SourceTextBlock>,
}

pub(super) fn read_source_texts_conn(
    conn: &rusqlite::Connection,
    book_id: &str,
    chapter_index: i64,
    block_start: usize,
    block_end: usize,
) -> rusqlite::Result<Vec<String>> {
    if block_start > block_end {
        return Ok(Vec::new());
    }
    let mut stmt = conn.prepare_cached(
        "SELECT data FROM chapters WHERE book_id = ?1 AND chapter_index = ?2",
    )?;
    let mut rows = stmt.query(params![book_id, chapter_index])?;
    let Some(row) = rows.next()? else {
        return Ok(Vec::new());
    };
    let Some(raw) = row.get_ref(0)?.as_str_or_null()? else {
        return Ok(Vec::new());
    };
    let Ok(chapter) = serde_json::from_str::<SourceTextChapter>(raw) else {
        return Ok(Vec::new());
    };
    if block_start >= chapter.blocks.len() {
        return Ok(Vec::new());
    }
    let end = block_end.min(chapter.blocks.len() - 1);
    Ok(chapter.blocks[block_start..=end]
        .iter()
        .map(|b| b.text.clone())
        .collect())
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
        read_source_texts_conn(conn, &book_id, chapter_index, block_start, block_end)
    })
    .await
}

