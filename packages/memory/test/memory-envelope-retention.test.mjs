import { hostCaller } from '../test-support/harness.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  envelopeInput, makeEnvelopeService as makeService,
} from '../test-support/envelope-fixtures.mjs';

const DAY = 86_400_000;

const caller = hostCaller({ userId: 'owner', sessionId: 's1', projectId: 'proj-1', taskId: 's1:turn:1' });
const otherProject = hostCaller({ userId: 'owner', sessionId: 's3', projectId: 'proj-2', taskId: 's3:turn:1' });
const otherUser = hostCaller({ userId: 'other', sessionId: 's-other', projectId: 'proj-other', taskId: 's-other:turn:1' });

async function rememberAndConfirm(h, content, evidenceRefs) {
  const remembered = await h.service.rememberCandidate({ kind: 'fact', content, scope: 'task', evidenceRefs }, caller);
  assert.equal(remembered.accepted, true, JSON.stringify(remembered));
  const confirmed = await h.service.confirm(remembered.record.id, 'confirm for ticket 35 test', caller, 'task');
  assert.equal(confirmed.record.status, 'active');
  return confirmed.record;
}

test('runRetention expires envelope blocks and evidence after evidenceRetentionDays while keeping metadata and active commitments', async () => {
  const h = makeService();
  try {
    const sourceFile = join(h.dir, 'source.txt');
    writeFileSync(sourceFile, 'original source untouched\n');
    const ingested = await h.service.ingestEnvelope(envelopeInput({
      sourceKind: 'local_file', sourceId: 'file-1', sourceLocator: sourceFile,
      chunks: [
        { content: 'Local file block alpha', locator: `${sourceFile}#lines-1-2`, language: 'en' },
        { content: 'Local file block beta', locator: `${sourceFile}#lines-3-4`, language: 'en' },
      ],
    }), caller);
    assert.equal(ingested.ok, true, JSON.stringify(ingested));
    const env = ingested.envelope;
    const active = await rememberAndConfirm(h, 'Active commitment citing envelope evidence', [env.evidenceIds[0]]);
    const before = await h.service.getEnvelope(env.id, caller);

    const atStart = await h.service.runRetention();
    assert.equal(atStart.expiredEnvelopeCount, 0);
    assert.equal(atStart.expiredEnvelopeBlockCount, 0);
    assert.deepEqual(Array.from(atStart.expiredEnvelopes), []);
    h.advance(30 * DAY - 1000);
    const before30d = await h.service.runRetention();
    assert.equal(before30d.expiredEnvelopeCount, 0);
    assert.equal((await h.service.getEnvelope(env.id, caller)).blocks[0].content, 'Local file block alpha');
    assert.ok((await h.service.getEvidence(env.evidenceIds[0], caller, { scope: 'task' })).excerpt.length > 0);

    h.advance(2000);
    const at30d = await h.service.runRetention();
    assert.equal(at30d.expiredEnvelopeCount, 1);
    assert.deepEqual(Array.from(at30d.expiredEnvelopes), [env.id]);
    assert.equal(at30d.expiredEnvelopeBlockCount, 2);
    assert.ok(at30d.expiredEvidence.includes(env.evidenceIds[0]));
    assert.ok(at30d.expiredEvidence.includes(env.evidenceIds[1]));

    const expired = await h.service.getEnvelope(env.id, caller);
    assert.ok(expired, 'expired envelope metadata stays auditable');
    assert.equal(expired.retentionStatus, 'expired');
    assert.equal(expired.id, env.id);
    assert.equal(expired.sourceHash, env.sourceHash);
    assert.equal(expired.sourceLocator, sourceFile);
    assert.equal(expired.recordedAt, env.recordedAt);
    assert.equal(expired.schemaVersion, env.schemaVersion);
    assert.equal(expired.stale, env.stale);
    assert.deepEqual(expired.evidenceIds, env.evidenceIds);
    assert.deepEqual(expired.flags, before.flags);
    assert.deepEqual(expired.derivation, before.derivation);
    assert.equal(expired.blocks.length, env.blocks.length);
    for (let index = 0; index < expired.blocks.length; index += 1) {
      assert.equal(expired.blocks[index].content, '');
      assert.equal(expired.blocks[index].retentionStatus, 'expired');
      assert.equal(expired.blocks[index].id, env.blocks[index].id);
      assert.equal(expired.blocks[index].contentHash, env.blocks[index].contentHash);
      assert.equal(expired.blocks[index].locator, env.blocks[index].locator);
      assert.equal(expired.blocks[index].evidenceId, env.evidenceIds[index]);
      const evidence = await h.service.getEvidence(env.evidenceIds[index], caller, { scope: 'task' });
      assert.equal(evidence.excerpt, '');
      assert.equal(evidence.retentionStatus, 'expired');
      assert.equal(evidence.contentHash, env.blocks[index].contentHash);
      assert.equal(evidence.envelopeId, env.id);
    }

    const activeAfter = await h.service.get(active.id, caller, { scope: 'task' });
    assert.ok(activeAfter, 'an active commitment is not deleted when its envelope expires');
    assert.equal(activeAfter.status, 'active');
    assert.equal(activeAfter.content, 'Active commitment citing envelope evidence');
    assert.equal(activeAfter.retentionStatus, 'active');
    assert.equal(activeAfter.flags.stale, true, 'the retained commitment is flagged stale against expired evidence');

    const again = await h.service.runRetention();
    assert.equal(again.expiredEnvelopeCount, 0);
    assert.equal(again.expiredEnvelopeBlockCount, 0);
    assert.equal(again.expiredEvidenceCount, 0);
    assert.deepEqual(await h.service.getEnvelope(env.id, caller), expired, 'a repeated sweep is idempotent');

    assert.equal(existsSync(sourceFile), true);
    assert.equal(readFileSync(sourceFile, 'utf8'), 'original source untouched\n');
  } finally { h.dispose(); }
});

