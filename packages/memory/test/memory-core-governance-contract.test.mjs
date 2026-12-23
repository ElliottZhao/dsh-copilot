import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DomainError } from 'dsh-copilot-contracts';
import { NapiMemoryModule } from '../dist/adapters/napi-memory-module.js';

const actor = {
  principal: { id: 'owner', kind: 'owner' },
  scopes: [{ kind: 'user', id: 'owner' }, { kind: 'project', id: 'proj-alpha' }, { kind: 'session', id: 'sess-alpha' }],
  isSubagent: false,
  roles: ['owner'],
};
const other = { principal: { id: 'other', kind: 'user' }, scopes: [{ kind: 'project', id: 'proj-other' }], isSubagent: false, roles: [] };
const project = { kind: 'project', id: 'proj-alpha' };
function ctx(requestId, override = actor) { return { actor: override, purpose: 'tool', requestId }; }
function mutableClock(iso) { let value = iso; return { now: () => value, monotonicNowMs: () => 0, set(next) { value = next; } }; }
function sequentialIds() { let next = 0; return { next(prefix) { next += 1; return prefix + '_' + next; } }; }
async function rejection(promise) { return promise.then(() => { throw new Error('expected rejection'); }, (error) => error); }
function assertDomain(error, code) {
  assert.ok(error instanceof DomainError, 'expected DomainError: ' + String(error?.stack ?? error));
  assert.equal(error.code, code);
  return error;
}

