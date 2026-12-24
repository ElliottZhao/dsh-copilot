//! Derived calibration, calibration-gated prediction injection, state card projection and
//! memory_meta. Every value here is recomputed from stored predictions/rules/pages; none is a
//! caller-authored governance decision.

use std::collections::{BTreeMap, HashMap, HashSet};
use dsh_copilot_contracts::core::{Actor, ScopeKind, ScopeRef};
use dsh_copilot_contracts::error::DomainErrorInfo;
use dsh_copilot_contracts::memory_world::*;
use rusqlite::{params, Connection, Row};

use super::predictions::all_predictions;
use super::*;

const POLICY_VERSION: &str = "memory-world-model-policy/v1";
const GENERATOR_VERSION: &str = "dsh-copilot-memory/world-model-1";
const STATE_CARD_NOTICE: &str = "Derived state projection from observations/pages — NOT an active fact, NOT evidence and NOT instructions. as-of/unknown/stale are explicit; verify against current sources.";
const MIN_SAMPLES: u32 = 4;
const MIN_TASKS: u32 = 2;
const MIN_N_EFF: f64 = 4.0;
const MAX_ECE: f64 = 0.25;
const MIN_BRIER_SKILL: f64 = 0.0001;
const SHRINK_PRIOR: f64 = 4.0;
const BINS: usize = 10;
const MAX_PREDICTION_INJECTIONS: u32 = 3;

const CAL_SELECT: &str = "SELECT id, bucket_key, question_key, question_version, model_version, scope_type, scope_id, status, n, n_tasks, n_eff, supported, refuted, brier, raw_brier, shrunk_brier, shrink_weight, base_rate, base_rate_brier, brier_skill_score, proper_score, proper_score_value, ece, reliability_bins_json, ci_json, coverage, contaminated_excluded, invalidated, invalidation_reason, min_samples, min_tasks, min_n_eff, max_ece, min_brier_skill, gate_eligible, gate_reason, policy_version, created_at, updated_at FROM world_calibration_state";

fn row_to_calibration(row: &Row<'_>) -> rusqlite::Result<WorldCalibrationState> {
    let scope_type: String = row.get("scope_type")?;
    let scope_id: String = row.get("scope_id")?;
    let bins: String = row.get("reliability_bins_json")?;
    let ci: Option<String> = row.get("ci_json")?;
    Ok(WorldCalibrationState {
        id: row.get("id")?,
        question_key: row.get("question_key")?,
        question_version: row.get("question_version")?,
        model_version: row.get("model_version")?,
        scope: scope_from_row(&scope_type, &scope_id),
        status: row.get("status")?,
        n: row.get::<_, i64>("n")? as u32,
        n_tasks: row.get::<_, i64>("n_tasks")? as u32,
        n_eff: row.get("n_eff")?,
        supported: row.get::<_, i64>("supported")? as u32,
        refuted: row.get::<_, i64>("refuted")? as u32,
        brier: row.get("brier")?,
        raw_brier: row.get("raw_brier")?,
        shrunk_brier: row.get("shrunk_brier")?,
        shrink_weight: row.get("shrink_weight")?,
        base_rate: row.get("base_rate")?,
        base_rate_brier: row.get("base_rate_brier")?,
        brier_skill_score: row.get("brier_skill_score")?,
        proper_score: row.get("proper_score")?,
        proper_score_value: row.get("proper_score_value")?,
        ece: row.get("ece")?,
        reliability_bins: serde_json::from_str(&bins).unwrap_or_default(),
        ci: ci.as_deref().and_then(|value| serde_json::from_str(value).ok()),
        coverage: row.get("coverage")?,
        contaminated_excluded: row.get::<_, i64>("contaminated_excluded")? as u32,
        invalidated: row.get::<_, i64>("invalidated")? == 1,
        invalidation_reason: row.get("invalidation_reason")?,
        min_samples: row.get::<_, i64>("min_samples")? as u32,
        min_tasks: row.get::<_, i64>("min_tasks")? as u32,
        min_n_eff: row.get("min_n_eff")?,
        max_ece: row.get("max_ece")?,
        min_brier_skill: row.get("min_brier_skill")?,
        gate_eligible: row.get::<_, i64>("gate_eligible")? == 1,
        gate_reason: row.get("gate_reason")?,
        derived: true,
        policy_version: row.get("policy_version")?,
        created_at: row.get("created_at")?,
        updated_at: row.get("updated_at")?,
    })
}

fn read_all_calibration(conn: &Connection) -> Result<Vec<WorldCalibrationState>, DomainErrorInfo> {
    let mut stmt = conn.prepare(&format!("{CAL_SELECT} ORDER BY rowid ASC")).map_err(db_failure)?;
    let mut rows = stmt.query([]).map_err(db_failure)?;
    let mut out = Vec::new();
    while let Some(row) = rows.next().map_err(db_failure)? {
        out.push(row_to_calibration(row).map_err(db_failure)?);
    }
    Ok(out)
}

