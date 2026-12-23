import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { MemoryLedger } from '../dist/ledger.js';
import { MemoryService } from '../dist/service.js';
import { resolveMemoryConfig } from '../dist/contracts.js';
import { admitProvisional, hostCaller } from '../test-support/harness.mjs';

const T0 = '2026-03-01T00:00:00.000Z';
const caller = hostCaller({ userId: 'owner', sessionId: 's1', projectId: 'proj-1', taskId: 'task-1', cwd: '/tmp/demo' });
const otherCaller = hostCaller({ userId: 'other', sessionId: 's2', projectId: 'proj-other', taskId: 'task-other', cwd: '/tmp/other' });
const writerCaller = hostCaller({ userId: 'writer', sessionId: 's3', projectId: 'proj-3', taskId: 'task-3', cwd: '/tmp/writer' });
const sha = (text) => createHash('sha256').update(text).digest('hex');

async function withService(fn, config = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-t16-media-'));
  const file = join(dir, 'memory.sqlite');
  const ledger = new MemoryLedger(file);
  const service = new MemoryService(ledger, resolveMemoryConfig(config), { clock: () => new Date(T0) });
  try { return await fn({ service, ledger, file, dir }); }
  finally { try { ledger.close(); } catch {} try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {} }
}
let seq = 0;
function mediaFor(overrides = {}) {
  seq += 1;
  return { mediaId: 'media-' + seq, kind: 'image', locator: '/media/photo-' + seq + '.jpg', contentHash: sha('photo-' + seq), mime: 'image/jpeg', language: 'en', timeRange: { startMs: 0, endMs: 1200 }, ...overrides };
}
async function ingestMedia(service, media, overrides = {}, who = caller) {
  seq += 1;
  return service.ingestEnvelope({
    schemaVersion: 1, sourceKind: media.kind === 'image' ? 'local_file' : 'audio', sourceId: 'media-src-' + seq, sourceLocator: media.locator, sourceTrust: 'host_verified', scope: 'task',
    derivation: [{ stage: media.kind === 'audio' ? 'asr' : 'ocr', model: 'deterministic-test-deriver', version: 'v1' }],
    chunks: [{ content: overrides.content ?? ('OCR invoice evidence marker ' + seq), locator: media.locator + '#derived', language: media.language, mediaRef: media }],
  }, who);
}
async function admitWithEvidence(service, who, env, overrides = {}) {
  const block = env.envelope.blocks[0];
  return admitProvisional(service, {
    claim: overrides.claim ?? ('Media-backed claim ' + block.id), memoryType: 'fact', recordKind: 'commitment', scope: overrides.spaceId === undefined ? 'task' : { type: 'team', id: overrides.spaceId },
    context: { taskGoal: 'Cite multimodal evidence', situation: 'Reviewing media', trigger: 'Media arrives', beforeState: 'No record', action: 'Admit', outcome: 'Shared' },
    evidenceRefs: [{ evidenceId: block.evidenceId, locator: block.locator, relation: 'supports', independenceKey: 't16:media:' + block.id }],
    confidenceInterval: { low: 0.5, high: 0.9, n: 1, method: 'test' }, actor: 'owner', explicitKeep: true, evidenceTier: 'provisional', ...overrides,
  }, who);
}

test('T16/CAP-16 AC-CAP-16-N1 MediaRef is evidence linked through a Memory Envelope block and shared across evidence/envelope/record/media search', async () => {
  await withService(async ({ service }) => {
    const media = mediaFor();
    const env = await ingestMedia(service, media, { content: 'OCR invoice evidence invoices Δelta 2026' });
    assert.equal(env.ok, true, JSON.stringify(env));
    const block = env.envelope.blocks[0];
    assert.equal(block.mediaRef.mediaId, media.mediaId); assert.equal(block.mediaRef.kind, 'image'); assert.equal(block.mediaRef.locator, media.locator);
    assert.equal(block.mediaRef.contentHash, media.contentHash); assert.equal(block.mediaRef.mime, 'image/jpeg'); assert.equal(block.mediaRef.language, 'en');
    assert.deepEqual(block.mediaRef.timeRange, media.timeRange); assert.equal(block.mediaRef.evidenceId, block.evidenceId);
    assert.equal(block.mediaRef.envelopeId, env.envelope.id); assert.equal(block.mediaRef.transcriptRef, block.evidenceId, 'derived text ref defaults to its evidence block');
    assert.equal(block.mediaRef.scope.type, 'task');
    const evidence = await service.getEvidence(block.evidenceId, caller, { scope: 'task' });
    assert.deepEqual(evidence.mediaRef, block.mediaRef, 'getEvidence returns the same MediaRef');
    const ref = service.getMediaRef(media.mediaId, caller);
    assert.equal(ref.mediaId, media.mediaId); assert.equal(ref.evidenceId, block.evidenceId);
    assert.equal(service.listMediaRefs(caller, { kind: 'image' }).length, 1);
    assert.equal(service.listMediaRefs(caller, { kind: 'audio' }).length, 0);
    const beforeRecord = service.searchMediaRefs(caller, 'invoice');
    assert.equal(beforeRecord.items.length, 1); assert.equal(beforeRecord.items[0].mediaRef.mediaId, media.mediaId);
    const admitted = await admitWithEvidence(service, caller, env, { claim: 'A receipt exists' });
    assert.equal(admitted.ok, true, JSON.stringify(admitted));
    const afterRecord = service.searchMediaRefs(caller, 'invoice');
    assert.deepEqual(afterRecord.items[0].recordRefs, [admitted.record.logicalId], 'multimodal search shares the evidence/record interface');
    assert.equal(afterRecord.items[0].evidenceId, block.evidenceId);
    const record = await service.getMemoryRecord(admitted.record.logicalId, caller);
    const linkedEvidence = await service.getEvidence(record.evidenceRefs[0].evidenceId, caller, { scope: 'task' });
    assert.equal(linkedEvidence.mediaRef.mediaId, media.mediaId, 'record evidenceRef resolves to the same MediaRef');
    assert.equal((await service.listEnvelopes(caller))[0].blocks[0].mediaRef.mediaId, media.mediaId);
  });
});

