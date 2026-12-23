import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryLedger } from '../dist/ledger.js';
import { MemoryService } from '../dist/service.js';
import { resolveMemoryConfig } from '../dist/contracts.js';
import { getLedgerDatabase } from '../dist/ledger-database.js';
import { Context, getTraceable } from '@deepseek-ai/cordis';
import { attachMemoryServiceHostRuntime, grantMemoryHostWorkerAuthority } from '../dist/host-authority.js';
import { hostCaller } from '../test-support/harness.mjs';

const T0 = '2026-03-01T00:00:00.000Z';
const caller = hostCaller({ userId: 'owner', sessionId: 's1', projectId: 'proj-1', taskId: 'task-1', cwd: '/tmp/demo' });
const DAY = 86400000;
function manualClock(startIso) { let current = Date.parse(startIso); return { now() { return new Date(current); }, advance(ms) { current += ms; } }; }
async function withService(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-review4-'));
  const ledger = new MemoryLedger(join(dir, 'memory.sqlite'));
  const clock = manualClock(T0);
  const repo = join(dir, 'repo'); mkdirSync(repo, { recursive: true });
  const service = new MemoryService(ledger, resolveMemoryConfig({}), { clock: clock.now });
  try { await fn({ service, ledger, clock, dir, repo }); } finally { try { ledger.close(); } catch {} try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {} }
}
async function evidence(service, sourceId, who = caller) {
  const result = await service.ingestEnvelope({ schemaVersion: 1, sourceKind: 'local_file', sourceId: sourceId ?? 'src-r4', sourceLocator: '/workspace/notes.md', sourceTrust: 'host_verified', scope: 'task', chunks: [{ content: 'Preserve the public evidence locator when explaining a remembered decision.', locator: '/workspace/notes.md#L1', language: 'en' }] }, who);
  assert.equal(result.ok, true, JSON.stringify(result));
  const envelope = result.envelope;
  return { evidenceId: envelope.evidenceIds[0], ref: { evidenceId: envelope.evidenceIds[0], locator: envelope.blocks[0].locator, relation: 'supports', independenceKey: 'task-1:notes:1' } };
}
function recordInput(ev, overrides = {}) {
  return {
    claim: 'Keep return receipts bound to the immutable memory version.', memoryType: 'rule', scope: 'task',
    context: { taskGoal: 'Explain remembered behavior', situation: 'During an audit of recalled guidance', trigger: 'A user asked why this memory exists', beforeState: 'The prior explanation was opaque', action: 'Retain refs from evidence through policy to outcome', outcome: 'The answer can be checked against source refs' },
    applicability: { conditions: [], exceptions: [], counterexamples: [], validFrom: '2026-01-01T00:00:00.000Z', validTo: '2028-01-01T00:00:00.000Z' },
    evidenceRefs: [ev.ref], verificationRefs: [], outcomeRefs: [],
    confidenceInterval: { low: 0.6, high: 0.85, n: 3, method: 'wilson' },
    pinned: false, authorityClass: 'project_rule', epistemicStatus: 'corroborated',
    sensitivity: 'normal', language: 'en', retentionPolicy: 'evidence-30d', explicitKeep: true,
    ...overrides,
  };
}
function ev(seq, type, data) { return { seq, time: Date.parse(T0) + seq * 100, type, data }; }

test('review round4: candidate TTL is cleared on promotion and expired bridged records are not recallEligible', async () => {
  await withService(async ({ service, clock }) => {
    const legacy = await service.rememberCandidate({ kind: 'preference', content: 'TTL bridge preference marker.', scope: 'task' }, caller);
    assert.equal(legacy.accepted, true);
    const confirmed = await service.confirm(legacy.record.id, 'confirm ttl', caller, 'task');
    assert.equal(confirmed.ok, true, JSON.stringify(confirmed));
    const bridged = await service.getMemoryRecord(legacy.record.logicalId, caller);
    assert.equal(bridged.evidenceTier, 'provisional');
    assert.equal(bridged.retentionPolicy, 'evidence-30d', 'promotion clears candidate-14d retention');
    assert.ok(Date.parse(bridged.expiresAt) > Date.parse(T0) + 20 * DAY, 'expiresAt is no longer the 14d candidate deadline');
    clock.advance(15 * DAY);
    const at15 = await service.getMemoryRecord(legacy.record.logicalId, caller);
    assert.equal(at15.recallEligible, true, 'promoted record survives past the old 14d candidate TTL');
    assert.equal((await service.search({ query: 'TTL bridge preference', scope: 'task' }, caller)).items[0].recallEligible, true);
    clock.advance(20 * DAY);
    const at35 = await service.getMemoryRecord(legacy.record.logicalId, caller);
    assert.equal(at35.recallEligible, false, 'expired evidence-retention record is not recall eligible');
    const card = await service.get(legacy.record.id, caller, { scope: 'task' });
    assert.equal(card.recallEligible, false, 'legacy-backed card reflects the expired version eligibility');
  });
});