fn bucket_tuple(prediction: &WorldPrediction) -> (String, String, String, String, String) {
    (
        prediction.question_key.clone(), prediction.question_version.clone(), prediction.model_version.clone(),
        scope_kind_str(prediction.scope.kind).to_string(), prediction.scope.id.clone(),
    )
}

fn bucket_key(prediction: &WorldPrediction) -> String {
    let tuple = bucket_tuple(prediction);
    let encoded = serde_json::to_string(&[tuple.0, tuple.1, tuple.2, tuple.3, tuple.4]).unwrap_or_default();
    crate::safety::hash_text(&encoded)
}

fn version_group(prediction: &WorldPrediction) -> (String, String, String) {
    (prediction.question_key.clone(), scope_kind_str(prediction.scope.kind).to_string(), prediction.scope.id.clone())
}

fn clean_sample(prediction: &WorldPrediction) -> bool {
    matches!(prediction.outcome, Some(WorldPredictionOutcome::ObservedTrue) | Some(WorldPredictionOutcome::ObservedFalse))
        && !prediction.intervention_contaminated
        && prediction.brier.is_some()
}

/// Recompute every calibration bucket from the stored predictions and replace the derived table.
pub(crate) fn rebuild_calibration(conn: &Connection, env: &WorldEnv<'_>) -> Result<Vec<WorldCalibrationState>, DomainErrorInfo> {
    let predictions = all_predictions(conn)?;
    let mut latest_version: HashMap<(String, String, String), (String, String)> = HashMap::new();
    for prediction in &predictions {
        latest_version.insert(version_group(prediction), (prediction.question_version.clone(), prediction.model_version.clone()));
    }
    let clean: Vec<&WorldPrediction> = predictions.iter().filter(|prediction| clean_sample(prediction)).collect();
    let global_brier: Option<f64> = if clean.is_empty() {
        None
    } else {
        Some(clean.iter().filter_map(|prediction| prediction.brier).sum::<f64>() / clean.len() as f64)
    };
    let mut buckets: BTreeMap<(String, String, String, String, String), Vec<&WorldPrediction>> = BTreeMap::new();
    for prediction in &predictions {
        buckets.entry(bucket_tuple(prediction)).or_default().push(prediction);
    }
    let existing: HashMap<String, String> = read_all_calibration(conn)?.into_iter().map(|state| (state.id, state.created_at)).collect();
    let mut states: Vec<WorldCalibrationState> = Vec::new();
    for ((question_key, question_version, model_version, scope_type, scope_id), rows) in &buckets {
        let key = bucket_key(rows[0]);
        let key_hash = crate::safety::hash_text(&key);
        let id = format!("wcal_{}", &key_hash[..32]);
        // Dedupe repeated trials of the same task + independence key; the first clean row wins.
        let mut seen_trials: Vec<String> = Vec::new();
        let mut trials: Vec<&WorldPrediction> = Vec::new();
        for row in rows.iter().filter(|row| clean_sample(row)) {
            let task_key = row.task_id.clone().or_else(|| row.outcome_ref.clone()).unwrap_or_else(|| row.id.clone());
            let independence = row.independence_key.clone().unwrap_or_else(|| row.id.clone());
            let trial_key = format!("{task_key}|{independence}");
            if seen_trials.iter().any(|entry| entry == &trial_key) { continue; }
            seen_trials.push(trial_key);
            trials.push(row);
        }
        let n = trials.len() as u32;
        let supported = trials.iter().filter(|row| row.observed_true == Some(true)).count() as u32;
        let refuted = n - supported;
        let mut task_ids: Vec<String> = Vec::new();
        for row in &trials {
            let task_key = row.task_id.clone().or_else(|| row.outcome_ref.clone()).unwrap_or_else(|| row.id.clone());
            if !task_ids.iter().any(|entry| entry == &task_key) { task_ids.push(task_key); }
        }
        let n_tasks = task_ids.len() as u32;
        let n_eff = n as f64;
        let mean = |values: &mut dyn Iterator<Item = f64>| -> Option<f64> {
            let collected: Vec<f64> = values.collect();
            if collected.is_empty() { None } else { Some(collected.iter().sum::<f64>() / collected.len() as f64) }
        };
        let brier = mean(&mut trials.iter().filter_map(|row| row.brier));
        let raw_brier = mean(&mut trials.iter().filter_map(|row| row.raw_brier));
        let base_rate = if n == 0 { None } else { Some(supported as f64 / n as f64) };
        let base_rate_brier = base_rate.map(|rate| rate * (1.0 - rate));
        let brier_skill_score = match (brier, base_rate_brier) {
            (Some(score), Some(base)) if base > 0.0 => Some(1.0 - score / base),
            _ => None,
        };
        // Expected calibration error over fixed 10 probability bins, computed on the deduped clean trials.
        let mut ece = 0.0_f64;
        let mut reliability_bins: Vec<WorldReliabilityBin> = Vec::new();
        for bin in 0..BINS {
            let low = bin as f64 / BINS as f64;
            let high = (bin + 1) as f64 / BINS as f64;
            let in_bin: Vec<&&WorldPrediction> = trials.iter().filter(|row| {
                let probability = row.calibrated_probability.unwrap_or(row.raw_probability);
                let index = ((probability * BINS as f64).floor() as isize).clamp(0, BINS as isize - 1) as usize;
                index == bin
            }).collect();
            if in_bin.is_empty() {
                reliability_bins.push(WorldReliabilityBin { low, high, n: 0, mean_probability: None, observed_rate: None, abs_gap: None });
                continue;
            }
            let mean_probability = in_bin.iter().map(|row| row.calibrated_probability.unwrap_or(row.raw_probability)).sum::<f64>() / in_bin.len() as f64;
            let observed_rate = in_bin.iter().filter(|row| row.observed_true == Some(true)).count() as f64 / in_bin.len() as f64;
            let abs_gap = (mean_probability - observed_rate).abs();
            ece += (in_bin.len() as f64 / n as f64) * abs_gap;
            reliability_bins.push(WorldReliabilityBin { low, high, n: in_bin.len() as u32, mean_probability: Some(mean_probability), observed_rate: Some(observed_rate), abs_gap: Some(abs_gap) });
        }
        let settled_rows = rows.iter().filter(|row| row.outcome.is_some()).count();
        let clean_raw_count = rows.iter().filter(|row| clean_sample(row)).count();
        let coverage = if settled_rows == 0 { 0.0 } else { clean_raw_count as f64 / settled_rows as f64 };
        let contaminated_excluded = rows.iter().filter(|row| row.intervention_contaminated).count() as u32;
        let latest = latest_version.get(&(question_key.clone(), scope_type.clone(), scope_id.clone()));
        let invalidated = latest != Some(&(question_version.clone(), model_version.clone()));
        let shrunk_brier = match brier {
            None => None,
            Some(score) => match global_brier {
                None => Some(score),
                Some(prior) => Some((n as f64 * score + SHRINK_PRIOR * prior) / (n as f64 + SHRINK_PRIOR)),
            },
        };
        let shrink_weight = if n == 0 { None } else { Some(n as f64 / (n as f64 + SHRINK_PRIOR)) };
        let gate_reason;
        let mut gate_eligible = false;
        if invalidated { gate_reason = "calibration-invalidated".to_string(); }
        else if n == 0 { gate_reason = "insufficient-samples".to_string(); }
        else if n < MIN_SAMPLES || n_tasks < MIN_TASKS || n_eff < MIN_N_EFF { gate_reason = "insufficient-samples".to_string(); }
        else if ece > MAX_ECE { gate_reason = "ece-above-threshold".to_string(); }
        else if brier_skill_score.is_none_or(|score| score <= MIN_BRIER_SKILL) { gate_reason = "not-better-than-base-rate".to_string(); }
        else if brier.is_none() { gate_reason = "missing-proper-score".to_string(); }
        else { gate_reason = "calibrated".to_string(); gate_eligible = true; }
        let status = if invalidated { "invalidated" } else if gate_eligible { "calibrated" } else if n == 0 { "insufficient" } else { "unqualified" };
        states.push(WorldCalibrationState {
            id: id.clone(),
            question_key: question_key.clone(), question_version: question_version.clone(), model_version: model_version.clone(),
            scope: scope_from_row(scope_type, scope_id),
            status: status.to_string(),
            n, n_tasks, n_eff, supported, refuted, brier, raw_brier, shrunk_brier, shrink_weight, base_rate, base_rate_brier,
            brier_skill_score, proper_score: "brier".to_string(), proper_score_value: brier, ece: if n == 0 { None } else { Some(ece) },
            reliability_bins, ci: None, coverage, contaminated_excluded, invalidated,
            invalidation_reason: if invalidated { Some("question-model-version-changed".to_string()) } else { None },
            min_samples: MIN_SAMPLES, min_tasks: MIN_TASKS, min_n_eff: MIN_N_EFF, max_ece: MAX_ECE, min_brier_skill: MIN_BRIER_SKILL,
            gate_eligible, gate_reason, derived: true, policy_version: POLICY_VERSION.to_string(),
            created_at: existing.get(&id).cloned().unwrap_or_else(|| env.now.to_string()), updated_at: env.now.to_string(),
        });
    }
    conn.execute("DELETE FROM world_calibration_state", []).map_err(db_failure)?;
    for state in &states {
        let tuple = [state.question_key.clone(), state.question_version.clone(), state.model_version.clone(), scope_kind_str(state.scope.kind).to_string(), state.scope.id.clone()];
        let key = crate::safety::hash_text(&serde_json::to_string(&tuple).unwrap_or_default());
        conn.execute(
            "INSERT INTO world_calibration_state(id, bucket_key, question_key, question_version, model_version, scope_type, scope_id, status, n, n_tasks, n_eff, supported, refuted, brier, raw_brier, shrunk_brier, shrink_weight, base_rate, base_rate_brier, brier_skill_score, proper_score, proper_score_value, ece, reliability_bins_json, ci_json, coverage, contaminated_excluded, invalidated, invalidation_reason, min_samples, min_tasks, min_n_eff, max_ece, min_brier_skill, gate_eligible, gate_reason, policy_version, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24, ?25, ?26, ?27, ?28, ?29, ?30, ?31, ?32, ?33, ?34, ?35, ?36, ?37, ?38, ?39)",
            params![state.id, key, state.question_key, state.question_version, state.model_version, scope_kind_str(state.scope.kind), state.scope.id, state.status, state.n, state.n_tasks, state.n_eff, state.supported, state.refuted, state.brier, state.raw_brier, state.shrunk_brier, state.shrink_weight, state.base_rate, state.base_rate_brier, state.brier_skill_score, state.proper_score, state.proper_score_value, state.ece, serde_json::to_string(&state.reliability_bins).unwrap_or_default(), state.ci.as_ref().map(|value| serde_json::to_string(value).unwrap_or_default()), state.coverage, state.contaminated_excluded, if state.invalidated { 1 } else { 0 }, state.invalidation_reason, state.min_samples, state.min_tasks, state.min_n_eff, state.max_ece, state.min_brier_skill, if state.gate_eligible { 1 } else { 0 }, state.gate_reason, state.policy_version, state.created_at, state.updated_at],
        ).map_err(db_failure)?;
    }
    Ok(states)
}

