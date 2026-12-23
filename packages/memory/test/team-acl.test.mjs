import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryLedger, CURRENT_SCHEMA_VERSION } from '../dist/ledger.js';
import { MemoryService } from '../dist/service.js';
import { resolveMemoryConfig } from '../dist/contracts.js';
import { admitProvisional, hostCaller } from '../test-support/harness.mjs';

const T0 = '2026-03-01T00:00:00.000Z';
const DAY = 86_400_000;
const owner = hostCaller({ userId: 'owner', sessionId: 's-owner', projectId: 'proj-owner', taskId: 'task-owner', cwd: '/tmp/owner' });
const writer = hostCaller({ userId: 'writer', sessionId: 's-writer', projectId: 'proj-writer', taskId: 'task-writer', cwd: '/tmp/writer' });
const reader = hostCaller({ userId: 'reader', sessionId: 's-reader', projectId: 'proj-reader', taskId: 'task-reader', cwd: '/tmp/reader' });
const stranger = hostCaller({ userId: 'stranger', sessionId: 's-stranger', projectId: 'proj-stranger', taskId: 'task-stranger', cwd: '/tmp/stranger' });

function manualClock(startIso) {
  let current = Date.parse(startIso);
  return { now() { return new Date(current); }, advance(ms) { current += ms; } };
}
async function withService(fn, config = {}, clock = manualClock(T0)) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-t16-team-'));
  const file = join(dir, 'memory.sqlite');
  const ledger = new MemoryLedger(file);
  const service = new MemoryService(ledger, resolveMemoryConfig(config), { clock: clock.now });
  try { return await fn({ service, clock, ledger, file, dir }); }
  finally { try { ledger.close(); } catch {} try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {} }
}
let seq = 0;
async function seedEvidence(service, caller, marker = 'team marker') {
  seq += 1;
  const env = await service.ingestEnvelope({ schemaVersion: 1, sourceKind: 'local_file', sourceId: 't16-team-src-' + seq, sourceLocator: '/t16/team-' + seq + '.md', sourceTrust: 'host_verified', scope: 'task', chunks: [{ content: marker + ' #' + seq, locator: '/t16/team-' + seq + '.md#L1', language: 'en' }] }, caller);
  assert.equal(env.ok, true, JSON.stringify(env));
  return { evidenceId: env.envelope.evidenceIds[0], locator: env.envelope.blocks[0].locator, envelope: env.envelope };
}
async function admitSpaceRecord(service, spaceId, caller, evidence, overrides = {}) {
  const admitted = await admitProvisional(service, {
    claim: 'Team space claim ' + seq + ' with marker zebra', memoryType: 'fact', recordKind: 'commitment', scope: { type: 'team', id: spaceId },
    context: { taskGoal: 'Share team knowledge', situation: 'Team member working', trigger: 'Evidence arrives', beforeState: 'No record', action: 'Admit record', outcome: 'Shared' },
    evidenceRefs: [{ evidenceId: evidence.evidenceId, locator: evidence.locator, relation: 'supports', independenceKey: 't16:team:' + seq }],
    confidenceInterval: { low: 0.5, high: 0.9, n: 1, method: 'test' }, actor: 'writer', explicitKeep: true, evidenceTier: 'provisional',
    spaceId, ...overrides,
  }, caller);
  return admitted;
}
function teamSpace(service, who = owner, name = 'Team Alpha') {
  return service.createMemorySpace({ name, type: 'team' }, who);
}

