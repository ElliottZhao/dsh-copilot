import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import * as plugin from '../dist/index.js';
import { MemoryHostService } from '../dist/adapters/memory-host-service.js';

function makeTempHome() { return mkdtempSync(join(tmpdir(), 'dsh-memory-policy-')); }
function cleanup(dir) { try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* OS temp cleanup later */ } }

function makeFakeTools() {
  const tools = new Map();
  return {
    tools,
    register(tool) {
      if (tools.has(tool.name)) throw new Error('duplicate tool ' + tool.name);
      tools.set(tool.name, tool);
      return () => { tools.delete(tool.name); };
    },
    get(name) { return tools.get(name); },
  };
}

async function mount() {
  const ctx = new Context();
  const tools = makeFakeTools();
  ctx.provide('tools', tools);
  ctx.provide('skills', { registerProvider() { return () => {}; } });
  const fiber = ctx.plugin(plugin, { busyTimeoutMs: 300, readers: 2 });
  await fiber;
  return { ctx, fiber, tools, service: ctx.get('copilotMemory'), module: ctx.get('copilotMemoryModule') };
}

function execFor(home) {
  return { agent: { id: 'agent-policy', session: { id: 'session-policy', header: { cwd: home } } }, signal: new AbortController().signal };
}

const consoleCtx = {
  actor: { principal: { id: 'owner-console', kind: 'owner-console' }, scopes: [{ kind: 'user', id: 'owner' }], isSubagent: false, roles: ['owner-console'] },
  purpose: 'admin',
  requestId: 'policy-switch-test',
};

