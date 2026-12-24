//! Classification and lineage derivation for host-observed activation runs. The host adapter sends
//! raw facts; whether a run succeeded and how it is placed in the task tree are decided here.
use crate::governance::tasks::record_task_experience;
use crate::runtime::{CallRuntime, JobControl};
use crate::safety::bounded_text;
use crate::timeutil;
use dsh_copilot_contracts::core::CallCtx;
use dsh_copilot_contracts::error::DomainErrorInfo;
use dsh_copilot_contracts::memory::{
    MemoryGovernResult, TaskExperienceInput, TaskExperienceLineage, TaskRunInput,
};
use rusqlite::Connection;

/// Closed success vocabulary. Matching is exact after trim + ASCII lowercase; substrings such as
/// `incomplete`, `unsuccessful` or `not_complete` must never become successful experience.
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

pub(crate) fn derive_task_experience_input(input: &TaskRunInput, runtime: &CallRuntime) -> Result<TaskExperienceInput, DomainErrorInfo> {
    let now_dt = runtime.clock_now()?;
    let now = timeutil::format_iso(now_dt);
    let stop_reason = if input.stop_reason.trim().is_empty() { "unknown" } else { input.stop_reason.trim() };
    let outcome = classify_stop_reason(stop_reason);
    let (root_session, root_turn) = root_position(&input.task_id);
    let root_session_id = root_session.unwrap_or(input.parent_session_id.as_str()).to_string();
    let started_at = if input.started_at.trim().is_empty() { now.clone() } else { input.started_at.clone() };
    let ended_at = input.ended_at.clone().unwrap_or_else(|| now.clone());
    let result_summary = if input.result_summary.trim().is_empty() {
        format!("subagent run ended: {}", bounded_text(stop_reason, 80))
    } else { input.result_summary.clone() };
    let source_kind = if input.local { "local_subagent" } else { "external_agent" };
    Ok(TaskExperienceInput {
        lineage: TaskExperienceLineage {
            task_id: input.task_id.clone(),
            root_session_id, root_turn: root_turn.unwrap_or(0),
            parent_session_id: input.parent_session_id.clone(),
            child_session_id: input.child_session_id.clone(), run_id: input.run_id.clone(),
            provider: input.provider.clone(), depth: 1, ancestor_run_ids: Vec::new(), activation_index: 1,
        },
        task_id: input.task_id.clone(), project_id: input.project_id.clone(),
        child_session_id: input.child_session_id.clone(), run_id: input.run_id.clone(),
        provider: input.provider.clone(), stop_reason: stop_reason.to_string(), outcome: outcome.to_string(),
        result_summary, validated_findings: input.validated_findings.clone(),
        failure_modes: input.failure_modes.clone(), lessons: input.lessons.clone(),
        evidence_refs: input.evidence_refs.clone(), started_at, ended_at,
        recorded_at: input.recorded_at.clone().or(Some(now)), source_kind: Some(source_kind.to_string()),
        intent: Some("subagent".to_string()), outcome_class: None, verification_run_ids: None,
    })
}

pub(crate) fn record_task_run(conn: &mut Connection, input: &TaskRunInput, ctx: &CallCtx, runtime: &CallRuntime, control: &JobControl) -> Result<MemoryGovernResult, DomainErrorInfo> {
    let derived = derive_task_experience_input(input, runtime)?;
    record_task_experience(conn, &derived, ctx, runtime, control)
}
