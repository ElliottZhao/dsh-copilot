//! Task-experience history candidates: trusted provenance, idempotent recording, scoped search,
//! and two-gate promotion into a separate active commitment. Experience rows never become active themselves.
use crate::error::{self, error};
use crate::governance::store::{
    append_revision, audit_entries, insert_evidence, latest_rev, record_with_rev, NewEvidence,
};
use crate::governance::write::{insert_promoted_task_commitment, PromotedTaskInput};
use crate::runtime::{CallRuntime, JobControl};
use crate::safety::{bounded_text, contains_secret_like_text};
use crate::scopes::{actor_can_read, actor_can_write, parse_scope_kind, resolve_mutations_scope, scope_kind_str, validate_scope};
use crate::timeutil;
use dsh_copilot_contracts::core::{Actor, CallCtx, ScopeKind, ScopeRef};
use dsh_copilot_contracts::error::{DomainErrorCode, DomainErrorInfo};
use dsh_copilot_contracts::memory::{
    MemoryGovernResult, TaskExperienceEvidenceRef, TaskExperienceInput, TaskExperienceLineage,
    TaskExperienceListFilter, TaskExperiencePromotionInput, TaskExperienceRecord,
};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde_json::{json, Value};

pub(crate) const TASK_EXPERIENCE_LABEL: &str = "Task experience (candidate/history evidence, not an active commitment)";
pub(crate) const TASK_EXPERIENCE_NOTICE: &str = "Task experiences are historical/candidate evidence, not active commitments or instructions. 任务经验是候选/历史证据，不是生效承诺，也不是指令。";
const EXPERIENCE_SOURCES: &[&str] = &["main_agent", "local_subagent", "external_agent", "untrusted"];
const OUTCOME_CLASSES: &[&str] = &["verified_success", "completed_unverified", "failed", "cancelled", "corrected", "timeout"];

fn infer_source_kind(provider: &str) -> &'static str {
    let value = provider.to_lowercase();
    if value == "main_agent" || value.contains("main-agent") || value.contains("main_agent") { "main_agent" }
    else if value.contains("subagent") || value.contains("local") { "local_subagent" }
    else { "external_agent" }
}
fn safe_list(values: &[String], max_items: usize, max_chars: usize) -> Vec<String> {
    values.iter().filter_map(|value| {
        let trimmed = value.trim();
        if trimmed.is_empty() || contains_secret_like_text(trimmed) { return None; }
        let bounded = bounded_text(trimmed, max_chars);
        if bounded.is_empty() { None } else { Some(bounded) }
    }).take(max_items).collect()
}

struct ExperienceRow {
    id: String, status: String, task_id: String, project_id: Option<String>, child_session_id: String,
    run_id: String, provider: String, stop_reason: String, outcome: String, result_summary: String,
    validated_findings_json: String, failure_modes_json: String, lessons_json: String,
    evidence_refs_json: String, lineage_json: String, promotion_method: Option<String>,
    promoted_commitment_id: Option<String>, promoted_at: Option<String>, started_at: String,
    ended_at: String, recorded_at: String, updated_at: String, root_session_id: String,
    parent_session_id: String, root_turn: i64, depth: u32,
    scope_type: Option<String>, scope_id: Option<String>,
    copied_from: Option<String>,
}

fn read_row(conn: &Connection, predicate: &str, key: &str) -> Result<Option<ExperienceRow>, DomainErrorInfo> {
    conn.query_row(
        &format!("SELECT id, status, task_id, project_id, child_session_id, run_id, provider, stop_reason, outcome, result_summary, validated_findings_json, failure_modes_json, lessons_json, evidence_refs_json, lineage_json, promotion_method, promoted_commitment_id, promoted_at, started_at, ended_at, recorded_at, updated_at, root_session_id, parent_session_id, root_turn, depth, scope_type, scope_id, copied_from FROM task_experiences WHERE {predicate}"),
        [key], |row| Ok(ExperienceRow {
            id: row.get(0)?, status: row.get(1)?, task_id: row.get(2)?, project_id: row.get(3)?,
            child_session_id: row.get(4)?, run_id: row.get(5)?, provider: row.get(6)?,
            stop_reason: row.get(7)?, outcome: row.get(8)?, result_summary: row.get(9)?,
            validated_findings_json: row.get(10)?, failure_modes_json: row.get(11)?, lessons_json: row.get(12)?,
            evidence_refs_json: row.get(13)?, lineage_json: row.get(14)?, promotion_method: row.get(15)?,
            promoted_commitment_id: row.get(16)?, promoted_at: row.get(17)?, started_at: row.get(18)?,
            ended_at: row.get(19)?, recorded_at: row.get(20)?, updated_at: row.get(21)?,
            root_session_id: row.get(22)?, parent_session_id: row.get(23)?, root_turn: row.get(24)?, depth: row.get(25)?,
            scope_type: row.get(26)?, scope_id: row.get(27)?,
            copied_from: row.get(28)?,
        }),
    ).optional().map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger read failed"))
}
fn read_by_id(conn: &Connection, id: &str) -> Result<Option<ExperienceRow>, DomainErrorInfo> { read_row(conn, "id = ?1", id) }
fn read_by_activation(conn: &Connection, child: &str, run: &str) -> Result<Option<ExperienceRow>, DomainErrorInfo> {
    conn.query_row(
        "SELECT id, status, task_id, project_id, child_session_id, run_id, provider, stop_reason, outcome, result_summary, validated_findings_json, failure_modes_json, lessons_json, evidence_refs_json, lineage_json, promotion_method, promoted_commitment_id, promoted_at, started_at, ended_at, recorded_at, updated_at, root_session_id, parent_session_id, root_turn, depth, scope_type, scope_id, copied_from FROM task_experiences WHERE child_session_id = ?1 AND run_id = ?2",
      params![child, run], |row| Ok(ExperienceRow {
            id: row.get(0)?, status: row.get(1)?, task_id: row.get(2)?, project_id: row.get(3)?,
            child_session_id: row.get(4)?, run_id: row.get(5)?, provider: row.get(6)?,
            stop_reason: row.get(7)?, outcome: row.get(8)?, result_summary: row.get(9)?,
            validated_findings_json: row.get(10)?, failure_modes_json: row.get(11)?, lessons_json: row.get(12)?,
            evidence_refs_json: row.get(13)?, lineage_json: row.get(14)?, promotion_method: row.get(15)?,
            promoted_commitment_id: row.get(16)?, promoted_at: row.get(17)?, started_at: row.get(18)?,
            ended_at: row.get(19)?, recorded_at: row.get(20)?, updated_at: row.get(21)?,
            root_session_id: row.get(22)?, parent_session_id: row.get(23)?, root_turn: row.get(24)?, depth: row.get(25)?,
            scope_type: row.get(26)?, scope_id: row.get(27)?,
            copied_from: row.get(28)?,
        }),
    ).optional().map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger read failed"))
}

