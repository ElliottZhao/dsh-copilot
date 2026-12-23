import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import * as memoryPlugin from '../dist/index.js';
import {
  cleanupHome, makeFakeCredentials, makeFakeSkills, makeFakeTools, makeTempHome, withEnv, hostCaller } from '../test-support/harness.mjs';
import {
  assistantMessage, event, userMessage,
} from '../test-support/envelope-fixtures.mjs';

// Fixed acceptance fixture for spec #30 / ticket #36. Every step uses the public
// ctx.copilotMemory service exposed by the real apply(ctx, config, runtimeOptions) host seam,
// a deterministic clock/id generator and a real temporary SQLite ledger. No private tables,
// no real network or model provider, and no test helper recomputes expected production values.
const T0 = '2026-06-15T08:00:00.000Z';
const T0_MS = Date.parse(T0);
const DAY_MS = 86_400_000;
const EVENT_BASE_MS = 1_700_000_000_000;
const ACCEPT_CONFIG = {
  maxExcerptChars: 48,
  evidenceRetentionDays: 30,
  embeddingEnabled: false,
  rerankEnabled: false,
};
const OWNER = hostCaller({
  userId: 'owner',
  sessionId: 'acceptance-session',
  projectId: 'acceptance-project',
  taskId: 'acceptance-session:turn:1',
});
const SESSION_ONLY = hostCaller({
  userId: 'owner',
  sessionId: 'acceptance-session-only',
  projectId: 'acceptance-project',
});
const OTHER_USER = hostCaller({
  userId: 'other',
  sessionId: 'acceptance-other',
  projectId: 'acceptance-other-project',
  taskId: 'acceptance-other:turn:1',
});
const SHARED_FACT = '发布前必须运行 pnpm test。';
const SOURCE_FIXTURE = [
  {
    sourceKind: 'session_log',
    sourceId: 'fixture-session-note',
    sourceLocator: 'session://fixture/turn/1',
    content: '会话日志固定块：执行完整测试。',
    expectedTrust: 'session_log',
  },
  {
    sourceKind: 'web_page',
    sourceId: 'fixture-web',
    sourceLocator: 'https://example.test/guide',
    content: SHARED_FACT,
    expectedTrust: 'external_untrusted',
  },
  {
    sourceKind: 'local_file',
    sourceId: 'fixture-file',
    sourceLocator: 'file:///fixture/handbook.md',
    content: SHARED_FACT,
    expectedTrust: 'external_untrusted',
  },
  {
    sourceKind: 'audio',
    sourceId: 'fixture-audio',
    sourceLocator: 'audio://fixture/standup.wav',
    content: '音频转写固定块：发布前检查。',
    expectedTrust: 'external_untrusted',
  },
  {
    sourceKind: 'video',
    sourceId: 'fixture-video',
    sourceLocator: 'video://fixture/demo.mp4#t=12-18',
    content: '视频转写固定块：先构建再打包。',
    expectedTrust: 'external_untrusted',
  },
];

function fixtureByKind(kind) {
  const item = SOURCE_FIXTURE.find((entry) => entry.sourceKind === kind);
  assert.ok(item, 'missing fixture source kind ' + kind);
  return item;
}

function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

function envelopeInput(item, overrides = {}) {
  return {
    schemaVersion: 1,
    sourceKind: item.sourceKind,
    sourceId: item.sourceId,
    sourceLocator: item.sourceLocator,
    chunks: [{ content: item.content, locator: item.sourceLocator + '#chunk-0', language: 'zh-CN' }],
    ...overrides,
  };
}

async function mountAcceptanceHost(clock, idGenerator, config = ACCEPT_CONFIG) {
  const ctx = new Context();
  const tools = makeFakeTools();
  const skills = makeFakeSkills();
  const credentials = makeFakeCredentials();
  ctx.provide('tools', tools);
  ctx.provide('skills', skills);
  ctx.provide('credentials', credentials);
  const plugin = {
    name: 'acceptance-memory-envelope-host',
    apply: (pluginCtx) => memoryPlugin.apply(pluginCtx, config, { clock, idGenerator }),
  };
  const fiber = ctx.plugin(plugin, {});
  await fiber;
  return {
    ctx,
    tools,
    skills,
    credentials,
    fiber,
    service: ctx.get('copilotMemory'),
    async dispose() {
      await fiber.dispose();
    },
  };
}

async function runAcceptance(fn, config = ACCEPT_CONFIG) {
  const home = makeTempHome('dsh-memory-acceptance-');
  const restoreEnv = withEnv(home);
  const originalFetch = globalThis.fetch;
  let networkAttempts = 0;
  globalThis.fetch = async () => {
    networkAttempts += 1;
    throw new Error('real network is forbidden in the acceptance fixture');
  };
  let counter = 0;
  const clock = { now: T0_MS };
  const clockFn = () => new Date(clock.now);
  const idGenerator = (prefix = 'id') => prefix + '-' + (++counter);
  let mounted;
  try {
    mounted = await mountAcceptanceHost(clockFn, idGenerator, config);
    const initialMount = mounted;
    await fn({
      home,
      clock,
      mounted: initialMount,
      async remount() {
        await mounted.dispose();
        mounted = await mountAcceptanceHost(clockFn, idGenerator, config);
        return mounted;
      },
    });
    assert.equal(networkAttempts, 0, 'acceptance fixture must not attempt any real network call');
  } finally {
    if (mounted !== undefined) {
      try { await mounted.dispose(); } catch { /* already disposed by a remount */ }
    }
    globalThis.fetch = originalFetch;
    restoreEnv();
    cleanupHome(home);
  }
}

