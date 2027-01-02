#[cfg(target_os = "macos")]
fn build_apple_bridges() {
    use std::{
        env,
        path::{Path, PathBuf},
        process::Command,
    };

    let target_os = env::var("CARGO_CFG_TARGET_OS").expect("Cargo target OS");
    let arch = match env::var("CARGO_CFG_TARGET_ARCH").as_deref() {
        Ok("aarch64") => "arm64",
        Ok("x86_64") => "x86_64",
        _ => return,
    };
    let (sdk, target) = match target_os.as_str() {
        "ios" if env::var("CARGO_CFG_TARGET_ABI").as_deref() == Ok("sim") => (
            "iphonesimulator",
            format!("{arch}-apple-ios15.0-simulator"),
        ),
        "ios" => ("iphoneos", format!("{arch}-apple-ios15.0")),
        "macos" => ("macosx", format!("{arch}-apple-macosx12.0")),
        _ => return,
    };

    let mut sources = Vec::new();
    if target_os == "ios" {
        sources.push("apple-account/IOSBackGesture.swift");
        sources.push("apple-account/IOSMobileNative.swift");
        sources.push("apple-account/IOSBackgroundActivity.swift");
        sources.push("apple-account/IOSReaderSelection.swift");
        sources.push("apple-account/IOSReaderWebView.swift");
        sources.push("apple-account/IOSAudiobook.swift");
        sources.push("apple-account/IOSVideoBackground.swift");
        sources.push("apple-account/IOSLocalMT.swift");
        sources.push("apple-account/IOSModelDownloads.swift");
        sources.push("apple-account/IOSPrivateShelf.swift");
        sources.push("apple-account/IOSGoogleSignIn.swift");
        sources.push("apple-account/IOSChatGptSignIn.swift");
        if env::var_os("CARGO_FEATURE_APP_STORE").is_none() {
            sources.push("apple-account/IOSYoutubeSignIn.swift");
        }
        sources.push("apple-account/IOSMemory.swift");
        sources.push("apple-account/IOSMicRecorder.swift");
        sources.push("apple-account/AppleVisionOcr.swift");
    } else if target_os == "macos" {
        sources.push("apple-account/MacBackgroundActivity.swift");
        sources.push("apple-account/MacPrivateShelf.swift");
        sources.push("apple-account/MacMicRecorder.swift");
        sources.push("apple-account/MacVideoFrame.swift");
        sources.push("apple-account/MacAudioDecode.swift");
        sources.push("apple-account/MacReaderWebView.swift");
        sources.push("apple-account/AppleVisionOcr.swift");
    }
    let out = PathBuf::from(env::var_os("OUT_DIR").expect("Cargo build output"));
    let sdk_path = Command::new("xcrun")
        .args(["--sdk", sdk, "--show-sdk-path"])
        .output()
        .expect("Find Apple SDK");
    assert!(sdk_path.status.success(), "Could not find the {sdk} SDK");
    let sdk_path = String::from_utf8(sdk_path.stdout).expect("SDK path");
    let swift_path = Command::new("xcrun")
        .args(["--sdk", sdk, "--find", "swiftc"])
        .output()
        .expect("Find Swift compiler");
    assert!(swift_path.status.success(), "Could not find swiftc");
    let swift_path = String::from_utf8(swift_path.stdout).expect("Swift compiler path");
    let swift_libraries = Path::new(swift_path.trim())
        .parent()
        .and_then(Path::parent)
        .expect("Swift toolchain directory")
        .join("lib/swift")
        .join(sdk);

    for source in &sources {
        println!("cargo:rerun-if-changed={source}");
    }

    let llama_slice = (target_os == "ios" && arch == "arm64").then(|| {
        PathBuf::from(env::var_os("CARGO_MANIFEST_DIR").expect("Manifest dir"))
            .join("gen/apple/Externals/llama.xcframework")
            .join(if sdk == "iphonesimulator" {
                "ios-arm64-simulator"
            } else {
                "ios-arm64"
            })
    });
    let mut swift = Command::new("xcrun");
    swift
        .args([
            "--sdk",
            sdk,
            "swiftc",
            "-sdk",
            sdk_path.trim(),
            "-target",
            &target,
        ])
        .args([
            "-module-name",
            "PlipAppleAccount",
            "-parse-as-library",
            "-emit-library",
            "-static",
        ]);
    if let Some(slice) = llama_slice {
        let binary = slice.join("llama.framework/llama");
        println!("cargo:rerun-if-changed={}", binary.display());
        if binary.is_file() {
            swift.arg("-F").arg(&slice);
            println!("cargo:rustc-link-search=framework={}", slice.display());
            println!("cargo:rustc-link-lib=framework=llama");
            println!("cargo:rustc-link-lib=framework=Accelerate");
            println!("cargo:rustc-link-lib=framework=Metal");
            println!("cargo:rustc-link-lib=c++");
        }
    }
    swift
        .args(sources)
        .arg("-o")
        .arg(out.join("libPlipAppleAccount.a"));
    assert!(
        swift.status().expect("Run swiftc").success(),
        "Could not compile the Apple bridges"
    );

    println!("cargo:rustc-link-search=native={}", out.display());
    println!(
        "cargo:rustc-link-search=native={}/usr/lib/swift",
        sdk_path.trim()
    );
    println!("cargo:rustc-link-lib=static=PlipAppleAccount");
    println!(
        "cargo:rustc-link-search=native={}",
        swift_libraries.display()
    );
    println!("cargo:rustc-link-lib=framework=AVFoundation");
    println!("cargo:rustc-link-lib=framework=CoreMedia");
    println!("cargo:rustc-link-lib=framework=NaturalLanguage");
    println!("cargo:rustc-link-lib=framework=Vision");
    println!("cargo:rustc-link-lib=framework=ImageIO");
    if target_os == "ios" {
        println!("cargo:rustc-link-lib=framework=UIKit");
        println!("cargo:rustc-link-lib=framework=WebKit");
        println!("cargo:rustc-link-lib=framework=MediaPlayer");
        println!("cargo:rustc-link-lib=framework=LocalAuthentication");
        println!("cargo:rustc-link-lib=framework=SafariServices");
    } else if target_os == "macos" {
        println!("cargo:rustc-link-arg=-Wl,-rpath,/usr/lib/swift");
        println!("cargo:rustc-link-lib=framework=AppKit");
        println!("cargo:rustc-link-lib=framework=ImageIO");
        println!("cargo:rustc-link-lib=framework=WebKit");
        println!("cargo:rustc-link-lib=framework=LocalAuthentication");
        println!("cargo:rustc-link-lib=framework=AuthenticationServices");
    }
    if target_os == "ios" {
        println!("cargo:rustc-link-lib=framework=AuthenticationServices");
    }

    if target_os == "ios" {
        // The offline voice runtime ships in two slices: one for the
        // phone and one for the simulator. A simulator build has to use
        // its own slice, because the phone's objects cannot be linked
        // into a simulator binary.
        let manifest_dir = PathBuf::from(env::var_os("CARGO_MANIFEST_DIR").expect("Manifest dir"));
        let is_simulator = env::var("CARGO_CFG_TARGET_ABI").as_deref() == Ok("sim");
        let sherpa_dir = if is_simulator {
            manifest_dir.join("gen/apple/Externals/sherpa-ios-simulator")
        } else {
            manifest_dir.join("gen/apple/Externals/sherpa-ios-arm64")
        };
        let sherpa_lib = sherpa_dir.join("libsherpa-onnx-ios.a");
        let ort_lib = sherpa_dir.join("libonnxruntime.a");
        println!("cargo:rerun-if-changed={}", sherpa_lib.display());
        println!("cargo:rerun-if-changed={}", ort_lib.display());
        if sherpa_lib.is_file() && ort_lib.is_file() {
            println!("cargo:rustc-cfg=plip_ios_sherpa_static");
            println!("cargo:rustc-link-search=native={}", sherpa_dir.display());
            println!("cargo:rustc-link-lib=static:-bundle=sherpa-onnx-ios");
            println!("cargo:rustc-link-lib=static:-bundle=onnxruntime");
            println!("cargo:rustc-link-lib=c++");
            println!("cargo:rustc-link-lib=framework=Foundation");
            println!("cargo:rustc-link-lib=framework=Accelerate");
            println!("cargo:rustc-link-lib=framework=CoreML");
        }
    }
}

