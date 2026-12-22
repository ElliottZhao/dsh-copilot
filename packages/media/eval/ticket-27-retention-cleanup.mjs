#!/usr/bin/env node
/**
 * Real DSH clean-profile acceptance for issue #27 (retention / cascade cleanup / source invalidation / consistency).
 * Manual opt-in; boots the installed DSH host on an isolated clean profile and calls the real ctx.copilotMedia
 * contract through the validation-only t19 probe plugin. No model inference, network or GPU download is used.
 *
 * Usage: node packages/media/eval/ticket-27-retention-cleanup.mjs [--home <isolated dir>] [--report <json path>]
 */
import { spawn } from 'node:child_process';
import { closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../../..');
const args = process.argv.slice(2);
function argValue(flag, fallback) { const i = args.indexOf(flag); return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : fallback; }
const home = resolve(argValue('--home', join(homedir(), '.dsh', 'media-acceptance', 'ticket-27-retention-cleanup')));
const reportPath = resolve(argValue('--report', join(repoRoot, 'docs', 'implementation', 'media', 'ticket-27-retention-cleanup-evidence.json')));
if (!/[\\/]media-acceptance[\\/]ticket-27-retention-cleanup$/u.test(home)) throw new Error('refusing an isolated home outside ~/.dsh/media-acceptance/ticket-27-retention-cleanup');
const installRoot = process.env.DSH_INSTALL_ROOT || 'D:\\DeepSeek Harness';
const dshExe = join(installRoot, 'DeepSeek Harness.exe');
const dshCli = join(installRoot, 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js');
if (!existsSync(dshExe)) throw new Error('DSH installation not found; set DSH_INSTALL_ROOT');
const fixtureSource = join(repoRoot, 'docs', 'implementation', 'media', 'fixtures', 'phase0a-fixed-speech-16k-mono.wav');
if (!existsSync(fixtureSource)) throw new Error('committed phase 0A speech fixture is missing');

const evidence = {
  schemaVersion: 1, ticket: 27, spec: 16, kind: 'dsh-copilot-media-retention-cleanup-acceptance', status: 'running',
  startedAt: new Date().toISOString(),
  environment: { platform: process.platform, arch: process.arch, shellNode: process.version, profile: 'clean', isolatedHome: true, generatedBy: 'packages/media/eval/ticket-27-retention-cleanup.mjs' },
  realVsSimulated: { real: ['clean DSH profile install and boot', 'real ctx.copilotMedia MediaService contract calls inside the running host', 'real ffprobe/ffmpeg light structural analysis on the committed fixture through media_open', 'real SQLite schema v6 migration on a fresh profile', 'real scheduler active on plugin apply', 'real cascade purge of opened asset rows and audit', 'real original file preservation'], simulatedOrSkipped: ['No model inference, network or GPU download is used.', 'TTL expiry by clock and in-flight race fences are covered deterministically in node:test (retention.test.mjs), not in this real profile run.'] },
  checks: {}, failures: [], privacy: { contentFree: true },
};
function check(name, condition, detail = {}) { evidence.checks[name] = { passed: condition === true, ...detail }; if (condition !== true) evidence.failures.push(name); console.log((condition === true ? 'PASS ' : 'FAIL ') + name); return condition === true; }
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
function sha256(path) { return createHash('sha256').update(readFileSync(path)).digest('hex'); }
function runDsh(dshArgs, timeoutMs = 180000) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(dshExe, ['--expose-internals', dshCli, ...dshArgs], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', DSH_HOME: home }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = '';
    const timer = setTimeout(() => { try { child.kill(); } catch { /* ignore */ } }, timeoutMs);
    child.stdout.on('data', (c) => { if (stdout.length < 2000000) stdout += c.toString('utf8'); });
    child.stderr.on('data', (c) => { if (stderr.length < 2000000) stderr += c.toString('utf8'); });
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => { clearTimeout(timer); resolvePromise({ status: code, stdout, stderr }); });
  });
}
const activeHosts = new Set();
async function startHost(logPath) {
  const fd = openSync(logPath, 'w');
  const child = spawn(dshExe, ['--expose-internals', dshCli, '--profile', 'clean', '--no-open', '--host', '127.0.0.1', '--port', '0'], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', DSH_HOME: home }, windowsHide: true, stdio: ['ignore', fd, fd] });
  const host = { child, async stop() { if (child.exitCode === null) { child.kill(); await new Promise((r) => { const t = setTimeout(() => { try { spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }); } catch { /* ignore */ } r(); }, 2500); child.once('close', () => { clearTimeout(t); r(); }); }); } try { closeSync(fd); } catch { /* ignore */ } activeHosts.delete(host); } };
  activeHosts.add(host);
  const deadline = Date.now() + 30000; let log = '';
  while (Date.now() < deadline) { if (existsSync(logPath)) log = readFileSync(logPath, 'utf8'); if (/dsh web: (\S+)/u.test(log)) break; if (child.exitCode !== null) break; await delay(250); }
  const match = /dsh web: (\S+)/u.exec(log);
  if (!match) { await host.stop(); throw new Error('DSH host did not print an entry URL'); }
  return { ...host, entryUrl: match[1] };
}
function makeClient(entryUrl) {
  const url = new URL(entryUrl); let cookie = ''; const token = url.searchParams.get('token') ?? '';
  async function authenticate() { const response = await fetch(url.origin + '/?token=' + encodeURIComponent(token), { redirect: 'manual' }); cookie = (response.headers.get('set-cookie') || '').split(';')[0]; if (!cookie) throw new Error('no auth cookie from DSH host'); }
  async function probe(query) { const response = await fetch(url.origin + '/api/t19-probe?' + query, { headers: { cookie } }); const text = await response.text(); try { return JSON.parse(text); } catch { return { ok: false, httpStatus: response.status }; } }
  return { authenticate, probe, secretValues: [token, cookie] };
}

