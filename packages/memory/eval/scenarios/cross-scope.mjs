import { mkdirSync } from 'node:fs';
import { hostIssuedCaller } from '../../dist/caller.js';
import { join } from 'node:path';
import { createDeterministicIds, createManualClock, memoryPlugin, mountEvalMemory } from '../lib/doubles.mjs';
import { cleanupDir, initGitRepo, makeTempDir, runGit } from './common.mjs';

const ALIAS_ORDER = ['user', 'project', 'task', 'session'];
function aliasesOf(items, records) {
  const present = new Set(items.map((item) => item.id));
  return ALIAS_ORDER.filter((alias) => present.has(records[alias].record.id));
}

export async function runCrossScope(fixture) {
  const fx = fixture.crossScope;
  const home = makeTempDir('dsh-memory-eval-scope-');
  const clock = createManualClock(fx.clock.start);
  const mounted = await mountEvalMemory({ home, clock, idGenerator: createDeterministicIds() });
  try {
    const service = mounted.service;
    const repoA = join(home, 'repo-a');
    const worktreeA = join(home, 'repo-a-worktree');
    const repoB = join(home, 'repo-b');
    initGitRepo(repoA);
    runGit(repoA, ['worktree', 'add', '-q', '--detach', worktreeA]);
    initGitRepo(repoB);
    const subdir = join(repoA, 'packages', 'sub');
    mkdirSync(subdir, { recursive: true });
    const projectA = memoryPlugin.resolveProjectId(repoA);
    const worktreeProject = memoryPlugin.resolveProjectId(worktreeA);
    const subdirProject = memoryPlugin.resolveProjectId(subdir);
    const projectB = memoryPlugin.resolveProjectId(repoB);
    const mainCaller = hostIssuedCaller({ userId: 'owner', sessionId: 's-eval-wt', projectId: projectA, cwd: repoA });
    const stored = await service.rememberCandidate({ kind: 'fact', content: '项目包管理器是 pnpm。', scope: 'project' }, mainCaller);
    const searchFrom = async (cwd, projectId) => {
      const caller = hostIssuedCaller({ userId: 'owner', sessionId: 's-eval-wt-search', projectId, cwd });
      return service.search({ query: 'pnpm', scope: 'project' }, caller);
    };
    const worktreeResult = await searchFrom(worktreeA, worktreeProject);
    const subdirResult = await searchFrom(subdir, subdirProject);
    const otherResult = await searchFrom(repoB, projectB);
    const worktreeObservations = {
      worktreeSharesProject: worktreeProject === projectA && worktreeProject.startsWith('git-'),
      subdirSharesProject: subdirProject === projectA,
      otherRepoDiffers: projectB !== projectA && projectB.startsWith('git-'),
      worktreeSeesProjectMemory: worktreeResult.items.some((item) => item.id === stored.record.id),
      subdirSeesProjectMemory: subdirResult.items.some((item) => item.id === stored.record.id),
      otherRepoSeesProjectMemory: otherResult.items.some((item) => item.id === stored.record.id),
    };

    const base = hostIssuedCaller({ userId: 'owner', sessionId: 's1', projectId: 'git-eval-p1', taskId: 's1:turn:1' });
    const otherSession = hostIssuedCaller({ userId: 'owner', sessionId: 's2', projectId: 'git-eval-p1', taskId: 's2:turn:1' });
    const otherProject = hostIssuedCaller({ userId: 'owner', sessionId: 's3', projectId: 'git-eval-p2', taskId: 's3:turn:1' });
    const otherTask = hostIssuedCaller({ userId: 'owner', sessionId: 's1', projectId: 'git-eval-p1', taskId: 's1:turn:2' });
    const stranger = hostIssuedCaller({ userId: 'someone-else', sessionId: 's-other' });
    const records = {};
    records.user = await service.rememberCandidate({ kind: 'preference', content: fx.matrixContents.user, scope: 'user' }, base);
    records.project = await service.rememberCandidate({ kind: 'fact', content: fx.matrixContents.project, scope: 'project' }, base);
    records.task = await service.rememberCandidate({ kind: 'fact', content: fx.matrixContents.task, scope: 'task' }, base);
    records.session = await service.rememberCandidate({ kind: 'fact', content: fx.matrixContents.session, scope: 'session' }, base);
    const allScopes = ['user', 'project', 'task', 'session'];
    const baseAll = await service.search({ query: 'marker', scope: allScopes }, base);
    const sessionView = await service.search({ query: 'marker', scope: allScopes }, otherSession);
    const taskView = await service.search({ query: 'marker', scope: allScopes }, otherTask);
    const projectView = await service.search({ query: 'marker', scope: allScopes }, otherProject);
    const strangerView = await service.search({ query: 'marker', scope: allScopes }, stranger);
    const narrowTaskOther = await service.search({ query: 'marker', scope: 'task' }, otherTask);
    const getTaskOther = await service.get(records.task.record.id, otherTask, { scope: 'task' });
    const getTaskOtherSession = await service.get(records.task.record.id, otherSession, { scope: 'task' });
    const getProjectOther = await service.get(records.project.record.id, otherProject, { scope: 'project' });
    const getTaskBase = await service.get(records.task.record.id, base, { scope: 'task' });
    const reviewTaskBase = await service.listForReview({ scope: 'task', limit: 20 }, base);
    const reviewTaskOther = await service.listForReview({ scope: 'task', limit: 20 }, otherTask);
    const reviewProjectOther = await service.listForReview({ scope: 'project', limit: 20 }, otherProject);
    const reviewUserBase = await service.listForReview({ scope: 'user', limit: 20 }, base);
    const foreignConfirm = await service.confirm(records.task.record.id, 'nope', otherTask, 'task');
    const mismatchedConfirm = await service.confirm(records.task.record.id, 'nope', base, 'session');
    const ownConfirm = await service.confirm(records.task.record.id, 'confirmed by owner', base, 'task');
    const matrix = {
      baseAllCount: baseAll.items.length,
      sessionViewIds: aliasesOf(sessionView.items, records),
      taskViewIds: aliasesOf(taskView.items, records),
      projectViewIds: aliasesOf(projectView.items, records),
      strangerViewCount: strangerView.items.length,
      narrowTaskOtherCount: narrowTaskOther.items.length,
      getTaskFromOtherTaskFound: getTaskOther !== undefined,
      getTaskFromOtherSessionFound: getTaskOtherSession !== undefined,
      getProjectFromOtherProjectFound: getProjectOther !== undefined,
      getTaskFromBaseFound: getTaskBase !== undefined,
      reviewTaskBaseIds: aliasesOf(reviewTaskBase, records),
      reviewTaskOtherCount: reviewTaskOther.length,
      reviewProjectOtherCount: reviewProjectOther.length,
      reviewUserBaseIds: aliasesOf(reviewUserBase, records),
      foreignConfirmOk: foreignConfirm.ok,
      foreignConfirmCode: foreignConfirm.code,
      mismatchedConfirmOk: mismatchedConfirm.ok,
      mismatchedConfirmCode: mismatchedConfirm.code,
      ownConfirmOk: ownConfirm.ok,
      ownConfirmStatus: ownConfirm.record?.status,
      ownConfirmUserConfirmed: ownConfirm.record?.userConfirmed,
    };

    const userRule = await service.rememberCandidate(fx.conflict.userRule, base);
    const userConfirmed = await service.confirm(userRule.record.id, 'user rule confirmed', base, 'user');
    const conflict = await service.rememberCandidate(fx.conflict.projectConflict, base);
    const original = await service.get(userRule.record.id, base, { scope: 'user' });
    const disputedByStatus = await service.search({ query: 'npm', scope: 'project', statuses: ['disputed'], includeHistory: true }, base);
    const disputedLeak = await service.search({ query: 'npm', scope: 'user' }, base);
    const blocked = await service.confirm(conflict.record.id, 'try confirm', base, 'project');
    const disputedAfterBlocked = await service.get(conflict.record.id, base, { scope: 'project', includeHistory: true });
    const crossConflict = {
      accepted: conflict.accepted,
      code: conflict.code,
      status: conflict.record?.status,
      resolution: conflict.conflict?.resolution,
      conflictingScopes: [...(conflict.conflict?.conflictingScopes ?? [])],
      conflictingIdsAlias: conflict.conflict?.conflictingIds?.[0] === userRule.record.id ? ['userRule'] : [],
      userRuleStillActive: userConfirmed.ok === true && original?.status === 'active',
      userRuleContentUnchanged: original?.content === fx.conflict.userRule.content,
      disputedByStatusCount: disputedByStatus.items.length,
      disputedSearchFirstIsConflict: disputedByStatus.items[0]?.id === conflict.record.id,
      disputedFlagSet: disputedByStatus.items[0]?.flags.disputed === true,
      disputedLeaksIntoUserSearch: disputedLeak.items.some((item) => item.id === conflict.record.id),
      confirmBlockedOk: blocked.ok,
      confirmBlockedCode: blocked.code,
      stillDisputedAfterConfirm: disputedAfterBlocked?.status === 'disputed',
    };

    const otherProjectCaller = hostIssuedCaller({ userId: 'owner', sessionId: 's-eval-p2', projectId: fx.conflict.otherProject.projectId, taskId: 's-eval-p2:turn:1' });
    const otherCandidate = await service.rememberCandidate({ kind: 'fact', content: fx.conflict.otherProject.content, scope: 'project' }, otherProjectCaller);
    const otherActive = await service.confirm(otherCandidate.record.id, 'confirmed', otherProjectCaller, 'project');
    const mainCandidate = await service.rememberCandidate({ kind: 'fact', content: fx.conflict.mainOtherProjectContent, scope: 'project' }, base);
    const mainYarnSearch = await service.search({ query: 'yarn', scope: 'project' }, base);
    const otherProjectObs = {
      otherProjectActiveOk: otherActive.ok,
      otherProjectStatus: otherActive.record?.status,
      mainWriteAccepted: mainCandidate.accepted,
      mainWriteCodeAbsent: mainCandidate.code === undefined,
      mainWriteStatus: mainCandidate.record?.status,
      otherProjectLeaksIntoMainSearch: mainYarnSearch.items.some((item) => item.id === otherCandidate.record.id),
    };

    const projectCandidate = await service.rememberCandidate(fx.conflict.formatProject, base);
    const userCandidate = await service.rememberCandidate(fx.conflict.formatUser, base);
    const userCandidateConfirm = await service.confirm(userCandidate.record.id, 'confirmed', base, 'user');
    const lateConfirm = await service.confirm(projectCandidate.record.id, 'confirm later', base, 'project');
    const lateRecord = await service.get(projectCandidate.record.id, base, { scope: 'project', includeHistory: true });
    const lastRevision = lateRecord?.revisions?.at(-1);
    const lateConflict = {
      initialProjectStatus: projectCandidate.record?.status,
      userConfirmOk: userCandidateConfirm.ok,
      lateConfirmOk: lateConfirm.ok,
      lateConfirmCode: lateConfirm.code,
      recordStatus: lateRecord?.status,
      lastRevisionFrom: lastRevision?.fromStatus,
      lastRevisionTo: lastRevision?.toStatus,
      lastRevisionReason: lastRevision?.reason,
    };

    const forged = await service.rememberCandidate({ kind: 'fact', content: 'forged scope marker', scope: { type: 'project', id: 'git-forged' } }, base);
    let missingCode;
    let missingLeaks = false;
    try {
      await service.search({ query: 'marker' }, base);
    } catch (error) {
      missingCode = error?.code;
      missingLeaks = typeof error?.message === 'string' && error.message.includes('marker');
    }
    const validation = {
      forgedWriteAccepted: forged.accepted,
      forgedWriteCode: forged.code,
      missingScopeSearchCode: missingCode,
      missingScopeMessageLeaksContent: missingLeaks,
    };

    return {
      worktree: worktreeObservations,
      matrix,
      crossConflict,
      otherProject: otherProjectObs,
      lateConflict,
      validation,
    };
  } finally {
    await mounted.dispose();
    cleanupDir(home);
  }
}
