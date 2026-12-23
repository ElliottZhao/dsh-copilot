//! Optional sqlite-vec KNN index with explicit model/dimension/text-version/generation metadata.
use crate::error::{self, error};
use crate::retrieval::filter::HardFilterSql;
use crate::safety::{contains_secret_like_text, hash_text};
use dsh_copilot_contracts::error::{DomainErrorCode, DomainErrorInfo};
use regex::Regex;
use rusqlite::types::Value;
use rusqlite::{Connection, LoadExtensionGuard, OptionalExtension, params, params_from_iter};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::OnceLock;

pub const EMBEDDING_TEXT_VERSION: &str = "commitment.content.v1";
pub const MAX_VECTOR_DIMENSION: u32 = 4096;
pub const EMBEDDING_BATCH_SIZE: usize = 32;
pub const PINNED_SQLITE_VEC_VERSION: &str = "0.1.9";

pub const VECTOR_SCHEMA_SQL: &str = "
  CREATE TABLE IF NOT EXISTS vector_spaces (
    model TEXT NOT NULL, dimension INTEGER NOT NULL, text_version TEXT NOT NULL,
    generation TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL,
    PRIMARY KEY (model, dimension, text_version)
  );
  CREATE TABLE IF NOT EXISTS vector_entries (
    rowid INTEGER PRIMARY KEY AUTOINCREMENT, commitment_id TEXT NOT NULL,
    model TEXT NOT NULL, dimension INTEGER NOT NULL, text_version TEXT NOT NULL,
    generation TEXT NOT NULL, stale INTEGER NOT NULL DEFAULT 0, content_hash TEXT NOT NULL,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    UNIQUE (commitment_id, model, dimension, text_version)
  );
  CREATE INDEX IF NOT EXISTS idx_vector_entries_space ON vector_entries(model, dimension, text_version, stale);
  CREATE INDEX IF NOT EXISTS idx_vector_entries_commitment ON vector_entries(commitment_id);
