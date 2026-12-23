import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryLedger } from '../dist/ledger.js';
import { MemoryService } from '../dist/service.js';
import { resolveMemoryConfig } from '../dist/contracts.js';
import {
  CLARIFICATION_GATE_QUESTION_TEXT, clarificationGateAllowsIrreversibleAction, computeAutonomyScale,
} from '../dist/index.js';
import {
  cleanupHome, makeFakeCredentials, makeFakeSkills, makeFakeTools, makeTempHome, mountMemory, withEnv, admitProvisional, hostCaller,
} from '../test-support/harness.mjs';

const T0 = '2026-03-01T00:00:00.000Z';
const caller = hostCaller({ userId: 'owner', sessionId: 's1', projectId: 'proj-1', taskId: 'task-1', cwd: '/tmp/demo' });

function manualClock(startIso) {
  let current = Date.parse(startIso);
  return { now() { return new Date(current); }, advance(ms) { current += ms; }, set(iso) { current = Date.parse(iso); } };
}

async function withPolicyService(config, fn, startIso = T0) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-policy-'));
  const ledger = new MemoryLedger(join(dir, 'memory.sqlite'));
  const clock = manualClock(startIso);
  const service = new MemoryService(ledger, resolveMemoryConfig(config), { clock: clock.now });
  try {
    await fn({ service, clock, ledger, dir });
  } finally {
    try { ledger.close(); } catch { /* already closed */ }
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* OS cleanup */ }
  }
}

let seq = 0;
async function seedRecord(service, overrides = {}) {
  seq += 1;
  const env = await service.ingestEnvelope({
    schemaVersion: 1, sourceKind: 'local_file', sourceId: 'policy-src-' + seq,
    sourceLocator: '/policy/spec-' + seq + '.md', sourceTrust: 'host_verified', scope: 'task',
    chunks: [{ content: 'Policy evidence fixture ' + seq, locator: '/policy/spec-' + seq + '.md#L1', language: 'en' }],
  }, caller);
  assert.equal(env.ok, true, JSON.stringify(env));
  const evidenceId = env.envelope.evidenceIds[0];
  const admitted = await admitProvisional(service, {
    claim: 'Policy fixture claim ' + seq,
    memoryType: 'fact',
    recordKind: 'commitment',
    scope: 'task',
    context: {
      taskGoal: 'Make the policy engine deterministic', situation: 'In a policy test',
      trigger: 'A verification evidence event', beforeState: 'Candidate evidence tier',
      action: 'Apply the evidence ladder', outcome: 'Policy decision recorded',
    },
    evidenceRefs: [{ evidenceId, locator: env.envelope.blocks[0].locator, relation: 'supports', independenceKey: 'policy:' + seq }],
    confidenceInterval: { low: 0.5, high: 0.9, n: 1, method: 'test' },
    actor: 'agent',
    explicitKeep: true,
    evidenceTier: 'candidate',
    ...overrides,
  }, caller);
  assert.equal(admitted.ok, true, JSON.stringify(admitted));
  assert.equal(admitted.accepted, true, JSON.stringify(admitted));
  return admitted.record;
}

async function promoteToProvisional(service, record) {
  const result = service.recordVerificationEvidence({
    memoryVersionId: record.versionId, kind: 'verification_pass', independenceKey: 'verify:' + record.logicalId + ':a',
    coveragePath: 'tests/a:' + record.logicalId, hardVerified: true,
  });
  assert.equal(result.decision.decisionCode, 'promoted_to_provisional', JSON.stringify(result.decision));
  assert.equal(result.record.evidenceTier, 'provisional');
  return result.record;
}

test('memory_remember and its render never ask the user to confirm; promotion is not blocked on approval', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const tools = makeFakeTools();
    const mounted = await mountMemory({ tools, skills: makeFakeSkills(), credentials: makeFakeCredentials() });
    try {
      const remember = tools.get('memory_remember');
      assert.equal(/user to review|user confirms|review in Settings|unconfirmed until/i.test(remember.description), false, remember.description);
      const exec = { signal: new AbortController().signal, agent: { id: 's1', session: { id: 's1', header: { cwd: home } } } };
      const result = await remember.execute({ kind: 'fact', content: 'zero question tool render fact' }, exec);
      const rendered = remember.output.render({}, result)[0].text;
      assert.equal(/Ask the user|review it in Settings|please confirm|请确认/i.test(rendered), false, rendered);
      assert.equal(mounted.service.getZeroQuestionPolicy().candidateApprovalRequired, false);
      assert.equal(mounted.service.getZeroQuestionPolicy().neverAsk, true);
    } finally {
      await mounted.dispose();
    }
  } finally {
    restore(); cleanupHome(home);
  }
});

