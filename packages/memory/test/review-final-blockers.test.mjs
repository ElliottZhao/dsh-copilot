import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryLedger } from '../dist/ledger.js';
import { MemoryService } from '../dist/service.js';
import { resolveMemoryConfig } from '../dist/contracts.js';
import { getLedgerDatabase } from '../dist/ledger-database.js';
import { CallerScopeRuntime, createHostCallerAuthority, hostIssuedCaller } from '../dist/caller.js';
import { attachMemoryServiceHostRuntime } from '../dist/host-authority.js';
import { getTraceable } from '@deepseek-ai/cordis';
import { cleanupHome, hostCaller, makeFakeCredentials, makeFakeSkills, makeFakeTools, makeTempHome, mountMemory, ownerViewFor, withEnv } from '../test-support/harness.mjs';

const T0 = '2026-03-01T00:00:00.000Z';
const DAY = 86_400_000;
const caller = hostCaller({ userId: 'owner', sessionId: 's1', projectId: 'proj-1', taskId: 'task-1', cwd: '/tmp/demo' });

function manualClock(startIso) { let current = Date.parse(startIso); return { now() { return new Date(current); }, advance(ms) { current += ms; } }; }
async function withService(fn, clock = manualClock(T0)) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-final-blockers-'));
  const ledger = new MemoryLedger(join(dir, 'memory.sqlite'));
  const service = new MemoryService(ledger, resolveMemoryConfig({}), { clock: clock.now });
  try { await fn({ service, ledger, clock, dir }); } finally { try { ledger.close(); } catch {} try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {} }
}

function recordInput(ev, overrides = {}) {
  return {
    claim: 'Owner-console and caller-authority fixture claim.', memoryType: 'fact', scope: 'task',
    context: { taskGoal: 'Manage memory authority', situation: 'While auditing authority', trigger: 'A privileged operation', beforeState: 'Candidate', action: 'Call a privileged API', outcome: 'Audited' },
    applicability: { conditions: [], exceptions: [], counterexamples: [] },
    evidenceRefs: [ev.ref], verificationRefs: [], outcomeRefs: [],
    confidenceInterval: { low: 0.6, high: 0.85, n: 3, method: 'wilson' },
    pinned: false, authorityClass: 'user_preference', actor: 'user', sensitivity: 'normal', language: 'en',
    retentionPolicy: 'evidence-30d', explicitKeep: true, ...overrides,
  };
}

async function evidenceFor(service, sourceId = 'src-final', who = caller) {
  const result = await service.ingestEnvelope({ schemaVersion: 1, sourceKind: 'local_file', sourceId, sourceLocator: '/workspace/final-notes.md', sourceTrust: 'host_verified', scope: 'task', chunks: [{ content: 'Authority fixture evidence body.', locator: '/workspace/final-notes.md#L1', language: 'en' }] }, who);
  assert.equal(result.ok, true, JSON.stringify(result));
  const envelope = result.envelope;
  return { evidenceId: envelope.evidenceIds[0], ref: { evidenceId: envelope.evidenceIds[0], locator: envelope.blocks[0].locator, relation: 'supports', independenceKey: sourceId + ':1' } };
}

