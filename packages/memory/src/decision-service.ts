/** Decision-model orchestration: gates, cache, budgets, cost ledger, decision runs and calibration state. */
import {
  DEFAULT_DECISION_CALIBRATION_POLICY,
  type CalibrationState,
  type CalibrationStateFilter,
  type DecisionCalibrationPolicy,
  type DecisionClosedValue,
  type DecisionFallbackAnswer,
  type DecisionInput,
  type DecisionOutcomeInput,
  type DecisionPrediction,
  type DecisionQuestionSpec,
  type DecisionQuestionType,
  type DecisionResult,
  type DecisionRun,
  type DecisionRunFilter,
  type DecisionSplit,
  type DecisionTokenUsage,
} from './decision-contracts.ts';
import type {
  MemoryScope,
  MemoryScopeType,
  MemoryDecisionModelStatus,
  ResolvedMemoryConfig,
} from './contracts.ts';
import type { MemoryDecisionModel } from './decision-contracts.ts';
import { MemoryError } from './contracts.ts';
import type { MemoryLedger } from './ledger.ts';
import type { InferenceCostInput, InferenceCostRecord } from './evaluation-contracts.ts';
import { recordInferenceCost } from './evaluation-service.ts';
import { hashText } from './safety.ts';
import { containsSecretLikeText } from './secrets.ts';
import {
  canonicalDecisionJson,
  DecisionModelRequestError,
  normalizeDecisionModel,
  normalizeDecisionQuestions,
  normalizeDecisionState,
  normalizeDecisionEndpoint,
  decisionOperationSettings,
  readDecisionUsage,
  validateProvidedDecisionAnswer,
  type NormalizedDecisionQuestion,
} from './decision-model.ts';
import {
  DecisionStore,
  decisionRunRowToRecord,
  decisionRunToRow,
  calibrationStateRowToRecord,
  calibrationStateToRow,
  type DecisionRunRow,
  type CalibrationStateRow,
} from './decision-store.ts';
import {
  calibrateDecisionForRun,
  evaluateCalibrationGate,
  getCalibrationState,
  rebuildCalibrationStates,
} from './decision-calibration.ts';

export interface DecisionServiceHost {
  readonly clock: () => Date;
  readonly config: ResolvedMemoryConfig;
  newId(prefix: string): string;
  requireLedger(): MemoryLedger;
  recordInferenceCost(input: InferenceCostInput): InferenceCostRecord;
  getDecisionModelProvider(): MemoryDecisionModel | undefined;
  getDecisionCalibrationPolicy(): DecisionCalibrationPolicy;
}

const SCOPE_TYPES: readonly string[] = ['user', 'project', 'session', 'task'];

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}
function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}
function normalizeKey(value: unknown, field: string, max = 160): string {
  if (!nonEmpty(value) || value.trim().length > max) throw new MemoryError('MEMORY_INVALID_INPUT', `${field} must be a bounded non-empty string`);
  return value.trim();
}
function optionalText(value: unknown, field: string, max = 200): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || value.trim().length === 0 || value.trim().length > max) {
    throw new MemoryError('MEMORY_INVALID_INPUT', `${field} must be a bounded string`);
  }
  return value.trim();
}

export function resolveDecisionScope(input: DecisionInput): MemoryScope {
  const taskId = nonEmpty(input.taskId) ? input.taskId.trim() : undefined;
  const sessionId = nonEmpty(input.sessionId) ? input.sessionId.trim() : undefined;
  const raw = input.scope;
  if (typeof raw === 'string') {
    if (!SCOPE_TYPES.includes(raw)) throw new MemoryError('MEMORY_INVALID_INPUT', 'decision scope type is invalid');
    const type = raw as MemoryScopeType;
    return { type, id: type === 'task' ? (taskId ?? 'owner') : type === 'session' ? (sessionId ?? 'owner') : 'owner' };
  }
  if (raw !== null && typeof raw === 'object') {
    const type = (raw as { type?: unknown }).type;
    if (typeof type !== 'string' || !SCOPE_TYPES.includes(type)) throw new MemoryError('MEMORY_INVALID_INPUT', 'decision scope type is invalid');
    const rawId = (raw as { id?: unknown }).id;
    const id = typeof rawId === 'string' && rawId.trim().length > 0
      ? rawId.trim()
      : type === 'task' ? (taskId ?? 'owner') : type === 'session' ? (sessionId ?? 'owner') : 'owner';
    return { type: type as MemoryScopeType, id };
  }
  if (taskId !== undefined) return { type: 'task', id: taskId };
  if (sessionId !== undefined) return { type: 'session', id: sessionId };
  return { type: 'user', id: 'owner' };
}

function scopeKeysFor(scope: MemoryScope, extra: readonly string[] | undefined): readonly string[] {
  const out: string[] = [scope.type, `${scope.type}:${scope.id}`];
  if (Array.isArray(extra)) for (const entry of extra) if (nonEmpty(entry)) out.push(entry.trim());
  return [...new Set(out)];
}

