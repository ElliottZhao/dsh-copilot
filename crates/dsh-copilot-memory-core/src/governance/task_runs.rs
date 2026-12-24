//! Classification and lineage derivation for host-observed activation runs. The host adapter sends
//! raw facts; whether a run succeeded and how it is placed in the task tree are decided here.
use crate::error::{self, error};
use crate::governance::tasks::record_task_experience;
use crate::runtime::{CallRuntime, JobControl};
use crate::safety::bounded_text;
use crate::scopes::{actor_can_write, parse_scope_kind, scope_kind_str, validate_scope};
use crate::timeutil;
use dsh_copilot_contracts::core::{CallCtx, ScopeKind, ScopeRef};
use dsh_copilot_contracts::error::{DomainErrorCode, DomainErrorInfo};
use dsh_copilot_contracts::memory::{
    MemoryGovernResult, TaskExperienceInput, TaskExperienceLineage, TaskRunInput, TaskRunOrigin, TaskRunPhase,
};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};

/// Closed success vocabulary. Matching is exact after trim + ASCII lowercase; substrings such as
/// incomplete, unsuccessful or not_complete must never become successful experience.
const SUCCESS_STOP_REASONS: &[&str] = &["complete", "completed", "success", "succeeded", "end_turn", "end-turn"];

pub(crate) fn classify_stop_reason(stop_reason: &str) -> &'static str {
    let normalized = stop_reason.trim().to_ascii_lowercase();
    if SUCCESS_STOP_REASONS.contains(&normalized.as_str()) { "success" } else { "negative_candidate" }
}

fn root_position(task_id: &str) -> (Option<&str>, Option<i64>) {
    let Some((root_session, raw_turn)) = task_id.rsplit_once(":turn:") else { return (None, None); };
    if root_session.trim().is_empty() { return (None, None); }
    match raw_turn.parse::<i64>() {
        Ok(turn) if turn >= 0 => (Some(root_session), Some(turn)),
        _ => (None, None),
    }
}

fn origin_str(origin: TaskRunOrigin) -> &'static str {
    match origin { TaskRunOrigin::MainAgent => "main_agent", TaskRunOrigin::LocalSubagent => "local_subagent", TaskRunOrigin::ExternalAgent => "external_agent" }
}
fn origin_from_str(value: &str) -> TaskRunOrigin {
    match value { "main_agent" => TaskRunOrigin::MainAgent, "local_subagent" => TaskRunOrigin::LocalSubagent, _ => TaskRunOrigin::ExternalAgent }
}
fn source_kind(origin: TaskRunOrigin) -> &'static str { origin_str(origin) }

fn resolve_origin(input: &TaskRunInput) -> Result<TaskRunOrigin, DomainErrorInfo> {
    let origin = input.origin.unwrap_or(if input.local { TaskRunOrigin::LocalSubagent } else { TaskRunOrigin::ExternalAgent });
    match origin {
        TaskRunOrigin::LocalSubagent if !input.local => return Err(error::invalid("local_subagent task runs require local=true from the host")),
        TaskRunOrigin::MainAgent | TaskRunOrigin::ExternalAgent if input.local => return Err(error::invalid("main-agent and external task runs require local=false")),
        _ => {},
    }
    Ok(origin)
}

#[derive(Clone)]
struct LineageRow {
    child_session_id: String,
    run_id: String,
    task_id: String,
    parent_session_id: String,
    parent_run_id: Option<String>,
    root_session_id: String,
    root_turn: i64,
    depth: u32,
    ancestor_run_ids: Vec<String>,
    activation_index: u32,
    provider: String,
    origin: TaskRunOrigin,
    project_id: Option<String>,
    scope: Option<ScopeRef>,
    started_at: String,
}

const LINEAGE_COLUMNS: &str = "child_session_id, run_id, task_id, parent_session_id, parent_run_id, root_session_id, root_turn, depth, ancestor_run_ids_json, activation_index, provider, origin, project_id, scope_type, scope_id, started_at";