test('final blocker A: DSH call-derived owner invocation is required for owner-console and worker seams; raw in-process authority is denied', async () => {
  await withService(async ({ service }) => {
    // No host runtime was attached: a raw in-process memory service cannot forge owner authority.
    const fakeCtx = { invocation: { peer: { principal: { kind: 'owner' } } } };
    try { service.ctx = fakeCtx; } catch { /* non-writable in strict mode is fine */ }
    await assert.rejects(async () => service.applyMemoryControlForPage({ pause: 'learning', scope: 'global' }), (error) => error.code === 'MEMORY_CONTEXT_UNAVAILABLE');
    assert.throws(() => service.getMemoryControlStateForPage(), (error) => error.code === 'MEMORY_CONTEXT_UNAVAILABLE');
    assert.equal(typeof service.setOwnerConsoleAuthority, 'undefined', 'public owner-console setter is removed');
    assert.equal(typeof service.setWebhookWorkerAuthority, 'undefined', 'public worker setter is removed');
    // Even after attaching a real host tracker, only the call-derived context supplies the invocation.
    const { Context } = await import('@deepseek-ai/cordis');
    const hostCtx = new Context();
    attachMemoryServiceHostRuntime(service, hostCtx);
    const plainView = getTraceable(hostCtx, service);
    await assert.rejects(async () => plainView.applyMemoryControlForPage({ pause: 'learning', scope: 'global' }), (error) => error.code === 'MEMORY_CONTEXT_UNAVAILABLE');
    // Fabricated call context: an invocation whose principal is not the authenticated owner is denied.
    const forged = getTraceable(hostCtx.extend({ invocation: { peer: { principal: { kind: 'agent' } } } }), service);
    await assert.rejects(async () => forged.applyMemoryControlForPage({ pause: 'learning', scope: 'global' }), (error) => error.code === 'MEMORY_CONTEXT_UNAVAILABLE');
    // The raw service instance cannot be reassigned an owner-shaped ctx either.
    try { Object.defineProperty(service, 'ctx', { value: fakeCtx }); } catch { /* non-configurable/strong */ }
    await assert.rejects(async () => service.applyMemoryControlForPage({ pause: 'learning', scope: 'global' }), (error) => error.code === 'MEMORY_CONTEXT_UNAVAILABLE');
    const ownerView = getTraceable(hostCtx.extend({ invocation: { peer: { principal: { kind: 'owner' } } } }), service);
    const page = await ownerView.applyMemoryControlForPage({ pause: 'learning', scope: 'global', ttl: 1000 });
    assert.equal(page.ok, true, JSON.stringify(page));
    assert.equal(page.audit.actor, 'owner');
    assert.equal(ownerView.getMemoryControlStateForPage().paused.learning, true);
    // Owner-console operations work on non-user (task) scopes after the per-call invocation is observed.
    const bridged = await service.rememberCandidate({ kind: 'fact', content: 'Owner console task-scope authority claim.', scope: 'task' }, caller);
    assert.equal(bridged.accepted, true, JSON.stringify(bridged));
    const corrected = await ownerView.applyMemoryControlForPage({ action: 'correct', ref: bridged.record.logicalId, content: 'Owner console corrected task authority claim.', reason: 'owner console correction' });
    assert.equal(corrected.ok, true, JSON.stringify(corrected));
    assert.equal(corrected.record.claim, 'Owner console corrected task authority claim.');
    // Worker seam: denied without worker grant/owner invocation, allowed only for the real worker or owner call view.
    assert.throws(() => service.listMemoryWebhookDeliveries(), (error) => error.code === 'MEMORY_CONTEXT_UNAVAILABLE');
    assert.throws(() => plainView.emitMemoryWebhookEvent('memory.record.copied', {}), (error) => error.code === 'MEMORY_CONTEXT_UNAVAILABLE');
    await assert.rejects(async () => forged.deliverMemoryWebhooks(), (error) => error.code === 'MEMORY_CONTEXT_UNAVAILABLE');
    assert.deepEqual(ownerView.listMemoryWebhookDeliveries(), []);
    assert.equal(ownerView.emitMemoryWebhookEvent('memory.record.copied', {}), 0);
    // Internal enqueue hook still works for collaborators without exposing worker read/deliver authority.
    assert.equal(typeof service.enqueueMemoryWebhookEvent, 'function');
  });
});

test('final blocker A: apply host wiring exposes the real gateway invocation shape on ctx.get and denies non-owner/plain callers', async () => {
  const home = makeTempHome(); const restore = withEnv(home);
  try {
    const mounted = await mountMemory({ tools: makeFakeTools(), skills: makeFakeSkills(), credentials: makeFakeCredentials() });
    try {
      const { ctx } = mounted;
      const ownerView = ctx.extend({ invocation: { peer: { principal: { kind: 'owner' } } } }).get('copilotMemory');
      const agentView = ctx.extend({ invocation: { peer: { principal: { kind: 'agent' } } } }).get('copilotMemory');
      await assert.rejects(async () => agentView.applyMemoryControlForPage({ pause: 'learning', scope: 'global' }), (error) => error.code === 'MEMORY_CONTEXT_UNAVAILABLE');
      await assert.rejects(async () => ctx.get('copilotMemory').applyMemoryControlForPage({ pause: 'learning', scope: 'global' }), (error) => error.code === 'MEMORY_CONTEXT_UNAVAILABLE');
      assert.throws(() => ctx.get('copilotMemory').getMemoryControlStateForPage(), (error) => error.code === 'MEMORY_CONTEXT_UNAVAILABLE');
      const page = await ownerView.applyMemoryControlForPage({ pause: 'learning', scope: 'global', ttl: 5000 });
      assert.equal(page.ok, true, JSON.stringify(page));
      assert.equal(ownerView.getMemoryControlStateForPage().paused.learning, true);
      assert.equal(typeof contextServiceFor(ctx).setOwnerConsoleAuthority, 'undefined');
    } finally { await mounted.dispose(); }
  } finally { restore(); cleanupHome(home); }
});
function contextServiceFor(ctx) { return ctx.get('copilotMemory'); }

