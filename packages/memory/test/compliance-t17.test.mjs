import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MemoryLedger, CURRENT_SCHEMA_VERSION } from '../dist/ledger.js';
import { MemoryService } from '../dist/service.js';
import { resolveMemoryConfig } from '../dist/contracts.js';
import { V10_COMPLIANCE_GUARD_TABLES, V10_NUMERIC_AUDIT_TABLES } from '../dist/compliance.js';
import { MEMORY_EXPORT_V2_WHITELIST } from '../dist/correct-forget-contracts.js';
import { rawLedgerDatabase } from '../test-support/db-faults.mjs';
import { admitProvisional, hostCaller } from '../test-support/harness.mjs';

const T0 = '2026-03-01T00:00:00.000Z';
const DAY = 86_400_000;
const caller = hostCaller({ userId: 'owner', sessionId: 's1', projectId: 'proj-1', taskId: 'task-1', cwd: '/tmp/demo' });
const otherCaller = hostCaller({ userId: 'other', sessionId: 's2', projectId: 'proj-other', taskId: 'task-other', cwd: '/tmp/other' });
const RAW_SECRET = 'api_key = abcdefghijklmnop';
const RAW_EMAIL = 'alice.compliance@example.com';
const RAW_PHONE = '13800138000';

function manualClock(startIso) {
  let current = Date.parse(startIso);
  return { now() { return new Date(current); }, advance(ms) { current += ms; }, set(iso) { current = Date.parse(iso); } };
}
async function withService(fn, config = {}, clock = manualClock(T0)) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-t17-'));
  const file = join(dir, 'memory.sqlite');
  const ledger = new MemoryLedger(file);
  const service = new MemoryService(ledger, resolveMemoryConfig(config), { clock: clock.now });
  try { return await fn({ service, clock, ledger, file, dir }); }
  finally { try { ledger.close(); } catch {} try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {} }
}
let seq = 0;
async function seedRecord(service, overrides = {}) {
  seq += 1;
  const env = await service.ingestEnvelope({
    schemaVersion: 1, sourceKind: 'local_file', sourceId: 't17-src-' + seq, sourceLocator: '/t17/source-' + seq + '.md', sourceTrust: 'host_verified', scope: 'task',
    chunks: [{ content: 'Compliance evidence fixture ' + seq, locator: '/t17/source-' + seq + '.md#L1', language: 'en' }],
  }, caller);
  assert.equal(env.ok, true, JSON.stringify(env));
  const evidenceId = env.envelope.evidenceIds[0];
  const admitted = await admitProvisional(service, {
    claim: 'Compliance claim fixture ' + seq, memoryType: 'fact', recordKind: 'commitment', scope: 'task',
    context: { taskGoal: 'Keep memory compliant', situation: 'During a compliance test', trigger: 'Evidence arrives', beforeState: 'Old state', action: 'Mutate', outcome: 'Done' },
    evidenceRefs: [{ evidenceId, locator: env.envelope.blocks[0].locator, relation: 'supports', independenceKey: 't17:' + seq }],
    confidenceInterval: { low: 0.5, high: 0.9, n: 1, method: 'test' }, actor: 'agent', explicitKeep: true, evidenceTier: 'provisional',
    ...overrides,
  }, caller);
  assert.equal(admitted.ok, true, JSON.stringify(admitted));
  assert.equal(admitted.accepted, true, JSON.stringify(admitted));
  return { record: admitted.record, evidenceId, envelope: env.envelope };
}
function rowsContaining(ledger, marker) {
  const db = rawLedgerDatabase(ledger);
  const hits = [];
  for (const table of V10_COMPLIANCE_GUARD_TABLES) {
    try {
      for (const row of db.prepare('SELECT * FROM ' + table).all()) {
        if (JSON.stringify(row).includes(marker)) hits.push(table);
      }
    } catch { /* table not present on this partial fixture */ }
  }
  return [...new Set(hits)];
}
function ruleInput(overrides = {}) {
  return { scope: 'task', ruleKind: 'procedural', content: 'Run the compliance suite', condition: 'before merge', trigger: 'merge', action: 'run tests', expectedEffect: 'tests pass', validation: 'unit-tests', confidence: 0.6, ...overrides };
}
function predictionInput(overrides = {}) {
  return { scope: 'task', taskId: 'task-1', mode: 'prediction', statement: 'The compliance check will pass', rawProbability: 0.8, resolutionRule: 'host verification unit-tests exits 0', resolver: 'verification', deadline: '2027-01-01T00:00:00.000Z', questionKey: 't17_deploy_ok', questionVersion: 'v1', modelVersion: 'm1', ...overrides };
}

