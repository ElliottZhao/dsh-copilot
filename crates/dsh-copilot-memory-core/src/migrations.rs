//! Explicit v1-v10 memory ledger migration manifest and atomic completeness gate.
use crate::error::{self, migration_failed};
use dsh_copilot_contracts::error::DomainErrorCode;
use rusqlite::Connection;
use serde::Deserialize;
use std::collections::HashSet;
use std::sync::OnceLock;

pub const CURRENT_SCHEMA_VERSION: u32 = 10;
const V1: &str = include_str!("schema/v1.sql");
const V2: &str = include_str!("schema/v2.sql");
const V3: &str = include_str!("schema/v3.sql");
const V4: &str = include_str!("schema/v4.sql");
const V5: &str = include_str!("schema/v5.sql");
const V6: &str = include_str!("schema/v6.sql");
const V7: &str = include_str!("schema/v7.sql");
const V8: &str = include_str!("schema/v8.sql");
const V9: &str = include_str!("schema/v9.sql");
const V10: &str = include_str!("schema/v10.sql");
const MANIFEST_JSON: &str = include_str!("schema/manifest.json");

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MigrationMeta {
    version: u32,
    #[allow(dead_code)]
    name: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ComplianceColumn {
    table: String,
    column: String,
    definition: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SchemaManifest {
    current_schema_version: u32,
    migrations: Vec<MigrationMeta>,
    v10_tables: Vec<String>,
    v10_indexes: Vec<String>,
    compliance_columns: Vec<ComplianceColumn>,
}

fn manifest() -> &'static SchemaManifest {
    static MANIFEST: OnceLock<SchemaManifest> = OnceLock::new();
    MANIFEST.get_or_init(|| serde_json::from_str(MANIFEST_JSON).expect("embedded schema manifest is valid"))
}

fn legacy_sql(version: u32) -> Option<&'static str> {
    match version {
        1 => Some(V1), 2 => Some(V2), 3 => Some(V3), 4 => Some(V4), 5 => Some(V5),
        6 => Some(V6), 7 => Some(V7), 8 => Some(V8), 9 => Some(V9), _ => None,
    }
}

fn validate_manifest() -> Result<(), dsh_copilot_contracts::error::DomainErrorInfo> {
    let manifest = manifest();
    if manifest.current_schema_version != CURRENT_SCHEMA_VERSION {
        return Err(migration_failed("memory ledger migration manifest does not reach the supported version"));
    }
    let mut expected = 0u32;
    for migration in &manifest.migrations {
        if migration.version != expected + 1 {
            return Err(migration_failed("memory ledger migrations are not contiguously ordered"));
        }
        expected = migration.version;
    }
    if expected != CURRENT_SCHEMA_VERSION {
        return Err(migration_failed("memory ledger migrations are not contiguously ordered"));
    }
    Ok(())
}

pub fn schema_version(conn: &Connection) -> Result<u32, dsh_copilot_contracts::error::DomainErrorInfo> {
    conn.query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))
        .map(|value| value as u32)
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger is unavailable"))
}

/// Complete the ordered migration chain, or leave every prior version and object untouched on failure.
pub fn migrate(conn: &mut Connection) -> Result<(), dsh_copilot_contracts::error::DomainErrorInfo> {
    validate_manifest()?;
    let manifest = manifest();
    let version = schema_version(conn)?;
    if version > CURRENT_SCHEMA_VERSION {
        return Err(migration_failed("memory ledger schema version is newer than supported"));
    }
    if version != 0 && !manifest.migrations.iter().any(|entry| entry.version == version) {
        return Err(migration_failed("memory ledger schema version has no ordered migration path"));
    }

    let integrity: String = conn
        .query_row("PRAGMA quick_check(1)", [], |row| row.get(0))
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger integrity check failed"))?;
    if integrity != "ok" {
        return Err(error::ledger_unavailable("memory ledger integrity check failed"));
    }
    if version == CURRENT_SCHEMA_VERSION {
        return verify_or_reconcile_v10(conn);
    }

    conn.execute_batch("BEGIN IMMEDIATE")
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryMigrationFailed, "memory ledger migration failed"))?;
    let outcome = (|| -> Result<(), dsh_copilot_contracts::error::DomainErrorInfo> {
        let mut current = version;
        for migration in &manifest.migrations {
            if migration.version <= current {
                continue;
            }
            if migration.version != current + 1 {
                return Err(migration_failed("memory ledger migration is out of order"));
            }
            let sql = if migration.version == 10 {
                V10
            } else {
                legacy_sql(migration.version).ok_or_else(|| migration_failed("memory ledger migration is missing"))?
            };
            conn.execute_batch(sql).map_err(|err| {
                error::sqlite_failure(&err, DomainErrorCode::MemoryMigrationFailed, "memory ledger migration failed")
            })?;
            if migration.version == 10 {
                apply_compliance_columns(conn)?;
                apply_team_acl_columns(conn)?;
            }
            conn.execute_batch(&format!("PRAGMA user_version = {}", migration.version))
                .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryMigrationFailed, "memory ledger migration failed"))?;
            current = migration.version;
        }
        // schema_meta is diagnostic only; PRAGMA user_version remains authoritative.
        let _ = conn.execute("UPDATE schema_meta SET value = ?1 WHERE key = 'schema_version'", [current.to_string()]);
        if current == CURRENT_SCHEMA_VERSION {
            verify_v10_gate(conn)?;
        }
        Ok(())
    })();
    if let Err(failure) = outcome {
        let _ = conn.execute_batch("ROLLBACK");
        return Err(failure);
    }
    conn.execute_batch("COMMIT")
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryMigrationFailed, "memory ledger migration failed"))
}

