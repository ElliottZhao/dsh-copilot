import { hostCaller, ownerViewFor } from '../test-support/harness.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryLedger } from '../dist/ledger.js';
import { MemoryService } from '../dist/service.js';
import { resolveMemoryConfig } from '../dist/contracts.js';
import { rawLedgerDatabase } from '../test-support/db-faults.mjs';

const DAY = 86_400_000;
const T0 = '2026-03-01T00:00:00.000Z';
const caller = hostCaller({ userId: 'owner', sessionId: 's1', projectId: 'git-demo', taskId: 's1:turn:1', cwd: '/tmp/demo' });

function manualClock(startIso) {
  let current = Date.parse(startIso);
  return {
    now() { return new Date(current); },
    set(iso) { current = Date.parse(iso); },
    advance(ms) { current += ms; },
  };
}

async function withClockedService(config, startIso, fn) {
  const home = mkdtempSync(join(tmpdir(), 'dsh-memory-t11-'));
  const file = join(home, 'memory.sqlite');
  const ledger = new MemoryLedger(file);
  const clock = manualClock(startIso);
  const service = new MemoryService(ledger, resolveMemoryConfig(config), { clock: clock.now });
  try {
    await fn({ service, clock, ledger, file, home });
  } finally {
    try { ledger.close(); } catch { /* already closed */ }
    try { rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* OS cleanup */ }
  }
}

test('retention: 14d unconfirmed candidate expiry, 30d evidence excerpt expiry, active has no fixed TTL', async () => {
  await withClockedService({}, T0, async ({ service, clock }) => {
    const candidate = await service.rememberCandidate({ kind: 'preference', content: 'retention marker candidate keep word zebra', scope: 'user' }, caller);
    assert.equal(candidate.accepted, true);
    const activeSeed = await service.rememberCandidate({ kind: 'fact', content: 'retention marker active permanent word yak', scope: 'user' }, caller);
    const active = await service.confirm(activeSeed.record.id, 'confirm for retention test', caller, 'user');
    assert.equal(active.record.status, 'active');
    const candidateId = candidate.record.id;
    const candidateEvidenceId = candidate.record.evidence.id;
    const activeId = active.record.id;
    const activeEvidenceId = active.record.evidence.id;
    assert.ok(active.record.evidence.excerpt.length > 0);

    const atStart = await service.runRetention();
    assert.equal(atStart.expiredCandidateCount, 0);
    assert.equal(atStart.expiredEvidenceCount, 0);

    clock.advance(14 * DAY - 1000);
    const before14d = await service.runRetention();
    assert.equal(before14d.expiredCandidateCount, 0, 'a candidate younger than 14 days must not expire');
    assert.equal((await service.search({ query: 'zebra', scope: 'user' }, caller)).items.length, 1);

    clock.advance(2000);
    const at14d = await service.runRetention();
    assert.equal(at14d.expiredCandidateCount, 1);
    assert.deepEqual(Array.from(at14d.expiredCandidates), [candidateId]);
    assert.equal(at14d.expiredEvidenceCount, 0, 'evidence excerpts retain for 30 days, not 14');
    assert.equal((await service.search({ query: 'zebra', scope: 'user' }, caller)).items.length, 0);
    assert.equal(await service.get(candidateId, caller, { scope: 'user' }), undefined);
    const expiredDetail = await service.get(candidateId, caller, { scope: 'user', includeHistory: true });
    assert.equal(expiredDetail.status, 'candidate', 'expiry is not rejection, retraction, archival or deletion');
    assert.equal(expiredDetail.flags.expired, true);
    assert.equal(expiredDetail.retentionStatus, 'expired');
    assert.equal(expiredDetail.actionable, false);
    assert.equal(expiredDetail.revisions.at(-1).decisionCode, 'candidate_expired');
    assert.equal(expiredDetail.revisions.at(-1).toStatus, 'candidate');
    const historySearch = await service.search({ query: 'zebra', scope: 'user', statuses: ['candidate'], includeHistory: true }, caller);
    assert.equal(historySearch.items.length, 1);
    assert.equal(historySearch.items[0].id, candidateId);
    assert.equal(historySearch.items[0].flags.expired, true);
    const activeBefore30d = await service.get(activeId, caller, { scope: 'user' });
    assert.equal(activeBefore30d.status, 'active');
    assert.equal(activeBefore30d.actionable, true);
    assert.equal(activeBefore30d.flags.expired, false);
    assert.equal(activeBefore30d.evidence.excerpt.length > 0, true);

    clock.advance(16 * DAY);
    const at30d = await service.runRetention();
    assert.equal(at30d.expiredCandidateCount, 0, 'expired candidates are not expired twice');
    assert.equal(at30d.expiredEvidenceCount, 2);
    assert.ok(at30d.expiredEvidence.includes(candidateEvidenceId));
    assert.ok(at30d.expiredEvidence.includes(activeEvidenceId));
    const activeAfter30d = await service.get(activeId, caller, { scope: 'user' });
    assert.ok(activeAfter30d, 'an active commitment has no fixed TTL');
    assert.equal(activeAfter30d.status, 'active');
    assert.equal(activeAfter30d.actionable, true);
    assert.equal(activeAfter30d.flags.expired, false);
    assert.equal(activeAfter30d.retentionStatus, 'active');
    assert.equal(activeAfter30d.content, 'retention marker active permanent word yak');
    assert.equal(activeAfter30d.evidence.excerpt, '');
    assert.equal(activeAfter30d.evidence.retentionStatus, 'expired');
    assert.equal(activeAfter30d.flags.stale, true);
    assert.equal(activeAfter30d.revisions.at(-1).decisionCode, 'evidence_retention_expired');
    const expiredEvidence = await service.getEvidence(activeEvidenceId, caller, { scope: 'user' });
    assert.equal(expiredEvidence.excerpt, '');
    assert.equal(expiredEvidence.retentionStatus, 'expired');
    assert.equal(expiredEvidence.contentHash, activeAfter30d.evidence.contentHash, 'metadata survives excerpt expiry');

    clock.advance(370 * DAY);
    const muchLater = await service.runRetention();
    assert.equal(muchLater.expiredCandidateCount, 0);
    assert.equal(muchLater.expiredEvidenceCount, 0);
    const activeLongTerm = await service.get(activeId, caller, { scope: 'user' });
    assert.ok(activeLongTerm, 'active commitments survive well beyond 400 days');
    assert.equal(activeLongTerm.actionable, true);
    assert.equal(activeLongTerm.flags.expired, false);
  });
});

