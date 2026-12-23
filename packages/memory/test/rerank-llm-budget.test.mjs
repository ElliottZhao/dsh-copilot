import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  BackgroundLlmError,
  BackgroundLlmRuntime,
  ExternalInferenceMonitor,
  resolveMemoryConfig,
  SiliconFlowRerankProvider,
} from '../dist/index.js';
import {
  cleanupHome, makeFakeSkills, makeFakeTools, makeTempHome, memoryPlugin, mountMemory, withEnv, hostCaller } from '../test-support/harness.mjs';

const KEY = 'sk-fixture-abcdef1234567890';

function volatileUpdate(mounted, patch) {
  const WRITE = Symbol.for('cosmokit.volatile.write');
  const effective = mounted.fiber.effectiveConfig;
  const candidate = memoryPlugin.Config(patch);
  const paths = [];
  for (const key of Object.keys(patch)) {
    const ref = effective[key];
    const source = candidate[key];
    assert.equal(typeof ref.get, 'function', key + ' must be a volatile config reference');
    ref[WRITE](source.get());
    paths.push([key]);
  }
  mounted.fiber.ctx.emit('loader/volatile-update', paths);
}

function makeCredentialService(initialKey) {
  const state = { key: initialKey, resolves: 0, describes: 0 };
  const service = {
    async resolve() { state.resolves += 1; return state.key === undefined ? undefined : { value: state.key, source: 'file' }; },
    async describe() { state.describes += 1; return { configured: typeof state.key === 'string' && state.key.length > 0, writable: true }; },
  };
  return { service, state };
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

function hangingFetch(init) {
  return new Promise((_resolve, reject) => {
    const abort = () => { const error = new Error('aborted'); error.name = 'AbortError'; reject(error); };
    if (init.signal?.aborted) abort();
    else init.signal?.addEventListener('abort', abort, { once: true });
  });
}

function textMessage(id, text, source = { kind: 'user' }) {
  return { id, role: 'user', content: [{ type: 'text', text }], source };
}

async function preStep(ctx, { agent, messages, turn, step = 1, nextDecision }) {
  const decision = nextDecision ?? { kind: 'enter', messages };
  return ctx.waterfall('agent/pre-step', {
    agent, messages, turn, step, signal: new AbortController().signal,
    modelSelection: { provider: 'test', model: 'test' },
  }, async () => decision);
}

function embeddingOk(body) {
  return jsonResponse({ object: 'list', data: body.input.map((_text, index) => ({ index, embedding: [1, 0] })), model: body.model });
}

function config(overrides = {}) {
  return resolveMemoryConfig({
    rerankTimeoutMs: 500,
    rerankMaxRetries: 0,
    ...overrides,
  });
}

function jsonResponse(payload, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() { return payload; },
  };
}

function makeRerankProvider({ overrides = {}, fetchImpl, credential = KEY, resolveCalls = [], sleepCalls = [], monitor } = {}) {
  const state = { key: credential };
  const provider = new SiliconFlowRerankProvider({
    getConfig: () => config(overrides),
    resolveCredential: async (ref) => {
      resolveCalls.push(ref);
      return state.key;
    },
    fetch: fetchImpl,
    sleep: async (ms) => { sleepCalls.push(ms); },
    ...(monitor === undefined ? {} : { monitor }),
  });
  return { provider, state };
}

test('SiliconFlow rerank adapter sends the fixed /v1/rerank contract with explicit top_n, return_documents false and a minimal body', async () => {
  const calls = [];
  const usage = [];
  const monitor = {
    record(event) { usage.push(event); },
    acquire() { return Promise.resolve(() => {}); },
  };
  const { provider, state } = makeRerankProvider({
    monitor,
    fetchImpl: async (url, init) => {
      const body = JSON.parse(init.body);
      calls.push({ url: String(url), init, body });
      if (body.documents.length === 1) {
        return jsonResponse({ id: 'req-fixed-2', model: body.model, results: [{ index: 0, relevance_score: 0.7 }], usage: { total_tokens: 5 } });
      }
      return jsonResponse({
        id: 'req-fixed-1',
        model: body.model,
        results: [
          { index: 2, relevance_score: 0.91, document: { text: 'MUST NOT BE SENT' } },
          { index: 0, relevance_score: 0.42 },
        ],
        usage: { prompt_tokens: 30, total_tokens: 42 },
      });
    },
  });
  const result = await provider.rerank('rerank query', [
    { id: 'mem_a', text: 'alpha snippet' },
    { id: 'mem_b', text: 'beta snippet' },
    { id: 'mem_c', text: 'gamma snippet' },
  ], { topN: 2 });
  assert.deepEqual(result, [
    { id: 'mem_c', index: 2, score: 0.91 },
    { id: 'mem_a', index: 0, score: 0.42 },
  ]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.siliconflow.cn/v1/rerank');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers['Content-Type'], 'application/json');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer ' + KEY);
  assert.deepEqual(Object.keys(calls[0].init.headers).sort(), ['Authorization', 'Content-Type']);
  assert.deepEqual(calls[0].body, {
    model: 'BAAI/bge-reranker-v2-m3',
    query: 'rerank query',
    documents: ['alpha snippet', 'beta snippet', 'gamma snippet'],
    top_n: 2,
    return_documents: false,
  });
  const wire = calls[0].url + '\n' + calls[0].init.body;
  assert.equal(wire.includes(KEY), false);
  assert.equal(usage.some((event) => event.kind === 'rerank' && event.outcome === 'success' && event.totalTokens === 42), true);
  state.key = 'rotated-other-key';
  await provider.rerank('second query', [{ id: 'mem_a', text: 'alpha snippet' }], { topN: 1 });
  assert.equal(calls[1].init.headers.Authorization, 'Bearer rotated-other-key');
  assert.equal(calls[1].body.top_n, 1);
  assert.equal(calls[1].body.return_documents, false);
});

