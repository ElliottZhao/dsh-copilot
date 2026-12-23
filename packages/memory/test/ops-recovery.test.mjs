import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
// DB-mechanics/fault-injection fixtures are confined to test-support/db-faults.mjs; behavioral assertions use public contracts.
import { openRawDb, rawLedgerDatabase, serviceLedger } from '../test-support/db-faults.mjs';
import { spawnSync } from 'node:child_process';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CURRENT_SCHEMA_VERSION, MemoryLedger, SCHEMA_MIGRATIONS } from '../dist/ledger.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  cleanupHome, makeFakeCredentials, makeFakeSkills, makeFakeTools, makeTempHome, memoryPlugin, mountMemory, withEnv, hostCaller } from '../test-support/harness.mjs';

function message(id, text, source = { kind: 'user' }) {
  return { id, role: 'user', content: [{ type: 'text', text }], source };
}

function event(seq, type, data, time = 1_700_000_000_000 + seq) {
  return { seq, time, type, data };
}

async function preStep(ctx, { agent, messages, turn, step, nextDecision }) {
  const decision = nextDecision ?? { kind: 'enter', messages };
  const payload = {
    agent, messages, turn, step,
    signal: new AbortController().signal,
    modelSelection: { provider: 'test', model: 'test' },
  };
  return ctx.waterfall('agent/pre-step', payload, async () => decision);
}

function volatileUpdate(mounted, patch) {
  const WRITE = Symbol.for('cosmokit.volatile.write');
  const effective = mounted.fiber.effectiveConfig;
  const candidate = memoryPlugin.Config(patch);
  const paths = [];
  for (const key of Object.keys(patch)) {
    const ref = effective[key];
    const source = candidate[key];
    assert.equal(typeof ref.get, 'function', key + ' must be a volatile config reference');
    ref[WRITE](source.get());
    paths.push([key]);
  }
  mounted.fiber.ctx.emit('loader/volatile-update', paths);
}

function mutateLedger(home, sql) {
  const db = openRawDb(join(home, 'data', 'dsh-copilot-memory', 'memory.sqlite'));
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec(sql);
  } finally {
    db.close();
  }
}

function makeFixedProvider(model, dimension, table) {
  return {
    model,
    dimension,
    async embed(texts) {
      return texts.map((text) => table[text] ?? table[text.trim()] ?? [1, ...new Array(dimension - 1).fill(0)]);
    },
  };
}

test('Config hot updates pause and resume automatic capture and recall without remounting', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const projectDir = join(home, 'repo');
    mkdirSync(join(projectDir, '.git'), { recursive: true });
    const mounted = await mountMemory({
      tools: makeFakeTools(), skills: makeFakeSkills(), credentials: makeFakeCredentials(),
    });
    const { ctx, service } = mounted;
    const caller = hostCaller({ userId: 'owner', sessionId: 'session-pause', cwd: projectDir, projectId: 'git-pause' });
    const seed = await service.rememberCandidate({ kind: 'preference', content: 'PAUSE_RECALL_SEED 回答先给结论。', scope: 'user' }, caller);
    assert.equal(seed.accepted, true);
    assert.equal((await service.confirm(seed.record.id, 'confirmed for pause test', caller, 'user')).ok, true);

    volatileUpdate(mounted, { recallEnabled: false });
    assert.equal(mounted.service, service, 'volatile toggle must not remount the plugin');
    assert.equal(service.getStatus().features.recallEnabled, false);
    assert.equal(service.getStatus().automation.recallEnabled, false);
    assert.equal(service.getStatus().automation.recallPaused, true);
    const session = { id: 'session-pause', header: { cwd: projectDir } };
    const agent = { id: session.id, session };
    const pausedInput = message('u-paused', '请按回答先给结论的偏好继续检查。');
    const pausedRecall = await preStep(ctx, {
      agent, messages: [pausedInput], turn: 2, step: 1,
      nextDecision: { kind: 'enter', messages: [pausedInput], startsRequestSeries: true },
    });
    assert.equal(pausedRecall.messages.length, 1, 'paused recall must not inject a memory card');
    assert.equal(pausedRecall.startsRequestSeries, true);

    volatileUpdate(mounted, { recallEnabled: true });
    assert.equal(service.getStatus().features.recallEnabled, true);
    const resumedInput = message('u-resumed', '请按回答先给结论的偏好继续检查。');
    const resumedRecall = await preStep(ctx, {
      agent, messages: [resumedInput], turn: 3, step: 1,
      nextDecision: { kind: 'enter', messages: [resumedInput], startsRequestSeries: true },
    });
    assert.equal(resumedRecall.messages.length, 2);
    assert.equal(resumedRecall.messages[1].source.kind, 'copilot-memory');
    assert.match(resumedRecall.messages[1].content[0].text, new RegExp(seed.record.logicalId ?? seed.record.id));

    const completeTurn = (sessionId, turn, text) => [
      event(turn * 10, 'turn/start', { turn }),
      event(turn * 10 + 1, 'user/message', message('u-' + turn, text)),
      event(turn * 10 + 2, 'turn/end', { turn, reason: { kind: 'completed' } }),
    ];
    volatileUpdate(mounted, { captureEnabled: false });
    assert.equal(service.getStatus().features.captureEnabled, false);
    assert.equal(service.getStatus().automation.captureEnabled, false);
    assert.equal(service.getStatus().automation.capturePaused, true);
    const pausedSession = { id: 'session-capture-pause', header: { cwd: projectDir } };
    const before = service.getStatus();
    for (const item of completeTurn('session-capture-pause', 1, '记住：CAPTURE_PAUSED_SENTINEL 暂停时不应后台抽取。')) {
      ctx.emit('session/event', pausedSession, item);
    }
    await service.whenIdle();
    const afterPaused = service.getStatus();
    assert.equal(afterPaused.counts.total, before.counts.total, 'paused capture must not create memories');
    assert.equal(afterPaused.background.completed, before.background.completed, 'paused capture must not schedule background extraction');
    assert.equal(afterPaused.background.pending, 0);

    volatileUpdate(mounted, { captureEnabled: true });
    for (const item of completeTurn('session-capture-pause', 2, '记住：CAPTURE_RESUMED_SENTINEL 恢复后应后台抽取。')) {
      ctx.emit('session/event', pausedSession, item);
    }
    await service.whenIdle();
    assert.equal(service.getStatus().counts.total, before.counts.total + 1);
    const records = await service.listForReview({ scope: 'session', limit: 20 }, hostCaller({ userId: 'owner', sessionId: 'session-capture-pause' }));
    assert.equal(records.length, 1);
    assert.match(records[0].content, /CAPTURE_RESUMED_SENTINEL/);
    await mounted.dispose();
  } finally {
    restore();
    cleanupHome(home);
  }
});

