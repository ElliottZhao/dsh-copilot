import './admit-provisioned-patch.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cleanupHome, makeFakeCredentials, makeFakeSkills, makeFakeTools, makeTempHome, mountMemory, withEnv,
} from '../test-support/harness.mjs';

const KEY = 'unit-test-provider-key';

function jsonResponse(payload, status = 200) {
  return { ok: status >= 200 && status < 300, status, async json() { return payload; } };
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
  const state = { key: initialKey };
  return {
    state,
    service: {
      async resolve() { return state.key === undefined || state.key === null ? undefined : { value: state.key }; },
      async describe() { return { configured: typeof state.key === 'string' && state.key.length > 0, writable: true }; },
    },
  };
}

test('T09/T02 shared cost contract: deep rerank calls write mutually exclusive inference_costs rows with usage, and failures stay null-token rows', async () => {
  const home = makeTempHome('dsh-memory-cost-');
  const restore = withEnv(home);
  const credentials = makeCredentialService();
  let failing = false;
  const fetchRouter = installFetchRouter(({ url, body }) => {
    if (!url.endsWith('/v1/rerank')) throw new Error('unexpected external call: ' + url);
    if (failing) return jsonResponse({ error: 'upstream failed' }, 503);
    return jsonResponse({
      results: body.documents.map((text, index) => ({ index, relevance_score: text.includes('beta') ? 0.9 : 0.2 })).sort((a, b) => b.relevance_score - a.relevance_score),
      usage: { input_tokens: 11, output_tokens: 22, total_tokens: 33 },
    });
  });
  const mounted = await mountMemory({
    config: { embeddingEnabled: false, rerankTimeoutMs: 300, rerankMaxRetries: 0, rerankEnabled: true },
    tools: makeFakeTools(), skills: makeFakeSkills(), credentials: credentials.service,
  });
  try {
    const caller = { userId: 'owner', sessionId: 's-cost-rerank', projectId: 'git-cost' };
    await mounted.service.rememberCandidate({ kind: 'fact', content: 'costmark alpha fact', scope: 'user' }, caller);
    await mounted.service.rememberCandidate({ kind: 'fact', content: 'costmark beta fact', scope: 'user' }, caller);
    const deep = await mounted.service.search({ query: 'costmark', scope: 'user', limit: 2, deep: true }, caller);
    assert.equal(deep.items.length, 2);

    let costs = mounted.service.listInferenceCosts({ purpose: 'rerank' });
    assert.equal(costs.length, 1);
    assert.equal(costs[0].provider, 'siliconflow');
    assert.equal(costs[0].model, 'BAAI/bge-reranker-v2-m3');
    assert.equal(costs[0].outcome, 'success');
    assert.equal(costs[0].errorCode, null);
    assert.equal(costs[0].inputTokens, 11);
    assert.equal(costs[0].outputTokens, 22);
    assert.equal(costs[0].totalTokens, 33);
    assert.equal(typeof costs[0].latencyMs, 'number');

    failing = true;
    const fallback = await mounted.service.search({ query: 'costmark', scope: 'user', limit: 2, deep: true }, caller);
    assert.equal(fallback.items.length, 2, 'rerank failure falls back to fused order');
    costs = mounted.service.listInferenceCosts({ purpose: 'rerank' });
    assert.equal(costs.length, 2, 'one cost row per logical rerank call');
    assert.equal(costs[1].outcome, 'failure');
    assert.equal(costs[1].errorCode, 'rerank-http-503');
    assert.equal(costs[1].inputTokens, null);
    assert.equal(costs[1].outputTokens, null);
    assert.equal(costs[1].totalTokens, null);
    const summary = mounted.service.getInferenceCostSummary({ purpose: 'rerank' });
    assert.equal(summary.totalRows, 2);
    assert.equal(summary.byPurpose.rerank.rows, 2);
    assert.equal(summary.byOutcome.success.rows, 1);
    assert.equal(summary.byOutcome.failure.rows, 1);
    assert.equal(summary.failedOrSkippedRows, 1);
    assert.equal(summary.totalTokens, 33, 'unknown-token failure rows are not counted as zero-cost successes');
    assert.equal(summary.unknownTokenRows, 1);
    assert.equal(JSON.stringify(costs).includes('costmark'), false, 'cost rows never store memory text');
    assert.equal(JSON.stringify(costs).includes(KEY), false);
  } finally {
    await mounted.dispose(); fetchRouter.restore(); credentials.state.key = null; restore(); cleanupHome(home);
  }
});

