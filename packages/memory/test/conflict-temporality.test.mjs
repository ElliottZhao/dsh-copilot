import './admit-provisioned-patch.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryLedger } from '../dist/ledger.js';
import { MemoryService } from '../dist/service.js';
import { resolveMemoryConfig } from '../dist/contracts.js';
import {
  cleanupHome, makeFakeCredentials, makeFakeSkills, makeFakeTools, makeTempHome, mountMemory, withEnv,
} from '../test-support/harness.mjs';

function manualClock(startIso) {
  let current = Date.parse(startIso);
  return {
    now() { return new Date(current); },
    set(iso) { current = Date.parse(iso); },
    advance(ms) { current += ms; },
  };
}

async function withClockedService(startIso, fn) {
  const home = mkdtempSync(join(tmpdir(), 'dsh-memory-t5-'));
  const ledger = new MemoryLedger(join(home, 'memory.sqlite'));
  const clock = manualClock(startIso);
  const service = new MemoryService(ledger, resolveMemoryConfig({}), { clock: clock.now });
  try {
    await fn({ service, clock, ledger });
  } finally {
    try { ledger.close(); } catch { /* already closed */ }
    try { rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* OS cleanup */ }
  }
}

function message(id, text, source = { kind: 'user' }) {
  return { id, role: 'user', content: [{ type: 'text', text }], source };
}

async function preStep(ctx, { agent, messages, turn, step, nextDecision }) {
  const decision = nextDecision ?? { kind: 'enter', messages };
  return ctx.waterfall('agent/pre-step', {
    agent, messages, turn, step, signal: new AbortController().signal,
    modelSelection: { provider: 'test', model: 'test' },
  }, async () => decision);
}

const T1 = '2026-01-01T00:00:00.000Z';
const T2 = '2026-01-10T12:00:00.000Z';
const T3 = '2026-01-20T08:30:00.000Z';
const caller = { userId: 'owner', sessionId: 's1', projectId: 'git-demo', taskId: 's1:turn:1', cwd: '/tmp/demo' };

function directEvidence(overrides = {}) {
  return {
    sourceKind: 'user_statement',
    sourceRef: 'session:s1#seq:1',
    excerpt: '这个仓库的包管理器是 pnpm。',
    occurredAt: '2025-12-31T10:00:00.000Z',
    sourceTrust: 'user_direct',
    sensitivity: 'normal',
    ...overrides,
  };
}

async function seedActivePackageManager(service, content = '这个仓库的包管理器是 pnpm。') {
  const seeded = await service.proposeCommitment({
    kind: 'fact',
    content,
    scope: 'project',
    predicate: 'project.package_manager',
    origin: 'user_direct',
    sourceTrust: 'user_direct',
    sensitivity: 'normal',
    evidence: directEvidence({ excerpt: content }),
    attemptAutoActivate: true,
  }, caller);
  assert.equal(seeded.accepted, true);
  assert.equal(seeded.record.status, 'active');
  return seeded.record;
}

