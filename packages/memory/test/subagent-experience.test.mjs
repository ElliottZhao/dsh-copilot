import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  cleanupHome, makeFakeCredentials, makeFakeSkills, makeFakeTools, makeTempHome, memoryPlugin, mountMemory, withEnv, hostCaller } from '../test-support/harness.mjs';

const BASE_TIME = 1_700_000_000_000;

async function findTaskExperience(service, id) {
  return (await service.listTaskExperiencesForReview(100)).find((entry) => entry.id === id);
}

function event(seq, type, data, extra = {}) {
  return { seq, time: BASE_TIME + seq * 1000, type, data, ...extra };
}

function userMessage(id, text, source = { kind: 'user' }) {
  return { id, role: 'user', content: [{ type: 'text', text }], source };
}

function assistantMessage(id, blocks, source = { kind: 'model', provider: 'host-provider', model: 'host-model' }) {
  return { id, role: 'assistant', content: blocks, source };
}

function agentTaskMessage(id, parentSessionId, taskText) {
  return {
    id, role: 'user',
    content: [
      { type: 'text', text: 'Agent lead sent a message: ' },
      { type: 'text', text: taskText },
    ],
    source: { kind: 'agent-message', form: 'relay', senderSessionId: parentSessionId },
  };
}

function childTurnEvents({ childId, parentSessionId, turn = 1, taskText, replyText, findingText = 'TOOL_FINDING: pnpm test passed 33 tests', seqStart = 0 }) {
  let seq = seqStart;
  const next = () => seq++;
  const events = [
    event(next(), 'turn/start', { turn }),
    event(next(), 'user/message', agentTaskMessage(`task-${childId}-${turn}`, parentSessionId, taskText)),
    event(next(), 'assistant/message', {
      turn, step: 1,
      message: assistantMessage(`a-${childId}-${turn}-tool`, [
        { type: 'text', text: '我先运行测试。' },
        { type: 'tool-call', id: `call-${turn}`, name: 'run_command', arguments: '{"command":"pnpm test"}' },
      ]),
      stream: [],
    }),
    event(next(), 'tool/call', { turn, step: 1, callId: `call-${turn}`, name: 'run_command', arguments: '{"command":"pnpm test"}' }),
    event(next(), 'tool/result', {
      turn, step: 1,
      message: {
        id: `t-${childId}-${turn}`, role: 'tool', toolCallId: `call-${turn}`,
        content: [{ type: 'text', text: findingText }],
        source: { kind: 'tool', callId: `call-${turn}` },
      },
    }),
    event(next(), 'assistant/message', {
      turn, step: 2,
      message: assistantMessage(`a-${childId}-${turn}-final`, [{ type: 'text', text: replyText }]),
      stream: [],
    }),
    event(next(), 'turn/end', { turn, reason: { kind: 'completed' } }),
  ];
  return { events, nextSeq: seq };
}

function makeSessionQuery(logs) {
  return {
    async readSession(id) {
      const entry = logs.get(id);
      if (entry === undefined) throw new Error(`no session ${id}`);
      if (entry.gate !== undefined) await entry.gate;
      return entry.snapshot;
    },
  };
}

async function mount(extra = {}) {
  return mountMemory({
    tools: makeFakeTools(), skills: makeFakeSkills(), credentials: makeFakeCredentials(), ...extra,
  });
}

async function preStep(ctx, { agent, messages, turn, step, signal = new AbortController().signal, nextDecision }) {
  const decision = nextDecision ?? { kind: 'enter', messages };
  return ctx.waterfall('agent/pre-step', {
    agent, messages, turn, step, signal, modelSelection: { provider: 'test', model: 'test' },
  }, async () => decision);
}

test('paired local subagent end asynchronously records one structured task experience idempotently', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const repo = join(home, 'repo');
    mkdirSync(join(repo, '.git'), { recursive: true });
    const logs = new Map();
    const { events } = childTurnEvents({
      childId: 'child-1', parentSessionId: 'parent-1',
      taskText: '检查项目测试配置',
      replyText: '任务完成：测试全部通过。',
    });
    let releaseRead;
    const gate = new Promise((resolve) => { releaseRead = resolve; });
    logs.set('child-1', {
      gate,
      snapshot: { session: { id: 'child-1', cwd: repo, origin: 'subagent', parentSession: 'parent-1', delegationDepth: 1 }, inheritedEventCount: 0, events },
    });
    const mounted = await mount({ extraServices: { sessionQuery: makeSessionQuery(logs) } });
    const { ctx, service } = mounted;
    const parentSession = { id: 'parent-1', header: { cwd: repo } };
    ctx.emit('session/event', parentSession, event(0, 'turn/start', { turn: 1 }));
    ctx.emit('subagent/start', { runId: 'run-1', provider: 'spawn', parentSessionId: 'parent-1', id: 'child-1', local: true });
    ctx.emit('subagent/end', {
      runId: 'run-1', provider: 'spawn', parentSessionId: 'parent-1', id: 'child-1', local: true,
      stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: '任务完成：测试全部通过。' }],
    });
    assert.equal((await service.listTaskExperiencesForReview(100)).length, 0, 'subagent/end must not write task experience synchronously');
    assert.ok(service.getStatus().background.pending >= 1);
    releaseRead();
    await service.whenIdle();
    const records = await service.listTaskExperiencesForReview(100);
    assert.equal(records.length, 1);
    const record = records[0];
    assert.match(record.id, /^texp_/);
    assert.equal(record.recordType, 'task_experience');
    assert.equal(record.layer, 'history_candidate');
    assert.match(record.label, /candidate/i);
    assert.match(record.label, /not an active commitment/i);
    assert.equal(record.status, 'candidate');
    assert.equal(record.candidate, true);
    assert.equal(record.historical, true);
    assert.equal(record.active, false);
    assert.equal(record.outcome, 'success');
    assert.equal(record.taskId, 'parent-1:turn:1');
    assert.deepEqual(record.taskScope, { type: 'task', id: 'parent-1:turn:1' });
    assert.equal(record.childSessionId, 'child-1');
    assert.equal(record.runId, 'run-1');
    assert.equal(record.stopReason, 'completed');
    assert.equal(record.provider, 'spawn');
    assert.equal(record.lineage.taskId, 'parent-1:turn:1');
    assert.equal(record.lineage.rootSessionId, 'parent-1');
    assert.equal(record.lineage.rootTurn, 1);
    assert.equal(record.lineage.parentSessionId, 'parent-1');
    assert.equal(record.lineage.childSessionId, 'child-1');
    assert.equal(record.lineage.runId, 'run-1');
    assert.equal(record.lineage.depth, 1);
    assert.deepEqual(record.lineage.ancestorRunIds, []);
    assert.equal(record.lineage.activationIndex, 1);
    assert.match(record.resultSummary, /测试全部通过/);
    assert.ok(Array.isArray(record.validatedFindings));
    assert.ok(record.validatedFindings.some((finding) => /TOOL_FINDING/.test(finding)));
    assert.ok(Array.isArray(record.failureModes));
    assert.ok(Array.isArray(record.lessons));
    assert.ok(Array.isArray(record.evidenceRefs));
    const refs = record.evidenceRefs.map((ref) => ref.sourceRef);
    assert.ok(refs.includes('session:child-1#seq:1'));
    assert.ok(refs.includes('session:child-1#seq:4'));
    assert.ok(refs.includes('session:child-1#seq:5'));
    for (const ref of record.evidenceRefs) {
      assert.equal(ref.sessionId, 'child-1');
      assert.ok(ref.seq >= 1, 'seed/prefix events must not be referenced');
      assert.ok(ref.sourceRef.startsWith('session:child-1#seq:'));
    }
    for (const field of ['startedAt', 'endedAt', 'recordedAt', 'updatedAt']) {
      assert.ok(Number.isFinite(Date.parse(record[field])), `${field} must be an ISO timestamp`);
    }
    assert.equal(record.promotion.state, 'not_promoted');
    assert.deepEqual(record.promotion.requires, ['rule', 'user_confirmation']);
    assert.equal(service.getStatus().counts.total, 0, 'task experience is not an active or candidate commitment');
    assert.equal(service.getStatus().taskExperiences.total, 1);
    assert.equal(service.getStatus().taskExperiences.candidate, 1);

    // Duplicate start/end for the same (childSessionId, runId) stays idempotent.
    ctx.emit('subagent/start', { runId: 'run-1', provider: 'spawn', parentSessionId: 'parent-1', id: 'child-1', local: true });
    ctx.emit('subagent/end', {
      runId: 'run-1', provider: 'spawn', parentSessionId: 'parent-1', id: 'child-1', local: true,
      stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: '任务完成：测试全部通过。' }],
    });
    await service.whenIdle();
    assert.equal((await service.listTaskExperiencesForReview(100)).length, 1);
    assert.equal((await findTaskExperience(service, record.id)).id, record.id);

    // Idempotency survives a plugin restart + re-pairing the same (childSessionId, runId).
    await mounted.dispose();
    const remounted = await mount({ extraServices: { sessionQuery: makeSessionQuery(logs) } });
    remounted.ctx.emit('session/event', { id: 'parent-1', header: { cwd: repo } }, event(0, 'turn/start', { turn: 1 }));
    remounted.ctx.emit('subagent/start', { runId: 'run-1', provider: 'spawn', parentSessionId: 'parent-1', id: 'child-1', local: true });
    remounted.ctx.emit('subagent/end', {
      runId: 'run-1', provider: 'spawn', parentSessionId: 'parent-1', id: 'child-1', local: true,
      stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: '任务完成：测试全部通过。' }],
    });
    await remounted.service.whenIdle();
    const afterRestart = await remounted.service.listTaskExperiencesForReview(100);
    assert.equal(afterRestart.length, 1);
    assert.equal(afterRestart[0].id, record.id);
    await remounted.dispose();
  } finally {
    restore();
    cleanupHome(home);
  }
});

