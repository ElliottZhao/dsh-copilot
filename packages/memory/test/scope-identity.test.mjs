import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  cleanupHome, makeFakeCredentials, makeFakeSkills, makeFakeTools, makeTempHome, memoryPlugin, mountMemory, withEnv, hostCaller } from '../test-support/harness.mjs';

function git(cwd, args) {
  execFileSync('git', ['-C', cwd, ...args], {
    stdio: 'ignore',
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '',
      GIT_AUTHOR_NAME: 'Memory Test',
      GIT_AUTHOR_EMAIL: 'memory-test@example.invalid',
      GIT_COMMITTER_NAME: 'Memory Test',
      GIT_COMMITTER_EMAIL: 'memory-test@example.invalid',
    },
  });
}

function initGitRepo(path) {
  mkdirSync(path, { recursive: true });
  git(path, ['init', '-q']);
  writeFileSync(join(path, 'README.md'), 'fixture\n');
  git(path, ['add', 'README.md']);
  git(path, ['commit', '-qm', 'init']);
}

test('project identity is canonical across git worktrees, cwd and sessions', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const repoA = join(home, 'repo-a');
    const worktreeA = join(home, 'repo-a-worktree');
    const repoB = join(home, 'repo-b');
    initGitRepo(repoA);
    git(repoA, ['worktree', 'add', '-q', '--detach', worktreeA]);
    initGitRepo(repoB);
    const subdir = join(repoA, 'packages', 'sub');
    mkdirSync(subdir, { recursive: true });

    const projectA = memoryPlugin.resolveProjectId(repoA);
    assert.ok(projectA && projectA.startsWith('git-'));
    assert.equal(memoryPlugin.resolveProjectId(worktreeA), projectA, 'worktree must share the main checkout project id');
    assert.equal(memoryPlugin.resolveProjectId(subdir), projectA, 'subdirectory cwd must resolve to the same project id');
    assert.notEqual(memoryPlugin.resolveProjectId(repoB), projectA, 'different repositories must have different project ids');

    const mounted = await mountMemory({ tools: makeFakeTools(), skills: makeFakeSkills(), credentials: makeFakeCredentials() });
    const service = mounted.service;
    const callerA = hostCaller({ userId: 'owner', sessionId: 's1', projectId: projectA, cwd: repoA });
    const created = await service.rememberCandidate({ kind: 'fact', content: '项目包管理器是 pnpm。', scope: 'project' }, callerA);
    assert.equal(created.accepted, true);
    assert.equal(created.record.scope.type, 'project');
    assert.equal(created.record.scope.id, projectA);
    assert.equal(created.record.evidence.scope.type, 'project');
    assert.equal(created.record.evidence.scope.id, projectA);

    for (const [sessionId, cwd] of [['s2', worktreeA], ['s3', subdir]]) {
      const caller = hostCaller({ userId: 'owner', sessionId, projectId: memoryPlugin.resolveProjectId(cwd), cwd });
      const found = await service.search({ query: 'pnpm', scope: 'project' }, caller);
      assert.equal(found.items.length, 1);
      assert.equal(found.items[0].id, created.record.id);
      const got = await service.get(created.record.id, caller, { scope: 'project' });
      assert.equal(got.id, created.record.id);
    }

    const callerB = hostCaller({ userId: 'owner', sessionId: 's4', projectId: memoryPlugin.resolveProjectId(repoB), cwd: repoB });
    assert.equal((await service.search({ query: 'pnpm', scope: 'project' }, callerB)).items.length, 0);
    assert.equal(await service.get(created.record.id, callerB, { scope: 'project' }), undefined);
    await mounted.dispose();
  } finally {
    restore();
    cleanupHome(home);
  }
});

