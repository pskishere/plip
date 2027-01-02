use super::*;

#[allow(clippy::too_many_arguments)]
fn write_test_pack_with_params(
    root: &Path,
    pack_id: &str,
    book_id: &str,
    engine: &str,
    voice: &str,
    language: Option<&str>,
    quality: Option<&str>,
    updated_at: u64,
    chapters: &[usize],
) {
    let dir = root.join(pack_id);
    fs::create_dir_all(&dir).unwrap();
    let manifest = OfflineAudiobookManifest {
        version: 1,
        pack_id: pack_id.to_owned(),
        book_id: book_id.to_owned(),
        book_title: "Test".to_owned(),
        engine: engine.to_owned(),
        voice: voice.to_owned(),
        voice_label: voice.to_owned(),
        language: language.map(str::to_owned),
        quality: quality.map(str::to_owned),
        mime: "audio/mpeg".to_owned(),
        total_chapters: chapters.len(),
        total_bytes: 0,
        updated_at,
        finalized: true,
        chapters: Vec::new(),
    };
    fs::write(
        dir.join("manifest.json"),
        serde_json::to_vec(&manifest).unwrap(),
    )
    .unwrap();
    for &ch in chapters {
        fs::write(local_chapter_path(&dir, ch), vec![0u8; 32]).unwrap();
    }
}

fn write_test_pack(
    root: &Path,
    pack_id: &str,
    book_id: &str,
    voice: &str,
    language: Option<&str>,
    updated_at: u64,
    chapters: &[usize],
) {
    write_test_pack_with_params(
        root,
        pack_id,
        book_id,
        "edge",
        voice,
        language,
        None,
        updated_at,
        chapters,
    );
}

#[test]
fn pack_index_handles_misses_and_prefers_pack_then_voice_then_recency() {
    let tmp = tempfile::tempdir().unwrap();
    write_test_pack(tmp.path(), "pack_a", "book_1", "voice_1", None, 100, &[0, 1]);
    write_test_pack(tmp.path(), "pack_b", "book_1", "voice_2", None, 200, &[0]);
    write_test_pack(tmp.path(), "pack_zh", "book_1", "voice_1", Some("zh-CN"), 300, &[0]);

    let index = build_pack_index(tmp.path());

    // Miss for unknown book: empty without disk access.
    let miss = lookup_candidates_in_index(
        &index,
        &SentenceLookup {
            book_id: "unknown_book",
            chapter_index: 0,
            language: None,
            preferred_voice: None,
            preferred_pack_id: None,
            preferred_engine: None,
            preferred_quality: None,
            sentence_index: None,
            text: "hello",
        },
    );
    assert!(miss.is_empty());

    // Preferred pack wins over newer pack.
    let hits = lookup_candidates_in_index(
        &index,
        &SentenceLookup {
            book_id: "book_1",
            chapter_index: 0,
            language: None,
            preferred_voice: Some("voice_2"),
            preferred_pack_id: Some("pack_a"),
            preferred_engine: None,
            preferred_quality: None,
            sentence_index: None,
            text: "hello",
        },
    );
    assert_eq!(hits.len(), 2);
    assert_eq!(hits[0].1, "pack_a");
    assert_eq!(hits[1].1, "pack_b");

    // Without preferred pack, preferred voice wins.
    let hits = lookup_candidates_in_index(
        &index,
        &SentenceLookup {
            book_id: "book_1",
            chapter_index: 0,
            language: None,
            preferred_voice: Some("voice_1"),
            preferred_pack_id: None,
            preferred_engine: None,
            preferred_quality: None,
            sentence_index: None,
            text: "hello",
        },
    );
    assert_eq!(hits[0].1, "pack_a");

    // Missing chapter returns empty.
    let ch_miss = lookup_candidates_in_index(
        &index,
        &SentenceLookup {
            book_id: "book_1",
            chapter_index: 5,
            language: None,
            preferred_voice: None,
            preferred_pack_id: None,
            preferred_engine: None,
            preferred_quality: None,
            sentence_index: None,
            text: "hello",
        },
    );
    assert!(ch_miss.is_empty());
}

