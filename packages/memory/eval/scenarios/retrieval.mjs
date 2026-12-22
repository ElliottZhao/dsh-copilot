import { createDeterministicIds, createFixedEmbeddingProvider, createFixedRerankProvider, createManualClock, mountEvalMemory } from '../lib/doubles.mjs';
import { cleanupDir, makeTempDir } from './common.mjs';

export async function runRetrieval(fixture) {
  const fx = fixture.retrieval;
  const home = makeTempDir('dsh-memory-eval-retrieval-');
  const clock = createManualClock(fixture.clock.start);
  const mounted = await mountEvalMemory({ home, clock, idGenerator: createDeterministicIds() });
  try {
    const service = mounted.service;
    const caller = fx.caller;
    const records = {};
    for (const [alias, input] of Object.entries(fx.corpus)) {
      const result = await service.rememberCandidate(input, caller);
      if (!result.accepted) throw new Error(`retrieval fixture record rejected: ${alias}`);
      records[alias] = result.record.id;
    }
    const aliasOf = (id) => Object.entries(records).find(([, value]) => value === id)?.[0] ?? 'unknown';

    const ftsObservations = {};
    for (const query of fx.ftsQueries) {
      const result = await service.search({ query: query.query, scope: 'user' }, caller);
      const expected = fx.expected.fts[query.name];
      if (expected.ids !== undefined) {
        ftsObservations[query.name] = { ids: result.items.map((item) => aliasOf(item.id)), count: result.items.length };
      } else if (expected.first !== undefined) {
        ftsObservations[query.name] = {
          first: aliasOf(result.items[0]?.id),
          countAtLeast: result.items.length >= expected.countAtLeast,
        };
      } else {
        ftsObservations[query.name] = { count: result.items.length };
      }
    }

    const vectorFor = (text) => {
      const vector = fx.embedding.vectors[text];
      if (!Array.isArray(vector) || vector.length !== fx.embedding.dimension) return new Array(fx.embedding.dimension).fill(10);
      return vector;
    };
    const embedding = createFixedEmbeddingProvider({
      model: fx.embedding.model,
      dimension: fx.embedding.dimension,
      vectorFor,
    });
    await service.setEmbeddingProvider(embedding);
    await service.whenExternalEmbeddingsSettled();
    const status = service.getRetrievalStatus();
    const embeddingStatus = {
      vectorsAvailable: status.vectors.available,
      ftsAvailable: status.fts.available,
      model: status.vectors.active?.model,
      dimension: status.vectors.active?.dimension,
      textVersion: status.vectors.active?.textVersion,
      freshCount: status.vectors.fresh,
      pendingCount: status.vectors.pending,
      activeSpaceModel: service.getRetrievalStatus().vectors.active?.model,
    };

    const semanticResult = await service.search({ query: fx.semanticQuery, scope: 'user', limit: 4 }, caller);
    const semanticLimit2 = await service.search({ query: fx.semanticQuery, scope: 'user', limit: 2 }, caller);
    const semanticProject = await service.search({ query: fx.semanticQuery, scope: 'project', limit: 4 }, caller);
    const semanticDecision = await service.search({ query: fx.semanticQuery, scope: 'user', kinds: ['decision'], limit: 10 }, caller);
    const semantic = {
      order: semanticResult.items.map((item) => aliasOf(item.id)),
      limit2Order: semanticLimit2.items.map((item) => aliasOf(item.id)),
      projectOnly: semanticProject.items.map((item) => aliasOf(item.id)),
      kindDecisionExcludesFact: semanticDecision.items.length === 4
        && semanticDecision.items.every((item) => item.kind === 'decision'),
    };

    const rerank = createFixedRerankProvider({ model: 'eval-rerank-v1', mode: 'reverse' });
    await service.setRerankProvider(rerank);
    const fusedBefore = await service.search({ query: fx.semanticQuery, scope: 'user', limit: 4 }, caller);
    const nonDeepCallsBeforeDeep = rerank.calls.length;
    const deep = await service.search({ query: fx.semanticQuery, scope: 'user', limit: 4, deep: true }, caller);
    const deepTotalCalls = rerank.calls.length;
    await service.search({ query: fx.semanticQuery, scope: 'user', limit: 4 }, caller);
    const nonDeepCallsAfterDeep = rerank.calls.length - deepTotalCalls;
    const deepRerank = {
      fusedOrderBeforeDeep: fusedBefore.items.map((item) => aliasOf(item.id)),
      deepOrder: deep.items.map((item) => aliasOf(item.id)),
      reranked: deep.reranked,
      degradedEmpty: (deep.degraded ?? []).length === 0,
      rerankCallsAfterDeep: nonDeepCallsAfterDeep === 0 ? deepTotalCalls : deepTotalCalls,
      nonDeepCallsBeforeDeep,
      nonDeepCallsAfterDeep,
      deepTotalCalls,
    };

    return {
      fts: ftsObservations,
      embeddingStatus,
      semantic,
      deepRerank,
    };
  } finally {
    await mounted.dispose();
    cleanupDir(home);
  }
}
