/** Evaluation shadow-line service: GoalSpec lifecycle, raw-event evaluation, eval jobs, costs and public reads. */
import { MemoryError, type MemoryScope } from './contracts.ts';
import type { MemoryLedger } from './ledger.ts';
import { hashText } from './safety.ts';
import { getLedgerDatabase } from './ledger-database.ts';
import type {
  EvalJob, EvalJobFilter, EvalJobInput, EvalJobStatus, EvaluateTaskOptions, EvaluationBatch,
  EvaluationRun, EvaluationServiceEventReader, GoalSpec, GoalSpecActor, GoalSpecInput, GoalSpecStatus,
  InferenceCostFilter, InferenceCostInput, InferenceCostRecord, InferenceCostSummary, TaskEvaluation,
  TaskOutcome, StrategyAssessment, StrategyAssessmentRequest, TrajectoryAssessment, StepAssessment,
  ProgressState, CriterionObservation, CriterionScore, GoalCriterion, TokenUsage, CriterionMet,
  HardGateSummary, HarmObservation, RegressionDetails, RequiredRegressionFlag, OutcomeVector,
  TaskOutcomeClass,
} from './evaluation-contracts.ts';
import {
  classifyProgressStep, computeInformationGain, computeProgressRatio, computeProgressState,
  pairedReplicateSe, normalizeCriterionObservation, criterionSeverity,
  type ProgressMathState,
} from './evaluation-math.ts';
import {
  EvaluationStore, goalSpecRowToRecord, goalSpecToRow, progressRowToRecord, progressToRow,
  stepRowToRecord, stepToRow, trajectoryRowToRecord, trajectoryToRow, outcomeRowToRecord,
  outcomeToRow, strategyRowToRecord, strategyToRow, evaluationRunRowToRecord, evaluationRunToRow,
  evalJobRowToRecord, evalJobToRow, inferenceCostRowToRecord, inferenceCostToRow,
  summarizeInferenceCosts, type GoalSpecRow, type EvalJobRow,
} from './evaluation-store.ts';
import {
  canonicalJson, deriveSteps, extractHarm, extractTokenUsage, firstDirectUserMessage,
  sha256Text, sliceTurnForEvaluation, type TurnSlice,
} from './evaluation-events.ts';
import { computeUtilityEvaluation, evaluateStrategyEstimator } from './evaluation-strategy.ts';

export interface EvaluationHost {
  readonly clock: () => Date;
  readonly idGenerator: (prefix?: string) => string;
  newId(prefix: string): string;
  requireLedger(): MemoryLedger;
  getEvaluationEventReader(): EvaluationServiceEventReader | undefined;
  /** Host lifecycle hook: schedule an automatic reflection for a newly persisted task outcome. */
  onTaskOutcomeCreated?(outcome: TaskOutcome): void;
  /** Host bridge: execute one reflection eval job without duplicating the eval_jobs contract. */
  runReflectionJob?(job: EvalJob, nowDate: Date): Promise<unknown>;
  /** Host bridge: synchronize reflection_episodes lifecycle from the shared eval job row. */
  onReflectionJobUpdated?(job: EvalJob): void;
  /** Host bridge: execute one consolidation eval job (observations/pages) without duplicating the eval_jobs contract. */
  runConsolidationJob?(job: EvalJob, nowDate: Date): Promise<unknown>;
  /** Host bridge: synchronize derived-view lifecycle from the shared eval job row. */
  onConsolidationJobUpdated?(job: EvalJob): void;
}

const CONSOLIDATION_EVAL_JOB_KINDS = new Set<string>(['observation_refresh', 'page_refresh', 'derived_maintenance']);
function isConsolidationEvalJob(kind: string): boolean { return CONSOLIDATION_EVAL_JOB_KINDS.has(kind); }

const DEFAULT_ASSESSOR_VERSION = 'eval-shadow-assessor-1';
const DEFAULT_RUBRIC_VERSION = 'eval-shadow-rubric-1';
const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_LEASE_MS = 30_000;
const DEFAULT_BACKOFF_MS = 1_000;

function nowIso(host: EvaluationHost): string { return host.clock().toISOString(); }
function nonEmpty(value: unknown): value is string { return typeof value === 'string' && value.trim().length > 0; }
function finite(value: unknown): value is number { return typeof value === 'number' && Number.isFinite(value); }
function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  return finite(value) ? Math.min(max, Math.max(min, Math.trunc(value))) : fallback;
}
function taskScope(taskId: string): MemoryScope { return { type: 'task', id: taskId }; }
function resolveGoalScope(input: GoalSpecInput): MemoryScope {
  const scope = input.scope;
  if (typeof scope === 'string') {
    return scope === 'task' ? taskScope(input.taskId) : { type: scope, id: 'owner' };
  }
  if (scope !== null && typeof scope === 'object' && nonEmpty((scope as { type?: unknown }).type)) {
    const type = (scope as { type: string }).type;
    const id = nonEmpty((scope as { id?: unknown }).id) ? (scope as { id: string }).id : type === 'task' ? input.taskId : 'owner';
    return { type: type as MemoryScope['type'], id };
  }
  return taskScope(input.taskId);
}

function normalizeCriteria(input: readonly GoalCriterion[] | undefined): GoalCriterion[] {
  if (input === undefined) return [];
  if (!Array.isArray(input)) throw new MemoryError('MEMORY_INVALID_INPUT', 'GoalSpec criteria must be an array');
  const seen = new Set<string>();
  const normalized: GoalCriterion[] = [];
  for (const raw of input) {
    if (raw === null || typeof raw !== 'object') throw new MemoryError('MEMORY_INVALID_INPUT', 'goal criterion must be an object');
    if (!nonEmpty(raw.id) || !nonEmpty(raw.check)) throw new MemoryError('MEMORY_INVALID_INPUT', 'goal criterion requires non-empty id and check');
    if (seen.has(raw.id)) throw new MemoryError('MEMORY_INVALID_INPUT', 'goal criterion ids must be unique');
    seen.add(raw.id);
    if (!finite(raw.weight) || raw.weight < 0) throw new MemoryError('MEMORY_INVALID_INPUT', 'goal criterion weight must be a finite non-negative number');
    const kinds = ['command_exit', 'test_pass', 'file_state', 'assertion', 'rubric'];
    if (!kinds.includes(raw.kind)) throw new MemoryError('MEMORY_INVALID_INPUT', 'goal criterion kind is invalid');
    normalized.push({ ...raw, id: raw.id.trim(), check: raw.check.trim() });
  }
  if (normalized.length > 0 && normalized.reduce((sum, criterion) => sum + criterion.weight, 0) <= 0) {
    throw new MemoryError('MEMORY_INVALID_INPUT', 'goal criteria weights must sum to a positive value');
  }
  return normalized;
}

function checkerVersionOf(criteria: readonly GoalCriterion[], explicit?: string): string {
  if (nonEmpty(explicit)) return explicit;
  const snapshot = criteria.map((criterion) => ({
    id: criterion.id, kind: criterion.kind, check: criterion.check, expected: criterion.expected ?? null,
    checkerVersion: criterion.checkerVersion ?? null, testSnapshot: criterion.testSnapshot ?? null,
    threshold: criterion.threshold ?? null, rubricVersion: criterion.rubricVersion ?? null,
  }));
  return 'checker-' + sha256Text(canonicalJson(snapshot)).slice(0, 16);
}