test('T16/CAP-15 AC-CAP-15-N1 owner creates a team space, grants writer/reader/agent/role members, and member reads/search intersect membership', async () => {
  await withService(async ({ service }) => {
    const space = teamSpace(service);
    assert.equal(space.type, 'team'); assert.equal(space.ownerId, 'owner'); assert.equal(space.name, 'Team Alpha'); assert.ok(space.id.length > 0);
    assert.deepEqual(service.listMemorySpaces(owner).map((s) => s.id), [space.id]);
    assert.equal(service.getMemorySpace(space.id, owner).ownerId, 'owner');
    assert.equal(service.getMemorySpace(space.id, stranger), undefined);
    const writerGrant = service.grantSpaceMember(space.id, { principalType: 'user', principalId: 'writer', role: 'writer' }, owner);
    assert.equal(writerGrant.ok, true, JSON.stringify(writerGrant));
    assert.deepEqual(Object.keys(writerGrant.member).sort(), ['createdAt', 'principalId', 'principalType', 'revokedAt', 'role', 'spaceId']);
    assert.equal(writerGrant.member.revokedAt, null); assert.equal(writerGrant.member.role, 'writer');
    assert.equal(service.grantSpaceMember(space.id, { principalType: 'user', principalId: 'reader', role: 'reader' }, owner).ok, true);
    assert.equal(service.grantSpaceMember(space.id, { principalType: 'agent', principalId: 'agent-7', role: 'reader' }, owner).ok, true);
    assert.equal(service.grantSpaceMember(space.id, { principalType: 'role', principalId: 'analyst', role: 'reader' }, owner).ok, true);
    assert.equal(service.listSpaceMembers(space.id, owner).length, 5);
    assert.equal(service.listSpaceMembers(space.id, stranger).length, 0);
    const evidence = await seedEvidence(service, writer, 'team owner evidence');
    const admitted = await admitSpaceRecord(service, space.id, writer, evidence);
    assert.equal(admitted.ok, true, JSON.stringify(admitted)); assert.equal(admitted.accepted, true, JSON.stringify(admitted));
    const record = admitted.record;
    assert.equal(record.spaceId, space.id); assert.deepEqual(record.scope, { type: 'team', id: space.id });
    assert.equal(record.provenance.actor, 'policy_engine'); assert.equal(record.originRef, undefined);
    for (const who of [owner, writer, reader]) {
      const loaded = service.getSpaceMemoryRecord(space.id, record.logicalId, who);
      assert.equal(loaded?.claim, record.claim, 'member should read: ' + who.userId);
      assert.equal(loaded.spaceId, space.id);
      const found = service.searchSpaceMemory(who, { query: 'zebra', spaceId: space.id });
      assert.equal(found.ok, true, JSON.stringify(found)); assert.equal(found.spaceIds.length, 1); assert.equal(found.spaceIds[0], space.id);
      assert.ok(found.items.some((item) => item.logicalId === record.logicalId), 'member search finds record: ' + who.userId);
    }
    assert.equal(service.listSpaceMemoryRecords(space.id, reader).length, 1);
    const agentCaller = hostCaller({ userId: 'host-user', agentId: 'agent-7', sessionId: 's-agent', taskId: 'task-agent' });
    assert.equal(service.getSpaceMemoryRecord(space.id, record.versionId, agentCaller)?.logicalId, record.logicalId, 'agent principal membership applies');
    const roleCaller = hostCaller({ userId: 'other-user', roles: ['analyst'], sessionId: 's-role', taskId: 'task-role' });
    assert.equal(service.getSpaceMemoryRecord(space.id, record.logicalId, roleCaller)?.logicalId, record.logicalId, 'role principal membership applies');
  });
});

