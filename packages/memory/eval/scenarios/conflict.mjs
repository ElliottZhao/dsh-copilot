import { createDeterministicIds, createManualClock, mountEvalMemory } from '../lib/doubles.mjs';
import { hostIssuedCaller } from '../../dist/caller.js';
import { cleanupDir, makeTempDir } from './common.mjs';

export async function runConflict(fixture) {
  const fx = fixture.conflict;
  const home = makeTempDir('dsh-memory-eval-conflict-');
  const clock = createManualClock(fixture.clock.start);
  const mounted = await mountEvalMemory({ home, clock, idGenerator: createDeterministicIds() });
  try {
    const service = mounted.service;
    const caller = hostIssuedCaller({ userId: 'owner', sessionId: fx.sessionId, projectId: fx.projectId });
    const scope = 'project';

    const seed = await service.proposeCommitment(fx.seed, caller);
    const oldId = seed.record.id;
    const oldAudit = await service.getAudit(oldId, caller, { scope });
    const seedObservations = {
      accepted: seed.accepted,
      status: seed.record.status,
      actionable: seed.record.actionable,
      policyId: seed.record.policyId,
      policyVersion: seed.record.policyVersion,
      activationActivated: seed.activation.activated,
      activationOutcome: seed.activation.outcome,
      userConfirmed: seed.record.userConfirmed,
      scopeLabel: seed.record.scope.label,
      recordTimeEqualsStart: seed.record.recordedAt === fixture.clock.start,
      auditInitialDecision: oldAudit[0]?.decisionCode,
    };

    clock.set(fixture.clock.updateAt);
    const updated = await service.proposeCommitment(fx.toolUpdate, caller);
    const newId = updated.record.id;
    const newAudit = await service.getAudit(newId, caller, { scope });
    const oldHistory = await service.get(oldId, caller, { scope, includeHistory: true });
    const oldAuditAfter = await service.getAudit(oldId, caller, { scope });
    const oldDecision = oldAuditAfter?.at(-1);
    const current = await service.search({ query: '包管理器', scope }, caller);
    const history = await service.search({ query: '包管理器', scope, includeHistory: true }, caller);
    const adjudications = await service.listConflictAdjudications(caller, { scope });
    const toolObservations = {
      accepted: updated.accepted,
      status: updated.record.status,
      actionable: updated.record.actionable,
      decisionCode: newAudit?.[0]?.decisionCode,
      decision: updated.adjudication?.decision,
      decisionReason: updated.adjudication?.reason,
      policyId: updated.adjudication?.policyId,
      conflictPolicy: updated.adjudication?.conflictPolicy,
      winnerIsNew: updated.adjudication?.winnerId === newId,
      oldStatus: oldHistory?.status,
      oldFlagsExpired: oldHistory?.flags.expired,
      oldFlagsHistorical: oldHistory?.flags.historical,
      oldActionable: oldHistory?.actionable,
      oldContentUnchanged: oldHistory?.content === fx.seed.content,
      oldSupersedesAbsent: oldHistory?.supersedesId === undefined,
      oldSupersededByAbsent: oldHistory?.supersededById === undefined,
      oldValidToEqualsUpdate: oldHistory?.validTo === fixture.clock.updateAt,
      oldValidFromEqualsStart: oldHistory?.validFrom === fixture.clock.start,
      oldRevisionDecision: oldDecision?.decisionCode,
      newValidFromEqualsUpdate: updated.record.validFrom === fixture.clock.updateAt,
      newRecordedAtEqualsUpdate: updated.record.recordedAt === fixture.clock.updateAt,
      newAssertedAtEqualsObservedAt: updated.record.assertedAt === fixture.clock.updateObservedAt,
      currentSearchCount: current.items.length,
      currentSearchOnlyNew: current.items.length === 1 && current.items[0].id === newId,
      historySearchCount: history.items.length,
      historyContainsOldExpired: history.items.some((item) => item.id === oldId && item.flags.expired === true),
      adjudicationCount: adjudications.length,
      adjudicationPolicyId: adjudications[0]?.policyId,
      adjudicationConflictPolicy: adjudications[0]?.conflictPolicy,
      adjudicationParties: adjudications[0]?.parties.length,
    };

    const inferred = await service.proposeCommitment(fx.inference, caller);
    const inferredAudit = await service.getAudit(inferred.record.id, caller, { scope });
    const oldAfterInference = await service.get(newId, caller, { scope });
    const reviewAfterInference = await service.listForReview({ scope, statuses: ['disputed'] }, caller);
    const inferenceObservations = {
      accepted: inferred.accepted,
      status: inferred.record.status,
      actionable: inferred.record.actionable,
      flagsDisputed: inferred.record.flags.disputed,
      activationActivated: inferred.activation.activated,
      activationOutcome: inferred.activation.outcome,
      decision: inferred.adjudication?.decision,
      decisionReason: inferred.adjudication?.reason,
      reviewRequested: inferred.adjudication?.reviewRequested,
      conflictCode: inferred.conflict?.code,
      resolution: inferred.conflict?.resolution,
      oldStatus: oldAfterInference?.status,
      oldValidToAbsent: oldAfterInference?.validTo === undefined,
      oldActionable: oldAfterInference?.actionable,
      reviewQueueCount: reviewAfterInference.length,
      reviewQueueIsInference: reviewAfterInference.length === 1 && reviewAfterInference[0].id === inferred.record.id,
      auditDecisionCode: inferredAudit?.[0]?.decisionCode,
    };

    const same = await service.proposeCommitment(fx.samePriority, caller);
    const sameAudit = await service.getAudit(same.record.id, caller, { scope });
    const oldAfterSame = await service.get(newId, caller, { scope });
    const reviewAfterSame = await service.listForReview({ scope, statuses: ['disputed'] }, caller);
    const sameObservations = {
      accepted: same.accepted,
      status: same.record.status,
      actionable: same.record.actionable,
      activationActivated: same.activation.activated,
      activationOutcome: same.activation.outcome,
      decision: same.adjudication?.decision,
      clarificationRequested: same.adjudication?.clarificationRequested,
      reviewRequested: same.adjudication?.reviewRequested,
      hasQuestionText: typeof same.adjudication?.question === 'string' && same.adjudication.question.includes('澄清'),
      conflictCode: same.conflict?.code,
      oldStatus: oldAfterSame?.status,
      oldValidToAbsent: oldAfterSame?.validTo === undefined,
      oldActionable: oldAfterSame?.actionable,
      reviewQueueCount: reviewAfterSame.length,
      auditDecisionCode: sameAudit?.[0]?.decisionCode,
    };

    return {
      seed: seedObservations,
      toolUpdate: toolObservations,
      inference: inferenceObservations,
      samePriority: sameObservations,
    };
  } finally {
    await mounted.dispose();
    cleanupDir(home);
  }
}
