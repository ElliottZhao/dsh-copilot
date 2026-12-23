import './admit-provisioned-patch.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import {
  computeGaeBoundary,
  computeMemQPrior,
  computeReturnToGo,
  computeShapley,
  computeTdBoundary,
  computeUtilityEvaluation,
  estimateMonteCarlo,
  evaluatePavBoundary,
  returnToGoFromStepCosts,
  returnToGoFromTerminalUtility,
  shapeReturns,
} from '../dist/index.js';
import { join } from 'node:path';
import {
  cleanupHome, makeFakeCredentials, makeFakeSkills, makeFakeTools, makeTempHome, mountMemory, withEnv,
} from '../test-support/harness.mjs';

const BASE = Date.UTC(2026, 11, 22, 0, 0, 0);
function ev(seq, type, data, extra = {}) { return { seq, time: BASE + seq * 100, type, data, ...extra }; }
function user(seq, text) {
  return ev(seq, 'user/message', { id: 'u' + seq, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } });
}
function result(seq, step, criterionId, passed, extra = {}) {
  return ev(seq, 'criterion/result', { step, criterionId, passed, ...extra });
}
function toolCall(seq, step, callId, command) {
  return ev(seq, 'tool/call', { step, callId, name: 'run_command', arguments: JSON.stringify({ command }), command });
}
function toolResult(seq, step, callId, text, extra = {}) {
  return ev(seq, 'tool/result', {
    step, ...extra,
    message: { id: 't' + seq, role: 'tool', toolCallId: callId, content: [{ type: 'text', text }], source: { kind: 'tool', callId } },
  });
}
async function mountEval({ config = {}, extraServices = {} } = {}) {
  const home = makeTempHome();
  const restore = withEnv(home);
  const projectDir = join(home, 'repo');
  mkdirSync(join(projectDir, '.git'), { recursive: true });
  const mounted = await mountMemory({
    config: { embeddingEnabled: false, rerankEnabled: false, externalInference: false, ...config },
    tools: makeFakeTools(), skills: makeFakeSkills(), credentials: makeFakeCredentials(), extraServices,
  });
  return { home, restore, projectDir, ...mounted };
}
function emitAll(ctx, session, events) { for (const item of events) ctx.emit('session/event', session, item); }
function fakeLlm({ mode = 'success', text = '[]', usage = { inputTokens: 10, outputTokens: 7, totalTokens: 17 } } = {}) {
  const calls = [];
  return {
    calls,
    stream(options) {
      calls.push(options);
      return (async function* () {
        if (mode === 'throw') throw new Error('fake llm failure');
        if (mode === 'timeout') { await new Promise(() => {}); return; }
        yield { type: 'text-delta', text };
        yield { type: 'finish', reason: { kind: 'stop' }, usage };
      })();
    },
  };
}

