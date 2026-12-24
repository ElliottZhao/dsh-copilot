import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NapiMemoryModule } from '../dist/adapters/napi-memory-module.js';

function mutableClock(iso) {
  let value = iso;
  return { now: () => value, monotonicNowMs: () => 0, set(next) { value = next; } };
}
function sequentialIds() {
  let next = 0;
  return { next(prefix) { next += 1; return `${prefix}_${next}`; } };
}
function userActor(id) {
  return { principal: { id, kind: 'user' }, scopes: [{ kind: 'user', id }], isSubagent: false, roles: ['user'] };
}
const owner = {
  principal: { id: 'owner', kind: 'owner' },
  scopes: [{ kind: 'user', id: 'owner' }, { kind: 'project', id: 'proj-alpha' }, { kind: 'session', id: 'sess-alpha' }],
  isSubagent: false,
  roles: ['owner'],
};
function ctxFor(actor, requestId) { return { actor, purpose: 'admin', requestId }; }
function ownerCtx(requestId) { return ctxFor(owner, requestId); }
function envelope(sourceId, scope, content, mediaRef) {
  return {
    action: 'envelope',
    envelope: {
      sourceKind: 'session_log', sourceId, sourceLocator: `session://sess-alpha/events/${sourceId}`,
      recordedAt: '2026-12-24T10:00:00.000Z', occurredAt: '2026-12-24T09:59:59.000Z',
      sourceTrust: 'user_direct', scope, blocks: [{ ordinal: 0, content, locator: 'message:0', ...(mediaRef === undefined ? {} : { mediaRef }) }],
    },
  };
}
function mediaRef(mediaId, locator = 'attachment://js/flow.png') {
  return { mediaId, kind: 'image', locator, contentHash: 'sha256:0123456789abcdef', mime: 'image/png', language: 'und', timeRange: { startMs: 0, endMs: 1000 } };
}