test('T17/CAP-14 secret+PII: default block rejects with a scoped contentless audit; redact mode stores tokens in observations, pages and world-model rows and never the raw secret', async () => {
  await withService(async ({ service, ledger }) => {
    const { evidenceId } = await seedRecord(service);
    assert.throws(() => service.recordObservation({ statement: 'Contact ' + RAW_EMAIL + ' using ' + RAW_SECRET, evidenceIds: [evidenceId], scope: 'task' }, caller), (error) => error.code === 'MEMORY_CONTENT_BLOCKED');
    assert.equal(service.listObservations(caller, { scope: 'task' }).length, 0, 'a blocked observation is not persisted');
    const audit = await service.listMemoryRecordPrivacyAudit(caller);
    const blocked = audit.find((entry) => entry.targetTable === 'observations' && entry.event === 'blocked');
    assert.ok(blocked, JSON.stringify(audit));
    assert.equal(blocked.category, 'both');
    assert.deepEqual(blocked.fieldPaths, ['$.statement']);
    assert.equal(blocked.scope.type, 'task');
    assert.equal(await service.listMemoryRecordPrivacyAudit(otherCaller).then((entries) => entries.length), 0, 'privacy audit is never cross-scope visible');
    assert.equal(rowsContaining(ledger, RAW_EMAIL).length, 0);
    assert.equal(rowsContaining(ledger, RAW_SECRET).length, 0);
    assert.throws(() => service.createPage({ name: 'blocked-page', scope: 'task', content: 'Reach ' + RAW_EMAIL }, caller), (error) => error.code === 'MEMORY_CONTENT_BLOCKED');
  });
  await withService(async ({ service, ledger }) => {
    const { evidenceId } = await seedRecord(service);
    const observation = service.recordObservation({ statement: 'Contact ' + RAW_EMAIL + ' on ' + RAW_PHONE + ' with ' + RAW_SECRET, evidenceIds: [evidenceId], scope: 'task' }, caller);
    assert.match(observation.statement, /\[REDACTED_PII\]/u);
    assert.match(observation.statement, /\[REDACTED_SECRET\]/u);
    const readObservation = service.getObservation(observation.id, caller);
    assert.equal(readObservation.statement, observation.statement, 'returned redacted view equals the persisted row');
    const page = service.createPage({ name: 'redacted-page', scope: 'task', content: 'Owner ' + RAW_EMAIL + ' secret ' + RAW_SECRET }, caller);
    assert.match(page.content, /\[REDACTED_PII\]/u);
    assert.match(page.content, /\[REDACTED_SECRET\]/u);
    const rule = service.createWorldRule(ruleInput({ content: 'Notify ' + RAW_EMAIL + ' before ' + RAW_SECRET, evidenceRefs: [evidenceId] }), caller);
    const readRule = service.getWorldRule(rule.id, caller);
    assert.match(readRule.content, /\[REDACTED_PII\]/u);
    assert.match(readRule.content, /\[REDACTED_SECRET\]/u);
    const prediction = service.registerWorldPrediction(predictionInput({ statement: 'Notify ' + RAW_EMAIL + ' and keep ' + RAW_SECRET, evidenceRefs: [evidenceId] }), caller);
    assert.match(prediction.statement, /\[REDACTED_PII\]/u);
    assert.match(prediction.statement, /\[REDACTED_SECRET\]/u);
    for (const marker of [RAW_SECRET, RAW_EMAIL, RAW_PHONE]) assert.deepEqual(rowsContaining(ledger, marker), [], 'raw privacy marker survived in a v10 table: ' + marker);
    const audit = await service.listMemoryRecordPrivacyAudit(caller, { limit: 200 });
    for (const table of ['observations', 'pages', 'world_rules', 'world_predictions']) {
      assert.ok(audit.some((entry) => entry.targetTable === table && entry.event === 'redacted'), 'missing redacted audit for ' + table);
    }
    const crossScope = await service.listMemoryRecordPrivacyAudit(otherCaller, { limit: 200 });
    assert.equal(crossScope.length, 0);
  }, { contentPolicy: { secrets: 'redact', pii: 'redact' } });
});

