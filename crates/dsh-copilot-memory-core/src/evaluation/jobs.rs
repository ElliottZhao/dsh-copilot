//! Durable evaluation job queue: idempotent enqueue, priority/lease claiming, backoff retry,
//! expired-lease recovery and in-Rust execution of persisted turn_evaluation payloads.
//!
//! Lease fencing: claim stores the owning workerId and a per-claim fencing token; complete/fail
//! must present both. A worker whose lease expired and was reclaimed by another worker is rejected
//! with CONFLICT instead of overwriting the new owner's result.
use super::{authorize_task_write, db_read, db_write, evaluate_task, task_authorized, task_writable};
use crate::error::{error, invalid};
use crate::runtime::IdBag;
use crate::safety::hash_text;
use crate::timeutil;
use dsh_copilot_contracts::core::CallCtx;
use dsh_copilot_contracts::error::{DomainErrorCode, DomainErrorInfo};
use dsh_copilot_contracts::memory_evaluation::*;
use rusqlite::{params, Connection, OptionalExtension, Row};
use serde_json::Value;

const DEFAULT_MAX_ATTEMPTS: u32 = 3;
const DEFAULT_BACKOFF_MS: i64 = 30_000;
const MAX_BACKOFF_MS: i64 = 3_600_000;

fn status_str(status: EvalJobStatus) -> &'static str {
    match status {
        EvalJobStatus::Pending => "pending", EvalJobStatus::Leased => "leased", EvalJobStatus::Completed => "completed",
        EvalJobStatus::Failed => "failed", EvalJobStatus::Timeout => "timeout", EvalJobStatus::BudgetSkipped => "budget-skipped",
    }
}
fn parse_status(value: &str) -> EvalJobStatus {
    match value {
        "leased" => EvalJobStatus::Leased, "completed" => EvalJobStatus::Completed, "failed" => EvalJobStatus::Failed,
        "timeout" => EvalJobStatus::Timeout, "budget-skipped" => EvalJobStatus::BudgetSkipped, _ => EvalJobStatus::Pending,
    }
}

/// A fresh fencing token per claim. Re-claims (same worker or another) get a new token because the
/// attempt counter and claim timestamp change; the old token can never match the new lease.
fn lease_token(id: &str, attempts: i64, worker: &str, now: &str) -> String {
    hash_text(&format!("{id}:{attempts}:{worker}:{now}")).chars().take(24).collect()
}

fn job_from_row(row: &Row<'_>) -> rusqlite::Result<EvalJob> {
    let status: String = row.get("status")?;
    let payload_json: String = row.get("payload_json")?;
    Ok(EvalJob {
        id: row.get("id")?, job_key: row.get("job_key")?, kind: row.get("kind")?,
        task_id: row.get("task_id")?, session_id: row.get("session_id")?, turn: row.get("turn")?,
        priority: row.get("priority")?, input_hash: row.get("input_hash")?,
        payload: serde_json::from_str(&payload_json).unwrap_or(Value::Null),
        status: parse_status(&status), attempts: row.get::<_, i64>("attempts")?.max(0) as u32,
        max_attempts: row.get::<_, i64>("max_attempts")?.max(0) as u32,
        next_attempt_at: row.get("next_attempt_at")?, lease_until: row.get("lease_until")?,
        lease_owner: row.get("lease_owner")?, lease_token: row.get("lease_token")?,
        budget_tokens: row.get::<_, Option<i64>>("budget_tokens")?.map(|value| value.max(0) as u64),
        used_tokens: row.get::<_, i64>("used_tokens")?.max(0) as u64,
        estimated_tokens: row.get::<_, Option<i64>>("estimated_tokens")?.map(|value| value.max(0) as u64),
        error_code: row.get("error_code")?, created_at: row.get("created_at")?, updated_at: row.get("updated_at")?,
    })
}

fn load_job(conn: &Connection, id: &str) -> Result<Option<EvalJob>, DomainErrorInfo> {
    conn.query_row("SELECT * FROM eval_jobs WHERE id = ?1", [id], job_from_row).optional().map_err(db_read)
}
fn load_job_by_key(conn: &Connection, key: &str) -> Result<Option<EvalJob>, DomainErrorInfo> {
    conn.query_row("SELECT * FROM eval_jobs WHERE job_key = ?1", [key], job_from_row).optional().map_err(db_read)
}

