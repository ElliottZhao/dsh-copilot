import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ledgerFileForHome, openRawDb } from '../test-support/db-faults.mjs';
import { resolveMemoryConfig } from '../dist/contracts.js';
import { MemoryLedger } from '../dist/ledger.js';
import { MemoryService } from '../dist/service.js';
import {
  cleanupHome, makeFakeCredentials, makeFakeSkills, makeFakeTools, makeTempHome, mountMemory, withEnv, hostCaller, ownerViewFor } from '../test-support/harness.mjs';

/** Scan every regular file in the plugin-owned data directory (SQLite, WAL, SHM and any plugin copy). */
function scanOwnedFiles(home, marker) {
  const dir = join(home, 'data', 'dsh-copilot-memory');
  const needle = Buffer.from(marker, 'utf8');
  const out = [];
  const walk = (path, relative) => {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const full = join(path, entry.name);
      const rel = relative === '' ? entry.name : relative + '/' + entry.name;
      if (entry.isDirectory()) { walk(full, rel); continue; }
      if (!entry.isFile()) continue;
      const bytes = readFileSync(full);
      out.push({ name: rel, size: bytes.length, containsMarker: bytes.includes(needle) });
    }
  };
  if (existsSync(dir)) walk(dir, '');
  return out;
}

function fileSize(home, name) {
  const path = join(home, 'data', 'dsh-copilot-memory', name);
  return existsSync(path) ? statSync(path).size : 0;
}

function mountedConfig(config = {}) {
  return { config, tools: makeFakeTools(), skills: makeFakeSkills(), credentials: makeFakeCredentials() };
}

const testDir = join(fileURLToPath(new URL('.', import.meta.url)));
const preloadPath = join(testDir, '..', 'test-support', 'sqlite-backend-preload.cjs');
const fallbackWorkerPath = join(testDir, '..', 'test-support', 'storage-fallback-worker.mjs');
const concurrencyWorkerPath = join(testDir, '..', 'test-support', 'storage-concurrency-worker.mjs');
const dllLifecycleScriptPath = join(testDir, '..', 'eval', 'verify-dll-lifecycle.mjs');
const storageBenchmarkScriptPath = join(testDir, '..', 'eval', 'benchmark-storage.mjs');

function delay(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

async function withTimeout(promise, ms, label) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(label + ' timed out after ' + ms + 'ms')), ms); }),
    ]);
  } finally { clearTimeout(timer); }
}

function runStorageWorker(home, disable, args) {
  const result = spawnSync(process.execPath, ['--require', preloadPath, fallbackWorkerPath], {
    encoding: 'utf8',
    timeout: 30000,
    env: {
      ...process.env,
      DSH_HOME: home,
      DSH_MEMORY_TEST_DISABLE_SQLITE: disable,
      STORAGE_WORKER_ARGS: JSON.stringify(args),
    },
  });
  assert.equal(result.error, undefined, 'worker failed to start: ' + String(result.error));
  const line = result.stdout.split(/\r?\n/u).find((entry) => entry.startsWith('STORAGE_WORKER_RESULT:'));
  assert.ok(line, 'worker result missing; stdout=' + result.stdout.slice(-2000) + ' stderr=' + result.stderr.slice(-2000));
  return { status: result.status, parsed: JSON.parse(line.slice('STORAGE_WORKER_RESULT:'.length)), stdout: result.stdout, stderr: result.stderr };
}

function spawnConcurrencyWorker(home, args) {
  const child = spawn(process.execPath, ['--require', preloadPath, concurrencyWorkerPath], {
    env: {
      ...process.env,
      DSH_HOME: home,
      DSH_MEMORY_TEST_DISABLE_SQLITE: '',
      STORAGE_CONCURRENCY_ARGS: JSON.stringify(args),
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const state = { stdout: '', stderr: '', ready: false };
  let resolveReady;
  let rejectReady;
  const ready = new Promise((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    state.stdout += chunk;
    if (!state.ready && state.stdout.includes('STORAGE_WORKER_READY')) { state.ready = true; resolveReady(); }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { state.stderr += chunk; });
  const done = new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code, signal) => {
      if (!state.ready) rejectReady(new Error('worker exited before READY (code=' + code + '): ' + state.stdout + state.stderr));
      resolve({ code, signal, stdout: state.stdout, stderr: state.stderr });
    });
  });
  return { child, ready, done };
}

