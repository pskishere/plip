#[cfg(target_os = "windows")]
use super::engine::{load_windows_library, WINDOWS_RUNTIME_LIBRARIES};
#[cfg(target_os = "android")]
use super::engine::resident_library;
use super::*;
#[cfg(any(plip_ios_sherpa_static, target_os = "windows", target_os = "android"))]
use crate::local_tts::memory::*;
use crate::local_tts::qwen3;
use crate::local_tts::{LocalTtsProgress, LocalTtsStatus};
use std::path::Path;
#[cfg(any(plip_ios_sherpa_static, target_os = "windows", target_os = "android"))]
use std::path::PathBuf;
#[cfg(target_os = "macos")]
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tauri::{AppHandle, Emitter, Manager};

fn emit_progress(app: &AppHandle, stage: &str, progress: f32, message: &str) {
    let payload = LocalTtsProgress {
        stage: stage.to_string(),
        progress: progress.clamp(0.0, 1.0),
        message: message.to_string(),
    };
    let state = app.state::<LocalTtsState>();
    if let Ok(mut progress) = state.progress.lock() {
        *progress = Some(payload.clone());
    }
    let _ = app.emit("local-tts-download-progress", payload);
}

#[cfg(not(plip_ios_sherpa_static))]
async fn download_verified(
    app: &AppHandle,
    asset: &crate::model_download::AssetSpec,
    dest: &Path,
    spec: &crate::download_progress::DownloadSpec<'_>,
) -> Result<(), String> {
    let stage = spec.stage;
    crate::model_download::download_verified_asset(app, asset, dest, spec, |frac, message| {
        emit_progress(app, stage, frac, message)
    })
    .await
}

#[cfg(any(plip_ios_sherpa_static, target_os = "windows", target_os = "android"))]
struct DownloadAsset {
    filename: &'static str,
    spec: &'static crate::model_download::AssetSpec,
}

// Pin the upstream release digests, including for files reused from a prior attempt.
#[cfg(any(plip_ios_sherpa_static, target_os = "windows", target_os = "android"))]
fn zipvoice_model_asset(spec: &'static ZipVoiceModelSpec) -> DownloadAsset {
    DownloadAsset {
        filename: "zipvoice.tar.bz2",
        spec: spec.asset,
    }
}

#[cfg(any(plip_ios_sherpa_static, target_os = "windows", target_os = "android"))]
const ZIPVOICE_VOCODER: DownloadAsset = DownloadAsset {
    filename: "vocos_24khz.onnx",
    spec: &crate::model_download::ASSET_ZIPVOICE_VOCODER,
};

#[cfg(plip_ios_sherpa_static)]
async fn download_ios_asset(
    app: &AppHandle,
    staging: &Path,
    asset: &DownloadAsset,
    slot: usize,
    total_bytes: u64,
    counters: Arc<Mutex<[u64; 2]>>,
) -> Result<(), String> {
    let path = staging.join(asset.filename);
    let reporter = app.clone();
    let size = asset.spec.size;
    let progress_counters = Arc::clone(&counters);
    let progress = move |received: u64, _: u64| {
        let received = received.min(size);
        if let Ok(mut counts) = progress_counters.lock() {
            if received <= counts[slot]
                || (received != size && received - counts[slot] < 512 * 1024)
            {
                return;
            }
            counts[slot] = received;
            let downloaded = counts.iter().sum::<u64>();
            let total = total_bytes.max(1);
            emit_progress(
                &reporter,
                "model",
                0.02 + 0.88 * downloaded as f32 / total as f32,
                &format!(
                    "正在下载离线语音（{:.1} / {:.1} MB）…",
                    downloaded as f32 / 1_048_576.0,
                    total as f32 / 1_048_576.0
                ),
            );
        }
    };
    let candidates = crate::model_download::resolve_candidates(app, asset.spec).await;
    let mut last_error = "离线语音下载失败：没有可用的下载源".to_string();
    for (idx, candidate) in candidates.iter().enumerate() {
        if idx > 0 {
            let _ = std::fs::remove_file(path.with_extension("resume"));
            if let Ok(mut counts) = counters.lock() {
                counts[slot] = 0;
            }
        }
        match crate::ios_model_downloads::download(&candidate.url, &path, progress.clone()).await
        {
            Ok(()) => {
                progress(size, size);
                return Ok(());
            }
            Err(error) => {
                last_error = error;
                if idx == 0 {
                    crate::model_download::invalidate_probe_cache();
                }
            }
        }
    }
    Err(last_error)
}