fn scope_parts(scope: &Option<ScopeRef>) -> (Option<String>, Option<String>) {
    match scope {
        Some(scope) => (Some(scope_kind_str(scope.kind).to_string()), Some(scope.id.clone())),
        None => (None, None),
    }
}
fn scope_from_parts(kind: Option<String>, id: Option<String>) -> Option<ScopeRef> {
    match (kind, id) {
        (Some(kind), Some(id)) if !kind.trim().is_empty() && !id.trim().is_empty() => Some(ScopeRef { kind: parse_scope_kind(&kind), id }),
        _ => None,
    }
}

fn lineage_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<LineageRow> {
    let ancestors_json: String = row.get(8)?;
    let origin: String = row.get(11)?;
    let scope_type: Option<String> = row.get(13)?;
    let scope_id: Option<String> = row.get(14)?;
    Ok(LineageRow {
        child_session_id: row.get(0)?, run_id: row.get(1)?, task_id: row.get(2)?,
        parent_session_id: row.get(3)?, parent_run_id: row.get(4)?,
        root_session_id: row.get(5)?, root_turn: row.get(6)?, depth: row.get(7)?,
        ancestor_run_ids: serde_json::from_str(&ancestors_json).unwrap_or_default(),
        activation_index: row.get(9)?, provider: row.get(10)?, origin: origin_from_str(&origin),
        project_id: row.get(12)?, scope: scope_from_parts(scope_type, scope_id), started_at: row.get(15)?,
    })
}

fn load_lineage_start(conn: &Connection, child: &str, run: &str) -> Result<Option<LineageRow>, DomainErrorInfo> {
    conn.query_row(
        &format!("SELECT {LINEAGE_COLUMNS} FROM task_run_lineage WHERE child_session_id = ?1 AND run_id = ?2"),
        params![child, run], lineage_from_row,
    ).optional().map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger read failed"))
}

fn load_lineage_by_run(conn: &Connection, run: &str) -> Result<Option<LineageRow>, DomainErrorInfo> {
    conn.query_row(
        &format!("SELECT {LINEAGE_COLUMNS} FROM task_run_lineage WHERE run_id = ?1 ORDER BY created_at ASC, child_session_id ASC LIMIT 1"),
        [run], lineage_from_row,
    ).optional().map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger read failed"))
}

/// A parent may have completed before the first child ends in an end-only flow; its finished
/// experience is also an observed lineage source. Started parents are read from the registry.
fn load_completed_parent_lineage(conn: &Connection, run: &str) -> Result<Option<LineageRow>, DomainErrorInfo> {
    let found = conn.query_row(
        "SELECT task_id, parent_session_id, run_id, child_session_id, root_session_id, root_turn, depth, lineage_json, provider, scope_type, scope_id, started_at, project_id FROM task_experiences WHERE run_id = ?1 ORDER BY recorded_at DESC, id ASC LIMIT 1",
        [run], |row| {
            let lineage_json: String = row.get(7)?;
            let lineage = serde_json::from_str::<TaskExperienceLineage>(&lineage_json).ok();
            let scope_type: Option<String> = row.get(9)?;
            let scope_id: Option<String> = row.get(10)?;
            Ok(LineageRow {
                task_id: row.get(0)?, parent_session_id: row.get(1)?, run_id: row.get(2)?,
                child_session_id: row.get(3)?, root_session_id: row.get(4)?, root_turn: row.get(5)?,
                depth: row.get(6)?, ancestor_run_ids: lineage.map(|value| value.ancestor_run_ids).unwrap_or_default(),
                activation_index: 1, provider: row.get(8)?, origin: TaskRunOrigin::LocalSubagent,
                project_id: row.get(12)?, scope: scope_from_parts(scope_type, scope_id), started_at: row.get(11)?,
                parent_run_id: None,
            })
        },
    ).optional().map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger read failed"))?;
    Ok(found)
}

