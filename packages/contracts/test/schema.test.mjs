import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

const golden = JSON.parse(readFileSync(new URL('../golden/v1.json', import.meta.url), 'utf8'));
const srcDir = new URL('../src/', import.meta.url);
const files = readdirSync(srcDir).filter((name) => name.endsWith('.ts'));
const sources = new Map(files.map((file) => [file, stripComments(readFileSync(new URL(file, srcDir), 'utf8'))]));

// Explicit runtime-only exemptions for the zero-uncovered contract audit. None of these has a
// JSON wire shape, so none can (or should) have a golden DTO sample:
//  - service/module interfaces: method surfaces called in-process or via the host adapter;
//  - port interfaces: function-valued host seams implemented by the host, never serialized;
//  - worker runtime types: the supervisor's in-process handle/event/state objects (the worker
//    protocol frames have their own CBOR golden in crates/dsh-copilot-media-worker/tests);
//  - callback option bags: only `onProgress: (progress) => void` (the progress payload itself
//    IS the shared MediaAnalysisProgress DTO with golden + equivalence coverage);
//  - TypeScript-only utility/validation aliases with no Rust counterpart;
//  - manifest metadata interfaces (checked field-by-field against the Rust manifest in
//    manifest.test.mjs and rust_manifest_matches_language_neutral_golden).
const RUNTIME_ONLY_SERVICE_INTERFACES = new Set([
  'MemoryModule', 'MemoryAdministration', 'MemoryModelOrchestration', 'MemoryBackgroundQueue',
  'MemoryDecisionModule', 'MemoryCreditModule', 'MemoryEvaluationModule', 'MemoryVerificationModule',
  'MemoryPromotionModule', 'MemoryDerivedModule', 'MemoryPolicyModule', 'MemoryWorldModule',
  'MemoryDecisionModel', 'MediaModule', 'MediaAdministration', 'Reconnaissance', 'MemoryTransferStream',
]);
const RUNTIME_ONLY_PORT_INTERFACES = new Set([
  'Clock', 'Ids', 'StoreFactory', 'SessionEvents', 'MediaInputs', 'HostInfer', 'MemoryModels',
  'OutboundPolicy', 'PublicationGate', 'AttachmentSink', 'MediaAnalyzers', 'VerificationCommands',
]);
const RUNTIME_ONLY_WORKER_TYPES = new Set([
  'MediaWorker', 'MediaWorkerState', 'MediaWorkerBuildInfo', 'MediaWorkerReady', 'MediaWorkerJobEvent',
  'MediaWorkerRequestOptions', 'MediaWorkerCancelTarget', 'MediaWorkerCredit', 'MediaWorkerPullOptions',
  'MediaWorkerExitInfo', 'MediaWorkerSnapshot',
]);
const RUNTIME_ONLY_CALLBACK_OPTIONS = new Set(['MediaAnalysisAdminOptions']);
const RUNTIME_ONLY_TS_ALIASES = new Set([
  'JsonValue', 'RetryableDomainErrorCode', 'DecisionState', 'DecisionClosedValue', 'DecisionObservedValue',
]);
// TypeScript-only adapter shapes: the recall receipt context is stripped before the native
// MemoryRecallRequest call (both halves have their own goldens), and MemoryMediaRefSearchResult
// is a host-side convenience wrapper over MemoryPolicyResult {hits,total,truncated} fields.
const TS_ONLY_ADAPTER_INTERFACES = new Set(['MemoryRecallRequestWithReceipt', 'MemoryMediaRefSearchResult']);
const MANIFEST_METADATA_INTERFACES = new Set(['ContractManifest', 'ContractVersions']);
const RUNTIME_ONLY = new Set([
  ...RUNTIME_ONLY_SERVICE_INTERFACES, ...RUNTIME_ONLY_PORT_INTERFACES, ...RUNTIME_ONLY_WORKER_TYPES,
  ...RUNTIME_ONLY_CALLBACK_OPTIONS, ...RUNTIME_ONLY_TS_ALIASES, ...TS_ONLY_ADAPTER_INTERFACES,
  ...MANIFEST_METADATA_INTERFACES,
]);

