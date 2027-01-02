use super::*;

pub(super) struct CandidateChunk {
    pub(super) id: String,
    pub(super) book_id: String,
    pub(super) book_title: String,
    pub(super) chapter_index: i64,
    pub(super) chapter_title: String,
    pub(super) block_start: usize,
    pub(super) block_end: usize,
    pub(super) content: String,
    pub(super) char_count: f64,
}

pub(super) fn map_candidate_chunk(row: &rusqlite::Row<'_>) -> rusqlite::Result<CandidateChunk> {
    Ok(CandidateChunk {
        id: row.get::<_, String>(0)?,
        book_id: row.get::<_, String>(1)?,
        book_title: row.get::<_, String>(2)?,
        chapter_index: row.get::<_, i64>(3)?,
        chapter_title: row.get::<_, String>(4)?,
        block_start: row.get::<_, i64>(5)? as usize,
        block_end: row.get::<_, i64>(6)? as usize,
        content: row.get::<_, String>(7)?,
        char_count: row.get::<_, i64>(8)? as f64,
    })
}

pub(super) fn load_fts_candidate_rows(
    conn: &rusqlite::Connection,
    bindings: &[String],
    fts_query: &str,
) -> Option<Vec<CandidateChunk>> {
    let has_fts: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM rag_chunks_fts LIMIT 1)",
            [],
            |r| r.get(0),
        )
        .unwrap_or(false);
    if !has_fts {
        return None;
    }
    let mut fts_sql = String::from(
        "SELECT c.id, c.book_id, c.book_title, c.chapter_index, c.chapter_title,
         c.block_start, c.block_end, c.content, c.char_count
         FROM rag_chunks_fts AS f
         JOIN rag_chunks AS c ON c.rowid = f.rowid
         WHERE rag_chunks_fts MATCH ?1",
    );
    let mut fts_bindings = vec![fts_query.to_string()];
    if let Some(book_ids_json) = bindings.first() {
        fts_sql.push_str(" AND f.book_id IN (SELECT value FROM json_each(?2))");
        fts_bindings.push(book_ids_json.clone());
    }
    fts_sql.push_str(" ORDER BY bm25(rag_chunks_fts) LIMIT 250");
    let mut stmt = conn.prepare_cached(&fts_sql).ok()?;
    let rows = stmt
        .query_map(
            rusqlite::params_from_iter(&fts_bindings),
            map_candidate_chunk,
        )
        .ok()?;
    rows.collect::<Result<Vec<_>, _>>().ok()
}

/// Lightweight zero-copy vector scan: streams only `(id, embedding, embedding_model)`,
/// precomputes `query_norm` once before the loop, and maintains a bounded min-heap of
/// size `max_candidates` so memory stays O(top_k) regardless of corpus size.
pub(super) fn scan_top_vector_candidates(
    conn: &rusqlite::Connection,
    bindings: &[String],
    query_vec: &[f32],
    embedding_model: Option<&str>,
    max_candidates: usize,
) -> rusqlite::Result<HashMap<String, f64>> {
    let query_norm = vector_norm(query_vec);
    if max_candidates == 0 || query_vec.is_empty() || query_norm <= 1e-8 {
        return Ok(HashMap::new());
    }
    let mut sql = String::from(
        "SELECT id, embedding, embedding_model FROM rag_chunks WHERE embedding IS NOT NULL",
    );
    let mut query_bindings: Vec<String> = bindings.to_vec();
    if !bindings.is_empty() {
        sql.push_str(" AND book_id IN (SELECT value FROM json_each(?1))");
    }
    if let Some(qm) = embedding_model {
        let idx = query_bindings.len() + 1;
        sql.push_str(&format!(
            " AND (embedding_model IS NULL OR embedding_model = ?{idx})"
        ));
        query_bindings.push(qm.to_string());
    }
    let mut stmt = conn.prepare_cached(&sql)?;
    let mut rows = stmt.query(rusqlite::params_from_iter(&query_bindings))?;
    let mut heap: BinaryHeap<MinScoredChunk> = BinaryHeap::with_capacity(max_candidates + 1);
    while let Some(row) = rows.next()? {
        let Some(blob) = row.get_ref(1)?.as_bytes_or_null()? else {
            continue;
        };
        let sim = cosine_similarity_bytes_with_norm(query_vec, query_norm, blob) as f64;
        if !(sim.is_finite() && sim > 0.12) {
            continue;
        }
        if heap.len() < max_candidates {
            heap.push(MinScoredChunk {
                score: sim,
                id: row.get::<_, String>(0)?,
            });
        } else if let Some(floor) = heap.peek() {
            if sim > floor.score {
                heap.pop();
                heap.push(MinScoredChunk {
                    score: sim,
                    id: row.get::<_, String>(0)?,
                });
            }
        }
    }
    Ok(heap.into_iter().map(|entry| (entry.id, entry.score)).collect())
}

