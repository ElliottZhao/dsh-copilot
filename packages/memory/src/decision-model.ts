/** Pluggable decision-model adapters: SiliconFlow SystemOne (/v1/systemone) plus strict closed-answer parsing and fallback errors. */
import {
  DEFAULT_DECISION_ENDPOINT,
  DEFAULT_DECISION_MAX_QUESTIONS,
  DEFAULT_DECISION_MAX_RETRIES,
  DEFAULT_DECISION_MAX_STATE_CHARS,
  DEFAULT_DECISION_MODEL,
  DEFAULT_DECISION_MODEL_PROVIDER,
  DEFAULT_DECISION_TIMEOUT_MS,
  SYSTEMONE_PROVIDER_NAME,
  type ResolvedMemoryConfig,
} from './contracts.ts';
import type {
  DecisionQuestionSpec,
  DecisionQuestionType,
  DecisionScoreScale,
  DecisionState,
  DecisionTokenUsage,
  DecisionInterval,
  MemoryDecisionAnswer,
  MemoryDecisionModel,
  MemoryDecisionModelRequest,
  MemoryDecisionModelResult,
} from './decision-contracts.ts';
import { hashText } from './safety.ts';
import { containsSecretLikeText } from './secrets.ts';
import {
  allowsExternalScope,
  safeRecord,
  type ExternalInferenceMonitorLike,
} from './external-inference.ts';
import {
  ExternalRequestError,
  normalizeExternalEndpoint,
  normalizeExternalModel,
  performExternalRequest,
  resolveSiliconFlowCredential,
  runExternalRequestWithRetries,
  signalIsAborted,
  SILICONFLOW_CREDENTIAL_REF,
  type SiliconFlowProviderDependencies,
} from './external-request.ts';
import type { HostCredentialService } from './external-runtime.ts';

export { SILICONFLOW_CREDENTIAL_REF, SYSTEMONE_PROVIDER_NAME };
export const DEFAULT_DECISION_MODEL_ADAPTER = SYSTEMONE_PROVIDER_NAME;
export { DEFAULT_DECISION_MODEL, DEFAULT_DECISION_MODEL_PROVIDER, DEFAULT_DECISION_TIMEOUT_MS };
export const DEFAULT_DECISION_MAX_STATE = DEFAULT_DECISION_MAX_STATE_CHARS;

export type DecisionFailureCode =
  | 'decision-disabled'
  | 'decision-provider-unavailable'
  | 'decision-external-inference-off'
  | 'decision-scope-blocked'
  | 'decision-no-credential'
  | 'decision-invalid-credential'
  | 'decision-credential-error'
  | 'decision-blocked-secret'
  | 'decision-state-too-large'
  | 'decision-invalid-input'
  | 'decision-timeout'
  | 'decision-aborted'
  | 'decision-network-error'
  | 'decision-invalid-response'
  | `decision-http-${number}`;

export class DecisionModelRequestError extends ExternalRequestError<DecisionFailureCode> {
  constructor(code: DecisionFailureCode, retryable: boolean) {
    super('decision model', code, retryable);
    this.name = 'DecisionModelRequestError';
  }
}

function decisionFailure(code: string, retryable: boolean): DecisionModelRequestError {
  return new DecisionModelRequestError(code as DecisionFailureCode, retryable);
}

function plainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function finiteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((entry) => stableValue(entry));
  if (plainRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) out[key] = stableValue(value[key]);
    return out;
  }
  return value;
}

export function canonicalDecisionJson(value: unknown): string {
  let encoded: string;
  try {
    encoded = JSON.stringify(stableValue(value));
  } catch {
    throw new DecisionModelRequestError('decision-invalid-input', false);
  }
  if (encoded === undefined) throw new DecisionModelRequestError('decision-invalid-input', false);
  return encoded;
}

export function normalizeDecisionModel(value: unknown): string {
  return normalizeExternalModel(value, DEFAULT_DECISION_MODEL);
}

export function normalizeDecisionEndpoint(value: unknown): string {
  return normalizeExternalEndpoint(value, DEFAULT_DECISION_ENDPOINT);
}

/** Resolve a configured base endpoint to the fixed SystemOne decision path. */
export function decisionRequestUrl(endpoint: string): string {
  const trimmed = endpoint.trim().replace(/\/+$/u, '');
  if (/\/v1\/systemone$/u.test(trimmed)) return trimmed;
  if (/\/v1$/u.test(trimmed)) return `${trimmed}/systemone`;
  return `${trimmed}/v1/systemone`;
}

