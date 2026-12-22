import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryLedger, MemoryService, resolveMemoryConfig } from '../dist/index.js';
import {
  cleanupHome, makeFakeCredentials, makeFakeSkills, makeFakeTools, makeTempHome, mountMemory, withEnv,
} from '../test-support/harness.mjs';

const T0 = '2026-05-01T12:00:00.000Z';

function makeService(config = {}, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-envelope-history-'));
  const ledger = new MemoryLedger(join(dir, 'memory.sqlite'));
  let now = new Date(T0);
  let nextId = 0;
  const idGenerator = options.idGenerator ?? ((prefix = 'id') => `${prefix}-${++nextId}`);
  const clock = options.clock ?? (() => now);
  const service = new MemoryService(ledger, resolveMemoryConfig(config), { clock, idGenerator });
  return {
    dir,
    file: join(dir, 'memory.sqlite'),
    ledger,
    service,
    setNow(value) { now = new Date(value); },
    dispose() {
      try { ledger.close(); } catch {}
      try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
    },
  };
}

const caller = { userId: 'owner', sessionId: 's1', projectId: 'proj-1', taskId: 's1:turn:1' };

function pageInput(overrides = {}) {
  return {
    schemaVersion: 1,
    sourceKind: 'web_page',
    sourceId: 'page-1',
    sourceLocator: 'https://example.test/article',
    chunks: [{ content: 'Alpha page content', locator: 'https://example.test/article#p1', language: 'en' }],
    ...overrides,
  };
}