pub(super) fn hydrate_chunks_by_ids(
    conn: &rusqlite::Connection,
    chunk_ids: &[String],
) -> rusqlite::Result<Vec<CandidateChunk>> {
    if chunk_ids.is_empty() {
        return Ok(Vec::new());
    }
    let ids_json = serde_json::to_string(chunk_ids).unwrap_or_else(|_| "[]".to_string());
    let mut stmt = conn.prepare_cached(
        "SELECT id, book_id, book_title, chapter_index, chapter_title,
         block_start, block_end, content, char_count
         FROM rag_chunks
         WHERE id IN (SELECT value FROM json_each(?1))",
    )?;
    let rows = stmt.query_map([ids_json], map_candidate_chunk)?;
    rows.collect::<Result<Vec<_>, _>>()
}

pub(super) fn load_rag_candidate_rows(
    conn: &rusqlite::Connection,
    bindings: &[String],
    fts_query: Option<&str>,
    query_embedding: Option<&[f32]>,
    embedding_model: Option<&str>,
    vector_top_n: usize,
) -> rusqlite::Result<(Vec<CandidateChunk>, HashMap<String, f64>)> {
    if let Some(q_vec) = query_embedding {
        let vector_hits =
            scan_top_vector_candidates(conn, bindings, q_vec, embedding_model, vector_top_n)?;
        let mut rows = fts_query
            .and_then(|fq| load_fts_candidate_rows(conn, bindings, fq))
            .unwrap_or_default();
        let seen: HashSet<String> = rows.iter().map(|r| r.id.clone()).collect();
        let missing_ids: Vec<String> = vector_hits
            .keys()
            .filter(|id| !seen.contains(*id))
            .cloned()
            .collect();
        if !missing_ids.is_empty() {
            rows.extend(hydrate_chunks_by_ids(conn, &missing_ids)?);
        }
        // If FTS was empty/unavailable and query also had lexical terms, fall back only
        // when we have zero candidates at all.
        if rows.is_empty() && fts_query.is_some() {
            let mut sql = String::from(
                "SELECT id, book_id, book_title, chapter_index, chapter_title,
                 block_start, block_end, content, char_count
                 FROM rag_chunks",
            );
            if !bindings.is_empty() {
                sql.push_str(" WHERE book_id IN (SELECT value FROM json_each(?1))");
            }
            let mut stmt = conn.prepare_cached(&sql)?;
            let fallback =
                stmt.query_map(rusqlite::params_from_iter(bindings), map_candidate_chunk)?;
            rows = fallback.collect::<Result<Vec<_>, _>>()?;
        }
        return Ok((rows, vector_hits));
    }

    if let Some(fts_q) = fts_query {
        if let Some(fts_rows) = load_fts_candidate_rows(conn, bindings, fts_q) {
            return Ok((fts_rows, HashMap::new()));
        }
    }

    let mut sql = String::from(
        "SELECT id, book_id, book_title, chapter_index, chapter_title,
         block_start, block_end, content, char_count
         FROM rag_chunks",
    );
    if !bindings.is_empty() {
        sql.push_str(" WHERE book_id IN (SELECT value FROM json_each(?1))");
    }
    let mut stmt = conn.prepare_cached(&sql)?;
    let rows = stmt.query_map(rusqlite::params_from_iter(bindings), map_candidate_chunk)?;
    Ok((rows.collect::<Result<Vec<_>, _>>()?, HashMap::new()))
}

pub(super) fn load_corpus_stats(
    conn: &rusqlite::Connection,
    bindings: &[String],
) -> rusqlite::Result<(f64, f64)> {
    let mut sql = String::from("SELECT COUNT(*), AVG(MAX(char_count, 1)) FROM rag_chunks");
    if !bindings.is_empty() {
        sql.push_str(" WHERE book_id IN (SELECT value FROM json_each(?1))");
    }
    let mut stmt = conn.prepare_cached(&sql)?;
    stmt.query_row(rusqlite::params_from_iter(bindings), |row| {
        let count = row.get::<_, i64>(0)?.max(0) as f64;
        let avgdl = row.get::<_, Option<f64>>(1)?.unwrap_or(0.0);
        Ok((count, avgdl))
    })
}

