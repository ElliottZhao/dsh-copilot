import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryLedger } from '../dist/ledger.js';
import { MemoryService } from '../dist/service.js';
import { resolveMemoryConfig } from '../dist/contracts.js';
import { admitProvisional, hostCaller } from '../test-support/harness.mjs';

const T0 = '2026-03-01T00:00:00.000Z';
const caller = hostCaller({ userId: 'owner', sessionId: 's1', projectId: 'proj-1', taskId: 'task-1', cwd: '/tmp/demo' });
const otherCaller = hostCaller({ userId: 'other', sessionId: 's-other', projectId: 'proj-other', taskId: 'task-other', cwd: '/tmp/other' });
function manualClock(startIso) { let current = Date.parse(startIso); return { now() { return new Date(current); }, advance(ms) { current += ms; } }; }
async function withService(fn, config = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-views-'));
  const ledger = new MemoryLedger(join(dir, 'memory.sqlite'));
  const clock = manualClock(T0);
  const service = new MemoryService(ledger, resolveMemoryConfig(config), { clock: clock.now });
  try { await fn({ service, ledger, clock }); } finally { try { ledger.close(); } catch {} try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {} }
}
async function evidence(service, options = {}) {
  const result = await service.ingestEnvelope({ schemaVersion: 1, sourceKind: 'local_file', sourceId: options.sourceId ?? 'src-1', sourceLocator: options.sourceLocator ?? '/workspace/notes.md', sourceTrust: 'host_verified', scope: options.scope ?? 'task', chunks: [{ content: options.content ?? 'Preserve the public evidence locator when explaining a remembered decision.', locator: options.locator ?? '/workspace/notes.md#L1', language: 'en' }] }, options.caller ?? caller);
  assert.equal(result.ok, true, JSON.stringify(result));
  const envelope = result.envelope;
  return { evidenceId: envelope.evidenceIds[0], ref: { evidenceId: envelope.evidenceIds[0], locator: envelope.blocks[0].locator, relation: 'supports', independenceKey: options.independenceKey ?? 'task-1:notes:1' } };
}
function recordInput(ev, overrides = {}) {
  return {
    claim: 'Keep return receipts bound to the immutable memory version.',
    memoryType: 'fact', scope: 'task',
    context: { taskGoal: 'Explain remembered behavior', situation: 'During an audit of recalled guidance', trigger: 'A user asked why this memory exists', beforeState: 'The prior explanation was opaque', action: 'Retain refs from evidence through policy to outcome', outcome: 'The answer can be checked against source refs' },
    applicability: { conditions: ['Recall receipts resolve inside the same scope'], exceptions: ['Unscoped legacy commitments'], counterexamples: ['A receipt without a logicalId or versionId'], validFrom: '2026-01-01T00:00:00.000Z', validTo: '2028-01-01T00:00:00.000Z' },
    evidenceRefs: [ev.ref], verificationRefs: ['verification:views-1'], outcomeRefs: ['outcome:views-1'],
    confidenceInterval: { low: 0.6, high: 0.85, n: 3, method: 'wilson' }, episodeRef: 'episode:views', goalSpecRef: 'goal:views',
    pinned: false, authorityClass: 'project_rule', epistemicStatus: 'corroborated', actor: 'user',
    sensitivity: 'normal', language: 'en', retentionPolicy: 'evidence-30d', evidenceTier: 'provisional', explicitKeep: true,
    ...overrides,
  };
}

