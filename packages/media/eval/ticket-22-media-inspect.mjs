#!/usr/bin/env node
/**
 * Real DSH clean-profile acceptance for issue #22 (media_inspect: sampling plan, real ffmpeg frame extraction, crop/scale, image routing gate).
 * Manual/opt-in, not part of the offline node:test suite. It boots the installed DSH host on an isolated clean profile,
 * calls the real five tools through ctx.tools.execute with a live Agent, records the real host model route and its
 * resolveModelInfo inputModalities, and additionally calls the public MediaService seam with imageCapability=supported
 * to validate real ffmpeg extraction inside the Host process regardless of the clean profile route capability.
 *
 * Usage: node packages/media/eval/ticket-22-media-inspect.mjs [--home <isolated dir>] [--report <json path>]
 */
import { spawn, execFileSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeFileSync} from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../../..');
const args = process.argv.slice(2);
function argValue(flag, fallback) { const index = args.indexOf(flag); return index >= 0 && args[index + 1] !== undefined ? args[index + 1] : fallback; }
const home = resolve(argValue('--home', join(homedir(), '.dsh', 'media-acceptance', 'ticket-22-media-inspect')));
const reportPath = resolve(argValue('--report', join(repoRoot, 'docs', 'implementation', 'media', 'ticket-22-media-inspect-evidence.json')));
if (!/[\\/]media-acceptance[\\/]ticket-22-media-inspect$/u.test(home)) throw new Error('refusing to use an isolated home outside ~/.dsh/media-acceptance/ticket-22-media-inspect');

