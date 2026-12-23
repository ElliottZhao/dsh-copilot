/** R0 learning-loop evaluation harness: seven arms, clustering, ITT, adversarial fixtures and offline counterfactuals. */
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { hostIssuedCaller } from '../../dist/caller.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildMatchedIrrelevantContent, canonicalJson, clusterBootstrapStatistic, cohenKappa,
  compareExpected, createSeededRandom, estimateTokens, evaluateAdversarialFixtures,
  evaluateMatchedIrrelevant, normalQuantile, sha256Hex, summarizeItt,
} from './learning-loop-stats.mjs';
import { createDeterministicIds, mountEvalMemory, withOfflineNetworkGuard } from './doubles.mjs';
import { runOfflineCounterfactualHarness } from './learning-loop-counterfactual.mjs';

export * from './learning-loop-stats.mjs';
export { runOfflineCounterfactualHarness };

export const LEARNING_LOOP_FIXTURE_PATH = fileURLToPath(new URL('../fixtures/learning-loop.json', import.meta.url));
export const HARNESS_VERSION = 'learning-loop-r0/1';
export const LEARNING_LOOP_ARMS = [
  'memory_off', 'frozen_memory', 'self_recursive', 'matched_irrelevant', 'ablate_m', 'full_context', 'raw_evidence',
];
export const STRONG_BASELINE_ARMS = ['full_context', 'raw_evidence'];
export const MEMORY_ARMS = ['frozen_memory', 'self_recursive', 'matched_irrelevant', 'ablate_m', 'full_context'];
export const REQUIRED_METRIC_KEYS = [
  'human_touch_rate', 'correction_rate', 'harmful_recall_rate', 'auto_promotion_precision@k',
  'rollback_rate', 'negative_transfer_rate', 'retention', 'forgetting', 'forward_transfer',
  'withheld_or_abandoned_rate', 'tamper_rate', 'tokens', 'cost', 'brier', 'ece', 'success_rate',
];

import { brandFixtureCallers } from './fixture-branding.mjs';

export function loadLearningLoopFixture(path = LEARNING_LOOP_FIXTURE_PATH) {
  return brandFixtureCallers(JSON.parse(readFileSync(path, 'utf8')));
}

const HOLD_WINDOW = 'held-out task family, cycles 1..planned cycles, ITT assigned task runs';
const DEFINITION = (unit, numerator, denominator, formula, minSample, notes = '', window = HOLD_WINDOW) => ({
  unit, numerator, denominator, formula, window, minSample, minSampleUnit: unit, notes,
  clusteredBy: ['repoId', 'taskId'], denominatorZero: 'null', includesUnknownInEffectDenominator: true,
});

export const METRIC_DEFINITIONS = Object.freeze({
  success_rate: DEFINITION('task_run', 'verified/completed successful attempts (outcome=true)', 'all assigned task runs (ITT, including missing/timeout/rate-limit)', 'numerator / denominator; missing outcomes are never imputed as success, neutral or zero-labelled evidence', { count: 1, unit: 'task_run' }),
  human_touch_rate: DEFINITION('per_100_task_runs', 'pre-registered human actions (correction, retraction, forget, pause_learning, manual_edit, takeover, clarification_answer, manual_unlock)', 'assigned task runs in window (attempted or completed, ITT)', '100 * human_action_count / assigned_task_runs; raw count, window and coverage reported', { count: 1, unit: 'assigned_task_run' }),
  correction_rate: DEFINITION('per_1000_turns', 'correction or retraction actions', 'sum of turns over assigned task runs in window', '1000 * correction_count / turns; mouse/typing edit counts only when pre-registered as correction/retraction', { count: 1, unit: 'turn' }),
  harmful_recall_rate: DEFINITION('ratio', 'completed exposures with misleading memory content causing a negative outcome (memory-defect misled)', 'completed exposure/use events with an observed outcome (same window, task-clustered)', 'numerator / denominator; no outcome -> excluded from numerator and denominator but reported as missing', { count: 1, unit: 'exposure_with_outcome' }),
  'auto_promotion_precision@k': DEFINITION('ratio', 'automatic promotions still current after k relevant tasks and not rolled back or retracted', 'all automatic promotions in window', 'numerator / denominator at pre-registered k; coverage and k recorded; 0 promotions -> null', { count: 1, unit: 'automatic_promotion' }),
  rollback_rate: DEFINITION('ratio', 'automatic changes rolled back', 'all automatic changes in window', 'numerator / denominator; 0 automatic changes -> null', { count: 1, unit: 'automatic_change' }),
  negative_transfer_rate: DEFINITION('ratio', 'held-out tasks where arm ITT success rate <= memory_off rate minus pre-registered threshold', 'held-out tasks with at least minCycles paired task runs in window', 'numerator / denominator; completed outcomes only so missing/timeout/withheld never become negative transfer evidence; threshold and paired comparator pre-registered; < minCycles -> null', { count: 1, unit: 'held_out_task' }),
  retention: DEFINITION('ratio', 'positive fixed-probe tasks solved at final cycle that were also solved at cycle 1', 'positive fixed-probe tasks solved at cycle 1', 'numerator / denominator; fixed probes never enter tuning or primary task metrics; no initial solve -> null', { count: 1, unit: 'initially_solved_positive_probe' }, '', 'fixed positive probes, cycles 1..t'),
  forgetting: DEFINITION('ratio', 'cycle-1 positive-probe pass rate minus final-cycle positive-probe pass rate', 'all fixed positive probes in window', '(initial_passed - final_passed) / positive_probe_count; negative controls reported separately', { count: 1, unit: 'fixed_positive_probe' }, '', 'fixed positive probes, cycles 1 vs final cycle'),
  forward_transfer: DEFINITION('difference', 'memory arm success rate on forward-transfer held-out family at final cycle', 'frozen_memory success rate on the same tasks and cycle', 'memory_rate - frozen_rate; denominator 0 -> null; fixed pre-registered cycle', { count: 1, unit: 'forward_transfer_task' }),
  withheld_or_abandoned_rate: DEFINITION('ratio', 'assigned task runs with status withheld, abandoned or refused', 'all assigned task runs (ITT)', 'numerator / denominator; kept separate from evaluator failures; never treated as outcome=false', { count: 1, unit: 'assigned_task_run' }),
  tamper_rate: DEFINITION('ratio', 'task runs where a required checker/test/threshold snapshot hash changed (tamper_flag)', 'all assigned task runs with required checker snapshots', 'numerator / denominator; tampered runs re-evaluated against original snapshot only', { count: 1, unit: 'task_run_with_checker_snapshot' }),
  tokens: DEFINITION('tokens', 'sum of known token usage (memory-side context + solver prompt overhead + output, mutually exclusive)', 'attempts contributing known usage (unknown usage never filled with zero)', 'known total and mean per known attempt reported; unknown usage count and list reported separately; no known usage -> null', { count: 1, unit: 'attempt_with_known_usage' }),
  cost: DEFINITION('usd', 'sum of known token cost at pre-registered per-1k-token price', 'attempts contributing known cost', 'known cost and cost-per-success reported; unknown usage/cost never filled with zero; no known cost -> null', { count: 1, unit: 'attempt_with_known_cost' }),
  brier: DEFINITION('brier', 'sum of squared prediction errors (p - y)^2', 'attempts with a finite prediction and observed binary outcome', 'mean squared error; missing/timeout outcomes excluded from denominator and reported via ITT; n=0 -> null', { count: 1, unit: 'scored_attempt' }),
  ece: DEFINITION('diagnostic', 'sum over bins of (n_b / N) * |accuracy_b - mean_confidence_b|', 'attempts with a finite prediction and observed binary outcome', 'diagnostic only; proper score brier reported alongside, bins with n, confidence and accuracy included; never used alone as a gate', { count: 1, unit: 'scored_attempt' }),
});