test('AC-CAP-13-N1: learning feed exposes only whitelisted persistent MemoryRecord changes and hides candidate noise', async () => {
  await withService(async ({ service, clock }) => {
    assert.equal(typeof service.getLearningFeed, 'function');
    const ev = await evidence(service);
    const provisional = await admitProvisional(service, recordInput(ev), caller);
    assert.equal(provisional.ok, true, JSON.stringify(provisional));
    const candidate = await admitProvisional(service, recordInput(ev, { claim: 'Unclassified candidate noise must never become a user-visible learning item.', evidenceTier: 'candidate', recordKind: 'mixed', memoryType: 'mixed' }), caller);
    assert.equal(candidate.route, 'candidate', JSON.stringify(candidate));
    let feed = service.getLearningFeed(caller);
    assert.ok(feed.events.some((e) => e.kind === 'admitted' || e.kind === 'tier_changed'), 'candidate admission plus policy promotion is a learning event');
    assert.equal(feed.events.some((e) => /candidate noise/i.test(e.claim || '')), false);
    const allowed = new Set(['admitted','tier_changed','superseded','merged','demoted','retired','user_corrected','forgotten']);
    for (const event of feed.events) { assert.ok(allowed.has(event.kind), 'unexpected feed event kind ' + event.kind); assert.ok(allowed.has(event.type)); }
    const admitted = feed.events.find((e) => e.kind === 'tier_changed' || e.kind === 'admitted');
    for (const field of ['title','claim','contextSummary','scope','applicability','evidenceTier','governanceStatus','validity','lastOutcome','tokenCost','versionId','actions']) assert.ok(Object.hasOwn(admitted, field), 'card field missing: ' + field);
    assert.equal(admitted.claim, 'Keep return receipts bound to the immutable memory version.');
    assert.equal(admitted.versionId, provisional.record.versionId);
    assert.ok(admitted.actions.includes('forget')); assert.ok(admitted.actions.includes('correct')); assert.ok(admitted.actions.includes('pause'));
    assert.equal(service.getLearningFeed(otherCaller).events.length, 0, 'other scopes must not see this feed');
    clock.advance(1000);
    const revised = await service.reviseMemoryRecord({ logicalId: admitted.logicalId, claim: 'A user corrected the retained claim.', actor: 'user' }, caller);
    assert.equal(revised.ok, true, JSON.stringify(revised));
    feed = service.getLearningFeed(caller);
    assert.ok(feed.events.some((e) => e.kind === 'user_corrected' && e.versionId === revised.record.versionId));
  });
});

test('AC-CAP-13-N1/N6: memory detail is generated from decision history with refs and versions, and receipt reads are scope-checked', async () => {
  await withService(async ({ service, clock }) => {
    assert.equal(typeof service.getMemoryDetail, 'function');
    const ev = await evidence(service);
    const admitted = await admitProvisional(service, recordInput(ev), caller);
    assert.equal(admitted.ok, true, JSON.stringify(admitted));
    const record = admitted.record;
    const receipt = service.recordRecallReceipt({ surface: 'memory_search', taskId: caller.taskId, sessionId: caller.sessionId, turn: 2, scope: record.scope, query: 'why remembered', injected: [{ logicalId: record.logicalId, versionId: record.versionId, recordKind: 'commitment', rank: 1, score: 0.9, tokens: 42, region: 'search.card', renderedChars: 120 }] });
    const scopedRead = service.getRecallReceipt(receipt.recallEventId, otherCaller);
    assert.equal(scopedRead, undefined, 'cross-scope receipt reads must be invisible');
    assert.ok(service.getRecallReceipt(receipt.recallEventId, caller));
    clock.advance(1000);
    const revised = await service.reviseMemoryRecord({ logicalId: record.logicalId, claim: 'The corrected claim is version two.', actor: 'user' }, caller);
    assert.equal(revised.ok, true, JSON.stringify(revised));
    const detail = service.getMemoryDetail(record.logicalId, caller);
    assert.ok(detail, 'detail must exist');
    assert.equal(detail.claim, 'The corrected claim is version two.');
    assert.equal(detail.logicalId, record.logicalId);
    assert.equal(detail.versionId, revised.record.versionId);
    assert.equal(detail.whyRemembered.generatedFrom, 'decision_history');
    assert.ok(detail.whyRemembered.refs.includes(ev.evidenceId));
    assert.ok(detail.whyRemembered.versionRefs.includes(record.versionId));
    assert.ok(detail.whyRemembered.versionRefs.includes(revised.record.versionId));
    assert.equal(detail.whyRemembered.refs.some((ref) => /please remember/i.test(ref)), false, 'explanation refs are ids, not free text');
    assert.ok(detail.evidence.some((e) => e.evidenceId === ev.evidenceId && e.locator === '/workspace/notes.md#L1'));
    assert.ok(detail.decisionTrace.some((stage) => stage.stage === 'evidence' && stage.refs.includes(ev.evidenceId)));
    assert.ok(detail.versionDiff && detail.versionDiff.fromVersionId === record.versionId && detail.versionDiff.toVersionId === revised.record.versionId);
    assert.ok(detail.versionDiff.changes.some((c) => c.field === 'claim'));
    assert.ok(Array.isArray(detail.whatWouldOverturnIt) && detail.whatWouldOverturnIt.length > 0);
    assert.ok(detail.whatWouldOverturnIt.some((f) => f.refs.includes(ev.evidenceId) || f.refs.includes('verification:views-1')));
    assert.equal(detail.tokenCost, 42);
    assert.equal(service.getMemoryDetail(record.logicalId, otherCaller), undefined);
  });
});

