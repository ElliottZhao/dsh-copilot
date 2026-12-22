import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { MediaError, MediaService, parseWhisperCppJson, buildWhisperCppArgs, buildFfmpegWindowArgs, createWhisperCppSpeechAnalyzer, createManagedSpeechAnalyzer, runToolProcess } from '../dist/index.js';
import { makeTempDir, cleanupDir, waitUntil, makeFakeProbe, audioProbeResult, makeClock, makeIds } from '../test-support/harness.mjs';

function isAlive(pid) { try { process.kill(pid, 0); return true; } catch (error) { return error?.code !== 'ESRCH'; } }

test('whisper.cpp sidecar adapter parses segment-only offsets into canonical milliseconds and builds argv arrays without shell strings', () => {
  const window = { startMs: 30000, endMs: 60000 };
  const parsed = parseWhisperCppJson({
    result: { language: 'en' },
    transcription: [
      { offsets: { from: 0, to: 3780 }, text: '  Hello world.  ' },
      { offsets: { from: 3780, to: 3780 }, text: 'zero length is skipped' },
      { offsets: { from: 12000, to: 999999 }, text: 'clamped to the analyzed window' },
      { timestamps: { from: '00:00:04,680', to: '00:00:07,460' }, text: 'timestamp fallback' },
      { offsets: { from: 1, to: 2 }, text: '   ' },
    ],
  }, window);
  assert.equal(parsed.language, 'en');
  assert.equal(parsed.segments.length, 3);
  assert.deepEqual(parsed.segments[0], { startMs: 30000, endMs: 33780, text: 'Hello world.', confidence: 0, basis: 'observed' });
  assert.deepEqual(parsed.segments[1], { startMs: 34680, endMs: 37460, text: 'timestamp fallback', confidence: 0, basis: 'observed' });
  assert.equal(parsed.segments[2].startMs, 42000);
  assert.equal(parsed.segments[2].endMs, 60000, 'offsets beyond the window are clamped, never advertised outside it');
  assert.equal(JSON.stringify(parsed).includes('word'), false, 'no word-level timestamps are claimed');
  for (const malformed of [null, {}, { transcription: 'no' }, { transcription: [null] }, { transcription: [{ offsets: { from: 'x', to: 2 }, text: 'bad' }, { offsets: { from: 0, to: 2 }, text: 'x'.repeat(9000) }] }]) {
    assert.throws(() => parseWhisperCppJson(malformed, window), (error) => error instanceof MediaError && error.code === 'MEDIA_ANALYSIS_FAILED');
  }
  const args = buildWhisperCppArgs({ modelPath: 'C:\\models\\whisper.bin', wavPath: 'C:\\tmp\\window.wav', outputBase: 'C:\\tmp\\whisper', language: 'auto', threads: 4 });
  assert.ok(Array.isArray(args));
  for (const flag of ['-m', '-f', '-l', '-t', '-oj', '-of']) assert.ok(args.includes(flag), 'missing flag ' + flag);
  assert.equal(args[args.indexOf('-l') + 1], 'auto');
  assert.equal(args[args.indexOf('-t') + 1], '4');
  assert.equal(args[args.indexOf('-oj') + 1], '-of', 'JSON output is requested via -oj then an output base');
  assert.equal(args.join(' ').includes('shell'), false);
  const ffmpegArgs = buildFfmpegWindowArgs({ inputPath: 'C:\\media\\input.wav', streamIndex: 1, window: { startMs: 5000, endMs: 7500 }, wavPath: 'C:\\tmp\\window.wav' });
  assert.deepEqual(ffmpegArgs.slice(ffmpegArgs.indexOf('-ss'), ffmpegArgs.indexOf('-ss') + 4), ['-ss', '5.000', '-t', '2.500']);
  assert.equal(ffmpegArgs[ffmpegArgs.indexOf('-map') + 1], '0:1');
  assert.equal(ffmpegArgs[ffmpegArgs.indexOf('-ar') + 1], '16000');
  assert.equal(ffmpegArgs[ffmpegArgs.indexOf('-ac') + 1], '1');
});

