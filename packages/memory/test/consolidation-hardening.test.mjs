import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanupHome, makeTempHome, mountMemory, withEnv, hostCaller } from '../test-support/harness.mjs';
import { resolveMemoryConfig } from '../dist/index.js';

const BASE_TIME = 1_700_000_000_000;
function compactionEvent(seq, id) {
  return {
    seq,
    time: BASE_TIME + seq * 1000,
    type: 'compaction/summary',
    data: {
      compactionId: id,
      summary: [{ type: 'text', text: 'COMPACTION_BODY_SHOULD_NOT_BE_PERSISTED' }],
      shadowedSeqs: [0],
      shadowedRange: { start: 0, end: 1 },
    },
  };
}

function defaultModel() {
  return { currentSelection() { return { provider: 'host-default', model: 'host-model' }; } };
}

test('derived consolidation artifacts keep bounded per-session retention while the latest fresh artifact stays readable and rebuildable', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const mounted = await mountMemory({
      config: { embeddingEnabled: false, rerankEnabled: false, consolidationArtifactRetention: 3 },
      extraServices: { agentDefaultModel: defaultModel() },
    });
    const service = mounted.service;
    assert.equal(service.getStatus().retention.consolidationArtifactRetention, 3);
    const caller = hostCaller({ userId: 'owner', sessionId: 's-prune' });
    const seed = await service.rememberCandidate({ kind: 'fact', content: 'retention pruning scope marker', scope: 'user' }, caller);
    assert.equal(seed.accepted, true);
    const session = { id: 's-prune', header: { cwd: home } };

    for (let index = 0; index < 5; index += 1) {
      mounted.ctx.emit('session/event', session, compactionEvent(index, 'cmp-prune-' + index));
      await service.whenIdle();
    }
    let artifacts = await service.listConsolidationArtifacts(100);
    assert.equal(artifacts.length, 3, 'older derived artifacts are pruned to the configured per-session bound');
    assert.equal(artifacts.filter((entry) => entry.status === 'fresh').length, 1);
    assert.equal(artifacts.filter((entry) => entry.status === 'stale').length, 2);
    let latest = artifacts.find((entry) => entry.status === 'fresh');
    assert.ok(latest, 'the newest artifact remains fresh and readable');
    assert.match(latest.generatorVersion, /consolidation-deterministic-1/);
    assert.deepEqual(latest.inputRefs.map((ref) => ref.id), [seed.record.id]);
    assert.equal(latest.summary.includes('COMPACTION_BODY_SHOULD_NOT_BE_PERSISTED'), false);
    assert.deepEqual(service.getStatus().consolidation.artifacts, {
      total: 3, fresh: 1, stale: 2, latestAt: latest.createdAt,
    });
    const firstRetainedFreshId = latest.id;

    // A changed input invalidates the fresh artifact; the next compaction rebuilds it within the same bound.
    const confirmed = await service.confirm(seed.record.id, 'confirm for rebuild', caller, 'user');
    assert.equal(confirmed.ok, true);
    mounted.ctx.emit('session/event', session, compactionEvent(5, 'cmp-prune-rebuild'));
    await service.whenIdle();
    artifacts = await service.listConsolidationArtifacts(100);
    assert.equal(artifacts.length, 3, 'rebuilding the latest artifact does not grow beyond the configured bound');
    latest = artifacts.find((entry) => entry.status === 'fresh');
    assert.ok(latest);
    assert.notEqual(latest.id, firstRetainedFreshId, 'the rebuilt artifact supersedes the earlier fresh artifact');
    assert.match(latest.generatorVersion, /consolidation-deterministic-1/);
    assert.deepEqual(latest.inputRefs.map((ref) => ref.id), [seed.record.id]);
    await mounted.dispose();
  } finally { restore(); cleanupHome(home); }
});
test('a commitment change stales only fresh artifacts whose inputRefs overlap that commitment across sessions', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const mounted = await mountMemory({ config: { embeddingEnabled: false, rerankEnabled: false } });
    const service = mounted.service;
    const caller = hostCaller({ userId: 'owner', sessionId: 's-stale' });
    const alpha = await service.rememberCandidate({ kind: 'fact', content: 'staleness scope alpha marker', scope: 'user' }, caller);
    const beta = await service.rememberCandidate({ kind: 'fact', content: 'staleness scope beta marker', scope: 'user' }, caller);
    const alphaArtifact = await service.recordConsolidationArtifact({
      sessionId: 's-alpha', summary: 'Derived alpha summary.', generatorVersion: 'test-1',
      inputRefs: [{ id: alpha.record.id, updatedAt: alpha.record.updatedAt }],
    });
    const betaArtifact = await service.recordConsolidationArtifact({
      sessionId: 's-beta', summary: 'Derived beta summary.', generatorVersion: 'test-1',
      inputRefs: [{ id: beta.record.id, updatedAt: beta.record.updatedAt }],
    });
    const emptyArtifact = await service.recordConsolidationArtifact({
      sessionId: 's-empty', summary: 'Derived session overview without commitment references.', generatorVersion: 'test-1',
      inputRefs: [],
    });
    assert.ok(alphaArtifact && betaArtifact && emptyArtifact);
    assert.equal((await service.listConsolidationArtifacts(100)).every((entry) => entry.status === 'fresh'), true);

    const archived = await service.archive(alpha.record.id, 'archive alpha for scoping', caller, 'user');
    assert.equal(archived.ok, true);
    let artifacts = await service.listConsolidationArtifacts(100);
    const bySession = (sessionId) => artifacts.find((entry) => entry.sessionId === sessionId);
    assert.equal(bySession('s-alpha').status, 'stale');
    assert.equal(bySession('s-alpha').staleReason, 'inputs-changed');
    assert.equal(bySession('s-beta').status, 'fresh', 'unrelated session artifact must not be invalidated');
    assert.equal(bySession('s-empty').status, 'fresh', 'artifact without overlapping input refs stays fresh');
    const status = service.getStatus().consolidation.artifacts;
    assert.equal(status.total, 3);
    assert.equal(status.fresh, 2);
    assert.equal(status.stale, 1);
    assert.equal(typeof status.latestAt, 'string');

    const archivedBeta = await service.archive(beta.record.id, 'archive beta for scoping', caller, 'user');
    assert.equal(archivedBeta.ok, true);
    artifacts = await service.listConsolidationArtifacts(100);
    assert.equal(bySession('s-beta').status, 'stale');
    assert.equal(bySession('s-beta').staleReason, 'inputs-changed');
    assert.equal(bySession('s-empty').status, 'fresh');
    await mounted.dispose();
  } finally { restore(); cleanupHome(home); }
});