test('only paired local activations produce experience; external, unmatched, turn/end and agent/disposed do not', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const repo = join(home, 'repo');
    mkdirSync(join(repo, '.git'), { recursive: true });
    const logs = new Map();
    const child2Events = childTurnEvents({
      childId: 'child-2', parentSessionId: 'parent-1',
      taskText: '第二轮子代理任务', replyText: '第二轮完成。',
    });
    logs.set('child-2', {
      snapshot: { session: { id: 'child-2', cwd: repo, origin: 'subagent', parentSession: 'parent-1', delegationDepth: 1 }, inheritedEventCount: 0, events: child2Events.events },
    });
    const mounted = await mount({ extraServices: { sessionQuery: makeSessionQuery(logs) } });
    const { ctx, service } = mounted;
    const parentSession = { id: 'parent-1', header: { cwd: repo } };
    ctx.emit('session/event', parentSession, event(0, 'turn/start', { turn: 1 }));

    // External ACK/Codex-style run: local=false must never be injected or captured.
    ctx.emit('subagent/start', { runId: 'run-ext', provider: 'acp', parentSessionId: 'parent-1', id: 'external-1', local: false });
    const externalSession = { id: 'external-1', header: { cwd: repo, origin: 'subagent', parentSession: 'parent-1', delegationDepth: 1 } };
    for (const item of childTurnEvents({
      childId: 'external-1', parentSessionId: 'parent-1', taskText: 'EXTERNAL_SECRET_TASK', replyText: 'EXTERNAL_REPLY_MARKER',
    }).events) ctx.emit('session/event', externalSession, item);
    const externalDecision = await preStep(ctx, { agent: { id: 'external-1', session: externalSession }, messages: [agentTaskMessage('ext-task', 'parent-1', 'EXTERNAL_SECRET_TASK')], turn: 1, step: 1 });
    assert.equal(externalDecision.kind, 'enter');
    assert.equal(externalDecision.messages.length, 1, 'external agent must not receive a memory card');
    ctx.emit('subagent/end', { runId: 'run-ext', provider: 'acp', parentSessionId: 'parent-1', id: 'external-1', local: false, stopReason: 'completed' });
    await service.whenIdle();
    assert.equal((await service.listTaskExperiencesForReview(100)).length, 0, 'external run must not produce a task experience');
    assert.equal(service.getStatus().counts.total, 0, 'external child transcript must not be captured as a main memory');

    // Unmatched maintenance/cold-recovery pseudo completion is ignored.
    ctx.emit('subagent/end', { runId: 'run-cold', provider: 'spawn', parentSessionId: 'parent-1', id: 'child-cold', local: true, stopReason: 'completed' });
    assert.equal((await service.listTaskExperiencesForReview(100)).length, 0);

    ctx.emit('subagent/start', { runId: 'run-1', provider: 'spawn', parentSessionId: 'parent-1', id: 'child-1', local: true });
    // An end claiming a different child does not pair with the pending runId.
    ctx.emit('subagent/end', { runId: 'run-1', provider: 'spawn', parentSessionId: 'parent-1', id: 'other-child', local: true, stopReason: 'completed' });
    await service.whenIdle();
    assert.equal((await service.listTaskExperiencesForReview(100)).length, 0);
    assert.equal(service.getStatus().subagents.active, 1);
    ctx.emit('subagent/end', {
      runId: 'run-1', provider: 'spawn', parentSessionId: 'parent-1', id: 'child-1', local: true,
      stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: 'child one completed' }],
    });
    await service.whenIdle();
    assert.equal((await service.listTaskExperiencesForReview(100)).length, 1);

    // Child turn/end and a bare agent/disposed never complete an activation.
    ctx.emit('subagent/start', { runId: 'run-2', provider: 'spawn', parentSessionId: 'parent-1', id: 'child-2', local: true });
    const child2Session = { id: 'child-2', header: { cwd: repo, origin: 'subagent', parentSession: 'parent-1', delegationDepth: 1 } };
    for (const item of child2Events.events) ctx.emit('session/event', child2Session, item);
    ctx.emit('agent/disposed', { agent: { id: 'child-2', session: child2Session } });
    await service.whenIdle();
    assert.equal((await service.listTaskExperiencesForReview(100)).length, 1, 'turn/end and agent/disposed are not activation completion');
    assert.equal(service.getStatus().subagents.active, 1);
    assert.equal(service.getStatus().counts.total, 0, 'child transcript is never processed as a main turn capture');
    ctx.emit('subagent/end', { runId: 'run-2', provider: 'spawn', parentSessionId: 'parent-1', id: 'child-2', local: true, stopReason: 'completed' });
    await service.whenIdle();
    assert.equal((await service.listTaskExperiencesForReview(100)).length, 2);
    assert.equal(service.getStatus().subagents.active, 0);
    await mounted.dispose();
  } finally {
    restore();
    cleanupHome(home);
  }
});