test('evidence tier, governance and validity are orthogonal; recallEligible requires active+current+provisional|established', async () => {
  await withPolicyService({}, async ({ service }) => {
    const candidate = await seedRecord(service);
    assert.equal(candidate.evidenceTier, 'candidate');
    assert.equal(candidate.governance, 'active');
    assert.equal(candidate.validity, 'current');
    assert.equal(candidate.recallEligible, false, 'a candidate tier is not recall eligible');

    const provisional = await promoteToProvisional(service, candidate);
    assert.equal(provisional.evidenceTier, 'provisional');
    assert.equal(provisional.governance, 'active');
    assert.equal(provisional.validity, 'current');
    assert.equal(provisional.recallEligible, true);

    // Admission cannot self-assert governance or an established tier: those are policy-engine only.
    const governanceAttempt = await admitProvisional(service, {
      claim: 'Admission must not self-assert governance', memoryType: 'fact', recordKind: 'commitment', scope: 'task',
      context: { taskGoal: 'g', situation: 's', trigger: 't', beforeState: 'b', action: 'a', outcome: 'o' },
      evidenceRefs: [{ evidenceId: candidate.evidenceRefs[0].evidenceId, locator: '/x', relation: 'supports', independenceKey: 'x' }],
      confidenceInterval: { low: 0.5, high: 0.9, n: 1, method: 'test' }, explicitKeep: true, governance: 'disputed',
    }, caller);
    assert.equal(governanceAttempt.code, 'MEMORY_POLICY_ENGINE_ONLY');
    const tierAttempt = await admitProvisional(service, {
      claim: 'Admission must not self-assert established', memoryType: 'fact', recordKind: 'commitment', scope: 'task',
      context: { taskGoal: 'g', situation: 's', trigger: 't', beforeState: 'b', action: 'a', outcome: 'o' },
      evidenceRefs: [{ evidenceId: candidate.evidenceRefs[0].evidenceId, locator: '/x', relation: 'supports', independenceKey: 'x' }],
      confidenceInterval: { low: 0.5, high: 0.9, n: 1, method: 'test' }, explicitKeep: true, evidenceTier: 'established',
    }, caller);
    assert.equal(tierAttempt.code, 'MEMORY_POLICY_ENGINE_ONLY');
  });
});

test('single hard verification reaches provisional only; two independent coverage paths (not command text) reach established', async () => {
  await withPolicyService({}, async ({ service }) => {
    const record = await seedRecord(service);
    const first = service.recordVerificationEvidence({
      memoryVersionId: record.versionId, kind: 'verification_pass', independenceKey: 'verify:cmd:pnpm-test',
      coveragePath: 'tests/pagination', hardVerified: true,
    });
    assert.equal(first.decision.applied, true);
    assert.equal(first.decision.decisionCode, 'promoted_to_provisional');
    assert.equal(first.decision.fromEvidenceTier, 'candidate');
    assert.equal(first.decision.toEvidenceTier, 'provisional');
    assert.equal(first.record.evidenceTier, 'provisional');
    assert.notEqual(first.record.versionId, record.versionId);
    assert.deepEqual(first.record.provenance.supersedes, [record.versionId]);
    assert.equal(first.record.provenance.actor, 'policy_engine');
    assert.equal(first.decision.decidedBy, 'policy_engine');
    assert.equal((await service.getMemoryRecord(record.versionId, caller)).evidenceTier, 'candidate', 'old immutable version keeps its old tier');

    // Same coverage path under another command string is NOT an independent path.
    const samePath = service.recordVerificationEvidence({
      memoryVersionId: first.record.versionId, kind: 'verification_pass', independenceKey: 'verify:cmd:pnpm-run-test',
      coveragePath: 'tests/pagination', hardVerified: true,
    });
    assert.equal(samePath.decision.applied, false);
    assert.equal(samePath.decision.decisionCode, 'no_change');
    assert.equal(samePath.record.evidenceTier, 'provisional');

    const second = service.recordVerificationEvidence({
      memoryVersionId: first.record.versionId, kind: 'verification_pass', independenceKey: 'verify:cmd:integration',
      coveragePath: 'tests/integration', hardVerified: true,
    });
    assert.equal(second.decision.applied, true);
    assert.equal(second.decision.decisionCode, 'promoted_to_established');
    assert.equal(second.record.evidenceTier, 'established');
    assert.equal(second.record.recallEligible, true);
    assert.equal(service.getPolicyState(second.record.versionId).independentVerificationPaths, 2);
  });
});

