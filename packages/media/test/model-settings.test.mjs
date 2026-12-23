import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  cleanupDir, makeTempDir, makeClock, makeFakeHardware, mountMedia, mediaPlugin,
} from '../test-support/harness.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const sha256 = (value) => createHash('sha256').update(value).digest('hex');

function storedZip(entries) {
  const crc = (buffer) => { let value = 0xffffffff; for (const byte of buffer) { value ^= byte; for (let bit = 0; bit < 8; bit += 1) value = (value >>> 1) ^ (0xedb88320 & -(value & 1)); } return (value ^ 0xffffffff) >>> 0; };
  const locals = []; const centrals = []; let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name); const data = Buffer.from(entry.data); const checksum = crc(data);
    const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x800, 6); local.writeUInt16LE(0, 8); local.writeUInt32LE(checksum, 14); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(name.length, 26); local.writeUInt16LE(0, 28);
    locals.push(local, name, data);
    const central = Buffer.alloc(46); central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(0x800, 8); central.writeUInt16LE(0, 10); central.writeUInt32LE(checksum, 16); central.writeUInt32LE(data.length, 20); central.writeUInt32LE(data.length, 24); central.writeUInt16LE(name.length, 28); central.writeUInt16LE(0, 30); central.writeUInt16LE(0, 32); central.writeUInt16LE(0, 34); central.writeUInt16LE(0, 36); central.writeUInt32LE(0, 38); central.writeUInt32LE(offset, 42);
    centrals.push(central, name); offset += local.length + name.length + data.length;
  }
  const centralSize = centrals.reduce((sum, part) => sum + part.length, 0);
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10); end.writeUInt32LE(centralSize, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, end]);
}

function artifact(id, kind, content, overrides = {}) {
  const bytes = Buffer.from(content);
  return {
    id, kind, component: id, version: 'test-1',
    sourceUrl: 'https://example.invalid/pinned/' + id, sha256: sha256(bytes), sizeBytes: bytes.length,
    license: { name: 'MIT', url: 'https://example.invalid/license' }, verified: true, optional: false,
    install: { kind: 'file', fileName: id + '.bin', installedBytes: bytes.length },
    notes: 'deterministic test artifact', ...overrides,
  };
}

export const CONTENT = {
  runtime: Buffer.from('test-runtime-binary-contents'),
  modelA: Buffer.from('MODEL-A-CONTENT-0123456789'),
  modelB: Buffer.from('MODEL-B-LONGER-CONTENT-0123456789'),
};

export function makeTestManifest() {
  const runtime = artifact('test-runtime', 'runtime', CONTENT.runtime);
  const modelA = artifact('test-model-a', 'model', CONTENT.modelA, {
    vramObservedPeakIncrementBytes: 100 * 1024 * 1024, vramBasis: 'deterministic test estimate',
  });
  const modelB = artifact('test-model-b', 'model', CONTENT.modelB, {
    vramObservedPeakIncrementBytes: 200 * 1024 * 1024, vramBasis: 'deterministic test estimate',
  });
  return {
    schemaVersion: 1, sourceDocuments: ['test'],
    artifacts: [runtime, modelA, modelB],
    runtimes: [{
      id: 'test-runtime-gpu', title: 'Test GPU runtime', artifactId: 'test-runtime', requiresGpu: true, verified: true,
      experimental: false, preferred: true, compatibleModelIds: ['test-model-a', 'test-model-b'], runtimeArgs: [], notes: 'test',
    }],
    tiers: [
      { id: 'light', title: 'Light built-in', summary: 'No model', rationale: 'test', capabilities: ['light-probe'], requires: [], modelId: null, runtimeIds: [], downloadBytes: 0, diskEstimateBytes: 0, vramEstimateBytes: 0, vramBasis: 'none', licenseSummary: 'none', verified: true, recommended: false, optInQuality: false },
      { id: 'balanced', title: 'Balanced test', summary: 'A', rationale: 'test default', capabilities: ['speech-to-text'], requires: ['test-runtime', 'test-model-a'], modelId: 'test-model-a', runtimeIds: ['test-runtime-gpu'], downloadBytes: CONTENT.runtime.length + CONTENT.modelA.length, diskEstimateBytes: CONTENT.runtime.length + CONTENT.modelA.length, vramEstimateBytes: 100 * 1024 * 1024, vramBasis: 'test estimate', licenseSummary: 'MIT', verified: true, recommended: true, optInQuality: false },
      { id: 'high-quality', title: 'High test', summary: 'B', rationale: 'test opt-in', capabilities: ['speech-to-text'], requires: ['test-runtime', 'test-model-b'], modelId: 'test-model-b', runtimeIds: ['test-runtime-gpu'], downloadBytes: CONTENT.runtime.length + CONTENT.modelB.length, diskEstimateBytes: CONTENT.runtime.length + CONTENT.modelB.length, vramEstimateBytes: 200 * 1024 * 1024, vramBasis: 'test estimate', licenseSummary: 'MIT', verified: true, recommended: false, optInQuality: true },
    ],
    excluded: [{ id: 'not-tested', reason: 'test exclusion', evidence: 'test' }],
    notice: 'Test manifest. Only pinned IDs are accepted.',
  };
}