test('final blocker D: raw caller-shaped objects cannot get trusted admission, pinning or authority changes; host-issued callers can', async () => {
  await withService(async ({ service }) => {
    const ev = await evidenceFor(service, 'src-final-d');
    const rawOwnerShape = { userId: 'owner', sessionId: 's1', projectId: 'proj-1', taskId: 'task-1', cwd: '/tmp/demo' };
    // Raw shape cannot pin a normative preference.
    const rawPin = await service.admitMemoryRecord(recordInput(ev, { claim: 'Raw shape tries to pin.', pinned: true }), rawOwnerShape);
    assert.equal(rawPin.ok, false, JSON.stringify(rawPin));
    assert.equal(rawPin.code, 'MEMORY_PIN_REQUIRES_AUTHORITY');
    // Raw shape is treated as agent-supplied: authority and actor are downgraded, never trusted.
    const rawPlain = await service.admitMemoryRecord(recordInput(ev, { claim: 'Raw shape plain admission.', pinned: false }), rawOwnerShape);
    assert.equal(rawPlain.ok, true, JSON.stringify(rawPlain));
    assert.equal(rawPlain.record.authorityClass, 'untrusted_observation');
    assert.equal(rawPlain.record.provenance.actor, 'agent');
    // A spread copy of a host-issued caller loses the WeakSet brand.
    const spreadCopy = { ...caller };
    const spreadPin = await service.admitMemoryRecord(recordInput(ev, { claim: 'Spread copy tries to pin.', pinned: true }), spreadCopy);
    assert.equal(spreadPin.code, 'MEMORY_PIN_REQUIRES_AUTHORITY');
    // A publicly constructible CallerScopeRuntime has NO host authority: its callers are not trusted.
    const publicRuntime = new CallerScopeRuntime();
    const publicCaller = publicRuntime.callerFromSession({ id: 's1', header: { cwd: '/tmp/demo' } }, 1);
    assert.equal(publicCaller.taskId, 's1:turn:1');
    const publicEv = await evidenceFor(service, 'src-final-d-public', publicCaller);
    const publicPin = await service.admitMemoryRecord(recordInput(publicEv, { claim: 'Public runtime cannot pin without host authority.', pinned: true, scope: { type: 'task', id: publicCaller.taskId } }), publicCaller);
    assert.equal(publicPin.ok, false, JSON.stringify(publicPin));
    assert.equal(publicPin.code, 'MEMORY_PIN_REQUIRES_AUTHORITY');
    const publicLegacy = await service.rememberCandidate({ kind: 'fact', content: 'PUBLICRUNTIMETOKEN legacy confirm attempt.', scope: 'task' }, publicCaller);
    assert.equal(publicLegacy.accepted, true);
    const publicConfirm = await service.confirm(publicLegacy.record.id, 'public runtime tries to confirm', publicCaller, 'task');
    assert.equal(publicConfirm.ok, false, JSON.stringify(publicConfirm));
    assert.equal(publicConfirm.code, 'MEMORY_CONTEXT_UNAVAILABLE');
    const publicAfter = await service.getMemoryRecord(publicLegacy.record.logicalId, publicCaller);
    assert.equal(publicAfter.evidenceTier, 'candidate', 'untrusted public runtime confirmation must not promote');
    assert.equal(publicAfter.recallEligible, false);
    // Raw shape cannot confirm a legacy candidate through governance either.
    const rawLegacy = await service.rememberCandidate({ kind: 'fact', content: 'RAWGOVERNANCETOKEN legacy confirm attempt.', scope: 'task' }, caller);
    assert.equal(rawLegacy.accepted, true);
    const rawConfirm = await service.confirm(rawLegacy.record.id, 'raw owner shape tries to confirm', rawOwnerShape, 'task');
    assert.equal(rawConfirm.ok, false, JSON.stringify(rawConfirm));
    assert.equal(rawConfirm.code, 'MEMORY_CONTEXT_UNAVAILABLE');
    const rawAfter = await service.getMemoryRecord(rawLegacy.record.logicalId, caller);
    assert.equal(rawAfter.evidenceTier, 'candidate');
    assert.equal(rawAfter.recallEligible, false);
    // The owner-console governance entry requires owner invocation, while the owner view can confirm.
    await assert.rejects(async () => service.confirmForOwnerConsole(rawLegacy.record.id, 'raw owner-console attempt'), (error) => error.code === 'MEMORY_CONTEXT_UNAVAILABLE');
    const ownerConfirmed = await ownerViewFor(service).confirmForOwnerConsole(rawLegacy.record.id, 'owner console confirms');
    assert.equal(ownerConfirmed.ok, true, JSON.stringify(ownerConfirmed));
    assert.equal(ownerConfirmed.record.status, 'active');
    // Real host-issued caller (host-capability runtime adapter) can pin an explicit user preference.
    const runtime = new CallerScopeRuntime(undefined, createHostCallerAuthority());
    const runtimeCaller = runtime.callerFromSession({ id: 's1', header: { cwd: '/tmp/demo' } }, 1);
    assert.equal(runtimeCaller.taskId, 's1:turn:1');
    const runtimeEvidence = await evidenceFor(service, 'src-final-d-runtime', runtimeCaller);
    const runtimePin = await service.admitMemoryRecord(recordInput(runtimeEvidence, { claim: 'Runtime host caller pins user preference.', pinned: true, scope: { type: 'task', id: runtimeCaller.taskId } }), runtimeCaller);
    assert.equal(runtimePin.ok, true, JSON.stringify(runtimePin));
    assert.equal(runtimePin.record.pinned, true);
    assert.equal(runtimePin.record.authorityClass, 'user_preference');
    // Raw shape cannot later rewrite authorityClass; branded caller can.
    const rawRevise = await service.reviseMemoryRecord({ logicalId: rawPlain.record.logicalId, authorityClass: 'host_policy' }, rawOwnerShape);
    assert.equal(rawRevise.ok, false, JSON.stringify(rawRevise));
    assert.equal(rawRevise.code, 'MEMORY_PIN_REQUIRES_AUTHORITY');
    const hostRevise = await service.reviseMemoryRecord({ logicalId: rawPlain.record.logicalId, authorityClass: 'user_preference' }, caller);
    assert.equal(hostRevise.ok, true, JSON.stringify(hostRevise));
    assert.equal(hostRevise.record.authorityClass, 'user_preference');
    // The brand is not part of the public package index export.
    const index = await import('../dist/index.js');
    assert.equal(index.hostIssuedCaller, undefined);
    assert.equal(index.CallerScopeRuntime, undefined, 'public index must not expose the caller-minting class');
    assert.equal(index.createHostCallerAuthority, undefined);
    assert.equal(typeof hostIssuedCaller, 'function');
  });
});

