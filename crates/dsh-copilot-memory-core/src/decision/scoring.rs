//! Pure decision scoring, deterministic calibrators and reliability diagnostics.
use dsh_copilot_contracts::memory_decision::*;
use serde_json::Value;
use std::collections::BTreeMap;

const HISTOGRAM_BINS: usize = 10;
const HISTOGRAM_PRIOR: f64 = 2.0;

#[derive(Debug, Clone)]
pub(crate) struct ScoringSample {
    pub run_id: String,
    pub task_id: Option<String>,
    pub cluster_key: Option<String>,
    pub independence_key: String,
    pub independence_weight: f64,
    pub prediction: DecisionPrediction,
    pub observed: Value,
    pub criteria: Vec<String>,
    pub scale: DecisionScoreScale,
    pub question_type: DecisionQuestionType,
}

#[derive(Debug, Clone)]
pub(crate) struct CalibratorSample {
    pub prediction: DecisionPrediction,
    pub observed: Value,
    pub question_type: DecisionQuestionType,
    pub criteria: Vec<String>,
    pub scale: DecisionScoreScale,
}

#[derive(Debug, Clone, Default)]
pub(crate) struct ScoreMetrics {
    pub proper_score: Option<DecisionProperScoreName>,
    pub proper_score_value: Option<f64>,
    pub base_rate: Option<f64>,
    pub brier: Option<f64>,
    pub brier_skill_score: Option<f64>,
    pub log_loss: Option<f64>,
    pub multiclass_brier: Option<f64>,
    pub mae: Option<f64>,
    pub rmse: Option<f64>,
    pub crps: Option<f64>,
    pub ordinal_brier: Option<f64>,
    pub interval_coverage: Option<f64>,
    pub ece: Option<f64>,
    pub reliability_bins: Vec<DecisionReliabilityBin>,
}

#[derive(Debug, Clone)]
pub(crate) enum Calibrator {
    Binary { mapping: [f64; HISTOGRAM_BINS], global_rate: f64 },
    Multiclass { classes: Vec<String>, mappings: BTreeMap<String, [f64; HISTOGRAM_BINS]>, fallback_rates: BTreeMap<String, f64> },
    Affine { slope: f64, intercept: f64, min: Option<f64>, max: Option<f64> },
}

impl Calibrator {
    pub fn estimator(&self) -> &'static str {
        match self {
            Self::Binary { .. } => "binary-histogram-beta2-pav",
            Self::Multiclass { .. } => "multiclass-histogram-beta2-pav",
            Self::Affine { .. } => "affine-least-squares",
        }
    }
    pub fn apply(&self, prediction: &DecisionPrediction) -> DecisionPrediction {
        if prediction.is_abstain() {
            return prediction.clone();
        }
        match self {
            Self::Binary { mapping, global_rate } => {
                let Some(probability) = prediction.probability.filter(|value| value.is_finite()) else { return prediction.clone(); };
                let calibrated = mapping[bin_index(probability)].clamp(0.0, 1.0);
                let _ = global_rate;
                DecisionPrediction { probability: Some(calibrated), confidence: Some(calibrated), ..prediction.clone() }
            }
            Self::Multiclass { classes, mappings, fallback_rates } => {
                if prediction.probabilities.is_none() && prediction.choice.is_none() { return prediction.clone(); }
                let mut calibrated: BTreeMap<String, f64> = BTreeMap::new();
                let mut total = 0.0;
                for label in classes {
                    let raw = prediction
                        .probabilities
                        .as_ref()
                        .map(|values| *values.get(label).unwrap_or(&0.0))
                        .unwrap_or_else(|| if prediction.choice.as_deref() == Some(label) { 1.0 } else { 0.0 });
                    let value = mappings
                        .get(label)
                        .map(|mapping| mapping[bin_index(raw)])
                        .or_else(|| fallback_rates.get(label).copied())
                        .unwrap_or(0.0)
                        .clamp(0.0, 1.0);
                    calibrated.insert(label.clone(), value);
                    total += value;
                }
                if !(total > 0.0) {
                    return prediction.clone();
                }
                for value in calibrated.values_mut() {
                    *value /= total;
                }
                let mut choice = classes.first().cloned().unwrap_or_default();
                let mut best = f64::NEG_INFINITY;
                for label in classes {
                    let value = *calibrated.get(label).unwrap_or(&0.0);
                    if value > best {
                        best = value;
                        choice = label.clone();
                    }
                }
                DecisionPrediction { choice: Some(choice), probabilities: Some(calibrated), confidence: Some(best), ..prediction.clone() }
            }
            Self::Affine { slope, intercept, min, max } => {
                let Some(raw_score) = prediction.score.filter(|value| value.is_finite()) else { return prediction.clone(); };
                let mut score = slope * raw_score + intercept;
                if let Some(min) = min { score = score.max(*min); }
                if let Some(max) = max { score = score.min(*max); }
                let mut distribution = prediction.distribution.clone();
                if let (Some(min), Some(max)) = (min, max) {
                    let levels = ((max - min).round() as i64 + 1).max(1) as usize;
                    let index = (score - min).round().clamp(0.0, (levels - 1) as f64) as usize;
                    distribution = Some((0..levels).map(|position| if position == index { 1.0 } else { 0.0 }).collect());
                }
                DecisionPrediction { score: Some(score), distribution, ..prediction.clone() }
            }
        }
    }
}

