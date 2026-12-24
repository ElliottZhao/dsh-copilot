//! Pure evaluation math in Rust: interval progress, trajectory utility, strategy estimator
//! boundaries and credible intervals. No host state and no SQL in this module.
use dsh_copilot_contracts::memory_evaluation::*;
use serde_json::{json, Value};

pub const DEFAULT_ASSESSOR_VERSION: &str = "rule-based-assessor-v1";
pub const DEFAULT_RUBRIC_VERSION: &str = "rubric-v1";

pub fn clamp_unit(value: f64) -> f64 { value.clamp(0.0, 1.0) }

pub struct ProgressMathState {
    pub p_low: Option<f64>,
    pub p_high: Option<f64>,
    pub coverage: f64,
    pub point: Option<f64>,
    pub status: ProgressStatus,
    pub scores: Vec<CriterionScore>,
}

fn status_interval(status: Option<CriterionObservationStatus>) -> (f64, f64, bool) {
    match status {
        Some(CriterionObservationStatus::Pass) => (1.0, 1.0, true),
        Some(CriterionObservationStatus::Fail) => (0.0, 0.0, true),
        _ => (0.0, 1.0, false),
    }
}

pub fn criterion_interval(entry: Option<&CriterionObservation>) -> (f64, f64, bool) {
    let Some(entry) = entry else { return (0.0, 1.0, false); };
    if entry.status.is_some() { return status_interval(entry.status); }
    if let (Some(low), Some(high)) = (entry.low, entry.high) {
        if low.is_finite() && high.is_finite() {
            let minimum = low.min(high);
            let maximum = low.max(high);
            return (clamp_unit(minimum), clamp_unit(maximum), entry.measured != Some(false));
        }
    }
    if let Some(score) = entry.score {
        if score.is_finite() {
            let value = clamp_unit(score);
            return (value, value, true);
        }
    }
    (0.0, 1.0, false)
}

fn replicate_midpoint(value: &CriterionReplicate) -> f64 {
    match value {
        CriterionReplicate::Number(number) => {
            if number.is_finite() { clamp_unit(*number) } else { 0.5 }
        }
        CriterionReplicate::Detail(detail) => {
            if detail.status.is_some() {
                let (low, high, _) = status_interval(detail.status);
                (low + high) / 2.0
            } else if let (Some(low), Some(high)) = (detail.low, detail.high) {
                if low.is_finite() && high.is_finite() { clamp_unit((low.min(high) + low.max(high)) / 2.0) } else { 0.5 }
            } else if let Some(score) = detail.score {
                if score.is_finite() { clamp_unit(score) } else { 0.5 }
            } else { 0.5 }
        }
    }
}

pub fn normalize_criterion_observation(id: &str, observation: Option<&CriterionObservation>, fallback_evidence: &[String]) -> CriterionScore {
    let (low, high, measured) = criterion_interval(observation);
    let passed = if measured && (low - 1.0).abs() < 1e-12 && (high - 1.0).abs() < 1e-12 {
        Some(true)
    } else if measured && low == 0.0 && high == 0.0 {
        Some(false)
    } else { None };
    let status = if !measured {
        CriterionScoreStatus::Unknown
    } else if passed == Some(true) {
        CriterionScoreStatus::Pass
    } else if passed == Some(false) {
        CriterionScoreStatus::Fail
    } else {
        CriterionScoreStatus::Measured
    };
    let replicates = observation.and_then(|entry| entry.replicates.as_ref()).map(|entries| entries.iter().map(replicate_midpoint).collect());
    CriterionScore {
        id: id.to_string(), low, high, measured, passed, status,
        evidence_refs: observation.map(|entry| entry.evidence_refs.clone()).filter(|refs| !refs.is_empty()).unwrap_or_else(|| fallback_evidence.to_vec()),
        method: observation.and_then(|entry| entry.method.clone()),
        replicates,
    }
}

