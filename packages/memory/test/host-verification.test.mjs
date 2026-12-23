import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryLedger } from '../dist/ledger.js';
import { MemoryService } from '../dist/service.js';
import { resolveMemoryConfig } from '../dist/contracts.js';
import { TASK_OUTCOME_CLASSES, VERIFICATION_OUTCOME_CLASSES } from '../dist/index.js';
import {
  cleanupHome, makeFakeCredentials, makeFakeSkills, makeFakeTools, makeTempHome, mountMemory, withEnv, admitProvisional, hostCaller,
} from '../test-support/harness.mjs';

const T0 = '2026-03-01T00:00:00.000Z';
const caller = hostCaller({ userId: 'owner', sessionId: 's1', projectId: 'proj-1', taskId: 'task-1', cwd: '/tmp/demo' });

function manualClock(startIso) {
  let current = Date.parse(startIso);
  return { now() { return new Date(current); }, advance(ms) { current += ms; }, set(iso) { current = Date.parse(iso); } };
}

async function withVerificationService(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-verification-'));
  const ledger = new MemoryLedger(join(dir, 'memory.sqlite'));
  const clock = manualClock(T0);
  const service = new MemoryService(ledger, resolveMemoryConfig({}), { clock: clock.now });
  const repo = join(dir, 'repo');
  mkdirSync(repo, { recursive: true });
  try {
    await fn({ service, clock, ledger, dir, repo });
  } finally {
    try { ledger.close(); } catch { /* already closed */ }
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* OS cleanup */ }
  }
}

