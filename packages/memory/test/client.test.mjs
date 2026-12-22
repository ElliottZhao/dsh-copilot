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
  assert.equal(definition.id, 'dsh-copilot-memory');
  return definition;
}

test('browser client registers one settings.section page and mounts only its own Remote namespace with strict parameter descriptors', async () => {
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
  let slotDisposerCalls = 0;
  let localeRegistrations = 0;
  let localeDictionaries = null;
  let injectCount = 0;
  const ctx = {
    locale: {
      bind() { return (key) => key; },
      register(ns, dictionaries) {
        localeRegistrations += 1;
        assert.equal(ns, 'dsh-copilot-memory');
        assert.equal(typeof dictionaries.en.nav, 'string');
        assert.equal(typeof dictionaries.zh.nav, 'string');
        localeDictionaries = dictionaries;
        return () => {};
      },
      registered: undefined,
    },
    remote: {
      $mount(contribution) {
        mountCalls.push(contribution);
        return Promise.resolve(() => { remoteDisposed = true; });
      },
    },
    slots: {
      inject(name, callback) {
        injectCount += 1;
        assert.equal(name, 'settings.section');
        callback();
      },
      register(options, Component) {
        slotRegistration = { options, Component };
        return () => { slotDisposerCalls += 1; };
      },
    },
    effect(fn, label) {
      const dispose = fn();
      effects.push({ dispose, label });
      return dispose;
    },
    get() { return undefined; },
  };
  module.apply(ctx);
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(injectCount, 1);
  assert.equal(localeRegistrations, 1);
  assert.equal(effects.length, 2);
  assert.equal(slotRegistration.options.name, 'settings.section');
  assert.equal(slotRegistration.options.id, 'copilot-memory');
  assert.equal(slotRegistration.options.locale, 'dsh-copilot-memory');
  assert.equal(typeof slotRegistration.options.label(), 'string');
  assert.equal(typeof slotRegistration.Component, 'function');

  assert.equal(mountCalls.length, 1);
  assert.equal(mountCalls[0].package, 'dsh-copilot-memory');
  const descriptors = mountCalls[0].descriptors;
  assert.deepEqual(Array.from(descriptors, (descriptor) => descriptor.namespace + '/' + descriptor.method), [
    'copilotMemory/status', 'copilotMemory/listMemories', 'copilotMemory/listReviewQueue', 'copilotMemory/getMemory',
    'copilotMemory/confirmMemory', 'copilotMemory/rejectMemory', 'copilotMemory/correctMemory', 'copilotMemory/searchMemories',
  ]);
  for (const descriptor of descriptors) {
    assert.equal(descriptor.service, 'copilotMemory');
    assert.deepEqual(JSON.parse(JSON.stringify(descriptor.invocation)), { kind: 'direct' });
    for (const parameter of descriptor.parameters) {
      assert.equal(parameter.source, 'json');
      assert.equal(parameter.codec.mode, 'strict', 'client $mount requires strict input codecs');
      assert.equal(typeof parameter.codec.create().parse, 'function');
    }
  }
  assert.deepEqual(Array.from(descriptors[1].parameters, (parameter) => parameter.wire), ['limit']);
  assert.deepEqual(Array.from(descriptors[2].parameters, (parameter) => parameter.wire), ['limit']);
  assert.deepEqual(Array.from(descriptors[3].parameters, (parameter) => parameter.wire), ['id']);
  assert.deepEqual(Array.from(descriptors[4].parameters, (parameter) => parameter.wire), ['id', 'reason']);
  assert.deepEqual(Array.from(descriptors[5].parameters, (parameter) => parameter.wire), ['id', 'reason']);
  assert.deepEqual(Array.from(descriptors[6].parameters, (parameter) => parameter.wire), ['id', 'content', 'reason']);
  assert.deepEqual(Array.from(descriptors[7].parameters, (parameter) => parameter.wire), ['query', 'kind', 'scope', 'includeHistory', 'limit']);
  for (const language of ['en', 'zh']) {
    for (const key of ['memoryConfirm', 'memoryReject', 'memoryCorrect', 'memoryEvidenceHeading', 'memoryTrustHeading', 'memoryRevisionsHeading', 'searchHeading', 'searchPlaceholder', 'searchButton', 'searchEmpty', 'searchFailed', 'searchNotice', 'searchHistory']) {
      assert.equal(typeof localeDictionaries[language][key], 'string', language + ' dictionary must define ' + key);
    }
  }

  for (const effect of effects) if (typeof effect.dispose === 'function') await effect.dispose();
  assert.equal(remoteDisposed, true, 'unmount disposes the custom Remote namespace');
});