";

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EmbeddingSpace {
    pub model: String,
    pub dimension: u32,
    pub text_version: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct VectorItem {
    pub commitment_id: String,
    pub content_hash: String,
    pub vector: Vec<f64>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct VectorHit {
    pub commitment_id: String,
    pub distance: f64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VectorRow {
    pub id: String,
    pub content: String,
    pub content_hash: String,
}

fn model_pattern() -> &'static Regex {
    static P: OnceLock<Regex> = OnceLock::new();
    P.get_or_init(|| Regex::new(r"^[A-Za-z0-9._:/@+-]{1,200}$").expect("model pattern"))
}
fn text_version_pattern() -> &'static Regex {
    static P: OnceLock<Regex> = OnceLock::new();
    P.get_or_init(|| Regex::new(r"^[A-Za-z0-9._:-]{1,64}$").expect("text version pattern"))
}

pub fn normalize_space(
    model: &str,
    dimension: u32,
    text_version: Option<&str>,
) -> Result<EmbeddingSpace, DomainErrorInfo> {
    let trimmed = model.trim();
    if !model_pattern().is_match(trimmed) {
        return Err(error::invalid(
            "embedding model must be a non-empty bounded identifier",
        ));
    }
    if dimension == 0 || dimension > MAX_VECTOR_DIMENSION {
        return Err(error::invalid(
            "embedding dimension must be a positive integer within bounds",
        ));
    }
    let version = text_version.unwrap_or(EMBEDDING_TEXT_VERSION);
    if !text_version_pattern().is_match(version) {
        return Err(error::invalid(
            "embedding textVersion must be a bounded version label",
        ));
    }
    Ok(EmbeddingSpace {
        model: trimmed.to_string(),
        dimension,
        text_version: version.to_string(),
    })
}

pub fn validate_vector(vector: &[f64], dimension: u32) -> Result<(), DomainErrorInfo> {
    if vector.len() != dimension as usize {
        return Err(error(
            DomainErrorCode::Internal,
            "embedding vector dimension mismatch",
        ));
    }
    if vector.iter().any(|value| !value.is_finite()) {
        return Err(error(
            DomainErrorCode::Internal,
            "embedding vector contains a non-finite value",
        ));
    }
    Ok(())
}

pub fn vec_table_name(dimension: u32) -> Result<String, DomainErrorInfo> {
    if dimension == 0 || dimension > MAX_VECTOR_DIMENSION {
        return Err(error::invalid("invalid vector dimension"));
    }
    Ok(format!("commitment_vec_{dimension}"))
}

/// Load the pinned loadable extension on one connection and return its `vec_version()`.
pub fn load_extension_into(
    conn: &Connection,
    path: &str,
    expected_version: &str,
) -> Result<String, String> {
    if path.trim().is_empty() {
        return Err("empty extension path".to_string());
    }
    let _guard = unsafe { LoadExtensionGuard::new(conn) }
        .map_err(|_| "extension loading unavailable".to_string())?;
    unsafe { conn.load_extension(path, None::<&str>) }
        .map_err(|_| "sqlite-vec extension failed to load".to_string())?;
    let version: String = conn
        .query_row("SELECT vec_version()", [], |row| row.get(0))
        .map_err(|_| "sqlite-vec version probe failed".to_string())?;
    let numeric = version.trim().trim_start_matches('v');
    if numeric != expected_version {
        return Err("sqlite-vec version mismatch".to_string());
    }
    Ok(version)
}

pub fn ensure_ready(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(VECTOR_SCHEMA_SQL)
}

pub fn active_space(
    conn: &Connection,
) -> rusqlite::Result<Option<(EmbeddingSpace, String, String)>> {
    conn.query_row("SELECT model, dimension, text_version, generation, updated_at FROM vector_spaces WHERE active = 1 ORDER BY updated_at DESC LIMIT 1", [], |row| {
        Ok((EmbeddingSpace { model: row.get(0)?, dimension: row.get::<_, i64>(1)? as u32, text_version: row.get(2)? }, row.get(3)?, row.get(4)?))
    }).optional()
}

pub fn ensure_vec_table(conn: &Connection, dimension: u32) -> Result<String, DomainErrorInfo> {
    let name = vec_table_name(dimension)?;
    conn.execute_batch(&format!(
        "CREATE VIRTUAL TABLE IF NOT EXISTS {name} USING vec0(embedding float[{dimension}])"
    ))
    .map_err(|err| {
        error::sqlite_failure(
            &err,
            DomainErrorCode::MemoryLedgerUnavailable,
            "vector index is unavailable",
        )
    })?;
    Ok(name)
}

/// Activate one vector space (or refresh its generation) inside the caller's write transaction.
pub fn activate_space(
    conn: &Connection,
    space: &EmbeddingSpace,
    generation: &str,
    now: &str,
) -> Result<(), DomainErrorInfo> {
    ensure_vec_table(conn, space.dimension)?;
    conn.execute("UPDATE vector_spaces SET active = 0, updated_at = ?1 WHERE active = 1 AND NOT (model = ?2 AND dimension = ?3 AND text_version = ?4)", params![now, space.model, space.dimension, space.text_version])
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "vector index update failed"))?;
    conn.execute("INSERT INTO vector_spaces(model, dimension, text_version, generation, active, updated_at) VALUES (?1, ?2, ?3, ?4, 1, ?5) ON CONFLICT(model, dimension, text_version) DO UPDATE SET generation = excluded.generation, active = 1, updated_at = excluded.updated_at", params![space.model, space.dimension, space.text_version, generation, now])
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "vector index update failed"))?;
    Ok(())
}

pub fn mark_all_stale(conn: &Connection, now: &str) -> rusqlite::Result<()> {
    conn.execute(
        "UPDATE vector_entries SET stale = 1, updated_at = ?1 WHERE stale = 0",
        params![now],
    )
    .map(|_| ())
}

/// Eligible rows: non-secret sensitivity (commitment and evidence) and no credential-shaped content.
pub fn all_embeddable_rows(conn: &Connection) -> rusqlite::Result<Vec<VectorRow>> {
    let mut statement = conn.prepare("SELECT c.id, c.content, c.content_hash FROM commitments c LEFT JOIN evidence e ON e.id = c.evidence_id WHERE COALESCE(c.sensitivity, 'normal') <> 'secret' AND COALESCE(e.sensitivity, 'normal') <> 'secret' ORDER BY c.id ASC")?;
    let rows = statement.query_map([], |row| {
        Ok(VectorRow {
            id: row.get(0)?,
            content: row.get(1)?,
            content_hash: row.get(2)?,
        })
    })?;
    let mut out = Vec::new();
    for row in rows {
        let row = row?;
        if !contains_secret_like_text(&row.content) {
            out.push(row);
        }
    }
    Ok(out)
}

