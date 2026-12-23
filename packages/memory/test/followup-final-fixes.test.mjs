import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import { cleanupHome, makeTempHome, mountMemory, withEnv, makeFakeTools, makeFakeSkills, makeFakeCredentials, hostCaller } from '../test-support/harness.mjs';
import { rawLedgerDatabase, serviceLedger } from '../test-support/db-faults.mjs';
import { MemoryLedger, MemoryService, resolveMemoryConfig } from '../dist/index.js';
import { attachLifecycle } from '../dist/lifecycle.js';

const BASE_TIME = 1_700_000_000_000;
function compactionEvent(seq, id) {
  return {
    seq,
    time: BASE_TIME + seq * 1000,
    type: 'compaction/summary',
    data: {
      compactionId: id,
      summary: [{ type: 'text', text: 'COMPACTION_BODY_SHOULD_NOT_BE_PERSISTED' }],
      shadowedSeqs: [0],
      shadowedRange: { start: 0, end: 1 },
    },
  };
}

async function waitFor(predicate, label, timeoutMs = 3000) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('timed out waiting for ' + label);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function mutablePolicyProvider(contents, { batchSize = 1 } = {}) {
  const blockedTexts = new Set();
  const edits = [];
  const signals = [];
  let onFirstCall;
  let resolveFirstEntered;
  const firstEntered = new Promise((resolve) => { resolveFirstEntered = resolve; });
  const provider = {
    model: 'race-embed',
    dimension: 2,
    batchSize,
    allowsText(text) { return !blockedTexts.has(text); },
    async embed(texts, options) {
      edits.push([...texts]);
      signals.push(options?.signal);
      if (edits.length === 1) {
        resolveFirstEntered();
        if (onFirstCall !== undefined) await onFirstCall();
      }
      return texts.map(() => [1, 0]);
    },
  };
  return {
    provider, edits, signals, blockedTexts, firstEntered,
    block(text) { blockedTexts.add(text); },
    holdFirst(handler) { onFirstCall = handler; },
  };
}

test('R1 hard delete while an embedding is in flight leaves no vector metadata, vec0 row or consistency residue', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const mounted = await mountMemory({ config: { captureEnabled: false, recallEnabled: false, embeddingEnabled: true, rerankEnabled: false } });
    const service = mounted.service;
    try {
      const gate = deferred();
      const harness = mutablePolicyProvider();
      harness.holdFirst(() => gate.promise);
      await service.setEmbeddingProvider(harness.provider);
      const caller = hostCaller({ userId: 'owner', sessionId: 's-race-delete' });
      const content = 'RACE_DELETE_MARKER 这是一条待硬删除的承诺';
      const created = await service.rememberCandidate({ kind: 'fact', content, scope: 'user' }, caller);
      assert.equal(created.accepted, true);
      const id = created.record.id;
      await harness.firstEntered;
      assert.deepEqual(harness.edits[0], [content]);
      assert.equal(service.getRetrievalStatus().vectors.pending, 1);

      const deleted = await service.forget(id, 'race deletion', caller, 'user');
      assert.equal(deleted.ok, true);
      assert.equal(deleted.deleted, true);
      assert.equal(harness.signals[0]?.aborted, true, 'hard delete fences the in-flight embedding request');
      gate.resolve();
      await service.whenExternalEmbeddingsSettled();
      await service.whenIdle();

      assert.deepEqual(service.listVectorMetadata().filter((entry) => entry.commitmentId === id), []);
      const retrieval = service.getRetrievalStatus();
      assert.equal(retrieval.vectors.fresh, 0);
      assert.equal(retrieval.vectors.pending, 0);
      assert.equal(retrieval.vectors.stale, 0);
      await service.search({ query: 'RACE_DELETE_MARKER', scope: 'user' }, caller, { localOnly: true });
      const consistency = await service.verifyRetrievalConsistency();
      assert.equal(consistency.vectors.orphanEntries, 0);
      assert.equal(consistency.vectors.rowMismatch, 0);
      assert.equal(consistency.vectors.fresh, 0);
      assert.deepEqual(consistency.issues, [], 'derived indexes are consistent after the delete race settles');
      assert.equal(consistency.ok, true);

      // Mechanics-only proof that neither metadata nor the vec0 table retained a row.
      const raw = rawLedgerDatabase(serviceLedger(service));
      assert.deepEqual(raw.prepare('SELECT commitment_id FROM vector_entries').all(), []);
      assert.deepEqual(raw.prepare('SELECT rowid FROM commitment_vec_2').all(), []);
      assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM commitments').get().n, 0);
    } finally { await mounted.dispose(); }
  } finally { restore(); cleanupHome(home); }
});

