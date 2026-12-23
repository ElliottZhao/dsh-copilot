import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertSupportedJsonSchema, validateJsonSchemaValue } from '@deepseek-ai/dsh-tools';
import { MemoryLedger } from '../dist/ledger.js';
import { MemoryService } from '../dist/service.js';
import { resolveMemoryConfig } from '../dist/contracts.js';
import {
  cleanupHome, makeFakeCredentials, makeFakeSkills, makeFakeTools, makeTempHome, mountMemory, withEnv, hostCaller } from '../test-support/harness.mjs';

const caller = hostCaller({ userId: 'owner', sessionId: 's1', projectId: 'p1', taskId: 'task-1' });
const other = hostCaller({ userId: 'other', sessionId: 's-other', projectId: 'p-other', taskId: 'task-other' });

async function mountDerived({ config = {}, extraServices = {} } = {}) {
  const home = makeTempHome();
  const restore = withEnv(home);
  const tools = makeFakeTools();
  const mounted = await mountMemory({
    config: { embeddingEnabled: false, rerankEnabled: false, externalInference: false, captureEnabled: false, ...config },
    tools, skills: makeFakeSkills(), credentials: makeFakeCredentials(), extraServices,
  });
  return { home, restore, tools, ...mounted };
}

async function ingest(h, content, sourceId = 'src-a') {
  const result = await h.service.ingestEnvelope({
    schemaVersion: 1, sourceKind: 'local_file', sourceId, sourceLocator: '/workspace/spec.md',
    sourceTrust: 'host_verified', scope: 'task',
    chunks: [{ content, locator: '/workspace/spec.md#L1', language: 'en' }],
  }, caller);
  assert.equal(result.ok, true, JSON.stringify(result));
  return { evidenceId: result.envelope.evidenceIds[0], envelopeId: result.envelope.id };
}

async function seedActive(service, content, kind = 'fact') {
  const candidate = await service.rememberCandidate({ kind, content, scope: 'user' }, hostCaller({ userId: 'owner' }));
  assert.equal(candidate.accepted, true);
  const confirmed = await service.confirm(candidate.record.id, 'confirmed for derived test', hostCaller({ userId: 'owner' }), 'user');
  assert.equal(confirmed.ok, true);
  return candidate.record;
}

function assertToolOutputConforms(tool, value) {
  assert.doesNotThrow(() => assertSupportedJsonSchema(tool.output.schema), tool.name + ' output schema must be supported');
  assert.deepEqual(validateJsonSchemaValue(tool.output.schema, value, 'value'), [], tool.name + ' output must conform to its declared schema');
}