function testFetch(options = {}) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, redirect: init.redirect, hasSignal: init.signal instanceof AbortSignal });
    if (options.onCall) await options.onCall(url, init, calls.length);
    const artifactId = url.split('/').at(-1);
    let content = CONTENT.modelA;
    if (artifactId === 'test-runtime') content = CONTENT.runtime;
    if (artifactId === 'test-model-b') content = CONTENT.modelB;
    if (options.override) {
      const overridden = options.override(artifactId, content, calls.length);
      if (overridden !== undefined) content = overridden;
    }
    const chunkSize = options.chunkSize ?? 10;
    const body = {
      async *[Symbol.asyncIterator]() {
        for (let offset = 0; offset < content.length; offset += chunkSize) {
          if (init.signal.aborted) throw new DOMException('Aborted', 'AbortError');
          yield content.subarray(offset, Math.min(content.length, offset + chunkSize));
          if (options.gate && offset === 0) await options.gate(artifactId, init.signal);
        }
        if (options.tail) await options.tail(artifactId, init.signal);
      },
    };
    return { ok: options.status === undefined ? true : options.status >= 200 && options.status < 300, status: options.status ?? 200, body };
  };
  return { calls, impl };
}

function abortableWait(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(new DOMException('Aborted', 'AbortError')); return; }
    const timer = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => { clearTimeout(timer); reject(new DOMException('Aborted', 'AbortError')); }, { once: true });
  });
}

async function waitFor(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await predicate();
    if (last) return last;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('condition was not met in time; last=' + JSON.stringify(last));
}

function downloadOf(status, id) {
  return status.downloads.find((entry) => entry.artifactId === id);
}