test('R1 multi-batch background sync never sends rows deleted before their later batch', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const mounted = await mountMemory({ config: { captureEnabled: false, recallEnabled: false, embeddingEnabled: true, rerankEnabled: false } });
    const service = mounted.service;
    try {
      const gate = deferred();
      const harness = mutablePolicyProvider();
      harness.holdFirst(() => gate.promise);
      await service.setEmbeddingProvider(harness.provider);
      const caller = hostCaller({ userId: 'owner', sessionId: 's-race-multi' });
      const contents = ['RACE_BATCH_A 第一条待嵌入内容', 'RACE_BATCH_B 第二条待嵌入内容', 'RACE_BATCH_C 第三条待嵌入内容'];
      const records = [];
      for (const content of contents) {
        const created = await service.rememberCandidate({ kind: 'fact', content, scope: 'user' }, caller);
        assert.equal(created.accepted, true);
        records.push(created.record);
      }
      await harness.firstEntered;
      assert.equal(harness.edits.length, 1);
      assert.equal(harness.edits[0].length, 1);
      const firstContent = harness.edits[0][0];
      const target = records.find((record) => record.content !== firstContent);
      assert.ok(target, 'a pending row outside the first batch exists');
      const deleted = await service.forget(target.id, 'delete while earlier batch hangs', caller, 'user');
      assert.equal(deleted.ok, true);
      assert.equal(deleted.deleted, true);
      gate.resolve();
      await service.whenExternalEmbeddingsSettled();
      await service.whenIdle();

      const sent = harness.edits.flat();
      assert.equal(sent.includes(target.content), false, 'deleted content must not reach the embedding provider in a later batch');
      assert.equal(harness.edits.length, 2, 'only the two surviving commitments are embedded');
      const metadata = service.listVectorMetadata();
      assert.equal(metadata.some((entry) => entry.commitmentId === target.id), false);
      assert.equal(metadata.length, 2);
      const retrieval = service.getRetrievalStatus();
      assert.equal(retrieval.vectors.fresh, 2);
      assert.equal(retrieval.vectors.pending, 0);
      await service.search({ query: 'RACE_BATCH', scope: 'user' }, caller, { localOnly: true });
      const consistency = await service.verifyRetrievalConsistency();
      assert.equal(consistency.ok, true, JSON.stringify(consistency.issues));
      assert.equal(consistency.vectors.orphanEntries, 0);
      assert.equal(consistency.vectors.rowMismatch, 0);
    } finally { await mounted.dispose(); }
  } finally { restore(); cleanupHome(home); }
});

test('R1 a scope policy change during a multi-batch sync blocks later sends and revokes an uncommitted vector write', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const mounted = await mountMemory({ config: { captureEnabled: false, recallEnabled: false, embeddingEnabled: true, rerankEnabled: false } });
    const service = mounted.service;
    try {
      // First batch: policy is revoked after the provider already observed the text, before the write transaction.
      const gate = deferred();
      const harness = mutablePolicyProvider();
      harness.holdFirst(() => gate.promise);
      await service.setEmbeddingProvider(harness.provider);
      const caller = hostCaller({ userId: 'owner', sessionId: 's-race-policy' });
      const firstContent = 'RACE_POLICY_FIRST 后来被撤销授权的文本';
      const secondContent = 'RACE_POLICY_SECOND 第二条';
      const first = await service.rememberCandidate({ kind: 'fact', content: firstContent, scope: 'user' }, caller);
      const second = await service.rememberCandidate({ kind: 'fact', content: secondContent, scope: 'user' }, caller);
      assert.equal(first.accepted && second.accepted, true);
      await harness.firstEntered;
      assert.deepEqual(harness.edits[0], [firstContent]);
      harness.block(firstContent);
      harness.block(secondContent);
      gate.resolve();
      await service.whenExternalEmbeddingsSettled();
      await service.whenIdle();

      assert.equal(harness.edits.flat().includes(secondContent), false, 'a newly out-of-policy row must not be sent in the next batch');
      assert.deepEqual(service.listVectorMetadata(), [], 'write-time policy revalidation rejects the in-flight result');
      await service.search({ query: 'RACE_POLICY', scope: 'user' }, caller, { localOnly: true });
      let consistent = await service.verifyRetrievalConsistency();
      assert.equal(consistent.ok, true, JSON.stringify(consistent.issues));
      assert.equal(consistent.vectors.fresh, 0);

      // Restoring policy makes the same pending rows eligible for a later sync.
      harness.blockedTexts.clear();
      await service.setEmbeddingProvider(harness.provider);
      await service.whenExternalEmbeddingsSettled();
      await service.whenIdle();
      assert.equal(harness.edits.flat().includes(firstContent), true);
      assert.equal(harness.edits.flat().includes(secondContent), true);
      assert.equal(service.getRetrievalStatus().vectors.fresh, 2);
      await service.search({ query: 'RACE_POLICY', scope: 'user' }, caller, { localOnly: true });
      consistent = await service.verifyRetrievalConsistency();
      assert.equal(consistent.ok, true, JSON.stringify(consistent.issues));
    } finally { await mounted.dispose(); }
  } finally { restore(); cleanupHome(home); }
});

