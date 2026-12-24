import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MediaWorkerSupervisor, defaultMediaWorkerBinaryPath, encodeMessage, MediaWorkerFrameDecoder,
  MEDIA_WORKER_CAPABILITIES, MEDIA_WORKER_MAX_FRAME_BYTES, MEDIA_WORKER_SCHEMA_VERSION, MEDIA_WORKER_PROTOCOL_VERSION,
} from '../dist/infrastructure/media-worker/index.js';

const fakePath = fileURLToPath(new URL('../fixtures/fake-media-worker.mjs', import.meta.url));
const workerBinary = defaultMediaWorkerBinaryPath();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, timeoutMs = 5000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await predicate();
    if (last) return last;
    await sleep(10);
  }
  throw new Error('waitFor timed out: ' + label);
}

function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}

function realWorker(options = {}) {
  assert.ok(existsSync(workerBinary), 'real worker binary must be built: ' + workerBinary);
  return new MediaWorkerSupervisor({ idleTimeoutMs: 0, stopGraceMs: 120, ...options });
}

function fakeWorker(mode, options = {}) {
  const env = { ...(options.env ?? {}), FAKE_MODE: mode };
  return new MediaWorkerSupervisor({
    binaryPath: process.execPath, workerArgs: [fakePath],
    // The fixture is a Node ESM process: interpreter start plus module load takes hundreds of ms
    // on Windows and can exceed a 1 s handshake budget under parallel build/test load. Keep a wide
    // budget so a slow spawn is never misreported as DEADLINE_EXCEEDED instead of the actual fault;
    // the hang-handshake case opts into a short 100 ms budget explicitly.
    idleTimeoutMs: 0, stopGraceMs: 120, handshakeTimeoutMs: 10_000, ...options, env,
  });
}

function withTimeout(promise, ms, label = 'operation') {
  return Promise.race([
    promise,
    new Promise((_, reject) => { setTimeout(() => reject(new Error('timeout waiting for ' + label)), ms).unref?.(); }),
  ]);
}

test('real Rust worker: lazy one-worker start, handshake, status and ping roundtrip, close rejects reuse', async () => {
  const worker = realWorker();
  try {
    assert.equal(worker.state, 'stopped');
    assert.equal(worker.pid, null);
    assert.equal(worker.snapshot().spawnCount, 0, 'no worker is spawned before the first request');
    const [pong, status] = await Promise.all([
      worker.request('ping', { echo: { hello: 'world' } }),
      worker.request('status'),
    ]);
    assert.equal(pong.pong, true);
    assert.deepEqual(pong.echo, { hello: 'world' });
    assert.equal(status.worker, 'dsh-copilot-media-worker');
    assert.equal(status.protocolVersion, MEDIA_WORKER_PROTOCOL_VERSION);
    assert.equal(status.schemaVersion, MEDIA_WORKER_SCHEMA_VERSION);
    assert.equal(status.workerPid, worker.pid);
    assert.equal(worker.state, 'ready');
    assert.equal(worker.snapshot().spawnCount, 1, 'concurrent first requests share one spawn');
    const firstPid = worker.pid;
    assert.equal((await worker.request('ping')).pong, true);
    assert.equal(worker.pid, firstPid, 'one supervisor keeps one worker process');
    assert.equal(worker.snapshot().spawnCount, 1);
  } finally {
    await worker.close();
  }
  assert.equal(worker.state, 'stopped');
  assert.equal(worker.pid, null);
  await assert.rejects(() => worker.request('ping'), (error) => error.code === 'UNAVAILABLE' && error.retryable === true);
});

test('handshake negotiation fails closed on mismatched protocol, schema, capabilities, explicit fail, garbage and oversize output', async () => {
  const cases = [
    ['wrong-version', 'PROTOCOL_MISMATCH', {}],
    ['wrong-schema', 'PROTOCOL_MISMATCH', {}],
    ['missing-capability', 'PROTOCOL_MISMATCH', {}],
    ['fail-handshake', 'PROTOCOL_MISMATCH', {}],
    ['garbage-stdout', 'PROTOCOL_MISMATCH', {}],
    ['oversize', 'PROTOCOL_MISMATCH', {}],
    ['crash-before-ready', 'WORKER_CRASHED', {}],
    ['hang-handshake', 'DEADLINE_EXCEEDED', { handshakeTimeoutMs: 100 }],
  ];
  for (const [mode, expectedCode, extra] of cases) {
    const worker = fakeWorker(mode, extra);
    try {
      await assert.rejects(() => worker.start(), (error) => error.code === expectedCode, 'mode ' + mode);
      assert.notEqual(worker.state, 'ready', mode + ' must fail closed');
      await waitFor(() => worker.pid === null, 3000, mode + ' child exit');
    } finally {
      await worker.close();
    }
    assert.equal(worker.state, 'stopped', mode + ' is cleaned after failed handshake');
  }
});

