/** Multi-round offline latency benchmark and configurable budget calibration for memory recall/deep search. */
import { performance } from 'node:perf_hooks';
import { hostIssuedCaller } from '../../dist/caller.js';
import {
  createDeterministicIds, createFixedEmbeddingProvider, createFixedRerankProvider,
  createHangingEmbeddingProvider, createManualClock, mountEvalMemory, withOfflineNetworkGuard,
} from './doubles.mjs';
import { cleanupDir, makeTempDir } from '../scenarios/common.mjs';

export const BENCHMARK_DEFAULTS = Object.freeze({
  rounds: 5,
  queriesPerRound: 16,
  datasetSize: 160,
  warmupRounds: 1,
  embeddingDimension: 1024,
  recallBudgetMs: 800,
  deepSearchBudgetMs: 3000,
  enforcementRecallBudgetMs: 120,
  enforcementDeepBudgetMs: 150,
});

const QUERY_TEMPLATES = [
  '数据库迁移 回滚 benchmark',
  'memory_search retrieval benchmark',
  'SQLite FTS5 中文检索',
  'pnpm 管理依赖 测试',
  '缓存 失效 性能',
  '向量 检索 语义',
  '配置 校验 迁移',
  '任务 经验 审核',
];
const MEMORY_MARKER = 'BENCH_MEMORY_PRIVATE_MARKER';
const PRIVACY_MARKERS = [MEMORY_MARKER, ...QUERY_TEMPLATES];

function percentile(sorted, fraction) {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1));
  return sorted[index];
}

function round3(value) { return Math.round(value * 1000) / 1000; }

function summarize(samples, budgetMs, extra = {}) {
  const sorted = [...samples].sort((left, right) => left - right);
  const mean = samples.length === 0 ? 0 : samples.reduce((sum, value) => sum + value, 0) / samples.length;
  return {
    samples: samples.length,
    meanMs: round3(mean),
    p50Ms: round3(percentile(sorted, 0.5)),
    p95Ms: round3(percentile(sorted, 0.95)),
    p99Ms: round3(percentile(sorted, 0.99)),
    minMs: round3(sorted[0] ?? 0),
    maxMs: round3(sorted.at(-1) ?? 0),
    budgetMs,
    withinBudgetRate: samples.length === 0 ? 1 : round3(samples.filter((value) => value <= budgetMs).length / samples.length),
    overBudgetCount: samples.filter((value) => value > budgetMs).length,
    ...extra,
  };
}

function makeDatasetContent(index) {
  const template = QUERY_TEMPLATES[index % QUERY_TEMPLATES.length];
  return `${template} ${MEMORY_MARKER} record-${index} durable project note`;
}

function makeVectorFor(dimension) {
  const cache = new Map();
  return (text) => {
    const cached = cache.get(text);
    if (cached !== undefined) return cached;
    let hash = 2166136261;
    for (let index = 0; index < text.length; index += 1) {
      hash ^= text.charCodeAt(index);
      hash = Math.imul(hash, 16777619);
    }
    const seed = (hash >>> 0) % 997;
    const vector = Array.from({ length: dimension }, (_value, axis) => Math.sin(seed + axis * 0.013));
    cache.set(text, vector);
    return vector;
  };
}

function directMessage(id, text) {
  return { id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } };
}

async function measurePreStep(ctx, { sessionId, turn, text }) {
  const session = { id: sessionId, header: {} };
  const agent = { id: sessionId, session };
  const message = directMessage(`bench-u-${sessionId}-${turn}`, text);
  const decision = { kind: 'enter', messages: [message], startsRequestSeries: true };
  const started = performance.now();
  const result = await ctx.waterfall('agent/pre-step', {
    agent, messages: [message], turn, step: 1,
    signal: new AbortController().signal, modelSelection: { provider: 'bench', model: 'bench' },
  }, async () => decision);
  const elapsed = performance.now() - started;
  const injected = Array.isArray(result?.messages)
    && result.messages.some((entry) => entry?.source?.kind === 'copilot-memory');
  return { elapsed, injected };
}

async function seedActiveDataset(service, size) {
  const caller = hostIssuedCaller({ userId: 'owner', sessionId: 'bench-seed' });
  for (let index = 0; index < size; index += 1) {
    const record = await service.rememberCandidate({
      kind: index % 4 === 0 ? 'preference' : index % 4 === 1 ? 'constraint' : 'fact',
      content: makeDatasetContent(index),
      scope: 'user',
    }, caller);
    if (!record.accepted) throw new Error('benchmark dataset record rejected');
    const confirmed = await service.confirm(record.record.id, 'benchmark active fixture', caller, 'user');
    if (!confirmed.ok) throw new Error('benchmark dataset confirmation failed');
  }
}

