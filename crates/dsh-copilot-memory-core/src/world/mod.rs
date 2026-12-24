//! Rust-owned world model, entities, typed conflicts and world experiments.
//!
//! Everything in this module is deliberately host-free: the only host inputs are the validated
//! CallCtx (actor/scopes), the deterministic clock/ids in CallRuntime and the SQLite connection
//! owned by the memory engine. TypeScript only translates DTOs across napi.

mod calibration;
mod conflicts;
mod entities;
mod predictions;
mod rules;
pub(crate) use conflicts::{prepare_experiment_run, record_experiment_run, PreparedExperimentRun};
pub(crate) use conflicts::auto_adjudicate_new_record;

use chrono::{DateTime, Utc};
use std::collections::HashSet;
use dsh_copilot_contracts::core::{CallCtx, ScopeRef};
use dsh_copilot_contracts::error::{DomainErrorCode, DomainErrorInfo};
use dsh_copilot_contracts::memory_world::*;
use rusqlite::Connection;

use crate::error::{self, error, invalid};
use crate::runtime::{CallRuntime, IdBag};
use crate::safety::contains_secret_like_text;
use crate::scopes::{actor_can_read, actor_can_write, scope_kind_str, validate_scope};
use crate::timeutil;

pub(crate) fn invalid_transition(message: &str) -> DomainErrorInfo {
    error(DomainErrorCode::MemoryInvalidTransition, message)
}
pub(crate) fn not_found(message: &str) -> DomainErrorInfo {
    error(DomainErrorCode::MemoryNotFound, message)
}
pub(crate) fn scope_invalid(message: &str) -> DomainErrorInfo {
    error(DomainErrorCode::MemoryScopeInvalid, message)
}
pub(crate) fn db_failure(err: rusqlite::Error) -> DomainErrorInfo {
    error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory world persistence failed")
}

pub(crate) struct WorldEnv<'a> {
    pub ctx: &'a CallCtx,
    pub now: &'a str,
    pub ids: &'a mut IdBag,
}

impl WorldEnv<'_> {
    pub fn next_id(&mut self) -> Result<String, DomainErrorInfo> {
        self.ids.next()
    }
}

/// Execute one world/entities request inside a single immediate transaction. Any validation or
/// persistence error rolls the whole request back, so failed mutations never leave partial rows.
pub(crate) fn execute_world(
    conn: &mut Connection,
    request: MemoryWorldRequest,
    ctx: &CallCtx,
    runtime: CallRuntime,
) -> Result<MemoryWorldResult, DomainErrorInfo> {
    let now_dt: DateTime<Utc> = runtime.clock_now()?;
    let now = timeutil::format_iso(now_dt);
    let mut ids = runtime.ids();
    let mut env = WorldEnv { ctx, now: &now, ids: &mut ids };
    let tx = conn
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(db_failure)?;
    let result = dispatch(&tx, request, &mut env)?;
    tx.commit().map_err(db_failure)?;
    Ok(result)
}

/// Automatic settlement hooks called inside the verification/task-outcome write transactions.
pub(crate) fn auto_settle_verification_run(conn: &Connection, ctx: &CallCtx, now: &str, ids: &mut IdBag, run_id: &str) -> Result<(), DomainErrorInfo> {
    predictions::auto_settle_verification_run(conn, ctx, now, ids, run_id)
}

/// Automatic settlement hook called inside the task-outcome write transaction.
pub(crate) fn auto_settle_task_outcome(conn: &Connection, ctx: &CallCtx, now: &str, ids: &mut IdBag, outcome_id: &str) -> Result<(), DomainErrorInfo> {
    predictions::auto_settle_task_outcome(conn, ctx, now, ids, outcome_id)
}

/// Calibration-gated prediction selection restricted to the recall request's resolved scopes.
pub(crate) fn select_injectable_for_recall(
    conn: &Connection, ctx: &CallCtx, now: &str, ids: &mut IdBag, query: &str,
    allowed_scopes: &HashSet<(String, String)>, session_id: Option<&str>,
) -> Result<WorldPredictionSelection, DomainErrorInfo> {
    let env = WorldEnv { ctx, now, ids };
    calibration::select_injectable_scoped(
        conn, &env,
        &WorldPredictionSelectionOptions { query: Some(query.to_string()), limit: None, source: None, session_id: session_id.map(str::to_string) },
        Some(allowed_scopes),
    )
}

