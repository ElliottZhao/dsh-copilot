//! Decision-model use cases over the Rust-owned ledger: closed-question normalization,
//! decision runs, outcomes, inference costs, proper-score calibration and explicit gating.
pub(crate) mod calibration;
pub(crate) mod scoring;

use crate::error::{self, error, forbidden, invalid};
use crate::runtime::{CallRuntime, JobControl};
use crate::safety::{contains_secret_like_text, hash_text};
use crate::scopes::{actor_can_read, actor_can_write, parse_scope_kind, validate_scope};
use crate::timeutil;
use dsh_copilot_contracts::core::{CallCtx, ScopeKind, ScopeRef};
use dsh_copilot_contracts::error::{DomainErrorCode, DomainErrorInfo};
use dsh_copilot_contracts::memory_decision::*;
use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::BTreeMap;

const POLICY_META_ID: &str = "decision_calibration_policy";

const DECISION_COLUMNS: &str = "id, question_key, question_type, model, provider, generator, question_version, rubric_version, scope_type, scope_id, task_id, session_id, turn, recall_event_id, trace_id, state_hash, input_hash, criteria_json, scale, raw_json, calibrated_json, probability, choice, score, threshold, abstain, decision_json, calibration_id, fallback_used, fallback_json, intended_use, gate_eligible, applied, apply_reason, latency_ms, input_tokens, output_tokens, total_tokens, usage_json, outcome, error_code, observed_label_json, observed_at, split, cluster_key, independence_key, independence_weight, intervention_contaminated, created_at, updated_at";

#[derive(Debug, Clone)]
pub(crate) struct StoredDecisionRun {
    pub rowid: i64,
    pub run: DecisionRun,
}

/// Normalized decision input shared by the judge preflight and the write transaction.
#[derive(Debug, Clone)]
pub(crate) struct PreparedDecision {
    pub question_key: String,
    pub question: DecisionQuestionSpec,
    pub scale: DecisionScoreScale,
    pub state: Value,
    pub state_hash: String,
    pub input_hash: String,
    pub model: String,
    pub generator: String,
    pub question_version: String,
    pub rubric_version: String,
    pub threshold: Option<f64>,
    pub scope: ScopeRef,
    pub task_id: Option<String>,
    pub session_id: Option<String>,
    pub turn: Option<i64>,
    pub recall_event_id: Option<String>,
    pub trace_id: Option<String>,
    pub intended_use: DecisionUse,
    pub timeout_ms: Option<u64>,
    pub fallback: Option<DecisionFallbackAnswer>,
}

fn db_read(err: &rusqlite::Error) -> DomainErrorInfo {
    error::sqlite_failure(err, DomainErrorCode::MemoryLedgerUnavailable, "decision ledger read failed")
}
fn db_write(err: &rusqlite::Error) -> DomainErrorInfo {
    error::sqlite_failure(err, DomainErrorCode::MemoryLedgerWriteFailed, "decision ledger write failed")
}

fn plain<T: Serialize>(value: &T) -> String {
    serde_json::to_value(value)
        .ok()
        .and_then(|value| value.as_str().map(str::to_string))
        .unwrap_or_default()
}

fn parse_plain<T: serde::de::DeserializeOwned>(value: &str) -> Option<T> {
    serde_json::from_value(Value::String(value.to_string())).ok()
}

fn optional_text(value: Option<&str>, field: &str, max_chars: usize) -> Result<Option<String>, DomainErrorInfo> {
    match value {
        None => Ok(None),
        Some(text) => {
            let trimmed = text.trim();
            if trimmed.is_empty() {
                return Ok(None);
            }
            if trimmed.chars().count() > max_chars {
                return Err(invalid(&format!("{field} is too long")));
            }
            Ok(Some(trimmed.to_string()))
        }
    }
}

fn required_text(value: &str, field: &str, max_chars: usize) -> Result<String, DomainErrorInfo> {
    let trimmed = value.trim();
    if trimmed.is_empty() || trimmed.chars().count() > max_chars {
        return Err(invalid(&format!("{field} must be a non-empty bounded string")));
    }
    Ok(trimmed.to_string())
}

fn normalize_question(input: &DecisionInput) -> Result<(DecisionQuestionSpec, DecisionScoreScale), DomainErrorInfo> {
    let question_type = input.question_type;
    if let Some(instructions) = &input.instructions {
        if instructions.chars().count() > 2_000 {
            return Err(invalid("decision instructions are too long"));
        }
        if contains_secret_like_text(instructions) {
            return Err(error(DomainErrorCode::MemoryContentBlocked, "decision instructions look like a credential and are not stored"));
        }
    }
    let mut criteria: Option<Vec<String>> = None;
    if let Some(raw) = &input.criteria {
        if raw.is_empty() || raw.len() > 100 {
            return Err(invalid("decision criteria must contain 1 to 100 closed labels"));
        }
        let mut clean = Vec::with_capacity(raw.len());
        for entry in raw {
            let label = entry.trim();
            if label.is_empty() || label.chars().count() > 200 {
                return Err(invalid("each decision criterion must be a bounded non-empty label"));
            }
            if clean.iter().any(|existing| existing == label) {
                return Err(invalid("decision criteria labels must be unique"));
            }
            if contains_secret_like_text(label) {
                return Err(error(DomainErrorCode::MemoryContentBlocked, "decision criterion looks like a credential and is not stored"));
            }
            clean.push(label.to_string());
        }
        criteria = Some(clean);
    }
    let scale = match question_type {
        DecisionQuestionType::Noul => {
            if criteria.is_some() {
                return Err(invalid("noul questions do not accept criteria"));
            }
            DecisionScoreScale::Ordinal
        }
        DecisionQuestionType::Choice => {
            if criteria.as_ref().is_none_or(|values| values.len() < 2) {
                return Err(invalid("choice questions require at least two closed criteria labels"));
            }
            DecisionScoreScale::Ordinal
        }
        DecisionQuestionType::Score => {
            let scale = match input.scale {
                Some(value) => value,
                None => if criteria.as_ref().is_some_and(|values| values.len() >= 2) { DecisionScoreScale::Ordinal } else { DecisionScoreScale::Continuous },
            };
            if scale == DecisionScoreScale::Ordinal && criteria.as_ref().is_none_or(|values| values.len() < 2) {
                return Err(invalid("ordinal score questions require at least two ordered criteria"));
            }
            scale
        }
    };
    let spec = DecisionQuestionSpec {
        question_type,
        instructions: input.instructions.clone(),
        criteria,
        scale: if question_type == DecisionQuestionType::Score { Some(scale) } else { None },
        allow_abstain: input.allow_abstain,
    };
    Ok((spec, scale))
}

fn resolve_scope(conn: &Connection, input: &DecisionInput, ctx: &CallCtx) -> Result<ScopeRef, DomainErrorInfo> {
    let scope = if let Some(scope) = &input.scope {
        scope.clone()
    } else if let Some(task_id) = input.task_id.as_deref().map(str::trim).filter(|value| !value.is_empty()) {
        ScopeRef { kind: ScopeKind::Task, id: task_id.to_string() }
    } else if let Some(session_id) = input.session_id.as_deref().map(str::trim).filter(|value| !value.is_empty()) {
        ScopeRef { kind: ScopeKind::Session, id: session_id.to_string() }
    } else {
        ScopeRef { kind: ScopeKind::User, id: "owner".to_string() }
    };
    validate_scope(&scope)?;
    if !actor_can_write(conn, &ctx.actor, &scope) {
        return Err(forbidden("decision scope is not authorized"));
    }
    Ok(scope)
}

fn canonical_state(state: &Value) -> Result<String, DomainErrorInfo> {
    match state {
        Value::Null => Err(invalid("decision state is required")),
        Value::String(text) if text.trim().is_empty() => Err(invalid("decision state must not be empty")),
        _ => serde_json::to_string(state).map_err(|_| invalid("decision state must be bounded JSON")),
    }
}

fn normalize_interval(raw: Option<&DecisionInterval>) -> Option<DecisionInterval> {
    raw.filter(|interval| interval.low.is_finite() && interval.high.is_finite() && interval.low <= interval.high).copied()
}

fn sanitize_fallback(raw: Option<&DecisionFallbackAnswer>, question: &DecisionQuestionSpec) -> Option<DecisionFallbackAnswer> {
    let raw = raw?;
    if let Some(probability) = raw.probability {
        if !probability.is_finite() || !(0.0..=1.0).contains(&probability) {
            return None;
        }
    }
    if let Some(confidence) = raw.confidence {
        if !confidence.is_finite() || !(0.0..=1.0).contains(&confidence) {
            return None;
        }
    }
    if let Some(score) = raw.score {
        if !score.is_finite() {
            return None;
        }
    }
    if let Some(interval) = &raw.interval {
        if !interval.low.is_finite() || !interval.high.is_finite() || interval.low > interval.high {
            return None;
        }
    }
    let sanitized = DecisionFallbackAnswer {
        probability: raw.probability,
        choice: raw.choice.as_deref().map(str::trim).filter(|value| !value.is_empty()).map(str::to_string),
        score: raw.score,
        confidence: raw.confidence,
        interval: normalize_interval(raw.interval.as_ref()),
        abstain: raw.abstain,
    };
    if prediction_from_fallback(&sanitized, question).is_none() {
        return None;
    }
    Some(sanitized)
}