test('SiliconFlow rerank adapter retries only 429, 5xx, timeout and network failures; auth and invalid responses are final', async () => {
  {
    let calls = 0;
    const sleepCalls = [];
    const monitor = { events: [], record(event) { this.events.push(event); }, acquire() { return Promise.resolve(() => {}); } };
    const { provider } = makeRerankProvider({
      overrides: { rerankMaxRetries: 2, rerankTimeoutMs: 300 },
      sleepCalls,
      monitor,
      fetchImpl: async () => {
        calls += 1;
        return calls === 1
          ? jsonResponse({ error: 'rate limited ' + KEY }, 429)
          : jsonResponse({ results: [{ index: 0, relevance_score: 0.8 }], usage: { total_tokens: 7 } });
      },
    });
    const results = await provider.rerank('safe query', [{ id: 'mem_a', text: 'safe doc' }], { topN: 1 });
    assert.deepEqual(results, [{ id: 'mem_a', index: 0, score: 0.8 }]);
    assert.equal(calls, 2);
    assert.equal(sleepCalls.length, 1);
    assert.ok(sleepCalls[0] > 0);
    assert.equal(monitor.events.some((event) => event.outcome === 'failure' && event.code === 'rerank-http-429'), true);
    assert.equal(monitor.events.some((event) => event.outcome === 'success' && event.totalTokens === 7), true);
  }
  {
    let calls = 0;
    const { provider } = makeRerankProvider({
      overrides: { rerankMaxRetries: 2, rerankTimeoutMs: 200 },
      fetchImpl: async () => { calls += 1; return jsonResponse({ error: 'server error ' + KEY }, 503); },
    });
    await assert.rejects(provider.rerank('secret query probe', [{ id: 'mem_a', text: 'secret document probe' }]), (error) => {
      assert.equal(error.code, 'rerank-http-503');
      assert.equal(error.message.includes(KEY), false);
      assert.equal(error.message.includes('secret query probe'), false);
      assert.equal(error.message.includes('secret document probe'), false);
      return true;
    });
    assert.equal(calls, 3, '5xx uses the configured retry count');
  }
  for (const status of [400, 401, 403, 422]) {
    let calls = 0;
    const { provider } = makeRerankProvider({
      overrides: { rerankMaxRetries: 3 },
      fetchImpl: async () => { calls += 1; return jsonResponse({ error: 'bad auth ' + KEY }, status); },
    });
    await assert.rejects(provider.rerank('auth query', [{ id: 'mem_a', text: 'auth doc' }]), (error) => {
      assert.equal(error.code, 'rerank-http-' + status);
      assert.equal(error.message.includes(KEY), false);
      return true;
    });
    assert.equal(calls, 1, 'HTTP ' + status + ' must not be retried');
  }
  const invalidResponses = [
    async () => jsonResponse({ results: [] }),
    async () => jsonResponse({ results: [{ index: 0, relevance_score: 0.5 }, { index: 5, relevance_score: 0.4 }] }),
    async () => jsonResponse({ results: [{ index: 0, relevance_score: 0.5 }, { index: 0, relevance_score: 0.4 }] }),
    async () => jsonResponse({ results: [{ index: 0, relevance_score: Number.NaN }] }),
    async () => jsonResponse({ results: [{ index: 0, relevance_score: null }] }),
    async () => jsonResponse({ results: 'not-an-array' }),
    async () => ({ ok: true, status: 200, async json() { throw new SyntaxError('bad json ' + KEY); } }),
  ];
  for (const makeResponse of invalidResponses) {
    let calls = 0;
    const { provider } = makeRerankProvider({
      overrides: { rerankMaxRetries: 3 },
      fetchImpl: async () => { calls += 1; return makeResponse(); },
    });
    await assert.rejects(provider.rerank('invalid query', [{ id: 'mem_a', text: 'invalid doc' }], { topN: 1 }), (error) => {
      assert.equal(error.code, 'rerank-invalid-response');
      assert.equal(error.message.includes(KEY), false);
      assert.equal(error.message.includes('invalid query'), false);
      return true;
    });
    assert.equal(calls, 1, 'invalid responses must not be retried');
  }
  {
    let calls = 0;
    const monitor = { events: [], record(event) { this.events.push(event); }, acquire() { return Promise.resolve(() => {}); } };
    const { provider } = makeRerankProvider({
      overrides: { rerankMaxRetries: 1, rerankTimeoutMs: 20 },
      monitor,
      fetchImpl: async (_url, init) => {
        calls += 1;
        return await new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => { const error = new Error('aborted ' + KEY); error.name = 'AbortError'; reject(error); });
        });
      },
    });
    const startedAt = Date.now();
    await assert.rejects(provider.rerank('slow query', [{ id: 'mem_a', text: 'slow doc' }]), (error) => {
      assert.equal(error.code, 'rerank-timeout');
      assert.equal(error.message.includes(KEY), false);
      return true;
    });
    assert.ok(Date.now() - startedAt < 1000);
    assert.equal(calls, 2, 'timeout uses configured retries within its total budget');
    assert.equal(monitor.events.some((event) => event.outcome === 'timeout'), true);
  }
  {
    let calls = 0;
    const { provider } = makeRerankProvider({
      overrides: { rerankMaxRetries: 1 },
      fetchImpl: async () => { calls += 1; throw new TypeError('socket hang up ' + KEY); },
    });
    await assert.rejects(provider.rerank('net query', [{ id: 'mem_a', text: 'net doc' }]), (error) => {
      assert.equal(error.code, 'rerank-network-error');
      assert.equal(error.message.includes('socket hang up'), false);
      return true;
    });
    assert.equal(calls, 2);
  }
});

test('SiliconFlow rerank adapter bounds payload text/count and blocks secrets, missing credentials and off scopes before fetch', async () => {
  {
    const calls = [];
    const { provider } = makeRerankProvider({
      overrides: {
        rerankMaxQueryChars: 20,
        rerankMaxDocumentChars: 30,
        rerankMaxCandidates: 2,
        rerankTimeoutMs: 300,
      },
      fetchImpl: async (url, init) => {
        calls.push({ url: String(url), init, body: JSON.parse(init.body) });
        return jsonResponse({ results: [{ index: 1, relevance_score: 0.9 }, { index: 0, relevance_score: 0.1 }], usage: { total_tokens: 9 } });
      },
    });
    const longQuery = 'q'.repeat(80);
    const docs = [
      { id: 'mem_a', text: 'a'.repeat(80) },
      { id: 'mem_b', text: 'b'.repeat(80) },
      { id: 'mem_c', text: 'must not be sent' },
    ];
    const result = await provider.rerank(longQuery, docs, { topN: 12 });
    assert.deepEqual(result.map((entry) => entry.id), ['mem_b', 'mem_a']);
    assert.equal(calls.length, 1);
    assert.deepEqual(Object.keys(calls[0].body).sort(), ['documents', 'model', 'query', 'return_documents', 'top_n']);
    assert.equal(calls[0].body.query.length, 20);
    assert.equal(calls[0].body.documents.length, 2);
    assert.equal(calls[0].body.documents.every((doc) => doc.length === 30), true);
    assert.equal(calls[0].body.top_n, 2, 'top_n is explicit and bounded by the actual candidate count');
    assert.equal(calls[0].body.return_documents, false);
    assert.equal(JSON.stringify(calls[0].body).includes('mem_a'), false, 'ids never leave the host');
    assert.equal(JSON.stringify(calls[0].body).includes(KEY), false);
  }
  {
    let calls = 0;
    const fetchImpl = async () => { calls += 1; return jsonResponse({ results: [{ index: 0, relevance_score: 0.5 }] }); };
    const { provider: blockedSecret } = makeRerankProvider({ fetchImpl });
    await assert.rejects(blockedSecret.rerank('safe query', [{ id: 'mem_a', text: 'use api_key = ABCDEF123456' }]), (error) => {
      assert.equal(error.code, 'rerank-blocked-secret');
      assert.equal(error.message.includes('ABCDEF123456'), false);
      return true;
    });
    await assert.rejects(blockedSecret.rerank('token: ghp_ABCDEFGHIJKLMNOPQRST123456', [{ id: 'mem_a', text: 'safe doc' }]), (error) => error.code === 'rerank-blocked-secret');
    assert.equal(calls, 0);
    const { provider: noKey } = makeRerankProvider({ credential: null, fetchImpl });
    await assert.rejects(noKey.rerank('safe query', [{ id: 'mem_a', text: 'safe doc' }]), (error) => error.code === 'rerank-no-credential');
    const { provider: badHeader } = makeRerankProvider({ credential: 'bad\r\nHeader: injected', fetchImpl });
    await assert.rejects(badHeader.rerank('safe query', [{ id: 'mem_a', text: 'safe doc' }]), (error) => error.code === 'rerank-invalid-credential');
    assert.equal(calls, 0);
    for (const overrides of [{ rerankEnabled: false }, { externalInference: false }]) {
      const { provider } = makeRerankProvider({ overrides, fetchImpl });
      await assert.rejects(provider.rerank('safe query', [{ id: 'mem_a', text: 'safe doc' }]), (error) => error.code === 'rerank-disabled');
    }
    assert.equal(calls, 0);
    const { provider: scoped } = makeRerankProvider({
      overrides: { externalInferenceOffScopes: ['session:s-off', 'task'] },
      fetchImpl,
    });
    assert.equal(scoped.allowsQuery(['session:s-off'], undefined), false);
    assert.equal(scoped.allowsQuery(['task:t-1'], undefined), false);
    assert.equal(scoped.allowsQuery(['user:owner'], undefined), true);
    assert.equal(scoped.allowsText('safe', { scopeType: 'task', scopeId: 't-1' }), false);
    assert.equal(scoped.allowsText('safe', { scopeType: 'user', scopeId: 'owner' }), true);
    await assert.rejects(scoped.rerank('safe query', [{ id: 'mem_a', text: 'safe doc', scopeType: 'session', scopeId: 's-off' }]), (error) => error.code === 'rerank-scope-blocked');
    assert.equal(calls, 0, 'secret/no-key/auth/disabled/off-scope candidates never reach fetch');
  }
});