pub fn compute_progress_state(criteria: &[GoalCriterion], observations: &[CriterionObservation]) -> ProgressMathState {
    let total_weight: f64 = criteria.iter().map(|criterion| if criterion.weight.is_finite() { criterion.weight.max(0.0) } else { 0.0 }).sum();
    if criteria.is_empty() || total_weight <= 0.0 {
        return ProgressMathState { p_low: None, p_high: None, coverage: 0.0, point: None, status: ProgressStatus::Unknown, scores: Vec::new() };
    }
    let mut scores = Vec::with_capacity(criteria.len());
    let mut weighted_low = 0.0;
    let mut weighted_high = 0.0;
    let mut weighted_coverage = 0.0;
    let mut all_measured = true;
    for criterion in criteria {
        let weight = if criterion.weight.is_finite() { criterion.weight.max(0.0) } else { 0.0 };
        let observation = observations.iter().find(|entry| entry.id == criterion.id);
        let fallback: Vec<String> = observation.map(|entry| entry.evidence_refs.clone()).unwrap_or_default();
        let score = normalize_criterion_observation(&criterion.id, observation, &fallback);
        weighted_low += weight * score.low;
        weighted_high += weight * score.high;
        if score.measured { weighted_coverage += weight; } else { all_measured = false; }
        scores.push(score);
    }
    let p_low = weighted_low / total_weight;
    let p_high = weighted_high / total_weight;
    let coverage = weighted_coverage / total_weight;
    let point = if all_measured && (weighted_low - weighted_high).abs() < 1e-12 { Some(p_low) } else { None };
    let status = if coverage <= 0.0 { ProgressStatus::Unknown } else if coverage >= 1.0 - 1e-12 { ProgressStatus::Known } else { ProgressStatus::Partial };
    ProgressMathState { p_low: Some(p_low), p_high: Some(p_high), coverage, point, status, scores }
}

pub fn criterion_severity(criterion: &GoalCriterion) -> CriterionSeverity {
    if criterion.safety == Some(true) || criterion.severity == Some(CriterionSeverity::Safety) { CriterionSeverity::Safety }
    else if criterion.required == Some(true) || criterion.severity == Some(CriterionSeverity::Required) { CriterionSeverity::Required }
    else { CriterionSeverity::Minor }
}

pub fn normal_quantile(p: f64) -> f64 {
    let a = [-39.69683028665376, 220.9460984245205, -275.9285104469687, 138.3577518672690, -30.66479806614716, 2.506628277459239];
    let b = [-54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972, -13.28068155288572];
    let c = [-0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
    let d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416];
    let p_low = 0.02425;
    let p_high = 1.0 - p_low;
    if p < p_low {
        let q = (-2.0 * p.ln()).sqrt();
        (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1.0)
    } else if p <= p_high {
        let q = p - 0.5;
        let r = q * q;
        (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1.0)
    } else {
        let q = (-2.0 * (1.0 - p).ln()).sqrt();
        -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1.0)
    }
}

fn confidence_interval(estimate: f64, se: Option<f64>, level: f64) -> Option<StrategyCredibleInterval> {
    let se = se.filter(|value| value.is_finite() && *value >= 0.0)?;
    let z = normal_quantile(1.0 - (1.0 - level) / 2.0);
    Some(StrategyCredibleInterval { low: estimate - z * se, high: estimate + z * se, level })
}

pub struct UtilityEvaluation {
    pub utility: Option<f64>,
    pub vector: OutcomeVector,
    pub safety_veto: bool,
}

pub fn compute_utility_evaluation(y_t: Option<f64>, tokens: &TokenUsage, harm: &HarmObservation, utility: Option<&GoalUtilityPreregistration>) -> UtilityEvaluation {
    let c = tokens.total_tokens;
    let h = if harm.present { harm.observed } else { None };
    let valid_prereg = utility.is_some_and(|prereg| prereg.lambda_cost.is_finite() && prereg.lambda_cost >= 0.0
        && prereg.lambda_harm.is_finite() && prereg.lambda_harm >= 0.0
        && prereg.cost_budget_tokens.is_finite() && prereg.cost_budget_tokens > 0.0);
    let cost_norm = if valid_prereg { c.map(|value| value as f64 / utility.unwrap().cost_budget_tokens) } else { None };
    let vector = OutcomeVector {
        y_t, c, h, cost_norm, tokens: tokens.clone(), harm: harm.clone(),
        compensable: utility.map(|prereg| prereg.compensable),
        harm_unit: utility.and_then(|prereg| prereg.harm_unit.clone()),
    };
    if harm.irreversible { return UtilityEvaluation { utility: None, vector, safety_veto: true }; }
    let Some(prereg) = utility else { return UtilityEvaluation { utility: None, vector, safety_veto: false }; };
    if !valid_prereg || !prereg.compensable || prereg.harm_unit.as_deref().unwrap_or("").trim().is_empty() {
        return UtilityEvaluation { utility: None, vector, safety_veto: false };
    }
    let (Some(y), Some(cost), Some(harm_value), Some(normalized)) = (y_t, c, h, cost_norm) else {
        return UtilityEvaluation { utility: None, vector, safety_veto: false };
    };
    let value = y - prereg.lambda_cost * normalized - prereg.lambda_harm * harm_value;
    let _ = cost;
    UtilityEvaluation { utility: Some(value), vector, safety_veto: false }
}

