import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import * as plugin from '../dist/index.js';
import { MemoryHostService } from '../dist/adapters/memory-host-service.js';

function makeTempHome() { return mkdtempSync(join(tmpdir(), 'dsh-memory-derived-')); }
function cleanup(dir) { try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* OS temp cleanup */ } }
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
async function mount() {
  const ctx = new Context();
  const tools = makeFakeTools();
  const skills = makeFakeSkills();
  ctx.provide('tools', tools);
  ctx.provide('skills', skills);
  const fiber = ctx.plugin(plugin, { busyTimeoutMs: 300, readers: 2 });
  await fiber;
  return { ctx, fiber, tools, service: ctx.get('copilotMemory'), module: ctx.get('copilotMemoryModule') };
}
function sessionAgent(sessionId, home) {
  return { id: 'agent-' + sessionId, session: { id: sessionId, header: { cwd: home } } };
}
function actorCtx(sessionId, requestId) {
  return {
    actor: {
      principal: { id: 'owner', kind: 'owner' },
      scopes: [{ kind: 'user', id: 'owner' }, { kind: 'session', id: sessionId }],
      isSubagent: false,
      roles: ['owner'],
    },
    purpose: 'tool',
    requestId,
  };
}
function envelopeRequest(sessionId, turn, content) {
  return {
    action: 'envelope',
    envelope: {
      sourceKind: 'session_log',
      sourceId: sessionId + ':turn:' + turn,
      sourceLocator: 'session://' + sessionId + '/events/' + turn,
      recordedAt: '2026-12-23T10:00:0' + turn + '.000Z',
      occurredAt: '2026-12-23T10:00:00.000Z',
      scope: { kind: 'session', id: sessionId },
      blocks: [{ ordinal: 0, content, locator: 'message:' + turn }],
    },
  };
}

test('memory_reflect returns a real, cited, bounded and idempotent Rust reflection episode', async () => {
  const home = makeTempHome();
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  try {
    const mounted = await mount();
    assert.ok(mounted.module instanceof plugin.NapiMemoryModule);
    assert.ok(mounted.service instanceof MemoryHostService);
    const sessionId = 'session-reflect';
    const exec = { agent: sessionAgent(sessionId, home), signal: new AbortController().signal };
    const stored = await mounted.tools.get('memory_remember').execute(
      { content: 'KESTREL deployment uses Rust domain cores.', kind: 'fact' }, exec,
    );
    assert.equal(stored.accepted, true);
    const confirmed = await mounted.service.confirmMemory(stored.record.id, 'confirmed for reflection');
    assert.equal(confirmed.ok, true);

    const reflect = mounted.tools.get('memory_reflect');
    assert.equal(reflect.isConcurrencySafe({}), true);
    const result = await reflect.execute({ query: 'KESTREL deployment Rust', budget: 'low' }, exec);
    assert.equal(result.status, 'completed');
    assert.equal(result.mode, 'explicit');
    assert.equal(result.trigger, 'explicit');
    assert.equal(result.derived, true);
    assert.equal(result.evidence, false);
    assert.equal(result.active, false);
    assert.match(result.notice, /untrusted historical material/i);
    assert.match(result.episodeId, /^reflect_/);
    assert.deepEqual(result.scope, { kind: 'session', id: sessionId });
    assert.equal(result.citations.some((citation) => citation.memoryId === stored.record.id), true, 'the active memory is cited by its real record id');
    assert.ok(result.citations.length >= 1 && result.citations.length <= 2, 'low budget caps citations at two memories');
    for (const citation of result.citations) {
      assert.equal(citation.versionId, citation.memoryId);
      assert.match(citation.evidenceId, /^evidence_/);
    }
    assert.match(result.synthesis, /KESTREL/);
    assert.match(result.synthesis, new RegExp(stored.record.id));
    assert.ok(result.synthesis.length > 0 && [...result.synthesis].length <= 480);
    assert.equal(result.budgetUsed.level, 'low');
    assert.equal(result.budgetUsed.maxMemories, 2);
    assert.equal(result.budgetUsed.maxChars, 480);
    assert.equal(result.budgetUsed.usedChars, [...result.synthesis].length);
    assert.equal(result.budgetUsed.llmCalls, 0);
    assert.equal(result.budgetUsed.outcome, 'skipped');
    assert.equal(result.degraded.includes('llm-runtime-unavailable'), true);
    assert.equal(result.uncertainties.some((line) => /Deterministic local recall fallback/.test(line)), true);
    // Round 4 W1: the reflection exposure is now recorded as a real Rust recall receipt.
    assert.match(result.recallEventId, /^recall_/);
    const rendered = reflect.output.render({}, result)[0].text;
    assert.match(rendered, /untrusted historical/i);
    assert.match(rendered, /citations:/);
    assert.match(rendered, new RegExp(result.episodeId));

    const replay = await reflect.execute({ query: 'KESTREL deployment Rust', budget: 'low' }, exec);
    assert.equal(replay.recallEventId !== null && replay.recallEventId !== result.recallEventId, true, 'each reflection exposure records its own receipt');
    assert.equal(replay.episodeId, result.episodeId);
    assert.equal(replay.createdAt, result.createdAt);
    assert.equal(replay.synthesis, result.synthesis);
    assert.deepEqual(replay.citations, result.citations, 'replaying the same question reads the persisted episode citations');
    const exportedAfterReflect = await mounted.module.transfer({ action: 'export' }, actorCtx(sessionId, 'export-after-reflect'));
    assert.equal(exportedAfterReflect.document.data.commitments.length, 1, 'reflection never writes another commitment');
    const reread = await mounted.tools.get('memory_get').execute({ id: stored.record.id }, exec);
    assert.equal(reread.record.status, 'active');

    await assert.rejects(reflect.execute({ query: '' }, exec), (error) => error.code === 'MEMORY_INVALID_INPUT');
    await assert.rejects(reflect.execute({ query: 'x', budget: 'huge' }, exec), (error) => error.code === 'MEMORY_INVALID_INPUT');
    const outsider = { agent: sessionAgent('session-other', home), signal: new AbortController().signal };
    await assert.rejects(reflect.execute({ query: 'KESTREL', scope: 'project' }, outsider), (error) => error.code === 'MEMORY_SCOPE_UNAVAILABLE');
    const isolated = await reflect.execute({ query: 'KESTREL deployment' }, outsider);
    assert.deepEqual(isolated.citations, [], 'a different session cannot cite the first session memory');
    assert.equal(isolated.budgetUsed.outcome, 'degraded');
    await mounted.fiber.dispose();
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previous;
    cleanup(home);
  }
});