test('retention days are configurable through resolved memory config', async () => {
  await withClockedService({ candidateRetentionDays: 2, evidenceRetentionDays: 5 }, T0, async ({ service, clock }) => {
    const candidate = await service.rememberCandidate({ kind: 'fact', content: 'config retention marker quokka', scope: 'user' }, caller);
    clock.advance(2 * DAY + 1000);
    const after2d = await service.runRetention();
    assert.equal(after2d.expiredCandidateCount, 1);
    assert.equal(after2d.expiredEvidenceCount, 0);
    assert.equal(await service.get(candidate.record.id, caller, { scope: 'user' }), undefined);
    clock.advance(3 * DAY);
    const after5d = await service.runRetention();
    assert.equal(after5d.expiredEvidenceCount, 1);
    assert.equal((await service.getEvidence(candidate.record.evidence.id, caller, { scope: 'user' })).excerpt, '');
    assert.equal(service.getStatus().retention.candidateRetentionDays, 2);
    assert.equal(service.getStatus().retention.evidenceRetentionDays, 5);
  });
});

function fixedEmbeddingProvider(model = 'fixed-embed-v1') {
  return { model, dimension: 3, embed(texts) { return texts.map(() => [1, 0, 0]); } };
}

function rawApplicationTablesContaining(ledger, marker) {
  // Derive the table set from the live schema so new ledger tables (e.g. consolidation_artifacts) are automatically covered.
  const tables = rawLedgerDatabase(ledger)
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all()
    .map((row) => row.name)
    .filter((name) => typeof name === 'string');
  const found = [];
  for (const table of tables) {
    try {
      const rows = rawLedgerDatabase(ledger).prepare(`SELECT * FROM ${table}`).all();
      for (const row of rows) {
        const serialized = JSON.stringify(row);
        if (serialized.includes(marker)) { found.push(table); break; }
      }
    } catch { /* table not present */ }
  }
  return found;
}

