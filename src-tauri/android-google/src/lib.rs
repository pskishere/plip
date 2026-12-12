use tauri::{
    plugin::{Builder, PluginHandle, TauriPlugin},
    Manager, Runtime,
};

pub struct GoogleSignIn<R: Runtime>(pub PluginHandle<R>);

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("plip-google")
        .setup(|app, api| {
            let handle =
                api.register_android_plugin("com.pskishere.plip.google", "GoogleSignInPlugin")?;
            app.manage(GoogleSignIn(handle));
            Ok(())
        })
        .build()
}