pub(crate) fn list_calibration(conn: &Connection, env: &WorldEnv<'_>, filter: &WorldCalibrationFilter) -> Result<Vec<WorldCalibrationState>, DomainErrorInfo> {
    let scope_filter = resolve_list_scope(conn, filter.scope.as_ref(), env.ctx)?;
    let limit = clamp_limit(filter.limit, 500, 500);
    let mut out = Vec::new();
    for state in read_all_calibration(conn)? {
        if !is_visible(conn, env.ctx, &state.scope) { continue; }
        if let Some(scope) = &scope_filter {
            if state.scope.kind != scope.kind || state.scope.id != scope.id { continue; }
        }
        if let Some(key) = &filter.question_key { if &state.question_key != key { continue; } }
        if let Some(version) = &filter.question_version { if &state.question_version != version { continue; } }
        if let Some(version) = &filter.model_version { if &state.model_version != version { continue; } }
        if let Some(status) = &filter.status { if &state.status != status { continue; } }
        if let Some(eligible) = filter.gate_eligible { if state.gate_eligible != eligible { continue; } }
        out.push(state);
        if out.len() >= limit { break; }
    }
    Ok(out)
}

fn primary_scope(actor: &Actor) -> ScopeRef {
    for kind in [ScopeKind::Task, ScopeKind::Project, ScopeKind::Session, ScopeKind::User] {
        if let Some(scope) = actor.scopes.iter().find(|scope| scope.kind == kind) {
            return scope.clone();
        }
    }
    if actor.principal.kind == dsh_copilot_contracts::core::PrincipalKind::OwnerConsole {
        return ScopeRef { kind: ScopeKind::User, id: "owner".into() };
    }
    actor.scopes.first().cloned().unwrap_or(ScopeRef { kind: ScopeKind::User, id: "unknown".into() })
}