#[cfg(plip_ios_sherpa_static)]
fn verify_ios_asset(staging: &Path, asset: &DownloadAsset) -> Result<(), String> {
    let path = staging.join(asset.filename);
    match verify_download(&path, asset.spec.size, asset.spec.sha256) {
        Ok(true) => Ok(()),
        Ok(false) => {
            let _ = std::fs::remove_file(&path);
            Err("离线语音下载不完整，请重新下载".to_string())
        }
        Err(error) => Err(format!("读取离线语音失败: {error}")),
    }
}

#[cfg(any(plip_ios_sherpa_static, target_os = "windows", target_os = "android"))]
fn verify_download(path: &Path, size: u64, expected: &str) -> std::io::Result<bool> {
    use sha2::{Digest, Sha256};
    let mut file = std::fs::File::open(path)?;
    if file.metadata()?.len() != size {
        return Ok(false);
    }
    let mut hash = Sha256::new();
    std::io::copy(&mut file, &mut hash)?;
    Ok(format!("{:x}", hash.finalize()) == expected)
}

#[cfg(plip_ios_sherpa_static)]
async fn install_ios(app: &AppHandle, base: &Path) -> Result<(), String> {
    let staging = ios_install_dir(base);
    std::fs::create_dir_all(&staging).map_err(|e| e.to_string())?;
    let pending = staging.join("pending");
    std::fs::write(&pending, b"1").map_err(|e| e.to_string())?;

    let result = async {
        let spec = selected_model_variant(base);
        // A phone that cannot hold the model should not download it in the first place.
        let (weight_bytes, quantized) = spec_weight_bytes(spec);
        ensure_memory_budget(weight_bytes, quantized)?;
        let model_asset = zipvoice_model_asset(spec);
        let model = model_dir_for(base, spec);
        let vocoder = model.join(ZIPVOICE_VOCODER.filename);
        let existing_vocoder = existing_vocoder_path(base);
        let needs_model = !zipvoice_model_files_ready(&model);
        let needs_vocoder = !vocoder.is_file() && existing_vocoder.is_none();
        let counters = Arc::new(Mutex::new([
            if needs_model { 0 } else { model_asset.spec.size },
            if needs_vocoder {
                0
            } else {
                ZIPVOICE_VOCODER.spec.size
            },
        ]));
        emit_progress(app, "model", 0.02, "正在准备下载离线语音…");

        let total_bytes = model_asset.spec.size + ZIPVOICE_VOCODER.spec.size;
        // Schedule both system transfers before waiting for either of them.
        // This allows the two files to finish downloading while iOS suspends Plip.
        let (model_result, vocoder_result) = tokio::join!(
            async {
                if needs_model {
                    download_ios_asset(app, &staging, &model_asset, 0, total_bytes, counters.clone())
                        .await
                } else {
                    Ok(())
                }
            },
            async {
                if needs_vocoder {
                    download_ios_asset(app, &staging, &ZIPVOICE_VOCODER, 1, total_bytes, counters.clone())
                        .await
                } else {
                    Ok(())
                }
            },
        );
        model_result?;
        vocoder_result?;
        let _activity = crate::ios_model_downloads::InstallationActivity::begin();
        emit_progress(app, "verify", 0.93, "正在校验离线语音…");

        let staging = staging.clone();
        let reporter = app.clone();
        tauri::async_runtime::spawn_blocking(move || {
            if needs_model {
                verify_ios_asset(&staging, &model_asset)?;
            }
            if needs_vocoder {
                verify_ios_asset(&staging, &ZIPVOICE_VOCODER)?;
            }
            emit_progress(&reporter, "model", 0.95, "正在安装离线语音…");
            let finalize = (|| -> std::io::Result<()> {
                if needs_model {
                    let unpacked = staging.join("unpacked");
                    remove_dir_if_present(&unpacked)?;
                    std::fs::create_dir_all(&unpacked)?;
                    let file = std::fs::File::open(staging.join(model_asset.filename))?;
                    let decoder = bzip2::read::MultiBzDecoder::new(file);
                    tar::Archive::new(decoder).unpack(&unpacked)?;
                    let complete_model = unpacked.join(spec.dir_name);
                    if !zipvoice_model_files_ready(&complete_model) {
                        return Err(std::io::Error::new(
                            std::io::ErrorKind::InvalidData,
                            "ZipVoice",
                        ));
                    }
                    // Keep a corrupt or interrupted extraction out of the installed directory.
                    remove_dir_if_present(&model)?;
                    std::fs::rename(&complete_model, &model)?;
                }
                if needs_vocoder {
                    std::fs::rename(staging.join(ZIPVOICE_VOCODER.filename), &vocoder)?;
                } else if !vocoder.is_file() {
                    if let Some(src) = existing_vocoder {
                        std::fs::copy(src, &vocoder)?;
                    }
                }
                Ok(())
            })();
            finalize.map_err(|error| format!("安装离线语音失败: {error}"))
        })
        .await
        .map_err(|e| e.to_string())?
    }
    .await;

    // On process termination this marker survives and the next launch reattaches.
    let _ = std::fs::remove_file(pending);
    if result.is_ok() {
        let _ = std::fs::remove_dir_all(staging);
    }
    result
}

