import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryLedger, MemoryService, resolveMemoryConfig } from '../dist/index.js';

const T0 = '2026-05-01T12:00:00.000Z';

function makeService(config = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-envelope-scope-'));
  const ledger = new MemoryLedger(join(dir, 'memory.sqlite'));
  let now = new Date(T0);
  let nextId = 0;
  const service = new MemoryService(ledger, resolveMemoryConfig(config), {
    clock: () => now,
    idGenerator: (prefix = 'id') => `${prefix}-${++nextId}`,
  });
  return {
    dir,
    ledger,
    service,
    dispose() {
      try { ledger.close(); } catch {}
      try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
    },
  };
}

const caller = { userId: 'owner', sessionId: 's1', projectId: 'git-p1', taskId: 's1:turn:1' };
const sameProjectOtherSession = { userId: 'owner', sessionId: 's2', projectId: 'git-p1', taskId: 's2:turn:1' };
const otherProject = { userId: 'owner', sessionId: 's3', projectId: 'git-p2', taskId: 's3:turn:1' };
const otherUserSameProject = { userId: 'other', sessionId: 's-other', projectId: 'git-p1', taskId: 's-other:turn:1' };
const otherUser = { userId: 'other', sessionId: 's-other', projectId: 'git-p-other', taskId: 's-other:turn:1' };

function pageInput(overrides = {}) {
  return {
    schemaVersion: 1,
    sourceKind: 'web_page',
    sourceId: 'page-1',
    sourceLocator: 'https://example.test/article',
    chunks: [{ content: 'Alpha page content', locator: 'https://example.test/article#p1', language: 'en' }],
    ...overrides,
  };
}

test('confirmed project and user envelopes use host-resolved ids and write matching evidence scopes', async () => {
  const h = makeService();
  try {
    const project = await h.service.ingestEnvelope(pageInput({
      sourceId: 'project-page', scope: 'project', scopeConfirmed: true,
    }), caller);
    assert.equal(project.ok, true, JSON.stringify(project));
    assert.equal(project.reused, false);
    assert.deepEqual(project.envelope.scope, { type: 'project', id: 'git-p1' });

    const projectWithId = await h.service.ingestEnvelope(pageInput({
      sourceId: 'project-page-with-id', sourceLocator: 'https://example.test/with-id',
      chunks: [{ content: 'Project block with id', locator: 'https://example.test/with-id#p1' }],
      scope: { type: 'project', id: 'git-p1' }, scopeConfirmed: true,
    }), sameProjectOtherSession);
    assert.equal(projectWithId.ok, true, JSON.stringify(projectWithId));
    assert.deepEqual(projectWithId.envelope.scope, { type: 'project', id: 'git-p1' });

    const user = await h.service.ingestEnvelope(pageInput({
      sourceId: 'user-page', sourceLocator: 'https://example.test/user',
      chunks: [{ content: 'User block', locator: 'https://example.test/user#p1' }],
      scope: { type: 'user', id: 'owner' }, scopeConfirmed: true,
    }), caller);
    assert.equal(user.ok, true, JSON.stringify(user));
    assert.deepEqual(user.envelope.scope, { type: 'user', id: 'owner' });

    const userByType = await h.service.ingestEnvelope(pageInput({
      sourceId: 'user-page-by-type', sourceLocator: 'https://example.test/user-type',
      chunks: [{ content: 'User block by type', locator: 'https://example.test/user-type#p1' }],
      scope: 'user', scopeConfirmed: true,
    }), otherProject);
    assert.equal(userByType.ok, true, JSON.stringify(userByType));
    assert.deepEqual(userByType.envelope.scope, { type: 'user', id: 'owner' });

    for (const [result, reader] of [
      [project, sameProjectOtherSession],
      [projectWithId, caller],
      [user, otherProject],
      [userByType, caller],
    ]) {
      const envelope = result.envelope;
      assert.deepEqual(envelope.evidenceIds, envelope.blocks.map((block) => block.evidenceId));
      const evidence = await h.service.getEvidence(envelope.evidenceIds[0], reader, { scope: envelope.scope.type });
      assert.ok(evidence, `confirmed ${envelope.scope.type} evidence is visible to a caller in that host scope`);
      assert.deepEqual(evidence.scope, envelope.scope);
      assert.equal(evidence.envelopeId, envelope.id);
      assert.equal(evidence.sourceRef, envelope.blocks[0].locator);
      assert.equal(evidence.excerpt, envelope.blocks[0].content);
      assert.equal(evidence.sourceKind, 'web_page');
    }

    const projectIds = (await h.service.listEnvelopes(sameProjectOtherSession, { scope: 'project' })).map((env) => env.id);
    assert.deepEqual(new Set(projectIds), new Set([project.envelope.id, projectWithId.envelope.id]));
    assert.equal(projectIds.includes(user.envelope.id), false);
    assert.equal((await h.service.getEnvelope(user.envelope.id, otherUserSameProject)), undefined,
      'a user-scoped envelope is not visible to a different user even in the same project');
    assert.equal(await h.service.getEvidence(user.envelope.evidenceIds[0], otherUserSameProject, { scope: 'user' }), undefined);
    assert.deepEqual(await h.service.listEnvelopes(otherUserSameProject, { scope: 'user' }), []);
    assert.equal((await h.service.getEnvelope(project.envelope.id, otherProject)), undefined,
      'a project-scoped envelope is not visible to a different project');
    assert.equal(await h.service.getEvidence(project.envelope.evidenceIds[0], otherProject, { scope: ['user', 'project', 'task', 'session'] }), undefined);
    assert.deepEqual(await h.service.listEnvelopes(otherUser, { limit: 100 }), []);
  } finally { h.dispose(); }
});