pub fn compute_progress_ratio(initial: &ProgressMathState, final_state: &ProgressMathState) -> (Option<f64>, Option<String>) {
    let (Some(initial_point), Some(final_point)) = (initial.point, final_state.point) else {
        return (None, Some("point-estimate-unavailable".into()));
    };
    if initial_point >= 1.0 - 1e-12 { return (None, Some("baseline-complete".into())); }
    (Some((final_point - initial_point) / (1.0 - initial_point)), None)
}

pub fn method_version(goal_spec_id: Option<&str>, checker_version: Option<&str>, assessor_version: &str, rubric_version: &str) -> String {
    format!("{}@{}@{}@{}", goal_spec_id.unwrap_or("no-goal"), checker_version.unwrap_or(""), assessor_version, rubric_version)
}

fn all_finite(values: Option<&Vec<f64>>) -> bool {
    values.is_some_and(|list| !list.is_empty() && list.iter().all(|value| value.is_finite()))
}

fn mean(values: &[f64]) -> f64 { values.iter().sum::<f64>() / values.len() as f64 }

fn sample_variance(values: &[f64]) -> Option<f64> {
    if values.len() < 2 { return None; }
    let m = mean(values);
    Some(values.iter().map(|value| (value - m).powi(2)).sum::<f64>() / (values.len() - 1) as f64)
}

pub struct StrategyEvaluation {
    pub baseline: String,
    pub horizon: Option<i64>,
    pub n: Option<i64>,
    pub se: Option<f64>,
    pub ci: Option<StrategyCredibleInterval>,
    pub identifiability: String,
    pub status: StrategyStatus,
    pub predicted: Value,
    pub observed: Value,
    pub utility: Option<f64>,
    pub strategy_value: Option<f64>,
    pub state_value: Option<f64>,
    pub advantage: Option<f64>,
    pub calibration: Option<StrategyCalibration>,
    pub method: String,
    pub rationale: Option<String>,
    pub causal_claim: bool,
}

