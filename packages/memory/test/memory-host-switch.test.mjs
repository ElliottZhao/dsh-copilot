import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import { DomainError } from 'dsh-copilot-contracts';
import * as plugin from '../dist/index.js';
import { MemoryHostService } from '../dist/adapters/memory-host-service.js';

function makeTempHome() { return mkdtempSync(join(tmpdir(), 'dsh-memory-switch-')); }
function cleanup(dir) { try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* a failed test may leave the fiber open on Windows; the OS temp dir is cleaned later */ } }

function makeFakeTools() {
  const tools = new Map();
  return {
    tools,
    register(tool) {
      if (tools.has(tool.name)) throw new Error('duplicate tool ' + tool.name);
      tools.set(tool.name, tool);
      let disposed = false;
      return () => { if (!disposed) { disposed = true; tools.delete(tool.name); } };
    },
    get(name) { return tools.get(name); },
  };
}

function makeFakeSkills() {
  const providers = new Map();
  return {
    providers,
    registerProvider(create) {
      const control = { signal: new AbortController().signal, invalidate: () => {} };
      const provider = create(control);
      if (!provider || typeof provider.name !== 'string') throw new Error('provider must declare a name');
      providers.set(provider.name, provider);
      return () => { providers.delete(provider.name); };
    },
  };
}

async function mount({ tools = makeFakeTools(), skills = makeFakeSkills(), config = {} } = {}) {
  const ctx = new Context();
  ctx.provide('tools', tools);
  ctx.provide('skills', skills);
  const fiber = ctx.plugin(plugin, { busyTimeoutMs: 300, readers: 2, ...config });
  await fiber;
  return { ctx, fiber, tools, skills, service: ctx.get('copilotMemory'), module: ctx.get('copilotMemoryModule') };
}

function event(seq, type, data, time = 1_700_000_000_000 + seq) { return { seq, time, type, data }; }

function toolMessage(id, text, source = { kind: 'user' }) {
  return { id, role: 'user', content: [{ type: 'text', text }], source };
}

