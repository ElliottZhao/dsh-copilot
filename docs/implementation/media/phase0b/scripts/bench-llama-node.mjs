// Phase 0B @fugood/llama.node audio-input benchmark (default CPU / vulkan / cuda variants).
// Usage: node bench-llama-node.mjs <default|vulkan|cuda> <out.json>
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { performance } from 'node:perf_hooks';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const execFileP = promisify(execFile);
const variant = process.argv[2] || 'default';
const outFile = process.argv[3];
if (!outFile) { console.error('usage: bench-llama-node.mjs <variant> <out.json>'); process.exit(2); }
const BASE = process.env.PHASE0B_BASE || 'C:/Users/ellio/.dsh/media-spike/phase0b';
const MODEL = BASE + '/models/gguf/Qwen3-ASR-0.6B/Qwen3-ASR-0.6B-Q8_0.gguf';
const MMPROJ = BASE + '/models/gguf/Qwen3-ASR-0.6B/mmproj-Qwen3-ASR-0.6B-Q8_0.gguf';
const AUDIO = BASE + '/audio/speech16k.wav';
if (variant === 'cuda') { const dllDir = process.env.PHASE0B_CUDA_DLL_DIR || (BASE + '/downloads/llama-b13604/cudart'); const oldPath = process.env.PATH || process.env.Path || ''; process.env.PATH = dllDir + ';' + oldPath; process.env.Path = process.env.PATH; }
const m = await import('@fugood/llama.node');
const pkgDir = path.dirname(require.resolve('@fugood/llama.node/package.json'));
const result = {
  schema: 'phase0b.llama-node-bench.v1', variant,
  runtime: { execPath: process.execPath, versions: process.versions, packageVersion: JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8')).version, build: m.BuildInfo, startedAt: new Date().toISOString() },
  inputs: { model: MODEL, mmproj: MMPROJ, audio: AUDIO },
  steps: [], nativeLogTail: [], errors: [],
};
for (const v of ['default', 'vulkan', 'cuda']) {
  try { const p = path.dirname(require.resolve('@fugood/node-llama-win32-x64' + (v === 'default' ? '' : '-' + v) + '/package.json')); const f = path.join(p, 'index.node'); result.runtime[v + 'Binary'] = { path: f, size: fs.statSync(f).size, packageVersion: JSON.parse(fs.readFileSync(path.join(p, 'package.json'), 'utf8')).version }; } catch (e) { result.runtime[v + 'Binary'] = null; }
}
function mem(tag) { const u = process.memoryUsage(); const e = { tag, at: new Date().toISOString(), rssMiB: +(u.rss / 1048576).toFixed(1) }; result.steps.push(e); return e; }
const now = () => new Date().toISOString();
async function gpuSample() { try { const { stdout } = await execFileP('nvidia-smi', ['--query-gpu=memory.used,memory.free,utilization.gpu', '--format=csv,noheader,nounits'], { timeout: 5000 }); const [used, free, util] = stdout.trim().split(',').map(s => Number(s.trim())); return { used, free, util }; } catch { return null; } }
let sampling = true, busy = false, rssPeak = 0, gpuPeak = 0, gpuPeakAt = null;
const timer = setInterval(async () => {
  const r = process.memoryUsage().rss / 1048576; if (r > rssPeak) rssPeak = r;
  if (busy) return; busy = true;
  try { const g = await gpuSample(); if (g) { result.gpuSamples = result.gpuSamples || []; result.gpuSamples.push({ t: Date.now(), ...g }); if (g.used > gpuPeak) { gpuPeak = g.used; gpuPeakAt = now(); } } } finally { busy = false; }
}, 250);
mem('after-import');
const base = []; for (let i = 0; i < 4; i++) { const g = await gpuSample(); if (g) base.push(g); await new Promise(r => setTimeout(r, 200)); }
result.gpuBaseline = { samples: base, usedMedian: base.length ? [...base].sort((a,b)=>a.used-b.used)[Math.floor(base.length/2)].used : null };
m.addNativeLogListener((level, text) => { if (result.nativeLogTail.length < 300) result.nativeLogTail.push(String(level) + ': ' + String(text).slice(0, 500)); });
await m.toggleNativeLog(true);
let ctx = null;
try {
  result.libVariantAvailable = await m.isLibVariantAvailable(variant);
  try { result.backendDevices = await m.getBackendDevicesInfo(variant); } catch (e) { result.backendDevicesError = String(e?.message || e).slice(0, 1000); }
  if (Array.isArray(result.backendDevices)) result.backendDevices = result.backendDevices.map(d => ({ ...d, name: d.name || d.deviceName || d.description || JSON.stringify(d).slice(0, 200) }));
  let loadStart = performance.now();
  result.loadModel = { startedAt: now() };
  const useGpu = variant !== 'default';
  const gpuDevs = (Array.isArray(result.backendDevices) ? result.backendDevices : []).filter(d => d.backend !== 'CPU' && d.type !== 'cpu' && d.type !== 'igpu').map(d => d.deviceName);
  const selectedDevices = variant === 'default' ? undefined : (gpuDevs.length ? [...gpuDevs, 'CPU'] : undefined);
  result.selectedDevices = selectedDevices;
  ctx = await m.loadModel({ model: MODEL, lib_variant: variant, n_ctx: 4096, n_batch: 512, n_ubatch: 512, n_threads: 8, n_gpu_layers: useGpu ? 99 : 0, flash_attn_type: 'auto', ...(selectedDevices ? { devices: selectedDevices } : {}) }, (p) => { if (p >= 100) result.loadProgress = p; });
  result.loadModel.ms = +(performance.now() - loadStart).toFixed(1);
  mem('after-loadModel');
  const mi = ctx.getModelInfo();
  result.modelInfo = { desc: mi?.desc, size: mi?.size, nParams: mi?.nParams, isChatTemplateSupported: mi?.isChatTemplateSupported, chatTemplates: mi?.chatTemplates };
  result.usedDevices = ctx.getUsedDevices();
  result.systemInfo = String(ctx.getSystemInfo() || '').slice(0, 3000);
  let t0 = performance.now();
  const mmUseGpu = useGpu && process.env.PHASE0B_MMPROJ_GPU !== '0';
  result.mmprojUseGpu = mmUseGpu;
  const mm = ctx.initMultimodal({ path: MMPROJ, use_gpu: mmUseGpu });
  result.initMultimodal = { ms: +(performance.now() - t0).toFixed(1), returnValue: mm, isEnabled: ctx.isMultimodalEnabled(), support: ctx.getMultimodalSupport() };
  mem('after-initMultimodal');
  if (!result.initMultimodal.support?.audio) throw new Error('multimodal support does not include audio: ' + JSON.stringify(result.initMultimodal.support));
  const b64 = fs.readFileSync(AUDIO).toString('base64');
  const messages = [{ role: 'user', content: [{ type: 'text', text: 'Please transcribe the speech in this audio accurately. Output only the transcribed words.' }, { type: 'input_audio', input_audio: { format: 'wav', url: AUDIO } }] }];
  try { const fc = ctx.getFormattedChat(messages); result.formattedChat = { type: fc.type, has_media: fc.has_media, media_paths: fc.media_paths, promptTail: String(fc.prompt || '').slice(-500) }; } catch (e) { result.formattedChatError = String(e?.message || e).slice(0, 800); }
  result.completions = [];
  for (let run = 0; run < 2; run++) {
    const entry = { run, startedAt: now() }; result.steps.push({ tag: 'completion-start', run, at: now() }); mem('completion-start-' + run);
    t0 = performance.now();
    const res = await ctx.completion({ messages, n_predict: run === 0 ? 96 : 64, temperature: 0, top_k: 1, top_p: 1, n_threads: 8 }, (d) => { if (d?.token) entry.lastToken = String(d.token).slice(0, 40); });
    entry.ms = +(performance.now() - t0).toFixed(1);
    entry.result = { text: res.text, tokens_predicted: res.tokens_predicted, tokens_evaluated: res.tokens_evaluated, timings: res.timings, stop_type: res.stop_type, error: res.error ? String(res.error).slice(0, 1000) : undefined };
    result.completions.push(entry); mem('after-completion-' + run);
  }
  result.rssPeakMiB = +rssPeak.toFixed(1);
  result.ok = true;
} catch (e) {
  result.ok = false; result.errors.push({ at: now(), name: e?.name, message: String(e?.message || e).slice(0, 4000), stack: String(e?.stack || '').slice(0, 5000) });
  mem('after-error');
} finally {
  mem('before-release'); result.rssPeakMiB = +rssPeak.toFixed(1);
  try { if (ctx) { const rel = ctx.release(); if (rel?.then) await rel; result.released = true; } } catch (e) { result.releaseError = String(e?.message || e).slice(0, 1000); }
  await new Promise(r => setTimeout(r, 800)); if (global.gc) global.gc(); await new Promise(r => setTimeout(r, 300));
  mem('after-release');
  try { await m.toggleNativeLog(false); } catch {}
  sampling = false; clearInterval(timer);
  result.gpuPeak = { usedMiB: gpuPeak || null, at: gpuPeakAt, deltaOverBaselineMiB: gpuPeak && result.gpuBaseline.usedMedian ? gpuPeak - result.gpuBaseline.usedMedian : null };
  result.afterReleaseRssMiB = +(process.memoryUsage().rss / 1048576).toFixed(1);
  result.finishedAt = now();
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, JSON.stringify(result, null, 2));
  console.log(JSON.stringify({ ok: result.ok, variant, errors: result.errors.map(e => e.message.slice(0, 800)), loadMs: result.loadModel?.ms, initMultimodal: result.initMultimodal, completions: result.completions?.map(c => ({ ms: c.ms, ...c.result })), gpuPeak: result.gpuPeak, rssPeakMiB: result.rssPeakMiB }));
  process.exit(result.ok ? 0 : 1);
}