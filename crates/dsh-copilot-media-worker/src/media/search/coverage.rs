//! Search coverage semantics: the intersection of actual analysis windows for the searched modalities,
//! clipped to the requested range. Uncovered ranges remain unknown and are never evidence of absence.

use dsh_copilot_contracts::core::TimeRange;
use dsh_copilot_contracts::media::{MediaSearchCoverage, MediaSearchCoverageGap, MediaSearchCoverageStream};

use super::index::{is_tag_coverage_row, SearchEvidenceRow};
use crate::media::types::{CoverageRow, StoredStream};

pub(super) fn merge_ranges(mut ranges: Vec<(i64, i64)>) -> Vec<(i64, i64)> {
    ranges.retain(|(start, end)| end > start);
    ranges.sort();
    let mut merged: Vec<(i64, i64)> = Vec::new();
    for (start, end) in ranges {
        if let Some(last) = merged.last_mut() {
            if start <= last.1 {
                if end > last.1 { last.1 = end; }
                continue;
            }
        }
        merged.push((start, end));
    }
    merged
}

pub(super) fn complement_clip(ranges: Vec<(i64, i64)>, start_ms: i64, end_ms: i64) -> Vec<(i64, i64)> {
    let clipped = merge_ranges(ranges.into_iter().map(|(start, end)| (start.max(start_ms), end.min(end_ms))).collect());
    let mut gaps: Vec<(i64, i64)> = Vec::new();
    let mut cursor = start_ms;
    for (start, end) in clipped {
        if start > cursor { gaps.push((cursor, start)); }
        cursor = cursor.max(end);
    }
    if cursor < end_ms { gaps.push((cursor, end_ms)); }
    gaps
}

pub(super) fn sum_intervals(ranges: &[(i64, i64)]) -> i64 {
    merge_ranges(ranges.to_vec()).iter().map(|(start, end)| end - start).sum()
}

fn to_ranges(pairs: &[(i64, i64)]) -> Vec<TimeRange> {
    pairs.iter().map(|(start, end)| TimeRange { start_ms: *start, end_ms: *end }).collect()
}

fn coverage_result(streams: Vec<MediaSearchCoverageStream>, gaps: Vec<MediaSearchCoverageGap>, range: TimeRange, modalities: Vec<String>, index_scope: &str, note: &str) -> MediaSearchCoverage {
    let mut gaps = gaps;
    gaps.sort_by(|a, b| a.start_ms.cmp(&b.start_ms).then(a.stream_index.cmp(&b.stream_index)));
    let covered_ms: i64 = streams.iter().map(|stream| stream.covered_ms as i64).sum();
    let gap_ms: i64 = streams.iter().map(|stream| stream.gap_ms as i64).sum();
    let complete = !streams.is_empty() && streams.iter().all(|stream| stream.gaps.is_empty());
    let status = if streams.is_empty() { "not_applicable" } else if complete { "full" } else if covered_ms <= 0 { "none" } else { "partial" };
    MediaSearchCoverage {
        range,
        modalities,
        status: status.to_string(),
        complete,
        covered_ms: covered_ms.max(0) as u64,
        gap_ms: gap_ms.max(0) as u64,
        gaps,
        streams,
        index_scope: index_scope.to_string(),
        note: note.to_string(),
        coverage_unknown: !complete,
    }
}

