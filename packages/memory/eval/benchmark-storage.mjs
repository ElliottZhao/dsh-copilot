#!/usr/bin/env node
/**
 * Larger-dataset storage benchmark: thousands of commitments/vectors, dense explicit graph,
 * full index rebuild, export/import into a fresh home and cold reopen. Reports timing, memory
 * and on-disk sizes only (no memory/query content or paths). Timings are informational numbers,
 * never pass/fail thresholds; correctness booleans gate the exit code.
 */
import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { hostIssuedCaller } from '../dist/caller.js';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import {
  createDeterministicIds, createManualClock, mountEvalMemory, withOfflineNetworkGuard,
} from './lib/doubles.mjs';

export const STORAGE_BENCHMARK_DEFAULTS = Object.freeze({
  commitments: 2000,
  dimension: 1024,
  relations: 6000,
  queries: 24,
  warmupQueries: 4,
});

const DATASET_MARKER = 'STORAGE_BENCH_PRIVATE_DATASET_MARKER_7f1c';
const TOPICS = [
  'sqlite wal checkpoint storage benchmark',
  'memory vector index rebuild scale',
  'graph relation dense benchmark',
  'export import cold reopen scale',
];
const MOUNT_CONFIG = Object.freeze({
  recallEnabled: false, captureEnabled: false, embeddingEnabled: false, rerankEnabled: false,
  externalInference: false, busyTimeoutMs: 10000,
});

function round3(value) { return Math.round(value * 1000) / 1000; }
function percentile(sorted, fraction) {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1));
  return sorted[index];
}
function summarize(samples) {
  const sorted = [...samples].sort((left, right) => left - right);
  const total = samples.reduce((sum, value) => sum + value, 0);
  return {
    samples: samples.length,
    meanMs: round3(samples.length === 0 ? 0 : total / samples.length),
    p50Ms: round3(percentile(sorted, 0.5)),
    p95Ms: round3(percentile(sorted, 0.95)),
    p99Ms: round3(percentile(sorted, 0.99)),
    minMs: round3(sorted[0] ?? 0),
    maxMs: round3(sorted.at(-1) ?? 0),
  };
}
function directorySizes(home) {
  const dir = join(home, 'data', 'dsh-copilot-memory');
  const size = (name) => {
    const path = join(dir, name);
    try { return existsSync(path) ? statSync(path).size : 0; } catch { return 0; }
  };
  const databaseBytes = size('memory.sqlite');
  const walBytes = size('memory.sqlite-wal');
  const shmBytes = size('memory.sqlite-shm');
  return { databaseBytes, walBytes, shmBytes, totalBytes: databaseBytes + walBytes + shmBytes };
}
function memorySnapshot() {
  const usage = process.memoryUsage();
  return {
    rssBytes: usage.rss, heapUsedBytes: usage.heapUsed, heapTotalBytes: usage.heapTotal,
    externalBytes: usage.external, arrayBuffersBytes: usage.arrayBuffers,
  };
}
function contentFor(index) {
  return `storage benchmark record ${index} ${TOPICS[index % TOPICS.length]} ${DATASET_MARKER} durable local note for scale validation`;
}
function vectorFor(text, dimension) {
  let hash = 2166136261;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  const seed = (hash >>> 0) % 997;
  return Array.from({ length: dimension }, (_value, axis) => Math.sin(seed + axis * 0.013));
}