test('MemoryService requires explicit host-resolved scope and rejects invalid or missing scope/kind without leaking content', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const mounted = await mountMemory({ tools: makeFakeTools(), skills: makeFakeSkills(), credentials: makeFakeCredentials() });
    const service = mounted.service;
    const caller = hostCaller({ userId: 'owner', sessionId: 's1', projectId: 'git-demo', taskId: 's1:turn:1', cwd: '/tmp/demo' });
    const secret = 'sk-abcdefghijklmnopqrstuvwxyz';

    const missing = await service.rememberCandidate({ kind: 'fact', content: '普通内容' }, caller);
    assert.equal(missing.accepted, false);
    assert.equal(missing.code, 'MEMORY_SCOPE_INVALID');
    assert.equal(missing.record, undefined);

    await assert.rejects(() => service.search({ query: '普通' }, caller), (error) => error.code === 'MEMORY_SCOPE_INVALID' && !error.message.includes('普通'));
    await assert.rejects(() => service.get('mem_x', caller, {}), (error) => error.code === 'MEMORY_SCOPE_INVALID');
    await assert.rejects(() => service.listForReview({}, caller), (error) => error.code === 'MEMORY_SCOPE_INVALID');
    const missingConfirm = await service.confirm('mem_x', 'x', caller);
    assert.equal(missingConfirm.ok, false);
    assert.equal(missingConfirm.code, 'MEMORY_SCOPE_INVALID');

    const invalidType = await service.rememberCandidate({ kind: 'fact', content: '普通内容', scope: 'world' }, caller);
    assert.equal(invalidType.accepted, false);
    assert.equal(invalidType.code, 'MEMORY_SCOPE_INVALID');
    const forgedId = await service.rememberCandidate({ kind: 'fact', content: '普通内容', scope: { type: 'project', id: 'git-other' } }, caller);
    assert.equal(forgedId.accepted, false);
    assert.equal(forgedId.code, 'MEMORY_SCOPE_INVALID');
    const unavailable = await service.rememberCandidate({ kind: 'fact', content: '普通内容', scope: 'project' }, hostCaller({ userId: 'owner', sessionId: 's1' }));
    assert.equal(unavailable.accepted, false);
    assert.equal(unavailable.code, 'MEMORY_SCOPE_UNAVAILABLE');

    const invalidKindSecret = await service.rememberCandidate({ kind: 'secret', content: secret, scope: 'user' }, caller);
    assert.equal(invalidKindSecret.accepted, false);
    assert.equal(invalidKindSecret.code, 'MEMORY_INVALID_INPUT');
    assert.equal(JSON.stringify(invalidKindSecret).includes(secret), false);
    const missingKind = await service.rememberCandidate({ content: secret, scope: 'user' }, caller);
    assert.equal(missingKind.accepted, false);
    assert.equal(missingKind.code, 'MEMORY_INVALID_INPUT');
    assert.equal(JSON.stringify(missingKind).includes(secret), false);
    await mounted.dispose();
  } finally {
    restore();
    cleanupHome(home);
  }
});

