import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryLedger } from '../dist/ledger.js';
import { MemoryService } from '../dist/service.js';
import { resolveMemoryConfig } from '../dist/contracts.js';
import { cleanupHome, makeTempHome, mountMemory, withEnv, admitProvisional, hostCaller } from '../test-support/harness.mjs';

const DAY = 86_400_000;
const T0 = '2026-03-01T00:00:00.000Z';
const caller = hostCaller({ userId: 'owner', sessionId: 's1', projectId: 'proj-1', taskId: 'task-1', cwd: '/tmp/demo' });
const otherCaller = hostCaller({ userId: 'other', sessionId: 's-other', projectId: 'proj-other', taskId: 'task-other', cwd: '/tmp/other' });

function manualClock(startIso) {
  let current = Date.parse(startIso);
  return {
    now() { return new Date(current); },
    advance(ms) { current += ms; },
  };
}

async function withRecordService(config, fn, startIso = T0, runtimeOptions = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-records-'));
  const ledger = new MemoryLedger(join(dir, 'memory.sqlite'));
  const clock = manualClock(startIso);
  const service = new MemoryService(ledger, resolveMemoryConfig(config), { clock: clock.now, ...runtimeOptions });
  try {
    await fn({ service, clock, ledger, dir });
  } finally {
    try { ledger.close(); } catch { /* already closed */ }
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* OS cleanup */ }
  }
}

async function ingestEvidence(service, options = {}) {
  const result = await service.ingestEnvelope({
    schemaVersion: 1,
    sourceKind: 'local_file',
    sourceId: options.sourceId ?? 'source-1',
    sourceLocator: options.sourceLocator ?? '/workspace/spec.md',
    sourceTrust: options.sourceTrust ?? 'host_verified',
    scope: options.scope ?? 'task',
    chunks: [{
      content: options.content ?? 'Spec source evidence: cursor tokens stay stable across pages.',
      locator: options.locator ?? '/workspace/spec.md#L1',
      language: 'en',
    }],
  }, options.caller ?? caller);
  assert.equal(result.ok, true, JSON.stringify(result));
  const envelope = result.envelope;
  return {
    envelope,
    evidenceId: envelope.evidenceIds[0],
    ref: {
      evidenceId: envelope.evidenceIds[0],
      locator: envelope.blocks[0].locator,
      relation: 'supports',
      independenceKey: options.independenceKey ?? 'task-1:spec:1',
    },
  };
}

function recordInput(evidence, overrides = {}) {
  return {
    claim: 'Pagination uses a stable cursor token across pages.',
    memoryType: 'fact',
    scope: 'task',
    context: {
      taskGoal: 'Make pagination deterministic',
      situation: 'While fixing repeated rows on page transitions',
      trigger: 'A failing pagination integration test',
      beforeState: 'Offset pagination skipped rows',
      action: 'Switched to a stable cursor token',
      outcome: 'Integration test passes on consecutive pages',
    },
    applicability: {
      conditions: ['List endpoints paginated with cursors'],
      exceptions: ['One-shot arrays without pagination'],
      counterexamples: ['Offset-only legacy export endpoint'],
      validFrom: '2026-01-01T00:00:00.000Z',
      validTo: '2028-01-01T00:00:00.000Z',
    },
    evidenceRefs: [evidence.ref],
    verificationRefs: ['verification:pagination-it'],
    outcomeRefs: ['outcome:pagination-it'],
    confidenceInterval: { low: 0.7, high: 0.9, n: 3, method: 'wilson' },
    episodeRef: 'episode:pagination-fix',
    goalSpecRef: 'goal:pagination-v1',
    pinned: true,
    normativePriority: 80,
    authorityClass: 'user_preference',
    epistemicStatus: 'reported',
    actor: 'user',
    generatorVersion: 'dsh-copilot-memory/records-1',
    policyVersion: 'memory-record-policy/v1',
    sensitivity: 'private',
    language: 'en',
    retentionPolicy: 'evidence-30d',
    evidenceTier: 'provisional',
    explicitKeep: true,
    ...overrides,
  };
}