/// Persist that these world predictions were actually rendered to a host session on this turn.
/// Called from the writer transaction that records the recall receipt, so the injection mark and
/// the receipt commit atomically. Idempotent per (session, prediction).
pub(crate) fn mark_predictions_injected(conn: &Connection, session_id: &str, predictions: &[dsh_copilot_contracts::memory::WorldRecallPrediction], now: &str) -> Result<(), DomainErrorInfo> {
    let session = session_id.trim();
    if session.is_empty() || session.chars().count() > 512 || session.contains('\0') { return Ok(()); }
    for prediction in predictions {
        conn.execute(
            "INSERT OR IGNORE INTO world_prediction_injections(session_id, prediction_id, scope_type, scope_id, injected_at) VALUES (?1, ?2, ?3, ?4, ?5)",
            rusqlite::params![session, prediction.prediction_id, scope_kind_str(prediction.scope.kind), prediction.scope.id, now],
        ).map_err(db_failure)?;
    }
    Ok(())
}

fn dispatch(conn: &Connection, request: MemoryWorldRequest, env: &mut WorldEnv<'_>) -> Result<MemoryWorldResult, DomainErrorInfo> {
    let mut out = MemoryWorldResult::default();
    match request {
        MemoryWorldRequest::CreateRule { input } => out.rule = Some(rules::create_rule(conn, env, &input)?),
        MemoryWorldRequest::GetRule { id } => out.rule = Some(rules::get_rule(conn, env, &id)?),
        MemoryWorldRequest::ListRules { filter } => out.rules = Some(rules::list_rules(conn, env, &filter)?),
        MemoryWorldRequest::SubmitRule { id } => out.rule = Some(rules::submit_rule(conn, env, &id)?),
        MemoryWorldRequest::VerifyRule { id, input } => out.rule = Some(rules::verify_rule(conn, env, &id, &input)?),
        MemoryWorldRequest::ActivateRule { id } => out.rule = Some(rules::activate_rule(conn, env, &id)?),
        MemoryWorldRequest::RetireRule { id, input } => out.rule = Some(rules::close_rule(conn, env, &id, &input, rules::CloseKind::Retire)?),
        MemoryWorldRequest::RefuteRule { id, input } => out.rule = Some(rules::close_rule(conn, env, &id, &input, rules::CloseKind::Refute)?),
        MemoryWorldRequest::ReviseRule { id, input } => out.rule = Some(rules::revise_rule(conn, env, &id, &input)?),

        MemoryWorldRequest::RegisterPrediction { input } => {
            let registered = predictions::register_prediction(conn, env, &input)?;
            // A newly preregistered question/model version invalidates the older derived bucket.
            calibration::rebuild_calibration(conn, env)?;
            out.prediction = Some(registered);
        }
        MemoryWorldRequest::GetPrediction { id } => out.prediction = Some(predictions::get_prediction(conn, env, &id)?),
        MemoryWorldRequest::ListPredictions { filter } => out.predictions = Some(predictions::list_predictions(conn, env, &filter)?),
        MemoryWorldRequest::SettlePrediction { id, input } => {
            let settled = predictions::settle_prediction(conn, env, &id, &input)?;
            calibration::rebuild_calibration(conn, env)?;
            calibration::rebuild_meta(conn, env)?;
            out.reflections_scheduled = predictions::scheduled_reflection_ref(&settled).map(|trigger_ref| vec![trigger_ref]);
            out.prediction = Some(settled);
        }
        MemoryWorldRequest::MarkPredictionContaminated { id, input } => {
            let updated = predictions::mark_contaminated(conn, env, &id, &input)?;
            calibration::rebuild_calibration(conn, env)?;
            calibration::rebuild_meta(conn, env)?;
            out.prediction = Some(updated);
        }
        MemoryWorldRequest::ProcessPredictions { options } => {
            let report = predictions::process_predictions(conn, env, &options)?;
            if !report.reflections_scheduled.is_empty() {
                out.reflections_scheduled = Some(report.reflections_scheduled.clone());
            }
            out.process = Some(report);
        }
        MemoryWorldRequest::RebuildCalibration => out.calibration = Some(calibration::rebuild_calibration(conn, env)?),
        MemoryWorldRequest::ListCalibration { filter } => out.calibration = Some(calibration::list_calibration(conn, env, &filter)?),
        MemoryWorldRequest::GetCalibration { filter } => {
            let mut filter = filter;
            filter.limit = Some(1);
            out.calibration_state = calibration::list_calibration(conn, env, &filter)?.into_iter().next();
        }
        MemoryWorldRequest::SelectInjectable { options } => out.selection = Some(calibration::select_injectable(conn, env, &options)?),
        MemoryWorldRequest::StateCard { options } => out.state_card = Some(calibration::state_card(conn, env, &options)?),
        MemoryWorldRequest::RebuildMeta => out.meta = Some(calibration::rebuild_meta(conn, env)?),
        MemoryWorldRequest::ListMeta { filter } => out.meta = Some(calibration::list_meta(conn, env, &filter)?),
        MemoryWorldRequest::ExperimentSignals { options } => out.signals = Some(calibration::experiment_signals(conn, env, &options)?),

        MemoryWorldRequest::UpsertEntity { input } => out.entity = Some(entities::upsert_entity(conn, env, &input)?),
        MemoryWorldRequest::GetEntity { reference } => out.entity = Some(entities::get_entity(conn, env, &reference)?),
        MemoryWorldRequest::ListEntities { filter } => out.entities = Some(entities::list_entities(conn, env, &filter)?),
        MemoryWorldRequest::MergeEntities { input } => out.merge = Some(entities::merge_entities(conn, env, &input)?),
        MemoryWorldRequest::SplitEntity { entity_id, reason } => out.merge = Some(entities::split_entity(conn, env, &entity_id, reason.as_deref())?),
        MemoryWorldRequest::ListEntityLinks { filter } => out.links = Some(entities::list_entity_links(conn, env, &filter)?),

        MemoryWorldRequest::AdjudicateConflict { input } => out.conflict = Some(conflicts::adjudicate_conflict(conn, env, &input)?),
        MemoryWorldRequest::ListConflicts { filter } => out.conflicts = Some(conflicts::list_conflicts(conn, env, &filter)?),
        MemoryWorldRequest::GetConflict { id } => out.conflicts = Some(conflicts::get_conflict(conn, env, &id)?),
        MemoryWorldRequest::ConflictPolicyTable => out.conflict_policy = Some(conflicts::policy_table()),

        MemoryWorldRequest::CreateExperiment { input } => out.experiment = Some(conflicts::create_experiment(conn, env, &input)?),
        MemoryWorldRequest::GetExperiment { id } => out.experiment = Some(conflicts::get_experiment(conn, env, &id)?),
        MemoryWorldRequest::ListExperiments { filter } => out.experiments = Some(conflicts::list_experiments(conn, env, &filter)?),
    }
    Ok(out)
}

