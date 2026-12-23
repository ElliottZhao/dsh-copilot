//! Governance state machine and hard-delete cascades over the legacy commitment ledger.
use crate::error::{self, error, forbidden};
use crate::recall::{COMMITMENT_COLUMNS, CommitmentRowData, commitment_from_row, parse_status, record_for_commitment};
use crate::runtime::{CallRuntime, JobControl};
use crate::safety::{bounded_text, contains_secret_like_text, hash_text};
use crate::scopes::{actor_authorizes, parse_scope_kind, resolve_recall_scopes};
use crate::store;
use crate::timeutil;
use chrono::{DateTime, Utc};
use dsh_copilot_contracts::core::{CallCtx, PrincipalKind, ScopeRef};
use dsh_copilot_contracts::error::{DomainErrorCode, DomainErrorInfo};
use dsh_copilot_contracts::memory::{
    MemoryForgetTarget, MemoryGovernRequest, MemoryGovernResult, MemoryRecord, MemoryStatus,
};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde_json::{Value, json};
use std::collections::HashSet;

const MAX_REASON_CHARS: usize = 200;
const MAX_CONTENT_CHARS: usize = 4_000;
const EXCERPT_CHARS: usize = 240;
const GENERATOR_VERSION: &str = "dsh-copilot-memory/governance-1";

const GOVERN_COLUMNS: &str = "id, kind, status, scope_type, scope_id, content, excerpt, evidence_id, source_trust, policy_version, user_confirmed, valid_from, valid_to, asserted_at, recorded_at, updated_at, sensitivity, generator_version, policy_id, confidence, entrenchment, salience, reason, predicate, retention_policy, derivation_json";

#[derive(Clone)]
struct GovernRow {
    data: CommitmentRowData,
    generator_version: String,
    policy_id: Option<String>,
    confidence: Option<f64>,
    entrenchment: Option<f64>,
    salience: Option<f64>,
    reason: Option<String>,
    predicate: Option<String>,
    retention_policy: Option<String>,
    derivation_json: Option<String>,
}

