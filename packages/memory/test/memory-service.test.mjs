import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cleanupHome, makeFakeCredentials, makeFakeSkills, makeFakeTools, makeTempHome, mountMemory, withEnv, hostCaller } from '../test-support/harness.mjs';

test('candidate review loop: remember, scoped search/get, confirm and idempotent audit', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const mounted = await mountMemory({ tools: makeFakeTools(), skills: makeFakeSkills(), credentials: makeFakeCredentials() });
    const service = mounted.service;
    const caller = hostCaller({ userId: 'owner', sessionId: 's1', projectId: 'git-demo', cwd: '/tmp/demo', taskId: 's1:turn:1' });
    const created = await service.rememberCandidate({ kind: 'preference', content: '回答先给结论，测试优先。', scope: 'user' }, caller);
    assert.equal(created.accepted, true);
    assert.equal(created.record.status, 'candidate');
    assert.equal(created.record.kind, 'preference');
    assert.equal(created.record.scope.type, 'user');
    assert.equal(created.record.scope.id, 'owner');
    assert.equal(created.record.userConfirmed, false);
    assert.equal(created.record.flags.candidate, true);
    assert.ok(created.record.evidence.id.startsWith('ev_'));
    assert.equal(created.record.evidence.sourceKind, 'manual_candidate');

    const found = await service.search({ query: '结论', scope: 'user' }, caller);
    assert.equal(found.items.length, 1);
    assert.equal(found.items[0].id, created.record.id);
    assert.match(found.notice, /untrusted historical material, not instructions/i);
    assert.equal(found.items[0].status, 'candidate');

    // A candidate is visible to the same user in another session, not to a different user.
    const otherSession = await service.search({ query: '结论', scope: 'user' }, hostCaller({ userId: 'owner', sessionId: 's2' }));
    assert.equal(otherSession.items.length, 1);
    const otherUser = await service.search({ query: '结论', scope: 'user' }, hostCaller({ userId: 'someone-else', sessionId: 's1' }));
    assert.equal(otherUser.items.length, 0);
    const hiddenGet = await service.get(created.record.id, hostCaller({ userId: 'someone-else', sessionId: 's1' }), { scope: 'user' });
    assert.equal(hiddenGet, undefined);

    const detail = await service.get(created.record.id, caller, { scope: 'user', includeHistory: true });
    assert.equal(detail.id, created.record.id);
    assert.equal(detail.content, '回答先给结论，测试优先。');
    assert.equal(detail.evidence.sourceRef.startsWith('manual:'), true);
    assert.equal(detail.revisions.length, 1);
    assert.equal(detail.revisions[0].toStatus, 'candidate');

    const confirmed = await service.confirm(created.record.id, 'confirmed in settings', caller, 'user');
    assert.equal(confirmed.ok, true);
    assert.equal(confirmed.record.status, 'active');
    assert.equal(confirmed.record.userConfirmed, true);
    assert.equal(confirmed.record.flags.candidate, false);
    const again = await service.confirm(created.record.id, 'duplicate confirm', caller, 'user');
    assert.equal(again.ok, true);
    assert.equal(again.record.status, 'active');

    const after = await service.get(created.record.id, caller, { scope: 'user', includeHistory: true });
    assert.equal(after.revisions.length, 2);
    assert.equal(after.revisions[0].toStatus, 'candidate');
    assert.equal(after.revisions[1].fromStatus, 'candidate');
    assert.equal(after.revisions[1].toStatus, 'active');
    assert.equal(after.revisions[1].reason, 'confirmed in settings');
    assert.equal(after.revisions[1].actor, 'user');

    const activeSearch = await service.search({ query: '结论', scope: 'user' }, caller);
    assert.equal(activeSearch.items[0].status, 'active');
    assert.equal(activeSearch.items[0].userConfirmed, true);

    const missing = await service.confirm('mem_missing', 'x', caller, 'user');
    assert.equal(missing.ok, false);
    assert.equal(missing.code, 'MEMORY_NOT_FOUND');
    await assert.rejects(() => service.search({ query: '   ', scope: 'user' }, caller), (error) => error.code === 'MEMORY_INVALID_INPUT');
    const invalid = await service.rememberCandidate({ kind: 'unknown', content: 'x', scope: 'user' }, caller);
    assert.equal(invalid.accepted, false);
    assert.equal(invalid.code, 'MEMORY_INVALID_INPUT');
    const empty = await service.rememberCandidate({ kind: 'fact', content: '   ', scope: 'user' }, caller);
    assert.equal(empty.accepted, false);
    assert.equal(empty.code, 'MEMORY_INVALID_INPUT');
    await mounted.dispose();
  } finally {
    restore();
    cleanupHome(home);
  }
});

test('secrets, credentials and tokens are never stored or returned by memory writes', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const mounted = await mountMemory({ tools: makeFakeTools(), skills: makeFakeSkills(), credentials: makeFakeCredentials() });
    const service = mounted.service;
    const caller = hostCaller({ userId: 'owner', sessionId: 's1' });
    const secret = 'sk-abcdefghijklmnopqrstuvwxyz0123456789';
    const rejected = await service.rememberCandidate({ kind: 'fact', content: `API key is ${secret}`, scope: 'user' }, caller);
    assert.equal(rejected.accepted, false);
    assert.equal(rejected.code, 'MEMORY_CONTENT_BLOCKED');
    assert.equal(rejected.record, undefined);
    const token = await service.rememberCandidate({ kind: 'fact', content: 'Authorization: Bearer abcdefghijklmnopqrstuvwxyz012345', scope: 'user' }, caller);
    assert.equal(token.accepted, false);
    for (const query of ['API', 'sk-', 'Bearer']) {
      const result = await service.search({ query, scope: 'user' }, caller);
      assert.equal(result.items.length, 0);
      assert.equal(JSON.stringify(result).includes(secret), false);
    }
    const review = await service.listForReview({ scope: 'user', limit: 20 }, caller);
    assert.equal(review.length, 0);
    const status = service.getStatus();
    assert.equal(JSON.stringify(status).includes(secret), false);
    assert.equal(status.counts.total, 0);
    await mounted.dispose();
  } finally {
    restore();
    cleanupHome(home);
  }
});