async function runRecallWorkload({ ctx, sessionId, rounds, warmupRounds, queriesPerRound, budgetMs, rerank }) {
  const callsBefore = rerank.calls.length;
  const samples = [];
  let injectedRuns = 0;
  let turn = 0;
  for (let round = 0; round < warmupRounds + rounds; round += 1) {
    for (let index = 0; index < queriesPerRound; index += 1) {
      turn += 1;
      const template = QUERY_TEMPLATES[(turn - 1) % QUERY_TEMPLATES.length];
      const outcome = await measurePreStep(ctx, { sessionId, turn, text: template });
      if (outcome.injected) injectedRuns += 1;
      if (round >= warmupRounds) samples.push(outcome.elapsed);
    }
  }
  const measuredTurns = queriesPerRound * (warmupRounds + rounds);
  return summarize(samples, budgetMs, {
    rerankCalls: rerank.calls.length - callsBefore,
    injectedRuns,
    measuredTurns,
    warmupRounds,
  });
}

async function runDeepWorkload({ service, caller, rounds, warmupRounds, queriesPerRound, budgetMs, rerank }) {
  const samples = [];
  let rerankedRuns = 0;
  let degradedRuns = 0;
  const callsBefore = rerank.calls.length;
  let iteration = 0;
  for (let round = 0; round < warmupRounds + rounds; round += 1) {
    for (let index = 0; index < queriesPerRound; index += 1) {
      iteration += 1;
      const query = QUERY_TEMPLATES[(iteration - 1) % QUERY_TEMPLATES.length];
      const started = performance.now();
      const result = await service.search({ query, scope: 'user', deep: true, limit: 5 }, caller);
      const elapsed = performance.now() - started;
      if (result.reranked === true) rerankedRuns += 1;
      if ((result.degraded ?? []).length > 0) degradedRuns += 1;
      if (round >= warmupRounds) samples.push(elapsed);
    }
  }
  return summarize(samples, budgetMs, {
    rerankCalls: rerank.calls.length - callsBefore,
    rerankedRuns,
    degradedRuns,
    warmupRounds,
  });
}

async function runBudgetEnforcement({ enforcementRecallBudgetMs, enforcementDeepBudgetMs }) {
  const result = {
    recallBudgetMs: enforcementRecallBudgetMs,
    deepBudgetMs: enforcementDeepBudgetMs,
  };
  const recallHome = makeTempDir('dsh-memory-bench-enforce-recall-');
  const recallMounted = await mountEvalMemory({
    home: recallHome, clock: createManualClock('2026-03-01T00:00:00.000Z'), idGenerator: createDeterministicIds(),
    config: { embeddingEnabled: false, rerankEnabled: false, recallBudgetMs: enforcementRecallBudgetMs },
  });
  try {
    const service = recallMounted.service;
    const caller = hostIssuedCaller({ userId: 'owner', sessionId: 'bench-enforce-seed' });
    for (let index = 0; index < 3; index += 1) {
      const record = await service.rememberCandidate({ kind: 'fact', content: makeDatasetContent(index), scope: 'user' }, caller);
      await service.confirm(record.record.id, 'benchmark budget fixture', caller, 'user');
    }
    // Populate a real vector space first, then swap in a same-space provider whose query embed
    // never settles; setEmbeddingProvider stays synchronous because there are no pending vectors.
    await service.setEmbeddingProvider(createFixedEmbeddingProvider({
      model: 'bench-enforce-embed-v1', dimension: 4, vectorFor: makeVectorFor(4),
    }));
    await service.whenExternalEmbeddingsSettled();
    await service.setEmbeddingProvider(createHangingEmbeddingProvider({
      model: 'bench-enforce-embed-v1', dimension: 4,
    }));
    const outcome = await measurePreStep(recallMounted.ctx, {
      sessionId: 'bench-enforce-recall', turn: 1, text: QUERY_TEMPLATES[0],
    });
    result.recallElapsedMs = round3(outcome.elapsed);
    result.recallFailOpenNoCard = !outcome.injected;
    result.recallLocalFallbackCard = outcome.injected;
    result.recallWithinDeadlineMargin = outcome.elapsed < enforcementRecallBudgetMs + 1000;
  } finally {
    await recallMounted.dispose();
    cleanupDir(recallHome);
  }

  const deepHome = makeTempDir('dsh-memory-bench-enforce-deep-');
  const deepMounted = await mountEvalMemory({
    home: deepHome, clock: createManualClock('2026-03-01T00:00:00.000Z'), idGenerator: createDeterministicIds(),
    config: { embeddingEnabled: false, rerankEnabled: false, deepSearchBudgetMs: enforcementDeepBudgetMs },
  });
  try {
    const service = deepMounted.service;
    const caller = hostIssuedCaller({ userId: 'owner', sessionId: 'bench-enforce-seed' });
    for (let index = 0; index < 4; index += 1) {
      const record = await service.rememberCandidate({ kind: 'fact', content: makeDatasetContent(index), scope: 'user' }, caller);
      await service.confirm(record.record.id, 'benchmark budget fixture', caller, 'user');
    }
    await service.setEmbeddingProvider(createFixedEmbeddingProvider({
      model: 'bench-enforce-embed-v1', dimension: 4, vectorFor: makeVectorFor(4),
    }));
    await service.whenExternalEmbeddingsSettled();
    await service.setRerankProvider(createFixedRerankProvider({ model: 'bench-hanging-rerank-v1', mode: 'hang' }));
    const started = performance.now();
    const searchResult = await service.search({ query: QUERY_TEMPLATES[0], scope: 'user', deep: true, limit: 3 },
      hostIssuedCaller({ userId: 'owner', sessionId: 'bench-enforce-deep', projectId: 'git-bench' }));
    const elapsed = performance.now() - started;
    result.deepElapsedMs = round3(elapsed);
    result.deepReranked = searchResult.reranked === true;
    result.deepDegradedReasons = [...new Set(searchResult.degraded ?? [])];
    result.deepReturnedItems = searchResult.items.length;
    result.deepFailOpen = searchResult.reranked !== true && (searchResult.degraded?.length ?? 0) > 0
      && elapsed < enforcementDeepBudgetMs + 1000;
  } finally {
    await deepMounted.dispose();
    cleanupDir(deepHome);
  }
  return result;
}

