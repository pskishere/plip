use super::*;

#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq)]
pub(super) struct SyncedCollections {
    version: u8,
    #[serde(default)]
    items: BTreeMap<String, SyncedCollection>,
    /// Deletion tombstones (`{ collectionId: deletedAtMs }`) stored in a
    /// separate optional top-level map so older clients keep deserializing
    /// `items` without errors while newer clients propagate deletions reliably.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    deleted: BTreeMap<String, u64>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub(super) struct SyncedCollection {
    revision: u64,
    data: String,
}

pub(super) type LocalCollectionsState =
    (BTreeMap<String, SyncedCollection>, BTreeMap<String, u64>);

pub(super) fn load_local_collections(
    conn: &Connection,
) -> std::result::Result<LocalCollectionsState, String> {
    let mut statement = conn
        .prepare("SELECT id, updated_at, data FROM collections")
        .map_err(database_error)?;
    let rows = statement
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, i64>(1)?,
                row.get::<_, String>(2)?,
            ))
        })
        .map_err(database_error)?;
    let mut items = BTreeMap::new();
    for row in rows {
        let (id, updated, data) = row.map_err(database_error)?;
        if id.is_empty() || data.is_empty() {
            continue;
        }
        items.insert(
            id,
            SyncedCollection {
                revision: updated.max(0) as u64,
                data,
            },
        );
    }
    let mut deleted = crate::db::load_deletion_tombstones(conn, crate::db::DELETED_COLLECTIONS_KV_KEY)
        .map_err(database_error)?;
    deleted.retain(|id, deleted_at| match items.get(id) {
        Some(live) => *deleted_at >= live.revision,
        None => true,
    });
    for id in deleted.keys() {
        items.remove(id);
    }
    Ok((items, deleted))
}

pub(super) fn apply_remote_collections(
    conn: &mut Connection,
    upsert: &[(String, SyncedCollection)],
    remove: &[String],
    merged_deleted: &BTreeMap<String, u64>,
) -> std::result::Result<bool, String> {
    let tx = conn.transaction().map_err(database_error)?;
    let mut changed = false;
    for (id, item) in upsert {
        tx.execute(
            "INSERT INTO collections (id, updated_at, data) VALUES (?1, ?2, ?3)
             ON CONFLICT(id) DO UPDATE SET updated_at = excluded.updated_at, data = excluded.data",
            params![id, item.revision as i64, item.data],
        )
        .map_err(database_error)?;
        changed = true;
    }
    for id in remove {
        let rows = tx
            .execute("DELETE FROM collections WHERE id = ?1", params![id])
            .map_err(database_error)?;
        if rows > 0 {
            changed = true;
        }
    }
    let mut pruned = merged_deleted.clone();
    crate::db::prune_deletion_tombstones(&mut pruned, crate::db::MAX_COLLECTION_TOMBSTONES);
    let current_deleted =
        crate::db::load_deletion_tombstones(&tx, crate::db::DELETED_COLLECTIONS_KV_KEY)
            .map_err(database_error)?;
    if current_deleted != pruned {
        let payload = serde_json::to_string(&pruned).map_err(|_| "cloudFailed".to_owned())?;
        tx.execute(
            "INSERT OR REPLACE INTO kv (key, value) VALUES (?1, ?2)",
            params![crate::db::DELETED_COLLECTIONS_KV_KEY, payload],
        )
        .map_err(database_error)?;
    }
    tx.commit().map_err(database_error)?;
    Ok(changed)
}

pub(super) fn json_fingerprint<T: Serialize>(value: &T) -> Option<String> {
    serde_json::to_vec(value).ok().map(|bytes| digest(&bytes))
}

