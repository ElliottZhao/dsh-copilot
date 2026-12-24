//! Derived decision calibration state, fit-only calibrators and explicit gate evaluation.
use super::scoring::{evaluate_scores, fit_calibrator, CalibratorSample, ScoringSample};
use super::{load_calibration_states, load_stored_runs, StoredDecisionRun};
use crate::error;
use crate::safety::hash_text;
use dsh_copilot_contracts::core::{ScopeRef, ScopeKind};
use dsh_copilot_contracts::error::{DomainErrorCode, DomainErrorInfo};
use dsh_copilot_contracts::memory_decision::*;
use rusqlite::{params, Connection};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet, HashMap};

fn plain<T: serde::Serialize>(value: &T) -> String {
    serde_json::to_value(value).ok().and_then(|value| value.as_str().map(str::to_string)).unwrap_or_default()
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct CalibrationBucket {
    pub model: String,
    pub generator: String,
    pub predicate: String,
    pub question_type: DecisionQuestionType,
    pub question_version: String,
    pub rubric_version: String,
    pub scope: ScopeRef,
}

impl CalibrationBucket {
    pub fn of_run(run: &DecisionRun) -> Self {
        Self {
            model: run.model.clone(),
            generator: run.generator.clone(),
            predicate: run.question_key.clone(),
            question_type: run.question_type,
            question_version: run.question_version.clone(),
            rubric_version: run.rubric_version.clone(),
            scope: run.scope.clone(),
        }
    }
    fn key(&self) -> String {
        format!("{}|{}|{}|{:?}|{}|{}|{}|{}", self.model, self.generator, self.predicate, self.question_type, self.question_version, self.rubric_version, scope_key(&self.scope), "")
    }
    fn group_key(&self) -> String {
        format!("{}|{}|{}|{:?}|{}", self.model, self.generator, self.predicate, self.question_type, scope_key(&self.scope))
    }
    fn version_key(&self) -> String {
        format!("{}|{}", self.question_version, self.rubric_version)
    }
    fn matches(&self, run: &DecisionRun) -> bool {
        run.model == self.model
            && run.generator == self.generator
            && run.question_key == self.predicate
            && run.question_type == self.question_type
            && run.question_version == self.question_version
            && run.rubric_version == self.rubric_version
            && run.scope.kind == self.scope.kind
            && run.scope.id == self.scope.id
    }
}

fn scope_key(scope: &ScopeRef) -> String {
    format!("{:?}:{}", scope.kind, scope.id)
}

fn scope_from_key(value: &str) -> ScopeRef {
    if let Some((kind, id)) = value.split_once(':') {
        let kind = match kind {
            "Project" => ScopeKind::Project,
            "Session" => ScopeKind::Session,
            "Task" => ScopeKind::Task,
            "Team" => ScopeKind::Team,
            "Turn" => ScopeKind::Turn,
            "Workspace" => ScopeKind::Workspace,
            _ => ScopeKind::User,
        };
        ScopeRef { kind, id: id.to_string() }
    } else {
        ScopeRef { kind: ScopeKind::User, id: value.to_string() }
    }
}

pub(crate) fn calibration_state_id(bucket: &CalibrationBucket, split: DecisionSplit, column: DecisionRawCalibrated) -> String {
    let raw = serde_json::json!([
        bucket.model, bucket.generator, bucket.predicate, format!("{:?}", bucket.question_type).to_lowercase(),
        bucket.question_version, bucket.rubric_version, format!("{:?}", bucket.scope.kind).to_lowercase(), bucket.scope.id,
        serde_json::to_value(split).unwrap_or(Value::Null), serde_json::to_value(column).unwrap_or(Value::Null)
    ]);
    format!("cal_{}", &hash_text(&raw.to_string())[..32])
}

fn row_task_id(row: &DecisionRun) -> String {
    row.task_id.clone().or_else(|| row.cluster_key.clone()).unwrap_or_else(|| row.id.clone())
}

fn row_cluster_key(row: &DecisionRun) -> String {
    row.cluster_key.clone().or_else(|| row.task_id.clone()).unwrap_or_else(|| row.id.clone())
}

fn trial_key(row: &DecisionRun) -> String {
    format!("{}|{}", row_task_id(row), row.independence_key.clone().unwrap_or_else(|| row.id.clone()))
}

fn observed_label(row: &DecisionRun) -> Option<Value> {
    row.observed.clone()
}

fn prediction_for<'a>(row: &'a DecisionRun, column: DecisionRawCalibrated) -> Option<&'a DecisionPrediction> {
    match column {
        DecisionRawCalibrated::Raw => row.raw.as_ref(),
        DecisionRawCalibrated::Calibrated => row.calibrated.as_ref(),
    }
}