test('AC-CAP-13-N2/N3: owner controls pause scopes and neverAsk with TTL, persistence, resume and audit; agents are denied', async () => {
  await withService(async ({ service, clock }) => {
    assert.equal(service.config.neverAsk, true);
    assert.equal(service.getZeroQuestionPolicy().neverAsk, true);
    let result = await service.applyMemoryControl({ neverAsk: false }, caller);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(service.config.neverAsk, false);
    assert.equal(service.getZeroQuestionPolicy().neverAsk, false);
    assert.equal(service.getMemoryControlState(caller).neverAsk, false);
    result = await service.applyMemoryControl({ action: 'pause', pause: ['learning', 'recall', 'prediction'], scope: 'task', ttl: 5000 }, caller);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(result.state.paused, { learning: true, recall: true, prediction: true });
    assert.equal(service.isMemoryControlPaused('learning', { type: 'task', id: 'task-1' }), true);
    const ev = await evidence(service, { sourceId: 'paused-src' });
    const blocked = await admitProvisional(service, recordInput(ev, { claim: 'This admission must wait while learning is paused.' }), caller);
    assert.equal(blocked.accepted, false);
    assert.equal(blocked.code, 'MEMORY_LEARNING_PAUSED');
    assert.equal((await service.listMemoryRecords(caller)).length, 0);
    clock.advance(5001);
    assert.equal(service.isMemoryControlPaused('learning', { type: 'task', id: 'task-1' }), false);
    const afterTtl = await admitProvisional(service, recordInput(ev, { claim: 'Learning resumes after the control TTL.' }), caller);
    assert.equal(afterTtl.accepted, true, JSON.stringify(afterTtl));
    result = await service.applyMemoryControl({ pause: 'learning', scope: 'task' }, caller);
    assert.equal(result.state.paused.learning, true);
    result = await service.applyMemoryControl({ pause: false, scope: 'task' }, caller);
    assert.equal(result.state.paused.learning, false);
    const audit = service.listMemoryControlAudit(caller);
    assert.ok(audit.some((entry) => entry.action === 'never_ask' && entry.actorRole === 'owner'));
    assert.ok(audit.some((entry) => entry.action === 'pause' && entry.outcome === 'applied'));
    assert.ok(audit.some((entry) => entry.action === 'resume'));
    assert.equal(JSON.stringify(audit).includes('This admission must wait'), false);
    const denied = await service.applyMemoryControl({ pause: 'learning', scope: 'task' }, hostCaller({ userId: 'agent', role: 'agent', taskId: 'task-1', sessionId: 's1' }));
    assert.equal(denied.ok, false);
    assert.equal(denied.code, 'MEMORY_CONTROL_FORBIDDEN');
    const other = await service.applyMemoryControl({ pause: 'learning', scope: { type: 'task', id: 'task-1' } }, otherCaller);
    assert.equal(other.ok, false);
    assert.equal(other.code, 'MEMORY_CONTROL_FORBIDDEN');
  });
});

