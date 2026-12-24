import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import * as plugin from '../dist/index.js';
import { NapiMemoryModule } from '../dist/adapters/napi-memory-module.js';

function tempHome() { return mkdtempSync(join(tmpdir(), 'dsh-memory-bgjobs-host-')); }

const owner = {
  principal: { id: 'owner-console', kind: 'owner-console' },
  scopes: [{ kind: 'user', id: 'owner' }], isSubagent: false, roles: ['owner-console'],
};
let requestSequence = 0;
function ownerCtx() { return { actor: owner, purpose: 'maintenance', requestId: 'bg-jobs-host-' + (++requestSequence) }; }

async function waitFor(predicate, label, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('timed out waiting for ' + label);
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
}

function toolMessage(id, text) {
  return { id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } };
}
function event(seq, type, data, time = 1_700_000_000_000 + seq) { return { seq, time, type, data }; }
function emitTurn(ctx, sessionId, home, turn, text) {
  const session = { id: sessionId, header: { cwd: home } };
  ctx.emit('session/event', session, event(0, 'turn/start', { turn }));
  ctx.emit('session/event', session, event(1, 'user/message', toolMessage('u-' + sessionId, text)));
  ctx.emit('session/event', session, event(2, 'assistant/message', {
    turn, step: 1, message: { id: 'a-' + sessionId, role: 'assistant', content: [{ type: 'text', text: 'Recorded.' }], source: { kind: 'model' } },
  }));
  ctx.emit('session/event', session, event(3, 'turn/end', { turn, reason: { kind: 'completed' } }));
  return session;
}
function mutableClock(iso) { let value = iso; return { now: () => value, monotonicNowMs: () => 0, set(next) { value = next; } }; }
function sequentialIds() { let next = 0; return { next(prefix) { next += 1; return prefix + '_' + next; } }; }