async function runConsolidationCase(content, candidate) {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    let calls = 0;
    const llm = {
      async *stream() {
        calls += 1;
        yield { type: 'text-delta', index: 0, text: candidate };
        yield { type: 'finish', reason: { kind: 'stop' } };
      },
    };
    const mounted = await mountMemory({
      config: { embeddingEnabled: false, rerankEnabled: false },
      extraServices: { llm, agentDefaultModel: defaultModel() },
    });
    const service = mounted.service;
    const seed = await service.rememberCandidate({ kind: 'fact', content, scope: 'user' }, hostCaller({ userId: 'owner', sessionId: 's-guard' }));
    assert.equal(seed.accepted, true, 'test seed memory is accepted: ' + content);
    const session = { id: 's-guard', header: { cwd: home } };
    mounted.ctx.emit('session/event', session, compactionEvent(0, 'cmp-guard'));
    await service.whenIdle();
    const artifacts = await service.listConsolidationArtifacts(10);
    await mounted.dispose();
    return { calls, artifacts };
  } finally { restore(); cleanupHome(home); }
}

test('LLM consolidation rejects normalized short-excerpt copies while allowing legitimate summary wording', async () => {
  const cases = [
    {
      name: 'short hyphenated excerpt copied with case and punctuation changes',
      content: 'kestrel-7', candidate: 'Candidate reminder: KESTREL 7 should be remembered.', accepted: false,
    },
    {
      name: 'short single-token excerpt copied verbatim',
      content: 'xylophone', candidate: 'Remember xylophone conventions during review.', accepted: false,
    },
    {
      name: 'short CJK excerpt copied verbatim',
      content: '记住发布前测试', candidate: '候选摘要：请记住发布前测试。', accepted: false,
    },
    {
      name: 'long excerpt copied with punctuation and case changes',
      content: 'artifact raw memory marker', candidate: 'Artifact, raw-memory marker repeated.', accepted: false,
    },
    {
      name: 'short multi-token excerpt reworded with its tokens separated stays legitimate',
      content: 'run tests', candidate: 'Always run the focused test suite during review.', accepted: true,
    },
    {
      name: 'generic short single word in ordinary summary wording stays legitimate',
      content: 'tests', candidate: 'Keep tests fast and review changes carefully.', accepted: true,
    },
    {
      name: 'long excerpt paraphrased without copying stays legitimate',
      content: 'prefer pnpm for reproducible builds', candidate: 'Use the repository package manager consistently.', accepted: true,
    },
  ];
  for (const entry of cases) {
    const result = await runConsolidationCase(entry.content, entry.candidate);
    const artifact = result.artifacts.find((item) => item.status === 'fresh');
    assert.ok(artifact, entry.name + ': fresh artifact exists');
    assert.equal(result.calls, 1, entry.name + ': consolidation still asks the model once');
    const usedLlm = artifact.generatorVersion.includes('consolidation-llm-1');
    assert.equal(usedLlm, entry.accepted, entry.name + ': generator=' + artifact.generatorVersion + ' summary=' + artifact.summary);
    if (entry.accepted) assert.equal(artifact.summary, entry.candidate);
    else {
      assert.equal(artifact.generatorVersion.includes('consolidation-deterministic-1'), true);
      assert.equal(artifact.summary.includes(entry.candidate), false, 'rejected model output is not persisted');
    }
  }
});