fn emit_app_build_env() {
    use std::{env, fs, path::PathBuf};

    println!("cargo:rerun-if-env-changed=PLIP_UPDATE_BUILD");
    println!("cargo:rerun-if-changed=tauri.conf.json");

    let valid_build = |raw: &str| -> Option<String> {
        let trimmed = raw.trim();
        if !trimmed.is_empty()
            && !trimmed.starts_with('0')
            && trimmed.len() <= 9
            && trimmed.bytes().all(|b| b.is_ascii_digit())
        {
            Some(trimmed.to_string())
        } else {
            None
        }
    };

    if let Ok(from_env) = env::var("PLIP_UPDATE_BUILD") {
        if let Some(build) = valid_build(&from_env) {
            println!("cargo:rustc-env=PLIP_APP_BUILD={build}");
            return;
        }
    }

    let conf_path = PathBuf::from(env::var_os("CARGO_MANIFEST_DIR").expect("Manifest dir"))
        .join("tauri.conf.json");
    if let Ok(content) = fs::read_to_string(&conf_path) {
        let search_slice = content
            .find("\"iOS\"")
            .map(|idx| &content[idx..])
            .unwrap_or(&content);
        if let Some(key_idx) = search_slice.find("\"bundleVersion\"") {
            let after_key = &search_slice[key_idx + "\"bundleVersion\"".len()..];
            if let Some(colon_idx) = after_key.find(':') {
                let after_colon = after_key[colon_idx + 1..].trim_start();
                if let Some(rest) = after_colon.strip_prefix('"') {
                    if let Some(end_quote) = rest.find('"') {
                        if let Some(build) = valid_build(&rest[..end_quote]) {
                            println!("cargo:rustc-env=PLIP_APP_BUILD={build}");
                        }
                    }
                }
            }
        }
    }
}

fn main() {
    println!("cargo:rustc-check-cfg=cfg(plip_ios_sherpa_static)");
    emit_app_build_env();
    #[cfg(target_os = "macos")]
    build_apple_bridges();
    tauri_build::build();
}
