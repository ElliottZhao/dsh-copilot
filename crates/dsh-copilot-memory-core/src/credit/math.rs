//! Pure recall attribution qualification, credit allocation and Dirichlet posterior math.
use crate::error::invalid;
use dsh_copilot_contracts::error::DomainErrorInfo;
use dsh_copilot_contracts::memory_credit::*;
use std::collections::{BTreeMap, BTreeSet};

#[derive(Debug, Clone)]
pub(crate) struct VerificationNormalized {
    pub passed: bool,
    pub independent: bool,
    pub source: RecallVerificationSource,
    pub r#ref: Option<String>,
}

#[derive(Debug, Clone)]
pub(crate) struct AttributionClassification {
    pub effect_label: RecallEffectLabel,
    pub effect_evidence: RecallEffectEvidenceLevel,
    pub cause: Option<RecallCause>,
    pub memory_defect: bool,
    pub usage_issue: bool,
    pub credit_eligible: bool,
    pub high_confidence: bool,
    pub confidence: f64,
    pub weak_update: bool,
    pub soft_signal: Option<RecallEffectLabel>,
    pub rationale: String,
}

fn finite(value: Option<f64>) -> Option<f64> {
    value.filter(|value| value.is_finite())
}

fn clamp_probability(value: f64) -> f64 {
    value.clamp(0.0, 1.0)
}

pub(crate) fn normalize_ci(input: Option<&RecallCredibleIntervalInput>) -> Result<Option<RecallCredibleInterval>, DomainErrorInfo> {
    match input {
        None => Ok(None),
        Some(value) => {
            let (low, high, _level) = value.bounds();
            if !low.is_finite() || !high.is_finite() || low > high {
                return Err(invalid("invalid credible interval"));
            }
            Ok(Some(RecallCredibleInterval { low, high }))
        }
    }
}

pub(crate) fn estimand_interpretation(estimand: RecallEstimand) -> &'static str {
    match estimand {
        RecallEstimand::Matched => "τ_matched: equal-length placeholder or matched irrelevant control",
        RecallEstimand::Use => "τ_use: requires manipulable use or IV/LATE with exclusion restriction; never identified by with/without alone",
        RecallEstimand::Inclusion => "τ_inclusion: with/without card inclusion (not do(use))",
    }
}

fn is_causal_design(design: RecallEffectDesign) -> bool {
    matches!(design, RecallEffectDesign::Randomized | RecallEffectDesign::PairedAblation | RecallEffectDesign::Counterfactual | RecallEffectDesign::Interventional)
}

pub(crate) fn qualify_effect(
    input: Option<&RecallEffectInput>,
    execution_context: RecallExecutionContext,
    counterfactual_qualified: Option<bool>,
) -> Result<RecallEffectEvidence, DomainErrorInfo> {
    let empty = RecallEffectInput::default();
    let raw = input.unwrap_or(&empty);
    let estimand = raw.estimand.unwrap_or(RecallEstimand::Inclusion);
    let ci = normalize_ci(raw.ci.as_ref())?;
    let delta = finite(raw.delta);
    let mde = finite(raw.mde);
    let power = finite(raw.power);
    let n = finite(raw.n);
    let estimate = finite(raw.estimate);
    let replay_ok = raw.replay_ok;
    let reset_ok = raw.reset_ok;
    let replay_failures = finite(raw.replay_failures);
    let usage_coverage = finite(raw.usage_coverage);
    let noncompliance = finite(raw.noncompliance);
    let instrument = raw.instrument.as_deref().map(str::trim).filter(|value| !value.is_empty()).map(str::to_string);
    let exclusion_restriction = raw.exclusion_restriction;
    let randomized = raw.randomized;
    let itt = raw.itt.unwrap_or(true);
    let has_stats = ci.is_some() || estimate.is_some() || delta.is_some() || mde.is_some() || power.is_some() || n.is_some();
    let design = raw.design.unwrap_or(if has_stats { RecallEffectDesign::Evidential } else { RecallEffectDesign::None });
    let causal_design = is_causal_design(design);
    let has_iv_late = instrument.is_some() && exclusion_restriction == Some(true);
    let mut causal = false;
    if causal_design {
        if execution_context == RecallExecutionContext::Offline {
            if matches!(design, RecallEffectDesign::Randomized | RecallEffectDesign::Interventional) {
                if randomized == Some(false) || raw.identified == Some(false) {
                    causal = false;
                } else if estimand == RecallEstimand::Use && !has_iv_late {
                    causal = false;
                } else if !itt && !has_iv_late {
                    causal = false;
                } else if noncompliance.is_some_and(|value| value > 0.0) && !itt && !has_iv_late {
                    causal = false;
                } else {
                    causal = true;
                }
            } else if raw.identified == Some(false) {
                causal = false;
            } else if reset_ok != Some(true) || replay_ok != Some(true) || replay_failures.unwrap_or(0.0) > 0.0 {
                causal = false;
            } else if counterfactual_qualified == Some(false) {
                causal = false;
            } else if estimand == RecallEstimand::Use && !has_iv_late {
                causal = false;
            } else if !itt && !has_iv_late {
                causal = false;
            } else {
                causal = true;
            }
        }
    }
    let method = if causal {
        if has_iv_late && (!itt || estimand == RecallEstimand::Use) {
            "IV/LATE".to_string()
        } else if matches!(design, RecallEffectDesign::PairedAblation | RecallEffectDesign::Counterfactual) {
            "paired-ablation-ITT".to_string()
        } else {
            "randomized-ITT".to_string()
        }
    } else if let Some(method) = raw.method.as_deref().map(str::trim).filter(|value| !value.is_empty()) {
        method.to_string()
    } else if causal_design {
        "observational".to_string()
    } else {
        serde_json::to_value(design).ok().and_then(|value| value.as_str().map(str::to_string)).unwrap_or_else(|| "none".to_string())
    };
    Ok(RecallEffectEvidence {
        estimand,
        design,
        estimate,
        ci,
        delta,
        mde,
        power,
        n,
        replay_ok,
        reset_ok,
        replay_failures,
        usage_coverage,
        itt: Some(itt),
        noncompliance,
        instrument,
        exclusion_restriction,
        randomized,
        identified: causal,
        causal,
        method,
        target_interpretation: estimand_interpretation(estimand).to_string(),
    })
}

