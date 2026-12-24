//! Inference cost accounting: record real inference events, aggregate by purpose/outcome and
//! keep the linked eval job's usedTokens in sync. No synthetic rows are ever produced.
use super::{authorize_task, authorize_task_write, db_read, db_write, task_authorized};
use crate::error::error;
use crate::runtime::IdBag;
use crate::scopes::{actor_authorizes_with, scope_kind_str};
use dsh_copilot_contracts::memory::MemorySpaceRole;
use crate::world::scope_from_row;
use dsh_copilot_contracts::core::{CallCtx, ScopeKind, ScopeRef};
use dsh_copilot_contracts::error::{DomainErrorCode, DomainErrorInfo};
use dsh_copilot_contracts::memory_evaluation::*;
use rusqlite::{params, Connection, Row};
use std::collections::BTreeMap;

fn purpose_str(value: InferenceCostPurpose) -> &'static str {
    match value {
        InferenceCostPurpose::Extraction => "extraction", InferenceCostPurpose::Consolidation => "consolidation",
        InferenceCostPurpose::SkillDraft => "skill_draft", InferenceCostPurpose::Evaluation => "evaluation",
        InferenceCostPurpose::Reflection => "reflection", InferenceCostPurpose::DecisionModel => "decision_model",
        InferenceCostPurpose::Embedding => "embedding", InferenceCostPurpose::Rerank => "rerank",
        InferenceCostPurpose::Other => "other",
    }
}
fn parse_purpose(value: &str) -> InferenceCostPurpose {
    match value {
        "extraction" => InferenceCostPurpose::Extraction, "consolidation" => InferenceCostPurpose::Consolidation,
        "skill_draft" => InferenceCostPurpose::SkillDraft, "evaluation" => InferenceCostPurpose::Evaluation,
        "reflection" => InferenceCostPurpose::Reflection, "decision_model" => InferenceCostPurpose::DecisionModel,
        "embedding" => InferenceCostPurpose::Embedding, "rerank" => InferenceCostPurpose::Rerank,
        _ => InferenceCostPurpose::Other,
    }
}
fn outcome_str(value: InferenceCostOutcome) -> &'static str {
    match value {
        InferenceCostOutcome::Success => "success", InferenceCostOutcome::Failure => "failure",
        InferenceCostOutcome::Timeout => "timeout", InferenceCostOutcome::Skipped => "skipped",
        InferenceCostOutcome::Degraded => "degraded",
    }
}
fn parse_outcome(value: &str) -> InferenceCostOutcome {
    match value {
        "failure" => InferenceCostOutcome::Failure, "timeout" => InferenceCostOutcome::Timeout,
        "skipped" => InferenceCostOutcome::Skipped, "degraded" => InferenceCostOutcome::Degraded,
        _ => InferenceCostOutcome::Success,
    }
}

fn cost_from_row(row: &Row<'_>) -> rusqlite::Result<InferenceCostRecord> {
    let purpose: String = row.get("purpose")?;
    let outcome: String = row.get("outcome")?;
    let scope_type: String = row.get("scope_type")?;
    let scope_id: String = row.get("scope_id")?;
    Ok(InferenceCostRecord {
        id: row.get("id")?, purpose: parse_purpose(&purpose), provider: row.get("provider")?, model: row.get("model")?,
        input_tokens: row.get("input_tokens")?, output_tokens: row.get("output_tokens")?, total_tokens: row.get("total_tokens")?,
        latency_ms: row.get("latency_ms")?, outcome: parse_outcome(&outcome), error_code: row.get("error_code")?,
        task_id: row.get("task_id")?, session_id: row.get("session_id")?, turn: row.get("turn")?,
        recall_event_id: row.get("recall_event_id")?, trace_id: row.get("trace_id")?, job_id: row.get("job_id")?,
        scope: scope_from_row(&scope_type, &scope_id), created_at: row.get("created_at")?,
    })
}

fn clean(value: Option<&str>, max: usize) -> Option<String> {
    value.map(str::trim).filter(|value| !value.is_empty() && value.chars().count() <= max).map(str::to_string)
}

