import { mkdirSync, writeFileSync, readFileSync, readdirSync, statSync, rmSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
// Repo root of the worktree that contains this script.
// Forward slashes keep YAML overlay paths valid on Windows (backslashes are YAML escapes).
export const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..').replace(/\\/g, '/');
// Real DSH installation (override with DSH_EXE / DSH_CLI on another machine).
export const EXE = process.env.DSH_EXE ?? 'D:/DeepSeek Harness/DeepSeek Harness.exe';
export const CLI = process.env.DSH_CLI ?? 'D:/DeepSeek Harness/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js';
export function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', shell: false, ...opts });
  if (r.error) throw r.error;
  return r;
}
export function pnpm(args, opts = {}) {
  const r = spawnSync('pnpm', args, { encoding: 'utf8', shell: true, ...opts });
  if (r.error) throw r.error;
  return r;
}
export function dsh(home, args, opts = {}) {
  return run(EXE, [CLI, ...args], { env: { ...process.env, DSH_HOME: home, ELECTRON_RUN_AS_NODE: '1', ...(opts.env ?? {}) }, timeout: opts.timeout ?? 120000 });
}
export function setup(home) {
  rmSync(home, { recursive: true, force: true });
  mkdirSync(join(home, 'tarballs'), { recursive: true });
  const profile = 'acceptw5';
  const fresh = dsh(home, ['--profile', profile, '--from-default-profile', 'headless', '--dump-config']);
  if (fresh.status !== 0) throw new Error('fresh profile failed: ' + fresh.stderr.slice(0, 800));
  writeFileSync(join(home, 'dump-fresh.txt'), fresh.stdout);
  if (fresh.stdout.includes('dsh-copilot')) throw new Error('fresh profile unexpectedly contains dsh-copilot');
  const names = ['dsh-copilot', 'dsh-copilot-contracts', 'dsh-copilot-media', 'dsh-copilot-memory', 'dsh-copilot-strategy'];
  const pj = join(home, 'profiles', profile, 'package.json');
  const manifest = JSON.parse(readFileSync(pj, 'utf8'));
  for (const n of names) manifest.dependencies[n] = 'file:' + home.replace(/\\/g, '/') + '/tarballs/' + n + '-0.0.0.tgz';
  manifest.dsh.profile.bundles.push('dsh-copilot');
  writeFileSync(pj, JSON.stringify(manifest, null, 2) + '\n');
  const ws = ['packages:', '  - .', '', 'nodeLinker: hoisted', 'autoInstallPeers: false', '', 'overrides:'];
  for (const n of names) ws.push('  ' + n + ': "file:' + home.replace(/\\/g, '/') + '/tarballs/' + n + '-0.0.0.tgz"');
  writeFileSync(join(home, 'profiles', profile, 'pnpm-workspace.yaml'), ws.join('\n') + '\n');
  for (const [name, dir] of [['contracts', 'packages/contracts'], ['memory', 'packages/memory'], ['media', 'packages/media'], ['strategy', 'packages/strategy'], ['root', '.']]) {
    const r = pnpm(['pack', '--pack-destination', join(home, 'tarballs')], { cwd: join(REPO, dir) });
    if (r.status !== 0) throw new Error('pack failed for ' + dir + ': ' + (r.stderr || r.stdout));
  }
  const install = dsh(home, ['plugin', '--profile', profile, 'install', '--prefer-offline'], { timeout: 300000 });
  writeFileSync(join(home, 'install.log'), (install.stdout ?? '') + '\n' + (install.stderr ?? ''));
  if (install.status !== 0) throw new Error('install failed: ' + (install.stderr || install.stdout).slice(-1500));
  return { home, profile };
}
if (process.argv[1] && process.argv[1].endsWith('setup.mjs')) {
  const home = process.env.W5_DSH_HOME ?? join(tmpdir(), 'dsh-r4w5-home');
  const out = setup(home);
  console.log(JSON.stringify(out));
}
