//! Rust-owned evaluation domain: goal specs, interval progress states, task evaluation,
//! durable eval jobs, inference cost accounting and strategy assessments.
pub(crate) mod costs;
pub(crate) mod jobs;
pub(crate) mod math;
pub(crate) mod strategy;

use crate::error::{self, error, invalid};
use crate::runtime::IdBag;
use crate::scopes::{actor_authorizes_with, actor_can_read, actor_can_write, scope_kind_str, validate_scope};
use dsh_copilot_contracts::memory::MemorySpaceRole;
use crate::timeutil;
use crate::world::scope_from_row;
use chrono::Utc;
use dsh_copilot_contracts::core::{CallCtx, PrincipalKind, ScopeKind, ScopeRef};
use dsh_copilot_contracts::error::{DomainErrorCode, DomainErrorInfo};
use dsh_copilot_contracts::memory_evaluation::*;
use rusqlite::{params, Connection, Row};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

pub(crate) fn db_read(err: rusqlite::Error) -> DomainErrorInfo {
    error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "evaluation ledger read failed")
}
pub(crate) fn db_write(err: rusqlite::Error) -> DomainErrorInfo {
    error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "evaluation ledger write failed")
}

pub(crate) fn sha256_hex(text: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(text.as_bytes());
    format!("{:x}", hasher.finalize())
}

pub(crate) fn outcome_class_str(value: TaskOutcomeClass) -> &'static str {
    match value {
        TaskOutcomeClass::VerifiedSuccess => "verified_success",
        TaskOutcomeClass::CompletedUnverified => "completed_unverified",
        TaskOutcomeClass::Failed => "failed",
        TaskOutcomeClass::Cancelled => "cancelled",
        TaskOutcomeClass::Corrected => "corrected",
        TaskOutcomeClass::Timeout => "timeout",
    }
}
pub(crate) fn parse_outcome_class(value: &str) -> TaskOutcomeClass {
    match value {
        "verified_success" => TaskOutcomeClass::VerifiedSuccess,
        "failed" => TaskOutcomeClass::Failed,
        "cancelled" => TaskOutcomeClass::Cancelled,
        "corrected" => TaskOutcomeClass::Corrected,
        "timeout" => TaskOutcomeClass::Timeout,
        _ => TaskOutcomeClass::CompletedUnverified,
    }
}
fn goal_authority_str(value: GoalAuthority) -> &'static str {
    match value { GoalAuthority::UserExplicit => "user_explicit", GoalAuthority::VerifierDerived => "verifier_derived", GoalAuthority::Inferred => "inferred" }
}
fn parse_goal_authority(value: &str) -> GoalAuthority {
    match value { "user_explicit" => GoalAuthority::UserExplicit, "verifier_derived" => GoalAuthority::VerifierDerived, _ => GoalAuthority::Inferred }
}
fn goal_status_str(value: GoalSpecStatus) -> &'static str {
    match value { GoalSpecStatus::Proposed => "proposed", GoalSpecStatus::Active => "active", GoalSpecStatus::Replaced => "replaced" }
}
fn parse_goal_status(value: &str) -> GoalSpecStatus {
    match value { "proposed" => GoalSpecStatus::Proposed, "replaced" => GoalSpecStatus::Replaced, _ => GoalSpecStatus::Active }
}
fn progress_kind_str(value: ProgressKind) -> &'static str {
    match value { ProgressKind::Initial => "initial", ProgressKind::AfterStep => "after_step", ProgressKind::Terminal => "terminal" }
}
fn parse_progress_kind(value: &str) -> ProgressKind {
    match value { "initial" => ProgressKind::Initial, "terminal" => ProgressKind::Terminal, _ => ProgressKind::AfterStep }
}
fn progress_status_str(value: ProgressStatus) -> &'static str {
    match value { ProgressStatus::Known => "known", ProgressStatus::Partial => "partial", ProgressStatus::Unknown => "unknown" }
}
fn parse_progress_status(value: &str) -> ProgressStatus {
    match value { "known" => ProgressStatus::Known, "partial" => ProgressStatus::Partial, _ => ProgressStatus::Unknown }
}
fn trajectory_status_str(value: TrajectoryStatus) -> &'static str {
    match value { TrajectoryStatus::Complete => "complete", TrajectoryStatus::Partial => "partial", TrajectoryStatus::Unknown => "unknown" }
}
fn parse_trajectory_status(value: &str) -> TrajectoryStatus {
    match value { "complete" => TrajectoryStatus::Complete, "partial" => TrajectoryStatus::Partial, _ => TrajectoryStatus::Unknown }
}
fn run_status_str(value: EvaluationRunStatus) -> &'static str {
    match value {
        EvaluationRunStatus::Scheduled => "scheduled", EvaluationRunStatus::Attempted => "attempted",
        EvaluationRunStatus::Completed => "completed", EvaluationRunStatus::Failed => "failed",
        EvaluationRunStatus::Timeout => "timeout", EvaluationRunStatus::Excluded => "excluded",
        EvaluationRunStatus::BudgetSkipped => "budget-skipped", EvaluationRunStatus::Skipped => "skipped",
        EvaluationRunStatus::Degraded => "degraded",
    }
}
fn parse_run_status(value: &str) -> EvaluationRunStatus {
    match value {
        "scheduled" => EvaluationRunStatus::Scheduled, "attempted" => EvaluationRunStatus::Attempted,
        "failed" => EvaluationRunStatus::Failed, "timeout" => EvaluationRunStatus::Timeout,
        "excluded" => EvaluationRunStatus::Excluded, "budget-skipped" => EvaluationRunStatus::BudgetSkipped,
        "skipped" => EvaluationRunStatus::Skipped, "degraded" => EvaluationRunStatus::Degraded,
        _ => EvaluationRunStatus::Completed,
    }
}
fn severity_str(value: CriterionSeverity) -> &'static str {
    match value { CriterionSeverity::Minor => "minor", CriterionSeverity::Required => "required", CriterionSeverity::Safety => "safety" }
}

/// Task identities of the form "<sessionId>:turn:<n>" are authorized by the actor's session scope;
/// explicit task scopes are also accepted. Owner-console (host admin) may address every task.
/// Team scopes are resolved through the live persisted MemorySpace membership at the required
/// role (reader for reads, writer for writes), never through Actor.scopes.
fn task_authorized_with(conn: &Connection, ctx: &CallCtx, task_id: &str, minimum: MemorySpaceRole) -> bool {
    if ctx.actor.roles.iter().any(|role| role == "owner-console") { return true; }
    if actor_authorizes_with(conn, &ctx.actor, &ScopeRef { kind: ScopeKind::Task, id: task_id.to_string() }, minimum) { return true; }
    if let Some((session_id, turn)) = task_id.rsplit_once(":turn:") {
        if !session_id.is_empty() && turn.parse::<i64>().is_ok()
            && actor_authorizes_with(conn, &ctx.actor, &ScopeRef { kind: ScopeKind::Session, id: session_id.to_string() }, minimum) {
            return true;
        }
    }
    false
}
pub(crate) fn task_authorized(conn: &Connection, ctx: &CallCtx, task_id: &str) -> bool {
    task_authorized_with(conn, ctx, task_id, MemorySpaceRole::Reader)
}
pub(crate) fn task_writable(conn: &Connection, ctx: &CallCtx, task_id: &str) -> bool {
    task_authorized_with(conn, ctx, task_id, MemorySpaceRole::Writer)
}
pub(crate) fn authorize_task(conn: &Connection, ctx: &CallCtx, task_id: &str) -> Result<(), DomainErrorInfo> {
    if task_authorized(conn, ctx, task_id) { Ok(()) } else { Err(error(DomainErrorCode::Forbidden, "task is not authorized for this actor")) }
}
pub(crate) fn authorize_task_write(conn: &Connection, ctx: &CallCtx, task_id: &str) -> Result<(), DomainErrorInfo> {
    if task_writable(conn, ctx, task_id) { Ok(()) } else { Err(error(DomainErrorCode::Forbidden, "task is not authorized for this actor")) }
}

fn bounded_text(value: &str, field: &str, max: usize) -> Result<String, DomainErrorInfo> {
    let trimmed = value.trim();
    if trimmed.is_empty() || trimmed.chars().count() > max { return Err(invalid(&format!("{field} must be a non-empty bounded string"))); }
    Ok(trimmed.to_string())
}
fn optional_bounded(value: Option<&str>, field: &str, max: usize) -> Result<Option<String>, DomainErrorInfo> {
    match value {
        None => Ok(None),
        Some(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() { return Ok(None); }
            if trimmed.chars().count() > max { return Err(invalid(&format!("{field} is too long"))); }
            Ok(Some(trimmed.to_string()))
        }
    }
}

