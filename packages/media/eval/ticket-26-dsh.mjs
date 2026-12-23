#!/usr/bin/env node
/**
 * Real DSH acceptance for ticket #26 on an isolated clean profile.
 * Manual/opt-in; not part of the offline test suite. Uses the real Host Remote HTTP path and real network
 * only for a tiny pinned optional artifact. No model inference is claimed or run here.
 *
 * Usage: node packages/media/eval/ticket-26-dsh.mjs [--home <isolated dir>] [--report <json path>]
 */
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadBuiltInMediaManifest } from '../dist/index.js';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../../..');
const cliArgs = process.argv.slice(2);
const argValue = (flag, fallback) => { const i = cliArgs.indexOf(flag); return i >= 0 && cliArgs[i + 1] !== undefined ? cliArgs[i + 1] : fallback; };
const home = resolve(argValue('--home', join(homedir(), '.dsh', 'media-acceptance', 'ticket-26-model-settings')));
const reportPath = resolve(argValue('--report', join(repoRoot, 'docs', 'implementation', 'media', 'ticket-26-model-settings-evidence.json')));
if (!/[\\/]media-acceptance[\\/]ticket-26-model-settings$/u.test(home)) throw new Error('refusing an isolated home outside ~/.dsh/media-acceptance/ticket-26-model-settings');
const installRoot = process.env.DSH_INSTALL_ROOT || 'D:\\DeepSeek Harness';
const dshExe = join(installRoot, 'DeepSeek Harness.exe');
const dshCli = join(installRoot, 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js');
if (!existsSync(dshExe)) throw new Error('DSH installation not found; set DSH_INSTALL_ROOT');

const SMALL_ID = 'diarization-segmentation-3.0';
const SMALL_SHA = '220ad67ca923bef2fa91f2390c786097bf305bceb5e261d4af67b38e938e1079';
const SMALL_BYTES = 5992913;
const CANCEL_ID = 'whisper-cpp-cuda12.4-v1.9.2';
const evidence = {
  schemaVersion: 1, ticket: 26, spec: 16, kind: 'dsh-copilot-media-model-settings-acceptance', status: 'running',
  startedAt: new Date().toISOString(),
  environment: { platform: process.platform, arch: process.arch, shellNode: process.version, profile: 'clean', isolatedHome: true, generatedBy: 'packages/media/eval/ticket-26-dsh.mjs' },
  realVsSimulated: {
    real: ['clean DSH profile install and boot', 'native web API copilotMedia Remote calls', 'real hardware probe via host', 'real HTTPS download of the smallest pinned artifact through the plugin fetch path', 'real SHA-256 verification and plugin-owned file', 'real in-flight download cancellation of the 670 MB runtime archive (stopped early)', 'real plugin service disposal cancelling an in-flight download', 'real plugin-owned cleanup and host stop'],
    simulatedOrSkipped: ['No real model inference was run.', 'No full balanced/high-quality tier download was performed because of C: budget; runtime/model extraction and smoke were verified by deterministic tests with injected fetch/runtime.', 'Native Settings client is verified by its deterministic React-mock suite and by boot HTML module injection; this script does not click the page in a browser.'],
  },
  checks: {}, failures: [], privacy: { contentFree: true },
};
function check(name, condition, detail = {}) {
  evidence.checks[name] = { passed: condition === true, ...detail };
  if (condition !== true) evidence.failures.push(name);
  console.log((condition === true ? 'PASS ' : 'FAIL ') + name);
  return condition === true;
}
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
function sanitizeError(error) { return { name: typeof error?.name === 'string' ? error.name.slice(0, 80) : 'Error', code: typeof error?.code === 'string' ? error.code.slice(0, 100) : 'acceptance-error' }; }
function responseCode(response) { return typeof response?.error?.code === 'string' ? response.error.code.slice(0, 160) : null; }

function runDsh(dshArgs, timeoutMs = 180_000) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(dshExe, ['--expose-internals', dshCli, ...dshArgs], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', DSH_HOME: home }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = ''; let stderr = '';
    const timer = setTimeout(() => { try { child.kill(); } catch { /* ignore */ } }, timeoutMs);
    child.stdout.on('data', (chunk) => { if (stdout.length < 2_000_000) stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk) => { if (stderr.length < 2_000_000) stderr += chunk.toString('utf8'); });
    child.on('error', (error) => { clearTimeout(timer); reject(error); });
    child.on('close', (code) => { clearTimeout(timer); resolvePromise({ status: code, stdout, stderr }); });
  });
}
const activeHosts = new Set();
async function startHost(logPath) {
  const fd = openSync(logPath, 'w');
  const child = spawn(dshExe, ['--expose-internals', dshCli, '--profile', 'clean', '--no-open', '--host', '127.0.0.1', '--port', '0'], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', DSH_HOME: home }, windowsHide: true, stdio: ['ignore', fd, fd],
  });
  const host = {
    child, logPath, exited: false,
    async stop() {
      if (child.exitCode === null) {
        child.kill();
        await new Promise((resolveStop) => {
          const timer = setTimeout(() => { try { spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }); } catch { /* ignore */ } resolveStop(); }, 2500);
          child.once('close', () => { clearTimeout(timer); resolveStop(); });
        });
      }
      host.exited = child.exitCode !== null;
      try { closeSync(fd); } catch { /* already closed */ }
      activeHosts.delete(host);
    },
  };
  activeHosts.add(host);
  const deadline = Date.now() + 30_000;
  let log = '';
  while (Date.now() < deadline) {
    if (existsSync(logPath)) log = readFileSync(logPath, 'utf8');
    if (/dsh web: (\S+)/u.test(log)) break;
    if (child.exitCode !== null) break;
    await delay(250);
  }
  const match = /dsh web: (\S+)/u.exec(log);
  if (!match) { await host.stop(); throw new Error('DSH host did not print an entry URL'); }
  return { ...host, entryUrl: match[1] };
}
function makeClient(entryUrl) {
  const url = new URL(entryUrl);
  let cookie = '';
  let token = url.searchParams.get('token') ?? '';
  async function authenticate() {
    const response = await fetch(url.origin + '/?token=' + encodeURIComponent(token), { redirect: 'manual' });
    cookie = (response.headers.get('set-cookie') || '').split(';')[0];
    if (!cookie) throw new Error('no auth cookie from DSH host');
  }
  async function rpc(endpoint, rpcArgs = {}) {
    const response = await fetch(url.origin + '/api/' + endpoint, {
      method: 'POST', headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ type: 'client-request', rpcId: randomUUID(), method: endpoint, payload: { args: rpcArgs } }),
    });
    const text = await response.text();
    try { const json = JSON.parse(text); return json.result ?? { ok: false, httpStatus: response.status, error: { code: 'missing-rpc-result' } }; }
    catch { return { ok: false, httpStatus: response.status, error: { code: 'http-non-json' } }; }
  }
  async function probe(query) {
    const response = await fetch(url.origin + '/api/t19-probe?' + query, { headers: { cookie } });
    const text = await response.text();
    try { return JSON.parse(text); } catch { return { ok: false, httpStatus: response.status }; }
  }
  async function html() { const response = await fetch(url.origin + '/', { headers: { cookie } }); return await response.text(); }
  return { authenticate, rpc, probe, html, secretValues: [token, cookie] };
}
async function waitFor(operation, timeoutMs = 120_000, intervalMs = 150) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try { last = await operation(); if (last) return last; } catch { /* retry */ }
    await delay(intervalMs);
  }
  return last;
}
function fileSha256(path) { return createHash('sha256').update(readFileSync(path)).digest('hex'); }