test('T17/CAP-14 retention matrix: every v10 table declares sensitivity+retention; expiry clears derived content and marks observations/pages stale; TTL never outlives source evidence', async () => {
  const clock = manualClock(T0);
  await withService(async ({ service, ledger }) => {
    const db = rawLedgerDatabase(ledger);
    for (const table of V10_COMPLIANCE_GUARD_TABLES) {
      const columns = new Set(db.prepare('PRAGMA table_info(' + table + ')').all().map((column) => column.name));
      assert.ok(columns.has('sensitivity'), table + ' lacks sensitivity');
      assert.ok(columns.has('retention_policy'), table + ' lacks retention_policy');
    }
    const { record, evidenceId } = await seedRecord(service);
    const observation = service.recordObservation({ statement: 'Derived observation for expiry', evidenceIds: [evidenceId], scope: 'task', taskId: 'task-1' }, caller);
    const page = service.createPage({ name: 'expiry-page', scope: 'task', content: 'Derived page for expiry', citations: [{ memoryId: record.logicalId, versionId: record.versionId }] }, caller);
    const rule = service.createWorldRule(ruleInput({ content: 'Rule tied to evidence expiry', evidenceRefs: [evidenceId] }), caller);
    const prediction = service.registerWorldPrediction(predictionInput({ statement: 'Prediction tied to evidence expiry', evidenceRefs: [evidenceId] }), caller);
    service.rebuildMemoryMeta();
    assert.ok(service.listWorldCalibrationStates().length >= 1, 'world calibration derives from the prediction');
    assert.equal(clock.now().getTime(), Date.parse(T0));
    const early = await service.runRetention();
    assert.equal(early.expiredDerivedCount ?? 0, 0, 'nothing expires before the source TTL: ' + JSON.stringify(early.expiredByTable ?? early));
    assert.equal(service.getObservation(observation.id, caller).stale, false);
    assert.equal(service.getPage(page.id, caller).stale, false);
    clock.advance(2 * DAY);
    const report = await service.runRetention();
    assert.ok((report.staleDerivedByTable?.observations ?? 0) >= 1, JSON.stringify(report));
    assert.ok((report.staleDerivedByTable?.pages ?? 0) >= 1, JSON.stringify(report));
    assert.ok((report.expiredDerivedByTable?.world_predictions ?? 0) >= 1, JSON.stringify(report));
    assert.ok((report.expiredDerivedByTable?.world_rules ?? 0) >= 1, JSON.stringify(report));
    const staleObservation = service.getObservation(observation.id, caller);
    assert.equal(staleObservation.stale, true);
    assert.equal(staleObservation.statement, '', 'expired derived observation content is cleared');
    const stalePage = service.getPage(page.id, caller);
    assert.equal(stalePage.stale, true);
    assert.equal(stalePage.content, '', 'expired derived page content is cleared');
    assert.equal(service.getWorldPrediction(prediction.id, caller), undefined);
    assert.equal(service.getWorldRule(rule.id, caller), undefined);
    assert.deepEqual(service.listWorldCalibrationStates(), [], 'world calibration refreshed after prediction removal');
    assert.equal((await service.getMemoryRecord(record.versionId, caller))?.retentionPolicy, 'evidence-30d');
    assert.equal((await service.getMemoryRecord(record.versionId, caller))?.retentionStatus, 'expired');
    for (const table of V10_NUMERIC_AUDIT_TABLES) assert.ok(table.length > 0);
  }, { evidenceRetentionDays: 1 }, clock);
});

