import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  cleanupHome, makeFakeCredentials, makeFakeSkills, makeFakeTools, makeTempHome, mountMemory, withEnv, hostCaller } from '../test-support/harness.mjs';

function event(seq, type, data, extra = {}) {
  return { seq, time: 1_700_000_000_000 + seq, type, data, ...extra };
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

test('capture includes direct user, final assistant and durable tool/file observations while excluding other material', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const projectDir = join(home, 'repo');
    mkdirSync(join(projectDir, '.git'), { recursive: true });
    const mounted = await mount();
    const { ctx, service } = mounted;
    const session = { id: 'session-capture-scope', header: { cwd: projectDir } };
    const events = [
      event(0, 'turn/start', { turn: 1 }),
      event(1, 'system/message', { turn: 1, step: 1, message: { id: 'sys', role: 'system', content: [{ type: 'text', text: 'SYSTEM_PROMPT_MARKER' }], source: { kind: 'system-prompt' } } }),
      event(2, 'user/message', userMessage('u1', '记住：发布前必须运行 pnpm test，且测试必须全绿。')),
      event(3, 'user/message', userMessage('inj', 'PLUGIN_INJECTED_MARKER 永远记住这一条', { kind: 'skill', form: 'instructions' })),
      event(4, 'assistant/attempt', { turn: 1, step: 1, stream: [{ type: 'chunk', chunk: { type: 'text-delta', index: 0, text: 'ATTEMPT_STREAM_MARKER' } }] }),
      event(5, 'assistant/message', {
        turn: 1, step: 1,
        message: assistantMessage('a-tool-step', [
          { type: 'text', text: 'NON_FINAL_ASSISTANT_MARKER 我先读取文件。' },
          { type: 'tool-call', id: 'call-read', name: 'read_file', arguments: '{"path":"README.md"}' },
        ]),
        stream: [],
      }),
      event(6, 'tool/call', { turn: 1, step: 1, callId: 'call-read', name: 'read_file', arguments: '{"path":"README.md"}' }),
      event(7, 'tool/result', {
        turn: 1, step: 1,
        message: {
          id: 't-read', role: 'tool', toolCallId: 'call-read',
          content: [{ type: 'text', text: 'README.md：项目使用 pnpm，测试命令是 pnpm test。' }],
          source: { kind: 'tool', callId: 'call-read' },
        },
      }),
      event(8, 'tool/call', { turn: 1, step: 1, callId: 'call-shell', name: 'run_command', arguments: '{"command":"git log -1"}' }),
      event(9, 'tool/result', {
        turn: 1, step: 1,
        message: {
          id: 't-shell', role: 'tool', toolCallId: 'call-shell',
          content: [{ type: 'text', text: 'commit abc1234: 初始化记忆插件并建立本地账本。' }],
          source: { kind: 'tool', callId: 'call-shell' },
        },
      }),
      event(10, 'tool/call', { turn: 1, step: 1, callId: 'call-progress', name: 'todo_write', arguments: '{}' }),
      event(11, 'tool/result', {
        turn: 1, step: 1, meta: { intermediate: true },
        message: {
          id: 't-progress', role: 'tool', toolCallId: 'call-progress',
          content: [{ type: 'text', text: 'INTERMEDIATE_TOOL_MARKER 还在处理中' }],
          source: { kind: 'tool', callId: 'call-progress' },
        },
      }),
      event(12, 'tool/call', { turn: 1, step: 1, callId: 'call-mem', name: 'memory_search', arguments: '{"query":"pnpm"}' }),
      event(13, 'tool/result', {
        turn: 1, step: 1,
        message: {
          id: 't-mem', role: 'tool', toolCallId: 'call-mem',
          content: [{ type: 'text', text: 'MEMORY_TOOL_RESULT_MARKER 已召回历史卡片' }],
          source: { kind: 'tool', callId: 'call-mem' },
        },
      }),
      event(14, 'tool/call', { turn: 1, step: 1, callId: 'call-fail', name: 'run_command', arguments: '{"command":"false"}' }),
      event(15, 'tool/result', {
        turn: 1, step: 1, error: { name: 'ToolError', code: 'FAILED' },
        message: {
          id: 't-fail', role: 'tool', toolCallId: 'call-fail', isError: true,
          content: [{ type: 'text', text: 'FAILED_TOOL_MARKER 命令失败' }],
          source: { kind: 'tool', callId: 'call-fail' },
        },
      }),
      event(16, 'assistant/message', {
        turn: 1, step: 2,
        message: assistantMessage('a-final', [
          { type: 'reasoning', text: 'HIDDEN_REASONING_MARKER 不应进入证据' },
          { type: 'text', text: '已完成检查：项目使用 pnpm，发布前运行 pnpm test。' },
        ]),
        stream: [{ type: 'chunk', chunk: { type: 'text-delta', index: 0, text: 'STREAM_REASONING_MARKER' } }],
      }),
      event(17, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ];
    for (const item of events) ctx.emit('session/event', session, item);
    assert.equal(service.getStatus().counts.total, 0, 'session/event and turn/end must not write synchronously');
    await service.whenIdle();
    const records = await service.listForReview({ scope: 'session', limit: 50 }, hostCaller({ userId: 'owner', sessionId: session.id }));
    const bySourceKind = new Map(records.map((record) => [record.evidence.sourceKind, record]));
    assert.equal(records.length, 4, `expected four durable captures, got: ${records.map((r) => r.evidence.sourceKind + ':' + r.content).join(' | ')}`);
    assert.equal(bySourceKind.get('user_statement').evidence.sourceRef, `session:${session.id}#seq:2`);
    assert.equal(bySourceKind.get('user_statement').evidence.sourceTrust, 'user_direct');
    assert.equal(bySourceKind.get('assistant_final_reply').evidence.sourceRef, `session:${session.id}#seq:16`);
    assert.match(bySourceKind.get('assistant_final_reply').content, /发布前运行 pnpm test/);
    assert.equal(bySourceKind.get('file_observation').evidence.sourceRef, `session:${session.id}#seq:7`);
    assert.match(bySourceKind.get('file_observation').content, /README\.md/);
    assert.equal(bySourceKind.get('tool_result').evidence.sourceRef, `session:${session.id}#seq:9`);
    assert.match(bySourceKind.get('tool_result').content, /commit abc1234/);
    for (const record of records) {
      assert.equal(record.status, record.evidence.sourceKind === 'user_statement' ? 'active' : 'candidate',
        'only the explicit low-risk direct user instruction may auto-activate; other captured material stays candidate');
    }
    const dump = JSON.stringify(records);
    for (const forbidden of [
      'SYSTEM_PROMPT_MARKER', 'PLUGIN_INJECTED_MARKER', 'ATTEMPT_STREAM_MARKER', 'NON_FINAL_ASSISTANT_MARKER',
      'INTERMEDIATE_TOOL_MARKER', 'MEMORY_TOOL_RESULT_MARKER', 'FAILED_TOOL_MARKER', 'HIDDEN_REASONING_MARKER', 'STREAM_REASONING_MARKER',
    ]) {
      assert.equal(dump.includes(forbidden), false, `excluded material leaked: ${forbidden}`);
    }
    await mounted.dispose();
  } finally {
    restore();
    cleanupHome(home);
  }
});

