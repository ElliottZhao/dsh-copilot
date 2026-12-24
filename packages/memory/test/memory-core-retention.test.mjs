import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DomainError } from 'dsh-copilot-contracts';
import { NapiMemoryModule } from '../dist/adapters/napi-memory-module.js';
import { NapiMemoryAdministration } from '../dist/adapters/memory-admin.js';
import { createSkillPublicationGate, runMemoryBackgroundPass } from '../dist/adapters/background-host.js';

const actor = {
  principal: { id: 'owner', kind: 'owner' },
  scopes: [{ kind: 'user', id: 'owner' }, { kind: 'project', id: 'proj-alpha' }, { kind: 'session', id: 'sess-alpha' }],
  isSubagent: false, roles: ['owner'],
};
const project = [{ kind: 'project', id: 'proj-alpha' }];
const ctx = (requestId) => ({ actor, purpose: 'tool', requestId });
const tempDir = (label) => mkdtempSync(join(tmpdir(), 'dsh-memory-retention-' + label + '-'));
function mutableClock(iso) { let value = iso; return { now: () => value, monotonicNowMs: () => 0, set(next) { value = next; } }; }
function sequentialIds() { let next = 0; return { next(prefix) { next += 1; return prefix + '_' + next; } }; }
async function rejection(promise) {
  return promise.then(() => { throw new Error('expected rejection'); }, (error) => error);
}
function assertDomain(error, code, retryable = false) {
  assert.ok(error instanceof DomainError, 'must be a DomainError: ' + String(error?.stack ?? error));
  assert.equal(error.code, code);
  assert.equal(error.retryable, retryable);
  return error;
}
function envelope(sourceId, content, recordedAt) {
  return { action: 'envelope', envelope: {
    sourceKind: 'session_log', sourceId, sourceLocator: 'session://sess-alpha/events/' + sourceId,
    recordedAt, occurredAt: recordedAt, scope: { kind: 'project', id: 'proj-alpha' },
    blocks: [{ ordinal: 0, content, locator: 'message:1' }],
  } };
}
const publication = (outboxId, name, content, action = 'upsert') => ({
  action,
  publication: { outboxId, skillName: name, description: 'Repository workflow skill', content, scope: { kind: 'project', id: 'proj-alpha' }, version: '1.0.0', modelInvocable: true },
});

