import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
// DB-mechanics/fault-injection fixtures are confined to test-support/db-faults.mjs; behavioral assertions use public contracts.
import { openRawDb } from '../test-support/db-faults.mjs';
import { join } from 'node:path';
import {
  SiliconFlowEmbeddingProvider,
  resolveMemoryConfig,
} from '../dist/index.js';
import {
  cleanupHome,
  makeFakeSkills,
  makeFakeTools,
  makeTempHome,
  memoryPlugin,
  mountMemory,
  withEnv, hostCaller } from '../test-support/harness.mjs';

const KEY = 'sk-fixture-abcdef1234567890';
const PROVIDER_KEY_REF = 'SILICONFLOW_API_KEY';

function config(overrides = {}) {
  return resolveMemoryConfig({
    embeddingDimension: 2,
    embeddingTimeoutMs: 500,
    embeddingMaxRetries: 0,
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

function embeddingResponse(vectors, { shuffle = false } = {}) {
  let data = vectors.map((embedding, index) => ({ object: 'embedding', index, embedding }));
  if (shuffle) data = [...data].reverse();
  return jsonResponse({ object: 'list', data, model: 'BAAI/bge-m3', usage: { prompt_tokens: 4, total_tokens: 4 } });
}


function makeFakeCredentialService(initialKey, { source = 'file', writable = true } = {}) {
  const state = { key: initialKey, resolves: 0, describes: 0, resolvesRefs: [] };
  const service = {
    async resolve(ref) {
      state.resolves += 1;
      state.resolvesRefs.push(ref);
      return state.key === undefined || state.key === null ? undefined : { value: state.key, source };
    },
    async describe(ref) {
      state.describes += 1;
      const configured = state.key !== undefined && state.key !== null;
      return { configured, writable, ...(configured ? { source } : {}) };
    },
    async set(ref, value) { state.key = value; },
    async unset(ref) { state.key = undefined; },
  };
  return { service, state };
}

function vectorForText(text, dimension = 2) {
  if (dimension === 2) {
    if (text.includes('alpha') || text.includes('semantic-only-probe')) return [0.9, 0.1];
    if (text.includes('beta')) return [0.1, 0.9];
    if (text.includes('gamma')) return [0.5, 0.5];
  }
  return Array.from({ length: dimension }, (_, index) => (text.length % 7 + index) / 100);
}


function mutateLedger(home, sql, params = []) {
  const db = openRawDb(join(home, 'data', 'dsh-copilot-memory', 'memory.sqlite'));
  try {
    db.exec('PRAGMA busy_timeout = 2000');
    db.prepare(sql).run(...params);
  } finally {
    db.close();
  }
}

function sha256(text) { return createHash('sha256').update(text).digest('hex'); }

function hangingFetch() {
  return async (_url, init) => await new Promise((_resolve, reject) => {
    init.signal.addEventListener('abort', () => {
      const error = new Error('aborted');
      error.name = 'AbortError';
      reject(error);
    });
  });
}

function installEmbeddingFetch(handler) {
  const previous = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({ url: String(url), init, body });
    if (handler !== undefined) return await handler({ url: String(url), init, body });
    const input = body.input;
    const data = input.map((text, index) => ({ object: 'embedding', index, embedding: vectorForText(text, 2) }));
    return jsonResponse({ object: 'list', data, model: body.model });
  };
  return { calls, restore() { globalThis.fetch = previous; } };
}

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

async function mountWithKey({ config = {}, key = KEY } = {}) {
  const credentials = makeFakeCredentialService(key);
  const mounted = await mountMemory({
    config: { embeddingDimension: 2, embeddingTimeoutMs: 1000, embeddingMaxRetries: 0, ...config },
    tools: makeFakeTools(),
    skills: makeFakeSkills(),
    credentials: credentials.service,
  });
  return { ...mounted, credentials: credentials.state };
}

function makeProvider({ overrides = {}, fetchImpl, credential = KEY, credentialRef = (ref) => ref, resolveCalls = [], sleepCalls = [] } = {}) {
  let currentKey = credential;
  const state = {
    key: credential,
    setKey(value) { currentKey = value; state.key = value; },
    resolveCalls,
    get configured() { return currentKey !== undefined; },
  };
  const provider = new SiliconFlowEmbeddingProvider({
    getConfig: () => config(overrides),
    resolveCredential: async (ref) => {
      resolveCalls.push(ref);
      credentialRef(ref);
      return currentKey;
    },
    fetch: fetchImpl,
    sleep: async (ms) => { sleepCalls.push(ms); },
  });
  return { provider, state };
}

test('SiliconFlow adapter sends the fixed /v1/embeddings contract with minimal body and maps response indices', async () => {
  const calls = [];
  const vectors = [[1, 0], [0, 1]];
  const { provider, state } = makeProvider({
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), init });
      const input = JSON.parse(init.body).input;
      return embeddingResponse(input.length === 2 ? vectors : [[0, 1]], { shuffle: true });
    },
  });
  const result = await provider.embed(['alpha fact', 'beta fact']);
  assert.deepEqual(result.map((vector) => [...vector]), vectors);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.siliconflow.cn/v1/embeddings');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers['Content-Type'], 'application/json');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer ' + KEY);
  assert.deepEqual(JSON.parse(calls[0].init.body), { model: 'BAAI/bge-m3', input: ['alpha fact', 'beta fact'] });
  const wire = calls[0].url + '\n' + calls[0].init.body;
  assert.equal(wire.includes(KEY), false, 'the credential must never appear in the URL or request body');
  assert.deepEqual(Object.keys(calls[0].init.headers).sort(), ['Authorization', 'Content-Type']);
  assert.deepEqual(state.resolveCalls, [PROVIDER_KEY_REF]);

  // The next operation resolves the reference again and immediately uses the rotated key.
  state.setKey('sk-fixture-rotated-abcdef9876543210');
  await provider.embed(['gamma fact']);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].init.headers.Authorization, 'Bearer sk-fixture-rotated-abcdef9876543210');
  assert.deepEqual(state.resolveCalls, [PROVIDER_KEY_REF, PROVIDER_KEY_REF]);
});

