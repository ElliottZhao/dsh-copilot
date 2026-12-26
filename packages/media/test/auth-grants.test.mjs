/** Spec #55 / #56: the five tools pass host-resolved lineage; grants gate reads and are admin-revocable/re-grantable. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { createRustMediaAdministration, createMediaCallContext } from '../dist/index.js';
import { copyFixture, makeExec, makeFakeAttachments, makeFakeLlm, makeFakeTools, makeTempDir, mountMedia, cleanupDir } from '../test-support/harness.mjs';

const ADMIN_CTX = {
  actor: { principal: { id: 'host-admin', kind: 'host' }, scopes: [], isSubagent: false, roles: ['media-admin'] },
  purpose: 'admin', requestId: 'admin-auth-grants-1',
};

test('host lineage: same live session continues across turns; other sessions, forks and resumes need re-provision or host opt-in', async () => {
  const workspace = makeTempDir('dsh-media-auth-grants-');
  const source = copyFixture(workspace, 'tiny-2s.mkv', 'sample.mkv');
  const tools = makeFakeTools();
  const llm = makeFakeLlm({ 'fake-vision': ['text', 'image'] });
  const mounted = await mountMedia({ tools, attachments: makeFakeAttachments({}), llm });
  try {
    const exec = makeExec({ cwd: workspace, text: 'Inspect "' + source + '"', model: 'fake-vision' });
    const opened = await tools.get('media_open').execute({ path: source }, exec);
    assert.equal(opened.ok, true, JSON.stringify(opened));
    const { mediaId } = opened;

    // Same session, a new ordinary turn (fresh exec object but same host-resolved session instance).
    const nextTurn = makeExec({ cwd: workspace, text: 'Now summarize it.', model: 'fake-vision' });
    const sameSession = await tools.get('media_overview').execute({ mediaId }, nextTurn);
    assert.equal(sameSession.ok, true, JSON.stringify(sameSession));

    // Host-resolved lineage from the live session object.
    const lineage = (await createMediaCallContext({ get() { return undefined; } }, exec, { imageCapability: 'unknown' })).lineage;
    assert.equal(lineage.sessionId, 'session-1');
    assert.equal(lineage.origin, 'fresh');
    assert.equal(lineage.instanceId, 'session-1:live');

    const foreign = makeExec({ cwd: workspace, sessionId: 'session-2', text: 'nothing here', model: 'fake-vision' });
    const deniedForeign = await tools.get('media_overview').execute({ mediaId }, foreign);
    assert.equal(deniedForeign.ok, false);
    assert.equal(deniedForeign.error.code, 'MEDIA_SOURCE_UNAUTHORIZED');

    const fork = makeExec({ cwd: workspace, sessionId: 'session-fork', origin: 'fork', parentSession: 'session-1', text: 'nothing here', model: 'fake-vision' });
    const deniedFork = await tools.get('media_overview').execute({ mediaId }, fork);
    assert.equal(deniedFork.ok, false);
    assert.equal(deniedFork.error.code, 'MEDIA_SOURCE_UNAUTHORIZED');

    const resume = makeExec({ cwd: workspace, sessionId: 'session-1', origin: 'resume', parentSession: 'session-1', instanceId: 'resumed-instance', text: 'nothing here', model: 'fake-vision' });
    const deniedResume = await tools.get('media_overview').execute({ mediaId }, resume);
    assert.equal(deniedResume.ok, false);
    assert.equal(deniedResume.error.code, 'MEDIA_SOURCE_UNAUTHORIZED');

    // Re-providing the same source in the fork/resume lineage creates a new grant.
    const forkProvided = makeExec({ cwd: workspace, sessionId: 'session-fork', origin: 'fork', parentSession: 'session-1', text: 'Inspect "' + source + '"', model: 'fake-vision' });
    assert.equal((await tools.get('media_open').execute({ path: source }, forkProvided)).ok, true);
    assert.equal((await tools.get('media_overview').execute({ mediaId }, forkProvided)).ok, true);

    // Explicit host opt-in + re-grant for a resumed instance; a model tool cannot call it.
    const worker = mounted.ctx.get('copilotMediaWorker');
    const admin = createRustMediaAdministration(worker);
    const granted = await admin.access({ action: 'grant', mediaId, principalId: 'session-1', sessionId: 'session-1', instanceId: 'resumed-instance', origin: 'resume', parentSessionId: 'session-1' }, { ...ADMIN_CTX, requestId: 'admin-auth-grants-2' });
    assert.equal(granted.ok, true);
    assert.equal(granted.grant.mediaId, mediaId);
    assert.equal((await tools.get('media_overview').execute({ mediaId }, resume)).ok, true);
    assert.equal(tools.getAll().some((tool) => JSON.stringify(tool.parameters).includes('grantId')), false, 'no sixth tool exposes grant administration');

    // Host-only revoke by grant id invalidates the original session's live grant.
    const list = await admin.access({ action: 'list', mediaId }, { ...ADMIN_CTX, requestId: 'admin-auth-grants-3' });
    const original = list.grants.find((grant) => grant.sessionId === 'session-1' && grant.instanceId === 'session-1:live');
    assert.ok(original, 'original grant listed');
    assert.equal(Object.keys(original).some((key) => key.toLowerCase().includes('path') || key.toLowerCase().includes('locator')), false, 'grant projection is path-free');
    const revoked = await admin.access({ action: 'revoke', grantId: original.grantId }, { ...ADMIN_CTX, requestId: 'admin-auth-grants-4' });
    assert.equal(revoked.revoked, 1);
    const afterRevoke = await tools.get('media_overview').execute({ mediaId }, exec);
    assert.equal(afterRevoke.ok, false);
    assert.equal(afterRevoke.error.code, 'MEDIA_SOURCE_UNAUTHORIZED');
  } finally {
    await mounted.dispose();
    cleanupDir(mounted.home);
    cleanupDir(workspace);
  }
});