function parseConcurrencyResult(run) {
  const line = run.stdout.split(/\r?\n/u).find((entry) => entry.startsWith('STORAGE_CONCURRENCY_RESULT:'));
  assert.ok(line, 'concurrency result missing; stdout=' + run.stdout.slice(-1500) + ' stderr=' + run.stderr.slice(-1500));
  return JSON.parse(line.slice('STORAGE_CONCURRENCY_RESULT:'.length));
}

test('hard delete overwrites user content in plugin-owned SQLite files, truncates WAL, and explicit maintenance compacts while keeping survivors reopenable', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    let mounted = await mountMemory(mountedConfig());
    let { service } = mounted;
    const caller = hostCaller({ userId: 'owner', sessionId: 'storage-delete' });
    const marker = 'ZEBRA_DELETE_CANARY_9f3a7c2e_ERASE';
    const keeperMarker = 'KEEPER_SURVIVOR_CANARY_7b1d';
    const provider = { model: 'storage-hardening-embed', dimension: 4, async embed(texts) { return texts.map(() => [1, 0, 0, 0]); } };
    assert.equal(service.getStatus().storage.secureDelete, true);
    assert.equal(service.getStatus().storage.backend, 'node:sqlite');
    const keeper = await service.rememberCandidate({ kind: 'fact', content: keeperMarker + ' survivor stays searchable', scope: 'user' }, caller);
    const target = await service.rememberCandidate({ kind: 'fact', content: marker + ' erasure target with searchable words', scope: 'user' }, caller);
    assert.equal(keeper.accepted && target.accepted, true);
    // Add unrelated rows, then delete most of them so full compaction has free pages to release.
    const fillerIds = [];
    for (let i = 0; i < 90; i += 1) {
      const filler = await service.rememberCandidate({ kind: 'fact', content: 'filler row ' + i + ' ' + 'z'.repeat(320), scope: 'user' }, caller);
      assert.equal(filler.accepted, true);
      fillerIds.push(filler.record.id);
    }
    await service.setEmbeddingProvider(provider);
    await service.whenIdle();
    assert.ok(service.listVectorMetadata().some((entry) => entry.commitmentId === target.record.id), 'target has a vec0 row before deletion');
    const beforeDelete = scanOwnedFiles(home, marker);
    assert.ok(beforeDelete.some((file) => file.containsMarker), 'positive control: marker exists before hard delete');

    const deletion = await ownerViewFor(service).forgetForOwnerConsole(target.record.id, 'security erasure request');
    assert.equal(deletion.ok && deletion.deleted, true);
    assert.equal(deletion.warnings?.includes('wal-checkpoint-busy') ?? false, false);
    assert.equal(deletion.warnings?.includes('wal-checkpoint-failed') ?? false, false);
    const statusAfterDelete = service.getStatus();
    assert.ok(statusAfterDelete.storage.checkpointCount >= 1, 'hard delete performs a WAL checkpoint');
    assert.equal(statusAfterDelete.storage.lastCheckpointBusy, false);
    const afterDelete = scanOwnedFiles(home, marker);
    assert.deepEqual(afterDelete.filter((file) => file.containsMarker), [], 'no plugin-owned file retains the deleted marker: ' + JSON.stringify(afterDelete));
    assert.equal(fileSize(home, 'memory.sqlite-wal'), 0, 'the checkpoint truncates the WAL after hard delete');

    // Remove most fillers so VACUUM has real free pages/file growth to reclaim.
    for (const id of fillerIds.slice(0, 75)) {
      const removed = await ownerViewFor(service).forgetForOwnerConsole(id, 'bulk cleanup');
      assert.equal(removed.ok && removed.deleted, true);
    }

    const beforeMaintenance = service.getStatus();
    const maintenance = await service.runStorageMaintenance({ compact: true });
    assert.equal(maintenance.compacted, true);
    assert.equal(maintenance.busy, false);
    assert.equal(maintenance.walBytesAfter, 0);
    assert.equal(maintenance.freelistPagesAfter, 0, 'VACUUM returns free pages to the filesystem');
    assert.ok(maintenance.freelistPagesBefore >= 1, 'the deleted rows left reusable free pages for compaction');
    assert.ok(maintenance.databaseBytesAfter <= maintenance.databaseBytesBefore);
    assert.ok(maintenance.databaseBytesAfter < maintenance.databaseBytesBefore, 'compaction shrinks the database file after bulk deletion');
    assert.equal(maintenance.warnings.includes('vacuum-failed'), false);
    assert.ok(beforeMaintenance.storage.checkpointCount >= 1);
    const afterMaintenance = scanOwnedFiles(home, marker);
    assert.deepEqual(afterMaintenance.filter((file) => file.containsMarker), [], 'maintenance leaves no deleted marker behind');
    await mounted.dispose();
    assert.deepEqual(scanOwnedFiles(home, marker).filter((file) => file.containsMarker), [], 'closed files still contain no deleted marker');

    mounted = await mountMemory(mountedConfig());
    service = mounted.service;
    assert.equal(service.getStatus().storage.secureDelete, true);
    assert.equal(service.getStatus().storage.backend, 'node:sqlite');
    const reopenedTarget = await service.search({ query: marker, scope: 'user', includeHistory: true }, caller);
    assert.equal(reopenedTarget.items.some((item) => item.id === target.record.id || item.content.includes(marker)), false);
    const reopenedKeeper = await service.search({ query: keeperMarker, scope: 'user' }, caller);
    assert.equal(reopenedKeeper.items.some((item) => item.id === keeper.record.id && item.content.includes(keeperMarker)), true);
    const consistency = await service.verifyRetrievalConsistency();
    assert.equal(consistency.ok, true, JSON.stringify(consistency.issues));
    await mounted.dispose();
  } finally {
    restore();
    cleanupHome(home);
  }
});

