use super::*;
use serde_json::{json, Value};

#[test]
fn comic_index_keeps_image_block_positions_and_rejects_text_ebooks(
) -> Result<(), Box<dyn std::error::Error>> {
    let directory = tempfile::tempdir()?;
    let conn = init_db(directory.path().to_path_buf())?;
    let image = json!({"type": "image", "src": "data:image/jpeg;base64,abc"});
    let chapters = [
        json!([{"type": "paragraph", "text": "cover"}]),
        json!([{"type": "paragraph", "text": "0008"}, image]),
        json!([{"type": "paragraph", "text": "卷一目录"}, image]),
        json!([image, {"type": "paragraph", "text": "63- (19)"}, image]),
        json!([{"type": "paragraph", "text": "Demo"}, image]),
        json!([{"type": "paragraph", "text": "Page-6"}, image]),
        json!([{"type": "paragraph", "text": "db29_001.jpg"}, image]),
        json!([{"type": "paragraph", "text": "Vol.29 Ch.1 - Page 6"}, image]),
        json!([{"type": "paragraph", "text": "版权页"}, image]),
    ];
    for (index, blocks) in chapters.iter().enumerate() {
        let data = json!({"title": "Page", "blocks": blocks}).to_string();
        conn.execute(
            "INSERT INTO chapters VALUES (?1, 'book', ?2, ?3)",
            params![index.to_string(), index, data],
        )?;
    }
    assert_eq!(
        read_comic_page_blocks(&conn, "book", "Demo (Volume 1)", chapters.len())?,
        Some(vec![
            vec![],
            vec![1],
            vec![1],
            vec![0, 2],
            vec![1],
            vec![1],
            vec![1],
            vec![1],
            vec![1],
        ])
    );

    let text_chapter = json!({
        "title": "Part 2",
        "blocks": [image, {"type": "paragraph", "text": "A real paragraph."}],
    });
    conn.execute(
        "UPDATE chapters SET data = ?1 WHERE chapter_index = 2",
        [text_chapter.to_string()],
    )?;
    assert!(read_comic_page_blocks(&conn, "book", "Demo (Volume 1)", chapters.len())?.is_none());

    let prose_with_page = json!({
        "title": "Part 2",
        "blocks": [image, {"type": "paragraph", "text": "Page 6 shows the map."}],
    });
    conn.execute(
        "UPDATE chapters SET data = ?1 WHERE chapter_index = 2",
        [prose_with_page.to_string()],
    )?;
    assert!(read_comic_page_blocks(&conn, "book", "Demo (Volume 1)", chapters.len())?.is_none());
    Ok(())
}

