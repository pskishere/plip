use super::*;

/// Desktop command: synthesize all sentences of one chapter, compress WAV -> 32kbps MP3
/// via bundled ffmpeg, write the `.plipaud` chapter bundle locally, and upload it to
/// the user's connected cloud drive.
#[tauri::command]
pub async fn offline_audiobook_build_and_upload_chapter(
    app: AppHandle,
    local_tts_state: tauri::State<'_, crate::local_tts::LocalTtsState>,
    request: BuildChapterRequest,
) -> Result<OfflineAudiobookChapterInfo, String> {
    validate_pack_id(&request.pack_id)?;
    let dir = ensure_pack_dir(&app, &request.pack_id)?;
    fs::create_dir_all(&dir).map_err(|e| format!("无法创建离线语音目录: {e}"))?;

    let use_local = request.engine == "local_zipvoice";
    let fallback_edge = request
        .fallback_edge_voice
        .as_deref()
        .unwrap_or("zh-CN-XiaoxiaoNeural");

    // Advance the pack generation so any orphaned in-flight build for this pack
    // (e.g. left behind after a WebView reload) stops immediately, then wait
    // for exclusive ownership of the pack directory before touching `.part`.
    let (build_gen, mut cancel_rx) = start_build_generation(&request.pack_id);
    let pack_mutex = pack_build_mutex(&request.pack_id);
    let _pack_guard = tokio::select! {
        biased;
        _ = cancel_rx.wait_for(|g| *g != build_gen) => {
            return Err("离线语音生成已取消".to_owned());
        }
        guard = pack_mutex.lock_owned() => guard,
    };
    if current_build_generation(&request.pack_id) != build_gen {
        return Err("离线语音生成已取消".to_owned());
    }

    struct WorkSentence {
        pos: usize,
        index: usize,
        block_index: usize,
        text: String,
        text_hash: String,
    }
    let mut work_items: Vec<WorkSentence> = Vec::with_capacity(request.sentences.len());
    for sentence in &request.sentences {
        let trimmed = sentence.text.trim();
        if trimmed.is_empty() {
            continue;
        }
        let pos = work_items.len();
        work_items.push(WorkSentence {
            pos,
            index: sentence.index,
            block_index: sentence.block_index,
            text: trimmed.to_owned(),
            text_hash: normalize_sentence_hash(trimmed),
        });
    }
    let total_sentences = work_items.len();

    // Fast path: if an identical, intact `.plipaud` chapter pack already exists
    // on disk (for instance after a previous interrupted upload or app restart),
    // reuse it directly instead of re-synthesizing every sentence.
    let existing_local_path = local_chapter_path(&dir, request.chapter_index);
    let part_path = local_chapter_part_path(&dir, request.chapter_index);
    if !work_items.is_empty() {
        if let Some((header, file_len, _)) = validate_chapter_pack_file(
            &existing_local_path,
            &request.pack_id,
            &request.book_id,
            request.chapter_index,
        ) {
            let exact_match = header.sentences.len() == work_items.len()
                && header
                    .sentences
                    .iter()
                    .zip(work_items.iter())
                    .all(|(entry, item)| entry.text_hash == item.text_hash);
            if exact_match {
                let _ = fs::remove_file(&part_path);
                let asset_name = chapter_asset_name(&request.pack_id, request.chapter_index);
                let info = OfflineAudiobookChapterInfo {
                    chapter_index: request.chapter_index,
                    title: request.chapter_title.clone(),
                    sentence_count: header.sentences.len(),
                    bytes: file_len,
                    asset_name: asset_name.clone(),
                    updated_at: now_millis(),
                };
                upsert_chapter_in_local_manifest(&dir, &info);
                if request.upload_to_cloud.unwrap_or(true) {
                    if let Ok(existing_bytes) = fs::read(&existing_local_path) {
                        let folder = book_cloud_folder(&request.book_id);
                        crate::cloud_library::upload_named_asset_in(
                            &app,
                            &folder,
                            &asset_name,
                            existing_bytes,
                        )
                        .await?;
                    }
                }
                return Ok(info);
            }
        }
    }

    // Sentence-level durable checkpointing: recover any sentences already
    // synthesized for this exact chapter/voice/quality so interruptions
    // (app restart, dev reload, pause, sleep) never lose mid-chapter progress.
    let prompt_hash = request
        .custom_prompt_text
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(normalize_sentence_hash);
    let part_meta = PartialChapterMeta {
        version: 1,
        pack_id: request.pack_id.clone(),
        book_id: request.book_id.clone(),
        chapter_index: request.chapter_index,
        engine: request.engine.clone(),
        voice: request.voice.clone(),
        fallback_edge_voice: fallback_edge.to_owned(),
        num_steps: request.num_steps,
        prompt_hash,
    };
    let (mut recovered, mut part_writer) =
        PartialChapterWriter::open_or_reset(&part_path, &part_meta);
    let recovered_matches_chapter = recovered.iter().all(|(&pos, rec)| {
        work_items
            .get(pos)
            .is_some_and(|item| item.text_hash == rec.text_hash)
    });
    if !recovered_matches_chapter {
        recovered.clear();
        part_writer = PartialChapterWriter::create_fresh(&part_path, &part_meta).ok();
    }
    let recovered_count = recovered.len();
    if recovered_count > 0 {
        let _ = app.emit(
            "offline-audiobook-build-progress",
            BuildChapterProgressPayload {
                pack_id: request.pack_id.clone(),
                book_id: request.book_id.clone(),
                chapter_index: request.chapter_index,
                completed_sentences: recovered_count,
                total_sentences,
            },
        );
    }

    // Overlap sentence `i`'s ffmpeg MP3 transcode with sentence `i+1`'s neural
    // ZipVoice synthesis so ffmpeg never stalls the TTS pipeline.
    type PendingTranscode = (
        usize,
        usize,
        usize,
        String,
        tauri::async_runtime::JoinHandle<(Vec<u8>, bool)>,
    );
    struct ChapterAudioAccumulator<'a> {
        app: &'a AppHandle,
        request: &'a BuildChapterRequest,
        total_sentences: usize,
        blob: Vec<u8>,
        entries: Vec<SentenceAudioEntry>,
        has_wav_fallback: bool,
        completed_sentences: usize,
        part_writer: Option<PartialChapterWriter>,
    }
    impl<'a> ChapterAudioAccumulator<'a> {
        fn push_clip_raw(
            &mut self,
            index: usize,
            block_index: usize,
            text_hash: String,
            clip_bytes: &[u8],
            used_fallback: bool,
        ) -> Result<(), String> {
            if used_fallback {
                self.has_wav_fallback = true;
            }
            let offset = self.blob.len() as u64;
            let length = u32::try_from(clip_bytes.len()).map_err(|_| "单句音频过大".to_owned())?;
            self.blob.extend_from_slice(clip_bytes);
            self.entries.push(SentenceAudioEntry {
                index,
                block_index,
                text_hash,
                offset,
                length,
            });
            Ok(())
        }

        fn push_new_clip(
            &mut self,
            clip: NewClip<'_>,
            emit_progress: bool,
        ) -> Result<(), String> {
            if let Some(writer) = self.part_writer.as_mut() {
                let _ = writer.append(
                    clip.pos,
                    clip.index,
                    clip.block_index,
                    &clip.text_hash,
                    clip.used_fallback,
                    clip.bytes,
                );
            }
            self.push_clip_raw(
                clip.index,
                clip.block_index,
                clip.text_hash,
                clip.bytes,
                clip.used_fallback,
            )?;
            self.completed_sentences += 1;
            if emit_progress {
                let _ = self.app.emit(
                    "offline-audiobook-build-progress",
                    BuildChapterProgressPayload {
                        pack_id: self.request.pack_id.clone(),
                        book_id: self.request.book_id.clone(),
                        chapter_index: self.request.chapter_index,
                        completed_sentences: self.completed_sentences,
                        total_sentences: self.total_sentences,
                    },
                );
            }
            Ok(())
        }

        async fn flush_pending(
            &mut self,
            pending: Option<PendingTranscode>,
            emit_progress: bool,
        ) -> Result<(), String> {
            let Some((pos, index, block_index, text_hash, handle)) = pending else {
                return Ok(());
            };
            let (clip_bytes, used_fallback) = handle
                .await
                .map_err(|e| format!("音频压缩失败: {e}"))?;
            self.push_new_clip(
                NewClip {
                    pos,
                    index,
                    block_index,
                    text_hash,
                    bytes: &clip_bytes,
                    used_fallback,
                },
                emit_progress,
            )
        }
    }

    struct NewClip<'a> {
        pos: usize,
        index: usize,
        block_index: usize,
        text_hash: String,
        bytes: &'a [u8],
        used_fallback: bool,
    }
    type OrderedClip = (usize, usize, String, Vec<u8>, bool);

    let mut acc = ChapterAudioAccumulator {
        app: &app,
        request: &request,
        total_sentences,
        blob: Vec::new(),
        entries: Vec::with_capacity(total_sentences),
        has_wav_fallback: false,
        completed_sentences: recovered_count,
        part_writer,
    };

    if !use_local {
        // Edge TTS is network I/O bound: cap concurrency at 3 sentences with an
        // adaptive cooldown on transient errors/throttling so long books don't
        // trigger burst drops, and reassemble in exact sentence order.
        let sem = Arc::new(tokio::sync::Semaphore::new(EDGE_PACK_CONCURRENCY));
        let cooldown = Arc::new(EdgePackAdaptiveCooldown::default());
        let completed = Arc::new(AtomicUsize::new(recovered_count));
        let mut set = tokio::task::JoinSet::new();
        let mut ordered: Vec<Option<OrderedClip>> = vec![None; total_sentences];

        for item in &work_items {
            if current_build_generation(&request.pack_id) != build_gen {
                set.abort_all();
                return Err("离线语音生成已取消".to_owned());
            }
            if let Some(rec) = recovered.remove(&item.pos) {
                ordered[item.pos] = Some((
                    rec.index,
                    rec.block_index,
                    rec.text_hash,
                    rec.bytes,
                    rec.used_fallback,
                ));
                continue;
            }
            let pos = item.pos;
            let text = item.text.clone();
            let text_hash = item.text_hash.clone();
            let index = item.index;
            let block_index = item.block_index;
            let voice = request.voice.clone();
            let pack_id = request.pack_id.clone();
            let book_id = request.book_id.clone();
            let chapter_index = request.chapter_index;
            let app_clone = app.clone();
            let sem = Arc::clone(&sem);
            let cooldown = Arc::clone(&cooldown);
            let completed = Arc::clone(&completed);
            let mut task_cancel_rx = cancel_rx.clone();

            set.spawn(async move {
                if current_build_generation(&pack_id) != build_gen {
                    return Err("离线语音生成已取消".to_owned());
                }
                let _permit = tokio::select! {
                    biased;
                    _ = task_cancel_rx.wait_for(|g| *g != build_gen) => {
                        return Err("离线语音生成已取消".to_owned());
                    }
                    permit = sem.acquire_owned() => {
                        permit.map_err(|_| "离线语音生成已取消".to_owned())?
                    }
                };
                if current_build_generation(&pack_id) != build_gen {
                    return Err("离线语音生成已取消".to_owned());
                }
                if let Some(wait) = cooldown.remaining_cooldown() {
                    if !sleep_until_or_cancel(wait, &mut task_cancel_rx, build_gen).await {
                        return Err("离线语音生成已取消".to_owned());
                    }
                }
                let pack_id_check = pack_id.clone();
                let cooldown_for_retry = Arc::clone(&cooldown);
                let mut had_transient_error = false;
                let clip_bytes = crate::edge_tts::synthesize_edge_tts_mp3_for_pack(
                    &text,
                    &voice,
                    1.0,
                    || current_build_generation(&pack_id_check) == build_gen,
                    |_attempt, _err| {
                        had_transient_error = true;
                        let _ = cooldown_for_retry.record_transient_error();
                    },
                )
                .await?;
                if !had_transient_error {
                    cooldown.record_clean_success();
                }
                if current_build_generation(&pack_id) != build_gen {
                    return Err("离线语音生成已取消".to_owned());
                }
                let done = completed.fetch_add(1, Ordering::Relaxed) + 1;
                let _ = app_clone.emit(
                    "offline-audiobook-build-progress",
                    BuildChapterProgressPayload {
                        pack_id,
                        book_id,
                        chapter_index,
                        completed_sentences: done,
                        total_sentences,
                    },
                );
                Ok::<(usize, usize, usize, String, Vec<u8>), String>((
                    pos,
                    index,
                    block_index,
                    text_hash,
                    clip_bytes,
                ))
            });
        }

        while !set.is_empty() {
            let res = tokio::select! {
                biased;
                _ = cancel_rx.wait_for(|g| *g != build_gen) => {
                    set.abort_all();
                    return Err("离线语音生成已取消".to_owned());
                }
                res = set.join_next() => {
                    let Some(res) = res else {
                        break;
                    };
                    res
                }
            };
            if current_build_generation(&request.pack_id) != build_gen {
                set.abort_all();
                return Err("离线语音生成已取消".to_owned());
            }
            match res {
                Ok(Ok((pos, index, block_index, text_hash, clip_bytes))) => {
                    if let Some(writer) = acc.part_writer.as_mut() {
                        let _ =
                            writer.append(pos, index, block_index, &text_hash, false, &clip_bytes);
                    }
                    ordered[pos] = Some((index, block_index, text_hash, clip_bytes, false));
                }
                Ok(Err(err)) => {
                    set.abort_all();
                    return Err(err);
                }
                Err(err) => {
                    set.abort_all();
                    return Err(format!("语音合成任务异常: {err}"));
                }
            }
        }

        for item in ordered {
            let (index, block_index, text_hash, clip_bytes, used_fallback) =
                item.ok_or_else(|| "语音合成结果缺失".to_owned())?;
            acc.push_clip_raw(index, block_index, text_hash, &clip_bytes, used_fallback)?;
        }
    } else {
        let mut pending_transcode: Option<PendingTranscode> = None;

        for item in &work_items {
            if current_build_generation(&request.pack_id) != build_gen {
                let _ = acc.flush_pending(pending_transcode.take(), false).await;
                return Err("离线语音生成已取消".to_owned());
            }
            if let Some(rec) = recovered.remove(&item.pos) {
                acc.flush_pending(pending_transcode.take(), true).await?;
                acc.push_clip_raw(
                    rec.index,
                    rec.block_index,
                    rec.text_hash,
                    &rec.bytes,
                    rec.used_fallback,
                )?;
                continue;
            }
            if !crate::edge_tts::is_non_zh_en_script(&item.text) {
                let pack_id_check = request.pack_id.clone();
                let wav = match crate::local_tts::synthesize_wav_bytes_background_cancellable(
                    &app,
                    &local_tts_state,
                    &item.text,
                    &request.voice,
                    request.custom_prompt_text.as_deref(),
                    request.num_steps,
                    move || current_build_generation(&pack_id_check) == build_gen,
                )
                .await
                {
                    Ok(wav) => wav,
                    Err(err) => {
                        let _ = acc.flush_pending(pending_transcode.take(), false).await;
                        return Err(if current_build_generation(&request.pack_id) != build_gen {
                            "离线语音生成已取消".to_owned()
                        } else {
                            err
                        });
                    }
                };
                acc.flush_pending(pending_transcode.take(), true).await?;
                let app_clone = app.clone();
                let handle = tauri::async_runtime::spawn_blocking(move || {
                    match transcode_wav_to_mp3(&app_clone, &wav) {
                        Some(mp3) => (mp3, false),
                        None => (wav, true),
                    }
                });
                pending_transcode = Some((
                    item.pos,
                    item.index,
                    item.block_index,
                    item.text_hash.clone(),
                    handle,
                ));
            } else {
                acc.flush_pending(pending_transcode.take(), true).await?;
                let pack_id_check = request.pack_id.clone();
                let clip_bytes = tokio::select! {
                    biased;
                    _ = cancel_rx.wait_for(|g| *g != build_gen) => {
                        return Err("离线语音生成已取消".to_owned());
                    }
                    res = crate::edge_tts::synthesize_edge_tts_mp3_for_pack(
                        &item.text,
                        fallback_edge,
                        1.0,
                        || current_build_generation(&pack_id_check) == build_gen,
                        |_, _| {},
                    ) => res?,
                };
                acc.push_new_clip(
                    NewClip {
                        pos: item.pos,
                        index: item.index,
                        block_index: item.block_index,
                        text_hash: item.text_hash.clone(),
                        bytes: &clip_bytes,
                        used_fallback: false,
                    },
                    true,
                )?;
            }
        }
        acc.flush_pending(pending_transcode.take(), true).await?;
    }

    if current_build_generation(&request.pack_id) != build_gen {
        return Err("离线语音生成已取消".to_owned());
    }

    let mime = if acc.has_wav_fallback {
        "audio/wav".to_owned()
    } else {
        "audio/mpeg".to_owned()
    };
    let header = ChapterPackHeader {
        version: 1,
        pack_id: request.pack_id.clone(),
        book_id: request.book_id.clone(),
        chapter_index: request.chapter_index,
        mime,
        sentences: acc.entries,
    };
    let packed = encode_chapter_pack(&header, &acc.blob)?;
    let bytes = packed.len() as u64;
    let local_path = local_chapter_path(&dir, request.chapter_index);
    atomic_write_bytes(
        &dir,
        &local_path,
        &format!("ch_{}.plipaud", request.chapter_index),
        &packed,
    )?;
    // Drop the open append handle and remove the partial checkpoint now that
    // the full chapter bundle is safely persisted.
    drop(acc.part_writer);
    let _ = fs::remove_file(&part_path);
    if let Ok(mut cache) = index_cache().lock() {
        cache.invalidate_prefix(&dir);
    }
    invalidate_pack_index();

    let asset_name = chapter_asset_name(&request.pack_id, request.chapter_index);
    let info = OfflineAudiobookChapterInfo {
        chapter_index: request.chapter_index,
        title: request.chapter_title,
        sentence_count: header.sentences.len(),
        bytes,
        asset_name: asset_name.clone(),
        updated_at: now_millis(),
    };
    // Persist the finished chapter into local `manifest.json` BEFORE uploading
    // to cloud so an interrupted upload never discards completed synthesis.
    upsert_chapter_in_local_manifest(&dir, &info);
    if request.upload_to_cloud.unwrap_or(true) {
        let folder = book_cloud_folder(&request.book_id);
        crate::cloud_library::upload_named_asset_in(&app, &folder, &asset_name, packed).await?;
    }

    Ok(info)
}