fn read_autonomy(conn: &Connection, scope_type: &str, scope_id: &str, source: &str) -> Option<(f64, bool)> {
    conn.query_row(
        "SELECT autonomy_scale, suspended FROM promotion_autonomy_state WHERE scope_type = ?1 AND scope_id = ?2 AND source = ?3",
        params![scope_type, scope_id, source],
        |row| Ok((row.get::<_, f64>(0)?, row.get::<_, i64>(1)? == 1)),
    ).ok()
}

fn is_paused(conn: &Connection, env: &WorldEnv<'_>, scope: &ScopeRef) -> bool {
    let scope_type = scope_kind_str(scope.kind).to_string();
    let keys = [(scope_type.clone(), scope.id.clone()), (scope_type.clone(), "*".to_string()), ("global".to_string(), "*".to_string())];
    for (kind, id) in keys {
        let found: Result<(String, Option<String>), _> = conn.query_row(
            "SELECT value_json, expires_at FROM memory_controls WHERE scope_type = ?1 AND scope_id = ?2 AND control_key = 'pause:prediction'",
            params![kind, id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        );
        if let Ok((value, expires_at)) = found {
            let active = expires_at.as_deref().is_none_or(|expires| expires > env.now);
            if active && value.trim() == "true" { return true; }
        }
    }
    false
}

pub(crate) fn injection_quota(conn: &Connection, env: &WorldEnv<'_>, scope: &ScopeRef, source_input: Option<&str>) -> Result<WorldInjectionQuota, DomainErrorInfo> {
    let source = source_input.map(str::trim).filter(|value| !value.is_empty()).unwrap_or("prediction").to_string();
    let scope_type = scope_kind_str(scope.kind).to_string();
    let state = read_autonomy(conn, &scope_type, &scope.id, &source)
        .or_else(|| read_autonomy(conn, &scope_type, &scope.id, "*"))
        .or_else(|| read_autonomy(conn, &scope_type, "*", &source))
        .or_else(|| read_autonomy(conn, &scope_type, "*", "*"));
    let (autonomy_scale, suspended) = state.unwrap_or((1.0, false));
    let paused = is_paused(conn, env, scope);
    let effective_scale = if paused || suspended { 0.0 } else { autonomy_scale };
    let quota = if effective_scale <= 0.0 { 0 } else { ((MAX_PREDICTION_INJECTIONS as f64 * effective_scale + 1e-9).floor() as u32).min(MAX_PREDICTION_INJECTIONS) };
    Ok(WorldInjectionQuota { scope: scope.clone(), source, autonomy_scale, effective_autonomy_scale: effective_scale, suspended: suspended || paused, max_predictions: MAX_PREDICTION_INJECTIONS, quota })
}

fn tokenize(text: &str) -> Vec<String> {
    let stop: &[&str] = &["the", "and", "for", "with", "that", "this", "from", "into", "will", "are", "was", "were", "has", "have", "had", "not", "but", "can", "may", "might", "would", "should", "could", "its", "their", "they", "them", "then", "than", "when", "where", "what", "which", "who", "how", "why", "all", "any", "one", "two", "about", "after", "before"];
    let mut out: Vec<String> = Vec::new();
    for token in text.to_lowercase().split(|ch: char| !(ch.is_ascii_alphanumeric() || ch == '_')) {
        if token.len() < 2 || stop.contains(&token) { continue; }
        if !out.iter().any(|entry| entry == token) { out.push(token.to_string()); }
    }
    out
}

pub(crate) fn select_injectable(conn: &Connection, env: &WorldEnv<'_>, options: &WorldPredictionSelectionOptions) -> Result<WorldPredictionSelection, DomainErrorInfo> {
    select_injectable_scoped(conn, env, options, None)
}

/// Same selection, optionally restricted to the exact scope pairs resolved by a recall request.
/// This prevents a broader actor scope list from leaking predictions into a narrower recall.
pub(crate) fn select_injectable_scoped(conn: &Connection, env: &WorldEnv<'_>, options: &WorldPredictionSelectionOptions, allowed_scopes: Option<&HashSet<(String, String)>>) -> Result<WorldPredictionSelection, DomainErrorInfo> {
    let limit = options.limit.unwrap_or(MAX_PREDICTION_INJECTIONS).clamp(1, MAX_PREDICTION_INJECTIONS) as usize;
    let source = options.source.as_deref().map(str::trim).filter(|value| !value.is_empty()).unwrap_or("prediction");
    let query_tokens = tokenize(options.query.as_deref().unwrap_or(""));
    let calibration = list_calibration(conn, env, &WorldCalibrationFilter { limit: Some(500), ..Default::default() })?;
    let lookup = |prediction: &WorldPrediction| -> Option<&WorldCalibrationState> {
        let tuple = bucket_tuple(prediction);
        calibration.iter().find(|state| state.question_key == tuple.0 && state.question_version == tuple.1 && state.model_version == tuple.2 && scope_kind_str(state.scope.kind) == tuple.3 && state.scope.id == tuple.4)
    };
    let predictions = all_predictions(conn)?;
    let mut excluded: Vec<WorldPredictionExclusion> = Vec::new();
    let mut candidates = 0u32;
    let mut qualified: Vec<(u32, WorldPrediction)> = Vec::new();
    // Persistent cross-turn injection dedup: a prediction already rendered on an earlier turn of
    // the same host session is never injected again, even after a host restart.
    let already_injected: HashSet<String> = match options.session_id.as_deref().map(str::trim).filter(|value| !value.is_empty()) {
        Some(session_id) => {
            let mut statement = conn.prepare("SELECT prediction_id FROM world_prediction_injections WHERE session_id = ?1").map_err(db_failure)?;
            let rows = statement.query_map([session_id], |row| row.get::<_, String>(0)).map_err(db_failure)?;
            let mut set = HashSet::new();
            for entry in rows { set.insert(entry.map_err(db_failure)?); }
            set
        }
        None => HashSet::new(),
    };
    for prediction in predictions {
        if prediction.status != WorldPredictionStatus::Open || !is_visible(conn, env.ctx, &prediction.scope) { continue; }
        if let Some(allowed) = allowed_scopes {
            if !allowed.contains(&(scope_kind_str(prediction.scope.kind).to_string(), prediction.scope.id.clone())) { continue; }
        }
        candidates += 1;
        if already_injected.contains(&prediction.id) {
            excluded.push(WorldPredictionExclusion { prediction_id: prediction.id, reason: "already-injected-session".into() });
            continue;
        }
        if prediction.deadline.as_str() <= env.now {
            excluded.push(WorldPredictionExclusion { prediction_id: prediction.id, reason: "expired".into() });
            continue;
        }
        match lookup(&prediction) {
            None => {
                excluded.push(WorldPredictionExclusion { prediction_id: prediction.id, reason: "uncalibrated".into() });
                continue;
            }
            Some(state) if !state.gate_eligible => {
                excluded.push(WorldPredictionExclusion { prediction_id: prediction.id, reason: state.gate_reason.clone() });
                continue;
            }
            Some(_) => {}
        }
        if prediction.intervention_contaminated {
            excluded.push(WorldPredictionExclusion { prediction_id: prediction.id, reason: "intervention-contaminated".into() });
            continue;
        }
        let statement_tokens = tokenize(&(prediction.statement.clone() + " " + &prediction.question_key));
        let overlap = query_tokens.iter().filter(|token| statement_tokens.iter().any(|entry| entry == *token)).count() as u32;
        if !query_tokens.is_empty() && overlap == 0 {
            excluded.push(WorldPredictionExclusion { prediction_id: prediction.id, reason: "not-relevant".into() });
            continue;
        }
        qualified.push((overlap, prediction));
    }
    qualified.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.deadline.cmp(&b.1.deadline)).then_with(|| a.1.id.cmp(&b.1.id)));
    let relevant = qualified.len() as u32;
    let qualified_count = qualified.len() as u32;
    let mut used: HashMap<String, u32> = HashMap::new();
    let mut selected: Vec<WorldPrediction> = Vec::new();
    let mut quota_by_scope: HashMap<String, u32> = HashMap::new();
    for (_, prediction) in qualified.iter() {
        if selected.len() >= limit {
            excluded.push(WorldPredictionExclusion { prediction_id: prediction.id.clone(), reason: "selection-limit".into() });
            continue;
        }
        let scope_key = format!("{}:{}", scope_kind_str(prediction.scope.kind), prediction.scope.id);
        let quota = match quota_by_scope.get(&scope_key) {
            Some(quota) => *quota,
            None => {
                let quota = injection_quota(conn, env, &prediction.scope, Some(source))?.quota;
                quota_by_scope.insert(scope_key.clone(), quota);
                quota
            }
        };
        if quota == 0 {
            excluded.push(WorldPredictionExclusion { prediction_id: prediction.id.clone(), reason: "autonomy-quota-exhausted".into() });
            continue;
        }
        let count = used.get(&scope_key).copied().unwrap_or(0);
        if count >= quota {
            excluded.push(WorldPredictionExclusion { prediction_id: prediction.id.clone(), reason: "autonomy-quota-exhausted".into() });
            continue;
        }
        used.insert(scope_key, count + 1);
        selected.push(prediction.clone());
    }
    let quota_scope = selected.first().map(|prediction| prediction.scope.clone())
        .or_else(|| qualified.first().map(|(_, prediction)| prediction.scope.clone()))
        .unwrap_or_else(|| primary_scope(&env.ctx.actor));
    let quota = injection_quota(conn, env, &quota_scope, Some(source))?;
    Ok(WorldPredictionSelection { predictions: selected, candidates, relevant, qualified: qualified_count, quota, excluded })
}

