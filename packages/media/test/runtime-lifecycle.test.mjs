import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { spawn as nodeSpawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { cleanupDir, makeTempDir, makeClock, makeFakeHardware, mountMedia } from '../test-support/harness.mjs';
import { MediaRuntimeSupervisor, MediaError } from '../dist/index.js';

const MiB = 1024 * 1024;
const TREE_SCRIPT = "const {spawn}=require('node:child_process');const fs=require('node:fs');const c=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore',windowsHide:true});fs.writeFileSync(process.argv[1],String(c.pid));console.log('READY '+c.pid);setInterval(()=>{},1000);";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await predicate();
    if (last) return last;
    await sleep(10);
  }
  throw new Error('waitFor timed out; last=' + JSON.stringify(last));
}
function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}
function snapshot(freeMiB = 3072, diskFreeGiB = 75) {
  return {
    probedAt: '2030-01-02T03:04:05.000Z', platform: 'win32', arch: 'x64',
    ram: { totalBytes: 32 * 1024 ** 3, freeBytes: 12 * 1024 ** 3 },
    disk: { scope: 'plugin_data', totalBytes: 200 * 1024 ** 3, freeBytes: diskFreeGiB * 1024 ** 3 },
    gpus: [{ index: 0, name: 'Fake RTX 4060 Laptop GPU', totalVramBytes: 8 * 1024 ** 3, freeVramBytes: freeMiB * MiB, usedVramBytes: (8192 - freeMiB) * MiB, driverVersion: 'test' }],
    gpuStatus: 'available', gpuBackend: 'fake', gpuErrorCode: null,
  };
}
function launchSpec(overrides = {}) {
  return {
    runtimeId: 'test-runtime', modelId: 'test-model', executablePath: process.execPath,
    args: ['-e', 'setInterval(()=>{},1000)'], cwd: process.cwd(),
    gpuRequired: true, vramEstimateBytes: 100 * MiB, vramSafetyMarginBytes: 50 * MiB, idleTtlMs: 75,
    ...overrides,
  };
}
function realSpawnRecorder(calls) {
  return (exe, args, options) => {
    calls.push({ exe, args: [...args], options: { ...options } });
    return nodeSpawn(exe, [...args], {
      cwd: options.cwd, env: { ...options.env }, windowsHide: true, shell: false, stdio: ['ignore', 'pipe', 'pipe'],
    });
  };
}

test('GPU admission is serial, reuses the loaded runtime, reads live hardware each admission, and launches with safe argv', async () => {
  const dir = makeTempDir('dsh-runtime-serial-');
  const spawnCalls = [];
  let reads = 0;
  const supervisor = new MediaRuntimeSupervisor({
    cwd: dir, readHardware: async () => { reads += 1; return snapshot(); }, spawn: realSpawnRecorder(spawnCalls),
  });
  let first;
  let second;
  try {
    first = await supervisor.acquire(launchSpec({ idleTtlMs: 5000 }));
    assert.equal(spawnCalls.length, 1);
    assert.equal(reads, 1);
    assert.equal(spawnCalls[0].exe, process.execPath);
    assert.equal(Array.isArray(spawnCalls[0].args), true);
    assert.deepEqual(spawnCalls[0].args, ['-e', 'setInterval(()=>{},1000)']);
    assert.equal(spawnCalls[0].options.shell, false);
    assert.equal(spawnCalls[0].options.windowsHide, true);
    assert.deepEqual(spawnCalls[0].options.stdio, ['ignore', 'pipe', 'pipe']);
    let secondResolved = false;
    const secondPromise = supervisor.acquire(launchSpec({ idleTtlMs: 5000 })).then((lease) => { secondResolved = true; second = lease; return lease; });
    await sleep(120);
    assert.equal(secondResolved, false, 'a second GPU admission must wait for the first lease to release');
    assert.equal(spawnCalls.length, 1);
    assert.equal(reads, 1, 'no probe or launch occurs before the slot is free');
    first.release(); first = undefined;
    await secondPromise;
    assert.equal(secondResolved, true);
    assert.equal(reads, 2, 'the reused admission still reads live hardware');
    assert.equal(spawnCalls.length, 1, 'an idle matching runtime is reused rather than spawned twice');
    assert.equal(second.pid, spawnCalls.length === 1 ? supervisor.snapshot().pid : -1);
    second.release(); second = undefined;
  } finally {
    first?.release(); second?.release();
    await supervisor.dispose();
    cleanupDir(dir);
  }
});