test('status exposes index, degraded, pending embedding/task queues, budgets, retention and storage facts without content', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const mounted = await mountMemory({
      tools: makeFakeTools(), skills: makeFakeSkills(), credentials: makeFakeCredentials(),
    });
    const { service } = mounted;
    const caller = hostCaller({ userId: 'owner', sessionId: 'session-status' });
    const marker = 'STATUS_CONTENT_MARKER_SHOULD_NOT_APPEAR';
    const a = await service.rememberCandidate({ kind: 'fact', content: marker + ' alpha', scope: 'user' }, caller);
    const b = await service.rememberCandidate({ kind: 'fact', content: marker + ' beta', scope: 'user' }, caller);
    assert.equal(a.accepted && b.accepted, true);
    await service.relate({ fromId: a.record.id, relation: 'references', toId: b.record.id }, caller);
    const failingProvider = {
      model: 'ops-status-model', dimension: 2,
      async embed() { throw new Error('embedding unavailable ' + marker); },
    };
    await service.setEmbeddingProvider(failingProvider);

    volatileUpdate(mounted, {
      candidateRetentionDays: 2,
      evidenceRetentionDays: 5,
      recallLimit: 7,
      recallBudgetMs: 650,
      deepSearchBudgetMs: 1800,
      extractionTimeoutMs: 4000,
      extractionMaxTokens: 512,
      searchLimit: 9,
      searchCharBudget: 1800,
      searchTokenBudget: 420,
      maxExcerptChars: 320,
      externalMaxConcurrency: 2,
      busyTimeoutMs: 1234,
    });
    const status = service.getStatus();
    assert.equal(status.retrieval.fts.available, true);
    assert.ok(status.retrieval.fts.indexed >= 2);
    assert.equal(status.retrieval.graph.available, true);
    assert.ok(status.retrieval.graph.edges >= 2);
    assert.equal(status.retrieval.vectors.available, true);
    assert.ok(status.retrieval.vectors.pending >= 2, 'failed embeddings remain pending');
    assert.ok(Array.isArray(status.degraded));
    assert.equal(status.storage.journalMode, 'wal');
    assert.equal(status.storage.wal, true);
    assert.equal(status.storage.busyTimeoutMs, 1234);
    assert.equal(status.storage.ready, true);
    assert.equal(status.automation.captureEnabled, true);
    assert.equal(status.automation.recallEnabled, true);
    assert.equal(status.queues.embeddingsPending, status.retrieval.vectors.pending);
    assert.equal(status.queues.backgroundPending, status.background.pending);
    assert.equal(typeof status.queues.backgroundCompleted, 'number');
    assert.equal(typeof status.queues.backgroundFailed, 'number');
    assert.equal(status.budgets.recallLimit, 7);
    assert.equal(status.budgets.recallBudgetMs, 650);
    assert.equal(status.budgets.deepSearchBudgetMs, 1800);
    assert.equal(status.budgets.extractionTimeoutMs, 4000);
    assert.equal(status.budgets.extractionMaxTokens, 512);
    assert.equal(status.budgets.searchLimit, 9);
    assert.equal(status.budgets.searchCharBudget, 1800);
    assert.equal(status.budgets.searchTokenBudget, 420);
    assert.equal(status.budgets.maxExcerptChars, 320);
    assert.equal(status.budgets.externalMaxConcurrency, 2);
    assert.equal(status.budgets.candidateRetentionDays, 2);
    assert.equal(status.budgets.evidenceRetentionDays, 5);
    assert.equal(status.retention.candidateRetentionDays, 2);
    assert.equal(status.retention.evidenceRetentionDays, 5);
    const serialized = JSON.stringify(status);
    assert.equal(serialized.includes(marker), false, 'status must not contain memory or query content');
    await mounted.dispose();
  } finally {
    restore();
    cleanupHome(home);
  }
});

