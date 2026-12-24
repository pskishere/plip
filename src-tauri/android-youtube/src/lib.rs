//! The YouTube sign-in window for the Android build.
//!
//! The desktop build signs in through the system browser and lifts the
//! session out of a local browser afterwards. A phone has neither: the
//! browser's cookies belong to another app and cannot be read. So the
//! mobile build opens a window of its own, signs in there, and hands the
//! cookies of that window back to the app.
//!
//! The window lives in the plugin's Android module, so it needs nothing
//! from the app's own Android project.

use tauri::{
    plugin::{Builder, PluginHandle, TauriPlugin},
    Manager, Runtime,
};

/// The handle of the plugin, so the app can open the sign-in window.
pub struct YoutubeSignIn<R: Runtime>(pub PluginHandle<R>);

/// Register the plugin.
pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("plip-youtube")
        .setup(|app, api| {
            let handle =
                api.register_android_plugin("com.pskishere.plip.youtube", "YoutubeSignInPlugin")?;
            app.manage(YoutubeSignIn(handle));
            Ok(())
        })
        .build()
}