export interface NormalizedDecisionState {
  readonly state: DecisionState;
  readonly json: string;
  readonly hash: string;
}

/** Validate and bound decision state before any external request or persistence. Only hashes are persisted. */
export function normalizeDecisionState(state: unknown, maxChars = DEFAULT_DECISION_MAX_STATE_CHARS): NormalizedDecisionState {
  if (!(typeof state === 'string' || Array.isArray(state) || plainRecord(state))) {
    throw new DecisionModelRequestError('decision-invalid-input', false);
  }
  if (typeof state === 'string' && state.trim().length === 0) {
    throw new DecisionModelRequestError('decision-invalid-input', false);
  }
  let json: string;
  try {
    json = canonicalDecisionJson(state);
  } catch (error) {
    if (error instanceof DecisionModelRequestError) throw error;
    throw new DecisionModelRequestError('decision-invalid-input', false);
  }
  if (json.length > Math.max(1, maxChars)) throw new DecisionModelRequestError('decision-state-too-large', false);
  if (containsSecretLikeText(json)) throw new DecisionModelRequestError('decision-blocked-secret', false);
  return { state: state as DecisionState, json, hash: hashText(json) };
}

export interface NormalizedDecisionQuestion {
  readonly key: string;
  readonly spec: DecisionQuestionSpec;
  readonly scale: DecisionScoreScale;
}

function normalizeQuestionSpec(raw: unknown, defaultType: DecisionQuestionType | undefined): { spec: DecisionQuestionSpec; scale: DecisionScoreScale } {
  if (!plainRecord(raw)) throw new DecisionModelRequestError('decision-invalid-input', false);
  const typeValue = raw.type ?? defaultType;
  if (typeValue !== 'noul' && typeValue !== 'choice' && typeValue !== 'score') {
    throw new DecisionModelRequestError('decision-invalid-input', false);
  }
  const type: DecisionQuestionType = typeValue;
  let instructions: string | undefined;
  if (raw.instructions !== undefined) {
    if (typeof raw.instructions !== 'string' || raw.instructions.length > 2_000) {
      throw new DecisionModelRequestError('decision-invalid-input', false);
    }
    if (containsSecretLikeText(raw.instructions)) throw new DecisionModelRequestError('decision-blocked-secret', false);
    instructions = raw.instructions;
  }
  let criteria: readonly string[] | undefined;
  if (raw.criteria !== undefined) {
    if (!Array.isArray(raw.criteria) || raw.criteria.length === 0 || raw.criteria.length > 100) {
      throw new DecisionModelRequestError('decision-invalid-input', false);
    }
    const seen = new Set<string>();
    const clean: string[] = [];
    for (const entry of raw.criteria) {
      if (typeof entry !== 'string' || entry.trim().length === 0 || entry.length > 200) {
        throw new DecisionModelRequestError('decision-invalid-input', false);
      }
      const label = entry.trim();
      if (seen.has(label)) throw new DecisionModelRequestError('decision-invalid-input', false);
      if (containsSecretLikeText(label)) throw new DecisionModelRequestError('decision-blocked-secret', false);
      seen.add(label);
      clean.push(label);
    }
    criteria = clean;
  }
  let scale: DecisionScoreScale;
  if (type === 'noul') {
    if (criteria !== undefined) throw new DecisionModelRequestError('decision-invalid-input', false);
    scale = 'ordinal';
  } else if (type === 'choice') {
    if (criteria === undefined || criteria.length < 2) throw new DecisionModelRequestError('decision-invalid-input', false);
    scale = 'ordinal';
  } else {
    const rawScale = raw.scale;
    if (rawScale !== undefined && rawScale !== 'ordinal' && rawScale !== 'continuous') {
      throw new DecisionModelRequestError('decision-invalid-input', false);
    }
    scale = rawScale ?? (criteria !== undefined && criteria.length >= 2 ? 'ordinal' : 'continuous');
    if (scale === 'ordinal' && (criteria === undefined || criteria.length < 2)) {
      throw new DecisionModelRequestError('decision-invalid-input', false);
    }
  }
  const allowAbstain = typeof raw.allowAbstain === 'boolean' ? raw.allowAbstain : undefined;
  const spec: DecisionQuestionSpec = {
    type,
    ...(instructions === undefined ? {} : { instructions }),
    ...(criteria === undefined ? {} : { criteria }),
    ...(type === 'score' ? { scale } : {}),
    ...(allowAbstain === undefined ? {} : { allowAbstain }),
  };
  return { spec, scale };
}