let host; let client; let fixturePath = '';
try {
  if (existsSync(home)) rmSync(home, { recursive: true, force: true });
  mkdirSync(home, { recursive: true });
  const fixtureDir = join(home, 'fixture'); mkdirSync(fixtureDir, { recursive: true });
  fixturePath = join(fixtureDir, 'acceptance-fixture.wav'); copyFileSync(fixtureSource, fixturePath);
  const memorySentinel = join(home, 'memory-sentinel.txt'); writeFileSync(memorySentinel, 'memory sentinel; retention cleanup must never delete this');
  const beforeSha = sha256(fixturePath); const beforeSize = statSync(fixturePath).size;
  const init = await runDsh(['--profile', 'clean', '--from-default-profile', 'web', '--dump-config']);
  check('cleanProfileInitialized', init.status === 0, { exitStatus: init.status });
  const added = await runDsh(['plugin', '--profile', 'clean', 'add', repoRoot]);
  check('rootBundleInstalled', added.status === 0, { exitStatus: added.status, package: 'dsh-copilot' });
  const probeAdded = await runDsh(['plugin', '--profile', 'clean', 'add', join(here, 'support', 't19-probe-plugin')]);
  check('validationProbePluginInstalled', probeAdded.status === 0, { exitStatus: probeAdded.status, kind: 'validation-only' });
  const profilePatchPath = join(home, 'profiles', 'clean', 'cordis.patch.yml');
  const originalPatch = existsSync(profilePatchPath) ? readFileSync(profilePatchPath, 'utf8') : '';
  const comments = originalPatch.split(/\r?\n/u).filter((line) => line.startsWith('#')).join('\n');
  writeFileSync(profilePatchPath, comments + '\n' + '- insert:\n    - id: t19-media-probe\n      name: t19-media-probe\n      config: {}\n');
  host = await startHost(join(home, 'accept-host.log'));
  client = makeClient(host.entryUrl); await client.authenticate();
  check('realHostBooted', true);

  const svc = await client.probe('op=service');
  const svcStatus = svc?.status;
  check('serviceStatusSchemaV6RetentionAndMigrationReady', svc.ok === true && svc.present === true && svcStatus?.ready === true && svcStatus?.schemaVersion === 6 && svcStatus?.migration?.state === 'ready' && svcStatus?.retention?.ttlMs === 2592000000 && svcStatus?.retention?.maintenanceIntervalMs === 3600000 && svcStatus?.features?.toolsRegistered === true, { schemaVersion: svcStatus?.schemaVersion, migrationState: svcStatus?.migration?.state, ttlMs: svcStatus?.retention?.ttlMs, maintenanceIntervalMs: svcStatus?.retention?.maintenanceIntervalMs, toolsRegistered: svcStatus?.features?.toolsRegistered });
  const ms0 = await client.probe('op=retention&action=maintenanceStatus');
  check('schedulerActiveFromPluginLifecycle', ms0.ok === true && ms0.value?.scheduler?.active === true && ms0.value?.scheduler?.configured === true && ms0.value?.ttlMs === 2592000000 && Array.isArray(ms0.value?.activeCleanups) && ms0.value.activeCleanups.length === 0, { active: ms0.value?.scheduler?.active, configured: ms0.value?.scheduler?.configured, ttlMs: ms0.value?.ttlMs, ticks: ms0.value?.scheduler?.ticks });
  const mig = await client.probe('op=retention&action=migrationStatus');
  check('migrationDiagnosticReadyAtV6', mig.ok === true && mig.value?.state === 'ready' && mig.value?.supportedVersion === 6 && mig.value?.writeBlocked === false && mig.value?.failedMigration === null, { state: mig.value?.state, supportedVersion: mig.value?.supportedVersion, schemaVersion: mig.value?.schemaVersion });

  const opened = await client.probe('op=retention&action=open&path=' + encodeURIComponent(fixturePath));
  const mediaId = opened?.value?.mediaId;
  check('mediaOpenThroughRealServiceContract', opened.ok === true && opened.value?.ok === true && typeof mediaId === 'string' && mediaId.startsWith('med_') && opened.value?.sourceState?.current === true && opened.value?.coverage?.current === true, { opened: opened.value?.ok === true, hasMediaId: typeof mediaId === 'string', sourceCurrent: opened.value?.sourceState?.current, evidenceCount: opened.value?.coverage?.streams?.[0]?.analyzed?.length });
  const consistency0 = await client.probe('op=retention&action=checkConsistency');
  check('consistencyHealthyAfterRealOpen', consistency0.ok === true && consistency0.value?.healthy === true && consistency0.value?.scope?.assetsChecked === 1 && consistency0.value?.sqlite?.integrity === 'ok', { healthy: consistency0.value?.healthy, assetsChecked: consistency0.value?.scope?.assetsChecked, sqliteIntegrity: consistency0.value?.sqlite?.integrity });

  const purge = await client.probe('op=retention&action=purge&mediaId=' + encodeURIComponent(mediaId));
  const receipt = purge?.value;
  check('purgeCascadeCompletedWithBoundary', purge.ok === true && receipt?.existed === true && receipt?.status === 'completed' && receipt?.removed?.assets === 1 && receipt?.removed?.evidence > 0 && receipt?.removed?.coverage > 0 && receipt?.boundary?.originalMediaTouched === false && receipt?.boundary?.dshAttachmentsTouched === false && receipt?.boundary?.sessionLogsTouched === false && receipt?.boundary?.memoryTouched === false && typeof receipt?.auditId === 'string', { existed: receipt?.existed, status: receipt?.status, removedEvidence: receipt?.removed?.evidence, removedCoverage: receipt?.removed?.coverage, removedAssets: receipt?.removed?.assets, originalMediaTouched: receipt?.boundary?.originalMediaTouched, dshAttachmentsTouched: receipt?.boundary?.dshAttachmentsTouched, sessionLogsTouched: receipt?.boundary?.sessionLogsTouched });
  check('originalMediaAndMemorySentinelPreserved', existsSync(fixturePath) && sha256(fixturePath) === beforeSha && statSync(fixturePath).size === beforeSize && existsSync(memorySentinel) && readFileSync(memorySentinel, 'utf8').startsWith('memory sentinel'), { originalExists: existsSync(fixturePath), originalUnchanged: existsSync(fixturePath) && sha256(fixturePath) === beforeSha, memorySentinelExists: existsSync(memorySentinel) });
  const audits = await client.probe('op=retention&action=listAudit');
  const auditSerialized = JSON.stringify(audits.value ?? null);
  check('contentFreeCleanupAuditRemains', audits.ok === true && Array.isArray(audits.value) && audits.value.length === 1 && audits.value[0]?.outcome === 'completed' && auditSerialized.includes('acceptance-fixture') === false && auditSerialized.includes(home) === false && audits.value[0]?.removed?.evidence > 0, { auditCount: Array.isArray(audits.value) ? audits.value.length : null, outcome: audits.value?.[0]?.outcome, cacheRemovedFiles: audits.value?.[0]?.cacheRemovedFiles });
  const again = await client.probe('op=retention&action=purge&mediaId=' + encodeURIComponent(mediaId));
  check('purgeIsIdempotent', again.ok === true && again.value?.existed === false && again.value?.alreadyDeleted === true && (await client.probe('op=retention&action=listAudit')).value?.length === 1, { existed: again.value?.existed, alreadyDeleted: again.value?.alreadyDeleted });
  const afterStatus = await client.probe('op=retention&action=getStatus');
  check('countsZeroAfterPurge', afterStatus.ok === true && afterStatus.value?.counts?.assets === 0 && afterStatus.value?.counts?.evidence === 0 && afterStatus.value?.counts?.coverage === 0, { counts: afterStatus.value?.counts });
  const consistency1 = await client.probe('op=retention&action=checkConsistency');
  check('consistencyHealthyAfterPurge', consistency1.ok === true && consistency1.value?.healthy === true && consistency1.value?.scope?.assetsChecked === 0, { healthy: consistency1.value?.healthy, assetsChecked: consistency1.value?.scope?.assetsChecked });
  const run = await client.probe('op=retention&action=runMaintenance');
  check('manualMaintenanceRunCompleted', run.ok === true && run.value?.outcome === 'completed' && run.value?.trigger === 'manual' && run.value?.failed?.length === 0, { outcome: run.value?.outcome, trigger: run.value?.trigger, scannedAssets: run.value?.scannedAssets });
  const missing = await client.probe('op=retention&action=getSourceState&mediaId=' + encodeURIComponent(mediaId));
  check('purgedAssetIsGoneFromContract', missing.ok === false && missing.code === 'MEDIA_NOT_FOUND', { code: missing.code });
  await host.stop(); host = undefined;
  check('hostStoppedCleanly', activeHosts.size === 0, {});
  evidence.status = evidence.failures.length === 0 ? 'passed' : 'failed';
} catch (error) {
  evidence.status = 'failed'; evidence.error = { name: typeof error?.name === 'string' ? error.name : 'Error', message: String(error?.message ?? error).slice(0, 300) }; evidence.failures.push('acceptance-error'); console.error(error?.message ?? error);
} finally {
  for (const active of [...activeHosts]) { try { await active.stop(); } catch { /* best effort */ } }
  evidence.finishedAt = new Date().toISOString();
  evidence.passed = evidence.failures.length === 0 && evidence.status === 'passed';
  const serialized = JSON.stringify(evidence);
  const forbidden = [home, fixturePath, client?.secretValues?.[0] ?? '', client?.secretValues?.[1] ?? ''].filter((v) => typeof v === 'string' && v.length >= 6);
  evidence.privacy = { contentFree: forbidden.every((v) => !serialized.includes(v)), forbiddenValueCount: forbidden.length };
  mkdirSync(dirname(reportPath), { recursive: true }); writeFileSync(reportPath, JSON.stringify(evidence, null, 2) + '\n');
  console.log('real DSH acceptance: ' + (evidence.passed ? 'PASSED' : 'FAILED') + ' checks=' + Object.keys(evidence.checks).length + ' failures=' + evidence.failures.join(','));
  console.log('evidence: ' + reportPath);
  process.exitCode = evidence.passed ? 0 : 1;
}