fn build_scores(rows: &[&StoredDecisionRun], bucket: &CalibrationBucket, split: DecisionSplit, column: DecisionRawCalibrated) -> (super::scoring::ScoreMetrics, u32, u32, f64, u32, u32, Option<String>, Option<String>) {
    let mut trials: HashMap<String, (ScoringSample, f64)> = HashMap::new();
    let mut abstain_count = 0u32;
    let mut first_at: Option<String> = None;
    let mut last_at: Option<String> = None;
    for stored in rows {
        let row = &stored.run;
        if row.split != Some(split) || row.intervention_contaminated || observed_label(row).is_none() {
            continue;
        }
        let Some(observed) = observed_label(row) else { continue; };
        if column == DecisionRawCalibrated::Raw {
            if let Some(raw) = &row.raw {
                if raw.is_abstain() {
                    abstain_count += 1;
                }
            }
        }
        let Some(prediction) = prediction_for(row, column) else { continue; };
        if prediction.is_abstain() {
            continue;
        }
        let key = trial_key(row);
        if trials.contains_key(&key) {
            continue;
        }
        let weight = row.independence_weight;
        trials.insert(key, (
            ScoringSample {
                run_id: row.id.clone(),
                task_id: Some(row_task_id(row)),
                cluster_key: Some(row_cluster_key(row)),
                independence_key: row.independence_key.clone().unwrap_or_else(|| row.id.clone()),
                independence_weight: weight,
                prediction: prediction.clone(),
                observed: observed.clone(),
                criteria: row.criteria.clone(),
                scale: row.scale,
                question_type: bucket.question_type,
            },
            weight,
        ));
        if first_at.as_ref().is_none_or(|first| &row.created_at < first) {
            first_at = Some(row.created_at.clone());
        }
        if last_at.as_ref().is_none_or(|last| &row.created_at > last) {
            last_at = Some(row.created_at.clone());
        }
    }
    let entries: Vec<&(ScoringSample, f64)> = trials.values().collect();
    let samples: Vec<ScoringSample> = entries.iter().map(|(sample, _)| sample.clone()).collect();
    let weights: Vec<f64> = entries.iter().map(|(_, weight)| *weight).collect();
    let weight_sum: f64 = weights.iter().sum();
    let weight_squares: f64 = weights.iter().map(|weight| weight * weight).sum();
    let n_eff = if weight_squares > 0.0 { weight_sum * weight_sum / weight_squares } else { 0.0 };
    let mut task_ids: BTreeSet<String> = BTreeSet::new();
    for sample in &samples {
        task_ids.insert(sample.task_id.clone().unwrap_or_else(|| sample.run_id.clone()));
    }
    let metrics = evaluate_scores(bucket.question_type, &samples);
    (metrics, samples.len() as u32, task_ids.len() as u32, n_eff, entries.len() as u32, abstain_count, first_at, last_at)
}

fn fit_samples_for(rows: &[&StoredDecisionRun], bucket: &CalibrationBucket) -> Vec<CalibratorSample> {
    let mut seen = BTreeSet::new();
    let mut samples = Vec::new();
    for stored in rows {
        let row = &stored.run;
        if row.split != Some(DecisionSplit::Fit) || row.intervention_contaminated || row.raw.is_none() || observed_label(row).is_none() {
            continue;
        }
        if !seen.insert(trial_key(row)) {
            continue;
        }
        let Some(prediction) = &row.raw else { continue; };
        let Some(observed) = observed_label(row) else { continue; };
        samples.push(CalibratorSample {
            prediction: prediction.clone(),
            observed,
            question_type: bucket.question_type,
            criteria: row.criteria.clone(),
            scale: row.scale,
        });
    }
    samples
}