test('handshake timeout budget tolerates a slow worker startup and still enforces an explicit short timeout', async () => {
  const slow = fakeWorker('slow-start');
  try {
    const info = await slow.start();
    assert.equal(info.protocolVersion, MEDIA_WORKER_PROTOCOL_VERSION, 'slow startup reaches ready instead of timing out');
    assert.equal((await slow.request('ping')).pong, true);
  } finally {
    await slow.close();
  }
  assert.equal(slow.state, 'stopped');
  // Deterministic reproduction of the old flake shape: a 10 ms budget cannot cover Node startup
  // (measured 600-750 ms on this host), so the handshake fails with DEADLINE_EXCEEDED before the
  // fixture can emit its garbage frame. That is a budget mismatch, not a protocol fault.
  const shortBudget = fakeWorker('garbage-stdout', { handshakeTimeoutMs: 10 });
  try {
    await assert.rejects(() => shortBudget.start(), (error) => error.code === 'DEADLINE_EXCEEDED');
  } finally {
    await shortBudget.close();
  }
});

test('unknown method has a stable UNSUPPORTED failure and the connection stays healthy', async () => {
  const worker = realWorker();
  try {
    await assert.rejects(() => worker.request('does.not.exist'), (error) => error.code === 'UNSUPPORTED' && error.retryable === false);
    assert.equal(worker.state, 'ready');
    assert.equal((await worker.request('ping')).pong, true);
  } finally { await worker.close(); }
});

test('job events honor manual event credit backpressure and deliver exactly one done', async () => {
  const worker = realWorker();
  try {
    const events = [];
    const jobId = 'job-ts-credit-1';
    const resultPromise = worker.request('stream', { events: 3, eventBytes: 8 }, {
      jobId, eventWindow: 1, byteWindow: 1_000_000, autoCredit: false,
      onEvent: (event) => events.push(event),
    });
    await waitFor(() => events.length === 1, 3000, 'first event');
    assert.equal(events[0].seq, 1);
    assert.equal(events[0].jobId, jobId);
    assert.equal(typeof events[0].reqId, 'number');
    await sleep(120);
    assert.equal(events.length, 1, 'no second event without a replenished event credit');
    worker.grantCredit(jobId, { events: 1 });
    await waitFor(() => events.length === 2, 3000, 'second event');
    await sleep(100);
    assert.equal(events.length, 2);
    worker.grantCredit(jobId, { events: 1 });
    await waitFor(() => events.length === 3, 3000, 'third event');
    const result = await resultPromise;
    assert.deepEqual(result, {});
    assert.deepEqual(events.map((event) => event.seq), [1, 2, 3]);
    assert.equal(worker.state, 'ready');
    assert.equal(worker.snapshot().activeRequests, 0);
  } finally { await worker.close(); }
});