test('user, project, task and session scopes are strictly isolated across write, search, get, review and confirm', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const mounted = await mountMemory({ tools: makeFakeTools(), skills: makeFakeSkills(), credentials: makeFakeCredentials() });
    const service = mounted.service;
    const base = hostCaller({ userId: 'owner', sessionId: 's1', projectId: 'git-p1', taskId: 's1:turn:1' });
    const otherSession = hostCaller({ userId: 'owner', sessionId: 's2', projectId: 'git-p1', taskId: 's2:turn:1' });
    const otherProject = hostCaller({ userId: 'owner', sessionId: 's3', projectId: 'git-p2', taskId: 's3:turn:1' });
    const otherTask = hostCaller({ userId: 'owner', sessionId: 's1', projectId: 'git-p1', taskId: 's1:turn:2' });
    const otherUser = hostCaller({ userId: 'someone-else', sessionId: 's-other' });

    const records = {};
    records.user = await service.rememberCandidate({ kind: 'preference', content: 'user marker alpha', scope: 'user' }, base);
    records.project = await service.rememberCandidate({ kind: 'fact', content: 'project marker beta', scope: 'project' }, base);
    records.task = await service.rememberCandidate({ kind: 'fact', content: 'task marker gamma', scope: 'task' }, base);
    records.session = await service.rememberCandidate({ kind: 'fact', content: 'session marker delta', scope: 'session' }, base);
    for (const result of Object.values(records)) {
      assert.equal(result.accepted, true);
      assert.equal(result.record.status, 'candidate');
    }

    const baseAll = await service.search({ query: 'marker', scope: ['user', 'project', 'task', 'session'] }, base);
    assert.deepEqual(baseAll.items.map((item) => item.id).sort(), Object.values(records).map((r) => r.record.id).sort());

    const sessionView = await service.search({ query: 'marker', scope: ['user', 'project', 'task', 'session'] }, otherSession);
    assert.deepEqual(sessionView.items.map((item) => item.id).sort(), [records.user.record.id, records.project.record.id].sort());
    const taskView = await service.search({ query: 'marker', scope: ['user', 'project', 'task', 'session'] }, otherTask);
    assert.deepEqual(taskView.items.map((item) => item.id).sort(), [records.user.record.id, records.project.record.id, records.session.record.id].sort());
    const projectView = await service.search({ query: 'marker', scope: ['user', 'project', 'task', 'session'] }, otherProject);
    assert.deepEqual(projectView.items.map((item) => item.id), [records.user.record.id]);
    const strangerView = await service.search({ query: 'marker', scope: ['user', 'project', 'task', 'session'] }, otherUser);
    assert.equal(strangerView.items.length, 0);

    // Narrowing to a visible scope never widens access; get also requires matching visibility.
    assert.equal((await service.search({ query: 'marker', scope: 'task' }, otherTask)).items.length, 0);
    assert.equal(await service.get(records.task.record.id, otherTask, { scope: 'task' }), undefined);
    assert.equal(await service.get(records.task.record.id, otherSession, { scope: 'task' }), undefined);
    assert.equal(await service.get(records.project.record.id, otherProject, { scope: 'project' }), undefined);
    assert.equal(await service.get(records.user.record.id, otherUser, { scope: 'user' }), undefined);
    assert.equal((await service.get(records.task.record.id, base, { scope: 'task' })).id, records.task.record.id);

    // Review is scoped by both caller and requested scope.
    const taskReview = await service.listForReview({ scope: 'task', limit: 20 }, base);
    assert.deepEqual(taskReview.map((record) => record.id), [records.task.record.id]);
    assert.equal((await service.listForReview({ scope: 'task', limit: 20 }, otherTask)).length, 0);
    assert.equal((await service.listForReview({ scope: 'project', limit: 20 }, otherProject)).length, 0);
    assert.deepEqual((await service.listForReview({ scope: 'user', limit: 20 }, base)).map((record) => record.id), [records.user.record.id]);

    // Confirm is scoped too: foreign or mismatched scope cannot reveal or activate the record.
    const foreignConfirm = await service.confirm(records.task.record.id, 'nope', otherTask, 'task');
    assert.equal(foreignConfirm.ok, false);
    assert.equal(foreignConfirm.code, 'MEMORY_NOT_FOUND');
    const mismatchedConfirm = await service.confirm(records.task.record.id, 'nope', base, 'session');
    assert.equal(mismatchedConfirm.ok, false);
    assert.equal(mismatchedConfirm.code, 'MEMORY_NOT_FOUND');
    assert.equal((await service.get(records.task.record.id, base, { scope: 'task' })).status, 'candidate');
    const ownConfirm = await service.confirm(records.task.record.id, 'confirmed by owner', base, 'task');
    assert.equal(ownConfirm.ok, true);
    assert.equal(ownConfirm.record.status, 'active');
    assert.equal(ownConfirm.record.scope.label, 'task:s1:turn:1');
    await mounted.dispose();
  } finally {
    restore();
    cleanupHome(home);
  }
});

function sessionEvent(seq, type, data, time = 1_700_000_000_000 + seq) {
  return { seq, time, type, data };
}