fn bin_index(probability: f64) -> usize {
    ((probability.clamp(0.0, 1.0) * HISTOGRAM_BINS as f64).floor() as usize).min(HISTOGRAM_BINS - 1)
}

fn finite(value: Option<f64>) -> Option<f64> {
    value.filter(|value| value.is_finite())
}

fn observed_number(value: &Value) -> Option<f64> {
    match value {
        Value::Number(number) => number.as_f64().filter(|value| value.is_finite()),
        Value::String(text) => text.parse::<f64>().ok().filter(|value| value.is_finite()),
        _ => None,
    }
}

fn observed_binary(value: &Value) -> Option<f64> {
    match value {
        Value::Bool(true) => Some(1.0),
        Value::Bool(false) => Some(0.0),
        Value::Number(number) => match number.as_f64() {
            Some(value) if value == 0.0 => Some(0.0),
            Some(value) if value == 1.0 => Some(1.0),
            _ => None,
        },
        Value::String(text) => match text.as_str() {
            "0" => Some(0.0),
            "1" => Some(1.0),
            _ => None,
        },
        _ => None,
    }
}

fn mean(values: &[f64]) -> Option<f64> {
    if values.is_empty() {
        return None;
    }
    Some(values.iter().sum::<f64>() / values.len() as f64)
}

fn reliability_bins(confidences: &[f64], outcomes: &[f64]) -> (Vec<DecisionReliabilityBin>, Option<f64>) {
    if confidences.is_empty() {
        return (Vec::new(), None);
    }
    let mut bins = Vec::with_capacity(HISTOGRAM_BINS);
    let mut ece = 0.0;
    for index in 0..HISTOGRAM_BINS {
        let mut count = 0u32;
        let mut confidence_sum = 0.0;
        let mut outcome_sum = 0.0;
        for (confidence, outcome) in confidences.iter().zip(outcomes.iter()) {
            if bin_index(*confidence) != index {
                continue;
            }
            count += 1;
            confidence_sum += confidence.clamp(0.0, 1.0);
            outcome_sum += outcome;
        }
        let mean_confidence = if count == 0 { None } else { Some(confidence_sum / count as f64) };
        let observed_rate = if count == 0 { None } else { Some(outcome_sum / count as f64) };
        if let (Some(mean_confidence), Some(observed_rate)) = (mean_confidence, observed_rate) {
            ece += (count as f64 / confidences.len() as f64) * (observed_rate - mean_confidence).abs();
        }
        bins.push(DecisionReliabilityBin {
            low: index as f64 / HISTOGRAM_BINS as f64,
            high: (index + 1) as f64 / HISTOGRAM_BINS as f64,
            count,
            mean_confidence,
            observed_rate,
        });
    }
    (bins, Some(ece))
}

