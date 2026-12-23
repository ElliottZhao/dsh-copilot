import './admit-provisioned-patch.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cleanupHome, makeFakeSkills, makeFakeTools, makeTempHome, mountMemory, withEnv,
} from '../test-support/harness.mjs';

const KEY = 'unit-test-provider-key';
const BASE_URL = 'https://api.siliconflow.cn';

function jsonResponse(payload, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() { return payload; },
  };
}

function installFetchRouter(handler) {
  const previous = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    let body;
    try { body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined; } catch { body = undefined; }
    const call = { url: String(url), init, body };
    calls.push(call);
    return await handler(call);
  };
  return { calls, restore() { globalThis.fetch = previous; } };
}

function makeCredentialService(initialKey = KEY) {
  const state = { key: initialKey, resolves: 0, describes: 0 };
  const service = {
    async resolve() { state.resolves += 1; return state.key === undefined ? undefined : { value: state.key, source: 'file' }; },
    async describe() { state.describes += 1; return { configured: typeof state.key === 'string' && state.key.length > 0, writable: true }; },
  };
  return { service, state };
}

async function mountDecision({ config = {}, extraServices = {}, credentials } = {}) {
  const home = makeTempHome('dsh-memory-decision-');
  const restore = withEnv(home);
  const creds = credentials ?? makeCredentialService();
  const mounted = await mountMemory({
    config: {
      embeddingEnabled: false,
      rerankEnabled: false,
      externalInference: true,
      decisionModelEnabled: true,
      decisionModelModel: 'Kev-4b',
      ...config,
    },
    tools: makeFakeTools(),
    skills: makeFakeSkills(),
    credentials: creds.service,
    extraServices,
  });
  return { home, restore, credentials: creds, ...mounted };
}

test('T09/CAP-11: SystemOne noul judge sends only bounded closed question state to /v1/systemone and records the run and cost through public seams', async () => {
  const fetchRouter = installFetchRouter(({ body }) => jsonResponse({
    model: body.model,
    answers: { durable_signal: { type: 'noul', noul: 0.9 } },
    usage: { input_tokens: 12, output_tokens: 3, total_tokens: 15 },
  }));
  const h = await mountDecision();
  try {
    const state = { claim: 'remember the release checklist', scope: 'project:alpha', turn: 2 };
    const result = await h.service.judgeDecision({
      questionKey: 'durable_signal',
      type: 'noul',
      state,
      instructions: 'Is this a durable reusable preference?',
      model: 'Kev-4b',
      questionVersion: 'q-v1',
      rubricVersion: 'r-v1',
      generator: 'test-generator',
      scope: { type: 'project', id: 'alpha' },
      taskId: 'task-1',
      sessionId: 'session-1',
      turn: 2,
      intendedUse: 'gate',
    });
    assert.equal(fetchRouter.calls.length, 1);
    const [call] = fetchRouter.calls;
    assert.equal(call.url, BASE_URL + '/v1/systemone');
    assert.equal(call.init.method, 'POST');
    assert.equal(call.init.headers.Authorization, 'Bearer ' + KEY);
    assert.deepEqual(call.body, {
      model: 'Kev-4b',
      state,
      questions: { durable_signal: { type: 'noul', instructions: 'Is this a durable reusable preference?' } },
    });
    const serializedCall = JSON.stringify({ url: call.url, method: call.init.method, body: call.body });
    for (const forbidden of ['q-v1', 'r-v1', 'test-generator', 'threshold', KEY]) {
      assert.equal(serializedCall.includes(forbidden), false, 'wire request must not include ' + forbidden);
    }
    const run = result.run;
    assert.equal(run.questionKey, 'durable_signal');
    assert.equal(run.type, 'noul');
    assert.equal(run.model, 'Kev-4b');
    assert.equal(run.provider, 'siliconflow-systemone');
    assert.equal(run.generator, 'test-generator');
    assert.equal(run.questionVersion, 'q-v1');
    assert.equal(run.rubricVersion, 'r-v1');
    assert.deepEqual(run.scope, { type: 'project', id: 'alpha' });
    assert.equal(run.taskId, 'task-1');
    assert.equal(run.sessionId, 'session-1');
    assert.equal(run.turn, 2);
    assert.match(run.stateHash, /^[0-9a-f]{64}$/);
    assert.match(run.inputHash, /^[0-9a-f]{64}$/);
    assert.equal(run.raw.probability, 0.9);
    assert.equal(run.calibrated, null);
    assert.equal(run.probability, 0.9);
    assert.equal(run.choice, null);
    assert.equal(run.score, null);
    assert.equal(run.threshold, 0.5);
    assert.equal(run.abstain, false);
    assert.equal(run.decision, 'yes');
    assert.equal(run.calibrationId, null);
    assert.equal(run.gateEligible, false, 'R0 thresholds are not frozen, so uncalibrated output is not a gate');
    assert.equal(run.applied, false);
    assert.equal(result.effectiveDecision, null);
    assert.equal(run.fallbackUsed, false);
    assert.equal(run.outcome, 'success');
    assert.equal(run.errorCode, null);
    assert.equal(run.usage.inputTokens, 12);
    assert.equal(run.usage.outputTokens, 3);
    assert.equal(run.usage.totalTokens, 15);
    assert.equal(run.inputTokens, 12);
    assert.equal(run.outputTokens, 3);
    assert.equal(run.totalTokens, 15);
    const stored = h.service.getDecisionRun(run.id);
    assert.deepEqual(stored, run);
    assert.deepEqual(h.service.listDecisionRuns({ taskId: 'task-1' }).map((entry) => entry.id), [run.id]);
    const costs = h.service.listInferenceCosts({ purpose: 'decision_model', taskId: 'task-1' });
    assert.equal(costs.length, 1);
    assert.equal(costs[0].outcome, 'success');
    assert.equal(costs[0].provider, 'siliconflow-systemone');
    assert.equal(costs[0].model, 'Kev-4b');
    assert.equal(costs[0].inputTokens, 12);
    assert.equal(costs[0].outputTokens, 3);
    assert.equal(costs[0].totalTokens, 15);
    assert.equal(costs[0].traceId, run.id);
  } finally {
    await h.dispose();
    fetchRouter.restore();
    h.restore();
    cleanupHome(h.home);
  }
});