/// Build the coverage view for the searched modalities across audio streams.
pub(super) fn build_search_coverage(
    streams: &[StoredStream],
    coverage_rows: &[CoverageRow],
    search_modalities: &[String],
    range: TimeRange,
    searchable_in_range: &[&SearchEvidenceRow],
) -> MediaSearchCoverage {
    let audio_streams: Vec<&StoredStream> = streams.iter().filter(|stream| stream.kind == "audio").collect();
    let mut index_counts: std::collections::HashMap<&str, u32> = std::collections::HashMap::new();
    for row in searchable_in_range {
        *index_counts.entry(row.stream_id.as_str()).or_insert(0) += 1;
    }
    let mut coverage_streams: Vec<MediaSearchCoverageStream> = Vec::new();
    for stream in &audio_streams {
        let mut gap_ranges: Vec<(i64, i64)> = Vec::new();
        for modality in search_modalities {
            let rows: Vec<&CoverageRow> = coverage_rows.iter().filter(|row| {
                if row.stream_id != stream.stream_id { return false; }
                if modality == "speech" { row.modality == "speech" }
                else if modality == "audio_event" || modality == "music" { is_tag_coverage_row(row) && row.modality == modality.as_str() }
                else { false }
            }).collect();
            let modality_covered = merge_ranges(rows.into_iter().map(|row| (row.start_ms.max(range.start_ms), row.end_ms.min(range.end_ms))).filter(|(start, end)| end > start).collect());
            gap_ranges.extend(complement_clip(modality_covered, range.start_ms, range.end_ms));
        }
        let gaps = merge_ranges(gap_ranges);
        let clipped = complement_clip(gaps.clone(), range.start_ms, range.end_ms);
        let covered_ms = sum_intervals(&clipped);
        let gap_ms = (range.end_ms - range.start_ms - covered_ms).max(0);
        coverage_streams.push(MediaSearchCoverageStream {
            stream_id: stream.stream_id.clone(),
            stream_index: stream.stream_index,
            stream_kind: stream.kind.clone(),
            codec: stream.codec.clone(),
            status: if covered_ms <= 0 { "not_analyzed".into() } else if gaps.is_empty() { "full".into() } else { "partial".into() },
            covered: to_ranges(&clipped),
            gaps: to_ranges(&gaps),
            covered_ms: covered_ms as u64,
            gap_ms: gap_ms as u64,
            indexed_evidence_count: index_counts.get(stream.stream_id.as_str()).copied().unwrap_or(0),
        });
    }
    let mut gaps: Vec<MediaSearchCoverageGap> = Vec::new();
    for stream in &coverage_streams {
        for gap in &stream.gaps { gaps.push(MediaSearchCoverageGap { stream_id: stream.stream_id.clone(), stream_index: stream.stream_index, start_ms: gap.start_ms as u64, end_ms: gap.end_ms as u64 }); }
    }
    coverage_result(coverage_streams, gaps, range, search_modalities.to_vec(), super::index::MEDIA_SEARCH_INDEX_SCOPE,
        "Search coverage is the intersection of actual analysis windows for the searched modalities, clipped to the requested range (speech transcripts and/or window-level sound/music labels). Uncovered ranges stay unknown; no speaker, embedding, visual or OCR index exists in this build.")
}

/// Speaker coverage is derived only from actual diarization windows (modality speaker coverage rows).
pub(super) fn build_speaker_search_coverage(
    streams: &[StoredStream],
    speaker_rows: &[CoverageRow],
    range: TimeRange,
    all_evidence: &[SearchEvidenceRow],
) -> MediaSearchCoverage {
    let audio_streams: Vec<&StoredStream> = streams.iter().filter(|stream| stream.kind == "audio").collect();
    let mut coverage_streams: Vec<MediaSearchCoverageStream> = Vec::new();
    for stream in &audio_streams {
        let clipped = merge_ranges(speaker_rows.iter().filter(|row| row.stream_id == stream.stream_id).map(|row| (row.start_ms.max(range.start_ms), row.end_ms.min(range.end_ms))).filter(|(start, end)| end > start).collect());
        let gaps = complement_clip(clipped.clone(), range.start_ms, range.end_ms);
        let covered_ms = sum_intervals(&clipped);
        let gap_ms = (range.end_ms - range.start_ms - covered_ms).max(0);
        let count = all_evidence.iter().filter(|row| row.stream_id == stream.stream_id && row.modality == "speaker" && row.kind == "speaker_turn"
            && row.start_ms.is_some_and(|start| start < range.end_ms) && row.end_ms.is_some_and(|end| end > range.start_ms)).count() as u32;
        coverage_streams.push(MediaSearchCoverageStream {
            stream_id: stream.stream_id.clone(), stream_index: stream.stream_index, stream_kind: stream.kind.clone(), codec: stream.codec.clone(),
            status: if covered_ms <= 0 { "not_analyzed".into() } else if gaps.is_empty() { "full".into() } else { "partial".into() },
            covered: to_ranges(&clipped), gaps: to_ranges(&gaps), covered_ms: covered_ms as u64, gap_ms: gap_ms as u64, indexed_evidence_count: count,
        });
    }
    let mut gaps: Vec<MediaSearchCoverageGap> = Vec::new();
    for stream in &coverage_streams {
        for gap in &stream.gaps { gaps.push(MediaSearchCoverageGap { stream_id: stream.stream_id.clone(), stream_index: stream.stream_index, start_ms: gap.start_ms as u64, end_ms: gap.end_ms as u64 }); }
    }
    coverage_result(coverage_streams, gaps, range, vec!["speaker".to_string()],
        "Anonymous speaker-turn evidence over audio streams only; alignments are separate inferred evidence and never an identity index.",
        "Speaker coverage is derived only from actual diarization windows clipped to the requested range. Uncovered ranges remain unknown; unassigned or conflicting alignments are never forced onto a speaker.")
}