fn read_failure(err: &rusqlite::Error) -> DomainErrorInfo {
    error::sqlite_failure(err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger read failed")
}
fn write_failure(err: &rusqlite::Error) -> DomainErrorInfo {
    error::sqlite_failure(err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed")
}

fn govern_row_from(row: &rusqlite::Row<'_>) -> rusqlite::Result<GovernRow> {
    let data = commitment_from_row(row)?;
    Ok(GovernRow {
        data,
        generator_version: row.get(17)?,
        policy_id: row.get(18)?,
        confidence: row.get(19)?,
        entrenchment: row.get(20)?,
        salience: row.get(21)?,
        reason: row.get(22)?,
        predicate: row.get(23)?,
        retention_policy: row.get(24)?,
        derivation_json: row.get(25)?,
    })
}

fn load_row(conn: &Connection, id: &str) -> Result<Option<GovernRow>, DomainErrorInfo> {
    conn.query_row(&format!("SELECT {GOVERN_COLUMNS} FROM commitments WHERE id = ?1"), [id], govern_row_from)
        .optional()
        .map_err(|err| read_failure(&err))
}

fn actor_label(ctx: &CallCtx) -> &'static str {
    match ctx.actor.principal.kind {
        PrincipalKind::Owner => "owner",
        PrincipalKind::User => "user",
        PrincipalKind::Agent => "agent",
        PrincipalKind::Host => "host",
        PrincipalKind::System => "system",
        PrincipalKind::OwnerConsole => "owner_console",
    }
}

fn scope_of(row: &GovernRow) -> ScopeRef {
    ScopeRef { kind: parse_scope_kind(&row.data.scope_type), id: row.data.scope_id.clone() }
}

fn require_visible(ctx: &CallCtx, scope: &ScopeRef) -> Result<(), DomainErrorInfo> {
    if !actor_authorizes(&ctx.actor, scope) {
        return Err(forbidden("memory is not available in the caller scope"));
    }
    Ok(())
}

fn safe_reason(reason: &str, fallback: &str) -> String {
    let value = bounded_text(reason, MAX_REASON_CHARS);
    if value.is_empty() { fallback.to_string() } else { value }
}

fn record_after(conn: &Connection, id: &str, now: DateTime<Utc>) -> Result<MemoryRecord, DomainErrorInfo> {
    let row = conn
        .query_row(&format!("SELECT {COMMITMENT_COLUMNS} FROM commitments WHERE id = ?1"), [id], commitment_from_row)
        .optional()
        .map_err(|err| read_failure(&err))?
        .ok_or_else(|| error(DomainErrorCode::MemoryLedgerUnavailable, "memory is unavailable after the transition"))?;
    record_for_commitment(conn, &row, now)
}

fn append_revision(conn: &Connection, row: &GovernRow, from: Option<&str>, to: &str, reason: &str, actor: &str, decision: Option<&str>, details: Option<Value>, now: &str) -> Result<(), DomainErrorInfo> {
    let next: i64 = conn
        .query_row("SELECT COALESCE(MAX(revision), 0) + 1 FROM commitment_revisions WHERE commitment_id = ?1", [&row.data.id], |r| r.get(0))
        .map_err(|err| write_failure(&err))?;
    let snapshot = json!({
        "status": to,
        "content": row.data.content,
        "scope": format!("{}:{}", row.data.scope_type, row.data.scope_id),
    }).to_string();
    conn.execute(
        "INSERT INTO commitment_revisions(commitment_id, revision, from_status, to_status, reason, actor, policy_version, generator_version, at, snapshot_json, policy_id, decision_code, details_json) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
        params![row.data.id, next, from, to, reason, actor, row.data.policy_version, row.generator_version, now, snapshot, row.policy_id, decision, details.map(|value| value.to_string())],
    )
    .map_err(|err| write_failure(&err))?;
    Ok(())
}

fn invalid_transition(reason: String) -> MemoryGovernResult {
    MemoryGovernResult { ok: false, record: None, records: None, deleted: None, code: Some(DomainErrorCode::MemoryInvalidTransition), reason: Some(reason) }
}

fn invalid_input(reason: String) -> MemoryGovernResult {
    MemoryGovernResult { ok: false, record: None, records: None, deleted: None, code: Some(DomainErrorCode::MemoryInvalidInput), reason: Some(reason) }
}

fn blocked(reason: String) -> MemoryGovernResult {
    MemoryGovernResult { ok: false, record: None, records: None, deleted: None, code: Some(DomainErrorCode::MemoryContentBlocked), reason: Some(reason) }
}

pub(crate) fn execute_govern(conn: &mut Connection, request: MemoryGovernRequest, ctx: &CallCtx, runtime: CallRuntime, control: &JobControl) -> Result<MemoryGovernResult, DomainErrorInfo> {
    control.checkpoint()?;
    let now_dt = runtime.clock_now()?;
    let now = timeutil::format_iso(now_dt);
    match request {
        MemoryGovernRequest::Review { scopes, statuses, limit } => review(conn, scopes.as_deref(), statuses, limit, ctx, now_dt),
        MemoryGovernRequest::Get { id } => get_record(conn, &id, ctx, now_dt),
        MemoryGovernRequest::Confirm { id, reason } => transition(conn, &id, "confirm", &reason, ctx, &now, now_dt, control),
        MemoryGovernRequest::Reject { id, reason } => transition(conn, &id, "reject", &reason, ctx, &now, now_dt, control),
        MemoryGovernRequest::Retract { id, reason } => transition(conn, &id, "retract", &reason, ctx, &now, now_dt, control),
        MemoryGovernRequest::Archive { id, reason } => transition(conn, &id, "archive", &reason, ctx, &now, now_dt, control),
        MemoryGovernRequest::Correct { id, content, reason } => correct(conn, &id, &content, &reason, ctx, runtime, &now, now_dt, control),
        MemoryGovernRequest::Forget { id, reason, target } => forget(conn, &id, &reason, target, ctx, runtime, &now, now_dt, control),
    }
}

fn review(conn: &Connection, scopes: Option<&[ScopeRef]>, statuses: Option<Vec<MemoryStatus>>, limit: Option<u32>, ctx: &CallCtx, now: DateTime<Utc>) -> Result<MemoryGovernResult, DomainErrorInfo> {
    let visible: HashSet<(String, String)> = resolve_recall_scopes(scopes, &ctx.actor)?.into_iter().collect();
    let limit = match limit {
        Some(value) if value == 0 || value > 200 => return Err(error::invalid("limit must be an integer from 1 to 200")),
        Some(value) => value as usize,
        None => 20,
    };
    let wanted: HashSet<MemoryStatus> = statuses.map(|values| values.into_iter().collect()).unwrap_or_else(|| {
        let mut set = HashSet::new();
        set.insert(MemoryStatus::Candidate);
        set
    });
    let mut statement = conn.prepare(&format!("SELECT {GOVERN_COLUMNS} FROM commitments ORDER BY updated_at DESC, id ASC")).map_err(|err| read_failure(&err))?;
    let rows = statement.query_map([], govern_row_from).map_err(|err| read_failure(&err))?;
    let mut records = Vec::new();
    for row in rows {
        let row = row.map_err(|err| read_failure(&err))?;
        if !visible.contains(&(row.data.scope_type.clone(), row.data.scope_id.clone())) { continue; }
        if !wanted.contains(&parse_status(&row.data.status)) { continue; }
        let record = record_for_commitment(conn, &row.data, now)?;
        records.push(record);
        if records.len() >= limit { break; }
    }
    Ok(MemoryGovernResult { ok: true, record: None, records: Some(records), deleted: None, code: None, reason: None })
}

fn get_record(conn: &Connection, id: &str, ctx: &CallCtx, now: DateTime<Utc>) -> Result<MemoryGovernResult, DomainErrorInfo> {
    validate_id(id)?;
    let row = load_row(conn, id)?.ok_or_else(|| error(DomainErrorCode::MemoryNotFound, "memory was not found"))?;
    require_visible(ctx, &scope_of(&row))?;
    let record = record_for_commitment(conn, &row.data, now)?;
    Ok(MemoryGovernResult { ok: true, record: Some(record), records: None, deleted: None, code: None, reason: None })
}

fn validate_id(id: &str) -> Result<(), DomainErrorInfo> {
    if id.is_empty() || id.chars().count() > 256 || id.contains('\0') {
        return Err(error::invalid("memory id must be a non-empty bounded string"));
    }
    Ok(())
}

fn transition(conn: &mut Connection, id: &str, action: &str, reason: &str, ctx: &CallCtx, now: &str, now_dt: DateTime<Utc>, control: &JobControl) -> Result<MemoryGovernResult, DomainErrorInfo> {
    validate_id(id)?;
    let row = load_row(conn, id)?.ok_or_else(|| error(DomainErrorCode::MemoryNotFound, "memory was not found"))?;
    require_visible(ctx, &scope_of(&row))?;
    let current = row.data.status.as_str();
    control.checkpoint()?;
    match action {
        "confirm" => {
            if current == "active" { return Ok(MemoryGovernResult { ok: true, record: Some(record_after(conn, id, now_dt)?), records: None, deleted: None, code: None, reason: None }); }
            if current != "candidate" && current != "disputed" {
                return Ok(invalid_transition(format!("cannot confirm a {current} memory")));
            }
            let safe = safe_reason(reason, "user_confirmed");
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate).map_err(|err| write_failure(&err))?;
            tx.execute("UPDATE commitments SET status = 'active', user_confirmed = 1, updated_at = ?2 WHERE id = ?1", params![id, now]).map_err(|err| write_failure(&err))?;
            append_revision(&tx, &row, Some(current), "active", &safe, actor_label(ctx), Some("user_confirmed"), None, now)?;
            control.checkpoint()?;
            tx.commit().map_err(|err| write_failure(&err))?;
            Ok(MemoryGovernResult { ok: true, record: Some(record_after(conn, id, now_dt)?), records: None, deleted: None, code: None, reason: None })
        }
        "reject" => {
            if current == "rejected" { return Ok(MemoryGovernResult { ok: true, record: Some(record_after(conn, id, now_dt)?), records: None, deleted: None, code: None, reason: None }); }
            if current != "candidate" && current != "disputed" { return Ok(invalid_transition(format!("cannot reject a {current} memory"))); }
            let safe = safe_reason(reason, "user_rejected");
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate).map_err(|err| write_failure(&err))?;
            tx.execute("UPDATE commitments SET status = 'rejected', user_confirmed = 0, updated_at = ?2 WHERE id = ?1", params![id, now]).map_err(|err| write_failure(&err))?;
            append_revision(&tx, &row, Some(current), "rejected", &safe, actor_label(ctx), Some("user_rejected"), None, now)?;
            control.checkpoint()?;
            tx.commit().map_err(|err| write_failure(&err))?;
            Ok(MemoryGovernResult { ok: true, record: Some(record_after(conn, id, now_dt)?), records: None, deleted: None, code: None, reason: None })
        }
        "retract" | "archive" => {
            let target = if action == "retract" { "retracted" } else { "archived" };
            let allowed: &[&str] = if action == "retract" { &["candidate", "active", "disputed", "retracted"] } else { &["candidate", "active", "disputed", "superseded", "retracted", "archived"] };
            if !allowed.contains(&current) { return Ok(invalid_transition(format!("cannot {target} a {current} memory"))); }
            if current == target { return Ok(MemoryGovernResult { ok: true, record: Some(record_after(conn, id, now_dt)?), records: None, deleted: None, code: None, reason: None }); }
            let safe = safe_reason(reason, if action == "retract" { "user_retracted" } else { "user_archived" });
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate).map_err(|err| write_failure(&err))?;
            tx.execute("UPDATE commitments SET status = ?2, updated_at = ?3 WHERE id = ?1", params![id, target, now]).map_err(|err| write_failure(&err))?;
            append_revision(&tx, &row, Some(current), target, &safe, actor_label(ctx), Some(if action == "retract" { "user_retracted" } else { "user_archived" }), None, now)?;
            control.checkpoint()?;
            tx.commit().map_err(|err| write_failure(&err))?;
            Ok(MemoryGovernResult { ok: true, record: Some(record_after(conn, id, now_dt)?), records: None, deleted: None, code: None, reason: None })
        }
        _ => Err(error(DomainErrorCode::Internal, "memory governance action is unavailable")),
    }
}

