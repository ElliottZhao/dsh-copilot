// Phase 0B ONNX benchmark: AST tagging + CLAP zero-shot/embedding on CPU and DirectML.
// Usage: node bench-onnx.mjs <task> <device> <dtype> <outFile> [--electron]
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { performance } from 'node:perf_hooks';

const execFileP = promisify(execFile);
const [task, device, dtype, outFile] = process.argv.slice(2);
if (!task || !device || !dtype || !outFile) {
  console.error('usage: bench-onnx.mjs <ast|clap-zs|clap-embed> <cpu|dml> <fp32|fp16|q8> <out.json>');
  process.exit(2);
}
const BASE = process.env.PHASE0B_BASE || 'C:/Users/ellio/.dsh/media-spike/phase0b';
const AUDIO = BASE + '/audio';
const dmlId = process.env.PHASE0B_DML_DEVICE_ID;
const ORT_OPTS = dmlId !== undefined && device === 'dml' ? { session_options: { executionProviders: [{ name: 'dml', deviceId: Number(dmlId) }] } } : {};
const envMod = await import('@huggingface/transformers');
const { pipeline, AutoProcessor, AutoTokenizer, ClapAudioModelWithProjection, ClapTextModelWithProjection, ClapModel, env } = envMod;
env.cacheDir = BASE + '/models/hf';
env.allowLocalModels = false;
env.allowRemoteModels = true;

const result = {
  schema: 'phase0b.onnx-bench.v1',
  task, device, dtype, dmlDeviceId: dmlId !== undefined ? Number(dmlId) : null,
  runtime: {
    execPath: process.execPath,
    versions: process.versions,
    transformers: JSON.parse(fs.readFileSync(path.join(BASE, 'npm/node_modules/@huggingface/transformers/package.json'), 'utf8')).version,
    onnxruntimeNodeResolved: (() => { try { return JSON.parse(fs.readFileSync(path.join(BASE, 'npm/node_modules/@huggingface/transformers/node_modules/onnxruntime-node/package.json'), 'utf8')).version; } catch { return null; } })(),
    onnxruntimeNodeTopLevel: (() => { try { return JSON.parse(fs.readFileSync(path.join(BASE, 'npm/node_modules/onnxruntime-node/package.json'), 'utf8')).version; } catch { return null; } })(),
    startedAt: new Date().toISOString(),
  },
  audio: {},
  steps: [],
  errors: [],
};

function nowIso() { return new Date().toISOString(); }
function mem(tag) {
  const m = process.memoryUsage();
  const entry = { tag, at: nowIso(), rssMiB: +(m.rss / 1048576).toFixed(1), heapUsedMiB: +(m.heapUsed / 1048576).toFixed(1), externalMiB: +(m.external / 1048576).toFixed(1) };
  result.steps.push(entry);
  return entry;
}

async function gpuSample() {
  try {
    const { stdout } = await execFileP('nvidia-smi', ['--query-gpu=memory.used,memory.free', '--format=csv,noheader,nounits'], { timeout: 5000 });
    const [used, free] = stdout.trim().split(',').map(s => Number(s.trim()));
    return { usedMiB: used, freeMiB: free };
  } catch (e) { return null; }
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  async function worker() { while (i < items.length) { const idx = i++; out[idx] = await fn(items[idx], idx); } }
  await Promise.all(Array.from({ length: limit }, worker));
  return out;
}

let sampling = true, samplingBusy = false, rssPeak = 0, gpuPeak = 0, gpuPeakAt = null;
let gpuBaselineSamples = [];
const rssOf = () => process.memoryUsage().rss / 1048576;
const sampler = setInterval(async () => {
  const r = rssOf(); if (r > rssPeak) rssPeak = r;
  if (samplingBusy) return; samplingBusy = true;
  try {
    const g = await gpuSample();
    if (g) {
      result.gpuSamples = result.gpuSamples || [];
      if (result.gpuSamples.length < 4000) result.gpuSamples.push({ t: Date.now(), used: g.usedMiB, free: g.freeMiB });
      if (g.usedMiB > gpuPeak) { gpuPeak = g.usedMiB; gpuPeakAt = new Date().toISOString(); }
    }
  } finally { samplingBusy = false; }
}, 250);