test('napi govern lifecycle, forget cascade, export/import, copies and maintenance are real end to end', async () => {
  const dir = tempDir('napi-e2e');
  const dbPath = join(dir, 'source.sqlite');
  const clock = mutableClock('2026-12-23T10:00:00.000Z');
  const module = await NapiMemoryModule.open({ databasePath: dbPath, clock, ids: sequentialIds(), busyTimeoutMs: 500, readers: 2 });
  const ingested = await module.ingest(envelope('s1', 'Native governance keeps durable history.', '2026-12-23T10:00:00.000Z'), ctx('ingest'));
  assert.equal(ingested.ok, true);
  const remembered = await module.remember({ action: 'candidate', input: {
    content: 'Native governance keeps durable history.', kind: 'fact', scope: { kind: 'project', id: 'proj-alpha' },
    evidenceRefs: [ingested.evidenceIds[0]], confidence: 0.7,
  } }, ctx('remember'));
  const id = remembered.record.id;
  assert.equal(remembered.record.status, 'candidate');

  const confirmed = await module.govern({ action: 'confirm', id, reason: 'user verified' }, ctx('confirm'));
  assert.equal(confirmed.ok, true);
  assert.equal(confirmed.record.status, 'active');
  assert.equal(confirmed.record.flags.userConfirmed, true);
  assert.equal(confirmed.record.actionable, true);
  const corrected = await module.govern({ action: 'correct', id, content: 'Native governance keeps durable, audited history.', reason: 'clarify' }, ctx('correct'));
  assert.equal(corrected.ok, true, JSON.stringify(corrected));
  assert.equal(corrected.record.status, 'active');
  assert.equal(corrected.record.content, 'Native governance keeps durable, audited history.');
  const old = await module.govern({ action: 'get', id }, ctx('get-old'));
  assert.equal(old.record.status, 'superseded');
  const invalid = await rejection(module.govern({ action: 'reject', id, reason: 'should be refused' }, ctx('reject-active')));
  assertDomain(invalid, 'MEMORY_INVALID_TRANSITION');

  const exported = await module.transfer({ action: 'export' }, ctx('export'));
  assert.equal(exported.ok, true);
  assert.equal(exported.document.format, 'dsh-copilot-memory-transfer');
  assert.equal(exported.document.data.commitments.length, 2, 'superseded original plus corrected active memory');
  assert.equal(exported.document.data.evidence.length, 3, 'candidate primary plus referenced original evidence, and the correction evidence');

  const backup = await module.transfer({ action: 'create-backup' }, ctx('backup'));
  assert.equal(backup.ok, true);
  assert.equal(backup.copy.kind, 'backup');
  assert.equal(backup.copy.sha256.length, 64);
  const copies = await module.transfer({ action: 'list-copies' }, ctx('copies'));
  assert.equal(copies.copies.length, 1);
  const fetched = await module.transfer({ action: 'get-copy', id: backup.copy.id }, ctx('get-copy'));
  assert.equal(fetched.document.data.commitments.length, 2);

  const forgot = await module.govern({ action: 'forget', id: corrected.record.id, reason: 'user requested erasure', target: 'commitment' }, ctx('forget'));
  assert.equal(forgot.ok, true);
  assert.equal(forgot.deleted, true);
  const missing = assertDomain(await rejection(module.govern({ action: 'get', id: corrected.record.id }, ctx('get-forgotten'))), 'MEMORY_NOT_FOUND');
  assert.equal(missing.message.includes('audited history'), false);
  const afterForget = await module.transfer({ action: 'export' }, ctx('export-after'));
  assert.equal(afterForget.document.data.commitments.length, 1, 'only the superseded original remains');
  assert.equal(JSON.stringify(afterForget.document).includes('audited history'), false);
  const rewrittenCopy = await module.transfer({ action: 'get-copy', id: backup.copy.id }, ctx('get-copy-after'));
  assert.equal(JSON.stringify(rewrittenCopy.document).includes('audited history'), false, 'stored copies are scrubbed');

  const retention = await module.maintain({ action: 'retention' }, ctx('retention'));
  assert.equal(retention.ok, true);
  assert.equal(retention.retention.expiredCandidates, 0);
  const index = await module.maintain({ action: 'rebuild-index' }, ctx('rebuild'));
  assert.equal(index.ok, true);
  assert.equal(index.index.repaired, true);
  const verify = await module.maintain({ action: 'verify-index' }, ctx('verify'));
  assert.equal(verify.index.ok, true);
  assert.equal(verify.index.missing, 0);
  const storage = await module.maintain({ action: 'storage', compact: true }, ctx('storage'));
  assert.equal(storage.ok, true);
  assert.ok(storage.maintenance.databaseBytesAfter > 0);
  const status = await module.maintain({ action: 'status' }, ctx('status'));
  assert.equal(status.status.open, true);
  assert.equal(status.status.schemaVersion, 10);
  assert.equal(status.status.recordCount, 1);
  const audit = await new NapiMemoryAdministration(module).inspectAudit({ kind: 'deletion' }, ctx('audit-deletion'));
  assert.equal(audit.entries.length, 1);
  assert.equal(audit.entries[0].outcome, 'deleted');
  assert.equal(JSON.stringify(audit).includes('audited history'), false, 'audit rows carry counters, never deleted content');
  await module.close();

  // A fresh target imports the exported document with idempotent replay.
  const target = await NapiMemoryModule.open({ databasePath: join(dir, 'target.sqlite'), clock, ids: sequentialIds() });
  const imported = await target.transfer({ action: 'import', document: afterForget.document }, ctx('import'));
  assert.equal(imported.ok, true);
  assert.equal(imported.imported.commitments, 1);
  const replay = await target.transfer({ action: 'import', document: afterForget.document }, ctx('import-replay'));
  assert.equal(replay.imported.commitments, 0);
  const recalled = await target.recall({ query: 'Native governance', scopes: project, includeHistory: true }, ctx('recall-imported'));
  assert.equal(recalled.total, 1);
  await target.close();

  // The adapter accepts the old top-level export payload and wraps it for the versioned Rust DTO.
  const legacyPayload = { ...afterForget.document.data, format: 'dsh-copilot-memory-export', formatVersion: 2, exportedAt: afterForget.document.exportedAt, includesSecrets: false };
  const legacyTarget = await NapiMemoryModule.open({ databasePath: join(dir, 'legacy-target.sqlite'), clock, ids: sequentialIds() });
  const legacyImported = await legacyTarget.transfer({ action: 'import', document: legacyPayload }, ctx('legacy-import'));
  assert.equal(legacyImported.ok, true, JSON.stringify(legacyImported));
  assert.equal(legacyImported.imported.commitments, 1);
  assert.equal(legacyImported.imported.evidence, 2);
  assert.equal((await legacyTarget.recall({ query: 'Native governance', scopes: project, includeHistory: true }, ctx('legacy-recall'))).total, 1);
  await legacyTarget.close();
  rmSync(dir, { recursive: true, force: true });
});

