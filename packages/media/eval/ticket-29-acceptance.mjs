#!/usr/bin/env node
/**
 * Real clean-profile DSH end-to-end v1 acceptance for issue #29.
 * Manual/opt-in, NOT part of the offline CI suite: boots the installed DSH host on an isolated clean profile
 * with the repo bundle plus validation-only probe plugins, then exercises the whole v1 path:
 * install/enable -> media_open/media_overview -> transcription/search/read (speaker, label and semantic as
 * enabled) -> image-gated media_inspect -> settings download/switch/cleanup -> TTL and explicit cleanup ->
 * uninstall without residue. Inference uses only the external phase 0A/0B artifacts earlier tickets used;
 * the single network access is one pinned 6 MB optional artifact through the real settings download path.
 *
 * Usage: node packages/media/eval/ticket-29-acceptance.mjs [--home <isolated dir>] [--report <json path>]
 */
import { spawn, execFileSync } from 'node:child_process';
import { closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../../..');
const cliArgs = process.argv.slice(2);
const argValue = (flag, fallback) => { const i = cliArgs.indexOf(flag); return i >= 0 && cliArgs[i + 1] !== undefined ? cliArgs[i + 1] : fallback; };
const home = resolve(argValue('--home', join(homedir(), '.dsh', 'media-acceptance', 'ticket-29-v1-acceptance')));
const reportPath = resolve(argValue('--report', join(repoRoot, 'docs', 'implementation', 'media', 'ticket-29-v1-e2e-acceptance-evidence.json')));
if (!/[\\/]media-acceptance[\\/]ticket-29-v1-acceptance$/u.test(home)) throw new Error('refusing an isolated home outside ~/.dsh/media-acceptance/ticket-29-v1-acceptance');

const installRoot = process.env.DSH_INSTALL_ROOT;
if (!installRoot) throw new Error('set DSH_INSTALL_ROOT to the DeepSeek Harness installation directory');
const dshExe = join(installRoot, 'DeepSeek Harness.exe');
const dshCli = join(installRoot, 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js');
if (!existsSync(dshExe)) throw new Error('DSH installation not found; set DSH_INSTALL_ROOT');

const phase0a = process.env.DSH_MEDIA_EVAL_PHASE0A_ROOT || join(homedir(), '.dsh', 'media-spike', 'phase0a');
const phase0b = process.env.DSH_MEDIA_EVAL_PHASE0B_ROOT || join(homedir(), '.dsh', 'media-spike', 'phase0b');
const whisperCli = join(phase0a, 'tools', 'whisper-cpp-1.9.2-cuda12.4', 'Release', 'whisper-cli.exe');
const whisperModel = join(phase0a, 'models', 'ggml-large-v3-turbo-q5_0.bin');
const gpuLockDir = process.env.DSH_MEDIA_GPU_LOCK_DIR || 'C:/Users/ellio/.dsh/media-spike/gpu.lock';
const sherpaRoot = join(phase0a, 'tools', 'sherpa');
const segmentationModel = join(phase0a, 'models', 'diarization', 'segmentation-3.0.onnx');
const diarizationEmbedding = join(phase0a, 'models', 'diarization', '3dspeaker_eres2net_base_zh-cn.onnx');
const tagModelsDir = join(phase0b, 'models', 'hf');
const tagModulePath = join(phase0b, 'npm', 'node_modules', '@huggingface', 'transformers');
const embeddingCacheDir = join(phase0b, 'models', 'hf');
const embeddingModuleRoot = join(phase0b, 'npm');
for (const [label, path] of Object.entries({ whisperCli, whisperModel, sherpaRoot, segmentationModel, diarizationEmbedding, tagModelsDir, tagModulePath, embeddingCacheDir, embeddingModuleRoot })) {
  if (!existsSync(path)) throw new Error('required local artifact missing: ' + label + ' -> ' + path);
}

const goldDir = join(repoRoot, 'docs', 'implementation', 'media', 'gold');
const meetingGold = join(goldDir, 'fixtures', 'meeting-bilingual-30s.wav');
const lectureGold = join(goldDir, 'fixtures', 'lecture-english-events-10s.wav');
if (!existsSync(meetingGold) || !existsSync(lectureGold)) throw new Error('gold fixtures missing; run packages/media/eval/gold/build-gold-fixtures.mjs');

const SMALL_ARTIFACT_ID = 'diarization-segmentation-3.0';
const SMALL_SHA = '220ad67ca923bef2fa91f2390c786097bf305bceb5e261d4af67b38e938e1079';
const SMALL_BYTES = 5992913;
const TTL_MS = 4000;

const evidence = {
  schemaVersion: 1, ticket: 29, spec: 16, kind: 'dsh-copilot-media-v1-end-to-end-acceptance', status: 'running',
  startedAt: new Date().toISOString(),
  environment: { platform: process.platform, arch: process.arch, shellNode: process.version, profile: 'clean', isolatedHome: true, generatedBy: 'packages/media/eval/ticket-29-acceptance.mjs' },
  realVsSimulated: {
    real: [
      'clean DSH profile install, boot, disable/enable and uninstall of the repo bundle',
      'real five media_* tools dispatched through ctx.tools.execute with a live Agent and a real current-turn user message',
      'real ffprobe/ffmpeg light structural analysis on the gold fixtures through media_open',
      'real whisper.cpp v1.9.2 CUDA 12.4 + Whisper large-v3-turbo Q5_0 bounded transcription inside the host process',
      'real sherpa-onnx-node 2.0.4 CPU diarization and alignment on the bilingual gold fixture inside the host process',
      'real AST AudioSet q8 window-level labels through @huggingface/transformers 4.3.2 on the lecture fixture',
      'real local CLAP q8 semantic search over the transcript index',
      'real ffmpeg frame extraction inside the host plus the real host model-route image gate',
      'real HTTPS download of one pinned 6 MB optional artifact through the settings Remote, SHA-256 verified, then removed',
      'real cascade deletion (explicit purge plus TTL maintenance trigger) with audit rows and original-file preservation',
    ],
    simulatedOrSkipped: [
      'No LLM answer generation or LLM judge is involved: tools return evidence, and this script asserts evidence and coverage, not prose quality.',
      'The clean profile may have no configured model route; the media_inspect tool gate can therefore report unknown/text-only while the service seam is exercised with imageCapability=supported to validate real extraction.',
      'Native Settings page clicks are covered by its deterministic React-mock suite; here the same Remote methods are called over the real host HTTP API.',
      'TTL expiry is exercised through an explicit maintenance run with a 4 s TTL; clock-based scheduler expiry and in-flight race fences remain deterministically covered by retention.test.mjs.',
    ],
  },
  analyzers: { whisper: 'whisper.cpp 1.9.2 CUDA 12.4, large-v3-turbo Q5_0, threads=4, language=auto', diarization: 'sherpa-onnx-node 2.0.4 CPU, pyannote segmentation 3.0 + 3dspeaker eres2net zh-cn, threshold 0.5', tags: 'AST audioset 10-10-0.4593 q8, cpu, window 10240 ms', embedding: 'CLAP larger_music_and_speech q8, cpu' },
  phases: {}, checks: {}, failures: [], limitations: [
    'One synthetic bilingual gold fixture plus one synthetic lecture clip and one generated 1.6 s test video; not field media.',
    'Single machine, single run, one model/backend combination per capability; timings are observations, not an SLA.',
    'Speaker labels are anonymous per-run clusters; no identity binding and no memory write.',
    'Sound/music labels are window-level uncalibrated inferences; a label hit is not an exact event boundary.',
  ],
  cleanup: {}, privacy: { contentFree: true },
};
function check(name, condition, detail) {
  const passed = condition === true;
  evidence.checks[name] = { passed, ...(detail === undefined ? {} : { detail }) };
  if (!passed) evidence.failures.push(name);
  console.log((passed ? 'PASS ' : 'FAIL ') + name);
  return passed;
}
function sanitizeError(error) { return { name: typeof error?.name === 'string' ? error.name.slice(0, 80) : 'Error', code: typeof error?.code === 'string' ? error.code.slice(0, 100) : undefined, message: String(error?.message ?? error).slice(0, 400) }; }
function responseCode(response) { return typeof response?.error?.code === 'string' ? response.error.code.slice(0, 160) : null; }
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
function sha256File(path) { return createHash('sha256').update(readFileSync(path)).digest('hex'); }
function fileBytes(path) { return statSync(path).size; }
function processCount(imageName) {
  try { const out = execFileSync('tasklist.exe', ['/FI', 'IMAGENAME eq ' + imageName, '/FO', 'CSV', '/NH'], { encoding: 'utf8', timeout: 5000, windowsHide: true }); return out.split(/\r?\n/u).filter((line) => line.toLowerCase().includes(imageName.toLowerCase())).length; } catch { return null; }
}
async function waitUntil(operation, timeoutMs, intervalMs, label) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try { last = await operation(); if (last) return last; } catch { /* keep polling */ }
    await delay(intervalMs);
  }
  if (label !== undefined) console.log('wait timed out: ' + label);
  return last;
}