fn load_parent_lineage(conn: &Connection, run: &str) -> Result<Option<LineageRow>, DomainErrorInfo> {
    if let Some(found) = load_lineage_by_run(conn, run)? { return Ok(Some(found)); }
    load_completed_parent_lineage(conn, run)
}

fn resolve_root(input: &TaskRunInput, origin: TaskRunOrigin, parent: Option<&LineageRow>) -> Result<(String, i64), DomainErrorInfo> {
    if let (Some(session), Some(turn)) = root_position(&input.task_id) {
        if !session.trim().is_empty() && turn >= 0 { return Ok((session.to_string(), turn)); }
    }
    if let Some(parent) = parent { return Ok((parent.root_session_id.clone(), parent.root_turn)); }
    if let Some(session) = input.root_session_id.as_deref().map(str::trim).filter(|value| !value.is_empty()) {
        let turn = input.root_turn.unwrap_or(0);
        if turn < 0 { return Err(error::invalid("rootTurn must be a non-negative integer")); }
        return Ok((session.to_string(), turn));
    }
    if origin != TaskRunOrigin::MainAgent {
        let parent_session = input.parent_session_id.trim();
        if !parent_session.is_empty() { return Ok((parent_session.to_string(), 0)); }
        let task = input.task_id.trim();
        if !task.is_empty() { return Ok((task.to_string(), 0)); }
    }
    Err(error::invalid("task run has no observed root session/turn lineage"))
}

fn derive_run_id(input: &TaskRunInput, origin: TaskRunOrigin, root_turn: i64) -> Result<String, DomainErrorInfo> {
    let provided = input.run_id.trim();
    if !provided.is_empty() { return Ok(provided.to_string()); }
    if origin == TaskRunOrigin::MainAgent {
        let child = input.child_session_id.trim();
        let turn = root_position(&input.task_id).1.or(input.root_turn).unwrap_or(root_turn);
        if !child.is_empty() && turn >= 0 { return Ok(format!("main:{child}:turn:{turn}")); }
    }
    Err(error::invalid("task run requires an observed runId"))
}

fn lineage_view(row: &LineageRow) -> Value {
    json!({
        "taskId": row.task_id.clone(), "childSessionId": row.child_session_id.clone(), "runId": row.run_id.clone(),
        "parentSessionId": row.parent_session_id.clone(), "parentRunId": row.parent_run_id.clone(),
        "rootSessionId": row.root_session_id.clone(), "rootTurn": row.root_turn,
        "depth": row.depth, "ancestorRunIds": row.ancestor_run_ids.clone(),
        "activationIndex": row.activation_index, "provider": row.provider.clone(),
        "origin": origin_str(row.origin), "startedAt": row.started_at.clone(),
        "scope": row.scope.as_ref().map(|scope| json!({ "kind": scope_kind_str(scope.kind), "id": scope.id })),
    })
}

fn result(data: Value) -> MemoryGovernResult {
    MemoryGovernResult { ok: true, record: None, records: None, deleted: None, code: None, reason: None, rev: None, audit: None, data: Some(data) }
}