test('duplicate active snapshot ingest reuses the envelope and evidence without new writes', async () => {
  const h = makeService();
  try {
    const input = pageInput();
    const first = await h.service.ingestEnvelope(input, caller);
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(first.reused, false);
    const before = await h.service.listEnvelopes(caller);
    assert.equal(before.length, 1);
    const evidenceBefore = await h.service.getEvidence(first.envelope.evidenceIds[0], caller, { scope: 'task' });
    assert.ok(evidenceBefore);
    const remembered = await h.service.rememberCandidate({
      kind: 'fact', content: 'Duplicate-safe candidate', scope: 'task', evidenceRefs: [first.envelope.evidenceIds[0]],
    }, caller);
    assert.equal(remembered.accepted, true, JSON.stringify(remembered));
    const commitmentBefore = await h.service.get(remembered.record.id, caller, { scope: 'task', includeHistory: true });
    assert.ok(commitmentBefore);
    const writesBefore = h.service.getStatus().storage.writesCommitted;

    h.setNow('2026-05-02T09:30:00.000Z');
    const duplicate = await h.service.ingestEnvelope(input, caller);
    assert.equal(duplicate.ok, true, JSON.stringify(duplicate));
    assert.equal(duplicate.reused, true);
    assert.equal(duplicate.envelope.id, first.envelope.id);
    assert.deepEqual(duplicate.envelope.evidenceIds, first.envelope.evidenceIds);
    assert.equal(duplicate.envelope.recordedAt, T0, 'reuse returns the original snapshot, not a new recordedAt');
    assert.deepEqual(duplicate.envelope, first.envelope);
    assert.deepEqual(await h.service.listEnvelopes(caller), before, 'no new envelope row is created');
    assert.equal(h.service.getStatus().storage.writesCommitted, writesBefore, 'reuse performs no ledger write');
    const evidenceAfter = await h.service.getEvidence(first.envelope.evidenceIds[0], caller, { scope: 'task' });
    assert.deepEqual(evidenceAfter, evidenceBefore, 'evidence rows are reused unchanged');
    assert.equal((await h.service.listEnvelopes(caller)).length, 1);
    const commitmentAfter = await h.service.get(remembered.record.id, caller, { scope: 'task', includeHistory: true });
    assert.ok(commitmentAfter);
    assert.equal(commitmentAfter.status, commitmentBefore.status);
    assert.equal(commitmentAfter.content, commitmentBefore.content);
    assert.equal(commitmentAfter.updatedAt, commitmentBefore.updatedAt);
    assert.equal(commitmentAfter.userConfirmed, commitmentBefore.userConfirmed);
    assert.deepEqual(commitmentAfter.evidenceRefs.map((ref) => ref.id), commitmentBefore.evidenceRefs.map((ref) => ref.id));
  } finally { h.dispose(); }
});
test('new snapshots for one source chain previousEnvelopeId and stale older versions without rewriting them', async () => {
  const h = makeService();
  try {
    const v1Input = pageInput({
      sourceId: 'page-chain',
      sourceLocator: 'https://example.test/chain/v1',
      sourceHash: 'hash-v1',
      chunks: [{ content: 'Version one content', locator: 'https://example.test/chain/v1#0' }],
    });
    const v1 = await h.service.ingestEnvelope(v1Input, caller);
    assert.equal(v1.ok, true, JSON.stringify(v1));
    assert.equal(v1.envelope.previousEnvelopeId, undefined);
    assert.equal(v1.envelope.stale, false);
    const v1Block = v1.envelope.blocks[0];
    const v1Evidence = await h.service.getEvidence(v1Block.evidenceId, caller, { scope: 'task' });
    assert.ok(v1Evidence);
    const remembered = await h.service.rememberCandidate({
      kind: 'fact', content: 'A candidate citing version one', scope: 'task', evidenceRefs: [v1Block.evidenceId],
    }, caller);
    assert.equal(remembered.accepted, true, JSON.stringify(remembered));
    const beforeCommitment = await h.service.get(remembered.record.id, caller, { scope: 'task', includeHistory: true });
    assert.ok(beforeCommitment);

    h.setNow('2026-05-02T00:00:00.000Z');
    const v2 = await h.service.ingestEnvelope(pageInput({
      sourceId: 'page-chain',
      sourceLocator: 'https://example.test/chain/v2',
      sourceHash: 'hash-v1',
      chunks: [{ content: 'Version two content', locator: 'https://example.test/chain/v2#0' }],
    }), caller);
    assert.equal(v2.ok, true, JSON.stringify(v2));
    assert.equal(v2.reused, false);
    assert.equal(v2.envelope.previousEnvelopeId, v1.envelope.id, 'a changed locator creates a version pointing at the previous one');
    assert.equal(v2.envelope.stale, false);
    assert.equal(v2.envelope.recordedAt, '2026-05-02T00:00:00.000Z');
    const old1 = await h.service.getEnvelope(v1.envelope.id, caller);
    assert.ok(old1, 'the old version stays readable by id');
    assert.equal(old1.stale, true);
    assert.equal(old1.staleReason, 'newer_snapshot');
    assert.deepEqual(old1.blocks, v1.envelope.blocks, 'old block content, ids and hashes are not rewritten');
    assert.equal(old1.sourceHash, 'hash-v1');
    assert.equal(old1.sourceLocator, 'https://example.test/chain/v1');
    assert.deepEqual(old1.evidenceIds, v1.envelope.evidenceIds);
    assert.deepEqual(await h.service.getEvidence(v1Block.evidenceId, caller, { scope: 'task' }), v1Evidence, 'old evidence is untouched');

    h.setNow('2026-05-03T00:00:00.000Z');
    const v3 = await h.service.ingestEnvelope(pageInput({
      sourceId: 'page-chain',
      sourceLocator: 'https://example.test/chain/v2',
      sourceHash: 'hash-v2',
      chunks: [{ content: 'Version two content', locator: 'https://example.test/chain/v2#0' }],
    }), caller);
    assert.equal(v3.ok, true, JSON.stringify(v3));
    assert.equal(v3.reused, false);
    assert.equal(v3.envelope.previousEnvelopeId, v2.envelope.id, 'a changed sourceHash alone creates the next version');
    const old2 = await h.service.getEnvelope(v2.envelope.id, caller);
    assert.equal(old2.stale, true);
    assert.equal(old2.staleReason, 'newer_snapshot');
    assert.equal(old2.sourceHash, 'hash-v1');
    assert.deepEqual((await h.service.getEnvelope(v1.envelope.id, caller)).blocks, v1.envelope.blocks);

    h.setNow('2026-05-04T00:00:00.000Z');
    const v4 = await h.service.ingestEnvelope(pageInput({
      sourceId: 'page-chain',
      sourceLocator: 'https://example.test/chain/v2',
      chunks: [{ content: 'Version four content', locator: 'https://example.test/chain/v2#0' }],
    }), caller);
    assert.equal(v4.ok, true, JSON.stringify(v4));
    assert.equal(v4.reused, false);
    assert.equal(v4.envelope.previousEnvelopeId, v3.envelope.id, 'a changed content hash alone creates the next version');
    assert.notEqual(v4.envelope.sourceHash, v3.envelope.sourceHash);
    const listed = await h.service.listEnvelopes(caller, { sourceId: 'page-chain' });
    assert.deepEqual(listed.map((env) => env.id), [v4.envelope.id, v3.envelope.id, v2.envelope.id, v1.envelope.id]);
    assert.deepEqual(listed.map((env) => env.stale), [false, true, true, true]);
    assert.deepEqual(listed.map((env) => env.previousEnvelopeId), [v3.envelope.id, v2.envelope.id, v1.envelope.id, undefined]);
    assert.equal((await h.service.getEnvelope(v3.envelope.id, caller)).staleReason, 'newer_snapshot');
    assert.equal((await h.service.getEnvelope(v1.envelope.id, caller)).staleReason, 'newer_snapshot');

    const afterCommitment = await h.service.get(remembered.record.id, caller, { scope: 'task', includeHistory: true });
    assert.ok(afterCommitment);
    assert.equal(afterCommitment.status, beforeCommitment.status);
    assert.equal(afterCommitment.content, beforeCommitment.content);
    assert.equal(afterCommitment.updatedAt, beforeCommitment.updatedAt);
    assert.equal(afterCommitment.userConfirmed, beforeCommitment.userConfirmed);
    assert.deepEqual(afterCommitment.evidenceRefs.map((ref) => ref.id), beforeCommitment.evidenceRefs.map((ref) => ref.id));

    const otherKind = await h.service.ingestEnvelope(pageInput({
      sourceKind: 'audio', sourceId: 'page-chain', sourceLocator: 'source://audio/page-chain', chunks: [{ content: 'Independent audio source' }],
    }), caller);
    assert.equal(otherKind.ok, true, JSON.stringify(otherKind));
    assert.equal(otherKind.envelope.previousEnvelopeId, undefined, 'a different sourceKind is not a version of the page source');
    assert.equal((await h.service.getEnvelope(v4.envelope.id, caller)).stale, false, 'the unrelated source stays active');
  } finally { h.dispose(); }
});
test('markEnvelopeStale is idempotent, preserves the first reason and content, and fails safely for invalid reasons or invisible ids', async () => {
  const h = makeService();
  try {
    const envResult = await h.service.ingestEnvelope(pageInput(), caller);
    assert.equal(envResult.ok, true, JSON.stringify(envResult));
    const env = envResult.envelope;
    assert.equal(typeof h.service.markEnvelopeStale, 'function');
    const remembered = await h.service.rememberCandidate({
      kind: 'fact', content: 'Stale-safe candidate', scope: 'task', evidenceRefs: [env.evidenceIds[0]],
    }, caller);
    assert.equal(remembered.accepted, true, JSON.stringify(remembered));
    const commitmentBefore = await h.service.get(remembered.record.id, caller, { scope: 'task', includeHistory: true });
    assert.ok(commitmentBefore);
    h.setNow('2026-05-02T00:00:00.000Z');
    const first = await h.service.markEnvelopeStale(env.id, 'source_removed', caller);
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(first.changed, true);
    assert.equal(first.stale, true);
    assert.equal(first.staleReason, 'source_removed');
    assert.equal(first.envelope.id, env.id);
    assert.equal(first.envelope.stale, true);
    assert.equal(first.envelope.staleReason, 'source_removed');
    assert.deepEqual(first.envelope.blocks, env.blocks);
    assert.equal(first.envelope.sourceHash, env.sourceHash);
    assert.equal(first.envelope.updatedAt, '2026-05-02T00:00:00.000Z');
    const staleRead = await h.service.getEnvelope(env.id, caller);
    assert.equal(staleRead.stale, true);
    assert.equal(staleRead.staleReason, 'source_removed');

    h.setNow('2026-05-03T00:00:00.000Z');
    const second = await h.service.markEnvelopeStale(env.id, 'source_changed', caller);
    assert.equal(second.ok, true, JSON.stringify(second));
    assert.equal(second.changed, false);
    assert.equal(second.stale, true);
    assert.equal(second.staleReason, 'source_removed');
    assert.deepEqual(second.envelope, staleRead);
    assert.deepEqual(await h.service.getEnvelope(env.id, caller), staleRead);
    const commitmentAfter = await h.service.get(remembered.record.id, caller, { scope: 'task', includeHistory: true });
    assert.ok(commitmentAfter);
    assert.equal(commitmentAfter.status, commitmentBefore.status);
    assert.equal(commitmentAfter.content, commitmentBefore.content);
    assert.equal(commitmentAfter.updatedAt, commitmentBefore.updatedAt);
    assert.equal(commitmentAfter.userConfirmed, commitmentBefore.userConfirmed);
    assert.deepEqual(commitmentAfter.evidenceRefs.map((ref) => ref.id), commitmentBefore.evidenceRefs.map((ref) => ref.id));

    const other = await h.service.ingestEnvelope(pageInput({ sourceId: 'page-2', sourceLocator: 'https://example.test/other' }), caller);
    assert.equal(other.ok, true, JSON.stringify(other));
    const invalidReasons = [undefined, null, 42, '', '   ', 'x'.repeat(257), 'line\nbreak'];
    for (const reason of invalidReasons) {
      const rejected = await h.service.markEnvelopeStale(other.envelope.id, reason, caller);
      assert.equal(rejected.ok, false, JSON.stringify({ reason, rejected }));
      assert.equal(typeof rejected.code, 'string');
      assert.equal(rejected.envelope, undefined);
      const read = await h.service.getEnvelope(other.envelope.id, caller);
      assert.equal(read.stale, false);
      assert.equal(read.staleReason, undefined);
    }
    const secret = 'sk-' + 'a'.repeat(24);
    const secretRejected = await h.service.markEnvelopeStale(other.envelope.id, secret, caller);
    assert.equal(secretRejected.ok, false);
    assert.equal(secretRejected.code, 'MEMORY_CONTENT_BLOCKED');
    assert.equal(JSON.stringify(secretRejected).includes(secret), false, 'the secret reason is not echoed back');

    const missing = await h.service.markEnvelopeStale('env_missing', 'source_removed', caller);
    assert.equal(missing.ok, false);
    assert.equal(missing.code, 'MEMORY_NOT_FOUND');
    assert.equal(missing.envelope, undefined);
    const invisibleCaller = { userId: 'other', sessionId: 's2', taskId: 's2:turn:1' };
    const invisible = await h.service.markEnvelopeStale(other.envelope.id, 'source_removed', invisibleCaller);
    assert.equal(invisible.ok, false);
    assert.equal(invisible.code, 'MEMORY_NOT_FOUND');
    assert.equal(invisible.reason, missing.reason, 'not found and not visible are indistinguishable');
    const invalidId = await h.service.markEnvelopeStale('', 'source_removed', caller);
    assert.equal(invalidId.ok, false);
    assert.equal(invalidId.code, 'MEMORY_NOT_FOUND');
    assert.equal((await h.service.getEnvelope(other.envelope.id, caller)).stale, false, 'failed calls never mutate');
  } finally { h.dispose(); }
});
test('same content from different source ids, locators or scopes stays independent corroboration', async () => {
  const h = makeService();
  try {
    const shared = {
      sourceHash: 'shared-content-hash',
      chunks: [{ content: 'Shared claim', locator: 'shared://claim#0', language: 'en' }],
    };
    const a = await h.service.ingestEnvelope(pageInput({ ...shared, sourceId: 'page-a', sourceLocator: 'https://example.test/a' }), caller);
    const b = await h.service.ingestEnvelope(pageInput({ ...shared, sourceId: 'page-b', sourceLocator: 'https://example.test/a' }), caller);
    const c = await h.service.ingestEnvelope(pageInput({ ...shared, sourceId: 'page-c', sourceLocator: 'https://example.test/c' }), caller);
    const d = await h.service.ingestEnvelope(pageInput({ ...shared, sourceId: 'page-a', sourceLocator: 'https://example.test/a', scope: 'session' }), caller);
    for (const result of [a, b, c, d]) {
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(result.reused, false);
    }
    assert.equal(new Set([a, b, c, d].map((result) => result.envelope.id)).size, 4, 'different sourceId, locator or scope gives distinct envelopes');
    assert.equal(new Set([a, b, c, d].map((result) => result.envelope.evidenceIds[0])).size, 4, 'corroborating evidence rows stay distinct');
    for (const result of [a, b, c, d]) {
      const env = await h.service.getEnvelope(result.envelope.id, caller);
      assert.equal(env.stale, false);
      assert.equal(env.retentionStatus, 'active');
      assert.equal(env.sourceHash, 'shared-content-hash');
      assert.equal(env.previousEnvelopeId, undefined);
      const evidence = await h.service.getEvidence(result.envelope.evidenceIds[0], caller, { scope: env.scope.type });
      assert.equal(evidence.excerpt, 'Shared claim');
      assert.equal(evidence.contentHash, result.envelope.blocks[0].contentHash);
    }
    assert.equal(b.envelope.sourceId, 'page-b');
    assert.equal(b.envelope.sourceLocator, a.envelope.sourceLocator, 'b differs from a only by sourceId');
    assert.equal(c.envelope.sourceId, 'page-c');
    assert.notEqual(c.envelope.sourceLocator, a.envelope.sourceLocator);
    assert.equal(d.envelope.sourceId, a.envelope.sourceId);
    assert.equal(d.envelope.sourceLocator, a.envelope.sourceLocator);
    assert.deepEqual(d.envelope.scope, { type: 'session', id: caller.sessionId });
    const taskOnly = { userId: 'owner', taskId: caller.taskId };
    const listedForTask = await h.service.listEnvelopes(taskOnly, { sourceKind: 'web_page' });
    assert.deepEqual(new Set(listedForTask.map((env) => env.id)), new Set([a.envelope.id, b.envelope.id, c.envelope.id]));
    assert.equal(await h.service.getEnvelope(d.envelope.id, taskOnly), undefined);
    assert.equal((await h.service.getEnvelope(d.envelope.id, caller)).id, d.envelope.id);
    assert.equal((await h.service.getEnvelope(a.envelope.id, caller)).stale, false, 'a same-id snapshot in another scope is not a new version');

    const moved = await h.service.ingestEnvelope(pageInput({ ...shared, sourceId: 'page-a', sourceLocator: 'https://example.test/a-moved' }), caller);
    assert.equal(moved.ok, true, JSON.stringify(moved));
    assert.equal(moved.reused, false);
    assert.notEqual(moved.envelope.id, a.envelope.id);
    assert.equal(moved.envelope.previousEnvelopeId, a.envelope.id, 'a changed locator is a new version of the same source');
    assert.notEqual(moved.envelope.evidenceIds[0], a.envelope.evidenceIds[0]);
    const oldEvidence = await h.service.getEvidence(a.envelope.evidenceIds[0], caller, { scope: 'task' });
    const newEvidence = await h.service.getEvidence(moved.envelope.evidenceIds[0], caller, { scope: 'task' });
    assert.equal(oldEvidence.contentHash, newEvidence.contentHash, 'same content remains independently evidenced');
    assert.notEqual(oldEvidence.id, newEvidence.id);
    assert.equal((await h.service.getEnvelope(a.envelope.id, caller)).stale, true);
    assert.equal((await h.service.getEnvelope(b.envelope.id, caller)).stale, false, 'other sources are not stale');
  } finally { h.dispose(); }
});
test('stale snapshots are never revived: re-ingesting same content creates a new version and restored old content also gets a new envelope', async () => {
  const h = makeService();
  try {
    const xInput = pageInput({
      sourceId: 'page-stale',
      sourceLocator: 'https://example.test/stale',
      chunks: [{ content: 'Old claim X', locator: 'https://example.test/stale#x' }],
    });
    const yInput = pageInput({
      sourceId: 'page-stale',
      sourceLocator: 'https://example.test/stale',
      chunks: [{ content: 'New claim Y', locator: 'https://example.test/stale#y' }],
    });
    const a = await h.service.ingestEnvelope(xInput, caller);
    assert.equal(a.ok, true, JSON.stringify(a));
    const marked = await h.service.markEnvelopeStale(a.envelope.id, 'source_removed', caller);
    assert.equal(marked.ok, true, JSON.stringify(marked));
    assert.equal(marked.changed, true);

    h.setNow('2026-05-02T00:00:00.000Z');
    const b = await h.service.ingestEnvelope(xInput, caller);
    assert.equal(b.ok, true, JSON.stringify(b));
    assert.equal(b.reused, false, 'a stale snapshot is not reused');
    assert.notEqual(b.envelope.id, a.envelope.id, 'the old row is not revived');
    assert.equal(b.envelope.previousEnvelopeId, a.envelope.id);
    assert.equal(b.envelope.stale, false);
    assert.equal(b.envelope.recordedAt, '2026-05-02T00:00:00.000Z');
    assert.notEqual(b.envelope.evidenceIds[0], a.envelope.evidenceIds[0]);
    const oldA = await h.service.getEnvelope(a.envelope.id, caller);
    assert.equal(oldA.stale, true);
    assert.equal(oldA.staleReason, 'source_removed', 'the first explicit stale reason is not overwritten');
    assert.deepEqual(oldA.blocks, a.envelope.blocks);
    assert.equal(oldA.sourceHash, a.envelope.sourceHash);
    assert.equal(oldA.evidenceIds[0], a.envelope.evidenceIds[0]);

    const bAgain = await h.service.ingestEnvelope(xInput, caller);
    assert.equal(bAgain.ok, true, JSON.stringify(bAgain));
    assert.equal(bAgain.reused, true, 'the fresh replacement is now the active reusable snapshot');
    assert.equal(bAgain.envelope.id, b.envelope.id);
    assert.equal((await h.service.listEnvelopes(caller, { sourceId: 'page-stale' })).length, 2);

    h.setNow('2026-05-03T00:00:00.000Z');
    const c = await h.service.ingestEnvelope(yInput, caller);
    assert.equal(c.ok, true, JSON.stringify(c));
    assert.equal(c.reused, false);
    assert.equal(c.envelope.previousEnvelopeId, b.envelope.id);
    assert.equal((await h.service.getEnvelope(b.envelope.id, caller)).staleReason, 'newer_snapshot');
    assert.equal((await h.service.getEnvelope(a.envelope.id, caller)).staleReason, 'source_removed');

    h.setNow('2026-05-04T00:00:00.000Z');
    const d = await h.service.ingestEnvelope(xInput, caller);
    assert.equal(d.ok, true, JSON.stringify(d));
    assert.equal(d.reused, false, 'restoring old content after a newer snapshot creates another envelope');
    assert.equal(new Set([a, b, c, d].map((result) => result.envelope.id)).size, 4);
    assert.equal(d.envelope.previousEnvelopeId, c.envelope.id);
    assert.equal(d.envelope.stale, false);
    assert.equal(d.envelope.blocks[0].contentHash, a.envelope.blocks[0].contentHash);
    assert.equal(new Set([a, b, c, d].map((result) => result.envelope.evidenceIds[0])).size, 4);
    assert.equal((await h.service.getEnvelope(c.envelope.id, caller)).stale, true);
    assert.equal((await h.service.getEnvelope(c.envelope.id, caller)).staleReason, 'newer_snapshot');
    assert.equal((await h.service.getEnvelope(a.envelope.id, caller)).staleReason, 'source_removed');
    assert.equal((await h.service.getEnvelope(b.envelope.id, caller)).stale, true);

    const dAgain = await h.service.ingestEnvelope(xInput, caller);
    assert.equal(dAgain.ok, true, JSON.stringify(dAgain));
    assert.equal(dAgain.reused, true);
    assert.equal(dAgain.envelope.id, d.envelope.id);
    const chain = await h.service.listEnvelopes(caller, { sourceId: 'page-stale' });
    assert.deepEqual(chain.map((env) => env.id), [d.envelope.id, c.envelope.id, b.envelope.id, a.envelope.id]);
    assert.deepEqual(chain.map((env) => env.previousEnvelopeId), [c.envelope.id, b.envelope.id, a.envelope.id, undefined]);
    assert.deepEqual(chain.map((env) => env.stale), [false, true, true, true]);
  } finally { h.dispose(); }
});
test('concurrent duplicate ingest of one active snapshot yields one envelope and one evidence set', async () => {
  const h = makeService();
  try {
    const input = pageInput();
    const [first, second] = await Promise.all([
      h.service.ingestEnvelope(input, caller),
      h.service.ingestEnvelope(input, caller),
    ]);
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(second.ok, true, JSON.stringify(second));
    assert.equal(first.reused !== second.reused, true, 'exactly one concurrent call creates the snapshot');
    assert.equal(first.envelope.id, second.envelope.id);
    assert.deepEqual(first.envelope.evidenceIds, second.envelope.evidenceIds);
    assert.equal((await h.service.listEnvelopes(caller)).length, 1);
  } finally { h.dispose(); }
});

test('ctx.copilotMemory exposes markEnvelopeStale through the host service seam without adding model tools', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const tools = makeFakeTools();
    const mounted = await mountMemory({ tools, skills: makeFakeSkills(), credentials: makeFakeCredentials() });
    try {
      const service = mounted.ctx.get('copilotMemory');
      assert.ok(service, 'ctx.copilotMemory is provided by the plugin');
      assert.equal(typeof service.markEnvelopeStale, 'function');
      const result = await service.ingestEnvelope(pageInput(), caller);
      assert.equal(result.ok, true, JSON.stringify(result));
      const marked = await service.markEnvelopeStale(result.envelope.id, 'source_removed', caller);
      assert.equal(marked.ok, true, JSON.stringify(marked));
      assert.equal(marked.changed, true);
      assert.equal(marked.envelope.stale, true);
      assert.equal((await service.getEnvelope(result.envelope.id, caller)).staleReason, 'source_removed');
      assert.deepEqual([...tools.tools.keys()].sort(), ['memory_get', 'memory_remember', 'memory_search']);
      assert.equal(tools.get('memory_ingest'), undefined, 'no new model tool is exposed');
    } finally {
      await mounted.dispose();
    }
  } finally {
    restore();
    cleanupHome(home);
  }
});