fn binary_metrics(samples: &[ScoringSample]) -> ScoreMetrics {
    let mut pairs: Vec<(f64, f64)> = Vec::new();
    for sample in samples {
        let Some(probability) = finite(sample.prediction.probability) else { continue; };
        let Some(observed) = observed_binary(&sample.observed) else { continue; };
        if !(0.0..=1.0).contains(&probability) {
            continue;
        }
        pairs.push((probability, observed));
    }
    if pairs.is_empty() {
        return ScoreMetrics::default();
    }
    let n = pairs.len() as f64;
    let brier = pairs.iter().map(|(p, y)| (p - y).powi(2)).sum::<f64>() / n;
    let base_rate = pairs.iter().map(|(_, y)| *y).sum::<f64>() / n;
    let base_brier = pairs.iter().map(|(_, y)| (base_rate - y).powi(2)).sum::<f64>() / n;
    let log_loss = pairs
        .iter()
        .map(|(p, y)| -(y * p.clamp(1e-15, 1.0).ln() + (1.0 - y) * (1.0 - p).clamp(1e-15, 1.0).ln()))
        .sum::<f64>()
        / n;
    let (bins, ece) = reliability_bins(
        &pairs.iter().map(|(p, _)| *p).collect::<Vec<_>>(),
        &pairs.iter().map(|(_, y)| *y).collect::<Vec<_>>(),
    );
    ScoreMetrics {
        proper_score: Some(DecisionProperScoreName::Brier),
        proper_score_value: Some(brier),
        base_rate: Some(base_rate),
        brier: Some(brier),
        brier_skill_score: if base_brier > 0.0 { Some(1.0 - brier / base_brier) } else { None },
        log_loss: Some(log_loss),
        ece,
        reliability_bins: bins,
        ..ScoreMetrics::default()
    }
}

fn choice_classes(samples: &[ScoringSample]) -> Vec<String> {
    if let Some(first) = samples.first() {
        if first.criteria.len() >= 2 {
            return first.criteria.clone();
        }
    }
    let mut classes = std::collections::BTreeSet::new();
    for sample in samples {
        if let Some(Value::String(label)) = sample.observed.as_str().map(|text| Value::String(text.to_string())) {
            classes.insert(label);
        }
        if let Some(probabilities) = &sample.prediction.probabilities {
            for label in probabilities.keys() {
                classes.insert(label.clone());
            }
        }
        if let Some(choice) = &sample.prediction.choice {
            classes.insert(choice.clone());
        }
    }
    classes.into_iter().collect()
}

fn choice_vector(sample: &ScoringSample, classes: &[String]) -> Option<Vec<f64>> {
    if let Some(probabilities) = &sample.prediction.probabilities {
        let mut values = Vec::with_capacity(classes.len());
        let mut sum = 0.0;
        for label in classes {
            let value = *probabilities.get(label).unwrap_or(&0.0);
            if !value.is_finite() || value < 0.0 {
                return None;
            }
            values.push(value);
            sum += value;
        }
        if !(sum > 0.0) {
            return None;
        }
        return Some(values.into_iter().map(|value| value / sum).collect());
    }
    let choice = sample.prediction.choice.as_ref()?;
    Some(classes.iter().map(|label| if label == choice { 1.0 } else { 0.0 }).collect())
}

