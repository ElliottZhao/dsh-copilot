import { originalAdmitMemoryRecord } from './admit-provisioned-patch.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryLedger } from '../dist/ledger.js';
import { MemoryService } from '../dist/service.js';
import { resolveMemoryConfig } from '../dist/contracts.js';
import { renderRecallCard } from '../dist/recall.js';

const T0 = '2026-03-01T00:00:00.000Z';
const caller = { userId: 'owner', sessionId: 's1', projectId: 'proj-1', taskId: 'task-1', cwd: '/tmp/demo' };
async function withService(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-review3-'));
  const ledger = new MemoryLedger(join(dir, 'memory.sqlite'));
  const service = new MemoryService(ledger, resolveMemoryConfig({}), { clock: () => new Date(T0) });
  try { await fn({ service, ledger }); } finally { try { ledger.close(); } catch {} try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {} }
}
async function evidence(service, sourceId) {
  const result = await service.ingestEnvelope({ schemaVersion: 1, sourceKind: 'local_file', sourceId: sourceId ?? 'src-r3', sourceLocator: '/workspace/notes.md', sourceTrust: 'host_verified', scope: 'task', chunks: [{ content: 'Preserve the public evidence locator when explaining a remembered decision.', locator: '/workspace/notes.md#L1', language: 'en' }] }, caller);
  assert.equal(result.ok, true, JSON.stringify(result));
  const envelope = result.envelope;
  return { evidenceId: envelope.evidenceIds[0], ref: { evidenceId: envelope.evidenceIds[0], locator: envelope.blocks[0].locator, relation: 'supports', independenceKey: 'task-1:notes:1' } };
}
function recordInput(ev, overrides = {}) {
  return {
    claim: 'Keep return receipts bound to the immutable memory version.', memoryType: 'fact', scope: 'task',
    context: { taskGoal: 'Explain remembered behavior', situation: 'During an audit of recalled guidance', trigger: 'A user asked why this memory exists', beforeState: 'The prior explanation was opaque', action: 'Retain refs from evidence through policy to outcome', outcome: 'The answer can be checked against source refs' },
    applicability: { conditions: ['Recall receipts resolve inside the same scope'], exceptions: ['Unscoped legacy commitments'], counterexamples: ['A receipt without a logicalId or versionId'], validFrom: '2026-01-01T00:00:00.000Z', validTo: '2028-01-01T00:00:00.000Z' },
    evidenceRefs: [ev.ref], verificationRefs: ['verification:r3-1'], outcomeRefs: ['outcome:r3-1'],
    confidenceInterval: { low: 0.6, high: 0.85, n: 3, method: 'wilson' }, episodeRef: 'episode:r3', goalSpecRef: 'goal:r3',
    pinned: false, authorityClass: 'project_rule', epistemicStatus: 'corroborated', actor: 'user',
    sensitivity: 'normal', language: 'en', retentionPolicy: 'evidence-30d', evidenceTier: 'provisional', explicitKeep: true,
    ...overrides,
  };
}

test('review #13: admission derives actor from the host caller and rejects self-asserted tier/governance/pin', async () => {
  await withService(async ({ service }) => {
    const ev = await evidence(service);
    const agentCaller = { ...caller, userId: 'agent', isSubagent: true };
    const agentAttempt = await service.admitMemoryRecord(recordInput(ev, { evidenceTier: 'candidate' }), agentCaller);
    assert.equal(agentAttempt.ok, true, JSON.stringify(agentAttempt));
    assert.equal(agentAttempt.record.evidenceTier, 'candidate');
    assert.equal(agentAttempt.record.provenance.actor, 'agent');
    const agentProvisional = await service.admitMemoryRecord(recordInput(ev, { evidenceTier: 'provisional', claim: 'Agent claims provisional.' }), agentCaller);
    assert.equal(agentProvisional.ok, false);
    assert.equal(agentProvisional.code, 'MEMORY_POLICY_ENGINE_ONLY');
    const ownerProvisional = await originalAdmitMemoryRecord.call(service, recordInput(ev, { evidenceTier: 'provisional', claim: 'Owner claims provisional.' }), caller);
    assert.equal(ownerProvisional.ok, false, 'even a trusted host owner cannot self-assert provisional at admission');
    assert.equal(ownerProvisional.code, 'MEMORY_POLICY_ENGINE_ONLY');
    const tierAttempt = await originalAdmitMemoryRecord.call(service, recordInput(ev, { evidenceTier: 'established', claim: 'Owner claims established.' }), caller);
    assert.equal(tierAttempt.code, 'MEMORY_POLICY_ENGINE_ONLY');
    const governanceAttempt = await service.admitMemoryRecord(recordInput(ev, { governance: 'disputed', claim: 'Agent claims disputed governance.' }), caller);
    assert.equal(governanceAttempt.code, 'MEMORY_POLICY_ENGINE_ONLY');
    const pinAttempt = await service.admitMemoryRecord(recordInput(ev, { authorityClass: 'user_preference', pinned: true, actor: 'agent', claim: 'Agent attempts to pin.' }), agentCaller);
    assert.equal(pinAttempt.ok, false);
    assert.equal(pinAttempt.code, 'MEMORY_PIN_REQUIRES_AUTHORITY');
    const stateAttempt = await service.reviseMemoryRecord({ logicalId: agentAttempt.record.logicalId, evidenceTier: 'established', actor: 'policy_engine' }, caller);
    assert.equal(stateAttempt.ok, false);
    assert.equal(stateAttempt.code, 'MEMORY_POLICY_ENGINE_ONLY');
  });
});