/// Upload an already-built local `.plipaud` chapter file to the connected cloud
/// drive without re-running TTS synthesis (used when resuming after a chapter
/// finished locally before its cloud upload completed).
#[tauri::command]
pub async fn offline_audiobook_upload_local_chapter(
    app: AppHandle,
    pack_id: String,
    book_id: String,
    chapter_index: usize,
) -> Result<(), String> {
    validate_pack_id(&pack_id)?;
    let dir = pack_dir_readonly(&app, &pack_id)?;
    let path = local_chapter_path(&dir, chapter_index);
    let bytes = fs::read(&path).map_err(|e| format!("读取本地章节语音失败: {e}"))?;
    if bytes.len() <= 12 {
        return Err("本地章节语音文件损坏".to_owned());
    }
    let asset_name = chapter_asset_name(&pack_id, chapter_index);
    let folder = book_cloud_folder(&book_id);
    crate::cloud_library::upload_named_asset_in(&app, &folder, &asset_name, bytes).await
}

/// Save a pack manifest locally and upload it to the connected cloud drive.
#[tauri::command]
pub async fn offline_audiobook_save_manifest(
    app: AppHandle,
    manifest: OfflineAudiobookManifest,
    upload_to_cloud: Option<bool>,
) -> Result<LocalAudiobookPackSummary, String> {
    validate_pack_id(&manifest.pack_id)?;
    let dir = ensure_pack_dir(&app, &manifest.pack_id)?;
    fs::create_dir_all(&dir).map_err(|e| format!("无法创建离线语音目录: {e}"))?;
    let json = serde_json::to_vec_pretty(&manifest).map_err(|e| format!("清单序列化失败: {e}"))?;
    atomic_write_bytes(&dir, &dir.join("manifest.json"), "manifest.json", &json)?;
    invalidate_pack_index();
    if upload_to_cloud.unwrap_or(true) {
        let name = manifest_asset_name(&manifest.pack_id);
        let folder = book_cloud_folder(&manifest.book_id);
        crate::cloud_library::upload_named_asset_in(&app, &folder, &name, json).await?;
    }
    summarize_pack_dir(&dir).ok_or_else(|| "无法读取离线语音状态".to_owned())
}