function deriveDecision(prediction: DecisionPrediction | null, threshold: number | null): DecisionClosedValue | null {
  if (prediction === null) return null;
  if (prediction.unknown) return 'unknown';
  if (prediction.abstain) return 'abstain';
  if (prediction.type === 'noul') {
    if (prediction.probability === null) return null;
    return prediction.probability >= (threshold ?? 0.5) ? 'yes' : 'no';
  }
  if (prediction.type === 'choice') return prediction.choice;
  return prediction.score;
}

function predictionFromFallback(fallback: DecisionFallbackAnswer | null, question: NormalizedDecisionQuestion): DecisionPrediction | null {
  if (fallback === null) return null;
  const type = question.spec.type;
  const base = {
    type, abstain: fallback.abstain === true, unknown: false,
    probability: null as number | null, choice: null as string | null, probabilities: null as Readonly<Record<string, number>> | null,
    score: null as number | null, distribution: null as readonly number[] | null, interval: null as DecisionPrediction['interval'], confidence: fallback.confidence ?? null,
  };
  if (fallback.abstain === true) return base;
  if (type === 'noul') {
    if (!finite(fallback.probability) || fallback.probability < 0 || fallback.probability > 1) return null;
    return { ...base, probability: fallback.probability };
  }
  if (type === 'choice') {
    const criteria = question.spec.criteria;
    if (criteria === undefined || !nonEmpty(fallback.choice) || !criteria.includes(fallback.choice)) return null;
    const confidence = fallback.confidence;
    const probabilities: Record<string, number> = {};
    if (finite(confidence) && confidence >= 0 && confidence <= 1) {
      const rest = criteria.length > 1 ? (1 - confidence) / (criteria.length - 1) : 0;
      for (const label of criteria) probabilities[label] = label === fallback.choice ? confidence : rest;
    } else {
      for (const label of criteria) probabilities[label] = label === fallback.choice ? 1 : 0;
    }
    return { ...base, choice: fallback.choice, probabilities };
  }
  if (!finite(fallback.score)) return null;
  let interval = base.interval;
  if (fallback.interval !== undefined) {
    if (!finite(fallback.interval?.low) || !finite(fallback.interval?.high) || fallback.interval.low > fallback.interval.high) return null;
    interval = { low: fallback.interval.low, high: fallback.interval.high };
  }
  return { ...base, score: fallback.score, interval };
}

function sanitizeFallback(value: unknown, question: NormalizedDecisionQuestion): DecisionFallbackAnswer | null {
  if (value === undefined || value === null) return null;
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (raw.abstain !== undefined && typeof raw.abstain !== 'boolean') return null;
  if (raw.probability !== undefined && (!finite(raw.probability) || raw.probability < 0 || raw.probability > 1)) return null;
  if (raw.confidence !== undefined && (!finite(raw.confidence) || raw.confidence < 0 || raw.confidence > 1)) return null;
  if (raw.choice !== undefined && typeof raw.choice !== 'string') return null;
  if (raw.score !== undefined && !finite(raw.score)) return null;
  const out: { -readonly [K in keyof DecisionFallbackAnswer]: DecisionFallbackAnswer[K] } = {};
  if (raw.abstain === true) out.abstain = true;
  if (finite(raw.probability)) out.probability = raw.probability;
  if (nonEmpty(raw.choice)) out.choice = raw.choice.trim();
  if (finite(raw.score)) out.score = raw.score;
  if (finite(raw.confidence)) out.confidence = raw.confidence;
  if (raw.interval !== null && typeof raw.interval === 'object' && !Array.isArray(raw.interval)) {
    const low = (raw.interval as { low?: unknown }).low;
    const high = (raw.interval as { high?: unknown }).high;
    if (finite(low) && finite(high) && low <= high) out.interval = { low, high };
  }
  const fallback = out as DecisionFallbackAnswer;
  if (predictionFromFallback(fallback, question) === null) return null;
  return fallback;
}

interface NormalizedInput {
  readonly questionKey: string;
  readonly question: NormalizedDecisionQuestion;
  readonly stateJson: string;
  readonly stateHash: string;
  readonly inputHash: string;
  readonly model: string;
  readonly generator: string;
  readonly questionVersion: string;
  readonly rubricVersion: string;
  readonly threshold: number | null;
  readonly scope: MemoryScope;
  readonly scopeKeys: readonly string[];
  readonly taskId: string | null;
  readonly sessionId: string | null;
  readonly turn: number | null;
  readonly recallEventId: string | null;
  readonly traceId: string | null;
  readonly intendedUse: DecisionRun['intendedUse'];
  readonly timeoutMs: number;
  readonly cache: boolean;
  readonly fallback: DecisionFallbackAnswer | null;
}

