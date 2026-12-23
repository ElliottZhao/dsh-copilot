#!/usr/bin/env node
/**
 * Acceptance performance baseline (#79) for the Rust domain cores over their real TS host adapters.
 * - memory: real napi-rs addon, temp SQLite ledger, ingest/remember/confirm/auto recall/deep rerank recall
 * - media: real Rust worker binary through mountMedia (RustMediaModule + tools + supervisor), temp media DB
 *
 * This is a post-migration baseline. It does NOT compare against the deleted TS implementation:
 * no same-machine pre-migration numbers were recorded in the repository (see final acceptance report).
 *
 * Usage: node scripts/acceptance/bench-acceptance.mjs [--out <file>] [--memory-count N] [--iters N]
 * It can also run under the DSH Electron Node runtime with ELECTRON_RUN_AS_NODE=1.
 */
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..', '..');
const { NapiMemoryModule } = await import(new URL('../../packages/memory/dist/adapters/napi-memory-module.js', import.meta.url).href);
const mediaHarness = await import(new URL('../../packages/media/test-support/harness.mjs', import.meta.url).href);

function argValue(name, fallback) {
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] !== undefined ? process.argv[index + 1] : fallback;
}
const outFile = argValue('--out', undefined);
const memoryCount = Number(argValue('--memory-count', '160'));
const iterations = Number(argValue('--iters', '60'));
const deepIterations = Math.max(10, Math.floor(iterations / 2));
const MEDIA_ITERS = Number(argValue('--media-iters', '15'));

function stats(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (q) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))];
  const sum = sorted.reduce((a, b) => a + b, 0);
  return { n: sorted.length, minMs: +sorted[0].toFixed(3), p50Ms: +at(0.5).toFixed(3), p95Ms: +at(0.95).toFixed(3), maxMs: +sorted[sorted.length - 1].toFixed(3), meanMs: +(sum / sorted.length).toFixed(3) };
}
async function timed(fn) {
  const start = performance.now();
  const value = await fn();
  return { ms: performance.now() - start, value };
}

const report = {
  generatedAt: new Date().toISOString(),
  kind: 'post-migration-baseline',
  runtime: { node: process.versions.node, electron: process.versions.electron ?? null, napi: process.versions.napi, platform: process.platform, arch: process.arch, cpus: (await import('node:os')).availableParallelism?.() ?? (await import('node:os')).cpus().length },
  note: 'Migration-after timings only; there is no recorded same-machine pre-migration baseline in this repository. Budgets: auto recall 800ms, deep recall 3000ms (docs/architecture/memory-retrieval-rust.md). Media numbers use the tiny-2s.mkv fixture, fake host attachments/LLM, real ffprobe/ffmpeg sidecars and the real Rust worker.',
  memory: { count: memoryCount, iterations, deepIterations, metrics: {}, checks: {} },
  media: { iterations: MEDIA_ITERS, metrics: {}, checks: {} },
};

