//! Validation, anonymous speaker-label canonicalization and time-overlap alignment for host-inferred diarization.
//!
//! The host inference port returns untrusted JSON. Only bounded, well-formed segments inside the
//! analyzed range are accepted; raw cluster ids are mapped to anonymous SPEAKER_NN labels by first
//! appearance (never identities). The alignment math is the same time-overlap algorithm the legacy
//! TS speaker module used: material speaker = overlap >= 100 ms and overlap fraction >= 0.25.

use std::collections::BTreeMap;

use dsh_copilot_contracts::core::TimeRange;
use dsh_copilot_contracts::error::DomainErrorCode;
use serde::Deserialize;
use serde_json::Value;

use super::super::{MediaError, MediaResult};

/// Hard upper bound on segments accepted from one host diarization response.
pub const MAX_DIARIZATION_SEGMENTS: usize = 5000;
/// Legacy alignment defaults (legacy TS `speakerMinAlignmentConfidence`/`speakerMinOverlapMs`).
pub const SPEAKER_MIN_ALIGNMENT_CONFIDENCE: f64 = 0.25;
pub const SPEAKER_MIN_OVERLAP_MS: i64 = 100;

/// Analyzer identity reported by the host diarization port.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SpeakerAnalyzerIdentity {
    pub id: String,
    pub version: String,
    pub model: String,
}

/// One validated, canonically labelled anonymous speaker turn.
#[derive(Debug, Clone, PartialEq)]
pub struct SpeakerTurn {
    pub start_ms: i64,
    pub end_ms: i64,
    pub speaker_id: String,
    pub confidence: f64,
    pub basis: &'static str,
}

