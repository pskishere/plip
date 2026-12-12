//! Loading the sherpa-onnx runtime together with the ONNX Runtime it needs.
//!
//! The speech modules (offline recogniser, offline voice) share one
//! installation: the sherpa-onnx library lives in the runtime directory
//! next to the ONNX Runtime that belongs to it.
//!
//! The ONNX Runtime has to be loaded first, and it has to stay loaded. The
//! sherpa library reaches for it by name, and Windows binds a library to
//! the copy of a dependency that is already in the process — which would
//! be the older `onnxruntime.dll` from the system directory if that one
//! were picked up. A runtime that cannot talk to its ONNX Runtime runs on
//! a null interface and takes the app down with it, so the right copy is
//! loaded up front and kept for the life of the process.

use std::path::Path;

/// The name of the sherpa-onnx library on Windows.
#[cfg(target_os = "windows")]
const SHERPA_LIBRARY: &str = "sherpa-onnx-c-api.dll";
/// The name of the sherpa-onnx library on macOS.
#[cfg(target_os = "macos")]
const SHERPA_LIBRARY: &str = "libsherpa-onnx-c-api.dylib";
/// The name of the sherpa-onnx library on Android, where the package ships
/// it and the linker resolves it by name.
#[cfg(target_os = "android")]
const SHERPA_LIBRARY: &str = "libsherpa-onnx-c-api.so";

/// The ONNX Runtime libraries that sit next to the sherpa library.
#[cfg(target_os = "windows")]
const ONNX_LIBRARIES: [&str; 2] = ["onnxruntime_providers_shared.dll", "onnxruntime.dll"];

/// Load the sherpa-onnx library from the runtime directory.
pub fn load(dir: &Path) -> Result<libloading::Library, String> {
    #[cfg(target_os = "windows")]
    {
        let path = dir.join(SHERPA_LIBRARY);
        if !path.is_file() {
            return Err("未安装本地语音运行时，请先下载离线语音包".to_owned());
        }
        load_windows(&path)
    }
    #[cfg(target_os = "macos")]
    {
        let path = dir.join(SHERPA_LIBRARY);
        if !path.is_file() {
            return Err("未安装本地语音运行时，请先下载离线语音包".to_owned());
        }
        load_unix(&path)
    }
    #[cfg(target_os = "android")]
    {
        // The library ships with the package and is already linked into the
        // process, so it is opened by name and not from a directory.
        let _ = dir;
        load_unix(Path::new(SHERPA_LIBRARY))
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "android")))]
    {
        let _ = dir;
        Err("当前平台暂不支持本地语音。".to_owned())
    }
}

/// Load the library on macOS and Android.
///
/// The ONNX Runtime sits next to the sherpa library and is found through the
/// loader's own search path, so no extra handling is needed here.
#[cfg(any(target_os = "macos", target_os = "android"))]
fn load_unix(path: &Path) -> Result<libloading::Library, String> {
    // SAFETY: the path points at the runtime the app installed itself (or,
    // on Android, at the library the package ships).
    unsafe { libloading::Library::new(path) }
        .map_err(|error| format!("加载 sherpa-onnx 运行库失败: {error}"))
}

/// Load the library with its dependencies taken from the runtime directory.
#[cfg(target_os = "windows")]
fn load_windows(path: &Path) -> Result<libloading::Library, String> {
    use libloading::os::windows::{
        Library as WindowsLibrary, LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR,
        LOAD_LIBRARY_SEARCH_SYSTEM32,
    };
    let flags = LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_SYSTEM32;
    if let Some(dir) = path.parent() {
        for dependency in ONNX_LIBRARIES {
            let candidate = dir.join(dependency);
            if !candidate.is_file() {
                continue;
            }
            // SAFETY: the flags only restrict where the dependencies of the
            // library are found.
            if let Ok(library) = unsafe { WindowsLibrary::load_with_flags(&candidate, flags) } {
                // The handle is kept for the life of the process. Releasing
                // it would unload the ONNX Runtime again, and the sherpa
                // library would then bind to another copy of it.
                std::mem::forget(library);
            }
        }
    }
    // SAFETY: the flags only restrict where the dependencies are found.
    unsafe { WindowsLibrary::load_with_flags(path, flags) }
        .map(libloading::Library::from)
        .map_err(|error| format!("加载 sherpa-onnx 运行库失败: {error}"))
}