test('host working directory and live task lineage resolve identity; model-supplied cwd/scope cannot override it', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const repoA = join(home, 'repo-a');
    const worktreeA = join(home, 'repo-a-worktree');
    const repoB = join(home, 'repo-b');
    initGitRepo(repoA);
    git(repoA, ['worktree', 'add', '-q', '--detach', worktreeA]);
    initGitRepo(repoB);

    const tools = makeFakeTools();
    const workingDirectory = {
      get(session) {
        if (session.id === 's-wt') return worktreeA;
        if (session.id === 's-main') return repoA;
        if (session.id === 's-moved') return repoB;
        if (session.id === 's-other-b') return repoB;
        return session.header?.cwd;
      },
    };
    const mounted = await mountMemory({
      tools, skills: makeFakeSkills(), credentials: makeFakeCredentials(),
      extraServices: { workingDirectory },
    });
    const { ctx, service } = mounted;
    const remember = tools.get('memory_remember');
    const search = tools.get('memory_search');
    const get = tools.get('memory_get');
    const mainExec = { signal: new AbortController().signal, agent: { id: 's-main', session: { id: 's-main', header: { cwd: repoB } } } };
    const wtExec = { signal: new AbortController().signal, agent: { id: 's-wt', session: { id: 's-wt', header: { cwd: repoA } } } };
    const movedExec = { signal: new AbortController().signal, agent: { id: 's-moved', session: { id: 's-moved', header: { cwd: repoA } } } };

    // The host workingDirectory service wins over the original header.cwd: s-moved resolves repoB.
    const stored = await remember.execute({ kind: 'fact', content: 'host resolved project fact beta', scope: 'project' }, movedExec);
    assert.equal(stored.accepted, true);
    assert.equal(stored.scope, 'project:' + memoryPlugin.resolveProjectId(repoB));

    // A worktree session sees the main-checkout project memory, even though its header.cwd differs.
    const mainStored = await remember.execute({ kind: 'fact', content: 'main checkout project fact alpha', scope: 'project' }, mainExec);
    assert.equal(mainStored.scope, 'project:' + memoryPlugin.resolveProjectId(repoA));
    const wtFound = await search.execute({ query: 'alpha', scope: 'project' }, wtExec);
    assert.equal(wtFound.cards.length, 1);
    assert.equal(wtFound.cards[0].id, mainStored.id);
    const movedSearch = await search.execute({ query: 'alpha', scope: 'project' }, movedExec);
    assert.equal(movedSearch.cards.length, 0, 'changing the host working directory changes the project context');

    // Model-supplied identity fields are rejected and never widen or override host-resolved scope.
    for (const args of [
      { kind: 'fact', content: 'forged cwd write', scope: 'project', cwd: repoA },
      { kind: 'fact', content: 'forged scope id write', scope: 'user:someone-else' },
      { kind: 'fact', content: 'forged scope object write', scope: { type: 'project', id: 'git-forged' } },
      { kind: 'fact', content: 'forged project id write', scope: 'project', projectId: 'git-forged' },
      { kind: 'fact', content: 'forged session write', scope: 'project', sessionId: 'forged-session' },
    ]) {
      await assert.rejects(() => remember.execute(args, mainExec), (error) => error.code === 'MEMORY_SCOPE_INVALID');
    }
    await assert.rejects(() => search.execute({ query: 'alpha', scope: 'project', cwd: repoA }, movedExec), (error) => error.code === 'MEMORY_SCOPE_INVALID');
    await assert.rejects(() => search.execute({ query: 'alpha', scope: 'user:someone-else' }, mainExec), (error) => error.code === 'MEMORY_SCOPE_INVALID');
    await assert.rejects(() => get.execute({ id: mainStored.id, scope: 'project', scopeId: 'git-forged' }, mainExec), (error) => error.code === 'MEMORY_SCOPE_INVALID');
    assert.equal((await search.execute({ query: 'forged' }, mainExec)).cards.length, 0);

    // A requested scope that is not present in host context fails with a stable unavailable code.
    const noProjectExec = { signal: new AbortController().signal, agent: { id: 's-no-project', session: { id: 's-no-project', header: { cwd: join(home, 'not-a-repo') } } } };
    await assert.rejects(() => remember.execute({ kind: 'fact', content: 'no project context', scope: 'project' }, noProjectExec), (error) => error.code === 'MEMORY_SCOPE_UNAVAILABLE');
    await assert.rejects(() => remember.execute({ kind: 'fact', content: 'no task context', scope: 'task' }, noProjectExec), (error) => error.code === 'MEMORY_SCOPE_UNAVAILABLE');

    // Live task lineage: a direct turn creates a task; local subagents in its activation tree share it.
    const parentSession = { id: 'parent', header: { cwd: repoA } };
    const parentExec = { signal: new AbortController().signal, agent: { id: 'parent', session: parentSession } };
    ctx.emit('session/event', parentSession, sessionEvent(0, 'turn/start', { turn: 1 }));
    const taskRecord = await remember.execute({ kind: 'fact', content: 'task lineage marker one', scope: 'task' }, parentExec);
    assert.equal(taskRecord.accepted, true);
    assert.equal(taskRecord.scope, 'task:parent:turn:1');

    ctx.emit('subagent/start', { runId: 'run-1', provider: 'spawn', parentSessionId: 'parent', id: 'child-1', local: true });
    const child1Exec = { signal: new AbortController().signal, agent: { id: 'child-1', session: { id: 'child-1', header: { cwd: repoA, origin: 'subagent', parentSession: 'parent', delegationDepth: 1 } } } };
    const child1Search = await search.execute({ query: 'lineage marker', scope: 'task' }, child1Exec);
    assert.equal(child1Search.cards.length, 1);
    assert.equal(child1Search.cards[0].id, taskRecord.id);
    const childWrite = await remember.execute({ kind: 'fact', content: 'child task lineage marker two', scope: 'task' }, child1Exec);
    assert.equal(childWrite.scope, 'task:parent:turn:1');

    // Nested and sibling local subagents share the same task; an external run does not inherit it.
    ctx.emit('subagent/start', { runId: 'run-2', provider: 'spawn', parentSessionId: 'parent', id: 'child-2', local: true });
    ctx.emit('subagent/start', { runId: 'run-3', provider: 'spawn', parentSessionId: 'child-1', id: 'grandchild', local: true });
    ctx.emit('subagent/start', { runId: 'run-ext', provider: 'acp', parentSessionId: 'parent', id: 'external-1', local: false });
    const child2Exec = { signal: new AbortController().signal, agent: { id: 'child-2', session: { id: 'child-2', header: { cwd: repoA, origin: 'subagent', parentSession: 'parent', delegationDepth: 1 } } } };
    const grandchildExec = { signal: new AbortController().signal, agent: { id: 'grandchild', session: { id: 'grandchild', header: { cwd: repoA, origin: 'subagent', parentSession: 'child-1', delegationDepth: 2 } } } };
    const externalExec = { signal: new AbortController().signal, agent: { id: 'external-1', session: { id: 'external-1', header: { cwd: repoA, origin: 'subagent', parentSession: 'parent', delegationDepth: 1 } } } };
    assert.equal((await search.execute({ query: 'lineage marker', scope: 'task' }, child2Exec)).cards.length, 2);
    assert.equal((await search.execute({ query: 'lineage marker', scope: 'task' }, grandchildExec)).cards.length, 2);
    await assert.rejects(() => search.execute({ query: 'lineage marker', scope: 'task' }, externalExec), (error) => error.code === 'MEMORY_SCOPE_UNAVAILABLE');

    // The next direct user turn is a different task and cannot see the previous task's memories.
    ctx.emit('session/event', parentSession, sessionEvent(1, 'turn/end', { turn: 1, reason: { kind: 'aborted' } }));
    ctx.emit('session/event', parentSession, sessionEvent(2, 'turn/start', { turn: 2 }));
    assert.equal((await search.execute({ query: 'lineage marker', scope: 'task' }, parentExec)).cards.length, 0);
    const nextTaskRecord = await remember.execute({ kind: 'fact', content: 'task lineage marker next', scope: 'task' }, parentExec);
    assert.equal(nextTaskRecord.scope, 'task:parent:turn:2');
    const nextSearch = await search.execute({ query: 'lineage marker', scope: 'task' }, parentExec);
    assert.equal(nextSearch.cards.some((card) => card.id === taskRecord.id || card.id === childWrite.id), false);

    // A different main session has its own task namespace.
    const otherSession = { id: 'other', header: { cwd: repoA } };
    ctx.emit('session/event', otherSession, sessionEvent(3, 'turn/start', { turn: 1 }));
    const otherExec = { signal: new AbortController().signal, agent: { id: 'other', session: otherSession } };
    assert.equal((await search.execute({ query: 'lineage marker', scope: 'task' }, otherExec)).cards.length, 0);
    const otherTask = await remember.execute({ kind: 'fact', content: 'other session task marker', scope: 'task' }, otherExec);
    assert.equal(otherTask.scope, 'task:other:turn:1');

    await mounted.dispose();
  } finally {
    restore();
    cleanupHome(home);
  }
});