fn goal_from_row(row: &Row<'_>) -> rusqlite::Result<GoalSpec> {
    let criteria_json: String = row.get("criteria_json")?;
    let constraints_json: String = row.get("constraints_json")?;
    let source_refs_json: String = row.get("source_refs_json")?;
    let inferred_fields_json: String = row.get("inferred_fields_json")?;
    let plan_json: String = row.get("plan_json")?;
    let authority: String = row.get("goal_authority")?;
    let status: String = row.get("status")?;
    let scope_type: String = row.get("scope_type")?;
    let scope_id: String = row.get("scope_id")?;
    let inferred: i64 = row.get("inferred")?;
    let inferred_fields: Vec<String> = serde_json::from_str(&inferred_fields_json).unwrap_or_default();
    let goal_authority = parse_goal_authority(&authority);
    let hard_gate_eligible = matches!(goal_authority, GoalAuthority::UserExplicit | GoalAuthority::VerifierDerived) && inferred == 0 && inferred_fields.is_empty();
    Ok(GoalSpec {
        id: row.get("id")?, task_id: row.get("task_id")?, task_tree_id: row.get("task_tree_id")?,
        scope: scope_from_row(&scope_type, &scope_id), version: row.get::<_, i64>("version")?.max(0) as u32,
        statement: row.get("statement")?,
        criteria: serde_json::from_str(&criteria_json).unwrap_or_default(),
        constraints: serde_json::from_str(&constraints_json).unwrap_or_default(),
        source_refs: serde_json::from_str(&source_refs_json).unwrap_or_default(),
        goal_authority, inferred: inferred != 0, inferred_fields,
        status: parse_goal_status(&status), checker_version: row.get("checker_version")?,
        plan: serde_json::from_str(&plan_json).unwrap_or_default(),
        supersedes_id: row.get("supersedes_id")?, effective_from_seq: row.get("effective_from_seq")?,
        hard_gate_eligible, created_at: row.get("created_at")?,
    })
}

fn load_goal(conn: &Connection, id: &str) -> Result<Option<GoalSpec>, DomainErrorInfo> {
    conn.query_row("SELECT * FROM goal_specs WHERE id = ?1", [id], goal_from_row).optional().map_err(db_read)
}
use rusqlite::OptionalExtension;

fn load_goal_checked(conn: &Connection, id: &str, ctx: &CallCtx) -> Result<GoalSpec, DomainErrorInfo> {
    let goal = load_goal(conn, id)?.ok_or_else(|| error(DomainErrorCode::MemoryNotFound, "goal spec is unavailable"))?;
    if !task_authorized(conn, ctx, &goal.task_id) && !actor_can_read(conn, &ctx.actor, &goal.scope) {
        return Err(error(DomainErrorCode::MemoryNotFound, "goal spec is unavailable"));
    }
    Ok(goal)
}

fn active_goal_for_task(conn: &Connection, task_id: &str) -> Result<Option<GoalSpec>, DomainErrorInfo> {
    let mut statement = conn.prepare("SELECT * FROM goal_specs WHERE task_id = ?1 AND status = 'active' ORDER BY version DESC, rowid DESC LIMIT 1").map_err(db_read)?;
    let mut rows = statement.query([task_id]).map_err(db_read)?;
    match rows.next().map_err(db_read)? {
        Some(row) => Ok(Some(goal_from_row(row).map_err(db_read)?)),
        None => Ok(None),
    }
}

fn list_goal_rows(conn: &Connection, task_id: Option<&str>) -> Result<Vec<GoalSpec>, DomainErrorInfo> {
    let mut out = Vec::new();
    match task_id {
        Some(task) => {
            let mut statement = conn.prepare("SELECT * FROM goal_specs WHERE task_id = ?1 ORDER BY created_at ASC, rowid ASC").map_err(db_read)?;
            let rows = statement.query_map([task], goal_from_row).map_err(db_read)?;
            for row in rows { out.push(row.map_err(db_read)?); }
        }
        None => {
            let mut statement = conn.prepare("SELECT * FROM goal_specs ORDER BY created_at ASC, rowid ASC").map_err(db_read)?;
            let rows = statement.query_map([], goal_from_row).map_err(db_read)?;
            for row in rows { out.push(row.map_err(db_read)?); }
        }
    }
    Ok(out)
}

fn normalize_criteria(mut criteria: Vec<GoalCriterion>) -> Result<Vec<GoalCriterion>, DomainErrorInfo> {
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::with_capacity(criteria.len());
    for criterion in criteria.drain(..) {
        let id = criterion.id.trim().to_string();
        let check = criterion.check.trim().to_string();
        if id.is_empty() || check.is_empty() { return Err(invalid("goal criterion requires non-empty id and check")); }
        if !seen.insert(id.clone()) { return Err(invalid("goal criterion ids must be unique")); }
        if !criterion.weight.is_finite() || criterion.weight < 0.0 { return Err(invalid("goal criterion weight must be a finite non-negative number")); }
        out.push(GoalCriterion { id, check, ..criterion });
    }
    if !out.is_empty() && out.iter().map(|criterion| criterion.weight).sum::<f64>() <= 0.0 {
        return Err(invalid("goal criteria weights must sum to a positive value"));
    }
    Ok(out)
}

fn checker_version_of(criteria: &[GoalCriterion], explicit: Option<&str>) -> String {
    if let Some(value) = explicit.map(str::trim).filter(|value| !value.is_empty()) { return value.to_string(); }
    let snapshot: Vec<Value> = criteria.iter().map(|criterion| json!({
        "id": criterion.id, "kind": criterion.kind, "check": criterion.check,
        "expected": criterion.expected.clone().unwrap_or(Value::Null),
        "checkerVersion": criterion.checker_version, "testSnapshot": criterion.test_snapshot,
        "threshold": criterion.threshold, "rubricVersion": criterion.rubric_version,
    })).collect();
    let canonical = serde_json::to_string(&snapshot).unwrap_or_else(|_| "[]".into());
    format!("checker-{}", &sha256_hex(&canonical)[..16])
}

fn create_goal_spec(conn: &Connection, input: GoalSpecInput, ctx: &CallCtx, now: &str, ids: &mut IdBag) -> Result<GoalSpec, DomainErrorInfo> {
    let task_id = bounded_text(&input.task_id, "taskId", 256)?;
    authorize_task_write(conn, ctx, &task_id)?;
    let statement = bounded_text(&input.statement, "statement", 2000)?;
    let criteria = normalize_criteria(input.criteria)?;
    let inferred_fields: Vec<String> = if input.inferred_fields.is_empty() {
        if input.goal_authority == GoalAuthority::Inferred { vec!["statement".into(), "criteria".into()] } else { Vec::new() }
    } else {
        input.inferred_fields.iter().map(|field| field.trim().to_string()).filter(|field| !field.is_empty()).take(64).collect()
    };
    let inferred = input.goal_authority == GoalAuthority::Inferred || input.inferred || !inferred_fields.is_empty();
    let actor = input.actor.unwrap_or(GoalSpecActor::User);
    let mut status = match input.status { Some(GoalSpecStatus::Replaced) => GoalSpecStatus::Proposed, Some(value) => value, None => GoalSpecStatus::Active };
    if actor == GoalSpecActor::Agent && status == GoalSpecStatus::Active { status = GoalSpecStatus::Proposed; }
    if input.goal_authority == GoalAuthority::Inferred && actor == GoalSpecActor::Agent { status = GoalSpecStatus::Proposed; }
    let scope = match input.scope {
        Some(scope) => {
            validate_scope(&scope)?;
            if !actor_can_write(conn, &ctx.actor, &scope) { return Err(error(DomainErrorCode::Forbidden, "goal scope is not authorized")); }
            scope
        }
        None => ScopeRef { kind: ScopeKind::Task, id: task_id.clone() },
    };
    let constraints: Vec<String> = input.constraints.iter().map(|value| value.trim().to_string()).filter(|value| !value.is_empty()).take(32).collect();
    let source_refs: Vec<String> = input.source_refs.iter().map(|value| value.trim().to_string()).filter(|value| !value.is_empty()).take(64).collect();
    let plan = input.plan;
    let checker_version = checker_version_of(&criteria, input.checker_version.as_deref());
    let id = ids.next()?;
    let max_version: i64 = conn.query_row("SELECT COALESCE(MAX(version), 0) FROM goal_specs WHERE task_id = ?1", [&task_id], |row| row.get(0)).map_err(db_read)?;
    let active = active_goal_for_task(conn, &task_id)?;
    let supersedes_id = if status == GoalSpecStatus::Active { active.map(|goal| goal.id) } else { None };
    conn.execute(
        "INSERT INTO goal_specs(id, task_id, task_tree_id, scope_type, scope_id, version, statement, criteria_json, constraints_json, source_refs_json, goal_authority, inferred_fields_json, inferred, checker_version, plan_json, effective_from_seq, supersedes_id, status, created_at) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19)",
        params![
            id, task_id, optional_bounded(input.task_tree_id.as_deref(), "taskTreeId", 256)?, scope_kind_str(scope.kind), scope.id,
            max_version + 1, statement,
            serde_json::to_string(&criteria).unwrap_or_else(|_| "[]".into()),
            serde_json::to_string(&constraints).unwrap_or_else(|_| "[]".into()),
            serde_json::to_string(&source_refs).unwrap_or_else(|_| "[]".into()),
            goal_authority_str(input.goal_authority),
            serde_json::to_string(&inferred_fields).unwrap_or_else(|_| "[]".into()),
            if inferred { 1 } else { 0 }, checker_version,
            serde_json::to_string(&plan).unwrap_or_else(|_| "{}".into()),
            input.effective_from_seq, supersedes_id, goal_status_str(status), now,
        ],
    ).map_err(db_write)?;
    if status == GoalSpecStatus::Active {
        conn.execute("UPDATE goal_specs SET status = 'replaced' WHERE task_id = ?1 AND status = 'active' AND id <> ?2", params![task_id, id]).map_err(db_write)?;
    }
    load_goal(conn, &id)?.ok_or_else(|| error(DomainErrorCode::Internal, "goal spec was not persisted"))
}