#[allow(clippy::too_many_arguments)]
fn correct(conn: &mut Connection, id: &str, content: &str, reason: &str, ctx: &CallCtx, runtime: CallRuntime, now: &str, now_dt: DateTime<Utc>, control: &JobControl) -> Result<MemoryGovernResult, DomainErrorInfo> {
    validate_id(id)?;
    let row = load_row(conn, id)?.ok_or_else(|| error(DomainErrorCode::MemoryNotFound, "memory was not found"))?;
    require_visible(ctx, &scope_of(&row))?;
    let current = row.data.status.as_str();
    if current != "candidate" && current != "active" && current != "disputed" {
        return Ok(invalid_transition(format!("cannot correct a {current} memory")));
    }
    if content.trim().is_empty() { return Ok(invalid_input("correction content must be a non-empty string".to_string())); }
    let stored = bounded_text(content.trim(), MAX_CONTENT_CHARS);
    if stored.is_empty() { return Ok(invalid_input("correction content must be a non-empty string".to_string())); }
    if stored == row.data.content { return Ok(invalid_input("correction content must differ from the current content".to_string())); }
    if contains_secret_like_text(content) || row.data.sensitivity == "secret" {
        return Ok(blocked("correction looks like a credential or secret and is not stored".to_string()));
    }
    let safe = safe_reason(reason, "user_correction");
    let excerpt = bounded_text(&stored, EXCERPT_CHARS);
    let mut ids = runtime.ids();
    let evidence_id = ids.next()?;
    let new_id = ids.next()?;
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate).map_err(|err| write_failure(&err))?;
    control.checkpoint()?;
    let source_ref = format!("correction:{id}#{evidence_id}");
    tx.execute(
        "INSERT INTO evidence(id, scope_type, scope_id, source_kind, source_session_id, source_event_seq, source_message_id, source_ref, excerpt, content_hash, occurred_at, recorded_at, source_trust, sensitivity, retention_status, created_at) VALUES (?1, ?2, ?3, 'user_correction', NULL, NULL, NULL, ?4, ?5, ?6, NULL, ?7, 'user_direct', ?8, 'active', ?7)",
        params![evidence_id, row.data.scope_type, row.data.scope_id, source_ref, bounded_text(&stored, 500), hash_text(&stored), now, row.data.sensitivity],
    ).map_err(|err| write_failure(&err))?;
    let derivation = json!({ "origin": "user_correction", "generatorVersion": GENERATOR_VERSION, "premiseIds": [id], "inference": false }).to_string();
    tx.execute(
        "INSERT INTO commitments(id, kind, status, scope_type, scope_id, content, excerpt, content_hash, evidence_id, source_trust, policy_version, generator_version, confidence, entrenchment, salience, user_confirmed, valid_from, valid_to, asserted_at, recorded_at, updated_at, supersedes_id, superseded_by_id, reason, predicate, policy_id, sensitivity, retention_status, retention_policy, derivation_json) VALUES (?1, ?2, 'active', ?3, ?4, ?5, ?6, ?7, ?8, 'user_direct', ?9, ?10, ?11, ?12, ?13, 1, ?14, NULL, ?14, ?14, ?14, ?15, NULL, ?16, ?17, ?18, ?19, 'active', ?20, ?21)",
        params![new_id, row.data.kind, row.data.scope_type, row.data.scope_id, stored, excerpt, hash_text(&stored), evidence_id, row.data.policy_version, GENERATOR_VERSION, row.confidence, row.entrenchment, row.salience, now, id, safe, row.predicate, row.policy_id, row.data.sensitivity, row.retention_policy, derivation],
    ).map_err(|err| write_failure(&err))?;
    tx.execute("INSERT INTO commitment_evidence(commitment_id, evidence_id, relation, linked_at) VALUES (?1, ?2, 'primary', ?3)", params![new_id, evidence_id, now]).map_err(|err| write_failure(&err))?;
    let prior: Vec<String> = {
        let mut statement = tx.prepare("SELECT evidence_id FROM commitment_evidence WHERE commitment_id = ?1 ORDER BY linked_at ASC, evidence_id ASC").map_err(|err| write_failure(&err))?;
        let rows = statement.query_map([id], |r| r.get::<_, String>(0)).map_err(|err| write_failure(&err))?;
        let mut out = Vec::new();
        for entry in rows { out.push(entry.map_err(|err| write_failure(&err))?); }
        out
    };
    for prior_id in prior {
        if prior_id == evidence_id { continue; }
        tx.execute("INSERT OR IGNORE INTO commitment_evidence(commitment_id, evidence_id, relation, linked_at) VALUES (?1, ?2, 'prior', ?3)", params![new_id, prior_id, now]).map_err(|err| write_failure(&err))?;
    }
    if let Some(primary) = &row.data.evidence_id {
        if primary != &evidence_id {
            tx.execute("INSERT OR IGNORE INTO commitment_evidence(commitment_id, evidence_id, relation, linked_at) VALUES (?1, ?2, 'prior', ?3)", params![new_id, primary, now]).map_err(|err| write_failure(&err))?;
        }
    }
    append_revision(&tx, &row, Some(current), "superseded", &format!("corrected_by_user: {safe}"), actor_label(ctx), Some("user_correction"), None, now)?;
    tx.execute("UPDATE commitments SET status = 'superseded', superseded_by_id = ?2, updated_at = ?3 WHERE id = ?1", params![id, new_id, now]).map_err(|err| write_failure(&err))?;
    let new_row = load_row(&tx, &new_id)?.ok_or_else(|| error(DomainErrorCode::MemoryLedgerUnavailable, "memory is unavailable after the correction"))?;
    append_revision(&tx, &new_row, None, "active", &safe, actor_label(ctx), Some("user_correction"), Some(json!({ "supersedesId": id, "previousStatus": current })), now)?;
    store::index_commitment(&tx, &new_id, &hash_text(&stored), now)?;
    control.checkpoint()?;
    tx.commit().map_err(|err| write_failure(&err))?;
    Ok(MemoryGovernResult { ok: true, record: Some(record_after(conn, &new_id, now_dt)?), records: None, deleted: None, code: None, reason: None })
}