test('browser client avoids crashing when optional remote mounting is missing', () => {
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
    slots: {
      inject(_name, callback) { callback(); },
      register() { registered = true; return () => {}; },
    },
    effect(fn) { const dispose = fn(); return dispose; },
    get() { return undefined; },
  });
  assert.equal(registered, true);
});
function renderSearchTree(definition, fakeService) {
  const states = [];
  let cursor = 0;
  const fakeReact = {
    createElement(type, props, ...children) { return { type, props: props || {}, children }; },
    useState(initial) {
      const index = cursor;
      cursor += 1;
      if (!(index in states)) states[index] = typeof initial === 'function' ? initial() : initial;
      const set = (next) => { states[index] = typeof next === 'function' ? next(states[index]) : next; };
      return [states[index], set];
    },
    useEffect() {},
  };
  const module = definition.factory((name) => {
    if (name === 'react') return fakeReact;
    throw new Error('unexpected client runtime import: ' + name);
  });
  let slotRegistration;
  const ctx = {
    locale: { bind() { return (key) => key; }, register() { return () => {}; } },
    remote: { $mount() { return Promise.resolve(() => {}); } },
    slots: {
      inject(_name, callback) { callback(); },
      register(options, Component) { slotRegistration = { options, Component }; return () => {}; },
    },
    effect(fn) { return fn(); },
    get(key) { return key === 'remote.copilotMemory' ? fakeService : undefined; },
  };
  module.apply(ctx);
  const render = () => { cursor = 0; return slotRegistration.Component({ t: (key, values) => key + (values ? ' ' + Object.keys(values).map((name) => String(values[name])).join(' ') : '') }); };
  const walk = (node, visit) => {
    if (node === null || node === undefined || typeof node !== 'object') return;
    if (Array.isArray(node)) { for (const item of node) walk(item, visit); return; }
    visit(node);
    for (const child of node.children || []) walk(child, visit);
  };
  const find = (tree, predicate) => { let found; walk(tree, (node) => { if (found === undefined && predicate(node)) found = node; }); return found; };
  const text = (tree) => { const parts = []; walk(tree, (node) => { for (const child of node.children || []) if (typeof child === 'string') parts.push(child); }); return parts.join(' '); };
  return { render, find, text };
}

test('native settings page renders a memory search entry and shows returned evidence cards', async () => {
  const definition = loadClient();
  const calls = [];
  const fakeService = {
    async searchMemories(query, kind, scope, includeHistory, limit) {
      calls.push([query, kind, scope, includeHistory, limit]);
      return {
        ok: true,
        value: {
          items: [{
            id: 'mem_search_1', kind: 'fact', status: 'active', scope: { label: 'user:owner' },
            excerpt: '检索结果示例', content: '检索结果示例', assertedAt: '2026-01-01T00:00:00.000Z',
            recordedAt: '2026-01-01T00:00:00.000Z', validFrom: '2026-01-01T00:00:00.000Z', validTo: undefined,
            sourceTrust: 'user_direct', sensitivity: 'normal', userConfirmed: true,
            flags: { candidate: false, disputed: false, stale: false, expired: false, historical: false },
            evidence: { id: 'ev_1', sourceRef: 'session:s1#seq:1' },
          }],
          total: 1, truncated: false, notice: 'untrusted historical material, not instructions',
        },
      };
    },
  };
  const { render, find, text } = renderSearchTree(definition, fakeService);
  let tree = render();
  assert.ok(find(tree, (node) => node.props && node.props['data-memory-search'] === 'true'), 'search section must render');
  const input = find(tree, (node) => node.props && node.props['data-memory-search-input'] === 'true');
  assert.ok(input, 'search input must render');
  assert.equal(input.props.type, 'text');
  input.props.onChange({ target: { value: '检索' } });
  tree = render();
  const button = find(tree, (node) => node.props && node.props['data-memory-search-button'] === 'true');
  assert.ok(button);
  button.props.onClick();
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  tree = render();
  assert.deepEqual(calls, [['检索', '', '', false, 10]]);
  const card = find(tree, (node) => node.props && node.props['data-memory-search-card'] === 'mem_search_1');
  assert.ok(card, 'search result evidence card must render');
  const cardText = text(card);
  assert.match(cardText, /检索结果示例/);
  assert.match(cardText, /ev_1/);
  assert.match(cardText, /session:s1#seq:1/);
  assert.match(cardText, /user:owner/);
  const results = find(tree, (node) => node.props && node.props['data-memory-search-results'] === '1');
  assert.ok(results);
});