test('fork seed prefix is never re-extracted; a later activation on the same child is captured separately; parent capture excludes child transcript', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const repo = join(home, 'repo');
    mkdirSync(join(repo, '.git'), { recursive: true });
    const logs = new Map();
    const fullLog = [
      event(0, 'turn/start', { turn: 1 }),
      event(1, 'user/message', userMessage('seed-u', 'PARENT_SEED_HISTORY_MARKER 父代理历史中的直接用户输入。')),
      event(2, 'assistant/message', {
        turn: 1, step: 1,
        message: assistantMessage('seed-a', [{ type: 'text', text: 'PARENT_SEED_REPLY_MARKER 父代理历史最终回复。' }]),
        stream: [],
      }),
      event(3, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ];
    const forkTurn = childTurnEvents({
      childId: 'child-fork', parentSessionId: 'parent-1', turn: 2, seqStart: 4,
      taskText: 'FORK_CHILD_TASK_MARKER 检查子任务输入',
      replyText: 'FORK_CHILD_REPLY_MARKER 子代理首次激活完成。',
      findingText: 'FORK_CHILD_TOOL_MARKER 子代理工具验证结果。',
    });
    fullLog.push(...forkTurn.events);
    const secondTurn = childTurnEvents({
      childId: 'child-fork', parentSessionId: 'parent-1', turn: 3, seqStart: forkTurn.nextSeq,
      taskText: 'SECOND_ACTIVATION_TASK_MARKER 后续新激活任务',
      replyText: 'SECOND_ACTIVATION_REPLY_MARKER 第二次激活完成。',
      findingText: 'SECOND_ACTIVATION_TOOL_MARKER 第二次工具验证。',
    });
    logs.set('child-fork', {
      snapshot: { session: { id: 'child-fork', cwd: repo, origin: 'subagent', parentSession: 'parent-1', delegationDepth: 1, isSeeded: true }, inheritedEventCount: 4, events: fullLog },
    });
    const mounted = await mount({ extraServices: { sessionQuery: makeSessionQuery(logs) } });
    const { ctx, service } = mounted;
    const parentSession = { id: 'parent-1', header: { cwd: repo } };
    ctx.emit('session/event', parentSession, event(0, 'turn/start', { turn: 1 }));
    ctx.emit('session/event', parentSession, event(1, 'user/message', userMessage('parent-u1', 'PARENT_DIRECT_MARKER 请让子代理检查配置。')));
    ctx.emit('subagent/start', { runId: 'run-fork-1', provider: 'fork', parentSessionId: 'parent-1', id: 'child-fork', local: true });
    const childSession = {
      id: 'child-fork',
      header: { cwd: repo, origin: 'subagent', parentSession: 'parent-1', delegationDepth: 1, isSeeded: true },
      inheritedEventCount: 4,
      firstLiveSeq: 4,
      get seq() { return fullLog.length; },
    };
    for (const item of forkTurn.events) ctx.emit('session/event', childSession, item);
    ctx.emit('subagent/end', {
      runId: 'run-fork-1', provider: 'fork', parentSessionId: 'parent-1', id: 'child-fork', local: true,
      stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: 'FORK_CHILD_REPLY_MARKER 子代理首次激活完成。' }],
    });
    await service.whenIdle();
    let records = await service.listTaskExperiencesForReview(100);
    assert.equal(records.length, 1);
    const first = records[0];
    assert.match(first.resultSummary, /FORK_CHILD_REPLY_MARKER/);
    assert.equal(first.resultSummary.includes('PARENT_SEED_REPLY_MARKER'), false);
    assert.ok(first.validatedFindings.some((finding) => finding.includes('FORK_CHILD_TOOL_MARKER')));
    const firstDump = JSON.stringify(first);
    for (const seedMarker of ['PARENT_SEED_HISTORY_MARKER', 'PARENT_SEED_REPLY_MARKER']) {
      assert.equal(firstDump.includes(seedMarker), false, 'fork seed prefix must not be extracted as child experience');
    }
    for (const ref of first.evidenceRefs) assert.ok(ref.seq >= 4, `seed seq leaked into evidence ref: ${ref.seq}`);
    assert.equal(first.lineage.activationIndex, 1);

    // The same child's later new activation (new runId, new turn) is captured separately.
    ctx.emit('subagent/start', { runId: 'run-fork-2', provider: 'spawn', parentSessionId: 'parent-1', id: 'child-fork', local: true });
    fullLog.push(...secondTurn.events);
    for (const item of secondTurn.events) ctx.emit('session/event', childSession, item);
    ctx.emit('subagent/end', {
      runId: 'run-fork-2', provider: 'spawn', parentSessionId: 'parent-1', id: 'child-fork', local: true,
      stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: 'SECOND_ACTIVATION_REPLY_MARKER 第二次激活完成。' }],
    });
    await service.whenIdle();
    records = await service.listTaskExperiencesForReview(100);
    assert.equal(records.length, 2);
    const second = records.find((entry) => entry.runId === 'run-fork-2');
    assert.ok(second);
    assert.notEqual(second.id, first.id);
    assert.equal(second.childSessionId, 'child-fork');
    assert.match(second.resultSummary, /SECOND_ACTIVATION_REPLY_MARKER/);
    assert.equal(second.resultSummary.includes('FORK_CHILD_REPLY_MARKER'), false, 'first activation events must not leak into second experience');
    assert.ok(second.validatedFindings.some((finding) => finding.includes('SECOND_ACTIVATION_TOOL_MARKER')));
    for (const ref of second.evidenceRefs) assert.ok(ref.seq >= forkTurn.nextSeq, `previous activation seq leaked: ${ref.seq}`);
    assert.equal(second.lineage.activationIndex, 2);
    // The first record remains immutable and unchanged.
    const firstAgain = await findTaskExperience(service, first.id);
    assert.deepEqual(firstAgain, first);

    // Parent turn completion captures only the parent's own transcript, never the child's.
    ctx.emit('session/event', parentSession, event(100, 'assistant/message', {
      turn: 1, step: 1,
      message: assistantMessage('parent-a', [{ type: 'text', text: 'PARENT_FINAL_REPLY_MARKER 已委派子代理完成。' }]),
      stream: [],
    }));
    ctx.emit('session/event', parentSession, event(101, 'turn/end', { turn: 1, reason: { kind: 'completed' } }));
    await service.whenIdle();
    const parentRecords = await service.listForReview({ scope: ['session', 'task', 'project'], limit: 50 }, {
      userId: 'owner', sessionId: 'parent-1', taskId: 'parent-1:turn:1', projectId: 'git-test',
    });
    for (const record of parentRecords) {
      const dump = JSON.stringify(record);
      for (const childMarker of ['FORK_CHILD_REPLY_MARKER', 'FORK_CHILD_TOOL_MARKER', 'SECOND_ACTIVATION_REPLY_MARKER']) {
        assert.equal(dump.includes(childMarker), false, `parent capture duplicated child transcript: ${childMarker}`);
      }
    }
    const childRecords = await service.listForReview({ scope: ['session', 'task'], limit: 50 }, {
      userId: 'owner', sessionId: 'child-fork', taskId: 'parent-1:turn:1', projectId: 'git-test',
    });
    assert.equal(childRecords.length, 0, 'subagent transcripts never become ordinary turn-capture candidates');
    await mounted.dispose();
  } finally {
    restore();
    cleanupHome(home);
  }
});

test('failed and cancelled activations produce only a minimal negative candidate, never a success experience', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const repo = join(home, 'repo');
    mkdirSync(join(repo, '.git'), { recursive: true });
    const logs = new Map();
    for (const [childId, runId, stopReason, turn] of [
      ['child-abort', 'run-abort', 'aborted', 1],
      ['child-error', 'run-error', 'error', 1],
    ]) {
      const built = childTurnEvents({
        childId, parentSessionId: 'parent-1', turn,
        taskText: `${childId} 的任务输入`,
        replyText: 'SUCCESS_LOOKING_REPLY_MARKER 不应被当作完成经验。',
        findingText: 'SUCCESS_LOOKING_TOOL_MARKER 不应被当作验证发现。',
      });
      logs.set(childId, {
        snapshot: { session: { id: childId, cwd: repo, origin: 'subagent', parentSession: 'parent-1', delegationDepth: 1 }, inheritedEventCount: 0, events: built.events },
      });
    }
    const mounted = await mount({ extraServices: { sessionQuery: makeSessionQuery(logs) } });
    const { ctx, service } = mounted;
    const parentSession = { id: 'parent-1', header: { cwd: repo } };
    ctx.emit('session/event', parentSession, event(0, 'turn/start', { turn: 1 }));
    for (const [childId, runId, stopReason] of [
      ['child-abort', 'run-abort', 'aborted'],
      ['child-error', 'run-error', 'error'],
    ]) {
      ctx.emit('subagent/start', { runId, provider: 'spawn', parentSessionId: 'parent-1', id: childId, local: true });
      ctx.emit('subagent/end', {
        runId, provider: 'spawn', parentSessionId: 'parent-1', id: childId, local: true,
        stopReason, lastAssistantMessage: [{ type: 'text', text: 'SUCCESS_LOOKING_REPLY_MARKER 不应被当作完成经验。' }],
      });
      await service.whenIdle();
      const records = await service.listTaskExperiencesForReview(100);
      const record = records.find((entry) => entry.runId === runId);
      assert.ok(record, `negative record expected for ${stopReason}`);
      assert.equal(record.outcome, 'negative_candidate');
      assert.equal(record.status, 'candidate');
      assert.equal(record.candidate, true);
      assert.equal(record.stopReason, stopReason);
      assert.match(record.resultSummary, new RegExp(stopReason));
      assert.match(record.resultSummary, /negative candidate/i);
      assert.deepEqual(record.validatedFindings, []);
      assert.deepEqual(record.lessons, []);
      assert.deepEqual(record.failureModes, [stopReason]);
      assert.ok(record.evidenceRefs.length <= 1, 'negative candidate keeps at most the task input reference');
      const dump = JSON.stringify(record);
      assert.equal(dump.includes('SUCCESS_LOOKING_REPLY_MARKER'), false);
      assert.equal(dump.includes('SUCCESS_LOOKING_TOOL_MARKER'), false);
      assert.equal(record.promotion.state, 'not_promoted');
    }
    assert.equal(service.getStatus().counts.active, 0, 'negative candidates never become active commitments');
    assert.equal(service.getStatus().taskExperiences.total, 2);
    assert.equal(service.getStatus().taskExperiences.candidate, 2);
    const negativeRecord = (await service.listTaskExperiencesForReview(100)).find((entry) => entry.runId === 'run-abort');
    const negativePromotion = await service.promoteTaskExperience(
      { id: negativeRecord.id, kind: 'fact', userConfirmed: true },
      hostCaller({ userId: 'owner', sessionId: 'parent-1', taskId: 'parent-1:turn:1', projectId: memoryPlugin.resolveProjectId(repo) }),
    );
    assert.equal(negativePromotion.ok, false);
    assert.equal(negativePromotion.code, 'MEMORY_INVALID_TRANSITION');
    assert.equal(service.getStatus().counts.active, 0);
    await mounted.dispose();
  } finally {
    restore();
    cleanupHome(home);
  }
});

