import './admit-provisioned-patch.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';
const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
function loadClient() { const code = readFileSync(join(root, 'client.js'), 'utf8'); let definition; const sandbox = { window: { __ModuleLoader__: { load(def) { definition = def; } } } }; vm.runInNewContext(code, sandbox, { filename: 'client.js' }); assert.ok(definition); return definition; }
function renderFiveViews(definition, fakeService) {
  const states = []; let cursor = 0; let effectsRan = false;
  const fakeReact = {
    createElement(type, props, ...children) { return { type, props: props || {}, children }; },
    useState(initial) { const index = cursor; cursor += 1; if (!(index in states)) states[index] = typeof initial === 'function' ? initial() : initial; const set = (next) => { states[index] = typeof next === 'function' ? next(states[index]) : next; }; return [states[index], set]; },
    useEffect(effect) { if (!effectsRan) { effectsRan = true; effect(); } },
  };
  const module = definition.factory((name) => { if (name === 'react') return fakeReact; throw new Error('unexpected client import: ' + name); });
  let slotRegistration;
  const ctx = {
    locale: { bind() { return (key) => key; }, register() { return () => {}; } },
    remote: { $mount() { return Promise.resolve(() => {}); } },
    slots: { inject(_name, cb) { cb(); }, register(options, Component) { slotRegistration = { options, Component }; return () => {}; } },
    effect(fn) { return fn(); },
    get(key) { return key === 'remote.copilotMemory' ? fakeService : undefined; },
  };
  module.apply(ctx);
  const render = () => { cursor = 0; return slotRegistration.Component({ t: (key, values) => key + (values ? ' ' + Object.keys(values).map((name) => String(values[name])).join(' ') : '') }); };
  const walk = (node, visit) => { if (node === null || node === undefined || typeof node !== 'object') return; if (Array.isArray(node)) { for (const item of node) walk(item, visit); return; } visit(node); for (const child of node.children || []) walk(child, visit); };
  const find = (tree, predicate) => { let found; walk(tree, (node) => { if (found === undefined && predicate(node)) found = node; }); return found; };
  const findAll = (tree, predicate) => { const found = []; walk(tree, (node) => { if (predicate(node)) found.push(node); }); return found; };
  const text = (tree) => { const parts = []; walk(tree, (node) => { for (const child of node.children || []) if (typeof child === 'string') parts.push(child); }); return parts.join(' '); };
  return { render, find, findAll, text };
}
const flush = async () => { for (let i = 0; i < 12; i += 1) await new Promise((resolve) => setImmediate(resolve)); };
function fixtures() {
  const record = { logicalId: 'mrec_1', versionId: 'mver_2', version: 2, recordKind: 'commitment', memoryType: 'fact', title: 'Explain by evidence refs', claim: 'Explain by evidence refs, never with invented prose.', contextSummary: 'Goal: audit | Situation: recall | Trigger: why | Before: opaque | Action: cite | Outcome: checkable', scope: { type: 'task', id: 'task-1' }, applicability: { conditions: ['recall receipts resolve in the same scope'], exceptions: ['legacy unscoped rows'], counterexamples: ['a receipt with no version'] }, evidenceTier: 'provisional', governanceStatus: 'active', governance: 'active', validity: 'current', lastOutcome: { label: 'supported', method: 'evidential-hard-verification', confidence: 0.81, ref: 'outcome:1' }, tokenCost: 42, actions: ['view_detail', 'correct', 'retract', 'forget', 'pause'], whyRememberedRef: 'memory://mrec_1/versions/mver_2#why', pinned: false, authorityClass: 'project_rule', sensitivity: 'normal', retentionPolicy: 'evidence-30d' };
  const feed = { generatedAt: '2026-03-01T00:00:01.000Z', policyVersion: 'memory-view-policy/v1', total: 2, events: [
    { ...record, id: 'feed:mrec_1:v2:user_corrected', kind: 'user_corrected', type: 'user_corrected', recordedAt: '2026-03-01T00:00:01.000Z', actor: 'user', policyVersion: 'memory-record-policy/v1', refs: ['ev_1'], decisionRefs: [], versionRefs: ['mver_1', 'mver_2'], fromVersionId: 'mver_1', card: record },
    { ...record, id: 'feed:forgotten:md1', kind: 'forgotten', type: 'forgotten', recordedAt: '2026-03-01T00:00:00.000Z', logicalId: 'mrec_deleted', versionId: null, version: null, title: '[forgotten memory record]', claim: '', contextSummary: '', evidenceTier: 'candidate', governanceStatus: 'retired', governance: 'retired', validity: 'expired', lastOutcome: { label: 'unknown', method: 'none_observed', confidence: null, ref: null }, tokenCost: null, actions: [], redacted: true, card: { claim: '' } },
  ], items: [] }; feed.items = feed.events;
  const detail = { ...record, evidence: [{ evidenceId: 'ev_1', locator: '/workspace/notes.md#L1', relation: 'supports', independenceKey: 'task-1:notes:1', available: true, sourceRef: '/workspace/notes.md', excerpt: 'The source excerpt is checkable.', retentionStatus: 'active' }], evidenceRefs: [{ evidenceId: 'ev_1' }], verificationRefs: ['verification:1'], outcomeRefs: ['outcome:1'], confidenceInterval: { low: 0.6, high: 0.9, n: 3, method: 'wilson' }, provenance: { actor: 'user' }, whyRemembered: { generatedFrom: 'decision_history', logicalId: 'mrec_1', versionId: 'mver_2', refs: ['ev_1', 'mver_1', 'pdec_1'], versionRefs: ['mver_1', 'mver_2'], decisionRefs: ['pdec_1'], stages: [{ stage: 'evidence', refs: ['ev_1'], versionRefs: ['mver_2'], at: '2026-03-01T00:00:00.000Z', actor: 'user', policyVersion: 'memory-record-policy/v1' }, { stage: 'policy', refs: ['pdec_1'], versionRefs: ['mver_1', 'mver_2'], at: '2026-03-01T00:00:01.000Z', actor: 'policy_engine', policyVersion: 'memory-promotion-policy/v1', decisionCode: 'user_corrected' }] }, decisions: [], correctionProposals: [], uses: [{ id: 'use_1', useKind: 'applied', anchorRef: 'tool:test', reporter: 'tool' }], attributions: [{ id: 'attr_1', effectLabel: 'supported', effectEvidence: 'evidential', contentTruth: 'verified_true', method: 'evidential-hard-verification', confidence: 0.81 }], credits: [{ id: 'credit_1', signal: 'supported', credit: 0.6, method: 'use-anchors', rationale: 'use anchor' }], posterior: { method: 'dirichlet-4class' }, useCreditMethod: { useWeights: { applied: 1 }, attributionMethods: ['evidential-hard-verification'], creditMethods: ['use-anchors'], posteriorMethod: 'dirichlet-4class', confidenceMethod: 'LCB_supported' }, conflicts: [], versionDiff: { fromVersionId: 'mver_1', toVersionId: 'mver_2', fromVersion: 1, toVersion: 2, changes: [{ field: 'claim', before: 'old', after: 'new' }] }, versionHistory: [{ versionId: 'mver_1', version: 1, claim: 'old', evidenceTier: 'provisional', governance: 'active', validity: 'current' }, { versionId: 'mver_2', version: 2, claim: record.claim, evidenceTier: 'provisional', governance: 'active', validity: 'current' }], versionHistoryRefs: ['mver_1', 'mver_2'], whatWouldOverturnIt: [{ kind: 'counterexample_or_negative_verification', refs: ['ev_1', 'verification:1'], conditions: ['counterexample'], policyVersion: 'memory-record-policy/v1' }], falsifiers: [] };
  const receipt = { recallEventId: 'recall_1', surface: 'memory_search', policyVersion: 'memory-recall-policy/v1', taskId: 'task-1', turn: 2, createdAt: '2026-03-01T00:00:02.000Z', items: [{ logicalId: 'mrec_1', versionId: 'mver_2', whySelected: 'rank=1 score=0.9 region=search.card queryHash=abc', readExpanded: true, cited: true, applied: false, observedUse: 'cited', tokens: 42, lastOutcome: { effectLabel: 'supported', method: 'evidential-hard-verification', confidence: 0.81, contentTruth: 'verified_true' } }], injected: [], explanation: { whySelected: 'selected by memory_search under policy memory-recall-policy/v1', versionRefs: ['mrec_1@mver_2'], read: ['mrec_1@mver_2'], cited: ['mrec_1@mver_2'], applied: [], outcomes: [] } };
  return { record, feed, detail, receipt };
}
function fakeService() {
  const data = fixtures(); const calls = [];
  const state = { neverAsk: true, paused: { learning: false, recall: false, prediction: false }, pauseItems: [], pausedKinds: [], generatedAt: '2026-03-01T00:00:00.000Z', policyVersion: 'memory-control-policy/v1', neverAskConfigRef: 'memory-config.neverAsk' };
  const audits = [];
  return { calls, data, state, audits, service: {
    async getLearningFeed() { calls.push(['feed']); return { ok: true, value: data.feed }; },
    async getMemoryDetail(ref) { calls.push(['detail', ref]); return { ok: true, value: data.detail }; },
    async getRecallReceipt(id) { calls.push(['receipt', id]); return { ok: true, value: data.receipt }; },
    async listRecallReceipts() { calls.push(['receipts']); return { ok: true, value: [{ recallEventId: data.receipt.recallEventId, surface: data.receipt.surface, createdAt: data.receipt.createdAt }] }; },
    async getQualityOpsForPage() { calls.push(['quality']); return { ok: true, value: { generatedAt: '2026-03-01T00:00:00.000Z', policyVersion: 'memory-control-policy/v1', candidateCount: 7, discardedAggregates: [{ category: 'discarded', code: 'MEMORY_DURABILITY_BELOW_THRESHOLD', count: 3 }], policyRejections: [{ decisionCode: 'autonomy_quota_denied', count: 2 }], privacy: { blocked: 4, redacted: 1 }, jobs: { pending: 1, failed: 2, completed: 5, timeout: 0, budgetSkipped: 1 }, calibration: { decisionStates: 2, decisionGateEligible: 1, worldStates: 3, worldGateEligible: 1, contaminatedExcluded: 1 }, promotions: { applied: 5, demoted: 1, rollbacks: 2, automaticPrecision: 0.8, rollbackRate: 0.4 }, retained: { records: 4, expired: 1, versions: 7 }, pendingApprovals: 0, pendingApprovalItems: [] } }; },
    async getMemoryControlStateForPage() { calls.push(['control-state']); return { ok: true, value: state }; },
    async listMemoryControlAuditForPage(limit) { calls.push(['audit', limit]); return { ok: true, value: audits.slice() }; },
    async applyMemoryControlForPage(input) { calls.push(['control', input]); if (input && typeof input === 'object' && 'neverAsk' in input) state.neverAsk = input.neverAsk === true; if (input && input.pause && typeof input.pause === 'string') state.paused[input.pause] = true; if (input && input.action === 'resume' && input.resume) state.paused[input.resume] = false; const entry = { id: 'mctl_' + (audits.length + 1), action: input.action || ('neverAsk' in input ? 'never_ask' : input.pause ? 'pause' : 'unknown'), outcome: 'applied', actor: 'owner', actorRole: 'owner', createdAt: '2026-03-01T00:00:03.000Z', scope: null, targetRef: null, errorCode: null }; audits.unshift(entry); return { ok: true, value: { ok: true, action: entry.action, state, changed: true, changes: [], audit: entry } }; },
    async status() { return { ok: false }; }, async listMemories() { return { ok: false }; }, async listTaskExperiencesForReview() { return { ok: true, value: [] }; }, async listSkillsForReview() { return { ok: true, value: [] }; }, async listExportCopiesForPage() { return { ok: true, value: [] }; }, async listDeletionAuditForPage() { return { ok: true, value: [] }; },
  } };
}

