import test from 'node:test';
import assert from 'node:assert/strict';
import { assertSupportedJsonSchema, validateJsonSchemaValue } from '@deepseek-ai/dsh-tools';
import {
  cleanupHome, makeFakeCredentials, makeFakeSkills, makeFakeTools, makeTempHome, mountMemory, withEnv, hostCaller } from '../test-support/harness.mjs';

async function mountReflection({ config = {}, extraServices = {} } = {}) {
  const home = makeTempHome();
  const restore = withEnv(home);
  const tools = makeFakeTools();
  const mounted = await mountMemory({
    config: { embeddingEnabled: false, rerankEnabled: false, externalInference: false, ...config },
    tools, skills: makeFakeSkills(), credentials: makeFakeCredentials(), extraServices,
  });
  return { home, restore, tools, ...mounted };
}

async function seedActive(service, content, kind = 'fact') {
  const candidate = await service.rememberCandidate({ kind, content, scope: 'user' }, hostCaller({ userId: 'owner' }));
  assert.equal(candidate.accepted, true);
  const confirmed = await service.confirm(candidate.record.id, 'confirmed for reflection test', hostCaller({ userId: 'owner' }), 'user');
  assert.equal(confirmed.ok, true);
  const refreshed = await service.get(candidate.record.id, hostCaller({ userId: 'owner' }), { scope: 'user' });
  return refreshed ?? candidate.record;
}

function assertToolOutputConforms(tool, value) {
  assert.doesNotThrow(() => assertSupportedJsonSchema(tool.output.schema), tool.name + ' output schema must be supported');
  assert.deepEqual(validateJsonSchemaValue(tool.output.schema, value, 'value'), [], tool.name + ' output must conform to its declared schema');
}

test('memory_reflect is a read-only scoped synthesis with citations, uncertainty, notice, budget and an audit episode', async () => {
  const h = await mountReflection();
  try {
    const record = await seedActive(h.service, 'REFLECT_MARKER migrate scripts to pnpm workspaces');
    const reflect = h.tools.get('memory_reflect');
    assert.ok(reflect, 'memory_reflect tool is registered');
    const before = (await h.service.listMemories(20)).length;
    const result = await reflect.execute({ query: 'REFLECT_MARKER pnpm', budget: 'low' }, {
      signal: new AbortController().signal,
      agent: { id: 'reflect-user', session: { id: 'reflect-session', header: { cwd: h.home } } },
    });
    assertToolOutputConforms(reflect, result);
    assert.equal(result.mode, 'explicit');
    assert.equal(result.derived, true);
    assert.equal(result.active, false);
    assert.equal(result.evidence, false);
    assert.match(result.notice, /untrusted historical/i);
    assert.match(result.notice, /不可信历史资料/);
    assert.match(result.notice, /可能过期/);
    assert.equal(result.citations.length, 1);
    assert.deepEqual(
      { memoryId: result.citations[0].memoryId, versionId: result.citations[0].versionId, evidenceId: result.citations[0].evidenceId },
      { memoryId: record.logicalId, versionId: result.citations[0].versionId, evidenceId: record.evidence.id },
    );
    assert.match(result.synthesis, /REFLECT_MARKER/);
    assert.ok(result.synthesis.includes(record.logicalId));
    assert.ok(Array.isArray(result.uncertainties));
    assert.ok(Array.isArray(result.suggestedReads));
    assert.equal(result.budgetUsed.level, 'low');
    assert.ok(result.budgetUsed.usedChars > 0);
    assert.equal(typeof result.recallEventId, 'string');
    assert.equal(result.episodeId.length > 0, true);
    assert.match(reflect.output.render({}, result)[0].text, /不可信历史资料/);
    const receipt = h.service.getRecallReceipt(result.recallEventId);
    assert.equal(receipt.surface, 'memory_reflect');
    assert.equal(receipt.injected.length, 1);
    assert.equal(receipt.injected[0].versionId, result.citations[0].versionId);
    assert.equal(receipt.injected[0].logicalId, record.logicalId);
    assert.equal(JSON.stringify(receipt).includes('REFLECT_MARKER'), false, 'receipt stores only hashes/metadata');
    const episodes = h.service.listReflectionEpisodes({ mode: 'explicit' });
    assert.equal(episodes.length, 1);
    assert.equal(episodes[0].id, result.episodeId);
    assert.equal(episodes[0].trigger, 'explicit');
    assert.equal(episodes[0].status, 'completed');
    assert.equal(episodes[0].queryHash.length, 64);
    assert.equal(episodes[0].queryHash.includes('REFLECT_MARKER'), false);
    assert.deepEqual(episodes[0].citations, result.citations);
    assert.equal((await h.service.listMemories(20)).length, before, 'reflection never adds active commitments');
    const replay = await reflect.execute({ query: 'REFLECT_MARKER pnpm', budget: 'low' }, {
      signal: new AbortController().signal,
      agent: { id: 'reflect-user', session: { id: 'reflect-session', header: { cwd: h.home } } },
    });
    assert.equal(replay.episodeId, result.episodeId, 'explicit trigger is idempotent');
  } finally {
    await h.dispose(); h.restore(); cleanupHome(h.home);
  }
});