test('worker clock and host clock both enforce deadlines; abort and explicit cancel fail with CANCELLED', async () => {
  const worker = realWorker();
  try {
    const workerClockStart = Date.now();
    await assert.rejects(() => worker.request('ping', { delayMs: 5000 }, { deadlineMs: 70, deadlineGraceMs: 3000 }),
      (error) => error.code === 'DEADLINE_EXCEEDED');
    const workerClockElapsed = Date.now() - workerClockStart;
    assert.ok(workerClockElapsed >= 30 && workerClockElapsed < 2000, 'worker deadline should fire promptly: ' + workerClockElapsed);
    assert.equal(worker.state, 'ready');

    const hostClockStart = Date.now();
    await assert.rejects(() => worker.request('ping', { delayMs: 5000 }, { deadlineMs: 5000, hostTimeoutMs: 40 }),
      (error) => error.code === 'DEADLINE_EXCEEDED');
    assert.ok(Date.now() - hostClockStart < 1000, 'host timer must fire before the worker deadline');
    await sleep(60);
    assert.equal(worker.state, 'ready');
    assert.equal((await worker.request('ping')).pong, true, 'late worker fail for the abandoned request is ignored');

    const controller = new AbortController();
    const aborted = worker.request('ping', { delayMs: 5000 }, { signal: controller.signal });
    const abortedRejected = assert.rejects(aborted, (error) => error.code === 'CANCELLED' && error.retryable === false);
    await sleep(30);
    controller.abort();
    await abortedRejected;
    assert.equal(worker.state, 'ready');
    assert.equal((await worker.request('ping')).pong, true);

    const events = [];
    const jobId = 'job-ts-cancel-1';
    const job = worker.request('stream', { events: 5, delayMs: 30 }, { jobId, eventWindow: 1, autoCredit: false, onEvent: (event) => events.push(event) });
    const jobRejected = assert.rejects(job, (error) => error.code === 'CANCELLED');
    await waitFor(() => events.length === 1, 3000, 'job first event');
    worker.cancel({ jobId, reason: 'user' });
    await jobRejected;
    assert.equal(worker.state, 'ready');
    await sleep(80);
    assert.equal(events.length, 1, 'cancelled job stops producing events');
    assert.equal((await worker.request('ping')).pong, true);
  } finally { await worker.close(); }
});

test('unexpected crash rejects pending calls with WORKER_CRASHED without replay, and only a later explicit call lazily restarts', async () => {
  const worker = realWorker();
  try {
    await worker.request('ping');
    const firstPid = worker.pid;
    const firstGeneration = worker.snapshot().generation;
    const pending = worker.request('ping', { delayMs: 5000 });
    const rejected = assert.rejects(pending, (error) => error.code === 'WORKER_CRASHED' && error.retryable === false);
    await sleep(40);
    process.kill(firstPid, 'SIGKILL');
    await rejected;
    await waitFor(() => worker.state === 'crashed', 3000, 'crashed state');
    assert.equal(worker.pid, null);
    assert.equal(worker.snapshot().activeRequests, 0);
    assert.equal(worker.snapshot().spawnCount, 1);
    await sleep(100);
    assert.equal(worker.snapshot().spawnCount, 1, 'a crash must never silently restart or replay the pending call');

    const pong = await worker.request('ping');
    assert.equal(pong.pong, true);
    assert.notEqual(worker.pid, firstPid);
    assert.equal(worker.snapshot().spawnCount, 2);
    assert.equal(worker.snapshot().restartCount, 1);
    assert.ok(worker.snapshot().generation > firstGeneration);
  } finally { await worker.close(); }
});

test('idle timeout stops the worker and a later call lazily starts a fresh generation', async () => {
  const worker = new MediaWorkerSupervisor({ idleTimeoutMs: 150, stopGraceMs: 120, drainTimeoutMs: 1000 });
  try {
    await worker.request('ping');
    const firstPid = worker.pid;
    const firstGeneration = worker.snapshot().generation;
    await waitFor(() => worker.state === 'stopped' && worker.pid === null, 5000, 'idle exit');
    await waitFor(() => !alive(firstPid), 3000, 'idle worker exit');
    assert.equal(worker.snapshot().spawnCount, 1);
    assert.equal(worker.snapshot().restartCount, 0, 'idle exit is not a crash restart');
    const pong = await worker.request('ping');
    assert.equal(pong.pong, true);
    assert.notEqual(worker.pid, firstPid);
    assert.equal(worker.snapshot().spawnCount, 2);
    assert.ok(worker.snapshot().generation > firstGeneration);
  } finally { await worker.close(); }
});

test('hot reload drain rejects new work with BUSY, cancels in-flight calls, stops the old worker, then allows a fresh generation', async () => {
  const worker = new MediaWorkerSupervisor({ idleTimeoutMs: 0, stopGraceMs: 120, drainTimeoutMs: 1000 });
  try {
    await worker.request('ping');
    const firstPid = worker.pid;
    const firstGeneration = worker.snapshot().generation;
    const slow = worker.request('ping', { delayMs: 5000 });
    const slowRejected = assert.rejects(slow, (error) => error.code === 'CANCELLED');
    await sleep(30);
    const drainPromise = worker.drain(1000);
    await assert.rejects(() => worker.request('ping'), (error) => error.code === 'BUSY');
    await drainPromise;
    await slowRejected;
    assert.equal(worker.state, 'stopped');
    assert.equal(worker.pid, null);
    await waitFor(() => !alive(firstPid), 3000, 'old worker exit after drain');
    const pong = await worker.request('ping');
    assert.equal(pong.pong, true);
    assert.notEqual(worker.pid, firstPid);
    assert.ok(worker.snapshot().generation > firstGeneration);
    assert.equal(worker.snapshot().restartCount, 0, 'drain is an expected stop, not a crash');
  } finally { await worker.close(); }
});