/// Rows without a fresh vector entry for this space (missing, stale or changed content hash).
pub fn pending_rows(conn: &Connection, space: &EmbeddingSpace) -> rusqlite::Result<Vec<VectorRow>> {
    let mut fresh: HashMap<String, String> = HashMap::new();
    {
        let mut statement = conn.prepare("SELECT commitment_id, content_hash FROM vector_entries WHERE model = ?1 AND dimension = ?2 AND text_version = ?3 AND stale = 0")?;
        let rows = statement.query_map(
            params![space.model, space.dimension, space.text_version],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
        )?;
        for row in rows {
            let (id, hash) = row?;
            fresh.insert(id, hash);
        }
    }
    Ok(all_embeddable_rows(conn)?
        .into_iter()
        .filter(|row| fresh.get(&row.id) != Some(&row.content_hash))
        .collect())
}

/// Validate each item against the authoritative ledger and write it into the active space. The caller owns the transaction.
pub fn write_vectors(
    conn: &Connection,
    space: &EmbeddingSpace,
    items: &[VectorItem],
    generation: &str,
    now: &str,
) -> Result<usize, DomainErrorInfo> {
    let active = active_space(conn).map_err(|err| {
        error::sqlite_failure(
            &err,
            DomainErrorCode::MemoryLedgerUnavailable,
            "vector index is unavailable",
        )
    })?;
    let Some((current, _, _)) = active else {
        return Ok(0);
    };
    if &current != space {
        return Ok(0);
    }
    let table = ensure_vec_table(conn, space.dimension)?;
    let mut written = 0usize;
    for item in items {
        validate_vector(&item.vector, space.dimension)?;
        let current_row: Option<(String, String, String)> = conn.query_row(
            "SELECT c.content, c.content_hash, COALESCE(e.sensitivity, 'normal') FROM commitments c LEFT JOIN evidence e ON e.id = c.evidence_id WHERE c.id = ?1", params![item.commitment_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        ).optional().map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "vector index is unavailable"))?;
        let Some((content, current_hash, sensitivity)) = current_row else {
            continue;
        };
        if current_hash != item.content_hash
            || sensitivity == "secret"
            || contains_secret_like_text(&content)
        {
            continue;
        }
        if let Some((rowid, dimension)) = conn.query_row("SELECT rowid, dimension FROM vector_entries WHERE commitment_id = ?1 AND model = ?2 AND dimension = ?3 AND text_version = ?4", params![item.commitment_id, space.model, space.dimension, space.text_version], |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?))).optional().map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "vector index is unavailable"))? {
            let old_table = format!("commitment_vec_{dimension}");
            conn.execute(&format!("DELETE FROM {old_table} WHERE rowid = ?1"), params![rowid]).map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "vector index write failed"))?;
            conn.execute("DELETE FROM vector_entries WHERE rowid = ?1", params![rowid]).map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "vector index write failed"))?;
        }
        conn.execute("INSERT INTO vector_entries(commitment_id, model, dimension, text_version, generation, stale, content_hash, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, 0, ?6, ?7, ?7)", params![item.commitment_id, space.model, space.dimension, space.text_version, generation, item.content_hash, now])
            .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "vector index write failed"))?;
        let rowid = conn.last_insert_rowid();
        let vector_json = serde_json::to_string(&item.vector).unwrap_or_else(|_| "[]".to_string());
        conn.execute(
            &format!("INSERT INTO {table}(rowid, embedding) VALUES (?1, ?2)"),
            params![rowid, vector_json],
        )
        .map_err(|err| {
            error::sqlite_failure(
                &err,
                DomainErrorCode::MemoryLedgerWriteFailed,
                "vector index write failed",
            )
        })?;
        written += 1;
    }
    if written > 0 {
        conn.execute("UPDATE vector_spaces SET generation = ?1, updated_at = ?2 WHERE model = ?3 AND dimension = ?4 AND text_version = ?5", params![generation, now, space.model, space.dimension, space.text_version])
            .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "vector index write failed"))?;
    }
    Ok(written)
}