test('runtime falls back to optional better-sqlite3 when node:sqlite cannot load, keeps full indexes/deletion, and degrades cleanly when neither driver is installed', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const marker = 'FALLBACK_NODE_SQLITE_CANARY_5d2c';
    const keeper = 'FALLBACK_KEEPER_CANARY_8a4f';
    const fallback = runStorageWorker(home, 'node:sqlite', { marker, keeper });
    assert.equal(fallback.status, 0, fallback.stdout + fallback.stderr);
    assert.equal(fallback.parsed.fatal, null);
    assert.equal(fallback.parsed.backend, 'better-sqlite3');
    assert.equal(fallback.parsed.secureDelete, true);
    assert.equal(fallback.parsed.ftsAvailable, true);
    assert.equal(fallback.parsed.vectorAvailable, true);
    assert.ok(fallback.parsed.freshVectors >= 2, 'both vectors were written through the fallback adapter');
    assert.equal(fallback.parsed.searchHit, true);
    assert.equal(fallback.parsed.exportContainsTarget, true);
    assert.equal(fallback.parsed.deletion.ok, true);
    assert.equal(fallback.parsed.deletion.deleted, true);
    assert.deepEqual(fallback.parsed.deletion.warnings, []);
    assert.equal(fallback.parsed.afterDeleteHit, false);
    assert.equal(fallback.parsed.maintenance.compacted, true);
    assert.equal(fallback.parsed.maintenance.busy, false);
    assert.deepEqual(fallback.parsed.maintenance.warnings, []);
    assert.equal(fallback.parsed.maintenance.walBytesAfter, 0);
    assert.equal(fallback.parsed.maintenance.freelistPagesAfter, 0);
    assert.deepEqual(fallback.parsed.markerFilesWhileOpen, [], 'fallback secure_delete + checkpoint leaves no marker in plugin files');
    assert.equal(fallback.parsed.walBytesWhileOpen, 0);
    assert.deepEqual(scanOwnedFiles(home, marker).filter((file) => file.containsMarker), [], 'closed fallback files contain no marker');

    // The same ledger is readable by the primary node:sqlite driver after a fallback writer exits.
    const mounted = await mountMemory(mountedConfig());
    try {
      const { service } = mounted;
      const caller = hostCaller({ userId: 'owner', sessionId: 'fallback-reopen' });
      assert.equal(service.getStatus().storage.backend, 'node:sqlite');
      const survivor = await service.search({ query: keeper, scope: 'user' }, caller);
      assert.equal(survivor.items.some((item) => item.id === fallback.parsed.survivorId), true);
      const gone = await service.search({ query: marker, scope: 'user', includeHistory: true }, caller);
      assert.equal(gone.items.some((item) => item.content.includes(marker)), false);
      const consistency = await service.verifyRetrievalConsistency();
      assert.equal(consistency.ok, true, JSON.stringify(consistency.issues));
    } finally {
      await mounted.dispose();
    }
  } finally {
    restore();
    cleanupHome(home);
  }

  const degradedHome = makeTempHome();
  const restoreDegraded = withEnv(degradedHome);
  try {
    const degraded = runStorageWorker(degradedHome, 'node:sqlite,better-sqlite3', { mode: 'degraded', marker: 'DEGRADED_SHOULD_NOT_BE_WRITTEN' });
    assert.equal(degraded.status, 0, degraded.stdout + degraded.stderr);
    assert.equal(degraded.parsed.fatal, null, 'plugin still loads when neither SQLite driver is available');
    assert.equal(degraded.parsed.backend, 'unavailable');
    assert.equal(degraded.parsed.ready, false);
    assert.equal(degraded.parsed.failureCode, 'MEMORY_LEDGER_UNAVAILABLE');
    assert.ok(degraded.parsed.degraded.includes('ledger-unavailable'));
    assert.equal(degraded.parsed.writeCode, 'MEMORY_LEDGER_UNAVAILABLE');
  } finally {
    restoreDegraded();
    cleanupHome(degradedHome);
  }
});

