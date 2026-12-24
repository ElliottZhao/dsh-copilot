//! Preregistered world predictions: immutable pre-registration, terminal settlement, expiry and
//! intervention contamination. Calibration is derived in calibration.rs.

use dsh_copilot_contracts::error::{DomainErrorCode, DomainErrorInfo};
use dsh_copilot_contracts::memory_world::*;
use rusqlite::{params, Connection, OptionalExtension, Row};

use super::*;

const POLICY_VERSION: &str = "memory-world-model-policy/v1";
const GENERATOR_VERSION: &str = "dsh-copilot-memory/world-model-1";
const MAX_TEXT: usize = 4_000;
const MAX_FIELD: usize = 1_000;

fn mode_str(mode: WorldPredictionMode) -> &'static str {
    match mode { WorldPredictionMode::Prediction => "prediction", WorldPredictionMode::Counterfactual => "counterfactual" }
}
fn parse_mode(value: &str) -> WorldPredictionMode {
    if value == "counterfactual" { WorldPredictionMode::Counterfactual } else { WorldPredictionMode::Prediction }
}
fn status_str(status: WorldPredictionStatus) -> &'static str {
    match status {
        WorldPredictionStatus::Open => "open",
        WorldPredictionStatus::ObservedTrue => "observed_true",
        WorldPredictionStatus::ObservedFalse => "observed_false",
        WorldPredictionStatus::Expired => "expired",
        WorldPredictionStatus::Unscorable => "unscorable",
    }
}
fn parse_status(value: &str) -> WorldPredictionStatus {
    match value {
        "observed_true" => WorldPredictionStatus::ObservedTrue,
        "observed_false" => WorldPredictionStatus::ObservedFalse,
        "expired" => WorldPredictionStatus::Expired,
        "unscorable" => WorldPredictionStatus::Unscorable,
        _ => WorldPredictionStatus::Open,
    }
}
fn outcome_str(outcome: WorldPredictionOutcome) -> &'static str {
    match outcome {
        WorldPredictionOutcome::ObservedTrue => "observed_true",
        WorldPredictionOutcome::ObservedFalse => "observed_false",
        WorldPredictionOutcome::Expired => "expired",
        WorldPredictionOutcome::Unscorable => "unscorable",
    }
}

/// Deterministic id of the persisted automatic reflection scheduled for a terminal prediction.
pub(crate) fn prediction_reflection_id(trigger_ref: &str) -> String {
    let hash = crate::safety::hash_text(trigger_ref);
    format!("reflect_pred_{}", hash.chars().take(24).collect::<String>())
}

/// The trigger ref of the automatic reflection for a settled/refuted/expired prediction. A
/// prediction that is merely unscorable has no reflection trigger (no outcome was observed).
pub(crate) fn scheduled_reflection_ref(prediction: &WorldPrediction) -> Option<String> {
    match prediction.outcome {
        Some(WorldPredictionOutcome::ObservedTrue) | Some(WorldPredictionOutcome::ObservedFalse) | Some(WorldPredictionOutcome::Expired) => {
            Some(format!("world_prediction:{}:{}", prediction.id, outcome_str(prediction.outcome.unwrap())))
        }
        _ => None,
    }
}

