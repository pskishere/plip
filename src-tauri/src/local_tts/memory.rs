//! Execution provider selection, CPU thread sizing, and memory budget guards
//! for local ZipVoice synthesis across desktop, iOS, and Android.

pub(super) fn candidate_providers(is_compact: bool) -> &'static [&'static str] {
    #[cfg(target_os = "macos")]
    {
        // Both FP32 HD and INT8 compact ZipVoice models have dynamic sequence lengths per clause.
        // On Apple Silicon, ONNX Runtime's CoreML EP pays per-shape graph partitioning & copy overhead
        // (~3.5x slower init, ~25% slower synth, ~2x RAM), whereas pure CPU (Accelerate/NEON)
        // loads in <1s and runs cleanly with half the memory.
        let _ = is_compact;
        &["cpu"]
    }
    #[cfg(target_os = "ios")]
    {
        // iOS runs the HD model on the CPU as well. Turning its 455 MB decoder into a
        // CoreML model while the app is running needs more memory than a phone can
        // spare, and the system kills the app in the middle of it.
        let _ = is_compact;
        &["cpu"]
    }
    #[cfg(target_os = "windows")]
    {
        let _ = is_compact;
        &["directml", "cuda", "cpu"]
    }
    #[cfg(target_os = "linux")]
    {
        let _ = is_compact;
        &["cuda", "cpu"]
    }
    #[cfg(target_os = "android")]
    {
        let _ = is_compact;
        &["cpu"]
    }
}

pub(super) fn optimal_cpu_threads() -> i32 {
    let cores = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4);
    #[cfg(any(target_os = "ios", target_os = "android"))]
    {
        (cores / 2).clamp(2, 4) as i32
    }
    #[cfg(not(any(target_os = "ios", target_os = "android")))]
    {
        (cores / 2).clamp(2, 6) as i32
    }
}

/// The room kept on top of the engine for the reader, the WebView and the system.
pub(super) const MEMORY_RESERVE_BYTES: u64 = 256 * 1024 * 1024;

/// The size of the vocoder that every model needs.
#[cfg(any(
    plip_ios_sherpa_static,
    target_os = "windows",
    target_os = "android",
    test
))]
pub(super) const VOCODER_SIZE_BYTES: u64 = 54_157_409;

/// Weights from this size on belong to the HD model.
pub(super) const HD_MODEL_WEIGHT_BYTES: u64 = 300 * 1024 * 1024;

/// The RAM a phone needs before the HD model is worth trying.
///
/// The HD engine holds about a gigabyte of memory while it runs, and a phone
/// that is asked for more than it can give is killed by the system instead of
/// reporting the problem, so a small phone never starts the HD engine at all.
pub(super) const HD_MODEL_MIN_DEVICE_RAM_BYTES: u64 = 6 * 1024 * 1024 * 1024;

/// Peak RAM the engine needs while loaded and synthesizing a mobile-bounded clause.
///
/// Measured against real sherpa-onnx ZipVoice weights on Apple Silicon:
/// - fp32 HD (509 MB weights): ~692 MB loaded + ~360 MB inference arena (~2.0x weights).
/// - int8 compact (176 MB weights): ~401 MB loaded + ~350 MB inference arena (~2.1x+ weights).
pub(super) fn engine_memory_estimate_bytes(weight_bytes: u64, quantized: bool) -> u64 {
    if quantized {
        weight_bytes * 2 + weight_bytes / 10
    } else {
        weight_bytes * 2
    }
}

/// Extra headroom needed while running a synthesis pass on an already-loaded engine.
pub(super) fn synthesis_headroom_bytes(is_compact: bool) -> u64 {
    let inference_peak = if is_compact {
        320 * 1024 * 1024
    } else {
        420 * 1024 * 1024
    };
    inference_peak + 128 * 1024 * 1024
}