test('retention excerpt expiry checkpoints the WAL so cleared evidence is not left in plugin-owned files', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  const ledger = new MemoryLedger(ledgerFileForHome(home));
  let now = Date.parse('2026-06-01T00:00:00.000Z');
  const service = new MemoryService(ledger, resolveMemoryConfig({ candidateRetentionDays: 0, evidenceRetentionDays: 1 }), { clock: () => new Date(now) });
  try {
    const marker = 'RETENTION_WAL_EXCERPT_CANARY_3a8d';
    const caller = hostCaller({ userId: 'owner', sessionId: 'retention-wal' });
    const proposed = await service.proposeCommitment({
      kind: 'fact', content: 'safe commitment summary without the secret excerpt', scope: 'user',
      origin: 'user_direct', sourceTrust: 'user_direct', sensitivity: 'normal',
      evidence: [{ sourceKind: 'user_statement', sourceRef: 'session:retention#seq:1', excerpt: marker + ' expires with evidence retention', occurredAt: new Date(now).toISOString(), sourceTrust: 'user_direct', sensitivity: 'normal' }],
    }, caller);
    assert.equal(proposed.accepted, true);
    assert.ok(scanOwnedFiles(home, marker).some((file) => file.containsMarker), 'positive control: excerpt is present before expiry');
    now += 2 * 86_400_000;
    const report = await service.runRetention();
    assert.equal(report.expiredEvidenceCount, 1);
    assert.equal((await service.getEvidence(proposed.record.evidence.id, caller, { scope: 'user' })).excerpt, '');
    assert.ok(service.getStatus().storage.checkpointCount >= 1, 'retention sweep truncates/checkpoints the WAL');
    assert.equal(fileSize(home, 'memory.sqlite-wal'), 0);
    assert.deepEqual(scanOwnedFiles(home, marker).filter((file) => file.containsMarker), [], 'cleared evidence must not remain in SQLite/WAL bytes');
    assert.equal((await service.search({ query: marker, scope: 'user', includeHistory: true }, caller)).items.length, 0);
  } finally {
    try { ledger.close(); } catch { /* already closed */ }
    restore();
    cleanupHome(home);
  }
});