test('observations are derived from raw evidence only, distinct-count dedupe, rebuild is idempotent and never a promo/credit source', async () => {
  const h = await mountDerived();
  try {
    const statement = 'Deploy scripts use pnpm workspaces.';
    const a = await ingest(h, statement, 'src-a');
    const b = await ingest(h, statement + ' Extra context.', 'src-b');
    const c = await ingest(h, 'Unrelated contradicting note.', 'src-c');
    assert.ok(h.service.listConsolidationJobs({ kind: 'page_refresh' }).some((job) => job.jobKey.startsWith('page_refresh:evidence_changed:')), 'a successful evidence-changing ingest schedules a page_refresh');
    assert.ok(h.service.listConsolidationJobs({ kind: 'observation_refresh' }).some((job) => job.jobKey.startsWith('observation_refresh:evidence_changed:')), 'a successful evidence-changing ingest schedules an observation_refresh');
    const obs = h.service.recordObservation({
      statement: 'OBS_MARKER Deploy uses pnpm workspaces',
      evidenceIds: [a.evidenceId, a.evidenceId, b.evidenceId],
      quoteRefs: [{ evidenceId: a.evidenceId, quote: statement }],
      contradictionEvidenceIds: [c.evidenceId],
      scope: 'user',
    }, caller);
    assert.equal(obs.derived, true);
    assert.equal(obs.stale, false);
    assert.deepEqual([...obs.evidenceIds].sort(), [a.evidenceId, b.evidenceId].sort(), 'duplicate evidence ids are folded out');
    assert.equal(obs.supportCountDistinct, 2);
    assert.equal(obs.contradictionCount, 1);
    assert.equal(obs.independentSourceCount, 2);
    assert.ok(obs.firstSeenAt && obs.lastSeenAt);
    assert.equal(obs.quoteRefs.length, 1);
    assert.equal(obs.quoteRefs[0].evidenceId, a.evidenceId);
    assert.equal(obs.quoteRefs[0].quote, statement);
    assert.equal(obs.scope.type, 'user');
    assert.equal(obs.generatorVersion, 'dsh-copilot-memory/observations-1');

    // Re-observing the same statement extends (union) evidence, never overwrites original evidence.
    const second = h.service.recordObservation({
      statement: 'OBS_MARKER Deploy uses pnpm workspaces', evidenceIds: [b.evidenceId, a.evidenceId], scope: 'user',
    }, caller);
    assert.equal(second.id, obs.id);
    assert.equal(second.supportCountDistinct, 2, 'repeat evidence path does not inflate the distinct support count');
    const extended = h.service.recordObservation({ statement: 'OBS_MARKER Deploy uses pnpm workspaces', evidenceIds: [c.evidenceId], scope: 'user' }, caller);
    assert.equal(extended.id, obs.id);
    assert.equal(extended.supportCountDistinct, 3, 'extending with new raw evidence keeps the old support and adds one distinct id');
    assert.equal(extended.contradictionCount, 1);

    const before = h.service.listObservations(caller);
    assert.equal(before.length, 1);
    assert.equal(before[0].supportCountDistinct, 3);
    const report = h.service.rebuildObservations(caller);
    assert.equal(report.scanned, 1);
    const after = h.service.listObservations(caller);
    assert.deepEqual(after[0].evidenceIds, before[0].evidenceIds);
    assert.equal(after[0].supportCountDistinct, 3);
    assert.equal(after[0].independentSourceCount, 3);
    assert.equal(h.service.rebuildObservations(caller).updated, 0, 'rebuild is idempotent');

    // Derived observations are not active memory records nor evidence for promotion/credit.
    assert.equal((await h.service.listMemoryRecords(caller)).some((record) => record.claim.includes('OBS_MARKER')), false);
    assert.equal(h.service.listMemoryCredits({}).length, 0);
    // Derived views cannot be used as evidence for another observation (self-certification is blocked).
    assert.throws(() => h.service.recordObservation({ statement: 'derived summary', evidenceIds: [obs.id] }, caller), /MEMORY_INVALID_INPUT|existing raw evidence/);
    // Quotes must be exact raw excerpts.
    assert.throws(() => h.service.recordObservation({ statement: 'bad quote', evidenceIds: [a.evidenceId], quoteRefs: [{ evidenceId: a.evidenceId, quote: 'not in excerpt' }] }, caller), /exact substring/);

    // Scope isolation.
    assert.equal(h.service.getObservation(obs.id, other), undefined);
    assert.equal(h.service.listObservations(other).length, 0);
    const tool = h.tools.get('memory_list_observations');
    assert.ok(tool);
    const listed = await tool.execute({}, { signal: new AbortController().signal, agent: { id: 'obs-user', session: { id: 's1', header: { cwd: h.home } } } });
    assertToolOutputConforms(tool, listed);
    assert.equal(listed.observations.length, 1);
    assert.equal(listed.derived, true);
    const getTool = h.tools.get('memory_get_observation');
    const got = await getTool.execute({ id: obs.id }, { signal: new AbortController().signal, agent: { id: 'obs-user', session: { id: 's1', header: { cwd: h.home } } } });
    assertToolOutputConforms(getTool, got);
    assert.equal(got.found, true);
    assert.equal(got.observation.id, obs.id);

    // Source deletion makes the derived observation stale (raw evidence remains the authority).
    const forget = await h.service.forgetEnvelope(a.envelopeId, caller);
    assert.equal(forget.deleted, true);
    h.service.rebuildObservations(caller);
    const stale = h.service.getObservation(obs.id, caller);
    assert.equal(stale.stale, true);
    assert.ok(stale.staleReason);
  } finally { await h.dispose(); h.restore(); cleanupHome(h.home); }
});

