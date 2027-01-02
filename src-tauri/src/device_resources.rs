use serde::Serialize;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceResourceSnapshot {
    pub total_memory_bytes: Option<u64>,
    pub available_memory_bytes: Option<u64>,
    pub cpu_cores: u32,
    pub cpu_load: Option<f32>,
    pub has_gpu_accel: bool,
    pub platform: &'static str,
    pub device_name: Option<String>,
}

fn sanitize_device_name(raw: &str) -> Option<String> {
    let collapsed: String = raw
        .chars()
        .map(|ch| if ch.is_control() { ' ' } else { ch })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let trimmed = collapsed.trim();
    let without_local = if trimmed.len() > 6 && trimmed[trimmed.len() - 6..].eq_ignore_ascii_case(".local") {
        trimmed[..trimmed.len() - 6].trim()
    } else {
        trimmed
    };
    if without_local.is_empty()
        || without_local.eq_ignore_ascii_case("localhost")
        || without_local.eq_ignore_ascii_case("unknown")
        || without_local.eq_ignore_ascii_case("android")
        || without_local.eq_ignore_ascii_case("linux")
    {
        return None;
    }
    let truncated: String = without_local.chars().take(40).collect();
    let final_name = truncated.trim();
    (!final_name.is_empty()).then(|| final_name.to_string())
}

#[cfg(target_os = "macos")]
fn device_name() -> Option<String> {
    extern "C" {
        fn plip_macos_device_name(buffer: *mut std::ffi::c_char, capacity: usize) -> isize;
    }
    let mut buf = [0u8; 256];
    let written = unsafe { plip_macos_device_name(buf.as_mut_ptr().cast(), buf.len()) };
    if written > 0 {
        let len = (written as usize).min(buf.len() - 1);
        if let Ok(text) = std::str::from_utf8(&buf[..len]) {
            if let Some(clean) = sanitize_device_name(text) {
                return Some(clean);
            }
        }
    }
    let mut host_buf = [0u8; 256];
    let ok = unsafe { libc::gethostname(host_buf.as_mut_ptr().cast(), host_buf.len() - 1) };
    if ok == 0 {
        let end = host_buf.iter().position(|&b| b == 0).unwrap_or(host_buf.len() - 1);
        if let Ok(text) = std::str::from_utf8(&host_buf[..end]) {
            return sanitize_device_name(text);
        }
    }
    None
}

#[cfg(target_os = "ios")]
fn device_name() -> Option<String> {
    extern "C" {
        fn plip_ios_device_name(buffer: *mut std::ffi::c_char, capacity: usize) -> isize;
    }
    let mut buf = [0u8; 256];
    let written = unsafe { plip_ios_device_name(buf.as_mut_ptr().cast(), buf.len()) };
    if written > 0 {
        let len = (written as usize).min(buf.len() - 1);
        if let Ok(text) = std::str::from_utf8(&buf[..len]) {
            return sanitize_device_name(text);
        }
    }
    None
}

#[cfg(target_os = "windows")]
fn device_name() -> Option<String> {
    #[link(name = "kernel32")]
    extern "system" {
        fn GetComputerNameExW(name_type: u32, lp_buffer: *mut u16, n_size: *mut u32) -> i32;
    }
    const COMPUTER_NAME_PHYSICAL_DNS_HOSTNAME: u32 = 5;
    let mut len: u32 = 0;
    unsafe {
        GetComputerNameExW(
            COMPUTER_NAME_PHYSICAL_DNS_HOSTNAME,
            std::ptr::null_mut(),
            &mut len,
        );
    }
    if len > 1 && len <= 256 {
        let mut buf = vec![0u16; len as usize];
        let ok = unsafe {
            GetComputerNameExW(
                COMPUTER_NAME_PHYSICAL_DNS_HOSTNAME,
                buf.as_mut_ptr(),
                &mut len,
            )
        };
        if ok != 0 {
            let text = String::from_utf16_lossy(&buf[..(len as usize).min(buf.len())]);
            if let Some(clean) = sanitize_device_name(&text) {
                return Some(clean);
            }
        }
    }
    std::env::var("COMPUTERNAME")
        .ok()
        .and_then(|value| sanitize_device_name(&value))
}