fn table_columns(conn: &Connection, table: &str) -> Result<Vec<String>, dsh_copilot_contracts::error::DomainErrorInfo> {
    let mut statement = conn
        .prepare(&format!("PRAGMA table_info({table})"))
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryMigrationFailed, "memory ledger migration failed"))?;
    let rows = statement
        .query_map([], |row| row.get::<_, String>(1))
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryMigrationFailed, "memory ledger migration failed"))?;
    let mut columns = Vec::new();
    for row in rows {
        columns.push(row.map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryMigrationFailed, "memory ledger migration failed"))?);
    }
    Ok(columns)
}

fn apply_compliance_columns(conn: &Connection) -> Result<(), dsh_copilot_contracts::error::DomainErrorInfo> {
    for entry in &manifest().compliance_columns {
        let columns = table_columns(conn, &entry.table)?;
        if columns.is_empty() || columns.iter().any(|column| column == &entry.column) {
            continue;
        }
        let sql = format!("ALTER TABLE {} ADD COLUMN {} {}", entry.table, entry.column, entry.definition);
        conn.execute_batch(&sql)
            .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryMigrationFailed, "memory ledger migration failed"))?;
    }
    Ok(())
}

fn apply_team_acl_columns(conn: &Connection) -> Result<(), dsh_copilot_contracts::error::DomainErrorInfo> {
    let columns = table_columns(conn, "memory_record_versions")?;
    if !columns.is_empty() {
        if !columns.iter().any(|column| column == "space_id") {
            conn.execute_batch("ALTER TABLE memory_record_versions ADD COLUMN space_id TEXT")
                .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryMigrationFailed, "memory ledger migration failed"))?;
        }
        if !columns.iter().any(|column| column == "origin_ref") {
            conn.execute_batch("ALTER TABLE memory_record_versions ADD COLUMN origin_ref TEXT")
                .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryMigrationFailed, "memory ledger migration failed"))?;
        }
    }
    conn.execute_batch("CREATE INDEX IF NOT EXISTS idx_memory_record_versions_space ON memory_record_versions(space_id)")
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryMigrationFailed, "memory ledger migration failed"))?;
    Ok(())
}

fn verify_v10_gate(conn: &Connection) -> Result<(), dsh_copilot_contracts::error::DomainErrorInfo> {
    let manifest = manifest();
    let mut statement = conn
        .prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'index')")
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryMigrationFailed, "memory ledger migration validation failed"))?;
    let names = statement
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryMigrationFailed, "memory ledger migration validation failed"))?;
    let mut present = HashSet::new();
    for name in names {
        present.insert(name.map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryMigrationFailed, "memory ledger migration validation failed"))?);
    }
    if manifest.v10_tables.iter().any(|name| !present.contains(name))
        || manifest.v10_indexes.iter().any(|name| !present.contains(name))
    {
        return Err(migration_failed("memory ledger migration validation failed"));
    }
    for table in &manifest.v10_tables {
        let columns = table_columns(conn, table)?;
        if !columns.iter().any(|column| column == "sensitivity")
            || !columns.iter().any(|column| column == "retention_policy")
        {
            return Err(migration_failed("memory ledger migration validation failed"));
        }
    }
    // Probe FTS5 itself. The legacy derived commitment_fts table is optional here; #70 owns derived indexes.
    conn.execute_batch("CREATE VIRTUAL TABLE IF NOT EXISTS temp.dsh_fts5_probe USING fts5(x); DROP TABLE temp.dsh_fts5_probe;")
        .map_err(|_| error::ledger_unavailable("memory ledger requires sqlite fts5"))?;
    Ok(())
}

/// Old v10 ledgers were written before later Round 2-4 tables/columns were added to the same v10
/// schema revision. Re-running the idempotent v10 DDL plus its compliance/team columns repairs
/// those ledgers in place; an unrelated or empty database still fails the normal v10 gate.
fn verify_or_reconcile_v10(conn: &mut Connection) -> Result<(), dsh_copilot_contracts::error::DomainErrorInfo> {
    if verify_v10_gate(conn).is_ok() {
        return Ok(());
    }
    let base: i64 = conn
        .query_row("SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'commitments'", [], |row| row.get(0))
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryMigrationFailed, "memory ledger migration validation failed"))?;
    if base == 0 {
        return Err(migration_failed("memory ledger migration validation failed"));
    }
    conn.execute_batch("BEGIN IMMEDIATE")
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryMigrationFailed, "memory ledger migration failed"))?;
    let outcome = (|| -> Result<(), dsh_copilot_contracts::error::DomainErrorInfo> {
        conn.execute_batch(V10).map_err(|err| {
            error::sqlite_failure(&err, DomainErrorCode::MemoryMigrationFailed, "memory ledger migration failed")
        })?;
        apply_compliance_columns(conn)?;
        apply_team_acl_columns(conn)?;
        verify_v10_gate(conn)
    })();
    if let Err(failure) = outcome {
        let _ = conn.execute_batch("ROLLBACK");
        return Err(failure);
    }
    conn.execute_batch("COMMIT")
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryMigrationFailed, "memory ledger migration failed"))
}
