#!/usr/bin/env node
/**
 * Real DSH clean-profile acceptance for issue #20 (local Whisper speech transcription + media_read).
 * Manual/opt-in, not part of the offline node:test suite. It boots the installed DSH host on an isolated
 * clean profile and calls the real five tools through ctx.tools.execute with a live Agent. The default
 * production speech analyzer is wired from the phase 0A whisper.cpp CUDA sidecar artifacts; the adapter
 * acquires the shared GPU lock directory for every real inference window.
 *
 * Usage: node packages/media/eval/ticket-20-asr-read.mjs [--home <isolated dir>] [--report <json path>]
 */
import { spawn, execFileSync } from 'node:child_process';
import { closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../../..');
const args = process.argv.slice(2);
function argValue(flag, fallback) {
  const index = args.indexOf(flag);
  return index >= 0 && args[index + 1] !== undefined ? args[index + 1] : fallback;
}
const home = resolve(argValue('--home', join(homedir(), '.dsh', 'media-acceptance', 'ticket-20-asr-read')));
const reportPath = resolve(argValue('--report', join(repoRoot, 'docs', 'implementation', 'media', 'ticket-20-asr-read-evidence.json')));
if (!/[\\/]media-acceptance[\\/]ticket-20-asr-read$/u.test(home)) throw new Error('refusing to use an isolated home outside ~/.dsh/media-acceptance/ticket-20-asr-read');

const installRoot = process.env.DSH_INSTALL_ROOT || 'D:\\DeepSeek Harness';
const dshExe = join(installRoot, 'DeepSeek Harness.exe');
const dshCli = join(installRoot, 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js');
if (!existsSync(dshExe)) throw new Error('DSH installation not found; set DSH_INSTALL_ROOT');

const whisperCli = process.env.DSH_MEDIA_ACCEPTANCE_WHISPER_CLI || 'C:\\Users\\ellio\\.dsh\\media-spike\\phase0a\\tools\\whisper-cpp-1.9.2-cuda12.4\\Release\\whisper-cli.exe';
const whisperModel = process.env.DSH_MEDIA_ACCEPTANCE_WHISPER_MODEL || 'C:\\Users\\ellio\\.dsh\\media-spike\\phase0a\\models\\ggml-large-v3-turbo-q5_0.bin';
const gpuLockDir = process.env.DSH_MEDIA_ACCEPTANCE_GPU_LOCK_DIR || 'C:\\Users\\ellio\\.dsh\\media-spike\\gpu.lock';
if (!existsSync(whisperCli) || !existsSync(whisperModel)) throw new Error('phase 0A whisper.cpp CUDA sidecar or Q5_0 model artifact is missing; this acceptance requires the real selected Whisper route');
const fixtureSource = join(repoRoot, 'docs', 'implementation', 'media', 'fixtures', 'phase0a-fixed-speech-16k-mono.wav');
if (!existsSync(fixtureSource)) throw new Error('committed phase 0A speech fixture is missing');

const evidence = {
  schemaVersion: 1,
  ticket: 20,
  spec: 16,
  kind: 'dsh-copilot-media-asr-read-acceptance',
  status: 'running',
  startedAt: new Date().toISOString(),
  environment: {
    platform: process.platform, arch: process.arch, shellNode: process.version, profile: 'clean', isolatedHome: true, generatedBy: 'packages/media/eval/ticket-20-asr-read.mjs',
    route: 'whisper.cpp v1.9.2 CUDA 12.4 sidecar + Whisper large-v3-turbo ggml Q5_0 (phase 0A selected route)',
    speechArtifactsPresent: true, modelInference: 'real-local-gpu', networkAudioApis: 'none',
  },
  checks: {},
  failures: [],
  privacy: { contentFree: true },
};
function check(name, condition, detail = {}) {
  evidence.checks[name] = { passed: condition === true, ...detail };
  if (condition !== true) evidence.failures.push(name);
  console.log((condition === true ? 'PASS ' : 'FAIL ') + name);
  return condition === true;
}

function runDsh(dshArgs, timeoutMs = 180_000) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(dshExe, ['--expose-internals', dshCli, ...dshArgs], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', DSH_HOME: home },
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => { try { child.kill(); } catch { /* ignore */ } }, timeoutMs);
    child.stdout.on('data', (chunk) => { if (stdout.length < 2_000_000) stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk) => { if (stderr.length < 2_000_000) stderr += chunk.toString('utf8'); });
    child.on('error', (error) => { clearTimeout(timer); reject(error); });
    child.on('close', (code) => { clearTimeout(timer); resolvePromise({ status: code, stdout, stderr }); });
  });
}

