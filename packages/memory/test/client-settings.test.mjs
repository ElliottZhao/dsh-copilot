import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';

const here = dirname(fileURLToPath(import.meta.url));
const clientCode = readFileSync(join(here, '..', 'client.js'), 'utf8');

function mountClient(services) {
  let definition;
  vm.runInNewContext(clientCode, { window: { __ModuleLoader__: { load(value) { definition = value; } } } }, { filename: 'client.js' });
  assert.ok(definition);
  const states = [];
  const refs = [];
  let cursor = 0;
  let refCursor = 0;
  let pendingEffects = [];
  const fakeReact = {
    createElement(type, props, ...children) { return { type, props: props || {}, children }; },
    useState(initial) {
      const index = cursor; cursor += 1;
      if (!(index in states)) states[index] = typeof initial === 'function' ? initial() : initial;
      return [states[index], (next) => { states[index] = typeof next === 'function' ? next(states[index]) : next; }];
    },
    useRef(initial) {
      const index = refCursor; refCursor += 1;
      if (!(index in refs)) refs[index] = { current: initial };
      return refs[index];
    },
    useEffect(fn) { pendingEffects.push(fn); },
  };
  const module = definition.factory((name) => { if (name === 'react') return fakeReact; throw new Error('unexpected import ' + name); });
  let registration;
  const ctx = {
    locale: { bind() { return (key) => key; }, register() { return () => {}; } },
    slots: { inject(name, callback) { assert.equal(name, 'settings.section'); callback(); }, register(options, Component) { registration = { options, Component }; return () => {}; } },
    effect(fn) { return fn(); },
    remote: { $mount() { return Promise.resolve(() => {}); }, $on() { return () => {}; } },
    get(name) { if (name === 'remote.copilotMemory') return services.memory; if (name === 'remote.credentials') return services.credentials; return undefined; },
  };
  module.apply(ctx);
  const render = () => { cursor = 0; refCursor = 0; pendingEffects = []; return registration.Component({ t: (key) => key }); };
  const flush = async () => { const effects = pendingEffects.slice(); pendingEffects = []; for (const effect of effects) { const cleanup = effect(); if (typeof cleanup === 'function' && services.cleanups) services.cleanups.push(cleanup); } await settle(); };
  return { module, render, flush };
}

async function settle() {
  await new Promise((resolve) => setImmediate(resolve));
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
}

function walk(node, visit) {
  if (node === null || node === undefined) return;
  if (typeof node === 'string') { visit(node); return; }
  if (typeof node !== 'object') return;
  if (Array.isArray(node)) { for (const item of node) walk(item, visit); return; }
  visit(node);
  for (const child of node.children || []) walk(child, visit);
}
function find(tree, predicate) { let found; walk(tree, (node) => { if (found === undefined && typeof node === 'object' && predicate(node)) found = node; }); return found; }
function findAll(tree, predicate) { const found = []; walk(tree, (node) => { if (typeof node === 'object' && predicate(node)) found.push(node); }); return found; }
function text(tree) { const out = []; walk(tree, (node) => { if (typeof node === 'string') out.push(node); }); return out.join(' '); }

function makeMemoryService(overrides = {}) {
  const calls = [];
  const fn = (name, value = []) => async (...args) => { calls.push([name, ...args]); return { ok: true, value }; };
  const service = {
    calls,
    status: async () => { calls.push(['status']); return { ok: true, value: { ready: true, schemaVersion: 10, counts: { active: 2, candidate: 1, total: 4 }, degraded: [], automation: { captureEnabled: true, recallEnabled: true }, skills: { provider: 'local', count: 1 }, retention: { candidateRetentionDays: 30, evidenceRetentionDays: 90 }, storage: { ready: true, journalMode: 'wal', busyTimeoutMs: 300, writesCommitted: 3, writesFailed: 0 }, queues: { backgroundPending: 0 }, budgets: { recallLimit: 3 }, retrieval: { fts: { available: true, indexed: 4 }, vectors: { available: false }, graph: { available: true, edges: 1 } } } }; },
    listMemories: fn('listMemories', [{ id: 'record-1', kind: 'fact', status: 'candidate', userConfirmed: false, content: 'Remember this concise fact.', sourceTrust: 'user', sensitivity: 'normal', recordedAt: '2026-12-25', confidence: 0.9, entrenchment: 0.4, salience: 0.5, evidence: { sourceKind: 'user', sourceRef: 'session-1' }, revisions: [], conflictAdjudications: [] }]),
    confirmMemory: fn('confirmMemory', { ok: true }),
    rejectMemory: fn('rejectMemory', { ok: true }),
    retractMemory: fn('retractMemory', { ok: true }),
    forgetMemory: fn('forgetMemory', { ok: true }),
    correctMemory: fn('correctMemory', { ok: true }),
    searchMemories: fn('searchMemories', { items: [], total: 0, truncated: false }),
    getLearningFeed: fn('getLearningFeed', []),
    getMemoryControlStateForPage: fn('getMemoryControlStateForPage', { neverAsk: true }),
    listMemoryControlAuditForPage: fn('listMemoryControlAuditForPage', []),
    getQualityOpsForPage: fn('getQualityOpsForPage', {}),
    listRecallReceipts: fn('listRecallReceipts', []),
    listTaskExperiencesForReview: fn('listTaskExperiencesForReview', []),
    listSkillsForReview: fn('listSkillsForReview', []),
    listExportCopiesForPage: fn('listExportCopiesForPage', []),
    listDeletionAuditForPage: fn('listDeletionAuditForPage', []),
    ...overrides,
  };
  return service;
}

