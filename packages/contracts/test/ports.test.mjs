import test from 'node:test';
import assert from 'node:assert/strict';
import { HOST_INFER_OPERATIONS, OUTBOUND_PURPOSES, STORE_KINDS, ID_PREFIXES } from '../dist/ports.js';

test('port vocabularies are explicit and host-agnostic', () => {
  assert.deepEqual([...HOST_INFER_OPERATIONS], ['complete', 'embed', 'rerank', 'classify']);
  assert.deepEqual([...OUTBOUND_PURPOSES], ['display_inline', 'display_attachment', 'publish', 'persist']);
  assert.deepEqual([...STORE_KINDS], ['memory-ledger', 'media-library']);
  assert.ok(ID_PREFIXES.includes('request') && ID_PREFIXES.includes('artifact'));
});
