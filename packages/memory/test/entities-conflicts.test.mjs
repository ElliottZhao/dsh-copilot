import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryLedger } from '../dist/ledger.js';
import { MemoryService } from '../dist/service.js';
import { resolveMemoryConfig } from '../dist/contracts.js';
import { evaluateConflict, CONFLICT_POLICY_TABLE, CONFLICT_POLICY_VERSION } from '../dist/index.js';
import { cleanupHome, makeFakeCredentials, makeFakeSkills, makeFakeTools, makeTempHome, mountMemory, withEnv, admitProvisional, hostCaller } from '../test-support/harness.mjs';

const T0 = '2026-03-01T00:00:00.000Z';
const caller = hostCaller({ userId: 'owner', sessionId: 's1', projectId: 'proj-1', taskId: 'task-1', cwd: '/tmp/demo' });
const otherCaller = hostCaller({ userId: 'owner', sessionId: 's2', projectId: 'proj-2', taskId: 'task-2', cwd: '/tmp/other' });

function manualClock(startIso) {
  let current = Date.parse(startIso);
  return { now() { return new Date(current); }, advance(ms) { current += ms; }, set(iso) { current = Date.parse(iso); } };
}

async function withService(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-t11-'));
  const ledger = new MemoryLedger(join(dir, 'memory.sqlite'));
  const clock = manualClock(T0);
  let seq = 0;
  const service = new MemoryService(ledger, resolveMemoryConfig({}), { clock: clock.now });
  try {
    await fn({ service, clock, ledger, dir, nextSeq: () => (seq += 1) });
  } finally {
    try { ledger.close(); } catch { /* already closed */ }
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* OS cleanup */ }
  }
}

async function evidenceFor(service, ctx, scope = 'project', text) {
  const n = ctx.nextSeq();
  const env = await service.ingestEnvelope({
    schemaVersion: 1, sourceKind: 'local_file', sourceId: 'ec-src-' + n,
    sourceLocator: '/ec/spec-' + n + '.md', sourceTrust: 'user_direct', scope, scopeConfirmed: true,
    chunks: [{ content: text ?? ('Evidence fixture ' + n), locator: '/ec/spec-' + n + '.md#L1', language: 'und' }],
  }, ctx === undefined ? caller : (ctx.caller ?? caller));
  assert.equal(env.ok, true, JSON.stringify(env));
  return { evidenceId: env.envelope.evidenceIds[0], locator: env.envelope.blocks[0].locator };
}

function makeCtx(service, overrides = {}) {
  let seq = 0;
  return {
    service, caller: overrides.caller ?? caller, nextSeq: () => (seq += 1),
  };
}

async function admitRecord(ctx, overrides = {}) {
  const { service, caller: who = caller } = ctx;
  const scope = overrides.scope ?? 'project';
  const claim = overrides.claim ?? ('fact claim ' + ctx.nextSeq());
  const n = ctx.nextSeq();
  const env = await service.ingestEnvelope({
    schemaVersion: 1, sourceKind: 'local_file', sourceId: 'ec-rec-' + n,
    sourceLocator: '/ec/rec-' + n + '.md', sourceTrust: 'user_direct', scope, scopeConfirmed: true,
    chunks: [{ content: claim, locator: '/ec/rec-' + n + '.md#L1', language: 'und' }],
  }, who);
  assert.equal(env.ok, true, JSON.stringify(env));
  const evidenceId = env.envelope.evidenceIds[0];
  const admitted = await admitProvisional(service, {
    claim,
    memoryType: overrides.memoryType ?? 'fact',
    recordKind: overrides.recordKind ?? 'commitment',
    scope,
    context: { taskGoal: 'T11 fixture goal', situation: 'In a T11 test', trigger: 'A conflict/temporal fixture', beforeState: 'Before', action: 'Act', outcome: 'After' },
    evidenceRefs: [{ evidenceId, locator: env.envelope.blocks[0].locator, relation: 'supports', independenceKey: 'ind:ec:' + n }],
    confidenceInterval: { low: 0.4, high: 0.9, n: 1, method: 'test' },
    actor: 'agent',
    explicitKeep: true,
    evidenceTier: overrides.evidenceTier ?? 'provisional',
    ...(overrides.authorityClass === undefined ? {} : { authorityClass: overrides.authorityClass }),
    ...(overrides.applicability === undefined ? {} : { applicability: overrides.applicability }),
    ...(overrides.pinned === undefined ? {} : { pinned: overrides.pinned }),
  }, who);
  assert.equal(admitted.ok, true, JSON.stringify(admitted));
  assert.equal(admitted.accepted, true, JSON.stringify(admitted));
  assert.ok(admitted.record !== undefined);
  return admitted.record;
}

async function activeCommitment(service, who, query, { content, kind = 'fact', predicate, validFrom, validTo, assertedAt } = {}) {
  const proposed = await service.proposeCommitment({
    kind, content, scope: 'project', predicate,
    origin: 'user_direct', sourceTrust: 'user_direct', sensitivity: 'normal',
    evidence: {
      sourceKind: 'user_statement', sourceRef: 'session:' + (who.sessionId ?? 's1') + '#seq:' + Math.random().toString(36).slice(2, 10),
      excerpt: content, occurredAt: assertedAt ?? '2025-12-31T10:00:00.000Z', sourceTrust: 'user_direct', sensitivity: 'normal',
    },
    ...(validFrom === undefined ? {} : { validFrom }),
    ...(validTo === undefined ? {} : { validTo }),
    ...(assertedAt === undefined ? {} : { assertedAt }),
    attemptAutoActivate: true,
  }, who);
  assert.equal(proposed.accepted, true, JSON.stringify(proposed));
  return proposed.record;
}

// ---- entities: extraction / aliases / reversible merge / scope isolation / original language ----