test('hard delete cascades through evidence, commitments, revisions, FTS5, vec0, graph, vector metadata and export copies, leaving a minimal audit', async () => {
  await withClockedService({}, T0, async ({ service, ledger }) => {
    await service.setEmbeddingProvider(fixedEmbeddingProvider());
    const target = await service.rememberCandidate({ kind: 'fact', content: 'cascade target marker xylophonealpha', scope: 'user' }, caller);
    const keeper = await service.rememberCandidate({ kind: 'fact', content: 'cascade keeper marker ochrebeta', scope: 'user' }, caller);
    const targetId = target.record.id;
    const keeperId = keeper.record.id;
    const targetEvidenceId = target.record.evidence.id;
    const keeperEvidenceId = keeper.record.evidence.id;
    const relation = await service.relate({ fromId: keeperId, relation: 'references', toId: targetId, weight: 1 }, caller);

    const exportCopy = await service.createExport();
    const backupCopy = await service.createLocalBackup();
    assert.equal(exportCopy.kind, 'export');
    assert.equal(backupCopy.kind, 'backup');
    const derivedArtifact = await service.recordConsolidationArtifact({
      sessionId: caller.sessionId,
      summary: 'Derived consolidation summary holds xylophonealpha until deletion.',
      generatorVersion: 'test-derived-1',
      inputRefs: [{ id: targetId, updatedAt: T0 }],
    });
    assert.ok(derivedArtifact);
    assert.equal(rawApplicationTablesContaining(ledger, 'xylophonealpha').includes('consolidation_artifacts'), true,
      'raw application scan covers the derived consolidation artifact table');
    const payloadBefore = JSON.stringify((await service.getExportCopy(exportCopy.id)).payload);
    assert.ok(payloadBefore.includes('xylophonealpha'));
    assert.ok(payloadBefore.includes(targetId));

    const lexicalAndVector = await service.search({ query: 'xylophonealpha', scope: 'user' }, caller);
    assert.equal(lexicalAndVector.items.some((item) => item.id === targetId && item.content.includes('xylophonealpha')), true);
    assert.equal((await service.search({ query: 'ochrebeta', scope: 'user', graphDepth: 2 }, caller)).items.some((item) => item.id === targetId), true, 'graph expansion reaches the target before deletion');
    assert.equal((await service.search({ query: 'vectorgraphprobe', scope: 'user', limit: 10 }, caller)).items.some((item) => item.id === targetId), true, 'vector-only search sees the target before deletion');
    assert.ok(service.listVectorMetadata().some((entry) => entry.commitmentId === targetId));
    assert.equal(service.listRelations(caller).some((entry) => entry.id === relation.id), true);
    const statusBefore = service.getStatus();
    const revisionsBefore = (await service.get(targetId, caller, { scope: 'user', includeHistory: true })).revisions.length;

    const deletion = await ownerViewFor(service).forgetForOwnerConsole(targetId, 'forget via owner console');
    assert.equal(deletion.ok, true);
    assert.equal(deletion.deleted, true);
    assert.equal(deletion.counts.commitments, 1);
    assert.equal(deletion.counts.evidence, 1);
    assert.equal(deletion.counts.revisions, revisionsBefore);
    assert.ok(deletion.counts.fts >= 1);
    assert.ok(deletion.counts.vectorEntries >= 1);
    assert.ok(deletion.counts.graphEdges >= 1);
    assert.equal(deletion.counts.relations, 1);
    assert.equal(deletion.counts.exportCopiesRewritten, 2);

    assert.equal(await service.getMemoryForOwnerConsole(targetId), undefined);
    assert.equal(await service.get(targetId, caller, { scope: 'user', includeHistory: true }), undefined);
    assert.equal(await service.getEvidence(targetEvidenceId, caller, { scope: 'user' }), undefined);
    assert.equal(await service.getAudit(targetId, caller, { scope: 'user' }), undefined);
    assert.equal((await service.listMemories(50)).some((item) => item.id === targetId), false);
    const goneSearch = await service.search({ query: 'xylophonealpha', scope: 'user', includeHistory: true }, caller);
    assert.equal(goneSearch.items.some((item) => item.id === targetId), false);
    assert.equal(goneSearch.items.some((item) => item.content.includes('xylophonealpha')), false);
    assert.equal((await service.search({ query: 'ochrebeta', scope: 'user', graphDepth: 2 }, caller)).items.some((item) => item.id === targetId), false);
    assert.equal((await service.search({ query: 'vectorgraphprobe', scope: 'user', limit: 10 }, caller)).items.some((item) => item.id === targetId), false);
    assert.equal((await service.searchForOwnerConsole({ query: 'vectorgraphprobe', limit: 10 })).items.some((item) => item.id === targetId), false);
    assert.equal(service.listVectorMetadata().some((entry) => entry.commitmentId === targetId), false);
    assert.equal(service.listRelations(caller).some((entry) => entry.fromId === targetId || entry.toId === targetId), false);
    const statusAfter = service.getStatus();
    assert.equal(statusAfter.retrieval.fts.indexed, statusBefore.retrieval.fts.indexed - 1);
    assert.equal(statusAfter.retrieval.vectors.fresh, statusBefore.retrieval.vectors.fresh - 1);
    assert.ok(statusAfter.retrieval.graph.edges < statusBefore.retrieval.graph.edges, 'graph edges before=' + statusBefore.retrieval.graph.edges + ' after=' + statusAfter.retrieval.graph.edges + ' warnings=' + JSON.stringify(deletion.warnings));
    assert.equal(statusAfter.counts.total, statusBefore.counts.total - 1);

    // the survivor and its evidence and the rewritten copies remain usable
    assert.ok(await service.getMemoryForOwnerConsole(keeperId));
    assert.ok((await service.getEvidence(keeperEvidenceId, caller, { scope: 'user' })).excerpt.includes('ochrebeta'));
    const copies = await service.listExportCopies();
    assert.equal(copies.length, 2);
    for (const summary of copies) {
      const copy = await service.getExportCopy(summary.id);
      const serialized = JSON.stringify(copy.payload);
      assert.equal(serialized.includes('xylophonealpha'), false, 'export copy must not retain deleted content');
      assert.equal(serialized.includes(targetId), false, 'export copy must not retain the deleted id');
      assert.equal(serialized.includes(targetEvidenceId), false, 'export copy must not retain deleted evidence');
      assert.ok(serialized.includes('ochrebeta'), 'unrelated content survives copy rewrite');
    }

    const audit = await service.listDeletionAudit(100);
    assert.equal(audit.length, 1);
    assert.equal(audit[0].commitmentId, targetId);
    assert.equal(audit[0].outcome, 'deleted');
    const auditText = JSON.stringify(audit[0]);
    assert.equal(auditText.includes('xylophonealpha'), false);
    assert.equal(auditText.includes('cascade target marker'), false);
    assert.equal(auditText.includes('ev_'), false);
    assert.equal((await service.getDeletionAudit(targetId)).commitmentId, targetId);

    const again = await ownerViewFor(service).forgetForOwnerConsole(targetId);
    assert.equal(again.ok, true);
    assert.equal(again.deleted, false);
    assert.equal(again.alreadyDeleted, true);
    const scopedAgain = await service.forget(targetId, 'again', caller, 'user');
    assert.equal(scopedAgain.ok, true);
    assert.equal(scopedAgain.alreadyDeleted, true);
    assert.equal((await service.listDeletionAudit(100)).length, 1, 'idempotent delete does not duplicate the audit');

    assert.equal((await service.listConsolidationArtifacts()).length, 0, 'hard delete clears derived consolidation artifacts');
    assert.deepEqual(rawApplicationTablesContaining(ledger, 'xylophonealpha'), [],
      'no raw application-table row (including consolidation_artifacts) retains deleted content');
  });
});