fn activate_goal_spec(conn: &Connection, id: &str, ctx: &CallCtx) -> Result<GoalSpec, DomainErrorInfo> {
    if id.trim().is_empty() { return Err(invalid("GoalSpec id is required")); }
    let goal = load_goal_checked(conn, id, ctx)?;
    if ctx.actor.principal.kind == PrincipalKind::Agent { return Err(error(DomainErrorCode::MemoryInvalidTransition, "agent-proposed GoalSpec cannot be activated directly")); }
    if goal.status == GoalSpecStatus::Replaced { return Err(error(DomainErrorCode::MemoryInvalidTransition, "replaced GoalSpec cannot be activated")); }
    if goal.status != GoalSpecStatus::Active {
        conn.execute("UPDATE goal_specs SET status = 'replaced' WHERE task_id = ?1 AND status = 'active' AND id <> ?2", params![goal.task_id, id]).map_err(db_write)?;
        conn.execute("UPDATE goal_specs SET status = 'active' WHERE id = ?1", [id]).map_err(db_write)?;
    }
    load_goal(conn, id)?.ok_or_else(|| error(DomainErrorCode::Internal, "goal spec was not persisted"))
}

fn progress_from_row(row: &Row<'_>) -> rusqlite::Result<ProgressState> {
    let kind: String = row.get("kind")?;
    let status: String = row.get("status")?;
    let scores_json: String = row.get("criterion_scores_json")?;
    let evidence_json: String = row.get("evidence_refs_json")?;
    Ok(ProgressState {
        id: row.get("id")?, batch_id: row.get("batch_id")?, task_id: row.get("task_id")?,
        goal_spec_id: row.get("goal_spec_id")?, goal_spec_version: row.get::<_, Option<i64>>("goal_spec_version")?.map(|value| value.max(0) as u32),
        session_id: row.get("session_id")?, turn: row.get("turn")?, step_ordinal: row.get("step_ordinal")?,
        kind: parse_progress_kind(&kind), at_seq: row.get("at_seq")?,
        p_low: row.get("p_low")?, p_high: row.get("p_high")?, coverage: row.get("coverage")?, point: row.get("point")?,
        status: parse_progress_status(&status),
        criterion_scores: serde_json::from_str(&scores_json).unwrap_or_default(),
        evidence_refs: serde_json::from_str(&evidence_json).unwrap_or_default(),
        source_hash: row.get("source_hash")?, assessor_version: row.get("assessor_version")?,
        rubric_version: row.get("rubric_version")?, checker_version: row.get("checker_version")?,
        method: row.get("method")?, created_at: row.get("created_at")?,
    })
}

fn insert_progress(conn: &Connection, state: &ProgressState) -> Result<(), DomainErrorInfo> {
    conn.execute(
        "INSERT INTO progress_states(id, batch_id, task_id, goal_spec_id, goal_spec_version, session_id, turn, step_ordinal, kind, at_seq, p_low, p_high, coverage, point, status, criterion_scores_json, evidence_refs_json, source_hash, assessor_version, rubric_version, checker_version, method, created_at) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,?20,?21,?22,?23)",
        params![
            state.id, state.batch_id, state.task_id, state.goal_spec_id, state.goal_spec_version.map(|v| v as i64),
            state.session_id, state.turn, state.step_ordinal, progress_kind_str(state.kind), state.at_seq,
            state.p_low, state.p_high, state.coverage, state.point, progress_status_str(state.status),
            serde_json::to_string(&state.criterion_scores).unwrap_or_else(|_| "[]".into()),
            serde_json::to_string(&state.evidence_refs).unwrap_or_else(|_| "[]".into()),
            state.source_hash, state.assessor_version, state.rubric_version, state.checker_version, state.method, state.created_at,
        ],
    ).map_err(db_write)?;
    Ok(())
}

fn list_progress(conn: &Connection, task_id: Option<&str>, batch_id: Option<&str>, limit: u32, ctx: &CallCtx) -> Result<Vec<ProgressState>, DomainErrorInfo> {
    let mut statement = conn.prepare("SELECT * FROM progress_states ORDER BY created_at ASC, rowid ASC").map_err(db_read)?;
    let rows = statement.query_map([], progress_from_row).map_err(db_read)?;
    let mut out = Vec::new();
    for row in rows {
        let state = row.map_err(db_read)?;
        if let Some(task) = task_id { if state.task_id != task { continue; } }
        if let Some(batch) = batch_id { if state.batch_id != batch { continue; } }
        if !task_authorized(conn, ctx, &state.task_id) { continue; }
        out.push(state);
        if out.len() >= limit as usize { break; }
    }
    Ok(out)
}

fn record_progress(conn: &Connection, input: ProgressInput, ctx: &CallCtx, now: &str, ids: &mut IdBag) -> Result<ProgressState, DomainErrorInfo> {
    let task_id = bounded_text(&input.task_id, "taskId", 256)?;
    authorize_task_write(conn, ctx, &task_id)?;
    let goal = match input.goal_spec_id.as_deref() {
        Some(id) => {
            let goal = load_goal(conn, id)?.ok_or_else(|| error(DomainErrorCode::MemoryNotFound, "goal spec is not available"))?;
            if goal.task_id != task_id { return Err(invalid("goalSpecId belongs to a different task")); }
            Some(goal)
        }
        None => active_goal_for_task(conn, &task_id)?,
    };
    let id = ids.next()?;
    let batch_id = input.batch_id.clone().filter(|value| !value.trim().is_empty()).unwrap_or_else(|| format!("batch-{id}"));
    let kind = input.kind.unwrap_or(ProgressKind::AfterStep);
    let criteria = goal.as_ref().map(|value| value.criteria.as_slice()).unwrap_or(&[]);
    let math_state = math::compute_progress_state(criteria, &input.observations);
    let assessor_version = input.assessor_version.clone()
        .or_else(|| goal.as_ref().and_then(|goal| goal.plan.assessor_version.clone()))
        .unwrap_or_else(|| math::DEFAULT_ASSESSOR_VERSION.to_string());
    let rubric_version = input.rubric_version.clone()
        .or_else(|| goal.as_ref().and_then(|goal| goal.plan.rubric_version.clone()))
        .unwrap_or_else(|| math::DEFAULT_RUBRIC_VERSION.to_string());
    let evidence_refs: Vec<String> = input.observations.iter().flat_map(|observation| observation.evidence_refs.clone()).collect();
    let state = ProgressState {
        id: id.clone(), batch_id, task_id, goal_spec_id: goal.as_ref().map(|goal| goal.id.clone()),
        goal_spec_version: goal.as_ref().map(|goal| goal.version), session_id: input.session_id.clone(), turn: input.turn,
        step_ordinal: input.step_ordinal.unwrap_or(if kind == ProgressKind::Initial { 0 } else { 1 }),
        kind, at_seq: input.at_seq, p_low: math_state.p_low, p_high: math_state.p_high,
        coverage: math_state.coverage, point: math_state.point, status: math_state.status,
        criterion_scores: math_state.scores, evidence_refs,
        source_hash: input.source_hash.clone(), assessor_version, rubric_version,
        checker_version: goal.as_ref().map(|goal| goal.checker_version.clone()),
        method: input.method.clone().unwrap_or_else(|| "rule-based-progress-v1".into()), created_at: now.to_string(),
    };
    insert_progress(conn, &state)?;
    Ok(state)
}

fn trajectory_from_row(row: &Row<'_>) -> rusqlite::Result<TrajectoryAssessment> {
    let outcome_class: String = row.get("outcome_class")?;
    let status: String = row.get("status")?;
    let criteria_json: String = row.get("criteria_met_json")?;
    let vector_json: String = row.get("outcome_vector_json")?;
    let tokens_json: String = row.get("tokens_json")?;
    let harm_json: String = row.get("harm_json")?;
    let gate_json: String = row.get("hard_gate_json")?;
    let evidence_json: String = row.get("evidence_refs_json")?;
    let safety_veto: i64 = row.get("safety_veto")?;
    Ok(TrajectoryAssessment {
        id: row.get("id")?, batch_id: row.get("batch_id")?, task_id: row.get("task_id")?,
        goal_spec_id: row.get("goal_spec_id")?, goal_spec_version: row.get::<_, Option<i64>>("goal_spec_version")?.map(|value| value.max(0) as u32),
        session_id: row.get("session_id")?, turn: Some(row.get("turn")?), end_seq: row.get("end_seq")?,
        terminal_outcome: row.get("terminal_outcome")?, outcome_class: parse_outcome_class(&outcome_class),
        criteria_met: serde_json::from_str(&criteria_json).unwrap_or_default(),
        progress_ratio: row.get("progress_ratio")?, progress_ratio_reason: row.get("progress_ratio_reason")?,
        utility: row.get("utility")?, outcome_vector: serde_json::from_str(&vector_json).unwrap_or_else(|_| OutcomeVector {
            y_t: None, c: None, h: None, cost_norm: None, tokens: TokenUsage::default(), harm: HarmObservation::default(), compensable: None, harm_unit: None,
        }),
        tokens: serde_json::from_str(&tokens_json).unwrap_or_default(),
        harm: serde_json::from_str(&harm_json).unwrap_or_default(), safety_veto: safety_veto != 0,
        hard_gate: serde_json::from_str(&gate_json).unwrap_or_else(|_| HardGateSummary { eligible: false, passed: None, vetoed: false, reasons: vec![] }),
        steps: row.get::<_, i64>("steps")?.max(0) as u32, valid_steps: row.get::<_, i64>("valid_steps")?.max(0) as u32,
        wall_ms: row.get("wall_ms")?, method: row.get("method")?, status: parse_trajectory_status(&status),
        assessor_version: row.get("assessor_version")?, rubric_version: row.get("rubric_version")?,
        checker_version: row.get("checker_version")?, source_hash: row.get("source_hash")?,
        evidence_refs: serde_json::from_str(&evidence_json).unwrap_or_default(),
        idempotency_key: row.get("idempotency_key")?, created_at: row.get("created_at")?,
    })
}

