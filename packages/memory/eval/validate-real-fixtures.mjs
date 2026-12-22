#!/usr/bin/env node
/** Validate every real-DSH task fixture with its reference solution; fully offline. */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { validateRealTasksFixture } from './lib/real-tasks.mjs';

const argv = process.argv.slice(2);
if (argv.includes('--help') || argv.includes('-h')) {
  process.stdout.write('Usage: node eval/validate-real-fixtures.mjs [--json]\nOffline: runs visible/hidden tests against stubs and embedded reference solutions under fixture resource limits.\n');
  process.exit(0);
}
const fixture = JSON.parse(readFileSync(fileURLToPath(new URL('./fixtures/real-tasks.json', import.meta.url)), 'utf8'));
const report = validateRealTasksFixture(fixture);
if (argv.includes('--json')) process.stdout.write(JSON.stringify(report, null, 2) + '\n');
else {
  for (const entry of report.tasks) process.stdout.write(`${entry.id}: stubVisibleFailed=${entry.stubVisibleFailed} stubHiddenFailed=${entry.stubHiddenFailed} referenceVisiblePassed=${entry.referenceVisiblePassed} referenceHiddenPassed=${entry.referenceHiddenPassed} hiddenMs=${entry.referenceHiddenDurationMs}\n`);
  process.stdout.write(`fixtures: ${report.summary.passed}/${report.summary.tasks} validated ok=${report.ok}\n`);
}
process.exit(report.ok ? 0 : 1);