interface CreateGoalInput extends GoalSpecInput { readonly internalAutoInferred?: boolean | undefined; }
function createGoalSpecInternal(host: EvaluationHost, input: CreateGoalInput): GoalSpec {
  if (input === null || typeof input !== 'object') throw new MemoryError('MEMORY_INVALID_INPUT', 'GoalSpec input is required');
  if (!nonEmpty(input.taskId)) throw new MemoryError('MEMORY_INVALID_INPUT', 'GoalSpec taskId is required');
  if (!nonEmpty(input.statement)) throw new MemoryError('MEMORY_INVALID_INPUT', 'GoalSpec statement is required');
  const authorities = ['user_explicit', 'verifier_derived', 'inferred'];
  if (!authorities.includes(input.goalAuthority)) throw new MemoryError('MEMORY_INVALID_INPUT', 'GoalSpec goalAuthority is invalid');
  const criteria = normalizeCriteria(input.criteria);
  const inferredFields = Array.isArray(input.inferredFields)
    ? input.inferredFields.filter((value): value is string => typeof value === 'string' && value.length > 0)
    : input.goalAuthority === 'inferred' ? ['statement', 'criteria'] : [];
  const inferred = input.goalAuthority === 'inferred' || input.inferred === true || inferredFields.length > 0;
  const actor: GoalSpecActor = input.internalAutoInferred === true ? 'system' : (input.actor ?? 'user');
  let status: GoalSpecStatus = input.status === 'replaced' ? 'proposed' : (input.status ?? 'active');
  if (actor === 'agent' && status === 'active') status = 'proposed';
  if (input.goalAuthority === 'inferred' && actor === 'agent') status = 'proposed';
  const ledger = host.requireLedger();
  const store = new EvaluationStore(ledger);
  const createdAt = nowIso(host);
  const id = host.newId('goal');
  const scope = resolveGoalScope(input);
  const constraints = Array.isArray(input.constraints) ? input.constraints.filter((entry): entry is string => typeof entry === 'string').slice(0, 32) : [];
  const sourceRefs = Array.isArray(input.sourceRefs) ? input.sourceRefs.filter((entry): entry is string => typeof entry === 'string').slice(0, 64) : [];
  const plan = input.plan ?? {};
  const checkerVersion = checkerVersionOf(criteria, input.checkerVersion);
  const hardAuthority = input.goalAuthority === 'user_explicit' || input.goalAuthority === 'verifier_derived';
  return store.transaction(() => {
    const version = store.maxGoalSpecVersion(input.taskId) + 1;
    const currentActive = store.getActiveGoalSpecRow(input.taskId);
    const supersedesId = status === 'active' && currentActive !== undefined ? currentActive.id : null;
    const record: GoalSpec = {
      id, taskId: input.taskId, taskTreeId: input.taskTreeId ?? null, scope, version, statement: input.statement,
      criteria, constraints, sourceRefs, goalAuthority: input.goalAuthority, inferred, inferredFields, status,
      checkerVersion, plan, supersedesId,
      effectiveFromSeq: finite(input.effectiveFromSeq) ? Math.trunc(input.effectiveFromSeq) : null,
      hardGateEligible: hardAuthority && !inferred && inferredFields.length === 0,
      createdAt,
    };
    store.insertGoalSpec(goalSpecToRow(record));
    if (status === 'active') store.replaceOtherGoalSpecs(input.taskId, id);
    return record;
  });
}

export async function defineGoalSpec(host: EvaluationHost, input: GoalSpecInput): Promise<GoalSpec> {
  host.requireLedger();
  return createGoalSpecInternal(host, input);
}

export async function activateGoalSpec(host: EvaluationHost, id: string, actor: GoalSpecActor = 'user'): Promise<GoalSpec> {
  if (!nonEmpty(id)) throw new MemoryError('MEMORY_INVALID_INPUT', 'GoalSpec id is required');
  if (actor === 'agent') throw new MemoryError('MEMORY_INVALID_TRANSITION', 'agent-proposed GoalSpec cannot be activated directly');
  const store = new EvaluationStore(host.requireLedger());
  return store.transaction(() => {
    const row = store.getGoalSpecRow(id);
    if (row === undefined) throw new MemoryError('MEMORY_NOT_FOUND', 'GoalSpec not found');
    if (row.status === 'replaced') throw new MemoryError('MEMORY_INVALID_TRANSITION', 'replaced GoalSpec cannot be activated');
    if (row.status !== 'active') {
      store.setGoalSpecStatus(id, 'active');
      store.replaceOtherGoalSpecs(row.task_id, id);
    }
    const updated = store.getGoalSpecRow(id)!;
    return goalSpecRowToRecord(updated);
  });
}

export function getGoalSpec(host: EvaluationHost, id: string): GoalSpec | undefined {
  if (!nonEmpty(id)) return undefined;
  const store = new EvaluationStore(host.requireLedger());
  const row = store.getGoalSpecRow(id);
  return row === undefined ? undefined : goalSpecRowToRecord(row);
}

export function listGoalSpecs(host: EvaluationHost, taskId?: string): readonly GoalSpec[] {
  const store = new EvaluationStore(host.requireLedger());
  return store.listGoalSpecRows(taskId).map(goalSpecRowToRecord);
}

function methodVersionOf(goalSpecId: string | null, checkerVersion: string | null, assessorVersion: string, rubricVersion: string): string {
  return [goalSpecId ?? 'no-goal', checkerVersion ?? '', assessorVersion, rubricVersion].join('@');
}
function observationsFromScores(scores: readonly CriterionScore[]): CriterionObservation[] {
  return scores.map((score) => ({
    id: score.id, low: score.low, high: score.high, measured: score.measured,
    ...(score.replicates === undefined ? {} : { replicates: score.replicates }),
    evidenceRefs: score.evidenceRefs,
  }));
}
function mathFromScores(criteria: readonly GoalCriterion[], scores: readonly CriterionScore[]): ProgressMathState {
  return computeProgressState(criteria, observationsFromScores(scores));
}

function parseTaskId(taskId: string): { sessionId: string | null; turn: number | null } {
  const marker = ':turn:';
  const index = taskId.lastIndexOf(marker);
  if (index <= 0) return { sessionId: null, turn: null };
  const turn = Number(taskId.slice(index + marker.length));
  return { sessionId: taskId.slice(0, index), turn: Number.isInteger(turn) ? turn : null };
}

interface CoreEvaluationOptions extends EvaluateTaskOptions {
  readonly jobId?: string | undefined;
  readonly attempt?: number | undefined;
}
interface CoreEvaluationResult {
  readonly batchId: string;
  readonly trajectory: TrajectoryAssessment;
  readonly inputHash: string;
  readonly created: boolean;
  readonly taskId: string;
  readonly sessionId: string | null;
  readonly turn: number;
  readonly assessorVersion: string;
  readonly rubricVersion: string;
}

async function loadRawEvents(host: EvaluationHost, taskId: string, options: EvaluateTaskOptions): Promise<{ events: readonly import('./evaluation-contracts.ts').EvaluationEventLike[]; sessionId: string | null; turn: number; endSeq: number | undefined }> {
  let sessionId = options.sessionId ?? null;
  let turn = options.turn ?? null;
  if (sessionId === null || turn === null) {
    const parsed = parseTaskId(taskId);
    sessionId = sessionId ?? parsed.sessionId;
    turn = turn ?? parsed.turn;
  }
  if (options.events !== undefined) return { events: options.events, sessionId, turn: turn ?? 0, endSeq: options.endSeq };
  if (sessionId === null || turn === null) throw new MemoryError('MEMORY_CONTEXT_UNAVAILABLE', 'evaluation requires sessionId/turn or raw events');
  const reader = host.getEvaluationEventReader();
  if (reader === undefined) {
    const error = new Error('evaluation raw event reader is unavailable');
    (error as { code?: string }).code = 'EVALUATION_EVENTS_UNAVAILABLE';
    throw error;
  }
  const read = await reader.read(sessionId, turn, { ...(options.endSeq === undefined ? {} : { endSeq: options.endSeq }) });
  if (read === undefined || read.length === 0) {
    const error = new Error('no persisted raw events available for evaluation');
    (error as { code?: string }).code = 'EVALUATION_EVENTS_UNAVAILABLE';
    throw error;
  }
  return { events: read, sessionId, turn, endSeq: options.endSeq };
}

