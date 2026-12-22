#!/usr/bin/env node
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { BENCHMARK_DEFAULTS, formatBenchmarkSummary, runBenchmark } from './lib/benchmark.mjs';

function parseNumber(flag, value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    process.stderr.write(`${flag} requires a finite number\n`);
    process.exit(2);
  }
  return parsed;
}

function parseArgs(argv) {
  const options = {};
  let json = false;
  let reportPath;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--') continue;
    else if (arg === '--json') json = true;
    else if (arg === '--report') reportPath = argv[++index];
    else if (arg === '--rounds') options.rounds = parseNumber(arg, argv[++index]);
    else if (arg === '--queries') options.queriesPerRound = parseNumber(arg, argv[++index]);
    else if (arg === '--dataset') options.datasetSize = parseNumber(arg, argv[++index]);
    else if (arg === '--warmup') options.warmupRounds = parseNumber(arg, argv[++index]);
    else if (arg === '--dimension') options.embeddingDimension = parseNumber(arg, argv[++index]);
    else if (arg === '--recall-budget-ms') options.recallBudgetMs = parseNumber(arg, argv[++index]);
    else if (arg === '--deep-budget-ms') options.deepSearchBudgetMs = parseNumber(arg, argv[++index]);
    else if (arg === '--help' || arg === '-h') {
      process.stdout.write([
        'Usage: node eval/benchmark.mjs [options]',
        `Defaults: rounds=${BENCHMARK_DEFAULTS.rounds} queries=${BENCHMARK_DEFAULTS.queriesPerRound} dataset=${BENCHMARK_DEFAULTS.datasetSize} warmup=${BENCHMARK_DEFAULTS.warmupRounds} dimension=${BENCHMARK_DEFAULTS.embeddingDimension} recallBudgetMs=${BENCHMARK_DEFAULTS.recallBudgetMs} deepSearchBudgetMs=${BENCHMARK_DEFAULTS.deepSearchBudgetMs}`,
        'Options: --rounds N --queries N --dataset N --warmup N --dimension N --recall-budget-ms N --deep-budget-ms N --json --report <path>',
        ''].join('\n'));
      process.exit(0);
    } else {
      process.stderr.write(`unknown argument: ${arg}\n`);
      process.exit(2);
    }
  }
  return { options, json, reportPath };
}

const { options, json, reportPath } = parseArgs(process.argv.slice(2));
const report = await runBenchmark(options);
if (reportPath !== undefined) {
  const target = resolve(reportPath);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, JSON.stringify(report, null, 2) + '\n');
}
if (json) process.stdout.write(JSON.stringify(report, null, 2) + '\n');
else process.stdout.write(formatBenchmarkSummary(report) + '\n');
if (reportPath !== undefined) process.stderr.write(`report written: ${resolve(reportPath)}\n`);
process.exit(report.privacy.contentFree && report.offline.networkAttempts === 0 ? 0 : 1);