test('T09/CAP-11: SystemOne choice, ordinal/continuous score and abstain/unknown answers are parsed strictly into closed predictions', async () => {
  const responses = [
    { model: 'SemIf', answers: { is_new: { type: 'choice', choice: 'restates', probabilities: { new: 0.1, restates: 0.8, unrelated: 0.1 } } }, usage: { input_tokens: 5, output_tokens: 1 } },
    { model: 'Kev-4b', answers: { step_quality: { type: 'score', score: 2, distribution: [0.1, 0.2, 0.7], interval: { low: 1, high: 2 }, confidence: 0.7 } }, usage: { input_tokens: 6, output_tokens: 2 } },
    { model: 'Kev-4b', answers: { progress_hint: { score: 0.25, confidence: 0.6 } }, usage: { input_tokens: 4, output_tokens: 1 } },
    { model: 'Kev-4b', answers: { durable_signal: { type: 'noul', abstain: true } }, usage: { input_tokens: 3, output_tokens: 1 } },
    { model: 'Kev-4b', answers: { relevance: 'unknown' }, usage: { input_tokens: 3, output_tokens: 1 } },
  ];
  let callIndex = 0;
  const fetchRouter = installFetchRouter(() => jsonResponse(responses[callIndex++]));
  const h = await mountDecision();
  try {
    const choice = await h.service.judgeDecision({
      questionKey: 'is_new', type: 'choice', criteria: ['new', 'restates', 'unrelated'],
      state: { candidate: 'adopt release checklist' }, instructions: 'Classify novelty.', model: 'SemIf', cache: false,
    });
    assert.equal(choice.run.model, 'SemIf');
    assert.equal(choice.run.raw.type, 'choice');
    assert.equal(choice.run.raw.choice, 'restates');
    assert.deepEqual(choice.run.raw.probabilities, { new: 0.1, restates: 0.8, unrelated: 0.1 });
    assert.equal(choice.run.raw.confidence, 0.8);
    assert.equal(choice.run.choice, 'restates');
    assert.equal(choice.run.decision, 'restates');
    assert.equal(choice.run.abstain, false);
    assert.equal(choice.run.usage.totalTokens, 6, 'usage total derives from known input/output tokens');

    const ordinal = await h.service.judgeDecision({
      questionKey: 'step_quality', type: 'score', criteria: ['far', 'near', 'met'],
      state: { step: 2, progressed: true }, instructions: 'Rate against the goal.', model: 'Kev-4b', cache: false,
    });
    assert.equal(ordinal.run.scale, 'ordinal');
    assert.equal(ordinal.run.raw.score, 2);
    assert.deepEqual(ordinal.run.raw.distribution, [0.1, 0.2, 0.7]);
    assert.deepEqual(ordinal.run.raw.interval, { low: 1, high: 2 });
    assert.equal(ordinal.run.raw.confidence, 0.7);
    assert.equal(ordinal.run.score, 2);
    assert.equal(ordinal.run.decision, 2);

    const continuous = await h.service.judgeDecision({
      questionKey: 'progress_hint', type: 'score', state: { progress: 0.25 }, instructions: 'Estimate progress.', model: 'Kev-4b', cache: false,
    });
    assert.equal(continuous.run.scale, 'continuous');
    assert.equal(continuous.run.raw.score, 0.25);
    assert.equal(continuous.run.raw.distribution, null);
    assert.equal(continuous.run.raw.confidence, 0.6);
    assert.equal(continuous.run.decision, 0.25);

    const abstain = await h.service.judgeDecision({
      questionKey: 'durable_signal', type: 'noul', state: { claim: 'maybe transient' }, cache: false,
    });
    assert.equal(abstain.run.raw.abstain, true);
    assert.equal(abstain.run.raw.unknown, false);
    assert.equal(abstain.run.raw.probability, null);
    assert.equal(abstain.run.abstain, true);
    assert.equal(abstain.run.decision, 'abstain');
    assert.equal(abstain.run.probability, null);

    const unknown = await h.service.judgeDecision({
      questionKey: 'relevance', type: 'noul', state: { claim: 'uncertain relevance' }, cache: false,
    });
    assert.equal(unknown.run.raw.abstain, true);
    assert.equal(unknown.run.raw.unknown, true);
    assert.equal(unknown.run.raw.probability, null);
    assert.equal(unknown.run.abstain, true);
    assert.equal(unknown.run.decision, 'unknown');
    assert.equal(fetchRouter.calls.length, 5);
  } finally {
    await h.dispose();
    fetchRouter.restore();
    h.restore();
    cleanupHome(h.home);
  }
});