test('T16/CAP-15 AC-CAP-15-N2 unauthorized read/write/share/cross-space search are rejected and team records never leak through ordinary scope reads', async () => {
  await withService(async ({ service }) => {
    const space = teamSpace(service);
    assert.equal(service.grantSpaceMember(space.id, { principalType: 'user', principalId: 'writer', role: 'writer' }, owner).ok, true);
    assert.equal(service.grantSpaceMember(space.id, { principalType: 'user', principalId: 'reader', role: 'reader' }, owner).ok, true);
    const evidence = await seedEvidence(service, writer, 'private team marker');
    const admitted = await admitSpaceRecord(service, space.id, writer, evidence);
    assert.equal(admitted.ok, true, JSON.stringify(admitted));
    const record = admitted.record;
    // non-owner share is denied; reader cannot write.
    const writerShare = service.grantSpaceMember(space.id, { principalType: 'user', principalId: 'stranger', role: 'reader' }, writer);
    assert.equal(writerShare.ok, false); assert.equal(writerShare.code, 'MEMORY_SPACE_FORBIDDEN');
    assert.equal(service.revokeSpaceMember(space.id, { principalType: 'user', principalId: 'reader' }, writer).ok, false);
    const readerEvidence = await seedEvidence(service, reader, 'reader evidence');
    const readerWrite = await admitSpaceRecord(service, space.id, reader, readerEvidence);
    assert.equal(readerWrite.ok, false); assert.equal(readerWrite.code, 'MEMORY_SPACE_FORBIDDEN');
    assert.equal(service.listSpaceMemoryRecords(space.id, owner).length, 1, 'denied write leaves no record');
    // stranger cannot read or search any space.
    assert.equal(service.getSpaceMemoryRecord(space.id, record.logicalId, stranger), undefined);
    assert.equal(service.getSpaceMemoryRecord(space.id, record.versionId, stranger), undefined);
    assert.deepEqual(service.listSpaceMemoryRecords(space.id, stranger), []);
    const denied = service.searchSpaceMemory(stranger, { spaceId: space.id, query: 'marker' });
    assert.equal(denied.ok, false); assert.equal(denied.code, 'MEMORY_SPACE_FORBIDDEN'); assert.deepEqual(denied.items, []);
    assert.equal(JSON.stringify(denied).includes('private team marker'), false, 'denied search leaks no content');
    // cross-space search: a writer of space A cannot query space B.
    const otherSpace = teamSpace(service, owner, 'Team Beta');
    const cross = service.searchSpaceMemory(writer, { spaceIds: [space.id, otherSpace.id], query: 'marker' });
    assert.equal(cross.ok, false); assert.equal(cross.code, 'MEMORY_SPACE_FORBIDDEN'); assert.deepEqual(cross.items, []);
    // ordinary scope APIs must not see team-scoped records for any caller (including the owner).
    assert.equal(await service.getMemoryRecord(record.logicalId, owner), undefined);
    assert.equal(await service.getMemoryRecord(record.versionId, reader), undefined);
    assert.deepEqual(await service.listMemoryRecords(owner), []);
    assert.deepEqual(await service.listMemoryUnitViews(owner), []);
    // reader cannot copy into a space or delete from it.
    const copied = service.copyMemoryRecordToSpace({ sourceRef: record.logicalId, targetSpaceId: space.id }, reader);
    assert.equal(copied.ok, false); assert.equal(copied.code, 'MEMORY_SPACE_FORBIDDEN');
    const deleted = await service.forgetSpaceMemoryRecord(space.id, record.logicalId, 'reader attempt', reader);
    assert.equal(deleted.ok, false); assert.equal(deleted.code, 'MEMORY_SPACE_FORBIDDEN');
    assert.equal(service.getSpaceMemoryRecord(space.id, record.logicalId, owner)?.logicalId, record.logicalId);
  });
});

test('T16/CAP-15 AC-CAP-15-N3 revocation takes effect immediately, unknown principals are rejected, and regrant is audited', async () => {
  await withService(async ({ service }) => {
    const space = teamSpace(service);
    service.grantSpaceMember(space.id, { principalType: 'user', principalId: 'writer', role: 'writer' }, owner);
    const evidence = await seedEvidence(service, writer, 'revocation evidence marker');
    const admitted = await admitSpaceRecord(service, space.id, writer, evidence);
    assert.equal(admitted.ok, true, JSON.stringify(admitted));
    const record = admitted.record;
    assert.ok(service.getSpaceMemoryRecord(space.id, record.logicalId, writer));
    assert.equal(service.grantSpaceMember(space.id, { principalType: 'alien', principalId: 'x', role: 'reader' }, owner).ok, false);
    assert.equal(service.grantSpaceMember(space.id, { principalType: 'user', principalId: 'x', role: 'admin' }, owner).ok, false);
    const revoked = service.revokeSpaceMember(space.id, { principalType: 'user', principalId: 'writer' }, owner);
    assert.equal(revoked.ok, true, JSON.stringify(revoked)); assert.notEqual(revoked.member.revokedAt, null);
    // immediate: the very next call observes revocation; no cached membership is used.
    assert.equal(service.getSpaceMemoryRecord(space.id, record.logicalId, writer), undefined);
    assert.deepEqual(service.listSpaceMemoryRecords(space.id, writer), []);
    const afterRevoke = service.searchSpaceMemory(writer, { spaceId: space.id, query: 'marker' });
    assert.equal(afterRevoke.ok, false); assert.equal(afterRevoke.code, 'MEMORY_SPACE_FORBIDDEN');
    const writeAfterRevoke = await admitSpaceRecord(service, space.id, writer, await seedEvidence(service, writer, 'after revoke'));
    assert.equal(writeAfterRevoke.ok, false); assert.equal(writeAfterRevoke.code, 'MEMORY_SPACE_FORBIDDEN');
    assert.ok(service.getSpaceMemoryRecord(space.id, record.logicalId, owner));
    assert.equal(service.revokeSpaceMember(space.id, { principalType: 'user', principalId: 'writer' }, owner).code, 'MEMORY_SPACE_MEMBER_NOT_FOUND');
    // owner cannot be revoked away into an orphaned space.
    assert.equal(service.revokeSpaceMember(space.id, { principalType: 'user', principalId: 'owner' }, owner).code, 'MEMORY_SPACE_OWNER_PROTECTED');
    // regrant restores access.
    assert.equal(service.grantSpaceMember(space.id, { principalType: 'user', principalId: 'writer', role: 'reader' }, owner).ok, true);
    assert.equal(service.getSpaceMemoryRecord(space.id, record.logicalId, writer)?.logicalId, record.logicalId);
    const actions = service.listSpaceAudit(space.id, owner).map((entry) => entry.action);
    assert.equal(actions.filter((action) => action === 'member_granted').length, 2);
    assert.equal(actions.filter((action) => action === 'member_revoked').length, 1);
    assert.ok(actions.includes('space_created'));
    assert.equal(service.listSpaceAudit(space.id, stranger).length, 0);
  });
});

