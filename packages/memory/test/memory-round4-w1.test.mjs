import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NapiMemoryModule } from '../dist/adapters/napi-memory-module.js';
import { runMemoryEvalJobsPass } from '../dist/adapters/eval-scheduler.js';
import { resolveMemoryConfig } from '../dist/contracts.js';

function tempDir(label) { return mkdtempSync(join(tmpdir(), `dsh-memory-r4-w1-${label}-`)); }
function sequentialIds() { let next = 0; return { next(prefix) { next += 1; return `${prefix}_${next}`; } }; }
const actor = {
  principal: { id: 'owner', kind: 'owner' },
  scopes: [{ kind: 'user', id: 'owner' }, { kind: 'project', id: 'proj-alpha' }, { kind: 'session', id: 'sess-alpha' }, { kind: 'task', id: 'task-alpha' }],
  isSubagent: false, roles: ['owner'],
};
const ctx = (requestId) => ({ actor, purpose: 'tool', requestId });
const project = { kind: 'project', id: 'proj-alpha' };

test('neverAsk plugin setting is read by the adapter; explicit false opens a clarification gate', async () => {
  assert.equal(resolveMemoryConfig({}).neverAsk, true);
  assert.equal(resolveMemoryConfig({ neverAsk: false }).neverAsk, false);
  const dir = tempDir('neverask');
  const module = await NapiMemoryModule.open({ databasePath: join(dir, 'memory.sqlite'), busyTimeoutMs: 500, readers: 2, ids: sequentialIds(), neverAsk: false });
  try {
    const policy = await module.promotion({ action: 'get-zero-question-policy' }, ctx('policy'));
    assert.equal(policy.zeroQuestionPolicy.neverAsk, false);
    assert.equal(policy.zeroQuestionPolicy.clarificationGateEnabled, true);
    const asked = await module.promotion({ action: 'request-clarification-gate', input: {
      taskTreeId: 'tree-1', actionRef: 'action:deploy', actionReversibility: 'irreversible', actionImpact: 'high',
      claimVersionRef: 'claim-1', anchorText: 'Deploy overwrites production data', channel: 'chat',
      conflictType: 'normative', conflictingAuthority: 'user_explicit', highConfidence: true, noSafeDefault: true, scope: project,
    } }, ctx('gate'));
    assert.equal(asked.clarificationRequest.created, true);
    assert.equal(asked.clarificationRequest.gate.resolution, 'pending');
    assert.equal(asked.clarificationRequest.gate.neverAskConfigRef, 'memory-config.neverAsk');
    const explicit = await module.promotion({ action: 'get-zero-question-policy', neverAsk: true }, ctx('explicit'));
    assert.equal(explicit.zeroQuestionPolicy.neverAsk, true);
  } finally { await module.close(); }
});

test('feed-autonomy-window and the automatic eval-job scheduler round-trip through the real napi addon', async () => {
  const dir = tempDir('scheduler');
  const module = await NapiMemoryModule.open({ databasePath: join(dir, 'memory.sqlite'), busyTimeoutMs: 500, readers: 2, ids: sequentialIds() });
  try {
    const fed = await module.promotion({ action: 'feed-autonomy-window', scope: project, source: 'promotion' }, ctx('feed'));
    assert.equal(fed.autonomyWindow.window.inputTrials, 0);
    assert.equal(fed.autonomyWindow.window.counts.supported, 0);
    assert.equal(fed.autonomyWindow.window.uniqueTrials, 0);
    assert.equal(fed.autonomyWindow.state.source, 'promotion');
    assert.equal(fed.autonomyWindow.state.policyVersion, 'memory-promotion-policy/v1');
    const audits = await module.promotion({ action: 'list-autonomy-audit', filter: { scope: project, source: 'promotion' } }, ctx('audit'));
    assert.equal(audits.decisions.length, 1);
    assert.equal(audits.decisions[0].kind, 'autonomy_budget');

    const idle = await runMemoryEvalJobsPass(module, { workerId: 'worker-idle', maxJobs: 4, leaseMs: 30000 }, ctx('idle'));
    assert.equal(idle.runReport.processed, 0);
    assert.equal(idle.runReport.completed, 0);

    const enqueued = await module.evaluation({ action: 'enqueue-eval-job', input: {
      kind: 'turn_evaluation', taskId: 'task-alpha', sessionId: 'sess-alpha', turn: 1, payload: {
        taskId: 'task-alpha', sessionId: 'sess-alpha', turn: 1, terminalOutcome: 'completed', outcomeClass: 'verified_success',
      },
    } }, ctx('enqueue'));
    assert.equal(enqueued.job.status, 'pending');
    const report = await runMemoryEvalJobsPass(module, { workerId: 'worker-eval', maxJobs: 4, leaseMs: 30000 }, ctx('scheduler'));
    assert.equal(report.runReport.processed, 1);
    assert.equal(report.runReport.completed, 1);
    assert.equal(report.runReport.failed, 0);
    assert.equal(report.runReport.jobs[0].status, 'completed');
    const evaluation = await module.evaluation({ action: 'get-task-evaluation', taskId: 'task-alpha' }, ctx('read'));
    assert.ok(evaluation.evaluation.outcomeClass === 'verified_success');
    assert.ok(evaluation.evaluation.progressStates.length >= 1);
  } finally { await module.close(); }
});

test('MemoryConfig exposes the decision runtime gate settings for host bootstrap', () => {
  const resolved = resolveMemoryConfig({ decisionDisabled: true, decisionCacheEnabled: false, decisionModelMaxCallsPerTask: 3, decisionModelMaxTokensPerTask: 4000, externalInferenceAllowed: false });
  assert.equal(resolved.decisionDisabled, true);
  assert.equal(resolved.decisionCacheEnabled, false);
  assert.equal(resolved.decisionModelMaxCallsPerTask, 3);
  assert.equal(resolved.decisionModelMaxTokensPerTask, 4000);
  assert.equal(resolved.externalInferenceAllowed, false);
  const defaults = resolveMemoryConfig({});
  assert.equal(defaults.decisionDisabled, false);
  assert.equal(defaults.decisionCacheEnabled, true);
  assert.equal(defaults.externalInferenceAllowed, true);
  assert.equal(defaults.decisionModelMaxCallsPerTask, 0);
});

