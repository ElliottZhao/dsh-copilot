use rusqlite::Connection;
use std::time::Duration;
use super::error::{MediaError, MediaResult};

pub const CURRENT_SCHEMA_VERSION: i64 = 11;
pub const WAL_AUTOCHECKPOINT_PAGES: i64 = 512;
pub struct Migration { pub version: i64, pub name: &'static str, pub sql: &'static str }
const V1: &str = include_str!("sql/v1.sql");
const V2: &str = include_str!("sql/v2.sql");
const V3: &str = include_str!("sql/v3.sql");
const V4: &str = include_str!("sql/v4.sql");
const V5: &str = include_str!("sql/v5.sql");
const V6: &str = include_str!("sql/v6.sql");
const V7: &str = include_str!("sql/v7.sql");
const V8: &str = include_str!("sql/v8.sql");
const V9: &str = include_str!("sql/v9.sql");
const V10: &str = include_str!("sql/v10.sql");
const V11: &str = include_str!("sql/v11.sql");
pub const MIGRATIONS: &[Migration] = &[
    Migration { version: 1, name: "media-tracer-schema-v1", sql: V1 },
    Migration { version: 2, name: "media-speech-read-v2", sql: V2 },
    Migration { version: 3, name: "media-search-and-inspect-v3", sql: V3 },
    Migration { version: 4, name: "media-music-and-diarization-v4", sql: V4 },
    Migration { version: 5, name: "media-embedding-index-v5", sql: V5 },
    Migration { version: 6, name: "media-retention-cleanup-v6", sql: V6 },
    Migration { version: 7, name: "media-sampling-policy-v7", sql: V7 },
    Migration { version: 8, name: "media-analyzer-identity-v8", sql: V8 },
    Migration { version: 9, name: "media-access-grants-v9", sql: V9 },
    Migration { version: 10, name: "media-reconnaissance-v10", sql: V10 },
    Migration { version: 11, name: "media-recon-queue-quota-v11", sql: V11 },
];

fn migration_failed() -> MediaError { MediaError::new(dsh_copilot_contracts::error::DomainErrorCode::MediaMigrationFailed, "media store schema migration failed; writes are refused") }

pub fn configure(conn: &Connection) -> MediaResult<()> {
    conn.busy_timeout(Duration::from_secs(5)).map_err(|_| super::error::MediaError::storage())?;
    conn.pragma_update(None, "foreign_keys", "ON").map_err(|_| super::error::MediaError::storage())?;
    Ok(())
}

pub fn schema_version(conn: &Connection) -> MediaResult<i64> {
    conn.query_row("PRAGMA user_version", [], |row| row.get(0)).map_err(|_| migration_failed())
}

/// Run every pending migration in one immediate transaction. `PRAGMA user_version` is authoritative.
pub fn migrate(conn: &mut Connection) -> MediaResult<i64> {
    let current = schema_version(conn)?;
    if current > CURRENT_SCHEMA_VERSION { return Err(migration_failed()); }
    if current == CURRENT_SCHEMA_VERSION { return Ok(current); }
    if current == 0 {
        // A fresh owned database only. A database that already has user tables but reports zero is not guessed at.
        let tables: i64 = conn.query_row("SELECT count(*) FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'", [], |row| row.get(0)).map_err(|_| migration_failed())?;
        if tables > 0 { return Err(migration_failed()); }
    }
    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate).map_err(|_| migration_failed())?;
    tx.busy_timeout(Duration::from_secs(5)).map_err(|_| migration_failed())?;
    tx.pragma_update(None, "foreign_keys", "ON").map_err(|_| migration_failed())?;
    for migration in MIGRATIONS.iter().filter(|migration| migration.version > current) {
        tx.execute_batch(migration.sql).map_err(|_| migration_failed())?;
        tx.pragma_update(None, "user_version", migration.version).map_err(|_| migration_failed())?;
        if migration.version >= 2 { let _ = tx.execute("INSERT OR REPLACE INTO schema_meta(key, value) VALUES ('schema_version', ?1)", [migration.version.to_string()]); }
    }
    tx.pragma_update(None, "user_version", CURRENT_SCHEMA_VERSION).map_err(|_| migration_failed())?;
    tx.commit().map_err(|_| migration_failed())?;
    let _: i64 = conn.query_row("PRAGMA wal_autocheckpoint", [], |row| row.get(0)).unwrap_or(WAL_AUTOCHECKPOINT_PAGES);
    Ok(CURRENT_SCHEMA_VERSION)
}

#[cfg(test)] mod tests { use super::*; #[test] fn fresh_database_reaches_current_schema_and_seeds_are_present() { let mut c = Connection::open_in_memory().unwrap(); configure(&c).unwrap(); assert_eq!(migrate(&mut c).unwrap(), CURRENT_SCHEMA_VERSION); let v: i64 = c.query_row("PRAGMA user_version", [], |r| r.get(0)).unwrap(); assert_eq!(v, CURRENT_SCHEMA_VERSION); let tables: i64 = c.query_row("SELECT count(*) FROM sqlite_master WHERE type = 'table' AND name IN ('media_assets','media_evidence','media_recon_jobs','media_analyzer_identities','media_access_grants','media_recon_observations')", [], |r| r.get(0)).unwrap(); assert_eq!(tables, 6); } }
