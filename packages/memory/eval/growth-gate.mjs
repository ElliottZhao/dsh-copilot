#!/usr/bin/env node
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { formatGrowthGateSummary, runGrowthGateEval } from './lib/growth-gate.mjs';

function parseArgs(argv) {
  const options = { json: false, report: undefined, fixture: undefined, gateFixture: undefined, requireGo: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--') continue;
    else if (arg === '--json') options.json = true;
    else if (arg === '--report') options.report = argv[++index];
    else if (arg === '--fixture') options.fixture = argv[++index];
    else if (arg === '--gate-fixture') options.gateFixture = argv[++index];
    else if (arg === '--require-go') options.requireGo = true;
    else if (arg === '--help' || arg === '-h') {
      process.stdout.write(['Usage: node eval/growth-gate.mjs [--json] [--report <path>] [--fixture <path>] [--gate-fixture <path>] [--require-go]',
        'Runs the deterministic offline growth gate over the T01 seven-arm learning-loop harness.',
        'A no-go decision is still a valid report (exit 0); --require-go exits 1 unless every hard condition passes.', ''].join('\n'));
      process.exit(0);
    } else {
      process.stderr.write('unknown argument: ' + arg + '\n');
      process.exit(2);
    }
  }
  return options;
}

const options = parseArgs(process.argv.slice(2));
const evalOptions = {};
if (options.fixture !== undefined) evalOptions.fixturePath = options.fixture;
if (options.gateFixture !== undefined) evalOptions.gateFixturePath = options.gateFixture;
const report = await runGrowthGateEval(evalOptions);
if (options.report !== undefined) {
  const target = resolve(options.report);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, JSON.stringify(report, null, 2) + '\n');
}
if (options.json) process.stdout.write(JSON.stringify(report, null, 2) + '\n');
else process.stdout.write(formatGrowthGateSummary(report) + '\n');
if (options.report !== undefined) process.stderr.write('report written: ' + resolve(options.report) + '\n');
process.exit(options.requireGo && report.gate.go !== true ? 1 : 0);