test('automatic WAL checkpoints bound growth across hundreds of commits and maintenance truncates the WAL', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const mounted = await mountMemory(mountedConfig({ recallEnabled: false, captureEnabled: false }));
    try {
      const { service } = mounted;
      const caller = hostCaller({ userId: 'owner', sessionId: 'wal-growth' });
      const status = service.getStatus().storage;
      assert.equal(status.walAutocheckpointPages, 512);
      assert.equal(status.secureDelete, true);
      const walPath = join(home, 'data', 'dsh-copilot-memory', 'memory.sqlite-wal');
      let maxWalBytes = 0;
      for (let i = 0; i < 300; i += 1) {
        const result = await service.rememberCandidate({ kind: 'fact', content: 'wal growth row ' + i + ' ' + ('word' + (i % 17) + ' ').repeat(30), scope: 'user' }, caller);
        assert.equal(result.accepted, true);
        if (existsSync(walPath)) maxWalBytes = Math.max(maxWalBytes, statSync(walPath).size);
      }
      const boundBytes = (512 + 256) * 4096; // threshold plus generous headroom for one transaction's pages
      assert.ok(maxWalBytes > 0, 'WAL frames were observed');
      assert.ok(maxWalBytes <= boundBytes, 'WAL must stay bounded, observed max=' + maxWalBytes + ' bound=' + boundBytes);
      assert.equal(service.getStatus().counts.total, 300);
      const maintenance = await service.runStorageMaintenance();
      assert.equal(maintenance.compacted, false);
      assert.equal(maintenance.busy, false);
      assert.equal(maintenance.walBytesAfter, 0);
      assert.equal(fileSize(home, 'memory.sqlite-wal'), 0);
      assert.ok(service.getStatus().storage.checkpointCount >= 1);
      const found = await service.search({ query: 'growth', scope: 'user', limit: 5 }, caller);
      assert.ok(found.items.length > 0);
    } finally {
      await mounted.dispose();
    }
    const raw = openRawDb(ledgerFileForHome(home));
    try { assert.equal(raw.prepare('PRAGMA integrity_check').get().integrity_check, 'ok'); } finally { raw.close(); }
  } finally {
    restore();
    cleanupHome(home);
  }
});

test('hard delete with a pinning reader completes with bounded checkpoint wait, reports busy, and later maintenance clears residual WAL frames', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    let mounted = await mountMemory(mountedConfig({ recallEnabled: false, captureEnabled: false, busyTimeoutMs: 5000 }));
    const { service } = mounted;
    const caller = hostCaller({ userId: 'owner', sessionId: 'pinned-reader' });
    const marker = 'PINNED_READER_WAL_CANARY_c4a1';
    const target = await service.rememberCandidate({ kind: 'fact', content: marker + ' remains only in a pinned WAL', scope: 'user' }, caller);
    assert.equal(target.accepted, true);
    const reader = openRawDb(ledgerFileForHome(home));
    try {
      reader.exec('PRAGMA busy_timeout = 5000');
      reader.exec('BEGIN');
      const observed = reader.prepare('SELECT COUNT(*) AS n FROM commitments').get();
      assert.equal(Number(observed.n), 1);
      const startedAt = Date.now();
      const deletion = await ownerViewFor(service).forgetForOwnerConsole(target.record.id, 'erase under reader');
      const elapsedMs = Date.now() - startedAt;
      assert.equal(deletion.ok, true);
      assert.equal(deletion.deleted, true);
      assert.ok(deletion.warnings.includes('wal-checkpoint-busy'), 'expected busy checkpoint warning, got ' + JSON.stringify(deletion.warnings));
      assert.ok(elapsedMs < 2000, 'checkpoint wait must be bounded by 250ms rather than busyTimeoutMs=5000; elapsed=' + elapsedMs + 'ms');
      const storage = service.getStatus().storage;
      assert.ok(storage.checkpointBusyCount >= 1);
      assert.equal(storage.lastCheckpointBusy, true);
      assert.ok(scanOwnedFiles(home, marker).some((file) => file.containsMarker), 'a reader-pinned WAL legitimately retains old frames until it releases');
      reader.exec('COMMIT');
    } finally {
      try { reader.exec('ROLLBACK'); } catch { /* already committed/closed */ }
      reader.close();
    }
    const maintenance = await service.runStorageMaintenance();
    assert.equal(maintenance.compacted, false);
    assert.equal(maintenance.busy, false);
    assert.equal(maintenance.walBytesAfter, 0);
    assert.equal(fileSize(home, 'memory.sqlite-wal'), 0);
    assert.equal(service.getStatus().storage.lastCheckpointBusy, false);
    assert.deepEqual(scanOwnedFiles(home, marker).filter((file) => file.containsMarker), [], 'maintenance after reader release removes residual WAL content');
    await mounted.dispose();
    mounted = await mountMemory(mountedConfig({ recallEnabled: false, captureEnabled: false }));
    try {
      const gone = await mounted.service.search({ query: marker, scope: 'user', includeHistory: true }, caller);
      assert.equal(gone.items.some((item) => item.content.includes(marker)), false);
      assert.equal((await mounted.service.verifyRetrievalConsistency()).ok, true);
    } finally { await mounted.dispose(); }
  } finally {
    restore();
    cleanupHome(home);
  }
});