pub(crate) fn normalize_verification(input: Option<&RecallVerificationInput>) -> Result<Option<VerificationNormalized>, DomainErrorInfo> {
    let Some(input) = input else { return Ok(None); };
    let source = input.source.unwrap_or(RecallVerificationSource::HardVerification);
    Ok(Some(VerificationNormalized {
        passed: input.passed,
        independent: input.independent == Some(true),
        source,
        r#ref: input.r#ref.as_deref().map(str::trim).filter(|value| !value.is_empty()).map(str::to_string),
    }))
}

fn is_defect_cause(cause: RecallCause) -> bool {
    matches!(cause, RecallCause::False | RecallCause::Outdated | RecallCause::Overgeneralized)
}
fn is_usage_cause(cause: RecallCause) -> bool {
    matches!(cause, RecallCause::Misapplied | RecallCause::ModelError | RecallCause::Environment)
}

fn equivalence_passed(effect: &RecallEffectEvidence, use_observed: bool) -> bool {
    if !use_observed {
        return false;
    }
    let (Some(ci), Some(delta)) = (effect.ci.as_ref(), effect.delta) else { return false; };
    if delta <= 0.0 || ci.low < -delta || ci.high > delta {
        return false;
    }
    if effect.power.is_none_or(|power| power < 0.8) {
        return false;
    }
    if effect.n.is_none_or(|n| n <= 0.0) {
        return false;
    }
    if effect.mde.is_some_and(|mde| mde > delta) {
        return false;
    }
    true
}

fn soft_hint(use_evidence: RecallUseEvidence, content_truth: RecallContentTruth, verification: Option<&VerificationNormalized>, effect: &RecallEffectEvidence, observed_use: bool) -> RecallEffectLabel {
    let hard_use = matches!(use_evidence, RecallUseEvidence::Applied | RecallUseEvidence::Cited);
    if let Some(verification) = verification {
        if hard_use {
            if verification.passed && content_truth == RecallContentTruth::VerifiedTrue {
                return RecallEffectLabel::Supported;
            }
            if !verification.passed && content_truth == RecallContentTruth::VerifiedFalse {
                return RecallEffectLabel::Misled;
            }
        }
    }
    if equivalence_passed(effect, observed_use) {
        RecallEffectLabel::Neutral
    } else {
        RecallEffectLabel::Unknown
    }
}

