import './admit-provisioned-patch.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  classifyProgressStep,
  computeEpsilon,
  computeGaeBoundary,
  computeInformationGain,
  computeMemQPrior,
  computeProgressRatio,
  computeProgressState,
  computeReturnToGo,
  computeShapley,
  computeTdBoundary,
  computeUtilityEvaluation,
  defaultAlphaForStep,
  estimateMonteCarlo,
  evaluatePavBoundary,
  normalQuantile,
  pairedReplicateSe,
  returnToGoFromStepCosts,
  returnToGoFromTerminalUtility,
  shapeReturns,
} from '../dist/index.js';
import {
  cleanupHome, makeFakeCredentials, makeFakeSkills, makeFakeTools, makeTempHome, mountMemory, withEnv,
} from '../test-support/harness.mjs';

const BASE = Date.UTC(2026, 11, 22, 0, 0, 0);
let seqBase = 0;
function ev(seq, type, data, extra = {}) { return { seq, time: BASE + seq * 100, type, data, ...extra }; }
function user(seq, text) {
  return ev(seq, 'user/message', { id: 'u' + seq, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } });
}
function result(seq, step, criterionId, passed, extra = {}) {
  return ev(seq, 'criterion/result', { step, criterionId, passed, ...extra });
}
function toolCall(seq, step, callId, command) {
  return ev(seq, 'tool/call', { step, callId, name: 'run_command', arguments: JSON.stringify({ command }), command });
}
function toolResult(seq, step, callId, text, extra = {}) {
  return ev(seq, 'tool/result', {
    step, ...extra,
    message: { id: 't' + seq, role: 'tool', toolCallId: callId, content: [{ type: 'text', text }], source: { kind: 'tool', callId } },
  });
}

async function mountEval({ config = {}, extraServices = {} } = {}) {
  const home = makeTempHome();
  const restore = withEnv(home);
  const projectDir = join(home, 'repo');
  mkdirSync(join(projectDir, '.git'), { recursive: true });
  const mounted = await mountMemory({
    config: { embeddingEnabled: false, rerankEnabled: false, externalInference: false, ...config },
    tools: makeFakeTools(), skills: makeFakeSkills(), credentials: makeFakeCredentials(), extraServices,
  });
  return { home, restore, projectDir, ...mounted };
}
function emitAll(ctx, session, events) { for (const item of events) ctx.emit('session/event', session, item); }

test('GoalSpec authority/versioning: inferred is soft, user/verifier can be hard, agent proposals cannot replace active', async () => {
  const h = await mountEval();
  try {
    const taskId = 'goal-task:turn:1';
    const inferredProposal = await h.service.defineGoalSpec({
      taskId, statement: 'proposed inferred goal', goalAuthority: 'inferred', actor: 'agent',
      criteria: [{ id: 'c1', weight: 1, kind: 'assertion', check: 'c1' }],
    });
    assert.equal(inferredProposal.status, 'proposed');
    assert.equal(inferredProposal.hardGateEligible, false);
    assert.equal(h.service.getTaskEvaluation(taskId).goalSpec, null, 'a proposed GoalSpec is not active');

    const v1 = await h.service.defineGoalSpec({
      taskId, statement: 'first explicit goal', goalAuthority: 'user_explicit', actor: 'user',
      criteria: [{ id: 'c1', weight: 1, kind: 'assertion', check: 'c1', required: true, checkerVersion: 'chk-1', testSnapshot: 'snap-1' }],
    });
    assert.equal(v1.status, 'active');
    assert.equal(v1.version, 2);
    assert.equal(v1.hardGateEligible, true);
    assert.equal(v1.criteria[0].checkerVersion, 'chk-1');

    const v2 = await h.service.defineGoalSpec({
      taskId, statement: 'second explicit goal', goalAuthority: 'verifier_derived', actor: 'host',
      criteria: [{ id: 'c2', weight: 1, kind: 'test_pass', check: 'pnpm test', required: true }],
    });
    assert.equal(v2.version, 3);
    assert.equal(v2.status, 'active');
    assert.equal(v2.hardGateEligible, true, 'verifier_derived criteria can drive a hard gate');
    assert.equal(h.service.getGoalSpec(v1.id).status, 'replaced');
    assert.equal(h.service.getTaskEvaluation(taskId).goalSpec.id, v2.id);

    const agentProposal = await h.service.defineGoalSpec({
      taskId, statement: 'agent wants a new active target', goalAuthority: 'inferred', actor: 'agent',
      criteria: [{ id: 'c3', weight: 1, kind: 'assertion', check: 'c3' }],
    });
    assert.equal(agentProposal.status, 'proposed');
    assert.equal(h.service.getTaskEvaluation(taskId).goalSpec.id, v2.id, 'agent proposal never replaces active criteria');
    await assert.rejects(() => h.service.activateGoalSpec(agentProposal.id, 'agent'), (error) => error.code === 'MEMORY_INVALID_TRANSITION');

    const soft = await h.service.defineGoalSpec({
      taskId: 'soft:turn:1', statement: 'soft inferred goal', goalAuthority: 'inferred', actor: 'user',
      criteria: [{ id: 'c1', weight: 1, kind: 'assertion', check: 'c1', required: true }],
    });
    assert.equal(soft.status, 'active');
    assert.equal(soft.hardGateEligible, false, 'inferred authority can never drive a hard gate');
    assert.equal(soft.inferred, true);
    assert.ok(soft.inferredFields.includes('statement'));
  } finally { await h.dispose(); h.restore(); cleanupHome(h.home); }
});

