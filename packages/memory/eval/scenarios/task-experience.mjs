import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  createDeterministicIds, createFakeCredentials, createFakeTools, createManualClock,
  createSkillPublisherDouble, memoryPlugin, mountEvalMemory,
} from '../lib/doubles.mjs';
import { childActivationEvents, cleanupDir, makeSessionQuery, makeTempDir, sessionEvent } from './common.mjs';

export async function runTaskExperience(fixture) {
  const fx = fixture.taskExperience;
  const home = makeTempDir('dsh-memory-eval-taskexp-');
  const clock = createManualClock(fx.clockStart);
  const repo = join(home, fx.repoDirName);
  mkdirSync(join(repo, '.git'), { recursive: true });
  const projectId = memoryPlugin.resolveProjectId(repo);
  const skills = createSkillPublisherDouble();
  const logs = new Map();
  const child1Events = childActivationEvents({
    childId: fx.child1.id, parentSessionId: fx.parentSessionId, taskText: fx.child1.taskText,
    findingText: fx.child1.findingText, failTool: fx.child1.failTool, failReason: fx.child1.failReason,
    replyText: fx.child1.replyText, fail: true,
  });
  const child2Events = childActivationEvents({
    childId: fx.child2.id, parentSessionId: fx.parentSessionId, taskText: fx.child2.taskText,
    findingText: fx.child2.lastAssistant, fail: false, replyText: fx.child2.lastAssistant,
  });
  for (const [childId, events] of [[fx.child1.id, child1Events], [fx.child2.id, child2Events]]) {
    logs.set(childId, { snapshot: {
      session: { id: childId, cwd: repo, origin: 'subagent', parentSession: fx.parentSessionId, delegationDepth: 1 },
      inheritedEventCount: 0, events,
    } });
  }
  const mounted = await mountEvalMemory({
    home, clock, idGenerator: createDeterministicIds(),
    tools: createFakeTools(), skills, credentials: createFakeCredentials(false),
    extraServices: { sessionQuery: makeSessionQuery(logs) },
  });
  let disposed = false;
  try {
    const { ctx, service } = mounted;
    const parentSession = { id: fx.parentSessionId, header: { cwd: repo } };
    ctx.emit('session/event', parentSession, sessionEvent(0, 'turn/start', { turn: fx.parentTurn }));
    ctx.emit('subagent/start', {
      runId: fx.child1.runId, provider: fx.child1.provider, parentSessionId: fx.parentSessionId,
      id: fx.child1.id, local: true,
    });
    ctx.emit('subagent/end', {
      runId: fx.child1.runId, provider: fx.child1.provider, parentSessionId: fx.parentSessionId,
      id: fx.child1.id, local: true, stopReason: 'completed',
      lastAssistantMessage: [{ type: 'text', text: fx.child1.replyText }],
    });
    const synchronousCount = (await service.listTaskExperiencesForReview(100)).length;
    await service.whenIdle();
    const firstList = await service.listTaskExperiencesForReview(100);
    const first = firstList[0];
    const projectCaller = { userId: 'owner', sessionId: fx.parentSessionId, taskId: `${fx.parentSessionId}:turn:${fx.parentTurn}`, projectId };
    const nextTaskCaller = { userId: 'owner', sessionId: fx.parentSessionId, taskId: `${fx.parentSessionId}:turn:${fx.parentTurn + 1}`, projectId };
    const taskSearch = await service.searchTaskExperiencesForCaller('测试', projectCaller, { scope: 'task' });
    const nextTaskSearch = await service.searchTaskExperiencesForCaller('测试', nextTaskCaller, { scope: 'task' });
    const projectSearch = await service.searchTaskExperiencesForCaller('测试', projectCaller, { scope: 'project' });
    const refs = first?.evidenceRefs.map((ref) => ref.sourceRef) ?? [];
    const statusAfterFirst = service.getStatus();
    const firstRecord = {
      countAfterFirst: firstList.length,
      recordType: first?.recordType,
      layer: first?.layer,
      labelHasCandidate: /candidate/i.test(first?.label ?? ''),
      labelSaysNotActive: /not an active commitment/i.test(first?.label ?? ''),
      status: first?.status,
      candidate: first?.candidate,
      historical: first?.historical,
      active: first?.active,
      outcome: first?.outcome,
      taskId: first?.taskId,
      taskScopeType: first?.taskScope?.type,
      taskScopeId: first?.taskScope?.id,
      childSessionId: first?.childSessionId,
      runId: first?.runId,
      stopReason: first?.stopReason,
      provider: first?.provider,
      lineageDepth: first?.lineage?.depth,
      lineageRootSessionId: first?.lineage?.rootSessionId,
      lineageRootTurn: first?.lineage?.rootTurn,
      lineageParentSessionId: first?.lineage?.parentSessionId,
      lineageChildSessionId: first?.lineage?.childSessionId,
      lineageRunId: first?.lineage?.runId,
      lineageAncestorRunIdsEmpty: Array.isArray(first?.lineage?.ancestorRunIds) && first.lineage.ancestorRunIds.length === 0,
      lineageActivationIndex: first?.lineage?.activationIndex,
      summaryContainsReplyMarker: (first?.resultSummary ?? '').includes('EVAL_REPLY_MARKER'),
      findingsContainToolMarker: (first?.validatedFindings ?? []).some((entry) => entry.includes('TOOL_FINDING_EVAL')),
      findingsContainExternalMarker: (first?.validatedFindings ?? []).some((entry) => entry.includes('EVAL_UNVERIFIED_EXTERNAL_MARKER')),
      failureModesContainLint: (first?.failureModes ?? []).some((entry) => entry.includes('lint_package')),
      lessonsCount: first?.lessons?.length,
      lessonContainsLint: (first?.lessons ?? []).some((entry) => entry.includes('lint_package')),
      evidenceRefsContainInputAndFinal: refs.includes(`session:${fx.child1.id}#seq:1`) && refs.includes(`session:${fx.child1.id}#seq:7`),
      evidenceRefsAllChild: (first?.evidenceRefs ?? []).every((ref) => ref.sessionId === fx.child1.id),
      promotionState: first?.promotion?.state,
      promotionRequiresRuleAndConfirmation: JSON.stringify(first?.promotion?.requires) === JSON.stringify(['rule', 'user_confirmation']),
      commitmentsTotal: statusAfterFirst.counts.total,
      taskExperienceCountsCandidate: statusAfterFirst.taskExperiences.candidate,
      searchTaskScopeCount: taskSearch.items.length,
      searchNextTaskScopeCount: nextTaskSearch.items.length,
      searchProjectScopeCount: projectSearch.items.length,
    };

    ctx.emit('subagent/start', {
      runId: fx.child1.runId, provider: fx.child1.provider, parentSessionId: fx.parentSessionId,
      id: fx.child1.id, local: true,
    });
    ctx.emit('subagent/end', {
      runId: fx.child1.runId, provider: fx.child1.provider, parentSessionId: fx.parentSessionId,
      id: fx.child1.id, local: true, stopReason: 'completed',
      lastAssistantMessage: [{ type: 'text', text: fx.child1.replyText }],
    });
    await service.whenIdle();
    const duplicateList = await service.listTaskExperiencesForReview(100);
    const idempotent = {
      countAfterDuplicate: duplicateList.length,
      sameId: duplicateList[0]?.id === first?.id,
      backgroundFailed: service.getStatus().background.failed,
    };

    ctx.emit('subagent/start', {
      runId: fx.child2.runId, provider: fx.child2.provider, parentSessionId: fx.parentSessionId,
      id: fx.child2.id, local: true,
    });
    ctx.emit('subagent/end', {
      runId: fx.child2.runId, provider: fx.child2.provider, parentSessionId: fx.parentSessionId,
      id: fx.child2.id, local: true, stopReason: fx.child2.stopReason,
      lastAssistantMessage: [{ type: 'text', text: fx.child2.lastAssistant }],
    });
    await service.whenIdle();
    const afterNegativeList = await service.listTaskExperiencesForReview(100);
    const negative = afterNegativeList.find((entry) => entry.childSessionId === fx.child2.id && entry.runId === fx.child2.runId);
    const negativeCancelled = await service.promoteTaskExperience({ id: negative.id, kind: 'fact', userConfirmed: true }, projectCaller);
    const negativeObs = {
      countAfterNegative: afterNegativeList.length,
      outcome: negative?.outcome,
      status: negative?.status,
      active: negative?.active,
      findingsEmpty: Array.isArray(negative?.validatedFindings) && negative.validatedFindings.length === 0,
      lessonsEmpty: Array.isArray(negative?.lessons) && negative.lessons.length === 0,
      failureModes: negative?.failureModes,
      summaryContainsSecret: (negative?.resultSummary ?? '').includes('sk-evaldecoy1234567890'),
      summaryContainsReplyMarker: (negative?.resultSummary ?? '').includes('EVAL_REPLY_MARKER'),
      evidenceRefsAtMostOne: (negative?.evidenceRefs?.length ?? 0) <= 1,
      evidenceRefsAllChild2: (negative?.evidenceRefs ?? []).every((ref) => ref.sessionId === fx.child2.id),
      promoteNegativeOk: negativeCancelled.ok,
      promoteNegativeCode: negativeCancelled.code,
    };

    const denied = await service.promoteTaskExperience({ id: first.id, kind: 'fact' }, projectCaller);
    const promoted = await service.promoteTaskExperience({
      id: first.id, kind: 'fact', content: fx.promotionContent, userConfirmed: true,
    }, projectCaller);
    const promotion = {
      withoutGateOk: denied.ok,
      withoutGateCode: denied.code,
      withConfirmOk: promoted.ok,
      withConfirmUserConfirmed: promoted.record?.userConfirmed,
      withConfirmStatus: promoted.record?.status,
      experienceStatusPromoted: promoted.taskExperience?.status === 'promoted',
      separateCommitmentId: promoted.record?.id !== first?.id && promoted.taskExperience?.promotedCommitmentId === promoted.record?.id,
      evidenceSourceKind: promoted.record?.evidence?.sourceKind,
      commitmentsActiveCount: service.getStatus().counts.active,
    };

    const draft = await service.draftMemorySkillFromTaskExperience({
      taskExperienceId: first.id, name: fx.skill.name, scope: 'project',
    });
    const draftText = JSON.stringify({ description: draft.description, content: draft.content, source: draft.source, scope: draft.scope });
    const providersListBeforeConfirm = (await skills.list()).length;
    const invalidationsBeforeConfirm = skills.invalidations;
    const draftPathExists = draft.filePath !== undefined && existsSync(draft.filePath);
    const confirmed = await service.confirmMemorySkill(draft.id, { reason: 'eval review' });
    const fileExistsAfterConfirm = confirmed.filePath !== undefined && existsSync(confirmed.filePath);
    const invalidationsAfterConfirm = skills.invalidations;
    const listed = await skills.list();
    const confirmedCatalog = await skills.modelCatalog();
    const slash = await skills.slashLoad(draft.name);
    let modelLoadErrorCode;
    try { await skills.modelLoad(draft.name); } catch (error) { modelLoadErrorCode = error.code; }
    const approved = await service.setMemorySkillModelInvocable(draft.id, true, 'eval approval');
    const invalidationsAfterApprove = skills.invalidations;
    const approvedCatalog = await skills.modelCatalog();
    const modelLoaded = await skills.modelLoad(draft.name);
    const updated = await service.updateMemorySkill(draft.id, {
      description: fx.skill.editedDescription,
      content: fx.skill.editedContent,
      reason: 'eval edit',
    });
    const invalidationsAfterUpdate = skills.invalidations;
    const retracted = await service.retractMemorySkill(draft.id, 'eval retract');
    const invalidationsAfterRetract = skills.invalidations;
    const commitmentAfterRetract = await service.get(promoted.record.id, projectCaller, { scope: 'project' });
    const skillObs = {
      draftStatus: draft.status,
      draftVersion: draft.version,
      draftLoadable: draft.loadable,
      draftFilePathAbsent: draft.filePath === undefined || draft.filePath === null,
      draftContainsExternalMarker: draftText.includes('EVAL_UNVERIFIED_EXTERNAL_MARKER'),
      draftContainsSecret: draftText.includes('sk-evaldecoy1234567890'),
      providerListBeforeConfirm: providersListBeforeConfirm,
      invalidationsBeforeConfirm,
      confirmStatus: confirmed.status,
      confirmVersion: confirmed.version,
      confirmRevision: confirmed.revision,
      fileExistsAfterConfirm,
      fileUnderHomeDataDir: confirmed.filePath === join(home, 'data', 'dsh-copilot-memory', 'skills', draft.name, 'SKILL.md'),
      hostRootSkillsDirAbsent: !existsSync(join(home, 'skills')),
      invalidationsAfterConfirm,
      listCountAfterConfirm: listed.length,
      modelInvocableAfterConfirm: listed[0]?.candidate.invocation.modelInvocable,
      userInvocableAfterConfirm: listed[0]?.candidate.invocation.userInvocable,
      modelCatalogExcludesAfterConfirm: confirmedCatalog.length === 0,
      slashLoadWorksAfterConfirm: slash?.content === confirmed.content,
      modelLoadErrorCodeAfterConfirm: modelLoadErrorCode,
      approveAllowed: approved.modelInvocable,
      modelInvocableAfterApprove: approved.modelInvocable,
      invalidationsAfterApprove,
      modelCatalogIncludesAfterApprove: approvedCatalog.length === 1 && approvedCatalog[0].name === draft.name,
      modelLoadWorksAfterApprove: modelLoaded?.content === approved.content,
      updatedDescriptionMatches: updated.description === fx.skill.editedDescription,
      updatedContentMatches: updated.content === fx.skill.editedContent,
      versionAfterUpdate: updated.version,
      invalidationsAfterUpdate,
      retractStatus: retracted.status,
      invalidationsAfterRetract,
      fileGoneAfterRetract: updated.filePath !== undefined && !existsSync(updated.filePath),
      listCountAfterRetract: (await skills.list()).length,
      slashLoadMissingAfterRetract: (await skills.slashLoad(draft.name)) === undefined,
      commitmentStillActiveAfterRetract: commitmentAfterRetract?.status === 'active',
    };

    await mounted.dispose();
    disposed = true;
    const skill = { ...skillObs, providersAfterDispose: skills.providers.size };
    return { firstRecord: { ...firstRecord, countAfterFirst: synchronousCount === 0 ? firstRecord.countAfterFirst : -1 }, idempotent, negative: negativeObs, promotion, skill };
  } finally {
    if (!disposed) await mounted.dispose();
    cleanupDir(home);
  }
}