pub(crate) fn classify_attribution(
    use_evidence: RecallUseEvidence,
    content_truth: RecallContentTruth,
    verification: Option<&VerificationNormalized>,
    effect: &RecallEffectEvidence,
    cause: Option<RecallCause>,
    soft: bool,
) -> AttributionClassification {
    let observed_use = use_evidence != RecallUseEvidence::NoneObserved;
    let hard_use = matches!(use_evidence, RecallUseEvidence::Applied | RecallUseEvidence::Cited);
    let make = |effect_label: RecallEffectLabel, effect_evidence: RecallEffectEvidenceLevel, confidence: f64, high_confidence: bool, rationale: &str, weak_update: bool, soft_signal: Option<RecallEffectLabel>| -> AttributionClassification {
        let resolved_cause = if effect_label == RecallEffectLabel::Misled {
            cause.or(if content_truth == RecallContentTruth::VerifiedFalse { Some(RecallCause::False) } else { None })
        } else {
            cause
        };
        let memory_defect = effect_label == RecallEffectLabel::Misled && resolved_cause.is_some_and(is_defect_cause);
        let usage_issue = resolved_cause.is_some_and(is_usage_cause);
        let evidential_strong = matches!(effect_evidence, RecallEffectEvidenceLevel::Evidential | RecallEffectEvidenceLevel::Interventional);
        let credit_eligible = !weak_update && evidential_strong && (effect_label == RecallEffectLabel::Supported || (effect_label == RecallEffectLabel::Misled && memory_defect && high_confidence));
        AttributionClassification {
            effect_label,
            effect_evidence,
            cause: resolved_cause,
            memory_defect,
            usage_issue,
            credit_eligible,
            high_confidence,
            confidence: clamp_probability(confidence),
            weak_update,
            soft_signal,
            rationale: rationale.to_string(),
        }
    };
    if soft {
        let hint = soft_hint(use_evidence, content_truth, verification, effect, observed_use);
        return make(RecallEffectLabel::Unknown, RecallEffectEvidenceLevel::None, 0.4, false, "soft/judge-only evidence is a provisional weak update; never hard support, promotion or veto", true, Some(hint));
    }
    let causal_design = is_causal_design(effect.design);
    if effect.causal {
        if let Some(ci) = effect.ci.as_ref() {
            let threshold = effect.delta.filter(|value| *value >= 0.0).unwrap_or(0.0);
            if ci.low > threshold {
                return make(RecallEffectLabel::Supported, RecallEffectEvidenceLevel::Interventional, 0.95, true, "qualified offline causal estimate: CI lower above +delta", false, None);
            }
            if ci.high < -threshold {
                return make(RecallEffectLabel::Misled, RecallEffectEvidenceLevel::Interventional, 0.95, true, "qualified offline causal estimate: CI upper below -delta", false, None);
            }
            if equivalence_passed(effect, observed_use) {
                return make(RecallEffectLabel::Neutral, RecallEffectEvidenceLevel::Interventional, 0.95, true, "qualified equivalence test inside +/-delta", false, None);
            }
            return make(RecallEffectLabel::Unknown, RecallEffectEvidenceLevel::Interventional, 0.7, false, "interventional design with CI crossing or equivalence not established", false, None);
        }
    }
    if causal_design {
        let hard_chain = verification.is_some_and(|value| value.source == RecallVerificationSource::HardVerification && value.independent) && hard_use;
        if hard_chain && content_truth == RecallContentTruth::VerifiedTrue && verification.is_some_and(|value| value.passed) {
            return make(RecallEffectLabel::Supported, RecallEffectEvidenceLevel::Evidential, 0.9, true, "independent hard verification supports applied/cited content (not causal)", false, None);
        }
        if hard_chain && content_truth == RecallContentTruth::VerifiedFalse && verification.is_some_and(|value| !value.passed) {
            return make(RecallEffectLabel::Misled, RecallEffectEvidenceLevel::Evidential, 0.9, true, "independent hard verification refutes applied/cited content (not causal)", false, None);
        }
        return make(RecallEffectLabel::Unknown, RecallEffectEvidenceLevel::Associational, 0.6, false, "causal design not qualified (online, reset/replay, identification, IV or counterfactual constraint)", false, None);
    }
    if effect.design == RecallEffectDesign::Observational {
        return make(RecallEffectLabel::Unknown, RecallEffectEvidenceLevel::Associational, 0.6, false, "observational association is associational only and never a supported/misled/neutral label", false, None);
    }
    let independent_hard = verification.is_some_and(|value| value.source == RecallVerificationSource::HardVerification && value.independent);
    if independent_hard && hard_use {
        if content_truth == RecallContentTruth::VerifiedTrue && verification.is_some_and(|value| value.passed) {
            return make(RecallEffectLabel::Supported, RecallEffectEvidenceLevel::Evidential, 0.9, true, "independent hard verification and applied/cited use support the content", false, None);
        }
        if content_truth == RecallContentTruth::VerifiedFalse && verification.is_some_and(|value| !value.passed) {
            return make(RecallEffectLabel::Misled, RecallEffectEvidenceLevel::Evidential, 0.9, true, "independent hard verification of false content applied/cited caused a negative outcome", false, None);
        }
        return make(RecallEffectLabel::Unknown, RecallEffectEvidenceLevel::Evidential, 0.6, false, "hard verification result does not establish supported/misled for this content truth and use", false, None);
    }
    if let Some(verification) = verification {
        if hard_use {
            if content_truth == RecallContentTruth::VerifiedTrue && verification.passed {
                return make(RecallEffectLabel::Unknown, RecallEffectEvidenceLevel::None, 0.5, false, "single/non-independent verification is not evidential and is only a provisional weak update", false, None);
            }
            if content_truth == RecallContentTruth::VerifiedFalse && !verification.passed {
                return make(RecallEffectLabel::Unknown, RecallEffectEvidenceLevel::None, 0.5, false, "single/non-independent verification is not evidential and is only a provisional weak update", false, None);
            }
        }
    }
    if let Some(ci) = effect.ci.as_ref() {
        if equivalence_passed(effect, observed_use) {
            return make(RecallEffectLabel::Neutral, RecallEffectEvidenceLevel::Evidential, 0.9, false, "adequate equivalence test inside +/-delta informs neutral without credit", false, None);
        }
        let delta = effect.delta.unwrap_or(0.0);
        if effect.delta.is_some_and(|delta| delta > 0.0) && ci.low >= -delta && ci.high <= delta {
            return make(RecallEffectLabel::Unknown, RecallEffectEvidenceLevel::Evidential, 0.6, false, "equivalence test not adequately powered or insufficient sample/MDE", false, None);
        }
    }
    if !observed_use {
        return make(RecallEffectLabel::Unknown, RecallEffectEvidenceLevel::None, 0.5, false, "exposure with no observed use is unknown; costFlag records context cost only and never lowers correctness", false, None);
    }
    make(RecallEffectLabel::Unknown, RecallEffectEvidenceLevel::None, 0.5, false, "insufficient evidence for supported/misled/neutral", false, None)
}