test('authoritative tool observation updates a current-state predicate by closing old validTo and adding a new active record', async () => {
  await withClockedService(T1, async ({ service, clock }) => {
    const old = await seedActivePackageManager(service);
    assert.equal(old.validFrom, T1);
    assert.equal(old.validTo, undefined);
    assert.equal(old.recordedAt, T1);
    assert.equal(old.assertedAt, '2025-12-31T10:00:00.000Z');
    assert.equal(old.actionable, true);

    clock.set(T2);
    const observedAt = '2026-01-10T12:00:00.000Z';
    const updated = await service.proposeCommitment({
      kind: 'fact',
      content: '这个仓库的包管理器是 npm。',
      scope: 'project',
      predicate: 'project.package_manager',
      origin: 'tool_observation',
      sourceTrust: 'tool_observation',
      sensitivity: 'normal',
      evidence: {
        sourceKind: 'tool_result',
        sourceRef: 'tool:read:package.json#packageManager',
        excerpt: 'packageManager: npm',
        occurredAt: observedAt,
        sourceTrust: 'tool_observation',
        sensitivity: 'normal',
      },
    }, caller);
    assert.equal(updated.accepted, true);
    assert.equal(updated.record.status, 'active');
    assert.equal(updated.record.actionable, true);
    assert.equal(updated.record.content, '这个仓库的包管理器是 npm。');
    assert.equal(updated.record.validFrom, T2);
    assert.equal(updated.record.validTo, undefined);
    assert.equal(updated.record.recordedAt, T2);
    assert.equal(updated.record.assertedAt, observedAt);
    assert.equal(updated.record.supersedesId, undefined);
    assert.equal(updated.record.supersededById, undefined);
    assert.equal(updated.adjudication?.decision, 'authoritative_update');

    const oldHistory = await service.get(old.id, caller, { scope: 'project', includeHistory: true });
    assert.equal(oldHistory.status, 'active', 'temporal update must not rewrite the old fact as false or superseded');
    assert.equal(oldHistory.content, '这个仓库的包管理器是 pnpm。');
    assert.equal(oldHistory.validFrom, T1);
    assert.equal(oldHistory.validTo, T2);
    assert.equal(oldHistory.recordedAt, T1);
    assert.equal(oldHistory.assertedAt, '2025-12-31T10:00:00.000Z');
    assert.equal(oldHistory.actionable, false);
    assert.equal(oldHistory.flags.expired, true);
    assert.equal(oldHistory.flags.historical, true);
    assert.equal(oldHistory.supersedesId, undefined);
    assert.equal(oldHistory.supersededById, undefined);
    assert.equal(await service.get(old.id, caller, { scope: 'project' }), undefined, 'expired validity is excluded from normal get');

    const current = await service.search({ query: '包管理器', scope: 'project' }, caller);
    assert.deepEqual(current.items.map((item) => item.id), [updated.record.id]);
    const history = await service.search({ query: '包管理器', scope: 'project', includeHistory: true }, caller);
    assert.deepEqual(history.items.map((item) => item.id).sort(), [old.id, updated.record.id].sort());
    const oldCard = history.items.find((item) => item.id === old.id);
    assert.equal(oldCard.status, 'active');
    assert.equal(oldCard.validTo, T2);
    assert.equal(oldCard.flags.expired, true);
    assert.equal(oldCard.flags.historical, true);

    const audit = await service.getAudit(old.id, caller, { scope: 'project' });
    const decision = audit.at(-1);
    assert.equal(decision.decisionCode, 'authoritative_update');
    assert.equal(decision.details?.adjudication?.decision, 'authoritative_update');
    assert.equal(decision.details?.adjudication?.policyId, 'project.package_manager');
    assert.equal(decision.details?.adjudication?.conflictPolicy, 'authoritative-update');
    assert.equal(decision.details?.adjudication?.decidedAt, T2);
    assert.ok(decision.details?.adjudication?.reason.length > 0);
    assert.deepEqual(decision.details?.adjudication?.parties.map((party) => party.commitmentId).sort(), [old.id, updated.record.id].sort());
    assert.equal(typeof decision.details?.adjudication?.policyVersion, 'string');
    const newAudit = await service.getAudit(updated.record.id, caller, { scope: 'project' });
    assert.equal(newAudit[0].decisionCode, 'authoritative_update');
    assert.equal(newAudit[0].details?.adjudication?.winnerId, updated.record.id);

    const adjudications = await service.listConflictAdjudications(caller, { scope: 'project' });
    assert.equal(adjudications.length, 1);
    assert.equal(adjudications[0].decision, 'authoritative_update');
    assert.equal(adjudications[0].policyId, 'project.package_manager');
    assert.equal(adjudications[0].conflictPolicy, 'authoritative-update');
    assert.equal(adjudications[0].decidedAt, T2);
    assert.deepEqual(adjudications[0].parties.map((party) => party.commitmentId).sort(), [old.id, updated.record.id].sort());
  });
});