fn job_visible(conn: &Connection, job: &EvalJob, ctx: &CallCtx) -> bool {
    match job.task_id.as_deref() {
        Some(task) => task_authorized(conn, ctx, task),
        None => ctx.actor.roles.iter().any(|role| role == "owner-console") || ctx.actor.scopes.iter().any(|scope| scope.kind == dsh_copilot_contracts::core::ScopeKind::User),
    }
}
fn job_writable(conn: &Connection, job: &EvalJob, ctx: &CallCtx) -> bool {
    match job.task_id.as_deref() {
        Some(task) => task_writable(conn, ctx, task),
        None => ctx.actor.roles.iter().any(|role| role == "owner-console") || ctx.actor.scopes.iter().any(|scope| scope.kind == dsh_copilot_contracts::core::ScopeKind::User),
    }
}
fn require_job_visible(conn: &Connection, job: &EvalJob, ctx: &CallCtx) -> Result<(), DomainErrorInfo> {
    if job_visible(conn, job, ctx) { Ok(()) } else { Err(error(DomainErrorCode::Forbidden, "eval job is not authorized for this actor")) }
}

pub(crate) fn enqueue_job(conn: &Connection, input: EvalJobInput, ctx: &CallCtx, now: &str, ids: &mut IdBag) -> Result<EvalJob, DomainErrorInfo> {
    let kind = input.kind.trim().to_string();
    if kind.is_empty() || kind.chars().count() > 128 { return Err(invalid("eval job kind is required")); }
    let payload = match input.payload.unwrap_or(Value::Null) {
        Value::Object(map) => Value::Object(map),
        Value::Null => serde_json::json!({}),
        _ => return Err(invalid("eval job payload must be an object")),
    };
    let payload_json = serde_json::to_string(&payload).map_err(|_| invalid("eval job payload is not serializable"))?;
    let payload_hash = super::sha256_hex(&payload_json);
    let job_key = match input.job_key.as_deref().map(str::trim).filter(|key| !key.is_empty()) {
        Some(key) => {
            if key.chars().count() > 256 { return Err(invalid("eval job key is too long")); }
            key.to_string()
        }
        None => format!("{}:{}:{}:{}:{}", kind, input.task_id.as_deref().unwrap_or(""), input.session_id.as_deref().unwrap_or(""), input.turn.unwrap_or(0), &payload_hash[..16]),
    };
    if let Some(task) = input.task_id.as_deref().filter(|task| !task.trim().is_empty()) { authorize_task_write(conn, ctx, task)?; }
    if let Some(existing) = load_job_by_key(conn, &job_key)? {
        // An idempotent replay must never disclose (or silently swallow a new job behind) a job the
        // caller cannot see. Hidden key collisions are a FORBIDDEN conflict, not an idempotent hit.
        if !job_visible(conn, &existing, ctx) {
            return Err(error(DomainErrorCode::Forbidden, "eval job key is not available for this actor"));
        }
        return Ok(existing);
    }
    let id = ids.next()?;
    let max_attempts = input.max_attempts.unwrap_or(DEFAULT_MAX_ATTEMPTS).clamp(1, 10);
    let priority = input.priority.unwrap_or(0).clamp(-1_000_000, 1_000_000);
    let budget_tokens = input.budget_tokens.map(|value| value as i64);
    let estimated_tokens = payload.get("estimatedTokens").and_then(Value::as_i64).map(|value| value.max(0));
    let next_attempt_at = match input.next_attempt_at.as_deref().map(str::trim).filter(|value| !value.is_empty()) {
        Some(value) => Some(timeutil::canonical_iso(value).ok_or_else(|| invalid("nextAttemptAt must be an ISO timestamp"))?),
        None => None,
    };
    conn.execute(
        "INSERT INTO eval_jobs(id, job_key, kind, task_id, session_id, turn, priority, input_hash, payload_json, status, attempts, max_attempts, next_attempt_at, lease_until, lease_owner, lease_token, budget_tokens, used_tokens, estimated_tokens, error_code, created_at, updated_at) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,'pending',0,?10,?11,NULL,NULL,NULL,?12,0,?13,NULL,?14,?14)",
        params![
            id, job_key, kind, input.task_id, input.session_id, input.turn, priority, payload_hash, payload_json,
            max_attempts as i64, next_attempt_at, budget_tokens, estimated_tokens, now,
        ],
    ).map_err(db_write)?;
    load_job(conn, &id)?.ok_or_else(|| error(DomainErrorCode::Internal, "eval job was not persisted"))
}