function normalizeDecisionInput(input: DecisionInput, config: ResolvedMemoryConfig, adapterId?: string): NormalizedInput {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new MemoryError('MEMORY_INVALID_INPUT', 'decision input is required');
  }
  const questionKey = normalizeKey(input.questionKey, 'questionKey', 120);
  if (input.type !== 'noul' && input.type !== 'choice' && input.type !== 'score') {
    throw new MemoryError('MEMORY_INVALID_INPUT', 'decision type must be noul, choice or score');
  }
  let questions: readonly NormalizedDecisionQuestion[];
  try {
    questions = normalizeDecisionQuestions({
      [questionKey]: {
        type: input.type,
        ...(input.instructions === undefined ? {} : { instructions: input.instructions }),
        ...(input.criteria === undefined ? {} : { criteria: input.criteria }),
        ...(input.scale === undefined ? {} : { scale: input.scale }),
        ...(input.allowAbstain === undefined ? {} : { allowAbstain: input.allowAbstain }),
      },
    }, { maxQuestions: 1 });
  } catch (error) {
    if (error instanceof DecisionModelRequestError && error.code === 'decision-blocked-secret') {
      throw error;
    }
    throw new MemoryError('MEMORY_INVALID_INPUT', 'decision question is invalid');
  }
  const question = questions[0]!;
  let normalizedState: ReturnType<typeof normalizeDecisionState>;
  try {
    normalizedState = normalizeDecisionState(input.state, config.decisionModelMaxStateChars);
  } catch (error) {
    if (error instanceof DecisionModelRequestError && (error.code === 'decision-blocked-secret' || error.code === 'decision-state-too-large')) {
      throw error;
    }
    throw new MemoryError('MEMORY_INVALID_INPUT', 'decision state must be bounded JSON string/object/array');
  }
  const model = normalizeDecisionModel(input.model ?? config.decisionModelModel);
  const generator = optionalText(input.generator, 'generator', 120) ?? 'memory-decision';
  const questionVersion = optionalText(input.questionVersion, 'questionVersion', 120) ?? '1';
  const rubricVersion = optionalText(input.rubricVersion, 'rubricVersion', 120) ?? '1';
  if (input.threshold !== undefined && (!finite(input.threshold) || input.threshold < 0 || input.threshold > 1)) {
    throw new MemoryError('MEMORY_INVALID_INPUT', 'decision threshold must be between 0 and 1');
  }
  const threshold = input.threshold ?? (input.type === 'noul' ? 0.5 : null);
  const scope = resolveDecisionScope(input);
  const taskId = nonEmpty(input.taskId) ? input.taskId.trim() : null;
  const sessionId = nonEmpty(input.sessionId) ? input.sessionId.trim() : null;
  const turn = typeof input.turn === 'number' && Number.isFinite(input.turn) ? Math.trunc(input.turn) : null;
  const recallEventId = nonEmpty(input.recallEventId) ? input.recallEventId.trim() : null;
  const traceId = nonEmpty(input.traceId) ? input.traceId.trim() : null;
  const intendedUse = input.intendedUse === 'display' || input.intendedUse === 'gate' ? input.intendedUse : 'analysis';
  const timeoutMs = input.timeoutMs !== undefined && finite(input.timeoutMs) && input.timeoutMs > 0
    ? Math.max(1, Math.min(config.decisionModelTimeoutMs, Math.floor(input.timeoutMs))) : config.decisionModelTimeoutMs;
  const cache = input.cache !== false;
  const inputHash = hashText(canonicalDecisionJson({
    provider: adapterId ?? config.decisionModelProvider,
    model,
    questionKey,
    spec: {
      type: question.spec.type,
      instructions: question.spec.instructions ?? null,
      criteria: question.spec.criteria ?? null,
      scale: question.scale,
    },
    questionVersion,
    rubricVersion,
    stateHash: normalizedState.hash,
  }));
  const fallback = sanitizeFallback(input.fallback, question);
  return {
    questionKey, question, stateJson: normalizedState.json, stateHash: normalizedState.hash, inputHash, model,
    generator, questionVersion, rubricVersion, threshold, scope, scopeKeys: scopeKeysFor(scope, input.scopeKeys),
    taskId, sessionId, turn, recallEventId, traceId, intendedUse, timeoutMs, cache, fallback,
  };
}

interface MutableRunFields {
  id: string;
  model: string;
  provider: string | null;
  raw: DecisionPrediction | null;
  calibrated: DecisionPrediction | null;
  probability: number | null;
  choice: string | null;
  score: number | null;
  abstain: boolean;
  decision: DecisionClosedValue | null;
  calibrationId: string | null;
  fallbackUsed: boolean;
  fallback: DecisionFallbackAnswer | null;
  gateEligible: boolean;
  applied: boolean;
  applyReason: string;
  latencyMs: number | null;
  usage: DecisionTokenUsage;
  outcome: DecisionRun['outcome'];
  errorCode: string | null;
  cached: boolean;
}