fn prediction_from_fallback(fallback: &DecisionFallbackAnswer, question: &DecisionQuestionSpec) -> Option<DecisionPrediction> {
    let question_type = question.question_type;
    let base = DecisionPrediction {
        question_type,
        abstain: fallback.abstain == Some(true),
        unknown: false,
        probability: None,
        choice: None,
        probabilities: None,
        score: None,
        distribution: None,
        interval: None,
        confidence: fallback.confidence,
    };
    if base.abstain {
        return Some(base);
    }
    match question_type {
        DecisionQuestionType::Noul => {
            let probability = fallback.probability?;
            if !probability.is_finite() || !(0.0..=1.0).contains(&probability) {
                return None;
            }
            Some(DecisionPrediction { probability: Some(probability), ..base })
        }
        DecisionQuestionType::Choice => {
            let criteria = question.criteria.as_ref()?;
            let choice = fallback.choice.clone()?;
            if !criteria.iter().any(|label| label == &choice) {
                return None;
            }
            let mut probabilities = BTreeMap::new();
            if let Some(confidence) = fallback.confidence.filter(|value| value.is_finite() && (0.0..=1.0).contains(value)) {
                let rest = if criteria.len() > 1 { (1.0 - confidence) / (criteria.len() - 1) as f64 } else { 0.0 };
                for label in criteria {
                    probabilities.insert(label.clone(), if label == &choice { confidence } else { rest });
                }
            } else {
                for label in criteria {
                    probabilities.insert(label.clone(), if label == &choice { 1.0 } else { 0.0 });
                }
            }
            Some(DecisionPrediction { choice: Some(choice), probabilities: Some(probabilities), ..base })
        }
        DecisionQuestionType::Score => {
            let score = fallback.score?;
            if !score.is_finite() {
                return None;
            }
            Some(DecisionPrediction { score: Some(score), interval: normalize_interval(fallback.interval.as_ref()), ..base })
        }
    }
}

pub(crate) fn prepare_decision_input(conn: &Connection, input: &DecisionInput, ctx: &CallCtx) -> Result<PreparedDecision, DomainErrorInfo> {
    let question_key = required_text(&input.question_key, "questionKey", 120)?;
    // scopeKeys is not interpreted by the Rust decision scope resolver yet. Silently ignoring a
    // caller-supplied restriction is worse than saying no: reject it until it has real semantics.
    if input.scope_keys.as_ref().is_some_and(|keys| !keys.is_empty()) {
        return Err(error(DomainErrorCode::Unsupported, "decision scopeKeys is not supported; scope/taskId/sessionId determine the decision scope"));
    }
    let (question, scale) = normalize_question(input)?;
    let state_json = canonical_state(&input.state)?;
    if state_json.chars().count() > DEFAULT_DECISION_MAX_STATE_CHARS {
        return Err(error(DomainErrorCode::BudgetExceeded, "decision state is too large"));
    }
    if contains_secret_like_text(&state_json) {
        return Err(error(DomainErrorCode::MemoryContentBlocked, "decision state looks like a credential and is not stored"));
    }
    let state_hash = hash_text(&state_json);
    let model = match &input.model {
        Some(value) => required_text(value, "model", 200)?,
        None => "host-default".to_string(),
    };
    let generator = match &input.generator {
        Some(value) => required_text(value, "generator", 120)?,
        None => "memory-decision".to_string(),
    };
    let question_version = match &input.question_version {
        Some(value) => required_text(value, "questionVersion", 120)?,
        None => "1".to_string(),
    };
    let rubric_version = match &input.rubric_version {
        Some(value) => required_text(value, "rubricVersion", 120)?,
        None => "1".to_string(),
    };
    if let Some(threshold) = input.threshold {
        if !threshold.is_finite() || !(0.0..=1.0).contains(&threshold) {
            return Err(invalid("decision threshold must be between 0 and 1"));
        }
    }
    let threshold = input.threshold.or(if input.question_type == DecisionQuestionType::Noul { Some(0.5) } else { None });
    let scope = resolve_scope(conn, input, ctx)?;
    let task_id = optional_text(input.task_id.as_deref(), "taskId", 512)?;
    let session_id = optional_text(input.session_id.as_deref(), "sessionId", 512)?;
    let recall_event_id = optional_text(input.recall_event_id.as_deref(), "recallEventId", 512)?;
    let trace_id = optional_text(input.trace_id.as_deref(), "traceId", 512)?;
    let intended_use = input.intended_use.unwrap_or(DecisionUse::Analysis);
    if let Some(timeout) = input.timeout_ms {
        if timeout == 0 || timeout > 600_000 {
            return Err(invalid("timeoutMs must be between 1 and 600000"));
        }
    }
    let fallback = sanitize_fallback(input.fallback.as_ref(), &question);
    let hash_input = json!({
        "model": model,
        "questionKey": question_key,
        "spec": {
            "type": question.question_type,
            "instructions": question.instructions,
            "criteria": question.criteria,
            "scale": scale,
        },
        "questionVersion": question_version,
        "rubricVersion": rubric_version,
        "stateHash": state_hash,
    });
    let input_hash = hash_text(&hash_input.to_string());
    Ok(PreparedDecision {
        question_key,
        question,
        scale,
        state: input.state.clone(),
        state_hash,
        input_hash,
        model,
        generator,
        question_version,
        rubric_version,
        threshold,
        scope,
        task_id,
        session_id,
        turn: input.turn,
        recall_event_id,
        trace_id,
        intended_use,
        timeout_ms: input.timeout_ms,
        fallback,
    })
}

pub(crate) fn model_request_for(prepared: &PreparedDecision) -> DecisionModelRequest {
    let mut questions = BTreeMap::new();
    questions.insert(prepared.question_key.clone(), prepared.question.clone());
    let mut scope_keys = vec![format!("{:?}", prepared.scope.kind).to_lowercase(), format!("{}:{}", format!("{:?}", prepared.scope.kind).to_lowercase(), prepared.scope.id)];
    if let Some(task_id) = &prepared.task_id { scope_keys.push(format!("task:{task_id}")); }
    if let Some(session_id) = &prepared.session_id { scope_keys.push(format!("session:{session_id}")); }
    DecisionModelRequest {
        kind: Some(prepared.question.question_type),
        state: prepared.state.clone(),
        questions,
        model: Some(prepared.model.clone()),
        provider: None,
        timeout_ms: prepared.timeout_ms,
        budget_ms: prepared.timeout_ms,
        trace_id: prepared.trace_id.clone(),
        scope_keys: Some(scope_keys),
    }
}

fn derive_decision(prediction: Option<&DecisionPrediction>, threshold: Option<f64>) -> Option<Value> {
    let prediction = prediction?;
    if prediction.unknown {
        return Some(Value::String("unknown".to_string()));
    }
    if prediction.abstain {
        return Some(Value::String("abstain".to_string()));
    }
    match prediction.question_type {
        DecisionQuestionType::Noul => {
            let probability = prediction.probability?;
            Some(Value::String(if probability >= threshold.unwrap_or(0.5) { "yes" } else { "no" }.to_string()))
        }
        DecisionQuestionType::Choice => prediction.choice.clone().map(Value::String),
        DecisionQuestionType::Score => prediction.score.and_then(serde_json::Number::from_f64).map(Value::Number),
    }
}

fn normalize_distribution(raw: &[f64], expected_len: Option<usize>) -> Result<Vec<f64>, DomainErrorInfo> {
    if let Some(expected) = expected_len {
        if raw.len() != expected {
            return Err(invalid("decision distribution length does not match the closed label space"));
        }
    }
    if raw.is_empty() {
        return Err(invalid("decision distribution must not be empty"));
    }
    if raw.iter().any(|value| !value.is_finite() || *value < 0.0) {
        return Err(invalid("decision distribution values must be finite and non-negative"));
    }
    let total: f64 = raw.iter().sum();
    if !(total > 0.0) {
        return Err(invalid("decision distribution must have positive mass"));
    }
    Ok(raw.iter().map(|value| value / total).collect())
}