fn forget(conn: &mut Connection, id: &str, reason: &str, target: Option<MemoryForgetTarget>, ctx: &CallCtx, runtime: CallRuntime, now: &str, now_dt: DateTime<Utc>, control: &JobControl) -> Result<MemoryGovernResult, DomainErrorInfo> {
    validate_id(id)?;
    let _ = now_dt;
    let target = match target {
        Some(value) => value,
        None => {
            if load_row(conn, id)?.is_some() { MemoryForgetTarget::Commitment }
            else if exists(conn, "memory_records", "logical_id", id)? { MemoryForgetTarget::Record }
            else if exists(conn, "memory_envelopes", "id", id)? { MemoryForgetTarget::Envelope }
            else { MemoryForgetTarget::TaskData }
        }
    };
    let safe = safe_reason(reason, "user_forgotten");
    match target {
        MemoryForgetTarget::Commitment => forget_commitment(conn, id, &safe, ctx, runtime, now, control),
        MemoryForgetTarget::Envelope => forget_envelope(conn, id, &safe, ctx, runtime, now, control),
        MemoryForgetTarget::Record => forget_record(conn, id, &safe, ctx, runtime, now, control),
        MemoryForgetTarget::TaskData => forget_task_data(conn, id, &safe, ctx, runtime, now, control),
    }
}

fn exists(conn: &Connection, table: &str, column: &str, id: &str) -> Result<bool, DomainErrorInfo> {
    let count: i64 = conn.query_row(&format!("SELECT COUNT(*) FROM {table} WHERE {column} = ?1"), [id], |row| row.get(0)).map_err(|err| read_failure(&err))?;
    Ok(count > 0)
}

fn counts_json(entries: &[(&str, i64)]) -> String {
    let mut map = serde_json::Map::new();
    for (key, value) in entries { map.insert((*key).to_string(), json!(value)); }
    Value::Object(map).to_string()
}