test('AC-CAP-13-N1/N6 + AC-CAP-14-N6: correction, rollback, delete and export link the control plane to real records and never leak content', async () => {
  await withService(async ({ service, clock }) => {
    const ev = await evidence(service);
    const admitted = await admitProvisional(service, recordInput(ev, { claim: 'Original control claim alpha.' }), caller);
    assert.equal(admitted.ok, true, JSON.stringify(admitted));
    const record = admitted.record;
    clock.advance(1000);
    let result = await service.applyMemoryControl({ action: 'correct', ref: record.logicalId, content: 'Corrected control claim beta.', reason: 'natural correction' }, caller);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.record.claim, 'Corrected control claim beta.');
    const corrected = result.record;
    result = await service.applyMemoryControl({ action: 'rollback', ref: record.logicalId, versionId: record.versionId, reason: 'undo the correction' }, caller);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.applied, true);
    assert.equal(result.record.claim, 'Original control claim alpha.');
    assert.equal(result.record.version, 4);
    assert.ok(result.record.provenance.supersedes.includes(corrected.versionId));
    assert.equal((await service.getMemoryRecord(record.versionId, caller)).claim, 'Original control claim alpha.');
    const auditRollback = service.listMemoryControlAudit(caller).find((entry) => entry.action === 'rollback' && entry.outcome === 'applied');
    assert.ok(auditRollback);
    assert.equal(JSON.stringify(auditRollback).includes('Original control claim alpha'), false);
    result = await service.applyMemoryControl({ action: 'export' }, caller);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.ok(result.export || result.payload);
    const payload = result.export || result.payload;
    assert.equal(payload.formatVersion, 2);
    assert.equal(JSON.stringify(payload).includes('Original control claim alpha.'), true);
    assert.equal('memoryControls' in payload, false);
    assert.equal('memoryControlAudit' in payload, false);
    result = await service.applyMemoryControl({ action: 'delete', ref: record.logicalId, reason: 'owner asks to forget' }, caller);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.deleted, true);
    assert.equal(service.getMemoryDetail(record.logicalId, caller), undefined);
    const feed = service.getLearningFeed(caller);
    const forgotten = feed.events.find((event) => event.kind === 'forgotten' && event.logicalId === record.logicalId);
    assert.ok(forgotten, 'hard delete is represented by a contentless forgotten feed event');
    assert.equal(JSON.stringify(feed).includes('Original control claim alpha.'), false);
    assert.equal(JSON.stringify(feed).includes('Corrected control claim beta.'), false);
    result = await service.applyMemoryControl({ action: 'export' }, caller);
    const afterDelete = result.export || result.payload;
    assert.equal(JSON.stringify(afterDelete).includes('Original control claim alpha.'), false);
    assert.equal(JSON.stringify(afterDelete).includes('Corrected control claim beta.'), false);
    const audit = service.listMemoryControlAudit(caller);
    assert.ok(audit.some((entry) => entry.action === 'correct' && entry.outcome === 'applied'));
    assert.ok(audit.some((entry) => entry.action === 'delete' && entry.outcome === 'applied'));
    assert.ok(audit.some((entry) => entry.action === 'export' && entry.outcome === 'applied'));
  });
});

