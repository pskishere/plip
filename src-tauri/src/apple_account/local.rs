use crate::db::DbState;
use keyring::{Entry, Error as KeyringError};
use sha2::{Digest, Sha256};
use tauri::async_runtime::Mutex;

pub(super) static LOCK: Mutex<()> = Mutex::const_new(());

pub(super) fn credential(account: &str) -> Result<Entry, &'static str> {
    #[cfg(target_os = "android")]
    {
        static READY: std::sync::OnceLock<Result<(), &'static str>> = std::sync::OnceLock::new();
        (*READY.get_or_init(|| {
            android_keyring::set_android_keyring_credential_builder().map_err(|_| "appleKeychain")
        }))?;
    }
    Entry::new("com.pskishere.plip.apple-account", account).map_err(|_| "appleKeychain")
}

pub(super) fn read(entry: &Entry) -> Result<Option<String>, &'static str> {
    match entry.get_password() {
        Ok(user) => Ok(Some(user)),
        Err(KeyringError::NoEntry) => Ok(None),
        Err(_) => Err("appleKeychain"),
    }
}

pub(super) fn clear(entry: &Entry) -> Result<(), &'static str> {
    match entry.delete_credential() {
        Ok(()) | Err(KeyringError::NoEntry) => Ok(()),
        Err(_) => Err("appleKeychain"),
    }
}

pub(super) fn stats_key(provider: &str, user: &str, db: &DbState) -> Result<String, &'static str> {
    let key = format!("daily_stats:{provider}:{:x}", Sha256::digest(user));
    let mut conn = db.0.lock().map_err(|_| "appleReadingStats")?;
    migrate_reading_stats(&mut conn, &key).map_err(|_| "appleReadingStats")?;
    Ok(key)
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_reading_history_is_preserved_for_the_first_account_only() {
        let mut db = rusqlite::Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
             INSERT INTO kv VALUES ('daily_stats', '[{\"date\":\"2026-11-28\",\"seconds\":120}]');",
        )
        .unwrap();
        migrate_reading_stats(&mut db, "daily_stats:apple:first").unwrap();
        migrate_reading_stats(&mut db, "daily_stats:google:other").unwrap();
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
            value("daily_stats:google:other"),
            Err(rusqlite::Error::QueryReturnedNoRows)
        ));
    }
}
