import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import * as plugin from '../dist/index.js';

function tempHome() { return mkdtempSync(join(tmpdir(), 'dsh-memory-models-host-')); }

const owner = {
  principal: { id: 'owner-console', kind: 'owner-console' },
  scopes: [{ kind: 'user', id: 'owner' }], isSubagent: false, roles: ['owner-console'],
};
let requestSequence = 0;
function ownerCtx() { return { actor: owner, purpose: 'maintenance', requestId: 'models-host-' + (++requestSequence) }; }

async function waitFor(predicate, label) {
  const deadline = Date.now() + 7000;
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('timed out waiting for ' + label);
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
}

function toolMessage(id, text, source = { kind: 'user' }) {
  return { id, role: source.kind === 'user' ? 'user' : 'assistant', content: [{ type: 'text', text }], source };
}

function event(seq, type, data, time = 1_700_000_000_000 + seq) { return { seq, time, type, data }; }

test('default plugin drains a Rust capture job through a host MemoryModels port as candidates only', async () => {
  const home = tempHome();
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  const requests = [];
  const embedCalls = [];
  const rerankCalls = [];
  const models = {
    async extractCandidates(request) {
      requests.push(request);
      return { candidates: [
        { content: 'The release checklist prefers Rust-owned validation.', kind: 'preference', confidence: 0.9 },
        { content: '   ', kind: 'fact' },
      ] };
    },
    async embed(request) {
      embedCalls.push(request.texts);
      return { model: 'BAAI/bge-m3', vectors: request.texts.map(() => { const vector = new Array(1024).fill(0); vector[0] = 1; return vector; }) };
    },
    async rerank(request) {
      rerankCalls.push(request.documents);
      return { order: request.documents.map((_, index) => request.documents.length - 1 - index) };
    },
  };
  const ctx = new Context();
  ctx.provide('tools', { register(tool) { void tool; return () => {}; } });
  let provider;
  ctx.provide('skills', { registerProvider(create) { provider = create({ signal: new AbortController().signal, invalidate() {} }); return () => { provider = undefined; }; } });
  // A wrapper plugin lets Cordis own effects while passing host-only runtime ports to the default entry.
  const wrapped = { name: 'memory-model-host-test', apply: (inner) => plugin.apply(inner, { busyTimeoutMs: 300, readers: 2 }, { models }) };
  const fiber = ctx.plugin(wrapped, {});
  await fiber;
  try {
    const module = ctx.get('copilotMemoryModule');
    assert.ok(module instanceof plugin.NapiMemoryModule);
    assert.ok(provider, 'the default plugin mounted its skill provider');

    const session = { id: 'session-model-host', header: { cwd: home } };
    ctx.emit('session/event', session, event(0, 'turn/start', { turn: 1 }));
    ctx.emit('session/event', session, event(1, 'user/message', toolMessage('u-models', 'Remember the release checklist prefers Rust-owned validation.')));
    ctx.emit('session/event', session, event(2, 'assistant/message', {
      turn: 1, step: 1, message: { id: 'a-models', role: 'assistant', content: [{ type: 'text', text: 'Noted the release checklist preference.' }], source: { kind: 'model' } },
    }));
    ctx.emit('session/event', session, event(3, 'turn/end', { turn: 1, reason: { kind: 'completed' } }));

    const candidates = await waitFor(async () => {
      const result = await module.govern({ action: 'review', statuses: ['candidate'] }, ownerCtx());
      return result.records?.length ? result.records : undefined;
    }, 'default plugin model extraction candidate');
    assert.equal(candidates.length, 1, 'empty and duplicate/invalid model proposals are rejected by Rust');
    assert.equal(candidates[0].content, 'The release checklist prefers Rust-owned validation.');
    assert.equal(candidates[0].status, 'candidate');
    const active = await module.govern({ action: 'review', statuses: ['active'] }, ownerCtx());
    assert.equal((active.records ?? []).length, 0, 'capture never activates a commitment without governance');
    assert.equal(requests.length, 1);
    assert.match(requests[0].sourceText, /Rust-owned validation/);
    assert.deepEqual(requests[0].scopes, [{ kind: 'task', id: 'session-model-host:turn:1' }]);

    const jobs = await waitFor(async () => {
      const listed = (await module.background({ action: 'list', limit: 20 }, ownerCtx())).jobs;
      const consolidate = listed.find((job) => job.kind === 'consolidate');
      const reflect = listed.find((job) => job.kind === 'reflect');
      return consolidate?.status === 'completed' && reflect?.status === 'completed' ? listed : undefined;
    }, 'consolidate/reflect jobs to complete');
    assert.equal(jobs.find((job) => job.kind === 'capture')?.status, 'completed');
    // This host models port has no synthesize method, so Rust completes the derived jobs on its
    // deterministic local path and honestly marks the missing synthesis instead of faking LLM output.
    const completedConsolidate = jobs.find((job) => job.kind === 'consolidate');
    const completedReflect = jobs.find((job) => job.kind === 'reflect');
    assert.equal(completedConsolidate.result.derived, true);
    assert.equal(completedConsolidate.result.active, false);
    assert.equal(completedReflect.result.mode, 'background');
    assert.equal(completedReflect.result.active, false);
    assert.ok(['no-context-llm-skipped', 'llm-runtime-unavailable'].some((reason) => completedReflect.result.degraded.includes(reason)));
    assert.ok(jobs.every((job) => job.payload.envelopeId), 'production jobs point at the captured Rust envelope');

    // The napi extraction method now calls the host port (it no longer throws Unsupported).
    const extracted = await module.extractCandidates({
      sourceText: 'A directly requested extraction input.', sourceKind: 'session_log', scopes: [{ kind: 'task', id: 'session-model-host:turn:1' }],
    }, { actor: owner, purpose: 'maintenance', requestId: 'direct-extract' });
    assert.equal(extracted.candidates.length, 2);
    assert.equal(requests.length, 2);
    assert.equal(requests[1].sourceText, 'A directly requested extraction input.');

    // With only a host MemoryModels port, the default plugin also enables the Rust embedding and
    // explicit-deep rerank orchestration using its built-in non-secret embedding-space defaults.
    const scope = { kind: 'task', id: 'session-model-host:turn:1' };
    const modelActor = { ...owner, scopes: [{ kind: 'user', id: 'owner' }, scope] };
    const modelCtx = (id) => ({ actor: modelActor, purpose: 'tool', requestId: id });
    await module.govern({ action: 'confirm', id: candidates[0].id, reason: 'confirmed for model orchestration test' }, modelCtx('confirm-model-candidate'));
    const second = await module.remember({ action: 'candidate', input: { content: 'The release checklist also prefers explicit deep reranking.', kind: 'fact', scope, confidence: 0.8 } }, modelCtx('remember-second'));
    assert.equal(second.accepted, true);
    await module.govern({ action: 'confirm', id: second.record.id, reason: 'confirmed second model test candidate' }, modelCtx('confirm-second'));
    const shallow = await module.recall({ query: 'release checklist', scopes: [scope], statuses: ['active'], limit: 2 }, modelCtx('default-embed-recall'));
    assert.equal(shallow.items.length, 2);
    assert.ok(embedCalls.length >= 1, 'the host MemoryModels port is called for the default embedding space');
    assert.equal(embedCalls[0].length >= 2, true);
    assert.equal(rerankCalls.length, 0, 'automatic recall must not rerank');
    const deep = await module.recall({ query: 'release checklist', scopes: [scope], statuses: ['active'], limit: 2, deep: true }, modelCtx('default-rerank-recall'));
    assert.equal(deep.reranked, true);
    assert.equal(rerankCalls.length, 1);
    assert.deepEqual(deep.items.map((item) => item.id), shallow.items.map((item) => item.id).reverse());
  } finally {
    await fiber.dispose();
    if (previous === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previous;
    try { rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* Windows can keep SQLite handles briefly after disposal. */ }
  }
});