/// Persist an idempotent automatic reflection episode for a terminal prediction outcome. The
/// episode is only scheduled (status scheduled, mode automatic, attempts 0) so a later host
/// reflection call with the same triggerRef executes and completes it; settlement itself never
/// runs a model or blocks on reflection.
pub(crate) fn schedule_prediction_reflection(conn: &Connection, env: &WorldEnv<'_>, prediction: &WorldPrediction) -> Result<Option<String>, DomainErrorInfo> {
    let Some(trigger_ref) = scheduled_reflection_ref(prediction) else { return Ok(None); };
    let trigger_kind = match prediction.outcome {
        Some(WorldPredictionOutcome::ObservedTrue) => "prediction_settled",
        Some(WorldPredictionOutcome::ObservedFalse) => "prediction_refuted",
        Some(WorldPredictionOutcome::Expired) => "prediction_expired",
        _ => return Ok(None),
    };
    let observed = format!("world prediction {} outcome={}", prediction.id, prediction.outcome.map(outcome_str).unwrap_or("expired"));
    let input_hash = crate::safety::hash_text(&format!("{}|{}|{}", trigger_ref, trigger_kind, observed));
    let outcome_refs = serde_json::to_string(&vec![prediction.id.clone()]).unwrap_or_else(|_| "[]".into());
    let source_refs = serde_json::to_string(&prediction.evidence_refs).unwrap_or_else(|_| "[]".into());
    let id = prediction_reflection_id(&trigger_ref);
    let changed = conn.execute(
        "INSERT OR IGNORE INTO reflection_episodes(id, scope_type, scope_id, task_id, session_id, trigger_kind, trigger_ref, mode, generator_version, policy_version, status, attempts, max_attempts, budget_level, budget_used_json, degraded_json, input_hash, observed, attribution_json, recall_event_ids_json, outcome_refs_json, produced_candidate_refs_json, source_refs_json, citations_json, uncertainties_json, suggested_reads_json, usage_json, sensitivity, retention_policy, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'automatic', ?8, ?9, 'scheduled', 0, 1, 'low', '{}', '[]', ?10, ?11, '[]', '[]', ?12, '[]', ?13, '[]', '[]', '[]', '{}', 'normal', 'evidence-30d', ?14, ?14)",
        params![id, scope_kind_str(prediction.scope.kind), prediction.scope.id, prediction.task_id, prediction.session_id, trigger_kind, trigger_ref, dsh_copilot_contracts::memory_derived::REFLECTION_GENERATOR_VERSION, dsh_copilot_contracts::memory_derived::REFLECTION_POLICY_VERSION, input_hash, observed, outcome_refs, source_refs, env.now],
    ).map_err(db_failure)?;
    if changed == 0 {
        // Already scheduled (or completed) by an earlier settlement of the same triggerRef.
        return Ok(Some(trigger_ref));
    }
    Ok(Some(trigger_ref))
}
fn parse_outcome(value: &str) -> Option<WorldPredictionOutcome> {
    match value {
        "observed_true" => Some(WorldPredictionOutcome::ObservedTrue),
        "observed_false" => Some(WorldPredictionOutcome::ObservedFalse),
        "expired" => Some(WorldPredictionOutcome::Expired),
        "unscorable" => Some(WorldPredictionOutcome::Unscorable),
        _ => None,
    }
}
fn split_str(split: WorldCalibrationSplit) -> &'static str {
    match split { WorldCalibrationSplit::Fit => "fit", WorldCalibrationSplit::Calibration => "calibration", WorldCalibrationSplit::Heldout => "heldout" }
}
fn parse_split(value: &str) -> WorldCalibrationSplit {
    match value {
        "fit" => WorldCalibrationSplit::Fit,
        "heldout" => WorldCalibrationSplit::Heldout,
        _ => WorldCalibrationSplit::Calibration,
    }
}

pub(crate) const SELECT: &str = "SELECT id, scope_type, scope_id, task_id, session_id, mode, statement, raw_probability, calibrated_probability, resolution_rule, resolver, resolver_ref, deadline, validation, question_key, question_version, model_version, rule_refs_json, hypothesis_refs_json, state_refs_json, evidence_refs_json, independence_key, calibration_split, status, outcome, observed_true, brier, raw_brier, observed_at, settled_at, outcome_ref, verification_run_id, intervention_contaminated, contaminated_reason, policy_version, generator_version, created_at, updated_at FROM world_predictions";