let host; let client; let fixturePath = '';
try {
  if (existsSync(home)) rmSync(home, { recursive: true, force: true });
  mkdirSync(home, { recursive: true });
  const fixtureDir = join(home, 'fixture'); mkdirSync(fixtureDir, { recursive: true });
  fixturePath = join(fixtureDir, 'original-media-sentinel.bin');
  writeFileSync(fixturePath, 'original media sentinel; must never be deleted by model cleanup');
  const memorySentinel = join(home, 'memory-sentinel.txt');
  writeFileSync(memorySentinel, 'memory sentinel; must never be deleted by model cleanup');
  const dataDir = join(home, 'data', 'dsh-copilot-media');
  const manifest = loadBuiltInMediaManifest();
  const smallArtifact = manifest.artifacts.find((item) => item.id === SMALL_ID);
  const cancelArtifact = manifest.artifacts.find((item) => item.id === CANCEL_ID);
  check('pinnedManifestMatchesIndependentLiterals', smallArtifact?.sha256 === SMALL_SHA && smallArtifact?.sizeBytes === SMALL_BYTES && cancelArtifact?.sizeBytes === 670611449 && manifest.tiers.length === 3, {
    smallArtifactId: SMALL_ID, smallBytes: SMALL_BYTES, smallSha256: SMALL_SHA, cancelArtifactId: CANCEL_ID, cancelPinnedBytes: cancelArtifact?.sizeBytes, tierIds: manifest.tiers.map((tier) => tier.id), artifactCount: manifest.artifacts.length, excludedCount: manifest.excluded.length,
  });

  const init = await runDsh(['--profile', 'clean', '--from-default-profile', 'web', '--dump-config']);
  check('cleanProfileInitialized', init.status === 0, { exitStatus: init.status });
  const added = await runDsh(['plugin', '--profile', 'clean', 'add', repoRoot]);
  check('rootBundleInstalled', added.status === 0, { exitStatus: added.status, package: 'dsh-copilot' });
  const probeAdded = await runDsh(['plugin', '--profile', 'clean', 'add', join(here, 'support', 't19-probe-plugin')]);
  check('validationProbePluginInstalled', probeAdded.status === 0, { exitStatus: probeAdded.status, kind: 'validation-only' });
  const profileDir = join(home, 'profiles', 'clean');
  const profilePatchPath = join(profileDir, 'cordis.patch.yml');
  const originalPatch = existsSync(profilePatchPath) ? readFileSync(profilePatchPath, 'utf8') : '';
  const comments = originalPatch.split(/\r?\n/u).filter((line) => line.startsWith('#')).join('\n');
  writeFileSync(profilePatchPath, comments + '\n' + '- insert:\n    - id: t19-media-probe\n      name: t19-media-probe\n      config: {}\n');

  host = await startHost(join(home, 'accept-host.log'));
  client = makeClient(host.entryUrl);
  await client.authenticate();
  check('realHostBooted', true);

  const statusRpc = await client.rpc('copilotMedia/status');
  const status = statusRpc.ok === true ? statusRpc.value : undefined;
  const hw = status?.hardware;
  check('nativeSettingsRemoteReturnsLiveHardwareAndPinnedTiers', statusRpc.ok === true && status?.contractVersion === 1 && hw?.gpuStatus === 'available' && hw?.gpus?.length > 0 && hw.gpus[0].freeVramBytes >= 0 && hw.ram.totalBytes > 0 && hw.ram.freeBytes > 0 && hw.disk.freeBytes > 0 && status?.tiers?.length === 3 && status?.artifacts?.length >= 7 && status?.capabilities?.modelDownload === true && status?.capabilities?.runtimeManagement === true && status?.capabilities?.smokeTest === true, {
    contractVersion: status?.contractVersion, schemaVersion: status?.schemaVersion, ready: status?.ready, degraded: status?.degraded,
    hardware: hw === undefined ? null : { probedAt: hw.probedAt, platform: hw.platform, arch: hw.arch, ram: hw.ram, disk: hw.disk, gpuName: hw.gpus?.[0]?.name, gpuTotalVramBytes: hw.gpus?.[0]?.totalVramBytes, gpuFreeVramBytes: hw.gpus?.[0]?.freeVramBytes, driverVersion: hw.gpus?.[0]?.driverVersion, gpuBackend: hw.gpuBackend, gpuStatus: hw.gpuStatus },
    tiers: (status?.tiers ?? []).map((tier) => ({ id: tier.id, state: tier.state, fit: tier.fit, recommended: tier.recommended, downloadBytes: tier.downloadBytes, diskEstimateBytes: tier.diskEstimateBytes, vramEstimateBytes: tier.vramEstimateBytes, vramBasis: tier.vramBasis, licenseSummary: tier.licenseSummary, rationalePresent: typeof tier.rationale === 'string' && tier.rationale.length > 20 })),
    capabilities: status?.capabilities, manifest: status?.manifest, policy: status?.policy,
    noDownloadedArtifactsInitially: (status?.artifacts ?? []).every((artifact) => artifact.state === 'not_installed') && !existsSync(join(dataDir, 'artifacts')),
  });
  const bootHtml = await client.html();
  check('nativeSettingsClientModuleInBootHtml', bootHtml.includes('dsh-copilot-media') && bootHtml.includes('__DSH_BOOT__'), { htmlBytes: bootHtml.length });

  // Host confirmation and parameter validation: none of these may start a network transfer.
  const unconfirmed = await client.rpc('copilotMedia/downloadArtifact', { artifactId: SMALL_ID, confirmed: false });
  const badUrl = await client.rpc('copilotMedia/downloadArtifact', { artifactId: 'https://example.invalid/model.bin', confirmed: true });
  const unknownId = await client.rpc('copilotMedia/downloadArtifact', { artifactId: 'not-in-manifest', confirmed: true });
  const extraParam = await client.rpc('copilotMedia/downloadArtifact', { artifactId: SMALL_ID, confirmed: true, url: 'https://example.invalid/model.bin' });
  const afterRejected = await client.rpc('copilotMedia/status');
  const rejectedStatus = afterRejected.ok === true ? afterRejected.value : undefined;
  check('hostRejectsUnconfirmedArbitraryAndExtraParametersBeforeNetwork', unconfirmed.ok === false && responseCode(unconfirmed) === 'MEDIA_CONFIRMATION_REQUIRED' && badUrl.ok === false && responseCode(badUrl) === 'MEDIA_INVALID_INPUT' && unknownId.ok === false && responseCode(unknownId) === 'MEDIA_INVALID_INPUT' && extraParam.ok === false && typeof responseCode(extraParam) === 'string' && responseCode(extraParam).includes('arguments-invalid') && rejectedStatus?.downloads?.every((entry) => entry.state === 'not_installed') === true && !existsSync(join(dataDir, 'artifacts')) && rejectedStatus?.hardware?.gpus?.[0]?.freeVramBytes >= 0 && rejectedStatus?.tiers?.some((tier) => tier.id === 'balanced'), {
    errors: { unconfirmed: responseCode(unconfirmed), arbitraryUrl: responseCode(badUrl), unknownId: responseCode(unknownId), extraParameter: responseCode(extraParam) }, artifactsDirectoryExistsAfterRejections: existsSync(join(dataDir, 'artifacts')),
  });

  // Start the largest artifact for the purpose of cancelling in-flight; never let it finish.
  const cancelStart = await client.rpc('copilotMedia/downloadArtifact', { artifactId: CANCEL_ID, confirmed: true });
  const cancelProgress = await waitFor(async () => {
    const response = await client.rpc('copilotMedia/status');
    const current = response.ok === true ? response.value : undefined;
    const entry = current?.downloads?.find((item) => item.artifactId === CANCEL_ID);
    return entry && (entry.receivedBytes > 0 || entry.state === 'failed' || entry.state === 'installed' || entry.state === 'cancelled') ? { entry, status: current } : undefined;
  }, 30_000, 120);
  let cancelObserved = cancelProgress?.entry?.state === 'downloading' && cancelProgress.entry.receivedBytes > 0 && cancelProgress.entry.receivedBytes < cancelArtifact.sizeBytes;
  let cancelErrorCode = null;
  let cancelledEntry;
  if (cancelObserved) {
    const cancelResponse = await client.rpc('copilotMedia/cancelDownload', { artifactId: CANCEL_ID });
    cancelErrorCode = cancelResponse.ok === true ? null : responseCode(cancelResponse);
    const cancelledStatus = await waitFor(async () => {
      const response = await client.rpc('copilotMedia/status');
      const current = response.ok === true ? response.value : undefined;
      const entry = current?.downloads?.find((item) => item.artifactId === CANCEL_ID);
      return entry && entry.state === 'cancelled' ? { entry, status: current } : undefined;
    }, 15_000, 120);
    cancelledEntry = cancelledStatus?.entry;
  }
  check('realInFlightDownloadObservedProgressAndCancelCleanedPartial', cancelStart.ok === true && cancelObserved && cancelErrorCode === null && cancelledEntry?.state === 'cancelled' && cancelledEntry?.errorCode === 'MEDIA_CANCELLED' && !existsSync(join(dataDir, 'downloads', CANCEL_ID + '.part')) && !existsSync(join(dataDir, 'artifacts', 'runtime', CANCEL_ID)), {
    observedState: cancelProgress?.entry?.state, observedReceivedBytes: cancelProgress?.entry?.receivedBytes, pinnedTotalBytes: cancelProgress?.entry?.totalBytes, observedProgress: cancelProgress?.entry?.progress, finalState: cancelledEntry?.state, finalErrorCode: cancelledEntry?.errorCode, partialFileExists: existsSync(join(dataDir, 'downloads', CANCEL_ID + '.part')), artifactDirectoryExists: existsSync(join(dataDir, 'artifacts', 'runtime', CANCEL_ID)),
  });
  if (!cancelObserved) {
    // Never leave a large download running if cancellation could not be exercised.
    await client.rpc('copilotMedia/cancelDownload', { artifactId: CANCEL_ID });
    if (existsSync(join(dataDir, 'artifacts', 'runtime', CANCEL_ID))) await client.rpc('copilotMedia/removeArtifact', { artifactId: CANCEL_ID });
  }

  // Real successful download of the smallest pinned artifact (6 MB optional segmentation ONNX).
  const downloadStart = await client.rpc('copilotMedia/downloadArtifact', { artifactId: SMALL_ID, confirmed: true });
  const downloadStartTime = Date.now();
  const progressSamples = [];
  let lastRecordedState = '';
  let lastRecordedBytes = -1;
  const installed = await waitFor(async () => {
    const response = await client.rpc('copilotMedia/status');
    const current = response.ok === true ? response.value : undefined;
    const entry = current?.downloads?.find((item) => item.artifactId === SMALL_ID);
    if (entry && (entry.state !== lastRecordedState || entry.receivedBytes !== lastRecordedBytes)) {
      if (progressSamples.length < 80) progressSamples.push({ state: entry.state, receivedBytes: entry.receivedBytes, totalBytes: entry.totalBytes, progress: entry.progress });
      lastRecordedState = entry.state; lastRecordedBytes = entry.receivedBytes;
    }
    return entry && (entry.state === 'installed' || entry.state === 'failed' || entry.state === 'cancelled') ? { entry, status: current } : undefined;
  }, 120_000, 120);
  const installedEntry = installed?.entry;
  const installedFile = join(dataDir, 'artifacts', 'component', SMALL_ID, 'segmentation-3.0.onnx');
  const actualSha = existsSync(installedFile) ? fileSha256(installedFile) : null;
  check('realDownloadCompletedAndVerifiedPinnedSha256InPluginDirectory', downloadStart.ok === true && installedEntry?.state === 'installed' && actualSha === SMALL_SHA && existsSync(installedFile) && statSync(installedFile).size === SMALL_BYTES && !existsSync(join(dataDir, 'downloads', SMALL_ID + '.part')) && installed?.status?.models?.installedComponents?.includes(SMALL_ID) === true, {
    artifactId: SMALL_ID, state: installedEntry?.state, durationMs: Date.now() - downloadStartTime, observedProgressSamples: progressSamples.slice(0, 30), sampleCount: progressSamples.length, actualSha256: actualSha, expectedSha256: SMALL_SHA, actualBytes: existsSync(installedFile) ? statSync(installedFile).size : null, expectedBytes: SMALL_BYTES, installedComponents: installed?.status?.models?.installedComponents, underPluginData: true,
  });

  // Host-validated tier/runtime selection is local preference only; no silent download.
  const beforeSelection = await client.rpc('copilotMedia/status');
  const beforeSelectionValue = beforeSelection.ok === true ? beforeSelection.value : undefined;
  const tierResponse = await client.rpc('copilotMedia/selectTier', { tierId: 'balanced' });
  const runtimeResponse = await client.rpc('copilotMedia/selectRuntime', { runtimeId: 'whisper-cpp-cpu-unverified' });
  const afterSelection = await client.rpc('copilotMedia/status');
  const afterSelectionValue = afterSelection.ok === true ? afterSelection.value : undefined;
  const selectedBalanced = afterSelectionValue?.models?.selectedTier === 'balanced' && afterSelectionValue?.runtimes?.find((entry) => entry.id === 'whisper-cpp-cpu-unverified')?.selected === true && afterSelectionValue?.artifacts?.filter((artifact) => artifact.state === 'installed').length === 1;
  check('tierAndRuntimeSwitchAreHostValidatedAndDoNotSilentlyDownload', tierResponse.ok === true && runtimeResponse.ok === true && selectedBalanced, {
    selectedTier: afterSelectionValue?.models?.selectedTier, selectedRuntimeId: afterSelectionValue?.models?.selectedRuntimeId, installedArtifactCount: afterSelectionValue?.artifacts?.filter((artifact) => artifact.state === 'installed').length, beforeInstalledCount: beforeSelectionValue?.artifacts?.filter((artifact) => artifact.state === 'installed').length, balancedTierState: afterSelectionValue?.tiers?.find((tier) => tier.id === 'balanced')?.state, runtimeOptionVerified: afterSelectionValue?.runtimes?.find((entry) => entry.id === 'whisper-cpp-cpu-unverified')?.verified,
  });
  const badTier = await client.rpc('copilotMedia/selectTier', { tierId: 'free-form-tier' });
  const badRuntime = await client.rpc('copilotMedia/selectRuntime', { runtimeId: '../whisper' });
  check('hostRejectsUnknownTierOrRuntimeIds', badTier.ok === false && responseCode(badTier) === 'MEDIA_INVALID_INPUT' && badRuntime.ok === false && responseCode(badRuntime) === 'MEDIA_INVALID_INPUT', { tierError: responseCode(badTier), runtimeError: responseCode(badRuntime) });
  const smokeBlocked = await client.rpc('copilotMedia/runSmokeTest');
  check('smokeOnUninstalledBalancedTierIsClearlyNotInstalledNoProcess', smokeBlocked.ok === false && responseCode(smokeBlocked) === 'MEDIA_NOT_INSTALLED', { errorCode: responseCode(smokeBlocked) });
  const lightSelect = await client.rpc('copilotMedia/selectTier', { tierId: 'light' });
  const lightSmoke = await client.rpc('copilotMedia/runSmokeTest');
  check('builtInLightSmokeTestRealRemotePasses', lightSelect.ok === true && lightSmoke.ok === true && lightSmoke.value?.runtime?.lastSmoke?.status === 'passed' && lightSmoke.value?.runtime?.lastSmoke?.outputSummary === 'builtin-structure-tier' && lightSmoke.value?.runtime?.state === 'idle', { lastSmoke: lightSmoke.value?.runtime?.lastSmoke, runtimeState: lightSmoke.value?.runtime?.state });

  // Clean the real plugin-owned artifact and verify no user media/memory was touched.
  let memoryBefore; try { memoryBefore = await client.rpc('copilotMemory/status'); } catch { memoryBefore = undefined; }
  const beforeCleanupSha = fileSha256(fixturePath);
  const removed = await client.rpc('copilotMedia/removeArtifact', { artifactId: SMALL_ID });
  const afterCleanup = removed.ok === true ? removed.value : undefined;
  let memoryAfter; try { memoryAfter = await client.rpc('copilotMemory/status'); } catch { memoryAfter = undefined; }
  check('realCleanupRemovesOnlyPluginOwnedArtifactAndPreservesMediaMemorySentinels', removed.ok === true && afterCleanup?.artifacts?.find((artifact) => artifact.id === SMALL_ID)?.state === 'not_installed' && !existsSync(join(dataDir, 'artifacts', 'component', SMALL_ID)) && !existsSync(installedFile) && existsSync(fixturePath) && fileSha256(fixturePath) === beforeCleanupSha && existsSync(memorySentinel) && readFileSync(memorySentinel, 'utf8').startsWith('memory sentinel') && existsSync(join(dataDir, 'media.sqlite')) && JSON.stringify(memoryBefore?.ok === true ? memoryBefore.value?.counts : null) === JSON.stringify(memoryAfter?.ok === true ? memoryAfter.value?.counts : null), {
    artifactStateAfterCleanup: afterCleanup?.artifacts?.find((artifact) => artifact.id === SMALL_ID)?.state, artifactDirectoryExists: existsSync(join(dataDir, 'artifacts', 'component', SMALL_ID)), originalMediaExists: existsSync(fixturePath), originalMediaUnchanged: existsSync(fixturePath) && fileSha256(fixturePath) === beforeCleanupSha, memorySentinelExists: existsSync(memorySentinel), mediaDatabaseStillExists: existsSync(join(dataDir, 'media.sqlite')), memoryCountsBefore: memoryBefore?.ok === true ? memoryBefore.value?.counts : null, memoryCountsAfter: memoryAfter?.ok === true ? memoryAfter.value?.counts : null,
  });
  await assertNoLargeArtifact(dataDir, CANCEL_ID, SMALL_ID);

  // Real graceful plugin/service disposal during an in-flight download: abort, clean partial, settle.
  const disposeStart = await client.rpc('copilotMedia/downloadArtifact', { artifactId: 'diarization-embedding-3dspeaker', confirmed: true });
  const disposeProgress = await waitFor(async () => {
    const response = await client.rpc('copilotMedia/status');
    const current = response.ok === true ? response.value : undefined;
    const entry = current?.downloads?.find((item) => item.artifactId === 'diarization-embedding-3dspeaker');
    return entry && entry.receivedBytes > 0 && entry.state === 'downloading' ? entry : undefined;
  }, 30_000, 120);
  let disposeProbe;
  if (disposeProgress) disposeProbe = await client.probe('op=closeMediaService');
  await delay(150);
  const disposePartial = join(dataDir, 'downloads', 'diarization-embedding-3dspeaker.part');
  check('realServiceDisposeCancelsInFlightDownloadAndRemovesPartial', disposeStart.ok === true && disposeProgress !== undefined && disposeProbe?.ok === true && disposeProbe?.closed === true && !existsSync(disposePartial) && !existsSync(join(dataDir, 'artifacts', 'component', 'diarization-embedding-3dspeaker')), {
    observedState: disposeProgress?.state, observedReceivedBytes: disposeProgress?.receivedBytes, pinnedTotalBytes: disposeProgress?.totalBytes, disposeProbeClosed: disposeProbe?.closed === true, partialFileExists: existsSync(disposePartial), artifactDirectoryExists: existsSync(join(dataDir, 'artifacts', 'component', 'diarization-embedding-3dspeaker')),
  });

  await host.stop(); host = undefined;
  check('hostStoppedCleanly', activeHosts.size === 0, {});
  evidence.status = evidence.failures.length === 0 ? 'passed' : 'failed';
} catch (error) {
  evidence.status = 'failed';
  evidence.error = sanitizeError(error);
  evidence.failures.push('acceptance-error');
  console.error(error?.message ?? error);
} finally {
  for (const active of [...activeHosts]) { try { await active.stop(); } catch { /* best effort */ } }
  evidence.finishedAt = new Date().toISOString();
  evidence.passed = evidence.failures.length === 0 && evidence.status === 'passed';
  const serialized = JSON.stringify(evidence);
  const forbidden = [home, fixturePath, client?.secretValues?.[0] ?? '', client?.secretValues?.[1] ?? ''].filter((value) => typeof value === 'string' && value.length >= 6);
  evidence.privacy = { contentFree: forbidden.every((value) => !serialized.includes(value)), forbiddenValueCount: forbidden.length };
  mkdirSync(dirname(reportPath), { recursive: true });
  writeFileSync(reportPath, JSON.stringify(evidence, null, 2) + '\n');
  console.log('real DSH acceptance: ' + (evidence.passed ? 'PASSED' : 'FAILED') + ' checks=' + Object.keys(evidence.checks).length + ' failures=' + evidence.failures.join(','));
  console.log('evidence: ' + reportPath);
  process.exitCode = evidence.passed ? 0 : 1;
}

async function assertNoLargeArtifact(dataDir, cancelId, smallId) {
  // Record only the absence of the intentionally cancelled/cleaned artifacts (no filesystem paths in evidence).
  const largeExists = existsSync(join(dataDir, 'artifacts', 'runtime', cancelId));
  const smallExists = existsSync(join(dataDir, 'artifacts', 'component', smallId));
  if (largeExists || smallExists) { evidence.cleanupLeftovers = { largeExists, smallExists }; throw new Error('cleanup left a downloaded artifact'); }
}
