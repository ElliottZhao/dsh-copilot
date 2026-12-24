//! Transactional ledger helpers for the governance state machine.
use crate::error::{self, error};
use crate::governance::conflicts::{
    commitments_conflict, row_scope, row_scope_label, scope_label, ConflictView,
};
use crate::governance::policy::get_predicate_policy;
use crate::recall::{commitment_from_row, record_for_commitment, CommitmentRowData, COMMITMENT_COLUMNS};
use crate::scopes::{actor_can_read, actor_can_write};
use crate::timeutil;
use chrono::{DateTime, Utc};
use dsh_copilot_contracts::core::{Actor, CallCtx, ScopeRef};
use dsh_copilot_contracts::error::{DomainErrorCode, DomainErrorInfo};
use dsh_copilot_contracts::memory::{MemoryKind, MemoryRecord};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};

pub(crate) fn load_commitment(conn: &Connection, id: &str) -> Result<Option<CommitmentRowData>, DomainErrorInfo> {
    conn.query_row(
        &format!("SELECT {COMMITMENT_COLUMNS} FROM commitments WHERE id = ?1"),
        [id],
        commitment_from_row,
    ).optional().map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger read failed"))
}

pub(crate) fn latest_rev(conn: &Connection, id: &str) -> Result<u32, DomainErrorInfo> {
    let value: i64 = conn.query_row(
        "SELECT COALESCE(MAX(revision), 0) FROM commitment_revisions WHERE commitment_id = ?1",
        [id], |row| row.get(0),
    ).map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger read failed"))?;
    Ok(value.max(0) as u32)
}

pub(crate) fn audit_entries(conn: &Connection, id: &str) -> Result<Vec<Value>, DomainErrorInfo> {
    let mut statement = conn.prepare(
        "SELECT revision, from_status, to_status, reason, actor, policy_version, generator_version, at, policy_id, decision_code, details_json, snapshot_json FROM commitment_revisions WHERE commitment_id = ?1 ORDER BY revision ASC"
    ).map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger read failed"))?;
    let rows = statement.query_map([id], |row| {
        Ok((
            row.get::<_, i64>(0)?, row.get::<_, Option<String>>(1)?, row.get::<_, String>(2)?,
            row.get::<_, String>(3)?, row.get::<_, String>(4)?, row.get::<_, String>(5)?,
            row.get::<_, String>(6)?, row.get::<_, String>(7)?, row.get::<_, Option<String>>(8)?,
            row.get::<_, Option<String>>(9)?, row.get::<_, Option<String>>(10)?, row.get::<_, String>(11)?,
        ))
    }).map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger read failed"))?;
    let mut entries = Vec::new();
    for row in rows {
        let (rev, from, to, reason, actor, policy_version, generator_version, at, policy_id, decision_code, details_json, snapshot_json) = row
            .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger read failed"))?;
        let mut entry = json!({
            "revision": rev, "fromStatus": from, "toStatus": to, "reason": reason, "actor": actor,
            "policyVersion": policy_version, "generatorVersion": generator_version, "at": at,
            "snapshot": serde_json::from_str::<Value>(&snapshot_json).unwrap_or(Value::Null),
        });
        if let Some(value) = policy_id { entry["policyId"] = json!(value); }
        if let Some(value) = decision_code { entry["decisionCode"] = json!(value); }
        if let Some(value) = details_json.and_then(|raw| serde_json::from_str::<Value>(&raw).ok()) { entry["details"] = value; }
        entries.push(entry);
    }
    Ok(entries)
}

pub(crate) fn record_with_rev(conn: &Connection, row: &CommitmentRowData, now: DateTime<Utc>) -> Result<MemoryRecord, DomainErrorInfo> {
    let mut record = record_for_commitment(conn, row, now)?;
    record.rev = Some(latest_rev(conn, &row.id)?);
    Ok(record)
}

pub(crate) fn authorize_record(conn: &Connection, actor: &Actor, row: &CommitmentRowData) -> bool {
    actor_can_read(conn, actor, &row_scope(row))
}

/// Missing and out-of-scope ids deliberately share the same error shape so existence never leaks.
pub(crate) fn load_visible_record(conn: &Connection, id: &str, ctx: &CallCtx) -> Result<CommitmentRowData, DomainErrorInfo> {
    if id.is_empty() || id.len() > 128 {
        return Err(error(DomainErrorCode::MemoryNotFound, "memory record is unavailable"));
    }
    match load_commitment(conn, id)? {
        Some(row) if authorize_record(conn, &ctx.actor, &row) => Ok(row),
        _ => Err(error(DomainErrorCode::MemoryNotFound, "memory record is unavailable")),
    }
}