// ---------------------------------------------------------------------------
// Shared scope / validation / row helpers
// ---------------------------------------------------------------------------

/// Default write scope: mirrors the legacy primary scope precedence (project > task > session > user).
pub(crate) fn default_scope(ctx: &CallCtx) -> Option<ScopeRef> {
    for kind in [dsh_copilot_contracts::core::ScopeKind::Project, dsh_copilot_contracts::core::ScopeKind::Task, dsh_copilot_contracts::core::ScopeKind::Session, dsh_copilot_contracts::core::ScopeKind::User] {
        if let Some(scope) = ctx.actor.scopes.iter().find(|scope| scope.kind == kind) {
            if !ctx.actor.scopes.is_empty() {
                return Some(scope.clone());
            }
        }
    }
    if let Some(scope) = ctx.actor.scopes.first() {
        return Some(scope.clone());
    }
    if ctx.actor.principal.kind == dsh_copilot_contracts::core::PrincipalKind::OwnerConsole {
        return Some(ScopeRef { kind: dsh_copilot_contracts::core::ScopeKind::User, id: "owner".into() });
    }
    None
}

pub(crate) fn resolve_write_scope(conn: &Connection, requested: Option<&ScopeRef>, ctx: &CallCtx) -> Result<ScopeRef, DomainErrorInfo> {
    let scope = match requested {
        Some(scope) => scope.clone(),
        None => default_scope(ctx).ok_or_else(|| error(DomainErrorCode::MemoryScopeUnavailable, "no memory scope is available for this actor"))?,
    };
    validate_scope(&scope)?;
    if !actor_can_write(conn, &ctx.actor, &scope) {
        return Err(error(DomainErrorCode::Forbidden, "requested scope is not authorized"));
    }
    if contains_secret_like_text(&scope.id) {
        return Err(error(DomainErrorCode::MemoryContentBlocked, "the scope identity looks like a credential and is not stored"));
    }
    Ok(scope)
}