test('Settings status exposes the pinned tier catalogue and live hardware without touching the network', async () => {
  const fetch = testFetch();
  const hardware = makeFakeHardware();
  const mounted = await mountMedia({
    tools: {}, attachments: {}, llm: {},
    runtimeOptions: {
      manifest: makeTestManifest(),
      dependencies: { clock: makeClock().clock, hardware, fetch: fetch.impl },
    },
  });
  try {
    const status = await mounted.service.status();
    assert.equal(fetch.calls.length, 0, 'status must not download');
    assert.equal(hardware.calls.length, 1, 'status probes hardware once');
    assert.equal(status.tiers.length, 3);
    assert.deepEqual(status.tiers.map((tier) => tier.id), ['light', 'balanced', 'high-quality']);
    assert.equal(status.tiers.find((tier) => tier.id === 'light').state, 'ready');
    const balanced = status.tiers.find((tier) => tier.id === 'balanced');
    assert.equal(balanced.state, 'not_installed');
    assert.equal(balanced.downloadBytes, CONTENT.runtime.length + CONTENT.modelA.length);
    assert.equal(balanced.diskEstimateBytes, CONTENT.runtime.length + CONTENT.modelA.length);
    assert.equal(balanced.vramEstimateBytes, 100 * 1024 * 1024);
    assert.match(balanced.licenseSummary, /MIT/);
    assert.match(balanced.rationale, /default/);
    assert.equal(balanced.fit, 'fits');
    assert.equal(balanced.recommended, true);
    assert.equal(status.recommendation.tierId, 'balanced');
    assert.equal(status.artifacts.length, 3);
    assert.equal(status.artifacts.every((item) => item.state === 'not_installed'), true);
    assert.equal(status.models.state, 'not_ready');
    assert.equal(status.models.selectedTier, 'light');
    assert.equal(status.models.selectedRuntimeId, 'test-runtime-gpu');
    assert.equal(status.runtime.state, 'idle');
    assert.equal(status.capabilities.modelDownload, true);
    assert.equal(Object.isFrozen(status), true);
    assert.equal(Object.isFrozen(status.tiers[0]), true);
    const json = JSON.stringify(status);
    assert.equal(json.includes(mounted.dataDir), false);
    assert.equal(json.includes(mounted.home), false);
    assert.equal(/secret|password|api[_-]?key/i.test(json.replace(/MEDIA_|credentials?/giu, '')), false);
    assert.deepEqual(readdirSync(mounted.dataDir).filter((name) => name.startsWith('artifacts') || name.startsWith('downloads')), [], 'status must not create model directories');
    await assert.rejects(() => mounted.service.status({ extra: true }), (error) => error.code === 'MEDIA_INVALID_INPUT');
  } finally {
    await mounted.dispose();
    cleanupDir(mounted.home);
  }
});

test('download requires explicit confirmation and pinned IDs; confirmed downloads verify SHA-256 and land only under plugin data', async () => {
  const fetch = testFetch();
  const hardware = makeFakeHardware();
  const mounted = await mountMedia({
    tools: {}, attachments: {}, llm: {},
    runtimeOptions: {
      manifest: makeTestManifest(),
      dependencies: { clock: makeClock().clock, hardware, fetch: fetch.impl },
    },
  });
  try {
    await assert.rejects(() => mounted.service.downloadArtifact('test-model-a', false), (error) => error instanceof mediaPlugin.MediaError && error.code === 'MEDIA_CONFIRMATION_REQUIRED');
    await assert.rejects(() => mounted.service.downloadArtifact('test-model-a', 'yes'), (error) => error.code === 'MEDIA_INVALID_INPUT');
    await assert.rejects(() => mounted.service.downloadArtifact('test-model-a'), (error) => error.code === 'MEDIA_INVALID_INPUT');
    await assert.rejects(() => mounted.service.downloadArtifact('https://evil.invalid/x', true), (error) => error.code === 'MEDIA_INVALID_INPUT');
    await assert.rejects(() => mounted.service.downloadArtifact('../../escape', true), (error) => error.code === 'MEDIA_INVALID_INPUT');
    await assert.rejects(() => mounted.service.downloadArtifact('test-model-a', true, { url: 'https://evil' }), (error) => error.code === 'MEDIA_INVALID_INPUT');
    assert.equal(fetch.calls.length, 0, 'rejected intents never touch the network');

    await mounted.service.downloadArtifact('test-model-a', true);
    const installed = await waitFor(async () => {
      const status = await mounted.service.status();
      return downloadOf(status, 'test-model-a').state === 'installed' ? status : null;
    });
    assert.equal(fetch.calls.length, 1);
    assert.equal(fetch.calls[0].url, 'https://example.invalid/pinned/test-model-a');
    assert.equal(fetch.calls[0].redirect, 'follow');
    const installedFile = join(mounted.dataDir, 'artifacts', 'model', 'test-model-a', 'test-model-a.bin');
    assert.equal(readFileSync(installedFile, 'utf8'), CONTENT.modelA.toString());
    assert.equal(existsSync(join(mounted.dataDir, 'downloads', 'test-model-a.part')), false);
    assert.equal(installed.downloads.find((entry) => entry.artifactId === 'test-model-a').progress, 1);
    assert.equal(installed.models.installedModels.includes('test-model-a'), true);
    assert.equal(installed.tiers.find((tier) => tier.id === 'balanced').state, 'partial');
    assert.equal(installed.models.activeModel, null);
    // Repeating an installed download is idempotent and never fetches again.
    await mounted.service.downloadArtifact('test-model-a', true);
    assert.equal(fetch.calls.length, 1);
    assert.equal(fetch.calls.some((call) => call.url.includes(mounted.home)), false);
  } finally {
    await mounted.dispose();
    cleanupDir(mounted.home);
  }
});