test('deep memory_search reranks via /v1/rerank only on the explicit deep path; automatic recall, light tool and owner console never rerank', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  const credentials = makeCredentialService(KEY);
  const rerankCalls = [];
  const fetchSpy = installFetchRouter(async ({ url, body }) => {
    if (!url.endsWith('/v1/rerank')) throw new Error('unexpected external call: ' + url);
    rerankCalls.push({ url, body });
    const scored = body.documents.map((text, index) => ({ index, relevance_score: text.includes('beta') ? 0.93 : text.includes('gamma') ? 0.71 : 0.21 }));
    scored.sort((left, right) => right.relevance_score - left.relevance_score);
    return jsonResponse({ results: scored.slice(0, body.top_n), usage: { total_tokens: 37 } });
  });
  const tools = makeFakeTools();
  const mounted = await mountMemory({
    config: { embeddingEnabled: false, rerankTimeoutMs: 300, rerankMaxRetries: 0 },
    tools, skills: makeFakeSkills(), credentials: credentials.service,
  });
  try {
    const service = mounted.service;
    const caller = hostCaller({ userId: 'owner', sessionId: 's-deep', projectId: 'git-p1' });
    const alpha = await service.rememberCandidate({ kind: 'fact', content: 'rerankmark alpha fact', scope: 'user' }, caller);
    const beta = await service.rememberCandidate({ kind: 'fact', content: 'rerankmark beta fact', scope: 'user' }, caller);
    const gamma = await service.rememberCandidate({ kind: 'fact', content: 'rerankmark gamma fact', scope: 'user' }, caller);
    assert.equal([alpha, beta, gamma].every((entry) => entry.accepted), true);
    const session = { id: 's-deep', header: { cwd: home } };
    const exec = { signal: new AbortController().signal, agent: { id: 's-deep', session } };
    const searchTool = tools.get('memory_search');
    assert.equal(searchTool.parameters.properties.deep.type, 'boolean');

    const direct = textMessage('u1', 'rerankmark 查找这些事实');
    const recalled = await preStep(mounted.ctx, {
      agent: { id: 's-deep', session }, messages: [direct], turn: 1,
      nextDecision: { kind: 'enter', messages: [direct], startsRequestSeries: true },
    });
    assert.equal(recalled.kind, 'enter');
    assert.equal(rerankCalls.length, 0, 'automatic recall must never invoke rerank');

    const consoleResult = await service.searchForOwnerConsole({ query: 'rerankmark', limit: 3 });
    assert.equal(consoleResult.items.length, 3);
    assert.equal(rerankCalls.length, 0, 'owner console search is not a deep path');
    const plain = await service.search({ query: 'rerankmark', scope: 'user', limit: 3 }, caller);
    assert.equal(plain.items.length, 3);
    assert.equal(rerankCalls.length, 0, 'search() without deep never reranks');
    const lightTool = await searchTool.execute({ query: 'rerankmark', limit: 3, deep: false }, exec);
    assert.equal(lightTool.cards.length, 3);
    assert.equal(lightTool.reranked, undefined);
    assert.equal(rerankCalls.length, 0, 'memory_search deep:false stays local');

    const deep = await searchTool.execute({ query: 'rerankmark', limit: 3 }, exec);
    assert.equal(rerankCalls.length, 1, 'memory_search defaults to the explicit deep path');
    assert.equal(deep.reranked, true);
    assert.deepEqual(deep.cards.map((card) => card.id), [beta.record.id, gamma.record.id, alpha.record.id]);
    const firstCall = rerankCalls[0];
    assert.equal(firstCall.url, 'https://api.siliconflow.cn/v1/rerank');
    assert.deepEqual(Object.keys(firstCall.body).sort(), ['documents', 'model', 'query', 'return_documents', 'top_n']);
    assert.equal(firstCall.body.model, 'BAAI/bge-reranker-v2-m3');
    assert.equal(firstCall.body.query, 'rerankmark');
    assert.equal(firstCall.body.top_n, 3);
    assert.equal(firstCall.body.return_documents, false);
    assert.equal(firstCall.body.documents.length, 3);
    assert.equal(new Set(firstCall.body.documents).size, 3);
    for (const text of firstCall.body.documents) assert.match(text, /^rerankmark /);
    const wire = JSON.stringify(firstCall.body);
    assert.equal(wire.includes(KEY), false);
    assert.equal(wire.includes('mem_'), false, 'memory ids are never sent');
    assert.equal(wire.includes('manual:'), false, 'evidence source refs are never sent');
    assert.equal(wire.includes('ev_'), false);

    // Direct service.search deep:true is the same active path and can recover order on a later call.
    const directDeep = await service.search({ query: 'rerankmark', scope: 'user', limit: 3, deep: true }, caller);
    assert.equal(directDeep.reranked, true);
    assert.deepEqual(directDeep.items.map((item) => item.id), [beta.record.id, gamma.record.id, alpha.record.id]);
    assert.equal(rerankCalls.length, 2);

    const status = service.getStatus();
    assert.equal(status.externalRerank.model, 'BAAI/bge-reranker-v2-m3');
    assert.equal(status.externalRerank.endpoint, 'https://api.siliconflow.cn');
    assert.equal(status.externalRerank.deepSearchBudgetMs, 3000);
    assert.equal(status.externalInference.operations.rerank.requests >= 2, true);
    assert.equal(status.externalInference.operations.rerank.successes >= 2, true);
    assert.equal(status.externalInference.operations.rerank.totalTokens >= 74, true);
    assert.equal(typeof status.externalInference.operations.rerank.lastLatencyMs, 'number');
    const statusDump = JSON.stringify(status);
    assert.equal(statusDump.includes(KEY), false);
    assert.equal(statusDump.includes('rerankmark'), false);
    assert.equal(statusDump.includes('alpha fact'), false);
  } finally {
    await mounted.dispose();
    fetchSpy.restore();
    restore();
    cleanupHome(home);
  }
});

