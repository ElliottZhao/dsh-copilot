import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DomainError } from 'dsh-copilot-contracts';
import { MediaWorkerSupervisor, defaultMediaWorkerBinaryPath } from '../dist/infrastructure/media-worker/index.js';
import { RustMediaAdministration } from '../dist/adapters/rust-media-administration.js';
import { RustMediaModule } from '../dist/adapters/rust-media-module.js';

const manifestPath = fileURLToPath(new URL('../model-manifest.json', import.meta.url));
const fixture = fileURLToPath(new URL('../../../crates/dsh-copilot-media-worker/tests/fixtures/tiny-2s.mkv', import.meta.url));
const actor = { principal: { id: 'owner', kind: 'owner' }, scopes: [{ kind: 'session', id: 'session-1' }], isSubagent: false, roles: ['media-admin'] };
const target = { provider: 'fake-host', model: 'fixture-classifier' };

function adminCtx(requestId, extra = {}) { return { actor, purpose: 'admin', requestId, ...extra }; }
function toolCtx(requestId, source) {
  return { actor: { ...actor, roles: ['media-user'] }, purpose: 'tool', requestId, turnId: 'turn-1', inputs: [{ kind: 'local_path', locator: source, hostPath: source, displayName: 'fixture' }], imageCapability: 'supported' };
}

function embeddingModel() {
  const base = {
    id: 'node-fake-embed', version: '1', model: 'fixture-embed', modelVersion: 'v1', modelSha256: null,
    dimension: 4, textVersion: 'test-text-v1', dtype: 'f32', provider: 'fake-host', backend: 'cpu', batchSize: 4,
  };
  const { batchSize: _batchSize, ...identity } = base;
  const ordered = Object.fromEntries(Object.keys(identity).sort().map((key) => [key, identity[key]]));
  const embeddingKey = createHash('sha256').update(JSON.stringify(ordered), 'utf8').digest('hex');
  return { ...base, embeddingKey };
}
const MODEL = embeddingModel();
function vectorFor(text) { return text.toLowerCase().includes('music') ? [1, 0, 0, 0] : [0, 1, 0, 0]; }

class FakeHostInfer {
  constructor() {
    this.calls = [];
    this.mode = 'ok';
    this.signals = [];
    this.abortObserved = [];
    this.started = Promise.resolve();
  }
  async infer(request, ctx) {
    this.calls.push(request);
    this.signals.push(ctx.signal);
    if (this.mode === 'throw') throw new Error('provider exploded with secret-token');
    if (this.mode === 'unsupported') throw new DomainError('UNSUPPORTED', 'this provider has no such operation');
    if (this.mode === 'oversize') return { output: { blob: 'x'.repeat(300 * 1024) } };
    if (this.mode === 'invalid') {
      return { output: { analyzer: { id: 'fake-tagger', version: '1', model: 'fixture' }, labels: [{ label: 'Music', score: 0.9, startMs: 0, endMs: 999999 }] } };
    }
    if (this.mode === 'hang') {
      let resolveStarted;
      this.started = new Promise((resolve) => { resolveStarted = resolve; });
      let aborted = false;
      ctx.signal?.addEventListener('abort', () => {
        aborted = true;
        this.abortObserved.push(request.operation);
      });
      resolveStarted();
      await new Promise((_, reject) => {
        const fail = () => reject(new DomainError('CANCELLED', 'host inference cancelled'));
        if (ctx.signal?.aborted) fail();
        else ctx.signal?.addEventListener('abort', fail, { once: true });
      });
      if (!aborted) throw new Error('unreachable');
    }
    if (request.operation === 'classify') {
      return {
        output: {
          analyzer: { id: 'node-fake-tagger', version: '1', model: 'fixture-classifier' },
          labels: [
            { label: 'Music', score: 0.9, startMs: 0, endMs: 1000 },
            { label: 'Dog', score: 0.3, startMs: 500, endMs: 1500 },
          ],
        },
        usage: { inputTokens: 12, outputTokens: 7 },
      };
    }
    if (request.operation === 'embed') {
      const texts = request.input.texts;
      return { output: { model: MODEL, vectors: texts.map((text) => vectorFor(text)) } };
    }
    if (request.operation === 'complete') {
      return {
        output: {
          analyzer: { id: 'node-fake-diarizer', version: '1', model: 'fixture-diarization' },
          segments: [
            { startMs: 0, endMs: 1200, speakerId: 'cluster-a', confidence: 0.8 },
            { startMs: 500, endMs: 1500, speakerId: 'cluster-b' },
          ],
        },
      };
    }
    throw new DomainError('UNSUPPORTED', 'unsupported operation');
  }
}