test('context MemoryRecord is versioned, context-rich and readable as a frozen MemoryUnitView', async () => {
  await withRecordService({}, async ({ service }) => {
    const evidence = await ingestEvidence(service);
    const input = recordInput(evidence);
    const admitted = await admitProvisional(service, input, caller);
    assert.equal(admitted.ok, true, JSON.stringify(admitted));
    assert.equal(admitted.accepted, true);
    assert.equal(admitted.route, 'record');
    const record = admitted.record;
    assert.ok(record.logicalId);
    assert.ok(record.versionId);
    assert.match(record.versionId, /^mver_/u);
    assert.equal(record.recordKind, 'commitment');
    assert.equal(record.memoryType, 'fact');
    assert.equal(record.claim, input.claim);
    assert.deepEqual(record.scope, { type: 'task', id: 'task-1' });
    assert.deepEqual(record.context, input.context);
    assert.deepEqual(record.applicability, input.applicability);
    assert.deepEqual(record.evidenceRefs, input.evidenceRefs);
    assert.deepEqual(record.verificationRefs, input.verificationRefs);
    assert.deepEqual(record.outcomeRefs, input.outcomeRefs);
    assert.deepEqual(record.confidenceInterval, input.confidenceInterval);
    assert.equal(record.episodeRef, input.episodeRef);
    assert.equal(record.goalSpecRef, input.goalSpecRef);
    assert.equal(record.pinned, true);
    assert.equal(record.normativePriority, 80);
    assert.equal(record.authorityClass, 'user_preference');
    assert.equal(record.epistemicStatus, 'reported');
    assert.equal(record.evidenceTier, 'provisional');
    assert.equal(record.governance, 'active');
    assert.equal(record.validity, 'current');
    assert.equal(record.recallEligible, true);
    assert.equal(record.sensitivity, 'private');
    assert.equal(record.language, 'en');
    assert.equal(record.retentionPolicy, 'evidence-30d');
    assert.equal(record.provenance.actor, 'policy_engine', 'the returned provisional version is written by the policy engine');
    assert.equal(typeof record.provenance.generatorVersion, 'string');
    assert.equal(typeof record.provenance.policyVersion, 'string');
    assert.equal(record.provenance.createdAt, new Date(T0).toISOString());
    assert.equal(record.provenance.supersedes.length, 1, 'promotion supersedes the candidate version');
    assert.deepEqual(record.provenance.mergedFrom, []);

    assert.deepEqual(await service.getMemoryRecord(record.logicalId, caller), record);
    assert.deepEqual(await service.getMemoryRecord(record.versionId, caller), record);
    assert.deepEqual(await service.listMemoryRecords(caller), [record]);
    assert.equal(await service.getMemoryRecord(record.logicalId, otherCaller), undefined);
    assert.deepEqual(await service.listMemoryRecords(otherCaller), []);

    const view = await service.getMemoryUnitView(record.logicalId, caller);
    assert.ok(view);
    assert.equal(view.logicalId, record.logicalId);
    assert.equal(view.versionId, record.versionId);
    assert.equal(view.kind, 'commitment');
    assert.equal(view.claim, record.claim);
    assert.ok(view.title.length > 0);
    assert.match(view.contextSummary, /Make pagination deterministic/u);
    assert.deepEqual(view.scope, { type: 'task', id: 'task-1' });
    assert.deepEqual(view.applicability, record.applicability);
    assert.equal(view.evidenceTier, 'provisional');
    assert.equal(view.governance, 'active');
    assert.equal(view.validity, 'current');
    assert.equal(view.whyRememberedRef, 'memory://' + record.logicalId + '/versions/' + record.versionId + '#why');
    assert.deepEqual(view.lastOutcome, { label: 'outcome:pagination-it', ref: 'outcome:pagination-it' });
    assert.equal(view.versionHistoryRefs.length, 2, 'candidate + promoted policy version');
    assert.ok(view.versionHistoryRefs.includes(record.versionId));
    assert.equal(Object.isFrozen(view), true);
    assert.equal(Object.isFrozen(view.applicability), true);
    assert.deepEqual(await service.listMemoryUnitViews(caller), [view]);
    assert.deepEqual(await service.listMemoryUnitViews(otherCaller), []);
    assert.equal(await service.getMemoryUnitView(record.logicalId, otherCaller), undefined);
  });
});

test('revision and merge create immutable versions while old references still resolve', async () => {
  await withRecordService({}, async ({ service, clock }) => {
    const firstEvidence = await ingestEvidence(service, { sourceId: 'source-rev', independenceKey: 'rev:1' });
    const first = (await admitProvisional(service, recordInput(firstEvidence), caller)).record;
    clock.advance(1000);
    const revisedResult = await service.reviseMemoryRecord({
      logicalId: first.logicalId,
      claim: 'Pagination uses an opaque cursor token and must reset after filters change.',
      outcomeRefs: ['outcome:pagination-filter-reset'],
      actor: 'agent',
    }, caller);
    assert.equal(revisedResult.ok, true, JSON.stringify(revisedResult));
    assert.equal(revisedResult.accepted, true);
    assert.equal(revisedResult.route, 'record');
    const revised = revisedResult.record;
    assert.equal(revised.logicalId, first.logicalId);
    assert.notEqual(revised.versionId, first.versionId);
    assert.match(revised.versionId, /^mver_/u);
    assert.equal(revised.claim, 'Pagination uses an opaque cursor token and must reset after filters change.');
    assert.deepEqual(revised.context, first.context);
    assert.deepEqual(revised.evidenceRefs, first.evidenceRefs);
    assert.equal(revised.pinned, true);
    assert.equal(revised.provenance.createdAt, new Date(Date.parse(T0) + 1000).toISOString());
    assert.deepEqual(revised.provenance.supersedes, [first.versionId]);
    assert.deepEqual(revised.provenance.mergedFrom, []);

    const oldRead = await service.getMemoryRecord(first.versionId, caller);
    assert.equal(oldRead.versionId, first.versionId);
    assert.equal(oldRead.claim, first.claim);
    assert.equal(oldRead.provenance.supersedes.length, 1, 'the promoted baseline itself supersedes its candidate');
    assert.equal((await service.getMemoryRecord(first.logicalId, caller)).versionId, revised.versionId);
    assert.equal((await service.getMemoryRecord(first.logicalId, caller, { versionId: first.versionId })).claim, first.claim);
    assert.equal((await service.getMemoryUnitView(first.versionId, caller)).versionId, first.versionId);
    const latestView = await service.getMemoryUnitView(first.logicalId, caller);
    assert.equal(latestView.versionId, revised.versionId);
    assert.equal(latestView.versionHistoryRefs.length, 3, 'candidate + promoted policy version + revised version');
    assert.ok(latestView.versionHistoryRefs.includes(first.versionId));
    assert.ok(latestView.versionHistoryRefs.includes(revised.versionId));
    assert.deepEqual(latestView.lastOutcome, { label: 'outcome:pagination-filter-reset', ref: 'outcome:pagination-filter-reset' });
    assert.equal((await service.listMemoryRecords(caller)).length, 1);
    const history = await service.listMemoryRecords(caller, { includeHistory: true });
    assert.equal(history.length, 3, 'candidate, promoted and revised versions remain immutable');
    assert.ok(history.map((entry) => entry.versionId).includes(first.versionId));
    assert.ok(history.map((entry) => entry.versionId).includes(revised.versionId));

    const secondEvidence = await ingestEvidence(service, { sourceId: 'source-merge', independenceKey: 'merge:2' });
    const second = (await admitProvisional(service, recordInput(secondEvidence, {
      claim: 'Filter changes reset pagination to the first page.',
      context: { ...recordInput(secondEvidence).context, action: 'Reset pagination after changing filters' },
    }), caller)).record;
    clock.advance(1000);
    const mergedResult = await service.mergeMemoryRecords({
      sourceRefs: [revised.versionId, second.versionId],
      claim: 'Cursor pagination and filter-reset behavior are both required for deterministic lists.',
      actor: 'user',
    }, caller);
    assert.equal(mergedResult.ok, true, JSON.stringify(mergedResult));
    assert.equal(mergedResult.route, 'record');
    const merged = mergedResult.record;
    assert.ok(merged.logicalId && merged.logicalId !== first.logicalId && merged.logicalId !== second.logicalId);
    assert.ok(merged.versionId);
    assert.deepEqual(merged.provenance.mergedFrom, [revised.versionId, second.versionId]);
    assert.equal(merged.evidenceRefs.length, 2);
    assert.ok(merged.applicability.conditions.includes('List endpoints paginated with cursors'));
    assert.ok(merged.applicability.conditions.includes('List endpoints paginated with cursors'));
    assert.equal((await service.getMemoryRecord(first.versionId, caller)).claim, first.claim);
    assert.equal((await service.getMemoryRecord(second.versionId, caller)).claim, second.claim);
    assert.equal((await service.getMemoryRecord(merged.versionId, caller)).versionId, merged.versionId);
    assert.ok((await service.listMemoryRecords(caller)).some((entry) => entry.logicalId === merged.logicalId));
  });
});

