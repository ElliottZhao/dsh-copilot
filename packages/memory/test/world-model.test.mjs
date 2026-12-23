import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryLedger } from '../dist/ledger.js';
import { MemoryService } from '../dist/service.js';
import { resolveMemoryConfig } from '../dist/contracts.js';

const T0 = '2026-03-01T00:00:00.000Z';
const caller = { userId: 'owner', sessionId: 's1', projectId: 'proj-1', taskId: 'task-1', cwd: '/tmp/demo' };
const otherCaller = { userId: 'other', sessionId: 's2', projectId: 'proj-2', taskId: 'task-2', cwd: '/tmp/other' };

function manualClock(startIso) {
  let current = Date.parse(startIso);
  return { now() { return new Date(current); }, advance(ms) { current += ms; }, set(iso) { current = Date.parse(iso); } };
}

async function withService(fn, config = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-t12-'));
  const ledger = new MemoryLedger(join(dir, 'memory.sqlite'));
  const clock = manualClock(T0);
  const service = new MemoryService(ledger, resolveMemoryConfig(config), { clock: clock.now });
  try {
    await fn({ service, clock, ledger, dir });
  } finally {
    try { ledger.close(); } catch { /* already closed */ }
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* OS cleanup */ }
  }
}

function ruleInput(overrides = {}) {
  return {
    scope: 'project',
    ruleKind: 'procedural',
    content: 'Run the memory test suite before merging a memory package change',
    condition: 'a memory package change is ready to merge',
    trigger: 'before merge',
    action: 'run pnpm --filter dsh-copilot-memory test',
    expectedEffect: 'the full memory suite passes',
    validation: 'unit-tests',
    evidenceRefs: ['ev_rule_1'],
    confidence: 0.6,
    ...overrides,
  };
}

test('world rules: hypothesis -> candidate -> verified -> active lifecycle, refutation and scope isolation', async () => {
  await withService(async ({ service, clock }) => {
    const rule = service.createWorldRule(ruleInput(), caller);
    assert.equal(rule.status, 'hypothesis');
    assert.equal(rule.revision, 1);
    assert.equal(rule.logicalId, rule.id);
    assert.equal(rule.scope.type, 'project');
    assert.equal(rule.scope.id, 'proj-1');
    assert.equal(rule.recordKind, 'rule');
    assert.equal(rule.ruleKind, 'procedural');
    assert.equal(rule.authorityClass, 'world_rule');
    assert.equal(rule.condition, 'a memory package change is ready to merge');
    assert.equal(rule.trigger, 'before merge');
    assert.equal(rule.action, 'run pnpm --filter dsh-copilot-memory test');
    assert.equal(rule.expectedEffect, 'the full memory suite passes');
    assert.equal(rule.validation, 'unit-tests');
    assert.deepEqual(rule.evidenceRefs, ['ev_rule_1']);
    assert.deepEqual(rule.verificationRunIds, []);
    assert.equal(rule.confidence, 0.6);
    assert.equal(rule.validFrom, T0);
    assert.equal(rule.validTo, null);
    assert.equal(rule.supersededById, null);
    assert.deepEqual(service.listWorldRules(caller).map((entry) => entry.id), [rule.id]);
    assert.equal(service.getWorldRule(rule.id, otherCaller), undefined, 'rules are scope isolated');
    assert.deepEqual(service.listWorldRules(otherCaller), []);

    const submitted = service.submitWorldRule(rule.id, caller);
    assert.equal(submitted.status, 'candidate');
    assert.throws(() => service.activateWorldRule(rule.id, caller), (error) => error.code === 'MEMORY_INVALID_TRANSITION', 'an unverified rule cannot become active');

    const failed = service.verifyWorldRule(rule.id, { passed: false, verificationRunIds: ['vr_fail_1'], reason: 'suite failed' }, caller);
    assert.equal(failed.status, 'refuted');
    assert.deepEqual(failed.verificationRunIds, ['vr_fail_1']);
    assert.ok(failed.validTo !== null, 'refuting closes the validity window');
    assert.throws(() => service.activateWorldRule(rule.id, caller), (error) => error.code === 'MEMORY_INVALID_TRANSITION');

    const second = service.createWorldRule(ruleInput({ content: 'Run only the memory typecheck before a PR', trigger: 'before opening a PR' }), caller);
    service.submitWorldRule(second.id, caller);
    const verified = service.verifyWorldRule(second.id, { passed: true, verificationRunIds: ['vr_pass_1'], confidence: 0.7 }, caller);
    assert.equal(verified.status, 'verified');
    assert.deepEqual(verified.verificationRunIds, ['vr_pass_1']);
    assert.equal(verified.confidence, 0.7);
    const active = service.activateWorldRule(second.id, caller);
    assert.equal(active.status, 'active');
    assert.equal(active.validTo, null);

    const beforeRevision = service.getWorldRule(second.id, caller);
    const revised = service.reviseWorldRule(second.id, {
      content: 'Run the memory typecheck and the full memory tests before a PR',
      reason: 'tighten the validation contract',
    }, caller);
    assert.notEqual(revised.id, second.id, 'a revision is a new immutable row');
    assert.equal(revised.logicalId, second.logicalId, 'logical identity is stable across revisions');
    assert.equal(revised.revision, 2);
    assert.equal(revised.supersedesId, second.id);
    assert.equal(revised.status, 'candidate');
    assert.deepEqual(revised.verificationRunIds, [], 'a revised rule needs fresh verification');
    assert.equal(revised.reason, 'tighten the validation contract');
    const superseded = service.getWorldRule(beforeRevision.id, caller);
    assert.equal(superseded.status, 'superseded');
    assert.equal(superseded.supersededById, revised.id);
    assert.ok(superseded.validTo !== null);
    assert.deepEqual(service.listWorldRules(caller).map((entry) => entry.id), [revised.id, rule.id], 'latest revision per logical id only');
    assert.deepEqual(service.listWorldRules(caller, { includeHistory: true }).map((entry) => entry.id), [revised.id, second.id, rule.id]);
    assert.equal(service.listWorldRules(caller, { logicalId: revised.logicalId, includeHistory: true }).length, 2);
    assert.throws(() => service.activateWorldRule(revised.id, caller), (error) => error.code === 'MEMORY_INVALID_TRANSITION');
    service.verifyWorldRule(revised.id, { passed: true, verificationRunIds: ['vr_pass_2'] }, caller);
    assert.equal(service.activateWorldRule(revised.id, caller).status, 'active');

    clock.advance(60_000);
    const retired = service.retireWorldRule(revised.id, { reason: 'no longer applicable' }, caller);
    assert.equal(retired.status, 'retired');
    assert.ok(retired.validTo !== null);
    assert.throws(() => service.reviseWorldRule(revised.id, { content: 'x' }, caller), (error) => error.code === 'MEMORY_INVALID_TRANSITION');
  });
});