test('SiliconFlow adapter defaults to BGE-M3 1024 dimensions and honors configurable endpoint and batch size', async () => {
  const defaults = resolveMemoryConfig({});
  assert.equal(defaults.embeddingModel, 'BAAI/bge-m3');
  assert.equal(defaults.embeddingDimension, 1024);
  assert.equal(defaults.embeddingBatchSize, 32);
  assert.equal(defaults.embeddingEnabled, true);
  assert.equal(defaults.externalInference, true);
  assert.equal(defaults.embeddingEndpoint, 'https://api.siliconflow.cn');
  assert.ok(defaults.embeddingTimeoutMs > 0);
  assert.ok(defaults.embeddingMaxRetries >= 0);

  const calls = [];
  const { provider } = makeProvider({
    overrides: { embeddingDimension: 2, embeddingBatchSize: 2, embeddingEndpoint: 'https://embed.example.test/base/' },
    fetchImpl: async (url, init) => {
      const body = JSON.parse(init.body);
      calls.push({ url: String(url), body });
      return embeddingResponse(body.input.map((_, index) => [index, 1]));
    },
  });
  const texts = ['t1', 't2', 't3', 't4', 't5'];
  const result = await provider.embed(texts);
  assert.equal(result.length, texts.length);
  assert.deepEqual(calls.map((call) => call.url), [
    'https://embed.example.test/base/v1/embeddings',
    'https://embed.example.test/base/v1/embeddings',
    'https://embed.example.test/base/v1/embeddings',
  ]);
  assert.deepEqual(calls.map((call) => call.body.input), [['t1', 't2'], ['t3', 't4'], ['t5']]);
  assert.equal(calls.every((call) => call.body.model === 'BAAI/bge-m3'), true);

  // Even with the default adapter batch size, 33 inputs are split into batches of at most 32.
  const defaultCalls = [];
  const { provider: defaultProvider } = makeProvider({
    overrides: { embeddingDimension: 2, embeddingTimeoutMs: 1000 },
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      defaultCalls.push(body.input.length);
      return embeddingResponse(body.input.map(() => [1, 0]));
    },
  });
  const many = Array.from({ length: 33 }, (_, index) => 'item-' + index);
  const manyResult = await defaultProvider.embed(many);
  assert.equal(manyResult.length, 33);
  assert.deepEqual(defaultCalls, [32, 1]);
});

test('SiliconFlow adapter retries only 429, 5xx, timeout and network failures; 4xx and validation failures are final', async () => {
  const retryable = [];

  {
    let calls = 0;
    const sleepCalls = [];
    const { provider } = makeProvider({
      overrides: { embeddingMaxRetries: 2 },
      sleepCalls,
      fetchImpl: async () => {
        calls += 1;
        return calls === 1 ? jsonResponse({ error: 'rate limited' }, 429) : embeddingResponse([[1, 0]]);
      },
    });
    assert.deepEqual((await provider.embed(['retry me'])).map((vector) => [...vector]), [[1, 0]]);
    assert.equal(calls, 2);
    assert.equal(sleepCalls.length, 1);
    assert.ok(sleepCalls[0] > 0);
    retryable.push(['429-then-success', calls]);
  }

  {
    let calls = 0;
    const { provider } = makeProvider({
      overrides: { embeddingMaxRetries: 2 },
      fetchImpl: async () => {
        calls += 1;
        return jsonResponse({ error: 'server exploded' }, 503);
      },
    });
    await assert.rejects(provider.embed(['alpha fact']), (error) => {
      assert.equal(error.message.includes(KEY), false);
      assert.equal(error.message.includes('alpha fact'), false);
      return true;
    });
    assert.equal(calls, 3);
  }

  {
    let calls = 0;
    const { provider } = makeProvider({
      overrides: { embeddingTimeoutMs: 20, embeddingMaxRetries: 1 },
      fetchImpl: async (_url, init) => {
        calls += 1;
        return await new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => {
            const error = new Error('request aborted');
            error.name = 'AbortError';
            reject(error);
          });
        });
      },
    });
    await assert.rejects(provider.embed(['slow fact']), (error) => {
      assert.equal(error.message.includes(KEY), false);
      assert.equal(error.message.includes('slow fact'), false);
      return true;
    });
    assert.equal(calls, 2);
  }

  {
    let calls = 0;
    const { provider } = makeProvider({
      overrides: { embeddingMaxRetries: 1 },
      fetchImpl: async () => { calls += 1; throw new TypeError('socket hang up hosting /secret/path'); },
    });
    await assert.rejects(provider.embed(['network fact']), (error) => {
      assert.equal(error.message.includes('socket hang up'), false);
      return true;
    });
    assert.equal(calls, 2);
  }

  for (const status of [400, 401, 403, 422]) {
    let calls = 0;
    const { provider } = makeProvider({
      overrides: { embeddingMaxRetries: 3 },
      fetchImpl: async () => {
        calls += 1;
        return jsonResponse({ error: 'bad ' + KEY }, status);
      },
    });
    await assert.rejects(provider.embed(['bad fact']), (error) => {
      assert.equal(error.message.includes(KEY), false);
      assert.equal(error.message.includes('bad fact'), false);
      return true;
    });
    assert.equal(calls, 1, 'HTTP ' + status + ' must not be retried');
  }

  const invalidResponses = [
    async () => ({ ok: true, status: 200, async json() { throw new SyntaxError('not json for ' + KEY); } }),
    async () => jsonResponse({ data: [{ index: 0, embedding: [1, 0] }] }), // count mismatch for 2 inputs
    async () => jsonResponse({ data: [{ index: 0, embedding: [1] }, { index: 1, embedding: [0, 1] }] }),
    async () => jsonResponse({ data: [{ index: 0, embedding: [1, null] }, { index: 1, embedding: [0, 1] }] }),
    async () => jsonResponse({ data: [{ index: 0, embedding: [1, 0] }, { index: 0, embedding: [0, 1] }] }),
  ];
  for (const makeResponse of invalidResponses) {
    let calls = 0;
    const { provider } = makeProvider({
      overrides: { embeddingMaxRetries: 3 },
      fetchImpl: async () => { calls += 1; return makeResponse(); },
    });
    await assert.rejects(provider.embed(['first fact', 'second fact']), (error) => {
      assert.equal(error.message.includes(KEY), false);
      assert.equal(error.message.includes('first fact'), false);
      return true;
    });
    assert.equal(calls, 1, 'validation failures must not be retried');
  }
});