/// Full recompute for one active space. Clears old metadata/vec rows for that space before inserting validated items.
pub fn replace_space_vectors(
    conn: &Connection,
    space: &EmbeddingSpace,
    items: &[VectorItem],
    generation: &str,
    now: &str,
) -> Result<usize, DomainErrorInfo> {
    let table = ensure_vec_table(conn, space.dimension)?;
    let old: Vec<(i64, i64)> = {
        let mut statement = conn.prepare("SELECT rowid, dimension FROM vector_entries WHERE model = ?1 AND dimension = ?2 AND text_version = ?3").map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "vector index is unavailable"))?;
        let rows = statement
            .query_map(
                params![space.model, space.dimension, space.text_version],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .map_err(|err| {
                error::sqlite_failure(
                    &err,
                    DomainErrorCode::MemoryLedgerUnavailable,
                    "vector index is unavailable",
                )
            })?;
        rows.collect::<rusqlite::Result<Vec<_>>>().map_err(|err| {
            error::sqlite_failure(
                &err,
                DomainErrorCode::MemoryLedgerUnavailable,
                "vector index is unavailable",
            )
        })?
    };
    for (rowid, dimension) in old {
        let old_table = format!("commitment_vec_{dimension}");
        conn.execute(
            &format!("DELETE FROM {old_table} WHERE rowid = ?1"),
            params![rowid],
        )
        .map_err(|err| {
            error::sqlite_failure(
                &err,
                DomainErrorCode::MemoryLedgerWriteFailed,
                "vector index write failed",
            )
        })?;
    }
    conn.execute(
        "DELETE FROM vector_entries WHERE model = ?1 AND dimension = ?2 AND text_version = ?3",
        params![space.model, space.dimension, space.text_version],
    )
    .map_err(|err| {
        error::sqlite_failure(
            &err,
            DomainErrorCode::MemoryLedgerWriteFailed,
            "vector index write failed",
        )
    })?;
    // Remove orphan vec0 rows for this dimension not represented by metadata.
    let known: std::collections::HashSet<i64> = {
        let mut statement = conn
            .prepare("SELECT rowid FROM vector_entries WHERE dimension = ?1")
            .map_err(|err| {
                error::sqlite_failure(
                    &err,
                    DomainErrorCode::MemoryLedgerUnavailable,
                    "vector index is unavailable",
                )
            })?;
        let rows = statement
            .query_map(params![space.dimension], |row| row.get::<_, i64>(0))
            .map_err(|err| {
                error::sqlite_failure(
                    &err,
                    DomainErrorCode::MemoryLedgerUnavailable,
                    "vector index is unavailable",
                )
            })?;
        rows.collect::<rusqlite::Result<std::collections::HashSet<_>>>()
            .map_err(|err| {
                error::sqlite_failure(
                    &err,
                    DomainErrorCode::MemoryLedgerUnavailable,
                    "vector index is unavailable",
                )
            })?
    };
    let vec_rowids: Vec<i64> = {
        let mut statement = conn
            .prepare(&format!("SELECT rowid FROM {table}"))
            .map_err(|err| {
                error::sqlite_failure(
                    &err,
                    DomainErrorCode::MemoryLedgerUnavailable,
                    "vector index is unavailable",
                )
            })?;
        let rows = statement
            .query_map([], |row| row.get::<_, i64>(0))
            .map_err(|err| {
                error::sqlite_failure(
                    &err,
                    DomainErrorCode::MemoryLedgerUnavailable,
                    "vector index is unavailable",
                )
            })?;
        rows.collect::<rusqlite::Result<Vec<_>>>().map_err(|err| {
            error::sqlite_failure(
                &err,
                DomainErrorCode::MemoryLedgerUnavailable,
                "vector index is unavailable",
            )
        })?
    };
    for rowid in vec_rowids {
        if !known.contains(&rowid) {
            conn.execute(
                &format!("DELETE FROM {table} WHERE rowid = ?1"),
                params![rowid],
            )
            .map_err(|err| {
                error::sqlite_failure(
                    &err,
                    DomainErrorCode::MemoryLedgerWriteFailed,
                    "vector index write failed",
                )
            })?;
        }
    }
    let written = write_vectors(conn, space, items, generation, now)?;
    if written > 0 {
        conn.execute("UPDATE vector_spaces SET generation = ?1, active = 1, updated_at = ?2 WHERE model = ?3 AND dimension = ?4 AND text_version = ?5", params![generation, now, space.model, space.dimension, space.text_version])
            .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "vector index write failed"))?;
    }
    Ok(written)
}

