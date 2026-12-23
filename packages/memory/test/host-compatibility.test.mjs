import './admit-provisioned-patch.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { HarnessError } from '@deepseek-ai/dsh-error';
import { MemoryError } from '../dist/index.js';

const packageRoot = fileURLToPath(new URL('../', import.meta.url));
const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

test('host error identity is provided by DSH runtime resolution, with a standalone dev copy', () => {
  assert.equal(typeof manifest.peerDependencies?.['@deepseek-ai/dsh-error'], 'string', 'dsh-error must be a peer so the linked checkout shares the Host class');
  assert.equal(typeof manifest.devDependencies?.['@deepseek-ai/dsh-error'], 'string', 'standalone tests need the same declared version as a dev copy');
  assert.equal(manifest.dependencies?.['@deepseek-ai/dsh-error'], undefined, 'a production dependency would pin a second HarnessError identity');
  const standalone = new MemoryError('MEMORY_INVALID_INPUT', 'bad input');
  assert.ok(standalone instanceof HarnessError);
  assert.equal(standalone.code, 'MEMORY_INVALID_INPUT');
  assert.equal(standalone.name, 'MemoryError');
});

import { cleanupHome, makeFakeTools, makeTempHome, mountMemory, withEnv } from '../test-support/harness.mjs';

test('sparse filter and evidence arrays are rejected at the public tool and service boundaries', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const tools = makeFakeTools();
    const mounted = await mountMemory({ tools });
    const exec = { signal: new AbortController().signal, agent: { id: 'sparse-session', session: { id: 'sparse-session', header: { cwd: home } } } };
    const caller = { userId: 'owner', sessionId: 'sparse-session', cwd: home };
    const sparse = new Array(1);
    const search = tools.get('memory_search');
    const remember = tools.get('memory_remember');
    const isInvalidInput = (error) => error instanceof MemoryError && error.code === 'MEMORY_INVALID_INPUT';
    for (const field of ['statuses', 'sensitivities']) {
      await assert.rejects(() => search.execute({ query: 'probe', [field]: sparse }, exec), isInvalidInput, `tool ${field}`);
      await assert.rejects(() => mounted.service.search({ query: 'probe', scope: 'user', [field]: sparse }, caller), isInvalidInput, `service ${field}`);
    }
    await assert.rejects(() => mounted.service.listForReview({ scope: 'user', statuses: sparse }, caller), isInvalidInput, 'review statuses');
    for (const field of ['kinds', 'statuses', 'sensitivities', 'relations']) {
      await assert.rejects(() => mounted.service.search({ query: 'probe', scope: 'user', [field]: sparse }, caller), isInvalidInput, `service ${field}`);
    }
    await assert.rejects(() => remember.execute({ kind: 'fact', content: 'sparse evidence must not be stored', evidenceRefs: sparse }, exec), isInvalidInput, 'tool evidenceRefs');
    const serviceRemember = await mounted.service.rememberCandidate({ kind: 'fact', content: 'sparse evidence must not be stored', scope: 'user', evidenceRefs: sparse }, caller);
    assert.equal(serviceRemember.accepted, false);
    assert.equal(serviceRemember.code, 'MEMORY_INVALID_INPUT');
    assert.equal(mounted.service.getStatus().counts.total, 0);
    await mounted.dispose();
  } finally { restore(); cleanupHome(home); }
});

test('tool error boundary maps hostile thrown values to stable MemoryError codes without leaking their messages', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const tools = makeFakeTools();
    const mounted = await mountMemory({ tools });
    const exec = { signal: new AbortController().signal, agent: { id: 'boundary-session', session: { id: 'boundary-session', header: { cwd: home } } } };
    const cases = [
      { label: 'memory_search', tool: 'memory_search', args: { query: 'probe' }, method: 'search' },
      { label: 'memory_get', tool: 'memory_get', args: { id: 'mem_probe' }, method: 'get' },
      { label: 'memory_remember', tool: 'memory_remember', args: { kind: 'fact', content: 'boundary probe' }, method: 'rememberCandidate' },
    ];
    for (const entry of cases) {
      const original = mounted.service[entry.method];
      try {
        for (const thrown of [null, undefined, 0, 'secret-boundary-marker', { code: 'RAW_HOST_ERROR', message: 'secret-boundary-marker' }]) {
          mounted.service[entry.method] = async () => { throw thrown; };
          await assert.rejects(() => tools.get(entry.tool).execute(entry.args, exec), (error) => {
            assert.ok(error instanceof MemoryError, entry.tool + ' must throw MemoryError');
            assert.ok(error instanceof HarnessError, entry.tool + ' must keep the host-recognized base');
            assert.equal(error.code, 'MEMORY_INVALID_INPUT', entry.tool + ' fallback code');
            assert.equal(error.message.includes('secret-boundary-marker'), false, entry.tool + ' must not echo hostile text');
            assert.equal(error.message, 'memory operation failed');
            return true;
          });
        }
        mounted.service[entry.method] = async () => { throw new MemoryError('RAW_HOST_ERROR', 'secret-boundary-marker'); };
        await assert.rejects(() => tools.get(entry.tool).execute(entry.args, exec), (error) => error instanceof MemoryError && error.code === 'MEMORY_INVALID_INPUT' && !error.message.includes('secret-boundary-marker'));
        const hostile = new Error('secret-boundary-marker');
        Object.defineProperty(hostile, 'code', { get() { throw new Error('secret-boundary-marker'); } });
        mounted.service[entry.method] = async () => { throw hostile; };
        await assert.rejects(() => tools.get(entry.tool).execute(entry.args, exec), (error) => error instanceof MemoryError && error.code === 'MEMORY_INVALID_INPUT' && !error.message.includes('secret-boundary-marker'));
        mounted.service[entry.method] = async () => { throw new MemoryError('MEMORY_LEDGER_UNAVAILABLE', 'memory ledger is unavailable'); };
        await assert.rejects(() => tools.get(entry.tool).execute(entry.args, exec), (error) => error instanceof MemoryError && error.code === 'MEMORY_LEDGER_UNAVAILABLE' && error.message === 'memory ledger is unavailable');
        mounted.service[entry.method] = async () => { throw Object.assign(new Error('secret-boundary-marker'), { code: 'MEMORY_LEDGER_WRITE_FAILED' }); };
        await assert.rejects(() => tools.get(entry.tool).execute(entry.args, exec), (error) => error instanceof MemoryError && error.code === 'MEMORY_LEDGER_WRITE_FAILED' && error.message === 'memory operation failed');
      } finally {
        mounted.service[entry.method] = original;
      }
    }
    await mounted.dispose();
  } finally { restore(); cleanupHome(home); }
});