test('entity extraction preserves original language and proper names; memory_list_entities API returns scope-local canonical names and aliases', async () => {
  await withService(async ({ service }) => {
    const ctx = makeCtx(service);
    const record = await admitRecord(ctx, { claim: '「蓝鲸计划」 uses PostgreSQL and DeepSeek Harness for sync' });
    const entities = service.memoryListEntities(ctx.caller);
    const names = entities.map((entry) => entry.canonicalName);
    assert.ok(names.includes('蓝鲸计划'), JSON.stringify(names));
    assert.ok(names.includes('PostgreSQL'), JSON.stringify(names));
    assert.ok(names.includes('DeepSeek Harness'), JSON.stringify(names));
    const whale = entities.find((entry) => entry.canonicalName === '蓝鲸计划');
    assert.equal(whale.language, 'zh', 'original language is kept, never translated');
    assert.equal(whale.scope.type, 'project');
    assert.equal(whale.scope.id, 'proj-1');
    assert.ok(whale.evidenceIds.length >= 0);
    assert.ok(record.logicalId.length > 0);
    // An explicit alias in the same scope dedupes into the existing entity (case/width-insensitive only).
    const withAlias = service.upsertEntity({ scope: 'project', name: 'PostgreSQL', aliases: ['Postgres', 'PG Database'] }, ctx.caller);
    assert.equal(withAlias.canonicalName, 'PostgreSQL');
    assert.ok(withAlias.aliases.includes('Postgres'));
    assert.ok(withAlias.aliases.includes('PG Database'));
    const deduped = service.upsertEntity({ scope: 'project', name: 'postgres', aliases: ['PostgreSQL'] }, ctx.caller);
    assert.equal(deduped.id, withAlias.id, 'normalized canonical/alias within one scope dedupes to one entity');
    assert.equal(deduped.canonicalName, 'PostgreSQL', 'the stored canonical spelling stays original');
    // Scope isolation: another project never sees project 1 entities and gets its own identity.
    const other = service.memoryListEntities(otherCaller);
    assert.deepEqual(other, []);
    const otherEntity = service.upsertEntity({ scope: 'project', name: 'PostgreSQL' }, otherCaller);
    assert.notEqual(otherEntity.id, withAlias.id);
    assert.equal(otherEntity.scope.id, 'proj-2');
    assert.deepEqual(service.listConflictCases({ scope: 'project', caller: otherCaller }), []);
  });
});

test('entity merge is reversible and merge-aware entity search keeps working after split', async () => {
  await withService(async ({ service }) => {
    const ctx = makeCtx(service);
    const remembered = await service.rememberCandidate({
      content: 'PostgreSQL DB is the primary billing store', kind: 'fact', scope: 'project',
    }, ctx.caller);
    assert.equal(remembered.accepted, true, JSON.stringify(remembered));
    const recordId = remembered.record.id;
    const postgres = service.memoryListEntities(ctx.caller).find((entry) => entry.canonicalName === 'PostgreSQL DB');
    assert.ok(postgres !== undefined);
    const pg = service.upsertEntity({ scope: 'project', name: 'PG' }, ctx.caller);
    assert.notEqual(pg.id, postgres.id);
    // Before merge, PG only matches PG-linked memories (none yet).
    let hits = await service.search({ query: 'billing', scope: 'project', entities: ['PG'] }, ctx.caller);
    assert.equal(hits.total, 0);
    // Merge PG into PostgreSQL DB: the alias search now resolves through the merge chain.
    const merged = service.mergeEntities({ targetId: postgres.id, sourceId: pg.id, reason: 'same product' }, ctx.caller);
    assert.equal(merged.changed, true);
    assert.equal(merged.source.mergedIntoEntityId, postgres.id);
    hits = await service.search({ query: 'billing', scope: 'project', entities: ['PG'] }, ctx.caller);
    assert.equal(hits.total, 1, 'alias resolves through merge chain to the canonical entity');
    assert.equal(hits.items[0].id, recordId);
    let byAlias = service.listEntities(ctx.caller).find((entry) => entry.id === pg.id);
    assert.equal(byAlias.mergedIntoEntityId, postgres.id);
    // Split restores the source entity; the same alias no longer matches the target's memories.
    const split = service.splitEntity(pg.id, ctx.caller, 'undo merge');
    assert.equal(split.changed, true);
    assert.equal(split.entity.mergedIntoEntityId, null);
    hits = await service.search({ query: 'billing', scope: 'project', entities: ['PG'] }, ctx.caller);
    assert.equal(hits.total, 0, 'split is reversible and restores the previous alias boundaries');
    // Cross-scope merge is rejected: a task-scope entity is visible to the same caller but cannot merge into project scope.
    const taskEntity = service.upsertEntity({ scope: 'task', name: 'PG' }, ctx.caller);
    assert.notEqual(taskEntity.id, postgres.id);
    assert.throws(() => service.mergeEntities({ targetId: postgres.id, sourceId: taskEntity.id }, ctx.caller), /scope/i);
    // An entity in another caller's scope is simply invisible (never merged or leaked).
    const foreign = service.upsertEntity({ scope: 'project', name: 'PG' }, otherCaller);
    assert.throws(() => service.mergeEntities({ targetId: postgres.id, sourceId: foreign.id }, ctx.caller), /entity not found/i);
    // The tool surface is registered through the public apply(ctx, config) seam.
    const home = makeTempHome('dsh-memory-t11-boot-');
    const restore = withEnv(home);
    try {
      const mounted = await mountMemory({ config: { recallEnabled: false, captureEnabled: false }, tools: makeFakeTools(), skills: makeFakeSkills(), credentials: makeFakeCredentials() });
      try {
        assert.ok(mounted.service !== undefined);
        assert.ok(mounted.ctx.get('tools') !== undefined);
      } finally { await mounted.dispose(); }
    } finally { restore(); cleanupHome(home); }
  });
});

// ---- temporal intent search ----

