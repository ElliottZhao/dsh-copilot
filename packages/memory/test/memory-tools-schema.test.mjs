import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryTools } from '../dist/index.js';

/**
 * DSH validates every registered tool's output.schema with a strict JSON Schema subset
 * (type/oneOf/properties/required/additionalProperties/items/enum/const + annotations,
 * single string types only). A schema outside that subset makes tools.register() throw;
 * the memory plugin's registration loop then disposes the already-registered tools and the
 * whole memory tool surface disappears from a real DSH session (round 4 W5 finding).
 */
const SUPPORTED_KEYS = new Set(['type', 'oneOf', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const', 'description', 'title', 'default', 'examples']);
const ONE_OF_SIBLINGS = ['properties', 'required', 'additionalProperties', 'items', 'enum', 'const'];
const TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']);
const SCALAR_TYPES = new Set(['string', 'number', 'integer', 'boolean', 'null']);

function violations(schema, path) {
  const out = [];
  walk(schema, path, out);
  return out;
}
function walk(node, path, out) {
  if (node === null || typeof node !== 'object' || Array.isArray(node)) { out.push(path + ' must be a schema object'); return; }
  for (const key of Object.keys(node)) if (!SUPPORTED_KEYS.has(key)) out.push(path + '.' + key + ' is not a supported keyword');
  if (Object.hasOwn(node, 'type') && Object.hasOwn(node, 'oneOf')) { out.push(path + ' cannot declare both type and oneOf'); return; }
  if (!Object.hasOwn(node, 'type') && !Object.hasOwn(node, 'oneOf')) {
    for (const key of ONE_OF_SIBLINGS) if (Object.hasOwn(node, key)) out.push(path + '.' + key + ' requires type or oneOf');
    return;
  }
  if (Object.hasOwn(node, 'oneOf')) {
    for (const key of ONE_OF_SIBLINGS) if (Object.hasOwn(node, key)) out.push(path + '.' + key + ' is not supported beside oneOf');
    if (!Array.isArray(node.oneOf) || node.oneOf.length < 2) out.push(path + '.oneOf must have at least two schemas');
    else node.oneOf.forEach((child, index) => walk(child, path + '.oneOf[' + index + ']', out));
    return;
  }
  if (Array.isArray(node.type)) { out.push(path + '.type must be a single type string (type arrays are not supported)'); return; }
  if (typeof node.type !== 'string' || !TYPES.has(node.type)) { out.push(path + '.type must be one of object/array/string/number/integer/boolean/null'); return; }
  const type = node.type;
  if (Object.hasOwn(node, 'properties') || Object.hasOwn(node, 'required') || Object.hasOwn(node, 'additionalProperties')) {
    if (type !== 'object') out.push(path + ' object keywords require type object');
  }
  if (Object.hasOwn(node, 'items') && type !== 'array') out.push(path + '.items requires type array');
  if ((Object.hasOwn(node, 'enum') || Object.hasOwn(node, 'const')) && !SCALAR_TYPES.has(type)) out.push(path + ' enum/const requires a scalar type');
  if (type === 'object') {
    if (Object.hasOwn(node, 'properties')) {
      if (node.properties === null || typeof node.properties !== 'object' || Array.isArray(node.properties)) out.push(path + '.properties must be an object of schemas');
      else for (const [key, child] of Object.entries(node.properties)) walk(child, path + '.properties.' + key, out);
    }
    if (Object.hasOwn(node, 'required')) {
      if (!Array.isArray(node.required) || node.required.some((entry) => typeof entry !== 'string')) out.push(path + '.required must be an array of strings');
      else if (node.properties !== undefined) for (const key of node.required) if (!Object.hasOwn(node.properties, key)) out.push(path + '.required names undeclared property ' + key);
    }
    if (Object.hasOwn(node, 'additionalProperties') && typeof node.additionalProperties !== 'boolean') out.push(path + '.additionalProperties must be boolean');
  }
  if (type === 'array' && Object.hasOwn(node, 'items')) walk(node.items, path + '.items', out);
}

test('every memory tool output schema stays inside the strict DSH tool schema subset', () => {
  const tools = createMemoryTools({}, {});
  assert.equal(tools.length, 12);
  assert.deepEqual(tools.map((tool) => tool.name), [
    'memory_search', 'memory_get', 'memory_reflect', 'memory_remember', 'memory_list_observations',
    'memory_get_observation', 'memory_page', 'memory_list_entities', 'memory_correct', 'memory_retract',
    'memory_forget_request', 'memory_forget',
  ]);
  for (const tool of tools) {
    const found = violations(tool.output.schema, 'schema');
    assert.deepEqual(found, [], tool.name + ' output schema must be registerable in a real DSH session: ' + found.join('; '));
  }
});

test('nullable entity merge fields use oneOf instead of unsupported type arrays', () => {
  const listEntities = createMemoryTools({}, {}).find((tool) => tool.name === 'memory_list_entities');
  const entity = listEntities.output.schema.properties.entities.items.properties;
  for (const field of ['mergedIntoEntityId', 'mergedAt']) {
    assert.equal(Object.hasOwn(entity[field], 'type'), false, field + ' must not declare a type array');
    assert.deepEqual(entity[field].oneOf, [{ type: 'string' }, { type: 'null' }], field + ' accepts string or null');
  }
});