/// Upload this device's collections (and deletion tombstones) and pull the ones
/// the other device has, skipping network I/O completely when both remote ETag
/// and local fingerprint match the persisted baseline.
pub(super) async fn sync_shared_collections_cached<T: Transport>(
    transport: &T,
    db: &crate::db::DbState,
    target: &SyncTarget<'_>,
    inventory_known: bool,
    remote_rev: Option<&str>,
    baseline_rev: Option<&str>,
    baseline_fp: Option<&str>,
) -> std::result::Result<(bool, (Option<String>, Option<String>)), String> {
    let (local_items, local_deleted) = {
        let db_arc = std::sync::Arc::clone(&db.0);
        tauri::async_runtime::spawn_blocking(move || {
            let conn = db_arc.lock().map_err(|_| "cloudDatabase".to_owned())?;
            load_local_collections(&conn)
        })
        .await
        .map_err(|_| "cloudFailed".to_owned())??
    };
    let local_fp = json_fingerprint(&(&local_items, &local_deleted));
    if inventory_known && remote_rev.is_none() && local_items.is_empty() && local_deleted.is_empty() {
        return Ok((false, (None, local_fp)));
    }
    if let (Some(remote), Some(base)) = (remote_rev, baseline_rev) {
        if crate::cloud_library::etags_match(remote, base) && local_fp.as_deref() == baseline_fp {
            return Ok((false, (Some(remote.to_owned()), local_fp)));
        }
    }
    let remote_bytes = transport
        .fetch_shard(target, crate::cloud_paths::COLLECTIONS_ASSET)
        .await?;
    let had_remote = remote_bytes.is_some();
    let remote_doc = match remote_bytes {
        Some(bytes) => serde_json::from_slice::<SyncedCollections>(&bytes).unwrap_or_default(),
        None => SyncedCollections::default(),
    };
    let remote_items = remote_doc.items;
    let remote_deleted = remote_doc.deleted;

    let mut merged_deleted = remote_deleted.clone();
    for (id, ts) in &local_deleted {
        merged_deleted
            .entry(id.clone())
            .and_modify(|prev| *prev = (*prev).max(*ts))
            .or_insert(*ts);
    }

    let mut merged_items = remote_items.clone();
    for (id, local_item) in &local_items {
        if merged_deleted
            .get(id)
            .is_some_and(|deleted_at| *deleted_at >= local_item.revision)
        {
            continue;
        }
        let take_local = match merged_items.get(id) {
            Some(remote_item) if remote_item.revision > local_item.revision => false,
            Some(remote_item) if remote_item.revision == local_item.revision => {
                local_item.data > remote_item.data
            }
            _ => true,
        };
        if take_local {
            merged_items.insert(id.clone(), local_item.clone());
        }
    }

    // Enforce deletion tombstones: tombstone wins on equal or newer timestamp;
    // strictly newer live edit/re-create clears the tombstone.
    let mut clear_deleted = Vec::new();
    for (id, &deleted_at) in &merged_deleted {
        match merged_items.get(id) {
            Some(live) if live.revision > deleted_at => clear_deleted.push(id.clone()),
            Some(_) => {
                merged_items.remove(id);
            }
            None => {}
        }
    }
    for id in clear_deleted {
        merged_deleted.remove(&id);
    }
    crate::db::prune_deletion_tombstones(&mut merged_deleted, crate::db::MAX_COLLECTION_TOMBSTONES);

    let mut upsert = Vec::new();
    for (id, item) in &merged_items {
        if local_items.get(id) != Some(item) {
            upsert.push((id.clone(), item.clone()));
        }
    }
    let mut remove = Vec::new();
    for id in local_items.keys() {
        if !merged_items.contains_key(id) {
            remove.push(id.clone());
        }
    }
    let needs_db_write = !upsert.is_empty() || !remove.is_empty() || local_deleted != merged_deleted;
    let applied_any = if needs_db_write {
        let db_arc = std::sync::Arc::clone(&db.0);
        let merged_deleted_for_db = merged_deleted.clone();
        tauri::async_runtime::spawn_blocking(move || {
            let mut conn = db_arc.lock().map_err(|_| "cloudDatabase".to_owned())?;
            apply_remote_collections(&mut conn, &upsert, &remove, &merged_deleted_for_db)
        })
        .await
        .map_err(|_| "cloudFailed".to_owned())??
    } else {
        false
    };

    let upload = (!had_remote && (!merged_items.is_empty() || !merged_deleted.is_empty()))
        || (had_remote && (merged_items != remote_items || merged_deleted != remote_deleted));
    let next_fp = json_fingerprint(&(&merged_items, &merged_deleted));
    if upload {
        let file = SyncedCollections {
            version: 1,
            items: merged_items,
            deleted: merged_deleted,
        };
        let bytes = serde_json::to_vec(&file).map_err(|_| "cloudFailed".to_owned())?;
        transport
            .save_shard(target, crate::cloud_paths::COLLECTIONS_ASSET, bytes)
            .await?;
        // Next sync will observe and cache the server's new ETag.
        return Ok((applied_any, (None, next_fp)));
    }
    Ok((applied_any, (remote_rev.map(str::to_owned), next_fp)))
}

