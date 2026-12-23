import './admit-provisioned-patch.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  cleanupHome, makeFakeCredentials, makeFakeSkills, makeFakeTools, makeTempHome, mountMemory, withEnv,
} from '../test-support/harness.mjs';

const BASE = Date.UTC(2026, 11, 22, 0, 0, 0);
function ev(seq, type, data, extra = {}) { return { seq, time: BASE + seq * 100, type, data, ...extra }; }
function user(seq, text) {
  return ev(seq, 'user/message', { id: 'u' + seq, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } });
}
function result(seq, step, criterionId, passed, extra = {}) {
  return ev(seq, 'criterion/result', { step, criterionId, passed, ...extra });
}
function toolCall(seq, step, callId, command, extra = {}) {
  return ev(seq, 'tool/call', { step, callId, name: 'run_command', arguments: JSON.stringify({ command }), command, ...extra });
}
function toolResult(seq, step, callId, text, extra = {}) {
  return ev(seq, 'tool/result', {
    step, ...extra,
    message: { id: 't' + seq, role: 'tool', toolCallId: callId, content: [{ type: 'text', text }], source: { kind: 'tool', callId } },
  });
}
async function mountEval() {
  const home = makeTempHome();
  const restore = withEnv(home);
  const projectDir = join(home, 'repo');
  mkdirSync(join(projectDir, '.git'), { recursive: true });
  const mounted = await mountMemory({
    config: { embeddingEnabled: false, rerankEnabled: false, externalInference: false },
    tools: makeFakeTools(), skills: makeFakeSkills(), credentials: makeFakeCredentials(),
  });
  return { home, restore, projectDir, ...mounted };
}
function emitAll(ctx, session, events) { for (const item of events) ctx.emit('session/event', session, item); }