test('consolidation artifact retention is configurable and pruning enforces a hard table-wide bound', async () => {
  assert.equal(resolveMemoryConfig({ consolidationArtifactRetention: 0 }).consolidationArtifactRetention, 1);
  assert.equal(resolveMemoryConfig({ consolidationArtifactRetention: 500 }).consolidationArtifactRetention, 100);
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const mounted = await mountMemory({ config: { embeddingEnabled: false, rerankEnabled: false, consolidationArtifactRetention: 2 } });
    const service = mounted.service;
    for (let index = 0; index < 205; index += 1) {
      const artifact = await service.recordConsolidationArtifact({
        sessionId: 's-cap-' + index, summary: 'Derived bounded artifact ' + index,
        generatorVersion: 'test-cap-1', inputRefs: [],
      });
      assert.ok(artifact);
    }
    assert.equal(service.getStatus().consolidation.artifacts.total, 200, 'the derived artifact table never grows past the hard bound');
    await new Promise((resolve) => setTimeout(resolve, 5));
    const latest = await service.recordConsolidationArtifact({
      sessionId: 's-cap-latest', summary: 'Latest derived artifact stays readable after pruning.',
      generatorVersion: 'test-cap-1', inputRefs: [],
    });
    assert.ok(latest);
    assert.equal(service.getStatus().consolidation.artifacts.total, 200);
    const readable = await service.listConsolidationArtifacts(100);
    assert.equal(readable.some((entry) => entry.id === latest.id && entry.status === 'fresh'), true, 'the newest fresh artifact remains readable after old rows are pruned');
    await mounted.dispose();
  } finally { restore(); cleanupHome(home); }
});