/// The key the AI conversations are kept under on every device.
pub(super) const AGENT_CONVERSATIONS_KEY: &str = "plip.reader.agent-conversations.v1";
/// Deletion tombstones (`{ conversationId: deletedAtMs }`) kept alongside live
/// conversations so deleted conversations propagate across devices instead of
/// resurrecting when an offline device reconnects.
pub(super) const AGENT_CONVERSATIONS_DELETED_KEY: &str = "plip.reader.agent-conversations.deleted.v1";

/// How many conversations one device keeps, how many messages each holds, and
/// how many deletion tombstones are retained.
pub(super) const MAX_CONVERSATIONS: usize = 50;
pub(super) const MAX_CONVERSATION_MESSAGES: usize = 60;
pub(super) const MAX_CONVERSATION_TOMBSTONES: usize = 200;

#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq)]
pub(super) struct SyncedConversations {
    version: u8,
    #[serde(default)]
    items: BTreeMap<String, SyncedConversation>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub(super) struct SyncedConversation {
    pub(super) revision: u64,
    #[serde(default)]
    pub(super) data: Option<String>,
}

pub(super) fn parse_conversation_tombstones(raw: Option<&str>) -> BTreeMap<String, u64> {
    let Some(raw) = raw else {
        return BTreeMap::new();
    };
    let Ok(Value::Object(map)) = serde_json::from_str::<Value>(raw) else {
        return BTreeMap::new();
    };
    let mut tombstones = BTreeMap::new();
    for (id, value) in map {
        if id.is_empty() {
            continue;
        }
        let ts = value.as_u64().or_else(|| {
            value
                .as_f64()
                .filter(|n| n.is_finite() && *n >= 0.0)
                .map(|n| n as u64)
        });
        if let Some(ts) = ts {
            tombstones.insert(id, ts);
        }
    }
    tombstones
}

pub(super) fn prune_conversation_tombstones(tombstones: &mut BTreeMap<String, u64>) {
    if tombstones.len() <= MAX_CONVERSATION_TOMBSTONES {
        return;
    }
    let mut entries: Vec<(String, u64)> =
        tombstones.iter().map(|(id, ts)| (id.clone(), *ts)).collect();
    entries.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| b.0.cmp(&a.0)));
    entries.truncate(MAX_CONVERSATION_TOMBSTONES);
    *tombstones = entries.into_iter().collect();
}

pub(super) fn prune_synced_conversation_tombstones(items: &mut BTreeMap<String, SyncedConversation>) {
    let mut tombstones: Vec<(String, u64)> = items
        .iter()
        .filter(|(_, item)| item.data.is_none())
        .map(|(id, item)| (id.clone(), item.revision))
        .collect();
    if tombstones.len() <= MAX_CONVERSATION_TOMBSTONES {
        return;
    }
    tombstones.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| b.0.cmp(&a.0)));
    for (id, _) in tombstones.into_iter().skip(MAX_CONVERSATION_TOMBSTONES) {
        items.remove(&id);
    }
}

/// Merge local and remote AI conversation records including deletion tombstones.
///
/// Higher `revision` wins. On equal `revision`, a tombstone (`data == None`)
/// wins over a live record (`data == Some(_)`), and two differing live records
/// break ties deterministically by string order (`here > there`).
pub(super) fn merge_synced_conversations(
    local: &BTreeMap<String, SyncedConversation>,
    remote: &BTreeMap<String, SyncedConversation>,
) -> (
    BTreeMap<String, SyncedConversation>,
    Vec<(String, SyncedConversation)>,
    bool,
) {
    let mut merged = remote.clone();
    let mut upload = false;
    let mut apply = Vec::new();
    for (id, local_item) in local {
        match remote.get(id) {
            Some(remote_item) if remote_item.revision > local_item.revision => {
                apply.push((id.clone(), remote_item.clone()));
            }
            Some(remote_item) if local_item.revision > remote_item.revision => {
                merged.insert(id.clone(), local_item.clone());
                upload = true;
            }
            Some(remote_item) if local_item.data == remote_item.data => {}
            Some(remote_item) => match (&local_item.data, &remote_item.data) {
                (None, Some(_)) => {
                    merged.insert(id.clone(), local_item.clone());
                    upload = true;
                }
                (Some(_), None) => {
                    apply.push((id.clone(), remote_item.clone()));
                }
                (Some(here), Some(there)) => {
                    if here > there {
                        merged.insert(id.clone(), local_item.clone());
                        upload = true;
                    } else {
                        apply.push((id.clone(), remote_item.clone()));
                    }
                }
                (None, None) => {}
            },
            None => {
                merged.insert(id.clone(), local_item.clone());
                upload = true;
            }
        }
    }
    for (id, remote_item) in remote {
        if !local.contains_key(id) {
            apply.push((id.clone(), remote_item.clone()));
        }
    }
    (merged, apply, upload)
}

