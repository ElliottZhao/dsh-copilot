//! Durable background jobs and skill-publication outbox owned by the Rust memory core.
use crate::error::{self, error};
use crate::runtime::{CallRuntime, JobControl};
use crate::safety::{bounded_text, contains_secret_like_text, hash_text};
use crate::timeutil;
use chrono::{DateTime, Duration, Utc};
use dsh_copilot_contracts::background::{
    MemoryBackgroundJob, MemoryBackgroundJobKind, MemoryBackgroundJobStatus, MemoryBackgroundRequest,
    MemoryBackgroundResult, MemoryOutboxEntry, MemoryOutboxKind, MemoryOutboxRequest, MemoryOutboxResult,
    MemoryOutboxStatus,
};
use dsh_copilot_contracts::core::CallCtx;
use dsh_copilot_contracts::core::ScopeRef;
use dsh_copilot_contracts::error::{DomainErrorCode, DomainErrorInfo};
use dsh_copilot_contracts::ports::{PublicationAction, PublicationReceipt, PublicationStatus, SkillPublication};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::Deserialize;
use serde_json::Value;

const JOB_COLUMNS: &str = "id, idempotency_key, kind, status, payload_json, attempts, max_attempts, available_at, lease_owner, lease_token, lease_expires_at, result_json, last_error_code, last_error_message, created_at, updated_at, completed_at";

fn read_failure(err: &rusqlite::Error) -> DomainErrorInfo {
    error::sqlite_failure(err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger read failed")
}
fn write_failure(err: &rusqlite::Error) -> DomainErrorInfo {
    error::sqlite_failure(err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed")
}
fn invalid(message: &str) -> DomainErrorInfo { error(DomainErrorCode::MemoryInvalidInput, message) }
fn conflict(message: &str) -> DomainErrorInfo { error(DomainErrorCode::Conflict, message) }
fn not_found() -> DomainErrorInfo { error(DomainErrorCode::MemoryNotFound, "durable work item was not found") }
fn invalid_transition(message: &str) -> DomainErrorInfo { error(DomainErrorCode::MemoryInvalidTransition, message) }

fn parse_kind(value: &str) -> MemoryBackgroundJobKind {
    match value { "consolidate" => MemoryBackgroundJobKind::Consolidate, "reflect" => MemoryBackgroundJobKind::Reflect, _ => MemoryBackgroundJobKind::Capture }
}
fn kind_str(kind: MemoryBackgroundJobKind) -> &'static str {
    match kind { MemoryBackgroundJobKind::Capture => "capture", MemoryBackgroundJobKind::Consolidate => "consolidate", MemoryBackgroundJobKind::Reflect => "reflect" }
}
fn parse_status(value: &str) -> MemoryBackgroundJobStatus {
    match value { "leased" => MemoryBackgroundJobStatus::Leased, "completed" => MemoryBackgroundJobStatus::Completed, "failed" => MemoryBackgroundJobStatus::Failed, "cancelled" => MemoryBackgroundJobStatus::Cancelled, _ => MemoryBackgroundJobStatus::Pending }
}
fn status_str(status: MemoryBackgroundJobStatus) -> &'static str {
    match status { MemoryBackgroundJobStatus::Pending => "pending", MemoryBackgroundJobStatus::Leased => "leased", MemoryBackgroundJobStatus::Completed => "completed", MemoryBackgroundJobStatus::Failed => "failed", MemoryBackgroundJobStatus::Cancelled => "cancelled" }
}
fn parse_outbox_status(value: &str) -> MemoryOutboxStatus {
    match value { "leased" => MemoryOutboxStatus::Leased, "delivered" => MemoryOutboxStatus::Delivered, "failed" => MemoryOutboxStatus::Failed, _ => MemoryOutboxStatus::Pending }
}
fn outbox_status_str(status: MemoryOutboxStatus) -> &'static str {
    match status { MemoryOutboxStatus::Pending => "pending", MemoryOutboxStatus::Leased => "leased", MemoryOutboxStatus::Delivered => "delivered", MemoryOutboxStatus::Failed => "failed" }
}

fn validate_key(key: &str, label: &str) -> Result<(), DomainErrorInfo> {
    if key.trim().is_empty() || key.chars().count() > 200 || key.contains('\0') { return Err(invalid(&format!("{label} must be a non-empty bounded string"))); }
    Ok(())
}
fn validate_worker(worker: &str) -> Result<(), DomainErrorInfo> {
    if worker.trim().is_empty() || worker.chars().count() > 128 || worker.contains('\0') { return Err(invalid("workerId must be a non-empty bounded string")); }
    Ok(())
}
fn validate_payload_size(payload: &Value) -> Result<(), DomainErrorInfo> {
    if payload.to_string().len() > 256 * 1024 { return Err(invalid("background payload is too large")); }
    Ok(())
}