test('close is idempotent, cancels pending work and stops the worker', async () => {
  const worker = realWorker();
  await worker.request('ping');
  const pid = worker.pid;
  const pending = worker.request('ping', { delayMs: 5000 });
  const rejected = assert.rejects(pending, (error) => error.code === 'CANCELLED');
  await sleep(30);
  await Promise.all([worker.close(), worker.close()]);
  await rejected;
  assert.equal(worker.state, 'stopped');
  assert.equal(worker.pid, null);
  await waitFor(() => !alive(pid), 3000, 'closed worker exit');
  await worker.close();
});

test('Windows Job Object / process isolation removes descendants on both close and crash', { skip: process.platform !== 'win32' ? 'Job Object tree cleanup is Windows-specific; Unix uses process groups and PDEATHSIG' : false }, async () => {
  const first = realWorker({ env: { DSH_MEDIA_WORKER_TEST_HOOKS: '1' } });
  let descendantPid;
  try {
    await first.request('ping');
    const spawned = await first.request('test.spawnDescendant');
    descendantPid = spawned.pid;
    assert.ok(Number.isInteger(descendantPid) && descendantPid > 0);
    await waitFor(() => alive(descendantPid), 2000, 'descendant alive');
  } finally {
    await first.close();
  }
  await waitFor(() => !alive(descendantPid), 5000, 'descendant cleaned on close');

  const second = realWorker({ env: { DSH_MEDIA_WORKER_TEST_HOOKS: '1' } });
  let crashDescendant;
  try {
    await second.request('ping');
    const spawned = await second.request('test.spawnDescendant');
    crashDescendant = spawned.pid;
    await waitFor(() => alive(crashDescendant), 2000, 'crash descendant alive');
    const workerPid = second.pid;
    process.kill(workerPid, 'SIGKILL');
    await waitFor(() => second.state === 'crashed', 3000, 'crashed state after kill');
    await waitFor(() => !alive(crashDescendant), 5000, 'descendant cleaned after worker crash');
  } finally {
    await second.close();
  }
});

test('artifact pull chunks by byte credit, verifies hash, and rejects tampering and pull-time crashes', async () => {
  const worker = realWorker();
  try {
    const jobId = 'job-ts-artifact-1';
    const done = await worker.request('stream', { events: 0, artifactBytes: 5000, artifactSeed: 11 }, { jobId });
    const artifact = done.artifact;
    assert.equal(artifact.bytes, 5000);
    assert.match(artifact.sha256, /^[0-9a-f]{64}$/);
    const data = await worker.pullArtifact(artifact, { jobId, maxBytes: 777, deadlineMs: 5000 });
    assert.equal(data.length, 5000);
    assert.equal(createHash('sha256').update(data).digest('hex'), artifact.sha256);
    await assert.rejects(() => worker.pullArtifact({ ...artifact, artifactId: 'missing' }, { jobId }), (error) => error.code === 'NOT_FOUND');
    assert.equal(worker.state, 'ready');
  } finally { await worker.close(); }

  const fake = fakeWorker('bad-artifact');
  try {
    const done = await fake.request('stream', {}, { jobId: 'job-bad-hash' });
    await assert.rejects(() => fake.pullArtifact(done.artifact, { jobId: 'job-bad-hash' }),
      (error) => error.code === 'MEDIA_HASH_MISMATCH' && error.retryable === false);
    assert.equal(fake.state, 'ready', 'a tampered artifact is rejected without pretending the worker is dead');
  } finally { await fake.close(); }

  const crash = fakeWorker('crash-on-pull');
  try {
    const done = await crash.request('stream', {}, { jobId: 'job-pull-crash' });
    await assert.rejects(() => crash.pullArtifact(done.artifact, { jobId: 'job-pull-crash' }),
      (error) => error.code === 'WORKER_CRASHED');
    await waitFor(() => crash.state === 'crashed', 3000, 'pull crash state');
    assert.equal(crash.snapshot().activeRequests, 0);
  } finally { await crash.close(); }
});