pub(crate) fn is_visible(conn: &Connection, ctx: &CallCtx, scope: &ScopeRef) -> bool {
    actor_can_read(conn, &ctx.actor, scope)
}

/// Domain execution hook for `pause:prediction` (exact scope, scope-type wildcard or global).
pub(crate) fn prediction_paused(conn: &Connection, env: &WorldEnv<'_>, scope: &ScopeRef) -> bool {
    let now_ms = timeutil::parse_iso(env.now).map(|at| at.timestamp_millis()).unwrap_or(0);
    crate::policy::control::is_paused_for_scopes(conn, "prediction", &[(scope_kind_str(scope.kind).to_string(), scope.id.clone())], now_ms)
}

/// Validate an optional list scope filter against the actor. An unauthorized filter is an error,
/// never a silent widening or narrowing.
pub(crate) fn resolve_list_scope(conn: &Connection, requested: Option<&ScopeRef>, ctx: &CallCtx) -> Result<Option<ScopeRef>, DomainErrorInfo> {
    match requested {
        None => Ok(None),
        Some(scope) => {
            validate_scope(scope)?;
            if !actor_can_read(conn, &ctx.actor, scope) {
                return Err(error(DomainErrorCode::Forbidden, "requested scope filter is not authorized"));
            }
            Ok(Some(scope.clone()))
        }
    }
}

pub(crate) fn scope_from_row(scope_type: &str, scope_id: &str) -> ScopeRef {
    ScopeRef { kind: crate::scopes::parse_scope_kind(scope_type), id: scope_id.to_string() }
}

pub(crate) fn required_text(value: &str, field: &str, max_chars: usize) -> Result<String, DomainErrorInfo> {
    let trimmed = value.trim();
    if trimmed.is_empty() || trimmed.chars().count() > max_chars {
        return Err(invalid(&format!("{field} must be a non-empty bounded string")));
    }
    Ok(trimmed.to_string())
}

pub(crate) fn optional_text(value: Option<&str>, field: &str, max_chars: usize) -> Result<Option<String>, DomainErrorInfo> {
    match value {
        None => Ok(None),
        Some(value) => {
            let trimmed = value.trim();
            if trimmed.is_empty() { return Ok(None); }
            if trimmed.chars().count() > max_chars {
                return Err(invalid(&format!("{field} is too long")));
            }
            Ok(Some(trimmed.to_string()))
        }
    }
}

pub(crate) fn bounded_list(value: &[String], field: &str, max_items: usize, max_chars: usize) -> Result<Vec<String>, DomainErrorInfo> {
    let mut out: Vec<String> = Vec::new();
    for entry in value {
        let trimmed = entry.trim();
        if trimmed.is_empty() || trimmed.chars().count() > max_chars {
            return Err(invalid(&format!("{field} entries must be non-empty bounded strings")));
        }
        if out.iter().any(|existing| existing == trimmed) { continue; }
        out.push(trimmed.to_string());
        if out.len() >= max_items { break; }
    }
    Ok(out)
}

pub(crate) fn unit_probability(value: f64, field: &str) -> Result<f64, DomainErrorInfo> {
    if !value.is_finite() || !(0.0..=1.0).contains(&value) {
        return Err(invalid(&format!("{field} must be a number in [0,1]")));
    }
    Ok(value)
}

pub(crate) fn normalize_iso(value: &str, field: &str) -> Result<String, DomainErrorInfo> {
    timeutil::canonical_iso(value.trim()).ok_or_else(|| invalid(&format!("{field} must be an ISO timestamp")))
}

pub(crate) fn optional_iso(value: Option<&str>, field: &str) -> Result<Option<String>, DomainErrorInfo> {
    match value {
        None => Ok(None),
        Some(value) => Ok(Some(normalize_iso(value, field)?)),
    }
}

pub(crate) fn clamp_limit(value: Option<u32>, fallback: u32, max: u32) -> usize {
    value.unwrap_or(fallback).clamp(1, max) as usize
}

pub(crate) fn parse_string_list(value: &str) -> Vec<String> {
    serde_json::from_str::<Vec<String>>(value).unwrap_or_default()
}

pub(crate) fn encode_string_list(value: &[String]) -> String {
    serde_json::to_string(value).unwrap_or_else(|_| "[]".to_string())
}

pub(crate) fn merge_unique(existing: &[String], extra: &[String]) -> Vec<String> {
    let mut out = existing.to_vec();
    for entry in extra {
        if !out.iter().any(|candidate| candidate == entry) {
            out.push(entry.clone());
        }
    }
    out
}
