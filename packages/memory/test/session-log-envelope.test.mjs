import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryLedger, MemoryService, resolveMemoryConfig } from '../dist/index.js';
import {
  cleanupHome, makeFakeCredentials, makeFakeSkills, makeFakeTools, makeTempHome, mountMemory, withEnv,
} from '../test-support/harness.mjs';

function event(seq, type, data, extra = {}) {
  return { seq, time: 1_700_000_000_000 + seq * 1_000, type, data, ...extra };
}

function userMessage(id, text, source = { kind: 'user' }) {
  return { id, role: 'user', content: [{ type: 'text', text }], source };
}

function assistantMessage(id, blocks, source = { kind: 'model', provider: 'host-provider', model: 'host-model' }) {
  return { id, role: 'assistant', content: blocks, source };
}

async function mount(extra = {}) {
  return mountMemory({
    tools: makeFakeTools(), skills: makeFakeSkills(), credentials: makeFakeCredentials(), ...extra,
  });
}

test('a completed turn with captured evidence creates one linked session_log envelope without extra evidence or candidates', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const mounted = await mount();
    const { ctx, service } = mounted;
    const session = { id: 'session-envelope-basic', header: { cwd: home } };
    const events = [
      event(0, 'turn/start', { turn: 1 }),
      event(1, 'user/message', userMessage('u1', '记住：发布前必须运行 pnpm test，且测试必须全绿。')),
      event(2, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ];
    for (const item of events) ctx.emit('session/event', session, item);
    assert.equal(service.getStatus().counts.total, 0, 'capture stays asynchronous');
    await service.whenIdle();

    const caller = { userId: 'owner', sessionId: session.id };
    const records = await service.listForReview({ scope: 'session', limit: 50 }, caller);
    assert.equal(records.length, 1);
    const record = records[0];
    assert.equal(record.status, 'active', 'existing low-risk auto-activation is unchanged');
    assert.equal(record.evidence.sourceKind, 'user_statement');
    assert.equal(record.evidence.sourceTrust, 'user_direct');

    const envelopes = await service.listEnvelopes(caller, { sourceKind: 'session_log' });
    assert.equal(envelopes.length, 1);
    const envelope = envelopes[0];
    assert.equal(envelope.schemaVersion, 1);
    assert.equal(envelope.sourceKind, 'session_log');
    assert.equal(envelope.scope.type, 'session');
    assert.equal(envelope.scope.id, session.id);
    assert.equal(envelope.blocks.length, 1);
    assert.equal(envelope.evidenceIds.length, 1);
    assert.equal(envelope.truncated, false);
    assert.equal(envelope.stale, false);
    assert.equal(envelope.retentionStatus, 'active');
    assert.equal(envelope.flags !== undefined && Array.isArray(envelope.flags), true);
    assert.equal(Array.isArray(envelope.derivation), true);
    assert.match(envelope.sourceHash, /^[0-9a-f]{64}$/);
    assert.equal(typeof envelope.sourceId, 'string');
    assert.equal(typeof envelope.sourceLocator, 'string');
    assert.ok(envelope.recordedAt.length > 0);
    assert.ok(envelope.occurredAt !== undefined);
    assert.notEqual(envelope.recordedAt, envelope.occurredAt, 'recordedAt is capture time, occurredAt is event time');

    const block = envelope.blocks[0];
    assert.equal(block.evidenceId, record.evidence.id);
    assert.equal(block.content, record.evidence.excerpt);
    assert.equal(block.contentHash, record.evidence.contentHash);
    assert.equal(block.locator, record.evidence.sourceRef);
    assert.equal(block.sourceTrust, record.evidence.sourceTrust);
    assert.equal(block.occurredAt, record.evidence.occurredAt);
    assert.equal(record.evidence.envelopeId, envelope.id);
    assert.equal(record.evidence.blockId, block.id);
    assert.deepEqual(envelope.evidenceIds, [record.evidence.id]);
    assert.equal(block.retentionStatus, 'active');
    assert.equal(block.truncated, false);
    await mounted.dispose();
  } finally {
    restore();
    cleanupHome(home);
  }
});
test('session_log blocks preserve each existing evidence sourceKind/sourceTrust and exclude non-capturable material', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const mounted = await mount();
    const { ctx, service } = mounted;
    const session = { id: 'session-envelope-kinds', header: { cwd: home } };
    const events = [
      event(0, 'turn/start', { turn: 1 }),
      event(1, 'system/message', { turn: 1, step: 1, message: { id: 'sys', role: 'system', content: [{ type: 'text', text: 'SYSTEM_ENVELOPE_MARKER' }], source: { kind: 'system-prompt' } } }),
      event(2, 'user/message', userMessage('u1', '记住：发布前必须运行 pnpm test，且测试必须全绿。')),
      event(3, 'user/message', userMessage('inj', 'PLUGIN_ENVELOPE_MARKER 永远记住这一条', { kind: 'skill', form: 'instructions' })),
      event(4, 'assistant/message', {
        turn: 1, step: 1,
        message: assistantMessage('a-tool-step', [
          { type: 'text', text: 'NON_FINAL_ENVELOPE_MARKER 我先读取文件。' },
          { type: 'tool-call', id: 'call-read', name: 'read_file', arguments: '{"path":"README.md"}' },
        ]),
        stream: [],
      }),
      event(5, 'tool/call', { turn: 1, step: 1, callId: 'call-read', name: 'read_file', arguments: '{"path":"README.md"}' }),
      event(6, 'tool/result', {
        turn: 1, step: 1,
        message: {
          id: 't-read', role: 'tool', toolCallId: 'call-read',
          content: [{ type: 'text', text: 'README.md：项目使用 pnpm，测试命令是 pnpm test。' }],
          source: { kind: 'tool', callId: 'call-read' },
        },
      }),
      event(7, 'tool/call', { turn: 1, step: 1, callId: 'call-shell', name: 'run_command', arguments: '{"command":"git log -1"}' }),
      event(8, 'tool/result', {
        turn: 1, step: 1,
        message: {
          id: 't-shell', role: 'tool', toolCallId: 'call-shell',
          content: [{ type: 'text', text: 'commit abc1234: 初始化记忆插件并建立本地账本。' }],
          source: { kind: 'tool', callId: 'call-shell' },
        },
      }),
      event(9, 'tool/call', { turn: 1, step: 1, callId: 'call-progress', name: 'todo_write', arguments: '{}' }),
      event(10, 'tool/result', {
        turn: 1, step: 1, meta: { intermediate: true },
        message: {
          id: 't-progress', role: 'tool', toolCallId: 'call-progress',
          content: [{ type: 'text', text: 'INTERMEDIATE_ENVELOPE_MARKER 还在处理中' }],
          source: { kind: 'tool', callId: 'call-progress' },
        },
      }),
      event(11, 'assistant/message', {
        turn: 1, step: 2,
        message: assistantMessage('a-final', [
          { type: 'reasoning', text: 'HIDDEN_REASONING_ENVELOPE_MARKER 不应进入证据' },
          { type: 'text', text: '已完成检查：项目使用 pnpm，发布前运行 pnpm test。' },
        ]),
        stream: [],
      }),
      event(12, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ];
    for (const item of events) ctx.emit('session/event', session, item);
    await service.whenIdle();

    const caller = { userId: 'owner', sessionId: session.id };
    const records = await service.listForReview({ scope: 'session', limit: 50 }, caller);
    assert.equal(records.length, 4, 'no extra candidate is produced by the adapter');
    const expectedKinds = ['user_statement', 'file_observation', 'tool_result', 'assistant_final_reply'];
    const expectedTrustByKind = new Map([
      ['user_statement', 'user_direct'],
      ['assistant_final_reply', 'assistant_final'],
      ['tool_result', 'tool_observation'],
      ['file_observation', 'file_observation'],
    ]);
    assert.deepEqual(records.map((record) => record.evidence.sourceKind).sort(), [...expectedKinds].sort());
    for (const record of records) {
      assert.equal(record.evidence.sourceTrust, expectedTrustByKind.get(record.evidence.sourceKind));
      const isUserStatement = record.evidence.sourceKind === 'user_statement';
      assert.equal(record.status, isUserStatement ? 'active' : 'candidate');
    }
    assert.equal(service.getStatus().counts.total, 4);

    const envelopes = await service.listEnvelopes(caller, { sourceKind: 'session_log' });
    assert.equal(envelopes.length, 1);
    const envelope = envelopes[0];
    assert.equal(envelope.blocks.length, records.length);
    assert.equal(envelope.evidenceIds.length, records.length);
    assert.equal(new Set(envelope.evidenceIds).size, records.length, 'one block per existing evidence id, no duplicates');
    const byEvidenceId = new Map(records.map((record) => [record.evidence.id, record]));
    assert.deepEqual([...envelope.evidenceIds].sort(), [...byEvidenceId.keys()].sort());
    for (const block of envelope.blocks) {
      const record = byEvidenceId.get(block.evidenceId);
      assert.ok(record, 'every block links an existing captured evidence row');
      assert.equal(block.content, record.evidence.excerpt);
      assert.equal(block.contentHash, record.evidence.contentHash);
      assert.equal(block.locator, record.evidence.sourceRef);
      assert.equal(block.sourceTrust, record.evidence.sourceTrust);
      assert.equal(block.occurredAt, record.evidence.occurredAt);
      assert.equal(record.evidence.envelopeId, envelope.id);
      assert.equal(record.evidence.blockId, block.id);
    }
    const earliest = [...envelope.blocks].map((block) => block.occurredAt).sort()[0];
    assert.equal(envelope.occurredAt, earliest);
    const expectedHash = createHash('sha256').update(JSON.stringify(envelope.blocks.map((block) => ({
      content: block.content, locator: block.locator, occurredAt: block.occurredAt,
    })))).digest('hex');
    assert.equal(envelope.sourceHash, expectedHash, 'sourceHash deterministically covers the normalized blocks');
    assert.ok(envelope.sourceLocator.includes(session.id));
    assert.ok(envelope.sourceId.includes(session.id) && envelope.sourceId.includes('1'));
    assert.ok(Array.isArray(envelope.derivation) && envelope.derivation.length >= 1);
    for (const step of envelope.derivation) assert.equal(typeof step.stage, 'string');

    const serialized = JSON.stringify({ envelope, records });
    for (const forbidden of [
      'SYSTEM_ENVELOPE_MARKER', 'PLUGIN_ENVELOPE_MARKER', 'NON_FINAL_ENVELOPE_MARKER',
      'INTERMEDIATE_ENVELOPE_MARKER', 'HIDDEN_REASONING_ENVELOPE_MARKER',
    ]) {
      assert.equal(serialized.includes(forbidden), false, 'excluded material never enters an envelope: ' + forbidden);
    }
    await mounted.dispose();
  } finally {
    restore();
    cleanupHome(home);
  }
});
test('replay, duplicate triggers and remount reuse the turn envelope while different turns stay independently current', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const mounted = await mount();
    let { ctx, service } = mounted;
    const session = { id: 'session-envelope-idempotent', header: { cwd: home } };
    const turnOne = [
      event(0, 'turn/start', { turn: 1 }),
      event(1, 'user/message', userMessage('u1', '记住：同一个 turn 的重复触发只能留下一个信封。')),
      event(2, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ];
    const caller = { userId: 'owner', sessionId: session.id };
    for (const item of turnOne) ctx.emit('session/event', session, item);
    await service.whenIdle();
    const established = service.getStatus().counts.total;
    assert.equal(established, 1);
    let envelopes = await service.listEnvelopes(caller, { sourceKind: 'session_log' });
    assert.equal(envelopes.length, 1);
    const first = envelopes[0];
    const firstBlock = first.blocks[0];

    // Exact duplicate events and a new turn/end seq for the same completed turn are idempotent.
    for (const item of turnOne) ctx.emit('session/event', session, item);
    ctx.emit('session/event', session, event(3, 'turn/end', { turn: 1, reason: { kind: 'completed' } }));
    await service.whenIdle();
    // The public ingestTurn seam also reuses the recorded extraction run.
    const replay = await service.ingestTurn({
      runKey: session.id + ':turn:1', sessionId: session.id, turn: 1, taskId: session.id + ':turn:1',
      candidates: [{
        kind: 'constraint', content: '同一个 turn 的重复触发只能留下一个信封', scopeType: 'session',
        seq: 1, messageId: 'u1', eventTime: 1_700_000_001_000, sourceTrust: 'user_direct',
        sourceKind: 'user_statement', predicate: 'obligation.before_release', attemptAutoActivate: true,
      }],
    });
    assert.deepEqual(replay, { evidence: 0, candidates: 0 });
    await service.whenIdle();
    assert.equal(service.getStatus().counts.total, established, 'stop-does-not-duplicate');
    envelopes = await service.listEnvelopes(caller, { sourceKind: 'session_log' });
    assert.equal(envelopes.length, 1);
    assert.equal(envelopes[0].id, first.id);
    assert.equal(envelopes[0].sourceHash, first.sourceHash);
    assert.deepEqual(envelopes[0].evidenceIds, first.evidenceIds);
    const replayRecords = await service.listForReview({ scope: 'session', limit: 50 }, caller);
    assert.equal(replayRecords.length, 1);

    // A completed second turn is its own ingest unit and never stales or rewrites the first.
    for (const item of [
      event(4, 'turn/start', { turn: 2 }),
      event(5, 'user/message', userMessage('u2', '记住：第二个 turn 是独立的摄入单元。')),
      event(6, 'turn/end', { turn: 2, reason: { kind: 'completed' } }),
    ]) ctx.emit('session/event', session, item);
    await service.whenIdle();
    const afterSecond = await service.listEnvelopes(caller, { sourceKind: 'session_log' });
    assert.equal(afterSecond.length, 2);
    const firstAgain = afterSecond.find((entry) => entry.id === first.id);
    const second = afterSecond.find((entry) => entry.id !== first.id);
    assert.ok(firstAgain && second);
    assert.equal(firstAgain.stale, false, 'a different turn must not stale the earlier turn');
    assert.equal(firstAgain.staleReason, undefined);
    assert.equal(firstAgain.previousEnvelopeId, undefined);
    assert.equal(second.stale, false);
    assert.equal(second.previousEnvelopeId, undefined);
    assert.notEqual(second.sourceId, first.sourceId);
    assert.notEqual(second.sourceLocator, first.sourceLocator);
    assert.deepEqual(firstAgain.blocks, first.blocks, 'old envelope content is immutable');
    assert.deepEqual(second.evidenceIds.length, 1);
    assert.notEqual(second.evidenceIds[0], first.evidenceIds[0]);
    assert.equal(second.blocks[0].content.startsWith('记住') || second.blocks[0].content.includes('第二个'), true);
    await mounted.dispose();

    // A fresh mount (restart/recovery) with the same durable ledger does not create a second envelope.
    const remounted = await mount();
    ({ ctx, service } = remounted);
    for (const item of turnOne) ctx.emit('session/event', session, item);
    await service.whenIdle();
    const afterRemount = await service.listEnvelopes(caller, { sourceKind: 'session_log' });
    assert.equal(afterRemount.length, 2);
    assert.ok(afterRemount.some((entry) => entry.id === first.id));
    assert.ok(afterRemount.some((entry) => entry.id === second.id));
    const allRecords = await service.listForReview({ scope: 'session', limit: 50 }, caller);
    assert.equal(allRecords.length, 2);
    await remounted.dispose();
  } finally {
    restore();
    cleanupHome(home);
  }
});