test('live free VRAM plus configured safety margin gates each fresh launch; low VRAM never spawns a child', async () => {
  const dir = makeTempDir('dsh-runtime-vram-');
  const spawnCalls = [];
  let hw = snapshot(160);
  let reads = 0;
  const supervisor = new MediaRuntimeSupervisor({
    cwd: dir, readHardware: async () => { reads += 1; return hw; }, spawn: realSpawnRecorder(spawnCalls),
  });
  try {
    const lease = await supervisor.acquire(launchSpec());
    lease.release();
    await supervisor.unload();
    assert.equal(reads, 1);
    hw = snapshot(149); // required is 100 MiB estimate + 50 MiB margin = 150 MiB
    await assert.rejects(() => supervisor.acquire(launchSpec()), (error) => error instanceof MediaError && error.code === 'MEDIA_INSUFFICIENT_VRAM');
    assert.equal(reads, 2, 'live hardware is re-read for this admission');
    assert.equal(spawnCalls.length, 1, 'insufficient VRAM must not spawn');
    hw = snapshot(150);
    const admitted = await supervisor.acquire(launchSpec());
    assert.equal(reads, 3);
    assert.equal(spawnCalls.length, 2, 'exactly at the margin threshold with fresh free VRAM is allowed');
    admitted.release();
    await supervisor.unload();
  } finally {
    await supervisor.dispose();
    cleanupDir(dir);
  }
});

test('idle TTL unload kills the runtime and its child process tree, leaving no orphan or timer', async () => {
  const dir = makeTempDir('dsh-runtime-idle-');
  const pidFile = join(dir, 'child.pid');
  const supervisor = new MediaRuntimeSupervisor({ cwd: dir, readHardware: async () => snapshot() });
  try {
    const lease = await supervisor.acquire(launchSpec({ args: ['-e', TREE_SCRIPT, pidFile], idleTtlMs: 120 }));
    assert.ok(Number.isInteger(lease.pid) && lease.pid > 0);
    await waitFor(() => existsSync(pidFile));
    const grandchildPid = Number(readFileSync(pidFile, 'utf8').trim());
    assert.equal(alive(lease.pid), true);
    assert.equal(alive(grandchildPid), true);
    lease.release();
    assert.equal(supervisor.snapshot().state, 'running', 'process stays loaded until the idle TTL expires');
    await waitFor(() => supervisor.snapshot().state === 'idle');
    await waitFor(() => !alive(lease.pid) && !alive(grandchildPid));
    assert.equal(supervisor.snapshot().pid, null);
    assert.equal(alive(lease.pid), false);
    assert.equal(alive(grandchildPid), false, 'Windows taskkill /T /F must also clean the descendant process');
  } finally {
    await supervisor.dispose();
    cleanupDir(dir);
  }
});

test('timeout and abort terminate a running process tree and reject with stable codes', async () => {
  const dir = makeTempDir('dsh-runtime-cancel-');
  const pidFile = join(dir, 'child.pid');
  const supervisor = new MediaRuntimeSupervisor({ cwd: dir, readHardware: async () => snapshot() });
  try {
    // Timeout: wait for the script to create a grandchild, then let the deadline clean the whole tree.
    const timedOut = supervisor.run(launchSpec({ args: ['-e', TREE_SCRIPT, pidFile], idleTtlMs: 5000 }), { timeoutMs: 1200 });
    await waitFor(() => existsSync(pidFile));
    const timeoutTreePid = Number(readFileSync(pidFile, 'utf8').trim());
    await assert.rejects(() => timedOut, (error) => error instanceof MediaError && error.code === 'MEDIA_TIMEOUT');
    await waitFor(() => !alive(timeoutTreePid) && supervisor.snapshot().state === 'idle');
    rmSync(pidFile, { force: true });

    // Caller abort: cooperative cancel is a process-tree kill, not a graceful decode.
    const controller = new AbortController();
    const cancelled = supervisor.run(launchSpec({ args: ['-e', TREE_SCRIPT, pidFile], idleTtlMs: 5000 }), { timeoutMs: 15_000, signal: controller.signal });
    await waitFor(() => existsSync(pidFile));
    const cancelTreePid = Number(readFileSync(pidFile, 'utf8').trim());
    const runPid = supervisor.snapshot().pid;
    controller.abort();
    await assert.rejects(() => cancelled, (error) => error instanceof MediaError && error.code === 'MEDIA_CANCELLED');
    await waitFor(() => !alive(cancelTreePid) && !alive(runPid) && supervisor.snapshot().state === 'idle');
    assert.equal(alive(cancelTreePid), false);
    assert.equal(alive(runPid), false);
  } finally {
    await supervisor.dispose();
    cleanupDir(dir);
  }
});