test('memory_search supports asOf/timeRange/current/past/upcoming intents and timezone offsets without rewriting the original language', async () => {
  await withService(async ({ service, clock }) => {
    const current = await activeCommitment(service, caller, 'deploy', {
      content: 'deploy window active now', predicate: 'project.package_manager', validFrom: '2026-02-01T00:00:00.000Z',
    });
    const past = await activeCommitment(service, caller, 'deploy', {
      content: 'deploy window ended yesterday', kind: 'fact', predicate: 'user.working_language',
      validFrom: '2025-01-01T00:00:00.000Z', validTo: '2026-02-15T00:00:00.000Z', assertedAt: '2024-12-31T00:00:00.000Z',
    });
    const future = await activeCommitment(service, caller, 'deploy', {
      content: 'deploy window starts next month', kind: 'preference', predicate: 'user.response_style',
      validFrom: '2026-04-01T00:00:00.000Z', assertedAt: '2026-02-20T00:00:00.000Z',
    });
    const contextIds = new Set([current.id, past.id, future.id]);
    const search = async (extra) => (await service.search({ query: 'deploy', scope: 'project', ...extra }, caller)).items.map((item) => item.id).filter((id) => contextIds.has(id));
    assert.deepEqual(await search({ intent: 'current' }), [current.id]);
    assert.deepEqual(await search({ intent: 'past' }), [past.id]);
    assert.deepEqual(await search({ intent: 'upcoming' }), [future.id]);
    // The current record has an open-ended window (validTo null) so it is valid during April too, together with the upcoming record.
    assert.deepEqual((await search({ timeRange: { from: '2026-04-01T00:00:00.000Z', to: '2026-05-01T00:00:00.000Z' } })).sort(), [current.id, future.id].sort());
    assert.deepEqual((await search({ timeRange: { from: '2025-06-01T00:00:00.000Z', to: '2025-06-30T00:00:00.000Z' } })).sort(), [past.id]);
    // Same instant expressed with a timezone offset selects the same current item.
    assert.deepEqual(await search({ asOf: '2026-03-01T08:00:00+08:00', intent: 'current' }), [current.id]);
    // Just before the future window opens in +08:00, the future item is still upcoming.
    const asOf = '2026-04-01T07:59:59+08:00';
    assert.deepEqual(await search({ asOf, intent: 'upcoming' }), [future.id]);
    // Invalid temporal inputs fail closed.
    await assert.rejects(() => service.search({ query: 'deploy', scope: 'project', intent: 'someday' }, caller), /intent/);
    await assert.rejects(() => service.search({ query: 'deploy', scope: 'project', timeRange: { from: 'not-a-date' } }, caller), /timeRange/);
    // The temporal surface is also exposed on the memory_search tool (timezone-aware asOf, intent, timeRange, entities).
    const home = makeTempHome('dsh-memory-t11-tool-');
    const restore = withEnv(home);
    try {
      const tools = makeFakeTools();
      const mounted = await mountMemory({ config: { recallEnabled: false, captureEnabled: false }, tools, skills: makeFakeSkills(), credentials: makeFakeCredentials() });
      try {
        const tool = tools.get('memory_search');
        assert.ok(tool !== undefined);
        assert.ok(Object.keys(tool.parameters.properties).includes('asOf'));
        assert.ok(Object.keys(tool.parameters.properties).includes('timeRange'));
        assert.ok(Object.keys(tool.parameters.properties).includes('intent'));
        assert.ok(Object.keys(tool.parameters.properties).includes('entities'));
        assert.ok(tools.get('memory_list_entities') !== undefined, 'memory_list_entities is registered through apply');
      } finally { await mounted.dispose(); }
    } finally { restore(); cleanupHome(home); }
    void clock;
  });
});

// ---- five-type conflict adjudication ----