test('envelope retention is configurable, 0 disables it, zero-block envelopes expire metadata-only, and re-ingest after expiry creates a new version', async () => {
  const h = makeService({ evidenceRetentionDays: 5 });
  try {
    const input = envelopeInput({
      sourceId: 'same-page', sourceLocator: 'https://example.test/ephemeral',
      chunks: [{ content: 'Ephemeral page block', locator: 'https://example.test/ephemeral#p1' }],
    });
    const first = await h.service.ingestEnvelope(input, caller);
    assert.equal(first.ok, true, JSON.stringify(first));
    h.advance(5 * DAY - 1000);
    const early = await h.service.runRetention();
    assert.equal(early.expiredEnvelopeCount, 0, 'configured retention window is honored');
    h.advance(2000);
    const due = await h.service.runRetention();
    assert.equal(due.expiredEnvelopeCount, 1);
    assert.equal(due.expiredEnvelopeBlockCount, 1);
    assert.equal((await h.service.getEnvelope(first.envelope.id, caller)).blocks[0].content, '');

    const reingested = await h.service.ingestEnvelope(input, caller);
    assert.equal(reingested.ok, true, JSON.stringify(reingested));
    assert.equal(reingested.reused, false, 'an expired block is never reused as current content');
    assert.notEqual(reingested.envelope.id, first.envelope.id);
    assert.equal(reingested.envelope.previousEnvelopeId, first.envelope.id);
    assert.equal(reingested.envelope.retentionStatus, 'active');
    assert.equal(reingested.envelope.blocks[0].content, 'Ephemeral page block');
    assert.notEqual(reingested.envelope.evidenceIds[0], first.envelope.evidenceIds[0]);
    const old = await h.service.getEnvelope(first.envelope.id, caller);
    assert.equal(old.retentionStatus, 'expired');
    assert.equal(old.blocks[0].content, '');
    assert.equal(old.blocks[0].retentionStatus, 'expired');
  } finally { h.dispose(); }

  const disabled = makeService({ evidenceRetentionDays: 0 });
  try {
    const kept = await disabled.service.ingestEnvelope(envelopeInput({ sourceId: 'retained-page' }), caller);
    assert.equal(kept.ok, true, JSON.stringify(kept));
    disabled.advance(400 * DAY);
    const report = await disabled.service.runRetention();
    assert.equal(report.expiredEnvelopeCount, 0);
    assert.equal(report.expiredEnvelopeBlockCount, 0);
    const keptAfter = await disabled.service.getEnvelope(kept.envelope.id, caller);
    assert.equal(keptAfter.retentionStatus, 'active');
    assert.equal(keptAfter.blocks[0].content, 'Alpha page content');
    const keptEvidence = await disabled.service.getEvidence(kept.envelope.evidenceIds[0], caller, { scope: 'task' });
    assert.equal(keptEvidence.retentionStatus, 'active');
    assert.equal(keptEvidence.excerpt, 'Alpha page content');
  } finally { disabled.dispose(); }

  const empty = makeService();
  try {
    const ingested = await empty.service.ingestEnvelope(envelopeInput({ sourceId: 'empty-page', chunks: [] }), caller);
    assert.equal(ingested.ok, true, JSON.stringify(ingested));
    assert.equal(ingested.envelope.blocks.length, 0);
    assert.deepEqual(ingested.envelope.evidenceIds, []);
    empty.advance(30 * DAY + 1000);
    const report = await empty.service.runRetention();
    assert.equal(report.expiredEnvelopeCount, 1);
    assert.equal(report.expiredEnvelopeBlockCount, 0);
    const expired = await empty.service.getEnvelope(ingested.envelope.id, caller);
    assert.equal(expired.retentionStatus, 'expired');
    assert.equal(expired.sourceHash, ingested.envelope.sourceHash);
    assert.deepEqual(expired.blocks, []);
  } finally { empty.dispose(); }
});
test('forgetting commitments cascades unreferenced envelope blocks and orphan envelopes while shared evidence and envelopes survive', async () => {
  const h = makeService();
  try {
    const sourceFile = join(h.dir, 'shared-source.txt');
    writeFileSync(sourceFile, 'local source for shared envelope\n');
    const shared = await h.service.ingestEnvelope(envelopeInput({
      sourceKind: 'local_file', sourceId: 'shared-file', sourceLocator: sourceFile,
      chunks: [
        { content: 'Shared envelope block one', locator: `${sourceFile}#one` },
        { content: 'Shared envelope block two', locator: `${sourceFile}#two` },
      ],
    }), caller);
    assert.equal(shared.ok, true, JSON.stringify(shared));
    const env = shared.envelope;
    const [ev1, ev2] = env.evidenceIds;
    const a = await h.service.rememberCandidate({ kind: 'fact', content: 'Commitment A cites shared block one', scope: 'task', evidenceRefs: [ev1] }, caller);
    const b = await h.service.rememberCandidate({ kind: 'fact', content: 'Commitment B cites shared block two', scope: 'task', evidenceRefs: [ev2] }, caller);
    const c = await h.service.rememberCandidate({ kind: 'fact', content: 'Commitment C also cites shared block one', scope: 'task', evidenceRefs: [ev1] }, caller);
    assert.equal(a.accepted && b.accepted && c.accepted, true);
    await h.service.createExport();
    await h.service.createLocalBackup();

    const forgotA = await h.service.forget(a.record.id, 'forget A', caller, 'task');
    assert.equal(forgotA.ok, true);
    assert.equal(forgotA.counts.envelopeBlocks, 0, 'evidence still referenced by C is shared and keeps its block');
    assert.equal(forgotA.counts.envelopes, 0);
    const afterA = await h.service.getEnvelope(env.id, caller);
    assert.equal(afterA.blocks.length, 2);
    assert.equal(afterA.blocks[0].content, 'Shared envelope block one');
    assert.ok(await h.service.getEvidence(ev1, caller, { scope: 'task' }));

    const forgotC = await h.service.forget(c.record.id, 'forget C', caller, 'task');
    assert.equal(forgotC.ok, true);
    assert.equal(forgotC.counts.envelopeBlocks, 1);
    assert.equal(forgotC.counts.envelopes, 0, 'the shared envelope keeps its still-referenced block');
    assert.equal(await h.service.getEvidence(ev1, caller, { scope: 'task' }), undefined);
    const afterC = await h.service.getEnvelope(env.id, caller);
    assert.equal(afterC.id, env.id);
    assert.equal(afterC.blocks.length, 1);
    assert.equal(afterC.blocks[0].evidenceId, ev2);
    assert.equal(afterC.blocks[0].content, 'Shared envelope block two');
    assert.deepEqual(Array.from(afterC.evidenceIds), [ev2]);

    const forgotB = await h.service.forget(b.record.id, 'forget B', caller, 'task');
    assert.equal(forgotB.ok, true);
    assert.equal(forgotB.counts.envelopeBlocks, 1);
    assert.equal(forgotB.counts.envelopes, 1);
    assert.equal(await h.service.getEnvelope(env.id, caller), undefined, 'an envelope with no remaining blocks is deleted');
    assert.equal(await h.service.getEvidence(ev2, caller, { scope: 'task' }), undefined);
    assert.deepEqual(await h.service.listEnvelopes(caller), []);

    for (const summary of await h.service.listExportCopies()) {
      const copy = await h.service.getExportCopy(summary.id);
      const serialized = JSON.stringify(copy.payload);
      assert.equal(serialized.includes('Shared envelope block one'), false);
      assert.equal(serialized.includes('Shared envelope block two'), false);
      assert.equal(serialized.includes(ev1), false);
      assert.equal(serialized.includes(ev2), false);
    }
    assert.equal(existsSync(sourceFile), true);
    assert.equal(readFileSync(sourceFile, 'utf8'), 'local source for shared envelope\n');

    const orphanFile = join(h.dir, 'orphan-source.txt');
    writeFileSync(orphanFile, 'orphan source content\n');
    const orphan = await h.service.ingestEnvelope(envelopeInput({
      sourceKind: 'local_file', sourceId: 'orphan-file', sourceLocator: orphanFile,
      chunks: [{ content: 'Orphan envelope block', locator: `${orphanFile}#one` }],
    }), caller);
    const orphanCommitment = await h.service.rememberCandidate({
      kind: 'fact', content: 'Only commitment citing orphan envelope', scope: 'task', evidenceRefs: [orphan.envelope.evidenceIds[0]],
    }, caller);
    assert.equal(orphanCommitment.accepted, true);
    const orphanForgotten = await h.service.forget(orphanCommitment.record.id, 'forget orphan', caller, 'task');
    assert.equal(orphanForgotten.ok, true);
    assert.equal(orphanForgotten.counts.envelopeBlocks, 1);
    assert.equal(orphanForgotten.counts.envelopes, 1);
    assert.equal(await h.service.getEnvelope(orphan.envelope.id, caller), undefined);
    assert.equal(await h.service.getEvidence(orphan.envelope.evidenceIds[0], caller, { scope: 'task' }), undefined);
    assert.equal(readFileSync(orphanFile, 'utf8'), 'orphan source content\n');
  } finally { h.dispose(); }
});
test('forgetEnvelope removes an unreferenced envelope, its blocks, evidence and plugin-owned export/backup copies with explicit counts and boundary', async () => {
  const h = makeService();
  try {
    const sourceFile = join(h.dir, 'forget-source.txt');
    writeFileSync(sourceFile, 'forgotten source stays\n');
    const created = await h.service.ingestEnvelope(envelopeInput({
      sourceKind: 'local_file', sourceId: 'forget-file', sourceLocator: sourceFile,
      chunks: [
        { content: 'Forget envelope first block', locator: `${sourceFile}#one`, language: 'en' },
        { content: 'Forget envelope second block', locator: `${sourceFile}#two` },
      ],
    }), caller);
    assert.equal(created.ok, true, JSON.stringify(created));
    const env = created.envelope;
    const exportCopy = await h.service.createExport();
    const backupCopy = await h.service.createLocalBackup();
    for (const id of [exportCopy.id, backupCopy.id]) {
      const copy = await h.service.getExportCopy(id);
      assert.ok(JSON.stringify(copy.payload).includes('Forget envelope first block'));
    }
    const artifact = await h.service.recordConsolidationArtifact({
      sessionId: caller.sessionId,
      summary: 'Derived summary mentioning Forget envelope first block',
      generatorVersion: 'ticket-35-test',
    });
    assert.ok(artifact, 'a plugin-owned derived artifact exists before forget');
    const result = await h.service.forgetEnvelope(env.id, caller);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.deleted, true);
    assert.equal(result.envelopeId, env.id);
    assert.deepEqual({ ...result.counts }, {
      envelopes: 1, blocks: 2, evidence: 2, exportCopiesRewritten: 2, exportCopiesDeleted: 0, consolidationArtifacts: 1,
    });
    assert.equal(typeof result.boundary, 'string');
    assert.ok(result.boundary.length > 0, 'the result states the cleanup boundary explicitly');
    assert.equal(await h.service.getEnvelope(env.id, caller), undefined);
    assert.deepEqual(await h.service.listEnvelopes(caller), []);
    for (const evidenceId of env.evidenceIds) {
      assert.equal(await h.service.getEvidence(evidenceId, caller, { scope: 'task' }), undefined);
    }
    const copies = await h.service.listExportCopies();
    assert.equal(copies.length, 2);
    for (const summary of copies) {
      const copy = await h.service.getExportCopy(summary.id);
      const serialized = JSON.stringify(copy.payload);
      assert.equal(serialized.includes('Forget envelope first block'), false);
      assert.equal(serialized.includes('Forget envelope second block'), false);
      for (const evidenceId of env.evidenceIds) assert.equal(serialized.includes(evidenceId), false);
    }
    assert.equal(existsSync(sourceFile), true);
    assert.equal(readFileSync(sourceFile, 'utf8'), 'forgotten source stays\n');
    assert.deepEqual(await h.service.listConsolidationArtifacts(), [],
      'plugin-owned derived summaries that could synthesize deleted envelope content are cleared');

    const repeated = await h.service.forgetEnvelope(env.id, caller);
    const missing = await h.service.forgetEnvelope('env-does-not-exist', caller);
    assert.deepEqual(repeated, missing, 'a repeated forget is safe and indistinguishable from a missing id');
    assert.equal(repeated.ok, false);
    assert.equal(repeated.code, 'MEMORY_NOT_FOUND');
    assert.equal(repeated.deleted, false);
    assert.equal((await h.service.listExportCopies()).length, 2);

    const empty = await h.service.ingestEnvelope(envelopeInput({ sourceId: 'empty-forget', chunks: [] }), caller);
    assert.equal(empty.ok, true, JSON.stringify(empty));
    const emptyForgotten = await h.service.forgetEnvelope(empty.envelope.id, caller);
    assert.equal(emptyForgotten.ok, true, JSON.stringify(emptyForgotten));
    assert.equal(emptyForgotten.deleted, true);
    assert.equal(emptyForgotten.counts.envelopes, 1);
    assert.equal(emptyForgotten.counts.blocks, 0);
    assert.equal(emptyForgotten.counts.evidence, 0);
    assert.equal(await h.service.getEnvelope(empty.envelope.id, caller), undefined);
  } finally { h.dispose(); }
});

