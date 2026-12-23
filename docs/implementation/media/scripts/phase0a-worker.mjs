// Child-process worker for the phase 0A runtime spike. It loads exactly one
// candidate runtime, performs one operation, prints a machine-readable result
// marker, and exits. The parent owns GPU admission, sampling and termination.
// Usage: node phase0a-worker.mjs <job-args.json>
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const MARKER = '__PHASE0A_RESULT__';
const argsPath = process.argv[2];
if (!argsPath) throw new Error('missing worker args path');
const args = JSON.parse(fs.readFileSync(argsPath, 'utf8'));
const mode = args.mode;

function runtime() {
  return {
    node: process.versions.node, electron: process.versions.electron ?? null, napi: process.versions.napi,
    modules: process.versions.modules, v8: process.versions.v8, platform: process.platform, arch: process.arch,
    execPath: process.execPath, runAsNode: process.versions.electron ? (process.env.ELECTRON_RUN_AS_NODE === '1' ? true : null) : null,
  };
}
function emit(value) { process.stdout.write('\n' + MARKER + JSON.stringify(value) + '\n'); }
function errorInfo(err) { return { name: err?.name, message: String(err?.message ?? err), code: err?.code ?? null, stack: err?.stack ? String(err.stack).split('\n').slice(0, 8).join('\n') : null }; }
function readPcm16Mono16k(file) {
  const b = fs.readFileSync(file);
  if (b.toString('ascii', 0, 4) !== 'RIFF' || b.toString('ascii', 8, 12) !== 'WAVE') throw new Error('not RIFF/WAVE: ' + file);
  let off = 12, fmt = null, data = null;
  while (off + 8 <= b.length) {
    const id = b.toString('ascii', off, off + 4), n = b.readUInt32LE(off + 4);
    if (id === 'fmt ') fmt = { tag: b.readUInt16LE(off + 8), channels: b.readUInt16LE(off + 10), rate: b.readUInt32LE(off + 12), bits: b.readUInt16LE(off + 22) };
    if (id === 'data') data = b.subarray(off + 8, off + 8 + n);
    off += 8 + n + (n & 1);
  }
  if (!fmt || !data || fmt.tag !== 1 || fmt.channels !== 1 || fmt.rate !== 16000 || fmt.bits !== 16) throw new Error('expected PCM16 mono 16 kHz WAV: ' + file);
  return data;
}

function readWaveFloat32(file) {
  const pcm = readPcm16Mono16k(file);
  const samples = new Float32Array(pcm.length / 2);
  for (let i = 0; i < samples.length; i++) samples[i] = pcm.readInt16LE(i * 2) / 32768;
  return { samples, sampleRate: 16000 };
}

async function runFugood() {
  const mod = require(path.join(args.libRoot, 'node_modules', '@fugood', 'whisper.node'));
  const logs = [];
  if (args.nativeLogs !== false) {
    mod.addNativeLogListener((level, text) => { if (logs.length < 4000) logs.push({ level, text }); process.stderr.write('[native:' + level + '] ' + text + '\n'); });
    await mod.toggleNativeLog(true);
  }
  const loadStart = performance.now();
  const context = await mod.initWhisper({ filePath: args.modelPath, useGpu: args.useGpu ?? true, ...(args.initOptions ?? {}) }, args.variant);
  const loadMs = performance.now() - loadStart;
  const options = { language: args.language ?? 'auto', temperature: 0, maxThreads: args.threads ?? 4, tokenTimestamps: false, ...(args.transcribeOptions ?? {}) };
  let timer = null, stopPromise = null;
  const stopInfo = { requested: args.cancelAfterMs != null, requestedAtMs: null, stopResolvedAtMs: null, error: null };
  const start = performance.now();
  const { stop, promise } = context.transcribeFile(args.audioPath, options);
  if (args.cancelAfterMs != null) {
    timer = setTimeout(() => {
      stopInfo.requestedAtMs = performance.now() - start;
      stopPromise = (async () => {
        try { await stop(); stopInfo.stopResolvedAtMs = performance.now() - start; }
        catch (err) { stopInfo.error = errorInfo(err); }
      })();
    }, args.cancelAfterMs);
  }
  let result, inferenceError = null;
  try { result = await promise; } catch (err) { inferenceError = errorInfo(err); }
  const inferenceMs = performance.now() - start;
  if (timer) clearTimeout(timer);
  if (stopPromise) await stopPromise;
  const releaseStart = performance.now();
  let releaseError = null;
  try { await context.release(); } catch (err) { releaseError = errorInfo(err); }
  const releaseMs = performance.now() - releaseStart;
  emit({ ok: !inferenceError, mode, runtime: runtime(), libVariant: args.variant, useGpu: args.useGpu ?? true, loadMs, inferenceMs, releaseMs, stopInfo, releaseError, inferenceError, result, nativeLogCount: logs.length, nativeLogTail: logs.slice(-80) });
  if (inferenceError) process.exitCode = 1;
}

