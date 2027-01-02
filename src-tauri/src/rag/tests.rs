use super::*;
use serde_json::json;

fn rag_search_conn(
    conn: &rusqlite::Connection,
    query: &str,
    book_ids: Option<Vec<String>>,
    top_k: usize,
    query_embedding: Option<&[f32]>,
    embedding_model: Option<&str>,
) -> Result<Vec<RagSearchResult>, String> {
    let q_trimmed = query.trim();
    let q_terms = query_terms(q_trimmed);
    let bindings = match book_ids {
        Some(ids) => vec![serde_json::to_string(&ids).map_err(|e| e.to_string())?],
        None => Vec::new(),
    };
    let fts_query = build_fts_query(&q_terms);
    let corpus_stats = load_corpus_stats(conn, &bindings).map_err(|e| e.to_string())?;
    let (rows, vector_sims) = load_rag_candidate_rows(
        conn,
        &bindings,
        fts_query.as_deref(),
        query_embedding,
        embedding_model,
        (top_k * 6).max(24),
    )
    .map_err(|e| e.to_string())?;
    let mut results = rank_rag_candidates(
        rows,
        vector_sims,
        q_trimmed,
        &q_terms,
        top_k,
        Some(corpus_stats),
    );
    if results
        .iter()
        .any(|hit| hit.content.chars().count() < postprocess::SHORT_CHUNK_MIN_CHARS)
    {
        postprocess::expand_short_chunks_with_neighbors(conn, &mut results)
            .map_err(|e| e.to_string())?;
    }
    results.truncate(top_k);
    Ok(results)
}

#[test]
fn zero_text_book_is_marked_indexed_once_and_skipped_by_only_missing(
) -> Result<(), Box<dyn std::error::Error>> {
    let dir = tempfile::tempdir()?;
    let mut conn = crate::db::init_db(dir.path().to_path_buf())?;

    // Insert a comic (zero-text) book and a normal text book.
    conn.execute(
        "INSERT INTO books (id, updated_at, data) VALUES ('comic-1', 200, ?1)",
        [json!({"id": "comic-1", "title": "Silent Comic", "format": "cbz"}).to_string()],
    )?;
    conn.execute(
        "INSERT INTO chapters (id, book_id, chapter_index, data) VALUES ('comic-1:0', 'comic-1', 0, ?1)",
        [json!({
            "title": "Page 1",
            "blocks": [{"type": "image", "src": "plipasset://comic-1/p1.webp"}]
        })
        .to_string()],
    )?;
    conn.execute(
        "INSERT INTO books (id, updated_at, data) VALUES ('text-1', 100, ?1)",
        [json!({"id": "text-1", "title": "Novel", "format": "epub"}).to_string()],
    )?;
    conn.execute(
        "INSERT INTO chapters (id, book_id, chapter_index, data) VALUES ('text-1:0', 'text-1', 0, ?1)",
        [json!({
            "title": "Chapter 1",
            "blocks": [{"type": "paragraph", "text": "The quick brown fox jumps over the lazy dog."}]
        })
        .to_string()],
    )?;

    // Before indexing, both books are unindexed and returned by only_missing=true.
    let missing_before = select_books_to_index_conn(&conn, true)?;
    assert_eq!(missing_before, vec!["comic-1", "text-1"]);

    // Index both books (comic-1 produces 0 chunks, text-1 produces 1 chunk).
    for bid in &missing_before {
        let prepared = prepare_book_index_from_reader(&conn, bid)?.expect("book exists");
        commit_book_index_conn(&mut conn, bid, prepared)?;
    }

    // Stats must report BOTH books as indexed (including 0-chunk comic-1).
    let stats = collect_stats_conn(&conn)?;
    assert_eq!(stats.total_books, 2);
    assert_eq!(stats.indexed_books, 2);
    let comic_status = stats
        .books
        .iter()
        .find(|b| b.book_id == "comic-1")
        .expect("comic status");
    assert!(comic_status.indexed);
    assert_eq!(comic_status.chunk_count, 0);
    assert!(comic_status.updated_at.is_some());

    // Subsequent only_missing=true MUST NOT re-index comic-1!
    let missing_after = select_books_to_index_conn(&conn, true)?;
    assert!(
        missing_after.is_empty(),
        "zero-text book must not be re-queued: {missing_after:?}"
    );

    // If comic-1 is invalidated via pending_rag_indexes, it becomes unindexed and queued again.
    conn.execute("INSERT INTO pending_rag_indexes (book_id) VALUES ('comic-1')", [])?;
    let stats_pending = collect_stats_conn(&conn)?;
    assert_eq!(stats_pending.indexed_books, 1);
    assert_eq!(select_books_to_index_conn(&conn, true)?, vec!["comic-1"]);
    Ok(())
}

#[test]
fn rag_search_ranks_bm25_accurately_via_rowid_fts_join_without_tokens_json(
) -> Result<(), Box<dyn std::error::Error>> {
    let dir = tempfile::tempdir()?;
    let mut conn = crate::db::init_db(dir.path().to_path_buf())?;

    conn.execute(
        "INSERT INTO books (id, updated_at, data) VALUES ('b1', 100, ?1)",
        [json!({"id": "b1", "title": "Science Notes"}).to_string()],
    )?;
    conn.execute(
        "INSERT INTO chapters (id, book_id, chapter_index, data) VALUES ('b1:0', 'b1', 0, ?1)",
        [json!({
            "title": "Orbital Mechanics",
            "blocks": [
                {"type": "paragraph", "text": "Category theory explores abstract structures and functors across mathematics."},
                {"type": "paragraph", "text": "A stray cat slept peacefully on the warm windowsill while the cat purred softly."},
                {"type": "paragraph", "text": "三体世界中的黑暗森林法则描述了宇宙文明的生存博弈。"}
            ]
        })
        .to_string()],
    )?;

    let prepared = prepare_book_index_from_reader(&conn, "b1")?.expect("book exists");
    assert!(commit_book_index_conn(&mut conn, "b1", prepared)? >= 1);

    // Corrupt tokens_json to prove rag_search does NOT read or deserialize tokens_json!
    conn.execute("UPDATE rag_chunks SET tokens_json = 'NOT_VALID_JSON'", [])?;

    // Verify FTS5 rowid join returns candidates directly (not falling back to full scan).
    let fts_candidates = load_fts_candidate_rows(
        &conn,
        &[serde_json::to_string(&vec!["b1"])?],
        &build_fts_query(&query_terms("cat")).expect("fts query"),
    );
    assert!(
        fts_candidates.as_ref().is_some_and(|rows| !rows.is_empty()),
        "FTS5 rowid join must return candidate rows"
    );

    // Verify read_source_texts_conn extracts exact block range without SQL json_each.
    let source_texts = read_source_texts_conn(&conn, "b1", 0, 1, 2)?;
    assert_eq!(source_texts.len(), 2);
    assert!(source_texts[0].contains("stray cat"));
    assert!(source_texts[1].contains("黑暗森林"));

    // 1. ASCII whole-word BM25: "cat" must match "cat", NOT "category".
    let en_hits = rag_search_conn(&conn, "cat", Some(vec!["b1".into()]), 5, None, None)?;
    assert_eq!(en_hits.len(), 1);
    assert!(en_hits[0].content.contains("stray cat"));
    assert!(en_hits[0].bm25_score > 0.0);
    assert!(en_hits[0].matched_terms.iter().any(|t| t == "cat"));

    // Verify "category" alone does not get a false positive for "cat".
    conn.execute(
        "INSERT INTO books (id, updated_at, data) VALUES ('b2', 90, ?1)",
        [json!({"id": "b2", "title": "Math Only"}).to_string()],
    )?;
    conn.execute(
        "INSERT INTO chapters (id, book_id, chapter_index, data) VALUES ('b2:0', 'b2', 0, ?1)",
        [json!({
            "title": "Categories",
            "blocks": [{"type": "paragraph", "text": "Category theory defines categorical morphisms."}]
        })
        .to_string()],
    )?;
    let prep_b2 = prepare_book_index_from_reader(&conn, "b2")?.expect("book b2");
    commit_book_index_conn(&mut conn, "b2", prep_b2)?;
    conn.execute("UPDATE rag_chunks SET tokens_json = 'NOT_VALID_JSON'", [])?;

    let false_pos = rag_search_conn(&conn, "cat", Some(vec!["b2".into()]), 5, None, None)?;
    assert!(false_pos.is_empty(), "ASCII word boundary must reject 'category' for query 'cat'");

    // 2. CJK overlapping 2-gram / 3-gram BM25 + exact phrase bonus.
    let zh_hits = rag_search_conn(&conn, "黑暗森林", None, 5, None, None)?;
    assert_eq!(zh_hits.len(), 1);
    assert_eq!(zh_hits[0].book_id, "b1");
    assert!(zh_hits[0].bm25_score > 4.5, "should include exact phrase + BM25 score");

    // 3. Bounded top-K vector scan with precomputed query norm and model filter.
    let chunk_ids: Vec<String> = {
        let mut stmt = conn.prepare("SELECT id FROM rag_chunks ORDER BY rowid ASC")?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
        rows.collect::<rusqlite::Result<_>>()?
    };
    assert!(chunk_ids.len() >= 2);
    let emb_high = encode_f32_vec(&[1.0, 0.0, 0.0]);
    let emb_mid = encode_f32_vec(&[0.7, 0.7, 0.0]);
    conn.execute(
        "UPDATE rag_chunks SET embedding = ?1, embedding_model = 'm1' WHERE id = ?2",
        params![emb_high, &chunk_ids[0]],
    )?;
    conn.execute(
        "UPDATE rag_chunks SET embedding = ?1, embedding_model = 'm1' WHERE id = ?2",
        params![emb_mid, &chunk_ids[1]],
    )?;

    let top1 = scan_top_vector_candidates(&conn, &[], &[1.0, 0.0, 0.0], Some("m1"), 1)?;
    assert_eq!(top1.len(), 1);
    assert!(top1.contains_key(&chunk_ids[0]));
    assert!((top1[&chunk_ids[0]] - 1.0).abs() < 1e-5);

    let wrong_model =
        scan_top_vector_candidates(&conn, &[], &[1.0, 0.0, 0.0], Some("other-model"), 5)?;
    assert!(wrong_model.is_empty());

    Ok(())
}

