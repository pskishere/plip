mod credentials;
mod background_activity;
mod book_conversion;
mod book_assets;
mod book_id;
mod comic_archive;
mod download_progress;
mod media_archive;
mod youtube;
#[cfg(all(not(any(target_os = "android", target_os = "ios")), not(feature = "app-store")))]
mod browser_cookies;
mod chatgpt;
mod claude;
mod gemini;
mod minimax;
mod kimi_cli;
mod qwen_cli;
mod mistral_cli;
mod oauth_common;
mod cloud_library;
mod cloud_paths;
mod db;
mod http_client;
mod webpage;
mod dropbox_oauth;
#[cfg(desktop)]
mod google_oauth;
#[cfg(desktop)]
mod loopback;
#[cfg(all(desktop, not(feature = "app-store")))]
mod desktop_update;
mod edge_tts;
mod local_tts;
mod offline_audiobook;
mod library_sync;
mod local_asr;
mod sherpa_runtime;
mod local_mt;
mod fs_bridge;
#[cfg(target_os = "ios")]
mod ios_audiobook;
#[cfg(any(target_os = "ios", target_os = "android"))]
mod video_background;
#[cfg(target_os = "ios")]
mod ios_model_downloads;
mod ios_back_gesture;
mod mobile_native;
#[cfg(all(target_os = "ios", not(feature = "app-store")))]
mod ios_youtube_signin;
mod ios_bars;
#[cfg(any(target_os = "ios", target_os = "macos", target_os = "android"))]
mod document_import;
mod ios_keyboard;
#[cfg(target_os = "ios")]
mod ios_reader_selection;
#[cfg(any(target_os = "ios", target_os = "macos"))]
mod ios_private_shelf;
mod macos_menu;
#[cfg(not(feature = "app-store"))]
mod plugin_host;
#[cfg(not(feature = "app-store"))]
mod plugin_secrets;
mod rag;

use db::{init_db, DbState};
use edge_tts::EdgeTtsState;
use local_tts::LocalTtsState;
use local_mt::LocalMtState;
use std::sync::{Arc, Mutex};
use tauri::Manager;

