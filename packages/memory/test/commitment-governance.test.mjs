import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cleanupHome, makeFakeCredentials, makeFakeSkills, makeFakeTools, makeTempHome, memoryPlugin, mountMemory, withEnv, hostCaller, ownerViewFor } from '../test-support/harness.mjs';

function baseCaller(extra = {}) {
  return hostCaller({ userId: 'owner', sessionId: 's1', projectId: 'git-demo', taskId: 's1:turn:1', cwd: '/tmp/demo', ...extra });
}

const directEvidence = (overrides = {}) => ({
  sourceKind: 'user_statement',
  sourceRef: 'session:s1#seq:1',
  excerpt: '这个仓库的包管理器是 pnpm。',
  occurredAt: '2026-12-20T10:00:00.000Z',
  sourceTrust: 'user_direct',
  sensitivity: 'normal',
  ...overrides,
});

async function withService(fn) {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const mounted = await mountMemory({ tools: makeFakeTools(), skills: makeFakeSkills(), credentials: makeFakeCredentials() });
    try {
      await fn(mounted.service, mounted);
    } finally {
      await mounted.dispose();
    }
  } finally {
    restore();
    cleanupHome(home);
  }
}

test('predicate policies are versioned and only explicit low-risk user-direct facts may auto-activate', async () => {
  await withService(async (service) => {
    const caller = baseCaller();
    const policies = service.listPredicatePolicies();
    assert.ok(Array.isArray(policies) && policies.length >= 3);
    const packageManager = service.getPredicatePolicy('project.package_manager');
    assert.equal(packageManager.predicate, 'project.package_manager');
    assert.equal(packageManager.cardinality, 'functional');
    assert.equal(packageManager.timeSemantics, 'state');
    assert.equal(packageManager.conflictPolicy, 'authoritative-update');
    assert.equal(packageManager.retentionPolicy, 'indefinite');
    assert.equal(packageManager.allowInference, false);
    assert.equal(packageManager.sensitivity, 'normal');
    assert.deepEqual(Array.from(packageManager.applicableKinds), ['fact']);
    const versions = service.listPredicatePolicyVersions('project.package_manager');
    assert.ok(versions.length >= 2, 'policy history must keep previous versions');
    const older = service.getPredicatePolicy('project.package_manager', versions[0].version);
    assert.equal(older.version, versions[0].version);
    assert.notEqual(older.version, packageManager.version);

    const active = await service.proposeCommitment({
      kind: 'fact',
      content: '这个仓库的包管理器是 pnpm。',
      scope: 'project',
      predicate: 'project.package_manager',
      origin: 'user_direct',
      sourceTrust: 'user_direct',
      sensitivity: 'normal',
      evidence: directEvidence(),
      confidence: 0.8,
      entrenchment: 0.4,
      salience: 0.6,
      attemptAutoActivate: true,
    }, caller);
    assert.equal(active.accepted, true);
    assert.equal(active.record.status, 'active');
    assert.equal(active.record.predicate, 'project.package_manager');
    assert.equal(active.record.policyVersion, packageManager.version);
    assert.equal(active.record.actionable, true);
    assert.equal(active.record.userConfirmed, false);
    assert.equal(active.record.confidence, 0.8);
    assert.equal(active.record.entrenchment, 0.4);
    assert.equal(active.record.salience, 0.6);
    assert.equal(active.record.sourceTrust, 'user_direct');
    assert.equal(active.activation.outcome, 'activated');
    assert.equal(active.activation.activated, true);
    assert.equal(active.activation.policyVersion, packageManager.version);
    assert.equal(active.record.evidence.sourceTrust, 'user_direct');
    assert.equal(active.record.evidence.sensitivity, 'normal');
    assert.equal(active.record.evidence.retentionStatus, 'active');
    assert.equal(active.record.evidence.occurredAt, '2026-12-20T10:00:00.000Z');
    assert.equal(typeof active.record.evidence.recordedAt, 'string');
    const detail = await service.get(active.record.id, caller, { scope: 'project', includeHistory: true });
    assert.equal(detail.revisions.length, 1);
    assert.equal(detail.revisions[0].toStatus, 'active');
    assert.match(detail.revisions[0].reason, /auto/i);
    assert.equal(detail.revisions[0].policyVersion, packageManager.version);
    assert.equal(typeof detail.revisions[0].generatorVersion, 'string');
    assert.equal(typeof detail.revisions[0].at, 'string');

    const inferred = await service.proposeCommitment({
      kind: 'preference',
      content: '用户偏好深色模式。',
      scope: 'user',
      predicate: 'user.response_style',
      origin: 'model_inference',
      sourceTrust: 'model_inferred',
      sensitivity: 'normal',
      evidence: directEvidence({ excerpt: '用户偏好深色模式。', sourceTrust: 'model_inferred' }),
      attemptAutoActivate: true,
    }, caller);
    assert.equal(inferred.accepted, true);
    assert.equal(inferred.record.status, 'candidate');
    assert.equal(inferred.record.actionable, false);
    assert.equal(inferred.activation.outcome, 'blocked');
    assert.equal(inferred.activation.activated, false);
    assert.equal(inferred.activation.code, 'MEMORY_AUTO_ACTIVATION_BLOCKED');
    assert.ok(inferred.activation.reasons.some((entry) => entry.code === 'model_inference'));

    const noEvidence = await service.proposeCommitment({
      kind: 'fact', content: '这个仓库的包管理器是 pnpm。', scope: 'project',
      predicate: 'project.package_manager', origin: 'user_direct', sourceTrust: 'user_direct',
      attemptAutoActivate: true,
    }, caller);
    assert.equal(noEvidence.record.status, 'candidate');
    assert.ok(noEvidence.activation.reasons.some((entry) => entry.code === 'missing_evidence'));

    const lowTrust = await service.proposeCommitment({
      kind: 'fact', content: '这个仓库的包管理器是 pnpm。', scope: 'project',
      predicate: 'project.package_manager', origin: 'user_direct', sourceTrust: 'model_inferred',
      evidence: directEvidence({ sourceTrust: 'model_inferred' }), attemptAutoActivate: true,
    }, caller);
    assert.equal(lowTrust.record.status, 'candidate');
    assert.ok(lowTrust.activation.reasons.some((entry) => entry.code === 'low_trust_source'));

    const sensitive = await service.proposeCommitment({
      kind: 'fact', content: '这个仓库的包管理器是 pnpm。', scope: 'project',
      predicate: 'project.package_manager', origin: 'user_direct', sourceTrust: 'user_direct',
      sensitivity: 'private', evidence: directEvidence(), attemptAutoActivate: true,
    }, caller);
    assert.equal(sensitive.record.status, 'candidate');
    assert.ok(sensitive.activation.reasons.some((entry) => entry.code === 'sensitive_content'));

    const speculative = await service.proposeCommitment({
      kind: 'preference', content: '用户可能更喜欢深色模式。', scope: 'user',
      predicate: 'user.response_style', origin: 'user_direct', sourceTrust: 'user_direct',
      evidence: directEvidence({ excerpt: '用户可能更喜欢深色模式。' }), attemptAutoActivate: true,
    }, caller);
    assert.equal(speculative.record.status, 'candidate');
    assert.ok(speculative.activation.reasons.some((entry) => entry.code === 'speculative_content'));

    const noPredicate = await service.proposeCommitment({
      kind: 'fact', content: '这个仓库的包管理器是 pnpm。', scope: 'project',
      origin: 'user_direct', sourceTrust: 'user_direct', evidence: directEvidence(), attemptAutoActivate: true,
    }, caller);
    assert.equal(noPredicate.record.status, 'candidate');
    assert.ok(noPredicate.activation.reasons.some((entry) => entry.code === 'predicate_required'));

    const unknown = await service.proposeCommitment({
      kind: 'fact', content: '这个仓库的包管理器是 pnpm。', scope: 'project',
      predicate: 'no.such_predicate', origin: 'user_direct', sourceTrust: 'user_direct',
      evidence: directEvidence(), attemptAutoActivate: true,
    }, caller);
    assert.equal(unknown.record.status, 'candidate');
    assert.ok(unknown.activation.reasons.some((entry) => entry.code === 'unknown_predicate'));

    const olderPolicy = await service.proposeCommitment({
      kind: 'fact', content: '这个仓库的包管理器是 pnpm。', scope: 'project',
      predicate: 'project.package_manager', policyVersion: older.version,
      origin: 'user_direct', sourceTrust: 'user_direct', evidence: directEvidence(), attemptAutoActivate: true,
    }, caller);
    assert.equal(olderPolicy.record.status, 'candidate');
    assert.ok(olderPolicy.activation.reasons.some((entry) => entry.code === 'policy_disallows_auto_activation'));

    const noAttempt = await service.proposeCommitment({
      kind: 'fact', content: '这个仓库的包管理器是 pnpm。', scope: 'project',
      predicate: 'project.package_manager', origin: 'user_direct', sourceTrust: 'user_direct',
      evidence: directEvidence(),
    }, caller);
    assert.equal(noAttempt.record.status, 'candidate');
    assert.equal(noAttempt.activation.outcome, 'not_requested');
  });
});

