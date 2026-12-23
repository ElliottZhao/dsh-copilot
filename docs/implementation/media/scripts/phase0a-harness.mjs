#!/usr/bin/env node
// Phase 0A real-machine measurement harness. Runs one job spec at a time.
// It acquires the cross-agent exclusive GPU lock for GPU jobs, samples nvidia-smi,
// launches a candidate worker or whisper-cli sidecar, records raw output and
// checks process/VRAM cleanup. It never installs software or edits settings.
// Usage: node phase0a-harness.mjs --job <job.json> [--out <result.json>]
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { asrMetrics, mapSegmentsToTurns, diarizationMetrics } from './phase0a-metrics.mjs';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const workerPath = path.join(scriptDir, 'phase0a-worker.mjs');
const MARKER = '__PHASE0A_RESULT__';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
function argValue(flag) { const i = process.argv.indexOf(flag); return i >= 0 ? process.argv[i + 1] : undefined; }
const jobPath = argValue('--job');
if (!jobPath) throw new Error('usage: phase0a-harness.mjs --job <job.json> [--out <result.json>]');
const job = JSON.parse(fs.readFileSync(jobPath, 'utf8'));
const spikeRoot = path.resolve(process.env.PHASE0A_ROOT || job.spikeRoot || 'C:\\Users\\ellio\\.dsh\\media-spike\\phase0a');
const resultsDir = path.join(spikeRoot, 'results');
const logsDir = path.join(resultsDir, 'logs');
const runsDir = path.join(resultsDir, 'runs');
const tmpDir = path.join(spikeRoot, 'tmp');
for (const d of [resultsDir, logsDir, runsDir, tmpDir]) fs.mkdirSync(d, { recursive: true });
const outPath = path.resolve(argValue('--out') || path.join(runsDir, job.id + '.json'));
fs.mkdirSync(path.dirname(outPath), { recursive: true });

function runtime() {
  return { node: process.versions.node, electron: process.versions.electron ?? null, napi: process.versions.napi, modules: process.versions.modules, v8: process.versions.v8, platform: process.platform, arch: process.arch, execPath: process.execPath, runAsNode: process.versions.electron ? (process.env.ELECTRON_RUN_AS_NODE === '1' ? true : null) : null };
}
function execFileP(file, args, options = {}) {
  return new Promise((resolve, reject) => execFile(file, args, { windowsHide: true, timeout: 15000, maxBuffer: 2 * 1024 * 1024, ...options }, (err, stdout, stderr) => {
    if (err) { err.stdout = String(stdout ?? ''); err.stderr = String(stderr ?? ''); reject(err); } else resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
  }));
}

async function queryGpu() {
  const [g, p] = await Promise.all([
    execFileP('nvidia-smi.exe', ['--query-gpu=memory.used,memory.free,utilization.gpu', '--format=csv,noheader,nounits']),
    execFileP('nvidia-smi.exe', ['--query-compute-apps=pid,used_memory', '--format=csv,noheader,nounits']),
  ]);
  const gline = g.stdout.trim().split(/\r?\n/).filter(Boolean).pop() ?? '';
  const gp = gline.split(',').map(s => s.trim());
  const apps = {};
  for (const line of p.stdout.split(/\r?\n/)) {
    const m = line.trim().match(/^(\d+)\s*,\s*(\d+)/);
    if (m) apps[Number(m[1])] = (apps[Number(m[1])] ?? 0) + Number(m[2]);
  }
  return { gpuUsedMiB: Number(gp[0]), gpuFreeMiB: Number(gp[1]), gpuUtilPct: gp[2] === undefined ? null : Number(gp[2]), computeAppsMiB: apps };
}
function pidAlive(pid) { try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; } }
async function taskkill(pid, { tree = true, force = true } = {}) {
  const args = ['/PID', String(pid), ...(tree ? ['/T'] : []), ...(force ? ['/F'] : [])];
  try { await execFileP('taskkill.exe', args); return { method: 'taskkill.exe ' + args.join(' '), ok: true }; }
  catch (err) { return { method: 'taskkill.exe ' + args.join(' '), ok: false, error: String(err.message) }; }
}

