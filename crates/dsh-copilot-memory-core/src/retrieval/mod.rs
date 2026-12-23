//! Host-independent retrieval: FTS5 tokens/ranking, optional sqlite-vec, graph CTE and RRF fusion.
pub mod filter;
pub mod fts;
pub mod fusion;
pub mod graph;
pub(crate) mod search;
pub mod vector;

use crate::error::{self, error};
use dsh_copilot_contracts::error::{DomainErrorCode, DomainErrorInfo};
use rusqlite::Connection;

pub use graph::DEFAULT_GRAPH_DEPTH;
pub use vector::{EmbeddingSpace, VectorItem};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DerivedVerification {
    pub ok: bool,
    pub expected: u64,
    pub indexed: u64,
    pub missing: u64,
    pub extra: u64,
    pub duplicates: u64,
    pub graph: graph::GraphConsistency,
    pub vector_entries: u64,
    pub vector_stale: u64,
    pub vector_mismatches: u64,
}

fn db_error(err: rusqlite::Error) -> DomainErrorInfo {
    error::sqlite_failure(
        &err,
        DomainErrorCode::MemoryLedgerUnavailable,
        "memory retrieval index failed",
    )
}

/// Create derived tables and reconcile FTS/graph with the authoritative ledger. Runs on the single writer at open.
pub fn initialize_derived(conn: &Connection) -> Result<(), DomainErrorInfo> {
    fts::ensure_fts(conn).map_err(db_error)?;
    vector::ensure_ready(conn).map_err(db_error)?;
    graph::ensure_graph(conn).map_err(db_error)?;
    fts::sync_fts_if_needed(conn).map_err(db_error)?;
    graph::sync_graph_if_needed(conn).map_err(db_error)?;
    Ok(())
}

/// Recreate FTS5 and graph indexes from the ledger. The caller owns the transaction; authoritative tables are untouched.
pub fn rebuild_derived(conn: &Connection) -> Result<(), DomainErrorInfo> {
    fts::ensure_fts(conn).map_err(db_error)?;
    conn.execute("DROP TABLE IF EXISTS commitment_fts", [])
        .map_err(db_error)?;
    fts::ensure_fts(conn).map_err(db_error)?;
    fts::rebuild_fts(conn).map_err(db_error)?;
    graph::ensure_graph(conn).map_err(db_error)?;
    conn.execute("DELETE FROM graph_edges", [])
        .map_err(db_error)?;
    graph::rebuild_graph(conn).map_err(db_error)?;
    Ok(())
}

/// Read-only comparison of FTS5, vec metadata and typed graph against authoritative rows.
pub fn verify_derived(conn: &Connection) -> Result<DerivedVerification, DomainErrorInfo> {
    fts::ensure_fts(conn).map_err(db_error)?;
    vector::ensure_ready(conn).map_err(db_error)?;
    graph::ensure_graph(conn).map_err(db_error)?;
    let (expected, indexed, missing_ids, extra_ids, duplicates) = search::fts_consistency(conn)?;
    let graph = graph::consistency(conn).map_err(db_error)?;
    let (vector_entries, vector_stale, mut vector_mismatches) = search::vector_row_counts(conn)?;
    if let Some(row_mismatches) = vector::vector_table_row_mismatches(conn).map_err(db_error)? {
        vector_mismatches += row_mismatches;
    }
    let indexed_expected = indexed.min(expected);
    let missing = expected.saturating_sub(indexed) + extra_ids.len() as u64 + duplicates;
    let ok = expected == indexed
        && missing_ids.is_empty()
        && extra_ids.is_empty()
        && duplicates == 0
        && graph.expected_edges == graph.indexed_edges
        && graph.missing_edges == 0
        && graph.extra_edges == 0
        && graph.signature_ok
        && vector_mismatches == 0;
    Ok(DerivedVerification {
        ok,
        expected,
        indexed: indexed_expected,
        missing,
        extra: extra_ids.len() as u64,
        duplicates,
        graph,
        vector_entries,
        vector_stale,
        vector_mismatches,
    })
}

/// Index-aware hard-delete helper for a commitment. Caller owns the transaction and authoritative deletes.
pub fn purge_commitment(
    conn: &Connection,
    commitment_id: &str,
    evidence_ids: &[String],
) -> Result<Vec<String>, DomainErrorInfo> {
    let mut warnings: Vec<String> = Vec::new();
    fts::remove_commitment(conn, commitment_id).map_err(|err| {
        warnings.push("fts-purge-failed".to_string());
        db_error(err)
    })?;
    let (_entries, _rows, vector_warnings) = vector::purge_commitment(conn, commitment_id)?;
    warnings.extend(vector_warnings);
    if let Err(err) = graph::purge_commitment(conn, commitment_id, evidence_ids) {
        warnings.push("graph-purge-failed".to_string());
        return Err(db_error(err));
    }
    Ok(warnings)
}

/// Index-aware hard-delete helper for envelope evidence removed without a commitment.
pub fn purge_evidence(
    conn: &Connection,
    evidence_ids: &[String],
) -> Result<Vec<String>, DomainErrorInfo> {
    graph::purge_evidence(conn, evidence_ids).map_err(|err| {
        let _ = err;
        error(
            DomainErrorCode::MemoryLedgerWriteFailed,
            "memory retrieval cleanup failed",
        )
    })?;
    vector::purge_evidence(conn, evidence_ids)?;
    Ok(Vec::new())
}

/// Remove derived rows whose authoritative commitment no longer exists. Used after write use cases
/// owned by sibling tickets (governance/transfer) that share this ledger transaction owner.
pub fn prune_orphans(conn: &Connection) -> Result<(), DomainErrorInfo> {
    fts::ensure_fts(conn).map_err(db_error)?;
    conn.execute("DELETE FROM commitment_fts WHERE commitment_id NOT IN (SELECT id FROM commitments)", []).map_err(db_error)?;
    let orphan_ids: Vec<String> = {
        let mut statement = conn.prepare("SELECT DISTINCT v.commitment_id FROM vector_entries v LEFT JOIN commitments c ON c.id = v.commitment_id WHERE c.id IS NULL").map_err(db_error)?;
        let rows = statement.query_map([], |row| row.get::<_, String>(0)).map_err(db_error)?;
        rows.collect::<rusqlite::Result<Vec<_>>>().map_err(db_error)?
    };
    for id in orphan_ids { vector::purge_commitment(conn, &id)?; }
    Ok(())
}