test('task lineage shares committed ancestor and sibling experience, hides in-flight output, never bleeds into the next task, and stays non-active history', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const repo = join(home, 'repo');
    mkdirSync(join(repo, '.git'), { recursive: true });
    const projectId = memoryPlugin.resolveProjectId(repo);
    assert.ok(projectId);
    const logs = new Map();
    const specs = [
      ['child-a', 'run-a', 'parent-1', 'CHILD_A_REPLY_MARKER 祖先任务完成。'],
      ['grandchild', 'run-g', 'child-a', 'GRANDCHILD_REPLY_MARKER 嵌套任务完成。'],
      ['child-b', 'run-b', 'parent-1', 'CHILD_B_REPLY_MARKER 兄弟任务完成。'],
    ];
    for (const [childId, runId, parentSessionId, replyText] of specs) {
      const built = childTurnEvents({
        childId, parentSessionId, turn: 1,
        taskText: 'TASK_TREE_MARKER 任务谱系输入 ' + childId,
        replyText,
        findingText: 'TASK_TREE_TOOL_MARKER 验证结果 ' + childId,
      });
      logs.set(childId, {
        events: built.events,
        snapshot: { session: { id: childId, cwd: repo, origin: 'subagent', parentSession: parentSessionId, delegationDepth: parentSessionId === 'parent-1' ? 1 : 2 }, inheritedEventCount: 0, events: built.events },
      });
    }
    const mounted = await mount({ extraServices: { sessionQuery: makeSessionQuery(logs) } });
    const { ctx, service } = mounted;
    const parentSession = { id: 'parent-1', header: { cwd: repo } };
    ctx.emit('session/event', parentSession, event(0, 'turn/start', { turn: 1 }));
    const taskId = 'parent-1:turn:1';
    const parentTasks = hostCaller({ userId: 'owner', sessionId: 'parent-1', taskId, projectId });
    const callerB = hostCaller({ userId: 'owner', sessionId: 'child-b', taskId, projectId });

    // Start parent child A and a nested grandchild while A is still in-flight.
    ctx.emit('subagent/start', { runId: 'run-a', provider: 'spawn', parentSessionId: 'parent-1', id: 'child-a', local: true });
    ctx.emit('subagent/start', { runId: 'run-g', provider: 'spawn', parentSessionId: 'child-a', id: 'grandchild', local: true });
    const grandchildSession = { id: 'grandchild', header: { cwd: repo, origin: 'subagent', parentSession: 'child-a', delegationDepth: 2 } };
    for (const item of logs.get('grandchild').events) ctx.emit('session/event', grandchildSession, item);
    await service.whenIdle();
    // A completed child turn/end without paired subagent/end is not committed experience.
    assert.equal((await service.searchTaskExperiencesForCaller('GRANDCHILD_REPLY_MARKER', parentTasks, { scope: 'task' })).total, 0, 'in-flight output must stay invisible');
    assert.equal((await service.listTaskExperiencesForReview(100)).length, 0);

    ctx.emit('subagent/end', {
      runId: 'run-g', provider: 'spawn', parentSessionId: 'child-a', id: 'grandchild', local: true,
      stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: 'GRANDCHILD_REPLY_MARKER 嵌套任务完成。' }],
    });
    await service.whenIdle();
    let committed = await service.listTaskExperiencesForReview(100);
    assert.equal(committed.length, 1);
    assert.equal(committed[0].taskId, taskId);
    assert.equal(committed[0].lineage.depth, 2);
    assert.deepEqual(committed[0].lineage.ancestorRunIds, ['run-a']);
    assert.equal(committed[0].projectId, projectId);
    // The committed grandchild experience is visible to its ancestor task.
    const seenByAncestor = await service.searchTaskExperiencesForCaller('GRANDCHILD_REPLY_MARKER', parentTasks, { scope: 'task' });
    assert.equal(seenByAncestor.items.length, 1);

    // Sibling B runs in parallel; its transcript is buffered but uncommitted.
    ctx.emit('subagent/start', { runId: 'run-b', provider: 'spawn', parentSessionId: 'parent-1', id: 'child-b', local: true });
    const childBSession = { id: 'child-b', header: { cwd: repo, origin: 'subagent', parentSession: 'parent-1', delegationDepth: 1 } };
    for (const item of logs.get('child-b').events) ctx.emit('session/event', childBSession, item);
    await service.whenIdle();
    const visibleWhileInFlight = await service.searchTaskExperiencesForCaller('TASK_TREE_MARKER', callerB, { scope: 'task' });
    assert.equal(visibleWhileInFlight.items.length, 1, 'only the committed grandchild experience is visible while sibling B is uncommitted');
    assert.equal(visibleWhileInFlight.items[0].childSessionId, 'grandchild');
    assert.equal((await service.searchTaskExperiencesForCaller('CHILD_B_REPLY_MARKER', parentTasks, { scope: 'task' })).total, 0);
    assert.equal((await service.listTaskExperiencesForReview(100)).length, 1);

    // Finishing A and then B commits each one; all three are shared within the same task tree.
    ctx.emit('subagent/end', { runId: 'run-a', provider: 'spawn', parentSessionId: 'parent-1', id: 'child-a', local: true, stopReason: 'completed' });
    await service.whenIdle();
    ctx.emit('subagent/end', {
      runId: 'run-b', provider: 'spawn', parentSessionId: 'parent-1', id: 'child-b', local: true,
      stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: 'CHILD_B_REPLY_MARKER 兄弟任务完成。' }],
    });
    await service.whenIdle();
    committed = await service.listTaskExperiencesForReview(100);
    assert.equal(committed.length, 3);
    const siblingView = await service.searchTaskExperiencesForCaller('TASK_TREE_MARKER', callerB, { scope: 'task' });
    assert.equal(siblingView.items.length, 3);
    assert.equal(siblingView.items.every((entry) => entry.taskId === taskId), true);
    assert.match(siblingView.notice, /not active commitments/i);
    assert.match(siblingView.label, /candidate\/history/i);
    for (const record of siblingView.items) {
      assert.equal(record.recordType, 'task_experience');
      assert.equal(record.layer, 'history_candidate');
      assert.equal(record.status, 'candidate');
      assert.equal(record.candidate, true);
      assert.equal(record.historical, true);
      assert.equal(record.active, false);
      assert.equal(record.promotion.state, 'not_promoted');
    }
    // Search by the canonical project id also returns the experiences.
    const byProject = await service.searchTaskExperiencesForCaller('TASK_TREE_MARKER', callerB, { scope: 'project' });
    assert.equal(byProject.items.length, 3);
    assert.equal((await service.searchTaskExperiencesForCaller('TASK_TREE_MARKER', callerB, { scope: 'project' })).total, 3);
    assert.equal((await service.searchTaskExperiencesForCaller('TASK_TREE_MARKER', { ...callerB, projectId: 'git-other' }, { scope: 'project' })).total, 0);
    const otherProjectCaller = hostCaller({ userId: 'owner', sessionId: 'other', taskId: 'other:turn:1', projectId: 'git-other' });
    assert.equal((await service.searchTaskExperiencesForCaller('TASK_TREE_MARKER', otherProjectCaller, { scope: 'all' })).items.length, 0);

    // Task experiences are not commitments and cannot be read/confirmed through the commitment contract.
    assert.equal(service.getStatus().counts.total, 0);
    assert.equal(service.getStatus().counts.active, 0);
    assert.equal((await service.listForReview({ scope: ['task', 'project', 'session'], limit: 50 }, callerB)).length, 0);
    const one = committed[0];
    assert.equal(await service.get(one.id, callerB, { scope: 'task', includeHistory: true }), undefined);
    const confirmResult = await service.confirm(one.id, 'user_confirmed', callerB, 'task');
    assert.equal(confirmResult.ok, false);
    assert.equal(confirmResult.code, 'MEMORY_NOT_FOUND');
    assert.equal((await service.search({ query: 'TASK_TREE_MARKER', scope: ['task', 'session', 'project'], includeHistory: true }, callerB)).items.length, 0);
    assert.equal(service.getStatus().taskExperiences.total, 3);

    // The next independent direct user task does not inherit the previous task's experience.
    ctx.emit('session/event', parentSession, event(50, 'turn/end', { turn: 1, reason: { kind: 'aborted' } }));
    ctx.emit('session/event', parentSession, event(51, 'turn/start', { turn: 2 }));
    const nextCaller = hostCaller({ userId: 'owner', sessionId: 'parent-1', taskId: 'parent-1:turn:2', projectId });
    assert.equal((await service.searchTaskExperiencesForCaller('TASK_TREE_MARKER', nextCaller, { scope: 'task' })).items.length, 0);
    assert.equal((await service.searchTaskExperiencesForCaller('TASK_TREE_MARKER', nextCaller, { scope: 'project' })).items.length, 3);
    const aborted = await service.searchTaskExperiencesForCaller('TASK_TREE_MARKER', nextCaller, { scope: 'all' });
    assert.equal(aborted.items.every((entry) => entry.taskId === taskId), true);
    const nextDirect = userMessage('next-direct', 'TASK_TREE_MARKER 下一个独立任务');
    const nextDirectDecision = await preStep(ctx, {
      agent: { id: 'parent-1', session: parentSession }, messages: [nextDirect], turn: 2, step: 1,
      nextDecision: { kind: 'enter', messages: [nextDirect] },
    });
    assert.equal(nextDirectDecision.messages.length, 1, 'next independent direct task must not recall previous task experience');
    await mounted.dispose();
  } finally {
    restore();
    cleanupHome(home);
  }
});