test('review round4: legacy bridge backfills existing rows and syncs corrected content into legacy search', async () => {
  await withService(async ({ service, ledger }) => {
    const legacy = await service.rememberCandidate({ kind: 'fact', content: 'bridgebackfill original token alpha.', scope: 'task' }, caller);
    assert.equal(legacy.accepted, true);
    const db = getLedgerDatabase(ledger);
    db.prepare('DELETE FROM legacy_record_bridge WHERE commitment_id = ?').run(legacy.record.id);
    const backfilled = await service.get(legacy.record.id, caller, { scope: 'task' });
    assert.match(backfilled.logicalId ?? '', /^mrec_/);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM legacy_record_bridge WHERE commitment_id = ?').get(legacy.record.id).n, 1, 'legacy read backfills the bridge mapping');
    const corrected = await service.userCorrectMemoryRecord({ id: backfilled.logicalId, content: 'bridgebackfill corrected token omega.', reason: 'user correction round4' }, caller);
    assert.equal(corrected.ok, true, JSON.stringify(corrected));
    assert.equal(corrected.applied, true, JSON.stringify(corrected));
    const search = await service.search({ query: 'bridgebackfill corrected token omega', scope: 'task' }, caller);
    assert.ok(search.items.length >= 1, 'corrected claim is searchable through legacy search');
    assert.ok(search.items[0].content.includes('corrected token omega'));
    const read = await service.get(legacy.record.id, caller, { scope: 'task' });
    assert.ok(read.content.includes('corrected token omega'));
  });
});

async function setupVerification(service, repo, result) {
  service.registerVerificationScopeRoot({ scope: { type: 'task', id: 'task-e2e' }, rootDir: repo });
  service.registerHostVerificationCommands([{ commandId: 'unit-tests', kind: 'test', argv: ['pnpm', 'test'], timeoutMs: 5000, outputCap: 1000, maxConcurrency: 1 }]);
  service.setHostVerificationService({ hostServiceVersion: 'fake/1', async run() { return { startedAt: T0, endedAt: T0, output: 'out', outputHash: 'h', workspaceFingerprint: 'fp-e2e', commit: 'commit-e2e', ...result }; } });
}
async function seedRule(service, ev, claim) {
  const admitted = await service.admitMemoryRecord(recordInput(ev, { claim, evidenceTier: 'candidate' }), { ...caller, taskId: 'task-e2e' });
  assert.equal(admitted.ok, true, JSON.stringify(admitted));
  return admitted.record;
}
function e2eInput(service, record, taskId, runId, useKind) {
  const receipt = service.recordRecallReceipt({ surface: 'auto_card', taskId, sessionId: 's-e2e', turn: 1, query: 'q', scope: { type: 'task', id: taskId }, injected: [{ logicalId: record.logicalId, versionId: record.versionId, recordKind: 'rule', rank: 1, score: null, tokens: 4, region: 'memory_card', renderedChars: 20 }], renderedChars: 20, budgetChars: 2400 });
  const use = service.recordMemoryUse({ recallEventId: receipt.recallEventId, logicalId: record.logicalId, versionId: record.versionId, useKind, anchorRef: 'tool:e2e', reporter: 'host', taskId, sessionId: 's-e2e', turn: 1 });
  assert.equal(use.recorded, true, JSON.stringify(use));
  return { receipt, runId };
}