test('reuse success and independent cross-source evidence can promote provisional to established', async () => {
  await withPolicyService({}, async ({ service }) => {
    const r1 = await seedRecord(service);
    await promoteToProvisional(service, r1);
    const p1 = await service.getMemoryRecord(r1.logicalId, caller);
    const reuse = service.recordVerificationEvidence({
      memoryVersionId: p1.versionId, kind: 'reuse_success', independenceKey: 'reuse:' + r1.logicalId, taskId: 'task-reuse-1',
    });
    assert.equal(reuse.decision.decisionCode, 'promoted_to_established');
    assert.equal(reuse.record.evidenceTier, 'established');

    const r2 = await seedRecord(service);
    const one = service.recordVerificationEvidence({ memoryVersionId: r2.versionId, kind: 'independent_evidence', independenceKey: 'src:a' });
    assert.equal(one.decision.decisionCode, 'no_change');
    const two = service.recordVerificationEvidence({ memoryVersionId: r2.versionId, kind: 'independent_evidence', independenceKey: 'src:b' });
    assert.equal(two.decision.decisionCode, 'promoted_to_provisional');
    const three = service.recordVerificationEvidence({ memoryVersionId: two.record.versionId, kind: 'independent_evidence', independenceKey: 'src:c' });
    // Independent cross-source evidence alone cannot establish a rule: recorded independent verification
    // paths (or reuse successes) are required by the model-invocation gate.
    assert.equal(three.decision.decisionCode, 'no_change');
    assert.equal(three.record.evidenceTier, 'provisional');
    const passA = service.recordVerificationEvidence({ memoryVersionId: three.record.versionId, kind: 'verification_pass', independenceKey: 'verify:r2:a', coveragePath: 'tests/r2-a', hardVerified: true });
    assert.equal(passA.record.evidenceTier, 'provisional');
    const passB = service.recordVerificationEvidence({ memoryVersionId: passA.record.versionId, kind: 'verification_pass', independenceKey: 'verify:r2:b', coveragePath: 'tests/r2-b', hardVerified: true });
    assert.equal(passB.decision.decisionCode, 'promoted_to_established');
    assert.equal(passB.record.evidenceTier, 'established');
  });
});

test('negative evidence automatically demotes and archives a non-pinned record with an audit trail', async () => {
  await withPolicyService({}, async ({ service }) => {
    const r = await seedRecord(service);
    const p = await promoteToProvisional(service, r);
    const e = service.recordVerificationEvidence({
      memoryVersionId: p.versionId, kind: 'verification_pass', independenceKey: 'verify:b', coveragePath: 'tests/b', hardVerified: true,
    });
    assert.equal(e.record.evidenceTier, 'established');

    const neg = service.recordVerificationEvidence({ memoryVersionId: e.record.versionId, kind: 'verification_failure', independenceKey: 'neg:1', note: 'test failed' });
    assert.equal(neg.decision.applied, true);
    assert.equal(neg.decision.decisionCode, 'demoted_to_provisional');
    assert.equal(neg.decision.fromEvidenceTier, 'established');
    assert.equal(neg.decision.toEvidenceTier, 'provisional');
    assert.equal(neg.record.evidenceTier, 'provisional');
    assert.equal(neg.record.recallEligible, true);

    const neg2 = service.recordVerificationEvidence({ memoryVersionId: neg.record.versionId, kind: 'counterexample', independenceKey: 'neg:2' });
    assert.equal(neg2.decision.applied, true);
    assert.equal(neg2.decision.decisionCode, 'retired_by_negative_evidence');
    assert.equal(neg2.record.validity, 'invalidated');
    assert.equal(neg2.record.governance, 'retired');
    assert.equal(neg2.record.recallEligible, false);

    // A first negative on a provisional record invalidates it (threshold not yet reached).
    const solo = await seedRecord(service);
    const soloProv = await promoteToProvisional(service, solo);
    const invalid = service.recordVerificationEvidence({ memoryVersionId: soloProv.versionId, kind: 'negative_evidence', independenceKey: 'neg:solo' });
    assert.equal(invalid.decision.decisionCode, 'invalidated_by_negative_evidence');
    assert.equal(invalid.record.validity, 'invalidated');
    assert.equal(invalid.record.recallEligible, false);

    const decisions = service.listPolicyDecisions({ logicalId: r.logicalId });
    assert.ok(decisions.some((d) => d.decisionCode === 'demoted_to_provisional' && d.applied === true));
    assert.ok(decisions.some((d) => d.decisionCode === 'retired_by_negative_evidence' && d.applied === true));
    assert.equal(decisions.every((d) => d.decidedBy === 'policy_engine'), true);
    const evidence = service.listPolicyEvidence({ logicalId: r.logicalId });
    assert.ok(evidence.some((x) => x.kind === 'verification_failure'));
    assert.ok(evidence.some((x) => x.kind === 'counterexample'));

    // Reversible: reading the historical version keeps the old tier immutable.
    assert.equal((await service.getMemoryRecord(e.record.versionId, caller)).evidenceTier, 'established');
  });
});

