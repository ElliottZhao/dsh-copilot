#!/usr/bin/env node
/**
 * Verify the publishable tarballs really contain the native/worker payloads (#79).
 * This exists because packages/memory/native/.gitignore used to hide the staged napi addon
 * and sqlite-vec extension from npm/pnpm packlist even though package.json `files` listed them.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const dir = mkdtempSync(join(tmpdir(), 'dsh-copilot-pack-verify-'));
const failures = [];
const result = {};
function run(command, args, options = {}) {
  const r = spawnSync(command, args, { encoding: 'utf8', cwd: repoRoot, ...options });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(command + ' ' + args.join(' ') + ' failed: ' + (r.stderr || r.stdout));
  return r.stdout;
}
function pack(relativeDir) {
  const cwd = join(repoRoot, relativeDir);
  const project = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8'));
  const expected = project.name.replace(/^@/, '').replace('/', '-') + '-' + project.version + '.tgz';
  const r = spawnSync('pnpm', ['pack', '--pack-destination', dir], { encoding: 'utf8', cwd, shell: process.platform === 'win32' });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error('pnpm pack failed for ' + relativeDir + ': ' + (r.stderr || r.stdout));
  if (!readdirSync(dir).includes(expected)) throw new Error('no tarball ' + expected + ' produced for ' + relativeDir);
  return join(dir, expected);
}
function list(tarball) {
  const r = spawnSync('tar', ['-tzf', tarball], { encoding: 'utf8' });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error('tar -tzf failed: ' + r.stderr);
  return new Set(r.stdout.split(/\r?\n/).filter(Boolean));
}
function manifestOf(tarball) {
  const r = spawnSync('tar', ['-xOf', tarball, 'package/package.json'], { encoding: 'utf8' });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error('tar -xOf failed: ' + r.stderr);
  return JSON.parse(r.stdout);
}
function requireEntry(entries, predicate, message) {
  if (!predicate(entries)) failures.push(message);
}
try {
  const contracts = pack('packages/contracts');
  const memory = pack('packages/memory');
  const media = pack('packages/media');
  const strategy = pack('packages/strategy');
  const root = pack('.');
  const contractsFiles = list(contracts);
  const memoryFiles = list(memory);
  const mediaFiles = list(media);
  const strategyFiles = list(strategy);
  const rootFiles = list(root);
  const memoryManifest = manifestOf(memory);
  const mediaManifest = manifestOf(media);
  const strategyManifest = manifestOf(strategy);
  const rootManifest = manifestOf(root);
  const worker = 'package/bin/' + process.platform + '-' + process.arch + '/dsh-copilot-media-worker' + (process.platform === 'win32' ? '.exe' : '');
  const strategyWorker = 'package/bin/' + process.platform + '-' + process.arch + '/dsh-copilot-strategy-worker' + (process.platform === 'win32' ? '.exe' : '');
  const vec = [...memoryFiles].find((name) => /^package\/native\/sqlite-vec\/vec0\.(dll|so|dylib)$/.test(name));
  requireEntry(memoryFiles, (v) => v.has('package/native/dsh_copilot_memory_core.node'), 'memory tarball is missing package/native/dsh_copilot_memory_core.node');
  requireEntry(memoryFiles, () => vec !== undefined, 'memory tarball is missing package/native/sqlite-vec/vec0.{dll,so,dylib}');
  requireEntry(mediaFiles, (v) => v.has(worker), 'media tarball is missing ' + worker + ' for ' + process.platform + '-' + process.arch);
  requireEntry(strategyFiles, (v) => v.has(strategyWorker), 'strategy tarball is missing ' + strategyWorker + ' for ' + process.platform + '-' + process.arch);
  requireEntry(strategyFiles, (v) => v.has('package/dist/index.js') && v.has('package/README.md') && v.has('package/client.js'), 'strategy tarball is missing its built host entry, settings client or README');
  requireEntry(contractsFiles, (v) => v.has('package/dist/memory.js') && v.has('package/dist/media.js'), 'contracts tarball is missing built domain exports');
  requireEntry(rootFiles, (v) => v.has('package/dist/index.js') && v.has('package/cordis.patch.yml'), 'root tarball is missing dist/index.js or cordis.patch.yml');
  for (const [name, manifest] of Object.entries({ memory: memoryManifest, media: mediaManifest, strategy: strategyManifest, root: rootManifest })) {
    const serialized = JSON.stringify(manifest);
    if (serialized.includes('workspace:')) failures.push(name + ' packed manifest still contains workspace: protocol');
  }
  if (memoryManifest.dependencies?.['dsh-copilot-contracts'] !== '0.0.0') failures.push('memory packed manifest does not pin the local contracts version');
  if (strategyManifest.dependencies?.['dsh-copilot-contracts'] !== '0.0.0') failures.push('strategy packed manifest does not pin the local contracts version');
  if (strategyManifest.dependencies?.['dsh-copilot-memory'] !== '0.0.0') failures.push('strategy packed manifest does not pin the local memory version');
  result.packages = { contracts: [...contractsFiles].length, memory: [...memoryFiles].length, media: [...mediaFiles].length, strategy: [...strategyFiles].length, root: [...rootFiles].length };
  result.native = { addon: 'package/native/dsh_copilot_memory_core.node', sqliteVec: vec ?? null, worker, strategyWorker };
  result.ok = failures.length === 0;
  result.failures = failures;
} catch (error) {
  failures.push(String(error?.stack ?? error));
  result.ok = false;
  result.failures = failures;
} finally {
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* temp dir */ }
}
console.log(JSON.stringify(result, null, 2));
if (!result.ok) process.exitCode = 1;