async function runOnnx() {
  const modPath = path.join(args.libRoot, 'node_modules', '@huggingface', 'transformers', 'dist', 'transformers.node.mjs');
  const { pipeline, env } = await import(pathToFileURL(modPath).href);
  env.allowRemoteModels = false;
  env.allowLocalModels = true;
  env.localModelPath = path.resolve(args.modelsRoot) + path.sep;
  env.cacheDir = args.cacheDir ? path.resolve(args.cacheDir) : path.join(path.dirname(args.modelsRoot), 'cache');
  if (args.logLevel && env.backends?.onnx) env.backends.onnx.logLevel = args.logLevel;
  const pcm = readPcm16Mono16k(args.audioPath);
  const audio = new Float32Array(pcm.length / 2);
  for (let i = 0; i < audio.length; i++) audio[i] = pcm.readInt16LE(i * 2) / 32768;
  const pipelineOptions = { dtype: args.dtype ?? 'q4', device: args.device ?? 'cpu', local_files_only: true, subfolder: args.subfolder ?? 'onnx', ...(args.sessionOptions ? { session_options: args.sessionOptions } : {}) };
  const loadStart = performance.now();
  const transcriber = await pipeline('automatic-speech-recognition', args.modelId, pipelineOptions);
  const loadMs = performance.now() - loadStart;
  const decodeOptions = { return_timestamps: args.returnTimestamps ?? true, ...(args.language ? { language: args.language } : {}), ...(args.task ? { task: args.task } : {}), ...(args.decodeOptions ?? {}) };
  const start = performance.now();
  let output, inferenceError = null;
  try { output = await transcriber(audio, decodeOptions); } catch (err) { inferenceError = errorInfo(err); }
  const inferenceMs = performance.now() - start;
  let disposeError = null;
  try { if (typeof transcriber.dispose === 'function') await transcriber.dispose(); } catch (err) { disposeError = errorInfo(err); }
  emit({ ok: !inferenceError, mode, runtime: runtime(), device: args.device ?? 'cpu', dtype: args.dtype ?? 'q4', modelId: args.modelId, pipelineOptions, decodeOptions, loadMs, inferenceMs, disposeError, inferenceError, output });
  if (inferenceError) process.exitCode = 1;
}