fn rewrite_copies(conn: &Connection, removed_commitments: &HashSet<String>, removed_evidence: &HashSet<String>, now: &str) -> Result<i64, DomainErrorInfo> {
    let mut statement = conn.prepare("SELECT id, payload_json, summary_json FROM export_copies ORDER BY id ASC").map_err(|err| write_failure(&err))?;
    let rows: Vec<(String, String, Option<String>)> = {
        let mapped = statement.query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?))).map_err(|err| write_failure(&err))?;
        let mut out = Vec::new();
        for entry in mapped { out.push(entry.map_err(|err| write_failure(&err))?); }
        out
    };
    let mut rewritten = 0i64;
    for (id, payload_json, summary_json) in rows {
        let Ok(mut payload) = serde_json::from_str::<Value>(&payload_json) else { continue; };
        let (changed, counts) = {
            let has_wrapped_data = payload.get("data").map(Value::is_object).unwrap_or(false);
            let data = if has_wrapped_data {
                let Some(data) = payload.get_mut("data").and_then(Value::as_object_mut) else { continue; };
                data
            } else {
                let Some(data) = payload.as_object_mut() else { continue; };
                data
            };
            let mut changed = false;
            if let Some(commitments) = data.get_mut("commitments").and_then(Value::as_array_mut) {
                let before = commitments.len();
                commitments.retain(|entry| entry.get("id").and_then(Value::as_str).map(|value| !removed_commitments.contains(value)).unwrap_or(true));
                changed |= before != commitments.len();
                for entry in commitments.iter_mut() {
                    if let Some(links) = entry.get_mut("evidenceLinks").and_then(Value::as_array_mut) {
                        let before = links.len();
                        links.retain(|link| link.get("evidenceId").and_then(Value::as_str).map(|value| !removed_evidence.contains(value)).unwrap_or(true));
                        changed |= before != links.len();
                    }
                }
            }
            if let Some(evidence) = data.get_mut("evidence").and_then(Value::as_array_mut) {
                let before = evidence.len();
                evidence.retain(|entry| entry.get("id").and_then(Value::as_str).map(|value| !removed_evidence.contains(value)).unwrap_or(true));
                changed |= before != evidence.len();
            }
            if let Some(revisions) = data.get_mut("revisions").and_then(Value::as_array_mut) {
                let before = revisions.len();
                revisions.retain(|entry| entry.get("commitmentId").and_then(Value::as_str).map(|value| !removed_commitments.contains(value)).unwrap_or(true));
                changed |= before != revisions.len();
            }
            if let Some(relations) = data.get_mut("relations").and_then(Value::as_array_mut) {
                let before = relations.len();
                let forbidden: HashSet<String> = removed_commitments.iter().cloned().chain(removed_evidence.iter().map(|value| format!("evidence:{value}"))).collect();
                relations.retain(|entry| {
                    let from = entry.get("fromId").and_then(Value::as_str).unwrap_or_default();
                    let to = entry.get("toId").and_then(Value::as_str).unwrap_or_default();
                    !forbidden.contains(from) && !forbidden.contains(to)
                });
                changed |= before != relations.len();
            }
            let counts = (
                data.get("commitments").and_then(Value::as_array).map(Vec::len),
                data.get("evidence").and_then(Value::as_array).map(Vec::len),
                data.get("revisions").and_then(Value::as_array).map(Vec::len),
                data.get("relations").and_then(Value::as_array).map(Vec::len),
            );
            (changed, counts)
        };
        if !changed { continue; }
        let serialized = payload.to_string();
        let sha = hash_text(&serialized);
        let size = serialized.len() as i64;
        let mut summary = summary_json.as_deref().and_then(|raw| serde_json::from_str::<Value>(raw).ok()).unwrap_or_else(|| json!({}));
        if let Some(summary_obj) = summary.as_object_mut() {
            if let Some(value) = counts.0 { summary_obj.insert("commitments".to_string(), json!(value)); }
            if let Some(value) = counts.1 { summary_obj.insert("evidence".to_string(), json!(value)); }
            if let Some(value) = counts.2 { summary_obj.insert("revisions".to_string(), json!(value)); }
            if let Some(value) = counts.3 { summary_obj.insert("relations".to_string(), json!(value)); }
            summary_obj.insert("sanitizedAt".to_string(), json!(now));
        }
        conn.execute("UPDATE export_copies SET payload_json = ?2, sha256 = ?3, size = ?4, summary_json = ?5 WHERE id = ?1", params![id, serialized, sha, size, summary.to_string()]).map_err(|err| write_failure(&err))?;
        rewritten += 1;
    }
    Ok(rewritten)
}

fn purge_records_referencing_evidence(conn: &Connection, evidence_ids: &HashSet<String>, audit_seed: &str, actor: &str, reason: &str, now: &str) -> Result<(i64, i64), DomainErrorInfo> {
    let mut logical_ids: HashSet<String> = HashSet::new();
    for evidence in evidence_ids {
        let pattern = format!("%\"{evidence}\"%");
        let mut statement = conn.prepare("SELECT DISTINCT logical_id FROM memory_record_versions WHERE evidence_refs_json LIKE ?1").map_err(|err| write_failure(&err))?;
        let rows = statement.query_map([&pattern], |row| row.get::<_, String>(0)).map_err(|err| write_failure(&err))?;
        for entry in rows { logical_ids.insert(entry.map_err(|err| write_failure(&err))?); }
    }
    let mut records = 0i64;
    let mut versions = 0i64;
    for logical in logical_ids {
        let (scope_type, scope_id): (String, String) = conn.query_row("SELECT scope_type, scope_id FROM memory_records WHERE logical_id = ?1", [&logical], |row| Ok((row.get(0)?, row.get(1)?))).optional().map_err(|err| write_failure(&err))?.unwrap_or_else(|| ("user".to_string(), "owner".to_string()));
        let removed_versions = conn.execute("DELETE FROM memory_record_versions WHERE logical_id = ?1", [&logical]).map_err(|err| write_failure(&err))? as i64;
        let removed_records = conn.execute("DELETE FROM memory_records WHERE logical_id = ?1", [&logical]).map_err(|err| write_failure(&err))? as i64;
        conn.execute("DELETE FROM memory_record_privacy_audit WHERE record_ref = ?1", [&logical]).map_err(|err| write_failure(&err))?;
        conn.execute("DELETE FROM memory_entities WHERE memory_kind = 'memory_record' AND memory_id = ?1", [&logical]).map_err(|err| write_failure(&err))?;
        if removed_records > 0 {
            let audit_id = format!("{audit_seed}:record:{logical}");
            conn.execute(
                "INSERT OR REPLACE INTO memory_record_deletion_audit(id, logical_id, scope_type, scope_id, actor, reason_code, outcome, deleted_at, counts_json) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'deleted', ?7, ?8)",
                params![audit_id, logical, scope_type, scope_id, actor, reason, now, counts_json(&[("memoryRecords", removed_records), ("memoryRecordVersions", removed_versions)])],
            ).map_err(|err| write_failure(&err))?;
        }
        records += removed_records;
        versions += removed_versions;
    }
    Ok((records, versions))
}

