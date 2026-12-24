use tauri::{
    plugin::{Builder, TauriPlugin},
    Runtime,
};

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("plip-android-update")
        .setup(|_, api| {
            api.register_android_plugin("com.pskishere.plip.updates", "AndroidUpdatePlugin")?;
            Ok(())
        })
        .build()
}
