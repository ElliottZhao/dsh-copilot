import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import * as plugin from '../dist/index.js';
import { NapiMemoryModule } from '../dist/adapters/napi-memory-module.js';

function makeTempHome() { return mkdtempSync(join(tmpdir(), 'dsh-memory-task-lineage-')); }
function cleanup(dir) { try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* Windows may still hold the sqlite handle; OS temp is cleaned later */ } }
function mutableClock(iso) { let value = iso; return { now: () => value, monotonicNowMs: () => 0, set(next) { value = next; } }; }
function sequentialIds() { let next = 0; return { next(prefix) { next += 1; return prefix + '_' + next; } }; }
function userActor(id) { return { principal: { id, kind: 'user' }, scopes: [{ kind: 'user', id }], isSubagent: false, roles: ['user'] }; }
const owner = {
  principal: { id: 'owner', kind: 'owner' },
  scopes: [{ kind: 'user', id: 'owner' }, { kind: 'project', id: 'proj-alpha' }],
  isSubagent: false,
  roles: ['owner'],
};
function ctxFor(actor, requestId) { return { actor, purpose: 'admin', requestId }; }
function ownerCtx(requestId) { return ctxFor(owner, requestId); }

test('team-shared task experiences flow through napi with live writer/reader ACL and rust-owned promotion scope', async () => {
  const dir = makeTempHome();
  const clock = mutableClock('2026-12-24T10:00:00.000Z');
  const module = await NapiMemoryModule.open({ databasePath: join(dir, 'memory.sqlite'), clock, ids: sequentialIds(), busyTimeoutMs: 500, readers: 2 });
  try {
    const created = await module.policy({ action: 'space-create', input: { name: 'Task Lineage Team' } }, ownerCtx('create-space'));
    const spaceId = created.space.id;
    const teamScope = { kind: 'team', id: spaceId };
    await module.policy({ action: 'space-grant', spaceId, input: { principalType: 'user', principalId: 'member', role: 'writer' } }, ownerCtx('grant-writer'));
    await module.policy({ action: 'space-grant', spaceId, input: { principalType: 'user', principalId: 'reader', role: 'reader' } }, ownerCtx('grant-reader'));
    const writer = userActor('member');
    const reader = userActor('reader');

    const raw = (child, run, summary) => ({
      taskId: 'team-task-js', childSessionId: child, runId: run, parentSessionId: 'sess-parent',
      provider: 'local-subagent', local: true, stopReason: 'completed', resultSummary: summary,
      startedAt: '2026-12-24T09:59:50.000Z', endedAt: '2026-12-24T10:00:00.000Z', scope: teamScope,
    });
    const first = await module.govern({ action: 'record-task-run', input: raw('team-child-1', 'team-run-1', 'Team JS cobalt checklist verified.') }, ctxFor(writer, 'writer-record'));
    assert.equal(first.data.inserted, true);
    assert.deepEqual(first.data.taskExperience.scope, teamScope);
    const second = await module.govern({ action: 'record-task-run', input: raw('team-child-2', 'team-run-2', 'Team JS amber checklist pending.') }, ctxFor(writer, 'writer-record-2'));
    assert.deepEqual(second.data.taskExperience.scope, teamScope);

    const readerSearch = await module.govern({ action: 'search-task-experiences', query: 'team js', scope: 'team', limit: 10 }, ctxFor(reader, 'reader-search'));
    assert.equal(readerSearch.data.total, 2, 'reader sees team-shared task experiences through live membership');
    assert.ok(readerSearch.data.items.every((item) => item.scope.kind === 'team' && item.scope.id === spaceId));
    const writerSearch = await module.govern({ action: 'search-task-experiences', query: 'cobalt', scope: 'all', limit: 10 }, ctxFor(writer, 'writer-search'));
    assert.equal(writerSearch.data.total, 1);
    const forged = { ...userActor('forged'), scopes: [{ kind: 'user', id: 'forged' }, teamScope] };
    const forgedSearch = await module.govern({ action: 'search-task-experiences', query: 'team js', scope: 'all', limit: 10 }, ctxFor(forged, 'forged-search'));
    assert.equal(forgedSearch.data.total, 0, 'a forged Actor.scopes team entry never bypasses the live AC');
    await assert.rejects(
      module.govern({ action: 'record-task-run', input: raw('team-child-forged', 'team-run-forged', 'Forged writer must fail.') }, ctxFor(forged, 'forged-record')),
      (error) => error?.code === 'FORBIDDEN',
    );

    await assert.rejects(
      module.govern({ action: 'promote-task-experience', input: { id: first.data.taskExperience.id, kind: 'fact', userConfirmed: true } }, ctxFor(reader, 'reader-promote')),
      (error) => error?.code === 'FORBIDDEN',
    );
    const promoted = await module.govern({ action: 'promote-task-experience', input: { id: first.data.taskExperience.id, kind: 'fact', userConfirmed: true } }, ctxFor(writer, 'writer-promote'));
    assert.equal(promoted.ok, true);
    assert.deepEqual(promoted.record.scope, teamScope, 'Rust derives the promotion scope from the team-owned experience');
    assert.equal(promoted.data.taskExperience.status, 'promoted');
    assert.deepEqual(promoted.data.taskExperience.scope, teamScope);

    await module.policy({ action: 'space-revoke', spaceId, target: { principalType: 'user', principalId: 'member' } }, ownerCtx('revoke-writer'));
    const revokedSearch = await module.govern({ action: 'search-task-experiences', query: 'team js', scope: 'team', limit: 10 }, ctxFor(writer, 'writer-search-revoked'));
    assert.equal(revokedSearch.data.total, 0, 'revocation takes effect immediately on task-experience search');
    await assert.rejects(
      module.govern({ action: 'promote-task-experience', input: { id: second.data.taskExperience.id, kind: 'fact', userConfirmed: true } }, ctxFor(writer, 'writer-promote-revoked')),
      (error) => error?.code === 'MEMORY_NOT_FOUND',
    );
    const readerStill = await module.govern({ action: 'search-task-experiences', query: 'team js', scope: 'team', limit: 10 }, ctxFor(reader, 'reader-search-after-revoke'));
    assert.equal(readerStill.data.total, 2);
  } finally {
    await module.close();
    cleanup(dir);
  }
});