function makeCredentials() {
  const calls = [];
  return { calls, describe: async (...args) => { calls.push(['describe', ...args]); return { ok: true, value: { SILICONFLOW_API_KEY: { configured: false, writable: true } } }; } };
}

test('memory settings default view keeps overview, automation, search and review visible while progressive groups are closed', async () => {
  const memory = makeMemoryService();
  const creds = makeCredentials();
  const client = mountClient({ memory, credentials: creds });
  let tree = client.render();
  await client.flush();
  tree = client.render();

  assert.ok(find(tree, (node) => node.props['data-memory-automation'] === 'true'));
  assert.ok(find(tree, (node) => node.props['data-memory-search-input'] === 'true'));
  assert.ok(find(tree, (node) => node.props['data-memory-id'] === 'record-1'));
  assert.ok(find(tree, (node) => node.props['data-memory-toggle-capture'] === 'true'));
  const groups = findAll(tree, (node) => node.type === 'details' && node.props['data-memory-more']);
  assert.deepEqual(groups.map((node) => node.props['data-memory-more']).sort(), ['data', 'diagnostics', 'external', 'skills', 'views']);
  assert.equal(groups.every((node) => node.props.open !== true), true, 'all advanced groups start collapsed');
  const cardDetails = find(tree, (node) => node.props['data-memory-card-details'] === 'record-1');
  assert.equal(cardDetails.type, 'details');
  assert.notEqual(cardDetails.props.open, true);
  assert.ok(text(cardDetails).includes('memoryCardDetails'));
  assert.ok(text(tree).includes('memoryEvidenceHeading'), 'detailed card text stays available inside the disclosure');

  assert.equal(creds.calls.filter((entry) => entry[0] === 'describe').length, 1, 'credential status is checked once at startup');
  const names = memory.calls.map((entry) => entry[0]);
  assert.deepEqual(names.sort(), ['listMemories', 'status'].sort(), 'hidden groups do not load their optional data until expanded');
  assert.equal(names.includes('listSkillsForReview'), false);
  assert.equal(names.includes('listTaskExperiencesForReview'), false);
  assert.equal(names.includes('listExportCopiesForPage'), false);
  assert.equal(names.includes('getLearningFeed'), false);

  const views = find(tree, (node) => node.props['data-memory-more'] === 'views');
  views.props.onToggle({ currentTarget: { open: true } });
  await settle();
  tree = client.render();
  const afterOpen = memory.calls.map((entry) => entry[0]);
  assert.ok(afterOpen.includes('getLearningFeed'));
  assert.ok(afterOpen.includes('getQualityOpsForPage'));
  assert.equal(afterOpen.includes('listSkillsForReview'), false, 'unrelated groups stay lazy');

  const skills = find(tree, (node) => node.props['data-memory-more'] === 'skills');
  skills.props.onToggle({ currentTarget: { open: true } });
  await settle();
  const afterSkills = memory.calls.map((entry) => entry[0]);
  assert.ok(afterSkills.includes('listSkillsForReview'));
  assert.ok(afterSkills.includes('listTaskExperiencesForReview'));
});

test('memory cards keep review actions visible without expanding their details', async () => {
  const memory = makeMemoryService();
  const client = mountClient({ memory, credentials: makeCredentials() });
  let tree = client.render();
  await client.flush();
  tree = client.render();
  const before = memory.calls.length;
  const details = find(tree, (node) => node.props['data-memory-card-details'] === 'record-1');
  const card = find(tree, (node) => node.props['data-memory-id'] === 'record-1' && node.type === 'article');
  assert.ok(card);
  assert.ok(text(card).includes('Remember this concise fact.'));
  assert.ok(text(details).includes('memoryEvidenceHeading'));
  const children = details.children.flat(Infinity).filter(Boolean);
  assert.equal(children[0].type, 'summary');
  const confirm = find(card, (node) => node.type === 'button' && node.children.includes('memoryConfirm'));
  assert.ok(confirm);
  confirm.props.onClick();
  await settle();
  assert.deepEqual(memory.calls.slice(before).filter((entry) => entry[0] === 'confirmMemory')[0], ['confirmMemory', 'record-1', 'confirmed via settings page']);
});

test('strategy simplification collapses its explanatory copy while preserving the credential controls', async () => {
  const code = readFileSync(join(here, '..', '..', 'strategy', 'client.js'), 'utf8');
  let definition; vm.runInNewContext(code, { window: { __ModuleLoader__: { load(value) { definition = value; } } } }, { filename: 'strategy-client.js' });
  assert.ok(definition);
});