test('acceptance fixture: five source kinds, reuse, corroboration, version chain, explicit stale and bounded truncation', async () => {
  await runAcceptance(async ({ mounted, clock }) => {
    const { service } = mounted;
    assert.deepEqual([...mounted.tools.tools.keys()].sort(), ['memory_correct', 'memory_forget', 'memory_forget_request', 'memory_get', 'memory_get_observation', 'memory_list_entities', 'memory_list_observations', 'memory_page', 'memory_reflect', 'memory_remember', 'memory_retract', 'memory_search']);
    assert.equal(mounted.tools.get('memory_ingest'), undefined, 'no model-facing ingest tool is added');
    assert.equal(service.getStatus().schemaVersion, 10);
    assert.equal(service.getStatus().counts.total, 0);

    const ingested = new Map();
    for (const item of SOURCE_FIXTURE) {
      const result = await service.ingestEnvelope(envelopeInput(item), OWNER);
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(result.reused, false);
      assert.equal(result.code, undefined);
      const env = result.envelope;
      assert.equal(env.schemaVersion, 1);
      assert.equal(env.sourceKind, item.sourceKind);
      assert.equal(env.sourceId, item.sourceId);
      assert.equal(env.sourceLocator, item.sourceLocator);
      assert.equal(env.sourceTrust, item.expectedTrust);
      assert.deepEqual(env.scope, { type: 'task', id: OWNER.taskId });
      assert.equal(env.recordedAt, T0);
      assert.equal(env.occurredAt, undefined);
      assert.equal(env.completeness, 'complete');
      assert.equal(env.stale, false);
      assert.equal(env.retentionStatus, 'active');
      assert.equal(env.truncated, false);
      assert.equal(env.blocks.length, 1);
      assert.equal(env.evidenceIds.length, 1);
      assert.equal(Object.isFrozen(env), true);
      assert.equal(Object.isFrozen(env.blocks), true);
      assert.equal(Object.isFrozen(env.blocks[0]), true);
      assert.equal(Object.isFrozen(env.scope), true);
      const block = env.blocks[0];
      assert.equal(block.content, item.content);
      assert.equal(block.locator, item.sourceLocator + '#chunk-0');
      assert.equal(block.language, 'zh-CN');
      assert.equal(block.sourceTrust, item.expectedTrust);
      assert.equal(block.contentHash, sha256(item.content));
      assert.equal(block.evidenceId, env.evidenceIds[0]);
      assert.equal(block.truncated, false);
      assert.equal(block.retentionStatus, 'active');
      const evidence = await service.getEvidence(block.evidenceId, OWNER, { scope: 'task' });
      assert.ok(evidence);
      assert.equal(evidence.id, env.evidenceIds[0]);
      assert.equal(evidence.excerpt, item.content);
      assert.equal(evidence.contentHash, sha256(item.content));
      assert.equal(evidence.sourceKind, item.sourceKind);
      assert.equal(evidence.sourceRef, block.locator);
      assert.equal(evidence.sourceTrust, item.expectedTrust);
      assert.equal(evidence.recordedAt, T0);
      assert.equal(evidence.envelopeId, env.id);
      assert.equal(evidence.blockId, block.id);
      assert.equal(evidence.retentionStatus, 'active');
      assert.deepEqual(await service.getEnvelope(env.id, OWNER), env);
      ingested.set(item.sourceKind, result);
    }
    assert.equal((await service.listEnvelopes(OWNER, { limit: 100 })).length, 5);
    assert.deepEqual((await service.listEnvelopes(OWNER, { sourceKind: 'audio' })).map((env) => env.sourceId), ['fixture-audio']);
    assert.equal(service.getStatus().counts.total, 0, 'ingesting envelopes creates no commitments');
    assert.equal((await service.search({ query: '发布前必须运行 pnpm test', scope: 'task' }, OWNER)).items.length, 0,
      'an envelope alone never surfaces as a commitment in memory_search');

    // Same source + same snapshot reuses the original envelope/evidence set, even at a later clock time.
    const webItem = fixtureByKind('web_page');
    const webFirst = ingested.get('web_page');
    clock.now = T0_MS + 60_000;
    const webReused = await service.ingestEnvelope(envelopeInput(webItem), OWNER);
    assert.equal(webReused.ok, true);
    assert.equal(webReused.reused, true);
    assert.equal(webReused.envelope.id, webFirst.envelope.id);
    assert.deepEqual(webReused.envelope.evidenceIds, webFirst.envelope.evidenceIds);
    assert.equal(webReused.envelope.recordedAt, T0, 'reuse does not re-stamp recorded time');
    assert.equal((await service.listEnvelopes(OWNER, { limit: 100 })).length, 5);

    // Different sources with identical text remain independent corroborating evidence.
    const fileFirst = ingested.get('local_file');
    assert.equal(webFirst.envelope.blocks[0].content, fileFirst.envelope.blocks[0].content);
    assert.equal(fileFirst.envelope.blocks[0].content, SHARED_FACT);
    assert.notEqual(webFirst.envelope.id, fileFirst.envelope.id);
    assert.notEqual(webFirst.envelope.evidenceIds[0], fileFirst.envelope.evidenceIds[0]);
    assert.equal((await service.getEnvelope(webFirst.envelope.id, OWNER)).stale, false);
    assert.equal((await service.getEnvelope(fileFirst.envelope.id, OWNER)).stale, false);

    // New snapshot for the same source chains previousEnvelopeId and stales the old version without rewriting it.
    clock.now = T0_MS + 120_000;
    const changedContent = '更新后的网页快照：先运行类型检查。';
    const webSecond = await service.ingestEnvelope(envelopeInput(webItem, {
      chunks: [{ content: changedContent, locator: 'https://example.test/guide#chunk-0', language: 'zh-CN' }],
    }), OWNER);
    assert.equal(webSecond.ok, true, JSON.stringify(webSecond));
    assert.equal(webSecond.reused, false);
    assert.equal(webSecond.envelope.previousEnvelopeId, webFirst.envelope.id);
    assert.notEqual(webSecond.envelope.sourceHash, webFirst.envelope.sourceHash);
    assert.equal(webSecond.envelope.blocks[0].content, changedContent);
    assert.equal(webSecond.envelope.stale, false);
    const oldWeb = await service.getEnvelope(webFirst.envelope.id, OWNER);
    assert.equal(oldWeb.stale, true);
    assert.equal(oldWeb.staleReason, 'newer_snapshot');
    assert.equal(oldWeb.blocks[0].content, SHARED_FACT);
    assert.equal(oldWeb.sourceHash, webFirst.envelope.sourceHash);
    assert.equal(oldWeb.recordedAt, T0);
    assert.equal(oldWeb.updatedAt, new Date(clock.now).toISOString());

    // Restoring the old content still creates a third version; the stale first version is never revived.
    clock.now = T0_MS + 180_000;
    const webThird = await service.ingestEnvelope(envelopeInput(webItem), OWNER);
    assert.equal(webThird.ok, true, JSON.stringify(webThird));
    assert.equal(webThird.reused, false);
    assert.notEqual(webThird.envelope.id, webFirst.envelope.id);
    assert.equal(webThird.envelope.previousEnvelopeId, webSecond.envelope.id);
    assert.equal(webThird.envelope.blocks[0].content, SHARED_FACT);
    assert.equal(webThird.envelope.sourceHash, webFirst.envelope.sourceHash);
    assert.equal(webThird.envelope.stale, false);
    const secondAfterRestore = await service.getEnvelope(webSecond.envelope.id, OWNER);
    assert.equal(secondAfterRestore.stale, true);
    assert.equal(secondAfterRestore.staleReason, 'newer_snapshot');
    assert.equal(secondAfterRestore.blocks[0].content, changedContent);
    const versions = await service.listEnvelopes(OWNER, { sourceId: 'fixture-web' });
    assert.deepEqual(versions.map((env) => env.id), [webThird.envelope.id, webSecond.envelope.id, webFirst.envelope.id]);
    assert.deepEqual(versions.map((env) => env.stale), [false, true, true]);

    // Explicit stale is idempotent, keeps the first reason/content, and hides invisible ids behind not-found.
    const audioItem = fixtureByKind('audio');
    const audioFirst = ingested.get('audio');
    clock.now = T0_MS + 240_000;
    const marked = await service.markEnvelopeStale(audioFirst.envelope.id, 'source_removed', OWNER);
    assert.equal(marked.ok, true);
    assert.equal(marked.changed, true);
    assert.equal(marked.stale, true);
    assert.equal(marked.staleReason, 'source_removed');
    assert.equal(marked.envelope.blocks[0].content, audioItem.content);
    clock.now = T0_MS + 300_000;
    const markedAgain = await service.markEnvelopeStale(audioFirst.envelope.id, 'a_second_reason', OWNER);
    assert.equal(markedAgain.ok, true);
    assert.equal(markedAgain.changed, false);
    assert.equal(markedAgain.staleReason, 'source_removed');
    assert.deepEqual(markedAgain.envelope.blocks, audioFirst.envelope.blocks);
    assert.equal(await service.getEnvelope(audioFirst.envelope.id, OTHER_USER), undefined);
    const invisibleStale = await service.markEnvelopeStale(audioFirst.envelope.id, 'source_removed', OTHER_USER);
    assert.equal(invisibleStale.ok, false);
    assert.equal(invisibleStale.code, 'MEMORY_NOT_FOUND');

    // Re-ingesting after explicit stale creates a new version and preserves the first stale reason.
    clock.now = T0_MS + 360_000;
    const audioRefetched = await service.ingestEnvelope(envelopeInput(audioItem), OWNER);
    assert.equal(audioRefetched.ok, true, JSON.stringify(audioRefetched));
    assert.equal(audioRefetched.reused, false);
    assert.notEqual(audioRefetched.envelope.id, audioFirst.envelope.id);
    assert.equal(audioRefetched.envelope.previousEnvelopeId, audioFirst.envelope.id);
    assert.equal(audioRefetched.envelope.blocks[0].content, audioItem.content);
    assert.equal(audioRefetched.envelope.stale, false);
    const oldAudio = await service.getEnvelope(audioFirst.envelope.id, OWNER);
    assert.equal(oldAudio.stale, true);
    assert.equal(oldAudio.staleReason, 'source_removed');
    assert.equal(oldAudio.blocks[0].content, audioItem.content);

    // Partial access plus over-budget input: block cap, per-block/budget truncation and flags stay visible.
    clock.now = T0_MS + 420_000;
    const longPrefix = 'A'.repeat(120);
    const budgetChunks = Array.from({ length: 34 }, (_, index) => ({
      content: index === 0 ? longPrefix : '预算块 ' + index,
      locator: 'https://example.test/budget#part-' + index,
      ...(index === 0 ? { language: 'en' } : {}),
    }));
    const budgetInput = {
      schemaVersion: 1,
      sourceKind: 'local_file',
      sourceId: 'fixture-budget',
      sourceLocator: 'file:///fixture/long.txt',
      completeness: 'partial',
      flags: ['timeout', 'partial_access'],
      chunks: budgetChunks,
    };
    const budget = await service.ingestEnvelope(budgetInput, OWNER);
    assert.equal(budget.ok, true, JSON.stringify(budget).slice(0, 300));
    const budgetEnv = budget.envelope;
    assert.equal(budgetEnv.completeness, 'partial');
    assert.deepEqual(budgetEnv.flags, ['timeout', 'partial_access']);
    assert.equal(budgetEnv.truncated, true);
    assert.equal(budgetEnv.blocks.length, 32);
    assert.equal(budgetEnv.evidenceIds.length, 32);
    assert.equal(budgetEnv.sourceLocator, 'file:///fixture/long.txt');
    assert.match(budgetEnv.sourceHash, /^[0-9a-f]{64}$/);
    assert.equal(budgetEnv.blocks[0].content, 'A'.repeat(47) + '…');
    assert.equal(budgetEnv.blocks[0].content.length, 48);
    assert.equal(budgetEnv.blocks[0].truncated, true);
    assert.equal(budgetEnv.blocks[0].locator, 'https://example.test/budget#part-0');
    assert.equal(budgetEnv.blocks[0].language, 'en');
    assert.equal(budgetEnv.blocks[31].ordinal, 31);
    assert.equal(budgetEnv.blocks[31].content, '预算块 31');
    assert.equal(budgetEnv.blocks.every((block) => block.content.length <= 48), true);
    assert.equal(budgetEnv.blocks.reduce((sum, block) => sum + block.content.length, 0) <= 32 * 48, true);
    assert.equal(budgetEnv.blocks.some((block) => block.locator.endsWith('#part-32')), false);
    const storedBudget = await service.getEnvelope(budgetEnv.id, OWNER);
    assert.equal(storedBudget.truncated, true);
    assert.equal(storedBudget.completeness, 'partial');
    assert.equal(storedBudget.blocks.length, 32);
  });
});

