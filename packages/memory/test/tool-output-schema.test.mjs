import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { assertSupportedJsonSchema, validateJsonSchemaValue } from '@deepseek-ai/dsh-tools';
import {
  cleanupHome, makeFakeCredentials, makeFakeSkills, makeFakeTools, makeTempHome, memoryPlugin, mountMemory, withEnv, hostCaller } from '../test-support/harness.mjs';

// DSH 0.3.0-rc.4 validates a successful tool body with the same exported
// validateJsonSchemaValue(tool.output.schema, detached, 'value') call used by
// ToolExecutionPipeline.createSuccessResult before it renders the output.
function assertToolOutputConforms(tool, value) {
  assert.doesNotThrow(() => assertSupportedJsonSchema(tool.output.schema), `${tool.name} output schema must be supported by DSH`);
  assert.deepEqual(validateJsonSchemaValue(tool.output.schema, value, 'value'), [], `${tool.name} output must conform to its declared schema`);
}

test('memory_get returns a card that conforms to its strict declared output schema', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const projectDir = join(home, 'project');
    mkdirSync(join(projectDir, '.git'), { recursive: true });
    const tools = makeFakeTools();
    const mounted = await mountMemory({ tools, skills: makeFakeSkills(), credentials: makeFakeCredentials() });
    try {
      const exec = { signal: new AbortController().signal, agent: { id: 's1', session: { id: 's1', header: { cwd: projectDir } } } };
      const get = tools.get('memory_get');
      const remember = tools.get('memory_remember');
      const remembered = await remember.execute({ kind: 'preference', content: '回复使用中文，先给结论。' }, exec);
      const detail = await get.execute({ id: remembered.id, includeHistory: true }, exec);
      assert.equal(detail.found, true);
      assert.equal(typeof detail.card.evidenceId, 'string', 'detail keeps the evidence id returned by the existing payload');
      assertToolOutputConforms(get, detail);
      const undeclared = structuredClone(detail);
      undeclared.card.undeclaredOutput = 'must be rejected by the real host validator';
      assert.ok(validateJsonSchemaValue(get.output.schema, undeclared, 'value').some((violation) => violation.includes('undeclaredOutput')), 'schema check must reject undeclared properties');
      assert.equal(detail.card.confidence, null);
      assert.equal(detail.card.entrenchment, null);
      assert.equal(detail.card.salience, null);
      const scored = await mounted.service.proposeCommitment({
        kind: 'fact', content: 'schema check numeric confidence fields', scope: 'user',
        confidence: 0.8, entrenchment: 0.6, salience: 0.4,
      }, hostCaller({ userId: 'owner' }));
      const scoredDetail = await get.execute({ id: scored.record.id }, exec);
      assert.equal(typeof scoredDetail.card.confidence, 'number');
      assert.equal(typeof scoredDetail.card.entrenchment, 'number');
      assert.equal(typeof scoredDetail.card.salience, 'number');
      assertToolOutputConforms(get, scoredDetail);
      const missing = await get.execute({ id: 'mem_absent' }, exec);
      assert.equal(missing.found, false);
      assertToolOutputConforms(get, missing);
    } finally {
      await mounted.dispose();
    }
  } finally {
    restore();
    cleanupHome(home);
  }
});

test('memory_search and memory_get task experience outputs conform to their declared schemas', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const repo = join(home, 'repo');
    mkdirSync(join(repo, '.git'), { recursive: true });
    const tools = makeFakeTools();
    const mounted = await mountMemory({ tools, skills: makeFakeSkills(), credentials: makeFakeCredentials() });
    try {
      const { ctx, service } = mounted;
      const parentSession = { id: 'parent-schema', header: { cwd: repo } };
      ctx.emit('session/event', parentSession, { seq: 0, time: 1_700_000_000_000, type: 'turn/start', data: { turn: 1 } });
      const taskId = 'parent-schema:turn:1';
      const childSessionId = 'child-schema';
      const recordedAt = new Date().toISOString();
      const inserted = await service.recordTaskExperience({
        lineage: {
          taskId, rootSessionId: 'parent-schema', rootTurn: 1, parentSessionId: 'parent-schema',
          childSessionId, runId: 'run-schema', provider: 'spawn', depth: 1, ancestorRunIds: [], activationIndex: 1,
        },
        taskId, projectId: memoryPlugin.resolveProjectId(repo), childSessionId, runId: 'run-schema', provider: 'spawn',
        stopReason: 'completed', outcome: 'success', resultSummary: 'SCHEMA_TASK_MARKER completed with verified findings',
        validatedFindings: ['SCHEMA_TASK_MARKER finding'], failureModes: [], lessons: ['SCHEMA_TASK_MARKER lesson'],
        evidenceRefs: [{
          sessionId: childSessionId, seq: 1, eventType: 'user/message', sourceKind: 'agent-message',
          sourceRef: `session:${childSessionId}#seq:1`, excerpt: 'SCHEMA_TASK_MARKER task input', time: 1_700_000_000_001, messageId: 'task-message',
        }],
        startedAt: recordedAt, endedAt: recordedAt, recordedAt,
      });
      assert.equal(inserted.inserted, true);
      const experienceId = inserted.record.id;
      assert.match(experienceId, /^texp_/);
      const exec = { signal: new AbortController().signal, agent: { id: 'parent-schema', session: parentSession } };
      const search = tools.get('memory_search');
      const get = tools.get('memory_get');
      const found = await search.execute({ query: 'SCHEMA_TASK_MARKER', scope: 'task', deep: false }, exec);
      assert.equal(found.taskExperiences.length, 1);
      assert.equal(found.taskExperiences[0].id, experienceId);
      assertToolOutputConforms(search, found);
      const detail = await get.execute({ id: experienceId }, exec);
      assert.equal(detail.found, true);
      assert.equal(detail.taskExperience.id, experienceId);
      assertToolOutputConforms(get, detail);
    } finally {
      await mounted.dispose();
    }
  } finally {
    restore();
    cleanupHome(home);
  }
});