pub(crate) fn record_cost(conn: &Connection, input: InferenceCostInput, ctx: &CallCtx, now: &str, ids: &mut IdBag) -> Result<InferenceCostRecord, DomainErrorInfo> {
    let task_id = clean(input.task_id.as_deref(), 256);
    let session_id = clean(input.session_id.as_deref(), 256);
    if let Some(task) = task_id.as_deref() { authorize_task_write(conn, ctx, task)?; }
    let scope = if let Some(task) = task_id.as_deref() {
        ScopeRef { kind: ScopeKind::Task, id: task.to_string() }
    } else if let Some(session) = session_id.as_deref() {
        let scope = ScopeRef { kind: ScopeKind::Session, id: session.to_string() };
        if !actor_authorizes_with(conn, &ctx.actor, &scope, MemorySpaceRole::Writer) {
            return Err(error(DomainErrorCode::Forbidden, "session scope is not authorized"));
        }
        scope
    } else {
        if !ctx.actor.roles.iter().any(|role| role == "owner-console") && !ctx.actor.scopes.iter().any(|candidate| candidate.kind == ScopeKind::User) {
            return Err(error(DomainErrorCode::Forbidden, "inference cost scope is not authorized"));
        }
        ScopeRef { kind: ScopeKind::User, id: "owner".into() }
    };
    let input_tokens = input.input_tokens.filter(|value| *value >= 0);
    let output_tokens = input.output_tokens.filter(|value| *value >= 0);
    let mut total_tokens = input.total_tokens.filter(|value| *value >= 0);
    if total_tokens.is_none() {
        if let (Some(input_value), Some(output_value)) = (input_tokens, output_tokens) { total_tokens = Some(input_value + output_value); }
    }
    let latency_ms = input.latency_ms.filter(|value| value.is_finite() && *value >= 0.0).map(|value| value.round() as i64);
    let id = ids.next()?;
    conn.execute(
        "INSERT INTO inference_costs(id, purpose, model, provider, input_tokens, output_tokens, total_tokens, latency_ms, outcome, error_code, task_id, session_id, turn, recall_event_id, trace_id, job_id, scope_type, scope_id, created_at) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19)",
        params![
            id, purpose_str(input.purpose), clean(input.model.as_deref(), 256), clean(input.provider.as_deref(), 256),
            input_tokens, output_tokens, total_tokens, latency_ms, outcome_str(input.outcome), clean(input.error_code.as_deref(), 128),
            task_id, session_id, input.turn, clean(input.recall_event_id.as_deref(), 256), clean(input.trace_id.as_deref(), 256),
            clean(input.job_id.as_deref(), 256), scope_kind_str(scope.kind), scope.id, now,
        ],
    ).map_err(db_write)?;
    if let (Some(job_id), Some(total)) = (clean(input.job_id.as_deref(), 256), total_tokens) {
        if total > 0 {
            conn.execute("UPDATE eval_jobs SET used_tokens = used_tokens + ?1, updated_at = ?2 WHERE id = ?3", params![total, now, job_id]).map_err(db_write)?;
        }
    }
    conn.query_row("SELECT * FROM inference_costs WHERE id = ?1", [&id], cost_from_row).map_err(db_read)
}

fn visible(conn: &Connection, record: &InferenceCostRecord, ctx: &CallCtx) -> bool {
    if ctx.actor.roles.iter().any(|role| role == "owner-console") { return true; }
    if let Some(task) = record.task_id.as_deref() { return task_authorized(conn, ctx, task); }
    if let Some(session) = record.session_id.as_deref() {
        return actor_authorizes_with(conn, &ctx.actor, &ScopeRef { kind: ScopeKind::Session, id: session.to_string() }, MemorySpaceRole::Reader);
    }
    ctx.actor.scopes.iter().any(|scope| scope.kind == ScopeKind::User)
}

fn matching(conn: &Connection, filter: &InferenceCostFilter, ctx: &CallCtx) -> Result<Vec<InferenceCostRecord>, DomainErrorInfo> {
    if let Some(task) = filter.task_id.as_deref() { authorize_task(conn, ctx, task)?; }
    let mut statement = conn.prepare("SELECT * FROM inference_costs ORDER BY created_at ASC, rowid ASC").map_err(db_read)?;
    let rows = statement.query_map([], cost_from_row).map_err(db_read)?;
    let limit = filter.limit.unwrap_or(1000).clamp(1, 5000) as usize;
    let mut out = Vec::new();
    for row in rows {
        let record = row.map_err(db_read)?;
        if let Some(task) = filter.task_id.as_deref() { if record.task_id.as_deref() != Some(task) { continue; } }
        if let Some(session) = filter.session_id.as_deref() { if record.session_id.as_deref() != Some(session) { continue; } }
        if let Some(purpose) = filter.purpose { if record.purpose != purpose { continue; } }
        if let Some(outcome) = filter.outcome { if record.outcome != outcome { continue; } }
        if let Some(job) = filter.job_id.as_deref() { if record.job_id.as_deref() != Some(job) { continue; } }
        if let Some(trace) = filter.trace_id.as_deref() { if record.trace_id.as_deref() != Some(trace) { continue; } }
        if !visible(conn, &record, ctx) { continue; }
        out.push(record);
        if out.len() >= limit { break; }
    }
    Ok(out)
}

