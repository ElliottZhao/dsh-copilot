import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SiliconFlowEmbeddingProvider,
  resolveMemoryConfig,
} from '../dist/index.js';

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