pub(crate) fn payload_scope_keys(payload: &Value) -> Vec<(String, String)> {
    payload
        .get("scope")
        .cloned()
        .and_then(|value| serde_json::from_value::<ScopeRef>(value).ok())
        .map(|scope| vec![(crate::scopes::scope_kind_str(scope.kind).to_string(), scope.id)])
        .unwrap_or_default()
}

fn is_learning_kind(kind: MemoryBackgroundJobKind) -> bool {
    matches!(kind, MemoryBackgroundJobKind::Capture | MemoryBackgroundJobKind::Consolidate | MemoryBackgroundJobKind::Reflect)
}
fn lease_ms(value: u32) -> i64 { value.clamp(1_000, 3_600_000) as i64 }
fn lease_token(id: &str, attempts: i64, worker: &str, now: &str) -> String {
    hash_text(&format!("{id}:{attempts}:{worker}:{now}")).chars().take(24).collect()
}
fn retry_at(now_dt: DateTime<Utc>, delay_ms: u64) -> String { timeutil::format_iso(now_dt + Duration::milliseconds(delay_ms.min(60_000) as i64)) }
fn backoff_ms(attempts: i64, requested: Option<u64>, base_ms: u64) -> u64 {
    requested.unwrap_or_else(|| base_ms.saturating_mul(1u64 << attempts.clamp(0, 6) as u32).min(60_000))
}

fn job_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<(MemoryBackgroundJob, String, Option<String>)> {
    let payload_json: String = row.get(4)?;
    let result_json: Option<String> = row.get(11)?;
    let error_message: Option<String> = row.get(13)?;
    let job = MemoryBackgroundJob {
        id: row.get(0)?,
        idempotency_key: row.get(1)?,
        kind: parse_kind(row.get::<_, String>(2)?.as_str()),
        status: parse_status(row.get::<_, String>(3)?.as_str()),
        payload: serde_json::from_str(&payload_json).unwrap_or(Value::Null),
        attempts: row.get::<_, i64>(5)?.max(0) as u32,
        max_attempts: row.get::<_, i64>(6)?.max(1) as u32,
        available_at: row.get(7)?,
        lease_owner: row.get(8)?,
        lease_token: row.get(9)?,
        lease_expires_at: row.get(10)?,
        result: result_json.and_then(|raw| serde_json::from_str::<Value>(&raw).ok()),
        last_error_code: row.get(12)?,
        created_at: row.get(14)?,
        updated_at: row.get(15)?,
        completed_at: row.get(16)?,
    };
    Ok((job, payload_json, error_message))
}

pub(crate) fn load_job_for_domain(conn: &Connection, id: &str) -> Result<Option<MemoryBackgroundJob>, DomainErrorInfo> {
    load_job(conn, id).map(|row| row.map(|(job, _)| job))
}

fn load_job(conn: &Connection, id: &str) -> Result<Option<(MemoryBackgroundJob, String)>, DomainErrorInfo> {
    conn.query_row(&format!("SELECT {JOB_COLUMNS} FROM memory_background_jobs WHERE id = ?1"), [id], job_from_row)
        .optional()
        .map(|row| row.map(|(job, payload_json, _)| (job, payload_json)))
        .map_err(|err| read_failure(&err))
}

pub(crate) fn recover_jobs(conn: &Connection, now_dt: DateTime<Utc>, now: &str) -> Result<u32, DomainErrorInfo> {
    let mut statement = conn.prepare("SELECT id, attempts, max_attempts FROM memory_background_jobs WHERE status = 'leased' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?1 ORDER BY id ASC").map_err(|err| read_failure(&err))?;
    let rows = statement.query_map([now], |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?, row.get::<_, i64>(2)?))).map_err(|err| read_failure(&err))?;
    let mut expired: Vec<(String, i64, i64)> = Vec::new();
    for entry in rows { expired.push(entry.map_err(|err| read_failure(&err))?); }
    let mut recovered = 0u32;
    for (id, attempts, max_attempts) in expired {
        if attempts >= max_attempts {
            conn.execute("UPDATE memory_background_jobs SET status = 'failed', last_error_code = 'lease-expired', completed_at = ?2, updated_at = ?2 WHERE id = ?1 AND status = 'leased'", params![id, now]).map_err(|err| write_failure(&err))?;
        } else {
            let available = retry_at(now_dt, 1_000u64.saturating_mul(1u64 << attempts.clamp(0, 6) as u32).min(60_000));
            conn.execute("UPDATE memory_background_jobs SET status = 'pending', lease_owner = NULL, lease_token = NULL, lease_expires_at = NULL, available_at = ?2, last_error_code = 'lease-expired', updated_at = ?3 WHERE id = ?1 AND status = 'leased'", params![id, available, now]).map_err(|err| write_failure(&err))?;
            recovered += 1;
        }
    }
    Ok(recovered)
}

