import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DomainError } from 'dsh-copilot-contracts';
import { NapiMemoryModule } from '../dist/adapters/napi-memory-module.js';

function tempDir(label) { return mkdtempSync(join(tmpdir(), `dsh-memory-decision-credit-${label}-`)); }
function mutableClock(iso) { let value = iso; return { now: () => value, monotonicNowMs: () => 0, set(next) { value = next; } }; }
function sequentialIds() { let next = 0; return { next(prefix) { next += 1; return `${prefix}_${next}`; } }; }
async function rejection(promise) { return promise.then(() => { throw new Error('expected rejection'); }, (error) => error); }
function assertDomain(error, code) {
  assert.ok(error instanceof DomainError, 'expected a DomainError: ' + String(error?.stack ?? error));
  assert.equal(error.code, code);
  return error;
}

const actor = {
  principal: { id: 'owner', kind: 'owner' },
  scopes: [{ kind: 'user', id: 'owner' }, { kind: 'project', id: 'proj-alpha' }, { kind: 'session', id: 'sess-alpha' }, { kind: 'task', id: 'task-alpha' }],
  isSubagent: false,
  roles: ['owner'],
};
function ctx(requestId) { return { actor, purpose: 'tool', requestId }; }
const project = { kind: 'project', id: 'proj-alpha' };

function fakeDecisionModel() {
  const calls = [];
  return {
    calls,
    async judge(request) {
      calls.push(request);
      const answers = {};
      for (const [key] of Object.entries(request.questions)) {
        if (key.startsWith('abstain')) {
          answers[key] = { type: 'noul', abstain: true, unknown: false, probability: null, choice: null, probabilities: null, score: null, distribution: null, interval: null, confidence: null };
        } else if (key.startsWith('unknown')) {
          answers[key] = { type: 'noul', abstain: true, unknown: true, probability: null, choice: null, probabilities: null, score: null, distribution: null, interval: null, confidence: null };
        } else {
          answers[key] = { type: 'noul', abstain: false, unknown: false, probability: 0.8, choice: null, probabilities: null, score: null, distribution: null, interval: null, confidence: 0.8 };
        }
      }
      return { answers, usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 }, model: 'test-model', provider: 'test-provider', latencyMs: 7 };
    },
  };
}