/// Download a desktop-generated audiobook pack (manifest + chapters) from the
/// user's cloud drive into local app storage for 100% offline playback.
#[tauri::command]
pub async fn offline_audiobook_download_pack(
    app: AppHandle,
    pack_id: String,
    chapter_indices: Option<Vec<usize>>,
) -> Result<LocalAudiobookPackSummary, String> {
    validate_pack_id(&pack_id)?;
    let dir = ensure_pack_dir(&app, &pack_id)?;
    fs::create_dir_all(&dir).map_err(|e| format!("无法创建离线语音目录: {e}"))?;

    let remote_manifest_name = manifest_asset_name(&pack_id);
    // Prefer authenticated LAN direct transfer from an online desktop peer when
    // available on the same Wi-Fi, falling back transparently to WebDAV.
    let cloud_folder = Arc::new(tokio::sync::OnceCell::<String>::new());
    let manifest_bytes = match crate::lan_peer::try_fetch_lan_asset_bytes(&remote_manifest_name).await {
        Some(bytes) if serde_json::from_slice::<OfflineAudiobookManifest>(&bytes).is_ok() => bytes,
        _ => {
            let folder = crate::cloud_library::find_named_asset_folder(&app, &remote_manifest_name)
                .await?
                .unwrap_or_default();
            let _ = cloud_folder.set(folder.clone());
            crate::cloud_library::download_named_asset_in(&app, &folder, &remote_manifest_name)
                .await?
                .ok_or_else(|| "云端尚未找到该离线语音，请先在电脑端完成生成".to_owned())?
        }
    };
    let remote_manifest: OfflineAudiobookManifest =
        serde_json::from_slice(&manifest_bytes).map_err(|_| "云端离线语音清单损坏".to_owned())?;
    let existing_manifest = read_manifest(&dir);
    let manifest = if should_replace_local_manifest(existing_manifest.as_ref(), &remote_manifest) {
        atomic_write_bytes(
            &dir,
            &dir.join("manifest.json"),
            "manifest.json",
            &manifest_bytes,
        )?;
        remote_manifest
    } else {
        existing_manifest.unwrap_or(remote_manifest)
    };
    // Ensure the in-memory pack index is invalidated even if a chapter download
    // fails midway after writing manifest/chapters.
    let _index_guard = PackIndexInvalidationGuard;

    let explicit_selection = chapter_indices.as_ref().is_some_and(|list| !list.is_empty());
    let selected: Vec<OfflineAudiobookChapterInfo> = match chapter_indices {
        Some(ref list) if !list.is_empty() => manifest
            .chapters
            .iter()
            .filter(|ch| list.contains(&ch.chapter_index))
            .cloned()
            .collect(),
        _ => manifest.chapters.clone(),
    };
    if explicit_selection && selected.is_empty() {
        invalidate_pack_index();
        return summarize_pack_dir(&dir).ok_or_else(|| "离线语音清单读取失败".to_owned());
    }
    let total = selected.len();
    let total_bytes: u64 = selected.iter().map(|c| c.bytes).sum();

    let _ = app.emit(
        "offline-audiobook-download-progress",
        DownloadProgressPayload {
            pack_id: pack_id.clone(),
            book_id: manifest.book_id.clone(),
            completed: 0,
            total,
            downloaded_bytes: 0,
            total_bytes,
        },
    );

    let sem = Arc::new(tokio::sync::Semaphore::new(4));
    let completed = Arc::new(AtomicUsize::new(0));
    let downloaded_bytes = Arc::new(AtomicU64::new(0));
    let mut set = tokio::task::JoinSet::new();

    for ch in selected {
        let sem = Arc::clone(&sem);
        let completed = Arc::clone(&completed);
        let downloaded_bytes = Arc::clone(&downloaded_bytes);
        let app = app.clone();
        let dir = dir.clone();
        let pack_id = pack_id.clone();
        let book_id = manifest.book_id.clone();
        let cloud_folder = Arc::clone(&cloud_folder);
        let remote_manifest_name = remote_manifest_name.clone();
        set.spawn(async move {
            let _permit = sem.acquire_owned().await.map_err(|_| "下载已中止".to_owned())?;
            let target = local_chapter_path(&dir, ch.chapter_index);
            let already_present = fs::metadata(&target)
                .map(|m| m.is_file() && m.len() == ch.bytes && ch.bytes > 12)
                .unwrap_or(false);
            if !already_present {
                let mut downloaded_via_lan = false;
                let lan_tmp = unique_tmp_path(&dir, &format!("ch_{}.lan.plipaud", ch.chapter_index));
                if let Some(lan_bytes) =
                    crate::lan_peer::try_download_lan_asset_to_file(&ch.asset_name, &lan_tmp).await
                {
                    if (ch.bytes == 0 || lan_bytes == ch.bytes) && lan_bytes > 12 {
                        if fs::rename(&lan_tmp, &target).is_ok() {
                            downloaded_via_lan = true;
                        } else {
                            let _ = fs::remove_file(&lan_tmp);
                        }
                    } else {
                        let _ = fs::remove_file(&lan_tmp);
                    }
                } else {
                    let _ = fs::remove_file(&lan_tmp);
                }
                if !downloaded_via_lan {
                    let folder = cloud_folder
                        .get_or_try_init(|| async {
                            Ok::<String, String>(
                                crate::cloud_library::find_named_asset_folder(
                                    &app,
                                    &remote_manifest_name,
                                )
                                .await?
                                .unwrap_or_default(),
                            )
                        })
                        .await?;
                    let bytes =
                        crate::cloud_library::download_named_asset_in(&app, folder, &ch.asset_name)
                            .await?
                            .ok_or_else(|| format!("缺少第 {} 章离线语音文件", ch.chapter_index + 1))?;
                    let write_dir = dir.clone();
                    let write_target = target.clone();
                    let stem = format!("ch_{}.plipaud", ch.chapter_index);
                    tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
                        atomic_write_bytes(&write_dir, &write_target, &stem, &bytes)
                    })
                    .await
                    .map_err(|e| format!("保存本地章节语音失败: {e}"))??;
                }
            }
            let done = completed.fetch_add(1, Ordering::SeqCst) + 1;
            let bytes_now = downloaded_bytes.fetch_add(ch.bytes, Ordering::SeqCst) + ch.bytes;
            let _ = app.emit(
                "offline-audiobook-download-progress",
                DownloadProgressPayload {
                    pack_id,
                    book_id,
                    completed: done,
                    total,
                    downloaded_bytes: bytes_now,
                    total_bytes,
                },
            );
            Ok::<(), String>(())
        });
    }

    while let Some(res) = set.join_next().await {
        match res {
            Ok(Ok(())) => {}
            Ok(Err(err)) => {
                set.abort_all();
                return Err(err);
            }
            Err(err) => {
                set.abort_all();
                return Err(format!("下载任务异常: {err}"));
            }
        }
    }

    if let Ok(mut cache) = index_cache().lock() {
        cache.invalidate_prefix(&dir);
    }
    invalidate_pack_index();
    summarize_pack_dir(&dir).ok_or_else(|| "离线语音下载后校验失败".to_owned())
}