/// The conversations and deletion tombstones this device holds, one per id.
///
/// A conversation that does not parse, or that has no id, is dropped, so one
/// bad record cannot stop the rest from travelling.
pub(super) fn load_local_conversations(
    conn: &Connection,
) -> std::result::Result<BTreeMap<String, SyncedConversation>, String> {
    let raw: Option<String> = conn
        .query_row(
            "SELECT value FROM kv WHERE key = ?1",
            [AGENT_CONVERSATIONS_KEY],
            |row| row.get(0),
        )
        .optional()
        .map_err(database_error)?;
    let deleted_raw: Option<String> = conn
        .query_row(
            "SELECT value FROM kv WHERE key = ?1",
            [AGENT_CONVERSATIONS_DELETED_KEY],
            |row| row.get(0),
        )
        .optional()
        .map_err(database_error)?;

    let mut items = BTreeMap::new();
    if let Some(raw) = raw {
        let parsed: Vec<Value> = serde_json::from_str(&raw).unwrap_or_default();
        for mut value in parsed {
            let Some(id) = value.get("id").and_then(Value::as_str).map(str::to_owned) else {
                continue;
            };
            if id.is_empty() {
                continue;
            }
            // Keep the same canonical shape as `apply_remote_conversations`: never
            // upload multi-MB base64 screenshots or unbounded message history.
            if let Some(messages) = value.get_mut("messages").and_then(Value::as_array_mut) {
                if messages.len() > MAX_CONVERSATION_MESSAGES {
                    let keep = messages.split_off(messages.len() - MAX_CONVERSATION_MESSAGES);
                    *messages = keep;
                }
                for message in messages {
                    if let Some(object) = message.as_object_mut() {
                        object.remove("imageDataUrl");
                    }
                }
            }
            let revision = value
                .get("updatedAt")
                .and_then(Value::as_u64)
                .unwrap_or(0);
            let data = serde_json::to_string(&value).map_err(|_| "cloudFailed".to_owned())?;
            items.insert(
                id,
                SyncedConversation {
                    revision,
                    data: Some(data),
                },
            );
        }
    }

    let tombstones = parse_conversation_tombstones(deleted_raw.as_deref());
    for (id, deleted_at) in tombstones {
        let replace_with_tombstone = match items.get(&id) {
            None => true,
            Some(existing) => deleted_at >= existing.revision,
        };
        if replace_with_tombstone {
            items.insert(
                id,
                SyncedConversation {
                    revision: deleted_at,
                    data: None,
                },
            );
        }
    }
    Ok(items)
}

