import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');

function loadClient() {
  const code = readFileSync(join(root, 'client.js'), 'utf8');
  let definition;
  const sandbox = { window: { __ModuleLoader__: { load(def) { definition = def; } } } };
  vm.runInNewContext(code, sandbox, { filename: 'client.js' });
  assert.ok(definition, 'client module must register through window.__ModuleLoader__.load');
  assert.equal(definition.id, 'dsh-copilot-media');
  return definition;
}

test('browser client registers one settings.section page (copilot-media) and mounts only its own read-only Remote namespace', async () => {
  const definition = loadClient();
  const fakeReact = {
    createElement() { return {}; },
    useState(initial) { return [typeof initial === 'function' ? initial() : initial, () => {}]; },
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
  let injectCount = 0;
  const ctx = {
    locale: {
      bind() { return (key) => key; },
      register(ns, dictionaries) {
        assert.equal(ns, 'dsh-copilot-media');
        assert.equal(typeof dictionaries.en.nav, 'string');
        assert.equal(typeof dictionaries.zh.nav, 'string');
        localeDictionaries = dictionaries;
        return () => {};
      },
    },
    remote: {
      $mount(contribution) { mountCalls.push(contribution); return Promise.resolve(() => { remoteDisposed = true; }); },
    },
    slots: {
      inject(name, callback) { injectCount += 1; assert.equal(name, 'settings.section'); callback(); },
      register(options, Component) { slotRegistration = { options, Component }; return () => {}; },
    },
    effect(fn, label) { const dispose = fn(); effects.push({ dispose, label }); return dispose; },
    get() { return undefined; },
  };
  module.apply(ctx);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(injectCount, 1);
  assert.equal(effects.length, 2);
  assert.equal(slotRegistration.options.name, 'settings.section');
  assert.equal(slotRegistration.options.id, 'copilot-media');
  assert.equal(slotRegistration.options.locale, 'dsh-copilot-media');
  assert.equal(slotRegistration.options.order, 61);
  assert.equal(typeof slotRegistration.options.label(), 'string');
  assert.equal(typeof slotRegistration.Component, 'function');
  assert.equal(mountCalls.length, 1);
  assert.equal(mountCalls[0].package, 'dsh-copilot-media');
  const descriptors = mountCalls[0].descriptors;
  assert.equal(descriptors.length, 1, 'the Settings page must mount only the read-only status endpoint');
  assert.equal(descriptors[0].namespace, 'copilotMedia');
  assert.equal(descriptors[0].service, 'copilotMedia');
  assert.equal(descriptors[0].method, 'status');
  assert.equal(descriptors[0].id, 'dsh-copilot-media/copilotMedia/status');
  assert.deepEqual(JSON.parse(JSON.stringify(descriptors[0].invocation)), { kind: 'direct' });
  assert.equal(descriptors[0].parameters.length, 0);
  for (const descriptor of descriptors) {
    for (const parameter of descriptor.parameters) assert.equal(parameter.codec.mode, 'strict');
  }
  assert.equal(descriptors.some((descriptor) => /download|cancel|switch|cleanup|delete|set|write/i.test(descriptor.method)), false);
  const code = readFileSync(join(root, 'client.js'), 'utf8');
  const usedKeys = [...code.matchAll(/\bt\('([A-Za-z0-9_]+)'/g)].map((match) => match[1]);
  assert.ok(usedKeys.length > 10);
  assert.deepEqual(Object.keys(localeDictionaries.en).sort(), Object.keys(localeDictionaries.zh).sort(), 'en and zh dictionaries must expose the same keys');
  for (const key of usedKeys) {
    assert.equal(typeof localeDictionaries.en[key], 'string', 'en missing ' + key);
    assert.equal(typeof localeDictionaries.zh[key], 'string', 'zh missing ' + key);
  }
  for (const effect of effects) if (typeof effect.dispose === 'function') await effect.dispose();
  assert.equal(remoteDisposed, true, 'unmount disposes the custom Remote namespace');
});

test('browser client avoids crashing when optional remote mounting or service lookup is missing', () => {
  const definition = loadClient();
  const fakeReact = {
    createElement() { return {}; },
    useState(initial) { return [typeof initial === 'function' ? initial() : initial, () => {}]; },
    useEffect() {},
  };
  const module = definition.factory(() => fakeReact);
  let registered = false;
  module.apply({
    locale: { bind() { return (key) => key; } },
    slots: { inject(_name, callback) { callback(); }, register() { registered = true; return () => {}; } },
    effect(fn) { return fn(); },
    get() { return undefined; },
  });
  assert.equal(registered, true);
});

function createRenderer(definition, fakeService, extraGet = undefined) {
  const states = [];
  let cursor = 0;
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
  // t echoes the key and placeholder values so assertions can see exactly what the page was given.
  const t = (key, values) => key + (values ? ' ' + Object.keys(values).map((name) => String(values[name])).join(' | ') : '');
  module.apply(ctx);
  const render = () => { cursor = 0; pendingEffects = []; return { tree: slotRegistration.Component({ t }), pendingEffects }; };
  const flush = async () => {
    const effects = pendingEffects.slice(); pendingEffects = [];
    for (const effect of effects) { const cleanup = effect(); if (typeof cleanup === 'function') cleanups.push(cleanup); }
    await new Promise((resolve) => setImmediate(resolve));
    await Promise.resolve(); await Promise.resolve();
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
  const texts = (tree) => { const parts = []; walk(tree, (node) => { if (typeof node === 'string') parts.push(node); }); return parts; };
  return {
    render, flush, find, texts,
    text(tree) { return texts(tree).join(' '); },
    cleanups,
  };
}

function statusFixture(overrides = {}) {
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
      gpus: [{ index: 0, name: 'NVIDIA GeForce RTX 4060 Laptop GPU', totalVramBytes: 8188 * 1024 ** 2, freeVramBytes: 3094 * 1024 ** 2, usedVramBytes: 4863 * 1024 ** 2, driverVersion: '591.74' }],
      gpuStatus: 'available', gpuBackend: 'nvidia-smi', gpuErrorCode: null,
    },
    models: { state: 'not_ready', activeModel: null, installedModels: [], message: 'No verified local speech or vision model is installed.' },
    capabilities: { lightProbe: true, lightStructural: true, speechRecognition: false, semanticSearch: false, frameInspection: false, modelDownload: false },
    notice: 'read only',
    ...overrides,
  };
}

test('native settings page shows real read-only GPU/VRAM/RAM/disk probe and model-not-ready state, with no media content or credentials', async () => {
  const definition = loadClient();
  const calls = [];
  const fixture = statusFixture();
  const fakeService = { async status() { calls.push('status'); return { ok: true, value: JSON.parse(JSON.stringify(fixture)) }; } };
  const r = createRenderer(definition, fakeService);
  let { tree } = r.render();
  assert.equal(r.find(tree, (node) => node.props && node.props['data-plugin'] === 'dsh-copilot-media') !== undefined, true);
  await r.flush();
  ({ tree } = r.render());
  const text = r.text(tree);
  assert.match(text, /title/);
  assert.match(text, /hardwareHeading/);
  assert.match(text, /gpuHeading/);
  assert.match(text, /gpuLine/);
  assert.match(text, /NVIDIA GeForce RTX 4060 Laptop GPU/);
  assert.match(text, /8\.0 GiB/);
  assert.match(text, /3\.0 GiB/);
  assert.match(text, /591\.74/);
  assert.match(text, /ramLine/);
  assert.match(text, /32\.0 GiB/);
  assert.match(text, /diskLine/);
  assert.match(text, /75\.0 GiB/);
  assert.match(text, /modelHeading/);
  assert.match(text, /modelStateLine/);
  assert.match(text, /not_ready/);
  assert.match(text, /modelNotReady/);
  assert.match(text, /modelNotReadyHint/);
  assert.match(text, /capabilitiesLine/);
  assert.match(text, /privacy/);
  const stateNode = r.find(tree, (node) => node.props && node.props['data-media-model-state'] !== undefined);
  assert.equal(stateNode.props['data-media-model-state'], 'not_ready');
  assert.ok(r.find(tree, (node) => node.props && node.props['data-media-hardware'] === 'true'));
  assert.ok(r.find(tree, (node) => node.props && node.props['data-media-models'] === 'true'));
  assert.ok(r.find(tree, (node) => node.props && node.props['data-media-gpu'] === '0'));
  assert.ok(r.find(tree, (node) => node.props && node.props['data-media-ram'] === 'true'));
  assert.ok(r.find(tree, (node) => node.props && node.props['data-media-disk'] === 'true'));
  assert.equal(calls.length, 1, 'status is fetched once when the section opens');
  assert.equal(text.includes('sample.wav'), false);
  assert.equal(text.includes('media_id'), false);
  assert.equal(text.includes('\\'), false, 'rendered settings must not contain filesystem paths');
  for (const key of ['api_key', 'password', 'token', 'secret']) assert.equal(text.toLowerCase().includes(key), false, 'rendered settings must not contain credential-like fields');
  const refresh = r.find(tree, (node) => node.props && node.props['data-media-refresh'] === 'true');
  assert.ok(refresh);
  assert.equal(refresh.type, 'button');
  refresh.props.onClick();
  ({ tree } = r.render());
  await r.flush();
  ({ tree } = r.render());
  assert.equal(calls.length, 2);
  assert.match(r.text(tree), /NVIDIA GeForce RTX 4060 Laptop GPU/);
  for (const cleanup of r.cleanups) { try { cleanup(); } catch { /* cleanup is optional in this fixture */ } }
});

test('native settings page degrades honestly: missing service, failed status, degraded status and GPU probe unavailable', async () => {
  const definition = loadClient();
  {
    const r = createRenderer(definition, undefined);
    let { tree } = r.render();
    await r.flush();
    ({ tree } = r.render());
    assert.match(r.text(tree), /unavailable/);
    assert.equal(r.find(tree, (node) => node.props && node.props['data-media-hardware'] === 'true'), undefined);
    assert.equal(r.find(tree, (node) => node.props && node.props['data-media-error'] === 'unavailable') !== undefined, true);
  }
  {
    const r = createRenderer(definition, { async status() { throw new Error('transport failed'); } });
    let { tree } = r.render();
    await r.flush();
    ({ tree } = r.render());
    assert.match(r.text(tree), /error/);
    assert.equal(r.find(tree, (node) => node.props && node.props['data-media-error'] === 'failed') !== undefined, true);
  }
  {
    const r = createRenderer(definition, { async status() { return { ok: false, error: { code: 'REMOTE_UNAVAILABLE', message: 'nope' } }; } });
    let { tree } = r.render();
    await r.flush();
    ({ tree } = r.render());
    assert.equal(r.find(tree, (node) => node.props && node.props['data-media-error'] === 'unavailable') !== undefined, true);
    assert.match(r.text(tree), /unavailable/);
  }
  {
    const fixture = statusFixture({
      ready: false, degraded: ['missing-service:tools', 'hardware-probe-unavailable'],
      hardware: {
        probedAt: '2030-01-02T03:04:05.000Z', platform: 'win32', arch: 'x64',
        ram: { totalBytes: 32 * 1024 ** 3, freeBytes: 12 * 1024 ** 3 },
        disk: { scope: 'plugin_data', totalBytes: 200 * 1024 ** 3, freeBytes: 75 * 1024 ** 3 },
        gpus: [], gpuStatus: 'unavailable', gpuBackend: 'none', gpuErrorCode: 'nvidia-smi-unavailable',
      },
    });
    const r = createRenderer(definition, { async status() { return { ok: true, value: fixture }; } });
    let { tree } = r.render();
    await r.flush();
    ({ tree } = r.render());
    const text = r.text(tree);
    assert.match(text, /gpuUnavailable/);
    assert.match(text, /nvidia-smi-unavailable/);
    assert.equal(r.find(tree, (node) => node.props && node.props['data-media-gpu'] !== undefined), undefined);
    assert.match(text, /ramLine/);
    assert.match(text, /diskLine/);
    assert.match(text, /degradedLine/);
    assert.match(text, /missing-service:tools/);
    assert.match(text, /hardware-probe-unavailable/);
    assert.equal(r.find(tree, (node) => node.props && node.props['data-media-status-line'] !== undefined) !== undefined, true);
    assert.match(text, /degraded/);
  }
});