async function acquireGpuLock(label, timeoutMs = 20 * 60 * 1000) {
  const lockDir = path.join(spikeRoot, 'gpu.lock');
  const token = crypto.randomUUID();
  const ownerPath = path.join(lockDir, 'owner.json');
  const start = Date.now();
  for (;;) {
    try { fs.mkdirSync(lockDir); }
    catch (err) {
      if (err.code !== 'EEXIST') throw err;
      let st = null; try { st = fs.statSync(lockDir); } catch { continue; }
      if (Date.now() - st.mtimeMs > 45 * 60 * 1000) {
        const stale = lockDir + '.stale-' + token;
        try { fs.renameSync(lockDir, stale); fs.rmSync(stale, { recursive: true, force: true }); }
        catch { /* another process may have refreshed/replaced it; retry */ }
        continue;
      }
      if (Date.now() - start > timeoutMs) throw new Error('GPU lock wait timeout after ' + timeoutMs + ' ms: ' + lockDir);
      await sleep(1000 + Math.floor(Math.random() * 1000));
      continue;
    }
    try { fs.writeFileSync(ownerPath, JSON.stringify({ token, pid: process.pid, label, startedAt: new Date().toISOString(), host: os.hostname() }, null, 2)); }
    catch (err) { try { fs.rmdirSync(lockDir); } catch {} throw err; }
    const heartbeat = setInterval(() => { try { const now = new Date(); fs.utimesSync(lockDir, now, now); } catch {} }, 30000);
    heartbeat.unref?.();
    return {
      waitedMs: Date.now() - start, lockDir, token,
      release() {
        clearInterval(heartbeat);
        try { const owner = JSON.parse(fs.readFileSync(ownerPath, 'utf8')); if (owner.token === token) fs.rmSync(lockDir, { recursive: true, force: true }); } catch {}
      },
    };
  }
}

function prepareSpawn() {
  const env = { ...process.env, ...(job.env ?? {}) };
  for (const dir of job.args.dllDirs ?? []) env.PATH = dir + path.delimiter + env.PATH;
  if (job.kind === 'sidecar') {
    if (job.args.outBase) { fs.rmSync(job.args.outBase + '.json', { force: true }); }
    const cliArgs = [job.args.exePath, ...(job.args.args ?? [])];
    return { exe: job.args.exePath, args: job.args.args ?? [], env, display: cliArgs };
  }
  const workerArgs = { ...job.args };
  if (job.kind === 'fugood') workerArgs.mode = 'fugood';
  else if (job.kind === 'onnx') workerArgs.mode = 'onnx';
  else if (job.kind === 'sherpa-asr') workerArgs.mode = 'sherpa-asr';
  else if (job.kind === 'sherpa-diarization') workerArgs.mode = 'sherpa-diarization';
  else throw new Error('unknown job kind: ' + job.kind);
  if (job.mode === 'cancel' && job.kind === 'fugood') workerArgs.cancelAfterMs = job.cancelAfterMs ?? 250;
  const workerArgsPath = path.join(tmpDir, 'worker-args-' + job.id + '.json');
  fs.writeFileSync(workerArgsPath, JSON.stringify(workerArgs, null, 2));
  let runner = job.runner;
  if (!runner || runner === 'inherit') runner = process.versions.electron ? 'electron-node' : 'shell-node';
  let exe;
  if (runner === 'electron-node') {
    exe = job.electronExe || process.env.PHASE0A_ELECTRON || (process.versions.electron ? process.execPath : 'D:\\DeepSeek Harness\\DeepSeek Harness.exe');
    env.ELECTRON_RUN_AS_NODE = '1';
  } else if (runner === 'shell-node') {
    const configured = job.nodeExe || process.env.PHASE0A_NODE || 'C:\\Program Files\\nodejs\\node.exe';
    exe = fs.existsSync(configured) ? configured : 'node.exe';
    delete env.ELECTRON_RUN_AS_NODE;
  } else throw new Error('unknown runner: ' + runner);
  return { exe, args: [workerPath, workerArgsPath], env, display: [exe, workerPath, workerArgsPath], runner, workerArgsPath };
}