#[cfg(target_os = "android")]
fn device_name() -> Option<String> {
    extern "C" {
        fn __system_property_get(
            name: *const std::ffi::c_char,
            value: *mut std::ffi::c_char,
        ) -> std::ffi::c_int;
    }
    let read_prop = |name: &std::ffi::CStr| -> Option<String> {
        let mut buf = [0u8; 128];
        let len = unsafe { __system_property_get(name.as_ptr(), buf.as_mut_ptr().cast()) };
        if len > 0 {
            let slice_len = (len as usize).min(buf.len() - 1);
            std::str::from_utf8(&buf[..slice_len])
                .ok()
                .and_then(sanitize_device_name)
        } else {
            None
        }
    };
    for prop in [
        c"persist.sys.device_name",
        c"ro.product.marketname",
        c"ro.product.vendor.marketname",
        c"ro.product.odm.marketname",
        c"ro.product.model",
    ] {
        if let Some(name) = read_prop(prop) {
            return Some(name);
        }
    }
    None
}

#[cfg(target_os = "linux")]
fn device_name() -> Option<String> {
    if let Ok(content) = std::fs::read_to_string("/etc/hostname") {
        if let Some(clean) = sanitize_device_name(&content) {
            return Some(clean);
        }
    }
    let mut host_buf = [0u8; 256];
    let ok = unsafe { libc::gethostname(host_buf.as_mut_ptr().cast(), host_buf.len() - 1) };
    if ok == 0 {
        let end = host_buf.iter().position(|&b| b == 0).unwrap_or(host_buf.len() - 1);
        if let Ok(text) = std::str::from_utf8(&host_buf[..end]) {
            return sanitize_device_name(text);
        }
    }
    None
}

#[cfg(not(any(
    target_os = "macos",
    target_os = "ios",
    target_os = "windows",
    target_os = "android",
    target_os = "linux"
)))]
fn device_name() -> Option<String> {
    None
}

fn platform_name() -> &'static str {
    if cfg!(target_os = "macos") {
        "macos"
    } else if cfg!(target_os = "windows") {
        "windows"
    } else if cfg!(target_os = "ios") {
        "ios"
    } else if cfg!(target_os = "android") {
        "android"
    } else if cfg!(target_os = "linux") {
        "linux"
    } else {
        "other"
    }
}

fn cpu_cores() -> u32 {
    std::thread::available_parallelism()
        .map(|count| count.get() as u32)
        .unwrap_or(4)
}

#[cfg(any(target_os = "macos", target_os = "linux", test))]
fn normalize_cpu_load(load_avg_1m: f64, cores: u32) -> Option<f32> {
    if !load_avg_1m.is_finite() || load_avg_1m < 0.0 {
        return None;
    }
    let denom = cores.max(1) as f64;
    let clamped = (load_avg_1m / denom).clamp(0.0, 2.0);
    Some(((clamped * 100.0).round() / 100.0) as f32)
}

#[cfg(target_os = "macos")]
fn cpu_load(cores: u32) -> Option<f32> {
    let mut loads = [0.0_f64; 1];
    let count = unsafe { libc::getloadavg(loads.as_mut_ptr(), 1) };
    if count >= 1 {
        normalize_cpu_load(loads[0], cores)
    } else {
        None
    }
}

#[cfg(target_os = "linux")]
fn cpu_load(cores: u32) -> Option<f32> {
    let content = std::fs::read_to_string("/proc/loadavg").ok()?;
    let load1: f64 = content.split_whitespace().next()?.parse().ok()?;
    normalize_cpu_load(load1, cores)
}