fn normalize_model_prediction(raw: &DecisionPrediction, prepared: &PreparedDecision) -> Result<DecisionPrediction, DomainErrorInfo> {
    let question = &prepared.question;
    if raw.question_type != question.question_type {
        return Err(invalid("decision answer type does not match the question"));
    }
    if raw.abstain || raw.unknown {
        return Ok(DecisionPrediction::empty(question.question_type, true, raw.unknown));
    }
    match question.question_type {
        DecisionQuestionType::Noul => {
            let Some(probability) = raw.probability.filter(|value| value.is_finite() && (0.0..=1.0).contains(value)) else {
                return Err(invalid("noul answer requires a probability in [0,1]"));
            };
            let confidence = raw.confidence.filter(|value| value.is_finite() && (0.0..=1.0).contains(value)).unwrap_or(probability);
            Ok(DecisionPrediction { probability: Some(probability), confidence: Some(confidence), ..DecisionPrediction::empty(question.question_type, false, false) })
        }
        DecisionQuestionType::Choice => {
            let criteria = question.criteria.as_ref().ok_or_else(|| invalid("choice question is missing its criteria"))?;
            let probabilities = if let Some(probabilities) = &raw.probabilities {
                for label in probabilities.keys() {
                    if !criteria.iter().any(|criterion| criterion == label) {
                        return Err(invalid("choice probabilities contain a label outside the closed label space"));
                    }
                }
                let mut ordered = Vec::with_capacity(criteria.len());
                for label in criteria {
                    let value = *probabilities.get(label).unwrap_or(&0.0);
                    if !value.is_finite() || value < 0.0 {
                        return Err(invalid("choice probabilities must be finite and non-negative"));
                    }
                    ordered.push(value);
                }
                let normalized = normalize_distribution(&ordered, Some(criteria.len()))?;
                let mut map = BTreeMap::new();
                for (label, value) in criteria.iter().zip(normalized.iter()) {
                    map.insert(label.clone(), *value);
                }
                Some(map)
            } else if let Some(choice) = &raw.choice {
                if !criteria.iter().any(|label| label == choice) {
                    return Err(invalid("choice answer is outside the closed label space"));
                }
                let confidence = raw.confidence.filter(|value| value.is_finite() && (0.0..=1.0).contains(value)).unwrap_or(1.0);
                let rest = if criteria.len() > 1 { (1.0 - confidence) / (criteria.len() - 1) as f64 } else { 0.0 };
                let mut map = BTreeMap::new();
                for label in criteria {
                    map.insert(label.clone(), if label == choice { confidence } else { rest });
                }
                Some(map)
            } else {
                return Err(invalid("choice answer requires probabilities or a choice"));
            };
            let probabilities = probabilities.ok_or_else(|| invalid("choice answer is missing probabilities"))?;
            let choice = match &raw.choice {
                Some(choice) => {
                    if !criteria.iter().any(|label| label == choice) {
                        return Err(invalid("choice answer is outside the closed label space"));
                    }
                    choice.clone()
                }
                None => {
                    let mut best = criteria.first().cloned().unwrap_or_default();
                    let mut best_value = f64::NEG_INFINITY;
                    for label in criteria {
                        let value = *probabilities.get(label).unwrap_or(&0.0);
                        if value > best_value {
                            best_value = value;
                            best = label.clone();
                        }
                    }
                    best
                }
            };
            let max = probabilities.values().copied().fold(0.0f64, f64::max);
            let confidence = raw.confidence.filter(|value| value.is_finite() && (0.0..=1.0).contains(value)).unwrap_or(max);
            Ok(DecisionPrediction { choice: Some(choice), probabilities: Some(probabilities), confidence: Some(confidence), ..DecisionPrediction::empty(question.question_type, false, false) })
        }
        DecisionQuestionType::Score => {
            let Some(score) = raw.score.filter(|value| value.is_finite()) else {
                return Err(invalid("score answer requires a finite score"));
            };
            if prepared.scale == DecisionScoreScale::Ordinal {
                let levels = question.criteria.as_ref().map(|items| items.len()).unwrap_or(0);
                if levels < 2 { return Err(invalid("ordinal score question is missing its ordered levels")); }
                // An ordinal answer must be the integer level index, never a fractional score that
                // would later be rejected by record_outcome (leaving an unlabelable run behind).
                if score.fract() != 0.0 || score < 0.0 || score >= levels as f64 {
                    return Err(invalid("ordinal score answer must be an integer level index inside the closed levels"));
                }
            }
            let interval = match &raw.interval {
                Some(interval) if interval.low.is_finite() && interval.high.is_finite() && interval.low <= interval.high => Some(*interval),
                Some(_) => return Err(invalid("score interval must have finite low <= high")),
                None => None,
            };
            let criteria = question.criteria.as_ref();
            let distribution = match &raw.distribution {
                Some(values) => Some(normalize_distribution(values, if prepared.scale == DecisionScoreScale::Ordinal { criteria.map(|items| items.len()) } else { None })?),
                None if prepared.scale == DecisionScoreScale::Ordinal => {
                    let levels = criteria.map(|items| items.len()).unwrap_or(0);
                    if levels < 2 {
                        return Err(invalid("ordinal score question is missing its ordered levels"));
                    }
                    let index = score.round().clamp(0.0, (levels - 1) as f64) as usize;
                    Some((0..levels).map(|position| if position == index { 1.0 } else { 0.0 }).collect())
                }
                None => None,
            };
            let confidence = raw.confidence.filter(|value| value.is_finite() && (0.0..=1.0).contains(value))
                .or_else(|| distribution.as_ref().map(|values| values.iter().copied().fold(0.0f64, f64::max)));
            Ok(DecisionPrediction { score: Some(score), distribution, interval, confidence, ..DecisionPrediction::empty(question.question_type, false, false) })
        }
    }
}

fn validate_model_result(prepared: &PreparedDecision, result: &DecisionModelResult) -> Result<(DecisionPrediction, DecisionModelResult), DomainErrorInfo> {
    let model = result.model.trim();
    if model.is_empty() || model.chars().count() > 200 {
        return Err(invalid("decision model result has an invalid model name"));
    }
    let provider = result.provider.trim();
    if provider.is_empty() || provider.chars().count() > 120 {
        return Err(invalid("decision model result has an invalid provider name"));
    }
    let answer = result.answers.get(&prepared.question_key).ok_or_else(|| invalid("decision model result is missing the requested question answer"))?;
    let prediction = normalize_model_prediction(answer, prepared)?;
    let usage = DecisionTokenUsage {
        input_tokens: result.usage.input_tokens,
        output_tokens: result.usage.output_tokens,
        total_tokens: result.usage.total_tokens.or_else(|| match (result.usage.input_tokens, result.usage.output_tokens) {
            (Some(input), Some(output)) => Some(input + output),
            _ => None,
        }),
    };
    let normalized = DecisionModelResult {
        answers: BTreeMap::new(),
        usage,
        model: model.to_string(),
        provider: provider.to_string(),
        latency_ms: result.latency_ms,
        trace_id: result.trace_id.clone(),
    };
    Ok((prediction, normalized))
}

fn load_policy(conn: &Connection) -> Result<DecisionCalibrationPolicy, DomainErrorInfo> {
    let raw: Option<String> = conn
        .query_row("SELECT details_json FROM memory_meta WHERE id = ?1", [POLICY_META_ID], |row| row.get(0))
        .optional()
        .map_err(|err| db_read(&err))?;
    match raw {
        Some(raw) => Ok(serde_json::from_str(&raw).unwrap_or_default()),
        None => Ok(DecisionCalibrationPolicy::default()),
    }
}

fn validate_policy(policy: &DecisionCalibrationPolicy) -> Result<(), DomainErrorInfo> {
    if policy.id.trim().is_empty() || policy.id.chars().count() > 120 {
        return Err(invalid("decision calibration policy id must be a bounded non-empty string"));
    }
    if !policy.min_n_eff.is_finite() || policy.min_n_eff < 0.0 {
        return Err(invalid("decision calibration policy minNEff must be finite and non-negative"));
    }
    if !policy.max_ece.is_finite() || policy.max_ece < 0.0 {
        return Err(invalid("decision calibration policy maxEce must be finite and non-negative"));
    }
    if let Some(max) = policy.max_proper_score {
        if !max.is_finite() || max < 0.0 {
            return Err(invalid("decision calibration policy maxProperScore must be finite and non-negative"));
        }
    }
    if let Some(min) = policy.min_brier_skill_score {
        if !min.is_finite() {
            return Err(invalid("decision calibration policy minBrierSkillScore must be finite"));
        }
    }
    Ok(())
}

fn store_policy(conn: &Connection, policy: &DecisionCalibrationPolicy, now: &str) -> Result<(), DomainErrorInfo> {
    validate_policy(policy)?;
    let details = serde_json::to_string(policy).map_err(|_| invalid("decision calibration policy is invalid"))?;
    conn.execute(
        "INSERT INTO memory_meta(id, kind, scope_type, scope_id, meta_key, label, n, n_eff, reliability, calibrated, calibration_status, status, details_json, updated_at) VALUES (?1, 'decision_calibration_policy', 'user', 'owner', 'policy', 'decision calibration policy', 0, 0, NULL, 0, NULL, 'active', ?2, ?3) ON CONFLICT(id) DO UPDATE SET details_json = excluded.details_json, updated_at = excluded.updated_at",
        params![POLICY_META_ID, details, now],
    ).map_err(|err| db_write(&err))?;
    Ok(())
}

