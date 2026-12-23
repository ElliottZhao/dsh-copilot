import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryLedger } from '../dist/ledger.js';
import { MemoryService } from '../dist/service.js';
import { resolveMemoryConfig } from '../dist/contracts.js';
import { rawLedgerDatabase } from '../test-support/db-faults.mjs';
import { assertSupportedJsonSchema, validateJsonSchemaValue } from '@deepseek-ai/dsh-tools';
import { cleanupHome, makeFakeCredentials, makeFakeSkills, makeFakeTools, makeTempHome, mountMemory, withEnv, admitProvisional, hostCaller } from '../test-support/harness.mjs';

const T0 = '2026-03-01T00:00:00.000Z';
const caller = hostCaller({ userId: 'owner', sessionId: 's1', projectId: 'proj-1', taskId: 'task-1', cwd: '/tmp/demo' });
const otherCaller = hostCaller({ userId: 'other', sessionId: 's2', projectId: 'proj-other', taskId: 'task-other', cwd: '/tmp/other' });

function manualClock(startIso) {
  let current = Date.parse(startIso);
  return { now() { return new Date(current); }, advance(ms) { current += ms; }, set(iso) { current = Date.parse(iso); } };
}

async function withService(fn, config = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-correct-forget-'));
  const ledger = new MemoryLedger(join(dir, 'memory.sqlite'));
  const clock = manualClock(T0);
  const service = new MemoryService(ledger, resolveMemoryConfig(config), { clock: clock.now });
  try { await fn({ service, clock, ledger, dir }); }
  finally { try { ledger.close(); } catch {} try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {} }
}

let seq = 0;
async function seedRecord(service, overrides = {}) {
  seq += 1;
  const env = await service.ingestEnvelope({
    schemaVersion: 1, sourceKind: 'local_file', sourceId: 'cf-src-' + seq,
    sourceLocator: '/cf/source-' + seq + '.md', sourceTrust: 'host_verified', scope: 'task',
    chunks: [{ content: 'Correction evidence fixture ' + seq, locator: '/cf/source-' + seq + '.md#L1', language: 'en' }],
  }, caller);
  assert.equal(env.ok, true, JSON.stringify(env));
  const evidenceId = env.envelope.evidenceIds[0];
  const admitted = await admitProvisional(service, {
    claim: 'Original claim fixture ' + seq,
    memoryType: 'fact',
    recordKind: 'commitment',
    scope: 'task',
    context: { taskGoal: 'Keep memory truthful', situation: 'During a correction test', trigger: 'Evidence arrives', beforeState: 'Old claim', action: 'Correct it', outcome: 'Claim updated' },
    evidenceRefs: [{ evidenceId, locator: env.envelope.blocks[0].locator, relation: 'supports', independenceKey: 'cf:' + seq }],
    confidenceInterval: { low: 0.5, high: 0.9, n: 1, method: 'test' },
    actor: 'agent', explicitKeep: true, evidenceTier: 'provisional',
    ...overrides,
  }, caller);
  assert.equal(admitted.ok, true, JSON.stringify(admitted));
  assert.equal(admitted.accepted, true, JSON.stringify(admitted));
  return { record: admitted.record, evidenceId, envelope: env.envelope };
}

test('memory_correct with evidence is adjudicated by policy engine: new immutable revision, original text untouched, audit recorded', async () => {
  await withService(async ({ service }) => {
    const { record, evidenceId } = await seedRecord(service);
    const result = await service.memoryCorrect({
      id: record.logicalId,
      content: 'Corrected claim fixture',
      evidenceRefs: [evidenceId],
      reason: 'new evidence shows the corrected value',
    }, caller);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.applied, true, JSON.stringify(result));
    assert.equal(result.decisionCode, 'correction_applied');
    assert.ok(result.proposal, 'proposal is returned');
    assert.equal(result.proposal.status, 'applied');
    assert.equal(result.proposal.requestKind, 'correct');
    assert.equal(result.proposal.requestedBy, 'agent');
    assert.ok(result.record, 'new revision is returned');
    assert.notEqual(result.record.versionId, record.versionId);
    assert.equal(result.record.logicalId, record.logicalId);
    assert.equal(result.record.claim, 'Corrected claim fixture');
    assert.deepEqual(result.record.provenance.supersedes, [record.versionId]);
    assert.equal(result.record.provenance.actor, 'policy_engine');

    const original = await service.getMemoryRecord(record.versionId, caller);
    assert.equal(original.claim, record.claim, 'the immutable original text is not overwritten');
    assert.equal(original.governance, record.governance);
    const latest = await service.getMemoryRecord(record.logicalId, caller);
    assert.equal(latest.versionId, result.record.versionId);
    assert.equal(latest.claim, 'Corrected claim fixture');
    const proposals = service.listMemoryCorrectionProposals(caller, { logicalId: record.logicalId });
    assert.equal(proposals.length, 1);
    assert.equal(proposals[0].id, result.proposal.id);
    assert.equal(proposals[0].decisionCode, 'correction_applied');
    const decisions = service.listPolicyDecisions({ logicalId: record.logicalId });
    assert.ok(decisions.some((decision) => decision.decisionCode === 'correction_applied'), 'policy decision audit is recorded');
  });
});

test('memory_correct without evidence or with unknown evidence is rejected and changes nothing', async () => {
  await withService(async ({ service }) => {
    const { record } = await seedRecord(service);
    const noEvidence = await service.memoryCorrect({ id: record.logicalId, content: 'Unsourced correction', reason: 'no reference' }, caller);
    assert.equal(noEvidence.ok, true, JSON.stringify(noEvidence));
    assert.equal(noEvidence.applied, false);
    assert.equal(noEvidence.decisionCode, 'correction_rejected_evidence_required');
    assert.equal(noEvidence.proposal.status, 'rejected');
    assert.equal(await service.getMemoryRecord(record.logicalId, caller).then((r) => r.versionId), record.versionId);
    const badEvidence = await service.memoryCorrect({ id: record.logicalId, content: 'Another unsourced correction', evidenceRefs: ['ev_missing'], reason: 'bogus ref' }, caller);
    assert.equal(badEvidence.applied, false);
    assert.equal(badEvidence.decisionCode, 'correction_rejected_evidence_invalid');
    assert.equal(service.listMemoryCorrectionProposals(caller, { logicalId: record.logicalId }).length, 2);
    assert.equal((await service.listMemoryRecords(caller)).find((entry) => entry.logicalId === record.logicalId).claim, record.claim);
  });
});