test('reject and confirm produce audited state transitions; candidates are never an actionable basis', async () => {
  await withService(async (service) => {
    const caller = baseCaller();
    const created = await service.rememberCandidate({ kind: 'preference', content: '回答先给结论，再给证据。', scope: 'user' }, caller);
    assert.equal(created.record.status, 'candidate');
    assert.equal(created.record.actionable, false);
    assert.equal(created.record.flags.candidate, true);
    const read = await service.search({ query: '结论', scope: 'user' }, caller);
    assert.equal(read.items.length, 1);
    assert.equal(read.items[0].status, 'candidate');
    assert.equal(read.items[0].actionable, false);
    assert.equal(read.items[0].userConfirmed, false);

    const rejected = await service.reject(created.record.id, 'not accurate', caller, 'user');
    assert.equal(rejected.ok, true);
    assert.equal(rejected.record.status, 'rejected');
    assert.equal(rejected.record.actionable, false);
    assert.equal(await service.get(created.record.id, caller, { scope: 'user' }), undefined);
    const history = await service.get(created.record.id, caller, { scope: 'user', includeHistory: true });
    assert.equal(history.status, 'rejected');
    assert.equal(history.revisions.length, 2);
    const last = history.revisions[1];
    assert.equal(last.fromStatus, 'candidate');
    assert.equal(last.toStatus, 'rejected');
    assert.equal(last.reason, 'not accurate');
    assert.equal(last.actor, 'user');
    assert.equal(typeof last.policyVersion, 'string');
    assert.equal(typeof last.generatorVersion, 'string');
    assert.equal(typeof last.at, 'string');
    assert.equal(last.decisionCode, 'user_rejected');
    assert.equal((await service.search({ query: '结论', scope: 'user' }, caller)).items.length, 0);
    const rejectedSearch = await service.search({ query: '结论', scope: 'user', statuses: ['rejected'], includeHistory: true }, caller);
    assert.equal(rejectedSearch.items.length, 1);
    assert.equal(rejectedSearch.items[0].id, created.record.id);

    const audit = await service.getAudit(created.record.id, caller, { scope: 'user' });
    assert.equal(audit.length, 2);
    assert.equal(audit[0].commitmentId, created.record.id);
    assert.equal(audit[0].toStatus, 'candidate');
    assert.equal(audit[1].toStatus, 'rejected');
    assert.equal(audit[1].reason, 'not accurate');
    assert.equal(audit[1].policyVersion, last.policyVersion);
    assert.equal(audit[1].generatorVersion, last.generatorVersion);
    assert.equal(audit[1].at, last.at);
    assert.equal(await service.getAudit('mem_missing', caller, { scope: 'user' }), undefined);
    assert.equal(await service.getAudit(created.record.id, hostCaller({ userId: 'stranger' }), { scope: 'user' }), undefined);

    const activeCandidate = await service.rememberCandidate({ kind: 'fact', content: '构建产物放在 dist 目录。', scope: 'user' }, caller);
    const confirmed = await service.confirm(activeCandidate.record.id, 'looks right', caller, 'user');
    assert.equal(confirmed.ok, true);
    assert.equal(confirmed.record.status, 'active');
    assert.equal(confirmed.record.actionable, true);
    const activeAudit = await service.getAudit(activeCandidate.record.id, caller, { scope: 'user' });
    assert.equal(activeAudit[1].toStatus, 'active');
    assert.equal(activeAudit[1].decisionCode, 'user_confirmed');
    assert.equal(activeAudit[1].reason, 'looks right');
    const invalidReject = await service.reject(activeCandidate.record.id, 'too late', caller, 'user');
    assert.equal(invalidReject.ok, false);
    assert.equal(invalidReject.code, 'MEMORY_INVALID_TRANSITION');
    assert.equal((await service.get(activeCandidate.record.id, caller, { scope: 'user' })).status, 'active');
    assert.equal((await service.reject('mem_missing', 'x', caller, 'user')).code, 'MEMORY_NOT_FOUND');
  });
});