function usageFields(usage: DecisionTokenUsage): Pick<DecisionRun, 'inputTokens' | 'outputTokens' | 'totalTokens'> {
  return { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, totalTokens: usage.totalTokens };
}

function makeDecisionRun(
  input: NormalizedInput,
  scope: MemoryScope,
  fields: MutableRunFields,
  createdAt: string,
): DecisionRun {
  return {
    id: fields.id, questionKey: input.questionKey, type: input.question.spec.type, model: fields.model,
    provider: fields.provider, generator: input.generator, questionVersion: input.questionVersion,
    rubricVersion: input.rubricVersion, scope, taskId: input.taskId, sessionId: input.sessionId, turn: input.turn,
    recallEventId: input.recallEventId, traceId: input.traceId, stateHash: input.stateHash, inputHash: input.inputHash,
    criteria: input.question.spec.criteria ?? [], scale: input.question.scale, raw: fields.raw, calibrated: fields.calibrated,
    probability: fields.probability, choice: fields.choice, score: fields.score, threshold: input.threshold,
    abstain: fields.abstain, decision: fields.decision, calibrationId: fields.calibrationId,
    fallbackUsed: fields.fallbackUsed, fallback: fields.fallback, intendedUse: input.intendedUse,
    gateEligible: fields.gateEligible, applied: fields.applied, applyReason: fields.applyReason,
    latencyMs: fields.latencyMs, ...usageFields(fields.usage), usage: fields.usage, outcome: fields.outcome,
    errorCode: fields.errorCode, cached: fields.cached, observed: null, observedAt: null, split: null,
    clusterKey: null, independenceKey: null, independenceWeight: 1, interventionContaminated: false,
    createdAt, updatedAt: createdAt,
  };
}

interface FinalPrediction {
  readonly calibrated: DecisionPrediction | null;
  readonly calibrationId: string | null;
  readonly probability: number | null;
  readonly choice: string | null;
  readonly score: number | null;
  readonly abstain: boolean;
  readonly decision: DecisionClosedValue | null;
  readonly gateEligible: boolean;
  readonly applied: boolean;
  readonly applyReason: string;
}

function finalizeDecisionPrediction(
  host: DecisionServiceHost,
  input: NormalizedInput,
  raw: DecisionPrediction,
  model: string,
): FinalPrediction {
  const policy = host.getDecisionCalibrationPolicy();
  let calibrated: DecisionPrediction | null = null;
  let calibrationId: string | null = null;
  try {
    const calibratedResult = calibrateDecisionForRun(host, {
      model, generator: input.generator, predicate: input.questionKey, type: input.question.spec.type,
      questionVersion: input.questionVersion, rubricVersion: input.rubricVersion, scope: input.scope,
    }, raw);
    if (calibratedResult !== null) {
      calibrated = calibratedResult.prediction;
      calibrationId = calibratedResult.calibrationId;
    }
  } catch { calibrated = null; calibrationId = null; }
  const effective = calibrated ?? raw;
  const decision = deriveDecision(effective, input.threshold);
  let gateEligible = false;
  let applyReason = policy.frozen ? 'uncalibrated' : 'policy-not-frozen';
  if (policy.frozen) {
    if (calibrated === null) {
      gateEligible = false;
      applyReason = 'uncalibrated';
    } else {
      try {
        const state = getCalibrationState(host, {
          model, generator: input.generator, predicate: input.questionKey, type: input.question.spec.type,
          questionVersion: input.questionVersion, rubricVersion: input.rubricVersion, scope: input.scope,
          split: policy.requiredSplit, rawCalibrated: 'calibrated',
        });
        const evaluation = evaluateCalibrationGate(policy, state);
        gateEligible = evaluation.eligible;
        applyReason = evaluation.reason;
      } catch {
        gateEligible = false;
        applyReason = 'calibration-unavailable';
      }
    }
  }
  return {
    calibrated, calibrationId,
    probability: effective.probability, choice: effective.choice, score: effective.score,
    abstain: effective.abstain, decision, gateEligible,
    applied: gateEligible && input.intendedUse === 'gate',
    applyReason,
  };
}

function defaultGateReason(host: DecisionServiceHost): string {
  const policy = host.getDecisionCalibrationPolicy();
  return policy.frozen ? 'uncalibrated' : 'policy-not-frozen';
}

function costOutcome(outcome: DecisionRun['outcome']): InferenceCostInput['outcome'] {
  if (outcome === 'cache_hit') return 'skipped';
  if (outcome === 'success' || outcome === 'failure' || outcome === 'timeout' || outcome === 'skipped' || outcome === 'degraded') return outcome;
  return 'failure';
}