/// Write the conversations and deletion tombstones that came from the other device.
///
/// Both live conversations and tombstones are read again inside the transaction,
/// so a message sent or conversation deleted while the sync was running is not
/// overwritten or resurrected.
pub(super) fn apply_remote_conversations(
    conn: &mut Connection,
    apply: &[(String, SyncedConversation)],
) -> std::result::Result<(), String> {
    let tx = conn.transaction().map_err(database_error)?;
    let current: Option<String> = tx
        .query_row(
            "SELECT value FROM kv WHERE key = ?1",
            [AGENT_CONVERSATIONS_KEY],
            |row| row.get(0),
        )
        .optional()
        .map_err(database_error)?;
    let current_deleted: Option<String> = tx
        .query_row(
            "SELECT value FROM kv WHERE key = ?1",
            [AGENT_CONVERSATIONS_DELETED_KEY],
            |row| row.get(0),
        )
        .optional()
        .map_err(database_error)?;

    let mut by_id: BTreeMap<String, Value> = BTreeMap::new();
    if let Some(current) = current.as_deref() {
        let parsed: Vec<Value> = serde_json::from_str(current).unwrap_or_default();
        for value in parsed {
            if let Some(id) = value.get("id").and_then(Value::as_str) {
                if !id.is_empty() {
                    by_id.insert(id.to_owned(), value);
                }
            }
        }
    }
    let mut tombstones = parse_conversation_tombstones(current_deleted.as_deref());

    for (id, item) in apply {
        if id.is_empty() {
            continue;
        }
        let local_live_rev = by_id
            .get(id)
            .and_then(|value| value.get("updatedAt"))
            .and_then(Value::as_u64);
        let local_tomb_rev = tombstones.get(id).copied();

        match item.data.as_deref() {
            None => {
                // Tombstone: apply unless a newer local live edit moved past it.
                if local_live_rev.is_some_and(|rev| rev > item.revision) {
                    continue;
                }
                by_id.remove(id);
                let next_rev = local_tomb_rev
                    .map_or(item.revision, |existing| existing.max(item.revision));
                tombstones.insert(id.clone(), next_rev);
            }
            Some(json) => {
                let Ok(value) = serde_json::from_str::<Value>(json) else {
                    continue;
                };
                if value
                    .get("id")
                    .and_then(Value::as_str)
                    .is_none_or(str::is_empty)
                {
                    continue;
                }
                // A newer local live edit or a same-or-newer local tombstone wins.
                if local_live_rev.is_some_and(|rev| rev > item.revision)
                    || local_tomb_rev.is_some_and(|rev| rev >= item.revision)
                {
                    continue;
                }
                by_id.insert(id.clone(), value);
                tombstones.remove(id);
            }
        }
    }

    let mut items: Vec<Value> = by_id.into_values().collect();
    items.sort_by(|a, b| {
        let at = |value: &Value| value.get("updatedAt").and_then(Value::as_u64).unwrap_or(0);
        at(b).cmp(&at(a))
    });
    items.truncate(MAX_CONVERSATIONS);
    for item in &mut items {
        let Some(messages) = item.get_mut("messages").and_then(Value::as_array_mut) else {
            continue;
        };
        if messages.len() > MAX_CONVERSATION_MESSAGES {
            let keep = messages.split_off(messages.len() - MAX_CONVERSATION_MESSAGES);
            *messages = keep;
        }
        for message in messages {
            if let Some(object) = message.as_object_mut() {
                object.remove("imageDataUrl");
            }
        }
    }
    prune_conversation_tombstones(&mut tombstones);

    let payload = serde_json::to_string(&items).map_err(|_| "cloudFailed".to_owned())?;
    let tombstones_payload =
        serde_json::to_string(&tombstones).map_err(|_| "cloudFailed".to_owned())?;
    tx.execute(
        "INSERT OR REPLACE INTO kv (key, value) VALUES (?1, ?2)",
        params![AGENT_CONVERSATIONS_KEY, payload],
    )
    .map_err(database_error)?;
    tx.execute(
        "INSERT OR REPLACE INTO kv (key, value) VALUES (?1, ?2)",
        params![AGENT_CONVERSATIONS_DELETED_KEY, tombstones_payload],
    )
    .map_err(database_error)?;
    tx.commit().map_err(database_error)?;
    Ok(())
}

/// Upload this device's conversations and pull the ones the other device has,
/// skipping network I/O completely when both remote ETag and local fingerprint
/// match the persisted baseline.
pub(super) async fn sync_shared_conversations_cached<T: Transport>(
    transport: &T,
    db: &crate::db::DbState,
    target: &SyncTarget<'_>,
    inventory_known: bool,
    remote_rev: Option<&str>,
    baseline_rev: Option<&str>,
    baseline_fp: Option<&str>,
) -> std::result::Result<(bool, (Option<String>, Option<String>)), String> {
    let local = {
        let db_arc = std::sync::Arc::clone(&db.0);
        tauri::async_runtime::spawn_blocking(move || {
            let conn = db_arc.lock().map_err(|_| "cloudDatabase".to_owned())?;
            load_local_conversations(&conn)
        })
        .await
        .map_err(|_| "cloudFailed".to_owned())??
    };
    let local_fp = json_fingerprint(&local);
    if inventory_known && remote_rev.is_none() && local.is_empty() {
        return Ok((false, (None, local_fp)));
    }
    if let (Some(remote), Some(base)) = (remote_rev, baseline_rev) {
        if crate::cloud_library::etags_match(remote, base) && local_fp.as_deref() == baseline_fp {
            return Ok((false, (Some(remote.to_owned()), local_fp)));
        }
    }
    let remote_bytes = transport
        .fetch_shard(target, crate::cloud_paths::AGENT_CONVERSATIONS_ASSET)
        .await?;
    let had_remote = remote_bytes.is_some();
    let remote = match remote_bytes {
        Some(bytes) => serde_json::from_slice::<SyncedConversations>(&bytes)
            .unwrap_or_default()
            .items,
        None => BTreeMap::new(),
    };
    let (mut merged, apply, merged_upload) = merge_synced_conversations(&local, &remote);
    let upload = merged_upload || (!had_remote && !local.is_empty());
    let applied_any = !apply.is_empty();
    let mut post_fp = None;
    if applied_any {
        let db_arc = std::sync::Arc::clone(&db.0);
        post_fp = tauri::async_runtime::spawn_blocking(move || {
            let mut conn = db_arc.lock().map_err(|_| "cloudDatabase".to_owned())?;
            apply_remote_conversations(&mut conn, &apply)?;
            let post_local = load_local_conversations(&conn)?;
            Ok::<Option<String>, String>(json_fingerprint(&post_local))
        })
        .await
        .map_err(|_| "cloudFailed".to_owned())??;
    }
    if upload {
        prune_synced_conversation_tombstones(&mut merged);
        let next_fp = post_fp.or_else(|| json_fingerprint(&merged));
        let file = SyncedConversations {
            version: 1,
            items: merged,
        };
        let bytes = serde_json::to_vec(&file).map_err(|_| "cloudFailed".to_owned())?;
        transport
            .save_shard(target, crate::cloud_paths::AGENT_CONVERSATIONS_ASSET, bytes)
            .await?;
        return Ok((applied_any, (None, next_fp)));
    }
    let next_fp = post_fp.or_else(|| json_fingerprint(&merged));
    Ok((applied_any, (remote_rev.map(str::to_owned), next_fp)))
}