function runDsh(dshArgs, timeoutMs = 180000) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(dshExe, ['--expose-internals', dshCli].concat(dshArgs), { env: Object.assign({}, process.env, { ELECTRON_RUN_AS_NODE: '1', DSH_HOME: home }), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = '';
    const timer = setTimeout(() => { try { child.kill(); } catch { /* ignore */ } }, timeoutMs);
    child.stdout.on('data', (c) => { if (stdout.length < 2000000) stdout += c.toString('utf8'); });
    child.stderr.on('data', (c) => { if (stderr.length < 2000000) stderr += c.toString('utf8'); });
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => { clearTimeout(timer); resolvePromise({ status: code, stdout, stderr }); });
  });
}
const activeHosts = new Set();
async function startHost(logPath, extraEnv) {
  const fd = openSync(logPath, 'w');
  const child = spawn(dshExe, ['--expose-internals', dshCli, '--profile', 'clean', '--no-open', '--host', '127.0.0.1', '--port', '0'], {
    env: Object.assign({}, process.env, { ELECTRON_RUN_AS_NODE: '1', DSH_HOME: home }, extraEnv || {}), windowsHide: true, stdio: ['ignore', fd, fd],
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
  let log = '';
  await waitUntil(() => {
    if (existsSync(logPath)) log = readFileSync(logPath, 'utf8');
    return /dsh web: (\S+)/u.test(log) || child.exitCode !== null ? { log } : undefined;
  }, 45000, 250, 'host boot');
  const match = /dsh web: (\S+)/u.exec(log);
  if (!match) { await host.stop(); throw new Error('DSH host did not print an entry URL; log: ' + log.slice(0, 600)); }
  return Object.assign(host, { entryUrl: match[1] });
}
function makeClient(entryUrl) {
  const url = new URL(entryUrl);
  let cookie = '';
  const token = url.searchParams.get('token') || '';
  async function authenticate() {
    const response = await fetch(url.origin + '/?token=' + encodeURIComponent(token), { redirect: 'manual' });
    cookie = (response.headers.get('set-cookie') || '').split(';')[0];
    if (!cookie) throw new Error('no auth cookie from DSH host');
  }
  async function rpc(endpoint, rpcArgs) {
    const response = await fetch(url.origin + '/api/' + endpoint, {
      method: 'POST', headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ type: 'client-request', rpcId: randomUUID(), method: endpoint, payload: { args: rpcArgs || {} } }),
    });
    const text = await response.text();
    try { const json = JSON.parse(text); return json.result || { ok: false, httpStatus: response.status, error: { code: 'missing-rpc-result' } }; }
    catch { return { ok: false, httpStatus: response.status, error: { code: 'http-non-json' } }; }
  }
  async function probe19(query) {
    const response = await fetch(url.origin + '/api/t19-probe?' + query, { headers: { cookie } });
    const text = await response.text();
    try { return JSON.parse(text); } catch { return { ok: false, httpStatus: response.status }; }
  }
  async function probe22(query) {
    const response = await fetch(url.origin + '/api/t22-probe?' + query, { headers: { cookie } });
    const text = await response.text();
    try { return JSON.parse(text); } catch { return { ok: false, httpStatus: response.status }; }
  }
  async function html() { const response = await fetch(url.origin + '/', { headers: { cookie } }); return await response.text(); }
  return { authenticate, rpc, probe19, probe22, html, secretValues: [token, cookie] };
}
function contentText(content) { return Array.isArray(content) ? content.map((block) => (block && typeof block.text === 'string' ? block.text : '')).join('\n') : ''; }
function contentTypes(content) { return Array.isArray(content) ? content.map((block) => (block && block.type === 'image' ? 'image' : (block && block.type) || 'unknown')) : []; }

