use super::*;

#[test]
fn baseline_for_book_reads_private_status_from_baseline_not_local() {
    let mut base = Baseline::default();
    base.private_books.insert("book-1".to_owned());
    let local = Local::default(); // book-1 was just removed from Private Shelf
    let remote = BookState::default();

    let scoped = baseline_for_book(&base, "book-1", &local, &remote);
    assert!(scoped.private_books.contains("book-1"));

    let other = baseline_for_book(&base, "book-2", &local, &remote);
    assert!(!other.private_books.contains("book-2"));
}

fn test_db() -> (tempfile::TempDir, crate::db::DbState) {
    let dir = tempfile::tempdir().unwrap();
    let db = crate::db::DbState(std::sync::Arc::new(Mutex::new(
        crate::db::init_db(dir.path().to_path_buf()).unwrap(),
    )));
    (dir, db)
}

fn test_book_meta(book_id: &str, title: &str, updated: u64) -> String {
    serde_json::json!({
        "id": book_id,
        "title": title,
        "format": "txt",
        "totalChapters": 1,
        "addedAt": updated,
        "lastReadAt": updated
    })
    .to_string()
}

fn insert_test_book(
    db: &crate::db::DbState,
    book_id: &str,
    title: &str,
    updated: i64,
    chapter_text: Option<&str>,
) {
    let conn = db.0.lock().unwrap();
    conn.execute(
        "INSERT INTO books (id, updated_at, data) VALUES (?1, ?2, ?3)",
        params![book_id, updated, test_book_meta(book_id, title, updated as u64)],
    )
    .unwrap();
    let ch = match chapter_text {
        Some(text) => serde_json::json!({
            "id": format!("{book_id}:0"),
            "bookId": book_id,
            "index": 0,
            "title": "Ch 1",
            "blocks": [{ "id": "b0", "type": "paragraph", "text": text }]
        })
        .to_string(),
        None => serde_json::json!({
            "id": format!("{book_id}:0"),
            "bookId": book_id,
            "index": 0,
            "title": "Ch 1",
            "blocks": []
        })
        .to_string(),
    };
    conn.execute(
        "INSERT INTO chapters (id, book_id, chapter_index, data) VALUES (?1, ?2, 0, ?3)",
        params![format!("{book_id}:0"), book_id, ch],
    )
    .unwrap();
}