test('normative: authority precedence resolves, parallel preferences retain both and are marked conflicted, model inference never overrides', async () => {
  await withService(async ({ service }) => {
    const ctx = makeCtx(service);
    const p1 = await admitRecord(ctx, { claim: 'respond in Chinese', memoryType: 'preference', authorityClass: 'user_preference' });
    const p2 = await admitRecord(ctx, { claim: 'respond in English', memoryType: 'preference', authorityClass: 'user_preference' });
    const tie = service.adjudicateConflict({
      type: 'normative', scope: 'project',
      claims: [
        { ref: p1.versionId, claim: p1.claim, authorityClass: 'user_preference' },
        { ref: p2.versionId, claim: p2.claim, authorityClass: 'user_preference', assertedAt: '2026-03-02T00:00:00.000Z' },
      ],
    }, ctx.caller);
    assert.equal(tie.adjudication.outcome, 'tie');
    assert.equal(tie.conflictCase.type, 'normative');
    assert.equal(tie.conflictCase.relation, 'contradicts');
    assert.equal(tie.conflictCase.policyVersion, CONFLICT_POLICY_VERSION);
    assert.equal(tie.conflictCase.createdBy, 'policy_engine');
    assert.ok(tie.conflictCase.id.length > 0);
    assert.ok(tie.conflictCase.createdAt.length > 0);
    assert.equal(tie.conflictCase.resolution.winnerRef, null);
    assert.deepEqual([...tie.conflictCase.resolution.retainedRefs].sort(), [p1.versionId, p2.versionId].sort());
    assert.equal(tie.conflictCase.resolution.blocksHighImpact, true);
    assert.deepEqual(tie.conflictCase.claimRefs, [p1.versionId, p2.versionId]);
    assert.deepEqual(tie.conflictCase.authorityClasses, ['user_preference', 'user_preference']);
    assert.equal(tie.conflictCase.experimentRef, null);
    assert.equal(tie.conflictCase.residualRisk, 'parallel_preferences_retained_marked_conflict');
    // No linear total score exists anywhere in the resolution or the table.
    assert.equal(JSON.stringify(tie.conflictCase).includes('"score"'), false);
    for (const entry of Object.values(CONFLICT_POLICY_TABLE.types)) assert.equal(entry.linearScore, false);
    // Both records stay, both are disputed and neither is a certain premise/high-impact driver.
    await service.getMemoryRecord(p1.logicalId, ctx.caller);
    const after1 = await service.getMemoryRecord(p1.logicalId, ctx.caller);
    const after2 = await service.getMemoryRecord(p2.logicalId, ctx.caller);
    assert.equal(after1.governance, 'disputed');
    assert.equal(after2.governance, 'disputed');
    assert.equal(after1.recallEligible, false);
    assert.equal(after2.recallEligible, false);
    // Same input recomputes to the same pure evaluation.
    const recomputed = evaluateConflict({ type: 'normative', scope: 'project', claims: [
      { ref: p1.versionId, claim: p1.claim, authorityClass: 'user_preference' },
      { ref: p2.versionId, claim: p2.claim, authorityClass: 'user_preference', assertedAt: '2026-03-02T00:00:00.000Z' },
    ] });
    assert.deepEqual(recomputed.outcome, 'tie');
    assert.deepEqual(recomputed.resolution.rule, tie.adjudication.resolution.rule);
    // host_policy beats a user directive: loser is superseded with closed validTo, history preserved.
    const host = await admitRecord(ctx, { claim: 'always use tabs', memoryType: 'preference', authorityClass: 'host_policy' });
    const user = await admitRecord(ctx, { claim: 'always use spaces', memoryType: 'preference', authorityClass: 'user_directive' });
    const resolved = service.adjudicateConflict({
      type: 'normative', scope: 'project',
      claims: [
        { ref: host.versionId, claim: host.claim, authorityClass: 'host_policy' },
        { ref: user.versionId, claim: user.claim, authorityClass: 'user_directive' },
      ],
    }, ctx.caller);
    assert.equal(resolved.adjudication.outcome, 'winner');
    assert.equal(resolved.conflictCase.resolution.winnerRef, host.versionId);
    assert.equal(resolved.conflictCase.resolution.loserRef, user.versionId);
    const loser = await service.getMemoryRecord(user.logicalId, ctx.caller);
    assert.equal(loser.governance, 'superseded');
    assert.equal(loser.validity, 'invalidated');
    assert.ok(typeof loser.applicability.validTo === 'string');
    const history = await service.listMemoryRecords(ctx.caller, { includeHistory: true, scope: 'project' });
    assert.equal(history.filter((entry) => entry.logicalId === user.logicalId).length, 3, 'candidate, provisional and adjudicated versions are retained as history');
    assert.ok(resolved.decisions.some((decision) => decision.toVersionId === loser.versionId && decision.triggerKind === 'conflict_adjudication'));
    // model inference never overrides an explicit norm.
    const inferred = evaluateConflict({ type: 'normative', scope: 'project', claims: [
      { ref: 'a', claim: 'x', authorityClass: 'project_rule' },
      { ref: 'b', claim: 'y', authorityClass: 'model_inference' },
    ] });
    assert.equal(inferred.outcome, 'winner');
    assert.equal(inferred.resolution.winnerRef, 'a');
    assert.equal(inferred.resolution.rule, 'normative_model_inference_never_overrides_explicit_norm');
    // Same-authority explicit directives: the most recent directive wins, history retained.
    const recent = evaluateConflict({ type: 'normative', scope: 'project', claims: [
      { ref: 'old', claim: 'use spaces', authorityClass: 'user_directive', assertedAt: '2026-01-01T00:00:00.000Z' },
      { ref: 'new', claim: 'use tabs', authorityClass: 'user_directive', assertedAt: '2026-02-01T00:00:00.000Z' },
    ] });
    assert.equal(recent.outcome, 'winner');
    assert.equal(recent.resolution.winnerRef, 'new');
    assert.equal(recent.resolution.rule, 'normative_recent_explicit_directive_wins_retain_history');
  });
});

test('factual: evidence table resolves or leaves both disputed; coverage/recency/independence are explicit criteria and a user statement cannot beat verifiable evidence', async () => {
  await withService(async ({ service }) => {
    const ctx = makeCtx(service);
    const a = await admitRecord(ctx, { claim: 'cache hit rate is 90 percent' });
    const b = await admitRecord(ctx, { claim: 'cache hit rate is 70 percent' });
    const resolved = service.adjudicateConflict({
      type: 'factual', scope: 'project',
      claims: [
        { ref: a.versionId, claim: a.claim, coveringPrimary: true, coverage: 1, evidenceRefs: ['ev-a'] },
        { ref: b.versionId, claim: b.claim, independentKeys: ['ev-b1', 'ev-b2'] },
      ],
    }, ctx.caller);
    assert.equal(resolved.adjudication.outcome, 'winner');
    assert.equal(resolved.conflictCase.resolution.winnerRef, a.versionId);
    assert.equal(resolved.adjudication.resolution.rule, 'factual_evidence_tier_table');
    assert.ok(resolved.adjudication.resolution.criteria.some((entry) => entry.dimension === 'evidence_class'));
    const ambiguousA = await admitRecord(ctx, { claim: 'latency is 10ms' });
    const ambiguousB = await admitRecord(ctx, { claim: 'latency is 50ms' });
    const disputed = service.adjudicateConflict({
      type: 'factual', scope: 'project',
      claims: [
        { ref: ambiguousA.versionId, claim: ambiguousA.claim, independentKeys: ['x1'], coverage: 0.5, occurredAt: '2026-01-01T00:00:00.000Z' },
        { ref: ambiguousB.versionId, claim: ambiguousB.claim, independentKeys: ['x2'], coverage: 0.5, occurredAt: '2026-01-01T00:00:00.000Z' },
      ],
    }, ctx.caller);
    assert.equal(disputed.adjudication.outcome, 'disputed');
    assert.equal(disputed.conflictCase.residualRisk, 'unresolved_factual_conflict_requires_experiment');
    assert.equal(disputed.conflictCase.resolution.winnerRef, null);
    assert.equal(disputed.conflictCase.resolution.blocksHighImpact, true);
    assert.equal(disputed.conflictCase.experimentRef, null);
    const ga = await service.getMemoryRecord(ambiguousA.logicalId, ctx.caller);
    const gb = await service.getMemoryRecord(ambiguousB.logicalId, ctx.caller);
    assert.equal(ga.governance, 'disputed');
    assert.equal(gb.governance, 'disputed');
    assert.equal(ga.evidenceTier, 'provisional');
    assert.equal(gb.evidenceTier, 'provisional');
    assert.equal(ga.recallEligible, false);
    // Two single original observations: newer (recency) wins strictly; user statement only loses to original evidence.
    const newer = evaluateConflict({ type: 'factual', scope: 'project', claims: [
      { ref: 'old', claim: 'x', independentKeys: ['k1'], occurredAt: '2026-01-01T00:00:00.000Z' },
      { ref: 'new', claim: 'y', independentKeys: ['k2'], occurredAt: '2026-02-01T00:00:00.000Z' },
    ] });
    assert.equal(newer.outcome, 'winner');
    assert.equal(newer.resolution.winnerRef, 'new');
    const userVsEvidence = evaluateConflict({ type: 'factual', scope: 'project', claims: [
      { ref: 'user', claim: 'the api is up', authorityClass: 'user_directive', sourceTrust: 'user_direct' },
      { ref: 'observed', claim: 'the api is down', independentKeys: ['probe-1'] },
    ] });
    assert.equal(userVsEvidence.outcome, 'winner');
    assert.equal(userVsEvidence.resolution.winnerRef, 'observed');
    const userVsInference = evaluateConflict({ type: 'factual', scope: 'project', claims: [
      { ref: 'user', claim: 'the api is up', authorityClass: 'user_directive', sourceTrust: 'user_direct' },
      { ref: 'guess', claim: 'the api is down', authorityClass: 'model_inference' },
    ] });
    assert.equal(userVsInference.resolution.winnerRef, 'user');
  });
});

