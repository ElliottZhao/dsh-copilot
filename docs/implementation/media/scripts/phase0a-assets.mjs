#!/usr/bin/env node
// Hash the pinned runtime/model artifacts and npm package payloads used by the
// phase 0A spike. Reads only files below the external spike root; writes a
// JSON manifest. Usage: node phase0a-assets.mjs [--root <dir>] [--out <file>]
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

function argValue(flag) { const i = process.argv.indexOf(flag); return i >= 0 ? process.argv[i + 1] : undefined; }
const root = path.resolve(argValue('--root') || process.env.PHASE0A_ROOT || 'C:\\Users\\ellio\\.dsh\\media-spike\\phase0a');
const out = path.resolve(argValue('--out') || path.join(root, 'results', 'assets.json'));
fs.mkdirSync(path.dirname(out), { recursive: true });
function abs(rel) { return path.join(root, ...rel.split('/')); }
function sha256(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256'); const s = fs.createReadStream(file);
    s.on('error', reject); s.on('data', d => h.update(d)); s.on('end', () => resolve(h.digest('hex')));
  });
}
async function fileEntry(rel) {
  const p = abs(rel);
  if (!fs.existsSync(p)) return { path: rel, missing: true };
  const st = fs.statSync(p);
  if (!st.isFile()) throw new Error('not a file: ' + p);
  return { path: rel, bytes: st.size, sha256: await sha256(p) };
}
function walk(relDir) {
  const out = []; const p = abs(relDir);
  if (!fs.existsSync(p)) return out;
  for (const ent of fs.readdirSync(p, { withFileTypes: true })) {
    const rel = relDir + '/' + ent.name;
    if (ent.isDirectory()) out.push(...walk(rel)); else if (ent.isFile()) out.push(rel);
  }
  return out.sort();
}
function dirBytes(relDir) { return walk(relDir).reduce((n, r) => n + fs.statSync(abs(r)).size, 0); }
async function filesFor(rels) { const out = []; for (const r of rels) out.push(await fileEntry(r)); return out; }
async function pkgMeta(rel) { const p = abs(rel); if (!fs.existsSync(p)) return { path: rel, missing: true }; const j = JSON.parse(fs.readFileSync(p, 'utf8')); return { path: rel, name: j.name, version: j.version, license: j.license ?? null }; }