function stripComments(source) {
  let out = '';
  let quote = null;
  for (let i = 0; i < source.length; i += 1) {
    const c = source[i];
    if (quote) {
      out += c;
      if (c === '\\') { out += source[++i] ?? ''; continue; }
      if (c === quote) quote = null;
      continue;
    }
    if (c === "'" || c === '"' || c === '`') { quote = c; out += c; continue; }
    if (c === '/' && source[i + 1] === '/') { while (i < source.length && source[i] !== '\n') i += 1; out += '\n'; continue; }
    if (c === '/' && source[i + 1] === '*') { i += 2; while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) i += 1; i += 1; continue; }
    out += c;
  }
  return out;
}

function skipString(text, i, quote) {
  i += 1;
  while (i < text.length) {
    if (text[i] === '\\') { i += 2; continue; }
    if (text[i] === quote) return i + 1;
    i += 1;
  }
  throw new Error('unterminated string literal');
}

function matchingBrace(text, open) {
  let depth = 0;
  let i = open;
  while (i < text.length) {
    const c = text[i];
    if (c === "'" || c === '"' || c === '`') { i = skipString(text, i, c); continue; }
    if (c === '{') depth += 1;
    else if (c === '}') { depth -= 1; if (depth === 0) return i; }
    i += 1;
  }
  throw new Error('unbalanced braces');
}

function splitTopLevel(text, separator = ',') {
  const parts = [];
  let depth = 0;
  let start = 0;
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === "'" || c === '"' || c === '`') { i = skipString(text, i, c); continue; }
    if ('<({['.includes(c)) depth += 1;
    else if ('>)}]'.includes(c)) depth -= 1;
    else if (c === separator && depth === 0) { parts.push(text.slice(start, i)); start = i + 1; }
    i += 1;
  }
  const tail = text.slice(start);
  if (tail.trim()) parts.push(tail);
  return parts;
}

function findDeclaration(name) {
  const pattern = new RegExp('export\\s+(interface|type)\\s+' + name + '\\b', 'g');
  for (const [file, source] of sources) {
    const match = pattern.exec(source);
    if (!match) continue;
    if (match[1] === 'interface') {
      const open = source.indexOf('{', match.index + match[0].length);
      if (open < 0) throw new Error('interface has no body: ' + name);
      const close = matchingBrace(source, open);
      return { file, kind: 'interface', header: source.slice(match.index + match[0].length, open), body: source.slice(open + 1, close) };
    }
    let i = match.index + match[0].length;
    while (i < source.length && source[i] !== '=') i += 1;
    i += 1;
    const start = i;
    let depth = 0;
    while (i < source.length) {
      const c = source[i];
      if (c === "'" || c === '"' || c === '`') { i = skipString(source, i, c); continue; }
      if ('<({['.includes(c)) depth += 1;
      else if ('>)}]'.includes(c)) depth -= 1;
      else if (c === ';' && depth === 0) break;
      i += 1;
    }
    return { file, kind: 'type', rhs: source.slice(start, i).trim() };
  }
  return undefined;
}

function readType(text, i) {
  let depth = 0;
  const start = i;
  while (i < text.length) {
    const c = text[i];
    if (c === "'" || c === '"' || c === '`') { i = skipString(text, i, c); continue; }
    if ('<({['.includes(c)) depth += 1;
    else if ('>)}]'.includes(c)) depth -= 1;
    else if ((c === ';' || c === ',') && depth === 0) break;
    i += 1;
  }
  return { type: text.slice(start, i).trim(), next: i };
}

function scanMembers(body) {
  const members = [];
  let i = 0;
  while (i < body.length) {
    while (i < body.length && /[\s,;]/.test(body[i])) i += 1;
    if (i >= body.length) break;
    const match = /^(?:readonly\s+)?([A-Za-z_$][A-Za-z0-9_$]*)\s*(\??)\s*:/.exec(body.slice(i));
    if (!match) throw new Error('cannot parse interface member near ' + JSON.stringify(body.slice(i, i + 80)));
    i += match[0].length;
    const read = readType(body, i);
    members.push({ name: match[1], optional: match[2] === '?', type: read.type });
    i = read.next + 1;
  }
  return members;
}