pub(crate) fn execute_background(conn: &mut Connection, request: MemoryBackgroundRequest, ctx: &CallCtx, runtime: CallRuntime, control: &JobControl) -> Result<MemoryBackgroundResult, DomainErrorInfo> {
    crate::transfer::require_non_agent(ctx)?;
    control.checkpoint()?;
    let now_dt = runtime.clock_now()?;
    let now = timeutil::format_iso(now_dt);
    match request {
        MemoryBackgroundRequest::Enqueue { idempotency_key, kind, payload, max_attempts, available_at } => {
            validate_key(&idempotency_key, "idempotencyKey")?;
            validate_payload_size(&payload)?;
            let max_attempts = max_attempts.unwrap_or(1).clamp(1, 10) as i64;
            let available_at = match available_at {
                Some(value) => { timeutil::parse_iso(&value).ok_or_else(|| invalid("availableAt must be an ISO timestamp"))?; value }
                None => now.clone(),
            };
            let existing: Option<(String, String, String)> = conn.query_row("SELECT id, kind, payload_json FROM memory_background_jobs WHERE idempotency_key = ?1", [&idempotency_key], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?))).optional().map_err(|err| read_failure(&err))?;
            if let Some((id, existing_kind, existing_payload)) = existing {
                let same_payload = serde_json::from_str::<Value>(&existing_payload).map(|value| value == payload).unwrap_or(false);
                if existing_kind == kind_str(kind) && same_payload {
                    let (job, _) = load_job(conn, &id)?.ok_or_else(not_found)?;
                    return Ok(MemoryBackgroundResult { ok: true, job: Some(job), jobs: None, recovered: None, code: None, reason: None });
                }
                return Err(conflict("idempotency key is already bound to different background work"));
            }
            if is_learning_kind(kind) && crate::policy::control::is_paused_for_scopes(conn, "learning", &payload_scope_keys(&payload), now_dt.timestamp_millis()) {
                return Err(error(DomainErrorCode::MemoryInvalidTransition, "learning is paused for this scope"));
            }
            let id = runtime.ids().next()?;
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate).map_err(|err| write_failure(&err))?;
            control.checkpoint()?;
            tx.execute("INSERT INTO memory_background_jobs(id, idempotency_key, kind, status, payload_json, attempts, max_attempts, available_at, created_at, updated_at) VALUES (?1, ?2, ?3, 'pending', ?4, 0, ?5, ?6, ?7, ?7)", params![id, idempotency_key, kind_str(kind), payload.to_string(), max_attempts, available_at, now]).map_err(|err| write_failure(&err))?;
            control.checkpoint()?;
            tx.commit().map_err(|err| write_failure(&err))?;
            let (job, _) = load_job(conn, &id)?.ok_or_else(not_found)?;
            Ok(MemoryBackgroundResult { ok: true, job: Some(job), jobs: None, recovered: None, code: None, reason: None })
        }
        MemoryBackgroundRequest::Claim { worker_id, lease_ms: lease, kinds, limit } => {
            validate_worker(&worker_id)?;
            let limit = limit.unwrap_or(1).clamp(1, 20) as i64;
            let lease = lease_ms(lease);
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate).map_err(|err| write_failure(&err))?;
            control.checkpoint()?;
            let _ = recover_jobs(&tx, now_dt, &now)?;
            let candidates: Vec<(String, i64, i64)> = {
                let scan = if kinds.is_some() { 1_000 } else { limit * 3 };
                let mut statement = tx.prepare("SELECT id, attempts, max_attempts FROM memory_background_jobs WHERE status = 'pending' AND available_at <= ?1 ORDER BY available_at ASC, created_at ASC, id ASC LIMIT ?2").map_err(|err| read_failure(&err))?;
                let rows = statement.query_map(params![now, scan], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?))).map_err(|err| read_failure(&err))?;
                let mut out = Vec::new();
                for entry in rows { out.push(entry.map_err(|err| read_failure(&err))?); }
                out
            };
            let mut claimed_ids = Vec::new();
            for (id, attempts, max_attempts) in candidates {
                if claimed_ids.len() >= limit as usize { break; }
                let kind_ok = match &kinds { Some(filter) => load_job(&tx, &id)?.map(|(job, _)| filter.contains(&job.kind)).unwrap_or(false), None => true };
                if !kind_ok { continue; }
                let Some((job_for_scope, _)) = load_job(&tx, &id)? else { continue; };
                if is_learning_kind(job_for_scope.kind) && crate::policy::control::is_paused_for_scopes(&tx, "learning", &payload_scope_keys(&job_for_scope.payload), now_dt.timestamp_millis()) {
                    continue;
                }
                let attempts = attempts + 1;
                if attempts > max_attempts {
                    tx.execute("UPDATE memory_background_jobs SET status = 'failed', last_error_code = 'attempts-exhausted', completed_at = ?2, updated_at = ?2 WHERE id = ?1", params![id, now]).map_err(|err| write_failure(&err))?;
                    continue;
                }
                let token = lease_token(&id, attempts, &worker_id, &now);
                let expires = timeutil::format_iso(now_dt + Duration::milliseconds(lease));
                let changed = tx.execute("UPDATE memory_background_jobs SET status = 'leased', attempts = ?2, lease_owner = ?3, lease_token = ?4, lease_expires_at = ?5, updated_at = ?6 WHERE id = ?1 AND status = 'pending'", params![id, attempts, worker_id, token, expires, now]).map_err(|err| write_failure(&err))?;
                if changed == 1 { claimed_ids.push(id); }
            }
            let mut jobs = Vec::new();
            for id in claimed_ids { if let Some((job, _)) = load_job(&tx, &id)? { jobs.push(job); } }
            control.checkpoint()?;
            tx.commit().map_err(|err| write_failure(&err))?;
            Ok(MemoryBackgroundResult { ok: true, job: None, jobs: Some(jobs), recovered: None, code: None, reason: None })
        }
        MemoryBackgroundRequest::Heartbeat { id, worker_id, lease_token: token, lease_ms: lease } => {
            validate_worker(&worker_id)?;
            let (job, _) = load_job(conn, &id)?.ok_or_else(not_found)?;
            if job.status != MemoryBackgroundJobStatus::Leased || job.lease_token.as_deref() != Some(token.as_str()) || job.lease_owner.as_deref() != Some(worker_id.as_str()) {
                return Err(conflict("background job lease is not held by this worker"));
            }
            let expires = timeutil::format_iso(now_dt + Duration::milliseconds(lease_ms(lease)));
            conn.execute("UPDATE memory_background_jobs SET lease_expires_at = ?2, updated_at = ?3 WHERE id = ?1", params![id, expires, now]).map_err(|err| write_failure(&err))?;
            let (updated, _) = load_job(conn, &id)?.ok_or_else(not_found)?;
            Ok(MemoryBackgroundResult { ok: true, job: Some(updated), jobs: None, recovered: None, code: None, reason: None })
        }
        MemoryBackgroundRequest::Complete { id, worker_id, lease_token: token, result: outcome } => {
            validate_worker(&worker_id)?;
            validate_payload_size(&outcome)?;
            let (job, _) = load_job(conn, &id)?.ok_or_else(not_found)?;
            if job.lease_token.as_deref() == Some(token.as_str()) && job.lease_owner.as_deref() == Some(worker_id.as_str()) {
                match job.status {
                    MemoryBackgroundJobStatus::Completed => return Ok(MemoryBackgroundResult { ok: true, job: Some(job), jobs: None, recovered: None, code: None, reason: None }),
                    MemoryBackgroundJobStatus::Leased => {
                        conn.execute("UPDATE memory_background_jobs SET status = 'completed', result_json = ?2, completed_at = ?3, updated_at = ?3 WHERE id = ?1 AND status = 'leased' AND lease_token = ?4", params![id, outcome.to_string(), now, token]).map_err(|err| write_failure(&err))?;
                        let (updated, _) = load_job(conn, &id)?.ok_or_else(not_found)?;
                        return Ok(MemoryBackgroundResult { ok: true, job: Some(updated), jobs: None, recovered: None, code: None, reason: None });
                    }
                    _ => return Err(invalid_transition("background job lease is no longer active")),
                }
            }
            Err(conflict("background job lease is not held by this worker"))
        }
        MemoryBackgroundRequest::Fail { id, worker_id, lease_token: token, error_code, error_message, retryable, retry_after_ms } => {
            validate_worker(&worker_id)?;
            let (job, _) = load_job(conn, &id)?.ok_or_else(not_found)?;
            if job.status == MemoryBackgroundJobStatus::Failed && job.lease_token.as_deref() == Some(token.as_str()) && job.lease_owner.as_deref() == Some(worker_id.as_str()) {
                return Ok(MemoryBackgroundResult { ok: true, job: Some(job), jobs: None, recovered: None, code: None, reason: None });
            }
            if job.status != MemoryBackgroundJobStatus::Leased || job.lease_token.as_deref() != Some(token.as_str()) || job.lease_owner.as_deref() != Some(worker_id.as_str()) {
                return Err(conflict("background job lease is not held by this worker"));
            }
            let safe_code = bounded_text(&error_code, 80);
            let safe_message = error_message.as_deref().map(|value| bounded_text(value, 200));
            if retryable == Some(true) && (job.attempts as i64) < job.max_attempts as i64 {
                let available = retry_at(now_dt, backoff_ms(job.attempts as i64, retry_after_ms, 1_000));
                conn.execute("UPDATE memory_background_jobs SET status = 'pending', available_at = ?2, lease_owner = NULL, lease_token = NULL, lease_expires_at = NULL, last_error_code = ?3, last_error_message = ?4, updated_at = ?5 WHERE id = ?1", params![id, available, safe_code, safe_message, now]).map_err(|err| write_failure(&err))?;
            } else {
                conn.execute("UPDATE memory_background_jobs SET status = 'failed', lease_owner = NULL, lease_token = NULL, lease_expires_at = NULL, last_error_code = ?2, last_error_message = ?3, completed_at = ?4, updated_at = ?4 WHERE id = ?1", params![id, safe_code, safe_message, now]).map_err(|err| write_failure(&err))?;
            }
            let (updated, _) = load_job(conn, &id)?.ok_or_else(not_found)?;
            Ok(MemoryBackgroundResult { ok: true, job: Some(updated), jobs: None, recovered: None, code: None, reason: None })
        }
        MemoryBackgroundRequest::Cancel { id, reason } => {
            let (job, _) = load_job(conn, &id)?.ok_or_else(not_found)?;
            if matches!(job.status, MemoryBackgroundJobStatus::Completed | MemoryBackgroundJobStatus::Failed | MemoryBackgroundJobStatus::Cancelled) {
                return Ok(MemoryBackgroundResult { ok: true, job: Some(job), jobs: None, recovered: None, code: None, reason: None });
            }
            let safe_reason = reason.as_deref().map(|value| bounded_text(value, 200)).unwrap_or_else(|| "cancelled".to_string());
            conn.execute("UPDATE memory_background_jobs SET status = 'cancelled', lease_owner = NULL, lease_token = NULL, lease_expires_at = NULL, last_error_code = 'cancelled', last_error_message = ?2, completed_at = ?3, updated_at = ?3 WHERE id = ?1", params![id, safe_reason, now]).map_err(|err| write_failure(&err))?;
            let (updated, _) = load_job(conn, &id)?.ok_or_else(not_found)?;
            Ok(MemoryBackgroundResult { ok: true, job: Some(updated), jobs: None, recovered: None, code: None, reason: None })
        }
        MemoryBackgroundRequest::Recover => {
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate).map_err(|err| write_failure(&err))?;
            let recovered = recover_jobs(&tx, now_dt, &now)?;
            tx.commit().map_err(|err| write_failure(&err))?;
            Ok(MemoryBackgroundResult { ok: true, job: None, jobs: None, recovered: Some(recovered), code: None, reason: None })
        }
        MemoryBackgroundRequest::Get { id } => {
            let (job, _) = load_job(conn, &id)?.ok_or_else(not_found)?;
            Ok(MemoryBackgroundResult { ok: true, job: Some(job), jobs: None, recovered: None, code: None, reason: None })
        }
        MemoryBackgroundRequest::List { statuses, kind, limit } => {
            let limit = limit.unwrap_or(50).clamp(1, 200) as usize;
            let mut statement = conn.prepare(&format!("SELECT {JOB_COLUMNS} FROM memory_background_jobs ORDER BY created_at DESC, id ASC LIMIT ?1")).map_err(|err| read_failure(&err))?;
            let rows = statement.query_map([(limit * 4) as i64], job_from_row).map_err(|err| read_failure(&err))?;
            let mut jobs = Vec::new();
            for entry in rows {
                let (job, _, _) = entry.map_err(|err| read_failure(&err))?;
                if let Some(filter) = &statuses { if !filter.contains(&job.status) { continue; } }
                if let Some(filter) = kind { if job.kind != filter { continue; } }
                jobs.push(job);
                if jobs.len() >= limit { break; }
            }
            Ok(MemoryBackgroundResult { ok: true, job: None, jobs: Some(jobs), recovered: None, code: None, reason: None })
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PublicationIntent {
    action: PublicationAction,
    publication: SkillPublication,
}

fn parse_intent(payload_json: &str) -> Result<PublicationIntent, DomainErrorInfo> {
    let value: Value = serde_json::from_str(payload_json).map_err(|_| invalid("outbox payload is not a publication intent"))?;
    validate_intent(&value)?;
    serde_json::from_value(value).map_err(|_| invalid("outbox payload is not a valid skill publication intent"))
}

fn validate_intent(value: &Value) -> Result<(), DomainErrorInfo> {
    let intent: PublicationIntent = serde_json::from_value(value.clone()).map_err(|_| invalid("outbox payload is not a valid skill publication intent"))?;
    let publication = &intent.publication;
    if publication.outbox_id.trim().is_empty() || publication.outbox_id.chars().count() > 200 || publication.outbox_id.contains('\0') {
        return Err(invalid("publication outboxId must be a non-empty bounded string"));
    }
    if publication.skill_name.trim().is_empty() || publication.skill_name.chars().count() > 128 || publication.skill_name.contains('\0') {
        return Err(invalid("publication skillName must be a non-empty bounded string"));
    }
    if publication.description.chars().count() > 2_000 || publication.content.chars().count() > 20_000 || publication.version.chars().count() > 100 {
        return Err(invalid("publication fields exceed bounded limits"));
    }
    if publication.scope.id.trim().is_empty() || publication.scope.id.chars().count() > 512 {
        return Err(invalid("publication scope is invalid"));
    }
    if contains_secret_like_text(&publication.description) || contains_secret_like_text(&publication.content) || contains_secret_like_text(&publication.skill_name) {
        return Err(error(DomainErrorCode::MemoryContentBlocked, "publication contains credential-like text"));
    }
    Ok(())
}

const OUTBOX_COLUMNS: &str = "id, idempotency_key, kind, payload_json, status, attempts, max_attempts, available_at, lease_owner, lease_token, lease_expires_at, receipt_json, last_error_code, last_error_message, created_at, updated_at, delivered_at";

fn outbox_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<(MemoryOutboxEntry, String)> {
    let payload_json: String = row.get(3)?;
    let receipt_json: Option<String> = row.get(11)?;
    let entry = MemoryOutboxEntry {
        id: row.get(0)?,
        idempotency_key: row.get(1)?,
        kind: match row.get::<_, String>(2)?.as_str() { "skill-publication" => MemoryOutboxKind::SkillPublication, _ => MemoryOutboxKind::SkillPublication },
        payload: serde_json::from_str(&payload_json).unwrap_or(Value::Null),
        status: parse_outbox_status(row.get::<_, String>(4)?.as_str()),
        attempts: row.get::<_, i64>(5)?.max(0) as u32,
        max_attempts: row.get::<_, i64>(6)?.max(1) as u32,
        available_at: row.get(7)?,
        lease_owner: row.get(8)?,
        lease_token: row.get(9)?,
        lease_expires_at: row.get(10)?,
        receipt: receipt_json.and_then(|raw| serde_json::from_str::<Value>(&raw).ok()),
        last_error_code: row.get(12)?,
        created_at: row.get(14)?,
        updated_at: row.get(15)?,
        delivered_at: row.get(16)?,
    };
    Ok((entry, payload_json))
}

fn load_outbox(conn: &Connection, id: &str) -> Result<Option<(MemoryOutboxEntry, String)>, DomainErrorInfo> {
    conn.query_row(&format!("SELECT {OUTBOX_COLUMNS} FROM memory_outbox WHERE id = ?1"), [id], outbox_from_row).optional().map_err(|err| read_failure(&err))
}

fn recover_outbox(conn: &Connection, now_dt: DateTime<Utc>, now: &str) -> Result<u32, DomainErrorInfo> {
    let mut statement = conn.prepare("SELECT id, attempts, max_attempts FROM memory_outbox WHERE status = 'leased' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?1 ORDER BY id ASC").map_err(|err| read_failure(&err))?;
    let rows = statement.query_map([now], |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?, row.get::<_, i64>(2)?))).map_err(|err| read_failure(&err))?;
    let mut expired: Vec<(String, i64, i64)> = Vec::new();
    for entry in rows { expired.push(entry.map_err(|err| read_failure(&err))?); }
    let mut recovered = 0u32;
    for (id, attempts, max_attempts) in expired {
        if attempts >= max_attempts {
            conn.execute("UPDATE memory_outbox SET status = 'failed', last_error_code = 'lease-expired', updated_at = ?2 WHERE id = ?1 AND status = 'leased'", params![id, now]).map_err(|err| write_failure(&err))?;
        } else {
            let available = retry_at(now_dt, backoff_ms(attempts, None, 1_000));
            conn.execute("UPDATE memory_outbox SET status = 'pending', lease_owner = NULL, lease_token = NULL, lease_expires_at = NULL, available_at = ?2, last_error_code = 'lease-expired', updated_at = ?3 WHERE id = ?1 AND status = 'leased'", params![id, available, now]).map_err(|err| write_failure(&err))?;
            recovered += 1;
        }
    }
    Ok(recovered)
}