const RUNTIME_POLICY_META_ID: &str = "decision_runtime_policy";

fn load_runtime_policy(conn: &Connection) -> Result<DecisionRuntimePolicy, DomainErrorInfo> {
    let raw: Option<String> = conn.query_row("SELECT details_json FROM memory_meta WHERE id = ?1", [RUNTIME_POLICY_META_ID], |row| row.get(0)).optional().map_err(|err| db_read(&err))?;
    match raw { Some(raw) => Ok(serde_json::from_str(&raw).unwrap_or_default()), None => Ok(DecisionRuntimePolicy::default()) }
}

fn validate_runtime_policy(policy: &DecisionRuntimePolicy) -> Result<(), DomainErrorInfo> {
    if policy.max_calls_per_task == Some(0) { return Err(invalid("maxCallsPerTask must be positive when supplied")); }
    if policy.max_tokens_per_task == Some(0) { return Err(invalid("maxTokensPerTask must be positive when supplied")); }
    Ok(())
}

fn store_runtime_policy(conn: &Connection, policy: &DecisionRuntimePolicy, now: &str) -> Result<(), DomainErrorInfo> {
    validate_runtime_policy(policy)?;
    let details = serde_json::to_string(policy).map_err(|_| invalid("decision runtime policy is invalid"))?;
    conn.execute(
        "INSERT INTO memory_meta(id, kind, scope_type, scope_id, meta_key, label, n, n_eff, reliability, calibrated, calibration_status, status, details_json, updated_at) VALUES (?1, 'decision_runtime_policy', 'user', 'owner', 'policy', 'decision runtime policy', 0, 0, NULL, 0, NULL, 'active', ?2, ?3) ON CONFLICT(id) DO UPDATE SET details_json = excluded.details_json, updated_at = excluded.updated_at",
        params![RUNTIME_POLICY_META_ID, details, now],
    ).map_err(|err| db_write(&err))?;
    Ok(())
}

fn decision_cache_key(prepared: &PreparedDecision) -> String {
    let scope_kind = serde_json::to_value(prepared.scope.kind).ok().and_then(|value| value.as_str().map(str::to_string)).unwrap_or_default();
    hash_text(&[
        prepared.question_key.as_str(), prepared.input_hash.as_str(), prepared.model.as_str(), prepared.generator.as_str(),
        prepared.question_version.as_str(), prepared.rubric_version.as_str(), scope_kind.as_str(), prepared.scope.id.as_str(),
        prepared.task_id.as_deref().unwrap_or(""), prepared.session_id.as_deref().unwrap_or(""),
        &prepared.threshold.map(|value| value.to_string()).unwrap_or_default(),
    ].join("|"))
}

pub(crate) struct DecisionModelGate { pub cached: Option<DecisionResult>, pub allow_model: bool }

/// Rust-owned gate in front of the host decision model: a validated cache hit is returned
/// without calling the model; decision-disabled, external-inference-off and per-task
/// call/token budgets deny the model call and let the caller record an honest skipped run.
pub(crate) fn decision_model_gate(conn: &Connection, input: &DecisionInput, ctx: &CallCtx) -> Result<DecisionModelGate, DomainErrorInfo> {
    let prepared = prepare_decision_input(conn, input, ctx)?;
    let policy = load_runtime_policy(conn)?;
    if policy.cache_enabled {
        let raw: Option<String> = conn.query_row("SELECT result_json FROM decision_cache WHERE cache_key = ?1", [decision_cache_key(&prepared)], |row| row.get(0)).optional().map_err(|err| db_read(&err))?;
        if let Some(raw) = raw {
            if let Ok(mut cached) = serde_json::from_str::<DecisionResult>(&raw) {
                if actor_can_read(conn, &ctx.actor, &cached.run.scope) {
                    cached.run.cached = true;
                    return Ok(DecisionModelGate { cached: Some(cached), allow_model: true });
                }
            }
        }
    }
    let mut allow = !policy.decision_disabled && policy.external_inference_allowed;
    if allow {
        if let Some(task_id) = prepared.task_id.as_deref() {
            if let Some(max_calls) = policy.max_calls_per_task {
                // Legacy decision-store countTaskDecisionCalls counts only real model outcomes.
                // Skipped attempts (provider outage / disabled / external-inference-off / budget
                // denial) must never consume the per-task call budget and permanently exhaust it.
                let calls: i64 = conn.query_row("SELECT COUNT(*) FROM decision_runs WHERE task_id = ?1 AND outcome IN ('success','failure','timeout','degraded')", [task_id], |row| row.get(0)).map_err(|err| db_read(&err))?;
                if calls >= max_calls as i64 { allow = false; }
            }
            if let Some(max_tokens) = policy.max_tokens_per_task {
                let used: i64 = conn.query_row("SELECT COALESCE(SUM(total_tokens), 0) FROM decision_runs WHERE task_id = ?1", [task_id], |row| row.get(0)).map_err(|err| db_read(&err))?;
                if used.max(0) as u64 >= max_tokens { allow = false; }
            }
        }
    }
    Ok(DecisionModelGate { cached: None, allow_model: allow })
}

fn store_decision_cache(conn: &Connection, prepared: &PreparedDecision, result: &DecisionResult, now: &str) -> Result<(), DomainErrorInfo> {
    let Ok(json) = serde_json::to_string(result) else { return Ok(()); };
    conn.execute(
        "INSERT INTO decision_cache(cache_key, result_json, created_at) VALUES (?1, ?2, ?3) ON CONFLICT(cache_key) DO UPDATE SET result_json = excluded.result_json, created_at = excluded.created_at",
        params![decision_cache_key(prepared), json, now],
    ).map_err(|err| db_write(&err))?;
    Ok(())
}

fn enum_from_text<T: serde::de::DeserializeOwned>(value: Option<String>, fallback: T) -> T {
    value.and_then(|text| parse_plain::<T>(&text)).unwrap_or(fallback)
}

fn parse_opt<T: serde::de::DeserializeOwned>(value: Option<String>) -> Option<T> {
    value.and_then(|text| serde_json::from_str(&text).ok())
}

fn read_run_row(row: &rusqlite::Row<'_>, offset: usize) -> rusqlite::Result<DecisionRun> {
    let get_string = |index: usize| -> rusqlite::Result<String> { row.get(offset + index) };
    let get_opt_string = |index: usize| -> rusqlite::Result<Option<String>> { row.get(offset + index) };
    let question_type: String = get_string(2)?;
    let scale: String = get_string(18)?;
    let intended_use: String = get_string(30)?;
    let outcome: String = get_string(39)?;
    let raw_json: Option<String> = get_opt_string(19)?;
    let calibrated_json: Option<String> = get_opt_string(20)?;
    let decision_json: Option<String> = get_opt_string(26)?;
    let fallback_json: Option<String> = get_opt_string(29)?;
    let usage_json: String = get_string(38)?;
    let observed_json: Option<String> = get_opt_string(41)?;
    let split: Option<String> = get_opt_string(43)?;
    let weight: Option<f64> = row.get(offset + 46)?;
    let abstain: i64 = row.get(offset + 25)?;
    let fallback_used: i64 = row.get(offset + 28)?;
    let gate_eligible: i64 = row.get(offset + 31)?;
    let applied: i64 = row.get(offset + 32)?;
    let contaminated: i64 = row.get(offset + 47)?;
    let latency: Option<i64> = row.get(offset + 34)?;
    let input_tokens: Option<i64> = row.get(offset + 35)?;
    let output_tokens: Option<i64> = row.get(offset + 36)?;
    let total_tokens: Option<i64> = row.get(offset + 37)?;
    let criteria_json: String = get_string(17)?;
    let scope_type: String = get_string(8)?;
    let observed_at: Option<String> = get_opt_string(42)?;
    let turn: Option<i64> = row.get(offset + 12)?;
    let usage: DecisionTokenUsage = serde_json::from_str(&usage_json).unwrap_or_default();
    let criteria: Vec<String> = serde_json::from_str(&criteria_json).unwrap_or_default();
    Ok(DecisionRun {
        id: get_string(0)?,
        question_key: get_string(1)?,
        question_type: enum_from_text(Some(question_type), DecisionQuestionType::Noul),
        model: get_string(3)?,
        provider: get_opt_string(4)?,
        generator: get_string(5)?,
        question_version: get_string(6)?,
        rubric_version: get_string(7)?,
        scope: ScopeRef { kind: parse_scope_kind(&scope_type), id: get_string(9)? },
        task_id: get_opt_string(10)?,
        session_id: get_opt_string(11)?,
        turn,
        recall_event_id: get_opt_string(13)?,
        trace_id: get_opt_string(14)?,
        state_hash: get_string(15)?,
        input_hash: get_string(16)?,
        criteria,
        scale: enum_from_text(Some(scale), DecisionScoreScale::Ordinal),
        raw: parse_opt(raw_json),
        calibrated: parse_opt(calibrated_json),
        probability: row.get(offset + 21)?,
        choice: get_opt_string(22)?,
        score: row.get(offset + 23)?,
        threshold: row.get(offset + 24)?,
        abstain: abstain != 0,
        decision: parse_opt(decision_json),
        calibration_id: get_opt_string(27)?,
        fallback_used: fallback_used != 0,
        fallback: parse_opt(fallback_json),
        intended_use: enum_from_text(Some(intended_use), DecisionUse::Analysis),
        gate_eligible: gate_eligible != 0,
        applied: applied != 0,
        apply_reason: get_string(33)?,
        latency_ms: latency.map(|value| value.max(0) as u64),
        input_tokens: input_tokens.map(|value| value.max(0) as u64),
        output_tokens: output_tokens.map(|value| value.max(0) as u64),
        total_tokens: total_tokens.map(|value| value.max(0) as u64),
        usage,
        outcome: enum_from_text(Some(outcome), DecisionRunOutcome::Failure),
        error_code: get_opt_string(40)?,
        cached: false,
        observed: parse_opt(observed_json),
        observed_at,
        split: split.and_then(|text| parse_plain(&text)),
        cluster_key: get_opt_string(44)?,
        independence_key: get_opt_string(45)?,
        independence_weight: weight.unwrap_or(1.0),
        intervention_contaminated: contaminated != 0,
        created_at: get_string(48)?,
        updated_at: get_string(49)?,
    })
}

