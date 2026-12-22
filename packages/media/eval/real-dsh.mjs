#!/usr/bin/env node
/**
 * Real DSH host acceptance for ticket #19 on an isolated clean profile.
 * Manual/opt-in (not part of the offline node:test suite): it boots the installed DSH web host, calls the
 * actual tool registry with a live Agent, exercises the read-only Settings RPC and hot enable/disable, then
 * uninstalls the bundle and boots again. No model inference is used; the isolated profile's model request
 * failure is irrelevant to the tool calls (they are dispatched through ctx.tools.execute).
 *
 * Usage: node packages/media/eval/real-dsh.mjs [--home <isolated dir>] [--report <json path>]
 */
import { spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../../..');
const args = process.argv.slice(2);
function argValue(flag, fallback) {
  const index = args.indexOf(flag);
  return index >= 0 && args[index + 1] !== undefined ? args[index + 1] : fallback;
}
const home = resolve(argValue('--home', join(homedir(), '.dsh', 'media-acceptance', 'ticket-19-host-tracer')));
const reportPath = resolve(argValue('--report', join(repoRoot, 'docs', 'implementation', 'media', 'ticket-19-host-tracer-evidence.json')));
if (!/[\\/]media-acceptance[\\/]ticket-19-host-tracer$/u.test(home)) throw new Error('refusing to use an isolated home outside ~/.dsh/media-acceptance/ticket-19-host-tracer');

const installRoot = process.env.DSH_INSTALL_ROOT || 'D:\\DeepSeek Harness';
const dshExe = join(installRoot, 'DeepSeek Harness.exe');
const dshCli = join(installRoot, 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js');
// The CLI entry lives inside app.asar: plain Node cannot stat it, but Electron-as-Node resolves it (as the dsh launcher does).
if (!existsSync(dshExe)) throw new Error('DSH installation not found; set DSH_INSTALL_ROOT');

const evidence = {
  schemaVersion: 1,
  ticket: 19,
  spec: 16,
  kind: 'dsh-copilot-media-host-tracer-acceptance',
  status: 'running',
  startedAt: new Date().toISOString(),
  environment: { platform: process.platform, arch: process.arch, shellNode: process.version, profile: 'clean', isolatedHome: true, generatedBy: 'packages/media/eval/real-dsh.mjs' },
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

// ---------------------------------------------------------------------------------------------------------------
// CLI / profile helpers
// ---------------------------------------------------------------------------------------------------------------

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
async function startHost(logPath) {
  const fd = openSync(logPath, 'w');
  const child = spawn(dshExe, ['--expose-internals', dshCli, '--profile', 'clean', '--no-open', '--host', '127.0.0.1', '--port', '0'], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', DSH_HOME: home },
    windowsHide: true,
    stdio: ['ignore', fd, fd],
  });
  const host = {
    child, logPath,
    exited: false,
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

function writeWav(path, { sampleRate = 16000, durationMs = 1200, toneMs = 500, frequency = 440 } = {}) {
  const samples = Math.floor((sampleRate * durationMs) / 1000);
  const dataBytes = samples * 2;
  const buffer = Buffer.alloc(44 + dataBytes);
  buffer.write('RIFF', 0); buffer.writeUInt32LE(36 + dataBytes, 4); buffer.write('WAVE', 8); buffer.write('fmt ', 12);
  buffer.writeUInt32LE(16, 16); buffer.writeUInt16LE(1, 20); buffer.writeUInt16LE(1, 22); buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28); buffer.writeUInt16LE(2, 32); buffer.writeUInt16LE(16, 34); buffer.write('data', 36); buffer.writeUInt32LE(dataBytes, 40);
  const toneSamples = Math.floor((sampleRate * toneMs) / 1000);
  for (let index = 0; index < samples; index += 1) {
    const value = index < toneSamples ? Math.round(Math.sin((2 * Math.PI * frequency * index) / sampleRate) * 12000) : 0;
    buffer.writeInt16LE(value, 44 + index * 2);
  }
  writeFileSync(path, buffer);
  return { bytes: buffer.length };
}

function contentText(content) {
  if (!Array.isArray(content)) return '';
  return content.map((block) => (block && typeof block.text === 'string' ? block.text : '')).join('\n');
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
try {
  // 1. Fresh isolated clean profile + root bundle + validation-only probe plugin.
  if (existsSync(home)) rmSync(home, { recursive: true, force: true });
  mkdirSync(home, { recursive: true });
  const fixtureDir = join(home, 'fixture');
  mkdirSync(fixtureDir, { recursive: true });
  fixturePath = join(fixtureDir, 't19-tone-silence.wav');
  writeWav(fixturePath);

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
  const text = dump.stdout;
  const rows = {
    root: /- id: dsh-copilot\r?\n\s+name: dsh-copilot\r?\n/u.test(text),
    memory: /- id: dsh-copilot-memory\r?\n\s+name: dsh-copilot-memory\r?\n/u.test(text),
    media: /- id: dsh-copilot-media\r?\n\s+name: dsh-copilot-media\r?\n/u.test(text),
    probe: /- id: t19-media-probe\r?\n\s+name: t19-media-probe\r?\n/u.test(text),
  };
  check('composedProfileHasIndependentRows', dump.status === 0 && rows.root && rows.memory && rows.media && rows.probe, { rows });

  // 2. Boot the real host.
  host = await startHost(join(home, 'accept-host.log'));
  client = makeClient(host.entryUrl);
  await client.authenticate();
  check('realHostBooted', true);

  let tools = await client.probe('op=tools');
  const expectedTools = ['media_inspect', 'media_open', 'media_overview', 'media_read', 'media_search'];
  const toolNames = (tools.mediaTools ?? []).map((tool) => tool.name).sort();
  check('exactlyFiveMediaToolsRegistered', tools.ok === true && tools.mediaToolCount === 5 && JSON.stringify(toolNames) === JSON.stringify(expectedTools), {
    mediaToolCount: tools.mediaToolCount, toolNames, hostModes: Object.fromEntries((tools.mediaTools ?? []).map((t) => [t.name, t.host])), concurrency: Object.fromEntries((tools.mediaTools ?? []).map((t) => [t.name, t.concurrency])),
  });
  check('toolConcurrencyDeclaration', (tools.mediaTools ?? []).every((tool) => tool.host === 'independent' && tool.concurrency === (tool.name !== 'media_open')), {});

  const serviceProbe = await client.probe('op=service');
  check('mediaServiceReady', serviceProbe.ok === true && serviceProbe.present === true && serviceProbe.status?.ready === true && serviceProbe.status?.schemaVersion === 1 && serviceProbe.status?.features?.toolsRegistered === true && Array.isArray(serviceProbe.status?.degraded) && serviceProbe.status.degraded.length === 0, {
    ready: serviceProbe.status?.ready, schemaVersion: serviceProbe.status?.schemaVersion, degraded: serviceProbe.status?.degraded, features: serviceProbe.status?.features, storage: serviceProbe.status?.storage,
  });

  // 3. Read-only Settings RPC: real hardware probe and model-not-ready state; malformed parameters rejected by gateway.
  const statusRpc = await client.rpc('copilotMedia/status');
  const statusValue = statusRpc.ok === true ? statusRpc.value : undefined;
  const hw = statusValue?.hardware;
  const hardwareSummary = hw === undefined ? null : {
    probedAt: hw.probedAt, platform: hw.platform, arch: hw.arch,
    ram: hw.ram, disk: hw.disk,
    gpus: hw.gpus, gpuStatus: hw.gpuStatus, gpuBackend: hw.gpuBackend, gpuErrorCode: hw.gpuErrorCode,
  };
  check('settingsRpcReadOnlyHardware', statusRpc.ok === true && statusValue?.contractVersion === 1 && hw?.gpuStatus === 'available' && Array.isArray(hw.gpus) && hw.gpus.length > 0 && hw.gpus[0].totalVramBytes > 0 && hw.gpus[0].freeVramBytes >= 0 && hw.ram.totalBytes > 0 && hw.ram.freeBytes > 0 && hw.disk.totalBytes > 0 && hw.disk.freeBytes > 0, {
    contractVersion: statusValue?.contractVersion, schemaVersion: statusValue?.schemaVersion, ready: statusValue?.ready, degraded: statusValue?.degraded,
    hardware: hardwareSummary, gpuName: hw?.gpus?.[0]?.name, gpuBackend: hw?.gpuBackend,
  });
  check('settingsModelNotReady', statusValue?.models?.state === 'not_ready' && statusValue?.models?.activeModel === null && Array.isArray(statusValue?.models?.installedModels) && statusValue.models.installedModels.length === 0 && statusValue?.capabilities?.speechRecognition === false && statusValue?.capabilities?.semanticSearch === false && statusValue?.capabilities?.frameInspection === false && statusValue?.capabilities?.modelDownload === false, {
    models: statusValue?.models, capabilities: statusValue?.capabilities,
  });
  const extraParam = await client.rpc('copilotMedia/status', { bogus: true });
  check('settingsRpcRejectsUnknownParameter', extraParam.ok === false && typeof extraParam.error?.code === 'string' && extraParam.error.code.includes('arguments-invalid'), { errorCode: extraParam.error?.code });
  const bootHtml = await client.html();
  const clientModuleInBoot = bootHtml.includes('dsh-copilot-media');
  check('settingsClientModuleInBootHtml', clientModuleInBoot, { htmlBytes: bootHtml.length, hasBootEntries: bootHtml.includes('__DSH_BOOT__') });

  // 4. Live Agent session with a current-turn user message that explicitly names the fixture.
  const created = await client.rpc('session/create', { request: { cwd: fixtureDir, agentPreset: 'standard' } });
  const sessionId = created.value?.sessionId;
  check('liveSessionCreated', created.ok === true && typeof sessionId === 'string' && sessionId.length > 0, {});
  if (sessionId !== undefined) {
    const promptText = 'Please use media_open for "' + fixturePath + '" and then call media_overview for me.';
    const prompt = await client.rpc('session/prompt', { request: { requestId: randomUUID(), sessionId, mode: 'queue', content: [{ type: 'text', text: promptText }] } });
    check('sessionPromptAccepted', prompt.ok === true, { accepted: prompt.value?.accepted === true });
    const ready = await waitFor(async () => {
      const agent = await client.probe('op=agent&sessionId=' + encodeURIComponent(sessionId));
      const events = await client.probe('op=userEvents&sessionId=' + encodeURIComponent(sessionId));
      const userMessage = (events.events ?? []).find((event) => event.type === 'user/message' && event.data?.source?.kind === 'user');
      return agent.live === true && userMessage !== undefined ? { agent, userMessage } : undefined;
    }, 30_000);
    check('liveAgentWithCurrentUserMessage', ready !== undefined, { live: ready !== undefined, currentTurnUserMessageSeq: ready?.userMessage?.seq });

    const callTool = async (name, toolArgs) => {
      const result = await client.probe('op=tool&sessionId=' + encodeURIComponent(sessionId) + '&name=' + encodeURIComponent(name) + '&args=' + encodeURIComponent(JSON.stringify(toolArgs)));
      const inner = result.batch?.results?.[0]?.result;
      return { ok: result.ok === true && inner !== undefined, isError: inner?.isError === true, value: inner?.value, text: contentText(inner?.content) };
    };

    let memoryBefore;
    try { memoryBefore = await client.rpc('copilotMemory/status'); } catch { memoryBefore = undefined; }
    const memoryCountsBefore = memoryBefore?.ok === true ? { ...memoryBefore.value.counts } : undefined;

    const opened = await callTool('media_open', { path: fixturePath });
    const openValue = opened.value;
    const openSummary = openValue === undefined ? undefined : {
      ok: openValue.ok, status: openValue.status, mediaId: openValue.mediaId, durationMs: openValue.durationMs, contentHashPrefix: typeof openValue.contentHash === 'string' ? openValue.contentHash.slice(0, 12) : undefined,
      streams: (openValue.streams ?? []).map((s) => ({ kind: s.kind, codec: s.codec, sampleRate: s.sampleRate, timeBase: s.timeBase?.raw, originMs: s.originMs })),
      analysis: openValue.analysis, coverage: (openValue.coverage?.streams ?? []).map((s) => ({ status: s.status, coveredMs: s.coveredMs, gapMs: s.gapMs, analyzedCount: s.analyzed?.length, sampledCount: s.sampled?.length })),
    };
    const openOk = opened.ok === true && opened.isError === false && openValue?.ok === true && openValue.status === 'opened' && openValue.durationMs === 1200 && openValue.streams?.length === 1 && openValue.streams[0].kind === 'audio' && openValue.streams[0].codec === 'pcm_s16le' && openValue.streams[0].timeBase?.raw === '1/16000' && openValue.streams[0].originMs === 0 && openValue.indexing?.heavyAnalysis === false;
    const openValueText = JSON.stringify(openValue ?? {});
    check('mediaOpenRealToolCall', openOk, { isError: opened.isError, open: openSummary });
    check('mediaOpenNoPathOrBase64Leak', openOk && !openValueText.includes(fixturePath) && !openValueText.includes('base64') && !opened.text.includes(fixturePath), { valueHasPath: openValueText.includes(fixturePath), textHasPath: opened.text.includes(fixturePath) });

    let overview;
    if (openValue?.ok === true && typeof openValue.mediaId === 'string') {
      overview = await callTool('media_overview', { mediaId: openValue.mediaId, limit: 20 });
      const ov = overview.value;
      const items = ov?.structural?.items ?? [];
      const evidenceIds = items.map((item) => item.evidenceId);
      const renderedHasIds = evidenceIds.every((id) => overview.text.includes(id));
      const itemSummaries = items.map((item) => ({ evidenceId: item.evidenceId, kind: item.kind, timing: item.timing, interval: item.interval, at: item.at, state: item.payload?.state, basis: item.basis, confidence: item.confidence, analyzerId: item.analyzerId, analyzerVersion: item.analyzerVersion }));
      const coverage = (ov?.coverage?.streams ?? []).map((s) => ({ streamId: s.streamId, status: s.status, coveredMs: s.coveredMs, gapMs: s.gapMs, gaps: s.gaps, analyzed: (s.analyzed ?? []).map((a) => ({ kind: a.coverageKind, startMs: a.startMs, endMs: a.endMs, strategy: a.strategy, evidenceIds: a.evidenceIds })) }));
      const states = new Set(itemSummaries.map((item) => item.state));
      check('mediaOverviewRealToolCall', overview.ok === true && overview.isError === false && ov?.ok === true && items.length >= 2 && items.every((item) => typeof item.evidenceId === 'string' && item.timing === 'interval' && item.kind === 'audio_activity' && item.interval.startMs < item.interval.endMs) && states.has('sound') && states.has('silence') && ov?.coverage?.streams?.[0]?.status === 'full' && ov?.coverage?.streams?.[0]?.coveredMs === 1200 && Array.isArray(ov?.unanalyzedStreams) && ov.unanalyzedStreams.length === 0 && ov?.semantic?.status === 'not_available', {
        total: ov?.structural?.total, returned: ov?.structural?.returned, truncated: ov?.structural?.truncated, structuralStatus: ov?.structural?.status, items: itemSummaries, coverage, unanalyzedStreams: ov?.unanalyzedStreams, semanticStatus: ov?.semantic?.status, limits: ov?.limits,
      });
      check('mediaOverviewRenderCarriesEvidenceIdsAndUnknownNotice', renderedHasIds && /uncovered ranges remain unknown/i.test(overview.text) && /coverage catalog/i.test(overview.text), { evidenceCount: evidenceIds.length, renderedHasAllEvidenceIds: renderedHasIds, textBytes: overview.text.length });

      const calls = [
        ['media_search', { mediaId: openValue.mediaId, query: 'hello' }],
        ['media_read', { mediaId: openValue.mediaId, startMs: 0, endMs: 500 }],
        ['media_inspect', { mediaId: openValue.mediaId, startMs: 0, endMs: 500, modalities: ['frames'], fps: 1 }],
      ];
      const unimplemented = [];
      for (const [name, toolArgs] of calls) {
        const result = await callTool(name, toolArgs);
        unimplemented.push({ name, isError: result.isError, ok: result.value?.ok, status: result.value?.status, errorCode: result.value?.error?.code, textMentionsNotImplemented: /not implemented in this build/i.test(result.text) });
      }
      check('mediaSearchReadInspectHonestUnimplemented', unimplemented.length === 3 && unimplemented.every((r) => r.isError === false && r.ok === false && r.status === 'unimplemented' && r.errorCode === 'MEDIA_NOT_IMPLEMENTED' && r.textMentionsNotImplemented), { results: unimplemented });

      const afterTools = await client.probe('op=service');
      const counts = afterTools.status?.counts;
      check('mediaServiceCountsAfterTools', afterTools.present === true && counts?.assets === 1 && counts?.streams === 1 && counts?.evidence >= 2 && counts?.coverage === 1 && counts?.tasks === 0 && counts?.requests === 0, { counts });
    } else {
      check('mediaOverviewRealToolCall', false, { reason: 'media_open did not return a mediaId', openText: opened.text.slice(0, 300) });
    }

    let memoryAfter; try { memoryAfter = await client.rpc('copilotMemory/status'); } catch { memoryAfter = undefined; }
    const memoryCountsAfter = memoryAfter?.ok === true ? { ...memoryAfter.value.counts } : undefined;
    check('memoryLedgerUntouchedByMediaTools', JSON.stringify(memoryCountsBefore) === JSON.stringify(memoryCountsAfter), { before: memoryCountsBefore, after: memoryCountsAfter });
  }

  // 5. Real hot reload: disable then enable the independent dsh-copilot-media plugin row through the host plugin manager.
  const plugins = await client.probe('op=plugins');
  const mediaEntry = (plugins.plugins ?? []).find((entry) => entry.moduleName === 'dsh-copilot-media' && entry.enabled === true && typeof entry.entryId === 'string');
  check('mediaPluginEntryFound', plugins.ok === true && mediaEntry !== undefined, { found: mediaEntry !== undefined, enabled: mediaEntry?.enabled, readOnly: mediaEntry?.readOnlyReason ?? null });
  if (mediaEntry !== undefined) {
    const disabled = await client.probe('op=setEnabled&id=' + encodeURIComponent(mediaEntry.entryId) + '&enabled=false');
    const disabledApplied = disabled.ok === true && disabled.result !== undefined;
    const afterDisable = await waitFor(async () => {
      const t = await client.probe('op=tools');
      const s = await client.probe('op=service');
      return t.mediaToolCount === 0 && s.present === false ? { t, s } : undefined;
    }, 20_000);
    const statusAfterDisable = await client.rpc('copilotMedia/status');
    check('hotReloadDisableRemovesToolsAndService', disabledApplied && afterDisable !== undefined && afterDisable.t.mediaToolCount === 0 && afterDisable.s.present === false && statusAfterDisable.ok !== true, {
      setPluginEnabledOk: disabledApplied, result: disabled.result === undefined ? undefined : { application: disabled.result.application, restartReason: disabled.result.restartReason ?? null, outcomeKeys: Object.keys(disabled.result) },
      mediaToolCountAfterDisable: afterDisable?.t.mediaToolCount, servicePresentAfterDisable: afterDisable?.s.present, statusRpcOkAfterDisable: statusAfterDisable.ok, statusRpcErrorCode: statusAfterDisable.error?.code ?? statusAfterDisable.error?.code ?? null,
    });
    const enabled = await client.probe('op=setEnabled&id=' + encodeURIComponent(mediaEntry.entryId) + '&enabled=true');
    const afterEnable = await waitFor(async () => {
      const t = await client.probe('op=tools');
      const s = await client.probe('op=service');
      return t.mediaToolCount === 5 && s.present === true ? { t, s } : undefined;
    }, 20_000);
    const statusAfterEnable = await client.rpc('copilotMedia/status');
    const afterEnableCounts = afterEnable?.s.status?.counts;
    check('hotReloadEnableRestoresToolsAndServiceWithPersistedData', enabled.ok === true && afterEnable !== undefined && afterEnable.t.mediaToolCount === 5 && afterEnable.s.present === true && afterEnable.s.status?.ready === true && statusAfterEnable.ok === true && afterEnableCounts?.assets === 1 && afterEnableCounts?.evidence >= 2, {
      setPluginEnabledOk: enabled.ok === true, result: enabled.result === undefined ? undefined : { application: enabled.result.application, restartReason: enabled.result.restartReason ?? null },
      mediaToolCountAfterEnable: afterEnable?.t.mediaToolCount, servicePresentAfterEnable: afterEnable?.s.present, statusRpcOkAfterEnable: statusAfterEnable.ok, countsAfterEnable: afterEnableCounts, schemaVersionAfterEnable: afterEnable?.s.status?.schemaVersion,
      settingsRpcHardwareStillPresent: statusAfterEnable.value?.hardware?.gpuStatus === 'available',
    });
  }

  // 6. Uninstall the root bundle from the profile while the validation probe stays available, then boot again.
  await host.stop();
  const removed = await runDsh(['plugin', '--profile', 'clean', 'remove', 'dsh-copilot']);
  const dumpAfterRemove = await runDsh(['--profile', 'clean', '--dump-config']);
  const afterRemoveText = dumpAfterRemove.stdout;
  const activeMediaRow = /- id: dsh-copilot-media\r?\n\s+name: dsh-copilot-media\r?\n/u.test(afterRemoveText);
  const activeRootRow = /- id: dsh-copilot\r?\n\s+name: dsh-copilot\r?\n/u.test(afterRemoveText);
  check('uninstallRemoveBundleSucceeded', removed.status === 0 && dumpAfterRemove.status === 0 && activeMediaRow === false && activeRootRow === false, { removeExitStatus: removed.status, dumpExitStatus: dumpAfterRemove.status, activeMediaRowAfterRemove: activeMediaRow, activeRootRowAfterRemove: activeRootRow });

  host = await startHost(join(home, 'accept-host-after-uninstall.log'));
  client = makeClient(host.entryUrl);
  await client.authenticate();
  const toolsAfterUninstall = await client.probe('op=tools');
  const serviceAfterUninstall = await client.probe('op=service');
  const statusAfterUninstall = await client.rpc('copilotMedia/status');
  check('hostBootsAfterUninstallWithoutMediaRegistrations', toolsAfterUninstall.mediaToolCount === 0 && serviceAfterUninstall.present === false && statusAfterUninstall.ok !== true, {
    hostBooted: true, mediaToolCountAfterUninstall: toolsAfterUninstall.mediaToolCount, servicePresentAfterUninstall: serviceAfterUninstall.present, statusRpcOkAfterUninstall: statusAfterUninstall.ok, statusRpcErrorCode: statusAfterUninstall.error?.code,
  });
  await host.stop();
  host = undefined;
  check('hostStoppedCleanly', activeHosts.size === 0, {});

  evidence.status = evidence.failures.length === 0 ? 'passed' : 'failed';
} catch (error) {
  evidence.status = 'failed';
  evidence.error = { code: typeof error?.code === 'string' ? error.code : 'acceptance-error', message: String(error?.message ?? error).slice(0, 500) };
  evidence.failures.push('acceptance-error');
  console.error(error);
} finally {
  for (const active of [...activeHosts]) { try { await active.stop(); } catch { /* best effort */ } }
  evidence.finishedAt = new Date().toISOString();
  evidence.passed = evidence.failures.length === 0 && evidence.status === 'passed';
  // Content-free privacy check: no isolated home path, fixture path, token or cookie-like value may be recorded.
  const serialized = JSON.stringify(evidence);
  const forbidden = [home, fixturePath, client?.token ?? ''].filter((value) => typeof value === 'string' && value.length >= 6);
  evidence.privacy = { contentFree: forbidden.every((value) => !serialized.includes(value)), forbiddenValueCount: forbidden.length };
  mkdirSync(dirname(reportPath), { recursive: true });
  writeFileSync(reportPath, JSON.stringify(evidence, null, 2) + '\n');
  console.log('real DSH acceptance: ' + (evidence.passed ? 'PASSED' : 'FAILED') + ' checks=' + Object.keys(evidence.checks).length + ' failures=' + evidence.failures.join(','));
  console.log('evidence: ' + reportPath);
  process.exitCode = evidence.passed ? 0 : 1;
}