test('napi chunked transfer is resumable, idempotent, abortable and rejects bad receipts or payloads', async () => {
  const dir = tempDir('stream');
  const dbPath = join(dir, 'source.sqlite');
  const clock = mutableClock('2026-12-23T10:00:00.000Z');
  const source = await NapiMemoryModule.open({ databasePath: dbPath, clock, ids: sequentialIds() });
  const ingested = await source.ingest(envelope('s1', 'Chunked memory transfer survives interruption.', '2026-12-23T10:00:00.000Z'), ctx('ingest'));
  await source.remember({ action: 'candidate', input: { content: 'Chunked memory transfer survives interruption.', kind: 'fact', scope: { kind: 'project', id: 'proj-alpha' }, evidenceRefs: [ingested.evidenceIds[0]] } }, ctx('remember'));
  const begun = await source.beginExport('export-js', ctx('begin-export'));
  assert.equal(begun.ok, true);
  assert.equal(begun.totalStaged, 4);
  const entries = [];
  let cursor = 0;
  for (let guard = 0; guard < 10; guard += 1) {
    const chunk = await source.exportChunk('export-js', cursor, 1, ctx('chunk-' + guard));
    assert.equal(chunk.ok, true);
    entries.push(...chunk.entries);
    const replay = await source.exportChunk('export-js', cursor, 1, ctx('chunk-replay-' + guard));
    assert.deepEqual(replay.entries, chunk.entries);
    cursor = chunk.nextCursor;
    if (chunk.done) break;
  }
  assert.equal(entries.length, 4);
  await source.close();

  const targetPath = join(dir, 'target.sqlite');
  let target = await NapiMemoryModule.open({ databasePath: targetPath, clock, ids: sequentialIds() });
  const staged = await target.beginImport({ sessionId: 'import-js', format: 'dsh-copilot-memory-transfer', formatVersion: 1, exportedAt: clock.now() }, ctx('begin-import'));
  assert.equal(staged.state, 'staging');
  const part = await target.importChunk('import-js', 1, entries.slice(2), ctx('chunk-1'));
  assert.equal(part.accepted, 2);
  const partAgain = await target.importChunk('import-js', 1, entries.slice(2), ctx('chunk-1-again'));
  assert.equal(partAgain.totalStaged, 2);
  const conflict = assertDomain(await rejection(target.importChunk('import-js', 1, [], ctx('chunk-conflict'))), 'CONFLICT');
  assert.equal(conflict.message.includes('Chunked memory'), false);
  await target.close();
  target = await NapiMemoryModule.open({ databasePath: targetPath, clock, ids: sequentialIds() });
  const resumed = await target.importStatus('import-js', ctx('status'));
  assert.equal(resumed.state, 'staging');
  assert.equal(resumed.totalStaged, 2);
  assert.equal((await target.importChunk('import-js', 0, entries.slice(0, 2), ctx('chunk-0'))).totalStaged, 4);
  const committed = await target.commitImport('import-js', ctx('commit'));
  assert.equal(committed.ok, true);
  assert.equal(committed.state, 'committed');
  assert.equal(committed.imported.commitments, 1);
  assert.equal(committed.imported.evidence, 2);
  const again = await target.commitImport('import-js', ctx('commit-again'));
  assert.equal(again.imported.commitments, 1);
  const recalled = await target.recall({ query: 'Chunked', scopes: project }, ctx('recall'));
  assert.equal(recalled.total, 1);

  // Aborting staged data leaves no session and no rows; invalid credentials/format are rejected.
  await target.beginImport({ sessionId: 'import-abort', format: 'dsh-copilot-memory-transfer', formatVersion: 1, exportedAt: clock.now() }, ctx('begin-abort'));
  await target.importChunk('import-abort', 0, entries.slice(0, 1), ctx('chunk-abort'));
  const aborted = await target.abortImport('import-abort', ctx('abort'));
  assert.equal(aborted.ok, true);
  assertDomain(await rejection(target.importStatus('import-abort', ctx('status-abort'))), 'MEMORY_NOT_FOUND');
  assertDomain(await rejection(target.beginImport({ sessionId: 'bad-secret', format: 'dsh-copilot-memory-transfer', formatVersion: 1, exportedAt: clock.now(), includesSecrets: true }, ctx('bad-secret'))), 'MEMORY_INVALID_INPUT');
  assertDomain(await rejection(target.beginImport({ sessionId: 'future', format: 'dsh-copilot-memory-transfer', formatVersion: 9, exportedAt: clock.now() }, ctx('future'))), 'UNSUPPORTED');
  // A failed commit discards its staging session and leaves the target unchanged.
  const snapshot = await target.transfer({ action: 'export' }, ctx('snap'));
  await target.beginImport({ sessionId: 'import-bad', format: 'dsh-copilot-memory-transfer', formatVersion: 1, exportedAt: clock.now() }, ctx('begin-bad'));
  const badEntries = structuredClone(entries);
  for (const entry of badEntries) if (entry.collection === 'commitments') entry.value.content = null;
  await target.importChunk('import-bad', 0, badEntries, ctx('bad-chunk'));
  assertDomain(await rejection(target.commitImport('import-bad', ctx('bad-commit'))), 'MEMORY_INVALID_INPUT');
  assertDomain(await rejection(target.importStatus('import-bad', ctx('bad-status'))), 'MEMORY_NOT_FOUND');
  const after = await target.transfer({ action: 'export' }, ctx('snap-after'));
  assert.deepEqual(after.document.data.commitments, snapshot.document.data.commitments);
  await target.close();
  rmSync(dir, { recursive: true, force: true });
});