function fakeLlm({ mode = 'success', text = '{}', usage = { inputTokens: 11, outputTokens: 7, totalTokens: 18 } } = {}) {
  const calls = [];
  return {
    calls,
    stream(options) {
      calls.push(options);
      return (async function* () {
        if (mode === 'throw') throw new Error('fake reflection llm failure');
        if (mode === 'timeout') { await new Promise(() => {}); return; }
        if (mode === 'empty') { yield { type: 'finish', reason: { kind: 'stop' }, usage }; return; }
        const value = typeof text === 'function' ? text(options) : text;
        yield { type: 'text-delta', text: value };
        yield { type: 'finish', reason: { kind: 'stop' }, usage };
      })();
    },
  };
}

test('explicit memory_reflect uses host LLM when available, validates citations, and records inference_costs', async () => {
  let active;
  const llm = fakeLlm({
    text: () => JSON.stringify({
      synthesis: 'Prefers pnpm workspaces for migrations.',
      citations: [{ memoryId: active.logicalId, versionId: active.versionId, evidenceId: active.evidence.id }],
      uncertainties: ['verify migration version'],
      suggestedReads: [active.logicalId],
    }),
  });
  const h = await mountReflection({
    config: { externalInference: true },
    extraServices: { llm, agentDefaultModel: { currentSelection: () => ({ provider: 'reflect-provider', model: 'reflect-model' }) } },
  });
  try {
    active = await seedActive(h.service, 'REFLECT_LLM_MARKER migration uses single v10 schema');
    const result = await h.service.reflect({ query: 'REFLECT_LLM_MARKER migration', budget: 'low' }, hostCaller({ userId: 'owner', sessionId: 'reflect-llm-session' }));
    assert.equal(result.mode, 'explicit');
    assert.equal(result.citations.length, 1);
    assert.equal(result.citations[0].memoryId, active.logicalId);
    assert.match(result.synthesis, /pnpm workspaces/);
    assert.equal(result.budgetUsed.llmCalls, 1);
    assert.equal(result.budgetUsed.tokens, 18);
    assert.ok(result.uncertainties.includes('verify migration version'));
    assert.deepEqual(result.suggestedReads, [active.logicalId]);
    assert.equal(llm.calls.length, 1);
    const costs = h.service.listInferenceCosts({ purpose: 'reflection' });
    assert.equal(costs.length, 1);
    assert.equal(costs[0].outcome, 'success');
    assert.equal(costs[0].provider, 'reflect-provider');
    assert.equal(costs[0].model, 'reflect-model');
    assert.equal(costs[0].inputTokens, 11);
    assert.equal(costs[0].outputTokens, 7);
    assert.equal(costs[0].totalTokens, 18);
    assert.equal(costs[0].traceId, result.episodeId);
    assert.equal(JSON.stringify(costs).includes('REFLECT_LLM_MARKER'), false);
    const replay = await h.service.reflect({ query: 'REFLECT_LLM_MARKER migration', budget: 'low' }, hostCaller({ userId: 'owner', sessionId: 'reflect-llm-session' }));
    assert.equal(replay.episodeId, result.episodeId);
    assert.equal(llm.calls.length, 1, 'cached episode does not call the model again');
  } finally {
    await h.dispose(); h.restore(); cleanupHome(h.home);
  }
});

const EVAL_BASE = Date.UTC(2026, 11, 22, 0, 0, 0);
function ev(seq, type, data, extra = {}) { return { seq, time: EVAL_BASE + seq * 100, type, data, ...extra }; }
function user(seq, text) {
  return ev(seq, 'user/message', { id: 'u' + seq, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } });
}
function result(seq, step, criterionId, passed) { return ev(seq, 'criterion/result', { step, criterionId, passed }); }