test('T17/CAP-14 forget(memoryId) cascades world predictions/rules and derived stale state, then refreshes calibration and meta', async () => {
  await withService(async ({ service, ledger }) => {
    const { record, evidenceId } = await seedRecord(service);
    const observation = service.recordObservation({ statement: 'Observation citing target evidence', evidenceIds: [evidenceId], scope: 'task', taskId: 'task-1' }, caller);
    const page = service.createPage({ name: 'forget-cascade-page', scope: 'task', content: 'Page citing target record', citations: [{ memoryId: record.logicalId, versionId: record.versionId }] }, caller);
    service.createWorldRule(ruleInput({ content: 'Rule tied to forgotten evidence', evidenceRefs: [evidenceId] }), caller);
    const prediction = service.registerWorldPrediction(predictionInput({ statement: 'Prediction tied to forgotten memory', ruleRefs: [record.logicalId], evidenceRefs: [evidenceId] }), caller);
    service.rebuildMemoryMeta();
    assert.ok(service.listWorldCalibrationStates().length >= 1);
    const otherForget = await service.forgetMemoryRecord(record.logicalId, 'cross scope attempt', otherCaller, 'task');
    assert.equal(otherForget.ok, false);
    assert.equal(otherForget.code, 'MEMORY_NOT_FOUND');
    const deleted = await service.forgetMemoryRecord(record.logicalId, 'user requested hard delete', caller, 'task');
    assert.equal(deleted.ok, true, JSON.stringify(deleted));
    assert.equal(deleted.counts.worldPredictions, 1, JSON.stringify(deleted.counts));
    assert.equal(deleted.counts.worldRules, 1, JSON.stringify(deleted.counts));
    assert.ok((deleted.counts.observationsStale ?? 0) >= 1, JSON.stringify(deleted.counts));
    assert.ok((deleted.counts.pagesStale ?? 0) >= 1, JSON.stringify(deleted.counts));
    assert.equal(await service.getMemoryRecord(record.logicalId, caller), undefined);
    assert.equal(service.getWorldPrediction(prediction.id, caller), undefined);
    assert.equal(service.listWorldRules(caller, { includeHistory: true }).length, 0);
    assert.equal(service.getObservation(observation.id, caller).stale, true);
    assert.equal(service.getPage(page.id, caller).stale, true);
    assert.deepEqual(service.listWorldCalibrationStates(), [], 'world calibration refreshed after prediction deletion');
    assert.deepEqual(service.listMemoryMeta(), [], 'memory_meta refreshed after prediction deletion');
    const audits = service.listMemoryRecordDeletionAudits(caller, { logicalId: record.logicalId });
    assert.ok(audits.length >= 1);
    assert.equal(JSON.stringify(audits).includes('Observation citing target evidence'), false);
    assert.equal(JSON.stringify(audits).includes('Page citing target record'), false);
  });
});

test('T17/CAP-14 delete task/session clears world predictions and refreshed derived state, leaving only numeric cascade audit', async () => {
  await withService(async ({ service }) => {
    const { record, evidenceId } = await seedRecord(service);
    const observation = service.recordObservation({ statement: 'Task deletion observation text', evidenceIds: [evidenceId], scope: 'task', taskId: 'task-1' }, caller);
    const prediction = service.registerWorldPrediction(predictionInput({ statement: 'Task deletion prediction', evidenceRefs: [evidenceId] }), caller);
    assert.equal(service.listWorldCalibrationStates().length >= 1, true);
    const deleted = service.deleteTaskData('task-1', caller);
    assert.equal(deleted.ok, true, JSON.stringify(deleted));
    assert.ok((deleted.counts.world_predictions ?? 0) >= 1, JSON.stringify(deleted.counts));
    assert.ok((deleted.counts.observations ?? 0) >= 1, JSON.stringify(deleted.counts));
    assert.equal(service.getWorldPrediction(prediction.id, caller), undefined);
    assert.equal(service.getObservation(observation.id, caller), undefined);
    assert.deepEqual(service.listWorldCalibrationStates(), []);
    assert.deepEqual(service.listMemoryMeta(), []);
    assert.ok(await service.getMemoryRecord(record.logicalId, caller) !== undefined, 'persistent memory records are not deleted by task data deletion');
    const audits = service.listMemoryCascadeAudits(caller, { targetRef: 'task-1' });
    assert.ok(audits.some((audit) => audit.auditKind === 'task_delete' && audit.outcome === 'deleted'));
    assert.equal(JSON.stringify(audits).includes('Task deletion observation text'), false);
    assert.equal(JSON.stringify(audits).includes('Task deletion prediction'), false);
  });
});