test('R1 an in-flight LLM consolidation cannot persist an artifact after its inputs were hard deleted', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const entered = deferred();
    const gate = deferred();
    const llm = {
      async *stream() {
        entered.resolve();
        await gate.promise;
        yield { type: 'text-delta', index: 0, text: 'Derived consolidated reminder without verbatim raw input.' };
        yield { type: 'finish', reason: { kind: 'stop' } };
      },
    };
    const mounted = await mountMemory({
      config: { embeddingEnabled: false, rerankEnabled: false, captureEnabled: true },
      extraServices: { llm, agentDefaultModel: { currentSelection() { return { provider: 'host-default', model: 'host-model' }; } } },
    });
    const service = mounted.service;
    try {
      const caller = hostCaller({ userId: 'owner', sessionId: 's-cons-race' });
      const seed = await service.rememberCandidate({ kind: 'fact', content: 'CONSOLIDATION_RACE_MARKER 即将被删除的输入', scope: 'user' }, caller);
      assert.equal(seed.accepted, true);
      const session = { id: 's-cons-race', header: { cwd: home } };
      mounted.ctx.emit('session/event', session, compactionEvent(0, 'cmp-cons-race'));
      await entered.promise;
      const deleted = await service.forget(seed.record.id, 'delete during consolidation', caller, 'user');
      assert.equal(deleted.ok, true);
      assert.equal(deleted.deleted, true);
      gate.resolve();
      await service.whenIdle();
      const artifacts = await service.listConsolidationArtifacts(100);
      assert.deepEqual(artifacts, [], 'no fresh or stale artifact may be recorded for the fenced consolidation');
      assert.equal(service.getStatus().consolidation.artifacts.total, 0);
      const raw = rawLedgerDatabase(serviceLedger(service));
      assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM consolidation_artifacts').get().n, 0);
    } finally { await mounted.dispose(); }
  } finally { restore(); cleanupHome(home); }
});

async function exportedSkillPayload() {
  const sourceHome = makeTempHome();
  const restore = withEnv(sourceHome);
  try {
    const source = await mountMemory({ tools: makeFakeTools(), skills: makeFakeSkills(), credentials: makeFakeCredentials() });
    try {
      const caller = hostCaller({ userId: 'owner', sessionId: 's-import-src' });
      const remembered = await source.service.rememberCandidate({ kind: 'fact', content: 'portable audit validation record', scope: 'user' }, caller);
      assert.equal(remembered.accepted, true);
      const now = new Date(BASE_TIME).toISOString();
      const experience = await source.service.recordTaskExperience({
        lineage: { taskId: 'audit:turn:1', rootSessionId: 'audit', rootTurn: 1, parentSessionId: 'audit', childSessionId: 'child-audit', runId: 'run-audit', provider: 'spawn', depth: 1, ancestorRunIds: [], activationIndex: 1 },
        taskId: 'audit:turn:1', childSessionId: 'child-audit', runId: 'run-audit', provider: 'spawn', stopReason: 'completed', outcome: 'success',
        resultSummary: 'Validated procedural experience for audit import.', validatedFindings: ['finding one'], failureModes: ['failure one'], lessons: ['lesson one'], evidenceRefs: [],
        startedAt: now, endedAt: now,
      });
      assert.ok(experience.record);
      const draft = await source.service.draftMemorySkillFromTaskExperience({ taskExperienceId: experience.record.id, name: 'audit-import-skill', scope: 'user' });
      assert.ok(draft.id);
      const exported = await source.service.exportMemories();
      assert.equal(exported.memorySkills.length, 1);
      assert.ok(exported.memorySkills[0].audit.length >= 1);
      return exported;
    } finally { await source.dispose(); }
  } finally { restore(); cleanupHome(sourceHome); }
}