pub(super) fn local_for_book_indexed(local: &Local, index: &SyncBookIndex<'_>, book_id: &str) -> Local {
    let mut result = Local::default();
    if local.private.contains(book_id) {
        result.private.insert(book_id.to_owned());
    }
    if local.archive_books.contains(book_id) {
        result.archive_books.insert(book_id.to_owned());
    }
    if local.incomplete.contains(book_id) {
        result.incomplete.insert(book_id.to_owned());
    }
    if let Some(&deleted_at) = local.deleted_books.get(book_id) {
        result.deleted_books.insert(book_id.to_owned(), deleted_at);
    }
    result.deleted_annotations = local.deleted_annotations.clone();
    result.deleted_bookmarks = local.deleted_bookmarks.clone();
    if local.pdf_books.contains(book_id) {
        result.pdf_books.insert(book_id.to_owned());
    }
    result.chapters_revs_loaded = local.chapters_revs_loaded;
    if let Some(rev) = local.chapters_revs.get(book_id) {
        result.chapters_revs.insert(book_id.to_owned(), *rev);
    }
    if let Some(keys) = index.local_entries_by_book.get(book_id) {
        for &key in keys {
            if let Some(entry) = local.entries.get(key) {
                result.entries.insert(key.to_owned(), entry.clone());
            }
        }
    }
    if let Some(keys) = index.local_translations_by_book.get(book_id) {
        for &key in keys {
            if let Some(entry) = local.translations.get(key) {
                result.translations.insert(key.to_owned(), entry.clone());
            }
        }
    }
    if let Some(keys) = index.local_study_by_book.get(book_id) {
        for &key in keys {
            if let Some(entry) = local.study.get(key) {
                result.study.insert(key.to_owned(), entry.clone());
            }
        }
    }
    if let Some(keys) = index.local_glossaries_by_book.get(book_id) {
        for &key in keys {
            if let Some(entry) = local.glossaries.get(key) {
                result.glossaries.insert(key.to_owned(), entry.clone());
            }
        }
    }
    result
}