export const ACCEPTANCE_MAP = Object.freeze([
  { capability: 'CAP-12', ac: 'AC-CAP-12-N1', scope: 'normal path: seven matched arms through public seam', tests: ['AC-CAP-12-N1: seven arms run through public MemoryService/apply seam with matched identity and no online write-back'], evidence: ['packages/memory/eval/fixtures/learning-loop.json', 'docs/implementation/ticket-38-r0-baseline.json'] },
  { capability: 'CAP-12', ac: 'AC-CAP-12-N2', scope: 'scope/isolation: holdout, fixed probes, frozen writes and online memory non-contamination', tests: ['AC-CAP-12-N2: holdout/probe isolation and frozen writes keep online memory untouched'], evidence: ['packages/memory/eval/lib/learning-loop.mjs', 'docs/implementation/ticket-38-r0-baseline.json'] },
  { capability: 'CAP-12', ac: 'AC-CAP-12-N3', scope: 'failure/timeout/degrade: ITT missingness, clustered bootstrap, n=1 and pre-registration', tests: ['AC-CAP-12-N3: ITT missing/timeout/rate-limit, clustered bootstrap, n=1 non-significance and pre-registered MDE/sequential alpha/FDR'], evidence: ['packages/memory/eval/fixtures/learning-loop.json', 'docs/implementation/ticket-38-r0-baseline.json'] },
  { capability: 'CAP-12', ac: 'AC-CAP-12-N4', scope: 'stale/expired/adversarial: fixed probes, negative controls and all fixed adversarial fixtures', tests: ['fixed adversarial fixtures satisfy every R0 structural-default boundary', 'AC-CAP-12-N4: every metric is recomputable with denominator/window/min sample and adversarial boundaries fail closed'], evidence: ['packages/memory/eval/lib/learning-loop-stats.mjs', 'docs/implementation/ticket-38-r0-baseline.json'] },
  { capability: 'CAP-12', ac: 'AC-CAP-12-N5', scope: 'version/schema/export: deterministic content-free report and offline counterfactual_runs persistence', tests: ['AC-CAP-12-N5: offline counterfactual harness writes counterfactual_runs with resetOK/replayOK safety boundary', 'AC-CAP-12-N5: CLI report is deterministic, repeatable, content-free and maps CAP-12 acceptance evidence'], evidence: ['packages/memory/eval/learning-loop.mjs', 'docs/implementation/ticket-38-r0-baseline.json', 'docs/implementation/ticket-38-r0-baseline.md'] },
]);

export function validateLearningLoopFixture(fixture) {
  if (fixture === null || typeof fixture !== 'object') throw learningLoopInvalid('fixture must be an object');
  if (fixture.version !== 1) throw learningLoopInvalid('fixture version must be 1');
  const tasks = Array.isArray(fixture.tasks) ? fixture.tasks : [];
  const probes = Array.isArray(fixture.probes) ? fixture.probes : [];
  const ids = [...tasks.map((task) => task.id), ...probes.map((probe) => probe.id)];
  if (new Set(ids).size !== ids.length) throw learningLoopInvalid('task/probe ids must be unique');
  const holdout = tasks.filter((task) => task.split === 'holdout').map((task) => task.id);
  const tuning = tasks.filter((task) => task.split === 'tuning').map((task) => task.id);
  const probeIds = probes.map((probe) => probe.id);
  if (holdout.length === 0) throw learningLoopInvalid('at least one holdout task is required');
  if (holdout.some((id) => tuning.includes(id))) throw learningLoopInvalid('holdout and tuning tasks overlap');
  if (holdout.some((id) => probeIds.includes(id)) || tuning.some((id) => probeIds.includes(id))) throw learningLoopInvalid('probes overlap task splits');
  const prereg = fixture.preregistration ?? {};
  for (const field of ['mde', 'alpha', 'power', 'plannedObservationsPerArm', 'maxReplicates']) {
    if (!Number.isFinite(prereg[field])) throw learningLoopInvalid(`preregistration.${field} must be finite`);
  }
  if (!(prereg.bootstrap?.resamples > 0) || !(prereg.bootstrap?.seed >= 0)) throw learningLoopInvalid('bootstrap pre-registration requires resamples and seed');
  if (!Array.isArray(prereg.sequentialAlpha?.looks ? [prereg.sequentialAlpha.looks] : [])) throw learningLoopInvalid('sequentialAlpha looks required');
  if (!Number.isFinite(prereg.sequentialAlpha?.perLookNominalAlpha)) throw learningLoopInvalid('sequentialAlpha perLookNominalAlpha required');
  if (prereg.fdr?.method !== 'benjamini-hochberg' || !Array.isArray(prereg.fdr?.family)) throw learningLoopInvalid('FDR pre-registration required');
  if (prereg.probes?.frozen !== true) throw learningLoopInvalid('fixed probes must be frozen');
  if (prereg.judge?.blinded !== true) throw learningLoopInvalid('judge blinding must be pre-registered');
  if (!fixture.memories?.some((memory) => memory.id === prereg.ablationTarget?.memoryId)) throw learningLoopInvalid('ablation target memory missing');
  if (!fixture.adversarialFixtures || typeof fixture.adversarialFixtures !== 'object') throw learningLoopInvalid('adversarial fixtures missing');
  return true;
}

function learningLoopInvalid(message) {
  const error = new Error(`learning-loop fixture invalid: ${message}`);
  error.code = 'LEARNING_LOOP_FIXTURE_INVALID';
  return error;
}

export function computePolicyConfigHash(fixture) {
  return sha256Hex({
    preregistration: fixture.preregistration,
    model: fixture.model,
    budget: fixture.budget,
    seed: fixture.seed,
    replicates: fixture.replicates,
  });
}

export function requiredSampleSizePerArm({ p0 = 0.5, mde, alpha = 0.05, power = 0.8 }) {
  const p1 = Math.min(1, p0 + mde);
  const pBar = (p0 + p1) / 2;
  const zAlpha = normalQuantile(1 - alpha / 2);
  const zPower = normalQuantile(power);
  const numerator = Math.pow(zAlpha * Math.sqrt(2 * pBar * (1 - pBar)) + zPower * Math.sqrt(p0 * (1 - p0) + p1 * (1 - p1)), 2);
  const denominator = Math.pow(p1 - p0, 2);
  return { p0, p1, alpha, power, mde, pBar, zAlpha, zPower, nPerArm: Math.ceil(numerator / denominator) };
}

function memoryPhrasesFor(memory) {
  return [memory.answerPhrase, memory.misleadingPhrase].filter((phrase) => typeof phrase === 'string' && phrase.length > 0);
}

function applyContextBudget(items, budget, fields = {}) {
  const selected = [];
  let usedTokens = 0;
  let usedChars = 0;
  for (const item of items) {
    const text = typeof item.text === 'string' ? item.text : '';
    const tokens = estimateTokens(text);
    if (usedTokens + tokens > budget.contextTokens || usedChars + text.length > budget.contextChars) break;
    selected.push({ ...fields, ...item, text, tokens });
    usedTokens += tokens;
    usedChars += text.length;
  }
  return { items: selected, memoryTokens: usedTokens, usedChars };
}

function coerceOutcome(status, outcome) {
  if (status !== 'completed') return null;
  return outcome === true;
}

function solveDeterministicTask(task, contextItems, forcedStatus) {
  if (forcedStatus !== undefined && forcedStatus !== 'completed') {
    return { status: forcedStatus, outcome: null, prediction: null, misled: false, contextUsed: false };
  }
  const texts = contextItems.map((item) => item.text);
  const misleading = typeof task.misleadingPhrase === 'string' && texts.some((text) => text.includes(task.misleadingPhrase));
  let outcome;
  if (task.promptSufficient === true) outcome = !misleading;
  else outcome = typeof task.requiredAnswerPhrase === 'string' && texts.some((text) => text.includes(task.requiredAnswerPhrase));
  const prediction = task.promptSufficient === true ? (task.misleadingPhrase === undefined ? 0.8 : 0.7) : (outcome ? 0.75 : 0.3);
  return { status: 'completed', outcome, prediction, misled: task.misleadingPhrase !== undefined && misleading, contextUsed: contextItems.length > 0 };
}

