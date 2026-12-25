import test from 'node:test';
import assert from 'node:assert/strict';
import { StrategyCredentials, StrategyError } from '../dist/index.js';

test('host credential resolver uses DSH credentials authoritatively and falls back only without a service', async () => {
  const env = { HITHINK_FINANCE_API_KEY: 'env-key' };
  const ambient = new StrategyCredentials(() => undefined, env);
  assert.equal(await ambient.resolveKey(), 'env-key');
  assert.deepEqual(await ambient.describe(), { configured: true, writable: false, source: 'environment' });
  assert.equal(ambient.credentialRef, 'HITHINK_FINANCE_API_KEY');

  const mounted = new StrategyCredentials(() => ({
    async resolve() { return undefined; },
    async describe() { return { configured: false, writable: true }; },
  }), env);
  assert.equal(await mounted.resolveKey(), undefined, 'a mounted service is authoritative when it holds no value');
  assert.deepEqual(await mounted.describe(), { configured: false, writable: true });

  const saved = new StrategyCredentials(() => ({
    async resolve() { return { value: 'saved-key', source: 'file' }; },
    async describe() { return { configured: true, writable: true, source: 'file', masked: 'sk-***-key' }; },
  }), env);
  assert.equal(await saved.resolveKey(), 'saved-key');
  assert.deepEqual(await saved.describe(), { configured: true, writable: true, source: 'file', masked: 'sk-***-key' });

  const broken = new StrategyCredentials(() => ({
    async resolve() { throw new Error('backend down'); },
    async describe() { throw new Error('backend down'); },
  }), env);
  await assert.rejects(() => broken.resolveKey(), (error) => error instanceof StrategyError && error.code === 'STRATEGY_CREDENTIAL_UNAVAILABLE');
  await assert.rejects(() => broken.describe(), (error) => error instanceof StrategyError && error.code === 'STRATEGY_CREDENTIAL_UNAVAILABLE');
});
