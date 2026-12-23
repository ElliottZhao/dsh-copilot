// Builds docs/implementation/media/phase0b-evidence.json from the raw phase 0B run outputs.
// Usage: node build-evidence.mjs <spikeDir> <outFile>
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
const spike = process.argv[2];
const outFile = process.argv[3];
if (!spike || !outFile) { console.error('usage: build-evidence.mjs <spikeDir> <outFile>'); process.exit(2); }
const OUT = path.join(spike, 'out');
const readJ = (f) => JSON.parse(fs.readFileSync(path.join(OUT, f), 'utf8'));
const sha256 = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
function dirSize(p) { let total = 0; try { for (const e of fs.readdirSync(p, { withFileTypes: true })) { const f = path.join(p, e.name); if (e.isDirectory()) { if (e.name === 'node_modules') { total += dirSize(f); } else total += dirSize(f); } else if (e.isFile()) total += fs.statSync(f).size; } } catch {} return total; }
const files = fs.readdirSync(OUT).filter(f => /^(ast|clap|llama_node|llama_cli|llama_server)_.*\.json$/.test(f)).sort();
const runs = { onnx: [], llamaNode: [], llamaCpp: [] };
for (const f of files) {
  const r = readJ(f);
  if (r.schema === 'phase0b.onnx-bench.v1') {
    const s = { rawFile: f, ok: r.ok, task: r.task, device: r.device, dtype: r.dtype, dmlDeviceId: r.dmlDeviceId ?? null, runtime: { node: r.runtime?.versions?.node, electron: r.runtime?.versions?.electron, transformers: r.runtime?.transformers, onnxruntimeNodeResolved: r.runtime?.onnxruntimeNodeResolved, onnxruntimeNodeTopLevel: r.runtime?.onnxruntimeNodeTopLevel }, load: r.load, warmupMs: r.warmupMs, rssPeakMiB: r.rssPeakMiB, afterLoadRssMiB: r.afterLoadRssMiB, afterDisposeRssMiB: r.afterDisposeRssMiB, gpuBaseline: r.gpuBaseline, gpuPeak: r.gpuPeak, errors: r.errors, startedAt: r.runtime?.startedAt, finishedAt: r.finishedAt, stepsCount: r.steps?.length };
    if (r.clips) s.clips = Object.fromEntries(Object.entries(r.clips).map(([k, v]) => [k, { medianMs: v.medianMs, runsMs: v.runsMs, ...(v.topk ? { topk: v.topk } : {}), ...(v.scores ? { scores: v.scores } : {}) }]));
    if (r.audioEmbedding) s.audioEmbedding = { dims: r.audioEmbedding.dims, medianMs: r.audioEmbedding.medianMs, runsMs: r.audioEmbedding.runsMs };
    if (r.textEmbedding) s.textEmbedding = { dims: r.textEmbedding.dims, runsMs: r.textEmbedding.runsMs, medianMs: r.textEmbedding.medianMs };
    if (r.cosineAudioToAudio) s.cosineAudioToAudio = r.cosineAudioToAudio;
    if (r.cosineTextToAudio) s.cosineTextToAudio = r.cosineTextToAudio;
    if (r.logitsPerAudio) s.logitsPerAudio = r.logitsPerAudio;
    runs.onnx.push(s);
  } else if (r.schema === 'phase0b.llama-node-bench.v1') {
    runs.llamaNode.push({ rawFile: f, ok: r.ok, variant: r.variant, errors: r.errors, runtime: { node: r.runtime?.versions?.node, electron: r.runtime?.versions?.electron, build: r.runtime?.build, cudaBinary: r.runtime?.cudaBinary, vulkanBinary: r.runtime?.vulkanBinary }, libVariantAvailable: r.libVariantAvailable, backendDevices: r.backendDevices, selectedDevices: r.selectedDevices, usedDevices: r.usedDevices, loadModel: r.loadModel, initMultimodal: r.initMultimodal, mmprojUseGpu: r.mmprojUseGpu, completions: r.completions?.map(c => ({ run: c.run, ms: c.ms, text: c.result?.text, tokens_predicted: c.result?.tokens_predicted, tokens_evaluated: c.result?.tokens_evaluated, timings: c.result?.timings, stop_type: c.result?.stop_type, error: c.result?.error })), gpuBaseline: r.gpuBaseline, gpuPeak: r.gpuPeak, rssPeakMiB: r.rssPeakMiB, afterReleaseRssMiB: r.afterReleaseRssMiB, released: r.released, startedAt: r.runtime?.startedAt, finishedAt: r.finishedAt });
  } else if (r.schema === 'phase0b.llama-cli-bench.v1') {
    runs.llamaCpp.push({ rawFile: f, kind: 'cli', ok: r.exitCode === 0 && !r.error, exitCode: r.exitCode, signal: r.signal, elapsedMs: r.elapsedMs, gpuBaseline: r.gpuBaseline, gpuPeak: r.gpuPeak, postExitGpu: r.postExitGpu, stdoutTail: r.stdout?.slice(-1200), args: r.args, error: r.error, startedAt: r.startedAt, finishedAt: r.finishedAt });
  } else if (r.schema === 'phase0b.llama-server-bench.v1') {
    runs.llamaCpp.push({ rawFile: f, kind: 'server', ok: r.ok, ready: r.ready, bootMs: r.bootMs, request: r.request ? { status: r.request.status, ms: r.request.ms, choices: r.request.choices, usage: r.request.usage, timings: r.request.timings } : null, gpuBaseline: r.gpuBaseline, gpuPeak: r.gpuPeak, postExitGpu: r.postExitGpu, port: r.port, args: r.args, error: r.error ?? r.requestError, startedAt: r.startedAt, finishedAt: r.finishedAt });
  }
}
const hardwareLines = fs.readFileSync(path.join(OUT, 'windows-hardware.json'), 'utf8').trim().split(/\r?\n/).map(x => { try { return JSON.parse(x); } catch { return x; } });
const rec = {
  schema: 'phase0b.evidence.v1', ticket: 18, spec: 16, generatedAt: new Date().toISOString(),
  environment: {
    os: hardwareLines[2], cpu: hardwareLines[1], gpus: hardwareLines[0],
    nvidiaBaseline: fs.readFileSync(path.join(OUT, 'nvidia-baseline.txt'), 'utf8').trim(),
    nodeVersions: fs.readFileSync(path.join(OUT, 'node-version.txt'), 'utf8').trim(),
    electron: { version: '44.11.5', node: '24.22.3', v8: '15.2.124.45-electron.0', verification: 'ELECTRON_RUN_AS_NODE=1 with D:\\DeepSeek Harness\\DeepSeek Harness.exe' },
    gpuLock: 'C:/Users/ellio/.dsh/media-spike/gpu.lock (mkdir atomic; 3s backoff; stale >45min; trap release)',
    diskPolicy: 'all downloads/models/caches/temp/runtime under C:/Users/ellio/.dsh/media-spike/phase0b; nothing installed under repo or D:',
  },
  fixture: {
    tts: { engine: 'PowerShell 5.1 System.Speech.Synthesis.SpeechSynthesizer', voice: 'Microsoft Zira Desktop', rate: 0, text: "Please remember to water the plants on the balcony before the meeting starts at three o clock.", ttsDurationSec: 5.36322 },
    composition: '0-5.36s TTS speech; 5.36-7.36s 440Hz sine vol0.3; 7.36-8.60s white noise amplitude0.08 vol0.6; 8.60-10.24s silence; ffmpeg 9.0.1 resample to 48kHz mono s16le',
    master48k: { bytes: fs.statSync(path.join(spike, 'audio/master48k.wav')).size, sha256: sha256(path.join(spike, 'audio/master48k.wav')) },
    master16k: { bytes: fs.statSync(path.join(spike, 'audio/master16k.wav')).size, sha256: sha256(path.join(spike, 'audio/master16k.wav')) },
    speech16k: { bytes: fs.statSync(path.join(spike, 'audio/speech16k.wav')).size, sha256: sha256(path.join(spike, 'audio/speech16k.wav')) },
    committedFixture: 'docs/implementation/media/phase0b/fixture/master48k.wav',
  },
  candidates: readJ('candidates.json'),
  decisions: readJ('decisions.json'),
  runs,
  installedFootprintBytesAtEvidenceBuild: {
    'phase0b/downloads': dirSize(path.join(spike, 'downloads')),
    'phase0b/models': dirSize(path.join(spike, 'models')),
    'phase0b/npm/node_modules': dirSize(path.join(spike, 'npm/node_modules')),
    'phase0b/llama-node/node_modules': dirSize(path.join(spike, 'llama-node/node_modules')),
  },
};
fs.mkdirSync(path.dirname(outFile), { recursive: true });
fs.writeFileSync(outFile, JSON.stringify(rec, null, 2));
console.log('wrote', outFile, 'onnx', runs.onnx.length, 'llamaNode', runs.llamaNode.length, 'llamaCpp', runs.llamaCpp.length);