pub(crate) fn list_costs(conn: &Connection, filter: &InferenceCostFilter, ctx: &CallCtx) -> Result<Vec<InferenceCostRecord>, DomainErrorInfo> {
    matching(conn, filter, ctx)
}

fn accumulate(bucket: &mut InferenceCostBucket, record: &InferenceCostRecord) {
    bucket.rows += 1;
    match record.outcome {
        InferenceCostOutcome::Success => bucket.successes += 1,
        InferenceCostOutcome::Failure => bucket.failures += 1,
        InferenceCostOutcome::Timeout => bucket.timeouts += 1,
        InferenceCostOutcome::Skipped => bucket.skipped += 1,
        InferenceCostOutcome::Degraded => bucket.degraded += 1,
    }
    if record.total_tokens.is_none() && record.input_tokens.is_none() && record.output_tokens.is_none() {
        bucket.unknown_token_rows += 1;
    } else {
        bucket.known_token_rows += 1;
        bucket.input_tokens += record.input_tokens.unwrap_or(0).max(0) as u64;
        bucket.output_tokens += record.output_tokens.unwrap_or(0).max(0) as u64;
        bucket.total_tokens += record.total_tokens.unwrap_or(0).max(0) as u64;
    }
}

pub(crate) fn summarize_costs(conn: &Connection, filter: &InferenceCostFilter, ctx: &CallCtx) -> Result<InferenceCostSummary, DomainErrorInfo> {
    let mut effective = filter.clone();
    effective.limit = Some(5000);
    let rows = matching(conn, &effective, ctx)?;
    let mut by_purpose: BTreeMap<String, InferenceCostBucket> = BTreeMap::new();
    let mut by_outcome: BTreeMap<String, InferenceCostBucket> = BTreeMap::new();
    for row in &rows {
        accumulate(by_purpose.entry(purpose_str(row.purpose).to_string()).or_default(), row);
        accumulate(by_outcome.entry(outcome_str(row.outcome).to_string()).or_default(), row);
    }
    let mut total_tokens = 0u64;
    let mut unknown_token_rows = 0u64;
    let mut known_token_rows = 0u64;
    let mut success_rows = 0u64;
    let mut failure_rows = 0u64;
    let mut timeout_rows = 0u64;
    let mut skipped_rows = 0u64;
    let mut degraded_rows = 0u64;
    let mut failed_or_skipped_rows = 0u64;
    for row in &rows {
        if row.total_tokens.is_none() && row.input_tokens.is_none() && row.output_tokens.is_none() { unknown_token_rows += 1; }
        else { known_token_rows += 1; total_tokens += row.total_tokens.unwrap_or(0).max(0) as u64; }
        match row.outcome {
            InferenceCostOutcome::Success => success_rows += 1,
            InferenceCostOutcome::Failure => failure_rows += 1,
            InferenceCostOutcome::Timeout => timeout_rows += 1,
            InferenceCostOutcome::Skipped => skipped_rows += 1,
            InferenceCostOutcome::Degraded => degraded_rows += 1,
        }
        if matches!(row.outcome, InferenceCostOutcome::Failure | InferenceCostOutcome::Timeout | InferenceCostOutcome::Skipped | InferenceCostOutcome::Degraded) {
            failed_or_skipped_rows += 1;
        }
    }
    let sum_by_purpose_rows: u64 = by_purpose.values().map(|bucket| bucket.rows).sum();
    let sum_by_purpose_tokens: u64 = by_purpose.values().map(|bucket| bucket.total_tokens).sum();
    Ok(InferenceCostSummary {
        total_rows: rows.len() as u64, by_purpose, by_outcome, total_tokens,
        unknown_token_rows, unknown_usage_rows: unknown_token_rows, known_token_rows,
        failed_or_skipped_rows, success_rows, failure_rows, timeout_rows, skipped_rows, degraded_rows,
        sum_by_purpose_rows, sum_by_purpose_tokens, mutually_exclusive: true,
    })
}