test('T16/CAP-16 AC-CAP-16-N2 MediaRef permission inherits the source evidence and is visible to team members only after a record is shared', async () => {
  await withService(async ({ service }) => {
    const media = mediaFor();
    const env = await ingestMedia(service, media, { content: 'private OCR source for inherited permission' });
    assert.equal(env.ok, true, JSON.stringify(env));
    assert.ok(service.getMediaRef(media.mediaId, caller));
    assert.equal(service.getMediaRef(media.mediaId, otherCaller), undefined, 'unshared media ref is invisible to another caller');
    assert.deepEqual(service.listMediaRefs(otherCaller), []);
    assert.deepEqual(service.searchMediaRefs(otherCaller, 'private OCR').items, []);
    assert.equal(await service.getEvidence(env.envelope.blocks[0].evidenceId, otherCaller, { scope: 'task' }), undefined);
    const space = service.createMemorySpace({ name: 'Media Team', type: 'team' }, caller);
    assert.equal(service.grantSpaceMember(space.id, { principalType: 'user', principalId: 'writer', role: 'writer' }, caller).ok, true);
    assert.equal(service.getMediaRef(media.mediaId, writerCaller), undefined, 'membership alone is not a grant until the evidence is shared');
    const shared = await admitWithEvidence(service, caller, env, { claim: 'Shared media record for team', spaceId: space.id });
    assert.equal(shared.ok, true, JSON.stringify(shared));
    const writerRef = service.getMediaRef(media.mediaId, writerCaller);
    assert.equal(writerRef?.mediaId, media.mediaId, 'team member inherits the shared evidence permission');
    const teamSearch = service.searchMediaRefs(writerCaller, 'private OCR');
    assert.equal(teamSearch.items.length, 1); assert.deepEqual(teamSearch.items[0].recordRefs, [shared.record.logicalId]);
    assert.equal(service.listMediaRefs(writerCaller).length, 1);
    const teamRecordSearch = service.searchSpaceMemory(writerCaller, { query: 'Shared media record', spaceId: space.id });
    assert.equal(teamRecordSearch.ok, true); assert.ok(teamRecordSearch.items.some((record) => record.logicalId === shared.record.logicalId));
    // the shared record was admitted from owner evidence but appears in writer search only through membership.
    const strangerSearch = service.searchSpaceMemory(otherCaller, { spaceId: space.id, query: 'zebra' });
    assert.equal(strangerSearch.ok, false); assert.equal(service.getMediaRef(media.mediaId, otherCaller), undefined);
    assert.equal(service.revokeSpaceMember(space.id, { principalType: 'user', principalId: 'writer' }, caller).ok, true);
    assert.equal(service.getMediaRef(media.mediaId, writerCaller), undefined, 'revoked member loses inherited media access immediately');
    assert.equal(service.listMediaRefs(writerCaller).length, 0);
  });
});