test('recordKind maps deterministically and unknown or mixed types remain unclassified candidates', async () => {
  await withRecordService({}, async ({ service }) => {
    const evidence = await ingestEvidence(service, { sourceId: 'source-map' });
    const cases = [
      ['fact', 'commitment'], ['decision', 'commitment'], ['preference', 'commitment'], ['constraint', 'commitment'],
      ['procedure', 'rule'], ['rule', 'rule'], ['hypothesis', 'rule'], ['prediction', 'prediction'],
    ];
    const records = [];
    for (const [memoryType, recordKind] of cases) {
      const admitted = await admitProvisional(service, recordInput(evidence, {
        claim: 'Mapped ' + memoryType + ' record preserves its semantic type.', memoryType, explicitKeep: true,
      }), caller);
      assert.equal(admitted.ok, true, JSON.stringify(admitted));
      assert.equal(admitted.route, 'record', memoryType);
      assert.equal(admitted.record.recordKind, recordKind, memoryType);
      assert.equal(admitted.record.memoryType, memoryType);
      records.push(admitted.record);
    }
    const unknown = await admitProvisional(service, recordInput(evidence, {
      claim: 'Mixed-type claim must not be forced into a typed record.', memoryType: 'mixed', evidenceTier: 'provisional', explicitKeep: true,
    }), caller);
    assert.equal(unknown.ok, true, JSON.stringify(unknown));
    assert.equal(unknown.route, 'candidate');
    assert.equal(unknown.record.recordKind, null);
    assert.equal(unknown.record.evidenceTier, 'candidate', 'unclassified candidates cannot skip the evidence ladder');
    assert.equal(unknown.record.recallEligible, false);
    assert.deepEqual(unknown.candidate, unknown.record);
    const mismatch = await admitProvisional(service, recordInput(evidence, {
      claim: 'Fact type with a mismatched rule kind remains a candidate.', memoryType: 'fact', recordKind: 'rule', explicitKeep: true,
    }), caller);
    assert.equal(mismatch.route, 'candidate');
    assert.equal(mismatch.record.recordKind, null);
    const candidateView = await service.getMemoryUnitView(unknown.record.logicalId, caller);
    assert.equal(candidateView.kind, 'candidate');
    assert.equal(candidateView.recordKind, null);
    const before = (await service.listMemoryRecords(caller, { includeHistory: true })).length;
    for (const memoryType of ['reflection', 'observation', 'page', 'profile']) {
      const rejected = await admitProvisional(service, recordInput(evidence, {
        claim: 'A derived ' + memoryType + ' value is not a long-term MemoryRecord.', memoryType, explicitKeep: true,
      }), caller);
      assert.equal(rejected.ok, false);
      assert.equal(rejected.code, 'MEMORY_DERIVED_VIEW_NOT_RECORD');
      assert.equal(rejected.record, undefined);
    }
    assert.equal((await service.listMemoryRecords(caller, { includeHistory: true })).length, before);
    assert.equal(records.length, cases.length);
    const mixedMerge = await service.mergeMemoryRecords({
      sourceRefs: [records[0].versionId, records[4].versionId],
      claim: 'Merging a fact and a procedure cannot choose a record kind.',
    }, caller);
    assert.equal(mixedMerge.ok, true, JSON.stringify(mixedMerge));
    assert.equal(mixedMerge.route, 'candidate');
    assert.equal(mixedMerge.record.recordKind, null);
    assert.equal(mixedMerge.record.evidenceTier, 'candidate');
    assert.deepEqual(mixedMerge.record.provenance.mergedFrom, [records[0].versionId, records[4].versionId]);
  });
});