#[test]
fn pack_index_ranks_multi_parameter_packs_and_falls_back_within_language() {
    let tmp = tempfile::tempdir().unwrap();
    // Same (book_1, zh-CN) with varying engine, voice, and quality.
    write_test_pack_with_params(
        tmp.path(),
        "pack_edge_old",
        "book_1",
        "edge",
        "zh-CN-XiaoxiaoNeural",
        Some("zh-CN"),
        None,
        500,
        &[0],
    );
    write_test_pack_with_params(
        tmp.path(),
        "pack_zip_fast",
        "book_1",
        "local_zipvoice",
        "female_1",
        Some("zh-CN"),
        Some("fast"),
        400,
        &[0],
    );
    write_test_pack_with_params(
        tmp.path(),
        "pack_zip_high",
        "book_1",
        "local_zipvoice",
        "female_1",
        Some("zh-CN"),
        Some("high"),
        100,
        &[0],
    );
    write_test_pack_with_params(
        tmp.path(),
        "pack_zip_balanced",
        "book_1",
        "local_zipvoice",
        "female_1",
        Some("zh-CN"),
        Some("balanced"),
        200,
        &[0],
    );
    write_test_pack_with_params(
        tmp.path(),
        "pack_zip_other_voice",
        "book_1",
        "local_zipvoice",
        "male_1",
        Some("zh-CN"),
        Some("high"),
        600,
        &[0],
    );
    // Different language must never appear as fallback.
    write_test_pack_with_params(
        tmp.path(),
        "pack_en_other_lang",
        "book_1",
        "local_zipvoice",
        "female_1",
        Some("en"),
        Some("high"),
        999,
        &[0],
    );

    let index = build_pack_index(tmp.path());

    // Exact (voice, engine, quality) match ranks first even when oldest;
    // other same-language packs remain ordered by descending parameter score then recency.
    let hits = lookup_candidates_in_index(
        &index,
        &SentenceLookup {
            book_id: "book_1",
            chapter_index: 0,
            language: Some("zh-CN"),
            preferred_voice: Some("female_1"),
            preferred_pack_id: None,
            preferred_engine: Some("local_zipvoice"),
            preferred_quality: Some("high"),
            sentence_index: None,
            text: "你好",
        },
    );
    let ids: Vec<&str> = hits.iter().map(|(_, id)| id.as_str()).collect();
    assert_eq!(
        ids,
        vec![
            "pack_zip_high",        // voice(50) + engine(25) + quality(10) = 85
            "pack_zip_fast",        // voice(50) + engine(25) = 75, updated_at=400
            "pack_zip_balanced",    // voice(50) + engine(25) = 75, updated_at=200
            "pack_zip_other_voice", // engine(25) + quality(10) = 35
            "pack_edge_old",        // fallback score 0
        ]
    );

    let balanced_hits = lookup_candidates_in_index(
        &index,
        &SentenceLookup {
            book_id: "book_1",
            chapter_index: 0,
            language: Some("zh-CN"),
            preferred_voice: Some("female_1"),
            preferred_pack_id: None,
            preferred_engine: Some("local_zipvoice"),
            preferred_quality: Some("balanced"),
            sentence_index: None,
            text: "你好",
        },
    );
    assert_eq!(balanced_hits[0].1, "pack_zip_balanced");

    let edge_balanced_hits = lookup_candidates_in_index(
        &index,
        &SentenceLookup {
            book_id: "book_1",
            chapter_index: 0,
            language: Some("zh-CN"),
            preferred_voice: None,
            preferred_pack_id: None,
            preferred_engine: None,
            preferred_quality: Some("balanced"),
            sentence_index: None,
            text: "你好",
        },
    );
    assert_eq!(edge_balanced_hits[0].1, "pack_zip_balanced");
    assert_eq!(edge_balanced_hits.last().unwrap().1, "pack_zip_high");

    // Unmatched parameters still fall back cleanly to same-language packs by recency.
    let fallback_hits = lookup_candidates_in_index(
        &index,
        &SentenceLookup {
            book_id: "book_1",
            chapter_index: 0,
            language: Some("zh-CN"),
            preferred_voice: Some("missing_voice"),
            preferred_pack_id: None,
            preferred_engine: Some("missing_engine"),
            preferred_quality: Some("ultra"),
            sentence_index: None,
            text: "你好",
        },
    );
    assert_eq!(fallback_hits.len(), 5);
    assert_eq!(fallback_hits[0].1, "pack_zip_other_voice");
    assert_eq!(fallback_hits[1].1, "pack_edge_old");

    // Verify ReadSentenceRequest backward-compatible serde defaults.
    let legacy_req: ReadSentenceRequest = serde_json::from_str(
        r#"{"bookId":"book_1","chapterIndex":0,"text":"hi","language":"zh-CN","preferredVoice":null,"preferredPackId":null,"sentenceIndex":0}"#,
    )
    .unwrap();
    assert_eq!(legacy_req.preferred_engine, None);
    assert_eq!(legacy_req.preferred_quality, None);

    let full_req: ReadSentenceRequest = serde_json::from_str(
        r#"{"bookId":"book_1","chapterIndex":0,"text":"hi","language":"zh-CN","preferredVoice":"female_1","preferredPackId":null,"preferredEngine":"local_zipvoice","preferredQuality":"high","sentenceIndex":0}"#,
    )
    .unwrap();
    assert_eq!(full_req.preferred_engine.as_deref(), Some("local_zipvoice"));
    assert_eq!(full_req.preferred_quality.as_deref(), Some("high"));
}

