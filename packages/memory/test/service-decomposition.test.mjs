import './admit-provisioned-patch.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { MemoryService, isMemoryRecordVisibleTo } from '../dist/service.js';
import { scopeKeyOf, scopeKeyOfRow, isScopeKey, scopeLabel } from '../dist/scope.js';
import { getMemoryServiceLedger } from '../dist/internal-bridge.js';
import {
  cleanupHome, makeFakeCredentials, makeFakeSkills, makeFakeTools, makeTempHome, mountMemory, withEnv,
} from '../test-support/harness.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const src = (name) => readFileSync(join(here, '..', 'src', name), 'utf8');

test('structural: MemoryService is a thin facade over cohesive internal collaborators', () => {
  const serviceSource = src('service.ts');
  const lines = serviceSource.split(/\r?\n/).length;
  assert.ok(lines < 2000, `service.ts has ${lines} lines; extract cohesive collaborators instead of growing the facade`);
  for (const moduleName of [
    'scope.ts',
    'scope-authorization.ts',
    'memory-governance.ts',
    'memory-retrieval-service.ts',
    'memory-portability-service.ts',
    'memory-retention-service.ts',
    'memory-task-experience-service.ts',
    'memory-skill-service.ts',
    'memory-turn-ingest.ts',
  ]) {
    assert.equal(existsSync(join(here, '..', 'src', moduleName)), true, `${moduleName} must exist`);
  }
  // No hand-written `${type}:${id}` scope keys remain in the facade or its internal collaborators.
  const rawKeyTemplates = [
    /\$\{[^}\n]*scope_type[^}\n]*\}:\$\{[^}\n]*scope_id/,
    /\$\{[^}\n]*scope\.type[^}\n]*\}:\$\{[^}\n]*scope\.id/,
    /\btype\s*\+\s*['"]:['"]\s*\+\s*id\b/,
  ];
  for (const moduleName of [
    'service.ts', 'scope-authorization.ts', 'memory-governance.ts', 'memory-retrieval-service.ts',
    'memory-portability-service.ts', 'memory-retention-service.ts', 'memory-task-experience-service.ts',
    'memory-skill-service.ts', 'memory-turn-ingest.ts', 'tools.ts', 'skill-review.ts',
  ]) {
    for (const rawKeyTemplate of rawKeyTemplates) {
      assert.equal(rawKeyTemplate.test(src(moduleName)), false, `${moduleName} must build scope keys/labels through the typed scope helper`);
    }
  }
});

test('structural: public runtime contract is retained and MemoryService still has no public getLedger handle', () => {
  const expected = [
    'rememberCandidate', 'proposeCommitment', 'search', 'get', 'listForReview', 'confirm', 'reject', 'retract',
    'archive', 'correct', 'forget', 'runRetention', 'exportMemories', 'createExport', 'createLocalBackup',
    'importMemories', 'importMemoriesJson', 'getAudit', 'getEvidence', 'listConflictAdjudications',
    'recordTaskExperience', 'getTaskExperienceForCaller', 'searchTaskExperiencesForCaller', 'promoteTaskExperience',
    'draftMemorySkillFromTaskExperience', 'confirmMemorySkill', 'ingestTurn', 'relate', 'listRelations',
    'searchForOwnerConsole', 'searchMemories', 'rebuildRetrievalIndex', 'verifyRetrievalConsistency',
    'setEmbeddingProvider', 'getStatus', 'status', 'listMemories', 'forgetMemory', 'importMemoriesForPage',
  ];
  for (const name of expected) assert.equal(typeof MemoryService.prototype[name], 'function', `${name} must stay on the runtime contract`);
  assert.equal(MemoryService.prototype.getLedger, undefined);
  assert.equal(typeof isMemoryRecordVisibleTo, 'function');
});

test('ScopeKey: one typed constructor for scope identities, including ids that contain colons', () => {
  assert.equal(scopeKeyOf('user', 'owner'), 'user:owner');
  assert.equal(scopeKeyOfRow({ scope_type: 'task', scope_id: 's1:turn:2' }), 'task:s1:turn:2');
  assert.equal(scopeLabel({ type: 'project', id: 'git-demo' }), 'project:git-demo');
  assert.equal(isScopeKey('task:s1:turn:2'), true);
  assert.equal(isScopeKey('user:owner'), true);
  assert.equal(isScopeKey('user:'), false);
  assert.equal(isScopeKey('world:x'), false);
  assert.equal(isScopeKey('user'), false);
  assert.equal(isScopeKey(42), false);
});