fn make_candidate(
    id: &str,
    book_id: &str,
    chapter_index: i64,
    block_start: usize,
    block_end: usize,
    content: &str,
) -> CandidateChunk {
    CandidateChunk {
        id: id.to_string(),
        book_id: book_id.to_string(),
        book_title: format!("Book {book_id}"),
        chapter_index,
        chapter_title: format!("Chapter {chapter_index}"),
        block_start,
        block_end,
        char_count: content.chars().count() as f64,
        content: content.to_string(),
    }
}

#[test]
fn query_terms_and_fts_query_are_deterministic_on_long_mixed_queries() {
    let query = "三体世界中的黑暗森林法则与宇宙社会学公理猜疑链技术爆炸智子水滴面壁者 \
                 Dark Forest Fermi Paradox relativistic spacecraft civilization survival deterrence \
                 黑暗森林 宇宙文明 猜疑链 三体";
    let baseline = query_terms(query);
    assert!(
        baseline.len() > 30,
        "test query must exercise >30 terms, got {}: {:?}",
        baseline.len(),
        baseline
    );
    let baseline_fts = build_fts_query(&baseline).expect("fts query");

    // Longer meaningful words / 3-char jieba words must appear ahead of 2-char words.
    let pos_rel = baseline
        .iter()
        .position(|t| t == "relativistic")
        .expect("long English term");
    let pos_three_char = baseline
        .iter()
        .position(|t| t == "社会学")
        .expect("3-char jieba CJK word");
    let pos_bigram = baseline
        .iter()
        .position(|t| t == "森林")
        .expect("2-char jieba CJK word");
    assert!(
        pos_rel < pos_three_char && pos_three_char < pos_bigram,
        "expected relativistic ({pos_rel}) < 社会学 ({pos_three_char}) < 森林 ({pos_bigram})"
    );

    // Must be 100% identical across many repeated calls despite HashMap randomization.
    for _ in 0..32 {
        let repeated = query_terms(query);
        assert_eq!(repeated, baseline);
        assert_eq!(build_fts_query(&repeated).as_deref(), Some(baseline_fts.as_str()));
    }
}

#[test]
fn overlapping_chunks_in_same_chapter_are_deduplicated_and_merge_matched_terms() {
    let query = "dark forest axiom";
    let q_terms = query_terms(query);
    let docs = vec![
        make_candidate(
            "c1",
            "b1",
            0,
            1,
            3,
            "The dark forest axiom explains cosmic deterrence across galaxies. dark forest axiom.",
        ),
        // Overlaps c1 at block 3 and adds an extra matching term ("forest" / "axiom")
        make_candidate(
            "c2",
            "b1",
            0,
            3,
            5,
            "Later in the same passage the axiom is restated briefly.",
        ),
        // Disjoint passage in the same chapter must be preserved
        make_candidate(
            "c3",
            "b1",
            0,
            8,
            10,
            "Another distinct section mentions the dark forest hypothesis again.",
        ),
        // Same block range in a DIFFERENT chapter must NOT be deduplicated
        make_candidate(
            "c4",
            "b1",
            1,
            1,
            3,
            "Chapter 1 revisits the dark forest axiom.",
        ),
    ];

    // Force c2 to also carry a unique term ("deterrence" not in c1) to verify term merge:
    let merge_query = "dark forest deterrence";
    let merge_terms = query_terms(merge_query);
    let merge_docs = vec![
        make_candidate(
            "m1",
            "b1",
            0,
            1,
            3,
            "The dark forest dark forest dark forest theory defines survival.",
        ),
        make_candidate(
            "m2",
            "b1",
            0,
            3,
            5,
            "Mutual deterrence keeps civilizations silent.",
        ),
        make_candidate(
            "m3",
            "b1",
            0,
            8,
            10,
            "A distant paragraph about dark forest.",
        ),
    ];

    let hits = rank_rag_candidates(docs, HashMap::new(), query, &q_terms, 6, None);
    let hit_ids: Vec<&str> = hits.iter().map(|h| h.chunk_id.as_str()).collect();
    assert!(hit_ids.contains(&"c1"), "higher-ranked chunk must be kept: {hit_ids:?}");
    assert!(!hit_ids.contains(&"c2"), "overlapping chunk c2 must be deduplicated: {hit_ids:?}");
    assert!(hit_ids.contains(&"c3"), "non-overlapping chunk c3 must remain: {hit_ids:?}");
    assert!(hit_ids.contains(&"c4"), "different chapter c4 must remain: {hit_ids:?}");

    let merged_hits =
        rank_rag_candidates(merge_docs, HashMap::new(), merge_query, &merge_terms, 6, None);
    let m1 = merged_hits
        .iter()
        .find(|h| h.chunk_id == "m1")
        .expect("m1 kept");
    assert!(
        !merged_hits.iter().any(|h| h.chunk_id == "m2"),
        "overlapping m2 must be merged into m1"
    );
    assert!(
        m1.matched_terms.iter().any(|t| t == "deterrence"),
        "matched_terms from overlapping chunk m2 must merge into m1: {:?}",
        m1.matched_terms
    );
}