function recordDecisionCost(host: DecisionServiceHost, input: {
  readonly provider: string | null;
  readonly model: string | null;
  readonly usage: DecisionTokenUsage;
  readonly latencyMs: number | null;
  readonly outcome: DecisionRun['outcome'];
  readonly errorCode: string | null;
  readonly requested: NormalizedInput;
  readonly traceId: string;
}): void {
  if (input.outcome === 'cache_hit') return;
  try {
    host.recordInferenceCost({
      purpose: 'decision_model',
      provider: input.provider,
      model: input.model,
      inputTokens: input.usage.inputTokens,
      outputTokens: input.usage.outputTokens,
      totalTokens: input.usage.totalTokens,
      latencyMs: input.latencyMs,
      outcome: costOutcome(input.outcome),
      errorCode: input.errorCode,
      taskId: input.requested.taskId,
      sessionId: input.requested.sessionId,
      turn: input.requested.turn,
      recallEventId: input.requested.recallEventId,
      traceId: input.traceId,
    });
  } catch { /* cost ledger is fail-open; the decision run remains authoritative */ }
}

function errorCodeOf(error: unknown): string {
  const code = error !== null && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
  if (typeof code === 'string' && /^decision-[a-z0-9-]+$/u.test(code)) return code;
  return 'decision-failure';
}

function outcomeForCode(code: string): DecisionRun['outcome'] {
  if (code === 'decision-timeout') return 'timeout';
  if (code === 'decision-disabled' || code === 'decision-provider-unavailable'
    || code === 'decision-external-inference-off' || code === 'decision-scope-blocked'
    || code === 'decision-no-credential' || code === 'decision-invalid-credential' || code === 'decision-credential-error'
    || code === 'decision-blocked-secret' || code === 'decision-state-too-large' || code === 'decision-invalid-input'
    || code === 'decision-budget-exhausted') return 'skipped';
  return 'failure';
}

function validateAdapterResult(host: DecisionServiceHost, result: unknown, question: NormalizedDecisionQuestion, requestedModel: string, startedAt: number): {
  readonly prediction: DecisionPrediction;
  readonly usage: DecisionTokenUsage;
  readonly model: string;
  readonly provider: string;
  readonly latencyMs: number;
} {
  if (result === null || typeof result !== 'object' || Array.isArray(result)) {
    throw new DecisionModelRequestError('decision-invalid-response', false);
  }
  const record = result as Record<string, unknown>;
  if (!nonEmpty(record.model) || record.model.length > 200) throw new DecisionModelRequestError('decision-invalid-response', false);
  if (!nonEmpty(record.provider) || record.provider.length > 120) throw new DecisionModelRequestError('decision-invalid-response', false);
  const answers = record.answers;
  if (answers === null || typeof answers !== 'object' || Array.isArray(answers)) {
    throw new DecisionModelRequestError('decision-invalid-response', false);
  }
  const answer = validateProvidedDecisionAnswer((answers as Record<string, unknown>)[question.key], question);
  const usage = readDecisionUsage(record.usage);
  const latency = finite(record.latencyMs) && record.latencyMs >= 0 ? Math.round(record.latencyMs) : Math.max(0, Date.now() - startedAt);
  return { prediction: answer, usage, model: record.model.trim(), provider: record.provider.trim(), latencyMs: latency };
}

