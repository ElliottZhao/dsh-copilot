#!/usr/bin/env node
/** Pack the five publishable tarballs into one directory (used by the signing release workflow). */
import { mkdirSync, readdirSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const argv = process.argv.slice(2);
const outIndex = argv.indexOf('--out');
const relativeOut = outIndex >= 0 ? argv[outIndex + 1] : 'release-artifacts';
if (!relativeOut) throw new Error('--out requires a directory');
const outDir = resolve(repoRoot, relativeOut);
const packages = ['packages/contracts', 'packages/memory', 'packages/media', 'packages/strategy', '.'];
rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });
for (const pkg of packages) {
  const cwd = join(repoRoot, pkg);
  const result = spawnSync('pnpm', ['pack', '--pack-destination', outDir], { cwd, encoding: 'utf8', shell: process.platform === 'win32' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error('pnpm pack failed for ' + pkg + ': ' + (result.stderr || result.stdout));
}
const tarballs = readdirSync(outDir).filter((name) => name.endsWith('.tgz')).sort();
const ok = tarballs.length === packages.length;
console.log(JSON.stringify({ ok, outDir, tarballs }, null, 2));
if (!ok) process.exitCode = 1;
