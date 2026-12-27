import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const clientCode = readFileSync(join(root, 'client.js'), 'utf8');

function loadClient(timerState = { scheduled: new Map(), cleared: [], next: 0 }) {
  let definition;
  const sandbox = {
    window: { __ModuleLoader__: { load(def) { definition = def; } } },
    setTimeout(callback, ms) {
      timerState.next += 1;
      const id = timerState.next;
      timerState.scheduled.set(id, { callback, ms });
      return id;
    },
    clearTimeout(id) { timerState.cleared.push(id); timerState.scheduled.delete(id); },
  };
  vm.runInNewContext(clientCode, sandbox, { filename: 'client.js' });
  assert.ok(definition, 'client module must register through window.__ModuleLoader__.load');
  assert.equal(definition.id, 'dsh-copilot-media');
  return definition;
}

function createRenderer(definition, fakeService, timerState = { scheduled: new Map(), cleared: [], next: 0 }, extraGet = undefined) {
  const states = [];
  const refs = [];
  let cursor = 0;
  let refCursor = 0;
  let pendingEffects = [];
  const cleanups = [];
  const fakeReact = {
    createElement(type, props, ...children) { return { type, props: props || {}, children }; },
    useState(initial) {
      const index = cursor; cursor += 1;
      if (!(index in states)) states[index] = typeof initial === 'function' ? initial() : initial;
      const set = (next) => { states[index] = typeof next === 'function' ? next(states[index]) : next; };
      return [states[index], set];
    },
    useRef(initial) {
      const index = refCursor; refCursor += 1;
      if (!(index in refs)) refs[index] = { current: initial };
      return refs[index];
    },
    useEffect(effect) { pendingEffects.push(effect); },
  };
  const module = definition.factory((name) => {
    if (name === 'react') return fakeReact;
    throw new Error('unexpected client runtime import: ' + name);
  });
  let slotRegistration;
  const ctx = {
    locale: { bind() { return (key) => key; }, register() { return () => {}; } },
    remote: { $mount() { return Promise.resolve(() => {}); } },
    slots: { inject(_name, callback) { callback(); }, register(options, Component) { slotRegistration = { options, Component }; return () => {}; } },
    effect(fn) { return fn(); },
    get(key) {
      if (key === 'remote.copilotMedia') return fakeService;
      if (extraGet) return extraGet(key);
      return undefined;
    },
  };
  const t = (key, values) => key + (values ? ' ' + Object.keys(values).map((name) => String(values[name])).join(' | ') : '');
  module.apply(ctx);
  const render = () => { cursor = 0; refCursor = 0; pendingEffects = []; return { tree: slotRegistration.Component({ t }), pendingEffects }; };
  const flush = async () => {
    const effects = pendingEffects.slice(); pendingEffects = [];
    for (const effect of effects) { const cleanup = effect(); if (typeof cleanup === 'function') cleanups.push(cleanup); }
    await settle();
  };
  const walk = (node, visit) => {
    if (node === null || node === undefined) return;
    if (typeof node === 'string') { visit(node); return; }
    if (typeof node !== 'object') return;
    if (Array.isArray(node)) { for (const item of node) walk(item, visit); return; }
    visit(node);
    for (const child of node.children || []) walk(child, visit);
  };
  const find = (tree, predicate) => { let found; walk(tree, (node) => { if (found === undefined && typeof node === 'object' && predicate(node)) found = node; }); return found; };
  const findAll = (tree, predicate) => { const found = []; walk(tree, (node) => { if (typeof node === 'object' && predicate(node)) found.push(node); }); return found; };
  const texts = (tree) => { const parts = []; walk(tree, (node) => { if (typeof node === 'string') parts.push(node); }); return parts; };
  return {
    render, flush, find, findAll, texts,
    text(tree) { return texts(tree).join(' '); },
    cleanups,
  };
}
async function settle() {
  await new Promise((resolve) => setImmediate(resolve));
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
}

