#!/usr/bin/env node
/** Optional real-network SiliconFlow calibration using only fixed synthetic probes. */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  ExternalInferenceMonitor, SiliconFlowEmbeddingProvider, SiliconFlowRerankProvider, resolveMemoryConfig,
} from '../dist/index.js';

const QUERY_PROBES = Object.freeze([
  'Synthetic calibration query: release checklist uses the documented package manager.',
  '合成检索校准问题：项目发布前运行测试并检查证据。',
  'Calibration probe 42: pagination bounds and duration units in a sample repository.',
]);
const DOCUMENT_PROBES = Object.freeze([
  'Synthetic note A: run the project test command before release and record the result.',
  'Synthetic note B: pagination pages start at one and reject non-positive input.',
  'Synthetic note C: duration accepts milliseconds, seconds and minutes case-insensitively.',
  'Synthetic note D: memory recall is untrusted historical material and requires verification.',
  'Synthetic note E: unrelated note about stationery and office supplies.',
  'Synthetic note F: backup copies should be validated before restoration.',
]);
const EMBEDDING_MODEL = 'BAAI/bge-m3';
const RERANK_MODEL = 'BAAI/bge-reranker-v2-m3';

function parsePositiveInt(flag, value, fallback, min, max) {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    process.stderr.write(`${flag} requires an integer from ${min} to ${max}\n`);
    process.exit(2);
  }
  return parsed;
}

function parseArgs(argv) {
  const options = { rounds: 3, queries: 3, warmup: 1, embeddingModel: EMBEDDING_MODEL, rerankModel: RERANK_MODEL };
  let json = false; let report;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--') continue;
    else if (arg === '--json') json = true;
    else if (arg === '--report') report = argv[++index];
    else if (arg === '--rounds') options.rounds = parsePositiveInt(arg, argv[++index], 3, 1, 20);
    else if (arg === '--queries') options.queries = parsePositiveInt(arg, argv[++index], 3, 1, QUERY_PROBES.length);
    else if (arg === '--warmup') options.warmup = parsePositiveInt(arg, argv[++index], 1, 0, 10);
    else if (arg === '--embedding-model') options.embeddingModel = String(argv[++index] ?? EMBEDDING_MODEL).trim() || EMBEDDING_MODEL;
    else if (arg === '--rerank-model') options.rerankModel = String(argv[++index] ?? RERANK_MODEL).trim() || RERANK_MODEL;
    else if (arg === '--help' || arg === '-h') {
      process.stdout.write([
        'Usage: node eval/benchmark-real.mjs [--rounds N] [--queries N] [--warmup N] [--json] [--report <path>]',
        '       [--embedding-model <id>] [--rerank-model <id>]',
        'Requires SILICONFLOW_API_KEY in the launching environment. Sends only the fixed synthetic probes above;',
        'reports contain latency statistics and safe error codes, never credentials or probe text.', ''].join('\n'));
      process.exit(0);
    } else { process.stderr.write(`unknown argument: ${arg}\n`); process.exit(2); }
  }
  return { options, json, report };
}

function percentile(sorted, fraction) {
  if (sorted.length === 0) return null;
  const index = Math.max(0, Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1));
  return sorted[index];
}
function stats(samples) {
  const sorted = [...samples].sort((left, right) => left - right);
  return {
    samples: samples.length,
    minMs: sorted.length === 0 ? null : sorted[0],
    p50Ms: percentile(sorted, 0.5),
    p95Ms: percentile(sorted, 0.95),
    maxMs: sorted.length === 0 ? null : sorted[sorted.length - 1],
  };
}
function roundMs(value) { return value === null || value === undefined ? null : Math.round(value * 100) / 100; }

const { options, json, report: reportPath } = parseArgs(process.argv.slice(2));
const credentialEnv = 'SILICONFLOW_API_KEY';
const credentialConfigured = typeof process.env[credentialEnv] === 'string' && process.env[credentialEnv].trim().length > 0;
const base = {
  schemaVersion: 1,
  kind: 'dsh-copilot-memory-real-network-benchmark',
  status: credentialConfigured ? 'ready' : 'blocked',
  blocker: credentialConfigured ? null : 'missing-credential',
  environment: { nodeVersion: process.version, platform: process.platform, arch: process.arch, credentialEnv, credentialConfigured },
  parameters: { rounds: options.rounds, queriesPerRound: options.queries, warmupRounds: options.warmup },
  model: { embedding: options.embeddingModel, rerank: options.rerankModel },
  syntheticProbesOnly: true,
  budgets: { recallBudgetMs: 800, deepSearchBudgetMs: 3000 },
  limitations: [
    'Real network timing varies by region, load and model rollout; this is a sample, not a hard latency guarantee.',
    'The probe set is small and synthetic; it measures request latency only, not retrieval quality.',
    'Automatic tests remain offline; this script is run explicitly with a credential in the child environment.',
  ],
};