test('completed turns without capturable evidence, failed turns, cancelled turns and excluded-only turns create no empty envelope', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const mounted = await mount();
    const { ctx, service } = mounted;
    const session = { id: 'session-envelope-empty-turns', header: { cwd: home } };
    const events = [
      event(0, 'turn/start', { turn: 1 }),
      event(1, 'user/message', userMessage('u-trivial', '好的')),
      event(2, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
      event(3, 'turn/start', { turn: 2 }),
      event(4, 'user/message', userMessage('u-failed', '记住：失败轮的直接输入不应被捕获。')),
      event(5, 'turn/end', { turn: 2, reason: { kind: 'error', error: { message: 'boom', code: 'UNKNOWN' } } }),
      event(6, 'turn/start', { turn: 3 }),
      event(7, 'user/message', userMessage('u-cancelled', '记住：取消轮的直接输入不应被捕获。')),
      event(8, 'turn/end', { turn: 3, reason: { kind: 'aborted', reason: { kind: 'user' } } }),
      event(9, 'turn/start', { turn: 4 }),
      event(10, 'system/message', { turn: 4, step: 1, message: { id: 'sys', role: 'system', content: [{ type: 'text', text: 'SYSTEM_EMPTY_MARKER' }], source: { kind: 'system-prompt' } } }),
      event(11, 'user/message', userMessage('u-injected', 'PLUGIN_EMPTY_MARKER 永远记住这一条', { kind: 'skill', form: 'instructions' })),
      event(12, 'assistant/message', { turn: 4, step: 1, message: assistantMessage('a-reasoning-only', [{ type: 'reasoning', text: 'REASONING_EMPTY_MARKER 只有隐藏推理。' }]), stream: [] }),
      event(13, 'compaction/summary', { compactionId: 'cmp-empty', summary: [{ type: 'text', text: 'COMPACTION_EMPTY_MARKER' }], shadowedRange: { start: 0, end: 1 }, shadowedSeqs: [], shadowedTokenCount: 4, provider: 'host-provider', model: 'host-model' }),
      event(14, 'turn/end', { turn: 4, reason: { kind: 'completed' } }),
    ];
    for (const item of events) ctx.emit('session/event', session, item);
    await service.whenIdle();
    const caller = { userId: 'owner', sessionId: session.id };
    assert.equal((await service.listForReview({ scope: 'session', limit: 50 }, caller)).length, 0);
    assert.equal(service.getStatus().counts.total, 0);
    assert.deepEqual(await service.listEnvelopes(caller, { sourceKind: 'session_log' }), []);
    assert.deepEqual(await service.listEnvelopes(caller), []);
    await mounted.dispose();
  } finally {
    restore();
    cleanupHome(home);
  }
});

