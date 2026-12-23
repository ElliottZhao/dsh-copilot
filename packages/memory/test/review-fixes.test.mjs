import './admit-provisioned-patch.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
// DB-mechanics/fault-injection fixtures are confined to test-support/db-faults.mjs; behavioral assertions use public contracts.
import { rawLedgerDatabase } from '../test-support/db-faults.mjs';
import { HarnessError } from '@deepseek-ai/dsh-error';
import {
  CURRENT_SCHEMA_VERSION, MemoryError, MemoryLedger, SCHEMA_MIGRATIONS,
} from '../dist/index.js';
import {
  cleanupHome, makeFakeCredentials, makeFakeSkills, makeFakeTools, makeTempHome, mountMemory, withEnv,
} from '../test-support/harness.mjs';

const BASE_TIME = 1_700_000_000_000;
function event(seq, type, data, extra = {}) { return { seq, time: BASE_TIME + seq * 1000, type, data, ...extra }; }
function userMessage(id, text, source = { kind: 'user' }) { return { id, role: 'user', content: [{ type: 'text', text }], source }; }
function directExec(sessionId, cwd) {
  const session = { id: sessionId, header: { cwd } };
  return { signal: new AbortController().signal, agent: { id: sessionId, session } };
}
function makeLlm(calls, mode = { value: 'ok' }) {
  return {
    async *stream(options) {
      calls.push(options);
      if (mode.value === 'throw') throw new Error('host llm unavailable');
      if (mode.value === 'secret') {
        yield { type: 'text-delta', index: 0, text: 'sk-consolidationsecret12345' };
        yield { type: 'finish', reason: { kind: 'stop' } };
        return;
      }
      if (mode.value === 'copy') {
        yield { type: 'text-delta', index: 0, text: 'artifact raw memory marker' };
        yield { type: 'finish', reason: { kind: 'stop' } };
        return;
      }
      const prompt = options.messages.flatMap((message) => message.content).map((block) => block.text).join('\n');
      if (prompt.includes('Draft a review-gated memory skill')) {
        yield { type: 'text-delta', index: 0, text: JSON.stringify({ description: 'LLM described playbook', content: '# LLM drafted playbook\n\nVerify the repository first.' }) };
      } else {
        yield { type: 'text-delta', index: 0, text: 'Consolidated candidate reminder for review.' };
      }
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
  };
}

test('F2 consolidation persists bounded staleable derived artifacts, uses LLM output, falls back deterministically and avoids calls when external inference is off', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const calls = [];
    const mode = { value: 'ok' };
    const mounted = await mountMemory({
      config: { embeddingEnabled: false, rerankEnabled: false },
      extraServices: { llm: makeLlm(calls, mode), agentDefaultModel: defaultModel() },
    });
    const service = mounted.service;
    const caller = { userId: 'owner', sessionId: 's-artifact', projectId: 'git-artifact' };
    const seed = await service.rememberCandidate({ kind: 'fact', content: 'artifact raw memory marker', scope: 'user' }, caller);
    assert.equal(seed.accepted, true);
    await service.confirm(seed.record.id, 'seed artifact memory', caller, 'user');
    const session = { id: 's-artifact', header: { cwd: home } };
    const compaction = (seq, id) => event(seq, 'compaction/summary', {
      compactionId: id, summary: [{ type: 'text', text: 'COMPACTION_BODY_SHOULD_NOT_BE_SENT' }],
      shadowedSeqs: [0], shadowedRange: { start: 0, end: 1 },
    });
    mounted.ctx.emit('session/event', session, compaction(0, 'cmp-a1'));
    await service.whenIdle();
    assert.equal(calls.length, 1);
    let artifacts = await service.listConsolidationArtifacts();
    assert.equal(artifacts.length, 1);
    const llmArtifact = artifacts[0];
    assert.equal(llmArtifact.sessionId, 's-artifact');
    assert.equal(llmArtifact.status, 'fresh');
    assert.match(llmArtifact.generatorVersion, /consolidation-llm-1/);
    assert.equal(llmArtifact.summary, 'Consolidated candidate reminder for review.');
    assert.deepEqual(llmArtifact.inputRefs.map((ref) => ref.id), [seed.record.id]);
    assert.equal(JSON.stringify(llmArtifact).includes('COMPACTION_BODY_SHOULD_NOT_BE_SENT'), false);
    assert.equal(JSON.stringify(llmArtifact).includes('artifact raw memory marker'), false, 'artifact stores a derived summary, not raw memory text');
    assert.deepEqual(service.getStatus().consolidation.artifacts, {
      total: 1, fresh: 1, stale: 0, latestAt: llmArtifact.createdAt,
    });

    // LLM failure: deterministic bounded local artifact becomes fresh and supersedes the LLM artifact.
    mode.value = 'throw';
    mounted.ctx.emit('session/event', session, compaction(1, 'cmp-a2'));
    await service.whenIdle();
    artifacts = await service.listConsolidationArtifacts();
    assert.equal(artifacts.length, 2);
    const superseded = artifacts.find((entry) => entry.id === llmArtifact.id);
    const deterministic = artifacts.find((entry) => entry.id !== llmArtifact.id);
    assert.equal(superseded.status, 'stale');
    assert.equal(typeof superseded.staleReason, 'string');
    assert.equal(deterministic.status, 'fresh');
    assert.match(deterministic.generatorVersion, /consolidation-deterministic-1/);
    assert.deepEqual(deterministic.inputRefs.map((ref) => ref.id), [seed.record.id]);
    assert.equal(deterministic.summary.includes('artifact raw memory marker'), false);
    assert.equal(deterministic.summary.length <= 2000, true);

    // A new commitment that is not referenced by the fresh artifact leaves it fresh; its next compaction
    // incorporates both inputs and supersedes the previous fresh artifact.
    const second = await service.rememberCandidate({ kind: 'fact', content: 'artifact change invalidation marker', scope: 'user' }, caller);
    assert.equal(second.accepted, true);
    assert.deepEqual(service.getStatus().consolidation.artifacts, {
      total: 2, fresh: 1, stale: 1, latestAt: deterministic.updatedAt,
    });
    mode.value = 'ok';
    const callsBeforeRebuild = calls.length;
    mounted.ctx.emit('session/event', session, compaction(2, 'cmp-a3'));
    await service.whenIdle();
    assert.equal(calls.length, callsBeforeRebuild + 1, 'only the explicit consolidation signal triggers a new host LLM call');
    artifacts = await service.listConsolidationArtifacts();
    const rebuilt = artifacts.find((entry) => entry.status === 'fresh');
    assert.ok(rebuilt);
    assert.match(rebuilt.generatorVersion, /consolidation-llm-1/);
    assert.deepEqual(new Set(rebuilt.inputRefs.map((ref) => ref.id)), new Set([seed.record.id, second.record.id]));
    assert.equal(artifacts.filter((entry) => entry.status === 'fresh').length, 1);

    // Unsafe/raw-copying LLM output is rejected; deterministic fallback is persisted instead.
    mode.value = 'copy';
    mounted.ctx.emit('session/event', session, compaction(3, 'cmp-a4'));
    await service.whenIdle();
    artifacts = await service.listConsolidationArtifacts();
    const rawCopyFallback = artifacts.find((entry) => entry.status === 'fresh');
    assert.match(rawCopyFallback.generatorVersion, /consolidation-deterministic-1/);
    assert.equal(rawCopyFallback.summary.includes('artifact raw memory marker'), false);
    assert.equal(JSON.stringify(rawCopyFallback).includes('artifact raw memory marker'), false);

    mode.value = 'secret';
    mounted.ctx.emit('session/event', session, compaction(4, 'cmp-a5'));
    await service.whenIdle();
    artifacts = await service.listConsolidationArtifacts();
    const secretFallback = artifacts.find((entry) => entry.status === 'fresh');
    assert.match(secretFallback.generatorVersion, /consolidation-deterministic-1/);
    assert.equal(JSON.stringify(artifacts).includes('sk-consolidationsecret12345'), false);

    // Derived artifacts are removable derived views; hard deletion clears all of them.
    const forgotten = await service.forgetForOwnerConsole(seed.record.id);
    assert.equal(forgotten.ok, true);
    assert.equal((await service.listConsolidationArtifacts()).length, 0);
    assert.equal(service.getStatus().consolidation.artifacts.total, 0);
    await mounted.dispose();

    // External inference disabled: no model call is wasted, but a deterministic artifact is still persisted.
    const offCalls = [];
    const offMount = await mountMemory({
      config: { embeddingEnabled: false, rerankEnabled: false, externalInference: false },
      extraServices: { llm: makeLlm(offCalls, { value: 'ok' }), agentDefaultModel: defaultModel() },
    });
    const offSeed = await offMount.service.rememberCandidate({ kind: 'fact', content: 'off-external artifact marker', scope: 'user' }, caller);
    await offMount.service.confirm(offSeed.record.id, 'seed off external', caller, 'user');
    const offSession = { id: 's-artifact-off', header: { cwd: home } };
    offMount.ctx.emit('session/event', offSession, event(0, 'compaction/summary', { compactionId: 'cmp-off', shadowedSeqs: [] }));
    await offMount.service.whenIdle();
    assert.equal(offCalls.length, 0, 'no LLM call when external inference is disabled');
    const offArtifacts = await offMount.service.listConsolidationArtifacts();
    assert.equal(offArtifacts.length, 1);
    assert.match(offArtifacts[0].generatorVersion, /consolidation-deterministic-1/);
    assert.equal(offArtifacts[0].inputRefs.some((ref) => ref.id === offSeed.record.id), true);
    assert.equal(offArtifacts[0].summary.includes('off-external artifact marker'), false);
    await offMount.dispose();
  } finally { restore(); cleanupHome(home); }
});
function defaultModel() { return { currentSelection() { return { provider: 'host-default', model: 'host-model' }; } }; }