fn outcome_from_row(row: &Row<'_>) -> rusqlite::Result<TaskOutcome> {
    let outcome_class: String = row.get("outcome_class")?;
    let scope_type: String = row.get("scope_type")?;
    let scope_id: String = row.get("scope_id")?;
    let ids_json: String = row.get("verification_run_ids_json")?;
    Ok(TaskOutcome {
        id: row.get("id")?, batch_id: row.get("batch_id")?, task_id: row.get("task_id")?,
        session_id: row.get("session_id")?, turn: row.get("turn")?, outcome_class: parse_outcome_class(&outcome_class),
        stop_reason: row.get("stop_reason")?, verification_run_ids: serde_json::from_str(&ids_json).unwrap_or_default(),
        summary: row.get("summary")?, ended_at: row.get("ended_at")?,
        scope: scope_from_row(&scope_type, &scope_id), created_at: row.get("created_at")?,
    })
}

fn load_outcome_by_batch(conn: &Connection, batch_id: &str) -> Result<Option<TaskOutcome>, DomainErrorInfo> {
    conn.query_row("SELECT * FROM task_outcomes WHERE batch_id = ?1 ORDER BY rowid DESC LIMIT 1", [batch_id], outcome_from_row).optional().map_err(db_read)
}

fn load_trajectory_by_key(conn: &Connection, key: &str) -> Result<Option<TrajectoryAssessment>, DomainErrorInfo> {
    conn.query_row("SELECT * FROM trajectory_assessments WHERE idempotency_key = ?1", [key], trajectory_from_row).optional().map_err(db_read)
}

fn load_trajectory_by_id(conn: &Connection, id: &str) -> Result<Option<TrajectoryAssessment>, DomainErrorInfo> {
    conn.query_row("SELECT * FROM trajectory_assessments WHERE id = ?1", [id], trajectory_from_row).optional().map_err(db_read)
}

fn load_progress_by_batch(conn: &Connection, batch_id: &str) -> Result<Option<ProgressState>, DomainErrorInfo> {
    conn.query_row("SELECT * FROM progress_states WHERE batch_id = ?1 ORDER BY rowid DESC LIMIT 1", [batch_id], progress_from_row).optional().map_err(db_read)
}

fn existing_evaluate_result(conn: &Connection, trajectory: TrajectoryAssessment) -> Result<EvaluateTaskResult, DomainErrorInfo> {
    let outcome = load_outcome_by_batch(conn, &trajectory.batch_id)?.ok_or_else(|| error(DomainErrorCode::Internal, "evaluation outcome is missing"))?;
    let progress_state = load_progress_by_batch(conn, &trajectory.batch_id)?;
    let strategy_assessment = strategy::load_strategy_by_batch(conn, &trajectory.batch_id)?;
    let evaluation_run = load_run_by_batch(conn, &trajectory.batch_id)?;
    Ok(EvaluateTaskResult {
        batch_id: trajectory.batch_id.clone(), created: false, trajectory, outcome, progress_state,
        strategy_assessment, evaluation_run,
    })
}

fn evaluation_run_from_row(row: &Row<'_>) -> rusqlite::Result<EvaluationRun> {
    let status: String = row.get("status")?;
    let usage_json: String = row.get("usage_json")?;
    let scope_type: String = row.get("scope_type")?;
    let scope_id: String = row.get("scope_id")?;
    Ok(EvaluationRun {
        id: row.get("id")?, job_id: row.get("job_id")?, batch_id: row.get("batch_id")?, task_id: row.get("task_id")?,
        session_id: row.get("session_id")?, turn: row.get("turn")?, kind: row.get("kind")?,
        attempt: row.get::<_, i64>("attempt")?.max(0) as u32,
        input_hash: row.get("input_hash")?, prompt_version: row.get("prompt_version")?,
        rubric_version: row.get("rubric_version")?, model: row.get("model")?, provider: row.get("provider")?,
        usage: serde_json::from_str(&usage_json).unwrap_or_default(), status: parse_run_status(&status),
        outcome: row.get("outcome")?, error_code: row.get("error_code")?, latency_ms: row.get("latency_ms")?,
        scope: scope_from_row(&scope_type, &scope_id), created_at: row.get("created_at")?,
    })
}

fn load_run_by_batch(conn: &Connection, batch_id: &str) -> Result<Option<EvaluationRun>, DomainErrorInfo> {
    conn.query_row("SELECT * FROM evaluation_runs WHERE batch_id = ?1 ORDER BY rowid DESC LIMIT 1", [batch_id], evaluation_run_from_row).optional().map_err(db_read)
}

pub(crate) fn insert_evaluation_run(conn: &Connection, run: &EvaluationRun) -> Result<(), DomainErrorInfo> {
    conn.execute(
        "INSERT INTO evaluation_runs(id, job_id, batch_id, task_id, session_id, turn, kind, attempt, input_hash, prompt_version, rubric_version, model, provider, usage_json, status, outcome, error_code, latency_ms, scope_type, scope_id, created_at) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,?20,?21)",
        params![
            run.id, run.job_id, run.batch_id, run.task_id, run.session_id, run.turn, run.kind, run.attempt as i64,
            run.input_hash, run.prompt_version, run.rubric_version, run.model, run.provider,
            serde_json::to_string(&run.usage).unwrap_or_else(|_| "{}".into()), run_status_str(run.status),
            run.outcome, run.error_code, run.latency_ms, scope_kind_str(run.scope.kind), run.scope.id, run.created_at,
        ],
    ).map_err(db_write)?;
    Ok(())
}

fn observations_source_hash(input: &EvaluateTaskInput) -> String {
    let canonical = json!({
        "observations": input.observations,
        "terminalOutcome": input.terminal_outcome,
        "outcomeClass": outcome_class_str(input.outcome_class),
        "tokens": input.tokens,
        "harm": input.harm,
    });
    sha256_hex(&serde_json::to_string(&canonical).unwrap_or_default())
}

fn observation_from_score(score: &CriterionScore) -> CriterionObservation {
    CriterionObservation {
        id: score.id.clone(), status: None, score: None, low: Some(score.low), high: Some(score.high),
        measured: Some(score.measured), replicates: score.replicates.as_ref().map(|values| values.iter().map(|value| CriterionReplicate::Number(*value)).collect()),
        evidence_refs: score.evidence_refs.clone(), method: score.method.clone(), assessor_version: None,
        rubric_version: None, checker_version: None, confidence: None,
    }
}

fn verification_runs_for_task(conn: &Connection, task_id: &str) -> Result<Vec<String>, DomainErrorInfo> {
    let mut statement = conn.prepare(
        "SELECT id FROM verification_runs WHERE task_id = ?1 AND invalidated = 0 AND passed = 1 AND outcome_class = 'verified_success' AND contract_id IS NOT NULL AND workspace_fingerprint IS NOT NULL AND workspace_fingerprint <> '' AND commit_sha IS NOT NULL AND commit_sha <> '' ORDER BY created_at ASC, rowid ASC"
    ).map_err(db_read)?;
    let rows = statement.query_map([task_id], |row| row.get::<_, String>(0)).map_err(db_read)?;
    let mut out = Vec::new();
    for row in rows { out.push(row.map_err(db_read)?); }
    Ok(out)
}