/// KNN only over hard-filtered, fresh, hash-matching rows in the active space. A missing vec0 module degrades to no hits.
pub fn knn_search(
    conn: &Connection,
    query: &[f64],
    space: &EmbeddingSpace,
    filter: &HardFilterSql,
    limit: u32,
) -> Result<Vec<VectorHit>, String> {
    if filter.empty || limit == 0 {
        return Ok(Vec::new());
    }
    validate_vector(query, space.dimension)
        .map_err(|_| "embedding query dimension mismatch".to_string())?;
    let table =
        vec_table_name(space.dimension).map_err(|_| "invalid vector dimension".to_string())?;
    let where_sql = filter.clauses.join(" AND ");
    let subquery = format!(
        "SELECT m2.rowid FROM vector_entries m2 JOIN commitments c ON c.id = m2.commitment_id LEFT JOIN evidence e ON e.id = c.evidence_id WHERE m2.model = ? AND m2.dimension = ? AND m2.text_version = ? AND m2.stale = 0 AND m2.content_hash = c.content_hash AND {where_sql}"
    );
    let count_sql = format!("SELECT COUNT(*) AS n FROM ({subquery})");
    let mut count_params: Vec<Value> = vec![
        Value::Text(space.model.clone()),
        Value::Integer(space.dimension as i64),
        Value::Text(space.text_version.clone()),
    ];
    count_params.extend(filter.params.iter().cloned());
    let count: i64 = conn
        .query_row(&count_sql, params_from_iter(count_params.iter()), |row| {
            row.get(0)
        })
        .map_err(|_| "vector index query failed".to_string())?;
    if count == 0 {
        return Ok(Vec::new());
    }
    let k = (limit as i64).min(count).max(1);
    let sql = format!(
        "SELECT m.commitment_id AS commitment_id, v.distance AS distance FROM {table} v JOIN vector_entries m ON m.rowid = v.rowid WHERE v.embedding MATCH ? AND v.k = ? AND v.rowid IN ({subquery}) ORDER BY v.distance ASC, m.commitment_id ASC"
    );
    let query_json =
        serde_json::to_string(query).map_err(|_| "embedding query encoding failed".to_string())?;
    let mut query_params: Vec<Value> = vec![
        Value::Text(query_json),
        Value::Integer(k),
        Value::Text(space.model.clone()),
        Value::Integer(space.dimension as i64),
        Value::Text(space.text_version.clone()),
    ];
    query_params.extend(filter.params.iter().cloned());
    let mut statement = conn
        .prepare(&sql)
        .map_err(|_| "vector index query failed".to_string())?;
    let rows = statement
        .query_map(params_from_iter(query_params.iter()), |row| {
            Ok(VectorHit {
                commitment_id: row.get(0)?,
                distance: row.get::<_, f64>(1)?,
            })
        })
        .map_err(|_| "vector index query failed".to_string())?;
    rows.collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|_| "vector index query failed".to_string())
}

pub fn stale_only_commitment_ids(
    conn: &Connection,
    space: &EmbeddingSpace,
) -> rusqlite::Result<std::collections::HashSet<String>> {
    let mut statement = conn.prepare("SELECT DISTINCT v.commitment_id FROM vector_entries v JOIN commitments c ON c.id = v.commitment_id WHERE v.stale = 1 AND NOT EXISTS (SELECT 1 FROM vector_entries f WHERE f.commitment_id = v.commitment_id AND f.model = ?1 AND f.dimension = ?2 AND f.text_version = ?3 AND f.stale = 0 AND f.content_hash = c.content_hash)")?;
    let rows = statement.query_map(
        params![space.model, space.dimension, space.text_version],
        |row| row.get::<_, String>(0),
    )?;
    rows.collect::<rusqlite::Result<std::collections::HashSet<_>>>()
}

