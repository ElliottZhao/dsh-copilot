import test from 'node:test';
import assert from 'node:assert/strict';
import { MEMORY_CONTRACT_VERSION, MEMORY_KINDS, MEMORY_STATUSES, MEMORY_SENSITIVITIES } from '../dist/memory.js';

test('memory contract exposes its independent version and domain vocabulary', () => {
  assert.equal(MEMORY_CONTRACT_VERSION, 2);
  assert.deepEqual([...MEMORY_KINDS], ['fact', 'decision', 'preference', 'constraint']);
  assert.deepEqual([...MEMORY_STATUSES], ['candidate', 'active', 'disputed', 'superseded', 'retracted', 'archived', 'rejected']);
  assert.deepEqual([...MEMORY_SENSITIVITIES], ['normal', 'private', 'secret']);
});