export async function runStorageBenchmark(overrides = {}) {
  const options = { ...STORAGE_BENCHMARK_DEFAULTS, ...overrides };
  const homes = [];
  const active = new Set();
  const sourceHome = join(absoluteTempRoot(), 'dsh-memory-storage-bench-source-' + process.pid + '-' + Date.now());
  mkdirSync(sourceHome, { recursive: true });
  homes.push(sourceHome);
  const importHome = sourceHome + '-import';
  mkdirSync(importHome, { recursive: true });
  homes.push(importHome);

  const mount = async (home) => {
    const mounted = await mountEvalMemory({
      home, config: { ...MOUNT_CONFIG }, clock: createManualClock('2026-06-01T00:00:00.000Z'), idGenerator: createDeterministicIds(),
    });
    active.add(mounted);
    return mounted;
  };
  const dispose = async (mounted) => {
    active.delete(mounted);
    await mounted.dispose();
  };
  const report = {
    workload: {
      commitments: options.commitments, dimension: options.dimension, relations: options.relations,
      queries: options.queries, warmupQueries: options.warmupQueries,
      note: 'Synthetic deterministic local workloads; timings include SQLite FTS5/vec0/graph and JS embedding-vector generation. No real network or model inference.',
    },
    runtime: {
      platform: process.platform, arch: process.arch, nodeVersion: process.version,
      memoryUsageStart: memorySnapshot(),
    },
    correctness: {},
  };
  try {
    const caller = hostIssuedCaller({ userId: 'owner', sessionId: 'storage-bench' });
    const source = await mount(sourceHome);
    const service = source.service;
    const ids = [];
    const writeSamples = [];
    const writeStart = performance.now();
    for (let index = 0; index < options.commitments; index += 1) {
      const started = performance.now();
      const record = await service.rememberCandidate({ kind: index % 4 === 0 ? 'preference' : index % 4 === 1 ? 'constraint' : 'fact', content: contentFor(index), scope: 'user' }, caller);
      writeSamples.push(performance.now() - started);
      if (!record.accepted) throw new Error('storage benchmark candidate rejected at index ' + index);
      ids.push(record.record.id);
    }
    const seedWritesMs = performance.now() - writeStart;
    const confirmSamples = [];
    const confirmStart = performance.now();
    for (const id of ids) {
      const started = performance.now();
      const confirmed = await service.confirm(id, 'storage benchmark active fixture', caller, 'user');
      confirmSamples.push(performance.now() - started);
      if (!confirmed.ok) throw new Error('storage benchmark confirmation failed');
    }
    const confirmMs = performance.now() - confirmStart;
    report.seeding = {
      candidateWrite: { totalMs: round3(seedWritesMs), ...summarize(writeSamples) },
      confirm: { totalMs: round3(confirmMs), ...summarize(confirmSamples) },
      sizesAfterSeed: directorySizes(sourceHome),
      memoryAfterSeed: memorySnapshot(),
    };

    const pairs = [];
    for (let offset = 1; offset < options.commitments && pairs.length < options.relations; offset += 1) {
      for (let index = 0; index < options.commitments && pairs.length < options.relations; index += 1) {
        pairs.push([index, (index + offset) % options.commitments]);
      }
    }
    const relationStart = performance.now();
    for (let index = 0; index < pairs.length; index += 1) {
      const [from, to] = pairs[index];
      await service.relate({ fromId: ids[from], relation: 'references', toId: ids[to], weight: 1 + (index % 5) / 10 }, caller);
    }
    const relationMs = performance.now() - relationStart;
    const graphEdgesAfterRelate = service.getStatus().retrieval.graph.edges;
    report.graph = {
      explicitRelations: pairs.length, relationWriteMs: round3(relationMs), derivedEdges: graphEdgesAfterRelate,
      sizesAfterRelations: directorySizes(sourceHome),
    };

    let embeddingBatches = 0;
    const provider = {
      model: 'storage-bench-embed-v1-' + options.dimension, dimension: options.dimension,
      async embed(texts) { embeddingBatches += 1; return texts.map((text) => vectorFor(text, options.dimension)); },
    };
    const vectorSyncStart = performance.now();
    await service.setEmbeddingProvider(provider);
    await service.whenIdle();
    const initialVectorSyncMs = performance.now() - vectorSyncStart;
    const statusAfterVectors = service.getStatus();
    report.vectors = {
      initialSyncMs: round3(initialVectorSyncMs), embeddingBatches,
      fresh: statusAfterVectors.retrieval.vectors.fresh, pending: statusAfterVectors.retrieval.vectors.pending,
      stale: statusAfterVectors.retrieval.vectors.stale, sizesAfterSync: directorySizes(sourceHome),
    };
    if (report.vectors.fresh !== options.commitments || report.vectors.pending !== 0) throw new Error('vector sync incomplete');

    const rebuildStart = performance.now();
    const rebuild = await service.rebuildRetrievalIndex();
    const rebuildMs = performance.now() - rebuildStart;
    report.fullRebuild = {
      totalMs: round3(rebuildMs), embeddingBatches,
      ftsOk: rebuild.fts.ok, ftsIndexed: rebuild.fts.indexed,
      graphOk: rebuild.graph.ok, graphEdges: rebuild.graph.edges,
      vectorsOk: rebuild.vectors.ok, vectorsIndexed: rebuild.vectors.indexed,
      ledgerIntact: rebuild.ledgerIntact, sizesAfterRebuild: directorySizes(sourceHome),
      memoryAfterRebuild: memorySnapshot(),
    };
    if (!rebuild.fts.ok || !rebuild.graph.ok || !rebuild.vectors.ok || !rebuild.ledgerIntact) throw new Error('full rebuild failed');

    const lexicalSamples = [];
    const hybridSamples = [];
    const totalQueries = options.warmupQueries + options.queries;
    for (let index = 0; index < totalQueries; index += 1) {
      const query = TOPICS[index % TOPICS.length] + ' record ' + ((index * 53) % options.commitments);
      const lexicalStart = performance.now();
      const lexical = await service.search({ query, scope: 'user', limit: 5, localOnly: true }, caller);
      const lexicalMs = performance.now() - lexicalStart;
      const hybridStart = performance.now();
      const hybrid = await service.search({ query, scope: 'user', limit: 5 }, caller);
      const hybridMs = performance.now() - hybridStart;
      if (lexical.items.length === 0 || hybrid.items.length === 0) throw new Error('storage benchmark query returned no items');
      if (index >= options.warmupQueries) { lexicalSamples.push(lexicalMs); hybridSamples.push(hybridMs); }
    }
    report.search = {
      lexicalLocal: summarize(lexicalSamples), hybridWithVector: summarize(hybridSamples),
      embeddingBatchesDuringQueries: embeddingBatches,
      memoryAfterQueries: memorySnapshot(),
    };

    const exportStart = performance.now();
    const payload = await service.exportMemories();
    const exportMs = performance.now() - exportStart;
    const serializedExport = JSON.stringify(payload);
    report.export = {
      elapsedMs: round3(exportMs), jsonBytes: Buffer.byteLength(serializedExport, 'utf8'),
      commitments: payload.commitments.length, evidence: payload.evidence.length,
      revisions: payload.revisions.length, relations: payload.relations.length,
      sizesAfterExport: directorySizes(sourceHome), memoryAfterExport: memorySnapshot(),
    };

    const maintenance = await service.runStorageMaintenance({ compact: true });
    report.maintenance = {
      compacted: maintenance.compacted, busy: maintenance.busy, durationMs: maintenance.durationMs,
      databaseBytesBefore: maintenance.databaseBytesBefore, databaseBytesAfter: maintenance.databaseBytesAfter,
      walBytesBefore: maintenance.walBytesBefore, walBytesAfter: maintenance.walBytesAfter,
      totalBytesBefore: maintenance.databaseBytesBefore + maintenance.walBytesBefore,
      totalBytesAfter: maintenance.databaseBytesAfter + maintenance.walBytesAfter,
      freelistPagesBefore: maintenance.freelistPagesBefore, freelistPagesAfter: maintenance.freelistPagesAfter,
      warnings: maintenance.warnings, sizesAfterMaintenance: directorySizes(sourceHome),
    };
    const sourceVerifyStart = performance.now();
    const sourceVerify = await service.verifyRetrievalConsistency();
    const sourceVerifyMs = performance.now() - sourceVerifyStart;
    report.sourceConsistency = { ok: sourceVerify.ok, issues: sourceVerify.issues, verifyMs: round3(sourceVerifyMs) };
    report.correctness.sourceConsistent = sourceVerify.ok;
    await dispose(source);
    report.sourceClosedSizes = directorySizes(sourceHome);

    const importMounted = await mount(importHome);
    let importResult;
    let importElapsedMs;
    let importStatus;
    let importSizes;
    try {
      const importStart = performance.now();
      importResult = await importMounted.service.importMemories(payload);
      importElapsedMs = performance.now() - importStart;
      await importMounted.service.whenIdle();
      importStatus = importMounted.service.getStatus();
      importSizes = directorySizes(importHome);
    } finally { await dispose(importMounted); }
    const importVerify = await (async () => {
      const verifyMounted = await mount(importHome);
      try { return await verifyMounted.service.verifyRetrievalConsistency(); } finally { await dispose(verifyMounted); }
    })();
    report.import = {
      elapsedMs: round3(importElapsedMs), ok: importResult.ok === true, code: importResult.code ?? null,
      imported: importResult.imported ?? null, sourceSchemaVersion: importResult.sourceSchemaVersion ?? null,
      ftsIndexedAfter: importStatus?.retrieval.fts.indexed ?? 0, graphEdgesAfter: importStatus?.retrieval.graph.edges ?? 0,
      totalAfter: importStatus?.counts.total ?? 0, sizesAfterImport: importSizes, memoryAfterImport: memorySnapshot(),
      consistencyOk: importVerify.ok, consistencyIssues: importVerify.issues,
    };
    report.correctness.importRoundtrip = importResult.ok === true
      && report.import.totalAfter === options.commitments
      && report.import.ftsIndexedAfter === options.commitments
      && importVerify.ok === true;

    const coldMountStart = performance.now();
    const cold = await mount(sourceHome);
    const coldMountMs = performance.now() - coldMountStart;
    try {
      const coldStatus = cold.service.getStatus();
      const coldLexicalStart = performance.now();
      const coldLexical = await cold.service.search({ query: TOPICS[0], scope: 'user', limit: 5, localOnly: true }, caller);
      const coldLexicalMs = performance.now() - coldLexicalStart;
      const coldProviderStart = performance.now();
      await cold.service.setEmbeddingProvider({
        model: provider.model, dimension: provider.dimension,
        async embed(texts) { return texts.map((text) => vectorFor(text, options.dimension)); },
      });
      await cold.service.whenIdle();
      const coldProviderMs = performance.now() - coldProviderStart;
      const coldAfterProviderStatus = cold.service.getStatus();
      const coldHybridStart = performance.now();
      const coldHybrid = await cold.service.search({ query: TOPICS[1], scope: 'user', limit: 5 }, caller);
      const coldHybridMs = performance.now() - coldHybridStart;
      const coldVerifyStart = performance.now();
      const coldVerify = await cold.service.verifyRetrievalConsistency();
      const coldVerifyMs = performance.now() - coldVerifyStart;
      report.coldReopen = {
        mountMs: round3(coldMountMs), firstLexicalSearchMs: round3(coldLexicalMs),
        setProviderMs: round3(coldProviderMs), firstHybridSearchMs: round3(coldHybridMs),
        verifyMs: round3(coldVerifyMs),
        counts: coldStatus.counts, ftsIndexed: coldStatus.retrieval.fts.indexed,
        vectorsFresh: coldAfterProviderStatus.retrieval.vectors.fresh,
        vectorsActive: coldAfterProviderStatus.retrieval.vectors.active,
        graphEdges: coldStatus.retrieval.graph.edges,
        lexicalHasItems: coldLexical.items.length > 0, hybridHasItems: coldHybrid.items.length > 0,
        consistencyOk: coldVerify.ok, consistencyIssues: coldVerify.issues,
        sizes: directorySizes(sourceHome), memoryAfterColdReopen: memorySnapshot(),
      };
      report.correctness.coldReopen = coldVerify.ok === true
        && coldStatus.counts.total === options.commitments
        && coldStatus.retrieval.fts.indexed === options.commitments
        && coldAfterProviderStatus.retrieval.vectors.fresh === options.commitments
        && coldLexical.items.length > 0 && coldHybrid.items.length > 0;
    } finally { await dispose(cold); }
    const resource = process.resourceUsage();
    report.runtime.maxRssKb = resource.maxRSS ?? 0;
    report.correctness.vectorsComplete = report.vectors.fresh === options.commitments && report.vectors.pending === 0;
    report.correctness.rebuildComplete = report.fullRebuild.ftsIndexed === options.commitments
      && report.fullRebuild.vectorsIndexed === options.commitments;
    report.correctness.maintenanceCompacted = maintenance.compacted === true && maintenance.busy === false;
    report.correctness.ok = Boolean(report.correctness.sourceConsistent && report.correctness.importRoundtrip
      && report.correctness.coldReopen && report.correctness.vectorsComplete && report.correctness.rebuildComplete
      && report.correctness.maintenanceCompacted);
  } finally {
    for (const mounted of [...active].reverse()) { try { await mounted.dispose(); } catch { /* best effort */ } }
    for (const home of homes) { try { rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* temp cleanup */ } }
  }
  return report;
}