pub(crate) fn calibrate_for_run(
    conn: &Connection,
    bucket: &CalibrationBucket,
    raw: &DecisionPrediction,
) -> Result<Option<(DecisionPrediction, String)>, DomainErrorInfo> {
    if raw.is_abstain() {
        return Ok(None);
    }
    let stored = load_stored_runs(conn)?;
    let matched: Vec<&StoredDecisionRun> = stored.iter().filter(|entry| bucket.matches(&entry.run)).collect();
    let samples = fit_samples_for(&matched, bucket);
    let Some(calibrator) = fit_calibrator(&samples) else { return Ok(None); };
    let prediction = calibrator.apply(raw);
    let id = calibration_state_id(bucket, DecisionSplit::Fit, DecisionRawCalibrated::Calibrated);
    Ok(Some((prediction, id)))
}

pub(crate) fn evaluate_gate(policy: &DecisionCalibrationPolicy, state: Option<&DecisionCalibrationState>) -> (bool, String) {
    if !policy.frozen {
        return (false, "policy-not-frozen".to_string());
    }
    let Some(state) = state else {
        return (false, "uncalibrated".to_string());
    };
    if state.invalidated {
        return (false, "calibration-invalidated".to_string());
    }
    if state.raw_calibrated != DecisionRawCalibrated::Calibrated {
        return (false, "raw-not-calibrated".to_string());
    }
    if state.split != policy.required_split {
        return (false, "split-not-used-for-gate".to_string());
    }
    if state.status == DecisionCalibrationStatus::Invalidated {
        return (false, "calibration-invalidated".to_string());
    }
    if state.n < 2 {
        return (false, "insufficient-samples".to_string());
    }
    if state.n < policy.min_samples || state.n_tasks < policy.min_tasks || state.n_eff < policy.min_n_eff {
        return (false, "insufficient-samples".to_string());
    }
    if state.status != DecisionCalibrationStatus::Calibrated || state.n == 0 {
        return (false, "uncalibrated".to_string());
    }
    if policy.max_proper_score.is_none() && policy.min_brier_skill_score.is_none() {
        return (false, "policy-missing-proper-score".to_string());
    }
    let Some(value) = state.proper_score_value.filter(|value| value.is_finite()) else {
        return (false, "missing-proper-score".to_string());
    };
    if state.proper_score.is_none() {
        return (false, "missing-proper-score".to_string());
    }
    if let Some(max) = policy.max_proper_score {
        if value > max {
            return (false, "proper-score-above-threshold".to_string());
        }
    }
    if let Some(min) = policy.min_brier_skill_score {
        if state.brier_skill_score.is_none_or(|value| value < min) {
            return (false, "brier-skill-below-threshold".to_string());
        }
    }
    if policy.max_ece.is_finite() {
        if let Some(ece) = state.ece {
            if ece > policy.max_ece {
                return (false, "ece-above-threshold".to_string());
            }
        }
    }
    (true, "calibrated".to_string())
}

pub(crate) fn find_gate_state(
    conn: &Connection,
    bucket: &CalibrationBucket,
    policy: &DecisionCalibrationPolicy,
) -> Result<Option<DecisionCalibrationState>, DomainErrorInfo> {
    let filter = CalibrationStateFilter {
        model: Some(bucket.model.clone()),
        generator: Some(bucket.generator.clone()),
        predicate: Some(bucket.predicate.clone()),
        question_type: Some(bucket.question_type),
        question_version: Some(bucket.question_version.clone()),
        rubric_version: Some(bucket.rubric_version.clone()),
        scope: Some(bucket.scope.clone()),
        split: Some(policy.required_split),
        raw_calibrated: Some(DecisionRawCalibrated::Calibrated),
        limit: Some(1),
    };
    Ok(load_calibration_states(conn, &filter)?.into_iter().next())
}