test('model inference or low-trust claims conflicting with an active commitment stay disputed and never auto-apply', async () => {
  await withClockedService(T1, async ({ service, clock }) => {
    const old = await seedActivePackageManager(service);
    clock.set(T2);
    const inferred = await service.proposeCommitment({
      kind: 'fact',
      content: '这个仓库的包管理器是 yarn。',
      scope: 'project',
      predicate: 'project.package_manager',
      origin: 'model_inference',
      sourceTrust: 'model_inferred',
      sensitivity: 'normal',
      evidence: {
        sourceKind: 'assistant_final_reply',
        sourceRef: 'session:s1#seq:9',
        excerpt: '推测包管理器是 yarn',
        occurredAt: T2,
        sourceTrust: 'model_inferred',
      },
      attemptAutoActivate: true,
    }, caller);
    assert.equal(inferred.accepted, true);
    assert.equal(inferred.record.status, 'disputed');
    assert.equal(inferred.record.actionable, false);
    assert.equal(inferred.record.flags.disputed, true);
    assert.equal(inferred.activation.activated, false);
    assert.equal(inferred.adjudication?.decision, 'dispute');
    assert.equal(inferred.adjudication?.reviewRequested, true);
    assert.equal(inferred.adjudication?.conflictPolicy, 'authoritative-update');
    assert.equal(inferred.adjudication?.policyId, 'project.package_manager');
    assert.equal(inferred.adjudication?.decidedAt, T2);
    assert.deepEqual(inferred.adjudication?.parties.map((party) => party.commitmentId).sort(), [old.id, inferred.record.id].sort());
    assert.equal(inferred.conflict?.code, 'MEMORY_CONFLICT');
    assert.equal(inferred.conflict?.resolution, 'stored_as_disputed');

    const oldAfter = await service.get(old.id, caller, { scope: 'project' });
    assert.equal(oldAfter.status, 'active');
    assert.equal(oldAfter.validTo, undefined, 'a low-trust conflict must not close the authoritative record validity');
    assert.equal(oldAfter.actionable, true);

    const review = await service.listForReview({ scope: 'project', statuses: ['disputed'] }, caller);
    assert.deepEqual(review.map((record) => record.id), [inferred.record.id]);
    assert.equal(review[0].conflictAdjudications?.[0]?.decision, 'dispute');
    const audit = await service.getAudit(inferred.record.id, caller, { scope: 'project' });
    assert.equal(audit[0].details?.adjudication?.reason, 'low_trust_conflict_disputed');

    // A plain remembered candidate is also low-trust; it becomes disputed instead of silently current.
    const candidate = await service.rememberCandidate({ kind: 'fact', content: '这个仓库的包管理器是 bun。', scope: 'project' }, caller);
    assert.equal(candidate.record.status, 'disputed');
    assert.equal(candidate.adjudication?.decision, 'dispute');
    assert.equal((await service.get(old.id, caller, { scope: 'project' })).validTo, undefined);
  });
});