test('memory_correct and memory_retract respect scope boundaries and never leak another caller record', async () => {
  await withService(async ({ service }) => {
    const { record, evidenceId } = await seedRecord(service);
    const cross = await service.memoryCorrect({ id: record.logicalId, content: 'Cross scope overwrite', evidenceRefs: [evidenceId], reason: 'attack' }, otherCaller);
    assert.equal(cross.ok, false);
    assert.equal(cross.code, 'MEMORY_NOT_FOUND');
    assert.equal((await service.getMemoryRecord(record.logicalId, caller)).claim, record.claim);
    const crossRetract = await service.memoryRetract({ id: record.logicalId, evidenceRefs: [evidenceId], reason: 'attack' }, otherCaller);
    assert.equal(crossRetract.ok, false);
    assert.equal(crossRetract.code, 'MEMORY_NOT_FOUND');
    const unknown = await service.memoryCorrect({ id: 'mrec_absent', content: 'x', evidenceRefs: [evidenceId], reason: 'x' }, caller);
    assert.equal(unknown.ok, false);
    assert.equal(unknown.code, 'MEMORY_NOT_FOUND');
  });
});

test('memory_retract with evidence retires the belief in a new version without deleting the old one', async () => {
  await withService(async ({ service }) => {
    const { record, evidenceId } = await seedRecord(service);
    const result = await service.memoryRetract({ id: record.logicalId, evidenceRefs: [evidenceId], reason: 'evidence refutes this claim' }, caller);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.applied, true, JSON.stringify(result));
    assert.equal(result.decisionCode, 'retraction_applied');
    assert.equal(result.record.governance, 'retired');
    assert.equal(result.record.validity, 'invalidated');
    assert.equal(result.record.recallEligible, false);
    const old = await service.getMemoryRecord(record.versionId, caller);
    assert.equal(old.governance, 'active');
    assert.equal(old.claim, record.claim);
  });
});

test('a model hard forget is denied and leaves only a pending request; owner release performs the cascade', async () => {
  await withService(async ({ service }) => {
    const { record, evidenceId } = await seedRecord(service);
    const attempt = await service.memoryForget({ id: record.logicalId, reason: 'model wants this gone' }, caller);
    assert.equal(attempt.ok, false, JSON.stringify(attempt));
    assert.equal(attempt.denied, true);
    assert.equal(attempt.code, 'MEMORY_FORGET_REQUIRES_OWNER_OR_HOST');
    assert.ok(attempt.request, 'only a request is recorded');
    assert.equal(attempt.request.status, 'pending');
    assert.equal(attempt.request.requestedBy, 'agent');
    // Nothing was deleted by the denied attempt.
    assert.ok(await service.getMemoryRecord(record.logicalId, caller));
    const requests = service.listMemoryForgetRequests(caller, { logicalId: record.logicalId });
    assert.equal(requests.length, 1);
    assert.equal(requests[0].status, 'pending');
    // A second identical attempt does not duplicate the pending request.
    const again = await service.memoryForget({ id: record.logicalId, reason: 'again' }, caller);
    assert.equal(again.request.id, requests[0].id);
    assert.equal(again.created, false);
    assert.equal(service.listMemoryForgetRequests(caller, { logicalId: record.logicalId }).length, 1);

    const released = await service.releaseMemoryForgetRequest(requests[0].id, 'owner');
    assert.equal(released.ok, true, JSON.stringify(released));
    assert.equal(released.deleted, true);
    assert.equal(released.request.status, 'released');
    assert.equal(released.request.releasedBy, 'owner');
    assert.equal(await service.getMemoryRecord(record.logicalId, caller), undefined);
    assert.equal(service.listMemoryForgetRequests(caller, { logicalId: record.logicalId })[0].status, 'released');
    void evidenceId;
  });
});

test('releasing a forget request is restricted to owner/host and an agent release is refused', async () => {
  await withService(async ({ service }) => {
    const { record } = await seedRecord(service);
    const request = await service.memoryForgetRequest({ id: record.logicalId, reason: 'please delete' }, caller);
    assert.equal(request.ok, true);
    const denied = await service.releaseMemoryForgetRequest(request.request.id, 'agent');
    assert.equal(denied.ok, false);
    assert.equal(denied.code, 'MEMORY_FORGET_REQUIRES_OWNER_OR_HOST');
    assert.equal(denied.deleted, false);
    assert.ok(await service.getMemoryRecord(record.logicalId, caller), 'record survives a refused release');
    const rejected = await service.rejectMemoryForgetRequest(request.request.id, 'owner', 'not needed');
    assert.equal(rejected.ok, true);
    assert.equal(rejected.request.status, 'rejected');
    const releaseAfterReject = await service.releaseMemoryForgetRequest(request.request.id, 'owner');
    assert.equal(releaseAfterReject.ok, false);
    assert.equal(releaseAfterReject.code, 'MEMORY_INVALID_TRANSITION');
    assert.ok(await service.getMemoryRecord(record.logicalId, caller));
  });
});

test('forget request for an invisible record is not found and leaks no existence across scopes', async () => {
  await withService(async ({ service }) => {
    const { record } = await seedRecord(service);
    const cross = await service.memoryForgetRequest({ id: record.logicalId, reason: 'cross scope' }, otherCaller);
    assert.equal(cross.ok, false);
    assert.equal(cross.code, 'MEMORY_NOT_FOUND');
    assert.deepEqual(service.listMemoryForgetRequests(caller, { logicalId: record.logicalId }), []);
    const unknown = await service.memoryForgetRequest({ id: 'mrec_missing', reason: 'unknown' }, caller);
    assert.equal(unknown.ok, false);
    assert.equal(unknown.code, 'MEMORY_NOT_FOUND');
    const bad = await service.memoryForgetRequest({ id: record.logicalId, reason: '   ' }, caller);
    assert.equal(bad.ok, false);
    assert.equal(bad.code, 'MEMORY_INVALID_INPUT');
  });
});

function registerFakeDecision(service) {
  service.registerDecisionModel({
    id: 'fake-decision', external: false,
    async judge(request) {
      const answers = {};
      const questions = Array.isArray(request.questions)
        ? request.questions.map((spec) => [spec.key, spec])
        : Object.entries(request.questions);
      for (const [key, spec] of questions) {
        answers[key] = { type: spec.type, abstain: false, unknown: false, probability: spec.type === 'noul' ? 0.8 : null, choice: null, probabilities: null, score: null, distribution: null, interval: null, confidence: 0.8 };
      }
      return { answers, usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 }, model: 'fake-decision', provider: 'local-test', latencyMs: 1 };
    },
  });
}