test('automatic capture stays temporary and never auto-promotes into project or user commitments', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const repo = join(home, 'repo');
    initGitRepo(repo);
    const mounted = await mountMemory({ tools: makeFakeTools(), skills: makeFakeSkills(), credentials: makeFakeCredentials() });
    const { ctx, service } = mounted;
    const session = { id: 'capture-session', header: { cwd: repo } };
    ctx.emit('session/event', session, sessionEvent(0, 'turn/start', { turn: 1 }));
    ctx.emit('session/event', session, sessionEvent(1, 'user/message', {
      id: 'u1', role: 'user', content: [{ type: 'text', text: '记住：以后回答都先给结论，测试优先。' }], source: { kind: 'user' },
    }));
    ctx.emit('session/event', session, sessionEvent(2, 'turn/end', { turn: 1, reason: { kind: 'completed' } }));
    await service.whenIdle();

    const caller = hostCaller({
      userId: 'owner', sessionId: 'capture-session', projectId: memoryPlugin.resolveProjectId(repo),
      taskId: 'capture-session:turn:1', cwd: repo,
    });
    const all = await service.search({ query: '结论', scope: ['user', 'project', 'session', 'task'] }, caller);
    assert.equal(all.items.length, 1);
    const captured = all.items[0];
    assert.equal(captured.scope.type, 'session');
    assert.equal(captured.scope.id, 'capture-session');
    assert.equal(captured.status, 'active', 'the explicit low-risk direct user preference activates only in its temporary session scope');
    assert.equal(captured.actionable, true);
    assert.equal(captured.evidence.scope.type, 'session');
    assert.equal((await service.search({ query: '结论', scope: 'user' }, caller)).items.length, 0);
    assert.equal((await service.search({ query: '结论', scope: 'project' }, caller)).items.length, 0);
    assert.equal((await service.search({ query: '结论', scope: 'task' }, caller)).items.length, 0);

    // Confirming a temporary active/candidate record never copies or promotes it into a wider scope.
    const confirmed = await service.confirm(captured.id, 'confirmed temporary', caller, 'session');
    assert.equal(confirmed.ok, true);
    assert.equal(confirmed.record.status, 'active');
    assert.equal(confirmed.record.scope.type, 'session');
    assert.equal((await service.search({ query: '结论', scope: 'user' }, caller)).items.length, 0);
    assert.equal((await service.search({ query: '结论', scope: 'project' }, caller)).items.length, 0);

    // Even a custom extractor draft that asks for project scope is clamped to a temporary scope.
    await service.ingestTurn({
      runKey: 'clamp-run', sessionId: 'clamp-session', turn: 1, taskId: 'clamp-session:turn:1',
      projectId: memoryPlugin.resolveProjectId(repo), cwd: repo,
      candidates: [{
        kind: 'preference', content: 'clamped preference marker', scopeType: 'project', seq: 1, messageId: 'm1',
        eventTime: 1_700_000_000_000, sourceTrust: 'user_direct',
      }],
    });
    const clampCaller = hostCaller({
      userId: 'owner', sessionId: 'clamp-session', projectId: memoryPlugin.resolveProjectId(repo),
      taskId: 'clamp-session:turn:1', cwd: repo,
    });
    const clamped = await service.listForReview({ scope: 'task' }, clampCaller);
    assert.equal(clamped.length, 1);
    assert.equal(clamped[0].scope.label, 'task:clamp-session:turn:1');
    assert.equal((await service.search({ query: 'clamped', scope: 'project' }, clampCaller)).items.length, 0);
    assert.equal((await service.search({ query: 'clamped', scope: 'user' }, clampCaller)).items.length, 0);
    await mounted.dispose();
  } finally {
    restore();
    cleanupHome(home);
  }
});