test('background queue and outbox drive TS host ports, validate receipts and never spin retries', async () => {
  const dir = tempDir('background');
  const clock = mutableClock('2026-12-23T10:00:00.000Z');
  const module = await NapiMemoryModule.open({ databasePath: join(dir, 'memory.sqlite'), clock, ids: sequentialIds() });
  const capture = await module.background({ action: 'enqueue', idempotencyKey: 'capture:sess-alpha:1', kind: 'capture', payload: { sessionId: 'sess-alpha', turn: 1 } }, ctx('enqueue-capture'));
  assert.equal(capture.ok, true);
  assert.equal(capture.job.status, 'pending');
  const replay = await module.background({ action: 'enqueue', idempotencyKey: 'capture:sess-alpha:1', kind: 'capture', payload: { sessionId: 'sess-alpha', turn: 1 } }, ctx('enqueue-capture-replay'));
  assert.equal(replay.job.id, capture.job.id);
  assertDomain(await rejection(module.background({ action: 'enqueue', idempotencyKey: 'capture:sess-alpha:1', kind: 'capture', payload: { sessionId: 'other' } }, ctx('enqueue-conflict'))), 'CONFLICT');
  const reflect = await module.background({ action: 'enqueue', idempotencyKey: 'reflect:task:1', kind: 'reflect', payload: { taskId: 'task-1' }, maxAttempts: 2 }, ctx('enqueue-reflect'));
  const consolidate = await module.background({ action: 'enqueue', idempotencyKey: 'consolidate:1', kind: 'consolidate', payload: { scope: 'all' } }, ctx('enqueue-consolidate'));
  const outbox = await module.outbox({ action: 'enqueue', idempotencyKey: 'skill:workflow:1', kind: 'skill-publication', payload: publication('pub_js_1', 'memory-workflow-js', 'Use the Rust memory core from TypeScript.') }, ctx('enqueue-outbox'));
  assert.equal(outbox.ok, true);
  assert.equal(outbox.entry.maxAttempts, 3);
  assertDomain(await rejection(module.outbox({ action: 'enqueue', idempotencyKey: 'skill:secret', kind: 'skill-publication', payload: publication('pub_secret', 'secret', 'sk-abcdefghijklmnopqrstuvwxyz012345') }, ctx('enqueue-secret'))), 'MEMORY_CONTENT_BLOCKED');

  const registerCalls = [];
  let disposed = 0;
  let invalidated = 0;
  const skillsHost = {
    registerProvider(create) {
      const provider = create({ signal: new AbortController().signal, invalidate() { invalidated += 1; } });
      registerCalls.push(provider);
      return () => { disposed += 1; };
    },
  };
  const gate = createSkillPublicationGate(skillsHost);
  const seen = [];
  let reflectAttempts = 0;
  const result = await runMemoryBackgroundPass(module, {
    workerId: 'ts-host', leaseMs: 5000, maxJobs: 4, publicationGate: gate,
    handlers: {
      capture: async (job) => { seen.push(job.id); return { captured: true, turn: job.payload.turn }; },
      consolidate: async () => { throw new DomainError('MEMORY_LEDGER_UNAVAILABLE', 'model unavailable', { retryable: true }); },
      reflect: async () => { reflectAttempts += 1; throw new DomainError('MEMORY_LEDGER_UNAVAILABLE', 'model unavailable', { retryable: true }); },
    },
  }, ctx('pass-1'));
  assert.equal(result.claimedJobs, 3);
  assert.equal(result.completedJobs, 1);
  assert.equal(result.failedJobs, 2);
  assert.equal(result.claimedOutbox, 1);
  assert.equal(result.publishedOutbox, 1);
  assert.deepEqual(seen, [capture.job.id]);
  const captureJob = await module.background({ action: 'get', id: capture.job.id }, ctx('get-capture'));
  assert.equal(captureJob.job.status, 'completed');
  assert.deepEqual(captureJob.job.result, { captured: true, turn: 1 });
  const consolidateJob = await module.background({ action: 'get', id: consolidate.job.id }, ctx('get-consolidate'));
  assert.equal(consolidateJob.job.status, 'failed', 'default maxAttempts is one');
  assert.equal(consolidateJob.job.lastErrorCode, 'MEMORY_LEDGER_UNAVAILABLE');
  const reflectJob = await module.background({ action: 'get', id: reflect.job.id }, ctx('get-reflect'));
  assert.equal(reflectJob.job.status, 'pending');
  assert.equal(reflectJob.job.attempts, 1);
  assert.equal(reflectJob.job.lastErrorCode, 'MEMORY_LEDGER_UNAVAILABLE');
  const delivered = await module.outbox({ action: 'get', id: outbox.entry.id }, ctx('get-outbox'));
  assert.equal(delivered.entry.status, 'delivered');
  assert.deepEqual(delivered.entry.receipt, { publicationId: 'pub_js_1', status: 'published' });
  const provider = registerCalls.at(-1);
  assert.equal(provider.name, 'dsh-copilot-memory-published');
  assert.deepEqual((await provider.list()).map((candidate) => candidate.name), ['memory-workflow-js']);
  const published = await provider.get({ name: 'memory-workflow-js' });
  assert.equal(published.content, 'Use the Rust memory core from TypeScript.');
  assert.equal(published.invocation.modelInvocable, true, 'the approved publication payload reaches the host provider');
  assert.ok(invalidated >= 1 && disposed >= 1);

  // A second immediate pass claims nothing: pending retry backoff is owned by the Rust queue.
  const noStorm = await runMemoryBackgroundPass(module, {
    workerId: 'ts-host', leaseMs: 5000, maxJobs: 4, publicationGate: gate,
    handlers: { reflect: async () => { reflectAttempts += 1; return { reflected: true }; } },
  }, ctx('pass-2'));
  assert.equal(noStorm.claimedJobs, 0);
  assert.equal(reflectAttempts, 1, 'the already-failed attempt is not retried by the immediate pass');
  clock.set('2026-12-23T10:02:00.000Z');
  const retried = await runMemoryBackgroundPass(module, {
    workerId: 'ts-host', leaseMs: 5000, maxJobs: 4, publicationGate: gate,
    handlers: { reflect: async () => { reflectAttempts += 1; return { reflected: true }; } },
  }, ctx('pass-3'));
  assert.equal(retried.completedJobs, 1);
  assert.equal(reflectAttempts, 2);
  assert.equal((await module.background({ action: 'get', id: reflect.job.id }, ctx('get-reflect-done'))).job.status, 'completed');

  // Withdrawal is another Rust-recorded outbox intent that the TS publication gate applies and reports back.
  const withdraw = await module.outbox({ action: 'enqueue', idempotencyKey: 'skill:workflow:withdraw', kind: 'skill-publication', payload: publication('pub_js_2', 'memory-workflow-js', 'Use the Rust memory core from TypeScript.', 'withdraw') }, ctx('enqueue-withdraw'));
  const withdrawn = await runMemoryBackgroundPass(module, { workerId: 'ts-host', leaseMs: 5000, maxJobs: 1, publicationGate: gate, handlers: {} }, ctx('pass-4'));
  assert.equal(withdrawn.publishedOutbox, 1);
  assert.deepEqual(await registerCalls.at(-1).list(), []);
  assert.equal((await module.outbox({ action: 'get', id: withdraw.entry.id }, ctx('get-withdraw'))).entry.status, 'delivered');
  // Wrong receipts never reach delivered.
  const lease = await module.outbox({ action: 'enqueue', idempotencyKey: 'skill:workflow:3', kind: 'skill-publication', payload: publication('pub_js_3', 'memory-workflow-js-3', 'Skill content') }, ctx('enqueue-3'));
  const claimed = await module.outbox({ action: 'claim', workerId: 'ts-host', leaseMs: 5000, limit: 1 }, ctx('claim-3'));
  const leasedEntry = claimed.entries[0];
  assertDomain(await rejection(module.outbox({ action: 'ack', id: leasedEntry.id, workerId: 'ts-host', leaseToken: leasedEntry.leaseToken, receipt: { publicationId: 'wrong', status: 'published' } }, ctx('ack-wrong'))), 'MEMORY_INVALID_INPUT');
  assert.equal((await module.outbox({ action: 'get', id: lease.entry.id }, ctx('get-still-leased'))).entry.status, 'leased');
  const acked = await module.outbox({ action: 'ack', id: leasedEntry.id, workerId: 'ts-host', leaseToken: leasedEntry.leaseToken, receipt: { publicationId: 'pub_js_3', status: 'published' } }, ctx('ack-right'));
  assert.equal(acked.entry.status, 'delivered');
  const replayAck = await module.outbox({ action: 'ack', id: leasedEntry.id, workerId: 'ts-host', leaseToken: leasedEntry.leaseToken, receipt: { publicationId: 'pub_js_3', status: 'published' } }, ctx('ack-replay'));
  assert.equal(replayAck.entry.status, 'delivered');
  gate.dispose();
  assert.ok(disposed >= 1);
  await module.close();
  rmSync(dir, { recursive: true, force: true });
});