fn load_run(conn: &Connection, id: &str) -> Result<Option<DecisionRun>, DomainErrorInfo> {
    conn.query_row(
        &format!("SELECT {DECISION_COLUMNS} FROM decision_runs WHERE id = ?1"),
        [id],
        |row| read_run_row(row, 0),
    )
    .optional()
    .map_err(|err| db_read(&err))
}

pub(crate) fn load_stored_runs(conn: &Connection) -> Result<Vec<StoredDecisionRun>, DomainErrorInfo> {
    let mut statement = conn
        .prepare(&format!("SELECT rowid, {DECISION_COLUMNS} FROM decision_runs ORDER BY rowid ASC"))
        .map_err(|err| db_read(&err))?;
    let rows = statement
        .query_map([], |row| {
            let rowid: i64 = row.get(0)?;
            let run = read_run_row(row, 1)?;
            Ok(StoredDecisionRun { rowid, run })
        })
        .map_err(|err| db_read(&err))?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(|err| db_read(&err))?);
    }
    Ok(out)
}

fn insert_decision_run(conn: &Connection, run: &DecisionRun) -> Result<(), DomainErrorInfo> {
    let json_opt = |value: &Option<String>| value.clone();
    let raw_json = run.raw.as_ref().and_then(|value| serde_json::to_string(value).ok());
    let calibrated_json = run.calibrated.as_ref().and_then(|value| serde_json::to_string(value).ok());
    let decision_json = run.decision.as_ref().and_then(|value| serde_json::to_string(value).ok());
    let fallback_json = run.fallback.as_ref().and_then(|value| serde_json::to_string(value).ok());
    let observed_json = run.observed.as_ref().and_then(|value| serde_json::to_string(value).ok());
    let criteria_json = serde_json::to_string(&run.criteria).unwrap_or_else(|_| "[]".to_string());
    let usage_json = serde_json::to_string(&run.usage).unwrap_or_else(|_| "{}".to_string());
    let _ = json_opt;
    conn.execute(
        "INSERT INTO decision_runs(id, question_key, question_type, model, provider, generator, question_version, rubric_version, scope_type, scope_id, task_id, session_id, turn, recall_event_id, trace_id, state_hash, input_hash, criteria_json, scale, raw_json, calibrated_json, probability, choice, score, threshold, abstain, decision_json, calibration_id, fallback_used, fallback_json, intended_use, gate_eligible, applied, apply_reason, latency_ms, input_tokens, output_tokens, total_tokens, usage_json, outcome, error_code, observed_label_json, observed_at, split, cluster_key, independence_key, independence_weight, intervention_contaminated, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24, ?25, ?26, ?27, ?28, ?29, ?30, ?31, ?32, ?33, ?34, ?35, ?36, ?37, ?38, ?39, ?40, ?41, ?42, ?43, ?44, ?45, ?46, ?47, ?48, ?49, ?50)",
        params![
            run.id, run.question_key, plain(&run.question_type), run.model, run.provider, run.generator,
            run.question_version, run.rubric_version, format!("{:?}", run.scope.kind).to_lowercase(), run.scope.id,
            run.task_id, run.session_id, run.turn, run.recall_event_id, run.trace_id, run.state_hash, run.input_hash,
            criteria_json, plain(&run.scale), raw_json, calibrated_json, run.probability, run.choice, run.score,
            run.threshold, if run.abstain { 1 } else { 0 }, decision_json, run.calibration_id,
            if run.fallback_used { 1 } else { 0 }, fallback_json, plain(&run.intended_use),
            if run.gate_eligible { 1 } else { 0 }, if run.applied { 1 } else { 0 }, run.apply_reason,
            run.latency_ms.map(|value| value as i64), run.input_tokens.map(|value| value as i64),
            run.output_tokens.map(|value| value as i64), run.total_tokens.map(|value| value as i64), usage_json,
            plain(&run.outcome), run.error_code, observed_json, run.observed_at,
            run.split.map(|value| plain(&value)), run.cluster_key, run.independence_key, run.independence_weight,
            if run.intervention_contaminated { 1 } else { 0 }, run.created_at, run.updated_at
        ],
    ).map_err(|err| db_write(&err))?;
    Ok(())
}

fn insert_inference_cost(conn: &Connection, run: &DecisionRun, outcome: &str, created_at: &str) -> Result<(), DomainErrorInfo> {
    let id = format!("cost_{}", &hash_text(&format!("decision_model|{}|{}", run.id, created_at))[..24]);
    conn.execute(
        "INSERT OR IGNORE INTO inference_costs(id, purpose, model, provider, input_tokens, output_tokens, total_tokens, latency_ms, outcome, error_code, task_id, session_id, turn, recall_event_id, trace_id, job_id, scope_type, scope_id, created_at) VALUES (?1, 'decision_model', ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, NULL, ?15, ?16, ?17)",
        params![
            id, run.model, run.provider, run.input_tokens.map(|value| value as i64), run.output_tokens.map(|value| value as i64),
            run.total_tokens.map(|value| value as i64), run.latency_ms.map(|value| value as i64), outcome, run.error_code,
            run.task_id, run.session_id, run.turn, run.recall_event_id, run.id,
            format!("{:?}", run.scope.kind).to_lowercase(), run.scope.id, created_at
        ],
    ).map_err(|err| db_write(&err))?;
    Ok(())
}

fn outcome_for_code(code: &str) -> DecisionRunOutcome {
    if code == "decision-timeout" {
        return DecisionRunOutcome::Timeout;
    }
    if matches!(code, "decision-disabled" | "decision-provider-unavailable" | "decision-external-inference-off" | "decision-scope-blocked" | "decision-no-credential" | "decision-invalid-credential" | "decision-credential-error" | "decision-blocked-secret" | "decision-state-too-large" | "decision-invalid-input" | "decision-budget-exhausted") {
        return DecisionRunOutcome::Skipped;
    }
    DecisionRunOutcome::Failure
}

fn cost_outcome(outcome: DecisionRunOutcome) -> &'static str {
    match outcome {
        DecisionRunOutcome::Success => "success",
        DecisionRunOutcome::Failure => "failure",
        DecisionRunOutcome::Timeout => "timeout",
        DecisionRunOutcome::Skipped => "skipped",
        DecisionRunOutcome::Degraded => "degraded",
        DecisionRunOutcome::CacheHit => "skipped",
    }
}