test('correct creates a new active record, supersedes the old one and preserves evidence and the audit chain', async () => {
  await withService(async (service) => {
    const caller = baseCaller();
    const active = await service.proposeCommitment({
      kind: 'fact', content: '这个仓库的包管理器是 pnpm。', scope: 'project',
      predicate: 'project.package_manager', origin: 'user_direct', sourceTrust: 'user_direct',
      sensitivity: 'normal', evidence: directEvidence(), attemptAutoActivate: true,
    }, caller);
    assert.equal(active.record.status, 'active');
    const oldId = active.record.id;
    const oldEvidenceId = active.record.evidence.id;
    const evidenceBefore = await service.getEvidence(oldEvidenceId, caller, { scope: 'project' });
    assert.equal(evidenceBefore.id, oldEvidenceId);
    assert.equal(evidenceBefore.sourceKind, 'user_statement');
    assert.equal(evidenceBefore.sourceRef, 'session:s1#seq:1');
    assert.equal(evidenceBefore.sourceTrust, 'user_direct');
    assert.equal(evidenceBefore.sensitivity, 'normal');
    assert.equal(evidenceBefore.retentionStatus, 'active');
    assert.equal(typeof evidenceBefore.contentHash, 'string');
    assert.equal(evidenceBefore.occurredAt, '2026-12-20T10:00:00.000Z');
    assert.equal(typeof evidenceBefore.recordedAt, 'string');
    assert.equal(await service.getEvidence(oldEvidenceId, caller, { scope: 'user' }), undefined);
    assert.equal(await service.getEvidence(oldEvidenceId, hostCaller({ userId: 'stranger', projectId: 'git-other' }), { scope: 'project' }), undefined);

    const corrected = await service.correct(oldId, {
      content: '这个仓库的包管理器是 bun。',
      reason: 'I switched to bun',
      evidence: {
        sourceKind: 'user_correction',
        sourceRef: 'chat:correction-1',
        excerpt: '这个仓库的包管理器是 bun。',
        occurredAt: '2026-12-21T09:00:00.000Z',
        sourceTrust: 'user_direct',
        sensitivity: 'normal',
      },
    }, caller, 'project');
    assert.equal(corrected.ok, true);
    assert.equal(corrected.record.status, 'active');
    assert.equal(corrected.record.userConfirmed, true);
    assert.equal(corrected.record.actionable, true);
    assert.equal(corrected.record.content, '这个仓库的包管理器是 bun。');
    assert.equal(corrected.record.supersedesId, oldId);
    assert.equal(corrected.record.predicate, 'project.package_manager');
    assert.equal(corrected.record.policyVersion, active.record.policyVersion);
    assert.equal(corrected.record.evidence.sourceRef, 'chat:correction-1');
    assert.equal(corrected.record.evidence.sensitivity, 'normal');
    assert.ok(corrected.record.evidenceRefs.some((entry) => entry.id === oldEvidenceId), 'prior evidence stays linked');
    assert.ok(corrected.record.evidenceRefs.some((entry) => entry.id === corrected.record.evidence.id));
    assert.equal(corrected.previousRecord.id, oldId);
    assert.equal(corrected.previousRecord.status, 'superseded');
    assert.equal(corrected.previousRecord.content, '这个仓库的包管理器是 pnpm。');
    const newId = corrected.record.id;
    assert.notEqual(newId, oldId);

    const oldDetail = await service.get(oldId, caller, { scope: 'project', includeHistory: true });
    assert.equal(oldDetail.status, 'superseded');
    assert.equal(oldDetail.content, '这个仓库的包管理器是 pnpm。');
    assert.equal(oldDetail.supersededById, newId);
    assert.equal(oldDetail.evidence.id, oldEvidenceId);
    assert.equal(oldDetail.revisions.length, 2);
    const supersededRevision = oldDetail.revisions[1];
    assert.equal(supersededRevision.fromStatus, 'active');
    assert.equal(supersededRevision.toStatus, 'superseded');
    assert.match(supersededRevision.reason, /I switched to bun/);
    assert.equal(supersededRevision.actor, 'user');
    assert.equal(supersededRevision.decisionCode, 'user_correction');
    assert.equal(supersededRevision.policyVersion, active.record.policyVersion);
    assert.equal(typeof supersededRevision.generatorVersion, 'string');
    assert.equal(typeof supersededRevision.at, 'string');

    assert.equal(await service.get(oldId, caller, { scope: 'project' }), undefined);
    assert.equal((await service.search({ query: 'pnpm', scope: 'project' }, caller)).items.length, 0);
    const oldHistory = await service.search({ query: 'pnpm', scope: 'project', statuses: ['superseded'], includeHistory: true }, caller);
    assert.equal(oldHistory.items.length, 1);
    assert.equal(oldHistory.items[0].id, oldId);
    const current = await service.search({ query: 'bun', scope: 'project' }, caller);
    assert.equal(current.items.length, 1);
    assert.equal(current.items[0].id, newId);
    assert.equal(current.items[0].actionable, true);

    const newDetail = await service.get(newId, caller, { scope: 'project', includeHistory: true });
    assert.equal(newDetail.revisions.length, 1);
    assert.equal(newDetail.revisions[0].fromStatus, null);
    assert.equal(newDetail.revisions[0].toStatus, 'active');
    assert.equal(newDetail.revisions[0].reason, 'I switched to bun');
    assert.equal(newDetail.revisions[0].actor, 'user');
    assert.equal(newDetail.revisions[0].decisionCode, 'user_correction');
    assert.equal(newDetail.revisions[0].policyVersion, active.record.policyVersion);
    assert.equal(typeof newDetail.revisions[0].generatorVersion, 'string');
    assert.equal(typeof newDetail.revisions[0].at, 'string');

    const chain = await service.getAudit(oldId, caller, { scope: 'project', includeChain: true });
    assert.equal(chain.length, 3);
    assert.equal(chain[0].commitmentId, oldId);
    assert.equal(chain[1].commitmentId, oldId);
    assert.equal(chain[1].toStatus, 'superseded');
    assert.equal(chain[2].commitmentId, newId);
    assert.equal(chain[2].toStatus, 'active');
    for (const entry of chain) {
      assert.equal(typeof entry.reason, 'string');
      assert.equal(typeof entry.policyVersion, 'string');
      assert.equal(typeof entry.generatorVersion, 'string');
      assert.equal(typeof entry.at, 'string');
    }

    const evidenceAfter = await service.getEvidence(oldEvidenceId, caller, { scope: 'project' });
    assert.deepEqual(evidenceAfter, evidenceBefore, 'original evidence must not be rewritten by a correction');
    const oldEvidence = (await service.get(oldId, caller, { scope: 'project', includeHistory: true })).evidence;
    assert.equal(oldEvidence.id, oldEvidenceId);
    assert.equal(oldEvidence.excerpt, '这个仓库的包管理器是 pnpm。');

    const invalid = await service.correct(oldId, { content: 'anything', reason: 'late edit' }, caller, 'project');
    assert.equal(invalid.ok, false);
    assert.equal(invalid.code, 'MEMORY_INVALID_TRANSITION');
    const same = await service.correct(newId, { content: '这个仓库的包管理器是 bun。', reason: 'no change' }, caller, 'project');
    assert.equal(same.ok, false);
    assert.equal(same.code, 'MEMORY_INVALID_INPUT');
    assert.equal((await service.correct('mem_missing', { content: 'x', reason: 'y' }, caller, 'project')).code, 'MEMORY_NOT_FOUND');
    assert.equal((await service.correct(newId, { content: 'x', reason: 'y' }, hostCaller({ userId: 'stranger' }), 'project')).code, 'MEMORY_SCOPE_UNAVAILABLE');

    const secret = await service.proposeCommitment({
      kind: 'fact', content: '这个仓库的包管理器是 pnpm。', scope: 'project',
      predicate: 'project.package_manager', origin: 'user_direct', sourceTrust: 'user_direct',
      sensitivity: 'secret', evidence: directEvidence(), attemptAutoActivate: true,
    }, caller);
    assert.equal(secret.accepted, false);
    assert.equal(secret.code, 'MEMORY_CONTENT_BLOCKED');
    assert.equal(secret.record, undefined);
  });
});