test('H3 durable capture job recovers a completed turn after restart from persisted run key and session log', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const repo = join(home, 'repo');
    mkdirSync(join(repo, '.git'), { recursive: true });
    const sessionId = 'durable-recovery-session';
    const events = [
      event(0, 'turn/start', { turn: 1 }),
      event(1, 'user/message', userMessage('u1', '记住：DURABLE_RECOVERY_MARKER 发布前运行 node test.mjs。')),
      event(2, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ];
    const snapshot = { session: { id: sessionId, cwd: repo }, events };
    const sessionQuery = { async readSession(id) { return id === sessionId ? snapshot : undefined; } };
    let started = 0;
    const hangingLlm = {
      async *stream() {
        started += 1;
        await new Promise(() => {});
      },
    };
    const first = await mountMemory({ extraServices: { llm: hangingLlm, sessionQuery } });
    const session = { id: sessionId, header: { cwd: repo }, requestHeader() { return { config: { provider: 'host-provider', model: 'host-model' } }; } };
    for (const item of events) first.ctx.emit('session/event', session, item);
    for (let tick = 0; tick < 50 && started === 0; tick += 1) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(started, 1, 'the background capture model call is in flight');
    await first.dispose();
    assert.equal(first.service.getStatus().counts.total, 0, 'disposing mid-capture leaves only the durable pending job');

    const second = await mountMemory({ extraServices: { sessionQuery } });
    await second.service.whenIdle();
    const records = await second.service.listForReview({ scope: 'session', limit: 20 }, { userId: 'owner', sessionId });
    assert.equal(records.length, 1, 'the persisted capture job is retried on startup without a new live event');
    assert.match(records[0].content, /DURABLE_RECOVERY_MARKER/);
    assert.equal(records[0].evidence.sourceRef, `session:${sessionId}#seq:1`);
    await second.dispose();
  } finally { restore(); cleanupHome(home); }
});