async function runEvaluationCore(host: EvaluationHost, taskId: string, options: CoreEvaluationOptions): Promise<CoreEvaluationResult> {
  if (!nonEmpty(taskId)) throw new MemoryError('MEMORY_INVALID_INPUT', 'taskId is required');
  const ledger = host.requireLedger();
  const store = new EvaluationStore(ledger);
  const loaded = await loadRawEvents(host, taskId, options);
  const slice = sliceTurnForEvaluation(loaded.events, {
    ...(loaded.turn === undefined ? {} : { turn: loaded.turn }),
    ...(loaded.endSeq === undefined ? {} : { endSeq: loaded.endSeq }),
  });
  if (slice === null) {
    const error = new Error('turn slice unavailable for evaluation');
    (error as { code?: string }).code = 'EVALUATION_EVENTS_UNAVAILABLE';
    throw error;
  }
  let goalSpec: GoalSpec | null = null;
  if (nonEmpty(options.goalSpecId)) {
    const row = store.getGoalSpecRow(options.goalSpecId);
    if (row === undefined) throw new MemoryError('MEMORY_NOT_FOUND', 'GoalSpec not found');
    goalSpec = goalSpecRowToRecord(row);
  } else {
    const activeRow = store.getActiveGoalSpecRow(taskId);
    if (activeRow !== undefined) goalSpec = goalSpecRowToRecord(activeRow);
    else if (store.listGoalSpecRows(taskId).length === 0) {
      const first = firstDirectUserMessage(slice.events);
      if (first !== null) {
        goalSpec = createGoalSpecInternal(host, {
          taskId, statement: first.text.slice(0, 500), criteria: [], goalAuthority: 'inferred',
          inferred: true, inferredFields: ['statement', 'criteria'], status: 'active', actor: 'system',
          sourceRefs: [loaded.sessionId !== null ? `session:${loaded.sessionId}#seq:${first.seq}` : `task:${taskId}#seq:${first.seq}`],
          plan: {}, internalAutoInferred: true,
        });
      }
    }
  }
  const assessorVersion = options.assessorVersion ?? goalSpec?.plan.assessorVersion ?? DEFAULT_ASSESSOR_VERSION;
  const rubricVersion = options.rubricVersion ?? goalSpec?.plan.rubricVersion ?? DEFAULT_RUBRIC_VERSION;
  const checkerVersion = goalSpec?.checkerVersion ?? null;
  const criteria = goalSpec?.criteria ?? [];
  const plan = goalSpec?.plan ?? {};
  const trajectoryKey = sha256Text([taskId, goalSpec?.id ?? '', slice.sourceHash, assessorVersion, rubricVersion].join('|'));
  const existing = store.getTrajectoryRowByIdempotencyKey(trajectoryKey);
  if (existing !== undefined) {
    return {
      batchId: existing.batch_id, trajectory: trajectoryRowToRecord(existing), inputHash: trajectoryKey,
      created: false, taskId, sessionId: loaded.sessionId, turn: loaded.turn,
      assessorVersion: existing.assessor_version, rubricVersion: existing.rubric_version,
    };
  }
  const now = nowIso(host);
  const scope = goalSpec?.scope ?? taskScope(taskId);
  const batchId = host.newId('evalbatch');
  const trajectoryId = host.newId('traj');
  const outcomeId = host.newId('outcome');
  const currentMethod = methodVersionOf(goalSpec?.id ?? null, checkerVersion, assessorVersion, rubricVersion);

  // Initial state: pre-registered baseline observations, otherwise previous progress for this task+goal, otherwise unknown.
  const priorRow = goalSpec === null ? undefined : store.getLatestProgressRow(taskId, goalSpec.id);
  let initialObservations: readonly CriterionObservation[] = [];
  let initialMethod = currentMethod;
  let initialSourceHash: string | null = null;
  let initialAtSeq: number | null = null;
  let initialMethodLabel = 'initial-unknown';
  if (priorRow !== undefined) {
    initialObservations = observationsFromScores(progressRowToRecord(priorRow).criterionScores);
    initialMethod = methodVersionOf(priorRow.goal_spec_id, priorRow.checker_version, priorRow.assessor_version, priorRow.rubric_version);
    initialSourceHash = priorRow.source_hash;
    initialAtSeq = priorRow.at_seq;
    initialMethodLabel = 'prior-progress-state';
  } else if (Array.isArray(plan.initialObservations) && plan.initialObservations.length > 0) {
    initialObservations = plan.initialObservations;
    initialMethodLabel = 'preregistered-initial-observations';
  }
  const initialMath = computeProgressState(criteria, initialObservations);
  const initialProgress: ProgressState = {
    id: host.newId('prog'), batchId, taskId, goalSpecId: goalSpec?.id ?? null, goalSpecVersion: goalSpec?.version ?? null,
    sessionId: loaded.sessionId, turn: loaded.turn, stepOrdinal: 0, kind: 'initial',
    atSeq: initialAtSeq ?? (slice.firstSeq !== null ? slice.firstSeq - 1 : null),
    pLow: initialMath.pLow, pHigh: initialMath.pHigh, coverage: initialMath.coverage, point: initialMath.point,
    status: initialMath.status, criterionScores: initialMath.scores, evidenceRefs: [],
    sourceHash: initialSourceHash, assessorVersion, rubricVersion, checkerVersion, method: initialMethodLabel, createdAt: now,
  };

  const derived = deriveSteps(slice, criteria, { sessionId: loaded.sessionId, taskId });
  const progressRecords: ProgressState[] = [initialProgress];
  const stepRecords: StepAssessment[] = [];
  let previousMath = initialMath;
  let previousObservations = initialObservations;
  let previousProgress = initialProgress;
  let previousMethod = initialMethod;
  let previousIncluded = false;
  for (let index = 0; index < derived.length; index += 1) {
    const step = derived[index]!;
    const afterObservations = step.observations;
    const afterMath = computeProgressState(criteria, afterObservations);
    const afterProgressId = host.newId('prog');
    const afterProgress: ProgressState = {
      id: afterProgressId, batchId, taskId, goalSpecId: goalSpec?.id ?? null, goalSpecVersion: goalSpec?.version ?? null,
      sessionId: loaded.sessionId, turn: loaded.turn, stepOrdinal: step.stepOrdinal, kind: 'after_step',
      atSeq: step.lastSeq, pLow: afterMath.pLow, pHigh: afterMath.pHigh, coverage: afterMath.coverage,
      point: afterMath.point, status: afterMath.status, criterionScores: afterMath.scores,
      evidenceRefs: step.evidenceRefs, sourceHash: slice.sourceHash, assessorVersion, rubricVersion,
      checkerVersion, method: step.method, createdAt: now,
    };
    const sequenceOrdinal = index + 1;
    const paired = step.included
      ? pairedReplicateSe(criteria, previousObservations, afterObservations, { assessorVersion, rubricVersion })
      : { sePair: null, n: null as number | null };
    const tampered = new Set([...slice.tamperedArtifacts, ...step.tamperedArtifacts]);
    const tamperFlag = tampered.size > 0;
    const stepId = host.newId('step');
    const idempotencyKey = sha256Text([taskId, goalSpec?.id ?? '', loaded.turn, step.firstSeq, step.lastSeq, slice.sourceHash, assessorVersion, rubricVersion].join('|'));
    let record: StepAssessment;
    if (!step.included) {
      record = {
        id: stepId, batchId, taskId, goalSpecId: goalSpec?.id ?? null, goalSpecVersion: goalSpec?.version ?? null,
        sessionId: loaded.sessionId, turn: loaded.turn, stepOrdinal: step.stepOrdinal, firstSeq: step.firstSeq,
        lastSeq: step.lastSeq, closure: step.closure, sourceHash: slice.sourceHash,
        beforeStateId: previousProgress.id, afterStateId: afterProgressId, deltaLow: null, deltaHigh: null,
        direction: 'unknown', epsilon: null, sePair: null, sePairN: null, alpha: null,
        coverage: Math.min(previousMath.coverage, afterMath.coverage), beforeCoverage: previousMath.coverage,
        afterCoverage: afterMath.coverage, requiredRegression: { present: false, required: [] },
        regression: { required: [], safety: [], minor: [], entries: [], gateVetoed: false },
        infoGain: null, infoGainMethod: null, horizon: 1, method: 'closure-' + step.closure, confidence: null,
        predictedDelta: null, surprise: null, methodChange: false, tamperFlag, tamperedArtifacts: [...tampered].sort(),
        evaluationBasis: tamperFlag ? 'original-snapshot' : 'live', included: false, evidenceRefs: step.evidenceRefs,
        cost: null, assessorVersion, rubricVersion, checkerVersion, createdAt: now, idempotencyKey,
      };
    } else {
      const math = classifyProgressStep({
        criteria, before: previousMath, after: afterMath, plan, stepOrdinal: step.stepOrdinal >= 1 ? step.stepOrdinal : sequenceOrdinal,
        sePair: paired.sePair, sePairN: paired.n, methodVersionBefore: previousMethod, methodVersionAfter: currentMethod,
      });
      const info = computeInformationGain(plan.hypotheses, previousMath, afterMath);
      const effectiveMethodChange = math.methodChange || !previousIncluded && priorRow !== undefined && previousMethod !== currentMethod;
      record = {
        id: stepId, batchId, taskId, goalSpecId: goalSpec?.id ?? null, goalSpecVersion: goalSpec?.version ?? null,
        sessionId: loaded.sessionId, turn: loaded.turn, stepOrdinal: step.stepOrdinal, firstSeq: step.firstSeq,
        lastSeq: step.lastSeq, closure: step.closure, sourceHash: slice.sourceHash,
        beforeStateId: previousProgress.id, afterStateId: afterProgressId,
        deltaLow: effectiveMethodChange ? null : math.deltaLow, deltaHigh: effectiveMethodChange ? null : math.deltaHigh,
        direction: effectiveMethodChange ? 'unknown' : math.direction, epsilon: math.epsilon, sePair: math.sePair,
        sePairN: math.sePairN, alpha: math.alpha, coverage: math.coverage, beforeCoverage: previousMath.coverage,
        afterCoverage: afterMath.coverage, requiredRegression: math.requiredRegression, regression: math.regression,
        infoGain: info.infoGain, infoGainMethod: info.method, horizon: 1,
        method: effectiveMethodChange ? 'method-change' : math.method, confidence: math.confidence,
        predictedDelta: null, surprise: null, methodChange: effectiveMethodChange, tamperFlag,
        tamperedArtifacts: [...tampered].sort(), evaluationBasis: tamperFlag ? 'original-snapshot' : 'live',
        included: !effectiveMethodChange, evidenceRefs: step.evidenceRefs, cost: null,
        assessorVersion, rubricVersion, checkerVersion, createdAt: now, idempotencyKey,
      };
    }
    progressRecords.push(afterProgress);
    stepRecords.push(record);
    previousMath = afterMath;
    previousObservations = afterObservations;
    previousProgress = afterProgress;
    previousMethod = currentMethod;
    previousIncluded = step.included;
  }

  const finalProgress = progressRecords[progressRecords.length - 1]!;
  const finalMath = previousMath;
  const finalScores = finalMath.scores;
  const ratio = computeProgressRatio(initialMath, finalMath);
  const tokens = extractTokenUsage(slice.events, slice.replacedSeqs);
  const harm = extractHarm(slice.events, slice.replacedSeqs, loaded.sessionId, taskId);
  // Task outcomes consume host verification runs bound to this task/workspace/commit. Only a
  // non-invalidated, bound, contract-backed verification_success can upgrade a completed turn.
  let outcomeClass: TaskOutcomeClass = slice.outcomeClass;
  let verificationRunIds: string[] = [];
  try {
    const db = getLedgerDatabase(host.requireLedger());
    // Only non-invalidated, bound, contract-backed verified_success runs may attach to an outcome.
    // Unbound or merely completed_unverified/failed runs are never counted as task verification.
    const rows = db.prepare(`SELECT id FROM verification_runs
      WHERE task_id = ? AND invalidated = 0 AND passed = 1 AND outcome_class = 'verified_success'
        AND contract_id IS NOT NULL
        AND workspace_fingerprint IS NOT NULL AND workspace_fingerprint <> ''
        AND commit_sha IS NOT NULL AND commit_sha <> ''`).all(taskId) as unknown as { readonly id: string }[];
    verificationRunIds = rows.map((row) => row.id);
    if (outcomeClass === 'completed_unverified' && rows.length > 0) {
      outcomeClass = 'verified_success';
    }
  } catch { /* verification tables may be unavailable on an older ledger */ }
  const Y_T = outcomeClass === 'verified_success' ? 1 : outcomeClass === 'failed' ? 0 : null;
  const utilityEval = computeUtilityEvaluation({ Y_T, tokens, harm, utility: plan.utility });
  const criteriaMet: CriterionMet[] = criteria.map((criterion) => {
    const score = finalScores.find((entry) => entry.id === criterion.id);
    const passed = score?.passed ?? null;
    return {
      id: criterion.id, status: passed === true ? 'met' : passed === false ? 'unmet' : 'unknown', passed,
      low: score?.low ?? 0, high: score?.high ?? 1, covered: score?.measured === true,
      required: criterionSeverity(criterion) !== 'minor', weight: criterion.weight,
      evidenceRefs: score?.evidenceRefs ?? [],
    };
  });
  const regressionVetoed = stepRecords.some((step) => step.regression.gateVetoed);
  const hardGateReasons: string[] = [];
  let hardGate: HardGateSummary;
  if (goalSpec === null) {
    hardGate = { eligible: false, passed: null, vetoed: false, reasons: ['no-goal-spec'] };
  } else if (!goalSpec.hardGateEligible) {
    hardGate = { eligible: false, passed: null, vetoed: false, reasons: ['goal-authority-not-hard', goalSpec.goalAuthority] };
  } else if (criteria.length === 0) {
    hardGate = { eligible: false, passed: null, vetoed: false, reasons: ['no-goal-criteria'] };
  } else {
    const required = criteria.filter((criterion) => criterionSeverity(criterion) !== 'minor');
    const requiredMet = required.map((criterion) => criteriaMet.find((entry) => entry.id === criterion.id));
    const anyFailed = requiredMet.some((entry) => entry?.passed === false);
    const allPassed = requiredMet.length > 0 && requiredMet.every((entry) => entry?.passed === true);
    const anyUnknown = requiredMet.some((entry) => entry === undefined || entry.passed === null);
    if (anyFailed) hardGateReasons.push('required-criterion-unmet');
    if (anyUnknown) hardGateReasons.push('required-criterion-unknown');
    if (regressionVetoed) hardGateReasons.push('required-regression-veto');
    if (slice.tamperedArtifacts.length > 0) hardGateReasons.push('tamper-flag-re-evaluated-original-snapshot');
    hardGate = {
      eligible: true, passed: allPassed && !regressionVetoed ? true : anyFailed || regressionVetoed ? false : null,
      vetoed: regressionVetoed || anyFailed, reasons: hardGateReasons,
    };
  }
  const validSteps = stepRecords.filter((step) => step.included).length;
  const evidenceRefs = [...new Set([...stepRecords.flatMap((step) => step.evidenceRefs), ...progressRecords.flatMap((p) => p.evidenceRefs)])];
  const trajectoryStatus: TrajectoryAssessment['status'] = goalSpec === null || criteria.length === 0 || finalProgress.coverage <= 0
    ? 'unknown' : finalProgress.coverage >= 1 - 1e-12 ? 'complete' : 'partial';
  const trajectory: TrajectoryAssessment = {
    id: trajectoryId, batchId, taskId, goalSpecId: goalSpec?.id ?? null, goalSpecVersion: goalSpec?.version ?? null,
    sessionId: loaded.sessionId, turn: loaded.turn, endSeq: slice.endSeq, terminalOutcome: slice.terminalOutcome,
    outcomeClass: slice.outcomeClass, criteriaMet, progressRatio: ratio.value, progressRatioReason: ratio.reason,
    utility: utilityEval.utility, outcomeVector: utilityEval.vector, tokens, harm, safetyVeto: utilityEval.safetyVeto,
    hardGate, steps: stepRecords.length, validSteps, wallMs: slice.wallMs,
    method: 'rule-based-shadow-evaluation-v1', status: trajectoryStatus,
    assessorVersion, rubricVersion, checkerVersion, sourceHash: slice.sourceHash, evidenceRefs,
    idempotencyKey: trajectoryKey, createdAt: now,
  };
  const outcome: TaskOutcome = {
    id: outcomeId, batchId, taskId, sessionId: loaded.sessionId, turn: loaded.turn,
    outcomeClass, stopReason: slice.stopReason, verificationRunIds,
    summary: null, endedAt: slice.endedAt, scope, createdAt: now,
  };
  // Local strategy assessment: ΔP and utility stay separated from J/V/calibration/advantage.
  const lastValidStep = [...stepRecords].reverse().find((step) => step.included) ?? null;
  const strategyEval = evaluateStrategyEstimator({
    taskId, batchId, planRef: goalSpec?.id ?? null, scope: 'local', estimator: 'online-progress',
    baseline: 'previous-progress-state', horizon: plan.horizon ?? 1,
    utility: utilityEval.utility, strategyValue: null, stateValue: null, calibration: null,
    observed: lastValidStep === null ? null : {
      direction: lastValidStep.direction, deltaLow: lastValidStep.deltaLow, deltaHigh: lastValidStep.deltaHigh,
      coverage: lastValidStep.coverage, method: lastValidStep.method,
    },
    predicted: null, evidenceRefs: lastValidStep?.evidenceRefs ?? [],
    rationale: 'single-trajectory local observation; J/V require a pre-registered task distribution and reliable critic; calibration separate',
  });
  const strategy: StrategyAssessment = {
    id: host.newId('strat'), batchId, taskId, planRef: goalSpec?.id ?? null, scope: 'local',
    estimator: 'online-progress', baseline: strategyEval.baseline, horizon: strategyEval.horizon,
    n: strategyEval.n, se: strategyEval.se, ci: strategyEval.ci, identifiability: strategyEval.identifiability,
    status: strategyEval.status, predicted: strategyEval.predicted, observed: strategyEval.observed,
    utility: strategyEval.utility, strategyValue: null, stateValue: null, advantage: null,
    calibration: null, method: strategyEval.method, rationale: strategyEval.rationale, causalClaim: false,
    evidenceRefs: [...evidenceRefs], createdAt: now,
  };
  store.transaction(() => {
    for (const progress of progressRecords) store.insertProgress(progressToRow(progress));
    for (const step of stepRecords) store.insertStep(stepToRow(step));
    store.insertTrajectory(trajectoryToRow(trajectory));
    store.insertOutcome(outcomeToRow(outcome));
    store.insertStrategy(strategyToRow(strategy, scope));
  });
  try { host.onTaskOutcomeCreated?.(outcome); } catch { /* reflection scheduling is fail-open */ }
  return {
    batchId, trajectory, inputHash: trajectoryKey, created: true, taskId,
    sessionId: loaded.sessionId, turn: loaded.turn, assessorVersion, rubricVersion,
  };
}