function makeWorker(dir, hostInfer) {
  return new MediaWorkerSupervisor({
    idleTimeoutMs: 0,
    stopGraceMs: 120,
    env: { DSH_MEDIA_DB_PATH: join(dir, 'media.sqlite'), DSH_MEDIA_MODEL_MANIFEST: manifestPath },
    ...(hostInfer === undefined ? {} : { hostInfer }),
  });
}

test('real worker with a fake HostInfer port drives tags, embedding rebuild, truthful status and hybrid search', async () => {
  assert.ok(existsSync(defaultMediaWorkerBinaryPath()), 'test runner builds the real worker binary first');
  const dir = mkdtempSync(join(tmpdir(), 'dsh-host-infer-node-'));
  const source = join(dir, 'tiny.mkv');
  copyFileSync(fixture, source);
  const fake = new FakeHostInfer();
  const worker = makeWorker(dir, { port: fake, target });
  const admin = new RustMediaAdministration(worker);
  const module = new RustMediaModule(worker);
  try {
    const status = await admin.runtime({ action: 'status' }, adminCtx('node-status-1'));
    assert.equal(status.tagAvailable, true);
    assert.equal(status.semanticSearchAvailable, true);
    assert.equal(status.detail.capabilities.semanticSearch, true);
    assert.equal(status.detail.capabilities.soundMusicLabels, true);
    assert.equal(status.detail.tag.configured, true);
    // Omitting `operations` declares only classify + embed: `complete` (diarization) is opt-in.
    assert.equal(status.detail.diarization.configured, false, 'complete is not advertised unless explicitly declared');
    assert.equal(status.detail.capabilities.speakerDiarization, false);
    assert.equal(status.detail.diarization.route, 'host-infer');
    assert.equal(JSON.stringify(status).includes(dir), false, 'status must not leak paths');

    const opened = await module.open({ source: { kind: 'local_path', locator: source } }, toolCtx('node-open-1', source));
    assert.equal(opened.status, 'opened');
    await assert.rejects(admin.analyze({ action: 'rerun', target: 'speakers', mediaId: opened.mediaId }, adminCtx('node-default-speakers')), (error) => error instanceof DomainError && error.code === 'MEDIA_NOT_INSTALLED');
    const analyzed = await admin.analyze({ action: 'rerun', target: 'tags', mediaId: opened.mediaId }, adminCtx('node-tags-1'));
    assert.equal(analyzed.ok, true);
    assert.equal(analyzed.status, 'complete');
    assert.equal(analyzed.task.kind, 'tag_analysis');
    assert.equal(fake.calls.length, 1);
    const classify = fake.calls[0];
    assert.equal(classify.operation, 'classify');
    assert.deepEqual(classify.target, target, 'the host-chosen target reaches the port unchanged');
    assert.equal(classify.input.task, 'media_tag');
    assert.equal(classify.input.mediaId, opened.mediaId);
    assert.equal(typeof classify.input.hostPath, 'string');
    assert.equal(typeof classify.timeoutMs, 'number');
    const read = await module.read({ mediaId: opened.mediaId, modalities: ['audio_event', 'music'], limit: 10 }, toolCtx('node-read-1', source));
    const labels = read.items.filter((item) => item.kind === 'sound_label' || item.kind === 'music_label');
    assert.equal(labels.length, 2);
    assert.ok(labels.some((item) => item.kind === 'music_label' && item.text.includes('Music')));
    assert.ok(labels.some((item) => item.kind === 'sound_label' && item.text.includes('Dog')));

    const reused = await admin.analyze({ action: 'rerun', target: 'tags', mediaId: opened.mediaId }, adminCtx('node-tags-2'));
    assert.equal(reused.status, 'complete');
    assert.equal(reused.message, 'reused completed tag analysis');
    assert.equal(fake.calls.filter((call) => call.operation === 'classify').length, 1, 'warm reuse never calls the host classifier again');

    const missing = await admin.index({ mediaId: opened.mediaId, index: 'embedding', action: 'status' }, adminCtx('node-embed-status-1'));
    assert.equal(missing.state, 'missing');
    const rebuilt = await admin.index({ mediaId: opened.mediaId, index: 'embedding', action: 'rebuild' }, adminCtx('node-embed-rebuild-1'));
    assert.equal(rebuilt.ok, true, JSON.stringify(rebuilt));
    assert.equal(rebuilt.state, 'ready');
    assert.equal(rebuilt.rebuilt, true);
    const rebuildCall = fake.calls.find((call) => call.input.task === 'media_embedding');
    assert.equal(rebuildCall.operation, 'embed');
    assert.deepEqual(rebuildCall.target, target);
    assert.deepEqual([...rebuildCall.input.texts].sort(), ['Dog', 'Music']);
    const ready = await admin.index({ mediaId: opened.mediaId, index: 'embedding', action: 'status' }, adminCtx('node-embed-status-2'));
    assert.equal(ready.state, 'ready');

    const search = await module.search({ mediaId: opened.mediaId, query: 'Music', mode: 'hybrid' }, toolCtx('node-search-1', source));
    assert.equal(search.effectiveMode, 'hybrid', JSON.stringify(search));
    assert.deepEqual(search.degraded, []);
    assert.equal(search.retrieval.queryEmbedded, true);
    assert.equal(search.retrieval.semanticCandidates, 1);
    assert.equal(search.embeddingIndex.state, 'ready');
    assert.equal(search.hits[0].text, 'Music');
    assert.equal(search.hits[0].semanticCosine, 1);
    assert.match(search.hits[0].matchReason, /hybrid/);
    const queryCall = fake.calls.find((call) => call.input.task === 'media_query_embedding');
    assert.equal(queryCall.operation, 'embed');
    assert.deepEqual(queryCall.input.texts, ['Music']);
    assert.deepEqual(queryCall.target, target);
  } finally {
    await worker.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('real worker without an explicit HostInfer port stays unconfigured and never fabricates tags or embeddings', async () => {
  assert.ok(existsSync(defaultMediaWorkerBinaryPath()), 'test runner builds the real worker binary first');
  const dir = mkdtempSync(join(tmpdir(), 'dsh-host-infer-unconfigured-'));
  const source = join(dir, 'tiny.mkv');
  copyFileSync(fixture, source);
  const worker = makeWorker(dir, undefined);
  const admin = new RustMediaAdministration(worker);
  const module = new RustMediaModule(worker);
  try {
    const status = await admin.runtime({ action: 'status' }, adminCtx('node-unconfigured-status'));
    assert.equal(status.tagAvailable, false);
    assert.equal(status.semanticSearchAvailable, false);
    assert.equal(status.detail.capabilities.semanticSearch, false);
    assert.equal(status.detail.capabilities.soundMusicLabels, false);
    assert.equal(status.detail.tag.configured, false);
    assert.equal(status.detail.diarization.configured, false);
    assert.equal(status.detail.capabilities.speakerDiarization, false);
    const opened = await module.open({ source: { kind: 'local_path', locator: source } }, toolCtx('node-unconfigured-open', source));
    await assert.rejects(admin.analyze({ action: 'rerun', target: 'tags', mediaId: opened.mediaId }, adminCtx('node-unconfigured-tags')), (error) => error instanceof DomainError && error.code === 'MEDIA_NOT_INSTALLED');
    await assert.rejects(admin.analyze({ action: 'rerun', target: 'speakers', mediaId: opened.mediaId }, adminCtx('node-unconfigured-speakers')), (error) => error instanceof DomainError && error.code === 'MEDIA_NOT_INSTALLED');
    await assert.rejects(admin.analyze({ action: 'rerun', target: 'diarization', mediaId: opened.mediaId }, adminCtx('node-unconfigured-diarization')), (error) => error instanceof DomainError && error.code === 'MEDIA_NOT_INSTALLED');
    const rebuild = await admin.index({ mediaId: opened.mediaId, index: 'embedding', action: 'rebuild' }, adminCtx('node-unconfigured-rebuild'));
    assert.equal(rebuild.ok, false);
    assert.equal(rebuild.rebuilt, false);
    assert.equal(rebuild.state, 'missing');
    assert.match(rebuild.message, /host inference port/);
    const search = await module.search({ mediaId: opened.mediaId, query: 'needle', mode: 'hybrid' }, toolCtx('node-unconfigured-search', source));
    assert.equal(search.effectiveMode, 'lexical');
    assert.ok(search.degraded.includes('embedding_not_configured'));
    const read = await module.read({ mediaId: opened.mediaId, modalities: ['audio_event', 'music'], limit: 10 }, toolCtx('node-unconfigured-read', source));
    assert.equal(read.items.filter((item) => item.kind === 'sound_label' || item.kind === 'music_label').length, 0, 'no fabricated tag evidence without a port');
  } finally {
    await worker.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('fake HostInfer failures, invalid output, cancellation and deadline map to honest codes without fake evidence', async () => {
  assert.ok(existsSync(defaultMediaWorkerBinaryPath()), 'test runner builds the real worker binary first');
  const dir = mkdtempSync(join(tmpdir(), 'dsh-host-infer-failures-'));
  const source = join(dir, 'tiny.mkv');
  copyFileSync(fixture, source);
  const fake = new FakeHostInfer();
  const worker = makeWorker(dir, { port: fake, target });
  const admin = new RustMediaAdministration(worker);
  const module = new RustMediaModule(worker);
  try {
    const opened = await module.open({ source: { kind: 'local_path', locator: source } }, toolCtx('node-failure-open', source));
    const labels = async () => (await module.read({ mediaId: opened.mediaId, modalities: ['audio_event', 'music'], limit: 10 }, toolCtx('node-failure-read', source))).items.filter((item) => item.kind === 'sound_label' || item.kind === 'music_label');

    fake.mode = 'throw';
    await assert.rejects(admin.analyze({ action: 'rerun', target: 'tags', mediaId: opened.mediaId }, adminCtx('node-failure-throw')), (error) => error instanceof DomainError && error.code === 'HOST_PORT_FAILED');
    assert.equal((await labels()).length, 0);
    fake.mode = 'unsupported';
    await assert.rejects(admin.analyze({ action: 'rerun', target: 'tags', mediaId: opened.mediaId }, adminCtx('node-failure-unsupported')), (error) => error instanceof DomainError && error.code === 'MEDIA_NOT_IMPLEMENTED');
    assert.equal((await labels()).length, 0);
    fake.mode = 'invalid';
    await assert.rejects(admin.analyze({ action: 'rerun', target: 'tags', mediaId: opened.mediaId }, adminCtx('node-failure-invalid')), (error) => error instanceof DomainError && error.code === 'MEDIA_ANALYSIS_FAILED');
    assert.equal((await labels()).length, 0);
    fake.mode = 'oversize';
    await assert.rejects(admin.analyze({ action: 'rerun', target: 'tags', mediaId: opened.mediaId }, adminCtx('node-failure-oversize')), (error) => error instanceof DomainError && error.code === 'MEDIA_BUDGET_EXCEEDED');
    assert.equal((await labels()).length, 0, 'oversize host inference results are rejected before they can become evidence');
    assert.ok(fake.calls.filter((call) => call.operation === 'classify').length >= 3, 'each failure reached the host port honestly');

    // Cancellation: aborting the host call must reach the fake port through worker inferCancel.
    fake.mode = 'hang';
    const controller = new AbortController();
    const pending = admin.analyze({ action: 'rerun', target: 'tags', mediaId: opened.mediaId }, adminCtx('node-failure-cancel', { signal: controller.signal }));
    const signalsBefore = fake.signals.length;
    await new Promise((resolve) => { const timer = setInterval(() => { if (fake.signals.length > signalsBefore) { clearInterval(timer); resolve(); } }, 5); });
    await fake.started;
    controller.abort();
    await assert.rejects(pending, (error) => error instanceof DomainError && error.code === 'MEDIA_CANCELLED');
    const abortDeadline = Date.now() + 3000;
    while (!fake.abortObserved.includes('classify') && Date.now() < abortDeadline) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(fake.abortObserved.includes('classify'), 'worker inferCancel must abort the host port signal');
    assert.equal((await labels()).length, 0);

    // Deadline: a hanging host port hits the worker inference deadline and maps to MEDIA_TIMEOUT.
    const deadlineCtx = adminCtx('node-failure-deadline', { deadline: new Date(Date.now() + 250).toISOString() });
    await assert.rejects(admin.analyze({ action: 'rerun', target: 'tags', mediaId: opened.mediaId }, deadlineCtx), (error) => error instanceof DomainError && error.code === 'MEDIA_TIMEOUT');
    assert.equal((await labels()).length, 0);

    // The worker stays healthy after cancellation/deadline and succeeds once the port recovers.
    fake.mode = 'ok';
    const recovered = await admin.analyze({ action: 'rerun', target: 'tags', mediaId: opened.mediaId }, adminCtx('node-failure-recovered'));
    assert.equal(recovered.status, 'complete');
    assert.equal((await labels()).length, 2);
  } finally {
    await worker.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('per-operation hostInfer declaration keeps semantic availability truthful when only classify is offered', async () => {
  assert.ok(existsSync(defaultMediaWorkerBinaryPath()), 'test runner builds the real worker binary first');
  const dir = mkdtempSync(join(tmpdir(), 'dsh-host-infer-classify-only-'));
  const source = join(dir, 'tiny.mkv');
  copyFileSync(fixture, source);
  const fake = new FakeHostInfer();
  const worker = makeWorker(dir, { port: fake, target, operations: ['classify'] });
  const admin = new RustMediaAdministration(worker);
  const module = new RustMediaModule(worker);
  try {
    const status = await admin.runtime({ action: 'status' }, adminCtx('node-classify-only-status'));
    assert.equal(status.tagAvailable, true);
    assert.equal(status.semanticSearchAvailable, false, 'no embed operation was declared');
    assert.equal(status.detail.capabilities.soundMusicLabels, true);
    assert.equal(status.detail.capabilities.semanticSearch, false);
    assert.equal(status.detail.tag.configured, true);
    assert.equal(status.detail.diarization.configured, false, 'complete was not declared');
    assert.equal(status.detail.capabilities.speakerDiarization, false);
    const opened = await module.open({ source: { kind: 'local_path', locator: source } }, toolCtx('node-classify-only-open', source));
    const analyzed = await admin.analyze({ action: 'rerun', target: 'tags', mediaId: opened.mediaId }, adminCtx('node-classify-only-tags'));
    assert.equal(analyzed.status, 'complete');
    assert.ok(fake.calls.every((call) => call.operation === 'classify'));
    const rebuild = await admin.index({ mediaId: opened.mediaId, index: 'embedding', action: 'rebuild' }, adminCtx('node-classify-only-rebuild'));
    assert.equal(rebuild.ok, false);
    assert.equal(rebuild.state, 'missing');
    assert.match(rebuild.message, /host inference port/);
    const search = await module.search({ mediaId: opened.mediaId, query: 'Music', mode: 'hybrid' }, toolCtx('node-classify-only-search', source));
    assert.equal(search.effectiveMode, 'lexical');
    assert.ok(search.degraded.includes('embedding_not_configured'));
    assert.equal(fake.calls.some((call) => call.operation === 'embed'), false, 'the worker must not call an undeclared embed operation');
  } finally {
    await worker.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

const fakeWorkerPath = fileURLToPath(new URL('../fixtures/fake-media-worker.mjs', import.meta.url));
function fakeHostInferWorker(mode, port) {
  return new MediaWorkerSupervisor({
    binaryPath: process.execPath, workerArgs: [fakeWorkerPath], env: { FAKE_MODE: mode },
    idleTimeoutMs: 0, stopGraceMs: 120, handshakeTimeoutMs: 10_000, hostInfer: { port, target },
  });
}

test('host inference uses the host-issued CallCtx snapshot when the worker tampers with actor and purpose', async () => {
  const seen = [];
  const port = { async infer(request, ctx) { seen.push({ request, ctx }); return { output: { ok: true } }; } };
  const worker = fakeHostInferWorker('host-infer-tamper', port);
  try {
    const hostActor = { principal: { id: 'real-user', kind: 'user' }, scopes: [{ kind: 'project', id: 'proj-real' }], isSubagent: false, roles: ['user'] };
    const requestId = 'host-request-1';
    const result = await worker.request('test.effect', { ctx: { actor: hostActor, purpose: 'tool', requestId } }, { idempotencyKey: 'tamper-1' });
    assert.deepEqual(result.infer.output, { ok: true });
    assert.equal(seen.length, 1);
    assert.deepEqual(seen[0].ctx.actor, hostActor, 'worker-supplied actor/purpose are ignored');
    assert.equal(seen[0].ctx.purpose, 'tool');
    assert.equal(seen[0].ctx.requestId, requestId);
    assert.equal(seen[0].ctx.signal.aborted, false, 'the host still provides the live signal');
  } finally {
    await worker.close();
  }
});

test('host inference fails closed when the worker claims a context not issued by the host', async () => {
  const seen = [];
  const port = { async infer(request, ctx) { seen.push(ctx); return { output: { ok: true } }; } };
  const worker = fakeHostInferWorker('host-infer-unknown', port);
  try {
    const result = await worker.request('test.effect', { ctx: { actor, purpose: 'admin', requestId: 'known-host-request' } }, { idempotencyKey: 'unknown-1' });
    assert.equal(result.fail.code, 'FORBIDDEN');
    assert.equal(seen.length, 0, 'a forged requestId never reaches the host inference port');
  } finally {
    await worker.close();
  }
});

test('real worker with an explicit HostInfer port runs anonymous speaker diarization via complete', async () => {
  assert.ok(existsSync(defaultMediaWorkerBinaryPath()), 'test runner builds the real worker binary first');
  const dir = mkdtempSync(join(tmpdir(), 'dsh-host-infer-diarization-'));
  const source = join(dir, 'tiny.mkv');
  copyFileSync(fixture, source);
  const fake = new FakeHostInfer();
  const worker = makeWorker(dir, { port: fake, target, operations: ['complete'] });
  const admin = new RustMediaAdministration(worker);
  const module = new RustMediaModule(worker);
  try {
    const status = await admin.runtime({ action: 'status' }, adminCtx('node-diar-status'));
    assert.equal(status.detail.diarization.configured, true);
    assert.equal(status.detail.capabilities.speakerDiarization, true);
    assert.equal(status.detail.diarization.route, 'host-infer');
    const opened = await module.open({ source: { kind: 'local_path', locator: source } }, toolCtx('node-diar-open', source));
    const analyzed = await admin.analyze({ action: 'rerun', target: 'speakers', mediaId: opened.mediaId }, adminCtx('node-diar-analyze'));
    assert.equal(analyzed.status, 'complete');
    assert.equal(analyzed.task.kind, 'speaker_diarization');
    assert.equal(fake.calls.filter((call) => call.operation === 'complete').length, 1);
    const completeCall = fake.calls.find((call) => call.operation === 'complete');
    assert.equal(completeCall.input.task, 'media_diarization');
    assert.equal(completeCall.input.schemaVersion, 1);
    const read = await module.read({ mediaId: opened.mediaId, modalities: ['speaker'], limit: 10 }, toolCtx('node-diar-read', source));
    const turns = read.items.filter((item) => item.kind === 'speaker_turn');
    assert.equal(turns.length, 2);
    assert.deepEqual(turns.map((item) => item.speakerId).sort(), ['SPEAKER_01', 'SPEAKER_02']);
    const again = await admin.analyze({ action: 'rerun', target: 'diarization', mediaId: opened.mediaId }, adminCtx('node-diar-analyze-2'));
    assert.equal(again.status, 'complete');
    assert.equal(again.message, 'reused completed speaker diarization');
    assert.equal(fake.calls.filter((call) => call.operation === 'complete').length, 1, 'warm reuse does not invoke the host port again');
  } finally {
    await worker.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('forged parent request ids are rejected without leaking inference slots or timers (S-R4-11)', async () => {
  const seen = [];
  const port = { async infer(request, ctx) { seen.push({ request, ctx }); return { output: { ok: true } }; } };
  const worker = fakeHostInferWorker('host-infer-unknown-burst', port);
  try {
    for (let index = 1; index <= 16; index += 1) {
      const result = await worker.request('test.effect', { ctx: { actor, purpose: 'tool', requestId: `burst-host-${index}` } }, { idempotencyKey: `unknown-burst-${index}` });
      assert.equal(result.fail.code, 'FORBIDDEN', `forged request ${index} must be rejected without reaching the port`);
    }
    assert.equal(seen.length, 0, 'no forged parent request id reaches the host inference port');
    // The 17th inference has a valid worker-issued parent request id and must still be accepted:
    // the 16 rejected frames must not have consumed the bounded pending-inference slots.
    const valid = await worker.request('test.effect', { ctx: { actor, purpose: 'tool', requestId: 'burst-valid-host' } }, { idempotencyKey: 'unknown-burst-valid' });
    assert.deepEqual(valid.infer.output, { ok: true });
    assert.equal(seen.length, 1);
    assert.equal(seen[0].ctx.requestId, 'burst-valid-host');
    assert.equal(worker.state, 'ready');
    // Give any leaked 50ms timer a chance to fire; the worker must still be healthy afterwards.
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(worker.state, 'ready');
  } finally {
    await worker.close();
  }
});

test('host-issued CallCtx deadline governs the supervisor inference timeout, not worker frame claims (S-R4-13)', async () => {
  const seen = [];
  const port = {
    infer(request, ctx) {
      const entry = { request, ctx, aborted: false };
      seen.push(entry);
      return new Promise((_, reject) => {
        ctx.signal?.addEventListener('abort', () => { entry.aborted = true; reject(new DomainError('CANCELLED', 'host inference cancelled')); }, { once: true });
      });
    },
  };
  const worker = fakeHostInferWorker('host-infer-slow-claim', port);
  try {
    const deadline = new Date(Date.now() + 120).toISOString();
    const started = Date.now();
    const result = await Promise.race([
      worker.request('test.effect', { ctx: { actor, purpose: 'tool', requestId: 'slow-claim-host', deadline } }, { idempotencyKey: 'slow-claim-1' }),
      new Promise((_, reject) => { setTimeout(() => reject(new Error('supervisor ignored the host-issued deadline')), 1500).unref?.(); }),
    ]);
    const elapsed = Date.now() - started;
    assert.equal(result.fail.code, 'DEADLINE_EXCEEDED', 'the host deadline aborts the inference even though the worker frame claimed 60s');
    assert.ok(elapsed < 1500, `timeout followed the host deadline (elapsed=${elapsed}ms)`);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].ctx.deadline, deadline, 'the port receives the host-issued deadline');
    assert.equal(seen[0].aborted, true, 'the supervisor aborts the port signal when the host deadline expires');
    assert.equal(worker.state, 'ready');
  } finally {
    await worker.close();
  }
});