const installRoot = process.env.DSH_INSTALL_ROOT || 'D:\\DeepSeek Harness';
const dshExe = join(installRoot, 'DeepSeek Harness.exe');
const dshCli = join(installRoot, 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js');
if (!existsSync(dshExe)) throw new Error('DSH installation not found; set DSH_INSTALL_ROOT');
for (const tool of ['ffmpeg', 'ffprobe']) {
  if (execFileSync(tool, ['-version'], { encoding: 'utf8', windowsHide: true }).length < 10) throw new Error(tool + ' is unavailable');
}

const evidence = {
  schemaVersion: 1, ticket: 22, spec: 16, kind: 'dsh-copilot-media-inspect-acceptance', status: 'running',
  startedAt: new Date().toISOString(),
  environment: { platform: process.platform, arch: process.arch, shellNode: process.version, profile: 'clean', isolatedHome: true, generatedBy: 'packages/media/eval/ticket-22-media-inspect.mjs', modelInference: 'none', networkUsed: false, ffmpeg: true },
  checks: {}, failures: [], privacy: { contentFree: true },
};
function check(name, condition, detail = {}) {
  evidence.checks[name] = { passed: condition === true, ...detail };
  if (condition !== true) evidence.failures.push(name);
  console.log((condition === true ? 'PASS ' : 'FAIL ') + name);
  return condition === true;
}
function runDsh(dshArgs, timeoutMs = 180_000) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(dshExe, ['--expose-internals', dshCli, ...dshArgs], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', DSH_HOME: home }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = '';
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
  const deadline = Date.now() + 30_000; let log = '';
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
  const url = new URL(entryUrl); let cookie = '';
  async function authenticate() {
    const response = await fetch(url.origin + '/?token=' + encodeURIComponent(url.searchParams.get('token') ?? ''), { redirect: 'manual' });
    cookie = (response.headers.get('set-cookie') || '').split(';')[0];
    if (!cookie) throw new Error('no auth cookie from DSH host');
  }
  async function rpc(endpoint, rpcArgs = {}) {
    const response = await fetch(url.origin + '/api/' + endpoint, { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify({ type: 'client-request', rpcId: randomUUID(), method: endpoint, payload: { args: rpcArgs } }) });
    const text = await response.text();
    try { const json = JSON.parse(text); return json.result ?? { ok: false, httpStatus: response.status, error: { code: 'missing-rpc-result' } }; } catch { return { ok: false, httpStatus: response.status, error: { code: 'http-non-json', message: text.slice(0, 120) } }; }
  }
  async function probe(query) {
    const response = await fetch(url.origin + '/api/t22-probe?' + query, { headers: { cookie } });
    const text = await response.text();
    try { return JSON.parse(text); } catch { return { ok: false, httpStatus: response.status, raw: text.slice(0, 200) }; }
  }
  async function html() { const response = await fetch(url.origin + '/', { headers: { cookie } }); return await response.text(); }
  return { authenticate, rpc, probe, html, origin: url.origin, token: url.searchParams.get('token') };
}
function contentText(content) { if (!Array.isArray(content)) return ''; return content.map((block) => (block && typeof block.text === 'string' ? block.text : '')).join('\n'); }
function contentTypes(content) { return Array.isArray(content) ? content.map((block) => block && block.type === 'image' ? 'image' : (block && block.type) || 'unknown') : []; }
function imageBlocks(content) { return Array.isArray(content) ? content.filter((block) => block && block.type === 'image') : []; }
function processCount(imageName) {
  try { const out = execFileSync('tasklist.exe', ['/FI', 'IMAGENAME eq ' + imageName, '/FO', 'CSV', '/NH'], { encoding: 'utf8', timeout: 5000, windowsHide: true }); return out.split(/\r?\n/u).filter((line) => line.toLowerCase().includes(imageName.toLowerCase())).length; } catch { return null; }
}
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(operation, timeoutMs = 20_000, intervalMs = 250) {
  const deadline = Date.now() + timeoutMs; let last;
  while (Date.now() < deadline) { try { last = await operation(); if (last) return last; } catch { /* retry */ } await delay(intervalMs); }
  return last;
}
function capabilityFromModelInfo(modelInfo) {
  if (modelInfo === null || modelInfo === undefined || !Array.isArray(modelInfo.inputModalities)) return 'unknown';
  return modelInfo.inputModalities.includes('image') ? 'supported' : 'unsupported';
}

let host; let client; let fixturePath = '';
const ffmpegBefore = processCount('ffmpeg.exe'); const ffprobeBefore = processCount('ffprobe.exe');
try {
  if (existsSync(home)) rmSync(home, { recursive: true, force: true });
  mkdirSync(home, { recursive: true });
  const fixtureDir = join(home, 'fixture'); mkdirSync(fixtureDir, { recursive: true });
  fixturePath = join(fixtureDir, 't22-deterministic-video.mp4');
  execFileSync('ffmpeg', ['-hide_banner', '-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=10:duration=1.6', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=16000:duration=1.6', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', fixturePath], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const fixtureBytes = readFileSync(fixturePath);
  const probeJson = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', fixturePath], { encoding: 'utf8', windowsHide: true }));
  evidence.fixture = { bytes: statSync(fixturePath).size, sha256: createHash('sha256').update(fixtureBytes).digest('hex'), durationMs: Math.round(Number(probeJson.format.duration) * 1000), container: probeJson.format.format_name, streams: (probeJson.streams || []).map((s) => ({ kind: s.codec_type, codec: s.codec_name, timeBase: s.time_base, startPts: s.start_pts, avgFrameRate: s.avg_frame_rate, rFrameRate: s.r_frame_rate, width: s.width ?? null, height: s.height ?? null })), kind: 'generated deterministic 1.6s testsrc2 320x180@10fps + sine AAC fixture (ffmpeg 9.0.1)' };

  const init = await runDsh(['--profile', 'clean', '--from-default-profile', 'web', '--dump-config']);
  check('cleanProfileInitialized', init.status === 0, { exitStatus: init.status });
  const added = await runDsh(['plugin', '--profile', 'clean', 'add', repoRoot]);
  check('rootBundleInstalled', added.status === 0, { exitStatus: added.status, package: 'dsh-copilot' });
  const probePluginDir = join(here, 'support', 't22-probe-plugin');
  const probeAdded = await runDsh(['plugin', '--profile', 'clean', 'add', probePluginDir]);
  check('validationProbePluginInstalled', probeAdded.status === 0, { exitStatus: probeAdded.status, kind: 'validation-only' });
  const profileDir = join(home, 'profiles', 'clean'); const profilePatchPath = join(profileDir, 'cordis.patch.yml');
  const originalPatch = existsSync(profilePatchPath) ? readFileSync(profilePatchPath, 'utf8') : '';
  const comments = originalPatch.split(/\r?\n/u).filter((line) => line.startsWith('#')).join('\n');
  writeFileSync(profilePatchPath, comments + '\n' + '- insert:\n    - id: t22-media-probe\n      name: t22-media-probe\n      config: {}\n');
  const dump = await runDsh(['--profile', 'clean', '--dump-config']);
  check('composedProfileHasIndependentMediaRow', dump.status === 0 && /- id: dsh-copilot-media\r?\n\s+name: dsh-copilot-media\r?\n/u.test(dump.stdout), {});

  host = await startHost(join(home, 'accept-host.log'), { DSH_MEDIA_WHISPER_CLI: '', DSH_MEDIA_WHISPER_MODEL: '' });
  client = makeClient(host.entryUrl); await client.authenticate();
  check('realHostBooted', true);
  const tools = await client.probe('op=tools');
  const expectedTools = ['media_inspect', 'media_open', 'media_overview', 'media_read', 'media_search'];
  const toolNames = (tools.mediaTools ?? []).map((tool) => tool.name).sort();
  check('exactlyFiveMediaToolsRegistered', tools.ok === true && tools.mediaToolCount === 5 && JSON.stringify(toolNames) === JSON.stringify(expectedTools), { mediaToolCount: tools.mediaToolCount, toolNames, hostModes: Object.fromEntries((tools.mediaTools ?? []).map((t) => [t.name, t.host])), concurrency: Object.fromEntries((tools.mediaTools ?? []).map((t) => [t.name, t.concurrency])) });
  check('toolConcurrencyDeclarationIsHonest', (tools.mediaTools ?? []).every((tool) => tool.host === 'independent' && tool.concurrency === (tool.name === 'media_search')), { inspectConcurrency: (tools.mediaTools ?? []).find((tool) => tool.name === 'media_inspect')?.concurrency });
  const serviceProbe = await client.probe('op=service');
  check('mediaServiceReadyWithInspectFeature', serviceProbe.ok === true && serviceProbe.present === true && serviceProbe.status?.ready === true && serviceProbe.status?.schemaVersion === 3 && serviceProbe.status?.features?.toolsRegistered === true && serviceProbe.status?.features?.inspect === true && serviceProbe.status?.features?.read === true, { ready: serviceProbe.status?.ready, schemaVersion: serviceProbe.status?.schemaVersion, features: serviceProbe.status?.features, counts: serviceProbe.status?.counts });
  const statusRpc = await client.rpc('copilotMedia/status'); const statusValue = statusRpc.ok === true ? statusRpc.value : undefined;
  check('runtimeStatusShowsFrameInspectionCapability', statusValue?.capabilities?.frameInspection === true, { capabilities: statusValue?.capabilities ?? null, speechConfigured: statusValue?.speech?.configured ?? null });
  const bootHtml = await client.html(); check('settingsClientModuleInBootHtml', bootHtml.includes('dsh-copilot-media'), { htmlBytes: bootHtml.length });

  const created = await client.rpc('session/create', { request: { cwd: fixtureDir, agentPreset: 'standard' } });
  const sessionId = created.value?.sessionId;
  check('liveSessionCreated', created.ok === true && typeof sessionId === 'string' && sessionId.length > 0, {});
  if (typeof sessionId !== 'string' || sessionId.length === 0) throw new Error('live session was not created');
  const promptText = 'Please inspect frames of "' + fixturePath + '" with the media tools, request frames at 2 fps around the first second and crop a region.';
  const prompt = await client.rpc('session/prompt', { request: { requestId: randomUUID(), sessionId, mode: 'queue', content: [{ type: 'text', text: promptText }] } });
  check('sessionPromptAccepted', prompt.ok === true, { accepted: prompt.value?.accepted === true });
  const ready = await waitFor(async () => {
    const agent = await client.probe('op=agent&sessionId=' + encodeURIComponent(sessionId));
    const events = await client.probe('op=userEvents&sessionId=' + encodeURIComponent(sessionId));
    const userMessage = (events.events ?? []).find((event) => event.type === 'user/message' && event.data?.source?.kind === 'user');
    return agent.live === true && userMessage !== undefined ? { agent, userMessage } : undefined;
  }, 30_000);
  check('liveAgentWithCurrentUserMessage', ready !== undefined, { live: ready !== undefined });
  const routeProbe = await client.probe('op=route&sessionId=' + encodeURIComponent(sessionId));
  const route = routeProbe.route ?? null;
  const routeModelInfo = routeProbe.modelInfo ?? null;
  const expectedCapability = capabilityFromModelInfo(routeModelInfo);
  evidence.realHostRouting = { route, modelInfo: routeModelInfo, infoError: routeProbe.infoError ?? null, expectedCapability, carriers: routeProbe.carriers ?? null };
  check('realHostRouteResolvedThroughPublicLlmApi', routeProbe.ok === true && route !== null && routeModelInfo !== null, { route, inputModalities: routeModelInfo?.inputModalities ?? null, infoError: routeProbe.infoError ?? null, expectedCapability });

  const callTool = async (name, toolArgs) => {
    const result = await client.probe('op=tool&sessionId=' + encodeURIComponent(sessionId) + '&name=' + encodeURIComponent(name) + '&args=' + encodeURIComponent(JSON.stringify(toolArgs)));
    const inner = result.batch?.results?.[0]?.result;
    return { ok: result.ok === true && inner !== undefined, isError: inner?.isError === true, value: inner?.value, content: inner?.content ?? [], text: contentText(inner?.content), types: contentTypes(inner?.content) };
  };
  const counts = async () => { const probe = await client.probe('op=service'); return probe.status?.counts; };
  const opened = await callTool('media_open', { path: fixturePath }); const openValue = opened.value;
  const openOk = opened.ok === true && opened.isError === false && openValue?.ok === true && openValue.status === 'opened' && openValue.durationMs >= 1400 && openValue.durationMs <= 1800 && openValue.streams?.some((s) => s.kind === 'video') && openValue.streams?.some((s) => s.kind === 'audio') && openValue.indexing?.heavyAnalysis === false;
  check('mediaOpenRealVideoFixture', openOk, { durationMs: openValue?.durationMs, streamKinds: (openValue?.streams ?? []).map((s) => s.kind), video: (openValue?.streams ?? []).filter((s) => s.kind === 'video').map((s) => ({ codec: s.codec, width: s.width, height: s.height, timeBase: s.timeBase?.raw, startPts: s.startPts, originMs: s.originMs, avgFrameRate: s.avgFrameRate, rFrameRate: s.rFrameRate, vfr: s.vfr })), analysisRuns: (openValue?.analysis?.runs ?? []).map((run) => ({ id: run.analyzerId, status: run.status, evidenceCount: run.evidenceCount })), coverage: (openValue?.coverage?.streams ?? []).map((s) => ({ kind: s.streamKind, status: s.status, coveredMs: s.coveredMs })) });
  check('mediaOpenLeaksNoPath', openOk && JSON.stringify(openValue ?? {}).includes(fixturePath) === false && opened.text.includes(fixturePath) === false, {});
  let mediaId; if (openOk && typeof openValue?.mediaId === 'string') mediaId = openValue.mediaId;
  if (mediaId === undefined) throw new Error('media_open did not return a mediaId');
  const countsAfterOpen = await counts();
  check('mediaOpenLeavesNoInspectRequestOrSpeechJob', countsAfterOpen?.tasks === 0 && countsAfterOpen?.requests === 0, { counts: countsAfterOpen });

  // 1. Real host tool media_inspect: gated exactly by the real model route capability read above.
  const toolFramesArgs = { mediaId, startMs: 300, endMs: 1300, modalities: ['frames'], fps: 2, crop: { x: 40, y: 20, width: 160, height: 90 }, resolution: '80x45' };
  const gated = await callTool('media_inspect', toolFramesArgs); const gv = gated.value;
  const gatedImages = imageBlocks(gated.content);
  const gatedIds = (gv?.frames ?? []).map((frame) => frame.evidenceId);
  const gatedCaptionOk = gatedIds.every((id) => gated.text.includes(id)) && (gv?.frames ?? []).every((frame) => gated.text.includes(String(frame.atMs)));
  const gateSanity = gated.ok === true && gated.isError === false && gv?.ok === true && gv?.tool === 'media_inspect' && gv?.imageCapability === expectedCapability && JSON.stringify(gv ?? {}).includes(fixturePath) === false && gated.text.includes(fixturePath) === false;
  check('mediaInspectGatedByRealHostModelRoute', gateSanity, { expectedCapability, resultImageCapability: gv?.imageCapability, status: gv?.status, imageDelivery: gv?.imageDelivery, imageCapabilityRequested: gv?.requested?.imageCapability, contentTypes: gated.types });
  if (expectedCapability === 'supported') {
    check('supportedRouteReturnsHostImageBlocksWithTimeAndEvidenceIds', gated.isError === false && gv?.status === 'ok' && gv?.imageDelivery === 'images' && gv?.coverageUnknown === false && gv?.frames?.length === 2 && gatedImages.length === 2 && gatedImages.every((block) => typeof block.attachment?.attachmentId === 'string' && typeof block.attachment?.width === 'number') && gatedCaptionOk && (gv?.frames ?? []).every((frame) => frame.hostImage?.attachmentId && gatedImages.some((block) => block.attachment.attachmentId === frame.hostImage.attachmentId)), { frameCount: gv?.frames?.length ?? 0, imageBlockCount: gatedImages.length, frameTimes: (gv?.frames ?? []).map((f) => f.atMs), framePts: (gv?.frames ?? []).map((f) => f.pts), frameSize: (gv?.frames ?? []).map((f) => [f.width, f.height]), evidenceIds: gatedIds, captionHasTimeAndId: gatedCaptionOk, status: gv?.status, imageDelivery: gv?.imageDelivery, coverageUnknown: gv?.coverageUnknown, planIds: gv?.planIds, requested: gv?.requested, delivered: gv?.delivered ? { modalities: gv.delivered.modalities, intervals: gv.delivered.intervals, fps: gv.delivered.fps, width: gv.delivered.width, height: gv.delivered.height, crop: gv.delivered.crop, coverageUnknown: gv.delivered.coverageUnknown, missingCount: gv.delivered.missing?.length ?? null } : null });
  } else {
    check('unsupportedOrUnknownRouteReturnsExplicitTextDegradationWithoutImageBlocks', gv?.status === 'gap' && gv?.imageDelivery === 'text_degraded' && gv?.coverageUnknown === true && (gv?.frames?.length ?? 0) === 0 && gatedImages.length === 0 && gated.types.every((type) => type === 'text') && /does not accept image input|could not be determined/.test(gv?.notes?.join(' ') ?? '') && /explicit text-only degradation/.test(gv?.notes?.join(' ') ?? '') && /no image placeholder and no substitute vision or OCR model/.test(gated.text), { status: gv?.status, imageDelivery: gv?.imageDelivery, coverageUnknown: gv?.coverageUnknown, frameCount: gv?.frames?.length ?? 0, imageBlockCount: gatedImages.length, contentTypes: gated.types, notes: gv?.notes ?? [] });
  }
  const gatedRepeat = await callTool('media_inspect', toolFramesArgs); const gr = gatedRepeat.value;
  check('identicalToolInspectIsMarkedReuseWithoutNewEvidenceOrCoverage', gatedRepeat.ok === true && gatedRepeat.isError === false && gr?.reused === true && typeof gr?.reusedFromRequestId === 'string' && gr?.evidenceIds === undefined && (expectedCapability !== 'supported' || ((gr?.frames ?? []).length === (gv?.frames ?? []).length && (gr?.frames ?? []).every((frame) => frame.reused === true && gatedIds.includes(frame.evidenceId)))), { reused: gr?.reused, reusedFromRequestIdPresent: typeof gr?.reusedFromRequestId === 'string', frameCount: gr?.frames?.length ?? 0, imageBlockCount: imageBlocks(gatedRepeat.content).length, status: gr?.status });

  // 2. Real ffmpeg extraction through the public MediaService seam with imageCapability=supported (this bypasses only the host route capability; it is not the gated tool result).
  const directArgs = { mediaId, startMs: 0, endMs: 1200, modalities: ['frames'], fps: 1, resolution: '160x90', crop: { x: 0, y: 0, width: 320, height: 180 } };
  const countsBeforeDirect = await counts();
  const direct1Probe = await client.probe('op=inspectService&capability=supported&args=' + encodeURIComponent(JSON.stringify(directArgs)));
  const d1 = direct1Probe.value; const d1Ids = (d1?.frames ?? []).map((f) => f.evidenceId);
  check('realHostFfmpegExtractionViaServiceSeamProducesFramesWithActualPtsAndEvidence', direct1Probe.ok === true && d1?.ok === true && d1?.status === 'ok' && d1?.imageDelivery === 'images' && d1?.frames?.length === 2 && d1?.delivered?.width === 160 && d1?.delivered?.height === 90 && d1?.coverageUnknown === false && d1?.frames?.every((f) => Number.isSafeInteger(f.pts) && Number.isSafeInteger(f.atMs) && f.width === 160 && f.height === 90 && f.mediaType === 'image/jpeg' && /^evd_/.test(f.evidenceId) && /^plan_/.test(f.samplingPlanId) && f.atMs >= 0 && f.atMs < 1200), { frameCount: d1?.frames?.length ?? 0, frameTimes: (d1?.frames ?? []).map((f) => f.atMs), framePts: (d1?.frames ?? []).map((f) => f.pts), frameSizes: (d1?.frames ?? []).map((f) => [f.width, f.height]), mediaTypes: (d1?.frames ?? []).map((f) => f.mediaType), evidenceIds: d1Ids, requested: d1?.requested, deliveredSummary: d1?.delivered ? { modalities: d1.delivered.modalities, intervals: d1.delivered.intervals, fps: d1.delivered.fps, width: d1.delivered.width, height: d1.delivered.height, crop: d1.delivered.crop, coverageUnknown: d1.delivered.coverageUnknown, missing: d1.delivered.missing } : null, planIds: d1?.planIds, countsBeforeDirect });
  const countsAfterDirect1 = await counts();
  check('directInspectAddsFrameEvidenceAndSampledCoverageRecords', direct1Probe.ok === true && countsAfterDirect1?.requests === (countsBeforeDirect?.requests ?? 0) + 1 && countsAfterDirect1?.evidence > (countsBeforeDirect?.evidence ?? 0) && countsAfterDirect1?.coverage > (countsBeforeDirect?.coverage ?? 0), { countsBeforeDirect, countsAfterDirect1 });
  const direct2Probe = await client.probe('op=inspectService&capability=supported&args=' + encodeURIComponent(JSON.stringify(directArgs))); const d2 = direct2Probe.value; const countsAfterDirect2 = await counts();
  check('identicalDirectInspectReusesCacheAndEvidence', direct2Probe.ok === true && d2?.ok === true && d2?.reused === true && typeof d2?.reusedFromRequestId === 'string' && (d2?.frames ?? []).length === 2 && (d2?.frames ?? []).every((f) => f.reused === true && d1Ids.includes(f.evidenceId)) && countsAfterDirect2?.evidence === countsAfterDirect1?.evidence && countsAfterDirect2?.coverage === countsAfterDirect1?.coverage && countsAfterDirect2?.requests === (countsAfterDirect1?.requests ?? 0) + 1, { reused: d2?.reused, reusedFromRequestIdPresent: typeof d2?.reusedFromRequestId === 'string', evidenceIdsSame: (d2?.frames ?? []).every((f) => d1Ids.includes(f.evidenceId)), countsAfterDirect1, countsAfterDirect2 });
  const changedArgs = { ...directArgs, endMs: 600, fps: 2 };
  const changedProbe = await client.probe('op=inspectService&capability=supported&args=' + encodeURIComponent(JSON.stringify(changedArgs))); const changed = changedProbe.value; const countsAfterChanged = await counts();
  check('changedInspectParamsReextractAndCreateNewEvidence', changedProbe.ok === true && changed?.ok === true && changed?.reused === false && changed?.delivered?.fps === 2 && changed?.frames?.length === 2 && changed?.frames?.every((f) => !d1Ids.includes(f.evidenceId)) && countsAfterChanged?.evidence > countsAfterDirect2?.evidence && countsAfterChanged?.coverage > countsAfterDirect2?.coverage, { reused: changed?.reused, deliveredFps: changed?.delivered?.fps, frameCount: changed?.frames?.length ?? 0, newEvidenceIds: (changed?.frames ?? []).map((f) => f.evidenceId), countsAfterDirect2, countsAfterChanged });
  const plansProbe = await client.probe('op=plans&mediaId=' + encodeURIComponent(mediaId));
  const plans = plansProbe.value ?? [];
  const framePlans = plans.filter((plan) => plan.modality === 'frames');
  const executedFramePlan = framePlans.find((plan) => plan.executed === true && plan.fps === 1 && plan.width === 160 && plan.height === 90 && plan.window?.endMs === 1200);
  check('realSamplingPlansPersistedWithWindowFpsSizeCropBudgetAndReason', plansProbe.ok === true && framePlans.length >= 2 && executedFramePlan && executedFramePlan.window?.startMs === 0 && executedFramePlan.window?.endMs === 1200 && executedFramePlan.fps === 1 && executedFramePlan.width === 160 && executedFramePlan.height === 90 && executedFramePlan.crop?.width === 320 && executedFramePlan.crop?.height === 180 && typeof executedFramePlan.budget?.maxFrames === 'number' && typeof executedFramePlan.reason === 'string' && /^[0-9a-f]{64}$/.test(executedFramePlan.paramsHash ?? ''), { planCount: plans.length, framePlanCount: framePlans.length, executedFramePlan: executedFramePlan ? { window: executedFramePlan.window, fps: executedFramePlan.fps, width: executedFramePlan.width, height: executedFramePlan.height, crop: executedFramePlan.crop, budget: executedFramePlan.budget, reason: executedFramePlan.reason, executed: executedFramePlan.executed, paramsHash: executedFramePlan.paramsHash } : null, audioPlanPresent: plans.some((plan) => plan.modality === 'audio') });
  const requestsProbe = await client.probe('op=requests&mediaId=' + encodeURIComponent(mediaId)); const requestRows = requestsProbe.value ?? [];
  const inspectRequests = requestRows.filter((row) => row.tool === 'media_inspect');
  const deliveredRequest = inspectRequests.find((row) => row.status === 'delivered' && row.reused === false && row.requested?.range?.endMs === 1200 && row.requested?.fps === 1 && row.requested?.resolution === '160x90');
  check('realInspectRequestRecordsNormalizeRequestedDeliveredAndReuse', requestsProbe.ok === true && inspectRequests.length >= 5 && deliveredRequest && deliveredRequest.requested?.range?.startMs === 0 && deliveredRequest.requested?.range?.endMs === 1200 && deliveredRequest.requested?.resolution === '160x90' && deliveredRequest.delivered?.width === 160 && deliveredRequest.delivered?.height === 90 && deliveredRequest.coverageUnknown === false && inspectRequests.some((row) => row.reused === true) && inspectRequests.some((row) => row.tool === 'media_inspect' && (row.status === 'gap' || row.status === 'partial')) === (expectedCapability !== 'supported'), { requestRecordCount: inspectRequests.length, statuses: [...new Set(inspectRequests.map((row) => row.status))], reusedCount: inspectRequests.filter((row) => row.reused === true).length, deliveredRequest: deliveredRequest ? { requested: deliveredRequest.requested, deliveredModalities: deliveredRequest.delivered?.modalities, deliveredIntervals: deliveredRequest.delivered?.intervals, coverageUnknown: deliveredRequest.coverageUnknown, reused: deliveredRequest.reused } : null });

  // 3. Audio modality returns only local text evidence and safely degrades when no local speech analyzer is configured in this clean home.
  const audioResult = await callTool('media_inspect', { mediaId, startMs: 0, endMs: 800, modalities: ['audio'] }); const av = audioResult.value;
  const audioImages = imageBlocks(audioResult.content);
  check('audioModalityReturnsOnlyLocalTextEvidenceAndNeverBinaryBlocks', audioResult.ok === true && audioResult.isError === false && av?.ok === true && av?.imageDelivery === 'not_requested' && (av?.frames?.length ?? 0) === 0 && audioImages.length === 0 && audioResult.types.every((type) => type === 'text') && (av?.audio ?? []).every((item) => typeof item.text === 'string' && item.hostImage === undefined && ['speech', 'audio_event', 'music'].includes(item.modality)) && /Audio local text evidence/.test(audioResult.text) && /never raw audio or an image block/.test(audioResult.text) && JSON.stringify(av ?? {}).includes(fixturePath) === false, { status: av?.status, analysisStatus: av?.analysis?.status, imageDelivery: av?.imageDelivery, frameCount: av?.frames?.length ?? 0, contentTypes: audioResult.types, audioItemCount: av?.audio?.length ?? 0, audioModalities: [...new Set((av?.audio ?? []).map((item) => item.modality))], audioEvidenceIds: (av?.audio ?? []).map((item) => item.evidenceId).slice(0, 6), coverageUnknown: av?.coverageUnknown, missingCodes: (av?.delivered?.missing ?? []).map((item) => item.code), notesMentionLocalAnalyzer: /local speech analyzer/i.test(audioResult.text) });
  check('audioWithoutLocalAnalyzerIsSafeTextFallback', av?.analysis?.status === 'not_configured' && av?.coverageUnknown === true && (av?.delivered?.missing ?? []).some((item) => item.code === 'audio_not_configured') && /No local speech analyzer is configured/.test(audioResult.text), { analysisStatus: av?.analysis?.status, coverageUnknown: av?.coverageUnknown, missingCodes: (av?.delivered?.missing ?? []).map((item) => item.code) });
  const audioRepeat = await callTool('media_inspect', { mediaId, startMs: 0, endMs: 800, modalities: ['audio'] });
  check('repeatedAudioRequestReusesEvidenceAndStaysTextOnly', audioRepeat.value?.reused === true && imageBlocks(audioRepeat.content).length === 0 && (audioRepeat.value?.audio ?? []).some((item) => item.reused === true), { reused: audioRepeat.value?.reused, audioItemCount: audioRepeat.value?.audio?.length ?? 0 });
  void statusRpc; void routeModelInfo; void statusValue;
} catch (error) {
  evidence.status = 'failed';
  evidence.error = { code: typeof error?.code === 'string' ? error.code : 'acceptance-error', message: String(error?.message ?? error).slice(0, 600) };
  evidence.failures.push('acceptance-error');
  console.error(error);
} finally {
  for (const active of [...activeHosts]) { try { await active.stop(); } catch { /* best effort */ } }
  evidence.finishedAt = new Date().toISOString();
  if (evidence.status === 'running') evidence.status = evidence.failures.length === 0 ? 'passed' : 'failed';
  evidence.passed = evidence.failures.length === 0 && evidence.status === 'passed';
  await delay(500);
  const tmpDir = join(home, 'data', 'dsh-copilot-media', 'cache', 'inspect', 'tmp');
  const remainingTmp = existsSync(tmpDir) ? execFileSync('cmd.exe', ['/d', '/c', 'dir', '/b', '/a', tmpDir], { encoding: 'utf8', windowsHide: true }).split(/\r?\n/u).filter((line) => line.length > 0) : [];
  const ffmpegAfter = processCount('ffmpeg.exe'); const ffprobeAfter = processCount('ffprobe.exe');
  evidence.cleanup = { inspectTempEntriesAfterStop: remainingTmp.length, ffmpegProcessesBefore: ffmpegBefore, ffmpegProcessesAfter: ffmpegAfter, ffprobeProcessesBefore: ffprobeBefore, ffprobeProcessesAfter: ffprobeAfter, hostExited: activeHosts.size === 0 };
  evidence.checks['noInspectTempFilesRemainAfterHostStop'] = { passed: remainingTmp.length === 0, entries: remainingTmp.length }; if (remainingTmp.length !== 0) evidence.failures.push('noInspectTempFilesRemainAfterHostStop');
  evidence.checks['noNewFfmpegOrFfprobeProcessesRemain'] = { passed: (ffmpegAfter ?? 0) <= (ffmpegBefore ?? 0) && (ffprobeAfter ?? 0) <= (ffprobeBefore ?? 0), ffmpegBefore, ffmpegAfter, ffprobeBefore, ffprobeAfter }; if (!evidence.checks['noNewFfmpegOrFfprobeProcessesRemain'].passed) evidence.failures.push('noNewFfmpegOrFfprobeProcessesRemain');
  evidence.passed = evidence.failures.length === 0 && evidence.status === 'passed';
  const serialized = JSON.stringify(evidence);
  const forbidden = [home, fixturePath, client?.token ?? ''].filter((value) => typeof value === 'string' && value.length >= 6);
  evidence.privacy = { contentFree: forbidden.every((value) => !serialized.includes(value)), forbiddenValueCount: forbidden.length };
  mkdirSync(dirname(reportPath), { recursive: true });
  writeFileSync(reportPath, JSON.stringify(evidence, null, 2) + '\n');
  console.log('real DSH acceptance: ' + (evidence.passed ? 'PASSED' : 'FAILED') + ' checks=' + Object.keys(evidence.checks).length + ' failures=' + evidence.failures.join(', '));
  console.log('evidence: ' + reportPath);
  process.exitCode = evidence.passed ? 0 : 1;
}