async function mount(extra = {}) {
  const ctx = new Context();
  const tools = new Map();
  ctx.provide('tools', {
    register(tool) { if (tools.has(tool.name)) throw new Error('duplicate'); tools.set(tool.name, tool); return () => tools.delete(tool.name); },
    get(name) { return tools.get(name); },
  });
  ctx.provide('skills', { registerProvider() { return () => {}; } });
  const fiber = ctx.plugin(plugin, { busyTimeoutMs: 300, readers: 2, ...extra });
  await fiber;
  return { ctx, fiber, service: ctx.get('copilotMemory'), module: ctx.get('copilotMemoryModule') };
}

function event(seq, type, data, time = 1_700_000_000_000 + seq) { return { seq, time, type, data }; }
function userMessage(id, text) { return { id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } }; }
function assistantMessage(id, text) { return { turn: 1, step: 1, message: { id, role: 'assistant', content: [{ type: 'text', text }], source: { kind: 'model' } } }; }
async function waitFor(predicate, label) {
  const deadline = Date.now() + 5000;
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('timed out waiting for ' + label);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test('host lifecycle translation records main-agent endings, external runs and deep subagent ancestry through Rust', async () => {
  const home = makeTempHome();
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  try {
    const mounted = await mount();
    const session = { id: 'sess-main', header: { cwd: home } };
    const rows = async () => mounted.service.listTaskExperiencesForReview(20);
    const byRun = async (runId) => (await rows()).find((row) => row.runId === runId);

    // A completed main-agent turn with observed direct-user + assistant text.
    mounted.ctx.emit('session/event', session, event(0, 'turn/start', { turn: 1 }));
    mounted.ctx.emit('session/event', session, event(1, 'user/message', userMessage('u1', 'Audit the release checklist.')));
    mounted.ctx.emit('session/event', session, event(2, 'assistant/message', assistantMessage('a1', 'Release checklist audit completed with two verified findings.')));
    mounted.ctx.emit('session/event', session, event(3, 'turn/end', { turn: 1, reason: { kind: 'completed' } }));
    const main = await waitFor(() => byRun('main:sess-main:turn:1'), 'main-agent task experience');
    assert.equal(main.sourceKind, 'main_agent');
    assert.equal(main.trusted, true);
    assert.equal(main.outcome, 'success');
    assert.equal(main.taskId, 'sess-main:turn:1');
    assert.equal(main.childSessionId, 'sess-main');
    assert.equal(main.lineage.parentSessionId, 'sess-main');
    assert.equal(main.lineage.rootSessionId, 'sess-main');
    assert.equal(main.lineage.rootTurn, 1);
    assert.equal(main.lineage.depth, 1);
    assert.match(String(main.resultSummary), /Release checklist audit completed/);

    // A non-completed main-agent ending is classified by Rust as a negative candidate; the empty
    // summary fallback is also produced by Rust.
    mounted.ctx.emit('session/event', session, event(4, 'turn/start', { turn: 2 }));
    mounted.ctx.emit('session/event', session, event(5, 'user/message', userMessage('u2', 'Try the second release audit.')));
    mounted.ctx.emit('session/event', session, event(6, 'turn/end', { turn: 2, reason: { kind: 'interrupted' } }));
    const interrupted = await waitFor(() => byRun('main:sess-main:turn:2'), 'interrupted main-agent experience');
    assert.equal(interrupted.outcome, 'negative_candidate');
    assert.deepEqual(interrupted.failureModes, ['interrupted']);
    assert.match(String(interrupted.resultSummary), /main-agent/);

    // Nested subagents: the child ends before its parent. Rust derives depth/ancestors/root turn from
    // the raw start observations rather than trusting a host-computed tree.
    mounted.ctx.emit('session/event', session, event(7, 'turn/start', { turn: 3 }));
    mounted.ctx.emit('subagent/start', { runId: 'run-parent', provider: 'spawn', parentSessionId: 'sess-main', id: 'child-parent', local: true });
    mounted.ctx.emit('subagent/start', { runId: 'run-child', provider: 'spawn', parentSessionId: 'child-parent', id: 'child-child', local: true });
    mounted.ctx.emit('subagent/end', { runId: 'run-child', id: 'child-child', stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: 'Grandchild finished the checklist.' }] });
    mounted.ctx.emit('subagent/end', { runId: 'run-parent', id: 'child-parent', stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: 'Parent finished.' }] });
    const child = await waitFor(() => byRun('run-child'), 'deep child experience');
    assert.equal(child.sourceKind, 'local_subagent');
    assert.equal(child.lineage.depth, 2);
    assert.deepEqual(child.lineage.ancestorRunIds, ['run-parent']);
    assert.equal(child.lineage.rootSessionId, 'sess-main');
    assert.equal(child.lineage.rootTurn, 3);
    assert.equal(child.taskId, 'sess-main:turn:3');
    const parent = await waitFor(() => byRun('run-parent'), 'parent experience');
    assert.equal(parent.lineage.depth, 1);
    assert.deepEqual(parent.lineage.ancestorRunIds, []);

    // Non-local subagent events are raw external task facts; they stay untrusted and are recorded.
    mounted.ctx.emit('subagent/start', { runId: 'run-external', provider: 'remote-worker', parentSessionId: 'sess-main', id: 'child-external', local: false });
    mounted.ctx.emit('subagent/end', { runId: 'run-external', id: 'child-external', stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: 'Remote worker finished.' }] });
    const external = await waitFor(() => byRun('run-external'), 'external task experience');
    assert.equal(external.sourceKind, 'external_agent');
    assert.equal(external.trusted, false);
    assert.equal(external.outcome, 'success');
    assert.equal(external.lineage.rootSessionId, 'sess-main');
    assert.equal(external.lineage.rootTurn, 3);
    // Re-emitting the end event never duplicates the run.
    mounted.ctx.emit('subagent/end', { runId: 'run-external', id: 'child-external', stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: 'Duplicate end.' }] });
    await new Promise((resolve) => setTimeout(resolve, 80));
    const externals = (await rows()).filter((row) => row.runId === 'run-external');
    assert.equal(externals.length, 1);

    // Direct replay of the same raw end facts is idempotent through napi too.
    const replay = await mounted.module.govern({ action: 'record-task-run', input: {
      taskId: 'sess-direct:turn:5', parentSessionId: 'sess-direct', childSessionId: 'child-direct',
      runId: 'run-direct', provider: 'local-subagent', local: true, stopReason: 'completed',
      resultSummary: 'Direct raw run.', startedAt: '2026-12-24T10:00:00.000Z', endedAt: '2026-12-24T10:00:01.000Z',
      origin: 'local_subagent',
    } }, { actor: { principal: { id: 'owner-console', kind: 'owner-console' }, scopes: [{ kind: 'user', id: 'owner' }], isSubagent: false, roles: ['owner-console'] }, purpose: 'admin', requestId: 'direct-run' });
    assert.equal(replay.data.inserted, true);
    const replayAgain = await mounted.module.govern({ action: 'record-task-run', input: {
      taskId: 'sess-direct:turn:5', parentSessionId: 'sess-direct', childSessionId: 'child-direct',
      runId: 'run-direct', provider: 'local-subagent', local: true, stopReason: 'completed',
      resultSummary: 'A second summary must not replace the stored row.', startedAt: '2026-12-24T10:00:00.000Z', endedAt: '2026-12-24T10:00:02.000Z',
      origin: 'local_subagent',
    } }, { actor: { principal: { id: 'owner-console', kind: 'owner-console' }, scopes: [{ kind: 'user', id: 'owner' }], isSubagent: false, roles: ['owner-console'] }, purpose: 'admin', requestId: 'direct-run-replay' });
    assert.equal(replayAgain.data.inserted, false);
    assert.equal(replayAgain.data.taskExperience.id, replay.data.taskExperience.id);
    assert.equal(replayAgain.data.taskExperience.resultSummary, 'Direct raw run.');

    await mounted.fiber.dispose();
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previous;
    cleanup(home);
  }
});