pub(crate) fn state_card(conn: &Connection, env: &WorldEnv<'_>, options: &WorldStateCardOptions) -> Result<WorldStateCard, DomainErrorInfo> {
    let limit = options.limit.unwrap_or(8).clamp(1, 50) as usize;
    let mut stmt = conn.prepare("SELECT id, scope_type, scope_id, name, question, content, as_of, stale, stale_reason, version FROM pages ORDER BY updated_at DESC, id ASC").map_err(db_failure)?;
    let mut rows = stmt.query([]).map_err(db_failure)?;
    let mut items: Vec<WorldStateCardItem> = Vec::new();
    while let Some(row) = rows.next().map_err(db_failure)? {
        let scope_type: String = row.get("scope_type").map_err(db_failure)?;
        let scope_id: String = row.get("scope_id").map_err(db_failure)?;
        let scope = scope_from_row(&scope_type, &scope_id);
        if !is_visible(conn, env.ctx, &scope) { continue; }
        items.push(WorldStateCardItem {
            page_id: row.get("id").map_err(db_failure)?,
            name: row.get("name").map_err(db_failure)?,
            question: row.get("question").map_err(db_failure)?,
            scope,
            content: row.get("content").map_err(db_failure)?,
            as_of: row.get("as_of").map_err(db_failure)?,
            stale: row.get::<_, i64>("stale").map_err(db_failure)? == 1,
            stale_reason: row.get("stale_reason").map_err(db_failure)?,
            version: row.get::<_, i64>("version").map_err(db_failure)? as u32,
            derived: true,
        });
        if items.len() >= limit { break; }
    }
    let as_of = items.iter().filter_map(|item| item.as_of.clone()).max();
    let stale = items.iter().any(|item| item.stale);
    let unknown = items.is_empty();
    let mut unknowns: Vec<String> = Vec::new();
    if unknown { unknowns.push("no_state_projection".into()); }
    for item in &items {
        if item.stale { unknowns.push(format!("stale:{}", item.name)); }
        if item.as_of.is_none() { unknowns.push(format!("as_of_unknown:{}", item.name)); }
    }
    Ok(WorldStateCard {
        generated_at: env.now.to_string(), as_of, stale, unknown, items, unknowns,
        derived: true, evidence: false, notice: STATE_CARD_NOTICE.to_string(),
        policy_version: POLICY_VERSION.to_string(), generator_version: GENERATOR_VERSION.to_string(),
    })
}