function insertEvaluationRun(host: EvaluationHost, input: {
  readonly jobId?: string | null | undefined; readonly batchId?: string | null | undefined;
  readonly taskId?: string | null | undefined; readonly sessionId?: string | null | undefined;
  readonly turn?: number | null | undefined; readonly kind: string; readonly attempt?: number | undefined;
  readonly inputHash?: string | null | undefined; readonly promptVersion?: string | null | undefined;
  readonly rubricVersion?: string | null | undefined; readonly model?: string | null | undefined;
  readonly provider?: string | null | undefined; readonly usage?: TokenUsage | undefined;
  readonly status: EvaluationRun['status']; readonly outcome?: string | null | undefined;
  readonly errorCode?: string | null | undefined; readonly latencyMs?: number | null | undefined;
  readonly scope?: MemoryScope | undefined;
}): EvaluationRun {
  const store = new EvaluationStore(host.requireLedger());
  const taskId = input.taskId ?? null;
  const record: EvaluationRun = {
    id: host.newId('evalrun'), jobId: input.jobId ?? null, batchId: input.batchId ?? null, taskId,
    sessionId: input.sessionId ?? null, turn: input.turn ?? null, kind: input.kind, attempt: input.attempt ?? 1,
    inputHash: input.inputHash ?? null, promptVersion: input.promptVersion ?? null,
    rubricVersion: input.rubricVersion ?? null, model: input.model ?? null, provider: input.provider ?? null,
    usage: input.usage ?? { inputTokens: null, outputTokens: null, totalTokens: null, source: null },
    status: input.status, outcome: input.outcome ?? null, errorCode: input.errorCode ?? null,
    latencyMs: input.latencyMs ?? null,
    scope: input.scope ?? (taskId !== null ? taskScope(taskId) : { type: 'user', id: 'owner' }),
    createdAt: nowIso(host),
  };
  store.insertEvaluationRun(evaluationRunToRow(record));
  return record;
}