test('review round4 E2E: real HostVerificationService -> verification_runs -> evaluateTask -> verified_success -> attribution -> positive credit', async () => {
  await withService(async ({ service, repo }) => {
    await setupVerification(service, repo, { exitCode: 0 });
    const evd = await evidence(service, 'e2e-pos', { ...caller, taskId: 'task-e2e' });
    const record = await seedRule(service, evd, 'E2E positive claim verified by host.');
    const contract = service.registerValidationContract({ memoryVersionId: record.versionId, claim: record.claim, expectedEffect: 'pass_supports_claim', commandId: 'unit-tests', coveragePath: 'tests/e2e-positive' });
    const run = await service.runVerification({ contractId: contract.id, taskId: 'task-e2e' });
    assert.equal(run.outcomeClass, 'verified_success', JSON.stringify(run));
    assert.equal(run.run.passed, true);
    const latest = await service.getMemoryRecord(record.logicalId, { ...caller, taskId: 'task-e2e' });
    assert.equal(latest.versionId, run.record.versionId);
    e2eInput(service, latest, 'task-e2e', run.run.id, 'applied');
    const evaluation = await service.evaluateTask('task-e2e', { sessionId: 's-e2e', events: [ev(0, 'turn/start', { turn: 1 }), ev(1, 'user/message', { id: 'u1', role: 'user', content: [{ type: 'text', text: 'work' }], source: { kind: 'user' } }), ev(2, 'turn/end', { turn: 1, reason: { kind: 'completed' } })] });
    assert.equal(evaluation.outcome.outcomeClass, 'verified_success', JSON.stringify(evaluation.outcome));
    assert.ok(evaluation.outcome.verificationRunIds.includes(run.run.id));
    const attributions = service.listRecallAttributions({ outcomeRef: evaluation.outcome.id });
    assert.equal(attributions.length, 1, JSON.stringify(attributions));
    assert.equal(attributions[0].effectLabel, 'supported');
    const credits = service.listMemoryCredits({ outcomeRef: evaluation.outcome.id });
    assert.equal(credits.length, 1);
    assert.equal(credits[0].polarity, 1);
  });
});

test('review round4 E2E: failed real host verification -> failed evaluateTask -> negative attribution -> negative credit -> policy demotion', async () => {
  await withService(async ({ service, repo }) => {
    await setupVerification(service, repo, { exitCode: 1 });
    const evd = await evidence(service, 'e2e-neg', { ...caller, taskId: 'task-e2e' });
    const record = await seedRule(service, evd, 'E2E negative claim refuted by host.');
    // promote to provisional first so failure has a state to demote
    const passContract = service.registerValidationContract({ memoryVersionId: record.versionId, claim: record.claim, expectedEffect: 'pass_supports_claim', commandId: 'unit-tests', coveragePath: 'tests/e2e-setup' });
    service.setHostVerificationService({ hostServiceVersion: 'fake/1', async run() { return { exitCode: 0, startedAt: T0, endedAt: T0, output: 'ok', outputHash: 'h', workspaceFingerprint: 'fp-e2e', commit: 'commit-e2e' }; } });
    const pass = await service.runVerification({ contractId: passContract.id, taskId: 'task-setup' });
    assert.equal(pass.outcomeClass, 'verified_success');
    const provisional = await service.getMemoryRecord(record.logicalId, { ...caller, taskId: 'task-e2e' });
    assert.equal(provisional.evidenceTier, 'provisional');
    e2eInput(service, provisional, 'task-e2e', 'pending', 'applied');
    service.setHostVerificationService({ hostServiceVersion: 'fake/1', async run() { return { exitCode: 1, startedAt: T0, endedAt: T0, output: 'fail', outputHash: 'h', workspaceFingerprint: 'fp-e2e', commit: 'commit-e2e' }; } });
    const failContract = service.registerValidationContract({ memoryVersionId: provisional.versionId, claim: provisional.claim, expectedEffect: 'pass_supports_claim', commandId: 'unit-tests', coveragePath: 'tests/e2e-negative' });
    const run = await service.runVerification({ contractId: failContract.id, taskId: 'task-e2e' });
    assert.equal(run.outcomeClass, 'failed');
    assert.equal(run.run.passed, false);
    const evaluation = await service.evaluateTask('task-e2e', { sessionId: 's-e2e', events: [ev(0, 'turn/start', { turn: 1 }), ev(1, 'user/message', { id: 'u1', role: 'user', content: [{ type: 'text', text: 'work failed' }], source: { kind: 'user' } }), ev(2, 'turn/end', { turn: 1, reason: { kind: 'failed' } })] });
    assert.equal(evaluation.outcome.outcomeClass, 'failed', JSON.stringify(evaluation.outcome));
    const attributions = service.listRecallAttributions({ outcomeRef: evaluation.outcome.id });
    assert.equal(attributions.length, 1, JSON.stringify(attributions));
    assert.equal(attributions[0].effectLabel, 'misled');
    assert.equal(attributions[0].memoryDefect, true);
    const credits = service.listMemoryCredits({ outcomeRef: evaluation.outcome.id });
    assert.equal(credits.length, 1);
    assert.equal(credits[0].polarity, -1);
    const after = await service.getMemoryRecord(record.logicalId, { ...caller, taskId: 'task-e2e' });
    assert.equal(after.recallEligible, false, 'failed verification demoted/invalidated the recalled rule');
    const decisions = service.listPolicyDecisions({ logicalId: record.logicalId });
    assert.ok(decisions.some((decision) => decision.applied === true && (decision.kind === 'demotion' || decision.decisionCode === 'invalidated_by_negative_evidence')), JSON.stringify(decisions.map((d) => [d.kind, d.decisionCode, d.applied])));
  });
});