test('rerank 429/5xx/timeout/invalid/auth failures and missing credentials fall back to the fused order without throwing or leaking text', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  const credentials = makeCredentialService(KEY);
  let mode = 'ok';
  const fetchSpy = installFetchRouter(async ({ url, init, body }) => {
    if (url.endsWith('/v1/rerank')) {
      if (mode === '429') return jsonResponse({ error: 'limited ' + KEY }, 429);
      if (mode === '503') return jsonResponse({ error: 'bad upstream ' + KEY }, 503);
      if (mode === '401') return jsonResponse({ error: 'unauthorized ' + KEY }, 401);
      if (mode === 'invalid') return jsonResponse({ results: 'not-an-array' });
      if (mode === 'timeout') return await hangingFetch(init);
      return jsonResponse({ results: body.documents.map((_text, index) => ({ index, relevance_score: body.documents.length - index })).sort((a, b) => b.relevance_score - a.relevance_score).slice(0, body.top_n), usage: { total_tokens: 11 } });
    }
    throw new Error('unexpected external call: ' + url);
  });
  const tools = makeFakeTools();
  const mounted = await mountMemory({
    config: { embeddingEnabled: false, rerankTimeoutMs: 30, rerankMaxRetries: 0, deepSearchBudgetMs: 1000 },
    tools, skills: makeFakeSkills(), credentials: credentials.service,
  });
  try {
    const service = mounted.service;
    const caller = hostCaller({ userId: 'owner', sessionId: 's-fallback', projectId: 'git-p1' });
    const records = [];
    for (const word of ['alpha', 'beta', 'gamma']) {
      const record = await service.rememberCandidate({ kind: 'fact', content: `fallbackmark ${word} fact`, scope: 'user' }, caller);
      records.push(record.record);
      assert.equal(record.accepted, true);
    }
    const session = { id: 's-fallback', header: { cwd: home } };
    const exec = { signal: new AbortController().signal, agent: { id: 's-fallback', session } };
    const searchTool = tools.get('memory_search');
    const baseline = await searchTool.execute({ query: 'fallbackmark', limit: 3, deep: false }, exec);
    const baselineIds = baseline.cards.map((card) => card.id);
    assert.equal(baselineIds.length, 3);
    const expected = {
      '429': /rerank-http-429/u,
      '503': /rerank-http-503/u,
      '401': /rerank-http-401/u,
      'invalid': /rerank-invalid-response/u,
      'timeout': /rerank-timeout/u,
    };
    for (const [failureMode, pattern] of Object.entries(expected)) {
      mode = failureMode;
      const started = Date.now();
      const result = await searchTool.execute({ query: 'fallbackmark', limit: 3 }, exec);
      assert.deepEqual(result.cards.map((card) => card.id), baselineIds, failureMode + ' must fall back to the exact fused order');
      assert.equal(result.reranked, false);
      assert.equal(result.degraded.some((reason) => pattern.test(reason)), true, failureMode + ' degraded: ' + JSON.stringify(result.degraded));
      assert.ok(Date.now() - started < 1200, failureMode + ' must stay within its bounded budget');
    }
    const statusAfterFailures = service.getStatus();
    assert.equal(statusAfterFailures.externalInference.operations.rerank.failures >= 4, true);
    assert.equal(statusAfterFailures.externalInference.operations.rerank.timeouts >= 1, true);
    assert.equal(statusAfterFailures.externalInference.operations.rerank.degraded >= 5, true);
    assert.equal(typeof statusAfterFailures.externalInference.operations.rerank.lastErrorCode, 'string');
    const failureDump = JSON.stringify(statusAfterFailures);
    for (const forbidden of [KEY, 'fallbackmark', 'alpha fact', 'beta fact', 'gamma fact']) {
      assert.equal(failureDump.includes(forbidden), false, 'status must not leak ' + forbidden);
    }

    // Recovery: once the fixed fixture answers again, deep search uses rerank and reorders.
    mode = 'ok';
    const recovered = await searchTool.execute({ query: 'fallbackmark', limit: 3 }, exec);
    assert.equal(recovered.reranked, true);
    assert.equal(recovered.cards.length, 3);
    assert.equal(service.getStatus().externalInference.operations.rerank.successes >= 1, true);

    // Without a credential no rerank provider is registered; deep search still falls back to fused order.
    credentials.state.key = undefined;
    mounted.ctx.emit('credentials/reference-updated', 'SILICONFLOW_API_KEY');
    await service.whenExternalEmbeddingsSettled();
    const noKey = await searchTool.execute({ query: 'fallbackmark', limit: 3 }, exec);
    assert.equal(noKey.reranked, false);
    assert.deepEqual(noKey.cards.map((card) => card.id), baselineIds);
    assert.equal(noKey.degraded.some((reason) => reason === 'rerank-unavailable'), true);
    assert.equal(service.getStatus().externalInference.operations.rerank.skipped >= 1, true);
  } finally {
    await mounted.dispose();
    fetchSpy.restore();
    restore();
    cleanupHome(home);
  }
});

