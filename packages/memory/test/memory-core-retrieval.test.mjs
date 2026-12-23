import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { NapiMemoryModule } from '../dist/adapters/napi-memory-module.js';

const actor = {
  principal: { id: 'owner', kind: 'owner' },
  scopes: [{ kind: 'user', id: 'owner' }, { kind: 'project', id: 'proj-alpha' }, { kind: 'session', id: 'sess-alpha' }],
  isSubagent: false, roles: ['owner'],
};
const project = [{ kind: 'project', id: 'proj-alpha' }];
const ctx = (requestId = 'retrieval-test') => ({ actor, purpose: 'tool', requestId });
function tempDir(label) { return mkdtempSync(join(tmpdir(), `dsh-memory-retrieval-${label}-`)); }
function mutableClock(iso) { let value = iso; return { now: () => value, monotonicNowMs: () => 0, set(next) { value = next; } }; }
function sequentialIds() { let next = 0; return { next(prefix) { next += 1; return `${prefix}_${next}`; } }; }

function fakeModels(options = {}) {
  const calls = [];
  let model = options.model ?? 'fixed-embed-v1';
  let vectorOverride = null;
  let delayMs = options.embedDelayMs ?? 0;
  const table = new Map(Object.entries(options.table ?? {}));
  const models = {
    async extractCandidates() { throw new Error('not used by retrieval'); },
    async embed(request) {
      calls.push({ operation: 'embed', texts: [...request.texts] });
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
      return {
        model,
        vectors: request.texts.map((text) => vectorOverride ?? table.get(text) ?? [0, 0, 0]),
      };
    },
    async rerank(request) {
      calls.push({ operation: 'rerank', query: request.query, documents: [...request.documents] });
      return { order: options.order ?? [0, 1, 2, 3, 4, 5, 6, 7, 8, 9].slice(0, request.documents.length) };
    },
  };
  return { models, calls, setModel(next) { model = next; }, setVector(next) { vectorOverride = next; }, setDelay(next) { delayMs = next; } };
}

async function remember(module, content) {
  const result = await module.remember({ action: 'candidate', input: { content, kind: 'fact', scope: project[0], confidence: 0.8 } }, ctx('remember'));
  assert.equal(result.accepted, true);
  return result.record.id;
}