test('pages: pure-DB reads, citations, version history, user edit priority, stale on source deletion and Markdown export', async () => {
  const h = await mountDerived();
  try {
    const record = await seedActive(h.service, 'PAGE_MARKER use pnpm for every workspace script');
    const page = h.service.createPage({
      name: 'preferred-tools', question: 'Which package manager should be used?', scope: 'user', folder: 'project',
      content: 'Use pnpm for all workspace scripts.', citations: [{ memoryId: record.id, versionId: record.id }],
    }, caller);
    assert.equal(page.derived, true);
    assert.equal(page.version, 1);
    assert.equal(page.folder, 'project');
    assert.equal(page.editHistory.length, 1);
    assert.deepEqual(page.citations, [{ memoryId: record.id, versionId: record.id }]);
    assert.ok(page.asOf && page.refreshedAt);
    assert.equal(page.stale, false);
    assert.equal(page.generatedBy, 'manual');
    assert.equal(h.service.getPage('preferred-tools', caller).id, page.id);
    assert.equal(h.service.getPage(page.id, other), undefined);
    assert.equal(h.service.listPages(other).length, 0);

    const pageTool = h.tools.get('memory_page');
    const queried = await pageTool.execute({ query: 'package manager' }, { signal: new AbortController().signal, agent: { id: 'page-user', session: { id: 's1', header: { cwd: h.home } } } });
    assertToolOutputConforms(pageTool, queried);
    assert.equal(queried.pages.length, 1);
    assert.equal(queried.pages[0].id, page.id);
    assert.match(queried.markdown, /preferred-tools/);
    assert.match(queried.markdown, /Use pnpm for all workspace scripts\./);
    const markdown = h.service.exportPagesMarkdown(caller);
    assert.match(markdown, /^# Memory pages \(derived mental models\)/u);
    assert.match(markdown, /preferred-tools/);
    assert.equal(h.service.exportPagesMarkdown(other).includes('preferred-tools'), false);

    // User edit creates a new revision and has priority over automatic refresh.
    const edited = h.service.editPage(page.id, { content: 'Use pnpm workspaces; never npm.', note: 'user correction' }, caller);
    assert.equal(edited.version, 2);
    assert.equal(edited.userEdited, true);
    assert.equal(edited.generatedBy, 'user');
    assert.equal(edited.editHistory.length, 2);
    assert.equal(edited.editHistory[1].source, 'user');
    assert.equal(edited.editHistory[0].content, 'Use pnpm for all workspace scripts.');
    assert.ok(h.service.listConsolidationJobs({ kind: 'page_refresh' }).some((entry) => entry.payload.trigger === 'user_edit'), 'a user edit schedules its own page_refresh');
    const job = await h.service.requestPageRefresh({ pageId: page.id, trigger: 'manual' });
    await h.service.runConsolidationJobs({ maxJobs: 10 });
    const afterRefresh = h.service.getPage(page.id, caller);
    assert.equal(afterRefresh.content, 'Use pnpm workspaces; never npm.', 'automatic refresh never overwrites a user edit');
    assert.equal(afterRefresh.version, 2);
    assert.equal(afterRefresh.editHistory.length, 2);
    assert.equal(h.service.getConsolidationJob(job.id).status, 'completed');

    // Source deletion makes the page stale on read.
    const forgotten = await h.service.forget(record.id, 'test source deletion', caller, { type: 'user', id: 'owner' });
    assert.equal(forgotten.ok, true, JSON.stringify(forgotten));
    const stalePage = h.service.getPage(page.id, caller);
    assert.equal(stalePage.stale, true);
    assert.ok(stalePage.staleReason);
  } finally { await h.dispose(); h.restore(); cleanupHome(h.home); }
});

test('page staleness expires from asOf under an injected clock', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-derived-clock-'));
  const ledger = new MemoryLedger(join(dir, 'memory.sqlite'));
  let now = Date.parse('2026-03-01T00:00:00.000Z');
  const service = new MemoryService(ledger, resolveMemoryConfig({ embeddingEnabled: false, rerankEnabled: false, externalInference: false, pageStaleAfterMs: 1_000 }), { clock: () => new Date(now) });
  try {
    const page = service.createPage({ name: 'expiring', question: 'Is it still valid?', scope: 'user', content: 'fresh' }, hostCaller({ userId: 'owner' }));
    assert.equal(service.getPage('expiring', hostCaller({ userId: 'owner' })).stale, false);
    now += 5_000;
    const stale = service.getPage('expiring', hostCaller({ userId: 'owner' }));
    assert.equal(stale.stale, true);
    assert.equal(stale.staleReason, 'expired');
    void page;
  } finally {
    try { ledger.close(); } catch { /* already closed */ }
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* OS cleanup */ }
  }
});