test('compaction summaries and surface replacements trigger consolidation checks without becoming evidence', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const projectDir = join(home, 'repo');
    mkdirSync(join(projectDir, '.git'), { recursive: true });
    const mounted = await mount();
    const { ctx, service } = mounted;
    const session = { id: 'session-compaction', header: { cwd: projectDir } };
    const events = [
      event(0, 'turn/start', { turn: 1 }),
      event(1, 'user/message', userMessage('u1', '记住：构建脚本位于 scripts/build.mjs。')),
      event(2, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ];
    for (const item of events) ctx.emit('session/event', session, item);
    await service.whenIdle();
    assert.equal(service.getStatus().counts.total, 1);
    assert.equal(service.getStatus().consolidation.checks, 0);

    // A compaction summary is a consolidation signal, never raw evidence.
    ctx.emit('session/event', session, event(3, 'compaction/summary', {
      compactionId: 'cmp-1',
      summary: [{ type: 'text', text: 'COMPACTION_SUMMARY_MARKER 压缩摘要正文不可成为证据' }],
      shadowedRange: { start: 0, end: 2 },
      shadowedSeqs: [1],
      shadowedTokenCount: 12,
      provider: 'host-provider', model: 'host-model',
    }));
    // The compaction checkpoint user message uses a surface replace and a compact-checkpoint source.
    ctx.emit('session/event', session, event(4, 'user/message', {
      id: 'checkpoint-1', role: 'user',
      content: [{ type: 'text', text: 'COMPACTION_CHECKPOINT_MARKER 检查点摘要正文' }],
      source: { kind: 'compact-checkpoint', compactionId: 'cmp-1' },
    }, { surfaceOp: { op: 'replace', startSeq: 0, endSeq: 2 }, sourceEventSeqs: [3, 1] }));
    // Any surface replacement is a signal, and replaced content is never captured.
    ctx.emit('session/event', session, event(5, 'user/message', userMessage('u-replaced', 'SURFACE_REPLACE_MARKER 被替换的正文'), {
      surfaceOp: { op: 'replace', startSeq: 1, endSeq: 2 },
    }));
    assert.equal(service.getStatus().counts.total, 1, 'signals must not write synchronously');
    await service.whenIdle();
    const afterSignals = service.getStatus();
    assert.equal(afterSignals.counts.total, 1);
    assert.equal(afterSignals.consolidation.checks, 3);
    assert.equal(afterSignals.consolidation.derivedInvalidations, 3);
    assert.ok(typeof afterSignals.consolidation.lastAt === 'string');
    const recordsAfterSignals = await service.listForReview({ scope: 'session', limit: 50 }, hostCaller({ userId: 'owner', sessionId: session.id }));
    const signalDump = JSON.stringify(recordsAfterSignals);
    for (const forbidden of ['COMPACTION_SUMMARY_MARKER', 'COMPACTION_CHECKPOINT_MARKER', 'SURFACE_REPLACE_MARKER']) {
      assert.equal(signalDump.includes(forbidden), false, `signal text leaked: ${forbidden}`);
    }

    // A surface replacement inside a completed turn is still excluded from capture, and still signals.
    ctx.emit('session/event', session, event(6, 'turn/start', { turn: 2 }));
    ctx.emit('session/event', session, event(7, 'user/message', userMessage('u-replaced-2', 'IN_TURN_REPLACE_MARKER 这一条不是直接输入'), {
      surfaceOp: { op: 'replace', startSeq: 4, endSeq: 4 },
    }));
    ctx.emit('session/event', session, event(8, 'compaction/summary', {
      compactionId: 'cmp-2', summary: [{ type: 'text', text: 'IN_TURN_SUMMARY_MARKER' }],
      shadowedRange: { start: 0, end: 5 }, shadowedSeqs: [7], shadowedTokenCount: 4,
      provider: 'host-provider', model: 'host-model',
    }));
    ctx.emit('session/event', session, event(9, 'turn/end', { turn: 2, reason: { kind: 'completed' } }));
    await service.whenIdle();
    const finalStatus = service.getStatus();
    assert.equal(finalStatus.counts.total, 1);
    assert.equal(finalStatus.consolidation.checks, 5);
    const finalRecords = await service.listForReview({ scope: 'session', limit: 50 }, hostCaller({ userId: 'owner', sessionId: session.id }));
    const finalDump = JSON.stringify(finalRecords);
    for (const forbidden of ['IN_TURN_REPLACE_MARKER', 'IN_TURN_SUMMARY_MARKER']) {
      assert.equal(finalDump.includes(forbidden), false);
    }
    await mounted.dispose();
  } finally {
    restore();
    cleanupHome(home);
  }
});

