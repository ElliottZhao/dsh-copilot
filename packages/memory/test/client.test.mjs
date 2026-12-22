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
  let dictionaries;
  let injectCount = 0;
  const ctx = {
    locale: {
      bind() { return (key) => key; },
      register(ns, dictionaries) {
        localeRegistrations += 1;
        assert.equal(ns, 'dsh-copilot-memory');
        assert.equal(typeof dictionaries.en.nav, 'string');
        assert.equal(typeof dictionaries.zh.nav, 'string');
        this.registered = dictionaries;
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
  dictionaries = ctx.locale.registered;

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
    'copilotMemory/confirmMemory', 'copilotMemory/rejectMemory', 'copilotMemory/correctMemory',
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
  for (const locale of ['en', 'zh']) {
    for (const key of ['memoryConfirm', 'memoryReject', 'memoryCorrect', 'memoryEvidenceHeading', 'memoryTrustHeading', 'memoryRevisionsHeading']) {
      assert.equal(typeof dictionaries[locale][key], 'string', `missing ${locale} locale key ${key}`);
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