pub(crate) fn row_to_prediction(row: &Row<'_>) -> rusqlite::Result<WorldPrediction> {
    let scope_type: String = row.get("scope_type")?;
    let scope_id: String = row.get("scope_id")?;
    let mode: String = row.get("mode")?;
    let split: String = row.get("calibration_split")?;
    let status: String = row.get("status")?;
    let outcome: Option<String> = row.get("outcome")?;
    let rule_refs: String = row.get("rule_refs_json")?;
    let hypothesis_refs: String = row.get("hypothesis_refs_json")?;
    let state_refs: String = row.get("state_refs_json")?;
    let evidence_refs: String = row.get("evidence_refs_json")?;
    let observed_true: Option<i64> = row.get("observed_true")?;
    let contaminated: i64 = row.get("intervention_contaminated")?;
    Ok(WorldPrediction {
        id: row.get("id")?,
        scope: scope_from_row(&scope_type, &scope_id),
        task_id: row.get("task_id")?,
        session_id: row.get("session_id")?,
        mode: parse_mode(&mode),
        statement: row.get("statement")?,
        raw_probability: row.get("raw_probability")?,
        calibrated_probability: row.get("calibrated_probability")?,
        resolution_rule: row.get("resolution_rule")?,
        resolver: row.get("resolver")?,
        resolver_ref: row.get("resolver_ref")?,
        deadline: row.get("deadline")?,
        validation: row.get("validation")?,
        question_key: row.get("question_key")?,
        question_version: row.get("question_version")?,
        model_version: row.get("model_version")?,
        rule_refs: parse_string_list(&rule_refs),
        hypothesis_refs: parse_string_list(&hypothesis_refs),
        state_refs: parse_string_list(&state_refs),
        evidence_refs: parse_string_list(&evidence_refs),
        independence_key: row.get("independence_key")?,
        calibration_split: parse_split(&split),
        status: parse_status(&status),
        outcome: outcome.as_deref().and_then(parse_outcome),
        observed_true: observed_true.map(|value| value == 1),
        brier: row.get("brier")?,
        raw_brier: row.get("raw_brier")?,
        observed_at: row.get("observed_at")?,
        settled_at: row.get("settled_at")?,
        outcome_ref: row.get("outcome_ref")?,
        verification_run_id: row.get("verification_run_id")?,
        intervention_contaminated: contaminated == 1,
        contaminated_reason: row.get("contaminated_reason")?,
        record_kind: "prediction".into(),
        authority_class: "prediction".into(),
        active: false,
        is_fact: false,
        is_instruction: false,
        policy_version: row.get("policy_version")?,
        generator_version: row.get("generator_version")?,
        created_at: row.get("created_at")?,
        updated_at: row.get("updated_at")?,
    })
}

pub(crate) fn load_prediction(conn: &Connection, id: &str) -> Result<Option<WorldPrediction>, DomainErrorInfo> {
    let mut stmt = conn.prepare(&format!("{SELECT} WHERE id = ?1")).map_err(db_failure)?;
    let mut rows = stmt.query(params![id]).map_err(db_failure)?;
    match rows.next().map_err(db_failure)? {
        Some(row) => Ok(Some(row_to_prediction(row).map_err(db_failure)?)),
        None => Ok(None),
    }
}

pub(crate) fn require_visible_prediction(conn: &Connection, env: &WorldEnv<'_>, id: &str) -> Result<WorldPrediction, DomainErrorInfo> {
    if id.trim().is_empty() || id.chars().count() > 256 {
        return Err(not_found("world prediction not found"));
    }
    match load_prediction(conn, id)? {
        Some(prediction) if is_visible(conn, env.ctx, &prediction.scope) => Ok(prediction),
        _ => Err(not_found("world prediction not found")),
    }
}

pub(crate) fn all_predictions(conn: &Connection) -> Result<Vec<WorldPrediction>, DomainErrorInfo> {
    let mut stmt = conn.prepare(&format!("{SELECT} ORDER BY rowid ASC")).map_err(db_failure)?;
    let mut rows = stmt.query([]).map_err(db_failure)?;
    let mut out = Vec::new();
    while let Some(row) = rows.next().map_err(db_failure)? {
        out.push(row_to_prediction(row).map_err(db_failure)?);
    }
    Ok(out)
}