// ---------- memory ----------
{
  const dir = mkdtempSync(join(tmpdir(), 'dsh-t79-bench-memory-'));
  let id = 0;
  let tick = 0;
  const scope = { kind: 'project', id: 'bench-project' };
  const actor = { principal: { id: 'owner', kind: 'owner' }, scopes: [{ kind: 'user', id: 'owner' }, scope], isSubagent: false, roles: ['owner'] };
  const ctx = (purpose = 'tool') => ({ actor, purpose, requestId: 'bench-' + (++id) });
  const clock = { now: () => new Date(Date.UTC(2026, 11, 24, 0, 0, 0) + (++tick)).toISOString(), monotonicNowMs: () => performance.now() };
  const ids = { next: (prefix) => prefix + '_bench_' + (++id) };
  const rerankCalls = [];
  const models = {
    async rerank(request) {
      rerankCalls.push(request.documents.length);
      return { order: request.documents.map((_, index) => request.documents.length - 1 - index) };
    },
  };
  const module = await NapiMemoryModule.open({ databasePath: join(dir, 'memory.sqlite'), busyTimeoutMs: 2000, readers: 2, clock, ids, models, rerank: { timeoutMs: 500 } });
  try {
    const ingestSamples = [];
    let firstEvidenceId;
    for (let i = 0; i < iterations; i += 1) {
      const { ms, value } = await timed(() => module.ingest({ action: 'envelope', envelope: {
        sourceKind: 'session_log', sourceId: 'bench:ingest:' + i, sourceLocator: 'session://bench/events/' + i, recordedAt: clock.now(), scope,
        blocks: [{ ordinal: 0, content: 'Benchmark ingest payload ' + i + ' benchneedle marker for retrieval measurement.', locator: 'message:' + i }, { ordinal: 1, content: 'Second block ' + i + ' with additional deterministic text.', locator: 'message:' + i + ':2' }],
      } }, ctx('capture')));
      if (!value || value.acceptedBlocks !== 2) throw new Error('ingest did not accept both blocks');
      if (firstEvidenceId === undefined) firstEvidenceId = value.evidenceIds[0];
      ingestSamples.push(ms);
    }
    report.memory.metrics.ingest = stats(ingestSamples);

    const rememberSamples = [];
    const confirmSamples = [];
    for (let i = 0; i < memoryCount; i += 1) {
      const remembered = await timed(() => module.remember({ action: 'candidate', input: { content: 'Benchmark fact ' + i + ': the benchneedle preference number ' + i + ' is recorded for retrieval calibration.', kind: 'fact', scope, evidenceRefs: [firstEvidenceId], confidence: 0.8 } }, ctx()));
      if (!remembered.value.accepted) throw new Error('remember candidate was not accepted');
      rememberSamples.push(remembered.ms);
      const confirmed = await timed(() => module.govern({ action: 'confirm', id: remembered.value.record.id, reason: 'benchmark activation' }, ctx('admin')));
      if (confirmed.value.record?.status !== 'active') throw new Error('govern confirm did not activate the candidate');
      confirmSamples.push(confirmed.ms);
    }
    report.memory.metrics.rememberCandidate = stats(rememberSamples);
    report.memory.metrics.governConfirm = stats(confirmSamples);

    // warm up FTS/vector caches before measuring
    const warm = await module.recall({ query: 'benchneedle', scopes: [scope], limit: 5 }, ctx('system'));
    if (warm.items.length === 0) throw new Error('warm recall returned no items');
    const autoSamples = [];
    for (let i = 0; i < iterations; i += 1) {
      const { ms, value } = await timed(() => module.recall({ query: 'benchneedle preference number ' + (i % memoryCount), scopes: [scope], limit: 5 }, ctx('system')));
      if (value.items.length === 0) throw new Error('auto recall returned no items');
      autoSamples.push(ms);
    }
    report.memory.metrics.recallAuto = stats(autoSamples);

    const deepSamples = [];
    let deepChecked = 0;
    for (let i = 0; i < deepIterations; i += 1) {
      const { ms, value } = await timed(() => module.recall({ query: 'benchneedle preference number ' + (i % memoryCount), scopes: [scope], limit: 5, deep: true }, ctx('system')));
      if (value.reranked !== true) throw new Error('deep recall did not use the injected rerank port: ' + JSON.stringify({ reranked: value.reranked, degraded: value.degraded }));
      deepSamples.push(ms);
      deepChecked += 1;
    }
    report.memory.metrics.recallDeepRerank = stats(deepSamples);
    report.memory.checks = {
      autoRecallWithin800ms: report.memory.metrics.recallAuto.maxMs < 800,
      deepRecallWithin3000ms: report.memory.metrics.recallDeepRerank.maxMs < 3000,
      rerankCalls: rerankCalls.length, deepChecked,
      autoBudgetMs: 800, deepBudgetMs: 3000,
    };
  } finally {
    await module.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

// ---------- media ----------
{
  const workspace = mediaHarness.makeTempDir('dsh-t79-bench-media-ws-');
  const source = mediaHarness.copyFixture(workspace, 'tiny-2s.mkv', 'bench.mkv');
  const tools = mediaHarness.makeFakeTools();
  const attachments = mediaHarness.makeFakeAttachments({ 'bench-file': source });
  const llm = mediaHarness.makeFakeLlm({ 'fake-vision': ['text', 'image'] });
  const mounted = await mediaHarness.mountMedia({ tools, attachments, llm });
  const exec = mediaHarness.makeExec({ cwd: workspace, text: 'Please inspect the local file "' + source + '" for the benchmark.', model: 'fake-vision' });
  const tool = (name) => { const value = tools.get(name); if (!value) throw new Error('missing tool ' + name); return value; };
  try {
    const cold = await timed(() => tool('media_open').execute({ path: source }, exec));
    if (cold.value.ok !== true) throw new Error('cold media_open failed: ' + JSON.stringify(cold.value).slice(0, 500));
    const mediaId = cold.value.mediaId;
    report.media.coldOpen = +cold.ms.toFixed(3);
    report.media.workerSpawnIncludedInColdOpen = true;

    const warmOpen = [];
    for (let i = 0; i < MEDIA_ITERS; i += 1) {
      const { ms, value } = await timed(() => tool('media_open').execute({ path: source }, exec));
      if (value.ok !== true || value.mediaId !== mediaId) throw new Error('warm media_open failed');
      warmOpen.push(ms);
    }
    report.media.metrics.openExisting = stats(warmOpen);

    const overview = [];
    for (let i = 0; i < MEDIA_ITERS; i += 1) {
      const { ms, value } = await timed(() => tool('media_overview').execute({ mediaId, limit: 5 }, exec));
      if (value.ok !== true) throw new Error('media_overview failed: ' + JSON.stringify(value).slice(0, 300));
      overview.push(ms);
    }
    report.media.metrics.overview = stats(overview);

    const read = [];
    for (let i = 0; i < MEDIA_ITERS; i += 1) {
      const { ms, value } = await timed(() => tool('media_read').execute({ mediaId }, exec));
      if (value.ok !== true) throw new Error('media_read failed: ' + JSON.stringify(value).slice(0, 300));
      read.push(ms);
    }
    report.media.metrics.read = stats(read);

    const search = [];
    for (let i = 0; i < MEDIA_ITERS; i += 1) {
      const { ms, value } = await timed(() => tool('media_search').execute({ mediaId, query: 'activity', mode: 'lexical' }, exec));
      if (value.ok !== true) throw new Error('media_search failed: ' + JSON.stringify(value).slice(0, 300));
      search.push(ms);
    }
    report.media.metrics.searchLexical = stats(search);

    const inspect = [];
    let imageDelivery;
    for (let i = 0; i < MEDIA_ITERS; i += 1) {
      const { ms, value } = await timed(() => tool('media_inspect').execute({ mediaId, startMs: 0, endMs: 1000 }, exec));
      if (value.ok !== true) throw new Error('media_inspect failed: ' + JSON.stringify(value).slice(0, 300));
      inspect.push(ms);
      imageDelivery = value.imageDelivery;
    }
    report.media.metrics.inspectFrames = stats(inspect);
    report.media.imageDelivery = imageDelivery;
    report.media.checks = { allSamplesOk: true, savedImages: attachments.calls.length };
  } finally {
    await mounted.dispose();
    mounted.cleanup();
    mediaHarness.cleanupDir(workspace);
  }
}

const text = JSON.stringify(report, null, 2) + '\n';
if (outFile !== undefined) { mkdirSync(dirname(resolve(outFile)), { recursive: true }); writeFileSync(resolve(outFile), text); }
process.stdout.write(text);
if (!report.memory.checks.autoRecallWithin800ms || !report.memory.checks.deepRecallWithin3000ms) process.exitCode = 2;
