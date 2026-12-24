import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryTools } from '../dist/index.js';

test('memory_search output schema declares the recall receipt and world prediction fields it returns', () => {
  const search = createMemoryTools({}, {}).find((tool) => tool.name === 'memory_search');
  const schema = search.output.schema;
  assert.equal(schema.additionalProperties, false);
  assert.equal(Object.hasOwn(schema.properties, 'recallEventId'), true, 'recallEventId is returned when the host requests a receipt');
  assert.equal(schema.properties.recallEventId.type, 'string');
  assert.equal(Object.hasOwn(schema.properties, 'worldPredictions'), true, 'worldPredictions are returned for calibrated world memory');
  assert.equal(schema.properties.worldPredictions.type, 'array');
});