async function runSherpaAsr() {
  const sherpa = require(path.join(args.libRoot, 'node_modules', 'sherpa-onnx-node'));
  if (args.externalBuffer === false && typeof sherpa.setExternalBufferEnabled === 'function') sherpa.setExternalBufferEnabled(false);
  const wave = readWaveFloat32(args.audioPath);
  const modelConfig = {
    whisper: { encoder: args.encoder, decoder: args.decoder, language: args.language ?? 'auto', task: 'transcribe', tailPaddings: args.tailPaddings ?? -1 },
    tokens: args.tokens, numThreads: args.threads ?? 4, debug: args.debug ? 1 : 0, provider: args.provider ?? 'cpu',
  };
  const config = { featConfig: { sampleRate: 16000, featureDim: 80 }, modelConfig };
  const loadStart = performance.now();
  const recognizer = args.asyncInit ? await sherpa.OfflineRecognizer.createAsync(config) : new sherpa.OfflineRecognizer(config);
  const loadMs = performance.now() - loadStart;
  const stream = recognizer.createStream();
  stream.acceptWaveform({ samples: wave.samples, sampleRate: wave.sampleRate });
  const start = performance.now();
  let result = null, inferenceError = null;
  try {
    if (args.syncDecode) { recognizer.decode(stream); result = recognizer.getResult(stream); }
    else result = await recognizer.decodeAsync(stream);
  } catch (err) { inferenceError = errorInfo(err); }
  const inferenceMs = performance.now() - start;
  emit({ ok: !inferenceError, mode, runtime: runtime(), provider: args.provider ?? 'cpu', config, versions: { sherpaVersion: sherpa.version, gitSha1: sherpa.gitSha1, onnxruntimeVersion: sherpa.onnxruntimeVersion, addonExports: Object.keys(sherpa).filter(k => /buffer|release|dispose/i.test(k)) }, sampleRate: wave.sampleRate, sampleCount: wave.samples.length, loadMs, inferenceMs, inferenceError, result });
  if (inferenceError) process.exitCode = 1;
}

async function runSherpaDiarization() {
  const sherpa = require(path.join(args.libRoot, 'node_modules', 'sherpa-onnx-node'));
  const wave = readWaveFloat32(args.audioPath);
  const config = {
    segmentation: { pyannote: { model: args.segmentationModel }, numThreads: args.threads ?? 4, debug: args.debug ? 1 : 0, provider: args.provider ?? 'cpu' },
    embedding: { model: args.embeddingModel, numThreads: args.threads ?? 4, debug: args.debug ? 1 : 0, provider: args.provider ?? 'cpu' },
    clustering: { numClusters: args.numClusters ?? -1, threshold: args.threshold ?? 0.5 },
    minDurationOn: args.minDurationOn ?? 0.3, minDurationOff: args.minDurationOff ?? 0.5,
  };
  const loadStart = performance.now();
  const diarizer = new sherpa.OfflineSpeakerDiarization(config);
  const loadMs = performance.now() - loadStart;
  const start = performance.now();
  let segments = null, inferenceError = null;
  try { segments = diarizer.process(wave.samples); } catch (err) { inferenceError = errorInfo(err); }
  const inferenceMs = performance.now() - start;
  emit({ ok: !inferenceError, mode, runtime: runtime(), provider: args.provider ?? 'cpu', config, versions: { sherpaVersion: sherpa.version, gitSha1: sherpa.gitSha1, onnxruntimeVersion: sherpa.onnxruntimeVersion, addonExports: Object.keys(sherpa).filter(k => /buffer|release|dispose/i.test(k)) }, sampleRate: diarizer.sampleRate, inputSampleRate: wave.sampleRate, sampleCount: wave.samples.length, loadMs, inferenceMs, inferenceError, segments });
  if (inferenceError) process.exitCode = 1;
}

try {
  if (mode === 'fugood') await runFugood();
  else if (mode === 'onnx') await runOnnx();
  else if (mode === 'sherpa-asr') await runSherpaAsr();
  else if (mode === 'sherpa-diarization') await runSherpaDiarization();
  else throw new Error('unknown worker mode: ' + mode);
} catch (err) {
  emit({ ok: false, mode, runtime: runtime(), error: errorInfo(err) });
  process.stderr.write('[worker-fatal] ' + (err?.stack ?? err) + '\n');
  process.exitCode = 1;
}
// Some native GPU backends leave worker/handle objects alive after context.release().
// The result is emitted only after the explicit release above; exit once stdout has
// had a short opportunity to flush so a completed run is not mistaken for a hang.
setTimeout(() => process.exit(process.exitCode ?? 0), 200).unref();