/** Normalize the closed question map/array and enforce bounded, secret-free payloads. */
export function normalizeDecisionQuestions(
  questions: MemoryDecisionModelRequest['questions'],
  options: { readonly defaultKind?: DecisionQuestionType | undefined; readonly maxQuestions?: number | undefined } = {},
): readonly NormalizedDecisionQuestion[] {
  const maxQuestions = Math.max(1, Math.min(64, options.maxQuestions ?? DEFAULT_DECISION_MAX_QUESTIONS));
  const entries: { key: string; raw: unknown }[] = [];
  if (Array.isArray(questions)) {
    for (const raw of questions) {
      if (!plainRecord(raw) || !nonEmpty(raw.key)) throw new DecisionModelRequestError('decision-invalid-input', false);
      entries.push({ key: raw.key.trim(), raw });
    }
  } else if (plainRecord(questions)) {
    for (const [key, raw] of Object.entries(questions)) {
      if (!nonEmpty(key) || key.trim().length > 120) throw new DecisionModelRequestError('decision-invalid-input', false);
      entries.push({ key: key.trim(), raw });
    }
  } else {
    throw new DecisionModelRequestError('decision-invalid-input', false);
  }
  if (entries.length === 0 || entries.length > maxQuestions) {
    throw new DecisionModelRequestError('decision-invalid-input', false);
  }
  const seen = new Set<string>();
  const normalized: NormalizedDecisionQuestion[] = [];
  for (const entry of entries) {
    if (seen.has(entry.key)) throw new DecisionModelRequestError('decision-invalid-input', false);
    seen.add(entry.key);
    const { spec, scale } = normalizeQuestionSpec(entry.raw, options.defaultKind);
    normalized.push({ key: entry.key, spec, scale });
  }
  return normalized;
}

function readToken(value: unknown): number | null {
  return finiteNumber(value) && value >= 0 ? Math.trunc(value) : null;
}

/** Extract usage without fabricating zeros; missing values stay null (unknown). */
export function readDecisionUsage(value: unknown): DecisionTokenUsage {
  const usage = plainRecord(value) && plainRecord(value.usage) ? value.usage : plainRecord(value) ? value : undefined;
  if (usage === undefined) return { inputTokens: null, outputTokens: null, totalTokens: null };
  const inputTokens = readToken(usage.input_tokens ?? usage.inputTokens ?? usage.prompt_tokens ?? usage.promptTokens);
  const outputTokens = readToken(usage.output_tokens ?? usage.outputTokens ?? usage.completion_tokens ?? usage.completionTokens);
  const explicitTotal = readToken(usage.total_tokens ?? usage.totalTokens);
  const totalTokens = explicitTotal ?? (inputTokens !== null && outputTokens !== null ? inputTokens + outputTokens : null);
  return { inputTokens, outputTokens, totalTokens };
}

function emptyAnswer(type: DecisionQuestionType, abstain: boolean, unknown: boolean): MemoryDecisionAnswer {
  return {
    type, abstain, unknown,
    probability: null, choice: null, probabilities: null, score: null,
    distribution: null, interval: null, confidence: null,
  };
}

function isAbstainRaw(raw: unknown): 'unknown' | 'abstain' | null {
  if (raw === 'abstain') return 'abstain';
  if (raw === 'unknown') return 'unknown';
  if (!plainRecord(raw)) return null;
  if (raw.unknown === true || raw.status === 'unknown' || raw.value === 'unknown') return 'unknown';
  if (raw.abstain === true || raw.status === 'abstain' || raw.value === 'abstain') return 'abstain';
  return null;
}

function parseInterval(raw: unknown): DecisionInterval | null {
  if (raw === undefined || raw === null) return null;
  let low: unknown;
  let high: unknown;
  if (plainRecord(raw)) {
    if (plainRecord(raw.interval)) return parseInterval(raw.interval);
    low = raw.low ?? raw.lo ?? raw.min;
    high = raw.high ?? raw.hi ?? raw.max;
  } else if (Array.isArray(raw) && raw.length === 2) {
    [low, high] = raw;
  } else {
    throw new DecisionModelRequestError('decision-invalid-response', false);
  }
  if (low === undefined && high === undefined) return null;
  if (!finiteNumber(low) || !finiteNumber(high) || low > high) {
    throw new DecisionModelRequestError('decision-invalid-response', false);
  }
  return { low, high };
}