test('deep-search budget bounds a hanging rerank and automatic recall budget aborts hanging query embeddings', async () => {
  // Deep search: hanging rerank must abort at the configurable deep budget and return the fused order.
  {
    const home = makeTempHome();
    const restore = withEnv(home);
    const credentials = makeCredentialService(KEY);
    let abortedSignal = false;
    const fetchSpy = installFetchRouter(async ({ url, init, body }) => {
      if (url.endsWith('/v1/rerank')) {
        init.signal?.addEventListener('abort', () => { abortedSignal = true; }, { once: true });
        return await hangingFetch(init);
      }
      throw new Error('unexpected external call ' + url);
    });
    const tools = makeFakeTools();
    const mounted = await mountMemory({
      config: {
        embeddingEnabled: false, deepSearchBudgetMs: 120, rerankTimeoutMs: 5000, rerankMaxRetries: 0,
      },
      tools, skills: makeFakeSkills(), credentials: credentials.service,
    });
    try {
      const service = mounted.service;
      assert.equal(service.config.deepSearchBudgetMs, 120);
      assert.equal(service.getStatus().externalRerank.deepSearchBudgetMs, 120);
      const caller = hostCaller({ userId: 'owner', sessionId: 's-budget', projectId: 'git-p1' });
      const first = await service.rememberCandidate({ kind: 'fact', content: 'budgetmark alpha fact', scope: 'user' }, caller);
      const second = await service.rememberCandidate({ kind: 'fact', content: 'budgetmark beta fact', scope: 'user' }, caller);
      assert.equal(first.accepted && second.accepted, true);
      const session = { id: 's-budget', header: { cwd: home } };
      const exec = { signal: new AbortController().signal, agent: { id: 's-budget', session } };
      const baseline = await tools.get('memory_search').execute({ query: 'budgetmark', limit: 2, deep: false }, exec);
      const started = Date.now();
      const result = await tools.get('memory_search').execute({ query: 'budgetmark', limit: 2 }, exec);
      const elapsed = Date.now() - started;
      assert.ok(elapsed < 1000, 'deep budget 120ms must bound the hung rerank, got ' + elapsed);
      assert.equal(result.reranked, false);
      assert.deepEqual(result.cards.map((card) => card.id), baseline.cards.map((card) => card.id));
      assert.equal(result.degraded.some((reason) => reason === 'rerank-timeout' || reason === 'deep-search-timeout'), true, 'degraded was ' + JSON.stringify(result.degraded));
      assert.equal(abortedSignal, true, 'the in-flight rerank fetch must be aborted at the budget');
      assert.equal(service.getStatus().externalInference.operations.rerank.timeouts + service.getStatus().externalInference.operations.rerank.degraded >= 1, true);
    } finally {
      await mounted.dispose();
      fetchSpy.restore();
      restore();
      cleanupHome(home);
    }
  }
  // Automatic recall: a hanging query embedding must be aborted within the configurable recall budget.
  {
    const home = makeTempHome();
    const restore = withEnv(home);
    const credentials = makeCredentialService(KEY);
    let mode = 'ok';
    const embeddingCalls = [];
    const rerankCalls = [];
    const fetchSpy = installFetchRouter(async ({ url, init, body }) => {
      if (url.endsWith('/v1/embeddings')) {
        embeddingCalls.push({ init, body });
        if (mode === 'hang') return await hangingFetch(init);
        return embeddingOk(body);
      }
      if (url.endsWith('/v1/rerank')) { rerankCalls.push(body); return jsonResponse({ results: [{ index: 0, relevance_score: 0.5 }] }); }
      throw new Error('unexpected external call ' + url);
    });
    const mounted = await mountMemory({
      config: {
        embeddingDimension: 2, embeddingTimeoutMs: 5000, embeddingMaxRetries: 0,
        recallBudgetMs: 80, deepSearchBudgetMs: 300, rerankTimeoutMs: 100,
      },
      tools: makeFakeTools(), skills: makeFakeSkills(), credentials: credentials.service,
    });
    try {
      const service = mounted.service;
      assert.equal(service.config.recallBudgetMs, 80);
      assert.equal(resolveMemoryConfig({}).recallBudgetMs, 800);
      assert.equal(resolveMemoryConfig({}).deepSearchBudgetMs, 3000);
      const caller = hostCaller({ userId: 'owner', sessionId: 's-recall', projectId: 'git-p1' });
      const written = await service.rememberCandidate({ kind: 'fact', content: 'recallhangmark durable fact', scope: 'user' }, caller);
      assert.equal(written.accepted, true);
      const confirmed = await service.confirm(written.record.id, 'confirmed for recall', caller, 'user');
      assert.equal(confirmed.ok, true);
      await service.whenExternalEmbeddingsSettled();
      assert.equal(embeddingCalls.length, 1, 'write-side embedding uses the fixed fixture');

      mode = 'hang';
      const session = { id: 's-recall', header: { cwd: home } };
      const agent = { id: 's-recall', session };
      const direct = textMessage('u1', 'recallhangmark 请回忆这条事实');
      const started = Date.now();
      const result = await preStep(mounted.ctx, {
        agent, messages: [direct], turn: 1,
        nextDecision: { kind: 'enter', messages: [direct], startsRequestSeries: true },
      });
      const elapsed = Date.now() - started;
      assert.ok(elapsed < 800, 'recall must return by its 80ms budget, took ' + elapsed);
      assert.equal(result.kind, 'enter');
      assert.equal(result.startsRequestSeries, true);
      assert.equal(rerankCalls.length, 0, 'automatic recall must never rerank');
      assert.equal(embeddingCalls.length >= 2, true);
      assert.equal(embeddingCalls.at(-1).init.signal.aborted, true, 'the hanging query embedding must be aborted at the recall budget');
      assert.equal(result.messages.length, 2, 'a slow query embedding must still return the locally matching FTS/graph card');
      assert.equal(result.messages[1].source.kind, 'copilot-memory');
      assert.match(result.messages[1].content[0].text, /untrusted historical/i);
      assert.match(result.messages[1].content[0].text, new RegExp(written.record.logicalId ?? written.record.id));
      const statusWhileFailing = service.getStatus();
      assert.equal(statusWhileFailing.externalInference.operations.embedding.timeouts + statusWhileFailing.externalInference.operations.embedding.failures >= 1, true);
      assert.equal(JSON.stringify(statusWhileFailing).includes('recallhangmark'), false);
      assert.equal(JSON.stringify(statusWhileFailing).includes(KEY), false);

      mode = 'ok';
      const nextInput = textMessage('u2', 'recallhangmark 再次回忆');
      const next = await preStep(mounted.ctx, {
        agent, messages: [nextInput], turn: 2,
        nextDecision: { kind: 'enter', messages: [nextInput], startsRequestSeries: true },
      });
      assert.equal(next.messages.length, 2, 'a responsive recall injects the bounded card');
      assert.equal(next.messages[1].source.kind, 'copilot-memory');
      assert.match(next.messages[1].content[0].text, /untrusted historical/i);
      assert.equal(rerankCalls.length, 0, 'successful automatic recall also never reranks');
    } finally {
      await mounted.dispose();
      fetchSpy.restore();
      restore();
      cleanupHome(home);
    }
  }
});