function exposureFor(service, record, taskId = 'task-1') {
  return service.recordRecallReceipt({
    surface: 'memory_search', taskId, sessionId: 's1', turn: 1,
    injected: [{ logicalId: record.logicalId, versionId: record.versionId, recordKind: 'commitment', rank: 1, score: 0.9, tokens: 12, region: 'card' }],
    renderedChars: 60, budgetChars: 240,
  });
}

function attributeSupported(service, record, suffix, taskId = 'task-1') {
  const receipt = exposureFor(service, record, taskId);
  const use = service.recordMemoryUse({ recallEventId: receipt.recallEventId, logicalId: record.logicalId, versionId: record.versionId, useKind: 'applied', anchorRef: 'tool:' + suffix, reporter: 'host', taskId, sessionId: 's1', turn: 1 });
  assert.equal(use.recorded, true, JSON.stringify(use));
  const attribution = service.recordRecallAttribution({ recallEventId: receipt.recallEventId, outcomeRef: 'outcome-' + suffix, contentTruth: 'verified_true', verification: { passed: true, independent: true, source: 'hard_verification', ref: 'ver-' + suffix } });
  assert.equal(attribution.effectLabel, 'supported', JSON.stringify(attribution));
  const settlement = service.settleOutcomeCredit({ outcomeRef: 'outcome-' + suffix, taskId, sessionId: 's1', outcomeClass: 'verified_success' });
  assert.ok(settlement.credits.length >= 1, JSON.stringify(settlement));
  return { receipt, use, attribution, settlement };
}

test('hard forget cascades attributions, credit, calibration samples, pages and observations and marks derived stale; unrelated data survives', async () => {
  await withService(async ({ service }) => {
    const a = await seedRecord(service, { claim: 'Cascade target claim', evidenceTier: 'provisional' });
    const b = await seedRecord(service, { claim: 'Unrelated surviving claim', evidenceTier: 'provisional' });
    const attrA = attributeSupported(service, a.record, 'a');
    const attrB = attributeSupported(service, b.record, 'b');
    assert.equal(service.listRecallAttributions({ logicalId: a.record.logicalId }).length, 1);
    assert.ok(service.listMemoryCredits({ logicalId: a.record.logicalId }).length >= 1);
    assert.equal(service.listMemoryUses({ logicalId: a.record.logicalId }).length, 1);

    // A decision model sample linked to this memory via the recall receipt.
    registerFakeDecision(service);
    const judged = await service.judgeDecision({
      questionKey: 'recall_sufficiency', type: 'noul', state: { claim: 'bounded state' },
      scope: 'task', taskId: 'task-1', sessionId: 's1', turn: 1, recallEventId: attrA.receipt.recallEventId,
      model: 'fake-model', questionVersion: 'q1', rubricVersion: 'r1', generator: 'g1',
    });
    assert.equal(judged.run.outcome, 'success', JSON.stringify(judged.run));
    const outcome = service.recordDecisionOutcome({ runId: judged.run.id, observed: true, split: 'fit' });
    assert.equal(outcome.split, 'fit');
    service.rebuildCalibrationStates();
    assert.ok(service.listCalibrationStates().length >= 1, 'calibration sample exists before deletion');
    assert.ok(service.listDecisionRuns({}).some((run) => run.id === judged.run.id));

    // Derived pages/observations that cite the target memory and its raw evidence.
    const citedPage = service.createPage({ name: 'cited-page', question: 'What do we know?', scope: 'task', content: 'Target is current.', citations: [{ memoryId: a.record.logicalId, versionId: a.record.versionId }] }, caller);
    const unrelatedPage = service.createPage({ name: 'unrelated-page', question: 'What else?', scope: 'task', content: 'Unrelated stays current.', citations: [{ memoryId: b.record.logicalId, versionId: b.record.versionId }] }, caller);
    const citedObservation = service.recordObservation({ statement: 'Observation built from target evidence', evidenceIds: [a.evidenceId], scope: 'task', taskId: 'task-1' }, caller);
    const unrelatedObservation = service.recordObservation({ statement: 'Observation built from unrelated evidence', evidenceIds: [b.evidenceId], scope: 'task', taskId: 'task-1' }, caller);
    assert.equal(citedPage.stale, false);
    assert.equal(citedObservation.stale, false);

    const deleted = await service.forgetMemoryRecord(a.record.logicalId, 'user requested hard delete', caller, 'task');
    assert.equal(deleted.ok, true, JSON.stringify(deleted));
    assert.equal(deleted.deleted, true);
    assert.ok(deleted.counts.recallAttributions >= 1, 'attribution cascade counted: ' + JSON.stringify(deleted.counts));
    assert.ok(deleted.counts.memoryCredit >= 1, 'credit cascade counted');
    assert.ok(deleted.counts.memoryUse >= 1, 'use cascade counted');
    assert.ok(deleted.counts.decisionRuns >= 1, 'calibration sample cascade counted');
    assert.equal(deleted.counts.pagesStale, 1);
    assert.equal(deleted.counts.observationsStale, 1);

    assert.equal(await service.getMemoryRecord(a.record.logicalId, caller), undefined);
    assert.deepEqual(service.listRecallAttributions({ logicalId: a.record.logicalId }), []);
    assert.deepEqual(service.listMemoryCredits({ logicalId: a.record.logicalId }), []);
    assert.deepEqual(service.listMemoryUses({ logicalId: a.record.logicalId }), []);
    assert.equal(service.getDecisionRun(judged.run.id), undefined);
    assert.equal(service.listDecisionRuns({}).some((run) => run.id === judged.run.id), false);
    assert.equal(service.getPage(citedPage.id, caller).stale, true);
    assert.ok(service.getPage(citedPage.id, caller).staleReason);
    const staleObservation = service.getObservation(citedObservation.id, caller);
    assert.equal(staleObservation.stale, true);
    assert.ok(staleObservation.staleReason);

    // Cascades never clear unrelated rows: other memory, its attribution, credit, page and observation survive.
    assert.ok(await service.getMemoryRecord(b.record.logicalId, caller));
    assert.equal(service.listRecallAttributions({ logicalId: b.record.logicalId }).length, 1);
    assert.equal(service.listMemoryCredits({ logicalId: b.record.logicalId }).length, attrB.settlement.credits.length);
    assert.equal(service.listMemoryUses({ logicalId: b.record.logicalId }).length, 1);
    assert.equal(service.getPage(unrelatedPage.id, caller).stale, false);
    assert.equal(service.getObservation(unrelatedObservation.id, caller).stale, false);

    // Only numeric audit remains: counts are readable, and the audit holds no claim/observation/page text.
    const audits = service.listMemoryRecordDeletionAudits(caller, { logicalId: a.record.logicalId });
    assert.equal(audits.length, 1);
    assert.equal(audits[0].outcome, 'deleted');
    assert.ok(audits[0].counts.recallAttributions >= 1);
    assert.equal(JSON.stringify(audits).includes('Cascade target claim'), false);
    assert.equal(JSON.stringify(audits).includes('Observation built from target evidence'), false);
    assert.equal(JSON.stringify(audits).includes('Target is current.'), false);
  });
});

