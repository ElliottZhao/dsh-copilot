import './admit-provisioned-patch.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  EmbeddingRequestError,
  ExternalEmbeddingRuntime,
  ExternalRerankRuntime,
  RerankRequestError,
  SiliconFlowEmbeddingProvider,
  SiliconFlowRerankProvider,
  resolveMemoryConfig,
} from '../dist/index.js';

const KEY = 'unit-test-provider-key';
const KEY_REF = 'SILICONFLOW_API_KEY';

function config(overrides = {}) {
  return resolveMemoryConfig({
    embeddingDimension: 2,
    embeddingTimeoutMs: 200,
    embeddingMaxRetries: 0,
    rerankTimeoutMs: 200,
    rerankMaxRetries: 0,
    ...overrides,
  });
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function waitFor(predicate, message) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.fail(message ?? 'condition was not reached');
}

function embeddingResponse(body) {
  return {
    ok: true,
    status: 200,
    async json() {
      return {
        data: body.input.map((_text, index) => ({ index, embedding: [1, 0] })),
        model: body.model,
      };
    },
  };
}

function rerankResponse(body) {
  return {
    ok: true,
    status: 200,
    async json() {
      return {
        results: body.documents.map((_text, index) => ({ index, relevance_score: 1 - index * 0.1 })),
        model: body.model,
      };
    },
  };
}

function runtimeHarness(kind, { fetchImpl } = {}) {
  const state = {
    config: config({ embeddingEnabled: true, rerankEnabled: true, externalInference: true }),
    credentials: undefined,
    env: {},
    describeCalls: 0,
    describeRefs: [],
    setCalls: [],
    active: undefined,
    failNextSet: false,
  };
  const recordProvider = (provider) => {
    state.setCalls.push(provider);
    if (state.failNextSet) {
      state.failNextSet = false;
      throw new Error('provider setter failed');
    }
    state.active = provider;
  };
  const service = kind === 'embedding'
    ? { async setEmbeddingProvider(provider) { recordProvider(provider); } }
    : { async setRerankProvider(provider) { recordProvider(provider); } };
  const shared = {
    service,
    getConfig: () => state.config,
    getCredentials: () => state.credentials,
    env: state.env,
    fetch: fetchImpl ?? (async () => { throw new Error('unexpected provider request'); }),
    sleep: async () => {},
  };
  const runtime = kind === 'embedding'
    ? new ExternalEmbeddingRuntime(shared)
    : new ExternalRerankRuntime(shared);
  return { runtime, state };
}

test('external provider runtimes serialize refresh and recover from credential lookup and provider setter failures', async () => {
  for (const kind of ['embedding', 'rerank']) {
    const { runtime, state } = runtimeHarness(kind);
    const firstDescribe = deferred();
    state.credentials = {
      async describe(ref) {
        state.describeCalls += 1;
        state.describeRefs.push(ref);
        return state.describeCalls === 1 ? await firstDescribe.promise : { configured: true };
      },
      async resolve() { return { value: KEY }; },
    };
    state.failNextSet = true;

    const first = runtime.refresh();
    await waitFor(() => state.describeCalls === 1, kind + ': first refresh should check credentials');
    const second = runtime.refresh();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(state.describeCalls, 1, kind + ': overlapping refresh waits for the active reconciliation');
    firstDescribe.resolve({ configured: true });
    await first;
    await waitFor(() => state.describeCalls === 2, kind + ': queued refresh should run next');
    await second;
    assert.equal(state.setCalls.length, 2, kind + ': each refresh reconciles once');
    assert.ok(state.active, kind + ': a failed install is retried by the next refresh');
    assert.equal(state.describeRefs.every((ref) => ref === KEY_REF), true);

    state.credentials = {
      async describe() { throw new Error('credential lookup failed for ' + KEY); },
      async resolve() { return { value: KEY }; },
    };
    await runtime.refresh();
    assert.equal(state.active, undefined, kind + ': lookup failure withdraws the provider');
    assert.equal(state.setCalls.at(-1), undefined);
    assert.equal(JSON.stringify(state.setCalls.map((provider) => provider === undefined ? 'none' : 'provider')).includes(KEY), false);

    state.credentials = {
      async describe() { return { configured: true }; },
      async resolve() { return { value: KEY }; },
    };
    await runtime.refresh();
    assert.ok(state.active, kind + ': a later refresh restores the provider');
    await runtime.idle();
  }
});

test('external provider runtimes do not install a provider disposed during credential lookup', async () => {
  for (const kind of ['embedding', 'rerank']) {
    const { runtime, state } = runtimeHarness(kind);
    const describeGate = deferred();
    state.credentials = {
      async describe() { state.describeCalls += 1; return await describeGate.promise; },
      async resolve() { return { value: KEY }; },
    };
    const pending = runtime.refresh();
    await waitFor(() => state.describeCalls === 1, kind + ': refresh should start credential lookup');
    runtime.dispose();
    describeGate.resolve({ configured: true });
    await pending;
    await runtime.idle();
    assert.equal(state.setCalls.length, 0, kind + ': disposed runtime must not register a late provider');
    await runtime.refresh();
    assert.equal(state.describeCalls, 1, kind + ': disposed runtime ignores further refreshes');
  }
});

