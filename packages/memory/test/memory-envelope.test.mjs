import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryLedger, MemoryService, resolveMemoryConfig } from '../dist/index.js';
import { openRawDb } from '../test-support/db-faults.mjs';
import {
  cleanupHome, makeFakeCredentials, makeFakeSkills, makeFakeTools, makeTempHome, mountMemory, withEnv,
} from '../test-support/harness.mjs';

const T0 = '2026-05-01T12:00:00.000Z';

function makeService(config = {}, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-envelope-'));
  const ledger = new MemoryLedger(join(dir, 'memory.sqlite'));
  let now = new Date(T0);
  let nextId = 0;
  const idGenerator = options.idGenerator ?? ((prefix = 'id') => `${prefix}-${++nextId}`);
  const clock = options.clock ?? (() => now);
  const service = new MemoryService(ledger, resolveMemoryConfig(config), { clock, idGenerator });
  return {
    dir,
    file: join(dir, 'memory.sqlite'),
    ledger,
    service,
    setNow(value) { now = new Date(value); },
    dispose() {
      try { ledger.close(); } catch {}
      try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
    },
  };
}

const caller = { userId: 'owner', sessionId: 's1', projectId: 'proj-1', taskId: 's1:turn:1' };

function pageInput(overrides = {}) {
  return {
    schemaVersion: 1,
    sourceKind: 'web_page',
    sourceId: 'page-1',
    sourceLocator: 'https://example.test/article',
    chunks: [{ content: 'Alpha page content', locator: 'https://example.test/article#p1', language: 'en' }],
    ...overrides,
  };
}

test('ingestEnvelope persists an immutable envelope DTO readable by getEnvelope and listEnvelopes', async () => {
  const h = makeService();
  try {
    assert.equal(typeof h.service.ingestEnvelope, 'function');
    assert.equal(typeof h.service.getEnvelope, 'function');
    assert.equal(typeof h.service.listEnvelopes, 'function');
    const result = await h.service.ingestEnvelope(pageInput({
      chunks: [{ content: '  Alpha   page\ncontent  ', locator: 'https://example.test/article#p1', language: 'en' }],
    }), caller);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.reused, false);
    const env = result.envelope;
    assert.ok(env);
    assert.equal(typeof env.id, 'string');
    assert.equal(env.schemaVersion, 1);
    assert.equal(env.sourceKind, 'web_page');
    assert.equal(env.sourceId, 'page-1');
    assert.equal(env.sourceLocator, 'https://example.test/article');
    assert.match(env.sourceHash, /^[0-9a-f]{64}$/);
    assert.equal(env.recordedAt, T0);
    assert.equal(env.occurredAt, undefined);
    assert.equal(env.sourceTrust, 'external_untrusted');
    assert.equal(env.sensitivity, 'normal');
    assert.deepEqual(env.scope, { type: 'task', id: caller.taskId });
    assert.equal(env.completeness, 'complete');
    assert.deepEqual(env.flags, []);
    assert.deepEqual(env.derivation, []);
    assert.equal(env.truncated, false);
    assert.equal(env.stale, false);
    assert.equal(env.retentionStatus, 'active');
    assert.equal(env.blocks.length, 1);
    assert.equal(env.blocks[0].content, 'Alpha page content');
    assert.equal(env.blocks[0].locator, 'https://example.test/article#p1');
    assert.equal(env.blocks[0].language, 'en');
    assert.equal(env.blocks[0].truncated, false);
    assert.equal(env.blocks[0].sourceTrust, 'external_untrusted');
    assert.equal(env.blocks[0].retentionStatus, 'active');
    assert.equal(typeof env.blocks[0].evidenceId, 'string');
    assert.deepEqual(env.evidenceIds, [env.blocks[0].evidenceId]);
    assert.equal(Object.isFrozen(env), true, 'returned envelope DTO is immutable');
    assert.equal(Object.isFrozen(env.blocks), true);
    assert.equal(Object.isFrozen(env.blocks[0]), true);
    assert.equal(Object.isFrozen(env.scope), true);

    const read = await h.service.getEnvelope(env.id, caller);
    assert.deepEqual(read, env);
    assert.equal(await h.service.getEnvelope('env_missing', caller), undefined);
    assert.equal(await h.service.getEnvelope(env.id, { userId: 'other', sessionId: 's2', taskId: 's2:turn:1' }), undefined);
    const listed = await h.service.listEnvelopes(caller);
    assert.deepEqual(listed, [env]);
    assert.equal((await h.service.listEnvelopes({ userId: 'other', sessionId: 's2', taskId: 's2:turn:1' })).length, 0);
  } finally { h.dispose(); }
});

