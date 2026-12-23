#!/usr/bin/env node
// Spec #37 T16: collect real node:test TAP results per file for capability-matrix.mjs (no synthetic/test-name-only evidence).
import { readdirSync, writeFileSync, mkdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const testDir = join(packageRoot, 'test');
const args = process.argv.slice(2);
let outPath; let only;
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === '--out') outPath = resolve(args[++i]);
  else if (args[i] === '--only') only = args[++i];
}
if (outPath === undefined) { process.stderr.write('Usage: node eval/collect-test-results.mjs --out <results.json> [--only file.test.mjs]\n'); process.exit(2); }
const files = readdirSync(testDir).filter((name) => name.endsWith('.test.mjs')).filter((name) => only === undefined || name === only).sort();
const results = [];
let failedFiles = 0;
for (const file of files) {
  const run = spawnSync(process.execPath, ['--test', '--test-reporter=tap', join(testDir, file)], { cwd: packageRoot, encoding: 'utf8', maxBuffer: 128 * 1024 * 1024 });
  const output = (run.stdout ?? '') + ((run.status === 0) ? '' : (run.stderr ?? ''));
  let matched = 0;
  for (const line of (run.stdout ?? '').split(/\r?\n/)) {
    const match = /^\s*(not ok|ok) \d+ - (.+)$/u.exec(line);
    if (!match) continue;
    const rawName = match[2].replace(/\s+#\s*(SKIP|TODO).*$/u, '').trim();
    if (rawName.length === 0 || rawName === file || rawName.endsWith('.test.mjs')) continue;
    results.push({ file, name: rawName, status: match[1] === 'ok' && !/\s+#\s*SKIP/u.test(line) ? 'pass' : 'fail' });
    matched += 1;
  }
  if (run.status !== 0) { failedFiles += 1; process.stderr.write('FAILED ' + file + '\n' + output.slice(-2000) + '\n'); }
  if (matched === 0) process.stderr.write('WARN no TAP tests parsed for ' + file + '\n');
}
mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, JSON.stringify({ runner: 'node --test --test-reporter=tap (per test file)', generatedAt: new Date().toISOString(), files: files.length, results }, null, 2) + '\n');
process.stderr.write('collected ' + results.length + ' test results from ' + files.length + ' files; failedFiles=' + failedFiles + '\n');
process.exit(failedFiles === 0 ? 0 : 1);
