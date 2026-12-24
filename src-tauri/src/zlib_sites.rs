use std::sync::LazyLock;
use tauri_plugin_opener::OpenerExt;

static SITES: LazyLock<Vec<String>> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../shared/zlib-sites.json"))
        .expect("invalid Z-Library sites")
});

pub fn site_host(site: Option<&str>) -> Result<&'static str, &'static str> {
    match site {
        None => Ok(&SITES[0]),
        Some(host) => SITES
            .iter()
            .find(|s| s.as_str() == host)
            .map(String::as_str)
            .ok_or("invalid_site"),
    }
}

#[tauri::command]
pub fn zlib_open_registration(app: tauri::AppHandle) -> Result<(), &'static str> {
    app.opener()
        .open_url("https://z-lib.sk/", Some("inAppBrowser"))
        .map_err(|_| "registration_open_failed")
}