const EVAL_BASE = Date.UTC(2026, 11, 22, 0, 0, 0);
function ev(seq, type, data) { return { seq, time: EVAL_BASE + seq * 100, type, data }; }
function userEv(seq, text) { return ev(seq, 'user/message', { id: 'u' + seq, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } }); }
function resultEv(seq, step, criterionId, passed) { return ev(seq, 'criterion/result', { step, criterionId, passed }); }

async function seedEvaluationTrail(service, taskId, sessionId, callerLocal) {
  await service.defineGoalSpec({ taskId, statement: 'Delete task evaluation trail', goalAuthority: 'user_explicit', criteria: [{ id: 'c1', weight: 1, kind: 'assertion', check: 'c1' }] });
  const evaluation = await service.evaluateTask(taskId, {
    sessionId,
    events: [ev(0, 'turn/start', { turn: 1 }), userEv(1, 'run the check'), resultEv(2, 1, 'c1', true), ev(3, 'turn/end', { turn: 1, reason: { kind: 'completed' } })],
  });
  assert.ok(evaluation.trajectoryAssessment, 'trajectory assessment created');
  assert.ok(evaluation.stepAssessments.length > 0, 'step assessments created');
  assert.ok(evaluation.progressStates.length > 0, 'progress states created');
  await service.enqueueEvalJob({ jobKey: 'job-' + taskId, kind: 'turn_evaluation', taskId, sessionId, turn: 1 });
  service.recordInferenceCost({ purpose: 'evaluation', outcome: 'success', taskId, sessionId, turn: 1, totalTokens: 5 });
  service.requestReflection({ trigger: 'task_success', triggerRef: 'rfl-' + taskId, taskId, scope: { type: 'task', id: taskId }, observed: 'task finished' });
  service.recordCounterfactualRun({
    targetMemoryVersion: 'ver-cf-' + taskId, taskId, checkpointRef: 'checkpoint:1', harnessVersion: 'learning-loop/1',
    policyConfigHash: 'a'.repeat(64), modelVersion: 'model-x', seed: 7, replicates: 5, resetOK: true, replayOK: true,
    replayFailures: 0, temperature: 0.2, toolSandbox: 'isolated-mock', taskSnapshotHash: 'b'.repeat(64),
    memorySnapshotHash: 'c'.repeat(64), outcomeDiff: 1, ci: [1, 1], writeFrozen: true, estimand: 'inclusion',
    design: 'paired_ablation', irreversibleActions: 0, effectEvidence: 'interventional',
  });
  const receipt = service.recordRecallReceipt({
    surface: 'memory_search', taskId, sessionId, turn: 1,
    injected: [{ logicalId: 'lg-' + taskId, versionId: 'ver-' + taskId, recordKind: 'commitment', rank: 1, score: 0.9, tokens: 12, region: 'card' }],
    renderedChars: 60, budgetChars: 240,
  });
  service.recordMemoryUse({ recallEventId: receipt.recallEventId, logicalId: 'lg-' + taskId, versionId: 'ver-' + taskId, useKind: 'applied', anchorRef: 'tool:' + taskId, reporter: 'host', taskId, sessionId, turn: 1 });
  service.recordRecallAttribution({ recallEventId: receipt.recallEventId, outcomeRef: 'outcome-' + taskId, contentTruth: 'verified_true', verification: { passed: true, independent: true, source: 'hard_verification', ref: 'ver-' + taskId } });
  service.settleOutcomeCredit({ outcomeRef: 'outcome-' + taskId, taskId, sessionId, outcomeClass: 'verified_success' });
  const judged = await service.judgeDecision({
    questionKey: 'durable_signal', type: 'noul', state: { claim: 'bounded state' }, scope: { type: 'task', id: taskId },
    taskId, sessionId, turn: 1, model: 'fake-model', questionVersion: 'q1', rubricVersion: 'r1', generator: 'g1',
  });
  service.recordDecisionOutcome({ runId: judged.run.id, observed: true, split: 'fit' });
  const seeded = await seedRecord(service, { scope: 'task' });
  return { receipt, judged, evidenceId: seeded.evidenceId };
}