#[test]
fn chapter_diversity_spreads_across_chapters_and_backfills_single_chapter() {
    let query = "quantum resonance";
    let q_terms = query_terms(query);

    // Multi-chapter case: Ch0 has 4 stronger hits, Ch1 and Ch2 have 1 hit each.
    // With limit = 4, per_chapter_cap = 2 -> primary selects 2 from Ch0, 1 from Ch1, 1 from Ch2.
    let multi_docs = vec![
        make_candidate("ch0_a", "b1", 0, 0, 1, "quantum resonance quantum resonance quantum resonance"),
        make_candidate("ch0_b", "b1", 0, 4, 5, "quantum resonance quantum resonance"),
        make_candidate("ch0_c", "b1", 0, 8, 9, "quantum resonance in depth"),
        make_candidate("ch0_d", "b1", 0, 12, 13, "quantum resonance notes"),
        make_candidate("ch1_a", "b1", 1, 0, 1, "quantum briefly discussed"),
        make_candidate("ch2_a", "b1", 2, 0, 1, "resonance briefly discussed"),
    ];
    let multi_hits =
        rank_rag_candidates(multi_docs, HashMap::new(), query, &q_terms, 4, Some((100.0, 200.0)));
    assert_eq!(multi_hits.len(), 4);
    let ch0_count = multi_hits.iter().filter(|h| h.chapter_index == 0).count();
    let distinct_chapters: HashSet<i64> = multi_hits.iter().map(|h| h.chapter_index).collect();
    assert_eq!(ch0_count, 2, "Ch0 should be capped at 2 when other chapters match");
    assert_eq!(distinct_chapters.len(), 3, "hits should span chapters 0, 1, and 2");

    // Single-chapter case: 4 non-overlapping chunks in Ch0 with limit = 4.
    // Overflow must backfill so all 4 hits are still returned.
    let single_docs = vec![
        make_candidate("s0", "b1", 0, 0, 1, "quantum resonance one"),
        make_candidate("s1", "b1", 0, 4, 5, "quantum resonance two"),
        make_candidate("s2", "b1", 0, 8, 9, "quantum resonance three"),
        make_candidate("s3", "b1", 0, 12, 13, "quantum resonance four"),
    ];
    let single_hits =
        rank_rag_candidates(single_docs, HashMap::new(), query, &q_terms, 4, Some((100.0, 200.0)));
    assert_eq!(
        single_hits.len(),
        4,
        "single-chapter matches must backfill from overflow up to limit"
    );
}

#[test]
fn honest_scoring_content_hash_and_raw_rrf_score() -> Result<(), Box<dyn std::error::Error>> {
    // 1. Weak single-term partial hit on a multi-term query must NOT get pinned to 0.96.
    let multi_query = "quantum entanglement relativistic teleportation paradox";
    let multi_terms = query_terms(multi_query);
    let weak_docs = vec![make_candidate(
        "weak1",
        "b1",
        0,
        0,
        1,
        "This unrelated note briefly mentions a paradox once in passing without any physics context.",
    )];
    let weak_hits = rank_rag_candidates(
        weak_docs,
        HashMap::new(),
        multi_query,
        &multi_terms,
        5,
        Some((50.0, 180.0)),
    );
    assert_eq!(weak_hits.len(), 1);
    assert!(
        weak_hits[0].score < 0.65 && weak_hits[0].score > 0.05,
        "weak partial hit must score honestly lower than 0.96, got {}",
        weak_hits[0].score
    );
    assert_eq!(weak_hits[0].content_hash.len(), 16);
    assert!(weak_hits[0].content_hash.chars().all(|c| c.is_ascii_hexdigit()));
    assert_eq!(weak_hits[0].content_hash, compute_content_hash(&weak_hits[0].content));
    assert!(weak_hits[0].raw_rrf_score > 0.0);
    assert_eq!(weak_hits[0].bm25_rank, Some(1));
    assert_eq!(weak_hits[0].vector_rank, None);

    // 2. Strong exact + hybrid match must score high (~0.80..0.99) and carry both ranks + higher RRF.
    let strong_content = "Quantum entanglement relativistic teleportation paradox is analyzed in full detail.";
    let strong_docs = vec![make_candidate("strong1", "b1", 0, 0, 1, strong_content)];
    let mut vector_sims = HashMap::new();
    vector_sims.insert("strong1".to_string(), 0.88);
    let strong_hits = rank_rag_candidates(
        strong_docs,
        vector_sims,
        multi_query,
        &multi_terms,
        5,
        Some((50.0, 180.0)),
    );
    assert_eq!(strong_hits.len(), 1);
    let s = &strong_hits[0];
    assert_eq!(s.match_mode, "hybrid");
    assert!(
        s.score >= 0.80 && s.score <= 0.99,
        "strong exact hybrid hit should score in [0.80, 0.99], got {}",
        s.score
    );
    assert!(
        s.score > weak_hits[0].score + 0.30,
        "strong hybrid hit ({}) must significantly outscore weak partial hit ({})",
        s.score,
        weak_hits[0].score
    );
    assert_eq!(s.bm25_rank, Some(1));
    assert_eq!(s.vector_rank, Some(1));
    let expected_rrf: f64 = (1.0 / 61.0 + 1.15 / 61.0) * 1_000_000.0;
    assert!(
        (s.raw_rrf_score - expected_rrf.round() / 1_000_000.0).abs() < 1e-6,
        "unexpected raw_rrf_score: {}",
        s.raw_rrf_score
    );
    assert_eq!(s.content_hash, compute_content_hash(strong_content));

    // 3. Corpus-level stats helper returns accurate (N, avgdl) for full DB and filtered books.
    let dir = tempfile::tempdir()?;
    let mut conn = crate::db::init_db(dir.path().to_path_buf())?;
    conn.execute(
        "INSERT INTO books (id, updated_at, data) VALUES ('b1', 100, ?1)",
        [json!({"id": "b1", "title": "Book One"}).to_string()],
    )?;
    conn.execute(
        "INSERT INTO chapters (id, book_id, chapter_index, data) VALUES ('b1:0', 'b1', 0, ?1)",
        [json!({
            "title": "Ch 1",
            "blocks": [{"type": "paragraph", "text": "alpha beta gamma delta epsilon"}]
        })
        .to_string()],
    )?;
    let prep = prepare_book_index_from_reader(&conn, "b1")?.expect("b1");
    commit_book_index_conn(&mut conn, "b1", prep)?;

    let (count, avgdl) = load_corpus_stats(&conn, &[])?;
    assert_eq!(count, 1.0);
    assert!(avgdl >= 20.0);

    let filtered = vec![serde_json::to_string(&vec!["missing-book"])?];
    let (empty_count, empty_avg) = load_corpus_stats(&conn, &filtered)?;
    assert_eq!(empty_count, 0.0);
    assert_eq!(empty_avg, 0.0);

    Ok(())
}