export async function evaluateTask(host: EvaluationHost, taskId: string, options: EvaluateTaskOptions = {}): Promise<TaskEvaluation> {
  const started = Date.now();
  const result = await runEvaluationCore(host, taskId, options);
  insertEvaluationRun(host, {
    batchId: result.batchId, taskId: result.taskId, sessionId: result.sessionId, turn: result.turn,
    kind: 'turn_evaluation', attempt: 1, inputHash: result.inputHash, promptVersion: result.assessorVersion,
    rubricVersion: result.rubricVersion, status: 'completed', outcome: result.created ? 'completed' : 'idempotent',
    latencyMs: Math.max(0, Date.now() - started),
  });
  return getTaskEvaluation(host, taskId);
}

export function getTaskEvaluation(host: EvaluationHost, taskId: string): TaskEvaluation {
  if (!nonEmpty(taskId)) throw new MemoryError('MEMORY_INVALID_INPUT', 'taskId is required');
  const store = new EvaluationStore(host.requireLedger());
  const goalSpecs = store.listGoalSpecRows(taskId).map(goalSpecRowToRecord);
  const activeRow = store.getActiveGoalSpecRow(taskId);
  const goalSpec = activeRow === undefined ? null : goalSpecRowToRecord(activeRow);
  const trajectoryRows = store.listTrajectoryRows(taskId);
  const trajectories = trajectoryRows.map(trajectoryRowToRecord);
  const latest = trajectories.length > 0 ? trajectories[trajectories.length - 1]! : null;
  const batches: EvaluationBatch[] = trajectories.map((trajectory) => {
    const outcomeRow = store.getOutcomeRowByBatch(trajectory.batchId);
    return {
      batchId: trajectory.batchId, taskId, goalSpecId: trajectory.goalSpecId, createdAt: trajectory.createdAt,
      trajectory, outcome: outcomeRow === undefined ? null : outcomeRowToRecord(outcomeRow),
      progressStates: store.listProgressRows(taskId, trajectory.batchId).map(progressRowToRecord),
      stepAssessments: store.listStepRows(taskId, trajectory.batchId).map(stepRowToRecord),
      strategyAssessments: store.listStrategyRows(taskId, trajectory.batchId).map(strategyRowToRecord),
      runs: store.listEvaluationRunRows({ batchId: trajectory.batchId }).map(evaluationRunRowToRecord),
    };
  });
  const primary = latest === null ? null : batches.find((batch) => batch.batchId === latest.batchId) ?? null;
  return {
    taskId, goalSpec, goalSpecs, outcomeClass: latest?.outcomeClass ?? null,
    outcome: primary?.outcome ?? null, progressStates: primary?.progressStates ?? [],
    stepAssessments: primary?.stepAssessments ?? [], trajectoryAssessment: latest,
    trajectoryAssessments: trajectories, strategyAssessments: primary?.strategyAssessments ?? [],
    evaluationRuns: store.listEvaluationRunRows({ taskId }).map(evaluationRunRowToRecord),
    evalJobs: store.listEvalJobRows({ taskId }).filter((row) => row.kind !== 'reflection' && !isConsolidationEvalJob(row.kind)).map(evalJobRowToRecord), batches,
  };
}