test('service paired replicates: advanced with independent required regression veto, stalled, regressed', async () => {
  const h = await mountEval();
  try {
    await h.service.defineGoalSpec({
      taskId: 'adv:turn:1', statement: 'paired replicates', goalAuthority: 'user_explicit',
      criteria: [
        { id: 'c1', weight: 1, kind: 'assertion', check: 'c1', required: true },
        { id: 'c2', weight: 2, kind: 'assertion', check: 'c2' },
      ],
    });
    const session = { id: 'adv', header: { cwd: h.projectDir } };
    emitAll(h.ctx, session, [
      ev(0, 'turn/start', { turn: 1 }), user(1, 'advance'),
      result(2, 1, 'c1', true, { replicates: [1, 1] }),
      result(3, 1, 'c2', false, { replicates: [0, 0] }),
      result(4, 2, 'c1', false, { replicates: [0, 0] }),
      result(5, 2, 'c2', true, { replicates: [1, 1] }),
      ev(6, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ]);
    await h.service.whenIdle();
    const evaluation = h.service.getTaskEvaluation('adv:turn:1');
    const step2 = evaluation.stepAssessments[1];
    assert.equal(step2.direction, 'advanced');
    assert.equal(step2.sePair, 0);
    assert.equal(step2.sePairN, 2);
    assert.ok(step2.epsilon > 0);
    assert.ok(step2.deltaLow > 0);
    assert.deepEqual(step2.requiredRegression, { present: true, required: ['c1'], severity: 'required' });
    assert.equal(step2.regression.gateVetoed, true);
    assert.equal(step2.regression.required[0], 'c1');
    assert.equal(evaluation.trajectoryAssessment.hardGate.vetoed, true);
    assert.ok(evaluation.trajectoryAssessment.hardGate.reasons.includes('required-regression-veto'));
    assert.equal(evaluation.trajectoryAssessment.hardGate.passed, false);

    await h.service.defineGoalSpec({
      taskId: 'stalled:turn:1', statement: 'stalled', goalAuthority: 'user_explicit',
      criteria: [{ id: 'c1', weight: 1, kind: 'assertion', check: 'c1' }],
    });
    const stalledSession = { id: 'stalled', header: { cwd: h.projectDir } };
    emitAll(h.ctx, stalledSession, [
      ev(0, 'turn/start', { turn: 1 }), user(1, 'stall'),
      result(2, 1, 'c1', true, { replicates: [1, 1] }),
      result(3, 2, 'c1', true, { replicates: [1, 1] }),
      ev(4, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ]);
    await h.service.whenIdle();
    const stalled = h.service.getTaskEvaluation('stalled:turn:1');
    assert.equal(stalled.stepAssessments[1].direction, 'stalled');
    assert.equal(stalled.stepAssessments[1].coverage, 1);
    assert.equal(stalled.stepAssessments[1].deltaLow, 0);

    await h.service.defineGoalSpec({
      taskId: 'regressed:turn:1', statement: 'regressed', goalAuthority: 'user_explicit',
      criteria: [{ id: 'c1', weight: 1, kind: 'assertion', check: 'c1' }],
    });
    const regressedSession = { id: 'regressed', header: { cwd: h.projectDir } };
    emitAll(h.ctx, regressedSession, [
      ev(0, 'turn/start', { turn: 1 }), user(1, 'regress'),
      result(2, 1, 'c1', true, { replicates: [1, 1] }),
      result(3, 2, 'c1', false, { replicates: [0, 0] }),
      ev(4, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ]);
    await h.service.whenIdle();
    const regressed = h.service.getTaskEvaluation('regressed:turn:1');
    assert.equal(regressed.stepAssessments[1].direction, 'regressed');
    assert.ok(regressed.stepAssessments[1].deltaHigh < 0);

    // Replicates tagged with a different assessor/rubric version never pair into SE.
    await h.service.defineGoalSpec({
      taskId: 'mismatch:turn:1', statement: 'version mismatch', goalAuthority: 'user_explicit',
      criteria: [{ id: 'c1', weight: 1, kind: 'assertion', check: 'c1' }],
    });
    const mismatchSession = { id: 'mismatch', header: { cwd: h.projectDir } };
    emitAll(h.ctx, mismatchSession, [
      ev(0, 'turn/start', { turn: 1 }), user(1, 'mismatch'),
      result(2, 1, 'c1', true, { replicates: [1, 1], assessorVersion: 'other-assessor', rubricVersion: 'other-rubric' }),
      result(3, 2, 'c1', true, { replicates: [1, 1], assessorVersion: 'other-assessor', rubricVersion: 'other-rubric' }),
      ev(4, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ]);
    await h.service.whenIdle();
    const mismatch = h.service.getTaskEvaluation('mismatch:turn:1');
    assert.equal(mismatch.stepAssessments[1].sePair, null);
    assert.equal(mismatch.stepAssessments[1].epsilon, null);
    assert.equal(mismatch.stepAssessments[1].direction, 'unknown');
  } finally { await h.dispose(); h.restore(); cleanupHome(h.home); }
});

test('evaluation reader is independent of the 800-event ring, reads raw persisted events and includes failed/intermediate tool results', async () => {
  const h = await mountEval();
  try {
    // No host readEvents: the evaluation journal must retain the early criterion despite >800 events.
    await h.service.defineGoalSpec({
      taskId: 'ring:turn:1', statement: 'ring independence', goalAuthority: 'user_explicit',
      criteria: [{ id: 'c1', weight: 1, kind: 'assertion', check: 'c1', required: true }],
    });
    const ringSession = { id: 'ring', header: { cwd: h.projectDir } };
    const ringEvents = [ev(0, 'turn/start', { turn: 1 }), user(1, 'long turn'), result(2, 1, 'c1', true)];
    for (let seq = 3; seq < 849; seq += 1) ringEvents.push(ev(seq, 'assistant/attempt', { turn: 1, step: 1, stream: [] }));
    ringEvents.push(ev(849, 'turn/end', { turn: 1, reason: { kind: 'completed' } }));
    emitAll(h.ctx, ringSession, ringEvents);
    await h.service.whenIdle();
    const ringEval = h.service.getTaskEvaluation('ring:turn:1');
    assert.equal(ringEval.progressStates.at(-1).criterionScores[0].passed, true, 'event at seq 2 survived beyond the 800-event intake ring');
    assert.equal(ringEval.stepAssessments[0].included, true);

    // Cold start: only turn/end arrives live; raw events come from session.readEvents.
    await h.service.defineGoalSpec({
      taskId: 'cold:turn:1', statement: 'cold start', goalAuthority: 'user_explicit',
      criteria: [{ id: 'c1', weight: 1, kind: 'assertion', check: 'c1' }],
    });
    const persisted = [ev(0, 'turn/start', { turn: 1 }), user(1, 'cold'), result(2, 1, 'c1', true)];
    for (let seq = 3; seq < 900; seq += 1) persisted.push(ev(seq, 'assistant/attempt', { turn: 1, step: 1, stream: [] }));
    persisted.push(ev(900, 'turn/end', { turn: 1, reason: { kind: 'completed' } }));
    let reads = 0;
    const coldSession = { id: 'cold', header: { cwd: h.projectDir }, async readEvents() { reads += 1; return persisted.slice(); } };
    h.ctx.emit('session/event', coldSession, persisted[persisted.length - 1]);
    await h.service.whenIdle();
    const coldEval = h.service.getTaskEvaluation('cold:turn:1');
    assert.ok(reads >= 1);
    assert.equal(coldEval.progressStates.at(-1).criterionScores[0].passed, true);
    assert.equal(coldEval.stepAssessments.length, 1);

    // Failed turn: failed tool result is still read for progress; closure is unknown and outcome failed.
    await h.service.defineGoalSpec({
      taskId: 'failed:turn:1', statement: 'failed turn', goalAuthority: 'user_explicit',
      criteria: [{ id: 'c1', weight: 1, kind: 'command_exit', check: 'pnpm test' }],
    });
    const failedSession = { id: 'failed', header: { cwd: h.projectDir } };
    emitAll(h.ctx, failedSession, [
      ev(0, 'turn/start', { turn: 1 }), user(1, 'run tests'),
      toolCall(2, 1, 'call-fail', 'pnpm test'),
      toolResult(3, 1, 'call-fail', 'FAILED_TOOL_MARKER command failed', { error: { name: 'ToolError', code: 'FAILED' }, meta: { intermediate: true } }),
      ev(4, 'turn/end', { turn: 1, reason: { kind: 'error', error: { code: 'FAILED' } } }),
    ]);
    await h.service.whenIdle();
    const failed = h.service.getTaskEvaluation('failed:turn:1');
    assert.equal(failed.outcomeClass, 'failed');
    assert.equal(failed.trajectoryAssessment.outcomeClass, 'failed');
    const failedStep = failed.stepAssessments[0];
    assert.equal(failedStep.closure, 'unknown');
    assert.equal(failedStep.included, false);
    assert.equal(failedStep.direction, 'unknown');
    const failedScore = failed.progressStates.at(-1).criterionScores[0];
    assert.equal(failedScore.measured, true, 'failed tool result is not dropped by a candidate-extraction filter');
    assert.equal(failedScore.passed, false);
    assert.equal(failedScore.low, 0);
    assert.equal(failed.trajectoryAssessment.terminalOutcome, 'error');

    // Intermediate tool result inside a completed turn is a valid closed step and its exit code is read.
    await h.service.defineGoalSpec({
      taskId: 'intermediate:turn:1', statement: 'intermediate result', goalAuthority: 'user_explicit',
      criteria: [{ id: 'c1', weight: 1, kind: 'command_exit', check: 'pnpm test' }],
    });
    const intermediateSession = { id: 'intermediate', header: { cwd: h.projectDir } };
    emitAll(h.ctx, intermediateSession, [
      ev(0, 'turn/start', { turn: 1 }), user(1, 'run checks'),
      toolCall(2, 1, 'call-ok', 'pnpm test'),
      toolResult(3, 1, 'call-ok', 'checks ok', { meta: { intermediate: true }, exitCode: 0 }),
      ev(4, 'assistant/message', { turn: 1, step: 2, message: { id: 'a-final', role: 'assistant', content: [{ type: 'text', text: 'All checks passed.' }], source: { kind: 'model', provider: 'p', model: 'm' } } }),
      ev(5, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ]);
    await h.service.whenIdle();
    const intermediate = h.service.getTaskEvaluation('intermediate:turn:1');
    assert.equal(intermediate.stepAssessments[0].closure, 'tool_result');
    assert.equal(intermediate.stepAssessments[0].included, true);
    assert.equal(intermediate.progressStates.find((state) => state.stepOrdinal === 1 && state.kind === 'after_step').criterionScores[0].passed, true);
    assert.equal(intermediate.stepAssessments[1].closure, 'assistant_final');
    assert.equal(intermediate.trajectoryAssessment.outcomeClass, 'completed_unverified');
  } finally { await h.dispose(); h.restore(); cleanupHome(h.home); }
});

test('replace, interrupted, orphaned steps and cancelled turns stay unknown and excluded from the valid denominator', async () => {
  const h = await mountEval();
  try {
    await h.service.defineGoalSpec({
      taskId: 'replace:turn:1', statement: 'replace', goalAuthority: 'user_explicit',
      criteria: [{ id: 'c1', weight: 1, kind: 'assertion', check: 'c1' }],
    });
    const replaceSession = { id: 'replace', header: { cwd: h.projectDir } };
    emitAll(h.ctx, replaceSession, [
      ev(0, 'turn/start', { turn: 1 }), user(1, 'replace'),
      result(2, 1, 'c1', true),
      ev(3, 'user/message', { id: 'repl', role: 'user', content: [{ type: 'text', text: 'rewritten' }], source: { kind: 'user' } }, { surfaceOp: { op: 'replace', startSeq: 2, endSeq: 2 } }),
      ev(4, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ]);
    await h.service.whenIdle();
    const replaced = h.service.getTaskEvaluation('replace:turn:1');
    assert.equal(replaced.stepAssessments[0].closure, 'unknown');
    assert.equal(replaced.stepAssessments[0].included, false);
    assert.equal(replaced.stepAssessments[0].direction, 'unknown');
    const replacedScore = replaced.progressStates.at(-1).criterionScores[0];
    assert.equal(replacedScore.measured, false, 'replaced event evidence is not scored');
    assert.equal(replacedScore.passed, null);
    assert.equal(replacedScore.low, 0);
    assert.equal(replacedScore.high, 1);

    await h.service.defineGoalSpec({
      taskId: 'interrupted:turn:1', statement: 'interrupted', goalAuthority: 'user_explicit',
      criteria: [{ id: 'c1', weight: 1, kind: 'assertion', check: 'c1' }],
    });
    const interruptedSession = { id: 'interrupted', header: { cwd: h.projectDir } };
    emitAll(h.ctx, interruptedSession, [
      ev(0, 'turn/start', { turn: 1 }), user(1, 'interrupt'),
      ev(2, 'assistant/message', { turn: 1, step: 1, interrupted: true, message: { id: 'a-int', role: 'assistant', content: [{ type: 'text', text: 'partial' }], source: { kind: 'model' } } }),
      result(3, 1, 'c1', true),
      ev(4, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ]);
    await h.service.whenIdle();
    const interrupted = h.service.getTaskEvaluation('interrupted:turn:1');
    assert.equal(interrupted.stepAssessments[0].closure, 'interrupted');
    assert.equal(interrupted.stepAssessments[0].included, false);
    assert.equal(interrupted.stepAssessments[0].direction, 'unknown');

    await h.service.defineGoalSpec({
      taskId: 'orphan:turn:1', statement: 'orphan', goalAuthority: 'user_explicit',
      criteria: [{ id: 'c1', weight: 1, kind: 'command_exit', check: 'pnpm test' }],
    });
    const orphanSession = { id: 'orphan', header: { cwd: h.projectDir } };
    emitAll(h.ctx, orphanSession, [
      ev(0, 'turn/start', { turn: 1 }), user(1, 'orphan'),
      toolCall(2, 2, 'call-orphan', 'pnpm test'),
      ev(3, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ]);
    await h.service.whenIdle();
    const orphan = h.service.getTaskEvaluation('orphan:turn:1');
    assert.equal(orphan.stepAssessments[0].closure, 'unknown');
    assert.equal(orphan.stepAssessments[0].included, false);
    assert.equal(orphan.stepAssessments[0].direction, 'unknown');
    assert.equal(orphan.trajectoryAssessment.validSteps, 0);

    await h.service.defineGoalSpec({
      taskId: 'cancel:turn:1', statement: 'cancel', goalAuthority: 'user_explicit',
      criteria: [{ id: 'c1', weight: 1, kind: 'assertion', check: 'c1' }],
    });
    const cancelSession = { id: 'cancel', header: { cwd: h.projectDir } };
    emitAll(h.ctx, cancelSession, [
      ev(0, 'turn/start', { turn: 1 }), user(1, 'cancel'),
      ev(2, 'assistant/message', { turn: 1, step: 1, message: { id: 'a', role: 'assistant', content: [{ type: 'text', text: 'partial' }], source: { kind: 'model' } } }),
      ev(3, 'turn/end', { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } }),
    ]);
    await h.service.whenIdle();
    const cancelled = h.service.getTaskEvaluation('cancel:turn:1');
    assert.equal(cancelled.outcomeClass, 'cancelled');
    assert.equal(cancelled.stepAssessments[0].included, false);
    assert.equal(cancelled.stepAssessments[0].direction, 'unknown');
  } finally { await h.dispose(); h.restore(); cleanupHome(h.home); }
});

test('idempotency key, reassessment with new rubric keeps old assessments, GoalSpec revision is not retroactive', async () => {
  const h = await mountEval();
  try {
    const taskId = 'reassess:turn:1';
    const v1 = await h.service.defineGoalSpec({
      taskId, statement: 'v1 goal', goalAuthority: 'user_explicit',
      criteria: [{ id: 'c1', weight: 1, kind: 'assertion', check: 'c1', required: true }],
    });
    const session = { id: 'reassess', header: { cwd: h.projectDir } };
    const events = [
      ev(0, 'turn/start', { turn: 1 }), user(1, 'reassess'),
      result(2, 1, 'c1', true),
      ev(3, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ];
    emitAll(h.ctx, session, events);
    await h.service.whenIdle();
    const first = h.service.getTaskEvaluation(taskId);
    assert.equal(first.batches.length, 1);
    const oldBatch = first.batches[0];
    const oldTrajectory = JSON.parse(JSON.stringify(oldBatch.trajectory));
    const oldSteps = JSON.parse(JSON.stringify(oldBatch.stepAssessments));
    const oldProgress = JSON.parse(JSON.stringify(oldBatch.progressStates));
    const oldKey = oldBatch.stepAssessments[0].idempotencyKey;
    assert.equal(oldKey.length, 64);

    // Same versions, same raw sourceHash -> same batch, no duplicate rows.
    const again = await h.service.evaluateTask(taskId);
    assert.equal(again.batches.length, 1);
    assert.equal(again.batches[0].batchId, oldBatch.batchId);
    assert.equal(again.batches[0].stepAssessments[0].id, oldBatch.stepAssessments[0].id);
    assert.equal(again.stepAssessments[0].idempotencyKey, oldKey);
    // Duplicate lifecycle turn/end with a new seq must not redo the completed job.
    h.ctx.emit('session/event', session, ev(4, 'turn/end', { turn: 1, reason: { kind: 'completed' } }));
    await h.service.whenIdle();
    assert.equal(h.service.getTaskEvaluation(taskId).batches.length, 1);

    // New rubricVersion -> new assessmentId, old rows preserved byte-for-byte.
    const reassessed = await h.service.evaluateTask(taskId, { rubricVersion: 'rubric-r2' });
    assert.equal(reassessed.batches.length, 2);
    const preserved = reassessed.batches.find((batch) => batch.batchId === oldBatch.batchId);
    assert.deepEqual(JSON.parse(JSON.stringify(preserved.trajectory)), oldTrajectory);
    assert.deepEqual(JSON.parse(JSON.stringify(preserved.stepAssessments)), oldSteps);
    assert.deepEqual(JSON.parse(JSON.stringify(preserved.progressStates)), oldProgress);
    const newBatch = reassessed.batches[1];
    assert.notEqual(newBatch.batchId, oldBatch.batchId);
    assert.notEqual(newBatch.stepAssessments[0].id, oldBatch.stepAssessments[0].id);
    assert.notEqual(newBatch.stepAssessments[0].idempotencyKey, oldKey);
    assert.equal(newBatch.trajectory.rubricVersion, 'rubric-r2');
    assert.equal(newBatch.stepAssessments[0].methodChange, true);
    assert.equal(newBatch.stepAssessments[0].deltaLow, null, 'different rubric version never mixes delta P');
    assert.equal(newBatch.stepAssessments[0].direction, 'unknown');

    // User changes the goal -> new active version, old version replaced; old steps stay on old goal.
    const v2 = await h.service.defineGoalSpec({
      taskId, statement: 'v2 goal', goalAuthority: 'user_explicit',
      criteria: [{ id: 'c2', weight: 1, kind: 'assertion', check: 'c2', required: true }],
    });
    assert.equal(v2.status, 'active');
    assert.equal(v2.supersedesId, v1.id);
    assert.equal(h.service.getGoalSpec(v1.id).status, 'replaced');
    const revised = await h.service.evaluateTask(taskId, { rubricVersion: 'rubric-r3' });
    assert.equal(revised.batches.length, 3);
    assert.equal(revised.goalSpec.id, v2.id);
    assert.equal(revised.batches.find((batch) => batch.batchId === oldBatch.batchId).goalSpecId, v1.id);
    assert.deepEqual(JSON.parse(JSON.stringify(revised.batches.find((batch) => batch.batchId === oldBatch.batchId).stepAssessments)), oldSteps);
    const latest = revised.batches[2];
    assert.equal(latest.goalSpecId, v2.id);
    assert.equal(latest.stepAssessments[0].goalSpecId, v2.id);
    assert.equal(latest.stepAssessments[0].direction, 'unknown');
    assert.equal(latest.trajectory.status, 'unknown');
    assert.equal(revised.trajectoryAssessment.goalSpecId, v2.id);
  } finally { await h.dispose(); h.restore(); cleanupHome(h.home); }
});