#[cfg(any(plip_ios_sherpa_static, target_os = "windows", target_os = "android"))]
fn remove_dir_if_present(path: &Path) -> std::io::Result<()> {
    match std::fs::remove_dir_all(path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        result => result,
    }
}

pub fn status(app: &AppHandle, state: &LocalTtsState) -> LocalTtsStatus {
    let qwen3_supported = qwen3::is_supported();
    let base = match base_dir(app) {
        Ok(b) => b,
        Err(e) => {
            return LocalTtsStatus {
                supported: true,
                ready: false,
                installing: false,
                runtime_ready: false,
                model_ready: false,
                removable: false,
                custom_prompt_ready: false,
                qwen3_supported,
                model_variant: MODEL_VARIANTS[0].id.to_string(),
                installed_variants: Vec::new(),
                message: e,
                progress: None,
            };
        }
    };
    let selection = selected_model_selection(&base);
    let custom_prompt_ready = custom_prompt_path(&base).is_file();
    let installing = state.installing.load(Ordering::SeqCst);
    let (supported, runtime_ready, model_ready, ready, message) = match selection {
        ModelVariantSelection::Qwen3 => {
            let runtime_ready = qwen3::is_runtime_ready(&base);
            let model_ready = qwen3::is_model_ready(&base);
            let ready = runtime_ready && model_ready;
            let runtime_mb: u32 = if runtime_ready {
                0
            } else if cfg!(target_os = "windows") {
                21
            } else {
                7
            };
            let model_mb = if model_ready { 0 } else { qwen3::QWEN3_APPROX_MB };
            let needed_mb = model_mb + runtime_mb;
            let message = if installing {
                "正在下载离线语音…".to_string()
            } else if ready {
                "本机 Qwen3 离线语音已就绪".to_string()
            } else {
                format!("需下载 Qwen3 离线语音模型（约 {needed_mb} MB）")
            };
            (true, runtime_ready, model_ready, ready, message)
        }
        ModelVariantSelection::ZipVoice(spec) => {
            let runtime_ready = is_runtime_ready(&base);
            let model_ready = is_model_ready(&base);
            let supported = !cfg!(target_os = "android") || runtime_ready;
            let ready = runtime_ready && model_ready;
            let vocoder_mb = if existing_vocoder_path(&base).is_some() { 0 } else { 52 };
            let runtime_mb =
                if runtime_ready || cfg!(any(plip_ios_sherpa_static, target_os = "android")) {
                    0
                } else {
                    12
                };
            let needed_mb = spec.approx_mb + vocoder_mb + runtime_mb;
            let message = if installing {
                "正在下载离线语音…".to_string()
            } else if ready {
                "本机 ZipVoice 离线语音已就绪".to_string()
            } else if !supported {
                "这个版本缺少离线语音需要的文件".to_string()
            } else {
                format!("需下载离线语音模型（约 {needed_mb} MB）")
            };
            (supported, runtime_ready, model_ready, ready, message)
        }
    };
    LocalTtsStatus {
        supported,
        ready,
        installing,
        runtime_ready,
        model_ready,
        removable: has_downloads(&base),
        custom_prompt_ready,
        qwen3_supported,
        model_variant: selection.id().to_string(),
        installed_variants: installed_variants(&base),
        message,
        progress: state.progress.lock().ok().and_then(|progress| progress.clone()),
    }
}