test('turn ingestion keeps default drafts as candidates but may auto-activate only policy-eligible direct user drafts', async () => {
  await withService(async (service) => {
    const run = await service.ingestTurn({
      runKey: 'auto-run', sessionId: 's-auto', turn: 1, taskId: 's-auto:turn:1', projectId: 'git-demo', cwd: '/tmp/demo',
      candidates: [
        {
          kind: 'fact', content: '这个仓库的包管理器是 pnpm。', scopeType: 'session', seq: 1, messageId: 'm1',
          eventTime: 1_700_000_000_000, sourceTrust: 'user_direct', predicate: 'project.package_manager',
          origin: 'user_direct', sensitivity: 'normal', attemptAutoActivate: true,
        },
        {
          kind: 'preference', content: '用户偏好深色模式。', scopeType: 'session', seq: 2, messageId: 'm2',
          eventTime: 1_700_000_000_001, sourceTrust: 'model_inferred', predicate: 'user.response_style',
          origin: 'model_inference', sensitivity: 'normal', attemptAutoActivate: true,
        },
        {
          kind: 'fact', content: '默认抽取的候选仍然需要确认。', scopeType: 'session', seq: 3, messageId: 'm3',
          eventTime: 1_700_000_000_002, sourceTrust: 'user_direct',
        },
      ],
    });
    assert.equal(run.evidence, 3);
    assert.equal(run.candidates, 3);
    const caller = hostCaller({ userId: 'owner', sessionId: 's-auto', projectId: 'git-demo', taskId: 's-auto:turn:1', cwd: '/tmp/demo' });
    const all = await service.search({ query: '这个仓库', scope: 'session' }, caller);
    assert.equal(all.items.length, 1);
    const auto = all.items[0];
    assert.equal(auto.status, 'active');
    assert.equal(auto.predicate, 'project.package_manager');
    assert.equal(auto.policyVersion, service.getPredicatePolicy('project.package_manager').version);
    assert.equal(auto.actionable, true);
    const detail = await service.get(auto.id, caller, { scope: 'session', includeHistory: true });
    assert.equal(detail.revisions[0].toStatus, 'active');
    assert.equal(detail.revisions[0].decisionCode, 'auto_activated');
    assert.match(detail.revisions[0].reason, /auto/i);

    const inferred = await service.search({ query: '深色模式', scope: 'session' }, caller);
    assert.equal(inferred.items.length, 1);
    assert.equal(inferred.items[0].status, 'candidate');
    assert.equal(inferred.items[0].actionable, false);
    const inferredDetail = await service.get(inferred.items[0].id, caller, { scope: 'session', includeHistory: true });
    assert.equal(inferredDetail.revisions[0].decisionCode, 'auto_activation_blocked');
    assert.match(inferredDetail.revisions[0].reason, /auto_activation_blocked/);
    assert.match(inferredDetail.revisions[0].reason, /model_inference/);

    const fallback = await service.search({ query: '默认抽取', scope: 'session' }, caller);
    assert.equal(fallback.items.length, 1);
    assert.equal(fallback.items[0].status, 'candidate');
    assert.equal(fallback.items[0].predicate, undefined);

    const again = await service.ingestTurn({
      runKey: 'auto-run', sessionId: 's-auto', turn: 1, taskId: 's-auto:turn:1', projectId: 'git-demo', cwd: '/tmp/demo', candidates: [],
    });
    assert.deepEqual(again, { evidence: 0, candidates: 0 });
  });
});