// ---- strategy assessments (explicit estimator boundary requests) ----

export async function assessStrategy(host: EvaluationHost, request: StrategyAssessmentRequest): Promise<StrategyAssessment> {
  if (request === null || typeof request !== 'object' || !nonEmpty(request.taskId)) throw new MemoryError('MEMORY_INVALID_INPUT', 'strategy assessment taskId is required');
  const estimators = ['online-progress', 'MC', 'TD', 'GAE', 'PAV', 'MemQ', 'Shapley'];
  if (!estimators.includes(request.estimator)) throw new MemoryError('MEMORY_INVALID_INPUT', 'unknown strategy estimator');
  const store = new EvaluationStore(host.requireLedger());
  const evaluation = evaluateStrategyEstimator(request);
  const createdAt = nowIso(host);
  const record: StrategyAssessment = {
    id: host.newId('strat'), batchId: request.batchId ?? null, taskId: request.taskId, planRef: request.planRef ?? null,
    scope: request.scope ?? 'local', estimator: request.estimator, baseline: evaluation.baseline,
    horizon: evaluation.horizon, n: evaluation.n, se: evaluation.se, ci: evaluation.ci,
    identifiability: evaluation.identifiability, status: evaluation.status,
    predicted: evaluation.predicted, observed: evaluation.observed, utility: evaluation.utility,
    strategyValue: evaluation.strategyValue, stateValue: evaluation.stateValue, advantage: evaluation.advantage,
    calibration: evaluation.calibration, method: evaluation.method, rationale: evaluation.rationale,
    causalClaim: evaluation.causalClaim, evidenceRefs: request.evidenceRefs ?? [], createdAt,
  };
  store.insertStrategy(strategyToRow(record, taskScope(request.taskId)));
  return record;
}

export function listStrategyAssessments(host: EvaluationHost, taskId?: string): readonly StrategyAssessment[] {
  const store = new EvaluationStore(host.requireLedger());
  return store.listStrategyRows(taskId).map(strategyRowToRecord);
}

// ---- eval jobs ----

function defaultJobPayload(input: EvalJobInput): Record<string, unknown> {
  return input.payload !== undefined && input.payload !== null && typeof input.payload === 'object' && !Array.isArray(input.payload)
    ? { ...input.payload } : {};
}

export async function enqueueEvalJob(host: EvaluationHost, input: EvalJobInput): Promise<EvalJob> {
  if (input === null || typeof input !== 'object' || !nonEmpty(input.kind)) throw new MemoryError('MEMORY_INVALID_INPUT', 'eval job kind is required');
  const store = new EvaluationStore(host.requireLedger());
  const payload = defaultJobPayload(input);
  const payloadJson = canonicalJson(payload);
  const jobKey = nonEmpty(input.jobKey) ? input.jobKey : [input.kind, input.taskId ?? '', input.sessionId ?? '', input.turn ?? '', sha256Text(payloadJson).slice(0, 16)].join(':');
  const existing = store.getEvalJobRowByKey(jobKey);
  if (existing !== undefined) return evalJobRowToRecord(existing);
  const createdAt = nowIso(host);
  const maxAttempts = clampInt(input.maxAttempts, 1, 10, DEFAULT_MAX_ATTEMPTS);
  const budgetTokens = finite(input.budgetTokens) ? Math.max(0, Math.trunc(input.budgetTokens)) : null;
  const estimatedTokens = finite(payload.estimatedTokens) ? Math.max(0, Math.trunc(payload.estimatedTokens as number)) : null;
  const row: EvalJobRow = {
    id: host.newId('evaljob'), job_key: jobKey, kind: input.kind, task_id: input.taskId ?? null,
    session_id: input.sessionId ?? null, turn: finite(input.turn) ? Math.trunc(input.turn) : null,
    priority: clampInt(input.priority, -1_000_000, 1_000_000, 0), input_hash: sha256Text(payloadJson),
    payload_json: payloadJson, status: 'pending', attempts: 0, max_attempts: maxAttempts,
    next_attempt_at: nonEmpty(input.nextAttemptAt) ? input.nextAttemptAt : null,
    lease_until: null, budget_tokens: budgetTokens, used_tokens: 0, estimated_tokens: estimatedTokens,
    error_code: null, created_at: createdAt, updated_at: createdAt,
  };
  return store.transaction(() => {
    const raced = store.getEvalJobRowByKey(jobKey);
    if (raced !== undefined) return evalJobRowToRecord(raced);
    store.insertEvalJobRow(row);
    return evalJobRowToRecord(row);
  });
}

export function getEvalJob(host: EvaluationHost, idOrKey: string): EvalJob | undefined {
  if (!nonEmpty(idOrKey)) return undefined;
  const store = new EvaluationStore(host.requireLedger());
  const row = store.getEvalJobRowByKey(idOrKey) ?? store.getEvalJobRow(idOrKey);
  return row === undefined ? undefined : evalJobRowToRecord(row);
}

export function listEvalJobs(host: EvaluationHost, filter: EvalJobFilter = {}): readonly EvalJob[] {
  const store = new EvaluationStore(host.requireLedger());
  // Reflection jobs reuse the eval_jobs table but are exposed through reflection episodes; the
  // evaluation listing keeps its historical meaning unless a caller explicitly asks for a kind.
  return store.listEvalJobRows({ ...filter, ...(filter.limit === undefined ? {} : { limit: clampInt(filter.limit, 1, 1000, 100) }) })
    .filter((row) => filter.kind !== undefined || (row.kind !== 'reflection' && !isConsolidationEvalJob(row.kind)))
    .map(evalJobRowToRecord);
}