test('procedural and value: verified applicable conditions and specificity decide; untrusted observations excluded; value uses only explicit user priority (no success-rate voting)', async () => {
  await withService(async ({ service }) => {
    const ctx = makeCtx(service);
    const vague = await admitRecord(ctx, { claim: 'run unit tests', memoryType: 'rule', recordKind: 'rule', authorityClass: 'procedural_advice' });
    const specific = await admitRecord(ctx, { claim: 'run unit tests on linux ci', memoryType: 'rule', recordKind: 'rule', authorityClass: 'procedural_advice' });
    const both = service.adjudicateConflict({
      type: 'procedural', scope: 'project',
      claims: [
        { ref: vague.versionId, claim: vague.claim, verified: true, conditions: ['linux'], trusted: true },
        { ref: specific.versionId, claim: specific.claim, verified: true, conditions: ['linux', 'ci'], trusted: true },
      ],
    }, ctx.caller);
    assert.equal(both.adjudication.outcome, 'winner');
    assert.equal(both.conflictCase.resolution.winnerRef, specific.versionId);
    assert.equal(both.adjudication.resolution.rule, 'procedural_more_specific_conditions_win');
    const verified = evaluateConflict({ type: 'procedural', scope: 'project', claims: [
      { ref: 'v', claim: 'run tests', verified: true, conditions: ['always'], trusted: true },
      { ref: 'p', claim: 'run lint', verified: false, conditions: ['always'], trusted: true },
    ] });
    assert.equal(verified.resolution.winnerRef, 'v');
    assert.equal(verified.resolution.rule, 'procedural_verified_conditions_beat_provisional');
    const untrusted = evaluateConflict({ type: 'procedural', scope: 'project', claims: [
      { ref: 'web', claim: 'do something', verified: true, conditions: ['always'], trusted: false },
      { ref: 'rule', claim: 'run lint', verified: true, conditions: ['always'], trusted: true },
    ] });
    assert.equal(untrusted.resolution.winnerRef, 'rule');
    assert.equal(untrusted.resolution.rule, 'procedural_untrusted_observation_excluded');
    const coexisting = service.adjudicateConflict({
      type: 'procedural', scope: 'project',
      claims: [
        { ref: vague.versionId, claim: vague.claim, verified: true, conditions: ['same'], trusted: true },
        { ref: specific.versionId, claim: specific.claim, verified: true, conditions: ['same'], trusted: true },
      ],
    }, ctx.caller);
    assert.equal(coexisting.adjudication.outcome, 'disputed');
    assert.equal(coexisting.conflictCase.resolution.modelInvocableBlocked, true);
    // value: explicit priority wins; no priority keeps both alternatives (never newer-wins / success-rate vote).
    const v1 = await admitRecord(ctx, { claim: 'prefer speed over accuracy', memoryType: 'preference', authorityClass: 'user_preference' });
    const v2 = await admitRecord(ctx, { claim: 'prefer accuracy over speed', memoryType: 'preference', authorityClass: 'user_preference' });
    const noPriority = service.adjudicateConflict({
      type: 'value', scope: 'project',
      claims: [
        { ref: v1.versionId, claim: v1.claim, authorityClass: 'user_preference', assertedAt: '2026-01-01T00:00:00.000Z', successRate: 0.95 },
        { ref: v2.versionId, claim: v2.claim, authorityClass: 'user_preference', assertedAt: '2026-02-01T00:00:00.000Z', successRate: 0.1 },
      ],
    }, ctx.caller);
    assert.equal(noPriority.adjudication.outcome, 'coexist');
    assert.equal(noPriority.adjudication.resolution.winnerRef, null);
    assert.deepEqual([...noPriority.conflictCase.resolution.retainedRefs].sort(), [v1.versionId, v2.versionId].sort());
    assert.equal(noPriority.conflictCase.residualRisk, 'value_no_explicit_priority_alternatives_retained');
    const bothAfter = await service.listMemoryRecords(ctx.caller, { scope: 'project' });
    assert.equal(bothAfter.find((entry) => entry.logicalId === v1.logicalId).governance, 'disputed');
    assert.equal(bothAfter.find((entry) => entry.logicalId === v2.logicalId).governance, 'disputed');
    const prioritized = evaluateConflict({ type: 'value', scope: 'project', claims: [
      { ref: 'speed', claim: 'speed', explicitPriority: 2 },
      { ref: 'accuracy', claim: 'accuracy', explicitPriority: 5 },
    ] });
    assert.equal(prioritized.outcome, 'winner');
    assert.equal(prioritized.resolution.winnerRef, 'accuracy');
    const tied = evaluateConflict({ type: 'value', scope: 'project', claims: [
      { ref: 'a', claim: 'a', explicitPriority: 3 },
      { ref: 'b', claim: 'b', explicitPriority: 3 },
    ] });
    assert.equal(tied.outcome, 'tie');
    assert.equal(tied.resolution.winnerRef, null);
  });
});