#[test]
fn recover_disk_chapters_includes_valid_orphan_and_ignores_truncated_files() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path().join("pack_recover");
    fs::create_dir_all(&dir).unwrap();

    let make_valid_chapter = |ch_idx: usize, text: &str| {
        let clip = vec![0xFFu8; 64];
        let header = ChapterPackHeader {
            version: 1,
            pack_id: "pack_recover".to_owned(),
            book_id: "book_1".to_owned(),
            chapter_index: ch_idx,
            mime: "audio/mpeg".to_owned(),
            sentences: vec![SentenceAudioEntry {
                index: 0,
                block_index: 0,
                text_hash: normalize_sentence_hash(text),
                offset: 0,
                length: clip.len() as u32,
            }],
        };
        encode_chapter_pack(&header, &clip).unwrap()
    };

    let ch0_bytes = make_valid_chapter(0, "hello");
    let ch4_bytes = make_valid_chapter(4, "orphan chapter already synthesized");
    fs::write(local_chapter_path(&dir, 0), &ch0_bytes).unwrap();
    fs::write(local_chapter_path(&dir, 4), &ch4_bytes).unwrap();
    // Truncated/corrupt chapter 5 must be ignored.
    fs::write(local_chapter_path(&dir, 5), &ch4_bytes[..ch4_bytes.len() - 10]).unwrap();

    let manifest = OfflineAudiobookManifest {
        version: 1,
        pack_id: "pack_recover".to_owned(),
        book_id: "book_1".to_owned(),
        book_title: "Test".to_owned(),
        engine: "local_zipvoice".to_owned(),
        voice: "news-female".to_owned(),
        voice_label: "亲切女声".to_owned(),
        language: None,
        quality: Some("high".to_owned()),
        mime: "audio/mpeg".to_owned(),
        total_chapters: 11,
        total_bytes: ch0_bytes.len() as u64,
        updated_at: 100,
        finalized: false,
        chapters: vec![OfflineAudiobookChapterInfo {
            chapter_index: 0,
            title: "第 1 章".to_owned(),
            sentence_count: 1,
            bytes: ch0_bytes.len() as u64,
            asset_name: chapter_asset_name("pack_recover", 0),
            updated_at: 100,
        }],
    };
    fs::write(dir.join("manifest.json"), serde_json::to_vec(&manifest).unwrap()).unwrap();

    let mut recovered_manifest = manifest.clone();
    let recovered_count = recover_disk_chapters(&dir, &mut recovered_manifest);
    assert_eq!(recovered_count, 1);
    let indices: Vec<usize> = recovered_manifest.chapters.iter().map(|c| c.chapter_index).collect();
    assert_eq!(indices, vec![0, 4]);
    assert_eq!(
        recovered_manifest.total_bytes,
        (ch0_bytes.len() + ch4_bytes.len()) as u64
    );

    let summary = summarize_pack_dir(&dir).unwrap();
    assert_eq!(summary.downloaded_chapters, vec![0, 4]);
    assert_eq!(summary.local_bytes, (ch0_bytes.len() + ch4_bytes.len()) as u64);
}

#[test]
fn cloud_folder_filter_restricts_to_target_book_or_legacy_root() {
    let target = book_cloud_folder("book_1");
    let other = book_cloud_folder("book_2");
    assert!(folder_matches_book_filter(&target, Some(&target)));
    assert!(folder_matches_book_filter("", Some(&target)));
    assert!(!folder_matches_book_filter(&other, Some(&target)));
    assert!(folder_matches_book_filter(&other, None));
}

#[test]
fn edge_pack_adaptive_cooldown_escalates_and_decays() {
    assert_eq!(EDGE_PACK_CONCURRENCY, 3);
    assert_eq!(adaptive_cooldown_duration(0), Duration::ZERO);
    assert_eq!(adaptive_cooldown_duration(1), Duration::from_millis(600));
    assert_eq!(adaptive_cooldown_duration(2), Duration::from_millis(1_200));
    assert_eq!(adaptive_cooldown_duration(3), Duration::from_millis(2_000));
    assert_eq!(adaptive_cooldown_duration(4), Duration::from_millis(3_000));
    assert_eq!(adaptive_cooldown_duration(10), Duration::from_millis(3_000));

    let cooldown = EdgePackAdaptiveCooldown::default();
    assert!(cooldown.remaining_cooldown().is_none());
    assert_eq!(cooldown.record_transient_error(), Duration::from_millis(600));
    assert!(cooldown.remaining_cooldown().is_some());
    assert_eq!(
        cooldown.record_transient_error(),
        Duration::from_millis(1_200)
    );
    cooldown.record_clean_success();
    cooldown.record_clean_success();
    assert_eq!(
        cooldown.record_transient_error(),
        Duration::from_millis(600)
    );
}