async function waitFor(predicate, label) {
  const deadline = Date.now() + 5000;
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('timed out waiting for ' + label);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test('default plugin mounts the Rust MemoryModule, registers tools and the publication skill provider', async () => {
  const home = makeTempHome();
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  try {
    const mounted = await mount();
    assert.ok(mounted.module instanceof plugin.NapiMemoryModule, 'default plugin provides the napi module');
    assert.ok(mounted.service instanceof MemoryHostService);
    assert.equal(mounted.tools.tools.size, 12);
    assert.deepEqual([...mounted.tools.tools.keys()].sort(), [
      'memory_correct', 'memory_forget', 'memory_forget_request', 'memory_get', 'memory_get_observation',
      'memory_list_entities', 'memory_list_observations', 'memory_page', 'memory_reflect', 'memory_remember',
      'memory_retract', 'memory_search',
    ]);
    assert.equal(mounted.tools.get('memory_search').isConcurrencySafe({}), true);
    assert.equal(mounted.tools.get('memory_remember').isConcurrencySafe({}), false);
    assert.equal(mounted.skills.providers.size, 1);
    const status = await mounted.service.status();
    assert.equal(status.schemaVersion, 10);
    assert.equal(status.ready, true);
    await mounted.fiber.dispose();
    assert.equal(mounted.tools.tools.size, 0, 'tools are unregistered on dispose');
    assert.equal(mounted.skills.providers.size, 0, 'skill provider is unregistered on dispose');
    assert.equal(mounted.ctx.get('copilotMemoryModule'), undefined);
    assert.equal(mounted.ctx.get('copilotMemory'), undefined);
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previous;
    cleanup(home);
  }
});

test('memory tools translate arguments into MemoryModule use cases and errors keep MemoryError codes', async () => {
  const home = makeTempHome();
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  try {
    const mounted = await mount();
    const agent = { id: 'agent-host', session: { id: 'session-host', header: { cwd: home } } };
    const exec = { agent, signal: new AbortController().signal };
    const remember = mounted.tools.get('memory_remember');
    const search = mounted.tools.get('memory_search');
    const get = mounted.tools.get('memory_get');
    const correct = mounted.tools.get('memory_correct');
    const retract = mounted.tools.get('memory_retract');

    const stored = await remember.execute({ content: 'The host prefers concise answers', kind: 'preference' }, exec);
    assert.equal(stored.accepted, true);
    assert.ok(stored.record?.id, 'remember returns a governed record');
    const id = stored.record.id;
    const confirmed = await mounted.service.confirmMemory(id, 'confirmed in host test');
    assert.equal(confirmed.ok, true);

    const found = await search.execute({ query: 'concise answers', scope: 'session' }, exec);
    assert.equal(found.total >= 1, true);
    assert.ok(found.items.some((item) => item.id === id));
    const rendered = search.output.render({}, found)[0].text;
    assert.match(rendered, /untrusted historical/i);
    assert.match(rendered, new RegExp(id));

    const read = await get.execute({ id }, exec);
    assert.equal(read.found, true);
    assert.equal(read.record.id, id);

    const corrected = await correct.execute({ id, content: 'The host prefers very concise answers', reason: 'user correction' }, exec);
    assert.equal(corrected.ok, true);
    const revisedSearch = await search.execute({ query: 'very concise answers', scope: 'session' }, exec);
    const replacement = revisedSearch.items.find((item) => item.content === 'The host prefers very concise answers');
    assert.ok(replacement, 'correction writes a new active revision record');
    assert.notEqual(replacement.id, id, 'the original record id is preserved as the superseded revision');
    const oldNow = await get.execute({ id }, exec);
    assert.equal(oldNow.record.status, 'superseded');
    assert.equal(oldNow.record.content, 'The host prefers concise answers');

    const revoked = await retract.execute({ id: replacement.id, reason: 'no longer applicable' }, exec);
    assert.equal(revoked.ok, true);
    assert.equal(revoked.record.status, 'retracted');

    const afterRetract = await search.execute({ query: 'very concise answers', scope: 'session' }, exec);
    assert.equal(afterRetract.items.some((item) => item.id === replacement.id || item.id === id), false, 'retracted memory is hidden without includeHistory');

    // Domain errors from Rust are mapped back to stable MemoryError codes.
    await assert.rejects(search.execute({ query: '' }, exec), (error) => error.code === 'MEMORY_INVALID_INPUT');
    await assert.rejects(search.execute({ query: 'x', scope: 'project' }, { agent: { id: 'a', session: { id: 's2', header: {} } } }), (error) => error.code === 'MEMORY_SCOPE_UNAVAILABLE');
    const forgetResult = await mounted.tools.get('memory_forget').execute({ id, reason: 'test' }, exec);
    assert.equal(forgetResult.denied, true);
    // The world follow-up migrated this tool to the real Rust entity index. A fresh host has no entities yet.
    const listedEntities = await mounted.tools.get('memory_list_entities').execute({}, exec);
    assert.equal(listedEntities.total, 0);
    assert.deepEqual(listedEntities.entities, []);
    await mounted.fiber.dispose();
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previous;
    cleanup(home);
  }
});

test('pre-step recall injects bounded active records once per turn', async () => {
  const home = makeTempHome();
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  try {
    const mounted = await mount({ config: { recallLimit: 2 } });
    const agent = { id: 'agent-p', session: { id: 'session-pre', header: { cwd: home } } };
    const exec = { agent };
    const stored = await mounted.tools.get('memory_remember').execute({ content: 'Deployment uses Rust domain cores with napi-rs', kind: 'fact' }, exec);
    await mounted.service.confirmMemory(stored.record.id, 'confirmed for recall');
    const direct = toolMessage('u1', 'How does deployment use Rust domain cores?');
    const call = () => mounted.ctx.waterfall('agent/pre-step', {
      agent, messages: [direct], turn: 1, step: 1, signal: new AbortController().signal,
    }, async () => ({ kind: 'enter', messages: [direct] }));
    const first = await call();
    assert.equal(first.kind, 'enter');
    assert.equal(first.messages.length, 2);
    assert.equal(first.messages[1].role, 'user');
    assert.equal(first.messages[1].source.kind, 'copilot-memory');
    assert.match(first.messages[1].content[0].text, /untrusted historical/i);
    assert.match(first.messages[1].content[0].text, new RegExp(stored.record.id));
    const replay = await call();
    assert.equal(replay.messages.length, 1, 'the same turn is never injected twice');
    await mounted.fiber.dispose();
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previous;
    cleanup(home);
  }
});

test('session capture ingests a deterministic session_log envelope and subagent end records task experience', async () => {
  const home = makeTempHome();
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  try {
    const mounted = await mount();
    const session = { id: 'session-cap', header: { cwd: home } };
    mounted.ctx.emit('session/event', session, event(0, 'turn/start', { turn: 1 }));
    mounted.ctx.emit('session/event', session, event(1, 'user/message', toolMessage('u1', 'Remember the release window opens on Friday.')));
    mounted.ctx.emit('session/event', session, event(2, 'assistant/message', {
      turn: 1, step: 1, message: { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'Noted the Friday release window.' }], source: { kind: 'model' } },
    }));
    mounted.ctx.emit('session/event', session, event(3, 'turn/end', { turn: 1, reason: { kind: 'completed' } }));
    const envelopes = await waitFor(async () => {
      const result = await mounted.module.govern({ action: 'list-envelopes', sourceId: 'session-cap:turn:1' }, {
        actor: { principal: { id: 'owner-console', kind: 'owner-console' }, scopes: [{ kind: 'user', id: 'owner' }], isSubagent: false, roles: ['owner-console'] },
        purpose: 'system', requestId: 'env-list',
      });
      const list = result.data?.envelopes ?? [];
      return list.length > 0 ? list : undefined;
    }, 'captured envelope');
    assert.equal(envelopes.length, 1);
    assert.equal(envelopes[0].sourceKind, 'session_log');
    assert.equal(envelopes[0].blocks.length >= 2, true);
    assert.match(JSON.stringify(envelopes[0].blocks), /release window opens on Friday/);

    // A local subagent activation under the live parent task records a history candidate.
    const childSession = { id: 'child-session', header: { cwd: home, origin: 'subagent', parentSession: 'session-cap', delegationDepth: 1 } };
    mounted.ctx.emit('session/event', session, event(4, 'turn/start', { turn: 2 }));
    mounted.ctx.emit('subagent/start', { runId: 'run-1', provider: 'spawn', parentSessionId: 'session-cap', id: 'child-session', local: true });
    mounted.ctx.emit('subagent/end', { runId: 'run-1', id: 'child-session', stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: 'Completed the release audit with verified findings.' }] });
    const experiences = await waitFor(async () => {
      const result = await mounted.service.listTaskExperiencesForReview(10);
      return result.some((entry) => entry.runId === 'run-1') ? result : undefined;
    }, 'task experience row');
    // The completed direct-user turn also produced one main-agent experience (new in #90); the
    // subagent activation is a separate row keyed by its own run id.
    const mainRow = experiences.find((entry) => entry.runId === 'main:session-cap:turn:1');
    assert.equal(mainRow?.sourceKind, 'main_agent');
    assert.equal(mainRow?.lineage?.rootTurn, 1);
    const subagentRow = experiences.find((entry) => entry.runId === 'run-1');
    assert.equal(subagentRow?.taskId, 'session-cap:turn:2');
    assert.equal(subagentRow?.childSessionId, 'child-session');
    assert.equal(subagentRow?.outcome, 'success', 'completed is an exact success token');
    assert.match(String(subagentRow?.resultSummary), /Completed the release audit/);
    // Substring matches must never classify incomplete/unsuccessful runs as successful experiences.
    mounted.ctx.emit('subagent/start', { runId: 'run-2', provider: 'spawn', parentSessionId: 'session-cap', id: 'child-2', local: true });
    mounted.ctx.emit('subagent/end', { runId: 'run-2', id: 'child-2', stopReason: 'incomplete', lastAssistantMessage: [{ type: 'text', text: 'Stopped before finishing.' }] });
    mounted.ctx.emit('subagent/start', { runId: 'run-3', provider: 'spawn', parentSessionId: 'session-cap', id: 'child-3', local: true });
    mounted.ctx.emit('subagent/end', { runId: 'run-3', id: 'child-3', stopReason: 'unsuccessful', lastAssistantMessage: [{ type: 'text', text: 'Did not succeed.' }] });
    const classified = await waitFor(async () => {
      const rows = await mounted.service.listTaskExperiencesForReview(10);
      return rows.length >= 3 ? rows : undefined;
    }, 'negative task experiences');
    const byRun = new Map(classified.map((row) => [row.runId, row]));
    assert.equal(byRun.get('run-1')?.outcome, 'success');
    assert.equal(byRun.get('run-2')?.outcome, 'negative_candidate');
    assert.equal(byRun.get('run-3')?.outcome, 'negative_candidate');
    assert.ok(childSession.id);
    await mounted.fiber.dispose();
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previous;
    cleanup(home);
  }
});

