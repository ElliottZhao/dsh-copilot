#!/usr/bin/env node
/**
 * Pre-migration TS media baseline (H-07 / Spec #67 Round 4 W6).
 *
 * Runs the SAME workload as scripts/acceptance/bench-acceptance.mjs (media section) against the
 * legacy e67fd9c TypeScript MediaService: real ffprobe/ffmpeg production adapters inside the old
 * plugin, temp media store, fixture crates/dsh-copilot-media-worker/tests/fixtures/tiny-2s.mkv
 * (byte-identical fixture on both sides), deterministic host attachments/LLM doubles, 15 warm
 * iterations. The legacy harness is loaded from the e67fd9c worktree passed via --repo, so this
 * script never adds a legacy runtime path to the current package.
 *
 * Usage: node scripts/acceptance/bench-legacy-media.mjs --repo <path to e67fd9c worktree> --out <file> [--iters 15]
 * It can also run under the DSH Electron Node runtime with ELECTRON_RUN_AS_NODE=1.
 */
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { availableParallelism, cpus, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..', '..');

function argValue(name, fallback) {
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] !== undefined ? process.argv[index + 1] : fallback;
}
const legacyRepo = argValue('--repo', undefined);
if (legacyRepo === undefined) {
  process.stderr.write('--repo <e67fd9c worktree> is required\n');
  process.exit(2);
}
const outFile = argValue('--out', undefined);
const MEDIA_ITERS = Number(argValue('--iters', '15'));
const legacyRepoAbs = resolve(legacyRepo);
const harness = await import(pathToFileURL(resolve(legacyRepoAbs, 'packages/media/test-support/harness.mjs')).href);
const fixture = resolve(repoRoot, 'crates/dsh-copilot-media-worker/tests/fixtures/tiny-2s.mkv');
const fixtureBytes = readFileSync(fixture);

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
  kind: 'pre-migration-baseline-legacy-ts',
  sourceCommit: 'e67fd9cd8a4d3c50caa537df4763e9905cfeedd9',
  runtime: { node: process.versions.node, electron: process.versions.electron ?? null, napi: process.versions.napi, platform: process.platform, arch: process.arch, cpus: availableParallelism?.() ?? cpus().length, cpuModel: cpus()[0]?.model ?? null },
  fixture: { name: 'tiny-2s.mkv', bytes: fixtureBytes.byteLength, sha256: createHash('sha256').update(fixtureBytes).digest('hex') },
  note: 'Pre-migration legacy TS MediaService (e67fd9c) through its own harness; same fixture, 15 warm iterations and same five tool operations as bench-acceptance.mjs media section. Host attachments/LLM are deterministic doubles; ffprobe/ffmpeg are the real sidecars discovered from PATH.',
  media: { iterations: MEDIA_ITERS, metrics: {}, checks: {} },
};

{
  const workspace = harness.makeTempDir('dsh-t79-bench-media-ws-');
  mkdirSync(workspace, { recursive: true });
  const source = join(workspace, 'bench.mkv');
  copyFileSync(fixture, source);
  const tools = harness.makeFakeTools();
  const attachments = harness.makeFakeAttachments({ 'bench-file': source });
  const llm = harness.makeFakeLlm({ 'fake-vision': ['text', 'image'] });
  const mounted = await harness.mountMedia({ tools, attachments, llm });
  const exec = harness.makeExec({ cwd: workspace, text: 'Please inspect the local file "' + source + '" for the benchmark.', model: 'fake-vision' });
  const tool = (name) => { const value = tools.get(name); if (!value) throw new Error('missing tool ' + name); return value; };
  try {
    const cold = await timed(() => tool('media_open').execute({ path: source }, exec));
    if (cold.value.ok !== true) throw new Error('cold media_open failed: ' + JSON.stringify(cold.value).slice(0, 500));
    const mediaId = cold.value.mediaId;
    report.media.coldOpen = +cold.ms.toFixed(3);
    report.media.workerSpawnIncludedInColdOpen = false;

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
    report.media.checks = { allSamplesOk: true, savedImages: attachments.images.size };
  } finally {
    await mounted.dispose();
    mounted.cleanup();
    harness.cleanupDir(workspace);
  }
}

const text = JSON.stringify(report, null, 2) + '\n';
if (outFile !== undefined) { mkdirSync(dirname(resolve(outFile)), { recursive: true }); writeFileSync(resolve(outFile), text); }
process.stdout.write(text);