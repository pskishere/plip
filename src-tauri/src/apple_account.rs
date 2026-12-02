use serde::Serialize;

const GOOGLE_AND_DROPBOX_SIGN_IN_ENABLED: bool = false;

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppleAccountStatus {
    supported: bool,
    reading_stats_key: Option<String>,
    google_supported: bool,
    dropbox_supported: bool,
    provider: Option<&'static str>,
    icloud_supported: bool,
    icloud_enabled: bool,
    last_icloud_sync: Option<u64>,
    library_changed: bool,
}

#[cfg(any(
    target_os = "windows",
    target_os = "linux",
    target_os = "macos",
    target_os = "ios",
    target_os = "android",
))]
pub(crate) mod local;

#[cfg(target_os = "android")]
pub(crate) mod android_google;

#[cfg(any(target_os = "windows", target_os = "linux", target_os = "macos"))]
pub(crate) mod desktop;

#[cfg(any(
    target_os = "windows",
    target_os = "linux",
    target_os = "macos",
    target_os = "ios",
    target_os = "android",
))]
pub(crate) mod hosted;

#[cfg(target_os = "ios")]
pub(crate) mod ios_google;

#[cfg(any(
    all(target_os = "ios", not(target_abi = "sim")),
    all(target_os = "macos", feature = "app-store")
))]
mod icloud;

#[cfg(any(
    all(target_os = "ios", not(target_abi = "sim")),
    all(target_os = "macos", feature = "app-store")
))]
mod native {
    use super::{icloud, local, AppleAccountStatus};
    use crate::db::DbState;
    use std::ffi::{c_char, c_void, CStr, CString};
    use tauri::async_runtime::{channel, Sender};

    // Swift copies the two strings and calls the completion once. The callback
    // takes ownership of the sender, even if the original request was cancelled.
    extern "C" {
        fn plip_apple_account_call(
            operation: *const c_char,
            user: *const c_char,
            context: *mut c_void,
            callback: extern "C" fn(*mut c_void, i32, *const c_char),
        );
    }

    extern "C" fn complete(context: *mut c_void, status: i32, message: *const c_char) {
        let sender = unsafe { Box::from_raw(context.cast::<Sender<Result<String, String>>>()) };
        let message = unsafe { CStr::from_ptr(message) }
            .to_string_lossy()
            .into_owned();
        let _ = sender.try_send(if status == 0 {
            Ok(message)
        } else {
            Err(message)
        });
    }

    pub(super) async fn call(operation: &str, user: &str) -> Result<String, String> {
        let operation = CString::new(operation).map_err(|_| "appleSignInFailed")?;
        let user = CString::new(user).map_err(|_| "appleCredentialUnavailable")?;
        let (sender, mut receiver) = channel(1);
        unsafe {
            plip_apple_account_call(
                operation.as_ptr(),
                user.as_ptr(),
                Box::into_raw(Box::new(sender)).cast(),
                complete,
            );
        }
        receiver
            .recv()
            .await
            .ok_or_else(|| "appleSignInFailed".to_owned())?
    }

    pub async fn execute(action: String, db: &DbState) -> Result<AppleAccountStatus, String> {
        let _guard = local::LOCK.lock().await;
        let keychain = local::credential("user-identifier")?;
        let user = match action.as_str() {
            "status" | "verify" | "enableICloud" | "disableICloud" | "syncICloud" => {
                let mut user = local::read(&keychain)?;
                if matches!(action.as_str(), "verify" | "enableICloud" | "syncICloud") {
                    if let Some(current) = &user {
                        if call("credential", current).await? == "expired" {
                            local::clear(&keychain)?;
                            user = None;
                        }
                    }
                }
                user
            }
            "signIn" => {
                let user = call("signIn", "").await?;
                keychain.set_password(&user).map_err(|_| "appleKeychain")?;
                Some(user)
            }
            "signOut" => {
                local::clear(&keychain)?;
                None
            }
            _ => return Err("appleUnsupported".into()),
        };
        let cloud_action = matches!(
            action.as_str(),
            "enableICloud" | "disableICloud" | "syncICloud"
        );
        let Some(user) = user else {
            if cloud_action {
                return Err("icloudNeedsSignIn".into());
            }
            return Ok(AppleAccountStatus {
                supported: true,
                icloud_supported: true,
                ..Default::default()
            });
        };
        let stats = local::stats_key("apple", &user, db)?;
        let preference = icloud::preference_key(&stats);
        let mut cloud_user = {
            let conn = db.0.lock().map_err(|_| "appleReadingStats")?;
            icloud::read_preference(&conn, &preference)?
        };
        let mut library_changed = false;
        match action.as_str() {
            "enableICloud" if cloud_user.is_none() => {
                let current = icloud::cloud_account().await?;
                let conn = db.0.lock().map_err(|_| "icloudDatabase")?;
                icloud::write_kv(&conn, &preference, &current)?;
                cloud_user = Some(current);
            }
            "disableICloud" => {
                let conn = db.0.lock().map_err(|_| "icloudDatabase")?;
                icloud::write_kv(&conn, &preference, &Option::<String>::None)?;
                cloud_user = None;
            }
            _ => {}
        }
        if matches!(action.as_str(), "enableICloud" | "syncICloud") {
            let account = cloud_user.as_deref().ok_or("icloudDisabled")?;
            library_changed = icloud::sync(db, &stats, account).await?;
        }
        let last_icloud_sync = if let Some(account) = &cloud_user {
            let conn = db.0.lock().map_err(|_| "icloudDatabase")?;
            icloud::read_kv::<icloud::Baseline>(&conn, &icloud::baseline_key(&stats, account))?
                .and_then(|state| state.last_sync)
        } else {
            None
        };
        Ok(AppleAccountStatus {
            supported: true,
            reading_stats_key: Some(stats),
            google_supported: false,
            dropbox_supported: false,
            provider: Some("apple"),
            icloud_supported: true,
            icloud_enabled: cloud_user.is_some(),
            last_icloud_sync,
            library_changed,
        })
    }
}

