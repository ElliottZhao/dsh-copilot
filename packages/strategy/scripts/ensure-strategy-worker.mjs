import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const scriptDir = dirname(fileURLToPath(import.meta.url));
const packageRoot = resolve(scriptDir, '..');
const executable = process.platform === 'win32' ? 'dsh-copilot-strategy-worker.exe' : 'dsh-copilot-strategy-worker';
const binary = join(packageRoot, 'bin', process.platform + '-' + process.arch, executable);
if (!existsSync(binary)) {
  const result = spawnSync(process.execPath, [join(scriptDir, 'build-strategy-worker.mjs')], { stdio: 'inherit', env: process.env });
  if (result.error) { console.error(result.error.message); process.exit(1); }
  if (result.status !== 0) process.exit(result.status ?? 1);
}
if (!existsSync(binary)) { console.error('strategy worker binary was not produced: ' + binary); process.exit(1); }