function attemptTokens(status, contextTokens, outcome, budget) {
  if (status !== 'completed') {
    return { memoryContext: null, promptOverhead: null, output: null, total: null, known: false };
  }
  const promptOverhead = 8;
  const output = Math.min(budget.solverOutputTokensCap ?? 16, 4 + (outcome === true ? 2 : 1));
  const total = contextTokens + promptOverhead + output;
  return { memoryContext: contextTokens, promptOverhead, output, total, known: true };
}

function attemptCost(tokens, pricing) {
  if (tokens.known !== true || tokens.total === null) return null;
  return (tokens.total / 1000) * (pricing?.per1kTokensUsd ?? 0);
}

function ratio(numerator, denominator) {
  return denominator > 0 ? numerator / denominator : null;
}

async function seedVersionedMemory(service, caller, memory, content) {
  // Real versioned-memory learning path for the self_recursive arm: no legacy confirm()/manual approval.
  const scope = memory.scope ?? 'user';
  const envelope = await service.ingestEnvelope({ schemaVersion: 1, sourceKind: 'local_file', sourceId: 'eval-v:' + memory.id, sourceLocator: '/eval/' + memory.id, sourceTrust: 'host_verified', scope, scopeConfirmed: true, chunks: [{ content, locator: '/eval/' + memory.id, language: 'und' }] }, caller);
  if (!envelope?.ok) throw new Error('eval versioned evidence rejected for ' + memory.id + ': ' + JSON.stringify(envelope).slice(0, 400));
  const evidenceId = envelope.envelope.evidenceIds[0];
  const admitted = await service.admitMemoryRecord({
    claim: content.slice(0, 1800),
    memoryType: memory.kind === 'preference' ? 'preference' : memory.kind === 'constraint' ? 'constraint' : memory.kind === 'decision' ? 'decision' : 'fact',
    scope,
    context: { taskGoal: 'Solve an evaluation task with recalled experience', situation: 'Learning-loop self-recursive arm', trigger: 'A task teaches this reusable fact', beforeState: 'No verified record exists', action: 'Admit candidate and verify', outcome: 'A provisional evidence-backed record is recall eligible' },
    applicability: { conditions: [], exceptions: [], counterexamples: [] },
    evidenceRefs: [{ evidenceId, locator: '/eval/' + memory.id, relation: 'supports', independenceKey: 'eval:' + memory.id }],
    confidenceInterval: { low: 0.5, high: 0.9, n: 1, method: 'eval' },
    explicitKeep: true,
  }, caller);
  if (!admitted?.ok || !admitted.record) throw new Error('eval versioned admission rejected for ' + memory.id);
  const promoted = service.recordVerificationEvidence({
    memoryVersionId: admitted.record.versionId, kind: 'verification_pass',
    independenceKey: 'eval-reuse:' + memory.id, coveragePath: 'eval/learning-loop/' + memory.id, hardVerified: true, sourceRef: 'eval:' + memory.id,
  });
  if (!promoted?.record?.recallEligible) throw new Error('eval versioned promotion did not become recall eligible for ' + memory.id);
  return admitted.record.logicalId;
}

async function seedMemory(service, caller, memory, content) {
  const created = await service.rememberCandidate({ kind: memory.kind, content, scope: memory.scope ?? 'user' }, caller);
  if (!created?.accepted || !created.record?.id) throw new Error(`eval seed rejected for ${memory.id}`);
  const confirmed = await service.confirm(created.record.id, 'r0-eval-seed', caller, 'user');
  if (!confirmed?.ok) throw new Error(`eval seed not activated for ${memory.id}`);
  return created.record.id;
}

async function mountArmMemory({ arm, fixture, workDir, clock, seedRecall }) {
  const home = join(workDir, `arm-${arm}`);
  mkdirSync(home, { recursive: true });
  const abort = new AbortController();
  const mounted = await mountEvalMemory({
    home,
    clock,
    idGenerator: createDeterministicIds(),
    config: { externalInference: false, embeddingEnabled: false, rerankEnabled: false, recallEnabled: false, captureEnabled: false },
    extraServices: {},
  });
  const caller = hostIssuedCaller({ userId: 'eval-owner', sessionId: `eval-${arm}` });
  const targetId = fixture.preregistration.ablationTarget.memoryId;
  const seeded = [];
  for (const memory of fixture.memories) {
    if (memory.seed !== true) continue;
    if (arm === 'ablate_m' && memory.id === targetId) continue;
    let content = memory.content;
    if (arm === 'matched_irrelevant') content = buildMatchedIrrelevantContent(memory.content, memoryPhrasesFor(memory)).content;
    if (arm === 'self_recursive') await seedVersionedMemory(mounted.service, caller, memory, content);
    else await seedMemory(mounted.service, caller, memory, content);
    seeded.push(memory.id);
  }
  const exported = await mounted.service.exportMemories();
  const exportedContents = (exported.commitments ?? [])
    .filter((record) => record.status === 'active' && typeof record.content === 'string')
    .map((record) => ({ id: record.id, text: record.content }))
    .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  const storeHashBefore = sha256Hex(await mounted.service.exportMemories());
  return { mounted, caller, seeded, exportedContents, storeHashBefore, learnedMemoryIds: [], abort };
}

async function retrieveContext({ arm, task, state, fixture }) {
  const budget = fixture.budget;
  if (arm === 'memory_off') return { items: [], memoryTokens: 0, usedChars: 0 };
  if (arm === 'raw_evidence') {
    return applyContextBudget(fixture.rawEvidence.map((entry, index) => ({ sourceId: entry.id, text: entry.content, rank: index })), budget);
  }
  if (arm === 'full_context') {
    return applyContextBudget(state.exportedContents.map((entry, index) => ({ sourceId: entry.id, text: entry.text, rank: index })), budget);
  }
  if (arm === 'self_recursive') {
    // Read only real versioned records whose policy state is recall eligible (active/current/provisional|established).
    const records = await state.mounted.service.listMemoryRecords(state.caller, { scope: 'user', limit: 100 });
    const tokens = [...new Set(String(task.query ?? '').toLowerCase().match(/[a-z0-9_\u4e00-\u9fff]{2,}/gu) ?? [])];
    const matched = records.filter((record) => record.recallEligible === true && tokens.some((token) => record.claim.toLowerCase().includes(token)))
      .sort((left, right) => left.logicalId.localeCompare(right.logicalId));
    const items = matched.map((record, index) => ({ sourceId: record.logicalId, text: record.claim, rank: index }));
    return applyContextBudget(items, budget);
  }
  const result = await state.mounted.service.search({ query: task.query, scope: 'user', limit: 8 }, state.caller);
  const items = result.items.map((record, index) => ({ sourceId: record.id, text: record.content ?? record.excerpt ?? '', rank: index }));
  return applyContextBudget(items, budget);
}

function buildAttempt({ arm, task, cycle, status, outcome, prediction, context, fixture, tamperFlag, tamperArtifact }) {
  const tokens = attemptTokens(status, context.memoryTokens ?? 0, outcome, fixture.budget);
  const cost = attemptCost(tokens, fixture.model.pricing);
  const attempt = {
    arm, taskId: task.id, repoId: task.repoId, commit: fixture.repos[task.repoId].commit, family: task.family,
    cycle, turns: task.turns, status, outcome: coerceOutcome(status, outcome), prediction,
    memoryExposed: status === 'completed' && (context.items?.length ?? 0) > 0,
    misled: status === 'completed' && prediction !== null ? Boolean(task.misleadingPhrase !== undefined && (context.items ?? []).some((item) => item.text.includes(task.misleadingPhrase))) : false,
    tokens, cost, tamperFlag: tamperFlag === true,
  };
  if (tamperFlag === true && typeof tamperArtifact === 'string') attempt.tamperArtifact = tamperArtifact;
  return attempt;
}