function statusFixture(overrides = {}) {
  const MiB = 1024 ** 2;
  const baseTiers = [
    { id: 'light', title: 'Light — built-in structure only', summary: 'No downloaded model or runtime.', rationale: 'No smaller speech model was verified.', capabilities: ['light-probe'], requires: [], runtimeIds: [], modelId: null, downloadBytes: 0, additionalDownloadBytes: 0, diskEstimateBytes: 0, additionalPeakDiskBytes: 0, vramEstimateBytes: 0, vramBasis: 'No model is loaded.', licenseSummary: 'No downloaded artifacts.', verified: true, recommended: false, optInQuality: false, selected: false, state: 'ready', missingArtifactIds: [], fit: 'fits', degradeReason: null },
    { id: 'balanced', title: 'Balanced — default local Whisper (Q5_0)', summary: 'Official whisper.cpp CUDA 12.4 runtime plus Whisper large-v3-turbo ggml Q5_0.', rationale: 'Phase 0A selected this as the default on the fixed synthetic sample.', capabilities: ['speech-to-text', 'segment-timestamps'], requires: ['model-x', 'runtime-x'], runtimeIds: ['whisper-cpp-cuda12.4', 'whisper-cpp-cpu-unverified'], modelId: 'model-x', downloadBytes: 1244652644, additionalDownloadBytes: 574041195, diskEstimateBytes: 2426795620, additionalPeakDiskBytes: 574041195, vramEstimateBytes: 966 * MiB, vramBasis: 'Observed total-GPU used delta peak in one run.', licenseSummary: 'MIT (whisper.cpp runtime and Whisper weights).', verified: true, recommended: true, optInQuality: false, selected: true, state: 'partial', missingArtifactIds: ['model-x'], fit: 'fits', degradeReason: null },
    { id: 'high-quality', title: 'High quality — explicit Whisper Q8_0', summary: 'Larger Whisper Q8_0', rationale: 'Opt-in only; quality improvement is not promised.', capabilities: ['speech-to-text'], requires: ['model-y', 'runtime-x'], runtimeIds: ['whisper-cpp-cuda12.4', 'whisper-cpp-cpu-unverified'], modelId: 'model-y', downloadBytes: 1544799524, additionalDownloadBytes: 874188075, diskEstimateBytes: 2726942500, additionalPeakDiskBytes: 874188075, vramEstimateBytes: 1252 * MiB, vramBasis: 'Observed total-GPU used delta peak in one run.', licenseSummary: 'MIT (whisper.cpp runtime and Whisper weights).', verified: true, recommended: false, optInQuality: true, selected: false, state: 'partial', missingArtifactIds: ['model-y'], fit: 'low_vram', degradeReason: 'low-vram' },
  ];
  const artifacts = [
    { id: 'model-x', kind: 'model', component: 'Whisper large-v3-turbo (ggml Q5_0)', version: 'ggml-large-v3-turbo-q5_0.bin', sizeBytes: 574041195, installedBytes: 574041195, sha256: '3'.repeat(64), license: { name: 'MIT', url: 'https://huggingface.co/openai/whisper-large-v3-turbo' }, verified: true, optional: false, state: 'not_installed', installedAt: null, errorCode: null, message: null, notes: 'Phase 0A default Whisper route.' },
    { id: 'runtime-x', kind: 'runtime', component: 'whisper.cpp', version: 'v1.9.2 CUDA 12.4', sizeBytes: 670611449, installedBytes: 1852754425, sha256: '4'.repeat(64), license: { name: 'MIT', url: 'https://github.com/ggml-org/whisper.cpp' }, verified: true, optional: false, state: 'installed', installedAt: '2030-01-02T03:04:05.000Z', errorCode: null, message: null, notes: 'Official release archive pinned by SHA-256.' },
    { id: 'ast-optional', kind: 'component', component: 'AST AudioSet labels (ONNX q8)', version: 'model_quantized.onnx', sizeBytes: 90592065, installedBytes: 90592065, sha256: '5'.repeat(64), license: { name: 'BSD-3-Clause upstream', url: 'https://huggingface.co/onnx-community/ast-finetuned-audioset-10-10-0.4593-ONNX' }, verified: true, optional: true, state: 'not_installed', installedAt: null, errorCode: null, message: null, notes: 'Optional pinned sound-label component; no inference wiring in this build.' },
  ];
  return {
    contractVersion: 1,
    generatedAt: '2030-01-02T03:04:05.000Z',
    schemaVersion: 1,
    ready: true,
    degraded: [],
    hardware: {
      probedAt: '2030-01-02T03:04:05.000Z', platform: 'win32', arch: 'x64',
      ram: { totalBytes: 32 * 1024 ** 3, freeBytes: 12 * 1024 ** 3 },
      disk: { scope: 'plugin_data', totalBytes: 200 * 1024 ** 3, freeBytes: 75 * 1024 ** 3 },
      gpus: [{ index: 0, name: 'NVIDIA GeForce RTX 4060 Laptop GPU', totalVramBytes: 8188 * MiB, freeVramBytes: 3094 * MiB, usedVramBytes: 4863 * MiB, driverVersion: '591.74' }],
      gpuStatus: 'available', gpuBackend: 'nvidia-smi', gpuErrorCode: null,
    },
    models: { state: 'not_ready', activeModel: null, installedModels: [], installedRuntimes: ['whisper-cpp-cuda12.4'], installedComponents: [], selectedTier: 'balanced', selectedRuntimeId: 'whisper-cpp-cuda12.4', message: 'The selected tier is missing one or more pinned artifacts.' },
    artifacts,
    tiers: baseTiers,
    downloads: [
      { artifactId: 'model-x', state: 'downloading', receivedBytes: 100 * MiB, totalBytes: 574041195, progress: 0.18, errorCode: null, message: null, retryable: false, updatedAt: '2030-01-02T03:04:05.000Z' },
      { artifactId: 'runtime-x', state: 'installed', receivedBytes: 670611449, totalBytes: 670611449, progress: 1, errorCode: null, message: null, retryable: false, updatedAt: '2030-01-02T03:04:05.000Z' },
    ],
    runtimes: [
      { id: 'whisper-cpp-cuda12.4', title: 'whisper.cpp CUDA 12.4 (phase-0 verified)', artifactId: 'runtime-x', requiresGpu: true, verified: true, experimental: false, preferred: true, selected: true, installed: true, notes: 'Phase 0A verified route.' },
      { id: 'whisper-cpp-cpu-unverified', title: 'whisper.cpp CPU (unverified, explicit opt-in)', artifactId: 'runtime-x', requiresGpu: false, verified: false, experimental: true, preferred: false, selected: false, installed: true, notes: 'Phase 0A did not benchmark CPU inference for these models.' },
    ],
    runtime: { state: 'idle', runtimeId: 'whisper-cpp-cuda12.4', modelId: null, pid: null, idleTtlMs: 300000, lastErrorCode: null, message: 'Runtime is idle.', lastSmoke: { status: 'never', at: null, tierId: null, runtimeId: null, diagnosticCode: null, outputSummary: null, durationMs: null } },
    recommendation: { tierId: 'balanced', rationaleCode: 'balanced-fits', reasons: [] },
    policy: { vramSafetyMarginBytes: 512 * MiB, minFreeDiskBytes: 1024 ** 3, idleTtlMs: 300000 },
    manifest: { schemaVersion: 1, artifactCount: 7, excludedCount: 5, notice: 'Pinned manifest.' },
    capabilities: { lightProbe: true, lightStructural: true, speechRecognition: false, semanticSearch: false, frameInspection: true, modelDownload: true, runtimeManagement: true, smokeTest: true },
    recon: { preference: true, gatePassed: true, effectiveEnabled: true, activeJobs: 0, queuedJobs: 0 },
    notice: 'Hardware facts are read-only.',
    ...overrides,
  };
}