pub fn evaluate_strategy(request: &StrategyAssessmentInput) -> StrategyEvaluation {
    let estimator = request.estimator;
    let base = StrategyEvaluation {
        baseline: request.baseline.clone().unwrap_or_else(|| match estimator {
            StrategyEstimator::OnlineProgress => "previous-progress-state".into(),
            StrategyEstimator::MonteCarlo => "same-policy-continuation".into(),
            StrategyEstimator::Td | StrategyEstimator::Gae => "reliable-critic-required".into(),
            StrategyEstimator::Pav => "prover-policy-mu".into(),
            StrategyEstimator::MemQ => "exposure-provenance-dag".into(),
            StrategyEstimator::Shapley => "preregistered-coalition-value".into(),
        }),
        horizon: request.horizon,
        n: None, se: None, ci: None,
        identifiability: "descriptive_only".into(),
        status: StrategyStatus::Observed,
        predicted: request.predicted.clone().unwrap_or(Value::Null),
        observed: request.observed.clone().unwrap_or(Value::Null),
        utility: request.utility, strategy_value: request.strategy_value, state_value: request.state_value,
        advantage: None, calibration: request.calibration.clone(), method: "unknown".into(),
        rationale: request.rationale.clone(), causal_claim: false,
    };
    match estimator {
        StrategyEstimator::OnlineProgress => StrategyEvaluation {
            method: "online-progress".into(),
            status: if request.observed.is_some() { StrategyStatus::Observed } else { StrategyStatus::Unknown },
            identifiability: "online_observational_progress_not_causal".into(),
            ..base
        },
        StrategyEstimator::MonteCarlo => {
            let mut out = StrategyEvaluation { method: "mc".into(), identifiability: "same_policy_continuation_prediction_not_action_cause".into(), ..base };
            let Some(returns) = request.returns.as_ref().filter(|list| all_finite(Some(list))) else {
                out.status = StrategyStatus::Unknown; out.n = Some(0); out.rationale = request.rationale.clone().or(Some("no-returns".into())); return out;
            };
            let n = returns.len() as i64;
            let m = mean(returns);
            let variance = sample_variance(returns);
            let se = variance.map(|v| (v / n as f64).sqrt());
            out.n = Some(n);
            out.se = se;
            out.ci = se.and_then(|value| confidence_interval(m, Some(value), 0.95));
            out.status = if n < 2 { StrategyStatus::InsufficientSample } else { StrategyStatus::Estimated };
            out.observed = json!({ "mean": m, "variance": variance, "n": n, "returns": returns });
            if out.horizon.is_none() { out.horizon = Some(n); }
            if out.rationale.is_none() { out.rationale = if n < 2 { Some("n=1-has-no-variance-ci".into()) } else { None }; }
            out
        }
        StrategyEstimator::Td | StrategyEstimator::Gae => {
            let gae = estimator == StrategyEstimator::Gae;
            let mut out = StrategyEvaluation {
                method: if gae { "gae".into() } else { "td".into() },
                identifiability: if gae { "gae_bootstrapped_critic_advantage_not_causal".into() } else { "td_critic_bootstrap_not_causal".into() },
                ..base
            };
            let fail = |out: &mut StrategyEvaluation, status: StrategyStatus, reason: &str| {
                out.status = status; out.observed = Value::Null; out.rationale = request.rationale.clone().or(Some(reason.into()));
            };
            let Some(critic) = request.critic.as_ref() else { fail(&mut out, StrategyStatus::Unknown, "critic-unreliable-or-missing"); return out; };
            if !critic.reliable { fail(&mut out, StrategyStatus::Unknown, "critic-unreliable-or-missing"); return out; }
            let Some(values) = critic.values.as_ref().filter(|list| all_finite(Some(list))) else { fail(&mut out, StrategyStatus::Unknown, "critic-values-missing"); return out; };
            let Some(rewards) = request.rewards.as_ref().filter(|list| all_finite(Some(list))) else { fail(&mut out, StrategyStatus::Unknown, "rewards-missing"); return out; };
            let gamma = request.gamma.unwrap_or(1.0);
            if !gamma.is_finite() || gamma <= 0.0 || gamma > 1.0 { fail(&mut out, StrategyStatus::Invalid, "gamma-out-of-range"); return out; }
            let lambda = if gae { request.lambda.unwrap_or(0.95) } else { 0.0 };
            if gae && (!lambda.is_finite() || !(0.0..=1.0).contains(&lambda)) { fail(&mut out, StrategyStatus::Invalid, "lambda-out-of-range"); return out; }
            if values.len() != rewards.len() { fail(&mut out, StrategyStatus::Unknown, "critic-values-length-mismatch"); return out; }
            let truncated = request.truncated == Some(true);
            let terminal_value = request.terminal_value.unwrap_or(0.0);
            if !terminal_value.is_finite() { fail(&mut out, StrategyStatus::Invalid, "terminal-value-invalid"); return out; }
            if truncated {
                if !request.bootstrap_value.is_some_and(|value| value.is_finite()) { fail(&mut out, StrategyStatus::Unknown, "truncated-requires-bootstrap-value"); return out; }
            } else if terminal_value.abs() > 1e-12 { fail(&mut out, StrategyStatus::Invalid, "true-terminal-value-must-be-zero"); return out; }
            let t_len = rewards.len();
            let mut next_values = Vec::with_capacity(t_len);
            for index in 0..t_len {
                if index + 1 < t_len { next_values.push(values[index + 1]); }
                else { next_values.push(if truncated { request.bootstrap_value.unwrap() } else { 0.0 }); }
            }
            let deltas: Vec<f64> = rewards.iter().enumerate().map(|(index, reward)| reward + gamma * next_values[index] - values[index]).collect();
            let targets: Vec<f64> = rewards.iter().enumerate().map(|(index, reward)| reward + gamma * next_values[index]).collect();
            out.status = StrategyStatus::Estimated;
            if out.horizon.is_none() { out.horizon = Some(t_len as i64); }
            if truncated && out.rationale.is_none() { out.rationale = Some("truncated-bootstrapped-censored".into()); }
            if !gae {
                out.observed = json!({ "targets": targets, "advantages": null, "censored": truncated });
            } else {
                let mut advantages = vec![0.0; t_len];
                let mut running = 0.0;
                for index in (0..t_len).rev() {
                    running = deltas[index] + gamma * lambda * running;
                    advantages[index] = running;
                }
                let returns: Vec<f64> = advantages.iter().enumerate().map(|(index, advantage)| advantage + values[index]).collect();
                out.observed = json!({ "targets": returns, "advantages": advantages, "censored": truncated });
                out.advantage = advantages.first().copied();
            }
            out
        }
        StrategyEstimator::Pav => {
            let mut out = StrategyEvaluation { method: "pav".into(), identifiability: "prover_value_difference_not_truth_or_causality".into(), ..base };
            let fail = |out: &mut StrategyEvaluation, reason: &str| { out.status = StrategyStatus::Unknown; out.observed = Value::Null; out.rationale = request.rationale.clone().or(Some(reason.into())); };
            let Some(critic) = request.critic.as_ref() else { fail(&mut out, "requires-deterministic-dynamics"); return out; };
            if critic.deterministic != Some(true) { fail(&mut out, "requires-deterministic-dynamics"); return out; }
            if request.gamma.unwrap_or(1.0) != 1.0 { fail(&mut out, "pav-requires-gamma-1"); return out; }
            let Some(values) = critic.prover_values.as_ref().filter(|list| list.len() >= 2 && all_finite(Some(list))) else { fail(&mut out, "requires-prover-value-function"); return out; };
            let differences: Vec<f64> = values.windows(2).map(|pair| pair[1] - pair[0]).collect();
            out.status = StrategyStatus::Estimated;
            out.observed = json!({ "differences": differences });
            if out.horizon.is_none() { out.horizon = Some(values.len() as i64 - 1); }
            out
        }
        StrategyEstimator::MemQ => {
            let mut out = StrategyEvaluation { method: "memq".into(), identifiability: "exposure_provenance_ranking_prior_not_use_or_cause".into(), ..base };
            let fail = |out: &mut StrategyEvaluation, status: StrategyStatus, reason: &str| { out.status = status; out.observed = Value::Null; out.rationale = request.rationale.clone().or(Some(reason.into())); };
            let (Some(depths), Some(rewards)) = (request.depths.as_ref().filter(|list| all_finite(Some(list))), request.exposure_rewards.as_ref().filter(|list| all_finite(Some(list)))) else {
                fail(&mut out, StrategyStatus::Unknown, "requires-depths-and-outcome-rewards"); return out;
            };
            if depths.len() != rewards.len() { fail(&mut out, StrategyStatus::Unknown, "depth-reward-length-mismatch"); return out; }
            if depths.iter().any(|depth| *depth < 0.0 || (*depth - depth.trunc()).abs() > 1e-9) { fail(&mut out, StrategyStatus::Invalid, "depth-must-be-non-negative-integer"); return out; }
            let gamma = request.gamma.unwrap_or(0.9);
            let lambda = request.lambda.unwrap_or(1.0);
            if !gamma.is_finite() || gamma <= 0.0 || gamma > 1.0 || !lambda.is_finite() || lambda <= 0.0 || lambda > 1.0 { fail(&mut out, StrategyStatus::Invalid, "gamma-lambda-out-of-range"); return out; }
            if gamma * lambda > 1.0 + 1e-12 { fail(&mut out, StrategyStatus::Invalid, "decay-exceeds-one"); return out; }
            let decay: Vec<f64> = depths.iter().map(|depth| ((gamma * lambda).powf(*depth)).clamp(0.0, 1.0)).collect();
            let sum: f64 = decay.iter().sum();
            if !(sum > 0.0) { fail(&mut out, StrategyStatus::Unknown, "unnormalizable-decay"); return out; }
            let weights: Vec<f64> = decay.iter().map(|value| value / sum).collect();
            let q_values: Vec<f64> = rewards.iter().enumerate().map(|(index, reward)| reward * decay[index]).collect();
            out.status = StrategyStatus::Estimated;
            out.observed = json!({ "weights": weights, "qValues": q_values, "creditEligible": false, "promotionEligible": false });
            if out.horizon.is_none() { out.horizon = Some(depths.len() as i64); }
            if out.rationale.is_none() { out.rationale = Some("ranking-prior-only-not-credit".into()); }
            out
        }
        StrategyEstimator::Shapley => {
            let mut out = StrategyEvaluation { method: "shapley".into(), identifiability: "offline_coalition_attribution_not_single_cause".into(), ..base };
            let fail = |out: &mut StrategyEvaluation, status: StrategyStatus, reason: &str| { out.status = status; out.observed = Value::Null; out.rationale = request.rationale.clone().or(Some(reason.into())); };
            if request.preregistered != Some(true) { fail(&mut out, StrategyStatus::Unknown, "requires-preregistered-coalition-value"); return out; }
            if request.offline != Some(true) { fail(&mut out, StrategyStatus::Unknown, "offline-only"); return out; }
            let Some(players) = request.players.as_ref() else { fail(&mut out, StrategyStatus::Invalid, "invalid-players"); return out; };
            let unique: std::collections::BTreeSet<&String> = players.iter().collect();
            if players.is_empty() || players.len() > 10 || unique.len() != players.len() || players.iter().any(|name| name.is_empty()) {
                fail(&mut out, StrategyStatus::Invalid, "invalid-players"); return out;
            }
            let Some(coalitions) = request.coalition_values.as_ref() else { fail(&mut out, StrategyStatus::Unknown, "requires-coalition-values"); return out; };
            let n = players.len();
            let key_for = |indices: &[usize]| indices.iter().map(|index| players[*index].as_str()).collect::<Vec<_>>().join(",");
            let value_for = |indices: &[usize]| -> Option<f64> { coalitions.get(&key_for(indices)).copied().filter(|value| value.is_finite()) };
            for mask in 0..(1usize << n) {
                let indices: Vec<usize> = (0..n).filter(|index| mask & (1 << index) != 0).collect();
                if value_for(&indices).is_none() { fail(&mut out, StrategyStatus::Unknown, "missing-coalition-values"); return out; }
            }
            let factorial = |value: usize| -> f64 { (2..=value).fold(1.0_f64, |acc, item| acc * item as f64) };
            let mut values = serde_json::Map::new();
            for i in 0..n {
                let others: Vec<usize> = (0..n).filter(|j| *j != i).collect();
                let m = others.len();
                let mut phi = 0.0;
                for mask in 0..(1usize << m) {
                    let subset: Vec<usize> = (0..m).filter(|k| mask & (1 << k) != 0).map(|k| others[k]).collect();
                    let s = subset.len();
                    let weight = factorial(s) * factorial(n - s - 1) / factorial(n);
                    let mut with_i = subset.clone();
                    with_i.push(i);
                    with_i.sort_unstable();
                    phi += weight * (value_for(&with_i).unwrap() - value_for(&subset).unwrap());
                }
                values.insert(players[i].clone(), json!(phi));
            }
            let all: Vec<usize> = (0..n).collect();
            let grand = value_for(&all).unwrap();
            let empty = value_for(&[]).unwrap();
            let sum: f64 = values.values().map(|value| value.as_f64().unwrap_or(0.0)).sum();
            out.status = StrategyStatus::Estimated;
            out.observed = json!({ "values": values, "efficiencyGap": sum - (grand - empty), "offlineOnly": true });
            if out.horizon.is_none() { out.horizon = Some(1); }
            if out.rationale.is_none() { out.rationale = Some("offline-coalition-attribution-only".into()); }
            out
        }
    }
}