test('SiliconFlow adapter never sends secret-like text, never calls fetch without a credential, and honors global switches', async () => {
  let calls = 0;
  const fetchSpy = async () => { calls += 1; return embeddingResponse([[1, 0]]); };

  {
    const { provider } = makeProvider({ fetchImpl: fetchSpy });
    await assert.rejects(provider.embed(['safe note', 'api_key = ABCDEF123456']), (error) => {
      assert.equal(error.message.includes('ABCDEF123456'), false);
      return true;
    });
    await assert.rejects(provider.embed(['token: ghp_ABCDEFGHIJKLMNOPQRST123456']));
    assert.equal(calls, 0, 'secret-like input must block the whole request before fetch');
  }

  {
    const { provider } = makeProvider({ credential: null, fetchImpl: fetchSpy });
    await assert.rejects(provider.embed(['no key fact']), (error) => {
      assert.equal(error.message.includes('no key fact'), false);
      return true;
    });
    assert.equal(calls, 0);
  }

  {
    const { provider } = makeProvider({ credential: 'sk-bad\r\nHeader: injected', fetchImpl: fetchSpy });
    await assert.rejects(provider.embed(['bad header fact']));
    assert.equal(calls, 0, 'invalid credential material must never reach fetch');
  }

  for (const overrides of [{ embeddingEnabled: false }, { externalInference: false }]) {
    const { provider } = makeProvider({ overrides, fetchImpl: fetchSpy });
    await assert.rejects(provider.embed(['disabled fact']));
    assert.equal(calls, 0);
  }

  // Empty input is a no-op and never performs a request.
  const { provider } = makeProvider({ fetchImpl: fetchSpy });
  assert.deepEqual(await provider.embed([]), []);
  assert.equal(calls, 0);
});

test('host auto-enables BGE-M3 with a present key, resolves the ref per operation and sends only the minimal snippet', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  const fetchSpy = installEmbeddingFetch();
  const mounted = await mountWithKey();
  try {
    const service = mounted.service;
    const caller = hostCaller({ userId: 'owner', sessionId: 's1', projectId: 'git-p1' });
    const initial = service.getRetrievalStatus();
    assert.equal(initial.vectors.available, true);
    assert.equal(initial.vectors.active.model, 'BAAI/bge-m3');
    assert.equal(initial.vectors.active.dimension, 2);
    assert.equal(initial.vectors.active.textVersion, 'commitment.content.v1');
    assert.equal(fetchSpy.calls.length, 0, 'mounting with an empty ledger must not call SiliconFlow');
    assert.equal(mounted.credentials.resolves, 0, 'availability checks use describe, not a cached resolve');

    const longToolOutput = 'FULL TOOL OUTPUT DO-NOT-SEND ' + 'x'.repeat(1600) + ' tool:call-1';
    const alpha = await service.proposeCommitment({
      kind: 'fact',
      content: 'alpha vector kernel',
      scope: 'user',
      evidence: { sourceKind: 'tool_result', sourceRef: 'tool:call-1', excerpt: longToolOutput, sourceTrust: 'tool_result' },
    }, caller);
    assert.equal(alpha.accepted, true);
    await service.whenExternalEmbeddingsSettled();
    assert.equal(fetchSpy.calls.length, 1);
    const beta = await service.rememberCandidate({ kind: 'fact', content: 'beta vector kernel', scope: 'user' }, caller);
    assert.equal(beta.accepted, true);
    await service.whenExternalEmbeddingsSettled();
    assert.equal(fetchSpy.calls.length, 2);
    for (const request of fetchSpy.calls) {
      assert.equal(request.url, 'https://api.siliconflow.cn/v1/embeddings');
      assert.equal(request.init.method, 'POST');
      assert.equal(request.init.headers.Authorization, 'Bearer ' + KEY);
      assert.deepEqual(Object.keys(request.body).sort(), ['input', 'model']);
      assert.equal(request.body.model, 'BAAI/bge-m3');
      assert.equal(request.body.input.length, 1, 'write-side sync embeds only the new snippet');
      assert.equal(JSON.stringify(request.body).includes(KEY), false);
    }
    assert.deepEqual(fetchSpy.calls.map((request) => request.body.input), [['alpha vector kernel'], ['beta vector kernel']]);
    assert.equal(JSON.stringify(fetchSpy.calls.map((request) => request.body)).includes('DO-NOT-SEND'), false);
    assert.equal(JSON.stringify(fetchSpy.calls.map((request) => request.body)).includes('tool:call-1'), false);
    assert.equal(JSON.stringify(fetchSpy.calls.map((request) => request.body)).includes(KEY), false);
    assert.equal(mounted.credentials.resolves, 2, 'each embed operation resolves the host reference again');
    assert.equal(mounted.credentials.resolvesRefs.every((ref) => ref === 'SILICONFLOW_API_KEY'), true);

    const status = service.getRetrievalStatus();
    assert.equal(status.vectors.fresh, 2);
    assert.equal(status.vectors.pending, 0);
    const metadata = service.listVectorMetadata();
    assert.equal(metadata.length, 2);
    assert.equal(metadata.every((entry) => entry.model === 'BAAI/bge-m3' && entry.dimension === 2 && entry.stale === false), true);
    const recordsByContent = new Map([alpha.record, beta.record].map((record) => [record.content, record]));
    for (const entry of metadata) {
      const record = [...recordsByContent.values()].find((item) => item.id === entry.commitmentId);
      assert.ok(record);
      assert.match(entry.contentHash, /^[0-9a-f]{64}$/);
    }

    const semantic = await service.search({ query: 'semantic-only-probe', scope: 'user', limit: 2 }, caller);
    assert.deepEqual(semantic.items.map((item) => item.id), [alpha.record.id, beta.record.id]);
    assert.equal(fetchSpy.calls.length, 3);
    assert.deepEqual(fetchSpy.calls[2].body, { model: 'BAAI/bge-m3', input: ['semantic-only-probe'] });
    assert.equal(mounted.credentials.resolves, 3);
    const visible = JSON.stringify(service.getStatus());
    assert.equal(visible.includes(KEY), false, 'status responses never contain the credential value');
    assert.equal(JSON.stringify(semantic).includes(KEY), false);

    // Key rotation reaches the very next operation without re-setting the provider or restarting the plugin.
    const rotated = '{{API_KEY_rotated9}}';
    mounted.credentials.key = rotated;
    const afterRotation = await service.search({ query: 'semantic-only-probe', scope: 'user', limit: 2 }, caller);
    assert.deepEqual(afterRotation.items.map((item) => item.id), [alpha.record.id, beta.record.id]);
    assert.equal(fetchSpy.calls.length, 4);
    assert.equal(fetchSpy.calls[3].init.headers.Authorization, 'Bearer ' + rotated);
    assert.equal(mounted.credentials.resolves, 4);
    assert.equal(JSON.stringify(service.getStatus()).includes(rotated), false);

    // Removing the key without an event still degrades that operation to local FTS instead of throwing.
    mounted.credentials.key = undefined;
    const beforeMissing = fetchSpy.calls.length;
    const lexical = await service.search({ query: 'alpha', scope: 'user' }, caller);
    assert.equal(lexical.items.some((item) => item.id === alpha.record.id), true);
    assert.equal(fetchSpy.calls.length, beforeMissing, 'no request leaves the host without a credential');
    mounted.credentials.key = rotated;
    const recovered = await service.search({ query: 'semantic-only-probe', scope: 'user', limit: 2 }, caller);
    assert.deepEqual(recovered.items.map((item) => item.id), [alpha.record.id, beta.record.id]);
  } finally {
    await mounted.dispose();
    fetchSpy.restore();
    restore();
    cleanupHome(home);
  }
});