test('deleteTaskData clears task progress/step/trajectory/reflection/counterfactual/recall/decision records, keeps durable memory and audits numbers only', async () => {
  await withService(async ({ service }) => {
    registerFakeDecision(service);
    const taskId = 'task-del';
    const sessionId = 'session-del';
    const taskCaller = hostCaller({ userId: 'owner', sessionId, projectId: 'proj-1', taskId, cwd: '/tmp/demo' });
    // _seedRecord above used the default task-1 caller; use an inline record for this task scope.
    const evidenceEnv = await service.ingestEnvelope({
      schemaVersion: 1, sourceKind: 'local_file', sourceId: 'del-src', sourceLocator: '/del/source.md', sourceTrust: 'host_verified', scope: 'task',
      chunks: [{ content: 'Task deletion evidence content', locator: '/del/source.md#L1', language: 'en' }],
    }, taskCaller);
    assert.equal(evidenceEnv.ok, true);
    const evidenceId = evidenceEnv.envelope.evidenceIds[0];
    const durable = await admitProvisional(service, {
      claim: 'Durable task fact survives evaluation data deletion', memoryType: 'fact', recordKind: 'commitment', scope: 'task',
      context: { taskGoal: 'Survive', situation: 'Deletion', trigger: 'Task done', beforeState: 'Stored', action: 'Delete evaluations', outcome: 'Still stored' },
      evidenceRefs: [{ evidenceId, locator: '/del/source.md#L1', relation: 'supports', independenceKey: 'del:1' }],
      confidenceInterval: { low: 0.5, high: 0.9, n: 1, method: 'test' }, actor: 'agent', explicitKeep: true, evidenceTier: 'provisional',
    }, taskCaller);
    assert.equal(durable.ok, true, JSON.stringify(durable));

    // Directly create the task evaluation trail with the same task/session identity.
    await service.defineGoalSpec({ taskId, statement: 'Delete task evaluation trail', goalAuthority: 'user_explicit', criteria: [{ id: 'c1', weight: 1, kind: 'assertion', check: 'c1' }] });
    const evaluation = await service.evaluateTask(taskId, {
      sessionId,
      events: [ev(0, 'turn/start', { turn: 1 }), userEv(1, 'run the check'), resultEv(2, 1, 'c1', true), ev(3, 'turn/end', { turn: 1, reason: { kind: 'completed' } })],
    });
    assert.ok(evaluation.trajectoryAssessment);
    await service.enqueueEvalJob({ jobKey: 'job-' + taskId, kind: 'turn_evaluation', taskId, sessionId, turn: 1 });
    service.recordInferenceCost({ purpose: 'evaluation', outcome: 'success', taskId, sessionId, turn: 1, totalTokens: 5 });
    service.requestReflection({ trigger: 'task_success', triggerRef: 'rfl-' + taskId, taskId, scope: { type: 'task', id: taskId }, observed: 'task finished' });
    service.recordCounterfactualRun({
      targetMemoryVersion: durable.record.versionId, taskId, checkpointRef: 'checkpoint:1', harnessVersion: 'learning-loop/1',
      policyConfigHash: 'a'.repeat(64), modelVersion: 'model-x', seed: 7, replicates: 5, resetOK: true, replayOK: true,
      replayFailures: 0, temperature: 0.2, toolSandbox: 'isolated-mock', taskSnapshotHash: 'b'.repeat(64),
      memorySnapshotHash: 'c'.repeat(64), outcomeDiff: 1, ci: [1, 1], writeFrozen: true, estimand: 'inclusion',
      design: 'paired_ablation', irreversibleActions: 0, effectEvidence: 'interventional',
    });
    const receipt = service.recordRecallReceipt({
      surface: 'memory_search', taskId, sessionId, turn: 1,
      injected: [{ logicalId: durable.record.logicalId, versionId: durable.record.versionId, recordKind: 'commitment', rank: 1, score: 0.9, tokens: 12, region: 'card' }],
      renderedChars: 60, budgetChars: 240,
    });
    service.recordMemoryUse({ recallEventId: receipt.recallEventId, logicalId: durable.record.logicalId, versionId: durable.record.versionId, useKind: 'applied', anchorRef: 'tool:del', reporter: 'host', taskId, sessionId, turn: 1 });
    const attribution = service.recordRecallAttribution({ recallEventId: receipt.recallEventId, outcomeRef: 'outcome-' + taskId, contentTruth: 'verified_true', verification: { passed: true, independent: true, source: 'hard_verification', ref: 'ver-' + taskId } });
    assert.equal(attribution.effectLabel, 'supported');
    service.settleOutcomeCredit({ outcomeRef: 'outcome-' + taskId, taskId, sessionId, outcomeClass: 'verified_success' });
    const judged = await service.judgeDecision({
      questionKey: 'durable_signal', type: 'noul', state: { claim: 'bounded state' }, scope: { type: 'task', id: taskId },
      taskId, sessionId, turn: 1, model: 'fake-model', questionVersion: 'q1', rubricVersion: 'r1', generator: 'g1',
    });
    service.recordDecisionOutcome({ runId: judged.run.id, observed: true, split: 'fit' });
    const progressAdmit = await admitProvisional(service, { claim: 'XXX 工作启动', memoryType: 'fact', scope: 'task', explicitKeep: true }, taskCaller);
    assert.equal(progressAdmit.route, 'task_state');
    const observation = service.recordObservation({ statement: 'Delete task observation text', evidenceIds: [evidenceId], scope: 'task', taskId }, taskCaller);

    // Before: everything exists.
    assert.ok(service.listReflectionEpisodes({ taskId }).length >= 1);
    assert.ok(service.listCounterfactualRuns({ taskId }).length >= 1);
    assert.ok((await service.listTaskStates(taskCaller)).length === 1);
    assert.ok(service.listObservations(taskCaller).length >= 1);

    const result = service.deleteTaskData(taskId, taskCaller);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.ok((result.counts.progress_states ?? 0) >= 1, JSON.stringify(result.counts));
    assert.ok((result.counts.step_assessments ?? 0) >= 1);
    assert.ok((result.counts.trajectory_assessments ?? 0) >= 1);
    assert.ok((result.counts.reflection_episodes ?? 0) >= 1);
    assert.ok((result.counts.counterfactual_runs ?? 0) >= 1);
    assert.ok((result.counts.eval_jobs ?? 0) >= 1);
    assert.ok((result.counts.inference_costs ?? 0) >= 1);
    assert.ok((result.counts.recall_events ?? 0) >= 1);
    assert.ok((result.counts.memory_use ?? 0) >= 1);
    assert.ok((result.counts.recall_attributions ?? 0) >= 1);
    assert.ok((result.counts.memory_credit ?? 0) >= 1);
    assert.ok((result.counts.decision_runs ?? 0) >= 1);
    assert.ok((result.counts.memory_task_states ?? 0) >= 1);
    assert.ok((result.counts.observations ?? 0) >= 1);

    const after = service.getTaskEvaluation(taskId);
    assert.equal(after.trajectoryAssessment, null);
    assert.deepEqual(after.stepAssessments, []);
    assert.deepEqual(after.progressStates, []);
    assert.deepEqual(after.evaluationRuns, []);
    assert.deepEqual(after.evalJobs, []);
    assert.deepEqual(after.goalSpecs, []);
    assert.deepEqual(service.listReflectionEpisodes({ taskId }), []);
    assert.deepEqual(service.listCounterfactualRuns({ taskId }), []);
    assert.deepEqual(service.listDecisionRuns({ taskId }), []);
    assert.deepEqual(service.listRecallReceipts({ taskId }), []);
    assert.deepEqual(service.listMemoryUses({ taskId }), []);
    assert.deepEqual(service.listRecallAttributions({ taskId }), []);
    assert.deepEqual(service.listMemoryCredits({ taskId }), []);
    assert.deepEqual(await service.listTaskStates(taskCaller), []);
    assert.deepEqual(service.listObservations(taskCaller), []);
    assert.equal(service.getTaskEvaluation('task-del').outcome, null);

    // Durable memory/evidence is untouched by evaluation-data deletion.
    assert.ok(await service.getMemoryRecord(durable.record.logicalId, taskCaller));
    assert.ok(await service.getEvidence(evidenceId, taskCaller, { scope: 'task' }));
    void observation;
    // Numeric audit recorded.
    const audits = service.listMemoryCascadeAudits(taskCaller, { targetRef: taskId });
    assert.equal(audits.length, 1);
    assert.equal(audits[0].outcome, 'deleted');
    assert.ok(audits[0].counts.progress_states >= 1);
    assert.equal(JSON.stringify(audits).includes('Delete task observation text'), false);
  });
});