function fakeService(fixture = statusFixture(), overrides = {}) {
  const calls = [];
  let current = fixture;
  const service = {
    calls,
    async status() { calls.push(['status']); return { ok: true, value: structuredClone(current) }; },
    async downloadArtifact(id, confirmed) { calls.push(['downloadArtifact', id, confirmed]); return { ok: true, value: structuredClone(current) }; },
    async retryDownload(id, confirmed) { calls.push(['retryDownload', id, confirmed]); return { ok: true, value: structuredClone(current) }; },
    async cancelDownload(id) { calls.push(['cancelDownload', id]); return { ok: true, value: structuredClone(current) }; },
    async selectTier(id) { calls.push(['selectTier', id]); return { ok: true, value: structuredClone(current) }; },
    async selectRuntime(id) { calls.push(['selectRuntime', id]); return { ok: true, value: structuredClone(current) }; },
    async removeArtifact(id) { calls.push(['removeArtifact', id]); return { ok: true, value: structuredClone(current) }; },
    async removeAllArtifacts() { calls.push(['removeAllArtifacts']); return { ok: true, value: structuredClone(current) }; },
    async runSmokeTest() { calls.push(['runSmokeTest']); return { ok: true, value: structuredClone(current) }; },
    async setReconEnabled(enabled) {
      calls.push(['setReconEnabled', enabled]);
      const gatePassed = current.recon?.gatePassed === true;
      const recon = { preference: enabled, gatePassed, effectiveEnabled: enabled && gatePassed, activeJobs: 0, queuedJobs: 0, ...(enabled && gatePassed ? {} : { reason: enabled ? 'gate_unavailable' : 'disabled' }) };
      current = { ...current, recon };
      return { ok: true, value: structuredClone(current) };
    },
    ...overrides,
  };
  return service;
}