test('consistency verification detects derived-index drift and manual rebuild restores usable FTS, vec0 and graph from the ledger', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const mounted = await mountMemory({
      tools: makeFakeTools(), skills: makeFakeSkills(), credentials: makeFakeCredentials(),
    });
    const { service } = mounted;
    const caller = hostCaller({ userId: 'owner', sessionId: 'session-consistency' });
    const a = await service.rememberCandidate({ kind: 'fact', content: 'consistency rebuild alpha anchor', scope: 'user' }, caller);
    const b = await service.rememberCandidate({ kind: 'fact', content: 'consistency rebuild beta linked', scope: 'user' }, caller);
    assert.equal(a.accepted && b.accepted, true);
    await service.relate({ fromId: a.record.id, relation: 'references', toId: b.record.id }, caller);
    const provider = makeFixedProvider('ops-consistency-model', 2, {
      'consistency rebuild alpha anchor': [1, 0],
      'consistency rebuild beta linked': [0, 1],
      'consistencyprobe': [1, 0],
    });
    await service.setEmbeddingProvider(provider);
    await service.rebuildRetrievalIndex();

    const clean = await service.verifyRetrievalConsistency();
    assert.equal(clean.ok, true, JSON.stringify(clean.issues));
    assert.equal(clean.ledgerIntact, true);
    assert.deepEqual(clean.issues, []);
    assert.equal(clean.fts.expected, 2);
    assert.equal(clean.fts.indexed, 2);
    assert.equal(clean.fts.missing.length, 0);
    assert.equal(clean.graph.indexedEdges, clean.graph.expectedEdges);
    assert.ok(clean.graph.indexedEdges >= 2);
    assert.equal(clean.vectors.fresh, 2);
    assert.equal(clean.vectors.pending, 0);
    assert.equal(clean.vectors.orphanEntries, 0);
    assert.equal(clean.vectors.rowMismatch, 0);

    // Corrupt each derived index independently without touching the authoritative ledger.
    mutateLedger(home, 'DELETE FROM commitment_fts WHERE commitment_id = ' + "'" + a.record.id + "'");
    mutateLedger(home, 'DELETE FROM graph_edges');
    mutateLedger(home, 'DELETE FROM vector_entries WHERE commitment_id = ' + "'" + b.record.id + "'");
    const drifted = await service.verifyRetrievalConsistency();
    assert.equal(drifted.ok, false);
    assert.equal(drifted.ledgerIntact, true);
    assert.deepEqual(drifted.fts.missing, [a.record.id]);
    assert.equal(drifted.graph.missingEdges > 0 || drifted.graph.extraEdges > 0 || drifted.graph.signatureOk === false, true);
    assert.equal(drifted.vectors.pending >= 1, true);
    assert.ok(drifted.issues.some((issue) => issue.startsWith('fts-')));
    assert.ok(drifted.issues.some((issue) => issue.startsWith('graph-')));
    assert.ok(drifted.issues.some((issue) => issue.startsWith('vectors-')));

    const report = await service.rebuildRetrievalIndexForPage();
    assert.equal(report.fts.ok, true);
    assert.equal(report.fts.indexed, 2);
    assert.equal(report.graph.ok, true);
    assert.equal(report.vectors.ok, true);
    assert.equal(report.vectors.indexed, 2);
    assert.equal(report.ledgerIntact, true);

    const repaired = await service.verifyRetrievalConsistencyForPage();
    assert.equal(repaired.ok, true, JSON.stringify(repaired.issues));
    assert.deepEqual(repaired.issues, []);
    assert.equal(repaired.fts.missing.length, 0);
    assert.equal(repaired.graph.missingEdges, 0);
    assert.equal(repaired.vectors.pending, 0);
    assert.equal(repaired.vectors.fresh, 2);
    const lexical = await service.search({ query: 'consistency rebuild alpha anchor', scope: 'user', limit: 10 }, caller);
    assert.ok(lexical.items.some((item) => item.id === a.record.id), 'FTS repaired');
    const vector = await service.search({ query: 'consistencyprobe', scope: 'user', limit: 10 }, caller);
    assert.ok(vector.items.some((item) => item.id === a.record.id), 'vec0 repaired');
    const graph = await service.search({ query: 'consistency rebuild alpha anchor', scope: 'user', limit: 10 }, caller);
    assert.ok(graph.items.some((item) => item.id === b.record.id), 'typed graph repaired');
    await mounted.dispose();
  } finally {
    restore();
    cleanupHome(home);
  }
});