function normalizeDistributionArray(raw: readonly unknown[], expectedLength: number | null): number[] {
  if (expectedLength !== null && raw.length !== expectedLength) throw new DecisionModelRequestError('decision-invalid-response', false);
  if (raw.length === 0) throw new DecisionModelRequestError('decision-invalid-response', false);
  const values: number[] = [];
  for (const entry of raw) {
    if (!finiteNumber(entry) || entry < 0) throw new DecisionModelRequestError('decision-invalid-response', false);
    values.push(entry);
  }
  const total = values.reduce((sum, entry) => sum + entry, 0);
  if (!(total > 0)) throw new DecisionModelRequestError('decision-invalid-response', false);
  return values.map((entry) => entry / total);
}

function parseChoiceProbabilities(raw: unknown, criteria: readonly string[]): Record<string, number> | null {
  if (raw === undefined || raw === null) return null;
  if (Array.isArray(raw)) {
    const values = normalizeDistributionArray(raw, criteria.length);
    const out: Record<string, number> = {};
    for (let index = 0; index < criteria.length; index += 1) out[criteria[index]!] = values[index]!;
    return out;
  }
  if (!plainRecord(raw)) throw new DecisionModelRequestError('decision-invalid-response', false);
  const values: Record<string, number> = {};
  let total = 0;
  for (const [key, value] of Object.entries(raw)) {
    if (!criteria.includes(key)) throw new DecisionModelRequestError('decision-invalid-response', false);
    if (!finiteNumber(value) || value < 0) throw new DecisionModelRequestError('decision-invalid-response', false);
    values[key] = value;
    total += value;
  }
  if (!(total > 0)) throw new DecisionModelRequestError('decision-invalid-response', false);
  for (const label of criteria) values[label] = (values[label] ?? 0) / total;
  return values;
}

function argmaxChoice(probabilities: Readonly<Record<string, number>>, criteria: readonly string[]): string {
  let best: string | undefined;
  let bestValue = -Infinity;
  for (const label of criteria) {
    const value = probabilities[label] ?? 0;
    if (value > bestValue) { bestValue = value; best = label; }
  }
  if (best === undefined) throw new DecisionModelRequestError('decision-invalid-response', false);
  return best;
}