struct InstallGuard(Arc<AtomicBool>);

impl InstallGuard {
    fn acquire(state: &LocalTtsState) -> Result<Self, String> {
        state
            .installing
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .map_err(|_| "离线语音正在下载中，请稍候".to_string())?;
        Ok(Self(Arc::clone(&state.installing)))
    }
}

impl Drop for InstallGuard {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

pub async fn install(
    app: AppHandle,
    state: tauri::State<'_, LocalTtsState>,
) -> Result<LocalTtsStatus, String> {
    let guard = InstallGuard::acquire(&state)?;
    run_install(&app, &state, guard).await?;
    Ok(status(&app, &state))
}

#[cfg(plip_ios_sherpa_static)]
pub fn resume_pending_download(app: &AppHandle) {
    let Ok(base) = base_dir(app) else { return };
    if !ios_install_dir(&base).join("pending").is_file() {
        return;
    }
    let state = app.state::<LocalTtsState>();
    let Ok(guard) = InstallGuard::acquire(&state) else {
        return;
    };
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let state = app.state::<LocalTtsState>();
        let _ = run_install(&app, &state, guard).await;
    });
}

async fn run_install(
    app: &AppHandle,
    state: &LocalTtsState,
    guard: InstallGuard,
) -> Result<(), String> {
    let result: Result<(), String> = async {
        // Release the resident engine before the install runs. The HD engine
        // alone holds several hundred megabytes, and the install unpacks and
        // hashes the model on top of it.
        state.shutdown();
        let _files = state.files.write().await;
        let base = base_dir(app)?;
        std::fs::create_dir_all(base.join("models")).map_err(|e| e.to_string())?;
        match selected_model_selection(&base) {
            ModelVariantSelection::Qwen3 => {
                qwen3::install(app, &base, emit_progress).await?;
            }
            ModelVariantSelection::ZipVoice(_) => {
                #[cfg(target_os = "macos")]
                install_macos(app, &base).await?;
                #[cfg(plip_ios_sherpa_static)]
                install_ios(app, &base).await?;
                #[cfg(any(target_os = "windows", target_os = "android"))]
                install_portable(app, &base).await?;
            }
        }
        // Reset any previously loaded handle so next synthesis picks up fresh files.
        state.shutdown();
        Ok(())
    }
    .await;

    drop(guard);
    match &result {
        Ok(()) => emit_progress(app, "done", 1.0, "离线语音安装完成"),
        Err(error) => emit_progress(app, "error", 0.0, error),
    }
    result
}