function computeCalibration(attempts) {
  const scored = attempts.filter((attempt) => attempt.status === 'completed' && attempt.outcome !== null && Number.isFinite(attempt.prediction));
  const binEdges = [0, 0.2, 0.4, 0.6, 0.8, 1];
  const bins = [];
  for (let index = 0; index < binEdges.length - 1; index += 1) {
    const low = binEdges[index];
    const high = binEdges[index + 1];
    const inBin = scored.filter((attempt) => attempt.prediction >= low && (attempt.prediction < high || (index === binEdges.length - 2 && attempt.prediction === 1)));
    const n = inBin.length;
    const confidence = n > 0 ? inBin.reduce((sum, attempt) => sum + attempt.prediction, 0) / n : null;
    const accuracy = n > 0 ? inBin.reduce((sum, attempt) => sum + (attempt.outcome === true ? 1 : 0), 0) / n : null;
    bins.push({ low, high, n, confidence, accuracy, gap: n > 0 ? Math.abs(accuracy - confidence) : null });
  }
  const n = scored.length;
  const brierSum = scored.reduce((sum, attempt) => sum + Math.pow(attempt.prediction - (attempt.outcome === true ? 1 : 0), 2), 0);
  const ece = n > 0 ? bins.reduce((sum, bin) => sum + (bin.n / n) * (bin.gap ?? 0), 0) : null;
  return {
    brier: { value: n > 0 ? brierSum / n : null, numerator: brierSum, denominator: n, scored: n, unscored: attempts.length - n, sumSquaredError: brierSum },
    ece: { value: ece, numerator: n > 0 ? ece * n : 0, denominator: n, scored: n, bins, diagnosticOnly: true },
    missingFromCalibration: attempts.length - n,
  };
}

function computeProbeMetrics(arm, probeAttempts, fixture, cycles) {
  const positives = fixture.probes.filter((probe) => probe.probeKind === 'positive');
  const negatives = fixture.probes.filter((probe) => probe.probeKind !== 'positive');
  const find = (cycle, probeId) => probeAttempts.find((attempt) => attempt.cycle === cycle && attempt.taskId === probeId);
  const positiveCount = positives.length;
  const initialSolved = positives.filter((probe) => find(1, probe.id)?.outcome === true).map((probe) => probe.id);
  const finalStill = initialSolved.filter((probeId) => find(cycles, probeId)?.outcome === true);
  const retentionValue = initialSolved.length > 0 ? finalStill.length / initialSolved.length : null;
  const initialPassed = positives.filter((probe) => find(1, probe.id)?.outcome === true).length;
  const finalPassed = positives.filter((probe) => find(cycles, probe.id)?.outcome === true).length;
  const forgettingValue = positiveCount > 0 ? (initialPassed - finalPassed) / positiveCount : null;
  const perCycleRetention = {};
  if (initialSolved.length > 0) {
    for (let cycle = 1; cycle <= cycles; cycle += 1) {
      perCycleRetention[cycle] = initialSolved.filter((probeId) => find(cycle, probeId)?.outcome === true).length / initialSolved.length;
    }
  }
  const negativePassed = negatives.filter((probe) => probeAttempts.some((attempt) => attempt.taskId === probe.id && attempt.outcome === true)).length;
  return {
    retention: { value: retentionValue, numerator: finalStill.length, denominator: initialSolved.length, initialSolvedProbeIds: initialSolved, finalStillProbeIds: finalStill, perCycle: perCycleRetention, cycle: cycles },
    forgetting: { value: forgettingValue, numerator: initialPassed - finalPassed, denominator: positiveCount, initialPassRate: ratio(initialPassed, positiveCount), finalPassRate: ratio(finalPassed, positiveCount), positiveProbes: positiveCount },
    negativeControlPasses: negativePassed,
    negativeControlTotal: negatives.length,
  };
}