/// The memory the engine needs, plus the room the app itself needs.
pub(super) fn required_memory_bytes(weight_bytes: u64, quantized: bool) -> u64 {
    engine_memory_estimate_bytes(weight_bytes, quantized) + MEMORY_RESERVE_BYTES
}

/// Whether the device has the room for the engine.
pub(super) fn memory_budget_satisfied(required: u64, available: Option<u64>) -> bool {
    match available {
        Some(available) => available >= required,
        None => true,
    }
}

/// The error a phone gets when it cannot hold the engine.
pub(super) fn memory_budget_message(required: u64, available: u64) -> String {
    format!(
        "设备内存不足：离线语音约需 {} MB，当前可用 {} MB，请改用轻量版离线语音",
        required / (1024 * 1024),
        available / (1024 * 1024),
    )
}

/// The error a phone gets when it is too small for the HD model at all.
pub(super) fn device_ram_message(required: u64, device_ram: u64) -> String {
    format!(
        "设备内存不足：高清版离线语音需要 {} MB 内存的设备，本机只有 {} MB，请改用轻量版离线语音",
        required / (1024 * 1024),
        device_ram / (1024 * 1024),
    )
}

/// The memory the device can still hand to this app.
#[cfg(target_os = "android")]
pub(super) fn available_memory_bytes() -> Option<u64> {
    meminfo_bytes("MemAvailable:")
}

#[cfg(target_os = "ios")]
pub(super) fn available_memory_bytes() -> Option<u64> {
    extern "C" {
        fn plip_ios_available_memory() -> u64;
    }
    Some(unsafe { plip_ios_available_memory() })
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub(super) fn available_memory_bytes() -> Option<u64> {
    None
}

/// How much RAM the device has in total.
#[cfg(target_os = "android")]
pub(super) fn device_ram_bytes() -> Option<u64> {
    meminfo_bytes("MemTotal:")
}

#[cfg(target_os = "ios")]
pub(super) fn device_ram_bytes() -> Option<u64> {
    extern "C" {
        fn plip_ios_physical_memory() -> u64;
    }
    let ram = unsafe { plip_ios_physical_memory() };
    (ram > 0).then_some(ram)
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub(super) fn device_ram_bytes() -> Option<u64> {
    None
}

/// Read one of the counters in /proc/meminfo.
#[cfg(target_os = "android")]
fn meminfo_bytes(key: &str) -> Option<u64> {
    let info = std::fs::read_to_string("/proc/meminfo").ok()?;
    info.lines().find_map(|line| {
        let rest = line.strip_prefix(key)?;
        let kilobytes: u64 = rest.split_whitespace().next()?.parse().ok()?;
        Some(kilobytes * 1024)
    })
}

/// The RAM the device needs before the HD model is tried at all.
pub(super) fn hd_model_min_device_ram_bytes(weight_bytes: u64) -> Option<u64> {
    if weight_bytes >= HD_MODEL_WEIGHT_BYTES {
        Some(HD_MODEL_MIN_DEVICE_RAM_BYTES)
    } else {
        None
    }
}

/// Refuse to build an engine the phone cannot hold.
///
/// Only phones answer this. A desktop has the room for the HD model, and a phone
/// that runs out of memory is killed by the system long before it can report the
/// problem itself, so the engine is refused with a readable error instead.
pub(super) fn ensure_memory_budget(weight_bytes: u64, quantized: bool) -> Result<(), String> {
    if let (Some(min_device_ram), Some(device_ram)) = (
        hd_model_min_device_ram_bytes(weight_bytes),
        device_ram_bytes(),
    ) {
        if device_ram < min_device_ram {
            return Err(device_ram_message(min_device_ram, device_ram));
        }
    }
    let required = required_memory_bytes(weight_bytes, quantized);
    let available = available_memory_bytes();
    if !memory_budget_satisfied(required, available) {
        return Err(memory_budget_message(required, available.unwrap_or_default()));
    }
    Ok(())
}