pub(crate) fn get_job(conn: &Connection, id_or_key: &str, ctx: &CallCtx) -> Result<EvalJob, DomainErrorInfo> {
    if id_or_key.trim().is_empty() { return Err(error(DomainErrorCode::MemoryNotFound, "eval job is unavailable")); }
    let job = match load_job_by_key(conn, id_or_key)? { Some(job) => Some(job), None => load_job(conn, id_or_key)? }
        .ok_or_else(|| error(DomainErrorCode::MemoryNotFound, "eval job is unavailable"))?;
    if !job_visible(conn, &job, ctx) { return Err(error(DomainErrorCode::MemoryNotFound, "eval job is unavailable")); }
    Ok(job)
}

pub(crate) fn list_jobs(conn: &Connection, filter: &EvalJobFilter, ctx: &CallCtx) -> Result<Vec<EvalJob>, DomainErrorInfo> {
    if let Some(task) = filter.task_id.as_deref() { super::authorize_task(conn, ctx, task)?; }
    let mut statement = conn.prepare("SELECT * FROM eval_jobs ORDER BY created_at ASC, rowid ASC").map_err(db_read)?;
    let rows = statement.query_map([], job_from_row).map_err(db_read)?;
    let limit = filter.limit.unwrap_or(200).clamp(1, 1000) as usize;
    let mut out = Vec::new();
    for row in rows {
        let job = row.map_err(db_read)?;
        if let Some(task) = filter.task_id.as_deref() { if job.task_id.as_deref() != Some(task) { continue; } }
        if let Some(session) = filter.session_id.as_deref() { if job.session_id.as_deref() != Some(session) { continue; } }
        if let Some(kind) = filter.kind.as_deref() { if job.kind != kind { continue; } }
        if let Some(statuses) = filter.status.as_ref() { if !statuses.contains(&job.status) { continue; } }
        if !job_visible(conn, &job, ctx) { continue; }
        out.push(job);
        if out.len() >= limit { break; }
    }
    Ok(out)
}

fn now_datetime(now: &str) -> Result<chrono::DateTime<chrono::Utc>, DomainErrorInfo> {
    timeutil::parse_iso(now).ok_or_else(|| error(DomainErrorCode::Internal, "evaluation clock is invalid"))
}

pub(crate) fn claim_job(conn: &Connection, worker_id: &str, lease_ms: Option<u32>, kind: Option<&str>, ctx: &CallCtx, now: &str) -> Result<Option<EvalJob>, DomainErrorInfo> {
    let worker = worker_id.trim();
    if worker.is_empty() || worker.chars().count() > 128 { return Err(invalid("workerId is required")); }
    let lease = lease_ms.unwrap_or(60_000).clamp(1_000, 3_600_000) as i64;
    let lease_until = timeutil::format_iso(now_datetime(now)? + chrono::Duration::milliseconds(lease));
    let mut statement = conn.prepare(
        "SELECT * FROM eval_jobs WHERE status IN ('pending','leased','timeout') AND (next_attempt_at IS NULL OR next_attempt_at <= ?1) AND (lease_until IS NULL OR lease_until <= ?1) AND (?2 IS NULL OR kind = ?2) ORDER BY priority DESC, created_at ASC, rowid ASC"
    ).map_err(db_read)?;
    let candidates: Vec<EvalJob> = statement.query_map(params![now, kind], job_from_row).map_err(db_read)?.collect::<rusqlite::Result<Vec<_>>>().map_err(db_read)?;
    for row in candidates {
        // A team reader may see the job but only a writer (or owner) may claim it.
        if !job_writable(conn, &row, ctx) { continue; }
        if row.attempts >= row.max_attempts {
            let changed = conn.execute("UPDATE eval_jobs SET status = 'failed', lease_until = NULL, lease_owner = NULL, lease_token = NULL, next_attempt_at = NULL, error_code = COALESCE(error_code, 'EVAL_ATTEMPTS_EXHAUSTED'), updated_at = ?1 WHERE id = ?2 AND status IN ('pending','leased','timeout') AND (lease_until IS NULL OR lease_until <= ?1)", params![now, row.id]).map_err(db_write)?;
            if changed == 1 { continue; }
            continue;
        }
        let attempts = row.attempts as i64 + 1;
        let token = lease_token(&row.id, attempts, worker, now);
        let changed = conn.execute(
            "UPDATE eval_jobs SET status = 'leased', attempts = attempts + 1, lease_until = ?1, lease_owner = ?4, lease_token = ?5, next_attempt_at = NULL, updated_at = ?2 WHERE id = ?3 AND status IN ('pending','leased','timeout') AND (lease_until IS NULL OR lease_until <= ?2)",
            params![lease_until, now, row.id, worker, token],
        ).map_err(db_write)?;
        if changed == 1 { return load_job(conn, &row.id); }
    }
    Ok(None)
}