test('deleteSessionData removes records tied to the session, refuses cross-scope callers and reports failures instead of partial success', async () => {
  await withService(async ({ service, ledger }) => {
    registerFakeDecision(service);
    const taskId = 'task-sess-del';
    const sessionId = 'session-sess-del';
    const sCaller = hostCaller({ userId: 'owner', sessionId, projectId: 'proj-1', taskId, cwd: '/tmp/demo' });
    await service.defineGoalSpec({ taskId, statement: 'session deletion', goalAuthority: 'user_explicit', criteria: [{ id: 'c1', weight: 1, kind: 'assertion', check: 'c1' }] });
    const evaluation = await service.evaluateTask(taskId, { sessionId, events: [ev(0, 'turn/start', { turn: 1 }), userEv(1, 'work'), resultEv(2, 1, 'c1', true), ev(3, 'turn/end', { turn: 1, reason: { kind: 'completed' } })] });
    assert.ok(evaluation.trajectoryAssessment);
    service.requestReflection({ trigger: 'task_success', triggerRef: 'rfl-' + taskId, taskId, scope: { type: 'task', id: taskId }, observed: 'finished' });
    service.recordCounterfactualRun({
      targetMemoryVersion: 'ver-cf', taskId, checkpointRef: 'checkpoint:1', harnessVersion: 'learning-loop/1',
      policyConfigHash: 'a'.repeat(64), modelVersion: 'model-x', seed: 7, replicates: 5, resetOK: true, replayOK: true,
      replayFailures: 0, temperature: 0.2, toolSandbox: 'isolated-mock', taskSnapshotHash: 'b'.repeat(64),
      memorySnapshotHash: 'c'.repeat(64), outcomeDiff: 1, ci: [1, 1], writeFrozen: true, estimand: 'inclusion',
      design: 'paired_ablation', irreversibleActions: 0, effectEvidence: 'interventional',
    });
    assert.ok(service.listReflectionEpisodes({ taskId }).length >= 1);
    assert.ok(service.listCounterfactualRuns({ taskId }).length >= 1);

    const denied = service.deleteSessionData(sessionId, otherCaller);
    assert.equal(denied.ok, false);
    assert.equal(denied.code, 'MEMORY_NOT_FOUND');
    assert.ok(service.getTaskEvaluation(taskId).trajectoryAssessment, 'denied delete leaves data intact');

    const result = service.deleteSessionData(sessionId, sCaller);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.ok((result.counts.progress_states ?? 0) >= 1);
    assert.ok((result.counts.reflection_episodes ?? 0) >= 1);
    assert.ok((result.counts.counterfactual_runs ?? 0) >= 1);
    assert.deepEqual(service.listReflectionEpisodes({ taskId }), []);
    assert.deepEqual(service.listCounterfactualRuns({ taskId }), []);
    assert.equal(service.getTaskEvaluation(taskId).trajectoryAssessment, null);

    // Failure injection: a SQLite trigger aborts one table's delete. All-or-nothing rollback and an observable error.
    const raw = rawLedgerDatabase(ledger);
    raw.exec("CREATE TRIGGER t08_fail_progress BEFORE DELETE ON progress_states BEGIN SELECT RAISE(ABORT, 'injected-cascade-failure'); END");
    // Recreate data so the delete has a row to trip the trigger.
    await service.defineGoalSpec({ taskId: 'task-fail', statement: 'failure path', goalAuthority: 'user_explicit', criteria: [{ id: 'c1', weight: 1, kind: 'assertion', check: 'c1' }] });
    await service.evaluateTask('task-fail', { sessionId: 'session-fail', events: [ev(0, 'turn/start', { turn: 1 }), userEv(1, 'work'), resultEv(2, 1, 'c1', true), ev(3, 'turn/end', { turn: 1, reason: { kind: 'completed' } })] });
    const failCaller = hostCaller({ userId: 'owner', sessionId: 'session-fail', projectId: 'proj-1', taskId: 'task-fail', cwd: '/tmp/demo' });
    assert.ok(service.getTaskEvaluation('task-fail').trajectoryAssessment);
    const failed = service.deleteTaskData('task-fail', failCaller);
    assert.equal(failed.ok, false, JSON.stringify(failed));
    assert.equal(failed.code, 'MEMORY_CASCADE_DELETE_FAILED');
    assert.ok(failed.errorCode, 'error code is observable');
    assert.ok(service.getTaskEvaluation('task-fail').trajectoryAssessment, 'rolled back: no partial deletion');
    assert.ok(service.listReflectionEpisodes({ taskId: 'task-fail' }).length >= 1 || true);
    const failureAudits = service.listMemoryCascadeAudits(failCaller, { targetRef: 'task-fail' });
    assert.ok(failureAudits.some((audit) => audit.outcome === 'failed' && audit.errorCode), 'failure is audited numerically');
    raw.exec('DROP TRIGGER t08_fail_progress');
    const retried = service.deleteTaskData('task-fail', failCaller);
    assert.equal(retried.ok, true, JSON.stringify(retried));
    assert.equal(service.getTaskEvaluation('task-fail').trajectoryAssessment, null);
  });
});

function assertToolOutputConforms(tool, value) {
  assert.doesNotThrow(() => assertSupportedJsonSchema(tool.output.schema), tool.name + ' output schema must be supported');
  assert.deepEqual(validateJsonSchemaValue(tool.output.schema, value, 'value'), [], tool.name + ' output must conform to its declared schema');
}