fn failure_result(
    conn: &Connection,
    prepared: &PreparedDecision,
    run_id: String,
    created_at: &str,
    error_code: &str,
    outcome: DecisionRunOutcome,
    latency_ms: Option<u64>,
    policy: &DecisionCalibrationPolicy,
) -> Result<DecisionResult, DomainErrorInfo> {
    let fallback_prediction = prepared.fallback.as_ref().and_then(|fallback| prediction_from_fallback(fallback, &prepared.question));
    let decision = match &fallback_prediction {
        Some(prediction) => derive_decision(Some(prediction), prepared.threshold),
        None => Some(Value::String("abstain".to_string())),
    };
    let abstain = fallback_prediction.as_ref().map(|prediction| prediction.abstain || prediction.unknown).unwrap_or(true);
    let run = DecisionRun {
        id: run_id,
        question_key: prepared.question_key.clone(),
        question_type: prepared.question.question_type,
        model: prepared.model.clone(),
        provider: None,
        generator: prepared.generator.clone(),
        question_version: prepared.question_version.clone(),
        rubric_version: prepared.rubric_version.clone(),
        scope: prepared.scope.clone(),
        task_id: prepared.task_id.clone(),
        session_id: prepared.session_id.clone(),
        turn: prepared.turn,
        recall_event_id: prepared.recall_event_id.clone(),
        trace_id: prepared.trace_id.clone(),
        state_hash: prepared.state_hash.clone(),
        input_hash: prepared.input_hash.clone(),
        criteria: prepared.question.criteria.clone().unwrap_or_default(),
        scale: prepared.scale,
        raw: None,
        calibrated: None,
        probability: fallback_prediction.as_ref().and_then(|prediction| prediction.probability),
        choice: fallback_prediction.as_ref().and_then(|prediction| prediction.choice.clone()),
        score: fallback_prediction.as_ref().and_then(|prediction| prediction.score),
        threshold: prepared.threshold,
        abstain,
        decision,
        calibration_id: None,
        fallback_used: prepared.fallback.is_some(),
        fallback: prepared.fallback.clone(),
        intended_use: prepared.intended_use,
        gate_eligible: false,
        applied: false,
        apply_reason: if policy.frozen { error_code.to_string() } else { "policy-not-frozen".to_string() },
        latency_ms,
        input_tokens: None,
        output_tokens: None,
        total_tokens: None,
        usage: DecisionTokenUsage::default(),
        outcome,
        error_code: Some(error_code.to_string()),
        cached: false,
        observed: None,
        observed_at: None,
        split: None,
        cluster_key: None,
        independence_key: None,
        independence_weight: 1.0,
        intervention_contaminated: false,
        created_at: created_at.to_string(),
        updated_at: created_at.to_string(),
    };
    insert_decision_run(conn, &run)?;
    insert_inference_cost(conn, &run, cost_outcome(outcome), created_at)?;
    calibration::rebuild_calibration(conn, policy, created_at)?;
    let effective = if run.applied { run.decision.clone() } else { None };
    Ok(DecisionResult {
        decision: run.decision.clone(),
        advisory_decision: run.decision.clone(),
        effective_decision: effective,
        gate_eligible: run.gate_eligible,
        applied: run.applied,
        apply_reason: run.apply_reason.clone(),
        run,
    })
}

/// Judge run is one unit of work: the run row, inference cost and calibration rebuild commit or
/// roll back together inside one explicit IMMEDIATE transaction.
pub(crate) fn execute_judge_with_model_result(
    conn: &mut Connection,
    prepared: PreparedDecision,
    model_outcome: Result<DecisionModelResult, DomainErrorInfo>,
    ctx: &CallCtx,
    runtime: CallRuntime,
    control: &JobControl,
) -> Result<MemoryDecisionResult, DomainErrorInfo> {
    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate).map_err(|err| db_write(&err))?;
    let result = execute_judge_with_model_result_in_tx(&tx, prepared, model_outcome, ctx, runtime, control)?;
    control.checkpoint()?;
    tx.commit().map_err(|err| db_write(&err))?;
    Ok(result)
}

fn execute_judge_with_model_result_in_tx(
    conn: &Connection,
    prepared: PreparedDecision,
    model_outcome: Result<DecisionModelResult, DomainErrorInfo>,
    ctx: &CallCtx,
    runtime: CallRuntime,
    control: &JobControl,
) -> Result<MemoryDecisionResult, DomainErrorInfo> {
    let _ = ctx;
    control.checkpoint()?;
    let now_dt = runtime.clock_now()?;
    let now = timeutil::format_iso(now_dt);
    let mut ids = runtime.ids();
    let run_id = ids.next()?;
    let policy = load_policy(conn)?;
    let model_result = match model_outcome {
        Ok(result) => result,
        Err(info) => {
            let code = match info.code {
                DomainErrorCode::Cancelled => "decision-aborted",
                DomainErrorCode::DeadlineExceeded => "decision-timeout",
                DomainErrorCode::HostPortFailed => "decision-provider-unavailable",
                _ => "decision-failure",
            };
            let outcome = outcome_for_code(code);
            let result = failure_result(conn, &prepared, run_id, &now, code, outcome, None, &policy)?;
            return Ok(MemoryDecisionResult { result: Some(result), ..MemoryDecisionResult::ok() });
        }
    };
    let validated = validate_model_result(&prepared, &model_result);
    let (raw, normalized_result) = match validated {
        Ok(value) => value,
        Err(_) => {
            let result = failure_result(conn, &prepared, run_id, &now, "decision-invalid-response", DecisionRunOutcome::Failure, Some(model_result.latency_ms), &policy)?;
            return Ok(MemoryDecisionResult { result: Some(result), ..MemoryDecisionResult::ok() });
        }
    };
    let bucket = calibration::CalibrationBucket {
        model: normalized_result.model.clone(),
        generator: prepared.generator.clone(),
        predicate: prepared.question_key.clone(),
        question_type: prepared.question.question_type,
        question_version: prepared.question_version.clone(),
        rubric_version: prepared.rubric_version.clone(),
        scope: prepared.scope.clone(),
    };
    let calibrated = calibration::calibrate_for_run(conn, &bucket, &raw)?;
    let (gate_eligible, apply_reason) = if policy.frozen {
        if calibrated.is_none() {
            (false, "uncalibrated".to_string())
        } else {
            let state = calibration::find_gate_state(conn, &bucket, &policy)?;
            calibration::evaluate_gate(&policy, state.as_ref())
        }
    } else {
        (false, "policy-not-frozen".to_string())
    };
    let calibrated_prediction = calibrated.as_ref().map(|(prediction, _)| prediction.clone());
    let calibration_id = calibrated.as_ref().map(|(_, id)| id.clone());
    let effective = calibrated_prediction.clone().unwrap_or_else(|| raw.clone());
    let decision = derive_decision(Some(&effective), prepared.threshold);
    let abstain = effective.abstain || effective.unknown;
    let applied = gate_eligible && prepared.intended_use == DecisionUse::Gate;
    let run = DecisionRun {
        id: run_id.clone(),
        question_key: prepared.question_key.clone(),
        question_type: prepared.question.question_type,
        model: normalized_result.model.clone(),
        provider: Some(normalized_result.provider.clone()),
        generator: prepared.generator.clone(),
        question_version: prepared.question_version.clone(),
        rubric_version: prepared.rubric_version.clone(),
        scope: prepared.scope.clone(),
        task_id: prepared.task_id.clone(),
        session_id: prepared.session_id.clone(),
        turn: prepared.turn,
        recall_event_id: prepared.recall_event_id.clone(),
        trace_id: prepared.trace_id.clone(),
        state_hash: prepared.state_hash.clone(),
        input_hash: prepared.input_hash.clone(),
        criteria: prepared.question.criteria.clone().unwrap_or_default(),
        scale: prepared.scale,
        raw: Some(raw.clone()),
        calibrated: calibrated_prediction,
        probability: effective.probability,
        choice: effective.choice.clone(),
        score: effective.score,
        threshold: prepared.threshold,
        abstain,
        decision: decision.clone(),
        calibration_id,
        fallback_used: false,
        fallback: None,
        intended_use: prepared.intended_use,
        gate_eligible,
        applied,
        apply_reason: apply_reason.clone(),
        latency_ms: Some(normalized_result.latency_ms),
        input_tokens: normalized_result.usage.input_tokens,
        output_tokens: normalized_result.usage.output_tokens,
        total_tokens: normalized_result.usage.total_tokens,
        usage: normalized_result.usage.clone(),
        outcome: DecisionRunOutcome::Success,
        error_code: None,
        cached: false,
        observed: None,
        observed_at: None,
        split: None,
        cluster_key: None,
        independence_key: None,
        independence_weight: 1.0,
        intervention_contaminated: false,
        created_at: now.clone(),
        updated_at: now.clone(),
    };
    insert_decision_run(conn, &run)?;
    insert_inference_cost(conn, &run, "success", &now)?;
    calibration::rebuild_calibration(conn, &policy, &now)?;
    let effective_decision = if applied { decision.clone() } else { None };
    let result = DecisionResult {
        run,
        decision: decision.clone(),
        advisory_decision: decision,
        effective_decision,
        gate_eligible,
        applied,
        apply_reason,
    };
    store_decision_cache(conn, &prepared, &result, &now)?;
    Ok(MemoryDecisionResult { result: Some(result), ..MemoryDecisionResult::ok() })
}

