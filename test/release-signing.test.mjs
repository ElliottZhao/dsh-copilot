import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { signTargets } from '../scripts/release/sign-targets.mjs';

const root = new URL('../', import.meta.url);
const read = (relative) => readFileSync(new URL(relative, root), 'utf8');
const releaseWorkflow = () => read('.github/workflows/release-signing.yml');

test('release signing covers exactly the project-owned binaries per platform/arch', () => {
  assert.deepEqual(signTargets('win32', 'x64'), [
    'packages/memory/native/dsh_copilot_memory_core.node',
    'packages/media/bin/win32-x64/dsh-copilot-media-worker.exe',
    'packages/strategy/bin/win32-x64/dsh-copilot-strategy-worker.exe',
  ]);
  assert.deepEqual(signTargets('darwin', 'arm64'), [
    'packages/memory/native/dsh_copilot_memory_core.node',
    'packages/media/bin/darwin-arm64/dsh-copilot-media-worker',
    'packages/strategy/bin/darwin-arm64/dsh-copilot-strategy-worker',
  ]);
  assert.throws(() => signTargets('linux', 'x64'), /only defined for win32 and darwin/);
  const workerBuild = read('packages/media/scripts/build-media-worker.mjs');
  assert.match(workerBuild, /process\.platform \+ '-' \+ process\.arch/, 'worker build directory must match signTargets');
  assert.match(workerBuild, /dsh-copilot-media-worker\.exe/, 'windows worker executable name must match signTargets');
  const strategyWorkerBuild = read('packages/strategy/scripts/build-strategy-worker.mjs');
  assert.match(strategyWorkerBuild, /process\.platform \+ '-' \+ process\.arch/, 'strategy worker build directory must match signTargets');
  assert.match(strategyWorkerBuild, /dsh-copilot-strategy-worker\.exe/, 'windows strategy worker executable name must match signTargets');
});

test('release-signing workflow is secret-gated, least-privilege and covers sign/verify/pack', () => {
  const yml = releaseWorkflow();
  assert.match(yml, /tags: \['v\*'\]/, 'release signing runs on version tags');
  assert.match(yml, /workflow_dispatch:/, 'release signing can be dispatched manually');
  assert.doesNotMatch(yml, /pull_request/, 'signing secrets must never be exposed to pull_request workflows');
  assert.match(yml, /permissions:\r?\n  contents: read/);
  for (const name of [
    'WINDOWS_CERT_PFX_BASE64', 'WINDOWS_CERT_PASSWORD',
    'MACOS_CERT_P12_BASE64', 'MACOS_CERT_PASSWORD', 'MACOS_SIGNING_IDENTITY', 'MACOS_KEYCHAIN_PASSWORD',
    'MACOS_NOTARY_APPLE_ID', 'MACOS_NOTARY_TEAM_ID', 'MACOS_NOTARY_PASSWORD',
  ]) {
    assert.ok(yml.includes('secrets.' + name), 'workflow must read ' + name + ' from GitHub secrets');
  }
  assert.match(yml, /run: node scripts\/release\/sign-windows\.mjs/);
  assert.match(yml, /run: node scripts\/release\/sign-macos\.mjs/);
  assert.match(yml, /run: node scripts\/release\/pack-tarballs\.mjs/);
  assert.match(yml, /node packages\/memory\/scripts\/smoke-native\.mjs/);
  assert.match(yml, /node packages\/media\/scripts\/smoke-media-worker\.mjs/);
  assert.match(yml, /if-no-files-found: error/);
  assert.equal(yml.match(/run: node scripts\/release\/sign-windows\.mjs/g).length, 1);
  assert.equal(yml.match(/node scripts\/release\/sign-macos\.mjs/g).length, 1);
  assert.doesNotMatch(yml, /BEGIN [A-Z ]*PRIVATE KEY/, 'no certificate material may be committed');
});

test('signers enforce the production verification steps and never embed credentials', () => {
  const windows = read('scripts/release/sign-windows.mjs');
  for (const expected of ["'/fd', 'SHA256'", "'/tr', timestampUrl", "'/td', 'SHA256'", "'/f', pfx.path", "'/p', password", "'/d', 'dsh-copilot native runtime'", "'verify', '/pa', '/all', '/v'"]) {
    assert.ok(windows.includes(expected), 'sign-windows.mjs must contain ' + expected);
  }
  assert.match(windows, /WINDOWS_CERT_PFX_BASE64/);
  assert.match(windows, /Missing Windows code-signing certificate/);
  assert.doesNotMatch(windows, /console\.log\([^\n]*password/, 'password must never be printed');
  const macos = read('scripts/release/sign-macos.mjs');
  for (const expected of ['codesign', "'--force'", "'--options', 'runtime'", "'--timestamp'", "'--verify', '--strict'", 'notarytool', "'submit'", "'--wait'", "'Accepted'", '--apple-id', '--team-id', '--password']) {
    assert.ok(macos.includes(expected), 'sign-macos.mjs must contain ' + expected);
  }
  assert.match(macos, /MACOS_CERT_P12_BASE64/);
  assert.match(macos, /<redacted>/);
  assert.match(macos, /\['-p', '-P', '--password', '-k'\]/, 'redact must cover the keychain password flag -k (standards S-R4-15)');
  const pack = read('scripts/release/pack-tarballs.mjs');
  for (const pkg of ['packages/contracts', 'packages/memory', 'packages/media', 'packages/strategy', "'.'"]) assert.ok(pack.includes(pkg), 'pack must include ' + pkg);
  assert.match(pack, /tarballs\.length === packages\.length/);
});

test('local self-signed verification proves signatures and rejects tampering', () => {
  const source = read('scripts/release/verify-windows-selfsigned.mjs');
  assert.match(source, /New-SelfSignedCertificate/);
  assert.match(source, /Get-AuthenticodeSignature/);
  assert.match(source, /signatureType !== 'Authenticode'/);
  assert.match(source, /thumbprint/);
  assert.match(source, /HashMismatch/);
  assert.match(source, /Remove-Item/, 'throwaway certificate must be removed in finally');
  const pkg = JSON.parse(read('package.json'));
  assert.equal(pkg.scripts['verify:windows-signing'], 'node scripts/release/verify-windows-selfsigned.mjs');
  const ignore = read('.gitignore');
  assert.match(ignore, /^release-artifacts\/$/m);
});
