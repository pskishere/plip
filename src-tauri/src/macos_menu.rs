use tauri::AppHandle;

#[cfg(target_os = "macos")]
use tauri::menu::{
    AboutMetadata, Menu, PredefinedMenuItem as Item, Submenu, HELP_SUBMENU_ID, WINDOW_SUBMENU_ID,
};
#[cfg(all(target_os = "macos", debug_assertions))]
use tauri::menu::MenuItem;

#[cfg(all(target_os = "macos", debug_assertions))]
pub const RELOAD_MENU_ID: &str = "plip.reload";

#[cfg(target_os = "macos")]
pub fn install_default_menu(app: &AppHandle) {
    if let Ok(menu) = localized_menu(app, "zh-CN") {
        let _ = app.set_menu(menu);
    }
}

#[tauri::command]
pub fn sync_macos_menu(app: AppHandle, locale: String) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let menu = localized_menu(&app, &locale).map_err(|error| error.to_string())?;
        app.set_menu(menu).map_err(|error| error.to_string())?;
    }
    #[cfg(not(target_os = "macos"))]
    let _ = (app, locale);
    Ok(())
}

#[cfg(target_os = "macos")]
fn localized_menu(app: &AppHandle, locale: &str) -> tauri::Result<Menu<tauri::Wry>> {
    let tr = |simplified, traditional, japanese, english| match locale {
        "zh-TW" => traditional,
        "ja" => japanese,
        "en" => english,
        _ => simplified,
    };
    let app_name = "Plip";
    let about = tr(
        "关于 Plip",
        "關於 Plip",
        "Plipについて",
        "About Plip",
    );
    let hide = tr(
        "隐藏 Plip",
        "隱藏 Plip",
        "Plipを非表示",
        "Hide Plip",
    );
    let quit = tr(
        "退出 Plip",
        "結束 Plip",
        "Plipを終了",
        "Quit Plip",
    );
    let about_metadata = AboutMetadata {
        name: Some(app_name.into()),
        version: Some(app.package_info().version.to_string()),
        copyright: app.config().bundle.copyright.clone(),
        authors: app.config().bundle.publisher.clone().map(|name| vec![name]),
        ..Default::default()
    };
    let close_window = tr("关闭窗口", "關閉視窗", "ウインドウを閉じる", "Close Window");

    let application = Submenu::with_items(
        app,
        app_name,
        true,
        &[
            &Item::about(app, Some(about), Some(about_metadata))?,
            &Item::separator(app)?,
            &Item::services(app, Some(tr("服务", "服務", "サービス", "Services")))?,
            &Item::separator(app)?,
            &Item::hide(app, Some(hide))?,
            &Item::hide_others(
                app,
                Some(tr(
                    "隐藏其他应用",
                    "隱藏其他項目",
                    "ほかを非表示",
                    "Hide Others",
                )),
            )?,
            &Item::separator(app)?,
            &Item::quit(app, Some(quit))?,
        ],
    )?;
    let file = Submenu::with_items(
        app,
        tr("文件", "檔案", "ファイル", "File"),
        true,
        &[&Item::close_window(app, Some(close_window))?],
    )?;
    let edit = Submenu::with_items(
        app,
        tr("编辑", "編輯", "編集", "Edit"),
        true,
        &[
            &Item::undo(app, Some(tr("撤销", "還原", "取り消す", "Undo")))?,
            &Item::redo(app, Some(tr("重做", "重做", "やり直す", "Redo")))?,
            &Item::separator(app)?,
            &Item::cut(app, Some(tr("剪切", "剪下", "カット", "Cut")))?,
            &Item::copy(app, Some(tr("复制", "拷貝", "コピー", "Copy")))?,
            &Item::paste(app, Some(tr("粘贴", "貼上", "ペースト", "Paste")))?,
            &Item::select_all(app, Some(tr("全选", "全選", "すべてを選択", "Select All")))?,
        ],
    )?;
    #[cfg(debug_assertions)]
    let reload_item = MenuItem::with_id(
        app,
        RELOAD_MENU_ID,
        tr("重新加载", "重新載入", "再読み込み", "Reload"),
        true,
        Some("CmdOrCtrl+R"),
    )?;
    let fullscreen_item = Item::fullscreen(
        app,
        Some(tr(
            "切换全屏",
            "切換全螢幕",
            "フルスクリーン切替",
            "Toggle Full Screen",
        )),
    )?;
    #[cfg(debug_assertions)]
    let view = Submenu::with_items(
        app,
        tr("显示", "顯示", "表示", "View"),
        true,
        &[&reload_item, &Item::separator(app)?, &fullscreen_item],
    )?;
    #[cfg(not(debug_assertions))]
    let view = Submenu::with_items(
        app,
        tr("显示", "顯示", "表示", "View"),
        true,
        &[&fullscreen_item],
    )?;
    let window = Submenu::with_id_and_items(
        app,
        WINDOW_SUBMENU_ID,
        tr("窗口", "視窗", "ウインドウ", "Window"),
        true,
        &[
            &Item::minimize(app, Some(tr("最小化", "縮到最小", "しまう", "Minimize")))?,
            &Item::maximize(app, Some(tr("缩放", "縮放", "拡大／縮小", "Zoom")))?,
            &Item::separator(app)?,
            &Item::close_window(app, Some(close_window))?,
        ],
    )?;
    let help = Submenu::with_id_and_items(
        app,
        HELP_SUBMENU_ID,
        tr("帮助", "輔助說明", "ヘルプ", "Help"),
        true,
        &[],
    )?;
    Menu::with_items(app, &[&application, &file, &edit, &view, &window, &help])
}