test('T09/CAP-11: wrong SystemOne shapes, invalid closed labels and invalid numbers fail strict parsing and fall back to abstention without fabricating judgment', async () => {
  const badResponses = [
    { model: 'Kev-4b', answers: { durable_signal: { type: 'noul', noul: 1.2 } }, usage: { input_tokens: 2, output_tokens: 1 } },
    { model: 'Kev-4b', answers: { durable_signal: { type: 'choice', choice: 'yes' } }, usage: { input_tokens: 2, output_tokens: 1 } },
    { model: 'Kev-4b', answers: { durable_signal: { type: 'noul', noul: 0.7 } }, usage: { input_tokens: 2, output_tokens: 1 } },
  ];
  let callIndex = 0;
  const fetchRouter = installFetchRouter(() => jsonResponse(badResponses[callIndex++]));
  const h = await mountDecision();
  try {
    const tooHigh = await h.service.judgeDecision({
      questionKey: 'durable_signal', type: 'noul', state: { claim: 'range invalid' }, cache: false,
    });
    assert.equal(tooHigh.run.outcome, 'failure');
    assert.equal(tooHigh.run.errorCode, 'decision-invalid-response');
    assert.equal(tooHigh.run.raw, null);
    assert.equal(tooHigh.run.calibrated, null);
    assert.equal(tooHigh.run.probability, null);
    assert.equal(tooHigh.run.choice, null);
    assert.equal(tooHigh.run.score, null);
    assert.equal(tooHigh.run.abstain, true);
    assert.equal(tooHigh.run.decision, 'abstain');
    assert.equal(tooHigh.run.fallbackUsed, true, 'failure is explicit fallback to abstention, never a made-up probability');
    assert.equal(tooHigh.run.fallback, null);
    assert.equal(tooHigh.result?.effectiveDecision, undefined);
    assert.equal(tooHigh.effectiveDecision, null);
    assert.equal(tooHigh.applied, false);
    assert.equal(tooHigh.gateEligible, false);

    const wrongType = await h.service.judgeDecision({
      questionKey: 'durable_signal', type: 'noul', state: { claim: 'type mismatch' }, cache: false,
    });
    assert.equal(wrongType.run.outcome, 'failure');
    assert.equal(wrongType.run.errorCode, 'decision-invalid-response');
    assert.equal(wrongType.run.raw, null);
    assert.equal(wrongType.run.decision, 'abstain');

    const missingAnswer = await h.service.judgeDecision({
      questionKey: 'relevance', type: 'noul', state: { claim: 'missing answer key' }, cache: false,
    });
    assert.equal(missingAnswer.run.outcome, 'failure');
    assert.equal(missingAnswer.run.errorCode, 'decision-invalid-response');
    assert.equal(missingAnswer.run.raw, null);
    assert.equal(missingAnswer.run.decision, 'abstain');
    assert.equal(fetchRouter.calls.length, 3);

    const costs = h.service.listInferenceCosts({ purpose: 'decision_model' });
    assert.equal(costs.length, 3);
    for (const cost of costs) {
      assert.equal(cost.outcome, 'failure');
      assert.equal(cost.errorCode, 'decision-invalid-response');
      assert.equal(cost.inputTokens, null);
      assert.equal(cost.outputTokens, null);
      assert.equal(cost.totalTokens, null);
    }
  } finally {
    await h.dispose();
    fetchRouter.restore();
    h.restore();
    cleanupHome(h.home);
  }
});

function hangingFetch(init) {
  return new Promise((_resolve, reject) => {
    const abort = () => {
      const error = new Error('aborted');
      error.name = 'AbortError';
      reject(error);
    };
    if (init.signal?.aborted) abort();
    else init.signal?.addEventListener('abort', abort, { once: true });
  });
}

