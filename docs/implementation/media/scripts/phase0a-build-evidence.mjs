#!/usr/bin/env node
// Assemble the committed phase 0A raw evidence JSON from the external spike
// directory's per-run outputs, asset manifest and fixture truth. No model is
// loaded and no GPU work is performed here.
// Usage: node phase0a-build-evidence.mjs [--root <dir>] [--out <file>] [--decisions <json>]
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';

function argValue(flag) { const i = process.argv.indexOf(flag); return i >= 0 ? process.argv[i + 1] : undefined; }
const root = path.resolve(argValue('--root') || process.env.PHASE0A_ROOT || 'C:\\Users\\ellio\\.dsh\\media-spike\\phase0a');
const out = path.resolve(argValue('--out') || path.join(root, 'results', 'phase0a-evidence.json'));
const decisionsPath = argValue('--decisions');
const readJson = p => JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, ''));
const spawnOut = (file, args, options = {}) => { const r = spawnSync(file, args, { windowsHide: true, encoding: 'utf8', timeout: 30000, ...options }); return { status: r.status, stdout: String(r.stdout ?? '').trim(), stderr: String(r.stderr ?? '').trim(), error: r.error ? String(r.error.message) : null }; };
const giB = n => Math.round((n / (1024 ** 3)) * 100) / 100;
const miB = n => Math.round((n / (1024 ** 2)) * 100) / 100;

function readAsarPackageVersion(asarPath) {
  try {
    const fd = fs.openSync(asarPath, 'r');
    const b = Buffer.alloc(16); fs.readSync(fd, b, 0, 16, 0);
    const headerPayload = b.readUInt32LE(4);
    const jsonLength = b.readUInt32LE(12);
    const hb = Buffer.alloc(jsonLength); fs.readSync(fd, hb, 0, jsonLength, 16);
    const h = JSON.parse(hb.toString('utf8'));
    const e = h.files['package.json'];
    if (!e?.offset) return null;
    const d = Buffer.alloc(e.size); fs.readSync(fd, d, 0, e.size, 8 + headerPayload + Number(e.offset));
    const p = JSON.parse(d.toString('utf8')); return { name: p.name, version: p.version, description: p.description };
  } catch (err) { return { error: String(err.message) }; }
}

const assets = readJson(path.join(root, 'results', 'assets.json'));
const truth = readJson(path.join(root, 'fixture', 'phase0a-fixture-truth.json'));
const runsDir = path.join(root, 'results', 'runs');
const probeIds = ['sherpa-readwave-electron-failure', 'sherpa-readwave-node26-success', 'debug-fugood-cuda-q5-node26', 'debug-fugood-cuda-nogpu', 'debug-fugood-cuda-noflash', 'debug-fugood-cuda-defaultinit', 'debug-sherpa-asr-cpu-zh'];
const allRunFiles = fs.existsSync(runsDir) ? fs.readdirSync(runsDir).filter(f => f.endsWith('.json')).sort() : [];
const runFiles = allRunFiles.filter(f => !f.startsWith('debug-') && !probeIds.includes(f.slice(0, -5)));
const runs = runFiles.map(f => readJson(path.join(runsDir, f)));
const probes = probeIds.map(id => path.join(runsDir, id + '.json')).filter(p => fs.existsSync(p)).map(p => ({ ...readJson(p), id: path.basename(p, '.json') }));
const failedProbes = probes.filter(p => p.ok === false || p.worker?.ok === false || p.exit?.code !== 0 && p.exit?.code != null);

const gpu = spawnOut('nvidia-smi.exe', ['--query-gpu=name,driver_version,memory.total,memory.used,memory.free,utilization.gpu', '--format=csv,noheader,nounits']);
const gpuParts = gpu.stdout.split(/\r?\n/)[0].split(',').map(s => s.trim());
const ffmpeg = spawnOut('ffmpeg', ['-version']).stdout.split(/\r?\n/)[0];
const ffprobe = spawnOut('ffprobe', ['-version']).stdout.split(/\r?\n/)[0];
const electronExe = 'D:\\DeepSeek Harness\\DeepSeek Harness.exe';
const electron = spawnOut(electronExe, ['-p', 'JSON.stringify(process.versions)'], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } });
let electronVersions = null; try { electronVersions = JSON.parse(electron.stdout); } catch {}
const dshAsar = 'D:\\DeepSeek Harness\\resources\\app.asar';
const dshPkg = fs.existsSync(dshAsar) ? readAsarPackageVersion(dshAsar) : null;
const diskInfo = drive => { try { const s = fs.statfsSync(drive + ':\\'); return { drive, totalBytes: s.blocks * s.bsize, freeBytes: s.bavail * s.bsize, totalGiB: giB(s.blocks * s.bsize), freeGiB: giB(s.bavail * s.bsize) }; } catch (err) { return { drive, error: String(err.message) }; } };