test('multi-process writers wait under busy_timeout, zero-timeout contention returns a clean write failure without partial rows, and a retry succeeds', { timeout: 60000 }, async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const mounted = await mountMemory(mountedConfig({ recallEnabled: false, captureEnabled: false, busyTimeoutMs: 5000 }));
    try {
      const { service } = mounted;
      const caller = hostCaller({ userId: 'owner', sessionId: 'multiprocess' });
      const waiter = spawnConcurrencyWorker(home, { prefix: 'waiter', count: 1, busyTimeoutMs: 2500, waitForStart: true });
      await withTimeout(waiter.ready, 20000, 'waiter ready');
      const lock = openRawDb(ledgerFileForHome(home));
      try {
        lock.exec('PRAGMA busy_timeout = 5000');
        lock.exec('BEGIN IMMEDIATE');
        waiter.child.stdin.end('go\n');
        await delay(250);
        lock.exec('COMMIT');
      } finally {
        try { lock.exec('ROLLBACK'); } catch { /* already committed */ }
        lock.close();
      }
      const waiterRun = await withTimeout(waiter.done, 20000, 'waiter done');
      assert.equal(waiterRun.code, 0, waiterRun.stderr);
      const waiterResult = parseConcurrencyResult(waiterRun);
      assert.equal(waiterResult.fatal, null);
      assert.deepEqual(waiterResult.errors, []);
      assert.equal(waiterResult.committed, 1);
      assert.equal(waiterResult.ids.length, 1);
      assert.equal(service.getStatus().counts.total, 1);

      const blocked = spawnConcurrencyWorker(home, { prefix: 'blocked', count: 1, busyTimeoutMs: 0, waitForStart: true });
      await withTimeout(blocked.ready, 20000, 'blocked worker ready');
      const held = openRawDb(ledgerFileForHome(home));
      let blockedRun;
      try {
        held.exec('PRAGMA busy_timeout = 5000');
        held.exec('BEGIN IMMEDIATE');
        blocked.child.stdin.end('go\n');
        blockedRun = await withTimeout(blocked.done, 15000, 'zero-timeout worker done while lock held');
      } finally {
        try { held.exec('ROLLBACK'); } catch { /* already rolled back */ }
        held.close();
      }
      assert.equal(blockedRun.code, 0, blockedRun.stderr);
      const blockedResult = parseConcurrencyResult(blockedRun);
      assert.equal(blockedResult.fatal, null);
      assert.equal(blockedResult.committed, 0);
      assert.deepEqual(blockedResult.ids, []);
      assert.deepEqual(blockedResult.errors, ['MEMORY_LEDGER_WRITE_FAILED']);
      assert.equal(service.getStatus().counts.total, 1, 'the cleanly failed writer left no partial commitment');
      assert.equal((await service.listExportCopies()).length, 0);

      const retry = await service.rememberCandidate({ kind: 'fact', content: 'CONCURRENT_retry_0 ledgerconcurrencytoken shared ledger concurrency marker', scope: 'user' }, caller);
      assert.equal(retry.accepted, true);
      assert.equal(service.getStatus().counts.total, 2);
      // The derived graph is lazily synchronized from authoritative rows; rebuild before checking consistency.
      const rebuilt = await service.rebuildRetrievalIndex();
      assert.equal(rebuilt.ledgerIntact, true);
      assert.equal(rebuilt.graph.ok, true);
      const consistency = await service.verifyRetrievalConsistency();
      assert.equal(consistency.ok, true, JSON.stringify(consistency.issues));
    } finally {
      await mounted.dispose();
    }
  } finally {
    restore();
    cleanupHome(home);
  }
});