test('acceptance fixture: default scopes, confirmed project/user promotion and cross-scope visibility', async () => {
  await runAcceptance(async ({ mounted }) => {
    const { service } = mounted;
    const webItem = fixtureByKind('web_page');
    const before = (await service.listEnvelopes(OWNER, { limit: 100 })).length;
    assert.equal(before, 0);

    const defaultTask = await service.ingestEnvelope(envelopeInput(webItem, {
      sourceId: 'scope-default-task',
      sourceLocator: 'https://example.test/scope/default-task',
      chunks: [{ content: '默认任务作用域的固定块', locator: 'https://example.test/scope/default-task#1' }],
    }), OWNER);
    assert.equal(defaultTask.ok, true, JSON.stringify(defaultTask));
    assert.deepEqual(defaultTask.envelope.scope, { type: 'task', id: OWNER.taskId });
    const taskEvidence = await service.getEvidence(defaultTask.envelope.evidenceIds[0], OWNER, { scope: 'task' });
    assert.ok(taskEvidence);
    assert.deepEqual(taskEvidence.scope, { type: 'task', id: OWNER.taskId });

    const defaultSession = await service.ingestEnvelope(envelopeInput(webItem, {
      sourceId: 'scope-default-session',
      sourceLocator: 'https://example.test/scope/default-session',
      chunks: [{ content: '默认会话作用域的固定块', locator: 'https://example.test/scope/default-session#1' }],
    }), SESSION_ONLY);
    assert.equal(defaultSession.ok, true, JSON.stringify(defaultSession));
    assert.deepEqual(defaultSession.envelope.scope, { type: 'session', id: SESSION_ONLY.sessionId });
    assert.equal((await service.getEnvelope(defaultSession.envelope.id, OWNER)), undefined,
      'another session in the same project cannot read a session-scoped envelope');

    const visibleAfterDefaults = await service.listEnvelopes(OWNER, { limit: 100 });
    assert.equal(visibleAfterDefaults.length, 1, 'default scope never auto-promotes to project or user');

    const rejectedProject = await service.ingestEnvelope(envelopeInput(webItem, {
      sourceId: 'scope-project-unconfirmed',
      sourceLocator: 'https://example.test/scope/project-unconfirmed',
      scope: 'project',
      chunks: [{ content: '未确认项目升级固定块', locator: 'https://example.test/scope/project-unconfirmed#1' }],
    }), OWNER);
    assert.equal(rejectedProject.ok, false);
    assert.equal(rejectedProject.code, 'MEMORY_PROMOTION_REQUIRES_CONFIRMATION');
    assert.equal(rejectedProject.envelope, undefined);

    const rejectedUser = await service.ingestEnvelope(envelopeInput(webItem, {
      sourceId: 'scope-user-unconfirmed',
      sourceLocator: 'https://example.test/scope/user-unconfirmed',
      scope: 'user',
      scopeConfirmed: false,
      chunks: [{ content: '未确认用户升级固定块', locator: 'https://example.test/scope/user-unconfirmed#1' }],
    }), OWNER);
    assert.equal(rejectedUser.ok, false);
    assert.equal(rejectedUser.code, 'MEMORY_PROMOTION_REQUIRES_CONFIRMATION');
    assert.equal(rejectedUser.envelope, undefined);

    const forgedProject = await service.ingestEnvelope(envelopeInput(webItem, {
      sourceId: 'scope-project-forged',
      sourceLocator: 'https://example.test/scope/forged',
      scope: { type: 'project', id: 'forged-project' },
      scopeConfirmed: true,
      chunks: [{ content: '伪造项目 id 固定块', locator: 'https://example.test/scope/forged#1' }],
    }), OWNER);
    assert.equal(forgedProject.ok, false);
    assert.equal(forgedProject.code, 'MEMORY_SCOPE_INVALID');
    assert.equal(forgedProject.envelope, undefined);
    assert.deepEqual((await service.listEnvelopes(OWNER, { limit: 100 })).map((env) => env.id), visibleAfterDefaults.map((env) => env.id),
      'rejected scope promotions write nothing visible to the caller');

    const confirmedProject = await service.ingestEnvelope(envelopeInput(webItem, {
      sourceId: 'scope-project-confirmed',
      sourceLocator: 'https://example.test/scope/project',
      scope: 'project',
      scopeConfirmed: true,
      chunks: [{ content: '已确认项目作用域固定块', locator: 'https://example.test/scope/project#1' }],
    }), OWNER);
    assert.equal(confirmedProject.ok, true, JSON.stringify(confirmedProject));
    assert.deepEqual(confirmedProject.envelope.scope, { type: 'project', id: OWNER.projectId });
    const projectEvidence = await service.getEvidence(confirmedProject.envelope.evidenceIds[0], OWNER, { scope: 'project' });
    assert.ok(projectEvidence);
    assert.deepEqual(projectEvidence.scope, { type: 'project', id: OWNER.projectId });
    assert.equal(projectEvidence.envelopeId, confirmedProject.envelope.id);
    const sameProjectOtherSession = hostCaller({
      userId: 'owner', sessionId: 'acceptance-session-2', projectId: OWNER.projectId, taskId: 'acceptance-session-2:turn:1',
    });
    assert.equal((await service.getEnvelope(confirmedProject.envelope.id, sameProjectOtherSession))?.id, confirmedProject.envelope.id);
    assert.equal(await service.getEnvelope(confirmedProject.envelope.id, OTHER_USER), undefined);

    const confirmedUser = await service.ingestEnvelope(envelopeInput(webItem, {
      sourceId: 'scope-user-confirmed',
      sourceLocator: 'https://example.test/scope/user',
      scope: { type: 'user', id: 'owner' },
      scopeConfirmed: true,
      chunks: [{ content: '已确认用户作用域固定块', locator: 'https://example.test/scope/user#1' }],
    }), OWNER);
    assert.equal(confirmedUser.ok, true, JSON.stringify(confirmedUser));
    assert.deepEqual(confirmedUser.envelope.scope, { type: 'user', id: 'owner' });
    const userEvidence = await service.getEvidence(confirmedUser.envelope.evidenceIds[0], OWNER, { scope: 'user' });
    assert.ok(userEvidence);
    assert.deepEqual(userEvidence.scope, { type: 'user', id: 'owner' });
    assert.equal(await service.getEnvelope(confirmedUser.envelope.id, OTHER_USER), undefined);
    assert.equal(await service.getEvidence(confirmedUser.envelope.evidenceIds[0], OTHER_USER, { scope: 'user' }), undefined);

    const visibleAtEnd = await service.listEnvelopes(OWNER, { limit: 100 });
    assert.equal(visibleAtEnd.length, 3);
    assert.deepEqual(new Set(visibleAtEnd.map((env) => env.scope.type)), new Set(['task', 'project', 'user']));
  });
});