fn register_task_run_start(conn: &mut Connection, input: &TaskRunInput, ctx: &CallCtx, runtime: &CallRuntime, control: &JobControl) -> Result<MemoryGovernResult, DomainErrorInfo> {
    control.checkpoint()?;
    let origin = resolve_origin(input)?;
    if input.task_id.trim().is_empty() || input.child_session_id.trim().is_empty() {
        return Err(error::invalid("task run start requires taskId and childSessionId"));
    }
    if input.task_id.len() > 512 || input.run_id.len() > 512 || input.child_session_id.len() > 512 || input.parent_session_id.len() > 512 || input.task_id.contains('\0') || input.child_session_id.contains('\0') {
        return Err(error::invalid("task run identifiers must be bounded strings"));
    }
    if input.run_id.len() > 512 { return Err(error::invalid("task run identifiers must be bounded strings")); }
    let provider = match input.provider.trim() {
        "" if origin == TaskRunOrigin::ExternalAgent => return Err(error::invalid("external task run start requires an observed provider")),
        "" if origin == TaskRunOrigin::MainAgent => "main-agent",
        value => value,
    };
    if provider.len() > 200 || provider.contains('\0') { return Err(error::invalid("task run provider must be a bounded string")); }
    let parent = match input.parent_run_id.as_deref().map(str::trim).filter(|value| !value.is_empty()) {
        Some(parent_run_id) => Some(load_parent_lineage(conn, parent_run_id)?.ok_or_else(|| error(DomainErrorCode::Unsupported, "parentRunId has no observed task run lineage; refusing to invent ancestry"))?),
        None => None,
    };
    let (root_session_id, root_turn) = resolve_root(input, origin, parent.as_ref())?;
    let run_id = derive_run_id(input, origin, root_turn)?;
    if let Some(existing) = load_lineage_start(conn, &input.child_session_id, &run_id)? {
        return Ok(result(json!({ "registered": false, "lineage": lineage_view(&existing) })));
    }
    let (depth, ancestor_run_ids) = match parent.as_ref() {
        Some(parent) => {
            let mut ancestors = parent.ancestor_run_ids.clone();
            ancestors.push(parent.run_id.clone());
            ancestors.truncate(32);
            (parent.depth.saturating_add(1).max(1), ancestors)
        }
        None => (1, Vec::new()),
    };
    let activation_index: u32 = {
        let count: i64 = conn.query_row("SELECT COUNT(*) FROM task_run_lineage WHERE child_session_id = ?1", [&input.child_session_id], |row| row.get(0))
            .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger read failed"))?;
        (count.max(0) as u32).saturating_add(1)
    };
    let scope = if let Some(scope) = input.scope.as_ref() {
        validate_scope(scope)?;
        if !actor_can_write(conn, &ctx.actor, scope) {
            return Err(error::forbidden("requested scope is not authorized for task experience"));
        }
        Some(scope.clone())
    } else { None };
    let now_dt = runtime.clock_now()?;
    let now = timeutil::format_iso(now_dt);
    let started_at = if input.started_at.trim().is_empty() { now.clone() } else { input.started_at.clone() };
    let row = LineageRow {
        child_session_id: input.child_session_id.clone(), run_id: run_id.clone(), task_id: input.task_id.clone(),
        parent_session_id: input.parent_session_id.clone(),
        parent_run_id: Some(parent.as_ref().map(|entry| entry.run_id.clone()).unwrap_or_else(|| input.parent_run_id.clone().unwrap_or_default())).filter(|value| !value.is_empty()),
        root_session_id, root_turn, depth, ancestor_run_ids, activation_index, provider: provider.to_string(),
        origin, project_id: input.project_id.clone(), scope, started_at: started_at.clone(),
    };
    let (scope_type, scope_id) = scope_parts(&row.scope);
    control.checkpoint()?;
    conn.execute(
        "INSERT INTO task_run_lineage(child_session_id, run_id, task_id, parent_session_id, parent_run_id, root_session_id, root_turn, depth, ancestor_run_ids_json, activation_index, provider, origin, project_id, scope_type, scope_id, started_at, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?17)",
        params![row.child_session_id, row.run_id, row.task_id, row.parent_session_id, row.parent_run_id, row.root_session_id, row.root_turn, row.depth, serde_json::to_string(&row.ancestor_run_ids).unwrap_or_else(|_| "[]".into()), row.activation_index, row.provider, origin_str(row.origin), row.project_id, scope_type, scope_id, row.started_at, now],
    ).map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    Ok(result(json!({ "registered": true, "lineage": lineage_view(&row) })))
}

