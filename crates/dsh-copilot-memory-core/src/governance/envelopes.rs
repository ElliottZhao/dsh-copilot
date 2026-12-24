//! Read-only envelope DTO projection and explicit staleness transition. Evidence rows stay immutable.
use crate::error::{self, error};
use crate::runtime::{CallRuntime, JobControl};
use crate::safety::contains_secret_like_text;
use crate::scopes::{actor_can_read, parse_scope_kind, scope_kind_str};
use crate::timeutil;
use dsh_copilot_contracts::core::{CallCtx, ScopeRef};
use dsh_copilot_contracts::error::{DomainErrorCode, DomainErrorInfo};
use dsh_copilot_contracts::memory::MemoryGovernResult;
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde_json::{json, Value};

struct EnvelopeRow {
    id: String, schema_version: i64, source_kind: String, source_id: String, source_locator: String,
    source_hash: String, previous_envelope_id: Option<String>, recorded_at: String, occurred_at: Option<String>,
    source_trust: String, sensitivity: String, scope_type: String, scope_id: String, retention_status: String,
    stale: i64, stale_reason: Option<String>, completeness: String, flags_json: String, derivation_json: String,
    truncated: i64, created_at: String, updated_at: String,
}
const COLUMNS: &str = "id, schema_version, source_kind, source_id, source_locator, source_hash, previous_envelope_id, recorded_at, occurred_at, source_trust, sensitivity, scope_type, scope_id, retention_status, stale, stale_reason, completeness, flags_json, derivation_json, truncated, created_at, updated_at";
fn from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<EnvelopeRow> {
    Ok(EnvelopeRow { id: row.get(0)?, schema_version: row.get(1)?, source_kind: row.get(2)?, source_id: row.get(3)?, source_locator: row.get(4)?, source_hash: row.get(5)?, previous_envelope_id: row.get(6)?, recorded_at: row.get(7)?, occurred_at: row.get(8)?, source_trust: row.get(9)?, sensitivity: row.get(10)?, scope_type: row.get(11)?, scope_id: row.get(12)?, retention_status: row.get(13)?, stale: row.get(14)?, stale_reason: row.get(15)?, completeness: row.get(16)?, flags_json: row.get(17)?, derivation_json: row.get(18)?, truncated: row.get(19)?, created_at: row.get(20)?, updated_at: row.get(21)? })
}
fn load(conn: &Connection, id: &str) -> Result<Option<EnvelopeRow>, DomainErrorInfo> {
    conn.query_row(&format!("SELECT {COLUMNS} FROM memory_envelopes WHERE id = ?1"), [id], from_row).optional()
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger read failed"))
}
fn load_visible(conn: &Connection, id: &str, ctx: &CallCtx) -> Result<EnvelopeRow, DomainErrorInfo> {
    if id.is_empty() || id.len() > 128 { return Err(error(DomainErrorCode::MemoryNotFound, "memory envelope is unavailable")); }
    let Some(row) = load(conn, id)? else { return Err(error(DomainErrorCode::MemoryNotFound, "memory envelope is unavailable")); };
    let scope = ScopeRef { kind: parse_scope_kind(&row.scope_type), id: row.scope_id.clone() };
    if !actor_can_read(conn, &ctx.actor, &scope) { return Err(error(DomainErrorCode::MemoryNotFound, "memory envelope is unavailable")); }
    Ok(row)
}
fn view(conn: &Connection, row: &EnvelopeRow) -> Result<Value, DomainErrorInfo> {
    let mut statement = conn.prepare("SELECT id, ordinal, content, content_hash, locator, language, occurred_at, source_trust, truncated, retention_status, evidence_id FROM memory_envelope_blocks WHERE envelope_id = ?1 ORDER BY ordinal ASC")
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger read failed"))?;
    let blocks = statement.query_map([&row.id], |r| {
        let mut block = json!({
            "id": r.get::<_, String>(0)?, "ordinal": r.get::<_, i64>(1)?, "content": r.get::<_, String>(2)?,
            "contentHash": r.get::<_, String>(3)?, "locator": r.get::<_, String>(4)?,
            "occurredAt": r.get::<_, Option<String>>(6)?, "sourceTrust": r.get::<_, String>(7)?,
            "truncated": r.get::<_, i64>(8)? != 0, "retentionStatus": r.get::<_, String>(9)?,
            "evidenceId": r.get::<_, String>(10)?,
        });
        if let Ok(Some(language)) = r.get::<_, Option<String>>(5) { block["language"] = json!(language); }
        Ok(block)
    }).map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger read failed"))?;
    let mut items = Vec::new();
    for entry in blocks { items.push(entry.map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger read failed"))?); }
    let mut envelope = json!({
        "id": row.id, "schemaVersion": row.schema_version, "sourceKind": row.source_kind, "sourceId": row.source_id,
        "sourceLocator": row.source_locator, "sourceHash": row.source_hash, "recordedAt": row.recorded_at,
        "sourceTrust": row.source_trust, "sensitivity": row.sensitivity,
        "scope": { "kind": scope_kind_str(parse_scope_kind(&row.scope_type)), "id": row.scope_id },
        "retentionStatus": row.retention_status, "stale": row.stale != 0, "completeness": row.completeness,
        "flags": serde_json::from_str::<Value>(&row.flags_json).unwrap_or_else(|_| json!([])),
        "derivation": serde_json::from_str::<Value>(&row.derivation_json).unwrap_or_else(|_| json!([])),
        "truncated": row.truncated != 0, "createdAt": row.created_at, "updatedAt": row.updated_at, "blocks": items,
    });
    if let Some(value) = &row.previous_envelope_id { envelope["previousEnvelopeId"] = json!(value); }
    if let Some(value) = &row.occurred_at { envelope["occurredAt"] = json!(value); }
    if let Some(value) = &row.stale_reason { envelope["staleReason"] = json!(value); }
    Ok(envelope)
}

pub(crate) fn get_envelope(conn: &Connection, id: &str, ctx: &CallCtx) -> Result<MemoryGovernResult, DomainErrorInfo> {
    let row = load_visible(conn, id, ctx)?;
    Ok(MemoryGovernResult { ok: true, record: None, records: None, deleted: None, code: None, reason: None, rev: None, audit: None, data: Some(json!({ "envelope": view(conn, &row)? })) })
}

pub(crate) fn list_envelopes(conn: &Connection, scopes: Option<&[ScopeRef]>, source_kind: Option<&str>, source_id: Option<&str>, limit: Option<u32>, ctx: &CallCtx, control: &JobControl) -> Result<MemoryGovernResult, DomainErrorInfo> {
    control.checkpoint()?;
    let limit = match limit { Some(value) if (1..=100).contains(&value) => value as usize, Some(_) => return Err(error::invalid("limit must be an integer from 1 to 100")), None => 50 };
    let mut requested: Vec<(String, String)> = Vec::new();
    if let Some(scopes) = scopes {
        if scopes.is_empty() { return Err(error::invalid("scopes must contain at least one authorized scope")); }
        for scope in scopes {
            if !actor_can_read(conn, &ctx.actor, scope) { return Err(error::forbidden("requested scope is not authorized")); }
            requested.push((scope_kind_str(scope.kind).to_string(), scope.id.clone()));
        }
    }
    if source_kind.is_some_and(|value| value.trim().is_empty() || value.len() > 64) { return Err(error::invalid("sourceKind must be a non-empty bounded label")); }
    if source_id.is_some_and(|value| value.trim().is_empty() || value.len() > 256) { return Err(error::invalid("sourceId must be a non-empty bounded string")); }
    let mut statement = conn.prepare(&format!("SELECT {COLUMNS} FROM memory_envelopes ORDER BY created_at DESC, rowid DESC, id ASC"))
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger read failed"))?;
    let rows = statement.query_map([], from_row).map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger read failed"))?;
    let mut matched = Vec::new();
    let mut scanned = 0u32;
    for entry in rows {
        scanned += 1;
        if scanned % 64 == 0 { control.checkpoint()?; }
        let row = entry.map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger read failed"))?;
        let scope = ScopeRef { kind: parse_scope_kind(&row.scope_type), id: row.scope_id.clone() };
        if !actor_can_read(conn, &ctx.actor, &scope) { continue; }
        if !requested.is_empty() && !requested.contains(&(row.scope_type.clone(), row.scope_id.clone())) { continue; }
        if source_kind.is_some_and(|value| value.trim() != row.source_kind) { continue; }
        if source_id.is_some_and(|value| value.trim() != row.source_id) { continue; }
        matched.push(row);
    }
    let total = matched.len();
    let mut envelopes = Vec::new();
    for row in matched.into_iter().take(limit) { envelopes.push(view(conn, &row)?); }
    Ok(MemoryGovernResult { ok: true, record: None, records: None, deleted: None, code: None, reason: None, rev: None, audit: None, data: Some(json!({ "envelopes": envelopes, "total": total })) })
}

pub(crate) fn mark_stale(conn: &mut Connection, id: &str, reason: &str, ctx: &CallCtx, runtime: &CallRuntime, control: &JobControl) -> Result<MemoryGovernResult, DomainErrorInfo> {
    control.checkpoint()?;
    let trimmed = reason.trim();
    if trimmed.is_empty() || trimmed.chars().count() > 256 { return Err(error::invalid("stale reason must be a non-empty bounded string")); }
    if trimmed.chars().any(|ch| ch.is_control()) { return Err(error::invalid("stale reason must not contain control characters")); }
    if contains_secret_like_text(trimmed) { return Err(error(DomainErrorCode::MemoryContentBlocked, "stale reason looks like a credential or secret and is not stored")); }
    let now = timeutil::format_iso(runtime.clock_now()?);
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate).map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    let row = load_visible(&tx, id, ctx)?;
    if row.stale == 0 {
        tx.execute("UPDATE memory_envelopes SET stale = 1, stale_reason = ?1, updated_at = ?2 WHERE id = ?3", params![trimmed, now, row.id])
            .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    }
    let updated = load(&tx, id)?.ok_or_else(|| error(DomainErrorCode::MemoryLedgerUnavailable, "memory envelope is unavailable"))?;
    let envelope = view(&tx, &updated)?;
    control.checkpoint()?;
    tx.commit().map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    Ok(MemoryGovernResult { ok: true, record: None, records: None, deleted: None, code: None, reason: None, rev: None, audit: None, data: Some(json!({ "envelope": envelope })) })
}