async function expectScopeRejected(h, who, input, code) {
  const result = await h.service.ingestEnvelope(input, who);
  assert.equal(result.ok, false, `input should be rejected: ${JSON.stringify(result).slice(0, 300)}`);
  assert.equal(result.code, code);
  assert.equal(result.envelope, undefined);
  assert.equal(typeof result.reason, 'string');
  assert.ok(result.reason.length > 0);
}

test('unconfirmed, forged or unavailable explicit project/user scopes are rejected with zero writes', async () => {
  const h = makeService();
  try {
    const noProject = { userId: 'owner', sessionId: 's-no-project', taskId: 's-no-project:turn:1' };
    const cases = [
      ['project string without confirmation', caller, { scope: 'project' }, 'MEMORY_PROMOTION_REQUIRES_CONFIRMATION'],
      ['project object without confirmation', caller, { scope: { type: 'project', id: 'git-p1' } }, 'MEMORY_PROMOTION_REQUIRES_CONFIRMATION'],
      ['project string confirmation false', caller, { scope: 'project', scopeConfirmed: false }, 'MEMORY_PROMOTION_REQUIRES_CONFIRMATION'],
      ['project object confirmation false', caller, { scope: { type: 'project', id: 'git-p1' }, scopeConfirmed: false }, 'MEMORY_PROMOTION_REQUIRES_CONFIRMATION'],
      ['user string without confirmation', caller, { scope: 'user' }, 'MEMORY_PROMOTION_REQUIRES_CONFIRMATION'],
      ['user object without confirmation', caller, { scope: { type: 'user', id: 'owner' } }, 'MEMORY_PROMOTION_REQUIRES_CONFIRMATION'],
      ['user string confirmation false', caller, { scope: 'user', scopeConfirmed: false }, 'MEMORY_PROMOTION_REQUIRES_CONFIRMATION'],
      ['user object confirmation false', caller, { scope: { type: 'user', id: 'owner' }, scopeConfirmed: false }, 'MEMORY_PROMOTION_REQUIRES_CONFIRMATION'],
      ['forged project id', caller, { scope: { type: 'project', id: 'git-foreign' }, scopeConfirmed: true }, 'MEMORY_SCOPE_INVALID'],
      ['forged user id', caller, { scope: { type: 'user', id: 'other-user' }, scopeConfirmed: true }, 'MEMORY_SCOPE_INVALID'],
      ['caller has no project scope', noProject, { scope: 'project', scopeConfirmed: true }, 'MEMORY_SCOPE_UNAVAILABLE'],
      ['caller has no project scope even with forged id', noProject, { scope: { type: 'project', id: 'git-p1' }, scopeConfirmed: true }, 'MEMORY_SCOPE_UNAVAILABLE'],
      ['non-boolean confirmation', caller, { scope: 'project', scopeConfirmed: 1 }, 'MEMORY_INVALID_INPUT'],
      ['null confirmation', caller, { scope: 'user', scopeConfirmed: null }, 'MEMORY_INVALID_INPUT'],
    ];
    let index = 0;
    for (const [label, who, scopeFields, code] of cases) {
      index += 1;
      await expectScopeRejected(h, who, pageInput({
        sourceId: `rejected-${index}`,
        sourceLocator: `https://example.test/rejected-${index}`,
        chunks: [{ content: `Rejected payload ${index}`, locator: `https://example.test/rejected-${index}#p1` }],
        ...scopeFields,
      }), code);
      assert.deepEqual(await h.service.listEnvelopes(caller, { limit: 100 }), [], `${label} leaves no visible envelope`);
      assert.equal((await h.service.getStatus()).counts.total, 0);
    }
    const potentialOwners = [
      [caller, 'user'], [caller, 'project'], [caller, 'task'], [caller, 'session'],
      [{ userId: 'other-user' }, 'user'],
      [{ userId: 'owner', projectId: 'git-foreign' }, 'project'],
    ];
    for (let suffix = 1; suffix <= 30; suffix += 1) {
      assert.equal(await h.service.getEnvelope(`env-${suffix}`, caller), undefined);
      for (const [who, scope] of potentialOwners) {
        assert.equal(await h.service.getEvidence(`ev-${suffix}`, who, { scope }), undefined, `no orphan evidence ev-${suffix} in ${scope}`);
      }
    }
    for (const who of [{ userId: 'other-user' }, { userId: 'owner', projectId: 'git-foreign' }]) {
      assert.deepEqual(await h.service.listEnvelopes(who, { limit: 100 }), []);
    }

    const accepted = await h.service.ingestEnvelope(pageInput({
      sourceId: 'after-rejections', scope: 'project', scopeConfirmed: true,
    }), caller);
    assert.equal(accepted.ok, true, JSON.stringify(accepted));
    assert.equal(accepted.reused, false);
    assert.deepEqual(accepted.envelope.scope, { type: 'project', id: 'git-p1' });
    assert.deepEqual((await h.service.listEnvelopes(caller, { limit: 100 })).map((env) => env.id), [accepted.envelope.id]);
    assert.equal(accepted.envelope.evidenceIds.length, 1);
  } finally { h.dispose(); }
});

