use serde::Serialize;

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppleAccountStatus {
    supported: bool,
    reading_stats_key: Option<String>,
    icloud_enabled: bool,
    last_icloud_sync: Option<u64>,
    library_changed: bool,
}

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
    use super::{icloud, AppleAccountStatus};
    use crate::db::DbState;
    use keyring::{Entry, Error as KeyringError};
    use sha2::{Digest, Sha256};
    use std::ffi::{c_char, c_void, CStr, CString};
    use tauri::async_runtime::{channel, Mutex, Sender};

    static LOCK: Mutex<()> = Mutex::const_new(());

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

    fn clear(keychain: &Entry) -> Result<(), String> {
        match keychain.delete_credential() {
            Ok(()) | Err(KeyringError::NoEntry) => Ok(()),
            Err(_) => Err("appleKeychain".into()),
        }
    }

    fn migrate_reading_stats(
        conn: &mut rusqlite::Connection,
        account_key: &str,
    ) -> rusqlite::Result<()> {
        let tx = conn.transaction()?;
        let first_account = tx.execute(
            "INSERT OR IGNORE INTO kv (key, value) VALUES ('daily_stats:apple:migrated', 'true')",
            [],
        )? == 1;
        if first_account {
            tx.execute(
                "INSERT OR IGNORE INTO kv (key, value) SELECT ?1, value FROM kv WHERE key = 'daily_stats'",
                [account_key],
            )?;
        }
        tx.commit()
    }

    pub async fn execute(action: String, db: &DbState) -> Result<AppleAccountStatus, String> {
        let _guard = LOCK.lock().await;
        let keychain = Entry::new("com.pskishere.plip.apple-account", "user-identifier")
            .map_err(|_| "appleKeychain")?;
        let read_user = || match keychain.get_password() {
            Ok(user) => Ok(Some(user)),
            Err(KeyringError::NoEntry) => Ok(None),
            Err(_) => Err("appleKeychain"),
        };
        let user = match action.as_str() {
            "status" | "verify" | "enableICloud" | "disableICloud" | "syncICloud" => {
                let mut user = read_user()?;
                if matches!(action.as_str(), "verify" | "enableICloud" | "syncICloud") {
                    if let Some(current) = &user {
                        if call("credential", current).await? == "expired" {
                            clear(&keychain)?;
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
                clear(&keychain)?;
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
                ..Default::default()
            });
        };
        let stats = format!("daily_stats:apple:{:x}", Sha256::digest(user));
        let preference = icloud::preference_key(&stats);
        let mut cloud_user = {
            let mut conn = db.0.lock().map_err(|_| "appleReadingStats")?;
            migrate_reading_stats(&mut conn, &stats).map_err(|_| "appleReadingStats")?;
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
            icloud_enabled: cloud_user.is_some(),
            last_icloud_sync,
            library_changed,
        })
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn legacy_reading_history_is_preserved_for_the_first_account_only() {
            let mut db = rusqlite::Connection::open_in_memory().unwrap();
            db.execute_batch(
                "CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
                 INSERT INTO kv VALUES ('daily_stats', '[{\"date\":\"2026-11-28\",\"seconds\":120}]');",
            ).unwrap();
            migrate_reading_stats(&mut db, "daily_stats:apple:first").unwrap();
            migrate_reading_stats(&mut db, "daily_stats:apple:other").unwrap();
            let value = |key| {
                db.query_row("SELECT value FROM kv WHERE key = ?1", [key], |row| {
                    row.get::<_, String>(0)
                })
            };
            assert_eq!(
                value("daily_stats:apple:first").unwrap(),
                value("daily_stats").unwrap()
            );
            assert!(matches!(
                value("daily_stats:apple:other"),
                Err(rusqlite::Error::QueryReturnedNoRows)
            ));
        }
    }
}

#[tauri::command]
pub async fn apple_account_action(
    action: String,
    db: tauri::State<'_, crate::db::DbState>,
) -> Result<AppleAccountStatus, String> {
    #[cfg(any(
        all(target_os = "ios", not(target_abi = "sim")),
        all(target_os = "macos", feature = "app-store")
    ))]
    return native::execute(action, &db).await;

    #[cfg(not(any(
        all(target_os = "ios", not(target_abi = "sim")),
        all(target_os = "macos", feature = "app-store")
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