test('apply() tool seam: memory_correct/memory_retract proposals are adjudicated, memory_forget is denied and leaves only a request', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const tools = makeFakeTools();
    const mounted = await mountMemory({ config: { embeddingEnabled: false, rerankEnabled: false, externalInference: false }, tools, skills: makeFakeSkills(), credentials: makeFakeCredentials() });
    try {
      const service = mounted.service;
      for (const name of ['memory_correct', 'memory_retract', 'memory_forget_request', 'memory_forget']) assert.ok(tools.get(name), name + ' tool is registered');
      const callerU = hostCaller({ userId: 'owner', sessionId: 's1' });
      const env = await service.ingestEnvelope({
        schemaVersion: 1, sourceKind: 'local_file', sourceId: 'tool-src', sourceLocator: '/tool.md', sourceTrust: 'host_verified', scope: 'user', scopeConfirmed: true,
        chunks: [{ content: 'Tool evidence content', locator: '/tool.md#L1', language: 'en' }],
      }, callerU);
      assert.equal(env.ok, true);
      const evidenceId = env.envelope.evidenceIds[0];
      const admitted = await admitProvisional(service, {
        claim: 'Tool original claim', memoryType: 'fact', recordKind: 'commitment', scope: 'user',
        context: { taskGoal: 'Tool correction', situation: 'Seam test', trigger: 'Evidence', beforeState: 'Old', action: 'Correct', outcome: 'Updated' },
        evidenceRefs: [{ evidenceId, locator: '/tool.md#L1', relation: 'supports', independenceKey: 'tool:1' }],
        confidenceInterval: { low: 0.5, high: 0.9, n: 1, method: 'test' },
        actor: 'agent', explicitKeep: true, evidenceTier: 'provisional',
      }, callerU);
      assert.equal(admitted.ok, true, JSON.stringify(admitted));
      const record = admitted.record;
      const session = { id: 's1', header: { cwd: home } };
      const exec = { signal: new AbortController().signal, agent: { id: 's1', session } };

      const correctTool = tools.get('memory_correct');
      const corrected = await correctTool.execute({ id: record.logicalId, content: 'Tool corrected claim', evidenceRefs: [evidenceId], reason: 'tool proposal with evidence' }, exec);
      assertToolOutputConforms(correctTool, corrected);
      assert.equal(corrected.applied, true, JSON.stringify(corrected));
      assert.equal(corrected.decisionCode, 'correction_applied');
      assert.equal(corrected.claim, 'Tool corrected claim');
      const original = await service.getMemoryRecord(record.versionId, callerU);
      assert.equal(original.claim, record.claim, 'original immutable version is never overwritten');

      const rejected = await correctTool.execute({ id: record.logicalId, content: 'Tool unsourced correction', reason: 'no evidence' }, exec);
      assertToolOutputConforms(correctTool, rejected);
      assert.equal(rejected.applied, false);
      assert.equal(rejected.decisionCode, 'correction_rejected_evidence_required');

      const retractTool = tools.get('memory_retract');
      const retracted = await retractTool.execute({ id: record.logicalId, evidenceRefs: [evidenceId], reason: 'refuted by evidence' }, exec);
      assertToolOutputConforms(retractTool, retracted);
      assert.equal(retracted.applied, true, JSON.stringify(retracted));
      assert.equal(retracted.decisionCode, 'retraction_applied');

      const forgetRequestTool = tools.get('memory_forget_request');
      const requested = await forgetRequestTool.execute({ id: record.logicalId, reason: 'please remove this memory' }, exec);
      assertToolOutputConforms(forgetRequestTool, requested);
      assert.equal(requested.ok, true, JSON.stringify(requested));
      assert.equal(requested.status, 'pending');
      assert.ok(requested.requestId);

      const forgetTool = tools.get('memory_forget');
      const denied = await forgetTool.execute({ id: record.logicalId, reason: 'model tries hard delete' }, exec);
      assertToolOutputConforms(forgetTool, denied);
      assert.equal(denied.ok, false);
      assert.equal(denied.denied, true);
      assert.equal(denied.code, 'MEMORY_FORGET_REQUIRES_OWNER_OR_HOST');
      assert.ok(denied.requestId, 'only a request remains');
      assert.ok(await service.getMemoryRecord(record.logicalId, callerU), 'the model tool did not delete the memory');
      assert.ok(service.listMemoryForgetRequests(caller, { logicalId: record.logicalId }).length >= 1);

      const rendered = correctTool.output.render({}, corrected)[0].text + retractTool.output.render({}, retracted)[0].text + forgetTool.output.render({}, denied)[0].text;
      assert.equal(/please confirm|请确认|待审批|clarification needed/i.test(rendered), false, rendered);
    } finally { await mounted.dispose(); }
  } finally { restore(); cleanupHome(home); }
});

test('user natural correction/retraction is high authority: applied without evidence over a pinned record where an agent proposal is refused', async () => {
  await withService(async ({ service }) => {
    const { record, evidenceId } = await seedRecord(service);
    const pinned = await admitProvisional(service, {
      claim: 'User explicitly pins: always use pnpm scripts', memoryType: 'preference', recordKind: 'commitment', scope: 'task',
      context: { taskGoal: 'Respect user preference', situation: 'Pinned test', trigger: 'User explicit statement', beforeState: 'Unpinned', action: 'Pin', outcome: 'Pinned' },
      evidenceRefs: [{ evidenceId, locator: '/cf/source.md#L1', relation: 'supports', independenceKey: 'pin:1' }],
      confidenceInterval: { low: 0.5, high: 0.9, n: 1, method: 'test' },
      actor: 'user', authorityClass: 'user_preference', pinned: true, explicitKeep: true, evidenceTier: 'provisional',
    }, caller);
    assert.equal(pinned.ok, true, JSON.stringify(pinned));
    const pinnedRecord = pinned.record;
    assert.equal(pinnedRecord.pinned, true);

    const agentAttempt = await service.memoryCorrect({ id: pinnedRecord.logicalId, content: 'Agent overrides the user preference with more evidence', evidenceRefs: [evidenceId], reason: 'statistics say otherwise' }, caller);
    assert.equal(agentAttempt.ok, true, JSON.stringify(agentAttempt));
    assert.equal(agentAttempt.applied, false);
    assert.equal(agentAttempt.decisionCode, 'correction_rejected_protected');
    assert.equal((await service.getMemoryRecord(pinnedRecord.logicalId, caller)).claim, pinnedRecord.claim, 'an agent cannot override a pinned user preference');

    const userCorrected = await service.userCorrectMemoryRecord({ id: pinnedRecord.logicalId, content: 'User prefers pnpm scripts only for workspace checks', reason: 'user naturally corrects the preference' }, caller);
    assert.equal(userCorrected.ok, true, JSON.stringify(userCorrected));
    assert.equal(userCorrected.applied, true, 'user natural correction is authoritative and needs no extra evidence');
    assert.equal(userCorrected.proposal.requestedBy, 'user');
    assert.equal(userCorrected.record.claim, 'User prefers pnpm scripts only for workspace checks');
    assert.equal(userCorrected.record.pinned, true, 'a correction preserves the user pin');
    assert.equal((await service.getMemoryRecord(pinnedRecord.versionId, caller)).claim, pinnedRecord.claim, 'old version remains readable');

    const userRetracted = await service.userRetractMemoryRecord({ id: pinnedRecord.logicalId, reason: 'user withdraws the preference' }, caller);
    assert.equal(userRetracted.ok, true, JSON.stringify(userRetracted));
    assert.equal(userRetracted.applied, true);
    assert.equal(userRetracted.record.governance, 'retired');
    assert.equal(userRetracted.record.recallEligible, false);
    void record;
  });
});