function absoluteTempRoot() {
  // Local import avoids exposing temp paths while keeping every dataset under the OS temp directory.
  return process.env.TMPDIR || process.env.TEMP || process.env.TMP || '/tmp';
}

function parseNumber(flag, value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) { process.stderr.write(`${flag} requires a finite number\n`); process.exit(2); }
  return Math.trunc(parsed);
}
function parseArgs(argv) {
  const options = {};
  let json = false;
  let reportPath;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--') continue;
    else if (arg === '--json') json = true;
    else if (arg === '--report') reportPath = argv[++index];
    else if (arg === '--commitments') options.commitments = parseNumber(arg, argv[++index]);
    else if (arg === '--dimension') options.dimension = parseNumber(arg, argv[++index]);
    else if (arg === '--relations') options.relations = parseNumber(arg, argv[++index]);
    else if (arg === '--queries') options.queries = parseNumber(arg, argv[++index]);
    else if (arg === '--warmup') options.warmupQueries = parseNumber(arg, argv[++index]);
    else if (arg === '--help' || arg === '-h') {
      process.stdout.write([
        'Usage: node eval/benchmark-storage.mjs [options]',
        `Defaults: commitments=${STORAGE_BENCHMARK_DEFAULTS.commitments} dimension=${STORAGE_BENCHMARK_DEFAULTS.dimension} relations=${STORAGE_BENCHMARK_DEFAULTS.relations} queries=${STORAGE_BENCHMARK_DEFAULTS.queries} warmup=${STORAGE_BENCHMARK_DEFAULTS.warmupQueries}`,
        'Options: --commitments N --dimension N --relations N --queries N --warmup N --json --report <path>',
        ''].join('\n'));
      process.exit(0);
    } else { process.stderr.write(`unknown argument: ${arg}\n`); process.exit(2); }
  }
  return { options, json, reportPath };
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  const { options, json, reportPath } = parseArgs(process.argv.slice(2));
  if (!Number.isInteger(options.commitments ?? STORAGE_BENCHMARK_DEFAULTS.commitments) || (options.commitments ?? STORAGE_BENCHMARK_DEFAULTS.commitments) < 8) throw new Error('commitments must be an integer >= 8');
  if ((options.dimension ?? STORAGE_BENCHMARK_DEFAULTS.dimension) < 1 || (options.dimension ?? STORAGE_BENCHMARK_DEFAULTS.dimension) > 4096) throw new Error('dimension must be 1..4096');
  if ((options.relations ?? STORAGE_BENCHMARK_DEFAULTS.relations) < 0) throw new Error('relations must be >= 0');
  if ((options.queries ?? STORAGE_BENCHMARK_DEFAULTS.queries) < 1 || (options.warmupQueries ?? STORAGE_BENCHMARK_DEFAULTS.warmupQueries) < 0) throw new Error('queries must be >= 1 and warmup >= 0');
  const guarded = await withOfflineNetworkGuard(() => runStorageBenchmark(options));
  const report = guarded.result;
  report.offline = { networkAttempts: guarded.networkAttempts };
  const serialized = JSON.stringify(report);
  const markerFree = !serialized.includes(DATASET_MARKER);
  report.privacy = { contentFree: markerFree && !serialized.includes('storage benchmark record') };
  report.runtime.memoryUsageEnd = memorySnapshot();
  if (reportPath !== undefined) {
    const target = resolve(reportPath);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, JSON.stringify(report, null, 2) + '\n');
  }
  if (json) process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  else {
    process.stdout.write(`storage benchmark commitments=${report.workload.commitments} dimension=${report.workload.dimension} relations=${report.workload.relations}\n`);
    process.stdout.write(`fullRebuildMs=${report.fullRebuild.totalMs} exportMs=${report.export.elapsedMs} importMs=${report.import.elapsedMs} coldMountMs=${report.coldReopen.mountMs}\n`);
    process.stdout.write(`databaseBytes=${report.maintenance.sizesAfterMaintenance.databaseBytes} exportJsonBytes=${report.export.jsonBytes} maxRssKb=${report.runtime.maxRssKb} correctness=${report.correctness.ok}\n`);
  }
  if (reportPath !== undefined) process.stderr.write(`report written: ${resolve(reportPath)}\n`);
  process.exit(report.correctness.ok && report.privacy.contentFree && report.offline.networkAttempts === 0 ? 0 : 1);
}
