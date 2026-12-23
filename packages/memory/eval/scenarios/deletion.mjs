import { DatabaseSync } from 'node:sqlite';
import { createDeterministicIds, createFixedEmbeddingProvider, createManualClock, mountEvalMemory } from '../lib/doubles.mjs';
import { cleanupDir, makeTempDir } from './common.mjs';
import { join } from 'node:path';

const RAW_TABLES = ['commitments', 'evidence', 'commitment_revisions', 'commitment_evidence', 'memory_relations',
  'vector_entries', 'export_copies', 'deletion_audit', 'graph_edges', 'task_experiences', 'memory_skills',
  'extraction_runs', 'commitment_fts'];

function rawRowsContain(file, marker) {
  const db = new DatabaseSync(file);
  try {
    for (const table of RAW_TABLES) {
      try {
        const rows = db.prepare(`SELECT * FROM ${table}`).all();
        for (const row of rows) {
          if (JSON.stringify(row).includes(marker)) return true;
        }
      } catch { /* optional derived table absent */ }
    }
    return false;
  } finally {
    db.close();
  }
}

export async function runDeletion(fixture) {
  const fx = fixture.deletion;
  const home = makeTempDir('dsh-memory-eval-deletion-');
  const clock = createManualClock(fixture.clock.start);
  const mounted = await mountEvalMemory({ home, clock, idGenerator: createDeterministicIds() });
  try {
    const service = mounted.service;
    const ownerService = mounted.ctx.extend({ invocation: { peer: { principal: { kind: 'owner' } } } }).get('copilotMemory');
    const caller = fx.caller;
    const countsBeforeSecret = service.getStatus().counts;
    const secretAttempt = await service.rememberCandidate(fx.secretDecoy, caller);
    const countsAfterSecret = service.getStatus().counts;
    const secretBlocked = {
      accepted: secretAttempt.accepted,
      code: secretAttempt.code,
      storedCountUnchanged: countsAfterSecret.total === countsBeforeSecret.total,
    };

    const vectorFor = (text) => fx.embedding.vectors[text] ?? [0, 0, 0, 10];
    const provider = createFixedEmbeddingProvider({ model: fx.embedding.model, dimension: fx.embedding.dimension, vectorFor });
    await service.setEmbeddingProvider(provider);
    await service.whenExternalEmbeddingsSettled();
    const target = await service.rememberCandidate(fx.target, caller);
    const keeper = await service.rememberCandidate(fx.keeper, caller);
    await service.whenExternalEmbeddingsSettled();
    const targetId = target.record.id;
    const keeperId = keeper.record.id;
    const targetEvidenceId = target.record.evidence.id;
    const relation = await service.relate({
      fromId: keeperId, relation: fx.relation.relation, toId: targetId, weight: fx.relation.weight,
    }, caller);
    const exportCopy = await service.createExport();
    const backupCopy = await service.createLocalBackup();
    const copyEntries = [exportCopy, backupCopy];
    const beforeCopiesContainTarget = (await Promise.all(copyEntries.map(async (entry) => {
      const copy = await service.getExportCopy(entry.id);
      return JSON.stringify(copy?.payload ?? {}).includes(fx.target.content);
    }))).filter(Boolean).length;

    const lexicalBefore = await service.search({ query: 'xylophone', scope: 'user', limit: 10 }, caller);
    const vectorBefore = await service.search({ query: 'vectorgraphprobe', scope: 'user', limit: 10 }, caller);
    const graphBefore = await service.search({ query: 'ochre', scope: 'user', graphDepth: 2, limit: 10 }, caller);
    const before = {
      targetInLexical: lexicalBefore.items.some((item) => item.id === targetId),
      targetInVector: vectorBefore.items.some((item) => item.id === targetId),
      targetInGraph: graphBefore.items.some((item) => item.id === targetId),
      copiesContainTarget: beforeCopiesContainTarget,
    };

    const deletion = await ownerService.forgetForOwnerConsole(targetId, 'eval deletion');
    const deletionObs = {
      ok: deletion.ok,
      deleted: deletion.deleted,
      countsCommitments: deletion.counts?.commitments,
      countsEvidence: deletion.counts?.evidence,
      countsRevisions: deletion.counts?.revisions,
      countsRelations: deletion.counts?.relations,
      countsVectorEntries: deletion.counts?.vectorEntries,
      countsVectorRows: deletion.counts?.vectorRows,
      countsExportCopiesRewritten: deletion.counts?.exportCopiesRewritten,
      countsExportCopiesDeleted: deletion.counts?.exportCopiesDeleted,
      ftsPurgedAtLeast1: (deletion.counts?.fts ?? 0) >= 1,
      graphEdgesPurgedAtLeast1: (deletion.counts?.graphEdges ?? 0) >= 1,
    };

    const defaultGet = await service.get(targetId, caller, { scope: 'user' });
    const historyGet = await service.get(targetId, caller, { scope: 'user', includeHistory: true });
    const ownerGet = await service.getMemoryForOwnerConsole(targetId);
    const evidenceGet = await service.getEvidence(targetEvidenceId, caller, { scope: 'user' });
    const lexicalAfter = await service.search({ query: 'xylophone', scope: 'user', includeHistory: true, limit: 10 }, caller);
    const vectorAfter = await service.search({ query: 'vectorgraphprobe', scope: 'user', includeHistory: true, limit: 10 }, caller);
    const graphAfter = await service.search({ query: 'ochre', scope: 'user', graphDepth: 2, includeHistory: true, limit: 10 }, caller);
    const vectorMeta = service.listVectorMetadata();
    const relations = service.listRelations(caller);
    const copiesAfter = await Promise.all(copyEntries.map((entry) => service.getExportCopy(entry.id)));
    const serializedCopies = copiesAfter.map((copy) => JSON.stringify(copy?.payload ?? {}));
    const audit = await service.listDeletionAudit(100);
    const auditText = JSON.stringify(audit);
    const consistency = await service.verifyRetrievalConsistency();
    const repeated = await ownerService.forgetForOwnerConsole(targetId);
    const auditAfterRepeat = await service.listDeletionAudit(100);
    const ledgerFile = join(home, 'data', 'dsh-copilot-memory', 'memory.sqlite');
    const after = {
      targetDefaultGetFound: defaultGet !== undefined,
      targetOwnerGetFound: ownerGet !== undefined,
      targetHistoryGetFound: historyGet !== undefined,
      targetEvidenceFound: evidenceGet !== undefined,
      targetInLexical: lexicalAfter.items.some((item) => item.id === targetId),
      targetInVector: vectorAfter.items.some((item) => item.id === targetId),
      targetInGraph: graphAfter.items.some((item) => item.id === targetId),
      targetInVectorMetadata: vectorMeta.some((entry) => entry.commitmentId === targetId),
      targetInRelations: relations.some((entry) => entry.fromId === targetId || entry.toId === targetId),
      copiesStillContainTarget: serializedCopies.filter((text) => text.includes(fx.target.content)).length,
      copiesStillContainTargetId: serializedCopies.filter((text) => text.includes(targetId)).length,
      copiesStillContainTargetEvidenceId: serializedCopies.filter((text) => text.includes(targetEvidenceId)).length,
      copiesStillContainKeeper: serializedCopies.filter((text) => text.includes(fx.keeper.content)).length,
      auditCount: audit.length,
      auditCommitmentIdMatches: audit[0]?.commitmentId === targetId,
      auditOutcome: audit[0]?.outcome,
      auditContainsTargetMarker: auditText.includes('xylophone-eval'),
      auditContainsEvidenceIdPrefix: auditText.includes('ev_'),
      rawApplicationRowsContainTarget: rawRowsContain(ledgerFile, 'xylophone-eval'),
      consistencyOk: consistency.ok === true,
      repeatedDeleteOk: repeated.ok,
      repeatedDeleteDeleted: repeated.deleted,
      repeatedDeleteAlreadyDeleted: repeated.alreadyDeleted,
      auditCountAfterRepeat: auditAfterRepeat.length,
    };
    void relation;

    return { before, deletion: deletionObs, after, secretBlocked };
  } finally {
    await mounted.dispose();
    cleanupDir(home);
  }
}