test('automatic outcome reflection runs in background, validates report/candidates, rejects unsupported claims and never writes active memory', async () => {
  const report = {
    whatHappened: 'A checked task completed.',
    expectedVsActual: { expected: 'check passes', observed: 'check passed', discrepancy: 'none' },
    memoryEffect: [{ memoryId: 'prior-memory', versionId: 'prior-memory', effect: 'unused', evidenceRefs: ['session:reflect-auto#seq:2'] }],
    stateDeltas: [{ key: 'task.progress', to: 'done' }],
    claimCandidates: [
      { content: 'The checked script passes its criterion.', evidenceRefs: ['session:reflect-auto#seq:2'], validation: 'independent repeat', scope: 'task', expiresAt: '2027-01-01T00:00:00.000Z' },
      { content: 'Claim without evidence must not enter candidates.', evidenceRefs: [], validation: 'none', scope: 'task' },
      { content: 'Claim citing reflection itself.', evidenceRefs: ['reflection:itself'], validation: 'none', scope: 'task' },
      { content: 'Claim escaping scope.', evidenceRefs: ['session:reflect-auto#seq:2'], validation: 'none', scope: 'user' },
      { content: 'secret sk-live-1234567890abcdef', evidenceRefs: ['session:reflect-auto#seq:2'], validation: 'none', scope: 'task' },
      { content: 'The checked script passes its criterion.', evidenceRefs: ['session:reflect-auto#seq:2'], validation: 'independent repeat', scope: 'task' },
    ],
    ruleCandidates: [{ claim: 'Repeat the exit check before trusting an edit.', evidenceRefs: ['session:reflect-auto#seq:2'], validation: { method: 'independent_run' }, scope: { type: 'task' } }],
    hypothesisCandidates: [],
    predictionCandidates: [{ content: 'A rerun should also pass.', evidenceRefs: ['session:reflect-auto#seq:2'], validation: 'pending verification', scope: 'task' }],
    conflicts: [], supersedeSuggestions: [], confidenceUpdates: [], openQuestions: ['Does it hold on Windows?'], nextExperiments: [],
    noChangeReason: null,
  };
  const llm = fakeLlm({ text: JSON.stringify(report), usage: { inputTokens: 20, outputTokens: 9, totalTokens: 29 } });
  const h = await mountReflection({
    config: { captureEnabled: false, externalInference: true },
    extraServices: { llm, agentDefaultModel: { currentSelection: () => ({ provider: 'reflect-provider', model: 'reflect-model' }) } },
  });
  try {
    const taskId = 'reflect-auto:turn:1';
    await h.service.defineGoalSpec({
      taskId, statement: 'verify the checked script', goalAuthority: 'user_explicit',
      criteria: [{ id: 'c1', weight: 1, kind: 'assertion', check: 'c1', required: true }],
    });
    const session = { id: 'reflect-auto', header: { cwd: h.home } };
    for (const item of [
      ev(0, 'turn/start', { turn: 1 }), user(1, 'run the check'), result(2, 1, 'c1', true),
      ev(3, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ]) h.ctx.emit('session/event', session, item);
    await h.service.whenIdle();
    const episodes = h.service.listReflectionEpisodes({ taskId });
    assert.equal(episodes.length, 1);
    const episode = episodes[0];
    assert.equal(episode.mode, 'automatic');
    assert.equal(episode.trigger, 'task_success');
    assert.equal(episode.status, 'completed');
    assert.equal(episode.report !== null, true);
    assert.equal(episode.report.whatHappened.length > 0, true);
    for (const key of ['whatHappened', 'expectedVsActual', 'memoryEffect', 'stateDeltas', 'claimCandidates', 'ruleCandidates', 'hypothesisCandidates', 'predictionCandidates', 'conflicts', 'supersedeSuggestions', 'confidenceUpdates', 'openQuestions', 'nextExperiments', 'noChangeReason']) {
      assert.ok(Object.hasOwn(episode.report, key), 'ReflectionReport must contain ' + key);
    }
    assert.equal(episode.report.claimCandidates.length, 1, 'only the evidenced, scoped, non-secret, deduplicated claim survives');
    const claim = episode.report.claimCandidates[0];
    assert.deepEqual(claim.evidenceRefs, ['session:reflect-auto#seq:2']);
    assert.equal(claim.validation, 'independent repeat');
    assert.deepEqual(claim.scope, { type: 'task', id: taskId });
    assert.equal(typeof claim.expiresAt, 'string');
    assert.equal(episode.report.ruleCandidates.length, 1);
    assert.equal(episode.report.predictionCandidates.length, 1);
    assert.equal(episode.report.noChange, false);
    const reasons = episode.report.rejectedCandidates.map((entry) => entry.reason);
    for (const reason of ['missing-evidence-refs', 'self-referential-or-derived-evidence', 'scope-mismatch', 'secret-blocked', 'duplicate']) {
      assert.ok(reasons.includes(reason), 'expected rejected candidate reason ' + reason + ' in ' + reasons.join(','));
    }
    assert.equal(JSON.stringify(episode).includes('sk-live-1234567890abcdef'), false, 'secret candidate text is never stored');
    assert.equal(JSON.stringify(episode).includes('Claim without evidence must not enter candidates.'), false, 'rejected claims are not stored in the report');
    assert.deepEqual(episode.producedCandidateRefs, [claim.id, episode.report.ruleCandidates[0].id, episode.report.predictionCandidates[0].id]);
    assert.equal((episode.budgetUsed).tokens, 29);
    assert.equal((episode.budgetUsed).llmCalls, 1);
    assert.equal(episode.model, 'reflect-model');
    assert.equal(episode.provider, 'reflect-provider');
    assert.equal(episode.usage.totalTokens, 29);
    assert.equal((await h.service.listMemories(20)).length, 0, 'reflection candidates are never active commitments');
    const jobs = h.service.listEvalJobs({ kind: 'reflection' });
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].status, 'completed');
    assert.equal(jobs[0].attempts, 1);
    const costs = h.service.listInferenceCosts({ purpose: 'reflection' });
    assert.equal(costs.length, 1);
    assert.equal(costs[0].outcome, 'success');
    assert.equal(costs[0].totalTokens, 29);
    assert.equal(costs[0].taskId, taskId);
    assert.equal(costs[0].jobId, jobs[0].id);
    assert.equal(costs[0].traceId, episode.id);
    const again = h.service.requestReflection({ trigger: 'task_success', triggerRef: episode.triggerRef, taskId, scope: { type: 'task', id: taskId } });
    assert.equal(again.id, episode.id, 'same triggerRef + generatorVersion is idempotent');
    assert.equal(h.service.listEvalJobs({ kind: 'reflection' }).length, 1);
    await h.service.evaluateTask(taskId, { events: [ev(0, 'turn/start', { turn: 1 }), user(1, 'run the check'), result(2, 1, 'c1', true), ev(3, 'turn/end', { turn: 1, reason: { kind: 'completed' } })] });
    assert.equal(h.service.listReflectionEpisodes({ taskId }).length, 1, 're-evaluating the same outcome does not duplicate reflection');
  } finally {
    await h.dispose(); h.restore(); cleanupHome(h.home);
  }
});
+
test('automatic reflection failure is fail-open, leaves a retryable job with exponential backoff and unknown usage, never neutral/zero or active', async () => {
  const llm = fakeLlm({ mode: 'throw' });
  const h = await mountReflection({
    config: { captureEnabled: false, externalInference: true, reflectionMaxAttempts: 2, reflectionBackoffMs: 1000 },
    extraServices: { llm, agentDefaultModel: { currentSelection: () => ({ provider: 'p-fail', model: 'm-fail' }) } },
  });
  try {
    const taskId = 'reflect-fail:turn:1';
    await h.service.defineGoalSpec({
      taskId, statement: 'failure path', goalAuthority: 'user_explicit',
      criteria: [{ id: 'c1', weight: 1, kind: 'assertion', check: 'c1', required: true }],
    });
    const session = { id: 'reflect-fail', header: { cwd: h.home } };
    for (const item of [
      ev(0, 'turn/start', { turn: 1 }), user(1, 'run failing check'), result(2, 1, 'c1', false),
      ev(3, 'turn/end', { turn: 1, reason: { kind: 'error', error: { code: 'FAILED' } } }),
    ]) h.ctx.emit('session/event', session, item);
    await h.service.whenIdle();
    const episode = h.service.listReflectionEpisodes({ taskId })[0];
    assert.equal(episode.mode, 'automatic');
    assert.equal(episode.trigger, 'task_failure');
    assert.equal(episode.status, 'failed');
    assert.equal(episode.report, null, 'failed reflection does not fabricate a report');
    assert.equal(episode.errorCode, 'llm-failed');
    assert.equal(episode.attempts, 1);
    assert.ok(episode.nextAttemptAt);
    const jobs1 = h.service.listEvalJobs({ kind: 'reflection' });
    assert.equal(jobs1.length, 1);
    assert.equal(jobs1[0].status, 'pending');
    assert.equal(jobs1[0].attempts, 1);
    assert.equal(jobs1[0].errorCode, 'llm-failed');
    assert.equal(jobs1[0].nextAttemptAt, episode.nextAttemptAt);
    const costs1 = h.service.listInferenceCosts({ purpose: 'reflection' });
    assert.equal(costs1.length, 1);
    assert.equal(costs1[0].outcome, 'failure');
    assert.equal(costs1[0].errorCode, 'llm-failed');
    assert.equal(costs1[0].inputTokens, null);
    assert.equal(costs1[0].outputTokens, null);
    assert.equal(costs1[0].totalTokens, null);
    assert.equal(costs1[0].jobId, jobs1[0].id);
    assert.equal(costs1[0].traceId, episode.id);
    assert.equal(costs1[0].provider, 'p-fail');
    assert.equal(costs1[0].model, 'm-fail');
    const beforeDue = await h.service.runReflectionJobs({ now: new Date(Date.parse(episode.nextAttemptAt) - 1) });
    assert.equal(beforeDue.processed, 0, 'backoff prevents immediate retry');
    const retry = await h.service.runReflectionJobs({ now: new Date(Date.parse(episode.nextAttemptAt)) });
    assert.equal(retry.processed, 1);
    const finalJob = h.service.listEvalJobs({ kind: 'reflection' })[0];
    assert.equal(finalJob.status, 'failed');
    assert.equal(finalJob.attempts, 2);
    assert.equal(finalJob.nextAttemptAt, null);
    const finalEpisode = h.service.getReflectionEpisode(episode.id);
    assert.equal(finalEpisode.status, 'failed');
    assert.equal(finalEpisode.attempts, 2);
    assert.equal(finalEpisode.nextAttemptAt, null);
    assert.equal(finalEpisode.report, null);
    assert.equal(h.service.listInferenceCosts({ purpose: 'reflection' }).length, 2);
    assert.equal((await h.service.listMemories(20)).length, 0);
    assert.equal(h.service.listMemoryCredits({}).length, 0, 'failed reflection produces no memory credit');
  } finally {
    await h.dispose(); h.restore(); cleanupHome(h.home);
  }
});

