import { readFileSync, rmSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { HOME, baseOverlay, probeEntry, runDsh } from './runner.mjs';
import { dsh } from './setup.mjs';

const results = { home: HOME };
const profileDir = join(HOME, 'profiles', 'acceptw5');
writeFileSync(join(profileDir, 'cordis.patch.yml'), '[]\n');
rmSync(join(HOME, 'probe-state'), { recursive: true, force: true });
mkdirSync(join(HOME, 'probe-state'), { recursive: true });

const remove = dsh(HOME, ['plugin', '--profile', 'acceptw5', 'remove', 'dsh-copilot', 'dsh-copilot-memory', 'dsh-copilot-media', 'dsh-copilot-contracts', 'dsh-copilot-strategy'], { timeout: 180000 });
writeFileSync(join(HOME, 'uninstall.log'), (remove.stdout ?? '') + '\n' + (remove.stderr ?? ''));
results.remove = { status: remove.status, stdoutTail: (remove.stdout ?? '').slice(-500), stderrTail: (remove.stderr ?? '').slice(-500) };
let manifest = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8'));
results.afterRemove = { dependencies: Object.keys(manifest.dependencies ?? {}), bundles: manifest.dsh?.profile?.bundles ?? [] };

let dump = dsh(HOME, ['--profile', 'acceptw5', '--dump-config'], { timeout: 120000 });
results.dumpAfterRemove = { status: dump.status, dshCopilotEntries: (dump.stdout ?? '').split(/\r?\n/).filter((line) => /id: .*dsh-copilot/.test(line)).length, stderrTail: (dump.stderr ?? '').slice(-400) };
if (dump.status !== 0) {
  manifest = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8'));
  manifest.dsh.profile.bundles = manifest.dsh.profile.bundles.filter((b) => b !== 'dsh-copilot');
  writeFileSync(join(profileDir, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');
  results.bundleCleanedManually = true;
  dump = dsh(HOME, ['--profile', 'acceptw5', '--dump-config'], { timeout: 120000 });
  results.dumpAfterBundleClean = { status: dump.status, dshCopilotEntries: (dump.stdout ?? '').split(/\r?\n/).filter((line) => /dsh-copilot/.test(line)).length, stderrTail: (dump.stderr ?? '').slice(-300) };
}
results.nodeModules = existsSync(join(profileDir, 'node_modules')) ? (await import('node:fs')).readdirSync(join(profileDir, 'node_modules')).filter((n) => n.includes('dsh-copilot')) : [];

const overlay = join(HOME, 'w5-uninstall-overlay.yml');
writeFileSync(overlay, baseOverlay(HOME) + probeEntry(HOME, { mode: 'uninstall-check' }));
const run = runDsh(HOME, 'run-uninstall-check', ['--profile', 'acceptw5', '--patch', overlay, '--json', 'Reply with the single word READY and nothing else.'], { timeout: 120000 });
results.runAfterUninstall = { status: run.status, stderrTail: (run.stderr ?? '').slice(-300), finalLine: (run.stdout ?? '').trim().split(/\r?\n/).pop() };
try { results.uninstallCheck = JSON.parse(readFileSync(join(HOME, 'probe-state', 'uninstall-check.json'), 'utf8')); } catch (error) { results.uninstallCheckError = String(error); }
const tl = spawnSync('tasklist', [], { encoding: 'utf8' });
results.mediaWorkerProcesses = tl.stdout.split(/\r?\n/).filter((line) => /media-worker|whisper-cli/i.test(line)).length;
writeFileSync('.local/w5/uninstall-results.json', JSON.stringify(results, null, 2));
console.log(JSON.stringify(results, null, 2));