test('eval_jobs: background enqueue is non-blocking/idempotent; failure backoff, lease expiry, timeout and budget skip are structured', async () => {
  const h = await mountEval();
  try {
    // Background turn/end scheduling returns immediately and writes the job/trajectory asynchronously.
    await h.service.defineGoalSpec({
      taskId: 'bg:turn:1', statement: 'background', goalAuthority: 'user_explicit',
      criteria: [{ id: 'c1', weight: 1, kind: 'assertion', check: 'c1' }],
    });
    const bgSession = { id: 'bg', header: { cwd: h.projectDir } };
    h.ctx.emit('session/event', bgSession, ev(0, 'turn/start', { turn: 1 }));
    h.ctx.emit('session/event', bgSession, user(1, 'background'));
    h.ctx.emit('session/event', bgSession, result(2, 1, 'c1', true));
    h.ctx.emit('session/event', bgSession, ev(3, 'turn/end', { turn: 1, reason: { kind: 'completed' } }));
    const immediate = h.service.listEvalJobs({ taskId: 'bg:turn:1' });
    assert.equal(immediate.length, 0, 'turn/end listener must not write synchronously');
    await h.service.whenIdle();
    const bgJobs = h.service.listEvalJobs({ taskId: 'bg:turn:1' });
    assert.equal(bgJobs.length, 1);
    assert.equal(bgJobs[0].status, 'completed');
    assert.equal(bgJobs[0].attempts, 1);
    assert.equal(h.service.getTaskEvaluation('bg:turn:1').progressStates.at(-1).criterionScores[0].passed, true);
    const bgRuns = h.service.listEvaluationRuns({ taskId: 'bg:turn:1' });
    assert.equal(bgRuns.length, 1);
    assert.equal(bgRuns[0].status, 'completed');
    assert.equal(bgRuns[0].jobId, bgJobs[0].id);
    assert.equal(bgRuns[0].attempt, 1);

    const a = await h.service.enqueueEvalJob({ jobKey: 'idem-job', kind: 'turn_evaluation', taskId: 'idem:turn:1', sessionId: 'idem', turn: 1 });
    const b = await h.service.enqueueEvalJob({ jobKey: 'idem-job', kind: 'turn_evaluation', taskId: 'idem:turn:1', sessionId: 'idem', turn: 1 });
    assert.equal(a.id, b.id);
    assert.equal(h.service.listEvalJobs({ taskId: 'idem:turn:1' }).length, 1);

    // Failure retries with exponential backoff and eventually becomes terminal failed; never fills 0/neutral.
    const failedJob = await h.service.enqueueEvalJob({ jobKey: 'jfail', kind: 'turn_evaluation', taskId: 'missing:turn:9', sessionId: 'missing', turn: 9, maxAttempts: 2 });
    const rep1 = await h.service.runEvalJobs({ now: new Date(BASE), timeoutMs: 100 });
    assert.ok(rep1.processed >= 1);
    assert.ok(rep1.failed >= 1);
    const after1 = h.service.getEvalJob(failedJob.id);
    assert.equal(after1.status, 'pending');
    assert.equal(after1.attempts, 1);
    assert.equal(after1.errorCode, 'EVALUATION_EVENTS_UNAVAILABLE');
    assert.equal(after1.nextAttemptAt, new Date(BASE + 1000).toISOString());
    assert.equal(after1.leaseUntil, null);
    const runs1 = h.service.listEvaluationRuns({ jobId: failedJob.id });
    assert.equal(runs1.length, 1);
    assert.equal(runs1[0].status, 'failed');
    assert.equal(runs1[0].errorCode, 'EVALUATION_EVENTS_UNAVAILABLE');
    assert.equal(runs1[0].attempt, 1);
    const notDue = await h.service.runEvalJobs({ now: new Date(BASE + 500) });
    assert.equal(notDue.processed, 0);
    const rep2 = await h.service.runEvalJobs({ now: new Date(BASE + 1000) });
    assert.ok(rep2.failed >= 1);
    const after2 = h.service.getEvalJob(failedJob.id);
    assert.equal(after2.status, 'failed');
    assert.equal(after2.attempts, 2);
    assert.equal(after2.nextAttemptAt, null);
    assert.equal(after2.leaseUntil, null);
    assert.equal(h.service.listEvaluationRuns({ jobId: failedJob.id }).length, 2);
    assert.equal(h.service.getTaskEvaluation('missing:turn:9').trajectoryAssessment, null, 'failed attempts never fabricate assessment rows');

    // Lease expiry reclaims the job and increments attempts.
    const leaseJob = await h.service.enqueueEvalJob({ jobKey: 'jlease', kind: 'turn_evaluation', taskId: 'lease:turn:1', sessionId: 'lease', turn: 1, maxAttempts: 3 });
    const claimed = await h.service.claimNextEvalJob({ now: new Date(BASE + 2000), leaseMs: 1000 });
    assert.equal(claimed.id, leaseJob.id);
    assert.equal(claimed.status, 'leased');
    assert.equal(claimed.attempts, 1);
    assert.equal(claimed.leaseUntil, new Date(BASE + 3000).toISOString());
    const duringLease = await h.service.runEvalJobs({ now: new Date(BASE + 2500) });
    assert.equal(duringLease.processed, 0, 'a live lease is not stolen');
    const afterLease = await h.service.runEvalJobs({ now: new Date(BASE + 3001) });
    assert.ok(afterLease.processed >= 1);
    const reclaimed = h.service.getEvalJob(leaseJob.id);
    assert.equal(reclaimed.attempts, 2);
    assert.equal(reclaimed.status, 'pending');
    assert.equal(reclaimed.leaseUntil, null);
    assert.equal(reclaimed.errorCode, 'EVALUATION_EVENTS_UNAVAILABLE');

    // Timeout is distinct from failure, retried, and terminal timeout when attempts exhausted.
    const th = await mountEval({ extraServices: { sessionQuery: { readSession() { return new Promise(() => {}); } } } });
    try {
      const timeoutJob = await th.service.enqueueEvalJob({ jobKey: 'jtimeout', kind: 'turn_evaluation', taskId: 'slow:turn:1', sessionId: 'slow', turn: 1, maxAttempts: 2 });
      const slow1 = await th.service.runEvalJobs({ now: new Date(BASE + 10_000), timeoutMs: 20 });
      assert.ok(slow1.timeout >= 1);
      const afterTimeout = th.service.getEvalJob(timeoutJob.id);
      assert.equal(afterTimeout.status, 'pending');
      assert.equal(afterTimeout.attempts, 1);
      assert.equal(afterTimeout.errorCode, 'EVAL_TIMEOUT');
      const timeoutRuns = th.service.listEvaluationRuns({ jobId: timeoutJob.id });
      assert.equal(timeoutRuns[0].status, 'timeout');
      assert.equal(timeoutRuns[0].errorCode, 'EVAL_TIMEOUT');
      const slow2 = await th.service.runEvalJobs({ now: new Date(BASE + 11_000), timeoutMs: 20 });
      assert.ok(slow2.timeout >= 1);
      const afterTimeout2 = th.service.getEvalJob(timeoutJob.id);
      assert.equal(afterTimeout2.status, 'timeout');
      assert.equal(afterTimeout2.errorCode, 'EVAL_TIMEOUT');
      assert.equal(afterTimeout2.nextAttemptAt, null);
    } finally { await th.dispose(); th.restore(); cleanupHome(th.home); }

    // Budget exhaustion is budget-skipped only; no trajectory/outcome and no neutral/zero fabricated.
    const budgetJob = await h.service.enqueueEvalJob({
      jobKey: 'jbudget', kind: 'turn_evaluation', taskId: 'budget:turn:1', sessionId: 'budget', turn: 1,
      budgetTokens: 5, payload: { estimatedTokens: 6 },
    });
    const budgetRun = await h.service.runEvalJobs({ now: new Date(BASE + 20_000) });
    assert.ok(budgetRun.budgetSkipped >= 1);
    const skippedJob = h.service.getEvalJob(budgetJob.id);
    assert.equal(skippedJob.status, 'budget-skipped');
    assert.equal(skippedJob.errorCode, 'EVAL_BUDGET_EXHAUSTED');
    assert.equal(skippedJob.attempts, 1);
    const budgetEval = h.service.getTaskEvaluation('budget:turn:1');
    assert.equal(budgetEval.trajectoryAssessment, null);
    assert.equal(budgetEval.outcomeClass, null);
    const budgetRuns = h.service.listEvaluationRuns({ jobId: budgetJob.id });
    assert.equal(budgetRuns[0].status, 'budget-skipped');
    assert.equal(budgetRuns[0].errorCode, 'EVAL_BUDGET_EXHAUSTED');
  } finally { await h.dispose(); h.restore(); cleanupHome(h.home); }
});