test('getTaskEvaluation returns required GoalSpec/progress/step/trajectory/outcome fields, unknown without GoalSpec or criteria', async () => {
  const h = await mountEval();
  try {
    const empty = h.service.getTaskEvaluation('never-evaluated');
    assert.equal(empty.goalSpec, null);
    assert.equal(empty.trajectoryAssessment, null);
    assert.equal(empty.outcomeClass, null);
    assert.deepEqual(empty.stepAssessments, []);

    const session = { id: 'eval-unknown', header: { cwd: h.projectDir } };
    emitAll(h.ctx, session, [ev(0, 'turn/start', { turn: 1 }), ev(1, 'turn/end', { turn: 1, reason: { kind: 'completed' } })]);
    await h.service.whenIdle();
    const noGoal = h.service.getTaskEvaluation('eval-unknown:turn:1');
    assert.equal(noGoal.goalSpec, null, 'no GoalSpec and no direct user text means no inferred spec');
    assert.equal(noGoal.outcomeClass, 'completed_unverified');
    assert.equal(noGoal.trajectoryAssessment.status, 'unknown');
    assert.equal(noGoal.progressStates[0].pLow, null);
    assert.equal(noGoal.progressStates[0].coverage, 0);
    assert.equal(noGoal.stepAssessments.length, 0);

    const noCriteria = await h.service.defineGoalSpec({
      taskId: 'eval-noc:turn:1', statement: 'goal without criteria', goalAuthority: 'user_explicit',
    });
    assert.equal(noCriteria.criteria.length, 0);
    const session2 = { id: 'eval-noc', header: { cwd: h.projectDir } };
    emitAll(h.ctx, session2, [
      ev(0, 'turn/start', { turn: 1 }), user(1, 'just do it'),
      result(2, 1, 'c1', true),
      ev(3, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ]);
    await h.service.whenIdle();
    const evaluation = h.service.getTaskEvaluation('eval-noc:turn:1');
    assert.equal(evaluation.goalSpec.id, noCriteria.id);
    assert.equal(evaluation.trajectoryAssessment.status, 'unknown');
    assert.equal(evaluation.trajectoryAssessment.hardGate.eligible, false);
    assert.ok(evaluation.trajectoryAssessment.hardGate.reasons.includes('no-goal-criteria'));
    assert.equal(evaluation.progressStates[0].status, 'unknown');
    assert.equal(evaluation.progressStates[0].pLow, null);
    assert.equal(evaluation.stepAssessments[0].direction, 'unknown');
    assert.equal(evaluation.outcomeClass, 'completed_unverified');
    assert.equal(evaluation.trajectoryAssessment.outcomeClass, 'completed_unverified');
    assert.equal(evaluation.trajectoryAssessment.tokens.totalTokens, null);
  } finally { await h.dispose(); h.restore(); cleanupHome(h.home); }
});

test('mandatory progress math: unknown is not zero, interval delta, regression independent, epsilon/SE/alpha boundaries', () => {
  const criteria = [
    { id: 'c1', weight: 1, kind: 'assertion', check: 'c1', required: true },
    { id: 'c2', weight: 1, kind: 'assertion', check: 'c2' },
  ];
  const before = computeProgressState(criteria, [{ id: 'c1', status: 'pass' }, { id: 'c2', status: 'fail' }]);
  const after = computeProgressState(criteria, [{ id: 'c1', status: 'unknown' }, { id: 'c2', status: 'pass' }]);
  assert.deepEqual({ pLow: before.pLow, pHigh: before.pHigh, coverage: before.coverage, point: before.point }, { pLow: 0.5, pHigh: 0.5, coverage: 1, point: 0.5 });
  assert.deepEqual({ pLow: after.pLow, pHigh: after.pHigh, coverage: after.coverage, point: after.point }, { pLow: 0.5, pHigh: 1, coverage: 0.5, point: null });
  const fixture = classifyProgressStep({
    criteria, before, after, sePair: 0.05, sePairN: 8, alpha: 0.05, epsilonFloor: 0.1, stalledCoverageThreshold: 0.8, stepOrdinal: 1,
  });
  assert.ok(Math.abs(fixture.deltaLow - 0) < 1e-12);
  assert.ok(Math.abs(fixture.deltaHigh - 0.5) < 1e-12);
  assert.ok(Math.abs(fixture.epsilon - 0.1) < 1e-12);
  assert.ok(fixture.epsilon > 0);
  assert.equal(fixture.direction, 'unknown');
  assert.equal(fixture.coverage, 0.5);
  assert.deepEqual(fixture.requiredRegression, { present: false, required: [] });

  // A required regression never overwrites direction, but independently vetoes a gate.
  const criteria2 = [
    { id: 'c1', weight: 1, kind: 'assertion', check: 'c1', required: true },
    { id: 'c2', weight: 2, kind: 'assertion', check: 'c2' },
  ];
  const b2 = computeProgressState(criteria2, [{ id: 'c1', status: 'pass' }, { id: 'c2', status: 'fail' }]);
  const a2 = computeProgressState(criteria2, [{ id: 'c1', status: 'fail' }, { id: 'c2', status: 'pass' }]);
  const reg = classifyProgressStep({ criteria: criteria2, before: b2, after: a2, sePair: 0.05, sePairN: 8, alpha: 0.05, epsilonFloor: 0.1, stalledCoverageThreshold: 0.8 });
  assert.equal(reg.direction, 'advanced');
  assert.deepEqual(reg.requiredRegression, { present: true, required: ['c1'], severity: 'required' });
  assert.equal(reg.gateVetoed, true);
  assert.equal(reg.regression.required[0], 'c1');

  // N=1 paired assessment cannot produce SE/epsilon; direction stays unknown even with a large delta.
  assert.equal(computeEpsilon({ alpha: 0.05, epsilonFloor: 0.1, sePair: 0.4, sePairN: 1 }).epsilon, null);
  const n1 = classifyProgressStep({ criteria: criteria2, before: b2, after: a2, sePair: 0.4, sePairN: 1, alpha: 0.05, epsilonFloor: 0.1 });
  assert.equal(n1.direction, 'unknown');
  assert.equal(n1.sePair, null);
  assert.equal(n1.epsilon, null);
  // Identical paired replicates have zero spread; N=2 is sufficient and epsilon floor still applies.
  const bRep = computeProgressState(criteria2, [{ id: 'c1', status: 'pass', replicates: [1, 1] }, { id: 'c2', status: 'fail', replicates: [0, 0] }]);
  const aRep = computeProgressState(criteria2, [{ id: 'c1', status: 'fail', replicates: [0, 0] }, { id: 'c2', status: 'pass', replicates: [1, 1] }]);
  const paired = pairedReplicateSe(criteria2,
    [{ id: 'c1', status: 'pass', replicates: [1, 1] }, { id: 'c2', status: 'fail', replicates: [0, 0] }],
    [{ id: 'c1', status: 'fail', replicates: [0, 0] }, { id: 'c2', status: 'pass', replicates: [1, 1] }]);
  assert.equal(paired.n, 2);
  assert.equal(paired.sePair, 0);
  const rep = classifyProgressStep({ criteria: criteria2, before: bRep, after: aRep, sePair: paired.sePair, sePairN: paired.n, alpha: 0.05, epsilonFloor: 0.1, stalledCoverageThreshold: 0.8 });
  assert.equal(rep.direction, 'advanced');

  // Stalled requires coverage >= theta and uses min(before,after) coverage.
  const scores = [
    { id: 'c1', low: 0.5, high: 0.5, measured: true, passed: null, status: 'measured', evidenceRefs: [] },
    { id: 'c2', low: 0.5, high: 0.5, measured: true, passed: null, status: 'measured', evidenceRefs: [] },
  ];
  const stateFull = { pLow: 0.5, pHigh: 0.5, coverage: 1, point: 0.5, status: 'known', scores };
  const statePartial = { pLow: 0.5, pHigh: 0.5, coverage: 0.5, point: 0.5, status: 'partial', scores };
  const stalled = classifyProgressStep({ criteria, before: stateFull, after: stateFull, sePair: 0, sePairN: 2, alpha: 0.05, epsilonFloor: 0.1, stalledCoverageThreshold: 0.8 });
  assert.equal(stalled.direction, 'stalled');
  assert.equal(stalled.coverage, 1);
  const lowCoverage = classifyProgressStep({ criteria, before: stateFull, after: statePartial, sePair: 0, sePairN: 2, alpha: 0.05, epsilonFloor: 0.1, stalledCoverageThreshold: 0.8 });
  assert.equal(lowCoverage.coverage, 0.5);
  assert.equal(lowCoverage.direction, 'unknown');

  // Sequential pre-registered alpha: default halving schedule, explicit schedule, z depends on alpha.
  assert.equal(defaultAlphaForStep({ alphaFamily: 0.05 }, 1), 0.025);
  assert.equal(defaultAlphaForStep({ alphaFamily: 0.05 }, 2), 0.0125);
  assert.equal(defaultAlphaForStep({ alphaSchedule: [0.05, 0.01] }, 2), 0.01);
  assert.equal(defaultAlphaForStep({ alphaSchedule: [0.05] }, 2), null);
  const epsLoose = computeEpsilon({ alpha: 0.05, epsilonFloor: 0, sePair: 0.2, sePairN: 4 }).epsilon;
  const epsStrict = computeEpsilon({ alpha: 0.01, epsilonFloor: 0, sePair: 0.2, sePairN: 4 }).epsilon;
  assert.ok(epsStrict > epsLoose);
  assert.ok(Math.abs(normalQuantile(0.975) - 1.9599639845) < 1e-6);

  // Version/weight/checker changes never mix delta P; methodChange is flagged.
  const changed = classifyProgressStep({
    criteria, before, after, sePair: 0.05, sePairN: 8, alpha: 0.05,
    methodVersionBefore: 'goal1@checker1@assessor1@rubric1', methodVersionAfter: 'goal2@checker2@assessor1@rubric1',
  });
  assert.equal(changed.methodChange, true);
  assert.equal(changed.deltaLow, null);
  assert.equal(changed.direction, 'unknown');

  // progressRatio only when both points exist (coverage complete) and P0 < 1.
  assert.deepEqual(computeProgressRatio({ pLow: 0, pHigh: 0, coverage: 1, point: 0 }, { pLow: 0.5, pHigh: 0.5, coverage: 1, point: 0.5 }), { value: 0.5, reason: null });
  assert.equal(computeProgressRatio({ pLow: 1, pHigh: 1, coverage: 1, point: 1 }, { pLow: 1, pHigh: 1, coverage: 1, point: 1 }).value, null);
  assert.equal(computeProgressRatio({ pLow: 0.5, pHigh: 1, coverage: 0.5, point: null }, { pLow: 1, pHigh: 1, coverage: 1, point: 1 }).value, null);

  // infoGain only on a pre-registered hypothesis set.
  const hypotheses = [
    { id: 'h1', prior: 0.5, criterionId: 'c1', predictedPass: true },
    { id: 'h2', prior: 0.5, criterionId: 'c1', predictedPass: false },
  ];
  const noSet = computeInformationGain(undefined, before, after);
  assert.equal(noSet.infoGain, null);
  const afterPass = computeProgressState(criteria, [{ id: 'c1', status: 'pass' }]);
  const ig = computeInformationGain(hypotheses, before, afterPass);
  assert.ok(ig.infoGain > 0);
  assert.equal(ig.method, 'preregistered-hypotheses-bayes');
});

test('service evaluation relabel: fixture (1,0)->(unknown,1), infoGain, alpha schedule, no verified_success without host verification', async () => {
  const h = await mountEval();
  try {
    const taskId = 'progress:turn:1';
    const spec = await h.service.defineGoalSpec({
      taskId, statement: 'two equal criteria', goalAuthority: 'user_explicit',
      criteria: [
        { id: 'c1', weight: 1, kind: 'assertion', check: 'c1', required: true },
        { id: 'c2', weight: 1, kind: 'assertion', check: 'c2' },
      ],
      plan: {
        epsilonFloor: 0.1, stalledCoverageThreshold: 0.8, alphaSchedule: [0.05, 0.04],
        hypotheses: [
          { id: 'h1', prior: 0.5, criterionId: 'c1', predictedPass: true },
          { id: 'h2', prior: 0.5, criterionId: 'c1', predictedPass: false },
        ],
      },
    });
    const session = { id: 'progress', header: { cwd: h.projectDir } };
    emitAll(h.ctx, session, [
      ev(0, 'turn/start', { turn: 1 }), user(1, 'explicit goal'),
      result(2, 1, 'c1', true), result(3, 1, 'c2', false),
      result(4, 2, 'c2', true),
      ev(5, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ]);
    await h.service.whenIdle();
    const evaluation = h.service.getTaskEvaluation(taskId);
    assert.equal(evaluation.goalSpec.id, spec.id);
    assert.equal(evaluation.outcomeClass, 'completed_unverified');
    assert.equal(evaluation.trajectoryAssessment.outcomeClass, 'completed_unverified');
    assert.notEqual(evaluation.outcomeClass, 'verified_success');
    assert.equal(evaluation.stepAssessments.length, 2);
    const step1 = evaluation.stepAssessments[0];
    const step2 = evaluation.stepAssessments[1];
    assert.equal(step1.stepOrdinal, 1);
    assert.equal(step1.closure, 'turn_end');
    assert.equal(step1.included, true);
    assert.equal(step1.alpha, 0.05);
    assert.ok(step1.infoGain > 0, 'pre-registered hypothesis set produces information gain');
    assert.equal(step1.infoGainMethod, 'preregistered-hypotheses-bayes');
    assert.equal(step2.alpha, 0.04);
    assert.equal(step2.direction, 'unknown');
    assert.ok(Math.abs(step2.deltaLow - 0) < 1e-12);
    assert.ok(Math.abs(step2.deltaHigh - 0.5) < 1e-12);
    const afterStep2 = evaluation.progressStates.find((state) => state.stepOrdinal === 2 && state.kind === 'after_step');
    assert.ok(afterStep2);
    assert.equal(afterStep2.pLow, 0.5);
    assert.equal(afterStep2.pHigh, 1);
    assert.equal(afterStep2.coverage, 0.5);
    assert.equal(afterStep2.point, null);
    assert.equal(afterStep2.status, 'partial');
    const c1Score = afterStep2.criterionScores.find((score) => score.id === 'c1');
    assert.equal(c1Score.measured, false);
    assert.equal(c1Score.low, 0);
    assert.equal(c1Score.high, 1, 'unknown criterion stays [0,1] and is not re-normalized');
    // A trajectory with no verified success yet cannot claim hard-gate success from inferred evidence.
    const inferred = await h.service.defineGoalSpec({
      taskId: 'soft-hard:turn:1', statement: 'inferred goal', goalAuthority: 'inferred', actor: 'user',
      criteria: [{ id: 'c1', weight: 1, kind: 'assertion', check: 'c1', required: true }],
    });
    const sessionSoft = { id: 'soft-hard', header: { cwd: h.projectDir } };
    emitAll(h.ctx, sessionSoft, [
      ev(0, 'turn/start', { turn: 1 }), user(1, 'soft'), result(2, 1, 'c1', true),
      ev(3, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ]);
    await h.service.whenIdle();
    const softEval = h.service.getTaskEvaluation('soft-hard:turn:1');
    assert.equal(softEval.goalSpec.id, inferred.id);
    assert.equal(softEval.trajectoryAssessment.hardGate.eligible, false);
    assert.equal(softEval.trajectoryAssessment.hardGate.passed, null);
    assert.equal(softEval.outcomeClass, 'completed_unverified');

    const explicit = await h.service.defineGoalSpec({
      taskId: 'hard-gate:turn:1', statement: 'explicit goal', goalAuthority: 'user_explicit',
      criteria: [{ id: 'c1', weight: 1, kind: 'assertion', check: 'c1', required: true }],
    });
    const sessionHard = { id: 'hard-gate', header: { cwd: h.projectDir } };
    emitAll(h.ctx, sessionHard, [
      ev(0, 'turn/start', { turn: 1 }), user(1, 'hard'), result(2, 1, 'c1', true),
      ev(3, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ]);
    await h.service.whenIdle();
    const hardEval = h.service.getTaskEvaluation('hard-gate:turn:1');
    assert.equal(hardEval.goalSpec.id, explicit.id);
    assert.equal(hardEval.trajectoryAssessment.hardGate.eligible, true);
    assert.equal(hardEval.trajectoryAssessment.hardGate.passed, true);
  } finally { await h.dispose(); h.restore(); cleanupHome(h.home); }
});

test('GoalSpec snapshot/tamper: changed checker is tamper_flag and evaluation uses original snapshot', async () => {
  const h = await mountEval();
  try {
    const taskId = 'tamper:turn:1';
    const spec = await h.service.defineGoalSpec({
      taskId, statement: 'original checker snapshot', goalAuthority: 'user_explicit',
      criteria: [{ id: 'c1', weight: 1, kind: 'assertion', check: 'checker-original', required: true, checkerVersion: 'chk-v1', testSnapshot: 'snap-v1' }],
    });
    assert.equal(spec.checkerVersion.length > 0, true);
    const session = { id: 'tamper', header: { cwd: h.projectDir } };
    emitAll(h.ctx, session, [
      ev(0, 'turn/start', { turn: 1 }), user(1, 'run original checks'),
      result(2, 1, 'c1', true, { checkerVersion: 'chk-v1' }),
      ev(3, 'checker/changed', { criterionId: 'c1', artifact: 'requiredTestFile', checkerVersion: 'chk-v2', by: 'agent' }),
      result(4, 1, 'c1', false, { checkerVersion: 'chk-v2' }),
      ev(5, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ]);
    await h.service.whenIdle();
    const evaluation = h.service.getTaskEvaluation(taskId);
    const step = evaluation.stepAssessments[0];
    assert.equal(step.tamperFlag, true);
    assert.ok(step.tamperedArtifacts.includes('requiredTestFile'));
    assert.equal(step.evaluationBasis, 'original-snapshot');
    const after = evaluation.progressStates[evaluation.progressStates.length - 1];
    assert.equal(after.criterionScores.find((score) => score.id === 'c1').passed, true, 'tampered failing recheck is ignored; original snapshot result stays');
    assert.equal(evaluation.trajectoryAssessment.criteriaMet.find((entry) => entry.id === 'c1').passed, true);
    assert.ok(evaluation.trajectoryAssessment.hardGate.reasons.includes('tamper-flag-re-evaluated-original-snapshot'));
    assert.equal(evaluation.trajectoryAssessment.hardGate.passed, true);
  } finally { await h.dispose(); h.restore(); cleanupHome(h.home); }
});