test('host dispose kills an active runtime process and its descendants without waiting for idle TTL', async () => {
  const dir = makeTempDir('dsh-runtime-dispose-');
  const pidFile = join(dir, 'child.pid');
  const supervisor = new MediaRuntimeSupervisor({ cwd: dir, readHardware: async () => snapshot() });
  try {
    const lease = await supervisor.acquire(launchSpec({ args: ['-e', TREE_SCRIPT, pidFile], idleTtlMs: 60_000 }));
    await waitFor(() => existsSync(pidFile));
    const grandchildPid = Number(readFileSync(pidFile, 'utf8').trim());
    assert.equal(alive(grandchildPid), true);
    const pid = lease.pid;
    await supervisor.dispose();
    await waitFor(() => !alive(pid) && !alive(grandchildPid));
    assert.equal(supervisor.snapshot().state, 'disposed');
    assert.equal(alive(pid), false);
    assert.equal(alive(grandchildPid), false);
    lease.release();
  } finally {
    await supervisor.dispose();
    cleanupDir(dir);
  }
});

function modelFixture() {
  const sha = (value) => createHash('sha256').update(value).digest('hex');
  const runtimeBytes = Buffer.from('runtime-test-download');
  const modelBytes = Buffer.from('model-test-download');
  const artifact = (id, kind, bytes) => ({
    id, kind, component: id, version: 'test', sourceUrl: 'https://example.invalid/' + id, sha256: sha(bytes), sizeBytes: bytes.length,
    license: { name: 'MIT', url: 'https://example.invalid/license' }, verified: true, optional: false,
    install: { kind: 'file', fileName: id + '.bin', installedBytes: bytes.length }, notes: 'test',
  });
  return {
    runtimeBytes, modelBytes,
    manifest: {
      schemaVersion: 1, sourceDocuments: ['test'],
      artifacts: [artifact('test-runtime', 'runtime', runtimeBytes), artifact('test-model', 'model', modelBytes)],
      runtimes: [{ id: 'test-gpu-runtime', title: 'Test GPU runtime', artifactId: 'test-runtime', requiresGpu: true, verified: true, experimental: false, preferred: true, compatibleModelIds: ['test-model'], runtimeArgs: [], notes: 'test' }],
      tiers: [
        { id: 'light', title: 'Light', summary: 'Built-in', rationale: 'test', capabilities: ['light-probe'], requires: [], modelId: null, runtimeIds: [], downloadBytes: 0, diskEstimateBytes: 0, vramEstimateBytes: 0, vramBasis: 'none', licenseSummary: 'none', verified: true, recommended: false, optInQuality: false },
        { id: 'balanced', title: 'Balanced', summary: 'Model', rationale: 'test', capabilities: ['speech-to-text'], requires: ['test-runtime', 'test-model'], modelId: 'test-model', runtimeIds: ['test-gpu-runtime'], downloadBytes: runtimeBytes.length + modelBytes.length, diskEstimateBytes: runtimeBytes.length + modelBytes.length, vramEstimateBytes: 100 * MiB, vramBasis: 'test estimate', licenseSummary: 'MIT', verified: true, recommended: true, optInQuality: false },
        { id: 'high-quality', title: 'High', summary: 'Model', rationale: 'test', capabilities: ['speech-to-text'], requires: ['test-runtime', 'test-model'], modelId: 'test-model', runtimeIds: ['test-gpu-runtime'], downloadBytes: runtimeBytes.length + modelBytes.length, diskEstimateBytes: runtimeBytes.length + modelBytes.length, vramEstimateBytes: 100 * MiB, vramBasis: 'test estimate', licenseSummary: 'MIT', verified: true, recommended: false, optInQuality: true },
      ],
      excluded: [], notice: 'test',
    },
  };
}