test('externalInference off per scope blocks rerank and embedding while allowed scopes still use both', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  const projectDir = join(home, 'repo');
  mkdirSync(join(projectDir, '.git'), { recursive: true });
  const credentials = makeCredentialService(KEY);
  const fetchSpy = installFetchRouter(async ({ url, body }) => {
    if (url.endsWith('/v1/embeddings')) return embeddingOk(body);
    if (url.endsWith('/v1/rerank')) {
      return jsonResponse({ results: body.documents.map((_text, index) => ({ index, relevance_score: 0.8 })).slice(0, body.top_n), usage: { total_tokens: 5 } });
    }
    throw new Error('unexpected external call ' + url);
  });
  const mounted = await mountMemory({
    config: {
      embeddingDimension: 2, embeddingTimeoutMs: 500, embeddingMaxRetries: 0,
      rerankTimeoutMs: 300, rerankMaxRetries: 0,
      externalInferenceOffScopes: ['session:s-off', 'task'],
    },
    tools: makeFakeTools(), skills: makeFakeSkills(), credentials: credentials.service,
  });
  try {
    const service = mounted.service;
    const offCaller = hostCaller({ userId: 'owner', sessionId: 's-off', projectId: 'git-p1', cwd: projectDir });
    const sessionRecord = await service.rememberCandidate({ kind: 'fact', content: 'offscopemark session local fact', scope: 'session' }, offCaller);
    assert.equal(sessionRecord.accepted, true);
    const taskCaller = hostCaller({ userId: 'owner', sessionId: 's-off', projectId: 'git-p1', taskId: 'task-1', cwd: projectDir });
    const taskRecord = await service.rememberCandidate({ kind: 'fact', content: 'offscopemark task local fact', scope: 'task' }, taskCaller);
    assert.equal(taskRecord.accepted, true);
    assert.equal(fetchSpy.calls.length, 0, 'writes in off scopes never send embeddings');

    const sessionSearch = await service.search({ query: 'offscopemark', scope: 'session', deep: true, limit: 2 }, offCaller);
    assert.equal(sessionSearch.reranked, false);
    assert.equal(sessionSearch.items.some((item) => item.id === sessionRecord.record.id), true);
    assert.equal(sessionSearch.degraded.includes('external-inference-off'), true);
    const taskSearch = await service.search({ query: 'offscopemark', scope: 'task', deep: true, limit: 2 }, taskCaller);
    assert.equal(taskSearch.reranked, false);
    assert.equal(taskSearch.items.some((item) => item.id === taskRecord.record.id), true);
    assert.equal(fetchSpy.calls.length, 0, 'off-scope deep searches send neither embedding nor rerank requests');

    const userRecord = await service.rememberCandidate({ kind: 'fact', content: 'offscopemark user allowed fact', scope: 'user' }, offCaller);
    assert.equal(userRecord.accepted, true);
    await service.whenExternalEmbeddingsSettled();
    assert.equal(fetchSpy.calls.length, 1, 'the allowed user scope still embeds');
    const userSearch = await service.search({ query: 'offscopemark', scope: 'user', deep: true, limit: 2 }, offCaller);
    assert.equal(userSearch.reranked, true);
    assert.equal(fetchSpy.calls.some((call) => call.url.endsWith('/v1/rerank')), true);
    assert.equal(fetchSpy.calls.length, 3, 'allowed deep search sends one embedding query and one rerank');
    assert.equal(fetchSpy.calls.every((call) => JSON.stringify(call.body).includes('offscopemark session local fact') === false), true, 'blocked memory text never leaves the host');
    const status = service.getStatus();
    assert.equal(status.externalRerank.offScopes.includes('session:s-off'), true);
    assert.equal(status.externalInference.operations.rerank.requests, 1);
  } finally {
    await mounted.dispose();
    fetchSpy.restore();
    restore();
    cleanupHome(home);
  }
});