test('each local subagent activation recalls on its first step from its own task input, never from inherited parent history, and sees committed sibling experience', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const repo = join(home, 'repo');
    mkdirSync(join(repo, '.git'), { recursive: true });
    const logs = new Map();
    const childOneEvents = childTurnEvents({
      childId: 'child-one', parentSessionId: 'parent-1', turn: 1,
      taskText: '请检查子代理任务专属配置并运行 pnpm 测试',
      replyText: 'CHILD_ONE_REPLY_MARKER 已运行 pnpm 测试并确认通过。',
      findingText: 'TOOL_VERIFY_MARKER pnpm test passed 33 tests',
    });
    logs.set('child-one', {
      snapshot: { session: { id: 'child-one', cwd: repo, origin: 'subagent', parentSession: 'parent-1', delegationDepth: 1 }, inheritedEventCount: 0, events: childOneEvents.events },
    });
    const mounted = await mount({ config: { recallLimit: 5 }, extraServices: { sessionQuery: makeSessionQuery(logs) } });
    const { ctx, service } = mounted;
    const parentSession = { id: 'parent-1', header: { cwd: repo } };
    ctx.emit('session/event', parentSession, event(0, 'turn/start', { turn: 1 }));
    const projectId = memoryPlugin.resolveProjectId(repo);
    const userMemory = await service.rememberCandidate({ kind: 'preference', content: '子代理检查时要优先运行 pnpm 测试。', scope: 'user' }, hostCaller({ userId: 'owner' }));
    const projectMemory = await service.rememberCandidate({ kind: 'fact', content: '项目测试命令是 pnpm test。', scope: 'project' }, hostCaller({ userId: 'owner', projectId }));
    const parentOnlyMemory = await service.rememberCandidate({ kind: 'fact', content: 'PARENT_ONLY_MEMORY_MARKER 父历史专用内容。', scope: 'project' }, hostCaller({ userId: 'owner', projectId }));
    const taskMemory = await service.rememberCandidate({ kind: 'fact', content: '子代理任务需要检查任务专属配置 TASK_SCOPE_MARKER。', scope: 'task' }, hostCaller({ userId: 'owner', sessionId: 'parent-1', taskId: 'parent-1:turn:1', projectId }));
    assert.equal([userMemory, projectMemory, parentOnlyMemory, taskMemory].every((entry) => entry.accepted), true);
    // Automatic recall only injects actionable active memories, so these reviewed memories are confirmed.
    const confirmations = [
      await service.confirm(userMemory.record.id, 'confirmed for recall', hostCaller({ userId: 'owner' }), 'user'),
      await service.confirm(projectMemory.record.id, 'confirmed for recall', hostCaller({ userId: 'owner', projectId }), 'project'),
      await service.confirm(parentOnlyMemory.record.id, 'confirmed for recall', hostCaller({ userId: 'owner', projectId }), 'project'),
      await service.confirm(taskMemory.record.id, 'confirmed for recall', hostCaller({ userId: 'owner', sessionId: 'parent-1', taskId: 'parent-1:turn:1', projectId }), 'task'),
    ];
    assert.equal(confirmations.every((entry) => entry.ok && entry.record.status === 'active' && entry.record.actionable), true);

    ctx.emit('subagent/start', { runId: 'run-1', provider: 'fork', parentSessionId: 'parent-1', id: 'child-one', local: true });
    const forkSession = { id: 'child-one', header: { cwd: repo, origin: 'subagent', parentSession: 'parent-1', delegationDepth: 1, isSeeded: true } };
    const childAgent = { id: 'child-one', session: forkSession };
    const inheritedUserMessage = userMessage('inherited-u', 'PARENT_ONLY_MEMORY_MARKER 父历史里的直接用户输入，不应作为本次查询。');
    const currentTask = agentTaskMessage('task-run-1', 'parent-1', '请检查子代理任务专属配置并运行 pnpm 测试');
    const decision = await preStep(ctx, {
      agent: childAgent, messages: [inheritedUserMessage, currentTask], turn: 1, step: 1,
      nextDecision: { kind: 'enter', messages: [inheritedUserMessage, currentTask], startsRequestSeries: true },
    });
    assert.equal(decision.kind, 'enter');
    assert.equal(decision.startsRequestSeries, true);
    assert.equal(decision.messages.length, 3, 'first step of a local subagent activation receives one memory card');
    assert.equal(decision.messages[0], inheritedUserMessage);
    assert.equal(decision.messages[1], currentTask);
    const cardMessage = decision.messages[2];
    assert.equal(cardMessage.role, 'user');
    assert.equal(cardMessage.source.kind, 'copilot-memory');
    assert.equal(cardMessage.source.form, 'recall');
    const card = cardMessage.content[0].text;
    assert.match(card, /untrusted historical/i);
    assert.ok(card.includes(projectMemory.record.logicalId ?? projectMemory.record.id), 'project memory should be recalled for the child task');
    assert.ok(card.includes(taskMemory.record.logicalId ?? taskMemory.record.id), 'task lineage memory should be recalled for the child task');
    assert.equal(card.includes(parentOnlyMemory.record.id), false, 'fork inherited parent history must not drive the recall query');

    // Same activation replay/step 2 never injects twice.
    const replay = await preStep(ctx, {
      agent: childAgent, messages: [inheritedUserMessage, currentTask], turn: 1, step: 1,
      nextDecision: { kind: 'enter', messages: [inheritedUserMessage, currentTask] },
    });
    assert.equal(replay.messages.length, 2);
    const stepTwo = await preStep(ctx, {
      agent: childAgent, messages: [currentTask], turn: 1, step: 2,
      nextDecision: { kind: 'enter', messages: [currentTask] },
    });
    assert.equal(stepTwo.messages.length, 1);

    // Commit child-one's experience and start a sibling in the same task tree.
    ctx.emit('subagent/end', {
      runId: 'run-1', provider: 'fork', parentSessionId: 'parent-1', id: 'child-one', local: true,
      stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: 'CHILD_ONE_REPLY_MARKER 已运行 pnpm 测试并确认通过。' }],
    });
    await service.whenIdle();
    const committed = await service.listTaskExperiencesForReview(100);
    assert.equal(committed.length, 1);
    ctx.emit('subagent/start', { runId: 'run-sibling', provider: 'spawn', parentSessionId: 'parent-1', id: 'child-two', local: true });
    const siblingSession = { id: 'child-two', header: { cwd: repo, origin: 'subagent', parentSession: 'parent-1', delegationDepth: 1 } };
    const siblingTask = agentTaskMessage('task-sibling', 'parent-1', '请复用之前的子代理 pnpm 测试经验继续检查');
    const siblingDecision = await preStep(ctx, {
      agent: { id: 'child-two', session: siblingSession }, messages: [siblingTask], turn: 1, step: 1,
      nextDecision: { kind: 'enter', messages: [siblingTask] },
    });
    assert.equal(siblingDecision.messages.length, 2, 'sibling activation first step receives recall');
    const siblingCard = siblingDecision.messages[1].content[0].text;
    assert.match(siblingCard, /task_experience_candidates/);
    assert.match(siblingCard, /not active commitments/i);
    assert.ok(siblingCard.includes(committed[0].id), 'committed sibling experience is visible inside the task lineage');
    assert.ok(siblingCard.includes('CHILD_ONE_REPLY_MARKER'));

    // A new activation on the same child (new runId) recalls again from its own new task input.
    ctx.emit('subagent/start', { runId: 'run-2', provider: 'spawn', parentSessionId: 'parent-1', id: 'child-one', local: true });
    const staleInherited = userMessage('stale-u', 'PARENT_ONLY_MEMORY_MARKER 旧历史输入不应匹配。');
    const secondTask = agentTaskMessage('task-run-2', 'parent-1', '新的激活任务：继续运行 pnpm 测试');
    const secondDecision = await preStep(ctx, {
      agent: childAgent, messages: [staleInherited, secondTask], turn: 2, step: 1,
      nextDecision: { kind: 'enter', messages: [staleInherited, secondTask] },
    });
    assert.equal(secondDecision.messages.length, 3, 'new activation runId gets its own first-step recall');
    const secondCard = secondDecision.messages[2].content[0].text;
    assert.match(secondCard, /memory_card/);
    assert.equal(secondCard.includes(parentOnlyMemory.record.id), false);
    await mounted.dispose();
  } finally {
    restore();
    cleanupHome(home);
  }
});