test('secret and PII; policies block or redact with contentless scoped audit', async () => {
  const rawSecret = 'sk-' + 'A'.repeat(24);
  const rawPiiEmail = 'alice@example.com';
  await withRecordService({}, async ({ service }) => {
    const evidence = await ingestEvidence(service, { sourceId: 'source-privacy-block' });
    const blockedSecret = await admitProvisional(service, recordInput(evidence, {
      claim: 'Use ' + rawSecret + ' to authenticate.', explicitKeep: true,
    }), caller);
    assert.equal(blockedSecret.ok, false);
    assert.equal(blockedSecret.accepted, false);
    assert.equal(blockedSecret.code, 'MEMORY_CONTENT_BLOCKED');
    assert.equal(blockedSecret.record, undefined);
    assert.equal(blockedSecret.audit.event, 'blocked');
    assert.equal(blockedSecret.audit.category, 'secret');
    assert.ok(blockedSecret.audit.matchCount >= 1);
    assert.ok(!JSON.stringify(blockedSecret.audit).includes(rawSecret));
    const blockedPii = await admitProvisional(service, recordInput(evidence, {
      claim: 'Contact ' + rawPiiEmail + ' for access.', explicitKeep: true,
    }), caller);
    assert.equal(blockedPii.ok, false);
    assert.equal(blockedPii.code, 'MEMORY_CONTENT_BLOCKED');
    assert.equal(blockedPii.audit.category, 'pii');
    const blockedSensitivity = await admitProvisional(service, recordInput(evidence, {
      claim: 'A plain statement marked secret sensitivity is never stored.', sensitivity: 'secret', explicitKeep: true,
    }), caller);
    assert.equal(blockedSensitivity.ok, false);
    assert.equal(blockedSensitivity.code, 'MEMORY_CONTENT_BLOCKED');
    assert.equal(blockedSensitivity.audit.category, 'secret');
    assert.deepEqual(await service.listMemoryRecords(caller), []);
    const audits = await service.listMemoryRecordPrivacyAudit(caller);
    assert.equal(audits.length, 3);
    assert.ok(audits.some((entry) => entry.category === 'secret' && entry.event === 'blocked'));
    assert.ok(audits.some((entry) => entry.category === 'pii' && entry.event === 'blocked'));
    assert.ok(!JSON.stringify(audits).includes(rawSecret));
    assert.ok(!JSON.stringify(audits).includes(rawPiiEmail));
    assert.deepEqual(await service.listMemoryRecordPrivacyAudit(otherCaller), []);
    assert.ok(!JSON.stringify(await service.exportMemories()).includes(rawSecret));
  });

  const rawSecretRedact = 'sk-' + 'B'.repeat(24);
  const rawApiKey = 'api_key=PLAINTEXTTOKEN12345';
  await withRecordService({ contentPolicy: { secrets: 'redact', pii: 'redact' } }, async ({ service }) => {
    const evidence = await ingestEvidence(service, { sourceId: 'source-privacy-redact' });
    const base = recordInput(evidence);
    const rawClaim = 'Email alice@example.com or call 13800138000; use ' + rawSecretRedact + ' and ' + rawApiKey + '.';
    const admitted = await admitProvisional(service, {
      ...base,
      claim: rawClaim,
      context: { ...base.context, situation: 'Contact alice@example.com or 13800138000 for pagination details' },
      applicability: { ...base.applicability, conditions: ['Notify bob@example.org when pagination changes'] },
      evidenceRefs: [{ ...evidence.ref, locator: '/tmp/alice@example.com/spec.md#L1' }],
    }, caller);
    assert.equal(admitted.ok, true, JSON.stringify(admitted));
    assert.equal(admitted.route, 'record');
    const record = admitted.record;
    for (const raw of [rawSecretRedact, rawApiKey, 'alice@example.com', '13800138000', 'bob@example.org']) {
      assert.ok(!JSON.stringify(record).includes(raw), 'raw privacy value must not survive: ' + raw);
    }
    assert.match(record.claim, /\[REDACTED_SECRET\]/u);
    assert.match(record.claim, /\[REDACTED_PII\]/u);
    assert.match(record.context.situation, /\[REDACTED_PII\]/u);
    assert.match(record.applicability.conditions[0], /\[REDACTED_PII\]/u);
    assert.match(record.evidenceRefs[0].locator, /\[REDACTED_PII\]/u);
    assert.equal(record.redactionState, 'redacted');
    const audit = admitted.audit;
    assert.equal(audit.event, 'redacted');
    assert.equal(audit.category, 'both');
    assert.equal(audit.recordRef, record.logicalId);
    assert.ok(audit.matchCount >= 5);
    assert.ok(audit.fieldPaths.includes('$.claim'));
    assert.ok(audit.fieldPaths.includes('$.context.situation'));
    for (const raw of [rawSecretRedact, rawApiKey, 'alice@example.com', '13800138000', 'bob@example.org']) {
      assert.ok(!JSON.stringify(audit).includes(raw));
    }
    assert.equal((await service.getMemoryRecord(record.logicalId, caller)).claim, record.claim);
    const auditList = await service.listMemoryRecordPrivacyAudit(caller);
    assert.ok(auditList.some((entry) => entry.id === audit.id && entry.event === 'redacted'));
    assert.deepEqual(await service.listMemoryRecordPrivacyAudit(otherCaller), []);
    const exportedJson = JSON.stringify(await service.exportMemories());
    for (const raw of [rawSecretRedact, rawApiKey, 'alice@example.com', '13800138000', 'bob@example.org']) {
      assert.ok(!exportedJson.includes(raw));
    }
  });
});