test('inference_costs records success/failure/skipped with unknown tokens null and mutually exclusive purpose summaries', async () => {
  // Success from the real background LLM extraction path.
  const okLlm = fakeLlm();
  const ok = await mountEval({ config: { externalInference: true }, extraServices: { llm: okLlm } });
  try {
    const session = {
      id: 'cost-ok', header: { cwd: ok.projectDir },
      requestHeader: () => ({ config: { provider: 'test-provider', model: 'test-model' } }),
    };
    emitAll(ok.ctx, session, [
      ev(0, 'turn/start', { turn: 1 }), user(1, 'REMEMBER_COST_MARKER 记住：偏好使用 pnpm。'),
      ev(2, 'assistant/message', { turn: 1, step: 1, message: { id: 'a1', role: 'assistant', content: [{ type: 'text', text: '好的。' }], source: { kind: 'model', provider: 'test-provider', model: 'test-model' } } }),
      ev(3, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ]);
    await ok.service.whenIdle();
    assert.equal(okLlm.calls.length, 1);
    const costs = ok.service.listInferenceCosts({ purpose: 'extraction' });
    assert.equal(costs.length, 1);
    assert.equal(costs[0].outcome, 'success');
    assert.equal(costs[0].provider, 'test-provider');
    assert.equal(costs[0].model, 'test-model');
    assert.equal(costs[0].inputTokens, 10);
    assert.equal(costs[0].outputTokens, 7);
    assert.equal(costs[0].totalTokens, 17);
    assert.equal(costs[0].taskId, 'cost-ok:turn:1');
    assert.equal(costs[0].sessionId, 'cost-ok');
    assert.equal(costs[0].turn, 1);
    assert.equal(JSON.stringify(costs).includes('REMEMBER_COST_MARKER'), false, 'cost rows never store prompt/content text');
    const summary = ok.service.getInferenceCostSummary();
    assert.equal(summary.totalRows, 1);
    assert.equal(summary.totalTokens, 17);
    assert.equal(summary.byPurpose.extraction.rows, 1);
    assert.equal(summary.unknownTokenRows, 0);
  } finally { await ok.dispose(); ok.restore(); cleanupHome(ok.home); }

  // Failure: no usage is unknown (null), never 0.
  const failLlm = fakeLlm({ mode: 'throw' });
  const fail = await mountEval({ config: { externalInference: true }, extraServices: { llm: failLlm } });
  try {
    const session = { id: 'cost-fail', header: { cwd: fail.projectDir }, requestHeader: () => ({ config: { provider: 'p', model: 'm' } }) };
    emitAll(fail.ctx, session, [
      ev(0, 'turn/start', { turn: 1 }), user(1, '记住：失败也要记成本但不填 0。'),
      ev(2, 'assistant/message', { turn: 1, step: 1, message: { id: 'a1', role: 'assistant', content: [{ type: 'text', text: '好。' }], source: { kind: 'model', provider: 'p', model: 'm' } } }),
      ev(3, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ]);
    await fail.service.whenIdle();
    const rows = fail.service.listInferenceCosts({ purpose: 'extraction' });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].outcome, 'failure');
    assert.equal(rows[0].errorCode, 'llm-failed');
    assert.equal(rows[0].inputTokens, null);
    assert.equal(rows[0].outputTokens, null);
    assert.equal(rows[0].totalTokens, null);
    assert.equal(rows[0].totalTokens === 0, false);
    assert.equal(rows[0].taskId, 'cost-fail:turn:1');
    const summary = fail.service.getInferenceCostSummary();
    assert.equal(summary.unknownTokenRows, 1);
    assert.equal(summary.failedOrSkippedRows, 1);
    assert.equal(summary.totalTokens, 0, 'unknown tokens contribute no numeric amount');
  } finally { await fail.dispose(); fail.restore(); cleanupHome(fail.home); }

  // Skipped because external inference is disabled: separate outcome row with unset usage.
  const skipLlm = fakeLlm();
  const skip = await mountEval({ config: { externalInference: false }, extraServices: { llm: skipLlm } });
  try {
    const session = { id: 'cost-skip', header: { cwd: skip.projectDir }, requestHeader: () => ({ config: { provider: 'p', model: 'm' } }) };
    emitAll(skip.ctx, session, [
      ev(0, 'turn/start', { turn: 1 }), user(1, '记住：外部推断关闭时只记录跳过。'),
      ev(2, 'assistant/message', { turn: 1, step: 1, message: { id: 'a1', role: 'assistant', content: [{ type: 'text', text: '好。' }], source: { kind: 'model', provider: 'p', model: 'm' } } }),
      ev(3, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ]);
    await skip.service.whenIdle();
    const rows = skip.service.listInferenceCosts({ purpose: 'extraction' });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].outcome, 'skipped');
    assert.equal(rows[0].errorCode, 'llm-external-inference-off');
    assert.equal(rows[0].totalTokens, null);
    assert.equal(skip.service.getInferenceCostSummary().byOutcome.skipped.rows, 1);
  } finally { await skip.dispose(); skip.restore(); cleanupHome(skip.home); }

  // Manual evaluation cost rows, job budget linkage and trace filters.
  const manual = await mountEval();
  try {
    const job = await manual.service.enqueueEvalJob({
      jobKey: 'cost-budget', kind: 'turn_evaluation', taskId: 'cost-job:turn:1', sessionId: 'cost-job', turn: 1,
      budgetTokens: 10, payload: { estimatedTokens: 1 },
    });
    const linked = manual.service.recordInferenceCost({
      purpose: 'evaluation', provider: 'p', model: 'm', inputTokens: 5, outputTokens: 6, totalTokens: 11,
      latencyMs: 12.4, outcome: 'success', taskId: 'cost-job:turn:1', traceId: 'trace-eval', jobId: job.id,
    });
    assert.equal(linked.totalTokens, 11);
    assert.equal(manual.service.getEvalJob(job.id).usedTokens, 11, 'known job usage accumulates');
    const unknown = manual.service.recordInferenceCost({ purpose: 'evaluation', outcome: 'failure', errorCode: 'EVAL_TIMEOUT', taskId: 'manual-cost' });
    assert.equal(unknown.inputTokens, null);
    assert.equal(unknown.outputTokens, null);
    assert.equal(unknown.totalTokens, null);
    assert.equal(unknown.latencyMs, null);
    const skippedManual = manual.service.recordInferenceCost({ purpose: 'reflection', outcome: 'skipped', errorCode: 'BUDGET_SKIPPED', taskId: 'manual-cost' });
    assert.equal(skippedManual.totalTokens, null);
    const manualSummary = manual.service.getInferenceCostSummary({ taskId: 'manual-cost' });
    assert.equal(manualSummary.totalRows, 2);
    assert.equal(manualSummary.byPurpose.evaluation.rows, 1);
    assert.equal(manualSummary.byPurpose.reflection.rows, 1);
    assert.equal(manualSummary.byPurpose.evaluation.failures, 1);
    assert.equal(manualSummary.byPurpose.reflection.skipped, 1);
    assert.equal(manualSummary.unknownTokenRows, 2);
    assert.equal(manualSummary.failedOrSkippedRows, 2);
    const byTrace = manual.service.listInferenceCosts({ traceId: 'trace-eval' });
    assert.equal(byTrace.length, 1);
    // Budget already exhausted by the linked evaluation cost -> job is budget-skipped, nothing fabricated.
    const run = await manual.service.runEvalJobs({ now: new Date(BASE) });
    assert.ok(run.budgetSkipped >= 1);
    assert.equal(manual.service.getEvalJob(job.id).status, 'budget-skipped');
    assert.equal(manual.service.listEvaluationRuns({ jobId: job.id })[0].status, 'budget-skipped');
  } finally { await manual.dispose(); manual.restore(); cleanupHome(manual.home); }
});