#[test]
fn jieba_cjk_segmentation_precision_and_no_cross_boundary_bigrams(
) -> Result<(), Box<dyn std::error::Error>> {
    // 1. Classic Chinese segmentation ambiguity: "南京市长江大桥"
    let bridge_tf = tokenize_tf("南京市长江大桥");
    for expected in ["南京市", "长江大桥", "南京", "长江", "大桥"] {
        assert!(
            bridge_tf.contains_key(expected),
            "expected '{expected}' in tokens for 南京市长江大桥, got: {bridge_tf:?}"
        );
    }
    assert!(
        !bridge_tf.contains_key("市长"),
        "must NOT produce cross-boundary false bigram '市长': {bridge_tf:?}"
    );
    assert!(
        !bridge_tf.contains_key("市长江"),
        "must NOT produce cross-boundary false trigram '市长江': {bridge_tf:?}"
    );

    // 2. Compound phrase: "计算机技术" must yield 计算机 + 技术 WITHOUT cross-boundary "机技".
    let cs_tf = tokenize_tf("计算机技术");
    assert!(
        cs_tf.contains_key("计算机"),
        "expected '计算机' in {cs_tf:?}"
    );
    assert!(cs_tf.contains_key("技术"), "expected '技术' in {cs_tf:?}");
    assert!(
        !cs_tf.contains_key("机技"),
        "must NOT produce cross-boundary false bigram '机技': {cs_tf:?}"
    );

    // 3. Single-char Chinese particles/stopwords are stripped inside multi-char runs,
    //    while standalone 1-char runs are still preserved.
    let stop_tf = tokenize_tf("微软和谷歌在人工智能领域的竞争");
    for expected in ["微软", "谷歌", "人工智能", "领域", "竞争"] {
        assert!(
            stop_tf.contains_key(expected),
            "expected '{expected}' in {stop_tf:?}"
        );
    }
    for noise in ["和", "在", "的", "软和", "和谷"] {
        assert!(
            !stop_tf.contains_key(noise),
            "must NOT emit stopword/cross-boundary noise '{noise}': {stop_tf:?}"
        );
    }
    assert!(
        tokenize_tf("猫").contains_key("猫"),
        "standalone 1-char CJK run must still be emitted"
    );
    let q_with_spaced_stop = query_terms("微软 的 谷歌");
    assert!(
        !q_with_spaced_stop.iter().any(|t| t == "的"),
        "single-char Chinese stopword should not pollute multi-term query_terms: {q_with_spaced_stop:?}"
    );

    // 4. Long >=4-char compound / transliterated names emit intra-word sub-terms strictly
    //    inside the word without ever crossing word boundaries around particles.
    let oov_tf = tokenize_tf("克里斯托弗的电影");
    assert!(
        oov_tf.contains_key("电影") && oov_tf.contains_key("克里斯托弗"),
        "expected '克里斯托弗' and '电影' in {oov_tf:?}"
    );
    assert!(
        oov_tf.contains_key("克里斯") && oov_tf.contains_key("斯托弗"),
        "expected intra-word sub-terms for long transliterated name: {oov_tf:?}"
    );
    assert!(
        !oov_tf.contains_key("弗的") && !oov_tf.contains_key("的电"),
        "must NOT cross word boundaries around particles: {oov_tf:?}"
    );
    // Also verify an un-decomposed 4-char word ("四面楚歌" / "自始至终") gets intra-word 2-gram fallback
    // strictly within the 4-char word and never across neighbors.
    let idiom_tf = tokenize_tf("四面楚歌的困境");
    assert!(
        idiom_tf.contains_key("四面楚歌") && idiom_tf.contains_key("困境"),
        "expected '四面楚歌' and '困境' in {idiom_tf:?}"
    );
    assert!(
        idiom_tf.contains_key("四面") && idiom_tf.contains_key("楚歌"),
        "expected intra-word 2-grams inside un-decomposed 4-char word: {idiom_tf:?}"
    );
    assert!(
        !idiom_tf.contains_key("歌的") && !idiom_tf.contains_key("的困"),
        "must NOT cross word boundaries: {idiom_tf:?}"
    );

    // 5. End-to-end search precision: querying "计算机技术" must NOT falsely hit "无人机技能培训".
    let dir = tempfile::tempdir()?;
    let mut conn = crate::db::init_db(dir.path().to_path_buf())?;
    conn.execute(
        "INSERT INTO books (id, updated_at, data) VALUES ('b-cs', 200, ?1)",
        [json!({"id": "b-cs", "title": "CS"}).to_string()],
    )?;
    conn.execute(
        "INSERT INTO chapters (id, book_id, chapter_index, data) VALUES ('b-cs:0', 'b-cs', 0, ?1)",
        [json!({
            "title": "概论",
            "blocks": [{"type": "paragraph", "text": "现代计算机技术的发展推动了人工智能革命。"}]
        })
        .to_string()],
    )?;
    conn.execute(
        "INSERT INTO books (id, updated_at, data) VALUES ('b-drone', 100, ?1)",
        [json!({"id": "b-drone", "title": "Drone"}).to_string()],
    )?;
    conn.execute(
        "INSERT INTO chapters (id, book_id, chapter_index, data) VALUES ('b-drone:0', 'b-drone', 0, ?1)",
        [json!({
            "title": "飞行",
            "blocks": [{"type": "paragraph", "text": "无人机技能培训涵盖航拍与安全规范。"}]
        })
        .to_string()],
    )?;
    for bid in ["b-cs", "b-drone"] {
        let prep = prepare_book_index_from_reader(&conn, bid)?.expect("book");
        commit_book_index_conn(&mut conn, bid, prep)?;
    }

    let hits = rag_search_conn(&conn, "计算机技术", None, 5, None, None)?;
    assert_eq!(hits.len(), 1, "expected only CS book, got: {:?}", hits.iter().map(|h| &h.book_id).collect::<Vec<_>>());
    assert_eq!(hits[0].book_id, "b-cs");

    Ok(())
}

#[test]
fn japanese_kana_tokenization_and_fts_retrieval() -> Result<(), Box<dyn std::error::Error>> {
    // 1. Mixed Katakana + Hiragana particle + Kanji: "マイクロカーネルの設計"
    let mk_tf = tokenize_tf("マイクロカーネルの設計");
    assert!(
        mk_tf.contains_key("マイクロカーネル"),
        "expected full katakana word 'マイクロカーネル', got: {mk_tf:?}"
    );
    for gram in ["マイ", "イク", "クロ", "ロカ", "カー", "ーネ", "ネル"] {
        assert!(
            mk_tf.contains_key(gram),
            "expected katakana 2-gram '{gram}' in {mk_tf:?}"
        );
    }
    assert!(
        !mk_tf.contains_key("の") && !mk_tf.contains_key("ルの"),
        "single-char hiragana particle 'の' must not pollute katakana word: {mk_tf:?}"
    );
    assert!(
        mk_tf.contains_key("設計") || (mk_tf.contains_key("設") && mk_tf.contains_key("計")),
        "expected kanji terms from '設計' in {mk_tf:?}"
    );

    // 2. Katakana loanword and Hiragana word tokenization
    let prog_tf = tokenize_tf("プログラミング");
    assert!(prog_tf.contains_key("プログラミング"), "got: {prog_tf:?}");
    assert!(
        prog_tf.contains_key("プロ") && prog_tf.contains_key("ング"),
        "got: {prog_tf:?}"
    );
    let hira_tf = tokenize_tf("ひらがな");
    assert!(hira_tf.contains_key("ひらがな"), "got: {hira_tf:?}");
    assert!(
        hira_tf.contains_key("ひら")
            && hira_tf.contains_key("らが")
            && hira_tf.contains_key("がな"),
        "got: {hira_tf:?}"
    );
    // Adjacent Katakana + Hiragana particle + Hiragana still splits cleanly at Katakana->Hiragana
    // boundary and preserves overlapping 2-grams for substring recall ("ひら"/"らが"/"がな").
    let mixed_kana_tf = tokenize_tf("プログラミングとひらがな");
    assert!(
        mixed_kana_tf.contains_key("プログラミング") && !mixed_kana_tf.contains_key("グと"),
        "katakana->hiragana boundary must not bleed across scripts: {mixed_kana_tf:?}"
    );
    assert!(
        mixed_kana_tf.contains_key("ひら")
            && mixed_kana_tf.contains_key("らが")
            && mixed_kana_tf.contains_key("がな"),
        "hiragana 2-grams must enable recall even after particle 'と': {mixed_kana_tf:?}"
    );

    // 3. End-to-end SQLite FTS5 + BM25 search over Japanese content
    let dir = tempfile::tempdir()?;
    let mut conn = crate::db::init_db(dir.path().to_path_buf())?;
    conn.execute(
        "INSERT INTO books (id, updated_at, data) VALUES ('jp-1', 100, ?1)",
        [json!({"id": "jp-1", "title": "OS 入門"}).to_string()],
    )?;
    conn.execute(
        "INSERT INTO chapters (id, book_id, chapter_index, data) VALUES ('jp-1:0', 'jp-1', 0, ?1)",
        [json!({
            "title": "カーネル構造",
            "blocks": [
                {"type": "paragraph", "text": "マイクロカーネルの設計では最小限の機能だけをカーネル空間に置きます。"},
                {"type": "paragraph", "text": "システムプログラミング入門とひらがな表記の解説。"}
            ]
        })
        .to_string()],
    )?;
    let prep = prepare_book_index_from_reader(&conn, "jp-1")?.expect("jp book");
    commit_book_index_conn(&mut conn, "jp-1", prep)?;

    // Verify FTS5 directly matches Katakana & Hiragana queries via rowid join.
    for q in ["マイクロカーネル", "プログラミング", "ひらがな"] {
        let fts_q = build_fts_query(&query_terms(q)).expect("kana fts query");
        let fts_rows = load_fts_candidate_rows(&conn, &[], &fts_q);
        assert!(
            fts_rows.as_ref().is_some_and(|rows| !rows.is_empty()),
            "FTS5 must retrieve Japanese query '{q}' (fts_q={fts_q})"
        );
        let hits = rag_search_conn(&conn, q, None, 5, None, None)?;
        assert_eq!(hits.len(), 1, "expected Japanese hit for '{q}'");
        assert_eq!(hits[0].book_id, "jp-1");
        assert!(hits[0].bm25_score > 4.5, "expected exact phrase + BM25 for '{q}', got {}", hits[0].bm25_score);
    }

    Ok(())
}