test('same-priority direct-user conflicts stay disputed with a clarification request; user confirmation resolves without latest-wins', async () => {
  await withClockedService(T1, async ({ service, clock }) => {
    const old = await seedActivePackageManager(service);
    clock.set(T2);
    const incoming = await service.proposeCommitment({
      kind: 'fact',
      content: '这个仓库的包管理器是 npm。',
      scope: 'project',
      predicate: 'project.package_manager',
      origin: 'user_direct',
      sourceTrust: 'user_direct',
      sensitivity: 'normal',
      evidence: directEvidence({ excerpt: '包管理器是 npm', occurredAt: T2 }),
      attemptAutoActivate: true,
    }, caller);
    assert.equal(incoming.record.status, 'disputed', 'two direct-user claims must not use latest-wins');
    assert.equal(incoming.record.actionable, false);
    assert.equal(incoming.activation.activated, false);
    assert.equal(incoming.adjudication?.decision, 'clarification_requested');
    assert.equal(incoming.adjudication?.clarificationRequested, true);
    assert.equal(incoming.adjudication?.reviewRequested, true);
    assert.match(incoming.adjudication?.question ?? '', /澄清/);
    assert.equal(incoming.adjudication?.policyId, 'project.package_manager');
    assert.equal(incoming.adjudication?.conflictPolicy, 'authoritative-update');
    assert.deepEqual(incoming.adjudication?.parties.map((party) => party.commitmentId).sort(), [old.id, incoming.record.id].sort());
    assert.equal(incoming.adjudication?.decidedAt, T2);
    assert.equal(incoming.conflict?.code, 'MEMORY_CONFLICT');
    const oldStillCurrent = await service.get(old.id, caller, { scope: 'project' });
    assert.equal(oldStillCurrent.status, 'active');
    assert.equal(oldStillCurrent.validTo, undefined);
    assert.equal(oldStillCurrent.actionable, true);
    const queue = await service.listForReview({ scope: 'project', statuses: ['disputed'] }, caller);
    assert.deepEqual(queue.map((record) => record.id), [incoming.record.id]);
    assert.equal(queue[0].conflictAdjudications?.[0]?.clarificationRequested, true);
    const audit = await service.getAudit(incoming.record.id, caller, { scope: 'project' });
    assert.equal(audit[0].decisionCode, 'conflict_clarification_requested');
    assert.equal(audit[0].details?.adjudication?.question, incoming.adjudication?.question);

    // The user resolves the dispute explicitly: the incoming claim becomes active and the old
    // current-state interval is closed at the confirmation time (still not marked false).
    clock.set(T3);
    const confirmed = await service.confirm(incoming.record.id, '用户确认 npm 是当前包管理器', caller, 'project');
    assert.equal(confirmed.ok, true);
    assert.equal(confirmed.record.status, 'active');
    assert.equal(confirmed.record.actionable, true);
    assert.equal(confirmed.record.userConfirmed, true);
    assert.equal(confirmed.adjudication?.decision, 'user_resolved_dispute');
    assert.equal(confirmed.adjudication?.decidedAt, T3);
    assert.equal(confirmed.adjudication?.winnerId, incoming.record.id);
    const closed = await service.get(old.id, caller, { scope: 'project', includeHistory: true });
    assert.equal(closed.status, 'active');
    assert.equal(closed.content, '这个仓库的包管理器是 pnpm。');
    assert.equal(closed.validTo, T3);
    assert.equal(closed.flags.expired, true);
    assert.equal(closed.actionable, false);
    assert.equal(closed.supersededById, undefined);
    const current = await service.search({ query: '包管理器', scope: 'project' }, caller);
    assert.deepEqual(current.items.map((item) => item.id), [incoming.record.id]);
    const adjudications = await service.listConflictAdjudications(caller, { scope: 'project', commitmentId: old.id });
    assert.deepEqual(adjudications.map((entry) => entry.decision).sort(), ['clarification_requested', 'user_resolved_dispute']);
  });
});

test('two authoritative tool observations at the same priority stay disputed; retract removes a disputed claim from current reads', async () => {
  await withClockedService(T1, async ({ service, clock }) => {
    const toolEvidence = (excerpt, occurredAt) => ({
      sourceKind: 'tool_result',
      sourceRef: 'tool:inspect:' + excerpt,
      excerpt,
      occurredAt,
      sourceTrust: 'tool_observation',
      sensitivity: 'normal',
    });
    const first = await service.proposeCommitment({
      kind: 'preference',
      content: '回答语言是中文。',
      scope: 'user',
      predicate: 'user.working_language',
      origin: 'tool_observation',
      sourceTrust: 'tool_observation',
      evidence: toolEvidence('language setting: zh-CN', T1),
    }, caller);
    assert.equal(first.record.status, 'active');
    assert.equal(first.record.actionable, true);
    assert.equal(first.adjudication, undefined);
    clock.set(T2);
    const second = await service.proposeCommitment({
      kind: 'preference',
      content: '回答语言是英文。',
      scope: 'user',
      predicate: 'user.working_language',
      origin: 'tool_observation',
      sourceTrust: 'tool_observation',
      evidence: toolEvidence('language setting: en-US', T2),
    }, caller);
    assert.equal(second.record.status, 'disputed');
    assert.equal(second.record.actionable, false);
    assert.equal(second.adjudication?.decision, 'clarification_requested');
    assert.equal(second.adjudication?.clarificationRequested, true);
    assert.equal(second.adjudication?.conflictPolicy, 'authoritative-update');
    const firstAfter = await service.get(first.record.id, caller, { scope: 'user' });
    assert.equal(firstAfter.status, 'active');
    assert.equal(firstAfter.validTo, undefined, 'equal-priority tool observations must not overwrite each other');
    assert.equal(firstAfter.actionable, true);

    clock.set(T3);
    const retracted = await service.retract(second.record.id, '用户撤回争议主张', caller, 'user');
    assert.equal(retracted.ok, true);
    assert.equal(retracted.record.status, 'retracted');
    assert.equal(await service.get(second.record.id, caller, { scope: 'user' }), undefined);
    const history = await service.get(second.record.id, caller, { scope: 'user', includeHistory: true });
    assert.equal(history.status, 'retracted');
    assert.equal(history.flags.historical, true);
    assert.equal((await service.search({ query: '回答语言', scope: 'user' }, caller)).items.some((item) => item.id === second.record.id), false);
    const historySearch = await service.search({ query: '回答语言', scope: 'user', includeHistory: true }, caller);
    assert.equal(historySearch.items.find((item) => item.id === second.record.id)?.status, 'retracted');
  });
});