test('host auto-capture honours the configured team scope and list/get/copy/transfer round-trip through napi', async () => {
  const home = makeTempHome();
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  try {
    const mounted = await mount({ captureTeamScopeId: 'team-capture-js' });
    const created = await mounted.module.policy({ action: 'space-create', input: { name: 'Capture Team JS', type: 'team', id: 'team-capture-js' } }, ownerCtx('create-capture-team'));
    assert.equal(created.space.id, 'team-capture-js');
    await mounted.module.policy({ action: 'space-grant', spaceId: 'team-capture-js', input: { principalType: 'user', principalId: 'owner', role: 'writer' } }, ownerCtx('grant-owner-writer'));
    const session = { id: 'sess-team-capture', header: { cwd: home } };
    mounted.ctx.emit('session/event', session, event(0, 'turn/start', { turn: 1 }));
    mounted.ctx.emit('session/event', session, event(1, 'user/message', userMessage('team-u1', 'Audit the team capture checklist.')));
    mounted.ctx.emit('session/event', session, event(2, 'assistant/message', assistantMessage('team-a1', 'Team capture checklist verified.')));
    mounted.ctx.emit('session/event', session, event(3, 'turn/end', { turn: 1, reason: { kind: 'completed' } }));
    const teamRows = await waitFor(async () => {
      const listed = await mounted.module.govern({ action: 'list-task-experiences', filter: { scope: 'team:team-capture-js' } }, ownerCtx('list-team-js'));
      return listed.data.total > 0 ? listed.data : undefined;
    }, 'team-scoped auto-captured experience');
    assert.equal(teamRows.total, 1);
    const captured = teamRows.items[0];
    assert.equal(captured.scope.kind, 'team');
    assert.equal(captured.scope.id, 'team-capture-js');
    assert.equal(captured.sourceKind, 'main_agent');
    assert.equal(captured.runId, 'main:sess-team-capture:turn:1');

    const got = await mounted.module.govern({ action: 'get-task-experience', id: captured.id }, ownerCtx('get-team-js'));
    assert.equal(got.data.taskExperience.id, captured.id);
    const copied = await mounted.module.govern({ action: 'copy-task-experience', id: captured.id, targetScope: { kind: 'project', id: 'proj-alpha' } }, ownerCtx('copy-team-js'));
    assert.equal(copied.data.taskExperience.scope.kind, 'project');
    assert.equal(copied.data.taskExperience.scope.id, 'proj-alpha');
    assert.equal(copied.data.taskExperience.promotion.copiedFrom, captured.id);
    assert.notEqual(copied.data.taskExperience.id, captured.id);

    const exported = await mounted.module.transfer({ action: 'export' }, ownerCtx('export-team-js'));
    const rows = exported.document.data.taskExperiences;
    assert.ok(rows.some((row) => row.id === captured.id && row.scope.type === 'team' && row.scope.id === 'team-capture-js'));
    assert.equal(exported.document.data.summary.taskExperiences, rows.length);
    const target = await NapiMemoryModule.open({ databasePath: join(home, 'imported.sqlite'), clock: mutableClock('2026-12-24T11:00:00.000Z'), ids: sequentialIds(), busyTimeoutMs: 300, readers: 2 });
    try {
      const imported = await target.transfer({ action: 'import', document: exported.document }, ownerCtx('import-team-js'));
      assert.equal(imported.imported.taskExperiences, rows.length);
      const consoleCtx = ctxFor({ principal: { id: 'owner-console', kind: 'owner-console' }, scopes: [{ kind: 'user', id: 'owner' }], isSubagent: false, roles: ['owner-console'] }, 'import-list-js');
      const listed = await target.govern({ action: 'list-task-experiences', filter: {} }, consoleCtx);
      const restored = listed.data.items.find((row) => row.id === captured.id);
      assert.ok(restored, 'imported team experience is listed');
      assert.equal(restored.scope.kind, 'team');
      assert.equal(restored.scope.id, 'team-capture-js');
      assert.equal(restored.resultSummary, 'Team capture checklist verified.');
    } finally {
      await target.close();
    }
    await mounted.fiber.dispose();
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previous;
    cleanup(home);
  }
});