test('three child processes writing the same ledger concurrently preserve every row, integrity and indexes after cold reopen', { timeout: 60000 }, async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const mounted = await mountMemory(mountedConfig({ recallEnabled: false, captureEnabled: false, busyTimeoutMs: 10000 }));
    const { service } = mounted;
    try {
      const caller = hostCaller({ userId: 'owner', sessionId: 'multiprocess-concurrent' });
      const prefixes = ['alpha', 'beta', 'gamma'];
      const perWorker = 25;
      const workers = prefixes.map((prefix) => ({ prefix, handle: spawnConcurrencyWorker(home, { prefix, count: perWorker, busyTimeoutMs: 10000, waitForStart: true }) }));
      await withTimeout(Promise.all(workers.map(({ handle }) => handle.ready)), 20000, 'all workers ready');
      for (const { handle } of workers) handle.child.stdin.end('go\n');
      const runs = await withTimeout(Promise.all(workers.map(({ handle }) => handle.done)), 45000, 'all workers done');
      const ids = [];
      for (let i = 0; i < workers.length; i += 1) {
        const run = runs[i];
        assert.equal(run.code, 0, workers[i].prefix + ': ' + run.stderr);
        const result = parseConcurrencyResult(run);
        assert.equal(result.fatal, null, JSON.stringify(result.fatal));
        assert.deepEqual(result.errors, [], 'worker ' + workers[i].prefix + ' errors: ' + JSON.stringify(result.errors));
        assert.equal(result.committed, perWorker);
        assert.equal(result.ids.length, perWorker);
        assert.equal(result.backend, 'node:sqlite');
        ids.push(...result.ids);
      }
      assert.equal(new Set(ids).size, perWorker * workers.length);
      assert.equal(service.getStatus().counts.total, perWorker * workers.length);
      for (const id of ids) assert.ok(await service.get(id, caller, { scope: 'user' }), 'missing committed row ' + id);
      const listed = await service.listForOwnerConsole(100);
      assert.equal(listed.length, perWorker * workers.length);
      const rebuilt = await service.rebuildRetrievalIndex();
      assert.equal(rebuilt.ledgerIntact, true);
      assert.equal(rebuilt.fts.ok, true);
      assert.equal(rebuilt.fts.indexed, perWorker * workers.length);
      assert.equal(rebuilt.graph.ok, true);
      for (const prefix of prefixes) {
        for (let i = 0; i < perWorker; i += 1) {
          const found = await service.search({ query: 'CONCURRENT_' + prefix + '_' + i, scope: 'user', limit: 5, localOnly: true }, caller);
          assert.ok(found.items.some((item) => item.content.includes('CONCURRENT_' + prefix + '_' + i)), 'row not searchable: ' + prefix + '_' + i);
        }
      }
      const consistency = await service.verifyRetrievalConsistency();
      assert.equal(consistency.ok, true, JSON.stringify(consistency.issues));
    } finally {
      await mounted.dispose();
    }
    const raw = openRawDb(ledgerFileForHome(home));
    try {
      assert.equal(raw.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
      assert.equal(Number(raw.prepare('SELECT COUNT(*) AS n FROM commitments').get().n), 75);
    } finally { raw.close(); }
    const reopened = await mountMemory(mountedConfig({ recallEnabled: false, captureEnabled: false }));
    try {
      const caller = hostCaller({ userId: 'owner', sessionId: 'cold-reopen' });
      assert.equal(reopened.service.getStatus().counts.total, 75);
      const sample = await reopened.service.search({ query: 'ledgerconcurrencytoken', scope: 'user', includeHistory: true, limit: 20 }, caller);
      assert.equal(sample.items.length, 20);
      assert.equal(new Set(sample.items.map((item) => item.id)).size, 20);
      const consistency = await reopened.service.verifyRetrievalConsistency();
      assert.equal(consistency.ok, true, JSON.stringify(consistency.issues));
    } finally { await reopened.dispose(); }
  } finally {
    restore();
    cleanupHome(home);
  }
});