pub(super) fn baseline_for_book_indexed(
    base: &Baseline,
    index: &SyncBookIndex<'_>,
    book_id: &str,
    remote: &BookState,
) -> Baseline {
    let mut private_books = BTreeSet::new();
    if base.private_books.contains(book_id) {
        private_books.insert(book_id.to_owned());
    }
    let mut result = Baseline {
        private_books,
        ..Baseline::default()
    };
    if let Some(meta_fp) = base.meta_fingerprints.get(book_id) {
        result.meta_fingerprints.insert(book_id.to_owned(), meta_fp.clone());
    }
    if let Some(ch_rev) = base.chapters_revs.get(book_id) {
        result.chapters_revs.insert(book_id.to_owned(), *ch_rev);
    }
    if let Some(keys) = index.baseline_entries_by_book.get(book_id) {
        for &key in keys {
            if let Some(value) = base.fingerprints.get(key) {
                result.fingerprints.insert(key.to_owned(), value.clone());
            }
        }
    }
    if index.has_unindexed_baseline_entries {
        for (key, entry) in &remote.entries {
            if entry.book == book_id {
                if let Some(value) = base.fingerprints.get(key) {
                    result.fingerprints.insert(key.clone(), value.clone());
                }
            }
        }
    }
    if let Some(keys) = index.baseline_translations_by_book.get(book_id) {
        for &key in keys {
            if let Some(value) = base.translation_fingerprints.get(key) {
                result
                    .translation_fingerprints
                    .insert(key.to_owned(), value.clone());
            }
        }
    }
    for (key, entry) in &remote.translations {
        if entry.book == book_id && !result.translation_fingerprints.contains_key(key) {
            if let Some(value) = base.translation_fingerprints.get(key) {
                result
                    .translation_fingerprints
                    .insert(key.clone(), value.clone());
            }
        }
    }
    if let Some(keys) = index.baseline_study_by_book.get(book_id) {
        for &key in keys {
            if let Some(value) = base.study_fingerprints.get(key) {
                result
                    .study_fingerprints
                    .insert(key.to_owned(), value.clone());
            }
        }
    }
    for (key, entry) in &remote.study {
        if entry.book == book_id && !result.study_fingerprints.contains_key(key) {
            if let Some(value) = base.study_fingerprints.get(key) {
                result
                    .study_fingerprints
                    .insert(key.clone(), value.clone());
            }
        }
    }
    if let Some(keys) = index.baseline_glossaries_by_book.get(book_id) {
        for &key in keys {
            if let Some(value) = base.glossary_fingerprints.get(key) {
                result
                    .glossary_fingerprints
                    .insert(key.to_owned(), value.clone());
            }
        }
    }
    if let Some(entry) = &remote.glossary {
        if entry.book == book_id {
            let key = glossary_kv_key(book_id);
            if let std::collections::btree_map::Entry::Vacant(slot) =
                result.glossary_fingerprints.entry(key)
            {
                if let Some(value) = base.glossary_fingerprints.get(slot.key()) {
                    slot.insert(value.clone());
                }
            }
        }
    }
    result
}

#[cfg(test)]
pub(super) fn baseline_for_book(base: &Baseline, book_id: &str, local: &Local, remote: &BookState) -> Baseline {
    let index = SyncBookIndex::build(local, base);
    baseline_for_book_indexed(base, &index, book_id, remote)
}