export async function runBenchmark(input = {}) {
  const options = { ...BENCHMARK_DEFAULTS, ...input };
  const rounds = Math.max(1, Math.trunc(options.rounds));
  const queriesPerRound = Math.max(1, Math.trunc(options.queriesPerRound));
  const datasetSize = Math.max(4, Math.trunc(options.datasetSize));
  const warmupRounds = Math.max(0, Math.trunc(options.warmupRounds));
  const embeddingDimension = Math.max(2, Math.trunc(options.embeddingDimension));
  const recallBudgetMs = Math.max(20, Math.trunc(options.recallBudgetMs));
  const deepSearchBudgetMs = Math.max(100, Math.trunc(options.deepSearchBudgetMs));

  const home = makeTempDir('dsh-memory-benchmark-');
  const clock = createManualClock('2026-03-01T00:00:00.000Z');
  const { result: measured, networkAttempts } = await withOfflineNetworkGuard(async () => {
    const mounted = await mountEvalMemory({
      home, clock, idGenerator: createDeterministicIds(),
      config: {
        embeddingEnabled: false, rerankEnabled: false,
        recallBudgetMs, deepSearchBudgetMs, recallLimit: 3,
      },
    });
    try {
      const { ctx, service } = mounted;
      await seedActiveDataset(service, datasetSize);
      const rerank = createFixedRerankProvider({ model: 'bench-rerank-v1', mode: 'identity' });
      await service.setRerankProvider(rerank);
      const autoLexical = await runRecallWorkload({
        ctx, sessionId: 'bench-lexical', rounds, warmupRounds, queriesPerRound,
        budgetMs: recallBudgetMs, rerank,
      });
      const embedding = createFixedEmbeddingProvider({
        model: `bench-embed-${embeddingDimension}d`,
        dimension: embeddingDimension,
        vectorFor: makeVectorFor(embeddingDimension),
      });
      await service.setEmbeddingProvider(embedding);
      await service.whenExternalEmbeddingsSettled();
      const autoHybrid = await runRecallWorkload({
        ctx, sessionId: 'bench-hybrid', rounds, warmupRounds, queriesPerRound,
        budgetMs: recallBudgetMs, rerank,
      });
      const deep = await runDeepWorkload({
        service, caller: hostIssuedCaller({ userId: 'owner', sessionId: 'bench-deep' }),
        rounds, warmupRounds, queriesPerRound, budgetMs: deepSearchBudgetMs, rerank,
      });
      return {
        workloads: { auto_recall_lexical: autoLexical, auto_recall_hybrid: autoHybrid, deep_search_hybrid: deep },
        embeddingSpace: service.getRetrievalStatus().vectors.active,
        retrieval: {
          ftsAvailable: service.getRetrievalStatus().fts.available,
          vectorsAvailable: service.getRetrievalStatus().vectors.available,
          graphAvailable: service.getRetrievalStatus().graph.available,
        },
      };
    } finally {
      await mounted.dispose();
      cleanupDir(home);
    }
  });
  const enforcement = await withOfflineNetworkGuard(() => runBudgetEnforcement({
    enforcementRecallBudgetMs: Math.max(20, Math.trunc(options.enforcementRecallBudgetMs)),
    enforcementDeepBudgetMs: Math.max(50, Math.trunc(options.enforcementDeepBudgetMs)),
  })).then((wrapped) => ({ ...wrapped.result, networkAttempts: wrapped.networkAttempts }));

  const report = {
    schemaVersion: 1,
    kind: 'dsh-copilot-memory-benchmark',
    runtime: {
      nodeMajor: Number(process.versions.node.split('.')[0]),
      platform: process.platform,
      arch: process.arch,
      offlineNetworkGuard: 'global-fetch-throws',
    },
    parameters: {
      rounds, queriesPerRound, datasetSize, warmupRounds, embeddingDimension,
    },
    budgets: { recallBudgetMs, deepSearchBudgetMs },
    workloads: measured.workloads,
    indexing: {
      embeddingSpace: measured.embeddingSpace,
      retrieval: measured.retrieval,
    },
    budgetEnforcement: enforcement,
    calibration: {
      recallBudgetMs,
      deepSearchBudgetMs,
      defaultsUnchanged: recallBudgetMs === 800 && deepSearchBudgetMs === 3000,
      recommendation: recallBudgetMs === 800 && deepSearchBudgetMs === 3000
        ? 'retain-provisional-defaults' : 'custom-budget-experiment',
      localP95HeadroomMs: {
        autoRecallLexical: round3(recallBudgetMs - measured.workloads.auto_recall_lexical.p95Ms),
        autoRecallHybrid: round3(recallBudgetMs - measured.workloads.auto_recall_hybrid.p95Ms),
        deepSearchHybrid: round3(deepSearchBudgetMs - measured.workloads.deep_search_hybrid.p95Ms),
      },
      note: 'Budgets are configurable fail-open deadlines, not hard latency guarantees; offline numbers measure local deterministic doubles only, not real SiliconFlow network RTT.',
    },
    offline: { networkAttempts: networkAttempts + enforcement.networkAttempts, fetchGuard: 'throws' },
  };
  const serialized = JSON.stringify(report);
  const leaked = PRIVACY_MARKERS.filter((marker) => serialized.includes(marker));
  report.privacy = { contentFree: leaked.length === 0, denylistChecked: PRIVACY_MARKERS.length, leakedCount: leaked.length };
  if (leaked.length > 0) throw new Error('benchmark report failed the content-free privacy scan');
  return report;
}