test('default envelope scope prefers task then session, explicit task/session bind to host ids, and unconfirmed project/user scopes fail closed', async () => {
  const h = makeService();
  try {
    const noScope = await h.service.ingestEnvelope(pageInput(), caller);
    assert.equal(noScope.ok, true, JSON.stringify(noScope));
    assert.deepEqual(noScope.envelope.scope, { type: 'task', id: caller.taskId });
    const sessionOnlyCaller = { userId: 'owner', sessionId: 'session-only' };
    const sessionOnly = await h.service.ingestEnvelope(pageInput({ sourceId: 'session-default' }), sessionOnlyCaller);
    assert.equal(sessionOnly.ok, true, JSON.stringify(sessionOnly));
    assert.deepEqual(sessionOnly.envelope.scope, { type: 'session', id: 'session-only' });
    await expectRejected(h, pageInput({ sourceId: 'unscoped-default' }), 'MEMORY_SCOPE_UNAVAILABLE', { userId: 'owner', projectId: 'proj-1' });
    const sessionExplicit = await h.service.ingestEnvelope(pageInput({ sourceId: 'session-explicit', scope: 'session' }), sessionOnlyCaller);
    assert.equal(sessionExplicit.ok, true, JSON.stringify(sessionExplicit));
    assert.deepEqual(sessionExplicit.envelope.scope, { type: 'session', id: 'session-only' });
    const taskExplicit = await h.service.ingestEnvelope(pageInput({ sourceId: 'task-explicit', scope: { type: 'task', id: caller.taskId } }), caller);
    assert.equal(taskExplicit.ok, true, JSON.stringify(taskExplicit));
    await expectRejected(h, pageInput({ sourceId: 'bad-id', scope: { type: 'task', id: 'someone-else-task' } }), 'MEMORY_SCOPE_INVALID');
    await expectRejected(h, pageInput({ sourceId: 'bad-session', scope: { type: 'session', id: 'not-my-session' } }), 'MEMORY_SCOPE_INVALID');
    await expectRejected(h, pageInput({ sourceId: 'bad-scope-shape', scope: { type: 'task', extra: true } }), 'MEMORY_INVALID_INPUT');
    await expectRejected(h, pageInput({ sourceId: 'bad-confirm-type', scopeConfirmed: 'yes' }), 'MEMORY_INVALID_INPUT');
    await expectRejected(h, pageInput({ sourceId: 'project-unconfirmed', scope: 'project' }), 'MEMORY_PROMOTION_REQUIRES_CONFIRMATION');
    await expectRejected(h, pageInput({ sourceId: 'project-false', scope: 'project', scopeConfirmed: false }), 'MEMORY_PROMOTION_REQUIRES_CONFIRMATION');
    await expectRejected(h, pageInput({ sourceId: 'user-unconfirmed', scope: 'user' }), 'MEMORY_PROMOTION_REQUIRES_CONFIRMATION');
    await expectRejected(h, pageInput({ sourceId: 'user-false', scope: { type: 'user', id: 'owner' }, scopeConfirmed: false }), 'MEMORY_PROMOTION_REQUIRES_CONFIRMATION');
    await expectRejected(h, pageInput({ sourceId: 'project-wrong-id', scope: { type: 'project', id: 'other-project' }, scopeConfirmed: true }), 'MEMORY_SCOPE_INVALID');
    await expectRejected(h, pageInput({ sourceId: 'user-wrong-id', scope: { type: 'user', id: 'other-user' }, scopeConfirmed: true }), 'MEMORY_SCOPE_INVALID');
   assert.equal(await h.service.getEnvelope(noScope.envelope.id, sessionOnlyCaller), undefined, 'task-scoped envelope is not visible from a session-only caller');
    assert.equal((await h.service.getEnvelope(sessionOnly.envelope.id, sessionOnlyCaller))?.id, sessionOnly.envelope.id);
    assert.equal((await h.service.getEnvelope(sessionOnly.envelope.id, { userId: 'other', sessionId: 'session-only' }))?.id, sessionOnly.envelope.id, 'session scope follows host-resolved session visibility');
    assert.equal(await h.service.getEnvelope(sessionOnly.envelope.id, { userId: 'other', sessionId: 'different' }), undefined);
  } finally { h.dispose(); }
});