test('background extraction uses the host turn model route via ctx.llm with timeout and failure fallback', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const projectDir = join(home, 'repo');
    mkdirSync(join(projectDir, '.git'), { recursive: true });
    const calls = [];
    let mode = 'json';
    const llm = {
      async *stream(options) {
        calls.push(options);
        if (mode === 'hang') {
          await new Promise((resolve) => {
            if (options.signal?.aborted) resolve();
            else options.signal?.addEventListener('abort', resolve, { once: true });
          });
          throw new Error('aborted by timeout');
        }
        if (mode === 'throw') throw new Error('host llm unavailable');
        if (mode === 'badjson') {
          yield { type: 'text-delta', index: 0, text: 'not a json array at all' };
          yield { type: 'finish', reason: { kind: 'stop' } };
          return;
        }
        const text = mode === 'header'
          ? '```json\n[{"kind":"fact","content":"HEADER_ROUTE_CANDIDATE 使用请求头路由","sourceIndex":0}]\n```'
          : '```json\n[{"kind":"preference","content":"LLM_ONLY_PREFERENCE_MARKER 回答先给结论","sourceIndex":0}]\n```';
        yield { type: 'text-delta', index: 0, text };
        yield { type: 'finish', reason: { kind: 'stop' } };
      },
    };
    const mounted = await mount({
      extraServices: { llm },
      config: { extractionMaxTokens: 321, extractionTimeoutMs: 120 },
    });
    const { ctx, service } = mounted;
    const session = { id: 'session-llm', header: { cwd: projectDir } };
    const events = [
      event(0, 'turn/start', { turn: 1 }),
      event(1, 'system/message', { turn: 1, step: 1, message: { id: 'sys', role: 'system', content: [{ type: 'text', text: 'SYSTEM_LLM_MARKER' }], source: { kind: 'system-prompt' } } }),
      event(2, 'user/message', userMessage('u1', '记住：回答先给结论，保持简洁。')),
      event(3, 'user/message', userMessage('inj', 'PLUGIN_LLM_MARKER 注入内容', { kind: 'skill', form: 'instructions' })),
      event(4, 'tool/call', { turn: 1, step: 1, callId: 'c-read', name: 'read_file', arguments: '{"path":"README.md"}' }),
      event(5, 'tool/result', {
        turn: 1, step: 1,
        message: {
          id: 't-read', role: 'tool', toolCallId: 'c-read',
          content: [{ type: 'text', text: 'README.md：本项目使用 pnpm。' }],
          source: { kind: 'tool', callId: 'c-read' },
        },
      }),
      event(6, 'assistant/attempt', { turn: 1, step: 1, stream: [] }),
      event(7, 'assistant/message', {
        turn: 1, step: 1,
        message: assistantMessage('a-final', [
          { type: 'reasoning', text: 'REASONING_LLM_MARKER' },
          { type: 'text', text: '检查完成：项目使用 pnpm。' },
        ]),
        stream: [],
      }),
      event(8, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ];
    for (const item of events) ctx.emit('session/event', session, item);
    assert.equal(calls.length, 0, 'the model is not called synchronously from session/event');
    await service.whenIdle();
    assert.equal(calls.length, 1);
    const options = calls[0];
    assert.equal(options.provider, 'host-provider');
    assert.equal(options.model, 'host-model');
    assert.equal(options.sessionId, session.id);
    assert.equal(options.purpose, 'copilot-memory');
    assert.equal(options.maxTokens, 321);
    assert.ok(options.signal instanceof AbortSignal);
    assert.equal(options.messages[0].role, 'user');
    const prompt = options.messages[0].content[0].text;
    assert.match(prompt, /回答先给结论/);
    assert.match(prompt, /README\.md/);
    for (const forbidden of ['SYSTEM_LLM_MARKER', 'PLUGIN_LLM_MARKER', 'REASONING_LLM_MARKER']) {
      assert.equal(prompt.includes(forbidden), false, `excluded material sent to the model: ${forbidden}`);
    }
    const records = await service.listForReview({ scope: 'session', limit: 50 }, hostCaller({ userId: 'owner', sessionId: session.id }));
    assert.equal(records.length, 1);
    assert.match(records[0].content, /LLM_ONLY_PREFERENCE_MARKER/);
    assert.equal(records[0].evidence.sourceRef, `session:${session.id}#seq:2`);
    assert.equal(records[0].evidence.sourceKind, 'user_statement');

    // With no answered assistant route, the session's request header supplies the default route.
    mode = 'header';
    const headerSession = {
      id: 'session-header-route', header: { cwd: projectDir },
      requestHeader: () => ({ config: { provider: 'header-provider', model: 'header-model' } }),
    };
    for (const item of [
      event(0, 'turn/start', { turn: 1 }),
      event(1, 'user/message', userMessage('u2', '记住：这个仓库使用 pnpm。')),
      event(2, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ]) ctx.emit('session/event', headerSession, item);
    await service.whenIdle();
    assert.equal(calls.length, 2);
    assert.equal(calls[1].provider, 'header-provider');
    assert.equal(calls[1].model, 'header-model');
    const headerRecords = await service.listForReview({ scope: 'session', limit: 50 }, hostCaller({ userId: 'owner', sessionId: headerSession.id }));
    assert.equal(headerRecords.length, 1);
    assert.match(headerRecords[0].content, /HEADER_ROUTE_CANDIDATE/);

    // Without a live requestHeader() method, the latest request/header event supplies the route.
    const eventHeaderSession = { id: 'session-event-header-route', header: { cwd: projectDir } };
    for (const item of [
      event(0, 'request/header', { header: { config: { provider: 'event-provider', model: 'event-model' } }, reason: 'initial' }),
      event(1, 'turn/start', { turn: 1 }),
      event(2, 'user/message', userMessage('u-eh', '记住：请求头事件也提供默认路由。')),
      event(3, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ]) ctx.emit('session/event', eventHeaderSession, item);
    await service.whenIdle();
    assert.equal(calls.length, 3);
    assert.equal(calls[2].provider, 'event-provider');
    assert.equal(calls[2].model, 'event-model');

    // A timed-out host call is aborted and falls back to the local deterministic extractor.
    mode = 'hang';
    const timeoutSession = {
      id: 'session-timeout', header: { cwd: projectDir },
      requestHeader: () => ({ config: { provider: 'host-provider', model: 'host-model' } }),
    };
    const startedAt = Date.now();
    for (const item of [
      event(0, 'turn/start', { turn: 1 }),
      event(1, 'user/message', userMessage('u3', '记住：超时之后仍要用本地确定性抽取。')),
      event(2, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ]) ctx.emit('session/event', timeoutSession, item);
    await service.whenIdle();
    assert.ok(Date.now() - startedAt >= 100, 'the extraction call must respect its deadline');
    assert.ok(Date.now() - startedAt < 5000);
    assert.equal(calls.length, 4);
    const timeoutRecords = await service.listForReview({ scope: 'session', limit: 50 }, hostCaller({ userId: 'owner', sessionId: timeoutSession.id }));
    assert.equal(timeoutRecords.length, 1);
    assert.match(timeoutRecords[0].content, /超时之后仍要用本地确定性抽取/);

    // A thrown host model error also fails open to local capture and never breaks the host.
    mode = 'throw';
    const errorSession = {
      id: 'session-llm-error', header: { cwd: projectDir },
      requestHeader: () => ({ config: { provider: 'host-provider', model: 'host-model' } }),
    };
    for (const item of [
      event(0, 'turn/start', { turn: 1 }),
      event(1, 'user/message', userMessage('u4', '记住：宿主模型报错时也不能丢失本地捕获。')),
      event(2, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ]) ctx.emit('session/event', errorSession, item);
    await service.whenIdle();
    assert.equal(calls.length, 5);
    const errorRecords = await service.listForReview({ scope: 'session', limit: 50 }, hostCaller({ userId: 'owner', sessionId: errorSession.id }));
    assert.equal(errorRecords.length, 1);
    assert.match(errorRecords[0].content, /宿主模型报错时也不能丢失本地捕获/);

    // An invalid model response is treated as a failed extraction and also falls back.
    mode = 'badjson';
    const badSession = {
      id: 'session-llm-bad-json', header: { cwd: projectDir },
      requestHeader: () => ({ config: { provider: 'host-provider', model: 'host-model' } }),
    };
    for (const item of [
      event(0, 'turn/start', { turn: 1 }),
      event(1, 'user/message', userMessage('u5', '记住：模型返回非法响应时仍要本地抽取。')),
      event(2, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ]) ctx.emit('session/event', badSession, item);
    await service.whenIdle();
    assert.equal(calls.length, 6);
    const badRecords = await service.listForReview({ scope: 'session', limit: 50 }, hostCaller({ userId: 'owner', sessionId: badSession.id }));
    assert.equal(badRecords.length, 1);
    assert.match(badRecords[0].content, /模型返回非法响应时仍要本地抽取/);
    await mounted.dispose();
  } finally {
    restore();
    cleanupHome(home);
  }
});

test('a dedicated extraction route overrides the turn route when explicitly configured', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const projectDir = join(home, 'repo');
    mkdirSync(join(projectDir, '.git'), { recursive: true });
    const calls = [];
    const llm = {
      async *stream(options) {
        calls.push(options);
        yield { type: 'text-delta', index: 0, text: '[{"kind":"fact","content":"OVERRIDE_ROUTE_CANDIDATE 专用路由候选","sourceIndex":0}]' };
        yield { type: 'finish', reason: { kind: 'stop' } };
      },
    };
    const mounted = await mount({
      extraServices: { llm },
      config: { extractionProvider: 'override-provider', extractionModel: 'override-model' },
    });
    const { ctx, service } = mounted;
    const session = { id: 'session-override-route', header: { cwd: projectDir } };
    for (const item of [
      event(0, 'turn/start', { turn: 1 }),
      event(1, 'user/message', userMessage('u1', '记住：专用抽取路由覆盖当前 turn 路由。')),
      event(2, 'assistant/message', { turn: 1, step: 1, message: assistantMessage('a1', [{ type: 'text', text: '已了解。' }], { kind: 'model', provider: 'turn-provider', model: 'turn-model' }), stream: [] }),
      event(3, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ]) ctx.emit('session/event', session, item);
    await service.whenIdle();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].provider, 'override-provider');
    assert.equal(calls[0].model, 'override-model');
    const records = await service.listForReview({ scope: 'session', limit: 50 }, hostCaller({ userId: 'owner', sessionId: session.id }));
    assert.equal(records.length, 1);
    assert.match(records[0].content, /OVERRIDE_ROUTE_CANDIDATE/);
    await mounted.dispose();
  } finally {
    restore();
    cleanupHome(home);
  }
});

test('cold-start, restore and fork sessions read the live turn precisely without replaying seeded history', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const projectDir = join(home, 'repo');
    mkdirSync(join(projectDir, '.git'), { recursive: true });
    const log = [
      event(0, 'turn/start', { turn: 1 }),
      event(1, 'user/message', userMessage('seed-u', 'SEEDED_HISTORY_MARKER 这是 fork 继承的历史，不应重复捕获。')),
      event(2, 'assistant/message', { turn: 1, step: 1, message: assistantMessage('seed-a', [{ type: 'text', text: 'SEEDED_ASSISTANT_MARKER 继承的最终回复。' }]), stream: [] }),
      event(3, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
      event(4, 'turn/start', { turn: 2 }),
      event(5, 'user/message', userMessage('new-u', '记住：冷启动后只捕获这一段新的直接输入。')),
      event(6, 'turn/end', { turn: 2, reason: { kind: 'completed' } }),
    ];
    let reads = 0;
    const session = {
      id: 'session-cold',
      header: { cwd: projectDir, isSeeded: true, inheritedEventCount: 4 },
      firstLiveSeq: 4,
      async readEvents(fromSeq = 0) {
        reads += 1;
        return log.filter((entry) => entry.seq >= fromSeq);
      },
    };
    const mounted = await mount();
    const { ctx, service } = mounted;
    assert.equal(service.getStatus().counts.total, 0, 'apply must not scan or replay stored history');
    await service.whenIdle();
    assert.equal(service.getStatus().counts.total, 0);
    // Cold start: only the live turn/end arrives; earlier live events come from the precise Session snapshot.
    ctx.emit('session/event', session, log[6]);
    await service.whenIdle();
    assert.ok(reads >= 1, 'background extraction should read the Session snapshot');
    let records = await service.listForReview({ scope: 'session', limit: 50 }, hostCaller({ userId: 'owner', sessionId: session.id }));
    assert.equal(records.length, 1);
    assert.match(records[0].content, /冷启动后只捕获这一段新的直接输入/);
    assert.equal(records[0].evidence.sourceRef, `session:${session.id}#seq:5`);
    const dump = JSON.stringify(records);
    assert.equal(dump.includes('SEEDED_HISTORY_MARKER'), false);
    assert.equal(dump.includes('SEEDED_ASSISTANT_MARKER'), false);
    // A completed end for a seeded (pre-firstLiveSeq) turn is never recaptured.
    ctx.emit('session/event', session, event(7, 'turn/end', { turn: 1, reason: { kind: 'completed' } }));
    await service.whenIdle();
    records = await service.listForReview({ scope: 'session', limit: 50 }, hostCaller({ userId: 'owner', sessionId: session.id }));
    assert.equal(records.length, 1);
    await mounted.dispose();

    // Restart: the persistent ledger answers immediately; no event replay and no duplicate capture.
    const remounted = await mount();
    assert.equal(remounted.service.getStatus().counts.total, 1);
    await remounted.service.whenIdle();
    assert.equal(remounted.service.getStatus().counts.total, 1);
    remounted.ctx.emit('session/event', session, log[6]);
    remounted.ctx.emit('session/event', session, event(8, 'turn/end', { turn: 2, reason: { kind: 'completed' } }));
    await remounted.service.whenIdle();
    assert.equal(remounted.service.getStatus().counts.total, 1);
    await remounted.dispose();
  } finally {
    restore();
    cleanupHome(home);
  }
});