test('default plugin drains consolidate and reflect locally without models, honestly degraded and never auto-confirming', async () => {
  const home = tempHome();
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  const ctx = new Context();
  ctx.provide('tools', { register() { return () => {}; } });
  ctx.provide('skills', { registerProvider(create) { create({ signal: new AbortController().signal, invalidate() {} }); return () => {}; } });
  const wrapped = { name: 'memory-background-local-test', apply: (inner) => plugin.apply(inner, { busyTimeoutMs: 300, readers: 2 }, {}) };
  const fiber = ctx.plugin(wrapped, {});
  await fiber;
  try {
    const module = ctx.get('copilotMemoryModule');
    assert.ok(module instanceof plugin.NapiMemoryModule);
    const sessionId = 'session-bg-local';
    const taskScope = { kind: 'task', id: sessionId + ':turn:1' };
    const remembered = await module.remember({ action: 'candidate', input: {
      content: 'Background consolidation cites Rust owned memory.', kind: 'fact', scope: taskScope, confidence: 0.8,
    } }, ownerCtx());
    await module.govern({ action: 'confirm', id: remembered.record.id, reason: 'confirmed for background test' }, ownerCtx());

    emitTurn(ctx, sessionId, home, 1, 'Background local consolidation should cite Rust owned memory.');

    const jobs = await waitFor(async () => {
      const result = await module.background({ action: 'list', limit: 20 }, ownerCtx());
      const listed = result.jobs ?? [];
      const consolidate = listed.find((job) => job.kind === 'consolidate');
      const reflect = listed.find((job) => job.kind === 'reflect');
      return consolidate?.status === 'completed' && reflect?.status === 'completed' ? listed : undefined;
    }, 'local background jobs to complete');

    const consolidate = jobs.find((job) => job.kind === 'consolidate');
    const reflect = jobs.find((job) => job.kind === 'reflect');
    const capture = jobs.find((job) => job.kind === 'capture');
    assert.equal(capture.status, 'pending', 'without MemoryModels capture work stays pending and is never claimed');
    assert.equal(consolidate.result.derived, true);
    assert.equal(consolidate.result.evidence, false);
    assert.equal(consolidate.result.active, false);
    assert.equal(consolidate.result.llmCalls, 0);
    assert.ok(consolidate.result.degraded.includes('llm-runtime-unavailable'));
    assert.ok(consolidate.result.citations.some((citation) => citation.memoryId === remembered.record.id));
    assert.ok(consolidate.result.summary.includes(remembered.record.id));
    assert.equal(reflect.result.mode, 'background');
    assert.equal(reflect.result.trigger, 'background');
    assert.equal(reflect.result.derived, true);
    assert.equal(reflect.result.evidence, false);
    assert.equal(reflect.result.active, false);
    assert.equal(reflect.result.budgetUsed.llmCalls, 0);
    assert.ok(reflect.result.degraded.includes('llm-runtime-unavailable'));
    assert.ok(reflect.result.citations.some((citation) => citation.memoryId === remembered.record.id));

    const active = await module.govern({ action: 'review', statuses: ['active'] }, ownerCtx());
    assert.equal((active.records ?? []).length, 1, 'background jobs never auto-confirm additional memory');
    const candidates = await module.govern({ action: 'review', statuses: ['candidate'] }, ownerCtx());
    assert.equal((candidates.records ?? []).length, 0);

    // Read the persisted background episode back through the public derived projection. The
    // background trigger reference is derived from the job id by the Rust domain pass.
    const reread = await module.reflect({
      query: 'Background local consolidation should cite Rust owned memory.',
      scope: taskScope,
      triggerRef: 'background:' + reflect.id,
    }, ownerCtx());
    assert.equal(reread.episodeId, reflect.result.episodeId, 'one background reflection episode is persisted and readable');
    assert.equal(reread.mode, 'background');
    assert.equal(reread.trigger, 'background');
    assert.equal(reread.status, 'completed');
    assert.equal(reread.derived, true);
    assert.equal(reread.evidence, false);
    assert.equal(reread.active, false);
    assert.ok(consolidate.result.artifactId, 'the completed background job projection carries the persisted artifact id');
    assert.equal(consolidate.result.created, true, 'the completed job reports the first persisted consolidation artifact');
  } finally {
    await fiber.dispose();
    if (previous === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previous;
    try { rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* Windows may keep SQLite handles briefly after disposal. */ }
  }
});

test('host MemoryModels synthesis is bounded, retried after failure and converges without auto-confirming', async () => {
  const home = tempHome();
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  const requests = [];
  const synthRequests = [];
  let synthCalls = 0;
  const models = {
    async extractCandidates(request) {
      requests.push(request);
      return { candidates: [{ content: 'The release checklist prefers Rust owned synthesis.', kind: 'preference', confidence: 0.9 }] };
    },
    async embed(request) {
      return { model: 'BAAI/bge-m3', vectors: request.texts.map(() => { const vector = new Array(1024).fill(0); vector[0] = 1; return vector; }) };
    },
    async rerank(request) { return { order: request.documents.map((_, index) => index) }; },
    async synthesize(request) {
      synthCalls += 1;
      synthRequests.push(request);
      if (synthCalls === 1) throw new Error('host model temporarily unavailable');
      return {
        text: 'Model ' + request.operation + ' summary citing ' + request.citations[0],
        model: 'fake-model', provider: 'fake-provider', inputTokens: 10, outputTokens: 5, totalTokens: 15,
      };
    },
  };
  const ctx = new Context();
  ctx.provide('tools', { register() { return () => {}; } });
  ctx.provide('skills', { registerProvider(create) { create({ signal: new AbortController().signal, invalidate() {} }); return () => {}; } });
  const wrapped = { name: 'memory-background-model-test', apply: (inner) => plugin.apply(inner, { busyTimeoutMs: 300, readers: 2 }, { models }) };
  const fiber = ctx.plugin(wrapped, {});
  await fiber;
  try {
    const module = ctx.get('copilotMemoryModule');
    const taskScope = { kind: 'task', id: 'session-bg-model:turn:1' };
    const seeded = await module.remember({ action: 'candidate', input: {
      content: 'Release checklist prefers Rust owned synthesis.', kind: 'fact', scope: taskScope, confidence: 0.8,
    } }, ownerCtx());
    await module.govern({ action: 'confirm', id: seeded.record.id, reason: 'seed active memory for synthesis' }, ownerCtx());
    emitTurn(ctx, 'session-bg-model', home, 1, 'The release checklist prefers Rust owned synthesis.');

    const jobs = await waitFor(async () => {
      const result = await module.background({ action: 'list', limit: 20 }, ownerCtx());
      const listed = result.jobs ?? [];
      const byKind = (kind) => listed.find((job) => job.kind === kind);
      return byKind('capture')?.status === 'completed' && byKind('consolidate')?.status === 'completed' && byKind('reflect')?.status === 'completed' ? listed : undefined;
    }, 'model-backed background jobs to converge', 20000);

    const consolidate = jobs.find((job) => job.kind === 'consolidate');
    const reflect = jobs.find((job) => job.kind === 'reflect');
    const capture = jobs.find((job) => job.kind === 'capture');
    assert.equal(capture.status, 'completed');
    assert.ok(consolidate.attempts >= 2, 'the failed synthesis attempt is retried by the Rust queue: ' + consolidate.attempts);
    assert.equal(consolidate.result.llmCalls, 1);
    assert.equal(consolidate.result.model, 'fake-model');
    assert.equal(consolidate.result.provider, 'fake-provider');
    assert.equal(consolidate.result.inputTokens, 10);
    assert.equal(consolidate.result.outputTokens, 5);
    assert.equal(consolidate.result.totalTokens, 15);
    assert.ok(consolidate.result.degraded.every((reason) => reason !== 'llm-runtime-unavailable'));
    assert.match(consolidate.result.summary, /^Model consolidate summary citing /);
    assert.equal(reflect.result.mode, 'background');
    assert.equal(reflect.result.budgetUsed.llmCalls, 1);
    assert.equal(reflect.result.budgetUsed.inputTokens, 10);
    assert.equal(reflect.result.budgetUsed.outputTokens, 5);
    assert.equal(reflect.result.budgetUsed.totalTokens, 15);
    assert.equal(reflect.result.budgetUsed.outcome, 'success');
    assert.match(reflect.result.synthesis, /^Model reflect summary citing /);

    assert.ok(synthCalls >= 3, 'one failed attempt plus successful consolidate and reflect synthesis: ' + synthCalls);
    const operations = synthRequests.map((request) => request.operation);
    assert.ok(operations.includes('consolidate'));
    assert.ok(operations.includes('reflect'));
    for (const request of synthRequests) {
      assert.ok(request.maxChars > 0 && request.maxChars <= 1200);
      assert.ok(request.sourceText.length > 0 && request.sourceText.length <= 8000);
      assert.ok(request.citations.length >= 1);
      assert.ok(request.citations.every((citation) => citation.includes('@')));
      assert.deepEqual(request.scopes, [{ kind: 'task', id: 'session-bg-model:turn:1' }]);
    }

    const active = await module.govern({ action: 'review', statuses: ['active'] }, ownerCtx());
    assert.equal((active.records ?? []).length, 1, 'model synthesis and capture only propose candidates, never auto-confirm the seeded active memory');
    const candidates = await module.govern({ action: 'review', statuses: ['candidate'] }, ownerCtx());
    assert.equal((candidates.records ?? []).length, 1);
  } finally {
    await fiber.dispose();
    if (previous === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previous;
    try { rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* Windows may keep SQLite handles briefly after disposal. */ }
  }
});

test('background-retention caps pending derived jobs, protects capture and duplicate claims stay exclusive', async () => {
  const home = tempHome();
  const clock = mutableClock('2026-12-24T10:00:00.000Z');
  const module = await NapiMemoryModule.open({ databasePath: join(home, 'memory.sqlite'), clock, ids: sequentialIds(), busyTimeoutMs: 500, readers: 2 });
  try {
    for (let index = 0; index < 35; index += 1) {
      await module.background({ action: 'enqueue', idempotencyKey: 'consolidate:cap:' + index, kind: 'consolidate', payload: { scope: 'all' } }, ownerCtx());
    }
    for (let index = 0; index < 2; index += 1) {
      await module.background({ action: 'enqueue', idempotencyKey: 'capture:cap:' + index, kind: 'capture', payload: { sessionId: 's' + index } }, ownerCtx());
    }
    const maintained = await module.maintain({ action: 'background-retention' }, ownerCtx());
    assert.equal(maintained.ok, true);
    assert.equal(maintained.action, 'background-retention');
    assert.equal(maintained.background.maxPendingPerKind, 32);
    assert.equal(maintained.background.terminalTtlDays, 7);
    assert.equal(maintained.background.excessPendingCancelled, 3);
    assert.equal(maintained.background.capturePendingRemaining, 2);

    const cancelled = await module.background({ action: 'list', statuses: ['cancelled'], kind: 'consolidate', limit: 100 }, ownerCtx());
    assert.equal(cancelled.jobs.length, 3);
    assert.ok(cancelled.jobs.every((job) => job.lastErrorCode === 'retention-cap-exceeded'));
    const pending = await module.background({ action: 'list', statuses: ['pending'], kind: 'consolidate', limit: 100 }, ownerCtx());
    assert.equal(pending.jobs.length, 32);
    const capture = await module.background({ action: 'list', statuses: ['pending'], kind: 'capture', limit: 100 }, ownerCtx());
    assert.equal(capture.jobs.length, 2, 'pending capture work is never capped or dropped while its envelope is needed');

    await module.background({ action: 'enqueue', idempotencyKey: 'reflect:exclusive', kind: 'reflect', payload: { scope: 'all' } }, ownerCtx());
    const [first, second] = await Promise.all([
      module.background({ action: 'claim', workerId: 'worker-a', leaseMs: 5000, kinds: ['reflect'], limit: 1 }, ownerCtx()),
      module.background({ action: 'claim', workerId: 'worker-b', leaseMs: 5000, kinds: ['reflect'], limit: 1 }, ownerCtx()),
    ]);
    const claimedIds = [...(first.jobs ?? []), ...(second.jobs ?? [])].map((job) => job.id);
    assert.equal(claimedIds.length, 1, 'a leased job is offered to exactly one worker');
  } finally {
    await module.close();
    try { rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* Windows may keep SQLite handles briefly. */ }
  }
});