/// List all locally downloaded offline audiobook packs (optionally filtered by book_id).
#[tauri::command]
pub async fn offline_audiobook_list_local(
    app: AppHandle,
    book_id: Option<String>,
) -> Result<Vec<LocalAudiobookPackSummary>, String> {
    let root = packs_root_path(&app)?;
    let mut out = Vec::new();
    if let Ok(entries) = fs::read_dir(root) {
        for entry in entries.flatten() {
            let dir = entry.path();
            if !dir.is_dir() {
                continue;
            }
            if let Some(summary) = summarize_pack_dir(&dir) {
                if book_id.as_deref().is_none_or(|id| summary.book_id == id) {
                    out.push(summary);
                }
            }
        }
    }
    out.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
    Ok(out)
}

/// Return the local manifest for a pack reconciled against all valid `.plipaud`
/// chapter files on disk (including any completed chapter whose cloud upload
/// was interrupted before `manifest.json` updated), enabling zero-waste resume.
#[tauri::command]
pub async fn offline_audiobook_get_manifest(
    app: AppHandle,
    pack_id: String,
) -> Result<Option<OfflineAudiobookManifest>, String> {
    validate_pack_id(&pack_id)?;
    let dir = pack_dir_readonly(&app, &pack_id)?;
    let Some(mut manifest) = read_manifest(&dir) else {
        return Ok(None);
    };
    let recovered = recover_disk_chapters(&dir, &mut manifest);
    if recovered > 0 {
        manifest.updated_at = now_millis();
        if let Ok(json) = serde_json::to_vec_pretty(&manifest) {
            let _ = atomic_write_bytes(&dir, &dir.join("manifest.json"), "manifest.json", &json);
            invalidate_pack_index();
        }
    }
    Ok(Some(manifest))
}