test('H4 local subagent without a host-derived live task never fabricates a parent:turn:0 task experience', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const mounted = await mountMemory({ tools: makeFakeTools(), skills: makeFakeSkills(), credentials: makeFakeCredentials() });
    const info = { runId: 'run-no-live-task', provider: 'spawn', parentSessionId: 'parent-mid-turn', id: 'child-mid-turn', local: true };
    mounted.ctx.emit('subagent/start', info);
    mounted.ctx.emit('subagent/end', { ...info, stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: 'finished' }] });
    await mounted.service.whenIdle();
    assert.equal((await mounted.service.listTaskExperiencesForReview(100)).length, 0);
    assert.equal(mounted.service.getStatus().taskExperiences.total, 0);
    assert.equal(mounted.service.getStatus().subagents.completed, 1, 'pairing still cleans up the activation');
    await mounted.dispose();
  } finally { restore(); cleanupHome(home); }
});

test('F8 memory_remember links optional visible evidenceRefs and direct-user low-risk capture activates only through policy', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const repo = join(home, 'repo');
    mkdirSync(join(repo, '.git'), { recursive: true });
    const tools = makeFakeTools();
    const mounted = await mountMemory({ tools, skills: makeFakeSkills(), credentials: makeFakeCredentials() });
    const exec = directExec('s-f8', repo);
    const remember = tools.get('memory_remember');
    const get = tools.get('memory_get');
    const first = await remember.execute({ kind: 'fact', content: 'evidence refs primary marker', scope: 'user' }, exec);
    assert.equal(first.accepted, true);
    const detail = await get.execute({ id: first.id, includeHistory: true }, exec);
    const evidenceId = detail.card.evidence.id;
    assert.match(evidenceId, /^ev_/);
    const second = await remember.execute({ kind: 'fact', content: 'evidence refs supporting marker', scope: 'user', evidenceRefs: [evidenceId] }, exec);
    assert.equal(second.accepted, true);
    const secondRecord = await mounted.service.get(second.id, { userId: 'owner', sessionId: 's-f8' }, { scope: 'user', includeHistory: true });
    assert.equal(secondRecord.evidenceRefs.length >= 2, true, 'primary + supporting evidence references are linked');
    assert.equal(secondRecord.evidenceRefs.some((entry) => entry.id === evidenceId), true);
    const invalid = await remember.execute({ kind: 'fact', content: 'evidence refs invalid marker', scope: 'user', evidenceRefs: ['ev_missing'] }, exec);
    assert.equal(invalid.accepted, false);
    assert.equal(invalid.code, 'MEMORY_INVALID_INPUT');

    const session = { id: 's-f8', header: { cwd: repo } };
    const events = [
      event(0, 'turn/start', { turn: 1 }),
      event(1, 'user/message', userMessage('u1', '记住：这个仓库使用 pnpm。')),
      event(2, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
      event(3, 'turn/start', { turn: 2 }),
      event(4, 'user/message', userMessage('u2', '记住：也许这个仓库使用 npm。')),
      event(5, 'turn/end', { turn: 2, reason: { kind: 'completed' } }),
    ];
    for (const item of events) mounted.ctx.emit('session/event', session, item);
    await mounted.service.whenIdle();
    const captured = await mounted.service.listForReview({ scope: 'session', limit: 20 }, { userId: 'owner', sessionId: 's-f8' });
    const fact = captured.find((entry) => entry.content.includes('这个仓库使用 pnpm'));
    const speculative = captured.find((entry) => entry.content.includes(' npm'));
    assert.equal(fact.status, 'active');
    assert.equal(fact.predicate, 'project.package_manager');
    assert.equal(fact.sourceTrust, 'user_direct');
    assert.equal(['candidate', 'disputed'].includes(speculative.status), true, 'speculative/low-risk gate never auto-activates');
    assert.equal(speculative.predicate, 'project.package_manager');
    await mounted.dispose();
  } finally { restore(); cleanupHome(home); }
});