test('volatile config changes apply hot: a model switch fully recomputes and marks old vectors stale, other knobs and switches take effect without remount', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  const fetchSpy = installEmbeddingFetch(({ body }) => {
    const oldModel = body.model === 'BAAI/bge-m3';
    const data = body.input.map((text, index) => {
      let embedding;
      if (text.includes('semantic-only-probe')) embedding = [1, 0];
      else if (oldModel) embedding = text.includes('beta') ? [0, 1] : [1, 0];
      else embedding = text.includes('beta') ? [1, 0] : [0, 1];
      return { index, embedding };
    });
    return jsonResponse({ data, model: body.model });
  });
  const mounted = await mountWithKey();
  try {
    const service = mounted.service;
    const caller = hostCaller({ userId: 'owner', sessionId: 's1', projectId: 'git-p1' });
    const alpha = await service.rememberCandidate({ kind: 'fact', content: 'alpha hot kernel', scope: 'user' }, caller);
    const beta = await service.rememberCandidate({ kind: 'fact', content: 'beta hot kernel', scope: 'user' }, caller);
    await service.whenExternalEmbeddingsSettled();
    assert.equal(fetchSpy.calls.length, 2);
    const beforeSwitch = service.getRetrievalStatus();
    assert.equal(beforeSwitch.vectors.active.model, 'BAAI/bge-m3');
    const oldGeneration = beforeSwitch.vectors.active.generation;
    const oldFirst = await service.search({ query: 'semantic-only-probe', scope: 'user', limit: 2 }, caller);
    assert.deepEqual(oldFirst.items.map((item) => item.id), [alpha.record.id, beta.record.id]);

    // The Loader volatile path commits new values into existing references, then emits loader/volatile-update.
    const callsBeforeSwitch = fetchSpy.calls.length;
    volatileUpdate(mounted, { embeddingModel: 'BAAI/bge-large-zh-v1.5' });
    await service.whenExternalEmbeddingsSettled();
    assert.equal(mounted.service, service, 'the plugin service instance is not remounted');
    assert.equal(service.config.embeddingModel, 'BAAI/bge-large-zh-v1.5');
    const switched = service.getRetrievalStatus();
    assert.equal(switched.vectors.active.model, 'BAAI/bge-large-zh-v1.5');
    assert.equal(switched.vectors.active.generation === oldGeneration, false);
    assert.equal(switched.vectors.fresh, 2);
    assert.equal(switched.vectors.stale, 2);
    assert.equal(switched.vectors.pending, 0);
    const metadata = service.listVectorMetadata();
    const oldEntries = metadata.filter((entry) => entry.model === 'BAAI/bge-m3');
    const newEntries = metadata.filter((entry) => entry.model === 'BAAI/bge-large-zh-v1.5');
    assert.equal(oldEntries.length, 2);
    assert.equal(oldEntries.every((entry) => entry.stale === true), true);
    assert.equal(newEntries.length, 2);
    assert.equal(newEntries.every((entry) => entry.stale === false && entry.dimension === 2), true);
    const recomputeBodies = fetchSpy.calls.slice(callsBeforeSwitch).map((request) => request.body);
    assert.equal(recomputeBodies.length, 1, 'the full recompute batches all pending commitments up to the configured limit');
    assert.equal(recomputeBodies.every((body) => body.model === 'BAAI/bge-large-zh-v1.5'), true);
    assert.deepEqual(recomputeBodies.flatMap((body) => body.input).sort(), ['alpha hot kernel', 'beta hot kernel']);
    const newFirst = await service.search({ query: 'semantic-only-probe', scope: 'user', limit: 2 }, caller);
    assert.deepEqual(newFirst.items.map((item) => item.id), [beta.record.id, alpha.record.id], 'old-model vectors must never mix into the new space');
    assert.equal(newFirst.items.every((item) => item.flags.stale === false), true);

    const callsBeforeKnobChange = fetchSpy.calls.length;
    volatileUpdate(mounted, {
      embeddingEndpoint: 'https://embed-new.example.test/api/',
      embeddingBatchSize: 1,
      embeddingTimeoutMs: 321,
      embeddingMaxRetries: 4,
    });
    await service.whenExternalEmbeddingsSettled();
    assert.equal(service.config.embeddingEndpoint, 'https://embed-new.example.test/api');
    assert.equal(service.config.embeddingBatchSize, 1);
    assert.equal(service.config.embeddingTimeoutMs, 321);
    assert.equal(service.config.embeddingMaxRetries, 4);
    assert.equal(fetchSpy.calls.length, callsBeforeKnobChange, 'same-space knob changes do not trigger a full recompute');
    assert.equal(service.getRetrievalStatus().vectors.active.generation, switched.vectors.active.generation);
    await service.search({ query: 'semantic-only-probe', scope: 'user', limit: 2 }, caller);
    assert.equal(fetchSpy.calls.at(-1).url, 'https://embed-new.example.test/api/v1/embeddings');
    assert.equal(fetchSpy.calls.at(-1).body.model, 'BAAI/bge-large-zh-v1.5');

    const callsBeforeDisable = fetchSpy.calls.length;
    volatileUpdate(mounted, { embeddingEnabled: false });
    await service.whenExternalEmbeddingsSettled();
    assert.equal(service.config.embeddingEnabled, false);
    assert.equal(service.getRetrievalStatus().vectors.active, null);
    const lexical = await service.search({ query: 'alpha hot', scope: 'user' }, caller);
    assert.equal(lexical.items.some((item) => item.id === alpha.record.id), true);
    assert.equal(fetchSpy.calls.length, callsBeforeDisable, 'disabled embedding makes no external requests');

    volatileUpdate(mounted, { embeddingEnabled: true });
    await service.whenExternalEmbeddingsSettled();
    assert.equal(service.getRetrievalStatus().vectors.active.model, 'BAAI/bge-large-zh-v1.5');
    const enabledAgain = await service.search({ query: 'semantic-only-probe', scope: 'user', limit: 2 }, caller);
    assert.deepEqual(enabledAgain.items.map((item) => item.id), [beta.record.id, alpha.record.id]);
    assert.equal(fetchSpy.calls.length, callsBeforeDisable + 1);
  } finally {
    await mounted.dispose();
    fetchSpy.restore();
    restore();
    cleanupHome(home);
  }
});

