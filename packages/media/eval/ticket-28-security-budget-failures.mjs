#!/usr/bin/env node
/**
 * Real DSH clean-profile acceptance for issue #28 (security, budget and failure-mode acceptance).
 * Manual opt-in; boots the installed DSH host on an isolated clean profile and calls the real
 * ctx.copilotMedia MediaService contract through the validation-only t19 probe plugin.
 * No model inference, network download or GPU use is involved.
 *
 * Usage: node packages/media/eval/ticket-28-security-budget-failures.mjs [--home <isolated dir>] [--report <json path>]
 */
import { spawn, execFileSync } from 'node:child_process';
import { closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../../..');
const args = process.argv.slice(2);
function argValue(flag, fallback) { const i = args.indexOf(flag); return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : fallback; }
const home = resolve(argValue('--home', join(homedir(), '.dsh', 'media-acceptance', 'ticket-28-security-budget-failures')));
const reportPath = resolve(argValue('--report', join(repoRoot, 'docs', 'implementation', 'media', 'ticket-28-security-budget-failures-evidence.json')));
if (!/[\\/]media-acceptance[\\/]ticket-28-security-budget-failures$/u.test(home)) throw new Error('refusing an isolated home outside ~/.dsh/media-acceptance/ticket-28-security-budget-failures');
const installRoot = process.env.DSH_INSTALL_ROOT || 'D:\\DeepSeek Harness';
const dshExe = join(installRoot, 'DeepSeek Harness.exe');
const dshCli = join(installRoot, 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js');
if (!existsSync(dshExe)) throw new Error('DSH installation not found; set DSH_INSTALL_ROOT');
const fixtureSource = join(repoRoot, 'docs', 'implementation', 'media', 'fixtures', 'phase0a-fixed-speech-16k-mono.wav');
if (!existsSync(fixtureSource)) throw new Error('committed phase 0A speech fixture is missing');

const evidence = {
  schemaVersion: 1, ticket: 28, spec: 16, kind: 'dsh-copilot-media-security-budget-failure-acceptance', status: 'running',
  startedAt: new Date().toISOString(),
  environment: { platform: process.platform, arch: process.arch, shellNode: process.version, profile: 'clean', isolatedHome: true, generatedBy: 'packages/media/eval/ticket-28-security-budget-failures.mjs' },
  realVsSimulated: {
    real: ['clean DSH profile install and boot', 'real ctx.copilotMedia MediaService contract calls in the running host', 'real tool surface: five media tools, all declared non-concurrency-safe after hardening', 'real source authorization/unsafe path rejection', 'real validation/budget error codes', 'real busy-database MEDIA_BUSY mapping', 'real ffmpeg frame inspection with cleanup check', 'real plugin disable/enable hot reload', 'real host stop with process-level cleanup recorded'],
    simulatedOrSkipped: ['No speech model inference, network download or GPU use is involved.', 'Adversarial analyzer injection, timeout/cancel propagation, OOM and in-flight unload settlement are covered deterministically in node:test (security-budget-failures.test.mjs).'],
  },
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
function processCount(imageName) {
  try { const out = execFileSync('tasklist.exe', ['/FI', 'IMAGENAME eq ' + imageName, '/FO', 'CSV', '/NH'], { encoding: 'utf8', timeout: 5000, windowsHide: true }); return out.split(/\r?\n/u).filter((line) => line.toLowerCase().includes(imageName.toLowerCase())).length; } catch { return null; }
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
  async function rpc(path) { const response = await fetch(url.origin + '/api/' + path, { headers: { cookie } }); const text = await response.text(); try { return JSON.parse(text); } catch { return { ok: false, httpStatus: response.status }; } }
  return { authenticate, probe, rpc, secretValues: [token, cookie], origin: url.origin };
}
async function waitFor(operation, timeoutMs = 20000, intervalMs = 200) { const deadline = Date.now() + timeoutMs; let last; while (Date.now() < deadline) { try { last = await operation(); if (last) return last; } catch { /* retry */ } await delay(intervalMs); } return last; }

let host; let client; let fixturePath = ''; let videoPath = '';
const ffmpegBefore = processCount('ffmpeg.exe'); const ffprobeBefore = processCount('ffprobe.exe');
try {
  if (existsSync(home)) rmSync(home, { recursive: true, force: true });
  mkdirSync(home, { recursive: true });
  const fixtureDir = join(home, 'fixture'); mkdirSync(fixtureDir, { recursive: true });
  fixturePath = join(fixtureDir, 't28-acceptance-fixture.wav'); copyFileSync(fixtureSource, fixturePath);
  videoPath = join(fixtureDir, 't28-acceptance-video.mp4');
  execFileSync('ffmpeg', ['-hide_banner', '-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=10:duration=1.6', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', videoPath], { windowsHide: true });
  check('videoFixtureGenerated', existsSync(videoPath) && statSync(videoPath).size > 1000, { bytes: statSync(videoPath).size });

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

  const tools = await client.probe('op=tools');
  const names = (tools.mediaTools ?? []).map((tool) => tool.name).sort();
  check('exactlyFiveMediaTools', tools.ok === true && tools.mediaToolCount === 5 && JSON.stringify(names) === JSON.stringify(['media_inspect', 'media_open', 'media_overview', 'media_read', 'media_search']), { mediaToolCount: tools.mediaToolCount, names });
  check('allFiveMediaToolsDeclareNotConcurrencySafe', (tools.mediaTools ?? []).length === 5 && tools.mediaTools.every((tool) => tool.concurrency === false), { concurrency: (tools.mediaTools ?? []).map((tool) => ({ name: tool.name, concurrency: tool.concurrency })) });
  const svc = await client.probe('op=service');
  check('serviceReadySchemaV6ToolsRegistered', svc.ok === true && svc.present === true && svc.status?.ready === true && svc.status?.schemaVersion === 6 && svc.status?.features?.toolsRegistered === true && svc.status?.migration?.state === 'ready', { schemaVersion: svc.status?.schemaVersion, toolsRegistered: svc.status?.features?.toolsRegistered, migrationState: svc.status?.migration?.state });

  const unauth = await client.probe('op=t28&action=openUnauthorized&path=' + encodeURIComponent(fixturePath));
  check('unauthorizedFabricatedPathRejected', unauth.ok === false && unauth.code === 'MEDIA_SOURCE_UNAUTHORIZED' && unauth.messageHasPath === false, { code: unauth.code, messageHasPath: unauth.messageHasPath });
  const traversal = fixtureDir + '\\..\\fixture\\t28-acceptance-fixture.wav';
  const trav = await client.probe('op=t28&action=openTraversal&path=' + encodeURIComponent(traversal));
  check('traversalPathRejected', trav.ok === false && trav.code === 'MEDIA_SOURCE_UNSAFE_PATH' && trav.messageHasPath === false, { code: trav.code, messageHasPath: trav.messageHasPath });
  const opened = await client.probe('op=t28&action=openAuthorized&path=' + encodeURIComponent(fixturePath));
  const mediaId = opened.value?.mediaId;
  check('authorizedOpenThroughRealService', opened.ok === true && opened.value?.ok === true && typeof mediaId === 'string' && mediaId.startsWith('med_') && opened.value?.streamCount === 1, { ok: opened.value?.ok, streamCount: opened.value?.streamCount, jsonHasPath: opened.value?.jsonHasPath, noticeUntrusted: opened.value?.noticeUntrusted });
  check('openResultLeaksNoPathAndAnnotatesUntrustedMetadata', opened.value?.jsonHasPath === false && opened.value?.noticeUntrusted === true, { jsonHasPath: opened.value?.jsonHasPath, noticeUntrusted: opened.value?.noticeUntrusted });

  const countsBefore = (await client.probe('op=t28&action=counts')).counts;
  const invalid = await client.probe('op=t28&action=invalid&mediaId=' + encodeURIComponent(mediaId));
  const expected = { overviewLimit: 'MEDIA_INVALID_INPUT', readLimit: 'MEDIA_INVALID_INPUT', readMaxChars: 'MEDIA_INVALID_INPUT', readOutOfRange: 'MEDIA_INVALID_INPUT', queryTooLong: 'MEDIA_QUERY_TOO_LONG', inspectFps: 'MEDIA_INVALID_INPUT' };
  const invalidMap = Object.fromEntries((invalid.value ?? []).map((row) => [row.name, row.code]));
  check('invalidParamsAndBudgetReturnStableSafeCodes', invalid.ok === true && Object.keys(expected).every((key) => invalidMap[key] === expected[key]), { codes: invalidMap });
  const countsAfter = (await client.probe('op=t28&action=counts')).counts;
  check('invalidCallsLeaveNoDirtyCounts', JSON.stringify(countsBefore) === JSON.stringify(countsAfter), { countsBefore, countsAfter });

  const notCfg = await client.probe('op=t28&action=notConfigured&mediaId=' + encodeURIComponent(mediaId));
  check('missingSpeechAnalyzerDegradesHonestly', notCfg.ok === true && notCfg.value?.status === 'not_configured' && notCfg.value?.noteMatch === true && notCfg.value?.items === 0 && notCfg.value?.speechFeature === false, notCfg.value);

  const busy = await client.probe('op=t28&action=busy&path=' + encodeURIComponent(fixturePath));
  check('busyDatabaseMapsToRetryableMediaBusy', busy.ok === false && busy.code === 'MEDIA_BUSY' && busy.retryable === true && busy.counts?.assets === 1, { code: busy.code, retryable: busy.retryable, assets: busy.counts?.assets });

  const videoOpen = await client.probe('op=retention&action=open&path=' + encodeURIComponent(videoPath));
  const videoMediaId = videoOpen.value?.mediaId;
  const inspected = await client.probe('op=t28&action=inspectReal&mediaId=' + encodeURIComponent(videoMediaId ?? ''));
  check('realFfmpegFrameInspectionThroughService', inspected.ok === true && inspected.value?.ok === true && inspected.value?.frames >= 1 && typeof inspected.value?.frame0?.evidenceId === 'string' && inspected.value?.frame0?.width === 320 && inspected.value?.frame0?.height === 180, { frames: inspected.value?.frames, width: inspected.value?.frame0?.width, height: inspected.value?.frame0?.height });
  const tmpAfterInspect = join(home, 'data', 'dsh-copilot-media', 'cache', 'inspect', 'tmp');
  let tmpEntriesAfterInspect = 0; try { tmpEntriesAfterInspect = existsSync(tmpAfterInspect) ? (await import('node:fs')).readdirSync(tmpAfterInspect).length : 0; } catch { tmpEntriesAfterInspect = -1; }
  check('inspectTempDirectoryCleanedAfterExtraction', tmpEntriesAfterInspect === 0, { tmpEntries: tmpEntriesAfterInspect, tmpDirExists: existsSync(tmpAfterInspect) });

  const plugins = await client.probe('op=plugins');
  const mediaEntry = (plugins.plugins ?? []).find((entry) => entry.moduleName === 'dsh-copilot-media' && entry.enabled === true && typeof entry.entryId === 'string');
  check('mediaPluginEntryFound', plugins.ok === true && mediaEntry !== undefined, { found: mediaEntry !== undefined });
  if (mediaEntry !== undefined) {
    const disabled = await client.probe('op=setEnabled&id=' + encodeURIComponent(mediaEntry.entryId) + '&enabled=false');
    const afterDisable = await waitFor(async () => { const t = await client.probe('op=tools'); const s = await client.probe('op=service'); return t.mediaToolCount === 0 && s.present === false ? { t, s } : undefined; }, 20000);
    check('hotReloadDisableRemovesToolsAndService', disabled.ok === true && afterDisable !== undefined, { mediaToolCountAfterDisable: afterDisable?.t.mediaToolCount, servicePresentAfterDisable: afterDisable?.s.present });
    const enabled = await client.probe('op=setEnabled&id=' + encodeURIComponent(mediaEntry.entryId) + '&enabled=true');
    const afterEnable = await waitFor(async () => { const t = await client.probe('op=tools'); const s = await client.probe('op=service'); return t.mediaToolCount === 5 && s.present === true ? { t, s } : undefined; }, 20000);
    const afterEnableCounts = afterEnable?.s.status?.counts;
    check('hotReloadEnableRestoresToolsAndPersistsData', enabled.ok === true && afterEnable !== undefined && afterEnableCounts?.assets >= 1, { mediaToolCountAfterEnable: afterEnable?.t.mediaToolCount, assetsAfterEnable: afterEnableCounts?.assets });
  }

  await host.stop(); host = undefined;
  await delay(500);
  const ffmpegAfter = processCount('ffmpeg.exe'); const ffprobeAfter = processCount('ffprobe.exe');
  check('noOrphanFfmpegOrFfprobeProcessesAfterHostStop', (ffmpegAfter ?? 0) <= (ffmpegBefore ?? 0) && (ffprobeAfter ?? 0) <= (ffprobeBefore ?? 0), { ffmpegBefore, ffmpegAfter, ffprobeBefore, ffprobeAfter });
  check('hostStoppedCleanly', activeHosts.size === 0, {});
  check('inspectTempRemainsCleanAfterHostStop', existsSync(tmpAfterInspect) === false, { tmpExists: existsSync(tmpAfterInspect) });
  evidence.status = evidence.failures.length === 0 ? 'passed' : 'failed';
} catch (error) {
  evidence.status = 'failed'; evidence.error = { name: typeof error?.name === 'string' ? error.name : 'Error', message: String(error?.message ?? error).slice(0, 300) }; evidence.failures.push('acceptance-error'); console.error(error?.message ?? error);
} finally {
  for (const active of [...activeHosts]) { try { await active.stop(); } catch { /* best effort */ } }
  evidence.finishedAt = new Date().toISOString();
  evidence.passed = evidence.failures.length === 0 && evidence.status === 'passed';
  const serialized = JSON.stringify(evidence);
  const forbidden = [home, fixturePath, videoPath, client?.secretValues?.[0] ?? '', client?.secretValues?.[1] ?? ''].filter((v) => typeof v === 'string' && v.length >= 6);
  evidence.privacy = { contentFree: forbidden.every((v) => !serialized.includes(v)), forbiddenValueCount: forbidden.length };
  mkdirSync(dirname(reportPath), { recursive: true }); writeFileSync(reportPath, JSON.stringify(evidence, null, 2) + '\n');
  console.log('real DSH acceptance: ' + (evidence.passed ? 'PASSED' : 'FAILED') + ' checks=' + Object.keys(evidence.checks).length + ' failures=' + evidence.failures.join(','));
  console.log('evidence: ' + reportPath);
  process.exitCode = evidence.passed ? 0 : 1;
}