test('F2 consolidation and skill drafting call host LLM by default, honor dedicated override and fall back deterministically', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const calls = [];
    const mode = { value: 'ok' };
    const llm = makeLlm(calls, mode);
    const mounted = await mountMemory({
      config: { embeddingEnabled: false, rerankEnabled: false },
      tools: makeFakeTools(), skills: makeFakeSkills(), credentials: makeFakeCredentials(),
      extraServices: { llm, agentDefaultModel: defaultModel() },
    });
    const service = mounted.service;
    const caller = { userId: 'owner', sessionId: 's-f2', projectId: 'git-f2', taskId: 's-f2:turn:1' };
    const seed = await service.rememberCandidate({ kind: 'fact', content: 'consolidation bounded insight marker', scope: 'user' }, caller);
    await service.confirm(seed.record.id, 'seed active', caller, 'user');
    const session = { id: 's-f2', header: { cwd: home } };
    mounted.ctx.emit('session/event', session, event(0, 'turn/start', { turn: 1 }));
    mounted.ctx.emit('session/event', session, event(1, 'compaction/summary', { compactionId: 'cmp-f2', summary: [{ type: 'text', text: 'COMPACTION_BODY_SHOULD_NOT_BE_SENT' }], shadowedSeqs: [0], shadowedRange: { start: 0, end: 1 } }));
    await service.whenIdle();
    assert.equal(calls.length, 1, 'compaction production path calls completeForConsolidation');
    assert.equal(calls[0].provider, 'host-default');
    assert.equal(calls[0].model, 'host-model');
    assert.equal(calls[0].purpose, 'copilot-memory');
    const consolidationPrompt = calls[0].messages.flatMap((message) => message.content).map((block) => block.text).join('\n');
    assert.match(consolidationPrompt, /consolidation bounded insight marker/);
    assert.equal(consolidationPrompt.includes('COMPACTION_BODY_SHOULD_NOT_BE_SENT'), false);
    assert.equal(service.getStatus().consolidation.checks, 1);

    mode.value = 'throw';
    mounted.ctx.emit('session/event', session, event(2, 'compaction/summary', { compactionId: 'cmp-f2-fail', shadowedSeqs: [], shadowedRange: { start: 0, end: 1 } }));
    await service.whenIdle();
    assert.equal(service.getStatus().consolidation.checks, 2, 'LLM failure still completes the deterministic local check');
    mode.value = 'ok';

    const record = await service.recordTaskExperience({
      lineage: { taskId: 's-f2:turn:1', rootSessionId: 's-f2', rootTurn: 1, parentSessionId: 's-f2', childSessionId: 'child-f2', runId: 'run-f2', provider: 'spawn', depth: 1, ancestorRunIds: [], activationIndex: 1 },
      taskId: 's-f2:turn:1', projectId: 'git-f2', childSessionId: 'child-f2', runId: 'run-f2', provider: 'spawn', stopReason: 'completed', outcome: 'success',
      resultSummary: 'Verified a deterministic coding workflow.', validatedFindings: ['[read_file] inspected the config'], failureModes: ['run_command failed: missing env'], lessons: ['check the environment first'], evidenceRefs: [],
      startedAt: new Date(BASE_TIME).toISOString(), endedAt: new Date(BASE_TIME + 1000).toISOString(),
    });
    assert.ok(record.record);
    const draft = await service.draftMemorySkillFromTaskExperience({ taskExperienceId: record.record.id, name: 'llm-generated-playbook', scope: 'project' });
    assert.equal(draft.description, 'LLM described playbook');
    assert.match(draft.content, /LLM drafted playbook/);
    assert.equal(calls.at(-1).provider, 'host-default');
    assert.equal(calls.at(-1).model, 'host-model');
    mode.value = 'throw';
    const fallback = await service.draftMemorySkillFromTaskExperience({ taskExperienceId: record.record.id, name: 'fallback-playbook', scope: 'project' });
    assert.match(fallback.content, /Task playbook/);
    assert.equal(fallback.status, 'candidate');
    await mounted.dispose();

    const overrideCalls = [];
    const overrideMode = { value: 'ok' };
    const overrideMount = await mountMemory({
      config: { embeddingEnabled: false, rerankEnabled: false, extractionProvider: 'dedicated-provider', extractionModel: 'dedicated-memory-model' },
      extraServices: { llm: makeLlm(overrideCalls, overrideMode), agentDefaultModel: defaultModel() },
    });
    const overrideRecord = await overrideMount.service.recordTaskExperience({
      lineage: { taskId: 'override:turn:1', rootSessionId: 'override', rootTurn: 1, parentSessionId: 'override', childSessionId: 'child-override', runId: 'run-override', provider: 'spawn', depth: 1, ancestorRunIds: [], activationIndex: 1 },
      taskId: 'override:turn:1', childSessionId: 'child-override', runId: 'run-override', provider: 'spawn', stopReason: 'completed', outcome: 'success',
      resultSummary: 'Override route probe task experience.', validatedFindings: ['[read_file] inspected'], failureModes: [], lessons: [], evidenceRefs: [],
      startedAt: new Date(BASE_TIME).toISOString(), endedAt: new Date(BASE_TIME + 1000).toISOString(),
    });
    await overrideMount.service.draftMemorySkillFromTaskExperience({ taskExperienceId: overrideRecord.record.id, name: 'override-playbook', scope: 'user' });
    assert.equal(overrideCalls.length, 1);
    assert.equal(overrideCalls[0].provider, 'dedicated-provider');
    assert.equal(overrideCalls[0].model, 'dedicated-memory-model');
    await overrideMount.dispose();
  } finally { restore(); cleanupHome(home); }
});

