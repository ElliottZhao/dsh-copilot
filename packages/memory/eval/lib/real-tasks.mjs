/** Offline validation that real-DSH coding task fixtures are solvable and their hidden tests reject stubs. */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { performance } from 'node:perf_hooks';

export const HIDDEN_TEST_FILENAME = '.eval-hidden-test.mjs';

/** Extra Node flags (for example a V8 heap cap) declared by a task's resource constraints. */
export function hiddenNodeArgsFor(task) {
  return Array.isArray(task.hiddenTestNodeArgs) ? task.hiddenTestNodeArgs.filter((arg) => typeof arg === 'string') : [];
}

/** Write task files below taskDir, refusing any relative path that escapes it. */
export function materializeTaskFiles(taskDir, files) {
  const root = resolve(taskDir);
  for (const [relativePath, content] of Object.entries(files)) {
    const target = resolve(root, relativePath);
    if (target !== root && !target.startsWith(root + sep)) throw Object.assign(new Error('task file escapes task directory'), { code: 'UNSAFE_TASK_PATH' });
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
}

function runNodeTest(args, cwd, timeoutMs) {
  const started = performance.now();
  const result = spawnSync(process.execPath, args, {
    cwd, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, windowsHide: true,
  });
  return {
    status: result.status,
    timedOut: result.error?.code === 'ETIMEDOUT',
    durationMs: Math.round(performance.now() - started),
  };
}

/**
 * For every fixture task: the stub must fail both visible and hidden tests, and its reference
 * solution must pass both under the same timeout/heap flags the real harness uses for hidden tests.
 * The returned report contains only task ids, booleans, durations and safe error codes.
 */
export function validateRealTasksFixture(fixture, options = {}) {
  const entries = [];
  const hiddenTimeout = options.hiddenTimeoutMs ?? fixture.hiddenTestTimeoutMs ?? 30000;
  const visibleTimeout = options.visibleTimeoutMs ?? 30000;
  for (const task of fixture.tasks) {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-real-task-validate-'));
    try {
      if (task.referenceSolutions === undefined || Object.keys(task.referenceSolutions).length === 0) {
        entries.push({ id: task.id, errorCode: 'missing-reference-solution', stubVisibleFailed: false, stubHiddenFailed: false, referenceVisiblePassed: false, referenceHiddenPassed: false, referenceHiddenDurationMs: 0 });
        continue;
      }
      materializeTaskFiles(dir, task.files);
      writeFileSync(join(dir, HIDDEN_TEST_FILENAME), task.hiddenTest);
      const nodeArgs = hiddenNodeArgsFor(task);
      const stubVisible = runNodeTest(['test.mjs'], dir, visibleTimeout);
      const stubHidden = runNodeTest([...nodeArgs, HIDDEN_TEST_FILENAME], dir, hiddenTimeout);
      materializeTaskFiles(dir, task.referenceSolutions);
      const referenceVisible = runNodeTest(['test.mjs'], dir, visibleTimeout);
      const referenceHidden = runNodeTest([...nodeArgs, HIDDEN_TEST_FILENAME], dir, hiddenTimeout);
      entries.push({
        id: task.id,
        stubVisibleFailed: stubVisible.status !== 0,
        stubHiddenFailed: stubHidden.status !== 0,
        referenceVisiblePassed: referenceVisible.status === 0 && !referenceVisible.timedOut,
        referenceHiddenPassed: referenceHidden.status === 0 && !referenceHidden.timedOut,
        referenceHiddenDurationMs: referenceHidden.durationMs,
      });
    } catch (error) {
      entries.push({ id: task.id, errorCode: typeof error?.code === 'string' ? error.code : 'validation-failed', stubVisibleFailed: false, stubHiddenFailed: false, referenceVisiblePassed: false, referenceHiddenPassed: false, referenceHiddenDurationMs: 0 });
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  }
  const passedEntries = entries.filter((entry) => entry.errorCode === undefined && entry.stubVisibleFailed && entry.stubHiddenFailed && entry.referenceVisiblePassed && entry.referenceHiddenPassed);
  const ok = entries.length === fixture.tasks.length && fixture.tasks.length > 0 && passedEntries.length === entries.length;
  return {
    schemaVersion: 1, kind: 'dsh-copilot-memory-real-task-fixture-validation', ok,
    summary: { tasks: entries.length, passed: passedEntries.length }, tasks: entries,
  };
}