/** Strictly parse one closed answer. Unknown shapes never become a made-up probability/choice/score. */
export function parseClosedDecisionAnswer(raw: unknown, question: NormalizedDecisionQuestion): MemoryDecisionAnswer {
  const spec = question.spec;
  if (plainRecord(raw) && raw.type !== undefined && raw.type !== spec.type) {
    throw new DecisionModelRequestError('decision-invalid-response', false);
  }
  const abstain = isAbstainRaw(raw);
  if (abstain !== null) return emptyAnswer(question.spec.type, true, abstain === 'unknown');
  if (spec.type === 'noul') {
    let probability: unknown;
    if (finiteNumber(raw)) probability = raw;
    else if (plainRecord(raw)) probability = raw.noul ?? raw.probability ?? (finiteNumber(raw.value) ? raw.value : undefined);
    if (!finiteNumber(probability) || probability < 0 || probability > 1) {
      throw new DecisionModelRequestError('decision-invalid-response', false);
    }
    const confidence = plainRecord(raw) && finiteNumber(raw.confidence) && raw.confidence >= 0 && raw.confidence <= 1
      ? raw.confidence : probability;
    return { ...emptyAnswer('noul', false, false), probability, confidence };
  }
  if (spec.type === 'choice') {
    const criteria = spec.criteria;
    if (criteria === undefined) throw new DecisionModelRequestError('decision-invalid-response', false);
    let probabilities: Record<string, number> | null = null;
    if (plainRecord(raw)) {
      probabilities = parseChoiceProbabilities(raw.probabilities ?? raw.distribution ?? raw.probability_distribution, criteria);
    }
    let choice: string | undefined;
    if (typeof raw === 'string') choice = raw.trim();
    else if (plainRecord(raw)) {
      const rawChoice = raw.choice ?? raw.label ?? raw.answer;
      if (typeof rawChoice === 'string') choice = rawChoice.trim();
    }
    if (choice !== undefined && !criteria.includes(choice)) {
      throw new DecisionModelRequestError('decision-invalid-response', false);
    }
    if (probabilities === null && choice !== undefined) {
      let confidence = 1;
      if (plainRecord(raw)) {
        const candidate = raw.confidence ?? raw.probability ?? raw.p;
        if (candidate !== undefined) {
          if (!finiteNumber(candidate) || candidate < 0 || candidate > 1) {
            throw new DecisionModelRequestError('decision-invalid-response', false);
          }
          confidence = candidate;
        }
      }
      probabilities = {};
      const rest = criteria.length > 1 ? (1 - confidence) / (criteria.length - 1) : 0;
      for (const label of criteria) probabilities[label] = label === choice ? confidence : rest;
      const sum = Object.values(probabilities).reduce((total, value) => total + value, 0);
      if (sum !== 1) for (const label of criteria) probabilities[label] = (probabilities[label] ?? 0) / sum;
    }
    if (probabilities === null) throw new DecisionModelRequestError('decision-invalid-response', false);
    if (choice === undefined) choice = argmaxChoice(probabilities, criteria);
    const max = Math.max(...Object.values(probabilities));
    return {
      ...emptyAnswer('choice', false, false),
      choice,
      probabilities,
      confidence: plainRecord(raw) && finiteNumber(raw.confidence) && raw.confidence >= 0 && raw.confidence <= 1 ? raw.confidence : max,
    };
  }
  // score
  let score: unknown;
  let interval: DecisionInterval | null = null;
  let rawDistribution: unknown;
  if (finiteNumber(raw)) score = raw;
  else if (plainRecord(raw)) {
    score = raw.score ?? (finiteNumber(raw.value) ? raw.value : undefined) ?? raw.rating;
    interval = parseInterval(raw.interval ?? raw);
    rawDistribution = raw.distribution ?? raw.probabilities ?? raw.probability_distribution;
  }
  if (!finiteNumber(score)) throw new DecisionModelRequestError('decision-invalid-response', false);
  const criteria = spec.criteria;
  let distribution: number[] | null = null;
  if (rawDistribution !== undefined && rawDistribution !== null) {
    if (Array.isArray(rawDistribution)) {
      distribution = normalizeDistributionArray(rawDistribution, spec.scale === 'ordinal' && criteria !== undefined ? criteria.length : null);
    } else if (plainRecord(rawDistribution) && criteria !== undefined) {
      const ordered = criteria.map((label) => rawDistribution[label]);
      if (ordered.some((entry) => entry === undefined)) throw new DecisionModelRequestError('decision-invalid-response', false);
      distribution = normalizeDistributionArray(ordered, criteria.length);
    } else {
      throw new DecisionModelRequestError('decision-invalid-response', false);
    }
  } else if (spec.scale === 'ordinal' && criteria !== undefined) {
    const index = Math.min(criteria.length - 1, Math.max(0, Math.round(score)));
    distribution = criteria.map((_label, position) => (position === index ? 1 : 0));
  }
  let confidence: number | null = null;
  if (plainRecord(raw) && finiteNumber(raw.confidence) && raw.confidence >= 0 && raw.confidence <= 1) confidence = raw.confidence;
  else if (distribution !== null) confidence = Math.max(...distribution);
  return {
    ...emptyAnswer('score', false, false),
    score,
    distribution,
    interval,
    confidence,
  };
}