fn evaluate_task(conn: &Connection, input: EvaluateTaskInput, ctx: &CallCtx, now: &str, ids: &mut IdBag) -> Result<EvaluateTaskResult, DomainErrorInfo> {
    let task_id = bounded_text(&input.task_id, "taskId", 256)?;
    authorize_task_write(conn, ctx, &task_id)?;
    let goal = match input.goal_spec_id.as_deref() {
        Some(id) => {
            let goal = load_goal(conn, id)?.ok_or_else(|| error(DomainErrorCode::MemoryNotFound, "goal spec is not available"))?;
            if goal.task_id != task_id { return Err(invalid("goalSpecId belongs to a different task")); }
            Some(goal)
        }
        None => active_goal_for_task(conn, &task_id)?,
    };
    let criteria: Vec<GoalCriterion> = goal.as_ref().map(|goal| goal.criteria.clone()).unwrap_or_default();
    let plan: GoalEvaluationPlan = goal.as_ref().map(|goal| goal.plan.clone()).unwrap_or_default();
    let assessor_version = input.assessor_version.clone().or_else(|| plan.assessor_version.clone()).unwrap_or_else(|| math::DEFAULT_ASSESSOR_VERSION.to_string());
    let rubric_version = input.rubric_version.clone().or_else(|| plan.rubric_version.clone()).unwrap_or_else(|| math::DEFAULT_RUBRIC_VERSION.to_string());
    let checker_version = goal.as_ref().map(|goal| goal.checker_version.clone());
    let source_hash = observations_source_hash(&input);
    let base_key = format!("{}|{}|{}|{}|{}", task_id, goal.as_ref().map(|goal| goal.id.as_str()).unwrap_or(""), source_hash, assessor_version, rubric_version);
    let idempotency_key = if input.force { sha256_hex(&format!("{base_key}|force|{now}")) } else { sha256_hex(&base_key) };
    if !input.force {
        if let Some(existing) = load_trajectory_by_key(conn, &idempotency_key)? {
            return existing_evaluate_result(conn, existing);
        }
    }
    let batch_id = match input.batch_id.clone() {
        Some(value) if !value.trim().is_empty() => { let _ = ids.next()?; value }
        _ => ids.next()?,
    };
    let progress_id = ids.next()?;
    let trajectory_id = ids.next()?;
    let outcome_id = ids.next()?;
    let strategy_id = ids.next()?;
    let evaluation_run_id = ids.next()?;

    let initial_observations: Vec<CriterionObservation> = if let Some(prior) = conn.query_row(
        "SELECT * FROM progress_states WHERE task_id = ?1 AND goal_spec_id IS ?2 ORDER BY created_at DESC, rowid DESC LIMIT 1",
        params![task_id, goal.as_ref().map(|goal| goal.id.clone())], progress_from_row,
    ).optional().map_err(db_read)? {
        prior.criterion_scores.iter().map(observation_from_score).collect()
    } else { plan.initial_observations.clone().unwrap_or_default() };
    let initial_math = math::compute_progress_state(&criteria, &initial_observations);
    let final_math = math::compute_progress_state(&criteria, &input.observations);
    let (progress_ratio, progress_ratio_reason) = math::compute_progress_ratio(&initial_math, &final_math);

    let mut outcome_class = input.outcome_class;
    let verification_run_ids = verification_runs_for_task(conn, &task_id)?;
    if outcome_class == TaskOutcomeClass::CompletedUnverified && !verification_run_ids.is_empty() {
        outcome_class = TaskOutcomeClass::VerifiedSuccess;
    }
    let y_t = match outcome_class { TaskOutcomeClass::VerifiedSuccess => Some(1.0), TaskOutcomeClass::Failed => Some(0.0), _ => None };
    let utility_eval = math::compute_utility_evaluation(y_t, &input.tokens, &input.harm, plan.utility.as_ref());
    let criteria_met: Vec<CriterionMet> = criteria.iter().map(|criterion| {
        let score = final_math.scores.iter().find(|score| score.id == criterion.id);
        let passed = score.and_then(|score| score.passed);
        CriterionMet {
            id: criterion.id.clone(),
            status: if passed == Some(true) { CriterionMetStatus::Met } else if passed == Some(false) { CriterionMetStatus::Unmet } else { CriterionMetStatus::Unknown },
            passed, low: score.map(|score| score.low).unwrap_or(0.0), high: score.map(|score| score.high).unwrap_or(1.0),
            covered: score.is_some_and(|score| score.measured), required: math::criterion_severity(criterion) != CriterionSeverity::Minor,
            weight: criterion.weight, evidence_refs: score.map(|score| score.evidence_refs.clone()).unwrap_or_default(),
        }
    }).collect();

    let hard_gate = if goal.is_none() {
        HardGateSummary { eligible: false, passed: None, vetoed: false, reasons: vec!["no-goal-spec".into()] }
    } else if !goal.as_ref().is_some_and(|goal| goal.hard_gate_eligible) {
        HardGateSummary { eligible: false, passed: None, vetoed: false, reasons: vec!["goal-authority-not-hard".into(), goal.as_ref().map(|goal| goal_authority_str(goal.goal_authority)).unwrap_or("none").into()] }
    } else if criteria.is_empty() {
        HardGateSummary { eligible: false, passed: None, vetoed: false, reasons: vec!["no-goal-criteria".into()] }
    } else {
        let required: Vec<&GoalCriterion> = criteria.iter().filter(|criterion| math::criterion_severity(criterion) != CriterionSeverity::Minor).collect();
        let required_met: Vec<Option<&CriterionMet>> = required.iter().map(|criterion| criteria_met.iter().find(|entry| entry.id == criterion.id)).collect();
        let any_failed = required_met.iter().any(|entry| entry.is_some_and(|met| met.passed == Some(false)));
        let all_passed = !required_met.is_empty() && required_met.iter().all(|entry| entry.is_some_and(|met| met.passed == Some(true)));
        let any_unknown = required_met.iter().any(|entry| entry.is_none_or(|met| met.passed.is_none()));
        let mut reasons = Vec::new();
        if any_failed { reasons.push("required-criterion-unmet".to_string()); }
        if any_unknown { reasons.push("required-criterion-unknown".to_string()); }
        HardGateSummary {
            eligible: true,
            passed: if all_passed { Some(true) } else if any_failed { Some(false) } else { None },
            vetoed: any_failed, reasons,
        }
    };

    let evidence_refs: Vec<String> = input.observations.iter().flat_map(|observation| observation.evidence_refs.clone()).collect();
    let trajectory_status = if goal.is_none() || criteria.is_empty() || final_math.coverage <= 0.0 {
        TrajectoryStatus::Unknown
    } else if final_math.coverage >= 1.0 - 1e-12 { TrajectoryStatus::Complete } else { TrajectoryStatus::Partial };

    let turn = input.turn;
    let terminal_outcome = if input.terminal_outcome.trim().is_empty() { "completed".to_string() } else { input.terminal_outcome.trim().to_string() };
    let trajectory = TrajectoryAssessment {
        id: trajectory_id, batch_id: batch_id.clone(), task_id: task_id.clone(),
        goal_spec_id: goal.as_ref().map(|goal| goal.id.clone()), goal_spec_version: goal.as_ref().map(|goal| goal.version),
        session_id: input.session_id.clone(), turn, end_seq: input.end_seq,
        terminal_outcome, outcome_class, criteria_met, progress_ratio, progress_ratio_reason,
        utility: utility_eval.utility, outcome_vector: utility_eval.vector.clone(), tokens: input.tokens.clone(),
        harm: input.harm.clone(), safety_veto: utility_eval.safety_veto, hard_gate,
        steps: 0, valid_steps: 0, wall_ms: input.wall_ms, method: "rule-based-shadow-evaluation-v1".into(),
        status: trajectory_status, assessor_version: assessor_version.clone(), rubric_version: rubric_version.clone(),
        checker_version: checker_version.clone(), source_hash: source_hash.clone(), evidence_refs: evidence_refs.clone(),
        idempotency_key: idempotency_key.clone(), created_at: now.to_string(),
    };
    let scope = goal.as_ref().map(|goal| goal.scope.clone()).unwrap_or(ScopeRef { kind: ScopeKind::Task, id: task_id.clone() });
    let outcome = TaskOutcome {
        id: outcome_id, batch_id: batch_id.clone(), task_id: task_id.clone(), session_id: input.session_id.clone(), turn,
        outcome_class, stop_reason: input.stop_reason.clone(), verification_run_ids: verification_run_ids.clone(),
        summary: None, ended_at: input.ended_at.clone(), scope: scope.clone(), created_at: now.to_string(),
    };
    let progress_state = ProgressState {
        id: progress_id, batch_id: batch_id.clone(), task_id: task_id.clone(),
        goal_spec_id: goal.as_ref().map(|goal| goal.id.clone()), goal_spec_version: goal.as_ref().map(|goal| goal.version),
        session_id: input.session_id.clone(), turn, step_ordinal: 0, kind: ProgressKind::Terminal,
        at_seq: input.end_seq, p_low: final_math.p_low, p_high: final_math.p_high, coverage: final_math.coverage,
        point: final_math.point, status: final_math.status, criterion_scores: final_math.scores.clone(),
        evidence_refs: evidence_refs.clone(), source_hash: Some(source_hash.clone()),
        assessor_version: assessor_version.clone(), rubric_version: rubric_version.clone(),
        checker_version: checker_version.clone(), method: "rule-based-shadow-evaluation-v1".into(), created_at: now.to_string(),
    };

    insert_progress(conn, &progress_state)?;
    conn.execute(
        "INSERT INTO trajectory_assessments(id, batch_id, task_id, goal_spec_id, goal_spec_version, session_id, turn, end_seq, terminal_outcome, outcome_class, criteria_met_json, progress_ratio, progress_ratio_reason, utility, outcome_vector_json, tokens_json, harm_json, safety_veto, hard_gate_json, steps, valid_steps, wall_ms, method, status, assessor_version, rubric_version, checker_version, source_hash, evidence_refs_json, idempotency_key, created_at) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,?20,?21,?22,?23,?24,?25,?26,?27,?28,?29,?30,?31)",
        params![
            trajectory.id, trajectory.batch_id, trajectory.task_id, trajectory.goal_spec_id,
            trajectory.goal_spec_version.map(|value| value as i64), trajectory.session_id, trajectory.turn.unwrap_or(0), trajectory.end_seq,
            trajectory.terminal_outcome, outcome_class_str(trajectory.outcome_class),
            serde_json::to_string(&trajectory.criteria_met).unwrap_or_else(|_| "[]".into()),
            trajectory.progress_ratio, trajectory.progress_ratio_reason, trajectory.utility,
            serde_json::to_string(&trajectory.outcome_vector).unwrap_or_else(|_| "{}".into()),
            serde_json::to_string(&trajectory.tokens).unwrap_or_else(|_| "{}".into()),
            serde_json::to_string(&trajectory.harm).unwrap_or_else(|_| "{}".into()),
            if trajectory.safety_veto { 1 } else { 0 },
            serde_json::to_string(&trajectory.hard_gate).unwrap_or_else(|_| "{}".into()),
            trajectory.steps as i64, trajectory.valid_steps as i64, trajectory.wall_ms, trajectory.method,
            trajectory_status_str(trajectory.status), trajectory.assessor_version, trajectory.rubric_version,
            trajectory.checker_version, trajectory.source_hash,
            serde_json::to_string(&trajectory.evidence_refs).unwrap_or_else(|_| "[]".into()),
            trajectory.idempotency_key, trajectory.created_at,
        ],
    ).map_err(db_write)?;
    conn.execute(
        "INSERT INTO task_outcomes(id, batch_id, task_id, session_id, turn, outcome_class, stop_reason, verification_run_ids_json, summary, ended_at, scope_type, scope_id, created_at) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13)",
        params![
            outcome.id, outcome.batch_id, outcome.task_id, outcome.session_id, outcome.turn, outcome_class_str(outcome.outcome_class),
            outcome.stop_reason, serde_json::to_string(&outcome.verification_run_ids).unwrap_or_else(|_| "[]".into()),
            outcome.summary, outcome.ended_at, scope_kind_str(outcome.scope.kind), outcome.scope.id, outcome.created_at,
        ],
    ).map_err(db_write)?;
    crate::world::auto_settle_task_outcome(conn, ctx, now, ids, &outcome.id)?;
    // Same-transaction evaluation -> memory credit -> promotion evidence link. Only real
    // attributions already recorded for this outcome carry credit; when none exist this is a
    // no-op and writes no evidence. A verified_success outcome marks the settlement as hard.
    if !outcome.verification_run_ids.is_empty() || outcome.outcome_class == TaskOutcomeClass::VerifiedSuccess {
        crate::credit::settle_outcome_for_evaluation(
            conn, &outcome.id, Some(&outcome.task_id), outcome_class_str(outcome.outcome_class),
            outcome.outcome_class == TaskOutcomeClass::VerifiedSuccess, ctx, now, ids,
        )?;
    }

    let strategy_input = StrategyAssessmentInput {
        task_id: task_id.clone(), batch_id: Some(batch_id.clone()), plan_ref: goal.as_ref().map(|goal| goal.id.clone()),
        scope: Some(StrategyScope::Local), estimator: StrategyEstimator::OnlineProgress,
        baseline: None, horizon: plan.horizon.map(|value| value as i64), predicted: None,
        observed: Some(json!({ "progressRatio": progress_ratio, "coverage": final_math.coverage, "outcomeClass": outcome_class_str(outcome_class) })),
        evidence_refs: Some(evidence_refs.clone()), utility: utility_eval.utility, strategy_value: None, state_value: None,
        calibration: None, returns: None, rewards: None, gamma: None, lambda: None, critic: None, terminal_value: None,
        truncated: None, bootstrap_value: None, depths: None, exposure_rewards: None, players: None, coalition_values: None,
        preregistered: None, offline: None,
        rationale: Some("single-trajectory local observation; J/V require a pre-registered task distribution and reliable critic; calibration separate".into()),
    };
    let strategy_assessment = strategy::insert_strategy_with_id(conn, strategy_input, ctx, now, strategy_id, Some(ScopeRef { kind: ScopeKind::Task, id: task_id.clone() }))?;
    let evaluation_run = EvaluationRun {
        id: evaluation_run_id, job_id: None, batch_id: Some(batch_id.clone()), task_id: Some(task_id.clone()),
        session_id: input.session_id.clone(), turn, kind: "turn_evaluation".into(), attempt: 1,
        input_hash: Some(idempotency_key.clone()), prompt_version: Some(assessor_version.clone()),
        rubric_version: Some(rubric_version.clone()), model: None, provider: None, usage: input.tokens.clone(),
        status: EvaluationRunStatus::Completed, outcome: Some("completed".into()), error_code: None, latency_ms: None,
        scope: ScopeRef { kind: ScopeKind::Task, id: task_id.clone() }, created_at: now.to_string(),
    };
    insert_evaluation_run(conn, &evaluation_run)?;
    Ok(EvaluateTaskResult { batch_id, created: true, trajectory, outcome, progress_state: Some(progress_state), strategy_assessment: Some(strategy_assessment), evaluation_run: Some(evaluation_run) })
}