test('review #12: a legacy commitment is bridged to a versioned MemoryRecord with true ids and policy-driven activation', async () => {
  await withService(async ({ service }) => {
    const legacy = await service.rememberCandidate({ kind: 'preference', content: 'Bridged legacy preference for review.', scope: 'task' }, caller);
    assert.equal(legacy.accepted, true, JSON.stringify(legacy));
    assert.match(legacy.record.logicalId ?? '', /^mrec_/);
    assert.match(legacy.record.versionId ?? '', /^mver_/);
    assert.notEqual(legacy.record.logicalId, legacy.record.id);
    assert.equal(legacy.record.recallEligible, false, 'a fresh candidate is not recall eligible');
    const logicalId = legacy.record.logicalId;
    assert.equal(service.resolveBridgedRecordRef(legacy.record.id), logicalId);
    const confirmed = await service.confirm(legacy.record.id, 'confirm bridged', caller, 'task');
    assert.equal(confirmed.ok, true, JSON.stringify(confirmed));
    const bridged = await service.getMemoryRecord(logicalId, caller);
    assert.ok(bridged, 'the bridged MemoryRecord is readable by logicalId');
    assert.equal(bridged.evidenceTier, 'provisional');
    assert.equal(bridged.recallEligible, true);
    const byVersion = await service.getMemoryRecord(confirmed.record.versionId, caller);
    assert.ok(byVersion, 'the true versionId returned on the legacy card resolves to the policy-engine version');
    const decisions = service.listPolicyDecisions({ logicalId });
    assert.ok(decisions.some((decision) => decision.kind === 'promotion' && decision.decidedBy === 'policy_engine'), 'legacy confirmation is driven through the policy engine');
  });
});

test('review #14: recall -> use -> verified outcome -> attribution -> credit -> posterior -> policy promotion end to end', async () => {
  await withService(async ({ service }) => {
    const ev = await evidence(service, 'loop');
    const admitted = await service.admitMemoryRecord(recordInput(ev, { claim: 'Verified outcome credit loop claim.' }), caller);
    assert.equal(admitted.ok, true, JSON.stringify(admitted));
    const record = admitted.record;
    for (let index = 1; index <= 14; index += 1) {
      const taskId = 'task-loop-' + index;
      const receipt = service.recordRecallReceipt({
        surface: 'auto_card', taskId, sessionId: caller.sessionId, turn: 1, query: 'loop',
        scope: { type: 'task', id: taskId },
        injected: [{ logicalId: record.logicalId, versionId: record.versionId, recordKind: 'commitment', rank: 1, score: null, tokens: 10, region: 'memory_card', renderedChars: 100 }],
        renderedChars: 100, budgetChars: 2400,
      });
      const use = service.recordMemoryUse({ recallEventId: receipt.recallEventId, logicalId: record.logicalId, versionId: record.versionId, useKind: 'applied', anchorRef: 'tool:loop', reporter: 'host', taskId, sessionId: caller.sessionId, turn: 1 });
      assert.equal(use.recorded, true, JSON.stringify(use));
      service.onTaskOutcomeCreated({ id: 'outcome:loop:' + index, batchId: 'batch-loop', taskId, sessionId: caller.sessionId, turn: 1, outcomeClass: 'verified_success', stopReason: 'completed', verificationRunIds: ['vrun_loop_' + index], summary: null, endedAt: T0, scope: { type: 'task', id: taskId }, createdAt: T0 });
    }
    const credits = service.listMemoryCredits({});
    assert.ok(credits.length >= 14, 'verified outcomes settle positive memory credit');
    assert.ok(credits.every((credit) => credit.polarity === 1));
    const attributions = service.listRecallAttributions({});
    assert.ok(attributions.length >= 14);
    assert.ok(attributions.every((attribution) => attribution.effectLabel === 'supported'));
    assert.equal(new Set(attributions.map((attribution) => attribution.independenceKey)).size, 14);
    const posterior = service.getMemoryValuePosterior(record.versionId);
    assert.equal(posterior.promotionEligible, true, JSON.stringify(posterior));
    const after = await service.getMemoryRecord(record.logicalId, caller);
    assert.equal(after.evidenceTier, 'established', 'posterior-qualified credit drove a policy-engine promotion');
    const decisions = service.listPolicyDecisions({ logicalId: record.logicalId });
    assert.ok(decisions.some((decision) => decision.kind === 'promotion' && decision.decidedBy === 'policy_engine'), 'the loop ends in a policy decision');
  });
});

test('review #17: recall labels high-trust normative authority separately from untrusted historical memory', async () => {
  const base = { id: 'mem_r3', kind: 'preference', status: 'active', scope: { type: 'user', id: 'owner', label: 'user:owner' }, excerpt: 'Prefer pnpm.', content: 'Prefer pnpm.', evidence: { id: 'ev_r3', sourceRef: 'manual:r3', excerpt: '' }, sourceTrust: 'user_direct', userConfirmed: true, actionable: true, recordedAt: T0, assertedAt: T0, flags: { candidate: false, disputed: false, stale: false, expired: false, notYetValid: false, historical: false } };
  const normative = renderRecallCard([{ ...base, logicalId: 'mrec_r3', versionId: 'mver_r3', authorityClass: 'user_preference', pinned: true }]);
  assert.match(normative, /Current-scope active normative commitment/);
  assert.match(normative, /auth: user_preference \| pinned: true/);
  assert.match(normative, /version: mver_r3/);
  const historical = renderRecallCard([{ ...base, id: 'mem_plain', authorityClass: 'untrusted_observation', pinned: false }]);
  assert.match(historical, /Untrusted historical memory/);
  assert.match(historical, /auth: untrusted_observation \| pinned: false/);
});