pub(crate) fn register_prediction(conn: &Connection, env: &mut WorldEnv<'_>, input: &WorldPredictionInput) -> Result<WorldPrediction, DomainErrorInfo> {
    let scope = resolve_write_scope(conn, input.scope.as_ref(), env.ctx)?;
    if prediction_paused(conn, env, &scope) {
        return Err(error(DomainErrorCode::MemoryInvalidTransition, "prediction is paused for this scope"));
    }
    let statement = required_text(&input.statement, "statement", MAX_TEXT)?;
    let raw_probability = unit_probability(input.raw_probability, "rawProbability")?;
    let calibrated_probability = match input.calibrated_probability { Some(value) => Some(unit_probability(value, "calibratedProbability")?), None => None };
    let resolution_rule = required_text(&input.resolution_rule, "resolutionRule", MAX_TEXT)?;
    let resolver = required_text(&input.resolver, "resolver", 128)?;
    let resolver_ref = optional_text(input.resolver_ref.as_deref(), "resolverRef", 512)?;
    let deadline = normalize_iso(&input.deadline, "deadline")?;
    let validation = optional_text(input.validation.as_deref(), "validation", MAX_FIELD)?;
    let question_key = optional_text(input.question_key.as_deref(), "questionKey", 256)?.unwrap_or_else(|| "world_prediction".to_string());
    let question_version = optional_text(input.question_version.as_deref(), "questionVersion", 128)?.unwrap_or_else(|| "v1".to_string());
    let model_version = optional_text(input.model_version.as_deref(), "modelVersion", 128)?.unwrap_or_else(|| "v1".to_string());
    let rule_refs = bounded_list(&input.rule_refs, "ruleRefs", 64, 512)?;
    let hypothesis_refs = bounded_list(&input.hypothesis_refs, "hypothesisRefs", 64, 512)?;
    let state_refs = bounded_list(&input.state_refs, "stateRefs", 64, 512)?;
    let evidence_refs = bounded_list(&input.evidence_refs, "evidenceRefs", 64, 512)?;
    let independence_key = optional_text(input.independence_key.as_deref(), "independenceKey", 512)?;
    let mode = input.mode.unwrap_or(WorldPredictionMode::Prediction);
    let split = input.calibration_split.unwrap_or(WorldCalibrationSplit::Calibration);
    let id = env.next_id()?;
    conn.execute(
        "INSERT INTO world_predictions(id, scope_type, scope_id, task_id, session_id, mode, statement, raw_probability, calibrated_probability, resolution_rule, resolver, resolver_ref, deadline, validation, question_key, question_version, model_version, rule_refs_json, hypothesis_refs_json, state_refs_json, evidence_refs_json, independence_key, calibration_split, status, outcome, observed_true, brier, raw_brier, observed_at, settled_at, outcome_ref, verification_run_id, intervention_contaminated, contaminated_reason, policy_version, generator_version, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, 'open', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 0, NULL, ?24, ?25, ?26, ?26)",
        params![id, scope_kind_str(scope.kind), scope.id, input.task_id, input.session_id, mode_str(mode), statement, raw_probability, calibrated_probability, resolution_rule, resolver, resolver_ref, deadline, validation, question_key, question_version, model_version, encode_string_list(&rule_refs), encode_string_list(&hypothesis_refs), encode_string_list(&state_refs), encode_string_list(&evidence_refs), independence_key, split_str(split), POLICY_VERSION, GENERATOR_VERSION, env.now],
    ).map_err(db_failure)?;
    require_visible_prediction(conn, env, &id)
}

pub(crate) fn get_prediction(conn: &Connection, env: &WorldEnv<'_>, id: &str) -> Result<WorldPrediction, DomainErrorInfo> {
    require_visible_prediction(conn, env, id)
}

