import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

const golden = JSON.parse(readFileSync(new URL('../golden/v1.json', import.meta.url), 'utf8'));
const srcDir = new URL('../src/', import.meta.url);
const files = readdirSync(srcDir).filter((name) => name.endsWith('.ts'));

function propertyNames(source, name) {
  const marker = 'export interface ' + name;
  let start = source.indexOf(marker);
  while (start >= 0) {
    const afterName = start + marker.length;
    if (afterName >= source.length || !/[A-Za-z0-9_$]/.test(source[afterName])) break;
    start = source.indexOf(marker, start + marker.length);
  }
  if (start < 0) return undefined;
  const afterName = start + marker.length;
  const open = source.indexOf('{', afterName);
  if (open < 0) return undefined;
  let depth = 0;
  let close = -1;
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    else if (source[index] === '}') {
      depth -= 1;
      if (depth === 0) { close = index; break; }
    }
  }
  if (close < 0) return undefined;
  const body = source.slice(open + 1, close);
  return [...body.matchAll(/^  (?:readonly )?([A-Za-z_][A-Za-z0-9_]*)\??:/gm)].map((match) => match[1]);
}

test('every golden DTO sample has exactly the TypeScript interface fields (except documented runtime-only live fields)', () => {
  const sources = files.map((file) => readFileSync(new URL(file, srcDir), 'utf8'));
  for (const [name, sample] of Object.entries(golden.samples)) {
    assert.ok(sample !== null && typeof sample === 'object' && !Array.isArray(sample), name + ' sample must be an object');
    let fields;
    for (const source of sources) {
      fields = propertyNames(source, name);
      if (fields !== undefined) break;
    }
    assert.ok(fields !== undefined, 'missing exported interface ' + name);
    const runtimeOnly = golden.runtimeOnlyFields?.[name] ?? [];
    const expected = fields.filter((field) => !runtimeOnly.includes(field)).sort();
    assert.deepEqual(Object.keys(sample).sort(), expected, 'DTO fields drifted for ' + name);
  }
});