test('AC-CAP-13-N3/N4 + AC-CAP-14-N6: quality ops aggregate mechanism drops without pending-approval noise; expired and negative records stay visible in detail', async () => {
  await withService(async ({ service, clock }) => {
    const ev = await evidence(service);
    const rejected = await admitProvisional(service, recordInput(ev, { claim: 'Low durability noise must not enter the feed.', explicitKeep: false, sourceTrust: 0.01, expectedDecisionImpact: 0.01, verifiability: 0.01 }), caller);
    assert.equal(rejected.route, 'discarded', JSON.stringify(rejected));
    const candidate = await admitProvisional(service, recordInput(ev, { claim: 'Candidate-only noise stays aggregated.', evidenceTier: 'candidate', recordKind: 'mixed', memoryType: 'mixed' }), caller);
    assert.equal(candidate.route, 'candidate');
    const active = await admitProvisional(service, recordInput(ev, { claim: 'A provisional fact that later becomes retired.' }), caller);
    assert.equal(active.ok, true);
    clock.advance(1000);
    await service.recordVerificationEvidence({ memoryVersionId: active.record.versionId, kind: 'negative_evidence', independenceKey: 'neg-1', hardVerified: true });
    clock.advance(1000);
    const retired = await service.recordVerificationEvidence({ memoryVersionId: (await service.getMemoryRecord(active.record.logicalId, caller)).versionId, kind: 'negative_evidence', independenceKey: 'neg-2', hardVerified: true });
    assert.equal(retired.record.governance, 'retired');
    const detail = service.getMemoryDetail(active.record.logicalId, caller);
    assert.ok(detail);
    assert.equal(detail.governanceStatus, 'retired');
    assert.equal(detail.validity, 'invalidated');
    assert.notEqual(detail.lastOutcome.label, 'supported');
    const feed = service.getLearningFeed(caller);
    assert.equal(JSON.stringify(feed).includes('Low durability noise'), false);
    assert.equal(JSON.stringify(feed).includes('Candidate-only noise'), false);
    assert.ok(feed.events.some((event) => event.kind === 'demoted' || event.kind === 'retired'));
    const quality = service.getMemoryQualityOps(caller);
    assert.ok(quality.discardedAggregates.some((entry) => entry.category === 'discarded' && entry.count >= 1), JSON.stringify(quality));
    assert.ok(quality.candidateCount >= 1);
    assert.ok(quality.policyRejections.length >= 1 || quality.promotions.demoted >= 1);
    assert.equal(quality.pendingApprovals, 0);
    assert.deepEqual(quality.pendingApprovalItems, []);
    assert.equal(JSON.stringify(quality).includes('Low durability noise'), false);
    assert.equal(JSON.stringify(quality).includes('Candidate-only noise'), false);
    const otherQuality = service.getMemoryQualityOps(otherCaller);
    assert.equal(otherQuality.candidateCount, 0);
    assert.equal(otherQuality.discardedAggregates.length, 0);
    // Retention: advance past the 30-day evidence retention window, then verify no stale claim remains in views.
    clock.advance(31 * 86400000);
    await service.runRetention();
    assert.equal(service.getMemoryDetail(active.record.logicalId, caller).claim, '');
    assert.equal(JSON.stringify(service.getLearningFeed(caller)).includes('A provisional fact that later becomes retired'), false);
  });
});


test('AC-CAP-13-N2/N3: scoped pauses actually stop recall search, automatic learning transitions and prediction injection', async () => {
  await withService(async ({ service }) => {
    const remembered = await service.rememberCandidate({ kind: 'fact', content: 'Recall pause sentinel marker across the memory search index.', scope: 'task' }, caller);
    assert.equal(remembered.accepted, true, JSON.stringify(remembered));
    let search = await service.search({ query: 'Recall pause sentinel marker', scope: 'task' }, caller);
    assert.ok(search.items.length >= 1);
    let result = await service.applyMemoryControl({ pause: 'recall', scope: 'task' }, caller);
    assert.equal(result.ok, true, JSON.stringify(result));
    search = await service.search({ query: 'Recall pause sentinel marker', scope: 'task' }, caller);
    assert.equal(search.items.length, 0, 'paused recall must stop returning matches for this scope');
    const ev = await evidence(service, { sourceId: 'policy-pause' });
    const admitted = await admitProvisional(service, recordInput(ev, { claim: 'A verified fact held at provisional while learning is paused.' }), caller);
    assert.equal(admitted.ok, true, JSON.stringify(admitted));
    await service.applyMemoryControl({ pause: 'learning', scope: 'task' }, caller);
    await service.recordVerificationEvidence({ memoryVersionId: admitted.record.versionId, kind: 'verification_pass', independenceKey: 'paused-pass-1', coveragePath: 'tests/path-a', hardVerified: true });
    assert.equal((await service.getMemoryRecord(admitted.record.logicalId, caller)).evidenceTier, 'provisional');
    result = await service.applyMemoryControl({ pause: 'prediction', scope: 'task' }, caller);
    assert.equal(result.ok, true, JSON.stringify(result));
    let quota = service.getWorldInjectionQuota({ type: 'task', id: 'task-1' });
    assert.equal(quota.quota, 0);
    assert.equal(quota.suspended, true);
    result = await service.applyMemoryControl({ pause: false, scope: 'task' }, caller);
    assert.equal(result.ok, true, JSON.stringify(result));
    quota = service.getWorldInjectionQuota({ type: 'task', id: 'task-1' });
    assert.ok(quota.quota > 0);
    assert.equal(quota.suspended, false);
    search = await service.search({ query: 'Recall pause sentinel marker', scope: 'task' }, caller);
    assert.ok(search.items.length >= 1, 'resume restores recall');
  });
});