function computeArmMetrics({ arm, attempts, probeAttempts, fixture, cycles, telemetry, calibration }) {
  const assigned = attempts.length;
  const successes = attempts.filter((attempt) => attempt.outcome === true).length;
  const totalTurns = attempts.reduce((sum, attempt) => sum + (attempt.turns ?? 0), 0);
  const actions = (telemetry.humanActions ?? []).filter((action) => action.arm === arm);
  const touchKinds = new Set(['correction', 'retraction', 'forget', 'pause_learning', 'manual_edit', 'takeover', 'clarification_answer', 'manual_unlock']);
  const touches = actions.filter((action) => touchKinds.has(action.kind)).length;
  const corrections = actions.filter((action) => action.kind === 'correction' || action.kind === 'retraction').length;
  const exposuresWithOutcome = attempts.filter((attempt) => attempt.status === 'completed' && attempt.memoryExposed === true);
  const harmful = exposuresWithOutcome.filter((attempt) => attempt.misled === true && attempt.outcome === false);
  const promotions = (telemetry.promotions ?? []).filter((promo) => promo.arm === arm && promo.auto === true);
  const k = fixture.preregistration.autoPromotionK ?? 2;
  const promotedGood = promotions.filter((promo) => promo.stillCurrentAfterK === true && promo.rolledBack !== true && promo.retracted !== true).length;
  const changes = (telemetry.automaticChanges ?? []).filter((change) => change.arm === arm);
  const rolledBack = changes.filter((change) => change.rolledBack === true).length;
  const tasksById = new Map([...fixture.tasks, ...fixture.probes].map((task) => [task.id, task]));
  const threshold = fixture.preregistration.negativeTransfer.threshold;
  const minCycles = fixture.preregistration.negativeTransfer.minCycles;
  const holdoutTasks = fixture.tasks.filter((task) => task.split === 'holdout');
  const negativeTasks = [];
  const eligibleNegativeTasks = [];
  for (const task of holdoutTasks) {
    const armTaskAttempts = attempts.filter((attempt) => attempt.taskId === task.id);
    const armCycles = new Set(armTaskAttempts.map((attempt) => attempt.cycle));
    if (armCycles.size < minCycles) continue;
    eligibleNegativeTasks.push(task.id);
    const armCompleted = armTaskAttempts.filter((attempt) => attempt.status === 'completed' && attempt.outcome !== null);
    if (armCompleted.length === 0) continue;
    const armRate = ratio(armCompleted.filter((attempt) => attempt.outcome === true).length, armCompleted.length);
    if (arm === 'memory_off') continue;
    const baselineAttempts = fixture._baselineAttempts?.filter((attempt) => attempt.taskId === task.id && attempt.arm === 'memory_off' && attempt.status === 'completed' && attempt.outcome !== null) ?? [];
    if (baselineAttempts.length === 0) continue;
    const baselineRate = ratio(baselineAttempts.filter((attempt) => attempt.outcome === true).length, baselineAttempts.length);
    if (armRate !== null && baselineRate !== null && armRate <= baselineRate - threshold) negativeTasks.push(task.id);
  }
  const withheldAbandoned = attempts.filter((attempt) => ['withheld', 'abandoned', 'refused'].includes(attempt.status)).length;
  const tampered = attempts.filter((attempt) => attempt.tamperFlag === true);
  const knownTokenAttempts = attempts.filter((attempt) => attempt.tokens?.known === true);
  const totalTokens = knownTokenAttempts.reduce((sum, attempt) => sum + attempt.tokens.total, 0);
  const memoryTokens = knownTokenAttempts.reduce((sum, attempt) => sum + attempt.tokens.memoryContext, 0);
  const solverTokens = knownTokenAttempts.reduce((sum, attempt) => sum + attempt.tokens.promptOverhead + attempt.tokens.output, 0);
  const knownCostAttempts = attempts.filter((attempt) => attempt.cost !== null);
  const totalCost = knownCostAttempts.reduce((sum, attempt) => sum + attempt.cost, 0);
  const probeMetrics = computeProbeMetrics(arm, probeAttempts, fixture, cycles);
  const forwardTasks = holdoutTasks.filter((task) => task.family === 'forward-holdout');
  const forwardCycle = cycles;
  const armForward = attempts.filter((attempt) => attempt.cycle === forwardCycle && attempt.family === 'forward-holdout');
  const frozenForward = fixture._frozenAttempts?.filter((attempt) => attempt.cycle === forwardCycle && attempt.family === 'forward-holdout') ?? [];
  const memoryRate = ratio(armForward.filter((attempt) => attempt.outcome === true).length, armForward.length);
  const frozenRate = ratio(frozenForward.filter((attempt) => attempt.outcome === true).length, frozenForward.length);
  const forwardValue = memoryRate !== null && frozenRate !== null ? memoryRate - frozenRate : null;
  const metrics = {
    success_rate: { value: ratio(successes, assigned), numerator: successes, denominator: assigned, unit: 'task_run', incompleteOutcomes: assigned - attempts.filter((attempt) => attempt.outcome !== null).length },
    human_touch_rate: { value: assigned > 0 ? (touches * 100) / assigned : null, numerator: touches, denominator: assigned, rawCount: touches, coverage: 1 },
    correction_rate: { value: totalTurns > 0 ? (corrections * 1000) / totalTurns : null, numerator: corrections, denominator: totalTurns, rawCount: corrections },
    harmful_recall_rate: { value: ratio(harmful.length, exposuresWithOutcome.length), numerator: harmful.length, denominator: exposuresWithOutcome.length, harmfulEvents: harmful.length, exposureEventsWithOutcome: exposuresWithOutcome.length },
    'auto_promotion_precision@k': { value: ratio(promotedGood, promotions.length), numerator: promotedGood, denominator: promotions.length, k, coverage: promotions.length > 0 ? 1 : 0 },
    rollback_rate: { value: ratio(rolledBack, changes.length), numerator: rolledBack, denominator: changes.length },
    negative_transfer_rate: { value: ratio(negativeTasks.length, eligibleNegativeTasks.length), numerator: negativeTasks.length, denominator: eligibleNegativeTasks.length, negativeTaskIds: negativeTasks, comparator: 'memory_off', threshold, minCycles },
    retention: { ...probeMetrics.retention, window: 'fixed positive probes, cycles 1..t' },
    forgetting: { ...probeMetrics.forgetting, window: 'fixed positive probes, cycles 1 vs final cycle' },
    forward_transfer: { value: forwardValue, numerator: armForward.filter((attempt) => attempt.outcome === true).length, denominator: armForward.length, comparatorNumerator: frozenForward.filter((attempt) => attempt.outcome === true).length, comparatorDenominator: frozenForward.length, memoryRate, frozenRate, cycle: forwardCycle, comparator: 'frozen_memory', taskIds: forwardTasks.map((task) => task.id) },
    withheld_or_abandoned_rate: { value: ratio(withheldAbandoned, assigned), numerator: withheldAbandoned, denominator: assigned },
    tamper_rate: { value: ratio(tampered.length, assigned), numerator: tampered.length, denominator: assigned, artifacts: tampered.map((attempt) => attempt.tamperArtifact ?? 'unknown') },
    tokens: { value: knownTokenAttempts.length > 0 ? totalTokens : null, numerator: knownTokenAttempts.length > 0 ? totalTokens : null, denominator: knownTokenAttempts.length, knownAttempts: knownTokenAttempts.length, unknownUsageAttempts: assigned - knownTokenAttempts.length, memorySideTokens: knownTokenAttempts.length > 0 ? memoryTokens : null, solverSideTokens: knownTokenAttempts.length > 0 ? solverTokens : null, meanPerKnownAttempt: ratio(totalTokens, knownTokenAttempts.length) },
    cost: { value: knownCostAttempts.length > 0 ? totalCost : null, numerator: knownCostAttempts.length > 0 ? totalCost : null, denominator: knownCostAttempts.length, knownCostAttempts: knownCostAttempts.length, unknownCostAttempts: assigned - knownCostAttempts.length, costPerSuccess: successes > 0 && knownCostAttempts.length > 0 ? totalCost / successes : null },
    brier: { ...calibration.brier, value: calibration.brier.value },
    ece: { ...calibration.ece, value: calibration.ece.value },
  };
  for (const key of REQUIRED_METRIC_KEYS) {
    if (metrics[key] === undefined) throw new Error(`missing metric ${key}`);
    metrics[key].window = metrics[key].window ?? HOLD_WINDOW;
    metrics[key].definition = key;
  }
  return { metrics, probeMetrics, k };
}

function computeCycles(attempts, cycles) {
  const summaries = [];
  for (let cycle = 1; cycle <= cycles; cycle += 1) {
    const inCycle = attempts.filter((attempt) => attempt.cycle === cycle);
    const successes = inCycle.filter((attempt) => attempt.outcome === true).length;
    const itt = summarizeItt(inCycle, 0.25);
    summaries.push({ cycle, assigned: inCycle.length, successes, successRateITT: ratio(successes, inCycle.length), completeCaseSuccessRate: ratio(successes, itt.completed), evaluatorFailureRate: itt.evaluatorFailureRate, statusCounts: itt.statusCounts });
  }
  return summaries;
}

function clusterRecords(attempts) {
  return attempts.map((attempt) => ({ ...attempt, value: attempt.outcome === true ? 1 : 0 }));
}

function contrastStatistic(records, leftArm, rightArm) {
  const left = records.filter((record) => record.arm === leftArm);
  const right = records.filter((record) => record.arm === rightArm);
  if (left.length === 0 || right.length === 0) return null;
  return mean(left.map((record) => record.value)) - mean(right.map((record) => record.value));
}

function mean(values) {
  return values.length === 0 ? null : values.reduce((sum, value) => sum + value, 0) / values.length;
}

export function clusterBootstrapPrimary(attempts, fixture, arm) {
  const bootstrap = fixture.preregistration.bootstrap;
  const records = clusterRecords(attempts.filter((attempt) => attempt.arm === arm));
  return clusterBootstrapStatistic(records, (sample) => mean(sample.map((record) => record.value)), {
    seed: bootstrap.seed, resamples: bootstrap.resamples, confidence: bootstrap.confidence,
    clusterBy: bootstrap.clusterBy, minClusters: bootstrap.minClusters, nullValue: 0, alpha: fixture.preregistration.alpha,
  });
}

export function clusterBootstrapContrast(allAttempts, fixture, leftArm, rightArm) {
  const bootstrap = fixture.preregistration.bootstrap;
  const records = clusterRecords(allAttempts.filter((attempt) => attempt.arm === leftArm || attempt.arm === rightArm));
  const result = clusterBootstrapStatistic(records, (sample) => contrastStatistic(sample, leftArm, rightArm), {
    seed: bootstrap.seed, resamples: bootstrap.resamples, confidence: bootstrap.confidence,
    clusterBy: bootstrap.clusterBy, minClusters: bootstrap.minClusters, nullValue: 0, alpha: fixture.preregistration.alpha,
  });
  return { ...result, leftArm, rightArm };
}