test('system-generated phone-shaped UUID evidence ids are identifiers, not PII', async () => {
  // host.newId('ev') yields `ev_` + crypto.randomUUID(). A UUID is hex, so its last group can hold
  // eleven digits shaped like a mainland mobile number (here 13800138000 inside ...-13800138000a).
  // The UUID is a system identifier, not user prose, and must never trigger the PII content policy.
  const phoneShapedUuid = '550e8400-e29b-41d4-a716-13800138000a';
  let next = 0;
  const idGenerator = (prefix = 'id') => {
    if (prefix === 'ev') return phoneShapedUuid;
    next += 1;
    return '00000000-0000-4000-8000-' + next.toString(16).padStart(12, '0');
  };
  await withRecordService({}, async ({ service }) => {
    const evidence = await ingestEvidence(service, { sourceId: 'source-phone-shaped-evidence-id' });
    assert.equal(evidence.evidenceId, 'ev_' + phoneShapedUuid);
    const base = recordInput(evidence, {
      evidenceRefs: [{ evidenceId: evidence.evidenceId, locator: evidence.ref.locator, relation: 'supports' }],
    });
    const admitted = await admitProvisional(service, base, caller);
    assert.equal(admitted.ok, true, JSON.stringify(admitted));
    assert.equal(admitted.accepted, true, JSON.stringify(admitted));
    assert.equal(admitted.record.evidenceRefs[0].evidenceId, evidence.evidenceId);
    assert.equal(admitted.record.evidenceRefs[0].independenceKey, evidence.evidenceId, 'the defaulted key embeds the same UUID');
    assert.equal(admitted.record.redactionState, 'none');
    assert.equal(admitted.audit, undefined);
    assert.equal((await service.listMemoryRecordPrivacyAudit(caller)).length, 0);

    // Revision re-scans the persisted evidence refs, including their defaulted independence key.
    const revised = await service.reviseMemoryRecord({ logicalId: admitted.record.logicalId, claim: 'Pagination uses a stable cursor token.' }, caller);
    assert.equal(revised.ok, true, JSON.stringify(revised));
    assert.equal(revised.record.evidenceRefs[0].evidenceId, evidence.evidenceId);
    assert.equal(revised.record.redactionState, 'none');
  }, T0, { idGenerator });
});

test('real mainland mobile numbers in user text stay PII and are blocked next to a UUID', async () => {
  await withRecordService({}, async ({ service }) => {
    const evidence = await ingestEvidence(service, { sourceId: 'source-real-mobile-block' });
    const claims = [
      'Call 13800138000 about the pagination rollout.',
      'Reference 550e8400-e29b-41d4-a716-13800138000a and call +86 13912345678.',
    ];
    for (const claim of claims) {
      const blocked = await admitProvisional(service, recordInput(evidence, { claim }), caller);
      assert.equal(blocked.ok, false, JSON.stringify(blocked));
      assert.equal(blocked.accepted, false);
      assert.equal(blocked.code, 'MEMORY_CONTENT_BLOCKED');
      assert.equal(blocked.audit.event, 'blocked');
      assert.equal(blocked.audit.category, 'pii');
      assert.ok(blocked.audit.fieldPaths.includes('$.claim'), JSON.stringify(blocked.audit));
    }
    assert.deepEqual(await service.listMemoryRecords(caller), []);
  });
});

test('apply host config exposes contentPolicy redaction through ctx.copilotMemory', async () => {
  const home = makeTempHome('dsh-memory-records-host-');
  const restore = withEnv(home);
  const mounted = await mountMemory({ config: { contentPolicy: { secrets: 'redact', pii: 'block' } } });
  try {
    const { service } = mounted;
    const evidence = await ingestEvidence(service, { sourceId: 'source-host' });
    const redacted = await admitProvisional(service, recordInput(evidence, {
      claim: 'Host policy redacts token ' + 'ghp_' + 'C'.repeat(24) + ' during admission.', explicitKeep: true,
    }), caller);
    assert.equal(redacted.ok, true, JSON.stringify(redacted));
    assert.match(redacted.record.claim, /\[REDACTED_SECRET\]/u);
    assert.ok(!redacted.record.claim.includes('ghp_' + 'C'.repeat(24)));
    const piiBlocked = await admitProvisional(service, recordInput(evidence, {
      claim: 'Reach alice@example.com through host policy.', explicitKeep: true,
    }), caller);
    assert.equal(piiBlocked.ok, false);
    assert.equal(piiBlocked.code, 'MEMORY_CONTENT_BLOCKED');
    assert.equal(piiBlocked.audit.event, 'blocked');
    assert.equal((await service.listMemoryRecords(caller)).length, 1);
  } finally {
    await mounted.dispose();
    restore();
    cleanupHome(home);
  }
});

test('retention caps record TTL at source evidence lifetime, preserves sensitivity and sweeps expired content', async () => {
  await withRecordService({ evidenceRetentionDays: 30 }, async ({ service, clock }) => {
    const evidence = await ingestEvidence(service, { sourceId: 'source-ttl' });
    const start = Date.parse(T0);
    const sourceLimit = new Date(start + 30 * DAY).toISOString();
    const candidate = await admitProvisional(service, recordInput(evidence, {
      claim: 'Candidate pagination hint expires after fourteen days.', sensitivity: 'private',
      evidenceTier: 'candidate', retentionPolicy: 'candidate-14d', explicitKeep: true,
    }), caller);
    assert.equal(candidate.ok, true, JSON.stringify(candidate));
    assert.equal(candidate.record.sensitivity, 'private');
    assert.equal(candidate.record.retentionPolicy, 'candidate-14d');
    assert.equal(candidate.record.retentionStatus, 'active');
    assert.equal(candidate.record.expiresAt, new Date(start + 14 * DAY).toISOString());
    assert.equal(candidate.record.sourceEvidenceExpiresAt, sourceLimit);
    assert.ok(candidate.record.expiresAt <= candidate.record.sourceEvidenceExpiresAt, 'record TTL must not outlive source evidence');
    const provisional = await admitProvisional(service, recordInput(evidence, {
      claim: 'Provisional indefinite record is still bounded by its source evidence.', evidenceTier: 'provisional',
      retentionPolicy: 'indefinite', explicitKeep: true,
    }), caller);
    assert.equal(provisional.ok, true, JSON.stringify(provisional));
    assert.equal(provisional.record.expiresAt, sourceLimit, 'even indefinite retention is capped by newer source TTL');
    assert.equal(provisional.record.sourceEvidenceExpiresAt, sourceLimit);
    assert.ok(provisional.record.expiresAt <= sourceLimit);
    assert.equal(provisional.record.recallEligible, true);
    clock.advance(14 * DAY + 1000);
    const at14 = await service.runRetention();
    assert.equal(at14.expiredMemoryRecordCount, 1);
    assert.equal(at14.expiredMemoryRecordVersionCount, 1);
    const expiredCandidate = await service.getMemoryRecord(candidate.record.logicalId, caller);
    assert.ok(expiredCandidate, 'expired versions keep metadata for audit');
    assert.equal(expiredCandidate.validity, 'expired');
    assert.equal(expiredCandidate.retentionStatus, 'expired');
    assert.equal(expiredCandidate.claim, '');
    assert.equal(expiredCandidate.context.taskGoal, '');
    assert.equal(expiredCandidate.recallEligible, false);
    assert.equal(expiredCandidate.provenance.createdAt, T0);
    const liveProvisional = await service.getMemoryRecord(provisional.record.logicalId, caller);
    assert.equal(liveProvisional.validity, 'current');
    assert.equal(liveProvisional.claim, provisional.record.claim);
    clock.advance(30 * DAY - 14 * DAY - 1000);
    const at30 = await service.runRetention();
    assert.equal(at30.expiredMemoryRecordCount, 1);
    assert.equal(at30.expiredMemoryRecordVersionCount, 2);
    const expiredProvisional = await service.getMemoryRecord(provisional.record.logicalId, caller);
    assert.equal(expiredProvisional.validity, 'expired');
    assert.equal(expiredProvisional.retentionStatus, 'expired');
    assert.equal(expiredProvisional.claim, '');
    const repeated = await service.runRetention();
    assert.equal(repeated.expiredMemoryRecordCount, 0);
    assert.equal(repeated.expiredMemoryRecordVersionCount, 0);
  });
});