test('temporal: new valid observations close old validTo keeping history, windows overlap is disputed, and admission auto-invalidates the superseded fact', async () => {
  await withService(async ({ service, clock }) => {
    const ctx = makeCtx(service);
    const oldRecord = await admitRecord(ctx, {
      claim: 'deployment target blue', applicability: { validFrom: '2026-01-01T00:00:00.000Z' }, evidenceTier: 'provisional',
    });
    clock.set('2026-02-01T00:00:00.000Z');
    const newRecord = await admitRecord(ctx, {
      claim: 'deployment target green', applicability: { validFrom: '2026-02-01T00:00:00.000Z' }, evidenceTier: 'provisional',
    });
    const temporal = service.adjudicateConflict({
      type: 'temporal', scope: 'project',
      claims: [
        { ref: oldRecord.versionId, claim: oldRecord.claim, subject: 'deployment', attribute: 'target', isNew: false, validFrom: '2026-01-01T00:00:00.000Z', assertedAt: '2026-01-01T00:00:00.000Z' },
        { ref: newRecord.versionId, claim: newRecord.claim, subject: 'deployment', attribute: 'target', isNew: true, validFrom: '2026-02-01T00:00:00.000Z', assertedAt: '2026-02-01T00:00:00.000Z' },
      ],
    }, ctx.caller);
    assert.equal(temporal.adjudication.outcome, 'winner');
    assert.equal(temporal.conflictCase.resolution.winnerRef, newRecord.versionId);
    assert.equal(temporal.adjudication.resolution.rule, 'temporal_new_valid_observation_closes_old_validTo');
    assert.deepEqual(temporal.adjudication.resolution.closedValidTo, { ref: oldRecord.versionId, from: null, to: '2026-02-01T00:00:00.000Z' });
    assert.equal(temporal.adjudication.resolution.assertedAt, '2026-02-01T00:00:00.000Z');
    assert.ok(temporal.adjudication.resolution.priorValidity[oldRecord.versionId].validFrom === '2026-01-01T00:00:00.000Z');
    const closed = await service.getMemoryRecord(oldRecord.logicalId, ctx.caller);
    assert.equal(closed.governance, 'superseded');
    assert.equal(closed.validity, 'expired');
    assert.equal(closed.applicability.validTo, '2026-02-01T00:00:00.000Z');
    const history = await service.listMemoryRecords(ctx.caller, { includeHistory: true, scope: 'project' });
    const oldVersions = history.filter((entry) => entry.logicalId === oldRecord.logicalId);
    assert.equal(oldVersions.length, 3, 'candidate, provisional and closed applicability versions are never deleted');
    assert.ok(oldVersions.some((entry) => entry.versionId === oldRecord.versionId && entry.applicability.validTo === undefined));
    assert.ok(oldVersions.some((entry) => entry.versionId === closed.versionId && entry.applicability.validTo === '2026-02-01T00:00:00.000Z'));
    // Overlapping explicit windows are disputed, with no unique current fact chosen.
    const overlapOld = await admitRecord(ctx, {
      claim: 'window overlap old', applicability: { validFrom: '2026-01-01T00:00:00.000Z', validTo: '2026-04-01T00:00:00.000Z' }, evidenceTier: 'provisional',
    });
    const overlapNew = await admitRecord(ctx, {
      claim: 'window overlap new', applicability: { validFrom: '2026-02-15T00:00:00.000Z', validTo: '2026-03-15T00:00:00.000Z' }, evidenceTier: 'provisional',
    });
    const overlap = service.adjudicateConflict({
      type: 'temporal', scope: 'project',
      claims: [
        { ref: overlapOld.versionId, claim: overlapOld.claim, subject: 'window', attribute: 'overlap', isNew: false, validFrom: '2026-01-01T00:00:00.000Z', validTo: '2026-04-01T00:00:00.000Z' },
        { ref: overlapNew.versionId, claim: overlapNew.claim, subject: 'window', attribute: 'overlap', isNew: true, validFrom: '2026-02-15T00:00:00.000Z', validTo: '2026-03-15T00:00:00.000Z' },
      ],
    }, ctx.caller);
    assert.equal(overlap.adjudication.outcome, 'disputed');
    assert.equal(overlap.conflictCase.residualRisk, 'temporal_window_overlap_disputed');
    assert.equal(overlap.conflictCase.resolution.winnerRef, null);
    const overlapAfterOld = await service.getMemoryRecord(overlapOld.logicalId, ctx.caller);
    const overlapAfterNew = await service.getMemoryRecord(overlapNew.logicalId, ctx.caller);
    assert.equal(overlapAfterOld.governance, 'disputed');
    assert.equal(overlapAfterNew.governance, 'disputed');
    assert.equal(overlapAfterOld.applicability.validTo, '2026-04-01T00:00:00.000Z', 'a disputed overlap must not rewrite validity windows');
    // Automatic temporal invalidation on admission: same claim key, new valid observation closes old validTo.
    clock.set('2026-03-05T00:00:00.000Z');
    const autoOld = await admitRecord(ctx, { claim: 'cache mode is write-through', evidenceTier: 'provisional' });
    clock.set('2026-03-06T00:00:00.000Z');
    const autoNew = await admitRecord(ctx, { claim: 'cache mode is write-back', evidenceTier: 'provisional' });
    const autoClosed = await service.getMemoryRecord(autoOld.logicalId, ctx.caller);
    assert.equal(autoClosed.governance, 'superseded');
    assert.equal(autoClosed.validity, 'expired');
    assert.equal(autoClosed.applicability.validTo, autoNew.provenance.createdAt);
    const autoCases = service.listConflictCases({ scope: 'project', caller: ctx.caller }).filter((entry) => entry.type === 'temporal' && entry.claimRefs.includes(autoOld.versionId));
    assert.equal(autoCases.length, 1);
    assert.equal(autoCases[0].outcome, 'winner');
    assert.equal(autoCases[0].createdBy, 'policy_engine');
    // Cross-scope conflict adjudication is rejected: a record from another project cannot be pulled into this scope.
    const foreign = await admitRecord({ ...ctx, caller: otherCaller, callerOverride: undefined }, { claim: 'foreign project fact' });
    assert.throws(() => service.adjudicateConflict({
      type: 'factual', scope: 'project',
      claims: [
        { ref: autoNew.versionId, claim: autoNew.claim, independentKeys: ['a'] },
        { ref: foreign.versionId, claim: foreign.claim, independentKeys: ['b'] },
      ],
    }, ctx.caller), (error) => error && error.code === 'MEMORY_SCOPE_INVALID');
    // listConflictCases is scope-authorized: another caller never sees project-1 cases.
    const visibleToOther = service.listConflictCases({ scope: 'project', caller: otherCaller });
    assert.equal(visibleToOther.some((entry) => entry.scope.id === 'proj-1'), false);
  });
});
// ---- world experiments (T11 creates them; command/budget only; results flow back) ----