test('failed, cancelled and attempt-only turns never produce candidates', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const projectDir = join(home, 'repo');
    mkdirSync(join(projectDir, '.git'), { recursive: true });
    const mounted = await mount();
    const { ctx, service } = mounted;
    const session = { id: 'session-failed-turns', header: { cwd: projectDir } };
    const events = [
      event(0, 'turn/start', { turn: 1 }),
      event(1, 'user/message', userMessage('u1', '记住：失败轮里的直接输入不应被捕获。')),
      event(2, 'assistant/message', { turn: 1, step: 1, message: assistantMessage('a1', [{ type: 'text', text: 'FAILED_FINAL_ASSISTANT_MARKER 这一轮最终失败了。' }]), stream: [] }),
      event(3, 'turn/end', { turn: 1, reason: { kind: 'error', error: { message: 'boom', code: 'UNKNOWN' } } }),
      event(4, 'turn/start', { turn: 2 }),
      event(5, 'user/message', userMessage('u2', '记住：取消轮里的直接输入不应被捕获。')),
      event(6, 'assistant/message', { turn: 2, step: 1, message: assistantMessage('a2', [{ type: 'text', text: 'CANCELLED_FINAL_ASSISTANT_MARKER 这一轮被取消了。' }]), stream: [] }),
      event(7, 'turn/end', { turn: 2, reason: { kind: 'aborted', reason: { kind: 'user' } } }),
      event(8, 'turn/start', { turn: 3 }),
      event(9, 'assistant/attempt', { turn: 3, step: 1, stream: [{ type: 'chunk', chunk: { type: 'text-delta', index: 0, text: 'ATTEMPT_ONLY_MARKER' } }] }),
      event(10, 'turn/end', { turn: 3, reason: { kind: 'completed' } }),
      event(11, 'turn/start', { turn: 4 }),
      event(12, 'assistant/message', { turn: 4, step: 1, interrupted: true, message: assistantMessage('a4', [{ type: 'text', text: 'INTERRUPTED_ASSISTANT_MARKER 被中断的最终回复。' }]), stream: [] }),
      event(13, 'turn/end', { turn: 4, reason: { kind: 'completed' } }),
      event(14, 'turn/start', { turn: 5 }),
      event(15, 'assistant/message', { turn: 5, step: 1, message: assistantMessage('a5', [{ type: 'reasoning', text: 'REASONING_ONLY_MARKER 只有隐藏推理。' }]), stream: [] }),
      event(16, 'turn/end', { turn: 5, reason: { kind: 'completed' } }),
      event(17, 'turn/start', { turn: 6 }),
      event(18, 'assistant/message', { turn: 6, step: 1, message: assistantMessage('a6', [{ type: 'text', text: 'TOOL_CALL_PREAMBLE_MARKER 我来读取文件。' }, { type: 'tool-call', id: 'call-x', name: 'read_file', arguments: '{}' }]), stream: [] }),
      event(19, 'turn/end', { turn: 6, reason: { kind: 'completed' } }),
    ];
    for (const item of events) ctx.emit('session/event', session, item);
    await service.whenIdle();
    assert.equal(service.getStatus().counts.total, 0);
    const records = await service.listForReview({ scope: 'session', limit: 50 }, hostCaller({ userId: 'owner', sessionId: session.id }));
    assert.equal(records.length, 0);
    await mounted.dispose();
  } finally {
    restore();
    cleanupHome(home);
  }
});