test('page refresh is a leased, idempotent background job that records inference_costs with unknown usage and retries with backoff', async () => {
  const h = await mountDerived({ config: { consolidationTimeoutMs: 5_000 } });
  try {
    const record = await seedActive(h.service, 'PAGE_JOB_MARKER keep the release script deterministic');
    const page = h.service.createPage({ name: 'release-process', question: 'How are releases cut?', scope: 'user', content: 'Placeholder.', citations: [] }, caller);
    const first = await h.service.requestPageRefresh({ pageId: page.id, trigger: 'evidence_changed', reason: 'new evidence' });
    const second = await h.service.requestPageRefresh({ pageId: page.id, trigger: 'evidence_changed', reason: 'new evidence' });
    assert.equal(first.id, second.id, 'the same trigger reference is idempotent');
    const pending = h.service.getConsolidationJob(first.id);
    assert.equal(pending.status, 'pending');
    assert.equal(pending.budgetTokens, 512);
    assert.equal(pending.maxAttempts, 3);
    const claimed = await h.service.claimNextConsolidationJob({ leaseMs: 30_000 });
    assert.ok(claimed);
    assert.equal(claimed.id, first.id);
    assert.equal(claimed.status, 'leased');
    assert.ok(claimed.leaseUntil);
    assert.equal((await h.service.claimNextConsolidationJob({ leaseMs: 30_000 })), undefined, 'an unexpired lease is not stolen');
    const run = await h.service.runConsolidationJobs({ maxJobs: 10, timeoutMs: 5_000 });
    assert.equal(run.processed, 0, 'the live lease blocks a concurrent worker');
    // Release by running with the lease expired.
    const later = new Date(Date.parse(claimed.leaseUntil) + 1_000);
    const done = await h.service.runConsolidationJobs({ maxJobs: 10, now: later, timeoutMs: 5_000 });
    assert.equal(done.completed, 1, JSON.stringify(done));
    const finished = h.service.getConsolidationJob(first.id);
    assert.equal(finished.status, 'completed');
    const refreshed = h.service.getPage(page.id, caller);
    assert.equal(refreshed.stale, false);
    assert.ok(refreshed.citations.length > 0);
    assert.ok(refreshed.citations.some((citation) => citation.memoryId === record.id));
    assert.match(refreshed.content, /PAGE_JOB_MARKER|release script/u);
    // No model was available: a skipped cost row with unknown tokens is recorded, not zero.
    const costs = h.service.listInferenceCosts({ purpose: 'consolidation' });
    assert.ok(costs.length >= 1);
    assert.equal(costs[0].outcome, 'skipped');
    assert.equal(costs[0].totalTokens, null);
    assert.equal(costs[0].inputTokens, null);
    assert.equal(costs[0].jobId, first.id);
    // The derived job is not mixed into evaluation job listings unless explicitly asked for.
    assert.equal(h.service.listEvalJobs().some((job) => job.id === first.id), false);
    assert.equal(h.service.listEvalJobs({ kind: 'page_refresh' }).some((job) => job.id === first.id), true);
  } finally { await h.dispose(); h.restore(); cleanupHome(h.home); }
});