function literalString(type) {
  const match = /^(['"])(.*)\1$/.exec(type.trim());
  return match ? match[2] : undefined;
}

function interfaceMembers(name, seen = new Set()) {
  if (seen.has(name)) throw new Error('cyclic interface inheritance: ' + name);
  const declaration = findDeclaration(name);
  if (!declaration || declaration.kind !== 'interface') throw new Error('missing exported interface ' + name);
  seen.add(name);
  const own = scanMembers(declaration.body);
  const baseText = declaration.header.replace(/^\s*extends\s+/, '').trim();
  const inherited = [];
  if (baseText) {
    for (const rawBase of splitTopLevel(baseText.replace(/^extends\s+/, ''), ',')) {
      const base = rawBase.trim();
      const omit = /^Omit<([\s\S]+)>$/.exec(base);
      if (omit) {
        const args = splitTopLevel(omit[1], ',');
        if (args.length !== 2) throw new Error('unsupported Omit base ' + base);
        const omitted = [...args[1].matchAll(/(['"])(.*?)\1/g)].map((m) => m[2]);
        inherited.push(...interfaceMembers(args[0].trim(), seen).filter((field) => !omitted.includes(field.name)));
      } else if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(base)) {
        inherited.push(...interfaceMembers(base, seen));
      } else {
        throw new Error('unsupported extends clause ' + base);
      }
    }
  }
  const byName = new Map();
  for (const member of [...inherited, ...own]) byName.set(member.name, member);
  return [...byName.values()];
}

function requestVariants() {
  const requests = new Map();
  for (const file of files) {
    const source = sources.get(file);
    for (const match of source.matchAll(/^export\s+(?:interface|type)\s+([A-Za-z0-9_]+)/gm)) {
      const declaration = findDeclaration(match[1]);
      if (!declaration || declaration.kind !== 'type') continue;
      const alternatives = splitTopLevel(declaration.rhs.trim(), '|').map((part) => part.trim());
      const objectAlternatives = alternatives.filter((part) => part.startsWith('{') && part.endsWith('}'));
      if (objectAlternatives.length === 0) continue;
      const variants = [];
      for (const part of objectAlternatives) {
        if (!/(?:^|[;{])\s*(?:readonly\s+)?action\s*:\s*['"]/.test(part)) continue;
        const members = scanMembers(part.slice(1, -1));
        const actionMember = members.find((member) => member.name === 'action');
        if (!actionMember) continue;
        // A variant may group several literal actions ('confirm' | 'reject' | ...); each action
        // is its own wire request and needs its own golden sample.
        const actions = splitTopLevel(actionMember.type, '|').map((value) => literalString(value.trim())).filter((value) => value !== undefined);
        for (const action of actions) variants.push({ action, members });
      }
      if (variants.length > 0) requests.set(match[1], variants);
    }
  }
  return requests;
}

const requests = requestVariants();
const interfaceCache = new Map();
function interfaceFieldNames(name) {
  if (!interfaceCache.has(name)) interfaceCache.set(name, interfaceMembers(name).map((member) => member.name).sort());
  return interfaceCache.get(name);
}
function expectedFields(name) {
  const runtimeOnly = golden.runtimeOnlyFields?.[name] ?? [];
  return interfaceFieldNames(name).filter((field) => !runtimeOnly.includes(field));
}

function goldenEntriesFor(base) {
  return Object.entries(golden.samples).filter(([name]) => name.startsWith(base + '.'));
}

test('every golden DTO sample has exactly the TypeScript interface fields (except documented runtime-only live fields)', () => {
  for (const [name, sample] of Object.entries(golden.samples)) {
    const dotted = name.indexOf('.');
    if (dotted > 0) {
      const base = name.slice(0, dotted);
      const suffix = name.slice(dotted + 1);
      const request = requests.get(base);
      if (request) {
        assert.ok(sample !== null && typeof sample === 'object' && !Array.isArray(sample), name + ' sample must be an object');
        const variant = request.find((entry) => entry.action === suffix);
        assert.ok(variant, 'golden request variant action is not in the TypeScript union: ' + name);
        const expected = variant.members.map((member) => member.name).sort();
        assert.deepEqual(Object.keys(sample).sort(), expected, 'DTO fields drifted for ' + name);
      } else if (findDeclaration(base)?.kind === 'interface') {
        assert.ok(sample !== null && typeof sample === 'object' && !Array.isArray(sample), name + ' sample must be an object');
        assert.deepEqual(Object.keys(sample).sort(), expectedFields(base), 'DTO fields drifted for ' + name);
      } else if (findDeclaration(base)?.kind === 'type') {
        assert.notEqual(sample, undefined, name + ' alias sample has no JSON shape');
      } else {
        assert.fail('missing exported TypeScript declaration ' + base + ' for ' + name);
      }
      continue;
    }
    const declaration = findDeclaration(name);
    assert.ok(declaration, 'missing exported interface ' + name);
    if (declaration.kind === 'interface') {
      assert.ok(sample !== null && typeof sample === 'object' && !Array.isArray(sample), name + ' sample must be an object');
      assert.deepEqual(Object.keys(sample).sort(), expectedFields(name), 'DTO fields drifted for ' + name);
    } else {
      const values = literalStringUnion(declaration.rhs);
      if (values) assert.ok(values.includes(sample), 'golden sample is not a declared value for ' + name);
    }
  }
});

function literalStringUnion(rhs) {
  const parts = splitTopLevel(rhs, '|').map((part) => part.trim());
  if (parts.length === 0 || !parts.every((part) => literalString(part) !== undefined)) return undefined;
  return parts.map(literalString);
}

function exportedConstStrings(name, seen = new Set()) {
  if (seen.has(name)) throw new Error('cyclic const ' + name);
  seen.add(name);
  for (const source of sources.values()) {
    const marker = 'export const ' + name;
    const start = source.indexOf(marker);
    if (start < 0) continue;
    const open = source.indexOf('[', start);
    let depth = 0;
    let i = open;
    for (; i < source.length; i += 1) {
      const c = source[i];
      if (c === "'" || c === '"' || c === '`') { i = skipString(source, i, c) - 1; continue; }
      if (c === '[') depth += 1;
      else if (c === ']') { depth -= 1; if (depth === 0) break; }
    }
    const out = [];
    for (const item of splitTopLevel(source.slice(open + 1, i), ',')) {
      const value = item.trim();
      if (!value) continue;
      if (value.startsWith('...')) { out.push(...exportedConstStrings(value.slice(3).trim(), seen)); continue; }
      const literal = /^(['"])(.*)\1$/.exec(value);
      if (!literal) throw new Error('cannot resolve const entry ' + value + ' in ' + name);
      out.push(literal[2]);
    }
    return out;
  }
  throw new Error('missing exported const array ' + name);
}

function tsEnumValues(name, seen = new Set()) {
  if (seen.has(name)) throw new Error('cyclic enum alias ' + name);
  seen.add(name);
  const declaration = findDeclaration(name);
  if (!declaration || declaration.kind !== 'type') throw new Error('missing exported enum type ' + name);
  const rhs = declaration.rhs.trim();
  const viaConst = /^\(typeof\s+([A-Za-z_$][A-Za-z0-9_$]*)\)\[number\]$/.exec(rhs);
  if (viaConst) return exportedConstStrings(viaConst[1]);
  const direct = literalStringUnion(rhs);
  if (direct) return direct;
  const values = [];
  for (const part of splitTopLevel(rhs, '|').map((entry) => entry.trim())) {
    const literal = literalString(part);
    if (literal !== undefined) values.push(literal);
    else if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(part)) values.push(...tsEnumValues(part, new Set(seen)));
    else throw new Error('cannot resolve TypeScript enum alias ' + name + ': ' + rhs);
  }
  return values;
}

test('golden enumValues covers every variant of each sampled TypeScript enum alias', () => {
  for (const [name, values] of Object.entries(golden.enumValues ?? {})) {
    assert.ok(Array.isArray(values) && values.length > 0, 'enumValues must be a non-empty array for ' + name);
    assert.equal(new Set(values).size, values.length, 'enumValues must not repeat a variant for ' + name);
    assert.deepEqual([...values].sort(), [...tsEnumValues(name)].sort(), 'enum variants drifted between golden and TypeScript for ' + name);
  }
});

test('every exported contract declaration is covered by golden or an explicit runtime-only exemption', () => {
  const uncovered = [];
  for (const file of files) {
    const source = sources.get(file);
    for (const match of source.matchAll(/^export\s+(interface|type)\s+([A-Za-z0-9_]+)/gm)) {
      const kind = match[1];
      const name = match[2];
      if (RUNTIME_ONLY.has(name)) continue;
      if (kind === 'interface') {
        if (!(name in golden.samples)) uncovered.push(file + ' interface ' + name);
      } else if (name in golden.samples || name in (golden.enumValues ?? {}) || goldenEntriesFor(name).length > 0) {
        continue;
      } else {
        uncovered.push(file + ' type ' + name);
      }
    }
  }
  assert.deepEqual(uncovered, [], 'contract declarations without golden coverage');
  for (const name of RUNTIME_ONLY) assert.ok(findDeclaration(name), 'stale runtime-only exemption: ' + name);
});

test('every exported string enum alias has a golden enumValues entry', () => {
  const missing = [];
  for (const file of files) {
    const source = sources.get(file);
    for (const match of source.matchAll(/^export\s+type\s+([A-Za-z0-9_]+)/gm)) {
      const name = match[1];
      if (RUNTIME_ONLY.has(name)) continue;
      if (name in (golden.enumValues ?? {})) continue;
      let values;
      try { values = tsEnumValues(name); } catch { values = undefined; }
      if (values && values.length > 0) missing.push(file + ' ' + name);
    }
  }
  assert.deepEqual(missing, [], 'string enum aliases without golden enumValues');
});

test('every action of every exported host request union has its own golden sample', () => {
  const bases = [...requests.keys()].sort();
  assert.ok(bases.includes('MemoryDecisionRequest') && bases.includes('MemoryCreditRequest')
    && bases.includes('MemoryEvaluationRequest') && bases.includes('MemoryVerificationRequest')
    && bases.includes('MemoryPromotionRequest') && bases.includes('MemoryWorldRequest')
    && bases.includes('MemoryDerivedRequest') && bases.includes('MemoryBackgroundRequest')
    && bases.includes('MemoryOutboxRequest') && bases.includes('MemoryGovernRequest')
    && bases.includes('MemoryTransferRequest') && bases.includes('MemoryIngestRequest')
    && bases.includes('MemoryRememberRequest'), 'expected host request unions are discovered');
  for (const base of bases) {
    const variants = requests.get(base);
    const actions = [...new Set(variants.map((variant) => variant.action))].sort();
    const sampled = goldenEntriesFor(base).map(([name, sample]) => {
      assert.equal(name.slice(base.length + 1), sample.action, 'sample suffix must equal its action tag: ' + name);
      return sample.action;
    }).sort();
    assert.deepEqual(sampled, actions, 'request action coverage drifted for ' + base);
  }
});

test('round-3 richer variant samples carry the requested wire semantics', () => {
  const reflect = golden.samples.MemoryReflectResult;
  assert.equal(reflect.mode, 'background');
  assert.equal(reflect.trigger, 'background');
  assert.equal(golden.samples['MemoryMaintainResult.background-retention'].action, 'background-retention');
  assert.ok(golden.samples['MemoryMaintainResult.background-retention'].background);
  assert.equal(golden.samples['MemoryMaintainResult.background-retention'].background.tombstonesRecorded, 2);
  assert.equal(golden.samples['MemoryMaintainResult.background-tombstones'].action, 'background-tombstones');
  assert.equal(golden.samples['MemoryMaintainResult.background-tombstones'].tombstones.total, 1);
  assert.equal(golden.samples.MemoryBackgroundJobTombstone.purgeReason, 'terminal-ttl-expired');
  assert.equal(golden.samples['MemoryPolicyRequest.media-ref-record'].action, 'media-ref-record');
  assert.equal(golden.samples['MediaAnalysisAdminRequest.speech'].target, 'speech');
  assert.equal(golden.samples['MediaAnalysisAdminRequest.speech'].action, 'rerun');
  assert.deepEqual(Object.keys(golden.samples['MediaAnalysisAdminRequest.speech'].input).sort(), ['confirm', 'language', 'progress']);
  assert.equal(golden.samples.MediaAnalysisProgress.stage, 'transcribing');
});
