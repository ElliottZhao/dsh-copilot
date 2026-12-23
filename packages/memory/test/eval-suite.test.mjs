import './admit-provisioned-patch.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { Context } from '@deepseek-ai/cordis';
import * as memoryPlugin from '../dist/index.js';
import {
  cleanupHome, makeFakeCredentials, makeFakeSkills, makeFakeTools, makeTempHome, withEnv,
} from '../test-support/harness.mjs';

test('apply accepts deterministic runtime options for clock and domain ids', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const fixed = new Date('2030-01-02T03:04:05.000Z');
    let counter = 0;
    const ctx = new Context();
    const tools = makeFakeTools();
    ctx.provide('tools', tools);
    ctx.provide('skills', makeFakeSkills());
    ctx.provide('credentials', makeFakeCredentials());
    const plugin = {
      name: 'eval-memory-runtime-options',
      apply: (pluginCtx, config) => memoryPlugin.apply(pluginCtx, config, {
        clock: () => fixed,
        idGenerator: (prefix = 'id') => `${prefix}-${++counter}`,
      }),
    };
    const fiber = ctx.plugin(plugin, {});
    await fiber;
    const service = ctx.get('copilotMemory');
    const caller = { userId: 'owner', sessionId: 'eval-runtime' };
    const first = await service.rememberCandidate({ kind: 'fact', content: 'runtime seam deterministic marker', scope: 'user' }, caller);
    assert.equal(first.accepted, true);
    assert.equal(first.record.recordedAt, '2030-01-02T03:04:05.000Z');
    assert.equal(first.record.evidence.recordedAt, '2030-01-02T03:04:05.000Z');
    assert.match(first.record.id, /^mem_mem-\d+$/);
    const second = await service.rememberCandidate({ kind: 'fact', content: 'runtime seam second marker', scope: 'user' }, caller);
    assert.equal(second.accepted, true);
    assert.notEqual(second.record.id, first.record.id);
    assert.match(second.record.id, /^mem_mem-\d+$/);
    const cardMessage = await ctx.waterfall('agent/pre-step', {
      agent: { id: 'eval-runtime', session: { id: 'eval-runtime', header: {} } },
      messages: [{ id: 'u1', role: 'user', content: [{ type: 'text', text: 'deterministic marker' }], source: { kind: 'user' } }],
      turn: 1, step: 1, signal: new AbortController().signal,
    }, async () => ({ kind: 'enter', messages: [{ id: 'u1', role: 'user', content: [{ type: 'text', text: 'deterministic marker' }], source: { kind: 'user' } }] })).catch(() => undefined);
    void cardMessage;
    await fiber.dispose();
  } finally {
    restore();
    cleanupHome(home);
  }
});

import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadFixture, runOfflineEval, scanReportPrivacy } from '../eval/lib/eval.mjs';

test('offline evaluation fixtures pass all seven scenarios with deterministic, content-free reports', async () => {
  const fixture = loadFixture();
  const first = await runOfflineEval({ fixture });
  const second = await runOfflineEval({ fixture });
  assert.equal(first.summary.total, 7);
  assert.equal(first.summary.failed, 0);
  assert.equal(first.summary.passed, 7);
  assert.equal(first.summary.networkAttempts, 0, 'the offline network guard must never be tripped');
  assert.deepEqual(first.scenarios.map((entry) => entry.name), [
    'conflict', 'expiry', 'cross-scope', 'retrieval', 'deletion', 'task-experience', 'coding-task',
  ]);
  assert.equal(first.privacy.contentFree, true);
  assert.deepEqual(scanReportPrivacy(first, fixture).ok, true);
  const serialized = JSON.stringify(first);
  for (const marker of fixture.privacyDenylist) {
    assert.equal(serialized.includes(marker), false, `report must not leak fixture content: ${marker.slice(0, 12)}`);
  }
  assert.deepEqual(second, first, 'fixed clocks, IDs and doubles must make reports repeatable');
});

test('offline evaluation runner compares fixture truth instead of trusting scenario output', async () => {
  const fixture = loadFixture();
  const tampered = structuredClone(fixture);
  tampered.conflict.expected.seed.status = 'candidate';
  const report = await runOfflineEval({ fixture: tampered, scenarioNames: ['conflict'] });
  assert.equal(report.summary.total, 1);
  assert.equal(report.summary.failed, 1);
  assert.equal(report.scenarios[0].status, 'fail');
  assert.ok(report.scenarios[0].failures.some((failure) => failure.path === 'conflict.seed.status'));
  assert.equal(report.privacy.contentFree, true);
});