test('final blocker B: corrections/retractions sync legacy content and index with the new claim', async () => {
  await withService(async ({ service, ledger }) => {
    const legacy = await service.rememberCandidate({ kind: 'fact', content: 'ZEBRAOLDUNIQUE legacy preference text.', scope: 'task' }, caller);
    assert.equal(legacy.accepted, true, JSON.stringify(legacy));
    const confirmed = await service.confirm(legacy.record.id, 'confirm bridged', caller, 'task');
    assert.equal(confirmed.ok, true, JSON.stringify(confirmed));
    const logicalId = legacy.record.logicalId;
    const corrected = await service.userCorrectMemoryRecord({ id: logicalId, content: 'QUOKKANEWUNIQUE corrected claim text.', reason: 'user correction final blocker' }, caller);
    assert.equal(corrected.ok, true, JSON.stringify(corrected));
    assert.equal(corrected.applied, true);
    const newSearch = await service.search({ query: 'QUOKKANEWUNIQUE', scope: 'task' }, caller);
    assert.ok(newSearch.items.some((item) => item.id === legacy.record.id && item.content.includes('QUOKKANEWUNIQUE')), 'corrected token is searchable through legacy search: ' + JSON.stringify(newSearch.items.map((i) => i.content)));
    const oldSearch = await service.search({ query: 'ZEBRAOLDUNIQUE', scope: 'task' }, caller);
    assert.equal(oldSearch.items.some((item) => item.id === legacy.record.id), false, 'old corrected-away text is not searchable');
    const read = await service.get(legacy.record.id, caller, { scope: 'task' });
    assert.ok(read.content.includes('QUOKKANEWUNIQUE'));
    assert.equal(read.versionId, corrected.record.versionId);
    // Retraction retires the legacy row and hides it from search.
    const retracted = await service.userRetractMemoryRecord({ id: logicalId, reason: 'retract final blocker' }, caller);
    assert.equal(retracted.ok, true, JSON.stringify(retracted));
    const db = getLedgerDatabase(ledger);
    assert.equal(db.prepare('SELECT status FROM commitments WHERE id = ?').get(legacy.record.id).status, 'retracted');
    const afterRetract = await service.search({ query: 'QUOKKANEWUNIQUE', scope: 'task' }, caller);
    assert.equal(afterRetract.items.some((item) => item.id === legacy.record.id), false);
  });
});