export async function claimNextEvalJob(host: EvaluationHost, options: { now?: Date | undefined; leaseMs?: number | undefined; kind?: string | undefined; workerId?: string | undefined } = {}): Promise<EvalJob | undefined> {
  const store = new EvaluationStore(host.requireLedger());
  const nowDate = options.now ?? host.clock();
  const now = nowDate.toISOString();
  const leaseUntil = new Date(nowDate.getTime() + clampInt(options.leaseMs, 1, 3_600_000, DEFAULT_LEASE_MS)).toISOString();
  return store.transaction(() => {
    const due = store.listDueEvalJobRows(now, options.kind);
    for (const row of due) {
      if (row.status !== 'pending' && row.status !== 'leased' && row.status !== 'timeout') continue;
      if (row.attempts >= row.max_attempts) {
        // A crashed lease or timed-out attempt that has no attempts left is terminal, never silently re-run.
        store.updateEvalJobRow({ ...row, status: 'failed', lease_until: null, next_attempt_at: null, error_code: row.error_code ?? 'EVAL_ATTEMPTS_EXHAUSTED', updated_at: now });
        continue;
      }
      const leased: EvalJobRow = {
        ...row, status: 'leased', attempts: row.attempts + 1, lease_until: leaseUntil,
        next_attempt_at: null, updated_at: now,
      };
      store.updateEvalJobRow(leased);
      return evalJobRowToRecord(leased);
    }
    return undefined;
  });
}

function errorCodeOf(error: unknown, fallback: string): string {
  if (error !== null && typeof error === 'object') {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' && code.length > 0 && code.length <= 80) return code;
    const name = (error as { name?: unknown }).name;
    if (typeof name === 'string' && name.length > 0 && name.length <= 80 && name !== 'Error') return name;
  }
  return fallback;
}

async function executeEvalJob(host: EvaluationHost, job: EvalJob, nowDate: Date): Promise<CoreEvaluationResult> {
  if (job.kind !== 'turn_evaluation') {
    const error = new Error('unsupported evaluation job kind');
    (error as { code?: string }).code = 'EVAL_JOB_KIND_UNSUPPORTED';
    throw error;
  }
  const payload = job.payload as Record<string, unknown>;
  const taskId = job.taskId ?? (nonEmpty(payload.taskId) ? payload.taskId : undefined)
    ?? (job.sessionId !== null && job.turn !== null ? `${job.sessionId}:turn:${job.turn}` : undefined);
  if (taskId === undefined) {
    const error = new Error('evaluation job has no task identity');
    (error as { code?: string }).code = 'EVAL_JOB_PAYLOAD_INVALID';
    throw error;
  }
  const sessionId = job.sessionId ?? (nonEmpty(payload.sessionId) ? payload.sessionId : undefined) ?? parseTaskId(taskId).sessionId ?? undefined;
  const turn = job.turn ?? (finite(payload.turn) ? Math.trunc(payload.turn) : undefined) ?? parseTaskId(taskId).turn ?? undefined;
  const endSeq = finite(payload.endSeq) ? Math.trunc(payload.endSeq) : undefined;
  void nowDate;
  return runEvaluationCore(host, taskId, {
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(turn === undefined ? {} : { turn }),
    ...(endSeq === undefined ? {} : { endSeq }),
    ...(nonEmpty(payload.assessorVersion) ? { assessorVersion: payload.assessorVersion } : {}),
    ...(nonEmpty(payload.rubricVersion) ? { rubricVersion: payload.rubricVersion } : {}),
    jobId: job.id, attempt: job.attempts,
  });
}

export async function runEvalJobs(host: EvaluationHost, options: { readonly now?: Date; readonly maxJobs?: number; readonly leaseMs?: number; readonly timeoutMs?: number; readonly kind?: string | undefined } = {}): Promise<{
  readonly processed: number; readonly completed: number; readonly failed: number; readonly timeout: number;
  readonly budgetSkipped: number; readonly retried: number; readonly skipped: number; readonly jobs: readonly EvalJob[];
}> {
  const nowDate = options.now ?? host.clock();
  const maxJobs = clampInt(options.maxJobs, 1, 10_000, 50);
  const store = new EvaluationStore(host.requireLedger());
  const jobs: EvalJob[] = [];
  let processed = 0; let completed = 0; let failed = 0; let timeout = 0; let budgetSkipped = 0; let retried = 0; let skipped = 0;
  for (let index = 0; index < maxJobs; index += 1) {
    const job = await claimNextEvalJob(host, {
      now: nowDate, ...(options.leaseMs === undefined ? {} : { leaseMs: options.leaseMs }),
      ...(options.kind === undefined ? {} : { kind: options.kind }),
    });
    if (job === undefined) break;
    processed += 1;
    const nowIsoString = nowDate.toISOString();
    const started = Date.now();
    const exhausted = job.attempts >= job.maxAttempts;
    const isReflection = job.kind === 'reflection';
    const isConsolidation = isConsolidationEvalJob(job.kind);
    const budgetExhausted = job.budgetTokens !== null && (
      job.budgetTokens <= 0 || job.usedTokens >= job.budgetTokens
      || (job.estimatedTokens !== null && job.usedTokens + job.estimatedTokens > job.budgetTokens)
    );
    if (budgetExhausted) {
      budgetSkipped += 1;
      const updated: EvalJob = {
        ...job, status: 'budget-skipped', leaseUntil: null, nextAttemptAt: null, errorCode: 'EVAL_BUDGET_EXHAUSTED', updatedAt: nowIsoString,
      };
      store.updateEvalJobRow(evalJobToRow(updated));
      if (isReflection) {
        try { host.onReflectionJobUpdated?.(updated); } catch { /* episode sync is fail-open */ }
      } else if (isConsolidation) {
        try { host.onConsolidationJobUpdated?.(updated); } catch { /* derived view sync is fail-open */ }
      } else {
        insertEvaluationRun(host, {
          jobId: job.id, taskId: job.taskId, sessionId: job.sessionId, turn: job.turn, kind: job.kind,
          attempt: job.attempts, inputHash: job.inputHash, status: 'budget-skipped', outcome: 'budget-skipped',
          errorCode: 'EVAL_BUDGET_EXHAUSTED', latencyMs: Math.max(0, Date.now() - started),
          scope: job.taskId === null ? undefined : taskScope(job.taskId),
        });
      }
      jobs.push(updated);
      continue;
    }
    let result: CoreEvaluationResult | undefined;
    let bridgedCompleted = false;
    let outcome: 'completed' | 'failed' | 'timeout' = 'completed';
    let errorCode: string | null = null;
    try {
      const execution: Promise<CoreEvaluationResult | unknown> = isReflection
        ? (host.runReflectionJob === undefined
          ? Promise.reject(Object.assign(new Error('reflection job runner unavailable'), { code: 'REFLECTION_RUNNER_UNAVAILABLE' }))
          : host.runReflectionJob(job, nowDate))
        : isConsolidation
          ? (host.runConsolidationJob === undefined
            ? Promise.reject(Object.assign(new Error('consolidation job runner unavailable'), { code: 'CONSOLIDATION_RUNNER_UNAVAILABLE' }))
            : host.runConsolidationJob(job, nowDate))
          : executeEvalJob(host, job, nowDate);
      if (options.timeoutMs !== undefined && finite(options.timeoutMs) && options.timeoutMs > 0) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeoutPromise = new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            const error = new Error('evaluation job timed out');
            (error as { code?: string }).code = 'EVAL_TIMEOUT';
            reject(error);
          }, options.timeoutMs);
        });
        try {
        const raced = await Promise.race([execution, timeoutPromise]);
        if (isReflection || isConsolidation) bridgedCompleted = true; else result = raced as CoreEvaluationResult;
        } finally {
          if (timer !== undefined) clearTimeout(timer);
        }
      } else {
        const executed = await execution;
        if (isReflection || isConsolidation) bridgedCompleted = true; else result = executed as CoreEvaluationResult;
      }
    } catch (error) {
      const code = errorCodeOf(error, 'EVAL_FAILED');
      if (code === 'EVAL_TIMEOUT') {
        outcome = 'timeout'; timeout += 1;
      } else { outcome = 'failed'; failed += 1; }
      errorCode = code;
    }
    const latencyMs = Math.max(0, Date.now() - started);
    const currentRow = store.getEvalJobRow(job.id) ?? evalJobToRow(job);
    const base = evalJobRowToRecord(currentRow);
    if (outcome === 'completed' && (result !== undefined || bridgedCompleted)) {
      completed += 1;
      const done: EvalJob = { ...base, status: 'completed', leaseUntil: null, nextAttemptAt: null, errorCode: null, updatedAt: nowIsoString };
      store.updateEvalJobRow(evalJobToRow(done));
      if (isReflection) {
        try { host.onReflectionJobUpdated?.(done); } catch { /* episode sync is fail-open */ }
      } else if (isConsolidation) {
        try { host.onConsolidationJobUpdated?.(done); } catch { /* derived view sync is fail-open */ }
      } else if (result !== undefined) {
        insertEvaluationRun(host, {
          jobId: job.id, batchId: result.batchId, taskId: result.taskId, sessionId: result.sessionId, turn: result.turn,
          kind: job.kind, attempt: job.attempts, inputHash: result.inputHash, promptVersion: result.assessorVersion,
          rubricVersion: result.rubricVersion, status: 'completed', outcome: result.created ? 'completed' : 'idempotent',
          latencyMs, scope: taskScope(result.taskId),
        });
      }
      jobs.push(done);
    } else {
      const retry = !exhausted;
      if (retry) retried += 1;
      const nextAttemptAt = retry ? new Date(nowDate.getTime() + DEFAULT_BACKOFF_MS * (2 ** Math.max(0, job.attempts - 1))).toISOString() : null;
      const terminalStatus: EvalJobStatus = retry ? 'pending' : outcome === 'timeout' ? 'timeout' : 'failed';
      const updated: EvalJob = {
        ...base, status: terminalStatus, leaseUntil: null, nextAttemptAt, errorCode, updatedAt: nowIsoString,
      };
      store.updateEvalJobRow(evalJobToRow(updated));
      if (isReflection) {
        try { host.onReflectionJobUpdated?.(updated); } catch { /* episode sync is fail-open */ }
      } else if (isConsolidation) {
        try { host.onConsolidationJobUpdated?.(updated); } catch { /* derived view sync is fail-open */ }
      } else {
        insertEvaluationRun(host, {
          jobId: job.id, taskId: job.taskId, sessionId: job.sessionId, turn: job.turn, kind: job.kind,
          attempt: job.attempts, inputHash: job.inputHash, status: outcome, outcome: retry ? 'retry-scheduled' : 'attempts-exhausted',
          errorCode, latencyMs, scope: job.taskId === null ? undefined : taskScope(job.taskId),
        });
      }
      jobs.push(updated);
    }
  }
  return { processed, completed, failed, timeout, budgetSkipped, retried, skipped, jobs };
}