export async function judgeDecision(host: DecisionServiceHost, rawInput: DecisionInput): Promise<DecisionResult> {
  const config = host.config;
  const policy = host.getDecisionCalibrationPolicy();
  const store = new DecisionStore(host.requireLedger());
  const createdAt = host.clock().toISOString();
  const id = host.newId('decision');
  const startedAt = Date.now();
  let activeProvider: MemoryDecisionModel | undefined;
  try { activeProvider = host.getDecisionModelProvider(); } catch { activeProvider = undefined; }
  let input: NormalizedInput | undefined;
  let question: NormalizedDecisionQuestion | undefined;
  try {
    input = normalizeDecisionInput(rawInput, config, activeProvider?.id ?? config.decisionModelProvider);
    question = input.question;
  } catch (error) {
    if (error instanceof DecisionModelRequestError) {
      // Secret-bearing or oversized states are never sent; record a fail-open skipped run when the question is parseable.
      const fallbackInput = tryFallbackNormalizedInput(rawInput, config, activeProvider?.id ?? config.decisionModelProvider);
      if (fallbackInput !== undefined) {
        input = fallbackInput;
        question = fallbackInput.question;
        const code = error.code;
        const result = persistFailure(host, store, input, id, createdAt, startedAt, code, fallbackInput.fallback);
        return result;
      }
    }
    throw error;
  }
  const normalized = input;
  const normalizedQuestion = question;
  const policyReason = defaultGateReason(host);
  const modelForRun = normalized.model;

  const preflightFailure = (code: string): DecisionResult => {
    const result = persistFailure(host, store, normalized, id, createdAt, startedAt, code, normalized.fallback, modelForRun);
    return result;
  };

  if (!config.decisionModelEnabled) return preflightFailure('decision-disabled');
  const external = activeProvider === undefined ? true : activeProvider.external !== false;
  if (external && !config.externalInference) return preflightFailure('decision-external-inference-off');
  if (external && !allowsScope(config, normalized.scopeKeys)) return preflightFailure('decision-scope-blocked');
  const cacheMaxEntries = config.decisionModelCacheMaxEntries;
  if (normalized.cache && cacheMaxEntries > 0) {
    const cached = store.findCachedDecisionRunRow(normalized.inputHash, cacheMaxEntries);
    if (cached !== undefined) {
      const cachedRecord = decisionRunRowToRecord(cached);
      const raw = cachedRecord.raw;
      if (raw !== null) {
        const finalized = finalizeDecisionPrediction(host, normalized, raw, cachedRecord.model);
        const fields: MutableRunFields = {
          id, model: cachedRecord.model, provider: cachedRecord.provider, raw,
          calibrated: finalized.calibrated,
          probability: finalized.probability, choice: finalized.choice, score: finalized.score, abstain: finalized.abstain,
          decision: finalized.decision, calibrationId: finalized.calibrationId, fallbackUsed: false, fallback: null,
          gateEligible: finalized.gateEligible, applied: finalized.applied, applyReason: finalized.applyReason, latencyMs: null,
          usage: { inputTokens: null, outputTokens: null, totalTokens: null },
          outcome: 'cache_hit', errorCode: null, cached: true,
        };
        const run = makeDecisionRun(normalized, normalized.scope, fields, createdAt);
        store.transaction(() => { store.insertDecisionRun(decisionRunToRow(run)); });
        try { rebuildCalibrationStates(host); } catch { /* derived cache rebuild is fail-open */ }
        return {
          run, decision: run.decision, advisoryDecision: run.decision,
          effectiveDecision: run.applied ? run.decision : null,
          gateEligible: run.gateEligible, applied: run.applied, applyReason: run.applyReason,
        };
      }
    }
  }
  if (normalized.taskId !== null) {
    const maxCalls = config.decisionModelMaxCallsPerTask;
    if (maxCalls > 0 && store.countTaskDecisionCalls(normalized.taskId) >= maxCalls) {
      return preflightFailure('decision-budget-exhausted');
    }
    const maxTokens = config.decisionModelMaxTokensPerTask;
    if (maxTokens > 0 && store.sumTaskDecisionTokens(normalized.taskId) >= maxTokens) {
      return preflightFailure('decision-budget-exhausted');
    }
  }
  if (activeProvider === undefined) return preflightFailure('decision-provider-unavailable');
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let outerAbort: (() => void) | undefined;
  let timedOut = false;
  let aborted = false;
  try {
    if (rawInput.signal?.aborted === true) throw new DecisionModelRequestError('decision-aborted', false);
    const call = activeProvider.judge({
      kind: normalizedQuestion.spec.type,
      state: JSON.parse(normalized.stateJson) as DecisionInput['state'],
      questions: { [normalized.questionKey]: normalizedQuestion.spec },
      model: normalized.model,
      ...(normalized.traceId === null ? {} : { traceId: normalized.traceId }),
      timeoutMs: normalized.timeoutMs,
      budgetMs: normalized.timeoutMs,
      signal: controller.signal,
      scopeKeys: normalized.scopeKeys,
    });
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        try { controller.abort(); } catch { /* ignore */ }
        reject(new DecisionModelRequestError('decision-timeout', true));
      }, normalized.timeoutMs);
    });
    let abortPromise: Promise<never> | undefined;
    let rejectAbort: ((error: Error) => void) | undefined;
    if (rawInput.signal !== undefined) {
      abortPromise = new Promise<never>((_resolve, reject) => { rejectAbort = reject; });
      outerAbort = () => {
        aborted = true;
        try { controller.abort(); } catch { /* ignore */ }
        rejectAbort?.(new DecisionModelRequestError('decision-aborted', false));
      };
      if (rawInput.signal.aborted) outerAbort();
      else rawInput.signal.addEventListener('abort', outerAbort, { once: true });
    }
    const races: Promise<unknown>[] = [call, timeoutPromise];
    if (abortPromise !== undefined) races.push(abortPromise);
    const rawResult = await Promise.race(races);
    const validated = validateAdapterResult(host, rawResult, normalizedQuestion, normalized.model, startedAt);
    const finalized = finalizeDecisionPrediction(host, normalized, validated.prediction, validated.model);
    const fields: MutableRunFields = {
      id, model: validated.model, provider: validated.provider, raw: validated.prediction, calibrated: finalized.calibrated,
      probability: finalized.probability, choice: finalized.choice, score: finalized.score,
      abstain: finalized.abstain, decision: finalized.decision, calibrationId: finalized.calibrationId,
      fallbackUsed: false, fallback: null,
      gateEligible: finalized.gateEligible, applied: finalized.applied, applyReason: finalized.applyReason,
      latencyMs: validated.latencyMs,
      usage: validated.usage, outcome: 'success', errorCode: null, cached: false,
    };
    const run = makeDecisionRun(normalized, normalized.scope, fields, createdAt);
    store.transaction(() => { store.insertDecisionRun(decisionRunToRow(run)); });
    try { rebuildCalibrationStates(host); } catch { /* derived cache rebuild is fail-open */ }
    recordDecisionCost(host, {
      provider: run.provider, model: run.model, usage: run.usage, latencyMs: run.latencyMs,
      outcome: run.outcome, errorCode: null, requested: normalized, traceId: run.id,
    });
    return {
      run, decision: run.decision, advisoryDecision: run.decision,
      effectiveDecision: run.applied ? run.decision : null,
      gateEligible: run.gateEligible, applied: run.applied, applyReason: run.applyReason,
    };
  } catch (error) {
    let code = errorCodeOf(error);
    if (timedOut) code = 'decision-timeout';
    else if (aborted || rawInput.signal?.aborted === true) code = 'decision-aborted';
    return persistFailure(host, store, normalized, id, createdAt, startedAt, code, normalized.fallback, modelForRun);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (outerAbort !== undefined && rawInput.signal !== undefined) rawInput.signal.removeEventListener('abort', outerAbort);
  }
}