test('ordered migrations roll back atomically on failure; the plugin refuses writes with a diagnostic code and fail-open hooks', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const dataDir = join(home, 'data', 'dsh-copilot-memory');
    mkdirSync(dataDir, { recursive: true });
    const ledgerFile = join(dataDir, 'memory.sqlite');
    const legacyDb = openRawDb(ledgerFile);
    try {
      legacyDb.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE legacy_marker(value TEXT NOT NULL);
        INSERT INTO legacy_marker(value) VALUES ('migration-failure-preserves-this-row');
        PRAGMA user_version = 5;
      `);
    } finally {
      legacyDb.close();
    }
    assert.deepEqual(SCHEMA_MIGRATIONS.map((migration) => migration.version), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    assert.equal(CURRENT_SCHEMA_VERSION, 10);
    let migrationError;
    try {
      new MemoryLedger(ledgerFile);
    } catch (error) {
      migrationError = error;
    }
    assert.ok(migrationError, 'opening a v5 ledger without its legacy skill table must fail migration 6');
    assert.equal(migrationError.code, 'MEMORY_MIGRATION_FAILED');
    assert.match(migrationError.message, /6/);
    assert.equal(/memory_skills|SELECT|INSERT|migration-failure-preserves/.test(migrationError.message), false, 'diagnostic is sanitized');
    const afterFailure = openRawDb(ledgerFile);
    try {
      assert.equal(afterFailure.prepare('PRAGMA user_version').get().user_version, 5, 'failed migration rolled back version bump');
      assert.equal(afterFailure.prepare('SELECT value FROM legacy_marker').get().value, 'migration-failure-preserves-this-row');
      assert.equal(afterFailure.prepare("SELECT name FROM sqlite_master WHERE name = 'memory_skill_records'").get(), undefined, 'partial DDL rolled back');
    } finally {
      afterFailure.close();
    }

    const tools = makeFakeTools();
    const mounted = await mountMemory({ tools, skills: makeFakeSkills(), credentials: makeFakeCredentials() });
    const { ctx, service } = mounted;
    const status = service.getStatus();
    assert.equal(status.ready, false);
    assert.equal(status.schemaVersion, null);
    assert.equal(status.storage.failureCode, 'MEMORY_MIGRATION_FAILED');
    assert.match(String(status.storage.failureDiagnostic), /migration.*6|6.*migration/i);
    assert.equal(status.degraded.includes('ledger-unavailable'), true);
    assert.equal(status.degraded.includes('ledger-migration-failed'), true);
    const exec = { signal: new AbortController().signal, agent: { id: 's1', session: { id: 's1', header: { cwd: home } } } };
    await assert.rejects(
      () => tools.get('memory_remember').execute({ kind: 'fact', content: 'MIGRATION_WRITE_REFUSED' }, exec),
      (error) => error.code === 'MEMORY_MIGRATION_FAILED' && error.message.includes('MIGRATION_WRITE_REFUSED') === false,
    );
    await assert.rejects(
      () => tools.get('memory_search').execute({ query: 'migration probe' }, exec),
      (error) => error.code === 'MEMORY_MIGRATION_FAILED',
    );
    const direct = await preStep(ctx, {
      agent: { id: 's1', session: { id: 's1', header: { cwd: home } } },
      messages: [message('u1', '迁移失败时召回应保持 fail-open')], turn: 1, step: 1,
      nextDecision: { kind: 'enter', messages: [message('u1', '迁移失败时召回应保持 fail-open')], startsRequestSeries: true },
    });
    assert.equal(direct.messages.length, 1);
    const session = { id: 'migration-failed-session', header: { cwd: home } };
    assert.doesNotThrow(() => {
      ctx.emit('session/event', session, event(0, 'turn/start', { turn: 1 }));
      ctx.emit('session/event', session, event(1, 'user/message', message('u2', '迁移失败时捕获应保持 fail-open')));
      ctx.emit('session/event', session, event(2, 'turn/end', { turn: 1, reason: { kind: 'completed' } }));
    });
    await service.whenIdle();
    assert.equal(service.getStatus().counts.total, 0);
    const finalDb = openRawDb(ledgerFile);
    try {
      assert.equal(finalDb.prepare('PRAGMA user_version').get().user_version, 5);
      assert.equal(finalDb.prepare('SELECT COUNT(*) AS n FROM legacy_marker').get().n, 1);
    } finally {
      finalDb.close();
    }
    await mounted.dispose();
  } finally {
    restore();
    cleanupHome(home);
  }
});

test('write failures and closed/unavailable ledgers yield stable tool codes while automatic recall and capture fail open', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const projectDir = join(home, 'repo');
    mkdirSync(join(projectDir, '.git'), { recursive: true });
    const logs = [];
    const tools = makeFakeTools();
    const mounted = await mountMemory({
      tools, skills: makeFakeSkills(), credentials: makeFakeCredentials(),
      extraServices: { logger: { warn(message) { logs.push(String(message)); } } },
    });
    const { ctx, service } = mounted;
    const exec = { signal: new AbortController().signal, agent: { id: 'session-errors', session: { id: 'session-errors', header: { cwd: projectDir } } } };
    const seed = await service.rememberCandidate({ kind: 'preference', content: 'WRITE_FAILURE_RECALL_SEED 回答先给结论。', scope: 'user' }, hostCaller({ userId: 'owner', sessionId: 'session-errors', cwd: projectDir, projectId: 'git-errors' }));
    assert.equal((await service.confirm(seed.record.id, 'confirm seed', hostCaller({ userId: 'owner', sessionId: 'session-errors', cwd: projectDir, projectId: 'git-errors' }), 'user')).ok, true);
    const seedCount = service.getStatus().counts.total;

    mutateLedger(home, "CREATE TRIGGER ops_block_commit BEFORE INSERT ON commitments BEGIN SELECT RAISE(ABORT, 'blocked-by-contract-test'); END");
    const marker = 'TOOL_WRITE_FAILURE_MARKER_DO_NOT_ECHO';
    await assert.rejects(
      () => tools.get('memory_remember').execute({ kind: 'fact', content: marker }, exec),
      (error) => {
        assert.equal(error.code, 'MEMORY_LEDGER_WRITE_FAILED');
        assert.equal(error.message.includes(marker), false);
        assert.equal(error.message.includes('blocked-by-contract-test'), false);
        return true;
      },
    );
    await assert.rejects(
      () => service.rememberCandidate({ kind: 'fact', content: marker, scope: 'user' }, hostCaller({ userId: 'owner', sessionId: 'session-errors' })),
      (error) => error.code === 'MEMORY_LEDGER_WRITE_FAILED',
    );
    assert.equal(service.getStatus().counts.total, seedCount, 'failed write rolls back its evidence and commitment');
    const afterWriteFailure = service.getStatus();
    assert.equal(afterWriteFailure.storage.writesFailed >= 1, true);
    assert.equal(afterWriteFailure.storage.failureCode, 'MEMORY_LEDGER_WRITE_FAILED');
    assert.equal(afterWriteFailure.degraded.includes('ledger-write-failed'), true);
    assert.equal(JSON.stringify(afterWriteFailure).includes(marker), false);
    const searchStillWorks = await tools.get('memory_search').execute({ query: 'WRITE_FAILURE_RECALL_SEED', deep: false }, exec);
    assert.ok(searchStillWorks.cards.some((card) => card.id === seed.record.id), 'reads still work while a trigger blocks writes');
    mutateLedger(home, 'DROP TRIGGER ops_block_commit');
    const recoveredWrite = await service.rememberCandidate({ kind: 'fact', content: 'WRITE_RECOVERY_MARKER after trigger removal', scope: 'user' }, hostCaller({ userId: 'owner', sessionId: 'session-errors' }));
    assert.equal(recoveredWrite.accepted, true);
    assert.equal(service.getStatus().storage.failureCode, null, 'successful commit clears the transient write failure state');
    assert.equal(service.getStatus().degraded.includes('ledger-write-failed'), false);

    const closedLedger = serviceLedger(service);
    closedLedger.close();
    await assert.rejects(
      () => tools.get('memory_remember').execute({ kind: 'fact', content: 'CLOSED_LEDGER_WRITE' }, exec),
      (error) => error.code === 'MEMORY_LEDGER_UNAVAILABLE',
    );
    await assert.rejects(
      () => tools.get('memory_search').execute({ query: 'WRITE_FAILURE_RECALL_SEED', deep: false }, exec),
      (error) => error.code === 'MEMORY_LEDGER_UNAVAILABLE',
    );
    await assert.rejects(
      () => tools.get('memory_get').execute({ id: seed.record.id }, exec),
      (error) => error.code === 'MEMORY_LEDGER_UNAVAILABLE',
    );
    const closedStatus = service.getStatus();
    assert.equal(closedStatus.ready, false);
    assert.equal(closedStatus.storage.closed, true);
    assert.equal(closedStatus.degraded.includes('ledger-unavailable'), true);
    const session = { id: 'session-errors', header: { cwd: projectDir } };
    const directInput = message('u-closed', '请按回答先给结论的偏好检查。');
    const failOpenRecall = await preStep(ctx, {
      agent: { id: session.id, session }, messages: [directInput], turn: 3, step: 1,
      nextDecision: { kind: 'enter', messages: [directInput], startsRequestSeries: true },
    });
    assert.equal(failOpenRecall.messages.length, 1);
    assert.equal(failOpenRecall.startsRequestSeries, true);
    const beforeFailed = service.getStatus().background.failed;
    assert.doesNotThrow(() => {
      ctx.emit('session/event', session, event(0, 'turn/start', { turn: 1 }));
      ctx.emit('session/event', session, event(1, 'user/message', message('u-capture', '记住：CLOSED_LEDGER_CAPTURE_MARKER')));
      ctx.emit('session/event', session, event(2, 'turn/end', { turn: 1, reason: { kind: 'completed' } }));
    });
    await service.whenIdle();
    assert.equal(service.getStatus().background.failed > beforeFailed, true);
    await mounted.dispose();

    // Ledger path unavailable from the start (a directory occupies the SQLite file path).
    const unavailableHome = makeTempHome();
    const restoreUnavailable = withEnv(unavailableHome);
    try {
      mkdirSync(join(unavailableHome, 'data', 'dsh-copilot-memory', 'memory.sqlite'), { recursive: true });
      const unavailableLogs = [];
      const unavailableTools = makeFakeTools();
      const unavailable = await mountMemory({
        tools: unavailableTools, skills: makeFakeSkills(), credentials: makeFakeCredentials(),
        extraServices: { logger: { warn(message) { unavailableLogs.push(String(message)); } } },
      });
      const status = unavailable.service.getStatus();
      assert.equal(status.ready, false);
      assert.equal(status.storage.failureCode, 'MEMORY_LEDGER_UNAVAILABLE');
      assert.equal(status.degraded.includes('ledger-unavailable'), true);
      assert.equal(JSON.stringify(status).includes(unavailableHome), false, 'diagnostic never contains filesystem paths');
      await assert.rejects(
        () => unavailableTools.get('memory_remember').execute({ kind: 'fact', content: 'UNAVAILABLE_LEDGER_WRITE' }, {
          signal: new AbortController().signal,
          agent: { id: 'u-session', session: { id: 'u-session', header: { cwd: unavailableHome } } },
        }),
        (error) => error.code === 'MEMORY_LEDGER_UNAVAILABLE',
      );
      const input = message('u-1', '记忆不可用时自动召回仍不破坏会话');
      const decision = await preStep(unavailable.ctx, {
        agent: { id: 'u-session', session: { id: 'u-session', header: { cwd: unavailableHome } } },
        messages: [input], turn: 1, step: 1,
        nextDecision: { kind: 'enter', messages: [input], startsRequestSeries: true },
      });
      assert.equal(decision.messages.length, 1);
      assert.equal(decision.startsRequestSeries, true);
      assert.doesNotThrow(() => {
        unavailable.ctx.emit('session/event', { id: 'u-session', header: { cwd: unavailableHome } }, event(0, 'turn/end', { turn: 1, reason: { kind: 'completed' } }));
      });
      await unavailable.service.whenIdle();
      assert.equal(unavailable.service.getStatus().counts.total, 0);
      assert.equal(unavailableLogs.join('\n').includes(unavailableHome), false);
      await unavailable.dispose();
    } finally {
      restoreUnavailable();
      cleanupHome(unavailableHome);
    }
    assert.equal(logs.join('\n').includes(marker), false);
  } finally {
    restore();
    cleanupHome(home);
  }
});

test('concurrent writers, busy timeout, close/reopen and abrupt process exit preserve committed ledger state and rebuild indexes', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const first = await mountMemory({ tools: makeFakeTools(), skills: makeFakeSkills(), credentials: makeFakeCredentials() });
    const second = await mountMemory({ tools: makeFakeTools(), skills: makeFakeSkills(), credentials: makeFakeCredentials() });
    assert.ok(first.service.getStatus().storage.busyTimeoutMs >= 5000);
    const operations = [];
    for (let index = 0; index < 20; index += 1) {
      operations.push(first.service.rememberCandidate({
        kind: 'fact', content: 'CONCURRENT_WRITER_FIRST_' + index + ' durable row', scope: 'user',
      }, hostCaller({ userId: 'owner', sessionId: 'concurrency-a' })));
      operations.push(second.service.rememberCandidate({
        kind: 'fact', content: 'CONCURRENT_WRITER_SECOND_' + index + ' durable row', scope: 'user',
      }, hostCaller({ userId: 'owner', sessionId: 'concurrency-b' })));
    }
    const results = await Promise.all(operations);
    assert.equal(results.every((result) => result.accepted === true), true);
    assert.equal(first.service.getStatus().counts.total, 40);
    assert.equal(second.service.getStatus().counts.total, 40);
    assert.ok(first.service.getStatus().storage.writesCommitted >= 20);
    await first.dispose();
    await second.dispose();

    const reopened = await mountMemory({ tools: makeFakeTools(), skills: makeFakeSkills(), credentials: makeFakeCredentials() });
    assert.equal(reopened.service.getStatus().counts.total, 40);
    assert.equal(reopened.service.getStatus().retrieval.fts.indexed, 40);
    const found = await reopened.service.search({ query: 'CONCURRENT_WRITER_SECOND_17', scope: 'user', limit: 10 }, hostCaller({ userId: 'owner', sessionId: 'reopen' }));
    assert.ok(found.items.some((item) => item.content.includes('CONCURRENT_WRITER_SECOND_17')));
    await reopened.dispose();

    // Crash simulation: a separate process commits and exits without closing/disposing the ledger.
    const crashHome = makeTempHome();
    const packageRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
    const script = [
      "import { Context } from '@deepseek-ai/cordis';",
      "import * as plugin from './dist/index.js';",
      "import { hostCaller } from './test-support/harness.mjs';",
      'const ctx = new Context();',
      'const fiber = ctx.plugin(plugin, {});',
      'await fiber;',
      "const service = ctx.get('copilotMemory');",
      "const result = await service.rememberCandidate({ kind: 'fact', content: 'CRASH_RECOVERY_SENTINEL survives abrupt exit', scope: 'user' }, hostCaller({ userId: 'owner', sessionId: 'crash-session' }));",
      'if (!result.accepted) process.exit(3);',
      'process.exit(0);',
    ].join('\n');
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: packageRoot,
      env: { ...process.env, DSH_HOME: crashHome },
      encoding: 'utf8',
      timeout: 30000,
    });
    assert.equal(child.status, 0, 'crash-simulation process failed: ' + String(child.stderr));
    const restoreCrash = withEnv(crashHome);
    try {
      const recovered = await mountMemory({ tools: makeFakeTools(), skills: makeFakeSkills(), credentials: makeFakeCredentials() });
      assert.equal(recovered.service.getStatus().counts.total, 1);
      const search = await recovered.service.search({ query: 'CRASH_RECOVERY_SENTINEL', scope: 'user', limit: 10 }, hostCaller({ userId: 'owner', sessionId: 'after-crash' }));
      assert.equal(search.items.length, 1);
      assert.match(search.items[0].content, /survives abrupt exit/);
      await recovered.dispose();
    } finally {
      restoreCrash();
      cleanupHome(crashHome);
    }
  } finally {
    restore();
    cleanupHome(home);
  }
});

test('hot unload clears timers/listeners/database registrations and remount registers exactly once', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const originalSetTimeout = globalThis.setTimeout;
    const originalClearTimeout = globalThis.clearTimeout;
    const originalSetInterval = globalThis.setInterval;
    const originalClearInterval = globalThis.clearInterval;
    const liveTimers = new Map();
    const liveIntervals = new Map();
    globalThis.setTimeout = (...args) => {
      const handle = originalSetTimeout(...args);
      liveTimers.set(handle, args[1]);
      return handle;
    };
    globalThis.clearTimeout = (handle) => {
      liveTimers.delete(handle);
      return originalClearTimeout(handle);
    };
    globalThis.setInterval = (...args) => {
      const handle = originalSetInterval(...args);
      liveIntervals.set(handle, args[1]);
      return handle;
    };
    globalThis.clearInterval = (handle) => {
      liveIntervals.delete(handle);
      return originalClearInterval(handle);
    };
    try {
      const tools = makeFakeTools();
      const skills = makeFakeSkills();
      const credentials = makeFakeCredentials();
      const ctx = new (await import('@deepseek-ai/cordis')).Context();
      ctx.provide('tools', tools);
      ctx.provide('skills', skills);
      ctx.provide('credentials', credentials);
      const baselineTimers = new Set(liveTimers.keys());
      const fiber = ctx.plugin(memoryPlugin, {});
      await fiber;
      const service = ctx.get('copilotMemory');
      const ledger = serviceLedger(service);
      assert.ok(liveTimers.size > 0 || liveIntervals.size > 0, 'retention timer should be registered while mounted');
      assert.equal(tools.tools.size, 12);
      assert.equal(skills.providers.size, 1);
      await fiber.dispose();
      assert.equal(ledger.isClosed, true, 'database handle closed on unload');
      assert.equal(tools.tools.size, 0);
      assert.equal(skills.providers.size, 0);
      assert.equal([...liveTimers.keys()].filter((handle) => !baselineTimers.has(handle)).length, 0, 'no timers remain after unload');
      assert.equal(liveIntervals.size, 0, 'no intervals remain after unload');
      assert.throws(() => rawLedgerDatabase(ledger).prepare('SELECT 1'), (error) => error.code === 'MEMORY_LEDGER_UNAVAILABLE');
      assert.equal(service.getStatus().ready, false);

      // Remount on the same host context: one registration each, one listener per emitted event.
      const remountFiber = ctx.plugin(memoryPlugin, {});
      await remountFiber;
      const remounted = ctx.get('copilotMemory');
      assert.equal(tools.tools.size, 12);
      assert.equal(skills.providers.size, 1);
      const session = { id: 'session-remount', header: { cwd: home } };
      const before = remounted.getStatus().counts.total;
      ctx.emit('session/event', session, event(0, 'turn/start', { turn: 1 }));
      ctx.emit('session/event', session, event(1, 'user/message', message('u1', '记住：HOT_RELOAD_SINGLE_CAPTURE 只应捕获一次')));
      ctx.emit('session/event', session, event(2, 'turn/end', { turn: 1, reason: { kind: 'completed' } }));
      await remounted.whenIdle();
      assert.equal(remounted.getStatus().counts.total, before + 1, 'hot reload must not duplicate listeners or writes');
      await remountFiber.dispose();
      assert.equal([...liveTimers.keys()].filter((handle) => !baselineTimers.has(handle)).length, 0, 'no timers remain after second unload');
      assert.equal(liveIntervals.size, 0, 'no intervals remain after second unload');
    } finally {
      globalThis.setTimeout = originalSetTimeout;
      globalThis.clearTimeout = originalClearTimeout;
      globalThis.setInterval = originalSetInterval;
      globalThis.clearInterval = originalClearInterval;
    }
  } finally {
    restore();
    cleanupHome(home);
  }
});

test('configured busy timeout bounds a locked writer without corrupting state and retries after release', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const mounted = await mountMemory({ tools: makeFakeTools(), skills: makeFakeSkills(), credentials: makeFakeCredentials() });
    volatileUpdate(mounted, { busyTimeoutMs: 40 });
    assert.equal(mounted.service.getStatus().storage.busyTimeoutMs, 40);
    const file = join(home, 'data', 'dsh-copilot-memory', 'memory.sqlite');
    const blocker = openRawDb(file);
    try {
      blocker.exec('BEGIN IMMEDIATE');
      const started = Date.now();
      await assert.rejects(
        () => mounted.service.rememberCandidate({ kind: 'fact', content: 'BUSY_TIMEOUT_RETRY_MARKER', scope: 'user' }, hostCaller({ userId: 'owner', sessionId: 'busy-session' })),
        (error) => error.code === 'MEMORY_LEDGER_WRITE_FAILED',
      );
      assert.ok(Date.now() - started >= 25, 'the writer honors the configured busy timeout before failing');
      assert.equal(mounted.service.getStatus().counts.total, 0);
      blocker.exec('ROLLBACK');
    } finally {
      blocker.close();
    }
    const retry = await mounted.service.rememberCandidate({ kind: 'fact', content: 'BUSY_TIMEOUT_RETRY_MARKER', scope: 'user' }, hostCaller({ userId: 'owner', sessionId: 'busy-session' }));
    assert.equal(retry.accepted, true);
    assert.equal(mounted.service.getStatus().counts.total, 1);
    await mounted.dispose();
  } finally {
    restore();
    cleanupHome(home);
  }
});