test('T16/CAP-16 AC-CAP-16-N3 invalid MediaRef metadata is rejected fail-closed and no binary-bearing fields are accepted', async () => {
  await withService(async ({ service }) => {
    const base = mediaFor();
    const bad = [
      { ...base, kind: 'hologram' },
      { ...base, contentHash: 'short' },
      { ...base, mime: 'not-a-mime' },
      { ...base, language: 'not a language tag' },
      { ...base, timeRange: { startMs: 100, endMs: 10 } },
      { ...base, timeRange: { startMs: -1 } },
      { ...base, locator: 'data:image/jpeg;base64,AAAA' },
      { ...base, bytes: 'BINARY_PAYLOAD_SHOULD_NEVER_BE_STORED' },
      { ...base, content: 'BINARY_PAYLOAD_SHOULD_NEVER_BE_STORED' },
      { ...base, mediaId: 'not a safe id' },
    ];
    for (const entry of bad) {
      const env = await ingestMedia(service, entry);
      assert.equal(env.ok, false, 'invalid mediaRef must be rejected: ' + JSON.stringify(entry).slice(0, 120));
      assert.equal(env.code, 'MEMORY_INVALID_INPUT', JSON.stringify(env));
    }
    assert.equal(service.listMediaRefs(caller).length, 0, 'no partial MediaRef rows are persisted');
    assert.equal(service.getMediaRef(base.mediaId, caller), undefined);
    // original media cannot be opened or fetched through the memory API: only the metadata ref is returned.
    const env = await ingestMedia(service, base);
    assert.equal(env.ok, true, JSON.stringify(env));
    assert.equal('bytes' in env.envelope.blocks[0].mediaRef, false);
  });
});

test('T16/CAP-16 AC-CAP-16-N4 forgetting memory or its envelope clears only MediaRef rows/indexes and never deletes the original media file', async () => {
  await withService(async ({ service, dir }) => {
    const mediaPath = join(dir, 'original-photo.jpg');
    const bytes = Buffer.concat([Buffer.from('MEDIA_ORIGINAL_BYTES_MARKER'), Buffer.alloc(64 * 1024, 0x41)]);
    writeFileSync(mediaPath, bytes);
    const media = mediaFor({ locator: mediaPath, contentHash: sha(bytes) });
    const env = await ingestMedia(service, media);
    assert.equal(env.ok, true, JSON.stringify(env));
    const admitted = await admitWithEvidence(service, caller, env, { claim: 'Record whose media index will be forgotten' });
    assert.equal(admitted.ok, true, JSON.stringify(admitted));
    assert.ok(service.getMediaRef(media.mediaId, caller));
    const forgotten = await service.forgetMemoryRecord(admitted.record.logicalId, 'forget test', caller, 'task');
    assert.equal(forgotten.ok, true, JSON.stringify(forgotten)); assert.equal(forgotten.deleted, true);
    assert.equal((forgotten.counts.mediaRefs ?? 0) >= 1, true, 'deletion reports the cleared MediaRef metadata rows');
    assert.equal(service.getMediaRef(media.mediaId, caller), undefined, 'MediaRef index/reference is cleared');
    assert.deepEqual(service.listMediaRefs(caller), []);
    assert.deepEqual(service.searchMediaRefs(caller, 'invoice').items, []);
    assert.equal(existsSync(mediaPath), true, 'original media file still exists');
    assert.deepEqual(readFileSync(mediaPath), bytes, 'original media bytes are unchanged');
    // a blocked envelope forget (evidence still referenced by a record) must preserve its MediaRef.
    const blockedMedia = mediaFor({ locator: mediaPath, contentHash: sha(bytes) });
    const blockedEnv = await ingestMedia(service, blockedMedia);
    assert.equal(blockedEnv.ok, true, JSON.stringify(blockedEnv));
    const referenced = await admitWithEvidence(service, caller, blockedEnv, { claim: 'Record still referencing the media envelope' });
    assert.equal(referenced.ok, true, JSON.stringify(referenced));
    const blockedForget = await service.forgetEnvelope(blockedEnv.envelope.id, caller);
    assert.equal(blockedForget.ok, false); assert.equal(blockedForget.code, 'MEMORY_CONFLICT');
    assert.ok(service.getMediaRef(blockedMedia.mediaId, caller), 'blocked envelope forget leaves its MediaRef intact');
    // envelope forget clears MediaRefs for its evidence too, without touching the original file.
    const env2 = await ingestMedia(service, mediaFor({ locator: mediaPath, contentHash: sha(bytes) }));
    assert.equal(env2.ok, true, JSON.stringify(env2));
    const envForget = await service.forgetEnvelope(env2.envelope.id, caller);
    assert.equal(envForget.ok, true, JSON.stringify(envForget)); assert.equal(envForget.envelopeId, env2.envelope.id);
    assert.equal(service.getMediaRef(env2.envelope.blocks[0].mediaRef.mediaId, caller), undefined);
    assert.equal(existsSync(mediaPath), true); assert.deepEqual(readFileSync(mediaPath), bytes);
  });
});