/// A desktop-prepared audiobook pack discovered in the connected cloud drive,
/// summarized against what is already downloaded locally. Lets phones surface
/// "desktop generated this for you in the cloud" even when the live device bus
/// or sync loop has not delivered the pack yet.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudAudiobookPackSummary {
    pub pack_id: String,
    pub book_id: String,
    pub book_title: String,
    pub engine: String,
    pub voice: String,
    pub voice_label: String,
    pub language: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub quality: Option<String>,
    pub mime: String,
    pub total_chapters: usize,
    pub total_bytes: u64,
    pub finalized: bool,
    pub updated_at: u64,
    pub downloaded_chapters: Vec<usize>,
    pub missing_chapters: Vec<usize>,
    pub local_bytes: u64,
    pub complete: bool,
}

/// Extract `pack_id` from a manifest asset name like
/// `plip-audiobook-v1-<pack_id>-manifest.json`.
pub(super) fn parse_manifest_asset_name(name: &str) -> Option<&str> {
    let rest = name.strip_prefix("plip-audiobook-v1-")?;
    let pack_id = rest.strip_suffix("-manifest.json")?;
    validate_pack_id(pack_id).ok()?;
    Some(pack_id)
}

/// Whether a cloud asset path in `folder` can belong to `target_folder`
/// (matching the book's `books/<hash>` folder, or a legacy root-level path).
pub(super) fn folder_matches_book_filter(folder: &str, target_folder: Option<&str>) -> bool {
    match target_folder {
        None => true,
        Some(target) => folder == target || folder.is_empty(),
    }
}