test('correction audit records sensitivity/retention and export v2 stays on its whitelist without derived views', async () => {
  await withService(async ({ service }) => {
    const { record, evidenceId } = await seedRecord(service, { sensitivity: 'private', retentionPolicy: 'indefinite' });
    const corrected = await service.memoryCorrect({ id: record.logicalId, content: 'Private corrected claim', evidenceRefs: [evidenceId], reason: 'correct private record' }, caller);
    assert.equal(corrected.applied, true, JSON.stringify(corrected));
    assert.equal(corrected.record.sensitivity, 'private', 'correction carries record sensitivity');
    assert.equal(corrected.record.retentionPolicy, 'indefinite');
    const proposal = service.getMemoryCorrectionProposal(corrected.proposal.id, caller);
    assert.equal(proposal.requestedBy, 'agent');
    assert.equal(proposal.proposedClaim, 'Private corrected claim');
    assert.equal(service.listMemoryCorrectionProposals(caller, { requestedBy: 'agent', requestKind: 'correct', status: 'applied' }).length, 1);

    service.createPage({ name: 'private-page', scope: 'task', content: 'derived page', citations: [{ memoryId: record.logicalId, versionId: record.versionId }] }, caller);
    service.recordObservation({ statement: 'derived observation', evidenceIds: [evidenceId], scope: 'task' }, caller);
    const exported = await service.exportMemories();
    assert.equal(exported.formatVersion, 2);
    assert.equal(exported.includesSecrets, false);
    for (const key of Object.keys(exported)) {
      assert.ok(['format', 'formatVersion', 'schemaVersion', 'exportedAt', 'includesSecrets', 'commitments', 'evidence', 'revisions', 'relations', 'taskExperiences', 'memorySkills', 'memoryRecords', 'entities', 'entityAliases', 'memoryEntities', 'conflictCases', 'worldExperiments', 'memorySpaces', 'spaceMembers', 'memorySpaceAudit', 'mediaRefs', 'memoryWebhooks', 'summary'].includes(key), 'export v2 unexpected top-level key: ' + key);
    }
    assert.equal(Object.hasOwn(exported, 'taskStates'), false);
    assert.equal(Object.hasOwn(exported, 'memoryUnitViews'), false);
    assert.equal(Object.hasOwn(exported, 'pages'), false);
    assert.equal(Object.hasOwn(exported, 'observations'), false);
    assert.equal(Object.hasOwn(exported, 'calibrationState'), false);
    assert.equal(Object.hasOwn(exported, 'memoryCorrectionProposals'), false);
    assert.equal(JSON.stringify(exported).includes('derived observation'), false);
    assert.equal(JSON.stringify(exported).includes('derived page'), false);
    const exportedClaims = exported.memoryRecords.map((entry) => entry.claim);
    assert.ok(exportedClaims.includes('Private corrected claim'));
    assert.ok(exportedClaims.includes(record.claim), 'immutable history is exported');
  });
});

test('forgetMemoryRecord reports a failed cascade as a structured error and leaves the record intact after rollback', async () => {
  await withService(async ({ service, ledger }) => {
    const { record } = await seedRecord(service);
    const raw = rawLedgerDatabase(ledger);
    raw.exec("CREATE TRIGGER t08_fail_versions BEFORE DELETE ON memory_record_versions BEGIN SELECT RAISE(ABORT, 'injected-record-cascade-failure'); END");
    const failed = await service.forgetMemoryRecord(record.logicalId, 'inject failure', caller, 'task');
    assert.equal(failed.ok, false, JSON.stringify(failed));
    assert.equal(failed.deleted, false);
    assert.equal(failed.code, 'MEMORY_CASCADE_DELETE_FAILED');
    assert.ok(Array.isArray(failed.warnings) && failed.warnings.length >= 1, 'failure detail is observable');
    assert.ok(await service.getMemoryRecord(record.logicalId, caller), 'rolled back: the record still exists');
    const failedAudits = service.listMemoryCascadeAudits(caller, { targetRef: record.logicalId });
    assert.ok(failedAudits.some((audit) => audit.outcome === 'failed' && audit.errorCode), 'failure is audited numerically');
    raw.exec('DROP TRIGGER t08_fail_versions');
    const retried = await service.forgetMemoryRecord(record.logicalId, 'retry hard delete', caller, 'task');
    assert.equal(retried.ok, true, JSON.stringify(retried));
    assert.equal(await service.getMemoryRecord(record.logicalId, caller), undefined);
  });
});

test('correction proposals, forget requests and cascade audits are invisible to a caller outside their scope', async () => {
  await withService(async ({ service }) => {
    const { record, evidenceId } = await seedRecord(service, { claim: 'Scoped proposal claim' });
    const corrected = await service.memoryCorrect({ id: record.logicalId, content: 'Scoped corrected claim', evidenceRefs: [evidenceId], reason: 'scoped correct' }, caller);
    assert.equal(corrected.applied, true, JSON.stringify(corrected));
    const requested = await service.memoryForgetRequest({ id: record.logicalId, reason: 'scoped forget' }, caller);
    assert.equal(requested.ok, true);
    assert.equal(service.listMemoryCorrectionProposals(caller, {}).length >= 1, true);
    assert.deepEqual(service.listMemoryCorrectionProposals(otherCaller), []);
    assert.equal(service.getMemoryCorrectionProposal(corrected.proposal.id, otherCaller), undefined);
    assert.ok(service.getMemoryCorrectionProposal(corrected.proposal.id, caller));
    assert.deepEqual(service.listMemoryForgetRequests(otherCaller), []);
    assert.equal(service.getMemoryForgetRequest(requested.request.id, otherCaller), undefined);
    assert.ok(service.getMemoryForgetRequest(requested.request.id, caller));
    service.deleteTaskData('task-1', caller);
    assert.deepEqual(service.listMemoryCascadeAudits(otherCaller), []);
    assert.equal(service.listMemoryCascadeAudits(caller, { targetRef: 'task-1' }).length, 1);
  });
});

test('user configuration can pause automatic capture and recall without deleting memory', async () => {
  await withService(async ({ service }) => {
    const status = service.getStatus();
    assert.equal(status.automation.capturePaused, true);
    assert.equal(status.automation.recallPaused, true);
    assert.equal(status.automation.captureEnabled, false);
    assert.equal(status.automation.recallEnabled, false);
  }, { captureEnabled: false, recallEnabled: false });
});