mem('after-import'); result.initialRssMiB = +rssOf().toFixed(1);
for (let i = 0; i < 5; i++) { const g = await gpuSample(); if (g) gpuBaselineSamples.push(g); await new Promise(r => setTimeout(r, 250)); }
result.gpuBaseline = {
  samples: gpuBaselineSamples,
  usedMiBMin: Math.min(...gpuBaselineSamples.map(s => s.usedMiB)),
  usedMiBMax: Math.max(...gpuBaselineSamples.map(s => s.usedMiB)),
  usedMiBMedian: [...gpuBaselineSamples].sort((a,b)=>a.usedMiB-b.usedMiB)[Math.floor(gpuBaselineSamples.length/2)]?.usedMiB,
  freeMiBMedian: [...gpuBaselineSamples].sort((a,b)=>a.freeMiB-b.freeMiB)[Math.floor(gpuBaselineSamples.length/2)]?.freeMiB,
};

function readF32(name) {
  const b = fs.readFileSync(path.join(AUDIO, name.replace(/\.wav$/, '.f32')));
  return new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4);
}
const clips16 = ['master16k', 'speech16k', 'tone16k', 'noise16k', 'silence16k'];
const clips48 = ['master48k', 'speech48k', 'tone48k', 'noise48k', 'silence48k'];
const labels = ['speech', 'a pure tone beep', 'white noise', 'silence'];
const textQueries = ['a person speaking a sentence', 'a pure tone beep', 'white noise', 'silence', 'music'];
const AST_MODEL = 'onnx-community/ast-finetuned-audioset-10-10-0.4593-ONNX';
const CLAP_MODEL = 'Xenova/larger_clap_music_and_speech';

function timeIt(entry, fn) {
  const t0 = performance.now();
  return Promise.resolve(fn()).then(v => { entry.ms = +(performance.now() - t0).toFixed(2); return v; });
}

