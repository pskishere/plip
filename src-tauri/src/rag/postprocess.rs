use super::*;
use rusqlite::OptionalExtension;
use std::collections::BTreeMap;

pub(super) const MERGED_CHUNK_MAX_CHARS: usize = 1200;
pub(super) const MIN_OVERLAP_CHARS: usize = 12;
pub(super) const SHORT_CHUNK_MIN_CHARS: usize = 320;
pub(super) const EXPANDED_CHUNK_MAX_CHARS: usize = 820;

/// Stitch two ordered chunk texts (`prev` followed by `next`) while removing duplicated
/// overlapping content produced by sliding-window chunking:
/// 1. Subsumption check (`prev` contains `next` or `next` contains `prev`).
/// 2. Longest exact full-line suffix-prefix overlap (handles Plip's 1-block sliding window).
/// 3. Longest UTF-8 character suffix-prefix overlap (`>= MIN_OVERLAP_CHARS` chars).
/// 4. Clean `\n` concatenation for adjacent non-overlapping blocks.
pub(super) fn stitch_chunk_texts(prev: &str, next: &str) -> String {
    let prev_trimmed = prev.trim();
    let next_trimmed = next.trim();
    if prev_trimmed.is_empty() {
        return next_trimmed.to_string();
    }
    if next_trimmed.is_empty() {
        return prev_trimmed.to_string();
    }

    if prev_trimmed.contains(next_trimmed) {
        return prev_trimmed.to_string();
    }
    if next_trimmed.contains(prev_trimmed) {
        return next_trimmed.to_string();
    }

    let prev_lines: Vec<&str> = prev_trimmed.lines().collect();
    let next_lines: Vec<&str> = next_trimmed.lines().collect();
    let max_line_overlap = prev_lines.len().min(next_lines.len());
    for k in (1..=max_line_overlap).rev() {
        let prev_tail = &prev_lines[prev_lines.len() - k..];
        let next_head = &next_lines[..k];
        let all_match = prev_tail
            .iter()
            .zip(next_head.iter())
            .all(|(a, b)| a.trim() == b.trim());
        if all_match && prev_tail.iter().any(|line| !line.trim().is_empty()) {
            if k == next_lines.len() {
                return prev_trimmed.to_string();
            }
            let remainder = next_lines[k..].join("\n");
            let clean_rem = remainder.trim_start_matches(['\r', '\n']);
            if clean_rem.is_empty() {
                return prev_trimmed.to_string();
            }
            return format!("{prev_trimmed}\n{clean_rem}");
        }
    }

    let prev_bounds: Vec<usize> = prev_trimmed.char_indices().map(|(i, _)| i).collect();
    let next_bounds: Vec<usize> = next_trimmed
        .char_indices()
        .map(|(i, _)| i)
        .chain(std::iter::once(next_trimmed.len()))
        .collect();
    let prev_chars = prev_bounds.len();
    let next_chars = next_bounds.len() - 1;
    let max_char_overlap = prev_chars.min(next_chars);

    if max_char_overlap >= MIN_OVERLAP_CHARS {
        for overlap_len in (MIN_OVERLAP_CHARS..=max_char_overlap).rev() {
            let suffix = &prev_trimmed[prev_bounds[prev_chars - overlap_len]..];
            let prefix = &next_trimmed[..next_bounds[overlap_len]];
            if suffix == prefix {
                let tail = &next_trimmed[next_bounds[overlap_len]..];
                if tail.trim().is_empty() {
                    return prev_trimmed.to_string();
                }
                let tail_after_hspace = tail.trim_start_matches([' ', '\t']);
                if tail_after_hspace.starts_with(['\r', '\n']) {
                    let clean_tail = tail_after_hspace.trim_start_matches(['\r', '\n']);
                    if clean_tail.is_empty() {
                        return prev_trimmed.to_string();
                    }
                    return format!("{prev_trimmed}\n{clean_tail}");
                }
                return format!("{prev_trimmed}{tail}");
            }
        }
    }

    format!("{prev_trimmed}\n{next_trimmed}")
}

fn chunk_sequence_hint(chunk_id: &str) -> Option<usize> {
    chunk_id.rsplit('_').next()?.parse::<usize>().ok()
}

fn compare_hit_priority(a: &RagSearchResult, b: &RagSearchResult) -> std::cmp::Ordering {
    a.score
        .total_cmp(&b.score)
        .then_with(|| a.raw_rrf_score.total_cmp(&b.raw_rrf_score))
        .then_with(|| a.bm25_score.total_cmp(&b.bm25_score))
        .then_with(|| {
            a.vector_score
                .unwrap_or(f64::NEG_INFINITY)
                .total_cmp(&b.vector_score.unwrap_or(f64::NEG_INFINITY))
        })
        .then_with(|| b.chunk_id.cmp(&a.chunk_id))
}

