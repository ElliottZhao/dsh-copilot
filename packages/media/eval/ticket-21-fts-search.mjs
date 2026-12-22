#!/usr/bin/env node
/**
 * Real DSH clean-profile acceptance for issue #21 (derived full-text transcript search + media_search).
 * Manual/opt-in. Boots the installed DSH host on an isolated clean profile, uses the real phase 0A
 * whisper.cpp CUDA sidecar to transcribe the fixed bilingual fixture through the production plugin,
 * then calls media_search through the real ctx.tools.execute surface.
 *
 * Usage: node packages/media/eval/ticket-21-fts-search.mjs [--home <isolated dir>] [--report <json path>]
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
const home = resolve(argValue('--home', join(homedir(), '.dsh', 'media-acceptance', 'ticket-21-fts-search')));
const reportPath = resolve(argValue('--report', join(repoRoot, 'docs', 'implementation', 'media', 'ticket-21-fts-search-evidence.json')));
if (!/[\\/]media-acceptance[\\/]ticket-21-fts-search$/u.test(home)) throw new Error('refusing to use an isolated home outside ~/.dsh/media-acceptance/ticket-21-fts-search');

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
  ticket: 21,
  spec: 16,
  kind: 'dsh-copilot-media-fts-search-acceptance',
  status: 'running',
  startedAt: new Date().toISOString(),
  environment: {
    platform: process.platform, arch: process.arch, shellNode: process.version, profile: 'clean', isolatedHome: true,
    generatedBy: 'packages/media/eval/ticket-21-fts-search.mjs',
    route: 'whisper.cpp v1.9.2 CUDA 12.4 sidecar + Whisper large-v3-turbo ggml Q5_0 (phase 0A selected route)',
    searchIndex: 'SQLite FTS5 derived transcript index (media-search-fts5, tokenizer cjk-bigram-latin-v1@1)',
    modelInference: 'real-local-gpu', networkAudioApis: 'none',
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
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', DSH_HOME: home }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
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
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', DSH_HOME: home, ...extraEnv }, windowsHide: true, stdio: ['ignore', fd, fd],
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
    try { const json = JSON.parse(text); return json.result ?? { ok: false, httpStatus: response.status, error: { code: 'missing-rpc-result' } }; }
    catch { return { ok: false, httpStatus: response.status, error: { code: 'http-non-json', message: text.slice(0, 120) } }; }
  }
  async function probe(query) {
    const response = await fetch(url.origin + '/api/t19-probe?' + query, { headers: { cookie } });
    const text = await response.text();
    try { return JSON.parse(text); } catch { return { ok: false, httpStatus: response.status, raw: text.slice(0, 200) }; }
  }
  async function html() { const response = await fetch(url.origin + '/', { headers: { cookie } }); return await response.text(); }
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
let fullItems = [];
let baseWhisperProcesses = null;
const forbiddenContent = [];
try {
  if (existsSync(home)) rmSync(home, { recursive: true, force: true });
  mkdirSync(home, { recursive: true });
  const fixtureDir = join(home, 'fixture');
  mkdirSync(fixtureDir, { recursive: true });
  fixturePath = join(fixtureDir, 't21-speech-fixture.wav');
  copyFileSync(fixtureSource, fixturePath);
  const fixtureBytes = readFileSync(fixturePath);
  const fixtureHash = createHash('sha256').update(fixtureBytes).digest('hex');
  evidence.fixture = { bytes: statSync(fixturePath).size, sha256: fixtureHash, durationMs: 29860, kind: 'phase0a-fixed-speech-16k-mono.wav copy (synthetic bilingual TTS sample)' };

  gpuUsedBefore = gpuUsedMiB();
  baseWhisperProcesses = whisperProcessCount();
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
  check('composedProfileHasIndependentMediaRow', dump.status === 0 && /- id: dsh-copilot-media\r?\n\s+name: dsh-copilot-media\r?\n/u.test(dump.stdout), {});

  // 2. Boot the real host with the production analyzer selected from phase 0A artifacts.
  host = await startHost(join(home, 'accept-host.log'), {
    DSH_MEDIA_WHISPER_CLI: whisperCli, DSH_MEDIA_WHISPER_MODEL: whisperModel,
    DSH_MEDIA_WHISPER_MODEL_ID: 'whisper-large-v3-turbo-q5_0', DSH_MEDIA_GPU_LOCK_DIR: gpuLockDir,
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
  check('mediaServiceReadyWithSearchFeatures', serviceProbe.ok === true && serviceProbe.present === true && serviceProbe.status?.ready === true && serviceProbe.status?.schemaVersion === 6 && serviceProbe.status?.features?.toolsRegistered === true && serviceProbe.status?.features?.search === true && serviceProbe.status?.features?.read === true && serviceProbe.status?.features?.speech === true, {
    ready: serviceProbe.status?.ready, schemaVersion: serviceProbe.status?.schemaVersion, features: serviceProbe.status?.features, counts: serviceProbe.status?.counts,
  });
  const statusRpc = await client.rpc('copilotMedia/status');
  const statusValue = statusRpc.ok === true ? statusRpc.value : undefined;
  check('runtimeStatusShowsSelectedWhisperRouteAndHonestFallbacks', statusValue?.speech?.configured === true && statusValue?.speech?.analyzerId === 'whisper-cpp-cuda-sidecar' && statusValue?.speech?.model === 'whisper-large-v3-turbo-q5_0' && statusValue?.speech?.routes?.some((route) => route.status === 'selected') === true && statusValue?.capabilities?.speechRecognition === true, {
    speech: statusValue?.speech === undefined ? null : { configured: statusValue.speech.configured, analyzerId: statusValue.speech.analyzerId, analyzerVersion: statusValue.speech.analyzerVersion, model: statusValue.speech.model, route: statusValue.speech.route, selectedRoutes: statusValue.speech.routes?.filter((route) => route.status === 'selected').map((route) => route.route) },
    capabilities: statusValue?.capabilities,
  });
  const bootHtml = await client.html();
  check('settingsClientModuleInBootHtml', bootHtml.includes('dsh-copilot-media'), { htmlBytes: bootHtml.length });

  // 3. Live Agent session with the user explicitly naming the fixture path.
  const created = await client.rpc('session/create', { request: { cwd: fixtureDir, agentPreset: 'standard' } });
  const sessionId = created.value?.sessionId;
  check('liveSessionCreated', created.ok === true && typeof sessionId === 'string' && sessionId.length > 0, {});
  if (typeof sessionId === 'string' && sessionId.length > 0) {
    const promptText = 'Please use media_open for "' + fixturePath + '" and then transcribe and search it with the media tools.';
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
    const durationMs = openValue?.durationMs ?? 0;
    const openOk = opened.ok === true && opened.isError === false && openValue?.ok === true && openValue.status === 'opened' && durationMs >= 29850 && durationMs <= 29900 && openValue.streams?.length === 1 && openValue.streams[0].kind === 'audio' && openValue.indexing?.heavyAnalysis === false;
    check('mediaOpenRealWhisperFixture', openOk, {
      durationMs, streamKinds: (openValue?.streams ?? []).map((s) => s.kind), sampleRate: openValue?.streams?.[0]?.sampleRate, timeBase: openValue?.streams?.[0]?.timeBase?.raw, originMs: openValue?.streams?.[0]?.originMs,
      indexing: openValue?.indexing, analysisRuns: (openValue?.analysis?.runs ?? []).map((run) => ({ id: run.analyzerId, status: run.status, evidenceCount: run.evidenceCount })), coverage: (openValue?.coverage?.streams ?? []).map((s) => ({ status: s.status, coveredMs: s.coveredMs })),
    });
    check('mediaOpenDoesNotTranscribeAndLeaksNoPath', openOk && JSON.stringify(openValue).includes(fixturePath) === false && JSON.stringify(openValue).includes('transcript') === false, { hasPath: JSON.stringify(openValue ?? {}).includes(fixturePath) });
    const countsAfterOpen = await counts();
    check('mediaOpenLeavesNoSpeechJobOrRequest', countsAfterOpen?.tasks === 0 && countsAfterOpen?.requests === 0, { counts: countsAfterOpen });

    if (openOk && typeof openValue?.mediaId === 'string') {
      const mediaId = openValue.mediaId;

      // 4. Before any speech coverage, a no-hit search must say only "No hits in indexed scope" with gaps/unknown.
      const noCoverage = await callTool('media_search', { mediaId, query: 'zzzznotpresent' });
      const nc = noCoverage.value;
      check('searchBeforeTranscriptionReportsNoHitsInIndexedScopeOnly', noCoverage.ok === true && noCoverage.isError === false && nc?.ok === true && nc.tool === 'media_search' && nc.status === 'no_hits' && nc.returned === 0 && nc.total === 0 && nc.coverage?.complete === false && Array.isArray(nc.coverage?.gaps) && nc.coverage.gaps.length > 0 && nc.coverageUnknown === true && /No hits in indexed scope/i.test(nc.coverageStatement ?? '') && /(incomplete|unknown)/i.test(nc.coverageStatement ?? '') && nc.index?.indexedDocuments === 0 && nc.limits?.maxItems === 20 && nc.limits?.maxChars === 1600, {
        status: nc?.status, returned: nc?.returned, total: nc?.total, coverageStatus: nc?.coverage?.status, complete: nc?.coverage?.complete, gaps: (nc?.coverage?.gaps ?? []).map((gap) => [gap.startMs, gap.endMs]), coverageUnknown: nc?.coverageUnknown, indexState: nc?.index?.state, rebuildReason: nc?.index?.rebuildReason, indexedDocuments: nc?.index?.indexedDocuments, limits: nc?.limits,
      });
      check('searchBeforeTranscriptionRendersBoundedHonestText', noCoverage.text.includes('No hits in indexed scope') && /uncovered gaps/i.test(noCoverage.text) && /unknown/i.test(noCoverage.text) && !/MEDIA_NOT_IMPLEMENTED|not implemented in this build/i.test(noCoverage.text) && noCoverage.text.includes('Search coverage') && noCoverage.text.length < 20000 && !noCoverage.text.includes(fixturePath), {
        renderedBytes: noCoverage.text.length, hasNoHits: noCoverage.text.includes('No hits in indexed scope'), hasGaps: /uncovered gaps/i.test(noCoverage.text), hasUnknown: /unknown/i.test(noCoverage.text), hasPath: noCoverage.text.includes(fixturePath),
      });
      const countsAfterEmptySearch = await counts();
      check('searchDoesNotStartSpeechAnalysisOrAlterAuthoritativeCounts', JSON.stringify(countsAfterEmptySearch) === JSON.stringify(countsAfterOpen), { countsAfterOpen, countsAfterEmptySearch });

      // 5. Full transcription through the real local Whisper route (background job, explicit confirm, one bounded window per poll).
      const started = await callTool('media_read', { mediaId, modalities: ['speech'], confirm: true });
      let fullResult;
      let pollCount = 0;
      const pollStarted = Date.now();
      while (Date.now() - pollStarted < 120_000) {
        const current = pollCount === 0 && started.value?.ok === true ? started : await callTool('media_read', { mediaId, modalities: ['speech'], confirm: true });
        pollCount += 1;
        const value = current.value;
        if (value?.ok === true && ['covered', 'analyzed'].includes(value?.analysis?.status)) { fullResult = current; break; }
        if (value?.ok === true && ['failed', 'cancelled', 'timeout'].includes(value?.analysis?.status)) { fullResult = current; break; }
        await delay(400);
      }
      const fr = fullResult?.value;
      fullItems = fr?.items ?? [];
      const fullText = fullItems.map((item) => item.text).join('');
      if (fullText.length >= 20) forbiddenContent.push(fullText);
      const fullItemProvenanceOk = fullItems.length >= 5 && fullItems.every((item) => item.modality === 'speech' && item.kind === 'transcript' && item.textType === 'verbatim_transcript' && item.basis === 'observed' && item.interval?.endMs > item.interval?.startMs && item.provenance?.id === 'whisper-cpp-cuda-sidecar' && item.provenance?.version === '1' && item.provenance?.model === 'whisper-large-v3-turbo-q5_0' && /^run_/.test(item.provenance?.runId ?? '') && /^[0-9a-f]{64}$/.test(item.provenance?.paramsHash ?? ''));
      check('confirmedRealWhisperTranscriptionCoversWholeSpeechRange', fullResult !== undefined && fullResult.ok === true && fullResult.isError === false && fr?.ok === true && fr?.analysis?.status === 'covered' && fr?.speechCoverage?.streams?.[0]?.status === 'full' && fr?.speechCoverage?.streams?.[0]?.coveredMs === durationMs && fr?.speechCoverage?.streams?.[0]?.gaps?.length === 0 && fr?.analysis?.uncovered?.length === 0 && fullItemProvenanceOk, {
        pollCount, pollWallMs: Date.now() - pollStarted, analysisStatus: fr?.analysis?.status, itemCount: fullItems.length, textChars: fullText.length, containsCjk: /[\u4e00-\u9fff]/u.test(fullText), containsLatin: /[A-Za-z]/u.test(fullText),
        speechCoverage: fr?.speechCoverage?.streams?.map((s) => ({ status: s.status, coveredMs: s.coveredMs, gaps: s.gaps })), runIds: new Set(fullItems.map((item) => item.provenance?.runId)).size, confidenceValues: [...new Set(fullItems.map((item) => Math.round((item.confidence ?? 0) * 100) / 100))],
      });
      const countsAfterTranscript = await counts();
      check('realTranscriptRowsPersistedAndCoverageUpdated', countsAfterTranscript?.evidence >= 7 && countsAfterTranscript?.coverage >= 2 && countsAfterTranscript?.tasks === 1 && countsAfterTranscript?.requests >= 1, { countsAfterTranscript });

      // Derive queries from the real transcript without recording transcript text or query strings in the report.
      let query = '';
      let querySource;
      let queryKind = 'none';
      const cjkItem = fullItems.find((item) => /[\p{Script=Han}]{2,}/u.test(item.text));
      if (cjkItem !== undefined) {
        const match = /[\p{Script=Han}]{3,8}/u.exec(cjkItem.text);
        if (match !== null) { query = match[0].slice(0, Math.min(4, match[0].length)); querySource = cjkItem; queryKind = 'han-bigram-query'; }
      }
      if (query === '') {
        const latinItem = fullItems.find((item) => /[A-Za-z]{4,}/.test(item.text));
        if (latinItem !== undefined) {
          const match = /[A-Za-z][A-Za-z0-9_]{3,}/.exec(latinItem.text);
          if (match !== null) { query = match[0].slice(0, Math.min(12, match[0].length)); querySource = latinItem; queryKind = 'latin-word-query'; }
        }
      }
      check('realTranscriptProvidesSearchableQueryFixture', query.length >= 2 && querySource !== undefined, { queryKind, queryLength: query.length });

      if (query.length >= 2 && querySource !== undefined) {
        const hit = await callTool('media_search', { mediaId, query, limit: 5 });
        const hv = hit.value;
        const hits = hv?.hits ?? [];
        const hitSource = hits.find((entry) => entry.evidenceId === querySource.evidenceId);
        check('realTranscriptQueryReturnsRankedBoundedHitWithProvenanceAndCoverage', hit.ok === true && hit.isError === false && hv?.ok === true && hv.tool === 'media_search' && hv.status === 'ok' && hv.returned >= 1 && hv.returned <= 5 && hv.total >= hv.returned && hv.returned === hits.length && hitSource !== undefined && hitSource.score >= 0 && hitSource.score <= 1 && typeof hitSource.matchReason === 'string' && hitSource.matchReason.length > 0 && hitSource.excerpt.length > 0 && hitSource.excerpt.length <= hv.limits.excerptMaxChars && hitSource.interval.startMs >= 0 && hitSource.interval.endMs <= durationMs && hitSource.interval.endMs > hitSource.interval.startMs && hitSource.provenance?.id === 'whisper-cpp-cuda-sidecar' && hitSource.provenance?.version === '1' && hitSource.provenance?.model === 'whisper-large-v3-turbo-q5_0' && /^run_/.test(hitSource.provenance?.runId ?? '') && /^[0-9a-f]{64}$/.test(hitSource.provenance?.paramsHash ?? '') && hv.index?.indexedDocuments === fullItems.length && hv.coverage?.complete === true && hv.coverageUnknown === false && Array.isArray(hv.coverage?.gaps) && hv.coverage.gaps.length === 0 && hv.limits?.usedChars <= hv.limits?.maxChars, {
          queryKind, queryLength: query.length, returned: hv?.returned, total: hv?.total, topScore: hits[0]?.score ?? null, sourceHitFound: hitSource !== undefined, sourceHitScore: hitSource?.score ?? null, sourceHitReasonPresent: typeof hitSource?.matchReason === 'string', sourceInterval: hitSource ? [hitSource.interval.startMs, hitSource.interval.endMs] : null,
          indexState: hv?.index?.state, indexRebuilt: hv?.index?.rebuilt, indexedDocuments: hv?.index?.indexedDocuments, indexBuilder: hv?.index?.builderId, indexBuilderVersion: hv?.index?.builderVersion, tokenizerId: hv?.index?.tokenizerId, tokenizerVersion: hv?.index?.tokenizerVersion, indexSchema: hv?.index?.schemaVersion, coverageComplete: hv?.coverage?.complete, coverageStatus: hv?.coverage?.status, limits: hv?.limits, provenance: hitSource ? { id: hitSource.provenance.id, version: hitSource.provenance.version, model: hitSource.provenance.model } : null,
        });
        check('mediaSearchRenderCarriesIdsTimesScoreCoverageAndNoPath', hit.ok === true && hitSource !== undefined && hit.text.includes(hitSource.evidenceId) && hit.text.includes('Search coverage') && hit.text.includes('Index:') && /excerpt:/.test(hit.text) && /exact phrase match|term match/.test(hit.text) && !hit.text.includes(fixturePath), { renderedBytes: hit.text.length, hasEvidenceId: hitSource !== undefined && hit.text.includes(hitSource.evidenceId), hasCoverage: hit.text.includes('Search coverage'), hasIndex: hit.text.includes('Index:'), hasPath: hit.text.includes(fixturePath) });
        check('searchAfterTranscriptionLeavesAuthoritativeCountsUnchanged', JSON.stringify(await counts()) === JSON.stringify(countsAfterTranscript), { countsAfterTranscript, countsAfterSearch: await counts() });

        const latinItem = fullItems.find((item) => /[A-Za-z][A-Za-z0-9_]{3,}/.test(item.text) && item.evidenceId !== querySource.evidenceId) ?? fullItems.find((item) => /[A-Za-z][A-Za-z0-9_]{3,}/.test(item.text));
        const latinMatch = latinItem === undefined ? null : /[A-Za-z][A-Za-z0-9_]{3,}/.exec(latinItem.text);
        if (latinItem !== undefined && latinMatch !== null) {
          const latinQuery = latinMatch[0].slice(0, Math.min(12, latinMatch[0].length));
          const latinHit = await callTool('media_search', { mediaId, query: latinQuery });
          const lv = latinHit.value;
          const lh = (lv?.hits ?? []).find((entry) => entry.evidenceId === latinItem.evidenceId);
          check('realLatinIdentifierQueryFindsItsTranscriptEvidence', latinHit.ok === true && latinHit.isError === false && lv?.ok === true && lv.status === 'ok' && lv.returned >= 1 && lh !== undefined && lh.provenance?.id === 'whisper-cpp-cuda-sidecar' && lh.provenance?.version === '1', { queryKind: 'latin-word-query', queryLength: latinQuery.length, returned: lv?.returned, total: lv?.total, sourceHitFound: lh !== undefined, sourceHitScore: lh?.score ?? null });
        } else check('realLatinIdentifierQueryFindsItsTranscriptEvidence', false, { reason: 'no Latin word in real transcript' });

        // 6. No-hit result after complete coverage, and safe structured errors through the real host.
        const fullNoHit = await callTool('media_search', { mediaId, query: 'zzzznotpresent' });
        const fn = fullNoHit.value;
        check('noHitsAfterFullCoverageReportsCompleteScopeWithoutAssertingAbsence', fullNoHit.ok === true && fullNoHit.isError === false && fn?.ok === true && fn.status === 'no_hits' && fn.returned === 0 && fn.coverage?.complete === true && fn.coverage?.status === 'full' && fn.coverage?.gaps?.length === 0 && fn.coverageUnknown === false && /No hits in indexed scope/i.test(fn.coverageStatement ?? '') && /complete/i.test(fn.coverageStatement ?? ''), { status: fn?.status, returned: fn?.returned, coverageStatus: fn?.coverage?.status, complete: fn?.coverage?.complete, gaps: fn?.coverage?.gaps?.length, coverageUnknown: fn?.coverageUnknown, statementHasNoHits: /No hits in indexed scope/i.test(fn?.coverageStatement ?? ''), statementHasComplete: /complete/i.test(fn?.coverageStatement ?? '') });

        const unsupported = await callTool('media_search', { mediaId, query, modalities: ['speaker'] });
        const uv = unsupported.value;
        check('unsupportedSpeakerFilterReturnsHonestSafeStructuredError', unsupported.ok === true && unsupported.isError === false && uv?.ok === false && uv.status === 'error' && uv.error?.code === 'MEDIA_NOT_IMPLEMENTED' && uv.coverageUnknown === true && !unsupported.text.includes(fixturePath), { isError: unsupported.isError, valueOk: uv?.ok, status: uv?.status, code: uv?.error?.code, category: uv?.error?.category, coverageUnknown: uv?.coverageUnknown });
        const invalidRange = await callTool('media_search', { mediaId, query, startMs: 500, endMs: 100 });
        const ir = invalidRange.value;
        check('invalidRangeReturnsSafeStructuredInputError', invalidRange.ok === true && invalidRange.isError === false && ir?.ok === false && ir.status === 'error' && ir.error?.code === 'MEDIA_INVALID_INPUT' && ir.coverageUnknown === false && !invalidRange.text.includes(fixturePath), { isError: invalidRange.isError, code: ir?.error?.code, category: ir?.error?.category, coverageUnknown: ir?.coverageUnknown });
        const missingId = await callTool('media_search', { mediaId: 'med_does_not_exist', query: 'x' });
        const mi = missingId.value;
        check('invalidMediaIdReturnsSafeNotFoundError', missingId.ok === true && missingId.isError === false && mi?.ok === false && mi.status === 'error' && mi.error?.code === 'MEDIA_NOT_FOUND' && mi.coverageUnknown === false, { isError: missingId.isError, code: mi?.error?.code, category: mi?.error?.category, coverageUnknown: mi?.coverageUnknown });
        const overLong = await callTool('media_search', { mediaId, query: 'x'.repeat(501) });
        const overValue = overLong.value;
        const overOk = overLong.ok === true && ((overLong.isError === true && overLong.text.length > 0) || (overValue?.ok === false && ['MEDIA_QUERY_TOO_LONG', 'MEDIA_INVALID_INPUT'].includes(overValue?.error?.code)));
        check('overLongQueryRejectedSafely', overOk, { isError: overLong.isError === true, code: overValue?.error?.code ?? null, textMentionsLimit: /500|invalid|too long/i.test(overLong.text), responseBytes: overLong.text.length });

        // 7. Missing derived index through the real host: maintenance reports missing, the next tool search rebuilds transparently.
        const countsBeforeDrop = await counts();
        const dropResp = await client.probe('op=searchIndex&action=drop&mediaId=' + encodeURIComponent(mediaId));
        const statusResp = await client.probe('op=searchIndex&action=status&mediaId=' + encodeURIComponent(mediaId));
        const afterDrop = await callTool('media_search', { mediaId, query, limit: 5 });
        const adv = afterDrop.value;
        const afterDropSource = (adv?.hits ?? []).find((entry) => entry.evidenceId === querySource.evidenceId);
        const countsAfterDropSearch = await counts();
        check('missingDerivedIndexIsReportedAndRebuiltByToolWithoutEvidenceLoss', dropResp.ok === true && dropResp.value?.dropped === true && statusResp.ok === true && statusResp.value?.state === 'missing' && statusResp.value?.ready === false && afterDrop.ok === true && afterDrop.isError === false && adv?.ok === true && adv.index?.rebuilt === true && adv.index?.rebuildReason === 'missing' && adv.index?.indexedDocuments === fullItems.length && afterDropSource !== undefined && JSON.stringify(countsAfterDropSearch) === JSON.stringify(countsBeforeDrop), {
          dropOk: dropResp.ok === true, dropped: dropResp.value?.dropped, statusState: statusResp.value?.state, statusReady: statusResp.value?.ready, expectedDocuments: statusResp.value?.expectedDocuments, indexedDocuments: statusResp.value?.indexedDocuments, searchOk: afterDrop.ok === true, indexRebuilt: adv?.index?.rebuilt, rebuildReason: adv?.index?.rebuildReason, indexedAfterRebuild: adv?.index?.indexedDocuments, sourceHitFoundAfterRebuild: afterDropSource !== undefined, authoritativeCountsUnchanged: JSON.stringify(countsAfterDropSearch) === JSON.stringify(countsBeforeDrop), countsBeforeDrop, countsAfterDropSearch,
        });
      }
    }
  }

  // 8. Stop the host and verify GPU admission lock / sidecar cleanup.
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
  const forbidden = [home, fixturePath, client?.token ?? '', whisperCli, whisperModel, gpuLockDir, ...forbiddenContent].filter((value) => typeof value === 'string' && value.length >= 6);
  evidence.privacy = { contentFree: forbidden.every((value) => !serialized.includes(value)), forbiddenValueCount: forbidden.length };
  mkdirSync(dirname(reportPath), { recursive: true });
  writeFileSync(reportPath, JSON.stringify(evidence, null, 2) + '\n');
  console.log('real DSH acceptance: ' + (evidence.passed ? 'PASSED' : 'FAILED') + ' checks=' + Object.keys(evidence.checks).length + ' failures=' + evidence.failures.join(','));
  console.log('evidence: ' + reportPath);
  process.exitCode = evidence.passed ? 0 : 1;
}