test('memory control plane, quality ops and deletion audit run over the real napi core', async () => {
  const home = makeTempHome();
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  let mounted;
  try {
    mounted = await mount();
    assert.ok(mounted.service instanceof MemoryHostService);
    const exec = execFor(home);
    const remembered = await mounted.tools.get('memory_remember').execute({ content: 'Prefer compact release notes for every migration follow-up', kind: 'preference' }, exec);
    assert.equal(remembered.accepted, true);
    const record = remembered.record;
    assert.ok(record?.id, 'a governed record exists before quality/audit assertions');

    const quality = await mounted.service.getQualityOpsForPage();
    assert.ok(quality.retained.records >= 1, 'retained.records is a real ledger count');
    assert.equal(typeof quality.generatedAt, 'string');
    assert.equal(quality.policyVersion, 'memory-control-policy/v1');
    assert.equal(quality.promotions.applied, 0);
    assert.equal(quality.promotions.automaticPrecision, null);
    assert.equal(quality.pendingApprovals, 0);
    assert.ok(Array.isArray(quality.discardedAggregates) && Array.isArray(quality.policyRejections));

    const initial = await mounted.service.getMemoryControlStateForPage();
    assert.equal(initial.neverAsk, false);
    assert.equal(initial.neverAskConfigRef, 'memory-config.neverAsk');
    assert.deepEqual(initial.pausedKinds, []);
    assert.deepEqual(initial.paused, { learning: false, prediction: false, recall: false });

    // Legacy Settings payloads ({ pause, scope:{type,id} }, { resume }, { neverAsk }) are translated
    // into Rust control-apply use cases; the durable state is read back from the ledger.
    const paused = await mounted.service.applyMemoryControlForPage({ pause: 'learning', scope: { type: 'project', id: 'proj-policy', label: 'project:proj-policy' } });
    assert.equal(paused.ok, true);
    assert.equal(paused.changed, true);
    assert.equal(paused.state.paused.learning, true);
    const afterPause = await mounted.service.getMemoryControlStateForPage();
    assert.deepEqual(afterPause.pausedKinds, ['learning']);
    assert.equal(afterPause.paused.learning, true);
    assert.equal(afterPause.pauseItems.length, 1);
    assert.equal(afterPause.pauseItems[0].updatedBy, 'owner-console');

    const resumed = await mounted.service.applyMemoryControlForPage({ action: 'resume', resume: 'learning', scope: { type: 'project', id: 'proj-policy' } });
    assert.equal(resumed.ok, true);
    assert.equal(resumed.changed, true);
    assert.deepEqual((await mounted.service.getMemoryControlStateForPage()).pausedKinds, []);

    const neverAsk = await mounted.service.applyMemoryControlForPage({ neverAsk: true });
    assert.equal(neverAsk.ok, true);
    assert.equal((await mounted.service.getMemoryControlStateForPage()).neverAsk, true);

    const audit = await mounted.service.listMemoryControlAuditForPage(20);
    assert.equal(audit.length, 3, 'pause, resume and never_ask are each audited');
    assert.equal(audit[0].action, 'never_ask');
    assert.equal(audit[0].outcome, 'applied');
    assert.equal(audit[1].action, 'resume');
    assert.equal(audit[1].outcome, 'applied');
    assert.equal(audit[2].action, 'pause');
    assert.equal(audit[2].scope.kind, 'project');
    assert.equal(audit[2].scope.id, 'proj-policy');
    assert.equal(audit[2].actor, 'owner-console');

    await assert.rejects(
      mounted.service.applyMemoryControlForPage({ pause: 'everything-forever' }),
      (error) => error?.code === 'MEMORY_INVALID_INPUT',
    );
    // Round 4 W1: rollback is migrated to Rust; a record without an earlier version honestly refuses.
    await assert.rejects(
      mounted.service.applyMemoryControlForPage({ action: 'rollback', ref: record.id }),
      (error) => error?.code === 'MEMORY_INVALID_TRANSITION',
    );

    const forgotten = await mounted.service.forgetMemory(record.id, 'policy switch test forget');
    assert.equal(forgotten.ok, true);
    const deletionAudit = await mounted.service.listDeletionAuditForPage(10);
    assert.equal(deletionAudit.length, 1, 'the real Rust forget writes one deletion audit row');
    assert.equal(deletionAudit[0].commitmentId, record.id);
    assert.equal(deletionAudit[0].scope.type, record.scope.kind);
    assert.equal(deletionAudit[0].scope.id, record.scope.id);
    assert.equal(deletionAudit[0].outcome, 'deleted');

    const afterQuality = await mounted.service.getQualityOpsForPage();
    assert.equal(afterQuality.retained.records, 0, 'the forgotten record is gone from the real ledger counts');
  } finally {
    if (mounted) await mounted.fiber.dispose();
    if (previous === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previous;
    cleanup(home);
  }
});

test('space ACL and MediaRef metadata use the host-only policy role over the native addon', async () => {
  const home = makeTempHome();
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  let mounted;
  try {
    mounted = await mount();
    const module = mounted.module;
    assert.equal(typeof module.policy, 'function', 'the native module exposes the policy use cases');

    const created = await module.policy({ action: 'space-create', input: { name: 'Team Policy' } }, consoleCtx);
    assert.equal(created.ok, true);
    const space = created.space;
    assert.ok(space.id.startsWith('space_'), 'Rust consumes host-preallocated space ids');
    assert.equal(space.ownerId, 'owner-console');
    assert.equal(space.type, 'team');
    assert.equal(space.name, 'Team Policy');

    const granted = await module.policy({ action: 'space-grant', spaceId: space.id, input: { principalType: 'agent', principalId: 'agent-1', role: 'writer' } }, consoleCtx);
    assert.equal(granted.member.role, 'writer');
    assert.equal(granted.member.revokedAt, null);
    assert.equal(granted.member.principalId, 'agent-1');

    const access = await module.policy({ action: 'space-access', spaceId: space.id }, consoleCtx);
    assert.equal(access.access.role, 'owner');
    assert.equal(access.access.space.id, space.id);
    const listed = await module.policy({ action: 'space-list' }, consoleCtx);
    assert.ok(listed.spaces.some((entry) => entry.id === space.id));

    const registered = await module.policy({
      action: 'media-ref-register',
      input: { mediaId: 'media_policy_1', kind: 'image', locator: 'attachment://policy/diagram.png', contentHash: 'sha256:0123456789abcdef', mime: 'image/png', language: 'und', timeRange: { startMs: 0, endMs: 1600 } },
      scope: { kind: 'team', id: space.id },
    }, consoleCtx);
    const mediaRef = registered.mediaRef;
    assert.equal(mediaRef.mediaId, 'media_policy_1');
    assert.equal(mediaRef.kind, 'image');
    assert.equal(mediaRef.scope.kind, 'team');
    assert.equal(mediaRef.scope.id, space.id);
    assert.equal(mediaRef.timeRange.endMs, 1600);
    assert.equal(mediaRef.evidenceId, undefined);

    const filtered = await module.policy({ action: 'media-ref-list', scopes: [{ kind: 'team', id: space.id }], kind: 'image', limit: 10 }, consoleCtx);
    assert.equal(filtered.total, 1);
    assert.equal(filtered.mediaRefs[0].mediaId, 'media_policy_1');
    const searched = await module.policy({ action: 'media-ref-search', query: 'policy' }, consoleCtx);
    assert.equal(searched.total, 1);
    assert.equal(searched.hits[0].mediaRef.mediaId, 'media_policy_1');

    const revoked = await module.policy({ action: 'space-revoke', spaceId: space.id, target: { principalType: 'agent', principalId: 'agent-1' } }, consoleCtx);
    assert.equal(typeof revoked.member.revokedAt, 'string');
    const members = await module.policy({ action: 'space-list-members', spaceId: space.id }, consoleCtx);
    assert.equal(members.members.length, 2);
    const spacesAudit = await module.policy({ action: 'space-list-audit', spaceId: space.id }, consoleCtx);
    assert.deepEqual(spacesAudit.audit.map((entry) => entry.action), ['member_revoked', 'member_granted', 'space_created']);

    // The policy role is not part of the model tool surface.
    await assert.rejects(
      module.policy({ action: 'media-ref-register', input: { mediaId: 'bad', kind: 'image', locator: 'data:image/png;base64,AAAA', contentHash: 'sha256:0123456789abcdef', mime: 'image/png', language: 'und' }, scope: { kind: 'team', id: space.id } }, consoleCtx),
      (error) => error?.code === 'MEMORY_CONTENT_BLOCKED',
    );
  } finally {
    if (mounted) await mounted.fiber.dispose();
    if (previous === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previous;
    cleanup(home);
  }
});