fn multiclass_metrics(samples: &[ScoringSample]) -> ScoreMetrics {
    let classes = choice_classes(samples);
    if classes.is_empty() {
        return ScoreMetrics::default();
    }
    let mut brier = 0.0;
    let mut log_loss = 0.0;
    let mut valid = 0u32;
    let mut counts: BTreeMap<String, u32> = BTreeMap::new();
    let mut confidences: Vec<f64> = Vec::new();
    let mut outcomes: Vec<f64> = Vec::new();
    for sample in samples {
        let Some(observed) = sample.observed.as_str() else { continue; };
        if !classes.iter().any(|label| label == observed) {
            continue;
        }
        let Some(vector) = choice_vector(sample, &classes) else { continue; };
        valid += 1;
        *counts.entry(observed.to_string()).or_insert(0) += 1;
        for (index, label) in classes.iter().enumerate() {
            let expected = if label == observed { 1.0 } else { 0.0 };
            brier += (vector[index] - expected).powi(2);
        }
        let index = classes.iter().position(|label| label == observed).unwrap_or(0);
        log_loss += -vector[index].max(1e-15).ln();
        let mut best_index = 0usize;
        for (index, value) in vector.iter().enumerate() {
            if *value > vector[best_index] {
                best_index = index;
            }
        }
        confidences.push(vector[best_index]);
        outcomes.push(if classes[best_index] == observed { 1.0 } else { 0.0 });
    }
    if valid == 0 {
        return ScoreMetrics::default();
    }
    let n = valid as f64;
    brier /= n;
    log_loss /= n;
    let mut frequencies: BTreeMap<String, f64> = BTreeMap::new();
    let mut max_frequency = 0.0f64;
    for label in &classes {
        let frequency = *counts.get(label).unwrap_or(&0) as f64 / n;
        max_frequency = max_frequency.max(frequency);
        frequencies.insert(label.clone(), frequency);
    }
    let mut base_brier = 0.0;
    let mut base_count = 0u32;
    for sample in samples {
        let Some(observed) = sample.observed.as_str() else { continue; };
        if !classes.iter().any(|label| label == observed) {
            continue;
        }
        base_count += 1;
        for label in &classes {
            let expected = if label == observed { 1.0 } else { 0.0 };
            base_brier += (*frequencies.get(label).unwrap_or(&0.0) - expected).powi(2);
        }
    }
    if base_count > 0 {
        base_brier /= base_count as f64;
    }
    let (bins, ece) = reliability_bins(&confidences, &outcomes);
    ScoreMetrics {
        proper_score: Some(DecisionProperScoreName::LogLoss),
        proper_score_value: Some(log_loss),
        base_rate: Some(max_frequency),
        brier: Some(brier),
        multiclass_brier: Some(brier),
        log_loss: Some(log_loss),
        brier_skill_score: if base_brier > 0.0 { Some(1.0 - brier / base_brier) } else { None },
        ece,
        reliability_bins: bins,
        ..ScoreMetrics::default()
    }
}

fn ordinal_distribution(sample: &ScoringSample, levels: usize) -> Vec<f64> {
    if let Some(raw) = &sample.prediction.distribution {
        if raw.len() == levels {
            let valid = raw.iter().all(|value| value.is_finite() && *value >= 0.0);
            let sum: f64 = raw.iter().sum();
            if valid && sum > 0.0 {
                return raw.iter().map(|value| value / sum).collect();
            }
        }
    }
    let index = finite(sample.prediction.score).map(|score| score.round().clamp(0.0, (levels - 1) as f64) as usize).unwrap_or(0);
    (0..levels).map(|position| if position == index { 1.0 } else { 0.0 }).collect()
}

fn ordinal_metrics(samples: &[ScoringSample]) -> ScoreMetrics {
    let levels = samples.first().map(|sample| sample.criteria.len()).unwrap_or(0);
    if levels < 2 {
        return ScoreMetrics::default();
    }
    let mut absolute_errors = Vec::new();
    let mut ordinal_squares = Vec::new();
    let mut covered = Vec::new();
    let mut observed_sum = 0.0;
    let mut valid = 0u32;
    for sample in samples {
        let Some(score) = finite(sample.prediction.score) else { continue; };
        let observed = match &sample.observed {
            Value::Number(number) => number.as_f64(),
            Value::String(text) => sample.criteria.iter().position(|label| label == text).map(|index| index as f64),
            _ => None,
        };
        let Some(observed) = observed else { continue; };
        if !observed.is_finite() || observed < 0.0 || observed >= levels as f64 || observed.fract() != 0.0 {
            continue;
        }
        valid += 1;
        observed_sum += observed;
        absolute_errors.push((score - observed).abs());
        let distribution = ordinal_distribution(sample, levels);
        let mut cumulative = 0.0;
        let mut square_sum = 0.0;
        for threshold in 0..levels - 1 {
            cumulative += distribution[threshold];
            let cumulative_outcome = if observed <= threshold as f64 { 1.0 } else { 0.0 };
            square_sum += (cumulative - cumulative_outcome).powi(2);
        }
        ordinal_squares.push(square_sum / (levels - 1) as f64);
        if let Some(interval) = sample.prediction.interval {
            if interval.low.is_finite() && interval.high.is_finite() {
                covered.push(if interval.low <= observed && observed <= interval.high { 1.0 } else { 0.0 });
            }
        }
    }
    if valid == 0 {
        return ScoreMetrics::default();
    }
    let mae = mean(&absolute_errors);
    let ordinal_brier = mean(&ordinal_squares);
    ScoreMetrics {
        proper_score: Some(DecisionProperScoreName::OrdinalBrier),
        proper_score_value: ordinal_brier,
        ordinal_brier,
        mae,
        base_rate: Some(observed_sum / valid as f64),
        interval_coverage: mean(&covered),
        ..ScoreMetrics::default()
    }
}

