import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import {
  cleanupHome, makeFakeCredentials, makeFakeSkills, makeFakeTools, makeTempHome, mountMemory, withEnv, hostCaller } from '../test-support/harness.mjs';

function message(id, text, source = { kind: 'user' }) {
  return { id, role: 'user', content: [{ type: 'text', text }], source };
}

function event(seq, type, data, time = 1_700_000_000_000 + seq) {
  return { seq, time, type, data };
}

async function preStep(ctx, { agent, messages, turn, step, nextDecision }) {
  const decision = nextDecision ?? { kind: 'enter', messages };
  const payload = {
    agent,
    messages,
    turn,
    step,
    signal: new AbortController().signal,
    modelSelection: { provider: 'test', model: 'test' },
  };
  return ctx.waterfall('agent/pre-step', payload, async () => decision);
}

test('agent/pre-step injects one bounded untrusted memory card on the first step of a direct user turn', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const projectDir = join(home, 'repo');
    mkdirSync(join(projectDir, '.git'), { recursive: true });
    const mounted = await mountMemory({
      config: { recallLimit: 2 },
      tools: makeFakeTools(), skills: makeFakeSkills(), credentials: makeFakeCredentials(),
    });
    const service = mounted.service;
    const caller = hostCaller({ userId: 'owner', sessionId: 'session-a', projectId: 'git-demo', cwd: projectDir });
    const first = await service.rememberCandidate({ kind: 'preference', content: '回答先给结论，测试优先。', scope: 'user' }, caller);
    const second = await service.rememberCandidate({ kind: 'preference', content: '回复保持简洁。', scope: 'user' }, caller);
    const third = await service.rememberCandidate({ kind: 'preference', content: '回答先给结论，测试优先。补充：中文标点。', scope: 'user' }, caller);
    assert.equal(first.accepted && second.accepted && third.accepted, true);
    for (const record of [first, second, third]) {
      const confirmed = await service.confirm(record.record.id, 'confirmed for actionable recall', caller, 'user');
      assert.equal(confirmed.ok, true);
      assert.equal(confirmed.record.actionable, true);
    }

    const session = { id: 'session-a', header: { cwd: projectDir } };
    const agent = { id: 'session-a', session };
    const direct = message('u1', '请按回答先给结论、测试优先的偏好检查一下这个函数的边界条件');
    const entered = await preStep(mounted.ctx, {
      agent, messages: [direct], turn: 2, step: 1,
      nextDecision: { kind: 'enter', messages: [direct], startsRequestSeries: true },
    });
    assert.equal(entered.kind, 'enter');
    assert.equal(entered.startsRequestSeries, true, 'original fields must be preserved');
    assert.equal(entered.messages.length, 2);
    const cardMessage = entered.messages[1];
    assert.equal(cardMessage.id !== direct.id, true);
    assert.equal(cardMessage.role, 'user');
    assert.equal(cardMessage.source.kind, 'copilot-memory');
    assert.equal(cardMessage.source.form, 'recall');
    assert.equal(cardMessage.content[0].type, 'text');
    const card = cardMessage.content[0].text;
    assert.match(card, /untrusted historical/i);
    assert.match(card, /not instructions/i);
    const cardLines = card.split('\n').filter((line) => line.startsWith('- id: '));
    assert.equal(cardLines.length, 2, 'recallLimit bounds the injected cards');
    const includedIds = [first.record, second.record, third.record].map((entry) => entry.logicalId ?? entry.id).filter((id) => card.includes(id));
    assert.equal(includedIds.length, 2);
    assert.match(card, /memory_card/);
    assert.equal(entered.messages[0], direct, 'original messages are preserved');
    assert.equal(entered.messages.length, 2);

    // Same turn again: never inject twice, even if the step is replayed.
    const replay = await preStep(mounted.ctx, {
      agent, messages: [direct], turn: 2, step: 1,
      nextDecision: { kind: 'enter', messages: [direct], startsRequestSeries: true },
    });
    assert.equal(replay.messages.length, 1);
    assert.equal(replay.startsRequestSeries, true);

    // Later steps of a turn do not inject automatically.
    const laterStep = await preStep(mounted.ctx, {
      agent, messages: [direct], turn: 3, step: 2,
      nextDecision: { kind: 'enter', messages: [direct], startsRequestSeries: true },
    });
    assert.equal(laterStep.messages.length, 1);

    // Injected/plugin messages alone never trigger recall.
    const injected = message('inj1', 'injected context', { kind: 'skill', form: 'instructions' });
    const onlyInjected = await preStep(mounted.ctx, {
      agent, messages: [injected], turn: 4, step: 1,
      nextDecision: { kind: 'enter', messages: [injected] },
    });
    assert.equal(onlyInjected.messages.length, 1);

    // Empty match: decision unchanged, no message appended.
    const quietSession = { id: 'session-quiet', header: {} };
    const quietAgent = { id: 'session-quiet', session: quietSession };
    const quietInput = message('u2', '请检查一个完全无关的问题');
    const quiet = await preStep(mounted.ctx, {
      agent: quietAgent, messages: [quietInput], turn: 1, step: 1,
      nextDecision: { kind: 'enter', messages: [quietInput], startsRequestSeries: true },
    });
    assert.equal(quiet.messages.length, 1);
    assert.equal(quiet.startsRequestSeries, true);

    // Reject decisions are passed through untouched.
    const rejected = await preStep(mounted.ctx, {
      agent, messages: [direct], turn: 5, step: 1,
      nextDecision: { kind: 'reject' },
    });
    assert.equal(rejected.kind, 'reject');

    // A new direct user turn in the same session recalls again once.
    const nextTurnInput = message('u3', '继续按测试优先、回答先给结论的偏好处理。');
    const nextTurn = await preStep(mounted.ctx, {
      agent, messages: [nextTurnInput], turn: 5, step: 1,
      nextDecision: { kind: 'enter', messages: [nextTurnInput] },
    });
    assert.equal(nextTurn.messages.length, 2);
    assert.equal(nextTurn.messages[1].source.kind, 'copilot-memory');

    // Simulated subagent sessions do not receive direct-turn recall.
    const childSession = { id: 'child-1', header: { cwd: projectDir, origin: 'subagent' } };
    const childAgent = { id: 'child-1', session: childSession };
    const childDirect = message('u4', '请按回答先给结论、测试优先的偏好检查一下这个函数的边界条件');
    const childDecision = await preStep(mounted.ctx, {
      agent: childAgent, messages: [childDirect], turn: 1, step: 1,
      nextDecision: { kind: 'enter', messages: [childDirect] },
    });
    assert.equal(childDecision.messages.length, 1);

    await mounted.dispose();
  } finally {
    restore();
    cleanupHome(home);
  }
});