test('hard delete is scoped, rolls back atomically on failure, and can be retried', async () => {
  await withClockedService({}, T0, async ({ service, ledger }) => {
    const target = await service.rememberCandidate({ kind: 'fact', content: 'atomic delete marker wallabygamma', scope: 'user' }, caller);
    const targetId = target.record.id;
    const outsider = hostCaller({ userId: 'someone-else', sessionId: 'other-session' });
    const denied = await service.forget(targetId, 'not mine', outsider, 'user');
    assert.equal(denied.ok, false);
    assert.equal(denied.deleted, false);
    assert.ok(await service.get(targetId, caller, { scope: 'user' }));

    const copy = await service.createExport();
    rawLedgerDatabase(ledger).exec("CREATE TRIGGER t11_fail_delete_audit BEFORE INSERT ON deletion_audit BEGIN SELECT RAISE(ABORT, 'forced delete failure'); END");
    await assert.rejects(async () => ownerViewFor(service).forgetForOwnerConsole(targetId));
    assert.ok(await service.get(targetId, caller, { scope: 'user', includeHistory: true }), 'commitment must survive a failed cascade');
    assert.ok((await service.getEvidence(target.record.evidence.id, caller, { scope: 'user' })).excerpt.includes('wallabygamma'), 'evidence excerpt must survive a failed cascade');
    assert.equal((await service.get(targetId, caller, { scope: 'user', includeHistory: true })).revisions.length, 1);
    assert.equal((await service.search({ query: 'wallabygamma', scope: 'user' }, caller)).items.length, 1);
    assert.equal((await service.listDeletionAudit(100)).length, 0, 'failed delete leaves no audit');
    const copyAfterFailure = await service.getExportCopy(copy.id);
    assert.ok(JSON.stringify(copyAfterFailure.payload).includes('wallabygamma'), 'export copy unchanged after rollback');
    rawLedgerDatabase(ledger).exec('DROP TRIGGER t11_fail_delete_audit');

    const retried = await service.forget(targetId, 'now allowed', caller, 'user');
    assert.equal(retried.ok, true);
    assert.equal(retried.deleted, true);
    assert.equal(await service.get(targetId, caller, { scope: 'user', includeHistory: true }), undefined);
    assert.equal((await service.listDeletionAudit(100)).length, 1);
  });
});