test('five views render real record/API mappings, keep feed whitelist-only and hide approval noise', async () => {
  const definition = loadClient(); const f = fakeService(); const { render, find, findAll, text } = renderFiveViews(definition, f.service);
  let tree = render(); await flush(); tree = render();
  const views = find(tree, (node) => node.props && node.props['data-memory-views'] === 'true'); assert.ok(views); assert.equal(views.props['data-memory-view'], 'feed');
  const cards = findAll(tree, (node) => node.props && node.props['data-memory-feed-event']); assert.equal(cards.length, 2);
  const active = find(cards[0], (node) => node.props && node.props['data-memory-feed-kind-label'] === 'user_corrected'); assert.ok(active);
  assert.match(text(cards[0]), /Explain by evidence refs/); assert.match(text(cards[0]), /contextSummary|Goal: audit/);
  assert.equal(find(tree, (node) => node.props && (node.props['data-memory-card-confirm'] || node.props['data-memory-card-reject'])), undefined);
  assert.equal(/candidate|approve|approval/i.test(text(find(tree, (node) => node.props && node.props['data-memory-feed-list'] === '2'))), false);
  const forgotten = find(tree, (node) => node.props && node.props['data-memory-feed-kind'] === 'forgotten'); assert.ok(forgotten);
  assert.equal(text(forgotten).includes('Explain by evidence refs'), false);
});
test('from feed and recall receipt a user opens checkable detail in two interactions, then corrects/forgets/pauses with real control calls', async () => {
  const definition = loadClient(); const f = fakeService(); const { render, find, text } = renderFiveViews(definition, f.service);
  let tree = render(); await flush(); tree = render();
  find(tree, (node) => node.props && node.props['data-memory-view-tab'] === 'receipt').props.onClick(); await flush(); tree = render();
  find(tree, (node) => node.props && node.props['data-memory-receipt-open'] === 'recall_1').props.onClick(); await flush(); tree = render();
  const receipt = find(tree, (node) => node.props && node.props['data-memory-receipt-view'] === 'recall_1'); assert.ok(receipt);
  const receiptText = text(receipt); assert.match(receiptText, /mrec_1@mver_2/); assert.match(receiptText, /memory_search/); assert.match(receiptText, /readExpanded|receiptRead/); assert.match(receiptText, /evidential-hard-verification/);
  const item = find(receipt, (node) => node.props && node.props['data-memory-receipt-item'] === 'mrec_1'); assert.ok(item);
  find(item, (node) => node.props && node.props['data-memory-receipt-item-detail'] === 'mrec_1').props.onClick(); await flush(); tree = render();
  const detail = find(tree, (node) => node.props && node.props['data-memory-detail'] === 'mrec_1'); assert.ok(detail, 'receipt item opens detail within two interactions');
  const detailText = text(detail); for (const expected of ['Explain by evidence refs', '/workspace/notes.md#L1', 'ev_1', 'recall receipts resolve in the same scope', 'a receipt with no version', 'evidential-hard-verification', 'mver_1', 'mver_2', 'generatedFrom', 'decision_history', 'supported', 'counterexample_or_negative_verification']) assert.ok(detailText.includes(expected), 'detail must expose ' + expected + ' but got ' + detailText.slice(0, 500));
  find(tree, (node) => node.props && node.props['data-memory-view-tab'] === 'feed').props.onClick(); await flush(); tree = render();
  const feedCard = find(tree, (node) => node.props && node.props['data-memory-feed-event'] === 'feed:mrec_1:v2:user_corrected');
  find(feedCard, (node) => node.props && node.props['data-memory-card-correct'] === 'mrec_1').props.onClick(); tree = render();
  const input = find(tree, (node) => node.props && node.props['data-memory-card-correct-input'] === 'mrec_1'); assert.ok(input); input.props.onChange({ target: { value: 'Owner-corrected claim text.' } }); tree = render();
  find(tree, (node) => node.props && node.props['data-memory-card-correct-save'] === 'mrec_1').props.onClick(); await flush(); tree = render();
  assert.ok(f.calls.some((call) => call[0] === 'control' && call[1].action === 'correct' && call[1].ref === 'mrec_1' && call[1].content === 'Owner-corrected claim text.'));
  find(tree, (node) => node.props && node.props['data-memory-view-tab'] === 'feed').props.onClick(); await flush(); tree = render();
  const feedCard2 = find(tree, (node) => node.props && node.props['data-memory-feed-event'] === 'feed:mrec_1:v2:user_corrected');
  find(feedCard2, (node) => node.props && node.props['data-memory-card-forget'] === 'mrec_1').props.onClick(); tree = render();
  const forgetConfirm = find(tree, (node) => node.props && node.props['data-memory-card-forget-confirm-button'] === 'mrec_1'); assert.ok(forgetConfirm); forgetConfirm.props.onClick(); await flush(); tree = render();
  assert.ok(f.calls.some((call) => call[0] === 'control' && call[1].action === 'delete' && call[1].ref === 'mrec_1'));
  find(tree, (node) => node.props && node.props['data-memory-view-tab'] === 'feed').props.onClick(); await flush(); tree = render();
  const feedCard3 = find(tree, (node) => node.props && node.props['data-memory-feed-event'] === 'feed:mrec_1:v2:user_corrected');
  find(feedCard3, (node) => node.props && node.props['data-memory-card-pause'] === 'mrec_1').props.onClick(); await flush(); tree = render();
  assert.ok(f.calls.some((call) => call[0] === 'control' && call[1].pause === 'learning' && call[1].scope && call[1].scope.id === 'task-1'));
});
test('control plane exposes neverAsk, scoped pause/resume, export, rollback audit and a separate aggregated quality view', async () => {
  const definition = loadClient(); const f = fakeService(); const { render, find, text } = renderFiveViews(definition, f.service);
  let tree = render(); await flush(); tree = render();
  find(tree, (node) => node.props && node.props['data-memory-view-tab'] === 'controls').props.onClick(); await flush(); tree = render();
  assert.ok(find(tree, (node) => node.props && node.props['data-memory-control-never-ask-state'] === 'true'));
  find(tree, (node) => node.props && node.props['data-memory-control-never-ask'] === 'true').props.onClick(); await flush(); tree = render();
  assert.ok(f.calls.some((call) => call[0] === 'control' && call[1].neverAsk === false));
  find(tree, (node) => node.props && node.props['data-memory-control-pause'] === 'recall').props.onClick(); await flush(); tree = render();
  assert.ok(f.calls.some((call) => call[0] === 'control' && call[1].action === 'pause' && call[1].pause === 'recall'));
  find(tree, (node) => node.props && node.props['data-memory-control-resume'] === 'recall').props.onClick(); await flush(); tree = render();
  assert.ok(f.calls.some((call) => call[0] === 'control' && call[1].action === 'resume' && call[1].resume === 'recall'));
  find(tree, (node) => node.props && node.props['data-memory-control-export'] === 'true').props.onClick(); await flush(); tree = render();
  assert.ok(f.calls.some((call) => call[0] === 'control' && call[1].action === 'export'));
  const controlsText = text(find(tree, (node) => node.props && node.props['data-memory-controls-view'] === 'true')); assert.match(controlsText, /controlNeverAsk|controlPause|controlExport/);
  find(tree, (node) => node.props && node.props['data-memory-view-tab'] === 'quality').props.onClick(); await flush(); tree = render();
  const quality = find(tree, (node) => node.props && node.props['data-memory-quality'] === 'true'); assert.ok(quality);
  const qtext = text(quality); assert.match(qtext, /7/); assert.match(qtext, /3/); assert.match(qtext, /0.8/); assert.match(qtext, /0.4/);
  assert.equal(qtext.includes('Explain by evidence refs'), false); assert.equal(qtext.includes('Candidate-only noise'), false);
  assert.equal(find(tree, (node) => node.props && node.props['data-memory-quality-approvals'] === '0') !== undefined, true);
});
