// Pure, dependency-free quality metrics used by the phase 0A spike evidence.
// These are diagnostic observations on one small fixture, not benchmark claims.

function normalized(text) {
  return String(text ?? '').normalize('NFKC').toLowerCase();
}

function charsForCer(text) {
  return [...normalized(text).replace(/[\p{P}\p{S}\s]/gu, '')];
}

function wordsForWer(text) {
  const s = normalized(text).replace(/[\p{P}\p{S}]/gu, ' ').replace(/\s+/g, ' ').trim();
  return s ? s.split(' ') : [];
}

export function editDistance(a, b) {
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
}

export function cer(reference, hypothesis) {
  const r = charsForCer(reference), h = charsForCer(hypothesis);
  if (!r.length) return h.length ? 1 : 0;
  return editDistance(r, h) / r.length;
}

export function wer(reference, hypothesis) {
  const r = wordsForWer(reference), h = wordsForWer(hypothesis);
  if (!r.length) return h.length ? 1 : 0;
  return editDistance(r, h) / r.length;
}

export function latinWordWer(reference, hypothesis) {
  const extract = s => normalized(s).match(/[a-z0-9]+(?:['’][a-z]+)?/g) ?? [];
  const r = extract(reference), h = extract(hypothesis);
  if (!r.length) return h.length ? 1 : 0;
  return editDistance(r, h) / r.length;
}

export function cjkCer(reference, hypothesis) {
  const extract = s => normalized(s).match(/\p{Script=Han}/gu) ?? [];
  const r = extract(reference), h = extract(hypothesis);
  if (!r.length) return h.length ? 1 : 0;
  return editDistance(r, h) / r.length;
}

/**
 * Compare a hypothesis (whole transcript or segment-mapped transcript) with
 * the fixture truth. All numbers are fractions in [0, 1+]; values above 1 mean
 * insertions beyond the reference length and are not clipped.
 */
export function asrMetrics(truthTurns, hypothesis, { language = 'mixed' } = {}) {
  const reference = truthTurns.map(t => t.text).join(' ');
  return {
    language,
    normalizedCharCer: cer(reference, hypothesis),
    latinWordWer: latinWordWer(reference, hypothesis),
    cjkCharCer: cjkCer(reference, hypothesis),
    referenceChars: charsForCer(reference).length,
    hypothesisChars: charsForCer(hypothesis).length,
    referenceLatinWords: (normalized(reference).match(/[a-z0-9]+(?:['’][a-z]+)?/g) ?? []).length,
    referenceCjkChars: (normalized(reference).match(/\p{Script=Han}/gu) ?? []).length,
  };
}

/**
 * Map timestamped hypothesis segments back to truth turns by largest temporal
 * overlap and score each mapped turn. Segments not assigned to a truth turn
 * are reported separately as unmappedText.
 */
export function mapSegmentsToTurns(truthTurns, segments) {
  const mapped = truthTurns.map(t => ({ id: t.id, language: t.language, startMs: t.startMs, endMs: t.endMs, text: '', mappedSegments: [] }));
  const unmapped = [];
  for (const seg of segments ?? []) {
    const s = Number(seg.startMs), e = Number(seg.endMs);
    let best = null, bestOverlap = 0;
    for (const t of truthTurns) {
      const overlap = Math.max(0, Math.min(e, t.endMs) - Math.max(s, t.startMs));
      if (overlap > bestOverlap) { best = t; bestOverlap = overlap; }
    }
    if (!best) { unmapped.push(seg); continue; }
    const m = mapped.find(x => x.id === best.id);
    m.text = (m.text ? m.text + ' ' : '') + String(seg.text ?? '').trim();
    m.mappedSegments.push(seg);
  }
  for (const m of mapped) {
    m.text = m.text.trim();
    m.charCer = cer(truthTurns.find(t => t.id === m.id).text, m.text);
    m.latinWordWer = m.language?.startsWith('en') ? wer(truthTurns.find(t => t.id === m.id).text, m.text) : null;
  }
  return { turns: mapped, unmapped };
}

/**
 * Frame-sampled diarization comparison. Predicted segments use seconds and an
 * integer speaker id (the sherpa-onnx-node OfflineSpeakerDiarization shape).
 * DER is an approximate frame error rate with an optional collar around truth
 * turn boundaries; it is not a replacement for a standard DER implementation.
 */
export function diarizationMetrics(truthTurns, predictedSegments, { durationMs, collarMs = 250, stepMs = 10 } = {}) {
  const truthSpeakers = [...new Set(truthTurns.map(t => t.speaker))].sort();
  const predSpeakers = [...new Set(predictedSegments.map(s => s.speaker))].sort((a, b) => a - b);
  const maxEnd = Math.max(0, ...truthTurns.map(t => t.endMs), ...predictedSegments.map(s => s.end * 1000));
  const totalMs = durationMs ?? Math.ceil(maxEnd / stepMs) * stepMs;
  const truthAt = t => truthTurns.find(turn => turn.startMs <= t && t < turn.endMs)?.speaker ?? null;
  const predAt = t => {
    const p = predictedSegments.find(seg => seg.start * 1000 <= t && t < seg.end * 1000);
    return p ? p.speaker : null;
  };
  const ignored = t => collarMs > 0 && truthTurns.some(turn => (t >= turn.startMs - collarMs && t < turn.startMs + collarMs) || (t >= turn.endMs - collarMs && t < turn.endMs + collarMs));

  const overlap = new Map();
  let refSpeechFrames = 0, coSpeechFrames = 0;
  for (let t = 0; t < totalMs; t += stepMs) {
    const r = truthAt(t), p = predAt(t);
    if (r) refSpeechFrames++;
    if (r && p !== null) {
      coSpeechFrames++;
      const key = p + '\u0000' + r;
      overlap.set(key, (overlap.get(key) ?? 0) + 1);
    }
  }
  // Greedy maximum-overlap one-to-one label mapping (ties resolved by sorted
  // speaker ids / truth ids); adequate for the small two-speaker fixture.
  const edges = [...overlap.entries()].map(([key, n]) => { const [p, r] = key.split('\u0000'); return { p: Number(p), r, n }; }).sort((a, b) => b.n - a.n || a.p - b.p || a.r.localeCompare(b.r));
  const mapping = {}; const usedTruth = new Set();
  for (const e of edges) {
    if (mapping[e.p] === undefined && !usedTruth.has(e.r)) { mapping[e.p] = e.r; usedTruth.add(e.r); }
  }
  for (const p of predSpeakers) if (mapping[p] === undefined) mapping[p] = null;

  let misses = 0, falseAlarms = 0, confusion = 0, evaluatedRefFrames = 0;
  for (let t = 0; t < totalMs; t += stepMs) {
    if (ignored(t)) continue;
    const r = truthAt(t), p = predAt(t);
    if (r) evaluatedRefFrames++;
    if (r && p === null) misses++;
    else if (!r && p !== null) falseAlarms++;
    else if (r && p !== null && mapping[p] !== r) confusion++;
  }
  const der = evaluatedRefFrames ? (misses + falseAlarms + confusion) / evaluatedRefFrames : null;
  let majority = 0;
  for (const p of predSpeakers) majority += Math.max(0, ...truthSpeakers.map(r => overlap.get(p + '\u0000' + r) ?? 0));
  const purity = coSpeechFrames ? majority / coSpeechFrames : null;

  const turnAssignments = truthTurns.map(turn => {
    const counts = new Map();
    for (let t = turn.startMs; t < turn.endMs; t += stepMs) {
      const p = predAt(t);
      if (p !== null) counts.set(p, (counts.get(p) ?? 0) + 1);
    }
    const top = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0] ?? null;
    return { turnId: turn.id, truthSpeaker: turn.speaker, predictedSpeaker: top?.[0] ?? null, overlapFrames: top?.[1] ?? 0 };
  });
  let consistent = true;
  for (let i = 0; i < turnAssignments.length; i++) for (let j = i + 1; j < turnAssignments.length; j++) {
    const a = turnAssignments[i], b = turnAssignments[j];
    const sameTruth = a.truthSpeaker === b.truthSpeaker, samePred = a.predictedSpeaker === b.predictedSpeaker;
    if (a.predictedSpeaker === null || b.predictedSpeaker === null || sameTruth !== samePred) consistent = false;
  }
  const round = n => n === null ? null : Math.round(n * 1e6) / 1e6;
  return {
    der: round(der), purity: round(purity), predictedSpeakerCount: predSpeakers.length, predictedSpeakers: predSpeakers,
    mapping: Object.fromEntries(Object.entries(mapping).map(([k, v]) => [String(k), v])),
    missesFrames: misses, falseAlarmFrames: falseAlarms, confusionFrames: confusion,
    referenceSpeechFrames: refSpeechFrames, evaluatedReferenceSpeechFrames: evaluatedRefFrames, coSpeechFrames,
    frameStepMs: stepMs, collarMs, totalDurationMs: totalMs,
    consistentTurnAssignment: consistent, turnAssignments,
  };
}