test('a SHA-256 mismatch is rejected, cleans the partial file, is visible, and can be retried explicitly', async () => {
  let mode = 'bad';
  const fetch = testFetch({
    override: (artifactId, content) => {
      if (artifactId !== 'test-model-a') return undefined;
      if (mode === 'bad') return Buffer.from(content.toString().replace('MODEL-A', 'MODEL-X'));
      return content;
    },
  });
  const hardware = makeFakeHardware();
  const mounted = await mountMedia({
    tools: {}, attachments: {}, llm: {},
    runtimeOptions: { manifest: makeTestManifest(), dependencies: { clock: makeClock().clock, hardware, fetch: fetch.impl } },
  });
  try {
    await mounted.service.downloadArtifact('test-model-a', true);
    const failed = await waitFor(async () => {
      const status = await mounted.service.status();
      return downloadOf(status, 'test-model-a').state === 'failed' ? status : null;
    });
    const record = failed.downloads.find((entry) => entry.artifactId === 'test-model-a');
    assert.equal(record.errorCode, 'MEDIA_HASH_MISMATCH');
    assert.equal(record.retryable, true);
    assert.match(record.message, /SHA-256/);
    assert.equal(failed.models.installedModels.includes('test-model-a'), false);
    assert.equal(existsSync(join(mounted.dataDir, 'artifacts', 'model', 'test-model-a')), false);
    assert.equal(existsSync(join(mounted.dataDir, 'downloads', 'test-model-a.part')), false);
    await assert.rejects(() => mounted.service.retryDownload('test-model-a', false), (error) => error.code === 'MEDIA_CONFIRMATION_REQUIRED');
    assert.equal(fetch.calls.length, 1);
    mode = 'good';
    await mounted.service.retryDownload('test-model-a', true);
    const retried = await waitFor(async () => {
      const status = await mounted.service.status();
      return downloadOf(status, 'test-model-a').state === 'installed' ? status : null;
    });
    assert.equal(fetch.calls.length, 2);
    assert.equal(retried.models.installedModels.includes('test-model-a'), true);
  } finally {
    await mounted.dispose();
    cleanupDir(mounted.home);
  }
});

test('cancelling a visible in-flight download aborts the request, removes partial bytes and allows a confirmed retry', async () => {
  let first = true;
  const fetch = testFetch({ chunkSize: 5, gate: async (artifactId, signal) => {
    if (artifactId === 'test-model-a' && first) { first = false; await abortableWait(10_000, signal); }
  } });
  const hardware = makeFakeHardware();
  const mounted = await mountMedia({
    tools: {}, attachments: {}, llm: {},
    runtimeOptions: { manifest: makeTestManifest(), dependencies: { clock: makeClock().clock, hardware, fetch: fetch.impl } },
  });
  try {
    await mounted.service.downloadArtifact('test-model-a', true);
    await waitFor(async () => {
      const status = await mounted.service.status();
      const record = downloadOf(status, 'test-model-a');
      return record.state === 'downloading' && record.receivedBytes >= 5;
    });
    let status = await mounted.service.status();
    assert.equal(downloadOf(status, 'test-model-a').receivedBytes >= 5, true);
    assert.equal(downloadOf(status, 'test-model-a').state, 'downloading');
    await assert.rejects(() => mounted.service.cancelDownload('https://evil.invalid/model'), (error) => error.code === 'MEDIA_INVALID_INPUT');
    await mounted.service.cancelDownload('test-model-a');
    const cancelled = await waitFor(async () => {
      const current = await mounted.service.status();
      return downloadOf(current, 'test-model-a').state === 'cancelled' ? current : null;
    });
    assert.equal(downloadOf(cancelled, 'test-model-a').errorCode, 'MEDIA_CANCELLED');
    assert.equal(existsSync(join(mounted.dataDir, 'downloads', 'test-model-a.part')), false);
    assert.equal(existsSync(join(mounted.dataDir, 'artifacts', 'model', 'test-model-a')), false);
    await mounted.service.retryDownload('test-model-a', true);
    status = await waitFor(async () => {
      const current = await mounted.service.status();
      return downloadOf(current, 'test-model-a').state === 'installed' ? current : null;
    });
    assert.equal(downloadOf(status, 'test-model-a').state, 'installed');
    assert.equal(fetch.calls.length, 2);
  } finally {
    await mounted.dispose();
    cleanupDir(mounted.home);
  }
});