test('memory_remember outputs conform to the declared schema for stored, rejected and conflicting writes', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const projectDir = join(home, 'project');
    mkdirSync(join(projectDir, '.git'), { recursive: true });
    const tools = makeFakeTools();
    const mounted = await mountMemory({ tools, skills: makeFakeSkills(), credentials: makeFakeCredentials() });
    try {
      const { service } = mounted;
      const exec = { signal: new AbortController().signal, agent: { id: 'remember-schema', session: { id: 'remember-schema', header: { cwd: projectDir } } } };
      const remember = tools.get('memory_remember');
      const get = tools.get('memory_get');
      const candidate = await remember.execute({ kind: 'fact', content: 'remember schema candidate marker' }, exec);
      assert.equal(candidate.accepted, true);
      assertToolOutputConforms(remember, candidate);
      const rejected = await remember.execute({ kind: 'fact', content: 'remember schema unavailable evidence', scope: 'user', evidenceRefs: ['ev_schema_absent'] }, exec);
      assert.equal(rejected.accepted, false);
      assert.equal(rejected.code, 'MEMORY_INVALID_INPUT');
      assertToolOutputConforms(remember, rejected);
      const rule = await service.rememberCandidate({ kind: 'constraint', content: '测试命令：pnpm test', scope: 'user' }, hostCaller({ userId: 'owner' }));
      assert.equal(rule.accepted, true);
      assert.equal((await service.confirm(rule.record.id, 'confirmed for conflict schema check', hostCaller({ userId: 'owner' }), 'user')).ok, true);
      const conflicting = await remember.execute({ kind: 'constraint', content: '测试命令：npm test', scope: 'project' }, exec);
      assert.equal(conflicting.accepted, true);
      assert.equal(conflicting.code, 'MEMORY_SCOPE_CONFLICT');
      assert.ok(conflicting.conflict);
      assertToolOutputConforms(remember, conflicting);
      const disputed = await get.execute({ id: conflicting.id, includeHistory: true }, exec);
      assert.equal(disputed.found, true);
      assert.equal(disputed.card.status, 'disputed');
      assert.ok(disputed.card.adjudications.length > 0, 'disputed detail exercises the allowed adjudication payload');
      assertToolOutputConforms(get, disputed);
    } finally {
      await mounted.dispose();
    }
  } finally {
    restore();
    cleanupHome(home);
  }
});

test('memory_search outputs conform to the declared schema for empty, candidate and active results', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const projectDir = join(home, 'project');
    mkdirSync(join(projectDir, '.git'), { recursive: true });
    const tools = makeFakeTools();
    const mounted = await mountMemory({ tools, skills: makeFakeSkills(), credentials: makeFakeCredentials() });
    try {
      const exec = { signal: new AbortController().signal, agent: { id: 's1', session: { id: 's1', header: { cwd: projectDir } } } };
      const search = tools.get('memory_search');
      const remember = tools.get('memory_remember');
      const empty = await search.execute({ query: '没有匹配的内容', deep: false }, exec);
      assert.equal(empty.cards.length, 0);
      assertToolOutputConforms(search, empty);
      const remembered = await remember.execute({ kind: 'preference', content: '回复使用中文，先给结论。' }, exec);
      const candidate = await search.execute({ query: '中文', deep: false }, exec);
      assert.equal(candidate.cards.length, 1);
      assertToolOutputConforms(search, candidate);
      assert.equal((await mounted.service.confirm(remembered.id, 'confirmed for recall', hostCaller({ userId: 'owner' }), 'user')).ok, true);
      const active = await search.execute({ query: '中文', deep: false }, exec);
      assert.equal(active.cards[0].status, 'active');
      assertToolOutputConforms(search, active);
      const deep = await search.execute({ query: '中文' }, exec);
      assert.equal(typeof deep.reranked, 'boolean', 'default deep search exercises the optional reranked output');
      assert.ok(Array.isArray(deep.degraded), 'default deep search exercises the optional degraded output');
      assertToolOutputConforms(search, deep);
    } finally {
      await mounted.dispose();
    }
  } finally {
    restore();
    cleanupHome(home);
  }
});