export async function enqueueTurnEvaluation(host: EvaluationHost, input: { readonly sessionId: string; readonly turn: number; readonly endSeq?: number | undefined; readonly reasonKind?: string | undefined }): Promise<EvalJob> {
  const taskId = `${input.sessionId}:turn:${input.turn}`;
  return enqueueEvalJob(host, {
    jobKey: `turn_evaluation:${input.sessionId}:turn:${input.turn}`, kind: 'turn_evaluation', taskId,
    sessionId: input.sessionId, turn: input.turn,
    payload: {
      ...(input.endSeq === undefined ? {} : { endSeq: input.endSeq }),
      ...(input.reasonKind === undefined ? {} : { reasonKind: input.reasonKind }),
    },
  });
}

// ---- inference costs ----

export function recordInferenceCost(host: EvaluationHost, input: InferenceCostInput): InferenceCostRecord {
  if (input === null || typeof input !== 'object') throw new MemoryError('MEMORY_INVALID_INPUT', 'inference cost event is required');
  const purposes = ['extraction', 'consolidation', 'skill_draft', 'evaluation', 'reflection', 'decision_model', 'embedding', 'rerank', 'other'];
  const outcomes = ['success', 'failure', 'timeout', 'skipped', 'degraded'];
  if (!purposes.includes(input.purpose)) throw new MemoryError('MEMORY_INVALID_INPUT', 'inference cost purpose is invalid');
  if (!outcomes.includes(input.outcome)) throw new MemoryError('MEMORY_INVALID_INPUT', 'inference cost outcome is invalid');
  const inputTokens = finite(input.inputTokens) && input.inputTokens >= 0 ? Math.trunc(input.inputTokens) : null;
  const outputTokens = finite(input.outputTokens) && input.outputTokens >= 0 ? Math.trunc(input.outputTokens) : null;
  let totalTokens = finite(input.totalTokens) && input.totalTokens >= 0 ? Math.trunc(input.totalTokens) : null;
  if (totalTokens === null && inputTokens !== null && outputTokens !== null) totalTokens = inputTokens + outputTokens;
  const latencyMs = finite(input.latencyMs) && input.latencyMs >= 0 ? Math.round(input.latencyMs) : null;
  const taskId = nonEmpty(input.taskId) ? input.taskId : null;
  const sessionId = nonEmpty(input.sessionId) ? input.sessionId : null;
  const scope: MemoryScope = taskId !== null ? taskScope(taskId) : sessionId !== null ? { type: 'session', id: sessionId } : { type: 'user', id: 'owner' };
  const createdAt = nowIso(host);
  const record: InferenceCostRecord = {
    id: host.newId('cost'), purpose: input.purpose, provider: nonEmpty(input.provider) ? input.provider : null,
    model: nonEmpty(input.model) ? input.model : null, inputTokens, outputTokens, totalTokens, latencyMs,
    outcome: input.outcome, errorCode: nonEmpty(input.errorCode) ? input.errorCode : null, taskId, sessionId,
    turn: finite(input.turn) ? Math.trunc(input.turn) : null, recallEventId: nonEmpty(input.recallEventId) ? input.recallEventId : null,
    traceId: nonEmpty(input.traceId) ? input.traceId : null, jobId: nonEmpty(input.jobId) ? input.jobId : null,
    scope, createdAt,
  };
  const store = new EvaluationStore(host.requireLedger());
  store.transaction(() => {
    store.insertInferenceCostRow(inferenceCostToRow(record));
    if (record.jobId !== null && totalTokens !== null && totalTokens > 0) {
      store.incrementEvalJobUsedTokens(record.jobId, totalTokens, createdAt);
    }
  });
  return record;
}

export function listInferenceCosts(host: EvaluationHost, filter: InferenceCostFilter = {}): readonly InferenceCostRecord[] {
  const store = new EvaluationStore(host.requireLedger());
  return store.listInferenceCostRows({ ...filter, ...(filter.limit === undefined ? {} : { limit: clampInt(filter.limit, 1, 5000, 1000) }) }).map(inferenceCostRowToRecord);
}

export function getInferenceCostSummary(host: EvaluationHost, filter: InferenceCostFilter = {}): InferenceCostSummary {
  return summarizeInferenceCosts(listInferenceCosts(host, filter));
}

export function listEvaluationRuns(host: EvaluationHost, filter: { taskId?: string; jobId?: string; batchId?: string; limit?: number } = {}): readonly EvaluationRun[] {
  const store = new EvaluationStore(host.requireLedger());
  return store.listEvaluationRunRows(filter).map(evaluationRunRowToRecord);
}