pub(crate) fn list_predictions(conn: &Connection, env: &WorldEnv<'_>, filter: &WorldPredictionListFilter) -> Result<Vec<WorldPrediction>, DomainErrorInfo> {
    let scope_filter = resolve_list_scope(conn, filter.scope.as_ref(), env.ctx)?;
    let limit = clamp_limit(filter.limit, 100, 500);
    let mut stmt = conn.prepare(&format!("{SELECT} ORDER BY deadline ASC, rowid ASC")).map_err(db_failure)?;
    let mut rows = stmt.query([]).map_err(db_failure)?;
    let mut out = Vec::new();
    while let Some(row) = rows.next().map_err(db_failure)? {
        let prediction = row_to_prediction(row).map_err(db_failure)?;
        if !is_visible(conn, env.ctx, &prediction.scope) { continue; }
        if let Some(scope) = &scope_filter {
            if prediction.scope.kind != scope.kind || prediction.scope.id != scope.id { continue; }
        }
        if let Some(status) = filter.status { if prediction.status != status { continue; } }
        if let Some(mode) = filter.mode { if prediction.mode != mode { continue; } }
        if let Some(task_id) = &filter.task_id { if prediction.task_id.as_deref() != Some(task_id.as_str()) { continue; } }
        if let Some(key) = &filter.question_key { if &prediction.question_key != key { continue; } }
        if let Some(version) = &filter.question_version { if &prediction.question_version != version { continue; } }
        if let Some(version) = &filter.model_version { if &prediction.model_version != version { continue; } }
        out.push(prediction);
        if out.len() >= limit { break; }
    }
    Ok(out)
}

pub(crate) fn settle_prediction(conn: &Connection, env: &mut WorldEnv<'_>, id: &str, input: &WorldPredictionSettlement) -> Result<WorldPrediction, DomainErrorInfo> {
    let prediction = require_visible_prediction(conn, env, id)?;
    if prediction_paused(conn, env, &prediction.scope) {
        return Err(error(DomainErrorCode::MemoryInvalidTransition, "prediction is paused for this scope"));
    }
    if prediction.status != WorldPredictionStatus::Open {
        return Err(invalid_transition("only an open prediction can be settled"));
    }
    let observed_at = match input.observed_at.as_deref() { Some(value) => Some(normalize_iso(value, "observedAt")?), None => Some(env.now.to_string()) };
    let outcome_ref = optional_text(input.outcome_ref.as_deref(), "outcomeRef", 512)?;
    let verification_run_id = optional_text(input.verification_run_id.as_deref(), "verificationRunId", 256)?;
    let contaminated = match input.intervention_contaminated { Some(value) => value, None => prediction.intervention_contaminated };
    let contaminated_reason = match input.contaminated_reason.as_deref() { Some(value) => optional_text(Some(value), "contaminatedReason", MAX_FIELD)?, None => prediction.contaminated_reason.clone() };
    let observed = input.observed_true;
    let probability = prediction.calibrated_probability.unwrap_or(prediction.raw_probability);
    let target = if observed { 1.0 } else { 0.0 };
    let brier = (probability - target).powi(2);
    let raw_brier = (prediction.raw_probability - target).powi(2);
    let (status, outcome) = if observed {
        (WorldPredictionStatus::ObservedTrue, WorldPredictionOutcome::ObservedTrue)
    } else {
        (WorldPredictionStatus::ObservedFalse, WorldPredictionOutcome::ObservedFalse)
    };
    conn.execute(
        "UPDATE world_predictions SET status = ?1, outcome = ?2, observed_true = ?3, brier = ?4, raw_brier = ?5, observed_at = ?6, settled_at = ?7, outcome_ref = ?8, verification_run_id = ?9, intervention_contaminated = ?10, contaminated_reason = ?11, updated_at = ?12 WHERE id = ?13 AND status = 'open'",
        params![status_str(status), outcome_str(outcome), if observed { 1 } else { 0 }, brier, raw_brier, observed_at, env.now, outcome_ref, verification_run_id, if contaminated { 1 } else { 0 }, contaminated_reason, env.now, id],
    ).map_err(db_failure)?;
    let settled = require_visible_prediction(conn, env, id)?;
    schedule_prediction_reflection(conn, env, &settled)?;
    Ok(settled)
}