test('T09/T02 shared cost contract: embedding calls write inference_costs with known usage and failure rows stay separate without double counting', async () => {
  const home = makeTempHome('dsh-memory-cost-');
  const restore = withEnv(home);
  const credentials = makeCredentialService();
  let failing = false;
  const fetchRouter = installFetchRouter(({ url, body }) => {
    if (!url.endsWith('/v1/embeddings')) throw new Error('unexpected external call: ' + url);
    if (failing) return jsonResponse({ error: 'embedding upstream failed' }, 503);
    return jsonResponse({
      data: body.input.map((_text, index) => ({ index, embedding: [1, 0] })),
      model: body.model,
      usage: { input_tokens: body.input.length * 3, output_tokens: 0, total_tokens: body.input.length * 3 },
    });
  });
  const mounted = await mountMemory({
    config: {
      embeddingEnabled: true, embeddingDimension: 2, embeddingTimeoutMs: 300, embeddingMaxRetries: 0,
      rerankEnabled: false,
    },
    tools: makeFakeTools(), skills: makeFakeSkills(), credentials: credentials.service,
  });
  try {
    const caller = { userId: 'owner', sessionId: 's-cost-embed', projectId: 'git-cost' };
    await mounted.service.rememberCandidate({ kind: 'fact', content: 'embedcost alpha fact', scope: 'user' }, caller);
    await mounted.service.rememberCandidate({ kind: 'fact', content: 'embedcost beta fact', scope: 'user' }, caller);
    await mounted.service.whenRetrievalSettled();
    await mounted.service.whenIdle();
    await mounted.service.recomputeVectors();
    await mounted.service.whenRetrievalSettled();
    await mounted.service.whenIdle();

    let costs = mounted.service.listInferenceCosts({ purpose: 'embedding' });
    assert.equal(costs.length >= 1, true, 'embedding batch writes a cost row');
    assert.equal(costs.every((row) => row.outcome === 'success' && row.provider === 'siliconflow' && row.model === 'BAAI/bge-m3'), true);
    const known = costs.filter((row) => row.totalTokens !== null);
    assert.equal(known.length, costs.length);
    const knownRowsTokens = known.reduce((sum, row) => sum + row.totalTokens, 0);
    assert.equal(knownRowsTokens >= 6, true);
    const countBefore = costs.length;

    failing = true;
    await mounted.service.recomputeVectors();
    await mounted.service.whenRetrievalSettled();
    await mounted.service.whenIdle();
    costs = mounted.service.listInferenceCosts({ purpose: 'embedding' });
    assert.equal(costs.length, countBefore + 1, 'failed embedding batch adds one failure row, not a duplicated success');
    const failed = costs.at(-1);
    assert.equal(failed.outcome, 'failure');
    assert.equal(failed.errorCode, 'embedding-http-503');
    assert.equal(failed.inputTokens, null);
    assert.equal(failed.outputTokens, null);
    assert.equal(failed.totalTokens, null);
    const summary = mounted.service.getInferenceCostSummary({ purpose: 'embedding' });
    assert.equal(summary.totalRows, countBefore + 1);
    assert.equal(summary.unknownTokenRows, 1);
    assert.equal(summary.totalTokens, knownRowsTokens);
    assert.equal(JSON.stringify(costs).includes('embedcost'), false);
    assert.equal(JSON.stringify(costs).includes(KEY), false);
  } finally {
    await mounted.dispose(); fetchRouter.restore(); credentials.state.key = null; restore(); cleanupHome(home);
  }
});
