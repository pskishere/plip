use std::cmp::Ordering;
use tauri_plugin_updater::{Builder, Config};

fn parse_build(value: &str) -> Option<u32> {
    if value.starts_with('0') || value.len() > 9 || !value.bytes().all(|byte| byte.is_ascii_digit())
    {
        return None;
    }
    value.parse().ok()
}

#[cfg(target_os = "macos")]
fn bundle_build() -> Option<u32> {
    let executable = std::env::current_exe().ok()?;
    let info = executable.parent()?.parent()?.join("Info.plist");
    let plist = plist::Value::from_file(info).ok()?;
    parse_build(plist.as_dictionary()?.get("CFBundleVersion")?.as_string()?)
}

pub fn current_build() -> Option<u32> {
    let build = option_env!("PLIP_UPDATE_BUILD")
        .and_then(parse_build)
        .or_else(|| option_env!("PLIP_APP_BUILD").and_then(parse_build));
    #[cfg(target_os = "macos")]
    let build = bundle_build().or(build);
    build
}

pub fn plugin<R: tauri::Runtime>() -> tauri::plugin::TauriPlugin<R, Config> {
    let build = current_build();

    let mut builder = Builder::new().default_version_comparator(move |current, release| {
        match release.version.cmp_precedence(&current) {
            Ordering::Greater => true,
            Ordering::Less => false,
            Ordering::Equal => release
                .version
                .build
                .as_str()
                .strip_prefix("build.")
                .and_then(parse_build)
                .zip(build)
                .is_some_and(|(next, installed)| next > installed),
        }
    });
    if let Some(build) = build {
        builder = builder
            .header("x-plip-update-build", build.to_string())
            .expect("valid update build header");
    }
    builder.build()
}