const activeHosts = new Set();
async function startHost(logPath, extraEnv = {}) {
  const fd = openSync(logPath, 'w');
  const child = spawn(dshExe, ['--expose-internals', dshCli, '--profile', 'clean', '--no-open', '--host', '127.0.0.1', '--port', '0'], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', DSH_HOME: home, ...extraEnv },
    windowsHide: true,
    stdio: ['ignore', fd, fd],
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
    await new Promise((r) => setTimeout(r, 250));
  }
  const match = /dsh web: (\S+)/u.exec(log);
  if (!match) { await host.stop(); throw new Error('DSH host did not print an entry URL; log: ' + log.slice(0, 600)); }
  return { ...host, entryUrl: match[1] };
}

function makeClient(entryUrl) {
  const url = new URL(entryUrl);
  let cookie = '';
  async function authenticate() {
    const response = await fetch(url.origin + '/?token=' + encodeURIComponent(url.searchParams.get('token') ?? ''), { redirect: 'manual' });
    cookie = (response.headers.get('set-cookie') || '').split(';')[0];
    if (!cookie) throw new Error('no auth cookie from DSH host');
  }
  async function rpc(endpoint, rpcArgs = {}) {
    const response = await fetch(url.origin + '/api/' + endpoint, {
      method: 'POST', headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ type: 'client-request', rpcId: randomUUID(), method: endpoint, payload: { args: rpcArgs } }),
    });
    const text = await response.text();
    try {
      const json = JSON.parse(text);
      return json.result ?? { ok: false, httpStatus: response.status, error: { code: 'missing-rpc-result' } };
    } catch {
      return { ok: false, httpStatus: response.status, error: { code: 'http-non-json', message: text.slice(0, 120) } };
    }
  }
  async function probe(query) {
    const response = await fetch(url.origin + '/api/t19-probe?' + query, { headers: { cookie } });
    const text = await response.text();
    try { return JSON.parse(text); } catch { return { ok: false, httpStatus: response.status, raw: text.slice(0, 200) }; }
  }
  async function html() {
    const response = await fetch(url.origin + '/', { headers: { cookie } });
    return await response.text();
  }
  return { authenticate, rpc, probe, html, origin: url.origin, token: url.searchParams.get('token') };
}

function contentText(content) {
  if (!Array.isArray(content)) return '';
  return content.map((block) => (block && typeof block.text === 'string' ? block.text : '')).join('\n');
}
function gpuUsedMiB() {
  try {
    const out = execFileSync('nvidia-smi', ['--query-gpu=memory.used', '--format=csv,noheader,nounits'], { encoding: 'utf8', timeout: 5000, windowsHide: true });
    return Number(out.trim().split(/\r?\n/u)[0]);
  } catch { return null; }
}
function whisperProcessCount() {
  try {
    const out = execFileSync('tasklist.exe', ['/FI', 'IMAGENAME eq whisper-cli.exe', '/FO', 'CSV', '/NH'], { encoding: 'utf8', timeout: 5000, windowsHide: true });
    return out.split(/\r?\n/u).filter((line) => line.toLowerCase().includes('whisper-cli.exe')).length;
  } catch { return null; }
}
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(operation, timeoutMs = 20_000, intervalMs = 250) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try { last = await operation(); if (last) return last; } catch { /* retry */ }
    await delay(intervalMs);
  }
  return last;
}