/// Purge one commitment's vector metadata and (when the module is loaded) vec0 rows. Caller owns the transaction.
pub fn purge_commitment(
    conn: &Connection,
    commitment_id: &str,
) -> Result<(usize, usize, Vec<String>), DomainErrorInfo> {
    let mut warnings: Vec<String> = Vec::new();
    let records: Vec<(i64, i64)> = {
        let mut statement = conn
            .prepare("SELECT rowid, dimension FROM vector_entries WHERE commitment_id = ?1")
            .map_err(|err| {
                error::sqlite_failure(
                    &err,
                    DomainErrorCode::MemoryLedgerUnavailable,
                    "vector index is unavailable",
                )
            })?;
        let rows = statement
            .query_map(params![commitment_id], |row| Ok((row.get(0)?, row.get(1)?)))
            .map_err(|err| {
                error::sqlite_failure(
                    &err,
                    DomainErrorCode::MemoryLedgerUnavailable,
                    "vector index is unavailable",
                )
            })?;
        rows.collect::<rusqlite::Result<Vec<_>>>().map_err(|err| {
            error::sqlite_failure(
                &err,
                DomainErrorCode::MemoryLedgerUnavailable,
                "vector index is unavailable",
            )
        })?
    };
    let mut rows_deleted = 0usize;
    for (rowid, dimension) in &records {
        let table = format!("commitment_vec_{dimension}");
        match conn.execute(
            &format!("DELETE FROM {table} WHERE rowid = ?1"),
            params![rowid],
        ) {
            Ok(count) => rows_deleted += count,
            Err(_) => warnings.push("vec-row-purge-failed".to_string()),
        }
    }
    let entries = conn
        .execute(
            "DELETE FROM vector_entries WHERE commitment_id = ?1",
            params![commitment_id],
        )
        .map_err(|err| {
            error::sqlite_failure(
                &err,
                DomainErrorCode::MemoryLedgerWriteFailed,
                "vector index cleanup failed",
            )
        })?;
    Ok((entries, rows_deleted, warnings))
}

pub fn purge_evidence(_conn: &Connection, _evidence_ids: &[String]) -> Result<(), DomainErrorInfo> {
    Ok(())
}

/// Compare vec0 row counts with vector metadata per dimension. `None` means vec0 is not loaded on this connection.
pub fn vector_table_row_mismatches(conn: &Connection) -> rusqlite::Result<Option<u64>> {
    let mut dimensions: Vec<i64> = {
        let mut statement = conn.prepare("SELECT DISTINCT dimension FROM vector_entries")?;
        let rows = statement.query_map([], |row| row.get::<_, i64>(0))?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };
    {
        let mut statement = conn.prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'commitment_vec_%'",
        )?;
        let rows = statement.query_map([], |row| row.get::<_, String>(0))?;
        for row in rows {
            let name = row?;
            if let Some(suffix) = name.strip_prefix("commitment_vec_") {
                if let Ok(dimension) = suffix.parse::<i64>() {
                    if !dimensions.contains(&dimension) {
                        dimensions.push(dimension);
                    }
                }
            }
        }
    }
    let mut mismatch = 0u64;
    for dimension in dimensions {
        let table = format!("commitment_vec_{dimension}");
        let actual: i64 =
            match conn.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| {
                row.get(0)
            }) {
                Ok(value) => value,
                // A reader without the optional vec0 module cannot inspect the virtual table; metadata checks still run.
                Err(_) => return Ok(None),
            };
        let expected: i64 = conn.query_row(
            "SELECT COUNT(*) FROM vector_entries WHERE dimension = ?1",
            params![dimension],
            |row| row.get(0),
        )?;
        mismatch += (actual - expected).unsigned_abs();
    }
    Ok(Some(mismatch))
}

pub fn vector_generation(space: &EmbeddingSpace, items: &[VectorItem], now: &str) -> String {
    let mut seed = format!(
        "{}:{}:{}:{}",
        space.model, space.dimension, space.text_version, now
    );
    for item in items {
        seed.push_str(&format!(":{}:{}", item.commitment_id, item.content_hash));
    }
    format!("gen_{}", &hash_text(&seed)[..32])
}

#[allow(dead_code)]
fn _hash_helper_used(text: &str) -> String {
    hash_text(text)
}