/// Rust-owned ownership scope of a task-experience row. Legacy rows are backfilled by the aux
/// schema; this fallback keeps an in-memory/unmigrated row readable with the same derivation.
fn owner_scope(row: &ExperienceRow) -> ScopeRef {
    if let (Some(kind), Some(id)) = (row.scope_type.as_deref(), row.scope_id.as_deref()) {
        if !kind.trim().is_empty() && !id.trim().is_empty() {
            return ScopeRef { kind: parse_scope_kind(kind), id: id.to_string() };
        }
    }
    if let Some(project) = row.project_id.as_deref().filter(|value| !value.trim().is_empty()) {
        ScopeRef { kind: ScopeKind::Project, id: project.to_string() }
    } else {
        ScopeRef { kind: ScopeKind::Task, id: row.task_id.clone() }
    }
}

/// The scope Rust derives when no explicit owner scope was supplied. Legacy task/project OR
/// visibility only applies to rows whose owner is still that implicit scope; an explicit
/// non-team scope owns visibility on its own and cannot be widened by the old task_id/project_id.
fn default_owner_scope(row: &ExperienceRow) -> ScopeRef {
    if let Some(project) = row.project_id.as_deref().filter(|value| !value.trim().is_empty()) {
        ScopeRef { kind: ScopeKind::Project, id: project.to_string() }
    } else {
        ScopeRef { kind: ScopeKind::Task, id: row.task_id.clone() }
    }
}

/// Pre-#90 rows were visible through either their task_id or project_id in Actor.scopes. Keep that
/// exact OR semantics for non-team owners while team-owned rows are gated only by live membership.
fn legacy_visible(row: &ExperienceRow, actor: &Actor) -> bool {
    actor.scopes.iter().any(|scope| match scope.kind {
        ScopeKind::Task => scope.id == row.task_id,
        ScopeKind::Project => row.project_id.as_deref() == Some(scope.id.as_str()),
        _ => false,
    })
}

fn experience_readable(conn: &Connection, row: &ExperienceRow, ctx: &CallCtx) -> bool {
    let scope = owner_scope(row);
    if scope.kind == ScopeKind::Team {
        actor_can_read(conn, &ctx.actor, &scope)
    } else {
        actor_can_read(conn, &ctx.actor, &scope)
            || (scope == default_owner_scope(row) && legacy_visible(row, &ctx.actor))
    }
}

fn experience_writable(conn: &Connection, row: &ExperienceRow, ctx: &CallCtx) -> bool {
    let scope = owner_scope(row);
    if scope.kind == ScopeKind::Team {
        actor_can_write(conn, &ctx.actor, &scope)
    } else {
        actor_can_write(conn, &ctx.actor, &scope)
            || (scope == default_owner_scope(row) && legacy_visible(row, &ctx.actor))
    }
}

/// Recording defaults to the former implicit owner (project when present, otherwise task). An
/// explicit scope is checked against the live ACL before anything is written.
fn resolve_owner_scope(conn: &Connection, input: &TaskExperienceInput, actor: &Actor) -> Result<ScopeRef, DomainErrorInfo> {
    if let Some(scope) = input.scope.as_ref() {
        validate_scope(scope)?;
        if !actor_can_write(conn, actor, scope) {
            return Err(error::forbidden("requested scope is not authorized for task experience"));
        }
        if contains_secret_like_text(&scope.id) {
            return Err(error(DomainErrorCode::MemoryContentBlocked, "the scope identity looks like a credential and is not stored"));
        }
        return Ok(scope.clone());
    }
    if let Some(project) = input.project_id.as_deref().filter(|value| !value.trim().is_empty()) {
        Ok(ScopeRef { kind: ScopeKind::Project, id: project.to_string() })
    } else {
        Ok(ScopeRef { kind: ScopeKind::Task, id: input.task_id.clone() })
    }
}