test('T16/CAP-16 AC-CAP-16-N5 large binary stays out of SQLite, OCR/ASR derived text keeps language and proper nouns, and MediaRef metadata round-trips export/import', async () => {
  const exported = { value: null }; let mediaId; const audioTranscript = 'DeepSeek 在深圳发布新模型，负责人张伟与 O\'Reilly 团队合作。';
  await withService(async ({ service, file, dir }) => {
    const marker = 'BINARY_PAYLOAD_NEVER_IN_MEMORY_SQLITE_9f3a';
    const bytes = Buffer.concat([Buffer.from(marker), Buffer.alloc(4 * 1024 * 1024, 0x5a)]);
    const mediaPath = join(dir, 'large-original.bin'); writeFileSync(mediaPath, bytes);
    const media = mediaFor({ kind: 'file', locator: mediaPath, contentHash: sha(bytes), mime: 'application/octet-stream' });
    const env = await ingestMedia(service, media, { content: 'large file derived text' });
    assert.equal(env.ok, true, JSON.stringify(env));
    const baseline = statSync(file).size;
    assert.ok(baseline < bytes.length / 2, 'SQLite file must stay far smaller than the original binary (' + baseline + ' vs ' + bytes.length + ')');
    const db = new DatabaseSync(file, { readOnly: true });
    const columns = db.prepare('PRAGMA table_info(media_refs)').all().map((row) => String(row.name));
    db.close();
    assert.equal(columns.includes('bytes'), false); assert.equal(columns.includes('blob'), false); assert.equal(columns.some((name) => name.includes('data')), false);
    for (const candidate of [file, file + '-wal']) { if (existsSync(candidate)) assert.equal(readFileSync(candidate).includes(Buffer.from(marker)), false, 'binary payload leaked into ' + candidate); }
    // ASR derived text: original language and proper nouns are stored verbatim (no translation or transliteration).
    const audioRef = mediaFor({ kind: 'audio', locator: '/media/meeting-zh.mp4', mime: 'audio/mp4', language: 'zh-CN', timeRange: { startMs: 1000, endMs: 5200 } });
    const audioEnv = await service.ingestEnvelope({ schemaVersion: 1, sourceKind: 'audio', sourceId: 'asr-1', sourceLocator: audioRef.locator, sourceTrust: 'host_verified', scope: 'task', derivation: [{ stage: 'asr', model: 'whisper-v3', version: 'v3' }], chunks: [{ content: audioTranscript, locator: audioRef.locator + '#asr', language: 'zh-CN', mediaRef: audioRef }] }, caller);
    assert.equal(audioEnv.ok, true, JSON.stringify(audioEnv));
    const audioBlock = audioEnv.envelope.blocks[0];
    assert.equal(audioBlock.content, audioTranscript, 'ASR derived text is unmodified');
    assert.equal(audioBlock.language, 'zh-CN'); assert.equal(audioBlock.mediaRef.language, 'zh-CN');
    assert.match(audioBlock.content, /DeepSeek/u); assert.match(audioBlock.content, /深圳/u); assert.match(audioBlock.content, /张伟/u); assert.match(audioBlock.content, /O'Reilly/u);
    assert.deepEqual(audioBlock.mediaRef.timeRange, { startMs: 1000, endMs: 5200 });
    const asrEvidence = await service.getEvidence(audioBlock.evidenceId, caller, { scope: 'task' });
    assert.equal(asrEvidence.excerpt, audioTranscript); assert.equal(asrEvidence.mediaRef.language, 'zh-CN');
    const asrSearch = service.searchMediaRefs(caller, '张伟');
    assert.equal(asrSearch.items.length, 1, 'multilingual ASR text is searchable without translation');
    assert.equal(asrSearch.items[0].mediaRef.mediaId, audioRef.mediaId);
    mediaId = audioRef.mediaId;
    exported.value = await service.exportMemories();
    assert.ok(exported.value.mediaRefs.some((ref) => ref.mediaId === audioRef.mediaId && ref.language === 'zh-CN'));
    assert.equal(JSON.stringify(exported.value.mediaRefs).includes(marker), false, 'export carries only MediaRef metadata, never media bytes');
    assert.ok(exported.value.evidence.some((entry) => entry.excerpt === audioTranscript));
  });
  await withService(async ({ service }) => {
    const imported = await service.importMemories(exported.value);
    assert.equal(imported.ok, true, JSON.stringify(imported.errors ?? imported));
    const restored = service.getMediaRef(mediaId, caller);
    assert.ok(restored, 'exported MediaRef metadata is importable'); assert.equal(restored.language, 'zh-CN');
    const roundTrip = await service.exportMemories();
    assert.deepEqual([...roundTrip.mediaRefs].sort((a, b) => a.mediaId.localeCompare(b.mediaId)), [...exported.value.mediaRefs].sort((a, b) => a.mediaId.localeCompare(b.mediaId)));
    assert.deepEqual(roundTrip.evidence, exported.value.evidence);
  });
});
