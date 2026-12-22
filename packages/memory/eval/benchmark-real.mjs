#!/usr/bin/env node
/** Optional real-network SiliconFlow calibration using only fixed synthetic probes. */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  ExternalInferenceMonitor, SiliconFlowEmbeddingProvider, SiliconFlowRerankProvider, resolveMemoryConfig,
} from '../dist/index.js';
import { DOCUMENT_PROBES, QUERY_PROBES, latencyWithUncertainty } from './lib/real-network.mjs';

const EMBEDDING_MODEL = 'BAAI/bge-m3';
const RERANK_MODEL = 'BAAI/bge-reranker-v2-m3';
const MAX_ROUNDS = 50;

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
    else if (arg === '--rounds') options.rounds = parsePositiveInt(arg, argv[++index], 3, 1, MAX_ROUNDS);
    else if (arg === '--queries') options.queries = parsePositiveInt(arg, argv[++index], 3, 1, QUERY_PROBES.length);
    else if (arg === '--warmup') options.warmup = parsePositiveInt(arg, argv[++index], 1, 0, 10);
    else if (arg === '--embedding-model') options.embeddingModel = String(argv[++index] ?? EMBEDDING_MODEL).trim() || EMBEDDING_MODEL;
    else if (arg === '--rerank-model') options.rerankModel = String(argv[++index] ?? RERANK_MODEL).trim() || RERANK_MODEL;
    else if (arg === '--help' || arg === '-h') {
      process.stdout.write([
        'Usage: node eval/benchmark-real.mjs [--rounds N] [--queries N] [--warmup N] [--json] [--report <path>]',
        '       [--embedding-model <id>] [--rerank-model <id>]',
        'Requires SILICONFLOW_API_KEY in the launching environment. Sends only the fixed synthetic probes above;',
        'reports contain latency statistics, bootstrap confidence intervals and safe error codes, never credentials or probe text.', ''].join('\n'));
      process.exit(0);
    } else { process.stderr.write(`unknown argument: ${arg}\n`); process.exit(2); }
  }
  return { options, json, report };
}

function roundMs(value) { return value === null || value === undefined ? null : Math.round(value * 100) / 100; }