pub(super) fn compute_honest_relevance_score(
    from_bm25: bool,
    bm25: f64,
    matched_active_count: usize,
    total_active_terms: usize,
    exact_match: ExactPhraseMatch,
    vector_sim: Option<f64>,
) -> f64 {
    let has_lex = from_bm25 && bm25 > 0.0;
    let lex_conf = if has_lex {
        let bm25_sat = 1.0 - (-bm25 / 5.0).exp();
        let expected_terms = total_active_terms.clamp(1, 8) as f64;
        let coverage = (matched_active_count as f64 / expected_terms).clamp(0.0, 1.0);
        match exact_match {
            ExactPhraseMatch::Content => (0.45 + 0.43 * bm25_sat + 0.08 * coverage).min(0.95),
            ExactPhraseMatch::Title => (0.35 + 0.45 * bm25_sat + 0.10 * coverage).min(0.92),
            ExactPhraseMatch::None => {
                let cov_factor = 0.50 + 0.50 * coverage.sqrt();
                (0.08 + 0.84 * bm25_sat * cov_factor).clamp(0.05, 0.90)
            }
        }
    } else {
        0.0
    };

    let vec_conf = vector_sim.map(|v| v.clamp(0.05, 0.96)).unwrap_or(0.0);

    let raw = match (has_lex, vector_sim.is_some()) {
        (true, true) => {
            let primary = lex_conf.max(vec_conf);
            let secondary = lex_conf.min(vec_conf);
            let agreement_bonus = 0.08 + 0.10 * secondary;
            (primary + agreement_bonus).min(0.99)
        }
        (true, false) => lex_conf,
        (false, true) => vec_conf,
        (false, false) => 0.01,
    };

    raw.clamp(0.01, 0.99)
}

#[inline]
pub(super) fn to_lowercase_into(src: &str, buf: &mut String) {
    buf.clear();
    if src.is_ascii() {
        buf.push_str(src);
        buf.make_ascii_lowercase();
    } else {
        for ch in src.chars() {
            for lc in ch.to_lowercase() {
                buf.push(lc);
            }
        }
    }
}

/// Count whole-word ASCII alphanumeric matches of `needle` inside lowercased `haystack`.
#[inline]
pub(super) fn count_ascii_word_occurrences(haystack: &str, needle: &str) -> u32 {
    let bytes = haystack.as_bytes();
    let n_len = needle.len();
    if n_len == 0 || bytes.len() < n_len {
        return 0;
    }
    let mut count = 0u32;
    let mut start = 0usize;
    while let Some(rel) = haystack[start..].find(needle) {
        let pos = start + rel;
        let end = pos + n_len;
        let before_ok = pos == 0 || !bytes[pos - 1].is_ascii_alphanumeric();
        let after_ok = end == bytes.len() || !bytes[end].is_ascii_alphanumeric();
        if before_ok && after_ok {
            count += 1;
            start = end;
        } else {
            start = pos + 1;
        }
    }
    count
}

/// Count overlapping occurrences of a non-ASCII/CJK/mixed term inside lowercased `haystack`.
#[inline]
pub(super) fn count_overlapping_occurrences(haystack: &str, needle: &str) -> u32 {
    let Some(first_ch) = needle.chars().next() else {
        return 0;
    };
    if haystack.len() < needle.len() {
        return 0;
    }
    let step = first_ch.len_utf8();
    let mut count = 0u32;
    let mut start = 0usize;
    while let Some(rel) = haystack[start..].find(needle) {
        count += 1;
        start = start + rel + step;
    }
    count
}

pub(super) struct QueryTermSpec<'a> {
    pub(super) term: &'a str,
    pub(super) is_ascii_word: bool,
    pub(super) term_weight: f64,
}