pub(crate) fn mark_contaminated(conn: &Connection, env: &mut WorldEnv<'_>, id: &str, input: &WorldPredictionContaminationInput) -> Result<WorldPrediction, DomainErrorInfo> {
    let prediction = require_visible_prediction(conn, env, id)?;
    let contaminated = input.intervention_contaminated.unwrap_or(true);
    let reason = match input.contaminated_reason.as_deref() { Some(value) => optional_text(Some(value), "contaminatedReason", MAX_FIELD)?, None => prediction.contaminated_reason.clone() };
    conn.execute(
        "UPDATE world_predictions SET intervention_contaminated = ?1, contaminated_reason = ?2, updated_at = ?3 WHERE id = ?4",
        params![if contaminated { 1 } else { 0 }, reason, env.now, id],
    ).map_err(db_failure)?;
    require_visible_prediction(conn, env, id)
}

fn empty_report() -> WorldPredictionProcessReport {
    WorldPredictionProcessReport { expired: Vec::new(), settled: Vec::new(), unscorable: Vec::new(), skipped: Vec::new(), reflections_scheduled: Vec::new() }
}

struct VerificationRunLite {
    id: String,
    task_id: Option<String>,
    scope: ScopeRef,
    contract_id: Option<String>,
    passed: Option<bool>,
}

fn load_verification_run_lite(conn: &Connection, id: &str) -> Result<Option<VerificationRunLite>, DomainErrorInfo> {
    conn.query_row(
        "SELECT id, task_id, scope_type, scope_id, contract_id, passed FROM verification_runs WHERE id = ?1",
        [id],
        |row| {
            let scope_type: String = row.get(2)?;
            let scope_id: String = row.get(3)?;
            let passed: Option<i64> = row.get(5)?;
            Ok(VerificationRunLite {
                id: row.get(0)?, task_id: row.get(1)?,
                scope: scope_from_row(&scope_type, &scope_id),
                contract_id: row.get(4)?,
                passed: passed.map(|value| value != 0),
            })
        },
    ).optional().map_err(db_failure)
}

struct TaskOutcomeLite {
    id: String,
    task_id: String,
    scope: ScopeRef,
    outcome_class: String,
}

fn load_task_outcome_lite(conn: &Connection, id: &str) -> Result<Option<TaskOutcomeLite>, DomainErrorInfo> {
    conn.query_row(
        "SELECT id, task_id, scope_type, scope_id, outcome_class FROM task_outcomes WHERE id = ?1",
        [id],
        |row| {
            let scope_type: String = row.get(2)?;
            let scope_id: String = row.get(3)?;
            Ok(TaskOutcomeLite { id: row.get(0)?, task_id: row.get(1)?, scope: scope_from_row(&scope_type, &scope_id), outcome_class: row.get(4)? })
        },
    ).optional().map_err(db_failure)
}

fn open_predictions_matching(
    conn: &Connection,
    env: &WorldEnv<'_>,
    scope: &ScopeRef,
    matches: impl Fn(&WorldPrediction) -> bool,
) -> Result<Vec<WorldPrediction>, DomainErrorInfo> {
    let mut out = Vec::new();
    for prediction in all_predictions(conn)? {
        if prediction.status != WorldPredictionStatus::Open { continue; }
        if prediction.scope.kind != scope.kind || prediction.scope.id != scope.id { continue; }
        if !is_visible(conn, env.ctx, &prediction.scope) { continue; }
        if !matches(&prediction) { continue; }
        out.push(prediction);
    }
    Ok(out)
}