async function assertEvidenceScope(h, result, reader) {
  assert.equal(result.ok, true, JSON.stringify(result));
  const envelope = result.envelope;
  assert.equal(envelope.evidenceIds.length, envelope.blocks.length);
  for (const block of envelope.blocks) {
    const evidence = await h.service.getEvidence(block.evidenceId, reader, { scope: envelope.scope.type });
    assert.ok(evidence, `evidence ${block.evidenceId} is readable in its own scope`);
    assert.deepEqual(evidence.scope, envelope.scope);
    assert.equal(evidence.envelopeId, envelope.id);
    assert.equal(evidence.blockId, block.id);
    assert.equal(evidence.excerpt, block.content);
    assert.equal(evidence.sourceRef, block.locator);
  }
}

test('default scope prefers task then session, never auto-promotes, and explicit task/session bind to host ids', async () => {
  const h = makeService();
  try {
    const defaultTask = await h.service.ingestEnvelope(pageInput({ sourceId: 'default-task', scopeConfirmed: true }), caller);
    await assertEvidenceScope(h, defaultTask, caller);
    assert.deepEqual(defaultTask.envelope.scope, { type: 'task', id: 's1:turn:1' });

    const sessionOnly = { userId: 'owner', sessionId: 'sess-only', projectId: 'git-p1' };
    const defaultSession = await h.service.ingestEnvelope(pageInput({ sourceId: 'default-session', scopeConfirmed: true }), sessionOnly);
    await assertEvidenceScope(h, defaultSession, sessionOnly);
    assert.deepEqual(defaultSession.envelope.scope, { type: 'session', id: 'sess-only' });

    const taskOnly = { userId: 'owner', taskId: 'task-only' };
    const taskOnlyDefault = await h.service.ingestEnvelope(pageInput({ sourceId: 'task-only-default' }), taskOnly);
    assert.equal(taskOnlyDefault.ok, true, JSON.stringify(taskOnlyDefault));
    assert.deepEqual(taskOnlyDefault.envelope.scope, { type: 'task', id: 'task-only' });

    for (const [result, reader, expectedScope] of [
      [await h.service.ingestEnvelope(pageInput({ sourceId: 'explicit-task-object', scope: { type: 'task' } }), caller), caller, { type: 'task', id: 's1:turn:1' }],
      [await h.service.ingestEnvelope(pageInput({ sourceId: 'explicit-task-string', scope: 'task' }), caller), caller, { type: 'task', id: 's1:turn:1' }],
      [await h.service.ingestEnvelope(pageInput({ sourceId: 'explicit-task-id', scope: { type: 'task', id: 'task-only' } }), taskOnly), taskOnly, { type: 'task', id: 'task-only' }],
      [await h.service.ingestEnvelope(pageInput({ sourceId: 'explicit-session-object', scope: { type: 'session' } }), sessionOnly), sessionOnly, { type: 'session', id: 'sess-only' }],
      [await h.service.ingestEnvelope(pageInput({ sourceId: 'explicit-session-string', scope: 'session' }), sessionOnly), sessionOnly, { type: 'session', id: 'sess-only' }],
      [await h.service.ingestEnvelope(pageInput({ sourceId: 'explicit-session-on-task-caller', scope: 'session' }), caller), caller, { type: 'session', id: 's1' }],
    ]) {
      await assertEvidenceScope(h, result, reader);
      assert.deepEqual(result.envelope.scope, expectedScope);
    }

    const beforeIds = (await h.service.listEnvelopes(caller, { limit: 100 })).map((env) => env.id);
    const forgedTask = { userId: 'owner', sessionId: 's-forged', taskId: 'forged-task' };
    const forgedSession = { userId: 'owner', sessionId: 'forged-session' };
    for (const [who, scopeFields, code] of [
      [caller, { scope: { type: 'task', id: 'forged-task' } }, 'MEMORY_SCOPE_INVALID'],
      [caller, { scope: { type: 'session', id: 'forged-session' } }, 'MEMORY_SCOPE_INVALID'],
      [caller, { scope: 'task:forged-task' }, 'MEMORY_SCOPE_INVALID'],
      [caller, { scope: 'session:forged-session' }, 'MEMORY_SCOPE_INVALID'],
      [caller, { scope: 'project:git-p1', scopeConfirmed: true }, 'MEMORY_SCOPE_INVALID'],
      [caller, { scope: 'user:owner', scopeConfirmed: true }, 'MEMORY_SCOPE_INVALID'],
      [caller, { scope: { type: 'task', id: 42 } }, 'MEMORY_SCOPE_INVALID'],
      [sessionOnly, { scope: 'task' }, 'MEMORY_SCOPE_UNAVAILABLE'],
      [sessionOnly, { scope: { type: 'task', id: 'forged-task' } }, 'MEMORY_SCOPE_UNAVAILABLE'],
      [taskOnly, { scope: 'session' }, 'MEMORY_SCOPE_UNAVAILABLE'],
      [taskOnly, { scope: { type: 'session', id: 'forged-session' } }, 'MEMORY_SCOPE_UNAVAILABLE'],
    ]) {
      await expectScopeRejected(h, who, pageInput({ sourceId: 'forged-task-session-input', ...scopeFields }), code);
    }
    assert.deepEqual((await h.service.listEnvelopes(caller, { limit: 100 })).map((env) => env.id), beforeIds);
    assert.deepEqual(await h.service.listEnvelopes(forgedTask, { limit: 100 }), []);
    assert.deepEqual(await h.service.listEnvelopes(forgedSession, { limit: 100 }), []);

    const noTemporaryScope = { userId: 'owner', projectId: 'git-p1' };
    const userIdOnly = { userId: 'owner' };
    for (const [who, extra] of [[noTemporaryScope, {}], [noTemporaryScope, { scopeConfirmed: true }], [userIdOnly, {}], [userIdOnly, { scopeConfirmed: true }]]) {
      await expectScopeRejected(h, who, pageInput({ sourceId: 'no-default-scope', ...extra }), 'MEMORY_SCOPE_UNAVAILABLE');
      assert.deepEqual(await h.service.listEnvelopes(who, { limit: 100 }), [], 'no project/user envelope was auto-promoted');
    }
    assert.deepEqual(await h.service.listEnvelopes({ userId: 'owner', projectId: 'git-p1', sessionId: 's-forged' }, { limit: 100 }), []);
  } finally { h.dispose(); }
});