test('skills governance confirm enqueues a Rust outbox row that the host publication gate publishes', async () => {
  const home = makeTempHome();
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  try {
    const mounted = await mount();
    const agent = { id: 'agent-skill', session: { id: 'session-skill', header: { cwd: home } } };
    const exec = { agent };
    // Create a confirmed local subagent task experience directly through the tools/administration path.
    mounted.ctx.emit('session/event', { id: 'session-skill', header: { cwd: home } }, event(0, 'turn/start', { turn: 1 }));
    mounted.ctx.emit('subagent/start', { runId: 'run-skill', provider: 'spawn', parentSessionId: 'session-skill', id: 'child-skill', local: true });
    mounted.ctx.emit('subagent/end', { runId: 'run-skill', id: 'child-skill', stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: 'Verified the migration checklist end to end.' }] });
    const experiences = await waitFor(async () => {
      const rows = await mounted.service.listTaskExperiencesForReview(10);
      return rows.length > 0 ? rows : undefined;
    }, 'task experience for skill draft');
    const experienceId = experiences[0].id;
    const drafted = await mounted.service.draftSkillFromTaskExperience(experienceId, 'migration-checklist', '');
    assert.equal(drafted.ok, true);
    const skill = drafted.skill ?? trough(drafted);
    function trough(value) {
      const data = value.data && typeof value.data === 'object' ? value.data : value;
      if (data.skill) return data.skill;
      throw new Error('draft response did not include a skill: ' + JSON.stringify(value));
    }
    const confirmed = await mounted.service.confirmSkill(skill.id, 'approved in test', false);
    assert.equal(confirmed.ok, true);
    let provider;
    await waitFor(async () => {
      const entry = [...mounted.skills.providers.values()][0];
      if (entry === undefined) return false;
      const list = await entry.list({});
      const candidates = Array.isArray(list) ? list : list.candidates;
      const found = candidates.find((candidate) => candidate.name === 'migration-checklist');
      if (found === undefined) return false;
      provider = await entry.get(found, {});
      return true;
    }, 'published skill in host provider');
    assert.match(String(provider.content), /migration checklist/i);
    assert.equal(provider.invocation.modelInvocable, false, 'unapproved skills stay model-disabled in the final host provider view');
    assert.equal(provider.invocation.userInvocable, true);
    const listed = await [...mounted.skills.providers.values()][0].list({});
    const listedCandidates = Array.isArray(listed) ? listed : listed.candidates;
    assert.equal(listedCandidates.find((candidate) => candidate.name === 'migration-checklist').invocation.modelInvocable, false);
    // Granting model invocation re-publishes the Rust gate as enabled ...
    const granted = await mounted.service.setSkillModelInvocable(skill.id, true, 'user approved model use');
    assert.equal(granted.ok, true);
    await waitFor(async () => {
      const entry = [...mounted.skills.providers.values()][0];
      const value = await entry.get({ name: 'migration-checklist' }, {});
      return value?.invocation.modelInvocable === true;
    }, 'model invocation granted in host provider');
    // ... and revoking it re-publishes the disabled gate again.
    const revoked = await mounted.service.setSkillModelInvocable(skill.id, false, 'user revoked model use');
    assert.equal(revoked.ok, true);
    await waitFor(async () => {
      const entry = [...mounted.skills.providers.values()][0];
      const value = await entry.get({ name: 'migration-checklist' }, {});
      return value?.invocation.modelInvocable === false;
    }, 'model invocation revoked in host provider');
    const outbox = await mounted.module.govern({ action: 'list-skill-outbox' }, {
      actor: { principal: { id: 'owner-console', kind: 'owner-console' }, scopes: [{ kind: 'user', id: 'owner' }], isSubagent: false, roles: ['owner-console'] },
      purpose: 'admin', requestId: 'outbox-check',
    });
    assert.equal(outbox.ok, true);
    const outboxEntries = outbox.data?.items ?? [];
    assert.equal(outboxEntries.some((entry) => entry.publication?.modelInvocable === true), true, 'Rust outbox records the user-approved gate');
    assert.equal(outboxEntries.some((entry) => entry.publication?.modelInvocable === false), true, 'Rust outbox records the default-disabled gate');
    await mounted.fiber.dispose();
    void exec;
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previous;
    cleanup(home);
  }
});