test('M1 malformed memorySkills[].audit entries are rejected field-by-field with MEMORY_IMPORT_INVALID and no partial writes', async () => {
  const exported = await exportedSkillPayload();
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const target = await mountMemory({ tools: makeFakeTools(), skills: makeFakeSkills(), credentials: makeFakeCredentials() });
    try {
      const validAudit = exported.memorySkills[0].audit[0];
      const mutations = [
        { label: 'empty object', mutate(audit) { return {}; }, field: 'audit[0].revision', code: 'bad-number' },
        { label: 'partial object', mutate() { return { action: 'confirmed', revision: 1 }; }, field: 'audit[0].version', code: 'bad-number' },
        { label: 'fractional revision', mutate() { return { ...validAudit, revision: 1.5 }; }, field: 'audit[0].revision', code: 'bad-number' },
        { label: 'zero revision', mutate() { return { ...validAudit, revision: 0 }; }, field: 'audit[0].revision', code: 'bad-number' },
        { label: 'string revision', mutate() { return { ...validAudit, revision: '1' }; }, field: 'audit[0].revision', code: 'bad-number' },
        { label: 'negative version', mutate() { return { ...validAudit, version: -1 }; }, field: 'audit[0].version', code: 'bad-number' },
        { label: 'unknown action', mutate() { return { ...validAudit, action: 'sql-injected' }; }, field: 'audit[0].action', code: 'bad-action' },
        { label: 'unknown fromStatus', mutate() { return { ...validAudit, fromStatus: 'bogus' }; }, field: 'audit[0].fromStatus', code: 'bad-status' },
        { label: 'missing fromStatus', mutate() { const { fromStatus, ...rest } = validAudit; return rest; }, field: 'audit[0].fromStatus', code: 'bad-status' },
        { label: 'unknown toStatus', mutate() { return { ...validAudit, toStatus: 'bogus' }; }, field: 'audit[0].toStatus', code: 'bad-status' },
        { label: 'unknown actor', mutate() { return { ...validAudit, actor: 'robot' }; }, field: 'audit[0].actor', code: 'bad-actor' },
        { label: 'missing reason', mutate() { const { reason, ...rest } = validAudit; return rest; }, field: 'audit[0].reason', code: 'bad-field' },
        { label: 'non-string reason', mutate() { return { ...validAudit, reason: { text: 'x' } }; }, field: 'audit[0].reason', code: 'bad-field' },
        { label: 'invalid timestamp', mutate() { return { ...validAudit, at: 'not-a-date' }; }, field: 'audit[0].at', code: 'bad-timestamp' },
        { label: 'missing timestamp', mutate() { const { at, ...rest } = validAudit; return rest; }, field: 'audit[0].at', code: 'bad-timestamp' },
      ];
      for (const entry of mutations) {
        const payload = structuredClone(exported);
        payload.memorySkills[0].audit = [entry.mutate(structuredClone(validAudit))];
        const result = await target.service.importMemories(payload);
        assert.equal(result.ok, false, entry.label + ' must be rejected');
        assert.equal(result.code, 'MEMORY_IMPORT_INVALID', entry.label + ': ' + JSON.stringify(result));
        const expectedPath = '$.memorySkills[0].' + entry.field;
        assert.ok(result.errors.some((error) => error.path === expectedPath && error.code === entry.code), entry.label + ': ' + JSON.stringify(result.errors));
        assert.equal((await target.service.listMemories(100)).length, 0, entry.label + ': no commitment partial write');
        assert.equal((await target.service.listTaskExperiencesForReview(100)).length, 0, entry.label + ': no task experience partial write');
        assert.equal((await target.service.listMemorySkillRecords(100)).length, 0, entry.label + ': no skill partial write');
        const raw = rawLedgerDatabase(serviceLedger(target.service));
        assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM memory_skill_audit').get().n, 0, entry.label + ': no audit partial write');
      }
      const confirmed = await target.service.importMemories(structuredClone(exported));
      assert.equal(confirmed.ok, true, JSON.stringify(confirmed.errors));
      assert.equal((await target.service.listMemorySkillRecords(100)).length, 1);
      assert.ok(existsSync((await target.service.listMemorySkillRecords(100))[0].filePath ?? '') === false, 'a candidate import does not publish a skill file');
    } finally { await target.dispose(); }
  } finally { restore(); cleanupHome(home); }
});

