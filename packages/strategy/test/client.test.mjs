import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const here = dirname(fileURLToPath(import.meta.url));
const clientCode = readFileSync(join(here, '..', 'client.js'), 'utf8');
const REF = 'HITHINK_FINANCE_API_KEY';

function loadDefinition() {
  let definition;
  vm.runInNewContext(clientCode, { window: { __ModuleLoader__: { load(value) { definition = value; } } } }, { filename: 'client.js' });
  assert.ok(definition, 'client must register via window.__ModuleLoader__.load');
  assert.equal(definition.id, 'dsh-copilot-strategy');
  return definition;
}

function fakeCredentials(initial) {
  let value = initial;
  const calls = [];
  return {
    calls,
    get value() { return value; },
    describe(refs) {
      calls.push(['describe', refs]);
      return Promise.resolve({ ok: true, value: { [REF]: value === undefined
        ? { configured: false, writable: true }
        : { configured: true, writable: true, source: 'file', masked: 'sk-***-test' } } });
    },
    set(ref, next) { calls.push(['set', ref, next]); value = next; return Promise.resolve({ ok: true }); },
    unset(ref) { calls.push(['unset', ref]); value = undefined; return Promise.resolve({ ok: true }); },
  };
}

function mountClient(definition, credentials) {
  const states = [];
  let cursor = 0;
  let effectCursor = 0;
  const effectDeps = [];
  let pendingEffects = [];
  const fakeReact = {
    createElement(type, props, ...children) { return { type, props: props || {}, children }; },
    useState(initial) {
      const index = cursor; cursor += 1;
      if (!(index in states)) states[index] = typeof initial === 'function' ? initial() : initial;
      return [states[index], (next) => { states[index] = typeof next === 'function' ? next(states[index]) : next; }];
    },
    useEffect(fn, deps) {
      const index = effectCursor; effectCursor += 1;
      const previous = effectDeps[index];
      const changed = previous === undefined || deps === undefined || deps.length !== previous.length || deps.some((v, i) => !Object.is(v, previous[i]));
      if (changed) { effectDeps[index] = deps === undefined ? undefined : [...deps]; pendingEffects.push(fn); }
    },
  };
  const module = definition.factory((name) => { if (name === 'react') return fakeReact; throw new Error('unexpected runtime import ' + name); });
  let registration;
  let locale;
  const ctx = {
    locale: { bind() { return (key) => key; }, register(ns, dictionaries) { locale = dictionaries; return () => {}; } },
    slots: { inject(name, callback) { assert.equal(name, 'settings.section'); callback(); }, register(options, Component) { registration = { options, Component }; return () => {}; } },
    effect(fn) { return fn(); },
    remote: { $on() { return () => {}; } },
    get(name) { if (name === 'remote.credentials' || name === 'credentials') return credentials; return undefined; },
  };
  module.apply(ctx);
  assert.ok(registration, 'settings.section must be registered');
  const render = () => { cursor = 0; effectCursor = 0; pendingEffects = []; return registration.Component({ t: (key) => key }); };
  const flush = async () => { const effects = pendingEffects.slice(); pendingEffects = []; for (const effect of effects) effect(); await settle(); };
  return { module, ctx, registration, locale, render, flush };
}

async function settle() {
  await new Promise((resolve) => setImmediate(resolve));
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
}
function walk(node, visit) {
  if (node === null || node === undefined) return;
  if (typeof node !== 'object') return;
  if (Array.isArray(node)) { for (const item of node) walk(item, visit); return; }
  visit(node);
  for (const child of node.children || []) walk(child, visit);
}
function find(node, predicate) { let found; walk(node, (entry) => { if (found === undefined && predicate(entry)) found = entry; }); return found; }
function allText(node) { const parts = []; walk(node, (entry) => { for (const child of entry.children || []) if (typeof child === 'string') parts.push(child); }); return parts.join(' '); }

