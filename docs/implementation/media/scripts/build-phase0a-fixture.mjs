// Build the committed fixed speech fixture from per-turn PCM WAV files made by
// generate-phase0a-tts.ps1. Pure Node.js; no third-party dependencies.
// Usage: node build-phase0a-fixture.mjs <tts-turns-dir> <output-dir>
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const [turnsDir, outDir] = process.argv.slice(2);
if (!turnsDir || !outDir) throw new Error('usage: build-phase0a-fixture.mjs <tts-turns-dir> <output-dir>');
fs.mkdirSync(outDir, { recursive: true });

function readPcm16MonoWav(file) {
  const b = fs.readFileSync(file);
  if (b.toString('ascii', 0, 4) !== 'RIFF' || b.toString('ascii', 8, 12) !== 'WAVE') throw new Error('not RIFF/WAVE: ' + file);
  let off = 12, fmt = null, data = null;
  while (off + 8 <= b.length) {
    const id = b.toString('ascii', off, off + 4), n = b.readUInt32LE(off + 4);
    if (id === 'fmt ') fmt = { tag: b.readUInt16LE(off + 8), channels: b.readUInt16LE(off + 10), rate: b.readUInt32LE(off + 12), bits: b.readUInt16LE(off + 22) };
    if (id === 'data') data = b.subarray(off + 8, off + 8 + n);
    off += 8 + n + (n & 1);
  }
  if (!fmt || !data) throw new Error('missing fmt/data: ' + file);
  if (fmt.tag !== 1 || fmt.channels !== 1 || fmt.rate !== 16000 || fmt.bits !== 16) throw new Error('expected PCM16 mono 16k: ' + JSON.stringify(fmt));
  return data;
}

function trimSpeech(pcm, rate = 16000, frameMs = 20, threshold = 320) {
  const frame = Math.round(rate * frameMs / 1000) * 2;
  let first = -1, last = -1;
  for (let i = 0; i + frame <= pcm.length; i += frame) {
    let sum = 0;
    for (let j = i; j < i + frame; j += 2) { const s = pcm.readInt16LE(j); sum += s * s; }
    const rms = Math.sqrt(sum / (frame / 2));
    if (rms >= threshold) { if (first < 0) first = i; last = i + frame; }
  }
  if (first < 0) throw new Error('no speech above threshold');
  const pad = Math.round(rate * 0.04) * 2;
  first = Math.max(0, first - pad); last = Math.min(pcm.length, last + pad);
  // Keep sample alignment even.
  first &= ~1; last &= ~1;
  return pcm.subarray(first, last);
}

function silence(ms, rate = 16000) { return Buffer.alloc(Math.round(rate * ms / 1000) * 2); }

const turns = JSON.parse(fs.readFileSync(path.join(turnsDir, 'turns.json'), 'utf8').replace(/^\uFEFF/, ''));
const leadMs = 300, gapMs = 450, tailMs = 200;
const chunks = [silence(leadMs)];
let cursorMs = leadMs;
const outTurns = [];
for (const t of turns) {
  const raw = readPcm16MonoWav(path.join(turnsDir, t.id + '.wav'));
  const pcm = trimSpeech(raw);
  const startMs = cursorMs, endMs = cursorMs + Math.round(pcm.length / 2 / 16);
  chunks.push(pcm);
  outTurns.push({ ...t, startMs, endMs, durationMs: endMs - startMs, rawWavMs: Math.round(raw.length / 2 / 16), pcmSha256: crypto.createHash('sha256').update(pcm).digest('hex') });
  cursorMs = endMs;
  chunks.push(silence(gapMs));
  cursorMs += gapMs;
}
chunks.push(silence(tailMs)); cursorMs += tailMs;
const pcm = Buffer.concat(chunks);
const wav = Buffer.alloc(44 + pcm.length);
wav.write('RIFF', 0, 'ascii'); wav.writeUInt32LE(36 + pcm.length, 4); wav.write('WAVE', 8, 'ascii');
wav.write('fmt ', 12, 'ascii'); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
wav.writeUInt32LE(16000, 24); wav.writeUInt32LE(32000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
wav.write('data', 36, 'ascii'); wav.writeUInt32LE(pcm.length, 40); pcm.copy(wav, 44);
const outWav = path.join(outDir, 'phase0a-fixed-speech-16k-mono.wav');
fs.writeFileSync(outWav, wav);

const truth = {
  schemaVersion: 1,
  fixtureId: 'phase0a-fixed-speech-v1',
  file: 'phase0a-fixed-speech-16k-mono.wav',
  format: { container: 'WAV', codec: 'pcm_s16le', sampleRate: 16000, channels: 1, bitsPerSample: 16 },
  durationMs: cursorMs,
  sha256: crypto.createHash('sha256').update(wav).digest('hex'),
  pcmSha256: crypto.createHash('sha256').update(pcm).digest('hex'),
  provenance: {
    kind: 'synthetic-local-tts',
    generator: 'Windows System.Speech.Synthesis.SpeechSynthesizer via PowerShell; no network or external service',
    voices: ['Microsoft Huihui Desktop (zh-CN, female)', 'Microsoft Zira Desktop (en-US, female)'],
    rate: 0, volume: 100,
    construction: `per-turn TTS -> RMS gate >=320/32768 on 20 ms frames, keep 40 ms speech padding -> ${leadMs} ms lead-in, ${gapMs} ms inter-turn gap, ${tailMs} ms tail-out`,
    limitation: 'Synthetic speech, only two installed voices, one female per language; not a field recording or multi-speaker human benchmark.'
  },
  truth: { language: 'bilingual zh-CN/en-US', turns: outTurns }
};
fs.writeFileSync(path.join(outDir, 'phase0a-fixture-truth.json'), JSON.stringify(truth, null, 2) + '\n');
console.log(JSON.stringify({ wav: outWav, bytes: wav.length, durationMs: cursorMs, sha256: truth.sha256, turns: outTurns.map(t => [t.id, t.speaker, t.startMs, t.endMs]) }, null, 2));