test('prediction_settled contract fixture from T12 triggers a page refresh job without implementing world experiments', async () => {
  const { PREDICTION_SETTLED_FIXTURE, assertPredictionSettledContract } = await import('../test-support/prediction-settled-fixture.mjs');
  assert.deepEqual(assertPredictionSettledContract(PREDICTION_SETTLED_FIXTURE), []);
  const h = await mountDerived();
  try {
    const fixtureCaller = { ...caller, taskId: 'task-fixture-1', sessionId: 'session-fixture-1' };
    await seedActive(h.service, 'PREDICTION_SETTLED_MARKER release cadence is weekly');
    const page = h.service.createPage({ name: 'release-cadence', question: 'How often do we release?', scope: 'task', content: 'Unknown.', citations: [] }, fixtureCaller);
    assert.equal(page.scope.type, 'task');
    const job = await h.service.onPredictionSettled(PREDICTION_SETTLED_FIXTURE);
    assert.equal(job.kind, 'page_refresh');
    assert.match(job.jobKey, /^page_refresh:prediction_settled:wpred_fixture_0001$/u);
    assert.equal(job.payload.trigger, 'prediction_settled');
    assert.deepEqual(job.payload.scope, { type: 'task', id: 'task-fixture-1' });
    assert.equal(job.priority > 0, true);
    assert.equal(h.service.getConsolidationJob(job.jobKey).id, job.id, 'the fixture trigger is idempotent by job key');
    await h.service.runConsolidationJobs({ maxJobs: 10, timeoutMs: 5_000 });
    assert.equal(h.service.getConsolidationJob(job.id).status, 'completed');
    assert.equal(h.service.listPages(fixtureCaller, { scope: { type: 'task', id: 'task-fixture-1' } }).length, 1);
    assert.throws(() => h.service.onPredictionSettled({ type: 'prediction_settled' }), /predictionId/u);
  } finally { await h.dispose(); h.restore(); cleanupHome(h.home); }
});

test('consolidation job failure retries with exponential backoff, then fails terminally without blocking foreground', async () => {
  const h = await mountDerived();
  try {
    // A page_refresh for a page id that does not exist always fails: the job must retry then fail.
    const job = await h.service.enqueueConsolidationJob({
      kind: 'page_refresh', jobKey: 'page_refresh:missing-page', payload: { pageId: 'page_missing' }, maxAttempts: 2,
    });
    const run1 = await h.service.runConsolidationJobs({ maxJobs: 5, timeoutMs: 5_000 });
    assert.equal(run1.failed, 1);
    assert.equal(run1.retried, 1);
    const afterFirst = h.service.getConsolidationJob(job.id);
    assert.equal(afterFirst.status, 'pending');
    assert.ok(afterFirst.nextAttemptAt);
    assert.ok(afterFirst.errorCode);
    const notDue = await h.service.runConsolidationJobs({ maxJobs: 5, timeoutMs: 5_000 });
    assert.equal(notDue.processed, 0, 'backoff is honored before the next attempt');
    const later = new Date(Date.parse(afterFirst.nextAttemptAt) + 1_000);
    const run2 = await h.service.runConsolidationJobs({ maxJobs: 5, now: later, timeoutMs: 5_000 });
    assert.equal(run2.failed, 1);
    const terminal = h.service.getConsolidationJob(job.id);
    assert.equal(terminal.status, 'failed');
    assert.equal(terminal.attempts, 2);
    assert.equal(terminal.nextAttemptAt, null);
    // Foreground service reads still work while a job has failed.
    assert.equal(h.service.listPages(caller).length, 0);
  } finally { await h.dispose(); h.restore(); cleanupHome(h.home); }
});