export function formatBenchmarkSummary(report) {
  const lines = [
    `memory benchmark (${report.parameters.rounds} rounds x ${report.parameters.queriesPerRound} queries, dataset=${report.parameters.datasetSize}, embeddingDim=${report.parameters.embeddingDimension})`,
    `budgets: recall=${report.budgets.recallBudgetMs}ms deep=${report.budgets.deepSearchBudgetMs}ms (recommendation=${report.calibration.recommendation})`,
  ];
  for (const [name, stats] of Object.entries(report.workloads)) {
    lines.push(`- ${name}: n=${stats.samples} p50=${stats.p50Ms}ms p95=${stats.p95Ms}ms p99=${stats.p99Ms}ms max=${stats.maxMs}ms withinBudget=${stats.withinBudgetRate} rerankCalls=${stats.rerankCalls}`);
  }
  lines.push(`budget enforcement: recall=${report.budgetEnforcement.recallElapsedMs}ms failOpen=${report.budgetEnforcement.recallFailOpenNoCard}, deep=${report.budgetEnforcement.deepElapsedMs}ms failOpen=${report.budgetEnforcement.deepFailOpen} reasons=${JSON.stringify(report.budgetEnforcement.deepDegradedReasons)}`);
  lines.push(`privacy contentFree=${report.privacy.contentFree} networkAttempts=${report.offline.networkAttempts}`);
  return lines.join('\n');
}