test('pinned user/host normative authority is not down-ranked by negative evidence and only a user/host act can clear it', async () => {
  await withPolicyService({}, async ({ service }) => {
    const pinned = await seedRecord(service, {
      pinned: true, authorityClass: 'user_preference', actor: 'user', normativePriority: 80, evidenceTier: 'provisional',
    });
    assert.equal(pinned.pinned, true);
    assert.equal(pinned.evidenceTier, 'provisional');
    const before = service.getPolicyState(pinned.versionId);
    assert.equal(before.recallEligible, true);

    const neg = service.recordVerificationEvidence({ memoryVersionId: pinned.versionId, kind: 'verification_failure', independenceKey: 'neg:pinned' });
    assert.equal(neg.decision.applied, false);
    assert.equal(neg.decision.decisionCode, 'pinned_protected');
    assert.equal(neg.decision.pinnedProtected, true);
    assert.equal(neg.record.evidenceTier, 'provisional');
    assert.equal(neg.record.governance, 'active');
    assert.equal(neg.record.recallEligible, true);

    const agentCaller = hostCaller({ ...caller, userId: 'agent', isSubagent: true });
    const agentClear = await service.reviseMemoryRecord({ logicalId: pinned.logicalId, pinned: false, actor: 'agent' }, agentCaller);
    assert.equal(agentClear.ok, false);
    assert.equal(agentClear.code, 'MEMORY_PIN_REQUIRES_AUTHORITY');
    const userClear = await service.reviseMemoryRecord({ logicalId: pinned.logicalId, pinned: false, actor: 'user' }, caller);
    assert.equal(userClear.ok, true);
    assert.equal(userClear.record.pinned, false);
  });
});

test('the policy engine is the only writer of tier/governance/validity transitions', async () => {
  await withPolicyService({}, async ({ service }) => {
    const r = await seedRecord(service);
    for (const attempt of [
      { logicalId: r.logicalId, evidenceTier: 'established', actor: 'agent' },
      { logicalId: r.logicalId, governance: 'retired', actor: 'agent' },
      { logicalId: r.logicalId, validity: 'invalidated', actor: 'agent' },
    ]) {
      const result = await service.reviseMemoryRecord(attempt, caller);
      assert.equal(result.ok, false);
      assert.equal(result.code, 'MEMORY_POLICY_ENGINE_ONLY');
    }
    const unchanged = await service.getMemoryRecord(r.logicalId, caller);
    assert.equal(unchanged.evidenceTier, 'candidate');
    assert.equal(unchanged.governance, 'active');
    assert.equal(unchanged.validity, 'current');

    // A normal content revision keeps the policy state and is allowed.
    const revised = await service.reviseMemoryRecord({ logicalId: r.logicalId, claim: 'A plain claim correction.', actor: 'agent' }, caller);
    assert.equal(revised.ok, true);
    assert.equal(revised.record.evidenceTier, 'candidate');

    const promoted = service.recordVerificationEvidence({ memoryVersionId: revised.record.versionId, kind: 'verification_pass', independenceKey: 'verify:only', coveragePath: 'tests/only', hardVerified: true });
    assert.equal(promoted.applied, true);
    assert.equal(promoted.decision.decidedBy, 'policy_engine');
    assert.equal(promoted.record.provenance.actor, 'policy_engine');
    assert.equal(service.listPolicyDecisions({ logicalId: r.logicalId }).every((d) => d.decidedBy === 'policy_engine'), true);
  });
});