fn make_single_book_sidecar(book_id: &str, title: &str, updated: u64) -> BookSidecar {
    let mut state = BookState::default();
    state.entries.insert(
        format!("b:{book_id}"),
        Entry {
            book: book_id.to_owned(),
            revision: updated,
            data: Some(Payload::Book {
                updated: updated as i64,
                meta: test_book_meta(book_id, title, updated),
                chapters: vec![Chapter {
                    id: format!("{book_id}:0"),
                    index: 0,
                    json: format!(r#"{{"id":"{book_id}:0","blocks":[]}}"#),
                }],
                chapters_asset: None,
                chapters_hash: None,
                pdf_asset: None,
                pdf_hash: None,
                pages_asset: None,
                pages_hash: None,
            }),
            archive: None,
        },
    );
    BookSidecar::from_state(book_id, &state)
}

#[derive(Default)]
struct MockCloudState {
    sidecars: BTreeMap<String, (String, Vec<u8>)>,
    shards: BTreeMap<String, Vec<u8>>,
    deleted_shards: Vec<String>,
    fail_next_sidecar_saves: usize,
    fail_next_jobs_saves: usize,
    inject_jobs_on_conflict: Option<Vec<u8>>,
    full_list_calls: usize,
    targeted_list_calls: usize,
    asset_rev_calls: usize,
    sidecar_fetch_calls: Vec<String>,
    sidecar_save_calls: Vec<String>,
    shard_fetch_calls: Vec<String>,
    next_rev: u64,
}

#[derive(Clone, Default)]
struct MockTransport {
    state: std::sync::Arc<Mutex<MockCloudState>>,
}

impl MockTransport {
    fn new() -> Self {
        Self::default()
    }
}

impl Transport for MockTransport {
    async fn list_cloud_inventory_delta(
        &self,
        _target: &SyncTarget<'_>,
        _cursor: Option<&str>,
    ) -> std::result::Result<CloudInventoryDelta, String> {
        let mut guard = self.state.lock().unwrap();
        guard.full_list_calls += 1;
        let mut upserted_sidecars = Vec::new();
        let mut upserted_names = Vec::new();
        let mut global_revs = BTreeMap::new();
        for (name, (rev, _)) in &guard.sidecars {
            if name.starts_with("plip-book-v2-") && name.ends_with(".json") {
                upserted_sidecars.push((name.clone(), rev.clone()));
            } else if name == crate::cloud_paths::JOBS_ASSET
                || name == crate::cloud_paths::COLLECTIONS_ASSET
                || name == crate::cloud_paths::AGENT_CONVERSATIONS_ASSET
            {
                global_revs.insert(name.clone(), rev.clone());
            }
            upserted_names.push(name.clone());
        }
        for (name, bytes) in &guard.shards {
            if (name == crate::cloud_paths::COLLECTIONS_ASSET
                || name == crate::cloud_paths::AGENT_CONVERSATIONS_ASSET)
                && !global_revs.contains_key(name)
            {
                global_revs.insert(name.clone(), format!("\"{}\"", digest(bytes)));
            }
            upserted_names.push(name.clone());
        }
        Ok(CloudInventoryDelta {
            reset: true,
            cursor: None,
            upserted_sidecars,
            upserted_names,
            deleted_names: Vec::new(),
            global_revs,
        })
    }

    async fn list_targeted_book_inventory(
        &self,
        _target: &SyncTarget<'_>,
        book_hashes: &[String],
    ) -> std::result::Result<CloudInventoryDelta, String> {
        let mut guard = self.state.lock().unwrap();
        guard.targeted_list_calls += 1;
        let wanted_sidecars: BTreeSet<String> = book_hashes
            .iter()
            .map(|h| format!("plip-book-v2-{h}.json"))
            .collect();
        let mut upserted_sidecars = Vec::new();
        let mut upserted_names = Vec::new();
        let mut global_revs = BTreeMap::new();
        for (name, (rev, _)) in &guard.sidecars {
            if wanted_sidecars.contains(name) {
                upserted_sidecars.push((name.clone(), rev.clone()));
                upserted_names.push(name.clone());
            } else if name == crate::cloud_paths::JOBS_ASSET
                || name == crate::cloud_paths::COLLECTIONS_ASSET
                || name == crate::cloud_paths::AGENT_CONVERSATIONS_ASSET
            {
                global_revs.insert(name.clone(), rev.clone());
                upserted_names.push(name.clone());
            }
        }
        for name in guard.shards.keys() {
            if book_hashes.iter().any(|h| name.contains(h.as_str())) {
                upserted_names.push(name.clone());
            }
        }
        Ok(CloudInventoryDelta {
            reset: false,
            cursor: None,
            upserted_sidecars,
            upserted_names,
            deleted_names: Vec::new(),
            global_revs,
        })
    }

    async fn fetch_asset_rev(
        &self,
        _target: &SyncTarget<'_>,
        asset_name: &str,
    ) -> std::result::Result<Option<Option<String>>, String> {
        let mut guard = self.state.lock().unwrap();
        guard.asset_rev_calls += 1;
        Ok(Some(
            guard.sidecars.get(asset_name).map(|(rev, _)| rev.clone()),
        ))
    }

    fn fetch_book_sidecar(
        &self,
        _target: &SyncTarget<'_>,
        asset_name: &str,
    ) -> impl Future<Output = std::result::Result<Option<Vec<u8>>, String>> + Send {
        let mut guard = self.state.lock().unwrap();
        guard.sidecar_fetch_calls.push(asset_name.to_owned());
        let bytes = guard.sidecars.get(asset_name).map(|(_, b)| b.clone());
        async move { Ok(bytes) }
    }

    fn fetch_book_sidecar_with_rev(
        &self,
        _target: &SyncTarget<'_>,
        asset_name: &str,
    ) -> impl Future<Output = std::result::Result<Option<(Vec<u8>, Option<String>)>, String>> + Send
    {
        let mut guard = self.state.lock().unwrap();
        guard.sidecar_fetch_calls.push(asset_name.to_owned());
        let found = guard
            .sidecars
            .get(asset_name)
            .map(|(rev, b)| (b.clone(), Some(rev.clone())));
        async move { Ok(found) }
    }

    fn save_book_sidecar(
        &self,
        _target: &SyncTarget<'_>,
        asset_name: &str,
        bytes: Vec<u8>,
        version: Option<&str>,
    ) -> impl Future<Output = std::result::Result<String, String>> + Send {
        let res = {
            let mut guard = self.state.lock().unwrap();
            guard.sidecar_save_calls.push(asset_name.to_owned());
            if asset_name == crate::cloud_paths::JOBS_ASSET && guard.fail_next_jobs_saves > 0 {
                guard.fail_next_jobs_saves -= 1;
                if let Some(injected) = guard.inject_jobs_on_conflict.take() {
                    guard.next_rev += 1;
                    let new_rev = format!("\"rev-{}\"", guard.next_rev);
                    guard
                        .sidecars
                        .insert(asset_name.to_owned(), (new_rev, injected));
                }
                Err(CONFLICT.to_owned())
            } else if asset_name != crate::cloud_paths::JOBS_ASSET
                && guard.fail_next_sidecar_saves > 0
            {
                guard.fail_next_sidecar_saves -= 1;
                Err(CONFLICT.to_owned())
            } else if guard.sidecars.get(asset_name).map(|(r, _)| r.as_str()) != version {
                Err(CONFLICT.to_owned())
            } else {
                guard.next_rev += 1;
                let new_rev = format!("\"rev-{}\"", guard.next_rev);
                guard
                    .sidecars
                    .insert(asset_name.to_owned(), (new_rev.clone(), bytes));
                Ok(new_rev)
            }
        };
        async move { res }
    }

    fn fetch_shard(
        &self,
        _target: &SyncTarget<'_>,
        asset_name: &str,
    ) -> impl Future<Output = std::result::Result<Option<Vec<u8>>, String>> + Send {
        let mut guard = self.state.lock().unwrap();
        guard.shard_fetch_calls.push(asset_name.to_owned());
        let bytes = guard.shards.get(asset_name).cloned();
        async move { Ok(bytes) }
    }

    async fn shard_stored(
        &self,
        _target: &SyncTarget<'_>,
        asset_name: &str,
    ) -> std::result::Result<Option<bool>, String> {
        Ok(Some(self.state.lock().unwrap().shards.contains_key(asset_name)))
    }

    async fn save_shard(
        &self,
        _target: &SyncTarget<'_>,
        asset_name: &str,
        bytes: Vec<u8>,
    ) -> std::result::Result<(), String> {
        self.state
            .lock()
            .unwrap()
            .shards
            .insert(asset_name.to_owned(), bytes);
        Ok(())
    }

    async fn save_shard_file(
        &self,
        _target: &SyncTarget<'_>,
        asset_name: &str,
        path: &Path,
    ) -> std::result::Result<(), String> {
        let bytes = std::fs::read(path).map_err(|_| "cloudFailed".to_owned())?;
        self.state
            .lock()
            .unwrap()
            .shards
            .insert(asset_name.to_owned(), bytes);
        Ok(())
    }

    async fn save_shard_reader(
        &self,
        _target: &SyncTarget<'_>,
        asset_name: &str,
        size: u64,
        read: &(dyn Fn(usize, usize) -> std::result::Result<Vec<u8>, String> + Sync),
    ) -> std::result::Result<(), String> {
        let total = size as usize;
        let mut bytes = Vec::with_capacity(total);
        let mut offset = 0usize;
        while offset < total {
            let chunk_len = (total - offset).min(64 * 1024);
            let chunk = read(offset, chunk_len)?;
            if chunk.is_empty() {
                break;
            }
            offset += chunk.len();
            bytes.extend_from_slice(&chunk);
        }
        self.state
            .lock()
            .unwrap()
            .shards
            .insert(asset_name.to_owned(), bytes);
        Ok(())
    }

    async fn delete_shard(
        &self,
        _target: &SyncTarget<'_>,
        asset_name: &str,
    ) -> std::result::Result<(), String> {
        let mut guard = self.state.lock().unwrap();
        guard.shards.remove(asset_name);
        guard.deleted_shards.push(asset_name.to_owned());
        Ok(())
    }
}

#[tokio::test]
async fn deferred_shard_deletion_preserves_shards_on_sidecar_conflict_and_deletes_after_commit()
{
    let (_dir, db) = test_db();
    let book_id = "book_conflict_shard_test";
    let big_body = "长章节正文内容用于触发分片外置。".repeat(2500);
    let big_trans = "译文段落内容用于触发翻译分片外置。".repeat(1200);
    insert_test_book(&db, book_id, "Sharded Book", 1000, Some(&big_body));
    {
        let conn = db.0.lock().unwrap();
        let trans_key = format!("book_translation_v1:{}:{book_id}:zh:0", book_id.chars().count());
        let trans_val = serde_json::json!({ "updatedAt": 1000u64, "text": big_trans }).to_string();
        conn.execute(
            "INSERT INTO kv (key, value) VALUES (?1, ?2)",
            params![trans_key, trans_val],
        )
        .unwrap();
    }

    let transport = MockTransport::new();
    let guard = || -> std::result::Result<(), String> { Ok(()) };

    // 1. Initial sync uploads sidecar + externalized chapter & translation shards.
    sync_book_sidecars_with_media(
        &transport,
        &db,
        "acct-conflict",
        "test",
        &guard,
        SidecarSyncOptions::default(),
    )
    .await
    .expect("initial sync should succeed");

    let book_hash_32 = crate::cloud_paths::book_hash(book_id);
    let chapter_prefix = format!("plip-book-v1-{book_hash_32}-");
    let trans_prefix = format!("plip-trans-v1-{book_hash_32}-");
    let page_pack = page_pack_asset_name(book_id);
    let (chapter_shard, trans_shard) = {
        let mut state = transport.state.lock().unwrap();
        let chapter_shard = state
            .shards
            .keys()
            .find(|k| k.starts_with(&chapter_prefix) && k.ends_with(".json.gz"))
            .cloned()
            .expect("initial sync must write versioned chapter shard");
        let trans_shard = state
            .shards
            .keys()
            .find(|k| k.starts_with(&trans_prefix) && k.ends_with(".json.gz"))
            .cloned()
            .expect("initial sync must write versioned translation shard");
        state.shards.insert(page_pack.clone(), b"fake-pack".to_vec());
        state.fail_next_sidecar_saves = 4;
        (chapter_shard, trans_shard)
    };

    // 2. Delete book locally and sync while conditional sidecar upload conflicts.
    {
        let mut conn = db.0.lock().unwrap();
        let tx = conn.transaction().unwrap();
        crate::db::delete_book(&tx, book_id).unwrap();
        tx.commit().unwrap();
    }
    let err = sync_book_sidecars_with_media(
        &transport,
        &db,
        "acct-conflict",
        "test",
        &guard,
        SidecarSyncOptions::default(),
    )
    .await
    .expect_err("all 4 attempts conflicted");
    assert_eq!(err, CONFLICT);

    // On conflict, NO shards may be deleted because the remote sidecar still references them.
    {
        let state = transport.state.lock().unwrap();
        assert!(state.shards.contains_key(&chapter_shard));
        assert!(state.shards.contains_key(&trans_shard));
        assert!(state.shards.contains_key(&page_pack));
        assert!(state.deleted_shards.is_empty());
    }

    // 3. Retry sync once conflicts clear: sidecar tombstone commits, non-reusable
    //    page pack is deleted, while reusable content-addressed chapter/translation
    //    shards remain intact so a concurrent republish can never lose live data.
    sync_book_sidecars_with_media(
        &transport,
        &db,
        "acct-conflict",
        "test",
        &guard,
        SidecarSyncOptions::default(),
    )
    .await
    .expect("retry sync should succeed");

    {
        let state = transport.state.lock().unwrap();
        assert!(
            state.shards.contains_key(&chapter_shard),
            "reusable content-addressed chapter shard must not be deleted during sync"
        );
        assert!(
            state.shards.contains_key(&trans_shard),
            "reusable content-addressed translation shard must not be deleted during sync"
        );
        assert!(!state.shards.contains_key(&page_pack));
        assert_eq!(state.deleted_shards, vec![page_pack]);
    }
}

#[tokio::test]
async fn hydrate_rejects_mismatched_chapter_and_translation_shard_digests() {
    let book_id = "book_digest_verify";
    let target = SyncTarget { account: "acct-digest" };
    let empty_local = Local::default();

    let chapters_a = vec![Chapter {
        id: format!("{book_id}:0"),
        index: 0,
        json: r#"{"id":"book_digest_verify:0","text":"aaaa"}"#.to_owned(),
    }];
    let chapters_b = vec![Chapter {
        id: format!("{book_id}:0"),
        index: 0,
        json: r#"{"id":"book_digest_verify:0","text":"bbbb"}"#.to_owned(),
    }];
    let hash_a = chapters_hash(&chapters_a).unwrap();
    let hash_b = chapters_hash(&chapters_b).unwrap();
    let chapter_asset = book_shard_asset_name(book_id);

    let make_remote_book = || {
        let mut state = BookState::default();
        state.entries.insert(
            format!("b:{book_id}"),
            Entry {
                book: book_id.to_owned(),
                revision: 1000,
                data: Some(Payload::Book {
                    updated: 1000,
                    meta: r#"{"id":"book_digest_verify","title":"Digest"}"#.to_owned(),
                    chapters: Vec::new(),
                    chapters_asset: Some(chapter_asset.clone()),
                    chapters_hash: Some(hash_a.clone()),
                    pdf_asset: None,
                    pdf_hash: None,
                    pages_asset: None,
                    pages_hash: None,
                }),
                archive: None,
            },
        );
        state
    };

    // 1a. Chapter shard with mismatched `content_hash` header is rejected.
    let transport = MockTransport::new();
    {
        let wrong_shard = BookContentShard {
            version: 1,
            book_id: book_id.to_owned(),
            content_hash: hash_b.clone(),
            chapters: chapters_b.clone(),
        };
        transport
            .state
            .lock()
            .unwrap()
            .shards
            .insert(chapter_asset.clone(), encode_gzip_json(&wrong_shard).unwrap());
    }
    let mut remote = make_remote_book();
    let err = hydrate_remote_shards(&transport, &target, &mut remote, &empty_local)
        .await
        .err()
        .expect("mismatched chapter content_hash must be rejected");
    assert_eq!(err, "cloudInvalid");

    // 1b. Tampered chapter shard (spoofed `content_hash == hash_a`, payload is `chapters_b`) is rejected.
    {
        let spoofed_shard = BookContentShard {
            version: 1,
            book_id: book_id.to_owned(),
            content_hash: hash_a.clone(),
            chapters: chapters_b.clone(),
        };
        transport
            .state
            .lock()
            .unwrap()
            .shards
            .insert(chapter_asset.clone(), encode_gzip_json(&spoofed_shard).unwrap());
    }
    let mut remote = make_remote_book();
    let err = hydrate_remote_shards(&transport, &target, &mut remote, &empty_local)
        .await
        .err()
        .expect("spoofed chapter payload digest mismatch must be rejected");
    assert_eq!(err, "cloudInvalid");

    // 2a. Translation shard with mismatched `translations_hash` is rejected.
    let trans_key = format!("book_translation_v1:{}:{book_id}:zh:0", book_id.chars().count());
    let mut group_a = BookScopedEntries::new();
    group_a.insert(
        trans_key.clone(),
        BookScopedEntry {
            book: book_id.to_owned(),
            revision: 1000,
            value: Some(r#"{"text":"译文A"}"#.to_owned()),
        },
    );
    let mut group_b = BookScopedEntries::new();
    group_b.insert(
        trans_key,
        BookScopedEntry {
            book: book_id.to_owned(),
            revision: 2000,
            value: Some(r#"{"text":"译文B"}"#.to_owned()),
        },
    );
    let th_a = translations_group_hash(&group_a).unwrap();
    let th_b = translations_group_hash(&group_b).unwrap();
    let trans_asset = translation_shard_asset_name(book_id);

    let make_remote_trans = || {
        let mut state = BookState::default();
        state.translation_shards.insert(
            book_id.to_owned(),
            TranslationShardRef {
                asset: trans_asset.clone(),
                hash: th_a.clone(),
                revision: 1000,
            },
        );
        state
    };

    {
        let wrong_trans = BookTranslationsShard {
            version: 1,
            book_id: book_id.to_owned(),
            translations_hash: th_b.clone(),
            translations: group_b.clone(),
        };
        transport
            .state
            .lock()
            .unwrap()
            .shards
            .insert(trans_asset.clone(), encode_gzip_json(&wrong_trans).unwrap());
    }
    let mut remote = make_remote_trans();
    let err = hydrate_remote_shards(&transport, &target, &mut remote, &empty_local)
        .await
        .err()
        .expect("mismatched translations_hash must be rejected");
    assert_eq!(err, "cloudInvalid");

    // 2b. Tampered translation shard (spoofed `translations_hash == th_a`, payload is `group_b`) is rejected.
    {
        let spoofed_trans = BookTranslationsShard {
            version: 1,
            book_id: book_id.to_owned(),
            translations_hash: th_a.clone(),
            translations: group_b,
        };
        transport
            .state
            .lock()
            .unwrap()
            .shards
            .insert(trans_asset.clone(), encode_gzip_json(&spoofed_trans).unwrap());
    }
    let mut remote = make_remote_trans();
    let err = hydrate_remote_shards(&transport, &target, &mut remote, &empty_local)
        .await
        .err()
        .expect("spoofed translation payload digest mismatch must be rejected");
    assert_eq!(err, "cloudInvalid");
}

#[test]
fn conversation_merge_tiebreak_concurrent_apply_and_tombstone_pruning() {
    // Equal revision: tombstone wins over live.
    let mut local = BTreeMap::new();
    local.insert(
        "c1".to_owned(),
        SyncedConversation {
            revision: 500,
            data: None,
        },
    );
    let mut remote = BTreeMap::new();
    remote.insert(
        "c1".to_owned(),
        SyncedConversation {
            revision: 500,
            data: Some(r#"{"id":"c1","updatedAt":500}"#.to_owned()),
        },
    );
    let (merged, apply, upload) = merge_synced_conversations(&local, &remote);
    assert!(upload);
    assert!(apply.is_empty());
    assert_eq!(merged["c1"].data, None);

    // Concurrent local delete protects against incoming older/equal live record,
    // and tombstone map is pruned to latest 200 entries.
    let dir = tempfile::tempdir().unwrap();
    let mut conn = crate::db::init_db(dir.path().to_path_buf()).unwrap();
    crate::db::set_kv(
        &mut conn,
        AGENT_CONVERSATIONS_DELETED_KEY,
        r#"{"c_local_del":1500}"#,
    )
    .unwrap();
    let mut incoming = vec![(
        "c_local_del".to_owned(),
        SyncedConversation {
            revision: 1500,
            data: Some(r#"{"id":"c_local_del","updatedAt":1500}"#.to_owned()),
        },
    )];
    for i in 0..215u64 {
        incoming.push((
            format!("tomb-{i:03}"),
            SyncedConversation {
                revision: 1000 + i,
                data: None,
            },
        ));
    }
    apply_remote_conversations(&mut conn, &incoming).unwrap();
    let loaded = load_local_conversations(&conn).unwrap();
    assert_eq!(loaded.get("c_local_del").and_then(|c| c.data.as_ref()), None);

    let raw_tomb: String = conn
        .query_row(
            "SELECT value FROM kv WHERE key = ?1",
            [AGENT_CONVERSATIONS_DELETED_KEY],
            |r| r.get(0),
        )
        .unwrap();
    let tombs: BTreeMap<String, u64> = serde_json::from_str(&raw_tomb).unwrap();
    assert_eq!(tombs.len(), MAX_CONVERSATION_TOMBSTONES);
    assert!(tombs.contains_key("c_local_del"));
    assert!(tombs.contains_key("tomb-214"));
    assert!(!tombs.contains_key("tomb-000"));
}

#[test]
fn chapter_translation_merge_preserves_paragraphs_on_sync_and_mobile_apply() {
    let book_id = "book_trans_merge";
    let key = format!("book_translation_v1:{}:{book_id}:en:1", book_id.chars().count());
    let remote_val = serde_json::json!({
        "signature": "sig-1",
        "engine": "llm",
        "promptVersion": 2,
        "updatedAt": 5000u64,
        "paragraphs": { "0": "Remote 0", "1": "Remote 1" }
    })
    .to_string();
    let local_val = serde_json::json!({
        "signature": "sig-1",
        "engine": "llm",
        "promptVersion": 2,
        "paragraphs": { "2": "Local 2", "3": "Local 3" }
    })
    .to_string();

    // 1. Desktop merge with missing baseline (local revision = 1 < remote revision = 5000)
    // must union paragraphs instead of wiping local translations.
    let mut remote_map = BookScopedEntries::new();
    remote_map.insert(
        key.clone(),
        BookScopedEntry {
            book: book_id.to_owned(),
            revision: 5000,
            value: Some(remote_val.clone()),
        },
    );
    let mut local_map = BookScopedEntries::new();
    local_map.insert(
        key.clone(),
        BookScopedEntry {
            book: book_id.to_owned(),
            revision: 1,
            value: Some(local_val.clone()),
        },
    );
    let live: BTreeSet<String> = [book_id.to_owned()].into_iter().collect();
    let merged = merge_book_scoped(
        &remote_map,
        &local_map,
        true,
        &BTreeMap::new(),
        &BTreeSet::new(),
        &Local::default(),
        &live,
        6000,
        ScopedValueMerger::Translation,
    )
    .unwrap();
    let merged_json: Value =
        serde_json::from_str(merged.get(&key).unwrap().value.as_deref().unwrap()).unwrap();
    assert_eq!(merged_json["paragraphs"]["0"], "Remote 0");
    assert_eq!(merged_json["paragraphs"]["1"], "Remote 1");
    assert_eq!(merged_json["paragraphs"]["2"], "Local 2");
    assert_eq!(merged_json["paragraphs"]["3"], "Local 3");

    // 2. Mobile apply (`publish_translations = false`) must preserve locally translated
    // paragraphs when applying an older/partial remote chapter translation.
    let dir = tempfile::tempdir().unwrap();
    let mut conn = crate::db::init_db(dir.path().to_path_buf()).unwrap();
    crate::db::set_kv(&mut conn, &key, &local_val).unwrap();
    let local_state = Local {
        translations: local_map,
        ..Local::default()
    };
    let state = BookState {
        version: 1,
        entries: Entries::new(),
        translations: remote_map,
        translation_shards: BTreeMap::new(),
        ..BookState::default()
    };
    let mut baseline = Baseline::default();
    {
        let tx = conn.transaction().unwrap();
        apply_book_state(
            &tx,
            &state,
            &BookScopedEntries::new(),
            &local_state,
            &mut baseline,
            &BTreeSet::new(),
            false,
        )
        .unwrap();
        tx.commit().unwrap();
    }
    let stored: String = conn
        .query_row("SELECT value FROM kv WHERE key = ?1", [&key], |r| r.get(0))
        .unwrap();
    let stored_json: Value = serde_json::from_str(&stored).unwrap();
    assert_eq!(stored_json["paragraphs"]["0"], "Remote 0");
    assert_eq!(stored_json["paragraphs"]["2"], "Local 2");
    assert_eq!(stored_json["paragraphs"]["3"], "Local 3");
}

#[test]
fn shared_sync_contract_fixtures_match_web_wire_contract() {
    let fixtures: Value = serde_json::from_str(include_str!(
        "../../../src/lib/storage/sync-contract-fixtures.json"
    ))
    .expect("valid shared sync-contract-fixtures.json");
    let max_stored_jobs = fixtures["maxStoredJobs"].as_u64().unwrap() as usize;
    assert_eq!(max_stored_jobs, MAX_STORED_JOBS);

    // 1. assetPaths
    for item in fixtures["assetPaths"].as_array().unwrap() {
        let asset = item["asset"].as_str().unwrap();
        let expected = item["expectedPath"].as_str().unwrap();
        assert_eq!(
            crate::cloud_paths::asset_path(asset),
            expected,
            "asset_path mismatch for {asset}"
        );
    }

    // 2. jobsMerge (both orders + 65-job overflow -> truncated to 60)
    let jm = &fixtures["jobsMerge"];
    let fix_now = jm["now"].as_u64().unwrap();
    let remote_jobs_str = serde_json::to_string(&jm["remote"]).unwrap();
    let local_jobs_str = serde_json::to_string(&jm["local"]).unwrap();
    let expected = &jm["expected"];
    for (a, b) in [
        (&remote_jobs_str, &local_jobs_str),
        (&local_jobs_str, &remote_jobs_str),
    ] {
        for merged_raw in [
            merge_desktop_compute_jobs_json(a, b).expect("jobs merge"),
            merge_desktop_compute_jobs_json_at(a, b, Some(fix_now)).expect("jobs merge at now"),
        ] {
            let merged: Value = serde_json::from_str(&merged_raw).unwrap();
            let jobs = merged["jobs"].as_array().unwrap();
            let book1 = jobs
                .iter()
                .find(|j| j["id"] == "book_translation:book_1:zh-CN")
                .expect("book_1 job present");
            assert_eq!(book1["status"], expected["book1Status"]);
            let book2 = jobs
                .iter()
                .find(|j| j["id"] == "book_translation:book_2:en")
                .expect("book_2 job present");
            assert_eq!(book2["claimedBy"], expected["book2ClaimedBy"]);
            assert_eq!(book2["leaseExpiresAt"], expected["book2LeaseExpiresAt"]);
            let removed_id = expected["removedAbsentId"].as_str().unwrap();
            assert!(
                !jobs.iter().any(|j| j["id"] == removed_id),
                "removed job {removed_id} must be absent"
            );
        }
    }

    // Verify 65-job overflow truncates to 60 (keeping the 60 newest) + deterministic tiebreak
    // + 60-day tombstone pruning + pending re-queue dropping tombstone.
    let mut overflow_jobs = Vec::new();
    for i in 0..65u64 {
        overflow_jobs.push(serde_json::json!({
            "id": format!("book_translation:b{i:02}:en"),
            "kind": "book_translation",
            "bookId": format!("b{i:02}"),
            "bookTitle": format!("Book {i}"),
            "status": "done",
            "createdAt": 1750000000000u64 + i,
            "updatedAt": 1750000000000u64 + i,
            "targetLanguage": "en",
            "leaseExpiresAt": 1750000900000u64 + i
        }));
    }
    let overflow_store = serde_json::json!({
        "updatedAt": 1750000100000u64,
        "jobs": overflow_jobs,
        "removedJobs": {
            "book_translation:old_tomb:en": 1750000100000u64 - REMOVED_JOB_TTL_MS - 1000,
            "book_translation:requeued:en": 1750000050000u64
        }
    });
    let requeued_store = serde_json::json!({
        "updatedAt": 1750000090000u64,
        "jobs": [
            {
                "id": "book_translation:requeued:en",
                "kind": "book_translation",
                "bookId": "requeued",
                "bookTitle": "Requeued",
                "status": "pending",
                "createdAt": 1750000060000u64,
                "updatedAt": 1750000060000u64,
                "targetLanguage": "en"
            }
        ]
    });
    let overflow_merged: Value = serde_json::from_str(
        &merge_desktop_compute_jobs_json_at(
            &overflow_store.to_string(),
            &requeued_store.to_string(),
            Some(1750000100000),
        )
        .unwrap(),
    )
    .unwrap();
    let kept_jobs = overflow_merged["jobs"].as_array().unwrap();
    assert_eq!(kept_jobs.len(), 60, "65+ jobs must truncate to MAX_STORED_JOBS=60");
    assert!(kept_jobs.iter().any(|j| j["id"] == "book_translation:requeued:en"));
    assert!(
        overflow_merged
            .get("removedJobs")
            .and_then(Value::as_object)
            .is_none_or(|m| !m.contains_key("book_translation:old_tomb:en")
                && !m.contains_key("book_translation:requeued:en")),
        "expired >60d tombstone and re-queued pending tombstone must both be pruned"
    );
    // Verify completedChapters None < Some(0) < Some(5) and leaseExpiresAt tiebreak on equal updatedAt.
    let tie_a = serde_json::json!({
        "updatedAt": 1000u64,
        "jobs": [
            {
                "id": "j-cc",
                "kind": "book_translation",
                "bookId": "b",
                "status": "running",
                "createdAt": 1000u64,
                "updatedAt": 1000u64,
                "targetLanguage": "en"
            },
            {
                "id": "j-lease",
                "kind": "book_translation",
                "bookId": "b2",
                "status": "running",
                "createdAt": 1000u64,
                "updatedAt": 1000u64,
                "targetLanguage": "en",
                "claimedBy": "same-dev",
                "leaseExpiresAt": 5000u64
            }
        ]
    });
    let tie_b = serde_json::json!({
        "updatedAt": 1000u64,
        "jobs": [
            {
                "id": "j-cc",
                "kind": "book_translation",
                "bookId": "b",
                "status": "running",
                "createdAt": 1000u64,
                "updatedAt": 1000u64,
                "targetLanguage": "en",
                "completedChapters": 0u64
            },
            {
                "id": "j-lease",
                "kind": "book_translation",
                "bookId": "b2",
                "status": "running",
                "createdAt": 1000u64,
                "updatedAt": 1000u64,
                "targetLanguage": "en",
                "claimedBy": "same-dev",
                "leaseExpiresAt": 9000u64
            }
        ]
    });
    let tie_merged: Value = serde_json::from_str(
        &merge_desktop_compute_jobs_json(&tie_a.to_string(), &tie_b.to_string()).unwrap(),
    )
    .unwrap();
    let tie_jobs = tie_merged["jobs"].as_array().unwrap();
    assert_eq!(
        tie_jobs.iter().find(|j| j["id"] == "j-cc").unwrap()["completedChapters"],
        0
    );
    assert_eq!(
        tie_jobs.iter().find(|j| j["id"] == "j-lease").unwrap()["leaseExpiresAt"],
        9000
    );

    // 3. chapterTranslationMerge (prefer_local = true and false)
    let tm = &fixtures["chapterTranslationMerge"];
    let tm_key = tm["key"].as_str().unwrap();
    let tm_remote = serde_json::to_string(&tm["remote"]).unwrap();
    let tm_local = serde_json::to_string(&tm["local"]).unwrap();
    let tm_pref_local: Value = serde_json::from_str(
        &merge_chapter_translation_json(tm_key, &tm_remote, &tm_local, true).unwrap(),
    )
    .unwrap();
    assert_eq!(tm_pref_local["paragraphs"], tm["expectedPreferLocal"]);
    assert_eq!(tm_pref_local["updatedAt"], tm["expectedUpdatedAt"]);
    let tm_pref_remote: Value = serde_json::from_str(
        &merge_chapter_translation_json(tm_key, &tm_remote, &tm_local, false).unwrap(),
    )
    .unwrap();
    assert_eq!(tm_pref_remote["paragraphs"], tm["expectedPreferRemote"]);
    assert_eq!(tm_pref_remote["updatedAt"], tm["expectedUpdatedAt"]);

    // 4. chapterStudyMerge
    let sm = &fixtures["chapterStudyMerge"];
    let sm_key = sm["key"].as_str().unwrap();
    let sm_remote = serde_json::to_string(&sm["remote"]).unwrap();
    let sm_local = serde_json::to_string(&sm["local"]).unwrap();
    let sm_merged: Value = serde_json::from_str(
        &merge_chapter_study_json(sm_key, &sm_remote, &sm_local, true).unwrap(),
    )
    .unwrap();
    let mut sm_keys: Vec<String> = sm_merged["paragraphs"]
        .as_object()
        .unwrap()
        .keys()
        .cloned()
        .collect();
    sm_keys.sort();
    let expected_sm_keys: Vec<String> = sm["expectedParagraphKeys"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap().to_owned())
        .collect();
    assert_eq!(sm_keys, expected_sm_keys);
    assert_eq!(sm_merged["updatedAt"], sm["expectedUpdatedAt"]);
    assert_eq!(sm_merged["paragraphs"]["0"]["textHash"], "h0");
    assert_eq!(sm_merged["paragraphs"]["1"]["textHash"], "h1");

    // 5. glossaryMerge
    let gm = &fixtures["glossaryMerge"];
    let gm_remote = serde_json::to_string(&gm["remote"]).unwrap();
    let gm_local = serde_json::to_string(&gm["local"]).unwrap();
    let gm_pref_local: Value = serde_json::from_str(
        &merge_book_glossary_json(&gm_remote, &gm_local, true).unwrap(),
    )
    .unwrap();
    assert_eq!(gm_pref_local["entries"], gm["expectedPreferLocalEntries"]);
    assert_eq!(gm_pref_local["updatedAt"], gm["expectedUpdatedAt"]);
    let gm_pref_remote: Value = serde_json::from_str(
        &merge_book_glossary_json(&gm_remote, &gm_local, false).unwrap(),
    )
    .unwrap();
    assert_eq!(gm_pref_remote["entries"][0]["source"], "Dharma");
    assert_eq!(gm_pref_remote["entries"][0]["target"], "佛法");
    assert_eq!(gm_pref_remote["entries"].as_array().unwrap().len(), 3);
    assert_eq!(gm_pref_remote["updatedAt"], gm["expectedUpdatedAt"]);
}

#[tokio::test]
async fn global_jobs_queue_sync_handles_conflicts_fast_skip_legacy_migration_and_jobs_only() {
    let (_dir_a, db_a) = test_db();
    let (_dir_b, db_b) = test_db();
    let transport = MockTransport::new();
    let guard = || -> std::result::Result<(), String> { Ok(()) };

    // 1. Seed a legacy client book sidecar containing `sidecar.tasks`.
    let book_id = "book_legacy_tasks";
    let sidecar_asset = book_sidecar_asset_name(book_id);
    let legacy_job_ts = now();
    let legacy_tasks = serde_json::json!({
        "updatedAt": legacy_job_ts,
        "jobs": [{
            "id": format!("book_translation:{book_id}:zh-CN"),
            "kind": "book_translation",
            "bookId": book_id,
            "bookTitle": "Legacy Tasks Book",
            "status": "pending",
            "createdAt": legacy_job_ts,
            "updatedAt": legacy_job_ts,
            "targetLanguage": "zh-CN"
        }]
    })
    .to_string();
    let mut legacy_sidecar =
        make_single_book_sidecar(book_id, "Legacy Tasks Book", legacy_job_ts);
    legacy_sidecar.tasks = Some(legacy_tasks);
    {
        let mut cloud = transport.state.lock().unwrap();
        cloud.sidecars.insert(
            sidecar_asset.clone(),
            (
                "\"rev-legacy-1\"".to_owned(),
                encode_book_sidecar_json(&legacy_sidecar).unwrap(),
            ),
        );
    }

    // Device A full sync migrates legacy sidecar.tasks into global/plip-jobs-v1.json
    // without re-uploading the book sidecar.
    let changed = sync_book_sidecars_with_media(
        &transport,
        &db_a,
        "acct-jobs",
        "test",
        &guard,
        SidecarSyncOptions::default(),
    )
    .await
    .expect("full sync with legacy tasks should succeed");
    assert!(changed);
    {
        let cloud = transport.state.lock().unwrap();
        assert!(
            cloud.sidecars.contains_key(crate::cloud_paths::JOBS_ASSET),
            "migrated jobs must be stored in global/plip-jobs-v1.json"
        );
        assert!(
            !cloud.sidecar_save_calls.contains(&sidecar_asset),
            "unchanged legacy book sidecar should not be churned for tasks"
        );
    }

    // 2. Device B runs `jobs_only` fast path -> 0 full/targeted lists, 0 book sidecar fetches,
    // pulls the job from global/plip-jobs-v1.json, and returns library_changed = true!
    {
        let mut cloud = transport.state.lock().unwrap();
        cloud.full_list_calls = 0;
        cloud.targeted_list_calls = 0;
        cloud.sidecar_fetch_calls.clear();
        cloud.sidecar_save_calls.clear();
    }
    let b_changed = sync_jobs_only(&transport, &db_b, "acct-jobs", "test", &guard)
        .await
        .expect("jobs_only pull should succeed");
    assert!(b_changed, "jobs_only must report library_changed = true when local jobs updated");
    {
        let cloud = transport.state.lock().unwrap();
        assert_eq!(cloud.full_list_calls, 0);
        assert_eq!(cloud.targeted_list_calls, 0);
        assert!(
            cloud
                .sidecar_fetch_calls
                .iter()
                .all(|n| n == crate::cloud_paths::JOBS_ASSET),
            "jobs_only must never fetch book sidecars"
        );
        assert!(cloud.sidecar_save_calls.is_empty());
    }

    // 3. Idle repeat `jobs_only` on Device B -> ETag + fingerprint match -> 0 GETs, 0 PUTs!
    {
        let mut cloud = transport.state.lock().unwrap();
        cloud.sidecar_fetch_calls.clear();
        cloud.sidecar_save_calls.clear();
        cloud.asset_rev_calls = 0;
    }
    let b_idle = sync_jobs_only(&transport, &db_b, "acct-jobs", "test", &guard)
        .await
        .expect("idle jobs_only should succeed");
    assert!(!b_idle);
    {
        let cloud = transport.state.lock().unwrap();
        assert_eq!(cloud.asset_rev_calls, 1, "idle jobs_only uses single rev check");
        assert!(cloud.sidecar_fetch_calls.is_empty(), "idle jobs_only skips GET");
        assert!(cloud.sidecar_save_calls.is_empty(), "idle jobs_only skips PUT");
    }

    // 4. Device B updates local jobs AND encounters a concurrent remote write (412 conflict)
    // on its first PUT attempt -> re-GETs, merges both jobs, retries PUT, and succeeds!
    let ts2 = now().saturating_add(50);
    let b_local_jobs = serde_json::json!({
        "updatedAt": ts2,
        "jobs": [{
            "id": "book_translation:book_b:en",
            "kind": "book_translation",
            "bookId": "book_b",
            "bookTitle": "Book B",
            "status": "running",
            "createdAt": ts2,
            "updatedAt": ts2,
            "targetLanguage": "en",
            "claimedBy": "dev-b",
            "leaseExpiresAt": ts2 + 60_000
        }]
    })
    .to_string();
    let concurrent_remote_jobs = serde_json::json!({
        "updatedAt": ts2 + 10,
        "jobs": [{
            "id": "book_translation:book_c:ja",
            "kind": "book_translation",
            "bookId": "book_c",
            "bookTitle": "Book C",
            "status": "pending",
            "createdAt": ts2 + 10,
            "updatedAt": ts2 + 10,
            "targetLanguage": "ja"
        }]
    })
    .to_string();
    {
        let mut conn = db_b.0.lock().unwrap();
        crate::db::set_kv(&mut conn, DESKTOP_COMPUTE_JOBS_KEY, &b_local_jobs).unwrap();
    }
    {
        let mut cloud = transport.state.lock().unwrap();
        cloud.fail_next_jobs_saves = 2;
        cloud.inject_jobs_on_conflict = Some(concurrent_remote_jobs.into_bytes());
    }
    let b_merged_changed = sync_jobs_only(&transport, &db_b, "acct-jobs", "test", &guard)
        .await
        .expect("jobs_only should resolve 412 conflict within 3 retries");
    assert!(b_merged_changed);
    {
        let cloud = transport.state.lock().unwrap();
        let (_, raw) = cloud.sidecars.get(crate::cloud_paths::JOBS_ASSET).unwrap();
        let val: Value = serde_json::from_slice(raw).unwrap();
        let jobs = val["jobs"].as_array().unwrap();
        assert!(jobs.iter().any(|j| j["id"] == "book_translation:book_b:en"));
        assert!(jobs.iter().any(|j| j["id"] == "book_translation:book_c:ja"));
        let b_job = jobs
            .iter()
            .find(|j| j["id"] == "book_translation:book_b:en")
            .unwrap();
        assert_eq!(b_job["leaseExpiresAt"], ts2 + 60_000);
    }

    // 5. Updating local tasks does NOT force re-upload of unchanged book sidecars, and
    // newly uploaded book sidecars omit `tasks` (`None`).
    {
        let conn = db_a.0.lock().unwrap();
        let raw_meta: String = conn
            .query_row("SELECT data FROM books WHERE id = ?1", [book_id], |r| r.get(0))
            .unwrap();
        let mut meta: Value = serde_json::from_str(&raw_meta).unwrap();
        meta["progress"] = serde_json::json!({ "percent": 50 });
        conn.execute(
            "UPDATE books SET updated_at = ?1, data = ?2 WHERE id = ?3",
            params![(ts2 + 100) as i64, meta.to_string(), book_id],
        )
        .unwrap();
    }
    sync_book_sidecars_with_media(
        &transport,
        &db_a,
        "acct-jobs",
        "test",
        &guard,
        SidecarSyncOptions::default(),
    )
    .await
    .unwrap();
    {
        let cloud = transport.state.lock().unwrap();
        let (_, raw) = cloud.sidecars.get(&sidecar_asset).unwrap();
        let decoded = decode_book_sidecar_json(raw).unwrap();
        assert!(
            decoded.tasks.is_none(),
            "newly uploaded book sidecar must not duplicate tasks"
        );
    }
}

#[tokio::test]
async fn targeted_single_book_sync_only_touches_targets_and_preserves_full_baseline() {
    let (_dir, db) = test_db();
    insert_test_book(&db, "book_a", "Book A", 1000, None);
    insert_test_book(&db, "book_b", "Book B", 1000, None);

    let transport = MockTransport::new();
    let guard = || -> std::result::Result<(), String> { Ok(()) };

    // 1. Initial full sync uploads both book_a and book_b.
    sync_book_sidecars_with_media(
        &transport,
        &db,
        "acct-targeted",
        "test",
        &guard,
        SidecarSyncOptions::default(),
    )
    .await
    .unwrap();

    // Seed synthetic cursor/private/collections baseline fields to verify targeted sync preserves them.
    let baseline_key = sidecar_baseline_key("test", "acct-targeted");
    {
        let conn = db.0.lock().unwrap();
        let mut base = read_kv::<Baseline>(&conn, &baseline_key).unwrap().unwrap();
        base.cloud_cursor = Some("cursor-full-42".to_owned());
        base.collections_rev = Some("\"col-rev-7\"".to_owned());
        base.private_books.insert("book_private_untouched".to_owned());
        write_kv(&conn, &baseline_key, &base).unwrap();
    }

    // 2. Edit BOTH book_a and book_b locally, AND add a brand-new remote book_c on cloud.
    {
        let conn = db.0.lock().unwrap();
        for (id, title) in [("book_a", "Book A Updated"), ("book_b", "Book B Untargeted")] {
            let meta = serde_json::json!({
                "id": id,
                "title": title,
                "format": "txt",
                "totalChapters": 1,
                "addedAt": 1000u64,
                "lastReadAt": 2000u64
            })
            .to_string();
            conn.execute(
                "UPDATE books SET updated_at = 2000, data = ?1 WHERE id = ?2",
                params![meta, id],
            )
            .unwrap();
        }
    }
    {
        let sidecar_c = make_single_book_sidecar("book_c", "Book C Remote", 3000);
        let mut cloud = transport.state.lock().unwrap();
        cloud.sidecars.insert(
            book_sidecar_asset_name("book_c"),
            (
                "\"rev-c-1\"".to_owned(),
                encode_book_sidecar_json(&sidecar_c).unwrap(),
            ),
        );
        cloud.full_list_calls = 0;
        cloud.targeted_list_calls = 0;
        cloud.sidecar_fetch_calls.clear();
        cloud.sidecar_save_calls.clear();
    }

    // 3. Targeted sync ONLY for book_a.
    let targets: BTreeSet<String> = ["book_a".to_owned()].into_iter().collect();
    sync_book_sidecars_with_media(
        &transport,
        &db,
        "acct-targeted",
        "test",
        &guard,
        SidecarSyncOptions {
            target_book_ids: Some(targets),
            ..Default::default()
        },
    )
    .await
    .expect("targeted sync should succeed");

    let asset_a = book_sidecar_asset_name("book_a");
    let asset_b = book_sidecar_asset_name("book_b");
    let asset_c = book_sidecar_asset_name("book_c");
    {
        let cloud = transport.state.lock().unwrap();
        assert_eq!(cloud.full_list_calls, 0, "targeted sync must not run full scan");
        assert_eq!(cloud.targeted_list_calls, 1, "targeted sync must use targeted listing");
        assert!(cloud.sidecar_save_calls.contains(&asset_a));
        assert!(!cloud.sidecar_save_calls.contains(&asset_b), "book_b must not be uploaded");
        assert!(!cloud.sidecar_fetch_calls.contains(&asset_c), "book_c must not be fetched");
        // Remote book_b still has original title "Book B".
        let (_, raw_b) = cloud.sidecars.get(&asset_b).unwrap();
        let sidecar_b = decode_book_sidecar_json(raw_b).unwrap();
        let Some(Payload::Book { meta, .. }) = sidecar_b.entries["b:book_b"].data.as_ref()
        else {
            panic!("expected book_b");
        };
        assert!(meta.contains("Book B\""));
    }
    // Local DB still has book_b untouched and does NOT have book_c; full baseline preserved!
    {
        let conn = db.0.lock().unwrap();
        let count_c: i64 = conn
            .query_row("SELECT COUNT(*) FROM books WHERE id = 'book_c'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count_c, 0, "untargeted remote book_c must not be pulled");
        let base = read_kv::<Baseline>(&conn, &baseline_key).unwrap().unwrap();
        assert_eq!(base.cloud_cursor.as_deref(), Some("cursor-full-42"));
        assert_eq!(base.collections_rev.as_deref(), Some("\"col-rev-7\""));
        assert!(base.private_books.contains("book_private_untouched"));
        assert!(base.cloud_sidecars.contains_key(&asset_b));
    }
}

#[tokio::test]
async fn bidirectional_study_glossary_and_sharded_study_sync_across_devices() {
    let (_dir_a, db_a) = test_db();
    let (_dir_b, db_b) = test_db();
    let book_id = "book_study_glossary";
    let char_len = book_id.chars().count();
    let study_key_0 = format!("book_study_v1:{char_len}:{book_id}:source:0");
    let study_prefs_key = format!("book_study_v1:{char_len}:{book_id}:preferences");
    let glossary_key = format!("book_glossary_v1:{char_len}:{book_id}");
    let trans_key = format!("book_translation_v1:{char_len}:{book_id}:zh-CN:0");

    // Build > 16 KiB study payload to exercise `plip-study-v1-<hash32>-<hash16>.json.gz` sharding.
    let large_meaning = "详细释义与语法说明。".repeat(800);
    let study_a = serde_json::json!({
        "signature": "sig-ch0",
        "version": 2,
        "explanationLanguage": "Simplified Chinese",
        "updatedAt": 1000u64,
        "paragraphs": {
            "0": {
                "textHash": "h0",
                "difficultWords": [{ "term": "alpha", "meaning": large_meaning }],
                "keywords": [],
                "grammar": []
            }
        }
    })
    .to_string();
    let study_prefs = serde_json::json!({ "enabled": true, "updatedAt": 1000u64 }).to_string();
    let glossary_a = serde_json::json!({
        "updatedAt": 1000u64,
        "entries": [
            { "source": "Dharma", "target": "佛法" },
            { "source": "Sangha", "target": "僧伽" }
        ]
    })
    .to_string();
    let trans_a = serde_json::json!({
        "signature": "sig-ch0",
        "engine": "llm",
        "updatedAt": 1000u64,
        "paragraphs": { "0": "第一段译文" }
    })
    .to_string();
    insert_test_book(&db_a, book_id, "Study & Glossary Book", 1000, None);
    {
        let mut conn_a = db_a.0.lock().unwrap();
        crate::db::set_kv(&mut conn_a, &study_key_0, &study_a).unwrap();
        crate::db::set_kv(&mut conn_a, &study_prefs_key, &study_prefs).unwrap();
        crate::db::set_kv(&mut conn_a, &glossary_key, &glossary_a).unwrap();
        crate::db::set_kv(&mut conn_a, &trans_key, &trans_a).unwrap();
    }

    let transport = MockTransport::new();
    let guard = || -> std::result::Result<(), String> { Ok(()) };

    // 1. Device A pushes book + externalized study shard + inline glossary + translation.
    sync_book_sidecars_with_media(
        &transport,
        &db_a,
        "acct-sg",
        "test",
        &guard,
        SidecarSyncOptions::default(),
    )
    .await
    .expect("Device A initial push");

    let sidecar_asset = book_sidecar_asset_name(book_id);
    let study_shard_asset = {
        let cloud = transport.state.lock().unwrap();
        let (_, raw) = cloud.sidecars.get(&sidecar_asset).unwrap();
        let sidecar = decode_book_sidecar_json(raw).unwrap();
        assert!(sidecar.study.is_empty(), "large study (>16 KiB) must be externalized");
        let shard_ref = sidecar
            .study_shards
            .get(book_id)
            .expect("study_shards pin present");
        let expected_prefix = format!("plip-study-v1-{}-", &digest(book_id.as_bytes())[..32]);
        assert!(shard_ref.asset.starts_with(&expected_prefix));
        assert!(shard_ref.asset.ends_with(".json.gz"));
        assert!(cloud.shards.contains_key(&shard_ref.asset));
        assert!(sidecar.glossary.is_some());
        shard_ref.asset.clone()
    };

    // 2. Device B pulls everything cleanly.
    sync_book_sidecars_with_media(
        &transport,
        &db_b,
        "acct-sg",
        "test",
        &guard,
        SidecarSyncOptions::default(),
    )
    .await
    .expect("Device B pull");
    {
        let conn_b = db_b.0.lock().unwrap();
        let got_study: String = conn_b
            .query_row("SELECT value FROM kv WHERE key = ?1", [&study_key_0], |r| r.get(0))
            .expect("Device B hydrated sharded study");
        assert!(got_study.contains("alpha"));
        let got_glossary: String = conn_b
            .query_row("SELECT value FROM kv WHERE key = ?1", [&glossary_key], |r| r.get(0))
            .expect("Device B pulled glossary");
        assert!(got_glossary.contains("Dharma"));
    }

    // 3. Concurrent edits on A & B (different paragraphs in study & translations + different glossary terms).
    {
        let mut conn_a = db_a.0.lock().unwrap();
        let study_a2 = serde_json::json!({
            "signature": "sig-ch0",
            "version": 2,
            "explanationLanguage": "Simplified Chinese",
            "updatedAt": 2000u64,
            "paragraphs": {
                "0": {
                    "textHash": "h0",
                    "difficultWords": [{ "term": "alpha", "meaning": large_meaning }],
                    "keywords": [],
                    "grammar": []
                },
                "2": {
                    "textHash": "h2",
                    "difficultWords": [],
                    "keywords": [{ "term": "gamma", "explanation": "from A" }],
                    "grammar": []
                }
            }
        })
        .to_string();
        let glossary_a2 = serde_json::json!({
            "updatedAt": 2000u64,
            "entries": [
                { "source": "Dharma", "target": "佛法" },
                { "source": "Sangha", "target": "僧伽" },
                { "source": "Karma", "target": "业力" }
            ]
        })
        .to_string();
        crate::db::set_kv(&mut conn_a, &study_key_0, &study_a2).unwrap();
        crate::db::set_kv(&mut conn_a, &glossary_key, &glossary_a2).unwrap();
    }
    {
        let mut conn_b = db_b.0.lock().unwrap();
        let study_b2 = serde_json::json!({
            "signature": "sig-ch0",
            "version": 2,
            "explanationLanguage": "Simplified Chinese",
            "updatedAt": 2500u64,
            "paragraphs": {
                "0": {
                    "textHash": "h0",
                    "difficultWords": [{ "term": "alpha", "meaning": large_meaning }],
                    "keywords": [],
                    "grammar": []
                },
                "1": {
                    "textHash": "h1",
                    "difficultWords": [],
                    "keywords": [{ "term": "beta", "explanation": "from B" }],
                    "grammar": []
                }
            }
        })
        .to_string();
        let glossary_b2 = serde_json::json!({
            "updatedAt": 2500u64,
            "entries": [
                { "source": "dharma", "target": "正法" },
                { "source": "Bodhi", "target": "菩提" }
            ]
        })
        .to_string();
        let trans_b2 = serde_json::json!({
            "signature": "sig-ch0",
            "engine": "llm",
            "updatedAt": 2500u64,
            "paragraphs": { "0": "第一段译文", "1": "移动端第二段译文" }
        })
        .to_string();
        crate::db::set_kv(&mut conn_b, &study_key_0, &study_b2).unwrap();
        crate::db::set_kv(&mut conn_b, &glossary_key, &glossary_b2).unwrap();
        crate::db::set_kv(&mut conn_b, &trans_key, &trans_b2).unwrap();
    }

    // Sync A, then B (merges both), then A pulls merged result.
    sync_book_sidecars_with_media(&transport, &db_a, "acct-sg", "test", &guard, SidecarSyncOptions::default())
        .await
        .unwrap();
    sync_book_sidecars_with_media(&transport, &db_b, "acct-sg", "test", &guard, SidecarSyncOptions::default())
        .await
        .unwrap();
    sync_book_sidecars_with_media(&transport, &db_a, "acct-sg", "test", &guard, SidecarSyncOptions::default())
        .await
        .unwrap();

    for db in [&db_a, &db_b] {
        let conn = db.0.lock().unwrap();
        let s: Value = serde_json::from_str(
            &conn
                .query_row("SELECT value FROM kv WHERE key = ?1", [&study_key_0], |r| r.get::<_, String>(0))
                .unwrap(),
        )
        .unwrap();
        assert!(s["paragraphs"].get("0").is_some());
        assert!(s["paragraphs"].get("1").is_some());
        assert!(s["paragraphs"].get("2").is_some());

        let g: Value = serde_json::from_str(
            &conn
                .query_row("SELECT value FROM kv WHERE key = ?1", [&glossary_key], |r| r.get::<_, String>(0))
                .unwrap(),
        )
        .unwrap();
        let sources: BTreeSet<String> = g["entries"]
            .as_array()
            .unwrap()
            .iter()
            .map(|e| e["source"].as_str().unwrap().to_lowercase())
            .collect();
        assert!(sources.contains("dharma"));
        assert!(sources.contains("sangha"));
        assert!(sources.contains("karma"));
        assert!(sources.contains("bodhi"));

        let t: Value = serde_json::from_str(
            &conn
                .query_row("SELECT value FROM kv WHERE key = ?1", [&trans_key], |r| r.get::<_, String>(0))
                .unwrap(),
        )
        .unwrap();
        assert_eq!(t["paragraphs"]["1"], "移动端第二段译文");
    }

    // 4. Delete book on Device A -> sidecar tombstones book & clears study_shards,
    //    reusable content-addressed study shards are retained safely during sync,
    //    and Device B drops kv rows cleanly.
    {
        let mut conn_a = db_a.0.lock().unwrap();
        let tx = conn_a.transaction().unwrap();
        crate::db::delete_book(&tx, book_id).unwrap();
        tx.commit().unwrap();
    }
    sync_book_sidecars_with_media(&transport, &db_a, "acct-sg", "test", &guard, SidecarSyncOptions::default())
        .await
        .unwrap();
    {
        let cloud = transport.state.lock().unwrap();
        let (_, raw) = cloud.sidecars.get(&sidecar_asset).unwrap();
        let tomb_sidecar = decode_book_sidecar_json(raw).unwrap();
        assert!(
            tomb_sidecar.study_shards.is_empty(),
            "tombstoned sidecar must no longer reference study shards"
        );
        assert!(
            cloud.shards.contains_key(&study_shard_asset),
            "reusable content-addressed study shard must not be eagerly deleted during sync"
        );
    }
    sync_book_sidecars_with_media(&transport, &db_b, "acct-sg", "test", &guard, SidecarSyncOptions::default())
        .await
        .unwrap();
    {
        let conn_b = db_b.0.lock().unwrap();
        for key in [&study_key_0, &study_prefs_key, &glossary_key, &trans_key] {
            let exists: Option<String> = conn_b
                .query_row("SELECT value FROM kv WHERE key = ?1", [key], |r| r.get(0))
                .optional()
                .unwrap();
            assert!(exists.is_none(), "deleted book kv {key} must be removed on Device B");
        }
    }
}

#[tokio::test]
async fn late_post_commit_cleanup_preserves_republished_content_addressed_shards() {
    /// Transport wrapper that simulates the exact TOCTOU window where Device A's
    /// `fetch_book_sidecar_with_rev` observes Device A's own committed sidecar
    /// (stale rev/bytes) right before Device B finishes republishing the same
    /// content-addressed shard on the backing `MockTransport`.
    struct StaleLiveReadTransport {
        inner: MockTransport,
        stale_sidecar: Vec<u8>,
        stale_rev: String,
    }

    impl Transport for StaleLiveReadTransport {
        async fn list_cloud_inventory_delta(
            &self,
            target: &SyncTarget<'_>,
            cursor: Option<&str>,
        ) -> std::result::Result<CloudInventoryDelta, String> {
            self.inner.list_cloud_inventory_delta(target, cursor).await
        }

        fn fetch_book_sidecar_with_rev(
            &self,
            _target: &SyncTarget<'_>,
            _asset_name: &str,
        ) -> impl Future<Output = std::result::Result<Option<(Vec<u8>, Option<String>)>, String>>
            + Send
        {
            let bytes = self.stale_sidecar.clone();
            let rev = self.stale_rev.clone();
            async move { Ok(Some((bytes, Some(rev)))) }
        }

        async fn delete_shard(
            &self,
            target: &SyncTarget<'_>,
            asset_name: &str,
        ) -> std::result::Result<(), String> {
            self.inner.delete_shard(target, asset_name).await
        }
    }

    let book_id = "book_late_cleanup_toctou";
    let hash_sample = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    assert!(is_reusable_content_addressed_shard(
        &versioned_book_shard_asset_name(book_id, hash_sample)
    ));
    assert!(is_reusable_content_addressed_shard(
        &versioned_translation_shard_asset_name(book_id, hash_sample)
    ));
    assert!(is_reusable_content_addressed_shard(
        &versioned_study_shard_asset_name(book_id, hash_sample)
    ));
    assert!(is_reusable_content_addressed_shard(
        &versioned_pdf_shard_asset_name(book_id, hash_sample)
    ));
    assert!(is_reusable_content_addressed_shard(
        &versioned_original_asset_name(book_id, "txt", hash_sample)
    ));
    assert!(!is_reusable_content_addressed_shard(&page_pack_asset_name(book_id)));
    assert!(!is_reusable_content_addressed_shard(&book_shard_asset_name(book_id)));

    let (_dir_a, db_a) = test_db();
    let (_dir_b, db_b) = test_db();
    let (_dir_c, db_c) = test_db();
    let (_dir_c2, db_c2) = test_db();
    let transport = MockTransport::new();
    let guard = || -> std::result::Result<(), String> { Ok(()) };

    let text_a = "a".repeat(41_000);
    let text_b = "b".repeat(41_000);
    let sidecar_asset = book_sidecar_asset_name(book_id);

    // 1. Device A syncs chapter content `a` -> writes versioned shard_a.
    insert_test_book(&db_a, book_id, "Late Cleanup Book", 1000, Some(&text_a));
    sync_book_sidecars_with_media(
        &transport,
        &db_a,
        "acct-late-cleanup",
        "test",
        &guard,
        SidecarSyncOptions::default(),
    )
    .await
    .expect("Device A initial sync of `a`");

    let shard_a = {
        let cloud = transport.state.lock().unwrap();
        let (_, raw) = cloud.sidecars.get(&sidecar_asset).unwrap();
        let sc = decode_book_sidecar_json(raw).unwrap();
        let Some(Payload::Book { chapters_asset: Some(asset), .. }) =
            sc.entries.get(&format!("b:{book_id}")).and_then(|e| e.data.as_ref())
        else {
            panic!("expected externalized chapter shard for `a`");
        };
        assert!(cloud.shards.contains_key(asset));
        asset.clone()
    };

    // 2. Device A updates content to `b` and commits sidecar_b (rev_b).
    {
        let conn = db_a.0.lock().unwrap();
        let ch_b = serde_json::json!({
            "id": format!("{book_id}:0"),
            "bookId": book_id,
            "index": 0,
            "title": "Ch 1",
            "blocks": [{ "id": "b0", "type": "paragraph", "text": text_b }]
        })
        .to_string();
        conn.execute(
            "UPDATE chapters SET data = ?1 WHERE id = ?2",
            params![ch_b, format!("{book_id}:0")],
        )
        .unwrap();
        conn.execute(
            "UPDATE books SET updated_at = 2000, data = ?1 WHERE id = ?2",
            params![test_book_meta(book_id, "Late Cleanup Book B", 2000), book_id],
        )
        .unwrap();
    }
    sync_book_sidecars_with_media(
        &transport,
        &db_a,
        "acct-late-cleanup",
        "test",
        &guard,
        SidecarSyncOptions::default(),
    )
    .await
    .expect("Device A update to `b`");

    let (rev_b, bytes_b, sidecar_b) = {
        let cloud = transport.state.lock().unwrap();
        let (rev, bytes) = cloud.sidecars.get(&sidecar_asset).unwrap().clone();
        let sc = decode_book_sidecar_json(&bytes).unwrap();
        assert!(
            cloud.shards.contains_key(&shard_a),
            "Device A's sync must keep reusable shard_a intact"
        );
        (rev, bytes, sc)
    };

    // 3. Device B pulls `b`, reverts chapter content back to `a`, and commits (reusing shard_a).
    sync_book_sidecars_with_media(
        &transport,
        &db_b,
        "acct-late-cleanup",
        "test",
        &guard,
        SidecarSyncOptions::default(),
    )
    .await
    .expect("Device B pull `b`");
    {
        let conn = db_b.0.lock().unwrap();
        let ch_a = serde_json::json!({
            "id": format!("{book_id}:0"),
            "bookId": book_id,
            "index": 0,
            "title": "Ch 1",
            "blocks": [{ "id": "b0", "type": "paragraph", "text": text_a }]
        })
        .to_string();
        conn.execute(
            "UPDATE chapters SET data = ?1 WHERE id = ?2",
            params![ch_a, format!("{book_id}:0")],
        )
        .unwrap();
        conn.execute(
            "UPDATE books SET updated_at = 3000, data = ?1 WHERE id = ?2",
            params![test_book_meta(book_id, "Late Cleanup Book A2", 3000), book_id],
        )
        .unwrap();
    }
    sync_book_sidecars_with_media(
        &transport,
        &db_b,
        "acct-late-cleanup",
        "test",
        &guard,
        SidecarSyncOptions::default(),
    )
    .await
    .expect("Device B revert back to `a`");

    // 4. Simulate Device A's delayed post-commit cleanup firing AFTER Device B's republish
    //    even when `fetch_book_sidecar_with_rev` returned Device A's stale `sidecar_b`/`rev_b`.
    let stale_transport = StaleLiveReadTransport {
        inner: transport.clone(),
        stale_sidecar: bytes_b,
        stale_rev: rev_b.clone(),
    };
    let target = SyncTarget { account: "acct-late-cleanup" };
    let candidates: BTreeSet<String> = [shard_a.clone()].into_iter().collect();
    let mut uploaded = HashMap::new();
    let mut inv: BTreeSet<String> = [shard_a.clone()].into_iter().collect();
    cleanup_obsolete_shards_verified(
        &stale_transport,
        &target,
        "test",
        &sidecar_asset,
        &sidecar_b,
        Some(&rev_b),
        &candidates,
        &mut uploaded,
        &mut inv,
    )
    .await;

    assert!(
        transport.state.lock().unwrap().shards.contains_key(&shard_a),
        "late post-commit cleanup must leave Device B's republished shard_a intact"
    );
    assert!(inv.contains(&shard_a));

    // 5. Fresh Device C syncs from an empty library and reads content `a` cleanly.
    sync_book_sidecars_with_media(
        &transport,
        &db_c,
        "acct-late-cleanup",
        "test",
        &guard,
        SidecarSyncOptions::default(),
    )
    .await
    .expect("Device C sync after late cleanup");
    {
        let conn = db_c.0.lock().unwrap();
        let ch_json: String = conn
            .query_row(
                "SELECT data FROM chapters WHERE id = ?1",
                [format!("{book_id}:0")],
                |r| r.get(0),
            )
            .unwrap();
        let ch_val: Value = serde_json::from_str(&ch_json).unwrap();
        assert_eq!(ch_val["blocks"][0]["text"].as_str(), Some(text_a.as_str()));
    }

    // 6. Scenario B (delete -> republish): Device A deletes the book, Device B republishes
    //    identical content `a`, and delayed post-commit cleanup for Device A's tombstone
    //    leaves `shard_a` intact so fresh Device C2 still downloads and reads `a`.
    sync_book_sidecars_with_media(
        &transport,
        &db_a,
        "acct-late-cleanup",
        "test",
        &guard,
        SidecarSyncOptions::default(),
    )
    .await
    .unwrap();
    {
        let mut conn = db_a.0.lock().unwrap();
        let tx = conn.transaction().unwrap();
        crate::db::delete_book(&tx, book_id).unwrap();
        tx.commit().unwrap();
    }
    sync_book_sidecars_with_media(
        &transport,
        &db_a,
        "acct-late-cleanup",
        "test",
        &guard,
        SidecarSyncOptions::default(),
    )
    .await
    .expect("Device A tombstone sync");
    let (tomb_rev, tomb_bytes, tomb_sidecar) = {
        let cloud = transport.state.lock().unwrap();
        let (rev, bytes) = cloud.sidecars.get(&sidecar_asset).unwrap().clone();
        let sc = decode_book_sidecar_json(&bytes).unwrap();
        (rev, bytes, sc)
    };

    // Device B republishes the same book ID with content `a` (reusing `shard_a`).
    let (_dir_b2, db_b2) = test_db();
    insert_test_book(&db_b2, book_id, "Republished Book A", now() as i64 + 10_000, Some(&text_a));
    sync_book_sidecars_with_media(
        &transport,
        &db_b2,
        "acct-late-cleanup",
        "test",
        &guard,
        SidecarSyncOptions::default(),
    )
    .await
    .expect("Device B republish after delete");

    let stale_tomb_transport = StaleLiveReadTransport {
        inner: transport.clone(),
        stale_sidecar: tomb_bytes,
        stale_rev: tomb_rev.clone(),
    };
    cleanup_obsolete_shards_verified(
        &stale_tomb_transport,
        &target,
        "test",
        &sidecar_asset,
        &tomb_sidecar,
        Some(&tomb_rev),
        &candidates,
        &mut uploaded,
        &mut inv,
    )
    .await;

    assert!(
        transport.state.lock().unwrap().shards.contains_key(&shard_a),
        "late tombstone cleanup must leave republished shard_a intact"
    );
    sync_book_sidecars_with_media(
        &transport,
        &db_c2,
        "acct-late-cleanup",
        "test",
        &guard,
        SidecarSyncOptions::default(),
    )
    .await
    .expect("Device C2 sync after delete->republish");
    {
        let conn = db_c2.0.lock().unwrap();
        let ch_json: String = conn
            .query_row(
                "SELECT data FROM chapters WHERE id = ?1",
                [format!("{book_id}:0")],
                |r| r.get(0),
            )
            .unwrap();
        let ch_val: Value = serde_json::from_str(&ch_json).unwrap();
        assert_eq!(ch_val["blocks"][0]["text"].as_str(), Some(text_a.as_str()));
    }
}

#[tokio::test]
async fn original_txt_update_conflict_preserves_old_versioned_and_legacy_original() {
    let (dir_a, db_a) = test_db();
    let (dir_c, db_c) = test_db();
    let (dir_d, db_d) = test_db();
    let archives_a = dir_a.path().join("Archives");
    let archives_c = dir_c.path().join("Archives");
    let archives_d = dir_d.path().join("Archives");
    let orig_a = dir_a.path().join("Originals");
    let orig_c = dir_c.path().join("Originals");
    let orig_d = dir_d.path().join("Originals");
    std::fs::create_dir_all(&orig_a).unwrap();

    let book_id = "book_orig_txt_conflict";
    let bytes_a = b"Original TXT body version A - preserved on conflict.".to_vec();
    let bytes_b = b"Original TXT body version B - updated content with different length and hash!".to_vec();
    let hash_a = digest(&bytes_a);
    let hash_b = digest(&bytes_b);
    let expected_asset_a = versioned_original_asset_name(book_id, "txt", &hash_a);
    let expected_asset_b = versioned_original_asset_name(book_id, "txt", &hash_b);
    assert_ne!(expected_asset_a, expected_asset_b);

    insert_test_book(&db_a, book_id, "TXT Original v1", 1000, Some("parsed v1"));
    std::fs::write(orig_a.join(format!("{book_id}.txt")), &bytes_a).unwrap();

    let transport = MockTransport::new();
    let guard = || -> std::result::Result<(), String> { Ok(()) };

    // 1. Initial sync uploads versioned TXT original A and pins it in meta.
    sync_book_sidecars_with_media(
        &transport,
        &db_a,
        "acct-orig-txt",
        "test",
        &guard,
        SidecarSyncOptions {
            archives_dir: Some(&archives_a),
            ..Default::default()
        },
    )
    .await
    .expect("initial TXT original sync");

    let sidecar_asset = book_sidecar_asset_name(book_id);
    {
        let cloud = transport.state.lock().unwrap();
        assert_eq!(cloud.shards.get(&expected_asset_a), Some(&bytes_a));
        assert!(
            !cloud.shards.contains_key(&original_asset_name(book_id, "txt")),
            "new uploads must use versioned original path instead of fixed legacy path"
        );
        let (_, raw) = cloud.sidecars.get(&sidecar_asset).unwrap();
        let sc = decode_book_sidecar_json(raw).unwrap();
        let Some(Payload::Book { meta, .. }) =
            sc.entries.get(&format!("b:{book_id}")).and_then(|e| e.data.as_ref())
        else {
            panic!("expected book entry");
        };
        let meta_val: Value = serde_json::from_str(meta).unwrap();
        assert_eq!(meta_val["originalAsset"].as_str(), Some(expected_asset_a.as_str()));
        assert_eq!(meta_val["originalHash"].as_str(), Some(hash_a.as_str()));
    }

    // 2. Replace local TXT original with version B + update metadata, while sidecar
    //    commit fails with CONFLICT (HTTP 412).
    std::fs::write(orig_a.join(format!("{book_id}.txt")), &bytes_b).unwrap();
    {
        let conn = db_a.0.lock().unwrap();
        conn.execute(
            "UPDATE books SET updated_at = 2000, data = ?1 WHERE id = ?2",
            params![test_book_meta(book_id, "TXT Original v2", 2000), book_id],
        )
        .unwrap();
    }
    transport.state.lock().unwrap().fail_next_sidecar_saves = 4;

    let err = sync_book_sidecars_with_media(
        &transport,
        &db_a,
        "acct-orig-txt",
        "test",
        &guard,
        SidecarSyncOptions {
            archives_dir: Some(&archives_a),
            ..Default::default()
        },
    )
    .await
    .expect_err("sidecar commit must fail with CONFLICT");
    assert_eq!(err, CONFLICT);

    // Old versioned original A must remain untouched on cloud; new bytes live at versioned path B.
    {
        let cloud = transport.state.lock().unwrap();
        assert_eq!(cloud.shards.get(&expected_asset_a), Some(&bytes_a));
        assert_eq!(cloud.shards.get(&expected_asset_b), Some(&bytes_b));
    }

    // 3. Fresh Device C syncs after the conflict -> downloads old original A with matching digest.
    sync_book_sidecars_with_media(
        &transport,
        &db_c,
        "acct-orig-txt",
        "test",
        &guard,
        SidecarSyncOptions {
            archives_dir: Some(&archives_c),
            ..Default::default()
        },
    )
    .await
    .expect("fresh Device C sync after conflict");
    let got_c = std::fs::read(orig_c.join(format!("{book_id}.txt")))
        .expect("Device C must download intact original A");
    assert_eq!(got_c, bytes_a);
    assert_eq!(digest(&got_c), hash_a);

    // 4. Conflicts clear: Device A commits version B -> fresh Device D downloads B with matching digest.
    sync_book_sidecars_with_media(
        &transport,
        &db_a,
        "acct-orig-txt",
        "test",
        &guard,
        SidecarSyncOptions {
            archives_dir: Some(&archives_a),
            ..Default::default()
        },
    )
    .await
    .expect("Device A retry commit should succeed");
    sync_book_sidecars_with_media(
        &transport,
        &db_d,
        "acct-orig-txt",
        "test",
        &guard,
        SidecarSyncOptions {
            archives_dir: Some(&archives_d),
            ..Default::default()
        },
    )
    .await
    .expect("fresh Device D sync after commit");
    let got_d = std::fs::read(orig_d.join(format!("{book_id}.txt")))
        .expect("Device D must download new original B");
    assert_eq!(got_d, bytes_b);
    assert_eq!(digest(&got_d), hash_b);

    // 5. Backward compatibility: legacy unversioned `plip-file-v2-<bookHash32>.txt` is still
    //    downloadable on a fresh device, and updating it under conflict never overwrites it.
    let legacy_book_id = "book_orig_txt_legacy";
    let legacy_asset = original_asset_name(legacy_book_id, "txt");
    let legacy_transport = MockTransport::new();
    {
        let mut meta_val: Value =
            serde_json::from_str(&test_book_meta(legacy_book_id, "Legacy TXT", 1000)).unwrap();
        meta_val["originalAsset"] = Value::String(legacy_asset.clone());
        meta_val["originalHash"] = Value::String(hash_a.clone());
        let mut state = BookState::default();
        state.entries.insert(
            format!("b:{legacy_book_id}"),
            Entry {
                book: legacy_book_id.to_owned(),
                revision: 1000,
                data: Some(Payload::Book {
                    updated: 1000,
                    meta: meta_val.to_string(),
                    chapters: Vec::new(),
                    chapters_asset: None,
                    chapters_hash: None,
                    pdf_asset: None,
                    pdf_hash: None,
                    pages_asset: None,
                    pages_hash: None,
                }),
                archive: None,
            },
        );
        let sc = BookSidecar::from_state(legacy_book_id, &state);
        let mut cloud = legacy_transport.state.lock().unwrap();
        cloud.sidecars.insert(
            book_sidecar_asset_name(legacy_book_id),
            ("\"rev-leg-1\"".to_owned(), encode_book_sidecar_json(&sc).unwrap()),
        );
        cloud.shards.insert(legacy_asset.clone(), bytes_a.clone());
    }
    let (dir_leg, db_leg) = test_db();
    let archives_leg = dir_leg.path().join("Archives");
    let orig_leg = dir_leg.path().join("Originals");
    sync_book_sidecars_with_media(
        &legacy_transport,
        &db_leg,
        "acct-orig-txt-legacy",
        "test",
        &guard,
        SidecarSyncOptions {
            archives_dir: Some(&archives_leg),
            ..Default::default()
        },
    )
    .await
    .expect("legacy unversioned TXT download should succeed");
    let got_leg = std::fs::read(orig_leg.join(format!("{legacy_book_id}.txt")))
        .expect("legacy unversioned TXT must be downloaded");
    assert_eq!(got_leg, bytes_a);
    assert_eq!(digest(&got_leg), hash_a);

    // Replacing the legacy original under conflict writes to the new versioned path and
    // leaves the legacy unversioned file untouched.
    std::fs::write(orig_leg.join(format!("{legacy_book_id}.txt")), &bytes_b).unwrap();
    legacy_transport.state.lock().unwrap().fail_next_sidecar_saves = 4;
    let leg_err = sync_book_sidecars_with_media(
        &legacy_transport,
        &db_leg,
        "acct-orig-txt-legacy",
        "test",
        &guard,
        SidecarSyncOptions {
            archives_dir: Some(&archives_leg),
            ..Default::default()
        },
    )
    .await
    .expect_err("legacy upgrade conflict must return CONFLICT");
    assert_eq!(leg_err, CONFLICT);
    assert_eq!(
        legacy_transport.state.lock().unwrap().shards.get(&legacy_asset),
        Some(&bytes_a),
        "legacy original path must never be overwritten on update"
    );
}

#[tokio::test]
async fn original_pdf_update_conflict_preserves_old_versioned_and_legacy_pdf() {
    let (dir_a, db_a) = test_db();
    let (dir_c, db_c) = test_db();
    let (dir_d, db_d) = test_db();
    let orig_a = dir_a.path().join("Originals");
    let orig_c = dir_c.path().join("Originals");
    let orig_d = dir_d.path().join("Originals");
    std::fs::create_dir_all(&orig_a).unwrap();

    let book_id = "book_orig_pdf_conflict";
    let pdf_a = b"%PDF-1.4\n% version A payload\n%%EOF\n".to_vec();
    let pdf_b = b"%PDF-1.4\n% version B updated payload with more bytes\n%%EOF\n".to_vec();
    let hash_a = digest(&pdf_a);
    let hash_b = digest(&pdf_b);
    let expected_asset_a = versioned_pdf_shard_asset_name(book_id, &hash_a);
    let expected_asset_b = versioned_pdf_shard_asset_name(book_id, &hash_b);
    assert_ne!(expected_asset_a, expected_asset_b);

    let pdf_meta = |title: &str, updated: u64| {
        serde_json::json!({
            "id": book_id,
            "title": title,
            "format": "pdf",
            "totalChapters": 0,
            "addedAt": updated,
            "lastReadAt": updated
        })
        .to_string()
    };
    {
        let conn = db_a.0.lock().unwrap();
        conn.execute(
            "INSERT INTO books (id, updated_at, data) VALUES (?1, ?2, ?3)",
            params![book_id, 1000i64, pdf_meta("PDF Book v1", 1000)],
        )
        .unwrap();
    }
    crate::db::write_original_pdf_file(&orig_a, book_id, &pdf_a).unwrap();

    let transport = MockTransport::new();
    let guard = || -> std::result::Result<(), String> { Ok(()) };

    // 1. Initial sync uploads versioned PDF A and pins `pdf_asset` + `pdf_hash`.
    sync_book_sidecars_with_media(
        &transport,
        &db_a,
        "acct-orig-pdf",
        "test",
        &guard,
        SidecarSyncOptions::default(),
    )
    .await
    .expect("initial PDF sync");

    let sidecar_asset = book_sidecar_asset_name(book_id);
    {
        let cloud = transport.state.lock().unwrap();
        assert_eq!(cloud.shards.get(&expected_asset_a), Some(&pdf_a));
        assert!(
            !cloud.shards.contains_key(&pdf_shard_asset_name(book_id)),
            "new PDF uploads must use versioned path instead of fixed legacy path"
        );
        let (_, raw) = cloud.sidecars.get(&sidecar_asset).unwrap();
        let sc = decode_book_sidecar_json(raw).unwrap();
        let Some(Payload::Book { pdf_asset, pdf_hash, .. }) =
            sc.entries.get(&format!("b:{book_id}")).and_then(|e| e.data.as_ref())
        else {
            panic!("expected PDF book entry");
        };
        assert_eq!(pdf_asset.as_deref(), Some(expected_asset_a.as_str()));
        assert_eq!(pdf_hash.as_deref(), Some(hash_a.as_str()));
    }

    // Verify idle repeat sync fast-skips cleanly when versioned PDF is unchanged.
    {
        let mut cloud = transport.state.lock().unwrap();
        cloud.sidecar_fetch_calls.clear();
        cloud.sidecar_save_calls.clear();
    }
    let idle_changed = sync_book_sidecars_with_media(
        &transport,
        &db_a,
        "acct-orig-pdf",
        "test",
        &guard,
        SidecarSyncOptions::default(),
    )
    .await
    .expect("idle repeat PDF sync");
    assert!(!idle_changed);
    {
        let cloud = transport.state.lock().unwrap();
        assert!(
            !cloud.sidecar_fetch_calls.contains(&sidecar_asset),
            "unchanged versioned PDF must fast-skip sidecar fetch"
        );
        assert!(cloud.sidecar_save_calls.is_empty());
    }

    // 2. Replace local PDF with version B + update metadata while sidecar commit conflicts.
    crate::db::write_original_pdf_file(&orig_a, book_id, &pdf_b).unwrap();
    {
        let conn = db_a.0.lock().unwrap();
        conn.execute(
            "UPDATE books SET updated_at = 2000, data = ?1 WHERE id = ?2",
            params![pdf_meta("PDF Book v2", 2000), book_id],
        )
        .unwrap();
    }
    transport.state.lock().unwrap().fail_next_sidecar_saves = 4;

    let err = sync_book_sidecars_with_media(
        &transport,
        &db_a,
        "acct-orig-pdf",
        "test",
        &guard,
        SidecarSyncOptions::default(),
    )
    .await
    .expect_err("PDF sidecar commit must fail with CONFLICT");
    assert_eq!(err, CONFLICT);

    {
        let cloud = transport.state.lock().unwrap();
        assert_eq!(cloud.shards.get(&expected_asset_a), Some(&pdf_a));
        assert_eq!(cloud.shards.get(&expected_asset_b), Some(&pdf_b));
    }

    // 3. Fresh Device C syncs after conflict -> downloads intact old PDF A with matching digest.
    sync_book_sidecars_with_media(
        &transport,
        &db_c,
        "acct-orig-pdf",
        "test",
        &guard,
        SidecarSyncOptions::default(),
    )
    .await
    .expect("fresh Device C PDF sync after conflict");
    let got_c = crate::db::read_original_pdf_file(&orig_c, book_id)
        .unwrap()
        .expect("Device C must download intact PDF A");
    assert_eq!(got_c, pdf_a);
    assert_eq!(digest(&got_c), hash_a);

    // 4. Conflicts clear: Device A commits version B -> fresh Device D downloads PDF B with matching digest.
    sync_book_sidecars_with_media(
        &transport,
        &db_a,
        "acct-orig-pdf",
        "test",
        &guard,
        SidecarSyncOptions::default(),
    )
    .await
    .expect("Device A PDF retry commit should succeed");
    sync_book_sidecars_with_media(
        &transport,
        &db_d,
        "acct-orig-pdf",
        "test",
        &guard,
        SidecarSyncOptions::default(),
    )
    .await
    .expect("fresh Device D PDF sync after commit");
    let got_d = crate::db::read_original_pdf_file(&orig_d, book_id)
        .unwrap()
        .expect("Device D must download new PDF B");
    assert_eq!(got_d, pdf_b);
    assert_eq!(digest(&got_d), hash_b);

    // 5. Backward compatibility: legacy unversioned `plip-pdf-v1-<bookHash32>.pdf` is still
    //    downloadable on a fresh device, and updating it under conflict never overwrites it.
    let legacy_book_id = "book_orig_pdf_legacy";
    let legacy_asset = pdf_shard_asset_name(legacy_book_id);
    let legacy_transport = MockTransport::new();
    {
        let meta = serde_json::json!({
            "id": legacy_book_id,
            "title": "Legacy PDF",
            "format": "pdf",
            "totalChapters": 0,
            "addedAt": 1000u64,
            "lastReadAt": 1000u64
        })
        .to_string();
        let mut state = BookState::default();
        state.entries.insert(
            format!("b:{legacy_book_id}"),
            Entry {
                book: legacy_book_id.to_owned(),
                revision: 1000,
                data: Some(Payload::Book {
                    updated: 1000,
                    meta,
                    chapters: Vec::new(),
                    chapters_asset: None,
                    chapters_hash: None,
                    pdf_asset: Some(legacy_asset.clone()),
                    pdf_hash: Some(hash_a.clone()),
                    pages_asset: None,
                    pages_hash: None,
                }),
                archive: None,
            },
        );
        let sc = BookSidecar::from_state(legacy_book_id, &state);
        let mut cloud = legacy_transport.state.lock().unwrap();
        cloud.sidecars.insert(
            book_sidecar_asset_name(legacy_book_id),
            ("\"rev-pdf-leg-1\"".to_owned(), encode_book_sidecar_json(&sc).unwrap()),
        );
        cloud.shards.insert(legacy_asset.clone(), pdf_a.clone());
    }
    let (dir_leg, db_leg) = test_db();
    let orig_leg = dir_leg.path().join("Originals");
    sync_book_sidecars_with_media(
        &legacy_transport,
        &db_leg,
        "acct-orig-pdf-legacy",
        "test",
        &guard,
        SidecarSyncOptions::default(),
    )
    .await
    .expect("legacy unversioned PDF download should succeed");
    let got_leg = crate::db::read_original_pdf_file(&orig_leg, legacy_book_id)
        .unwrap()
        .expect("legacy unversioned PDF must be downloaded");
    assert_eq!(got_leg, pdf_a);
    assert_eq!(digest(&got_leg), hash_a);

    // Replacing the legacy PDF on disk (even without editing book metadata!) must bust
    // fast-skip, upload to the new versioned path, and leave the legacy file untouched on conflict.
    crate::db::write_original_pdf_file(&orig_leg, legacy_book_id, &pdf_b).unwrap();
    legacy_transport.state.lock().unwrap().fail_next_sidecar_saves = 4;
    let leg_err = sync_book_sidecars_with_media(
        &legacy_transport,
        &db_leg,
        "acct-orig-pdf-legacy",
        "test",
        &guard,
        SidecarSyncOptions::default(),
    )
    .await
    .expect_err("legacy PDF upgrade conflict must return CONFLICT");
    assert_eq!(leg_err, CONFLICT);
    assert_eq!(
        legacy_transport.state.lock().unwrap().shards.get(&legacy_asset),
        Some(&pdf_a),
        "legacy PDF path must never be overwritten on update"
    );
}

#[test]
fn multi_pack_translation_keys_parse_and_packs_registry_merges_non_destructively() {
    let book_id = "book:multi_1";
    let len = book_id.chars().count();
    let legacy_key = format!("book_translation_v1:{len}:{book_id}:zh-CN:0");
    let pack_chapter_key = format!("book_translation_v1:{len}:{book_id}:pack:llm_gpt4o:zh-CN:0");
    let packs_key = format!("book_translation_v1:{len}:{book_id}:packs");
    let prefs_key = format!("book_translation_v1:{len}:{book_id}:preferences");

    assert_eq!(parse_translation_book_id(&legacy_key), Some(book_id));
    assert_eq!(parse_translation_book_id(&pack_chapter_key), Some(book_id));
    assert_eq!(parse_translation_book_id(&packs_key), Some(book_id));
    assert_eq!(parse_translation_book_id(&prefs_key), Some(book_id));

    // `:preferences` must still return None so standard revision resolution applies.
    assert_eq!(
        merge_chapter_translation_json(
            &prefs_key,
            r#"{"activePackByLanguage":{"zh-CN":"pack_a"}}"#,
            r#"{"activePackByLanguage":{"zh-CN":"pack_b"}}"#,
            true,
        ),
        None
    );

    let remote_packs = serde_json::json!({
        "pack_remote_only": {
            "packId": "pack_remote_only",
            "language": "zh-CN",
            "engine": "llm",
            "model": "gpt-4o",
            "createdAt": 1000u64,
            "updatedAt": 1500u64
        },
        "pack_remote_newer": {
            "packId": "pack_remote_newer",
            "language": "en",
            "engine": "llm",
            "model": "claude-remote",
            "createdAt": 1000u64,
            "updatedAt": 4000u64
        },
        "pack_local_newer": {
            "packId": "pack_local_newer",
            "language": "ja",
            "engine": "local",
            "glossaryCount": 2u64,
            "createdAt": 1000u64,
            "updatedAt": 2000u64
        },
        "pack_tie": {
            "packId": "pack_tie",
            "language": "zh-CN",
            "engine": "llm",
            "model": "remote-tie",
            "createdAt": 1000u64,
            "updatedAt": 3000u64
        }
    })
    .to_string();

    let local_packs = serde_json::json!({
        "pack_local_only": {
            "packId": "pack_local_only",
            "language": "fr",
            "engine": "llm",
            "model": "gemini",
            "createdAt": 1200u64,
            "updatedAt": 1800u64
        },
        "pack_remote_newer": {
            "packId": "pack_remote_newer",
            "language": "en",
            "engine": "llm",
            "model": "claude-local-old",
            "createdAt": 1000u64,
            "updatedAt": 2500u64
        },
        "pack_local_newer": {
            "packId": "pack_local_newer",
            "language": "ja",
            "engine": "local",
            "glossaryCount": 5u64,
            "createdAt": 1000u64,
            "updatedAt": 5000u64
        },
        "pack_tie": {
            "packId": "pack_tie",
            "language": "zh-CN",
            "engine": "llm",
            "model": "local-tie",
            "createdAt": 1000u64,
            "updatedAt": 3000u64
        }
    })
    .to_string();

    let merged_prefer_local: Value = serde_json::from_str(
        &merge_chapter_translation_json(&packs_key, &remote_packs, &local_packs, true)
            .expect("packs merge must return Some"),
    )
    .unwrap();
    let obj = merged_prefer_local.as_object().unwrap();
    assert_eq!(obj.len(), 5);
    assert_eq!(obj["pack_remote_only"]["model"], "gpt-4o");
    assert_eq!(obj["pack_local_only"]["model"], "gemini");
    assert_eq!(obj["pack_remote_newer"]["model"], "claude-remote");
    assert_eq!(obj["pack_local_newer"]["glossaryCount"], 5);
    assert_eq!(obj["pack_tie"]["model"], "local-tie");

    let merged_prefer_remote: Value = serde_json::from_str(
        &merge_chapter_translation_json(&packs_key, &remote_packs, &local_packs, false)
            .expect("packs merge must return Some"),
    )
    .unwrap();
    assert_eq!(merged_prefer_remote["pack_tie"]["model"], "remote-tie");
    assert_eq!(merged_prefer_remote["pack_local_newer"]["glossaryCount"], 5);
    assert_eq!(merged_prefer_remote["pack_remote_newer"]["model"], "claude-remote");

    // Named pack chapter key also merges paragraphs non-destructively.
    let pack_ch_remote = serde_json::json!({
        "signature": "sig-pack-1",
        "engine": "llm",
        "updatedAt": 2000u64,
        "paragraphs": { "0": "Remote P0" }
    })
    .to_string();
    let pack_ch_local = serde_json::json!({
        "signature": "sig-pack-1",
        "engine": "llm",
        "updatedAt": 2500u64,
        "paragraphs": { "1": "Local P1" }
    })
    .to_string();
    let merged_pack_ch: Value = serde_json::from_str(
        &merge_chapter_translation_json(&pack_chapter_key, &pack_ch_remote, &pack_ch_local, true)
            .expect("named pack chapter merge must return Some"),
    )
    .unwrap();
    assert_eq!(merged_pack_ch["paragraphs"]["0"], "Remote P0");
    assert_eq!(merged_pack_ch["paragraphs"]["1"], "Local P1");
}

#[tokio::test]
async fn durable_book_tombstone_prevents_resurrection_even_without_baseline_and_skips_shard_download() {
    let (_dir_a, db_a) = test_db();
    let (_dir_b, db_b) = test_db();
    let transport = MockTransport::default();
    let guard = || -> std::result::Result<(), String> { Ok(()) };

    // 1. Device A publishes a large book whose chapters externalize to a shard.
    let large_body = "Chapter body text for mobile delete test. ".repeat(1500);
    insert_test_book(&db_a, "book-del-1", "Delete Me", 1_000, Some(&large_body));
    sync_book_sidecars_with_media(
        &transport,
        &db_a,
        "acct-del",
        "test",
        &guard,
        SidecarSyncOptions::default(),
    )
    .await
    .expect("Device A upload");

    // 2. Device B pulls the book.
    sync_book_sidecars_with_media(
        &transport,
        &db_b,
        "acct-del",
        "test",
        &guard,
        SidecarSyncOptions::default(),
    )
    .await
    .expect("Device B pull");

    // 3. Simulate Device B deleting the book locally (writing durable tombstone)
    //    AND losing its sync baseline (e.g. reconnect / cleared baseline).
    let baseline_key = sidecar_baseline_key("test", "acct-del");
    {
        let mut conn = db_b.0.lock().unwrap();
        let tx = conn.transaction().unwrap();
        crate::db::delete_book(&tx, "book-del-1").unwrap();
        crate::db::record_deletion_tombstone(
            &tx,
            crate::db::DELETED_BOOKS_KV_KEY,
            "book-del-1",
            now().max(5_000),
            crate::db::MAX_BOOK_TOMBSTONES,
        )
        .unwrap();
        tx.execute("DELETE FROM kv WHERE key = ?1", [&baseline_key]).unwrap();
        tx.commit().unwrap();
    }

    transport.state.lock().unwrap().shard_fetch_calls.clear();

    // 4. Device B syncs: durable tombstone must win over remote live sidecar
    //    WITHOUT downloading the heavy chapter shard, and book must stay gone.
    sync_book_sidecars_with_media(
        &transport,
        &db_b,
        "acct-del",
        "test",
        &guard,
        SidecarSyncOptions::default(),
    )
    .await
    .expect("Device B delete sync");

    let fetched_shards = transport.state.lock().unwrap().shard_fetch_calls.clone();
    assert!(
        !fetched_shards.iter().any(|name| name.starts_with("plip-book-v1-")),
        "tombstoning a deleted book must not download heavy chapter shards: {fetched_shards:?}"
    );
    {
        let conn = db_b.0.lock().unwrap();
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM books WHERE id = 'book-del-1'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 0, "deleted book must not resurrect on Device B");
    }

    // 5. Device A syncs and removes the book cleanly.
    sync_book_sidecars_with_media(
        &transport,
        &db_a,
        "acct-del",
        "test",
        &guard,
        SidecarSyncOptions::default(),
    )
    .await
    .expect("Device A pull tombstone");
    {
        let conn = db_a.0.lock().unwrap();
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM books WHERE id = 'book-del-1'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 0, "Device A must delete tombstoned book");
    }
}

#[tokio::test]
async fn collection_deletion_tombstone_propagates_and_prevents_resurrection() {
    let (_dir_a, db_a) = test_db();
    let (_dir_b, db_b) = test_db();
    let transport = MockTransport::default();
    let guard = || -> std::result::Result<(), String> { Ok(()) };

    // 1. Device A creates a collection and syncs it to cloud.
    {
        let conn = db_a.0.lock().unwrap();
        conn.execute(
            "INSERT INTO collections (id, updated_at, data) VALUES (?1, ?2, ?3)",
            params!["col-1", 1000i64, r#"{"id":"col-1","title":"Sci-Fi","updatedAt":1000}"#],
        )
        .unwrap();
    }
    sync_book_sidecars_with_media(
        &transport,
        &db_a,
        "acct-col",
        "test",
        &guard,
        SidecarSyncOptions::default(),
    )
    .await
    .expect("Device A upload collection");

    // 2. Device B pulls the collection.
    sync_book_sidecars_with_media(
        &transport,
        &db_b,
        "acct-col",
        "test",
        &guard,
        SidecarSyncOptions::default(),
    )
    .await
    .expect("Device B pull collection");
    {
        let conn = db_b.0.lock().unwrap();
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM collections WHERE id = 'col-1'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 1);
    }

    // 3. Device B deletes the collection locally with a durable tombstone and syncs.
    {
        let mut conn = db_b.0.lock().unwrap();
        let tx = conn.transaction().unwrap();
        tx.execute("DELETE FROM collections WHERE id = 'col-1'", []).unwrap();
        crate::db::record_deletion_tombstone(
            &tx,
            crate::db::DELETED_COLLECTIONS_KV_KEY,
            "col-1",
            2000,
            crate::db::MAX_COLLECTION_TOMBSTONES,
        )
        .unwrap();
        tx.commit().unwrap();
    }
    sync_book_sidecars_with_media(
        &transport,
        &db_b,
        "acct-col",
        "test",
        &guard,
        SidecarSyncOptions::default(),
    )
    .await
    .expect("Device B sync collection delete");
    {
        let conn = db_b.0.lock().unwrap();
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM collections WHERE id = 'col-1'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 0, "deleted collection must not resurrect on Device B");
    }

    // 4. Device A (still holding stale col-1@1000) syncs and deletes col-1 cleanly.
    sync_book_sidecars_with_media(
        &transport,
        &db_a,
        "acct-col",
        "test",
        &guard,
        SidecarSyncOptions::default(),
    )
    .await
    .expect("Device A pull collection tombstone");
    {
        let conn = db_a.0.lock().unwrap();
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM collections WHERE id = 'col-1'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 0, "Device A must delete tombstoned collection");
    }
}