test('strategy_assessments boundaries: MC, TD, GAE, PAV, MemQ, Shapley and U/J/V/calibration separation', async () => {
  const h = await mountEval();
  try {
    // MC reports N/variance/CI and never claims actual-action causality.
    const mc = await h.service.assessStrategy({ taskId: 'strategy-mc', estimator: 'MC', returns: [1, 3, 2], horizon: 3 });
    assert.equal(mc.status, 'estimated');
    assert.equal(mc.n, 3);
    assert.equal(mc.horizon, 3);
    assert.ok(mc.se > 0);
    assert.ok(mc.ci.low < 2 && mc.ci.high > 2);
    assert.equal(mc.observed.mean, 2);
    assert.equal(mc.causalClaim, false);
    assert.match(mc.identifiability, /not_action_cause|not_causal/);
    assert.equal(mc.utility, null);
    assert.equal(mc.strategyValue, null);
    assert.equal(mc.stateValue, null);
    assert.equal(mc.calibration, null);
    const mc1 = await h.service.assessStrategy({ taskId: 'strategy-mc', estimator: 'MC', returns: [5] });
    assert.equal(mc1.status, 'insufficient-sample');
    assert.equal(mc1.se, null);
    assert.equal(mc1.ci, null);

    // TD/GAE require a reliable critic, zero terminal value, and bootstrap+censor on truncation.
    const tdNoCritic = await h.service.assessStrategy({ taskId: 'strategy-td', estimator: 'TD', rewards: [1, 1], gamma: 0.9 });
    assert.equal(tdNoCritic.status, 'unknown');
    assert.equal(tdNoCritic.observed, null);
    assert.equal(tdNoCritic.advantage, null);
    const gaeNoCritic = await h.service.assessStrategy({ taskId: 'strategy-td', estimator: 'GAE', rewards: [1, 1], gamma: 0.9, lambda: 0.95 });
    assert.equal(gaeNoCritic.status, 'unknown');
    const td = await h.service.assessStrategy({
      taskId: 'strategy-td', estimator: 'TD', rewards: [1, 1], gamma: 0.5,
      critic: { reliable: true, values: [0.2, 0.4] }, terminalValue: 0,
    });
    assert.equal(td.status, 'estimated');
    assert.equal(td.observed.censored, false);
    assert.deepEqual(td.observed.targets, [1 + 0.5 * 0.4, 1]);
    assert.equal(td.causalClaim, false);
    const tdBadTerminal = await h.service.assessStrategy({
      taskId: 'strategy-td', estimator: 'TD', rewards: [1], gamma: 0.9,
      critic: { reliable: true, values: [0.2] }, terminalValue: 0.5,
    });
    assert.equal(tdBadTerminal.status, 'invalid');
    assert.equal(tdBadTerminal.observed, null);
    const tdTruncatedBad = await h.service.assessStrategy({
      taskId: 'strategy-td', estimator: 'TD', rewards: [1], gamma: 0.9,
      critic: { reliable: true, values: [0.2] }, terminalValue: 0.5, truncated: true,
    });
    assert.equal(tdTruncatedBad.status, 'unknown', 'truncation requires explicit bootstrap value');
    const tdTruncated = await h.service.assessStrategy({
      taskId: 'strategy-td', estimator: 'TD', rewards: [1], gamma: 0.9,
      critic: { reliable: true, values: [0.2] }, truncated: true, bootstrapValue: 0.3,
    });
    assert.equal(tdTruncated.status, 'estimated');
    assert.equal(tdTruncated.observed.censored, true);
    assert.deepEqual(tdTruncated.observed.targets, [1 + 0.9 * 0.3]);
    const gae = await h.service.assessStrategy({
      taskId: 'strategy-td', estimator: 'GAE', rewards: [1, 1], gamma: 0.5, lambda: 0.5,
      critic: { reliable: true, values: [0.2, 0.4] }, terminalValue: 0,
    });
    assert.equal(gae.status, 'estimated');
    assert.equal(gae.observed.advantages.length, 2);
    assert.equal(gae.observed.censored, false);
    assert.equal(gae.causalClaim, false);

    // PAV needs deterministic dynamics, gamma=1 and a prover value function; values are not truth/causal.
    const pavMissing = await h.service.assessStrategy({ taskId: 'strategy-pav', estimator: 'PAV', gamma: 1 });
    assert.equal(pavMissing.status, 'unknown');
    const pavGamma = await h.service.assessStrategy({
      taskId: 'strategy-pav', estimator: 'PAV', gamma: 2,
      critic: { reliable: true, deterministic: true, proverValues: [1, 2, 4] },
    });
    assert.equal(pavGamma.status, 'unknown');
    const pavNonDet = await h.service.assessStrategy({
      taskId: 'strategy-pav', estimator: 'PAV', gamma: 1,
      critic: { reliable: true, deterministic: false, proverValues: [1, 2, 4] },
    });
    assert.equal(pavNonDet.status, 'unknown');
    const pav = await h.service.assessStrategy({
      taskId: 'strategy-pav', estimator: 'PAV', gamma: 1,
      critic: { reliable: true, deterministic: true, proverValues: [1, 2, 4] },
    });
    assert.equal(pav.status, 'estimated');
    assert.deepEqual(pav.observed.differences, [1, 2]);
    assert.equal(pav.causalClaim, false);
    assert.match(pav.identifiability, /not_truth_or_causality/);

    // MemQ is an exposure-DAG ranking prior normalized by (gamma*lambda)^depth, never use/credit.
    const memq = await h.service.assessStrategy({
      taskId: 'strategy-memq', estimator: 'MemQ', depths: [0, 1, 2], exposureRewards: [1, 1, 1], gamma: 0.5, lambda: 1,
    });
    assert.equal(memq.status, 'estimated');
    const weights = memq.observed.weights;
    assert.ok(Math.abs(weights.reduce((sum, value) => sum + value, 0) - 1) < 1e-12);
    assert.ok(weights[0] > weights[1] && weights[1] > weights[2]);
    assert.equal(memq.observed.creditEligible, false);
    assert.equal(memq.observed.promotionEligible, false);
    assert.equal(memq.creditEligible, undefined);
    assert.equal(memq.causalClaim, false);
    assert.equal(memq.utility, null);
    const memqMissingReward = await h.service.assessStrategy({ taskId: 'strategy-memq', estimator: 'MemQ', depths: [0, 1], gamma: 0.9, lambda: 1 });
    assert.equal(memqMissingReward.status, 'unknown');
    assert.equal(memqMissingReward.observed, null);

    // Shapley is exact offline coalition attribution over a pre-registered value function.
    const coalitions = { '': 0, A: 1, B: 2, C: 3, 'A,B': 4, 'A,C': 5, 'B,C': 6, 'A,B,C': 8 };
    const notPrereg = await h.service.assessStrategy({ taskId: 'strategy-shapley', estimator: 'Shapley', players: ['A', 'B', 'C'], coalitionValues: coalitions, offline: true });
    assert.equal(notPrereg.status, 'unknown');
    const online = await h.service.assessStrategy({ taskId: 'strategy-shapley', estimator: 'Shapley', players: ['A', 'B', 'C'], coalitionValues: coalitions, preregistered: true, offline: false });
    assert.equal(online.status, 'unknown');
    const missing = await h.service.assessStrategy({ taskId: 'strategy-shapley', estimator: 'Shapley', players: ['A', 'B'], coalitionValues: { '': 0, A: 1 }, preregistered: true, offline: true });
    assert.equal(missing.status, 'unknown');
    const shapley = await h.service.assessStrategy({ taskId: 'strategy-shapley', estimator: 'Shapley', players: ['A', 'B', 'C'], coalitionValues: coalitions, preregistered: true, offline: true });
    assert.equal(shapley.status, 'estimated');
    assert.ok(Math.abs(shapley.observed.efficiencyGap) < 1e-12);
    const shapSum = Object.values(shapley.observed.values).reduce((sum, value) => sum + value, 0);
    assert.ok(Math.abs(shapSum - 8) < 1e-12);
    assert.equal(shapley.observed.offlineOnly, true);
    assert.equal(shapley.causalClaim, false);
    assert.match(shapley.identifiability, /not_single_cause/);

    const stored = h.service.listStrategyAssessments('strategy-shapley');
    assert.equal(stored.length, 4);
    for (const record of stored) {
      for (const key of ['estimator', 'baseline', 'horizon', 'n', 'se', 'ci', 'identifiability', 'status', 'utility', 'strategyValue', 'stateValue', 'advantage', 'calibration']) {
        assert.ok(Object.hasOwn(record, key), 'strategy assessment exposes field ' + key);
      }
    }
    // Pure helper boundaries also match the service behavior.
    assert.equal(estimateMonteCarlo([]).status, 'unknown');
    assert.equal(computeTdBoundary({ taskId: 'x', estimator: 'TD', rewards: [1], critic: { reliable: false } }).status, 'unknown');
    assert.equal(computeGaeBoundary({ taskId: 'x', estimator: 'GAE', rewards: [1] }).status, 'unknown');
    assert.equal(evaluatePavBoundary({ taskId: 'x', estimator: 'PAV', gamma: 2 }).status, 'unknown');
    assert.equal(computeMemQPrior({ depths: [0], exposureRewards: [1], gamma: 1.5 }).status, 'invalid');
    assert.equal(computeShapley({ players: ['A'], coalitionValues: { '': 0, A: 1 }, preregistered: true, offline: true }).status, 'estimated');
  } finally { await h.dispose(); h.restore(); cleanupHome(h.home); }
});

