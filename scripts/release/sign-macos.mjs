#!/usr/bin/env node
/**
 * Codesign (Developer ID Application, hardened runtime, secure timestamp) and notarize
 * the project-owned macOS release binaries, then wait for Apple's notary verdict.
 *
 * Secrets are read from the environment only:
 *   MACOS_CERT_P12_BASE64 / MACOS_CERT_P12   PKCS#12 Developer ID certificate (base64 or path)
 *   MACOS_CERT_PASSWORD                     password of the .p12
 *   MACOS_SIGNING_IDENTITY                 e.g. 'Developer ID Application: Name (TEAMID)'
 *   MACOS_KEYCHAIN_PASSWORD                throwaway keychain password
 *   MACOS_NOTARY_APPLE_ID                  Apple ID for notarytool
 *   MACOS_NOTARY_TEAM_ID                   Apple team id for notarytool
 *   MACOS_NOTARY_PASSWORD                  app-specific password for notarytool
 *
 * Usage: node scripts/release/sign-macos.mjs [--dry-run] [--skip-notarize] [files...]
 */
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { signTargets } from './sign-targets.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const argv = process.argv.slice(2);
const dryRun = argv.includes('--dry-run');
const skipNotarize = argv.includes('--skip-notarize');
const fileArgs = argv.filter((arg) => !arg.startsWith('--'));
const files = (fileArgs.length > 0 ? fileArgs : signTargets('darwin', process.arch)).map((file) => resolve(repoRoot, file));
const missing = files.filter((file) => !existsSync(file));
if (missing.length > 0) throw new Error('missing release binary to sign: ' + missing.join(', ') + ' (run pnpm build first)');
if (process.platform !== 'darwin') throw new Error('macOS codesign/notarytool require macOS');

function required(name) {
  const value = process.env[name];
  if (!value) throw new Error('Missing required signing environment variable ' + name + ' (see docs/acceptance/spec-67-round4-w7.md; production certificates are an external dependency)');
  return value;
}

if (dryRun) {
  console.log(JSON.stringify({ ok: true, dryRun: true, platform: 'darwin', arch: process.arch, files, notarize: !skipNotarize, steps: ['security import PKCS#12 into throwaway keychain', 'codesign --force --options runtime --timestamp --sign <MACOS_SIGNING_IDENTITY> <file>', 'codesign --verify --strict --verbose=2 <file>', !skipNotarize ? 'ditto zip signed payload -> xcrun notarytool submit --wait --output-format json -> require status Accepted' : 'notarization skipped by --skip-notarize'] }, null, 2));
  process.exit(0);
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const diagnostics = [result.stdout, result.stderr].filter(Boolean).join('\n').trim();
    throw new Error(command + ' ' + redact(args).join(' ') + ' exited with ' + result.status + (diagnostics ? '\n' + diagnostics : ''));
  }
  return result;
}
function redact(args) {
  const secrets = [process.env.MACOS_CERT_PASSWORD, process.env.MACOS_KEYCHAIN_PASSWORD, process.env.MACOS_NOTARY_PASSWORD].filter(Boolean);
  return args.map((arg, index) => (secrets.includes(arg) || ['-p', '-P', '--password', '-k'].includes(args[index - 1]) ? '<redacted>' : arg));
}

const identity = required('MACOS_SIGNING_IDENTITY');
const keychainPassword = required('MACOS_KEYCHAIN_PASSWORD');
const certPassword = required('MACOS_CERT_PASSWORD');
const work = mkdtempSync(join(tmpdir(), 'dsh-macos-sign-'));
const keychain = join(work, 'release-signing.keychain-db');
let keychainCreated = false;
try {
  let p12Path;
  if (process.env.MACOS_CERT_P12_BASE64) {
    p12Path = join(work, 'release.p12');
    writeFileSync(p12Path, Buffer.from(process.env.MACOS_CERT_P12_BASE64, 'base64'));
  } else if (process.env.MACOS_CERT_P12) {
    p12Path = resolve(process.env.MACOS_CERT_P12);
    if (!existsSync(p12Path)) throw new Error('MACOS_CERT_P12 does not exist: ' + p12Path);
  } else {
    throw new Error('Missing macOS signing certificate: set MACOS_CERT_P12_BASE64 (CI) or MACOS_CERT_P12 (path)');
  }
  run('security', ['create-keychain', '-p', keychainPassword, keychain]);
  keychainCreated = true;
  run('security', ['set-keychain-settings', '-lut', '21600', keychain]);
  run('security', ['unlock-keychain', '-p', keychainPassword, keychain]);
  run('security', ['import', p12Path, '-k', keychain, '-P', certPassword, '-T', '/usr/bin/codesign']);
  run('security', ['set-key-partition-list', '-S', 'apple-tool:,apple:,codesign:', '-s', '-k', keychainPassword, keychain]);
  const identities = run('security', ['find-identity', '-v', '-p', 'codesigning', keychain]).stdout;
  if (!identities.includes(identity)) throw new Error('MACOS_SIGNING_IDENTITY was not found in the imported keychain: ' + identity);
  for (const file of files) {
    run('codesign', ['--force', '--options', 'runtime', '--timestamp', '--keychain', keychain, '--sign', identity, file], { stdio: 'inherit' });
    run('codesign', ['--verify', '--strict', '--verbose=2', file], { stdio: 'inherit' });
  }
  let notarization = null;
  if (!skipNotarize) {
    const appleId = required('MACOS_NOTARY_APPLE_ID');
    const teamId = required('MACOS_NOTARY_TEAM_ID');
    const notaryPassword = required('MACOS_NOTARY_PASSWORD');
    const payload = join(work, 'payload');
    for (const file of files) {
      const destination = join(payload, relative(repoRoot, file));
      mkdirSync(dirname(destination), { recursive: true });
      copyFileSync(file, destination);
    }
    const zip = join(work, 'notarize.zip');
    run('ditto', ['-c', '-k', '--keepParent', payload, zip]);
    const submit = run('xcrun', ['notarytool', 'submit', zip, '--apple-id', appleId, '--team-id', teamId, '--password', notaryPassword, '--wait', '--output-format', 'json']);
    let verdict;
    try {
      const start = submit.stdout.indexOf('{');
      const end = submit.stdout.lastIndexOf('}');
      verdict = JSON.parse(submit.stdout.slice(start, end + 1));
    } catch {
      throw new Error('notarytool did not return a JSON verdict: ' + submit.stdout + '\n' + submit.stderr);
    }
    if (verdict.status !== 'Accepted') {
      let log = '';
      if (verdict.id) {
        const logResult = spawnSync('xcrun', ['notarytool', 'log', verdict.id, '--apple-id', appleId, '--team-id', teamId, '--password', notaryPassword], { encoding: 'utf8' });
        log = (logResult.stdout ?? '') + (logResult.stderr ?? '');
      }
      throw new Error('Apple notarization was not Accepted (status=' + verdict.status + ' id=' + verdict.id + ')\n' + log);
    }
    notarization = { id: verdict.id, status: verdict.status };
  }
  console.log(JSON.stringify({ ok: true, platform: 'darwin', arch: process.arch, files, signed: true, identity, notarization }, null, 2));
} finally {
  if (keychainCreated) spawnSync('security', ['delete-keychain', keychain], { encoding: 'utf8' });
  rmSync(work, { recursive: true, force: true });
}