test('T09/CAP-11: externalInference/offScopes/secret/size/no-credential gates block fetch, keep counts unknown and fall back to abstention', async () => {
  const secret = 'sk-abcdefghijklmnopqrstuvwx';
  const fetchRouter = installFetchRouter(() => { throw new Error('fetch must not be reached'); });

  const noCreds = await mountDecision({ credentials: makeCredentialService(null) });
  try {
    const result = await noCreds.service.judgeDecision({
      questionKey: 'durable_signal', type: 'noul', state: { claim: 'credential unavailable' }, taskId: 'nocreds-task',
    });
    assert.equal(result.run.outcome, 'skipped');
    assert.equal(result.run.errorCode, 'decision-no-credential');
    assert.equal(result.run.fallbackUsed, true);
    assert.equal(result.run.raw, null);
    assert.equal(result.run.calibrated, null);
    assert.equal(result.run.abstain, true);
    assert.equal(result.run.decision, 'abstain');
    assert.equal(result.applied, false);
    const cost = noCreds.service.listInferenceCosts({ purpose: 'decision_model', taskId: 'nocreds-task' });
    assert.equal(cost.length, 1);
    assert.equal(cost[0].outcome, 'skipped');
    assert.equal(cost[0].errorCode, 'decision-no-credential');
    assert.equal(cost[0].inputTokens, null);
    assert.equal(cost[0].totalTokens, null);
  } finally { await noCreds.dispose(); noCreds.restore(); cleanupHome(noCreds.home); }

  const off = await mountDecision({ config: { externalInference: false } });
  try {
    const result = await off.service.judgeDecision({
      questionKey: 'durable_signal', type: 'noul', state: { claim: 'external off' }, taskId: 'off-task',
    });
    assert.equal(result.run.outcome, 'skipped');
    assert.equal(result.run.errorCode, 'decision-external-inference-off');
    assert.equal(result.run.raw, null);
    assert.equal(result.run.decision, 'abstain');
  } finally { await off.dispose(); off.restore(); cleanupHome(off.home); }

  const scoped = await mountDecision({ config: { externalInferenceOffScopes: ['project:alpha'] } });
  try {
    const blocked = await scoped.service.judgeDecision({
      questionKey: 'durable_signal', type: 'noul', state: { claim: 'off scope' },
      scope: { type: 'project', id: 'alpha' }, taskId: 'scoped-task',
    });
    assert.equal(blocked.run.outcome, 'skipped');
    assert.equal(blocked.run.errorCode, 'decision-scope-blocked');
    assert.equal(blocked.run.raw, null);
    assert.equal(blocked.run.abstain, true);
  } finally { await scoped.dispose(); scoped.restore(); cleanupHome(scoped.home); }

  const safe = await mountDecision({ config: { decisionModelMaxStateChars: 64 } });
  try {
    const secretResult = await safe.service.judgeDecision({
      questionKey: 'durable_signal', type: 'noul', state: { claim: 'token ' + secret }, taskId: 'secret-task',
    });
    assert.equal(secretResult.run.outcome, 'skipped');
    assert.equal(secretResult.run.errorCode, 'decision-blocked-secret');
    assert.equal(secretResult.run.raw, null);
    assert.equal(secretResult.run.decision, 'abstain');
    assert.match(secretResult.run.stateHash, /^[0-9a-f]{64}$/);
    assert.equal(JSON.stringify(secretResult).includes(secret), false, 'decision output/log stores no secret state');
    assert.equal(JSON.stringify(safe.service.listDecisionRuns({ taskId: 'secret-task' })).includes(secret), false);
    const secretCost = safe.service.listInferenceCosts({ purpose: 'decision_model', taskId: 'secret-task' });
    assert.equal(secretCost.length, 1);
    assert.equal(secretCost[0].outcome, 'skipped');
    assert.equal(JSON.stringify(secretCost).includes(secret), false);

    const largeResult = await safe.service.judgeDecision({
      questionKey: 'durable_signal', type: 'noul', state: { claim: 'x'.repeat(200) }, taskId: 'large-task',
    });
    assert.equal(largeResult.run.outcome, 'skipped');
    assert.equal(largeResult.run.errorCode, 'decision-state-too-large');
    assert.equal(largeResult.run.raw, null);
    assert.equal(largeResult.run.decision, 'abstain');
  } finally { await safe.dispose(); safe.restore(); cleanupHome(safe.home); }

  assert.equal(fetchRouter.calls.length, 0, 'no gate failure may issue an external request');
  fetchRouter.restore();
});