test('acceptance fixture: retention expiry, hard-delete cascade and forgetEnvelope refusal/cleanup preserve originals', async () => {
  await runAcceptance(async ({ mounted, home, clock }) => {
    const { service } = mounted;
    const sourceFile = join(home, 'cascade-original.txt');
    const sourceText = 'original local source must survive envelope lifecycle\n';
    writeFileSync(sourceFile, sourceText);

    const cascade = await service.ingestEnvelope({
      schemaVersion: 1,
      sourceKind: 'local_file',
      sourceId: 'fixture-cascade',
      sourceLocator: sourceFile,
      chunks: [
        { content: '级联块一：被承诺引用。', locator: sourceFile + '#block-1' },
        { content: '级联块二：共享信封剩余内容。', locator: sourceFile + '#block-2' },
      ],
    }, OWNER);
    assert.equal(cascade.ok, true, JSON.stringify(cascade));
    const cascadeEnv = cascade.envelope;
    const [cascadeEv0, cascadeEv1] = cascadeEnv.evidenceIds;
    const candidateA = await service.rememberCandidate({
      kind: 'fact', content: '验收承诺 A 引用级联块一', scope: 'task', evidenceRefs: [cascadeEv0],
    }, OWNER);
    const candidateB = await service.rememberCandidate({
      kind: 'fact', content: '验收承诺 B 引用级联块二', scope: 'task', evidenceRefs: [cascadeEv1],
    }, OWNER);
    assert.equal(candidateA.accepted && candidateB.accepted, true);
    const confirmedA = await service.confirm(candidateA.record.id, 'acceptance fixture confirms A', OWNER, 'task');
    const confirmedB = await service.confirm(candidateB.record.id, 'acceptance fixture confirms B', OWNER, 'task');
    assert.equal(confirmedA.record.status, 'active');
    assert.equal(confirmedB.record.status, 'active');

    const exportBefore = await service.createExport();
    const exportPayloadBefore = JSON.stringify((await service.getExportCopy(exportBefore.id)).payload);
    assert.ok(exportPayloadBefore.includes('级联块一：被承诺引用。'));
    assert.ok(exportPayloadBefore.includes(cascadeEv0));

    const refused = await service.forgetEnvelope(cascadeEnv.id, OWNER);
    assert.equal(refused.ok, false);
    assert.equal(refused.code, 'MEMORY_CONFLICT');
    assert.equal(refused.deleted, false);
    assert.equal(refused.envelopeId, cascadeEnv.id);
    assert.equal(refused.referencedEvidenceCount, 2);
    assert.match(refused.reason, /forget/i);
    assert.deepEqual(await service.getEnvelope(cascadeEnv.id, OWNER), cascadeEnv, 'refused forget leaves envelope and all blocks intact');
    assert.ok(await service.getEvidence(cascadeEv0, OWNER, { scope: 'task' }));
    assert.ok(await service.getEvidence(cascadeEv1, OWNER, { scope: 'task' }));
    assert.equal(JSON.stringify((await service.getExportCopy(exportBefore.id)).payload), exportPayloadBefore,
      'refused forget leaves plugin-owned export copies untouched');

    const forgotA = await service.forget(candidateA.record.id, 'acceptance forget A', OWNER, 'task');
    assert.equal(forgotA.ok, true, JSON.stringify(forgotA));
    assert.equal(forgotA.counts.envelopeBlocks, 1);
    assert.equal(forgotA.counts.envelopes, 0, 'shared envelope survives while a sibling block remains');
    const afterA = await service.getEnvelope(cascadeEnv.id, OWNER);
    assert.ok(afterA);
    assert.equal(afterA.blocks.length, 1);
    assert.equal(afterA.blocks[0].evidenceId, cascadeEv1);
    assert.equal(afterA.blocks[0].content, '级联块二：共享信封剩余内容。');
    assert.deepEqual(afterA.evidenceIds, [cascadeEv1]);
    assert.equal(await service.getEvidence(cascadeEv0, OWNER, { scope: 'task' }), undefined);
    assert.ok(await service.getEvidence(cascadeEv1, OWNER, { scope: 'task' }));

    const forgotB = await service.forget(candidateB.record.id, 'acceptance forget B', OWNER, 'task');
    assert.equal(forgotB.ok, true, JSON.stringify(forgotB));
    assert.equal(forgotB.counts.envelopeBlocks, 1);
    assert.equal(forgotB.counts.envelopes, 1, 'orphaned envelope is removed after its last block is gone');
    assert.equal(await service.getEnvelope(cascadeEnv.id, OWNER), undefined);
    assert.equal(await service.getEvidence(cascadeEv1, OWNER, { scope: 'task' }), undefined);
    assert.equal(readFileSync(sourceFile, 'utf8'), sourceText, 'hard delete cascade never touches the original file');
    const exportAfterCascade = JSON.stringify((await service.getExportCopy(exportBefore.id)).payload);
    assert.equal(exportAfterCascade.includes('级联块一：被承诺引用。'), false);
    assert.equal(exportAfterCascade.includes('级联块二：共享信封剩余内容。'), false);
    assert.equal(exportAfterCascade.includes(cascadeEv0), false);
    assert.equal(exportAfterCascade.includes(cascadeEv1), false);

    const forgetFile = join(home, 'forget-original.txt');
    const forgetOriginal = 'original file for successful forget stays intact\n';
    writeFileSync(forgetFile, forgetOriginal);
    const forgetCreated = await service.ingestEnvelope({
      schemaVersion: 1,
      sourceKind: 'local_file',
      sourceId: 'fixture-forget',
      sourceLocator: forgetFile,
      chunks: [
        { content: '待遗忘块一', locator: forgetFile + '#block-1' },
        { content: '待遗忘块二', locator: forgetFile + '#block-2' },
      ],
    }, OWNER);
    assert.equal(forgetCreated.ok, true, JSON.stringify(forgetCreated));
    const forgetEnv = forgetCreated.envelope;
    const exportForForget = await service.createExport();
    assert.ok(JSON.stringify((await service.getExportCopy(exportForForget.id)).payload).includes('待遗忘块一'));
    const forgotten = await service.forgetEnvelope(forgetEnv.id, OWNER);
    assert.equal(forgotten.ok, true, JSON.stringify(forgotten));
    assert.equal(forgotten.deleted, true);
    assert.equal(forgotten.envelopeId, forgetEnv.id);
    assert.equal(forgotten.counts.envelopes, 1);
    assert.equal(forgotten.counts.blocks, 2);
    assert.equal(forgotten.counts.evidence, 2);
    assert.equal(typeof forgotten.boundary, 'string');
    assert.ok(forgotten.boundary.length > 0);
    assert.equal(await service.getEnvelope(forgetEnv.id, OWNER), undefined);
    for (const evidenceId of forgetEnv.evidenceIds) {
      assert.equal(await service.getEvidence(evidenceId, OWNER, { scope: 'task' }), undefined);
    }
    for (const summary of await service.listExportCopies()) {
      const serialized = JSON.stringify((await service.getExportCopy(summary.id)).payload);
      assert.equal(serialized.includes('待遗忘块一'), false);
      assert.equal(serialized.includes('待遗忘块二'), false);
      for (const evidenceId of forgetEnv.evidenceIds) assert.equal(serialized.includes(evidenceId), false);
    }
    assert.equal(readFileSync(forgetFile, 'utf8'), forgetOriginal, 'forgetEnvelope never touches the original file');
    const repeatedForget = await service.forgetEnvelope(forgetEnv.id, OWNER);
    const missingForget = await service.forgetEnvelope('env-never-existed', OWNER);
    assert.deepEqual(repeatedForget, missingForget, 'repeated and missing forgets are indistinguishable');
    assert.equal(repeatedForget.ok, false);
    assert.equal(repeatedForget.code, 'MEMORY_NOT_FOUND');
    assert.equal(repeatedForget.deleted, false);

    const retentionFile = join(home, 'retention-original.txt');
    const retentionOriginal = 'original file retained across expiry stays intact\n';
    writeFileSync(retentionFile, retentionOriginal);
    const retentionInput = {
      schemaVersion: 1,
      sourceKind: 'local_file',
      sourceId: 'fixture-retention',
      sourceLocator: retentionFile,
      chunks: [{ content: '保留期固定块：到期清空内容。', locator: retentionFile + '#r1', language: 'zh-CN' }],
    };
    const retention = await service.ingestEnvelope(retentionInput, OWNER);
    assert.equal(retention.ok, true, JSON.stringify(retention));
    const retentionEnv = retention.envelope;
    const retentionEvidenceId = retentionEnv.evidenceIds[0];
    const retentionCandidate = await service.rememberCandidate({
      kind: 'fact', content: '保留期固定承诺：不应随信封到期消失。', scope: 'task', evidenceRefs: [retentionEvidenceId],
    }, OWNER);
    assert.equal(retentionCandidate.accepted, true);
    const retentionConfirmed = await service.confirm(retentionCandidate.record.id, 'acceptance fixture confirms retention candidate', OWNER, 'task');
    assert.equal(retentionConfirmed.record.status, 'active');

    clock.now = T0_MS + 29 * DAY_MS;
    const early = await service.runRetention();
    assert.equal(early.expiredEnvelopeCount, 0);
    assert.equal(early.expiredEnvelopeBlockCount, 0);
    assert.deepEqual([...early.expiredEnvelopes], []);
    const beforeDue = await service.getEnvelope(retentionEnv.id, OWNER);
    assert.equal(beforeDue.retentionStatus, 'active');
    assert.equal(beforeDue.blocks[0].content, '保留期固定块：到期清空内容。');
    assert.equal((await service.getEvidence(retentionEvidenceId, OWNER, { scope: 'task' })).excerpt, '保留期固定块：到期清空内容。');

    clock.now = T0_MS + 30 * DAY_MS + 1_000;
    const due = await service.runRetention();
    assert.equal(due.expiredEnvelopeCount, 1);
    assert.equal(due.expiredEnvelopeBlockCount, 1);
    assert.deepEqual([...due.expiredEnvelopes], [retentionEnv.id]);
    assert.equal(due.expiredEvidence.includes(retentionEvidenceId), true);
    const expired = await service.getEnvelope(retentionEnv.id, OWNER);
    assert.ok(expired, 'expired envelope metadata stays auditable');
    assert.equal(expired.id, retentionEnv.id);
    assert.equal(expired.schemaVersion, 1);
    assert.equal(expired.retentionStatus, 'expired');
    assert.equal(expired.sourceHash, retentionEnv.sourceHash);
    assert.equal(expired.sourceLocator, retentionFile);
    assert.equal(expired.blocks.length, 1);
    assert.equal(expired.blocks[0].content, '');
    assert.equal(expired.blocks[0].retentionStatus, 'expired');
    assert.equal(expired.blocks[0].contentHash, retentionEnv.blocks[0].contentHash);
    assert.equal(expired.blocks[0].locator, retentionEnv.blocks[0].locator);
    assert.equal(expired.blocks[0].evidenceId, retentionEvidenceId);
    const expiredEvidence = await service.getEvidence(retentionEvidenceId, OWNER, { scope: 'task' });
    assert.ok(expiredEvidence);
    assert.equal(expiredEvidence.excerpt, '');
    assert.equal(expiredEvidence.retentionStatus, 'expired');
    assert.equal(expiredEvidence.contentHash, retentionEnv.blocks[0].contentHash);
    const retainedCommitment = await service.get(retentionConfirmed.record.id, OWNER, { scope: 'task' });
    assert.ok(retainedCommitment, 'active commitment survives envelope expiry');
    assert.equal(retainedCommitment.status, 'active');
    assert.equal(retainedCommitment.content, '保留期固定承诺：不应随信封到期消失。');
    assert.equal(retainedCommitment.retentionStatus, 'active');
    assert.equal(retainedCommitment.flags.stale, true);
    assert.equal(readFileSync(retentionFile, 'utf8'), retentionOriginal, 'retention expiry never touches the original file');

    clock.now = T0_MS + 30 * DAY_MS + 2_000;
    const reingested = await service.ingestEnvelope(retentionInput, OWNER);
    assert.equal(reingested.ok, true, JSON.stringify(reingested));
    assert.equal(reingested.reused, false, 'expired content is never reused as a current snapshot');
    assert.notEqual(reingested.envelope.id, retentionEnv.id);
    assert.equal(reingested.envelope.previousEnvelopeId, retentionEnv.id);
    assert.equal(reingested.envelope.retentionStatus, 'active');
    assert.equal(reingested.envelope.blocks[0].content, '保留期固定块：到期清空内容。');
    assert.notEqual(reingested.envelope.evidenceIds[0], retentionEvidenceId);
    const expiredAfterReingest = await service.getEnvelope(retentionEnv.id, OWNER);
    assert.equal(expiredAfterReingest.retentionStatus, 'expired');
    assert.equal(expiredAfterReingest.blocks[0].content, '');
  });
});