test('T16/CAP-15 AC-CAP-15-N4 deleting a space record cascades it with audit and respects retention without removing membership history', async () => {
  const clock = manualClock(T0);
  await withService(async ({ service }) => {
    const space = teamSpace(service);
    service.grantSpaceMember(space.id, { principalType: 'user', principalId: 'writer', role: 'writer' }, owner);
    const evidence = await seedEvidence(service, owner, 'retention team marker');
    const admitted = await admitSpaceRecord(service, space.id, owner, evidence);
    assert.equal(admitted.ok, true, JSON.stringify(admitted));
    const record = admitted.record;
    assert.ok(service.listSpaceAudit(space.id, owner).some((entry) => entry.action === 'record_admitted'));
    const denied = await service.forgetSpaceMemoryRecord(space.id, record.logicalId, 'stranger', stranger);
    assert.equal(denied.ok, false); assert.equal(denied.code, 'MEMORY_SPACE_FORBIDDEN');
    const forgotten = await service.forgetSpaceMemoryRecord(space.id, record.logicalId, 'user requested forget', owner);
    assert.equal(forgotten.ok, true, JSON.stringify(forgotten)); assert.equal(forgotten.deleted, true);
    assert.equal(service.getSpaceMemoryRecord(space.id, record.logicalId, owner), undefined);
    assert.deepEqual(service.listSpaceMemoryRecords(space.id, owner), []);
    assert.equal(JSON.stringify(forgotten).includes(record.claim), false, 'deletion audit is content-free');
    const audit = service.listSpaceAudit(space.id, owner);
    assert.ok(audit.some((entry) => entry.action === 'record_forgotten'));
    assert.equal(JSON.stringify(audit).includes(record.claim), false, 'space audit never stores claim content');
    assert.ok(service.getMemorySpace(space.id, owner), 'space metadata survives record deletion');
    // retention: expired records are cleared while space membership/audit metadata remains available.
    const second = await admitSpaceRecord(service, space.id, owner, await seedEvidence(service, owner, 'second retention marker'));
    assert.equal(second.ok, true, JSON.stringify(second));
    clock.advance(31 * DAY);
    const report = await service.runRetention();
    assert.ok(report.expiredMemoryRecordCount >= 1, JSON.stringify(report));
    const expired = service.getSpaceMemoryRecord(space.id, second.record.logicalId, owner);
    assert.equal(expired.retentionStatus, 'expired'); assert.equal(expired.claim, '');
    assert.equal(expired.spaceId, space.id); assert.ok(service.getMemorySpace(space.id, owner));
    assert.ok(service.listSpaceAudit(space.id, owner).some((entry) => entry.action === 'space_created'));
  }, {}, clock);
});