function allowsScope(config: ResolvedMemoryConfig, scopeKeys: readonly string[]): boolean {
  if (!config.externalInference) return false;
  if (config.externalInferenceOffScopes.length === 0) return true;
  for (const key of scopeKeys) {
    if (config.externalInferenceOffScopes.includes(key)) return false;
    const type = key.includes(':') ? key.slice(0, key.indexOf(':')) : key;
    if (config.externalInferenceOffScopes.includes(type)) return false;
  }
  return true;
}

function tryFallbackNormalizedInput(rawInput: DecisionInput, config: ResolvedMemoryConfig, adapterId?: string): NormalizedInput | undefined {
  if (rawInput === null || typeof rawInput !== 'object' || Array.isArray(rawInput)) return undefined;
  if (!nonEmpty(rawInput.questionKey)) return undefined;
  if (rawInput.type !== 'noul' && rawInput.type !== 'choice' && rawInput.type !== 'score') return undefined;
  // Secret-bearing state/question fell before hashing; record a hashed, content-free audit row without echoing it.
  const key = rawInput.questionKey.trim();
  const scope = resolveDecisionScope(rawInput);
  const model = normalizeDecisionModel(rawInput.model ?? config.decisionModelModel);
  const stateText = typeof rawInput.state === 'string' ? rawInput.state : canonicalDecisionJsonSafe(rawInput.state);
  const stateHash = hashText(stateText ?? '');
  const generator = nonEmpty(rawInput.generator) ? rawInput.generator.trim() : 'memory-decision';
  const questionVersion = nonEmpty(rawInput.questionVersion) ? rawInput.questionVersion.trim() : '1';
  const rubricVersion = nonEmpty(rawInput.rubricVersion) ? rawInput.rubricVersion.trim() : '1';
  const threshold = rawInput.type === 'noul' && finite(rawInput.threshold) && rawInput.threshold >= 0 && rawInput.threshold <= 1 ? rawInput.threshold : rawInput.type === 'noul' ? 0.5 : null;
  const rawCriteria = Array.isArray(rawInput.criteria)
    ? rawInput.criteria.filter((entry): entry is string => typeof entry === 'string')
    : undefined;
  const safeCriteria = rawCriteria !== undefined && rawCriteria.every((entry) => !containsSecretLikeText(entry))
    ? rawCriteria
    : undefined;
  const safeInstructions = typeof rawInput.instructions === 'string' && !containsSecretLikeText(rawInput.instructions)
    ? rawInput.instructions
    : undefined;
  const scale: NormalizedDecisionQuestion['scale'] = rawInput.type === 'score'
    ? (rawInput.scale ?? (safeCriteria !== undefined && safeCriteria.length >= 2 ? 'ordinal' : 'continuous'))
    : 'ordinal';
  const question: NormalizedDecisionQuestion = {
    key,
    spec: {
      type: rawInput.type,
      ...(safeInstructions === undefined ? {} : { instructions: safeInstructions }),
      ...(safeCriteria === undefined ? {} : { criteria: safeCriteria }),
      ...(rawInput.type === 'score' ? { scale } : {}),
    },
    scale,
  };
  const fallback = sanitizeFallback(rawInput.fallback, question);
  const inputHash = hashText(canonicalDecisionJson({
    provider: adapterId ?? config.decisionModelProvider, model, questionKey: key,
    spec: { type: question.spec.type, instructions: question.spec.instructions ?? null, criteria: question.spec.criteria ?? null, scale: question.scale },
    questionVersion, rubricVersion, stateHash,
  }));
  return {
    questionKey: key, question, stateJson: 'null', stateHash, inputHash, model, generator, questionVersion, rubricVersion,
    threshold, scope, scopeKeys: scopeKeysFor(scope, rawInput.scopeKeys),
    taskId: nonEmpty(rawInput.taskId) ? rawInput.taskId.trim() : null,
    sessionId: nonEmpty(rawInput.sessionId) ? rawInput.sessionId.trim() : null,
    turn: finite(rawInput.turn) ? Math.trunc(rawInput.turn) : null,
    recallEventId: nonEmpty(rawInput.recallEventId) ? rawInput.recallEventId.trim() : null,
    traceId: nonEmpty(rawInput.traceId) ? rawInput.traceId.trim() : null,
    intendedUse: rawInput.intendedUse === 'display' || rawInput.intendedUse === 'gate' ? rawInput.intendedUse : 'analysis',
    timeoutMs: config.decisionModelTimeoutMs, cache: rawInput.cache !== false, fallback,
  };
}