pub(crate) fn compute_use_weight(use_evidence: RecallUseEvidence, self_reported_only: bool) -> f64 {
    let base = match use_evidence {
        RecallUseEvidence::NoneObserved => 0.0,
        RecallUseEvidence::ReadExpanded => 0.2,
        RecallUseEvidence::Cited => 0.5,
        RecallUseEvidence::Applied => 1.0,
    };
    if self_reported_only { base * 0.5 } else { base }
}

fn log_gamma(z: f64) -> f64 {
    let coefficients = [
        676.5203681218851, -1259.1392167224028, 771.32342877765313,
        -176.61502916214059, 12.507343278686905, -0.13857109526572012,
        9.9843695780195716e-6, 1.5056327351493116e-7,
    ];
    if z < 0.5 {
        return (std::f64::consts::PI / (std::f64::consts::PI * z).sin()).ln() - log_gamma(1.0 - z);
    }
    let mut x = 0.99999999999980993;
    let shifted = z - 1.0;
    for (index, coefficient) in coefficients.iter().enumerate() {
        x += coefficient / (shifted + index as f64 + 1.0);
    }
    let t = shifted + coefficients.len() as f64 - 0.5;
    0.5 * (2.0 * std::f64::consts::PI).ln() + (shifted + 0.5) * t.ln() - t + x.ln()
}

fn beta_continued_fraction(x: f64, a: f64, b: f64) -> f64 {
    let tiny = 1e-300;
    let qab = a + b;
    let qap = a + 1.0;
    let qam = a - 1.0;
    let mut c = 1.0;
    let mut d = 1.0 - (qab * x) / qap;
    if d.abs() < tiny { d = tiny; }
    d = 1.0 / d;
    let mut h = d;
    for iteration in 1..=400 {
        let m2 = 2.0 * iteration as f64;
        let mut aa = (iteration as f64 * (b - iteration as f64) * x) / ((qam + m2) * (a + m2));
        d = 1.0 + aa * d;
        if d.abs() < tiny { d = tiny; }
        c = 1.0 + aa / c;
        if c.abs() < tiny { c = tiny; }
        d = 1.0 / d;
        h *= d * c;
        aa = (-(a + iteration as f64) * (qab + iteration as f64) * x) / ((a + m2) * (qap + m2));
        d = 1.0 + aa * d;
        if d.abs() < tiny { d = tiny; }
        c = 1.0 + aa / c;
        if c.abs() < tiny { c = tiny; }
        d = 1.0 / d;
        let delta = d * c;
        h *= delta;
        if (delta - 1.0).abs() < 3e-14 {
            break;
        }
    }
    h
}