fn step_from_row(row: &Row<'_>) -> rusqlite::Result<StepAssessment> {
    Ok(StepAssessment {
        id: row.get("id")?, batch_id: row.get("batch_id")?, task_id: row.get("task_id")?,
        goal_spec_id: row.get("goal_spec_id")?,
        goal_spec_version: row.get::<_, Option<i64>>("goal_spec_version")?.map(|value| value as u32),
        session_id: row.get("session_id")?, turn: row.get("turn")?, step_ordinal: row.get("step_ordinal")?,
        first_seq: row.get("first_seq")?, last_seq: row.get("last_seq")?, closure: row.get("closure")?, source_hash: row.get("source_hash")?,
        before_state_id: row.get("before_state_id")?, after_state_id: row.get("after_state_id")?,
        delta_low: row.get("delta_low")?, delta_high: row.get("delta_high")?, direction: row.get("direction")?,
        epsilon: row.get("epsilon")?, se_pair: row.get("se_pair")?,
        se_pair_n: row.get::<_, Option<i64>>("se_pair_n")?.map(|value| value as u32),
        alpha: row.get("alpha")?, coverage: row.get("coverage")?, before_coverage: row.get("before_coverage")?, after_coverage: row.get("after_coverage")?,
        required_regression: serde_json::from_str(&row.get::<_, String>("required_regression_json")?).unwrap_or(Value::Null),
        regression: serde_json::from_str(&row.get::<_, String>("regression_json")?).unwrap_or(Value::Null),
        info_gain: row.get("info_gain")?, info_gain_method: row.get("info_gain_method")?, horizon: row.get("horizon")?, method: row.get("method")?,
        confidence: row.get("confidence")?, predicted_delta: row.get("predicted_delta")?, surprise: row.get("surprise")?,
        method_change: row.get::<_, i64>("method_change")? != 0, tamper_flag: row.get::<_, i64>("tamper_flag")? != 0,
        tampered_artifacts: serde_json::from_str(&row.get::<_, String>("tampered_artifacts_json")?).unwrap_or_default(),
        evaluation_basis: row.get("evaluation_basis")?, included: row.get::<_, i64>("included")? != 0,
        evidence_refs: serde_json::from_str(&row.get::<_, String>("evidence_refs_json")?).unwrap_or_default(),
        cost: row.get::<_, Option<String>>("cost_json")?.and_then(|text| serde_json::from_str(&text).ok()),
        assessor_version: row.get("assessor_version")?, rubric_version: row.get("rubric_version")?, checker_version: row.get("checker_version")?,
        created_at: row.get("created_at")?, idempotency_key: row.get("idempotency_key")?,
    })
}

fn step_by_key(conn: &Connection, key: &str) -> Result<Option<StepAssessment>, DomainErrorInfo> {
    conn.query_row("SELECT * FROM step_assessments WHERE idempotency_key = ?1", [key], step_from_row).optional().map_err(db_read)
}

fn step_by_id(conn: &Connection, id: &str) -> Result<Option<StepAssessment>, DomainErrorInfo> {
    conn.query_row("SELECT * FROM step_assessments WHERE id = ?1", [id], step_from_row).optional().map_err(db_read)
}