test('default Whisper sidecar configuration is an absolute-path Q5_0 CUDA route with segment timestamps and honest managed discovery', () => {
  const dir = makeTempDir('dsh-media-adapter-');
  try {
    assert.throws(() => createWhisperCppSpeechAnalyzer({ executablePath: 'relative/whisper-cli.exe', modelPath: join(dir, 'model.bin'), workDir: join(dir, 'work') }), (error) => error instanceof MediaError && error.code === 'MEDIA_UNAVAILABLE');
    assert.throws(() => createWhisperCppSpeechAnalyzer({ executablePath: join(dir, 'missing.exe'), modelPath: join(dir, 'model.bin'), workDir: join(dir, 'work') }), (error) => error instanceof MediaError && error.code === 'MEDIA_UNAVAILABLE');
    const exe = join(dir, 'whisper-cli.exe');
    const model = join(dir, 'ggml-large-v3-turbo-q5_0.bin');
    writeFileSync(exe, 'not actually executed by this test');
    writeFileSync(model, 'not actually loaded by this test');
    const analyzer = createWhisperCppSpeechAnalyzer({ executablePath: exe, modelPath: model, workDir: join(dir, 'work'), gpuLockDir: join(dir, 'gpu.lock') });
    assert.equal(analyzer.id, 'whisper-cpp-cuda-sidecar');
    assert.equal(analyzer.version, '1');
    assert.equal(analyzer.model, 'whisper-large-v3-turbo-q5_0');
    assert.equal(analyzer.resource, 'gpu');
    assert.equal(typeof analyzer.requiredFreeVramBytes, 'number');
    assert.ok(analyzer.requiredFreeVramBytes >= 1024 * 1024 * 1024, 'the adapter advertises a real VRAM requirement for admission');
    assert.equal(analyzer.params.language, 'auto');
    assert.equal(analyzer.params.threads, 4);
    assert.equal(analyzer.params.timestampGranularity, 'segment');
    assert.equal(analyzer.params.wordTimestamps, false);
    assert.equal(analyzer.params.modelQuantization, 'Q5_0');
    const serializedParams = JSON.stringify(analyzer.params);
    assert.equal(serializedParams.includes(dir), false, 'public analyzer params must not leak filesystem paths');
    assert.equal(serializedParams.includes('model.bin'), false);
    // Managed discovery: missing managed files => honest undefined (unconfigured), never a fabricated analyzer.
    const dataDir = join(dir, 'data');
    assert.equal(createManagedSpeechAnalyzer(dataDir, {}), undefined);
    const managedExe = join(dataDir, 'runtime', 'whisper.cpp', 'whisper-cli.exe');
    const managedModel = join(dataDir, 'models', 'whisper', 'ggml-large-v3-turbo-q5_0.bin');
    mkdirSync(join(dataDir, 'runtime', 'whisper.cpp'), { recursive: true });
    mkdirSync(join(dataDir, 'models', 'whisper'), { recursive: true });
    writeFileSync(managedExe, 'stub'); writeFileSync(managedModel, 'stub');
    const discovered = createManagedSpeechAnalyzer(dataDir, {});
    assert.ok(discovered !== undefined);
    assert.equal(discovered.id, 'whisper-cpp-cuda-sidecar');
    assert.equal(discovered.model, 'whisper-large-v3-turbo-q5_0');
    const overridden = createManagedSpeechAnalyzer(join(dir, 'empty-data'), { DSH_MEDIA_WHISPER_CLI: exe, DSH_MEDIA_WHISPER_MODEL: model, DSH_MEDIA_WHISPER_MODEL_ID: 'custom-q5-model', DSH_MEDIA_WHISPER_THREADS: '2', DSH_MEDIA_WHISPER_RESOURCE: 'cpu' });
    assert.ok(overridden !== undefined);
    assert.equal(overridden.model, 'custom-q5-model');
    assert.equal(overridden.resource, 'cpu');
    assert.equal(overridden.params.threads, 2);
  } finally { cleanupDir(dir); }
});