test('T09/CAP-11: timeout, rate-limit retries and caller deterministic fallback are structured without pretending the model answered', async () => {
  const timeoutRouter = installFetchRouter(({ init }) => hangingFetch(init));
  const timeoutMount = await mountDecision({ config: { decisionModelTimeoutMs: 80 } });
  try {
    const timedOut = await timeoutMount.service.judgeDecision({
      questionKey: 'durable_signal', type: 'noul', state: { claim: 'slow model' }, taskId: 'timeout-task',
    });
    assert.equal(timedOut.run.outcome, 'timeout');
    assert.equal(timedOut.run.errorCode, 'decision-timeout');
    assert.equal(timedOut.run.raw, null);
    assert.equal(timedOut.run.calibrated, null);
    assert.equal(timedOut.run.probability, null);
    assert.equal(timedOut.run.abstain, true);
    assert.equal(timedOut.run.decision, 'abstain');
    assert.equal(timedOut.run.fallbackUsed, true);
    assert.equal(timedOut.run.applied, false);
    assert.equal(timeoutRouter.calls.length, 1);
    const costs = timeoutMount.service.listInferenceCosts({ purpose: 'decision_model', taskId: 'timeout-task' });
    assert.equal(costs.length, 1);
    assert.equal(costs[0].outcome, 'timeout');
    assert.equal(costs[0].errorCode, 'decision-timeout');
    assert.equal(costs[0].inputTokens, null);
    assert.equal(costs[0].outputTokens, null);
    assert.equal(costs[0].totalTokens, null);
  } finally {
    await timeoutMount.dispose();
    timeoutRouter.restore();
    timeoutMount.restore();
    cleanupHome(timeoutMount.home);
  }

  let attempts = 0;
  const retryRouter = installFetchRouter(({ body }) => {
    attempts += 1;
    if (attempts === 1) return jsonResponse({ error: 'rate limited' }, 429);
    return jsonResponse({
      model: body.model,
      answers: { durable_signal: { type: 'noul', noul: 0.85 } },
      usage: { input_tokens: 7, output_tokens: 1, total_tokens: 8 },
    });
  });
  const retryMount = await mountDecision({ config: { decisionModelMaxRetries: 1 } });
  try {
    const recovered = await retryMount.service.judgeDecision({
      questionKey: 'durable_signal', type: 'noul', state: { claim: 'retry works' }, taskId: 'retry-task',
    });
    assert.equal(attempts, 2);
    assert.equal(recovered.run.outcome, 'success');
    assert.equal(recovered.run.raw.probability, 0.85);
    assert.equal(recovered.run.errorCode, null);
    assert.equal(retryMount.service.listInferenceCosts({ purpose: 'decision_model', taskId: 'retry-task' }).length, 1);
  } finally {
    await retryMount.dispose();
    retryRouter.restore();
    retryMount.restore();
    cleanupHome(retryMount.home);
  }

  const limitedRouter = installFetchRouter(() => jsonResponse({ error: 'rate limited' }, 429));
  const fallbackMount = await mountDecision({ config: { decisionModelMaxRetries: 0 } });
  try {
    const fallback = await fallbackMount.service.judgeDecision({
      questionKey: 'durable_signal', type: 'noul', state: { claim: 'rule fallback' }, taskId: 'fallback-task',
      fallback: { probability: 0.2, confidence: 0.9 },
    });
    assert.equal(fallback.run.outcome, 'failure');
    assert.equal(fallback.run.errorCode, 'decision-http-429');
    assert.equal(fallback.run.raw, null, 'raw model prediction is absent');
    assert.equal(fallback.run.calibrated, null);
    assert.equal(fallback.run.fallbackUsed, true);
    assert.deepEqual(fallback.run.fallback, { probability: 0.2, confidence: 0.9 });
    assert.equal(fallback.run.probability, 0.2);
    assert.equal(fallback.run.decision, 'no');
    assert.equal(fallback.run.abstain, false);
    assert.equal(fallback.run.gateEligible, false);
    assert.equal(fallback.run.applied, false);
    assert.equal(fallback.effectiveDecision, null, 'a deterministic fallback is advisory, never an applied gate');
    const cost = fallbackMount.service.listInferenceCosts({ purpose: 'decision_model', taskId: 'fallback-task' });
    assert.equal(cost.length, 1);
    assert.equal(cost[0].outcome, 'failure');
    assert.equal(cost[0].errorCode, 'decision-http-429');
    assert.equal(cost[0].latencyMs !== null, true);
  } finally {
    await fallbackMount.dispose();
    limitedRouter.restore();
    fallbackMount.restore();
    cleanupHome(fallbackMount.home);
  }
});