test('consolidation budget exhaustion is skipped (not run) and startup recovery enqueues durable maintenance', async () => {
  const h = await mountDerived({ config: { consolidationBudgetTokens: 0 } });
  try {
    const page = h.service.createPage({ name: 'budgeted', question: 'q', scope: 'user', content: 'c' }, caller);
    const job = await h.service.requestPageRefresh({ pageId: page.id, trigger: 'manual' });
    assert.equal(job.budgetTokens, 0);
    const run = await h.service.runConsolidationJobs({ maxJobs: 5, timeoutMs: 5_000 });
    assert.equal(run.budgetSkipped, 1);
    assert.equal(run.completed, 0);
    const skipped = h.service.getConsolidationJob(job.id);
    assert.equal(skipped.status, 'budget-skipped');
    assert.equal(skipped.errorCode, 'EVAL_BUDGET_EXHAUSTED');
    const costs = h.service.listInferenceCosts({ purpose: 'consolidation', outcome: 'skipped' });
    assert.equal(costs.length, 1);
    assert.equal(costs[0].totalTokens, null);
    h.service.recoverConsolidationOnStartup();
    await h.service.whenIdle();
    const maintenance = h.service.listConsolidationJobs({ kind: 'derived_maintenance' });
    assert.ok(maintenance.length >= 1, 'startup recovery enqueues durable derived maintenance');
  } finally { await h.dispose(); h.restore(); cleanupHome(h.home); }
});

test('memory_page and observation APIs are scope-authorized: cross-scope ids are invisible, never widened', async () => {
  const h = await mountDerived();
  try {
    const page = h.service.createPage({ name: 'private-page', question: 'q', scope: 'user', content: 'owner only' }, caller);
    assert.equal(h.service.getPage(page.id, hostCaller({ userId: 'other', sessionId: 'other-session' })), undefined);
    assert.equal(h.service.listPages(hostCaller({ userId: 'other', sessionId: 'other-session' })).length, 0);
    const pageTool = h.tools.get('memory_page');
    // A scope type the host context cannot resolve is rejected, never treated as a wildcard.
    await assert.rejects(
      () => pageTool.execute({ scope: 'task' }, { signal: new AbortController().signal, agent: { id: 'agent-a', session: { id: 'scope-session', header: { cwd: h.home } } } }),
      /scope/iu,
    );
    const result = await pageTool.execute({}, { signal: new AbortController().signal, agent: { id: 'agent-a', session: { id: 'scope-session', header: { cwd: h.home } } } });
    assert.equal(result.pages.some((entry) => entry.id === page.id), true, 'the visible user scope resolves through the host context');
  } finally { await h.dispose(); h.restore(); cleanupHome(h.home); }
});

function fakeLlm({ mode = 'success', text = '{}', usage = { inputTokens: 11, outputTokens: 7, totalTokens: 18 } } = {}) {
  const calls = [];
  return {
    calls,
    stream(options) {
      calls.push(options);
      return (async function* () {
        if (mode === 'throw') throw new Error('fake page refresh llm failure');
        if (mode === 'timeout') { await new Promise(() => {}); return; }
        const value = typeof text === 'function' ? text(options) : text;
        yield { type: 'text-delta', text: value };
        yield { type: 'finish', reason: { kind: 'stop' }, usage };
      })();
    },
  };
}

