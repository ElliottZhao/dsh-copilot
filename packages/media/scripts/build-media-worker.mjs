import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const packageRoot = resolve(scriptDir, '..');
const repoRoot = resolve(packageRoot, '..', '..');
const crateDir = join(repoRoot, 'crates', 'dsh-copilot-media-worker');
const release = process.argv.includes('--release');
const targetDir = join(crateDir, 'target');
const cargoArgs = ['build', '--manifest-path', join(crateDir, 'Cargo.toml'), '--target-dir', targetDir];
if (release) cargoArgs.push('--release');
const result = spawnSync(process.env.CARGO ?? 'cargo', cargoArgs, { cwd: repoRoot, stdio: 'inherit', env: process.env });
if (result.error) { console.error('media worker build failed:', result.error.message); process.exit(1); }
if (result.status !== 0) process.exit(result.status ?? 1);
const executable = process.platform === 'win32' ? 'dsh-copilot-media-worker.exe' : 'dsh-copilot-media-worker';
const source = join(targetDir, release ? 'release' : 'debug', executable);
if (!existsSync(source)) { console.error('media worker binary was not produced at the expected fixed path'); process.exit(1); }
const destinationDir = join(packageRoot, 'bin', process.platform + '-' + process.arch);
mkdirSync(destinationDir, { recursive: true });
const destination = join(destinationDir, executable);
copyFileSync(source, destination);
if (process.platform !== 'win32') chmodSync(destination, 0o755);
console.log('media worker binary: ' + destination);