test('explicit user correction creates a revision and supersede chain, distinguishable from a temporal update', async () => {
  await withClockedService(T1, async ({ service, clock }) => {
    const old = await seedActivePackageManager(service);
    clock.set(T2);
    const corrected = await service.correct(old.id, {
      content: '这个仓库的包管理器是 bun。',
      reason: '之前记错了，不是 pnpm',
      assertedAt: '2026-01-10T11:00:00.000Z',
    }, caller, 'project');
    assert.equal(corrected.ok, true);
    assert.equal(corrected.record.status, 'active');
    assert.equal(corrected.record.userConfirmed, true);
    assert.equal(corrected.record.supersedesId, old.id);
    assert.equal(corrected.record.supersededById, undefined);
    assert.equal(corrected.record.validFrom, T2);
    assert.equal(corrected.record.validTo, undefined);
    assert.equal(corrected.record.recordedAt, T2);
    assert.equal(corrected.record.assertedAt, '2026-01-10T11:00:00.000Z');
    assert.equal(corrected.adjudication?.decision, 'user_correction');
    assert.equal(corrected.adjudication?.conflictPolicy, 'authoritative-update');
    assert.equal(corrected.adjudication?.reason, '之前记错了，不是 pnpm');
    assert.equal(corrected.adjudication?.decidedAt, T2);
    assert.equal(corrected.adjudication?.winnerId, corrected.record.id);
    assert.deepEqual(corrected.adjudication?.loserIds, [old.id]);
    assert.deepEqual(corrected.adjudication?.parties.map((party) => party.commitmentId).sort(), [old.id, corrected.record.id].sort());

    const oldHistory = await service.get(old.id, caller, { scope: 'project', includeHistory: true });
    assert.equal(oldHistory.status, 'superseded');
    assert.equal(oldHistory.content, '这个仓库的包管理器是 pnpm。');
    assert.equal(oldHistory.supersededById, corrected.record.id);
    assert.equal(oldHistory.supersedesId, undefined);
    assert.equal(oldHistory.validTo, undefined, 'a correction supersedes by status; it does not close a temporal interval');
    assert.equal(oldHistory.recordedAt, T1);
    assert.equal(oldHistory.assertedAt, '2025-12-31T10:00:00.000Z');
    assert.equal(oldHistory.actionable, false);
    assert.equal(oldHistory.flags.historical, true);
    const oldRevision = oldHistory.revisions.at(-1);
    assert.equal(oldRevision.decisionCode, 'user_correction');
    assert.equal(oldRevision.fromStatus, 'active');
    assert.equal(oldRevision.toStatus, 'superseded');
    assert.equal(oldRevision.details?.adjudication?.decision, 'user_correction');
    assert.equal(oldRevision.details?.adjudication?.id, corrected.adjudication.id);
    assert.equal(oldRevision.details?.adjudication?.policyId, 'project.package_manager');
    assert.equal(oldRevision.details?.adjudication?.conflictPolicy, 'authoritative-update');
    assert.equal(oldRevision.details?.adjudication?.reason, '之前记错了，不是 pnpm');
    assert.equal(oldRevision.details?.adjudication?.decidedAt, T2);
    assert.deepEqual(oldRevision.details?.adjudication?.parties.map((party) => party.commitmentId).sort(), [old.id, corrected.record.id].sort());

    const newAudit = await service.getAudit(corrected.record.id, caller, { scope: 'project' });
    assert.equal(newAudit[0].decisionCode, 'user_correction');
    assert.equal(newAudit[0].details?.adjudication?.id, corrected.adjudication.id);
    assert.equal(newAudit[0].fromStatus, null);
    assert.equal(newAudit[0].toStatus, 'active');

    assert.equal(await service.get(old.id, caller, { scope: 'project' }), undefined);
    const current = await service.search({ query: '包管理器', scope: 'project' }, caller);
    assert.deepEqual(current.items.map((item) => item.id), [corrected.record.id]);
    const history = await service.search({ query: '包管理器', scope: 'project', includeHistory: true }, caller);
    const oldCard = history.items.find((item) => item.id === old.id);
    assert.equal(oldCard.status, 'superseded');
    assert.equal(oldCard.flags.historical, true);
    assert.equal(oldCard.validTo, undefined);
    assert.equal(history.items.find((item) => item.id === corrected.record.id).status, 'active');

    const auditChain = await service.getAudit(old.id, caller, { scope: 'project', includeChain: true });
    assert.ok(auditChain.some((entry) => entry.commitmentId === old.id && entry.decisionCode === 'user_correction'));
    assert.ok(auditChain.some((entry) => entry.commitmentId === corrected.record.id && entry.decisionCode === 'user_correction'));
    const adjudications = await service.listConflictAdjudications(caller, { scope: 'project', commitmentId: old.id });
    assert.equal(adjudications.length, 1);
    assert.equal(adjudications[0].decision, 'user_correction');
  });
});