test('page refresh LLM call records inference_costs with usage; invalid output and failure are retryable and unknown usage stays null', async () => {
  let active;
  const llm = fakeLlm({
    text: () => JSON.stringify({ content: 'LLM_PAGE_TEXT release uses the lock script.', citations: [{ memoryId: active.id, versionId: active.id }] }),
  });
  const h = await mountDerived({
    config: { externalInference: true },
    extraServices: { llm, agentDefaultModel: { currentSelection: () => ({ provider: 'page-provider', model: 'page-model' }) } },
  });
  try {
    active = await seedActive(h.service, 'LLM_PAGE_MARKER release uses the lock script');
    const page = h.service.createPage({ name: 'llm-page', question: 'How do we release?', scope: 'user', content: 'seed' }, caller);
    const job = await h.service.requestPageRefresh({ name: 'llm-page', scope: 'user', trigger: 'manual' });
    const run = await h.service.runConsolidationJobs({ maxJobs: 5, timeoutMs: 5_000 });
    assert.equal(run.completed, 1, JSON.stringify(run));
    assert.equal(h.service.getConsolidationJob(job.id).status, 'completed');
    const after = h.service.getPage('llm-page', caller);
    assert.equal(after.content, 'LLM_PAGE_TEXT release uses the lock script.');
    assert.deepEqual(after.citations, [{ memoryId: active.id, versionId: active.id }]);
    assert.equal(after.version, 2);
    assert.equal(llm.calls.length, 1);
    const costs = h.service.listInferenceCosts({ purpose: 'consolidation', jobId: job.id });
    assert.equal(costs.length, 1);
    assert.equal(costs[0].outcome, 'success');
    assert.equal(costs[0].provider, 'page-provider');
    assert.equal(costs[0].model, 'page-model');
    assert.equal(costs[0].inputTokens, 11);
    assert.equal(costs[0].outputTokens, 7);
    assert.equal(costs[0].totalTokens, 18);
    assert.equal(JSON.stringify(costs).includes('LLM_PAGE_TEXT'), false, 'costs never store content');
  } finally { await h.dispose(); h.restore(); cleanupHome(h.home); }

  const failLlm = fakeLlm({ mode: 'throw' });
  const f = await mountDerived({
    config: { externalInference: true },
    extraServices: { llm: failLlm, agentDefaultModel: { currentSelection: () => ({ provider: 'page-provider', model: 'page-model' }) } },
  });
  try {
    await seedActive(f.service, 'LLM_FAIL_MARKER release uses the lock script');
    f.service.createPage({ name: 'llm-fail-page', question: 'q', scope: 'user', content: 'seed' }, caller);
    const job = await f.service.requestPageRefresh({ name: 'llm-fail-page', scope: 'user' });
    const run = await f.service.runConsolidationJobs({ maxJobs: 5, timeoutMs: 5_000 });
    assert.equal(run.failed, 1);
    assert.equal(run.retried, 1);
    const pending = f.service.getConsolidationJob(job.id);
    assert.equal(pending.status, 'pending');
    assert.equal(pending.attempts, 1);
    assert.ok(pending.nextAttemptAt);
    const costs = f.service.listInferenceCosts({ purpose: 'consolidation', jobId: job.id });
    assert.ok(costs.length >= 1);
    assert.equal(costs.some((cost) => cost.outcome === 'failure' && cost.totalTokens === null), true);
    assert.equal(f.service.getPage('llm-fail-page', caller).content, 'seed', 'a failed model call never overwrites the page');
  } finally { await f.dispose(); f.restore(); cleanupHome(f.home); }
});