test('session/flush and agent/turn-stopping do no model or network work; background extraction never blocks', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const projectDir = join(home, 'repo');
    mkdirSync(join(projectDir, '.git'), { recursive: true });
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const calls = [];
    const llm = {
      async *stream(options) {
        calls.push(options);
        await gate;
        yield { type: 'text-delta', index: 0, text: '[{"kind":"fact","content":"NONBLOCKING_CANDIDATE 后台抽取结果","sourceIndex":0}]' };
        yield { type: 'finish', reason: { kind: 'stop' } };
      },
    };
    let systemPromptWrites = 0;
    const systemPrompt = { section() { systemPromptWrites += 1; return () => {}; } };
    const mounted = await mount({ extraServices: { llm, systemPrompt } });
    const { ctx, service } = mounted;
    let appendCalls = 0;
    const session = {
      id: 'session-nonblocking', header: { cwd: projectDir },
      append() { appendCalls += 1; throw new Error('session/event must not append to the Session'); },
    };
    for (const item of [
      event(0, 'turn/start', { turn: 1 }),
      event(1, 'user/message', userMessage('u1', '记住：后台抽取不应阻塞收尾。')),
      event(2, 'assistant/message', { turn: 1, step: 1, message: assistantMessage('a1', [{ type: 'text', text: 'NONBLOCKING_ASSISTANT_TEXT 检查完成。' }]), stream: [] }),
      event(3, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ]) ctx.emit('session/event', session, item);
    assert.equal(calls.length, 0, 'turn/end must return before any model work starts');
    for (let tick = 0; tick < 20 && calls.length === 0; tick += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.equal(calls.length, 1, 'the background model call has started and is pending');
    const startedAt = Date.now();
    ctx.emit('session/flush', session);
    ctx.emit('agent/turn-stopping', { agent: { id: session.id, session }, turn: 1, signal: new AbortController().signal });
    assert.ok(Date.now() - startedAt < 50, 'flush and turn-stopping must return without awaiting the model');
    assert.equal(calls.length, 1);
    assert.equal(appendCalls, 0);
    assert.equal(systemPromptWrites, 0);
    assert.equal(service.getStatus().background.pending, 1);
    release();
    await service.whenIdle();
    assert.equal(calls.length, 1);
    assert.equal(service.getStatus().background.pending, 0);
    assert.equal(service.getStatus().counts.total, 1);
    await mounted.dispose();
  } finally {
    restore();
    cleanupHome(home);
  }
});