#[tauri::command]
pub async fn apple_account_action(
    action: String,
    db: tauri::State<'_, crate::db::DbState>,
    app: tauri::AppHandle,
) -> Result<AppleAccountStatus, String> {
    if !GOOGLE_AND_DROPBOX_SIGN_IN_ENABLED
        && matches!(action.as_str(), "signInGoogle" | "signInDropbox")
    {
        return Err("cancelled".into());
    }
    let mut status = execute_account_action(action, &db, app).await?;
    status.google_supported &= GOOGLE_AND_DROPBOX_SIGN_IN_ENABLED;
    status.dropbox_supported &= GOOGLE_AND_DROPBOX_SIGN_IN_ENABLED;
    Ok(status)
}

async fn execute_account_action(
    action: String,
    db: &crate::db::DbState,
    _app: tauri::AppHandle,
) -> Result<AppleAccountStatus, String> {
    #[cfg(all(target_os = "macos", feature = "app-store"))]
    {
        if action == "signOut" && desktop::has_session() {
            desktop::execute(action, db, &_app).await?;
            let mut status = native::execute("status".into(), db).await?;
            status.google_supported = desktop::google_configured();
            status.dropbox_supported = desktop::dropbox_configured();
            return Ok(status);
        }
        if matches!(action.as_str(), "signInGoogle" | "signInDropbox") || desktop::has_session() {
            return desktop::execute(action, db, &_app).await;
        }
        let mut status = native::execute(action, db).await?;
        status.google_supported = desktop::google_configured();
        status.dropbox_supported = desktop::dropbox_configured();
        return Ok(status);
    }
    #[cfg(any(
        target_os = "windows",
        target_os = "linux",
        all(target_os = "macos", not(feature = "app-store"))
    ))]
    return desktop::execute(action, db, &_app).await;

    #[cfg(all(target_os = "ios", not(target_abi = "sim")))]
    {
        if matches!(action.as_str(), "signInGoogle" | "signInDropbox")
            || (action != "signOut" && ios_google::has_session())
        {
            return ios_google::execute(&action, db, &_app).await;
        }
        if action == "signOut" && ios_google::has_session() {
            ios_google::execute(&action, db, &_app).await?;
            let mut status = native::execute("status".into(), db).await?;
            status.google_supported = true;
            status.dropbox_supported = hosted::origin().is_some();
            return Ok(status);
        }
        let mut status = native::execute(action, db).await?;
        status.google_supported = true;
        status.dropbox_supported = hosted::origin().is_some();
        return Ok(status);
    }

    #[cfg(all(target_os = "ios", target_abi = "sim"))]
    return ios_google::execute(&action, db, &_app).await;

    #[cfg(target_os = "android")]
    return android_google::execute(&action, db, &_app).await;

    #[cfg(not(any(
        target_os = "windows",
        target_os = "linux",
        target_os = "macos",
        target_os = "ios",
        target_os = "android",
    )))]
    {
        let _ = db;
        if action == "status" {
            Ok(AppleAccountStatus::default())
        } else {
            Err("appleUnsupported".into())
        }
    }
}