test('native MemoryModule round-trips governance transitions, revision conflicts, erase cascade, task experience and skill outbox', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-core-governance-'));
  const databasePath = join(dir, 'memory.sqlite');
  const clock = mutableClock('2026-12-23T10:00:02.000Z');
  const module = await NapiMemoryModule.open({ databasePath, clock, ids: sequentialIds(), busyTimeoutMs: 500, readers: 2 });
  try {
    const ingested = await module.ingest({ action: 'envelope', envelope: {
      sourceKind: 'session_log', sourceId: 'session-alpha:turn:1', sourceLocator: 'session://session-alpha/events/1',
      recordedAt: '2026-12-23T10:00:01.000Z', occurredAt: '2026-12-23T10:00:00.000Z', scope: project, sourceTrust: 'user_direct',
      blocks: [{ ordinal: 0, content: 'I prefer concise replies and Rust domain cores.', locator: 'message:1' }],
    } }, ctx('ingest'));
    assert.deepEqual(ingested.evidenceIds, ['evidence_2']);

    const first = await module.remember({ action: 'proposal', input: {
      content: 'response style: concise', kind: 'preference', scope: project, predicate: 'user.response_style',
      evidenceRefs: ['evidence_2'], confidence: 0.95, attemptAutoActivate: true, origin: 'user_direct', sourceTrust: 'user_direct',
    } }, ctx('proposal-first'));
    assert.equal(first.accepted, true);
    assert.equal(first.record.id, 'record_3');
    assert.equal(first.record.status, 'active');
    assert.equal(first.record.actionable, true);
    assert.equal(first.record.rev, 1);

    clock.set('2026-12-23T10:00:03.000Z');
    const second = await module.remember({ action: 'proposal', input: {
      content: 'response style: detailed', kind: 'preference', scope: project, predicate: 'user.response_style',
      evidenceRefs: ['evidence_2'], confidence: 0.9, attemptAutoActivate: true, origin: 'user_direct', sourceTrust: 'user_direct',
    } }, ctx('proposal-second'));
    assert.equal(second.accepted, true);
    assert.equal(second.record.id, 'record_5');
    assert.equal(second.record.status, 'disputed');
    assert.equal(second.code, 'CONFLICT');
    assert.equal(second.reason, 'same_priority_conflict_requires_clarification');
    const secondAudit = await module.govern({ action: 'get', id: 'record_5' }, ctx('get-second'));
    assert.equal(secondAudit.audit[0].decisionCode, 'conflict_clarification_requested');
    assert.equal(secondAudit.audit[0].details.adjudication.clarificationRequested, true);

    const stale = assertDomain(await rejection(module.govern({ action: 'confirm', id: 'record_5', reason: 'user picked detail', expectedRev: 99 }, ctx('confirm-stale'))), 'CONFLICT');
    assert.equal(stale.retryable, false);
    const beforeConfirm = await module.govern({ action: 'get', id: 'record_5' }, ctx('get-before-confirm'));
    assert.equal(beforeConfirm.record.status, 'disputed');
    assert.equal(beforeConfirm.rev, 1);
    assert.equal(beforeConfirm.audit.length, 1);
    const confirmed = await module.govern({ action: 'confirm', id: 'record_5', reason: 'user picked detail', expectedRev: 1 }, ctx('confirm'));
    assert.equal(confirmed.record.status, 'active');
    assert.equal(confirmed.record.rev, 2);
    assert.equal(confirmed.rev, 2);
    assert.equal(confirmed.audit.length, 2);
    assert.equal(confirmed.audit[1].decisionCode, 'user_resolved_dispute');
    assert.equal(confirmed.audit[1].details.adjudication.winnerId, 'record_5');
    assert.deepEqual(confirmed.audit[1].details.adjudication.loserIds, ['record_3']);
    const loser = await module.govern({ action: 'get', id: 'record_3' }, ctx('get-loser'));
    assert.equal(loser.record.validTo, '2026-12-23T10:00:03.000Z');
    assert.equal(loser.record.flags.expired, true);
    assert.equal(loser.record.actionable, false);
    assert.equal(loser.audit[1].decisionCode, 'user_resolved_dispute');

    const hidden = assertDomain(await rejection(module.govern({ action: 'get', id: 'record_5' }, ctx('hidden', other))), 'MEMORY_NOT_FOUND');
    const missing = assertDomain(await rejection(module.govern({ action: 'get', id: 'record_missing' }, ctx('missing', other))), 'MEMORY_NOT_FOUND');
    assert.equal(hidden.message, missing.message);
    assert.equal(hidden.message.includes('record_5'), false);
    const hiddenConfirm = assertDomain(await rejection(module.govern({ action: 'confirm', id: 'record_5', reason: 'forged', expectedRev: 2 }, ctx('hidden-confirm', other))), 'MEMORY_NOT_FOUND');
    assert.equal(hiddenConfirm.message, missing.message);

    clock.set('2026-12-23T10:00:04.000Z');
    const corrected = await module.govern({ action: 'correct', id: 'record_5', content: 'response style: brief but complete', reason: 'clarify user preference', expectedRev: 2 }, ctx('correct'));
    assert.equal(corrected.ok, true);
    assert.equal(corrected.record.id, 'record_7');
    assert.equal(corrected.record.status, 'active');
    assert.equal(corrected.record.rev, 1);
    assert.equal(corrected.record.evidenceIds[0], 'evidence_8');
    assert.ok(corrected.record.evidenceIds.includes('evidence_2'));
    assert.equal(corrected.audit[0].decisionCode, 'user_correction');
    assert.equal(corrected.audit[0].details.supersedesId, 'record_5');
    const superseded = await module.govern({ action: 'get', id: 'record_5' }, ctx('get-superseded'));
    assert.equal(superseded.record.status, 'superseded');
    assert.equal(superseded.record.flags.historical, true);
    assert.equal(superseded.audit.at(-1).decisionCode, 'user_correction');
    assert.equal(superseded.audit.at(-1).details.supersededBy, 'record_7');
    const illegal = assertDomain(await rejection(module.govern({ action: 'reject', id: 'record_7', reason: 'illegal', expectedRev: 1 }, ctx('illegal'))), 'MEMORY_INVALID_TRANSITION');
    assert.equal(illegal.message.includes('response style'), false);

    const erased = await module.govern({ action: 'forget', id: 'record_7', reason: 'erase user preference', expectedRev: 1 }, ctx('forget'));
    assert.equal(erased.deleted, true);
    assert.equal(erased.audit[0].action, 'forget');
    assert.equal(erased.audit[0].counts.commitments, 1);
    assert.equal(erased.audit[0].counts.evidence, 1, 'shared prior evidence survives until its other referrers are forgotten');
    const gone = assertDomain(await rejection(module.govern({ action: 'get', id: 'record_7' }, ctx('gone'))), 'MEMORY_NOT_FOUND');
    assert.equal(gone.message, missing.message);

    clock.set('2026-12-23T10:00:05.000Z');
    const recorded = await module.govern({ action: 'record-task-experience', input: {
      lineage: { taskId: 'task-alpha', rootSessionId: 'sess-root', rootTurn: 1, parentSessionId: 'sess-alpha', childSessionId: 'child-1', runId: 'run-1', provider: 'local-subagent', depth: 1, ancestorRunIds: [], activationIndex: 1 },
      taskId: 'task-alpha', projectId: 'proj-alpha', childSessionId: 'child-1', runId: 'run-1', provider: 'local-subagent', stopReason: 'completed',
      outcome: 'success', resultSummary: 'Verified the transactional governance workflow.', validatedFindings: ['[read_file] Verified audit rollback.'], failureModes: [], lessons: ['Keep status and audit in one transaction.'],
      evidenceRefs: [{ sessionId: 'child-1', seq: 4, eventType: 'tool_result', sourceKind: 'tool', sourceRef: 'session://child/4', excerpt: 'Verified.', time: 1798000000000 }],
      startedAt: '2026-12-23T10:00:04.000Z', endedAt: '2026-12-23T10:00:05.000Z', sourceKind: 'local_subagent', intent: 'govern memory', outcomeClass: 'verified_success', verificationRunIds: ['verify-1'],
    } }, ctx('record-experience'));
    assert.equal(recorded.data.inserted, true);
    assert.equal(recorded.data.taskExperience.id, 'record_9');
    assert.equal(recorded.data.taskExperience.candidate, true);
    assert.equal(recorded.data.taskExperience.historical, true);
    assert.equal(recorded.data.taskExperience.active, false);
    assert.equal(recorded.data.taskExperience.trusted, true);

    const search = await module.govern({ action: 'search-task-experiences', query: 'transactional governance', scope: 'project', limit: 10 }, ctx('search-experience'));
    assert.equal(search.data.total, 1);
    assert.equal(search.data.items[0].id, 'record_9');
    const noGate = assertDomain(await rejection(module.govern({ action: 'promote-task-experience', input: { id: 'record_9', kind: 'decision' } }, ctx('promote-no-gate'))), 'MEMORY_PROMOTION_REQUIRES_CONFIRMATION');
    assert.equal(noGate.retryable, false);
    const promoted = await module.govern({ action: 'promote-task-experience', input: { id: 'record_9', kind: 'decision', content: 'Keep governance status and audit in one transaction.', scope: 'project', rule: { id: 'verify-1', verified: true } } }, ctx('promote-experience'));
    assert.equal(promoted.record.id, 'record_13');
    assert.equal(promoted.record.status, 'active');
    assert.equal(promoted.record.sourceTrust, 'rule:verify-1');
    assert.equal(promoted.data.taskExperience.status, 'promoted');
    assert.equal(promoted.data.taskExperience.promotedCommitmentId, 'record_13');
    assert.equal(promoted.data.taskExperience.active, false);

    const drafted = await module.govern({ action: 'draft-skill', taskExperienceId: 'record_9' }, ctx('draft-skill'));
    assert.equal(drafted.data.skill.id, 'record_14');
    assert.equal(drafted.data.skill.status, 'candidate');
    assert.equal(drafted.data.skill.version, 0);
    assert.equal(drafted.data.skill.revision, 1);
    assert.equal(drafted.data.skill.trustTier, 'draft');
    assert.equal(drafted.data.skill.modelInvocable, false);
    const skillStale = assertDomain(await rejection(module.govern({ action: 'confirm-skill', id: 'record_14', approveModelInvocation: true, expectedRev: 9 }, ctx('skill-stale'))), 'CONFLICT');
    assert.equal(skillStale.retryable, false);
    const confirmedSkill = await module.govern({ action: 'confirm-skill', id: 'record_14', approveModelInvocation: true, reason: 'verified procedure', expectedRev: 1 }, ctx('skill-confirm'));
    assert.equal(confirmedSkill.data.skill.status, 'active');
    assert.equal(confirmedSkill.data.skill.version, 1);
    assert.equal(confirmedSkill.data.skill.revision, 2);
    assert.equal(confirmedSkill.data.skill.trustTier, 'provisional');
    assert.equal(confirmedSkill.data.publication.action, 'upsert');
    assert.equal(confirmedSkill.data.publication.status, 'pending');
    assert.equal(confirmedSkill.data.skill.modelInvocable, true);
    const outboxId = confirmedSkill.data.publication.outboxId;
    const published = await module.govern({ action: 'acknowledge-skill-outbox', outboxId, status: 'published', receipt: { provider: 'host-skills' } }, ctx('skill-published'));
    assert.equal(published.data.publication.status, 'published');
    const withdrawn = await module.govern({ action: 'retract-skill', id: 'record_14', reason: 'obsolete', expectedRev: 2 }, ctx('skill-retract'));
    assert.equal(withdrawn.data.skill.status, 'retracted');
    assert.equal(withdrawn.data.skill.revision, 3);
    assert.equal(withdrawn.data.publication.action, 'withdraw');
    const withdrawId = withdrawn.data.publication.outboxId;
    const withdrawWrong = assertDomain(await rejection(module.govern({ action: 'acknowledge-skill-outbox', outboxId: withdrawId, status: 'published' }, ctx('skill-wrong-receipt'))), 'MEMORY_INVALID_TRANSITION');
    assert.equal(withdrawWrong.retryable, false);
    const done = await module.govern({ action: 'acknowledge-skill-outbox', outboxId: withdrawId, status: 'withdrawn', receipt: { removed: true } }, ctx('skill-withdrawn'));
    assert.equal(done.data.publication.status, 'withdrawn');
    const visible = await module.govern({ action: 'list-skills' }, ctx('skills-list'));
    assert.equal(visible.data.total, 1);
    const hiddenSkills = await module.govern({ action: 'list-skills' }, ctx('skills-list-hidden', other));
    assert.equal(hiddenSkills.data.total, 0);
  } finally {
    await module.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