test('trusted review service and RPC methods list candidates and confirm/reject/correct with audit', async () => {
  await withService(async (service) => {
    const caller = baseCaller();
    const c1 = await service.rememberCandidate({ kind: 'preference', content: 'review queue marker one', scope: 'user' }, caller);
    const c2 = await service.rememberCandidate({ kind: 'fact', content: 'review queue marker two', scope: 'project' }, caller);
    const c3 = await service.rememberCandidate({ kind: 'fact', content: 'review queue marker three', scope: 'project' }, caller);
    let queue = await service.listReviewQueue(50);
    assert.deepEqual(new Set(queue.map((record) => record.id)), new Set([c1.record.id, c2.record.id, c3.record.id]));
    assert.ok(queue.every((record) => record.revisions.length === 1));
    assert.ok(queue.every((record) => Array.isArray(record.evidenceRefs) && record.evidenceRefs.length > 0));
    assert.ok(queue.every((record) => typeof record.sourceTrust === 'string' && typeof record.sensitivity === 'string' && typeof record.retentionStatus === 'string'));

    const owner = ownerViewFor(service);
    const confirmed = await owner.confirmMemory(c1.record.id, 'confirmed via RPC');
    assert.equal(confirmed.ok, true);
    assert.equal(confirmed.record.status, 'active');
    queue = await service.listReviewQueue(50);
    assert.equal(queue.some((record) => record.id === c1.record.id), false);
    const detail = await service.getMemory(c1.record.id);
    assert.equal(detail.status, 'active');
    assert.equal(detail.revisions.length, 2);
    assert.equal(detail.revisions[1].decisionCode, 'user_confirmed');

    const rejected = await owner.rejectMemory(c2.record.id, 'not useful');
    assert.equal(rejected.ok, true);
    assert.equal(rejected.record.status, 'rejected');
    queue = await service.listReviewQueue(50);
    assert.equal(queue.some((record) => record.id === c2.record.id), false);

    const corrected = await owner.correctMemory(c3.record.id, 'review queue marker three corrected', 'fix via settings');
    assert.equal(corrected.ok, true);
    assert.equal(corrected.record.status, 'active');
    assert.equal(corrected.record.content, 'review queue marker three corrected');
    assert.equal(corrected.record.supersedesId, c3.record.id);
    assert.equal(corrected.record.userConfirmed, true);
    const old = await service.getMemory(c3.record.id);
    assert.equal(old.status, 'superseded');
    assert.equal(old.supersededById, corrected.record.id);
    assert.equal(old.revisions.length, 2);
    assert.equal(old.revisions[1].decisionCode, 'user_correction');
    const all = await service.listMemories(50);
    assert.ok(all.some((record) => record.id === corrected.record.id));
    assert.ok(all.some((record) => record.id === c1.record.id));
    assert.equal(await service.getMemory('mem_missing'), undefined);
    assert.equal((await owner.rejectMemory('mem_missing', 'x')).code, 'MEMORY_NOT_FOUND');
    assert.equal((await owner.correctMemory('mem_missing', 'x', 'y')).code, 'MEMORY_NOT_FOUND');

    const descriptor = service['@deepseek-ai/dsh-typert-protocol/remote-methods'];
    assert.ok(descriptor, 'Typert remote descriptor marker must be present');
    const methods = Array.from(descriptor.methods, (entry) => entry.method);
    for (const method of ['status', 'listMemories', 'listReviewQueue', 'getMemory', 'confirmMemory', 'rejectMemory', 'correctMemory', 'forgetMemory', 'exportMemoriesForPage', 'importMemoriesForPage', 'listExportCopiesForPage', 'createExportForPage', 'createLocalBackupForPage', 'deleteExportCopyForPage', 'getExportCopyForPage', 'runRetentionForPage', 'listDeletionAuditForPage']) {
      assert.ok(methods.includes(method), 'missing remote method ' + method);
    }
  });
});

