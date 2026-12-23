//! Index-aware hard-delete cascade for retrieval ticket #71. Full retention/audit policy is owned by #72.
use crate::error::{self, error};
use crate::retrieval;
use crate::runtime::JobControl;
use crate::scopes::actor_authorizes;
use crate::scopes::parse_scope_kind;
use dsh_copilot_contracts::core::{CallCtx, ScopeRef};
use dsh_copilot_contracts::error::{DomainErrorCode, DomainErrorInfo};
use dsh_copilot_contracts::memory::{MemoryForgetTarget, MemoryGovernResult};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};

fn db_error(err: rusqlite::Error) -> DomainErrorInfo {
    error::sqlite_failure(
        &err,
        DomainErrorCode::MemoryLedgerWriteFailed,
        "memory deletion failed",
    )
}

fn authorized(ctx: &CallCtx, scope_type: &str, scope_id: &str) -> bool {
    actor_authorizes(
        &ctx.actor,
        &ScopeRef {
            kind: parse_scope_kind(scope_type),
            id: scope_id.to_string(),
        },
    )
}

fn evidence_for_commitments(
    tx: &Connection,
    commitment_ids: &[String],
) -> Result<Vec<String>, DomainErrorInfo> {
    let mut evidence: Vec<String> = Vec::new();
    for id in commitment_ids {
        let primary: Option<Option<String>> = tx
            .query_row(
                "SELECT evidence_id FROM commitments WHERE id = ?1",
                params![id],
                |row| row.get(0),
            )
            .optional()
            .map_err(db_error)?;
        if let Some(Some(primary)) = primary {
            if !evidence.contains(&primary) {
                evidence.push(primary);
            }
        }
        let mut statement = tx
            .prepare("SELECT evidence_id FROM commitment_evidence WHERE commitment_id = ?1")
            .map_err(db_error)?;
        let rows = statement
            .query_map(params![id], |row| row.get::<_, String>(0))
            .map_err(db_error)?;
        for row in rows {
            let value = row.map_err(db_error)?;
            if !evidence.contains(&value) {
                evidence.push(value);
            }
        }
    }
    Ok(evidence)
}

fn delete_commitments(
    tx: &Connection,
    commitment_ids: &[String],
    control: &JobControl,
) -> Result<(), DomainErrorInfo> {
    let evidence_ids = evidence_for_commitments(tx, commitment_ids)?;
    for id in commitment_ids {
        control.checkpoint()?;
        tx.execute(
            "DELETE FROM commitment_evidence WHERE commitment_id = ?1",
            params![id],
        )
        .map_err(db_error)?;
        tx.execute(
            "DELETE FROM commitment_revisions WHERE commitment_id = ?1",
            params![id],
        )
        .map_err(db_error)?;
        tx.execute("DELETE FROM commitments WHERE id = ?1", params![id])
            .map_err(db_error)?;
        retrieval::purge_commitment(tx, id, &evidence_ids)?;
    }
    // Restore the derived graph signature and remaining expected edges in the same transaction.
    retrieval::graph::ensure_graph(tx).map_err(db_error)?;
    retrieval::graph::rebuild_graph(tx).map_err(db_error)?;
    Ok(())
}

