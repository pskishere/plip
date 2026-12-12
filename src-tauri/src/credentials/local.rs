use crate::db::DbState;

/// The reading history belongs to the device now that no account names it.
pub(crate) const STATS_KEY: &str = "daily_stats:local";

#[cfg(target_os = "android")]
pub(crate) fn credential(account: &str) -> Result<keyring::Entry, &'static str> {
    static READY: std::sync::OnceLock<Result<(), &'static str>> = std::sync::OnceLock::new();
    (*READY.get_or_init(|| {
        android_keyring::set_android_keyring_credential_builder().map_err(|_| "appleKeychain")
    }))?;
    // The service name stays as it is, so the credentials already stored under
    // it keep working.
    keyring::Entry::new("com.pskishere.plip.apple-account", account).map_err(|_| "appleKeychain")
}

pub(crate) fn stats_key(db: &DbState) -> Result<String, &'static str> {
    let mut conn = db.0.lock().map_err(|_| "appleReadingStats")?;
    migrate_reading_stats(&mut conn).map_err(|_| "appleReadingStats")?;
    Ok(STATS_KEY.to_owned())
}

fn migrate_reading_stats(conn: &mut rusqlite::Connection) -> rusqlite::Result<()> {
    let tx = conn.transaction()?;
    tx.execute(
        "INSERT OR IGNORE INTO kv (key, value) SELECT ?1, value FROM kv WHERE key = 'daily_stats'",
        [STATS_KEY],
    )?;
    tx.commit()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_legacy_reading_history_moves_to_the_local_key() {
        let mut db = rusqlite::Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
             INSERT INTO kv VALUES ('daily_stats', '[{\"date\":\"2026-11-28\",\"seconds\":120}]');",
        )
        .unwrap();
        migrate_reading_stats(&mut db).unwrap();
        let value = |key| {
            db.query_row("SELECT value FROM kv WHERE key = ?1", [key], |row| {
                row.get::<_, String>(0)
            })
        };
        assert_eq!(
            value(STATS_KEY).unwrap(),
            value("daily_stats").unwrap()
        );
    }

    #[test]
    fn the_reading_history_of_the_device_survives_the_migration() {
        let mut db = rusqlite::Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
             INSERT INTO kv VALUES ('daily_stats', '[{\"date\":\"2026-11-28\",\"seconds\":120}]');
             INSERT INTO kv VALUES ('daily_stats:local', '[{\"date\":\"2026-12-01\",\"seconds\":60}]');",
        )
        .unwrap();
        migrate_reading_stats(&mut db).unwrap();
        let value = db
            .query_row("SELECT value FROM kv WHERE key = ?1", [STATS_KEY], |row| {
                row.get::<_, String>(0)
            })
            .unwrap();
        assert_eq!(value, "[{\"date\":\"2026-12-01\",\"seconds\":60}]");
    }
}