/// A lease is held only when both the workerId and the fencing token from claim still match.
fn holds_lease(job: &EvalJob, worker_id: &str, lease_token: &str) -> bool {
    job.lease_owner.as_deref() == Some(worker_id) && job.lease_token.as_deref() == Some(lease_token)
}

fn require_lease_token(lease_token: &str) -> Result<&str, DomainErrorInfo> {
    let token = lease_token.trim();
    if token.is_empty() || token.chars().count() > 256 { return Err(invalid("leaseToken is required")); }
    Ok(token)
}

pub(crate) fn complete_job(conn: &Connection, id: &str, worker_id: &str, lease_token: &str, result: Option<Value>, ctx: &CallCtx, now: &str) -> Result<EvalJob, DomainErrorInfo> {
    let worker = worker_id.trim();
    if worker.is_empty() { return Err(invalid("workerId is required")); }
    let token = require_lease_token(lease_token)?;
    let job = load_job(conn, id)?.ok_or_else(|| error(DomainErrorCode::MemoryNotFound, "eval job is unavailable"))?;
    require_job_visible(conn, &job, ctx)?;
    if !holds_lease(&job, worker, token) {
        return Err(error(DomainErrorCode::Conflict, "eval job lease is not held by this worker"));
    }
    if job.status == EvalJobStatus::Completed { return Ok(job); }
    if job.status != EvalJobStatus::Leased { return Err(error(DomainErrorCode::MemoryInvalidTransition, "only a leased eval job can be completed")); }
    let _ = result;
    let changed = conn.execute("UPDATE eval_jobs SET status = 'completed', lease_until = NULL, next_attempt_at = NULL, error_code = NULL, updated_at = ?1 WHERE id = ?2 AND status = 'leased' AND lease_owner = ?3 AND lease_token = ?4", params![now, id, worker, token]).map_err(db_write)?;
    if changed != 1 { return Err(error(DomainErrorCode::Conflict, "eval job lease is not held by this worker")); }
    load_job(conn, id)?.ok_or_else(|| error(DomainErrorCode::Internal, "eval job is missing"))
}

