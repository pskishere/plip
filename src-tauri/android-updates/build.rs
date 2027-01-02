fn main() {
    tauri_plugin::Builder::new(&["info", "check", "download", "install"])
        .android_path("android")
        .build();
}