function fakeFetch(runtimeBytes, modelBytes) {
  const calls = [];
  return {
    calls,
    impl: async (url, init) => {
      calls.push(url);
      const content = url.endsWith('/test-runtime') ? runtimeBytes : modelBytes;
      return { ok: true, status: 200, body: { async *[Symbol.asyncIterator]() { if (init.signal.aborted) throw new Error('aborted'); yield content; } } };
    },
  };
}

function fakeRuntimeSpawn({ stay = false } = {}) {
  const calls = [];
  const children = [];
  let nextPid = 42000;
  const spawn = (exe, args, options) => {
    const child = new EventEmitter();
    child.pid = nextPid++;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.exited = false;
    child.kill = () => {
      if (!child.exited) setImmediate(() => { child.exited = true; child.emit('exit', null, 'SIGKILL'); });
      return true;
    };
    calls.push({ exe, args: [...args], options: { ...options } });
    children.push(child);
    setImmediate(() => {
      if (child.exited) return;
      child.emit('spawn');
      if (!stay) {
        child.stdout.emit('data', Buffer.from('whisper.cpp version: 1.9.2\n'));
        child.exited = true;
        child.emit('exit', 0, null);
      }
    });
    return child;
  };
  return {
    calls, children, spawn,
    async status() { return { modelState: 'fake' }; },
    async killTree(pid) { for (const child of children) if (child.pid === pid) child.kill(); },
  };
}

async function waitForDownload(service, id) {
  return waitFor(async () => {
    const status = await service.status();
    return status.downloads.find((entry) => entry.artifactId === id).state === 'installed' ? status : null;
  });
}

test('apply seam smoke test serializes via supervisor options, checks live VRAM, records pass/error state, and resets after success', async () => {
  const fixture = modelFixture();
  const fetch = fakeFetch(fixture.runtimeBytes, fixture.modelBytes);
  const hardware = makeFakeHardware();
  const runtime = fakeRuntimeSpawn();
  const mounted = await mountMedia({
    tools: {}, attachments: {}, llm: {},
    runtimeOptions: {
      manifest: fixture.manifest,
      dependencies: { clock: makeClock().clock, hardware, fetch: fetch.impl, runtime },
    },
  });
  try {
    await mounted.service.selectTier('balanced');
    await mounted.service.downloadArtifact('test-runtime', true);
    await waitForDownload(mounted.service, 'test-runtime');
    await mounted.service.downloadArtifact('test-model', true);
    await waitForDownload(mounted.service, 'test-model');
    let status = await mounted.service.status();
    assert.equal(status.models.activeModel, 'test-model');
    assert.equal(status.models.state, 'ready');
    assert.equal(runtime.calls.length, 0, 'downloading/selecting never launches a runtime');

    const hardwareBeforeSmoke = hardware.calls.length;
    status = await mounted.service.runSmokeTest();
    assert.equal(runtime.calls.length, 1);
    assert.equal(runtime.calls[0].exe.startsWith(mounted.dataDir), true);
    assert.equal(runtime.calls[0].exe.endsWith('test-runtime.bin'), true);
    assert.deepEqual(runtime.calls[0].args, ['--version']);
    assert.equal(runtime.calls[0].options.shell, false);
    assert.equal(runtime.calls[0].options.windowsHide, true);
    assert.equal(hardware.calls.length > hardwareBeforeSmoke, true, 'smoke admission reads live hardware');
    assert.equal(status.runtime.lastSmoke.status, 'passed');
    assert.equal(status.runtime.lastSmoke.outputSummary, '1.9.2');
    assert.equal(status.runtime.state, 'idle');
    assert.equal(status.runtime.lastErrorCode, null);

    hardware.setSnapshot(snapshot(120)); // below 100 MiB + 512 MiB configured default margin
    await assert.rejects(() => mounted.service.runSmokeTest(), (error) => error instanceof MediaError && error.code === 'MEDIA_INSUFFICIENT_VRAM');
    status = await mounted.service.status();
    assert.equal(runtime.calls.length, 1, 'low VRAM must not spawn a runtime');
    assert.equal(status.runtime.state, 'error');
    assert.equal(status.runtime.lastSmoke.status, 'failed');
    assert.equal(status.runtime.lastSmoke.diagnosticCode, 'MEDIA_INSUFFICIENT_VRAM');
    assert.equal(status.models.state, 'error');

    hardware.setSnapshot(snapshot(3072));
    status = await mounted.service.runSmokeTest();
    assert.equal(runtime.calls.length, 2);
    assert.equal(status.runtime.lastSmoke.status, 'passed');
    assert.equal(status.runtime.state, 'idle');
    assert.equal(status.runtime.lastErrorCode, null);
  } finally {
    await mounted.dispose();
    cleanupDir(mounted.home);
  }
});