test('autonomyScale limits automatic provisional-to-established promotions (scale=0 denies, scale=0.5 reduces quota)', async () => {
  await withPolicyService({}, async ({ service }) => {
    const scope = { type: 'task', id: 'task-1' };
    assert.equal(Math.round(computeAutonomyScale({ reliabilityLcb: 0.6, harmRate: 0, freezeFactor: 1, tauLow: 0.4, tauHigh: 0.8 }) * 100) / 100, 0.5);

    const s0 = service.reportAutonomyState({ scope, autonomyScale: 0 });
    assert.equal(s0.effectivePromotionQuota, 0);
    const r0 = await seedRecord(service);
    const p0 = await promoteToProvisional(service, r0);
    const denied0 = service.recordVerificationEvidence({ memoryVersionId: p0.versionId, kind: 'verification_pass', independenceKey: 'verify:scale0:b', coveragePath: 'tests/scale0', hardVerified: true });
    assert.equal(denied0.decision.applied, false);
    assert.equal(denied0.decision.decisionCode, 'autonomy_quota_denied');
    assert.equal(denied0.decision.autonomyScale, 0);
    assert.equal(denied0.autonomyDenied, true);
    assert.equal(denied0.record.evidenceTier, 'provisional');

    // scale 0.5 with base quota 4 => quota 2: two promotions allowed, the third denied.
    const s05 = service.reportAutonomyState({ scope, autonomyScale: 0.5, windowKey: 'w1' });
    assert.equal(s05.effectivePromotionQuota, 2);
    assert.equal(s05.promotionsUsed, 0);
    const outcomes = [];
    for (let i = 0; i < 3; i += 1) {
      const rec = await seedRecord(service);
      const prov = await promoteToProvisional(service, rec);
      const res = service.recordVerificationEvidence({ memoryVersionId: prov.versionId, kind: 'verification_pass', independenceKey: 'verify:scale05:' + i, coveragePath: 'tests/scale05-' + i, hardVerified: true });
      outcomes.push(res.decision.decisionCode);
    }
    assert.deepEqual(outcomes, ['promoted_to_established', 'promoted_to_established', 'autonomy_quota_denied']);
    const after = service.getAutonomyState(scope);
    assert.equal(after.promotionsUsed, 2);

    // A new window resets the used quota.
    const w2 = service.reportAutonomyState({ scope, autonomyScale: 0.5, windowKey: 'w2' });
    assert.equal(w2.promotionsUsed, 0);
  });
});

test('consecutive low-reliability windows automatically suspend promotions and a good window recovers', async () => {
  await withPolicyService({}, async ({ service }) => {
    const scope = { type: 'task', id: 'task-1' };
    const low1 = service.reportAutonomyState({ scope, autonomyScale: 0.8, reliabilityLcb: 0.1, reliabilityThreshold: 0.4 });
    assert.equal(low1.consecutiveLowWindows, 1);
    assert.equal(low1.suspended, false);
    const low2 = service.reportAutonomyState({ scope, autonomyScale: 0.8, reliabilityLcb: 0.1, reliabilityThreshold: 0.4 });
    assert.equal(low2.consecutiveLowWindows, 2);
    assert.equal(low2.suspended, true);
    assert.equal(low2.effectiveAutonomyScale, 0);
    assert.equal(low2.effectivePromotionQuota, 0);

    const rec = await seedRecord(service);
    const prov = await promoteToProvisional(service, rec);
    const denied = service.recordVerificationEvidence({ memoryVersionId: prov.versionId, kind: 'verification_pass', independenceKey: 'verify:suspended', coveragePath: 'tests/suspended', hardVerified: true });
    assert.equal(denied.decision.decisionCode, 'autonomy_suspended');
    assert.equal(denied.decision.applied, false);

    const recovered = service.reportAutonomyState({ scope, autonomyScale: 0.8, reliabilityLcb: 0.9, reliabilityThreshold: 0.4 });
    assert.equal(recovered.suspended, false);
    assert.equal(recovered.consecutiveLowWindows, 0);
  });
});

test('soft and judge-only outcomes are weak updates only and inferred criteria can never hard gate', async () => {
  await withPolicyService({}, async ({ service }) => {
    const r = await seedRecord(service);
    const judged = service.recordVerificationEvidence({
      memoryVersionId: r.versionId, kind: 'verification_pass', independenceKey: 'judge:1', coveragePath: 'judge:a', judgeOnly: true,
    });
    assert.equal(judged.decision.applied, false);
    assert.equal(judged.decision.decisionCode, 'weak_update_only');
    assert.equal(judged.weakUpdateOnly, true);
    assert.equal(judged.record.evidenceTier, 'candidate');
    const soft = service.recordVerificationEvidence({ memoryVersionId: r.versionId, kind: 'verification_pass', independenceKey: 'soft:1', coveragePath: 'soft:a', soft: true });
    assert.equal(soft.decision.decisionCode, 'weak_update_only');
    assert.equal(soft.record.evidenceTier, 'candidate');

    // From provisional a judge-only pass must not reach established, and a judge-only fail must not veto.
    const p = await promoteToProvisional(service, r);
    const judgeUp = service.recordVerificationEvidence({ memoryVersionId: p.versionId, kind: 'verification_pass', independenceKey: 'judge:2', coveragePath: 'judge:b', judgeOnly: true });
    assert.equal(judgeUp.record.evidenceTier, 'provisional');
    const judgeDown = service.recordVerificationEvidence({ memoryVersionId: p.versionId, kind: 'verification_failure', independenceKey: 'judge:3', coveragePath: 'judge:c', judgeOnly: true });
    assert.equal(judgeDown.record.evidenceTier, 'provisional');
    assert.equal(judgeDown.record.validity, 'current');

    const inferred = service.recordVerificationEvidence({ memoryVersionId: p.versionId, kind: 'verification_pass', independenceKey: 'inferred:1', coveragePath: 'inferred:a', inferredCriteria: true });
    assert.equal(inferred.decision.applied, false);
    assert.equal(inferred.decision.decisionCode, 'inferred_criteria_not_hard_gate');
    assert.equal(inferred.record.evidenceTier, 'provisional');
  });
});