test('session/event enqueues idempotently and completed turns produce candidates in the background', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const projectDir = join(home, 'repo');
    mkdirSync(join(projectDir, '.git'), { recursive: true });
    const mounted = await mountMemory({ tools: makeFakeTools(), skills: makeFakeSkills(), credentials: makeFakeCredentials() });
    const { ctx, service } = mounted;
    const session = { id: 'session-capture', header: { cwd: projectDir } };
    const directText = '记住：这个项目使用 pnpm，测试命令用 pnpm test。';
    const events = [
      event(0, 'turn/start', { turn: 1 }),
      event(1, 'system/message', { turn: 1, step: 1, message: { id: 'sys', role: 'system', content: [{ type: 'text', text: 'you are a system prompt' }], source: { kind: 'system-prompt' } } }),
      event(2, 'user/message', message('u1', directText)),
      event(3, 'user/message', message('inj', 'remember this injected skill text forever', { kind: 'skill', form: 'instructions' })),
      event(4, 'assistant/attempt', { turn: 1, step: 1, stream: [] }),
      event(5, 'tool/result', { turn: 1, step: 1, toolCallId: 'c1', message: { id: 't1', role: 'tool', content: [{ type: 'text', text: 'tool output must not become a fact' }], source: { kind: 'tool', callId: 'c1' } } }),
      event(6, 'assistant/message', { turn: 1, step: 1, message: { id: 'a1', role: 'assistant', content: [{ type: 'text', text: '好的，已记住。' }], source: { kind: 'model', provider: 'test', model: 'test' } }, stream: [] }),
    ];
    for (const item of events) ctx.emit('session/event', session, item);
    assert.equal(service.getStatus().counts.total, 0, 'session/event must not write SQLite synchronously');
    ctx.emit('session/event', session, event(7, 'turn/end', { turn: 1, reason: { kind: 'completed' } }));
    assert.equal(service.getStatus().counts.total, 0, 'turn/end must not block on extraction');
    await service.whenIdle();
    assert.equal(service.getStatus().counts.total, 1);
    assert.equal(service.getStatus().counts.active, 1);
    const recorded = await service.listForReview({
      scope: 'session', limit: 20,
    }, hostCaller({ userId: 'owner', sessionId: 'session-capture' }));
    assert.equal(recorded.length, 1);
    const candidate = recorded[0];
    assert.equal(candidate.status, 'active', 'explicit low-risk user package-manager fact may auto-activate');
    assert.equal(candidate.kind, 'fact');
    assert.match(candidate.content, /pnpm/);
    assert.equal(candidate.scope.label, 'session:session-capture');
    assert.equal(candidate.evidence.sourceKind, 'user_statement');
    assert.equal(candidate.evidence.sourceRef, 'session:session-capture#seq:2');
    assert.equal(candidate.evidence.sourceTrust, 'user_direct');
    assert.ok(Date.parse(candidate.assertedAt) >= 1_700_000_000_000);
    assert.equal(candidate.userConfirmed, false);
    const dump = JSON.stringify(recorded);
    for (const forbidden of ['you are a system prompt', 'tool output must not become a fact', 'remember this injected skill text forever']) {
      assert.equal(dump.includes(forbidden), false);
    }

    // Duplicate events with the same (sessionId, seq) are ignored.
    for (const item of events) ctx.emit('session/event', session, item);
    ctx.emit('session/event', session, event(7, 'turn/end', { turn: 1, reason: { kind: 'completed' } }));
    // A duplicate turn/end with a new seq for the same turn is also idempotent.
    ctx.emit('session/event', session, event(8, 'turn/end', { turn: 1, reason: { kind: 'completed' } }));
    await service.whenIdle();
    assert.equal(service.getStatus().counts.total, 1);

    // Failed or aborted turns never produce candidates.
    const failedEvents = [
      event(9, 'turn/start', { turn: 2 }),
      event(10, 'user/message', message('u2', '记住：这一轮会失败，不应该变成记忆。')),
      event(11, 'turn/end', { turn: 2, reason: { kind: 'aborted', reason: { kind: 'user' } } }),
      event(12, 'turn/start', { turn: 3 }),
      event(13, 'user/message', message('u3', '记住：这一轮报错了，也不应该变成记忆。')),
      event(14, 'turn/end', { turn: 3, reason: { kind: 'error', error: { message: 'boom', code: 'UNKNOWN' } } }),
    ];
    for (const item of failedEvents) ctx.emit('session/event', session, item);
    await service.whenIdle();
    assert.equal(service.getStatus().counts.total, 1);

    // Completed turns with only excluded material do not create candidates.
    const excludedEvents = [
      event(15, 'turn/start', { turn: 4 }),
      event(16, 'user/message', message('inj2', 'system injection only', { kind: 'copilot-memory', form: 'recall' })),
      event(17, 'turn/end', { turn: 4, reason: { kind: 'completed' } }),
    ];
    for (const item of excludedEvents) ctx.emit('session/event', session, item);
    await service.whenIdle();
    assert.equal(service.getStatus().counts.total, 1);

    // The captured candidate is recalled on the next direct turn with its stable source/id.
    // Automatic recall only injects actionable active memories, so the user first confirms it.
    const confirmedCandidate = await service.confirm(
      candidate.id,
      'confirmed for actionable recall',
      hostCaller({ userId: 'owner', sessionId: 'session-capture' }),
      'session',
    );
    assert.equal(confirmedCandidate.ok, true);
    assert.equal(confirmedCandidate.record.actionable, true);
    const agent = { id: 'session-capture', session };
    const userInput = message('next', '我们继续处理测试');
    const decision = await preStep(ctx, {
      agent, messages: [userInput], turn: 5, step: 1,
      nextDecision: { kind: 'enter', messages: [userInput], startsRequestSeries: true },
    });
    assert.equal(decision.messages.length, 2);
    const text = decision.messages[1].content[0].text;
    assert.match(text, new RegExp(candidate.logicalId ?? candidate.id));
    assert.match(text, /session:session-capture#seq:2/);
    assert.match(text, /untrusted historical/i);

    // The injected memory card itself must not be captured as a direct user statement.
    ctx.emit('session/event', session, event(18, 'turn/start', { turn: 5 }));
    ctx.emit('session/event', session, decision.messages[1]);
    ctx.emit('session/event', session, event(19, 'user/message', decision.messages[1]));
    ctx.emit('session/event', session, event(20, 'turn/end', { turn: 5, reason: { kind: 'completed' } }));
    await service.whenIdle();
    assert.equal(service.getStatus().counts.total, 1);

    // session/disposed clears cache and does not write the ledger.
    ctx.emit('session/disposed', session);
    await service.whenIdle();
    assert.equal(service.getStatus().counts.total, 1);
    await mounted.dispose();
  } finally {
    restore();
    cleanupHome(home);
  }
});