test('offline evaluation CLI is a repeatable entry point and exits zero only when all fixtures pass', () => {
  const script = fileURLToPath(new URL('../eval/run.mjs', import.meta.url));
  const run = spawnSync(process.execPath, [script, '--json'], { encoding: 'utf8', timeout: 120_000 });
  assert.equal(run.status, 0, run.stderr);
  const report = JSON.parse(run.stdout);
  assert.equal(report.kind, 'dsh-copilot-memory-offline-eval');
  assert.equal(report.summary.passed, 7);
  assert.equal(report.summary.failed, 0);
  assert.equal(report.summary.networkAttempts, 0);
  assert.equal(report.privacy.contentFree, true);
});


test('offline benchmark reports multi-round recall and deep-search latency with configurable budgets', async () => {
  const { runBenchmark } = await import('../eval/lib/benchmark.mjs');
  const report = await runBenchmark({
    rounds: 1, queriesPerRound: 2, datasetSize: 12, warmupRounds: 0, embeddingDimension: 16,
  });
  assert.equal(report.kind, 'dsh-copilot-memory-benchmark');
  assert.equal(report.parameters.rounds, 1);
  assert.equal(report.parameters.queriesPerRound, 2);
  assert.equal(report.parameters.datasetSize, 12);
  assert.equal(report.budgets.recallBudgetMs, 800);
  assert.equal(report.budgets.deepSearchBudgetMs, 3000);
  assert.equal(report.workloads.auto_recall_lexical.samples, 2);
  assert.equal(report.workloads.auto_recall_hybrid.samples, 2);
  assert.equal(report.workloads.deep_search_hybrid.samples, 2);
  assert.equal(report.workloads.auto_recall_lexical.budgetMs, 800);
  assert.equal(report.workloads.deep_search_hybrid.budgetMs, 3000);
  assert.equal(report.workloads.auto_recall_lexical.rerankCalls, 0);
  assert.equal(report.workloads.auto_recall_hybrid.rerankCalls, 0);
  assert.equal(report.privacy.contentFree, true);
  assert.equal(report.calibration.defaultsUnchanged, true);
  assert.ok(report.workloads.auto_recall_hybrid.p95Ms >= 0);
  assert.ok(report.workloads.deep_search_hybrid.p95Ms >= 0);
});

test('benchmark CLI is a repeatable entry point and reports content-free numbers', () => {
  const script = fileURLToPath(new URL('../eval/benchmark.mjs', import.meta.url));
  const run = spawnSync(process.execPath, [
    script, '--rounds', '1', '--queries', '1', '--dataset', '4', '--warmup', '0', '--dimension', '4', '--json',
  ], { encoding: 'utf8', timeout: 120_000 });
  assert.equal(run.status, 0, run.stderr);
  const report = JSON.parse(run.stdout);
  assert.equal(report.kind, 'dsh-copilot-memory-benchmark');
  assert.equal(report.privacy.contentFree, true);
  assert.equal(report.offline.networkAttempts, 0);
  assert.equal(report.budgetEnforcement.recallLocalFallbackCard, true, 'a slow query embedding still preserves locally matching recall cards');
  assert.equal(report.budgetEnforcement.deepFailOpen, true);
  assert.equal(report.calibration.defaultsUnchanged, true);
});

test('real-DSH comparison harness preflight refuses to fabricate model results without credentials', () => {
  const script = fileURLToPath(new URL('../eval/real-dsh.mjs', import.meta.url));
  const run = spawnSync(process.execPath, [script, '--json'], {
    encoding: 'utf8', timeout: 60_000,
    env: { ...process.env, DEEPSEEK_API_KEY: '' },
  });
  assert.equal(run.status, 2, 'preflight must report a blocker rather than pretend a real run occurred');
  const report = JSON.parse(run.stdout);
  assert.equal(report.kind, 'dsh-copilot-memory-real-host-eval');
  assert.equal(report.status, 'blocked');
  assert.equal(report.blocker, report.environment.dshAvailable ? 'missing-credential' : 'missing-dsh');
  assert.equal(report.privacy.contentFree, true);
  assert.equal(report.summary, undefined, 'no comparison result may be invented when blocked');
});