test('sparse task-experience arrays and derivation premiseIds are rejected by import validation without partial writes', async () => {
  const sourceHome = makeTempHome();
  const targetHome = makeTempHome();
  const caller = { userId: 'owner', sessionId: 'portable-sparse' };
  const now = new Date().toISOString();
  const restoreSource = withEnv(sourceHome);
  let exported;
  try {
    const source = await mountMemory({ tools: makeFakeTools() });
    const remembered = await source.service.rememberCandidate({ kind: 'fact', content: 'portable sparse import record', scope: 'user' }, caller);
    assert.equal(remembered.accepted, true);
    const experience = await source.service.recordTaskExperience({
      lineage: { taskId: 'portable:turn:1', rootSessionId: 'portable', rootTurn: 1, parentSessionId: 'portable', childSessionId: 'child-portable', runId: 'run-portable', provider: 'spawn', depth: 1, ancestorRunIds: [], activationIndex: 1 },
      taskId: 'portable:turn:1', childSessionId: 'child-portable', runId: 'run-portable', provider: 'spawn', stopReason: 'completed', outcome: 'success',
      resultSummary: 'Portable task experience for sparse validation.', validatedFindings: ['finding one'], failureModes: ['failure one'], lessons: ['lesson one'], evidenceRefs: [],
      startedAt: now, endedAt: now,
    });
    assert.ok(experience.record);
    const draft = await source.service.draftMemorySkillFromTaskExperience({ taskExperienceId: experience.record.id, name: 'portable-sparse-skill', scope: 'user' });
    assert.ok(draft.id);
    exported = await source.service.exportMemories();
    assert.equal(exported.commitments.length, 1);
    assert.equal(exported.taskExperiences.length, 1);
    assert.equal(exported.memorySkills.length, 1);
    await source.dispose();
  } finally { restoreSource(); }
  const restoreTarget = withEnv(targetHome);
  try {
    const target = await mountMemory({ tools: makeFakeTools() });
    const cases = [];
    const withDerivation = structuredClone(exported);
    withDerivation.commitments[0].derivation = { origin: 'portable-test', generatorVersion: 'v1', premiseIds: new Array(1), inference: false };
    cases.push({ payload: withDerivation, path: '$.commitments[0].derivation.premiseIds', code: 'bad-derivation' });
    for (const field of ['validatedFindings', 'failureModes', 'lessons']) {
      const payload = structuredClone(exported);
      payload.taskExperiences[0][field] = new Array(1);
      cases.push({ payload, path: '$.taskExperiences[0].' + field, code: 'bad-array' });
    }
    for (const field of ['commitments', 'evidence', 'taskExperiences', 'memorySkills']) {
      const payload = structuredClone(exported);
      payload[field] = new Array(1);
      cases.push({ payload, path: '$.' + field + '[0]', code: 'not-an-object' });
    }
    const sparseLinks = structuredClone(exported);
    sparseLinks.commitments[0].evidenceLinks = new Array(1);
    cases.push({ payload: sparseLinks, path: '$.commitments[0].evidenceLinks[0]', code: 'bad-evidence-link' });
    const sparseAudit = structuredClone(exported);
    sparseAudit.memorySkills[0].audit = new Array(1);
    cases.push({ payload: sparseAudit, path: '$.memorySkills[0].audit', code: 'bad-array' });
    for (const entry of cases) {
      const result = await target.service.importMemories(entry.payload);
      assert.equal(result.ok, false, entry.path + ' must be rejected');
      assert.equal(result.code, 'MEMORY_IMPORT_INVALID');
      assert.ok(result.errors.some((error) => error.code === entry.code && error.path === entry.path), entry.path + ': ' + JSON.stringify(result.errors));
      assert.equal((await target.service.listMemories(100)).length, 0, entry.path + ' must not partially import commitments');
      assert.equal((await target.service.listTaskExperiencesForReview(100)).length, 0, entry.path + ' must not partially import task experiences');
    }
    const valid = await target.service.importMemories(structuredClone(exported));
    assert.equal(valid.ok, true, JSON.stringify(valid.errors));
    assert.equal((await target.service.listMemories(100)).length, 1);
    assert.equal((await target.service.listTaskExperiencesForReview(100)).length, 1);
    await target.dispose();
  } finally { restoreTarget(); cleanupHome(sourceHome); cleanupHome(targetHome); }
});