#!/usr/bin/env node
/**
 * Authenticode-sign the project-owned Windows release binaries with signtool.
 *
 * Secrets are read from the environment only:
 *   WINDOWS_CERT_PFX_BASE64  base64 of the PKCS#12 certificate (CI secret)
 *   WINDOWS_CERT_PFX         alternative: path to a .pfx file (local use)
 *   WINDOWS_CERT_PASSWORD    password of the .pfx
 *   WINDOWS_TIMESTAMP_URL    optional RFC3161 timestamp URL (default DigiCert)
 *   SIGNTOOL                 optional explicit path to signtool.exe
 *
 * Usage: node scripts/release/sign-windows.mjs [--dry-run] [--verify-only] [--verify-policy=trusted|signer] [files...]
 */
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { signTargets } from './sign-targets.mjs';
import { findSigntool } from './windows-tools.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const argv = process.argv.slice(2);
const dryRun = argv.includes('--dry-run');
const verifyOnly = argv.includes('--verify-only');
const verifyPolicyArg = argv.find((arg) => arg.startsWith('--verify-policy='));
const verifyPolicy = verifyPolicyArg ? verifyPolicyArg.slice('--verify-policy='.length) : 'trusted';
if (!['trusted', 'signer'].includes(verifyPolicy)) throw new Error('--verify-policy must be trusted or signer');
const fileArgs = argv.filter((arg) => !arg.startsWith('--'));
const files = (fileArgs.length > 0 ? fileArgs : signTargets('win32', process.arch)).map((file) => resolve(repoRoot, file));
const missing = files.filter((file) => !existsSync(file));
if (missing.length > 0) throw new Error('missing release binary to sign: ' + missing.join(', ') + ' (run pnpm build first)');
if (process.platform !== 'win32') throw new Error('Windows Authenticode signing requires Windows + signtool.exe');

const tool = findSigntool();
const timestampUrl = process.env.WINDOWS_TIMESTAMP_URL || 'http://timestamp.digicert.com';
const summary = { ok: true, platform: 'win32', arch: process.arch, tool, dryRun, verifyOnly, verifyPolicy, timestampUrl, files };

function materializePfx() {
  if (process.env.WINDOWS_CERT_PFX_BASE64) {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-sign-pfx-'));
    const path = join(dir, 'release.pfx');
    writeFileSync(path, Buffer.from(process.env.WINDOWS_CERT_PFX_BASE64, 'base64'));
    return { path, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  }
  if (process.env.WINDOWS_CERT_PFX) {
    if (!existsSync(process.env.WINDOWS_CERT_PFX)) throw new Error('WINDOWS_CERT_PFX does not exist: ' + process.env.WINDOWS_CERT_PFX);
    return { path: process.env.WINDOWS_CERT_PFX, cleanup: () => {} };
  }
  throw new Error('Missing Windows code-signing certificate: set WINDOWS_CERT_PFX_BASE64 (CI) or WINDOWS_CERT_PFX (path). Production certificates are an external dependency; see docs/acceptance/spec-67-round4-w7.md.');
}

if (dryRun) {
  console.log(JSON.stringify({ ...summary, dryRun: true, wouldRun: ['signtool sign /fd SHA256 /tr ' + timestampUrl + ' /td SHA256 /f <pfx> /p <redacted> /d dsh-copilot native runtime ...files', verifyPolicy === 'trusted' ? 'signtool verify /pa /all /v ...files' : '(verification by signer thumbprint: local self-signed test only)'] }, null, 2));
  process.exit(0);
}

let pfx = null;
try {
  if (!verifyOnly) {
    const password = process.env.WINDOWS_CERT_PASSWORD;
    if (!password) throw new Error('Missing WINDOWS_CERT_PASSWORD for the Windows code-signing certificate');
    pfx = materializePfx();
    const sign = spawnSync(tool, ['sign', '/fd', 'SHA256', '/tr', timestampUrl, '/td', 'SHA256', '/f', pfx.path, '/p', password, '/d', 'dsh-copilot native runtime', ...files], { stdio: 'inherit' });
    if (sign.error) throw sign.error;
    if (sign.status !== 0) throw new Error('signtool sign failed with exit code ' + sign.status);
  }
  if (verifyPolicy === 'trusted') {
    const verify = spawnSync(tool, ['verify', '/pa', '/all', '/v', ...files], { stdio: 'inherit' });
    if (verify.error) throw verify.error;
    if (verify.status !== 0) throw new Error('signtool verify /pa /all failed with exit code ' + verify.status);
  }
  console.log(JSON.stringify({ ...summary, signed: !verifyOnly, verified: verifyPolicy === 'trusted' ? 'signtool /pa /all' : 'signer-thumbprint' }, null, 2));
} finally {
  if (pfx) pfx.cleanup();
}