/// Governance mutations require at least writer on a team scope (or an explicitly authorized
/// host Actor scope). Hidden and unauthorized rows share the same not-found error.
pub(crate) fn load_writable_record(conn: &Connection, id: &str, ctx: &CallCtx) -> Result<CommitmentRowData, DomainErrorInfo> {
    if id.is_empty() || id.len() > 128 {
        return Err(error(DomainErrorCode::MemoryNotFound, "memory record is unavailable"));
    }
    match load_commitment(conn, id)? {
        Some(row) if actor_can_write(conn, &ctx.actor, &row_scope(&row)) => Ok(row),
        _ => Err(error(DomainErrorCode::MemoryNotFound, "memory record is unavailable")),
    }
}

fn policy_for_row(row: &CommitmentRowData) -> Option<&'static crate::governance::policy::PredicatePolicy> {
    let predicate = row.predicate.as_deref()?;
    get_predicate_policy(predicate, Some(&row.policy_version)).or_else(|| get_predicate_policy(predicate, None))
}

pub(crate) fn find_cross_scope_conflicts(
    conn: &Connection,
    kind: MemoryKind,
    content: &str,
    predicate: Option<&str>,
    target_scope: &ScopeRef,
    actor: &Actor,
    exclude_id: Option<&str>,
) -> Result<Vec<CommitmentRowData>, DomainErrorInfo> {
    let target_key = scope_label(target_scope);
    let mut statement = conn.prepare(&format!("SELECT {COMMITMENT_COLUMNS} FROM commitments ORDER BY id ASC"))
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger read failed"))?;
    let rows = statement.query_map([], commitment_from_row)
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger read failed"))?;
    let mut found = Vec::new();
    for entry in rows {
        let row = entry.map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger read failed"))?;
        if exclude_id == Some(row.id.as_str()) { continue; }
        let key = row_scope_label(&row);
        if key == target_key || !actor_can_read(conn, actor, &row_scope(&row)) { continue; }
        if row.status != "active" && row.status != "disputed" { continue; }
        let right_kind = crate::recall::parse_kind(&row.kind);
        let left = ConflictView { kind, predicate, content };
        let right = ConflictView { kind: right_kind, predicate: row.predicate.as_deref(), content: &row.content };
        if commitments_conflict(&left, &right, policy_for_row(&row)) { found.push(row); }
    }
    found.sort_by(|a, b| a.id.cmp(&b.id));
    Ok(found)
}

pub(crate) fn find_same_scope_conflicts(
    conn: &Connection,
    kind: MemoryKind,
    content: &str,
    predicate: Option<&str>,
    scope: &ScopeRef,
    exclude_id: Option<&str>,
) -> Result<Vec<CommitmentRowData>, DomainErrorInfo> {
    let target_key = scope_label(scope);
    let mut statement = conn.prepare(&format!("SELECT {COMMITMENT_COLUMNS} FROM commitments ORDER BY id ASC"))
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger read failed"))?;
    let rows = statement.query_map([], commitment_from_row)
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger read failed"))?;
    let mut found = Vec::new();
    for entry in rows {
        let row = entry.map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger read failed"))?;
        if exclude_id == Some(row.id.as_str()) || row_scope_label(&row) != target_key { continue; }
        if row.status != "active" && row.status != "disputed" { continue; }
        let left = ConflictView { kind, predicate, content };
        let right = ConflictView { kind: crate::recall::parse_kind(&row.kind), predicate: row.predicate.as_deref(), content: &row.content };
        if commitments_conflict(&left, &right, policy_for_row(&row)) { found.push(row); }
    }
    found.sort_by(|a, b| a.id.cmp(&b.id));
    Ok(found)
}

pub(crate) fn parse_timestamp(value: Option<&str>, field: &str) -> Result<Option<String>, DomainErrorInfo> {
    match value {
        None => Ok(None),
        Some(raw) => timeutil::canonical_iso(raw.trim()).map(Some).ok_or_else(|| error::invalid(&format!("{field} must be an ISO timestamp"))),
    }
}

pub(crate) fn normalize_reason(reason: &str, fallback: &str) -> Result<String, DomainErrorInfo> {
    let trimmed = reason.trim();
    if trimmed.chars().count() > 500 {
        return Err(error::invalid("reason must be a bounded string"));
    }
    if crate::safety::contains_secret_like_text(trimmed) {
        return Err(error(DomainErrorCode::MemoryContentBlocked, "reason looks like a credential or secret and is not stored"));
    }
    Ok(crate::safety::bounded_text(trimmed, 200).chars().collect::<String>().if_empty(fallback))
}

