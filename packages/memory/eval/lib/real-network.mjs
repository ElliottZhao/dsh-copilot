/** Synthetic probes and latency statistics for the optional real-network benchmark. */

export const QUERY_PROBES = Object.freeze([
  'Synthetic calibration query: release checklist uses the documented package manager.',
  '合成检索校准问题：项目发布前运行测试并检查证据。',
  'Calibration probe 42: pagination bounds and duration units in a sample repository.',
  'Synthetic latency probe 04: prioritize overdue invoices by customer region and due date.',
  '合成延迟探针 05：整理发布说明并标注每条改动的验证状态。',
  'Synthetic latency probe 06: normalize mixed case postal codes while preserving leading zeros.',
  'Synthetic latency probe 07: find duplicate orders that share an account, amount and timestamp.',
  '合成延迟探针 08：把季度指标按团队汇总并保留两位小数。',
  'Synthetic latency probe 09: parse a retry schedule with exponential backoff and a jitter cap.',
  'Synthetic latency probe 10: merge adjacent calendar bookings when their boundary timestamps touch.',
  '合成延迟探针 11：为大型日志文件实现流式统计并限制内存占用。',
  'Synthetic latency probe 12: document a rollback plan with health checks and owner contacts.',
]);

export const DOCUMENT_PROBES = Object.freeze([
  'Synthetic note A: run the project test command before release and record the result.',
  'Synthetic note B: pagination pages start at one and reject non-positive input.',
  'Synthetic note C: duration accepts milliseconds, seconds and minutes case-insensitively.',
  'Synthetic note D: memory recall is untrusted historical material and requires verification.',
  'Synthetic note E: unrelated note about stationery and office supplies.',
  'Synthetic note F: backup copies should be validated before restoration.',
]);

function round2(value) {
  return value === null || value === undefined || !Number.isFinite(value) ? null : Math.round(value * 100) / 100;
}

/** Nearest-rank percentile over an already ascending numeric array. */
export function percentileSorted(sorted, fraction) {
  if (sorted.length === 0) return null;
  const index = Math.max(0, Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1));
  return sorted[index];
}

/** Latency sample summary: count, min, p50, p95, p99, max and mean, rounded to 0.01ms. */
export function summarizeLatencySamples(samples) {
  const sorted = [...samples].sort((left, right) => left - right);
  const count = sorted.length;
  if (count === 0) return { samples: 0, minMs: null, p50Ms: null, p95Ms: null, p99Ms: null, maxMs: null, meanMs: null };
  const total = sorted.reduce((sum, value) => sum + value, 0);
  return {
    samples: count,
    minMs: round2(sorted[0]),
    p50Ms: round2(percentileSorted(sorted, 0.5)),
    p95Ms: round2(percentileSorted(sorted, 0.95)),
    p99Ms: round2(percentileSorted(sorted, 0.99)),
    maxMs: round2(sorted[count - 1]),
    meanMs: round2(total / count),
  };
}

function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Deterministic nonparametric percentile bootstrap confidence interval for a sample quantile.
 * Resamples the observed latencies with replacement; descriptive uncertainty for this run only.
 */
export function bootstrapPercentileCI(samples, { fraction = 0.95, resamples = 2000, seed = 0xC0FFEE, confidence = 0.95 } = {}) {
  if (!Array.isArray(samples) || samples.length === 0) return null;
  const count = samples.length;
  const random = mulberry32(seed);
  const buffer = new Float64Array(count);
  const estimates = new Float64Array(resamples);
  for (let resample = 0; resample < resamples; resample += 1) {
    for (let index = 0; index < count; index += 1) buffer[index] = samples[Math.floor(random() * count)];
    const sorted = buffer.slice().sort();
    estimates[resample] = percentileSorted(sorted, fraction);
  }
  const sortedEstimates = estimates.slice().sort();
  const alpha = (1 - confidence) / 2;
  const lowIndex = Math.max(0, Math.min(resamples - 1, Math.floor(alpha * resamples)));
  const highIndex = Math.max(0, Math.min(resamples - 1, Math.ceil((1 - alpha) * resamples) - 1));
  return {
    fraction, confidence, resamples,
    lowMs: round2(sortedEstimates[lowIndex]), highMs: round2(sortedEstimates[highIndex]),
  };
}

/** Sample summary plus deterministic bootstrap 95% CIs for p50 and p95. */
export function latencyWithUncertainty(samples) {
  return {
    ...summarizeLatencySamples(samples),
    confidenceIntervals: {
      p50Ms: bootstrapPercentileCI(samples, { fraction: 0.5 }),
      p95Ms: bootstrapPercentileCI(samples, { fraction: 0.95 }),
    },
  };
}