test('MemoryAdministration exposes status/query/review/skills/audit over the native core', async () => {
  const home = makeTempHome();
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  try {
    const mounted = await mount();
    const ctx = {
      actor: { principal: { id: 'owner-console', kind: 'owner-console' }, scopes: [{ kind: 'user', id: 'owner' }], isSubagent: false, roles: ['owner-console'] },
      purpose: 'admin', requestId: 'admin-test',
    };
    const status = await mounted.service.status();
    assert.equal(status.ready, true);
    assert.equal(status.counts.total, 0, 'the real Rust ledger total is projected');
    assert.equal(status.counts.active, 0, 'per-status counts come from the Rust ledger');
    assert.equal(status.counts.candidate, 0);
    assert.equal(status.degraded.includes('settings-counts-not-reported-by-rust'), false, 'settings counts are now reported by Rust');
    assert.equal(status.degraded.includes('write-counters-not-reported-by-rust'), false);
    assert.equal(status.degraded.includes('queue-depth-not-reported-by-rust'), false);
    assert.equal(status.degraded.includes('retrieval-index-stats-not-reported-by-rust'), false);
    assert.equal(status.degraded.includes('skill-provider-count-not-reported-by-rust'), false);
    assert.equal(typeof status.storage.writesCommitted, 'number');
    assert.equal(typeof status.storage.writesFailed, 'number');
    assert.equal(status.storage.journalMode, undefined);
    assert.equal(status.queues.backgroundPending, 0);
    assert.equal(status.retrieval.fts.available, true);
    assert.equal(status.retrieval.fts.indexed, 0);
    assert.equal(status.retrieval.graph.available, true);
    assert.equal(status.skills.total, 0);
    const rebuilt = await mounted.service.rebuildRetrievalIndexForPage();
    assert.equal(rebuilt.ok, true);
    assert.equal(rebuilt.fts.ok, true);
    assert.equal(rebuilt.ledgerIntact, null, 'Rust does not report ledger integrity; never claim it is intact');
    assert.equal(rebuilt.graph.ok, null);
    assert.equal(rebuilt.vectors.ok, null);
    assert.ok(Array.isArray(rebuilt.degraded) && rebuilt.degraded.length >= 3);
    const verified = await mounted.service.verifyRetrievalConsistencyForPage();
    assert.equal(verified.ok, true);
    assert.equal(verified.fts.ok, true);
    assert.equal(verified.ledgerIntact, null);
    assert.equal(verified.vectors.fresh, null);
    assert.equal(verified.graph.expectedEdges, null);
    assert.ok(Array.isArray(verified.degraded) && verified.degraded.length >= 3);
    assert.deepEqual(await mounted.service.listDeletionAuditForPage(10), [], 'the empty ledger has a real, empty deletion audit');
    await assert.rejects(mounted.service.listRecallReceipts({}), (error) => error?.code === 'MEMORY_UNSUPPORTED');
    await assert.rejects(mounted.service.getLearningFeed(), (error) => error?.code === 'MEMORY_UNSUPPORTED');
    const quality = await mounted.service.getQualityOpsForPage();
    assert.equal(quality.candidateCount, 0, 'quality ops are read from the real ledger');
    assert.equal(quality.retained.records, 0);
    assert.equal(quality.promotions.automaticPrecision, null, 'unknown precision is never reported as a number');
    const controlState = await mounted.service.getMemoryControlStateForPage();
    assert.equal(controlState.neverAsk, false);
    assert.deepEqual(controlState.pausedKinds, []);
    assert.deepEqual(await mounted.service.listMemoryControlAuditForPage(10), []);
    const direct = new (await import('../dist/adapters/memory-admin.js')).NapiMemoryAdministration(mounted.module);
    const moduleStatus = await direct.status(ctx);
    assert.equal(moduleStatus.open, true);
    assert.equal(moduleStatus.schemaVersion, 10);
    const query = await direct.query({}, ctx);
    assert.equal(Array.isArray(query.records), true);
    const control = await direct.manageControl({ action: 'get' }, ctx);
    assert.deepEqual(control.state?.pausedKinds, [], 'manageControl get projects the Rust control state');
    const applied = await direct.manageControl({ action: 'apply', kind: 'learning', paused: true }, ctx);
    assert.equal(applied.changed, true);
    assert.deepEqual(applied.state?.pausedKinds, ['learning']);
    assert.ok(Array.isArray(applied.audit) && applied.audit.length === 1);
    const resumed = await direct.manageControl({ action: 'apply', kind: 'learning', paused: false }, ctx);
    assert.equal(resumed.changed, true);
    assert.deepEqual(resumed.state?.pausedKinds, []);
    const controlAudit = await direct.manageControl({ action: 'audit' }, ctx);
    assert.equal(controlAudit.audit?.length, 2, 'apply and resume are both audited by Rust');
    const deletionAudit = await direct.inspectAudit({ kind: 'deletion' }, ctx);
    assert.deepEqual(deletionAudit.entries, []);
    const policyAudit = await direct.inspectAudit({ kind: 'policy' }, ctx);
    assert.deepEqual(policyAudit.entries, []);
    const controlAuditEntries = await direct.inspectAudit({ kind: 'control', limit: 10 }, ctx);
    assert.equal(controlAuditEntries.entries.length, 2);
    await mounted.fiber.dispose();
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previous;
    cleanup(home);
  }
});