test('sqlite-vec loads through the production ledger, unloads on close, and Windows in-place upgrade is blocked until close', () => {
  const result = spawnSync(process.execPath, [dllLifecycleScriptPath, '--json'], { encoding: 'utf8', timeout: 30000 });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const report = JSON.parse(result.stdout);
  assert.equal(report.ok, true);
  assert.equal(report.platform, process.platform);
  assert.equal(report.sqliteVecVersion, '0.1.9');
  assert.equal(report.dllBytes, 289280);
  assert.deepEqual(report.productionLoad, { vectorAvailable: true, processListsDll: true, extensionVersion: 'v0.1.9' });
  assert.equal(report.productionClose.unloadedFromProcess, true, 'closing the ledger releases the extension module');
  assert.equal(report.copyLoad.loaded, true);
  assert.equal(report.copyLoad.processListsDll, true);
  assert.equal(report.afterClose.unloadedFromProcess, true);
  assert.equal(report.afterClose.overwrite.ok, true);
  assert.deepEqual(report.reopen, { loaded: true, extensionVersion: 'v0.1.9' });
  if (process.platform === 'win32') {
    assert.equal(report.whileLoaded.overwrite.ok, false, 'in-place DLL overwrite must be locked while loaded');
    assert.ok(['EBUSY', 'EPERM', 'EACCES'].includes(report.whileLoaded.overwrite.code));
    assert.equal(report.whileLoaded.unlink.ok, false, 'deleting the loaded DLL must be locked');
    assert.ok(['EBUSY', 'EPERM', 'EACCES'].includes(report.whileLoaded.unlink.code));
    assert.equal(report.whileLoaded.renameAllowed, true, 'Windows permits rename while mapped, but the image stays loaded');
    assert.equal(report.whileLoaded.versionAfterRename, 'v0.1.9');
    assert.equal(report.whileLoaded.restoredName, true);
  }
  assert.equal(result.stdout.includes('node_modules'), false, 'lifecycle report is content-free and path-free');
});

test('larger-dataset storage benchmark CLI reports rebuild/export/import/cold-reopen metrics correctly and keeps output content-free', () => {
  const home = makeTempHome();
  const reportPath = join(home, 'storage-bench-report.json');
  try {
    const result = spawnSync(process.execPath, [
      storageBenchmarkScriptPath,
      '--commitments', '72', '--dimension', '24', '--relations', '216', '--queries', '4', '--warmup', '1',
      '--json', '--report', reportPath,
    ], { encoding: 'utf8', timeout: 45000 });
    assert.equal(result.status, 0, 'benchmark failed: ' + result.stderr.slice(-1500) + result.stdout.slice(-2500));
    const report = JSON.parse(result.stdout);
    assert.equal(report.workload.commitments, 72);
    assert.equal(report.workload.dimension, 24);
    assert.equal(report.workload.relations, 216);
    assert.equal(report.correctness.ok, true, JSON.stringify(report.correctness));
    assert.equal(report.correctness.sourceConsistent, true);
    assert.equal(report.correctness.importRoundtrip, true);
    assert.equal(report.correctness.coldReopen, true);
    assert.equal(report.correctness.rebuildComplete, true);
    assert.equal(report.correctness.maintenanceCompacted, true);
    assert.equal(report.vectors.fresh, 72);
    assert.equal(report.vectors.pending, 0);
    assert.equal(report.fullRebuild.ftsIndexed, 72);
    assert.equal(report.fullRebuild.vectorsIndexed, 72);
    assert.ok(report.fullRebuild.graphEdges >= 216);
    assert.equal(report.export.commitments, 72);
    assert.equal(report.export.relations, 216);
    assert.ok(report.export.jsonBytes > 0);
    assert.equal(report.import.totalAfter, 72);
    assert.equal(report.import.consistencyOk, true);
    assert.equal(report.coldReopen.counts.total, 72);
    assert.equal(report.coldReopen.vectorsFresh, 72);
    assert.equal(report.coldReopen.consistencyOk, true);
    assert.ok(report.coldReopen.mountMs >= 0 && report.coldReopen.firstHybridSearchMs >= 0);
    assert.ok(report.search.lexicalLocal.p95Ms >= 0 && report.search.hybridWithVector.p95Ms >= 0);
    assert.ok(report.maintenance.totalBytesAfter <= report.maintenance.totalBytesBefore);
    assert.equal(report.maintenance.walBytesAfter, 0);
    assert.equal(report.offline.networkAttempts, 0);
    assert.equal(report.privacy.contentFree, true);
    assert.equal(result.stdout.includes('STORAGE_BENCH_PRIVATE_DATASET_MARKER_7f1c'), false);
    assert.equal(result.stdout.includes('storage benchmark record '), false);
    const written = JSON.parse(readFileSync(reportPath, 'utf8'));
    assert.deepEqual(written.workload, report.workload);
    assert.equal(written.correctness.ok, true);
  } finally {
    cleanupHome(home);
  }
});