test('T09/CAP-11: inputHash cache reuses only successful results, charges no duplicate cost, and never caches failures', async () => {
  let flakyFailures = 0;
  const fetchRouter = installFetchRouter(({ body }) => {
    const claim = body.state && body.state.claim;
    if (claim === 'flaky' && flakyFailures === 0) {
      flakyFailures += 1;
      return jsonResponse({ error: 'temporary upstream failure' }, 500);
    }
    return jsonResponse({
      model: body.model,
      answers: { durable_signal: { type: 'noul', noul: 0.8 } },
      usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
    });
  });
  const h = await mountDecision({ config: { decisionModelMaxCallsPerTask: 2 } });
  try {
    const base = {
      questionKey: 'durable_signal', type: 'noul', model: 'Kev-4b', questionVersion: 'q1', rubricVersion: 'r1',
      taskId: 'cache-task', scope: { type: 'task', id: 'cache-task' },
    };
    const first = await h.service.judgeDecision({ ...base, state: { claim: 'cache me' } });
    assert.equal(first.run.outcome, 'success');
    assert.equal(first.run.cached, false);
    const second = await h.service.judgeDecision({ ...base, state: { claim: 'cache me' } });
    assert.equal(fetchRouter.calls.length, 1, 'same inputHash + model + closed questions reuses the successful raw result');
    assert.notEqual(second.run.id, first.run.id, 'each invocation has its own decision run');
    assert.equal(second.run.outcome, 'cache_hit');
    assert.equal(second.run.cached, true);
    assert.equal(second.run.raw.probability, 0.8);
    assert.equal(second.run.calibrated, null);
    assert.equal(second.run.fallbackUsed, false);
    assert.equal(second.run.errorCode, null);
    assert.equal(second.run.usage.inputTokens, null);
    assert.equal(second.run.usage.outputTokens, null);
    assert.equal(second.run.usage.totalTokens, null);
    const cacheCosts = h.service.listInferenceCosts({ purpose: 'decision_model', taskId: 'cache-task' });
    assert.equal(cacheCosts.length, 1, 'cache hit does not add another inference cost row');
    assert.equal(cacheCosts[0].outcome, 'success');

    // Different versions/question rims are distinct cache inputs.
    const third = await h.service.judgeDecision({ ...base, questionVersion: 'q2', state: { claim: 'cache me' } });
    assert.equal(third.run.outcome, 'success');
    assert.equal(fetchRouter.calls.length, 2);

    // Budget counts real calls (2 used); a cache hit is still free but a third real call is budget-skipped.
    const cachedWhenExhausted = await h.service.judgeDecision({ ...base, state: { claim: 'cache me' } });
    assert.equal(cachedWhenExhausted.run.outcome, 'cache_hit');
    const overBudget = await h.service.judgeDecision({ ...base, state: { claim: 'one too many' } });
    assert.equal(overBudget.run.outcome, 'skipped');
    assert.equal(overBudget.run.errorCode, 'decision-budget-exhausted');
    assert.equal(overBudget.run.raw, null);
    assert.equal(overBudget.run.fallbackUsed, true);
    assert.equal(overBudget.run.abstain, true);
    assert.equal(overBudget.run.decision, 'abstain');
    assert.equal(fetchRouter.calls.length, 2);
    const budgetCosts = h.service.listInferenceCosts({ purpose: 'decision_model', taskId: 'cache-task', outcome: 'skipped' });
    assert.equal(budgetCosts.length, 1);
    assert.equal(budgetCosts[0].errorCode, 'decision-budget-exhausted');
    assert.equal(budgetCosts[0].totalTokens, null);
  } finally {
    await h.dispose();
    fetchRouter.restore();
    h.restore();
    cleanupHome(h.home);
  }

  // Failures are never cached: the same input is attempted again and can succeed later.
  let failedOnce = false;
  const failureRouter = installFetchRouter(({ body }) => {
    if (body.state.claim === 'never-cache-failure' && !failedOnce) {
      failedOnce = true;
      return jsonResponse({ error: 'transient' }, 500);
    }
    return jsonResponse({
      model: body.model,
      answers: { durable_signal: { type: 'noul', noul: 0.6 } },
      usage: { input_tokens: 9, output_tokens: 1, total_tokens: 10 },
    });
  });
  const retry = await mountDecision({ config: { decisionModelMaxCallsPerTask: 10 } });
  try {
    const failed = await retry.service.judgeDecision({
      questionKey: 'durable_signal', type: 'noul', state: { claim: 'never-cache-failure' }, taskId: 'failure-cache-task',
    });
    assert.equal(failed.run.outcome, 'failure');
    assert.equal(failed.run.errorCode, 'decision-http-500');
    const succeeded = await retry.service.judgeDecision({
      questionKey: 'durable_signal', type: 'noul', state: { claim: 'never-cache-failure' }, taskId: 'failure-cache-task',
    });
    assert.equal(succeeded.run.outcome, 'success');
    assert.equal(succeeded.run.raw.probability, 0.6);
    assert.equal(succeeded.run.cached, false);
    const reused = await retry.service.judgeDecision({
      questionKey: 'durable_signal', type: 'noul', state: { claim: 'never-cache-failure' }, taskId: 'failure-cache-task',
    });
    assert.equal(reused.run.outcome, 'cache_hit');
    const taskCosts = retry.service.listInferenceCosts({ purpose: 'decision_model', taskId: 'failure-cache-task' });
    assert.equal(taskCosts.length, 2, 'one failed cost row plus one success; cache reuse is free');
    assert.deepEqual(taskCosts.map((row) => row.outcome), ['failure', 'success']);
  } finally {
    await retry.dispose();
    failureRouter.restore();
    retry.restore();
    cleanupHome(retry.home);
  }
});