test('listEnvelopes is scoped, filterable, newest-first and bounded by limit', async () => {
  const h = makeService();
  try {
    const pageA = await h.service.ingestEnvelope(pageInput({ sourceId: 'page-a', sourceLocator: 'https://example.test/a', chunks: [] }), caller);
    h.setNow('2026-05-01T12:00:01.000Z');
    const pageB = await h.service.ingestEnvelope(pageInput({ sourceId: 'page-b', sourceLocator: 'https://example.test/b', chunks: [] }), caller);
    h.setNow('2026-05-01T12:00:02.000Z');
    const audio = await h.service.ingestEnvelope(pageInput({ sourceKind: 'audio', sourceId: 'audio-a', sourceLocator: 'source://audio/a', chunks: [] }), caller);
    h.setNow('2026-05-01T12:00:03.000Z');
    const session = await h.service.ingestEnvelope(pageInput({ sourceId: 'session-page', scope: 'session', chunks: [] }), caller);
    assert.equal(pageA.ok && pageB.ok && audio.ok && session.ok, true);
    const taskCaller = { userId: 'owner', taskId: caller.taskId };
    const allForTask = await h.service.listEnvelopes(taskCaller);
    assert.deepEqual(allForTask.map((env) => env.sourceId), ['audio-a', 'page-b', 'page-a']);
    assert.equal(allForTask.every((env) => env.scope.type === 'task'), true);
    assert.equal(Object.isFrozen(allForTask[0]), true);
    assert.equal((await h.service.listEnvelopes(caller)).length, 4, 'a caller with task and session context sees both visible scopes');
    assert.deepEqual((await h.service.listEnvelopes(taskCaller, { sourceKind: 'audio' })).map((env) => env.id), [audio.envelope.id]);
    assert.deepEqual((await h.service.listEnvelopes(taskCaller, { sourceId: 'page-b' })).map((env) => env.id), [pageB.envelope.id]);
    assert.deepEqual((await h.service.listEnvelopes(taskCaller, { limit: 1 })).map((env) => env.id), [audio.envelope.id]);
    assert.deepEqual((await h.service.listEnvelopes(caller, { scope: 'session' })).map((env) => env.id), [session.envelope.id]);
    assert.equal((await h.service.listEnvelopes(sessionOnly({ session: 's9' }))).length, 0);
    await expectListRejected(h, { sourceKind: 'not-a-kind' });
    await expectListRejected(h, { sourceId: '' });

    const fresh = makeService();
    try {
      const ids = [];
      for (let index = 0; index < 105; index += 1) {
        const added = await fresh.service.ingestEnvelope(pageInput({ sourceId: `bulk-${index}`, sourceLocator: `https://example.test/${index}`, chunks: [] }), caller);
        assert.equal(added.ok, true);
        ids.push(added.envelope.id);
      }
      const defaults = await fresh.service.listEnvelopes(caller);
      assert.equal(defaults.length, 50);
      assert.equal(defaults[0].id, ids[104], 'newest envelope comes first');
      assert.equal((await fresh.service.listEnvelopes(caller, { limit: 3 })).length, 3);
      const capped = await fresh.service.listEnvelopes(caller, { limit: 1000 });
      assert.equal(capped.length, 100);
      assert.equal((await fresh.service.listEnvelopes(caller, { limit: 0 })).length, 1);
      assert.equal((await fresh.service.listEnvelopes(caller, { limit: Number.NaN })).length, 50);
    } finally { fresh.dispose(); }
  } finally { h.dispose(); }
});

function sessionOnly(value) {
  return { userId: 'owner', sessionId: value.session };
}

async function expectListRejected(h, options) {
  await assert.rejects(() => h.service.listEnvelopes(caller, options), (error) => error.code === 'MEMORY_INVALID_INPUT');
}

test('envelope, block and evidence writes roll back together when a mid-transaction write fails', async () => {
  let counter = 0;
  const idGenerator = (prefix = 'id') => prefix === 'ev' ? 'duplicate' : `${prefix}-${++counter}`;
  const h = makeService({}, { idGenerator });
  try {
    const outcome = await h.service.ingestEnvelope(pageInput({
      chunks: [{ content: 'first block' }, { content: 'second block' }],
    }), caller).then(() => ({ ok: true }), (error) => ({ ok: false, error }));
    assert.equal(outcome.ok, false);
    assert.equal(outcome.error.code, 'MEMORY_LEDGER_WRITE_FAILED');
    assert.deepEqual(await h.service.listEnvelopes(caller), [], 'failed ingest must not leave an envelope or blocks');
    assert.equal(await h.service.getEvidence('ev_duplicate', caller, { scope: 'task' }), undefined, 'failed ingest must not leave evidence');
    assert.equal((await h.service.getStatus()).counts.total, 0);
  } finally { h.dispose(); }
});

function resetSchemaToV8(file) {
  const db = openRawDb(file);
  try {
    db.exec('DROP TABLE memory_envelope_blocks; DROP TABLE memory_envelopes; PRAGMA user_version = 8;');
    db.prepare("UPDATE schema_meta SET value = '8' WHERE key = 'schema_version'").run();
  } finally {
    db.close();
  }
}