test('external provider runtimes use environment credentials when no host credential service exists', async () => {
  for (const kind of ['embedding', 'rerank']) {
    let request;
    const { runtime, state } = runtimeHarness(kind, {
      fetchImpl: async (url, init) => {
        const body = JSON.parse(init.body);
        request = { url: String(url), init, body };
        return kind === 'embedding' ? embeddingResponse(body) : rerankResponse(body);
      },
    });
    state.credentials = undefined;
    state.env[KEY_REF] = '  ' + KEY + '  ';
    await runtime.refresh();
    assert.ok(state.active, kind + ': environment credential enables the provider');
    if (kind === 'embedding') await state.active.embed(['safe environment fact']);
    else await state.active.rerank('safe environment query', [{ id: 'mem_a', text: 'safe environment document' }], { topN: 1 });
    assert.equal(request.init.headers.Authorization, 'Bearer ' + KEY);
    assert.equal(request.url.endsWith(kind === 'embedding' ? '/v1/embeddings' : '/v1/rerank'), true);
  }
});

test('providers map credential resolution errors to protocol codes and skipped metrics without leaking lookup failures', async () => {
  for (const kind of ['embedding', 'rerank']) {
    const events = [];
    const monitor = { record(event) { events.push(event); }, acquire() { return Promise.resolve(() => {}); } };
    let mode = 'throw';
    let fetchCalls = 0;
    const shared = {
      getConfig: () => config(),
      resolveCredential: async () => {
        if (mode === 'throw') throw new Error('credential lookup failed for ' + KEY);
        return '   ';
      },
      fetch: async () => { fetchCalls += 1; throw new Error('must not fetch without a usable key'); },
      monitor,
    };
    const provider = kind === 'embedding'
      ? new SiliconFlowEmbeddingProvider(shared)
      : new SiliconFlowRerankProvider(shared);
    const invoke = () => kind === 'embedding'
      ? provider.embed(['safe credential fact'])
      : provider.rerank('safe credential query', [{ id: 'mem_a', text: 'safe credential document' }], { topN: 1 });
    const failureClass = kind === 'embedding' ? EmbeddingRequestError : RerankRequestError;

    await assert.rejects(invoke(), (error) => {
      assert.equal(error instanceof failureClass, true);
      assert.equal(error.code, kind + '-credential-error');
      assert.equal(error.retryable, false);
      assert.equal(error.message.includes(KEY), false);
      return true;
    });
    mode = 'blank';
    await assert.rejects(invoke(), (error) => {
      assert.equal(error instanceof failureClass, true);
      assert.equal(error.code, kind + '-no-credential');
      assert.equal(error.retryable, false);
      return true;
    });
    assert.equal(fetchCalls, 0);
    assert.deepEqual(events.map((event) => [event.kind, event.outcome, event.code]), [
      [kind, 'skipped', kind + '-credential-error'],
      [kind, 'skipped', kind + '-no-credential'],
    ]);
  }
});

test('abort signals preserve protocol-specific cancellation codes and skip retries', async () => {
  const events = [];
  const monitor = { record(event) { events.push(event); }, acquire() { return Promise.resolve(() => {}); } };
  let embeddingCalls = 0;
  const embedding = new SiliconFlowEmbeddingProvider({
    getConfig: () => config({ embeddingMaxRetries: 2, embeddingTimeoutMs: 5000 }),
    resolveCredential: async () => KEY,
    fetch: async () => { embeddingCalls += 1; return await new Promise(() => {}); },
    sleep: async () => {},
    monitor,
  });
  const embeddingController = new AbortController();
  const pendingEmbedding = embedding.embed(['safe abort fact'], { signal: embeddingController.signal });
  await waitFor(() => embeddingCalls === 1, 'embedding fetch should start');
  embeddingController.abort();
  await assert.rejects(pendingEmbedding, (error) => {
    assert.equal(error instanceof EmbeddingRequestError, true);
    assert.equal(error.code, 'embedding-aborted');
    assert.equal(error.retryable, false);
    return true;
  });
  assert.equal(embeddingCalls, 1);
  assert.equal(events.some((event) => event.kind === 'embedding' && event.outcome === 'failure' && event.code === 'embedding-aborted'), true);

  let rerankCalls = 0;
  const rerank = new SiliconFlowRerankProvider({
    getConfig: () => config({ rerankMaxRetries: 2, rerankTimeoutMs: 5000 }),
    resolveCredential: async () => KEY,
    fetch: async (_url, init) => {
      rerankCalls += 1;
      return await new Promise((_resolve, reject) => {
        const abort = () => { const error = new Error('aborted'); error.name = 'AbortError'; reject(error); };
        if (init.signal.aborted) abort();
        else init.signal.addEventListener('abort', abort, { once: true });
      });
    },
    sleep: async () => {},
    monitor,
  });
  const rerankController = new AbortController();
  const pendingRerank = rerank.rerank('safe abort query', [{ id: 'mem_a', text: 'safe abort document' }], {
    signal: rerankController.signal,
    topN: 1,
  });
  await waitFor(() => rerankCalls === 1, 'rerank fetch should start');
  rerankController.abort();
  await assert.rejects(pendingRerank, (error) => {
    assert.equal(error instanceof RerankRequestError, true);
    assert.equal(error.code, 'rerank-aborted');
    assert.equal(error.retryable, false);
    return true;
  });
  assert.equal(rerankCalls, 1);
  assert.equal(events.some((event) => event.kind === 'rerank' && event.outcome === 'failure' && event.code === 'rerank-aborted'), true);
});