test('T09/CAP-11: decision endpoint/model are configurable and replaceable, the layer can be disabled, unknown usage stays null, and cache size is bounded', async () => {
  const fetchRouter = installFetchRouter(({ body }) => jsonResponse({
    model: body.model,
    answers: { durable_signal: { type: 'noul', noul: 0.7 } },
  }));
  const custom = await mountDecision({
    config: {
      decisionModelEndpoint: 'https://decision.example.test/api', decisionModelModel: 'SemIf', decisionModelCacheMaxEntries: 0,
    },
  });
  try {
    const first = await custom.service.judgeDecision({
      questionKey: 'durable_signal', type: 'noul', state: { claim: 'custom endpoint' }, taskId: 'custom-task',
    });
    assert.equal(fetchRouter.calls.length, 1);
    assert.equal(fetchRouter.calls[0].url, 'https://decision.example.test/api/v1/systemone');
    assert.equal(fetchRouter.calls[0].body.model, 'SemIf');
    assert.equal(first.run.model, 'SemIf');
    assert.equal(first.run.outcome, 'success');
    assert.equal(first.run.inputTokens, null);
    assert.equal(first.run.outputTokens, null);
    assert.equal(first.run.totalTokens, null);
    assert.deepEqual(first.run.usage, { inputTokens: null, outputTokens: null, totalTokens: null });
    const cost = custom.service.listInferenceCosts({ purpose: 'decision_model', taskId: 'custom-task' });
    assert.equal(cost.length, 1);
    assert.equal(cost[0].inputTokens, null);
    assert.equal(cost[0].outputTokens, null);
    assert.equal(cost[0].totalTokens, null);
    const second = await custom.service.judgeDecision({
      questionKey: 'durable_signal', type: 'noul', state: { claim: 'custom endpoint' }, taskId: 'custom-task',
    });
    assert.equal(fetchRouter.calls.length, 2, 'cacheMaxEntries=0 disables inputHash reuse');
    assert.equal(second.run.outcome, 'success');
    assert.equal(second.run.cached, false);
    const status = custom.service.getStatus().decisionModel;
    assert.equal(status.provider, 'siliconflow-systemone');
    assert.equal(status.model, 'SemIf');
    assert.equal(status.endpoint, 'https://decision.example.test/api');
    assert.equal(status.available, true);
  } finally {
    await custom.dispose(); fetchRouter.restore(); custom.restore(); cleanupHome(custom.home);
  }

  let boundedCalls = 0;
  const boundedRouter = installFetchRouter(({ body }) => {
    boundedCalls += 1;
    return jsonResponse({
      model: body.model,
      answers: { durable_signal: { type: 'noul', noul: 0.7 } },
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
    });
  });
  const bounded = await mountDecision({ config: { decisionModelCacheMaxEntries: 1 } });
  try {
    const base = { questionKey: 'durable_signal', type: 'noul', taskId: 'bounded-task' };
    await bounded.service.judgeDecision({ ...base, state: { claim: 'A' } });
    await bounded.service.judgeDecision({ ...base, state: { claim: 'B' } });
    const third = await bounded.service.judgeDecision({ ...base, state: { claim: 'A' } });
    assert.equal(third.run.outcome, 'success', 'A was evicted by the newer B entry');
    assert.equal(boundedCalls, 3);
    const hit = await bounded.service.judgeDecision({ ...base, state: { claim: 'A' } });
    assert.equal(hit.run.outcome, 'cache_hit');
    assert.equal(boundedCalls, 3);
  } finally {
    await bounded.dispose(); boundedRouter.restore(); bounded.restore(); cleanupHome(bounded.home);
  }

  const noFetch = installFetchRouter(() => { throw new Error('fetch must not run'); });
  const disabled = await mountDecision({ config: { decisionModelEnabled: false } });
  try {
    const result = await disabled.service.judgeDecision({
      questionKey: 'durable_signal', type: 'noul', state: { claim: 'disabled' }, taskId: 'disabled-task',
    });
    assert.equal(result.run.outcome, 'skipped');
    assert.equal(result.run.errorCode, 'decision-disabled');
    assert.equal(result.run.raw, null);
    assert.equal(result.run.fallbackUsed, true);
    assert.equal(result.run.decision, 'abstain');
    assert.equal(result.applied, false);
    assert.equal(disabled.service.getStatus().decisionModel.available, false);
  } finally {
    await disabled.dispose(); noFetch.restore(); disabled.restore(); cleanupHome(disabled.home);
  }

  const unavailableFetch = installFetchRouter(() => { throw new Error('fetch must not run'); });
  const unavailable = await mountDecision({ config: { decisionModelProvider: 'some-other-provider' } });
  try {
    const result = await unavailable.service.judgeDecision({
      questionKey: 'durable_signal', type: 'noul', state: { claim: 'unavailable provider' }, taskId: 'unavailable-task',
    });
    assert.equal(result.run.outcome, 'skipped');
    assert.equal(result.run.errorCode, 'decision-provider-unavailable');
    assert.equal(result.run.raw, null);
    assert.equal(result.run.decision, 'abstain');
  } finally {
    await unavailable.dispose(); unavailableFetch.restore(); unavailable.restore(); cleanupHome(unavailable.home);
  }
});

