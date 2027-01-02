//! The embedded "original web page" browser for the Android build.
//!
//! Desktop Tauri can attach a child `Webview` to the main window and iOS can
//! add a `WKWebView` subview. Android's Tauri runtime has no equivalent API,
//! so this plugin adds a plain Android `WebView` on top of the main content
//! frame and positions it to match the placeholder in the reader UI.

use tauri::{
    plugin::{Builder, PluginHandle, TauriPlugin},
    Manager, Runtime,
};

/// Handle used by the reader commands to drive the embedded browser.
pub struct ReaderBrowser<R: Runtime>(pub PluginHandle<R>);

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("plip-reader-browser")
        .setup(|app, api| {
            let handle = api.register_android_plugin(
                "com.pskishere.plip.reader",
                "ReaderBrowserPlugin",
            )?;
            app.manage(ReaderBrowser(handle));
            Ok(())
        })
        .build()
}