test('cross-scope conflicts are explicit, never overwrite, and stay searchable by status and history', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const mounted = await mountMemory({ tools: makeFakeTools(), skills: makeFakeSkills(), credentials: makeFakeCredentials() });
    const service = mounted.service;
    const caller = hostCaller({ userId: 'owner', sessionId: 's1', projectId: 'git-p1', taskId: 's1:turn:1' });
    const otherProjectCaller = hostCaller({ userId: 'owner', sessionId: 's2', projectId: 'git-p2', taskId: 's2:turn:1' });

    const userRule = await service.rememberCandidate({ kind: 'constraint', content: '测试命令：pnpm test', scope: 'user' }, caller);
    assert.equal(userRule.accepted, true);
    const userActive = await service.confirm(userRule.record.id, 'user rule confirmed', caller, 'user');
    assert.equal(userActive.ok, true);
    assert.equal(userActive.record.status, 'active');

    const conflicting = await service.rememberCandidate({ kind: 'constraint', content: '测试命令：npm test', scope: 'project' }, caller);
    assert.equal(conflicting.accepted, true);
    assert.equal(conflicting.code, 'MEMORY_SCOPE_CONFLICT');
    assert.equal(conflicting.record.status, 'disputed');
    assert.equal(conflicting.record.scope.label, 'project:git-p1');
    assert.equal(conflicting.conflict.code, 'MEMORY_SCOPE_CONFLICT');
    assert.deepEqual(conflicting.conflict.conflictingIds, [userRule.record.id]);
    assert.deepEqual(conflicting.conflict.conflictingScopes, ['user:owner']);
    assert.equal(conflicting.conflict.resolution, 'stored_as_disputed');

    // The original record is untouched and the new disputed record is retrievable by status/history.
    const original = await service.get(userRule.record.id, caller, { scope: 'user' });
    assert.equal(original.status, 'active');
    assert.equal(original.content, '测试命令：pnpm test');
    const disputedByStatus = await service.search({ query: 'npm', scope: 'project', statuses: ['disputed'], includeHistory: true }, caller);
    assert.equal(disputedByStatus.items.length, 1);
    assert.equal(disputedByStatus.items[0].id, conflicting.record.id);
    assert.equal(disputedByStatus.items[0].flags.disputed, true);
    const reviewed = await service.listForReview({ scope: 'project', statuses: ['disputed'] }, caller);
    assert.deepEqual(reviewed.map((record) => record.id), [conflicting.record.id]);
    assert.equal(
      (await service.search({ query: 'npm', scope: 'user' }, caller)).items.some((item) => item.id === conflicting.record.id),
      false,
      'the project-scoped disputed record does not leak into the user scope view',
    );

    // Confirming the disputed candidate cannot silently activate it.
    const blocked = await service.confirm(conflicting.record.id, 'try confirm', caller, 'project');
    assert.equal(blocked.ok, false);
    assert.equal(blocked.code, 'MEMORY_SCOPE_CONFLICT');
    assert.equal((await service.get(conflicting.record.id, caller, { scope: 'project', includeHistory: true })).status, 'disputed');

    // Conflicts only consider scopes visible to this caller; another project's active record does not interfere.
    const otherActiveCandidate = await service.rememberCandidate({ kind: 'fact', content: '包管理器：yarn', scope: 'project' }, otherProjectCaller);
    assert.equal((await service.confirm(otherActiveCandidate.record.id, 'confirmed', otherProjectCaller, 'project')).ok, true);
    const unrelatedWrite = await service.rememberCandidate({ kind: 'fact', content: '包管理器：yarn', scope: 'project' }, caller);
    assert.equal(unrelatedWrite.accepted, true);
    assert.equal(unrelatedWrite.code, undefined);
    assert.equal(unrelatedWrite.record.status, 'candidate');
    assert.equal((await service.search({ query: 'yarn', scope: 'project' }, caller)).items.some((item) => item.id === otherActiveCandidate.record.id), false);

    // A candidate that was valid when written is blocked if another scope becomes authoritative before confirm.
    const projectCandidate = await service.rememberCandidate({ kind: 'constraint', content: '格式化工具：prettier', scope: 'project' }, caller);
    assert.equal(projectCandidate.record.status, 'candidate');
    const userCandidate = await service.rememberCandidate({ kind: 'constraint', content: '格式化工具：biome', scope: 'user' }, caller);
    assert.equal((await service.confirm(userCandidate.record.id, 'confirmed', caller, 'user')).ok, true);
    const lateConflict = await service.confirm(projectCandidate.record.id, 'confirm later', caller, 'project');
    assert.equal(lateConflict.ok, false);
    assert.equal(lateConflict.code, 'MEMORY_SCOPE_CONFLICT');
    assert.deepEqual(lateConflict.conflict.conflictingIds, [userCandidate.record.id]);
    const lateRecord = await service.get(projectCandidate.record.id, caller, { scope: 'project', includeHistory: true });
    assert.equal(lateRecord.status, 'disputed');
    assert.equal(lateRecord.revisions.at(-1).toStatus, 'disputed');
    assert.equal(lateRecord.revisions.at(-1).reason, 'cross_scope_conflict_on_confirm');
    await mounted.dispose();
  } finally {
    restore();
    cleanupHome(home);
  }
});