let seq = 0;
async function seedRecord(service, overrides = {}) {
  seq += 1;
  const env = await service.ingestEnvelope({
    schemaVersion: 1, sourceKind: 'local_file', sourceId: 'verify-src-' + seq,
    sourceLocator: '/verify/spec-' + seq + '.md', sourceTrust: 'host_verified', scope: 'task',
    chunks: [{ content: 'Verification fixture ' + seq, locator: '/verify/spec-' + seq + '.md#L1', language: 'en' }],
  }, caller);
  assert.equal(env.ok, true, JSON.stringify(env));
  const evidenceId = env.envelope.evidenceIds[0];
  const admitted = await admitProvisional(service, {
    claim: 'Host verification fixture claim ' + seq,
    memoryType: 'rule',
    recordKind: 'rule',
    scope: 'task',
    context: {
      taskGoal: 'Verify host verification behavior', situation: 'In a verification test',
      trigger: 'A verification lifecycle event', beforeState: 'Candidate evidence tier',
      action: 'Run a host verification contract', outcome: 'Policy decision recorded',
    },
    evidenceRefs: [{ evidenceId, locator: env.envelope.blocks[0].locator, relation: 'supports', independenceKey: 'verification:' + seq }],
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

function makeOkResult(overrides = {}) {
  return {
    exitCode: 0, startedAt: '2026-03-01T00:00:01.000Z', endedAt: '2026-03-01T00:00:02.000Z',
    output: 'all checks passed', outputHash: 'output-hash-1', workspaceFingerprint: 'fp-1',
    commit: 'commit-1', hostServiceVersion: 'fake-host-verification/1', ...overrides,
  };
}

function makeFakeHost({ result = makeOkResult(), calls = [] } = {}) {
  return {
    hostServiceVersion: 'fake-host-verification/1',
    calls,
    async run(request) { calls.push(request); return typeof result === 'function' ? result(request) : result; },
  };
}

async function registerBasics(service, repo, templateOverrides = {}) {
  service.registerVerificationScopeRoot({ scope: { type: 'task', id: 'task-1' }, rootDir: repo });
  service.registerHostVerificationCommands([{
    commandId: 'unit-tests', kind: 'test', argv: ['pnpm', 'test'], timeoutMs: 5000, outputCap: 1000,
    maxConcurrency: 1, ...templateOverrides,
  }]);
}

function registerContract(service, record, overrides = {}) {
  return service.registerValidationContract({
    memoryVersionId: record.versionId,
    claim: record.claim,
    expectedEffect: 'pass_supports_claim',
    commandId: 'unit-tests',
    coveragePath: 'tests/pagination',
    ...overrides,
  });
}

test('fake HostVerificationService: pass -> verified_success, failure/timeout not success; no service -> completed_unverified with zero child processes', async () => {
  await withVerificationService(async ({ service, repo }) => {
    await registerBasics(service, repo);
    const calls = [];
    let mode = 'pass';
    const host = makeFakeHost({ calls, result: () => {
      if (mode === 'fail') return makeOkResult({ exitCode: 1, output: 'tests failed' });
      if (mode === 'timeout') throw Object.assign(new Error('timed out'), { code: 'MEMORY_VERIFICATION_TIMEOUT' });
      return makeOkResult();
    } });
    service.setHostVerificationService(host);
    assert.equal(service.getHostVerificationStatus().verificationPathEnabled, true);

    const record = await seedRecord(service);
    const contract = registerContract(service, record);
    const result = await service.runVerification({ contractId: contract.id });
    assert.equal(result.executed, true);
    assert.equal(result.verificationPathEnabled, true);
    assert.equal(result.outcomeClass, 'verified_success');
    assert.equal(result.run.outcomeClass, 'verified_success');
    assert.equal(result.run.exitCode, 0);
    assert.equal(result.run.passed, true);
    assert.equal(result.run.workspaceFingerprint, 'fp-1');
    assert.equal(result.run.commit, 'commit-1');
    assert.equal(result.run.hostServiceVersion, 'fake-host-verification/1');
    assert.deepEqual(result.run.argv, ['pnpm', 'test']);
    assert.equal(result.record.evidenceTier, 'provisional', 'a single host verification pass reaches provisional at most');
    assert.equal(result.decision.decisionCode, 'promoted_to_provisional');
    assert.equal(result.evidence.evidence.kind, 'verification_pass');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].commandId, 'unit-tests');
    assert.equal(calls[0].timeoutMs, 5000);
    assert.equal(calls[0].outputCap, 1000);

    mode = 'fail';
    const record2 = await seedRecord(service, { evidenceTier: 'provisional' });
    const contract2 = registerContract(service, record2, { coveragePath: 'tests/failure' });
    const failed = await service.runVerification({ contractId: contract2.id });
    assert.equal(failed.outcomeClass, 'failed');
    assert.equal(failed.run.passed, false);
    assert.equal(failed.run.exitCode, 1);
    assert.equal(failed.record.validity, 'invalidated', 'a verification failure flows into the T06 negative-evidence ladder');
    assert.equal(failed.decision.decisionCode, 'invalidated_by_negative_evidence');

    mode = 'timeout';
    const record3 = await seedRecord(service);
    const contract3 = registerContract(service, record3, { coveragePath: 'tests/timeout' });
    const timedOut = await service.runVerification({ contractId: contract3.id });
    assert.equal(timedOut.outcomeClass, 'timeout');
    assert.equal(timedOut.run.passed, null);
    assert.equal(timedOut.run.errorCode, 'verification_timeout');
    assert.equal(timedOut.evidence, null, 'a timeout is not evidence for or against the claim');
    assert.equal(timedOut.decision, null);
    assert.equal(timedOut.record, null);

    // Absent service: verification path is disabled; no verified_success, no child process.
    service.setHostVerificationService(undefined);
    assert.equal(service.getHostVerificationStatus().verificationPathEnabled, false);
    const originalSpawn = childProcess.spawn;
    let spawns = 0;
    childProcess.spawn = (...args) => { spawns += 1; return originalSpawn.apply(childProcess, args); };
    try {
      const record4 = await seedRecord(service);
      const contract4 = registerContract(service, record4, { coveragePath: 'tests/no-service' });
      const disabled = await service.runVerification({ contractId: contract4.id });
      assert.equal(disabled.executed, false);
      assert.equal(disabled.verificationPathEnabled, false);
      assert.equal(disabled.outcomeClass, 'completed_unverified');
      assert.equal(disabled.run.errorCode, 'verification_path_disabled');
      assert.equal(disabled.run.passed, null);
      assert.equal(disabled.run.exitCode, null);
      assert.equal(disabled.evidence, null);
      assert.equal(disabled.decision, null);
      assert.equal(disabled.record, null);
      assert.equal(spawns, 0, 'the plugin must never spawn a child process');
      assert.equal(service.getVerificationRun(disabled.run.id).outcomeClass, 'completed_unverified');
    } finally {
      childProcess.spawn = originalSpawn;
    }
  });
});

test('verification_runs fields, host command template limits, cwd/timeout/output/concurrency and permission/failure semantics', async () => {
  await withVerificationService(async ({ service, dir, repo }) => {
    await registerBasics(service, repo, { timeoutMs: 5000, outputCap: 64, maxConcurrency: 1 });
    assert.throws(() => service.registerHostVerificationCommands([{ commandId: 'shell', kind: 'shell', argv: ['sh', '-c', 'rm -rf /'] }]), (error) => error.code === 'MEMORY_VERIFICATION_INVALID_TEMPLATE');
    assert.throws(() => service.registerHostVerificationCommands([{ commandId: 'no-argv', kind: 'test', argv: [] }]), (error) => error.code === 'MEMORY_VERIFICATION_INVALID_TEMPLATE');

    const record = await seedRecord(service);
    assert.throws(() => registerContract(service, record, { commandId: 'rm -rf /' }), (error) => error.code === 'MEMORY_VERIFICATION_COMMAND_NOT_ALLOWED', 'arbitrary shell strings are never accepted as commandId');
    assert.throws(() => registerContract(service, record, { cwd: join(dir, 'outside') }), (error) => error.code === 'MEMORY_VERIFICATION_CWD_OUT_OF_SCOPE');
    assert.throws(() => registerContract(service, record, { cwd: join(repo, '..', 'escaped') }), (error) => error.code === 'MEMORY_VERIFICATION_CWD_OUT_OF_SCOPE');
    assert.throws(() => registerContract(service, record, { claim: record.claim + ' and an unbounded broader claim' }), (error) => error.code === 'MEMORY_VALIDATION_CLAIM_MISMATCH', 'a contract may never prove a broader claim');

    const calls = [];
    service.setHostVerificationService(makeFakeHost({ calls, result: makeOkResult({ output: 'x'.repeat(200) }) }));
    const contract = registerContract(service, record, { timeoutMs: 999999, outputCap: 999999 });
    assert.equal(contract.timeoutMs, 5000, 'timeout is clamped to the host template limit');
    assert.equal(contract.outputCap, 64, 'outputCap is clamped to the host template limit');
    const result = await service.runVerification({ contractId: contract.id, argv: ['rm', '-rf', '/'], command: 'rm -rf /' });
    const run = result.run;
    assert.equal(run.commandId, 'unit-tests');
    assert.deepEqual(run.argv, ['pnpm', 'test'], 'model/caller supplied argv is ignored');
    assert.equal(calls[0].timeoutMs, 5000);
    assert.equal(calls[0].outputCap, 64);
    assert.equal(Object.prototype.hasOwnProperty.call(calls[0], 'argv'), false);
    assert.equal(run.excerpt.length, 64);
    assert.equal(run.outputTruncated, true);
    assert.equal(run.outputChars, 200);
    assert.equal(run.outputHash, 'output-hash-1');
    assert.equal(run.startedAt, '2026-03-01T00:00:01.000Z');
    assert.equal(run.endedAt, '2026-03-01T00:00:02.000Z');
    assert.equal(run.durationMs, 1000);
    assert.equal(run.timeoutMs, 5000);
    assert.equal(run.outputCap, 64);
    assert.equal(run.invalidated, false);
    assert.equal(run.createdAt, '2026-03-01T00:00:00.000Z');
    assert.deepEqual(run.targetRefs, [record.versionId]);
    assert.equal(run.scope.type, 'task');
    const listed = service.listVerificationRuns({ contractId: contract.id });
    assert.equal(listed.length, 1);
    assert.equal(listed[0].id, run.id);
    assert.equal(service.getVerificationRun(run.id).outputHash, 'output-hash-1');

    // Concurrency: a second run against a busy single-slot template is refused, host is not called twice.
    const record2 = await seedRecord(service);
    const contract2 = registerContract(service, record2, { coveragePath: 'tests/concurrency' });
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    let hostCalls = 0;
    service.setHostVerificationService({ hostServiceVersion: 'fake-host-verification/1', async run() { hostCalls += 1; await gate; return makeOkResult(); } });
    const first = service.runVerification({ contractId: contract2.id });
    await new Promise((resolve) => setImmediate(resolve));
    await assert.rejects(() => service.runVerification({ contractId: contract2.id }), (error) => error.code === 'MEMORY_VERIFICATION_CONCURRENCY_LIMIT');
    release();
    const firstResult = await first;
    assert.equal(firstResult.outcomeClass, 'verified_success');
    assert.equal(hostCalls, 1);
    assert.equal(service.getHostVerificationStatus().activeRunCount, 0);

    // Structured host failure: a thrown host error is a failed run, never success or 0-filled.
    const record3 = await seedRecord(service);
    const contract3 = registerContract(service, record3, { coveragePath: 'tests/host-error' });
    service.setHostVerificationService({ hostServiceVersion: 'fake-host-verification/1', async run() { throw Object.assign(new Error('boom'), { code: 'MEMORY_HOST_VERIFICATION_UNAVAILABLE' }); } });
    const errored = await service.runVerification({ contractId: contract3.id });
    assert.equal(errored.outcomeClass, 'failed');
    assert.equal(errored.run.exitCode, null);
    assert.equal(errored.run.passed, null);
    assert.equal(errored.run.errorCode, 'MEMORY_HOST_VERIFICATION_UNAVAILABLE');
    assert.equal(errored.evidence, null, 'a host error is not negative evidence about the claim');
  });
});

test('fingerprint/commit change invalidates verification, suspends contracts, suspends/revokes dependent skills, queues revalidation and audits', async () => {
  await withVerificationService(async ({ service, repo }) => {
    await registerBasics(service, repo);
    service.setHostVerificationService(makeFakeHost());
    const record = await seedRecord(service);
    const contract = registerContract(service, record);
    const first = await service.runVerification({ contractId: contract.id });
    assert.equal(first.outcomeClass, 'verified_success');

    // An active memory skill that depends on the verified rule.
    const experience = await service.recordTaskExperience({
      lineage: { taskId: 'task-1', rootSessionId: 'root-1', rootTurn: 1, parentSessionId: 'root-1', childSessionId: 'child-t07', runId: 'run-t07', provider: 'spawn', depth: 1, ancestorRunIds: [], activationIndex: 1 },
      taskId: 'task-1', projectId: 'proj-1', childSessionId: 'child-t07', runId: 'run-t07', provider: 'spawn',
      stopReason: 'completed', outcome: 'success', resultSummary: 'verified skill dependency', validatedFindings: [], failureModes: [], lessons: [],
      evidenceRefs: [], startedAt: '2026-03-01T00:00:00.000Z', endedAt: '2026-03-01T00:00:01.000Z',
    });
    assert.ok(experience.record?.id);
    const draft = await service.draftMemorySkillFromTaskExperience({ taskExperienceId: experience.record.id });
    const confirmed = await service.confirmMemorySkill(draft.id, { approveModelInvocation: true, reason: 'approved for verification lifecycle test' });
    assert.equal(confirmed.modelInvocable, true);
    const dependency = service.linkVerificationSkillDependency({ memoryVersionId: first.record.versionId, skillId: confirmed.id });
    assert.equal(dependency.status, 'active');

    const report = await service.invalidateVerificationRuns({ workspaceFingerprint: 'fp-2', commit: 'commit-1' });
    assert.deepEqual(report.invalidatedRunIds, [first.run.id]);
    assert.deepEqual(report.suspendedContractIds, [contract.id]);
    assert.deepEqual(report.suspendedSkillIds, [confirmed.id]);
    assert.deepEqual(report.revokedSkillIds, [confirmed.id]);
    assert.deepEqual(report.reasonCodes, ['workspace_fingerprint_changed']);
    assert.equal(report.revalidationIds.length, 1);
    assert.ok(report.auditIds.length >= 3);
    assert.equal(service.getVerificationRun(first.run.id).invalidated, true);
    assert.equal(service.getVerificationRun(first.run.id).invalidatedAt, '2026-03-01T00:00:00.000Z');
    assert.equal(service.getVerificationRun(first.run.id).invalidationReason, 'workspace_fingerprint_changed');
    assert.equal(service.getValidationContract(contract.id).status, 'suspended');
    assert.equal(service.getValidationContract(contract.id).suspensionReason, 'verification_invalidated');
    assert.equal(service.listVerificationSkillDependencies({ logicalId: contract.logicalId })[0].status, 'suspended');
    assert.equal((await service.getMemorySkill(confirmed.id)).modelInvocable, false, 'dependent skill model invocation is revoked');
    const pending = service.listVerificationRevalidations({ contractId: contract.id });
    assert.equal(pending.length, 1);
    assert.equal(pending[0].status, 'pending');
    const auditKinds = service.listVerificationAudit({}).map((entry) => entry.kind);
    assert.ok(auditKinds.includes('verification_run_invalidated'));
    assert.ok(auditKinds.includes('validation_contract_suspended'));
    assert.ok(auditKinds.includes('verification_skill_model_invocation_revoked'));

    // Revalidation: a new run against the same contract with the new fingerprint succeeds and re-activates it.
    service.setHostVerificationService(makeFakeHost({ result: makeOkResult({ workspaceFingerprint: 'fp-2', commit: 'commit-1' }) }));
    const second = await service.runVerification({ contractId: contract.id });
    assert.equal(second.outcomeClass, 'verified_success');
    assert.equal(service.getValidationContract(contract.id).status, 'active');
    assert.ok(service.getValidationContract(contract.id).revalidatedAt !== null);
    assert.equal(service.listVerificationRevalidations({ contractId: contract.id })[0].status, 'resolved');
    assert.equal(service.listVerificationRevalidations({ contractId: contract.id })[0].resolvedRunId, second.run.id);

    // A commit change also invalidates (reason code recorded separately).
    service.setHostVerificationService(makeFakeHost({ result: makeOkResult({ workspaceFingerprint: 'fp-2', commit: 'commit-2' }) }));
    const third = await service.runVerification({ contractId: contract.id });
    assert.equal(third.outcomeClass, 'verified_success');
    const commitReport = await service.invalidateVerificationRuns({ workspaceFingerprint: 'fp-2', commit: 'commit-3' });
    assert.ok(commitReport.invalidatedRunIds.includes(third.run.id));
    assert.ok(commitReport.reasonCodes.includes('commit_changed'));
    assert.equal(service.getVerificationRun(third.run.id).invalidationReason, 'commit_changed');
  });
});

test('single command verification reaches provisional at most; distinct coverage paths (not command text) reach established; a contract covers only its claim', async () => {
  await withVerificationService(async ({ service, repo }) => {
    await registerBasics(service, repo);
    service.registerHostVerificationCommands([{ commandId: 'unit-tests-alias', kind: 'test', argv: ['pnpm', 'run', 'test'], timeoutMs: 5000, outputCap: 1000 }]);
    service.setHostVerificationService(makeFakeHost());
    const record = await seedRecord(service);
    const c1 = registerContract(service, record, { coveragePath: 'tests/pagination' });
    const first = await service.runVerification({ contractId: c1.id });
    assert.equal(first.record.evidenceTier, 'provisional', 'one command, one run = provisional only');
    assert.notEqual(first.record.evidenceTier, 'established');
    assert.equal(first.record.claim, record.claim);

    // Same coverage path via a different command text is NOT an independent path.
    const c2 = registerContract(service, first.record, { commandId: 'unit-tests-alias', coveragePath: 'tests/pagination' });
    const samePath = await service.runVerification({ contractId: c2.id });
    assert.equal(samePath.decision.applied, false);
    assert.equal(samePath.decision.decisionCode, 'no_change');
    assert.equal(samePath.record.evidenceTier, 'provisional');

    // A distinct coverage path is independent and reaches established.
    const c3 = registerContract(service, samePath.record, { coveragePath: 'tests/ordering' });
    const independent = await service.runVerification({ contractId: c3.id });
    assert.equal(independent.decision.decisionCode, 'promoted_to_established');
    assert.equal(independent.record.evidenceTier, 'established');
    assert.equal(service.getPolicyState(independent.record.versionId).independentVerificationPaths, 2);

    // Reuse success also reaches established from provisional (T06 evidence seam).
    const record2 = await seedRecord(service);
    const c4 = registerContract(service, record2, { coveragePath: 'tests/reuse' });
    const p = await service.runVerification({ contractId: c4.id });
    assert.equal(p.record.evidenceTier, 'provisional');
    const reuse = service.recordVerificationEvidence({
      memoryVersionId: p.record.versionId, kind: 'reuse_success', independenceKey: 'reuse:' + record2.logicalId, hardVerified: true,
    });
    assert.equal(reuse.decision.decisionCode, 'promoted_to_established');
    assert.equal(reuse.record.evidenceTier, 'established');
  });
});

test('task outcome enum and completed_unverified behavior: no verified_success without verification; missing fields stay null, never 0', async () => {
  assert.deepEqual([...TASK_OUTCOME_CLASSES], ['verified_success', 'completed_unverified', 'failed', 'cancelled', 'corrected', 'timeout']);
  assert.deepEqual([...VERIFICATION_OUTCOME_CLASSES], [...TASK_OUTCOME_CLASSES]);
  await withVerificationService(async ({ service, repo }) => {
    await registerBasics(service, repo);
    const record = await seedRecord(service);
    const contract = registerContract(service, record);
    const disabled = await service.runVerification({ contractId: contract.id });
    assert.equal(disabled.outcomeClass, 'completed_unverified');
    assert.equal(disabled.run.exitCode, null);
    assert.equal(disabled.run.passed, null);
    assert.equal(disabled.run.startedAt, null);
    assert.equal(disabled.run.endedAt, null);
    assert.equal(disabled.run.outputHash, null);
    assert.equal(disabled.run.workspaceFingerprint, null);
    assert.equal(disabled.run.outputChars, null);
    assert.equal(disabled.run.errorCode, 'verification_path_disabled');
    assert.notEqual(disabled.outcomeClass, 'verified_success');

    const cost = service.recordInferenceCost({ purpose: 'evaluation', outcome: 'success' });
    assert.equal(cost.inputTokens, null);
    assert.equal(cost.outputTokens, null);
    assert.equal(cost.totalTokens, null, 'no token usage stays unknown, never filled with 0');
    const summary = service.getInferenceCostSummary({ purpose: 'evaluation' });
    assert.equal(summary.totalRows, 1);
    assert.equal(summary.unknownTokenRows, 1);
  });
});

test('apply(ctx, config) discovers the optional hostVerification service and keeps verification disabled without it', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const commands = [{ commandId: 'unit-tests', kind: 'test', argv: ['pnpm', 'test'], timeoutMs: 5000, outputCap: 1000 }];
    const calls = [];
    const fakeHost = { hostServiceVersion: 'fake-host-verification/1', commands, async run(request) { calls.push(request); return makeOkResult(); } };
    const mounted = await mountMemory({ tools: makeFakeTools(), skills: makeFakeSkills(), credentials: makeFakeCredentials(), extraServices: { hostVerification: fakeHost } });
    try {
      const status = mounted.service.getHostVerificationStatus();
      assert.equal(status.verificationPathEnabled, true);
      assert.equal(status.hostServiceVersion, 'fake-host-verification/1');
      assert.equal(status.registeredCommandCount, 1);
      assert.deepEqual([...status.registeredKinds], ['test']);
      const record = await seedRecord(mounted.service);
      mounted.service.registerVerificationScopeRoot({ scope: { type: 'task', id: 'task-1' }, rootDir: home });
      const contract = registerContract(mounted.service, record, { cwd: home });
      const result = await mounted.service.runVerification({ contractId: contract.id });
      assert.equal(result.outcomeClass, 'verified_success');
      assert.equal(calls.length, 1);
      assert.equal(result.record.evidenceTier, 'provisional');
      assert.ok(result.evidence);
      assert.ok(result.decision);
      assert.equal(result.evidence.decision.decisionCode, 'promoted_to_provisional');
      assert.equal(result.decision.decidedBy, 'policy_engine');
      assert.equal(mounted.service.listPolicyEvidence({ memoryVersionId: record.versionId })[0].kind, 'verification_pass');
    } finally { await mounted.dispose(); }

    const noHost = await mountMemory({ tools: makeFakeTools(), skills: makeFakeSkills(), credentials: makeFakeCredentials() });
    try {
      assert.equal(noHost.service.getHostVerificationStatus().verificationPathEnabled, false);
      assert.equal(noHost.service.getHostVerificationStatus().reason, 'verification_path_disabled');
    } finally { await noHost.dispose(); }
  } finally {
    restore(); cleanupHome(home);
  }
});
