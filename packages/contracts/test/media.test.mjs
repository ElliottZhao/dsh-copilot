import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { MEDIA_CONTRACT_VERSION, MEDIA_INSPECT_MODALITIES, MEDIA_SEARCH_MODES } from '../dist/media.js';

const golden = JSON.parse(readFileSync(new URL('../golden/v1.json', import.meta.url), 'utf8'));

test('media contract exposes its independent version and bounded media vocabulary', () => {
  assert.equal(MEDIA_CONTRACT_VERSION, 2);
  assert.deepEqual([...MEDIA_SEARCH_MODES], ['lexical', 'hybrid', 'semantic']);
  assert.deepEqual([...MEDIA_INSPECT_MODALITIES], ['frames', 'audio']);
});

test('reconnaissance DTO golden is additive, carries field provenance and reserves all eight observation kinds', () => {
  assert.deepEqual([...golden.enumValues.MediaReconStatus].sort(), ['complete', 'deferred_budget', 'partial', 'queued', 'running', 'unavailable']);
  assert.deepEqual([...golden.enumValues.MediaReconObservationKind].sort(), [
    'audio_tag', 'frame', 'frame_observation', 'ocr_text', 'scene', 'speaker', 'subtitle_text', 'transcript',
  ]);
  assert.deepEqual([...golden.enumValues.MediaReconBasis].sort(), ['inferred', 'observed']);
  assert.deepEqual([...golden.enumValues.MediaReconVerification].sort(), ['audio_confirmed', 'frame_confirmed', 'unconfirmed']);
  assert.deepEqual([...golden.enumValues.MediaReconSourceStream].sort(), ['audio', 'metadata', 'subtitle', 'unknown', 'video']);
  for (const reason of ['explicit_request', 'gate_unavailable', 'no_audio', 'no_video', 'analyzer_unavailable', 'timeout', 'analysis_failed', 'partial']) {
    assert.ok(golden.enumValues.MediaReconReason.includes(reason), 'missing recon reason: ' + reason);
  }
  assert.equal(golden.versions.media, 2, '#59 changed the default open/overview semantics and indexing state, so the media contract version is bumped to 2');
  assert.equal(golden.methods.MediaModule.length, 5);
  assert.equal(golden.samples.MediaOpenRequest.recon, true);
  assert.equal(golden.samples.MediaOverviewRequest.recon, true);
  for (const sampleName of ['MediaOpenResult', 'MediaOverviewResult']) {
    const sample = golden.samples[sampleName];
    assert.equal(typeof sample.reconJobId, 'string', sampleName + ' carries the recon job reference');
    assert.equal(sample.reconnaissance.status, 'partial');
    assert.equal(sample.reconnaissance.notice.provenance, 'system');
    assert.equal(sample.reconnaissance.limits.policyVersion, 1);
    assert.ok(sample.reconnaissance.sampled.audioWindows[0].endMs - sample.reconnaissance.sampled.audioWindows[0].startMs <= 8000);
    assert.ok(sample.reconnaissance.observations.length > 0);
    assert.ok(sample.reconnaissance.observations.every((observation) => Array.isArray(observation.evidenceIds) && observation.evidenceIds.length > 0));
    assert.equal(sample.reconnaissance.observations[0].text.provenance, 'untrusted_media');
    assert.equal(sample.reconnaissance.coverageUnknown, true);
  }
  const text = golden.samples.MediaReconText;
  assert.equal(typeof text.value, 'string');
  assert.equal(typeof text.provenance, 'string');
  const limits = golden.samples.MediaReconLimits;
  assert.equal(limits.maxAudioMs, 30000);
  assert.equal(limits.used.observations, 2);
  assert.deepEqual(limits.quota, {
    turn: { audioMs: 60000, frames: 8, jobs: 3, media: 3 },
    session: { audioMs: 180000, frames: 24, speechCalls: 20, jobs: 10 },
  });
  assert.deepEqual(golden.samples.MediaReconnaissance.deferredMediaIds, ['media-2']);
  assert.equal(golden.samples.MediaReconSampled.sampledAudioMs, 8000);
  assert.equal(golden.samples.MediaReconObservation.verification, 'audio_confirmed');
  assert.equal('summary' in golden.samples.MediaReconnaissance, false, 'reconnaissance never persists a free-text summary');
});

test('recon settings, opt-out and admin DTOs are additive, synced and never add a model-facing tool', () => {
  assert.deepEqual([...golden.enumValues.MediaReconAdminAction].sort(), ['cancel', 'set-preference', 'status']);
  assert.ok(golden.methods.MediaAdministration.includes('recon'), 'MediaAdministration exposes the host-only recon admin action');
  assert.equal(golden.methods.MediaModule.length, 5, 'recon adds no sixth model-facing use case');
  assert.doesNotMatch(JSON.stringify(golden.methods.MediaModule), /recon/i);
  assert.equal(golden.samples.MediaOpenRequest.reconOptOut, false);
  assert.equal(golden.samples.MediaOverviewRequest.reconOptOut, false);
  const status = golden.samples.MediaRuntimeStatus;
  assert.deepEqual(Object.keys(status.recon).sort(), ['activeJobs', 'effectiveEnabled', 'gatePassed', 'preference', 'queuedJobs', 'reason']);
  const admin = golden.samples.MediaReconAdminResult;
  assert.equal(admin.ok, true);
  assert.equal(typeof admin.preference, 'boolean');
  assert.equal(typeof admin.gatePassed, 'boolean');
  assert.equal(typeof admin.effectiveEnabled, 'boolean');
  assert.ok(Array.isArray(admin.cancelledJobIds));
  assert.equal(typeof admin.activeJobs, 'number');
  assert.equal(typeof admin.queuedJobs, 'number');
  assert.equal(golden.samples.MediaReconAdminRequest.action, 'set-preference');
  assert.equal(typeof golden.samples.MediaReconAdminRequest.enabled, 'boolean');
  assert.equal(typeof golden.samples.MediaReconRuntimeState.effectiveEnabled, 'boolean');
  assert.equal('summary' in admin, false, 'recon administration never carries media content or a summary');
});