pub(super) fn apply_book_state(
    tx: &Transaction<'_>,
    state: &BookState,
    glossaries: &BookScopedEntries,
    local: &Local,
    base: &mut Baseline,
    skipped_books: &BTreeSet<String>,
    publish_translations: bool,
) -> Result<bool> {
    let mut changed = false;
    for (key, entry) in &state.entries {
        if skipped_books.contains(&entry.book) {
            continue;
        }
        if local.private.contains(&entry.book) || local.archive_books.contains(&entry.book) {
            base.fingerprints.remove(key);
            base.entry_books.remove(key);
            continue;
        }
        let previous = local.entries.get(key).and_then(|entry| entry.data.as_ref());
        if let Some(data) = &entry.data {
            let keep_cached_fp = previous == Some(data)
                && base.fingerprints.contains_key(key)
                && book_unchanged_against_baseline(key, entry, local, base);
            if !keep_cached_fp {
                base.fingerprints.insert(key.clone(), fingerprint(entry)?);
            }
            if !key.starts_with("b:") {
                base.entry_books.insert(key.clone(), entry.book.clone());
            }
            if previous != Some(data) {
                write_entry(tx, key, entry, data, previous).map_err(database_error)?;
                let id = &key[2..];
                match &key[..1] {
                    "b" => crate::db::clear_deletion_tombstone(tx, crate::db::DELETED_BOOKS_KV_KEY, id),
                    "a" => crate::db::clear_deletion_tombstone(tx, crate::db::DELETED_ANNOTATIONS_KV_KEY, id),
                    _ => crate::db::clear_deletion_tombstone(tx, crate::db::DELETED_BOOKMARKS_KV_KEY, id),
                }
                .map_err(database_error)?;
                changed = true;
            }
        } else {
            base.fingerprints.remove(key);
            base.entry_books.remove(key);
            let id = &key[2..];
            let tomb_rev = entry.revision;
            match &key[..1] {
                "b" => crate::db::record_deletion_tombstone(
                    tx,
                    crate::db::DELETED_BOOKS_KV_KEY,
                    id,
                    tomb_rev,
                    crate::db::MAX_BOOK_TOMBSTONES,
                ),
                "a" => crate::db::record_deletion_tombstone(
                    tx,
                    crate::db::DELETED_ANNOTATIONS_KV_KEY,
                    id,
                    tomb_rev,
                    crate::db::MAX_CHILD_ENTRY_TOMBSTONES,
                ),
                _ => crate::db::record_deletion_tombstone(
                    tx,
                    crate::db::DELETED_BOOKMARKS_KV_KEY,
                    id,
                    tomb_rev,
                    crate::db::MAX_CHILD_ENTRY_TOMBSTONES,
                ),
            }
            .map_err(database_error)?;
            if previous.is_none() { continue; }
            match &key[..1] {
                "b" => delete_book(tx, id),
                "a" => tx.execute("DELETE FROM annotations WHERE id = ?1", [id]).map(|_| ()),
                _ => tx.execute("DELETE FROM bookmarks WHERE id = ?1", [id]).map(|_| ()),
            }.map_err(database_error)?;
            changed = true;
        }
    }
    for (key, entry) in &state.translations {
        if skipped_books.contains(&entry.book) {
            continue;
        }
        if local.private.contains(&entry.book) || local.archive_books.contains(&entry.book) {
            base.translation_fingerprints.remove(key);
            continue;
        }
        let previous = local.translations.get(key).and_then(|e| e.value.as_ref());
        if let Some(value) = &entry.value {
            base.translation_fingerprints.insert(key.clone(), value_fingerprint(&entry.value)?);
            // Fallback for callers that withhold local translations (`publish_translations = false`).
            // Preserve locally translated paragraphs by merging instead of blindly replacing.
            let effective = if !publish_translations {
                previous
                    .and_then(|local_raw| {
                        if local_raw == value {
                            None
                        } else {
                            merge_chapter_translation_json(key, value, local_raw, false)
                        }
                    })
                    .unwrap_or_else(|| value.clone())
            } else {
                value.clone()
            };
            if previous != Some(&effective) {
                tx.execute("INSERT OR REPLACE INTO kv (key, value) VALUES (?1, ?2)", params![key, effective]).map_err(database_error)?;
                changed = true;
            }
        } else {
            base.translation_fingerprints.remove(key);
            if previous.is_some() {
                tx.execute("DELETE FROM kv WHERE key = ?1", [key]).map_err(database_error)?;
                changed = true;
            }
        }
    }
    for (key, entry) in &state.study {
        if skipped_books.contains(&entry.book) {
            continue;
        }
        if local.private.contains(&entry.book) || local.archive_books.contains(&entry.book) {
            base.study_fingerprints.remove(key);
            continue;
        }
        let previous = local.study.get(key).and_then(|e| e.value.as_ref());
        if let Some(value) = &entry.value {
            base.study_fingerprints.insert(key.clone(), value_fingerprint(&entry.value)?);
            if previous != Some(value) {
                tx.execute("INSERT OR REPLACE INTO kv (key, value) VALUES (?1, ?2)", params![key, value]).map_err(database_error)?;
                changed = true;
            }
        } else {
            base.study_fingerprints.remove(key);
            if previous.is_some() {
                tx.execute("DELETE FROM kv WHERE key = ?1", [key]).map_err(database_error)?;
                changed = true;
            }
        }
    }
    for (key, entry) in glossaries {
        if skipped_books.contains(&entry.book) {
            continue;
        }
        if local.private.contains(&entry.book) || local.archive_books.contains(&entry.book) {
            base.glossary_fingerprints.remove(key);
            continue;
        }
        let previous = local.glossaries.get(key).and_then(|e| e.value.as_ref());
        if let Some(value) = &entry.value {
            base.glossary_fingerprints.insert(key.clone(), value_fingerprint(&entry.value)?);
            if previous != Some(value) {
                tx.execute("INSERT OR REPLACE INTO kv (key, value) VALUES (?1, ?2)", params![key, value]).map_err(database_error)?;
                changed = true;
            }
        } else {
            base.glossary_fingerprints.remove(key);
            if previous.is_some() {
                tx.execute("DELETE FROM kv WHERE key = ?1", [key]).map_err(database_error)?;
                changed = true;
            }
        }
    }
    Ok(changed)
}