/// List desktop-generated audiobook packs waiting in the connected cloud drive
/// (optionally filtered by book_id), each compared against local storage so the
/// caller knows which chapters are still missing.
#[tauri::command]
pub async fn offline_audiobook_list_cloud(
    app: AppHandle,
    book_id: Option<String>,
) -> Result<Vec<CloudAudiobookPackSummary>, String> {
    let names = crate::cloud_library::list_named_assets(&app).await?;
    let target_folder = book_id.as_deref().map(book_cloud_folder);
    let local_packs: HashMap<String, LocalAudiobookPackSummary> = {
        let app_clone = app.clone();
        let filter_book_id = book_id.clone();
        tauri::async_runtime::spawn_blocking(move || match packs_root_path(&app_clone) {
            Ok(root) => {
                let mut map = HashMap::new();
                if let Ok(entries) = fs::read_dir(root) {
                    for entry in entries.flatten() {
                        let dir = entry.path();
                        if dir.is_dir() {
                            if let Some(summary) = summarize_pack_dir(&dir) {
                                if filter_book_id
                                    .as_deref()
                                    .is_none_or(|id| summary.book_id == id)
                                {
                                    map.insert(summary.pack_id.clone(), summary);
                                }
                            }
                        }
                    }
                }
                map
            }
            Err(_) => HashMap::new(),
        })
        .await
        .map_err(|e| format!("读取本地离线语音失败: {e}"))?
    };

    let mut manifest_targets: Vec<(String, String, String)> = Vec::new();
    let mut seen_packs: HashSet<String> = HashSet::new();
    for path in names {
        let Some(file_name) = path.rsplit('/').next() else {
            continue;
        };
        let Some(pack_id) = parse_manifest_asset_name(file_name) else {
            continue;
        };
        let folder = match path.rfind('/') {
            Some(index) => &path[..index],
            None => "",
        };
        // When filtering to a single book, skip every other book's `books/<hash>`
        // folder so we never download unrelated manifests.
        if !folder_matches_book_filter(folder, target_folder.as_deref()) {
            continue;
        }
        if seen_packs.insert(pack_id.to_owned()) {
            manifest_targets.push((pack_id.to_owned(), file_name.to_owned(), folder.to_owned()));
        }
    }

    let sem = Arc::new(tokio::sync::Semaphore::new(6));
    let mut set = tokio::task::JoinSet::new();
    for (pack_id, name, folder) in manifest_targets {
        let sem = Arc::clone(&sem);
        let app = app.clone();
        set.spawn(async move {
            let _permit = sem.acquire_owned().await.ok()?;
            let manifest_bytes = crate::cloud_library::download_named_asset_in(&app, &folder, &name)
                .await
                .ok()
                .flatten()?;
            let manifest: OfflineAudiobookManifest = serde_json::from_slice(&manifest_bytes).ok()?;
            Some((pack_id, manifest))
        });
    }

    let mut out = Vec::new();
    while let Some(res) = set.join_next().await {
        let Ok(Some((pack_id, manifest))) = res else {
            continue;
        };
        if book_id.as_deref().is_some_and(|id| manifest.book_id != id) {
            continue;
        }
        let local = local_packs.get(&pack_id);
        let downloaded_chapters: Vec<usize> = local
            .map(|summary| summary.downloaded_chapters.clone())
            .unwrap_or_default();
        let local_bytes = local.map(|summary| summary.local_bytes).unwrap_or(0);
        let missing_chapters: Vec<usize> = manifest
            .chapters
            .iter()
            .map(|ch| ch.chapter_index)
            .filter(|idx| {
                local
                    .map(|summary| !summary.downloaded_chapters.contains(idx))
                    .unwrap_or(true)
            })
            .collect();
        let complete = if manifest.finalized {
            missing_chapters.is_empty() && !manifest.chapters.is_empty()
        } else {
            let expected = manifest.total_chapters.max(manifest.chapters.len());
            expected > 0 && downloaded_chapters.len() >= expected
        };
        out.push(CloudAudiobookPackSummary {
            pack_id: pack_id.to_owned(),
            book_id: manifest.book_id,
            book_title: manifest.book_title,
            engine: manifest.engine,
            voice: manifest.voice,
            voice_label: manifest.voice_label,
            language: manifest.language,
            quality: manifest.quality,
            mime: manifest.mime,
            total_chapters: manifest.total_chapters,
            total_bytes: manifest.total_bytes,
            finalized: manifest.finalized,
            updated_at: manifest.updated_at,
            downloaded_chapters,
            missing_chapters,
            local_bytes,
            complete,
        });
    }
    out.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
    Ok(out)
}

