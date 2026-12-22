// Controlled diarization worker: loaded in a child process so cancellation/timeout can kill its whole process tree.
import { createRequire } from 'node:module';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

function fail(message: string): never { process.stderr.write(message + '\n'); process.exit(1); }

function main(): void {
  const args = process.argv.slice(2);
  let jobPath: string | undefined;
  let outPath: string | undefined;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--job') jobPath = args[i + 1];
    else if (args[i] === '--out') outPath = args[i + 1];
  }
  if (jobPath === undefined || outPath === undefined) fail('diarization worker requires --job and --out');
  let job: { modulePath: string; audioPath: string; segmentationModelPath: string; embeddingModelPath: string; sampleRate: number; threads: number; threshold: number; numClusters: number; minDurationOn: number; minDurationOff: number };
  try { job = JSON.parse(readFileSync(jobPath, 'utf8')); } catch { fail('diarization worker could not read its job'); }
  if (!existsSync(job.audioPath) || !statSync(job.audioPath).isFile()) fail('diarization audio window is missing');
  if (!Number.isInteger(job.sampleRate) || job.sampleRate !== 16000) fail('diarization worker requires 16 kHz audio');
  let audio: Float32Array;
  try {
    const bytes = statSync(job.audioPath).size;
    if (bytes <= 0 || bytes % 4 !== 0 || bytes > 1024 * 1024 * 1024) fail('diarization audio window has an invalid size');
    const buffer = readFileSync(job.audioPath);
    const copied = buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + bytes);
    audio = new Float32Array(copied as ArrayBuffer);
  } catch { fail('diarization audio window could not be read'); }
  let sherpa: { OfflineSpeakerDiarization: new (config: unknown) => { process(samples: Float32Array): { start: number; end: number; speaker: number | string }[] } };
  try {
    const req = createRequire(resolve(job.modulePath));
    sherpa = req(job.modulePath);
  } catch { fail('sherpa-onnx-node could not be loaded from the configured runtime'); }
  try {
    const config = {
      segmentation: { pyannote: { model: job.segmentationModelPath }, numThreads: job.threads, debug: 0, provider: 'cpu' },
      embedding: { model: job.embeddingModelPath, numThreads: job.threads, debug: 0, provider: 'cpu' },
      clustering: { numClusters: job.numClusters, threshold: job.threshold },
      minDurationOn: job.minDurationOn, minDurationOff: job.minDurationOff,
    };
    const diarizer = new sherpa.OfflineSpeakerDiarization(config);
    const raw = diarizer.process(audio);
    const segments = raw.map((entry) => ({
      startMs: Math.max(0, Math.round(entry.start * 1000)),
      endMs: Math.round(entry.end * 1000),
      speakerId: String(entry.speaker),
    }));
    writeFileSync(outPath, JSON.stringify({ segments }), 'utf8');
  } catch { fail('local diarization inference failed'); }
}

main();