#[cfg(target_os = "macos")]
async fn install_macos(app: &AppHandle, base: &Path) -> Result<(), String> {
    std::fs::create_dir_all(base.join("runtime")).map_err(|e| e.to_string())?;
    if !is_runtime_ready(base) {
        let archive = base.join("runtime.tar.bz2");
        download_verified(
            app,
            runtime_asset(),
            &archive,
            &crate::download_progress::DownloadSpec::new(
                "sherpa-onnx 运行库",
                "runtime",
                0.0,
                0.12,
            ),
        )
        .await?;
        emit_progress(app, "runtime", 0.13, "正在解压运行库…");
        let runtime = base.join("runtime");
        tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
            let _ = std::fs::remove_dir_all(&runtime);
            std::fs::create_dir_all(&runtime).map_err(|e| e.to_string())?;
            let out = Command::new("/usr/bin/tar")
                .arg("-xjf")
                .arg(&archive)
                .arg("-C")
                .arg(&runtime)
                .arg("--strip-components=1")
                .output()
                .map_err(|e| format!("解压运行库失败: {e}"))?;
            let _ = std::fs::remove_file(&archive);
            if !out.status.success() {
                return Err(format!(
                    "解压运行库失败: {}",
                    String::from_utf8_lossy(&out.stderr)
                ));
            }
            Ok(())
        })
        .await
        .map_err(|e| e.to_string())??;
    }

    let spec = selected_model_variant(base);
    let model = model_dir_for(base, spec);
    if !zipvoice_model_files_ready(&model) {
        let archive = base.join("zipvoice.tar.bz2");
        download_verified(
            app,
            spec.asset,
            &archive,
            &crate::download_progress::DownloadSpec::new(
                "ZipVoice 中英模型",
                "model",
                0.15,
                0.55,
            ),
        )
        .await?;
        emit_progress(app, "model", 0.72, "正在解压 ZipVoice 模型…");
        let models_dir = base.join("models");
        tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
            let out = Command::new("/usr/bin/tar")
                .arg("-xjf")
                .arg(&archive)
                .arg("-C")
                .arg(&models_dir)
                .output()
                .map_err(|e| format!("解压模型失败: {e}"))?;
            let _ = std::fs::remove_file(&archive);
            if !out.status.success() {
                return Err(format!(
                    "解压模型失败: {}",
                    String::from_utf8_lossy(&out.stderr)
                ));
            }
            Ok(())
        })
        .await
        .map_err(|e| e.to_string())??;
    }

    let vocoder = model.join("vocos_24khz.onnx");
    if !vocoder.is_file() {
        if let Some(existing) = existing_vocoder_path(base) {
            std::fs::copy(existing, &vocoder).map_err(|e| format!("复制声码器失败: {e}"))?;
        }
    }
    if !vocoder.is_file() {
        download_verified(
            app,
            &crate::model_download::ASSET_ZIPVOICE_VOCODER,
            &vocoder,
            &crate::download_progress::DownloadSpec::new(
                "Vocos 24kHz 声码器",
                "vocoder",
                0.75,
                0.23,
            ),
        )
        .await?;
    }
    Ok(())
}

#[cfg(all(target_os = "windows", target_arch = "x86_64"))]
const WINDOWS_RUNTIME: DownloadAsset = DownloadAsset {
    filename: "runtime.tar.bz2",
    spec: &crate::model_download::ASSET_SHERPA_WIN_X64,
};

#[cfg(all(target_os = "windows", target_arch = "aarch64"))]
const WINDOWS_RUNTIME: DownloadAsset = DownloadAsset {
    filename: "runtime.tar.bz2",
    spec: &crate::model_download::ASSET_SHERPA_WIN_ARM64,
};

#[cfg(any(target_os = "windows", target_os = "android"))]
async fn download_portable_asset(
    app: &AppHandle,
    dir: &Path,
    asset: &DownloadAsset,
    stage: &str,
    progress: std::ops::Range<f32>,
    label: &str,
) -> Result<(), String> {
    let path = dir.join(asset.filename);
    download_verified(
        app,
        asset.spec,
        &path,
        &crate::download_progress::DownloadSpec::new(
            label,
            stage,
            progress.start,
            progress.end - progress.start,
        ),
    )
    .await
}