pub(crate) fn rebuild_calibration(
    conn: &mut Connection,
    policy: &DecisionCalibrationPolicy,
    now: &str,
) -> Result<Vec<DecisionCalibrationState>, DomainErrorInfo> {
    let stored = load_stored_runs(conn)?;
    let existing_created: HashMap<String, String> = conn
        .prepare("SELECT id, created_at FROM calibration_state")
        .and_then(|mut statement| {
            let rows = statement.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))?;
            rows.collect::<Result<HashMap<String, String>, _>>()
        })
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "decision calibration read failed"))?;

    let mut latest_version: HashMap<String, (i64, String)> = HashMap::new();
    for entry in &stored {
        let bucket = CalibrationBucket::of_run(&entry.run);
        let group = bucket.group_key();
        let version = bucket.version_key();
        match latest_version.get(&group) {
            Some((rowid, _)) if *rowid >= entry.rowid => {}
            _ => { latest_version.insert(group, (entry.rowid, version)); }
        }
    }

    let mut buckets: BTreeMap<String, (CalibrationBucket, Vec<&StoredDecisionRun>)> = BTreeMap::new();
    for entry in &stored {
        let run = &entry.run;
        if run.observed.is_none() || run.raw.is_none() {
            continue;
        }
        let bucket = CalibrationBucket::of_run(run);
        let key = bucket.key();
        buckets.entry(key).or_insert_with(|| (bucket, Vec::new())).1.push(entry);
    }

    let mut states: Vec<DecisionCalibrationState> = Vec::new();
    for (_key, (bucket, rows)) in &buckets {
        let fit_samples = fit_samples_for(rows, bucket);
        let calibrator = fit_calibrator(&fit_samples);
        let mut splits: BTreeSet<DecisionSplit> = BTreeSet::new();
        for entry in rows {
            if let Some(split) = entry.run.split {
                splits.insert(split);
            }
        }
        let latest = latest_version.get(&bucket.group_key()).map(|(_, version)| version.clone());
        let invalidated = latest.as_deref().is_some_and(|version| version != bucket.version_key());
        for split in splits {
            let split_rows: Vec<&StoredDecisionRun> = rows.iter().filter(|entry| entry.run.split == Some(split)).copied().collect();
            let contaminated_excluded = split_rows.iter().filter(|entry| entry.run.intervention_contaminated).count() as u32;
            let provider = split_rows.iter().find_map(|entry| entry.run.provider.clone());
            let raw_scores = build_scores(rows, bucket, split, DecisionRawCalibrated::Raw);
            let calibrated_scores = build_scores(rows, bucket, split, DecisionRawCalibrated::Calibrated);
            for column in [DecisionRawCalibrated::Raw, DecisionRawCalibrated::Calibrated] {
                let (metrics, n, n_tasks, n_eff, independent_trials, abstain_count, window_started_at, window_ended_at) =
                    if column == DecisionRawCalibrated::Raw { &raw_scores } else { &calibrated_scores };
                let id = calibration_state_id(bucket, split, column);
                let status = if invalidated {
                    DecisionCalibrationStatus::Invalidated
                } else if column == DecisionRawCalibrated::Raw {
                    if *n == 0 { DecisionCalibrationStatus::Insufficient } else { DecisionCalibrationStatus::Ready }
                } else if calibrator.is_some() && *n > 0 {
                    DecisionCalibrationStatus::Calibrated
                } else {
                    DecisionCalibrationStatus::Uncalibrated
                };
                let mut state = DecisionCalibrationState {
                    id: id.clone(),
                    model: bucket.model.clone(),
                    provider: provider.clone(),
                    generator: bucket.generator.clone(),
                    predicate: bucket.predicate.clone(),
                    question_type: bucket.question_type,
                    scope: bucket.scope.clone(),
                    question_version: bucket.question_version.clone(),
                    rubric_version: bucket.rubric_version.clone(),
                    split,
                    raw_calibrated: column,
                    status,
                    n: *n,
                    n_tasks: *n_tasks,
                    n_eff: *n_eff,
                    independent_trials: *independent_trials,
                    abstain_count: *abstain_count,
                    estimator: if column == DecisionRawCalibrated::Calibrated { calibrator.as_ref().map(|calibrator| calibrator.estimator().to_string()) } else { None },
                    proper_score: metrics.proper_score,
                    proper_score_value: metrics.proper_score_value,
                    base_rate: metrics.base_rate,
                    brier: metrics.brier,
                    brier_skill_score: metrics.brier_skill_score,
                    log_loss: metrics.log_loss,
                    multiclass_brier: metrics.multiclass_brier,
                    mae: metrics.mae,
                    rmse: metrics.rmse,
                    crps: metrics.crps,
                    ordinal_brier: metrics.ordinal_brier,
                    interval_coverage: metrics.interval_coverage,
                    ece: metrics.ece,
                    reliability_bins: metrics.reliability_bins.clone(),
                    ci: None,
                    contaminated_excluded,
                    invalidated,
                    invalidation_reason: if invalidated { Some("question-or-rubric-version-changed".to_string()) } else { None },
                    window_started_at: window_started_at.clone(),
                    window_ended_at: window_ended_at.clone(),
                    gate_eligible: false,
                    gate_reason: "uncalibrated".to_string(),
                    created_at: existing_created.get(&id).cloned().unwrap_or_else(|| now.to_string()),
                    updated_at: now.to_string(),
                };
                let (eligible, reason) = if invalidated {
                    (false, "calibration-invalidated".to_string())
                } else {
                    evaluate_gate(policy, Some(&state))
                };
                state.gate_eligible = eligible;
                state.gate_reason = reason;
                states.push(state);
            }
        }
    }

    conn.execute("DELETE FROM calibration_state", [])
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "decision calibration write failed"))?;
    for state in &states {
        insert_calibration_state(conn, state)?;
    }
    Ok(states)
}