let host;
let client;
let fixtureDir = '';
const paths = {};
let sessionId = '';
const mediaIds = {};
const groups = [];
async function phase(name, fn) {
  try { await fn(); groups.push({ name, ok: true }); }
  catch (error) { groups.push({ name, ok: false, error: sanitizeError(error) }); check(name + '-errored', false, { error: sanitizeError(error) }); }
}
try {
  if (existsSync(home)) rmSync(home, { recursive: true, force: true });
  mkdirSync(home, { recursive: true });
  fixtureDir = join(home, 'fixture');
  mkdirSync(fixtureDir, { recursive: true });
  paths.meeting = join(fixtureDir, 't29-bilingual-meeting.wav');
  copyFileSync(meetingGold, paths.meeting);
  paths.lecture = join(fixtureDir, 't29-lecture-events.wav');
  copyFileSync(lectureGold, paths.lecture);
  paths.video = join(fixtureDir, 't29-inspect-video.mp4');
  execFileSync('ffmpeg', ['-hide_banner', '-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=10:duration=1.6', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', paths.video], { windowsHide: true });
  const memorySentinel = join(home, 'memory-sentinel.txt');
  writeFileSync(memorySentinel, 'memory sentinel; media tools and cleanup must never delete this');
  const fixtureHashes = { meeting: sha256File(paths.meeting), lecture: sha256File(paths.lecture), video: sha256File(paths.video) };
  evidence.fixtures = {
    meeting: { sha256: fixtureHashes.meeting, bytes: fileBytes(paths.meeting), durationMs: 29860, source: 'gold meeting-bilingual-30s (phase 0A synthetic bilingual TTS)' },
    lecture: { sha256: fixtureHashes.lecture, bytes: fileBytes(paths.lecture), durationMs: 10240, source: 'gold lecture-english-events-10s (phase 0B synthetic speech + tone + noise + silence)' },
    video: { sha256: fixtureHashes.video, bytes: fileBytes(paths.video), durationMs: 1600, source: 'ffmpeg testsrc2 320x180@10fps 1.6 s' },
  };
  evidence.gpuLockAbsentBeforeRun = !existsSync(gpuLockDir);

  await phase('G1-install', async () => {
    const init = await runDsh(['--profile', 'clean', '--from-default-profile', 'web', '--dump-config']);
    check('cleanProfileInitialized', init.status === 0, { exitStatus: init.status });
    const added = await runDsh(['plugin', '--profile', 'clean', 'add', repoRoot]);
    check('rootBundleInstalled', added.status === 0, { exitStatus: added.status, package: 'dsh-copilot', stderr: added.status === 0 ? undefined : added.stderr.slice(0, 400) });
    const probe19Added = await runDsh(['plugin', '--profile', 'clean', 'add', join(here, 'support', 't19-probe-plugin')]);
    const probe22Added = await runDsh(['plugin', '--profile', 'clean', 'add', join(here, 'support', 't22-probe-plugin')]);
    check('validationProbePluginsInstalled', probe19Added.status === 0 && probe22Added.status === 0, { exitStatus19: probe19Added.status, exitStatus22: probe22Added.status });
    const profilePatchPath = join(home, 'profiles', 'clean', 'cordis.patch.yml');
    const originalPatch = existsSync(profilePatchPath) ? readFileSync(profilePatchPath, 'utf8') : '';
    const comments = originalPatch.split(/\r?\n/u).filter((line) => line.startsWith('#')).join('\n');
    writeFileSync(profilePatchPath, comments + '\n' + [
      '- id: dsh-copilot-media',
      '  config:',
      '    retentionTtlMs: ' + TTL_MS,
      '    maintenanceIntervalMs: 3600000',
      '- insert:',
      '    - id: t19-media-probe',
      '      name: t19-media-probe',
      '      config: {}',
      '    - id: t22-media-probe',
      '      name: t22-media-probe',
      '      config: {}',
      '',
    ].join('\n'));
    const dump = await runDsh(['--profile', 'clean', '--dump-config']);
    const dumpText = dump.stdout;
    const mediaRow = /- id: dsh-copilot-media\r?\n\s+name: dsh-copilot-media\r?\n\s+config:\r?\n\s+retentionTtlMs: 4000/u.test(dumpText);
    const probeRows = /- id: t19-media-probe/u.test(dumpText) && /- id: t22-media-probe/u.test(dumpText);
    check('profileComposesMediaRowWithTtlOverrideAndProbes', dump.status === 0 && mediaRow && probeRows, { mediaRow, probeRows });
  });

  await phase('G2-boot', async () => {
    host = await startHost(join(home, 'accept-host.log'), {
      DSH_MEDIA_WHISPER_CLI: whisperCli,
      DSH_MEDIA_WHISPER_MODEL: whisperModel,
      DSH_MEDIA_WHISPER_MODEL_ID: 'whisper-large-v3-turbo-q5_0',
      DSH_MEDIA_WHISPER_THREADS: '4',
      DSH_MEDIA_WHISPER_LANGUAGE: 'auto',
      DSH_MEDIA_GPU_LOCK_DIR: gpuLockDir,
      DSH_MEDIA_DIARIZATION_LIB_ROOT: sherpaRoot,
      DSH_MEDIA_DIARIZATION_SEGMENTATION_MODEL: segmentationModel,
      DSH_MEDIA_DIARIZATION_EMBEDDING_MODEL: diarizationEmbedding,
      DSH_MEDIA_DIARIZATION_THREADS: '4',
      DSH_MEDIA_DIARIZATION_THRESHOLD: '0.5',
      DSH_MEDIA_DIARIZATION_NUM_CLUSTERS: '-1',
      DSH_MEDIA_TAG_MODELS_DIR: tagModelsDir,
      DSH_MEDIA_TAG_MODULE_PATH: tagModulePath,
      DSH_MEDIA_TAG_DEVICE: 'cpu',
      DSH_MEDIA_EMBEDDING_CACHE_DIR: embeddingCacheDir,
      DSH_MEDIA_EMBEDDING_MODULE_ROOT: embeddingModuleRoot,
      DSH_MEDIA_EMBEDDING_DEVICE: 'cpu',
      DSH_MEDIA_EMBEDDING_MODEL_ID: 'Xenova/larger_clap_music_and_speech',
    });
    client = makeClient(host.entryUrl);
    await client.authenticate();
    check('realHostBooted', true, { profile: 'clean' });

    const tools = await client.probe19('op=tools');
    const toolNames = (tools.mediaTools || []).map((tool) => tool.name).sort();
    check('exactlyFiveMediaToolsRegistered', tools.ok === true && tools.mediaToolCount === 5 && JSON.stringify(toolNames) === JSON.stringify(['media_inspect', 'media_open', 'media_overview', 'media_read', 'media_search']), { mediaToolCount: tools.mediaToolCount, toolNames });

    const svc = await client.probe19('op=service');
    const svcStatus = svc.status;
    const features = svcStatus && svcStatus.features ? svcStatus.features : {};
    check('serviceReadySchemaV6AllCapabilitiesConfigured', svc.ok === true && svc.present === true && svcStatus.ready === true && svcStatus.schemaVersion === 6 && features.toolsRegistered === true && features.speech === true && features.tags === true && features.speakerDiarization === true && svcStatus.retention.ttlMs === TTL_MS, {
      schemaVersion: svcStatus && svcStatus.schemaVersion, features, ttlMs: svcStatus && svcStatus.retention && svcStatus.retention.ttlMs, degraded: svcStatus && svcStatus.degraded,
    });
    const statusRpc = await client.rpc('copilotMedia/status');
    const statusValue = statusRpc.ok === true ? statusRpc.value : undefined;
    evidence.phases.status = statusValue === undefined ? null : { capabilities: statusValue.capabilities, speech: statusValue.speech && { configured: statusValue.speech.configured, model: statusValue.speech.model }, tag: statusValue.tag && { configured: statusValue.tag.configured, route: statusValue.tag.route }, diarization: statusValue.diarization && { configured: statusValue.diarization.configured }, hardwareGpu: statusValue.hardware && statusValue.hardware.gpus && statusValue.hardware.gpus[0] && statusValue.hardware.gpus[0].name };
    check('settingsRemoteShowsRealHardwareAndCapabilities', statusRpc.ok === true && statusValue.capabilities.speechRecognition === true && statusValue.capabilities.soundMusicLabels === true && statusValue.capabilities.semanticSearch === true && statusValue.capabilities.frameInspection === true && statusValue.capabilities.modelDownload === true && statusValue.hardware.gpuStatus === 'available', evidence.phases.status || {});
    const bootHtml = await client.html();
    check('settingsClientModuleInBootHtml', bootHtml.includes('dsh-copilot-media'), { htmlBytes: bootHtml.length });
  });

  await phase('G3-session', async () => {
    const created = await client.rpc('session/create', { request: { cwd: fixtureDir, agentPreset: 'standard' } });
    sessionId = (created.value && created.value.sessionId) || '';
    check('liveSessionCreated', created.ok === true && typeof sessionId === 'string' && sessionId.length > 0, {});
    const promptText = 'Please use the media tools on these local files: "' + paths.meeting + '", "' + paths.lecture + '" and "' + paths.video + '". Open each, show the overview, read and search the transcript, speakers and sound labels, and inspect a video frame.';
    const prompt = await client.rpc('session/prompt', { request: { requestId: randomUUID(), sessionId, mode: 'queue', content: [{ type: 'text', text: promptText }] } });
    check('sessionPromptAccepted', prompt.ok === true, { accepted: prompt.value && prompt.value.accepted === true });
    const ready = await waitUntil(async () => {
      const agent = await client.probe19('op=agent&sessionId=' + encodeURIComponent(sessionId));
      const events = await client.probe19('op=userEvents&sessionId=' + encodeURIComponent(sessionId));
      const userMessage = (events.events || []).find((event) => event.type === 'user/message' && event.data && event.data.source && event.data.source.kind === 'user');
      return agent.live === true && userMessage !== undefined ? { agent } : undefined;
    }, 30000, 250, 'live agent');
    check('liveAgentWithCurrentTurnUserMessage', ready !== undefined, {});
  });

  const callTool = async (name, toolArgs) => {
    const result = await client.probe19('op=tool&sessionId=' + encodeURIComponent(sessionId) + '&name=' + encodeURIComponent(name) + '&args=' + encodeURIComponent(JSON.stringify(toolArgs)));
    const inner = result.batch && result.batch.results && result.batch.results[0] && result.batch.results[0].result;
    return { ok: result.ok === true && inner !== undefined, isError: inner && inner.isError === true, value: inner && inner.value, content: (inner && inner.content) || [], text: contentText(inner && inner.content) };
  };
  const counts = async () => { const probe = await client.probe19('op=service'); return probe.status && probe.status.counts; };

  await phase('G4-open-overview', async () => {
    const openedMeeting = await callTool('media_open', { path: paths.meeting });
    const openMeeting = openedMeeting.value;
    mediaIds.meeting = openMeeting && openMeeting.mediaId;
    check('mediaOpenMeetingIsLightAndLeaksNoPath', openedMeeting.ok === true && openedMeeting.isError === false && openMeeting.ok === true && openMeeting.status === 'opened' && openMeeting.durationMs === 29860 && openMeeting.indexing.heavyAnalysis === false && JSON.stringify(openMeeting).includes(paths.meeting) === false && openedMeeting.text.includes(paths.meeting) === false, {
      durationMs: openMeeting && openMeeting.durationMs, streams: (openMeeting.streams || []).map((s) => s.kind + ':' + s.codec), coverage: (openMeeting.coverage.streams || []).map((s) => s.status), indexing: openMeeting && openMeeting.indexing,
    });
    const countsAfterOpen = await counts();
    check('mediaOpenLeavesNoSpeechJobOrRequest', countsAfterOpen.tasks === 0 && countsAfterOpen.requests === 0 && countsAfterOpen.assets === 1, { counts: countsAfterOpen });

    const overview0 = await callTool('media_overview', { mediaId: mediaIds.meeting, limit: 20 });
    const ov0 = overview0.value;
    check('overviewBeforeAnalysisReportsStructureAndUnknownSpeech', overview0.ok === true && overview0.isError === false && ov0.ok === true && (ov0.structural.items || []).length >= 1 && ov0.speechAnalysis.status !== 'analyzed' && ov0.speechCoverage.streams[0].coveredMs === 0 && /uncovered ranges remain unknown/i.test(overview0.text), {
      structuralItems: (ov0 && ov0.structural && (ov0.structural.items || []).length) || 0, speechAnalysisStatus: ov0 && ov0.speechAnalysis && ov0.speechAnalysis.status, speechCoveredMs: ov0 && ov0.speechCoverage && ov0.speechCoverage.streams[0] && ov0.speechCoverage.streams[0].coveredMs,
    });
  });

  await phase('G5-bounded-read', async () => {
    const narrow = await callTool('media_read', { mediaId: mediaIds.meeting, startMs: 0, endMs: 3800, modalities: ['speech'] });
    const nr = narrow.value;
    const narrowItems = (nr && nr.items) || [];
    const narrowText = narrowItems.map((item) => item.text).join(' ');
    check('boundedReadRunsRealWhisperTranscription', narrow.ok === true && nr.ok === true && nr.analysis.status === 'analyzed' && narrowItems.length > 0 && narrowItems.every((item) => item.kind === 'transcript' && item.basis === 'observed' && item.provenance.id === 'whisper-cpp-cuda-sidecar' && item.provenance.model === 'whisper-large-v3-turbo-q5_0') && /[\u4e00-\u9fff]/u.test(narrowText) && nr.speechCoverage.streams[0].coveredMs === 3800 && nr.delivered.coverageUnknown === false, {
      items: narrowItems.length, textChars: narrowText.length, containsCjk: /[\u4e00-\u9fff]/u.test(narrowText), coverage: nr && nr.speechCoverage && nr.speechCoverage.streams && nr.speechCoverage.streams[0] && { status: nr.speechCoverage.streams[0].status, coveredMs: nr.speechCoverage.streams[0].coveredMs, gaps: nr.speechCoverage.streams[0].gaps }, provenance: narrowItems[0] && narrowItems[0].provenance,
    });
    const narrowIds = narrowItems.map((item) => item.evidenceId);
    check('boundedReadRenderCarriesEvidenceIdsWithoutPath', narrowIds.length > 0 && narrowIds.every((id) => narrow.text.includes(id)) && narrow.text.includes(paths.meeting) === false, { evidenceIds: narrowIds.length });

    const refusal = await callTool('media_search', { mediaId: mediaIds.meeting, query: 'marketing budget', modalities: ['speech'], mode: 'lexical', limit: 5 });
    const rv = refusal.value;
    check('uncoveredSearchRefusesHonestlyWithCoverageStatement', refusal.ok === true && rv.status === 'no_hits' && (rv.hits || []).length === 0 && rv.coverageUnknown === true && /No hits in indexed scope/i.test(rv.coverageStatement) && /Coverage of the requested range is incomplete/i.test(rv.coverageStatement) && /uncovered ranges remain unknown/i.test(rv.coverageStatement) && /not evidence that nothing occurred/i.test(rv.coverageStatement), { status: rv && rv.status, coverageUnknown: rv && rv.coverageUnknown, coverageStatement: rv && rv.coverageStatement });
  });

  await phase('G6-full-transcript', async () => {
    const fullStart = Date.now();
    const confirmRead = await callTool('media_read', { mediaId: mediaIds.meeting, startMs: 0, endMs: 29860, modalities: ['speech'], confirm: true, limit: 50, maxChars: 20000 });
    const firstStatus = confirmRead.value && confirmRead.value.analysis && confirmRead.value.analysis.status;
    let fullRead = confirmRead;
    if (['analyzed', 'covered'].indexOf(firstStatus) < 0) {
      fullRead = await waitUntil(async () => {
        const polled = await callTool('media_read', { mediaId: mediaIds.meeting, startMs: 0, endMs: 29860, modalities: ['speech'], confirm: true, limit: 50, maxChars: 20000 });
        const status = polled.value && polled.value.analysis && polled.value.analysis.status;
        return ['analyzed', 'covered'].indexOf(status) >= 0 ? polled : undefined;
      }, 180000, 500, 'full speech');
    }
    const fr = fullRead && fullRead.value;
    const fullItems = (fr && fr.items) || [];
    const fullText = fullItems.map((item) => item.text).join(' ');
    evidence.phases.fullTranscript = { wallMs: Date.now() - fullStart, firstStatus, status: fr && fr.analysis && fr.analysis.status, items: fullItems.length, textChars: fullText.length };
    check('confirmedFullTranscriptionCoversWholeSpeechRange', fullRead !== undefined && fullRead.ok === true && fr.ok === true && ['analyzed', 'covered'].indexOf(fr.analysis.status) >= 0 && fr.speechCoverage.streams[0].status === 'full' && fr.speechCoverage.streams[0].coveredMs === 29860 && fullItems.length >= 4 && /deadline/i.test(fullText) && /[\u4e00-\u9fff]/u.test(fullText), evidence.phases.fullTranscript);

    const lexicalSearch = await callTool('media_search', { mediaId: mediaIds.meeting, query: 'deadline', modalities: ['speech'], mode: 'lexical', limit: 5 });
    const lv = lexicalSearch.value;
    check('lexicalSearchReturnsLocalizedEvidenceOverCoveredRange', lexicalSearch.ok === true && lv.status === 'ok' && (lv.hits || []).length >= 1 && lv.retrieval.effectiveMode === 'lexical' && lv.coverageUnknown === false && lv.hits.every((hit) => hit.evidenceId && hit.startMs < hit.endMs && typeof hit.excerpt === 'string') && lv.hits.every((hit) => lexicalSearch.text.includes(hit.evidenceId)), {
      hits: (lv && lv.hits || []).map((hit) => ({ id: hit.evidenceId, startMs: hit.startMs, endMs: hit.endMs, score: hit.score })), coverageStatement: lv && lv.coverageStatement,
    });

    const overview1 = await callTool('media_overview', { mediaId: mediaIds.meeting, limit: 20 });
    const ov1 = overview1.value;
    check('overviewShowsExistingTranscriptEvidenceAndCoverage', overview1.ok === true && ov1.speechAnalysis.status === 'covered' && ov1.speechCoverage.streams[0].status === 'full' && ov1.semantic.status === 'available' && (ov1.semantic.speech || []).length === fullItems.length, {
      speechAnalysisStatus: ov1 && ov1.speechAnalysis && ov1.speechAnalysis.status, speechCoveredMs: ov1 && ov1.speechCoverage && ov1.speechCoverage.streams[0] && ov1.speechCoverage.streams[0].coveredMs, semanticSpeech: ov1 && ov1.semantic && (ov1.semantic.speech || []).length,
    });
  });

  await phase('G7-speakers', async () => {
    const speakerStarted = Date.now();
    const speakerFirst = await callTool('media_read', { mediaId: mediaIds.meeting, startMs: 0, endMs: 29860, modalities: ['speech', 'speaker'], confirm: true, limit: 50, maxChars: 20000 });
    const speakerRead = await waitUntil(async () => {
      const polled = await callTool('media_read', { mediaId: mediaIds.meeting, startMs: 0, endMs: 29860, modalities: ['speech', 'speaker'], confirm: true, limit: 50, maxChars: 20000 });
      const analysis = polled.value && polled.value.speakerAnalysis;
      return analysis && (['analyzed', 'covered'].indexOf(analysis.status) >= 0 || analysis.degraded === true) ? polled : undefined;
    }, 240000, 500, 'speaker analysis');
    const sr = speakerRead && speakerRead.value;
    const speakerLabels = Array.from(new Set(((sr && sr.items) || []).map((item) => item.speaker && item.speaker.speakerId).filter(Boolean))).sort();
    const assigned = ((sr && sr.items) || []).filter((item) => item.speaker && item.speaker.status === 'assigned');
    evidence.phases.speakers = { wallMs: Date.now() - speakerStarted, firstStatus: speakerFirst.value && speakerFirst.value.speakerAnalysis && speakerFirst.value.speakerAnalysis.status, finalStatus: sr && sr.speakerAnalysis && sr.speakerAnalysis.status, labels: speakerLabels, assignedItems: assigned.length, degradedReason: sr && sr.speakerAnalysis && sr.speakerAnalysis.degradedReason };
    check('realDiarizationAssignsTwoAnonymousSpeakersInsideHost', sr !== undefined && ['analyzed', 'covered'].indexOf(sr.speakerAnalysis.status) >= 0 && sr.speakerAnalysis.degraded === false && speakerLabels.length >= 2 && assigned.length >= 2 && assigned.every((item) => /^SPEAKER_\d+$/u.test(item.speaker.speakerId)), evidence.phases.speakers);
    const attributedSearch = await callTool('media_search', { mediaId: mediaIds.meeting, query: 'deadline', modalities: ['speech'], mode: 'lexical', limit: 5 });
    const attributedHits = (attributedSearch.value && attributedSearch.value.hits) || [];
    const deadlineSpeaker = attributedHits.map((hit) => hit.speaker && hit.speaker.status === 'assigned' ? hit.speaker.speakerId : undefined).find((value) => typeof value === 'string');
    check('lexicalSearchHitsCarryAssignedAnonymousSpeakerAnnotation', attributedSearch.ok === true && attributedHits.length >= 1 && deadlineSpeaker !== undefined, { hits: attributedHits.length, deadlineSpeaker, annotations: attributedHits.map((hit) => hit.speaker && { status: hit.speaker.status, speakerId: hit.speaker.speakerId }) });
    if (deadlineSpeaker !== undefined) {
      const filtered = await callTool('media_search', { mediaId: mediaIds.meeting, query: 'deadline', speakerId: deadlineSpeaker, modalities: ['speech'], mode: 'lexical', limit: 5 });
      const fv = filtered.value;
      const otherSpeaker = speakerLabels.find((label) => label !== deadlineSpeaker);
      let otherHits = null;
      if (otherSpeaker !== undefined) {
        const otherFiltered = await callTool('media_search', { mediaId: mediaIds.meeting, query: 'deadline', speakerId: otherSpeaker, modalities: ['speech'], mode: 'lexical', limit: 5 });
        otherHits = ((otherFiltered.value && otherFiltered.value.hits) || []).length;
      }
      check('speakerFilteredSearchRestrictsToThatAnonymousSpeaker', filtered.ok === true && (fv.hits || []).length >= 1 && fv.hits.every((hit) => hit.speaker && hit.speaker.speakerId === deadlineSpeaker) && (otherHits === null || otherHits === 0), { speakerId: deadlineSpeaker, hits: (fv && fv.hits || []).length, hitSpeakers: (fv && fv.hits || []).map((hit) => hit.speaker && hit.speaker.speakerId), otherSpeaker, otherHits });
    } else {
      check('speakerFilteredSearchRestrictsToThatAnonymousSpeaker', false, { reason: 'the deadline hits carried no assigned speaker annotation' });
    }
    const overview2 = await callTool('media_overview', { mediaId: mediaIds.meeting, limit: 20 });
    const ov2 = overview2.value;
    check('overviewExposesSpeakerTurnsAndAlignmentEvidence', overview2.ok === true && ov2.speakerAnalysis.status === 'covered' && (ov2.semantic.speakerAlignments || []).length >= 1 && (ov2.semantic.speakers || []).length >= 2, {
      speakerAnalysisStatus: ov2 && ov2.speakerAnalysis && ov2.speakerAnalysis.status, alignments: ov2 && ov2.semantic && (ov2.semantic.speakerAlignments || []).length, speakers: ov2 && ov2.semantic && (ov2.semantic.speakers || []).length,
    });
  });

  await phase('G8-tags', async () => {
    const openedLecture = await callTool('media_open', { path: paths.lecture });
    mediaIds.lecture = openedLecture.value && openedLecture.value.mediaId;
    const tagStarted = Date.now();
    const tagFirst = await callTool('media_read', { mediaId: mediaIds.lecture, startMs: 0, endMs: 10240, modalities: ['audio_event', 'music'], confirm: true, limit: 50, maxChars: 20000 });
    const tagRead = await waitUntil(async () => {
      const polled = await callTool('media_read', { mediaId: mediaIds.lecture, startMs: 0, endMs: 10240, modalities: ['audio_event', 'music'], confirm: true, limit: 50, maxChars: 20000 });
      const analysis = polled.value && polled.value.tagAnalysis;
      return analysis && ['analyzed', 'covered'].indexOf(analysis.status) >= 0 ? polled : undefined;
    }, 180000, 500, 'tag analysis');
    const tr = tagRead && tagRead.value;
    const tagItems = ((tr && tr.items) || []).filter((item) => item.kind === 'sound_label' || item.kind === 'music_label');
    const tagTexts = tagItems.map((item) => item.text);
    evidence.phases.tags = { wallMs: Date.now() - tagStarted, firstStatus: tagFirst.value && tagFirst.value.tagAnalysis && tagFirst.value.tagAnalysis.status, finalStatus: tr && tr.tagAnalysis && tr.tagAnalysis.status, labels: tagTexts.map((text) => text.slice(0, 60)), plans: tr && tr.tagAnalysis && tr.tagAnalysis.plans && tr.tagAnalysis.plans.length };
    check('realAstTagsProduceWindowLevelLabelsAndSampledCoverage', tr !== undefined && ['analyzed', 'covered'].indexOf(tr.tagAnalysis.status) >= 0 && tagItems.length >= 1 && tagItems.every((item) => item.textType === 'summary_or_inference' && item.basis === 'inferred') && tagTexts.some((text) => /sine wave/i.test(text)) && tagTexts.some((text) => /speech/i.test(text)) && tr.tagCoverage.streams[0].status === 'full' && tr.tagCoverage.streams[0].sampled.length === 2, {
      status: tr && tr.tagAnalysis && tr.tagAnalysis.status, labels: tagTexts.map((text) => text.slice(0, 80)), sampledRows: tr && tr.tagCoverage && tr.tagCoverage.streams && tr.tagCoverage.streams[0] && tr.tagCoverage.streams[0].sampled && tr.tagCoverage.streams[0].sampled.length,
    });
    const labelSearch = await callTool('media_search', { mediaId: mediaIds.lecture, query: 'Sine wave', modalities: ['audio_event'], label: 'Sine wave', mode: 'lexical', limit: 10 });
    const labv = labelSearch.value;
    check('exactLabelFilterSearchReturnsTagEvidence', labelSearch.ok === true && labv.status === 'ok' && (labv.hits || []).length >= 1 && labv.hits.every((hit) => hit.kind === 'sound_label' || hit.kind === 'music_label'), { hits: (labv && labv.hits || []).length, label: labv && labv.hits && labv.hits[0] && labv.hits[0].kind });

    const openedVideo = await callTool('media_open', { path: paths.video });
    mediaIds.video = openedVideo.value && openedVideo.value.mediaId;
    check('mediaOpenVideoFixtureWithStreams', openedVideo.ok === true && openedVideo.value.ok === true && (openedVideo.value.streams || []).some((s) => s.kind === 'video'), { streams: openedVideo.value && (openedVideo.value.streams || []).map((s) => s.kind + ':' + s.codec) });
  });

  await phase('G9-semantic', async () => {
    const semanticStarted = Date.now();
    const semantic = await callTool('media_search', { mediaId: mediaIds.meeting, query: 'deadline', modalities: ['speech'], mode: 'semantic', limit: 5 });
    const smv = semantic.value;
    evidence.phases.semantic = { wallMs: Date.now() - semanticStarted, effectiveMode: smv && smv.retrieval && smv.retrieval.effectiveMode, degraded: smv && smv.retrieval && smv.retrieval.degraded, degradedReasons: smv && smv.retrieval && smv.retrieval.degradedReasons, hits: smv && (smv.hits || []).length };
    check('semanticSearchUsesRealLocalClapVectors', semantic.ok === true && smv.status === 'ok' && smv.retrieval.effectiveMode === 'semantic' && smv.retrieval.degraded === false && (smv.hits || []).length >= 1 && smv.hits.some((hit) => typeof hit.semanticScore === 'number' && hit.semanticScore > 0), {
      effectiveMode: smv && smv.retrieval && smv.retrieval.effectiveMode, degraded: smv && smv.retrieval && smv.retrieval.degraded, degradedReasons: smv && smv.retrieval && smv.retrieval.degradedReasons, hits: smv && (smv.hits || []).map((hit) => ({ id: hit.evidenceId, semanticScore: hit.semanticScore })), index: smv && smv.index && { state: smv.index.state, documents: smv.index.indexedDocuments },
    });
  });

  await phase('G10-inspect', async () => {
    const routeProbe = await client.probe22('op=route&sessionId=' + encodeURIComponent(sessionId));
    const route = routeProbe.route || null;
    const modelInfo = routeProbe.modelInfo || null;
    const expectedCapability = modelInfo === null || modelInfo === undefined || !Array.isArray(modelInfo.inputModalities) ? 'unknown' : (modelInfo.inputModalities.indexOf('image') >= 0 ? 'supported' : 'unsupported');
    const gated = await callTool('media_inspect', { mediaId: mediaIds.video, startMs: 0, endMs: 1200, modalities: ['frames'], fps: 1 });
    const gv = gated.value;
    const imageBlocks = contentTypes(gated.content).filter((type) => type === 'image').length;
    const supportedConsistent = expectedCapability === 'supported' && gv.imageDelivery === 'images' && (gv.frames || []).length >= 1 && imageBlocks === (gv.frames || []).length && gated.text.includes(gv.frames[0].evidenceId);
    const degradedConsistent = expectedCapability !== 'supported' && gv.imageDelivery === 'text_degraded' && (gv.frames || []).length === 0 && imageBlocks === 0 && gv.coverageUnknown === true && /text-only/i.test(gated.text);
    check('mediaInspectHonorsRealHostImageRouteGate', gated.ok === true && gated.isError === false && gv !== undefined && gv.imageCapability === expectedCapability && (supportedConsistent || degradedConsistent), { route, expectedCapability, imageCapability: gv && gv.imageCapability, imageDelivery: gv && gv.imageDelivery, frames: gv && (gv.frames || []).length, imageBlocks, contentTypes: contentTypes(gated.content) });
    const inspectArgs = { mediaId: mediaIds.video, startMs: 0, endMs: 1200, modalities: ['frames'], fps: 1, resolution: '160x90' };
    const directInspect = await client.probe22('op=inspectService&capability=supported&args=' + encodeURIComponent(JSON.stringify(inspectArgs)));
    const dv = directInspect.value;
    const dvFrames = (dv && dv.frames) || [];
    check('realHostFfmpegExtractionProducesFramesWithActualPts', directInspect.ok === true && dv.ok === true && dv.status === 'ok' && dv.imageDelivery === 'images' && dvFrames.length >= 1 && dvFrames.every((frame) => Number.isSafeInteger(frame.pts) && Number.isSafeInteger(frame.atMs) && frame.width === 160 && frame.height === 90 && /^evd_/u.test(frame.evidenceId) && /^plan_/u.test(frame.samplingPlanId)) && dv.coverageUnknown === false, {
      frames: dvFrames.map((frame) => ({ evidenceId: frame.evidenceId, pts: frame.pts, atMs: frame.atMs, size: frame.width + 'x' + frame.height })), planIds: dv && dv.planIds,
    });
    const directRepeat = await client.probe22('op=inspectService&capability=supported&args=' + encodeURIComponent(JSON.stringify(inspectArgs)));
    const drv = directRepeat.value;
    check('repeatedInspectReusesFrameEvidence', directRepeat.ok === true && drv.reused === true && (drv.frames || []).every((frame) => frame.reused === true && dvFrames.some((first) => first.evidenceId === frame.evidenceId)), { reused: drv && drv.reused, frames: drv && (drv.frames || []).length });
    const plans = await client.probe22('op=plans&mediaId=' + encodeURIComponent(mediaIds.video));
    check('frameSamplingPlanPersistedWithBudgetAndReason', plans.ok === true && (plans.value || []).some((plan) => plan.modality === 'frames' && plan.executed === true && typeof plan.budget.maxFrames === 'number' && typeof plan.reason === 'string'), { plans: (plans.value || []).length });
  });

  await phase('G11-hot-reload', async () => {
    const plugins = await client.probe19('op=plugins');
    const mediaEntry = (plugins.plugins || []).find((entry) => entry.moduleName === 'dsh-copilot-media' && entry.enabled === true);
    check('mediaPluginEntryFound', plugins.ok === true && mediaEntry !== undefined, { found: mediaEntry !== undefined });
    if (mediaEntry === undefined) return;
    const disabled = await client.probe19('op=setEnabled&id=' + encodeURIComponent(mediaEntry.entryId) + '&enabled=false');
    const afterDisable = await waitUntil(async () => {
      const t = await client.probe19('op=tools');
      const s = await client.probe19('op=service');
      return t.mediaToolCount === 0 && s.present === false ? { t, s } : undefined;
    }, 30000, 250, 'disable');
    check('hotReloadDisableRemovesToolsAndService', disabled.ok === true && afterDisable !== undefined, { mediaToolCount: afterDisable && afterDisable.t.mediaToolCount, servicePresent: afterDisable && afterDisable.s.present });
    const enabled = await client.probe19('op=setEnabled&id=' + encodeURIComponent(mediaEntry.entryId) + '&enabled=true');
    const afterEnable = await waitUntil(async () => {
      const t = await client.probe19('op=tools');
      const s = await client.probe19('op=service');
      return t.mediaToolCount === 5 && s.present === true && s.status && s.status.ready === true ? { t, s } : undefined;
    }, 30000, 250, 'enable');
    const afterEnableCounts = afterEnable && afterEnable.s && afterEnable.s.status && afterEnable.s.status.counts;
    check('hotReloadEnableRestoresToolsAndPersistedMedia', enabled.ok === true && afterEnable !== undefined && afterEnableCounts.assets === 3 && afterEnableCounts.evidence > 0, { counts: afterEnableCounts });
  });

  await phase('G12-settings', async () => {
    const beforeStatus = await client.rpc('copilotMedia/status');
    const installedBefore = beforeStatus.ok === true && beforeStatus.value.artifacts ? beforeStatus.value.artifacts.filter((artifact) => artifact.state === 'installed').length : 0;
    const downloadStart = await client.rpc('copilotMedia/downloadArtifact', { artifactId: SMALL_ARTIFACT_ID, confirmed: true });
    const installed = await waitUntil(async () => {
      const response = await client.rpc('copilotMedia/status');
      const current = response.ok === true ? response.value : undefined;
      const entry = current && (current.downloads || []).find((item) => item.artifactId === SMALL_ARTIFACT_ID);
      return entry && (entry.state === 'installed' || entry.state === 'failed' || entry.state === 'cancelled') ? { entry, status: current } : undefined;
    }, 180000, 250, 'artifact download');
    const installedFile = join(home, 'data', 'dsh-copilot-media', 'artifacts', 'component', SMALL_ARTIFACT_ID, 'segmentation-3.0.onnx');
    const installedSha = existsSync(installedFile) ? sha256File(installedFile) : null;
    check('settingsDownloadInstallsPinnedArtifactWithVerifiedSha256', downloadStart.ok === true && installed !== undefined && installed.entry.state === 'installed' && installedSha === SMALL_SHA && fileBytes(installedFile) === SMALL_BYTES, {
      state: installed && installed.entry.state, actualSha256: installedSha, expectedSha256: SMALL_SHA, actualBytes: existsSync(installedFile) ? fileBytes(installedFile) : null,
    });
    const tierResponse = await client.rpc('copilotMedia/selectTier', { tierId: 'light' });
    const runtimeResponse = await client.rpc('copilotMedia/selectRuntime', { runtimeId: 'whisper-cpp-cpu-unverified' });
    const afterSwitch = await client.rpc('copilotMedia/status');
    const afterSwitchValue = afterSwitch.ok === true ? afterSwitch.value : undefined;
    check('settingsTierAndRuntimeSwitchAreHostValidatedWithoutSilentDownload', tierResponse.ok === true && runtimeResponse.ok === true && afterSwitchValue.models.selectedTier === 'light' && (afterSwitchValue.artifacts || []).filter((artifact) => artifact.state === 'installed').length === installedBefore + 1, {
      selectedTier: afterSwitchValue && afterSwitchValue.models && afterSwitchValue.models.selectedTier, installed: afterSwitchValue && (afterSwitchValue.artifacts || []).filter((artifact) => artifact.state === 'installed').length,
    });
    const badTier = await client.rpc('copilotMedia/selectTier', { tierId: 'https://example.invalid/tier' });
    check('settingsRejectsArbitraryTierId', badTier.ok === false && typeof responseCode(badTier) === 'string', { code: responseCode(badTier) });
    const removeResponse = await client.rpc('copilotMedia/removeArtifact', { artifactId: SMALL_ARTIFACT_ID });
    const afterCleanup = removeResponse.ok === true ? removeResponse.value : undefined;
    const meetingHashAfter = sha256File(paths.meeting);
    check('settingsCleanupRemovesOnlyPluginOwnedArtifact', removeResponse.ok === true && (afterCleanup.artifacts || []).find((artifact) => artifact.id === SMALL_ARTIFACT_ID).state === 'not_installed' && !existsSync(join(home, 'data', 'dsh-copilot-media', 'artifacts', 'component', SMALL_ARTIFACT_ID)) && meetingHashAfter === fixtureHashes.meeting && existsSync(memorySentinel) && existsSync(join(home, 'data', 'dsh-copilot-media', 'media.sqlite')), {
      artifactState: afterCleanup && (afterCleanup.artifacts || []).find((artifact) => artifact.id === SMALL_ARTIFACT_ID) && afterCleanup.artifacts.find((artifact) => artifact.id === SMALL_ARTIFACT_ID).state, mediaFileUnchanged: meetingHashAfter === fixtureHashes.meeting, memorySentinelExists: existsSync(memorySentinel),
    });
  });

  await phase('G13-cleanup', async () => {
    const purgeVideo = await client.probe19('op=retention&action=purge&mediaId=' + encodeURIComponent(mediaIds.video));
    const receipt = purgeVideo.value;
    check('explicitPurgeCascadesWithBoundaryAndAudit', purgeVideo.ok === true && receipt.status === 'completed' && receipt.removed.assets === 1 && receipt.removed.evidence > 0 && receipt.boundary.originalMediaTouched === false && receipt.boundary.memoryTouched === false && typeof receipt.auditId === 'string', { removed: receipt && receipt.removed, boundary: receipt && receipt.boundary });
    await delay(TTL_MS + 1500);
    const maintenance = await client.probe19('op=retention&action=runMaintenance');
    const run = maintenance.value;
    check('ttlMaintenancePurgesExpiredMediaAssets', maintenance.ok === true && run.outcome === 'completed' && run.trigger === 'manual' && run.ttlMs === TTL_MS && (run.expiredAssetIds || []).length === 2 && (run.purged || []).length === 2, { outcome: run && run.outcome, ttlMs: run && run.ttlMs, expiredAssets: run && (run.expiredAssetIds || []).length, purged: run && (run.purged || []).length, failed: run && (run.failed || []).length });
    const audits = await client.probe19('op=retention&action=listAudit');
    const auditJson = JSON.stringify(audits.value || null);
    const originalsUnchanged = sha256File(paths.meeting) === fixtureHashes.meeting && sha256File(paths.lecture) === fixtureHashes.lecture;
    check('cleanupAuditIsContentFreeAndOriginalFilesSurvive', audits.ok === true && (audits.value || []).length === 3 && auditJson.includes(paths.meeting) === false && auditJson.includes(home) === false && originalsUnchanged && existsSync(memorySentinel), { auditRows: (audits.value || []).length, originalsUnchanged });
    const countsAfterCleanup = await counts();
    check('countsZeroAfterTtlCleanupAndConsistencyHealthy', countsAfterCleanup.assets === 0 && countsAfterCleanup.evidence === 0 && countsAfterCleanup.coverage === 0, { counts: countsAfterCleanup });
  });

  await phase('G14-uninstall', async () => {
    const whisperBefore = processCount('whisper-cli.exe');
    const ffmpegBefore = processCount('ffmpeg.exe');
    await host.stop();
    host = undefined;
    const removed = await runDsh(['plugin', '--profile', 'clean', 'remove', 'dsh-copilot']);
    const dumpAfterRemove = await runDsh(['--profile', 'clean', '--dump-config']);
    const afterRemoveText = dumpAfterRemove.stdout;
    check('uninstallRemovesBundleRows', removed.status === 0 && dumpAfterRemove.status === 0 && /- id: dsh-copilot-media\r?\n\s+name: dsh-copilot-media/u.test(afterRemoveText) === false && /- id: dsh-copilot\r?\n\s+name: dsh-copilot\r?\n/u.test(afterRemoveText) === false, { removeExitStatus: removed.status });

    host = await startHost(join(home, 'accept-host-after-uninstall.log'));
    client = makeClient(host.entryUrl);
    await client.authenticate();
    const toolsAfter = await client.probe19('op=tools');
    const svcAfter = await client.probe19('op=service');
    const statusAfter = await client.rpc('copilotMedia/status');
    check('hostBootsAfterUninstallWithoutMediaRegistrations', toolsAfter.mediaToolCount === 0 && svcAfter.present === false && statusAfter.ok !== true, { mediaToolCount: toolsAfter.mediaToolCount, servicePresent: svcAfter.present, statusRpcOk: statusAfter.ok });
    await host.stop();
    host = undefined;
    await delay(1000);
    const whisperAfter = processCount('whisper-cli.exe');
    const ffmpegAfter = processCount('ffmpeg.exe');
    evidence.cleanup = { whisperBefore, whisperAfter, ffmpegBefore, ffmpegAfter, gpuLockReleased: !existsSync(gpuLockDir), hostsStopped: activeHosts.size === 0 };
    check('noResidualWhisperOrFfmpegProcessesAndGpuLockReleased', (whisperAfter || 0) <= (whisperBefore || 0) && (ffmpegAfter || 0) <= (ffmpegBefore || 0) && !existsSync(gpuLockDir) && activeHosts.size === 0, evidence.cleanup);
  });

  evidence.status = evidence.failures.length === 0 ? 'passed' : 'failed';
} catch (error) {
  evidence.status = 'failed';
  evidence.error = sanitizeError(error);
  evidence.failures.push('acceptance-error');
  console.error(error && error.stack ? error.stack : error);
} finally {
  for (const active of Array.from(activeHosts)) { try { await active.stop(); } catch { /* best effort */ } }
  evidence.groups = groups;
  evidence.finishedAt = new Date().toISOString();
  evidence.passed = evidence.failures.length === 0 && evidence.status === 'passed';
  evidence.checkCount = Object.keys(evidence.checks).length;
  evidence.failureCount = evidence.failures.length;
  const serialized = JSON.stringify(evidence);
  const forbidden = [home, paths.meeting, paths.lecture, paths.video, client && client.secretValues ? client.secretValues[0] : '', client && client.secretValues ? client.secretValues[1] : '', whisperCli, whisperModel, gpuLockDir, sherpaRoot, tagModelsDir, embeddingCacheDir].filter((value) => typeof value === 'string' && value.length >= 6);
  evidence.privacy = { contentFree: forbidden.every((value) => !serialized.includes(value)), forbiddenValueCount: forbidden.length };
  mkdirSync(dirname(reportPath), { recursive: true });
  writeFileSync(reportPath, JSON.stringify(evidence, null, 2) + '\n');
  console.log('real DSH v1 acceptance: ' + (evidence.passed ? 'PASSED' : 'FAILED') + ' checks=' + evidence.checkCount + ' failures=' + evidence.failures.join(','));
  console.log('evidence: ' + reportPath);
  process.exitCode = evidence.passed ? 0 : 1;
}