test('final blocker B: versioned delete clears the legacy commitment/mapping so search, get and auto recall are invisible', async () => {
  await withService(async ({ service, ledger }) => {
    const legacy = await service.rememberCandidate({ kind: 'fact', content: 'DELETEMARKERALPHA legacy claim to erase.', scope: 'task' }, caller);
    assert.equal(legacy.accepted, true, JSON.stringify(legacy));
    const confirmed = await service.confirm(legacy.record.id, 'confirm bridged', caller, 'task');
    assert.equal(confirmed.ok, true, JSON.stringify(confirmed));
    const logicalId = legacy.record.logicalId;
    assert.ok((await service.getMemoryRecord(logicalId, caller)).recallEligible);
    const db = getLedgerDatabase(ledger);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM legacy_record_bridge WHERE logical_id = ?').get(logicalId).n, 1);
    const deleted = await service.forgetMemoryRecord(logicalId, 'final blocker delete', caller, 'task');
    assert.equal(deleted.ok, true, JSON.stringify(deleted));
    assert.equal(deleted.deleted, true);
    assert.equal(await service.getMemoryRecord(logicalId, caller), undefined);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM commitments WHERE id = ?').get(legacy.record.id).n, 0, 'legacy commitment row is deleted');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM legacy_record_bridge WHERE logical_id = ?').get(logicalId).n, 0, 'bridge mapping is deleted');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM commitment_revisions WHERE commitment_id = ?').get(legacy.record.id).n, 0);
    const search = await service.search({ query: 'DELETEMARKERALPHA', scope: 'task' }, caller);
    assert.equal(search.items.some((item) => item.id === legacy.record.id || item.logicalId === logicalId), false, 'deleted claim is not searchable');
    assert.equal(await service.get(legacy.record.id, caller, { scope: 'task' }), undefined, 'get by legacy id returns nothing');
    assert.equal(await service.get(logicalId, caller, { scope: 'task' }), undefined);
    const recallCards = service.getMemoryRecord ? null : null; void recallCards;
  });
});

