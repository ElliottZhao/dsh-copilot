#!/usr/bin/env node
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import {
  formatLearningLoopSummary, runLearningLoopEval,
} from './lib/learning-loop.mjs';

function parseArgs(argv) {
  const options = { json: false, report: undefined, counterfactualDb: undefined, fixture: undefined };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--') continue;
    else if (arg === '--json') options.json = true;
    else if (arg === '--report') options.report = argv[++index];
    else if (arg === '--counterfactual-db') options.counterfactualDb = argv[++index];
    else if (arg === '--fixture') options.fixture = argv[++index];
    else if (arg === '--help' || arg === '-h') {
      process.stdout.write(['Usage: node eval/learning-loop.mjs [--json] [--report <path>] [--counterfactual-db <path>] [--fixture <path>]',
        'Runs the deterministic offline R0 learning-loop evaluation harness through the public MemoryService/apply seam.',
        'No network access is used; reports are content-free and repeatable for a fixed fixture/clock/seed.', ''].join('\n'));
      process.exit(0);
    } else {
      process.stderr.write(`unknown argument: ${arg}\n`);
      process.exit(2);
    }
  }
  return options;
}

const options = parseArgs(process.argv.slice(2));
const evalOptions = {};
if (options.fixture !== undefined) evalOptions.fixturePath = options.fixture;
if (options.counterfactualDb !== undefined) evalOptions.counterfactualDbPath = options.counterfactualDb;
const report = await runLearningLoopEval(evalOptions);
if (options.report !== undefined) {
  const target = resolve(options.report);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, JSON.stringify(report, null, 2) + '\n');
}
if (options.json) process.stdout.write(JSON.stringify(report, null, 2) + '\n');
else process.stdout.write(formatLearningLoopSummary(report) + '\n');
if (options.report !== undefined) process.stderr.write(`report written: ${resolve(options.report)}\n`);
process.exit(report.status === 'cold-start-baseline' && report.summary.adversarialFailed === 0 && report.summary.networkAttempts === 0 && report.privacy.contentFree ? 0 : 1);