#[tauri::command]
fn desktop_update_info(app: tauri::AppHandle) -> Option<DesktopUpdateInfo> {
    cfg!(all(desktop, not(feature = "app-store"))).then(|| DesktopUpdateInfo {
        version: app.package_info().version.to_string(),
        can_update: !cfg!(debug_assertions)
            && (!cfg!(target_os = "linux") || std::env::var_os("APPIMAGE").is_some()),
    })
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct DesktopUpdateInfo {
    version: String,
    can_update: bool,
}

fn release_idle_native_caches(app: &tauri::AppHandle) {
    app.state::<LocalTtsState>().release_if_idle();
    // Release the idle local MT model/server across desktop & Android without
    // interrupting in-flight translations (iOS already listens to memory warnings
    // directly inside IOSLocalMT.swift).
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    app.state::<LocalMtState>().release_if_idle();
    #[cfg(target_os = "android")]
    app.state::<LocalMtState>().shutdown();
    app.state::<comic_archive::ComicArchiveState>().release_reader();
    db::release_memory_under_pressure(&app.state::<DbState>());
    edge_tts::clear_cache();
    offline_audiobook::clear_cache();
}

#[tauri::command]
fn release_memory_under_pressure(app: tauri::AppHandle) {
    release_idle_native_caches(&app);
}

#[cfg(target_os = "ios")]
mod ios_memory_pressure {
    use std::sync::OnceLock;
    use tauri::AppHandle;

    static APP: OnceLock<AppHandle> = OnceLock::new();

    extern "C" {
        fn plip_ios_install_memory_warning_observer(callback: extern "C" fn());
    }

    extern "C" fn on_memory_warning() {
        let Some(app) = APP.get() else { return };
        super::release_idle_native_caches(app);
    }

    pub fn install(app: &AppHandle) {
        let _ = APP.set(app.clone());
        unsafe { plip_ios_install_memory_warning_observer(on_memory_warning) };
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default()
        .manage(chatgpt::ChatGptState::default())
        .manage(gemini::GeminiState::default())
        .manage(claude::ClaudeState::default())
        .manage(kimi_cli::KimiCliState::default())
        .manage(qwen_cli::QwenCliState::default())
        .manage(mistral_cli::MistralCliState::default())
        .manage(minimax::MiniMaxState::default());
    #[cfg(target_os = "android")]
    let builder = builder
        .plugin(tauri_plugin_plip_google::init())
        .plugin(tauri_plugin_plip_reader_browser::init());
    #[cfg(all(target_os = "android", not(feature = "app-store")))]
    let builder = builder
        .plugin(tauri_plugin_plip_youtube::init())
        .plugin(tauri_plugin_plip_android_update::init());
    #[cfg(not(feature = "app-store"))]
    let builder = builder.manage(plugin_host::PluginStagingState::default());
    #[cfg(all(desktop, not(feature = "app-store")))]
    let builder = builder
        .plugin(desktop_update::plugin())
        .plugin(tauri_plugin_process::init());
    let app = builder
        .manage(comic_archive::ComicArchiveState::default())
        .register_asynchronous_uri_scheme_protocol("plipcomic", comic_archive::serve)
        .register_asynchronous_uri_scheme_protocol("plipmedia", media_archive::serve)
        .register_asynchronous_uri_scheme_protocol("plipasset", book_assets::serve)
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_opener::Builder::new().open_js_links_on_click(false).build())
        .manage(EdgeTtsState)
        .manage(LocalTtsState::default())
        .manage(LocalMtState::default())
        .setup(|app| {
            #[cfg(target_os = "ios")]
            {
                ios_audiobook::attach(app.handle());
                video_background::attach(app.handle());
                document_import::attach(app.handle());
            }
            let app_dir = app
                .path()
                .app_data_dir()
                .map_err(|e| format!("无法获取应用数据目录: {e}"))?;
            let conn = init_db(app_dir)?;
            if let Err(error) = comic_archive::prune_orphan_archives(app.handle(), &conn) {
                eprintln!("Could not clean incomplete comic imports: {error}");
            }
            #[cfg(not(feature = "app-store"))]
            if let Err(error) = plugin_host::prune_orphan_plugin_temp_files(app.handle()) {
                eprintln!("Could not clean leftover plugin temp files: {error}");
            }
            app.manage(DbState(Arc::new(Mutex::new(conn))));
            rag::recover_pending_indexes(app.handle());
            if let Some(main_win) = app.get_webview_window("main") {
                ios_bars::apply_ios_system_bars(&main_win, 255, 255, 255, false);
                ios_keyboard::observe(&main_win);
                mobile_native::install(&main_win);
                #[cfg(any(target_os = "ios", target_os = "macos"))]
                ios_private_shelf::observe(&main_win);
            }
            #[cfg(target_os = "ios")]
            {
                ios_memory_pressure::install(app.handle());
                local_mt::resume_ios_download(app.handle());
                local_tts::resume_pending_download(app.handle());
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            match event {
                #[cfg(target_os = "macos")]
                tauri::WindowEvent::CloseRequested { api, .. } if window.label() == "main" => {
                    // Keep the macOS process alive when the main window is closed so
                    // background sync, SSE presence, and desktop compute jobs continue
                    // running until the user explicitly quits (⌘Q).
                    api.prevent_close();
                    let _ = window.hide();
                }
                tauri::WindowEvent::Destroyed if window.label() == "main" => {
                    window.state::<EdgeTtsState>().shutdown();
                    window.state::<LocalTtsState>().shutdown();
                    window.state::<LocalMtState>().shutdown();
                    db::optimize_on_shutdown(&window.state::<DbState>());
                }
                _ => {}
            }
        })
        .invoke_handler(tauri::generate_handler![
            cloud_library::cloud_library_status,
            cloud_library::cloud_library_device_secret,
            cloud_library::cloud_library_connect,
            cloud_library::cloud_library_cancel_connect,
            cloud_library::cloud_library_disconnect,
            cloud_library::cloud_library_sync,
            cloud_library::download_book_page_pack,
            cloud_library::download_book_media,
            webpage::fetch_webpage_html,
            webpage::fetch_webpage_resource,
            webpage::localize_web_book_assets,
            webpage::scrape_webpage_webview,
            webpage::show_reader_webview,
            webpage::update_reader_webview_bounds,
            webpage::hide_reader_webview,
            webpage::capture_reader_webview_html,
            webpage::reader_webview_nav_state,
            webpage::reader_webview_go_back,
            webpage::reader_webview_go_forward,
            webpage::reader_webview_set_desktop_ua,
            webpage::reader_webview_set_picker,
            chatgpt::chatgpt_account,
            chatgpt::chatgpt_models,
            chatgpt::chatgpt_response,
            chatgpt::chatgpt_cancel_response,
            claude::claude_account,
            claude::claude_models,
            claude::claude_chat,
            gemini::gemini_configured,
            gemini::gemini_account,
            gemini::gemini_models,
            gemini::gemini_response,
            minimax::minimax_account,
            minimax::minimax_chat,
            kimi_cli::kimi_cli_account,
            kimi_cli::kimi_cli_models,
            kimi_cli::kimi_cli_response,
            qwen_cli::qwen_cli_account,
            qwen_cli::qwen_cli_models,
            qwen_cli::qwen_cli_response,
            mistral_cli::mistral_cli_account,
            mistral_cli::mistral_cli_models,
            mistral_cli::mistral_cli_response,
            desktop_update_info,
            db::db_save_book_with_chapters,
            db::db_complete_book_import,
            db::db_abort_book_import,
            db::db_get_all_books,
            db::db_update_book,
            local_asr::asr_transcribe_media,
            local_asr::asr_cancel_transcribe,
            local_asr::asr_model_ready,
            local_asr::asr_install_model,
            db::db_get_all_collections,
            db::db_save_collection,
            db::db_delete_collection,
            db::db_delete_book,
            db::db_save_original_file,
            db::db_read_original_file,
            db::db_save_original_pdf,
            db::db_get_original_pdf,
            db::db_get_chapters_for_book,
            db::db_get_chapter,
            db::db_get_comic_page_blocks,
            db::db_get_annotations,
            db::db_save_annotation,
            db::db_delete_annotation,
            db::db_get_bookmarks,
            db::db_save_bookmark,
            db::db_delete_bookmark,
            db::db_get_ai_chat,
            db::db_save_ai_chat,
            db::db_add_reading_seconds,
            db::db_get_kv,
            db::db_set_kv,
            db::db_search_all_chapters,
            ios_back_gesture::set_ios_back_gesture,
            mobile_native::trigger_mobile_haptic,
            mobile_native::mobile_app_ready,
            mobile_native::set_mobile_brightness,
            mobile_native::set_mobile_keep_screen_on,
            mobile_native::set_mobile_status_bar_hidden,
            mobile_native::set_mobile_volume_page_turn,
            mobile_native::mobile_native_share,
            #[cfg(target_os = "ios")]
            ios_reader_selection::set_ios_reader_selection,
            #[cfg(any(target_os = "ios", target_os = "macos"))]
            ios_private_shelf::ios_unlock_private_shelf,
            #[cfg(any(target_os = "ios", target_os = "macos"))]
            ios_private_shelf::ios_lock_private_shelf,
            #[cfg(target_os = "ios")]
            ios_audiobook::ios_audiobook_command,
            #[cfg(any(target_os = "ios", target_os = "android"))]
            video_background::video_background_file,
            #[cfg(target_os = "ios")]
            video_background::video_background_arm,
            #[cfg(target_os = "ios")]
            video_background::video_background_sync,
            #[cfg(target_os = "ios")]
            video_background::video_background_disarm,
            #[cfg(target_os = "ios")]
            video_background::video_background_detach,
            #[cfg(target_os = "ios")]
            video_background::video_background_status,
            #[cfg(target_os = "ios")]
            video_background::video_background_takeover,
            #[cfg(any(target_os = "ios", target_os = "macos", target_os = "android"))]
            document_import::document_import_list,
            #[cfg(target_os = "ios")]
            document_import::ios_import_stage_selected,
            #[cfg(any(target_os = "ios", target_os = "macos", target_os = "android"))]
            document_import::document_import_read,
            #[cfg(any(target_os = "ios", target_os = "macos", target_os = "android"))]
            document_import::document_import_finish,
            rag::rag_index_book,
            rag::rag_index_all_books,
            rag::rag_get_stats,
            rag::rag_get_chunks_for_embedding,
            rag::rag_save_embeddings,
            rag::rag_search,
            rag::rag_source_texts,
            edge_tts::edge_tts_status,
            edge_tts::edge_tts_synthesize,
            local_tts::local_tts_status,
            local_tts::local_tts_install,
            local_tts::local_tts_set_model_variant,
            local_tts::local_tts_remove,
            local_tts::local_tts_import_prompt,
            local_tts::local_tts_save_recorded_prompt,
            local_tts::local_tts_delete_prompt,
            local_tts::local_tts_synthesize,
            local_tts::local_tts_mic_start,
            local_tts::local_tts_mic_stop,
            local_tts::local_tts_mic_cancel,
            offline_audiobook::offline_audiobook_build_and_upload_chapter,
            offline_audiobook::offline_audiobook_cancel_build,
            offline_audiobook::offline_audiobook_save_manifest,
            offline_audiobook::offline_audiobook_download_pack,
            offline_audiobook::offline_audiobook_list_local,
            offline_audiobook::offline_audiobook_list_cloud,
            offline_audiobook::offline_audiobook_get_manifest,
            offline_audiobook::offline_audiobook_delete_pack,
            offline_audiobook::offline_audiobook_read_sentence,
            local_mt::local_mt_status,
            local_mt::local_mt_install,
            local_mt::local_mt_remove,
            local_mt::local_mt_translate,
            background_activity::begin_background_activity,
            background_activity::end_background_activity,
            release_memory_under_pressure,
            fs_bridge::read_book_file,
            book_conversion::book_conversion_support,
            book_conversion::convert_book_file,
            comic_archive::prepare_comic_archive,
            book_assets::store_book_asset,
            book_assets::book_page_files,
            comic_archive::comic_archive_is_present,
            comic_archive::read_comic_page,
            comic_archive::discard_comic_archive,
            youtube::youtube_download_video,
            youtube::youtube_cancel_download,
            media_archive::prepare_media_archive,
            media_archive::media_archive_has_media,
            media_archive::discard_media_archive,
            #[cfg(target_os = "macos")]
            media_archive::video_now_playing_frame,
            fs_bridge::write_text_path,
            fs_bridge::write_base64_path,
            ios_bars::sync_ios_system_bars,
            macos_menu::sync_macos_menu,
            #[cfg(not(feature = "app-store"))]
            plugin_host::plugin_list,
            #[cfg(not(feature = "app-store"))]
            plugin_host::plugin_set_enabled,
            #[cfg(not(feature = "app-store"))]
            plugin_host::plugin_stage_zip,
            #[cfg(not(feature = "app-store"))]
            plugin_host::plugin_stage_url,
            #[cfg(not(feature = "app-store"))]
            plugin_host::plugin_fetch_registry,
            #[cfg(all(debug_assertions, not(feature = "app-store")))]
            plugin_host::plugin_read_dev_registry,
            #[cfg(all(debug_assertions, not(feature = "app-store")))]
            plugin_host::plugin_stage_dev_package,
            #[cfg(not(feature = "app-store"))]
            plugin_host::plugin_commit_staged,
            #[cfg(not(feature = "app-store"))]
            plugin_host::plugin_discard_staged,
            #[cfg(not(feature = "app-store"))]
            plugin_host::plugin_rollback,
            #[cfg(not(feature = "app-store"))]
            plugin_host::plugin_uninstall,
            #[cfg(not(feature = "app-store"))]
            plugin_host::plugin_read_entry,
            #[cfg(not(feature = "app-store"))]
            plugin_host::plugin_http_fetch,
            #[cfg(not(feature = "app-store"))]
            plugin_host::plugin_fetch_asset,
            #[cfg(not(feature = "app-store"))]
            plugin_host::plugin_download_file,
            #[cfg(not(feature = "app-store"))]
            plugin_host::plugin_download_to_temp,
            #[cfg(not(feature = "app-store"))]
            plugin_host::plugin_cancel_download,
            #[cfg(not(feature = "app-store"))]
            plugin_host::plugin_save_downloaded_file,
            #[cfg(not(feature = "app-store"))]
            plugin_host::plugin_read_downloaded_file,
            #[cfg(not(feature = "app-store"))]
            plugin_host::plugin_cleanup_download,
            #[cfg(not(feature = "app-store"))]
            plugin_host::plugin_storage_get,
            #[cfg(not(feature = "app-store"))]
            plugin_host::plugin_storage_set,
            #[cfg(not(feature = "app-store"))]
            plugin_host::plugin_storage_remove,
            #[cfg(not(feature = "app-store"))]
            plugin_secrets::plugin_settings_secret_keys,
            #[cfg(not(feature = "app-store"))]
            plugin_secrets::plugin_settings_set_secret,
            #[cfg(not(feature = "app-store"))]
            plugin_secrets::plugin_settings_remove_secret,
            #[cfg(not(feature = "app-store"))]
            plugin_secrets::plugin_auth_has_cookies,
            #[cfg(not(feature = "app-store"))]
            plugin_secrets::plugin_auth_clear_cookies,
            #[cfg(not(feature = "app-store"))]
            plugin_secrets::plugin_auth_save_credentials,
            #[cfg(not(feature = "app-store"))]
            plugin_secrets::plugin_auth_open_webview_login,
            #[cfg(not(feature = "app-store"))]
            plugin_secrets::plugin_auth_import_cookies_txt,
            #[cfg(not(feature = "app-store"))]
            plugin_secrets::plugin_auth_import_browser_cookies,
            #[cfg(not(feature = "app-store"))]
            plugin_secrets::plugin_auth_open_external_login,
            #[cfg(not(feature = "app-store"))]
            plugin_secrets::open_macos_privacy_settings,
        ])
        .build(tauri::generate_context!())
        .expect("error while building Plip");
    #[cfg(target_os = "ios")]
    {
        document_import::install_ios_delegate();
        ios_model_downloads::install_delegate();
    }
    app.run(|app, event| {
        // Mobile webviews do not always hear `visibilitychange` when the app
        // comes back from the background, so the front end listens for this
        // signal to pull the cloud library after a resume.
        #[cfg(any(target_os = "ios", target_os = "android"))]
        if let tauri::RunEvent::Resumed = event {
            if let Some(main_win) = app.get_webview_window("main") {
                let _ = tauri::Emitter::emit(&main_win, "tauri://resumed", ());
            }
        }
        #[cfg(target_os = "macos")]
        match &event {
            tauri::RunEvent::Reopen { .. } => {
                if let Some(main_win) = app.get_webview_window("main") {
                    let _ = main_win.show();
                    let _ = main_win.unminimize();
                    let _ = main_win.set_focus();
                }
            }
            tauri::RunEvent::Opened { urls } => {
                if let Some(main_win) = app.get_webview_window("main") {
                    let _ = main_win.show();
                    let _ = main_win.unminimize();
                    let _ = main_win.set_focus();
                }
                document_import::open_macos(app, urls.clone());
            }
            tauri::RunEvent::Exit => {
                app.state::<EdgeTtsState>().shutdown();
                app.state::<LocalTtsState>().shutdown();
                app.state::<LocalMtState>().shutdown();
                db::optimize_on_shutdown(&app.state::<DbState>());
            }
            _ => {}
        }
    });
}