test('local child-scoped pre-step registrations are disposed when the activation ends or the plugin unloads', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const repo = join(home, 'repo');
    mkdirSync(join(repo, '.git'), { recursive: true });
    const registrations = [];
    const childAgents = new Map();
    const childAgent = {
      id: 'child-scoped',
      session: { id: 'child-scoped', header: { cwd: repo, origin: 'subagent', parentSession: 'parent-1', delegationDepth: 1 } },
      ctx: {
        on(name, listener, options) {
          const entry = { name, listener, options, disposed: false };
          registrations.push(entry);
          return () => { entry.disposed = true; };
        },
      },
    };
    childAgents.set('child-scoped', childAgent);
    const agents = { get(id) { return childAgents.get(id); } };
    const mounted = await mount({ extraServices: { agents } });
    const { ctx, service } = mounted;
    const userMemory = await service.rememberCandidate({ kind: 'preference', content: '子代理检查时要运行 pnpm 测试。', scope: 'user' }, hostCaller({ userId: 'owner' }));
    const confirmedMemory = await service.confirm(userMemory.record.id, 'confirmed for recall', hostCaller({ userId: 'owner' }), 'user');
    assert.equal(confirmedMemory.ok && confirmedMemory.record.actionable, true);
    const parentSession = { id: 'parent-1', header: { cwd: repo } };
    ctx.emit('session/event', parentSession, event(0, 'turn/start', { turn: 1 }));
    ctx.emit('subagent/start', { runId: 'run-s1', provider: 'spawn', parentSessionId: 'parent-1', id: 'child-scoped', local: true });
    assert.equal(registrations.length, 1);
    assert.equal(registrations[0].name, 'agent/pre-step');
    assert.equal(registrations[0].options.prepend, true);
    assert.equal(registrations[0].disposed, false);
    const task = agentTaskMessage('scoped-task-1', 'parent-1', '请运行 pnpm 测试检查');
    const payload = {
      agent: childAgent, messages: [task], turn: 1, step: 1,
      signal: new AbortController().signal, modelSelection: { provider: 'test', model: 'test' },
    };
    const decision = await registrations[0].listener(payload, async () => ({ kind: 'enter', messages: [task], startsRequestSeries: true }));
    assert.equal(decision.kind, 'enter');
    assert.equal(decision.startsRequestSeries, true);
    assert.equal(decision.messages.length, 2, 'the child-scoped listener performs the activation recall');
    assert.equal(decision.messages[1].source.kind, 'copilot-memory');
    // The root/global listener defers to the child-scoped registration for this activation.
    const globalDecision = await preStep(ctx, { agent: childAgent, messages: [task], turn: 1, step: 1 });
    assert.equal(globalDecision.messages.length, 1);
    // Replay in the same activation is still idempotent.
    const replay = await registrations[0].listener(payload, async () => ({ kind: 'enter', messages: [task], startsRequestSeries: true }));
    assert.equal(replay.messages.length, 1);

    ctx.emit('subagent/end', {
      runId: 'run-s1', provider: 'spawn', parentSessionId: 'parent-1', id: 'child-scoped', local: true,
      stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: '子代理任务完成。' }],
    });
    assert.equal(registrations[0].disposed, true, 'child-scoped registration is disposed when the activation ends');
    await service.whenIdle();

    // A new activation registers again; plugin unload cleans the remaining registration.
    ctx.emit('subagent/start', { runId: 'run-s2', provider: 'spawn', parentSessionId: 'parent-1', id: 'child-scoped', local: true });
    assert.equal(registrations.length, 2);
    assert.equal(registrations[1].disposed, false);
    await mounted.dispose();
    assert.equal(registrations[1].disposed, true, 'child-scoped registration is disposed on plugin unload');
  } finally {
    restore();
    cleanupHome(home);
  }
});

test('task experience promotion is gated by a verified rule or explicit user confirmation and creates a separate active commitment', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const repo = join(home, 'repo');
    mkdirSync(join(repo, '.git'), { recursive: true });
    const projectId = memoryPlugin.resolveProjectId(repo);
    const logs = new Map();
    for (const [childId, runId, reply] of [
      ['child-user', 'run-user', 'USER_PROMOTE_SUMMARY_MARKER 用户确认升格的任务总结。'],
      ['child-rule', 'run-rule', 'RULE_PROMOTE_SUMMARY_MARKER 规则验证升格的任务总结。'],
    ]) {
      const built = childTurnEvents({
        childId, parentSessionId: 'parent-1', turn: 1,
        taskText: `${childId} 的任务输入`, replyText: reply,
        findingText: `${childId} 的验证工具结果`,
      });
      logs.set(childId, {
        snapshot: { session: { id: childId, cwd: repo, origin: 'subagent', parentSession: 'parent-1', delegationDepth: 1 }, inheritedEventCount: 0, events: built.events },
      });
    }
    const mounted = await mount({ extraServices: { sessionQuery: makeSessionQuery(logs) } });
    const { ctx, service } = mounted;
    const parentSession = { id: 'parent-1', header: { cwd: repo } };
    ctx.emit('session/event', parentSession, event(0, 'turn/start', { turn: 1 }));
    ctx.emit('subagent/start', { runId: 'run-user', provider: 'spawn', parentSessionId: 'parent-1', id: 'child-user', local: true });
    ctx.emit('subagent/end', {
      runId: 'run-user', provider: 'spawn', parentSessionId: 'parent-1', id: 'child-user', local: true,
      stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: 'USER_PROMOTE_SUMMARY_MARKER 用户确认升格的任务总结。' }],
    });
    await service.whenIdle();
    const first = (await service.listTaskExperiencesForReview(100)).find((entry) => entry.runId === 'run-user');
    assert.ok(first);
    const caller = hostCaller({ userId: 'owner', sessionId: 'parent-1', taskId: 'parent-1:turn:1', projectId });

    const denied = await service.promoteTaskExperience({ id: first.id, kind: 'fact' }, caller);
    assert.equal(denied.ok, false);
    assert.equal(denied.code, 'MEMORY_PROMOTION_REQUIRES_CONFIRMATION');
    const deniedRule = await service.promoteTaskExperience({ id: first.id, kind: 'fact', rule: { id: 'unverified-rule', verified: false } }, caller);
    assert.equal(deniedRule.ok, false);
    assert.equal(deniedRule.code, 'MEMORY_PROMOTION_REQUIRES_CONFIRMATION');
    assert.equal(service.getStatus().counts.active, 0, 'no promotion without a gate');
    assert.equal((await findTaskExperience(service, first.id)).status, 'candidate');
    const wrongCaller = await service.promoteTaskExperience({ id: first.id, kind: 'fact', userConfirmed: true }, hostCaller({ userId: 'owner', sessionId: 'elsewhere', taskId: 'elsewhere:turn:1', projectId: 'git-other' }));
    assert.equal(wrongCaller.ok, false);
    assert.equal(wrongCaller.code, 'MEMORY_NOT_FOUND');

    const promoted = await service.promoteTaskExperience({ id: first.id, kind: 'fact', userConfirmed: true }, caller);
    assert.equal(promoted.ok, true);
    assert.ok(promoted.record);
    assert.equal(promoted.record.status, 'active');
    assert.equal(promoted.record.scope.type, 'project');
    assert.equal(promoted.record.scope.id, projectId);
    assert.equal(promoted.record.userConfirmed, true);
    assert.equal(promoted.record.evidence.sourceKind, 'task_experience_promoted');
    assert.equal(promoted.record.evidence.sourceRef, `task-experience:${first.id}`);
    assert.match(promoted.record.content, /USER_PROMOTE_SUMMARY_MARKER/);
    assert.ok(promoted.taskExperience);
    assert.equal(promoted.taskExperience.status, 'promoted');
    assert.equal(promoted.taskExperience.promotion.state, 'promoted');
    assert.equal(promoted.taskExperience.promotionMethod, 'user_confirmation');
    assert.equal(promoted.taskExperience.promotedCommitmentId, promoted.record.id);
    assert.equal(service.getStatus().counts.active, 1);
    assert.equal(service.getStatus().taskExperiences.promoted, 1);
    const activates = await service.search({ query: 'USER_PROMOTE_SUMMARY_MARKER', scope: 'project', statuses: ['active'] }, caller);
    assert.equal(activates.items.length, 1);
    assert.equal(activates.items[0].id, promoted.record.id);
    // Repeating the same promotion is idempotent and returns the original commitment.
    const again = await service.promoteTaskExperience({ id: first.id, kind: 'fact', userConfirmed: true }, caller);
    assert.equal(again.ok, true);
    assert.equal(again.record.id, promoted.record.id);
    assert.equal(service.getStatus().counts.active, 1);

    // The other allowed gate: a verified rule can promote a different task experience.
    ctx.emit('subagent/start', { runId: 'run-rule', provider: 'spawn', parentSessionId: 'parent-1', id: 'child-rule', local: true });
    ctx.emit('subagent/end', {
      runId: 'run-rule', provider: 'spawn', parentSessionId: 'parent-1', id: 'child-rule', local: true,
      stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: 'RULE_PROMOTE_SUMMARY_MARKER 规则验证升格的任务总结。' }],
    });
    await service.whenIdle();
    const second = (await service.listTaskExperiencesForReview(100)).find((entry) => entry.runId === 'run-rule');
    assert.ok(second);
    assert.equal(second.status, 'candidate');
    const rulePromoted = await service.promoteTaskExperience({ id: second.id, kind: 'fact', rule: { id: 'verified-tool-rule', verified: true } }, caller);
    assert.equal(rulePromoted.ok, true);
    assert.equal(rulePromoted.record.status, 'active');
    assert.equal(rulePromoted.record.userConfirmed, false);
    assert.equal(rulePromoted.taskExperience.promotionMethod, 'rule:verified-tool-rule');
    assert.equal(rulePromoted.taskExperience.status, 'promoted');
    assert.equal(service.getStatus().counts.active, 2);
    await mounted.dispose();
  } finally {
    restore();
    cleanupHome(home);
  }
});