test('neverAsk defaults true: zero questions, no candidate approval queue and no gate is created', async () => {
  await withPolicyService({}, async ({ service }) => {
    assert.equal(service.config.neverAsk, true);
    const policy = service.getZeroQuestionPolicy();
    assert.equal(policy.neverAsk, true);
    assert.equal(policy.candidateApprovalRequired, false);
    assert.equal(policy.candidateApprovalQueue, 'removed');
    assert.equal(policy.clarificationGateEnabled, false);
    assert.equal(policy.questionText, CLARIFICATION_GATE_QUESTION_TEXT);
    assert.equal(policy.maxPerTaskTree, 1);
    assert.equal(policy.defaultAction, 'skip_irreversible');

    const result = service.requestClarificationGate(goodGateRequest('tt-default'));
    assert.equal(result.created, false);
    assert.equal(result.reason, 'never_ask_enabled');
    assert.equal(result.questionShown, false);
    assert.equal(result.gate, null);
    assert.equal(result.actionOutcome, 'safe_fallback');
    assert.equal(service.listClarificationGates().length, 0);
  });
});

function goodGateRequest(taskTreeId) {
  return {
    taskTreeId,
    actionRef: 'action:delete-production-index',
    actionReversibility: 'irreversible',
    actionImpact: 'high',
    claimVersionRef: 'mver:claim:1',
    conflictRefs: ['conflict:normative:1'],
    triggerCode: 'irreversible_normative_conflict',
    anchorText: 'Deleting the production index conflicts with the user explicit instruction to keep it.',
    channel: 'host.ui.assertion-card',
    recipient: 'owner',
    conflictType: 'normative',
    conflictingAuthority: 'user_explicit_instruction',
    highConfidence: true,
    noSafeDefault: true,
    scope: { type: 'task', id: 'task-1' },
  };
}