const defs = [
  {
    id: 'whisper-cpp-win-cublas-12.4.0-v1.9.2', role: 'runtime', version: 'v1.9.2',
    description: 'Official whisper.cpp Windows x64 CUDA 12.4 prebuilt archive (whisper-cli sidecar)',
    sourceUrl: 'https://github.com/ggml-org/whisper.cpp/releases/download/v1.9.2/whisper-cublas-12.4.0-bin-x64.zip',
    releaseUrl: 'https://github.com/ggml-org/whisper.cpp/releases/tag/v1.9.2',
    license: { name: 'MIT', evidenceUrl: 'https://github.com/ggml-org/whisper.cpp/blob/v1.9.2/LICENSE' },
    expectedBytes: 670611449, expectedSha256: '443110ddaad70d4290ab2e77179e31cf712035bbc4fad56bb4519a90c917b39c',
    files: ['downloads/whisper-cublas-12.4.0-bin-x64.zip', ...walk('tools/whisper-cpp-1.9.2-cuda12.4')],
  },
  {
    id: 'whisper-large-v3-turbo-q5_0-ggml', role: 'model', version: 'ggml-large-v3-turbo-q5_0.bin',
    description: 'Whisper large-v3-turbo ggml Q5_0, downloaded from ggerganov/whisper.cpp',
    sourceUrl: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo-q5_0.bin',
    license: { name: 'MIT', evidenceUrl: 'https://huggingface.co/ggerganov/whisper.cpp', upstreamUrl: 'https://huggingface.co/openai/whisper-large-v3-turbo' },
    expectedBytes: 574041195, expectedSha256: '394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2',
    files: ['models/ggml-large-v3-turbo-q5_0.bin'],
  },
  {
    id: 'whisper-large-v3-turbo-q8_0-ggml', role: 'model', version: 'ggml-large-v3-turbo-q8_0.bin',
    description: 'Whisper large-v3-turbo ggml Q8_0, downloaded from ggerganov/whisper.cpp',
    sourceUrl: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo-q8_0.bin',
    license: { name: 'MIT', evidenceUrl: 'https://huggingface.co/ggerganov/whisper.cpp', upstreamUrl: 'https://huggingface.co/openai/whisper-large-v3-turbo' },
    expectedBytes: 874188075, expectedSha256: '317eb69c11673c9de1e1f0d459b253999804ec71ac4c23c17ecf5fbe24e259a1',
    files: ['models/ggml-large-v3-turbo-q8_0.bin'],
  },
  {
    id: 'fugood-whisper-node', role: 'runtime', version: '1.2.0-rc.3',
    description: '@fugood/whisper.node + @fugood/node-whisper-win32-x64 (CPU, CUDA, Vulkan) N-API packages',
    sourceUrl: 'https://registry.npmjs.org/@fugood/whisper.node/-/whisper.node-1.2.0-rc.3.tgz',
    repositoryUrl: 'https://github.com/whisper-node/whisper.node',
    license: { name: 'MIT', evidenceUrl: 'https://registry.npmjs.org/@fugood/whisper.node/1.2.0-rc.3' },
    packageFiles: ['tools/fugood-whisper/node_modules/@fugood/whisper.node/package.json','tools/fugood-whisper/node_modules/@fugood/node-whisper-win32-x64/package.json','tools/fugood-whisper/node_modules/@fugood/node-whisper-win32-x64-cuda/package.json','tools/fugood-whisper/node_modules/@fugood/node-whisper-win32-x64-vulkan/package.json'],
    files: ['tools/fugood-whisper/node_modules/@fugood/whisper.node/LICENSE','tools/fugood-whisper/node_modules/@fugood/whisper.node/lib/index.js','tools/fugood-whisper/node_modules/@fugood/whisper.node/lib/binding.js','tools/fugood-whisper/node_modules/@fugood/node-whisper-win32-x64/index.node','tools/fugood-whisper/node_modules/@fugood/node-whisper-win32-x64-cuda/index.node','tools/fugood-whisper/node_modules/@fugood/node-whisper-win32-x64-vulkan/index.node'],
  },
  {
    id: 'transformers-js-and-onnxruntime-node', role: 'runtime', version: '@huggingface/transformers@4.3.2 + onnxruntime-node@1.30.0',
    description: 'Transformers.js automatic-speech-recognition pipeline and ONNX Runtime Node prebuilt with CPU/DirectML',
    sourceUrl: 'https://registry.npmjs.org/@huggingface/transformers/-/transformers-4.3.2.tgz',
    extraSourceUrls: ['https://registry.npmjs.org/onnxruntime-node/-/onnxruntime-node-1.30.0.tgz'],
    license: { name: 'Apache-2.0 (Transformers.js); MIT (onnxruntime-node)', evidenceUrl: 'https://registry.npmjs.org/@huggingface/transformers/4.3.2' },
    packageFiles: ['tools/transformers/node_modules/@huggingface/transformers/package.json','tools/transformers/node_modules/onnxruntime-node/package.json','tools/transformers/node_modules/onnxruntime-common/package.json'],
    files: ['tools/transformers/package.json','tools/transformers/package-lock.json','tools/transformers/node_modules/@huggingface/transformers/LICENSE','tools/transformers/node_modules/@huggingface/transformers/dist/transformers.node.mjs','tools/transformers/node_modules/onnxruntime-node/bin/napi-v6/win32/x64/onnxruntime.dll','tools/transformers/node_modules/onnxruntime-node/bin/napi-v6/win32/x64/onnxruntime_binding.node','tools/transformers/node_modules/onnxruntime-node/bin/napi-v6/win32/x64/DirectML.dll'],
  },
  {
    id: 'onnx-whisper-large-v3-turbo-timestamped-q4', role: 'model', version: 'onnx-community/whisper-large-v3-turbo_timestamped @ b3f77bf9a8c4d5ea3415827033d1ffea7955fd9a',
    description: 'Timestamped ONNX Whisper large-v3-turbo q4 encoder/decoder + config/tokenizer files',
    sourceUrl: 'https://huggingface.co/onnx-community/whisper-large-v3-turbo_timestamped/tree/b3f77bf9a8c4d5ea3415827033d1ffea7955fd9a',
    license: { name: 'MIT (upstream openai/whisper-large-v3-turbo); ONNX export repository declares no license metadata or LICENSE file', upstreamUrl: 'https://huggingface.co/openai/whisper-large-v3-turbo' },
    files: walk('models/whisper-large-v3-turbo_timestamped'),
  },
  {
    id: 'sherpa-onnx-node', role: 'runtime', version: 'sherpa-onnx-node@2.0.4 + sherpa-onnx-win-x64@2.0.4 (CPU npm)',
    description: 'sherpa-onnx Node addon and Windows x64 CPU platform package',
    sourceUrl: 'https://registry.npmjs.org/sherpa-onnx-node/-/sherpa-onnx-node-2.0.4.tgz',
    extraSourceUrls: ['https://registry.npmjs.org/sherpa-onnx-win-x64/-/sherpa-onnx-win-x64-2.0.4.tgz'],
    repositoryUrl: 'https://github.com/k2-fsa/sherpa-onnx',
    license: { name: 'Apache-2.0', evidenceUrl: 'https://registry.npmjs.org/sherpa-onnx-node/2.0.4' },
    packageFiles: ['tools/sherpa/node_modules/sherpa-onnx-node/package.json','tools/sherpa/node_modules/sherpa-onnx-win-x64/package.json'],
    files: ['tools/sherpa/package.json','tools/sherpa/package-lock.json','tools/sherpa/node_modules/sherpa-onnx-node/addon.js','tools/sherpa/node_modules/sherpa-onnx-node/non-streaming-asr.js','tools/sherpa/node_modules/sherpa-onnx-node/non-streaming-speaker-diarization.js','tools/sherpa/node_modules/sherpa-onnx-win-x64/sherpa-onnx.node','tools/sherpa/node_modules/sherpa-onnx-win-x64/sherpa-onnx-c-api.dll','tools/sherpa/node_modules/sherpa-onnx-win-x64/onnxruntime.dll','tools/sherpa/node_modules/sherpa-onnx-win-x64/onnxruntime_providers_shared.dll'],
  },
  {
    id: 'sherpa-onnx-v2.0.4-win-x64-cuda12', role: 'runtime', version: 'v2.0.4 CUDA 12.x/cuDNN 9.x/ONNX Runtime 1.28.2 Windows x64 archive',
    description: 'Official sherpa-onnx Windows CUDA archive extracted for provider=cuda experiments',
    sourceUrl: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/v2.0.4/sherpa-onnx-v2.0.4-cuda-12.x-cudnn-9.x-onnxruntime1.28.2-win-x64-cuda.tar.bz2',
    releaseUrl: 'https://github.com/k2-fsa/sherpa-onnx/releases/tag/v2.0.4',
    license: { name: 'Apache-2.0 (sherpa-onnx project); bundled third-party runtime libraries retain their own licenses (see archive files)', evidenceUrl: 'https://github.com/k2-fsa/sherpa-onnx/blob/v2.0.4/LICENSE' },
    expectedBytes: 607010805,
    files: ['downloads/sherpa-onnx-v2.0.4-cuda-12.x-cudnn-9.x-onnxruntime1.28.2-win-x64-cuda.tar.bz2', ...walk('tools/sherpa-cuda-2.0.4')],
  },
  {
    id: 'sherpa-whisper-tiny-asr-model', role: 'model', version: 'sherpa-onnx-whisper-tiny (int8 encoder/decoder actually loaded)',
    description: 'Compact sherpa Whisper tiny ONNX export used only to exercise sherpa CPU/CUDA runtime routes',
    sourceUrl: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-whisper-tiny.tar.bz2',
    license: { name: 'Apache-2.0 (OpenAI Whisper tiny weights); sherpa-onnx conversion/runtime Apache-2.0; archive contains no LICENSE file', upstreamUrl: 'https://huggingface.co/openai/whisper-tiny' },
    expectedBytes: 116204861,
    files: ['downloads/sherpa-onnx-whisper-tiny.tar.bz2','models/sherpa-whisper-tiny/sherpa-onnx-whisper-tiny/tiny-encoder.int8.onnx','models/sherpa-whisper-tiny/sherpa-onnx-whisper-tiny/tiny-decoder.int8.onnx','models/sherpa-whisper-tiny/sherpa-onnx-whisper-tiny/tiny-tokens.txt'],
  },
  {
    id: 'pyannote-segmentation-3-0-onnx', role: 'diarization-model', version: 'csukuangfj/sherpa-onnx-pyannote-segmentation-3-0 @ 9403a6902bb58e3d5ae8c7e77c3422de279db2e0',
    description: 'Pyannote segmentation 3.0 ONNX export used by OfflineSpeakerDiarization',
    sourceUrl: 'https://huggingface.co/csukuangfj/sherpa-onnx-pyannote-segmentation-3-0/resolve/main/model.onnx',
    license: { name: 'MIT', evidenceUrl: 'https://huggingface.co/csukuangfj/sherpa-onnx-pyannote-segmentation-3-0/blob/main/LICENSE' },
    files: ['models/diarization/segmentation-3.0.onnx'],
  },
  {
    id: '3dspeaker-eres2net-base-zh-cn-onnx', role: 'diarization-model', version: '3dspeaker_speech_eres2net_base_sv_zh-cn_3dspeaker_16k.onnx',
    description: '3D-Speaker ERes2Net base speaker embedding model used by OfflineSpeakerDiarization',
    sourceUrl: 'https://huggingface.co/csukuangfj/speaker-embedding-models/resolve/main/3dspeaker_speech_eres2net_base_sv_zh-cn_3dspeaker_16k.onnx',
    upstreamUrl: 'https://modelscope.cn/models/iic/speech_eres2net_base_sv_zh-cn_3dspeaker_16k',
    license: { name: 'Apache-2.0 (upstream ModelScope model metadata); HF mirror repo declares no license metadata or LICENSE file', evidenceUrl: 'https://modelscope.cn/api/v1/models/iic/speech_eres2net_base_sv_zh-cn_3dspeaker_16k' },
    files: ['models/diarization/3dspeaker_eres2net_base_zh-cn.onnx'],
  },
];