test('T09/CAP-11: exported MemoryDecisionModel adapter handles a bounded mixed noul/choice/score batch and rejects mismatched answer types', async () => {
  const { SiliconFlowDecisionModel, resolveMemoryConfig } = await import('../dist/index.js');
  let calls = 0;
  const previous = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url, init = {}) => {
    calls += 1;
    const body = JSON.parse(init.body);
    requests.push({ url: String(url), headers: init.headers, body });
    if (calls === 1) {
      return jsonResponse({
        model: 'SemIf',
        answers: {
          signal: { type: 'noul', noul: 0.4 },
          novelty: { type: 'choice', choice: 'x' },
          direction: { type: 'score', score: 1, distribution: [0.2, 0.8] },
        },
        usage: { prompt_tokens: 4, completion_tokens: 2 },
      });
    }
    return jsonResponse({
      model: 'SemIf',
      answers: { signal: { type: 'choice', abstain: true } },
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    });
  };
  try {
    const config = resolveMemoryConfig({ decisionModelEndpoint: 'https://batch.example.test', decisionModelMaxRetries: 0, decisionModelTimeoutMs: 200 });
    const adapter = new SiliconFlowDecisionModel({
      getConfig: () => config,
      resolveCredential: async (ref) => ref === 'SILICONFLOW_API_KEY' ? KEY : undefined,
    });
    const result = await adapter.judge({
      state: { claim: 'closed batch state' },
      model: 'SemIf',
      questions: [
        { key: 'signal', type: 'noul', instructions: 'Is it durable?' },
        { key: 'novelty', type: 'choice', criteria: ['x', 'y'] },
        { key: 'direction', type: 'score', criteria: ['away', 'toward'] },
      ],
      scopeKeys: ['project:p1'],
      traceId: 'trace-batch',
    });
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, 'https://batch.example.test/v1/systemone');
    assert.equal(requests[0].headers.Authorization, 'Bearer ' + KEY);
    assert.deepEqual(requests[0].body, {
      model: 'SemIf',
      state: { claim: 'closed batch state' },
      questions: {
        signal: { type: 'noul', instructions: 'Is it durable?' },
        novelty: { type: 'choice', criteria: ['x', 'y'] },
        direction: { type: 'score', criteria: ['away', 'toward'] },
      },
    });
    assert.equal(result.model, 'SemIf');
    assert.equal(result.provider, 'siliconflow-systemone');
    assert.equal(result.answers.signal.probability, 0.4);
    assert.equal(result.answers.novelty.choice, 'x');
    assert.deepEqual(result.answers.novelty.probabilities, { x: 1, y: 0 });
    assert.equal(result.answers.direction.score, 1);
    assert.deepEqual(result.answers.direction.distribution, [0.2, 0.8]);
    assert.equal(result.usage.inputTokens, 4);
    assert.equal(result.usage.outputTokens, 2);
    assert.equal(result.usage.totalTokens, 6);
    assert.equal(result.traceId, 'trace-batch');

    await assert.rejects(
      adapter.judge({
        state: { claim: 'closed batch state' },
        model: 'SemIf',
        questions: [{ key: 'signal', type: 'noul' }],
        scopeKeys: ['project:p1'],
      }),
      (error) => error.code === 'decision-invalid-response',
    );
    assert.equal(requests[1].body.questions.signal.type, 'noul');
  } finally {
    globalThis.fetch = previous;
  }
});

test('T09/CAP-11: exported adapter accepts the documented top-level kind/questions-map form and budgetMs', async () => {
  const { SiliconFlowDecisionModel, resolveMemoryConfig } = await import('../dist/index.js');
  const previous = globalThis.fetch;
  let seen;
  globalThis.fetch = async (url, init = {}) => {
    seen = { url: String(url), body: JSON.parse(init.body) };
    return jsonResponse({
      model: 'Kev-4b',
      answers: { durable_signal: { type: 'noul', noul: 0.55 }, relevance: { type: 'noul', noul: 0.8 } },
      usage: { total_tokens: 5 },
    });
  };
  try {
    const adapter = new SiliconFlowDecisionModel({
      getConfig: () => resolveMemoryConfig({ decisionModelTimeoutMs: 500, decisionModelMaxRetries: 0 }),
      resolveCredential: async () => KEY,
    });
    const result = await adapter.judge({
      kind: 'noul',
      state: { candidate: 'closed' },
      questions: {
        durable_signal: { instructions: 'Durable?' },
        relevance: { instructions: 'Relevant?' },
      },
      budgetMs: 400,
      scopeKeys: ['user:owner'],
    });
    assert.equal(seen.url, 'https://api.siliconflow.cn/v1/systemone');
    assert.deepEqual(seen.body, {
      model: 'Kev-4b',
      state: { candidate: 'closed' },
      questions: {
        durable_signal: { type: 'noul', instructions: 'Durable?' },
        relevance: { type: 'noul', instructions: 'Relevant?' },
      },
    });
    assert.equal(result.answers.durable_signal.probability, 0.55);
    assert.equal(result.answers.relevance.probability, 0.8);
    assert.equal(result.answers.durable_signal.type, 'noul');
  } finally {
    globalThis.fetch = previous;
  }
});