test('decision and recall-credit use cases round-trip through the real napi addon', async () => {
  const dir = tempDir('roundtrip');
  const decisionModel = fakeDecisionModel();
  const module = await NapiMemoryModule.open({
    databasePath: join(dir, 'memory.sqlite'),
    busyTimeoutMs: 500,
    readers: 2,
    clock: mutableClock('2026-12-24T04:00:00.000Z'),
    ids: sequentialIds(),
    decisionModel,
  });
  try {
    const created = await module.ingest({ action: 'envelope', envelope: {
      sourceKind: 'session_log', sourceId: 'session-alpha:turn:1', sourceLocator: 'session://session-alpha/events/1',
      recordedAt: '2026-12-24T04:00:00.000Z', occurredAt: '2026-12-24T04:00:00.000Z', scope: project,
      blocks: [{ ordinal: 0, content: 'The deployment guide uses the blue pipeline.', locator: 'message:0' }],
    } }, ctx('ingest'));
    const remembered = await module.remember({ action: 'candidate', input: {
      content: 'The deployment guide uses the blue pipeline.', kind: 'fact', scope: project,
      evidenceRefs: [created.evidenceIds[0]], confidence: 0.9,
    } }, ctx('remember'));
    assert.equal(remembered.accepted, true);
    const recordId = remembered.record.id;

    // Real recall with a receipt context persists a receipt built from the actual returned items.
    const recalled = await module.recall({
      query: 'deployment guide blue pipeline', scopes: [project], statuses: ['candidate'], includeHistory: true,
      receipt: { surface: 'memory_search', taskId: 'task-alpha', sessionId: 'sess-alpha', turn: 1, step: 1, scope: project },
    }, ctx('recall-receipt'));
    assert.equal(recalled.items.length, 1);
    assert.equal(typeof recalled.recallEventId, 'string');
    const withoutReceipt = await module.recall({ query: 'deployment guide blue pipeline', scopes: [project], statuses: ['candidate'], includeHistory: true }, ctx('recall-no-receipt'));
    assert.equal(withoutReceipt.recallEventId, undefined, 'no receipt is recorded unless the host asks for one');
    const receiptList = await module.credit({ action: 'list-receipts' }, ctx('receipts'));
    assert.equal(receiptList.receipts.length, 1);

    const view = await module.credit({ action: 'get-receipt', recallEventId: recalled.recallEventId }, ctx('receipt-view'));
    const injected = view.receiptView.injected[0];
    assert.equal(injected.logicalId, recordId);
    assert.ok(injected.versionId.startsWith(recordId + '@r'));
    assert.equal(view.receiptView.items[0].observedUse, 'none_observed');
    assert.equal(view.receiptView.items[0].whySelected.includes('rank=1'), true);
    assert.equal(view.receiptView.taskId, 'task-alpha');
    assert.equal(view.receiptView.surface, 'memory_search');

    // Memory use is recorded only for an exposed id@version; duplicates are idempotent, missing anchors rejected.
    const used = await module.credit({ action: 'record-use', input: {
      recallEventId: recalled.recallEventId, useKind: 'applied', anchorRef: 'anchor:ts-1',
    } }, ctx('use'));
    assert.equal(used.useResult.recorded, true);
    assert.equal(used.useResult.use.useKind, 'applied');
    assert.equal(used.useResult.use.selfReported, false);
    assert.equal(used.useResult.use.versionId, injected.versionId);
    const duplicate = await module.credit({ action: 'record-use', input: {
      recallEventId: recalled.recallEventId, useKind: 'applied', anchorRef: 'anchor:ts-1',
    } }, ctx('use-again'));
    assert.equal(duplicate.useResult.code, 'MEMORY_USE_ALREADY_RECORDED');
    assertDomain(await rejection(module.credit({ action: 'record-use', input: {
      recallEventId: recalled.recallEventId, useKind: 'cited',
    } }, ctx('use-bad'))), 'MEMORY_INVALID_INPUT');

    const attribution = (await module.credit({ action: 'record-attribution', input: {
      recallEventId: recalled.recallEventId,
      contentTruth: 'verified_true',
      verification: { ref: 'ver-ts-1', passed: true, independent: true, source: 'hard_verification' },
      outcomeRef: 'outcome-ts-1', independenceKey: 'indep-ts-1', independence: 1,
    } }, ctx('attribution'))).attribution;
    assert.equal(attribution.effectLabel, 'supported');
    assert.equal(attribution.effectEvidence, 'evidential');
    assert.equal(attribution.creditEligible, true);
    assert.equal(attribution.use.useEvidence, 'applied');
    assert.equal(attribution.use.observedUse, true);

    // Judge through the explicit host decision-model port. Rust normalizes and persists the run.
    const judged = await module.decision({ action: 'judge', input: {
      questionKey: 'ship-it', type: 'noul', state: { release: 'ready' }, model: 'test-model',
      generator: 'ts-gen', threshold: 0.5, intendedUse: 'analysis', scope: project,
    } }, ctx('judge'));
    assert.equal(decisionModel.calls.length, 1);
    assert.equal(decisionModel.calls[0].questions['ship-it'].type, 'noul');
    const run = judged.result.run;
    assert.equal(run.outcome, 'success');
    assert.equal(run.raw.probability, 0.8);
    assert.equal(run.decision, 'yes');
    assert.equal(run.applied, false);
    assert.equal(run.gateEligible, false);
    assert.equal(run.applyReason, 'policy-not-frozen');
    assert.equal(run.totalTokens, 12);

    // Abstain/unknown stay null, never fabricated zero; invalid input is rejected.
    const abstained = await module.decision({ action: 'judge', input: {
      questionKey: 'abstain-ship-it', type: 'noul', state: { release: 'ready' }, model: 'test-model', scope: project,
    } }, ctx('judge-abstain'));
    assert.equal(abstained.result.run.decision, 'abstain');
    assert.equal(abstained.result.run.probability, null);
    assert.equal(abstained.result.run.abstain, true);
    const unknown = await module.decision({ action: 'judge', input: {
      questionKey: 'unknown-ship-it', type: 'noul', state: { release: 'ready' }, model: 'test-model', scope: project,
    } }, ctx('judge-unknown'));
    assert.equal(unknown.result.run.decision, 'unknown');
    assert.equal(unknown.result.run.probability, null);
    assertDomain(await rejection(module.decision({ action: 'judge', input: { questionKey: '  ', type: 'noul', state: 'x' } }, ctx('judge-bad'))), 'MEMORY_INVALID_INPUT');

    // Outcome -> calibration list -> explicit policy get/set all round-trip via the addon.
    const outcome = await module.decision({ action: 'record-outcome', input: { runId: run.id, observed: 1, split: 'fit' } }, ctx('outcome'));
    assert.equal(outcome.run.observed, 1);
    assert.equal(outcome.run.split, 'fit');
    const calibration = await module.decision({ action: 'list-calibration', filter: { predicate: 'ship-it' } }, ctx('calibration'));
    const rawState = calibration.calibration.find((state) => state.rawCalibrated === 'raw' && state.split === 'fit');
    assert.ok(rawState, 'a real calibration state is derived from the persisted run');
    assert.equal(rawState.status, 'ready');
    assert.equal(rawState.n, 1);
    assert.equal(rawState.properScore, 'brier');
    assert.equal(rawState.properScoreValue, (0.8 - 1) ** 2);
    const defaultPolicy = await module.decision({ action: 'get-policy' }, ctx('policy'));
    assert.equal(defaultPolicy.policy.frozen, false);
    await module.decision({ action: 'set-policy', policy: {
      id: 'ts-frozen', frozen: true, requiredSplit: 'heldout', minSamples: 2, minTasks: 2, minNEff: 2, maxEce: 0.5,
      maxProperScore: 0.5, minBrierSkillScore: 0,
    } }, ctx('set-policy'));
    const storedPolicy = await module.decision({ action: 'get-policy' }, ctx('get-policy'));
    assert.equal(storedPolicy.policy.id, 'ts-frozen');
    assert.equal(storedPolicy.policy.frozen, true);

    // Settlement credits the supported attribution through its real use anchor; posterior reads it.
    const settlement = (await module.credit({ action: 'settle-outcome-credit', input: {
      outcomeRef: 'outcome-ts-1', hardVerifiedSuccess: true,
    } }, ctx('settle'))).settlement;
    assert.equal(settlement.y, 1);
    assert.equal(settlement.method, 'use-anchors');
    assert.equal(settlement.credits.length, 1);
    assert.equal(settlement.credits[0].credit, 1);
    assert.equal(settlement.credits[0].signal, 'supported');
    assert.equal(settlement.idempotent, false);
    const settledAgain = (await module.credit({ action: 'settle-outcome-credit', input: {
      outcomeRef: 'outcome-ts-1', hardVerifiedSuccess: true,
    } }, ctx('settle-again'))).settlement;
    assert.equal(settledAgain.idempotent, true);
    assert.equal(settledAgain.credits[0].id, settlement.credits[0].id);
    const listed = await module.credit({ action: 'list-credits', filter: { outcomeRef: 'outcome-ts-1' } }, ctx('credits'));
    assert.equal(listed.credits.length, 1);
    const posterior = (await module.credit({ action: 'get-memory-value-posterior', memoryVersionId: injected.versionId }, ctx('posterior'))).posterior;
    assert.equal(posterior.trials, 1);
    assert.equal(posterior.counts.supported, 1);
    assert.equal(posterior.counts.misledMemoryDefect, 0);
    assert.equal(posterior.priorOnly, false);
    assert.equal(posterior.method, 'dirichlet-4class');

    // Quality ops now report these real writes instead of zeros.
    const quality = (await module.policy({ action: 'quality-ops' }, ctx('quality'))).quality;
    assert.equal(quality.decisions.runs, 3);
    assert.equal(quality.decisions.withOutcome, 1);
    assert.equal(quality.credit.recallEvents, 1);
    assert.equal(quality.credit.uses, 1);
    assert.equal(quality.credit.attributions, 1);
    assert.equal(quality.credit.credits, 1);
    assert.equal(quality.calibration.decisionStates > 0, true);
  } finally {
    await module.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