test('malformed worker output after handshake fails pending work closed with PROTOCOL_MISMATCH', async () => {
  const worker = fakeWorker('bad-seq');
  try {
    await worker.request('ping');
    await assert.rejects(() => worker.request('stream', { events: 1 }, { jobId: 'job-bad-seq' }),
      (error) => error.code === 'PROTOCOL_MISMATCH');
    await waitFor(() => worker.state === 'crashed', 3000, 'bad worker is killed');
    assert.equal(worker.pid, null);
    assert.equal(worker.snapshot().activeRequests, 0);
  } finally { await worker.close(); }
});

test('idempotent retry happens at most once and only with safe idempotency semantics', async () => {
  const real = realWorker({ env: { DSH_MEDIA_WORKER_TEST_HOOKS: '1' } });
  try {
    const first = await real.request('test.effect', { failRetryableOnce: true }, { idempotencyKey: 'ts-idem-1' });
    assert.equal(first.counter, 1);
    assert.equal(first.deduplicated, true, 'the retried call was deduplicated by the worker');
    const second = await real.request('test.effect', {}, { idempotencyKey: 'ts-idem-1' });
    assert.equal(second.counter, 1);
    assert.equal(second.deduplicated, true);
    const third = await real.request('test.effect', {}, { idempotencyKey: 'ts-idem-2' });
    assert.equal(third.counter, 2);
  } finally { await real.close(); }

  const fresh = realWorker({ env: { DSH_MEDIA_WORKER_TEST_HOOKS: '1' } });
  try {
    await assert.rejects(() => fresh.request('test.effect', {}), (error) => error.code === 'INVALID_INPUT');
    assert.equal(fresh.snapshot().spawnCount, 0, 'a missing idempotencyKey is rejected before spawning');
  } finally { await fresh.close(); }

  const dir = mkdtempSync(join(tmpdir(), 'dsh-media-worker-retry-'));
  const attemptsFile = join(dir, 'attempts.jsonl');
  try {
    const flaky = fakeWorker('flaky', { env: { FAKE_ATTEMPTS_FILE: attemptsFile } });
    try {
      const pong = await flaky.request('ping');
      assert.equal(pong.pong, true);
      const lines = readFileSync(attemptsFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
      assert.equal(lines.length, 2, 'one retry means exactly two wire requests');
    } finally { await flaky.close(); }

    const busyFile = join(dir, 'busy.jsonl');
    const busy = fakeWorker('always-busy-retryable', { env: { FAKE_ATTEMPTS_FILE: busyFile } });
    try {
      await assert.rejects(() => busy.request('ping'), (error) => error.code === 'BUSY');
      let lines = readFileSync(busyFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
      assert.equal(lines.length, 2, 'retryable idempotent failure is retried once, then surfaces');
      await assert.rejects(() => busy.request('always.busy', {}), (error) => error.code === 'BUSY');
      lines = readFileSync(busyFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
      assert.equal(lines.length, 3, 'unknown side-effecting methods without a key are not retried');
      await assert.rejects(() => busy.request('always.busy', {}, { idempotencyKey: 'k-busy' }), (error) => error.code === 'BUSY');
      lines = readFileSync(busyFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
      assert.equal(lines.length, 5, 'an idempotencyKey permits exactly one retry');
      assert.equal(lines[3].idempotencyKey, 'k-busy');
      assert.equal(lines[4].idempotencyKey, 'k-busy');
    } finally { await busy.close(); }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('worker stdout contains only frames and stderr is sanitized (no token, path, transcript or secret)', async () => {
  const token = randomBytes(16).toString('hex');
  const child = spawn(workerBinary, [], {
    stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    env: { ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}), DSH_MEDIA_WORKER_TOKEN: token },
  });
  const decoder = new MediaWorkerFrameDecoder();
  const messages = [];
  let stderr = '';
  let stdoutEnded = false;
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const decoded = new Promise((resolve, reject) => {
    child.stdout.on('data', (chunk) => {
      try {
        for (const frame of decoder.push(chunk)) messages.push(frame.message);
        if (messages.some((message) => message.type === 'done')) resolve();
      } catch (error) { reject(error); }
    });
    child.on('error', reject);
    child.on('close', () => { stdoutEnded = true; });
    setTimeout(() => reject(new Error('timed out waiting for worker stdout')), 5000).unref?.();
  });
  const exitPromise = new Promise((resolve) => child.on('close', (code) => resolve(code)));
  try {
    child.stdin.write(encodeMessage({
      type: 'hello', token, protocolMin: 1, protocolMax: 1, schemaVersion: MEDIA_WORKER_SCHEMA_VERSION,
      capabilities: [...MEDIA_WORKER_CAPABILITIES], requiredCapabilities: ['status', 'ping'],
      client: { name: 'redaction-test', version: '0.0.0' },
    }));
    await waitFor(() => messages.some((message) => message.type === 'ready'), 3000, 'worker ready');
    child.stdin.write(encodeMessage({
      type: 'req', id: 1, method: 'ping',
      params: { echo: { text: 'C:\\\\secret\\\\clip.mp4 SECRET_TRANSCRIPT', secret: 'SECRET_CREDENTIAL' }, delayMs: 0 },
    }));
    await decoded;
    child.stdin.end();
    const code = await withTimeout(exitPromise, 3000, 'worker exit');
    assert.equal(code, 0);
    assert.equal(stdoutEnded, true);
    assert.equal(decoder.finish(), undefined);
    assert.ok(messages.length >= 2, 'ready + done frames were decoded');
    assert.ok(messages.some((message) => message.type === 'ready'));
    assert.ok(messages.some((message) => message.type === 'done'));
    assert.ok(messages.every((message) => ['ready', 'done'].includes(message.type)));
    assert.ok(stderr.includes('event=ready'), 'lifecycle logs are on stderr');
    assert.ok(!stderr.includes(token), 'token must never be logged');
    assert.ok(!stderr.includes('SECRET_TRANSCRIPT'), 'transcript must never be logged');
    assert.ok(!stderr.includes('SECRET_CREDENTIAL'), 'credentials must never be logged');
    assert.ok(!stderr.includes('secret'), 'path content must never be logged');
    assert.ok(stderr.trim().split('\n').every((line) => line.startsWith('dsh-media-worker event=')), 'stderr lines are structured and static: ' + stderr);
  } finally {
    try { child.kill('SIGKILL'); } catch { /* already exited */ }
  }
});

test('per-request deadlineGraceMs overrides the supervisor default and pull waits are bounded', async () => {
  const worker = fakeWorker('silent', { deadlineGraceMs: 5000 });
  try {
    const started = Date.now();
    await assert.rejects(() => withTimeout(worker.request('ping', {}, { deadlineMs: 40, deadlineGraceMs: 30 }), 1500),
      (error) => error.code === 'DEADLINE_EXCEEDED');
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= 40 && elapsed < 1000, 'the per-request grace (30ms) replaces the 5000ms supervisor default: ' + elapsed);
    const pullStarted = Date.now();
    await assert.rejects(() => withTimeout(worker.pullArtifact(
      { artifactId: 'artifact-x', mediaType: 'application/octet-stream', bytes: 4, sha256: '0'.repeat(64) },
      { jobId: 'job-silent', hostTimeoutMs: 40 }), 1500), (error) => error.code === 'DEADLINE_EXCEEDED');
    assert.ok(Date.now() - pullStarted < 1000, 'a silent worker cannot hang an artifact pull');
  } finally { await worker.close(); }
});

test('terminal worker jobs and cached artifacts stay bounded across a long session', async () => {
  const worker = realWorker();
  try {
    for (let index = 0; index < 80; index += 1) {
      await worker.request('stream', { events: 0, artifactBytes: 256, artifactSeed: index }, { jobId: 'job-cache-' + index });
    }
    const status = await worker.request('status');
    assert.equal(status.activeJobs, 0);
    assert.ok(status.retainedJobs <= 64, 'terminal job records are bounded: ' + status.retainedJobs);
    assert.ok(status.cachedArtifacts <= 128, 'cached artifacts are bounded: ' + status.cachedArtifacts);
    assert.ok(status.cachedArtifactBytes <= 64 * 1024 * 1024);
    assert.equal(status.retainedRequests, 0, 'finished requests are removed once they are terminal');
  } finally { await worker.close(); }
});
