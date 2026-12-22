#!/usr/bin/env node
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { formatEvalSummary, runOfflineEval } from './lib/eval.mjs';

function parseArgs(argv) {
  const options = { json: false, report: undefined, scenarios: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--') continue;
    else if (arg === '--json') options.json = true;
    else if (arg === '--report') { options.report = argv[++index]; }
    else if (arg === '--scenario') { options.scenarios.push(argv[++index]); }
    else if (arg === '--help' || arg === '-h') {
      process.stdout.write(['Usage: node eval/run.mjs [--json] [--report <path>] [--scenario <name>]...',
        'Runs the fixed offline memory evaluation fixtures with deterministic doubles and real temporary SQLite.',
        'Scenarios: conflict, expiry, cross-scope, retrieval, deletion, task-experience, coding-task', ''].join('\n'));
      process.exit(0);
    } else {
      process.stderr.write(`unknown argument: ${arg}\n`);
      process.exit(2);
    }
  }
  return options;
}

const options = parseArgs(process.argv.slice(2));
const report = await runOfflineEval({ scenarioNames: options.scenarios });
if (options.report !== undefined) {
  const target = resolve(options.report);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, JSON.stringify(report, null, 2) + '\n');
}
if (options.json) process.stdout.write(JSON.stringify(report, null, 2) + '\n');
else process.stdout.write(formatEvalSummary(report) + '\n');
if (options.report !== undefined) process.stderr.write(`report written: ${resolve(options.report)}\n`);
process.exit(report.summary.failed === 0 ? 0 : 1);