test('credential presence events activate and deactivate the embedding provider without caching or leaking the value', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  const fetchSpy = installEmbeddingFetch();
  const credentials = makeFakeCredentialService(undefined);
  const mounted = await mountMemory({
    config: { embeddingDimension: 2, embeddingTimeoutMs: 1000, embeddingMaxRetries: 0 },
    tools: makeFakeTools(),
    skills: makeFakeSkills(),
    credentials: credentials.service,
  });
  try {
    const service = mounted.service;
    const caller = hostCaller({ userId: 'owner', sessionId: 's1', projectId: 'git-p1' });
    assert.equal(service.getRetrievalStatus().vectors.active, null);
    const written = await service.rememberCandidate({ kind: 'fact', content: 'gamma lexical target', scope: 'user' }, caller);
    assert.equal(written.accepted, true);
    assert.equal(fetchSpy.calls.length, 0);
    credentials.state.key = KEY;
    mounted.fiber.ctx.emit('credentials/reference-updated', 'SILICONFLOW_API_KEY');
    await service.whenExternalEmbeddingsSettled();
    const activated = service.getRetrievalStatus();
    assert.equal(activated.vectors.active.model, 'BAAI/bge-m3');
    assert.equal(activated.vectors.fresh, 1);
    assert.equal(fetchSpy.calls.length, 1);
    assert.deepEqual(fetchSpy.calls[0].body, { model: 'BAAI/bge-m3', input: ['gamma lexical target'] });
    assert.equal(JSON.stringify(service.getStatus()).includes(KEY), false);
    credentials.state.key = undefined;
    mounted.fiber.ctx.emit('credentials/reference-updated', 'SILICONFLOW_API_KEY');
    await service.whenExternalEmbeddingsSettled();
    assert.equal(service.getRetrievalStatus().vectors.active, null);
    const lexical = await service.search({ query: 'gamma', scope: 'user' }, caller);
    assert.equal(lexical.items.some((item) => item.id === written.record.id), true);
    assert.equal(fetchSpy.calls.length, 1);
  } finally {
    await mounted.dispose();
    fetchSpy.restore();
    restore();
    cleanupHome(home);
  }
});

