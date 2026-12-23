import test from 'node:test';
import assert from 'node:assert/strict';
import { MEDIA_CONTRACT_VERSION, MEDIA_INSPECT_MODALITIES, MEDIA_SEARCH_MODES } from '../dist/media.js';

test('media contract exposes its independent version and bounded media vocabulary', () => {
  assert.equal(MEDIA_CONTRACT_VERSION, 1);
  assert.deepEqual([...MEDIA_SEARCH_MODES], ['lexical', 'hybrid', 'semantic']);
  assert.deepEqual([...MEDIA_INSPECT_MODALITIES], ['frames', 'audio']);
});