test('v2 export, fresh import, scope isolation, hard delete and export-copy rewrite close over records', async () => {
  await withRecordService({}, async ({ service, clock }) => {
    const evidence = await ingestEvidence(service, { sourceId: 'source-export' });
    const first = (await admitProvisional(service, recordInput(evidence, {
      claim: 'Original exportable pagination fact.', evidenceTier: 'provisional', retentionPolicy: 'indefinite',
    }), caller)).record;
    clock.advance(1000);
    const revised = (await service.reviseMemoryRecord({ logicalId: first.logicalId, claim: 'Revised exportable pagination fact.', actor: 'agent' }, caller)).record;
    await admitProvisional(service, { claim: 'Export task started.', memoryType: 'fact', scope: 'task', explicitKeep: true }, caller);
    assert.ok((await service.listTaskStates(caller)).length === 1);
    assert.equal(await service.getMemoryRecord(first.logicalId, otherCaller), undefined);
    assert.equal(await service.getMemoryUnitView(first.logicalId, otherCaller), undefined);
    assert.deepEqual(await service.listMemoryRecords(otherCaller), []);
    assert.deepEqual(await service.listMemoryUnitViews(otherCaller), []);
    const deniedDelete = await service.forgetMemoryRecord(first.logicalId, 'cross scope', otherCaller, 'task');
    assert.equal(deniedDelete.ok, false);
    assert.equal(deniedDelete.code, 'MEMORY_NOT_FOUND');
    assert.ok(await service.getMemoryRecord(first.logicalId, caller));
    const blockedEnvelope = await service.forgetEnvelope(evidence.envelope.id, caller);
    assert.equal(blockedEnvelope.ok, false);
    assert.equal(blockedEnvelope.code, 'MEMORY_CONFLICT');
    assert.ok(blockedEnvelope.referencedEvidenceCount >= 1);
    const copy = await service.createExport();
    assert.equal(copy.schemaVersion, 10);
    assert.equal(copy.payload.formatVersion, 2);
    assert.equal(copy.payload.memoryRecords.length, 3);
    assert.equal(copy.payload.summary.memoryRecords, 3);
    const exported = await service.exportMemories();
    assert.equal(exported.formatVersion, 2);
    assert.equal(exported.schemaVersion, 10);
    assert.equal(exported.memoryRecords.length, 3);
    assert.deepEqual(exported.memoryRecords.map((entry) => entry.versionId).slice(-2), [first.versionId, revised.versionId]);
    assert.equal(Object.hasOwn(exported, 'taskStates'), false, 'ephemeral TaskState is not exported');
    assert.equal(Object.hasOwn(exported, 'memoryUnitViews'), false, 'derived views are not exported');
    assert.equal(JSON.stringify(exported).includes('Export task started'), false);
    await withRecordService({}, async ({ service: fresh }) => {
      const imported = await fresh.importMemories(exported);
      assert.equal(imported.ok, true, JSON.stringify(imported.errors));
      assert.equal(imported.imported.memoryRecords, 3);
      assert.equal(imported.schemaVersion, 10);
      assert.equal(imported.sourceSchemaVersion, 10);
      const oldImported = await fresh.getMemoryRecord(first.versionId, caller);
      assert.equal(oldImported.claim, first.claim);
      assert.equal(oldImported.provenance.supersedes.length, 1, 'the promoted baseline supersedes its candidate version');
      const latestImported = await fresh.getMemoryRecord(first.logicalId, caller);
      assert.equal(latestImported.versionId, revised.versionId);
      assert.equal(latestImported.claim, revised.claim);
      assert.deepEqual(latestImported.provenance.supersedes, [first.versionId]);
      const importedView = await fresh.getMemoryUnitView(first.logicalId, caller);
      assert.equal(importedView.versionHistoryRefs.length, 3);
      assert.ok(importedView.versionHistoryRefs.includes(first.versionId));
      assert.ok(importedView.versionHistoryRefs.includes(revised.versionId));
      assert.equal((await fresh.listMemoryRecords(caller, { includeHistory: true })).length, 3);
      assert.deepEqual(await fresh.listTaskStates(caller), []);
      const tampered = structuredClone(exported);
      tampered.memoryRecords[0].provenance.supersedes = ['mver_missing'];
      const invalid = await fresh.importMemories(tampered);
      assert.equal(invalid.ok, false);
      assert.ok(invalid.errors.some((error) => error.code === 'dangling-version-reference' || error.code === 'duplicate-id'));
    });
    const deleted = await service.forgetMemoryRecord(first.versionId, 'user requested hard delete', caller, 'task');
    assert.equal(deleted.ok, true, JSON.stringify(deleted));
    assert.equal(deleted.deleted, true);
    assert.deepEqual(deleted.counts, { records: 1, versions: 3, entityMentions: 2, entities: 2, policyDecisions: 1, promotionEvidence: 1 });
    assert.equal(await service.getMemoryRecord(first.logicalId, caller), undefined);
    assert.equal(await service.getMemoryRecord(first.versionId, caller), undefined);
    assert.equal(await service.getMemoryUnitView(first.logicalId, caller), undefined);
    assert.deepEqual(await service.listMemoryRecords(caller), []);
    const rewritten = await service.getExportCopy(copy.id);
    assert.equal(rewritten.payload.memoryRecords.length, 0);
    assert.equal(rewritten.payload.summary.memoryRecords, 0);
    const afterDelete = await service.exportMemories();
    assert.equal(afterDelete.memoryRecords.length, 0);
    assert.equal(afterDelete.summary.memoryRecords, 0);
  });
});