pub(crate) fn derive_task_experience_input(conn: &Connection, input: &TaskRunInput, runtime: &CallRuntime) -> Result<TaskExperienceInput, DomainErrorInfo> {
    let now_dt = runtime.clock_now()?;
    let now = timeutil::format_iso(now_dt);
    let origin = resolve_origin(input)?;
    let raw_run_id = input.run_id.trim().to_string();
    if !raw_run_id.is_empty() {
        if let Some(start) = load_lineage_start(conn, &input.child_session_id, &raw_run_id)? {
            return end_from_lineage(input, &start, origin, &now);
        }
    }
    let parent = match input.parent_run_id.as_deref().map(str::trim).filter(|value| !value.is_empty()) {
        Some(parent_run_id) => Some(load_parent_lineage(conn, parent_run_id)?.ok_or_else(|| error(DomainErrorCode::Unsupported, "parentRunId has no observed task run lineage; refusing to invent ancestry"))?),
        None => None,
    };
    let (root_session_id, root_turn) = resolve_root(input, origin, parent.as_ref())?;
    let run_id = derive_run_id(input, origin, root_turn)?;
    if run_id != raw_run_id {
        if let Some(start) = load_lineage_start(conn, &input.child_session_id, &run_id)? {
            return end_from_lineage(input, &start, origin, &now);
        }
    }
    if input.task_id.trim().is_empty() { return Err(error::invalid("task run requires taskId")); }
    if input.child_session_id.trim().is_empty() { return Err(error::invalid("task run requires childSessionId")); }
    if input.task_id.len() > 512 || run_id.len() > 512 || input.child_session_id.len() > 512 || input.task_id.contains('\0') {
        return Err(error::invalid("task run identifiers must be bounded strings"));
    }
    let provider = if !input.provider.trim().is_empty() { input.provider.trim().to_string() }
        else if origin == TaskRunOrigin::MainAgent { "main-agent".to_string() }
        else if origin == TaskRunOrigin::ExternalAgent { return Err(error::invalid("external task run requires an observed provider")); }
        else { String::new() };
    let (depth, ancestor_run_ids) = match parent.as_ref() {
        Some(parent) => {
            let mut ancestors = parent.ancestor_run_ids.clone();
            ancestors.push(parent.run_id.clone());
            ancestors.truncate(32);
            (parent.depth.saturating_add(1).max(1), ancestors)
        }
        None => (1, Vec::new()),
    };
    let activation_index: u32 = {
        let count: i64 = conn.query_row("SELECT COUNT(*) FROM task_experiences WHERE child_session_id = ?1", [&input.child_session_id], |row| row.get(0))
            .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger read failed"))?;
        (count.max(0) as u32).saturating_add(1)
    };
    let started_at = if input.started_at.trim().is_empty() { now.clone() } else { input.started_at.clone() };
    let row = LineageRow {
        child_session_id: input.child_session_id.clone(), run_id, task_id: input.task_id.clone(),
        parent_session_id: input.parent_session_id.clone(), parent_run_id: input.parent_run_id.clone(),
        root_session_id, root_turn, depth, ancestor_run_ids, activation_index, provider, origin,
        project_id: input.project_id.clone(), scope: input.scope.clone(), started_at,
    };
    Ok(experience_input_from_lineage(input, &row, &now))
}

fn end_from_lineage(input: &TaskRunInput, start: &LineageRow, origin: TaskRunOrigin, now: &str) -> Result<TaskExperienceInput, DomainErrorInfo> {
    if !input.task_id.trim().is_empty() && input.task_id != start.task_id {
        return Err(error::invalid("taskId does not match the recorded task run start"));
    }
    if !input.parent_session_id.trim().is_empty() && input.parent_session_id != start.parent_session_id {
        return Err(error::invalid("parentSessionId does not match the recorded task run start"));
    }
    if input.origin.is_some_and(|value| value != start.origin) {
        return Err(error::invalid("origin does not match the recorded task run start"));
    }
    if input.origin.is_none() && origin != start.origin {
        return Err(error::invalid("local flag does not match the recorded task run start origin"));
    }
    if let Some(scope) = input.scope.as_ref() {
        validate_scope(scope)?;
        if start.scope.as_ref() != Some(scope) {
            return Err(error::invalid("scope does not match the recorded task run start"));
        }
    }
    Ok(experience_input_from_lineage(input, start, now))
}