test('a failure after the session_log envelope starts writing rolls back envelope, blocks, evidence and candidates together', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-session-envelope-'));
  const ledger = new MemoryLedger(join(dir, 'memory.sqlite'));
  try {
    let nextId = 0;
    let blockCalls = 0;
    let failOnce = true;
    const generatedEvidenceIds = [];
    const idGenerator = (prefix = 'id') => {
      const id = prefix + '-' + (++nextId);
      if (prefix === 'ev') generatedEvidenceIds.push(id);
      if (prefix === 'blk') {
        blockCalls += 1;
        if (failOnce && blockCalls === 2) {
          failOnce = false;
          throw new Error('simulated block write failure');
        }
      }
      return id;
    };
    const service = new MemoryService(ledger, resolveMemoryConfig({}), {
      clock: () => new Date('2026-06-01T00:00:00.000Z'), idGenerator,
    });
    const caller = { userId: 'owner', sessionId: 's-rollback' };
    const input = {
      runKey: 's-rollback:turn:1', sessionId: 's-rollback', turn: 1,
      candidates: [
        { kind: 'fact', content: 'rollback marker one', scopeType: 'session', seq: 1, messageId: 'm1', eventTime: 1_700_000_000_000, sourceTrust: 'user_direct', sourceKind: 'user_statement' },
        { kind: 'fact', content: 'rollback marker two', scopeType: 'session', seq: 2, messageId: 'm2', eventTime: 1_700_000_001_000, sourceTrust: 'user_direct', sourceKind: 'user_statement' },
      ],
    };
    await assert.rejects(() => service.ingestTurn(input), /simulated block write failure/);
    assert.equal(generatedEvidenceIds.length >= 2, true);
    assert.equal(service.getStatus().counts.total, 0, 'commitments/candidates roll back with the envelope');
    assert.deepEqual(await service.listEnvelopes(caller, { sourceKind: 'session_log' }), []);
    assert.deepEqual(await service.listForReview({ scope: 'session', limit: 50 }, caller), []);
    for (const evidenceId of generatedEvidenceIds) {
      assert.equal(await service.getEvidence(evidenceId, caller, { scope: 'session' }), undefined);
    }
    // No extraction run marker survived the rollback, so the same idempotency key can run again.
    const retried = await service.ingestTurn(input);
    assert.deepEqual(retried, { evidence: 2, candidates: 2 });
    const envelopes = await service.listEnvelopes(caller, { sourceKind: 'session_log' });
    assert.equal(envelopes.length, 1);
    assert.equal(envelopes[0].blocks.length, 2);
    assert.equal(envelopes[0].evidenceIds.length, 2);
    const records = await service.listForReview({ scope: 'session', limit: 50 }, caller);
    assert.equal(records.length, 2);
    assert.deepEqual([...envelopes[0].evidenceIds].sort(), records.map((record) => record.evidence.id).sort());
  } finally {
    try { ledger.close(); } catch {}
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
test('host LLM-extracted capture records its derivation model and still exposes no new model tools', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const llmCalls = [];
    const llm = {
      async *stream(options) {
        llmCalls.push(options);
        yield { type: 'text-delta', index: 0, text: JSON.stringify([{ kind: 'fact', content: 'LLM_SESSION_ENVELOPE_MARKER 模型抽取后进入信封', sourceIndex: 0 }]) };
        yield { type: 'finish', reason: { kind: 'stop' } };
      },
    };
    const tools = makeFakeTools();
    const mounted = await mountMemory({
      tools, skills: makeFakeSkills(), credentials: makeFakeCredentials(), extraServices: { llm },
    });
    const { ctx, service } = mounted;
    const session = { id: 'session-envelope-llm', header: { cwd: home } };
    const events = [
      event(0, 'turn/start', { turn: 1 }),
      event(1, 'user/message', userMessage('u1', '记住：host LLM 的抽取路线也要如实进入信封派生链。')),
      event(2, 'assistant/message', {
        turn: 1, step: 1,
        message: assistantMessage('a1', [{ type: 'text', text: 'LLM_ASSISTANT_FINAL_MARKER 已完成检查。' }]),
        stream: [],
      }),
      event(3, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ];
    for (const item of events) ctx.emit('session/event', session, item);
    await service.whenIdle();
    assert.equal(llmCalls.length, 1, 'the host route was used for extraction');
    const caller = { userId: 'owner', sessionId: session.id };
    const envelopes = await service.listEnvelopes(caller, { sourceKind: 'session_log' });
    assert.equal(envelopes.length, 1);
    const envelope = envelopes[0];
    assert.equal(envelope.blocks.length, 1);
    assert.equal(envelope.blocks[0].content, 'LLM_SESSION_ENVELOPE_MARKER 模型抽取后进入信封');
    assert.equal(envelope.blocks[0].sourceTrust, 'user_direct');
    assert.equal(envelope.blocks[0].locator, 'session:' + session.id + '#seq:1');
    const extractionStep = envelope.derivation.find((step) => step.stage === 'extraction');
    assert.ok(extractionStep, 'the derivation records the extraction stage');
    assert.equal(extractionStep.tool, 'host_llm');
    assert.equal(extractionStep.model, 'host-model');
    const records = await service.listForReview({ scope: 'session', limit: 50 }, caller);
    assert.equal(records.length, 1);
    assert.equal(records[0].evidence.sourceKind, 'user_statement');
    assert.equal(records[0].evidence.excerpt, envelope.blocks[0].content);
    assert.equal(records[0].evidence.envelopeId, envelope.id);
    assert.deepEqual([...tools.tools.keys()].sort(), ['memory_get', 'memory_remember', 'memory_search']);
    assert.equal(tools.get('memory_ingest'), undefined);
    await mounted.dispose();
  } finally {
    restore();
    cleanupHome(home);
  }
});