test('pinned fields require explicit user or host authority and cannot be changed by an agent', async () => {
  await withRecordService({}, async ({ service }) => {
    const evidence = await ingestEvidence(service, { sourceId: 'source-pin' });
    const agentCaller = hostCaller({ ...caller, userId: 'agent', isSubagent: true });
    const agentPin = await admitProvisional(service, recordInput(evidence, {
      claim: 'Agent attempt to pin a normative preference.', actor: 'agent', authorityClass: 'user_preference', pinned: true, explicitKeep: true,
    }), agentCaller);
    assert.equal(agentPin.ok, false);
    assert.equal(agentPin.code, 'MEMORY_PIN_REQUIRES_AUTHORITY');
    const wrongAuthority = await admitProvisional(service, recordInput(evidence, {
      claim: 'Project rule cannot create a pinned normative commitment.', actor: 'user', authorityClass: 'project_rule', pinned: true, explicitKeep: true,
    }), caller);
    assert.equal(wrongAuthority.ok, false);
    assert.equal(wrongAuthority.code, 'MEMORY_PIN_REQUIRES_AUTHORITY');
    const userPin = await admitProvisional(service, recordInput(evidence, {
      claim: 'User explicitly pins stable cursor pagination preference.', actor: 'user', authorityClass: 'user_preference', pinned: true, explicitKeep: true,
    }), caller);
    assert.equal(userPin.ok, true, JSON.stringify(userPin));
    assert.equal(userPin.record.pinned, true);
    assert.equal(userPin.record.normativePriority, 80);
    const agentRevision = await service.reviseMemoryRecord({
      logicalId: userPin.record.logicalId, claim: 'User pinned preference restated with agent wording.', actor: 'agent',
    }, agentCaller);
    assert.equal(agentRevision.ok, true, JSON.stringify(agentRevision));
    assert.equal(agentRevision.record.pinned, true, 'an ordinary revision preserves the pin');
    const agentUnpin = await service.reviseMemoryRecord({
      logicalId: userPin.record.logicalId, pinned: false, actor: 'agent',
    }, agentCaller);
    assert.equal(agentUnpin.ok, false);
    assert.equal(agentUnpin.code, 'MEMORY_PIN_REQUIRES_AUTHORITY');
    const userUnpin = await service.reviseMemoryRecord({
      logicalId: userPin.record.logicalId, pinned: false, actor: 'user',
    }, caller);
    assert.equal(userUnpin.ok, true, JSON.stringify(userUnpin));
    assert.equal(userUnpin.record.pinned, false);
    assert.equal((await service.getMemoryRecord(userPin.record.versionId, caller)).pinned, true, 'older pinned versions remain immutable');
  });
});

test('deleting legacy evidence cascades linked context records and rewrites export copies', async () => {
  await withRecordService({}, async ({ service }) => {
    const legacy = await service.rememberCandidate({ kind: 'fact', content: 'Legacy commitment evidence that will be hard deleted.', scope: 'task' }, caller);
    assert.equal(legacy.accepted, true, JSON.stringify(legacy));
    const legacyEvidenceId = legacy.record.evidence.id;
    const admitted = await admitProvisional(service, recordInput({
      ref: { evidenceId: legacyEvidenceId, locator: 'legacy://commitment/' + legacy.record.id, relation: 'supports', independenceKey: 'legacy:1' },
    }, { claim: 'Context record depends on evidence owned by the legacy commitment.', explicitKeep: true }), caller);
    assert.equal(admitted.ok, true, JSON.stringify(admitted));
    const copy = await service.createExport();
    assert.equal(copy.payload.memoryRecords.length, 3, 'legacy bridge candidate + explicit record candidate/provisional');
    const forgotten = await service.forget(legacy.record.id, 'remove legacy source', caller, 'task');
    assert.equal(forgotten.ok, true, JSON.stringify(forgotten));
    assert.equal(forgotten.counts.memoryRecords, 2);
    assert.equal(forgotten.counts.memoryRecordVersions, 3);
    assert.equal(await service.getMemoryRecord(admitted.record.logicalId, caller), undefined);
    assert.deepEqual(await service.listMemoryRecords(caller), []);
    const rewritten = await service.getExportCopy(copy.id);
    assert.equal(rewritten.payload.memoryRecords.length, 0);
    assert.equal(rewritten.payload.summary.memoryRecords, 0);
    const after = await service.exportMemories();
    assert.equal(after.memoryRecords.length, 0);
    assert.equal(await service.getEvidence(legacyEvidenceId, caller, { scope: 'task' }), undefined);
  });
});