test('F9 export/import restores task experiences and memory skills including active files and audit', async () => {
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const mounted = await mountMemory({ tools: makeFakeTools(), skills: makeFakeSkills(), credentials: makeFakeCredentials() });
    const service = mounted.service;
    const record = await service.recordTaskExperience({
      lineage: { taskId: 'export:turn:1', rootSessionId: 'export', rootTurn: 1, parentSessionId: 'export', childSessionId: 'child-export', runId: 'run-export', provider: 'spawn', depth: 1, ancestorRunIds: [], activationIndex: 1 },
      taskId: 'export:turn:1', projectId: 'git-export', childSessionId: 'child-export', runId: 'run-export', provider: 'spawn', stopReason: 'completed', outcome: 'success',
      resultSummary: 'Verified exportable procedural experience.', validatedFindings: ['[read_file] inspected the config'], failureModes: ['run_command failed: missing env'], lessons: ['check env first'], evidenceRefs: [],
      startedAt: new Date(BASE_TIME).toISOString(), endedAt: new Date(BASE_TIME + 1000).toISOString(),
    });
    const draft = await service.draftMemorySkillFromTaskExperience({ taskExperienceId: record.record.id, name: 'exported-playbook', scope: 'project' });
    const confirmed = await service.confirmMemorySkill(draft.id, { reason: 'export backup review' });
    assert.equal(confirmed.status, 'active');
    const exported = await service.exportMemories();
    assert.equal(exported.taskExperiences.length, 1);
    assert.equal(exported.memorySkills.length, 1);
    assert.equal(exported.summary.taskExperiences, 1);
    assert.equal(exported.summary.memorySkills, 1);
    assert.equal(exported.includesSecrets, false);
    await mounted.dispose();

    const otherHome = makeTempHome();
    const restoreOther = withEnv(otherHome);
    try {
      const restoredMount = await mountMemory({ tools: makeFakeTools(), skills: makeFakeSkills(), credentials: makeFakeCredentials() });
      const imported = await restoredMount.service.importMemories(exported);
      assert.equal(imported.ok, true, JSON.stringify(imported.errors));
      assert.equal(imported.imported.taskExperiences, 1);
      assert.equal(imported.imported.memorySkills, 1);
      const experiences = await restoredMount.service.listTaskExperiencesForReview(100);
      assert.equal(experiences.length, 1);
      assert.equal(experiences[0].resultSummary, 'Verified exportable procedural experience.');
      const skills = await restoredMount.service.listMemorySkillRecords(100);
      assert.equal(skills.length, 1);
      assert.equal(skills[0].name, 'exported-playbook');
      assert.equal(skills[0].status, 'active');
      assert.equal(skills[0].loadable, true, 'an active imported skill has its derived file regenerated');
      assert.ok(skills[0].filePath && existsSync(skills[0].filePath));
      assert.equal(skills[0].audit.some((entry) => entry.action === 'confirmed'), true);
      await restoredMount.dispose();
    } finally { restoreOther(); cleanupHome(otherHome); }
  } finally { restore(); cleanupHome(home); }
});