function normalizeSidecar(raw, audioDurationMs) {
  const tr = raw?.transcription ?? raw?.result?.transcription ?? [];
  const segments = tr.map(x => ({ startMs: x.offsets?.from ?? Math.round((x.timestamps?.from ?? 0) * 1000), endMs: x.offsets?.to ?? Math.round((x.timestamps?.to ?? 0) * 1000), text: String(x.text ?? '').trim() }));
  return { text: segments.map(s => s.text).join(' ').trim(), segments, language: raw?.result?.language ?? null, raw };
}
function parseWhisperTimings(stderr) {
  const timings = {};
  for (const m of stderr.matchAll(/whisper_print_timings:\s+([a-z][a-z ]*?)\s*=\s*([\d.]+)\s*ms/g)) timings[m[1].trim().replace(/ /g, '_')] = Number(m[2]);
  return timings;
}
function extractTranscript(kind, workerResult, rawStdout, audioDurationMs) {
  if (kind === 'sidecar') {
    const outFile = job.args.outBase + '.json';
    if (fs.existsSync(outFile)) {
      const raw = JSON.parse(fs.readFileSync(outFile, 'utf8'));
      return { ...normalizeSidecar(raw, audioDurationMs), rawSource: outFile };
    }
    return { text: '', segments: [], raw: null, parseError: 'sidecar JSON output not found: ' + outFile };
  }
  const r = workerResult;
  if (!r || !r.ok) return { text: '', segments: [], raw: r?.error ?? null, parseError: r?.error?.message ?? 'worker did not return ok result' };
  if (kind === 'fugood') {
    const out = r.result ?? {};
    return { text: String(out.result ?? '').trim(), segments: (out.segments ?? []).map(s => ({ startMs: s.t0, endMs: s.t1, text: String(s.text ?? '').trim(), noSpeechProb: s.noSpeechProb, avgLogprob: s.avgLogprob })), language: out.language ?? null, isAborted: out.isAborted, raw: out };
  }
  if (kind === 'onnx') {
    const out = r.output ?? {};
    return { text: String(out.text ?? '').trim(), segments: (out.chunks ?? []).map(c => ({ startMs: c.timestamp?.[0] == null ? null : Math.round(c.timestamp[0] * 1000), endMs: c.timestamp?.[1] == null ? audioDurationMs : Math.round(c.timestamp[1] * 1000), text: String(c.text ?? '').trim() })), raw: out };
  }
  if (kind === 'sherpa-asr') {
    const out = r.result ?? {};
    return { text: String(out.text ?? '').trim(), segments: null, language: out.lang ?? null, raw: out };
  }
  return { text: '', segments: null, raw: null };
}