fn regularized_incomplete_beta(x: f64, a: f64, b: f64) -> f64 {
    if x <= 0.0 { return 0.0; }
    if x >= 1.0 { return 1.0; }
    let front = ((log_gamma(a + b) - log_gamma(a) - log_gamma(b)) + a * x.ln() + b * (1.0 - x).ln()).exp();
    if x < (a + 1.0) / (a + b + 2.0) {
        front * beta_continued_fraction(x, a, b) / a
    } else {
        1.0 - front * beta_continued_fraction(1.0 - x, b, a) / b
    }
}

pub(crate) fn beta_quantile(p: f64, a: f64, b: f64) -> f64 {
    if !(p > 0.0 && p < 1.0) {
        return if p <= 0.0 { 0.0 } else { 1.0 };
    }
    let mut low = 0.0;
    let mut high = 1.0;
    for _ in 0..120 {
        let mid = (low + high) / 2.0;
        if regularized_incomplete_beta(mid, a, b) < p {
            low = mid;
        } else {
            high = mid;
        }
    }
    (low + high) / 2.0
}

fn add_count(counts: &mut MemoryTrialCounts, classification: PosteriorClassification) {
    match classification {
        PosteriorClassification::Supported => counts.supported += 1,
        PosteriorClassification::MisledMemoryDefect => counts.misled_memory_defect += 1,
        PosteriorClassification::Neutral => counts.neutral += 1,
        PosteriorClassification::Unknown => counts.unknown += 1,
    }
}

fn classify_hard_trial(items: &[&RecallAttribution]) -> PosteriorClassification {
    if items.iter().any(|item| item.effect_label == RecallEffectLabel::Supported) {
        return PosteriorClassification::Supported;
    }
    if items.iter().any(|item| item.effect_label == RecallEffectLabel::Misled && item.memory_defect) {
        return PosteriorClassification::MisledMemoryDefect;
    }
    if items.iter().any(|item| item.effect_label == RecallEffectLabel::Neutral) {
        return PosteriorClassification::Neutral;
    }
    PosteriorClassification::Unknown
}

fn classify_weak_trial(items: &[&RecallAttribution]) -> PosteriorClassification {
    let has = |label: RecallEffectLabel| items.iter().any(|item| item.soft_signal == Some(label));
    if has(RecallEffectLabel::Supported) {
        PosteriorClassification::Supported
    } else if has(RecallEffectLabel::Misled) {
        PosteriorClassification::MisledMemoryDefect
    } else if has(RecallEffectLabel::Neutral) {
        PosteriorClassification::Neutral
    } else {
        PosteriorClassification::Unknown
    }
}

fn group_trials<'a>(attributions: &[&'a RecallAttribution]) -> Vec<(Option<String>, String, f64, Vec<&'a RecallAttribution>)> {
    let mut parent: Vec<usize> = (0..attributions.len()).collect();
    fn find(parent: &mut [usize], index: usize) -> usize {
        let mut root = index;
        while parent[root] != root {
            root = parent[root];
        }
        let mut cursor = index;
        while parent[cursor] != cursor {
            let next = parent[cursor];
            parent[cursor] = root;
            cursor = next;
        }
        root
    }
    fn union(parent: &mut [usize], left: usize, right: usize) {
        let a = find(parent, left);
        let b = find(parent, right);
        if a != b {
            parent[b] = a;
        }
    }
    let mut by_task: BTreeMap<String, usize> = BTreeMap::new();
    let mut by_independence: BTreeMap<String, usize> = BTreeMap::new();
    for (index, attribution) in attributions.iter().enumerate() {
        if let Some(task_id) = &attribution.task_id {
            match by_task.get(task_id) {
                Some(existing) => union(&mut parent, *existing, index),
                None => { by_task.insert(task_id.clone(), index); }
            }
        }
        match by_independence.get(&attribution.independence_key) {
            Some(existing) => union(&mut parent, *existing, index),
            None => { by_independence.insert(attribution.independence_key.clone(), index); }
        }
    }
    let mut groups: BTreeMap<usize, Vec<&RecallAttribution>> = BTreeMap::new();
    for (index, attribution) in attributions.iter().enumerate() {
        let root = find(&mut parent, index);
        groups.entry(root).or_default().push(*attribution);
    }
    groups.into_values().map(|items| {
        let task_id = items.iter().find_map(|item| item.task_id.clone());
        let independence_key = items[0].independence_key.clone();
        let discount = items.iter().map(|item| item.independence).fold(f64::INFINITY, f64::min);
        (task_id, independence_key, discount, items)
    }).collect()
}