let host;
let client;
let fixturePath = '';
let gpuUsedBefore = null;
const baseWhisperProcesses = whisperProcessCount();
try {
  if (existsSync(home)) rmSync(home, { recursive: true, force: true });
  mkdirSync(home, { recursive: true });
  const fixtureDir = join(home, 'fixture');
  mkdirSync(fixtureDir, { recursive: true });
  fixturePath = join(fixtureDir, 't20-speech-fixture.wav');
  copyFileSync(fixtureSource, fixturePath);
  const fixtureBytes = readFileSync(fixturePath);
  const fixtureHash = createHash('sha256').update(fixtureBytes).digest('hex');
  evidence.fixture = { bytes: statSync(fixturePath).size, sha256: fixtureHash, durationMs: 29860, kind: 'phase0a-fixed-speech-16k-mono.wav copy (synthetic bilingual TTS sample)' };

  gpuUsedBefore = gpuUsedMiB();
  check('sharedGpuLockAvailableBeforeRun', existsSync(gpuLockDir) === false, { lockPresent: false });

  // 1. Fresh isolated clean profile + root bundle + validation-only probe plugin.
  const init = await runDsh(['--profile', 'clean', '--from-default-profile', 'web', '--dump-config']);
  check('cleanProfileInitialized', init.status === 0, { exitStatus: init.status });
  const added = await runDsh(['plugin', '--profile', 'clean', 'add', repoRoot]);
  check('rootBundleInstalled', added.status === 0, { exitStatus: added.status, package: 'dsh-copilot' });
  const probePluginDir = join(here, 'support', 't19-probe-plugin');
  const probeAdded = await runDsh(['plugin', '--profile', 'clean', 'add', probePluginDir]);
  check('validationProbePluginInstalled', probeAdded.status === 0, { exitStatus: probeAdded.status, kind: 'validation-only' });

  const profileDir = join(home, 'profiles', 'clean');
  const profilePatchPath = join(profileDir, 'cordis.patch.yml');
  const originalPatch = existsSync(profilePatchPath) ? readFileSync(profilePatchPath, 'utf8') : '';
  const comments = originalPatch.split(/\r?\n/u).filter((line) => line.startsWith('#')).join('\n');
  writeFileSync(profilePatchPath, comments + '\n' + '- insert:\n    - id: t19-media-probe\n      name: t19-media-probe\n      config: {}\n');
  const dump = await runDsh(['--profile', 'clean', '--dump-config']);
  const dumpText = dump.stdout;
  check('composedProfileHasIndependentMediaRow', dump.status === 0 && /- id: dsh-copilot-media\r?\n\s+name: dsh-copilot-media\r?\n/u.test(dumpText), {});

  // 2. Boot the real host with the production analyzer selected from phase 0A artifacts.
  host = await startHost(join(home, 'accept-host.log'), {
    DSH_MEDIA_WHISPER_CLI: whisperCli,
    DSH_MEDIA_WHISPER_MODEL: whisperModel,
    DSH_MEDIA_WHISPER_MODEL_ID: 'whisper-large-v3-turbo-q5_0',
    DSH_MEDIA_GPU_LOCK_DIR: gpuLockDir,
  });
  client = makeClient(host.entryUrl);
  await client.authenticate();
  check('realHostBooted', true);

  const tools = await client.probe('op=tools');
  const expectedTools = ['media_inspect', 'media_open', 'media_overview', 'media_read', 'media_search'];
  const toolNames = (tools.mediaTools ?? []).map((tool) => tool.name).sort();
  check('exactlyFiveMediaToolsRegistered', tools.ok === true && tools.mediaToolCount === 5 && JSON.stringify(toolNames) === JSON.stringify(expectedTools), {
    mediaToolCount: tools.mediaToolCount, toolNames, hostModes: Object.fromEntries((tools.mediaTools ?? []).map((t) => [t.name, t.host])), concurrency: Object.fromEntries((tools.mediaTools ?? []).map((t) => [t.name, t.concurrency])),
  });
  check('toolConcurrencyDeclarationIsHonest', (tools.mediaTools ?? []).every((tool) => tool.host === 'independent' && tool.concurrency === (tool.name === 'media_search' || tool.name === 'media_inspect')), {});

  const serviceProbe = await client.probe('op=service');
  check('mediaServiceReadyWithSpeechFeatures', serviceProbe.ok === true && serviceProbe.present === true && serviceProbe.status?.ready === true && serviceProbe.status?.schemaVersion === 2 && serviceProbe.status?.features?.toolsRegistered === true && serviceProbe.status?.features?.read === true && serviceProbe.status?.features?.speech === true, {
    ready: serviceProbe.status?.ready, schemaVersion: serviceProbe.status?.schemaVersion, features: serviceProbe.status?.features, counts: serviceProbe.status?.counts,
  });
  const statusRpc = await client.rpc('copilotMedia/status');
  const statusValue = statusRpc.ok === true ? statusRpc.value : undefined;
  check('runtimeStatusShowsSelectedWhisperRouteAndHonestFallbacks', statusValue?.speech?.configured === true && statusValue?.speech?.analyzerId === 'whisper-cpp-cuda-sidecar' && statusValue?.speech?.model === 'whisper-large-v3-turbo-q5_0' && statusValue?.speech?.routes?.some((route) => route.status === 'selected') === true && statusValue?.speech?.routes?.some((route) => route.status === 'not_shipped' && /fugood/i.test(route.route)) === true && statusValue?.capabilities?.speechRecognition === true, {
    speech: statusValue?.speech === undefined ? null : { configured: statusValue.speech.configured, analyzerId: statusValue.speech.analyzerId, analyzerVersion: statusValue.speech.analyzerVersion, model: statusValue.speech.model, route: statusValue.speech.route, selectedRoutes: statusValue.speech.routes?.filter((route) => route.status === 'selected').map((route) => route.route), notShippedRoutes: statusValue.speech.routes?.filter((route) => route.status === 'not_shipped').map((route) => route.route) },
    capabilities: statusValue?.capabilities,
  });
  const bootHtml = await client.html();
  check('settingsClientModuleInBootHtml', bootHtml.includes('dsh-copilot-media'), { htmlBytes: bootHtml.length });

  // 3. Live Agent session with the user explicitly naming the fixture path.
  const created = await client.rpc('session/create', { request: { cwd: fixtureDir, agentPreset: 'standard' } });
  const sessionId = created.value?.sessionId;
  check('liveSessionCreated', created.ok === true && typeof sessionId === 'string' && sessionId.length > 0, {});
  if (typeof sessionId === 'string' && sessionId.length > 0) {
    const promptText = 'Please use media_open for "' + fixturePath + '" and then inspect and read it with the media tools, including transcripts of spoken sections.';
    const prompt = await client.rpc('session/prompt', { request: { requestId: randomUUID(), sessionId, mode: 'queue', content: [{ type: 'text', text: promptText }] } });
    check('sessionPromptAccepted', prompt.ok === true, { accepted: prompt.value?.accepted === true });
    const ready = await waitFor(async () => {
      const agent = await client.probe('op=agent&sessionId=' + encodeURIComponent(sessionId));
      const events = await client.probe('op=userEvents&sessionId=' + encodeURIComponent(sessionId));
      const userMessage = (events.events ?? []).find((event) => event.type === 'user/message' && event.data?.source?.kind === 'user');
      return agent.live === true && userMessage !== undefined ? { agent, userMessage } : undefined;
    }, 30_000);
    check('liveAgentWithCurrentUserMessage', ready !== undefined, { live: ready !== undefined });

    const callTool = async (name, toolArgs) => {
      const result = await client.probe('op=tool&sessionId=' + encodeURIComponent(sessionId) + '&name=' + encodeURIComponent(name) + '&args=' + encodeURIComponent(JSON.stringify(toolArgs)));
      const inner = result.batch?.results?.[0]?.result;
      return { ok: result.ok === true && inner !== undefined, isError: inner?.isError === true, value: inner?.value, text: contentText(inner?.content) };
    };
    const counts = async () => { const probe = await client.probe('op=service'); return probe.status?.counts; };

    const opened = await callTool('media_open', { path: fixturePath });
    const openValue = opened.value;
    const openOk = opened.ok === true && opened.isError === false && openValue?.ok === true && openValue.status === 'opened' && openValue.durationMs >= 29850 && openValue.durationMs <= 29900 && openValue.streams?.length === 1 && openValue.streams[0].kind === 'audio' && openValue.indexing?.heavyAnalysis === false;
    check('mediaOpenRealWhisperFixture', openOk, {
      durationMs: openValue?.durationMs, streamKinds: (openValue?.streams ?? []).map((s) => s.kind), sampleRate: openValue?.streams?.[0]?.sampleRate, timeBase: openValue?.streams?.[0]?.timeBase?.raw, originMs: openValue?.streams?.[0]?.originMs,
      indexing: openValue?.indexing, analysisRuns: (openValue?.analysis?.runs ?? []).map((run) => ({ id: run.analyzerId, status: run.status, evidenceCount: run.evidenceCount })), coverage: (openValue?.coverage?.streams ?? []).map((s) => ({ status: s.status, coveredMs: s.coveredMs })),
    });
    check('mediaOpenDoesNotTranscribeAndLeaksNoPath', openOk && JSON.stringify(openValue).includes(fixturePath) === false && JSON.stringify(openValue).includes('transcript') === false, { hasPath: JSON.stringify(openValue ?? {}).includes(fixturePath) });
    const countsAfterOpen = await counts();
    const openedTasksZero = countsAfterOpen?.tasks === 0 && countsAfterOpen?.requests === 0;
    check('mediaOpenLeavesNoSpeechJobOrRequest', openedTasksZero, { counts: countsAfterOpen });
    let mediaId;
    if (openOk && typeof openValue?.mediaId === 'string') mediaId = openValue.mediaId;

    let narrowEvidenceIds = [];
    let durationMs = openValue?.durationMs ?? 0;
    if (mediaId !== undefined) {
      // 4. Whole-media overview refuses expensive auto-indexing and returns estimate + confirmation instructions.
      const overviewNoConfirm = await callTool('media_overview', { mediaId, limit: 20 });
      const ov0 = overviewNoConfirm.value;
      check('overviewWholeMediaRequiresExplicitConfirmation', overviewNoConfirm.ok === true && ov0?.ok === true && ov0.speechAnalysis?.status === 'confirmation_required' && ov0.speechAnalysis?.estimate?.requiresConfirmation === true && ov0.speechAnalysis?.estimate?.confirmationReason === 'full_media_index' && ov0.speechAnalysis?.estimate?.durationMs === durationMs && ov0.speechAnalysis?.jobs?.length === 0 && ov0.speechCoverage?.streams?.[0]?.coveredMs === 0 && ov0.semantic?.status === 'not_analyzed' && ov0.semantic?.speech?.length === 0, {
        speechAnalysisStatus: ov0?.speechAnalysis?.status, estimate: ov0?.speechAnalysis?.estimate, speechCoverage: ov0?.speechCoverage?.streams?.map((s) => ({ status: s.status, coveredMs: s.coveredMs })), semanticStatus: ov0?.semantic?.status, semanticSpeechCount: ov0?.semantic?.speech?.length, renderMentionsConfirm: /confirm/i.test(overviewNoConfirm.text),
      });
      check('unconfirmedOverviewLeavesNoSpeechJob', (await counts())?.tasks === 0, { counts: await counts() });

      // 5. Narrow media_read window automatically runs bounded local Whisper only for that window.
      const narrow = await callTool('media_read', { mediaId, startMs: 0, endMs: 5000, modalities: ['speech'] });
      const nr = narrow.value;
      narrowEvidenceIds = (nr?.items ?? []).map((item) => item.evidenceId);
      const allTranscripts = (nr?.items ?? []).length > 0 && nr.items.every((item) => item.modality === 'speech' && item.kind === 'transcript' && item.textType === 'verbatim_transcript' && item.basis === 'observed' && typeof item.text === 'string' && item.text.length > 0 && item.interval?.startMs >= 0 && item.interval?.endMs <= 5000 && item.interval?.endMs > item.interval?.startMs && item.provenance?.id === 'whisper-cpp-cuda-sidecar' && item.provenance?.version === '1' && item.provenance?.model === 'whisper-large-v3-turbo-q5_0' && /^run_/.test(item.provenance?.runId ?? '') && /^[0-9a-f]{64}$/.test(item.provenance?.paramsHash ?? '') && typeof item.confidence === 'number' && item.basis === 'observed');
      const times = (nr?.items ?? []).map((item) => item.interval.startMs);
      const sorted = times.every((value, i) => i === 0 || times[i - 1] <= value);
      const txt = (nr?.items ?? []).map((item) => item.text).join('');
      check('narrowMediaReadRunsBoundedRealWhisperTranscription', narrow.ok === true && narrow.isError === false && nr?.ok === true && nr?.status === 'ok' && nr?.analysis?.status === 'analyzed' && nr?.analysis?.uncovered?.length === 0 && nr?.analysis?.jobs?.length === 1 && nr.analysis.jobs[0].status === 'complete' && nr?.speechCoverage?.streams?.[0]?.coveredMs === 5000 && nr?.speechCoverage?.streams?.[0]?.gaps?.[0]?.startMs === 5000 && nr?.speechCoverage?.streams?.[0]?.gaps?.[0]?.endMs === durationMs && allTranscripts && sorted && nr?.delivered?.coverageUnknown === false && nr?.truncated === false && nr?.reused === false, {
        status: nr?.status, speechAnalysisStatus: nr?.analysis?.status, itemCount: nr?.items?.length, itemTimes: (nr?.items ?? []).map((item) => [item.interval?.startMs, item.interval?.endMs]), textChars: txt.length, containsCjk: /[\u4e00-\u9fff]/u.test(txt), containsLatin: /[A-Za-z]/u.test(txt), confidenceValues: [...new Set((nr?.items ?? []).map((item) => item.confidence))], provenance: nr?.items?.[0]?.provenance, jobs: nr?.analysis?.jobs?.map((job) => ({ taskId: job.taskId, status: job.status, progress: job.progress, diagnosticCode: job.diagnosticCode })), speechCoverage: nr?.speechCoverage?.streams?.map((s) => ({ status: s.status, coveredMs: s.coveredMs, gaps: s.gaps })), deliveredParts: nr?.delivered?.parts?.length, deliveredCoverageUnknown: nr?.delivered?.coverageUnknown, estimate: nr?.analysis?.estimate,
      });
      const readRenderOk = narrowEvidenceIds.length > 0 && narrowEvidenceIds.every((id) => narrow.text.includes(id)) && /verbatim_transcript/.test(narrow.text) && /Speech coverage/.test(narrow.text) && /Speech analysis/.test(narrow.text) && !narrow.text.includes(fixturePath);
      check('mediaReadRenderCarriesIdsProvenanceCoverageAndNoPath', readRenderOk, { renderedBytes: narrow.text.length, hasAllIds: narrowEvidenceIds.every((id) => narrow.text.includes(id)), hasPath: narrow.text.includes(fixturePath) });
      check('mediaReadNoTranscriptLeakInReportSource', JSON.stringify(nr ?? {}).includes(fixturePath) === false, {});

      const countsAfterNarrow = await counts();
      check('narrowSpeechJobPersistedAndRequestRecorded', countsAfterNarrow?.tasks === 1 && countsAfterNarrow?.requests === 1 && countsAfterNarrow?.evidence > (countsAfterOpen?.evidence ?? 0) && countsAfterNarrow?.coverage > (countsAfterOpen?.coverage ?? 0), { countsAfterOpen, countsAfterNarrow });

      // 6. Repeating the exact covered read is marked reused and adds no evidence or task.
      const narrowAgain = await callTool('media_read', { mediaId, startMs: 0, endMs: 5000, modalities: ['speech'] });
      const na = narrowAgain.value;
      const countsAfterRepeat = await counts();
      check('repeatedNarrowReadIsMarkedReuseWithoutNewObservation', narrowAgain.ok === true && na?.reused === true && Array.isArray(na?.reusedFromRequestId) === false && typeof na?.reusedFromRequestId === 'string' && na?.analysis?.status === 'covered' && na?.items?.length === narrowEvidenceIds.length && na.items.every((item) => item.reused === true && narrowEvidenceIds.includes(item.evidenceId)) && countsAfterRepeat?.evidence === countsAfterNarrow?.evidence && countsAfterRepeat?.coverage === countsAfterNarrow?.coverage && countsAfterRepeat?.tasks === countsAfterNarrow?.tasks && countsAfterRepeat?.requests === (countsAfterNarrow?.requests ?? 0) + 1, {
        reused: na?.reused, reusedFromRequestIdPresent: typeof na?.reusedFromRequestId === 'string', analysisStatus: na?.analysis?.status, itemCount: na?.items?.length, countsAfterNarrow, countsAfterRepeat,
      });

      // 7. Explicit confirm:true starts the remaining high-cost gap as a background task; partial/poll reads are honest.
      const confirmed = await callTool('media_read', { mediaId, modalities: ['speech'], confirm: true });
      const cr = confirmed.value;
      const confirmTaskId = cr?.analysis?.jobs?.[0]?.taskId;
      check('confirmedRemainingHighCostWorkRunsInBackground', confirmed.ok === true && cr?.ok === true && ['queued', 'running', 'analyzed', 'covered'].includes(cr?.analysis?.status) && cr?.analysis?.estimate?.durationMs === durationMs - 5000 && cr?.analysis?.estimate?.requiresConfirmation === true && Array.isArray(cr?.analysis?.jobs) && cr.analysis.jobs.length === 1 && typeof confirmTaskId === 'string' && cr?.speechCoverage?.streams?.[0]?.coveredMs === 5000, {
        status: cr?.analysis?.status, estimate: cr?.analysis?.estimate, job: cr?.analysis?.jobs?.[0] && { taskId: cr.analysis.jobs[0].taskId, status: cr.analysis.jobs[0].status, progress: cr.analysis.jobs[0].progress }, counts: await counts(),
      });
      let fullResult;
      let pollCount = 0;
      const pollStarted = Date.now();
      while (Date.now() - pollStarted < 120_000) {
        const polled = await callTool('media_read', { mediaId, modalities: ['speech'], confirm: true });
        pollCount += 1;
        const pv = polled.value;
        if (pv?.ok === true && ['covered', 'analyzed'].includes(pv?.analysis?.status)) { fullResult = polled; break; }
        if (pv?.ok === true && ['failed', 'cancelled', 'timeout'].includes(pv?.analysis?.status)) { fullResult = polled; break; }
        await delay(400);
      }
      const fr = fullResult?.value;
      const fullItems = fr?.items ?? [];
      const fullTimesSorted = fullItems.every((item, i) => i === 0 || fullItems[i - 1].interval.startMs <= item.interval.startMs);
      const fullTextsValid = fullItems.length >= 5 && fullItems.every((item) => item.modality === 'speech' && item.kind === 'transcript' && item.textType === 'verbatim_transcript' && item.basis === 'observed' && item.interval?.endMs > item.interval?.startMs && item.provenance?.id === 'whisper-cpp-cuda-sidecar' && item.provenance?.model === 'whisper-large-v3-turbo-q5_0' && /^run_/.test(item.provenance?.runId ?? ''));
      const fullText = fullItems.map((item) => item.text).join('');
      const fullDiagnostics = fr?.analysis?.diagnosticCode ?? null;
      check('backgroundTranscriptionCompletesAndCoversWholeSpeechRange', fullResult !== undefined && fullResult.ok === true && fullResult.isError === false && fr?.ok === true && fr?.analysis?.status === 'covered' && fr?.speechCoverage?.streams?.[0]?.status === 'full' && fr?.speechCoverage?.streams?.[0]?.coveredMs === durationMs && fr?.speechCoverage?.streams?.[0]?.gaps?.length === 0 && fr?.analysis?.uncovered?.length === 0 && fullTimesSorted && fullTextsValid && fullItems.length > narrowEvidenceIds.length && fullItems.every((item) => narrowEvidenceIds.includes(item.evidenceId) || item.interval.startMs >= 5000), {
        pollCount, pollWallMs: Date.now() - pollStarted, analysisStatus: fr?.analysis?.status, diagnosticCode: fullDiagnostics, job: fr?.analysis?.jobs?.[0] && { taskId: fr.analysis.jobs[0].taskId, status: fr.analysis.jobs[0].status, progress: fr.analysis.jobs[0].progress, diagnosticCode: fr.analysis.jobs[0].diagnosticCode }, itemCount: fullItems.length, itemTimes: fullItems.map((item) => [item.interval?.startMs, item.interval?.endMs]), textChars: fullText.length, containsCjk: /[\u4e00-\u9fff]/u.test(fullText), containsLatin: /[A-Za-z]/u.test(fullText), speechCoverage: fr?.speechCoverage?.streams?.map((s) => ({ status: s.status, coveredMs: s.coveredMs, gaps: s.gaps })), runIds: [...new Set(fullItems.map((item) => item.provenance?.runId))].length, confidenceValues: [...new Set(fullItems.map((item) => Math.round(item.confidence * 100) / 100))],
      });
      const countsAfterFull = await counts();
      check('evidenceGrewOnlyByRealTranscriptRowsAndNoDuplicateJobs', countsAfterFull?.tasks === 2 && countsAfterFull?.evidence === (countsAfterRepeat?.evidence ?? 0) + fullItems.length - narrowEvidenceIds.length && countsAfterFull?.coverage === (countsAfterRepeat?.coverage ?? 0) + 1, { countsAfterRepeat, countsAfterFull, newEvidenceCount: fullItems.length - narrowEvidenceIds.length });

      // 8. Overview shows speech coverage, existing transcript entries and evidence ids.
      const overviewFull = await callTool('media_overview', { mediaId, limit: 20 });
      const ovf = overviewFull.value;
      const ovfSpeechIds = (ovf?.semantic?.speech ?? []).map((item) => item.evidenceId);
      check('overviewShowsSpeechCoverageAndExistingTranscriptEntries', overviewFull.ok === true && ovf?.ok === true && ovf?.speechAnalysis?.status === 'covered' && ovf?.speechCoverage?.streams?.[0]?.status === 'full' && ovf?.speechCoverage?.streams?.[0]?.coveredMs === durationMs && ovf?.semantic?.status === 'available' && ovf?.semantic?.speech?.length === fullItems.length && ovf?.semantic?.speechTotal === fullItems.length && ovfSpeechIds.length === fullItems.length && ovfSpeechIds.every((id) => overviewFull.text.includes(id)) && ovf?.semantic?.speech?.every((item) => typeof item.text === 'string' && item.text.length > 0 && item.basis === 'observed' && item.analyzerId === 'whisper-cpp-cuda-sidecar') && (ovf?.structural?.items ?? []).every((item) => item.modality !== 'speech'), {
        speechAnalysisStatus: ovf?.speechAnalysis?.status, speechCoverage: ovf?.speechCoverage?.streams?.map((s) => ({ status: s.status, coveredMs: s.coveredMs })), semanticStatus: ovf?.semantic?.status, semanticSpeechCount: ovf?.semantic?.speech?.length, semanticSpeechTotal: ovf?.semantic?.speechTotal, structuralItemCount: ovf?.structural?.items?.length, renderHasAllSpeechIds: ovfSpeechIds.every((id) => overviewFull.text.includes(id)), renderHasSpeechCoverageHeading: /Speech coverage/.test(overviewFull.text),
      });

      // 9. Real pagination with cursor and maxChars over the transcript rows.
      const pagedIds = [];
      let cursor;
      let pageCount = 0;
      let firstPageTruncated = false;
      let firstPageGuidance = '';
      while (pageCount < 40) {
        const page = await callTool('media_read', { mediaId, modalities: ['speech'], limit: 2, maxChars: 200, ...(cursor === undefined ? {} : { cursor }) });
        pageCount += 1;
        const pv = page.value;
        if (pv?.ok !== true) break;
        if (pageCount === 1) { firstPageTruncated = pv.truncated === true; firstPageGuidance = pv.continuation ?? ''; }
        for (const item of pv.items ?? []) pagedIds.push(item.evidenceId);
        cursor = pv.nextCursor ?? undefined;
        if (cursor === undefined) break;
      }
      const uniquePaged = [...new Set(pagedIds)];
      check('realMediaReadPaginatesWithCursorAndContinuationGuidance', pageCount > 1 && firstPageTruncated === true && /cursor=/.test(firstPageGuidance) && cursor === undefined && uniquePaged.length === fullItems.length && fullItems.every((item) => uniquePaged.includes(item.evidenceId)), {
        pageCount, firstPageTruncated, firstPageGuidancePresent: /cursor=/.test(firstPageGuidance), returnedRowsAcrossPages: pagedIds.length, uniqueEvidenceIds: uniquePaged.length, fullTranscriptCount: fullItems.length,
      });
      const countsAfterPages = await counts();
      check('paginatedReadsAddNoEvidenceCoverageOrTasks', countsAfterPages?.evidence === countsAfterFull?.evidence && countsAfterPages?.coverage === countsAfterFull?.coverage && countsAfterPages?.tasks === countsAfterFull?.tasks, { countsAfterFull, countsAfterPages });

      // 10. Repeating the exact full cached read is marked reused and adds no new observation.
      const cachedFirst = await callTool('media_read', { mediaId, modalities: ['speech'] });
      const cachedSecond = await callTool('media_read', { mediaId, modalities: ['speech'] });
      const countsAfterCache = await counts();
      check('fullCachedReadIsMarkedReuse', cachedFirst.ok === true && cachedFirst.value?.reused === false && cachedSecond.ok === true && cachedSecond.value?.reused === true && typeof cachedSecond.value?.reusedFromRequestId === 'string' && cachedSecond.value?.analysis?.status === 'covered' && countsAfterCache?.evidence === countsAfterFull?.evidence && countsAfterCache?.coverage === countsAfterFull?.coverage && countsAfterCache?.tasks === countsAfterFull?.tasks, {
        firstReused: cachedFirst.value?.reused, secondReused: cachedSecond.value?.reused, secondReusedFrom: typeof cachedSecond.value?.reusedFromRequestId === 'string', countsAfterCache,
      });

      // 11. media_search / media_inspect stay honest unimplemented and change nothing.
      const beforeUnimplemented = await counts();
      const search = await callTool('media_search', { mediaId, query: 'anything' });
      const inspect = await callTool('media_inspect', { mediaId, startMs: 0, endMs: 1000, modalities: ['frames'], fps: 1 });
      const afterUnimplemented = await counts();
      check('searchAndInspectStayHonestUnimplemented', search.value?.status === 'unimplemented' && search.value?.error?.code === 'MEDIA_NOT_IMPLEMENTED' && inspect.value?.status === 'unimplemented' && inspect.value?.error?.code === 'MEDIA_NOT_IMPLEMENTED' && JSON.stringify(beforeUnimplemented) === JSON.stringify(afterUnimplemented), { searchStatus: search.value?.status, searchCode: search.value?.error?.code, inspectStatus: inspect.value?.status, inspectCode: inspect.value?.error?.code, countsUnchanged: JSON.stringify(beforeUnimplemented) === JSON.stringify(afterUnimplemented) });
    }
  }

  // 12. Stop the host and verify GPU admission lock / sidecar cleanup.
  await host.stop();
  host = undefined;
  await delay(1500);
  const gpuUsedAfter = gpuUsedMiB();
  const whisperProcessesAfter = whisperProcessCount();
  evidence.cleanup = { gpuUsedBeforeMiB: gpuUsedBefore, gpuUsedAfterMiB: gpuUsedAfter, whisperProcessesBefore: baseWhisperProcesses, whisperProcessesAfter, gpuLockReleased: !existsSync(gpuLockDir) };
  check('gpuLockDirectoryReleasedAfterRealInference', existsSync(gpuLockDir) === false, { lockReleased: !existsSync(gpuLockDir) });
  check('noWhisperSidecarProcessesRemain', whisperProcessesAfter === 0, { whisperProcessesAfter });
  check('gpuMemoryReturnedNearBaseline', typeof gpuUsedAfter === 'number' && (typeof gpuUsedBefore !== 'number' || gpuUsedAfter <= gpuUsedBefore + 300), { gpuUsedBeforeMiB: gpuUsedBefore, gpuUsedAfterMiB: gpuUsedAfter, toleranceMiB: 300 });

  evidence.status = evidence.failures.length === 0 ? 'passed' : 'failed';
} catch (error) {
  evidence.status = 'failed';
  evidence.error = { code: typeof error?.code === 'string' ? error.code : 'acceptance-error', message: String(error?.message ?? error).slice(0, 500) };
  evidence.failures.push('acceptance-error');
  console.error(error);
} finally {
  for (const active of [...activeHosts]) { try { await active.stop(); } catch { /* best effort */ } }
  for (const active of [...activeHosts]) { try { await active.stop(); } catch { /* best effort */ } }
  evidence.finishedAt = new Date().toISOString();
  evidence.passed = evidence.failures.length === 0 && evidence.status === 'passed';
  const serialized = JSON.stringify(evidence);
  const forbidden = [home, fixturePath, client?.token ?? '', whisperCli, whisperModel, gpuLockDir].filter((value) => typeof value === 'string' && value.length >= 6);
  evidence.privacy = { contentFree: forbidden.every((value) => !serialized.includes(value)), forbiddenValueCount: forbidden.length };
  mkdirSync(dirname(reportPath), { recursive: true });
  writeFileSync(reportPath, JSON.stringify(evidence, null, 2) + '\n');
  console.log('real DSH acceptance: ' + (evidence.passed ? 'PASSED' : 'FAILED') + ' checks=' + Object.keys(evidence.checks).length + ' failures=' + evidence.failures.join(','));
  console.log('evidence: ' + reportPath);
  process.exitCode = evidence.passed ? 0 : 1;
}
