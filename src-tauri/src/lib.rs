mod apple_account;
mod book_conversion;
mod cloud_import;
mod db;
#[cfg(all(desktop, not(feature = "app-store")))]
mod desktop_update;
mod edge_tts;
mod fs_bridge;
#[cfg(target_os = "ios")]
mod ios_audiobook;
mod ios_back_gesture;
mod ios_bars;
#[cfg(target_os = "ios")]
mod ios_import;
mod ios_keyboard;
#[cfg(target_os = "ios")]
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
use std::sync::Mutex;
use tauri::Manager;

#[tauri::command]
fn mac_update_version(app: tauri::AppHandle) -> Option<String> {
    #[cfg(target_os = "linux")]
    std::env::var_os("APPIMAGE")?;
    cfg!(all(desktop, not(debug_assertions), not(feature = "app-store")))
        .then(|| app.package_info().version.to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default();
    #[cfg(target_os = "android")]
    let builder = builder.plugin(tauri_plugin_plip_google::init());
    #[cfg(all(desktop, not(feature = "app-store")))]
    let builder = builder
        .plugin(desktop_update::plugin())
        .plugin(tauri_plugin_process::init());
    builder
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_opener::Builder::new().open_js_links_on_click(false).build())
        .manage(EdgeTtsState::default())
        .setup(|app| {
            #[cfg(target_os = "ios")]
            {
                ios_audiobook::attach(app.handle());
                ios_import::attach(app.handle());
            }
            let app_dir = app
                .path()
                .app_data_dir()
                .map_err(|e| format!("无法获取应用数据目录: {e}"))?;
            #[cfg(not(feature = "app-store"))]
            let zlib_account = zlib_account::Account::new(&app.config().identifier, app_dir.clone());
            let conn = init_db(app_dir)?;
            #[cfg(not(feature = "app-store"))]
            app.manage(zlib_account);
            app.manage(DbState(Mutex::new(conn)));
            if let Some(main_win) = app.get_webview_window("main") {
                ios_bars::apply_ios_system_bars(&main_win, 255, 255, 255, false);
                ios_keyboard::observe(&main_win);
                #[cfg(target_os = "ios")]
                ios_private_shelf::observe(&main_win);
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::Destroyed = event {
                window.state::<EdgeTtsState>().shutdown();
            }
        })
        .invoke_handler(tauri::generate_handler![
            apple_account::apple_account_action,
            mac_update_version,
            db::db_save_book_with_chapters,
            db::db_get_all_books,
            db::db_update_book,
            db::db_delete_book,
            db::db_save_original_pdf,
            db::db_get_original_pdf,
            db::db_get_chapters_for_book,
            db::db_get_chapter,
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
            ios_private_shelf::ios_unlock_private_shelf,
            #[cfg(target_os = "ios")]
            ios_private_shelf::ios_lock_private_shelf,
            #[cfg(target_os = "ios")]
            ios_audiobook::ios_audiobook_command,
            #[cfg(target_os = "ios")]
            ios_import::ios_import_list,
            #[cfg(target_os = "ios")]
            ios_import::ios_import_read,
            #[cfg(target_os = "ios")]
            ios_import::ios_import_finish,
            webdav::webdav_list,
            webdav::webdav_download,
            cloud_import::cloud_share_download,
            rag::rag_index_book,
            rag::rag_index_all_books,
            rag::rag_get_stats,
            rag::rag_get_chunks_for_embedding,
            rag::rag_save_embeddings,
            rag::rag_search,
            rag::rag_source_texts,
            edge_tts::edge_tts_status,
            edge_tts::edge_tts_synthesize,
            fs_bridge::read_book_file,
            book_conversion::book_conversion_support,
            book_conversion::convert_book_file,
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
        .expect("error while building Plip")
        .run(|_app, _event| {
            #[cfg(target_os = "ios")]
            if let tauri::RunEvent::Opened { urls } = _event {
                for url in &urls {
                    ios_import::open(url);
                }
            }
        });
}