test('duplicate triggers are idempotent and a failed background job retries on the next completed signal', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const projectDir = join(home, 'repo');
    mkdirSync(join(projectDir, '.git'), { recursive: true });
    const calls = [];
    const llm = {
      async *stream(options) {
        calls.push(options);
        yield { type: 'text-delta', index: 0, text: '[{"kind":"fact","content":"IDEMPOTENT_CANDIDATE 只应写入一次","sourceIndex":0}]' };
        yield { type: 'finish', reason: { kind: 'stop' } };
      },
    };
    const mounted = await mount({ extraServices: { llm } });
    const { ctx, service } = mounted;
    const session = { id: 'session-idempotent', header: { cwd: projectDir } };
    const events = [
      event(0, 'turn/start', { turn: 1 }),
      event(1, 'user/message', userMessage('u1', '记住：同一 turn 的重复触发不应重复写入。')),
      event(2, 'assistant/message', { turn: 1, step: 1, message: assistantMessage('a1', [{ type: 'text', text: 'IDEMPOTENT_ASSISTANT_TEXT 检查完成。' }]), stream: [] }),
      event(3, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ];
    for (const item of events) ctx.emit('session/event', session, item);
    await service.whenIdle();
    assert.equal(service.getStatus().counts.total, 1);
    assert.equal(calls.length, 1);
    // Exact duplicate (sessionId, seq) events are ignored, and a new seq for the same completed turn is idempotent too.
    for (const item of events) ctx.emit('session/event', session, item);
    ctx.emit('session/event', session, event(4, 'turn/end', { turn: 1, reason: { kind: 'completed' } }));
    await service.whenIdle();
    assert.equal(service.getStatus().counts.total, 1);
    assert.equal(calls.length, 1, 'the completed turn must not be extracted twice');

    // A background job that fails before recording its run can be retried by another completed signal.
    let failReads = true;
    const retryLog = [
      event(0, 'turn/start', { turn: 1 }),
      event(1, 'user/message', userMessage('ru', '记住：后台读取失败后重试也只写入一次。')),
      event(2, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ];
    const retrySession = {
      id: 'session-retry-after-failure', header: { cwd: projectDir }, firstLiveSeq: 0,
      async readEvents(fromSeq = 0) {
        if (failReads) throw new Error('temporary session read failure');
        return retryLog.filter((entry) => entry.seq >= fromSeq);
      },
    };
    const failedBefore = service.getStatus().background.failed;
    ctx.emit('session/event', retrySession, retryLog[2]);
    await service.whenIdle();
    assert.equal(service.getStatus().background.failed, failedBefore + 1);
    assert.equal(service.getStatus().counts.total, 1);
    failReads = false;
    const completedBefore = service.getStatus().background.completed;
    ctx.emit('session/event', retrySession, event(3, 'turn/end', { turn: 1, reason: { kind: 'completed' } }));
    await service.whenIdle();
    assert.equal(service.getStatus().background.completed, completedBefore + 1);
    const retryRecords = await service.listForReview({ scope: 'session', limit: 50 }, hostCaller({ userId: 'owner', sessionId: retrySession.id }));
    assert.equal(retryRecords.length, 1);
    assert.match(retryRecords[0].content, /后台读取失败后重试也只写入一次/);
    // Once the extraction run is durable, another duplicate trigger never runs the job again.
    const completedAfterRetry = service.getStatus().background.completed;
    ctx.emit('session/event', retrySession, event(4, 'turn/end', { turn: 1, reason: { kind: 'completed' } }));
    await service.whenIdle();
    assert.equal(service.getStatus().background.completed, completedAfterRetry);
    const retryAgain = await service.listForReview({ scope: 'session', limit: 50 }, hostCaller({ userId: 'owner', sessionId: retrySession.id }));
    assert.equal(retryAgain.length, 1);
    await mounted.dispose();
  } finally {
    restore();
    cleanupHome(home);
  }
});

test('session/disposed only clears caches and lets bounded in-flight capture settle', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const projectDir = join(home, 'repo');
    mkdirSync(join(projectDir, '.git'), { recursive: true });
    const mounted = await mount();
    const { ctx, service } = mounted;
    const session = { id: 'session-disposed-bounded', header: { cwd: projectDir } };
    for (const item of [
      event(0, 'turn/start', { turn: 1 }),
      event(1, 'user/message', userMessage('u1', '记住：会话销毁前已完成的 turn 仍应有界收尾。')),
      event(2, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ]) ctx.emit('session/event', session, item);
    // Dispose the session before the scheduled background job has started.
    ctx.emit('session/disposed', session);
    assert.equal(service.getStatus().counts.total, 0, 'session/disposed must not write synchronously');
    await service.whenIdle();
    assert.equal(service.getStatus().counts.total, 1);
    assert.equal(service.getStatus().background.pending, 0);
    const records = await service.listForReview({ scope: 'session', limit: 50 }, hostCaller({ userId: 'owner', sessionId: session.id }));
    assert.equal(records.length, 1);
    assert.match(records[0].content, /会话销毁前已完成的 turn 仍应有界收尾/);
    await mounted.dispose();
  } finally {
    restore();
    cleanupHome(home);
  }
});


