//! Strategy assessment persistence over real evaluation math. Each estimator boundary is computed
//! in Rust (see math.rs); rows are stored with their observed evidence and never claim causality.
use super::math::{evaluate_strategy, StrategyEvaluation};
use super::{authorize_task_write, db_read, db_write, task_authorized};
use crate::error::invalid;
use crate::runtime::IdBag;
use crate::scopes::{scope_kind_str, validate_scope};
use dsh_copilot_contracts::core::{CallCtx, ScopeKind, ScopeRef};
use dsh_copilot_contracts::error::DomainErrorInfo;
use dsh_copilot_contracts::memory_evaluation::*;
use rusqlite::{params, Connection, OptionalExtension, Row};
use serde_json::{json, Value};

fn estimator_str(value: StrategyEstimator) -> &'static str {
    match value {
        StrategyEstimator::OnlineProgress => "online-progress", StrategyEstimator::MonteCarlo => "MC",
        StrategyEstimator::Td => "TD", StrategyEstimator::Gae => "GAE", StrategyEstimator::Pav => "PAV",
        StrategyEstimator::MemQ => "MemQ", StrategyEstimator::Shapley => "Shapley",
    }
}
fn parse_estimator(value: &str) -> StrategyEstimator {
    match value {
        "MC" => StrategyEstimator::MonteCarlo, "TD" => StrategyEstimator::Td, "GAE" => StrategyEstimator::Gae,
        "PAV" => StrategyEstimator::Pav, "MemQ" => StrategyEstimator::MemQ, "Shapley" => StrategyEstimator::Shapley,
        _ => StrategyEstimator::OnlineProgress,
    }
}
fn status_str(value: StrategyStatus) -> &'static str {
    match value {
        StrategyStatus::Estimated => "estimated", StrategyStatus::Observed => "observed", StrategyStatus::Unknown => "unknown",
        StrategyStatus::InsufficientSample => "insufficient-sample", StrategyStatus::Invalid => "invalid",
    }
}
fn parse_status(value: &str) -> StrategyStatus {
    match value {
        "estimated" => StrategyStatus::Estimated, "observed" => StrategyStatus::Observed, "unknown" => StrategyStatus::Unknown,
        "insufficient-sample" => StrategyStatus::InsufficientSample, "invalid" => StrategyStatus::Invalid,
        _ => StrategyStatus::Unknown,
    }
}
fn scope_str(value: StrategyScope) -> &'static str {
    match value { StrategyScope::Local => "local", StrategyScope::Global => "global" }
}
fn parse_scope(value: &str) -> StrategyScope { if value == "global" { StrategyScope::Global } else { StrategyScope::Local } }

fn strategy_from_row(row: &Row<'_>) -> rusqlite::Result<StrategyAssessment> {
    let estimator: String = row.get("estimator")?;
    let status: String = row.get("status")?;
    let assessment_scope: String = row.get("assessment_scope")?;
    let predicted_json: Option<String> = row.get("predicted_json")?;
    let observed_json: Option<String> = row.get("observed_json")?;
    let calibration_json: Option<String> = row.get("calibration_json")?;
    let evidence_json: String = row.get("evidence_refs_json")?;
    let ci_low: Option<f64> = row.get("ci_low")?;
    let ci_high: Option<f64> = row.get("ci_high")?;
    let ci_level: Option<f64> = row.get("ci_level")?;
    let ci = match (ci_low, ci_high, ci_level) {
        (Some(low), Some(high), Some(level)) => Some(StrategyCredibleInterval { low, high, level }),
        _ => None,
    };
    let causal: i64 = row.get("causal_claim")?;
    Ok(StrategyAssessment {
        id: row.get("id")?, batch_id: row.get("batch_id")?, task_id: row.get("task_id")?,
        plan_ref: row.get("plan_ref")?, scope: parse_scope(&assessment_scope), estimator: parse_estimator(&estimator),
        baseline: row.get("baseline")?, horizon: row.get("horizon")?, n: row.get("n")?, se: row.get("se")?, ci,
        identifiability: row.get("identifiability")?, status: parse_status(&status),
        predicted: predicted_json.and_then(|text| serde_json::from_str(&text).ok()).unwrap_or(Value::Null),
        observed: observed_json.and_then(|text| serde_json::from_str(&text).ok()).unwrap_or(Value::Null),
        utility: row.get("utility")?, strategy_value: row.get("strategy_value")?, state_value: row.get("state_value")?,
        advantage: row.get("advantage")?,
        calibration: calibration_json.and_then(|text| serde_json::from_str(&text).ok()),
        method: row.get("method")?, rationale: row.get("rationale")?, causal_claim: causal != 0,
        evidence_refs: serde_json::from_str(&evidence_json).unwrap_or_default(), created_at: row.get("created_at")?,
    })
}

