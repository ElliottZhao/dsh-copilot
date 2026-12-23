import './admit-provisioned-patch.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BackgroundLlmError,
  BackgroundLlmRuntime,
  ExternalInferenceMonitor,
  resolveMemoryConfig,
} from '../dist/index.js';
import {
  cleanupHome, makeFakeCredentials, makeFakeSkills, makeFakeTools, makeTempHome, mountMemory, withEnv,
} from '../test-support/harness.mjs';

// Characterization tests for the shared timeout/abort race helpers: the error codes and the
// fused fallback order are public behavior and must survive the extraction of deadline.ts.

test('deep search abort during rerank returns the fused order with the preserved rerank-aborted code', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const mounted = await mountMemory({
      config: { embeddingEnabled: false, deepSearchBudgetMs: 5000, rerankTimeoutMs: 5000, rerankMaxRetries: 0 },
      tools: makeFakeTools(), skills: makeFakeSkills(), credentials: makeFakeCredentials(),
    });
    try {
      const service = mounted.service;
      const caller = { userId: 'owner', sessionId: 's-abort', projectId: 'git-p1' };
      for (const word of ['alpha', 'beta', 'gamma']) {
        const record = await service.rememberCandidate({ kind: 'fact', content: `abortmark ${word} fact`, scope: 'user' }, caller);
        assert.equal(record.accepted, true);
      }
      const baseline = await service.search({ query: 'abortmark', scope: 'user', limit: 3 }, caller);
      assert.equal(baseline.items.length, 3);
      let rerankCalls = 0;
      let providerSignal;
      let entered;
      const enteredRerank = new Promise((resolve) => { entered = resolve; });
      await service.setRerankProvider({
        model: 'test-rerank',
        rerank: async (_query, _candidates, options = {}) => {
          rerankCalls += 1;
          providerSignal = options.signal;
          entered();
          await new Promise((_resolve, reject) => {
            const abort = () => {
              const error = new Error('aborted');
              error.name = 'AbortError';
              error.code = 'rerank-aborted';
              reject(error);
            };
            if (options.signal?.aborted) abort();
            else options.signal?.addEventListener('abort', abort, { once: true });
          });
          return [];
        },
      });
      const controller = new AbortController();
      const pending = service.search({ query: 'abortmark', scope: 'user', limit: 3, deep: true, signal: controller.signal }, caller);
      await enteredRerank;
      const started = Date.now();
      controller.abort();
      const result = await pending;
      assert.ok(Date.now() - started < 500, 'abort must settle the race promptly');
      assert.equal(rerankCalls, 1);
      assert.equal(providerSignal.aborted, true, 'the caller signal is forwarded to the rerank provider');
      assert.equal(result.reranked, false);
      assert.deepEqual(result.items.map((item) => item.id), baseline.items.map((item) => item.id));
      assert.equal(result.degraded?.includes('rerank-aborted'), true, 'degraded was ' + JSON.stringify(result.degraded));
      const status = service.getStatus();
      assert.equal(status.externalInference.operations.rerank.degraded >= 1, true);
      assert.equal(status.externalInference.operations.rerank.lastErrorCode, 'rerank-aborted');
    } finally {
      await mounted.dispose();
    }
  } finally {
    restore();
    cleanupHome(home);
  }
});

test('BackgroundLlmRuntime reports llm-aborted for an in-flight or pre-aborted outer signal, never llm-timeout', async () => {
  const config = resolveMemoryConfig({ extractionTimeoutMs: 5000, externalMaxConcurrency: 1 });
  const calls = [];
  let release;
  const startedStream = new Promise((resolve) => { release = resolve; });
  const llm = {
    async *stream(options) {
      calls.push(options);
      release();
      await new Promise((_resolve, reject) => {
        const abort = () => { const error = new Error('aborted'); error.name = 'AbortError'; reject(error); };
        if (options.signal?.aborted) abort();
        else options.signal?.addEventListener('abort', abort, { once: true });
      });
      yield { type: 'text-delta', text: 'never' };
    },
  };
  const monitor = new ExternalInferenceMonitor({ getMaxConcurrency: () => 1 });
  const runtime = new BackgroundLlmRuntime({ getConfig: () => config, getLlm: () => llm, monitor });
  const messages = [{ role: 'user', content: [{ type: 'text', text: 'summarize safely' }] }];
  const route = { provider: 'test-provider', model: 'test-model' };
  const controller = new AbortController();
  const pending = runtime.complete({
    operation: 'extraction', route, messages, scopeKeys: ['user:owner'], signal: controller.signal, timeoutMs: 5000,
  });
  await startedStream;
  const started = Date.now();
  controller.abort();
  await assert.rejects(pending, (error) => error instanceof BackgroundLlmError && error.code === 'llm-aborted');
  assert.ok(Date.now() - started < 500, 'outer abort must settle the race promptly');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].signal.aborted, true, 'the in-flight host stream is aborted');
  let stats = monitor.status();
  assert.equal(stats.operations.llm.failures >= 1, true);
  assert.equal(stats.operations.llm.timeouts, 0, 'an outer abort is not a timeout');
  assert.equal(stats.operations.llm.lastErrorCode, 'llm-aborted');

  const preAborted = new AbortController();
  preAborted.abort();
  await assert.rejects(
    runtime.complete({ operation: 'extraction', route, messages, scopeKeys: ['user:owner'], signal: preAborted.signal, timeoutMs: 5000 }),
    (error) => error instanceof BackgroundLlmError && error.code === 'llm-aborted',
  );
  assert.equal(calls.length, 1, 'a pre-aborted request never starts a host stream');
  stats = monitor.status();
  assert.equal(stats.operations.llm.timeouts, 0);
  assert.equal(stats.operations.llm.lastErrorCode, 'llm-aborted');
});