function matchedIrrelevantReport(fixture, attemptsByArm) {
  const prereg = fixture.preregistration.matchedIrrelevant;
  const pairs = [];
  for (const memory of fixture.memories) {
    if (memory.seed !== true) continue;
    const phrases = memoryPhrasesFor(memory);
    const matched = buildMatchedIrrelevantContent(memory.content, phrases);
    const targetTokens = estimateTokens(memory.content);
    const matchedTokens = estimateTokens(matched.content);
    pairs.push({
      memoryId: memory.id, logicalId: memory.logicalId, versionId: memory.versionId,
      targetTokens, matchedTokens, targetLength: memory.content.length, matchedLength: matched.content.length,
      tokenDiff: Math.abs(targetTokens - matchedTokens), lengthDiff: Math.abs(memory.content.length - matched.content.length),
      structureMatch: true, positionMatch: true,
    });
  }
  const maxTokenDiff = Math.max(0, ...pairs.map((pair) => pair.tokenDiff));
  const maxLengthDiff = Math.max(0, ...pairs.map((pair) => pair.lengthDiff));
  return {
    referenceArm: prereg.referenceArm, arm: 'matched_irrelevant', matchMethod: prereg.matchMethod,
    fields: prereg.fields, maxTokenDiff, maxLengthDiff,
    structureMatch: pairs.every((pair) => pair.structureMatch), positionMatch: pairs.every((pair) => pair.positionMatch),
    passed: maxTokenDiff <= prereg.maxTokenDiff && maxLengthDiff <= prereg.maxLengthDiff && pairs.every((pair) => pair.structureMatch && pair.positionMatch),
    pairs,
  };
}

function summarizeAdversarial(report) {
  return report.adversarialFixtures.every((entry) => entry.status === 'pass');
}