test('browser client registers native settings.section and ten strict, ID-only model-management Remote descriptors', async () => {
  const definition = loadClient();
  const fakeReact = {
    createElement() { return {}; },
    useState(initial) { return [typeof initial === 'function' ? initial() : initial, () => {}]; },
    useRef(initial) { return { current: initial }; },
    useEffect() {},
  };
  const module = definition.factory((name) => {
    if (name === 'react') return fakeReact;
    throw new Error('unexpected client runtime import: ' + name);
  });
  assert.deepEqual(Array.from(module.inject), ['slots', 'locale', 'remote']);
  const effects = [];
  const mountCalls = [];
  let remoteDisposed = false;
  let slotRegistration;
  let localeDictionaries = null;
  const ctx = {
    locale: { bind() { return (key) => key; }, register(ns, dictionaries) { assert.equal(ns, 'dsh-copilot-media'); localeDictionaries = dictionaries; return () => {}; } },
    remote: { $mount(contribution) { mountCalls.push(contribution); return Promise.resolve(() => { remoteDisposed = true; }); } },
    slots: { inject(name, callback) { assert.equal(name, 'settings.section'); callback(); }, register(options, Component) { slotRegistration = { options, Component }; return () => {}; } },
    effect(fn) { const dispose = fn(); effects.push({ dispose }); return dispose; },
    get() { return undefined; },
  };
  module.apply(ctx);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(slotRegistration.options.name, 'settings.section');
  assert.equal(slotRegistration.options.id, 'copilot-media');
  assert.equal(slotRegistration.options.locale, 'dsh-copilot-media');
  assert.equal(slotRegistration.options.order, 61);
  assert.equal(typeof slotRegistration.Component, 'function');
  const descriptors = mountCalls[0].descriptors;
  assert.deepEqual(Array.from(descriptors.map((d) => d.method)), ['status', 'downloadArtifact', 'retryDownload', 'cancelDownload', 'selectTier', 'selectRuntime', 'removeArtifact', 'removeAllArtifacts', 'runSmokeTest', 'setReconEnabled']);
  for (const descriptor of descriptors) {
    assert.equal(descriptor.namespace, 'copilotMedia');
    assert.equal(descriptor.service, 'copilotMedia');
    assert.equal(descriptor.id, 'dsh-copilot-media/copilotMedia/' + descriptor.method);
    assert.deepEqual(JSON.parse(JSON.stringify(descriptor.invocation)), { kind: 'direct' });
    for (const parameter of descriptor.parameters) {
      assert.equal(parameter.codec.mode, 'strict');
      assert.equal(['artifactId', 'confirmed', 'tierId', 'runtimeId', 'enabled'].includes(parameter.name), true);
      assert.equal(['string', 'boolean'].includes(parameter.codec.typeSymbol), true);
    }
  }
  assert.deepEqual(JSON.parse(JSON.stringify(descriptors.find((d) => d.method === 'downloadArtifact').parameters.map((p) => [p.name, p.codec.typeSymbol]))), [['artifactId', 'string'], ['confirmed', 'boolean']]);
  assert.deepEqual(JSON.parse(JSON.stringify(descriptors.find((d) => d.method === 'retryDownload').parameters.map((p) => [p.name, p.codec.typeSymbol]))), [['artifactId', 'string'], ['confirmed', 'boolean']]);
  assert.deepEqual(JSON.parse(JSON.stringify(descriptors.find((d) => d.method === 'setReconEnabled').parameters.map((p) => [p.name, p.codec.typeSymbol]))), [['enabled', 'boolean']]);
  assert.deepEqual(Object.keys(localeDictionaries.en).sort(), Object.keys(localeDictionaries.zh).sort(), 'en and zh dictionaries must expose the same keys');
  const usedKeys = [...clientCode.matchAll(/\bt\('([A-Za-z0-9_]+)'/g)].map((match) => match[1]);
  assert.ok(usedKeys.length > 60);
  for (const key of usedKeys.filter((name) => !['action_', 'confirmAction'].includes(name))) assert.equal(typeof localeDictionaries.en[key], 'string', 'en missing ' + key);
  for (const prefix of ['tierState_', 'tierFit_', 'downloadState_', 'modelState_', 'runtimeState_', 'smoke_', 'action_']) {
    for (const key of Object.keys(localeDictionaries.en).filter((name) => name.startsWith(prefix))) assert.equal(typeof localeDictionaries.zh[key], 'string', 'zh missing ' + key);
  }
  for (const effect of effects) if (typeof effect.dispose === 'function') await effect.dispose();
  assert.equal(remoteDisposed, true, 'unmount disposes the custom Remote namespace');
});

test('native page renders live hardware, three complete tiers, pinned artifacts, runtime choice and no paths/media/credentials', async () => {
  const definition = loadClient();
  const service = fakeService();
  const timers = { scheduled: new Map(), cleared: [], next: 0 };
  const r = createRenderer(definition, service, timers);
  let { tree } = r.render();
  assert.equal(r.find(tree, (node) => node.props && node.props['data-media-loading'] === 'true') !== undefined, true, 'initial loading state is visible');
  await r.flush();
  ({ tree } = r.render());
  const text = r.text(tree);
  for (const needle of ['NVIDIA GeForce RTX 4060 Laptop GPU', '3.02 GiB', '32.00 GiB', '75.00 GiB', 'Balanced — default local Whisper (Q5_0)', 'High quality — explicit Whisper Q8_0', 'MIT (whisper.cpp runtime and Whisper weights).', '1.16 GiB', '2.26 GiB', '966', 'Phase 0A selected this as the default', 'artifactOptional', 'Phase 0A verified route.', 'runtimeStateLine', 'hardwareHeading', 'recommendationHeading', 'tiersHeading', 'smokeHeading']) {
    assert.ok(text.includes(needle), 'missing rendered text: ' + needle);
  }
  assert.equal(r.findAll(tree, (node) => node.props && node.props['data-media-tier'] !== undefined).length, 3);
  assert.equal(r.findAll(tree, (node) => node.props && node.props['data-media-artifact'] !== undefined).length, 3);
  assert.ok(r.find(tree, (node) => node.props && node.props['data-media-tier'] === 'balanced'));
  assert.equal(r.find(tree, (node) => node.props && node.props['data-media-tier'] === 'balanced').props['data-tier-fit'], 'fits');
  assert.equal(r.find(tree, (node) => node.props && node.props['data-media-tier'] === 'high-quality').props['data-tier-fit'], 'low_vram');
  assert.ok(r.find(tree, (node) => node.props && node.props['data-media-gpu'] === '0'));
  assert.ok(r.find(tree, (node) => node.props && node.props['data-media-ram'] === 'true'));
  assert.ok(r.find(tree, (node) => node.props && node.props['data-media-disk'] === 'true'));
  assert.ok(r.find(tree, (node) => node.props && node.props['data-media-policy'] === 'true'));
  assert.ok(r.find(tree, (node) => node.props && node.props['data-media-selected-tier'] === 'balanced'));
  assert.ok(r.find(tree, (node) => node.props && node.props['data-media-runtime-state'] === 'idle'));
  assert.ok(r.find(tree, (node) => node.props && node.props['data-media-runtime-option'] === 'whisper-cpp-cuda12.4'));
  assert.ok(r.find(tree, (node) => node.props && node.props['data-media-runtime-option'] === 'whisper-cpp-cpu-unverified'));
  assert.ok(r.find(tree, (node) => node.props && node.props['data-media-progress'] === 'model-x'), 'active download progress is visible');
  assert.equal(service.calls.filter((call) => call[0] === 'status').length, 1);
  assert.equal(service.calls.length, 1, 'opening the page performs no mutations');
  assert.equal(text.includes('C:\\'), false, 'rendered settings must not contain filesystem paths');
  assert.equal(text.includes('sample.wav'), false);
  assert.equal(text.includes('password'), false);
  assert.equal(text.includes('api_key'), false);
  for (const key of ['iframe', 'video', 'audio']) assert.equal(r.find(tree, (node) => node && node.type === key) !== undefined, false, 'no media element or iframe: ' + key);
  for (const cleanup of r.cleanups) { try { cleanup(); } catch { /* fixture cleanup */ } }
});

test('download and retry buttons only open explicit confirmation; confirm, cancel, select, cleanup and smoke send validated intents', async () => {
  const definition = loadClient();
  const fixture = statusFixture();
  fixture.downloads[0] = { artifactId: 'model-x', state: 'not_installed', receivedBytes: 0, totalBytes: 574041195, progress: null, errorCode: null, message: null, retryable: false, updatedAt: '2030-01-02T03:04:05.000Z' };
  const service = fakeService(fixture);
  const originalDownload = service.downloadArtifact;
  service.downloadArtifact = async (id, confirmed) => {
    const result = await originalDownload(id, confirmed);
    fixture.downloads[0] = { artifactId: 'model-x', state: 'downloading', receivedBytes: 10 * 1024 ** 2, totalBytes: 574041195, progress: 0.02, errorCode: null, message: null, retryable: false, updatedAt: '2030-01-02T03:04:05.000Z' };
    result.value = structuredClone(fixture);
    return result;
  };
  const timers = { scheduled: new Map(), cleared: [], next: 0 };
  const r = createRenderer(definition, service, timers);
  let { tree } = r.render(); await r.flush(); ({ tree } = r.render());
  const click = async (predicate) => {
    const node = r.find(tree, predicate); assert.ok(node, 'button not found');
    node.props.onClick();
    await settle(); ({ tree } = r.render());
  };
  // Download is staged behind an inline confirmation; clicking the first button has no network effect.
  await click((node) => node.props && node.props['data-media-download'] === 'model-x');
  assert.equal(service.calls.some((call) => call[0] === 'downloadArtifact'), false, 'first click must not invoke download');
  assert.ok(r.find(tree, (node) => node.props && node.props['data-media-confirm'] === 'download'));
  assert.match(r.text(tree), /confirmHeading_download/);
  assert.match(r.text(tree), /confirmExplicitHint/);
  // Cancel the confirmation and confirm nothing was sent.
  await click((node) => node.props && node.props['data-media-confirm-cancel'] === 'true');
  assert.equal(r.find(tree, (node) => node.props && node.props['data-media-confirm'] !== undefined), undefined);
  assert.equal(service.calls.some((call) => call[0] === 'downloadArtifact'), false);
  // Re-open and explicitly confirm: the Remote receives the pinned ID and literal true.
  await click((node) => node.props && node.props['data-media-download'] === 'model-x');
  await click((node) => node.props && node.props['data-media-confirm-action'] === 'true');
  assert.deepEqual(service.calls.find((call) => call[0] === 'downloadArtifact'), ['downloadArtifact', 'model-x', true]);
  assert.equal(r.find(tree, (node) => node.props && node.props['data-media-confirm'] !== undefined), undefined);
  // Cancel while downloading sends only the ID.
  await click((node) => node.props && node.props['data-media-cancel'] === 'model-x');
  assert.deepEqual(service.calls.find((call) => call[0] === 'cancelDownload'), ['cancelDownload', 'model-x']);
  // Tier and runtime switches.
  await click((node) => node.props && node.props['data-media-select-tier'] === 'high-quality');
  assert.deepEqual(service.calls.find((call) => call[0] === 'selectTier'), ['selectTier', 'high-quality']);
  await click((node) => node.props && node.props['data-media-select-runtime'] === 'whisper-cpp-cpu-unverified');
  assert.deepEqual(service.calls.find((call) => call[0] === 'selectRuntime'), ['selectRuntime', 'whisper-cpp-cpu-unverified']);
  // Smoke test intent (no params).
  await click((node) => node.props && node.props['data-media-smoke'] === 'true');
  assert.deepEqual(service.calls.find((call) => call[0] === 'runSmokeTest'), ['runSmokeTest']);
  for (const cleanup of r.cleanups) { try { cleanup(); } catch { /* fixture cleanup */ } }
});

test('installed artifact cleanup, retry and remove-all require confirmation and only send IDs', async () => {
  const fixture = statusFixture();
  fixture.artifacts[1].state = 'installed';
  fixture.downloads[0] = { artifactId: 'model-x', state: 'failed', receivedBytes: 0, totalBytes: 574041195, progress: null, errorCode: 'MEDIA_HASH_MISMATCH', message: 'SHA-256 verification failed for the downloaded artifact', retryable: true, updatedAt: '2030-01-02T03:04:05.000Z' };
  const definition = loadClient();
  const service = fakeService(fixture);
  const timers = { scheduled: new Map(), cleared: [], next: 0 };
  const r = createRenderer(definition, service, timers);
  let { tree } = r.render(); await r.flush(); ({ tree } = r.render());
  const click = async (predicate) => { const node = r.find(tree, predicate); assert.ok(node, 'control not found'); node.props.onClick(); await settle(); ({ tree } = r.render()); };
  // Failed model shows its reason and opens retry confirmation; confirmation sends confirmed=true.
  const failedText = r.text(tree);
  assert.ok(failedText.includes('MEDIA_HASH_MISMATCH'));
  assert.ok(failedText.includes('SHA-256 verification failed for the downloaded artifact'));
  await click((node) => node.props && node.props['data-media-download'] === 'model-x');
  assert.equal(service.calls.some((call) => call[0] === 'retryDownload'), false);
  assert.ok(r.find(tree, (node) => node.props && node.props['data-media-confirm'] === 'retry'));
  await click((node) => node.props && node.props['data-media-confirm-action'] === 'true');
  assert.deepEqual(service.calls.find((call) => call[0] === 'retryDownload'), ['retryDownload', 'model-x', true]);
  // Installed runtime has a remove control that is also gated by confirmation.
  await click((node) => node.props && node.props['data-media-remove'] === 'runtime-x');
  assert.ok(r.find(tree, (node) => node.props && node.props['data-media-confirm'] === 'remove'));
  assert.equal(service.calls.some((call) => call[0] === 'removeArtifact'), false);
  assert.ok(r.text(tree).includes('confirmRemoveHint'));
  await click((node) => node.props && node.props['data-media-confirm-action'] === 'true');
  assert.deepEqual(service.calls.find((call) => call[0] === 'removeArtifact'), ['removeArtifact', 'runtime-x']);
  // Remove-all is gated and takes no arguments.
  await click((node) => node.props && node.props['data-media-remove-all'] === 'true');
  assert.ok(r.find(tree, (node) => node.props && node.props['data-media-confirm'] === 'removeAll'));
  await click((node) => node.props && node.props['data-media-confirm-action'] === 'true');
  assert.deepEqual(service.calls.find((call) => call[0] === 'removeAllArtifacts'), ['removeAllArtifacts']);
  for (const cleanup of r.cleanups) { try { cleanup(); } catch { /* fixture cleanup */ } }
});

test('loading/error/unavailable/degraded states and action failures are visible without echoing raw sensitive errors', async () => {
  const definition = loadClient();
  {
    const r = createRenderer(definition, undefined);
    let { tree } = r.render(); await r.flush(); ({ tree } = r.render());
    assert.match(r.text(tree), /unavailable/);
    assert.ok(r.find(tree, (node) => node.props && node.props['data-media-error'] === 'unavailable'));
  }
  {
    const r = createRenderer(definition, { async status() { throw new Error('transport failed'); } });
    let { tree } = r.render(); await r.flush(); ({ tree } = r.render());
    assert.ok(r.find(tree, (node) => node.props && node.props['data-media-error'] === 'failed'));
    assert.match(r.text(tree), /error/);
  }
  {
    const r = createRenderer(definition, { async status() { return { ok: false, error: { code: 'REMOTE_UNAVAILABLE', message: 'nope' } }; } });
    let { tree } = r.render(); await r.flush(); ({ tree } = r.render());
    assert.ok(r.find(tree, (node) => node.props && node.props['data-media-error'] === 'unavailable'));
  }
  {
    const degraded = statusFixture({
      ready: false, degraded: ['missing-service:tools', 'hardware-probe-unavailable'],
      hardware: {
        probedAt: '2030-01-02T03:04:05.000Z', platform: 'win32', arch: 'x64', ram: { totalBytes: 32 * 1024 ** 3, freeBytes: 12 * 1024 ** 3 },
        disk: { scope: 'plugin_data', totalBytes: 200 * 1024 ** 3, freeBytes: 75 * 1024 ** 3 }, gpus: [], gpuStatus: 'unavailable', gpuBackend: 'none', gpuErrorCode: 'nvidia-smi-unavailable',
      },
      recommendation: { tierId: 'light', rationaleCode: 'balanced-too-large', reasons: ['low_vram'] },
      runtime: { state: 'unavailable', runtimeId: null, modelId: null, pid: null, idleTtlMs: 300000, lastErrorCode: null, message: 'GPU unavailable.', lastSmoke: { status: 'never', at: null, tierId: null, runtimeId: null, diagnosticCode: null, outputSummary: null, durationMs: null } },
    });
    const r = createRenderer(definition, fakeService(degraded));
    let { tree } = r.render(); await r.flush(); ({ tree } = r.render());
    const text = r.text(tree);
    assert.match(text, /gpuUnavailable/);
    assert.match(text, /nvidia-smi-unavailable/);
    assert.match(text, /degradedLine/);
    assert.match(text, /missing-service:tools/);
    assert.match(text, /runtimeStateLine .*unavailable/);
    assert.match(text, /recommendationBalancedTooLarge/);
    assert.ok(r.find(tree, (node) => node.props && node.props['data-media-error'] === undefined));
  }
  {
    // Host rejects the intent: only the short stable error code is rendered, never its message/path.
    const failedFixture = statusFixture();
    failedFixture.downloads[0] = { artifactId: 'model-x', state: 'not_installed', receivedBytes: 0, totalBytes: 574041195, progress: null, errorCode: null, message: null, retryable: false, updatedAt: '2030-01-02T03:04:05.000Z' };
    const service = fakeService(failedFixture, { async downloadArtifact() { return { ok: false, error: { code: 'MEDIA_CONFIRMATION_REQUIRED', message: 'C:\\secret\\token\\path' } }; } });
    const timers = { scheduled: new Map(), cleared: [], next: 0 };
    const r = createRenderer(definition, service, timers);
    let { tree } = r.render(); await r.flush(); ({ tree } = r.render());
    const open = r.find(tree, (node) => node.props && node.props['data-media-download'] === 'model-x');
    open.props.onClick(); await settle(); ({ tree } = r.render());
    const confirm = r.find(tree, (node) => node.props && node.props['data-media-confirm-action'] === 'true');
    confirm.props.onClick(); await settle(); ({ tree } = r.render());
    const text = r.text(tree);
    assert.match(text, /actionFailed/);
    assert.ok(text.includes('MEDIA_CONFIRMATION_REQUIRED'));
    assert.equal(text.includes('C:\\secret'), false, 'raw error message/path must not be shown');
    assert.equal(text.includes('token'), false);
  }
});

test('a client poll timer exists only while downloading and is cleared on unmount; late replies are ignored', async () => {
  const timers = { scheduled: new Map(), cleared: [], next: 0 };
  const definition = loadClient(timers);
  const service = fakeService();
  const r = createRenderer(definition, service, timers);
  let { tree } = r.render(); await r.flush(); ({ tree } = r.render());
  assert.equal(timers.scheduled.size, 1, 'one cancellable poll timer is scheduled for an active download');
  const [{ callback }] = [...timers.scheduled.values()];
  const statusCount = service.calls.length;
  for (const cleanup of r.cleanups) { try { cleanup(); } catch { /* cleanup fixture */ } }
  assert.equal(timers.scheduled.size, 0, 'unmount clears the poll timer');
  assert.equal(timers.cleared.length >= 1, true);
  callback();
  await settle();
  assert.equal(service.calls.length, statusCount, 'a callback firing after unmount must not fetch or set state');
});

test('page shows smoke pass/error and runtime error states from the Host', async () => {
  const fixture = statusFixture();
  fixture.runtime.state = 'error';
  fixture.runtime.lastErrorCode = 'MEDIA_INSUFFICIENT_VRAM';
  fixture.runtime.message = 'not enough live free GPU memory for the runtime and safety margin';
  fixture.runtime.lastSmoke = { status: 'failed', at: '2030-01-02T03:05:05.000Z', tierId: 'balanced', runtimeId: 'whisper-cpp-cuda12.4', diagnosticCode: 'MEDIA_INSUFFICIENT_VRAM', outputSummary: null, durationMs: 32 };
  fixture.models.state = 'error';
  const definition = loadClient();
  const r = createRenderer(definition, fakeService(fixture));
  let { tree } = r.render(); await r.flush(); ({ tree } = r.render());
  const text = r.text(tree);
  assert.match(text, /runtimeStateLine/);
  assert.match(text, /MEDIA_INSUFFICIENT_VRAM/);
  assert.match(text, /smokeStatusLine/);
  assert.ok(r.find(tree, (node) => node.props && node.props['data-media-runtime-error'] === 'MEDIA_INSUFFICIENT_VRAM'));
  assert.ok(r.find(tree, (node) => node.props && node.props['data-media-smoke-state'] === 'failed'));
  assert.ok(r.find(tree, (node) => node.props && node.props['data-media-model-state'] === 'error'));
  for (const cleanup of r.cleanups) { try { cleanup(); } catch { /* fixture cleanup */ } }
});

test('default view keeps the active tier and its actions visible while long details and secondary controls start collapsed', async () => {
  const definition = loadClient();
  const fixture = statusFixture();
  fixture.downloads[0] = { artifactId: 'model-x', state: 'not_installed', receivedBytes: 0, totalBytes: 574041195, progress: null, errorCode: null, message: null, retryable: false, updatedAt: '2030-01-02T03:04:05.000Z' };
  const r = createRenderer(definition, fakeService(fixture));
  let { tree } = r.render(); await r.flush(); ({ tree } = r.render());
  const advanced = r.find(tree, (node) => node.props && node.props['data-media-more'] === 'advanced');
  assert.ok(advanced, 'advanced settings are folded into a disclosure');
  assert.equal(advanced.type, 'details');
  assert.notEqual(advanced.props.open, true);
  const hardware = r.find(tree, (node) => node.props && node.props['data-media-hardware'] === 'true');
  assert.ok(hardware, 'hardware detail stays available inside the folded group');
  const tiers = r.find(tree, (node) => node.props && node.props['data-media-more'] === 'tiers');
  assert.ok(tiers, 'secondary tiers are folded together');
  assert.notEqual(tiers.props.open, true);
  const activeTier = r.find(tree, (node) => node.props && node.props['data-media-tier'] === 'balanced');
  assert.ok(activeTier, 'the selected tier stays visible without opening a group');
  const tierDetails = r.find(tree, (node) => node.props && node.props['data-media-tier-details'] === 'balanced');
  assert.equal(tierDetails.type, 'details');
  assert.notEqual(tierDetails.props.open, true);
  assert.ok(r.find(tree, (node) => node.props && node.props['data-media-select-tier'] === 'high-quality'), 'secondary tier action still exists inside its disclosure');
  const download = r.find(tree, (node) => node.props && node.props['data-media-tier-download'] === 'model-x');
  assert.ok(download, 'the selected tier download action is available without opening advanced settings');
  assert.ok(activeTier.children.includes(download) || JSON.stringify(activeTier).includes('data-media-tier-download'), 'tier action belongs to the visible active tier card');
  assert.ok(r.find(tree, (node) => node.props && node.props['data-media-summary'] !== undefined), 'a short ready or degraded summary is shown at the top');
  const beforeCalls = r.findAll(tree, (node) => node.props && node.props['data-media-select-tier'] === 'high-quality').length;
  assert.equal(beforeCalls, 1);
  for (const cleanup of r.cleanups) { try { cleanup(); } catch { /* fixture cleanup */ } }
});

test('native recon switch renders checked/off/gate-disabled/unavailable states and sends exactly one boolean Remote intent', async () => {
  const definition = loadClient();
  {
    const service = fakeService();
    const r = createRenderer(definition, service);
    let { tree } = r.render(); await r.flush(); ({ tree } = r.render());
    const toggle = r.find(tree, (node) => node.props && node.props['data-media-recon-toggle'] === 'true');
    assert.ok(toggle, 'recon switch exists in the native settings page');
    assert.equal(toggle.props.type, 'checkbox');
    assert.equal(toggle.props.role, 'switch');
    assert.equal(toggle.props.checked, true);
    assert.equal(toggle.props.disabled, false);
    assert.ok(r.find(tree, (node) => node.props && node.props['data-media-recon'] === 'available'));
    assert.ok(r.find(tree, (node) => node.props && node.props['data-media-recon-effective'] === 'on'));
    const text = r.text(tree);
    for (const key of ['reconHeading', 'reconHint', 'reconToggleLabel', 'reconEffectiveOn', 'reconPrivacyNote']) assert.ok(text.includes(key), 'visible recon copy ' + key);
    // Toggle from on to off: exactly one strict boolean goes to the Host Remote.
    toggle.props.onChange();
    await settle(); ({ tree } = r.render());
    assert.deepEqual(service.calls.find((call) => call[0] === 'setReconEnabled'), ['setReconEnabled', false]);
    assert.equal(r.find(tree, (node) => node.props && node.props['data-media-recon-toggle'] === 'true').props.checked, false);
    assert.ok(r.find(tree, (node) => node.props && node.props['data-media-recon-effective'] === 'off'));
    assert.equal(r.find(tree, (node) => node.props && node.props['data-media-recon-reason'] === 'disabled') !== undefined, true);
    assert.match(r.text(tree), /reconEffectiveOff/);
    // Toggle back on.
    tree = r.render().tree;
    r.find(tree, (node) => node.props && node.props['data-media-recon-toggle'] === 'true').props.onChange();
    await settle(); ({ tree } = r.render());
    assert.deepEqual(service.calls.filter((call) => call[0] === 'setReconEnabled')[1], ['setReconEnabled', true]);
    assert.equal(r.find(tree, (node) => node.props && node.props['data-media-recon-toggle'] === 'true').props.checked, true);
    for (const cleanup of r.cleanups) { try { cleanup(); } catch { /* fixture cleanup */ } }
  }
  {
    // Publication gate not passed: the user preference is saved and shown, but effective stays off with a clear reason.
    const fixture = statusFixture();
    fixture.recon = { preference: true, gatePassed: false, effectiveEnabled: false, reason: 'gate_unavailable', activeJobs: 0, queuedJobs: 0 };
    const service = fakeService(fixture);
    const r = createRenderer(definition, service);
    let { tree } = r.render(); await r.flush(); ({ tree } = r.render());
    const toggle = r.find(tree, (node) => node.props && node.props['data-media-recon-toggle'] === 'true');
    assert.equal(toggle.props.checked, true, 'the saved preference is visible even when the gate blocks the effective default');
    assert.equal(toggle.props.disabled, false, 'the preference can still be saved while the gate is closed');
    assert.ok(r.find(tree, (node) => node.props && node.props['data-media-recon-effective'] === 'off'));
    assert.ok(r.find(tree, (node) => node.props && node.props['data-media-recon-gate'] === 'false'));
    assert.equal(r.find(tree, (node) => node.props && node.props['data-media-recon-reason'] === 'gate_unavailable') !== undefined, true);
    assert.match(r.text(tree), /reconEffectiveOff/);
    for (const cleanup of r.cleanups) { try { cleanup(); } catch { /* fixture cleanup */ } }
  }
  {
    // Older/unavailable worker: the switch is disabled and says why, without guessing an effective state.
    const fixture = statusFixture();
    delete fixture.recon;
    const r = createRenderer(definition, fakeService(fixture));
    let { tree } = r.render(); await r.flush(); ({ tree } = r.render());
    const toggle = r.find(tree, (node) => node.props && node.props['data-media-recon-toggle'] === 'true');
    assert.equal(toggle.props.disabled, true);
    assert.ok(r.find(tree, (node) => node.props && node.props['data-media-recon'] === 'unavailable'));
    assert.ok(r.find(tree, (node) => node.props && node.props['data-media-recon-effective'] === 'unavailable'));
    assert.match(r.text(tree), /reconUnavailable/);
    for (const cleanup of r.cleanups) { try { cleanup(); } catch { /* fixture cleanup */ } }
  }
  {
    // Host rejects the toggle: the page shows only the short stable code and keeps the previous state visible.
    const service = fakeService(statusFixture(), { async setReconEnabled() { return { ok: false, error: { code: 'MEDIA_INVALID_INPUT', message: 'C:\\secret\\token' } }; } });
    const r = createRenderer(definition, service);
    let { tree } = r.render(); await r.flush(); ({ tree } = r.render());
    r.find(tree, (node) => node.props && node.props['data-media-recon-toggle'] === 'true').props.onChange();
    await settle(); ({ tree } = r.render());
    const text = r.text(tree);
    assert.match(text, /actionFailed/);
    assert.ok(text.includes('MEDIA_INVALID_INPUT'));
    assert.equal(text.includes('C:\\secret'), false);
    assert.equal(text.includes('token'), false);
    assert.equal(r.find(tree, (node) => node.props && node.props['data-media-recon-toggle'] === 'true').props.checked, true);
    for (const cleanup of r.cleanups) { try { cleanup(); } catch { /* fixture cleanup */ } }
  }
});

test('recon settings copy explains local audio sampling, routed keyframe upload, retention and immediate cancellation in en and zh', () => {
  const definition = loadClient();
  let dictionaries = null;
  const fakeReact = { createElement() { return {}; }, useState(initial) { return [initial, () => {}]; }, useRef(initial) { return { current: initial }; }, useEffect() {} };
  const module = definition.factory((name) => {
    if (name === 'react') return fakeReact;
    throw new Error('unexpected client runtime import: ' + name);
  });
  module.apply({
    locale: { bind() { return (key) => key; }, register(ns, values) { dictionaries = values; return () => {}; } },
    remote: { $mount() { return Promise.resolve(() => {}); } },
    slots: { inject(_name, callback) { callback(); }, register() { return () => {}; } },
    effect(fn) { return fn(); },
    get() { return undefined; },
  });
  assert.ok(dictionaries);
  assert.match(dictionaries.en.reconPrivacyNote, /audio/i);
  assert.match(dictionaries.en.reconPrivacyNote, /keyframe/i);
  assert.match(dictionaries.en.reconPrivacyNote, /current session model route/i);
  assert.match(dictionaries.en.reconPrivacyNote, /TTL|retention/i);
  assert.match(dictionaries.en.reconPrivacyNote, /cleanup/i);
  assert.match(dictionaries.en.reconPrivacyNote, /cancel/i);
  assert.match(dictionaries.en.reconPrivacyNote, /recon:false/);
  assert.match(dictionaries.zh.reconPrivacyNote, /音频/);
  assert.match(dictionaries.zh.reconPrivacyNote, /关键帧/);
  assert.match(dictionaries.zh.reconPrivacyNote, /会话模型路由/);
  assert.match(dictionaries.zh.reconPrivacyNote, /保留期/);
  assert.match(dictionaries.zh.reconPrivacyNote, /清理/);
  assert.match(dictionaries.zh.reconPrivacyNote, /取消/);
  assert.match(dictionaries.zh.reconPrivacyNote, /recon:false/);
  assert.deepEqual(Object.keys(dictionaries.en).sort(), Object.keys(dictionaries.zh).sort());
  assert.equal(dictionaries.en.action_setReconEnabled, 'reconnaissance switch');
  assert.equal(dictionaries.zh.action_setReconEnabled, '侦察开关');
});