fn validate_option(value: Option<f64>, fallback: f64, name: &str, min: f64, max: f64) -> Result<f64, DomainErrorInfo> {
    match value {
        None => Ok(fallback),
        Some(value) if value.is_finite() && value >= min && value <= max => Ok(value),
        Some(_) => Err(invalid(&format!("{name} is out of range"))),
    }
}

pub(crate) fn compute_memory_value_posterior(
    memory_version_id: &str,
    attributions: &[RecallAttribution],
    options: &MemoryValuePosteriorOptions,
) -> Result<MemoryValuePosterior, DomainErrorInfo> {
    let include_offline = options.include_offline == Some(true);
    let min_trials = validate_option(options.min_independent_trials_for_promotion, DEFAULT_MIN_INDEPENDENT_TRIALS, "minIndependentTrialsForPromotion", 1.0, 1000.0)?;
    let promotion_confidence = validate_option(options.promotion_confidence_threshold, DEFAULT_PROMOTION_CONFIDENCE_THRESHOLD, "promotionConfidenceThreshold", 0.0, 1.0)?;
    let degradation_bound = validate_option(options.degradation_misled_lower_bound, DEFAULT_DEGRADATION_MISLED_LOWER_BOUND, "degradationMisledLowerBound", 0.0, 1.0)?;
    let lower_quantile = validate_option(options.lower_quantile, DEFAULT_POSTERIOR_LOWER_QUANTILE, "lowerQuantile", 0.000001, 0.499999)?;
    let in_context: Vec<&RecallAttribution> = attributions.iter().filter(|attribution| attribution.version_id == memory_version_id && (include_offline || attribution.execution_context == RecallExecutionContext::Online)).collect();
    let relevant: Vec<&RecallAttribution> = in_context.into_iter().filter(|attribution| !(
        !attribution.weak_update && attribution.cost_flag.cost_flag && attribution.effect_label == RecallEffectLabel::Unknown
            && attribution.effect_evidence == RecallEffectEvidenceLevel::None && attribution.verification_refs.is_empty()
    )).collect();
    let hard: Vec<&RecallAttribution> = relevant.iter().copied().filter(|attribution| !attribution.weak_update).collect();
    let weak: Vec<&RecallAttribution> = relevant.iter().copied().filter(|attribution| attribution.weak_update).collect();
    let hard_groups = group_trials(&hard);
    let weak_groups = group_trials(&weak);
    let mut counts = MemoryTrialCounts::default();
    let mut weak_counts = MemoryTrialCounts::default();
    let mut trials_detail = Vec::new();
    for (task_id, independence_key, discount, items) in &hard_groups {
        let classification = classify_hard_trial(items);
        add_count(&mut counts, classification);
        trials_detail.push(MemoryTrialDetail {
            key: format!("{memory_version_id}|{independence_key}|{}", task_id.clone().unwrap_or_else(|| "no-task".to_string())),
            task_id: task_id.clone(),
            memory_version_id: memory_version_id.to_string(),
            independence_key: independence_key.clone(),
            discount: *discount,
            classification,
            attribution_ids: items.iter().map(|item| item.id.clone()).collect(),
            shared_credit: false,
            weak: false,
        });
    }
    for (task_id, independence_key, discount, items) in &weak_groups {
        let classification = classify_weak_trial(items);
        add_count(&mut weak_counts, classification);
        trials_detail.push(MemoryTrialDetail {
            key: format!("weak|{memory_version_id}|{independence_key}|{}", task_id.clone().unwrap_or_else(|| "no-task".to_string())),
            task_id: task_id.clone(),
            memory_version_id: memory_version_id.to_string(),
            independence_key: independence_key.clone(),
            discount: *discount,
            classification,
            attribution_ids: items.iter().map(|item| item.id.clone()).collect(),
            shared_credit: false,
            weak: true,
        });
    }
    let alpha = [
        1.0 + counts.supported as f64,
        1.0 + counts.misled_memory_defect as f64,
        1.0 + counts.neutral as f64,
        1.0 + counts.unknown as f64,
    ];
    let total = alpha.iter().sum::<f64>();
    let memory_value = alpha[0] / total;
    let confidence = beta_quantile(lower_quantile, alpha[0], total - alpha[0]);
    let misled_mean = alpha[1] / total;
    let misled_lower_bound = beta_quantile(lower_quantile, alpha[1], total - alpha[1]);
    let sum_d: f64 = hard_groups.iter().map(|(_, _, discount, _)| *discount).sum();
    let sum_d2: f64 = hard_groups.iter().map(|(_, _, discount, _)| discount * discount).sum();
    let n_eff = if sum_d2 > 0.0 { sum_d * sum_d / sum_d2 } else { 0.0 };
    let trials = hard_groups.len() as u32;
    let weak_trials = weak_groups.len() as u32;
    let promotion_eligible = trials > 0 && n_eff >= min_trials && confidence >= promotion_confidence;
    let degradation_eligible = misled_lower_bound >= degradation_bound;
    Ok(MemoryValuePosterior {
        memory_version_id: memory_version_id.to_string(),
        counts,
        weak_counts,
        posterior_alpha: alpha,
        memory_value,
        confidence,
        misled_mean,
        misled_lower_bound,
        trials,
        weak_trials,
        n_eff,
        prior_only: trials == 0,
        include_offline,
        thresholds: MemoryValuePosteriorThresholds {
            min_independent_trials_for_promotion: min_trials,
            promotion_confidence_threshold: promotion_confidence,
            degradation_misled_lower_bound: degradation_bound,
            lower_quantile,
        },
        promotion_eligible,
        degradation_eligible,
        established_eligible: promotion_eligible,
        weak_update_only: trials == 0 && weak_trials > 0,
        trials_detail,
        method: "dirichlet-4class".to_string(),
        policy_version: RECALL_CREDIT_POLICY_VERSION.to_string(),
    })
}