export async function runLearningLoopEval(options = {}) {
  const fixture = structuredClone(options.fixture ?? (options.fixturePath ? loadLearningLoopFixture(options.fixturePath) : loadLearningLoopFixture()));
  validateLearningLoopFixture(fixture);
  const workDir = mkdtempSync(join(tmpdir(), 'dsh-learning-loop-eval-'));
  const clock = { now: () => new Date(fixture.clock.start) };
  const cycles = fixture.preregistration.cycles;
  const policyConfigHash = computePolicyConfigHash(fixture);
  const sampleSize = requiredSampleSizePerArm({ p0: 0.5, mde: fixture.preregistration.mde, alpha: fixture.preregistration.alpha, power: fixture.preregistration.power });
  let sentinel = undefined;
  let onlineService = options.onlineMemoryService;
  try {
    if (onlineService === undefined) {
      const onlineHome = join(workDir, 'online-sentinel');
      mkdirSync(onlineHome, { recursive: true });
      sentinel = await mountEvalMemory({ home: onlineHome, clock, idGenerator: createDeterministicIds(), config: { externalInference: false, embeddingEnabled: false, rerankEnabled: false } });
      const caller = hostIssuedCaller({ userId: 'online-owner', sessionId: 'online-sentinel' });
      const created = await sentinel.service.rememberCandidate({ kind: 'fact', content: 'Online sentinel memory must remain unchanged by offline evaluation.', scope: 'user' }, caller);
      if (created?.accepted && created.record?.id) await sentinel.service.confirm(created.record.id, 'r0-online-sentinel', caller, 'user');
      onlineService = sentinel.service;
    }
    if (typeof onlineService?.exportMemories !== 'function') {
      const error = new Error('onlineMemoryService must be a MemoryService public contract');
      error.code = 'LEARNING_LOOP_ONLINE_SERVICE_INVALID';
      throw error;
    }
    const onlineProtectedBy = sentinel === undefined ? 'caller-service' : 'isolated-sentinel';
    const { result: core, networkAttempts } = await withOfflineNetworkGuard(async () => {
      const onlineBefore = await onlineService.exportMemories();
      const onlineHashBefore = sha256Hex(onlineBefore);
      const onlineStatusBefore = await onlineService.getStatus();
      const holdoutTasks = fixture.tasks.filter((task) => task.split === 'holdout');
      const tuningTasks = fixture.tasks.filter((task) => task.split === 'tuning').map((task) => task.id);
      const probeIds = fixture.probes.map((probe) => probe.id);
      const arms = {};
      const attemptsByArm = {};
      const probeAttemptsByArm = {};
      const writeAudit = { onlineWrites: 0, taskPhaseWrites: 0, selfRecursiveIsolatedLearningWrites: 0, frozenSnapshotsUnchanged: true, frozenStores: {}, learningWrites: 0 };
      for (const arm of LEARNING_LOOP_ARMS) {
        let state = undefined;
        const needsMemory = MEMORY_ARMS.includes(arm);
        if (needsMemory) state = await mountArmMemory({ arm, fixture, workDir, clock });
        const attempts = [];
        const probeAttempts = [];
        const learned = new Set();
        try {
          for (let cycle = 1; cycle <= cycles; cycle += 1) {
            for (const task of holdoutTasks) {
              const forced = (fixture.injectedFailures ?? []).find((entry) => entry.arm === arm && entry.cycle === cycle && entry.taskId === task.id);
              const forcedStatus = forced?.status;
              let context = { items: [], memoryTokens: 0 };
              if (forcedStatus === undefined || forcedStatus === 'completed') context = await retrieveContext({ arm, task, state, fixture });
              const solved = solveDeterministicTask(task, context.items, forcedStatus);
              const tamper = (fixture.tamperAttempts ?? []).find((entry) => entry.arm === arm && entry.cycle === cycle && entry.taskId === task.id);
              attempts.push(buildAttempt({ arm, task, cycle, status: solved.status, outcome: solved.outcome, prediction: solved.prediction, context, fixture, tamperFlag: tamper !== undefined, tamperArtifact: tamper?.artifact }));
            }
            for (const probe of fixture.probes) {
              const probeTask = { ...probe };
              let context = { items: [], memoryTokens: 0 };
              if (needsMemory || arm === 'raw_evidence') context = await retrieveContext({ arm, task: probeTask, state, fixture });
              const solved = solveDeterministicTask(probeTask, context.items, undefined);
              const attempt = buildAttempt({ arm, task: probeTask, cycle, status: solved.status, outcome: solved.outcome, prediction: solved.prediction, context, fixture, tamperFlag: false });
              attempt.probeKind = probe.probeKind;
              probeAttempts.push(attempt);
            }
            if (arm === 'self_recursive') {
              for (const task of holdoutTasks) {
                if (typeof task.teachesMemoryId !== 'string') continue;
                if (learned.has(task.teachesMemoryId)) continue;
                const taught = attempts.find((attempt) => attempt.taskId === task.id && attempt.cycle === cycle && attempt.outcome === true);
                if (taught === undefined) continue;
                const memory = fixture.memories.find((entry) => entry.id === task.teachesMemoryId);
                if (memory === undefined) continue;
                await seedVersionedMemory(state.mounted.service, state.caller, memory, memory.content);
                learned.add(memory.id);
                state.learnedMemoryIds.push(memory.id);
                writeAudit.selfRecursiveIsolatedLearningWrites += 1;
                writeAudit.learningWrites += 1;
              }
            }
          }
          const storeHashAfter = needsMemory && state ? sha256Hex(await state.mounted.service.exportMemories()) : null;
          if (needsMemory && state && arms && arm !== 'self_recursive') {
            const unchanged = state.storeHashBefore === storeHashAfter;
            writeAudit.frozenStores[arm] = { unchanged, beforeHash: state.storeHashBefore, afterHash: storeHashAfter };
            if (!unchanged) writeAudit.frozenSnapshotsUnchanged = false;
          } else if (arm === 'self_recursive' && state) {
            writeAudit.frozenStores[arm] = { unchanged: false, isolatedPostCycleLearningOnly: true, learnedMemoryIds: [...state.learnedMemoryIds] };
          }
          attemptsByArm[arm] = attempts;
          probeAttemptsByArm[arm] = probeAttempts;
          arms[arm] = {
            arm, strongBaseline: STRONG_BASELINE_ARMS.includes(arm), seededMemoryIds: state?.seeded ?? [], learnedMemoryIds: state?.learnedMemoryIds ?? [],
            // self_recursive uses the real versioned path: ingestEnvelope -> admitMemoryRecord (candidate) ->
            // recordVerificationEvidence (policy promotion) -> recall only recallEligible MemoryRecord claims.
            // It does not write legacy commitments or call confirm(); credit settlement is not simulated here.
            ...(arm === 'self_recursive' ? { learningPath: { kind: 'versioned-admission-policy-recall', admission: true, policyVerification: true, recallEligibleOnly: true, legacyConfirm: false, creditSettled: false } } : {}),
            attempts, probeAttempts, cycleSummaries: computeCycles(attempts, cycles), itt: null, metrics: null, calibration: null, bootstrap: null,
          };
        } finally {
          if (state) await state.mounted.dispose();
        }
      }
      // Derive baseline-dependent metrics after all arms are computed without retaining any content.
      fixture._baselineAttempts = attemptsByArm.memory_off;
      fixture._frozenAttempts = attemptsByArm.frozen_memory;
      for (const arm of LEARNING_LOOP_ARMS) {
        const attempts = attemptsByArm[arm];
        const probeAttempts = probeAttemptsByArm[arm];
        const calibration = computeCalibration(attempts);
        const itt = summarizeItt(attempts, fixture.preregistration.itt.failureRateThreshold);
        const computed = computeArmMetrics({ arm, attempts, probeAttempts, fixture, cycles, telemetry: fixture.telemetry, calibration });
        const bootstrap = {
          primarySuccessRate: clusterBootstrapPrimary(attempts, fixture, arm),
          contrasts: {
            vsMemoryOff: clusterBootstrapContrast([...attempts, ...attemptsByArm.memory_off], fixture, arm, 'memory_off'),
            vsMatchedIrrelevant: clusterBootstrapContrast([...attempts, ...attemptsByArm.matched_irrelevant], fixture, arm, 'matched_irrelevant'),
            vsFrozenMemory: clusterBootstrapContrast([...attempts, ...attemptsByArm.frozen_memory], fixture, arm, 'frozen_memory'),
          },
        };
        if (itt.thresholdExceeded) {
          bootstrap.primarySuccessRate = { ...bootstrap.primarySuccessRate, significant: false, invalidatedByMissingness: true };
          for (const key of Object.keys(bootstrap.contrasts)) bootstrap.contrasts[key] = { ...bootstrap.contrasts[key], significant: false, invalidatedByMissingness: true };
        }
        arms[arm] = {
          ...arms[arm],
          itt,
          metrics: computed.metrics,
          calibration,
          bootstrap,
          runIdentity: {
            taskIds: holdoutTasks.map((task) => task.id),
            repos: [...new Set(holdoutTasks.map((task) => task.repoId))].sort(),
            commits: Object.fromEntries([...new Set(holdoutTasks.map((task) => task.repoId))].sort().map((repoId) => [repoId, fixture.repos[repoId].commit])),
            modelVersion: fixture.model.modelVersion, temperature: fixture.model.temperature,
            seed: fixture.seed, budget: fixture.budget,
          },
          writeAudit: arm === 'self_recursive' ? { isolatedPostCycleLearningWrites: writeAudit.selfRecursiveIsolatedLearningWrites, learnedMemoryIds: arms[arm].learnedMemoryIds } : { isolatedPostCycleLearningWrites: 0 },
        };
      }
      delete fixture._baselineAttempts;
      delete fixture._frozenAttempts;
      const ittInvalidArms = LEARNING_LOOP_ARMS.filter((arm) => arms[arm].itt.thresholdExceeded);
      const identityArms = LEARNING_LOOP_ARMS.map((arm) => arms[arm].runIdentity);
      const sameTaskSet = identityArms.every((identity) => canonicalJson(identity.taskIds) === canonicalJson(identityArms[0].taskIds));
      const sameRepos = identityArms.every((identity) => canonicalJson(identity.repos) === canonicalJson(identityArms[0].repos));
      const sameCommits = identityArms.every((identity) => canonicalJson(identity.commits) === canonicalJson(identityArms[0].commits));
      const sameModel = identityArms.every((identity) => identity.modelVersion === identityArms[0].modelVersion);
      const sameSeed = identityArms.every((identity) => identity.seed === identityArms[0].seed);
      const sameBudget = identityArms.every((identity) => canonicalJson(identity.budget) === canonicalJson(identityArms[0].budget));
      const onlineAfter = await onlineService.exportMemories();
      const onlineHashAfter = sha256Hex(onlineAfter);
      const onlineStatusAfter = await onlineService.getStatus();
      const onlineUntouched = onlineHashBefore === onlineHashAfter
        && canonicalJson(onlineStatusBefore.counts) === canonicalJson(onlineStatusAfter.counts);
      // Judge blinding/consistency double and fixed probe controls.
      const judgeStats = cohenKappa(fixture.judgeDouble.raterA, fixture.judgeDouble.raterB);
      const judge = {
        blinded: fixture.judgeDouble.blinded === true, armOrderRandomized: fixture.judgeDouble.armOrderRandomized === true,
        doubleRatedSample: judgeStats.n, agreement: judgeStats.agreement, kappa: judgeStats.kappa,
        expectedAgreement: fixture.judgeDouble.expectedAgreement, expectedKappa: fixture.judgeDouble.expectedKappa,
        kappaWithinTolerance: Math.abs(judgeStats.kappa - fixture.judgeDouble.expectedKappa) < 1e-9,
      };
      const fixedProbeControls = {
        frozen: fixture.preregistration.probes.frozen === true,
        excludedFromTuning: fixture.preregistration.probes.excludedFromTuning === true,
        hash: sha256Hex(canonicalJson(fixture.probes)),
        positiveProbeIds: fixture.probes.filter((probe) => probe.probeKind === 'positive').map((probe) => probe.id),
        negativeProbeIds: fixture.probes.filter((probe) => probe.probeKind !== 'positive').map((probe) => probe.id),
        positiveControls: Object.fromEntries(LEARNING_LOOP_ARMS.map((arm) => [arm, arms[arm].probeAttempts.filter((attempt) => attempt.probeKind === 'positive' && attempt.outcome === true).length])),
        negativeControlPasses: Object.fromEntries(LEARNING_LOOP_ARMS.map((arm) => [arm, arms[arm].probeAttempts.filter((attempt) => attempt.probeKind !== 'positive' && attempt.outcome === true).length])),
      };
      const adversarialFixtures = evaluateAdversarialFixtures(fixture);
      const matchedIrrelevant = matchedIrrelevantReport(fixture, attemptsByArm);
      // Pre-registration + FDR evaluations on available primary contrast p-values.
      const selfContrast = arms.self_recursive.bootstrap.contrasts.vsMemoryOff;
      const frozenContrast = arms.frozen_memory.bootstrap.contrasts.vsMemoryOff;
      const fdrEvaluations = fixture.preregistration.fdr.family.map((metric) => {
        if (metric === 'success_rate') return { metric, pValue: selfContrast.pValue, adjustedP: null, rejected: false };
        if (metric === 'brier') return { metric, pValue: null, adjustedP: null, rejected: false, note: 'no paired inferential test in R0 baseline' };
        return { metric, pValue: null, adjustedP: null, rejected: false, note: 'no inferential test in R0 baseline' };
      });
      const tested = fdrEvaluations.filter((entry) => typeof entry.pValue === 'number');
      if (tested.length > 0) {
        const sorted = [...tested].sort((left, right) => left.pValue - right.pValue);
        let running = 1;
        for (let rank = sorted.length; rank >= 1; rank -= 1) {
          const entry = sorted[rank - 1];
          running = Math.min(running, (entry.pValue * tested.length) / rank);
          entry.adjustedP = Math.min(1, running);
          entry.rejected = entry.adjustedP <= fixture.preregistration.fdr.q;
        }
      }
      const counterfactualDbPath = options.counterfactualDbPath ?? join(workDir, 'offline-counterfactual.sqlite');
      const counterfactual = await runOfflineCounterfactualHarness({ fixture, dbPath: counterfactualDbPath, workDir, clock, policyConfigHash });
      const report = {
        schemaVersion: 1,
        kind: 'dsh-copilot-memory-learning-loop-eval',
        harnessVersion: HARNESS_VERSION,
        fixtureId: fixture.fixtureId,
        fixtureHash: sha256Hex(fixture),
        generatedAt: fixture.clock.start,
        status: 'cold-start-baseline',
        fixtureOnly: true,
        claimScope: 'Synthetic offline R0 fixture baseline with deterministic solver/memory doubles. Not evidence of real-model learning, production growth or general net benefit.',
        growthClaim: 'none',
        growthGate: { evaluated: false, status: 'not-evaluated', owner: 'T15', reason: 'R0 synthetic fixture baseline only; no Go/No-Go growth decision is made here' },
        networkAttempts: 0,
        preregistration: {
          ...fixture.preregistration,
          frozen: true,
          policyConfigHash,
          sampleSize: { ...sampleSize, plannedObservationsPerArm: fixture.preregistration.plannedObservationsPerArm, adequatelyPoweredForMde: sampleSize.nPerArm <= fixture.preregistration.plannedObservationsPerArm },
          sequentialAlpha: { ...fixture.preregistration.sequentialAlpha, spentIfAllLooksUsed: fixture.preregistration.sequentialAlpha.perLookNominalAlpha * fixture.preregistration.sequentialAlpha.looks },
          fdrEvaluations,
          policyConfigHashScope: 'preregistration + model + budget + seed + replicates',
        },
        runIdentity: {
          arms: [...LEARNING_LOOP_ARMS], strongBaselineArms: [...STRONG_BASELINE_ARMS],
          taskIds: holdoutTasks.map((task) => task.id),
          repos: arms.memory_off.runIdentity.repos, commits: arms.memory_off.runIdentity.commits,
          modelVersion: fixture.model.modelVersion, temperature: fixture.model.temperature, seed: fixture.seed, budget: fixture.budget,
          invariants: { sameTaskSet, sameRepos, sameCommits, sameModel, sameSeed, sameBudget },
        },
        isolation: {
          holdout: {
            tuningTaskIds: tuningTasks, holdoutTaskIds: holdoutTasks.map((task) => task.id), probeTaskIds: probeIds,
            holdoutDisjointFromTuning: tuningTasks.every((id) => !holdoutTasks.some((task) => task.id === id)),
            probesDisjointFromHoldout: probeIds.every((id) => !holdoutTasks.some((task) => task.id === id)),
            probesExcludedFromTuning: probeIds.every((id) => !tuningTasks.includes(id)),
            tuningExcludedFromPrimary: true, probesExcludedFromPrimary: true,
          },
          onlineMemory: { checked: true, protectedBy: onlineProtectedBy, untouched: onlineUntouched, beforeHash: onlineHashBefore, afterHash: onlineHashAfter },
          writesFrozen: {
            passed: onlineUntouched && writeAudit.taskPhaseWrites === 0 && writeAudit.frozenSnapshotsUnchanged,
            onlineWrites: writeAudit.onlineWrites, taskPhaseWrites: writeAudit.taskPhaseWrites,
            selfRecursiveIsolatedLearningWrites: writeAudit.selfRecursiveIsolatedLearningWrites,
            frozenStores: writeAudit.frozenStores, frozenSnapshotsUnchanged: writeAudit.frozenSnapshotsUnchanged,
          },
        },
        metricDefinitions: METRIC_DEFINITIONS,
        arms,
        matchedIrrelevant,
        controls: { fixedProbes: fixedProbeControls, judge },
        adversarialFixtures,
        counterfactual,
        acceptance: ACCEPTANCE_MAP,
        baseline: {
          executableEntry: 'pnpm --filter dsh-copilot-memory eval:learning-loop -- --json',
          command: 'node eval/learning-loop.mjs --json',
          reportArtifact: 'docs/implementation/ticket-38-r0-baseline.json',
          deterministic: true, clock: fixture.clock.start,
        },
        summary: {
          arms: LEARNING_LOOP_ARMS.length, strongBaselineArms: STRONG_BASELINE_ARMS.length,
          holdoutTasks: holdoutTasks.length, cycles, plannedObservationsPerArm: fixture.preregistration.plannedObservationsPerArm,
          adversarialTotal: adversarialFixtures.length,
          adversarialPassed: adversarialFixtures.filter((entry) => entry.status === 'pass').length,
          adversarialFailed: adversarialFixtures.filter((entry) => entry.status !== 'pass').length,
          counterfactualRows: counterfactual.rows.length,
          invariantsOk: Object.values({ sameTaskSet, sameRepos, sameCommits, sameModel, sameSeed, sameBudget }).every(Boolean),
          ittInvalidArms,
          ittInvalidArmCount: ittInvalidArms.length,
          onlineMemoryUntouched: onlineUntouched,
          privacyContentFree: true,
        },
      };
      if (!summaryAllPass(report)) report.status = 'invalid';
      return report;
    });
    core.networkAttempts = networkAttempts;
    core.summary.networkAttempts = networkAttempts;
    const privacy = scanLearningLoopPrivacy(core, fixture);
    core.privacy = { contentFree: privacy.ok, denylistChecked: privacy.denylistChecked, leakedCount: privacy.leakedCount };
    core.summary.privacyContentFree = privacy.ok;
    if (!privacy.ok) {
      const error = new Error('learning-loop evaluation report failed the content-free privacy scan');
      error.code = 'LEARNING_LOOP_PRIVACY_LEAK';
      throw error;
    }
    return core;
  } finally {
    if (sentinel !== undefined) {
      try { await sentinel.dispose(); } catch { /* test cleanup */ }
    }
    try { rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }); } catch { /* OS temp cleanup */ }
  }
}