#[cfg(any(target_os = "windows", target_os = "android"))]
fn bzip2_archive(
    path: &Path,
) -> std::io::Result<tar::Archive<bzip2::read::MultiBzDecoder<std::fs::File>>> {
    let file = std::fs::File::open(path)?;
    Ok(tar::Archive::new(bzip2::read::MultiBzDecoder::new(file)))
}

#[cfg(target_os = "windows")]
fn install_windows_runtime(base: &Path, staging: &Path) -> Result<(), String> {
    let finalize = || -> std::io::Result<()> {
        let unpacked = tempfile::tempdir_in(staging)?;
        let lib = unpacked.path().join("lib");
        std::fs::create_dir(&lib)?;
        for entry in bzip2_archive(&staging.join(WINDOWS_RUNTIME.filename))?.entries()? {
            let mut entry = entry?;
            let path = entry.path()?;
            let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
                continue;
            };
            if entry.header().entry_type().is_file()
                && WINDOWS_RUNTIME_LIBRARIES.contains(&name)
            {
                entry.unpack(lib.join(name))?;
            }
        }
        if !WINDOWS_RUNTIME_LIBRARIES
            .iter()
            .all(|name| lib.join(name).is_file())
        {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "sherpa-onnx DLLs",
            ));
        }
        let _ = load_windows_library(&lib).map_err(std::io::Error::other)?;
        let runtime = base.join("runtime");
        remove_dir_if_present(&runtime)?;
        let completed = unpacked.keep();
        let result = std::fs::rename(&completed, &runtime);
        if result.is_err() {
            let _ = remove_dir_if_present(&completed);
        }
        result
    };
    finalize().map_err(|error| format!("安装本地语音运行库失败: {error}"))
}

#[cfg(any(target_os = "windows", target_os = "android"))]
async fn install_portable(app: &AppHandle, base: &Path) -> Result<(), String> {
    #[cfg(target_os = "android")]
    resident_library(base)?;
    let staging = portable_install_dir(base);

    #[cfg(target_os = "windows")]
    if !is_runtime_ready(base) || load_windows_library(&base.join("runtime/lib")).is_err() {
        download_portable_asset(
            app,
            &staging,
            &WINDOWS_RUNTIME,
            "runtime",
            0.0..0.08,
            "sherpa-onnx 运行库",
        )
        .await?;
        let (base, staging) = (base.to_path_buf(), staging.clone());
        tauri::async_runtime::spawn_blocking(move || install_windows_runtime(&base, &staging))
            .await
            .map_err(|error| error.to_string())??;
    }

    let spec = selected_model_variant(base);
    // A phone that cannot hold the model should not download it in the first place.
    let (weight_bytes, quantized) = spec_weight_bytes(spec);
    ensure_memory_budget(weight_bytes, quantized)?;
    let model_asset = zipvoice_model_asset(spec);
    let model = model_dir_for(base, spec);
    if !is_model_ready(base) {
        download_portable_asset(
            app,
            &staging,
            &model_asset,
            "model",
            0.08..0.64,
            "ZipVoice 中英模型",
        )
        .await?;
        let existing_vocoder = existing_vocoder_path(base);
        if existing_vocoder.is_none() {
            download_portable_asset(
                app,
                &staging,
                &ZIPVOICE_VOCODER,
                "vocoder",
                0.64..0.94,
                "Vocos 24kHz 声码器",
            )
            .await?;
        }
        emit_progress(app, "model", 0.95, "正在安装离线语音…");
        let staging = staging.clone();
        tauri::async_runtime::spawn_blocking(move || {
            let finalize = || -> std::io::Result<()> {
                let unpacked = tempfile::tempdir_in(&staging)?;
                let archive = staging.join(model_asset.filename);
                for entry in bzip2_archive(&archive)?.entries()? {
                    let mut entry = entry?;
                    let kind = entry.header().entry_type();
                    if !(kind.is_file() || kind.is_dir())
                        || !entry.unpack_in(unpacked.path())?
                    {
                        return Err(std::io::Error::new(
                            std::io::ErrorKind::InvalidData,
                            "ZipVoice archive entry",
                        ));
                    }
                }
                let complete_model = unpacked.path().join(spec.dir_name);
                if !zipvoice_model_files_ready(&complete_model) {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::InvalidData,
                        "ZipVoice model",
                    ));
                }
                let vocoder_src = existing_vocoder
                    .unwrap_or_else(|| staging.join(ZIPVOICE_VOCODER.filename));
                std::fs::copy(vocoder_src, complete_model.join(ZIPVOICE_VOCODER.filename))?;
                remove_dir_if_present(&model)?;
                std::fs::rename(complete_model, model)
            };
            finalize().map_err(|error| format!("安装离线语音失败: {error}"))
        })
        .await
        .map_err(|error| error.to_string())??;
    }
    let _ = remove_dir_if_present(&staging);
    Ok(())
}