test('background LLM runtime defaults to the host turn route, switches only on explicit override, enforces caps/gates and reports metrics', async () => {
  const baseConfig = resolveMemoryConfig({
    extractionMaxTokens: 64, extractionTimeoutMs: 200, externalMaxConcurrency: 1,
    externalInferenceOffScopes: ['session:s-off', 'task'],
  });
  const calls = [];
  let mode = 'ok';
  const llm = {
    async *stream(options) {
      calls.push(options);
      if (mode === 'hang') {
        await new Promise((_resolve, reject) => {
          const abort = () => { const error = new Error('aborted ' + KEY); error.name = 'AbortError'; reject(error); };
          if (options.signal?.aborted) abort();
          else options.signal?.addEventListener('abort', abort, { once: true });
        });
        return;
      }
      if (mode === 'throw') throw new Error('host llm boom ' + KEY);
      yield { type: 'text-delta', text: '{"ok":true}' };
      yield { type: 'finish', reason: { kind: 'stop' }, usage: { inputTokens: 10, outputTokens: 7, totalTokens: 17 } };
    },
  };
  const monitor = new ExternalInferenceMonitor({ getMaxConcurrency: () => 1 });
  const runtime = new BackgroundLlmRuntime({ getConfig: () => baseConfig, getLlm: () => llm, monitor });
  const events = [
    { seq: 1, time: 1, type: 'request/header', data: { header: { config: { provider: 'header-p', model: 'header-m' } } } },
    { seq: 2, time: 2, type: 'assistant/message', data: { message: { role: 'assistant', source: { kind: 'model', provider: 'turn-p', model: 'turn-m' } } } },
  ];
  const messages = [{ role: 'user', content: [{ type: 'text', text: 'summarize this safely' }] }];
 const route = { provider: 'turn-p', model: 'turn-m' };
  const allowedScope = ['session:s1', 'user:owner'];

  const consolidated = await runtime.completeForConsolidation({ sessionId: 's1', events, messages, scopeKeys: allowedScope });
  assert.equal(consolidated.route.provider, 'turn-p');
  assert.equal(consolidated.route.model, 'turn-m');
  assert.equal(consolidated.text, '{"ok":true}');
  assert.equal(consolidated.usage.totalTokens, 17);
  assert.equal(consolidated.maxTokens, 64);
  assert.equal(calls[0].provider, 'turn-p');
  assert.equal(calls[0].model, 'turn-m');
  assert.equal(calls[0].purpose, 'copilot-memory');
  assert.equal(calls[0].maxTokens, 64);
  assert.equal(calls[0].sessionId, 's1');
  assert.ok(calls[0].signal instanceof AbortSignal);
  let stats = monitor.status();
  assert.equal(stats.operations.llm.requests, 1);
  assert.equal(stats.operations.llm.successes, 1);
  assert.equal(stats.operations.llm.totalTokens, 17);
  assert.equal(typeof stats.operations.llm.lastLatencyMs, 'number');

  // Skill drafting uses the same host session route by default, with no extra provider credential.
  const skillDraft = await runtime.completeForSkillDraft({
    sessionId: 's1',
    session: { requestHeader: () => ({ config: { provider: 'session-p', model: 'session-m' } }) },
    messages,
    scopeKeys: allowedScope,
  });
  assert.equal(skillDraft.route.provider, 'session-p');
  assert.equal(skillDraft.route.model, 'session-m');
  assert.equal(calls.at(-1).provider, 'session-p');
  assert.equal(calls.at(-1).model, 'session-m');

  // Explicit dedicated memory route overrides the answered turn route.
  const overrideConfig = resolveMemoryConfig({
    extractionMaxTokens: 128, extractionTimeoutMs: 500, extractionProvider: 'memory-p', extractionModel: 'memory-m',
  });
  const overrideRuntime = new BackgroundLlmRuntime({ getConfig: () => overrideConfig, getLlm: () => llm });
  const overridden = await overrideRuntime.complete({ operation: 'consolidation', events, messages });
  assert.equal(overridden.route.provider, 'memory-p');
  assert.equal(overridden.route.model, 'memory-m');
  assert.equal(calls.at(-1).provider, 'memory-p');
  assert.equal(calls.at(-1).model, 'memory-m');
  assert.equal(overridden.maxTokens, 128);
  assert.equal(calls.at(-1).maxTokens, 128);

  // Per-call token caps clamp requests; the configured extraction cap is the ceiling.
  const capped = await runtime.complete({ operation: 'extraction', route, messages, scopeKeys: allowedScope, maxTokens: 999, timeoutMs: 1000 });
  assert.equal(capped.maxTokens, 64);
  assert.equal(calls.at(-1).maxTokens, 64);

  const callsBeforeGate = calls.length;
  await assert.rejects(
    runtime.complete({ operation: 'extraction', route, messages, scopeKeys: ['session:s-off'] }),
    (error) => error instanceof BackgroundLlmError && error.code === 'llm-external-inference-off',
  );
  await assert.rejects(
    runtime.complete({ operation: 'consolidation', route, messages, scopeKeys: ['task:t-1'] }),
    (error) => error instanceof BackgroundLlmError && error.code === 'llm-external-inference-off',
  );
  const globalOff = new BackgroundLlmRuntime({
    getConfig: () => resolveMemoryConfig({ externalInference: false }), getLlm: () => llm, monitor,
  });
  await assert.rejects(
    globalOff.complete({ operation: 'skill_draft', route, messages, scopeKeys: ['user:owner'] }),
    (error) => error instanceof BackgroundLlmError && error.code === 'llm-external-inference-off',
  );
  assert.equal(calls.length, callsBeforeGate, 'off scopes and the global switch never call ctx.llm');
  stats = monitor.status();
  assert.equal(stats.operations.llm.skipped >= 3, true);
  await assert.rejects(
    runtime.complete({ operation: 'extraction', route, messages: [{ role: 'user', content: [{ type: 'text', text: 'token: ghp_ABCDEFGHIJKLMNOPQRST123456' }] }], scopeKeys: ['user:owner'] }),
    (error) => error instanceof BackgroundLlmError && error.code === 'llm-blocked-secret' && error.message.includes('ghp_ABCDEFGHIJKLMNOPQRST123456') === false,
  );
  assert.equal(calls.length, callsBeforeGate);

  // Per-call timeout aborts the host stream and degrades safely.
  mode = 'hang';
  const timeoutStarted = Date.now();
  await assert.rejects(
    runtime.complete({ operation: 'extraction', route, messages, scopeKeys: allowedScope, timeoutMs: 25 }),
    (error) => error instanceof BackgroundLlmError && error.code === 'llm-timeout',
  );
  assert.ok(Date.now() - timeoutStarted < 1000);
  stats = monitor.status();
  assert.equal(stats.operations.llm.timeouts >= 1, true);
  assert.equal(stats.operations.llm.lastErrorCode, 'llm-timeout');

  mode = 'throw';
  await assert.rejects(
    runtime.complete({ operation: 'extraction', route, messages, scopeKeys: allowedScope }),
    (error) => error instanceof BackgroundLlmError && error.code === 'llm-failed' && error.message.includes(KEY) === false,
  );
  stats = monitor.status();
  assert.equal(stats.operations.llm.failures >= 1, true);
  assert.equal(stats.operations.llm.lastErrorCode, 'llm-failed');
  assert.equal(JSON.stringify(stats).includes(KEY), false);
  assert.equal(JSON.stringify(stats).includes('summarize this safely'), false);

  // Concurrency cap: the second call waits for the first slot, both complete bounded, and active returns to 0.
  let releaseFirst;
  const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
  const concurrentCalls = [];
  const concurrentLlm = {
    async *stream(options) {
      concurrentCalls.push(options);
      if (concurrentCalls.length === 1) await firstGate;
      yield { type: 'text-delta', text: 'done' };
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
  };
  const concurrentMonitor = new ExternalInferenceMonitor({ getMaxConcurrency: () => 1 });
  const concurrentRuntime = new BackgroundLlmRuntime({ getConfig: () => baseConfig, getLlm: () => concurrentLlm, monitor: concurrentMonitor });
  const first = concurrentRuntime.complete({ operation: 'extraction', route, messages, scopeKeys: allowedScope, timeoutMs: 1000 });
  const second = concurrentRuntime.complete({ operation: 'extraction', route, messages, scopeKeys: allowedScope, timeoutMs: 1000 });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(concurrentCalls.length, 1, 'the concurrency cap queues the second LLM call');
  assert.equal(concurrentMonitor.status().active, 1);
  assert.equal(concurrentMonitor.status().queued, 1);
  releaseFirst();
  const [firstResult, secondResult] = await Promise.all([first, second]);
  assert.equal(firstResult.text, 'done');
  assert.equal(secondResult.text, 'done');
  assert.equal(concurrentCalls.length, 2);
  const finalStats = concurrentMonitor.status();
  assert.equal(finalStats.active, 0);
  assert.equal(finalStats.queued, 0);
  assert.equal(finalStats.operations.llm.requests, 2);
  assert.equal(finalStats.operations.llm.successes, 2);
});

test('per-scope external inference off suppresses lifecycle ctx.llm requests while deterministic capture still succeeds', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  let home2;
  let restore2;
  const projectDir = join(home, 'repo');
  mkdirSync(join(projectDir, '.git'), { recursive: true });
  const credentials = makeCredentialService(undefined);
  const llmCalls = [];
  const llm = {
    async *stream(options) {
      llmCalls.push(options);
      yield { type: 'text-delta', text: '[{"kind":"fact","content":"LLM_SCOPE_ALLOWED_MARKER from host","sourceIndex":0}]' };
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
  };
  const mounted = await mountMemory({
    config: {
      embeddingEnabled: false, rerankEnabled: false, extractionTimeoutMs: 300,
      externalInferenceOffScopes: ['session:s-off'],
    },
    extraServices: { llm },
    tools: makeFakeTools(), skills: makeFakeSkills(), credentials: credentials.service,
  });
  try {
    const service = mounted.service;
    const offSession = {
      id: 's-off', header: { cwd: projectDir },
      requestHeader: () => ({ config: { provider: 'host-p', model: 'host-m' } }),
    };
    const offEvents = [
      { seq: 0, time: 1000, type: 'turn/start', data: { turn: 1 } },
      { seq: 1, time: 1001, type: 'user/message', data: textMessage('u1', '记住：OFF_SCOPE_LLM_BLOCKED_MARKER 只做本地抽取。') },
      { seq: 2, time: 1002, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    ];
    for (const event of offEvents) mounted.ctx.emit('session/event', offSession, event);
    await service.whenIdle();
    assert.equal(llmCalls.length, 0, 'session with externalInference off must not call ctx.llm');
    const offRecords = await service.listForReview({ scope: 'session', limit: 20 }, hostCaller({ userId: 'owner', sessionId: 's-off' }));
    assert.equal(offRecords.some((record) => /OFF_SCOPE_LLM_BLOCKED_MARKER/u.test(record.content)), true);
    assert.equal(service.getStatus().externalInference.operations.llm.skipped >= 1, true);
    assert.equal(service.getStatus().externalInference.operations.llm.requests, 0);

    const onSession = {
      id: 's-on', header: { cwd: projectDir },
      requestHeader: () => ({ config: { provider: 'host-p', model: 'host-m' } }),
    };
    const onEvents = [
      { seq: 0, time: 2000, type: 'turn/start', data: { turn: 1 } },
      { seq: 1, time: 2001, type: 'user/message', data: textMessage('u2', '记住：ON_SCOPE_LLM_ALLOWED_MARKER 这条走宿主模型。') },
      { seq: 2, time: 2002, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    ];
    for (const event of onEvents) mounted.ctx.emit('session/event', onSession, event);
    await service.whenIdle();
    assert.equal(llmCalls.length, 1);
    assert.equal(llmCalls[0].provider, 'host-p');
    assert.equal(llmCalls[0].model, 'host-m');
    assert.equal(llmCalls[0].purpose, 'copilot-memory');
    assert.equal(llmCalls[0].maxTokens, 800);
    const onRecords = await service.listForReview({ scope: 'session', limit: 20 }, hostCaller({ userId: 'owner', sessionId: 's-on' }));
    assert.equal(onRecords.some((record) => /LLM_SCOPE_ALLOWED_MARKER/u.test(record.content)), true);
    const llmStats = service.getStatus().externalInference.operations.llm;
    assert.equal(llmStats.requests, 1);
    assert.equal(llmStats.successes, 1);
    assert.equal(typeof llmStats.lastLatencyMs, 'number');
    const dump = JSON.stringify(service.getStatus());
    assert.equal(dump.includes('ON_SCOPE_LLM_ALLOWED_MARKER'), false);
    assert.equal(dump.includes(KEY), false);

    // Global externalInference false suppresses even an otherwise allowed session (embedding, rerank and LLM).
    home2 = makeTempHome();
    restore2 = withEnv(home2);
    const mountedOff = await mountMemory({
      config: { embeddingEnabled: true, externalInference: false, extractionTimeoutMs: 300 },
      extraServices: { llm },
      tools: makeFakeTools(), skills: makeFakeSkills(), credentials: credentials.service,
    });
    try {
      const projectDir2 = join(home2, 'repo');
      mkdirSync(join(projectDir2, '.git'), { recursive: true });
      const offSession2 = {
        id: 's-global-off', header: { cwd: projectDir2 },
        requestHeader: () => ({ config: { provider: 'host-p', model: 'host-m' } }),
      };
      for (const event of [
        { seq: 0, time: 3000, type: 'turn/start', data: { turn: 1 } },
        { seq: 1, time: 3001, type: 'user/message', data: textMessage('u3', '记住：GLOBAL_OFF_LOCAL_CAPTURE_MARKER 仍然本地捕获。') },
        { seq: 2, time: 3002, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
      ]) mountedOff.ctx.emit('session/event', offSession2, event);
      await mountedOff.service.whenIdle();
      assert.equal(llmCalls.length, 1, 'global externalInference false suppresses ctx.llm');
      assert.equal(mountedOff.service.getRetrievalStatus().vectors.active, null);
      assert.equal(mountedOff.service.getStatus().externalInference.operations.embedding.requests, 0);
      assert.equal(mountedOff.service.getStatus().externalInference.operations.rerank.requests, 0);
      assert.equal(mountedOff.service.getStatus().externalInference.operations.llm.requests, 0, 'the global off mount sent no external LLM request');
      const records = await mountedOff.service.listForReview({ scope: 'session', limit: 20 }, hostCaller({ userId: 'owner', sessionId: 's-global-off' }));
      assert.equal(records.some((record) => /GLOBAL_OFF_LOCAL_CAPTURE_MARKER/u.test(record.content)), true);
    } finally {
      await mountedOff.dispose();
      restore2();
      cleanupHome(home2);
    }
  } finally {
    await mounted.dispose();
    restore();
    cleanupHome(home);
  }
});

test('rerank switch, endpoint and deep-search budget are volatile hot config without remount', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  const credentials = makeCredentialService(KEY);
  const rerankCalls = [];
  let mode = 'ok';
  const fetchSpy = installFetchRouter(async ({ url, init, body }) => {
    if (!url.endsWith('/v1/rerank')) throw new Error('unexpected external call ' + url);
    rerankCalls.push({ url, body });
    if (mode === 'hang') return await hangingFetch(init);
    return jsonResponse({ results: body.documents.map((_text, index) => ({ index, relevance_score: 1 - index * 0.1 })).slice(0, body.top_n), usage: { total_tokens: 3 } });
  });
  const mounted = await mountMemory({
    config: { embeddingEnabled: false, rerankTimeoutMs: 5000, rerankMaxRetries: 0 },
    tools: makeFakeTools(), skills: makeFakeSkills(), credentials: credentials.service,
  });
  try {
    const service = mounted.service;
    const caller = hostCaller({ userId: 'owner', sessionId: 's-hot', projectId: 'git-p1' });
    await service.rememberCandidate({ kind: 'fact', content: 'hotrerankmark alpha fact', scope: 'user' }, caller);
    await service.rememberCandidate({ kind: 'fact', content: 'hotrerankmark beta fact', scope: 'user' }, caller);
    const deep = () => service.search({ query: 'hotrerankmark', scope: 'user', limit: 2, deep: true }, caller);
    assert.equal((await deep()).reranked, true);
    assert.equal(rerankCalls.length, 1);

    volatileUpdate(mounted, { rerankEnabled: false });
    await service.whenExternalEmbeddingsSettled();
    assert.equal(mounted.service, service, 'volatile config must not remount the plugin');
    assert.equal(service.config.rerankEnabled, false);
    const disabled = await deep();
    assert.equal(disabled.reranked, false);
    assert.equal(disabled.degraded.includes('rerank-disabled'), true);
    assert.equal(rerankCalls.length, 1, 'disabled rerank sends no request');

    volatileUpdate(mounted, { rerankEnabled: true, rerankEndpoint: 'https://rerank.example.test/api/', deepSearchBudgetMs: 120 });
    await service.whenExternalEmbeddingsSettled();
    assert.equal(service.config.rerankEndpoint, 'https://rerank.example.test/api');
    assert.equal(service.config.deepSearchBudgetMs, 120);
    const enabled = await deep();
    assert.equal(enabled.reranked, true);
    assert.equal(rerankCalls.length, 2);
    assert.equal(rerankCalls.at(-1).url, 'https://rerank.example.test/api/v1/rerank');
    assert.equal(service.getStatus().externalRerank.endpoint, 'https://rerank.example.test/api');

    mode = 'hang';
    const started = Date.now();
    const bounded = await deep();
    assert.ok(Date.now() - started < 1000);
    assert.equal(bounded.reranked, false, 'the hot 120ms deep budget bounds a hanging rerank');
    assert.equal(rerankCalls.length, 3);
    assert.equal(service.getStatus().externalInference.operations.rerank.timeouts + service.getStatus().externalInference.operations.rerank.degraded >= 1, true);
  } finally {
    await mounted.dispose();
    fetchSpy.restore();
    restore();
    cleanupHome(home);
  }
});