test('tier switching, runtime selection, low-resource degradation and cleanup are host-validated and never delete media', async () => {
  const fetch = testFetch();
  const hardware = makeFakeHardware();
  const mounted = await mountMedia({
    tools: {}, attachments: {}, llm: {},
    runtimeOptions: { manifest: makeTestManifest(), dependencies: { clock: makeClock().clock, hardware, fetch: fetch.impl } },
  });
  try {
    await assert.rejects(() => mounted.service.selectTier('https://evil.invalid/tier'), (error) => error.code === 'MEDIA_INVALID_INPUT');
    await assert.rejects(() => mounted.service.selectTier('balanced', 'extra'), (error) => error.code === 'MEDIA_INVALID_INPUT');
    await mounted.service.selectTier('balanced');
    let status = await mounted.service.status();
    assert.equal(status.models.selectedTier, 'balanced');
    assert.equal(status.tiers.find((tier) => tier.id === 'balanced').selected, true);
    assert.equal(fetch.calls.length, 0, 'tier selection never silently downloads');
    await assert.rejects(() => mounted.service.runSmokeTest(), (error) => error.code === 'MEDIA_NOT_INSTALLED');
    await mounted.service.downloadArtifact('test-model-a', true);
    await waitFor(async () => downloadOf(await mounted.service.status(), 'test-model-a').state === 'installed');
    // Runtime is still missing: the tier is partial and must not silently fetch it.
    status = await mounted.service.status();
    assert.equal(status.tiers.find((tier) => tier.id === 'balanced').state, 'partial');
    assert.equal(status.models.state, 'not_ready');
    assert.equal(fetch.calls.length, 1);
    await mounted.service.downloadArtifact('test-runtime', true);
    status = await waitFor(async () => {
      const current = await mounted.service.status();
      return current.tiers.find((tier) => tier.id === 'balanced').state === 'installed' ? current : null;
    });
    assert.equal(status.models.state, 'ready');
    assert.equal(status.models.activeModel, 'test-model-a');
    assert.equal(status.models.installedRuntimes.includes('test-runtime-gpu'), true);
    assert.equal(status.tiers.find((tier) => tier.id === 'balanced').recommended, true);
    // Switching the desired tier is a preference update, not a download.
    await mounted.service.selectTier('high-quality');
    assert.equal(fetch.calls.length, 2);
    status = await mounted.service.status();
    assert.equal(status.tiers.find((tier) => tier.id === 'high-quality').state, 'partial');
    assert.equal(status.models.activeModel, null);

    const outside = join(mounted.home, 'original-media.wav');
    writeFileSync(outside, 'never delete user media');
    const memory = join(mounted.home, 'memory', 'memory.sqlite');
    mkdirSync(dirname(memory), { recursive: true });
    writeFileSync(memory, 'never delete memory');
    await mounted.service.selectTier('balanced');
    await mounted.service.removeArtifact('test-model-a');
    status = await mounted.service.status();
    assert.equal(downloadOf(status, 'test-model-a').state, 'not_installed');
    assert.equal(existsSync(join(mounted.dataDir, 'artifacts', 'model', 'test-model-a')), false);
    assert.equal(existsSync(join(mounted.dataDir, 'artifacts', 'runtime', 'test-runtime')), true);
    assert.equal(readFileSync(outside, 'utf8'), 'never delete user media');
    assert.equal(readFileSync(memory, 'utf8'), 'never delete memory');
    await mounted.service.removeAllArtifacts();
    status = await mounted.service.status();
    assert.equal(status.artifacts.every((item) => item.state === 'not_installed'), true);
    assert.equal(existsSync(join(mounted.dataDir, 'artifacts', 'runtime', 'test-runtime')), false);
    assert.equal(readFileSync(outside, 'utf8'), 'never delete user media');
    assert.equal(readFileSync(memory, 'utf8'), 'never delete memory');
    assert.equal(existsSync(join(mounted.dataDir, 'media.sqlite')), true);
    await assert.rejects(() => mounted.service.removeArtifact('..\\memory\\memory.sqlite'), (error) => error.code === 'MEDIA_INVALID_INPUT');
    await assert.rejects(() => mounted.service.removeAllArtifacts(true), (error) => error.code === 'MEDIA_INVALID_INPUT');

    // Low VRAM recommends light and clearly degrades; low disk refuses to fetch and never starts a download.
    const lowVramSnapshot = {
      probedAt: '2030-01-02T03:04:05.000Z', platform: 'win32', arch: 'x64', ram: { totalBytes: 32 * 1024 ** 3, freeBytes: 12 * 1024 ** 3 },
      disk: { scope: 'plugin_data', totalBytes: 200 * 1024 ** 3, freeBytes: 75 * 1024 ** 3 },
      gpus: [{ index: 0, name: 'Fake low VRAM GPU', totalVramBytes: 8 * 1024 ** 3, freeVramBytes: 120 * 1024 ** 2, usedVramBytes: 7 * 1024 ** 3, driverVersion: 'test' }],
      gpuStatus: 'available', gpuBackend: 'fake', gpuErrorCode: null,
    };
    hardware.setSnapshot(lowVramSnapshot);
    await mounted.service.downloadArtifact('test-model-a', true);
    await waitFor(async () => downloadOf(await mounted.service.status(), 'test-model-a').state === 'installed');
    await mounted.service.downloadArtifact('test-runtime', true);
    await waitFor(async () => downloadOf(await mounted.service.status(), 'test-runtime').state === 'installed');
    status = await mounted.service.status();
    assert.equal(status.tiers.find((tier) => tier.id === 'balanced').fit, 'low_vram');
    assert.equal(status.tiers.find((tier) => tier.id === 'balanced').degradeReason, 'low-vram');
    assert.equal(status.recommendation.tierId, 'light');
    assert.equal(status.tiers.find((tier) => tier.id === 'light').recommended, true);
    await assert.rejects(() => mounted.service.runSmokeTest(), (error) => error.code === 'MEDIA_INSUFFICIENT_VRAM');
    assert.equal(hardware.calls.length > 0, true);

    const lowDiskSnapshot = structuredClone(lowVramSnapshot);
    lowDiskSnapshot.disk.freeBytes = 1024;
    lowDiskSnapshot.gpus[0].freeVramBytes = 3 * 1024 ** 3;
    hardware.setSnapshot(lowDiskSnapshot);
    const before = fetch.calls.length;
    await mounted.service.selectTier('high-quality');
    await mounted.service.downloadArtifact('test-model-b', true);
    status = await waitFor(async () => {
      const current = await mounted.service.status();
      return downloadOf(current, 'test-model-b').state === 'failed' ? current : null;
    });
    assert.equal(downloadOf(status, 'test-model-b').errorCode, 'MEDIA_INSUFFICIENT_DISK');
    assert.equal(fetch.calls.length, before, 'insufficient disk must not issue a request');
  } finally {
    await mounted.dispose();
    cleanupDir(mounted.home);
  }
});