trait IfEmpty { fn if_empty(self, fallback: &str) -> String; }
impl IfEmpty for String {
    fn if_empty(self, fallback: &str) -> String { if self.trim().is_empty() { fallback.to_string() } else { self } }
}

pub(crate) fn checkpoint_sqlite(err: rusqlite::Error, fallback: DomainErrorCode, message: &str) -> DomainErrorInfo {
    error::sqlite_failure(&err, fallback, message)
}

pub(crate) struct NewRevision<'a> {
    pub from_status: Option<&'a str>,
    pub to_status: &'a str,
    pub reason: &'a str,
    pub actor: &'a str,
    pub at: &'a str,
    pub policy_version: &'a str,
    pub generator_version: &'a str,
    pub policy_id: Option<&'a str>,
    pub decision_code: Option<&'a str>,
    pub details: Option<&'a Value>,
}

pub(crate) fn append_revision(conn: &Connection, row: &CommitmentRowData, spec: NewRevision<'_>) -> Result<u32, DomainErrorInfo> {
    let next = latest_rev(conn, &row.id)? + 1;
    let mut snapshot = json!({
        "status": spec.to_status, "content": row.content, "scope": row_scope_label(row),
    });
    if let Some(Value::Object(details)) = spec.details {
        if let Some(object) = snapshot.as_object_mut() {
            for (key, value) in details { object.insert(key.clone(), value.clone()); }
        }
    }
    let snapshot_json = serde_json::to_string(&snapshot).unwrap_or_else(|_| "{}".to_string());
    let details_json = spec.details.map(|value| value.to_string());
    conn.execute(
        "INSERT INTO commitment_revisions(commitment_id, revision, from_status, to_status, reason, actor, policy_version, generator_version, at, snapshot_json, policy_id, decision_code, details_json) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
        params![row.id, next, spec.from_status, spec.to_status, spec.reason, spec.actor, spec.policy_version, spec.generator_version, spec.at, snapshot_json, spec.policy_id, spec.decision_code, details_json],
    ).map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    Ok(next)
}

pub(crate) struct NewEvidence<'a> {
    pub id: &'a str,
    pub scope: &'a ScopeRef,
    pub source_kind: &'a str,
    pub source_session_id: Option<&'a str>,
    pub source_ref: &'a str,
    pub excerpt: &'a str,
    pub occurred_at: Option<&'a str>,
    pub recorded_at: &'a str,
    pub source_trust: &'a str,
    pub sensitivity: &'a str,
    pub retention_status: &'a str,
    pub created_at: &'a str,
}

pub(crate) fn insert_evidence(conn: &Connection, evidence: &NewEvidence<'_>) -> Result<(), DomainErrorInfo> {
    conn.execute(
        "INSERT INTO evidence(id, scope_type, scope_id, source_kind, source_session_id, source_event_seq, source_message_id, source_ref, excerpt, content_hash, occurred_at, recorded_at, source_trust, sensitivity, retention_status, created_at) VALUES (?1, ?2, ?3, ?4, ?5, NULL, NULL, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)",
        params![
            evidence.id, crate::scopes::scope_kind_str(evidence.scope.kind), evidence.scope.id,
            evidence.source_kind, evidence.source_session_id, evidence.source_ref, evidence.excerpt,
            crate::safety::hash_text(evidence.excerpt), evidence.occurred_at, evidence.recorded_at,
            evidence.source_trust, evidence.sensitivity, evidence.retention_status, evidence.created_at,
        ],
    ).map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    Ok(())
}

pub(crate) fn insert_evidence_link(conn: &Connection, commitment_id: &str, evidence_id: &str, relation: &str, at: &str) -> Result<(), DomainErrorInfo> {
    conn.execute(
        "INSERT OR IGNORE INTO commitment_evidence(commitment_id, evidence_id, relation, linked_at) VALUES (?1, ?2, ?3, ?4)",
        params![commitment_id, evidence_id, relation, at],
    ).map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    Ok(())
}

pub(crate) fn load_evidence_sensitivity(conn: &Connection, evidence_id: &str) -> Result<Option<String>, DomainErrorInfo> {
    conn.query_row("SELECT sensitivity FROM evidence WHERE id = ?1", [evidence_id], |row| row.get(0)).optional()
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger read failed"))
}