test('T17/CAP-14 export v2 whitelist keeps provenance/version, excludes derived content, round-trips and rejects old/malformed/derived imports', async () => {
  const exported = { value: null };
  await withService(async ({ service }) => {
    const { record, evidenceId } = await seedRecord(service);
    const corrected = await service.memoryCorrect({ id: record.logicalId, content: 'Compliance corrected claim', evidenceRefs: [evidenceId], reason: 'new evidence' }, caller);
    assert.equal(corrected.applied, true, JSON.stringify(corrected));
    service.recordObservation({ statement: 'Derived observation must not export', evidenceIds: [evidenceId], scope: 'task', taskId: 'task-1' }, caller);
    service.createPage({ name: 'export-page', scope: 'task', content: 'Derived page must not export', citations: [{ memoryId: record.logicalId, versionId: corrected.record.versionId }] }, caller);
    service.registerWorldPrediction(predictionInput({ statement: 'Derived prediction must not export', evidenceRefs: [evidenceId] }), caller);
    service.upsertEntity({ name: 'Acme Rocket', entityType: 'organization', aliases: ['Acme'], scope: 'task' }, caller);
    const payload = await service.exportMemories();
    exported.value = payload;
    assert.equal(payload.formatVersion, 2);
    assert.equal(payload.includesSecrets, false);
    for (const key of Object.keys(payload)) assert.ok(MEMORY_EXPORT_V2_WHITELIST.includes(key), 'non-whitelisted top-level key: ' + key);
    for (const key of ['observations', 'pages', 'page_revisions', 'calibration_state', 'memory_meta', 'worldPredictions', 'worldRules', 'decisionRuns', 'recallAttributions', 'memoryCredit', 'taskStates']) assert.equal(Object.hasOwn(payload, key), false, 'derived/state key exported: ' + key);
    assert.equal(JSON.stringify(payload).includes('Derived observation must not export'), false);
    assert.equal(JSON.stringify(payload).includes('Derived page must not export'), false);
    assert.equal(JSON.stringify(payload).includes('Derived prediction must not export'), false);
    const versions = payload.memoryRecords.filter((entry) => entry.logicalId === record.logicalId).sort((a, b) => a.version - b.version);
    assert.equal(versions.length, 3);
    assert.equal(versions[1].version, 2);
    assert.ok(versions[1].provenance.supersedes.includes(versions[0].versionId));
    assert.equal(versions[1].provenance.actor, 'policy_engine');
    assert.ok(payload.entities?.some((entry) => entry.canonicalName === 'Acme Rocket'), 'whitelisted entity metadata exported');
  });
  const original = exported.value;
  await withService(async ({ service }) => {
    const imported = await service.importMemories(original);
    assert.equal(imported.ok, true, JSON.stringify(imported));
    assert.equal(imported.sourceSchemaVersion, 10);
    const roundTrip = await service.exportMemories();
    assert.deepEqual(roundTrip.memoryRecords, original.memoryRecords, 'version chain and provenance round-trip');
    assert.deepEqual(roundTrip.commitments, original.commitments);
    assert.deepEqual(roundTrip.entities, original.entities);
    assert.deepEqual(roundTrip.entityAliases, original.entityAliases);
    const latest = original.memoryRecords.find((entry) => entry.logicalId === original.memoryRecords[0].logicalId && entry.version === 2);
    const stored = await service.getMemoryRecord(latest.versionId, caller);
    assert.equal(stored.claim, latest.claim);
    assert.deepEqual(stored.provenance.supersedes, latest.provenance.supersedes);
    assert.equal(stored.provenance.generatorVersion, latest.provenance.generatorVersion);
    const oldFormat = { ...original, formatVersion: 1 };
    delete oldFormat.memoryRecords; delete oldFormat.entities; delete oldFormat.entityAliases; delete oldFormat.memoryEntities; delete oldFormat.conflictCases; delete oldFormat.worldExperiments;
    const upgraded = await withService(async ({ service: fresh }) => fresh.importMemories(oldFormat));
    assert.equal(upgraded.ok, true, JSON.stringify(upgraded));
    assert.match(upgraded.code, /OK/u);
    const rejectedVersion = await withService(async ({ service: fresh }) => fresh.importMemories({ ...original, formatVersion: 3 }));
    assert.equal(rejectedVersion.ok, false);
    const rejectedDerived = await withService(async ({ service: fresh }) => fresh.importMemories({ ...original, observations: [] }));
    assert.equal(rejectedDerived.ok, false);
    assert.ok(rejectedDerived.errors.some((error) => error.code === 'derived-not-importable' && error.path === '$.observations'));
    const rejectedUnknown = await withService(async ({ service: fresh }) => fresh.importMemories({ ...original, surprise: 1 }));
    assert.equal(rejectedUnknown.ok, false);
    assert.ok(rejectedUnknown.errors.some((error) => error.code === 'unknown-field'));
    const dangling = structuredClone(original);
    const second = dangling.memoryRecords.find((entry) => entry.version === 2);
    second.provenance.supersedes = ['ver_missing_t17'];
    const rejectedProvenance = await withService(async ({ service: fresh }) => fresh.importMemories(dangling));
    assert.equal(rejectedProvenance.ok, false);
    assert.ok(rejectedProvenance.errors.some((error) => error.code === 'dangling-version-reference'));
    const missingProvenance = structuredClone(original); delete missingProvenance.memoryRecords[0].provenance;
    const rejectedMissing = await withService(async ({ service: fresh }) => fresh.importMemories(missingProvenance));
    assert.equal(rejectedMissing.ok, false);
  });
});