test('optional real-network and visibility probes refuse to run without explicit credentials or entry URL', () => {
  const benchmarkScript = fileURLToPath(new URL('../eval/benchmark-real.mjs', import.meta.url));
  const benchmark = spawnSync(process.execPath, [benchmarkScript, '--json'], {
    encoding: 'utf8', timeout: 60_000,
    env: { ...process.env, SILICONFLOW_API_KEY: '' },
  });
  assert.equal(benchmark.status, 2);
  const benchmarkReport = JSON.parse(benchmark.stdout);
  assert.equal(benchmarkReport.status, 'blocked');
  assert.equal(benchmarkReport.blocker, 'missing-credential');
  assert.equal(benchmarkReport.privacy.contentFree, true);

  const visibilityScript = fileURLToPath(new URL('../eval/verify-visibility.mjs', import.meta.url));
  const visibility = spawnSync(process.execPath, [visibilityScript, '--json'], {
    encoding: 'utf8', timeout: 60_000,
    env: { ...process.env, DSH_EVAL_URL: '' },
  });
  assert.equal(visibility.status, 2);
  assert.match(visibility.stderr, /DSH_EVAL_URL/);
});

// ---- follow-up eval expansion: real-DSH aggregation and content-free recall evidence ----
import {
  aggregateRealEval, observeRecallInjection,
} from '../eval/lib/real-dsh.mjs';
import { mkdirSync as fsMkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join as pathJoin } from 'node:path';
import { zstdCompressSync } from 'node:zlib';

test('real-DSH multi-trial aggregation keeps per-trial records and reports sample uncertainty honestly', () => {
  const taskIds = ['task-a', 'task-b'];
  const arms = ['baseline', 'memory'];
  const results = [];
  for (const taskId of taskIds) {
    for (const arm of arms) {
      for (let trial = 1; trial <= 3; trial += 1) {
        const memoryPass = arm === 'memory' && ((taskId === 'task-a' && trial <= 2) || (taskId === 'task-b' && trial === 1));
        results.push({
          taskId, arm, trial, category: 'completed', exitCode: 0,
          durationMs: 1000 + trial + (arm === 'memory' ? -200 : 0),
          hiddenTestPassed: memoryPass,
          recall: {
            sessionLogsScanned: 1, matchedSessionLogs: 1, userMessages: 4,
            recallInjected: arm === 'memory', recallMessageCount: arm === 'memory' ? 1 : 0, sessionLogErrors: 0,
          },
        });
      }
    }
  }
  const report = aggregateRealEval({ results, taskIds, arms });
  assert.equal(report.armAggregates.length, 4);
  const aMemory = report.armAggregates.find((entry) => entry.taskId === 'task-a' && entry.arm === 'memory');
  assert.equal(aMemory.trials, 3);
  assert.equal(aMemory.evaluated, 3);
  assert.equal(aMemory.passed, 2);
  assert.equal(Math.round(aMemory.passRate * 10000), 6667);
  assert.ok(aMemory.passRateWilson95.low < aMemory.passRate);
  assert.ok(aMemory.passRateWilson95.high > aMemory.passRate);
  assert.deepEqual(aMemory.durationMs, { samples: 3, totalMs: 2406, minMs: 801, p50Ms: 802, meanMs: 802, maxMs: 803 });
  assert.equal(aMemory.recallInjectedRuns, 3);
  assert.equal(aMemory.recallMessageCount, 3);
  const aBaseline = report.armAggregates.find((entry) => entry.taskId === 'task-a' && entry.arm === 'baseline');
  assert.equal(aBaseline.passed, 0);
  assert.equal(aBaseline.recallInjectedRuns, 0);
  assert.deepEqual(aBaseline.durationMs, { samples: 3, totalMs: 3006, minMs: 1001, p50Ms: 1002, meanMs: 1002, maxMs: 1003 });
  assert.equal(report.results, results, 'per-trial records must be retained by reference');
  const comparison = report.comparisons.find((entry) => entry.taskId === 'task-a');
  assert.equal(comparison.baselinePassed, 0);
  assert.equal(comparison.memoryPassed, 2);
  assert.equal(comparison.passDelta, 2);
  assert.equal(comparison.baseline.passed, 0);
  assert.equal(comparison.memory.passed, 2);
  assert.equal(report.summary.memoryPassed, 3);
  assert.equal(report.summary.baselinePassed, 0);
  assert.equal(report.summary.passDelta, 3);
  assert.equal(report.summary.memoryDurationMs, 4812);
  assert.equal(report.summary.baselineDurationMs, 6012);
  assert.equal(report.summary.durationDeltaMs, -1200);
  assert.equal(report.summary.meanDurationDeltaMs, -200);
  assert.equal(report.summary.conclusion, 'observed-pass-advantage-in-sample');
  assert.equal(report.summary.generalNetBenefitEstablished, false);
  assert.match(report.summary.claimScope, /sample/i);
  assert.deepEqual(report.summary.sampleSize, {
    tasks: 2, arms: 2, trialsPerTaskArm: 3, plannedRecords: 12, recordedResults: 12,
  });
  assert.deepEqual(report.summary.taskOutcomes, { memoryHigher: 2, memoryLower: 0, tied: 0 });
  assert.ok(report.summary.uncertainty.perArmWilson95.baseline.low <= 0.0001);
  assert.ok(report.summary.uncertainty.perArmWilson95.memory.low > 0);
  assert.ok(report.summary.uncertainty.perArmWilson95.memory.high <= 1);
  const blocked = aggregateRealEval({ results, taskIds, arms, blocked: true });
  assert.equal(blocked.summary.conclusion, 'not-established');
  assert.equal(blocked.summary.generalNetBenefitEstablished, false);
});