async function expectListRejected(h, who, options, code) {
  await assert.rejects(() => h.service.listEnvelopes(who, options), (error) => error.code === code);
}

test('getEnvelope and listEnvelopes are host-visible only and scope evidence through the existing pipeline', async () => {
  const h = makeService();
  try {
    const taskEnv = await h.service.ingestEnvelope(pageInput({
      sourceId: 'task-env', sourceLocator: 'https://example.test/task-env',
      chunks: [{ content: 'Task envelope body', locator: 'https://example.test/task-env#p1' }],
    }), caller);
    const sessionEnv = await h.service.ingestEnvelope(pageInput({
      sourceId: 'session-env', sourceLocator: 'https://example.test/session-env',
      chunks: [{ content: 'Session envelope body', locator: 'https://example.test/session-env#p1' }],
      scope: 'session',
    }), caller);
    const projectEnv = await h.service.ingestEnvelope(pageInput({
      sourceId: 'project-env', sourceLocator: 'https://example.test/project-env',
      chunks: [{ content: 'Project envelope body', locator: 'https://example.test/project-env#p1' }],
      scope: 'project', scopeConfirmed: true,
    }), caller);
    const userEnv = await h.service.ingestEnvelope(pageInput({
      sourceId: 'user-env', sourceLocator: 'https://example.test/user-env',
      chunks: [{ content: 'User envelope body', locator: 'https://example.test/user-env#p1' }],
      scope: 'user', scopeConfirmed: true,
    }), caller);
    const created = [taskEnv, sessionEnv, projectEnv, userEnv];
    for (const result of created) assert.equal(result.ok, true, JSON.stringify(result));
    const allIds = created.map((result) => result.envelope.id);
    const sorted = (ids) => [...ids].sort();

    assert.deepEqual(sorted((await h.service.listEnvelopes(caller, { limit: 100 })).map((env) => env.id)), sorted(allIds));
    assert.equal((await h.service.listEnvelopes(caller, { limit: 1 })).length, 1);

    assert.deepEqual(sorted((await h.service.listEnvelopes(sameProjectOtherSession, { limit: 100 })).map((env) => env.id)),
      sorted([projectEnv.envelope.id, userEnv.envelope.id]));
    assert.equal(await h.service.getEnvelope(taskEnv.envelope.id, sameProjectOtherSession), undefined);
    assert.equal(await h.service.getEnvelope(sessionEnv.envelope.id, sameProjectOtherSession), undefined);
    assert.equal((await h.service.getEnvelope(projectEnv.envelope.id, sameProjectOtherSession))?.id, projectEnv.envelope.id);
    assert.equal((await h.service.getEnvelope(userEnv.envelope.id, sameProjectOtherSession))?.id, userEnv.envelope.id);

    assert.deepEqual((await h.service.listEnvelopes(otherProject, { limit: 100 })).map((env) => env.id), [userEnv.envelope.id]);
    assert.equal(await h.service.getEnvelope(taskEnv.envelope.id, otherProject), undefined);
    assert.equal(await h.service.getEnvelope(sessionEnv.envelope.id, otherProject), undefined);
    assert.equal(await h.service.getEnvelope(projectEnv.envelope.id, otherProject), undefined);
    assert.equal((await h.service.getEnvelope(userEnv.envelope.id, otherProject))?.id, userEnv.envelope.id);

    assert.deepEqual(await h.service.listEnvelopes(otherUser, { limit: 100 }), []);
    for (const result of created) {
      assert.equal(await h.service.getEnvelope(result.envelope.id, otherUser), undefined);
    }
    assert.equal(await h.service.getEnvelope(taskEnv.envelope.id, otherProject), await h.service.getEnvelope('env-does-not-exist', otherProject));
    assert.equal(await h.service.getEnvelope(projectEnv.envelope.id, otherUser), await h.service.getEnvelope('env-does-not-exist', otherUser));
    assert.equal(await h.service.getEnvelope('env-does-not-exist', caller), undefined);

    const idsOf = async (who, options) => sorted((await h.service.listEnvelopes(who, options)).map((env) => env.id));
    assert.deepEqual(await idsOf(caller, { scope: 'task' }), [taskEnv.envelope.id]);
    assert.deepEqual(await idsOf(caller, { scope: 'session' }), [sessionEnv.envelope.id]);
    assert.deepEqual(await idsOf(caller, { scope: 'project' }), [projectEnv.envelope.id]);
    assert.deepEqual(await idsOf(caller, { scope: 'user' }), [userEnv.envelope.id]);
    assert.deepEqual(await idsOf(caller, { scope: ['project', 'task'] }), sorted([projectEnv.envelope.id, taskEnv.envelope.id]));
    assert.deepEqual(await idsOf(sameProjectOtherSession, { scope: 'project' }), [projectEnv.envelope.id]);
    assert.deepEqual(await idsOf(otherProject, { scope: 'project' }), []);
    assert.deepEqual(await idsOf(otherProject, { scope: 'task' }), []);
    assert.deepEqual(await idsOf(otherProject, { scope: 'user' }), [userEnv.envelope.id]);
    assert.deepEqual(await idsOf(otherUser, { scope: 'user' }), []);
    for (const scope of ['user', 'project', 'task', 'session']) {
      assert.deepEqual(await idsOf(otherUser, { scope }), []);
    }
    assert.deepEqual(await idsOf(sameProjectOtherSession, { sourceId: 'task-env' }), []);
    assert.deepEqual(await idsOf(otherUser, { sourceId: 'user-env' }), []);
    assert.deepEqual(await idsOf(caller, { sourceId: 'session-env' }), [sessionEnv.envelope.id]);

    await expectListRejected(h, caller, { scope: { type: 'project', id: 'git-p2' } }, 'MEMORY_SCOPE_INVALID');
    await expectListRejected(h, caller, { scope: { type: 'task', id: 's-other:turn:1' } }, 'MEMORY_SCOPE_INVALID');
    await expectListRejected(h, caller, { scope: { type: 'session', id: 's-other' } }, 'MEMORY_SCOPE_INVALID');
    await expectListRejected(h, caller, { scope: { type: 'user', id: 'other' } }, 'MEMORY_SCOPE_INVALID');
    await expectListRejected(h, otherProject, { scope: { type: 'project', id: 'git-p1' } }, 'MEMORY_SCOPE_INVALID');
    await expectListRejected(h, otherProject, { scope: { type: 'task', id: 's1:turn:1' } }, 'MEMORY_SCOPE_INVALID');
    await expectListRejected(h, sameProjectOtherSession, { scope: ['project', { type: 'task', id: 's1:turn:1' }] }, 'MEMORY_SCOPE_INVALID');
    await expectListRejected(h, { userId: 'owner', sessionId: 's1', taskId: 's1:turn:1' }, { scope: 'project' }, 'MEMORY_SCOPE_UNAVAILABLE');
    await expectListRejected(h, { userId: 'owner' }, { scope: 'session' }, 'MEMORY_SCOPE_UNAVAILABLE');
    assert.deepEqual(await idsOf(otherProject, { sourceId: 'task-env' }), []);

    const fullFilter = { scope: ['user', 'project', 'task', 'session'] };
    assert.equal(await h.service.getEvidence(taskEnv.envelope.evidenceIds[0], sameProjectOtherSession, fullFilter), undefined);
    assert.equal(await h.service.getEvidence(sessionEnv.envelope.evidenceIds[0], sameProjectOtherSession, fullFilter), undefined);
    assert.equal(await h.service.getEvidence(taskEnv.envelope.evidenceIds[0], otherProject, fullFilter), undefined);
    assert.equal(await h.service.getEvidence(sessionEnv.envelope.evidenceIds[0], otherProject, fullFilter), undefined);
    assert.equal(await h.service.getEvidence(projectEnv.envelope.evidenceIds[0], otherProject, fullFilter), undefined);
    assert.ok(await h.service.getEvidence(userEnv.envelope.evidenceIds[0], otherProject, fullFilter));
    assert.equal(await h.service.getEvidence(taskEnv.envelope.evidenceIds[0], caller, { scope: 'session' }), undefined);
    for (const result of created) {
      assert.equal(await h.service.getEvidence(result.envelope.evidenceIds[0], otherUser, fullFilter), undefined);
    }
    assert.equal(await h.service.getEvidence(projectEnv.envelope.evidenceIds[0], otherUser, { scope: 'user' }),
      await h.service.getEvidence('ev-does-not-exist', otherUser, { scope: 'user' }));

    const remembered = await h.service.rememberCandidate({
      kind: 'fact', content: 'Project candidate cites envelope evidence', scope: 'project',
      evidenceRefs: [projectEnv.envelope.evidenceIds[0]],
    }, caller);
    assert.equal(remembered.accepted, true, JSON.stringify(remembered));
    assert.deepEqual(remembered.record.scope.type, 'project');
    const readable = await h.service.get(remembered.record.id, sameProjectOtherSession, { scope: 'project' });
    assert.ok(readable);
    assert.ok(readable.evidenceRefs.some((ref) => ref.id === projectEnv.envelope.evidenceIds[0]));
    assert.equal(await h.service.get(remembered.record.id, otherProject, { scope: 'project' }), undefined);
    assert.equal((await h.service.search({ query: 'cites envelope evidence', scope: 'project' }, sameProjectOtherSession))
      .items.some((item) => item.id === remembered.record.id), true);
    assert.equal((await h.service.search({ query: 'cites envelope evidence', scope: 'project' }, otherProject)).items.length, 0);
    const foreignCitation = await h.service.rememberCandidate({
      kind: 'fact', content: 'Tries to cite foreign project evidence', scope: 'project',
      evidenceRefs: [projectEnv.envelope.evidenceIds[0]],
    }, otherProject);
    assert.equal(foreignCitation.accepted, false);
    assert.equal(foreignCitation.code, 'MEMORY_INVALID_INPUT');
    const foreignUserCitation = await h.service.rememberCandidate({
      kind: 'fact', content: 'Tries to cite foreign user evidence', scope: 'user',
      evidenceRefs: [userEnv.envelope.evidenceIds[0]],
    }, otherUser);
    assert.equal(foreignUserCitation.accepted, false);
    assert.equal(foreignUserCitation.code, 'MEMORY_INVALID_INPUT');
  } finally { h.dispose(); }
});

