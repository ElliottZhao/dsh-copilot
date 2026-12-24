#!/usr/bin/env node
/**
 * Local end-to-end verification of the Windows Authenticode signing path without a
 * production certificate. Creates a throwaway self-signed code-signing certificate in
 * the current user's store, signs copies of the built release binaries through the same
 * scripts/release/sign-windows.mjs used by the release workflow, then checks that:
 *   - each signed file carries an Authenticode signature from the test certificate;
 *   - tampering with a signed byte makes Windows report HashMismatch;
 * the throwaway certificate is removed again. It never writes to the repo.
 */
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { signTargets } from './sign-targets.mjs';
import { findSigntool } from './windows-tools.mjs';

if (process.platform !== 'win32') throw new Error('verify-windows-selfsigned.mjs only runs on Windows');
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
findSigntool();
const targets = signTargets('win32', process.arch);
for (const relative of targets) {
  if (!existsSync(join(repoRoot, relative))) throw new Error('missing built artifact ' + relative + '; run pnpm build first');
}
const work = mkdtempSync(join(tmpdir(), 'dsh-winsign-verify-'));
const copies = targets.map((relative, index) => {
  const destination = join(work, String(index) + '-' + basename(relative));
  copyFileSync(join(repoRoot, relative), destination);
  return destination;
});
const password = 'dsh-' + randomBytes(12).toString('hex');
const createScript = join(work, 'create-cert.ps1');
writeFileSync(createScript, [
  "param([string]$WorkDir)",
  "$ErrorActionPreference = 'Stop'",
  "$cert = New-SelfSignedCertificate -Type CodeSigningCert -Subject 'CN=dsh-copilot local signing verification' -CertStoreLocation 'Cert:\\CurrentUser\\My' -KeyExportPolicy Exportable -KeyAlgorithm RSA -KeyLength 2048 -NotAfter (Get-Date).AddHours(4)",
  "$thumb = $cert.Thumbprint",
  "$secure = ConvertTo-SecureString -String $env:DSH_SIGN_PROBE_PASSWORD -Force -AsPlainText",
  "Export-PfxCertificate -Cert ('Cert:\\CurrentUser\\My\\' + $thumb) -FilePath (Join-Path $WorkDir 'selfsigned.pfx') -Password $secure | Out-Null",
  "Write-Output $thumb",
].join('\n'));
const verifyScript = join(work, 'verify-signature.ps1');
writeFileSync(verifyScript, [
  "$ErrorActionPreference = 'Stop'",
  "$files = $env:DSH_SIGN_PROBE_FILES | ConvertFrom-Json",
  "$out = foreach ($file in $files) {",
  "  $sig = Get-AuthenticodeSignature -FilePath $file",
  "  [pscustomobject]@{ file = $file; status = [string]$sig.Status; statusMessage = $sig.StatusMessage; signatureType = [string]$sig.SignatureType; thumbprint = if ($sig.SignerCertificate) { $sig.SignerCertificate.Thumbprint } else { $null } }",
  "}",
  "$out | ConvertTo-Json -Depth 4 -Compress",
].join('\n'));

function pwsh(args, env) {
  const result = spawnSync('pwsh', ['-NoProfile', '-ExecutionPolicy', 'Bypass', ...args], { encoding: 'utf8', env: { ...process.env, ...env } });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error('pwsh ' + args.join(' ') + ' exited with ' + result.status + '\n' + result.stdout + '\n' + result.stderr);
  return result.stdout.trim();
}
function verify(files) {
  const raw = pwsh(['-File', verifyScript], { DSH_SIGN_PROBE_FILES: JSON.stringify(files) });
  const parsed = JSON.parse(raw);
  return Array.isArray(parsed) ? parsed : [parsed];
}

let thumbprint = null;
let summary;
try {
  thumbprint = pwsh(['-File', createScript, '-WorkDir', work], { DSH_SIGN_PROBE_PASSWORD: password }).split(/\r?\n/).pop().trim();
  if (!/^[0-9A-F]{40}$/.test(thumbprint)) throw new Error('unexpected self-signed certificate thumbprint: ' + thumbprint);
  const sign = spawnSync(process.execPath, [join(repoRoot, 'scripts', 'release', 'sign-windows.mjs'), '--verify-policy=signer', ...copies], {
    encoding: 'utf8',
    env: { ...process.env, WINDOWS_CERT_PFX: join(work, 'selfsigned.pfx'), WINDOWS_CERT_PASSWORD: password },
  });
  if (sign.error) throw sign.error;
  if (sign.status !== 0) throw new Error('sign-windows.mjs exited with ' + sign.status + '\n' + sign.stdout + '\n' + sign.stderr);
  const signed = verify(copies);
  for (const entry of signed) {
    if (entry.signatureType !== 'Authenticode') throw new Error(entry.file + ' has no Authenticode signature: ' + JSON.stringify(entry));
    if ((entry.thumbprint || '').toUpperCase() !== thumbprint) throw new Error(entry.file + ' was signed by an unexpected certificate: ' + entry.thumbprint);
  }
  const tampered = copies.map((copy) => {
    const path = copy + '.tampered';
    const bytes = readFileSync(copy);
    const offset = Math.floor(bytes.length / 2);
    bytes[offset] = bytes[offset] ^ 0xff;
    writeFileSync(path, bytes);
    return path;
  });
  const tamperedResults = verify(tampered);
  for (const entry of tamperedResults) {
    if (entry.status !== 'HashMismatch') throw new Error('tampered file was not rejected as HashMismatch: ' + JSON.stringify(entry));
  }
  summary = {
    ok: true,
    platform: 'win32',
    arch: process.arch,
    certificate: { subject: 'CN=dsh-copilot local signing verification', thumbprint, trustedRoot: false },
    signed: signed.map((entry) => ({ file: basename(entry.file), bytes: statSync(entry.file).size, status: entry.status, signatureType: entry.signatureType, thumbprint: entry.thumbprint })),
    tampered: tamperedResults.map((entry) => ({ file: basename(entry.file), status: entry.status })),
  };
} finally {
  if (thumbprint) spawnSync('pwsh', ['-NoProfile', '-Command', "Remove-Item -Path ('Cert:\\CurrentUser\\My\\' + '" + thumbprint + "') -Force -ErrorAction SilentlyContinue"], { encoding: 'utf8' });
  rmSync(work, { recursive: true, force: true });
}
console.log(JSON.stringify(summary, null, 2));