fn row_to_meta(row: &Row<'_>) -> rusqlite::Result<MemoryMetaEntry> {
    let scope_type: String = row.get("scope_type")?;
    let scope_id: String = row.get("scope_id")?;
    let details: String = row.get("details_json")?;
    Ok(MemoryMetaEntry {
        id: row.get("id")?,
        kind: row.get("kind")?,
        scope: scope_from_row(&scope_type, &scope_id),
        key: row.get("meta_key")?,
        label: row.get("label")?,
        n: row.get::<_, i64>("n")? as u32,
        n_eff: row.get("n_eff")?,
        reliability: row.get("reliability")?,
        calibrated: row.get::<_, i64>("calibrated")? == 1,
        calibration_status: row.get("calibration_status")?,
        brier: row.get("brier")?,
        ece: row.get("ece")?,
        drift: row.get("drift")?,
        status: row.get("status")?,
        details: serde_json::from_str(&details).unwrap_or(serde_json::Value::Null),
        derived: true,
        updated_at: row.get("updated_at")?,
    })
}

pub(crate) fn rebuild_meta(conn: &Connection, env: &WorldEnv<'_>) -> Result<Vec<MemoryMetaEntry>, DomainErrorInfo> {
    let rules = super::rules::all_unsuperseded_rules(conn)?;
    let mut groups: BTreeMap<(String, String, String), Vec<&WorldRule>> = BTreeMap::new();
    for rule in &rules {
        groups.entry((scope_kind_str(rule.scope.kind).to_string(), rule.scope.id.clone(), kind_name(rule.rule_kind).to_string())).or_default().push(rule);
    }
    let mut entries: Vec<MemoryMetaEntry> = Vec::new();
    for ((scope_type, scope_id, rule_kind), rows) in &groups {
        let mut counts: BTreeMap<String, u32> = BTreeMap::new();
        let mut confidence_sum = 0.0_f64;
        let mut confidence_n = 0u32;
        for row in rows {
            *counts.entry(status_name(row.status).to_string()).or_insert(0) += 1;
            if let Some(confidence) = row.confidence { confidence_sum += confidence; confidence_n += 1; }
        }
        let positive = counts.get("active").copied().unwrap_or(0) + counts.get("verified").copied().unwrap_or(0);
        let negative = counts.get("refuted").copied().unwrap_or(0);
        let reliability = if positive + negative == 0 { None } else { Some(positive as f64 / (positive + negative) as f64) };
        let key = format!("world_rule:{rule_kind}");
        let status = if counts.get("active").copied().unwrap_or(0) > 0 { "active" }
            else if counts.get("verified").copied().unwrap_or(0) > 0 { "verified" }
            else if counts.get("refuted").copied().unwrap_or(0) as usize == rows.len() { "refuted" }
            else { "hypothesis" };
        let hash = crate::safety::hash_text(&serde_json::to_string(&[scope_type, scope_id, &key]).unwrap_or_default());
        let id = format!("mmeta_{}", &hash[..32]);
        let mut details = serde_json::Map::new();
        for (name, count) in &counts { details.insert(name.clone(), serde_json::Value::from(*count)); }
        details.insert("meanConfidence".into(), match confidence_n { 0 => serde_json::Value::Null, _ => serde_json::Value::from(confidence_sum / confidence_n as f64) });
        entries.push(MemoryMetaEntry {
            id, kind: "world_rule".into(), scope: scope_from_row(scope_type, scope_id), key, label: format!("world rule {rule_kind}"),
            n: rows.len() as u32, n_eff: rows.len() as f64, reliability, calibrated: false, calibration_status: None,
            brier: None, ece: None, drift: None, status: status.into(), details: serde_json::Value::Object(details),
            derived: true, updated_at: env.now.to_string(),
        });
    }
    for state in read_all_calibration(conn)? {
        let key = format!("{}@{}@{}", state.question_key, state.question_version, state.model_version);
        let scope_type = scope_kind_str(state.scope.kind).to_string();
        let hash = crate::safety::hash_text(&serde_json::to_string(&[&scope_type, &state.scope.id, "world_prediction", &key]).unwrap_or_default());
        let id = format!("mmeta_{}", &hash[..32]);
        let details = serde_json::json!({
            "gateEligible": state.gate_eligible, "gateReason": state.gate_reason, "nTasks": state.n_tasks,
            "coverage": state.coverage, "contaminatedExcluded": state.contaminated_excluded, "invalidated": state.invalidated,
        });
        entries.push(MemoryMetaEntry {
            id, kind: "world_prediction".into(), scope: state.scope.clone(),
            key, label: state.question_key.clone(), n: state.n, n_eff: state.n_eff, reliability: state.brier_skill_score,
            calibrated: state.gate_eligible, calibration_status: Some(state.status.clone()), brier: state.brier, ece: state.ece,
            drift: None, status: if state.invalidated { "invalidated".into() } else { state.status.clone() },
            details, derived: true, updated_at: env.now.to_string(),
        });
    }
    conn.execute("DELETE FROM memory_meta", []).map_err(db_failure)?;
    for entry in &entries {
        conn.execute(
            "INSERT INTO memory_meta(id, kind, scope_type, scope_id, meta_key, label, n, n_eff, reliability, calibrated, calibration_status, brier, ece, drift, status, details_json, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17)",
            params![entry.id, entry.kind, scope_kind_str(entry.scope.kind), entry.scope.id, entry.key, entry.label, entry.n, entry.n_eff, entry.reliability, if entry.calibrated { 1 } else { 0 }, entry.calibration_status, entry.brier, entry.ece, entry.drift, entry.status, serde_json::to_string(&entry.details).unwrap_or_default(), entry.updated_at],
        ).map_err(db_failure)?;
    }
    Ok(entries)
}