fn continuous_metrics(samples: &[ScoringSample]) -> ScoreMetrics {
    let mut errors = Vec::new();
    let mut observed_sum = 0.0;
    let mut covered = Vec::new();
    for sample in samples {
        let Some(score) = finite(sample.prediction.score) else { continue; };
        let Some(observed) = observed_number(&sample.observed) else { continue; };
        errors.push((score - observed).abs());
        observed_sum += observed;
        if let Some(interval) = sample.prediction.interval {
            if interval.low.is_finite() && interval.high.is_finite() {
                covered.push(if interval.low <= observed && observed <= interval.high { 1.0 } else { 0.0 });
            }
        }
    }
    if errors.is_empty() {
        return ScoreMetrics::default();
    }
    let n = errors.len() as f64;
    let mae = errors.iter().sum::<f64>() / n;
    let rmse = (errors.iter().map(|value| value.powi(2)).sum::<f64>() / n).sqrt();
    ScoreMetrics {
        proper_score: Some(DecisionProperScoreName::Crps),
        proper_score_value: Some(mae),
        crps: Some(mae),
        mae: Some(mae),
        rmse: Some(rmse),
        base_rate: Some(observed_sum / n),
        interval_coverage: mean(&covered),
        ..ScoreMetrics::default()
    }
}

pub(crate) fn evaluate_scores(question_type: DecisionQuestionType, samples: &[ScoringSample]) -> ScoreMetrics {
    if samples.is_empty() {
        return ScoreMetrics::default();
    }
    match question_type {
        DecisionQuestionType::Noul => binary_metrics(samples),
        DecisionQuestionType::Choice => multiclass_metrics(samples),
        DecisionQuestionType::Score => {
            let scale = samples.first().map(|sample| sample.scale).unwrap_or(DecisionScoreScale::Continuous);
            if scale == DecisionScoreScale::Ordinal {
                ordinal_metrics(samples)
            } else {
                continuous_metrics(samples)
            }
        }
    }
}

fn fit_binary_histogram(pairs: &[(f64, f64)]) -> Option<([f64; HISTOGRAM_BINS], f64)> {
    if pairs.len() < 2 {
        return None;
    }
    let global_rate = (pairs.iter().map(|(_, y)| *y).sum::<f64>() / pairs.len() as f64).clamp(0.0, 1.0);
    let mut count = [0f64; HISTOGRAM_BINS];
    let mut positive = [0f64; HISTOGRAM_BINS];
    for (probability, outcome) in pairs {
        let bucket = bin_index(*probability);
        count[bucket] += 1.0;
        positive[bucket] += *outcome;
    }
    struct Block { value: f64, weight: f64, bins: Vec<usize> }
    let mut blocks: Vec<Block> = Vec::new();
    for bucket in 0..HISTOGRAM_BINS {
        let weight = count[bucket] + HISTOGRAM_PRIOR;
        let value = (positive[bucket] + HISTOGRAM_PRIOR * global_rate) / weight;
        blocks.push(Block { value, weight, bins: vec![bucket] });
        while blocks.len() >= 2 && blocks[blocks.len() - 2].value > blocks[blocks.len() - 1].value {
            let right = blocks.pop().unwrap();
            let left = blocks.pop().unwrap();
            let weight = left.weight + right.weight;
            let value = (left.value * left.weight + right.value * right.weight) / weight;
            let mut bins = left.bins;
            bins.extend(right.bins);
            blocks.push(Block { value, weight, bins });
        }
    }
    let mut mapping = [global_rate; HISTOGRAM_BINS];
    for block in blocks {
        for bucket in block.bins {
            mapping[bucket] = block.value.clamp(0.0, 1.0);
        }
    }
    Some((mapping, global_rate))
}