#[derive(Debug, Clone, PartialEq)]
pub struct SpeakerTurnRef {
    pub evidence_id: String,
    pub start_ms: i64,
    pub end_ms: i64,
    pub speaker_id: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct AlignmentCandidate {
    pub turn_evidence_id: String,
    pub speaker_id: String,
    pub turn_start_ms: i64,
    pub turn_end_ms: i64,
    pub overlap_ms: i64,
    pub confidence: f64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct SpeakerAlignment {
    pub status: &'static str,
    pub speaker_id: Option<String>,
    pub speaker_ids: Vec<String>,
    pub turn_evidence_ids: Vec<String>,
    pub candidates: Vec<AlignmentCandidate>,
    pub confidence: f64,
    pub reason: Option<String>,
    pub overlap_ms: i64,
    pub transcript_duration_ms: i64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct HostDiarizationOutput {
    analyzer: HostAnalyzerIdentity,
    segments: Vec<HostSegment>,
    #[serde(default)]
    analyzed: Option<TimeRange>,
    #[serde(default)]
    cost_usd: Option<f64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct HostAnalyzerIdentity {
    id: String,
    version: String,
    model: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct HostSegment {
    start_ms: i64,
    end_ms: i64,
    speaker_id: String,
    #[serde(default)]
    confidence: Option<f64>,
    #[serde(default)]
    basis: Option<String>,
}

fn invalid_output() -> MediaError {
    MediaError::new(DomainErrorCode::MediaAnalysisFailed, "host inference returned an invalid diarization result")
}

fn bounded_text(value: &str, max_chars: usize) -> Option<String> {
    let trimmed = value.trim();
    let count = trimmed.chars().count();
    if count == 0 || count > max_chars || trimmed.chars().any(char::is_control) { return None; }
    Some(trimmed.to_string())
}

fn round6(value: f64) -> f64 { (value * 1_000_000.0).round() / 1_000_000.0 }

/// Validate a host diarization result and canonicalize raw cluster ids to anonymous SPEAKER_NN labels.
/// Returns the analyzer identity, canonical turns and the actually analyzed range.
pub fn validate_host_diarization_output(output: &Value, requested: TimeRange) -> MediaResult<(SpeakerAnalyzerIdentity, Vec<SpeakerTurn>, TimeRange)> {
    let parsed: HostDiarizationOutput = serde_json::from_value(output.clone()).map_err(|_| invalid_output())?;
    let id = bounded_text(&parsed.analyzer.id, 128).ok_or_else(invalid_output)?;
    let version = bounded_text(&parsed.analyzer.version, 64).ok_or_else(invalid_output)?;
    let model = bounded_text(&parsed.analyzer.model, 128).ok_or_else(invalid_output)?;
    let analyzed = parsed.analyzed.unwrap_or(requested);
    if analyzed.start_ms < requested.start_ms || analyzed.end_ms > requested.end_ms || analyzed.end_ms <= analyzed.start_ms {
        return Err(invalid_output());
    }
    if let Some(cost) = parsed.cost_usd { if !cost.is_finite() || !(0.0..=1_000_000.0).contains(&cost) { return Err(invalid_output()); } }
    if parsed.segments.len() > MAX_DIARIZATION_SEGMENTS { return Err(invalid_output()); }
    let mut validated: Vec<(i64, i64, String, f64, &'static str)> = Vec::with_capacity(parsed.segments.len());
    for segment in parsed.segments {
        if segment.start_ms < analyzed.start_ms || segment.end_ms > analyzed.end_ms || segment.end_ms <= segment.start_ms { return Err(invalid_output()); }
        let raw = bounded_text(&segment.speaker_id, 128).ok_or_else(invalid_output)?;
        let confidence = match segment.confidence { None => 0.0, Some(value) if value.is_finite() && (0.0..=1.0).contains(&value) => value, Some(_) => return Err(invalid_output()) };
        let basis = match segment.basis.as_deref() { None | Some("observed") => "observed", Some("inferred") => "inferred", Some(_) => return Err(invalid_output()) };
        validated.push((segment.start_ms, segment.end_ms, raw, confidence, basis));
    }
    validated.sort_by(|left, right| (left.0, left.1, &left.2).cmp(&(right.0, right.1, &right.2)));
    let mut labels: BTreeMap<String, String> = BTreeMap::new();
    let mut turns = Vec::with_capacity(validated.len());
    for (start_ms, end_ms, raw_speaker_id, confidence, basis) in validated {
        let label = if let Some(existing) = labels.get(&raw_speaker_id) { existing.clone() } else {
            let label = format!("SPEAKER_{:02}", labels.len() + 1);
            labels.insert(raw_speaker_id, label.clone());
            label
        };
        turns.push(SpeakerTurn { start_ms, end_ms, speaker_id: label, confidence, basis });
    }
    Ok((SpeakerAnalyzerIdentity { id, version, model }, turns, analyzed))
}

fn union_length(mut ranges: Vec<(i64, i64)>) -> i64 {
    ranges.sort_by(|left, right| (left.0, left.1).cmp(&(right.0, right.1)));
    let mut total = 0i64;
    let mut cursor: Option<i64> = None;
    let mut end = -1i64;
    for (start, stop) in ranges {
        match cursor {
            None => { cursor = Some(start); end = stop; }
            Some(_) if start <= end => { if stop > end { end = stop; } }
            Some(_) => { total += end - cursor.unwrap_or(start); cursor = Some(start); end = stop; }
        }
    }
    if let Some(start) = cursor { total += end - start; }
    total
}

/// Attribute one transcript interval to overlapping speaker turns by time overlap. Two or more
/// material speakers are an explicit conflict; no material speaker is unassigned. Never guesses.
pub fn compute_speaker_alignment(transcript_start_ms: i64, transcript_end_ms: i64, turns: &[SpeakerTurnRef], min_confidence: f64, min_overlap_ms: i64) -> MediaResult<SpeakerAlignment> {
    let duration = transcript_end_ms - transcript_start_ms;
    if duration <= 0 { return Err(MediaError::new(DomainErrorCode::MediaAnalysisFailed, "transcript interval is invalid for alignment")); }
    let mut candidates: Vec<AlignmentCandidate> = Vec::new();
    let mut by_speaker: BTreeMap<String, (Vec<(i64, i64)>, Vec<String>)> = BTreeMap::new();
    for turn in turns {
        let overlap_ms = (transcript_end_ms.min(turn.end_ms) - transcript_start_ms.max(turn.start_ms)).max(0);
        if overlap_ms <= 0 { continue; }
        candidates.push(AlignmentCandidate {
            turn_evidence_id: turn.evidence_id.clone(), speaker_id: turn.speaker_id.clone(),
            turn_start_ms: turn.start_ms, turn_end_ms: turn.end_ms, overlap_ms, confidence: round6(overlap_ms as f64 / duration as f64),
        });
        let entry = by_speaker.entry(turn.speaker_id.clone()).or_default();
        entry.0.push((transcript_start_ms.max(turn.start_ms), transcript_end_ms.min(turn.end_ms)));
        entry.1.push(turn.evidence_id.clone());
    }
    candidates.sort_by(|left, right| (left.turn_start_ms, left.turn_end_ms, &left.turn_evidence_id).cmp(&(right.turn_start_ms, right.turn_end_ms, &right.turn_evidence_id)));
    let turn_evidence_ids: Vec<String> = candidates.iter().map(|candidate| candidate.turn_evidence_id.clone()).collect();
    let mut material: Vec<(String, f64, i64)> = Vec::new();
    let mut any_overlap = false;
    for (speaker_id, (ranges, _)) in by_speaker {
        let overlap_ms = union_length(ranges);
        if overlap_ms <= 0 { continue; }
        any_overlap = true;
        let confidence = round6(overlap_ms as f64 / duration as f64);
        if overlap_ms >= min_overlap_ms && confidence >= min_confidence { material.push((speaker_id, confidence, overlap_ms)); }
    }
    material.sort_by(|left, right| right.1.partial_cmp(&left.1).unwrap_or(std::cmp::Ordering::Equal).then_with(|| left.0.cmp(&right.0)));
    let max_confidence = candidates.iter().map(|candidate| candidate.confidence).fold(0.0f64, f64::max);
    let clipped: Vec<(i64, i64)> = candidates.iter().map(|candidate| (transcript_start_ms.max(candidate.turn_start_ms), transcript_end_ms.min(candidate.turn_end_ms))).filter(|(start, end)| end > start).collect();
    let total_overlap_ms = union_length(clipped);
    if material.len() >= 2 {
        return Ok(SpeakerAlignment {
            status: "conflict", speaker_id: None, speaker_ids: material.iter().map(|item| item.0.clone()).collect(),
            turn_evidence_ids, candidates, confidence: material[0].1, reason: Some("multiple_speakers_overlap".into()),
            overlap_ms: total_overlap_ms, transcript_duration_ms: duration,
        });
    }
    if material.len() == 1 {
        let (speaker_id, confidence, _) = material.remove(0);
        return Ok(SpeakerAlignment {
            status: "assigned", speaker_id: Some(speaker_id.clone()), speaker_ids: vec![speaker_id],
            turn_evidence_ids, candidates, confidence, reason: None,
            overlap_ms: total_overlap_ms, transcript_duration_ms: duration,
        });
    }
    Ok(SpeakerAlignment {
        status: "unassigned", speaker_id: None, speaker_ids: Vec::new(),
        turn_evidence_ids, candidates, confidence: round6(max_confidence),
        reason: Some(if any_overlap { "low_confidence".into() } else { "no_overlap".into() }),
        overlap_ms: total_overlap_ms, transcript_duration_ms: duration,
    })
}
