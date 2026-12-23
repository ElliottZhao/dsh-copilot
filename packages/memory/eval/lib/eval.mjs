/** Offline evaluation runner over public memory seams with deterministic doubles and real temporary SQLite. */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { withOfflineNetworkGuard } from './doubles.mjs';
import { runConflict } from '../scenarios/conflict.mjs';
import { runExpiry } from '../scenarios/expiry.mjs';
import { runCrossScope } from '../scenarios/cross-scope.mjs';
import { runRetrieval } from '../scenarios/retrieval.mjs';
import { runDeletion } from '../scenarios/deletion.mjs';
import { runTaskExperience } from '../scenarios/task-experience.mjs';
import { runCodingTask } from '../scenarios/coding-task.mjs';

export const OFFLINE_FIXTURE_PATH = fileURLToPath(new URL('../fixtures/offline-eval.json', import.meta.url));

import { brandFixtureCallers } from './fixture-branding.mjs';

export function loadFixture(path = OFFLINE_FIXTURE_PATH) {
  return brandFixtureCallers(JSON.parse(readFileSync(path, 'utf8')));
}

export const SCENARIOS = [
  { name: 'conflict', fixtureKey: 'conflict', run: runConflict },
  { name: 'expiry', fixtureKey: 'expiry', run: runExpiry },
  { name: 'cross-scope', fixtureKey: 'crossScope', run: runCrossScope },
  { name: 'retrieval', fixtureKey: 'retrieval', run: runRetrieval },
  { name: 'deletion', fixtureKey: 'deletion', run: runDeletion },
  { name: 'task-experience', fixtureKey: 'taskExperience', run: runTaskExperience },
  { name: 'coding-task', fixtureKey: 'codingTask', run: runCodingTask },
];

function comparePath(path, expected, actual, failures) {
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual) || actual.length !== expected.length) {
      failures.push({ path, expected, actual });
      return;
    }
    for (let index = 0; index < expected.length; index += 1) {
      comparePath(`${path}[${index}]`, expected[index], actual[index], failures);
    }
    return;
  }
  if (expected !== null && typeof expected === 'object') {
    if (actual === null || typeof actual !== 'object' || Array.isArray(actual)) {
      failures.push({ path, expected, actual });
      return;
    }
    for (const [key, value] of Object.entries(expected)) {
      if (!(key in actual)) {
        failures.push({ path: `${path}.${key}`, expected: value, actual: '<missing>' });
        continue;
      }
      comparePath(`${path}.${key}`, value, actual[key], failures);
    }
    return;
  }
  if (!Object.is(expected, actual)) failures.push({ path, expected, actual });
}

export function countExpectedChecks(expected) {
  if (Array.isArray(expected)) return 1;
  if (expected !== null && typeof expected === 'object') {
    return Object.values(expected).reduce((sum, value) => sum + countExpectedChecks(value), 0);
  }
  return 1;
}

export function scanReportPrivacy(report, fixture) {
  const serialized = JSON.stringify(report);
  const leaked = fixture.privacyDenylist.filter((marker) => typeof marker === 'string' && marker.length > 0 && serialized.includes(marker));
  return { ok: leaked.length === 0, denylistChecked: fixture.privacyDenylist.length, leakedCount: leaked.length };
}

export async function runOfflineEval({ fixture, scenarioNames } = {}) {
  const loaded = fixture ?? loadFixture();
  const selected = scenarioNames === undefined || scenarioNames.length === 0
    ? SCENARIOS
    : SCENARIOS.filter((entry) => scenarioNames.includes(entry.name));
  const scenarioReports = [];
  const { networkAttempts } = await withOfflineNetworkGuard(async () => {
    for (const scenario of selected) {
      const expected = loaded[scenario.fixtureKey]?.expected;
      if (expected === undefined) {
        scenarioReports.push({
          name: scenario.name, status: 'fail', checks: { passed: 0, failed: 1 },
          failures: [{ path: `<fixture>.${scenario.fixtureKey}.expected`, expected: 'object', actual: '<missing>' }],
        });
        continue;
      }
      try {
        const observations = await scenario.run(loaded);
        const failures = [];
        comparePath(scenario.name, expected, observations, failures);
        const total = countExpectedChecks(expected);
        scenarioReports.push({
          name: scenario.name,
          status: failures.length === 0 ? 'pass' : 'fail',
          checks: { passed: Math.max(0, total - failures.length), failed: failures.length },
          failures,
        });
      } catch (error) {
        if (process.env.EVAL_DEBUG === '1') process.stderr.write(`${scenario.name}: ${error?.stack ?? error}\n`);
        scenarioReports.push({
          name: scenario.name,
          status: 'fail',
          checks: { passed: 0, failed: 1 },
          failures: [{ path: scenario.name, expected: 'scenario completion', actual: `exception:${error?.code ?? error?.name ?? 'Error'}` }],
        });
      }
    }
  });
  const summary = {
    total: scenarioReports.length,
    passed: scenarioReports.filter((entry) => entry.status === 'pass').length,
    failed: scenarioReports.filter((entry) => entry.status !== 'pass').length,
    checksPassed: scenarioReports.reduce((sum, entry) => sum + entry.checks.passed, 0),
    checksFailed: scenarioReports.reduce((sum, entry) => sum + entry.checks.failed, 0),
    networkAttempts,
  };
  const report = {
    schemaVersion: 1,
    kind: 'dsh-copilot-memory-offline-eval',
    fixtureVersion: loaded.version,
    runtime: {
      nodeMajor: Number(process.versions.node.split('.')[0]),
      deterministicClock: loaded.clock.start,
      deterministicIds: 'prefix-counters',
      offlineNetworkGuard: 'global-fetch-throws',
    },
    scenarios: scenarioReports,
    summary,
  };
  const privacy = scanReportPrivacy(report, loaded);
  report.privacy = { contentFree: privacy.ok, denylistChecked: privacy.denylistChecked, leakedCount: privacy.leakedCount };
  if (!privacy.ok) throw new Error('offline evaluation report failed the content-free privacy scan');
  return report;
}

export function formatEvalSummary(report) {
  const lines = [
    `offline evaluation: ${report.summary.passed}/${report.summary.total} scenarios passed, ${report.summary.checksPassed} checks passed, ${report.summary.checksFailed} failed; network attempts=${report.summary.networkAttempts}; content-free=${report.privacy.contentFree}`,
  ];
  for (const scenario of report.scenarios) {
    lines.push(`- ${scenario.name}: ${scenario.status} (${scenario.checks.passed} passed, ${scenario.checks.failed} failed)`);
    for (const failure of scenario.failures.slice(0, 8)) {
      lines.push(`    ${failure.path}: expected=${JSON.stringify(failure.expected)} actual=${JSON.stringify(failure.actual)}`);
    }
  }
  return lines.join('\n');
}