test('a v8 ledger migrates to v9, keeps old evidence and commitments readable and does not backfill envelopes', async () => {
  const h = makeService();
  try {
    const legacy = await h.service.rememberCandidate({ kind: 'preference', content: 'pre-v9 preference marker', scope: 'task' }, caller);
    assert.equal(legacy.accepted, true);
    const recordId = legacy.record.id;
    const evidenceId = legacy.record.evidence.id;
    h.ledger.close();
    resetSchemaToV8(h.file);
    const raw = openRawDb(h.file);
    try {
      assert.equal(raw.prepare('PRAGMA user_version').get().user_version, 8);
      assert.equal(raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'memory_envelopes'").get(), undefined);
    } finally { raw.close(); }
    const migrated = new MemoryLedger(h.file);
    let envelopeId;
    try {
      assert.equal(migrated.schemaVersion, 9);
      const service = new MemoryService(migrated, resolveMemoryConfig({}), { clock: () => new Date(T0), idGenerator: () => 'migrated' });
      const old = await service.get(recordId, caller, { scope: 'task', includeHistory: true });
      assert.ok(old, 'legacy commitment remains readable after v9 migration');
      assert.equal(old.content, 'pre-v9 preference marker');
      assert.equal(old.evidence.id, evidenceId);
      const oldEvidence = await service.getEvidence(evidenceId, caller, { scope: 'task' });
      assert.ok(oldEvidence, 'legacy evidence remains readable after v9 migration');
      assert.equal(oldEvidence.excerpt, 'pre-v9 preference marker');
      assert.equal(oldEvidence.envelopeId, undefined);
      assert.deepEqual(await service.listEnvelopes(caller), [], 'old evidence is not fabricated into envelopes');
      const ingested = await service.ingestEnvelope(pageInput({ chunks: [{ content: 'post migration envelope' }] }), caller);
      assert.equal(ingested.ok, true, JSON.stringify(ingested));
      envelopeId = ingested.envelope.id;
    } finally { migrated.close(); }
    const rawAfter = openRawDb(h.file);
    try {
      assert.equal(rawAfter.prepare('PRAGMA user_version').get().user_version, 9);
      assert.equal(rawAfter.prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'").get().value, '9');
    } finally { rawAfter.close(); }
    const reopened = new MemoryLedger(h.file);
    try {
      assert.equal(reopened.schemaVersion, 9, 'migration is idempotent when the ledger is reopened');
      const service = new MemoryService(reopened, resolveMemoryConfig({}), { clock: () => new Date(T0) });
      const old = await service.get(recordId, caller, { scope: 'task', includeHistory: true });
      assert.equal(old.evidence.id, evidenceId);
      assert.equal((await service.getEnvelope(envelopeId, caller))?.blocks[0].content, 'post migration envelope');
    } finally { reopened.close(); }
  } finally { h.dispose(); }
});

test('a failed v9 migration rolls back to v8 and makes envelope writes fail with MEMORY_MIGRATION_FAILED', async () => {
  const h = makeService();
  try {
    h.ledger.close();
    resetSchemaToV8(h.file);
    const fixture = openRawDb(h.file);
    try {
      fixture.exec(`
        CREATE TABLE legacy_marker(value TEXT NOT NULL);
        INSERT INTO legacy_marker(value) VALUES ('keep-v8-row');
        CREATE VIEW memory_envelope_blocks AS SELECT 1 AS legacy;
      `);
    } finally { fixture.close(); }
    let error;
    try {
      new MemoryLedger(h.file);
    } catch (caught) {
      error = caught;
    }
    assert.ok(error, 'the conflicting view makes the v9 migration fail');
    assert.equal(error.code, 'MEMORY_MIGRATION_FAILED');
    assert.match(error.message, /9/);
    assert.equal(/legacy_marker|memory_envelope|CREATE|VIEW/.test(error.message), false, 'migration diagnostics stay sanitized');
    const after = openRawDb(h.file);
    try {
      assert.equal(after.prepare('PRAGMA user_version').get().user_version, 8, 'failed migration keeps the old user_version');
      assert.equal(after.prepare('SELECT value FROM legacy_marker').get().value, 'keep-v8-row');
      assert.ok(after.prepare("SELECT name FROM sqlite_master WHERE type = 'view' AND name = 'memory_envelope_blocks'").get());
      assert.equal(after.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'memory_envelopes'").get(), undefined, 'partially created v9 tables roll back');
      assert.equal(after.prepare("SELECT name FROM sqlite_master WHERE name = 'idx_memory_envelopes_scope'").get(), undefined, 'partially created v9 indexes roll back');
    } finally { after.close(); }
    const unavailable = new MemoryService(undefined, resolveMemoryConfig({}), { ledgerFailureCode: 'MEMORY_MIGRATION_FAILED' });
    await assert.rejects(() => unavailable.ingestEnvelope(pageInput(), caller), (caught) => caught.code === 'MEMORY_MIGRATION_FAILED');
    assert.equal(unavailable.getStatus().storage.failureCode, 'MEMORY_MIGRATION_FAILED');
  } finally { h.dispose(); }
});

test('the host ctx.copilotMemory service exposes explicit envelopes without adding model tools', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const tools = makeFakeTools();
    const mounted = await mountMemory({ tools, skills: makeFakeSkills(), credentials: makeFakeCredentials() });
    try {
      const service = mounted.ctx.get('copilotMemory');
      assert.ok(service, 'ctx.copilotMemory is provided by the plugin');
      assert.equal(typeof service.ingestEnvelope, 'function');
      assert.equal(typeof service.getEnvelope, 'function');
      assert.equal(typeof service.listEnvelopes, 'function');
      const result = await service.ingestEnvelope(pageInput({
        sourceKind: 'local_file', sourceId: 'host-file', sourceLocator: 'file:///tmp/host.txt',
        chunks: [{ content: 'host seam envelope block', locator: 'file:///tmp/host.txt#1' }],
      }), caller);
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal((await service.getEnvelope(result.envelope.id, caller))?.id, result.envelope.id);
      assert.deepEqual((await service.listEnvelopes(caller, { sourceKind: 'local_file' })).map((env) => env.id), [result.envelope.id]);
      assert.deepEqual([...tools.tools.keys()].sort(), ['memory_get', 'memory_remember', 'memory_search']);
      assert.equal(tools.get('memory_ingest'), undefined, 'no new model tool is exposed');
      assert.equal(service.getStatus().schemaVersion, 9);
    } finally {
      await mounted.dispose();
    }
  } finally {
    restore();
    cleanupHome(home);
  }
});

test('all five source kinds ingest with trust defaults, block-level overrides and deterministic source hashes', async () => {
  const h = makeService();
  try {
    for (const kind of ['session_log', 'web_page', 'local_file', 'audio', 'video']) {
      const result = await h.service.ingestEnvelope(pageInput({
        sourceKind: kind,
        sourceId: `source-${kind}`,
        sourceLocator: `source://${kind}/one`,
        chunks: [{ content: `Content for ${kind}`, locator: `source://${kind}/one#0` }],
      }), caller);
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(result.envelope.sourceKind, kind);
      assert.equal(result.envelope.sourceTrust, kind === 'session_log' ? 'session_log' : 'external_untrusted');
      assert.equal(result.envelope.recordedAt, T0, 'recordedAt defaults to the injected clock');
    }
    const session = await h.service.ingestEnvelope(pageInput({
      sourceKind: 'session_log',
      sourceId: 'session-one',
      sourceLocator: 'session://s1/turn/1',
      chunks: [
        { content: 'User statement block', locator: 'session://s1/turn/1#0', sourceTrust: 'user_direct' },
        { content: 'Assistant final block', locator: 'session://s1/turn/1#1', sourceTrust: 'assistant_final_reply' },
      ],
    }), caller);
    assert.equal(session.envelope.sourceTrust, 'session_log');
    assert.deepEqual(session.envelope.blocks.map((block) => block.sourceTrust), ['user_direct', 'assistant_final_reply']);
    const userEvidence = await h.service.getEvidence(session.envelope.evidenceIds[0], caller, { scope: 'task' });
    assert.equal(userEvidence.sourceTrust, 'user_direct');
    const external = await h.service.ingestEnvelope(pageInput({
      sourceKind: 'audio',
      sourceId: 'audio-one',
      sourceLocator: 'file:///recording.wav',
      chunks: [{ content: 'Transcript block', locator: 'file:///recording.wav#t=10-20', sourceTrust: 'authoritative_tool' }],
    }), caller);
    assert.equal(external.envelope.sourceTrust, 'external_untrusted');
    assert.equal(external.envelope.blocks[0].sourceTrust, 'authoritative_tool');
    const audioEvidence = await h.service.getEvidence(external.envelope.evidenceIds[0], caller, { scope: 'task' });
    assert.equal(audioEvidence.sourceTrust, 'authoritative_tool');

    const hashInput = (overrides = {}) => pageInput({
      sourceId: 'hash-source',
      sourceLocator: 'https://example.test/hash',
      chunks: [{ content: '  Hash   me\tnow ', locator: 'https://example.test/hash#0', language: 'en', occurredAt: '2026-06-01T00:00:00.000Z' }],
      ...overrides,
    });
    const first = await h.service.ingestEnvelope(hashInput(), caller);
    h.setNow('2026-07-02T00:00:00.000Z');
    const second = await h.service.ingestEnvelope(hashInput({ sourceId: 'another-source' }), caller);
    assert.equal(first.envelope.blocks[0].content, 'Hash me now');
    assert.equal(first.envelope.sourceHash, second.envelope.sourceHash, 'same normalized blocks produce the same default hash');
    assert.equal(second.envelope.recordedAt, '2026-07-02T00:00:00.000Z');
    assert.notEqual(first.envelope.recordedAt, second.envelope.recordedAt);
    const changedContent = await h.service.ingestEnvelope(hashInput({ chunks: [{ ...hashInput().chunks[0], content: 'Hash me later' }] }), caller);
    assert.notEqual(changedContent.envelope.sourceHash, first.envelope.sourceHash);
    const changedLanguage = await h.service.ingestEnvelope(hashInput({ chunks: [{ ...hashInput().chunks[0], language: 'fr' }] }), caller);
    assert.notEqual(changedLanguage.envelope.sourceHash, first.envelope.sourceHash);
    const changedTime = await h.service.ingestEnvelope(hashInput({ chunks: [{ ...hashInput().chunks[0], occurredAt: '2026-06-02T00:00:00.000Z' }] }), caller);
    assert.notEqual(changedTime.envelope.sourceHash, first.envelope.sourceHash);
    const provided = await h.service.ingestEnvelope(hashInput({ sourceHash: '  Keep-Me-EXACT  ' }), caller);
    assert.equal(provided.envelope.sourceHash, '  Keep-Me-EXACT  ', 'a provided sourceHash is stored verbatim');
  } finally { h.dispose(); }
});

test('each non-empty block creates one immutable linked evidence row usable through getEvidence and evidenceRefs', async () => {
  const h = makeService({ maxExcerptChars: 200 });
  try {
    const recordedAt = '2026-05-02T01:02:03.000Z';
    const envelopeOccurredAt = '2026-05-01T08:00:00.000Z';
    const blockOccurredAt = '2026-05-01T09:00:00.000Z';
    const result = await h.service.ingestEnvelope(pageInput({
      recordedAt,
      occurredAt: envelopeOccurredAt,
      sensitivity: 'private',
      chunks: [
        { content: 'First visible block', locator: 'doc://a#1', occurredAt: blockOccurredAt, sourceTrust: 'user_direct' },
        { content: 'Second visible block', locator: 'doc://a#2' },
      ],
    }), caller);
    assert.equal(result.ok, true, JSON.stringify(result));
    const env = result.envelope;
    assert.equal(env.blocks.length, 2);
    assert.equal(env.evidenceIds.length, 2);
    assert.equal(new Set(env.evidenceIds).size, 2);
    assert.deepEqual(env.evidenceIds, env.blocks.map((block) => block.evidenceId));
    const first = await h.service.getEvidence(env.evidenceIds[0], caller, { scope: 'task' });
    assert.ok(first);
    assert.equal(first.id, env.blocks[0].evidenceId);
    assert.deepEqual(first.scope, { type: 'task', id: caller.taskId });
    assert.equal(first.sourceKind, 'web_page');
    assert.equal(first.sourceRef, 'doc://a#1');
    assert.equal(first.sourceTrust, 'user_direct');
    assert.equal(first.sensitivity, 'private');
    assert.equal(first.recordedAt, recordedAt);
    assert.equal(first.occurredAt, blockOccurredAt);
    assert.equal(first.excerpt, 'First visible block');
    assert.equal(first.contentHash, createHash('sha256').update('First visible block').digest('hex'));
    assert.equal(first.contentHash, env.blocks[0].contentHash);
    assert.equal(first.retentionStatus, 'active');
    assert.equal(first.envelopeId, env.id);
    assert.equal(first.blockId, env.blocks[0].id);
    const second = await h.service.getEvidence(env.evidenceIds[1], caller, { scope: 'task' });
    assert.ok(second);
    assert.equal(second.sourceRef, 'doc://a#2');
    assert.equal(second.sourceTrust, 'external_untrusted');
    assert.equal(second.sensitivity, 'private');
    assert.equal(second.recordedAt, recordedAt);
    assert.equal(second.occurredAt, envelopeOccurredAt);
    assert.equal(second.excerpt, 'Second visible block');
    assert.equal(second.contentHash, createHash('sha256').update('Second visible block').digest('hex'));
    assert.equal(second.envelopeId, env.id);
    assert.equal(second.blockId, env.blocks[1].id);
    assert.equal(first.excerpt.includes('Second visible block'), false);

    const before = await h.service.search({ query: 'First visible block', scope: 'task' }, caller);
    assert.equal(before.items.length, 0, 'an envelope alone is not a commitment and must not surface in memory_search');
    const remembered = await h.service.rememberCandidate({
      kind: 'fact', content: 'Candidate cites both envelope evidence rows', scope: 'task', evidenceRefs: env.evidenceIds,
    }, caller);
    assert.equal(remembered.accepted, true, JSON.stringify(remembered));
    assert.equal(remembered.record.status, 'candidate');
    assert.equal(remembered.record.userConfirmed, false);
    assert.equal(remembered.record.flags.candidate, true);
    assert.equal(remembered.record.flags.historical, false);
    const detail = await h.service.get(remembered.record.id, caller, { scope: 'task', includeHistory: true });
    assert.ok(detail);
    assert.ok(detail.evidenceRefs.length >= 2);
    assert.ok(detail.evidenceRefs.some((ref) => ref.id === env.evidenceIds[0]));
    assert.ok(detail.evidenceRefs.some((ref) => ref.id === env.evidenceIds[1]));
    const found = await h.service.search({ query: 'Candidate cites both', scope: 'task' }, caller);
    assert.equal(found.items.some((item) => item.id === remembered.record.id), true);
    const stillEnvelopeOnly = await h.service.search({ query: 'First visible block', scope: 'task' }, caller);
    assert.equal(stillEnvelopeOnly.items.length, 0, 'envelope evidence is never an automatically active commitment');
    assert.equal(await h.service.getEvidence(env.evidenceIds[0], { userId: 'other', sessionId: 's2', taskId: 's2:turn:1' }, { scope: 'task' }), undefined);
  } finally { h.dispose(); }
});

test('envelope timestamps are validated and normalized separately, and secret-like input is blocked with zero writes', async () => {
  const h = makeService();
  try {
    await expectRejected(h, pageInput({ recordedAt: 'not-a-date' }));
    await expectRejected(h, pageInput({ recordedAt: 42 }));
    await expectRejected(h, pageInput({ occurredAt: 'not-a-date' }));
    await expectRejected(h, pageInput({ validFrom: 'not-a-date' }));
    await expectRejected(h, pageInput({ validTo: 'not-a-date' }));
    await expectRejected(h, pageInput({ validFrom: '2026-06-02T00:00:00.000Z', validTo: '2026-06-01T00:00:00.000Z' }));
    await expectRejected(h, pageInput({ chunks: [{ content: 'ok', occurredAt: 'not-a-date' }] }));
    await expectRejected(h, pageInput({ chunks: [{ content: 'ok', validFrom: 'not-a-date' }] }));
    await expectRejected(h, pageInput({ chunks: [{ content: 'ok', validTo: 'not-a-date' }] }));
    await expectRejected(h, pageInput({ chunks: [{ content: 'ok', validFrom: '2026-06-02T00:00:00.000Z', validTo: '2026-06-01T00:00:00.000Z' }] }));
    const secret = 'sk-' + 'a'.repeat(24);
    await expectRejected(h, pageInput({ chunks: [{ content: `prefix ${secret} suffix` }] }), 'MEMORY_CONTENT_BLOCKED');
    await expectRejected(h, pageInput({ sourceId: `id-${secret}` }), 'MEMORY_CONTENT_BLOCKED');
    await expectRejected(h, pageInput({ sourceLocator: `loc-${secret}` }), 'MEMORY_CONTENT_BLOCKED');
    await expectRejected(h, pageInput({ sourceHash: secret }), 'MEMORY_CONTENT_BLOCKED');
    await expectRejected(h, pageInput({ sourceTrust: secret }), 'MEMORY_CONTENT_BLOCKED');
    await expectRejected(h, pageInput({ chunks: [{ content: 'ok', locator: `loc-${secret}` }] }), 'MEMORY_CONTENT_BLOCKED');
    await expectRejected(h, pageInput({ sensitivity: 'secret' }), 'MEMORY_CONTENT_BLOCKED');
    await expectRejected(h, pageInput({ flags: [secret] }), 'MEMORY_CONTENT_BLOCKED');
    await expectRejected(h, pageInput({ flags: ['secret'] }), 'MEMORY_CONTENT_BLOCKED');
    await expectRejected(h, pageInput({ derivation: [{ stage: 'ocr', model: `model-${secret}` }] }), 'MEMORY_CONTENT_BLOCKED');
  } finally { h.dispose(); }
});

async function expectRejected(h, input, code = 'MEMORY_INVALID_INPUT', who = caller) {
  const before = (await h.service.listEnvelopes(who)).map((envelope) => envelope.id);
  const result = await h.service.ingestEnvelope(input, who);
  assert.equal(result.ok, false, `input should be rejected: ${JSON.stringify({ input, result }).slice(0, 400)}`);
  assert.equal(result.code, code);
  assert.equal(result.envelope, undefined);
  assert.equal(typeof result.reason, 'string');
  assert.equal(result.reason.length > 0, true);
  assert.deepEqual((await h.service.listEnvelopes(who)).map((envelope) => envelope.id), before, 'validation failure must not leave an envelope');
}

test('empty and blank chunks persist no evidence, while partial completeness, flags and block times remain visible', async () => {
  const h = makeService();
  try {
    const empty = await h.service.ingestEnvelope(pageInput({ chunks: [] }), caller);
    assert.equal(empty.ok, true, JSON.stringify(empty));
    assert.deepEqual(empty.envelope.blocks, []);
    assert.deepEqual(empty.envelope.evidenceIds, []);
    assert.equal(empty.envelope.truncated, false);
    assert.match(empty.envelope.sourceHash, /^[0-9a-f]{64}$/);
    const blank = await h.service.ingestEnvelope(pageInput({ chunks: [{ content: ' \n\t ' }, { content: '' }] }), caller);
    assert.equal(blank.ok, true, JSON.stringify(blank));
    assert.deepEqual(blank.envelope.blocks, []);
    assert.deepEqual(blank.envelope.evidenceIds, []);
    const partial = await h.service.ingestEnvelope(pageInput({
      completeness: 'partial',
      flags: ['paywall', 'partial_access'],
      chunks: [
        { content: '   ' },
        { content: 'kept block', occurredAt: '2026-04-02T03:04:05.000Z', validFrom: '2026-04-01T00:00:00.000Z', validTo: '2026-05-01T00:00:00.000Z', sourceTrust: 'user_direct', language: 'zh-CN' },
        { content: '' },
      ],
    }), caller);
    assert.equal(partial.ok, true, JSON.stringify(partial));
    const env = partial.envelope;
    assert.equal(env.completeness, 'partial');
    assert.deepEqual(env.flags, ['paywall', 'partial_access']);
    assert.equal(env.sourceTrust, 'external_untrusted');
    assert.equal(env.blocks.length, 1);
    assert.equal(env.blocks[0].content, 'kept block');
    assert.equal(env.blocks[0].ordinal, 0);
    assert.equal(env.blocks[0].locator, 'https://example.test/article#0');
    assert.equal(env.blocks[0].language, 'zh-CN');
    assert.equal(env.blocks[0].sourceTrust, 'user_direct');
    assert.equal(env.blocks[0].occurredAt, '2026-04-02T03:04:05.000Z');
    assert.equal(env.blocks[0].validFrom, '2026-04-01T00:00:00.000Z');
    assert.equal(env.blocks[0].validTo, '2026-05-01T00:00:00.000Z');
    assert.equal((await h.service.getEnvelope(env.id, caller)).completeness, 'partial');
  } finally { h.dispose(); }
});

test('envelope budgets truncate large blocks and excess chunks but keep locators, hashes and truncation flags', async () => {
  const h = makeService({ maxExcerptChars: 40 });
  try {
    const long = 'a'.repeat(1000);
    const big = await h.service.ingestEnvelope(pageInput({
      sourceHash: 'provided-source-hash',
      chunks: [{ content: long, locator: 'https://example.test/big#part-1' }],
    }), caller);
    assert.equal(big.ok, true, JSON.stringify(big));
    assert.equal(big.envelope.blocks.length, 1);
    assert.ok(big.envelope.blocks[0].content.length <= 40);
    assert.equal(big.envelope.blocks[0].content.length, 40);
    assert.equal(big.envelope.blocks[0].truncated, true);
    assert.equal(big.envelope.truncated, true);
    assert.equal(big.envelope.blocks[0].locator, 'https://example.test/big#part-1');
    assert.equal(big.envelope.sourceHash, 'provided-source-hash');
    const storedBig = await h.service.getEnvelope(big.envelope.id, caller);
    assert.equal(storedBig.blocks[0].content.length, 40);
    assert.equal(storedBig.blocks[0].truncated, true);
    assert.equal(storedBig.truncated, true);
    const shortProvided = await h.service.ingestEnvelope(pageInput({ sourceHash: 'short-hash', chunks: [{ content: 'short' }] }), caller);
    assert.equal(shortProvided.envelope.sourceHash, 'short-hash');
    assert.equal(shortProvided.envelope.truncated, false);

    const many = Array.from({ length: 40 }, (_, index) => ({ content: `block ${index} ` + 'b'.repeat(80), locator: `https://example.test/many#${index}` }));
    const capped = await h.service.ingestEnvelope(pageInput({ chunks: many }), caller);
    assert.equal(capped.ok, true, JSON.stringify(capped).slice(0, 300));
    const env = capped.envelope;
    assert.equal(env.blocks.length, 32);
    assert.equal(env.evidenceIds.length, 32);
    assert.equal(env.truncated, true);
    assert.deepEqual(env.blocks.map((block) => block.ordinal), Array.from({ length: 32 }, (_, index) => index));
    assert.equal(env.blocks[0].locator, 'https://example.test/many#0');
    assert.equal(env.blocks[31].locator, 'https://example.test/many#31');
    assert.equal(env.blocks.some((block) => block.locator.endsWith('#32')), false);
    assert.equal(env.blocks.every((block) => block.content.length <= 40 && block.truncated === true), true);
    assert.ok(env.blocks.reduce((sum, block) => sum + block.content.length, 0) <= 32 * 40);
    assert.equal(env.sourceHash === big.envelope.sourceHash, false);

    const lateSecret = Array.from({ length: 33 }, (_, index) => ({ content: index === 32 ? 'late sk-' + 'c'.repeat(24) : `safe ${index}` }));
    await expectRejected(h, pageInput({ chunks: lateSecret }), 'MEMORY_CONTENT_BLOCKED');
  } finally { h.dispose(); }
});

test('envelope validation rejects bad schema versions, shapes, enums, fields and lengths with zero writes', async () => {
  const h = makeService();
  try {
    await expectRejected(h, pageInput({ schemaVersion: 2 }));
    await expectRejected(h, pageInput({ schemaVersion: '1' }));
    await expectRejected(h, pageInput({ sourceKind: 'unknown' }));
    await expectRejected(h, pageInput({ sourceKind: undefined }));
    await expectRejected(h, pageInput({ sourceId: '' }));
    await expectRejected(h, pageInput({ sourceId: '   ' }));
    await expectRejected(h, pageInput({ sourceId: 'x'.repeat(257) }));
    await expectRejected(h, pageInput({ sourceLocator: '' }));
    await expectRejected(h, pageInput({ sourceLocator: 'x'.repeat(1025) }));
    await expectRejected(h, pageInput({ chunks: undefined }));
    await expectRejected(h, pageInput({ chunks: 'not-an-array' }));
    await expectRejected(h, pageInput({ chunks: [{ content: 42 }] }));
    await expectRejected(h, pageInput({ chunks: [{ content: 'ok', locator: '' }] }));
    await expectRejected(h, pageInput({ chunks: [{ content: 'ok', locator: 'x'.repeat(1025) }] }));
    await expectRejected(h, pageInput({ chunks: [{ content: 'ok', language: 'x'.repeat(65) }] }));
    await expectRejected(h, pageInput({ chunks: [{ content: 'ok', sourceTrust: 'x'.repeat(65) }] }));
    await expectRejected(h, pageInput({ sourceHash: '' }));
    await expectRejected(h, pageInput({ sourceHash: 'x'.repeat(257) }));
    await expectRejected(h, pageInput({ sourceTrust: 'x'.repeat(65) }));
    await expectRejected(h, pageInput({ sourceTrust: 'has space' }));
    await expectRejected(h, pageInput({ completeness: 'almost' }));
    await expectRejected(h, pageInput({ sensitivity: 'public' }));
    await expectRejected(h, pageInput({ unknownField: true }));
    await expectRejected(h, pageInput({ chunks: [{ content: 'ok', extra: true }] }));
    await expectRejected(h, pageInput({ flags: 'not-an-array' }));
    await expectRejected(h, pageInput({ flags: Array.from({ length: 17 }, (_, i) => `flag_${i}`) }));
    await expectRejected(h, pageInput({ flags: ['not safe'] }));
    await expectRejected(h, pageInput({ flags: ['ok', 'ok'] }));
    await expectRejected(h, pageInput({ derivation: 'not-an-array' }));
    await expectRejected(h, pageInput({ derivation: [{ tool: 'no-stage' }] }));
    await expectRejected(h, pageInput({ derivation: [{ stage: 'ocr', extra: true }] }));
    await expectRejected(h, pageInput({ derivation: Array.from({ length: 17 }, () => ({ stage: 'ocr' })) }));
    await expectRejected(h, pageInput({ derivation: [{ stage: 'x'.repeat(65) }] }));
    await expectRejected(h, pageInput({ derivation: [{ stage: 'ocr', model: 'x'.repeat(129) }] }));
    assert.equal((await h.service.getStatus()).counts.total, 0);
  } finally { h.dispose(); }
});