/// Rust-owned writer for one derived trajectory step. The caller supplies the observed step
/// deltas/coverage produced by its analyzer; Rust validates bounds, authorizes the task, derives
/// the idempotency key and persists the immutable row (same key returns the stored row).
fn record_step_assessment(conn: &Connection, input: StepAssessmentInput, ctx: &CallCtx, now: &str, ids: &mut IdBag) -> Result<StepAssessment, DomainErrorInfo> {
    let task_id = bounded_text(&input.task_id, "taskId", 256)?;
    authorize_task_write(conn, ctx, &task_id)?;
    let batch_id = bounded_text(&input.batch_id, "batchId", 256)?;
    let closure = bounded_text(&input.closure, "closure", 64)?;
    let source_hash = bounded_text(&input.source_hash, "sourceHash", 256)?;
    let direction = bounded_text(&input.direction, "direction", 64)?;
    let method = bounded_text(&input.method, "method", 128)?;
    let assessor_version = bounded_text(&input.assessor_version, "assessorVersion", 128)?;
    let rubric_version = bounded_text(&input.rubric_version, "rubricVersion", 128)?;
    if input.step_ordinal < 0 || input.first_seq < 0 || input.last_seq < input.first_seq {
        return Err(invalid("step ordinals and sequence bounds must be non-negative and ordered"));
    }
    for value in [input.coverage, input.before_coverage, input.after_coverage] {
        if !value.is_finite() || !(0.0..=1.0).contains(&value) { return Err(invalid("step coverage must be in [0,1]") ); }
    }
    let idempotency_key = match input.idempotency_key.as_deref().map(str::trim).filter(|value| !value.is_empty()) {
        Some(value) => bounded_text(value, "idempotencyKey", 512)?,
        None => sha256_hex(&format!("step|{task_id}|{batch_id}|{}|{}|{}|{}|{source_hash}|{assessor_version}|{rubric_version}", input.turn, input.step_ordinal, input.first_seq, input.last_seq)),
    };
    if let Some(existing) = step_by_key(conn, &idempotency_key)? {
        if existing.task_id != task_id {
            return Err(error(DomainErrorCode::MemoryInvalidInput, "idempotencyKey already belongs to a different task"));
        }
        return Ok(existing);
    }
    let id = match input.id.as_deref().map(str::trim).filter(|value| !value.is_empty()) {
        Some(value) => bounded_text(value, "id", 256)?,
        None => ids.next()?,
    };
    if step_by_id(conn, &id)?.is_some() { return Err(invalid("step assessment id already exists") ); }
    let cost_json = match &input.cost { Some(value) => Some(serde_json::to_string(value).map_err(|_| invalid("step cost is invalid"))?), None => None };
    conn.execute(
        "INSERT INTO step_assessments(id, batch_id, task_id, goal_spec_id, goal_spec_version, session_id, turn, step_ordinal, first_seq, last_seq, closure, source_hash, before_state_id, after_state_id, delta_low, delta_high, direction, epsilon, se_pair, se_pair_n, alpha, coverage, before_coverage, after_coverage, required_regression_json, regression_json, info_gain, info_gain_method, horizon, method, confidence, predicted_delta, surprise, method_change, tamper_flag, tampered_artifacts_json, evaluation_basis, included, evidence_refs_json, cost_json, assessor_version, rubric_version, checker_version, created_at, idempotency_key) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,?20,?21,?22,?23,?24,?25,?26,?27,?28,?29,?30,?31,?32,?33,?34,?35,?36,?37,?38,?39,?40,?41,?42,?43,?44,?45)",
        params![
            id, batch_id, task_id, input.goal_spec_id, input.goal_spec_version.map(|value| value as i64), input.session_id, input.turn, input.step_ordinal,
            input.first_seq, input.last_seq, closure, source_hash, input.before_state_id, input.after_state_id, input.delta_low, input.delta_high, direction,
            input.epsilon, input.se_pair, input.se_pair_n.map(|value| value as i64), input.alpha, input.coverage, input.before_coverage, input.after_coverage,
            serde_json::to_string(&input.required_regression).unwrap_or_else(|_| "null".into()),
            serde_json::to_string(&input.regression).unwrap_or_else(|_| "null".into()),
            input.info_gain, input.info_gain_method, input.horizon, method, input.confidence, input.predicted_delta, input.surprise,
            if input.method_change { 1 } else { 0 }, if input.tamper_flag { 1 } else { 0 },
            serde_json::to_string(&input.tampered_artifacts).unwrap_or_else(|_| "[]".into()),
            bounded_text(&input.evaluation_basis, "evaluationBasis", 64)?, if input.included { 1 } else { 0 },
            serde_json::to_string(&input.evidence_refs).unwrap_or_else(|_| "[]".into()), cost_json,
            assessor_version, rubric_version, input.checker_version, now, idempotency_key,
        ],
    ).map_err(db_write)?;
    step_by_id(conn, &id)?.ok_or_else(|| error(DomainErrorCode::Internal, "step assessment was not persisted"))
}

fn list_step_assessments(conn: &Connection, task_id: &str, batch_id: Option<&str>, limit: u32, ctx: &CallCtx) -> Result<Vec<StepAssessment>, DomainErrorInfo> {
    authorize_task(conn, ctx, task_id)?;
    let mut statement = conn.prepare("SELECT * FROM step_assessments WHERE task_id = ?1 ORDER BY created_at ASC, step_ordinal ASC, rowid ASC").map_err(db_read)?;
    let rows = statement.query_map([task_id], step_from_row).map_err(db_read)?;
    let mut out = Vec::new();
    for row in rows {
        let step = row.map_err(db_read)?;
        if batch_id.is_some_and(|batch| step.batch_id != batch) { continue; }
        out.push(step);
        if out.len() >= limit as usize { break; }
    }
    Ok(out)
}

fn get_task_evaluation(conn: &Connection, task_id: &str, ctx: &CallCtx) -> Result<TaskEvaluation, DomainErrorInfo> {
    authorize_task(conn, ctx, task_id)?;
    let goal_specs = list_goal_rows(conn, Some(task_id))?;
    let goal_spec = active_goal_for_task(conn, task_id)?.or_else(|| goal_specs.last().cloned());
    let outcome = conn.query_row("SELECT * FROM task_outcomes WHERE task_id = ?1 ORDER BY created_at DESC, rowid DESC LIMIT 1", [task_id], outcome_from_row).optional().map_err(db_read)?;
    let outcome_class = outcome.as_ref().map(|value| value.outcome_class);
    let mut progress_statement = conn.prepare("SELECT * FROM progress_states WHERE task_id = ?1 ORDER BY created_at ASC, rowid ASC").map_err(db_read)?;
    let progress_states: Vec<ProgressState> = progress_statement.query_map([task_id], progress_from_row).map_err(db_read)?.collect::<rusqlite::Result<Vec<_>>>().map_err(db_read)?;
    let mut trajectory_statement = conn.prepare("SELECT * FROM trajectory_assessments WHERE task_id = ?1 ORDER BY created_at ASC, rowid ASC").map_err(db_read)?;
    let trajectory_assessments: Vec<TrajectoryAssessment> = trajectory_statement.query_map([task_id], trajectory_from_row).map_err(db_read)?.collect::<rusqlite::Result<Vec<_>>>().map_err(db_read)?;
    let trajectory_assessment = trajectory_assessments.last().cloned();
    let strategy_assessments = strategy::list_strategies(conn, Some(task_id), 1000)?;
    let mut runs_statement = conn.prepare("SELECT * FROM evaluation_runs WHERE task_id = ?1 ORDER BY created_at ASC, rowid ASC").map_err(db_read)?;
    let evaluation_runs: Vec<EvaluationRun> = runs_statement.query_map([task_id], evaluation_run_from_row).map_err(db_read)?.collect::<rusqlite::Result<Vec<_>>>().map_err(db_read)?;
    let eval_jobs = jobs::list_jobs(conn, &EvalJobFilter { task_id: Some(task_id.to_string()), ..Default::default() }, ctx)?;
    Ok(TaskEvaluation {
        task_id: task_id.to_string(), goal_spec, goal_specs, outcome_class, outcome, progress_states,
        trajectory_assessment, trajectory_assessments, strategy_assessments, evaluation_runs, eval_jobs,
    })
}

fn list_evaluation_runs(conn: &Connection, filter: &EvaluationRunFilter, ctx: &CallCtx) -> Result<Vec<EvaluationRun>, DomainErrorInfo> {
    let mut statement = conn.prepare("SELECT * FROM evaluation_runs ORDER BY created_at ASC, rowid ASC").map_err(db_read)?;
    let rows = statement.query_map([], evaluation_run_from_row).map_err(db_read)?;
    let limit = filter.limit.unwrap_or(200).clamp(1, 1000) as usize;
    let mut out = Vec::new();
    for row in rows {
        let run = row.map_err(db_read)?;
        if let Some(task) = filter.task_id.as_deref() { if run.task_id.as_deref() != Some(task) { continue; } }
        if let Some(job) = filter.job_id.as_deref() { if run.job_id.as_deref() != Some(job) { continue; } }
        if let Some(batch) = filter.batch_id.as_deref() { if run.batch_id.as_deref() != Some(batch) { continue; } }
        if let Some(task) = run.task_id.as_deref() { if !task_authorized(conn, ctx, task) { continue; } }
        else if !ctx.actor.roles.iter().any(|role| role == "owner-console") && !ctx.actor.scopes.iter().any(|scope| scope.kind == ScopeKind::User) { continue; }
        out.push(run);
        if out.len() >= limit { break; }
    }
    Ok(out)
}

/// Build the explicit evaluator-model request for one evaluate-task call: the active goal spec
/// for the task (or the requested goal) supplies the criteria, and the caller's already observed
/// criterion readings are carried along. No goal means there is nothing for a model to assess.
pub(crate) fn prepare_evaluator_model_request(
    conn: &Connection,
    task_id: &str,
    goal_spec_id: Option<&str>,
    observations: Vec<CriterionObservation>,
    ctx: &CallCtx,
) -> Result<Option<EvaluatorModelRequest>, DomainErrorInfo> {
    authorize_task_write(conn, ctx, task_id)?;
    let goal = match goal_spec_id.map(str::trim).filter(|value| !value.is_empty()) {
        Some(id) => Some(load_goal_checked(conn, id, ctx)?),
        None => active_goal_for_task(conn, task_id)?,
    };
    let Some(goal) = goal else { return Ok(None); };
    if goal.task_id != task_id {
        return Err(invalid("goal spec does not belong to this task"));
    }
    Ok(Some(EvaluatorModelRequest {
        task_id: task_id.to_string(),
        goal_spec_id: Some(goal.id.clone()),
        goal_spec_version: Some(goal.version),
        criteria: goal.criteria.clone(),
        observations,
        statement: Some(goal.statement.clone()),
    }))
}

