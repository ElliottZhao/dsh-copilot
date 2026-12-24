#!/usr/bin/env node
/**
 * Run `cargo test` for the Strategy Lab worker crate with the Windows DuckDB job policy.
 * Usage: node packages/strategy/scripts/cargo-strategy-test.mjs [--offline] [--print-plan]
 */
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cargoEnvWithPolicy, cargoJobPolicy } from './cargo-job-policy.mjs';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, '..', '..', '..');
const crateDir = join(repoRoot, 'crates', 'dsh-copilot-strategy-worker');
const printPlan = process.argv.includes('--print-plan');
const forwarded = process.argv.slice(2).filter((arg) => arg !== '--print-plan');
const jobPolicy = cargoJobPolicy();
const targetDir = process.env.DSH_STRATEGY_CARGO_TARGET_DIR;
const cargoArgs = ['test', '--manifest-path', join(crateDir, 'Cargo.toml'), ...forwarded];
if (targetDir) cargoArgs.push('--target-dir', targetDir);
cargoArgs.push(...jobPolicy.extraArgs);
const cargoEnv = cargoEnvWithPolicy(process.env, jobPolicy);
if (printPlan) {
  console.log(JSON.stringify({ platform: process.platform, arch: process.arch, args: cargoArgs, env: { CARGO_BUILD_JOBS: cargoEnv.CARGO_BUILD_JOBS }, forcedSingleJob: jobPolicy.forcedSingleJob }, null, 2));
  process.exit(0);
}
const result = spawnSync(process.env.CARGO ?? 'cargo', cargoArgs, { cwd: repoRoot, stdio: 'inherit', env: cargoEnv });
if (result.error) { console.error('strategy worker tests failed to start:', result.error.message); process.exit(1); }
if (result.status !== 0) process.exit(result.status ?? 1);