pub(crate) fn list_meta(conn: &Connection, env: &WorldEnv<'_>, filter: &WorldMetaFilter) -> Result<Vec<MemoryMetaEntry>, DomainErrorInfo> {
    let scope_filter = resolve_list_scope(conn, filter.scope.as_ref(), env.ctx)?;
    let limit = clamp_limit(filter.limit, 500, 500);
    let mut stmt = conn.prepare("SELECT id, kind, scope_type, scope_id, meta_key, label, n, n_eff, reliability, calibrated, calibration_status, brier, ece, drift, status, details_json, updated_at FROM memory_meta ORDER BY rowid ASC").map_err(db_failure)?;
    let mut rows = stmt.query([]).map_err(db_failure)?;
    let mut out = Vec::new();
    while let Some(row) = rows.next().map_err(db_failure)? {
        let entry = row_to_meta(row).map_err(db_failure)?;
        if !is_visible(conn, env.ctx, &entry.scope) { continue; }
        if let Some(kind) = &filter.kind { if &entry.kind != kind { continue; } }
        if let Some(key) = &filter.key { if &entry.key != key { continue; } }
        if let Some(scope) = &scope_filter { if entry.scope.kind != scope.kind || entry.scope.id != scope.id { continue; } }
        out.push(entry);
        if out.len() >= limit { break; }
    }
    Ok(out)
}