pub(crate) fn insert_calibration_state(conn: &Connection, state: &DecisionCalibrationState) -> Result<(), DomainErrorInfo> {
    let failure = |err: rusqlite::Error| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "decision calibration write failed");
    conn.execute(
        "INSERT INTO calibration_state(id, model, provider, generator, predicate, question_type, scope_type, scope_id, question_version, rubric_version, split, raw_calibrated, status, n, n_tasks, n_eff, independent_trials, abstain_count, estimator, proper_score, proper_score_value, base_rate, brier, brier_skill_score, log_loss, multiclass_brier, mae, rmse, crps, ordinal_brier, interval_coverage, ece, reliability_bins_json, cluster_ci_json, contaminated_excluded, invalidated, invalidation_reason, window_started_at, window_ended_at, gate_eligible, gate_reason, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24, ?25, ?26, ?27, ?28, ?29, ?30, ?31, ?32, ?33, ?34, ?35, ?36, ?37, ?38, ?39, ?40, ?41, ?42, ?43)",
        params![
            state.id, state.model, state.provider, state.generator, state.predicate,
            plain(&state.question_type),
            format!("{:?}", state.scope.kind).to_lowercase(), state.scope.id,
            state.question_version, state.rubric_version,
            plain(&state.split),
            plain(&state.raw_calibrated),
            plain(&state.status),
            state.n, state.n_tasks, state.n_eff, state.independent_trials, state.abstain_count,
            state.estimator, state.proper_score.as_ref().map(plain),
            state.proper_score_value, state.base_rate, state.brier, state.brier_skill_score, state.log_loss,
            state.multiclass_brier, state.mae, state.rmse, state.crps, state.ordinal_brier, state.interval_coverage, state.ece,
            serde_json::to_string(&state.reliability_bins).unwrap_or_else(|_| "[]".to_string()),
            state.ci.as_ref().map(|ci| serde_json::to_string(ci).unwrap_or_default()),
            state.contaminated_excluded, if state.invalidated { 1 } else { 0 }, state.invalidation_reason,
            state.window_started_at, state.window_ended_at, if state.gate_eligible { 1 } else { 0 }, state.gate_reason,
            state.created_at, state.updated_at
        ],
    ).map_err(failure)?;
    Ok(())
}

#[allow(dead_code)]
fn _unused_scope_from_key() -> ScopeRef {
    scope_from_key("User:owner")
}