fn apply_auto_settlement(
    conn: &Connection,
    env: &mut WorldEnv<'_>,
    prediction: &WorldPrediction,
    observed: Option<bool>,
    outcome_ref: Option<&str>,
    verification_run_id: Option<&str>,
    report: &mut WorldPredictionProcessReport,
) -> Result<bool, DomainErrorInfo> {
    if prediction_paused(conn, env, &prediction.scope) {
        report.skipped.push(format!("{}:paused", prediction.id));
        return Ok(false);
    }
    if let Some(observed_true) = observed {
        let input = WorldPredictionSettlement {
            observed_true, observed_at: None,
            outcome_ref: outcome_ref.map(str::to_string),
            verification_run_id: verification_run_id.map(str::to_string),
            intervention_contaminated: None, contaminated_reason: None, via: Some("auto".into()),
        };
        match settle_prediction(conn, env, &prediction.id, &input) {
            Ok(fresh) => {
                if let Some(trigger_ref) = scheduled_reflection_ref(&fresh) { report.reflections_scheduled.push(trigger_ref); }
                report.settled.push(fresh); Ok(true)
            }
            Err(failure) if matches!(failure.code, DomainErrorCode::MemoryInvalidTransition | DomainErrorCode::MemoryNotFound) => {
                report.skipped.push(format!("{}:{:?}", prediction.id, failure.code));
                Ok(false)
            }
            Err(failure) => Err(failure),
        }
    } else {
        // A verification without a pass/fail verdict or a non-terminal outcome class is never
        // reported as observed true or false: it settles as explicitly unscorable.
        let changed = conn.execute(
            "UPDATE world_predictions SET status = 'unscorable', outcome = 'unscorable', observed_true = NULL, brier = NULL, raw_brier = NULL, settled_at = ?1, outcome_ref = COALESCE(?2, outcome_ref), verification_run_id = COALESCE(?3, verification_run_id), updated_at = ?1 WHERE id = ?4 AND status = 'open'",
            params![env.now, outcome_ref, verification_run_id, &prediction.id],
        ).map_err(db_failure)?;
        if changed == 1 {
            if let Some(fresh) = load_prediction(conn, &prediction.id)? { report.unscorable.push(fresh); }
            Ok(true)
        } else { Ok(false) }
    }
}

fn settle_from_verification_run(
    conn: &Connection,
    env: &mut WorldEnv<'_>,
    run_id: &str,
    report: &mut WorldPredictionProcessReport,
) -> Result<bool, DomainErrorInfo> {
    let Some(run) = load_verification_run_lite(conn, run_id)? else {
        report.skipped.push("verification_run_not_found".to_string());
        return Ok(false);
    };
    let candidates = open_predictions_matching(conn, env, &run.scope.clone(), |prediction| {
        let resolver = prediction.resolver.trim();
        let implicit = matches!(resolver.to_ascii_lowercase().as_str(), "verification" | "verification_run" | "host_verification" | "verification_pass")
            || resolver == format!("verification:{}", run.id);
        if !implicit { return false; }
        match prediction.resolver_ref.as_deref() {
            None => true,
            Some(reference) => reference == run.id
                || run.contract_id.as_deref() == Some(reference)
                || run.task_id.as_deref() == Some(reference),
        }
    })?;
    let mut changed = false;
    for prediction in candidates {
        changed |= apply_auto_settlement(conn, env, &prediction, run.passed, None, Some(&run.id), report)?;
    }
    Ok(changed)
}