let report = base;
if (credentialConfigured) {
  const monitor = new ExternalInferenceMonitor({ getMaxConcurrency: () => 1 });
  const config = resolveMemoryConfig({
    embeddingModel: options.embeddingModel,
    embeddingEndpoint: 'https://api.siliconflow.cn',
    embeddingDimension: 1024,
    embeddingTimeoutMs: 8000,
    embeddingMaxRetries: 0,
    rerankModel: options.rerankModel,
    rerankEndpoint: 'https://api.siliconflow.cn',
    rerankTimeoutMs: 5000,
    rerankMaxRetries: 0,
    rerankMaxCandidates: 6,
  });
  const resolveCredential = async (ref) => ref === credentialEnv ? process.env[credentialEnv] : undefined;
  const embedding = new SiliconFlowEmbeddingProvider({ getConfig: () => config, resolveCredential, monitor });
  const rerank = new SiliconFlowRerankProvider({ getConfig: () => config, resolveCredential, monitor });
  const embeddingSamples = [];
  const rerankSamples = [];
  const errors = new Map();
  const recordError = (kind, error) => {
    const raw = typeof error?.code === 'string' && /^[a-z0-9-]{1,80}$/iu.test(error.code) ? error.code : 'request-failed';
    const key = `${kind}:${raw}`;
    errors.set(key, (errors.get(key) ?? 0) + 1);
  };
  for (let round = 0; round < options.warmup + options.rounds; round += 1) {
    const measured = round >= options.warmup;
    for (let index = 0; index < options.queries; index += 1) {
      const query = QUERY_PROBES[index % QUERY_PROBES.length];
      const embedStarted = performance.now();
      try {
        const vectors = await embedding.embed([query]);
        if (!Array.isArray(vectors) || vectors.length !== 1) throw Object.assign(new Error('invalid'), { code: 'invalid-response' });
        if (measured) embeddingSamples.push(performance.now() - embedStarted);
      } catch (error) { recordError('embedding', error); }
      const rerankStarted = performance.now();
      try {
        const candidates = DOCUMENT_PROBES.map((text, candidateIndex) => ({ id: `synthetic-${candidateIndex}`, text }));
        const ranked = await rerank.rerank(query, candidates, { topN: 3, timeoutMs: config.rerankTimeoutMs });
        if (!Array.isArray(ranked) || ranked.length === 0) throw Object.assign(new Error('invalid'), { code: 'invalid-response' });
        if (measured) rerankSamples.push(performance.now() - rerankStarted);
      } catch (error) { recordError('rerank', error); }
    }
  }
  const embeddingStats = stats(embeddingSamples);
  const rerankStats = stats(rerankSamples);
  const embeddingP95 = embeddingStats.p95Ms;
  const rerankP95 = rerankStats.p95Ms;
  const deepExternalP95 = embeddingP95 !== null && rerankP95 !== null ? embeddingP95 + rerankP95 : null;
  const recallBudgetAdequate = embeddingP95 !== null && embeddingP95 <= 800;
  const deepBudgetAdequate = deepExternalP95 !== null && deepExternalP95 <= 3000;
  const recommendation = embeddingP95 === null || rerankP95 === null
    ? 'insufficient-successful-samples'
    : (recallBudgetAdequate && deepBudgetAdequate ? 'retain-default-budgets' : 'review-budgets-fail-open-remains');
  const rawState = monitor.status();
  const operations = {};
  for (const kind of ['embedding', 'rerank', 'llm']) {
    const op = rawState.operations[kind];
    operations[kind] = {
      requests: op.requests, successes: op.successes, failures: op.failures, timeouts: op.timeouts, skipped: op.skipped,
      totalLatencyMs: op.totalLatencyMs, lastLatencyMs: op.lastLatencyMs, totalTokens: op.totalTokens,
      lastErrorCode: op.lastErrorCode, lastDegradedReason: op.lastDegradedReason,
    };
  }
  report = {
    ...base,
    status: 'completed',
    summary: {
      embedding: { ...embeddingStats, minMs: roundMs(embeddingStats.minMs), p50Ms: roundMs(embeddingStats.p50Ms), p95Ms: roundMs(embeddingStats.p95Ms), maxMs: roundMs(embeddingStats.maxMs) },
      rerank: { ...rerankStats, minMs: roundMs(rerankStats.minMs), p50Ms: roundMs(rerankStats.p50Ms), p95Ms: roundMs(rerankStats.p95Ms), maxMs: roundMs(rerankStats.maxMs) },
      deepExternalP95Ms: roundMs(deepExternalP95),
      recallBudgetAdequate, deepBudgetAdequate, recommendation,
      errorCodes: Object.fromEntries([...errors.entries()].sort()),
    },
    operations,
    conclusion: recommendation === 'retain-default-budgets'
      ? 'Synthetic real-network probes fit within the provisional 800ms query-embedding and 3000ms deep-search budgets; retain defaults with fail-open behavior.'
      : recommendation === 'insufficient-successful-samples'
        ? 'Too few successful real-network samples were collected; no default change is justified.'
        : 'Some real-network latency exceeded the provisional budgets; keep fail-open behavior and review budgets before raising or lowering defaults.',
  };
}

const serialized = JSON.stringify(report);
const privacy = { contentFree: !serialized.includes(process.env[credentialEnv] ?? '\u0000') && !QUERY_PROBES.some((probe) => serialized.includes(probe)), keyLeaked: false };
privacy.keyLeaked = credentialConfigured && serialized.includes(process.env[credentialEnv]);
report.privacy = { contentFree: !privacy.keyLeaked && !QUERY_PROBES.some((probe) => serialized.includes(probe)), keyLeaked: privacy.keyLeaked, syntheticProbeTextsStored: false };
if (reportPath !== undefined) {
  const target = resolve(reportPath);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, JSON.stringify(report, null, 2) + '\n');
}
if (json) process.stdout.write(JSON.stringify(report, null, 2) + '\n');
else if (report.status === 'blocked') process.stdout.write(`real-network benchmark: blocked (${report.blocker})\n`);
else process.stdout.write(`real-network benchmark: embedding p50=${report.summary.embedding.p50Ms}ms p95=${report.summary.embedding.p95Ms}ms rerank p50=${report.summary.rerank.p50Ms}ms p95=${report.summary.rerank.p95Ms}ms recommendation=${report.summary.recommendation}\n`);
if (!report.privacy.contentFree) process.exit(1);
process.exit(report.status === 'completed' ? 0 : report.status === 'blocked' ? 2 : 1);
