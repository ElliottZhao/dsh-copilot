import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryLedger } from '../dist/ledger.js';
import { MemoryService } from '../dist/service.js';
import { resolveMemoryConfig } from '../dist/contracts.js';
import { Context, getTraceable } from '@deepseek-ai/cordis';
import { attachMemoryServiceHostRuntime } from '../dist/host-authority.js';
import { hostCaller } from '../test-support/harness.mjs';

const T0 = '2026-03-01T00:00:00.000Z';
const caller = hostCaller({ userId: 'owner', sessionId: 's1', projectId: 'proj-1', taskId: 'task-1', cwd: '/tmp/demo' });
const otherCaller = { userId: 'other', sessionId: 's-other', projectId: 'proj-other', taskId: 'task-other', cwd: '/tmp/other' };
async function withService(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-review2-'));
  const ledger = new MemoryLedger(join(dir, 'memory.sqlite'));
  const service = new MemoryService(ledger, resolveMemoryConfig({}), { clock: () => new Date(T0) });
  try { await fn({ service, ledger }); } finally { try { ledger.close(); } catch {} try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {} }
}

test('review #1: memory control requires a host-resolved caller and ignores self-asserted role/actor/caller', async () => {
  await withService(async ({ service }) => {
    await assert.rejects(() => service.applyMemoryControl({ action: 'pause', pause: 'learning' }), (error) => error.code === 'MEMORY_CONTEXT_UNAVAILABLE');
    await assert.rejects(() => service.applyMemoryControl({ pause: 'learning', caller: { userId: 'owner', role: 'owner' } }), (error) => error.code === 'MEMORY_CONTEXT_UNAVAILABLE');
    assert.throws(() => service.getMemoryControlState(), (error) => error.code === 'MEMORY_CONTEXT_UNAVAILABLE');
    assert.throws(() => service.listMemoryControlAudit(), (error) => error.code === 'MEMORY_CONTEXT_UNAVAILABLE');
    assert.throws(() => service.getMemoryQualityOps(), (error) => error.code === 'MEMORY_CONTEXT_UNAVAILABLE');
    const agent = { userId: 'agent', sessionId: 'as', projectId: 'ap', taskId: 'task-1' };
    const denied = await service.applyMemoryControl({ pause: 'learning', scope: { type: 'task', id: 'task-1' }, role: 'owner', actor: 'owner', actorRole: 'owner', caller: { userId: 'owner' } }, agent);
    assert.equal(denied.ok, false);
    assert.equal(denied.code, 'MEMORY_CONTROL_FORBIDDEN');
    const user = { userId: 'bob', sessionId: 'bs', projectId: 'bp', taskId: 'task-1' };
    const globalDenied = await service.applyMemoryControl({ pause: 'learning', scope: 'global' }, user);
    assert.equal(globalDenied.ok, false);
    // The owner-console seam is unavailable until the host installs an authenticated authority verifier.
    await assert.rejects(async () => service.applyMemoryControlForPage({ pause: 'learning', scope: 'global' }), (error) => error.code === 'MEMORY_CONTEXT_UNAVAILABLE');
    assert.throws(() => service.getMemoryControlStateForPage(), (error) => error.code === 'MEMORY_CONTEXT_UNAVAILABLE');
    // There is no public authority setter. Only the DSH call-derived Context carries the authenticated invocation.
    assert.equal(typeof service.setOwnerConsoleAuthority, 'undefined');
    const hostCtx = new Context();
    attachMemoryServiceHostRuntime(service, hostCtx);
    const viewFor = (kind) => getTraceable(hostCtx.extend({ invocation: { peer: { principal: { kind } } } }), service);
    const noInvocationView = getTraceable(hostCtx, service);
    await assert.rejects(async () => noInvocationView.applyMemoryControlForPage({ pause: 'learning', scope: 'global' }), (error) => error.code === 'MEMORY_CONTEXT_UNAVAILABLE');
    await assert.rejects(async () => viewFor('agent').applyMemoryControlForPage({ pause: 'learning', scope: 'global' }), (error) => error.code === 'MEMORY_CONTEXT_UNAVAILABLE');
    await assert.rejects(async () => service.applyMemoryControlForPage({ pause: 'learning', scope: 'global', role: 'owner', actor: 'owner', caller: { userId: 'owner' } }), (error) => error.code === 'MEMORY_CONTEXT_UNAVAILABLE');
    // A forged raw child-context invocation property is not the host tracker's per-call view either.
    await assert.rejects(async () => service.applyMemoryControlForPage({ pause: 'learning', scope: 'global' }), (error) => error.code === 'MEMORY_CONTEXT_UNAVAILABLE');
    const ownerView = viewFor('owner');
    const page = await ownerView.applyMemoryControlForPage({ pause: 'learning', scope: 'global', ttl: 1000 });
    assert.equal(page.ok, true, JSON.stringify(page));
    assert.equal(page.audit.actor, 'owner');
    assert.throws(() => service.getMemoryControlStateForPage(), (error) => error.code === 'MEMORY_CONTEXT_UNAVAILABLE');
    const state = ownerView.getMemoryControlStateForPage();
    assert.equal(state.paused.learning, true);
    assert.equal(ownerView.getQualityOpsForPage().candidateCount, 0);
    // Owner-console operations work on non-user scopes (task-scope record correction).
    const bridged = await service.rememberCandidate({ kind: 'fact', content: 'Owner console task-scope claim.', scope: 'task' }, caller);
    assert.equal(bridged.accepted, true, JSON.stringify(bridged));
    const corrected = await ownerView.applyMemoryControlForPage({ action: 'correct', ref: bridged.record.logicalId, content: 'Owner console corrected task claim.', reason: 'owner console correction' });
    assert.equal(corrected.ok, true, JSON.stringify(corrected));
    assert.equal(corrected.record.claim, 'Owner console corrected task claim.');
  });
});

test('review #23: counterfactual replayOK is never inferred from resetOK', async () => {
  await withService(async ({ service }) => {
    const base = {
      targetMemoryVersion: 'ver-cf', taskId: 'task-cf', checkpointRef: 'checkpoint:1',
      harnessVersion: 'learning-loop/1', policyConfigHash: 'a'.repeat(64), modelVersion: 'model-x',
      seed: 7, replicates: 5, resetOK: true, replayFailures: 0, temperature: 0.2, toolSandbox: 'isolated-mock',
      taskSnapshotHash: 'b'.repeat(64), memorySnapshotHash: 'c'.repeat(64), outcomeDiff: 1, ci: [1, 1], writeFrozen: true,
      estimand: 'inclusion', design: 'paired_ablation', irreversibleActions: 0, effectEvidence: 'interventional',
    };
    const run = service.recordCounterfactualRun(base);
    assert.equal(run.resetOK, true);
    assert.equal(run.replayOK, false);
    const explicit = service.recordCounterfactualRun({ ...base, taskId: 'task-cf-2', replayOK: true });
    assert.equal(explicit.replayOK, true);
  });
});
