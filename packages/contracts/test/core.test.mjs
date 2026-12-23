import test from 'node:test';
import assert from 'node:assert/strict';
import { DomainError, isDomainErrorCode, isRetryableByDefault } from '../dist/index.js';

test('DomainError is a plain host-independent Error with stable code and default retryability', () => {
  const busy = new DomainError('BUSY', 'storage is busy');
  assert.ok(busy instanceof Error);
  assert.equal(busy.name, 'DomainError');
  assert.equal(busy.code, 'BUSY');
  assert.equal(busy.retryable, true);
  const invalid = new DomainError('MEMORY_SCOPE_INVALID', 'scope is invalid');
  assert.equal(invalid.retryable, false);
  const override = new DomainError('MEDIA_DOWNLOAD_FAILED', 'download rejected', { retryable: false });
  assert.equal(override.retryable, false);
  const info = busy.toInfo();
  assert.deepEqual(info, { code: 'BUSY', message: 'storage is busy', retryable: true });
  assert.equal(Object.getPrototypeOf(info), Object.prototype);
});

test('DomainError codes are closed and default retryability is a lookup', () => {
  assert.equal(isDomainErrorCode('MEMORY_SCOPE_INVALID'), true);
  assert.equal(isDomainErrorCode('MEDIA_HASH_MISMATCH'), true);
  assert.equal(isDomainErrorCode('NOT_A_CODE'), false);
  assert.equal(isRetryableByDefault('MEDIA_BUSY'), true);
  assert.equal(isRetryableByDefault('MEDIA_CANCELLED'), false);
});
