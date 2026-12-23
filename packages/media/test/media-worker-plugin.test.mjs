import test from 'node:test';
import assert from 'node:assert/strict';
import { Context } from '@deepseek-ai/cordis';
import * as mediaPlugin from '../dist/index.js';
import { cleanupDir, makeTempDir, withEnv } from '../test-support/harness.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(predicate, timeoutMs = 5000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await sleep(10);
  }
  throw new Error('waitFor timed out: ' + label);
}
function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}

test('plugin lifecycle owns one lazy worker per instance, drains on unload, and starts fresh on hot reload', async () => {
  const home = makeTempDir('dsh-media-worker-plugin-');
  const restore = withEnv(home);
  try {
    const ctx = new Context();
    const fiber = ctx.plugin(mediaPlugin, {});
    await fiber;
    const worker = ctx.get('copilotMediaWorker');
    assert.ok(worker, 'plugin instance provides its media worker supervisor');
    assert.equal(worker.state, 'stopped');
    assert.equal(worker.snapshot().spawnCount, 0, 'plugin boot must not spawn the worker eagerly');
    const pong = await worker.request('ping');
    assert.equal(pong.pong, true);
    const firstPid = worker.pid;
    assert.ok(Number.isInteger(firstPid) && firstPid > 0);
    assert.equal((await worker.request('status')).workerPid, firstPid);
    assert.equal(worker.pid, firstPid, 'one plugin instance keeps one worker');
    assert.equal(worker.snapshot().spawnCount, 1);

    const pending = worker.request('ping', { delayMs: 5000 });
    const rejected = assert.rejects(pending, (error) => error.code === 'CANCELLED');
    await sleep(30);
    await fiber.dispose();
    await rejected;
    await waitFor(() => worker.state === 'stopped' && worker.pid === null, 5000, 'worker stopped on plugin dispose');
    await waitFor(() => !alive(firstPid), 5000, 'worker process ended on plugin dispose');
    assert.equal(ctx.get('copilotMediaWorker'), undefined);

    const fiber2 = ctx.plugin(mediaPlugin, {});
    await fiber2;
    const worker2 = ctx.get('copilotMediaWorker');
    assert.ok(worker2);
    assert.notEqual(worker2, worker, 'hot reload creates a fresh plugin-owned worker instance');
    assert.equal(worker2.snapshot().spawnCount, 0, 'hot reload is also lazy');
    const pong2 = await worker2.request('ping');
    assert.equal(pong2.pong, true);
    const secondPid = worker2.pid;
    assert.notEqual(secondPid, firstPid);
    await fiber2.dispose();
    await waitFor(() => worker2.state === 'stopped' && worker2.pid === null, 5000, 'second worker stopped on dispose');
    await waitFor(() => !alive(secondPid), 5000, 'second worker process ended');
  } finally {
    restore();
    cleanupDir(home);
  }
});