test('recall-injection evidence comes only from session message sources and stores no text', () => {
  const home = mkdtempSync(pathJoin(tmpdir(), 'dsh-real-recall-evidence-'));
  try {
    const taskDir = pathJoin(home, 'runs', 'task-a', 'memory', 'trial-1');
    fsMkdirSync(taskDir, { recursive: true });
    const logDir = pathJoin(home, 'sessions', 'encoded-folder', 'session-x');
    fsMkdirSync(logDir, { recursive: true });
    const events = [
      { type: 'session', version: 4, id: 'x', cwd: taskDir },
      { type: 'user/message', seq: 1, data: { role: 'user', content: [{ type: 'text', text: 'SENSITIVE_QUERY_MARKER' }], source: { kind: 'user' } } },
      { type: 'assistant/message', seq: 2, data: { message: { content: [{ type: 'text', text: 'SENSITIVE_ASSISTANT_MARKER' }] } } },
      { type: 'user/message', seq: 3, data: { role: 'user', content: [{ type: 'text', text: 'SENSITIVE_RECALL_MARKER' }], source: { kind: 'copilot-memory', form: 'recall' } } },
      { type: 'user/message', seq: 4, data: { role: 'user', content: [{ type: 'text', text: 'SENSITIVE_OTHERMEMO_MARKER' }], source: { kind: 'copilot-memory', form: 'notice' } } },
    ];
    writeFileSync(pathJoin(logDir, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(events.map((entry) => JSON.stringify(entry)).join('\n') + '\n')));
    const otherDir = pathJoin(home, 'runs', 'task-b', 'memory', 'trial-1');
    fsMkdirSync(otherDir, { recursive: true });
    const otherEvents = [
      { type: 'session', version: 4, id: 'y', cwd: otherDir },
      { type: 'user/message', seq: 1, data: { role: 'user', content: [{ type: 'text', text: 'SENSITIVE_OTHER_CWD_MARKER' }], source: { kind: 'copilot-memory', form: 'recall' } } },
    ];
    writeFileSync(pathJoin(home, 'sessions', 'other.jsonl'), otherEvents.map((entry) => JSON.stringify(entry)).join('\n') + '\n');
    const observed = observeRecallInjection({ home, taskDir });
    assert.deepEqual(observed, {
      sessionLogsScanned: 2, matchedSessionLogs: 1, userMessages: 3, recallInjected: true,
      recallMessageCount: 1, sessionLogErrors: 0,
    });
    const serialized = JSON.stringify(observed);
    for (const marker of ['SENSITIVE_QUERY_MARKER', 'SENSITIVE_ASSISTANT_MARKER', 'SENSITIVE_RECALL_MARKER', 'SENSITIVE_OTHERMEMO_MARKER', 'SENSITIVE_OTHER_CWD_MARKER']) {
      assert.equal(serialized.includes(marker), false, 'observation must be content-free');
    }
    const baselineTaskDir = pathJoin(home, 'runs', 'task-a', 'baseline', 'trial-1');
    fsMkdirSync(baselineTaskDir, { recursive: true });
    const baselineDir = pathJoin(home, 'sessions', 'baseline-session');
    fsMkdirSync(baselineDir, { recursive: true });
    writeFileSync(pathJoin(baselineDir, 'session.v4.jsonl'), [
      { type: 'session', version: 4, id: 'z', cwd: baselineTaskDir },
      { type: 'user/message', seq: 1, data: { role: 'user', content: [{ type: 'text', text: 'SENSITIVE_BASELINE_QUERY' }], source: { kind: 'user' } } },
    ].map((entry) => JSON.stringify(entry)).join('\n') + '\n');
    const baselineObserved = observeRecallInjection({ home, taskDir: baselineTaskDir });
    assert.equal(baselineObserved.sessionLogsScanned, 3);
    assert.equal(baselineObserved.matchedSessionLogs, 1);
    assert.equal(baselineObserved.userMessages, 1);
    assert.equal(baselineObserved.recallInjected, false);
    assert.equal(baselineObserved.recallMessageCount, 0);
    const missing = observeRecallInjection({ home: pathJoin(home, 'no-such-home'), taskDir });
    assert.equal(missing.sessionLogsScanned, 0);
    assert.equal(missing.recallInjected, false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});


import { validateRealTasksFixture } from '../eval/lib/real-tasks.mjs';
import { readFileSync as fsReadFileSync } from 'node:fs';

test('real-DSH task fixtures are solvable: stubs fail, reference solutions pass visible and hidden tests under resource limits', () => {
  const fixture = JSON.parse(fsReadFileSync(new URL('../eval/fixtures/real-tasks.json', import.meta.url), 'utf8'));
  assert.equal(fixture.version, 2);
  assert.ok(fixture.tasks.length >= 4);
  for (const task of fixture.tasks) {
    assert.equal(typeof task.prompt, 'string');
    assert.ok(Array.isArray(task.seedMemories) && task.seedMemories.length >= 1);
    assert.ok(task.hiddenTest.length > 0);
    assert.ok(task.referenceSolutions && Object.keys(task.referenceSolutions).length > 0, task.id + ' needs reference solutions');
  }
  const constrained = fixture.tasks.filter((task) => Array.isArray(task.hiddenTestNodeArgs) && task.resourceConstraints?.timeLimitMs > 0);
  assert.ok(constrained.length >= 2, 'at least two tasks must enforce runtime/heap constraints');
  assert.ok(constrained.every((task) => task.resourceConstraints.heapLimitMb > 0 && task.hiddenTestNodeArgs.some((arg) => arg.startsWith('--max-old-space-size='))));
  const report = validateRealTasksFixture(fixture);
  assert.equal(report.ok, true, JSON.stringify(report.tasks));
  assert.equal(report.tasks.length, fixture.tasks.length);
  for (const entry of report.tasks) {
    assert.equal(entry.stubVisibleFailed, true);
    assert.equal(entry.stubHiddenFailed, true);
    assert.equal(entry.referenceVisiblePassed, true);
    assert.equal(entry.referenceHiddenPassed, true);
    assert.ok(entry.referenceHiddenDurationMs >= 0);
  }
  assert.deepEqual(report.tasks.map((entry) => entry.id), ['real-task-pagination', 'real-task-duration', 'real-task-sliding-max', 'real-task-merge-intervals']);
  assert.equal(JSON.stringify(report).includes('EVAL_REAL_TASK_MARKER'), false, 'validation report is content-free');
  const missingReference = JSON.parse(JSON.stringify(fixture));
  delete missingReference.tasks[0].referenceSolutions;
  const rejected = validateRealTasksFixture(missingReference);
  assert.equal(rejected.ok, false);
  assert.ok(rejected.tasks[0].errorCode, 'a task without a reference solution is rejected honestly');
});


test('real-DSH preflight declares the multi-trial plan and resource-constrained tasks without calling a model', () => {
  const script = fileURLToPath(new URL('../eval/real-dsh.mjs', import.meta.url));
  const fixture = JSON.parse(fsReadFileSync(new URL('../eval/fixtures/real-tasks.json', import.meta.url), 'utf8'));
  const run = spawnSync(process.execPath, [script, '--trials', '3', '--json'], {
    encoding: 'utf8', timeout: 60_000, env: { ...process.env, DEEPSEEK_API_KEY: '' },
  });
  assert.equal(run.status, 2);
  const report = JSON.parse(run.stdout);
  assert.equal(report.schemaVersion, 2);
  assert.equal(report.status, 'blocked');
  assert.equal(report.parameters.trials, 3);
  assert.equal(report.parameters.tasks, fixture.tasks.length);
  assert.equal(report.parameters.arms, 2);
  assert.equal(report.parameters.plannedRuns, fixture.tasks.length * 2 * 3);
  assert.equal(report.tasks.length, fixture.tasks.length);
  const sliding = report.tasks.find((task) => task.id === 'real-task-sliding-max');
  assert.deepEqual(sliding.hiddenTestNodeArgs, ['--max-old-space-size=96']);
  assert.equal(sliding.resourceConstraints.timeLimitMs, 2000);
  assert.equal(report.taskIds, undefined);
  assert.equal(report.summary, undefined);
  assert.equal(report.privacy.contentFree, true);
  const bad = spawnSync(process.execPath, [script, '--trials', '0', '--json'], { encoding: 'utf8', timeout: 60_000 });
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /--trials/);
});


import {
  QUERY_PROBES as REAL_NETWORK_QUERY_PROBES, DOCUMENT_PROBES as REAL_NETWORK_DOCUMENT_PROBES,
  summarizeLatencySamples, bootstrapPercentileCI, latencyWithUncertainty,
} from '../eval/lib/real-network.mjs';

test('real-network benchmark helpers expand synthetic probes and report latency uncertainty', () => {
  assert.ok(Array.isArray(REAL_NETWORK_QUERY_PROBES) && REAL_NETWORK_QUERY_PROBES.length >= 10);
  assert.ok(REAL_NETWORK_QUERY_PROBES.every((probe) => typeof probe === 'string' && probe.length > 10));
  assert.equal(new Set(REAL_NETWORK_QUERY_PROBES).size, REAL_NETWORK_QUERY_PROBES.length);
  assert.ok(REAL_NETWORK_DOCUMENT_PROBES.length >= 6);
  const hundred = Array.from({ length: 100 }, (_, index) => index + 1);
  const summary = summarizeLatencySamples(hundred);
  assert.deepEqual(summary, { samples: 100, minMs: 1, p50Ms: 50, p95Ms: 95, p99Ms: 99, maxMs: 100, meanMs: 50.5 });
  assert.deepEqual(summarizeLatencySamples([7]), { samples: 1, minMs: 7, p50Ms: 7, p95Ms: 7, p99Ms: 7, maxMs: 7, meanMs: 7 });
  assert.equal(summarizeLatencySamples([]).samples, 0);
  assert.equal(summarizeLatencySamples([]).p95Ms, null);
  const constant = bootstrapPercentileCI([123, 123, 123, 123], { fraction: 0.95, resamples: 200, seed: 7 });
  assert.equal(constant.lowMs, 123);
  assert.equal(constant.highMs, 123);
  assert.equal(constant.confidence, 0.95);
  const first = bootstrapPercentileCI(hundred, { fraction: 0.95, resamples: 500, seed: 42 });
  const second = bootstrapPercentileCI(hundred, { fraction: 0.95, resamples: 500, seed: 42 });
  assert.deepEqual(first, second, 'bootstrap must be deterministic for repeatable reports');
  assert.ok(first.lowMs <= summary.p95Ms && first.highMs >= summary.p95Ms);
  assert.ok(first.lowMs >= 1 && first.highMs <= 100);
  const withUncertainty = latencyWithUncertainty(hundred);
  assert.equal(withUncertainty.samples, 100);
  assert.equal(withUncertainty.confidenceIntervals.p50Ms.lowMs <= 50, true);
  assert.equal(withUncertainty.confidenceIntervals.p50Ms.highMs >= 50, true);
  assert.equal(withUncertainty.confidenceIntervals.p95Ms.fraction, 0.95);
  assert.equal(bootstrapPercentileCI([], {}), null);
});

test('real-network benchmark preflight records planned sample size when credentials are absent', () => {
  const script = fileURLToPath(new URL('../eval/benchmark-real.mjs', import.meta.url));
  const run = spawnSync(process.execPath, [script, '--rounds', '7', '--queries', '5', '--warmup', '1', '--json'], {
    encoding: 'utf8', timeout: 60_000, env: { ...process.env, SILICONFLOW_API_KEY: '' },
  });
  assert.equal(run.status, 2);
  const report = JSON.parse(run.stdout);
  assert.equal(report.status, 'blocked');
  assert.equal(report.blocker, 'missing-credential');
  assert.equal(report.parameters.rounds, 7);
  assert.equal(report.parameters.queriesPerRound, 5);
  assert.equal(report.parameters.warmupRounds, 1);
  assert.equal(report.parameters.plannedMeasuredIterations, 35);
  assert.equal(report.privacy.contentFree, true);
  assert.equal(report.privacy.keyLeaked, false);
  assert.equal(report.privacy.syntheticProbeTextsStored, false);
});
