// Phase 0B official llama.cpp sidecar benchmark: spawn an exe with an argv array (no shell), sample GPU/RSS-equivalent via nvidia-smi, record output.
// Usage: node bench-llama-cli.mjs <out.json> <exe> [args...]
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { performance } from 'node:perf_hooks';
const execFileP = promisify(execFile);
const [outFile, exe, ...args] = process.argv.slice(2);
if (!outFile || !exe) { console.error('usage: bench-llama-cli.mjs <out.json> <exe> [args...]'); process.exit(2); }
const result = { schema: 'phase0b.llama-cli-bench.v1', exe, args, cwd: path.dirname(exe), startedAt: new Date().toISOString(), steps: [] };
async function gpu() { try { const { stdout } = await execFileP('nvidia-smi', ['--query-gpu=memory.used,memory.free,utilization.gpu', '--format=csv,noheader,nounits'], { timeout: 5000 }); const [used, free, util] = stdout.trim().split(',').map(x => Number(x.trim())); return { used, free, util }; } catch { return null; } }
const base = []; for (let i = 0; i < 4; i++) { const g = await gpu(); if (g) base.push(g); await new Promise(r => setTimeout(r, 200)); }
result.gpuBaseline = { samples: base, usedMedian: base.length ? [...base].sort((a,b)=>a.used-b.used)[Math.floor(base.length/2)].used : null };
let gpuPeak = 0, gpuPeakAt = null, sampling = true, busy = false;
const timer = setInterval(async () => { if (busy || !sampling) return; busy = true; try { const g = await gpu(); if (g) { result.gpuSamples = result.gpuSamples || []; result.gpuSamples.push({ t: Date.now(), ...g }); if (g.used > gpuPeak) { gpuPeak = g.used; gpuPeakAt = new Date().toISOString(); } } } finally { busy = false; } }, 250);
let child; let stdout = '', stderr = ''; const t0 = performance.now();
try {
  result.spawnAt = new Date().toISOString();
  child = spawn(exe, args, { cwd: path.dirname(exe), windowsHide: true, shell: false, env: { ...process.env, PATH: (process.env.PHASE0B_EXTRA_DLL_DIR ? process.env.PHASE0B_EXTRA_DLL_DIR + ';' : '') + path.dirname(exe) + ';' + (process.env.PATH || process.env.Path || '') } });
  result.pid = child.pid;
  if (child.stdin) child.stdin.end();
  const timeoutMs = Number(process.env.PHASE0B_LLAMA_TIMEOUT_MS || 420000);
  const killTimer = setTimeout(() => { if (child && child.exitCode === null) { result.timeoutKilled = true; spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }); } }, timeoutMs);
  child.stdout.on('data', d => { stdout += d.toString(); if (stdout.length > 400000) stdout = stdout.slice(-200000); });
  child.stderr.on('data', d => { stderr += d.toString(); if (stderr.length > 400000) stderr = stderr.slice(-200000); });
  const exit = await new Promise((resolve) => { child.on('error', e => resolve({ error: String(e?.message || e) })); child.on('close', (code, signal) => resolve({ code, signal })); });
  clearTimeout(killTimer);
  result.elapsedMs = +(performance.now() - t0).toFixed(1);
  Object.assign(result, { exitCode: exit.code, signal: exit.signal, spawnError: exit.error });
} catch (e) { result.elapsedMs = +(performance.now() - t0).toFixed(1); result.error = { name: e?.name, message: String(e?.message || e), stack: String(e?.stack || '').slice(0, 3000) }; }
finally {
  sampling = false; clearInterval(timer);
  result.stdout = stdout.slice(-20000); result.stderr = stderr.slice(-20000);
  result.stdoutBytes = stdout.length; result.stderrBytes = stderr.length;
  await new Promise(r => setTimeout(r, 1200));
  const post = await gpu(); result.postExitGpu = post;
  result.gpuPeak = { usedMiB: gpuPeak || null, at: gpuPeakAt, deltaOverBaselineMiB: gpuPeak && result.gpuBaseline.usedMedian ? gpuPeak - result.gpuBaseline.usedMedian : null };
  result.finishedAt = new Date().toISOString();
  fs.mkdirSync(path.dirname(outFile), { recursive: true }); fs.writeFileSync(outFile, JSON.stringify(result, null, 2));
  console.log(JSON.stringify({ exitCode: result.exitCode, signal: result.signal, elapsedMs: result.elapsedMs, timeoutKilled: result.timeoutKilled, gpuPeak: result.gpuPeak, postExitGpu: result.postExitGpu, stdoutTail: stdout.slice(-1500), stderrTail: stderr.slice(-1500), error: result.error }));
  process.exit(result.error ? 1 : 0);
}
