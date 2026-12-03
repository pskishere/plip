mod apple_account;
mod background_activity;
mod book_conversion;
mod comic_archive;
mod chatgpt;
mod claude;
mod gemini;
mod minimax;
mod kimi_cli;
mod qwen_cli;
mod mistral_cli;
mod oauth_common;
mod db;
#[cfg(all(desktop, not(feature = "app-store")))]
mod desktop_update;
mod edge_tts;
mod local_tts;
mod local_mt;
mod fs_bridge;
#[cfg(target_os = "ios")]
mod ios_audiobook;
#[cfg(target_os = "ios")]
mod ios_model_downloads;
mod ios_back_gesture;
mod ios_bars;
#[cfg(any(target_os = "ios", target_os = "macos"))]
mod document_import;
mod ios_keyboard;
#[cfg(target_os = "ios")]
mod ios_reader_selection;
#[cfg(any(target_os = "ios", target_os = "macos"))]
mod ios_private_shelf;
mod macos_menu;
mod rag;
mod webdav;
#[cfg(not(feature = "app-store"))]
mod zlib_account;
#[cfg(not(feature = "app-store"))]
mod zlib_search;
#[cfg(not(feature = "app-store"))]
mod zlib_sites;

use db::{init_db, DbState};
use edge_tts::EdgeTtsState;
use local_tts::LocalTtsState;
use local_mt::LocalMtState;
use std::sync::Mutex;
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
    let builder = builder.plugin(tauri_plugin_plip_google::init());
    #[cfg(all(target_os = "android", not(feature = "app-store")))]
    let builder = builder.plugin(tauri_plugin_plip_android_update::init());
    #[cfg(all(desktop, not(feature = "app-store")))]
    let builder = builder
        .plugin(desktop_update::plugin())
        .plugin(tauri_plugin_process::init());
    let app = builder
        .manage(comic_archive::ComicArchiveState::default())
        .register_asynchronous_uri_scheme_protocol("plipcomic", comic_archive::serve)
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_opener::Builder::new().open_js_links_on_click(false).build())
        .manage(EdgeTtsState::default())
        .manage(LocalTtsState::default())
        .manage(LocalMtState::default())
        .setup(|app| {
            #[cfg(target_os = "ios")]
            {
                ios_audiobook::attach(app.handle());
                document_import::attach(app.handle());
            }
            let app_dir = app
                .path()
                .app_data_dir()
                .map_err(|e| format!("无法获取应用数据目录: {e}"))?;
            #[cfg(not(feature = "app-store"))]
            let zlib_account = zlib_account::Account::new(&app.config().identifier, app_dir.clone());
            let conn = init_db(app_dir)?;
            if let Err(error) = comic_archive::prune_orphan_archives(app.handle(), &conn) {
                eprintln!("Could not clean incomplete comic imports: {error}");
            }
            #[cfg(not(feature = "app-store"))]
            app.manage(zlib_account);
            app.manage(DbState(Mutex::new(conn)));
            rag::recover_pending_indexes(app.handle());
            if let Some(main_win) = app.get_webview_window("main") {
                ios_bars::apply_ios_system_bars(&main_win, 255, 255, 255, false);
                ios_keyboard::observe(&main_win);
                #[cfg(any(target_os = "ios", target_os = "macos"))]
                ios_private_shelf::observe(&main_win);
            }
            #[cfg(target_os = "ios")]
            {
                local_mt::resume_ios_download(app.handle());
                local_tts::resume_pending_download(app.handle());
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::Destroyed = event {
                window.state::<EdgeTtsState>().shutdown();
                window.state::<LocalTtsState>().shutdown();
                window.state::<LocalMtState>().shutdown();
            }
        })
        .invoke_handler(tauri::generate_handler![
            apple_account::apple_account_action,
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
            db::db_delete_book,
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
            #[cfg(target_os = "ios")]
            ios_reader_selection::set_ios_reader_selection,
            #[cfg(any(target_os = "ios", target_os = "macos"))]
            ios_private_shelf::ios_unlock_private_shelf,
            #[cfg(any(target_os = "ios", target_os = "macos"))]
            ios_private_shelf::ios_lock_private_shelf,
            #[cfg(target_os = "ios")]
            ios_audiobook::ios_audiobook_command,
            #[cfg(any(target_os = "ios", target_os = "macos"))]
            document_import::document_import_list,
            #[cfg(target_os = "ios")]
            document_import::ios_import_stage_selected,
            #[cfg(any(target_os = "ios", target_os = "macos"))]
            document_import::document_import_read,
            #[cfg(any(target_os = "ios", target_os = "macos"))]
            document_import::document_import_finish,
            webdav::webdav_list,
            webdav::webdav_download,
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
            local_tts::local_tts_remove,
            local_tts::local_tts_import_prompt,
            local_tts::local_tts_save_recorded_prompt,
            local_tts::local_tts_delete_prompt,
            local_tts::local_tts_synthesize,
            local_tts::local_tts_mic_start,
            local_tts::local_tts_mic_stop,
            local_tts::local_tts_mic_cancel,
            local_mt::local_mt_status,
            local_mt::local_mt_install,
            local_mt::local_mt_remove,
            local_mt::local_mt_translate,
            background_activity::begin_background_activity,
            background_activity::end_background_activity,
            fs_bridge::read_book_file,
            book_conversion::book_conversion_support,
            book_conversion::convert_book_file,
            comic_archive::prepare_comic_archive,
            comic_archive::read_comic_page,
            comic_archive::discard_comic_archive,
            fs_bridge::write_text_path,
            fs_bridge::write_base64_path,
            #[cfg(not(feature = "app-store"))]
            zlib_search::search_zlib_books,
            #[cfg(not(feature = "app-store"))]
            zlib_search::zlib_cover,
            #[cfg(not(feature = "app-store"))]
            zlib_account::zlib_account,
            #[cfg(not(feature = "app-store"))]
            zlib_account::zlib_login,
            #[cfg(not(feature = "app-store"))]
            zlib_account::zlib_remembered_email,
            #[cfg(not(feature = "app-store"))]
            zlib_account::zlib_forget_login,
            #[cfg(not(feature = "app-store"))]
            zlib_sites::zlib_open_registration,
            #[cfg(not(feature = "app-store"))]
            zlib_account::zlib_logout,
            #[cfg(not(feature = "app-store"))]
            zlib_account::zlib_download,
            ios_bars::sync_ios_system_bars,
            macos_menu::sync_macos_menu,
        ])
        .build(tauri::generate_context!())
        .expect("error while building Plip");
    #[cfg(target_os = "ios")]
    {
        document_import::install_ios_delegate();
        ios_model_downloads::install_delegate();
    }
    app.run(|_app, _event| {
        #[cfg(target_os = "macos")]
        if let tauri::RunEvent::Opened { urls } = _event {
            document_import::open_macos(_app, urls);
        }
    });
}