#[derive(Debug, Clone)]
pub(crate) struct CreditAllocationEntry {
    pub attribution: RecallAttribution,
    pub signal: MemoryCreditSignal,
    pub weight: f64,
    pub share: f64,
    pub independence: f64,
    pub credit: f64,
    pub method: MemoryCreditMethod,
    pub shared_credit: bool,
    pub confidence_reduction: f64,
    pub rationale: String,
}

#[derive(Debug, Clone)]
pub(crate) struct CreditAllocationResult {
    pub y: i32,
    pub method: String,
    pub entries: Vec<CreditAllocationEntry>,
    pub skipped: Vec<MemoryCreditSkipped>,
}

fn skipped_entry(attribution: &RecallAttribution, reason: &str) -> MemoryCreditSkipped {
    MemoryCreditSkipped {
        logical_id: Some(attribution.logical_id.clone()),
        memory_version_id: Some(attribution.version_id.clone()),
        reason: reason.to_string(),
    }
}

fn clip_credit(value: f64) -> f64 {
    value.clamp(-1.0, 1.0)
}

pub(crate) fn allocate_memory_credit(
    y: i32,
    attributions: &[RecallAttribution],
    preregistered_coalition: bool,
    shared_coalition_shares: Option<&BTreeMap<String, f64>>,
) -> CreditAllocationResult {
    if y == 0 {
        return CreditAllocationResult { y: 0, method: "none".to_string(), entries: Vec::new(), skipped: Vec::new() };
    }
    let mut skipped = Vec::new();
    let mut eligible = Vec::new();
    for attribution in attributions {
        if attribution.weak_update {
            skipped.push(skipped_entry(attribution, "weak-update-never-credit"));
            continue;
        }
        let matches_signal = if y == 1 {
            attribution.effect_label == RecallEffectLabel::Supported
        } else {
            attribution.effect_label == RecallEffectLabel::Misled && attribution.memory_defect && attribution.high_confidence
        };
        let strong = matches!(attribution.effect_evidence, RecallEffectEvidenceLevel::Evidential | RecallEffectEvidenceLevel::Interventional);
        if matches_signal && strong && attribution.credit_eligible {
            eligible.push(attribution.clone());
        } else {
            skipped.push(skipped_entry(attribution, if matches_signal { "not-credit-eligible" } else { "not-credited-signal" }));
        }
    }
    let mut unique: Vec<RecallAttribution> = Vec::new();
    let mut seen_keys: BTreeSet<String> = BTreeSet::new();
    for attribution in eligible {
        let key = format!("{}|{}", attribution.version_id, attribution.independence_key);
        if !seen_keys.insert(key) {
            skipped.push(skipped_entry(&attribution, "duplicate-independence-key"));
            continue;
        }
        unique.push(attribution);
    }
    let signal = if y == 1 { MemoryCreditSignal::Supported } else { MemoryCreditSignal::MisledMemoryDefect };
    let interventional: Vec<RecallAttribution> = unique.iter().filter(|attribution| attribution.effect_evidence == RecallEffectEvidenceLevel::Interventional && attribution.effect.causal && attribution.effect.identified).cloned().collect();
    if !interventional.is_empty() {
        let mut by_version: BTreeMap<String, RecallAttribution> = BTreeMap::new();
        for attribution in &unique {
            if !interventional.iter().any(|entry| entry.id == attribution.id) {
                skipped.push(skipped_entry(attribution, "interventional-targeting-priority"));
                continue;
            }
            if by_version.contains_key(&attribution.version_id) {
                skipped.push(skipped_entry(attribution, "duplicate-target-version"));
                continue;
            }
            by_version.insert(attribution.version_id.clone(), attribution.clone());
        }
        let targets: Vec<(String, RecallAttribution)> = by_version.into_iter().collect();
        let mut shares: BTreeMap<String, f64> = BTreeMap::new();
        let mut shared_credit = false;
        if targets.len() == 1 {
            shares.insert(targets[0].0.clone(), 1.0);
        } else {
            let mut used_preregistered = false;
            if preregistered_coalition {
                if let Some(raw_shares) = shared_coalition_shares {
                    let mut total = 0.0;
                    let mut valid = true;
                    for (version_id, _) in &targets {
                        match raw_shares.get(version_id) {
                            Some(value) if value.is_finite() && *value >= 0.0 => total += *value,
                            _ => { valid = false; break; }
                        }
                    }
                    if valid && total > 0.0 {
                        used_preregistered = true;
                        shared_credit = (total - 1.0).abs() > 1e-9;
                        for (version_id, _) in &targets {
                            shares.insert(version_id.clone(), raw_shares[version_id] / total);
                        }
                    }
                }
            }
            if !used_preregistered {
                shared_credit = true;
                for (version_id, _) in &targets {
                    shares.insert(version_id.clone(), 1.0 / targets.len() as f64);
                }
            }
        }
        let method = if targets.len() == 1 { MemoryCreditMethod::InterventionalTarget } else { MemoryCreditMethod::InterventionalCoalition };
        let entries = targets.into_iter().map(|(version_id, attribution)| {
            let share = *shares.get(&version_id).unwrap_or(&0.0);
            let credit = clip_credit(y as f64 * share * attribution.independence);
            CreditAllocationEntry {
                independence: attribution.independence,
                attribution,
                signal,
                weight: 1.0,
                share,
                credit,
                method,
                shared_credit,
                confidence_reduction: if shared_credit { 0.8 } else { 1.0 },
                rationale: if shared_credit {
                    "qualified interventional target; unregistered coalition uses equal share and shared-credit confidence reduction".to_string()
                } else {
                    "qualified interventional target shared only inside the targeting set (no use-anchor bonus)".to_string()
                },
            }
        }).collect();
        return CreditAllocationResult { y, method: serde_json::to_value(method).ok().and_then(|value| value.as_str().map(str::to_string)).unwrap_or_default(), entries, skipped };
    }
    let mut use_anchors: Vec<(RecallAttribution, f64)> = Vec::new();
    for attribution in &unique {
        if !attribution.r#use.observed_use {
            skipped.push(skipped_entry(attribution, "no-use-anchor"));
            continue;
        }
        let weight = compute_use_weight(attribution.r#use.use_evidence, attribution.r#use.self_reported_only);
        if weight <= 0.0 {
            skipped.push(skipped_entry(attribution, "no-use-anchor"));
            continue;
        }
        use_anchors.push((attribution.clone(), weight));
    }
    if use_anchors.is_empty() {
        return CreditAllocationResult { y, method: "none".to_string(), entries: Vec::new(), skipped };
    }
    let mut by_version: BTreeMap<String, (RecallAttribution, f64)> = BTreeMap::new();
    for candidate in use_anchors {
        match by_version.get(&candidate.0.version_id) {
            None => { by_version.insert(candidate.0.version_id.clone(), candidate); }
            Some(existing) => {
                skipped.push(skipped_entry(&candidate.0, "duplicate-target-version"));
                if candidate.1 > existing.1 {
                    by_version.insert(candidate.0.version_id.clone(), candidate);
                }
            }
        }
    }
    let anchors: Vec<(RecallAttribution, f64)> = by_version.into_values().collect();
    let total_weight: f64 = anchors.iter().map(|(_, weight)| *weight).sum();
    let entries = anchors.into_iter().map(|(attribution, weight)| {
        let share = weight / total_weight;
        let credit = clip_credit(y as f64 * share * attribution.independence);
        CreditAllocationEntry {
            attribution,
            signal,
            weight,
            share,
            independence: 0.0,
            credit,
            method: MemoryCreditMethod::UseAnchors,
            shared_credit: false,
            confidence_reduction: 1.0,
            rationale: format!("use-anchor share proportional to u(m)={weight} with independence; credit=y*share*independence clipped to [-1,1]"),
        }
    }).map(|mut entry| {
        entry.independence = entry.attribution.independence;
        entry
    }).collect();
    CreditAllocationResult { y, method: "use-anchors".to_string(), entries, skipped }
}