function canonicalDecisionJsonSafe(value: unknown): string | undefined {
  try { return canonicalDecisionJson(value); } catch { return undefined; }
}

function persistFailure(
  host: DecisionServiceHost,
  store: DecisionStore,
  input: NormalizedInput,
  id: string,
  createdAt: string,
  startedAt: number,
  code: string,
  fallback: DecisionFallbackAnswer | null,
  modelOverride?: string,
): DecisionResult {
  const policy = host.getDecisionCalibrationPolicy();
  const outcome = outcomeForCode(code);
  const fallbackPrediction = predictionFromFallback(fallback, input.question);
  const decision = fallbackPrediction !== null ? deriveDecision(fallbackPrediction, input.threshold) : 'abstain';
  const fallbackUsed = true;
  const latencyMs = Math.max(0, Date.now() - startedAt);
  const fields: MutableRunFields = {
    id, model: modelOverride ?? input.model, provider: null, raw: null, calibrated: null,
    probability: fallbackPrediction?.probability ?? null, choice: fallbackPrediction?.choice ?? null,
    score: fallbackPrediction?.score ?? null, abstain: fallbackPrediction === null ? true : fallbackPrediction.abstain,
    decision, calibrationId: null, fallbackUsed, fallback: fallbackUsed ? fallback : null, gateEligible: false,
    applied: false, applyReason: policy.frozen ? code : 'policy-not-frozen', latencyMs,
    usage: { inputTokens: null, outputTokens: null, totalTokens: null }, outcome, errorCode: code, cached: false,
  };
  const run = makeDecisionRun(input, input.scope, fields, createdAt);
  store.transaction(() => { store.insertDecisionRun(decisionRunToRow(run)); });
  try { rebuildCalibrationStates(host); } catch { /* derived cache rebuild is fail-open */ }
  recordDecisionCost(host, {
    provider: run.provider, model: run.model, usage: run.usage, latencyMs: run.latencyMs,
    outcome: run.outcome, errorCode: code, requested: input, traceId: run.id,
  });
  return { run, decision: run.decision, advisoryDecision: run.decision, effectiveDecision: null, gateEligible: false, applied: false, applyReason: run.applyReason };
}

export function getDecisionRun(host: DecisionServiceHost, id: string): DecisionRun | undefined {
  if (!nonEmpty(id)) return undefined;
  const store = new DecisionStore(host.requireLedger());
  const row = store.getDecisionRunRow(id.trim());
  return row === undefined ? undefined : decisionRunRowToRecord(row);
}

export function listDecisionRuns(host: DecisionServiceHost, filter: DecisionRunFilter = {}): readonly DecisionRun[] {
  const store = new DecisionStore(host.requireLedger());
  const normalized: DecisionRunFilter = {
    ...filter,
    ...(filter.limit === undefined ? {} : { limit: Math.max(1, Math.min(5_000, Math.trunc(filter.limit))) }),
  };
  return store.listDecisionRunRows(normalized).map(decisionRunRowToRecord);
}

export function getDecisionModelProviderStatus(host: DecisionServiceHost): MemoryDecisionModelStatus {
  const config = host.config;
  const settings = decisionOperationSettings(config);
  let provider: MemoryDecisionModel | undefined;
  try { provider = host.getDecisionModelProvider(); } catch { provider = undefined; }
  return {
    enabled: settings.enabled,
    provider: settings.provider,
    model: settings.model,
    endpoint: settings.endpoint,
    timeoutMs: settings.timeoutMs,
    maxRetries: settings.maxRetries,
    maxStateChars: settings.maxStateChars,
    maxQuestions: settings.maxQuestions,
    maxCallsPerTask: config.decisionModelMaxCallsPerTask,
    maxTokensPerTask: config.decisionModelMaxTokensPerTask,
    cacheMaxEntries: config.decisionModelCacheMaxEntries,
    credentialRef: 'SILICONFLOW_API_KEY',
    available: provider !== undefined && settings.enabled,
    externalInference: config.externalInference,
    offScopes: [...config.externalInferenceOffScopes],
  };
}

// ---- calibration-derived state (implemented in decision-calibration.ts) ----
export {
  rebuildCalibrationStates,
  getCalibrationState,
  listCalibrationStates,
  recordDecisionOutcome,
} from './decision-calibration.ts';
