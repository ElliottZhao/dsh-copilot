//! Validation and semantic normalization for host-inferred sound/music tag observations.
//! The host port output is untrusted input: only bounded, well-formed labels inside the requested
//! range are accepted and persisted as observed-basis `inferred` evidence.

use dsh_copilot_contracts::core::TimeRange;
use dsh_copilot_contracts::error::DomainErrorCode;
use serde::Deserialize;
use serde_json::Value;

use super::super::{MediaError, MediaResult};

/// Hard upper bound on labels accepted from one host inference response.
pub const MAX_TAG_OBSERVATIONS: usize = 512;

/// Analyzer identity reported by the host port (the worker persists it with each observation).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TagAnalyzerIdentity {
    pub id: String,
    pub version: String,
    pub model: String,
}

/// One validated, range-clamped tag observation ready for immutable evidence insertion.
#[derive(Debug, Clone, PartialEq)]
pub struct TagObservation {
    pub start_ms: i64,
    pub end_ms: i64,
    pub label: String,
    pub score: f64,
    pub modality: &'static str,
    pub kind: &'static str,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct HostTagOutput {
    analyzer: HostTagAnalyzerIdentity,
    labels: Vec<HostTagLabel>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct HostTagAnalyzerIdentity {
    id: String,
    version: String,
    model: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct HostTagLabel {
    label: String,
    score: f64,
    start_ms: i64,
    end_ms: i64,
}

fn invalid_output() -> MediaError {
    MediaError::new(DomainErrorCode::MediaAnalysisFailed, "host inference returned an invalid tag analyzer result")
}

fn bounded_text(value: &str, max_chars: usize) -> Option<String> {
    let trimmed = value.trim();
    let count = trimmed.chars().count();
    if count == 0 || count > max_chars || trimmed.chars().any(char::is_control) { return None; }
    Some(trimmed.to_string())
}

/// Coarse modality mapping ported from the pre-migration tag analyzer: labels that name music are
/// stored as `music_label`, everything else as `sound_label` (window-level, never calibrated).
pub fn tag_modality_and_kind(label: &str) -> (&'static str, &'static str) {
    let normalized = label.trim().to_lowercase();
    let collapsed = normalized.split_whitespace().collect::<Vec<_>>().join(" ");
    let music = collapsed.contains("music") || matches!(collapsed.as_str(),
        "jazz" | "classical" | "opera" | "rap" | "rapping" | "singing" | "male singing" | "female singing" | "child singing"
        | "choir" | "chant" | "mantra" | "humming" | "yodeling" | "gospel" | "blues" | "folk" | "rock" | "pop"
        | "country" | "reggae" | "electronic" | "dubstep" | "techno" | "house" | "funk" | "soul" | "punk rock" | "heavy metal");
    if music { ("music", "music_label") } else { ("audio_event", "sound_label") }
}

/// Validate the host classifier output against the requested window. Any malformed, oversized or
/// out-of-range observation fails closed as `MEDIA_ANALYSIS_FAILED`; nothing is clamped or invented.
pub fn validate_tag_output(output: &Value, range: TimeRange) -> MediaResult<(TagAnalyzerIdentity, Vec<TagObservation>)> {
    let parsed: HostTagOutput = serde_json::from_value(output.clone()).map_err(|_| invalid_output())?;
    let id = bounded_text(&parsed.analyzer.id, 128).ok_or_else(invalid_output)?;
    let version = bounded_text(&parsed.analyzer.version, 64).ok_or_else(invalid_output)?;
    let model = bounded_text(&parsed.analyzer.model, 128).ok_or_else(invalid_output)?;
    if parsed.labels.len() > MAX_TAG_OBSERVATIONS { return Err(invalid_output()); }
    let mut observations = Vec::with_capacity(parsed.labels.len());
    for entry in parsed.labels {
        let label = bounded_text(&entry.label, 128).ok_or_else(invalid_output)?;
        if !entry.score.is_finite() || !(0.0..=1.0).contains(&entry.score) { return Err(invalid_output()); }
        if entry.start_ms < range.start_ms || entry.end_ms > range.end_ms || entry.end_ms <= entry.start_ms { return Err(invalid_output()); }
        let (modality, kind) = tag_modality_and_kind(&label);
        observations.push(TagObservation { start_ms: entry.start_ms, end_ms: entry.end_ms, label, score: entry.score, modality, kind });
    }
    observations.sort_by(|left, right| (left.start_ms, left.end_ms, &left.label, &left.kind).cmp(&(right.start_ms, right.end_ms, &right.label, &right.kind)));
    Ok((TagAnalyzerIdentity { id, version, model }, observations))
}
