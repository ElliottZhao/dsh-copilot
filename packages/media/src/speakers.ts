/** Pure anonymous speaker-turn canonicalization and time-overlap alignment math (no I/O). */
import { MediaError, type MediaBasis, type MediaDiarizationSegment, type MediaInterval, type MediaJsonValue, type MediaSpeakerCandidate } from './contracts.ts';

export interface CanonicalSpeakerTurn {
  readonly startMs: number;
  readonly endMs: number;
  readonly speakerId: string;
  readonly rawSpeakerId: string;
  readonly confidence: number;
  readonly basis: MediaBasis;
}

function isInt(value: unknown): value is number { return typeof value === 'number' && Number.isSafeInteger(value); }

/** Validate analyzer segments and map opaque raw cluster ids to anonymous SPEAKER_NN labels by first appearance. */
export function canonicalizeDiarizationSegments(raw: readonly MediaDiarizationSegment[], analyzed: MediaInterval): CanonicalSpeakerTurn[] {
  if (!Array.isArray(raw)) throw new MediaError('MEDIA_ANALYSIS_FAILED', 'diarization analyzer returned malformed segments');
  if (raw.length > 5000) throw new MediaError('MEDIA_ANALYSIS_FAILED', 'diarization analyzer returned too many segments');
  const validated: { startMs: number; endMs: number; rawSpeakerId: string; confidence: number; basis: MediaBasis }[] = [];
  for (const item of raw) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) throw new MediaError('MEDIA_ANALYSIS_FAILED', 'diarization analyzer returned a malformed segment');
    const segment = item as unknown as { startMs?: unknown; endMs?: unknown; speakerId?: unknown; confidence?: unknown; basis?: unknown };
    if (!isInt(segment.startMs) || !isInt(segment.endMs) || segment.startMs < analyzed.startMs || segment.endMs > analyzed.endMs || segment.endMs <= segment.startMs) {
      throw new MediaError('MEDIA_ANALYSIS_FAILED', 'diarization segment is outside its analyzed range');
    }
    if (typeof segment.speakerId !== 'string' || segment.speakerId.trim().length === 0 || segment.speakerId.length > 128) {
      throw new MediaError('MEDIA_ANALYSIS_FAILED', 'diarization segment has no valid anonymous cluster id');
    }
    let confidence = 0;
    if (segment.confidence !== undefined) {
      if (typeof segment.confidence !== 'number' || !Number.isFinite(segment.confidence) || segment.confidence < 0 || segment.confidence > 1) {
        throw new MediaError('MEDIA_ANALYSIS_FAILED', 'diarization confidence must be between 0 and 1');
      }
      confidence = segment.confidence;
    }
    let basis: MediaBasis = 'observed';
    if (segment.basis !== undefined) {
      if (segment.basis !== 'observed' && segment.basis !== 'inferred') throw new MediaError('MEDIA_ANALYSIS_FAILED', 'diarization analyzer returned an invalid basis');
      basis = segment.basis;
    }
    validated.push({ startMs: segment.startMs, endMs: segment.endMs, rawSpeakerId: segment.speakerId.trim(), confidence, basis });
  }
  validated.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs || a.rawSpeakerId.localeCompare(b.rawSpeakerId));
  const labels = new Map<string, string>();
  const turns: CanonicalSpeakerTurn[] = [];
  for (const item of validated) {
    let label = labels.get(item.rawSpeakerId);
    if (label === undefined) {
      const index = labels.size + 1;
      label = 'SPEAKER_' + String(index).padStart(2, '0');
      labels.set(item.rawSpeakerId, label);
    }
    turns.push({ startMs: item.startMs, endMs: item.endMs, speakerId: label, rawSpeakerId: item.rawSpeakerId, confidence: item.confidence, basis: item.basis });
  }
  return turns;
}

export interface SpeakerTurnRef {
  readonly evidenceId: string;
  readonly startMs: number;
  readonly endMs: number;
  readonly speakerId: string;
}

export interface SpeakerAlignmentComputation {
  readonly status: 'assigned' | 'conflict' | 'unassigned';
  readonly speakerId: string | null;
  readonly speakerIds: readonly string[];
  readonly turnEvidenceIds: readonly string[];
  readonly candidates: readonly MediaSpeakerCandidate[];
  readonly method: string;
  readonly confidence: number;
  readonly reason: string | null;
  readonly overlapMs: number;
  readonly transcriptDurationMs: number;
}

export interface SpeakerAlignmentOptions {
  readonly minConfidence: number;
  readonly minOverlapMs: number;
}

function round6(value: number): number { return Math.round(value * 1_000_000) / 1_000_000; }

function unionLength(ranges: readonly { startMs: number; endMs: number }[]): number {
  const sorted = ranges.map((range) => ({ startMs: range.startMs, endMs: range.endMs })).sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  let total = 0;
  let cursor: number | null = null;
  let end = -1;
  for (const range of sorted) {
    if (cursor === null) { cursor = range.startMs; end = range.endMs; continue; }
    if (range.startMs <= end) { if (range.endMs > end) end = range.endMs; }
    else { total += end - cursor; cursor = range.startMs; end = range.endMs; }
  }
  if (cursor !== null) total += end - cursor;
  return total;
}

/**
 * Attribute one transcript segment to overlapping speaker turns. Confidence is the fraction of the
 * transcript interval covered by that speaker's overlapping turns (an analyzer score, not a probability).
 * A speaker is material only when its overlap is at least minOverlapMs and confidence at least minConfidence.
 * Two or more material speakers are an explicit conflict; no material speaker is unassigned. Never guesses.
 */