/// Delete a locally downloaded offline audiobook pack (and optionally its cloud assets).
#[tauri::command]
pub async fn offline_audiobook_delete_pack(
    app: AppHandle,
    pack_id: String,
    delete_cloud: Option<bool>,
) -> Result<(), String> {
    validate_pack_id(&pack_id)?;
    let dir = pack_dir_readonly(&app, &pack_id)?;
    let manifest = read_manifest(&dir);
    if delete_cloud.unwrap_or(false) {
        // Cloud-only packs have no local manifest. List the drive so chapter
        // blobs are removed with the manifest, not left behind.
        let listed = crate::cloud_library::list_named_assets(&app).await?;
        let manifest_name = manifest_asset_name(&pack_id);
        let mut paths: Vec<String> = Vec::new();
        let mut folder = String::new();
        for path in listed {
            let Some(file_name) = path.rsplit('/').next() else {
                continue;
            };
            if file_name == manifest_name {
                folder = match path.rfind('/') {
                    Some(index) => path[..index].to_owned(),
                    None => String::new(),
                };
                paths.push(path);
            } else if is_pack_chapter_asset(file_name, &pack_id) {
                paths.push(path);
            }
        }
        if let Some(manifest) = manifest.as_ref() {
            for chapter in &manifest.chapters {
                let file_name = chapter
                    .asset_name
                    .rsplit('/')
                    .next()
                    .unwrap_or(&chapter.asset_name);
                paths.push(crate::cloud_paths::folder_path(&folder, file_name));
            }
        }
        paths.push(crate::cloud_paths::folder_path(&folder, &manifest_name));
        paths.sort();
        paths.dedup();
        let sem = Arc::new(tokio::sync::Semaphore::new(6));
        let mut set = tokio::task::JoinSet::new();
        for path in paths {
            let sem = Arc::clone(&sem);
            let app = app.clone();
            set.spawn(async move {
                let _permit = sem
                    .acquire_owned()
                    .await
                    .map_err(|_| "删除已中止".to_owned())?;
                crate::cloud_library::delete_named_asset_path(&app, &path).await
            });
        }
        while let Some(res) = set.join_next().await {
            match res {
                Ok(Ok(())) => {}
                Ok(Err(err)) => {
                    set.abort_all();
                    return Err(err);
                }
                Err(err) => {
                    set.abort_all();
                    return Err(format!("删除云端离线语音失败: {err}"));
                }
            }
        }
    }
    if dir.exists() {
        fs::remove_dir_all(&dir).map_err(|e| format!("删除本地离线语音失败: {e}"))?;
    }
    if let Ok(mut cache) = index_cache().lock() {
        cache.invalidate_prefix(&dir);
    }
    invalidate_pack_index();
    Ok(())
}