pub(crate) fn fail_job(conn: &Connection, id: &str, worker_id: &str, lease_token: &str, error_code: &str, retryable: Option<bool>, retry_after_ms: Option<u64>, ctx: &CallCtx, now: &str) -> Result<EvalJob, DomainErrorInfo> {
    let worker = worker_id.trim();
    if worker.is_empty() { return Err(invalid("workerId is required")); }
    let token = require_lease_token(lease_token)?;
    let code = error_code.trim();
    if code.is_empty() || code.chars().count() > 80 { return Err(invalid("errorCode must be a non-empty bounded string")); }
    let job = load_job(conn, id)?.ok_or_else(|| error(DomainErrorCode::MemoryNotFound, "eval job is unavailable"))?;
    require_job_visible(conn, &job, ctx)?;
    if !holds_lease(&job, worker, token) {
        return Err(error(DomainErrorCode::Conflict, "eval job lease is not held by this worker"));
    }
    if job.status == EvalJobStatus::Failed { return Ok(job); }
    if job.status != EvalJobStatus::Leased { return Err(error(DomainErrorCode::MemoryInvalidTransition, "only a leased eval job can fail")); }
    let retry = retryable.unwrap_or(true) && job.attempts < job.max_attempts;
    let changed = if retry {
        let delay = retry_after_ms.map(|value| value.min(MAX_BACKOFF_MS as u64) as i64).unwrap_or_else(|| {
            let exponent = job.attempts.saturating_sub(1).min(20) as u32;
            (DEFAULT_BACKOFF_MS.saturating_mul(1_i64 << exponent)).min(MAX_BACKOFF_MS)
        });
        let next_attempt_at = timeutil::format_iso(now_datetime(now)? + chrono::Duration::milliseconds(delay.max(0)));
        conn.execute("UPDATE eval_jobs SET status = 'pending', lease_until = NULL, lease_owner = NULL, lease_token = NULL, next_attempt_at = ?1, error_code = ?2, updated_at = ?3 WHERE id = ?4 AND status = 'leased' AND lease_owner = ?5 AND lease_token = ?6", params![next_attempt_at, code, now, id, worker, token]).map_err(db_write)?
    } else {
        conn.execute("UPDATE eval_jobs SET status = 'failed', lease_until = NULL, next_attempt_at = NULL, error_code = ?1, updated_at = ?2 WHERE id = ?3 AND status = 'leased' AND lease_owner = ?4 AND lease_token = ?5", params![code, now, id, worker, token]).map_err(db_write)?
    };
    if changed != 1 { return Err(error(DomainErrorCode::Conflict, "eval job lease is not held by this worker")); }
    load_job(conn, id)?.ok_or_else(|| error(DomainErrorCode::Internal, "eval job is missing"))
}

pub(crate) fn recover_jobs(conn: &Connection, ctx: &CallCtx, now: &str) -> Result<u32, DomainErrorInfo> {
    let mut statement = conn.prepare("SELECT * FROM eval_jobs WHERE status = 'leased' AND lease_until IS NOT NULL AND lease_until <= ?1").map_err(db_read)?;
    let rows: Vec<EvalJob> = statement.query_map([now], job_from_row).map_err(db_read)?.collect::<rusqlite::Result<Vec<_>>>().map_err(db_read)?;
    let mut recovered = 0u32;
    for job in rows {
        if !job_visible(conn, &job, ctx) { continue; }
        let changed = if job.attempts >= job.max_attempts {
            conn.execute("UPDATE eval_jobs SET status = 'failed', lease_until = NULL, lease_owner = NULL, lease_token = NULL, next_attempt_at = NULL, error_code = COALESCE(error_code, 'EVAL_ATTEMPTS_EXHAUSTED'), updated_at = ?1 WHERE id = ?2 AND status = 'leased' AND (lease_until IS NULL OR lease_until <= ?1)", params![now, job.id]).map_err(db_write)?
        } else {
            conn.execute("UPDATE eval_jobs SET status = 'pending', lease_until = NULL, lease_owner = NULL, lease_token = NULL, next_attempt_at = ?1, updated_at = ?1 WHERE id = ?2 AND status = 'leased' AND (lease_until IS NULL OR lease_until <= ?1)", params![now, job.id]).map_err(db_write)?
        };
        recovered += changed as u32;
    }
    Ok(recovered)
}

fn error_code_of(info: &DomainErrorInfo) -> String {
    serde_json::to_value(info.code).ok().and_then(|value| value.as_str().map(str::to_string)).unwrap_or_else(|| "EVAL_FAILED".into())
}

/// Finish a job owned by the in-process runner. Every transition is fenced by owner + token.
fn settle_leased(conn: &Connection, job: &EvalJob, worker: &str, now: &str, set_clause: &str, params_before: &[&dyn rusqlite::ToSql]) -> Result<usize, DomainErrorInfo> {
    let token = job.lease_token.as_deref().unwrap_or("");
    let sql = format!("UPDATE eval_jobs SET {set_clause}, updated_at = ?1 WHERE id = ?2 AND status = 'leased' AND lease_owner = ?3 AND lease_token = ?4");
    let mut all: Vec<&dyn rusqlite::ToSql> = Vec::with_capacity(params_before.len() + 4);
    all.push(&now);
    all.push(&job.id);
    all.push(&worker);
    all.push(&token);
    all.extend_from_slice(params_before);
    conn.execute(&sql, rusqlite::params_from_iter(all)).map_err(db_write)
}