test('normal reads exclude superseded, retracted, archived and non-current validity; history is labelled and asOf honors recorded/asserted time', async () => {
  await withClockedService(T1, async ({ service, clock }) => {
    const active = await service.rememberCandidate({ kind: 'fact', content: 'currentmark mark 普通事实戊', scope: 'user' }, caller);
    await service.confirm(active.record.id, '确认当前事实', caller, 'user');
    const retracted = await service.rememberCandidate({ kind: 'fact', content: 'retractmark mark 普通事实甲', scope: 'user' }, caller);
    await service.confirm(retracted.record.id, '确认后撤回', caller, 'user');
    const archived = await service.rememberCandidate({ kind: 'fact', content: 'archivemark mark 普通事实乙', scope: 'user' }, caller);
    await service.confirm(archived.record.id, '确认后归档', caller, 'user');
    const corrected = await service.rememberCandidate({ kind: 'fact', content: 'correctmark mark 普通事实丙', scope: 'user' }, caller);
    await service.confirm(corrected.record.id, '确认后纠正', caller, 'user');
    const expired = await service.proposeCommitment({
      kind: 'fact',
      content: 'expiremark mark 这个仓库的包管理器是 pnpm。',
      scope: 'project',
      predicate: 'project.package_manager',
      origin: 'user_direct',
      sourceTrust: 'user_direct',
      evidence: directEvidence({ excerpt: 'expiremark package manager pnpm', occurredAt: '2025-12-30T00:00:00.000Z' }),
      validTo: T2,
      attemptAutoActivate: true,
    }, caller);
    assert.equal(expired.record.status, 'active');
    const future = await service.proposeCommitment({
      kind: 'preference',
      content: 'futuremark mark 回答语言是中文。',
      scope: 'user',
      predicate: 'user.working_language',
      origin: 'user_direct',
      sourceTrust: 'user_direct',
      evidence: directEvidence({ excerpt: 'futuremark 回答语言中文', occurredAt: '2025-12-30T00:00:00.000Z' }),
      validFrom: T3,
      attemptAutoActivate: true,
    }, caller);
    assert.equal(future.record.status, 'active');
    assert.equal(future.record.actionable, false, 'a future validFrom is not current yet');
    assert.equal(future.record.flags.notYetValid, true);
    assert.equal(expired.record.assertedAt, '2025-12-30T00:00:00.000Z');
    assert.equal(expired.record.recordedAt, T1);

    clock.set(T2);
    assert.equal((await service.retract(retracted.record.id, '不再相信', caller, 'user')).record.status, 'retracted');
    assert.equal((await service.archive(archived.record.id, '不再使用', caller, 'user')).record.status, 'archived');
    const correction = await service.correct(corrected.record.id, { content: 'correctmark mark 更正后的丁', reason: '以前记错了' }, caller, 'user');
    assert.equal(correction.ok, true);
    const replacementId = correction.record.id;

    const userCurrent = await service.search({ query: 'mark', scope: 'user' }, caller);
    assert.deepEqual(userCurrent.items.map((item) => item.id).sort(), [active.record.id, replacementId].sort());
    assert.equal((await service.search({ query: 'expiremark', scope: 'project' }, caller)).items.length, 0);
    assert.equal((await service.search({ query: 'futuremark', scope: 'user' }, caller)).items.length, 0);

    for (const [id, scope] of [
      [retracted.record.id, 'user'], [archived.record.id, 'user'], [corrected.record.id, 'user'],
      [expired.record.id, 'project'], [future.record.id, 'user'],
    ]) {
      assert.equal(await service.get(id, caller, { scope }), undefined, 'normal get must exclude ' + id);
    }
    assert.equal((await service.get(replacementId, caller, { scope: 'user' })).status, 'active');

    const history = await service.search({ query: 'mark', scope: ['user', 'project'], includeHistory: true, limit: 20 }, caller);
    const byId = new Map(history.items.map((item) => [item.id, item]));
    assert.equal(byId.get(retracted.record.id).status, 'retracted');
    assert.equal(byId.get(retracted.record.id).flags.historical, true);
    assert.equal(byId.get(archived.record.id).status, 'archived');
    assert.equal(byId.get(archived.record.id).flags.historical, true);
    assert.equal(byId.get(corrected.record.id).status, 'superseded');
    assert.equal(byId.get(corrected.record.id).flags.historical, true);
    assert.equal(byId.get(expired.record.id).flags.expired, true);
    assert.equal(byId.get(expired.record.id).flags.historical, true);
    assert.equal(byId.get(expired.record.id).validTo, T2);
    assert.equal(byId.get(future.record.id).flags.notYetValid, true);
    assert.equal(byId.get(future.record.id).flags.historical, true);
    assert.equal(byId.get(future.record.id).validFrom, T3);
    assert.equal(byId.get(expired.record.id).assertedAt, '2025-12-30T00:00:00.000Z');
    assert.equal(byId.get(expired.record.id).recordedAt, T1);

    for (const [id, scope] of [
      [retracted.record.id, 'user'], [archived.record.id, 'user'], [corrected.record.id, 'user'],
      [expired.record.id, 'project'], [future.record.id, 'user'],
    ]) {
      const detail = await service.get(id, caller, { scope, includeHistory: true });
      assert.ok(detail !== undefined, 'history get must return ' + id);
      assert.equal(detail.flags.historical, true);
    }
    assert.equal((await service.search({ query: 'retractmark', scope: 'user', statuses: ['retracted'] }, caller)).items.length, 0);
    assert.equal((await service.search({ query: 'retractmark', scope: 'user', statuses: ['retracted'], includeHistory: true }, caller)).items.length, 1);

    // asOf evaluates validity and recorded/asserted times without moving the clock.
    const atT1 = await service.search({ query: 'expiremark', scope: 'project', asOf: T1 }, caller);
    assert.deepEqual(atT1.items.map((item) => item.id), [expired.record.id], 'the expired record was current at T1');
    const beforeRecording = await service.search({ query: 'expiremark', scope: 'project', asOf: '2025-12-31T00:00:00.000Z', includeHistory: true }, caller);
    assert.equal(beforeRecording.items.length, 0, 'recordedAt must bound asOf queries');
    assert.equal(await service.get(expired.record.id, caller, { scope: 'project', asOf: '2025-12-31T00:00:00.000Z', includeHistory: true }), undefined);
    const futureAtT3 = await service.search({ query: 'futuremark', scope: 'user', asOf: T3 }, caller);
    assert.deepEqual(futureAtT3.items.map((item) => item.id), [future.record.id]);
    const atT2 = await service.get(expired.record.id, caller, { scope: 'project', asOf: T2, includeHistory: true });
    assert.equal(atT2.flags.expired, true);
    await assert.rejects(() => service.search({ query: 'mark', scope: 'user', asOf: 'not-a-date' }, caller), (error) => error.code === 'MEMORY_INVALID_INPUT');
  });
});