test('strategy utility: U/J/V/calibration separated, vector fallback, overrun not clipped, irreversible harm veto, tokens unknown', async () => {
  // Pure return/shaping identities.
  const base = returnToGoFromTerminalUtility(7, 3, 0.5);
  assert.deepEqual(base.baseReturns, [0, 0, 7]);
  assert.deepEqual(base.returnToGo, [7 * 0.25, 7 * 0.5, 7]);
  assert.deepEqual(computeReturnToGo([0, 0, 7], 0.5), base.returnToGo);
  const stepCosts = returnToGoFromStepCosts({ stepCosts: [1, 2], lambdaCost: 0.5, terminalY: 1, lambdaHarm: 1, terminalHarm: 2, gamma: 0.5 });
  assert.deepEqual(stepCosts.baseReturns, [-0.5, -1, -1]);
  assert.deepEqual(stepCosts.returnToGo, [-0.5 + 0.5 * -1 + 0.25 * -1, -1 + 0.5 * -1, -1]);
  const shaped = shapeReturns([0, 0, 10], [1, 2, 3], 1);
  assert.deepEqual(shaped.baseReturnToGo, [10, 10, 10]);
  assert.deepEqual(shaped.shapedReturns, [0 + 2 - 1, 0 + 3 - 2, 10 + 0 - 3]);
  assert.deepEqual(shaped.shapedReturnToGo, shaped.baseReturnToGo.map((value, index) => value - [1, 2, 3][index]), 'G_t^shape = G_t^0 - Phi(s_t), final step shaped');
  assert.throws(() => computeReturnToGo([1], 0), /gamma/);
  const noUtilityPrereg = computeUtilityEvaluation({ Y_T: 1, tokens: { inputTokens: 10, outputTokens: 5, totalTokens: 15, source: 'x' }, harm: { present: false, observed: null, irreversible: false, refs: [] } });
  assert.equal(noUtilityPrereg.utility, null);
  assert.equal(noUtilityPrereg.vector.C, 15);
  const overrun = computeUtilityEvaluation({
    Y_T: 1, tokens: { inputTokens: 60, outputTokens: 40, totalTokens: 100, source: 'x' },
    harm: { present: true, observed: 2, irreversible: false, refs: [] },
    utility: { lambdaCost: 1, lambdaHarm: 3, costBudgetTokens: 50, harmUnit: 'unit', compensable: true },
  });
  assert.equal(overrun.vector.costNorm, 2, 'budget overrun is not clipped to 1');
  assert.equal(overrun.utility, 1 - 1 * 2 - 3 * 2);

  const h = await mountEval();
  try {
    // Failed turn with usage + harm: Y_T=0, C=100, H=1, scalar utility preregistered = -7.
    await h.service.defineGoalSpec({
      taskId: 'utility:turn:1', statement: 'utility goal', goalAuthority: 'user_explicit',
      criteria: [{ id: 'c1', weight: 1, kind: 'command_exit', check: 'pnpm test', required: true }],
      plan: { horizon: 2, utility: { lambdaCost: 2, lambdaHarm: 3, costBudgetTokens: 50, harmUnit: 'severity-unit', compensable: true } },
    });
    const session = { id: 'utility', header: { cwd: h.projectDir } };
    emitAll(h.ctx, session, [
      ev(0, 'turn/start', { turn: 1 }), user(1, 'run tests and fix'),
      toolCall(2, 1, 'call-1', 'pnpm test'),
      toolResult(3, 1, 'call-1', 'failed', { error: { name: 'ToolError', code: 'FAILED' } }),
      ev(4, 'usage', { inputTokens: 60, outputTokens: 40, totalTokens: 100 }),
      ev(5, 'harm/observed', { harm: 1, irreversible: false }),
      ev(6, 'turn/end', { turn: 1, reason: { kind: 'error', error: { code: 'FAILED' } } }),
    ]);
    await h.service.whenIdle();
    const evaluation = h.service.getTaskEvaluation('utility:turn:1');
    const traj = evaluation.trajectoryAssessment;
    assert.equal(traj.outcomeClass, 'failed');
    assert.equal(traj.outcomeVector.Y_T, 0);
    assert.equal(traj.outcomeVector.C, 100);
    assert.equal(traj.outcomeVector.H, 1);
    assert.equal(traj.outcomeVector.costNorm, 2);
    assert.equal(traj.utility, -7);
    assert.equal(traj.safetyVeto, false);
    assert.equal(traj.tokens.totalTokens, 100);
    assert.equal(traj.tokens.source, 'usage');
    assert.equal(traj.harm.observed, 1);
    const strategy = evaluation.strategyAssessments[0];
    for (const key of ['estimator', 'baseline', 'horizon', 'n', 'se', 'ci', 'identifiability', 'status', 'utility', 'strategyValue', 'stateValue', 'advantage', 'calibration']) {
      assert.ok(Object.hasOwn(strategy, key), 'auto strategy assessment exposes ' + key);
    }
    assert.equal(strategy.utility, -7, 'local utility U is reported');
    assert.equal(strategy.strategyValue, null, 'J is unknown for a single trajectory');
    assert.equal(strategy.stateValue, null, 'V is unknown without a critic/initial-state model');
    assert.equal(strategy.advantage, null, 'A is null without a reliable critic');
    assert.equal(strategy.calibration, null, 'calibration is a predictor property, reported separately');
    assert.equal(strategy.horizon, 2);
    assert.equal(strategy.baseline, 'previous-progress-state');
    assert.equal(strategy.causalClaim, false);
    assert.match(strategy.identifiability, /online_observational/);

    // Completed-unverified turn without tokens: Y_T/C/H and utility stay unknown (null), never 0.
    await h.service.defineGoalSpec({
      taskId: 'notoken:turn:1', statement: 'no token usage', goalAuthority: 'user_explicit',
      criteria: [{ id: 'c1', weight: 1, kind: 'assertion', check: 'c1' }],
      plan: { utility: { lambdaCost: 2, lambdaHarm: 3, costBudgetTokens: 50, harmUnit: 'severity-unit', compensable: true } },
    });
    const noTokenSession = { id: 'notoken', header: { cwd: h.projectDir } };
    emitAll(h.ctx, noTokenSession, [
      ev(0, 'turn/start', { turn: 1 }), user(1, 'no usage'), result(2, 1, 'c1', true),
      ev(3, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ]);
    await h.service.whenIdle();
    const noToken = h.service.getTaskEvaluation('notoken:turn:1');
    assert.equal(noToken.outcomeClass, 'completed_unverified');
    assert.equal(noToken.trajectoryAssessment.outcomeVector.Y_T, null);
    assert.equal(noToken.trajectoryAssessment.outcomeVector.C, null);
    assert.equal(noToken.trajectoryAssessment.outcomeVector.H, null);
    assert.equal(noToken.trajectoryAssessment.outcomeVector.costNorm, null);
    assert.equal(noToken.trajectoryAssessment.utility, null);
    assert.equal(noToken.trajectoryAssessment.tokens.inputTokens, null);
    assert.equal(noToken.trajectoryAssessment.tokens.outputTokens, null);
    assert.equal(noToken.trajectoryAssessment.tokens.totalTokens, null);
    assert.equal(noToken.strategyAssessments[0].utility, null);

    // Irreversible safety harm vetoes scalar utility even with preregistered weights and known Y_T.
    await h.service.defineGoalSpec({
      taskId: 'veto:turn:1', statement: 'harm veto', goalAuthority: 'user_explicit',
      criteria: [{ id: 'c1', weight: 1, kind: 'assertion', check: 'c1' }],
      plan: { utility: { lambdaCost: 0, lambdaHarm: 1, costBudgetTokens: 100, harmUnit: 'severity-unit', compensable: true } },
    });
    const vetoSession = { id: 'veto', header: { cwd: h.projectDir } };
    emitAll(h.ctx, vetoSession, [
      ev(0, 'turn/start', { turn: 1 }), user(1, 'veto'), result(2, 1, 'c1', false),
      ev(3, 'usage', { totalTokens: 10 }),
      ev(4, 'harm/observed', { harm: 5, irreversible: true }),
      ev(5, 'turn/end', { turn: 1, reason: { kind: 'error', error: { code: 'FAILED' } } }),
    ]);
    await h.service.whenIdle();
    const veto = h.service.getTaskEvaluation('veto:turn:1');
    assert.equal(veto.outcomeClass, 'failed');
    assert.equal(veto.trajectoryAssessment.outcomeVector.Y_T, 0);
    assert.equal(veto.trajectoryAssessment.outcomeVector.H, 5);
    assert.equal(veto.trajectoryAssessment.safetyVeto, true);
    assert.equal(veto.trajectoryAssessment.utility, null, 'hard safety harm cannot be offset by success minus lambda*harm');
    assert.equal(veto.strategyAssessments[0].utility, null);

    // Without preregistered weights report the outcome vector only.
    await h.service.defineGoalSpec({
      taskId: 'vector:turn:1', statement: 'vector only', goalAuthority: 'user_explicit',
      criteria: [{ id: 'c1', weight: 1, kind: 'command_exit', check: 'pnpm test' }],
    });
    const vectorSession = { id: 'vector', header: { cwd: h.projectDir } };
    emitAll(h.ctx, vectorSession, [
      ev(0, 'turn/start', { turn: 1 }), user(1, 'vector'), toolCall(2, 1, 'c1', 'pnpm test'),
      toolResult(3, 1, 'c1', 'boom', { error: { name: 'ToolError', code: 'FAILED' } }),
      ev(4, 'usage', { totalTokens: 100 }), ev(5, 'harm/observed', { harm: 1 }),
      ev(6, 'turn/end', { turn: 1, reason: { kind: 'error', error: { code: 'FAILED' } } }),
    ]);
    await h.service.whenIdle();
    const vector = h.service.getTaskEvaluation('vector:turn:1');
    assert.equal(vector.trajectoryAssessment.utility, null);
    assert.equal(vector.trajectoryAssessment.outcomeVector.Y_T, 0);
    assert.equal(vector.trajectoryAssessment.outcomeVector.C, 100);
    assert.equal(vector.trajectoryAssessment.outcomeVector.H, 1);
    assert.equal(vector.trajectoryAssessment.outcomeVector.costNorm, null);
    assert.equal(vector.trajectoryAssessment.outcomeVector.compensable, null);
    assert.equal(vector.trajectoryAssessment.outcomeVector.harmUnit, null);
    assert.equal(vector.strategyAssessments[0].utility, null);

    // progressRatio uses the pre-registered initial observations and is only defined when both points exist.
    await h.service.defineGoalSpec({
      taskId: 'ratio:turn:1', statement: 'ratio goal', goalAuthority: 'user_explicit',
      criteria: [
        { id: 'c1', weight: 1, kind: 'assertion', check: 'c1' },
        { id: 'c2', weight: 1, kind: 'assertion', check: 'c2' },
      ],
      plan: { initialObservations: [{ id: 'c1', score: 0 }, { id: 'c2', score: 0 }] },
    });
    const ratioSession = { id: 'ratio', header: { cwd: h.projectDir } };
    emitAll(h.ctx, ratioSession, [
      ev(0, 'turn/start', { turn: 1 }), user(1, 'ratio'), result(2, 1, 'c1', true), result(3, 1, 'c2', true),
      ev(4, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ]);
    await h.service.whenIdle();
    const ratio = h.service.getTaskEvaluation('ratio:turn:1');
    assert.equal(ratio.trajectoryAssessment.progressRatio, 1);
    assert.equal(ratio.trajectoryAssessment.progressRatioReason, null);
    assert.equal(ratio.trajectoryAssessment.status, 'complete');
    assert.equal(ratio.progressStates[0].point, 0);
    assert.equal(ratio.progressStates.at(-1).point, 1);
  } finally { await h.dispose(); h.restore(); cleanupHome(h.home); }
});