const assets = [];
for (const d of defs) {
  const files = await filesFor([...new Set([...(d.files ?? []), ...(d.packageFiles ?? [])])]);
  const packages = [];
  for (const p of d.packageFiles ?? []) packages.push(await pkgMeta(p));
  const primary = files.find(f => f.path === d.files?.[0]);
  assets.push({ id: d.id, role: d.role, version: d.version, description: d.description, sourceUrl: d.sourceUrl, ...(d.extraSourceUrls ? { extraSourceUrls: d.extraSourceUrls } : {}), ...(d.releaseUrl ? { releaseUrl: d.releaseUrl } : {}), ...(d.repositoryUrl ? { repositoryUrl: d.repositoryUrl } : {}), ...(d.upstreamUrl ? { upstreamUrl: d.upstreamUrl } : {}), license: d.license, expectedBytes: d.expectedBytes ?? null, expectedSha256: d.expectedSha256 ?? null, primaryFile: primary ?? null, packages, files, missingFiles: files.filter(f => f.missing).map(f => f.path) });
}

const manifest = { schemaVersion: 1, generatedAt: new Date().toISOString(), root, assets, directoryBytes: Object.fromEntries(['downloads','models','tools','npm-cache','tmp','results'].map(d => [d, dirBytes(d)])), totalSpikeBytes: ['downloads','models','tools','npm-cache','tmp','results'].reduce((n, d) => n + dirBytes(d), 0) };
fs.writeFileSync(out, JSON.stringify(manifest, null, 2) + '\n');
console.log(JSON.stringify({ out, assets: assets.map(a => ({ id: a.id, primary: a.primaryFile ? { bytes: a.primaryFile.bytes, sha256: a.primaryFile.sha256, expectedMatch: a.expectedSha256 ? a.primaryFile.sha256 === a.expectedSha256 : null, expectedBytesMatch: a.expectedBytes ? a.primaryFile.bytes === a.expectedBytes : null } : null, missingFiles: a.missingFiles.length })), directoryBytes: manifest.directoryBytes, totalSpikeBytes: manifest.totalSpikeBytes }, null, 2));