async function main() {
  const startedAt = new Date().toISOString();
  const truth = JSON.parse(fs.readFileSync(job.truthPath, 'utf8'));
  const audioDurationMs = truth.durationMs;
  const gpuNeeded = Boolean(job.gpu);
  let lock = null, lockWaitMs = 0;
  if (gpuNeeded) { lock = await acquireGpuLock(job.id, job.lockTimeoutMs ?? 20 * 60 * 1000); lockWaitMs = lock.waitedMs; }
  let result = { schemaVersion: 1, id: job.id, kind: job.kind, mode: job.mode, startedAt, job, runtime: runtime(), gpuRequired: gpuNeeded, lock: { required: gpuNeeded, waitedMs: lockWaitMs, released: false } };
  let child = null, pid = null, emergencyCleanupUsed = false;
  try {
    const baseSamples = [];
    for (let i = 0; i < 3; i++) { try { baseSamples.push(await queryGpu()); } catch (err) { baseSamples.push({ error: String(err.message) }); } await sleep(100); }
    const baseline = baseSamples.filter(s => !s.error).pop() ?? null;
    result.gpuBaseline = baseline;
    result.gpuBaselineSamples = baseSamples;
    if (gpuNeeded && !baseline) throw new Error('nvidia-smi baseline unavailable');

    const prepared = prepareSpawn();
    result.runner = prepared.runner ?? 'sidecar';
    result.command = { exe: prepared.exe, args: prepared.args.map(a => String(a).replace(spikeRoot, '<SPIKE_ROOT>')) };
    const stdoutChunks = [], stderrChunks = [];
    let stdoutBytes = 0, stderrBytes = 0;
    const MAX_CAPTURE = 16 * 1024 * 1024;
    const spawnAt = performance.now();
    child = spawn(prepared.exe, prepared.args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: prepared.env });
    pid = child.pid;
    result.pid = pid;
    if (!pid) throw new Error('spawn returned no pid: ' + prepared.exe);
    child.stdout.on('data', d => { stdoutBytes += d.length; if (stdoutBytes <= MAX_CAPTURE) stdoutChunks.push(d); });
    child.stderr.on('data', d => { stderrBytes += d.length; if (stderrBytes <= MAX_CAPTURE) stderrChunks.push(d); });
    let exited = false;
    const exitPromise = new Promise(resolve => child.once('exit', (code, signal) => { exited = true; resolve({ code, signal, atMs: performance.now() - spawnAt }); }));
    const spawnErrorPromise = new Promise((_, reject) => child.once('error', reject));
    const sampled = [];
    let sampling = true;
    const samplePromise = (async () => {
      while (sampling) {
        const tMs = Math.round(performance.now() - spawnAt);
        try { const g = await queryGpu(); sampled.push({ tMs, gpuUsedMiB: g.gpuUsedMiB, gpuFreeMiB: g.gpuFreeMiB, gpuUtilPct: g.gpuUtilPct, pidVramMiB: g.computeAppsMiB[pid] ?? 0, allAppsMiB: g.computeAppsMiB }); }
        catch (err) { sampled.push({ tMs, error: String(err.message) }); }
        await sleep(job.sampleIntervalMs ?? 100);
      }
    })();
    let actionPromise = null;
    const timers = [];
    let cancelRequestedAtMs = null, forceKillAtMs = null, cancelActionResult = null, forceActionResult = null, notExercised = false;
    if (job.mode === 'cancel' && job.kind !== 'fugood') {
      timers.push(setTimeout(() => {
        if (exited) { notExercised = true; return; }
        cancelRequestedAtMs = Math.round(performance.now() - spawnAt);
        actionPromise = taskkill(pid, { tree: true, force: true }).then(r => { cancelActionResult = r; });
      }, job.cancelAfterMs ?? 1000));
    } else if (job.mode === 'force-kill') {
      timers.push(setTimeout(() => {
        if (exited) { notExercised = true; return; }
        forceKillAtMs = Math.round(performance.now() - spawnAt);
        actionPromise = taskkill(pid, { tree: false, force: true }).then(r => { forceActionResult = r; });
      }, job.forceKillAfterMs ?? 1200));
    }
    const timeoutMs = job.timeoutMs ?? 300000;
    let timeoutHandle;
    const timeoutPromise = new Promise(resolve => { timeoutHandle = setTimeout(() => resolve({ timedOut: true }), timeoutMs); });
    let exitInfo;
    try { exitInfo = await Promise.race([exitPromise, spawnErrorPromise, timeoutPromise]); }
    catch (err) { exitInfo = { spawnError: String(err.message), code: null, signal: null, atMs: performance.now() - spawnAt }; }
    clearTimeout(timeoutHandle);
    for (const t of timers) clearTimeout(t);
    if (actionPromise) await actionPromise;
    if (exitInfo.timedOut) {
      result.timedOut = true;
      if (pidAlive(pid)) { result.timeoutCleanup = await taskkill(pid, { tree: true, force: true }); emergencyCleanupUsed = true; }
      exitInfo = await exitPromise;
    }
    sampling = false; await samplePromise;
    const wallMs = exitInfo.atMs ?? (performance.now() - spawnAt);
    const stdout = Buffer.concat(stdoutChunks).toString('utf8');
    const stderr = Buffer.concat(stderrChunks).toString('utf8');
    const stdoutLog = path.join(logsDir, job.id + '.stdout.log');
    const stderrLog = path.join(logsDir, job.id + '.stderr.log');
    fs.writeFileSync(stdoutLog, stdout); fs.writeFileSync(stderrLog, stderr);
    result.logs = { stdout: stdoutLog, stderr: stderrLog, stdoutBytes, stderrBytes };
    result.exit = { ...exitInfo, wallMs };
    result.cancellation = { requested: job.mode === 'cancel', path: job.mode === 'cancel' ? (job.kind === 'fugood' ? 'fugood stop() cooperative API' : 'parent AbortSignal path: taskkill /PID /T /F') : null, requestedAtMs: job.kind === 'fugood' ? null : cancelRequestedAtMs, result: cancelActionResult, notExercised };
    result.forceKill = { requested: job.mode === 'force-kill', path: job.mode === 'force-kill' ? 'parent direct taskkill /PID /F (main PID only; bypasses cooperative cleanup)' : null, requestedAtMs: forceKillAtMs, result: forceActionResult, notExercised };

    let workerResult = null, parseError = null;
    if (job.kind !== 'sidecar') {
      const lines = stdout.split(/\r?\n/).filter(l => l.startsWith(MARKER));
      if (lines.length) { try { workerResult = JSON.parse(lines[lines.length - 1].slice(MARKER.length)); } catch (err) { parseError = String(err.message); } }
      else parseError = 'worker result marker not found';
    }
    result.worker = workerResult;
    result.workerParseError = parseError;
    let sidecarJson = null;
    if (job.kind === 'sidecar') {
      const f = job.args.outBase + '.json';
      if (fs.existsSync(f)) { try { sidecarJson = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (err) { parseError = String(err.message); } }
      else parseError = 'whisper-cli JSON output not found: ' + f;
      result.sidecarJson = sidecarJson;
      result.whisperTimingsMs = parseWhisperTimings(stderr);
    }
    result.workerParseError = parseError ?? result.workerParseError;
    const transcript = extractTranscript(job.kind, workerResult, stdout, audioDurationMs);
    result.transcript = transcript;
    result.timings = {
      wallMs, loadMs: workerResult?.loadMs ?? result.whisperTimingsMs?.load_time ?? null,
      inferenceMs: workerResult?.inferenceMs ?? (result.whisperTimingsMs?.total_time != null && result.whisperTimingsMs?.load_time != null ? Math.max(0, result.whisperTimingsMs.total_time - result.whisperTimingsMs.load_time) : null),
      releaseMs: workerResult?.releaseMs ?? null,
      totalInternalMs: result.whisperTimingsMs?.total_time ?? null,
    };
    result.timings.rtfWall = wallMs / audioDurationMs;
    result.timings.rtfInference = result.timings.inferenceMs != null ? result.timings.inferenceMs / audioDurationMs : null;

    const validSamples = sampled.filter(s => !s.error);
    const processPeak = Math.max(0, ...validSamples.map(s => s.pidVramMiB ?? 0));
    result.telemetry = {
      sampleCount: sampled.length, sampleIntervalMs: job.sampleIntervalMs ?? 100,
      processVramPeakMiB: processPeak, processVramObserved: processPeak > 0,
      gpuUsedPeakMiB: validSamples.length ? Math.max(baseline?.gpuUsedMiB ?? 0, ...validSamples.map(s => s.gpuUsedMiB)) : null,
      gpuFreeMinMiB: validSamples.length ? Math.min(baseline?.gpuFreeMiB ?? Infinity, ...validSamples.map(s => s.gpuFreeMiB)) : null,
      gpuUtilPeakPct: validSamples.length ? Math.max(0, ...validSamples.map(s => s.gpuUtilPct ?? 0)) : null,
      gpuUsedDeltaPeakMiB: validSamples.length && baseline ? Math.max(0, ...validSamples.map(s => s.gpuUsedMiB)) - baseline.gpuUsedMiB : null,
      samples: sampled,
    };

    // Quality observations (only when the operation produced a transcript/segments).
    if (job.kind === 'sherpa-diarization') {
      const rawSegments = workerResult?.ok ? (workerResult.segments ?? []) : [];
      const ids = [...new Set(rawSegments.map(s => s.speaker))].sort((a, b) => a - b);
      const anon = new Map(ids.map((id, i) => [id, 'S' + i]));
      const normalized = rawSegments.map(s => ({ start: Number(s.start), end: Number(s.end), speaker: anon.get(s.speaker), rawSpeaker: s.speaker }));
      result.diarization = { rawSegments, anonymousSegments: normalized, metrics: workerResult?.ok ? diarizationMetrics(truth.truth.turns, rawSegments, { durationMs: audioDurationMs, collarMs: job.collarMs ?? 250, stepMs: 10 }) : null };
    } else if (transcript.text || transcript.segments?.length) {
      const metrics = asrMetrics(truth.truth.turns, transcript.text, { language: truth.truth.language });
      const turns = transcript.segments ? mapSegmentsToTurns(truth.truth.turns, transcript.segments) : null;
      result.quality = { metrics, turns };
    }

    // Verify process/VRAM cleanup after exit. Process-level cleanup is required for
    // every run; GPU-used settling is informative and baseline-relative.
    const afterSamples = [];
    let reclaimWithinMs = null;
    const postStart = performance.now();
    for (let i = 0; i < (job.postExitWaitMs ? Math.ceil(job.postExitWaitMs / 100) : 50); i++) {
      let g = null, err = null;
      try { g = await queryGpu(); } catch (e) { err = String(e.message); }
      const alive = pidAlive(pid);
      const pv = g?.computeAppsMiB?.[pid] ?? 0;
      afterSamples.push({ tMs: Math.round(performance.now() - postStart), pidAlive: alive, pidVramMiB: pv, gpuUsedMiB: g?.gpuUsedMiB ?? null, gpuFreeMiB: g?.gpuFreeMiB ?? null, error: err });
      const gpuSettled = !gpuNeeded || (g && pv === 0 && g.gpuUsedMiB <= (baseline?.gpuUsedMiB ?? Infinity) + (job.reclaimToleranceMiB ?? 160));
      if (!alive && gpuSettled) { reclaimWithinMs = Math.round(performance.now() - postStart); break; }
      await sleep(100);
    }
    const last = afterSamples[afterSamples.length - 1];
    const stillAlive = pidAlive(pid);
    if (stillAlive) { result.emergencyCleanup = await taskkill(pid, { tree: true, force: true }); emergencyCleanupUsed = true; await sleep(500); }
    result.cleanup = {
      processGoneAfterExit: !stillAlive, pidAliveAfter: pidAlive(pid), emergencyCleanupUsed,
      pidVramAfterMiB: last?.pidVramMiB ?? null, gpuUsedAfterMiB: last?.gpuUsedMiB ?? null, gpuFreeAfterMiB: last?.gpuFreeMiB ?? null,
      baselineGpuUsedMiB: baseline?.gpuUsedMiB ?? null, baselineGpuFreeMiB: baseline?.gpuFreeMiB ?? null,
      gpuUsedDeltaAfterMiB: last?.gpuUsedMiB != null && baseline ? last.gpuUsedMiB - baseline.gpuUsedMiB : null,
      reclaimedWithinMs: reclaimWithinMs, postExitWaitObservedMs: Math.round(performance.now() - postStart),
      afterSamples,
    };
  } catch (err) {
    result.harnessError = { message: String(err?.message ?? err), stack: String(err?.stack ?? '').split('\n').slice(0, 8).join('\n') };
    if (pid && pidAlive(pid)) { result.emergencyCleanup = await taskkill(pid, { tree: true, force: true }); emergencyCleanupUsed = true; await sleep(500); }
    result.cleanup = { ...(result.cleanup ?? {}), processGoneAfterExit: pid ? !pidAlive(pid) : null, emergencyCleanupUsed };
  } finally {
    if (lock) { lock.release(); result.lock.released = true; }
    result.finishedAt = new Date().toISOString();
    fs.writeFileSync(outPath, JSON.stringify(result, null, 2) + '\n');
  }
  const summary = { id: result.id, outPath, runner: result.runner, exitCode: result.exit?.code ?? null, wallMs: result.exit?.wallMs ?? null, loadMs: result.timings?.loadMs ?? null, inferenceMs: result.timings?.inferenceMs ?? null, rtfWall: result.timings?.rtfWall ?? null, rtfInference: result.timings?.rtfInference ?? null, processVramPeakMiB: result.telemetry?.processVramPeakMiB ?? null, gpuFreeMinMiB: result.telemetry?.gpuFreeMinMiB ?? null, processGone: result.cleanup?.processGoneAfterExit ?? null, reclaimedWithinMs: result.cleanup?.reclaimedWithinMs ?? null, asr: result.quality?.metrics ?? null, diarization: result.diarization?.metrics ? { der: result.diarization.metrics.der, purity: result.diarization.metrics.purity, speakers: result.diarization.metrics.predictedSpeakerCount, consistent: result.diarization.metrics.consistentTurnAssignment } : null, error: result.harnessError?.message ?? result.worker?.error?.message ?? result.worker?.inferenceError?.message ?? null };
  process.stdout.write('__PHASE0A_SUMMARY__' + JSON.stringify(summary) + '\n');
}

await main();