fn experience_input_from_lineage(input: &TaskRunInput, row: &LineageRow, now: &str) -> TaskExperienceInput {
    let stop_reason = if input.stop_reason.trim().is_empty() { "unknown" } else { input.stop_reason.trim() };
    let outcome = classify_stop_reason(stop_reason);
    let negative = outcome == "negative_candidate";
    let fallback = match row.origin {
        TaskRunOrigin::LocalSubagent => format!("subagent run ended: {}", bounded_text(stop_reason, 80)),
        TaskRunOrigin::MainAgent => format!("main-agent run ended: {}", bounded_text(stop_reason, 80)),
        TaskRunOrigin::ExternalAgent => format!("external task run ended: {}", bounded_text(stop_reason, 80)),
    };
    let result_summary = if input.result_summary.trim().is_empty() { fallback } else { input.result_summary.clone() };
    let ended_at = input.ended_at.clone().unwrap_or_else(|| now.to_string());
    let has_verification = input.verification_run_ids.as_ref().is_some_and(|values| !values.is_empty());
    let outcome_class = if negative { "failed".to_string() } else if row.origin == TaskRunOrigin::MainAgent && has_verification { "verified_success".to_string() } else { "completed_unverified".to_string() };
    let default_intent = match row.origin { TaskRunOrigin::LocalSubagent => "subagent", TaskRunOrigin::MainAgent => "main-agent", TaskRunOrigin::ExternalAgent => "external-task" };
    let intent = input.intent.as_deref().map(str::trim).filter(|value| !value.is_empty()).unwrap_or(default_intent).to_string();
    TaskExperienceInput {
        lineage: TaskExperienceLineage {
            task_id: row.task_id.clone(), root_session_id: row.root_session_id.clone(), root_turn: row.root_turn,
            parent_session_id: row.parent_session_id.clone(), child_session_id: row.child_session_id.clone(),
            run_id: row.run_id.clone(), provider: row.provider.clone(), depth: row.depth,
            ancestor_run_ids: row.ancestor_run_ids.clone(), activation_index: row.activation_index,
        },
        task_id: row.task_id.clone(), project_id: row.project_id.clone(), scope: row.scope.clone(),
        child_session_id: row.child_session_id.clone(), run_id: row.run_id.clone(), provider: row.provider.clone(),
        stop_reason: stop_reason.to_string(), outcome: outcome.to_string(), result_summary,
        validated_findings: input.validated_findings.clone(), failure_modes: input.failure_modes.clone(),
        lessons: input.lessons.clone(), evidence_refs: input.evidence_refs.clone(),
        started_at: row.started_at.clone(), ended_at,
        recorded_at: input.recorded_at.clone().or_else(|| Some(now.to_string())),
        source_kind: Some(source_kind(row.origin).to_string()), intent: Some(intent),
        outcome_class: Some(outcome_class), verification_run_ids: input.verification_run_ids.clone(),
    }
}

pub(crate) fn record_task_run(conn: &mut Connection, input: &TaskRunInput, ctx: &CallCtx, runtime: &CallRuntime, control: &JobControl) -> Result<MemoryGovernResult, DomainErrorInfo> {
    match input.phase.unwrap_or(TaskRunPhase::Ended) {
        TaskRunPhase::Started => register_task_run_start(conn, input, ctx, runtime, control),
        TaskRunPhase::Ended => {
            control.checkpoint()?;
            let derived = derive_task_experience_input(conn, input, runtime)?;
            record_task_experience(conn, &derived, ctx, runtime, control)
        }
    }
}