const baseline = {
  capturedAt: new Date().toISOString(),
  os: { platform: process.platform, arch: process.arch, release: os.release(), version: os.version?.() ?? null, hostname: os.hostname() },
  cpu: { model: os.cpus()?.[0]?.model ?? null, logicalCores: os.cpus()?.length ?? null },
  memory: { totalBytes: os.totalmem(), freeBytes: os.freemem(), totalGiB: giB(os.totalmem()), freeGiBAtEvidenceBuild: giB(os.freemem()) },
  gpu: { name: gpuParts[0] ?? null, driverVersion: gpuParts[1] ?? null, memoryTotalMiB: Number(gpuParts[2]), memoryUsedMiBAtEvidenceBuild: Number(gpuParts[3]), memoryFreeMiBAtEvidenceBuild: Number(gpuParts[4]), utilizationPctAtEvidenceBuild: gpuParts[5] === undefined ? null : Number(gpuParts[5]), nvidiaSmiRaw: gpu.stdout },
  disksAtEvidenceBuild: [diskInfo('C'), diskInfo('D')],
  runtime: { shellNode: process.versions.node, shellNodeExecutable: process.execPath, electronAsNode: electronVersions ? { electron: electronVersions.electron, node: electronVersions.node, modules: electronVersions.modules, napi: electronVersions.napi, chrome: electronVersions.chrome, v8: electronVersions.v8, invocation: 'ELECTRON_RUN_AS_NODE=1 "D:\\DeepSeek Harness\\DeepSeek Harness.exe"' } : { error: electron.error, stderr: electron.stderr }, dshInstalledPackage: dshPkg },
  ffmpeg: { versionLine: ffmpeg, ffprobeVersionLine: ffprobe },
};

const methodology = {
  spikeRoot: root,
  noPython: 'No Python/conda interpreter, package manager or pip install was used for runtime inference or fixture creation. Fixture generation used Windows PowerShell System.Speech; all downloads/runtimes/caches/temp files/results are below the external C: spike root.',
  fixture: {
    id: truth.fixtureId, file: truth.file, durationMs: truth.durationMs, sha256: truth.sha256, format: truth.format,
    provenance: truth.provenance, truthTurns: truth.truth.turns.map(t => ({ id: t.id, speaker: t.speaker, language: t.language, voice: t.voice, text: t.text, startMs: t.startMs, endMs: t.endMs })),
    extendedAudio: 'phase0a-extended-8x.wav is the same fixture PCM repeated 8 times (238,880 ms) only for in-flight cancellation/force-kill tests; all normal latency/quality runs use the 29.86 s fixture.',
    limitation: 'Synthetic bilingual speech with only two installed System.Speech voices; not human/field audio and not a multi-speaker benchmark.',
  },
  gpuAdmission: 'Every GPU run acquires exclusive mkdir lock C:\\Users\\ellio\\.dsh\\media-spike\\gpu.lock, retries with backoff, treats locks older than 45 minutes as stale, releases only its own token, and verifies process/VRAM cleanup before release. CPU runs are not GPU-locked.',
  telemetry: 'nvidia-smi sampled every 100 ms for total GPU memory.used/memory.free/utilization and per-PID compute-apps used_memory. processVramPeakMiB is the maximum nvidia-smi per-PID reading for the candidate PID (zero means not observed). Vulkan/DirectML processes may not be listed as compute apps; gpuUsedPeakMiB / gpuUsedDeltaPeakMiB / gpuFreeMinMiB are baseline-relative observations and can include desktop noise. Sampling can miss sub-100 ms spikes.',
  timing: 'wallMs is child spawn to exit. loadMs is the candidate load phase (for whisper-cli, parsed whisper_print_timings load time). inferenceMs is the decode/transcribe call duration (for whisper-cli, parsed total time minus load time). rtfWall=wallMs/audioDurationMs; rtfInference=inferenceMs/audioDurationMs. These are single-run observations on one synthetic sample, not promises or benchmark-grade medians.',
  quality: 'Normalized character error rate (CER) ignores case, Unicode punctuation/symbols and whitespace. latinWordWer compares [a-z0-9]+ words; cjkCharCer compares Han characters. Turn mapping uses largest temporal overlap of returned segments. Diarization DER is an approximate 10 ms frame comparison with a 250 ms collar around truth turn boundaries; purity is co-speech frame cluster purity; consistentTurnAssignment checks that truth SPK_A/B map one-to-one to different predicted speakers across turns. No calibrated confidence or general accuracy claim is made from this single sample.',
  cleanup: {
    normal: 'Natural completion followed by process-exit and nvidia-smi after-sampling.',
    cancellation: 'For @fugood/whisper.node, calls the package stop() API (cooperative abort) and then release(). For whisper-cli, ONNX Runtime and sherpa-onnx-node, no cooperative in-flight abort API was found/used in this spike; the parent AbortSignal-equivalent path terminates the child process tree via taskkill.exe /PID <pid> /T /F. This is process-level cancellation, not a graceful decode abort.',
    forceKill: 'Bypasses the harness cleanup path: parent sends taskkill.exe /PID <pid> /F to the main child PID only while the extended audio job is in flight; the OS must reclaim the process/VRAM. Workers/sidecars do not spawn grandchildren in these runs.',
    checks: 'pidAlive(pid) is checked after exit; nvidia-smi per-PID memory and total GPU used/free are sampled after exit until process gone and GPU total returns within the recorded tolerance (default baseline+160 MiB) or the post-exit observation window ends. A live process triggers emergency process-tree cleanup. GPU total used is not an exclusive ownership counter.',
  },
  electronScope: 'Main runs were executed with the installed Electron 44.11.5 binary in ELECTRON_RUN_AS_NODE=1 mode (Node 24.22.3), which exercises its Node runtime, N-API loading and child_process spawning. This is not a full browser/renderer or packaged asar/unpacked plugin integration test.',
  hashes: 'SHA-256 values were computed from the exact files on disk. For GitHub release assets and Hugging Face LFS files, expected hashes came from the pinned release API/HF metadata and are compared in the asset manifest.',
  storageNote: 'The asset manifest directoryBytes/totalSpikeBytes record the measured peak external storage before pruning. After hashing and building the CUDA overlay, downloaded archives (whisper zip, sherpa CUDA archive, fugood CUDA tarball, sherpa tiny archive) and the duplicate extracted sherpa CUDA tree were deleted to keep C: free space above the 4 GB operating floor while another ticket was also downloading on C:. Models, the working runtimes, results and evidence remain; the manifest retains the hashes/sizes of pruned artifacts. Retained bytes at evidence build are reported separately.',
  pruning: { removedAfterHashing: ['downloads/whisper-cublas-12.4.0-bin-x64.zip', 'downloads/sherpa-onnx-v2.0.4-cuda-12.x-cudnn-9.x-onnxruntime1.28.2-win-x64-cuda.tar.bz2', 'downloads/node-whisper-win32-x64-cuda-1.2.0-rc.3.tgz', 'downloads/sherpa-onnx-whisper-tiny.tar.bz2', 'tools/sherpa-cuda-2.0.4 (duplicate extraction; overlay tools/sherpa-cuda-overlay retained)'] },
};