fn insert_strategy(conn: &Connection, id: &str, input: &StrategyAssessmentInput, evaluation: &StrategyEvaluation, scope: &ScopeRef, now: &str) -> Result<StrategyAssessment, DomainErrorInfo> {
    let assessment_scope = input.scope.unwrap_or(StrategyScope::Local);
    let predicted_json = if evaluation.predicted.is_null() { None } else { Some(serde_json::to_string(&evaluation.predicted).unwrap_or_else(|_| "null".into())) };
    let observed_json = if evaluation.observed.is_null() { None } else { Some(serde_json::to_string(&evaluation.observed).unwrap_or_else(|_| "null".into())) };
    let calibration_json = evaluation.calibration.as_ref().and_then(|calibration| serde_json::to_string(calibration).ok());
    let evidence: Vec<String> = input.evidence_refs.clone().unwrap_or_default();
    conn.execute(
        "INSERT INTO strategy_assessments(id, batch_id, task_id, plan_ref, assessment_scope, scope_type, scope_id, estimator, baseline, horizon, n, se, ci_low, ci_high, ci_level, identifiability, status, predicted_json, observed_json, utility, strategy_value, state_value, advantage, calibration_json, method, rationale, causal_claim, evidence_refs_json, created_at) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,?20,?21,?22,?23,?24,?25,?26,?27,?28,?29)",
        params![
            id, input.batch_id, input.task_id, input.plan_ref, scope_str(assessment_scope),
            scope_kind_str(scope.kind), scope.id, estimator_str(input.estimator), evaluation.baseline,
            evaluation.horizon, evaluation.n, evaluation.se,
            evaluation.ci.as_ref().map(|ci| ci.low), evaluation.ci.as_ref().map(|ci| ci.high), evaluation.ci.as_ref().map(|ci| ci.level),
            evaluation.identifiability, status_str(evaluation.status), predicted_json, observed_json,
            evaluation.utility, evaluation.strategy_value, evaluation.state_value, evaluation.advantage,
            calibration_json, evaluation.method, evaluation.rationale, if evaluation.causal_claim { 1 } else { 0 },
            serde_json::to_string(&evidence).unwrap_or_else(|_| "[]".into()), now,
        ],
    ).map_err(db_write)?;
    conn.query_row("SELECT * FROM strategy_assessments WHERE id = ?1", [id], strategy_from_row).map_err(db_read)
}

pub(crate) fn insert_strategy_with_id(
    conn: &Connection, input: StrategyAssessmentInput, ctx: &CallCtx, now: &str, id: String, scope_override: Option<ScopeRef>,
) -> Result<StrategyAssessment, DomainErrorInfo> {
    let task_id = input.task_id.trim().to_string();
    if task_id.is_empty() { return Err(invalid("strategy assessment taskId is required")); }
    authorize_task_write(conn, ctx, &task_id)?;
    let scope = scope_override.unwrap_or(ScopeRef { kind: ScopeKind::Task, id: task_id.clone() });
    validate_scope(&scope)?;
    let evaluation = evaluate_strategy(&input);
    insert_strategy(conn, &id, &input, &evaluation, &scope, now)
}

pub(crate) fn record_strategy(conn: &Connection, input: StrategyAssessmentInput, ctx: &CallCtx, now: &str, ids: &mut IdBag) -> Result<StrategyAssessment, DomainErrorInfo> {
    let task_id = input.task_id.trim().to_string();
    if task_id.is_empty() { return Err(invalid("strategy assessment taskId is required")); }
    authorize_task_write(conn, ctx, &task_id)?;
    let id = ids.next()?;
    let scope = ScopeRef { kind: ScopeKind::Task, id: task_id };
    let evaluation = evaluate_strategy(&input);
    insert_strategy(conn, &id, &input, &evaluation, &scope, now)
}

pub(crate) fn list_strategies(conn: &Connection, task_id: Option<&str>, limit: u32) -> Result<Vec<StrategyAssessment>, DomainErrorInfo> {
    let mut out = Vec::new();
    let mut statement = conn.prepare("SELECT * FROM strategy_assessments ORDER BY created_at ASC, rowid ASC").map_err(db_read)?;
    let rows = statement.query_map([], strategy_from_row).map_err(db_read)?;
    for row in rows {
        let strategy = row.map_err(db_read)?;
        if let Some(task) = task_id { if strategy.task_id != task { continue; } }
        out.push(strategy);
        if out.len() >= limit as usize { break; }
    }
    Ok(out)
}

pub(crate) fn list_strategies_visible(conn: &Connection, task_id: Option<&str>, limit: u32, ctx: &CallCtx) -> Result<Vec<StrategyAssessment>, DomainErrorInfo> {
    let mut out = Vec::new();
    for strategy in list_strategies(conn, task_id, 1000)? {
        if !task_authorized(conn, ctx, &strategy.task_id) { continue; }
        out.push(strategy);
        if out.len() >= limit as usize { break; }
    }
    Ok(out)
}

pub(crate) fn load_strategy_by_batch(conn: &Connection, batch_id: &str) -> Result<Option<StrategyAssessment>, DomainErrorInfo> {
    conn.query_row("SELECT * FROM strategy_assessments WHERE batch_id = ?1 ORDER BY rowid DESC LIMIT 1", [batch_id], strategy_from_row).optional().map_err(db_read)
}

#[allow(dead_code)]
fn _keep_json_import() -> Value { json!(null) }