pub(crate) fn is_read_only(request: &MemoryEvaluationRequest) -> bool {
    matches!(
        request,
        MemoryEvaluationRequest::GetGoalSpec { .. }
            | MemoryEvaluationRequest::ListGoalSpecs { .. }
            | MemoryEvaluationRequest::ListProgress { .. }
            | MemoryEvaluationRequest::GetTaskEvaluation { .. }
            | MemoryEvaluationRequest::ListEvaluationRuns { .. }
            | MemoryEvaluationRequest::GetEvalJob { .. }
            | MemoryEvaluationRequest::ListEvalJobs { .. }
            | MemoryEvaluationRequest::ListInferenceCosts { .. }
            | MemoryEvaluationRequest::InferenceCostSummary { .. }
            | MemoryEvaluationRequest::ListStrategyAssessments { .. }
            | MemoryEvaluationRequest::ListStepAssessments { .. }
    )
}

/// Read-only evaluation use cases run on a reader connection without a write transaction.
/// Per-job evaluator-model observations computed outside the writer by the explicit host model
/// port. Only `run-eval-jobs` consumes these; every other use case ignores the map.
pub(crate) type JobObservationOverrides = std::collections::BTreeMap<String, Vec<CriterionObservation>>;

pub(crate) fn execute_evaluation_read(
    conn: &Connection,
    request: MemoryEvaluationRequest,
    ctx: &CallCtx,
    runtime: crate::runtime::CallRuntime,
) -> Result<MemoryEvaluationResult, DomainErrorInfo> {
    if !is_read_only(&request) {
        return Err(error(DomainErrorCode::Internal, "write evaluation request reached a read connection"));
    }
    dispatch_evaluation(conn, request, ctx, runtime, &JobObservationOverrides::new())
}

/// Every write evaluation use case runs in one explicit IMMEDIATE transaction: goal specs,
/// progress/task evaluation rows, strategy rows, eval jobs and inference costs commit together.
pub(crate) fn execute_evaluation(
    conn: &mut Connection,
    request: MemoryEvaluationRequest,
    ctx: &CallCtx,
    runtime: crate::runtime::CallRuntime,
) -> Result<MemoryEvaluationResult, DomainErrorInfo> {
    if is_read_only(&request) {
        return dispatch_evaluation(conn, request, ctx, runtime, &JobObservationOverrides::new());
    }
    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate).map_err(|err| db_write(err))?;
    let out = dispatch_evaluation(&tx, request, ctx, runtime, &JobObservationOverrides::new())?;
    tx.commit().map_err(db_write)?;
    Ok(out)
}

/// `run-eval-jobs` variant that injects host-evaluator-model observations per job id into the
/// same Rust evaluation pipeline and transaction (claims, lease fencing, calibration unchanged).
pub(crate) fn execute_evaluation_with_observations(
    conn: &mut Connection,
    request: MemoryEvaluationRequest,
    ctx: &CallCtx,
    runtime: crate::runtime::CallRuntime,
    job_observations: JobObservationOverrides,
) -> Result<MemoryEvaluationResult, DomainErrorInfo> {
    if is_read_only(&request) {
        return dispatch_evaluation(conn, request, ctx, runtime, &job_observations);
    }
    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate).map_err(|err| db_write(err))?;
    let out = dispatch_evaluation(&tx, request, ctx, runtime, &job_observations)?;
    tx.commit().map_err(db_write)?;
    Ok(out)
}

fn dispatch_evaluation(
    conn: &Connection,
    request: MemoryEvaluationRequest,
    ctx: &CallCtx,
    runtime: crate::runtime::CallRuntime,
    job_observations: &JobObservationOverrides,
) -> Result<MemoryEvaluationResult, DomainErrorInfo> {
    let now = timeutil::format_iso(runtime.clock_now()?);
    let mut ids = runtime.ids();
    let mut out = MemoryEvaluationResult::default();
    match request {
        MemoryEvaluationRequest::CreateGoalSpec { input } => out.goal_spec = Some(create_goal_spec(conn, input, ctx, &now, &mut ids)?),
        MemoryEvaluationRequest::ActivateGoalSpec { id } => out.goal_spec = Some(activate_goal_spec(conn, &id, ctx)?),
        MemoryEvaluationRequest::GetGoalSpec { id } => out.goal_spec = Some(load_goal_checked(conn, &id, ctx)?),
        MemoryEvaluationRequest::ListGoalSpecs { task_id } => {
            if let Some(task) = task_id.as_deref() { authorize_task(conn, ctx, task)?; }
            let mut goals = list_goal_rows(conn, task_id.as_deref())?;
            if task_id.is_none() { goals.retain(|goal| task_authorized(conn, ctx, &goal.task_id) || actor_can_read(conn, &ctx.actor, &goal.scope)); }
            out.goal_specs = Some(goals);
        }
        MemoryEvaluationRequest::RecordProgress { input } => out.progress_state = Some(record_progress(conn, input, ctx, &now, &mut ids)?),
        MemoryEvaluationRequest::ListProgress { task_id, batch_id, limit } => {
            if let Some(task) = task_id.as_deref() { authorize_task(conn, ctx, task)?; }
            out.progress_states = Some(list_progress(conn, task_id.as_deref(), batch_id.as_deref(), limit.unwrap_or(200).clamp(1, 1000), ctx)?);
        }
        MemoryEvaluationRequest::EvaluateTask { input } => out.evaluate = Some(evaluate_task(conn, input, ctx, &now, &mut ids)?),
        MemoryEvaluationRequest::GetTaskEvaluation { task_id } => out.evaluation = Some(get_task_evaluation(conn, &task_id, ctx)?),
        MemoryEvaluationRequest::ListEvaluationRuns { filter } => out.evaluation_runs = Some(list_evaluation_runs(conn, &filter, ctx)?),
        MemoryEvaluationRequest::EnqueueEvalJob { input } => out.job = Some(jobs::enqueue_job(conn, input, ctx, &now, &mut ids)?),
        MemoryEvaluationRequest::GetEvalJob { id_or_key } => out.job = Some(jobs::get_job(conn, &id_or_key, ctx)?),
        MemoryEvaluationRequest::ListEvalJobs { filter } => out.jobs = Some(jobs::list_jobs(conn, &filter, ctx)?),
        MemoryEvaluationRequest::ClaimEvalJob { worker_id, lease_ms, kind } => out.job = jobs::claim_job(conn, &worker_id, lease_ms, kind.as_deref(), ctx, &now)?,
        MemoryEvaluationRequest::CompleteEvalJob { id, worker_id, lease_token, result } => out.job = Some(jobs::complete_job(conn, &id, &worker_id, lease_token.as_deref().unwrap_or(""), result, ctx, &now)?),
        MemoryEvaluationRequest::FailEvalJob { id, worker_id, lease_token, error_code, retryable, retry_after_ms } => out.job = Some(jobs::fail_job(conn, &id, &worker_id, lease_token.as_deref().unwrap_or(""), &error_code, retryable, retry_after_ms, ctx, &now)?),
        MemoryEvaluationRequest::RecoverEvalJobs => out.recovered = Some(jobs::recover_jobs(conn, ctx, &now)?),
        MemoryEvaluationRequest::RunEvalJobs { worker_id, max_jobs, lease_ms, kind } => out.run_report = Some(jobs::run_jobs(conn, &worker_id, max_jobs, lease_ms, kind.as_deref(), ctx, &now, &mut ids, job_observations)?),
        MemoryEvaluationRequest::RecordInferenceCost { input } => out.cost = Some(costs::record_cost(conn, input, ctx, &now, &mut ids)?),
        MemoryEvaluationRequest::ListInferenceCosts { filter } => out.costs = Some(costs::list_costs(conn, &filter, ctx)?),
        MemoryEvaluationRequest::InferenceCostSummary { filter } => out.cost_summary = Some(costs::summarize_costs(conn, &filter, ctx)?),
        MemoryEvaluationRequest::RecordStrategyAssessment { input } => out.strategy = Some(strategy::record_strategy(conn, input, ctx, &now, &mut ids)?),
        MemoryEvaluationRequest::ListStrategyAssessments { task_id, limit } => {
            if let Some(task) = task_id.as_deref() { authorize_task(conn, ctx, task)?; }
            out.strategies = Some(strategy::list_strategies_visible(conn, task_id.as_deref(), limit.unwrap_or(200).clamp(1, 1000), ctx)?);
        }
        MemoryEvaluationRequest::RecordStepAssessment { input } => {
            out.step_assessment = Some(record_step_assessment(conn, input, ctx, &now, &mut ids)?);
        }
        MemoryEvaluationRequest::ListStepAssessments { task_id, batch_id, limit } => {
            out.step_assessments = Some(list_step_assessments(conn, &task_id, batch_id.as_deref(), limit.unwrap_or(200).clamp(1, 1000), ctx)?);
        }
    }
    Ok(out)
}