test('turn events trigger background consolidation (observation_refresh, page_refresh, cumulative maintenance); idle timer is the host-idle approximation', async () => {
  const h = await mountDerived({ config: { consolidationCumulativeEvery: 1, consolidationIdleMs: 30, consolidationMaintenanceMs: 0, reflectionEnabled: false } });
  try {
    await h.service.whenIdle();
    const session = { id: 'consol-session', header: { cwd: h.home } };
    const started = Date.now();
    h.ctx.emit('session/event', session, { seq: 1, type: 'turn/start', data: { turn: 1 } });
    h.ctx.emit('session/event', session, { seq: 2, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
    assert.ok(Date.now() - started < 1_000, 'event listeners stay synchronous/non-blocking');
    await h.service.whenIdle();
    let jobs = h.service.listConsolidationJobs();
    assert.ok(jobs.some((job) => job.kind === 'observation_refresh' && job.status === 'completed'));
    assert.ok(jobs.some((job) => job.kind === 'page_refresh' && job.status === 'completed'));
    assert.ok(jobs.some((job) => job.kind === 'derived_maintenance' && job.jobKey.includes('cumulative')));
    // prediction_settled as a session event also reaches the page refresh path.
    h.ctx.emit('session/event', session, { seq: 3, type: 'prediction/settled', data: { turn: 1, predictionId: 'pred-event-1', outcome: 'observed_true' } });
    await h.service.whenIdle();
    jobs = h.service.listConsolidationJobs({ kind: 'page_refresh' });
    assert.ok(jobs.some((job) => job.payload.trigger === 'prediction_settled' || job.jobKey.includes('prediction_settled')));
    // Idle-trigger approximation: a quiet session yields an idle derived_maintenance job via the timer.
    await new Promise((resolve) => setTimeout(resolve, 120));
    await h.service.whenIdle();
    const idleJobs = h.service.listConsolidationJobs({ kind: 'derived_maintenance' });
    assert.ok(idleJobs.some((job) => job.jobKey.startsWith('derived_maintenance:idle:')), 'timer-approximated idle trigger fires');
  } finally { await h.dispose(); h.restore(); cleanupHome(h.home); }
});

test('pending consolidation jobs survive a remount and are completed by startup recovery', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  const config = { embeddingEnabled: false, rerankEnabled: false, externalInference: false, captureEnabled: false };
  let jobId;
  const first = await mountMemory({ config, tools: makeFakeTools(), skills: makeFakeSkills(), credentials: makeFakeCredentials() });
  try {
    const job = await first.service.enqueueConsolidationJob({ kind: 'derived_maintenance', jobKey: 'recovery-check' });
    jobId = job.id;
    assert.equal(job.status, 'pending');
  } finally { await first.dispose(); }
  const second = await mountMemory({ config, tools: makeFakeTools(), skills: makeFakeSkills(), credentials: makeFakeCredentials() });
  try {
    await second.service.whenIdle();
    assert.equal(second.service.getConsolidationJob(jobId).status, 'completed');
  } finally { await second.dispose(); restore(); cleanupHome(home); }
});

test('memory_reflect gets a T10 pages provider: pages resolve the pages-unavailable degraded state and supply citations', async () => {
  const h = await mountDerived();
  try {
    const record = await seedActive(h.service, 'REFLECT_PAGE_RECORD pnpm workspace policy');
    h.service.createPage({
      name: 'reflect-page', question: 'Which policy applies?', scope: 'user',
      content: 'PAGEONLY_TOKEN workspace policy comes from the record.',
      citations: [{ memoryId: record.id, versionId: record.id }],
    }, caller);
    const hit = await h.service.reflect({ query: 'PAGEONLY_TOKEN', budget: 'low' }, hostCaller({ userId: 'owner', sessionId: 'reflect-page-session' }));
    assert.equal(hit.degraded.includes('pages-unavailable'), false, 'the T10 pages provider satisfies the T05 degraded chain');
    assert.ok(hit.degraded.includes('pages-provided'));
    assert.ok(hit.citations.some((citation) => citation.memoryId === record.id && citation.versionId === record.id));
    assert.match(hit.synthesis, /PAGEONLY_TOKEN/);
    const miss = await h.service.reflect({ query: 'NO_SUCH_PAGE_OR_RECORD_ZZZ', budget: 'low' }, hostCaller({ userId: 'owner', sessionId: 'reflect-page-session-2' }));
    assert.ok(miss.degraded.includes('pages-unavailable'), 'without a page the degraded marker remains');
  } finally { await h.dispose(); h.restore(); cleanupHome(h.home); }
});