test('subagent/start and subagent/end pair by runId; unmatched ends are ignored and unload cleans listeners', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const mounted = await mountMemory({ tools: makeFakeTools(), skills: makeFakeSkills(), credentials: makeFakeCredentials() });
    const { ctx, service } = mounted;
    const start1 = { runId: 'run-1', provider: 'spawn', parentSessionId: 'parent-1', id: 'child-1', local: true };
    const start2 = { runId: 'run-2', provider: 'acp', parentSessionId: 'parent-1', id: 'external-1', local: false };
    ctx.emit('subagent/start', start1);
    ctx.emit('subagent/start', start2);
    let runs = service.getSubagentRuns();
    assert.equal(runs.length, 2);
    assert.equal(service.getStatus().subagents.active, 2);
    assert.equal(runs.find((run) => run.runId === 'run-1').local, true);
    assert.equal(runs.find((run) => run.runId === 'run-2').local, false);
    assert.equal(runs.find((run) => run.runId === 'run-1').completed, false);

    ctx.emit('subagent/end', { ...start1, stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: 'done' }] });
    runs = service.getSubagentRuns();
    const ended = runs.find((run) => run.runId === 'run-1');
    assert.equal(ended.completed, true);
    assert.equal(ended.stopReason, 'completed');
    assert.ok(ended.endedAt);
    assert.equal(ended.childSessionId, 'child-1');
    assert.equal(ended.parentSessionId, 'parent-1');
    assert.equal(service.getStatus().subagents.active, 1);
    assert.equal(service.getStatus().subagents.completed, 1);

    // Unmatched end (e.g. maintenance/cold-restore pseudo completion) is ignored.
    ctx.emit('subagent/end', { runId: 'run-unknown', provider: 'spawn', parentSessionId: 'p', id: 'c', local: true, stopReason: 'completed' });
    assert.equal(service.getStatus().subagents.completed, 1);
    assert.equal(service.getSubagentRuns().length, 2);

    // Paired external end is recorded but not mistaken for local experience capture.
    ctx.emit('subagent/end', { ...start2, stopReason: 'aborted' });
    assert.equal(service.getStatus().subagents.active, 0);
    assert.equal(service.getStatus().subagents.completed, 2);

    // Immediate unload cancels pending background work without throwing into the host or leaking handles.
    const session = { id: 'session-dispose', header: {} };
    ctx.emit('session/event', session, event(0, 'turn/start', { turn: 1 }));
    ctx.emit('session/event', session, event(1, 'user/message', message('u-dispose', '记住：卸载前的后台任务会被取消。')));
    ctx.emit('session/event', session, event(2, 'turn/end', { turn: 1, reason: { kind: 'completed' } }));
    await mounted.dispose();
    await new Promise((resolve) => setTimeout(resolve, 25));
    // After dispose the listeners are gone, so events do not reach a closed ledger.
    ctx.emit('subagent/start', start1);
    ctx.emit('session/event', session, event(3, 'turn/start', { turn: 2 }));
    const ledgerDir = join(home, 'data', 'dsh-copilot-memory');
    rmSync(ledgerDir, { recursive: true, force: true });
    assert.equal(service.getStatus().ready, false);
  } finally {
    restore();
    cleanupHome(home);
  }
});
