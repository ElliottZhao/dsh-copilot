/** Pure aggregation and content-free session observation helpers for the real DSH eval harness. */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';

const ARM_ORDER = ['baseline', 'memory'];

/** Round a finite number to a fixed number of decimal places; null stays null. */
export function roundTo(value, digits = 2) {
  if (value === null || value === undefined || !Number.isFinite(value)) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/** Wilson score interval for a binomial proportion; descriptive only for this tiny sample. */
export function wilsonInterval(successes, total, z = 1.96) {
  if (!Number.isFinite(successes) || !Number.isFinite(total) || total <= 0) return null;
  const p = successes / total;
  const denominator = 1 + (z * z) / total;
  const center = (p + (z * z) / (2 * total)) / denominator;
  const half = (z * Math.sqrt((p * (1 - p)) / total + (z * z) / (4 * total * total))) / denominator;
  return { low: roundTo(Math.max(0, center - half), 4), high: roundTo(Math.min(1, center + half), 4) };
}

/** Min/median/mean/max summary of numeric durations; median averages the two middle values for even n. */
export function durationStats(durations) {
  const sorted = [...durations].sort((left, right) => left - right);
  const samples = sorted.length;
  if (samples === 0) return { samples: 0, totalMs: 0, minMs: null, p50Ms: null, meanMs: null, maxMs: null };
  const totalMs = sorted.reduce((sum, value) => sum + value, 0);
  const middle = Math.floor(samples / 2);
  const median = samples % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
  return {
    samples, totalMs, minMs: sorted[0], p50Ms: roundTo(median, 1),
    meanMs: roundTo(totalMs / samples, 1), maxMs: sorted[samples - 1],
  };
}

function orderedArms(arms) {
  const unique = [...new Set(arms)];
  return [...unique].sort((left, right) => {
    const li = ARM_ORDER.indexOf(left); const ri = ARM_ORDER.indexOf(right);
    return (li === -1 ? ARM_ORDER.length : li) - (ri === -1 ? ARM_ORDER.length : ri) || left.localeCompare(right);
  });
}

/**
 * Aggregate per-trial real-DSH records into per task/arm statistics plus a sample-scoped summary.
 * The summary never claims a general net benefit: trials reuse fixed tasks and one model/provider.
 */
export function aggregateRealEval({ results, taskIds, arms, blocked = false, trialsPerTaskArm: plannedTrialsPerTaskArm }) {
  const ordered = orderedArms(arms);
  const armAggregates = [];
  for (const taskId of taskIds) {
    for (const arm of ordered) {
      const records = results.filter((entry) => entry.taskId === taskId && entry.arm === arm)
        .sort((left, right) => (left.trial ?? 0) - (right.trial ?? 0));
      const evaluated = records.filter((entry) => entry.hiddenTestPassed === true || entry.hiddenTestPassed === false).length;
      const passed = records.filter((entry) => entry.hiddenTestPassed === true).length;
      const categories = {};
      for (const record of records) categories[record.category] = (categories[record.category] ?? 0) + 1;
      const recallRecords = records.filter((entry) => entry.recall !== undefined && entry.recall !== null);
      armAggregates.push({
        taskId, arm, trials: records.length, evaluated, passed, failed: evaluated - passed,
        passRate: evaluated > 0 ? roundTo(passed / evaluated, 4) : null,
        passRateWilson95: wilsonInterval(passed, evaluated),
        categoryCounts: categories,
        durationMs: durationStats(records.map((entry) => entry.durationMs)),
        recallInjectedRuns: recallRecords.filter((entry) => entry.recall.recallInjected === true).length,
        recallMessageCount: recallRecords.reduce((sum, entry) => sum + (entry.recall.recallMessageCount ?? 0), 0),
      });
    }
  }
  const comparisons = taskIds.map((taskId) => {
    const baseline = armAggregates.find((entry) => entry.taskId === taskId && entry.arm === 'baseline') ?? null;
    const memory = armAggregates.find((entry) => entry.taskId === taskId && entry.arm === 'memory') ?? null;
    const passDelta = baseline !== null && memory !== null ? memory.passed - baseline.passed : null;
    const passRateDelta = baseline !== null && memory !== null && baseline.passRate !== null && memory.passRate !== null
      ? roundTo(memory.passRate - baseline.passRate, 4) : null;
    return {
      taskId, trials: { baseline: baseline?.trials ?? null, memory: memory?.trials ?? null },
      baselinePassed: baseline?.passed ?? null, memoryPassed: memory?.passed ?? null,
      baselineEvaluated: baseline?.evaluated ?? null, memoryEvaluated: memory?.evaluated ?? null,
      baselinePassRate: baseline?.passRate ?? null, memoryPassRate: memory?.passRate ?? null,
      passDelta, passRateDelta, baseline, memory,
    };
  });
  const totals = (arm) => {
    const entries = armAggregates.filter((entry) => entry.arm === arm);
    const trialRecords = results.filter((entry) => entry.arm === arm);
    const evaluated = entries.reduce((sum, entry) => sum + entry.evaluated, 0);
    const passed = entries.reduce((sum, entry) => sum + entry.passed, 0);
    const recallRecords = trialRecords.filter((entry) => entry.recall !== undefined && entry.recall !== null);
    return {
      trials: trialRecords.length, evaluated, passed,
      passRate: evaluated > 0 ? roundTo(passed / evaluated, 4) : null,
      passRateWilson95: wilsonInterval(passed, evaluated),
      durationMs: durationStats(trialRecords.map((entry) => entry.durationMs)),
      recallInjectedRuns: recallRecords.filter((entry) => entry.recall.recallInjected === true).length,
      recallMessageCount: recallRecords.reduce((sum, entry) => sum + (entry.recall.recallMessageCount ?? 0), 0),
    };
  };
  const armTotals = {};
  for (const arm of ordered) armTotals[arm] = totals(arm);
  const baselineTotals = armTotals.baseline ?? { trials: 0, evaluated: 0, passed: 0, passRate: null, durationMs: durationStats([]) };
  const memoryTotals = armTotals.memory ?? { trials: 0, evaluated: 0, passed: 0, passRate: null, durationMs: durationStats([]) };
  const memoryPassed = memoryTotals.passed; const baselinePassed = baselineTotals.passed;
  const memoryDurationMs = memoryTotals.durationMs.totalMs; const baselineDurationMs = baselineTotals.durationMs.totalMs;
  const meanDurationDeltaMs = memoryTotals.durationMs.meanMs !== null && baselineTotals.durationMs.meanMs !== null
    ? roundTo(memoryTotals.durationMs.meanMs - baselineTotals.durationMs.meanMs, 1) : null;
  const taskOutcomes = { memoryHigher: 0, memoryLower: 0, tied: 0 };
  for (const comparison of comparisons) {
    if (comparison.baselinePassRate === null || comparison.memoryPassRate === null) continue;
    if (comparison.memoryPassRate > comparison.baselinePassRate) taskOutcomes.memoryHigher += 1;
    else if (comparison.memoryPassRate < comparison.baselinePassRate) taskOutcomes.memoryLower += 1;
    else taskOutcomes.tied += 1;
  }
  let conclusion = 'not-established';
  if (!blocked && baselineTotals.evaluated > 0 && memoryTotals.evaluated > 0) {
    if (memoryTotals.passRate > baselineTotals.passRate) conclusion = 'observed-pass-advantage-in-sample';
    else if (memoryTotals.passRate < baselineTotals.passRate) conclusion = 'observed-pass-disadvantage-in-sample';
    else if (memoryTotals.durationMs.meanMs !== null && baselineTotals.durationMs.meanMs !== null
      && meanDurationDeltaMs < 0 && memoryTotals.passRate > 0) conclusion = 'observed-no-pass-difference-shorter-duration-in-sample';
    else conclusion = 'observed-no-pass-difference';
  }
  const trialsPerTaskArm = plannedTrialsPerTaskArm ?? armAggregates.reduce((max, entry) => Math.max(max, entry.trials), 0);
  const perArmWilson95 = {};
  for (const arm of ordered) perArmWilson95[arm] = armTotals[arm].passRateWilson95;
  return {
    results, armAggregates, comparisons,
    summary: {
      memoryPassed, baselinePassed, memoryTrials: memoryTotals.trials, baselineTrials: baselineTotals.trials,
      memoryEvaluated: memoryTotals.evaluated, baselineEvaluated: baselineTotals.evaluated,
      memoryPassRate: memoryTotals.passRate, baselinePassRate: baselineTotals.passRate,
      memoryDurationMs, baselineDurationMs, passDelta: memoryPassed - baselinePassed,
      passRateDelta: memoryTotals.passRate !== null && baselineTotals.passRate !== null
        ? roundTo(memoryTotals.passRate - baselineTotals.passRate, 4) : null,
      meanDurationDeltaMs, durationDeltaMs: memoryDurationMs - baselineDurationMs,
      taskOutcomes,
      recall: {
        memoryInjectedRuns: memoryTotals.recallInjectedRuns, memoryTrials: memoryTotals.trials,
        baselineInjectedRuns: baselineTotals.recallInjectedRuns, baselineTrials: baselineTotals.trials,
      },
      conclusion, generalNetBenefitEstablished: false,
      claimScope: 'sample-only comparison of fixed tasks, one model/provider and a small number of trials; not a general net-benefit claim',
      sampleSize: {
        tasks: taskIds.length, arms: ordered.length, trialsPerTaskArm,
        plannedRecords: taskIds.length * ordered.length * trialsPerTaskArm, recordedResults: results.length,
      },
      uncertainty: {
        unit: 'task-trial runs; repeated trials reuse the same fixed tasks and model and are not an iid generalization sample',
        method: 'Wilson score interval per arm (95%) on hidden-test pass counts',
        perArmWilson95,
        interpretation: 'Small sample and overlapping intervals: descriptive only. Durations are wall-clock single-run samples and are noisy.',
      },
    },
  };
}

function listSessionLogs(root) {
  const found = [];
  const walk = (directory) => {
    let entries;
    try { entries = readdirSync(directory, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile() && (entry.name.endsWith('.jsonl.zstd') || entry.name.endsWith('.jsonl'))) found.push(path);
    }
  };
  walk(root);
  return found;
}

function normalizeDirectory(value) {
  if (typeof value !== 'string' || value.length === 0) return null;
  let normalized = resolve(value).replace(/[\\/]+$/, '');
  if (process.platform === 'win32') normalized = normalized.toLowerCase();
  return normalized;
}

/**
 * Observe whether the memory plugin injected a recall message by reading DSH's own session log
 * message sources only. Returns counts and booleans; message text, ids and paths never leave this function.
 */
export function observeRecallInjection({ home, taskDir }) {
  const observation = {
    sessionLogsScanned: 0, matchedSessionLogs: 0, userMessages: 0,
    recallInjected: false, recallMessageCount: 0, sessionLogErrors: 0,
  };
  const sessionsRoot = join(home, 'sessions');
  if (!existsSync(sessionsRoot)) return observation;
  const target = normalizeDirectory(taskDir);
  for (const file of listSessionLogs(sessionsRoot)) {
    observation.sessionLogsScanned += 1;
    let objects;
    try {
      const raw = readFileSync(file);
      const text = file.endsWith('.zstd') ? zstdDecompressSync(raw).toString('utf8') : raw.toString('utf8');
      objects = [];
      for (const line of text.split(/\r?\n/)) {
        if (line.trim().length === 0) continue;
        try { objects.push(JSON.parse(line)); } catch { /* tolerate a partial trailing line */ }
      }
    } catch {
      observation.sessionLogErrors += 1;
      continue;
    }
    const header = objects.find((entry) => entry !== null && typeof entry === 'object' && entry.type === 'session');
    if (header === undefined || normalizeDirectory(header.cwd) !== target) continue;
    observation.matchedSessionLogs += 1;
    for (const entry of objects) {
      if (entry === null || typeof entry !== 'object' || entry.type !== 'user/message') continue;
      observation.userMessages += 1;
      const source = entry.data?.source;
      if (source !== null && typeof source === 'object' && source.kind === 'copilot-memory' && source.form === 'recall') {
        observation.recallMessageCount += 1;
      }
    }
  }
  observation.recallInjected = observation.recallMessageCount > 0;
  return observation;
}

export function statMtimeMs(path) {
  try { return statSync(path).mtimeMs; } catch { return null; }
}