test('confirmed ZIP runtime download extracts safely into plugin data and verifies the pinned entry hash', async () => {
  const runtimePayload = Buffer.from('whisper-cli-test-executable-bytes');
  const archive = storedZip([{ name: 'Release/', data: '' }, { name: 'Release/whisper-cli.exe', data: runtimePayload }, { name: 'Release/whisper.dll', data: 'test-dll' }]);
  const manifest = makeTestManifest();
  const runtimeSpec = manifest.artifacts.find((item) => item.id === 'test-runtime');
  runtimeSpec.sourceUrl = 'https://example.invalid/pinned/test-runtime';
  runtimeSpec.sha256 = sha256(archive); runtimeSpec.sizeBytes = archive.length;
  runtimeSpec.install = { kind: 'zip', entryFileName: 'whisper-cli.exe', entrySha256: sha256(runtimePayload), entrySizeBytes: runtimePayload.length, installedBytes: runtimePayload.length + 8 };
  const balanced = manifest.tiers.find((tier) => tier.id === 'balanced');
  balanced.downloadBytes = archive.length + CONTENT.modelA.length; balanced.diskEstimateBytes = runtimePayload.length + 8 + CONTENT.modelA.length;
  const fetch = testFetch({ override: (artifactId) => artifactId === 'test-runtime' ? archive : undefined });
  const mounted = await mountMedia({
    tools: {}, attachments: {}, llm: {},
    runtimeOptions: { manifest, dependencies: { clock: makeClock().clock, hardware: makeFakeHardware(), fetch: fetch.impl } },
  });
  try {
    await mounted.service.downloadArtifact('test-runtime', true);
    const status = await waitFor(async () => {
      const current = await mounted.service.status();
      return downloadOf(current, 'test-runtime').state === 'installed' ? current : null;
    });
    const extracted = join(mounted.dataDir, 'artifacts', 'runtime', 'test-runtime', 'Release', 'whisper-cli.exe');
    assert.equal(readFileSync(extracted, 'utf8'), runtimePayload.toString());
    assert.equal(readFileSync(join(mounted.dataDir, 'artifacts', 'runtime', 'test-runtime', 'Release', 'whisper.dll'), 'utf8'), 'test-dll');
    assert.equal(status.artifacts.find((item) => item.id === 'test-runtime').state, 'installed');
    assert.equal(existsSync(join(mounted.dataDir, 'downloads', 'test-runtime.part')), false);
    assert.equal(existsSync(join(mounted.dataDir, 'downloads', 'test-runtime.staging')), false);
  } finally {
    await mounted.dispose();
    cleanupDir(mounted.home);
  }
});