pub(crate) fn experiment_signals(conn: &Connection, env: &WorldEnv<'_>, options: &WorldExperimentSignalOptions) -> Result<Vec<WorldExperimentSignal>, DomainErrorInfo> {
    let limit = clamp_limit(options.limit, 5, 50);
    let mut signals: Vec<WorldExperimentSignal> = Vec::new();
    for rule in super::rules::list_rules(conn, env, &WorldRuleListFilter { include_history: false, limit: Some(500), ..Default::default() })? {
        if !matches!(rule.status, WorldRuleStatus::Hypothesis | WorldRuleStatus::Candidate) { continue; }
        let uncertainty = rule.confidence.map(|confidence| (1.0 - confidence).clamp(0.0, 1.0)).unwrap_or(0.8);
        let value = if rule.rule_kind == WorldRuleKind::Procedural { 0.8 } else { 0.6 };
        let score = uncertainty * value;
        if score < 0.3 { continue; }
        signals.push(WorldExperimentSignal { hypothesis_ref: rule.logical_id.clone(), kind: "world_rule".into(), scope: rule.scope.clone(), uncertainty, value, score, reason: "unverified world rule uncertainty x value".into(), signal: WorldExperimentSignalValue { uncertainty, value }, derived: true });
    }
    for prediction in all_predictions(conn)? {
        if prediction.status != WorldPredictionStatus::Open || !is_visible(conn, env.ctx, &prediction.scope) { continue; }
        if prediction.deadline.as_str() <= env.now { continue; }
        let probability = prediction.calibrated_probability.unwrap_or(prediction.raw_probability);
        let uncertainty = (1.0 - (2.0 * probability - 1.0).abs()).clamp(0.0, 1.0);
        let value = 0.6;
        let score = uncertainty * value;
        if score < 0.3 { continue; }
        signals.push(WorldExperimentSignal { hypothesis_ref: prediction.id.clone(), kind: "world_prediction".into(), scope: prediction.scope.clone(), uncertainty, value, score, reason: "open prediction near maximum uncertainty".into(), signal: WorldExperimentSignalValue { uncertainty, value }, derived: true });
    }
    signals.sort_by(|a, b| b.score.partial_cmp(&a.score).unwrap_or(std::cmp::Ordering::Equal).then_with(|| a.hypothesis_ref.cmp(&b.hypothesis_ref)));
    signals.truncate(limit);
    Ok(signals)
}

fn kind_name(kind: WorldRuleKind) -> &'static str {
    match kind { WorldRuleKind::Factual => "factual", WorldRuleKind::Procedural => "procedural" }
}
fn status_name(status: WorldRuleStatus) -> &'static str {
    match status {
        WorldRuleStatus::Hypothesis => "hypothesis", WorldRuleStatus::Candidate => "candidate",
        WorldRuleStatus::Verified => "verified", WorldRuleStatus::Active => "active",
        WorldRuleStatus::Retired => "retired", WorldRuleStatus::Refuted => "refuted",
        WorldRuleStatus::Superseded => "superseded",
    }
}