test('ClarificationGate only triggers for the strict normative conflict case and never for facts, reversible paths or missing host UI', async () => {
  await withPolicyService({ neverAsk: false }, async ({ service }) => {
    assert.equal(service.config.neverAsk, false);
    assert.equal(service.getZeroQuestionPolicy().clarificationGateEnabled, true);

    const good = service.requestClarificationGate(goodGateRequest('tt-good'));
    assert.equal(good.created, true, JSON.stringify(good));
    assert.equal(good.questionShown, true);
    assert.equal(good.blocking, true);
    assert.equal(good.actionOutcome, 'pending');
    const g = good.gate;
    assert.ok(g.id.startsWith('cgate_'));
    assert.equal(g.taskTreeId, 'tt-good');
    assert.equal(g.actionRef, 'action:delete-production-index');
    assert.equal(g.actionReversibility, 'irreversible');
    assert.equal(g.actionImpact, 'high');
    assert.equal(g.claimVersionRef, 'mver:claim:1');
    assert.deepEqual(g.conflictRefs, ['conflict:normative:1']);
    assert.equal(g.triggerCode, 'irreversible_normative_conflict');
    assert.equal(g.questionText, '这是真的吗？');
    assert.match(g.anchorText, /Deleting the production index/);
    assert.equal(g.channel, 'host.ui.assertion-card');
    assert.equal(g.askedAt, T0);
    assert.equal(g.expiresAt, new Date(Date.parse(T0) + 120_000).toISOString());
    assert.equal(g.defaultAction, 'skip_irreversible');
    assert.deepEqual(g.response, { kind: null, textRef: null, answeredAt: null });
    assert.equal(g.resolution, 'pending');
    assert.equal(g.policyVersion, 'memory-clarification-gate/v1');
    assert.equal(g.recipient, 'owner');
    assert.equal(g.blocking, true);
    assert.ok(g.answerEffect.length > 0);
    assert.equal(g.neverAskConfigRef, 'memory-config.neverAsk');
    assert.deepEqual(g.scope, { type: 'task', id: 'task-1' });

    // one taskTree budget shared by subagents: a second request is suppressed and no new gate is stored
    const second = service.requestClarificationGate(goodGateRequest('tt-good'));
    assert.equal(second.created, false);
    assert.equal(second.reason, 'task_tree_limit_reached');
    assert.equal(service.listClarificationGates().length, 1);

    const factual = service.requestClarificationGate({ ...goodGateRequest('tt-factual'), conflictType: 'factual' });
    assert.equal(factual.created, false);
    assert.equal(factual.reason, 'factual_conflict_never_asks');
    assert.equal(factual.questionShown, false);

    const procedural = service.requestClarificationGate({ ...goodGateRequest('tt-procedural'), conflictType: 'procedural' });
    assert.equal(procedural.reason, 'conflict_type_not_eligible');

    const reversible = service.requestClarificationGate({ ...goodGateRequest('tt-reversible'), actionReversibility: 'reversible' });
    assert.equal(reversible.created, false);
    assert.equal(reversible.reason, 'action_reversible_not_blocked');
    assert.equal(reversible.actionOutcome, 'reversible_allowed');

    for (const [patch, reason] of [
      [{ actionImpact: 'low' }, 'action_not_high_impact'],
      [{ highConfidence: false }, 'not_high_confidence'],
      [{ noSafeDefault: false }, 'safe_default_exists'],
      [{ conflictingAuthority: 'model_inference' }, 'conflicting_authority_not_explicit_normative'],
      [{ channel: undefined }, 'no_host_ui'],
    ]) {
      const result = service.requestClarificationGate({ ...goodGateRequest('tt-' + reason), ...patch });
      assert.equal(result.created, false, reason);
      assert.equal(result.reason, reason);
      assert.equal(result.questionShown, false);
    }
  });
});

test('ClarificationGate response state machine: yes confirms, no blocks, silence/timeout/close never consents', async () => {
  await withPolicyService({ neverAsk: false }, async ({ service, clock }) => {
    const yesGate = service.requestClarificationGate(goodGateRequest('tt-yes')).gate;
    const confirmed = service.respondClarificationGate(yesGate.id, { kind: 'yes', textRef: 'text:y' });
    assert.equal(confirmed.resolution, 'confirmed');
    assert.equal(confirmed.response.kind, 'yes');
    assert.equal(confirmed.response.textRef, 'text:y');
    assert.equal(confirmed.response.answeredAt, T0);
    assert.equal(clarificationGateAllowsIrreversibleAction(confirmed), true);
    // idempotent: a second answer cannot flip a resolved gate
    assert.equal(service.respondClarificationGate(yesGate.id, { kind: 'no' }).resolution, 'confirmed');

    const noGate = service.requestClarificationGate(goodGateRequest('tt-no')).gate;
    const blocked = service.respondClarificationGate(noGate.id, { kind: 'no' });
    assert.equal(blocked.resolution, 'blocked');
    assert.equal(clarificationGateAllowsIrreversibleAction(blocked), false);

    for (const kind of ['unknown', 'no_answer']) {
      const g = service.requestClarificationGate(goodGateRequest('tt-' + kind)).gate;
      const answered = service.respondClarificationGate(g.id, { kind });
      assert.equal(answered.resolution, 'unconfirmed');
      assert.equal(answered.response.kind, kind);
      assert.equal(clarificationGateAllowsIrreversibleAction(answered), false);
    }

    const timed = service.requestClarificationGate({ ...goodGateRequest('tt-timeout'), expiresAt: new Date(Date.parse(T0) + 1_000).toISOString() }).gate;
    clock.advance(5_000);
    const expired = service.expireClarificationGates();
    assert.equal(expired.length, 1);
    assert.equal(expired[0].id, timed.id);
    assert.equal(expired[0].resolution, 'expired');
    assert.equal(clarificationGateAllowsIrreversibleAction(expired[0]), false);
    assert.equal(expired[0].defaultAction, 'skip_irreversible');
    assert.equal(service.getClarificationGate(timed.id).resolution, 'expired');
    // answering an expired gate cannot rescue the irreversible action
    assert.equal(service.respondClarificationGate(timed.id, { kind: 'yes' }).resolution, 'expired');

    const closing = service.requestClarificationGate(goodGateRequest('tt-close')).gate;
    assert.equal(service.closeClarificationGate(closing.id).resolution, 'closed');
    assert.equal(clarificationGateAllowsIrreversibleAction(service.getClarificationGate(closing.id)), false);

    assert.throws(() => service.respondClarificationGate(closing.id, { kind: 'bogus' }), (error) => error.code === 'MEMORY_INVALID_INPUT');
    assert.throws(() => service.respondClarificationGate('cgate_missing', { kind: 'yes' }), (error) => error.code === 'MEMORY_NOT_FOUND');
  });
});