#[test]
fn plq8_vector_quantization_size_accuracy_zero_and_legacy_compat(
) -> Result<(), Box<dyn std::error::Error>> {
    // 1. Verify exact byte size = 8 + dim (~4x smaller than 4 * dim) and magic header.
    for dim in [3usize, 64, 768, 1536] {
        let v: Vec<f32> = (0..dim).map(|i| ((i as f32) * 0.137).sin()).collect();
        let raw = encode_f32_vec(&v);
        let q8 = encode_quantized_vec(&v);
        assert_eq!(raw.len(), dim * 4);
        assert_eq!(q8.len(), 8 + dim);
        assert_eq!(&q8[..4], b"PLQ8");
        if dim >= 768 {
            let ratio = (raw.len() as f64) / (q8.len() as f64);
            assert!(
                ratio > 3.9,
                "expected ~4x compression for dim={dim}, got {ratio:.2}x"
            );
        }
    }

    // 2. Verify cosine similarity accuracy (< 0.005 error) across positive, negative,
    //    orthogonal, and high-dimensional (768 & 1536) vectors.
    let assert_close = |a: &[f32], b: &[f32], label: &str| {
        let norm_a = vector_norm(a);
        let raw_sim = cosine_similarity_bytes_with_norm(a, norm_a, &encode_f32_vec(b));
        let q8_sim = cosine_similarity_bytes_with_norm(a, norm_a, &encode_quantized_vec(b));
        let err = (raw_sim - q8_sim).abs();
        assert!(
            err < 0.005,
            "[{label}] PLQ8 similarity error too high: raw={raw_sim:.6}, q8={q8_sim:.6}, err={err:.6}"
        );
    };

    assert_close(&[0.6, 0.8, 0.0], &[0.6, 0.8, 0.0], "identical-3d");
    assert_close(&[0.3, -0.7, 0.5, 0.1], &[0.4, -0.6, 0.45, -0.2], "positive-4d");
    assert_close(&[0.3, -0.7, 0.5, 0.1], &[-0.3, 0.7, -0.5, -0.1], "opposite-4d");
    assert_close(&[1.0, 0.0, 0.0, 0.0], &[0.0, 1.0, 0.0, 0.0], "orthogonal-4d");
    assert_close(&[1.0, -1.0, 0.5, -0.5], &[1.0, 1.0, 0.5, 0.5], "orthogonal-mixed-4d");

    // Deterministic high-dimensional vectors (768 and 1536 dims)
    for dim in [768usize, 1536usize] {
        let q: Vec<f32> = (0..dim)
            .map(|i| ((i as f32) * 0.731 + 0.1).sin() + 0.5 * ((i as f32) * 1.913).cos())
            .collect();
        let pos: Vec<f32> = (0..dim)
            .map(|i| 0.8 * q[i] + 0.2 * ((i as f32) * 2.371).sin())
            .collect();
        let neg: Vec<f32> = q.iter().map(|&x| -x).collect();
        let indep: Vec<f32> = (0..dim)
            .map(|i| ((i as f32) * std::f32::consts::PI + 1.2).cos())
            .collect();

        assert_close(&q, &q, &format!("self-{dim}d"));
        assert_close(&q, &pos, &format!("positive-{dim}d"));
        assert_close(&q, &neg, &format!("negative-{dim}d"));
        assert_close(&q, &indep, &format!("near-ortho-{dim}d"));
    }

    // 3. Zero vector and non-finite handling (returns 0.0, never NaN)
    let zero_vec = vec![0.0f32; 128];
    let zero_q8 = encode_quantized_vec(&zero_vec);
    assert_eq!(zero_q8.len(), 8 + 128);
    assert_eq!(f32::from_le_bytes([zero_q8[4], zero_q8[5], zero_q8[6], zero_q8[7]]), 0.0);
    let probe: Vec<f32> = (0..128).map(|i| (i as f32 + 1.0) * 0.01).collect();
    let probe_norm = vector_norm(&probe);
    let zero_sim = cosine_similarity_bytes_with_norm(&probe, probe_norm, &zero_q8);
    assert_eq!(zero_sim, 0.0);
    assert!(!zero_sim.is_nan());

    let zero_query_sim = cosine_similarity_bytes_with_norm(&zero_vec, 0.0, &encode_quantized_vec(&probe));
    assert_eq!(zero_query_sim, 0.0);

    let nan_q8 = encode_quantized_vec(&[f32::NAN, f32::INFINITY, 1.0, -1.0]);
    let nan_sim = cosine_similarity_bytes_with_norm(&[0.0, 0.0, 1.0, -1.0], 2.0f32.sqrt(), &nan_q8);
    assert!((nan_sim - 1.0).abs() < 1e-4 && nan_sim.is_finite());

    // 4. Seamless mixed-DB compatibility: legacy raw f32 BLOBs + new PLQ8 BLOBs in same SQLite table!
    let dir = tempfile::tempdir()?;
    let conn = crate::db::init_db(dir.path().to_path_buf())?;
    conn.execute(
        "INSERT INTO books (id, updated_at, data) VALUES ('vec-mix', 100, ?1)",
        [json!({"id": "vec-mix", "title": "Mixed Vectors"}).to_string()],
    )?;
    conn.execute(
        "INSERT INTO chapters (id, book_id, chapter_index, data) VALUES ('vec-mix:0', 'vec-mix', 0, ?1)",
        [json!({
            "title": "Embeddings",
            "blocks": [
                {"type": "paragraph", "text": "Legacy chunk paragraph one with plenty of words so each block becomes a distinct chunk in the index."},
                {"type": "paragraph", "text": "Quantized chunk paragraph two with different topic content for semantic retrieval testing."}
            ]
        })
        .to_string()],
    )?;
    // Directly insert two chunks: one with legacy f32 BLOB, one with PLQ8 BLOB.
    let q_vec = vec![0.9, 0.4, -0.2, 0.1, 0.5, -0.6];
    let legacy_vec = vec![0.85, 0.45, -0.15, 0.12, 0.48, -0.55];
    let q8_vec = vec![0.9, 0.4, -0.2, 0.1, 0.5, -0.6];

    let legacy_blob = encode_f32_vec(&legacy_vec);
    let q8_blob = encode_quantized_vec(&q8_vec);
    assert_eq!(legacy_blob.len(), 24);
    assert_eq!(q8_blob.len(), 14);

    conn.execute(
        "INSERT INTO rag_chunks (id, book_id, book_title, chapter_index, chapter_title, block_start, block_end, content, tokens_json, char_count, embedding, embedding_model, updated_at)
         VALUES ('chunk-legacy', 'vec-mix', 'Mixed Vectors', 0, 'Embeddings', 0, 0, 'legacy text', '{}', 11, ?1, 'embed-v1', 100)",
        params![legacy_blob],
    )?;
    conn.execute(
        "INSERT INTO rag_chunks (id, book_id, book_title, chapter_index, chapter_title, block_start, block_end, content, tokens_json, char_count, embedding, embedding_model, updated_at)
         VALUES ('chunk-plq8', 'vec-mix', 'Mixed Vectors', 0, 'Embeddings', 1, 1, 'plq8 text', '{}', 9, ?1, 'embed-v1', 100)",
        params![q8_blob],
    )?;

    let hits = scan_top_vector_candidates(&conn, &[], &q_vec, Some("embed-v1"), 10)?;
    assert_eq!(hits.len(), 2, "must decode both legacy f32 and PLQ8 blobs: {hits:?}");
    assert!(
        hits["chunk-plq8"] > 0.995,
        "PLQ8 identical vector must score >0.995, got {}",
        hits["chunk-plq8"]
    );
    assert!(
        hits["chunk-legacy"] > 0.98 && hits["chunk-legacy"] < hits["chunk-plq8"],
        "legacy vector must score accurately alongside PLQ8: {hits:?}"
    );

    Ok(())
}