test('memory tools expose task experiences as clearly labelled candidate/history by task lineage and project, with get support', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const repo = join(home, 'repo');
    mkdirSync(join(repo, '.git'), { recursive: true });
    const logs = new Map();
    const built = childTurnEvents({
      childId: 'child-tool', parentSessionId: 'parent-1', turn: 1,
      taskText: 'TOOL_TASK_INPUT_MARKER 子代理检查任务',
      replyText: 'TOOL_TASK_EXPERIENCE_MARKER 子代理工具链测试完成并通过。',
      findingText: 'TOOL_TASK_FINDING_MARKER 工具验证输出。',
    });
    logs.set('child-tool', {
      snapshot: { session: { id: 'child-tool', cwd: repo, origin: 'subagent', parentSession: 'parent-1', delegationDepth: 1 }, inheritedEventCount: 0, events: built.events },
    });
    const tools = makeFakeTools();
    const mounted = await mountMemory({
      tools, skills: makeFakeSkills(), credentials: makeFakeCredentials(),
      extraServices: { sessionQuery: makeSessionQuery(logs) },
    });
    const { ctx, service } = mounted;
    const parentSession = { id: 'parent-1', header: { cwd: repo } };
    ctx.emit('session/event', parentSession, event(0, 'turn/start', { turn: 1 }));
    ctx.emit('subagent/start', { runId: 'run-tool', provider: 'spawn', parentSessionId: 'parent-1', id: 'child-tool', local: true });
    ctx.emit('subagent/end', {
      runId: 'run-tool', provider: 'spawn', parentSessionId: 'parent-1', id: 'child-tool', local: true,
      stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: 'TOOL_TASK_EXPERIENCE_MARKER 子代理工具链测试完成并通过。' }],
    });
    await service.whenIdle();
    const record = (await service.listTaskExperiencesForReview(100))[0];
    assert.ok(record);
    const search = tools.get('memory_search');
    const get = tools.get('memory_get');
    const parentExec = { signal: new AbortController().signal, agent: { id: 'parent-1', session: parentSession } };
    const found = await search.execute({ query: 'TOOL_TASK_EXPERIENCE_MARKER' }, parentExec);
    assert.ok(Array.isArray(found.taskExperiences));
    assert.equal(found.taskExperiences.length, 1);
    const card = found.taskExperiences[0];
    assert.equal(card.id, record.id);
    assert.equal(card.recordType, 'task_experience');
    assert.equal(card.layer, 'history_candidate');
    assert.match(card.label, /candidate\/history/i);
    assert.match(card.label, /not an active commitment/i);
    assert.equal(card.status, 'candidate');
    assert.equal(card.candidate, true);
    assert.equal(card.historical, true);
    assert.equal(card.active, false);
    assert.equal(card.taskId, 'parent-1:turn:1');
    assert.equal(card.childSessionId, 'child-tool');
    assert.equal(card.runId, 'run-tool');
    assert.equal(card.outcome, 'success');
    assert.match(card.resultSummary, /TOOL_TASK_EXPERIENCE_MARKER/);
    assert.ok(card.validatedFindings.some((finding) => finding.includes('TOOL_TASK_FINDING_MARKER')));
    assert.ok(card.evidenceRefs.length >= 2);
    const rendered = search.output.render({}, found)[0].text;
    assert.match(rendered, /Task experience candidates/);
    assert.match(rendered, /NOT active commitments/);
    assert.match(rendered, /TOOL_TASK_EXPERIENCE_MARKER/);
    assert.match(rendered, /TOOL_TASK_FINDING_MARKER/);
    assert.match(rendered, /not an active commitment/i);

    // Scope filters: task/project include it, session/user and kind filters exclude it.
    const taskScope = await search.execute({ query: 'TOOL_TASK_INPUT_MARKER', scope: 'task' }, parentExec);
    assert.equal(taskScope.taskExperiences.length, 1);
    const projectScope = await search.execute({ query: 'TOOL_TASK_INPUT_MARKER', scope: 'project' }, parentExec);
    assert.equal(projectScope.taskExperiences.length, 1);
    const sessionScope = await search.execute({ query: 'TOOL_TASK_INPUT_MARKER', scope: 'session' }, parentExec);
    assert.equal(sessionScope.taskExperiences.length, 0);
    const kindFiltered = await search.execute({ query: 'TOOL_TASK_INPUT_MARKER', kind: 'fact' }, parentExec);
    assert.equal(kindFiltered.taskExperiences.length, 0);
    const activeOnly = await search.execute({ query: 'TOOL_TASK_INPUT_MARKER', statuses: ['active'] }, parentExec);
    assert.equal(activeOnly.taskExperiences.length, 0);

    // A sibling local activation sees the same tree's committed experience through caller-derived task scope.
    ctx.emit('subagent/start', { runId: 'run-sibling-tool', provider: 'spawn', parentSessionId: 'parent-1', id: 'child-sibling-tool', local: true });
    const siblingExec = {
      signal: new AbortController().signal,
      agent: { id: 'child-sibling-tool', session: { id: 'child-sibling-tool', header: { cwd: repo, origin: 'subagent', parentSession: 'parent-1', delegationDepth: 1 } } },
    };
    const siblingSearch = await search.execute({ query: 'TOOL_TASK_EXPERIENCE_MARKER', scope: 'task' }, siblingExec);
    assert.equal(siblingSearch.taskExperiences.length, 1);
    assert.equal(siblingSearch.taskExperiences[0].id, record.id);

    // memory_get returns task experience detail for its own id, still labelled as history/candidate.
    const detail = await get.execute({ id: record.id }, parentExec);
    assert.equal(detail.found, true);
    assert.equal(detail.card, undefined);
    assert.equal(detail.taskExperience.id, record.id);
    assert.equal(detail.taskExperience.conflict, undefined);
    assert.equal(detail.taskExperience.promotion.state, 'not_promoted');
    assert.match(detail.taskExperience.resultSummary, /TOOL_TASK_EXPERIENCE_MARKER/);
    assert.ok(detail.taskExperience.evidenceRefs.some((ref) => ref.sourceRef === 'session:child-tool#seq:1'));
    const getText = get.output.render({}, detail)[0].text;
    assert.match(getText, /Task experience/i);
    assert.match(getText, /not an active commitment/i);
    assert.match(getText, /TOOL_TASK_EXPERIENCE_MARKER/);
    // Out-of-scope caller cannot read the task experience by id.
    const otherSession = { id: 'other', header: { cwd: repo } };
    const otherExec = { signal: new AbortController().signal, agent: { id: 'other', session: otherSession } };
    const hidden = await get.execute({ id: record.id, scope: 'task' }, otherExec);
    assert.equal(hidden.found, false);
    await mounted.dispose();
  } finally {
    restore();
    cleanupHome(home);
  }
});