export function validateProvidedDecisionAnswer(answer: unknown, question: NormalizedDecisionQuestion): MemoryDecisionAnswer {
  if (!plainRecord(answer)) throw new DecisionModelRequestError('decision-invalid-response', false);
  if (answer.type !== question.spec.type) throw new DecisionModelRequestError('decision-invalid-response', false);
  if (typeof answer.abstain !== 'boolean' || typeof answer.unknown !== 'boolean') {
    throw new DecisionModelRequestError('decision-invalid-response', false);
  }
  if (answer.abstain === true || answer.unknown === true) {
    return emptyAnswer(question.spec.type, true, answer.unknown === true);
  }
  if (question.spec.type === 'noul') {
    if (!finiteNumber(answer.probability) || answer.probability < 0 || answer.probability > 1) {
      throw new DecisionModelRequestError('decision-invalid-response', false);
    }
    return { ...emptyAnswer('noul', false, false), probability: answer.probability, confidence: finiteNumber(answer.confidence) ? answer.confidence : answer.probability };
  }
  if (question.spec.type === 'choice') {
    const criteria = question.spec.criteria;
    if (criteria === undefined || !plainRecord(answer.probabilities)) throw new DecisionModelRequestError('decision-invalid-response', false);
    const probabilities: Record<string, number> = {};
    for (const label of criteria) {
      const value = answer.probabilities[label];
      if (!finiteNumber(value) || value < 0) throw new DecisionModelRequestError('decision-invalid-response', false);
      probabilities[label] = value;
    }
    const sum = Object.values(probabilities).reduce((total, value) => total + value, 0);
    if (!(sum > 0)) throw new DecisionModelRequestError('decision-invalid-response', false);
    for (const label of criteria) probabilities[label] = probabilities[label]! / sum;
    const choice = nonEmpty(answer.choice) && criteria.includes(answer.choice) ? answer.choice : argmaxChoice(probabilities, criteria);
    return { ...emptyAnswer('choice', false, false), choice, probabilities, confidence: finiteNumber(answer.confidence) ? answer.confidence : Math.max(...Object.values(probabilities)) };
  }
  if (!finiteNumber(answer.score)) throw new DecisionModelRequestError('decision-invalid-response', false);
  let distribution: number[] | null = null;
  if (Array.isArray(answer.distribution)) distribution = normalizeDistributionArray(answer.distribution, question.spec.scale === 'ordinal' && question.spec.criteria !== undefined ? question.spec.criteria.length : null);
  else if (question.spec.scale === 'ordinal' && question.spec.criteria !== undefined) {
    const index = Math.min(question.spec.criteria.length - 1, Math.max(0, Math.round(answer.score)));
    distribution = question.spec.criteria.map((_label, position) => (position === index ? 1 : 0));
  }
  let interval: DecisionInterval | null = null;
  if (plainRecord(answer.interval) && finiteNumber(answer.interval.low) && finiteNumber(answer.interval.high) && answer.interval.low <= answer.interval.high) {
    interval = { low: answer.interval.low, high: answer.interval.high };
  }
  return { ...emptyAnswer('score', false, false), score: answer.score, distribution, interval, confidence: finiteNumber(answer.confidence) ? answer.confidence : null };
}

export interface DecisionModelOperationSettings {
  readonly enabled: boolean;
  readonly provider: string;
  readonly model: string;
  readonly endpoint: string;
  readonly timeoutMs: number;
  readonly maxRetries: number;
  readonly maxStateChars: number;
  readonly maxQuestions: number;
  readonly externalInference: boolean;
  readonly offScopes: readonly string[];
}

export function decisionOperationSettings(config: ResolvedMemoryConfig): DecisionModelOperationSettings {
  return {
    enabled: config.decisionModelEnabled,
    provider: config.decisionModelProvider,
    model: normalizeDecisionModel(config.decisionModelModel),
    endpoint: normalizeDecisionEndpoint(config.decisionModelEndpoint),
    timeoutMs: Math.max(1, config.decisionModelTimeoutMs),
    maxRetries: Math.max(0, Math.min(5, config.decisionModelMaxRetries)),
    maxStateChars: Math.max(1, config.decisionModelMaxStateChars),
    maxQuestions: Math.max(1, Math.min(64, config.decisionModelMaxQuestions)),
    externalInference: config.externalInference,
    offScopes: config.externalInferenceOffScopes,
  };
}

export interface SiliconFlowDecisionModelDependencies extends SiliconFlowProviderDependencies {}

/** SiliconFlow SystemOne adapter for closed noul/choice/score questions. Configurable and replaceable. */
export class SiliconFlowDecisionModel implements MemoryDecisionModel {
  readonly id = SYSTEMONE_PROVIDER_NAME;
  readonly external = true;
  private readonly deps: SiliconFlowDecisionModelDependencies;

  constructor(deps: SiliconFlowDecisionModelDependencies) {
    this.deps = deps;
  }