test('R2 the runtime MemoryLedger public surface does not expose database(); the internal WeakMap accessor remains available to test support only', async () => {
  const { MemoryLedger } = await import('../dist/index.js');
  assert.equal(typeof MemoryLedger, 'function');
  assert.equal(Object.getOwnPropertyNames(MemoryLedger.prototype).includes('database'), false);
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const mounted = await mountMemory({ config: { embeddingEnabled: false, rerankEnabled: false, captureEnabled: false, recallEnabled: false } });
    try {
      const ledger = serviceLedger(mounted.service);
      assert.ok(ledger);
      assert.equal(typeof ledger.database, 'undefined', 'the ledger instance has no callable raw database handle');
      const raw = rawLedgerDatabase(ledger);
      assert.equal(typeof raw.prepare, 'function');
      assert.equal(raw.prepare('SELECT 1 AS ok').get().ok, 1);
    } finally { await mounted.dispose(); }
  } finally { restore(); cleanupHome(home); }
});

test('R3 a transiently failed capture job is retried in-process after a later live capture succeeds, with bounded durable attempts', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  const ledger = new MemoryLedger(join(home, 'retry.sqlite'));
  const configInput = { captureEnabled: true, recallEnabled: false, embeddingEnabled: false, rerankEnabled: false };
  const config = resolveMemoryConfig(configInput);
  const service = new MemoryService(ledger, config, {});
  const ctx = new Context();
  let calls = 0;
  const extractor = {
    async extract(input) {
      calls += 1;
      if (calls === 1) throw new Error('transient capture failure');
      const message = input.userMessages[0];
      return [{
        kind: 'fact', content: 'R3_RETRY_MARKER ' + input.turn, scopeType: 'session',
        seq: message.seq, messageId: message.messageId, eventTime: message.time,
        sourceTrust: 'user_direct', sourceKind: 'user_statement',
      }];
    },
  };
  const lifecycle = attachLifecycle(ctx, service, config, { extractor });
  try {
    const events = [
      { seq: 0, time: BASE_TIME, type: 'turn/start', data: { turn: 1 } },
      { seq: 1, time: BASE_TIME + 1000, type: 'user/message', data: { id: 'u-retry-1', role: 'user', content: [{ type: 'text', text: 'remember R3_RETRY_MARKER turn one' }], source: { kind: 'user' } } },
      { seq: 2, time: BASE_TIME + 2000, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    ];
    const session = { id: 's-r3-retry', header: { cwd: home }, async readEvents() { return events.slice(); } };
    for (const item of events) ctx.emit('session/event', session, item);
    await service.whenIdle();
    let raw = rawLedgerDatabase(ledger);
    let job = raw.prepare("SELECT status, attempts FROM capture_jobs WHERE job_key = ?").get('extraction:s-r3-retry:turn:1');
    assert.equal(job.status, 'failed');
    assert.equal(Number(job.attempts), 1);
    assert.equal((await service.listForReview({ scope: 'session', limit: 20 }, hostCaller({ userId: 'owner', sessionId: session.id }))).length, 0);

    const later = [
      { seq: 3, time: BASE_TIME + 3000, type: 'turn/start', data: { turn: 2 } },
      { seq: 4, time: BASE_TIME + 4000, type: 'user/message', data: { id: 'u-retry-2', role: 'user', content: [{ type: 'text', text: 'remember R3_RETRY_MARKER turn two' }], source: { kind: 'user' } } },
      { seq: 5, time: BASE_TIME + 5000, type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } },
    ];
    events.push(...later);
    for (const item of later) ctx.emit('session/event', session, item);
    await service.whenIdle();
    raw = rawLedgerDatabase(ledger);
    job = raw.prepare("SELECT status, attempts FROM capture_jobs WHERE job_key = ?").get('extraction:s-r3-retry:turn:1');
    assert.equal(job.status, 'completed', 'the previously failed job is retried after a later live capture succeeds');
    assert.equal(Number(job.attempts), 2);
    assert.equal(calls, 3, 'first failed attempt, successful later turn, then the successful retry');
    const records = await service.listForReview({ scope: 'session', limit: 20 }, hostCaller({ userId: 'owner', sessionId: session.id }));
    assert.equal(records.length, 2);
    assert.deepEqual(records.map((record) => record.content).sort(), ['R3_RETRY_MARKER 1', 'R3_RETRY_MARKER 2']);
  } finally {
    await lifecycle.dispose();
    ledger.close();
    restore();
    cleanupHome(home);
  }
});
