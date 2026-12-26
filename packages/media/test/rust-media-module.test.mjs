import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DomainError } from 'dsh-copilot-contracts';
import { MediaWorkerSupervisor, defaultMediaWorkerBinaryPath, methodPolicy } from '../dist/infrastructure/media-worker/index.js';
import { RustMediaModule } from '../dist/adapters/rust-media-module.js';

const fixture = fileURLToPath(new URL('../../../crates/dsh-copilot-media-worker/tests/fixtures/tiny-2s.mkv', import.meta.url));
const actor = { principal: { id: 'owner', kind: 'owner' }, scopes: [{ kind: 'session', id: 'session-1' }], isSubagent: false, roles: ['media-user'] };
function callCtx(inputs, requestId, extra = {}) {
  return { actor, purpose: 'tool', requestId, turnId: 'turn-1', inputs, imageCapability: 'supported', ...extra };
}
function grant(path) { return [{ kind: 'local_path', locator: path, hostPath: path, displayName: 'fixture' }]; }

test('RustMediaModule translates only through the worker port for open/overview/read/inspect and artifact pull', async () => {
  assert.ok(existsSync(defaultMediaWorkerBinaryPath()), 'test runner builds the real worker binary first');
  const dir = mkdtempSync(join(tmpdir(), 'dsh-rust-media-module-'));
  const source = join(dir, 'tiny.mkv');
  copyFileSync(fixture, source);
  const worker = new MediaWorkerSupervisor({ idleTimeoutMs: 0, stopGraceMs: 120, env: { DSH_MEDIA_DB_PATH: join(dir, 'media.sqlite') } });
  const module = new RustMediaModule(worker);
  try {
    const opened = await module.open({ source: { kind: 'local_path', locator: source } }, callCtx(grant(source), 'node-open-1'));
    assert.equal(opened.status, 'opened');
    assert.match(opened.mediaId, /^med_/);
    assert.equal(opened.contentHash.length, 64);
    const overview = await module.overview({ mediaId: opened.mediaId }, callCtx([], 'node-overview-1'));
    assert.equal(overview.mediaId, opened.mediaId);
    assert.equal(overview.durationMs, opened.durationMs);
    const read = await module.read({ mediaId: opened.mediaId, limit: 1 }, callCtx([], 'node-read-1'));
    assert.equal(read.returned, 1);
    assert.equal(read.items.length, 1);
    const inspectCtx = callCtx(grant(source), 'node-inspect-1');
    const inspected = await module.inspect({ mediaId: opened.mediaId, range: { startMs: 0, endMs: 1500 }, fps: 1, resolution: '80x60' }, inspectCtx);
    assert.equal(inspected.status, 'ok');
    assert.ok(inspected.frames.length > 0);
    assert.equal(inspected.imageDelivery, 'images');
    const ref = inspected.frames[0].artifact;
    const bytes = await module.pullInspectArtifact(ref, inspectCtx);
    assert.equal(bytes.length, ref.bytes);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), ref.sha256);
    assert.deepEqual([...bytes.subarray(0, 2)], [0xff, 0xd8]);
    assert.equal(JSON.stringify(inspected).includes(source), false, 'result must not leak absolute path');
  } finally { await worker.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('RustMediaModule maps authorization, cancellation and deadline failures to stable media DomainErrors', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-rust-media-errors-'));
  const source = join(dir, 'tiny.mkv');
  copyFileSync(fixture, source);
  const worker = new MediaWorkerSupervisor({ idleTimeoutMs: 0, stopGraceMs: 120, env: { DSH_MEDIA_DB_PATH: join(dir, 'media.sqlite') } });
  const module = new RustMediaModule(worker);
  try {
    await assert.rejects(module.open({ source: { kind: 'local_path', locator: source } }, callCtx([], 'node-denied-1')), (error) => error instanceof DomainError && error.code === 'MEDIA_SOURCE_UNAUTHORIZED');
    const opened = await module.open({ source: { kind: 'local_path', locator: source } }, callCtx(grant(source), 'node-open-2'));
    const before = await module.read({ mediaId: opened.mediaId }, callCtx([], 'node-read-before'));
    const controller = new AbortController(); controller.abort();
    await assert.rejects(module.read({ mediaId: opened.mediaId }, callCtx([], 'node-cancel-1', { signal: controller.signal })), (error) => error instanceof DomainError && error.code === 'MEDIA_CANCELLED');
    await assert.rejects(module.inspect({ mediaId: opened.mediaId }, callCtx([], 'node-timeout-1', { deadline: '2000-01-01T00:00:00.000Z' })), (error) => error instanceof DomainError && error.code === 'MEDIA_TIMEOUT');
    const after = await module.read({ mediaId: opened.mediaId }, callCtx([], 'node-read-after'));
    assert.equal(after.total, before.total, 'failed calls keep committed evidence intact');
    const searched = await module.search({ mediaId: opened.mediaId, query: 'x' }, callCtx([], 'node-search-1'));
    assert.equal(searched.mediaId, opened.mediaId);
    assert.equal(searched.status, 'no_hits');
    assert.equal(searched.effectiveMode, 'lexical');
    assert.deepEqual([...searched.degraded], ['embedding_not_configured']);
  } finally { await worker.close(); rmSync(dir, { recursive: true, force: true }); }
});


test('media method golden matches worker method policy and wire protocol versions on both ends', () => {
  const golden = JSON.parse(readFileSync(fileURLToPath(new URL('../../../crates/dsh-copilot-media-worker/tests/media-methods-v1.json', import.meta.url)), 'utf8'));
  assert.equal(golden.protocolVersion, 1);
  assert.equal(golden.schemaVersion, 2);
  assert.equal(golden.mediaContractVersion, 2);
  for (const entry of golden.methods) {
    const policy = methodPolicy(entry.name);
    assert.equal(policy.idempotent, entry.idempotent, entry.name + ' idempotent policy');
    assert.equal(policy.requiresIdempotencyKey, entry.requiresIdempotencyKey, entry.name + ' key policy');
  }
});

test('pullInspectArtifact carries the caller deadline or a bounded default host timeout', async () => {
  const calls = [];
  const worker = { async pullArtifact(ref, options) { calls.push({ ref, options }); return new Uint8Array(2); } };
  const module = new RustMediaModule(worker);
  const ref = { artifactId: 'frm_1', mediaType: 'image/jpeg', bytes: 2, sha256: '0'.repeat(64) };
  await module.pullInspectArtifact(ref, callCtx([], 'pull-deadline', { deadline: new Date(Date.now() + 5000).toISOString() }));
  assert.equal(calls[0].options.jobId, 'pull-deadline');
  assert.equal(calls[0].options.deadlineGraceMs, 250);
  assert.ok(calls[0].options.deadlineMs > 0 && calls[0].options.deadlineMs <= 5000);
  assert.equal(calls[0].options.hostTimeoutMs, undefined);
  await module.pullInspectArtifact(ref, callCtx([], 'pull-default'));
  assert.equal(calls[1].options.deadlineMs, undefined);
  assert.equal(calls[1].options.hostTimeoutMs, 120_000);
});