pub(crate) fn run_jobs(
    conn: &Connection, worker_id: &str, max_jobs: Option<u32>, lease_ms: Option<u32>, kind: Option<&str>,
    ctx: &CallCtx, now: &str, ids: &mut IdBag,
    job_observations: &std::collections::BTreeMap<String, Vec<CriterionObservation>>,
) -> Result<EvalJobRunReport, DomainErrorInfo> {
    let mut report = EvalJobRunReport { processed: 0, completed: 0, failed: 0, timeout: 0, budget_skipped: 0, retried: 0, skipped: 0, jobs: Vec::new() };
    let max = max_jobs.unwrap_or(50).clamp(1, 1000);
    let worker = worker_id.trim();
    for _ in 0..max {
        let Some(job) = claim_job(conn, worker_id, lease_ms, kind, ctx, now)? else { break; };
        report.processed += 1;
        let lease_conflict = || error(DomainErrorCode::Conflict, "eval job lease is no longer held by this worker");
        let budget_exhausted = job.budget_tokens.is_some_and(|budget| budget == 0 || job.used_tokens >= budget || job.estimated_tokens.is_some_and(|estimated| job.used_tokens.saturating_add(estimated) > budget));
        if budget_exhausted {
            let updated = settle_leased(conn, &job, worker, now, "status = 'budget-skipped', lease_until = NULL, next_attempt_at = NULL, error_code = 'EVAL_BUDGET_EXHAUSTED'", &[])?;
            if updated != 1 { return Err(lease_conflict()); }
            let updated = load_job(conn, &job.id)?.ok_or_else(|| error(DomainErrorCode::Internal, "eval job is missing"))?;
            report.budget_skipped += 1;
            report.jobs.push(updated);
            continue;
        }
        if job.kind != "turn_evaluation" {
            let updated = settle_leased(conn, &job, worker, now, "status = 'failed', lease_until = NULL, next_attempt_at = NULL, error_code = 'EVAL_JOB_KIND_UNSUPPORTED'", &[])?;
            if updated != 1 { return Err(lease_conflict()); }
            let updated = load_job(conn, &job.id)?.ok_or_else(|| error(DomainErrorCode::Internal, "eval job is missing"))?;
            report.failed += 1;
            report.jobs.push(updated);
            continue;
        }
        let parsed = serde_json::from_value::<EvaluateTaskInput>(job.payload.clone());
        let input = match parsed {
            Ok(mut input) => {
                if input.task_id.trim().is_empty() {
                    input.task_id = job.task_id.clone().unwrap_or_else(|| match (job.session_id.as_deref(), job.turn) {
                        (Some(session), Some(turn)) => format!("{session}:turn:{turn}"),
                        _ => String::new(),
                    });
                }
                if input.session_id.is_none() { input.session_id = job.session_id.clone(); }
                if input.turn.is_none() { input.turn = job.turn; }
                if input.task_id.trim().is_empty() {
                    let updated = settle_leased(conn, &job, worker, now, "status = 'failed', lease_until = NULL, next_attempt_at = NULL, error_code = 'EVAL_JOB_PAYLOAD_INVALID'", &[])?;
                    if updated != 1 { return Err(lease_conflict()); }
                    let updated = load_job(conn, &job.id)?.ok_or_else(|| error(DomainErrorCode::Internal, "eval job is missing"))?;
                    report.failed += 1;
                    report.jobs.push(updated);
                    continue;
                }
                input
            }
            Err(_) => {
                let updated = settle_leased(conn, &job, worker, now, "status = 'failed', lease_until = NULL, next_attempt_at = NULL, error_code = 'EVAL_JOB_PAYLOAD_INVALID'", &[])?;
                if updated != 1 { return Err(lease_conflict()); }
                let updated = load_job(conn, &job.id)?.ok_or_else(|| error(DomainErrorCode::Internal, "eval job is missing"))?;
                report.failed += 1;
                report.jobs.push(updated);
                continue;
            }
        };
        // Host evaluator-model observations (when the explicit MemoryModels.evaluateCriteria port
        // is configured) precomputed for this job id replace the locally observed criteria.
        let mut input = input;
        if let Some(observations) = job_observations.get(&job.id) {
            if !observations.is_empty() { input.observations = observations.clone(); }
        }
        // The evaluation itself runs in the same writer command; if it fails halfway the caller's
        // transaction rolls the evaluation rows back while the job transition below is applied only
        // on success (see execute_evaluation's per-command transaction).
        match evaluate_task(conn, input, ctx, now, ids) {
            Ok(result) => {
                let _ = result;
                let updated = settle_leased(conn, &job, worker, now, "status = 'completed', lease_until = NULL, next_attempt_at = NULL, error_code = NULL", &[])?;
                if updated != 1 { return Err(lease_conflict()); }
                let updated = load_job(conn, &job.id)?.ok_or_else(|| error(DomainErrorCode::Internal, "eval job is missing"))?;
                report.completed += 1;
                report.jobs.push(updated);
            }
            Err(failure) => {
                let code = error_code_of(&failure);
                let retry = job.attempts < job.max_attempts;
                let changed = if retry {
                    let exponent = job.attempts.saturating_sub(1).min(20) as u32;
                    let delay = (DEFAULT_BACKOFF_MS.saturating_mul(1_i64 << exponent)).min(MAX_BACKOFF_MS);
                    let next_attempt_at = timeutil::format_iso(now_datetime(now)? + chrono::Duration::milliseconds(delay));
                    settle_leased(conn, &job, worker, now, "status = 'pending', lease_until = NULL, lease_owner = NULL, lease_token = NULL, next_attempt_at = ?5, error_code = ?6", &[&next_attempt_at, &code])?
                } else if failure.code == DomainErrorCode::DeadlineExceeded {
                    settle_leased(conn, &job, worker, now, "status = 'timeout', lease_until = NULL, next_attempt_at = NULL, error_code = ?5", &[&code])?
                } else {
                    settle_leased(conn, &job, worker, now, "status = 'failed', lease_until = NULL, next_attempt_at = NULL, error_code = ?5", &[&code])?
                };
                if changed != 1 { return Err(lease_conflict()); }
                if retry { report.retried += 1; }
                else if failure.code == DomainErrorCode::DeadlineExceeded { report.timeout += 1; }
                else { report.failed += 1; }
                let updated = load_job(conn, &job.id)?.ok_or_else(|| error(DomainErrorCode::Internal, "eval job is missing"))?;
                report.jobs.push(updated);
            }
        }
    }
    Ok(report)
}