test('world_experiments: command/budget-only creation, host-run results flow back into verification evidence, budget exhaustion and scope isolation', async () => {
  await withService(async ({ service, dir }) => {
    const ctx = makeCtx(service);
    service.registerVerificationScopeRoot({ scope: { type: 'project', id: 'proj-1' }, rootDir: dir });
    service.registerHostVerificationCommands([{
      commandId: 'unit-tests', kind: 'test', argv: ['pnpm', 'test'], timeoutMs: 5000, outputCap: 1000, maxConcurrency: 1,
    }]);
    const hostCalls = [];
    service.setHostVerificationService({
      hostServiceVersion: 'fake-host/1',
      async run(request) {
        hostCalls.push(request);
        return { exitCode: 0, startedAt: T0, endedAt: T0, output: 'all checks pass', outputHash: 'out-hash-1', workspaceFingerprint: 'fp-1', commit: 'commit-1', hostServiceVersion: 'fake-host/1' };
      },
    });
    const record = await admitRecord(ctx, { claim: 'module alpha unit tests pass', memoryType: 'rule', recordKind: 'rule', evidenceTier: 'candidate' });
    const experiment = service.createWorldExperiment({
      scope: 'project', hypothesisRefs: [record.versionId], discriminatingTest: 'run the unit test command',
      allowedCommandId: 'unit-tests', expectedIfTrue: 'tests pass', expectedIfFalse: 'tests fail',
      budget: { maxRuns: 1, maxTokens: 1000, maxDurationMs: 5000 },
    }, ctx.caller);
    assert.equal(experiment.status, 'planned');
    assert.equal(experiment.runsUsed, 0);
    assert.equal(experiment.allowedCommandId, 'unit-tests');
    assert.deepEqual(experiment.budget, { maxRuns: 1, maxTokens: 1000, maxDurationMs: 5000 });
    assert.equal(experiment.scope.id, 'proj-1');
    assert.deepEqual(service.listWorldExperiments(ctx.caller).map((entry) => entry.id), [experiment.id]);
    assert.equal(service.getWorldExperiment(experiment.id, otherCaller), undefined, 'no cross-scope experiment read');
    assert.deepEqual(service.listWorldExperiments(otherCaller), []);
    // Arbitrary commands / argv / shell / result injection are rejected: only a registered commandId + budget.
    for (const bad of [{ command: 'rm -rf /' }, { argv: ['sh', '-c', 'x'] }, { shell: 'x' }, { result: { passed: true } }]) {
      assert.throws(() => service.createWorldExperiment({
        scope: 'project', hypothesisRefs: [record.versionId], discriminatingTest: 't', allowedCommandId: 'unit-tests', ...bad,
      }, ctx.caller), (error) => error && error.code === 'MEMORY_INVALID_INPUT', JSON.stringify(bad));
    }
    assert.throws(() => service.createWorldExperiment({
      scope: 'project', hypothesisRefs: [record.versionId], discriminatingTest: 't', allowedCommandId: 'not-registered',
    }, ctx.caller), (error) => error && error.code === 'MEMORY_VERIFICATION_COMMAND_NOT_ALLOWED');
    await assert.rejects(() => service.runWorldExperiment(experiment.id, otherCaller), (error) => error && error.code === 'MEMORY_NOT_FOUND');
    const ran = await service.runWorldExperiment(experiment.id, ctx.caller);
    assert.equal(ran.executed, true, JSON.stringify(ran));
    assert.equal(ran.passed, true);
    assert.equal(ran.outcomeClass, 'completed_unverified');
    assert.equal(ran.runId !== null, true);
    assert.equal(ran.experiment.status, 'completed');
    assert.equal(ran.experiment.runsUsed, 1);
    assert.deepEqual(ran.experiment.verificationRunIds, [ran.runId]);
    assert.equal(ran.experiment.result.passed, true);
    assert.equal(ran.experiment.result.runId, ran.runId);
    assert.equal(hostCalls.length, 1);
    assert.equal(hostCalls[0].commandId, 'unit-tests');
    // Result flows back to the promotion-policy verification evidence seam (the policy-engine-only writer).
    assert.equal(ran.verificationEvidence.length, 1);
    assert.equal(ran.verificationEvidence[0].evidence.kind, 'verification_pass');
    assert.equal(ran.verificationEvidence[0].decision.decisionCode, 'promoted_to_provisional');
    assert.equal(ran.verificationEvidence[0].record.evidenceTier, 'provisional');
    const decisions = service.listPolicyDecisions({ memoryVersionId: record.versionId });
    assert.ok(decisions.some((entry) => entry.triggerKind === 'verification_pass' && entry.decisionCode === 'promoted_to_provisional'));
    // Budget exhaustion: no second host run, explicit exhausted status.
    const second = await service.runWorldExperiment(experiment.id, ctx.caller);
    assert.equal(second.executed, false);
    assert.equal(second.reason, 'experiment_budget_exhausted');
    assert.equal(second.experiment.status, 'budget_exhausted');
    assert.equal(hostCalls.length, 1);
  });
});

// ---- deletion / retention / export ----