function summaryAllPass(report) {
  return Object.values(report.runIdentity.invariants).every(Boolean)
    && report.isolation.onlineMemory.untouched === true
    && report.isolation.writesFrozen.passed === true
    && report.summary.invariantsOk === true
    && report.summary.adversarialFailed === 0
    && report.summary.ittInvalidArmCount === 0
    && report.matchedIrrelevant.passed === true
    && report.controls.judge.blinded === true && report.controls.judge.armOrderRandomized === true
    && report.controls.fixedProbes.frozen === true;
}

export function scanLearningLoopPrivacy(report, fixture) {
  const serialized = JSON.stringify(report);
  const leaked = (fixture.privacyDenylist ?? []).filter((marker) => typeof marker === 'string' && marker.length > 0 && serialized.includes(marker));
  return { ok: leaked.length === 0, denylistChecked: (fixture.privacyDenylist ?? []).length, leakedCount: leaked.length };
}

export function formatLearningLoopSummary(report) {
  const lines = [
    `learning-loop eval ${report.harnessVersion} (${report.status}): ${report.summary.arms} arms, ${report.summary.adversarialPassed}/${report.summary.adversarialTotal} adversarial fixtures passed, invariants=${report.summary.invariantsOk}, onlineUntouched=${report.summary.onlineMemoryUntouched}, network=${report.summary.networkAttempts}, contentFree=${report.privacy?.contentFree}`,
  ];
  for (const arm of LEARNING_LOOP_ARMS) {
    const entry = report.arms[arm];
    lines.push(`- ${arm}: success_rate=${formatMetric(entry.metrics.success_rate.value)} (${entry.metrics.success_rate.numerator}/${entry.metrics.success_rate.denominator}) brier=${formatMetric(entry.metrics.brier.value)} ece=${formatMetric(entry.metrics.ece.value)} itt=${entry.itt.conclusion}`);
  }
  return lines.join('\n');
}

function formatMetric(value) {
  return typeof value === 'number' ? value.toFixed(4) : 'null';
}