const { options, json, report: reportPath } = parseArgs(process.argv.slice(2));
const credentialEnv = 'SILICONFLOW_API_KEY';
const credentialConfigured = typeof process.env[credentialEnv] === 'string' && process.env[credentialEnv].trim().length > 0;
const plannedMeasuredIterations = options.rounds * options.queries;
const base = {
  schemaVersion: 2,
  kind: 'dsh-copilot-memory-real-network-benchmark',
  status: credentialConfigured ? 'ready' : 'blocked',
  blocker: credentialConfigured ? null : 'missing-credential',
  environment: { nodeVersion: process.version, platform: process.platform, arch: process.arch, credentialEnv, credentialConfigured },
  parameters: {
    rounds: options.rounds, queriesPerRound: options.queries, warmupRounds: options.warmup,
    plannedMeasuredIterations, plannedMeasuredSamplesPerOperation: plannedMeasuredIterations,
    availableSyntheticQueryProbes: QUERY_PROBES.length, syntheticDocumentCandidates: DOCUMENT_PROBES.length,
  },
  model: { embedding: options.embeddingModel, rerank: options.rerankModel },
  syntheticProbesOnly: true,
  budgets: { recallBudgetMs: 800, deepSearchBudgetMs: 3000 },
  limitations: [
    'Real network timing varies by region, provider load and model rollout; this is a sample, not a hard latency guarantee.',
    'The fixed synthetic probes are non-sensitive latency inputs only; this does not measure retrieval quality.',
    'Repeated rounds reuse the same probe strings, so provider-side caches or warm paths may shorten later requests.',
    'Confidence intervals are deterministic nonparametric percentile bootstrap 95% CIs over observed successful samples; they do not cover model rollout or network regime changes.',
    'Automatic tests remain offline; this script is run explicitly with a credential only in the child environment.',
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
  const attempts = { embedding: 0, rerank: 0 };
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
      if (measured) attempts.embedding += 1;
      const embedStarted = performance.now();
      try {
        const vectors = await embedding.embed([query]);
        if (!Array.isArray(vectors) || vectors.length !== 1) throw Object.assign(new Error('invalid'), { code: 'invalid-response' });
        if (measured) embeddingSamples.push(performance.now() - embedStarted);
      } catch (error) { if (measured) recordError('embedding', error); }
      if (measured) attempts.rerank += 1;
      const rerankStarted = performance.now();
      try {
        const candidates = DOCUMENT_PROBES.map((text, candidateIndex) => ({ id: `synthetic-${candidateIndex}`, text }));
        const ranked = await rerank.rerank(query, candidates, { topN: 3, timeoutMs: config.rerankTimeoutMs });
        if (!Array.isArray(ranked) || ranked.length === 0) throw Object.assign(new Error('invalid'), { code: 'invalid-response' });
        if (measured) rerankSamples.push(performance.now() - rerankStarted);
      } catch (error) { if (measured) recordError('rerank', error); }
    }
  }
  const embeddingStats = latencyWithUncertainty(embeddingSamples);
  const rerankStats = latencyWithUncertainty(rerankSamples);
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
  const conclusion = recommendation === 'retain-default-budgets'
    ? 'For this synthetic sample only, the observed query-embedding and deep-external latency estimates fit within the provisional 800ms/3000ms budgets; this is not a latency guarantee and does not establish behavior in other regions, loads or model revisions.'
    : recommendation === 'insufficient-successful-samples'
      ? 'Too few successful real-network samples were collected; no default change is justified.'
      : 'Some real-network latency samples exceeded the provisional budgets; keep fail-open behavior and review budgets before raising or lowering defaults.';
  report = {
    ...base,
    status: 'completed',
    summary: {
      plannedMeasuredIterations,
      embedding: embeddingStats,
      rerank: rerankStats,
      attempts: {
        embedding: { attempts: attempts.embedding, successes: embeddingSamples.length, failures: attempts.embedding - embeddingSamples.length },
        rerank: { attempts: attempts.rerank, successes: rerankSamples.length, failures: attempts.rerank - rerankSamples.length },
      },
      deepExternalP95Ms: roundMs(deepExternalP95),
      deepExternalP95Computation: 'rough estimate = embedding sample p95 + rerank sample p95; a sum of marginal quantiles is not a joint quantile of the sum',
      recallBudgetAdequate, deepBudgetAdequate, recommendation,
      errorCodes: Object.fromEntries([...errors.entries()].sort()),
    },
    operations,
    conclusion,
  };
}

const serialized = JSON.stringify(report);
const probeTexts = [...QUERY_PROBES, ...DOCUMENT_PROBES];
const keyLeaked = credentialConfigured && serialized.includes(process.env[credentialEnv]);
const syntheticProbeTextsStored = probeTexts.some((probe) => serialized.includes(probe));
report.privacy = { contentFree: !keyLeaked && !syntheticProbeTextsStored, keyLeaked, syntheticProbeTextsStored };
if (reportPath !== undefined) {
  const target = resolve(reportPath);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, JSON.stringify(report, null, 2) + '\n');
}
if (json) process.stdout.write(JSON.stringify(report, null, 2) + '\n');
else if (report.status === 'blocked') process.stdout.write(`real-network benchmark: blocked (${report.blocker})\n`);
else {
  const e = report.summary.embedding; const r = report.summary.rerank;
  process.stdout.write(`real-network benchmark: embedding n=${e.samples} p50=${e.p50Ms}ms p95=${e.p95Ms}ms [95% CI ${e.confidenceIntervals.p95Ms.lowMs}..${e.confidenceIntervals.p95Ms.highMs}] rerank n=${r.samples} p50=${r.p50Ms}ms p95=${r.p95Ms}ms [95% CI ${r.confidenceIntervals.p95Ms.lowMs}..${r.confidenceIntervals.p95Ms.highMs}] recommendation=${report.summary.recommendation}\n`);
}
if (!report.privacy.contentFree) process.exit(1);
process.exit(report.status === 'completed' ? 0 : report.status === 'blocked' ? 2 : 1);