test('T16/CAP-15 AC-CAP-15-N5 cross-space copy creates a new logical record with originRef and the copy round-trips export/import', async () => {
  const exported = { value: null };
  let copyId; let sourceId; let spaceA; let spaceB;
  await withService(async ({ service }) => {
    spaceA = teamSpace(service, owner, 'Team A');
    spaceB = teamSpace(service, owner, 'Team B');
    service.grantSpaceMember(spaceA.id, { principalType: 'user', principalId: 'writer', role: 'writer' }, owner);
    service.grantSpaceMember(spaceB.id, { principalType: 'user', principalId: 'writer', role: 'writer' }, owner);
    service.grantSpaceMember(spaceB.id, { principalType: 'user', principalId: 'reader', role: 'reader' }, owner);
    const evidence = await seedEvidence(service, owner, 'copy source marker');
    const admitted = await admitSpaceRecord(service, spaceA.id, owner, evidence);
    assert.equal(admitted.ok, true, JSON.stringify(admitted));
    const source = admitted.record; sourceId = source.logicalId;
    // a reader in the target cannot copy; a non-member cannot either.
    assert.equal(service.copyMemoryRecordToSpace({ sourceRef: source.logicalId, targetSpaceId: spaceB.id }, reader).code, 'MEMORY_SPACE_FORBIDDEN');
    assert.equal(service.copyMemoryRecordToSpace({ sourceRef: source.logicalId, targetSpaceId: spaceB.id }, stranger).code, 'MEMORY_SPACE_FORBIDDEN');
    const copied = service.copyMemoryRecordToSpace({ sourceRef: source.logicalId, targetSpaceId: spaceB.id }, owner);
    assert.equal(copied.ok, true, JSON.stringify(copied));
    const copy = copied.record; copyId = copy.logicalId;
    assert.notEqual(copy.logicalId, source.logicalId); assert.notEqual(copy.versionId, source.versionId);
    assert.equal(copy.version, 1); assert.deepEqual(copy.scope, { type: 'team', id: spaceB.id });
    assert.equal(copy.spaceId, spaceB.id); assert.equal(copy.originRef, source.logicalId + '@' + source.versionId);
    assert.equal(copied.originRef, copy.originRef); assert.equal(copied.sourceLogicalId, source.logicalId); assert.equal(copied.sourceVersionId, source.versionId);
    assert.equal(copy.claim, source.claim); assert.equal(copy.provenance.actor, 'owner');
    // source is unchanged and still in its own space; the copy is only in target.
    const original = service.getSpaceMemoryRecord(spaceA.id, source.logicalId, owner);
    assert.deepEqual(original, source);
    assert.equal(service.getSpaceMemoryRecord(spaceB.id, source.logicalId, owner), undefined);
    assert.equal(service.getSpaceMemoryRecord(spaceA.id, copy.logicalId, owner), undefined);
    assert.ok(service.searchSpaceMemory(owner, { spaceId: spaceB.id, query: 'zebra' }).items.some((item) => item.logicalId === copy.logicalId));
    assert.ok(!service.searchSpaceMemory(owner, { spaceId: spaceA.id, query: 'zebra' }).items.some((item) => item.logicalId === copy.logicalId));
    assert.ok(service.listSpaceAudit(spaceB.id, owner).some((entry) => entry.action === 'record_copied' && entry.detail.logicalId === copy.logicalId));
    // copied record can be traced back to its source evidence (shared evidence interface).
    const evidenceFromTeam = await service.getSpaceEvidence(spaceB.id, copy.evidenceRefs[0].evidenceId, owner);
    assert.equal(evidenceFromTeam.id, copy.evidenceRefs[0].evidenceId);
    // export contains team records and team metadata; we persist a portable snapshot.
    exported.value = await service.exportMemories();
    assert.ok(exported.value.memoryRecords.some((record) => record.logicalId === copy.logicalId && record.originRef === copy.originRef));
  });
  await withService(async ({ service }) => {
    const original = exported.value;
    const imported = await service.importMemories(original);
    assert.equal(imported.ok, true, JSON.stringify(imported.errors ?? imported));
    const roundTrip = await service.exportMemories();
    assert.deepEqual(roundTrip.memoryRecords, original.memoryRecords, 'record version chain, spaceId and originRef survive import');
    const copy = roundTrip.memoryRecords.find((record) => record.logicalId === copyId);
    assert.ok(copy.originRef.startsWith(sourceId + '@'));
    const loaded = service.getSpaceMemoryRecord(spaceB.id, copyId, owner);
    assert.equal(loaded.originRef, copy.originRef); assert.equal(loaded.spaceId, spaceB.id);
    const evidence = await service.getSpaceEvidence(spaceB.id, loaded.evidenceRefs[0].evidenceId, owner);
    assert.ok(evidence);
    if (Array.isArray(original.memorySpaces)) {
      const restored = service.getMemorySpace(spaceB.id, owner);
      assert.ok(restored, 'space metadata round-trips');
      assert.equal(service.listSpaceMembers(spaceB.id, owner).length, 3);
    }
  });
});

test('T16/CAP-15 team schema is additive inside the single v10 migration (CURRENT_SCHEMA_VERSION stays 10)', async () => {
  assert.equal(CURRENT_SCHEMA_VERSION, 10);
  await withService(async ({ service, ledger }) => {
    const space = teamSpace(service);
    assert.ok(space.id);
    assert.equal(ledger.schemaVersion, 10);
  });
});