pub(crate) fn fit_calibrator(samples: &[CalibratorSample]) -> Option<Calibrator> {
    let valid: Vec<&CalibratorSample> = samples.iter().filter(|sample| !sample.prediction.is_abstain()).collect();
    if valid.len() < 2 {
        return None;
    }
    let question_type = valid[0].question_type;
    match question_type {
        DecisionQuestionType::Noul => {
            let mut pairs = Vec::new();
            for sample in &valid {
                let Some(probability) = finite(sample.prediction.probability) else { continue; };
                let Some(observed) = observed_binary(&sample.observed) else { continue; };
                if (0.0..=1.0).contains(&probability) {
                    pairs.push((probability, observed));
                }
            }
            let (mapping, global_rate) = fit_binary_histogram(&pairs)?;
            Some(Calibrator::Binary { mapping, global_rate })
        }
        DecisionQuestionType::Choice => {
            let classes = if valid[0].criteria.len() >= 2 { valid[0].criteria.clone() } else { choice_classes(&valid.iter().map(|sample| ScoringSample { run_id: String::new(), task_id: None, cluster_key: None, independence_key: String::new(), independence_weight: 1.0, prediction: sample.prediction.clone(), observed: sample.observed.clone(), criteria: sample.criteria.clone(), scale: sample.scale, question_type: sample.question_type }).collect::<Vec<_>>()) };
            if classes.len() < 2 {
                return None;
            }
            let mut mappings = BTreeMap::new();
            let mut fallback_rates = BTreeMap::new();
            for label in &classes {
                let mut pairs = Vec::new();
                for sample in &valid {
                    let Some(observed) = sample.observed.as_str() else { continue; };
                    let probability = match &sample.prediction.probabilities {
                        Some(probabilities) => *probabilities.get(label).unwrap_or(&0.0),
                        None => if sample.prediction.choice.as_deref() == Some(label.as_str()) { 1.0 } else { 0.0 },
                    };
                    if !probability.is_finite() || !(0.0..=1.0).contains(&probability) {
                        continue;
                    }
                    pairs.push((probability, if observed == label { 1.0 } else { 0.0 }));
                }
                let (mapping, global_rate) = fit_binary_histogram(&pairs)?;
                mappings.insert(label.clone(), mapping);
                fallback_rates.insert(label.clone(), global_rate);
            }
            Some(Calibrator::Multiclass { classes, mappings, fallback_rates })
        }
        DecisionQuestionType::Score => {
            let mut pairs = Vec::new();
            for sample in &valid {
                let Some(score) = finite(sample.prediction.score) else { continue; };
                let Some(observed) = observed_number(&sample.observed) else { continue; };
                pairs.push((score, observed));
            }
            if pairs.len() < 2 {
                return None;
            }
            let mean_x = pairs.iter().map(|(x, _)| *x).sum::<f64>() / pairs.len() as f64;
            let mean_y = pairs.iter().map(|(_, y)| *y).sum::<f64>() / pairs.len() as f64;
            let covariance: f64 = pairs.iter().map(|(x, y)| (x - mean_x) * (y - mean_y)).sum();
            let variance: f64 = pairs.iter().map(|(x, _)| (x - mean_x).powi(2)).sum();
            let slope = if variance > 0.0 { covariance / variance } else { 0.0 };
            let intercept = mean_y - slope * mean_x;
            let ordinal = valid[0].scale == DecisionScoreScale::Ordinal && valid[0].criteria.len() >= 2;
            Some(Calibrator::Affine {
                slope,
                intercept,
                min: if ordinal { Some(0.0) } else { None },
                max: if ordinal { Some((valid[0].criteria.len() - 1) as f64) } else { None },
            })
        }
    }
}