test('live team ACL, control hooks and MediaRef ingest run through the native napi adapter', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-acl-hooks-'));
  const clock = mutableClock('2026-12-24T10:00:00.000Z');
  const module = await NapiMemoryModule.open({ databasePath: join(dir, 'memory.sqlite'), clock, ids: sequentialIds(), busyTimeoutMs: 500, readers: 2 });
  try {
    const created = await module.policy({ action: 'space-create', input: { name: 'Team JS' } }, ownerCtx('create-space'));
    const spaceId = created.space.id;
    const teamScope = { kind: 'team', id: spaceId };
    await module.policy({ action: 'space-grant', spaceId, input: { principalType: 'user', principalId: 'member', role: 'writer' } }, ownerCtx('grant-writer'));
    await module.policy({ action: 'space-grant', spaceId, input: { principalType: 'user', principalId: 'reader', role: 'reader' } }, ownerCtx('grant-reader'));
    const member = userActor('member');
    const reader = userActor('reader');

    // A live writer ingests a block MediaRef into the team scope; the reader can list/lookup it.
    const ingested = await module.ingest(envelope('js-media-1', teamScope, 'Team JS diagram shows cobalt flow at attachment://js/flow.png', mediaRef('media_js_1')), ctxFor(member, 'ingest-media'));
    assert.equal(ingested.ok, true);
    const listed = await module.policy({ action: 'media-ref-list', scopes: [teamScope], kind: 'image', limit: 10 }, ctxFor(reader, 'list-media'));
    assert.equal(listed.total, 1, 'ingest auto-registers the MediaRef');
    assert.equal(listed.mediaRefs[0].mediaId, 'media_js_1');
    assert.equal(listed.mediaRefs[0].evidenceId, ingested.evidenceIds[0]);
    assert.equal(listed.mediaRefs[0].envelopeId, ingested.envelopeId);

    const remembered = await module.remember({ action: 'candidate', input: { content: 'Team JS diagram shows cobalt flow', kind: 'fact', scope: teamScope, evidenceRefs: [ingested.evidenceIds[0]], confidence: 0.9 } }, ctxFor(member, 'remember-media'));
    const recordId = remembered.record.id;
    await module.govern({ action: 'confirm', id: recordId, reason: 'confirm team record', expectedRev: 1 }, ctxFor(member, 'confirm-media'));
    const byRecord = await module.policy({ action: 'media-ref-record', recordId }, ctxFor(reader, 'media-by-record'));
    assert.equal(byRecord.total, 1, 'record reverse lookup works through napi');
    assert.equal(byRecord.mediaRefs[0].mediaId, 'media_js_1');
    const byVersion = await module.policy({ action: 'media-ref-record', recordId, recordVersion: 1 }, ctxFor(reader, 'media-by-version'));
    assert.equal(byVersion.total, 1, 'record version reverse lookup works through napi');
    const searched = await module.policy({ action: 'media-ref-search', query: 'cobalt flow' }, ctxFor(reader, 'search-media'));
    assert.ok(searched.hits[0].recordRefs.includes(recordId), 'search hits carry recordRefs');

    // Reader recall works through live team ACL; pause TTL makes recall honestly empty; expiry restores it.
    const before = await module.recall({ query: 'cobalt flow', scopes: [teamScope] }, ctxFor(reader, 'recall-before'));
    assert.ok(before.items.some((item) => item.id === recordId));
    await module.policy({ action: 'control-apply', kind: 'recall', paused: true, scope: teamScope, ttlMs: 30_000 }, ownerCtx('pause-recall'));
    clock.set('2026-12-24T10:00:10.000Z');
    const pausedRecall = await module.recall({ query: 'cobalt flow', scopes: [teamScope] }, ctxFor(reader, 'recall-paused'));
    assert.equal(pausedRecall.items.length, 0);
    assert.ok(pausedRecall.degraded.includes('recall-paused'));
    clock.set('2026-12-24T10:00:45.000Z');
    const afterTtl = await module.recall({ query: 'cobalt flow', scopes: [teamScope] }, ctxFor(reader, 'recall-after-ttl'));
    assert.ok(afterTtl.items.some((item) => item.id === recordId), 'recall resumes after TTL expiry');

    // Learning pause stops enqueueing capture/consolidate/reflect; resume queues them again.
    const jobsBefore = (await module.background({ action: 'list' }, ownerCtx('jobs-before'))).jobs.length;
    assert.equal(jobsBefore, 3, 'the first ingest queued capture/consolidate/reflect');
    await module.policy({ action: 'control-apply', kind: 'learning', paused: true }, ownerCtx('pause-learning'));
    await module.ingest(envelope('js-learning-paused', { kind: 'project', id: 'proj-alpha' }, 'Paused learning must not enqueue'), ownerCtx('ingest-paused'));
    const jobsPaused = (await module.background({ action: 'list' }, ownerCtx('jobs-paused'))).jobs.length;
    assert.equal(jobsPaused, jobsBefore, 'paused learning enqueues no jobs');
    await module.policy({ action: 'control-apply', kind: 'learning', paused: false }, ownerCtx('resume-learning'));
    await module.ingest(envelope('js-learning-resumed', { kind: 'project', id: 'proj-alpha' }, 'Resumed learning queues jobs'), ownerCtx('ingest-resumed'));
    const jobsResumed = (await module.background({ action: 'list' }, ownerCtx('jobs-resumed'))).jobs.length;
    assert.equal(jobsResumed, jobsBefore + 3, 'resumed learning queues capture/consolidate/reflect');

    // Invalid inline media pointer aborts ingest atomically; no second MediaRef appears.
    await assert.rejects(
      module.ingest(envelope('js-media-atomic', { kind: 'project', id: 'proj-alpha' }, 'Invalid media pointer must roll back', mediaRef('media_js_bad', 'data:image/png;base64,AAAA')), ownerCtx('ingest-bad')),
      (error) => error?.code === 'MEMORY_CONTENT_BLOCKED',
    );
    const afterBad = await module.policy({ action: 'media-ref-list', scopes: [teamScope] }, ownerCtx('list-after-bad'));
    assert.equal(afterBad.total, 1, 'failed ingest leaves no media ref behind');

    // Revocation takes effect immediately on the native module; reader still retains access.
    await module.policy({ action: 'space-revoke', spaceId, target: { principalType: 'user', principalId: 'member' } }, ownerCtx('revoke-member'));
    await assert.rejects(
      module.recall({ query: 'cobalt flow', scopes: [teamScope] }, ctxFor(member, 'recall-revoked')),
      (error) => error?.code === 'FORBIDDEN',
    );
    const readerStill = await module.recall({ query: 'cobalt flow', scopes: [teamScope] }, ctxFor(reader, 'recall-reader-still'));
    assert.ok(readerStill.items.some((item) => item.id === recordId));

    // Forgetting the record cascades to its auto-registered MediaRef.
    await module.govern({ action: 'forget', id: recordId, reason: 'forget media record' }, ownerCtx('forget-media-record'));
    const afterForget = await module.policy({ action: 'media-ref-list', scopes: [teamScope] }, ownerCtx('list-after-forget'));
    assert.equal(afterForget.total, 0, 'forget cascades to MediaRefs');
  } finally {
    await module.close();
    rmSync(dir, { recursive: true, force: true });
  }
});