fn normalize_observed(run: &DecisionRun, raw: &Value) -> Result<Value, DomainErrorInfo> {
    match run.question_type {
        DecisionQuestionType::Noul => {
            let value = match raw {
                Value::Bool(true) => 1,
                Value::Bool(false) => 0,
                Value::Number(number) => match number.as_f64() {
                    Some(value) if value == 1.0 => 1,
                    Some(value) if value == 0.0 => 0,
                    _ => return Err(invalid("noul observed outcome must be boolean or 0/1")),
                },
                Value::String(text) => match text.as_str() {
                    "1" => 1,
                    "0" => 0,
                    _ => return Err(invalid("noul observed outcome must be boolean or 0/1")),
                },
                _ => return Err(invalid("noul observed outcome must be boolean or 0/1")),
            };
            Ok(json!(value))
        }
        DecisionQuestionType::Choice => {
            let Some(Value::String(text)) = Some(raw) else {
                return Err(invalid("choice observed outcome must be a closed label"));
            };
            let label = text.trim();
            if label.is_empty() || (!run.criteria.is_empty() && !run.criteria.iter().any(|criterion| criterion == label)) {
                return Err(invalid("choice observed outcome is outside the closed label space"));
            }
            Ok(Value::String(label.to_string()))
        }
        DecisionQuestionType::Score => {
            let value = match raw {
                Value::Number(number) => number.as_f64(),
                Value::String(text) => text.parse::<f64>().ok(),
                _ => None,
            }
            .filter(|value| value.is_finite())
            .ok_or_else(|| invalid("score observed outcome must be numeric"))?;
            if run.scale == DecisionScoreScale::Ordinal {
                if value.fract() != 0.0 || value < 0.0 || value >= run.criteria.len() as f64 {
                    return Err(invalid("ordinal observed outcome must be an integer level index"));
                }
                Ok(json!(value as i64))
            } else {
                serde_json::Number::from_f64(value).map(Value::Number).ok_or_else(|| invalid("score observed outcome must be finite"))
            }
        }
    }
}

fn record_outcome(
    conn: &Connection,
    input: &DecisionOutcomeInput,
    ctx: &CallCtx,
    runtime: CallRuntime,
    control: &JobControl,
) -> Result<MemoryDecisionResult, DomainErrorInfo> {
    control.checkpoint()?;
    let run_id = input
        .run_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .or_else(|| input.decision_run_id.as_deref().map(str::trim).filter(|value| !value.is_empty()))
        .ok_or_else(|| invalid("decision outcome requires runId"))?;
    let run = load_run(conn, run_id)?.filter(|run| actor_can_write(conn, &ctx.actor, &run.scope)).ok_or_else(|| error(DomainErrorCode::MemoryNotFound, "decision run not found"))?;
    if run.raw.is_none() {
        return Err(invalid("only a decision run with a model prediction can receive a calibration label"));
    }
    let observed = normalize_observed(&run, &input.observed)?;
    let split = input.split.unwrap_or(DecisionSplit::Fit);
    let cluster_key = input.cluster_key.as_deref().map(str::trim).filter(|value| !value.is_empty()).map(|value| value.chars().take(200).collect::<String>());
    let independence_key = input.independence_key.as_deref().map(str::trim).filter(|value| !value.is_empty()).map(|value| value.chars().take(200).collect::<String>());
    let weight = input.independence_weight.unwrap_or(1.0);
    if !weight.is_finite() || weight <= 0.0 || weight > 1.0 {
        return Err(invalid("independenceWeight must be in (0, 1]"));
    }
    let now = timeutil::format_iso(runtime.clock_now()?);
    let observed_at = match &input.observed_at {
        Some(value) => timeutil::canonical_iso(value.trim()).ok_or_else(|| invalid("observedAt is invalid"))?,
        None => now.clone(),
    };
    let observed_json = serde_json::to_string(&observed).map_err(|_| invalid("observed outcome is invalid"))?;
    conn.execute(
        "UPDATE decision_runs SET observed_label_json = ?1, observed_at = ?2, split = ?3, cluster_key = ?4, independence_key = ?5, independence_weight = ?6, intervention_contaminated = ?7, updated_at = ?8 WHERE id = ?9",
        params![
            observed_json, observed_at, plain(&split), cluster_key, independence_key, weight,
            if input.intervention_contaminated.unwrap_or(false) { 1 } else { 0 }, now, run.id
        ],
    ).map_err(|err| db_write(&err))?;
    let policy = load_policy(conn)?;
    calibration::rebuild_calibration(conn, &policy, &now)?;
    let updated = load_run(conn, &run.id)?.ok_or_else(|| error(DomainErrorCode::MemoryNotFound, "decision run not found"))?;
    Ok(MemoryDecisionResult { run: Some(updated), ..MemoryDecisionResult::ok() })
}

fn list_runs(conn: &Connection, filter: &DecisionRunFilter, ctx: &CallCtx) -> Result<MemoryDecisionResult, DomainErrorInfo> {
    let limit = filter.limit.unwrap_or(200).clamp(1, 5_000) as usize;
    let stored = load_stored_runs(conn)?;
    let mut runs: Vec<DecisionRun> = stored
        .into_iter()
        .map(|entry| entry.run)
        .filter(|run| actor_can_read(conn, &ctx.actor, &run.scope))
        .filter(|run| filter.task_id.as_deref().is_none_or(|value| run.task_id.as_deref() == Some(value)))
        .filter(|run| filter.session_id.as_deref().is_none_or(|value| run.session_id.as_deref() == Some(value)))
        .filter(|run| filter.question_key.as_deref().is_none_or(|value| run.question_key == value))
        .filter(|run| filter.question_type.is_none_or(|value| run.question_type == value))
        .filter(|run| filter.model.as_deref().is_none_or(|value| run.model == value))
        .filter(|run| filter.outcome.is_none_or(|value| run.outcome == value))
        .collect();
    runs.sort_by(|left, right| right.created_at.cmp(&left.created_at).then_with(|| right.id.cmp(&left.id)));
    runs.truncate(limit);
    Ok(MemoryDecisionResult { runs: Some(runs), ..MemoryDecisionResult::ok() })
}

fn read_calibration_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<DecisionCalibrationState> {
    let question_type: String = row.get(5)?;
    let scope_type: String = row.get(6)?;
    let split: String = row.get(10)?;
    let raw_calibrated: String = row.get(11)?;
    let status: String = row.get(12)?;
    let proper_score: Option<String> = row.get(19)?;
    let reliability_json: String = row.get(32)?;
    let ci_json: Option<String> = row.get(33)?;
    let invalidated: i64 = row.get(35)?;
    let gate_eligible: i64 = row.get(39)?;
    Ok(DecisionCalibrationState {
        id: row.get(0)?,
        model: row.get(1)?,
        provider: row.get(2)?,
        generator: row.get(3)?,
        predicate: row.get(4)?,
        question_type: enum_from_text(Some(question_type), DecisionQuestionType::Noul),
        scope: ScopeRef { kind: parse_scope_kind(&scope_type), id: row.get(7)? },
        question_version: row.get(8)?,
        rubric_version: row.get(9)?,
        split: enum_from_text(Some(split), DecisionSplit::Fit),
        raw_calibrated: enum_from_text(Some(raw_calibrated), DecisionRawCalibrated::Raw),
        status: enum_from_text(Some(status), DecisionCalibrationStatus::Insufficient),
        n: row.get::<_, i64>(13)?.max(0) as u32,
        n_tasks: row.get::<_, i64>(14)?.max(0) as u32,
        n_eff: row.get(15)?,
        independent_trials: row.get::<_, i64>(16)?.max(0) as u32,
        abstain_count: row.get::<_, i64>(17)?.max(0) as u32,
        estimator: row.get(18)?,
        proper_score: proper_score.and_then(|value| parse_plain(&value)),
        proper_score_value: row.get(20)?,
        base_rate: row.get(21)?,
        brier: row.get(22)?,
        brier_skill_score: row.get(23)?,
        log_loss: row.get(24)?,
        multiclass_brier: row.get(25)?,
        mae: row.get(26)?,
        rmse: row.get(27)?,
        crps: row.get(28)?,
        ordinal_brier: row.get(29)?,
        interval_coverage: row.get(30)?,
        ece: row.get(31)?,
        reliability_bins: serde_json::from_str(&reliability_json).unwrap_or_default(),
        ci: ci_json.and_then(|raw| serde_json::from_str(&raw).ok()),
        contaminated_excluded: row.get::<_, i64>(34)?.max(0) as u32,
        invalidated: invalidated != 0,
        invalidation_reason: row.get(36)?,
        window_started_at: row.get(37)?,
        window_ended_at: row.get(38)?,
        gate_eligible: gate_eligible != 0,
        gate_reason: row.get(40)?,
        created_at: row.get(41)?,
        updated_at: row.get(42)?,
    })
}