fn merge_match_mode(a: &str, b: &str) -> String {
    if a == "hybrid"
        || b == "hybrid"
        || (a == "bm25" && b == "vector")
        || (a == "vector" && b == "bm25")
    {
        "hybrid".to_string()
    } else if a == b {
        a.to_string()
    } else if a == "vector" || b == "vector" {
        "vector".to_string()
    } else {
        "bm25".to_string()
    }
}

fn merge_best_rank(a: Option<usize>, b: Option<usize>) -> Option<usize> {
    match (a, b) {
        (Some(x), Some(y)) => Some(x.min(y)),
        (Some(x), None) => Some(x),
        (None, Some(y)) => Some(y),
        (None, None) => None,
    }
}

fn merge_opt_max_f64(a: Option<f64>, b: Option<f64>) -> Option<f64> {
    match (a, b) {
        (Some(x), Some(y)) => Some(x.max(y)),
        (Some(x), None) => Some(x),
        (None, Some(y)) => Some(y),
        (None, None) => None,
    }
}

fn union_matched_terms(primary: Vec<String>, secondary: Vec<String>) -> Vec<String> {
    let mut merged = Vec::with_capacity(primary.len() + secondary.len());
    for term in primary.into_iter().chain(secondary) {
        if !merged.iter().any(|existing: &String| existing == &term) {
            merged.push(term);
        }
    }
    merged
}

/// Stitch overlapping or immediately adjacent search hits within the same `(book_id, chapter_index)`
/// while bounding stitched chunks to `<= MERGED_CHUNK_MAX_CHARS` chars and preserving descending
/// `score` order.
pub(super) fn merge_adjacent_chapter_results(
    results: Vec<RagSearchResult>,
) -> Vec<RagSearchResult> {
    if results.len() <= 1 {
        return results;
    }

    let mut groups: BTreeMap<(String, i64), Vec<RagSearchResult>> = BTreeMap::new();
    for hit in results {
        groups
            .entry((hit.book_id.clone(), hit.chapter_index))
            .or_default()
            .push(hit);
    }

    let mut merged_all: Vec<RagSearchResult> = Vec::new();
    for (_key, mut chapter_hits) in groups {
        chapter_hits.sort_by(|a, b| {
            a.block_start
                .cmp(&b.block_start)
                .then_with(|| a.block_end.cmp(&b.block_end))
                .then_with(|| {
                    chunk_sequence_hint(&a.chunk_id).cmp(&chunk_sequence_hint(&b.chunk_id))
                })
                .then_with(|| a.chunk_id.cmp(&b.chunk_id))
        });

        let mut chapter_merged: Vec<RagSearchResult> = Vec::with_capacity(chapter_hits.len());
        for next in chapter_hits {
            let can_merge = chapter_merged
                .last()
                .is_some_and(|prev| next.block_start <= prev.block_end.saturating_add(1));

            if can_merge {
                let prev = chapter_merged.last_mut().expect("checked non-empty");
                let stitched = stitch_chunk_texts(&prev.content, &next.content);
                if stitched.chars().count() <= MERGED_CHUNK_MAX_CHARS {
                    let next_is_stronger =
                        compare_hit_priority(&next, prev) == std::cmp::Ordering::Greater;

                    let prev_terms = std::mem::take(&mut prev.matched_terms);
                    let next_terms = next.matched_terms;
                    let matched_terms = if next_is_stronger {
                        union_matched_terms(next_terms, prev_terms)
                    } else {
                        union_matched_terms(prev_terms, next_terms)
                    };

                    if next_is_stronger {
                        prev.chunk_id = next.chunk_id;
                        prev.snippet = next.snippet;
                    }

                    prev.block_start = prev.block_start.min(next.block_start);
                    prev.block_end = prev.block_end.max(next.block_end);
                    prev.content_hash = compute_content_hash(&stitched);
                    prev.content = stitched;
                    prev.score = prev.score.max(next.score);
                    prev.bm25_score = prev.bm25_score.max(next.bm25_score);
                    prev.vector_score = merge_opt_max_f64(prev.vector_score, next.vector_score);
                    prev.raw_rrf_score = prev.raw_rrf_score.max(next.raw_rrf_score);
                    prev.bm25_rank = merge_best_rank(prev.bm25_rank, next.bm25_rank);
                    prev.vector_rank = merge_best_rank(prev.vector_rank, next.vector_rank);
                    prev.match_mode = merge_match_mode(&prev.match_mode, &next.match_mode);
                    prev.matched_terms = matched_terms;
                    continue;
                }
            }

            chapter_merged.push(next);
        }

        merged_all.extend(chapter_merged);
    }

    merged_all.sort_by(|a, b| compare_hit_priority(b, a));
    merged_all
}

struct NeighborChunk {
    block_start: usize,
    block_end: usize,
    content: String,
}