pub(crate) fn execute_outbox(conn: &mut Connection, request: MemoryOutboxRequest, ctx: &CallCtx, runtime: CallRuntime, control: &JobControl) -> Result<MemoryOutboxResult, DomainErrorInfo> {
    crate::transfer::require_non_agent(ctx)?;
    control.checkpoint()?;
    let now_dt = runtime.clock_now()?;
    let now = timeutil::format_iso(now_dt);
    match request {
        MemoryOutboxRequest::Enqueue { idempotency_key, kind, payload, max_attempts } => {
            let _ = kind;
            validate_key(&idempotency_key, "idempotencyKey")?;
            validate_intent(&payload)?;
            let max_attempts = max_attempts.unwrap_or(3).clamp(1, 10) as i64;
            let existing: Option<(String, String)> = conn.query_row("SELECT id, payload_json FROM memory_outbox WHERE idempotency_key = ?1", [&idempotency_key], |row| Ok((row.get(0)?, row.get(1)?))).optional().map_err(|err| read_failure(&err))?;
            if let Some((id, existing_payload)) = existing {
                let same = serde_json::from_str::<Value>(&existing_payload).map(|value| value == payload).unwrap_or(false);
                if same {
                    let (entry, _) = load_outbox(conn, &id)?.ok_or_else(not_found)?;
                    return Ok(MemoryOutboxResult { ok: true, entry: Some(entry), entries: None, recovered: None, code: None, reason: None });
                }
                return Err(conflict("idempotency key is already bound to a different publication intent"));
            }
            let id = runtime.ids().next()?;
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate).map_err(|err| write_failure(&err))?;
            control.checkpoint()?;
            tx.execute("INSERT INTO memory_outbox(id, idempotency_key, kind, payload_json, status, attempts, max_attempts, available_at, created_at, updated_at) VALUES (?1, ?2, 'skill-publication', ?3, 'pending', 0, ?4, ?5, ?5, ?5)", params![id, idempotency_key, payload.to_string(), max_attempts, now]).map_err(|err| write_failure(&err))?;
            tx.commit().map_err(|err| write_failure(&err))?;
            let (entry, _) = load_outbox(conn, &id)?.ok_or_else(not_found)?;
            Ok(MemoryOutboxResult { ok: true, entry: Some(entry), entries: None, recovered: None, code: None, reason: None })
        }
        MemoryOutboxRequest::Claim { worker_id, lease_ms: lease, limit } => {
            validate_worker(&worker_id)?;
            let limit = limit.unwrap_or(1).clamp(1, 20) as i64;
            let lease = lease_ms(lease);
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate).map_err(|err| write_failure(&err))?;
            control.checkpoint()?;
            let _ = recover_outbox(&tx, now_dt, &now)?;
            let candidates: Vec<(String, i64, i64)> = {
                let mut statement = tx.prepare("SELECT id, attempts, max_attempts FROM memory_outbox WHERE status = 'pending' AND available_at <= ?1 ORDER BY available_at ASC, created_at ASC, id ASC LIMIT ?2").map_err(|err| read_failure(&err))?;
                let rows = statement.query_map(params![now, limit], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?))).map_err(|err| read_failure(&err))?;
                let mut out = Vec::new();
                for entry in rows { out.push(entry.map_err(|err| read_failure(&err))?); }
                out
            };
            let mut claimed_ids = Vec::new();
            for (id, attempts, max_attempts) in candidates {
                let attempts = attempts + 1;
                if attempts > max_attempts {
                    tx.execute("UPDATE memory_outbox SET status = 'failed', last_error_code = 'attempts-exhausted', updated_at = ?2 WHERE id = ?1", params![id, now]).map_err(|err| write_failure(&err))?;
                    continue;
                }
                let token = lease_token(&id, attempts, &worker_id, &now);
                let expires = timeutil::format_iso(now_dt + Duration::milliseconds(lease));
                let changed = tx.execute("UPDATE memory_outbox SET status = 'leased', attempts = ?2, lease_owner = ?3, lease_token = ?4, lease_expires_at = ?5, updated_at = ?6 WHERE id = ?1 AND status = 'pending'", params![id, attempts, worker_id, token, expires, now]).map_err(|err| write_failure(&err))?;
                if changed == 1 { claimed_ids.push(id); }
            }
            let mut entries = Vec::new();
            for id in claimed_ids { if let Some((entry, _)) = load_outbox(&tx, &id)? { entries.push(entry); } }
            control.checkpoint()?;
            tx.commit().map_err(|err| write_failure(&err))?;
            Ok(MemoryOutboxResult { ok: true, entry: None, entries: Some(entries), recovered: None, code: None, reason: None })
        }
        MemoryOutboxRequest::Ack { id, worker_id, lease_token: token, receipt } => {
            validate_worker(&worker_id)?;
            let (entry, payload_json) = load_outbox(conn, &id)?.ok_or_else(not_found)?;
            let intent = parse_intent(&payload_json)?;
            let parsed_receipt: PublicationReceipt = serde_json::from_value(receipt.clone()).map_err(|_| invalid("publication receipt is invalid"))?;
            let expected_status = match intent.action { PublicationAction::Upsert => PublicationStatus::Published, PublicationAction::Withdraw => PublicationStatus::Withdrawn };
            if parsed_receipt.publication_id != intent.publication.outbox_id || parsed_receipt.status != expected_status {
                return Err(invalid("publication receipt does not match the recorded intent"));
            }
            if entry.lease_token.as_deref() != Some(token.as_str()) || entry.lease_owner.as_deref() != Some(worker_id.as_str()) {
                return Err(conflict("outbox lease is not held by this worker"));
            }
            match entry.status {
                MemoryOutboxStatus::Delivered => {
                    if entry.receipt.as_ref() == Some(&receipt) {
                        return Ok(MemoryOutboxResult { ok: true, entry: Some(entry), entries: None, recovered: None, code: None, reason: None });
                    }
                    return Err(conflict("outbox entry was delivered with a different receipt"));
                }
                MemoryOutboxStatus::Leased => {
                    conn.execute("UPDATE memory_outbox SET status = 'delivered', receipt_json = ?2, delivered_at = ?3, updated_at = ?3 WHERE id = ?1 AND status = 'leased' AND lease_token = ?4", params![id, receipt.to_string(), now, token]).map_err(|err| write_failure(&err))?;
                    let (updated, _) = load_outbox(conn, &id)?.ok_or_else(not_found)?;
                    Ok(MemoryOutboxResult { ok: true, entry: Some(updated), entries: None, recovered: None, code: None, reason: None })
                }
                _ => Err(invalid_transition("outbox entry lease is no longer active")),
            }
        }
        MemoryOutboxRequest::Fail { id, worker_id, lease_token: token, error_code, error_message, retryable, retry_after_ms } => {
            validate_worker(&worker_id)?;
            let (entry, _) = load_outbox(conn, &id)?.ok_or_else(not_found)?;
            if entry.status == MemoryOutboxStatus::Failed && entry.lease_token.as_deref() == Some(token.as_str()) && entry.lease_owner.as_deref() == Some(worker_id.as_str()) {
                return Ok(MemoryOutboxResult { ok: true, entry: Some(entry), entries: None, recovered: None, code: None, reason: None });
            }
            if entry.status != MemoryOutboxStatus::Leased || entry.lease_token.as_deref() != Some(token.as_str()) || entry.lease_owner.as_deref() != Some(worker_id.as_str()) {
                return Err(conflict("outbox lease is not held by this worker"));
            }
            let safe_code = bounded_text(&error_code, 80);
            let safe_message = error_message.as_deref().map(|value| bounded_text(value, 200));
            if retryable == Some(true) && (entry.attempts as i64) < entry.max_attempts as i64 {
                let available = retry_at(now_dt, backoff_ms(entry.attempts as i64, retry_after_ms, 1_000));
                conn.execute("UPDATE memory_outbox SET status = 'pending', available_at = ?2, lease_owner = NULL, lease_token = NULL, lease_expires_at = NULL, last_error_code = ?3, last_error_message = ?4, updated_at = ?5 WHERE id = ?1", params![id, available, safe_code, safe_message, now]).map_err(|err| write_failure(&err))?;
            } else {
                conn.execute("UPDATE memory_outbox SET status = 'failed', lease_owner = NULL, lease_token = NULL, lease_expires_at = NULL, last_error_code = ?2, last_error_message = ?3, updated_at = ?4 WHERE id = ?1", params![id, safe_code, safe_message, now]).map_err(|err| write_failure(&err))?;
            }
            let (updated, _) = load_outbox(conn, &id)?.ok_or_else(not_found)?;
            Ok(MemoryOutboxResult { ok: true, entry: Some(updated), entries: None, recovered: None, code: None, reason: None })
        }
        MemoryOutboxRequest::Get { id } => {
            let (entry, _) = load_outbox(conn, &id)?.ok_or_else(not_found)?;
            Ok(MemoryOutboxResult { ok: true, entry: Some(entry), entries: None, recovered: None, code: None, reason: None })
        }
        MemoryOutboxRequest::List { statuses, limit } => {
            let limit = limit.unwrap_or(50).clamp(1, 200) as usize;
            let mut statement = conn.prepare(&format!("SELECT {OUTBOX_COLUMNS} FROM memory_outbox ORDER BY created_at DESC, id ASC LIMIT ?1")).map_err(|err| read_failure(&err))?;
            let rows = statement.query_map([(limit * 4) as i64], outbox_from_row).map_err(|err| read_failure(&err))?;
            let mut entries = Vec::new();
            for entry in rows {
                let (entry, _) = entry.map_err(|err| read_failure(&err))?;
                if let Some(filter) = &statuses { if !filter.contains(&entry.status) { continue; } }
                entries.push(entry);
                if entries.len() >= limit { break; }
            }
            Ok(MemoryOutboxResult { ok: true, entry: None, entries: Some(entries), recovered: None, code: None, reason: None })
        }
        MemoryOutboxRequest::Recover => {
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate).map_err(|err| write_failure(&err))?;
            let recovered = recover_outbox(&tx, now_dt, &now)?;
            tx.commit().map_err(|err| write_failure(&err))?;
            Ok(MemoryOutboxResult { ok: true, entry: None, entries: None, recovered: Some(recovered), code: None, reason: None })
        }
    }
}
