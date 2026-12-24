#!/usr/bin/env node
/**
 * Round 4 W5 reproducible real-DSH clean-profile acceptance orchestrator.
 *
 * Steps (each in a fresh isolated DSH_HOME, temp profile, four freshly packed local tarballs):
 *   1. run-main.mjs      capture, pre-step recall, five media tools + operator image policy,
 *                        real model memory tools, stable tool error codes.
 *   2. run-faults.mjs    in-DSH probe: Settings status + remote descriptors, worker crash
 *                        recovery, AbortSignal cancel, host-clock timeout, deadline mapping.
 *   3. run-reload.mjs    temp profile enables DSH HMR, edits memory/media config while the
 *                        model is in a gated tool call, asserts both services were rebuilt.
 *   4. run-uninstall.mjs remove the four packages from the profile, assert no config entries,
 *                        no ctx services and no leftover worker process.
 *
 * Prereqs: repo built (pnpm build), local Magpie gateway at MAGPIE_BASE_URL, real DSH CLI at
 * DSH_EXE/DSH_CLI, optional real Whisper CLI/model for the slow speech fault scenarios.
 * Usage (from the repo root): W5_DSH_HOME=<tmp> node scripts/acceptance/r4-w5/clean-profile.mjs
 * Writes JSON results under .local/w5/ (gitignored); aggregate into docs evidence manually.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, '..', '..', '..');
mkdirSync(join(repo, '.local', 'w5'), { recursive: true });
const scripts = ['run-main.mjs', 'run-faults.mjs', 'run-reload.mjs', 'run-uninstall.mjs'];
for (const script of scripts) {
  const r = spawnSync(process.execPath, [join(here, script)], { cwd: repo, stdio: 'inherit', env: { ...process.env, W5_FRESH: process.env.W5_FRESH ?? '1' } });
  if (r.error) throw r.error;
  if (r.status !== 0) { process.exitCode = r.status ?? 1; break; }
}