test('entity mentions, conflict cases and world experiments are exported and hard-deleted with their memory; plugin export copies are scrubbed', async () => {
  await withService(async ({ service, dir }) => {
    const ctx = makeCtx(service);
    service.registerVerificationScopeRoot({ scope: { type: 'project', id: 'proj-1' }, rootDir: dir });
    service.registerHostVerificationCommands([{ commandId: 'unit-tests', kind: 'test', argv: ['pnpm', 'test'], timeoutMs: 5000, outputCap: 1000 }]);
    const remembered = await service.rememberCandidate({ content: 'Zephyr Platform powers the reporting pipeline', kind: 'fact', scope: 'project' }, ctx.caller);
    assert.equal(remembered.accepted, true);
    const recordId = remembered.record.id;
    const entity = service.listEntities(ctx.caller).find((entry) => entry.canonicalName === 'Zephyr Platform');
    assert.ok(entity !== undefined);
    const remembered2 = await service.rememberCandidate({ content: 'ledger writes are append only', kind: 'fact', scope: 'project' }, ctx.caller);
    const conflict = service.adjudicateConflict({
      type: 'factual', scope: 'project',
      claims: [
        { ref: recordId, claim: remembered.record.content, independentKeys: ['a'] },
        { ref: remembered2.record.id, claim: remembered2.record.content, independentKeys: ['b'] },
      ],
    }, ctx.caller);
    const experiment = service.createWorldExperiment({
      scope: 'project', hypothesisRefs: [recordId], discriminatingTest: 'check Zephyr Platform output', allowedCommandId: 'unit-tests',
    }, ctx.caller);
    const exported = await service.exportMemories();
    assert.ok(exported.entities.some((entry) => entry.canonicalName === 'Zephyr Platform'));
    assert.ok(exported.memoryEntities.some((entry) => entry.memoryId === recordId));
    assert.ok(exported.conflictCases.some((entry) => entry.id === conflict.conflictCase.id));
    assert.ok(exported.worldExperiments.some((entry) => entry.id === experiment.id));
    assert.ok(exported.summary.entities >= 1);
    assert.ok(exported.summary.conflictCases >= 1);
    assert.ok(exported.summary.worldExperiments >= 1);
    // A plugin-owned export copy is rewritten when the memory is hard-deleted.
    const copy = await service.createExport();
    const deleted = await service.forget(recordId, 'test delete', ctx.caller, 'project');
    assert.equal(deleted.deleted, true, JSON.stringify(deleted));
    assert.ok((deleted.counts.entityMentions ?? 0) > 0);
    assert.ok((deleted.counts.conflictCases ?? 0) > 0);
    assert.ok((deleted.counts.worldExperiments ?? 0) > 0);
    assert.equal(service.listEntities(ctx.caller).some((entry) => entry.canonicalName === 'Zephyr Platform'), false);
    const after = await service.exportMemories();
    assert.equal(after.memoryEntities.some((entry) => entry.memoryId === recordId), false);
    assert.equal(after.entities.some((entry) => entry.canonicalName === 'Zephyr Platform'), false);
    assert.equal(after.conflictCases.some((entry) => entry.id === conflict.conflictCase.id), false);
    assert.equal(after.worldExperiments.some((entry) => entry.id === experiment.id), false);
    const stale = await service.getExportCopy(copy.id);
    assert.equal(stale.payload.memoryEntities.some((entry) => entry.memoryId === recordId), false);
    assert.equal(stale.payload.worldExperiments.some((entry) => entry.id === experiment.id), false);
    assert.equal(JSON.stringify(stale.payload).includes('Zephyr Platform'), false, 'forgotten entity content must not survive an export copy');
    // ContextMemoryRecord forget cascades its entity mentions and conflict cases too.
    const record = await admitRecord(ctx, { claim: 'Orion Service owns the invoice workflow' });
    const orion = service.listEntities(ctx.caller).find((entry) => entry.canonicalName === 'Orion Service');
    assert.ok(orion !== undefined);
    const recConflict = service.adjudicateConflict({
      type: 'factual', scope: 'project',
      claims: [
        { ref: record.versionId, claim: record.claim, independentKeys: ['a'] },
        { ref: 'some-other-claim', claim: 'unrelated other claim', independentKeys: ['b'] },
      ],
    }, ctx.caller);
    const forgotten = await service.forgetMemoryRecord(record.logicalId, 'test delete', ctx.caller);
    assert.equal(forgotten.deleted, true);
    assert.equal(service.listEntities(ctx.caller).some((entry) => entry.id === orion.id), false);
    assert.equal(service.listConflictCases({ scope: 'project', caller: ctx.caller }).some((entry) => entry.id === recConflict.conflictCase.id), false);
    // Other scope remains untouched by a scoped forget: project 2 cannot see project 1 cases at all.
    assert.equal(service.listConflictCases({ scope: 'project', caller: otherCaller }).some((entry) => entry.scope.id === 'proj-1'), false);
  });
});

test('retention sweep expires source records and removes conflict cases referencing expired versions and their orphan entities', async () => {
  await withService(async ({ service, clock }) => {
    const ctx = makeCtx(service);
    const record = await admitRecord(ctx, { claim: 'Vega System runs nightly jobs' });
    const entity = service.listEntities(ctx.caller).find((entry) => entry.canonicalName === 'Vega System');
    assert.ok(entity !== undefined);
    const conflict = service.adjudicateConflict({
      type: 'factual', scope: 'project',
      claims: [
        { ref: record.versionId, claim: record.claim, independentKeys: ['a'] },
        { ref: 'some-other-claim', claim: 'unrelated other claim', independentKeys: ['b'] },
      ],
    }, ctx.caller);
    assert.ok(service.listConflictCases({ scope: 'project', caller: ctx.caller }).some((entry) => entry.id === conflict.conflictCase.id));
    clock.advance(40 * 86_400_000);
    await service.runRetention();
    const expired = await service.getMemoryRecord(record.logicalId, ctx.caller);
    assert.equal(expired.retentionStatus, 'expired');
    assert.equal(service.listConflictCases({ scope: 'project', caller: ctx.caller }).some((entry) => entry.id === conflict.conflictCase.id), false);
    assert.equal(service.listEntities(ctx.caller).some((entry) => entry.id === entity.id), false);
  });
});