fn purge_evidence_rows(conn: &Connection, evidence_ids: &HashSet<String>, now: &str) -> Result<(i64, i64, i64), DomainErrorInfo> {
    let mut evidence = 0i64;
    let mut blocks = 0i64;
    let mut envelopes = 0i64;
    for evidence_id in evidence_ids {
        let mut affected: Vec<String> = Vec::new();
        {
            let mut statement = conn.prepare("SELECT DISTINCT envelope_id FROM memory_envelope_blocks WHERE evidence_id = ?1").map_err(|err| write_failure(&err))?;
            let rows = statement.query_map([evidence_id], |row| row.get::<_, String>(0)).map_err(|err| write_failure(&err))?;
            for entry in rows { affected.push(entry.map_err(|err| write_failure(&err))?); }
        }
        blocks += conn.execute("DELETE FROM memory_envelope_blocks WHERE evidence_id = ?1", [evidence_id]).map_err(|err| write_failure(&err))? as i64;
        for envelope in affected {
            let remaining: i64 = conn.query_row("SELECT COUNT(*) FROM memory_envelope_blocks WHERE envelope_id = ?1", [&envelope], |row| row.get(0)).map_err(|err| write_failure(&err))?;
            if remaining == 0 {
                envelopes += conn.execute("DELETE FROM memory_envelopes WHERE id = ?1", [&envelope]).map_err(|err| write_failure(&err))? as i64;
            } else {
                conn.execute("UPDATE memory_envelopes SET stale = 1, stale_reason = 'forgotten_evidence', updated_at = ?2 WHERE id = ?1", params![envelope, now]).map_err(|err| write_failure(&err))?;
            }
        }
        conn.execute("DELETE FROM commitment_evidence WHERE evidence_id = ?1", [evidence_id]).map_err(|err| write_failure(&err))?;
        conn.execute("DELETE FROM media_refs WHERE evidence_id = ?1", [evidence_id]).map_err(|err| write_failure(&err))?;
        conn.execute("DELETE FROM memory_entities WHERE memory_kind = 'evidence' AND memory_id = ?1", [evidence_id]).map_err(|err| write_failure(&err))?;
        conn.execute("DELETE FROM memory_relations WHERE from_id = ?1 OR to_id = ?1", params![format!("evidence:{evidence_id}")]).map_err(|err| write_failure(&err))?;
        evidence += conn.execute("DELETE FROM evidence WHERE id = ?1", [evidence_id]).map_err(|err| write_failure(&err))? as i64;
    }
    Ok((evidence, blocks, envelopes))
}

fn forget_commitment(conn: &mut Connection, id: &str, reason: &str, ctx: &CallCtx, runtime: CallRuntime, now: &str, control: &JobControl) -> Result<MemoryGovernResult, DomainErrorInfo> {
    let row = load_row(conn, id)?.ok_or_else(|| error(DomainErrorCode::MemoryNotFound, "memory was not found"))?;
    require_visible(ctx, &scope_of(&row))?;
    let audit_id = runtime.ids().next()?;
    let actor = actor_label(ctx);
    let mut candidate_evidence: HashSet<String> = HashSet::new();
    if let Some(primary) = &row.data.evidence_id { candidate_evidence.insert(primary.clone()); }
    {
        let mut statement = conn.prepare("SELECT evidence_id FROM commitment_evidence WHERE commitment_id = ?1").map_err(|err| write_failure(&err))?;
        let rows = statement.query_map([id], |r| r.get::<_, String>(0)).map_err(|err| write_failure(&err))?;
        for entry in rows { candidate_evidence.insert(entry.map_err(|err| write_failure(&err))?); }
    }
    let mut purged_evidence: HashSet<String> = HashSet::new();
    for evidence_id in &candidate_evidence {
        let other_primary: i64 = conn.query_row("SELECT COUNT(*) FROM commitments WHERE id <> ?1 AND evidence_id = ?2", params![id, evidence_id], |row| row.get(0)).map_err(|err| read_failure(&err))?;
        let other_links: i64 = conn.query_row("SELECT COUNT(*) FROM commitment_evidence WHERE commitment_id <> ?1 AND evidence_id = ?2", params![id, evidence_id], |row| row.get(0)).map_err(|err| read_failure(&err))?;
        if other_primary == 0 && other_links == 0 { purged_evidence.insert(evidence_id.clone()); }
    }
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate).map_err(|err| write_failure(&err))?;
    control.checkpoint()?;
    let commitment_evidence = tx.execute("DELETE FROM commitment_evidence WHERE commitment_id = ?1", [id]).map_err(|err| write_failure(&err))? as i64;
    let mut cleared = tx.execute("UPDATE commitments SET supersedes_id = NULL WHERE supersedes_id = ?1", [id]).map_err(|err| write_failure(&err))? as i64;
    cleared += tx.execute("UPDATE commitments SET superseded_by_id = NULL WHERE superseded_by_id = ?1", [id]).map_err(|err| write_failure(&err))? as i64;
    let revisions = tx.execute("DELETE FROM commitment_revisions WHERE commitment_id = ?1", [id]).map_err(|err| write_failure(&err))? as i64;
    let commitments = tx.execute("DELETE FROM commitments WHERE id = ?1", [id]).map_err(|err| write_failure(&err))? as i64;
    tx.execute("DELETE FROM memory_maintenance_index WHERE commitment_id = ?1", [id]).map_err(|err| write_failure(&err))?;
    tx.execute("DELETE FROM memory_relations WHERE from_id = ?1 OR to_id = ?1", [id]).map_err(|err| write_failure(&err))?;
    tx.execute("DELETE FROM memory_entities WHERE memory_kind = 'commitment' AND memory_id = ?1", [id]).map_err(|err| write_failure(&err))?;
    let _ = tx.execute("UPDATE task_experiences SET promoted_commitment_id = NULL WHERE promoted_commitment_id = ?1", [id]);
    let _ = tx.execute("DELETE FROM consolidation_artifacts", []);
    let (record_rows, record_versions) = purge_records_referencing_evidence(&tx, &purged_evidence, &audit_id, actor, reason, now)?;
    let (evidence, envelope_blocks, envelopes) = purge_evidence_rows(&tx, &purged_evidence, now)?;
    let mut removed_commitments = HashSet::new();
    removed_commitments.insert(id.to_string());
    let rewritten = rewrite_copies(&tx, &removed_commitments, &purged_evidence, now)?;
    let counts = counts_json(&[
        ("commitments", commitments), ("evidence", evidence), ("revisions", revisions),
        ("commitmentEvidence", commitment_evidence), ("clearedReferences", cleared),
        ("envelopeBlocks", envelope_blocks), ("envelopes", envelopes),
        ("memoryRecords", record_rows), ("memoryRecordVersions", record_versions),
        ("exportCopiesRewritten", rewritten),
    ]);
    tx.execute(
        "INSERT INTO deletion_audit(id, commitment_id, scope_type, scope_id, actor, reason_code, outcome, deleted_at, counts_json) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'deleted', ?7, ?8)",
        params![audit_id, id, row.data.scope_type, row.data.scope_id, actor, reason, now, counts],
    ).map_err(|err| write_failure(&err))?;
    control.checkpoint()?;
    tx.commit().map_err(|err| write_failure(&err))?;
    let _ = conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE)");
    Ok(MemoryGovernResult { ok: true, record: None, records: None, deleted: Some(true), code: None, reason: None })
}