test('browser client registers a Strategy Lab settings section with credential save and clear', async () => {
  const definition = loadDefinition();
  const credentials = fakeCredentials(undefined);
  const client = mountClient(definition, credentials);
  assert.deepEqual([...client.module.inject], ['slots', 'locale', 'remote']);
  assert.equal(client.registration.options.name, 'settings.section');
  assert.equal(client.registration.options.id, 'copilot-strategy');
  assert.equal(client.registration.options.order, 65);
  assert.equal(client.registration.options.label(), 'nav');
  assert.ok(client.locale.en.credentialHeading.includes('Hithink'));
  assert.ok(client.locale.zh.credentialHeading.includes('同花顺'));

  let tree = client.render();
  await client.flush();
  tree = client.render();
  let status = find(tree, (node) => node.props?.['data-credential-ref'] === REF);
  assert.equal(status.props['data-strategy-credential-configured'], 'false');
  assert.equal(JSON.stringify(tree).includes('undefined'), false, 'rendering must not expose undefined values');
  let input = find(tree, (node) => node.props?.['data-strategy-credential-input'] === 'true');
  let save = find(tree, (node) => node.props?.['data-strategy-credential-save'] === 'true');
  let clear = find(tree, (node) => node.props?.['data-strategy-credential-clear'] === 'true');
  assert.equal(input.props.type, 'password');
  assert.equal(input.props.value, '');
  assert.equal(save.props.disabled, true);
  assert.equal(clear.props.disabled, true);
  assert.equal(credentials.calls.filter((call) => call[0] === 'describe').length, 1);

  input.props.onChange({ target: { value: 'sk-only-in-the-password-box' } });
  tree = client.render();
  save = find(tree, (node) => node.props?.['data-strategy-credential-save'] === 'true');
  assert.equal(save.props.disabled, false);
  save.props.onClick();
  tree = client.render();
  await settle();
  tree = client.render();
  assert.deepEqual(credentials.calls.find((call) => call[0] === 'set'), ['set', REF, 'sk-only-in-the-password-box']);
  assert.equal(JSON.stringify(tree).includes('sk-only-in-the-password-box'), false, 'saved secret is not echoed after save');
  status = find(tree, (node) => node.props?.['data-credential-ref'] === REF);
  assert.equal(status.props['data-strategy-credential-configured'], 'true');
  assert.ok(allText(tree).includes('credentialSource'));
  assert.ok(allText(tree).includes('credentialMasked'));
  input = find(tree, (node) => node.props?.['data-strategy-credential-input'] === 'true');
  assert.equal(input.props.value, '', 'password box is cleared after a successful save');
  const message = find(tree, (node) => node.props?.['data-strategy-credential-message'] === 'ok');
  assert.ok(message);

  clear = find(tree, (node) => node.props?.['data-strategy-credential-clear'] === 'true');
  assert.equal(clear.props.disabled, false);
  clear.props.onClick();
  tree = client.render();
  await settle();
  tree = client.render();
  assert.ok(credentials.calls.some((call) => call[0] === 'unset' && call[1] === REF));
  status = find(tree, (node) => node.props?.['data-credential-ref'] === REF);
  assert.equal(status.props['data-strategy-credential-configured'], 'false');
  clear = find(tree, (node) => node.props?.['data-strategy-credential-clear'] === 'true');
  assert.equal(clear.props.disabled, true);
  assert.equal(JSON.stringify(tree).includes('sk-only-in-the-password-box'), false);
});

test('settings client fails closed when the DSH credentials service is unavailable', async () => {
  const definition = loadDefinition();
  const client = mountClient(definition, undefined);
  let tree = client.render();
  await client.flush();
  tree = client.render();
  assert.ok(find(tree, (node) => node.props?.['data-strategy-credential-unavailable'] === 'true'));
  const input = find(tree, (node) => node.props?.['data-strategy-credential-input'] === 'true');
  assert.equal(input, undefined);
});
