import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const packageRoot = resolve(scriptDir, '..');
const repoRoot = resolve(packageRoot, '..', '..');
const crateDir = join(repoRoot, 'crates', 'dsh-copilot-strategy-worker');
const release = process.argv.includes('--release');
const targetDir = process.env.DSH_STRATEGY_CARGO_TARGET_DIR ?? join(crateDir, 'target');
const cargoArgs = ['build', '--manifest-path', join(crateDir, 'Cargo.toml'), '--target-dir', targetDir];
if (release) cargoArgs.push('--release');
// DuckDB bundles a large C++ codebase. A single build job is slower but reliable on Windows
// developer machines and CI runners; callers can still override CARGO_BUILD_JOBS explicitly.
const cargoEnv = { ...process.env, CARGO_BUILD_JOBS: process.env.CARGO_BUILD_JOBS ?? '1' };
const result = spawnSync(process.env.CARGO ?? 'cargo', cargoArgs, { cwd: repoRoot, stdio: 'inherit', env: cargoEnv });
if (result.error) { console.error('strategy worker build failed:', result.error.message); process.exit(1); }
if (result.status !== 0) process.exit(result.status ?? 1);
const executable = process.platform === 'win32' ? 'dsh-copilot-strategy-worker.exe' : 'dsh-copilot-strategy-worker';
const source = join(targetDir, release ? 'release' : 'debug', executable);
if (!existsSync(source)) { console.error('strategy worker binary was not produced at the expected path: ' + source); process.exit(1); }
const destinationDir = join(packageRoot, 'bin', process.platform + '-' + process.arch);
mkdirSync(destinationDir, { recursive: true });
const destination = join(destinationDir, executable);
copyFileSync(source, destination);
if (process.platform !== 'win32') chmodSync(destination, 0o755);
console.log('strategy worker binary: ' + destination);