test('forgetEnvelope refuses while any envelope evidence is referenced by a commitment and makes zero partial deletions', async () => {
  const h = makeService();
  try {
    const created = await h.service.ingestEnvelope(envelopeInput({
      sourceKind: 'web_page', sourceId: 'referenced-env', sourceLocator: 'https://example.test/referenced',
      chunks: [
        { content: 'Referenced envelope first block', locator: 'https://example.test/referenced#1' },
        { content: 'Referenced envelope second block', locator: 'https://example.test/referenced#2' },
      ],
    }), caller);
    assert.equal(created.ok, true, JSON.stringify(created));
    const env = created.envelope;
    const first = await h.service.rememberCandidate({
      kind: 'fact', content: 'Commitment referencing first block', scope: 'task', evidenceRefs: [env.evidenceIds[0]],
    }, caller);
    assert.equal(first.accepted, true);
    const exportCopy = await h.service.createExport();
    const beforeCopy = JSON.stringify((await h.service.getExportCopy(exportCopy.id)).payload);

    const refused = await h.service.forgetEnvelope(env.id, caller);
    assert.equal(refused.ok, false);
    assert.equal(refused.code, 'MEMORY_CONFLICT');
    assert.equal(refused.deleted, false);
    assert.equal(refused.envelopeId, env.id);
    assert.equal(refused.referencedEvidenceCount, 1);
    assert.equal(typeof refused.reason, 'string');
    assert.match(refused.reason, /forget/i, 'the refusal explains that the referencing commitment must be forgotten first');
    assert.deepEqual(await h.service.getEnvelope(env.id, caller), env, 'neither the referenced nor the unreferenced second block is partially deleted');
    for (const evidenceId of env.evidenceIds) {
      assert.ok(await h.service.getEvidence(evidenceId, caller, { scope: 'task' }), 'all evidence survives a refused forget');
    }
    assert.equal(JSON.stringify((await h.service.getExportCopy(exportCopy.id)).payload), beforeCopy, 'export copies are untouched by a refused forget');

    const forgotten = await h.service.forget(first.record.id, 'release the reference', caller, 'task');
    assert.equal(forgotten.ok, true);
    const remaining = await h.service.getEnvelope(env.id, caller);
    assert.equal(remaining.blocks.length, 1);
    assert.equal(remaining.blocks[0].evidenceId, env.evidenceIds[1]);
    assert.equal(remaining.blocks[0].content, 'Referenced envelope second block');

    const deleted = await h.service.forgetEnvelope(env.id, caller);
    assert.equal(deleted.ok, true, JSON.stringify(deleted));
    assert.equal(deleted.deleted, true);
    assert.equal(deleted.counts.envelopes, 1);
    assert.equal(deleted.counts.blocks, 1);
    assert.equal(deleted.counts.evidence, 1);
    assert.equal(deleted.counts.exportCopiesRewritten, 1);
    assert.equal(await h.service.getEnvelope(env.id, caller), undefined);
    for (const summary of await h.service.listExportCopies()) {
      const serialized = JSON.stringify((await h.service.getExportCopy(summary.id)).payload);
      assert.equal(serialized.includes('Referenced envelope first block'), false);
      assert.equal(serialized.includes('Referenced envelope second block'), false);
      for (const evidenceId of env.evidenceIds) assert.equal(serialized.includes(evidenceId), false);
    }
  } finally { h.dispose(); }
});
test('re-ingesting a full snapshot after forget cascade-removed one block creates a new complete version', async () => {
  const h = makeService();
  try {
    const snapshot = envelopeInput({
      sourceKind: 'web_page',
      sourceId: 'partially-forgotten-page',
      sourceLocator: 'https://example.test/partially-forgotten',
      chunks: [
        { content: 'Snapshot block A cited by a commitment', locator: 'https://example.test/partially-forgotten#a' },
        { content: 'Snapshot block B stays in the shared envelope', locator: 'https://example.test/partially-forgotten#b' },
      ],
    });
    const first = await h.service.ingestEnvelope(snapshot, caller);
    assert.equal(first.ok, true, JSON.stringify(first));
    const original = first.envelope;
    const [evidenceA, evidenceB] = original.evidenceIds;
    const commitment = await h.service.rememberCandidate({
      kind: 'fact', content: 'Commitment citing snapshot block A', scope: 'task', evidenceRefs: [evidenceA],
    }, caller);
    assert.equal(commitment.accepted, true, JSON.stringify(commitment));
    const forgotten = await h.service.forget(commitment.record.id, 'forget the block A commitment', caller, 'task');
    assert.equal(forgotten.ok, true, JSON.stringify(forgotten));
    assert.equal(forgotten.counts.envelopeBlocks, 1);
    assert.equal(forgotten.counts.envelopes, 0, 'the shared envelope survives with block B');
    const partial = await h.service.getEnvelope(original.id, caller);
    assert.ok(partial);
    assert.equal(partial.blocks.length, 1);
    assert.deepEqual(partial.evidenceIds, [evidenceB]);
    assert.equal(await h.service.getEvidence(evidenceA, caller, { scope: 'task' }), undefined);

    h.advance(DAY);
    const reingested = await h.service.ingestEnvelope(snapshot, caller);
    assert.equal(reingested.ok, true, JSON.stringify(reingested));
    assert.equal(reingested.reused, false, 'a partially cascade-deleted envelope cannot satisfy the full snapshot');
    assert.notEqual(reingested.envelope.id, original.id);
    assert.equal(reingested.envelope.previousEnvelopeId, original.id);
    assert.equal(reingested.envelope.stale, false);
    assert.equal(reingested.envelope.sourceHash, original.sourceHash, 'the same full snapshot keeps the same source hash');
    assert.deepEqual(reingested.envelope.blocks.map((block) => block.content), [
      'Snapshot block A cited by a commitment', 'Snapshot block B stays in the shared envelope',
    ]);
    assert.equal(reingested.envelope.blocks.length, 2);
    assert.equal(reingested.envelope.blocks.some((block) => block.evidenceId === evidenceB), false,
      'the new version receives fresh evidence ids for every block');
    assert.equal(new Set(reingested.envelope.evidenceIds).size, 2);
    assert.equal(reingested.envelope.evidenceIds.includes(evidenceA), false);
    for (const block of reingested.envelope.blocks) {
      const evidence = await h.service.getEvidence(block.evidenceId, caller, { scope: 'task' });
      assert.ok(evidence, 'each block of the new version has readable evidence');
      assert.equal(evidence.excerpt, block.content);
    }
    const old = await h.service.getEnvelope(original.id, caller);
    assert.equal(old.stale, true, 'the surviving envelope with a missing block is no longer a reusable current snapshot');
    assert.equal(old.staleReason, 'evidence_forgotten');
    assert.equal(old.blocks.length, 1);
    assert.deepEqual(old.evidenceIds, [evidenceB]);

    const duplicate = await h.service.ingestEnvelope(snapshot, caller);
    assert.equal(duplicate.ok, true, JSON.stringify(duplicate));
    assert.equal(duplicate.reused, true);
    assert.equal(duplicate.envelope.id, reingested.envelope.id);
  } finally { h.dispose(); }
});