test('final blocker B: expired evidence retires the legacy row without bridging; only active legacy commitments carry activation (not verification_pass)', async () => {
  await withService(async ({ service, ledger }) => {
    const db = getLedgerDatabase(ledger);
    const expired = await service.rememberCandidate({ kind: 'fact', content: 'EXPIREDTOKEN legacy promise survives.', scope: 'task' }, caller);
    assert.equal(expired.accepted, true);
    db.prepare('DELETE FROM legacy_record_bridge WHERE commitment_id = ?').run(expired.record.id);
    db.prepare("UPDATE evidence SET retention_status = 'expired' WHERE id = ?").run(expired.record.evidence.id);
    const expiredCard = await service.get(expired.record.id, caller, { scope: 'task' });
    assert.ok(expiredCard === undefined || expiredCard.actionable === false);
    assert.equal(db.prepare('SELECT status FROM commitments WHERE id = ?').get(expired.record.id).status, 'retracted');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM legacy_record_bridge WHERE commitment_id = ?').get(expired.record.id).n, 0, 'expired evidence is never bridged');
    const expiredSearch = await service.search({ query: 'EXPIREDTOKEN', scope: 'task' }, caller);
    assert.equal(expiredSearch.items.some((item) => item.id === expired.record.id), false, 'expired legacy promise is not searchable');
    // A disputed/non-active legacy commitment must not gain provisional recall eligibility.
    const disputed = await service.rememberCandidate({ kind: 'fact', content: 'DISPUTEDTOKEN legacy disputed fact.', scope: 'task' }, caller);
    assert.equal(disputed.accepted, true);
    db.prepare("UPDATE commitments SET status = 'disputed' WHERE id = ?").run(disputed.record.id);
    const disputedCard = await service.get(disputed.record.id, caller, { scope: 'task' });
    const candidateRecord = await service.getMemoryRecord(disputed.record.logicalId, caller);
    assert.equal(candidateRecord.evidenceTier, 'candidate', 'disputed legacy row stays candidate');
    assert.equal(candidateRecord.recallEligible, false);
    assert.equal(disputedCard.recallEligible, false);
    const evKinds = () => db.prepare('SELECT evidence_kind FROM promotion_evidence WHERE logical_id = ?').all(disputed.record.logicalId).map((row) => row.evidence_kind);
    assert.equal(evKinds().includes('verification_pass'), false);
    assert.equal(evKinds().includes('legacy_activation'), false);
    // Only an actually-active legacy commitment carries activation, using the explicit legacy_activation kind.
    db.prepare("UPDATE commitments SET status = 'active', user_confirmed = 1 WHERE id = ?").run(disputed.record.id);
    await service.get(disputed.record.id, caller, { scope: 'task' });
    const promoted = await service.getMemoryRecord(disputed.record.logicalId, caller);
    assert.equal(promoted.evidenceTier, 'provisional');
    assert.equal(promoted.recallEligible, true);
    assert.ok(evKinds().includes('legacy_activation'));
    assert.equal(evKinds().includes('verification_pass'), false, 'legacy activation is never recorded as independent verification');
  });
});

test('final round2: policy invalidation/demotion is reflected on the legacy-view search card (status, actionable, flags, recallEligible)', async () => {
  await withService(async ({ service, ledger }) => {
    const legacy = await service.rememberCandidate({ kind: 'fact', content: 'POLICYDEMOTIONTOKEN claim governed by policy.', scope: 'task' }, caller);
    assert.equal(legacy.accepted, true);
    const confirmed = await service.confirm(legacy.record.id, 'confirm bridged', caller, 'task');
    assert.equal(confirmed.ok, true, JSON.stringify(confirmed));
    const logicalId = legacy.record.logicalId;
    const before = await service.getMemoryRecord(logicalId, caller);
    assert.equal(before.evidenceTier, 'provisional');
    assert.equal(before.recallEligible, true);
    const negative = service.recordVerificationEvidence({ memoryVersionId: before.versionId, kind: 'counterexample', independenceKey: 'final-neg-1', hardVerified: true });
    assert.equal(negative.record.recallEligible, false, JSON.stringify({ validity: negative.record.validity, governance: negative.record.governance }));
    const search = await service.search({ query: 'POLICYDEMOTIONTOKEN', scope: 'task' }, caller);
    const card = search.items.find((item) => item.id === legacy.record.id);
    assert.ok(card, 'legacy card still resolves for audit/history searches');
    assert.equal(card.status, 'retracted', 'invalidated policy version must not present the legacy view as active');
    assert.equal(card.actionable, false);
    assert.equal(card.recallEligible, false);
    assert.equal(card.flags.historical, true);
    assert.equal(card.validity, 'invalidated');
    const db = getLedgerDatabase(ledger);
    assert.equal(db.prepare('SELECT status FROM commitments WHERE id = ?').get(legacy.record.id).status, 'active', 'the raw legacy row was not rewritten; the governed view is correctly mapped');
    // Auto recall filters on actionable/recallEligible: the invalidated legacy view is not eligible.
    assert.equal(card.actionable && card.recallEligible, false);
  });
});