test('ZIP extraction rejects a pinned entry whose extracted SHA-256 differs, leaving no installed directory', async () => {
  const runtimePayload = Buffer.from('whisper-cli-test-executable-bytes');
  const archive = storedZip([{ name: 'Release/whisper-cli.exe', data: runtimePayload }]);
  const manifest = makeTestManifest();
  const runtimeSpec = manifest.artifacts.find((item) => item.id === 'test-runtime');
  runtimeSpec.sourceUrl = 'https://example.invalid/pinned/test-runtime';
  runtimeSpec.sha256 = sha256(archive); runtimeSpec.sizeBytes = archive.length;
  runtimeSpec.install = { kind: 'zip', entryFileName: 'whisper-cli.exe', entrySha256: '0'.repeat(64), entrySizeBytes: runtimePayload.length, installedBytes: runtimePayload.length };
  const balanced = manifest.tiers.find((tier) => tier.id === 'balanced');
  balanced.downloadBytes = archive.length + CONTENT.modelA.length; balanced.diskEstimateBytes = runtimePayload.length + CONTENT.modelA.length;
  const fetch = testFetch({ override: (artifactId) => artifactId === 'test-runtime' ? archive : undefined });
  const mounted = await mountMedia({
    tools: {}, attachments: {}, llm: {},
    runtimeOptions: { manifest, dependencies: { clock: makeClock().clock, hardware: makeFakeHardware(), fetch: fetch.impl } },
  });
  try {
    await mounted.service.downloadArtifact('test-runtime', true);
    const status = await waitFor(async () => {
      const current = await mounted.service.status();
      return downloadOf(current, 'test-runtime').state === 'failed' ? current : null;
    });
    assert.equal(downloadOf(status, 'test-runtime').errorCode, 'MEDIA_HASH_MISMATCH');
    assert.equal(existsSync(join(mounted.dataDir, 'artifacts', 'runtime', 'test-runtime')), false);
    assert.equal(existsSync(join(mounted.dataDir, 'downloads', 'test-runtime.part')), false);
    assert.equal(existsSync(join(mounted.dataDir, 'downloads', 'test-runtime.staging')), false);
  } finally {
    await mounted.dispose();
    cleanupDir(mounted.home);
  }
});