export function computeSpeakerAlignment(transcript: MediaInterval, turns: readonly SpeakerTurnRef[], options: SpeakerAlignmentOptions): SpeakerAlignmentComputation {
  const duration = transcript.endMs - transcript.startMs;
  if (!isInt(transcript.startMs) || !isInt(transcript.endMs) || duration <= 0) throw new MediaError('MEDIA_ANALYSIS_FAILED', 'transcript interval is invalid for alignment');
  const candidates: MediaSpeakerCandidate[] = [];
  const bySpeaker = new Map<string, { ranges: { startMs: number; endMs: number }[]; turnIds: string[] }>();
  for (const turn of turns) {
    const overlapMs = Math.max(0, Math.min(transcript.endMs, turn.endMs) - Math.max(transcript.startMs, turn.startMs));
    if (overlapMs <= 0) continue;
    const confidence = round6(overlapMs / duration);
    candidates.push({ turnEvidenceId: turn.evidenceId, speakerId: turn.speakerId, turnStartMs: turn.startMs, turnEndMs: turn.endMs, overlapMs, confidence });
    const entry = bySpeaker.get(turn.speakerId) ?? { ranges: [], turnIds: [] };
    entry.ranges.push({ startMs: Math.max(transcript.startMs, turn.startMs), endMs: Math.min(transcript.endMs, turn.endMs) });
    entry.turnIds.push(turn.evidenceId);
    bySpeaker.set(turn.speakerId, entry);
  }
  candidates.sort((a, b) => a.turnStartMs - b.turnStartMs || a.turnEndMs - b.turnEndMs || a.turnEvidenceId.localeCompare(b.turnEvidenceId));
  const turnEvidenceIds = candidates.map((candidate) => candidate.turnEvidenceId);
  const material: { speakerId: string; confidence: number; overlapMs: number }[] = [];
  let anyOverlap = false;
  for (const [speakerId, entry] of bySpeaker) {
    const overlapMs = unionLength(entry.ranges);
    if (overlapMs <= 0) continue;
    anyOverlap = true;
    const confidence = round6(overlapMs / duration);
    if (overlapMs >= options.minOverlapMs && confidence >= options.minConfidence) material.push({ speakerId, confidence, overlapMs });
  }
  material.sort((a, b) => b.confidence - a.confidence || a.speakerId.localeCompare(b.speakerId));
  const maxConfidence = candidates.reduce((max, candidate) => Math.max(max, candidate.confidence), 0);
  const totalOverlapMs = unionLength(candidates.map((candidate) => ({ startMs: candidate.turnStartMs, endMs: candidate.turnEndMs })).map((range) => ({ startMs: Math.max(transcript.startMs, range.startMs), endMs: Math.min(transcript.endMs, range.endMs) })));
  if (material.length >= 2) {
    return {
      status: 'conflict', speakerId: null, speakerIds: material.map((item) => item.speakerId), turnEvidenceIds, candidates, method: 'time_overlap_v1',
      confidence: round6(material[0]!.confidence), reason: 'multiple_speakers_overlap', overlapMs: totalOverlapMs, transcriptDurationMs: duration,
    };
  }
  if (material.length === 1) {
    return {
      status: 'assigned', speakerId: material[0]!.speakerId, speakerIds: [material[0]!.speakerId], turnEvidenceIds, candidates, method: 'time_overlap_v1',
      confidence: round6(material[0]!.confidence), reason: null, overlapMs: totalOverlapMs, transcriptDurationMs: duration,
    };
  }
  return {
    status: 'unassigned', speakerId: null, speakerIds: [], turnEvidenceIds, candidates, method: 'time_overlap_v1',
    confidence: round6(maxConfidence), reason: anyOverlap ? 'low_confidence' : 'no_overlap', overlapMs: totalOverlapMs, transcriptDurationMs: duration,
  };
}

export function alignmentPayload(transcriptEvidenceId: string, diarizationRunId: string, diarizationJobId: string, computation: SpeakerAlignmentComputation, analyzedRange: MediaInterval): Record<string, MediaJsonValue> {
  return {
    transcriptEvidenceId, diarizationRunId, diarizationJobId, status: computation.status, speakerId: computation.speakerId,
    speakerIds: [...computation.speakerIds], turnEvidenceIds: [...computation.turnEvidenceIds], method: computation.method,
    confidence: computation.confidence, basis: 'inferred', reason: computation.reason, overlapMs: computation.overlapMs,
    transcriptDurationMs: computation.transcriptDurationMs, analyzedStartMs: analyzedRange.startMs, analyzedEndMs: analyzedRange.endMs,
    candidates: computation.candidates.map((candidate) => ({ ...candidate })),
  };
}

export function summarizeSpeakerPayload(kind: string, payload: Readonly<Record<string, MediaJsonValue>>): string | null {
  if (kind === 'speaker_turn') {
    const speaker = typeof payload.speakerId === 'string' ? payload.speakerId : 'unknown';
    return 'anonymous speaker turn ' + speaker + ' (cluster label only; not identity)';
  }
  if (kind === 'speaker_alignment') {
    const status = typeof payload.status === 'string' ? payload.status : 'unknown';
    if (status === 'assigned' && typeof payload.speakerId === 'string') return 'speaker alignment: assigned to ' + payload.speakerId;
    if (status === 'conflict') {
      const ids = Array.isArray(payload.speakerIds) ? payload.speakerIds.filter((item): item is string => typeof item === 'string') : [];
      return 'speaker alignment: conflict, overlapping ' + (ids.length > 0 ? ids.join(', ') : 'speakers') + ' (not attributed)';
    }
    const reason = typeof payload.reason === 'string' ? payload.reason : 'no_overlap';
    return 'speaker alignment: unassigned (' + reason + '; not attributed)';
  }
  return null;
}
