/** Build the Rust napi-rs addon and place it in packages/memory/native for the Node loader. */
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const packageDir = resolve(here, '..');
const repoRoot = resolve(packageDir, '..', '..');
const crateDir = join(repoRoot, 'crates', 'dsh-copilot-memory-core');
const nativeDir = join(packageDir, 'native');
const output = join(nativeDir, 'dsh_copilot_memory_core.node');
const force = process.argv.includes('--force') || process.env.DSH_MEMORY_CORE_FORCE_NATIVE === '1';

function stagePinnedSqliteVec() {
  const require = createRequire(join(packageDir, 'package.json'));
  const entry = require.resolve('sqlite-vec');
  const manifest = JSON.parse(readFileSync(join(dirname(entry), 'package.json'), 'utf8'));
  if (manifest.version !== '0.1.9') {
    throw new Error('dsh-copilot-memory-core requires pinned sqlite-vec 0.1.9');
  }
  const loadable = require('sqlite-vec').getLoadablePath();
  const vecDir = join(nativeDir, 'sqlite-vec');
  mkdirSync(vecDir, { recursive: true });
  const staged = join(vecDir, 'vec0' + loadable.slice(loadable.lastIndexOf('.')));
  copyFileSync(loadable, staged);
  console.log('sqlite-vec extension staged: native/sqlite-vec/' + staged.slice(vecDir.length + 1));
}

function newestSourceMtime(dir) {
  let newest = 0;
  for (const name of readdirSync(dir)) {
    if (name === 'target' || name === 'tests' || name === 'scripts') continue;
    const path = join(dir, name);
    const info = statSync(path);
    if (info.isDirectory()) newest = Math.max(newest, newestSourceMtime(path));
    else newest = Math.max(newest, info.mtimeMs);
  }
  return newest;
}

if (!force && existsSync(output)) {
  const sourceMtime = newestSourceMtime(crateDir);
  if (statSync(output).mtimeMs >= sourceMtime) {
    stagePinnedSqliteVec();
    console.log('dsh-copilot-memory-core native addon is up to date');
    process.exit(0);
  }
}

const cargo = process.env.CARGO ?? 'cargo';
const build = spawnSync(cargo, ['build', '--release', '--manifest-path', join(crateDir, 'Cargo.toml')], {
  stdio: 'inherit', cwd: repoRoot, env: process.env,
});
if (build.error) {
  console.error('dsh-copilot-memory-core: unable to run cargo: ' + build.error.message);
  process.exit(1);
}
if (build.status !== 0) process.exit(build.status ?? 1);

const releaseDir = join(crateDir, 'target', 'release');
const artifact = process.platform === 'win32'
  ? join(releaseDir, 'dsh_copilot_memory_core.dll')
  : process.platform === 'darwin'
    ? join(releaseDir, 'libdsh_copilot_memory_core.dylib')
    : join(releaseDir, 'libdsh_copilot_memory_core.so');
if (!existsSync(artifact)) {
  console.error('dsh-copilot-memory-core: release artifact was not produced');
  process.exit(1);
}
mkdirSync(nativeDir, { recursive: true });
copyFileSync(artifact, output);
stagePinnedSqliteVec();
console.log('dsh-copilot-memory-core native addon built: ' + 'native/dsh_copilot_memory_core.node');