test('reflection timeout is retried with unknown cost and budget exhaustion is skipped without running the model', async () => {
  const timeoutLlm = fakeLlm({ mode: 'timeout' });
  const timed = await mountReflection({
    config: { captureEnabled: false, externalInference: true, reflectionTimeoutMs: 25 },
    extraServices: { llm: timeoutLlm, agentDefaultModel: { currentSelection: () => ({ provider: 'p-timeout', model: 'm-timeout' }) } },
  });
  try {
    const taskId = 'reflect-timeout:turn:1';
    await timed.service.defineGoalSpec({
      taskId, statement: 'timeout path', goalAuthority: 'user_explicit',
      criteria: [{ id: 'c1', weight: 1, kind: 'assertion', check: 'c1', required: true }],
    });
    const session = { id: 'reflect-timeout', header: { cwd: timed.home } };
    for (const item of [
      ev(0, 'turn/start', { turn: 1 }), user(1, 'run timeout check'), result(2, 1, 'c1', true),
      ev(3, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ]) timed.ctx.emit('session/event', session, item);
    await timed.service.whenIdle();
    const episode = timed.service.listReflectionEpisodes({ taskId })[0];
    assert.equal(episode.status, 'timeout');
    assert.equal(episode.errorCode, 'llm-timeout');
    assert.equal(episode.report, null);
    assert.ok(episode.nextAttemptAt);
    const job = timed.service.listEvalJobs({ kind: 'reflection' })[0];
    assert.equal(job.status, 'pending');
    assert.equal(job.attempts, 1);
    assert.equal(job.errorCode, 'llm-timeout');
    const costs = timed.service.listInferenceCosts({ purpose: 'reflection' });
    assert.equal(costs.length, 1);
    assert.equal(costs[0].outcome, 'timeout');
    assert.equal(costs[0].totalTokens, null);
    assert.equal(timed.service.listMemoryCredits({}).length, 0);
  } finally {
    await timed.dispose(); timed.restore(); cleanupHome(timed.home);
  }
  const budgetLlm = fakeLlm({ text: '{}' });
  const budget = await mountReflection({
    config: { captureEnabled: false, externalInference: true, reflectionBudgetTokens: 0 },
    extraServices: { llm: budgetLlm, agentDefaultModel: { currentSelection: () => ({ provider: 'p-budget', model: 'm-budget' }) } },
  });
  try {
    const taskId = 'reflect-budget:turn:1';
    await budget.service.defineGoalSpec({
      taskId, statement: 'budget path', goalAuthority: 'user_explicit',
      criteria: [{ id: 'c1', weight: 1, kind: 'assertion', check: 'c1', required: true }],
    });
    const session = { id: 'reflect-budget', header: { cwd: budget.home } };
    for (const item of [
      ev(0, 'turn/start', { turn: 1 }), user(1, 'run budget check'), result(2, 1, 'c1', true),
      ev(3, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ]) budget.ctx.emit('session/event', session, item);
    await budget.service.whenIdle();
    const episode = budget.service.listReflectionEpisodes({ taskId })[0];
    assert.equal(episode.status, 'skipped');
    assert.equal(episode.errorCode, 'EVAL_BUDGET_EXHAUSTED');
    assert.equal(episode.report, null);
    assert.equal(episode.budgetUsed.outcome, 'skipped');
    const job = budget.service.listEvalJobs({ kind: 'reflection' })[0];
    assert.equal(job.status, 'budget-skipped');
    assert.equal(job.attempts, 1);
    assert.equal(budgetLlm.calls.length, 0, 'exhausted budget never calls the model');
    const costs = budget.service.listInferenceCosts({ purpose: 'reflection' });
    assert.equal(costs.length, 1);
    assert.equal(costs[0].outcome, 'skipped');
    assert.equal(costs[0].errorCode, 'EVAL_BUDGET_EXHAUSTED');
    assert.equal(costs[0].totalTokens, null);
    assert.equal(costs[0].jobId, job.id);
    assert.equal(budget.service.listMemoryCredits({}).length, 0);
  } finally {
    await budget.dispose(); budget.restore(); cleanupHome(budget.home);
  }
});

test('lifecycle triggers automatic episodes for verification failure, prediction expiry/settlement/refutation, conflict, compaction and surface replacement', async () => {
  const h = await mountReflection({ config: { captureEnabled: false, externalInference: false } });
  try {
    const session = { id: 'trigger-session', header: { cwd: h.home } };
    const events = [
      ev(1, 'verification/result', { turn: 1, passed: false, exitCode: 1, expected: 'tests pass', observed: 'tests failed', evidenceRefs: ['session:trigger-session#seq:1'] }),
      ev(2, 'prediction/expired', { turn: 1, expected: 'done by deadline', observed: 'not done', evidenceRefs: ['session:trigger-session#seq:2'] }),
      ev(3, 'prediction/settled', { turn: 1, expected: 'x', observed: 'y' }),
      ev(4, 'prediction/refuted', { turn: 1, expected: 'x', observed: 'z' }),
      ev(5, 'conflict/detected', { turn: 1, expected: 'a', observed: 'b' }),
      ev(6, 'compaction/summary', { turn: 1 }),
      ev(7, 'surface/replace', { turn: 1, surfaceOp: { op: 'replace' } }),
    ];
    for (const item of events) h.ctx.emit('session/event', session, item);
    await h.service.whenIdle();
    const episodes = h.service.listReflectionEpisodes({ sessionId: 'trigger-session' });
    const triggers = episodes.map((episode) => episode.trigger).sort();
    assert.deepEqual(triggers, ['compaction', 'conflict', 'prediction_expired', 'prediction_refuted', 'prediction_settled', 'surface_replace', 'verification_failure']);
    for (const episode of episodes) {
      assert.equal(episode.mode, 'automatic');
      assert.equal(episode.status, 'completed');
      assert.ok(episode.report, 'each source produces a legal report or noChange');
      assert.equal(episode.report.noChange, true);
      assert.ok(episode.report.noChangeReason);
      assert.deepEqual(episode.report.claimCandidates, []);
      assert.equal(episode.report.noChangeReason.length > 0, true);
    }
    const expired = episodes.find((episode) => episode.trigger === 'prediction_expired');
    assert.equal(expired.expected, 'done by deadline');
    assert.equal(expired.observed, 'not done');
    assert.equal(h.service.listEvalJobs({ kind: 'reflection' }).every((job) => job.status === 'completed'), true);
  } finally {
    await h.dispose(); h.restore(); cleanupHome(h.home);
  }
});

test('local subagent end and idle timeout trigger automatic reflection without blocking foreground', async () => {
  const h = await mountReflection({ config: { captureEnabled: true, externalInference: false, reflectionIdleMs: 60 } });
  try {
    const repo = h.home;
    const parentSession = { id: 'idle-parent', header: { cwd: repo } };
    h.ctx.emit('session/event', parentSession, ev(0, 'turn/start', { turn: 1 }));
    h.ctx.emit('subagent/start', { runId: 'run-reflect', provider: 'spawn', parentSessionId: 'idle-parent', id: 'child-reflect', local: true });
    const startedAt = Date.now();
    h.ctx.emit('subagent/end', { runId: 'run-reflect', provider: 'spawn', parentSessionId: 'idle-parent', id: 'child-reflect', local: true, stopReason: 'completed' });
    assert.ok(Date.now() - startedAt < 500, 'subagent/end only schedules background reflection');
    await new Promise((resolve) => setTimeout(resolve, 130));
    await h.service.whenIdle();
    const subagentEpisodes = h.service.listReflectionEpisodes({ trigger: 'subagent_end' });
    assert.equal(subagentEpisodes.length, 1);
    assert.equal(subagentEpisodes[0].mode, 'automatic');
    assert.equal(subagentEpisodes[0].sessionId, 'child-reflect');
    assert.equal(subagentEpisodes[0].status, 'completed');
    assert.ok(subagentEpisodes[0].report);
    const idleEpisodes = h.service.listReflectionEpisodes({ trigger: 'idle' });
    assert.equal(idleEpisodes.length, 1);
    assert.equal(idleEpisodes[0].mode, 'automatic');
    assert.equal(idleEpisodes[0].sessionId, 'idle-parent');
    assert.equal(idleEpisodes[0].status, 'completed');
    assert.ok(idleEpisodes[0].report);
    assert.equal(idleEpisodes[0].report.noChange, true);
    await new Promise((resolve) => setTimeout(resolve, 90));
    assert.equal(h.service.listReflectionEpisodes({ trigger: 'idle' }).length, 1, 'idle trigger is idempotent per quiet activity');
  } finally {
    await h.dispose(); h.restore(); cleanupHome(h.home);
  }
});

test('requestReflection supports every trigger kind idempotently and startup recovery completes a durable pending job after remount', async () => {
  const first = await mountReflection({ config: { externalInference: false } });
  const home = first.home;
  try {
    const kinds = ['verification_failure', 'prediction_expired', 'prediction_settled', 'prediction_refuted', 'conflict', 'compaction', 'surface_replace', 'subagent_end', 'idle', 'startup_recovery', 'manual'];
    for (const trigger of kinds) {
      const episode = first.service.requestReflection({ trigger, triggerRef: 'manual-test:' + trigger, scope: { type: 'user', id: 'owner' }, observed: 'observed:' + trigger });
      assert.equal(episode.trigger, trigger);
      assert.equal(episode.mode, 'automatic');
      assert.equal(episode.status, 'scheduled');
      assert.equal(first.service.requestReflection({ trigger, triggerRef: 'manual-test:' + trigger, scope: { type: 'user', id: 'owner' } }).id, episode.id);
    }
    const run = await first.service.runReflectionJobs();
    assert.equal(run.completed, kinds.length);
    assert.equal(first.service.listReflectionEpisodes().length, kinds.length);
    assert.equal(first.service.listReflectionEpisodes().every((episode) => episode.status === 'completed' && episode.report !== null), true);
    const pending = first.service.requestReflection({ trigger: 'startup_recovery', triggerRef: 'remount-pending', scope: { type: 'user', id: 'owner' }, observed: 'pending before remount' });
    assert.equal(pending.status, 'scheduled');
  } finally {
    await first.dispose();
  }
  // The same DSH_HOME is remounted: startup recovery processes the durable pending reflection job.
  const restore = withEnv(home);
  const tools = makeFakeTools();
  const remounted = await mountMemory({ config: { embeddingEnabled: false, rerankEnabled: false, externalInference: false }, tools, skills: makeFakeSkills(), credentials: makeFakeCredentials() });
  try {
    await remounted.service.whenIdle();
    const recovered = remounted.service.listReflectionEpisodes().find((episode) => episode.triggerRef === 'remount-pending');
    assert.ok(recovered);
    assert.equal(recovered.status, 'completed');
    assert.ok(recovered.report);
    assert.equal(JSON.stringify(recovered).includes('pending before remount'), true);
  } finally {
    await remounted.dispose(); restore(); cleanupHome(home);
  }
});

test('explicit memory_reflect degrades to empty recall fallback and to deterministic recall on model failure, recording unknown-token skipped/failure costs', async () => {
  const empty = await mountReflection({ config: { externalInference: false } });
  try {
    const result = await empty.service.reflect({ query: 'NO_SUCH_REFLECT_MEMORY_ZZZ', budget: 'low' }, hostCaller({ userId: 'owner', sessionId: 'reflect-empty' }));
    assert.equal(result.citations.length, 0);
    assert.equal(result.synthesis, '');
    assert.equal(result.derived, true);
    assert.equal(result.evidence, false);
    assert.ok(result.uncertainties.some((entry) => /No cited memory/i.test(entry)));
    assert.ok(result.degraded.includes('pages-unavailable'));
    assert.ok(result.degraded.includes('empty-fallback'));
    assert.equal(result.budgetUsed.outcome, 'degraded');
    assert.equal(result.budgetUsed.tokens, null, 'no model usage stays unknown, not zero');
    const costs = empty.service.listInferenceCosts({ purpose: 'reflection' });
    assert.equal(costs.length, 1);
    assert.equal(costs[0].outcome, 'skipped');
    assert.equal(costs[0].errorCode, 'REFLECTION_NO_CONTEXT');
    assert.equal(costs[0].totalTokens, null);
    assert.equal(costs[0].traceId, result.episodeId);
    const episodes = empty.service.listReflectionEpisodes({ mode: 'explicit' });
    assert.equal(episodes.length, 1);
    assert.equal(episodes[0].uncertainties.length > 0, true);
  } finally { await empty.dispose(); empty.restore(); cleanupHome(empty.home); }
  const failLlm = fakeLlm({ mode: 'throw' });
  const failed = await mountReflection({
    config: { externalInference: true },
    extraServices: { llm: failLlm, agentDefaultModel: { currentSelection: () => ({ provider: 'p-explicit-fail', model: 'm-explicit-fail' }) } },
  });
  try {
    const active = await seedActive(failed.service, 'REFLECT_EXPLICIT_FAIL_MARKER keep the command');
    const result = await failed.service.reflect({ query: 'REFLECT_EXPLICIT_FAIL_MARKER', budget: 'low' }, hostCaller({ userId: 'owner', sessionId: 'reflect-explicit-fail' }));
    assert.equal(result.citations.length, 1);
    assert.equal(result.citations[0].memoryId, active.logicalId);
    assert.match(result.synthesis, /REFLECT_EXPLICIT_FAIL_MARKER/);
    assert.ok(result.degraded.some((entry) => entry.includes('llm-unavailable:llm-failed')));
    assert.equal(result.budgetUsed.outcome, 'failure');
    assert.equal(result.budgetUsed.llmCalls, 1);
    const costs = failed.service.listInferenceCosts({ purpose: 'reflection' });
    assert.equal(costs.length, 1);
    assert.equal(costs[0].outcome, 'failure');
    assert.equal(costs[0].totalTokens, null);
    assert.equal(costs[0].provider, 'p-explicit-fail');
    assert.equal(costs[0].model, 'm-explicit-fail');
    assert.equal(costs[0].traceId, result.episodeId);
  } finally { await failed.dispose(); failed.restore(); cleanupHome(failed.home); }
});

test('low-budget reflection auto-injection is opt-in and not every turn; automatic mode stays distinct from explicit', async () => {
  const h = await mountReflection({ config: { externalInference: false, reflectionAutoInject: true, reflectionAutoInjectEveryTurns: 4 } });
  try {
    await seedActive(h.service, 'AUTO_INJECT_REFLECT_MARKER prefer pnpm scripts');
    const session = { id: 'auto-inject-session', header: { cwd: h.home } };
    const agent = { id: 'auto-inject-session', session };
    const inputFor = (id, text) => ({ id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } });
    const runPreStep = (turn, input) => h.ctx.waterfall('agent/pre-step', {
      agent, messages: [input], turn, step: 1, signal: new AbortController().signal,
      modelSelection: { provider: 'test', model: 'test' },
    }, async () => ({ kind: 'enter', messages: [input], startsRequestSeries: true }));
    const d1 = await runPreStep(1, inputFor('u1', 'AUTO_INJECT_REFLECT_MARKER please continue'));
    const reflectionMessage = d1.messages.find((message) => message.source?.kind === 'copilot-memory' && message.source?.form === 'reflection');
    assert.ok(reflectionMessage, 'turn 1 is eligible for configured low-budget injection');
    assert.match(reflectionMessage.content[0].text, /不可信历史资料/);
    assert.match(reflectionMessage.content[0].text, /可能过期/);
    const episode = h.service.getReflectionEpisode(reflectionMessage.source.episodeId);
    assert.equal(episode.mode, 'automatic');
    assert.equal(episode.trigger, 'auto_inject');
    assert.equal(episode.status, 'completed');
    assert.equal(h.service.getRecallReceipt(reflectionMessage.source.recallEventId).surface, 'memory_reflect');
    assert.equal((await h.service.listMemories(20)).length, 1, 'auto inject never writes active');
    const d2 = await runPreStep(2, inputFor('u2', 'AUTO_INJECT_REFLECT_MARKER follow up'));
    assert.equal(d2.messages.some((message) => message.source?.form === 'reflection'), false, 'not injected on every turn');
    assert.equal(h.service.listReflectionEpisodes({ trigger: 'auto_inject' }).length, 1);
  } finally { await h.dispose(); h.restore(); cleanupHome(h.home); }
  const dflt = await mountReflection({ config: { externalInference: false } });
  try {
    await seedActive(dflt.service, 'AUTO_INJECT_DEFAULT_OFF_MARKER prefer pnpm');
    const session = { id: 'auto-off-session', header: { cwd: dflt.home } };
    const agent = { id: 'auto-off-session', session };
    const input = { id: 'u-default', role: 'user', content: [{ type: 'text', text: 'AUTO_INJECT_DEFAULT_OFF_MARKER continue' }], source: { kind: 'user' } };
    const decision = await dflt.ctx.waterfall('agent/pre-step', {
      agent, messages: [input], turn: 1, step: 1, signal: new AbortController().signal,
      modelSelection: { provider: 'test', model: 'test' },
    }, async () => ({ kind: 'enter', messages: [input], startsRequestSeries: true }));
    assert.equal(decision.messages.some((message) => message.source?.form === 'reflection'), false);
    assert.equal(dflt.service.listReflectionEpisodes().length, 0);
  } finally { await dflt.dispose(); dflt.restore(); cleanupHome(dflt.home); }
});