fn forget_envelope(conn: &mut Connection, id: &str, reason: &str, ctx: &CallCtx, runtime: CallRuntime, now: &str, control: &JobControl) -> Result<MemoryGovernResult, DomainErrorInfo> {
    let scope_row: Option<(String, String)> = conn.query_row("SELECT scope_type, scope_id FROM memory_envelopes WHERE id = ?1", [id], |row| Ok((row.get(0)?, row.get(1)?))).optional().map_err(|err| read_failure(&err))?;
    let Some((scope_type, scope_id)) = scope_row else { return Err(error(DomainErrorCode::MemoryNotFound, "memory was not found")); };
    let scope = ScopeRef { kind: parse_scope_kind(&scope_type), id: scope_id.clone() };
    require_visible(ctx, &scope)?;
    let mut evidence_ids: HashSet<String> = HashSet::new();
    {
        let mut statement = conn.prepare("SELECT evidence_id FROM memory_envelope_blocks WHERE envelope_id = ?1").map_err(|err| read_failure(&err))?;
        let rows = statement.query_map([id], |row| row.get::<_, String>(0)).map_err(|err| read_failure(&err))?;
        for entry in rows { evidence_ids.insert(entry.map_err(|err| read_failure(&err))?); }
    }
    for evidence_id in &evidence_ids {
        let commitments: i64 = conn.query_row("SELECT COUNT(*) FROM commitments WHERE evidence_id = ?1 OR id IN (SELECT commitment_id FROM commitment_evidence WHERE evidence_id = ?1)", [evidence_id], |row| row.get(0)).map_err(|err| read_failure(&err))?;
        let pattern = format!("%\"{evidence_id}\"%");
        let records: i64 = conn.query_row("SELECT COUNT(*) FROM memory_record_versions WHERE evidence_refs_json LIKE ?1", [&pattern], |row| row.get(0)).map_err(|err| read_failure(&err))?;
        if commitments > 0 || records > 0 {
            return Ok(MemoryGovernResult { ok: false, record: None, records: None, deleted: Some(false), code: Some(DomainErrorCode::MemoryScopeConflict), reason: Some("envelope evidence is still referenced by another memory".to_string()) });
        }
        let envelope_refs: i64 = conn.query_row("SELECT COUNT(*) FROM memory_envelope_blocks WHERE evidence_id = ?1 AND envelope_id <> ?2", params![evidence_id, id], |row| row.get(0)).map_err(|err| read_failure(&err))?;
        if envelope_refs > 0 {
            return Ok(MemoryGovernResult { ok: false, record: None, records: None, deleted: Some(false), code: Some(DomainErrorCode::MemoryScopeConflict), reason: Some("envelope evidence is still referenced by another memory".to_string()) });
        }
    }
    let audit_id = runtime.ids().next()?;
    let actor = actor_label(ctx);
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate).map_err(|err| write_failure(&err))?;
    control.checkpoint()?;
    let blocks = tx.execute("DELETE FROM memory_envelope_blocks WHERE envelope_id = ?1", [id]).map_err(|err| write_failure(&err))? as i64;
    let envelopes = tx.execute("DELETE FROM memory_envelopes WHERE id = ?1", [id]).map_err(|err| write_failure(&err))? as i64;
    let _ = tx.execute("DELETE FROM consolidation_artifacts", []);
    let (records, record_versions) = purge_records_referencing_evidence(&tx, &evidence_ids, &audit_id, actor, reason, now)?;
    let (evidence, _, nested_envelopes) = purge_evidence_rows(&tx, &evidence_ids, now)?;
    let mut removed_evidence = evidence_ids.clone();
    removed_evidence.insert(String::new());
    let rewritten = rewrite_copies(&tx, &HashSet::new(), &evidence_ids, now)?;
    let counts = counts_json(&[("envelopes", envelopes + nested_envelopes), ("blocks", blocks), ("evidence", evidence), ("exportCopiesRewritten", rewritten), ("memoryRecords", records), ("memoryRecordVersions", record_versions)]);
    tx.execute(
        "INSERT INTO memory_cascade_audits(id, audit_kind, target_ref, scope_type, scope_id, actor, reason_code, outcome, counts_json, error_code, created_at) VALUES (?1, 'envelope', ?2, ?3, ?4, ?5, ?6, 'deleted', ?7, NULL, ?8)",
        params![audit_id, id, scope_type, scope_id, actor, reason, counts, now],
    ).map_err(|err| write_failure(&err))?;
    control.checkpoint()?;
    tx.commit().map_err(|err| write_failure(&err))?;
    let _ = conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE)");
    Ok(MemoryGovernResult { ok: true, record: None, records: None, deleted: Some(true), code: None, reason: None })
}