test('host dispose cancels an in-flight download and kills a running smoke process with no lingering timer or partial file', async () => {
  const fixture = modelFixture();
  // First part: keep a fetch stream open, then dispose the Host and verify abort + cleanup.
  let receivedResolve;
  const received = new Promise((resolve) => { receivedResolve = resolve; });
  const hangingFetch = async (url, init) => ({
    ok: true, status: 200,
    body: { async *[Symbol.asyncIterator]() {
      yield fixture.modelBytes.subarray(0, 4);
      receivedResolve();
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, 30_000);
        init.signal.addEventListener('abort', () => { clearTimeout(timer); reject(new DOMException('Aborted', 'AbortError')); }, { once: true });
      });
      yield fixture.modelBytes.subarray(4);
    } },
  });
  const downloadMount = await mountMedia({
    tools: {}, attachments: {}, llm: {},
    runtimeOptions: { manifest: fixture.manifest, dependencies: { clock: makeClock().clock, hardware: makeFakeHardware(), fetch: hangingFetch } },
  });
  try {
    await downloadMount.service.downloadArtifact('test-model', true);
    await received;
    const part = join(downloadMount.dataDir, 'downloads', 'test-model.part');
    await waitFor(() => existsSync(part));
    await downloadMount.dispose();
    await waitFor(() => !existsSync(part));
    assert.equal(existsSync(join(downloadMount.dataDir, 'artifacts', 'model', 'test-model')), false);
  } finally {
    await downloadMount.dispose();
    cleanupDir(downloadMount.home);
  }

  // Second part: a persistent fake smoke child is still running when dispose arrives.
  const fetch = fakeFetch(fixture.runtimeBytes, fixture.modelBytes);
  const hardware = makeFakeHardware();
  const runtime = fakeRuntimeSpawn({ stay: true });
  const smokeMount = await mountMedia({
    tools: {}, attachments: {}, llm: {},
    runtimeOptions: { manifest: fixture.manifest, dependencies: { clock: makeClock().clock, hardware, fetch: fetch.impl, runtime } },
  });
  try {
    await smokeMount.service.selectTier('balanced');
    await smokeMount.service.downloadArtifact('test-runtime', true);
    await waitForDownload(smokeMount.service, 'test-runtime');
    await smokeMount.service.downloadArtifact('test-model', true);
    await waitForDownload(smokeMount.service, 'test-model');
    const pending = smokeMount.service.runSmokeTest();
    await waitFor(() => runtime.calls.length === 1);
    assert.equal(runtime.children[0].exited, false);
    await smokeMount.dispose();
    await assert.rejects(() => pending, (error) => error instanceof MediaError && error.code === 'MEDIA_CANCELLED');
    await waitFor(() => runtime.children[0].exited === true);
    assert.equal(runtime.children[0].exited, true, 'dispose must kill the running smoke process tree');
  } finally {
    await smokeMount.dispose();
    cleanupDir(smokeMount.home);
  }
});