  async judge(request: MemoryDecisionModelRequest): Promise<MemoryDecisionModelResult> {
    const monitor = this.deps.monitor;
    const startedAt = Date.now();
    const settings = decisionOperationSettings(this.deps.getConfig());
    if (!settings.enabled) {
      safeRecord(monitor, { kind: 'decision', outcome: 'skipped', code: 'decision-disabled' });
      throw new DecisionModelRequestError('decision-disabled', false);
    }
    if (!settings.externalInference) {
      safeRecord(monitor, { kind: 'decision', outcome: 'skipped', code: 'decision-external-inference-off' });
      throw new DecisionModelRequestError('decision-external-inference-off', false);
    }
    if (!allowsExternalScope({ externalInference: settings.externalInference, offScopes: settings.offScopes }, request.scopeKeys)) {
      safeRecord(monitor, { kind: 'decision', outcome: 'skipped', code: 'decision-scope-blocked' });
      throw new DecisionModelRequestError('decision-scope-blocked', false);
    }
    if (request === null || typeof request !== 'object') throw new DecisionModelRequestError('decision-invalid-input', false);
    if (signalIsAborted(request.signal)) throw new DecisionModelRequestError('decision-aborted', false);
    let normalizedState: NormalizedDecisionState;
    let questions: readonly NormalizedDecisionQuestion[];
    try {
      normalizedState = normalizeDecisionState(request.state, settings.maxStateChars);
      questions = normalizeDecisionQuestions(request.questions, { defaultKind: request.kind, maxQuestions: settings.maxQuestions });
    } catch (error) {
      if (error instanceof DecisionModelRequestError) {
        safeRecord(monitor, { kind: 'decision', outcome: 'skipped', code: error.code });
      }
      throw error;
    }
    const model = normalizeDecisionModel(request.model ?? settings.model);
    const requestedBudget = request.timeoutMs ?? request.budgetMs;
    const timeoutMs = requestedBudget !== undefined && finiteNumber(requestedBudget) && requestedBudget > 0
      ? Math.max(1, Math.min(settings.timeoutMs, Math.floor(requestedBudget))) : settings.timeoutMs;
    let key: string;
    try {
      key = await resolveSiliconFlowCredential({
        resolveCredential: (ref) => this.deps.resolveCredential(ref),
        failure: decisionFailure,
        credentialErrorCode: 'decision-credential-error',
        noCredentialCode: 'decision-no-credential',
        invalidCredentialCode: 'decision-invalid-credential',
      });
    } catch (error) {
      if (error instanceof DecisionModelRequestError) {
        safeRecord(monitor, { kind: 'decision', outcome: 'skipped', code: error.code });
      }
      throw error;
    }
    const wireQuestions: Record<string, Record<string, unknown>> = {};
    for (const question of questions) {
      wireQuestions[question.key] = {
        type: question.spec.type,
        ...(question.spec.instructions === undefined ? {} : { instructions: question.spec.instructions }),
        ...(question.spec.criteria === undefined ? {} : { criteria: [...question.spec.criteria] }),
      };
    }
    const body = { model, state: normalizedState.state, questions: wireQuestions };
    const url = decisionRequestUrl(settings.endpoint);
    let parsedUsage: DecisionTokenUsage = { inputTokens: null, outputTokens: null, totalTokens: null };
    let reportedModel = model;
    let answers: Record<string, MemoryDecisionAnswer> = {};
    const parse = (payload: unknown): void => {
      if (!plainRecord(payload)) throw new DecisionModelRequestError('decision-invalid-response', false);
      if (!nonEmpty(payload.model) || payload.model.length > 200) throw new DecisionModelRequestError('decision-invalid-response', false);
      if (!plainRecord(payload.answers)) throw new DecisionModelRequestError('decision-invalid-response', false);
      const rawAnswers = payload.answers;
      const expectedKeys = new Set(questions.map((question) => question.key));
      for (const key of Object.keys(rawAnswers)) {
        if (!expectedKeys.has(key)) throw new DecisionModelRequestError('decision-invalid-response', false);
      }
      const parsedAnswers: Record<string, MemoryDecisionAnswer> = {};
      for (const question of questions) {
        if (!(question.key in rawAnswers)) throw new DecisionModelRequestError('decision-invalid-response', false);
        parsedAnswers[question.key] = parseClosedDecisionAnswer(rawAnswers[question.key], question);
      }
      parsedUsage = readDecisionUsage(payload.usage);
      reportedModel = payload.model.trim();
      answers = parsedAnswers;
    };
    try {
      await runExternalRequestWithRetries({
        maxRetries: settings.maxRetries,
        attemptTimeoutMs: timeoutMs,
        totalTimeoutMs: timeoutMs,
        ...(request.signal === undefined ? {} : { signal: request.signal }),
        ...(this.deps.sleep === undefined ? {} : { sleep: this.deps.sleep }),
        failure: decisionFailure,
        abortedCode: 'decision-aborted',
        timeoutCode: 'decision-timeout',
        networkErrorCode: 'decision-network-error',
      }, (attemptTimeoutMs) => performExternalRequest({
        kind: 'decision',
        url,
        apiKey: key,
        body,
        timeoutMs: attemptTimeoutMs,
        ...(request.signal === undefined ? {} : { signal: request.signal }),
        ...(this.deps.fetch === undefined ? {} : { fetch: this.deps.fetch }),
        ...(monitor === undefined ? {} : { monitor }),
        failure: decisionFailure,
        timeoutCode: 'decision-timeout',
        abortedCode: 'decision-aborted',
        networkErrorCode: 'decision-network-error',
        invalidResponseCode: 'decision-invalid-response',
        httpErrorCode: (status) => `decision-http-${status}`,
        timeoutIncludesQueueWait: true,
        rejectOnAbort: true,
        parse: (payload) => { parse(payload); return undefined; },
      }));
    } catch (error) {
      if (error instanceof DecisionModelRequestError) throw error;
      throw new DecisionModelRequestError('decision-network-error', true);
    }
    return {
      answers,
      usage: parsedUsage,
      model: reportedModel,
      provider: SYSTEMONE_PROVIDER_NAME,
      latencyMs: Math.max(0, Date.now() - startedAt),
      ...(request.traceId === undefined ? {} : { traceId: request.traceId }),
    };
  }
}