test('pinned manifest has three tiers, exact hashes and explicit NO-GO exclusions', () => {
  const manifest = mediaPlugin.loadBuiltInMediaManifest();
  assert.deepEqual(manifest.tiers.map((tier) => tier.id), ['light', 'balanced', 'high-quality']);
  const all = [...manifest.tiers, ...manifest.artifacts];
  assert.equal(manifest.artifacts.every((item) => /^[a-f0-9]{64}$/u.test(item.sha256) && item.sourceUrl.startsWith('https://')), true);
  assert.equal(manifest.tiers.find((tier) => tier.id === 'balanced').requires.includes('whisper-turbo-q5_0'), true);
  assert.equal(manifest.tiers.find((tier) => tier.id === 'high-quality').requires.includes('whisper-turbo-q8_0'), true);
  assert.equal(manifest.artifacts.find((item) => item.id === 'whisper-turbo-q5_0').sha256, '394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2');
  assert.equal(manifest.artifacts.find((item) => item.id === 'whisper-turbo-q8_0').sizeBytes, 874188075);
  assert.equal(manifest.excluded.some((item) => /Qwen3-ASR/iu.test(item.id)), true);
  assert.equal(manifest.artifacts.some((item) => /Qwen3|LFM3/iu.test(item.id)), false);
  assert.equal(manifest.artifacts.some((item) => item.id === 'ast-audioset-q8' || item.id === 'clap-combined-q8'), false,
    'label/embedding artifacts that are not wired to the model manager must not be offered as dead downloads');
  assert.equal(Array.isArray(all), true);
  assert.throws(() => mediaPlugin.parseMediaManifest({ ...manifest, artifacts: [{ ...manifest.artifacts[0], sourceUrl: 'http://insecure.invalid/a' }] }), /https URL/);
});

test('settings downloads, tier switch and removal re-resolve the live Whisper analyzer in the same process', async () => {
  const fetch = testFetch();
  const hardware = makeFakeHardware();
  const mounted = await mountMedia({
    tools: {}, attachments: {}, llm: {},
    runtimeOptions: { manifest: makeTestManifest(), dependencies: { clock: makeClock().clock, hardware, fetch: fetch.impl } },
  });
  try {
    let status = await mounted.service.status();
    assert.equal(status.speech.configured, false);
    for (const id of ['test-runtime', 'test-model-a']) {
      await mounted.service.downloadArtifact(id, true);
      await waitFor(async () => {
        const current = await mounted.service.status();
        return downloadOf(current, id).state === 'installed' ? current : null;
      });
    }
    status = await mounted.service.status();
    assert.equal(status.speech.configured, true, 'installed tier artifacts configure live speech without reload');
    assert.equal(status.speech.model, 'test-model-a');
    assert.equal(status.capabilities.speechRecognition, true);
    await mounted.service.downloadArtifact('test-model-b', true);
    await waitFor(async () => {
      const current = await mounted.service.status();
      return downloadOf(current, 'test-model-b').state === 'installed' ? current : null;
    });
    await mounted.service.selectTier('high-quality');
    status = await mounted.service.status();
    assert.equal(status.speech.configured, true);
    assert.equal(status.speech.model, 'test-model-b', 'switching tier changes the live analyzer identity in-process');
    await mounted.service.removeAllArtifacts();
    status = await mounted.service.status();
    assert.equal(status.speech.configured, false, 'removing artifacts unconfigures the live analyzer without reload');
    assert.equal(status.capabilities.speechRecognition, false);
  } finally {
    await mounted.dispose();
    cleanupDir(mounted.home);
  }
});