#[test]
fn simd_unrolled_cosine_matches_scalar_across_aligned_and_unaligned_dims() {
    for dim in [1usize, 7, 8, 9, 31, 32, 384, 768] {
        let q: Vec<f32> = (0..dim)
            .map(|i| ((i as f32 * 0.37).sin()) * 0.8 + ((i % 5) as f32 - 2.0) * 0.15)
            .collect();
        let d: Vec<f32> = (0..dim)
            .map(|i| ((i as f32 * 0.29 + 0.4).cos()) * 0.9)
            .collect();

        let scalar_q_norm = q.iter().map(|&x| x * x).sum::<f32>().sqrt();
        let simd_q_norm = vector_norm(&q);
        assert!(
            (scalar_q_norm - simd_q_norm).abs() < 1e-4,
            "dim={dim} norm mismatch: scalar={scalar_q_norm} simd={simd_q_norm}"
        );

        let f32_blob = encode_f32_vec(&d);
        let scalar_dot: f32 = q.iter().zip(&d).map(|(&a, &b)| a * b).sum();
        let scalar_d_norm = d.iter().map(|&x| x * x).sum::<f32>().sqrt();
        let expected = (scalar_dot / (scalar_q_norm * scalar_d_norm)).clamp(-1.0, 1.0);
        let got_f32 = cosine_similarity_bytes_with_norm(&q, simd_q_norm, &f32_blob);
        assert!(
            (expected - got_f32).abs() < 1e-4,
            "dim={dim} f32 cosine mismatch: expected={expected} got={got_f32}"
        );

        let q8_blob = encode_quantized_vec(&d);
        let got_q8 = cosine_similarity_bytes_with_norm(&q, simd_q_norm, &q8_blob);
        assert!(
            (expected - got_q8).abs() < 2e-2,
            "dim={dim} plq8 cosine drift too large: expected={expected} got={got_q8}"
        );
    }
}

#[allow(clippy::too_many_arguments)]
fn make_search_result(
    chunk_id: &str,
    book_id: &str,
    chapter_index: i64,
    block_start: usize,
    block_end: usize,
    content: &str,
    snippet: &str,
    score: f64,
    bm25_score: f64,
    vector_score: Option<f64>,
    match_mode: &str,
    matched_terms: &[&str],
    raw_rrf_score: f64,
    bm25_rank: Option<usize>,
    vector_rank: Option<usize>,
) -> RagSearchResult {
    RagSearchResult {
        chunk_id: chunk_id.to_string(),
        book_id: book_id.to_string(),
        book_title: format!("Book {book_id}"),
        chapter_index,
        chapter_title: format!("Chapter {chapter_index}"),
        block_start,
        block_end,
        content_hash: compute_content_hash(content),
        content: content.to_string(),
        snippet: snippet.to_string(),
        score,
        bm25_score,
        vector_score,
        match_mode: match_mode.to_string(),
        matched_terms: matched_terms.iter().map(|s| (*s).to_string()).collect(),
        raw_rrf_score,
        bm25_rank,
        vector_rank,
    }
}

#[test]
fn merge_adjacent_chapter_results_stitches_overlapping_chunks_dedupes_text_and_promotes_hybrid() {
    let shared_block = "Shared overlapping paragraph created by the one-block sliding window.";
    let hit_a = make_search_result(
        "b1_0_0",
        "b1",
        0,
        0,
        2,
        &format!("Opening paragraph introducing the theory.\n{shared_block}"),
        "Opening snippet",
        0.74,
        4.25,
        None,
        "bm25",
        &["theory", "shared"],
        0.016,
        Some(3),
        None,
    );
    let hit_b = make_search_result(
        "b1_0_1",
        "b1",
        0,
        2,
        4,
        &format!("{shared_block}\nClosing paragraph explaining cosmic deterrence."),
        "Closing snippet",
        0.91,
        0.0,
        Some(0.89),
        "vector",
        &["deterrence", "shared"],
        0.0188,
        None,
        Some(1),
    );
    // Immediately adjacent (block_end 4 -> block_start 5) chunk should also stitch cleanly.
    let hit_c = make_search_result(
        "b1_0_2",
        "b1",
        0,
        5,
        6,
        "Immediately adjacent follow-up block continuing the argument.",
        "Adjacent snippet",
        0.62,
        2.1,
        Some(0.61),
        "bm25",
        &["argument", "theory"],
        0.014,
        Some(5),
        Some(4),
    );

    // Feed out of block order to confirm sorting by (block_start, block_end) inside each chapter.
    let merged = postprocess::merge_adjacent_chapter_results(vec![hit_c, hit_b, hit_a]);
    assert_eq!(merged.len(), 1, "overlapping + adjacent hits must stitch into one result");

    let item = &merged[0];
    assert_eq!(item.block_start, 0);
    assert_eq!(item.block_end, 6);
    assert_eq!(
        item.content.matches(shared_block).count(),
        1,
        "overlapping shared block must appear exactly once: {}",
        item.content
    );
    assert_eq!(
        item.content,
        format!(
            "Opening paragraph introducing the theory.\n{shared_block}\n\
             Closing paragraph explaining cosmic deterrence.\n\
             Immediately adjacent follow-up block continuing the argument."
        )
    );
    // Higher-scoring hit (hit_b) retains chunk_id and snippet.
    assert_eq!(item.chunk_id, "b1_0_1");
    assert_eq!(item.snippet, "Closing snippet");
    assert_eq!(item.score, 0.91);
    assert_eq!(item.bm25_score, 4.25);
    assert_eq!(item.vector_score, Some(0.89));
    assert_eq!(item.raw_rrf_score, 0.0188);
    assert_eq!(item.bm25_rank, Some(3));
    assert_eq!(item.vector_rank, Some(1));
    assert_eq!(item.match_mode, "hybrid");
    assert_eq!(
        item.matched_terms,
        vec!["deterrence", "shared", "theory", "argument"]
    );
    assert_eq!(item.content_hash, compute_content_hash(&item.content));
}

