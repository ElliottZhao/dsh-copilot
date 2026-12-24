import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DomainError } from 'dsh-copilot-contracts';
import { NapiMemoryModule } from '../dist/adapters/napi-memory-module.js';

function tempDir(label) { return mkdtempSync(join(tmpdir(), `dsh-memory-promotion-${label}-`)); }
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
const consoleActor = { ...actor, roles: ['owner-console'] };
const foreignActor = {
  principal: { id: 'other', kind: 'user' },
  scopes: [{ kind: 'project', id: 'proj-beta' }],
  isSubagent: false,
  roles: ['user'],
};
function ctx(requestId, who = actor) { return { actor: who, purpose: 'tool', requestId }; }
const project = { kind: 'project', id: 'proj-alpha' };

test('promotion evidence, autonomy budget, clarification gate and legacy audit round-trip through the real napi addon', async () => {
  const dir = tempDir('roundtrip');
  const module = await NapiMemoryModule.open({
    databasePath: join(dir, 'memory.sqlite'), busyTimeoutMs: 500, readers: 2,
    clock: mutableClock('2026-12-24T04:00:00.000Z'), ids: sequentialIds(),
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
    const recordId = remembered.record.id;
    assert.equal(remembered.record.status, 'candidate');

    const first = await module.promotion({ action: 'record-evidence', input: {
      memoryVersionId: recordId, kind: 'verification_pass', independenceKey: 'indep-a', coveragePath: 'path-a', hardVerified: true,
    } }, ctx('evidence-1'));
    assert.equal(first.evidenceResult.applied, true);
    assert.equal(first.evidenceResult.decision.decisionCode, 'promoted_to_provisional');
    // Evidence alone never confirms: the candidate stays non-actionable until explicit governance confirmation.
    assert.equal(first.evidenceResult.record.status, 'candidate');
    assert.equal(first.evidenceResult.record.actionable, false);
    assert.equal(first.evidenceResult.evidence.scope.kind, 'project');
    const unconfirmedState = await module.promotion({ action: 'get-policy-state', memoryVersionId: recordId }, ctx('state-unconfirmed'));
    assert.equal(unconfirmedState.policyState.evidenceTier, 'provisional');
    assert.equal(unconfirmedState.policyState.recallEligible, false);
    const confirmed = await module.govern({ action: 'confirm', id: recordId, reason: 'user confirmed the promoted candidate' }, ctx('confirm'));
    assert.equal(confirmed.record.status, 'active');
    assert.equal(confirmed.record.actionable, true);

    const duplicate = await module.promotion({ action: 'record-evidence', input: {
      memoryVersionId: recordId, kind: 'verification_pass', independenceKey: 'indep-a', coveragePath: 'path-a', hardVerified: true,
    } }, ctx('evidence-dup'));
    assert.equal(duplicate.evidenceResult.duplicate, true);
    assert.equal(duplicate.evidenceResult.applied, false);

    const weak = await module.promotion({ action: 'record-evidence', input: {
      memoryVersionId: recordId, kind: 'independent_evidence', independenceKey: 'indep-weak', soft: true,
    } }, ctx('evidence-weak'));
    assert.equal(weak.evidenceResult.weakUpdateOnly, true);
    assert.equal(weak.evidenceResult.decision.decisionCode, 'weak_update_only');

    const second = await module.promotion({ action: 'record-evidence', input: {
      memoryVersionId: recordId, kind: 'verification_pass', independenceKey: 'indep-b', coveragePath: 'path-b', hardVerified: true,
    } }, ctx('evidence-2'));
    assert.equal(second.evidenceResult.decision.decisionCode, 'promoted_to_established');
    assert.equal(second.evidenceResult.decision.autonomyScale, 1);
    const state = await module.promotion({ action: 'get-policy-state', memoryVersionId: recordId }, ctx('state'));
    assert.equal(state.policyState.evidenceTier, 'established');
    assert.equal(state.policyState.independentVerificationPaths, 2);
    assert.equal(state.policyState.recallEligible, true);
    const list = await module.promotion({ action: 'list-evidence', filter: { logicalId: recordId } }, ctx('list-evidence'));
    assert.equal(list.evidenceList.length, 3);
    const decisions = await module.promotion({ action: 'list-decisions', filter: { logicalId: recordId } }, ctx('list-decisions'));
    assert.equal(decisions.decisions.length, 3);
    const auto = await module.promotion({ action: 'get-autonomy-state', scope: project, source: 'promotion' }, ctx('autonomy'));
    assert.equal(auto.autonomyState.promotionsUsed, 1);
    assert.equal(auto.autonomyState.effectivePromotionQuota, 4);

    const candidate2 = await module.remember({ action: 'candidate', input: {
      content: 'Release candidates are frozen on Fridays.', kind: 'fact', scope: project, confidence: 0.8,
    } }, ctx('remember-2'));
    const record2 = candidate2.record.id;
    const provisional2 = await module.promotion({ action: 'record-evidence', input: {
      memoryVersionId: record2, kind: 'verification_pass', independenceKey: 'c2-a', coveragePath: 'c2-path-a', hardVerified: true,
    } }, ctx('c2-evidence-1'));
    assert.equal(provisional2.evidenceResult.decision.decisionCode, 'promoted_to_provisional');
    const low = { scope: project, source: 'promotion', autonomyScale: 0.5, reliabilityLcb: 0.2, windowKey: 'w1' };
    await module.promotion({ action: 'report-autonomy-state', input: low }, ctx('low-1'));
    const suspended = await module.promotion({ action: 'report-autonomy-state', input: low }, ctx('low-2'));
    assert.equal(suspended.autonomyState.suspended, true);
    assert.equal(suspended.autonomyState.effectivePromotionQuota, 0);
    const denied = await module.promotion({ action: 'record-evidence', input: {
      memoryVersionId: record2, kind: 'verification_pass', independenceKey: 'c2-b', coveragePath: 'c2-path-b', hardVerified: true,
    } }, ctx('c2-evidence-2'));
    assert.equal(denied.evidenceResult.applied, false);
    assert.equal(denied.evidenceResult.autonomyDenied, true);
    assert.equal(denied.evidenceResult.decision.decisionCode, 'autonomy_suspended');
    const audit = await module.promotion({ action: 'list-autonomy-audit', filter: { scope: project, source: 'promotion' } }, ctx('autonomy-audit'));
    assert.equal(audit.decisions[0].decisionCode, 'autonomy_suspended');
    const windowed = await module.promotion({ action: 'apply-autonomy-budget-window', input: {
      trials: [
        { trialKey: 't1', outcome: 'supported' }, { trialKey: 't2', outcome: 'supported' },
        { trialKey: 't3', outcome: 'misled_memory_defect' }, { trialKey: 't1', outcome: 'misled_memory_defect' },
        { trialKey: 't4', outcome: 'unknown' },
      ],
      rollbackRate: 0.3, scope: project, source: 'promotion', windowKey: 'w2',
    } }, ctx('window'));
    assert.equal(windowed.autonomyWindow.window.uniqueTrials, 4);
    assert.equal(windowed.autonomyWindow.window.duplicateTrialKeys, 1);
    assert.equal(windowed.autonomyWindow.window.counts.unknown, 1);
    assert.equal(windowed.autonomyWindow.window.unknownTrials, 1);
    assert.equal(windowed.autonomyWindow.window.unknownRate, 0.25);
    assert.equal(windowed.autonomyWindow.window.freezeFactor, 0);
    assert.equal(windowed.autonomyWindow.window.autonomyScale, 0);

    const baseGate = {
      taskTreeId: 'tree-1', actionRef: 'action:deploy', actionReversibility: 'irreversible', actionImpact: 'high',
      claimVersionRef: recordId, anchorText: 'Deploy overwrites production', conflictType: 'normative',
      conflictingAuthority: 'user_explicit', highConfidence: true, noSafeDefault: true, channel: 'chat', scope: project,
    };
    const suppression = await module.promotion({ action: 'request-clarification-gate', input: baseGate }, ctx('gate-default'));
    assert.equal(suppression.clarificationRequest.created, false);
    assert.equal(suppression.clarificationRequest.reason, 'never_ask_enabled');
    const gate = await module.promotion({ action: 'request-clarification-gate', input: {
      ...baseGate, neverAsk: false, expiresAt: '2026-12-24T05:00:00.000Z',
    } }, ctx('gate-create'));
    assert.equal(gate.clarificationRequest.created, true);
    assert.equal(gate.clarificationRequest.gate.resolution, 'pending');
    assert.equal(gate.clarificationRequest.questionShown, true);
    const gateId = gate.clarificationRequest.gate.id;
    const listed = await module.promotion({ action: 'list-clarification-gates', filter: { taskTreeId: 'tree-1', resolution: 'pending' } }, ctx('gate-list'));
    assert.equal(listed.clarificationGates.length, 1);
    const gotGate = await module.promotion({ action: 'get-clarification-gate', id: gateId }, ctx('gate-get'));
    assert.equal(gotGate.clarificationGate.id, gateId);
    assert.equal(gotGate.clarificationGate.blocking, true);
    const foreignList = await module.promotion({ action: 'list-clarification-gates' }, ctx('foreign-list', foreignActor));
    assert.equal(foreignList.clarificationGates.length, 0);
    assertDomain(await rejection(module.promotion({ action: 'respond-clarification-gate', id: gateId, input: { kind: 'yes' } }, ctx('foreign-respond', foreignActor))), 'FORBIDDEN');
    assertDomain(await rejection(module.promotion({ action: 'record-evidence', input: {
      memoryVersionId: recordId, kind: 'verification_failure', independenceKey: 'indep-f', coveragePath: 'path-f',
    } }, ctx('foreign-evidence', foreignActor))), 'FORBIDDEN');
    const answered = await module.promotion({ action: 'respond-clarification-gate', id: gateId, input: { kind: 'unknown', textRef: 'turn:7' } }, ctx('gate-unknown'));
    assert.equal(answered.clarificationGate.resolution, 'unconfirmed');
    const closed = await module.promotion({ action: 'close-clarification-gate', id: gateId }, ctx('gate-close'));
    assert.equal(closed.clarificationGate.resolution, 'unconfirmed');
    const expiredList = await module.promotion({ action: 'expire-clarification-gates' }, ctx('gate-expire'));
    assert.deepEqual(expiredList.clarificationGates, []);
    const zero = await module.promotion({ action: 'get-zero-question-policy' }, ctx('zero-question'));
    assert.equal(zero.zeroQuestionPolicy.neverAsk, true);
    assert.equal(zero.zeroQuestionPolicy.candidateApprovalQueue, 'removed');

    const legacy1 = await module.remember({ action: 'candidate', input: { content: 'Legacy candidate one.', kind: 'fact', scope: project } }, ctx('legacy-1'));
    const legacy2 = await module.remember({ action: 'candidate', input: { content: 'Legacy candidate two.', kind: 'fact', scope: project } }, ctx('legacy-2'));
    assert.equal(legacy1.record.status, 'candidate');
    assertDomain(await rejection(module.promotion({ action: 'migrate-legacy-policy-state' }, ctx('legacy-denied'))), 'FORBIDDEN');
    const migrated = await module.promotion({ action: 'migrate-legacy-policy-state' }, ctx('legacy-migrate', consoleActor));
    // record2 reached evidence tier provisional but is still an unconfirmed commitment candidate,
    // so this scan also audits it (it is never auto-confirmed by evidence).
    assert.equal(migrated.legacyReport.scanned, 3);
    assert.equal(migrated.legacyReport.migrated, 3);
    assert.equal(migrated.legacyReport.audits.length, 3);
    const legacyAudit = migrated.legacyReport.audits.find((audit) => audit.commitmentId === legacy1.record.id);
    assert.equal(legacyAudit.mappedEvidenceTier, 'provisional');
    const again = await module.promotion({ action: 'migrate-legacy-policy-state' }, ctx('legacy-again', consoleActor));
    assert.equal(again.legacyReport.migrated, 0);
    assert.equal(again.legacyReport.alreadyMigrated, 3);
    const audits = await module.promotion({ action: 'list-legacy-policy-audits', legacyStatus: 'candidate' }, ctx('legacy-audits', consoleActor));
    assert.equal(audits.legacyAudits.length, 3);
    const after = await module.govern({ action: 'get', id: legacy1.record.id }, ctx('after'));
    assert.equal(after.record.status, 'candidate');
    assertDomain(await rejection(module.promotion({ action: 'respond-clarification-gate', id: 'missing-gate', input: { kind: 'yes' } }, ctx('missing'))), 'MEMORY_NOT_FOUND');
  } finally {
    await module.close();
  }
});

test('legacy policy migration of more than 32 candidate rows succeeds through the real napi adapter', async () => {
  const dir = tempDir('migration-many');
  const module = await NapiMemoryModule.open({
    databasePath: join(dir, 'memory.sqlite'), busyTimeoutMs: 500, readers: 2,
    clock: mutableClock('2026-12-24T04:00:00.000Z'), ids: sequentialIds(),
  });
  try {
    for (let index = 0; index < 34; index += 1) {
      const remembered = await module.remember({ action: 'candidate', input: { content: `Legacy candidate ${index}.`, kind: 'fact', scope: project } }, ctx('legacy-create-' + index));
      assert.equal(remembered.record.status, 'candidate');
    }
    // The adapter no longer pre-allocates a fixed 32-id pool; Rust derives decision ids per row.
    const migrated = await module.promotion({ action: 'migrate-legacy-policy-state' }, ctx('legacy-migrate', consoleActor));
    assert.equal(migrated.legacyReport.scanned, 34);
    assert.equal(migrated.legacyReport.migrated, 34);
    assert.equal(migrated.legacyReport.alreadyMigrated, 0);
    assert.equal(migrated.legacyReport.audits.length, 34);
    const decisions = await module.promotion({ action: 'list-decisions', filter: { kind: 'legacy_migration', limit: 100 } }, ctx('legacy-decisions', consoleActor));
    assert.equal(decisions.decisions.length, 34);
    assert.equal(new Set(decisions.decisions.map((decision) => decision.id)).size, 34);
    const again = await module.promotion({ action: 'migrate-legacy-policy-state' }, ctx('legacy-again', consoleActor));
    assert.equal(again.legacyReport.migrated, 0);
    assert.equal(again.legacyReport.alreadyMigrated, 34);
  } finally {
    await module.close();
  }
});