test('per-scope externalInference off blocks every external request for that scope while other scopes keep embeddings', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  const fetchSpy = installEmbeddingFetch();
  const mounted = await mountWithKey({ config: { externalInferenceOffScopes: ['session:s-off', 'task'] } });
  try {
    const service = mounted.service;
    const caller = hostCaller({ userId: 'owner', sessionId: 's-off', taskId: 't-off', projectId: 'git-p1' });
    const session = await service.rememberCandidate({ kind: 'fact', content: 'session zeta local only', scope: 'session' }, caller);
    const task = await service.rememberCandidate({ kind: 'fact', content: 'task eta local only', scope: 'task' }, caller);
    await service.whenExternalEmbeddingsSettled();
    assert.equal(session.accepted, true);
    assert.equal(task.accepted, true);
    assert.equal(fetchSpy.calls.length, 0, 'off-scope writes never leave the host');
    assert.equal(service.getRetrievalStatus().vectors.pending, 0, 'policy-blocked rows are not retryable pending work');
    assert.equal(service.listVectorMetadata().length, 0);
    const user = await service.rememberCandidate({ kind: 'fact', content: 'user theta embedded', scope: 'user' }, caller);
    assert.equal(user.accepted, true);
    await service.whenExternalEmbeddingsSettled();
    assert.equal(fetchSpy.calls.length, 1);
    assert.deepEqual(fetchSpy.calls[0].body.input, ['user theta embedded']);
    const sessionSearch = await service.search({ query: 'zeta local only', scope: 'session' }, caller);
    assert.equal(sessionSearch.items.some((item) => item.id === session.record.id), true);
    assert.equal(fetchSpy.calls.length, 1, 'an off-scope search sends neither query nor document text');
    const userSearch = await service.search({ query: 'probe theta', scope: 'user', limit: 2 }, caller);
    assert.equal(fetchSpy.calls.length, 2);
    assert.deepEqual(fetchSpy.calls[1].body.input, ['probe theta']);
    assert.equal(userSearch.items.some((item) => item.id === user.record.id), true);
    const otherTask = await service.rememberCandidate({ kind: 'fact', content: 'task iota local only', scope: 'task' }, { ...caller, taskId: 't-other' });
    await service.whenExternalEmbeddingsSettled();
    assert.equal(otherTask.accepted, true);
    assert.equal(fetchSpy.calls.length, 2, 'a type-level off entry blocks every scope id of that type');
    assert.equal(service.listVectorMetadata().length, 1);
    const ownerSearch = await service.searchForOwnerConsole({ query: 'probe theta', limit: 5 });
    assert.equal(ownerSearch.items.some((item) => item.id === user.record.id), true);
    assert.equal(fetchSpy.calls.length, 2, 'unscoped owner search skips query embedding while any scope is off');
  } finally {
    await mounted.dispose();
    fetchSpy.restore();
    restore();
    cleanupHome(home);
  }
});

test('global externalInference false keeps every embedding local even with a configured key', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  const fetchSpy = installEmbeddingFetch();
  const mounted = await mountWithKey({ config: { externalInference: false } });
  try {
    const service = mounted.service;
    const caller = hostCaller({ userId: 'owner', sessionId: 's1', projectId: 'git-p1' });
    assert.equal(service.getRetrievalStatus().vectors.active, null);
    assert.equal(service.config.externalInference, false);
    const record = await service.rememberCandidate({ kind: 'fact', content: 'global off alpha fact', scope: 'user' }, caller);
    assert.equal(record.accepted, true);
    const found = await service.search({ query: 'global off alpha', scope: 'user' }, caller);
    assert.equal(found.items.some((item) => item.id === record.record.id), true);
    assert.equal(fetchSpy.calls.length, 0);
    assert.equal(service.listVectorMetadata().length, 0);
    assert.equal(mounted.credentials.resolves, 0);
  } finally {
    await mounted.dispose();
    fetchSpy.restore();
    restore();
    cleanupHome(home);
  }
});

test('secret sensitivity and credential-shaped content are never stored or externalized, including queries', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  const fetchSpy = installEmbeddingFetch();
  const credentials = makeFakeCredentialService(undefined);
  const mounted = await mountMemory({
    config: { embeddingDimension: 2, embeddingTimeoutMs: 500, embeddingMaxRetries: 0 },
    tools: makeFakeTools(),
    skills: makeFakeSkills(),
    credentials: credentials.service,
  });
  try {
    const service = mounted.service;
    const caller = hostCaller({ userId: 'owner', sessionId: 's1', projectId: 'git-p1' });
    const blocked = await service.rememberCandidate({ kind: 'fact', content: 'the API key is api_key = ABCDEF123456', scope: 'user' }, caller);
    assert.equal(blocked.accepted, false);
    assert.equal(blocked.code, 'MEMORY_CONTENT_BLOCKED');
    const secretProposal = await service.proposeCommitment({ kind: 'fact', content: 'secret marked conclusion', scope: 'user', sensitivity: 'secret' }, caller);
    assert.equal(secretProposal.accepted, false);
    const tokenProposal = await service.proposeCommitment({ kind: 'fact', content: 'use token: ghp_ABCDEFGHIJKLMNOPQRST123456', scope: 'user' }, caller);
    assert.equal(tokenProposal.accepted, false);
    assert.equal(fetchSpy.calls.length, 0);
    const pub = await service.rememberCandidate({ kind: 'fact', content: 'alpha public fact', scope: 'user' }, caller);
    const hidden = await service.rememberCandidate({ kind: 'fact', content: 'omega hidden fact', scope: 'user' }, caller);
    const patterned = await service.rememberCandidate({ kind: 'fact', content: 'pattern sample fact', scope: 'user' }, caller);
    assert.equal([pub, hidden, patterned].every((entry) => entry.accepted), true);
    assert.equal(fetchSpy.calls.length, 0, 'without a key nothing is externalized');
    mutateLedger(home, 'UPDATE evidence SET sensitivity = ? WHERE id = (SELECT evidence_id FROM commitments WHERE id = ?)', ['secret', hidden.record.id]);
    const patternedText = 'stored api_key = ABCDEF123456';
    mutateLedger(home, 'UPDATE commitments SET content = ?, content_hash = ? WHERE id = ?', [patternedText, sha256(patternedText), patterned.record.id]);
    credentials.state.key = KEY;
    mounted.fiber.ctx.emit('credentials/reference-updated', 'SILICONFLOW_API_KEY');
    await service.whenExternalEmbeddingsSettled();
    const status = service.getRetrievalStatus();
    assert.equal(status.vectors.fresh, 1);
    assert.equal(status.vectors.pending, 0);
    const allInputs = fetchSpy.calls.flatMap((request) => request.body?.input ?? []);
    assert.deepEqual(allInputs, ['alpha public fact'], 'secret-sensitivity and credential-shaped rows are filtered before the adapter');
    assert.equal(fetchSpy.calls.some((request) => JSON.stringify(request.body).includes('omega hidden fact')), false);
    assert.equal(fetchSpy.calls.some((request) => JSON.stringify(request.body).includes('ABCDEF123456')), false);
    const metadata = service.listVectorMetadata();
    assert.equal(metadata.length, 1);
    assert.equal(metadata[0].commitmentId, pub.record.id);
    const callsBefore = fetchSpy.calls.length;
    await service.search({ query: 'token: ghp_ABCDEFGHIJKLMNOPQRST123456', scope: 'user' }, caller);
    assert.equal(fetchSpy.calls.length, callsBefore, 'credential-shaped query text is never sent');
    const visible = await service.search({ query: 'omega hidden fact', scope: 'user' }, caller);
    assert.equal(visible.items.some((item) => item.id === hidden.record.id), false);
  } finally {
    await mounted.dispose();
    fetchSpy.restore();
    restore();
    cleanupHome(home);
  }
});