test('export/import roundtrip preserves schema version, evidence references and revision relationships; invalid imports are rejected without partial writes', async () => {
  let exported;
  let corrected;
  let seeded;
  let second;
  let multi;
  let relation;
  await withClockedService({}, T0, async ({ service }) => {
    seeded = await service.rememberCandidate({ kind: 'fact', content: 'roundtrip marker first fact', scope: 'project' }, caller);
    second = await service.rememberCandidate({ kind: 'fact', content: 'roundtrip marker second fact', scope: 'project' }, caller);
    multi = await service.proposeCommitment({
      kind: 'decision', content: 'roundtrip marker decision with two evidence refs', scope: 'project',
      predicate: 'project.architecture_decision', origin: 'user_direct', sourceTrust: 'user_direct', sensitivity: 'normal',
      evidence: [
        { sourceKind: 'user_statement', sourceRef: 'session:s1#seq:10', excerpt: 'roundtrip evidence excerpt one', occurredAt: T0, sourceTrust: 'user_direct', sensitivity: 'normal' },
        { sourceKind: 'tool_result', sourceRef: 'tool:read:file', excerpt: 'roundtrip evidence excerpt two', occurredAt: T0, sourceTrust: 'authoritative_tool', sensitivity: 'normal' },
      ],
    }, caller);
    assert.equal(multi.accepted, true);
    const confirmed = await service.confirm(seeded.record.id, 'first confirmed for roundtrip', caller, 'project');
    assert.equal(confirmed.record.status, 'active');
    const correction = await service.correct(seeded.record.id, { content: 'roundtrip marker first fact corrected', reason: 'user correction for roundtrip' }, caller, 'project');
    assert.equal(correction.ok, true, JSON.stringify(correction));
    corrected = correction.record;
    assert.equal(corrected.supersedesId, seeded.record.id);
    const related = await service.relate({ fromId: corrected.id, relation: 'references', toId: second.record.id, weight: 1 }, caller);
    relation = related;
    exported = await service.exportMemories();
    assert.equal(exported.format, 'dsh-copilot-memory-export');
    assert.equal(exported.formatVersion, 2);
    assert.equal(exported.schemaVersion, 10);
    assert.equal(exported.includesSecrets, false);
    assert.equal(exported.commitments.length, 4);
    const evidenceIds = new Set(exported.evidence.map((entry) => entry.id));
    for (const commitment of exported.commitments) {
      if (commitment.evidenceId) assert.ok(evidenceIds.has(commitment.evidenceId), 'evidenceId must resolve inside the export');
      for (const link of commitment.evidenceLinks) assert.ok(evidenceIds.has(link.evidenceId), 'evidence link must resolve inside the export');
      assert.ok(exported.revisions.some((revision) => revision.commitmentId === commitment.id), 'every commitment keeps its revision chain');
    }
    const byId = new Map(exported.commitments.map((entry) => [entry.id, entry]));
    assert.equal(byId.get(corrected.id).supersedesId, seeded.record.id);
    assert.equal(byId.get(seeded.record.id).supersededById, corrected.id);
    const oldRevisions = exported.revisions.filter((revision) => revision.commitmentId === seeded.record.id).sort((a, b) => a.revision - b.revision);
    assert.deepEqual(oldRevisions.map((revision) => revision.toStatus), ['candidate', 'active', 'superseded']);
    assert.equal(oldRevisions.at(-1).decisionCode, 'user_correction');
    assert.ok(byId.get(multi.record.id).evidenceLinks.length >= 2, 'multiple evidence references are exported');
    assert.ok(exported.relations.some((entry) => entry.id === relation.id && entry.fromId === corrected.id && entry.toId === second.record.id));
    assert.deepEqual(exported.summary, { commitments: 4, evidence: exported.evidence.length, revisions: exported.revisions.length, relations: 1, taskExperiences: 0, memorySkills: 0, memoryRecords: exported.memoryRecords.length, excludedSecretSensitivity: 0, excludedSecretLikeContent: 0 });
  });

  await withClockedService({}, '2026-04-01T00:00:00.000Z', async ({ service: fresh }) => {
    const imported = await fresh.importMemories(exported);
    assert.equal(imported.ok, true, JSON.stringify(imported.errors));
    assert.equal(imported.code, 'MEMORY_IMPORT_OK');
    assert.deepEqual(imported.imported, { commitments: 4, evidence: exported.evidence.length, revisions: exported.revisions.length, relations: 1, taskExperiences: 0, memorySkills: 0, memoryRecords: exported.memoryRecords.length });
    assert.equal(imported.schemaVersion, 10);
    assert.equal(imported.sourceSchemaVersion, 10);
    const got = await fresh.get(corrected.id, caller, { scope: 'project', includeHistory: true });
    assert.ok(got);
    assert.equal(got.content, 'roundtrip marker first fact corrected');
    assert.equal(got.status, 'active');
    assert.equal(got.evidence.id, corrected.evidence.id);
    assert.equal(got.evidence.excerpt, corrected.evidence.excerpt);
    assert.deepEqual(Array.from(got.revisions, (rev) => [rev.fromStatus, rev.toStatus, rev.reason, rev.decisionCode]), Array.from(corrected.revisions, (rev) => [rev.fromStatus, rev.toStatus, rev.reason, rev.decisionCode]));
    const old = await fresh.get(seeded.record.id, caller, { scope: 'project', includeHistory: true });
    assert.equal(old.status, 'superseded');
    assert.equal(old.supersededById, corrected.id);
    assert.equal(old.revisions.at(-1).decisionCode, 'user_correction');
    const multiGot = await fresh.get(multi.record.id, caller, { scope: 'project', includeHistory: true });
    assert.ok(multiGot.evidenceRefs.length >= 2, 'evidence references survive the roundtrip');
    const ev = await fresh.getEvidence(multi.record.evidence.id, caller, { scope: 'project' });
    assert.equal(ev.excerpt, 'roundtrip evidence excerpt one');
    assert.equal(ev.sourceRef, multi.record.evidence.sourceRef);
    const found = await fresh.search({ query: 'roundtrip marker decision', scope: 'project' }, caller);
    assert.equal(found.items.some((item) => item.id === multi.record.id), true, 'FTS works after import');
    const graphFound = await fresh.search({ query: 'roundtrip marker second', scope: 'project', graphDepth: 2 }, caller);
    assert.equal(graphFound.items.some((item) => item.id === corrected.id), true, 'relation graph works after import');
    assert.ok(fresh.listRelations(caller).some((entry) => entry.id === relation.id && entry.fromId === corrected.id && entry.toId === second.record.id));

    const again = await fresh.exportMemories();
    assert.equal(again.schemaVersion, exported.schemaVersion);
    assert.deepEqual(again.commitments, exported.commitments);
    assert.deepEqual(again.evidence, exported.evidence);
    assert.deepEqual(again.revisions, exported.revisions);
    assert.deepEqual(again.relations, exported.relations);
    assert.deepEqual(again.summary, exported.summary);

    // re-importing the same payload is rejected and leaves the ledger unchanged
    const before = (await fresh.listMemories(100)).length;
    const duplicate = await fresh.importMemories(exported);
    assert.equal(duplicate.ok, false);
    assert.equal(duplicate.code, 'MEMORY_IMPORT_INVALID');
    assert.ok(duplicate.errors.some((error) => error.code === 'duplicate-id'));
    assert.equal((await fresh.listMemories(100)).length, before);
    assert.equal((await fresh.importMemories(exported)).ok, false);
  });

  await withClockedService({}, T0, async ({ service: invalid }) => {
    const count = async () => (await invalid.listMemories(100)).length;
    const dangling = structuredClone(exported);
    dangling.commitments[0].evidenceId = 'ev_missing_reference';
    let result = await invalid.importMemories(dangling);
    assert.equal(result.ok, false);
    assert.equal(result.code, 'MEMORY_IMPORT_INVALID');
    assert.ok(result.errors.some((error) => error.code === 'dangling-evidence-reference'));
    assert.equal(await count(), 0, 'validation failure must not partially import');

    result = await invalid.importMemories({ ...structuredClone(exported), schemaVersion: 999 });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'MEMORY_IMPORT_VERSION_UNSUPPORTED');
    assert.equal(await count(), 0);

    const badRevision = structuredClone(exported);
    badRevision.revisions[0].commitmentId = 'mem_missing_reference';
    result = await invalid.importMemories(badRevision);
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((error) => error.code === 'dangling-commitment-reference'));
    assert.equal(await count(), 0);

    const duplicateRevision = structuredClone(exported);
    const firstRevision = duplicateRevision.revisions.find((revision) => revision.commitmentId === seeded.record.id);
    duplicateRevision.revisions.push({ ...firstRevision });
    result = await invalid.importMemories(duplicateRevision);
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((error) => error.code === 'duplicate-revision'));
    assert.equal(await count(), 0);

    const secretPayload = structuredClone(exported);
    secretPayload.commitments[0].content = 'leaked token api_key = 0123456789abcdef';
    result = await invalid.importMemories(secretPayload);
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((error) => error.code === 'secret-content'));
    assert.equal(await count(), 0);

    assert.equal((await invalid.importMemories(null)).ok, false);
    assert.equal((await invalid.importMemories({ format: 'something-else' })).ok, false);
    assert.equal((await invalid.importMemoriesJson('{not json')).code, 'MEMORY_IMPORT_INVALID');
    assert.equal((await invalid.importMemoriesJson('{not json')).errors[0].code, 'invalid-json');
    const viaJson = await invalid.importMemoriesJson(JSON.stringify(exported));
    assert.equal(viaJson.ok, true);
    assert.equal(await count(), 4);
  });
});