test('runToolProcess uses argv with no shell, returns bounded output, and kills the whole process tree on abort and timeout', async () => {
  const dir = makeTempDir('dsh-media-proc-');
  try {
    const ok = await runToolProcess(process.execPath, ['-e', 'process.stdout.write("ok-out"); process.stderr.write("err-text")'], { timeoutMs: 5000 });
    assert.equal(ok.code, 0);
    assert.equal(ok.stdout, 'ok-out');
    assert.equal(ok.stderr, 'err-text');
    const preaborted = new AbortController(); preaborted.abort();
    await assert.rejects(runToolProcess(process.execPath, ['-e', 'setTimeout(()=>{},5000)'], { timeoutMs: 5000, signal: preaborted.signal }), (error) => error instanceof MediaError && error.code === 'MEDIA_CANCELLED');
    const script = join(dir, 'spawn-child.mjs');
    writeFileSync(script, [
      "import { spawn } from 'node:child_process';",
      "import { writeFileSync } from 'node:fs';",
      "const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000);'], { stdio: 'ignore', windowsHide: true });",
      "writeFileSync(process.argv[2], String(child.pid));",
      "setTimeout(() => {}, 60000);",
    ].join('\n'));
    // Abort path.
    const pidFileA = join(dir, 'child-a.pid');
    const controller = new AbortController();
    const abortedRun = runToolProcess(process.execPath, [script, pidFileA], { timeoutMs: 15000, signal: controller.signal });
    await waitUntil(() => existsSync(pidFileA) && readFileSync(pidFileA, 'utf8').trim().length > 0);
    const childA = Number(readFileSync(pidFileA, 'utf8').trim());
    assert.ok(Number.isSafeInteger(childA) && childA > 0);
    assert.equal(isAlive(childA), true);
    controller.abort();
    await assert.rejects(abortedRun, (error) => error instanceof MediaError && error.code === 'MEDIA_CANCELLED');
    await waitUntil(() => isAlive(childA) === false, { timeoutMs: 5000 });
    // Timeout path.
    const pidFileB = join(dir, 'child-b.pid');
    const timedRun = runToolProcess(process.execPath, [script, pidFileB], { timeoutMs: 250 });
    await waitUntil(() => existsSync(pidFileB) && readFileSync(pidFileB, 'utf8').trim().length > 0);
    const childB = Number(readFileSync(pidFileB, 'utf8').trim());
    await assert.rejects(timedRun, (error) => error instanceof MediaError && error.code === 'MEDIA_TIMEOUT');
    await waitUntil(() => isAlive(childB) === false, { timeoutMs: 5000 });
    // Output is bounded by the configured cap.
    const bounded = await runToolProcess(process.execPath, ['-e', 'process.stdout.write("x".repeat(200000))'], { timeoutMs: 5000, maxOutputBytes: 4096 });
    assert.equal(bounded.stdout.length, 4096);
  } finally { cleanupDir(dir); }
});
+
test('speech analyzer is wired from #26 installed pinned Whisper artifacts without running them during startup', async () => {
  const dir = makeTempDir('dsh-media-installed-whisper-');
  const dataDir = join(dir, 'data');
  try {
    const runtimeId = 'whisper-cpp-cuda12.4-v1.9.2';
    const modelId = 'whisper-turbo-q5_0';
    const runtimeDir = join(dataDir, 'artifacts', 'runtime', runtimeId);
    const modelDir = join(dataDir, 'artifacts', 'model', modelId);
    mkdirSync(runtimeDir, { recursive: true });
    mkdirSync(modelDir, { recursive: true });
    writeFileSync(join(runtimeDir, 'whisper-cli.exe'), 'tiny-stub');
    writeFileSync(join(modelDir, 'ggml-large-v3-turbo-q5_0.bin'), 'q5stub');
    writeFileSync(join(dataDir, 'model-state.json'), JSON.stringify({ schemaVersion: 1, selectedTier: 'balanced', selectedRuntimeId: 'whisper-cpp-cuda12.4', installed: { [runtimeId]: { installedAt: '2030-01-02T03:04:05.000Z', entryRelativePath: 'whisper-cli.exe', installedBytes: 9 }, [modelId]: { installedAt: '2030-01-02T03:04:05.000Z', entryRelativePath: 'ggml-large-v3-turbo-q5_0.bin', installedBytes: 6 } } }));
    const manifest = {
      schemaVersion: 1, sourceDocuments: ['test'], excluded: [], notice: 'test manifest',
      artifacts: [
        { id: runtimeId, kind: 'runtime', component: 'whisper.cpp', version: 'v1.9.2', sourceUrl: 'https://example.invalid/whisper.zip', sha256: '0'.repeat(64), sizeBytes: 9, license: { name: 'MIT', url: 'https://example.invalid/license' }, verified: true, optional: false, install: { kind: 'zip', entryFileName: 'whisper-cli.exe', entrySha256: 'a'.repeat(64), entrySizeBytes: 9, installedBytes: 9 }, notes: 'test' },
        { id: modelId, kind: 'model', component: 'Whisper large-v3-turbo (ggml Q5_0)', version: 'ggml-large-v3-turbo-q5_0.bin', sourceUrl: 'https://example.invalid/model.bin', sha256: '1'.repeat(64), sizeBytes: 6, license: { name: 'MIT', url: 'https://example.invalid/license' }, verified: true, optional: false, install: { kind: 'file', fileName: 'ggml-large-v3-turbo-q5_0.bin', installedBytes: 6 }, notes: 'test' },
      ],
      tiers: [],
      runtimes: [{ id: 'whisper-cpp-cuda12.4', title: 'Whisper CUDA', artifactId: runtimeId, requiresGpu: true, verified: true, experimental: false, preferred: true, compatibleModelIds: [modelId], runtimeArgs: [], notes: 'test' }],
    };
    const service = new MediaService({ dataDir, manifest, dependencies: { clock: makeClock().clock, ids: makeIds(), probe: makeFakeProbe(audioProbeResult()) } });
    try {
      const status = service.getStatus();
      assert.equal(status.features.speech, true, 'installed preferred Whisper artifacts configure the default speech analyzer');
      assert.equal(status.features.heavyAnalysis, true);
      assert.equal(status.ready, true);
      assert.equal(status.schemaVersion, 4);
    } finally { await service.close(); }
    // Without the pinned artifact pair installed there is no invented capability.
    const emptyData = join(dir, 'empty-data');
    const empty = new MediaService({ dataDir: emptyData, manifest, dependencies: { clock: makeClock().clock, ids: makeIds(), probe: makeFakeProbe(audioProbeResult()) } });
    try {
      assert.equal(empty.getStatus().features.speech, false);
      assert.equal(empty.getStatus().features.heavyAnalysis, false);
    } finally { await empty.close(); }
  } finally { cleanupDir(dir); }
});