test('scope authorization regression: scoped mutations fail closed for off-scope and wrong-filter callers', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const mounted = await mountMemory({ tools: makeFakeTools(), skills: makeFakeSkills(), credentials: makeFakeCredentials() });
    const service = mounted.service;
    const ledger = getMemoryServiceLedger(service);
    assert.notEqual(ledger, undefined, 'the WeakMap bridge must still resolve the private ledger');
    const owner = { userId: 'owner', sessionId: 's1', projectId: 'git-p1', taskId: 's1:turn:1' };
    const stranger = { userId: 'stranger', sessionId: 's2', projectId: 'git-p2', taskId: 's2:turn:1' };
    const candidate = await service.rememberCandidate({ kind: 'fact', content: 'scoped authorization marker alpha', scope: 'user' }, owner);
    assert.equal(candidate.accepted, true);
    const id = candidate.record.id;
    const deniedResult = { ok: false, code: 'MEMORY_NOT_FOUND', reason: 'memory not found' };
    for (const attempt of [
      () => service.confirm(id, 'x', stranger, 'user'),
      () => service.reject(id, 'x', stranger, 'user'),
      () => service.retract(id, 'x', stranger, 'user'),
      () => service.archive(id, 'x', stranger, 'user'),
      () => service.correct(id, { content: 'changed by stranger' }, stranger, 'user'),
      () => service.confirm(id, 'x', owner, 'session'),
      () => service.reject(id, 'x', owner, 'session'),
      () => service.retract(id, 'x', owner, 'session'),
      () => service.archive(id, 'x', owner, 'session'),
      () => service.correct(id, { content: 'wrong filter' }, owner, 'session'),
    ]) {
      assert.deepEqual(await attempt(), deniedResult);
    }
    assert.deepEqual(await service.forget(id, 'x', stranger, 'user'), {
      ok: false, code: 'MEMORY_NOT_FOUND', reason: 'memory not found', commitmentId: id, deleted: false,
    });
    const wrongFilterForget = await service.forget(id, 'x', owner, 'session');
    assert.equal(wrongFilterForget.ok, false);
    assert.equal(wrongFilterForget.code, 'MEMORY_NOT_FOUND');
    assert.equal(wrongFilterForget.deleted, false);
    assert.deepEqual(await service.confirm('', 'x', owner, 'user'), {
      ok: false, code: 'MEMORY_INVALID_INPUT', reason: 'memory id must be a non-empty bounded string',
    });
    assert.deepEqual(await service.forget('', 'x', owner, 'user'), {
      ok: false, code: 'MEMORY_INVALID_INPUT', reason: 'memory id must be a non-empty bounded string', deleted: false,
    });
    for (const attempt of [
      () => service.confirm(id, 'x', owner),
      () => service.reject(id, 'x', owner),
      () => service.retract(id, 'x', owner),
      () => service.archive(id, 'x', owner),
      () => service.correct(id, { content: 'changed without scope' }, owner),
    ]) {
      const result = await attempt();
      assert.equal(result.ok, false);
      assert.equal(result.code, 'MEMORY_SCOPE_INVALID');
    }
    const missingScopeForget = await service.forget(id, 'x', owner);
    assert.equal(missingScopeForget.ok, false);
    assert.equal(missingScopeForget.code, 'MEMORY_SCOPE_INVALID');
    assert.equal(missingScopeForget.deleted, false);
    const untouched = await service.get(id, owner, { scope: 'user', includeHistory: true });
    assert.equal(untouched.status, 'candidate');
    assert.equal(untouched.content, 'scoped authorization marker alpha');
    assert.equal(untouched.revisions.length, 1);
    assert.equal(isMemoryRecordVisibleTo(untouched, owner), true);
    assert.equal(isMemoryRecordVisibleTo(untouched, stranger), false);
    const confirmed = await service.confirm(id, 'confirmed by owner', owner, 'user');
    assert.equal(confirmed.ok, true);
    assert.equal(confirmed.record.status, 'active');
    const retracted = await service.retract(id, 'owner retracts', owner, 'user');
    assert.equal(retracted.ok, true);
    assert.equal(retracted.record.status, 'retracted');
    const archived = await service.archive(id, 'owner archives', owner, 'user');
    assert.equal(archived.ok, true);
    assert.equal(archived.record.status, 'archived');
    const second = await service.rememberCandidate({ kind: 'fact', content: 'scoped authorization marker beta', scope: 'user' }, owner);
    const replaced = await service.correct(second.record.id, { content: 'scoped authorization marker gamma' }, owner, 'user');
    assert.equal(replaced.ok, true);
    const third = await service.rememberCandidate({ kind: 'fact', content: 'scoped authorization marker delta', scope: 'user' }, owner);
    const forgotten = await service.forget(third.record.id, 'remove', owner, 'user');
    assert.equal(forgotten.ok, true);
    assert.equal(forgotten.deleted, true);
    const deniedAgain = await service.forget(third.record.id, 'remove', stranger, 'user');
    assert.equal(deniedAgain.ok, false);
    assert.equal(deniedAgain.code, 'MEMORY_NOT_FOUND');
    assert.equal(deniedAgain.deleted, false);
    const idempotent = await service.forget(third.record.id, 'remove', owner, 'user');
    assert.equal(idempotent.ok, true);
    assert.equal(idempotent.deleted, false);
    assert.equal(idempotent.alreadyDeleted, true);
    await mounted.dispose();
  } finally {
    restore();
    cleanupHome(home);
  }
});
