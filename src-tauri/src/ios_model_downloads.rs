use std::{
    collections::HashMap,
    ffi::{c_char, CStr, CString},
    path::Path,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex, OnceLock,
    },
};
use tokio::sync::oneshot;

struct Observer {
    progress: Arc<dyn Fn(u64, u64) + Send + Sync>,
    completion: oneshot::Sender<Result<(), String>>,
}

fn observers() -> &'static Mutex<HashMap<u64, Observer>> {
    static OBSERVERS: OnceLock<Mutex<HashMap<u64, Observer>>> = OnceLock::new();
    OBSERVERS.get_or_init(|| Mutex::new(HashMap::new()))
}

static NEXT_REQUEST: AtomicU64 = AtomicU64::new(1);

extern "C" {
    fn plip_ios_install_model_download_delegate() -> bool;
    fn plip_ios_model_download(url: *const c_char, destination: *const c_char, request: u64);
    fn plip_ios_model_install_begin(request: u64);
    fn plip_ios_model_install_end(request: u64);
}

/// Call after Tauri has created the AppDelegate class and before UIApplicationMain.
pub(crate) fn install_delegate() {
    if !unsafe { plip_ios_install_model_download_delegate() } {
        eprintln!("Could not register the iOS model download delegate");
    }
}

struct Registration(u64);

impl Drop for Registration {
    fn drop(&mut self) {
        // Dropping the Rust waiter doesn't cancel an OS-owned download.
        if let Ok(mut observers) = observers().lock() {
            observers.remove(&self.0);
        }
    }
}

/// Ask iOS for a short execution window while verifying or unpacking staged files.
/// The pending install marker stays in place if the process is suspended or terminated.
pub(crate) struct InstallationActivity(u64);

impl InstallationActivity {
    pub(crate) fn begin() -> Self {
        let request = NEXT_REQUEST.fetch_add(1, Ordering::Relaxed);
        unsafe { plip_ios_model_install_begin(request) };
        Self(request)
    }
}

impl Drop for InstallationActivity {
    fn drop(&mut self) {
        unsafe { plip_ios_model_install_end(self.0) };
    }
}

/// Transfer an HTTPS file into a durable staging path. The caller checks the
/// model's integrity before promoting it to its final installation location.
pub(crate) async fn download(
    url: &str,
    destination: &Path,
    progress: impl Fn(u64, u64) + Send + Sync + 'static,
) -> Result<(), String> {
    let url = CString::new(url).map_err(|_| "模型下载地址无效")?;
    let path = CString::new(destination.as_os_str().as_encoded_bytes())
        .map_err(|_| "模型下载保存位置无效")?;
    let request = NEXT_REQUEST.fetch_add(1, Ordering::Relaxed);
    let (completion, result) = oneshot::channel();
    observers()
        .lock()
        .map_err(|error| error.to_string())?
        .insert(
            request,
            Observer {
                progress: Arc::new(progress),
                completion,
            },
        );
    let _registration = Registration(request);
    // Swift copies both strings before returning across the bridge.
    unsafe { plip_ios_model_download(url.as_ptr(), path.as_ptr(), request) };
    result
        .await
        .map_err(|_| "后台模型下载意外结束".to_owned())?
}

#[no_mangle]
extern "C" fn plip_ios_model_download_progress(request: u64, received: u64, total: u64) {
    let progress = observers().lock().ok().and_then(|observers| {
        observers
            .get(&request)
            .map(|observer| observer.progress.clone())
    });
    if let Some(progress) = progress {
        progress(received, total);
    }
}

#[no_mangle]
unsafe extern "C" fn plip_ios_model_download_finished(request: u64, error: *const c_char) {
    let result = if error.is_null() {
        Ok(())
    } else {
        // The Swift bridge passes the error string only for this callback.
        Err(CStr::from_ptr(error).to_string_lossy().into_owned())
    };
    if let Some(observer) = observers()
        .lock()
        .ok()
        .and_then(|mut map| map.remove(&request))
    {
        let _ = observer.completion.send(result);
    }
}