#[cfg(target_os = "windows")]
fn cpu_load(_cores: u32) -> Option<f32> {
    use std::sync::{Mutex, OnceLock};

    #[repr(C)]
    #[derive(Default, Copy, Clone)]
    struct FileTime {
        dw_low_date_time: u32,
        dw_high_date_time: u32,
    }

    impl FileTime {
        fn as_u64(self) -> u64 {
            ((self.dw_high_date_time as u64) << 32) | (self.dw_low_date_time as u64)
        }
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn GetSystemTimes(
            lp_idle_time: *mut FileTime,
            lp_kernel_time: *mut FileTime,
            lp_user_time: *mut FileTime,
        ) -> i32;
    }

    let mut idle = FileTime::default();
    let mut kernel = FileTime::default();
    let mut user = FileTime::default();
    let ok = unsafe { GetSystemTimes(&mut idle, &mut kernel, &mut user) };
    if ok == 0 {
        return None;
    }
    let cur = (idle.as_u64(), kernel.as_u64(), user.as_u64());
    static PREV: OnceLock<Mutex<Option<(u64, u64, u64)>>> = OnceLock::new();
    let prev_lock = PREV.get_or_init(|| Mutex::new(None));
    let mut guard = prev_lock.lock().ok()?;
    let prev = guard.replace(cur)?;
    let d_idle = cur.0.saturating_sub(prev.0);
    let d_kernel = cur.1.saturating_sub(prev.1);
    let d_user = cur.2.saturating_sub(prev.2);
    let total = d_kernel.saturating_add(d_user);
    if total == 0 {
        return None;
    }
    let busy = total.saturating_sub(d_idle);
    let ratio = (busy as f64 / total as f64).clamp(0.0, 1.0);
    Some(((ratio * 100.0).round() / 100.0) as f32)
}

#[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
fn cpu_load(_cores: u32) -> Option<f32> {
    None
}

fn has_gpu_accel() -> bool {
    cfg!(all(target_os = "macos", target_arch = "aarch64"))
}

#[cfg(target_os = "macos")]
fn memory_bytes() -> (Option<u64>, Option<u64>) {
    use std::ffi::{c_char, c_int, c_void};

    #[repr(C)]
    #[derive(Default)]
    struct VmStatistics64 {
        free_count: u32,
        active_count: u32,
        inactive_count: u32,
        wire_count: u32,
        zero_fill_count: u64,
        reactivations: u64,
        pageins: u64,
        pageouts: u64,
        faults: u64,
        cow_faults: u64,
        lookups: u64,
        hits: u64,
        purges: u64,
        purgeable_count: u32,
        speculative_count: u32,
        decompressions: u64,
        compressions: u64,
        swapins: u64,
        swapouts: u64,
        compressor_page_count: u32,
        throttled_count: u32,
        external_page_count: u32,
        internal_page_count: u32,
        total_uncompressed_pages_in_compressor: u64,
    }

    const HOST_VM_INFO64: c_int = 4;
    const KERN_SUCCESS: c_int = 0;

    extern "C" {
        static mach_task_self_: u32;
        fn sysctlbyname(
            name: *const c_char,
            oldp: *mut c_void,
            oldlenp: *mut usize,
            newp: *mut c_void,
            newlen: usize,
        ) -> c_int;
        fn mach_host_self() -> u32;
        fn mach_port_deallocate(task: u32, name: u32) -> c_int;
        fn host_page_size(host: u32, out_page_size: *mut usize) -> c_int;
        fn host_statistics64(
            host_priv: u32,
            flavor: c_int,
            host_info_out: *mut i32,
            host_info_out_cnt: *mut u32,
        ) -> c_int;
    }

    let total = unsafe {
        let mut memsize: u64 = 0;
        let mut len = std::mem::size_of::<u64>();
        let ok = sysctlbyname(
            c"hw.memsize".as_ptr(),
            (&mut memsize as *mut u64).cast::<c_void>(),
            &mut len,
            std::ptr::null_mut(),
            0,
        );
        (ok == 0 && memsize > 0).then_some(memsize)
    };

    let available = unsafe {
        let host = mach_host_self();
        let mut page_size: usize = 0;
        let mut stats = VmStatistics64::default();
        let mut count = (std::mem::size_of::<VmStatistics64>() / std::mem::size_of::<i32>()) as u32;
        let page_ok = host_page_size(host, &mut page_size);
        let stats_ok = host_statistics64(
            host,
            HOST_VM_INFO64,
            (&mut stats as *mut VmStatistics64).cast::<i32>(),
            &mut count,
        );
        let _ = mach_port_deallocate(mach_task_self_, host);
        if page_ok == KERN_SUCCESS && stats_ok == KERN_SUCCESS && page_size > 0 {
            // Free + inactive pages are what macOS can reclaim immediately without swapping.
            let pages = u64::from(stats.free_count).saturating_add(u64::from(stats.inactive_count));
            Some(pages.saturating_mul(page_size as u64))
        } else {
            None
        }
    };

    (total, available)
}