#[test]
fn merge_adjacent_chapter_results_respects_max_chars_cap_and_descending_score_order() {
    let part_a = "A".repeat(700);
    let part_b = "B".repeat(700);
    let hit_a = make_search_result(
        "b1_0_0",
        "b1",
        0,
        0,
        2,
        &part_a,
        "snip a",
        0.60,
        2.0,
        None,
        "bm25",
        &["alpha"],
        0.015,
        Some(2),
        None,
    );
    let hit_b = make_search_result(
        "b1_0_1",
        "b1",
        0,
        2,
        4,
        &part_b,
        "snip b",
        0.92,
        5.0,
        None,
        "bm25",
        &["beta"],
        0.018,
        Some(1),
        None,
    );
    let hit_other = make_search_result(
        "b2_0_0",
        "b2",
        0,
        0,
        1,
        "Standalone result in another book.",
        "snip other",
        0.81,
        3.5,
        None,
        "bm25",
        &["gamma"],
        0.016,
        Some(3),
        None,
    );

    let merged = postprocess::merge_adjacent_chapter_results(vec![hit_a, hit_other, hit_b]);
    assert_eq!(
        merged.len(),
        3,
        "stitched text > 1200 chars must stay separate instead of creating mega-chunks"
    );
    // Final results must preserve descending score order.
    let scores: Vec<f64> = merged.iter().map(|r| r.score).collect();
    assert_eq!(scores, vec![0.92, 0.81, 0.60]);
}

#[test]
fn merge_adjacent_chapter_results_never_merges_non_adjacent_or_cross_chapter_or_cross_book() {
    let ch0_first = make_search_result(
        "b1_0_0",
        "b1",
        0,
        0,
        1,
        "Chapter 0 early passage.",
        "snip 1",
        0.90,
        4.0,
        None,
        "bm25",
        &["early"],
        0.018,
        Some(1),
        None,
    );
    // Same book, same chapter, gap of 1 block (block 2 missing): 3 > 1 + 1 -> must NOT merge.
    let ch0_disjoint = make_search_result(
        "b1_0_2",
        "b1",
        0,
        3,
        4,
        "Chapter 0 later passage separated by block 2.",
        "snip 2",
        0.75,
        3.0,
        None,
        "bm25",
        &["later"],
        0.016,
        Some(2),
        None,
    );
    // Same book, DIFFERENT chapter with overlapping block indices -> must NOT merge.
    let ch1_same_blocks = make_search_result(
        "b1_1_0",
        "b1",
        1,
        1,
        2,
        "Chapter 1 passage with overlapping block numbers.",
        "snip 3",
        0.85,
        3.5,
        None,
        "vector",
        &["ch1"],
        0.017,
        None,
        Some(1),
    );
    // DIFFERENT book, same chapter & overlapping block indices -> must NOT merge.
    let b2_same_chapter = make_search_result(
        "b2_0_0",
        "b2",
        0,
        1,
        2,
        "Book 2 chapter 0 passage with overlapping block numbers.",
        "snip 4",
        0.80,
        3.2,
        None,
        "vector",
        &["b2"],
        0.0165,
        None,
        Some(2),
    );

    let merged = postprocess::merge_adjacent_chapter_results(vec![
        ch0_disjoint,
        b2_same_chapter,
        ch1_same_blocks,
        ch0_first,
    ]);
    assert_eq!(merged.len(), 4, "none of these 4 hits may be merged");
    let ids: Vec<&str> = merged.iter().map(|r| r.chunk_id.as_str()).collect();
    assert_eq!(ids, vec!["b1_0_0", "b1_1_0", "b2_0_0", "b1_0_2"]);
}

#[test]
fn stitch_chunk_texts_handles_subsumption_cjk_suffix_prefix_and_short_non_overlap() {
    // 1. Subsumption: next contained in prev.
    assert_eq!(
        postprocess::stitch_chunk_texts("Alpha\nBeta\nGamma", "Beta"),
        "Alpha\nBeta\nGamma"
    );
    // 2. Inline CJK suffix-prefix overlap >= 12 chars (UTF-8 safe).
    let prev_zh = "前文铺垫。黑暗森林法则阐述了宇宙社会学公理";
    let next_zh = "黑暗森林法则阐述了宇宙社会学公理与猜疑链的必然性。";
    assert_eq!(
        postprocess::stitch_chunk_texts(prev_zh, next_zh),
        "前文铺垫。黑暗森林法则阐述了宇宙社会学公理与猜疑链的必然性。"
    );
    // 3. Suffix-prefix overlap < 12 chars (and not a full line) does NOT strip text.
    assert_eq!(
        postprocess::stitch_chunk_texts("hello world", "world peace"),
        "hello world\nworld peace"
    );
}