test('write-side 429 keeps retryable pending state and a later retry yields consistent vector metadata', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  let mode = '429';
  const fetchSpy = installEmbeddingFetch(({ body }) => {
    if (mode === '429') return jsonResponse({ error: 'rate limited' }, 429);
    return jsonResponse({ object: 'list', data: body.input.map((text, index) => ({ index, embedding: vectorForText(text, 2) })), model: body.model });
  });
  const mounted = await mountWithKey({ config: { embeddingMaxRetries: 2, embeddingTimeoutMs: 100 } });
  try {
    const service = mounted.service;
    const caller = hostCaller({ userId: 'owner', sessionId: 's1', projectId: 'git-p1' });
    const written = await service.rememberCandidate({ kind: 'fact', content: 'pending write fact', scope: 'user' }, caller);
    assert.equal(written.accepted, true);
    await service.whenExternalEmbeddingsSettled();
    assert.equal(fetchSpy.calls.length, 3, '429 retries per configured maxRetries');
    let status = service.getRetrievalStatus();
    assert.equal(status.vectors.fresh, 0);
    assert.equal(status.vectors.pending, 1);
    assert.match(String(status.vectors.error), /429/);
    assert.equal(String(status.vectors.error).includes(KEY), false);
    assert.equal(service.listVectorMetadata().length, 0);
    mode = 'success';
    const recovered = await service.search({ query: 'zeta pending probe', scope: 'user' }, caller);
    assert.equal(recovered.items.some((item) => item.id === written.record.id), true);
    assert.equal(fetchSpy.calls.length, 5, 'pending retry and query embedding each succeed once');
    status = service.getRetrievalStatus();
    assert.equal(status.vectors.fresh, 1);
    assert.equal(status.vectors.pending, 0);
    assert.equal(status.vectors.error, undefined);
    const entries = service.listVectorMetadata();
    assert.equal(entries.length, 1);
    assert.equal(entries[0].commitmentId, written.record.id);
    assert.equal(entries[0].contentHash, sha256('pending write fact'));
    assert.equal(entries[0].model, 'BAAI/bge-m3');
    assert.equal(entries[0].dimension, 2);
    assert.equal(entries[0].textVersion, 'commitment.content.v1');
    assert.equal(entries[0].stale, false);
    assert.match(entries[0].generation, /^gen_/);
  } finally {
    await mounted.dispose();
    fetchSpy.restore();
    restore();
    cleanupHome(home);
  }
});

test('401/400 are not retried while 5xx, timeout, network and invalid responses fail over to local FTS and stay retryable', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  let mode = '401';
  const fetchSpy = installEmbeddingFetch(({ init, body }) => {
    if (mode === '401') return jsonResponse({ error: 'unauthorized' }, 401);
    if (mode === '400') return jsonResponse({ error: 'bad request' }, 400);
    if (mode === '500') return jsonResponse({ error: 'server failed' }, 503);
    if (mode === 'timeout') return hangingFetch()('https://api.siliconflow.cn/v1/embeddings', init);
    if (mode === 'network') throw new TypeError('socket failure');
    if (mode === 'invalid') return jsonResponse({ data: [] });
    return jsonResponse({ object: 'list', data: body.input.map((text, index) => ({ index, embedding: vectorForText(text, 2) })), model: body.model });
  });
  const mounted = await mountWithKey({ config: { embeddingMaxRetries: 3, embeddingTimeoutMs: 40 } });
  try {
    const service = mounted.service;
    const caller = hostCaller({ userId: 'owner', sessionId: 's1', projectId: 'git-p1' });
    const writeWithMode = async (currentMode, content, kind = 'fact') => {
      mode = currentMode;
      const result = await service.rememberCandidate({ kind, content, scope: 'user' }, caller);
      assert.equal(result.accepted, true, 'write must not throw or fail because embedding failed');
      await service.whenExternalEmbeddingsSettled();
      return result;
    };

    const before401 = fetchSpy.calls.length;
    const unauthorized = await writeWithMode('401', 'unauthorized zebra fact');
    assert.equal(fetchSpy.calls.length - before401, 1, 'HTTP 401 must not be retried even when maxRetries is 3');
    assert.equal(service.getRetrievalStatus().vectors.pending, 1);
    assert.match(String(service.getRetrievalStatus().vectors.error), /401/);
    const before400 = fetchSpy.calls.length;
    await writeWithMode('400', 'bad parameter zebra fact');
    assert.equal(fetchSpy.calls.length - before400, 1, 'HTTP 400 must not be retried');

    // Lower retries through the volatile config path so each failure-mode attempt is quick.
    volatileUpdate(mounted, { embeddingMaxRetries: 0, embeddingTimeoutMs: 40 });
    await service.whenExternalEmbeddingsSettled();
    assert.equal(service.config.embeddingMaxRetries, 0);

    const fallbackRecords = [];
    for (const currentMode of ['500', 'timeout', 'network', 'invalid']) {
      const record = await writeWithMode(currentMode, 'zebra ' + currentMode + ' fallback fact');
      fallbackRecords.push(record);
      const found = await service.search({ query: 'zebra', scope: 'user', limit: 10 }, caller);
      assert.equal(found.items.some((item) => item.id === record.record.id), true, currentMode + ' search must fall back to FTS instead of throwing');
      const retrieval = service.getRetrievalStatus();
      assert.equal(retrieval.vectors.pending, 2 + fallbackRecords.length, 'failed rows stay pending without being lost');
      assert.equal(String(retrieval.vectors.error).includes(KEY), false);
      assert.equal(String(retrieval.vectors.error).includes('zebra'), false);
    }
    const before401Search = fetchSpy.calls.length;
    mode = '401';
    const stillFound = await service.search({ query: 'unauthorized zebra', scope: 'user' }, caller);
    assert.equal(stillFound.items.some((item) => item.id === unauthorized.record.id), true);
    assert.equal(fetchSpy.calls.length - before401Search, 2, 'pending sync and query embedding each make one non-retried 401 attempt');

    mode = 'success';
    await service.recomputeVectors();
    const recovered = service.getRetrievalStatus();
    assert.equal(recovered.vectors.pending, 0);
    assert.equal(recovered.vectors.fresh, 6);
    assert.equal(recovered.vectors.error, undefined);
    assert.equal(service.listVectorMetadata().length, 6);
    assert.equal(fetchSpy.calls.every((request) => JSON.stringify(request.body).includes(KEY) === false), true);
    assert.equal(fetchSpy.calls.every((request) => { const keys = Object.keys(request.body).sort(); return keys.length === 2 && keys[0] === 'input' && keys[1] === 'model'; }), true);
  } finally {
    await mounted.dispose();
    fetchSpy.restore();
    restore();
    cleanupHome(home);
  }
});