test('native tombstone audit keeps content-free records after terminal background retention purges the queue', async () => {
  const dir = tempDir('tombstones');
  const clock = mutableClock('2026-12-23T10:00:00.000Z');
  const module = await NapiMemoryModule.open({ databasePath: join(dir, 'memory.sqlite'), clock, ids: sequentialIds() });
  const enqueued = await module.background({ action: 'enqueue', idempotencyKey: 'capture:tombstone:1', kind: 'capture',
    payload: { sessionId: 'sess-alpha', turn: 1, marker: 'TOP_SECRET_E2E_PAYLOAD' } }, ctx('enqueue-tombstone'));
  const claimed = await module.background({ action: 'claim', workerId: 'tomb-worker', leaseMs: 5000, kinds: ['capture'], limit: 1 }, ctx('claim-tombstone'));
  assert.equal(claimed.jobs.length, 1);
  const job = claimed.jobs[0];
  const completed = await module.background({ action: 'complete', id: job.id, workerId: 'tomb-worker', leaseToken: job.leaseToken,
    result: { marker: 'TOP_SECRET_E2E_RESULT' } }, ctx('complete-tombstone'));
  assert.equal(completed.job.status, 'completed');
  const early = await module.maintain({ action: 'background-retention' }, ctx('tombstone-early'));
  assert.equal(early.background.expiredTerminalRemoved, 0);
  assert.equal(early.background.tombstonesRecorded, 0);
  assert.deepEqual((await module.maintain({ action: 'background-tombstones' }, ctx('tombstone-none'))).tombstones, { total: 0, tombstones: [] });
  clock.set('2026-12-31T10:00:00.000Z');
  const swept = await module.maintain({ action: 'background-retention' }, ctx('tombstone-sweep'));
  assert.equal(swept.background.expiredTerminalRemoved, 1);
  assert.equal(swept.background.tombstonesRecorded, 1);
  const report = await module.maintain({ action: 'background-tombstones' }, ctx('tombstone-list'));
  assert.equal(report.action, 'background-tombstones');
  assert.equal(report.tombstones.total, 1);
  const entry = report.tombstones.tombstones[0];
  assert.equal(entry.jobId, job.id);
  assert.equal(entry.kind, 'capture');
  assert.equal(entry.status, 'completed');
  assert.equal(entry.purgeReason, 'terminal-ttl-expired');
  assert.equal(entry.purgedAt, '2026-12-31T10:00:00.000Z');
  assert.equal(entry.attempts, 1);
  const serialized = JSON.stringify(report);
  assert.equal(serialized.includes('TOP_SECRET_E2E_PAYLOAD'), false);
  assert.equal(serialized.includes('TOP_SECRET_E2E_RESULT'), false);
  assert.equal(serialized.includes('sess-alpha'), false);
  const again = await module.maintain({ action: 'background-retention' }, ctx('tombstone-again'));
  assert.equal(again.background.tombstonesRecorded, 0);
  assert.equal((await module.maintain({ action: 'background-tombstones' }, ctx('tombstone-still'))).tombstones.total, 1);
  await module.close();
  rmSync(dir, { recursive: true, force: true });
});