fn settle_from_task_outcome(
    conn: &Connection,
    env: &mut WorldEnv<'_>,
    outcome_id: &str,
    report: &mut WorldPredictionProcessReport,
) -> Result<bool, DomainErrorInfo> {
    let Some(outcome) = load_task_outcome_lite(conn, outcome_id)? else {
        report.skipped.push("task_outcome_not_found".to_string());
        return Ok(false);
    };
    let candidates = open_predictions_matching(conn, env, &outcome.scope.clone(), |prediction| {
        let resolver = prediction.resolver.trim();
        let implicit = matches!(resolver.to_ascii_lowercase().as_str(), "task_outcome" | "outcome" | "task_result")
            || resolver == format!("outcome:{}", outcome.id);
        if !implicit { return false; }
        match prediction.resolver_ref.as_deref() {
            None => true,
            Some(reference) => reference == outcome.id || reference == outcome.task_id,
        }
    })?;
    let observed = match outcome.outcome_class.as_str() {
        "verified_success" => Some(true),
        "failed" => Some(false),
        _ => None,
    };
    let mut changed = false;
    for prediction in candidates {
        changed |= apply_auto_settlement(conn, env, &prediction, observed, Some(&outcome.id), None, report)?;
    }
    Ok(changed)
}

pub(crate) fn process_predictions(conn: &Connection, env: &mut WorldEnv<'_>, options: &WorldPredictionProcessOptions) -> Result<WorldPredictionProcessReport, DomainErrorInfo> {
    let limit = clamp_limit(options.limit, 100, 500);
    let mut report = empty_report();
    let open = all_predictions(conn)?;
    for prediction in open {
        if report.expired.len() >= limit { break; }
        if prediction.status != WorldPredictionStatus::Open { continue; }
        if !is_visible(conn, env.ctx, &prediction.scope) { continue; }
        if prediction_paused(conn, env, &prediction.scope) { continue; }
        if prediction.deadline.as_str() > env.now { continue; }
        let changed = conn.execute(
            "UPDATE world_predictions SET status = 'expired', outcome = 'expired', settled_at = ?1, updated_at = ?1 WHERE id = ?2 AND status = 'open'",
            params![env.now, prediction.id],
        ).map_err(db_failure)?;
        if changed == 1 {
            if let Some(fresh) = load_prediction(conn, &prediction.id)? {
                if let Some(trigger_ref) = schedule_prediction_reflection(conn, env, &fresh)? { report.reflections_scheduled.push(trigger_ref); }
                report.expired.push(fresh);
            }
        }
    }
    let mut changed = !report.expired.is_empty();
    if let Some(run_id) = options.verification_run_id.as_deref().map(str::trim).filter(|value| !value.is_empty()) {
        changed |= settle_from_verification_run(conn, env, run_id, &mut report)?;
    }
    if let Some(outcome_id) = options.task_outcome_id.as_deref().map(str::trim).filter(|value| !value.is_empty()) {
        changed |= settle_from_task_outcome(conn, env, outcome_id, &mut report)?;
    }
    if changed {
        super::calibration::rebuild_calibration(conn, env)?;
        super::calibration::rebuild_meta(conn, env)?;
    }
    Ok(report)
}

/// Automatic settlement triggered by the verification write transaction itself.
pub(crate) fn auto_settle_verification_run(
    conn: &Connection, ctx: &CallCtx, now: &str, ids: &mut IdBag, run_id: &str,
) -> Result<(), DomainErrorInfo> {
    let mut env = WorldEnv { ctx, now, ids };
    let mut report = empty_report();
    let changed = settle_from_verification_run(conn, &mut env, run_id, &mut report)?;
    if changed {
        super::calibration::rebuild_calibration(conn, &env)?;
        super::calibration::rebuild_meta(conn, &env)?;
    }
    Ok(())
}

/// Automatic settlement triggered by the task-outcome write transaction itself.
pub(crate) fn auto_settle_task_outcome(
    conn: &Connection, ctx: &CallCtx, now: &str, ids: &mut IdBag, outcome_id: &str,
) -> Result<(), DomainErrorInfo> {
    let mut env = WorldEnv { ctx, now, ids };
    let mut report = empty_report();
    let changed = settle_from_task_outcome(conn, &mut env, outcome_id, &mut report)?;
    if changed {
        super::calibration::rebuild_calibration(conn, &env)?;
        super::calibration::rebuild_meta(conn, &env)?;
    }
    Ok(())
}