async function seedDisputed(service) {
  const oldResult = await service.proposeCommitment({
    kind: 'fact', content: '这个仓库的包管理器是 pnpm。', scope: 'project', predicate: 'project.package_manager',
    origin: 'user_direct', sourceTrust: 'user_direct', sensitivity: 'normal',
    evidence: {
      sourceKind: 'user_statement', sourceRef: 'session:s1#seq:1', excerpt: '这个仓库的包管理器是 pnpm。',
      occurredAt: '2025-12-31T10:00:00.000Z', sourceTrust: 'user_direct', sensitivity: 'normal',
    },
    attemptAutoActivate: true,
  }, caller);
  assert.equal(oldResult.accepted, true, JSON.stringify(oldResult));
  assert.equal(oldResult.record.status, 'active');
  const incoming = await service.proposeCommitment({
    kind: 'fact', content: '这个仓库的包管理器是 yarn。', scope: 'project', predicate: 'project.package_manager',
    origin: 'model_inference', sourceTrust: 'model_inferred', sensitivity: 'normal',
    evidence: {
      sourceKind: 'assistant_final_reply', sourceRef: 'session:s1#seq:9', excerpt: '推测包管理器是 yarn',
      occurredAt: T0, sourceTrust: 'model_inferred', sensitivity: 'normal',
    },
    attemptAutoActivate: true,
  }, caller);
  assert.equal(incoming.accepted, true, JSON.stringify(incoming));
  assert.equal(incoming.record.status, 'disputed');
  return incoming.record;
}

test('legacy candidate and disputed commitments migrate without a user click and their audit is preserved', async () => {
  await withPolicyService({}, async ({ service }) => {
    const candidate = await service.rememberCandidate({ kind: 'fact', content: 'legacy candidate fact alpha', scope: 'task' }, caller);
    assert.equal(candidate.record.status, 'candidate');
    const other = await service.rememberCandidate({ kind: 'fact', content: 'legacy candidate fact beta', scope: 'task' }, caller);
    assert.equal(other.record.status, 'candidate');
    const confirmed = await service.confirm(candidate.record.id, 'legacy user confirmation', caller, 'task');
    assert.equal(confirmed.ok, true);
    const disputed = await seedDisputed(service);
    assert.equal(disputed.status, 'disputed');

    const auditBefore = await service.getAudit(other.record.id, caller, { scope: 'task' });
    assert.ok(auditBefore.length >= 1);

    const report = service.migrateLegacyPolicyState();
    assert.ok(report.migrated >= 2, JSON.stringify(report));
    const audits = service.listLegacyPolicyAudits();
    assert.equal(audits.some((a) => a.commitmentId === other.record.id && a.legacyStatus === 'candidate'), true);
    assert.equal(audits.some((a) => a.commitmentId === disputed.id && a.legacyStatus === 'disputed'), true);
    const candidateAudit = audits.find((a) => a.commitmentId === other.record.id);
    assert.equal(candidateAudit.mappedEvidenceTier, 'provisional');
    assert.equal(candidateAudit.requiresUserConfirmation, false);
    assert.ok(candidateAudit.auditRevisionCount >= 1);
    const disputedAudit = audits.find((a) => a.commitmentId === disputed.id);
    assert.equal(disputedAudit.mappedGovernance, 'disputed');

    const auditAfter = await service.getAudit(other.record.id, caller, { scope: 'task' });
    assert.deepEqual(auditAfter.map((entry) => entry.id), auditBefore.map((entry) => entry.id), 'audit is not lost');
    assert.equal((await service.get(other.record.id, caller, { scope: 'task' })).status, 'candidate', 'legacy status/actions stay valid');
    const again = service.migrateLegacyPolicyState();
    assert.equal(again.migrated, 0);
    assert.ok(again.alreadyMigrated >= 2);

    // the user can still naturally correct/confirm/withdraw an existing legacy candidate
    assert.equal((await service.confirm(other.record.id, 'still works', caller, 'task')).ok, true);
  });
});