#[test]
fn full_text_search_matches_literal_decoded_text_and_respects_book_order(
) -> Result<(), Box<dyn std::error::Error>> {
    let directory = tempfile::tempdir()?;
    let conn = init_db(directory.path().to_path_buf())?;
    let text = r#"😀İ Vale "ÉCHO" \ _% et ΟΣ"#;
    let chapter = json!({
        "title": "Chapter",
        "blocks": [
            {"type": "image", "src": text},
            "legacy block",
            {"type": "paragraph", "text": "Vale ÉCHO et ΟΣ"},
            {"type": "paragraph", "text": text}
        ]
    });
    for id in ["a", "b", "private"] {
        conn.execute(
            "INSERT INTO chapters VALUES (?1, ?2, 2, ?3)",
            params![format!("{id}:2"), id, chapter.to_string()],
        )?;
    }
    conn.execute("INSERT INTO chapters VALUES ('b:1', 'b', 1, 'invalid')", [])?;
    let conn = Connection::open_with_flags(
        directory.path().join(DB_FILE),
        OpenFlags::SQLITE_OPEN_READ_ONLY,
    )?;
    let scope = Some(vec!["b".into(), "a".into(), "b".into()]);
    let query = fold_search_text(r#""écho" \ _%"#);
    let hits = search_chapters(&conn, &query, 80, scope.clone())?;
    assert_eq!(
        hits.iter()
            .map(|hit| hit.book_id.as_str())
            .collect::<Vec<_>>(),
        ["b", "a"]
    );
    assert!(hits.iter().all(|hit| {
        hit.chapter_index == 2
            && hit.block_index == 3
            && hit.text_offset == 9
            && hit.snippet == text
    }));
    assert_eq!(serde_json::to_value(&hits[0])?["textOffset"], 9);
    assert_eq!(search_chapters(&conn, &query, 1, scope.clone())?.len(), 1);
    assert_eq!(
        search_chapters(&conn, &fold_search_text("οσ"), 80, scope)?.len(),
        4
    );
    assert!(search_chapters(&conn, &query, 80, Some(vec![]))?.is_empty());
    Ok(())
}

#[test]
fn full_text_snippets_preserve_character_boundaries_after_lowercasing() {
    let prefix = "😀".repeat(10) + &"İ".repeat(30);
    let text = format!("{prefix}\"ÉCHO\"{}", "🙂".repeat(60));
    let expected = format!("…{}\"ÉCHO\"{}…", "İ".repeat(24), "🙂".repeat(48));
    assert_eq!(
        find_search_match(&text, &fold_search_text("\"écho\"")),
        Some((50, expected))
    );
}

#[test]
fn import_remains_hidden_until_chapters_and_original_are_saved(
) -> Result<(), Box<dyn std::error::Error>> {
    let directory = tempfile::tempdir()?;
    let mut conn = init_db(directory.path().to_path_buf())?;
    let metadata = BookImportMetadata {
        updated_at: 10,
        json: r#"{"title":"Original","format":"pdf"}"#.into(),
    };
    let first = [("book:0".into(), 0, "{}".into())];
    let second = [("book:1".into(), 1, "{}".into())];
    save_book_batch(&mut conn, "book", Some(&metadata), &first, true)?;
    assert!(update_book(&conn, "book", r#"{"title":"Edited"}"#, 0, None)?.is_none());
    assert!(complete_book_import(&mut conn, "book", 2, true, Some("inbox")).is_err());
    save_book_batch(&mut conn, "book", None, &second, true)?;
    assert!(complete_book_import(&mut conn, "book", 2, true, Some("inbox")).is_err());
    conn.execute("INSERT INTO original_pdfs VALUES ('book', X'01')", [])?;
    complete_book_import(&mut conn, "book", 2, true, Some("inbox"))?;
    assert!(save_book_batch(&mut conn, "book", None, &[], true).is_err());
    assert!(save_book_batch(&mut conn, "book", Some(&metadata), &[], true).is_err());

    let title: String = conn.query_row(
        "SELECT json_extract(data, '$.title') FROM books WHERE id = 'book'",
        [],
        |row| row.get(0),
    )?;
    let count: i64 = conn.query_row("SELECT COUNT(*) FROM chapters", [], |row| row.get(0))?;
    assert_eq!(title, "Original");
    assert_eq!(count, 2);
    save_book_batch(&mut conn, "duplicate", Some(&metadata), &[], true)?;
    assert!(complete_book_import(&mut conn, "duplicate", 0, false, Some("inbox")).is_err());
    assert_eq!(conn.query_row("SELECT COUNT(*) FROM books", [], |row| row.get::<_, i64>(0))?, 1);

    let tx = conn.transaction()?;
    delete_book(&tx, "book")?;
    tx.commit()?;
    assert!(save_book_batch(&mut conn, "book", None, &second, true).is_err());
    let count: i64 = conn.query_row("SELECT COUNT(*) FROM chapters", [], |row| row.get(0))?;
    assert_eq!(count, 0);
    Ok(())
}

#[test]
fn published_chapters_replace_on_the_first_batch_and_append_after_that(
) -> Result<(), Box<dyn std::error::Error>> {
    let directory = tempfile::tempdir()?;
    let mut conn = init_db(directory.path().to_path_buf())?;
    let metadata = BookImportMetadata {
        updated_at: 10,
        json: r#"{"title":"Parsed","format":"epub"}"#.into(),
    };
    let original = [("book:0".into(), 0, "{\"index\":0}".into())];
    save_book_batch(&mut conn, "book", Some(&metadata), &original, true)?;
    complete_book_import(&mut conn, "book", 1, false, None)?;

    let first = [("book:0".into(), 0, "{\"index\":0,\"title\":\"one\"}".into())];
    let second = [("book:1".into(), 1, "{\"index\":1,\"title\":\"two\"}".into())];
    save_book_batch(&mut conn, "book", None, &first, true)?;
    save_book_batch(&mut conn, "book", None, &second, false)?;
    let count: i64 = conn.query_row(
        "SELECT COUNT(*) FROM chapters WHERE book_id = 'book'",
        [],
        |row| row.get(0),
    )?;
    let title: String = conn.query_row(
        "SELECT data FROM chapters WHERE id = 'book:0'",
        [],
        |row| row.get(0),
    )?;
    assert_eq!(count, 2);
    assert_eq!(title, "{\"index\":0,\"title\":\"one\"}");
    Ok(())
}

#[test]
fn original_file_read_rejects_a_bad_name_and_returns_the_bytes() -> Result<(), Box<dyn std::error::Error>> {
    let directory = tempfile::tempdir()?;
    let originals = directory.path().join("Originals");
    std::fs::create_dir(&originals)?;
    std::fs::write(originals.join("book_ok.epub"), b"epub-bytes")?;
    assert_eq!(read_original_file_at(&originals, "book_ok", "epub")?, b"epub-bytes");
    assert_eq!(read_original_file_at(&originals, "book_ok", "EPUB")?, b"epub-bytes");
    assert!(read_original_file_at(&originals, "book_ok", "pdf")?.is_empty());
    assert!(read_original_file_at(&originals, "../book_ok", "epub")?.is_empty());
    assert!(read_original_file_at(&originals, "missing", "epub")?.is_empty());
    Ok(())
}

#[test]
fn reopening_discards_interrupted_imports_but_keeps_published_books_and_receipts(
) -> Result<(), Box<dyn std::error::Error>> {
    let directory = tempfile::tempdir()?;
    let mut conn = init_db(directory.path().to_path_buf())?;
    let metadata = BookImportMetadata { updated_at: 0, json: "{}".into() };
    for id in ["published", "interrupted"] {
        let first = [(format!("{id}:0"), 0, "{}".into())];
        save_book_batch(&mut conn, id, Some(&metadata), &first, true)?;
        conn.execute("INSERT INTO original_pdfs VALUES (?1, X'01')", [id])?;
    }
    complete_book_import(&mut conn, "published", 1, true, Some("source"))?;
    drop(conn);

    let conn = init_db(directory.path().to_path_buf())?;
    for (table, id_column) in [("books", "id"), ("chapters", "book_id")] {
        let id: String = conn.query_row(&format!("SELECT {id_column} FROM {table}"), [], |row| row.get(0))?;
        assert_eq!(id, "published");
    }
    // Legacy original_pdfs row for `published` is migrated to Originals/published.pdf;
    // `interrupted` is discarded from both SQLite and disk.
    assert_eq!(
        conn.query_row("SELECT COUNT(*) FROM original_pdfs", [], |row| row.get::<_, i64>(0))?,
        0
    );
    let originals = directory.path().join("Originals");
    assert_eq!(read_original_pdf_file(&originals, "published")?, Some(vec![1]));
    assert_eq!(read_original_pdf_file(&originals, "interrupted")?, None);
    let receipt: String = conn.query_row("SELECT inbox_id FROM ios_import_receipts", [], |row| row.get(0))?;
    assert_eq!(receipt, "source");
    let pending: String = conn.query_row("SELECT book_id FROM pending_rag_indexes", [], |row| row.get(0))?;
    assert_eq!(pending, "published");
    assert_eq!(conn.query_row("SELECT COUNT(*) FROM pending_book_imports", [], |row| row.get::<_, i64>(0))?, 0);
    Ok(())
}

#[test]
fn original_pdf_disk_storage_supports_chunked_reads_and_digest(
) -> Result<(), Box<dyn std::error::Error>> {
    let directory = tempfile::tempdir()?;
    let mut conn = init_db(directory.path().to_path_buf())?;
    let originals = directory.path().join("Originals");
    let metadata = BookImportMetadata {
        updated_at: 42,
        json: r#"{"title":"Disk PDF","format":"pdf"}"#.into(),
    };
    let chapters = [("pdf1:0".into(), 0, "{}".into())];
    save_book_batch(&mut conn, "pdf1", Some(&metadata), &chapters, true)?;
    assert!(complete_book_import(&mut conn, "pdf1", 1, true, None).is_err());

    let payload = b"%PDF-1.7 standalone disk file bytes 0123456789".to_vec();
    write_original_pdf_file(&originals, "pdf1", &payload)?;
    complete_book_import(&mut conn, "pdf1", 1, true, None)?;

    assert_eq!(original_pdf_size(&conn, "pdf1")?, Some(payload.len() as u64));
    assert_eq!(read_original_pdf_chunk(&conn, "pdf1", 0, 8)?, Some(b"%PDF-1.7".to_vec()));
    assert_eq!(
        read_original_pdf_chunk(&conn, "pdf1", 9, 10)?,
        Some(b"standalone".to_vec())
    );
    let expected_hash = format!("{:x}", Sha256::digest(&payload));
    assert_eq!(original_pdf_digest(&conn, "pdf1")?, Some(expected_hash));
    assert!(list_original_pdf_book_ids(&originals).contains("pdf1"));
    Ok(())
}

#[test]
fn book_updates_preserve_metadata_and_accumulate_reading_time(
) -> Result<(), Box<dyn std::error::Error>> {
    let directory = tempfile::tempdir()?;
    let conn = init_db(directory.path().to_path_buf())?;
    let initial = json!({
        "id": "book",
        "title": "Original title",
        "coverDataUrl": "old cover",
        "lastReadAt": 10,
        "progress": { "chapterIndex": 1, "blockIndex": 5, "pageIndex": 3, "percent": 35 },
    });
    conn.execute(
        "INSERT INTO books VALUES ('book', 10, ?1)",
        [initial.to_string()],
    )?;
    update_book(
        &conn,
        "book",
        r#"{"title":"New title","coverDataUrl":null,"isPrivate":true}"#,
        0,
        None,
    )?;
    update_book(&conn, "book", r#"{"lastReadAt":20}"#, 15, None)?;
    update_book(
        &conn,
        "book",
        r#"{"lastReadAt":30,"progress":{"chapterIndex":2,"blockIndex":1,"pageIndex":null}}"#,
        15,
        Some(45.0),
    )?;
    let stored = update_book(
        &conn,
        "book",
        r#"{"progress":{"blockIndex":2}}"#,
        0,
        Some(20.0),
    )?
    .expect("updated book");
    let book: Value = serde_json::from_str(&stored)?;
    assert_eq!(
        book,
        json!({
            "id": "book",
            "title": "New title",
            "isPrivate": true,
            "lastReadAt": 30,
            "readingSeconds": 30,
            "progress": { "chapterIndex": 2, "blockIndex": 2, "percent": 45.0 },
        })
    );
    Ok(())
}

#[test]
fn book_update_cannot_restore_deleted_book() -> Result<(), Box<dyn std::error::Error>> {
    let directory = tempfile::tempdir()?;
    let mut conn = init_db(directory.path().to_path_buf())?;
    conn.execute("INSERT INTO books VALUES ('book', 10, '{}')", [])?;
    let tx = conn.transaction()?;
    delete_book(&tx, "book")?;
    tx.commit()?;
    assert!(update_book(&conn, "book", r#"{"lastReadAt":20}"#, 15, None)?.is_none());
    Ok(())
}

#[test]
fn read_pool_reuses_read_only_connections_and_blocks_writes() -> Result<(), Box<dyn std::error::Error>> {
    let directory = tempfile::tempdir()?;
    let conn = init_db(directory.path().to_path_buf())?;
    conn.execute("INSERT INTO kv VALUES ('k', 'v')", [])?;
    let db_path = directory.path().join(DB_FILE);

    let reader = checkout_read_connection(&db_path)?;
    let val: String = reader.query_row("SELECT value FROM kv WHERE key = 'k'", [], |r| r.get(0))?;
    assert_eq!(val, "v");
    assert!(reader.execute("INSERT INTO kv VALUES ('w', 'x')", []).is_err());
    return_read_connection(db_path.clone(), reader);

    let pooled_count = read_pool().lock().unwrap().get(&db_path).map_or(0, Vec::len);
    assert_eq!(pooled_count, 1);

    let reused = checkout_read_connection(&db_path)?;
    let val2: String = reused.query_row("SELECT value FROM kv WHERE key = 'k'", [], |r| r.get(0))?;
    assert_eq!(val2, "v");
    drop(reused);
    read_pool().lock().unwrap().remove(&db_path);
    Ok(())
}

#[test]
fn find_search_match_handles_ascii_cjk_greek_and_expanding_case() {
    let (off, snip) = find_search_match("Hello World from Plip", &fold_search_text("world"))
        .expect("ascii match");
    assert_eq!(off, 6);
    assert_eq!(snip, "Hello World from Plip");

    let (off_cjk, snip_cjk) = find_search_match("本地离线阅读体验", &fold_search_text("离线"))
        .expect("cjk match");
    assert_eq!(off_cjk, 2);
    assert_eq!(snip_cjk, "本地离线阅读体验");

    // Long CJK paragraph with a leading emoji (2 UTF-16 code units) exercises
    // the caseless fast-path snippet windowing and UTF-16 offset calculation.
    let long_cjk = format!("📖{}三体世界{}", "前".repeat(30), "后".repeat(60));
    let (off_long, snip_long) = find_search_match(&long_cjk, &fold_search_text("三体世界"))
        .expect("long cjk match");
    assert_eq!(off_long, 32);
    assert!(snip_long.starts_with('…'));
    assert!(snip_long.ends_with('…'));
    assert!(snip_long.contains("三体世界"));

    let (off_greek, _) = find_search_match("λόγος", &fold_search_text("ΛΌΓΟΣ"))
        .expect("greek final sigma match");
    assert_eq!(off_greek, 0);

    let (off_exp, _) = find_search_match("İSTANBUL city", &fold_search_text("city"))
        .expect("expanding lowercase match");
    assert_eq!(off_exp, 9);

    assert!(find_search_match("short", &fold_search_text("much longer query")).is_none());
}

#[test]
fn delete_book_cleans_book_study_v1_without_touching_other_books_or_defaults(
) -> Result<(), Box<dyn std::error::Error>> {
    let directory = tempfile::tempdir()?;
    let mut conn = init_db(directory.path().to_path_buf())?;
    for id in ["book", "book2", "书_1"] {
        conn.execute("INSERT INTO books VALUES (?1, 10, '{}')", [id])?;
    }
    let kv_entries = [
        ("book_study_v1:4:book:preferences", r#"{"level":"b1"}"#),
        ("book_study_v1:4:book:en:0", r#"{"notes":["a"]}"#),
        ("book_study_v1:4:book:zh:1", r#"{"notes":["b"]}"#),
        ("book_study_v1:5:book2:preferences", r#"{"level":"c1"}"#),
        ("book_study_v1:5:book2:en:0", r#"{"notes":["keep"]}"#),
        ("book_study_v1:3:书_1:preferences", r#"{"level":"a2"}"#),
        ("book_study_v1:3:书_1:ja:0", r#"{"notes":["cjk"]}"#),
        ("default_study_preferences_v1", r#"{"level":"b2"}"#),
    ];
    for (key, value) in kv_entries {
        conn.execute("INSERT INTO kv VALUES (?1, ?2)", params![key, value])?;
    }

    let tx = conn.transaction()?;
    delete_book(&tx, "book")?;
    tx.commit()?;

    let remaining = |conn: &Connection| -> rusqlite::Result<Vec<String>> {
        let mut stmt = conn.prepare(
            "SELECT key FROM kv
             WHERE key LIKE 'book_study_v1:%' OR key = 'default_study_preferences_v1'
             ORDER BY key",
        )?;
        let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
        rows.collect()
    };
    assert_eq!(
        remaining(&conn)?,
        vec![
            "book_study_v1:3:书_1:ja:0",
            "book_study_v1:3:书_1:preferences",
            "book_study_v1:5:book2:en:0",
            "book_study_v1:5:book2:preferences",
            "default_study_preferences_v1",
        ]
    );

    let tx = conn.transaction()?;
    delete_book(&tx, "书_1")?;
    tx.commit()?;
    assert_eq!(
        remaining(&conn)?,
        vec![
            "book_study_v1:5:book2:en:0",
            "book_study_v1:5:book2:preferences",
            "default_study_preferences_v1",
        ]
    );
    Ok(())
}

#[test]
fn set_kv_bumps_library_epoch_for_conversation_tombstones(
) -> Result<(), Box<dyn std::error::Error>> {
    let directory = tempfile::tempdir()?;
    let mut conn = init_db(directory.path().to_path_buf())?;
    let epoch0 = library_epoch(&conn)?;

    set_kv(&mut conn, "plip.reader.agent-conversations.v1", "[]")?;
    let epoch1 = library_epoch(&conn)?;
    assert!(epoch1 > epoch0);

    set_kv(
        &mut conn,
        "plip.reader.agent-conversations.deleted.v1",
        r#"{"conv-1":1700000000000}"#,
    )?;
    let epoch2 = library_epoch(&conn)?;
    assert!(epoch2 > epoch1);

    // Unrelated kv keys must not unnecessarily bump library_epoch.
    set_kv(&mut conn, "reader_settings", "{}")?;
    assert_eq!(library_epoch(&conn)?, epoch2);
    Ok(())
}

#[test]
fn delete_book_cleans_glossary_and_set_kv_bumps_study_and_glossary_epochs(
) -> Result<(), Box<dyn std::error::Error>> {
    let directory = tempfile::tempdir()?;
    let mut conn = init_db(directory.path().to_path_buf())?;
    for id in ["book_1", "book_2"] {
        conn.execute("INSERT INTO books VALUES (?1, 10, '{}')", [id])?;
    }
    let epochs0 = book_epochs(&conn)?;
    assert_eq!(epochs0.get("book_1").copied().unwrap_or(0), 0);

    set_kv(&mut conn, "book_study_v1:6:book_1:source:0", r#"{"updatedAt":100}"#)?;
    let epochs1 = book_epochs(&conn)?;
    assert!(epochs1.get("book_1").copied().unwrap_or(0) > 0);
    assert_eq!(epochs1.get("book_2").copied().unwrap_or(0), 0);

    let after_study = epochs1["book_1"];
    set_kv(&mut conn, "book_glossary_v1:6:book_1", r#"{"updatedAt":200,"entries":[]}"#)?;
    let epochs2 = book_epochs(&conn)?;
    assert!(epochs2["book_1"] > after_study);

    set_kv(&mut conn, "book_glossary_v1:6:book_2", r#"{"updatedAt":200,"entries":[]}"#)?;
    let tx = conn.transaction()?;
    delete_book(&tx, "book_1")?;
    tx.commit()?;

    let mut stmt = conn.prepare("SELECT key FROM kv WHERE key LIKE 'book_glossary_v1:%' ORDER BY key")?;
    let remaining: Vec<String> = stmt
        .query_map([], |row| row.get::<_, String>(0))?
        .collect::<rusqlite::Result<_>>()?;
    assert_eq!(remaining, vec!["book_glossary_v1:6:book_2"]);
    Ok(())
}

#[test]
fn save_book_batch_rejects_cross_book_chapter_id_collision_and_preserves_existing_book(
) -> Result<(), Box<dyn std::error::Error>> {
    let directory = tempfile::tempdir()?;
    let mut conn = init_db(directory.path().to_path_buf())?;

    // 1. Save and publish Book A with chapter "shared:0".
    let meta_a = BookImportMetadata {
        updated_at: 100,
        json: r#"{"id":"book-a","title":"Book A","format":"epub"}"#.into(),
    };
    let chapters_a = [(
        "shared:0".into(),
        0,
        r#"{"id":"shared:0","bookId":"book-a","title":"Book A Ch 1"}"#.into(),
    )];
    save_book_batch(&mut conn, "book-a", Some(&meta_a), &chapters_a, true)?;
    complete_book_import(&mut conn, "book-a", 1, false, None)?;

    // 2. Attempting to import Book B reusing Book A's chapter ID must fail and roll back.
    let meta_b = BookImportMetadata {
        updated_at: 200,
        json: r#"{"id":"book-b","title":"Book B","format":"epub"}"#.into(),
    };
    let colliding_b = [(
        "shared:0".into(),
        0,
        r#"{"id":"shared:0","bookId":"book-b","title":"Hijacked"}"#.into(),
    )];
    let err = save_book_batch(&mut conn, "book-b", Some(&meta_b), &colliding_b, true)
        .expect_err("cross-book chapter ID collision on import must fail");
    assert!(err.contains("collision"), "unexpected error: {err}");

    let pending_b: i64 = conn.query_row(
        "SELECT COUNT(*) FROM pending_book_imports WHERE book_id = 'book-b'",
        [],
        |row| row.get(0),
    )?;
    assert_eq!(pending_b, 0, "failed import must not leave pending_book_imports row");

    let (owner_a, data_a): (String, String) = conn.query_row(
        "SELECT book_id, data FROM chapters WHERE id = 'shared:0'",
        [],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    assert_eq!(owner_a, "book-a");
    assert_eq!(
        data_a,
        r#"{"id":"shared:0","bookId":"book-a","title":"Book A Ch 1"}"#
    );

    // 3. Publish Book B cleanly with its own chapter ID, then attempt a replacement
    //    batch colliding with Book A's chapter ID: both Book A and Book B stay intact.
    let clean_b = [(
        "book-b:0".into(),
        0,
        r#"{"id":"book-b:0","bookId":"book-b","title":"Book B Original"}"#.into(),
    )];
    save_book_batch(&mut conn, "book-b", Some(&meta_b), &clean_b, true)?;
    complete_book_import(&mut conn, "book-b", 1, false, None)?;

    let err2 = save_book_batch(&mut conn, "book-b", None, &colliding_b, true)
        .expect_err("cross-book chapter ID collision on replace must fail");
    assert!(err2.contains("collision"), "unexpected error: {err2}");

    let (owner_a2, data_a2): (String, String) = conn.query_row(
        "SELECT book_id, data FROM chapters WHERE id = 'shared:0'",
        [],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    assert_eq!(owner_a2, "book-a");
    assert_eq!(data_a2, data_a);

    let (owner_b, data_b): (String, String) = conn.query_row(
        "SELECT book_id, data FROM chapters WHERE id = 'book-b:0'",
        [],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    assert_eq!(owner_b, "book-b");
    assert_eq!(
        data_b,
        r#"{"id":"book-b:0","bookId":"book-b","title":"Book B Original"}"#
    );
    Ok(())
}

#[test]
fn chapter_search_matches_ascii_cjk_mixed_case_greek_and_honors_generation_cancellation(
) -> Result<(), Box<dyn std::error::Error>> {
    let directory = tempfile::tempdir()?;
    let conn = init_db(directory.path().to_path_buf())?;
    conn.execute("INSERT INTO books VALUES ('b1', 20, '{\"title\":\"Book 1\"}')", [])?;
    conn.execute("INSERT INTO books VALUES ('b2', 10, '{\"title\":\"Book 2\"}')", [])?;

    let ch0 = json!({
        "title": "Intro",
        "blocks": [
            {"type": "paragraph", "text": "Unrelated filler chapter with nothing matching."},
            {"type": "image", "src": "data:image/png;base64,QuantumGravityLogo"}
        ]
    });
    let ch1 = json!({
        "title": "Physics & Philosophy",
        "blocks": [
            {"type": "paragraph", "text": "Quantum Gravity bridges relativity and mechanics."},
            {"type": "paragraph", "text": "三体世界中的黑暗森林法则令人震撼。"},
            {"type": "paragraph", "text": "Ancient Greek ΛΌΓΟΣ and French Café résumé."}
        ]
    });
    let ch2 = json!({
        "title": "Second Book",
        "blocks": [
            {"type": "paragraph", "text": "Another QUANTUM gravity mention in book two."}
        ]
    });
    conn.execute("INSERT INTO chapters VALUES ('b1:0', 'b1', 0, ?1)", [ch0.to_string()])?;
    conn.execute("INSERT INTO chapters VALUES ('b1:1', 'b1', 1, ?1)", [ch1.to_string()])?;
    conn.execute("INSERT INTO chapters VALUES ('b2:0', 'b2', 0, ?1)", [ch2.to_string()])?;

    // 1. ASCII case-insensitive (skips image src, matches mixed case across books)
    let ascii_hits = search_chapters(&conn, &fold_search_text("quantum gravity"), 20, None)?;
    assert_eq!(ascii_hits.len(), 2);
    assert_eq!(ascii_hits[0].book_id, "b1");
    assert_eq!(ascii_hits[0].chapter_index, 1);
    assert_eq!(ascii_hits[0].block_index, 0);
    assert_eq!(ascii_hits[0].chapter_title, "Physics & Philosophy");
    assert_eq!(ascii_hits[1].book_id, "b2");
    assert_eq!(ascii_hits[1].chapter_index, 0);

    // 2. Pure CJK caseless
    let cjk_hits = search_chapters(&conn, &fold_search_text("黑暗森林"), 20, None)?;
    assert_eq!(cjk_hits.len(), 1);
    assert_eq!(cjk_hits[0].chapter_index, 1);
    assert_eq!(cjk_hits[0].block_index, 1);
    assert_eq!(cjk_hits[0].text_offset, 6);

    // 3. Greek final sigma folding & accented Latin
    let greek_hits = search_chapters(&conn, &fold_search_text("λόγος"), 20, None)?;
    assert_eq!(greek_hits.len(), 1);
    assert_eq!(greek_hits[0].block_index, 2);

    let accent_hits = search_chapters(&conn, &fold_search_text("café RÉSUMÉ"), 20, None)?;
    assert_eq!(accent_hits.len(), 1);
    assert_eq!(accent_hits[0].block_index, 2);

    // 4. Generation / cancellation aborts mid-scan immediately
    let gen = Arc::new(AtomicU64::new(1));
    let checks = std::cell::Cell::new(0usize);
    let cancelled_hits = search_chapters_with_cancel(
        &conn,
        &fold_search_text("quantum"),
        20,
        None,
        || {
            let n = checks.get();
            checks.set(n + 1);
            if n >= 2 {
                gen.store(2, Ordering::Relaxed);
            }
            gen.load(Ordering::Relaxed) != 1
        },
    )?;
    assert!(cancelled_hits.is_empty(), "superseded search must abort and return empty");
    Ok(())
}

#[test]
fn rag_indexed_books_migration_seeds_existing_chunks_and_cleans_on_delete_or_replace(
) -> Result<(), Box<dyn std::error::Error>> {
    let directory = tempfile::tempdir()?;
    {
        let conn = init_db(directory.path().to_path_buf())?;
        // Simulate a pre-migration DB that has rag_chunks without migration marker.
        conn.execute("DELETE FROM kv WHERE key = 'migration:rag_indexed_books_v1'", [])?;
        conn.execute("DELETE FROM rag_indexed_books", [])?;
        conn.execute("INSERT INTO books VALUES ('legacy-book', 100, '{\"title\":\"Legacy\"}')", [])?;
        conn.execute(
            "INSERT INTO rag_chunks (
                id, book_id, book_title, chapter_index, chapter_title,
                block_start, block_end, content, tokens_json, char_count,
                embedding, embedding_model, updated_at
             ) VALUES ('c1', 'legacy-book', 'Legacy', 0, 'Ch1', 0, 0, 'hello', '{}', 5, NULL, NULL, 999)",
            [],
        )?;
    }

    // Reopen with init_db: should automatically seed rag_indexed_books.
    let mut conn = init_db(directory.path().to_path_buf())?;
    let (chunk_count, updated_at): (i64, i64) = conn.query_row(
        "SELECT chunk_count, updated_at FROM rag_indexed_books WHERE book_id = 'legacy-book'",
        [],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    assert_eq!(chunk_count, 1);
    assert_eq!(updated_at, 999);

    // Replacing chapters invalidates rag_indexed_books and marks book pending.
    let new_ch = [("legacy-book:0".into(), 0, r#"{"title":"Ch1","blocks":[]}"#.into())];
    save_book_batch(&mut conn, "legacy-book", None, &new_ch, true)?;
    let indexed_after_replace: i64 = conn.query_row(
        "SELECT COUNT(*) FROM rag_indexed_books WHERE book_id = 'legacy-book'",
        [],
        |r| r.get(0),
    )?;
    let pending_after_replace: i64 = conn.query_row(
        "SELECT COUNT(*) FROM pending_rag_indexes WHERE book_id = 'legacy-book'",
        [],
        |r| r.get(0),
    )?;
    assert_eq!(indexed_after_replace, 0);
    assert_eq!(pending_after_replace, 1);

    // Re-insert marker and verify delete_book removes it cleanly.
    conn.execute(
        "INSERT INTO rag_indexed_books (book_id, chunk_count, updated_at) VALUES ('legacy-book', 0, 1234)",
        [],
    )?;
    let tx = conn.transaction()?;
    delete_book(&tx, "legacy-book")?;
    tx.commit()?;
    let remaining: i64 = conn.query_row(
        "SELECT COUNT(*) FROM rag_indexed_books WHERE book_id = 'legacy-book'",
        [],
        |r| r.get(0),
    )?;
    assert_eq!(remaining, 0);
    Ok(())
}

#[test]
fn set_kv_batch_writes_atomically_and_deduplicates_epoch_bumps(
) -> Result<(), Box<dyn std::error::Error>> {
    let dir = tempfile::tempdir()?;
    let mut conn = init_db(dir.path().to_path_buf())?;

    // Verify partial index on rag_chunks is installed.
    let has_partial_idx: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_rag_chunks_embedded')",
        [],
        |r| r.get(0),
    )?;
    assert!(has_partial_idx);

    let entries = vec![
        ("book_translation_v1:4:bk01:zh-CN:0".to_string(), r#"{"signature":""}"#.to_string()),
        ("book_translation_v1:4:bk01:zh-CN:1".to_string(), r#"{"signature":""}"#.to_string()),
        ("book_translation_v1:4:bk01:zh-CN:2".to_string(), r#"{"signature":""}"#.to_string()),
    ];
    annotations_kv::set_kv_batch(&mut conn, &entries)?;

    let epochs = book_epochs(&conn)?;
    assert_eq!(epochs.get("bk01").copied(), Some(1));
    let stored: i64 = conn.query_row(
        "SELECT COUNT(*) FROM kv WHERE key LIKE 'book_translation_v1:4:bk01:zh-CN:%'",
        [],
        |r| r.get(0),
    )?;
    assert_eq!(stored, 3);
    Ok(())
}