#[cfg(target_os = "ios")]
fn memory_bytes() -> (Option<u64>, Option<u64>) {
    extern "C" {
        fn plip_ios_physical_memory() -> u64;
        fn plip_ios_available_memory() -> u64;
    }
    let total = unsafe { plip_ios_physical_memory() };
    let available = unsafe { plip_ios_available_memory() };
    ((total > 0).then_some(total), Some(available))
}

#[cfg(any(target_os = "android", target_os = "linux"))]
fn memory_bytes() -> (Option<u64>, Option<u64>) {
    let Ok(info) = std::fs::read_to_string("/proc/meminfo") else {
        return (None, None);
    };
    let read_key = |key: &str| -> Option<u64> {
        info.lines().find_map(|line| {
            let rest = line.strip_prefix(key)?;
            let kb: u64 = rest.split_whitespace().next()?.parse().ok()?;
            Some(kb.saturating_mul(1024))
        })
    };
    (read_key("MemTotal:"), read_key("MemAvailable:"))
}

#[cfg(target_os = "windows")]
fn memory_bytes() -> (Option<u64>, Option<u64>) {
    #[repr(C)]
    struct MemoryStatusEx {
        dw_length: u32,
        dw_memory_load: u32,
        ull_total_phys: u64,
        ull_avail_phys: u64,
        ull_total_page_file: u64,
        ull_avail_page_file: u64,
        ull_total_virtual: u64,
        ull_avail_virtual: u64,
        ull_avail_extended_virtual: u64,
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn GlobalMemoryStatusEx(lp_buffer: *mut MemoryStatusEx) -> i32;
    }

    let mut status = MemoryStatusEx {
        dw_length: std::mem::size_of::<MemoryStatusEx>() as u32,
        dw_memory_load: 0,
        ull_total_phys: 0,
        ull_avail_phys: 0,
        ull_total_page_file: 0,
        ull_avail_page_file: 0,
        ull_total_virtual: 0,
        ull_avail_virtual: 0,
        ull_avail_extended_virtual: 0,
    };
    let ok = unsafe { GlobalMemoryStatusEx(&mut status) };
    if ok != 0 {
        (
            (status.ull_total_phys > 0).then_some(status.ull_total_phys),
            Some(status.ull_avail_phys),
        )
    } else {
        (None, None)
    }
}

#[cfg(not(any(
    target_os = "macos",
    target_os = "ios",
    target_os = "android",
    target_os = "linux",
    target_os = "windows"
)))]
fn memory_bytes() -> (Option<u64>, Option<u64>) {
    (None, None)
}

#[tauri::command]
pub fn device_resource_snapshot() -> DeviceResourceSnapshot {
    let (total_memory_bytes, available_memory_bytes) = memory_bytes();
    let cores = cpu_cores();
    DeviceResourceSnapshot {
        total_memory_bytes,
        available_memory_bytes,
        cpu_cores: cores,
        cpu_load: cpu_load(cores),
        has_gpu_accel: has_gpu_accel(),
        platform: platform_name(),
        device_name: device_name(),
    }
}

#[cfg(test)]
mod tests {
    use super::{device_resource_snapshot, normalize_cpu_load, sanitize_device_name};

    #[test]
    fn sanitize_strips_local_suffix_and_rejects_placeholders() {
        assert_eq!(
            sanitize_device_name("  K 的 MacBook Pro.local \n"),
            Some("K 的 MacBook Pro".to_string())
        );
        assert_eq!(sanitize_device_name("localhost"), None);
        assert_eq!(sanitize_device_name("unknown"), None);
        assert_eq!(sanitize_device_name("   "), None);
    }

    #[test]
    fn normalize_cpu_load_bounds_and_rounds_correctly() {
        assert_eq!(normalize_cpu_load(0.0, 8), Some(0.0));
        assert_eq!(normalize_cpu_load(4.0, 8), Some(0.5));
        assert_eq!(normalize_cpu_load(24.0, 8), Some(2.0));
        assert_eq!(normalize_cpu_load(-1.0, 8), None);
        assert_eq!(normalize_cpu_load(f64::NAN, 8), None);
        let snap = device_resource_snapshot();
        assert!(snap.cpu_cores >= 1);
        if let Some(load) = snap.cpu_load {
            assert!(load.is_finite() && (0.0..=2.0).contains(&load));
        }
    }
}