test('incomplete context is rejected while task progress enters only ephemeral TaskState', async () => {
  await withRecordService({}, async ({ service, clock }) => {
    const evidence = await ingestEvidence(service, { sourceId: 'source-context' });
    const valid = await admitProvisional(service, recordInput(evidence, { claim: 'Durable contextual fact stays in the record ledger.' }), caller);
    assert.equal(valid.ok, true);
    const before = (await service.listMemoryRecords(caller)).length;
    const incompleteInputs = [
      { claim: 'Plain bare sentence without any context is not admitted.', memoryType: 'fact', scope: 'task' },
      recordInput(evidence, { context: undefined }),
      recordInput(evidence, { context: { ...recordInput(evidence).context, outcome: '   ' } }),
      (() => { const input = recordInput(evidence); const { beforeState, ...context } = input.context; return { ...input, context }; })(),
    ];
    for (const input of incompleteInputs) {
      const result = await admitProvisional(service, input, caller);
      assert.equal(result.ok, false);
      assert.equal(result.code, 'MEMORY_CONTEXT_INCOMPLETE');
      assert.equal(result.accepted, false);
      assert.equal(result.record, undefined);
    }
    assert.equal((await service.listMemoryRecords(caller)).length, before, 'bare or incomplete statements never enter long-term memory');
    const progress = await admitProvisional(service, {
      claim: 'XXX 工作启动', memoryType: 'fact', scope: 'task', explicitKeep: true,
    }, caller);
    assert.equal(progress.ok, true, JSON.stringify(progress));
    assert.equal(progress.accepted, true);
    assert.equal(progress.route, 'task_state');
    assert.equal(progress.record, undefined);
    assert.equal(progress.taskState.statement, 'XXX 工作启动');
    assert.equal(progress.taskState.status, 'starting');
    assert.equal(progress.taskState.scope.id, 'task-1');
    assert.equal((await service.listMemoryRecords(caller)).length, before);
    assert.equal((await service.listMemoryUnitViews(caller)).length, before);
    const states = await service.listTaskStates(caller);
    assert.equal(states.length, 1);
    assert.equal(states[0].statement, 'XXX 工作启动');
    assert.deepEqual(await service.listTaskStates(otherCaller), []);
    const inProgress = await admitProvisional(service, {
      claim: 'XXX 工作 进行中', memoryType: 'fact', scope: 'task', explicitKeep: true,
    }, caller);
    assert.equal(inProgress.route, 'task_state');
    const updated = await service.listTaskStates(caller);
    assert.equal(updated.length, 1, 'TaskState updates its per-task projection instead of accumulating long-term records');
    assert.equal(updated[0].id, states[0].id);
    assert.equal(updated[0].status, 'in_progress');
    clock.advance(86_400_001);
    assert.deepEqual(await service.listTaskStates(caller), [], 'task progress expires with its task/session lifetime');
  });
});

test('durability uses explicitKeep OR the trust-impact-verifiability product with strict threshold', async () => {
  await withRecordService({}, async ({ service }) => {
    const evidence = await ingestEvidence(service, { sourceId: 'source-durability' });
    const above = await admitProvisional(service, recordInput(evidence, {
      claim: 'Cold-start reliable verifiable fact enters on the first observation.',
      explicitKeep: false, sourceTrust: 0.9, expectedDecisionImpact: 0.8, verifiability: 0.8, durabilityThreshold: 0.5,
      evidenceTier: 'candidate',
    }), caller);
    assert.equal(above.ok, true, JSON.stringify(above));
    assert.equal(above.accepted, true);
    assert.equal(above.durability.explicitKeep, false);
    assert.ok(Math.abs(above.durability.product - 0.576) < 1e-12);
    assert.equal(above.durability.admitted, true);
    const equal = await admitProvisional(service, recordInput(evidence, {
      claim: 'Threshold equality is not strictly greater and is discarded.',
      explicitKeep: false, sourceTrust: 0.5, expectedDecisionImpact: 0.5, verifiability: 0.5, durabilityThreshold: 0.125,
    }), caller);
    assert.equal(equal.ok, true);
    assert.equal(equal.accepted, false);
    assert.equal(equal.route, 'discarded');
    assert.equal(equal.code, 'MEMORY_DURABILITY_BELOW_THRESHOLD');
    assert.equal(equal.record, undefined);
    const below = await admitProvisional(service, recordInput(evidence, {
      claim: 'Low trust and verifiability noise must not enter the ledger.',
      explicitKeep: false, durability: { sourceTrust: 0.2, expectedDecisionImpact: 0.3, verifiability: 0.4, threshold: 0.5 },
    }), caller);
    assert.equal(below.route, 'discarded');
    assert.equal(below.durability.admitted, false);
    const kept = await admitProvisional(service, recordInput(evidence, {
      claim: 'Explicit keep overrides a low durability product.', explicitKeep: true, sourceTrust: 0, expectedDecisionImpact: 0, verifiability: 0,
    }), caller);
    assert.equal(kept.route, 'record');
    assert.equal(kept.durability.explicitKeep, true);
    assert.equal(kept.durability.product, 0);
    const coldStart = await admitProvisional(service, recordInput(evidence, {
      claim: 'A first-seen verifiable host fact enters without awaiting repeated observations.',
      explicitKeep: false, pinned: false, authorityClass: 'untrusted_observation', actor: 'agent',
      epistemicStatus: 'unverified', verificationRefs: [], sourceTrust: undefined,
      expectedDecisionImpact: undefined, verifiability: undefined, durabilityThreshold: undefined,
      evidenceTier: 'candidate',
    }), caller);
    assert.equal(coldStart.ok, true, JSON.stringify(coldStart));
    assert.equal(coldStart.route, 'record');
    assert.equal(coldStart.durability.explicitKeep, false);
    assert.equal(coldStart.durability.sourceTrust, 1);
    assert.ok(coldStart.durability.product > 0.35);
    assert.equal((await service.listMemoryRecords(caller)).length, 3);
  });
});
