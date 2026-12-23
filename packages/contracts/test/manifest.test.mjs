import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { contractManifest, DEFAULT_RETRYABLE_ERROR_CODES } from '../dist/manifest.js';
import { DOMAIN_ERROR_CODES } from '../dist/index.js';

const golden = JSON.parse(readFileSync(new URL('../golden/v1.json', import.meta.url), 'utf8'));

test('TypeScript manifest (versions, methods, error codes) matches the language-neutral golden contract', () => {
  assert.deepEqual(contractManifest(), {
    schemaVersion: golden.schemaVersion,
    versions: golden.versions,
    methods: golden.methods,
    errorCodes: golden.errorCodes,
  });
});

test('TypeScript default retryability agrees with every golden error code', () => {
  const expectedAll = [...golden.errorCodes.core, ...golden.errorCodes.memory, ...golden.errorCodes.media].sort();
  assert.deepEqual([...DOMAIN_ERROR_CODES].sort(), expectedAll);
  assert.equal(new Set(DOMAIN_ERROR_CODES).size, DOMAIN_ERROR_CODES.length, 'error codes must be unique');
  const expected = new Set(golden.errorCodes.retryableByDefault);
  for (const code of DOMAIN_ERROR_CODES) {
    const retryable = DEFAULT_RETRYABLE_ERROR_CODES.has(code);
    assert.equal(retryable, expected.has(code), 'retryability drifted for ' + code);
  }
});