test('memory tools surface cross-scope conflict and status/history search through the public tool contract', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const repo = join(home, 'repo');
    initGitRepo(repo);
    const tools = makeFakeTools();
    const mounted = await mountMemory({ tools, skills: makeFakeSkills(), credentials: makeFakeCredentials() });
    const { service } = mounted;
    const projectId = memoryPlugin.resolveProjectId(repo);
    const caller = hostCaller({ userId: 'owner', sessionId: 'tool-session', projectId, taskId: 'tool-session:turn:1', cwd: repo });
    const rule = await service.rememberCandidate({ kind: 'constraint', content: '测试命令：pnpm test', scope: 'user' }, caller);
    assert.equal((await service.confirm(rule.record.id, 'confirmed', caller, 'user')).ok, true);

    const exec = { signal: new AbortController().signal, agent: { id: 'tool-session', session: { id: 'tool-session', header: { cwd: repo } } } };
    const remember = tools.get('memory_remember');
    const search = tools.get('memory_search');
    const result = await remember.execute({ kind: 'constraint', content: '测试命令：npm test', scope: 'project' }, exec);
    assert.equal(result.accepted, true);
    assert.equal(result.status, 'disputed');
    assert.equal(result.code, 'MEMORY_SCOPE_CONFLICT');
    assert.equal(result.scope, 'project:' + projectId);
    assert.deepEqual(Array.from(result.conflict.conflictingIds), [rule.record.id]);
    assert.deepEqual(Array.from(result.conflict.conflictingScopes), ['user:owner']);
    assert.match(remember.output.render({}, result)[0].text, /conflict/i);
    assert.match(remember.output.render({}, result)[0].text, /not overwritten/i);

    const found = await search.execute({ query: 'npm', scope: 'project', statuses: ['disputed'], includeHistory: true }, exec);
    assert.equal(found.cards.length, 1);
    assert.equal(found.cards[0].id, result.id);
    assert.equal(found.cards[0].status, 'disputed');
    assert.equal(found.cards[0].flags.disputed, true);
    assert.equal((await service.get(rule.record.id, caller, { scope: 'user' })).status, 'active');
    await mounted.dispose();
  } finally {
    restore();
    cleanupHome(home);
  }
});