fn ignore_missing(result: std::io::Result<()>) -> std::io::Result<()> {
    match result {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        result => result,
    }
}

fn clear_prefixed_audio_cache(cache_dir: &Path, prefix: &str) -> std::io::Result<()> {
    match std::fs::read_dir(cache_dir) {
        Ok(entries) => {
            for entry in entries {
                let entry = entry?;
                let name = entry.file_name();
                if name
                    .to_str()
                    .and_then(|name| name.strip_prefix(prefix))
                    .and_then(|name| name.strip_suffix(".wav"))
                    .is_some_and(|hash| {
                        hash.len() == 24 && hash.bytes().all(|b| b.is_ascii_hexdigit())
                    })
                {
                    ignore_missing(std::fs::remove_file(entry.path()))?;
                }
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error),
    }
    Ok(())
}

fn clear_zipvoice_audio_cache(cache_dir: &Path) -> std::io::Result<()> {
    clear_prefixed_audio_cache(cache_dir, "zipvoice_")
}

fn clear_qwen3_audio_cache(cache_dir: &Path) -> std::io::Result<()> {
    clear_prefixed_audio_cache(cache_dir, "qwen3_")
}

fn remove_zipvoice_runtime_files(base: &Path) -> std::io::Result<()> {
    for archive in download_archives(base) {
        ignore_missing(std::fs::remove_file(archive))?;
    }
    #[cfg(plip_ios_sherpa_static)]
    remove_dir_if_present(&ios_install_dir(base))?;
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    ignore_missing(std::fs::remove_dir_all(base.join("runtime")))?;
    #[cfg(any(target_os = "android", target_os = "windows"))]
    remove_dir_if_present(&portable_install_dir(base))?;
    Ok(())
}

fn remove_model_files(base: &Path, cache_dir: &Path) -> std::io::Result<()> {
    clear_zipvoice_audio_cache(cache_dir)?;
    clear_qwen3_audio_cache(cache_dir)?;
    for spec in MODEL_VARIANTS {
        ignore_missing(std::fs::remove_dir_all(model_dir_for(base, &spec)))?;
    }
    ignore_missing(std::fs::remove_dir_all(
        base.join("models").join(LEGACY_COMPACT_DIR_NAME),
    ))?;
    ignore_missing(std::fs::remove_dir_all(
        base.join("models").join("sherpa-onnx-zipvoice-zh-en-emilia"),
    ))?;
    remove_zipvoice_runtime_files(base)?;
    qwen3::remove_files(base)?;
    Ok(())
}

fn remove_variant_files(
    base: &Path,
    cache_dir: &Path,
    target: ModelVariantSelection,
) -> std::io::Result<()> {
    match target {
        ModelVariantSelection::ZipVoice(spec) => {
            ignore_missing(std::fs::remove_dir_all(model_dir_for(base, spec)))?;
            ignore_missing(std::fs::remove_dir_all(
                base.join("models").join(LEGACY_COMPACT_DIR_NAME),
            ))?;
            if installed_zipvoice_variants(base).is_empty() {
                clear_zipvoice_audio_cache(cache_dir)?;
                remove_zipvoice_runtime_files(base)?;
            }
        }
        ModelVariantSelection::Qwen3 => {
            clear_qwen3_audio_cache(cache_dir)?;
            qwen3::remove_files(base)?;
        }
    }
    let remaining = installed_variants(base);
    if remaining.is_empty() {
        return remove_model_files(base, cache_dir);
    }
    if selected_model_selection(base).id() == target.id() {
        if matches!(target, ModelVariantSelection::ZipVoice(_)) {
            clear_zipvoice_audio_cache(cache_dir)?;
        }
        std::fs::create_dir_all(base)?;
        std::fs::write(base.join("selected-model.txt"), &remaining[0])?;
    }
    Ok(())
}

pub async fn set_model_variant(
    app: AppHandle,
    state: tauri::State<'_, LocalTtsState>,
    variant: String,
) -> Result<LocalTtsStatus, String> {
    let selection = parse_model_variant(&variant)
        .ok_or_else(|| "不支持的离线语音模型规格".to_string())?;
    if state.installing.load(Ordering::SeqCst) {
        return Err("离线语音正在下载中，请稍候".to_string());
    }
    let files = Arc::clone(&state.files).write_owned().await;
    if state.installing.load(Ordering::SeqCst) {
        return Err("离线语音正在下载中，请稍候".to_string());
    }
    let base = base_dir(&app)?;
    let engine = Arc::clone(&state.engine);
    let variant_id = selection.id();
    let _files = tauri::async_runtime::spawn_blocking(move || -> Result<_, String> {
        std::fs::create_dir_all(&base).map_err(|e| e.to_string())?;
        std::fs::write(base.join("selected-model.txt"), variant_id)
            .map_err(|e| e.to_string())?;
        *engine.lock().map_err(|e| e.to_string())? = None;
        Ok(files)
    })
    .await
    .map_err(|e| e.to_string())??;
    Ok(status(&app, &state))
}

pub async fn remove(
    app: AppHandle,
    state: tauri::State<'_, LocalTtsState>,
    variant: Option<String>,
) -> Result<LocalTtsStatus, String> {
    let target_selection = match variant.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(id) => Some(
            parse_model_variant(id).ok_or_else(|| "不支持的离线语音模型规格".to_string())?,
        ),
        None => None,
    };
    if state.installing.load(Ordering::SeqCst) {
        return Err("离线语音正在下载中，请稍候".to_string());
    }
    let files = Arc::clone(&state.files).write_owned().await;
    if state.installing.load(Ordering::SeqCst) {
        return Err("离线语音正在下载中，请稍候".to_string());
    }
    let base = base_dir(&app)?;
    let cache_dir = audio_cache_dir(&app)?;
    let engine = Arc::clone(&state.engine);
    let _files = tauri::async_runtime::spawn_blocking(move || -> Result<_, String> {
        let will_remove_all = target_selection.is_none()
            || installed_variants(&base)
                .iter()
                .all(|id| target_selection.is_some_and(|sel| id == sel.id()));
        let unload_engine = will_remove_all
            || target_selection
                .is_some_and(|sel| selected_model_selection(&base).id() == sel.id());
        if unload_engine {
            *engine.lock().map_err(|error| error.to_string())? = None;
        }
        let result = match target_selection {
            Some(sel) => remove_variant_files(&base, &cache_dir, sel),
            None => remove_model_files(&base, &cache_dir),
        };
        result.map_err(|error| format!("删除离线语音失败: {error}"))?;
        Ok(files)
    })
    .await
    .map_err(|error| error.to_string())??;
    if let Ok(mut progress) = state.progress.lock() {
        *progress = None;
    }
    Ok(status(&app, &state))
}