fn forget_record(conn: &mut Connection, id: &str, reason: &str, ctx: &CallCtx, runtime: CallRuntime, now: &str, control: &JobControl) -> Result<MemoryGovernResult, DomainErrorInfo> {
    let scope_row: Option<(String, String)> = conn.query_row("SELECT scope_type, scope_id FROM memory_records WHERE logical_id = ?1", [id], |row| Ok((row.get(0)?, row.get(1)?))).optional().map_err(|err| read_failure(&err))?;
    let Some((scope_type, scope_id)) = scope_row else { return Err(error(DomainErrorCode::MemoryNotFound, "memory was not found")); };
    require_visible(ctx, &ScopeRef { kind: parse_scope_kind(&scope_type), id: scope_id.clone() })?;
    let audit_id = runtime.ids().next()?;
    let actor = actor_label(ctx);
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate).map_err(|err| write_failure(&err))?;
    control.checkpoint()?;
    let versions = tx.execute("DELETE FROM memory_record_versions WHERE logical_id = ?1", [id]).map_err(|err| write_failure(&err))? as i64;
    let records = tx.execute("DELETE FROM memory_records WHERE logical_id = ?1", [id]).map_err(|err| write_failure(&err))? as i64;
    tx.execute("DELETE FROM memory_record_privacy_audit WHERE record_ref = ?1", [id]).map_err(|err| write_failure(&err))?;
    tx.execute("DELETE FROM memory_entities WHERE memory_kind = 'memory_record' AND memory_id = ?1", [id]).map_err(|err| write_failure(&err))?;
    let _ = tx.execute("DELETE FROM consolidation_artifacts", []);
    let counts = counts_json(&[("memoryRecords", records), ("memoryRecordVersions", versions)]);
    tx.execute(
        "INSERT INTO memory_record_deletion_audit(id, logical_id, scope_type, scope_id, actor, reason_code, outcome, deleted_at, counts_json) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'deleted', ?7, ?8)",
        params![audit_id, id, scope_type, scope_id, actor, reason, now, counts],
    ).map_err(|err| write_failure(&err))?;
    control.checkpoint()?;
    tx.commit().map_err(|err| write_failure(&err))?;
    let _ = conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE)");
    Ok(MemoryGovernResult { ok: true, record: None, records: None, deleted: Some(true), code: None, reason: None })
}

fn forget_task_data(conn: &mut Connection, id: &str, reason: &str, ctx: &CallCtx, runtime: CallRuntime, _now: &str, control: &JobControl) -> Result<MemoryGovernResult, DomainErrorInfo> {
    let scope = ScopeRef { kind: parse_scope_kind("task"), id: id.to_string() };
    require_visible(ctx, &scope)?;
    let mut commitment_ids: Vec<String> = Vec::new();
    {
        let mut statement = conn.prepare("SELECT id FROM commitments WHERE scope_type = 'task' AND scope_id = ?1").map_err(|err| read_failure(&err))?;
        let rows = statement.query_map([id], |row| row.get::<_, String>(0)).map_err(|err| read_failure(&err))?;
        for entry in rows { commitment_ids.push(entry.map_err(|err| read_failure(&err))?); }
    }
    let mut envelope_ids: Vec<String> = Vec::new();
    {
        let mut statement = conn.prepare("SELECT id FROM memory_envelopes WHERE scope_type = 'task' AND scope_id = ?1").map_err(|err| read_failure(&err))?;
        let rows = statement.query_map([id], |row| row.get::<_, String>(0)).map_err(|err| read_failure(&err))?;
        for entry in rows { envelope_ids.push(entry.map_err(|err| read_failure(&err))?); }
    }
    let mut ids = runtime.ids();
    let mut deleted = 0i64;
    for commitment in commitment_ids {
        let audit_id = ids.next()?;
        // Reuse the audited commitment forget transaction for each task-scoped memory.
        let rt = CallRuntime { now: Some(_now.to_string()), ids: Some(vec![audit_id]), ..Default::default() };
        let result = forget_commitment(conn, &commitment, reason, ctx, rt, _now, control)?;
        if result.deleted == Some(true) { deleted += 1; }
    }
    for envelope in envelope_ids {
        let audit_id = ids.next()?;
        let result = forget_envelope(conn, &envelope, reason, ctx, CallRuntime { now: Some(_now.to_string()), ids: Some(vec![audit_id]), ..Default::default() }, _now, control)?;
        if result.deleted == Some(true) { deleted += 1; }
    }
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate).map_err(|err| write_failure(&err))?;
    control.checkpoint()?;
    let states = tx.execute("DELETE FROM memory_task_states WHERE scope_id = ?1 OR task_id = ?1", [id]).map_err(|err| write_failure(&err))? as i64;
    let experiences = tx.execute("DELETE FROM task_experiences WHERE task_id = ?1", [id]).map_err(|err| write_failure(&err))? as i64;
    deleted += states + experiences;
    tx.commit().map_err(|err| write_failure(&err))?;
    Ok(MemoryGovernResult { ok: true, record: None, records: None, deleted: Some(true), code: None, reason: None })
}
