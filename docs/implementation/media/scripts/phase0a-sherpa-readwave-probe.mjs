// Minimal probe of sherpa-onnx-node readWave in a given runtime. Preserves the
// exact Electron 44 error that motivated parsing WAV to a JS-owned Float32Array
// in the spike worker. Usage: node phase0a-sherpa-readwave-probe.mjs <sherpa-tools-root> <wav>
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const [libRoot, audioPath] = process.argv.slice(2);
const runtime = { node: process.versions.node, electron: process.versions.electron ?? null, napi: process.versions.napi, execPath: process.execPath, runAsNode: process.versions.electron ? (process.env.ELECTRON_RUN_AS_NODE === '1' ? true : null) : null };
let out;
try {
  const sherpa = require(path.join(libRoot, 'node_modules', 'sherpa-onnx-node'));
  const wave = sherpa.readWave(audioPath);
  out = { id: 'sherpa-readwave-probe', ok: true, runtime, sherpaVersion: sherpa.version, sampleRate: wave.sampleRate, sampleCount: wave.samples?.length };
} catch (err) {
  out = { id: 'sherpa-readwave-probe', ok: false, runtime, error: { name: err?.name, message: String(err?.message ?? err), stack: String(err?.stack ?? '').split('\n').slice(0, 6).join('\n') } };
  process.exitCode = 1;
}
console.log('__PHASE0A_PROBE__' + JSON.stringify(out));