test('observations and pages are backed by the Rust derived core through real tools', async () => {
  const home = makeTempHome();
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  try {
    const mounted = await mount();
    const sessionId = 'session-derived';
    const exec = { agent: sessionAgent(sessionId, home), signal: new AbortController().signal };
    const outsider = { agent: sessionAgent('session-outsider', home), signal: new AbortController().signal };
    const scope = { kind: 'session', id: sessionId };
    const content = 'Derived observation from two captured turns.';
    const first = await mounted.module.ingest(envelopeRequest(sessionId, 1, content), actorCtx(sessionId, 'ingest-1'));
    const second = await mounted.module.ingest(envelopeRequest(sessionId, 2, content), actorCtx(sessionId, 'ingest-2'));
    assert.match(first.evidenceIds[0], /^evidence_/);
    assert.notEqual(first.evidenceIds[0], second.evidenceIds[0]);

    const observation = await mounted.module.recordObservation({
      statement: content,
      evidenceIds: [first.evidenceIds[0], second.evidenceIds[0]],
      quoteRefs: [{ evidenceId: first.evidenceIds[0], quote: content }],
      scope,
      taskId: 'task-derived',
    }, actorCtx(sessionId, 'record-observation'));
    assert.match(observation.id, /^obs_/);
    assert.equal(observation.supportCountDistinct, 2);
    assert.equal(observation.independentSourceCount, 2);
    assert.equal(observation.quoteRefs.length, 1);
    assert.equal(observation.stale, false);
    assert.equal(observation.derived, true);

    // recordObservation output has no tool; values persist through the ledger and are read by the real model tools.
    const listTool = mounted.tools.get('memory_list_observations');
    const listed = await listTool.execute({ scope: 'session' }, exec);
    assert.equal(listed.total, 1);
    assert.equal(listed.observations[0].id, observation.id);
    assert.equal(listed.derived && !listed.active && !listed.evidence, true);
    assert.match(listed.recallEventId, /^recall_/, 'observation listing records a real Rust recall receipt');
    const listRendered = listTool.output.render({}, listed)[0].text;
    assert.match(listRendered, /derived, rebuildable summaries/i);
    assert.match(listRendered, /support 2/);
    const hidden = await listTool.execute({ scope: 'session' }, outsider);
    assert.equal(hidden.total, 0, 'session observations are not visible from another session');

    const getTool = mounted.tools.get('memory_get_observation');
    const got = await getTool.execute({ id: observation.id }, exec);
    assert.equal(got.found, true);
    assert.equal(got.observation.id, observation.id);
    assert.equal(got.observation.taskId, 'task-derived');
    assert.equal(got.observation.quoteRefs[0].locator, null);
    assert.match(getTool.output.render({}, got)[0].text, /support 2/);
    const missing = await getTool.execute({ id: 'obs_missing' }, exec);
    assert.equal(missing.found, false);
    assert.equal(missing.observation, null);
    const outsiderGet = await getTool.execute({ id: observation.id }, outsider);
    assert.equal(outsiderGet.found, false, 'get observation enforces the same scope boundary');
    await assert.rejects(getTool.execute({ id: '' }, exec), (error) => error.code === 'MEMORY_INVALID_INPUT');
    await assert.rejects(listTool.execute({ limit: 101 }, exec), (error) => error.code === 'MEMORY_INVALID_INPUT');

    const rebuilt = await mounted.module.rebuildObservations({ scope, derive: true }, actorCtx(sessionId, 'rebuild-observations'));
    assert.equal(rebuilt.derived, 1, 'the duplicate evidence content_hash group derives/merges one observation');
    assert.equal(rebuilt.scanned, 1);
    const afterRebuild = await listTool.execute({ scope: 'session' }, exec);
    assert.equal(afterRebuild.total, 1);
    assert.equal(afterRebuild.observations[0].id, observation.id);
    assert.equal(afterRebuild.observations[0].quoteRefs.length, 2, 'derived quotes merge into the existing same-statement observation without duplicating an exact quote');

    // Pages: create a page citing a real active memory, edit it and query it through the model tool.
    const stored = await mounted.tools.get('memory_remember').execute(
      { content: 'KESTREL deployment uses Rust domain cores.', kind: 'fact' }, exec,
    );
    const memoryId = stored.record.id;
    await mounted.service.confirmMemory(memoryId, 'confirmed for page citation');
    const page = await mounted.module.createPage({
      name: 'KESTREL deployment notes',
      question: 'How do we deploy?',
      content: 'KESTREL deployment uses Rust domain cores.',
      citations: [{ memoryId, versionId: memoryId }],
      scope,
    }, actorCtx(sessionId, 'create-page'));
    assert.match(page.id, /^page_/);
    assert.equal(page.version, 1);
    assert.equal(page.userEdited, false);
    assert.equal(page.citations.length, 1);
    assert.equal(page.editHistory.length, 1);
    assert.equal(page.editHistory[0].source, 'generated');

    const pageTool = mounted.tools.get('memory_page');
    const queried = await pageTool.execute({ query: 'KESTREL deployment', limit: 5 }, exec);
    assert.equal(queried.total, 1);
    assert.equal(queried.pages[0].id, page.id);
    assert.match(queried.markdown, /^# Memory pages \(derived mental models\)/);
    assert.match(queried.markdown, /## KESTREL deployment notes/);
    assert.match(queried.markdown, new RegExp('Citations: \\[' + memoryId + '@' + memoryId + '\\]'));
    assert.equal(pageTool.output.render({}, queried)[0].text, queried.markdown);
    const empty = await pageTool.execute({ query: 'zzzz unmatched' }, exec);
    assert.equal(empty.total, 0);
    assert.match(pageTool.output.render({}, empty)[0].text, /No derived page matched/);
    const outsiderPage = await pageTool.execute({ query: 'KESTREL deployment' }, outsider);
    assert.equal(outsiderPage.total, 0, 'pages are scoped to authorized sessions');
    await assert.rejects(pageTool.execute({ scope: 'project' }, exec), (error) => error.code === 'MEMORY_SCOPE_UNAVAILABLE');
    await assert.rejects(pageTool.execute({ limit: 21 }, exec), (error) => error.code === 'MEMORY_INVALID_INPUT');

    const edited = await mounted.module.editPage({
      pageId: page.id,
      content: 'KESTREL deployment uses Rust domain cores; revised after review.',
      note: 'owner review',
    }, actorCtx(sessionId, 'edit-page'));
    assert.equal(edited.version, 2);
    assert.equal(edited.userEdited, true);
    assert.equal(edited.generatedBy, 'user');
    assert.equal(edited.editHistory.length, 2);
    assert.equal(edited.editHistory[1].source, 'user');
    assert.equal(edited.editHistory[1].note, 'owner review');
    const requery = await pageTool.execute({ query: 'KESTREL deployment' }, exec);
    assert.equal(requery.pages[0].version, 2);
    assert.match(requery.pages[0].content, /revised after review/);
    assert.match(requery.markdown, /revised after review/);

    const duplicate = await mounted.module.createPage({ name: 'KESTREL deployment notes', scope }, actorCtx(sessionId, 'duplicate-page')).then(
      () => { throw new Error('duplicate page name must be rejected'); },
      (error) => error,
    );
    assert.equal(duplicate.code, 'MEMORY_INVALID_INPUT');
    const badCitation = await mounted.module.createPage({
      name: 'Broken citation', scope,
      citations: [{ memoryId: 'missing', versionId: 'missing' }],
    }, actorCtx(sessionId, 'bad-citation-page')).then(
      () => { throw new Error('missing citation must be rejected'); },
      (error) => error,
    );
    assert.equal(badCitation.code, 'MEMORY_INVALID_INPUT');

    const persistedObservations = await mounted.module.listObservations({ scope, includeStale: true }, actorCtx(sessionId, 'list-observations-after'));
    assert.equal(persistedObservations.total, 1, 'the observation is persisted exactly once');
    assert.equal(persistedObservations.observations[0].id, observation.id);
    const persistedPages = await mounted.module.queryPages({ scope, limit: 20, markdown: true }, actorCtx(sessionId, 'query-pages-after'));
    assert.equal(persistedPages.total, 1, 'the page is persisted exactly once');
    assert.equal(persistedPages.pages[0].id, page.id);
    assert.equal(persistedPages.pages[0].editHistory.length, 2, 'the generated and user revisions persist as public edit history');
    await mounted.fiber.dispose();
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previous;
    cleanup(home);
  }
});