#[test]
fn expand_short_chunks_with_neighbors_enriches_short_hits_within_chapter_and_cap(
) -> Result<(), Box<dyn std::error::Error>> {
    let dir = tempfile::tempdir()?;
    let conn = crate::db::init_db(dir.path().to_path_buf())?;

    let insert_chunk = |id: &str,
                        book_id: &str,
                        chapter_index: i64,
                        block_start: i64,
                        block_end: i64,
                        content: &str|
     -> rusqlite::Result<()> {
        conn.execute(
            "INSERT INTO rag_chunks (
                id, book_id, book_title, chapter_index, chapter_title,
                block_start, block_end, content, tokens_json, char_count,
                embedding, embedding_model, updated_at
             ) VALUES (?1, ?2, 'Test Book', ?3, 'Test Chapter', ?4, ?5, ?6, '{}', ?7, NULL, NULL, 100)",
            params![
                id,
                book_id,
                chapter_index,
                block_start,
                block_end,
                content,
                content.chars().count() as i64
            ],
        )?;
        Ok(())
    };

    // Chapter 0: 3 sliding-window chunks around a short middle hit (< 320 chars).
    let shared_prev = "Shared transition line leading into the core statement.";
    let shared_next = "Core matched statement explaining the cosmic axiom.";
    let prev_text = format!(
        "Preceding context paragraph providing essential background on early stellar diplomacy.\n{shared_prev}"
    );
    let mid_text = format!("{shared_prev}\n{shared_next}");
    let next_text = format!(
        "{shared_next}\nSucceeding context paragraph detailing why silent observers survive longer."
    );
    assert!(mid_text.chars().count() < postprocess::SHORT_CHUNK_MIN_CHARS);

    insert_chunk("b1_0_0", "b1", 0, 0, 1, &prev_text)?;
    insert_chunk("b1_0_1", "b1", 0, 1, 2, &mid_text)?;
    insert_chunk("b1_0_2", "b1", 0, 2, 3, &next_text)?;

    // Chapter 1: single isolated short chunk -> must NEVER pull from Chapter 0 or Chapter 2.
    let isolated_text = "Standalone short note in chapter one.";
    insert_chunk("b1_1_0", "b1", 1, 0, 0, isolated_text)?;

    // Chapter 2: huge prev neighbor (> 760 chars) + moderate next neighbor (~220 chars).
    // Prev would push total > 820, so expansion must skip prev and expand with next while staying <= 820.
    let huge_prev = format!("Huge previous section: {}", "x".repeat(760));
    let ch2_hit_text = "Short target chunk in chapter two needing surrounding explanation.";
    let moderate_next = "Next paragraph in chapter two adding helpful explanation without exceeding the expansion budget.";
    insert_chunk("b1_2_0", "b1", 2, 0, 1, &huge_prev)?;
    insert_chunk("b1_2_1", "b1", 2, 2, 2, ch2_hit_text)?;
    insert_chunk("b1_2_2", "b1", 2, 3, 4, moderate_next)?;

    // Chapter 3: already-long hit (>= 320 chars) with neighbors -> must remain untouched.
    let long_hit_text = format!("Already sufficiently long chunk: {}", "y".repeat(330));
    insert_chunk("b1_3_0", "b1", 3, 0, 0, "Should not be prepended.")?;
    insert_chunk("b1_3_1", "b1", 3, 1, 2, &long_hit_text)?;
    insert_chunk("b1_3_2", "b1", 3, 3, 3, "Should not be appended.")?;

    // Different book b2 has neighbors around block 1 in chapter 0; b3 has an isolated hit at block 1 in chapter 0.
    insert_chunk("b2_0_0", "b2", 0, 0, 0, "Book two preceding neighbor.")?;
    insert_chunk("b2_0_2", "b2", 0, 2, 2, "Book two succeeding neighbor.")?;
    let b3_text = "Book three isolated short hit.";
    insert_chunk("b3_0_0", "b3", 0, 1, 1, b3_text)?;

    let mut results = vec![
        make_search_result(
            "b1_0_1",
            "b1",
            0,
            1,
            2,
            &mid_text,
            "Exact original snippet",
            0.90,
            4.5,
            None,
            "bm25",
            &["axiom"],
            0.018,
            Some(1),
            None,
        ),
        make_search_result(
            "b1_1_0",
            "b1",
            1,
            0,
            0,
            isolated_text,
            "Isolated snippet",
            0.80,
            3.5,
            None,
            "bm25",
            &["note"],
            0.016,
            Some(2),
            None,
        ),
        make_search_result(
            "b1_2_1",
            "b1",
            2,
            2,
            2,
            ch2_hit_text,
            "Ch2 snippet",
            0.75,
            3.0,
            None,
            "bm25",
            &["target"],
            0.015,
            Some(3),
            None,
        ),
        make_search_result(
            "b1_3_1",
            "b1",
            3,
            1,
            2,
            &long_hit_text,
            "Long snippet",
            0.70,
            2.8,
            None,
            "bm25",
            &["long"],
            0.014,
            Some(4),
            None,
        ),
        make_search_result(
            "b3_0_0",
            "b3",
            0,
            1,
            1,
            b3_text,
            "Book3 snippet",
            0.65,
            2.4,
            None,
            "bm25",
            &["isolated"],
            0.013,
            Some(5),
            None,
        ),
    ];

    postprocess::expand_short_chunks_with_neighbors(&conn, &mut results)?;

    // 1. Chapter 0 short hit expanded with BOTH prev & next, deduping shared sliding-window lines.
    let expanded_ch0 = &results[0];
    assert_eq!(expanded_ch0.chunk_id, "b1_0_1", "chunk_id must stay intact");
    assert_eq!(
        expanded_ch0.snippet, "Exact original snippet",
        "snippet must stay intact for highlight/quote anchoring"
    );
    assert_eq!(expanded_ch0.block_start, 0);
    assert_eq!(expanded_ch0.block_end, 3);
    assert!(expanded_ch0.content.contains("Preceding context paragraph"));
    assert!(expanded_ch0.content.contains("Succeeding context paragraph"));
    assert_eq!(expanded_ch0.content.matches(shared_prev).count(), 1);
    assert_eq!(expanded_ch0.content.matches(shared_next).count(), 1);
    assert!(expanded_ch0.content.chars().count() <= postprocess::EXPANDED_CHUNK_MAX_CHARS);
    assert_eq!(
        expanded_ch0.content_hash,
        compute_content_hash(&expanded_ch0.content)
    );

    // 2. Chapter 1 isolated hit did NOT cross into Chapter 0 or Chapter 2.
    let ch1 = &results[1];
    assert_eq!(ch1.content, isolated_text);
    assert_eq!(ch1.block_start, 0);
    assert_eq!(ch1.block_end, 0);

    // 3. Chapter 2 hit skipped oversized prev (> 820 cap) and expanded with moderate next.
    let ch2 = &results[2];
    assert!(!ch2.content.contains("Huge previous section"));
    assert!(ch2.content.contains("Next paragraph in chapter two"));
    assert_eq!(ch2.block_start, 2);
    assert_eq!(ch2.block_end, 4);
    assert!(ch2.content.chars().count() <= postprocess::EXPANDED_CHUNK_MAX_CHARS);
    assert_eq!(ch2.chunk_id, "b1_2_1");
    assert_eq!(ch2.snippet, "Ch2 snippet");
    assert_eq!(ch2.content_hash, compute_content_hash(&ch2.content));

    // 4. Chapter 3 already-long hit (>= 320 chars) was NOT expanded.
    let ch3 = &results[3];
    assert_eq!(ch3.content, long_hit_text);
    assert_eq!(ch3.block_start, 1);
    assert_eq!(ch3.block_end, 2);

    // 5. Book 3 hit did NOT cross book boundaries into Book 2.
    let b3 = &results[4];
    assert_eq!(b3.content, b3_text);
    assert_eq!(b3.block_start, 1);
    assert_eq!(b3.block_end, 1);

    Ok(())
}

#[test]
fn rag_search_conn_end_to_end_stitches_sliding_window_and_expands_short_hits(
) -> Result<(), Box<dyn std::error::Error>> {
    let dir = tempfile::tempdir()?;
    let mut conn = crate::db::init_db(dir.path().to_path_buf())?;

    // Build a chapter long enough that `build_chunks_for_chapter` produces overlapping
    // sliding-window chunks sharing a middle block, plus a short trailing heading+block.
    let shared_middle = "Shared bridge block discussing stellar beacon calibration in deep space telemetry.";
    conn.execute(
        "INSERT INTO books (id, updated_at, data) VALUES ('astro', 100, ?1)",
        [json!({"id": "astro", "title": "Deep Space Telemetry"}).to_string()],
    )?;
    conn.execute(
        "INSERT INTO chapters (id, book_id, chapter_index, data) VALUES ('astro:0', 'astro', 0, ?1)",
        [json!({
            "title": "Beacon Calibration",
            "blocks": [
                {"type": "paragraph", "text": "Paragraph zero introduces deep space telemetry antennas and how stellar beacon receivers lock onto faint phase-modulated signals across multiple light-years of interstellar dust and plasma interference while preserving clock stability."},
                {"type": "paragraph", "text": "Paragraph one elaborates on cryogenic amplifiers used during stellar beacon calibration, detailing noise temperature curves, thermal shielding layers, and automated gain loops that stabilize reception across long integration windows."},
                {"type": "paragraph", "text": shared_middle},
                {"type": "paragraph", "text": "Paragraph three confirms that stellar beacon calibration aligns atomic clocks across distant relays so spacecraft navigation computers maintain sub-millisecond timing accuracy over decades of autonomous flight."},
                {"type": "heading", "text": "Emergency Fallback"},
                {"type": "paragraph", "text": "Zirconium beacon fallback triggers automatically."}
            ]
        })
        .to_string()],
    )?;

    let prepared = prepare_book_index_from_reader(&conn, "astro")?.expect("astro book");
    assert!(
        prepared.chunks.len() >= 2,
        "chapter should produce multiple chunks, got {}",
        prepared.chunks.len()
    );
    commit_book_index_conn(&mut conn, "astro", prepared)?;

    // 1. Query matching overlapping sliding-window chunks: shared block must not be duplicated,
    //    and returned count must never exceed limit.
    let stitched_hits = rag_search_conn(&conn, "stellar beacon calibration", None, 2, None, None)?;
    assert!(!stitched_hits.is_empty() && stitched_hits.len() <= 2);
    assert!(
        stitched_hits[0].content.matches(shared_middle).count() <= 1,
        "stitched result must not duplicate shared sliding-window block: {}",
        stitched_hits[0].content
    );
    assert_eq!(
        stitched_hits[0].content_hash,
        compute_content_hash(&stitched_hits[0].content)
    );

    // 2. Query matching the short trailing section (< 320 chars): neighbor expansion enriches it
    //    with preceding same-chapter context while preserving exact snippet anchoring.
    let short_hits = rag_search_conn(&conn, "zirconium fallback", None, 1, None, None)?;
    assert_eq!(short_hits.len(), 1);
    assert!(
        short_hits[0].content.contains("Zirconium beacon fallback"),
        "must preserve matched text"
    );
    assert!(
        short_hits[0].content.contains("atomic clocks")
            || short_hits[0].content.contains(shared_middle),
        "short trailing chunk must be expanded with preceding same-chapter context: {}",
        short_hits[0].content
    );
    assert!(short_hits[0].content.chars().count() <= postprocess::EXPANDED_CHUNK_MAX_CHARS);
    assert!(short_hits[0].snippet.contains("Zirconium"));

    Ok(())
}