async function resolveRuntimeCredential(getCredentials: () => HostCredentialService | undefined, ref: string, env: NodeJS.ProcessEnv): Promise<string | undefined> {
  const service = getCredentials();
  if (service !== undefined) {
    if (typeof service.resolve !== 'function') return undefined;
    try {
      const resolved = await service.resolve(ref);
      if (resolved === null || typeof resolved !== 'object') return undefined;
      const value: unknown = resolved.value;
      return typeof value === 'string' && value.length > 0 ? value : undefined;
    } catch {
      return undefined;
    }
  }
  const value = env[ref];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export interface DecisionModelServiceTarget {
  setDecisionModelProvider(provider: MemoryDecisionModel | undefined): Promise<unknown> | unknown;
}

export interface DecisionModelRuntimeDependencies {
  readonly service: DecisionModelServiceTarget;
  readonly getConfig: () => ResolvedMemoryConfig;
  readonly getCredentials: () => HostCredentialService | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly fetch?: ((input: string, init: RequestInit) => Promise<Response>) | undefined;
  readonly sleep?: ((ms: number) => Promise<void>) | undefined;
  readonly monitor?: ExternalInferenceMonitorLike | undefined;
}

/**
 * Serialized host reconciliation for the built-in SystemOne adapter. Availability of the credential is
 * resolved per decision call by the adapter (never cached), so no-credential calls produce a structured
 * fallback run instead of a silent provider disappearance.
 */
export class ExternalDecisionModelRuntime {
  private readonly deps: DecisionModelRuntimeDependencies;
  private pending: Promise<void> = Promise.resolve();
  private disposed = false;

  constructor(deps: DecisionModelRuntimeDependencies) {
    this.deps = deps;
  }

  refresh(): Promise<void> {
    const run = this.pending.then(() => this.apply(), () => this.apply());
    this.pending = run.then(() => undefined, () => undefined);
    return run;
  }

  idle(): Promise<void> {
    return this.pending;
  }

  dispose(): void {
    this.disposed = true;
  }

  private async apply(): Promise<void> {
    if (this.disposed) return;
    const config = this.deps.getConfig();
    if (!config.decisionModelEnabled || config.decisionModelProvider !== SYSTEMONE_PROVIDER_NAME) {
      try { await this.deps.service.setDecisionModelProvider(undefined); } catch { /* provider withdrawal is best effort */ }
      return;
    }
    const env = this.deps.env ?? process.env;
    const provider = new SiliconFlowDecisionModel({
      getConfig: this.deps.getConfig,
      resolveCredential: (ref) => resolveRuntimeCredential(this.deps.getCredentials, ref, env),
      ...(this.deps.fetch === undefined ? {} : { fetch: this.deps.fetch }),
      ...(this.deps.sleep === undefined ? {} : { sleep: this.deps.sleep }),
      ...(this.deps.monitor === undefined ? {} : { monitor: this.deps.monitor }),
    });
    try { await this.deps.service.setDecisionModelProvider(provider); } catch { /* provider install failure is fail-open */ }
  }
}