test('all seven commitment statuses are represented and only active is actionable', async () => {
  await withService(async (service) => {
    assert.deepEqual(Array.from(memoryPlugin.MEMORY_STATUSES).sort(), [
      'active', 'archived', 'candidate', 'disputed', 'rejected', 'retracted', 'superseded',
    ]);
    const caller = baseCaller();
    const rejectedRecord = await service.rememberCandidate({ kind: 'fact', content: 'status marker rejected', scope: 'user' }, caller);
    assert.equal((await service.reject(rejectedRecord.record.id, 'reject marker', caller, 'user')).record.status, 'rejected');

    const retractedRecord = await service.rememberCandidate({ kind: 'fact', content: 'status marker retracted', scope: 'user' }, caller);
    assert.equal((await service.confirm(retractedRecord.record.id, 'confirm marker', caller, 'user')).record.status, 'active');
    const retracted = await service.retract(retractedRecord.record.id, 'withdrawn by user', caller, 'user');
    assert.equal(retracted.ok, true);
    assert.equal(retracted.record.status, 'retracted');
    assert.equal(retracted.record.actionable, false);
    assert.equal(retracted.record.revisions.at(-1).decisionCode, 'user_retracted');
    assert.equal(retracted.record.revisions.at(-1).reason, 'withdrawn by user');
    assert.equal(await service.get(retractedRecord.record.id, caller, { scope: 'user' }), undefined);
    assert.equal((await service.search({ query: 'status marker retracted', scope: 'user' }, caller)).items.length, 0);
    const retractedHistory = await service.search({ query: 'status marker retracted', scope: 'user', statuses: ['retracted'], includeHistory: true }, caller);
    assert.equal(retractedHistory.items.length, 1);
    assert.equal(retractedHistory.items[0].status, 'retracted');
    assert.equal(retractedHistory.items[0].flags.historical, true);

    const archivedCandidate = await service.rememberCandidate({ kind: 'fact', content: 'status marker archived candidate', scope: 'user' }, caller);
    const archived = await service.archive(archivedCandidate.record.id, 'no longer relevant', caller, 'user');
    assert.equal(archived.ok, true);
    assert.equal(archived.record.status, 'archived');
    assert.equal(archived.record.actionable, false);
    assert.equal(archived.record.revisions.at(-1).decisionCode, 'user_archived');
    assert.equal((await service.archive(archivedCandidate.record.id, 'again', caller, 'user')).ok, true);
    assert.equal(await service.get(archivedCandidate.record.id, caller, { scope: 'user' }), undefined);

    const activeRecord = await service.rememberCandidate({ kind: 'fact', content: 'status marker active', scope: 'user' }, caller);
    const confirmed = await service.confirm(activeRecord.record.id, 'confirm marker', caller, 'user');
    assert.equal(confirmed.record.status, 'active');
    assert.equal(confirmed.record.actionable, true);
    const archivedActive = await service.archive(activeRecord.record.id, 'archive after use', caller, 'user');
    assert.equal(archivedActive.record.status, 'archived');
    assert.equal(archivedActive.record.actionable, false);

    const invalid = await service.retract(archivedCandidate.record.id, 'cannot retract archived', caller, 'user');
    assert.equal(invalid.ok, false);
    assert.equal(invalid.code, 'MEMORY_INVALID_TRANSITION');
    const invalidReject = await service.reject(retractedRecord.record.id, 'cannot reject retracted', caller, 'user');
    assert.equal(invalidReject.ok, false);
    assert.equal(invalidReject.code, 'MEMORY_INVALID_TRANSITION');
    assert.equal((await service.retract('mem_missing', 'x', caller, 'user')).code, 'MEMORY_NOT_FOUND');
    assert.equal((await service.archive('mem_missing', 'x', caller, 'user')).code, 'MEMORY_NOT_FOUND');
  });
});