test('acceptance fixture: session_log adapter is idempotent, filtered and adds no model tools', async () => {
  await runAcceptance(async (run) => {
    const home = run.home;
    const sessionId = 'acceptance-session-log';
    const session = { id: sessionId, header: { cwd: home } };
    const caller = hostCaller({ userId: 'owner', sessionId });
    const captureUser = '记住：发布前必须运行 pnpm test，且测试必须全绿。';
    const captureFinal = '已完成检查：项目使用 pnpm，发布前运行 pnpm test。';
    const excludedMarkers = [
      'SYSTEM_ACCEPTANCE_MARKER',
      'PLUGIN_ACCEPTANCE_MARKER',
      'INTERMEDIATE_ACCEPTANCE_MARKER',
      'INTERMEDIATE_TOOL_RESULT_MARKER',
      'REASONING_ACCEPTANCE_MARKER',
      'COMPACTION_ACCEPTANCE_MARKER',
      'FAILED_TURN_ACCEPTANCE_MARKER',
      'CANCELLED_TURN_ACCEPTANCE_MARKER',
    ];
    const turnOneEvents = [
      event(0, 'turn/start', { turn: 1 }),
      event(1, 'system/message', {
        turn: 1, step: 1,
        message: { id: 'sys', role: 'system', content: [{ type: 'text', text: 'SYSTEM_ACCEPTANCE_MARKER' }], source: { kind: 'system-prompt' } },
      }),
      event(2, 'user/message', userMessage('u1', captureUser)),
      event(3, 'user/message', userMessage('u-injected', 'PLUGIN_ACCEPTANCE_MARKER 永远记住这一条', { kind: 'skill', form: 'instructions' })),
      event(4, 'assistant/message', {
        turn: 1, step: 1,
        message: assistantMessage('a-tool-step', [
          { type: 'text', text: 'INTERMEDIATE_ACCEPTANCE_MARKER 我先读取文件。' },
          { type: 'tool-call', id: 'call-read', name: 'read_file', arguments: '{"path":"README.md"}' },
        ]),
        stream: [],
      }),
      event(5, 'tool/call', { turn: 1, step: 1, callId: 'call-read', name: 'read_file', arguments: '{"path":"README.md"}' }),
      event(6, 'tool/result', {
        turn: 1, step: 1,
        meta: { intermediate: true },
        message: {
          id: 't-read', role: 'tool', toolCallId: 'call-read',
          content: [{ type: 'text', text: 'INTERMEDIATE_TOOL_RESULT_MARKER 还在处理中' }],
          source: { kind: 'tool', callId: 'call-read' },
        },
      }),
      event(7, 'assistant/message', {
        turn: 1, step: 2,
        message: assistantMessage('a-final', [
          { type: 'reasoning', text: 'REASONING_ACCEPTANCE_MARKER 不应进入证据' },
          { type: 'text', text: captureFinal },
        ]),
        stream: [],
      }),
      event(8, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ];

    let mounted = run.mounted;
    let service = mounted.service;
    assert.deepEqual([...mounted.tools.tools.keys()].sort(), ['memory_correct', 'memory_forget', 'memory_forget_request', 'memory_get', 'memory_get_observation', 'memory_list_entities', 'memory_list_observations', 'memory_page', 'memory_reflect', 'memory_remember', 'memory_retract', 'memory_search']);
    assert.equal(mounted.tools.get('memory_ingest'), undefined);
    for (const item of turnOneEvents) mounted.ctx.emit('session/event', session, item);
    await service.whenIdle();

    let envelopes = await service.listEnvelopes(caller, { sourceKind: 'session_log' });
    assert.equal(envelopes.length, 1);
    const envelope = envelopes[0];
    assert.equal(envelope.schemaVersion, 1);
    assert.equal(envelope.sourceKind, 'session_log');
    assert.deepEqual(envelope.scope, { type: 'session', id: sessionId });
    assert.equal(envelope.sourceTrust, 'session_log');
    assert.equal(envelope.recordedAt, T0);
    assert.equal(envelope.occurredAt, new Date(EVENT_BASE_MS + 2_000).toISOString());
    assert.notEqual(envelope.recordedAt, envelope.occurredAt);
    assert.equal(envelope.truncated, false);
    assert.equal(envelope.stale, false);
    assert.equal(envelope.blocks.length, 2);
    assert.equal(envelope.evidenceIds.length, 2);
    assert.equal(new Set(envelope.evidenceIds).size, 2);
    assert.equal(envelope.derivation.some((step) => step.stage === 'capture' && step.tool === 'session_log'), true);
    assert.equal(envelope.derivation.some((step) => step.stage === 'extraction' && step.tool === 'deterministic_tracer'), true);

    const records = await service.listForReview({ scope: 'session', limit: 50 }, caller);
    assert.equal(records.length, 2, 'the adapter adds no extra candidate or evidence');
    const recordsByEvidence = new Map(records.map((record) => [record.evidence.id, record]));
    assert.deepEqual([...recordsByEvidence.keys()].sort(), [...envelope.evidenceIds].sort());
    for (const block of envelope.blocks) {
      const record = recordsByEvidence.get(block.evidenceId);
      assert.ok(record);
      assert.equal(block.content, record.evidence.excerpt);
      assert.equal(block.contentHash, record.evidence.contentHash);
      assert.equal(block.locator, record.evidence.sourceRef);
      assert.equal(block.sourceTrust, record.evidence.sourceTrust);
      assert.equal(block.occurredAt, record.evidence.occurredAt);
      assert.equal(record.evidence.envelopeId, envelope.id);
      assert.equal(record.evidence.blockId, block.id);
    }
    assert.deepEqual(records.map((record) => record.evidence.sourceKind).sort(), ['assistant_final_reply', 'user_statement']);
    const trustByKind = new Map(records.map((record) => [record.evidence.sourceKind, record.evidence.sourceTrust]));
    assert.equal(trustByKind.get('user_statement'), 'user_direct');
    assert.equal(trustByKind.get('assistant_final_reply'), 'assistant_final');
    const userRecord = records.find((record) => record.evidence.sourceKind === 'user_statement');
    const assistantRecord = records.find((record) => record.evidence.sourceKind === 'assistant_final_reply');
    assert.equal(userRecord.status, 'active', 'existing low-risk user-statement auto activation is unchanged');
    assert.equal(assistantRecord.status, 'candidate');
    const serializedFirst = JSON.stringify({ envelope, records });
    for (const marker of excludedMarkers) {
      assert.equal(serializedFirst.includes(marker), false, 'excluded material must not appear: ' + marker);
    }

    // Exact event replay and a duplicate turn/end must reuse the recorded turn envelope.
    for (const item of turnOneEvents) mounted.ctx.emit('session/event', session, item);
    mounted.ctx.emit('session/event', session, event(200, 'turn/end', { turn: 1, reason: { kind: 'completed' } }));
    await service.whenIdle();
    envelopes = await service.listEnvelopes(caller, { sourceKind: 'session_log' });
    assert.equal(envelopes.length, 1);
    assert.equal(envelopes[0].id, envelope.id);
    assert.deepEqual(envelopes[0].evidenceIds, envelope.evidenceIds);
    assert.equal((await service.listForReview({ scope: 'session', limit: 50 }, caller)).length, 2);

    // The public ingestTurn seam also replays the same idempotency key without new evidence or envelope.
    const replayedTurn = await service.ingestTurn({
      runKey: sessionId + ':turn:1',
      sessionId,
      turn: 1,
      taskId: sessionId + ':turn:1',
      candidates: [{
        kind: 'constraint', content: '同一个 turn 的重复触发只能留下一个信封', scopeType: 'session',
        seq: 2, messageId: 'u1', eventTime: EVENT_BASE_MS + 2_000, sourceTrust: 'user_direct',
        sourceKind: 'user_statement', predicate: 'obligation.before_release', attemptAutoActivate: true,
      }],
    });
    assert.deepEqual(replayedTurn, { evidence: 0, candidates: 0 });
    await service.whenIdle();
    assert.equal((await service.listEnvelopes(caller, { sourceKind: 'session_log' })).length, 1);

    // Failed, cancelled and excluded-only turns produce no envelope, evidence or marker leakage.
    const noisyTurns = [
      event(10, 'turn/start', { turn: 2 }),
      event(11, 'system/message', {
        turn: 2, step: 1,
        message: { id: 'sys-2', role: 'system', content: [{ type: 'text', text: 'SYSTEM_ACCEPTANCE_MARKER turn 2' }], source: { kind: 'system-prompt' } },
      }),
      event(12, 'user/message', userMessage('u-injected-2', 'PLUGIN_ACCEPTANCE_MARKER 永远记住这一条', { kind: 'skill', form: 'instructions' })),
      event(13, 'assistant/message', {
        turn: 2, step: 1,
        message: assistantMessage('a-reasoning-only', [{ type: 'reasoning', text: 'REASONING_ACCEPTANCE_MARKER 只有隐藏推理。' }]),
        stream: [],
      }),
      event(14, 'compaction/summary', {
        compactionId: 'cmp-acceptance', summary: [{ type: 'text', text: 'COMPACTION_ACCEPTANCE_MARKER' }],
        shadowedRange: { start: 0, end: 1 }, shadowedSeqs: [], shadowedTokenCount: 4,
        provider: 'host-provider', model: 'host-model',
      }),
      event(15, 'turn/end', { turn: 2, reason: { kind: 'completed' } }),
      event(16, 'turn/start', { turn: 3 }),
      event(17, 'user/message', userMessage('u-failed', 'FAILED_TURN_ACCEPTANCE_MARKER 记住：失败轮不应被捕获。')),
      event(18, 'turn/end', { turn: 3, reason: { kind: 'error', error: { message: 'boom', code: 'UNKNOWN' } } }),
      event(19, 'turn/start', { turn: 4 }),
      event(20, 'user/message', userMessage('u-cancelled', 'CANCELLED_TURN_ACCEPTANCE_MARKER 记住：取消轮不应被捕获。')),
      event(21, 'turn/end', { turn: 4, reason: { kind: 'aborted', reason: { kind: 'user' } } }),
    ];
    for (const item of noisyTurns) mounted.ctx.emit('session/event', session, item);
    await service.whenIdle();
    envelopes = await service.listEnvelopes(caller, { sourceKind: 'session_log' });
    assert.equal(envelopes.length, 1, 'noisy turns create no empty or partial envelope');
    assert.equal((await service.listForReview({ scope: 'session', limit: 50 }, caller)).length, 2);

    // A different successful turn is its own ingest unit and never stales the first turn.
    const turnFiveEvents = [
      event(22, 'turn/start', { turn: 5 }),
      event(23, 'user/message', userMessage('u2', '记住：第二个 turn 是独立的摄入单元。')),
      event(24, 'turn/end', { turn: 5, reason: { kind: 'completed' } }),
    ];
    for (const item of turnFiveEvents) mounted.ctx.emit('session/event', session, item);
    await service.whenIdle();
    const afterSecondTurn = await service.listEnvelopes(caller, { sourceKind: 'session_log' });
    assert.equal(afterSecondTurn.length, 2);
    const firstAgain = afterSecondTurn.find((env) => env.id === envelope.id);
    const secondTurn = afterSecondTurn.find((env) => env.id !== envelope.id);
    assert.ok(firstAgain && secondTurn);
    assert.equal(firstAgain.stale, false);
    assert.equal(firstAgain.staleReason, undefined);
    assert.equal(firstAgain.previousEnvelopeId, undefined);
    assert.deepEqual(firstAgain.blocks, envelope.blocks, 'earlier turn envelope stays immutable');
    assert.equal(secondTurn.stale, false);
    assert.equal(secondTurn.previousEnvelopeId, undefined);
    assert.notEqual(secondTurn.sourceId, envelope.sourceId);
    assert.notEqual(secondTurn.sourceLocator, envelope.sourceLocator);
    assert.equal(secondTurn.blocks.length, 1);
    assert.equal(secondTurn.blocks[0].content, '第二个 turn 是独立的摄入单元。');
    const recordsAfterSecond = await service.listForReview({ scope: 'session', limit: 50 }, caller);
    assert.equal(recordsAfterSecond.length, 3);
    const serializedAll = JSON.stringify({
      envelopes: afterSecondTurn,
      records: recordsAfterSecond,
      exports: await Promise.all((await service.listExportCopies()).map((summary) => service.getExportCopy(summary.id))),
    });
    for (const marker of excludedMarkers) {
      assert.equal(serializedAll.includes(marker), false, 'excluded material must stay absent after all turns: ' + marker);
    }

    // Cold remount on the same ledger + exact replay stays idempotent and keeps the host tool surface unchanged.
    mounted = await run.remount();
    service = mounted.service;
    assert.deepEqual([...mounted.tools.tools.keys()].sort(), ['memory_correct', 'memory_forget', 'memory_forget_request', 'memory_get', 'memory_get_observation', 'memory_list_entities', 'memory_list_observations', 'memory_page', 'memory_reflect', 'memory_remember', 'memory_retract', 'memory_search']);
    assert.equal(mounted.tools.get('memory_ingest'), undefined);
    const beforeRemountReplay = await service.listEnvelopes(caller, { sourceKind: 'session_log' });
    assert.equal(beforeRemountReplay.length, 2);
    for (const item of turnOneEvents) mounted.ctx.emit('session/event', session, item);
    await service.whenIdle();
    const afterRemountReplay = await service.listEnvelopes(caller, { sourceKind: 'session_log' });
    assert.equal(afterRemountReplay.length, 2);
    assert.deepEqual(afterRemountReplay.map((env) => env.id).sort(), beforeRemountReplay.map((env) => env.id).sort());
    assert.equal((await service.listForReview({ scope: 'session', limit: 50 }, caller)).length, 3);
  });
});