try {
  if (task === 'ast') {
    result.model = { id: AST_MODEL, task: 'audio-classification', revision: 'main (unpinned; lastModified 2025-05-01)', dtype, device };
    mem('before-load');
    const load = { step: 'load-pipeline' }; result.steps.push(load);
    const classifier = await timeIt(load, () => pipeline('audio-classification', AST_MODEL, { device, dtype, ...ORT_OPTS }));
    result.load = { loadMs: load.ms, note: 'first run may include network download; see warm-run for cached load' };
    mem('after-load'); result.afterLoadRssMiB = +rssOf().toFixed(1);
    result.clips = {};
    // warmup on master
    const master = readF32('master16k.wav');
    const warm = { step: 'warmup' };
    let warmOut; await timeIt(warm, async () => { warmOut = await classifier(master, { top_k: 3 }); }); result.warmupMs = warm.ms; result.warmup = warmOut;
    for (const name of clips16) {
      const audio = readF32(name + '.wav');
      if (audio.length !== 163840 && name === 'master16k') throw new Error('master length unexpected ' + audio.length);
      const runs = [];
      let top = null;
      for (let r = 0; r < 3; r++) {
        const e = { step: 'infer', clip: name, run: r }; result.steps.push(e);
        const out = await timeIt(e, () => classifier(audio, { top_k: 8 }));
        runs.push(e.ms); if (r === 0) top = out;
      }
      result.clips[name] = { samples: audio.length, sampleRate: 16000, runsMs: runs, medianMs: [...runs].sort((a,b)=>a-b)[1], topk: top };
      mem('after-infer-' + name);
    }
    result.rssPeakMiB = +rssPeak.toFixed(1);
    const d = { step: 'dispose' }; result.steps.push(d);
    await timeIt(d, () => classifier.dispose());
    if (global.gc) global.gc();
    await new Promise(r => setTimeout(r, 500));
    mem('after-dispose'); result.afterDisposeRssMiB = +rssOf().toFixed(1);
  } else if (task === 'clap-zs') {
    result.model = { id: CLAP_MODEL, task: 'zero-shot-audio-classification (ClapModel combined)', revision: 'main (unpinned; lastModified 2024-10-08)', dtype, device };
    mem('before-load');
    const load = { step: 'load-pipeline' }; result.steps.push(load);
    const clf = await timeIt(load, () => pipeline('zero-shot-audio-classification', CLAP_MODEL, { device, dtype, ...ORT_OPTS }));
    result.load = { loadMs: load.ms, note: 'first run may include network download; see warm-run for cached load' };
    mem('after-load'); result.afterLoadRssMiB = +rssOf().toFixed(1);
    result.labels = labels;
    result.clips = {};
    const master = readF32('master48k.wav');
    const warm = { step: 'warmup' }; await timeIt(warm, () => clf(master, labels)); result.warmupMs = warm.ms;
    for (const name of clips48) {
      const audio = readF32(name + '.wav');
      const runs = [];
      let scores = null;
      for (let r = 0; r < 3; r++) {
        const e = { step: 'infer', clip: name, run: r }; result.steps.push(e);
        const out = await timeIt(e, () => clf(audio, labels, { hypothesis_template: 'This is a sound of {}.' }));
        runs.push(e.ms); if (r === 0) scores = out;
      }
      result.clips[name] = { samples: audio.length, sampleRate: 48000, runsMs: runs, medianMs: [...runs].sort((a,b)=>a-b)[1], scores: scores.map(s => ({ label: s.label, score: +s.score.toFixed(6) })).sort((a,b)=>b.score-a.score) };
      mem('after-infer-' + name);
    }
    result.rssPeakMiB = +rssPeak.toFixed(1);
    const d = { step: 'dispose' }; result.steps.push(d);
    await timeIt(d, () => clf.dispose());
    if (global.gc) global.gc();
    await new Promise(r => setTimeout(r, 500));
    mem('after-dispose'); result.afterDisposeRssMiB = +rssOf().toFixed(1);
  } else if (task === 'clap-embed') {
    result.model = { id: CLAP_MODEL, task: 'audio/text embedding (ClapAudioModelWithProjection + ClapTextModelWithProjection)', revision: 'main (unpinned; lastModified 2024-10-08)', dtype, device };
    mem('before-load');
    const load = { step: 'load-processor-tokenizer' }; result.steps.push(load);
    let processor, tokenizer, audioModel, textModel;
    await timeIt(load, async () => {
      processor = await AutoProcessor.from_pretrained(CLAP_MODEL, { cache_dir: env.cacheDir });
      tokenizer = await AutoTokenizer.from_pretrained(CLAP_MODEL, { cache_dir: env.cacheDir });
    });
    const e1 = { step: 'load-audio-model' }; result.steps.push(e1);
    audioModel = await timeIt(e1, () => ClapAudioModelWithProjection.from_pretrained(CLAP_MODEL, { device, dtype, cache_dir: env.cacheDir, ...ORT_OPTS }));
    const e2 = { step: 'load-text-model' }; result.steps.push(e2);
    textModel = await timeIt(e2, () => ClapTextModelWithProjection.from_pretrained(CLAP_MODEL, { device, dtype, cache_dir: env.cacheDir, ...ORT_OPTS }));
    result.load = { processorMs: load.ms, audioModelMs: e1.ms, textModelMs: e2.ms };
    mem('after-load'); result.afterLoadRssMiB = +rssOf().toFixed(1);

    const audioEmbeds = {};
    const audioRuns = {};
    for (const name of clips48) {
      const audio = readF32(name + '.wav');
      const inputs = await processor(audio);
      const runs = [];
      for (let r = 0; r < 3; r++) {
        const e = { step: 'infer-audio', clip: name, run: r }; result.steps.push(e);
        const out = await timeIt(e, () => audioModel(inputs));
        runs.push(e.ms);
        if (r === 0) audioEmbeds[name] = Array.from(out.audio_embeds.data);
      }
      audioRuns[name] = runs;
      mem('after-infer-' + name);
    }
    result.audioEmbedding = { dims: Object.keys(audioEmbeds).map(k => audioEmbeds[k].length), runsMs: audioRuns, medianMs: Object.fromEntries(Object.entries(audioRuns).map(([k,v]) => [k, [...v].sort((a,b)=>a-b)[1]])) };
    const tinputs = tokenizer(textQueries, { padding: true, truncation: true });
    const textRuns = []; let textEmbeds = null;
    for (let r = 0; r < 3; r++) {
      const e = { step: 'infer-text', run: r }; result.steps.push(e);
      const out = await timeIt(e, () => textModel(tinputs));
      textRuns.push(e.ms); if (r === 0) textEmbeds = textQueries.map((_, i) => Array.from(out.text_embeds.data.slice(i * out.text_embeds.dims[1], (i + 1) * out.text_embeds.dims[1])));
    }
    result.textEmbedding = { dims: textEmbeds.map(e => e.length), runsMs: textRuns, medianMs: [...textRuns].sort((a,b)=>a-b)[1] };
    const cos = (a, b) => { let d = 0, na = 0, nb = 0; for (let i = 0; i < a.length; i++) { d += a[i]*b[i]; na += a[i]*a[i]; nb += b[i]*b[i]; } return d / Math.sqrt(na*nb); };
    result.cosineAudioToAudio = {}; for (const a of clips48) { result.cosineAudioToAudio[a.replace('48k','')] = {}; for (const b of clips48) result.cosineAudioToAudio[a.replace('48k','')][b.replace('48k','')] = +cos(audioEmbeds[a], audioEmbeds[b]).toFixed(4); }
    result.cosineTextToAudio = {}; textQueries.forEach((q, qi) => { result.cosineTextToAudio[q] = {}; for (const a of clips48) result.cosineTextToAudio[q][a.replace('48k','')] = +cos(textEmbeds[qi], audioEmbeds[a]).toFixed(4); });
    result.audioEmbeddings = audioEmbeds; result.textEmbeddings = textEmbeds;
    result.rssPeakMiB = +rssPeak.toFixed(1);
    const d = { step: 'dispose' }; result.steps.push(d);
    await timeIt(d, async () => { await audioModel.dispose(); await textModel.dispose(); });
    if (global.gc) global.gc();
    await new Promise(r => setTimeout(r, 500));
    mem('after-dispose'); result.afterDisposeRssMiB = +rssOf().toFixed(1);
  } else if (task === 'clap-embed-combined') {
    result.model = { id: CLAP_MODEL, task: 'audio+text embedding via combined ClapModel (onnx/model_quantized.onnx)', revision: 'main (unpinned; lastModified 2024-10-08)', dtype, device };
    mem('before-load');
    const load = { step: 'load-processor-tokenizer' }; result.steps.push(load);
    let processor, tokenizer, model;
    await timeIt(load, async () => {
      processor = await AutoProcessor.from_pretrained(CLAP_MODEL, { cache_dir: env.cacheDir });
      tokenizer = await AutoTokenizer.from_pretrained(CLAP_MODEL, { cache_dir: env.cacheDir });
    });
    const em = { step: 'load-combined-model' }; result.steps.push(em);
    model = await timeIt(em, () => ClapModel.from_pretrained(CLAP_MODEL, { device, dtype, cache_dir: env.cacheDir, ...ORT_OPTS }));
    result.load = { processorTokenizerMs: load.ms, modelMs: em.ms };
    mem('after-load'); result.afterLoadRssMiB = +rssOf().toFixed(1);
    const ti = tokenizer(textQueries, { padding: true, truncation: true });
    const audioEmbeds = {}; const audioRuns = {}; let textEmbeds = null; let textDims = null; let logitsPerAudio = {};
    for (const name of clips48) {
      const audio = readF32(name + '.wav');
      const inputs = await processor(audio);
      const runs = [];
      for (let r = 0; r < 3; r++) {
        const e = { step: 'infer-combined', clip: name, run: r }; result.steps.push(e);
        const out = await timeIt(e, () => model({ ...ti, ...inputs }));
        runs.push(e.ms);
        if (r === 0) { audioEmbeds[name] = Array.from(out.audio_embeds.data); if (!textEmbeds) { textEmbeds = textQueries.map((_, i) => Array.from(out.text_embeds.data.slice(i * out.text_embeds.dims[1], (i + 1) * out.text_embeds.dims[1]))); textDims = Array.from(out.text_embeds.dims); } logitsPerAudio[name] = Array.from(out.logits_per_audio.data); }
      }
      audioRuns[name] = runs;
      mem('after-infer-' + name);
    }
    result.audioEmbedding = { dims: Object.keys(audioEmbeds).map(k => audioEmbeds[k].length), runsMs: audioRuns, medianMs: Object.fromEntries(Object.entries(audioRuns).map(([k, v]) => [k, [...v].sort((a, b) => a - b)[1]])) };
    result.textEmbedding = { dims: textDims, note: 'text_embeds from the first combined forward (same 5 text queries); includes audio+text towers' };
    result.logitsPerAudio = logitsPerAudio;
    const cos = (a, b) => { let d = 0, na = 0, nb = 0; for (let i = 0; i < a.length; i++) { d += a[i]*b[i]; na += a[i]*a[i]; nb += b[i]*b[i]; } return d / Math.sqrt(na*nb); };
    result.cosineAudioToAudio = {}; for (const a of clips48) { result.cosineAudioToAudio[a.replace('48k','')] = {}; for (const b of clips48) result.cosineAudioToAudio[a.replace('48k','')][b.replace('48k','')] = +cos(audioEmbeds[a], audioEmbeds[b]).toFixed(4); }
    result.cosineTextToAudio = {}; textQueries.forEach((q, qi) => { result.cosineTextToAudio[q] = {}; for (const a of clips48) result.cosineTextToAudio[q][a.replace('48k','')] = +cos(textEmbeds[qi], audioEmbeds[a]).toFixed(4); });
    result.audioEmbeddings = audioEmbeds; result.textEmbeddings = textEmbeds;
    result.rssPeakMiB = +rssPeak.toFixed(1);
    const d = { step: 'dispose' }; result.steps.push(d);
    await timeIt(d, () => model.dispose());
    if (global.gc) global.gc();
    await new Promise(r => setTimeout(r, 500));
    mem('after-dispose'); result.afterDisposeRssMiB = +rssOf().toFixed(1);
  } else { throw new Error('unknown task ' + task); }
  result.ok = true;
} catch (err) {
  result.ok = false;
  result.errors.push({ at: new Date().toISOString(), name: err?.name, message: String(err?.message || err), stack: String(err?.stack || '').slice(0, 4000) });
  mem('after-error');
} finally {
  sampling = false; clearInterval(sampler);
  result.rssPeakMiB = +rssPeak.toFixed(1);
  result.gpuPeak = { usedMiB: gpuPeak || null, at: gpuPeakAt, deltaOverBaselineMedianMiB: gpuPeak && result.gpuBaseline?.usedMiBMedian ? gpuPeak - result.gpuBaseline.usedMiBMedian : null };
  result.finishedAt = new Date().toISOString();
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, JSON.stringify(result, null, 2));
  console.log(JSON.stringify({ ok: result.ok, task, device, dtype, loadMs: result.load?.loadMs ?? result.load ?? null, rssPeakMiB: result.rssPeakMiB, gpuBaseline: result.gpuBaseline?.usedMiBMedian, gpuPeak: result.gpuPeak, errors: result.errors.map(e => e.message.slice(0, 600)), clips: result.clips ? Object.fromEntries(Object.entries(result.clips).map(([k,v]) => [k, v.medianMs ?? v.topk?.slice(0,3) ?? v.scores?.slice(0,2)])) : undefined }));
}