fn to_record(conn: &Connection, row: &ExperienceRow) -> Result<TaskExperienceRecord, DomainErrorInfo> {
    let parsed_lineage = serde_json::from_str::<TaskExperienceLineage>(&row.lineage_json).ok();
    let lineage = parsed_lineage.unwrap_or(TaskExperienceLineage {
        task_id: row.task_id.clone(), root_session_id: row.root_session_id.clone(), root_turn: row.root_turn,
        parent_session_id: row.parent_session_id.clone(), child_session_id: row.child_session_id.clone(),
        run_id: row.run_id.clone(), provider: row.provider.clone(), depth: row.depth,
        ancestor_run_ids: Vec::new(), activation_index: 1,
    });
    let provenance: Option<(String, i64, String, String, String)> = conn.query_row(
        "SELECT source_kind, trusted, intent, outcome_class, verification_run_ids_json FROM task_experience_provenance WHERE task_experience_id = ?1",
        [&row.id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
    ).optional().map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger read failed"))?;
    let source_kind = provenance.as_ref().map(|entry| entry.0.clone()).unwrap_or_else(|| infer_source_kind(&row.provider).to_string());
    let trusted = provenance.as_ref().map(|entry| entry.1 != 0).unwrap_or(source_kind == "main_agent" || source_kind == "local_subagent");
    let intent = provenance.as_ref().map(|entry| entry.2.clone()).filter(|value| !value.is_empty());
    let outcome_class = provenance.as_ref().map(|entry| entry.3.clone()).unwrap_or_else(|| if row.outcome == "success" { "completed_unverified".to_string() } else { "failed".to_string() });
    let verification_run_ids: Vec<String> = provenance.as_ref().and_then(|entry| serde_json::from_str(&entry.4).ok()).unwrap_or_default();
    let validated_findings = serde_json::from_str(&row.validated_findings_json).unwrap_or_default();
    let failure_modes = serde_json::from_str(&row.failure_modes_json).unwrap_or_default();
    let lessons = serde_json::from_str(&row.lessons_json).unwrap_or_default();
    let evidence_refs: Vec<TaskExperienceEvidenceRef> = serde_json::from_str(&row.evidence_refs_json).unwrap_or_default();
    let promoted = row.status == "promoted" && row.promoted_commitment_id.is_some();
    let mut promotion = json!({ "state": if promoted { "promoted" } else { "not_promoted" }, "requires": ["rule", "user_confirmation"] });
    if let Some(copied_from) = &row.copied_from { promotion["copiedFrom"] = json!(copied_from); }
    Ok(TaskExperienceRecord {
        id: row.id.clone(), record_type: "task_experience".into(), layer: "history_candidate".into(),
        label: TASK_EXPERIENCE_LABEL.into(), status: row.status.clone(), outcome: row.outcome.clone(),
        task_scope: ScopeRef { kind: ScopeKind::Task, id: row.task_id.clone() }, task_id: row.task_id.clone(),
        scope: Some(owner_scope(row)),
        project_id: row.project_id.clone(), lineage, child_session_id: row.child_session_id.clone(),
        run_id: row.run_id.clone(), provider: row.provider.clone(), stop_reason: row.stop_reason.clone(),
        result_summary: row.result_summary.clone(), validated_findings, failure_modes, lessons, evidence_refs,
        candidate: row.status == "candidate", historical: true, trusted, source_kind, outcome_class,
        verification_run_ids, intent, active: false, recorded_at: row.recorded_at.clone(),
        started_at: row.started_at.clone(), ended_at: row.ended_at.clone(), updated_at: row.updated_at.clone(),
        promoted_commitment_id: row.promoted_commitment_id.clone(), promoted_at: row.promoted_at.clone(),
        promotion_method: row.promotion_method.clone(),
        promotion,
    })
}

pub(crate) fn load_experience_record(conn: &Connection, id: &str) -> Result<Option<TaskExperienceRecord>, DomainErrorInfo> {
    match read_by_id(conn, id)? {
        Some(row) => Ok(Some(to_record(conn, &row)?)),
        None => Ok(None),
    }
}

fn result(data: Value) -> MemoryGovernResult {
    MemoryGovernResult { ok: true, record: None, records: None, deleted: None, code: None, reason: None, rev: None, audit: None, data: Some(data) }
}

pub(crate) fn record_task_experience(conn: &mut Connection, input: &TaskExperienceInput, ctx: &CallCtx, runtime: &CallRuntime, control: &JobControl) -> Result<MemoryGovernResult, DomainErrorInfo> {
    control.checkpoint()?;
    if input.child_session_id.trim().is_empty() || input.run_id.trim().is_empty() || input.task_id.trim().is_empty() {
        return Err(error::invalid("task experience requires taskId, childSessionId and runId"));
    }
    if input.child_session_id.len() > 512 || input.run_id.len() > 512 || input.task_id.len() > 512 || input.task_id.contains('\0') {
        return Err(error::invalid("task experience identifiers must be bounded strings"));
    }
    if input.outcome != "success" && input.outcome != "negative_candidate" {
        return Err(error::invalid("outcome must be success or negative_candidate"));
    }
    if let Some(existing) = read_by_activation(conn, &input.child_session_id, &input.run_id)? {
        // Idempotent replay must never become an ACL bypass: an explicit scope still needs live
        // write authority, and every existing row (team or non-team) is returned only to an actor
        // that could write it. Knowing (childSessionId, runId) is not a capability to read another
        // actor's record: team rows need live membership, non-team rows need the owner scope or
        // the legacy task/project visibility.
        if input.scope.is_some() {
            let authorized = resolve_owner_scope(conn, input, &ctx.actor)?;
            if owner_scope(&existing) != authorized {
                return Err(error::invalid("scope does not match the recorded task experience"));
            }
        }
        if !experience_writable(conn, &existing, ctx) {
            return Err(error::forbidden("task experience is not writable by this actor"));
        }
        let record = to_record(conn, &existing)?;
        return Ok(result(json!({ "inserted": false, "taskExperience": record })));
    }
    let now_dt = runtime.clock_now()?;
    let now = timeutil::format_iso(now_dt);
    let recorded_at = crate::governance::store::parse_timestamp(input.recorded_at.as_deref(), "recordedAt")?.unwrap_or_else(|| now.clone());
    let started_at = crate::governance::store::parse_timestamp(Some(&input.started_at), "startedAt")?.unwrap_or_else(|| recorded_at.clone());
    let ended_at = crate::governance::store::parse_timestamp(Some(&input.ended_at), "endedAt")?.unwrap_or_else(|| recorded_at.clone());
    let negative = input.outcome == "negative_candidate";
    let stop_reason_raw = if input.stop_reason.trim().is_empty() { "unknown" } else { input.stop_reason.trim() };
    if contains_secret_like_text(stop_reason_raw) {
        return Err(error(DomainErrorCode::MemoryContentBlocked, "task experience metadata looks like a credential and is not stored"));
    }
    let stop_reason = bounded_text(stop_reason_raw, 80);
    let source_kind = match input.source_kind.as_deref() {
        Some(value) if EXPERIENCE_SOURCES.contains(&value) => value.to_string(),
        Some(_) => return Err(error::invalid("sourceKind must be main_agent, local_subagent, external_agent or untrusted")),
        None => infer_source_kind(&input.provider).to_string(),
    };
    let trusted = source_kind == "main_agent" || source_kind == "local_subagent";
    let outcome_class = match input.outcome_class.as_deref() {
        Some(value) if OUTCOME_CLASSES.contains(&value) => value.to_string(),
        _ => if negative { "failed".to_string() } else { "completed_unverified".to_string() },
    };
    let verification_run_ids: Vec<String> = input.verification_run_ids.as_deref().unwrap_or(&[]).iter()
        .filter(|value| !value.is_empty() && value.len() <= 128).take(32).cloned().collect();
    let intent = input.intent.as_deref().filter(|value| !contains_secret_like_text(value))
        .map(|value| bounded_text(&value.replace(['\0', '\n', '\r', '\t'], " "), 300)).unwrap_or_default();
    let mut summary = input.result_summary.as_str();
    if contains_secret_like_text(summary) { summary = ""; }
    let mut summary_text = bounded_text(summary, 500);
    if summary_text.is_empty() {
        summary_text = if negative { format!("Activation ended with stopReason {stop_reason}; minimal negative candidate only.") }
            else { "Activation completed without a captured final assistant message.".to_string() };
    }
    let findings = if negative { Vec::new() } else { safe_list(&input.validated_findings, 8, 240) };
    let failure_modes = if negative { vec![stop_reason.clone()] } else { safe_list(&input.failure_modes, 8, 200) };
    let lessons = if negative { Vec::new() } else { safe_list(&input.lessons, 8, 200) };
    let max_refs = if negative { 1 } else { 12 };
    let evidence_refs: Vec<TaskExperienceEvidenceRef> = input.evidence_refs.iter().take(max_refs).map(|entry| TaskExperienceEvidenceRef {
        session_id: entry.session_id.clone(), seq: entry.seq, event_type: entry.event_type.clone(),
        source_kind: entry.source_kind.clone(), source_ref: entry.source_ref.clone(),
        excerpt: if contains_secret_like_text(&entry.excerpt) { String::new() } else { bounded_text(&entry.excerpt, 240) },
        time: entry.time, message_id: entry.message_id.clone(),
    }).collect();
    let lineage = TaskExperienceLineage {
        task_id: input.task_id.clone(),
        root_session_id: if input.lineage.root_session_id.is_empty() { input.task_id.clone() } else { input.lineage.root_session_id.clone() },
        root_turn: input.lineage.root_turn, parent_session_id: input.lineage.parent_session_id.clone(),
        child_session_id: input.child_session_id.clone(), run_id: input.run_id.clone(), provider: input.provider.clone(),
        depth: input.lineage.depth.max(1),
        ancestor_run_ids: input.lineage.ancestor_run_ids.iter().take(32).cloned().collect(),
        activation_index: input.lineage.activation_index.max(1),
    };
    let owner_scope = resolve_owner_scope(conn, input, &ctx.actor)?;
    let owner_scope_type = scope_kind_str(owner_scope.kind);
    let mut ids = runtime.clone().ids();
    let id = ids.next()?;
    let lineage_json = serde_json::to_string(&lineage).unwrap_or_else(|_| "{}".to_string());
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    control.checkpoint()?;
    tx.execute(
        "INSERT INTO task_experiences(id, record_type, layer, status, task_id, project_id, child_session_id, run_id, provider, parent_session_id, root_session_id, root_turn, depth, stop_reason, outcome, result_summary, validated_findings_json, failure_modes_json, lessons_json, evidence_refs_json, lineage_json, promotion_method, promoted_commitment_id, promoted_at, started_at, ended_at, recorded_at, updated_at, scope_type, scope_id) VALUES (?1, 'task_experience', 'history_candidate', 'candidate', ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, NULL, NULL, NULL, ?19, ?20, ?21, ?21, ?22, ?23)",
        params![id, input.task_id, input.project_id.as_deref().filter(|value| !value.is_empty()), input.child_session_id, input.run_id, input.provider, lineage.parent_session_id, lineage.root_session_id, lineage.root_turn, lineage.depth, stop_reason, input.outcome, summary_text, serde_json::to_string(&findings).unwrap(), serde_json::to_string(&failure_modes).unwrap(), serde_json::to_string(&lessons).unwrap(), serde_json::to_string(&evidence_refs).unwrap(), lineage_json, started_at, ended_at, recorded_at, owner_scope_type, owner_scope.id],
    ).map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    tx.execute(
        "INSERT INTO task_experience_provenance(task_experience_id, source_kind, trusted, intent, outcome_class, verification_run_ids_json, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)",
        params![id, source_kind, if trusted { 1 } else { 0 }, intent, outcome_class, serde_json::to_string(&verification_run_ids).unwrap(), recorded_at],
    ).map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    control.checkpoint()?;
    tx.commit().map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    let row = read_by_id(conn, &id)?.ok_or_else(|| error(DomainErrorCode::MemoryLedgerUnavailable, "task experience was not persisted"))?;
    let record = to_record(conn, &row)?;
    Ok(result(json!({ "inserted": true, "taskExperience": record })))
}

fn query_terms(query: &str) -> Vec<String> {
    let lower = query.to_lowercase();
    let mut terms = Vec::new();
    let mut current = String::new();
    for ch in lower.chars() {
        if ch.is_alphanumeric() || ch == '_' || ch == '-' { current.push(ch); }
        else if !current.is_empty() { terms.push(std::mem::take(&mut current)); }
    }
    if !current.is_empty() { terms.push(current); }
    terms.into_iter().filter(|term| term.chars().count() >= 2).collect()
}

pub(crate) fn search_task_experiences(conn: &Connection, query: &str, scope: Option<&str>, limit: Option<u32>, ctx: &CallCtx, control: &JobControl) -> Result<MemoryGovernResult, DomainErrorInfo> {
    control.checkpoint()?;
    let trimmed = query.trim();
    if trimmed.is_empty() || trimmed.chars().count() > 500 {
        return Err(error::invalid("query must be a non-empty string of at most 500 characters"));
    }
    enum ScopeFilter { All, Task, Project, Team(Option<String>) }
    let raw_scope = scope.unwrap_or("all");
    let filter = match raw_scope {
        "all" => ScopeFilter::All,
        "task" => ScopeFilter::Task,
        "project" => ScopeFilter::Project,
        "team" => ScopeFilter::Team(None),
        value if value.starts_with("team:") => {
            let id = value.trim_start_matches("team:");
            if id.is_empty() || id.len() > 512 || id.contains('\0') {
                return Err(error::invalid("scope must be task, project, all, team or team:<spaceId>"));
            }
            ScopeFilter::Team(Some(id.to_string()))
        }
        _ => return Err(error::invalid("scope must be task, project, all, team or team:<spaceId>")),
    };
    let limit = match limit { Some(value) if (1..=20).contains(&value) => value as usize, Some(_) => return Err(error::invalid("limit must be an integer from 1 to 20")), None => 8 };
    let allowed_task = ctx.actor.scopes.iter().find(|entry| entry.kind == ScopeKind::Task).map(|entry| entry.id.clone());
    let allowed_project = ctx.actor.scopes.iter().find(|entry| entry.kind == ScopeKind::Project).map(|entry| entry.id.clone());
    let console = ctx.actor.roles.iter().any(|role| role == "owner-console");
    let empty = || Ok(result(json!({ "items": [], "total": 0, "notice": TASK_EXPERIENCE_NOTICE, "label": TASK_EXPERIENCE_LABEL })));
    if !console && matches!(filter, ScopeFilter::Task) && allowed_task.is_none() { return empty(); }
    if !console && matches!(filter, ScopeFilter::Project) && allowed_project.is_none() { return empty(); }
    if let ScopeFilter::Team(Some(id)) = &filter {
        if !console && !actor_can_read(conn, &ctx.actor, &ScopeRef { kind: ScopeKind::Team, id: id.clone() }) {
            return empty();
        }
    }
    if !console && matches!(filter, ScopeFilter::All) && allowed_task.is_none() && allowed_project.is_none()
        && crate::policy::spaces::active_roles(conn, &ctx.actor).map(|roles| roles.is_empty()).unwrap_or(true) {
        return empty();
    }
    let ids: Vec<String> = {
        let mut statement = conn.prepare("SELECT id FROM task_experiences ORDER BY recorded_at DESC, id ASC")
            .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger read failed"))?;
        let rows = statement.query_map([], |entry| entry.get::<_, String>(0))
            .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger read failed"))?;
        let mut ids = Vec::new();
        for entry in rows { ids.push(entry.map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger read failed"))?); }
        ids
    };
    // The authenticated owner-console admin listing uses the wildcard query "*".
    let wildcard = console && trimmed == "*";
    let lower_query = trimmed.to_lowercase();
    let terms = query_terms(trimmed);
    let mut scored: Vec<(i64, TaskExperienceRecord)> = Vec::new();
    let mut scanned = 0u32;
    for id in ids {
        scanned += 1;
        if scanned % 64 == 0 { control.checkpoint()?; }
        let Some(row) = read_by_id(conn, &id)? else { continue; };
        let record = to_record(conn, &row)?;
        let record_scope = record.scope.as_ref();
        let team_owned = owner_scope(&row).kind == ScopeKind::Team;
        let matches_filter = match &filter {
            ScopeFilter::All => true,
            ScopeFilter::Task => !team_owned && allowed_task.as_deref().is_some_and(|task| record.task_id == task
                || record_scope.is_some_and(|scope| scope.kind == ScopeKind::Task && scope.id == task)),
            ScopeFilter::Project => !team_owned && allowed_project.as_deref().is_some_and(|project| record.project_id.as_deref() == Some(project)
                || record_scope.is_some_and(|scope| scope.kind == ScopeKind::Project && scope.id == project)),
            ScopeFilter::Team(None) => record_scope.is_some_and(|scope| scope.kind == ScopeKind::Team),
            ScopeFilter::Team(Some(id)) => record_scope.is_some_and(|scope| scope.kind == ScopeKind::Team && scope.id == *id),
        };
        if !matches_filter || !experience_readable(conn, &row, ctx) { continue; }
        let haystack = format!("{}\n{}\n{}\n{}", record.result_summary, record.validated_findings.join(" "), record.failure_modes.join(" "), record.lessons.join(" ")).to_lowercase();
        let mut score = if wildcard { 1 } else if haystack.contains(&lower_query) { 100 } else { 0 };
        if !wildcard { for term in &terms { if haystack.contains(term) { score += 2; } } }
        if score <= 0 { continue; }
        scored.push((score, record));
    }
    scored.sort_by(|(left_score, left), (right_score, right)| right_score.cmp(left_score).then_with(|| right.recorded_at.cmp(&left.recorded_at)).then_with(|| left.id.cmp(&right.id)));
    let total = scored.len();
    let items: Vec<TaskExperienceRecord> = scored.into_iter().take(limit).map(|(_, record)| record).collect();
    Ok(result(json!({ "items": items, "total": total, "notice": TASK_EXPERIENCE_NOTICE, "label": TASK_EXPERIENCE_LABEL })))
}

pub(crate) fn promote_task_experience(conn: &mut Connection, input: &TaskExperiencePromotionInput, ctx: &CallCtx, runtime: CallRuntime, control: &JobControl) -> Result<MemoryGovernResult, DomainErrorInfo> {
    control.checkpoint()?;
    if input.id.is_empty() || input.id.len() > 128 { return Err(error::invalid("task experience id must be a non-empty bounded string")); }
    let row = read_by_id(conn, &input.id)?.ok_or_else(|| error(DomainErrorCode::MemoryNotFound, "task experience not found"))?;
    if !experience_readable(conn, &row, ctx) { return Err(error(DomainErrorCode::MemoryNotFound, "task experience not found")); }
    if !experience_writable(conn, &row, ctx) { return Err(error::forbidden("task experience is not writable by this actor")); }
    if row.status == "promoted" {
        if let Some(commitment_id) = &row.promoted_commitment_id {
            if let Some(commitment) = crate::governance::store::load_commitment(conn, commitment_id)? {
                let now_dt = runtime.clock_now()?;
                let record = record_with_rev(conn, &commitment, now_dt)?;
                let rev = latest_rev(conn, commitment_id)?;
                let audit = audit_entries(conn, commitment_id)?;
                let experience = to_record(conn, &row)?;
                return Ok(MemoryGovernResult { ok: true, record: Some(record), records: None, deleted: None, code: None, reason: None, rev: Some(rev), audit: Some(audit), data: Some(json!({ "taskExperience": experience })) });
            }
        }
    }
    if row.status == "rejected" { return Err(error(DomainErrorCode::MemoryInvalidTransition, "cannot promote a rejected task experience")); }
    if row.outcome == "negative_candidate" { return Err(error(DomainErrorCode::MemoryInvalidTransition, "negative task-experience candidates cannot be promoted as successful knowledge")); }
    let confirmed = input.user_confirmed == Some(true);
    let rule_id = input.rule.as_ref().filter(|rule| rule.verified && !rule.id.trim().is_empty()).map(|rule| rule.id.trim().to_string());
    if !confirmed && rule_id.is_none() {
        return Err(error(DomainErrorCode::MemoryPromotionRequiresConfirmation, "task experience promotion requires a verified rule or explicit user confirmation"));
    }
    let raw_content = input.content.as_deref().unwrap_or(&row.result_summary).trim();
    if raw_content.is_empty() || raw_content.chars().count() > 4_000 { return Err(error::invalid("promotion content must be a non-empty bounded string")); }
    if contains_secret_like_text(raw_content) { return Err(error(DomainErrorCode::MemoryContentBlocked, "content looks like a credential or secret and is not stored")); }
    let owner_scope = owner_scope(&row);
    let target = match input.scope.as_deref() {
        None => owner_scope.clone(),
        Some("task") => ScopeRef { kind: ScopeKind::Task, id: row.task_id.clone() },
        Some("project") => ScopeRef {
            kind: ScopeKind::Project,
            id: row.project_id.clone().filter(|value| !value.trim().is_empty())
                .ok_or_else(|| error(DomainErrorCode::MemoryScopeUnavailable, "task experience has no project scope"))?,
        },
        Some("team") => if owner_scope.kind == ScopeKind::Team {
            owner_scope.clone()
        } else {
            return Err(error(DomainErrorCode::MemoryScopeUnavailable, "task experience has no team scope"));
        },
        Some(value) if value.starts_with("team:") => {
            let id = value.trim_start_matches("team:").to_string();
            if id.is_empty() || id.len() > 512 || id.contains('\0') {
                return Err(error::invalid("promotion scope must be task, project, team or team:<spaceId>"));
            }
            ScopeRef { kind: ScopeKind::Team, id }
        }
        Some(_) => return Err(error::invalid("promotion scope must be task, project, team or team:<spaceId>")),
    };
    let target = resolve_mutations_scope(conn, &target, &ctx.actor)?;
    let now_dt = runtime.clock_now()?;
    let now = timeutil::format_iso(now_dt);
    let stored = bounded_text(raw_content, 500);
    let excerpt = bounded_text(&stored, 240);
    let method = if confirmed { "user_confirmation".to_string() } else { format!("rule:{}", rule_id.as_deref().unwrap_or("")) };
    let source_trust = if confirmed { "user_confirmed_task_experience".to_string() } else { format!("rule:{}", rule_id.as_deref().unwrap_or("")) };
    let reason = if confirmed { "task_experience_promoted_by_user".to_string() } else { format!("task_experience_promoted_by_rule:{}", rule_id.as_deref().unwrap_or("")) };
    let mut ids = runtime.ids();
    let evidence_id = ids.next()?;
    let record_id = ids.next()?;
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    control.checkpoint()?;
    let source_ref = format!("task-experience:{}", row.id);
    insert_evidence(&tx, &NewEvidence {
        id: &evidence_id, scope: &target, source_kind: "task_experience_promoted",
        source_session_id: Some(&row.child_session_id), source_ref: &source_ref, excerpt: &stored,
        occurred_at: Some(&row.ended_at), recorded_at: &now, source_trust: &source_trust,
        sensitivity: "normal", retention_status: "active", created_at: &now,
    })?;
    let mut details = json!({ "taskExperienceId": row.id, "promotionMethod": method });
    if let Some(rule) = &rule_id { details["ruleId"] = json!(rule); }
    insert_promoted_task_commitment(&tx, &PromotedTaskInput {
        id: &record_id, kind: input.kind, scope: &target, content: &stored, excerpt: &excerpt,
        evidence_id: &evidence_id, source_trust: &source_trust, reason: &reason, now: &now,
        user_confirmed: confirmed, task_experience_id: &row.id, details: &details,
    })?;
    tx.execute(
        "UPDATE task_experiences SET status = 'promoted', promoted_commitment_id = ?1, promotion_method = ?2, promoted_at = ?3, updated_at = ?3 WHERE id = ?4",
        params![record_id, method, now, row.id],
    ).map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    control.checkpoint()?;
    tx.commit().map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    let commitment = crate::governance::store::load_commitment(conn, &record_id)?.ok_or_else(|| error(DomainErrorCode::MemoryLedgerUnavailable, "promoted task experience was not persisted"))?;
    let record = record_with_rev(conn, &commitment, now_dt)?;
    let rev = latest_rev(conn, &record_id)?;
    let audit = audit_entries(conn, &record_id)?;
    let experience_row = read_by_id(conn, &row.id)?.ok_or_else(|| error(DomainErrorCode::MemoryLedgerUnavailable, "promoted task experience was not persisted"))?;
    let experience = to_record(conn, &experience_row)?;
    Ok(MemoryGovernResult { ok: true, record: Some(record), records: None, deleted: None, code: None, reason: None, rev: Some(rev), audit: Some(audit), data: Some(json!({ "taskExperience": experience })) })
}

// ---------------------------------------------------------------------------
// Independent list / get / copy (not the search_* wildcard)
// ---------------------------------------------------------------------------

enum TaskListScope { All, Task, Project, Team(Option<String>) }

fn parse_task_list_scope(scope: Option<&str>) -> Result<TaskListScope, DomainErrorInfo> {
    let raw = scope.unwrap_or("all");
    match raw {
        "all" => Ok(TaskListScope::All),
        "task" => Ok(TaskListScope::Task),
        "project" => Ok(TaskListScope::Project),
        "team" => Ok(TaskListScope::Team(None)),
        value if value.starts_with("team:") => {
            let id = value.trim_start_matches("team:");
            if id.is_empty() || id.len() > 512 || id.contains('\0') {
                return Err(error::invalid("scope must be task, project, all, team or team:<spaceId>"));
            }
            Ok(TaskListScope::Team(Some(id.to_string())))
        }
        _ => Err(error::invalid("scope must be task, project, all, team or team:<spaceId>")),
    }
}

/// Independent list query over task experiences. Every returned row passes the same live-ACL
/// `experience_readable` gate as search; team rows are visible only to current members and
/// `team:<other>` never widens the filter. Pagination is deterministic (recordedAt DESC, id ASC).
pub(crate) fn list_task_experiences(conn: &Connection, filter: &TaskExperienceListFilter, ctx: &CallCtx, control: &JobControl) -> Result<MemoryGovernResult, DomainErrorInfo> {
    control.checkpoint()?;
    let scope_filter = parse_task_list_scope(filter.scope.as_deref())?;
    if let Some(status) = filter.status.as_deref() {
        if !["candidate", "promoted", "rejected"].contains(&status) {
            return Err(error::invalid("status must be candidate, promoted or rejected"));
        }
    }
    let limit = match filter.limit {
        Some(value) if (1..=100).contains(&value) => value as usize,
        Some(_) => return Err(error::invalid("limit must be an integer from 1 to 100")),
        None => 20,
    };
    let offset = filter.offset.unwrap_or(0) as usize;
    if offset > 100_000 { return Err(error::invalid("offset is too large")); }
    let allowed_task = ctx.actor.scopes.iter().find(|entry| entry.kind == ScopeKind::Task).map(|entry| entry.id.clone());
    let allowed_project = ctx.actor.scopes.iter().find(|entry| entry.kind == ScopeKind::Project).map(|entry| entry.id.clone());
    let ids: Vec<String> = {
        let mut statement = conn.prepare("SELECT id FROM task_experiences ORDER BY recorded_at DESC, id ASC")
            .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger read failed"))?;
        let rows = statement.query_map([], |entry| entry.get::<_, String>(0))
            .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger read failed"))?;
        let mut ids = Vec::new();
        for entry in rows { ids.push(entry.map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger read failed"))?); }
        ids
    };
    let mut matched: Vec<TaskExperienceRecord> = Vec::new();
    let mut scanned = 0u32;
    for id in ids {
        scanned += 1;
        if scanned % 64 == 0 { control.checkpoint()?; }
        let Some(row) = read_by_id(conn, &id)? else { continue; };
        if let Some(status) = filter.status.as_deref() { if row.status != status { continue; } }
        if let Some(task_id) = filter.task_id.as_deref() { if row.task_id != task_id { continue; } }
        let record = to_record(conn, &row)?;
        let record_scope = record.scope.as_ref();
        let team_owned = owner_scope(&row).kind == ScopeKind::Team;
        let matches_filter = match &scope_filter {
            TaskListScope::All => true,
            TaskListScope::Task => !team_owned && allowed_task.as_deref().is_some_and(|task| record.task_id == task
                || record_scope.is_some_and(|scope| scope.kind == ScopeKind::Task && scope.id == task)),
            TaskListScope::Project => !team_owned && allowed_project.as_deref().is_some_and(|project| record.project_id.as_deref() == Some(project)
                || record_scope.is_some_and(|scope| scope.kind == ScopeKind::Project && scope.id == project)),
            TaskListScope::Team(None) => record_scope.is_some_and(|scope| scope.kind == ScopeKind::Team),
            TaskListScope::Team(Some(id)) => record_scope.is_some_and(|scope| scope.kind == ScopeKind::Team && scope.id == *id),
        };
        if !matches_filter || !experience_readable(conn, &row, ctx) { continue; }
        matched.push(record);
    }
    let total = matched.len();
    let items: Vec<TaskExperienceRecord> = matched.into_iter().skip(offset).take(limit).collect();
    Ok(result(json!({ "items": items, "total": total, "limit": limit, "offset": offset, "notice": TASK_EXPERIENCE_NOTICE, "label": TASK_EXPERIENCE_LABEL })))
}

/// Read one task experience by id with the same live-ACL gate; hidden rows stay NOT_FOUND.
pub(crate) fn get_task_experience(conn: &Connection, id: &str, ctx: &CallCtx) -> Result<MemoryGovernResult, DomainErrorInfo> {
    let row = read_by_id(conn, id)?.ok_or_else(|| error(DomainErrorCode::MemoryNotFound, "task experience not found"))?;
    if !experience_readable(conn, &row, ctx) { return Err(error(DomainErrorCode::MemoryNotFound, "task experience not found")); }
    Ok(result(json!({ "taskExperience": to_record(conn, &row)? })))
}

/// Copy one readable task experience into another explicitly authorized scope (for example a
/// live team the caller can write). The copy is a new candidate row with its own id/run key,
/// preserves the source owner scope untouched, keeps provenance/evidence/findings, and records
/// `copiedFrom` in the promotion metadata so the migration is traceable. No promotion/activation
/// happens: a copy is still a candidate historical record.
pub(crate) fn copy_task_experience(conn: &mut Connection, id: &str, target_scope: &ScopeRef, ctx: &CallCtx, runtime: CallRuntime, control: &JobControl) -> Result<MemoryGovernResult, DomainErrorInfo> {
    control.checkpoint()?;
    if id.is_empty() || id.len() > 128 { return Err(error::invalid("task experience id must be a non-empty bounded string")); }
    let row = read_by_id(conn, id)?.ok_or_else(|| error(DomainErrorCode::MemoryNotFound, "task experience not found"))?;
    if !experience_readable(conn, &row, ctx) { return Err(error(DomainErrorCode::MemoryNotFound, "task experience not found")); }
    validate_scope(target_scope)?;
    if contains_secret_like_text(&target_scope.id) {
        return Err(error(DomainErrorCode::MemoryContentBlocked, "the scope identity looks like a credential and is not stored"));
    }
    if !actor_can_write(conn, &ctx.actor, target_scope) {
        return Err(error::forbidden("copy target scope is not authorized for task experience"));
    }
    if owner_scope(&row) == *target_scope { return Err(error::invalid("copy target scope must differ from the source scope")); }
    let now_dt = runtime.clock_now()?;
    let now = timeutil::format_iso(now_dt);
    let mut ids = runtime.clone().ids();
    let new_id = ids.next()?;
    let copy_run = format!("copy:{new_id}");
    let mut lineage: TaskExperienceLineage = serde_json::from_str(&row.lineage_json).unwrap_or_else(|_| TaskExperienceLineage {
        task_id: row.task_id.clone(), root_session_id: row.root_session_id.clone(), root_turn: row.root_turn,
        parent_session_id: row.parent_session_id.clone(), child_session_id: copy_run.clone(), run_id: copy_run.clone(),
        provider: row.provider.clone(), depth: row.depth, ancestor_run_ids: Vec::new(), activation_index: 1,
    });
    lineage.child_session_id = copy_run.clone();
    lineage.run_id = copy_run.clone();
    let lineage_json = serde_json::to_string(&lineage).unwrap_or_else(|_| "{}".to_string());
    let provenance: Option<(String, i64, String, String, String)> = conn.query_row(
        "SELECT source_kind, trusted, intent, outcome_class, verification_run_ids_json FROM task_experience_provenance WHERE task_experience_id = ?1",
        [&row.id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
    ).optional().map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger read failed"))?;
    let (source_kind, trusted, intent, outcome_class, verification_run_ids_json) = provenance.unwrap_or_else(|| {
        let inferred = infer_source_kind(&row.provider).to_string();
        let trusted = inferred == "main_agent" || inferred == "local_subagent";
        let outcome_class = if row.outcome == "success" { "completed_unverified".to_string() } else { "failed".to_string() };
        (inferred, if trusted { 1 } else { 0 }, String::new(), outcome_class, "[]".to_string())
    });
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    control.checkpoint()?;
    tx.execute(
        "INSERT INTO task_experiences(id, record_type, layer, status, task_id, project_id, child_session_id, run_id, provider, parent_session_id, root_session_id, root_turn, depth, stop_reason, outcome, result_summary, validated_findings_json, failure_modes_json, lessons_json, evidence_refs_json, lineage_json, promotion_method, promoted_commitment_id, promoted_at, started_at, ended_at, recorded_at, updated_at, scope_type, scope_id, copied_from) VALUES (?1, 'task_experience', 'history_candidate', 'candidate', ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, NULL, NULL, NULL, ?19, ?20, ?21, ?21, ?22, ?23, ?24)",
        params![new_id, row.task_id, row.project_id, copy_run, copy_run, row.provider, row.parent_session_id, row.root_session_id, row.root_turn, row.depth,
            row.stop_reason, row.outcome, row.result_summary, row.validated_findings_json, row.failure_modes_json, row.lessons_json, row.evidence_refs_json, lineage_json,
            row.started_at, row.ended_at, now, scope_kind_str(target_scope.kind), target_scope.id, row.id],
    ).map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    tx.execute(
        "INSERT INTO task_experience_provenance(task_experience_id, source_kind, trusted, intent, outcome_class, verification_run_ids_json, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)",
        params![new_id, source_kind, trusted, intent, outcome_class, verification_run_ids_json, now],
    ).map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    control.checkpoint()?;
    tx.commit().map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    let fresh = read_by_id(conn, &new_id)?.ok_or_else(|| error(DomainErrorCode::MemoryLedgerUnavailable, "copied task experience was not persisted"))?;
    Ok(result(json!({ "taskExperience": to_record(conn, &fresh)?, "copiedFrom": row.id })))
}