test('AC-CAP-13-N1/N4: conflicts, negative outcomes and use/credit methods stay visible in detail; conflict changes are feed events', async () => {
  await withService(async ({ service, clock }) => {
    const ev = await evidence(service, { sourceId: 'conflict-src' });
    const first = await admitProvisional(service, recordInput(ev, { claim: 'Prefer Chinese for replies.', memoryType: 'preference', authorityClass: 'user_preference' }), caller);
    const second = await admitProvisional(service, recordInput(ev, { claim: 'Prefer English for replies.', memoryType: 'preference', authorityClass: 'user_preference' }), caller);
    assert.equal(first.ok && second.ok, true);
    const tie = service.adjudicateConflict({ type: 'normative', scope: 'task', claims: [
      { ref: first.record.versionId, claim: first.record.claim, authorityClass: 'user_preference' },
      { ref: second.record.versionId, claim: second.record.claim, authorityClass: 'user_preference', assertedAt: '2026-03-02T00:00:00.000Z' },
    ] }, caller);
    assert.equal(tie.adjudication.outcome, 'tie', JSON.stringify(tie));
    const detail = service.getMemoryDetail(first.record.logicalId, caller);
    assert.equal(detail.governanceStatus, 'disputed');
    assert.equal(detail.conflicts.length >= 1, true);
    assert.equal(detail.conflicts[0].id, tie.conflictCase.id);
    assert.ok(detail.whatWouldOverturnIt.some((item) => item.kind.startsWith('conflict_resolution')));
    assert.ok(service.getLearningFeed(caller).events.some((event) => event.logicalId === first.record.logicalId && event.kind === 'demoted'));
    const currentSecond = await service.getMemoryRecord(second.record.logicalId, caller);
    const receipt = service.recordRecallReceipt({ surface: 'memory_search', taskId: caller.taskId, sessionId: caller.sessionId, turn: 4, query: 'conflict', injected: [{ logicalId: currentSecond.logicalId, versionId: currentSecond.versionId, recordKind: 'commitment', rank: 1, score: 0.5, tokens: 31, region: 'card', renderedChars: 90 }] });
    const use = service.recordMemoryUse({ recallEventId: receipt.recallEventId, useKind: 'applied', anchorRef: 'tool:test', reporter: 'tool' });
    assert.equal(use.recorded, true, JSON.stringify(use));
    const attribution = service.recordRecallAttribution({ recallEventId: receipt.recallEventId, logicalId: currentSecond.logicalId, versionId: currentSecond.versionId, contentTruth: 'verified_true', effect: { design: 'hard_verification', estimand: 'inclusion', method: 'hard-check' }, verification: { passed: true, independent: true, source: 'hard_verification', ref: 'ver-1' }, outcomeClass: 'verified_success', outcomeRef: 'out-1' });
    assert.equal(attribution.effectLabel, 'supported', JSON.stringify(attribution));
    const settlement = service.settleOutcomeCredit({ outcomeRef: 'out-1', taskId: caller.taskId, outcomeClass: 'verified_success', hardVerifiedSuccess: true });
    assert.equal(settlement.credits.length >= 1, true, JSON.stringify(settlement));
    const secondDetail = service.getMemoryDetail(second.record.logicalId, caller);
    assert.equal(secondDetail.lastOutcome.label, 'supported');
    assert.equal(secondDetail.lastOutcome.method, 'evidential-hard-verification');
    assert.ok(secondDetail.lastOutcome.confidence >= 0);
    assert.ok(secondDetail.uses.length >= 1);
    assert.ok(secondDetail.credits.length >= 1);
    assert.ok(secondDetail.useCreditMethod.creditMethods.includes(secondDetail.credits[0].method));
    assert.equal(secondDetail.useCreditMethod.posteriorMethod, 'dirichlet-4class');
  });
});

