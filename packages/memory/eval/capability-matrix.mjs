#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildCapabilityAcceptanceMatrix, formatCapabilityMatrixSummary, loadCapabilityAcceptanceManifest } from './lib/capability-acceptance.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
let resultsPath; let reportPath; let manifestPath; let json = false;
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === '--results') resultsPath = args[++i];
  else if (args[i] === '--report') reportPath = args[++i];
  else if (args[i] === '--manifest') manifestPath = args[++i];
  else if (args[i] === '--json') json = true;
  else if (args[i] === '--help' || args[i] === '-h') {
    process.stdout.write('Usage: node eval/capability-matrix.mjs --results <test-results.json> [--report <path>] [--manifest <path>] [--json]\n');
    process.exit(0);
  }
}
if (resultsPath === undefined) { process.stderr.write('--results <test-results.json> is required\n'); process.exit(2); }
const manifest = loadCapabilityAcceptanceManifest(manifestPath === undefined ? undefined : resolve(manifestPath));
const testResults = JSON.parse(readFileSync(resolve(resultsPath), 'utf8'));
const matrix = buildCapabilityAcceptanceMatrix(manifest, testResults, {
  testRun: { runner: 'node --test --test-reporter=tap (per test file)' },
  evidenceExists: (path) => existsSync(resolve(repoRoot, path)),
});
if (reportPath !== undefined) {
  const target = resolve(reportPath);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, JSON.stringify(matrix, null, 2) + '\n');
}
if (json) process.stdout.write(JSON.stringify(matrix, null, 2) + '\n');
else process.stdout.write(formatCapabilityMatrixSummary(matrix) + '\n');
process.exit(matrix.summary.acsPassed === matrix.summary.acsTotal ? 0 : 1);