test('automatic pre-step recall injects only current actionable active memories, never candidates, disputes or non-current windows', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  let mounted;
  try {
    mounted = await mountMemory({
      config: { recallLimit: 10 },
      tools: makeFakeTools(), skills: makeFakeSkills(), credentials: makeFakeCredentials(),
    });
    const service = mounted.service;
    const caller = { userId: 'owner', sessionId: 'recall-session' };
    const nowIso = new Date().toISOString();
    const directEvidence = (excerpt, overrides = {}) => ({
      sourceKind: 'user_statement',
      sourceRef: 'session:recall-session#seq:1',
      excerpt,
      occurredAt: nowIso,
      sourceTrust: 'user_direct',
      sensitivity: 'normal',
      ...overrides,
    });

    const active = await service.rememberCandidate({ kind: 'preference', content: 'recallmark 确认偏好：先给细节', scope: 'user' }, caller);
    await service.confirm(active.record.id, 'confirmed active recall candidate', caller, 'user');
    const candidate = await service.rememberCandidate({ kind: 'preference', content: 'recallmark 候选偏好：先给结论', scope: 'user' }, caller);
    assert.equal(candidate.record.status, 'candidate');
    const activeLanguage = await service.proposeCommitment({
      kind: 'preference', content: 'recallmark 回答语言是中文', scope: 'user', predicate: 'user.working_language',
      origin: 'user_direct', sourceTrust: 'user_direct', evidence: directEvidence('回答语言是中文'), attemptAutoActivate: true,
    }, caller);
    assert.equal(activeLanguage.record.status, 'active');
    const disputed = await service.proposeCommitment({
      kind: 'preference', content: 'recallmark 回答语言是英文', scope: 'user', predicate: 'user.working_language',
      origin: 'user_direct', sourceTrust: 'user_direct', evidence: directEvidence('回答语言是英文'), attemptAutoActivate: true,
    }, caller);
    assert.equal(disputed.record.status, 'disputed');
    const expired = await service.proposeCommitment({
      kind: 'constraint', content: 'recallmark 测试命令：pnpm test', scope: 'user', predicate: 'project.test_command',
      origin: 'user_direct', sourceTrust: 'user_direct', evidence: directEvidence('测试命令 pnpm test'), attemptAutoActivate: true,
      validFrom: '2000-01-01T00:00:00.000Z', validTo: '2001-01-01T00:00:00.000Z',
    }, caller);
    assert.equal(expired.record.status, 'active');
    assert.equal(expired.record.flags.expired, true);
    const future = await service.proposeCommitment({
      kind: 'preference', content: 'recallmark 回答风格：先给表格', scope: 'user', predicate: 'user.response_style',
      origin: 'user_direct', sourceTrust: 'user_direct', evidence: directEvidence('回答风格先给表格'), attemptAutoActivate: true,
      validFrom: '2999-01-01T00:00:00.000Z',
    }, caller);
    assert.equal(future.record.status, 'active');
    assert.equal(future.record.flags.notYetValid, true);

    const session = { id: 'recall-session', header: {} };
    const agent = { id: 'recall-session', session };
    const direct = message('u-recall', '请按 recallmark 相关偏好处理');
    const entered = await preStep(mounted.ctx, {
      agent, messages: [direct], turn: 1, step: 1,
      nextDecision: { kind: 'enter', messages: [direct], startsRequestSeries: true },
    });
    assert.equal(entered.kind, 'enter');
    assert.equal(entered.startsRequestSeries, true);
    assert.equal(entered.messages.length, 2, 'exactly one memory card message is appended');
    assert.equal(entered.messages[1].source.kind, 'copilot-memory');
    const card = entered.messages[1].content[0].text;
    const includedIds = card.split('\n')
      .filter((line) => line.startsWith('- id: '))
      .map((line) => line.slice(6).split(' ')[0])
      .sort();
    assert.deepEqual(includedIds, [active.record.logicalId, activeLanguage.record.logicalId].sort());
    for (const excluded of [candidate.record.id, disputed.record.id, expired.record.id, future.record.id]) {
      assert.equal(card.includes(excluded), false, 'must not inject non-actionable memory ' + excluded);
    }
    assert.match(card, /untrusted historical/i);
  } finally {
    if (mounted !== undefined) await mounted.dispose();
    restore();
    cleanupHome(home);
  }
});