test('F5 F6 F10 F11 public contract hides internals, MemoryError preserves HarnessError code and derived storage is versioned in schema v8', async () => {
  const error = new MemoryError('MEMORY_INVALID_INPUT', 'safe message');
  assert.equal(error instanceof HarnessError, true, 'host tool pipeline recognizes the stable error class');
  assert.equal(error.code, 'MEMORY_INVALID_INPUT');
  const serviceDts = readFileSync(fileURLToPath(new URL('../dist/service.d.ts', import.meta.url)), 'utf8');
  for (const internal of ['getLedger(', 'getLedgerForLifecycle', 'currentClock', 'refreshExternalInference', 'whenExternalInferenceSettled']) {
    assert.equal(serviceDts.includes(internal), false, `public declaration must not expose ${internal}`);
  }
  const ledgerDts = readFileSync(fileURLToPath(new URL('../dist/ledger.d.ts', import.meta.url)), 'utf8');
  assert.equal(ledgerDts.includes('database('), false, 'public ledger declaration must not expose the low-level SQLite handle');
  const contractsDts = readFileSync(fileURLToPath(new URL('../dist/contracts.d.ts', import.meta.url)), 'utf8');
  assert.equal(/\bledgerFile\b/.test(contractsDts), false, 'status contract does not expose a filesystem path');
  const home = makeTempHome();
  const restore = withEnv(home);
  try {
    const mounted = await mountMemory({ tools: makeFakeTools(), skills: makeFakeSkills(), credentials: makeFakeCredentials() });
    for (const removed of ['listTaskExperiences', 'getTaskExperience', 'getTaskExperienceByActivation', 'searchTaskExperiences']) {
      assert.equal(removed in mounted.service, false, `${removed} must not be an unscoped public reader`);
    }
    assert.equal('getLedger' in mounted.service, false, 'getLedger must not exist on the public runtime service');
    assert.equal('getLedger' in Object.getPrototypeOf(mounted.service), false);
    assert.equal(typeof mounted.service.searchTaskExperiencesForCaller, 'function');
    await mounted.dispose();
  } finally { restore(); cleanupHome(home); }

  const file = join(home, 'schema-v8.sqlite');
  const ledger = new MemoryLedger(file);
  try {
    assert.equal(CURRENT_SCHEMA_VERSION, 10);
    assert.deepEqual(SCHEMA_MIGRATIONS.map((entry) => entry.version), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    const db = rawLedgerDatabase(ledger);
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 10);
    const relations = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'memory_relations'").get();
    assert.equal(relations?.name, 'memory_relations', 'authoritative relations table is created by the ordered migration');
    const artifacts = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'consolidation_artifacts'").get();
    assert.equal(artifacts?.name, 'consolidation_artifacts', 'derived consolidation artifacts use the versioned ledger migration');
  } finally { ledger.close(); cleanupHome(home); }
});