function dirBytesNow(dir) { let total = 0; if (!fs.existsSync(dir)) return 0; for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const p = path.join(dir, e.name); if (e.isDirectory()) total += dirBytesNow(p); else if (e.isFile()) total += fs.statSync(p).size; } return total; }
const retainedByDir = Object.fromEntries(['models','tools','fixture','results','logs','jobs','tmp','npm-cache'].map(d => [d, dirBytesNow(path.join(root, d))]));
const retainedBytes = dirBytesNow(root);
const evidence = {
  schemaVersion: 1, ticket: 17, spec: 16, title: '阶段 0A：语音与说话人本地运行时真机验证', generatedAt: new Date().toISOString(),
  environmentBaseline: baseline, methodology, fixture: methodology.fixture, assets: { schemaVersion: assets.schemaVersion, generatedAt: assets.generatedAt, root: assets.root, peakDirectoryBytesBeforePruning: assets.directoryBytes, peakTotalSpikeBytesBeforePruning: assets.totalSpikeBytes, retainedBytesAtEvidenceBuild: retainedBytes, retainedByDirAtEvidenceBuild: retainedByDir, items: assets.assets },
  runs, probes, failedProbes,
  decisions: decisionsPath && fs.existsSync(decisionsPath) ? readJson(decisionsPath) : null,
};
fs.writeFileSync(out, JSON.stringify(evidence, null, 2) + '\n');
console.log(JSON.stringify({ out, runs: runs.map(r => r.id), probes: probes.map(p => p.id), failedProbes: failedProbes.map(p => p.id), retainedBytes, bytes: fs.statSync(out).size, decisionsIncluded: Boolean(evidence.decisions), environment: { gpu: baseline.gpu.name, driver: baseline.gpu.driverVersion, freeMiB: baseline.gpu.memoryFreeMiBAtEvidenceBuild, electron: baseline.runtime.electronAsNode.electron, electronNode: baseline.runtime.electronAsNode.node, dsh: baseline.runtime.dshInstalledPackage?.version, shellNode: baseline.runtime.shellNode, disks: baseline.disksAtEvidenceBuild.map(d => ({ drive: d.drive, freeGiB: d.freeGiB })) } }, null, 2));