fn query_chunk_rowid(
    conn: &rusqlite::Connection,
    chunk_id: &str,
) -> rusqlite::Result<Option<i64>> {
    let mut stmt = conn.prepare_cached("SELECT rowid FROM rag_chunks WHERE id = ?1")?;
    stmt.query_row([chunk_id], |row| row.get::<_, i64>(0))
        .optional()
}

fn query_prev_neighbor(
    conn: &rusqlite::Connection,
    hit: &RagSearchResult,
    hit_rowid: Option<i64>,
) -> rusqlite::Result<Option<NeighborChunk>> {
    let block_start = hit.block_start as i64;
    let mut stmt = conn.prepare_cached(
        "SELECT block_start, block_end, content
         FROM rag_chunks
         WHERE book_id = ?1
           AND chapter_index = ?2
           AND id != ?3
           AND (
             block_start < ?4
             OR (?5 IS NOT NULL AND block_start = ?4 AND block_end <= ?4 AND rowid < ?5)
           )
         ORDER BY block_start DESC, block_end DESC, rowid DESC
         LIMIT 1",
    )?;
    stmt.query_row(
        params![
            hit.book_id,
            hit.chapter_index,
            hit.chunk_id,
            block_start,
            hit_rowid
        ],
        |row| {
            Ok(NeighborChunk {
                block_start: row.get::<_, i64>(0)?.max(0) as usize,
                block_end: row.get::<_, i64>(1)?.max(0) as usize,
                content: row.get::<_, String>(2)?,
            })
        },
    )
    .optional()
}

fn query_next_neighbor(
    conn: &rusqlite::Connection,
    hit: &RagSearchResult,
    hit_rowid: Option<i64>,
) -> rusqlite::Result<Option<NeighborChunk>> {
    let block_end = hit.block_end as i64;
    let mut stmt = conn.prepare_cached(
        "SELECT block_start, block_end, content
         FROM rag_chunks
         WHERE book_id = ?1
           AND chapter_index = ?2
           AND id != ?3
           AND (
             block_end > ?4
             OR (?5 IS NOT NULL AND block_start >= ?4 AND block_end = ?4 AND rowid > ?5)
           )
         ORDER BY block_end ASC, block_start ASC, rowid ASC
         LIMIT 1",
    )?;
    stmt.query_row(
        params![
            hit.book_id,
            hit.chapter_index,
            hit.chunk_id,
            block_end,
            hit_rowid
        ],
        |row| {
            Ok(NeighborChunk {
                block_start: row.get::<_, i64>(0)?.max(0) as usize,
                block_end: row.get::<_, i64>(1)?.max(0) as usize,
                content: row.get::<_, String>(2)?,
            })
        },
    )
    .optional()
}

/// Enrich short search hits (`content.chars().count() < SHORT_CHUNK_MIN_CHARS`) by stitching
/// immediately preceding and/or succeeding chunks from `rag_chunks` within the SAME
/// `(book_id, chapter_index)`, up to `EXPANDED_CHUNK_MAX_CHARS` chars.
/// Keeps `chunk_id` and `snippet` untouched so highlight/quote anchoring stays exact.
pub(super) fn expand_short_chunks_with_neighbors(
    conn: &rusqlite::Connection,
    results: &mut [RagSearchResult],
) -> rusqlite::Result<()> {
    for hit in results.iter_mut() {
        if hit.content.chars().count() >= SHORT_CHUNK_MIN_CHARS {
            continue;
        }

        let hit_rowid = query_chunk_rowid(conn, &hit.chunk_id)?;
        let prev_neighbor = query_prev_neighbor(conn, hit, hit_rowid)?;
        let next_neighbor = query_next_neighbor(conn, hit, hit_rowid)?;

        let mut expanded = false;

        if let Some(prev) = prev_neighbor {
            if !prev.content.trim().is_empty() {
                let candidate = stitch_chunk_texts(&prev.content, &hit.content);
                if candidate != hit.content.trim()
                    && candidate.chars().count() <= EXPANDED_CHUNK_MAX_CHARS
                {
                    hit.content = candidate;
                    hit.block_start = hit.block_start.min(prev.block_start);
                    hit.block_end = hit.block_end.max(prev.block_end);
                    expanded = true;
                }
            }
        }

        if let Some(next) = next_neighbor {
            if !next.content.trim().is_empty() {
                let candidate = stitch_chunk_texts(&hit.content, &next.content);
                if candidate != hit.content.trim()
                    && candidate.chars().count() <= EXPANDED_CHUNK_MAX_CHARS
                {
                    hit.content = candidate;
                    hit.block_start = hit.block_start.min(next.block_start);
                    hit.block_end = hit.block_end.max(next.block_end);
                    expanded = true;
                }
            }
        }

        if expanded {
            hit.content_hash = compute_content_hash(&hit.content);
        }
    }

    Ok(())
}