pub(super) fn rank_rag_candidates(
    docs: Vec<CandidateChunk>,
    precomputed_vector_sims: HashMap<String, f64>,
    q_trimmed: &str,
    q_terms: &[String],
    limit: usize,
    corpus_stats: Option<(f64, f64)>,
) -> Vec<RagSearchResult> {
    if docs.is_empty() || limit == 0 {
        return Vec::new();
    }

    let q_lower = q_trimmed.to_lowercase();
    let check_exact_phrase = q_lower.chars().count() >= 2;
    let exact_is_ascii_word =
        check_exact_phrase && q_lower.is_ascii() && q_lower.bytes().all(|b| b.is_ascii_alphanumeric());
    let active_terms: Vec<QueryTermSpec<'_>> = q_terms
        .iter()
        .filter(|term| !(is_en_stop(term.as_str()) || is_zh_stop(term.as_str())))
        .map(|term| QueryTermSpec {
            term: term.as_str(),
            is_ascii_word: term.is_ascii() && term.bytes().all(|b| b.is_ascii_alphanumeric()),
            term_weight: {
                let char_len = term.chars().count();
                if char_len >= 3 {
                    1.35
                } else if char_len == 2 {
                    1.0
                } else {
                    0.5
                }
            },
        })
        .collect();

    let n_terms = active_terms.len();
    let n_docs = docs.len();
    let mut freqs: Vec<u32> = vec![0; n_docs * n_terms];
    let mut df: Vec<usize> = vec![0; n_terms];
    let mut exact_bonuses: Vec<(f64, ExactPhraseMatch)> = Vec::with_capacity(n_docs);
    let mut total_len = 0.0f64;

    // Single reusable pair of lowercase scratch buffers eliminates both `tokens_json`
    // HashMap deserialization and per-document String heap allocations.
    let mut title_lower = String::with_capacity(128);
    let mut content_lower = String::with_capacity(1024);

    for (doc_idx, doc) in docs.iter().enumerate() {
        total_len += doc.char_count.max(1.0);
        if n_terms > 0 || check_exact_phrase {
            to_lowercase_into(&doc.chapter_title, &mut title_lower);
            to_lowercase_into(&doc.content, &mut content_lower);
        }

        let row_offset = doc_idx * n_terms;
        for (ti, spec) in active_terms.iter().enumerate() {
            let freq = if spec.is_ascii_word {
                count_ascii_word_occurrences(&title_lower, spec.term)
                    + count_ascii_word_occurrences(&content_lower, spec.term)
            } else {
                count_overlapping_occurrences(&title_lower, spec.term)
                    + count_overlapping_occurrences(&content_lower, spec.term)
            };
            if freq > 0 {
                freqs[row_offset + ti] = freq;
                df[ti] += 1;
            }
        }

        let exact = if check_exact_phrase {
            let in_content = if exact_is_ascii_word {
                count_ascii_word_occurrences(&content_lower, &q_lower) > 0
            } else {
                content_lower.contains(&q_lower)
            };
            if in_content {
                (4.5, ExactPhraseMatch::Content)
            } else {
                let in_title = if exact_is_ascii_word {
                    count_ascii_word_occurrences(&title_lower, &q_lower) > 0
                } else {
                    title_lower.contains(&q_lower)
                };
                if in_title {
                    (3.0, ExactPhraseMatch::Title)
                } else {
                    (0.0, ExactPhraseMatch::None)
                }
            }
        } else {
            (0.0, ExactPhraseMatch::None)
        };
        exact_bonuses.push(exact);
    }

    let candidate_n_f = n_docs as f64;
    let candidate_avgdl = (total_len / candidate_n_f).max(1.0);
    let (n_docs_f, avgdl) = match corpus_stats {
        Some((corpus_n, corpus_avgdl)) => {
            let n = if corpus_n.is_finite() && corpus_n >= candidate_n_f {
                corpus_n
            } else {
                candidate_n_f
            };
            let avg = if corpus_avgdl.is_finite() && corpus_avgdl > 0.0 {
                corpus_avgdl.max(1.0)
            } else {
                candidate_avgdl
            };
            (n, avg)
        }
        None => (candidate_n_f, candidate_avgdl),
    };
    let k1 = 1.5f64;
    let b = 0.75f64;

    let weighted_idfs: Vec<f64> = active_terms
        .iter()
        .enumerate()
        .map(|(ti, spec)| {
            let doc_freq = df[ti] as f64;
            let idf = ((n_docs_f - doc_freq + 0.5) / (doc_freq + 0.5) + 1.0).ln();
            spec.term_weight * idf
        })
        .collect();

    let mut bm25_scores: Vec<(usize, f64, Vec<String>, usize, ExactPhraseMatch)> = Vec::new();
    let mut vector_scores: Vec<(usize, f64)> = Vec::new();

    for (idx, doc) in docs.iter().enumerate() {
        let mut score = 0.0f64;
        let mut matched: Vec<String> = Vec::new();
        let mut matched_active_count = 0usize;
        let doc_len = doc.char_count.max(1.0);
        let length_norm = k1 * (1.0 - b + b * doc_len / avgdl);
        let row_offset = idx * n_terms;

        for ti in 0..n_terms {
            let freq = freqs[row_offset + ti];
            if freq > 0 {
                let f = freq as f64;
                score += weighted_idfs[ti] * (f * (k1 + 1.0)) / (f + length_norm);
                matched_active_count += 1;
                if matched.len() < 8 {
                    matched.push(active_terms[ti].term.to_owned());
                }
            }
        }

        let (phrase_bonus, exact_match) = exact_bonuses[idx];
        if phrase_bonus > 0.0 {
            score += phrase_bonus;
            if exact_match == ExactPhraseMatch::Content
                && !matched.iter().any(|m| m.eq_ignore_ascii_case(&q_lower) || m == &q_lower)
            {
                matched.insert(0, q_trimmed.to_owned());
            }
        }

        if score > 0.0 {
            bm25_scores.push((idx, score, matched, matched_active_count, exact_match));
        }

        if let Some(&sim) = precomputed_vector_sims.get(&doc.id) {
            vector_scores.push((idx, sim));
        }
    }

    bm25_scores.sort_by(|a, b| {
        b.1.total_cmp(&a.1)
            .then_with(|| docs[a.0].id.cmp(&docs[b.0].id))
    });
    vector_scores.sort_by(|a, b| {
        b.1.total_cmp(&a.1)
            .then_with(|| docs[a.0].id.cmp(&docs[b.0].id))
    });

    // Fuse BM25 + Vector ranks with Reciprocal Rank Fusion (RRF, k = 60)
    let mut fused: HashMap<usize, FusedScore> = HashMap::new();
    let rrf_k = 60.0f64;
    let fusion_pool = (limit * 6).max(24);

    let max_bm25 = bm25_scores.first().map(|x| x.1).unwrap_or(1.0).max(1e-6);
    for (rank, (doc_idx, b_score, matched, matched_active_count, exact_match)) in
        bm25_scores.iter().take(fusion_pool).enumerate()
    {
        let rrf = 1.0 / (rrf_k + (rank as f64) + 1.0);
        let norm_bm25 = b_score / max_bm25;
        fused.insert(
            *doc_idx,
            FusedScore {
                score: rrf + norm_bm25 * 0.015,
                raw_rrf_score: rrf,
                honest_score: 0.0,
                bm25: *b_score,
                vector: None,
                bm25_rank: Some(rank + 1),
                vector_rank: None,
                matched_active_count: *matched_active_count,
                exact_match: *exact_match,
                matched: matched.clone(),
                from_bm25: true,
                from_vector: false,
            },
        );
    }

    for (rank, (doc_idx, v_sim)) in vector_scores.iter().take(fusion_pool).enumerate() {
        let rrf = 1.15 / (rrf_k + (rank as f64) + 1.0);
        fused
            .entry(*doc_idx)
            .and_modify(|entry| {
                entry.score += rrf + v_sim * 0.02;
                entry.raw_rrf_score += rrf;
                entry.vector = Some(*v_sim);
                entry.vector_rank = Some(rank + 1);
                entry.from_vector = true;
            })
            .or_insert(FusedScore {
                score: rrf + v_sim * 0.02,
                raw_rrf_score: rrf,
                honest_score: 0.0,
                bm25: 0.0,
                vector: Some(*v_sim),
                bm25_rank: None,
                vector_rank: Some(rank + 1),
                matched_active_count: 0,
                exact_match: ExactPhraseMatch::None,
                matched: Vec::new(),
                from_bm25: false,
                from_vector: true,
            });
    }

    let mut ranked: Vec<(usize, FusedScore)> = fused
        .into_iter()
        .map(|(doc_idx, mut entry)| {
            entry.honest_score = compute_honest_relevance_score(
                entry.from_bm25,
                entry.bm25,
                entry.matched_active_count,
                n_terms,
                entry.exact_match,
                entry.vector,
            );
            (doc_idx, entry)
        })
        .collect();

    ranked.sort_by(|a, b| {
        b.1.score
            .total_cmp(&a.1.score)
            .then_with(|| b.1.honest_score.total_cmp(&a.1.honest_score))
            .then_with(|| docs[a.0].id.cmp(&docs[b.0].id))
    });

    let raw_results: Vec<RagSearchResult> = ranked
        .into_iter()
        .map(|(doc_idx, fused)| {
            let doc = &docs[doc_idx];
            let match_mode = match (fused.from_bm25, fused.from_vector) {
                (true, true) => "hybrid",
                (false, true) => "vector",
                _ => "bm25",
            };
            RagSearchResult {
                chunk_id: doc.id.clone(),
                book_id: doc.book_id.clone(),
                book_title: doc.book_title.clone(),
                chapter_index: doc.chapter_index,
                chapter_title: doc.chapter_title.clone(),
                block_start: doc.block_start,
                block_end: doc.block_end,
                snippet: make_snippet(&doc.content, &fused.matched, q_trimmed),
                content_hash: compute_content_hash(&doc.content),
                content: doc.content.clone(),
                score: (fused.honest_score * 100.0).round() / 100.0,
                bm25_score: (fused.bm25 * 100.0).round() / 100.0,
                vector_score: fused.vector.map(|v| (v * 1000.0).round() / 1000.0),
                match_mode: match_mode.to_string(),
                matched_terms: fused.matched,
                raw_rrf_score: (fused.raw_rrf_score * 1_000_000.0).round() / 1_000_000.0,
                bm25_rank: fused.bm25_rank,
                vector_rank: fused.vector_rank,
            }
        })
        .collect();

    // Stitch overlapping and immediately adjacent same-chapter chunks across the wider
    // candidate pool before applying chapter diversity and final truncation.
    let merged = postprocess::merge_adjacent_chapter_results(raw_results);

    // Soft per-chapter diversity pass: ensure multi-chapter questions get broad coverage
    // without ever dropping results on single-chapter books (overflow backfills remaining slots).
    let per_chapter_cap = limit.div_ceil(2).max(2);
    let mut chapter_counts: HashMap<(String, i64), usize> = HashMap::new();
    let mut selected: Vec<RagSearchResult> = Vec::with_capacity(limit.min(merged.len()));
    let mut overflow: Vec<RagSearchResult> = Vec::new();

    for item in merged {
        if selected.len() >= limit {
            break;
        }
        let key = (item.book_id.clone(), item.chapter_index);
        let count = chapter_counts.entry(key).or_insert(0);
        if *count < per_chapter_cap {
            *count += 1;
            selected.push(item);
        } else {
            overflow.push(item);
        }
    }

    if selected.len() < limit {
        let remaining = limit - selected.len();
        selected.extend(overflow.into_iter().take(remaining));
    }

    selected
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

    let bindings = match book_ids {
        Some(ids) => vec![serde_json::to_string(&ids).map_err(|e| e.to_string())?],
        None => Vec::new(),
    };
    let fts_query = build_fts_query(&q_terms);
    let vector_top_n = (limit * 6).max(24);

    // Read candidate rows and corpus-level BM25 stats on a dedicated WAL read-only connection:
    // - FTS5 pre-filters lexical candidates via synchronized rowid join (top 250)
    // - Zero-copy vector scan scores embeddings with precomputed query norm & bounded min-heap
    let (candidate_rows, precomputed_vector_sims, corpus_stats) =
        crate::db::read_database(&app, move |conn| {
            let stats = load_corpus_stats(conn, &bindings)?;
            let (rows, vector_sims) = load_rag_candidate_rows(
                conn,
                &bindings,
                fts_query.as_deref(),
                query_embedding.as_deref(),
                embedding_model.as_deref(),
                vector_top_n,
            )?;
            Ok((rows, vector_sims, stats))
        })
        .await?;

    if candidate_rows.is_empty() {
        return Ok(Vec::new());
    }

    let mut results = tauri::async_runtime::spawn_blocking(move || {
        rank_rag_candidates(
            candidate_rows,
            precomputed_vector_sims,
            &q_trimmed,
            &q_terms,
            limit,
            Some(corpus_stats),
        )
    })
    .await
    .map_err(|e| e.to_string())?;

    if results
        .iter()
        .any(|hit| hit.content.chars().count() < postprocess::SHORT_CHUNK_MIN_CHARS)
    {
        results = crate::db::read_database(&app, move |conn| {
            postprocess::expand_short_chunks_with_neighbors(conn, &mut results)?;
            Ok(results)
        })
        .await?;
    }

    results.truncate(limit);
    Ok(results)
}