test('review round5: webhook delivery/emit/history require host worker authority', async () => {
  await withService(async ({ service }) => {
    assert.throws(() => service.listMemoryWebhookDeliveries(), (error) => error.code === 'MEMORY_CONTEXT_UNAVAILABLE');
    assert.throws(() => service.emitMemoryWebhookEvent('memory.record.copied', {}), (error) => error.code === 'MEMORY_CONTEXT_UNAVAILABLE');
    await assert.rejects(async () => service.deliverMemoryWebhooks(), (error) => error.code === 'MEMORY_CONTEXT_UNAVAILABLE');
    // No public setter exists; per-call invocation on the call-derived context is the only Remote authority.
    assert.equal(typeof service.setWebhookWorkerAuthority, 'undefined');
    const hostCtx = new Context();
    attachMemoryServiceHostRuntime(service, hostCtx);
    const agentView = getTraceable(hostCtx.extend({ invocation: { peer: { principal: { kind: 'agent' } } } }), service);
    const ownerView = getTraceable(hostCtx.extend({ invocation: { peer: { principal: { kind: 'owner' } } } }), service);
    assert.throws(() => agentView.listMemoryWebhookDeliveries(), (error) => error.code === 'MEMORY_CONTEXT_UNAVAILABLE');
    assert.throws(() => agentView.emitMemoryWebhookEvent('memory.record.copied', {}), (error) => error.code === 'MEMORY_CONTEXT_UNAVAILABLE');
    assert.equal(typeof service.listMemoryWebhookDeliveries, 'function');
    assert.throws(() => service.listMemoryWebhookDeliveries(), (error) => error.code === 'MEMORY_CONTEXT_UNAVAILABLE');
    assert.deepEqual(ownerView.listMemoryWebhookDeliveries(), []);
    grantMemoryHostWorkerAuthority(service);
    assert.deepEqual(service.listMemoryWebhookDeliveries(), []);
    assert.equal(service.emitMemoryWebhookEvent('memory.record.copied', {}), 0);
    const report = await service.deliverMemoryWebhooks();
    assert.equal(report.attempted, 0);
  });
});

test('review round5: skill reuse evidence requires an authenticated caller and a recorded task outcome', async () => {
  await withService(async ({ service }) => {
    assert.throws(() => service.recordMemorySkillReuse({ skillId: 'skill-x', succeeded: true, outcomeRef: 'out-1', taskId: 'task-1' }), (error) => error.code === 'MEMORY_CONTEXT_UNAVAILABLE');
    const agentCaller = { ...caller, userId: 'agent', isSubagent: true };
    assert.throws(() => service.recordMemorySkillReuse({ skillId: 'skill-x', succeeded: true, outcomeRef: 'out-1', taskId: 'task-1' }, agentCaller), (error) => error.code === 'MEMORY_POLICY_ENGINE_ONLY');
    // A raw in-process owner-shaped caller is not host-issued and cannot report verification evidence.
    assert.throws(() => service.recordMemorySkillReuse({ skillId: 'skill-x', succeeded: true, outcomeRef: 'out-1', taskId: 'task-1' }, { ...caller }), (error) => error.code === 'MEMORY_POLICY_ENGINE_ONLY');
    const trustedCaller = hostCaller(caller);
    assert.throws(() => service.recordMemorySkillReuse({ skillId: 'skill-x', succeeded: true, outcomeRef: 'no-such-outcome', taskId: 'task-1' }, trustedCaller), (error) => error.code === 'MEMORY_EVIDENCE_REQUIRED');
    assert.throws(() => service.recordMemorySkillReuse({ skillId: 'skill-x', succeeded: true, taskId: 'task-1' }, trustedCaller), (error) => error.code === 'MEMORY_INVALID_INPUT');
  });
});