/// Pending turn_evaluation jobs whose payload resolves to a goal, with the evaluator-model
/// request per job. Read-only: no job is leased here; the engine awaits the host model for these
/// requests and then runs the normal claim/evaluate/complete loop with per-job observations.
pub(crate) fn pending_job_model_requests(
    conn: &Connection, kind: Option<&str>, max_jobs: Option<u32>, ctx: &CallCtx, now: &str,
) -> Result<Vec<(String, EvaluatorModelRequest)>, DomainErrorInfo> {
    let max = max_jobs.unwrap_or(50).clamp(1, 1000) as i64;
    let mut statement = conn.prepare(
        "SELECT * FROM eval_jobs WHERE status IN ('pending','leased','timeout') AND (next_attempt_at IS NULL OR next_attempt_at <= ?1) AND (lease_until IS NULL OR lease_until <= ?1) AND (?2 IS NULL OR kind = ?2) ORDER BY priority DESC, created_at ASC, rowid ASC LIMIT ?3"
    ).map_err(db_read)?;
    let candidates: Vec<EvalJob> = statement.query_map(params![now, kind, max], job_from_row).map_err(db_read)?.collect::<rusqlite::Result<Vec<_>>>().map_err(db_read)?;
    let mut out = Vec::new();
    for job in candidates {
        if job.kind != "turn_evaluation" { continue; }
        let Ok(mut input) = serde_json::from_value::<EvaluateTaskInput>(job.payload.clone()) else { continue; };
        if input.task_id.trim().is_empty() {
            input.task_id = job.task_id.clone().unwrap_or_else(|| match (job.session_id.as_deref(), job.turn) {
                (Some(session), Some(turn)) => format!("{session}:turn:{turn}"), _ => String::new(),
            });
        }
        if input.task_id.trim().is_empty() { continue; }
        if let Ok(Some(request)) = super::prepare_evaluator_model_request(conn, &input.task_id, input.goal_spec_id.as_deref(), input.observations.clone(), ctx) {
            out.push((job.id.clone(), request));
        }
    }
    Ok(out)
}