test('T17/CAP-14 v9->v10 migrates every new table/index and compliance column in one atomic step, preserves v9 data, and fails closed on rollback', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-t17-migrate-'));
  const file = join(dir, 'memory.sqlite');
  try {
    let ledger = new MemoryLedger(file);
    let service = new MemoryService(ledger, resolveMemoryConfig({}), { clock: () => new Date(T0) });
    const legacy = await service.rememberCandidate({ kind: 'fact', content: 'pre-v10 legacy commitment marker', scope: 'user' }, caller);
    assert.equal(legacy.accepted, true);
    const confirmed = await service.confirm(legacy.record.id, 'confirm legacy', caller, 'user');
    assert.equal(confirmed.ok, true);
    const env = await service.ingestEnvelope({ schemaVersion: 1, sourceKind: 'local_file', sourceId: 'legacy-envelope-t17', sourceLocator: '/legacy/t17.md', sourceTrust: 'host_verified', scope: 'user', scopeConfirmed: true, chunks: [{ content: 'legacy envelope content marker', locator: '/legacy/t17.md#L1' }] }, caller);
    assert.equal(env.ok, true, JSON.stringify(env));
    const envelopeId = env.envelope.id;
    const raw = rawLedgerDatabase(ledger);
    raw.exec('PRAGMA foreign_keys = OFF');
    for (const table of V10_COMPLIANCE_GUARD_TABLES) raw.exec('DROP TABLE IF EXISTS ' + table);
    raw.exec("UPDATE schema_meta SET value = '9' WHERE key = 'schema_version'");
    raw.exec('PRAGMA user_version = 9');
    ledger.close();
    // raw DB handle is closed with the ledger; open the file separately to prove the on-disk v9 state.
    const v9 = new DatabaseSync(file);
    assert.equal(v9.prepare('PRAGMA user_version').get().user_version, 9);
    assert.equal(v9.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name='memory_records'").get().n, 0);
    v9.close();
    ledger = new MemoryLedger(file);
    assert.equal(ledger.schemaVersion, CURRENT_SCHEMA_VERSION);
    assert.equal(ledger.schemaVersion, 10);
    const after = rawLedgerDatabase(ledger);
    assert.equal(after.prepare('PRAGMA user_version').get().user_version, 10);
    for (const table of V10_COMPLIANCE_GUARD_TABLES) {
      const columns = new Set(after.prepare('PRAGMA table_info(' + table + ')').all().map((column) => column.name));
      assert.ok(columns.has('sensitivity'), table + ' missing after migration');
      assert.ok(columns.has('retention_policy'), table + ' missing retained policy after migration');
    }
    for (const index of ['idx_world_predictions_deadline', 'idx_reflection_episodes_trigger', 'idx_calibration_state_split', 'idx_memory_skill_versions_skill', 'idx_world_calibration_gate', 'idx_recall_attributions_version']) {
      assert.ok(after.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='index' AND name=?").get(index), 'missing migrated index ' + index);
    }
    assert.ok(new Set(after.prepare('PRAGMA table_info(memory_record_privacy_audit)').all().map((column) => column.name)).has('target_table'));
    service = new MemoryService(ledger, resolveMemoryConfig({}), { clock: () => new Date(T0) });
    const old = await service.get(legacy.record.id, caller, { scope: 'user' });
    assert.equal(old.content, 'pre-v10 legacy commitment marker');
    assert.equal((await service.getEvidence(legacy.record.evidence.id, caller, { scope: 'user' })).excerpt.length > 0, true);
    assert.ok(await service.getEnvelope(envelopeId, caller));
    const payload = await service.exportMemories();
    assert.equal(payload.formatVersion, 2);
    assert.equal(payload.includesSecrets, false);
    assert.ok(payload.commitments.some((entry) => entry.id === legacy.record.id));
    const goal = await service.defineGoalSpec({ taskId: 'post-migration-task', statement: 'evaluation works after migration', goalAuthority: 'user_explicit', criteria: [{ id: 'c1', weight: 1, kind: 'assertion', check: 'c1' }] });
    assert.ok(goal.id.length > 0);
    ledger.close();
    // Failure gating: a conflicting v10 object rolls back the complete migration and keeps user_version=9.
    const failedFile = join(dir, 'failed.sqlite');
    let failedLedger = new MemoryLedger(failedFile);
    let failedService = new MemoryService(failedLedger, resolveMemoryConfig({}), { clock: () => new Date(T0) });
    const legacy2 = await failedService.rememberCandidate({ kind: 'fact', content: 'legacy survives failed migration', scope: 'user' }, caller);
    assert.equal(legacy2.accepted, true);
    const fraw = rawLedgerDatabase(failedLedger);
    fraw.exec('PRAGMA foreign_keys = OFF');
    for (const table of V10_COMPLIANCE_GUARD_TABLES) fraw.exec('DROP TABLE IF EXISTS ' + table);
    fraw.exec('CREATE VIEW world_predictions AS SELECT 1 AS conflicting_view');
    fraw.exec("UPDATE schema_meta SET value = '9' WHERE key = 'schema_version'");
    fraw.exec('PRAGMA user_version = 9');
    failedLedger.close();
    assert.throws(() => new MemoryLedger(failedFile), (error) => error.code === 'MEMORY_MIGRATION_FAILED');
    const check = new DatabaseSync(failedFile);
    assert.equal(check.prepare('PRAGMA user_version').get().user_version, 9, 'failed migration keeps the old user_version');
    assert.equal(check.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name IN ('memory_records','observations','world_rules','reflection_episodes')").get().n, 0, 'no partial v10 table leaks from the failed migration');
    assert.equal(check.prepare('SELECT content FROM commitments WHERE id = ?').get(legacy2.record.id).content, 'legacy survives failed migration');
    check.close();
    void failedService;
  } finally { try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* OS cleanup */ } }
});