test('export excludes secret-sensitive rows and credential-like legacy content by default; local backup and export copies are manageable', async () => {
  await withClockedService({}, T0, async ({ service, ledger }) => {
    const normal = await service.rememberCandidate({ kind: 'fact', content: 'clean export marker okapi', scope: 'user' }, caller);
    const db = rawLedgerDatabase(ledger);
    const insertEvidence = db.prepare('INSERT INTO evidence(id, scope_type, scope_id, source_kind, source_ref, excerpt, content_hash, occurred_at, recorded_at, source_trust, sensitivity, retention_status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    insertEvidence.run('ev_legacy_secret', 'user', 'owner', 'user_statement', 'legacy:secret', 'legacy secret excerpt must never export', 'hash1', null, T0, 'user_direct', 'secret', 'active', T0);
    insertEvidence.run('ev_legacy_token', 'user', 'owner', 'user_statement', 'legacy:token', 'embedded key api_key = 0123456789abcdef', 'hash2', null, T0, 'user_direct', 'normal', 'active', T0);
    const insertCommitment = db.prepare('INSERT INTO commitments(id, kind, status, scope_type, scope_id, content, excerpt, content_hash, evidence_id, source_trust, policy_version, generator_version, asserted_at, recorded_at, updated_at, sensitivity, retention_status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    insertCommitment.run('mem_legacy_secret', 'fact', 'active', 'user', 'owner', 'legacy secret commitment', 'legacy secret commitment', 'hash1', 'ev_legacy_secret', 'user_direct', '1', '1', T0, T0, T0, 'secret', 'active');
    insertCommitment.run('mem_legacy_token', 'fact', 'active', 'user', 'owner', 'legacy token record api_key = 0123456789abcdef', 'legacy token record', 'hash2', 'ev_legacy_token', 'user_direct', '1', '1', T0, T0, T0, 'normal', 'active');

    const payload = await service.exportMemories();
    const serialized = JSON.stringify(payload);
    assert.equal(serialized.includes('legacy secret'), false);
    assert.equal(serialized.includes('api_key = 0123456789abcdef'), false);
    assert.equal(payload.commitments.some((entry) => entry.id === 'mem_legacy_secret' || entry.id === 'mem_legacy_token'), false);
    assert.equal(payload.evidence.some((entry) => entry.id === 'ev_legacy_secret' || entry.id === 'ev_legacy_token'), false);
    assert.ok(payload.commitments.some((entry) => entry.id === normal.record.id));
    assert.ok(payload.summary.excludedSecretSensitivity >= 1);
    assert.ok(payload.summary.excludedSecretLikeContent >= 1);

    const exportCopy = await service.createExport();
    const backupCopy = await service.createLocalBackup();
    assert.equal(exportCopy.schemaVersion, 10);
    assert.equal(exportCopy.payload.schemaVersion, 10);
    assert.match(exportCopy.sha256, /^[0-9a-f]{64}$/);
    assert.ok(exportCopy.size > 0);
    assert.equal(backupCopy.kind, 'backup');
    const serializedCopy = JSON.stringify((await service.getExportCopy(exportCopy.id)).payload);
    assert.equal(serializedCopy.includes('legacy secret'), false);
    assert.equal(serializedCopy.includes('api_key = 0123456789abcdef'), false);
    let copies = await service.listExportCopies();
    assert.equal(copies.length, 2);
    assert.deepEqual(new Set(copies.map((entry) => entry.kind)), new Set(['export', 'backup']));
    for (const summary of copies) assert.equal(typeof summary.sha256, 'string');

    // backups are retrievable payloads that can restore into a fresh ledger
    const backup = await service.getExportCopy(backupCopy.id);
    await withClockedService({}, '2026-05-01T00:00:00.000Z', async ({ service: restored }) => {
      const restoredResult = await restored.importMemories(backup.payload);
      assert.equal(restoredResult.ok, true, JSON.stringify(restoredResult.errors));
      assert.ok(await restored.get(normal.record.id, caller, { scope: 'user' }));
    });

    assert.equal(await service.deleteExportCopy(exportCopy.id), true);
    copies = await service.listExportCopies();
    assert.equal(copies.length, 1);
    assert.equal(copies[0].id, backupCopy.id);
    assert.equal(await service.getExportCopy(exportCopy.id), undefined);
    assert.equal(await service.deleteExportCopy(exportCopy.id), false);
  });
});

test('reopened WAL ledger keeps memories, deletion state and audit queryable; derived indexes rebuild from the ledger', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-memory-t11-reopen-'));
  const file = join(home, 'memory.sqlite');
  const clock = manualClock(T0);
  try {
    const ledger = new MemoryLedger(file);
    const service = new MemoryService(ledger, resolveMemoryConfig({}), { clock: clock.now });
    const journal = rawLedgerDatabase(ledger).prepare('PRAGMA journal_mode').get();
    assert.equal(String(journal.journal_mode).toLowerCase(), 'wal');
    await service.setEmbeddingProvider(fixedEmbeddingProvider());
    const alpha = await service.rememberCandidate({ kind: 'fact', content: 'reopen marker alpha', scope: 'user' }, caller);
    const beta = await service.rememberCandidate({ kind: 'fact', content: 'reopen marker beta', scope: 'user' }, caller);
    await service.relate({ fromId: alpha.record.id, relation: 'references', toId: beta.record.id, weight: 1 }, caller);
    const exportCopy = await service.createExport();
    ledger.close();

    const ledger2 = new MemoryLedger(file);
    const service2 = new MemoryService(ledger2, resolveMemoryConfig({}), { clock: clock.now });
    assert.ok(await service2.get(alpha.record.id, caller, { scope: 'user' }));
    const reopenedSearch = await service2.search({ query: 'reopen marker alpha', scope: 'user', graphDepth: 2 }, caller);
    assert.ok(reopenedSearch.items.some((item) => item.id === alpha.record.id), 'FTS survives close/reopen');
    assert.ok(reopenedSearch.items.some((item) => item.id === beta.record.id), 'typed-edge graph survives close/reopen');
    await service2.setEmbeddingProvider(fixedEmbeddingProvider());
    const vectorSearch = await service2.search({ query: 'unrelatedvectorprobe', scope: 'user', limit: 10 }, caller);
    assert.ok(vectorSearch.items.some((item) => item.id === alpha.record.id), 'vec0 vectors survive close/reopen');

    const deleted = await service2.forget(beta.record.id, 'remove after reopen', caller, 'user');
    assert.equal(deleted.ok, true);
    assert.equal(deleted.deleted, true);
    const report = await service2.rebuildRetrievalIndex();
    assert.equal(report.ledgerIntact, true);
    assert.equal(report.fts.ok, true);
    assert.equal(report.graph.ok, true);
    assert.equal(report.vectors.ok, true);
    assert.equal(report.vectors.skipped, false);
    const afterRebuild = await service2.search({ query: 'reopen marker beta', scope: 'user', includeHistory: true }, caller);
    assert.equal(afterRebuild.items.some((item) => item.id === beta.record.id), false, 'rebuild must not resurrect deleted content');
    assert.equal(service2.listVectorMetadata().some((entry) => entry.commitmentId === beta.record.id), false);
    assert.ok((await service2.search({ query: 'reopen marker alpha', scope: 'user' }, caller)).items.some((item) => item.id === alpha.record.id));
    ledger2.close();

    const ledger3 = new MemoryLedger(file);
    const service3 = new MemoryService(ledger3, resolveMemoryConfig({}), { clock: clock.now });
    assert.equal(await service3.get(beta.record.id, caller, { scope: 'user', includeHistory: true }), undefined);
    assert.ok((await service3.listDeletionAudit(20)).some((entry) => entry.commitmentId === beta.record.id), 'minimal audit persists after reopen');
    assert.ok(await service3.get(alpha.record.id, caller, { scope: 'user' }));
    const copy = await service3.getExportCopy(exportCopy.id);
    assert.ok(copy);
    assert.equal(JSON.stringify(copy.payload).includes(beta.record.id), false, 'rewritten export copy persists after reopen');
    ledger3.close();
  } finally {
    try { rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* OS cleanup */ }
  }
});