/// Read a single sentence's audio clip from a locally downloaded offline audiobook pack
/// as a data URL for direct `<audio>` playback (works 100% offline with zero TTS inference).
#[tauri::command]
pub async fn offline_audiobook_read_sentence(
    app: AppHandle,
    request: ReadSentenceRequest,
) -> Result<Option<OfflineSentenceAudioResult>, String> {
    let result = tauri::async_runtime::spawn_blocking(move || {
        lookup_local_sentence_audio(
            &app,
            SentenceLookup {
                book_id: &request.book_id,
                chapter_index: request.chapter_index,
                language: request.language.as_deref(),
                preferred_voice: request.preferred_voice.as_deref(),
                preferred_pack_id: request.preferred_pack_id.as_deref(),
                preferred_engine: request.preferred_engine.as_deref(),
                preferred_quality: request.preferred_quality.as_deref(),
                sentence_index: request.sentence_index,
                text: &request.text,
            },
        )
    })
    .await
    .map_err(|e| format!("读取离线语音失败: {e}"))?;

    Ok(result.map(|(bytes, mime, pack_id)| {
        let encoded = base64::engine::general_purpose::STANDARD.encode(bytes);
        OfflineSentenceAudioResult {
            data_url: format!("data:{mime};base64,{encoded}"),
            mime,
            pack_id,
        }
    }))
}