/// Hard-delete one commitment or one envelope and atomically purge FTS5/vec0/graph rows.
pub(crate) fn execute_forget(
    conn: &mut Connection,
    target: Option<MemoryForgetTarget>,
    id: &str,
    ctx: &CallCtx,
    control: &JobControl,
) -> Result<MemoryGovernResult, DomainErrorInfo> {
    let id = id.trim();
    if id.is_empty() || id.chars().count() > 256 || id.contains('\0') {
        return Err(error::invalid(
            "memory id must be a non-empty bounded string",
        ));
    }
    let target = target.unwrap_or(MemoryForgetTarget::Commitment);
    if matches!(target, MemoryForgetTarget::TaskData) {
        return Err(error(
            DomainErrorCode::Unsupported,
            "task-data deletion is not available in this slice",
        ));
    }
    control.checkpoint()?;
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(db_error)?;
    match target {
        MemoryForgetTarget::Commitment | MemoryForgetTarget::Record => {
            let row: Option<(String, String)> = tx
                .query_row(
                    "SELECT scope_type, scope_id FROM commitments WHERE id = ?1",
                    params![id],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .optional()
                .map_err(db_error)?;
            let Some((scope_type, scope_id)) = row else {
                return Err(error(
                    DomainErrorCode::MemoryNotFound,
                    "memory is not available",
                ));
            };
            if !authorized(ctx, &scope_type, &scope_id) {
                return Err(error(
                    DomainErrorCode::MemoryNotFound,
                    "memory is not available",
                ));
            }
            delete_commitments(&tx, &[id.to_string()], control)?;
        }
        MemoryForgetTarget::Envelope => {
            let row: Option<(String, String)> = tx
                .query_row(
                    "SELECT scope_type, scope_id FROM memory_envelopes WHERE id = ?1",
                    params![id],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .optional()
                .map_err(db_error)?;
            let Some((scope_type, scope_id)) = row else {
                return Err(error(
                    DomainErrorCode::MemoryNotFound,
                    "memory is not available",
                ));
            };
            if !authorized(ctx, &scope_type, &scope_id) {
                return Err(error(
                    DomainErrorCode::MemoryNotFound,
                    "memory is not available",
                ));
            }
            let evidence_ids: Vec<String> = {
                let mut statement = tx.prepare("SELECT evidence_id FROM memory_envelope_blocks WHERE envelope_id = ?1 ORDER BY ordinal ASC").map_err(db_error)?;
                let rows = statement
                    .query_map(params![id], |row| row.get::<_, String>(0))
                    .map_err(db_error)?;
                rows.collect::<rusqlite::Result<Vec<_>>>()
                    .map_err(db_error)?
            };
            let mut commitment_ids: Vec<String> = Vec::new();
            for evidence_id in &evidence_ids {
                let mut statement = tx.prepare("SELECT DISTINCT commitment_id FROM commitment_evidence WHERE evidence_id = ?1").map_err(db_error)?;
                let rows = statement
                    .query_map(params![evidence_id], |row| row.get::<_, String>(0))
                    .map_err(db_error)?;
                for row in rows {
                    let value = row.map_err(db_error)?;
                    if !commitment_ids.contains(&value) {
                        commitment_ids.push(value);
                    }
                }
                let mut rows = tx
                    .prepare("SELECT id FROM commitments WHERE evidence_id = ?1")
                    .map_err(db_error)?;
                let rows = rows
                    .query_map(params![evidence_id], |row| row.get::<_, String>(0))
                    .map_err(db_error)?;
                for row in rows {
                    let value = row.map_err(db_error)?;
                    if !commitment_ids.contains(&value) {
                        commitment_ids.push(value);
                    }
                }
            }
            delete_commitments(&tx, &commitment_ids, control)?;
            for evidence_id in &evidence_ids {
                tx.execute("DELETE FROM evidence WHERE id = ?1", params![evidence_id])
                    .map_err(db_error)?;
            }
            tx.execute(
                "DELETE FROM memory_envelope_blocks WHERE envelope_id = ?1",
                params![id],
            )
            .map_err(db_error)?;
            tx.execute("DELETE FROM memory_envelopes WHERE id = ?1", params![id])
                .map_err(db_error)?;
            retrieval::rebuild_derived(&tx)?;
        }
        MemoryForgetTarget::TaskData => unreachable!(),
    }
    control.checkpoint()?;
    tx.commit().map_err(db_error)?;
    Ok(MemoryGovernResult {
        ok: true,
        record: None,
        records: None,
        deleted: Some(true),
        code: None,
        reason: None,
    })
}
