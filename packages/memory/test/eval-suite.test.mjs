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
