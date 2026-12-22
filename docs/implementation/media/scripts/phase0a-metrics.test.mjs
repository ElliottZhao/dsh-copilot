import test from 'node:test';
import assert from 'node:assert/strict';
import { cer, wer, latinWordWer, cjkCer, diarizationMetrics } from './phase0a-metrics.mjs';

test('CER/WER ignore case, whitespace and punctuation but not content', () => {
  assert.equal(cer('你好，世界！', '你好世界'), 0);
  assert.equal(cer('abcd', 'abxd'), 0.25);
  assert.equal(wer('The quick brown fox.', 'the quick red fox'), 0.25);
  assert.equal(latinWordWer('你好 hello world', 'hello word'), 0.5);
  assert.equal(cjkCer('你好 world', '你号'), 0.5);
});

test('diarization maps anonymous labels to truth by overlap and ignores a boundary collar', () => {
  const truth = [{ id: 't1', speaker: 'SPK_A', startMs: 0, endMs: 1000 }, { id: 't2', speaker: 'SPK_B', startMs: 1500, endMs: 2500 }];
  const predicted = [{ start: 0.02, end: 1.04, speaker: 7 }, { start: 1.46, end: 2.5, speaker: 3 }];
  const m = diarizationMetrics(truth, predicted, { durationMs: 3000, collarMs: 100, stepMs: 10 });
  assert.equal(m.predictedSpeakerCount, 2);
  assert.equal(m.consistentTurnAssignment, true);
  assert.equal(m.mapping['7'], 'SPK_A');
  assert.equal(m.mapping['3'], 'SPK_B');
  assert.equal(m.der, 0);
  assert.equal(m.purity, 1);
});

test('diarization reports missed speech, false alarm and speaker confusion', () => {
  const truth = [{ id: 't1', speaker: 'SPK_A', startMs: 0, endMs: 1000 }, { id: 't2', speaker: 'SPK_B', startMs: 1500, endMs: 2500 }];
  const predicted = [{ start: 0, end: 1, speaker: 1 }, { start: 1.5, end: 2.5, speaker: 1 }, { start: 2.9, end: 3.0, speaker: 2 }];
  const m = diarizationMetrics(truth, predicted, { durationMs: 3000, collarMs: 0, stepMs: 10 });
  assert.equal(m.predictedSpeakerCount, 2);
  assert.equal(m.consistentTurnAssignment, false);
  assert.ok(m.der > 0.4 && m.der < 0.6, `unexpected DER ${m.der}`);
});