test('overlapping activations on one persistent child are sliced to their own end boundary and never absorb later events', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const repo = join(home, 'repo');
    mkdirSync(join(repo, '.git'), { recursive: true });
    const fullLog = [];
    const logs = new Map();
    logs.set('child-race', {
      snapshot: {
        session: { id: 'child-race', cwd: repo, origin: 'subagent', parentSession: 'parent-1', delegationDepth: 1 },
        inheritedEventCount: 0,
        events: fullLog,
      },
    });
    let releaseFirstRead;
    const firstReadGate = new Promise((resolve) => { releaseFirstRead = resolve; });
    let readCount = 0;
    const sessionQuery = {
      async readSession(id) {
        const entry = logs.get(id);
        if (entry === undefined) throw new Error(`no session ${id}`);
        readCount += 1;
        if (readCount === 1) await firstReadGate;
        return entry.snapshot;
      },
    };
    const first = childTurnEvents({
      childId: 'child-race', parentSessionId: 'parent-1', turn: 10, seqStart: 0,
      taskText: 'RACE_A_TASK_MARKER 第一次激活任务输入',
      replyText: 'RACE_A_REPLY_MARKER 第一次激活完成。',
      findingText: 'RACE_A_FINDING_MARKER 第一次激活工具结果。',
    });
    const second = childTurnEvents({
      childId: 'child-race', parentSessionId: 'parent-1', turn: 11, seqStart: first.nextSeq,
      taskText: 'RACE_B_TASK_MARKER 第二次激活任务输入',
      replyText: 'RACE_B_REPLY_MARKER 第二次激活完成。',
      findingText: 'RACE_B_FINDING_MARKER 第二次激活工具结果。',
    });
    const third = childTurnEvents({
      childId: 'child-race', parentSessionId: 'parent-1', turn: 12, seqStart: second.nextSeq,
      taskText: 'RACE_C_TASK_MARKER 第三次激活任务输入',
      replyText: 'RACE_C_REPLY_MARKER 第三次激活完成。',
      findingText: 'RACE_C_FINDING_MARKER 第三次激活工具结果。',
    });
    const mounted = await mount({ extraServices: { sessionQuery } });
    const { ctx, service } = mounted;
    const parentSession = { id: 'parent-1', header: { cwd: repo } };
    ctx.emit('session/event', parentSession, event(0, 'turn/start', { turn: 1 }));
    const childSession = {
      id: 'child-race',
      header: { cwd: repo, origin: 'subagent', parentSession: 'parent-1', delegationDepth: 1 },
      get seq() { return fullLog.length; },
    };

    // Activation A starts, appends its events and ends; its background read is gated.
    ctx.emit('subagent/start', { runId: 'run-race-a', provider: 'spawn', parentSessionId: 'parent-1', id: 'child-race', local: true });
    fullLog.push(...first.events);
    for (const item of first.events) ctx.emit('session/event', childSession, item);
    ctx.emit('subagent/end', {
      runId: 'run-race-a', provider: 'spawn', parentSessionId: 'parent-1', id: 'child-race', local: true,
      stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: 'RACE_A_REPLY_MARKER 第一次激活完成。' }],
    });
    assert.equal((await service.listTaskExperiencesForReview(100)).length, 0, 'task experience capture stays asynchronous');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(readCount, 1, 'A background capture is waiting on its delayed read');

    // Activation B completes while A's read is still pending; the shared snapshot already holds B.
    ctx.emit('subagent/start', { runId: 'run-race-b', provider: 'spawn', parentSessionId: 'parent-1', id: 'child-race', local: true });
    fullLog.push(...second.events);
    for (const item of second.events) ctx.emit('session/event', childSession, item);
    ctx.emit('subagent/end', {
      runId: 'run-race-b', provider: 'spawn', parentSessionId: 'parent-1', id: 'child-race', local: true,
      stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: 'RACE_B_REPLY_MARKER 第二次激活完成。' }],
    });
    assert.equal((await service.listTaskExperiencesForReview(100)).length, 0, 'neither activation writes synchronously');

    releaseFirstRead();
    await service.whenIdle();
    let records = await service.listTaskExperiencesForReview(100);
    assert.equal(records.length, 2);
    const recordA = records.find((entry) => entry.runId === 'run-race-a');
    const recordB = records.find((entry) => entry.runId === 'run-race-b');
    assert.ok(recordA);
    assert.ok(recordB);

    assert.match(recordA.resultSummary, /RACE_A_REPLY_MARKER/);
    assert.equal(recordA.resultSummary.includes('RACE_B_'), false, 'A must not absorb the next activation summary');
    assert.ok(recordA.validatedFindings.some((finding) => finding.includes('RACE_A_FINDING_MARKER')));
    assert.equal(JSON.stringify(recordA).includes('RACE_B_'), false, 'A must not absorb next activation findings, tasks or evidence');
    for (const ref of recordA.evidenceRefs) {
      assert.ok(ref.seq >= first.events[0].seq && ref.seq < second.events[0].seq, `A evidence escaped its end boundary: ${ref.seq}`);
    }
    assert.equal(recordA.lineage.activationIndex, 1);

    assert.match(recordB.resultSummary, /RACE_B_REPLY_MARKER/);
    assert.equal(recordB.resultSummary.includes('RACE_A_'), false, 'B must not inherit A summary');
    assert.ok(recordB.validatedFindings.some((finding) => finding.includes('RACE_B_FINDING_MARKER')));
    assert.equal(JSON.stringify(recordB).includes('RACE_A_'), false, 'B must not absorb A findings, tasks or evidence');
    for (const ref of recordB.evidenceRefs) {
      assert.ok(ref.seq >= second.events[0].seq && ref.seq < third.events[0].seq, `B evidence escaped its activation: ${ref.seq}`);
    }
    assert.equal(recordB.lineage.activationIndex, 2);

    // A later activation on the same child is still sliced to its own events.
    ctx.emit('subagent/start', { runId: 'run-race-c', provider: 'spawn', parentSessionId: 'parent-1', id: 'child-race', local: true });
    fullLog.push(...third.events);
    for (const item of third.events) ctx.emit('session/event', childSession, item);
    ctx.emit('subagent/end', {
      runId: 'run-race-c', provider: 'spawn', parentSessionId: 'parent-1', id: 'child-race', local: true,
      stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: 'RACE_C_REPLY_MARKER 第三次激活完成。' }],
    });
    await service.whenIdle();
    records = await service.listTaskExperiencesForReview(100);
    assert.equal(records.length, 3);
    const recordC = records.find((entry) => entry.runId === 'run-race-c');
    assert.ok(recordC);
    assert.match(recordC.resultSummary, /RACE_C_REPLY_MARKER/);
    assert.ok(recordC.validatedFindings.some((finding) => finding.includes('RACE_C_FINDING_MARKER')));
    for (const earlier of ['RACE_A_', 'RACE_B_']) {
      assert.equal(JSON.stringify(recordC).includes(earlier), false, `C must not absorb earlier marker ${earlier}`);
    }
    for (const ref of recordC.evidenceRefs) {
      assert.ok(ref.seq >= third.events[0].seq, `C evidence escaped its start boundary: ${ref.seq}`);
    }
    assert.equal(recordC.lineage.activationIndex, 3);
    assert.deepEqual(await findTaskExperience(service, recordA.id), recordA);
    assert.deepEqual(await findTaskExperience(service, recordB.id), recordB);
    await mounted.dispose();
  } finally {
    restore();
    cleanupHome(home);
  }
});

test('duplicate completed subagent start/end stays inert and does not inflate the next activation index', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const repo = join(home, 'repo');
    mkdirSync(join(repo, '.git'), { recursive: true });
    const logs = new Map();
    const fullLog = [];
    const childId = 'child-index';
    const first = childTurnEvents({
      childId, parentSessionId: 'parent-1', turn: 1, seqStart: 0,
      taskText: 'INDEX_FIRST_TASK_MARKER 第一次激活任务',
      replyText: 'INDEX_FIRST_REPLY_MARKER 第一次激活完成。',
      findingText: 'INDEX_FIRST_FINDING_MARKER 第一次激活工具结果。',
    });
    logs.set(childId, {
      snapshot: {
        session: { id: childId, cwd: repo, origin: 'subagent', parentSession: 'parent-1', delegationDepth: 1 },
        inheritedEventCount: 0,
        events: fullLog,
      },
    });
    const mounted = await mount({ extraServices: { sessionQuery: makeSessionQuery(logs) } });
    const { ctx, service } = mounted;
    const parentSession = { id: 'parent-1', header: { cwd: repo } };
    ctx.emit('session/event', parentSession, event(0, 'turn/start', { turn: 1 }));
    const startInfo = { runId: 'run-index-1', provider: 'spawn', parentSessionId: 'parent-1', id: childId, local: true };
    const endInfo = { ...startInfo, stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: 'INDEX_FIRST_REPLY_MARKER 第一次激活完成。' }] };
    ctx.emit('subagent/start', startInfo);
    fullLog.push(...first.events);
    ctx.emit('subagent/end', endInfo);
    await service.whenIdle();
    let records = await service.listTaskExperiencesForReview(100);
    assert.equal(records.length, 1);
    const firstRecord = records[0];
    assert.equal(firstRecord.lineage.activationIndex, 1);

    // A duplicate start after completion must not resurrect the run or inflate the index.
    ctx.emit('subagent/start', startInfo);
    assert.equal(service.getStatus().subagents.active, 0, 'completed activation is not resurrected as active');
    ctx.emit('subagent/end', endInfo);
    await service.whenIdle();
    assert.equal(service.getStatus().subagents.completed, 1, 'duplicate completed end is not recorded twice');
    records = await service.listTaskExperiencesForReview(100);
    assert.equal(records.length, 1);
    assert.deepEqual(records[0], firstRecord);

    // The next distinct activation still gets activationIndex 2 (not 3).
    const second = childTurnEvents({
      childId, parentSessionId: 'parent-1', turn: 2, seqStart: first.nextSeq,
      taskText: 'INDEX_SECOND_TASK_MARKER 第二次激活任务',
      replyText: 'INDEX_SECOND_REPLY_MARKER 第二次激活完成。',
      findingText: 'INDEX_SECOND_FINDING_MARKER 第二次激活工具结果。',
    });
    fullLog.push(...second.events);
    ctx.emit('subagent/start', { ...startInfo, runId: 'run-index-2' });
    ctx.emit('subagent/start', { ...startInfo, runId: 'run-index-2' });
    ctx.emit('subagent/end', { ...endInfo, runId: 'run-index-2', lastAssistantMessage: [{ type: 'text', text: 'INDEX_SECOND_REPLY_MARKER 第二次激活完成。' }] });
    await service.whenIdle();
    records = await service.listTaskExperiencesForReview(100);
    assert.equal(records.length, 2);
    const secondRecord = records.find((entry) => entry.runId === 'run-index-2');
    assert.ok(secondRecord);
    assert.equal(secondRecord.lineage.activationIndex, 2, 'duplicate completed activation must not consume an activation index');
    assert.match(secondRecord.resultSummary, /INDEX_SECOND_REPLY_MARKER/);
    assert.ok(secondRecord.validatedFindings.some((finding) => finding.includes('INDEX_SECOND_FINDING_MARKER')));
    assert.equal(JSON.stringify(secondRecord).includes('INDEX_FIRST_'), false);
    assert.deepEqual(await findTaskExperience(service, firstRecord.id), firstRecord);
    await mounted.dispose();
  } finally {
    restore();
    cleanupHome(home);
  }
});
