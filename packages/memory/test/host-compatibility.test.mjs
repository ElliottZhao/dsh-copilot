import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { HarnessError } from '@deepseek-ai/dsh-error';
import { MemoryError } from '../dist/index.js';

const packageRoot = fileURLToPath(new URL('../', import.meta.url));
const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

test('host error identity is provided by DSH runtime resolution, with a standalone dev copy', () => {
  assert.equal(typeof manifest.peerDependencies?.['@deepseek-ai/dsh-error'], 'string', 'dsh-error must be a peer so the linked checkout shares the Host class');
  assert.equal(typeof manifest.devDependencies?.['@deepseek-ai/dsh-error'], 'string', 'standalone tests need the same declared version as a dev copy');
  assert.equal(manifest.dependencies?.['@deepseek-ai/dsh-error'], undefined, 'a production dependency would pin a second HarnessError identity');
  const standalone = new MemoryError('MEMORY_INVALID_INPUT', 'bad input');
  assert.ok(standalone instanceof HarnessError);
  assert.equal(standalone.code, 'MEMORY_INVALID_INPUT');
  assert.equal(standalone.name, 'MemoryError');
});

import { cleanupHome, makeFakeTools, makeTempHome, mountMemory, withEnv } from '../test-support/harness.mjs';

test('sparse filter and evidence arrays are rejected at the public tool and service boundaries', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const tools = makeFakeTools();
    const mounted = await mountMemory({ tools });
    const exec = { signal: new AbortController().signal, agent: { id: 'sparse-session', session: { id: 'sparse-session', header: { cwd: home } } } };
    const caller = { userId: 'owner', sessionId: 'sparse-session', cwd: home };
    const sparse = new Array(1);
    const search = tools.get('memory_search');
    const remember = tools.get('memory_remember');
    const isInvalidInput = (error) => error instanceof MemoryError && error.code === 'MEMORY_INVALID_INPUT';
    for (const field of ['statuses', 'sensitivities']) {
      await assert.rejects(() => search.execute({ query: 'probe', [field]: sparse }, exec), isInvalidInput, `tool ${field}`);
      await assert.rejects(() => mounted.service.search({ query: 'probe', scope: 'user', [field]: sparse }, caller), isInvalidInput, `service ${field}`);
    }
    await assert.rejects(() => mounted.service.listForReview({ scope: 'user', statuses: sparse }, caller), isInvalidInput, 'review statuses');
    for (const field of ['kinds', 'statuses', 'sensitivities', 'relations']) {
      await assert.rejects(() => mounted.service.search({ query: 'probe', scope: 'user', [field]: sparse }, caller), isInvalidInput, `service ${field}`);
    }
    await assert.rejects(() => remember.execute({ kind: 'fact', content: 'sparse evidence must not be stored', evidenceRefs: sparse }, exec), isInvalidInput, 'tool evidenceRefs');
    const serviceRemember = await mounted.service.rememberCandidate({ kind: 'fact', content: 'sparse evidence must not be stored', scope: 'user', evidenceRefs: sparse }, caller);
    assert.equal(serviceRemember.accepted, false);
    assert.equal(serviceRemember.code, 'MEMORY_INVALID_INPUT');
    assert.equal(mounted.service.getStatus().counts.total, 0);
    await mounted.dispose();
  } finally { restore(); cleanupHome(home); }
});

test('tool error boundary maps hostile thrown values to stable MemoryError codes without leaking their messages', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const tools = makeFakeTools();
    const mounted = await mountMemory({ tools });
    const exec = { signal: new AbortController().signal, agent: { id: 'boundary-session', session: { id: 'boundary-session', header: { cwd: home } } } };
    const cases = [
      { label: 'memory_search', tool: 'memory_search', args: { query: 'probe' }, method: 'search' },
      { label: 'memory_get', tool: 'memory_get', args: { id: 'mem_probe' }, method: 'get' },
      { label: 'memory_remember', tool: 'memory_remember', args: { kind: 'fact', content: 'boundary probe' }, method: 'rememberCandidate' },
    ];
    for (const entry of cases) {
      const original = mounted.service[entry.method];
      try {
        for (const thrown of [null, undefined, 0, 'secret-boundary-marker', { code: 'RAW_HOST_ERROR', message: 'secret-boundary-marker' }]) {
          mounted.service[entry.method] = async () => { throw thrown; };
          await assert.rejects(() => tools.get(entry.tool).execute(entry.args, exec), (error) => {
            assert.ok(error instanceof MemoryError, entry.tool + ' must throw MemoryError');
            assert.ok(error instanceof HarnessError, entry.tool + ' must keep the host-recognized base');
            assert.equal(error.code, 'MEMORY_INVALID_INPUT', entry.tool + ' fallback code');
            assert.equal(error.message.includes('secret-boundary-marker'), false, entry.tool + ' must not echo hostile text');
            assert.equal(error.message, 'memory operation failed');
            return true;
          });
        }
        mounted.service[entry.method] = async () => { throw new MemoryError('RAW_HOST_ERROR', 'secret-boundary-marker'); };
        await assert.rejects(() => tools.get(entry.tool).execute(entry.args, exec), (error) => error instanceof MemoryError && error.code === 'MEMORY_INVALID_INPUT' && !error.message.includes('secret-boundary-marker'));
        const hostile = new Error('secret-boundary-marker');
        Object.defineProperty(hostile, 'code', { get() { throw new Error('secret-boundary-marker'); } });
        mounted.service[entry.method] = async () => { throw hostile; };
        await assert.rejects(() => tools.get(entry.tool).execute(entry.args, exec), (error) => error instanceof MemoryError && error.code === 'MEMORY_INVALID_INPUT' && !error.message.includes('secret-boundary-marker'));
        mounted.service[entry.method] = async () => { throw new MemoryError('MEMORY_LEDGER_UNAVAILABLE', 'memory ledger is unavailable'); };
        await assert.rejects(() => tools.get(entry.tool).execute(entry.args, exec), (error) => error instanceof MemoryError && error.code === 'MEMORY_LEDGER_UNAVAILABLE' && error.message === 'memory ledger is unavailable');
        mounted.service[entry.method] = async () => { throw Object.assign(new Error('secret-boundary-marker'), { code: 'MEMORY_LEDGER_WRITE_FAILED' }); };
        await assert.rejects(() => tools.get(entry.tool).execute(entry.args, exec), (error) => error instanceof MemoryError && error.code === 'MEMORY_LEDGER_WRITE_FAILED' && error.message === 'memory operation failed');
      } finally {
        mounted.service[entry.method] = original;
      }
    }
    await mounted.dispose();
  } finally { restore(); cleanupHome(home); }
});