test('write path and plugin activation never await a hanging embedding; pending vectors converge later', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  let fetchSpy;
  try {
    let releaseFirst;
    const gate = new Promise((resolve) => { releaseFirst = resolve; });
    let calls = 0;
    fetchSpy = installEmbeddingFetch(async ({ body }) => {
      calls += 1;
      if (calls === 1) await gate;
      const data = body.input.map((text, index) => ({ index, embedding: vectorForText(text, 2) }));
      return jsonResponse({ object: 'list', data, model: body.model });
    });
    const mounted = await mountWithKey({ config: { embeddingTimeoutMs: 5000 } });
    try {
      const service = mounted.service;
      const caller = hostCaller({ userId: 'owner', sessionId: 's-nonblocking', projectId: 'git-nonblocking' });
      const started = performance.now();
      const written = await service.rememberCandidate({ kind: 'fact', content: 'nonblocking write marker', scope: 'user' }, caller);
      const elapsed = performance.now() - started;
      assert.equal(written.accepted, true);
      assert.ok(elapsed < 150, `write returned before external embedding completed (${elapsed.toFixed(1)}ms)`);
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(calls, 1, 'the background sync has started the hanging request');
      assert.equal(service.getRetrievalStatus().vectors.pending, 1, 'the committed row remains durably pending');
      releaseFirst();
      await service.whenExternalEmbeddingsSettled();
      assert.equal(service.getRetrievalStatus().vectors.pending, 0);
      assert.equal(service.getRetrievalStatus().vectors.fresh, 1);
    } finally {
      releaseFirst();
      await mounted.dispose();
    }

    // Activation on an existing ledger with pending rows also returns before the network call finishes.
    const credentials = makeFakeCredentialService(undefined);
    const first = await mountMemory({
      config: { embeddingDimension: 2, embeddingTimeoutMs: 5000, embeddingMaxRetries: 0 },
      tools: makeFakeTools(), skills: makeFakeSkills(), credentials: credentials.service,
    });
    const caller = hostCaller({ userId: 'owner', sessionId: 's-activate', projectId: 'git-activate' });
    const seeded = await first.service.rememberCandidate({ kind: 'fact', content: 'activation pending marker', scope: 'user' }, caller);
    assert.equal(seeded.accepted, true);
    await first.dispose();
    credentials.state.key = KEY;
    let releaseActivation;
    const activationGate = new Promise((resolve) => { releaseActivation = resolve; });
    calls = 0;
    const previousHandler = globalThis.fetch;
    globalThis.fetch = async (_url, init = {}) => {
      calls += 1;
      await activationGate;
      const body = JSON.parse(init.body);
      return jsonResponse({ data: body.input.map((text, index) => ({ index, embedding: vectorForText(text, 2) })), model: body.model });
    };
    try {
      const activationStarted = performance.now();
      const second = await mountMemory({
        config: { embeddingDimension: 2, embeddingTimeoutMs: 5000, embeddingMaxRetries: 0 },
        tools: makeFakeTools(), skills: makeFakeSkills(), credentials: credentials.service,
      });
      const activationElapsed = performance.now() - activationStarted;
      assert.ok(activationElapsed < 500, `plugin activation returned without awaiting recompute (${activationElapsed.toFixed(1)}ms)`);
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(calls, 1);
      releaseActivation();
      await second.service.whenExternalEmbeddingsSettled();
      assert.equal(second.service.getRetrievalStatus().vectors.pending, 0);
      assert.equal(second.service.getRetrievalStatus().vectors.fresh, 2, 'both the earlier committed row and activation-time pending row are reconciled');
      await second.dispose();
    } finally {
      releaseActivation();
      globalThis.fetch = previousHandler;
    }
  } finally {
    fetchSpy.restore();
    restore();
    cleanupHome(home);
  }
});