test('existing envelope state changes stay scoped: invisible and missing ids yield the same not-found result', async () => {
  const h = makeService();
  try {
    assert.equal(typeof h.service.markEnvelopeStale, 'function');
    const projectEnv = await h.service.ingestEnvelope(pageInput({
      sourceId: 'stale-project-env', sourceLocator: 'https://example.test/stale-project',
      scope: 'project', scopeConfirmed: true,
    }), caller);
    const userEnv = await h.service.ingestEnvelope(pageInput({
      sourceId: 'stale-user-env', sourceLocator: 'https://example.test/stale-user',
      scope: 'user', scopeConfirmed: true,
    }), caller);
    assert.equal(projectEnv.ok, true, JSON.stringify(projectEnv));
    assert.equal(userEnv.ok, true, JSON.stringify(userEnv));
    const projectId = projectEnv.envelope.id;
    const userId = userEnv.envelope.id;
    const missingForOther = await h.service.markEnvelopeStale('env-does-not-exist', 'source_removed', otherProject);
    assert.equal(missingForOther.ok, false);
    assert.equal(missingForOther.code, 'MEMORY_NOT_FOUND');
    for (const who of [otherProject, otherUser]) {
      const invisible = await h.service.markEnvelopeStale(projectId, 'source_removed', who);
      assert.equal(invisible.ok, false);
      assert.equal(invisible.code, 'MEMORY_NOT_FOUND');
      assert.equal(invisible.envelope, undefined);
      assert.equal(invisible.reason, missingForOther.reason, 'an invisible project envelope is indistinguishable from a missing id');
      const missing = await h.service.markEnvelopeStale('env-does-not-exist', 'source_removed', who);
      assert.equal(missing.ok, false);
      assert.equal(missing.code, 'MEMORY_NOT_FOUND');
      assert.equal(invisible.reason, missing.reason);
    }
    const invisibleUser = await h.service.markEnvelopeStale(userId, 'source_removed', otherUserSameProject);
    assert.equal(invisibleUser.ok, false);
    assert.equal(invisibleUser.code, 'MEMORY_NOT_FOUND');
    assert.equal(invisibleUser.envelope, undefined);
    const missingUser = await h.service.markEnvelopeStale('env-does-not-exist', 'source_removed', otherUserSameProject);
    assert.equal(invisibleUser.reason, missingUser.reason);
    assert.equal((await h.service.getEnvelope(projectId, caller)).stale, false, 'off-scope stale attempts never mutate');
    assert.equal((await h.service.getEnvelope(userId, caller)).stale, false);

    const marked = await h.service.markEnvelopeStale(projectId, 'source_removed', sameProjectOtherSession);
    assert.equal(marked.ok, true, JSON.stringify(marked));
    assert.equal(marked.changed, true);
    assert.equal(marked.stale, true);
    assert.equal((await h.service.getEnvelope(projectId, caller)).stale, true, 'a caller sharing the visible project scope sees the state change');
    const afterStale = await h.service.markEnvelopeStale(projectId, 'source_removed', otherProject);
    assert.equal(afterStale.ok, false);
    assert.equal(afterStale.code, 'MEMORY_NOT_FOUND');
    assert.equal(afterStale.reason, missingForOther.reason, 'a stale envelope stays invisible to off-scope callers');
  } finally { h.dispose(); }
});
test('forgetEnvelope is host-visible only: invisible and missing ids yield the same not-found result without deleting anything', async () => {
  const h = makeService();
  try {
    assert.equal(typeof h.service.forgetEnvelope, 'function');
    const projectEnv = await h.service.ingestEnvelope(pageInput({
      sourceId: 'forget-project-env', sourceLocator: 'https://example.test/forget-project',
      scope: 'project', scopeConfirmed: true,
    }), caller);
    const userEnv = await h.service.ingestEnvelope(pageInput({
      sourceId: 'forget-user-env', sourceLocator: 'https://example.test/forget-user',
      scope: 'user', scopeConfirmed: true,
    }), caller);
    assert.equal(projectEnv.ok, true, JSON.stringify(projectEnv));
    assert.equal(userEnv.ok, true, JSON.stringify(userEnv));
    const projectId = projectEnv.envelope.id;
    const userId = userEnv.envelope.id;
    const missingForOther = await h.service.forgetEnvelope('env-does-not-exist', otherProject);
    assert.equal(missingForOther.ok, false);
    assert.equal(missingForOther.code, 'MEMORY_NOT_FOUND');
    assert.equal(missingForOther.deleted, false);
    for (const who of [otherProject, otherUser]) {
      const invisible = await h.service.forgetEnvelope(projectId, who);
      assert.deepEqual(invisible, missingForOther, 'an invisible project envelope is indistinguishable from a missing id');
      const missing = await h.service.forgetEnvelope('env-does-not-exist', who);
      assert.deepEqual(invisible, missing);
    }
    const invisibleUser = await h.service.forgetEnvelope(userId, otherUserSameProject);
    const missingUser = await h.service.forgetEnvelope('env-does-not-exist', otherUserSameProject);
    assert.equal(invisibleUser.ok, false);
    assert.equal(invisibleUser.code, 'MEMORY_NOT_FOUND');
    assert.equal(invisibleUser.deleted, false);
    assert.deepEqual(invisibleUser, missingUser);
    assert.ok(await h.service.getEnvelope(projectId, caller), 'off-scope forget never deletes the envelope');
    assert.ok(await h.service.getEnvelope(userId, caller));
    assert.ok(await h.service.getEvidence(projectEnv.envelope.evidenceIds[0], caller, { scope: 'project' }));
    assert.ok(await h.service.getEvidence(userEnv.envelope.evidenceIds[0], caller, { scope: 'user' }));

    const deletedProject = await h.service.forgetEnvelope(projectId, sameProjectOtherSession);
    assert.equal(deletedProject.ok, true, JSON.stringify(deletedProject));
    assert.equal(deletedProject.deleted, true);
    assert.equal(deletedProject.counts.envelopes, 1);
    assert.equal(await h.service.getEnvelope(projectId, caller), undefined);
    const afterProject = await h.service.forgetEnvelope(projectId, otherProject);
    assert.deepEqual(afterProject, missingForOther, 'a forgotten envelope stays indistinguishable from missing for off-scope callers');
    assert.ok(await h.service.getEnvelope(userId, caller), 'the user envelope is untouched');
    const deletedUser = await h.service.forgetEnvelope(userId, otherProject);
    assert.equal(deletedUser.ok, true, JSON.stringify(deletedUser));
    assert.equal(await h.service.getEnvelope(userId, otherUser), undefined);
  } finally { h.dispose(); }
});