pub(crate) fn load_calibration_states(conn: &Connection, filter: &CalibrationStateFilter) -> Result<Vec<DecisionCalibrationState>, DomainErrorInfo> {
    let mut statement = conn
        .prepare("SELECT id, model, provider, generator, predicate, question_type, scope_type, scope_id, question_version, rubric_version, split, raw_calibrated, status, n, n_tasks, n_eff, independent_trials, abstain_count, estimator, proper_score, proper_score_value, base_rate, brier, brier_skill_score, log_loss, multiclass_brier, mae, rmse, crps, ordinal_brier, interval_coverage, ece, reliability_bins_json, cluster_ci_json, contaminated_excluded, invalidated, invalidation_reason, window_started_at, window_ended_at, gate_eligible, gate_reason, created_at, updated_at FROM calibration_state ORDER BY updated_at DESC, id ASC")
        .map_err(|err| db_read(&err))?;
    let rows = statement.query_map([], read_calibration_row).map_err(|err| db_read(&err))?;
    let limit = filter.limit.unwrap_or(500).clamp(1, 5_000) as usize;
    let mut states = Vec::new();
    for row in rows {
        let state = row.map_err(|err| db_read(&err))?;
        if filter.model.as_deref().is_some_and(|value| state.model != value)
            || filter.generator.as_deref().is_some_and(|value| state.generator != value)
            || filter.predicate.as_deref().is_some_and(|value| state.predicate != value)
            || filter.question_type.is_some_and(|value| state.question_type != value)
            || filter.question_version.as_deref().is_some_and(|value| state.question_version != value)
            || filter.rubric_version.as_deref().is_some_and(|value| state.rubric_version != value)
            || filter.split.is_some_and(|value| state.split != value)
            || filter.raw_calibrated.is_some_and(|value| state.raw_calibrated != value)
            || filter.scope.as_ref().is_some_and(|value| state.scope != *value)
        {
            continue;
        }
        states.push(state);
        if states.len() >= limit {
            break;
        }
    }
    Ok(states)
}

fn pick_calibration_state(
    mut states: Vec<DecisionCalibrationState>,
    filter: &CalibrationStateFilter,
    policy: &DecisionCalibrationPolicy,
) -> Option<DecisionCalibrationState> {
    if states.is_empty() {
        return None;
    }
    if filter.split.is_some() && filter.raw_calibrated.is_some() {
        return states.into_iter().next();
    }
    if filter.split.is_some() {
        return states.iter().position(|state| state.raw_calibrated == DecisionRawCalibrated::Calibrated).map(|index| states.swap_remove(index)).or_else(|| states.into_iter().next());
    }
    if filter.raw_calibrated.is_some() {
        return states.iter().position(|state| state.split == policy.required_split).map(|index| states.swap_remove(index)).or_else(|| states.into_iter().next());
    }
    let preferred = states.iter().position(|state| state.split == policy.required_split && state.raw_calibrated == DecisionRawCalibrated::Calibrated)
        .or_else(|| states.iter().position(|state| state.split == policy.required_split))
        .or_else(|| states.iter().position(|state| state.raw_calibrated == DecisionRawCalibrated::Calibrated));
    match preferred {
        Some(index) => Some(states.swap_remove(index)),
        None => states.into_iter().next(),
    }
}

fn filter_visible_states(conn: &Connection, states: Vec<DecisionCalibrationState>, ctx: &CallCtx) -> Vec<DecisionCalibrationState> {
    states.into_iter().filter(|state| actor_can_read(conn, &ctx.actor, &state.scope)).collect()
}

pub(crate) fn is_read_only(request: &MemoryDecisionRequest) -> bool {
    matches!(
        request,
        MemoryDecisionRequest::GetRun { .. }
            | MemoryDecisionRequest::ListRuns { .. }
            | MemoryDecisionRequest::ListCalibration { .. }
            | MemoryDecisionRequest::GetCalibration { .. }
            | MemoryDecisionRequest::GetPolicy
            | MemoryDecisionRequest::GetRuntimePolicy
    )
}

/// Read-only decision use cases run on a reader connection (query_only=ON) with no write
/// transaction; they never wait behind the single writer thread.
pub(crate) fn execute_decision_read(
    conn: &Connection,
    request: MemoryDecisionRequest,
    ctx: &CallCtx,
    runtime: CallRuntime,
    control: &JobControl,
) -> Result<MemoryDecisionResult, DomainErrorInfo> {
    control.checkpoint()?;
    if !is_read_only(&request) {
        return Err(error(DomainErrorCode::Internal, "write decision request reached a read connection"));
    }
    dispatch_decision_read(conn, request, ctx, runtime, control)
}

/// Write decision use cases: one explicit IMMEDIATE transaction per use case.
pub(crate) fn execute_decision(
    conn: &mut Connection,
    request: MemoryDecisionRequest,
    ctx: &CallCtx,
    runtime: CallRuntime,
    control: &JobControl,
) -> Result<MemoryDecisionResult, DomainErrorInfo> {
    control.checkpoint()?;
    if is_read_only(&request) {
        return dispatch_decision_read(conn, request, ctx, runtime, control);
    }
    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate).map_err(|err| db_write(&err))?;
    let result = dispatch_decision_write(&tx, request, ctx, runtime, control)?;
    control.checkpoint()?;
    tx.commit().map_err(|err| db_write(&err))?;
    Ok(result)
}

fn dispatch_decision_read(
    conn: &Connection,
    request: MemoryDecisionRequest,
    ctx: &CallCtx,
    runtime: CallRuntime,
    control: &JobControl,
) -> Result<MemoryDecisionResult, DomainErrorInfo> {
    match request {
        MemoryDecisionRequest::GetRun { id } => {
            let run = load_run(conn, id.trim())?.filter(|run| actor_can_read(conn, &ctx.actor, &run.scope)).ok_or_else(|| error(DomainErrorCode::MemoryNotFound, "decision run not found"))?;
            Ok(MemoryDecisionResult { run: Some(run), ..MemoryDecisionResult::ok() })
        }
        MemoryDecisionRequest::ListRuns { filter } => list_runs(conn, &filter, ctx),
        MemoryDecisionRequest::ListCalibration { filter } => {
            let states = filter_visible_states(conn, load_calibration_states(conn, &filter)?, ctx);
            Ok(MemoryDecisionResult { calibration: Some(states), ..MemoryDecisionResult::ok() })
        }
        MemoryDecisionRequest::GetCalibration { filter } => {
            let policy = load_policy(conn)?;
            let states = filter_visible_states(conn, load_calibration_states(conn, &filter)?, ctx);
            let state = pick_calibration_state(states, &filter, &policy);
            Ok(MemoryDecisionResult { calibration_state: state, ..MemoryDecisionResult::ok() })
        }
        MemoryDecisionRequest::GetPolicy => {
            let policy = load_policy(conn)?;
            Ok(MemoryDecisionResult { policy: Some(policy), ..MemoryDecisionResult::ok() })
        }
        MemoryDecisionRequest::GetRuntimePolicy => {
            let policy = load_runtime_policy(conn)?;
            Ok(MemoryDecisionResult { runtime_policy: Some(policy), ..MemoryDecisionResult::ok() })
        }
        _ => {
            let _ = (runtime, control);
            Err(error(DomainErrorCode::Internal, "write decision request reached a read connection"))
        }
    }
}

fn dispatch_decision_write(
    conn: &Connection,
    request: MemoryDecisionRequest,
    ctx: &CallCtx,
    runtime: CallRuntime,
    control: &JobControl,
) -> Result<MemoryDecisionResult, DomainErrorInfo> {
    match request {
        MemoryDecisionRequest::Judge { input } => {
            let prepared = prepare_decision_input(conn, &input, ctx)?;
            let now = timeutil::format_iso(runtime.clock_now()?);
            let mut ids = runtime.ids();
            let run_id = ids.next()?;
            let policy = load_policy(conn)?;
            let result = failure_result(conn, &prepared, run_id, &now, "decision-provider-unavailable", DecisionRunOutcome::Skipped, None, &policy)?;
            Ok(MemoryDecisionResult { result: Some(result), ..MemoryDecisionResult::ok() })
        }
        MemoryDecisionRequest::RecordOutcome { input } => record_outcome(conn, &input, ctx, runtime, control),
        MemoryDecisionRequest::RebuildCalibration => {
            let policy = load_policy(conn)?;
            let now = timeutil::format_iso(runtime.clock_now()?);
            let states = calibration::rebuild_calibration(conn, &policy, &now)?;
            Ok(MemoryDecisionResult { calibration: Some(filter_visible_states(conn, states, ctx)), ..MemoryDecisionResult::ok() })
        }
        MemoryDecisionRequest::SetRuntimePolicy { policy } => {
            // Runtime gating policy is host/owner-console configuration only; an ordinary caller
            // (or agent) must not disable gates, raise budgets or allow external inference.
            if !ctx.actor.roles.iter().any(|role| role == "owner-console") {
                return Err(forbidden("decision runtime policy is owner-console only"));
            }
            let now = timeutil::format_iso(runtime.clock_now()?);
            store_runtime_policy(conn, &policy, &now)?;
            Ok(MemoryDecisionResult { runtime_policy: Some(policy), ..MemoryDecisionResult::ok() })
        }
        MemoryDecisionRequest::SetPolicy { policy } => {
            let now = timeutil::format_iso(runtime.clock_now()?);
            store_policy(conn, &policy, &now)?;
            let states = calibration::rebuild_calibration(conn, &policy, &now)?;
            Ok(MemoryDecisionResult { policy: Some(policy), calibration: Some(filter_visible_states(conn, states, ctx)), ..MemoryDecisionResult::ok() })
        }
        _ => Err(error(DomainErrorCode::Internal, "read decision request reached the write dispatcher")),
    }
}