test('native recall performs real pinned sqlite-vec KNN and keeps model results behind the MemoryModels port', async () => {
  const dir = tempDir('vec');
  const dbPath = join(dir, 'memory.sqlite');
  const clock = mutableClock('2026-12-23T11:00:00.000Z');
  const fake = fakeModels({ table: {
    'alpha vector kernel': [1, 0, 0], 'beta vector kernel': [0.8, 0.6, 0],
    'unrelated lexical text': [0, 0, 1], 'semantic-only-probe': [1, 0, 0],
  } });
  const module = await NapiMemoryModule.open({ databasePath: dbPath, clock, ids: sequentialIds(), models: fake.models, embedding: { model: 'fixed-embed-v1', dimension: 3 } });
  const a = await remember(module, 'alpha vector kernel');
  const b = await remember(module, 'beta vector kernel');
  const c = await remember(module, 'unrelated lexical text');
  const nearest = await module.recall({ query: 'semantic-only-probe', scopes: project, limit: 2 }, ctx('vector-query'));
  assert.deepEqual(nearest.items.map((item) => item.id), [a, b]);
  assert.deepEqual(nearest.degraded, []);
  assert.equal(nearest.total, 3);
  const embedCalls = fake.calls.filter((entry) => entry.operation === 'embed');
  assert.equal(embedCalls.length, 2, 'one pending batch + one query embedding');
  assert.deepEqual(embedCalls[0].texts.sort(), ['alpha vector kernel', 'beta vector kernel', 'unrelated lexical text'].sort());
  assert.deepEqual(embedCalls[1].texts, ['semantic-only-probe']);
  assert.equal(fake.calls.some((entry) => entry.operation === 'rerank'), false, 'automatic non-deep recall never reranks');

  // A host model that silently switches models or dimensions is rejected, and local retrieval remains explicit.
  fake.setModel('other-model');
  const wrongModel = await module.recall({ query: 'alpha vector kernel', scopes: project }, ctx('wrong-model'));
  assert.equal(wrongModel.degraded.includes('embedding-model-mismatch'), true);
  assert.equal(wrongModel.items[0].id, a);
  fake.setModel('fixed-embed-v1'); fake.setVector([1, 0]);
  const wrongDimension = await module.recall({ query: 'alpha vector kernel', scopes: project }, ctx('wrong-dimension'));
  assert.equal(wrongDimension.degraded.includes('embedding-dimension-mismatch'), true);
  assert.equal(wrongDimension.items[0].id, a);
  fake.setVector(null);

  const verified = await module.maintain({ action: 'verify-index' }, ctx('verify'));
  assert.equal(verified.ok, true);
  await module.close();
  const raw = new DatabaseSync(dbPath);
  assert.equal(raw.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND sql LIKE '%USING vec0%'").get().n >= 1, true);
  assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM vector_entries').get().n, 3);
  raw.close();

  const mismatched = await NapiMemoryModule.open({ databasePath: dbPath, clock, ids: sequentialIds(), models: fake.models, embedding: { model: 'different-model', dimension: 3 } });
  const degraded = await mismatched.recall({ query: 'alpha vector kernel', scopes: project }, ctx('space-mismatch'));
  assert.equal(degraded.degraded.includes('embedding-space-mismatch'), true);
  assert.equal(degraded.items[0].id, a);
  await mismatched.close();
  rmSync(dir, { recursive: true, force: true });
});

test('native deep recall asks MemoryModels to rerank and validates the returned order', async () => {
  const dir = tempDir('rerank'); const dbPath = join(dir, 'memory.sqlite');
  const fake = fakeModels({ order: [1, 0] });
  const module = await NapiMemoryModule.open({ databasePath: dbPath, clock: mutableClock('2026-12-23T11:00:00.000Z'), ids: sequentialIds(), models: fake.models, rerank: { timeoutMs: 500 } });
  const a = await remember(module, 'rerankmark alpha');
  const b = await remember(module, 'rerankmark beta');
  const base = await module.recall({ query: 'rerankmark', scopes: project, limit: 2 }, ctx('base'));
  assert.deepEqual(base.items.map((item) => item.id).sort(), [a, b].sort());
  const deep = await module.recall({ query: 'rerankmark', scopes: project, limit: 2, deep: true }, ctx('deep'));
  assert.deepEqual(deep.items.map((item) => item.id), [base.items[1].id, base.items[0].id]);
  assert.equal(deep.reranked, true);
  assert.equal(deep.degraded.includes('deep-unavailable'), false);
  assert.equal(fake.calls.filter((entry) => entry.operation === 'rerank').length, 1);
  const noModel = await NapiMemoryModule.open({ databasePath: join(dir, 'plain.sqlite'), clock: mutableClock('2026-12-23T11:00:00.000Z'), ids: sequentialIds() });
  await noModel.close();
  await module.close(); rmSync(dir, { recursive: true, force: true });
});

test('automatic 800ms budget aborts slow model port calls and returns the local lexical result with an explicit degradation', async () => {
  const dir = tempDir('budget'); const dbPath = join(dir, 'memory.sqlite');
  const fake = fakeModels({ embedDelayMs: 1500 });
  const module = await NapiMemoryModule.open({ databasePath: dbPath, clock: mutableClock('2026-12-23T11:00:00.000Z'), ids: sequentialIds(), models: fake.models, embedding: { model: 'fixed-embed-v1', dimension: 3 } });
  const id = await remember(module, 'budgetmark lexical survives');
  const started = performance.now();
  const result = await module.recall({ query: 'budgetmark', scopes: project }, ctx('budget'));
  const elapsed = performance.now() - started;
  assert.equal(result.items[0].id, id);
  assert.equal(result.degraded.includes('vector-failed'), true);
  assert.equal(elapsed < 1800, true, `recall must not wait for the hanging port (${elapsed}ms)`);
  await module.close(); rmSync(dir, { recursive: true, force: true });
});

test('native forget cascades FTS vector and graph indexes and verification stays green', async () => {
  const dir = tempDir('forget'); const dbPath = join(dir, 'memory.sqlite');
  const fake = fakeModels({ table: { 'forgetmark alpha': [1, 0, 0], 'forgetmark beta': [0, 1, 0], 'forgetmark': [1, 0, 0] } });
  const module = await NapiMemoryModule.open({ databasePath: dbPath, clock: mutableClock('2026-12-23T11:00:00.000Z'), ids: sequentialIds(), models: fake.models, embedding: { model: 'fixed-embed-v1', dimension: 3 } });
  const a = await remember(module, 'forgetmark alpha');
  const b = await remember(module, 'forgetmark beta');
  assert.equal((await module.recall({ query: 'forgetmark', scopes: project }, ctx('before-forget'))).total, 2);
  const forgotten = await module.govern({ action: 'forget', id: a, reason: 'ticket 71 cascade' }, ctx('forget'));
  assert.equal(forgotten.ok, true); assert.equal(forgotten.deleted, true);
  const remaining = await module.recall({ query: 'forgetmark', scopes: project }, ctx('after-forget'));
  assert.equal(remaining.total, 1); assert.equal(remaining.items[0].id, b);
  const gone = await module.recall({ query: 'alpha', scopes: project }, ctx('alpha-gone'));
  assert.equal(gone.items.some((item) => item.id === a), false, 'deleted commitment must not be returned by FTS or vec0');
  assert.equal((await module.maintain({ action: 'verify-index' }, ctx('verify'))).ok, true);
  assert.equal((await module.maintain({ action: 'rebuild-index' }, ctx('rebuild'))).ok, true);
  assert.equal((await module.maintain({ action: 'verify-index' }, ctx('verify-again'))).ok, true);
  await module.close();
  const raw = new DatabaseSync(dbPath);
  assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM commitment_fts WHERE commitment_id = ?').get(a).n, 0);
  assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM commitment_fts').get().n, 1);
  assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM vector_entries WHERE commitment_id = ?').get(a).n, 0);
  assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM vector_entries').get().n, 1);
  assert.equal(raw.prepare("SELECT COUNT(*) AS n FROM graph_edges WHERE src_id = ? OR dst_id = ? OR dst_id = ?").get(a, a, 'evidence:' + a).n, 0);
  raw.close(); rmSync(dir, { recursive: true, force: true });
});

test('AbortSignal cancels a hanging MemoryModels call without waiting for its promise', async () => {
  const dir = tempDir('cancel-model'); const dbPath = join(dir, 'memory.sqlite');
  const fake = fakeModels({ embedDelayMs: 1500 });
  const module = await NapiMemoryModule.open({ databasePath: dbPath, clock: mutableClock('2026-12-23T11:00:00.000Z'), ids: sequentialIds(), models: fake.models, embedding: { model: 'fixed-embed-v1', dimension: 3 } });
  await remember(module, 'cancelmark lexical row');
  const controller = new AbortController();
  const started = performance.now();
  const pending = module.recall({ query: 'cancelmark', scopes: project }, { ...ctx('cancel-model'), signal: controller.signal });
  setTimeout(() => controller.abort(), 40);
  await assert.rejects(pending, (error) => error.code === 'CANCELLED');
  const elapsed = performance.now() - started;
  assert.equal(elapsed < 700, true, `cancellation must not wait for the hanging model promise (${elapsed}ms)`);
  await module.close(); rmSync(dir, { recursive: true, force: true });
});