#[tokio::test]
async fn build_generation_cancel_wakes_sleep_immediately() {
    let pack_id = "test_cancel_wake_pack";
    let (build_gen, mut rx) = subscribe_build_generation(pack_id);
    let bumper = tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(20)).await;
        bump_build_generation(pack_id);
    });

    let started = tokio::time::Instant::now();
    let completed = sleep_until_or_cancel(Duration::from_secs(5), &mut rx, build_gen).await;
    let elapsed = started.elapsed();
    bumper.await.unwrap();

    assert!(!completed);
    assert!(
        elapsed < Duration::from_secs(1),
        "expected immediate cancel wakeup, took {elapsed:?}"
    );
    assert_ne!(current_build_generation(pack_id), build_gen);
}

#[test]
fn start_build_generation_supersedes_orphaned_prior_build() {
    let pack_id = "test_supersede_pack";
    let (gen1, mut rx1) = start_build_generation(pack_id);
    let (gen2, _rx2) = start_build_generation(pack_id);
    assert_ne!(gen1, gen2);
    assert_eq!(current_build_generation(pack_id), gen2);
    assert_eq!(*rx1.borrow_and_update(), gen2);
}

#[test]
fn partial_chapter_checkpoint_recovers_sentences_and_truncates_corrupt_tail() {
    let tmp = tempfile::tempdir().unwrap();
    let part_path = local_chapter_part_path(tmp.path(), 6);
    let meta = PartialChapterMeta {
        version: 1,
        pack_id: "ab_test".to_owned(),
        book_id: "book_1".to_owned(),
        chapter_index: 6,
        engine: "local_zipvoice".to_owned(),
        voice: "news-female".to_owned(),
        fallback_edge_voice: "zh-CN-XiaoxiaoNeural".to_owned(),
        num_steps: Some(8),
        prompt_hash: None,
    };

    // Initial run writes 3 sentences (including duplicate text at pos 0 and pos 2).
    let (initial, writer_opt) = PartialChapterWriter::open_or_reset(&part_path, &meta);
    assert!(initial.is_empty());
    let mut writer = writer_opt.expect("writer");
    let h_dup = normalize_sentence_hash("南无药师琉璃光如来");
    let h_mid = normalize_sentence_hash("第一大愿");
    writer.append(0, 0, 0, &h_dup, false, b"mp3-clip-0").unwrap();
    writer.append(1, 1, 0, &h_mid, false, b"mp3-clip-1").unwrap();
    writer.append(2, 2, 1, &h_dup, true, b"wav-clip-2").unwrap();
    drop(writer);

    // Simulate abrupt crash mid-write by appending garbage bytes to the tail.
    let mut raw = fs::read(&part_path).unwrap();
    let clean_len = raw.len() as u64;
    raw.extend_from_slice(&[0x00, 0x00, 0x00, 0x40, b'{', b'"', b'p']);
    fs::write(&part_path, &raw).unwrap();

    // Resume must recover all 3 intact records, truncate the corrupt tail, and allow appending pos 3.
    let (recovered, writer_opt) = PartialChapterWriter::open_or_reset(&part_path, &meta);
    assert_eq!(recovered.len(), 3);
    assert_eq!(recovered[&0].bytes, b"mp3-clip-0");
    assert_eq!(recovered[&1].bytes, b"mp3-clip-1");
    assert_eq!(recovered[&2].bytes, b"wav-clip-2");
    assert!(recovered[&2].used_fallback);
    assert_eq!(fs::metadata(&part_path).unwrap().len(), clean_len);

    let mut writer = writer_opt.expect("reopened writer");
    let h_3 = normalize_sentence_hash("第二大愿");
    writer.append(3, 3, 2, &h_3, false, b"mp3-clip-3").unwrap();
    drop(writer);

    let (recovered2, _) = PartialChapterWriter::open_or_reset(&part_path, &meta);
    assert_eq!(recovered2.len(), 4);
    assert_eq!(recovered2[&3].bytes, b"mp3-clip-3");

    // Changing quality/steps invalidates the checkpoint and starts clean.
    let mut different_meta = meta.clone();
    different_meta.num_steps = Some(4);
    let (invalidated, _) = PartialChapterWriter::open_or_reset(&part_path, &different_meta);
    assert!(invalidated.is_empty());
}
