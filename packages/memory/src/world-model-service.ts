/** Spec #37 T12 / #49: world rules, preregistered predictions, calibration-gated injection, state cards and derived memory_meta. */
import { MemoryError, type MemoryCaller, type MemoryScope, type MemoryScopeFilter, type MemoryScopeInput } from './contracts.ts';
import type { MemoryLedger } from './ledger.ts';
import { getLedgerDatabase } from './ledger-database.ts';
import { requireCaller, resolveRequestedScope, resolveScopeFilter, scopeKeyOfRow, visibleScopeKeys } from './scope.ts';
import { hashText } from './safety.ts';
import type { ReflectionEpisode, ReflectionRequest, ReflectionTriggerKind } from './reflection-contracts.ts';
import { listPages } from './observations-pages-service.ts';
import {
  MAX_WORLD_PREDICTION_INJECTIONS,
  WORLD_CALIBRATION_POLICY,
  WORLD_MODEL_GENERATOR_VERSION,
  WORLD_MODEL_POLICY_VERSION,
  WORLD_MODEL_RETENTION_POLICY,
  type MemoryMetaEntry,
  type MemoryMetaFilter,
  type WorldCalibrationFilter,
  type WorldCalibrationInterval,
  type WorldCalibrationState,
  type WorldExperimentSignal,
  type WorldExperimentSignalOptions,
  type WorldInjectionQuota,
  type WorldPrediction,
  type WorldPredictionExclusion,
  type WorldPredictionInput,
  type WorldPredictionListFilter,
  type WorldPredictionMode,
  type WorldPredictionOutcome,
  type WorldPredictionProcessOptions,
  type WorldPredictionProcessReport,
  type WorldPredictionSelection,
  type WorldPredictionSelectionOptions,
  type WorldPredictionSettlement,
  type WorldPredictionStatus,
  type WorldReliabilityBin,
  type WorldRule,
  type WorldRuleInput,
  type WorldRuleKind,
  type WorldRuleListFilter,
  type WorldRuleRevisionInput,
  type WorldRuleStatus,
  type WorldRuleTransitionInput,
  type WorldRuleVerificationInput,
  type WorldStateCard,
  type WorldStateCardOptions,
} from './world-model-contracts.ts';

export interface WorldModelHost {
  readonly clock: () => Date;
  readonly config: { readonly reflectionEnabled: boolean; readonly pageStaleAfterMs: number; readonly neverAsk?: boolean };
  newId(prefix: string): string;
  requireLedger(): MemoryLedger;
  requestReflection(input: ReflectionRequest): ReflectionEpisode;
}

const DEFAULT_QUERY_QUESTION = 'world_prediction';
const MAX_DEFAULT_LIMIT = 100;
const MAX_TEXT = 4_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}
function bounded(value: unknown, field: string, maxChars: number): string {
  if (typeof value !== 'string') throw new MemoryError('MEMORY_INVALID_INPUT', field + ' must be a string');
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > maxChars) throw new MemoryError('MEMORY_INVALID_INPUT', field + ' must be a non-empty bounded string');
  return trimmed;
}
function nullableText(value: unknown, field: string, maxChars: number): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new MemoryError('MEMORY_INVALID_INPUT', field + ' must be a string or null');
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > maxChars) throw new MemoryError('MEMORY_INVALID_INPUT', field + ' is too long');
  return trimmed;
}
function stringList(value: unknown, field: string, maxItems = 64, maxChars = 512): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new MemoryError('MEMORY_INVALID_INPUT', field + ' must be an array');
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string') throw new MemoryError('MEMORY_INVALID_INPUT', field + ' entries must be strings');
    const trimmed = entry.trim();
    if (trimmed.length === 0 || trimmed.length > maxChars) throw new MemoryError('MEMORY_INVALID_INPUT', field + ' entries must be non-empty bounded strings');
    if (out.includes(trimmed)) continue;
    out.push(trimmed);
    if (out.length >= maxItems) break;
  }
  return out;
}
function parseJsonArray(value: string | null): string[] {
  if (typeof value !== 'string' || value.length === 0) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === 'string') : [];
  } catch { return []; }
}
function parseJson<T>(value: string | null | undefined, fallback: T): T {
  if (typeof value !== 'string' || value.length === 0) return fallback;
  try { return JSON.parse(value) as T; } catch { return fallback; }
}
function parseIso(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) throw new MemoryError('MEMORY_INVALID_INPUT', field + ' must be an ISO timestamp');
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) throw new MemoryError('MEMORY_INVALID_INPUT', field + ' must be an ISO timestamp');
  return parsed.toISOString();
}
function optionalIso(value: unknown, field: string): string | null {
  if (value === undefined || value === null) return null;
  return parseIso(value, field);
}
function unitProbability(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) throw new MemoryError('MEMORY_INVALID_INPUT', field + ' must be a number in [0,1]');
  return value;
}
function clampLimit(value: unknown, fallback: number, max = 500): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(1, Math.trunc(value)));
}
function defaultScopeFor(caller: MemoryCaller): MemoryScopeInput {
  if (caller.projectId !== undefined && caller.projectId.length > 0) return 'project';
  if (caller.taskId !== undefined && caller.taskId.length > 0) return 'task';
  if (caller.sessionId !== undefined && caller.sessionId.length > 0) return 'session';
  return 'user';
}
function scopeFilterFor(caller: MemoryCaller, requested: WorldRuleListFilter['scope']): Set<string> {
  const visible = visibleScopeKeys(caller);
  if (requested === undefined || requested === null) return new Set(visible);
  const scopes = resolveScopeFilter(requested as MemoryScopeFilter, caller);
  const allowed = new Set<string>();
  for (const scope of scopes) {
    const key = scope.type + ':' + scope.id;
    if (visible.has(key as never)) allowed.add(key);
  }
  return allowed;
}

// =====================================================================================
// world rules
// =====================================================================================

interface WorldRuleRow {
  readonly id: string;
  readonly logical_id: string;
  readonly revision: number;
  readonly supersedes_id: string | null;
  readonly superseded_by_id: string | null;
  readonly scope_type: string;
  readonly scope_id: string;
  readonly task_id: string | null;
  readonly rule_kind: string;
  readonly content: string;
  readonly condition_text: string | null;
  readonly trigger_text: string | null;
  readonly action_text: string | null;
  readonly expected_effect: string | null;
  readonly validation: string | null;
  readonly status: string;
  readonly confidence: number | null;
  readonly valid_from: string | null;
  readonly valid_to: string | null;
  readonly expires_at: string | null;
  readonly evidence_refs_json: string;
  readonly verification_run_ids_json: string;
  readonly reason: string | null;
  readonly policy_version: string;
  readonly generator_version: string;
  readonly sensitivity: string;
  readonly retention_policy: string;
  readonly created_at: string;
  readonly updated_at: string;
}

function rowToRule(row: WorldRuleRow): WorldRule {
  return {
    id: row.id, logicalId: row.logical_id, revision: row.revision,
    supersedesId: row.supersedes_id, supersededById: row.superseded_by_id,
    scope: { type: row.scope_type as MemoryScope['type'], id: row.scope_id },
    taskId: row.task_id, ruleKind: row.rule_kind as WorldRuleKind, content: row.content,
    condition: row.condition_text, trigger: row.trigger_text, action: row.action_text,
    expectedEffect: row.expected_effect, validation: row.validation,
    status: row.status as WorldRuleStatus, confidence: row.confidence,
    validFrom: row.valid_from, validTo: row.valid_to, expiresAt: row.expires_at,
    evidenceRefs: parseJsonArray(row.evidence_refs_json),
    verificationRunIds: parseJsonArray(row.verification_run_ids_json),
    reason: row.reason, recordKind: 'rule', authorityClass: 'world_rule',
    policyVersion: row.policy_version, generatorVersion: row.generator_version,
    sensitivity: row.sensitivity, retentionPolicy: row.retention_policy,
    createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

function readRuleRow(host: WorldModelHost, id: string): WorldRuleRow | undefined {
  if (typeof id !== 'string' || id.length === 0) return undefined;
  const db = getLedgerDatabase(host.requireLedger());
  return db.prepare('SELECT * FROM world_rules WHERE id = ?').get(id) as unknown as WorldRuleRow | undefined;
}

function requireVisibleRule(host: WorldModelHost, id: string, caller: MemoryCaller): WorldRuleRow {
  const row = readRuleRow(host, id);
  if (row === undefined || !visibleScopeKeys(caller).has(scopeKeyOfRow(row) as never)) throw new MemoryError('MEMORY_NOT_FOUND', 'world rule not found');
  return row;
}

export function createWorldRule(host: WorldModelHost, input: WorldRuleInput, caller: MemoryCaller): WorldRule {
  const resolved = requireCaller(caller);
  if (!isRecord(input)) throw new MemoryError('MEMORY_INVALID_INPUT', 'world rule input must be an object');
  const scope = resolveRequestedScope(input.scope ?? defaultScopeFor(resolved), resolved);
  const now = host.clock().toISOString();
  const content = bounded(input.content, 'content', MAX_TEXT);
  const ruleKind: WorldRuleKind = input.ruleKind === undefined ? 'factual' : input.ruleKind;
  if (ruleKind !== 'factual' && ruleKind !== 'procedural') throw new MemoryError('MEMORY_INVALID_INPUT', 'ruleKind must be factual or procedural');
  const confidence = input.confidence === undefined || input.confidence === null ? null : unitProbability(input.confidence, 'confidence');
  const id = host.newId('wrule');
  const validFrom = input.validFrom === undefined ? now : (input.validFrom === null ? null : parseIso(input.validFrom, 'validFrom'));
  const validTo = optionalIso(input.validTo, 'validTo');
  const expiresAt = optionalIso(input.expiresAt, 'expiresAt');
  const status: WorldRuleStatus = input.status === 'candidate' ? 'candidate' : 'hypothesis';
  const evidenceRefs = stringList(input.evidenceRefs, 'evidenceRefs');
  const verificationRunIds = stringList(input.verificationRunIds, 'verificationRunIds');
  const taskId = typeof input.taskId === 'string' && input.taskId.trim().length > 0 ? input.taskId.trim().slice(0, 128) : (resolved.taskId ?? null);
  const db = getLedgerDatabase(host.requireLedger());
  db.prepare(`INSERT INTO world_rules(id, logical_id, revision, supersedes_id, superseded_by_id, scope_type, scope_id, task_id,
    rule_kind, content, condition_text, trigger_text, action_text, expected_effect, validation, status, confidence,
    valid_from, valid_to, expires_at, evidence_refs_json, verification_run_ids_json, reason, policy_version,
    generator_version, sensitivity, retention_policy, created_at, updated_at)
    VALUES (?, ?, 1, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'normal', ?, ?, ?)`).run(
    id, id, scope.type, scope.id, taskId, ruleKind, content,
    nullableText(input.condition, 'condition', 1000), nullableText(input.trigger, 'trigger', 1000),
    nullableText(input.action, 'action', 1000), nullableText(input.expectedEffect, 'expectedEffect', 1000),
    nullableText(input.validation, 'validation', 1000), status, confidence, validFrom, validTo, expiresAt,
    JSON.stringify(evidenceRefs), JSON.stringify(verificationRunIds), nullableText(input.reason, 'reason', 1000),
    WORLD_MODEL_POLICY_VERSION, WORLD_MODEL_GENERATOR_VERSION, WORLD_MODEL_RETENTION_POLICY, now, now,
  );
  return rowToRule(readRuleRow(host, id)!);
}

export function getWorldRule(host: WorldModelHost, id: string, caller: MemoryCaller): WorldRule | undefined {
  const resolved = requireCaller(caller);
  const row = readRuleRow(host, id);
  if (row === undefined || !visibleScopeKeys(resolved).has(scopeKeyOfRow(row) as never)) return undefined;
  return rowToRule(row);
}

export function listWorldRules(host: WorldModelHost, caller: MemoryCaller, filter: WorldRuleListFilter = {}): readonly WorldRule[] {
  const resolved = requireCaller(caller);
  const allowed = scopeFilterFor(resolved, filter.scope);
  if (allowed.size === 0) return [];
  const db = getLedgerDatabase(host.requireLedger());
  const limit = clampLimit(filter.limit, MAX_DEFAULT_LIMIT);
  const rows = db.prepare('SELECT rowid AS _rid, * FROM world_rules ORDER BY rowid DESC').all() as unknown as (WorldRuleRow & { _rid: number })[];
  const out: WorldRule[] = [];
  const seenLogical = new Set<string>();
  for (const row of rows) {
    if (!allowed.has(row.scope_type + ':' + row.scope_id)) continue;
    if (filter.logicalId !== undefined && row.logical_id !== filter.logicalId) continue;
    if (filter.status !== undefined && row.status !== filter.status) continue;
    if (filter.ruleKind !== undefined && row.rule_kind !== filter.ruleKind) continue;
    if (filter.taskId !== undefined && row.task_id !== filter.taskId) continue;
    if (filter.includeHistory !== true) {
      if (seenLogical.has(row.logical_id)) continue;
      seenLogical.add(row.logical_id);
    }
    out.push(rowToRule(row));
    if (out.length >= limit) break;
  }
  return out;
}

export function submitWorldRule(host: WorldModelHost, id: string, caller: MemoryCaller): WorldRule {
  const resolved = requireCaller(caller);
  const row = requireVisibleRule(host, id, resolved);
  if (row.status === 'candidate') return rowToRule(row);
  if (row.status !== 'hypothesis') throw new MemoryError('MEMORY_INVALID_TRANSITION', 'only a hypothesis can be submitted as a candidate');
  const now = host.clock().toISOString();
  getLedgerDatabase(host.requireLedger()).prepare("UPDATE world_rules SET status = 'candidate', updated_at = ? WHERE id = ?").run(now, id);
  return rowToRule(readRuleRow(host, id)!);
}

export function verifyWorldRule(host: WorldModelHost, id: string, input: WorldRuleVerificationInput, caller: MemoryCaller): WorldRule {
  const resolved = requireCaller(caller);
  const row = requireVisibleRule(host, id, resolved);
  if (!isRecord(input) || typeof input.passed !== 'boolean') throw new MemoryError('MEMORY_INVALID_INPUT', 'verification passed must be a boolean');
  if (row.status === 'retired' || row.status === 'superseded' || row.status === 'refuted') {
    throw new MemoryError('MEMORY_INVALID_TRANSITION', 'a terminal world rule revision cannot be re-verified');
  }
  const now = host.clock().toISOString();
  const runIds = [...new Set([...parseJsonArray(row.verification_run_ids_json), ...stringList(input.verificationRunIds, 'verificationRunIds')])];
  const evidence = [...new Set([...parseJsonArray(row.evidence_refs_json), ...stringList(input.evidenceRefs, 'evidenceRefs')])];
  if (input.passed) {
    if (row.validation === null) throw new MemoryError('MEMORY_INVALID_INPUT', 'a world rule needs a validation contract before it can be verified');
    if (runIds.length === 0 && evidence.length === 0) throw new MemoryError('MEMORY_INVALID_INPUT', 'verified world rules require verification runs or evidence');
  }
  const confidence = input.confidence === undefined ? row.confidence : (input.confidence === null ? null : unitProbability(input.confidence, 'confidence'));
  const status: WorldRuleStatus = input.passed ? (row.status === 'active' ? 'active' : 'verified') : 'refuted';
  const validTo = input.passed ? row.valid_to : (row.valid_to ?? now);
  getLedgerDatabase(host.requireLedger()).prepare(`UPDATE world_rules SET status = ?, confidence = ?, valid_to = ?,
    evidence_refs_json = ?, verification_run_ids_json = ?, reason = COALESCE(?, reason), updated_at = ? WHERE id = ?`).run(
    status, confidence, validTo, JSON.stringify(evidence), JSON.stringify(runIds), nullableText(input.reason, 'reason', 1000), now, id);
  return rowToRule(readRuleRow(host, id)!);
}

export function activateWorldRule(host: WorldModelHost, id: string, caller: MemoryCaller): WorldRule {
  const resolved = requireCaller(caller);
  const row = requireVisibleRule(host, id, resolved);
  if (row.status !== 'verified') throw new MemoryError('MEMORY_INVALID_TRANSITION', 'only a verified world rule can be activated');
  const now = host.clock().toISOString();
  getLedgerDatabase(host.requireLedger()).prepare("UPDATE world_rules SET status = 'active', valid_to = NULL, updated_at = ? WHERE id = ?").run(now, id);
  return rowToRule(readRuleRow(host, id)!);
}

function closeWorldRule(host: WorldModelHost, id: string, status: 'retired' | 'refuted', input: WorldRuleTransitionInput, caller: MemoryCaller): WorldRule {
  const resolved = requireCaller(caller);
  const row = requireVisibleRule(host, id, resolved);
  if (row.status === 'retired' || row.status === 'refuted' || row.status === 'superseded') throw new MemoryError('MEMORY_INVALID_TRANSITION', 'world rule is already terminal or superseded');
  const now = host.clock().toISOString();
  const evidence = [...new Set([...parseJsonArray(row.evidence_refs_json), ...stringList(input?.evidenceRefs, 'evidenceRefs')])];
  getLedgerDatabase(host.requireLedger()).prepare(`UPDATE world_rules SET status = ?, valid_to = ?, evidence_refs_json = ?,
    reason = COALESCE(?, reason), updated_at = ? WHERE id = ?`).run(status, row.valid_to ?? now, JSON.stringify(evidence), nullableText(input?.reason, 'reason', 1000), now, id);
  return rowToRule(readRuleRow(host, id)!);
}

export function retireWorldRule(host: WorldModelHost, id: string, input: WorldRuleTransitionInput, caller: MemoryCaller): WorldRule {
  return closeWorldRule(host, id, 'retired', input ?? {}, caller);
}
export function refuteWorldRule(host: WorldModelHost, id: string, input: WorldRuleTransitionInput, caller: MemoryCaller): WorldRule {
  return closeWorldRule(host, id, 'refuted', input ?? {}, caller);
}

export function reviseWorldRule(host: WorldModelHost, id: string, input: WorldRuleRevisionInput, caller: MemoryCaller): WorldRule {
  const resolved = requireCaller(caller);
  const row = requireVisibleRule(host, id, resolved);
  if (!isRecord(input)) throw new MemoryError('MEMORY_INVALID_INPUT', 'world rule revision input must be an object');
  if (row.status === 'retired' || row.status === 'refuted' || row.status === 'superseded') {
    throw new MemoryError('MEMORY_INVALID_TRANSITION', 'retired, refuted or superseded rules cannot be revised');
  }
  const now = host.clock().toISOString();
  const nextContent = input.content === undefined ? row.content : bounded(input.content, 'content', MAX_TEXT);
  const nextKind = input.ruleKind === undefined ? row.rule_kind : input.ruleKind;
  if (nextKind !== 'factual' && nextKind !== 'procedural') throw new MemoryError('MEMORY_INVALID_INPUT', 'ruleKind must be factual or procedural');
  const nextCondition = input.condition === undefined ? row.condition_text : nullableText(input.condition, 'condition', 1000);
  const nextTrigger = input.trigger === undefined ? row.trigger_text : nullableText(input.trigger, 'trigger', 1000);
  const nextAction = input.action === undefined ? row.action_text : nullableText(input.action, 'action', 1000);
  const nextEffect = input.expectedEffect === undefined ? row.expected_effect : nullableText(input.expectedEffect, 'expectedEffect', 1000);
  const nextValidation = input.validation === undefined ? row.validation : nullableText(input.validation, 'validation', 1000);
  const nextConfidence = input.confidence === undefined ? row.confidence : (input.confidence === null ? null : unitProbability(input.confidence, 'confidence'));
  const nextValidFrom = input.validFrom === undefined ? now : (input.validFrom === null ? null : parseIso(input.validFrom, 'validFrom'));
  const nextValidTo = input.validTo === undefined ? null : optionalIso(input.validTo, 'validTo');
  const nextExpiresAt = input.expiresAt === undefined ? row.expires_at : optionalIso(input.expiresAt, 'expiresAt');
  const nextEvidence = input.evidenceRefs === undefined ? parseJsonArray(row.evidence_refs_json) : stringList(input.evidenceRefs, 'evidenceRefs');
  const changed = nextContent !== row.content || nextKind !== row.rule_kind || nextCondition !== row.condition_text
    || nextTrigger !== row.trigger_text || nextAction !== row.action_text || nextEffect !== row.expected_effect
    || nextValidation !== row.validation || nextConfidence !== row.confidence || nextValidTo !== row.valid_to
    || nextExpiresAt !== row.expires_at || JSON.stringify(nextEvidence) !== JSON.stringify(parseJsonArray(row.evidence_refs_json));
  if (!changed) throw new MemoryError('MEMORY_INVALID_INPUT', 'a world rule revision must change at least one field');
  const newId = host.newId('wrule');
  const ledger = host.requireLedger();
  ledger.transaction(() => {
    const db = getLedgerDatabase(ledger);
    db.prepare("UPDATE world_rules SET status = 'superseded', superseded_by_id = ?, valid_to = COALESCE(valid_to, ?), updated_at = ? WHERE id = ?").run(newId, now, now, id);
    db.prepare(`INSERT INTO world_rules(id, logical_id, revision, supersedes_id, superseded_by_id, scope_type, scope_id, task_id,
      rule_kind, content, condition_text, trigger_text, action_text, expected_effect, validation, status, confidence,
      valid_from, valid_to, expires_at, evidence_refs_json, verification_run_ids_json, reason, policy_version,
      generator_version, sensitivity, retention_policy, created_at, updated_at)
      VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'candidate', ?, ?, ?, ?, ?, '[]', ?, ?, ?, ?, ?, ?, ?)`).run(
      newId, row.logical_id, row.revision + 1, id, row.scope_type, row.scope_id, row.task_id, nextKind, nextContent,
      nextCondition, nextTrigger, nextAction, nextEffect, nextValidation, nextConfidence, nextValidFrom, nextValidTo,
      nextExpiresAt, JSON.stringify(nextEvidence), nullableText(input.reason, 'reason', 1000), WORLD_MODEL_POLICY_VERSION,
      WORLD_MODEL_GENERATOR_VERSION, row.sensitivity, row.retention_policy, now, now,
    );
  });
  return rowToRule(readRuleRow(host, newId)!);
}

// =====================================================================================
// world predictions
// =====================================================================================

interface WorldPredictionRow {
  readonly id: string;
  readonly scope_type: string;
  readonly scope_id: string;
  readonly task_id: string | null;
  readonly session_id: string | null;
  readonly mode: string;
  readonly statement: string;
  readonly raw_probability: number;
  readonly calibrated_probability: number | null;
  readonly resolution_rule: string;
  readonly resolver: string;
  readonly resolver_ref: string | null;
  readonly deadline: string;
  readonly validation: string | null;
  readonly question_key: string;
  readonly question_version: string;
  readonly model_version: string;
  readonly rule_refs_json: string;
  readonly hypothesis_refs_json: string;
  readonly state_refs_json: string;
  readonly evidence_refs_json: string;
  readonly independence_key: string | null;
  readonly calibration_split: string;
  readonly status: string;
  readonly outcome: string | null;
  readonly observed_true: number | null;
  readonly brier: number | null;
  readonly raw_brier: number | null;
  readonly observed_at: string | null;
  readonly settled_at: string | null;
  readonly outcome_ref: string | null;
  readonly verification_run_id: string | null;
  readonly intervention_contaminated: number;
  readonly contaminated_reason: string | null;
  readonly policy_version: string;
  readonly generator_version: string;
  readonly created_at: string;
  readonly updated_at: string;
}

function rowToPrediction(row: WorldPredictionRow): WorldPrediction {
  return {
    id: row.id, scope: { type: row.scope_type as MemoryScope['type'], id: row.scope_id },
    taskId: row.task_id, sessionId: row.session_id, mode: row.mode as WorldPredictionMode,
    statement: row.statement, rawProbability: row.raw_probability, calibratedProbability: row.calibrated_probability,
    resolutionRule: row.resolution_rule, resolver: row.resolver, resolverRef: row.resolver_ref, deadline: row.deadline,
    validation: row.validation, questionKey: row.question_key, questionVersion: row.question_version,
    modelVersion: row.model_version, ruleRefs: parseJsonArray(row.rule_refs_json),
    hypothesisRefs: parseJsonArray(row.hypothesis_refs_json), stateRefs: parseJsonArray(row.state_refs_json),
    evidenceRefs: parseJsonArray(row.evidence_refs_json), independenceKey: row.independence_key,
    calibrationSplit: row.calibration_split as WorldPrediction['calibrationSplit'],
    status: row.status as WorldPredictionStatus, outcome: row.outcome as WorldPredictionOutcome | null,
    observedTrue: row.observed_true === null ? null : row.observed_true === 1,
    brier: row.brier, rawBrier: row.raw_brier, observedAt: row.observed_at, settledAt: row.settled_at,
    outcomeRef: row.outcome_ref, verificationRunId: row.verification_run_id,
    interventionContaminated: row.intervention_contaminated === 1, contaminatedReason: row.contaminated_reason,
    recordKind: 'prediction', authorityClass: 'prediction', active: false, isFact: false, isInstruction: false,
    policyVersion: row.policy_version, generatorVersion: row.generator_version,
    createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

function readPredictionRow(host: WorldModelHost, id: string): WorldPredictionRow | undefined {
  if (typeof id !== 'string' || id.length === 0) return undefined;
  return getLedgerDatabase(host.requireLedger()).prepare('SELECT * FROM world_predictions WHERE id = ?').get(id) as unknown as WorldPredictionRow | undefined;
}

const PREREGISTERED_PREDICTION_FIELDS = new Set([
  'rawProbability', 'calibratedProbability', 'resolutionRule', 'resolver', 'resolverRef', 'deadline', 'statement',
  'scope', 'mode', 'validation', 'questionKey', 'questionVersion', 'modelVersion', 'ruleRefs', 'hypothesisRefs',
  'stateRefs', 'evidenceRefs', 'taskId', 'sessionId', 'independenceKey', 'calibrationSplit',
]);
const FORBIDDEN_PREDICTION_INPUT_FIELDS = new Set([
  'id', 'status', 'outcome', 'observedTrue', 'observed_true', 'brier', 'rawBrier', 'settledAt', 'observedAt',
  'outcomeRef', 'verificationRunId', 'interventionContaminated', 'contaminatedReason', 'createdAt', 'updatedAt',
]);

export function registerWorldPrediction(host: WorldModelHost, input: WorldPredictionInput, caller: MemoryCaller): WorldPrediction {
  const resolved = requireCaller(caller);
  if (!isRecord(input)) throw new MemoryError('MEMORY_INVALID_INPUT', 'world prediction input must be an object');
  for (const key of Object.keys(input)) {
    if (FORBIDDEN_PREDICTION_INPUT_FIELDS.has(key)) throw new MemoryError('MEMORY_INVALID_INPUT', 'world prediction pre-registration cannot set ' + key);
  }
  const scope = resolveRequestedScope(input.scope ?? defaultScopeFor(resolved), resolved);
  const now = host.clock().toISOString();
  const mode: WorldPredictionMode = input.mode === undefined ? 'prediction' : input.mode;
  if (mode !== 'prediction' && mode !== 'counterfactual') throw new MemoryError('MEMORY_INVALID_INPUT', 'world prediction mode must be prediction or counterfactual');
  const statement = bounded(input.statement, 'statement', MAX_TEXT);
  const rawProbability = unitProbability(input.rawProbability, 'rawProbability');
  const calibratedProbability = input.calibratedProbability === undefined || input.calibratedProbability === null
    ? null : unitProbability(input.calibratedProbability, 'calibratedProbability');
  const resolutionRule = bounded(input.resolutionRule, 'resolutionRule', MAX_TEXT);
  const resolver = bounded(input.resolver, 'resolver', 200);
  const deadline = parseIso(input.deadline, 'deadline');
  const calibrationSplit = input.calibrationSplit === undefined ? 'calibration' : input.calibrationSplit;
  if (calibrationSplit !== 'fit' && calibrationSplit !== 'calibration' && calibrationSplit !== 'heldout') {
    throw new MemoryError('MEMORY_INVALID_INPUT', 'calibrationSplit must be fit, calibration or heldout');
  }
  const questionKey = input.questionKey === undefined ? DEFAULT_QUERY_QUESTION : bounded(input.questionKey, 'questionKey', 200);
  const questionVersion = input.questionVersion === undefined ? 'v1' : bounded(input.questionVersion, 'questionVersion', 100);
  const modelVersion = input.modelVersion === undefined ? 'v1' : bounded(input.modelVersion, 'modelVersion', 100);
  const id = host.newId('wpredict');
  const taskId = typeof input.taskId === 'string' && input.taskId.trim().length > 0 ? input.taskId.trim().slice(0, 128) : (resolved.taskId ?? null);
  const sessionId = typeof input.sessionId === 'string' && input.sessionId.trim().length > 0 ? input.sessionId.trim().slice(0, 128) : (resolved.sessionId ?? null);
  const resolverRef = nullableText(input.resolverRef, 'resolverRef', 512);
  getLedgerDatabase(host.requireLedger()).prepare(`INSERT INTO world_predictions(id, scope_type, scope_id, task_id, session_id,
    mode, statement, raw_probability, calibrated_probability, resolution_rule, resolver, resolver_ref, deadline, validation,
    question_key, question_version, model_version, rule_refs_json, hypothesis_refs_json, state_refs_json, evidence_refs_json,
    independence_key, calibration_split, status, outcome, observed_true, brier, raw_brier, observed_at, settled_at,
    outcome_ref, verification_run_id, intervention_contaminated, contaminated_reason, policy_version, generator_version,
    created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', NULL, NULL,
    NULL, NULL, NULL, NULL, NULL, NULL, 0, NULL, ?, ?, ?, ?)`).run(
    id, scope.type, scope.id, taskId, sessionId, mode, statement, rawProbability, calibratedProbability,
    resolutionRule, resolver, resolverRef, deadline, nullableText(input.validation, 'validation', 1000),
    questionKey, questionVersion, modelVersion, JSON.stringify(stringList(input.ruleRefs, 'ruleRefs')),
    JSON.stringify(stringList(input.hypothesisRefs, 'hypothesisRefs')), JSON.stringify(stringList(input.stateRefs, 'stateRefs')),
    JSON.stringify(stringList(input.evidenceRefs, 'evidenceRefs')), nullableText(input.independenceKey, 'independenceKey', 200),
    calibrationSplit, WORLD_MODEL_POLICY_VERSION, WORLD_MODEL_GENERATOR_VERSION, now, now,
  );
  rebuildWorldCalibrationStates(host);
  return rowToPrediction(readPredictionRow(host, id)!);
}

function requireVisiblePredictionRow(host: WorldModelHost, id: string, caller?: MemoryCaller): WorldPredictionRow {
  const row = readPredictionRow(host, id);
  if (row === undefined) throw new MemoryError('MEMORY_NOT_FOUND', 'world prediction not found');
  if (caller !== undefined && !visibleScopeKeys(requireCaller(caller)).has(scopeKeyOfRow(row) as never)) throw new MemoryError('MEMORY_NOT_FOUND', 'world prediction not found');
  return row;
}

export function getWorldPrediction(host: WorldModelHost, id: string, caller: MemoryCaller): WorldPrediction | undefined {
  const resolved = requireCaller(caller);
  const row = readPredictionRow(host, id);
  if (row === undefined || !visibleScopeKeys(resolved).has(scopeKeyOfRow(row) as never)) return undefined;
  return rowToPrediction(row);
}

function predictionAllowedScopes(caller: MemoryCaller, requested: WorldPredictionListFilter['scope']): Set<string> {
  return scopeFilterFor(caller, requested as never);
}

export function listWorldPredictions(host: WorldModelHost, caller: MemoryCaller, filter: WorldPredictionListFilter = {}): readonly WorldPrediction[] {
  const resolved = requireCaller(caller);
  const allowed = predictionAllowedScopes(resolved, filter.scope);
  if (allowed.size === 0) return [];
  const db = getLedgerDatabase(host.requireLedger());
  const limit = clampLimit(filter.limit, MAX_DEFAULT_LIMIT);
  const rows = db.prepare('SELECT * FROM world_predictions ORDER BY rowid DESC').all() as unknown as WorldPredictionRow[];
  const out: WorldPrediction[] = [];
  for (const row of rows) {
    if (!allowed.has(row.scope_type + ':' + row.scope_id)) continue;
    if (filter.status !== undefined) {
      const statuses = Array.isArray(filter.status) ? filter.status : [filter.status];
      if (!statuses.includes(row.status as WorldPredictionStatus)) continue;
    }
    if (filter.mode !== undefined && row.mode !== filter.mode) continue;
    if (filter.taskId !== undefined && row.task_id !== filter.taskId) continue;
    if (filter.questionKey !== undefined && row.question_key !== filter.questionKey) continue;
    if (filter.questionVersion !== undefined && row.question_version !== filter.questionVersion) continue;
    if (filter.modelVersion !== undefined && row.model_version !== filter.modelVersion) continue;
    out.push(rowToPrediction(row));
    if (out.length >= limit) break;
  }
  return out;
}

function schedulePredictionReflection(host: WorldModelHost, prediction: WorldPrediction, trigger: ReflectionTriggerKind): void {
  try {
    if (host.config.reflectionEnabled !== true) return;
    const triggerRef = 'world_prediction:' + prediction.id + ':' + (prediction.outcome ?? 'expired');
    host.requestReflection({
      trigger, triggerRef, scope: prediction.scope,
      ...(prediction.taskId === null ? {} : { taskId: prediction.taskId }),
      ...(prediction.sessionId === null ? {} : { sessionId: prediction.sessionId }),
      observed: 'world prediction ' + prediction.id + ' outcome=' + (prediction.outcome ?? 'expired'),
      outcomeRefs: [prediction.id],
    });
  } catch { /* reflection scheduling is fail-open and never blocks settlement */ }
}

export function settleWorldPrediction(host: WorldModelHost, id: string, input: WorldPredictionSettlement, caller?: MemoryCaller): WorldPrediction {
  if (!isRecord(input) || typeof input.observedTrue !== 'boolean') throw new MemoryError('MEMORY_INVALID_INPUT', 'settlement observedTrue must be a boolean');
  for (const key of Object.keys(input)) {
    if (PREREGISTERED_PREDICTION_FIELDS.has(key)) throw new MemoryError('MEMORY_INVALID_INPUT', 'world prediction pre-registered field ' + key + ' is immutable after registration');
  }
  const row = requireVisiblePredictionRow(host, id, caller);
  if (row.status !== 'open') throw new MemoryError('MEMORY_INVALID_TRANSITION', 'only an open world prediction can be settled');
  const now = host.clock().toISOString();
  const observedAt = input.observedAt === undefined ? now : parseIso(input.observedAt, 'observedAt');
  const y = input.observedTrue ? 1 : 0;
  const usedP = row.calibrated_probability === null ? row.raw_probability : row.calibrated_probability;
  const brier = (usedP - y) * (usedP - y);
  const rawBrier = (row.raw_probability - y) * (row.raw_probability - y);
  const outcome: WorldPredictionOutcome = input.observedTrue ? 'observed_true' : 'observed_false';
  const contaminated = input.interventionContaminated === true ? 1 : 0;
  getLedgerDatabase(host.requireLedger()).prepare(`UPDATE world_predictions SET status = ?, outcome = ?, observed_true = ?,
    brier = ?, raw_brier = ?, observed_at = ?, settled_at = ?, outcome_ref = ?, verification_run_id = ?,
    intervention_contaminated = CASE WHEN ? = 1 THEN 1 ELSE intervention_contaminated END,
    contaminated_reason = COALESCE(?, contaminated_reason), updated_at = ? WHERE id = ? AND status = 'open'`).run(
    outcome, outcome, y, brier, rawBrier, observedAt, now,
    nullableText(input.outcomeRef, 'outcomeRef', 512), nullableText(input.verificationRunId, 'verificationRunId', 512),
    contaminated, nullableText(input.contaminatedReason, 'contaminatedReason', 500), now, id,
  );
  rebuildWorldCalibrationStates(host);
  rebuildMemoryMeta(host);
  const settled = rowToPrediction(readPredictionRow(host, id)!);
  schedulePredictionReflection(host, settled, input.observedTrue ? 'prediction_settled' : 'prediction_refuted');
  return settled;
}

export function markWorldPredictionContaminated(
  host: WorldModelHost, id: string, input: { readonly interventionContaminated?: boolean | undefined; readonly contaminatedReason?: string | null | undefined }, caller?: MemoryCaller,
): WorldPrediction {
  if (!isRecord(input)) throw new MemoryError('MEMORY_INVALID_INPUT', 'contamination input must be an object');
  requireVisiblePredictionRow(host, id, caller);
  const contaminated = input.interventionContaminated !== false;
  const now = host.clock().toISOString();
  getLedgerDatabase(host.requireLedger()).prepare('UPDATE world_predictions SET intervention_contaminated = ?, contaminated_reason = ?, updated_at = ? WHERE id = ?').run(
    contaminated ? 1 : 0, nullableText(input.contaminatedReason, 'contaminatedReason', 500), now, id);
  rebuildWorldCalibrationStates(host);
  rebuildMemoryMeta(host);
  return rowToPrediction(readPredictionRow(host, id)!);
}

function markUnscorable(host: WorldModelHost, row: WorldPredictionRow, now: string, input: { outcomeRef?: string | undefined; verificationRunId?: string | undefined }): WorldPrediction {
  getLedgerDatabase(host.requireLedger()).prepare(`UPDATE world_predictions SET status = 'unscorable', outcome = 'unscorable',
    observed_true = NULL, brier = NULL, raw_brier = NULL, settled_at = ?, outcome_ref = COALESCE(?, outcome_ref),
    verification_run_id = COALESCE(?, verification_run_id), updated_at = ? WHERE id = ? AND status = 'open'`).run(
    now, nullableText(input.outcomeRef, 'outcomeRef', 512), nullableText(input.verificationRunId, 'verificationRunId', 512), now, row.id);
  return rowToPrediction(readPredictionRow(host, row.id)!);
}

interface VerificationRunLite { readonly id: string; readonly task_id: string | null; readonly scope_type: string; readonly scope_id: string; readonly contract_id: string | null; readonly passed: number | null }
interface TaskOutcomeLite { readonly id: string; readonly task_id: string; readonly session_id: string | null; readonly scope_type: string; readonly scope_id: string; readonly outcome_class: string }

const VERIFICATION_RESOLVERS = new Set(['verification', 'verification_run', 'host_verification', 'verification_pass']);
const OUTCOME_RESOLVERS = new Set(['task_outcome', 'outcome', 'task_result']);

/** Automatic settlement from an outcome/verification plus deadline expiry. Never touches preregistered fields. */
export function processWorldPredictions(host: WorldModelHost, options: WorldPredictionProcessOptions = {}): WorldPredictionProcessReport {
  const now = options.now ?? host.clock();
  if (Number.isNaN(now.getTime())) throw new MemoryError('MEMORY_INVALID_INPUT', 'process now must be a valid date');
  const nowIso = now.toISOString();
  const db = getLedgerDatabase(host.requireLedger());
  const limit = clampLimit(options.limit, MAX_DEFAULT_LIMIT);
  const expired: WorldPrediction[] = [];
  const settled: WorldPrediction[] = [];
  const unscorable: WorldPrediction[] = [];
  const skipped: string[] = [];
  const openRows = db.prepare("SELECT * FROM world_predictions WHERE status = 'open' ORDER BY deadline ASC, rowid ASC").all() as unknown as WorldPredictionRow[];
  let changed = false;
  for (const row of openRows) {
    if (expired.length >= limit) break;
    if (row.deadline <= nowIso) {
      db.prepare("UPDATE world_predictions SET status = 'expired', outcome = 'expired', settled_at = ?, updated_at = ? WHERE id = ? AND status = 'open'").run(nowIso, nowIso, row.id);
      const fresh = rowToPrediction(readPredictionRow(host, row.id)!);
      expired.push(fresh);
      changed = true;
      schedulePredictionReflection(host, fresh, 'prediction_expired');
    }
  }
  const settleMatched = (candidates: readonly WorldPredictionRow[], observed: boolean | null, refs: { outcomeRef?: string | undefined; verificationRunId?: string | undefined }): void => {
    for (const row of candidates) {
      if (observed === null) {
        const fresh = markUnscorable(host, row, nowIso, refs);
        unscorable.push(fresh);
        changed = true;
        continue;
      }
      try {
        const fresh = settleWorldPrediction(host, row.id, { observedTrue: observed, ...refs });
        settled.push(fresh);
        changed = true;
      } catch (error) {
        skipped.push(row.id + ':' + (error instanceof MemoryError ? error.code : 'error'));
      }
    }
  };
  if (options.verificationRunId !== undefined) {
    const run = db.prepare('SELECT id, task_id, scope_type, scope_id, contract_id, passed FROM verification_runs WHERE id = ?').get(options.verificationRunId) as unknown as VerificationRunLite | undefined;
    if (run === undefined) skipped.push('verification_run_not_found');
    else {
      const observed = run.passed === null ? null : run.passed === 1;
      const candidates = (db.prepare("SELECT * FROM world_predictions WHERE status = 'open' ORDER BY rowid ASC").all() as unknown as WorldPredictionRow[])
        .filter((row) => row.scope_type === run.scope_type && row.scope_id === run.scope_id)
        .filter((row) => VERIFICATION_RESOLVERS.has(row.resolver) || row.resolver === 'verification:' + run.id)
        .filter((row) => row.resolver_ref === null || row.resolver_ref === run.id || row.resolver_ref === run.contract_id || row.resolver_ref === run.task_id);
      settleMatched(candidates, observed, { verificationRunId: run.id });
    }
  }
  if (options.taskOutcomeId !== undefined) {
    const outcome = db.prepare('SELECT id, task_id, session_id, scope_type, scope_id, outcome_class FROM task_outcomes WHERE id = ?').get(options.taskOutcomeId) as unknown as TaskOutcomeLite | undefined;
    if (outcome === undefined) skipped.push('task_outcome_not_found');
    else {
      const observed = outcome.outcome_class === 'verified_success' ? true : outcome.outcome_class === 'failed' ? false : null;
      const candidates = (db.prepare("SELECT * FROM world_predictions WHERE status = 'open' ORDER BY rowid ASC").all() as unknown as WorldPredictionRow[])
        .filter((row) => row.scope_type === outcome.scope_type && row.scope_id === outcome.scope_id)
        .filter((row) => OUTCOME_RESOLVERS.has(row.resolver) || row.resolver === 'outcome:' + outcome.id)
        .filter((row) => row.resolver_ref === null || row.resolver_ref === outcome.id || row.resolver_ref === outcome.task_id);
      settleMatched(candidates, observed, { outcomeRef: outcome.id });
    }
  }
  if (changed) { rebuildWorldCalibrationStates(host); rebuildMemoryMeta(host); }
  return { expired, settled, unscorable, skipped };
}

// =====================================================================================
// prediction calibration_state (derived, rebuildable from world_predictions)
// =====================================================================================

interface WorldCalibrationRow {
  readonly id: string;
  readonly bucket_key: string;
  readonly question_key: string;
  readonly question_version: string;
  readonly model_version: string;
  readonly scope_type: string;
  readonly scope_id: string;
  readonly status: string;
  readonly n: number;
  readonly n_tasks: number;
  readonly n_eff: number;
  readonly supported: number;
  readonly refuted: number;
  readonly brier: number | null;
  readonly raw_brier: number | null;
  readonly shrunk_brier: number | null;
  readonly shrink_weight: number | null;
  readonly base_rate: number | null;
  readonly base_rate_brier: number | null;
  readonly brier_skill_score: number | null;
  readonly proper_score: string;
  readonly proper_score_value: number | null;
  readonly ece: number | null;
  readonly reliability_bins_json: string;
  readonly ci_json: string | null;
  readonly coverage: number;
  readonly contaminated_excluded: number;
  readonly invalidated: number;
  readonly invalidation_reason: string | null;
  readonly min_samples: number;
  readonly min_tasks: number;
  readonly min_n_eff: number;
  readonly max_ece: number;
  readonly min_brier_skill: number;
  readonly gate_eligible: number;
  readonly gate_reason: string;
  readonly policy_version: string;
  readonly created_at: string;
  readonly updated_at: string;
}

function rowToCalibration(row: WorldCalibrationRow): WorldCalibrationState {
  return {
    id: row.id, questionKey: row.question_key, questionVersion: row.question_version, modelVersion: row.model_version,
    scope: { type: row.scope_type as MemoryScope['type'], id: row.scope_id },
    status: row.status as WorldCalibrationState['status'], n: row.n, nTasks: row.n_tasks, nEff: row.n_eff,
    supported: row.supported, refuted: row.refuted, brier: row.brier, rawBrier: row.raw_brier,
    shrunkBrier: row.shrunk_brier, shrinkWeight: row.shrink_weight, baseRate: row.base_rate,
    baseRateBrier: row.base_rate_brier, brierSkillScore: row.brier_skill_score, properScore: 'brier',
    properScoreValue: row.proper_score_value, ece: row.ece,
    reliabilityBins: parseJson<readonly WorldReliabilityBin[]>(row.reliability_bins_json, []),
    ci: parseJson<WorldCalibrationInterval | null>(row.ci_json, null),
    coverage: row.coverage, contaminatedExcluded: row.contaminated_excluded, invalidated: row.invalidated === 1,
    invalidationReason: row.invalidation_reason, minSamples: row.min_samples, minTasks: row.min_tasks,
    minNEff: row.min_n_eff, maxEce: row.max_ece, minBrierSkill: row.min_brier_skill,
    gateEligible: row.gate_eligible === 1, gateReason: row.gate_reason,
    derived: true, policyVersion: row.policy_version, createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function quantile(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) return 0;
  if (sorted.length === 1) return sorted[0]!;
  const position = (sorted.length - 1) * q;
  const low = Math.floor(position);
  const high = Math.ceil(position);
  if (low === high) return sorted[low]!;
  return sorted[low]! + (sorted[high]! - sorted[low]!) * (position - low);
}

function cleanSample(row: WorldPredictionRow): boolean {
  return (row.outcome === 'observed_true' || row.outcome === 'observed_false')
    && row.observed_true !== null && row.brier !== null && row.intervention_contaminated === 0;
}

function bucketKeyOf(row: WorldPredictionRow): string {
  return JSON.stringify([row.question_key, row.question_version, row.model_version, row.scope_type, row.scope_id]);
}

function versionTuple(row: WorldPredictionRow): string {
  return JSON.stringify([row.question_version, row.model_version]);
}

/** Rebuild the derived prediction calibration_state cache from authoritative world_predictions rows. */
export function rebuildWorldCalibrationStates(host: WorldModelHost): readonly WorldCalibrationState[] {
  const db = getLedgerDatabase(host.requireLedger());
  const now = host.clock().toISOString();
  const policy = WORLD_CALIBRATION_POLICY;
  const rows = db.prepare('SELECT rowid AS _rid, * FROM world_predictions ORDER BY rowid ASC').all() as unknown as (WorldPredictionRow & { _rid: number })[];
  const latestVersion = new Map<string, string>();
  for (const row of rows) {
    const group = row.question_key + '|' + row.scope_type + '|' + row.scope_id;
    latestVersion.set(group, versionTuple(row));
  }
  const buckets = new Map<string, WorldPredictionRow[]>();
  for (const row of rows) {
    const key = bucketKeyOf(row);
    const entry = buckets.get(key);
    if (entry === undefined) buckets.set(key, [row]); else entry.push(row);
  }
  // Global pooled Brier (clean rows only) is the shrinkage prior for small buckets.
  const allClean = rows.filter(cleanSample);
  const globalBrier = allClean.length === 0 ? null : allClean.reduce((sum, row) => sum + (row.brier ?? 0), 0) / allClean.length;
  const existing = new Map<string, WorldCalibrationRow>();
  for (const row of db.prepare('SELECT * FROM world_calibration_state').all() as unknown as WorldCalibrationRow[]) existing.set(row.id, row);
  const states: WorldCalibrationState[] = [];
  for (const [key, bucketRows] of buckets) {
    const first = bucketRows[0]!;
    const id = 'wcal_' + hashText(key).slice(0, 32);
    const trialMap = new Map<string, WorldPredictionRow>();
    for (const row of bucketRows) {
      if (!cleanSample(row)) continue;
      const taskKey = row.task_id ?? row.outcome_ref ?? row.id;
      const trialKey = taskKey + '|' + (row.independence_key ?? row.id);
      if (trialMap.has(trialKey)) continue;
      trialMap.set(trialKey, row);
    }
    const trials = [...trialMap.values()];
    const n = trials.length;
    const supported = trials.filter((row) => row.observed_true === 1).length;
    const refuted = n - supported;
    const taskIds = new Set(trials.map((row) => row.task_id ?? row.outcome_ref ?? row.id));
    const nTasks = taskIds.size;
    const nEff = n;
    const brier = n === 0 ? null : trials.reduce((sum, row) => sum + (row.brier ?? 0), 0) / n;
    const rawBrier = n === 0 ? null : trials.reduce((sum, row) => sum + (row.raw_brier ?? 0), 0) / n;
    const baseRate = n === 0 ? null : supported / n;
    const baseRateBrier = baseRate === null ? null : baseRate * (1 - baseRate);
    const brierSkillScore = brier === null || baseRateBrier === null || baseRateBrier <= 0 ? null : 1 - brier / baseRateBrier;
    // Expected calibration error (diagnostic only; bins of 0.1) over the deduped clean trials.
    let ece = 0;
    const reliabilityBins: WorldReliabilityBin[] = [];
    for (let bin = 0; bin < policy.bins; bin += 1) {
      const low = bin / policy.bins;
      const high = (bin + 1) / policy.bins;
      const inBin = trials.filter((row) => {
        const p = row.calibrated_probability ?? row.raw_probability;
        const index = Math.min(policy.bins - 1, Math.max(0, Math.floor(p * policy.bins)));
        return index === bin;
      });
      if (inBin.length === 0) {
        reliabilityBins.push({ low, high, n: 0, meanProbability: null, observedRate: null, absGap: null });
        continue;
      }
      const meanProbability = inBin.reduce((sum, row) => sum + (row.calibrated_probability ?? row.raw_probability), 0) / inBin.length;
      const observedRate = inBin.reduce((sum, row) => sum + (row.observed_true === 1 ? 1 : 0), 0) / inBin.length;
      const absGap = Math.abs(meanProbability - observedRate);
      ece += (inBin.length / n) * absGap;
      reliabilityBins.push({ low, high, n: inBin.length, meanProbability, observedRate, absGap });
    }
    // Deterministic cluster bootstrap by task id for the Brier CI.
    let ci: WorldCalibrationInterval | null = null;
    if (n > 0) {
      const clusters = new Map<string, number[]>();
      for (const row of trials) {
        const taskKey = row.task_id ?? row.outcome_ref ?? row.id;
        const list = clusters.get(taskKey);
        if (list === undefined) clusters.set(taskKey, [row.brier ?? 0]); else list.push(row.brier ?? 0);
      }
      const clusterMeans = [...clusters.values()].map((values) => values.reduce((sum, value) => sum + value, 0) / values.length);
      const rng = mulberry32(policy.bootstrapSeed);
      const replicateMeans: number[] = [];
      for (let replicate = 0; replicate < policy.bootstrapReplicates; replicate += 1) {
        let total = 0;
        for (let pick = 0; pick < clusterMeans.length; pick += 1) {
          const index = Math.floor(rng() * clusterMeans.length);
          total += clusterMeans[Math.min(clusterMeans.length - 1, index)]!;
        }
        replicateMeans.push(total / Math.max(1, clusterMeans.length));
      }
      replicateMeans.sort((a, b) => a - b);
      ci = { low: quantile(replicateMeans, 0.025), high: quantile(replicateMeans, 0.975), level: 0.95, method: 'cluster_bootstrap_task' };
    }
    const settledRows = bucketRows.filter((row) => row.outcome !== null);
    const cleanRawCount = bucketRows.filter(cleanSample).length;
    const coverage = settledRows.length === 0 ? 0 : cleanRawCount / settledRows.length;
    const contaminatedExcluded = bucketRows.filter((row) => row.intervention_contaminated === 1).length;
    const group = first.question_key + '|' + first.scope_type + '|' + first.scope_id;
    const invalidated = latestVersion.get(group) !== versionTuple(first);
    const shrunkBrier = brier === null ? null : globalBrier === null ? brier : (n * brier + policy.shrinkPrior * globalBrier) / (n + policy.shrinkPrior);
    const shrinkWeight = n === 0 ? null : n / (n + policy.shrinkPrior);
    let gateEligible = false;
    let gateReason: string;
    if (invalidated) gateReason = 'calibration-invalidated';
    else if (n === 0) gateReason = 'insufficient-samples';
    else if (n < policy.minSamples || nTasks < policy.minTasks || nEff < policy.minNEff) gateReason = 'insufficient-samples';
    else if (ece > policy.maxEce) gateReason = 'ece-above-threshold';
    else if (brierSkillScore === null || brierSkillScore <= policy.minBrierSkill) gateReason = 'not-better-than-base-rate';
    else if (brier === null) gateReason = 'missing-proper-score';
    else { gateEligible = true; gateReason = 'calibrated'; }
    const status: WorldCalibrationState['status'] = invalidated ? 'invalidated' : gateEligible ? 'calibrated' : n === 0 ? 'insufficient' : 'unqualified';
    states.push({
      id, questionKey: first.question_key, questionVersion: first.question_version, modelVersion: first.model_version,
      scope: { type: first.scope_type as MemoryScope['type'], id: first.scope_id }, status,
      n, nTasks, nEff, supported, refuted, brier, rawBrier, shrunkBrier, shrinkWeight, baseRate, baseRateBrier,
      brierSkillScore, properScore: 'brier', properScoreValue: brier, ece: n === 0 ? null : ece,
      reliabilityBins, ci, coverage, contaminatedExcluded, invalidated,
      invalidationReason: invalidated ? 'question-model-version-changed' : null,
      minSamples: policy.minSamples, minTasks: policy.minTasks, minNEff: policy.minNEff,
      maxEce: policy.maxEce, minBrierSkill: policy.minBrierSkill,
      gateEligible, gateReason, derived: true, policyVersion: WORLD_MODEL_POLICY_VERSION,
      createdAt: existing.get(id)?.created_at ?? now, updatedAt: now,
    });
  }
  const ledger = host.requireLedger();
  ledger.transaction(() => {
    db.prepare('DELETE FROM world_calibration_state').run();
    for (const state of states) {
      db.prepare(`INSERT INTO world_calibration_state(id, bucket_key, question_key, question_version, model_version,
        scope_type, scope_id, status, n, n_tasks, n_eff, supported, refuted, brier, raw_brier, shrunk_brier, shrink_weight,
        base_rate, base_rate_brier, brier_skill_score, proper_score, proper_score_value, ece, reliability_bins_json,
        ci_json, coverage, contaminated_excluded, invalidated, invalidation_reason, min_samples, min_tasks, min_n_eff,
        max_ece, min_brier_skill, gate_eligible, gate_reason, policy_version, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        state.id, hashText(JSON.stringify([state.questionKey, state.questionVersion, state.modelVersion, state.scope.type, state.scope.id])),
        state.questionKey, state.questionVersion, state.modelVersion, state.scope.type, state.scope.id, state.status,
        state.n, state.nTasks, state.nEff, state.supported, state.refuted, state.brier, state.rawBrier, state.shrunkBrier,
        state.shrinkWeight, state.baseRate, state.baseRateBrier, state.brierSkillScore, state.properScore,
        state.properScoreValue, state.ece, JSON.stringify(state.reliabilityBins), JSON.stringify(state.ci), state.coverage,
        state.contaminatedExcluded, state.invalidated ? 1 : 0, state.invalidationReason, state.minSamples, state.minTasks,
        state.minNEff, state.maxEce, state.minBrierSkill, state.gateEligible ? 1 : 0, state.gateReason,
        state.policyVersion, state.createdAt, state.updatedAt,
      );
    }
  });
  return states;
}

export function listWorldCalibrationStates(host: WorldModelHost, filter: WorldCalibrationFilter = {}): readonly WorldCalibrationState[] {
  const db = getLedgerDatabase(host.requireLedger());
  const limit = clampLimit(filter.limit, 500);
  const rows = db.prepare('SELECT * FROM world_calibration_state ORDER BY rowid ASC').all() as unknown as WorldCalibrationRow[];
  const out: WorldCalibrationState[] = [];
  for (const row of rows) {
    if (filter.questionKey !== undefined && row.question_key !== filter.questionKey) continue;
    if (filter.questionVersion !== undefined && row.question_version !== filter.questionVersion) continue;
    if (filter.modelVersion !== undefined && row.model_version !== filter.modelVersion) continue;
    if (filter.scope !== undefined && (row.scope_type !== filter.scope.type || row.scope_id !== filter.scope.id)) continue;
    if (filter.status !== undefined && row.status !== filter.status) continue;
    if (filter.gateEligible !== undefined && (row.gate_eligible === 1) !== filter.gateEligible) continue;
    out.push(rowToCalibration(row));
    if (out.length >= limit) break;
  }
  return out;
}

export function getWorldCalibrationState(host: WorldModelHost, filter: WorldCalibrationFilter): WorldCalibrationState | undefined {
  if (!isRecord(filter)) throw new MemoryError('MEMORY_INVALID_INPUT', 'world calibration filter is required');
  return listWorldCalibrationStates(host, { ...filter, limit: 1 })[0];
}

// =====================================================================================
// calibration-gated prediction injection + autonomyScale quota
// =====================================================================================

const STOPWORD_TOKENS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'will', 'are', 'was', 'were', 'has', 'have', 'had',
  'not', 'but', 'can', 'may', 'might', 'would', 'should', 'could', 'its', 'their', 'they', 'them', 'then', 'than',
  'when', 'where', 'what', 'which', 'who', 'how', 'why', 'all', 'any', 'one', 'two', 'about', 'after', 'before',
]);

function tokenize(text: string): Set<string> {
  const tokens = text.toLowerCase().match(/[a-z0-9_]+|[\u4e00-\u9fff]{1,}/gu) ?? [];
  return new Set(tokens.filter((token) => token.length >= 2 && !STOPWORD_TOKENS.has(token)));
}

interface AutonomyLite { readonly autonomyScale: number; readonly effectiveAutonomyScale: number; readonly suspended: boolean }

function autonomyStateForScope(host: WorldModelHost, scope: MemoryScope, source = 'prediction'): AutonomyLite {
  try {
    const db = getLedgerDatabase(host.requireLedger());
    const read = (id: string, key: string): Record<string, unknown> | undefined => db.prepare('SELECT autonomy_scale, suspended FROM promotion_autonomy_state WHERE scope_type = ? AND scope_id = ? AND source = ?').get(scope.type, id, key) as unknown as Record<string, unknown> | undefined;
    const row = read(scope.id, source) ?? (source === '*' ? undefined : read(scope.id, '*')) ?? read('*', source) ?? read('*', '*');
    if (row === undefined) return { autonomyScale: 1, effectiveAutonomyScale: 1, suspended: false };
    const suspended = Number(row.suspended) === 1;
    const autonomyScale = typeof row.autonomy_scale === 'number' && Number.isFinite(row.autonomy_scale) ? row.autonomy_scale : 1;
    return { autonomyScale, effectiveAutonomyScale: suspended ? 0 : autonomyScale, suspended };
  } catch { return { autonomyScale: 1, effectiveAutonomyScale: 1, suspended: false }; }
}

export function getWorldInjectionQuota(host: WorldModelHost, scopeInput: MemoryScope | MemoryScopeInput, sourceInput?: string): WorldInjectionQuota {
  const scope = typeof scopeInput === 'string' ? { type: scopeInput, id: '*' } : { type: (scopeInput as MemoryScope).type, id: (scopeInput as MemoryScope).id };
  if (scope.id === undefined) scope.id = '*';
  const source = typeof sourceInput === 'string' && sourceInput.trim().length > 0 ? sourceInput.trim() : 'prediction';
  const state = autonomyStateForScope(host, scope as MemoryScope, source);
  const controlHost = host as unknown as { isMemoryControlPaused?: (kind: string, scope: MemoryScope) => boolean };
  const controlPaused = controlHost.isMemoryControlPaused?.('prediction', scope as MemoryScope) === true;
  const effectiveScale = controlPaused ? 0 : state.effectiveAutonomyScale;
  const quota = state.suspended || effectiveScale <= 0
    ? 0 : Math.min(MAX_WORLD_PREDICTION_INJECTIONS, Math.floor(MAX_WORLD_PREDICTION_INJECTIONS * effectiveScale + 1e-9));
  return { scope: scope as MemoryScope, source, autonomyScale: state.autonomyScale, effectiveAutonomyScale: effectiveScale, suspended: state.suspended || controlPaused, maxPredictions: MAX_WORLD_PREDICTION_INJECTIONS, quota };
}

function primaryScopeFor(caller: MemoryCaller): MemoryScope {
  if (caller.taskId !== undefined && caller.taskId.length > 0) return { type: 'task', id: caller.taskId };
  if (caller.projectId !== undefined && caller.projectId.length > 0) return { type: 'project', id: caller.projectId };
  if (caller.sessionId !== undefined && caller.sessionId.length > 0) return { type: 'session', id: caller.sessionId };
  return { type: 'user', id: caller.userId };
}

export function selectInjectableWorldPredictions(host: WorldModelHost, caller: MemoryCaller, options: WorldPredictionSelectionOptions = {}): WorldPredictionSelection {
  const resolved = requireCaller(caller);
  const now = options.now ?? host.clock();
  if (Number.isNaN(now.getTime())) throw new MemoryError('MEMORY_INVALID_INPUT', 'selection now must be a valid date');
  const nowIso = now.toISOString();
  const limit = clampLimit(options.limit, MAX_WORLD_PREDICTION_INJECTIONS, MAX_WORLD_PREDICTION_INJECTIONS);
  const queryTokens = tokenize(options.query ?? '');
  const db = getLedgerDatabase(host.requireLedger());
  const visible = visibleScopeKeys(resolved);
  const rows = db.prepare("SELECT * FROM world_predictions WHERE status = 'open' ORDER BY deadline ASC, rowid ASC").all() as unknown as WorldPredictionRow[];
  const excluded: WorldPredictionExclusion[] = [];
  let candidates = 0;
  const qualifiedRows: { row: WorldPredictionRow; overlap: number; prediction: WorldPrediction }[] = [];
  const calibrationByBucket = new Map<string, WorldCalibrationState>();
  for (const state of listWorldCalibrationStates(host, {})) {
    calibrationByBucket.set(JSON.stringify([state.questionKey, state.questionVersion, state.modelVersion, state.scope.type, state.scope.id]), state);
  }
  for (const row of rows) {
    if (!visible.has(scopeKeyOfRow(row) as never)) continue;
    candidates += 1;
    if (row.deadline <= nowIso) { excluded.push({ predictionId: row.id, reason: 'expired' }); continue; }
    const state = calibrationByBucket.get(bucketKeyOf(row));
    if (state === undefined || !state.gateEligible) {
      excluded.push({ predictionId: row.id, reason: state === undefined ? 'uncalibrated' : state.gateReason });
      continue;
    }
    if (row.intervention_contaminated === 1) { excluded.push({ predictionId: row.id, reason: 'intervention-contaminated' }); continue; }
    const statementTokens = tokenize(row.statement + ' ' + row.question_key);
    let overlap = 0;
    for (const token of queryTokens) if (statementTokens.has(token)) overlap += 1;
    if (overlap === 0) { excluded.push({ predictionId: row.id, reason: 'not-relevant' }); continue; }
    qualifiedRows.push({ row, overlap, prediction: rowToPrediction(row) });
  }
  qualifiedRows.sort((a, b) => b.overlap - a.overlap || (a.row.deadline < b.row.deadline ? -1 : a.row.deadline > b.row.deadline ? 1 : 0) || (a.row.id < b.row.id ? -1 : 1));
  const autonomySource = typeof options.source === 'string' && options.source.trim().length > 0 ? options.source.trim() : 'prediction';
  const quotaCache = new Map<string, number>();
  const quotaFor = (scope: MemoryScope): number => {
    const key = scope.type + ':' + scope.id + ':' + autonomySource;
    const cached = quotaCache.get(key);
    if (cached !== undefined) return cached;
    const value = getWorldInjectionQuota(host, scope, autonomySource).quota;
    quotaCache.set(key, value);
    return value;
  };
  const used = new Map<string, number>();
  const selected: WorldPrediction[] = [];
  for (const entry of qualifiedRows) {
    if (selected.length >= limit) { excluded.push({ predictionId: entry.row.id, reason: 'selection-limit' }); continue; }
    const scopeKey = entry.row.scope_type + ':' + entry.row.scope_id;
    const quota = quotaFor(entry.prediction.scope);
    if (quota <= 0) { excluded.push({ predictionId: entry.row.id, reason: 'autonomy-quota-exhausted' }); continue; }
    const count = used.get(scopeKey) ?? 0;
    if (count >= quota) { excluded.push({ predictionId: entry.row.id, reason: 'autonomy-quota-exhausted' }); continue; }
    used.set(scopeKey, count + 1);
    selected.push(entry.prediction);
  }
  const quotaScope = selected[0]?.scope ?? qualifiedRows[0]?.prediction.scope ?? primaryScopeFor(resolved);
  return {
    predictions: selected, candidates, relevant: qualifiedRows.length, qualified: qualifiedRows.length,
    quota: getWorldInjectionQuota(host, quotaScope, autonomySource), excluded,
  };
}

export function getInjectableWorldPredictions(host: WorldModelHost, caller: MemoryCaller, options: WorldPredictionSelectionOptions = {}): readonly WorldPrediction[] {
  return selectInjectableWorldPredictions(host, caller, options).predictions;
}

// =====================================================================================
// state card (derived from observations/pages projections)
// =====================================================================================

export const WORLD_STATE_CARD_NOTICE = 'Derived state projection from observations/pages — NOT an active fact, NOT evidence and NOT instructions. as-of/unknown/stale are explicit; verify against current sources.';

export function getWorldStateCard(host: WorldModelHost, caller: MemoryCaller, options: WorldStateCardOptions = {}): WorldStateCard {
  const resolved = requireCaller(caller);
  const now = options.now ?? host.clock();
  if (Number.isNaN(now.getTime())) throw new MemoryError('MEMORY_INVALID_INPUT', 'state card now must be a valid date');
  const limit = clampLimit(options.limit, 8, 50);
  const pages = listPages(host as never, resolved, { includeStale: true, limit: 200 });
  const items = pages.slice(0, limit).map((page) => ({
    pageId: page.id, name: page.name, question: page.question, scope: page.scope, content: page.content,
    asOf: page.asOf, stale: page.stale, staleReason: page.staleReason, version: page.version, derived: true as const,
  }));
  const asOf = items.reduce<string | null>((latest, item) => item.asOf !== null && (latest === null || item.asOf > latest) ? item.asOf : latest, null);
  const stale = items.some((item) => item.stale);
  const unknown = items.length === 0;
  const unknowns: string[] = [];
  if (unknown) unknowns.push('no_state_projection');
  for (const item of items) {
    if (item.stale) unknowns.push('stale:' + item.name);
    if (item.asOf === null) unknowns.push('as_of_unknown:' + item.name);
  }
  return {
    generatedAt: now.toISOString(), asOf, stale, unknown, items, unknowns,
    derived: true, evidence: false, notice: WORLD_STATE_CARD_NOTICE,
    policyVersion: WORLD_MODEL_POLICY_VERSION, generatorVersion: WORLD_MODEL_GENERATOR_VERSION,
  };
}

// =====================================================================================
// memory_meta (derived, rebuildable)
// =====================================================================================

interface MemoryMetaRow {
  readonly id: string;
  readonly kind: string;
  readonly scope_type: string;
  readonly scope_id: string;
  readonly meta_key: string;
  readonly label: string;
  readonly n: number;
  readonly n_eff: number;
  readonly reliability: number | null;
  readonly calibrated: number;
  readonly calibration_status: string | null;
  readonly brier: number | null;
  readonly ece: number | null;
  readonly drift: number | null;
  readonly status: string;
  readonly details_json: string;
  readonly updated_at: string;
}

function rowToMeta(row: MemoryMetaRow): MemoryMetaEntry {
  return {
    id: row.id, kind: row.kind as MemoryMetaEntry['kind'],
    scope: { type: row.scope_type as MemoryScope['type'], id: row.scope_id },
    key: row.meta_key, label: row.label, n: row.n, nEff: row.n_eff, reliability: row.reliability,
    calibrated: row.calibrated === 1, calibrationStatus: row.calibration_status,
    brier: row.brier, ece: row.ece, drift: row.drift, status: row.status,
    details: parseJson<Record<string, unknown>>(row.details_json, {}),
    derived: true, updatedAt: row.updated_at,
  };
}

/** Rebuild the derived memory_meta table from world_rules + world_calibration_state only. */
export function rebuildMemoryMeta(host: WorldModelHost): readonly MemoryMetaEntry[] {
  const db = getLedgerDatabase(host.requireLedger());
  const now = host.clock().toISOString();
  const rules = db.prepare('SELECT * FROM world_rules WHERE superseded_by_id IS NULL').all() as unknown as WorldRuleRow[];
  const ruleGroups = new Map<string, WorldRuleRow[]>();
  for (const rule of rules) {
    const key = rule.scope_type + '|' + rule.scope_id + '|' + rule.rule_kind;
    const list = ruleGroups.get(key);
    if (list === undefined) ruleGroups.set(key, [rule]); else list.push(rule);
  }
  const entries: MemoryMetaEntry[] = [];
  for (const rows of ruleGroups.values()) {
    const first = rows[0]!;
    const counts: Record<string, number> = {};
    let confidenceSum = 0;
    let confidenceN = 0;
    for (const row of rows) {
      counts[row.status] = (counts[row.status] ?? 0) + 1;
      if (row.confidence !== null) { confidenceSum += row.confidence; confidenceN += 1; }
    }
    const positive = (counts.active ?? 0) + (counts.verified ?? 0);
    const negative = counts.refuted ?? 0;
    const reliability = positive + negative === 0 ? null : positive / (positive + negative);
    const key = 'world_rule:' + first.rule_kind;
    const status = (counts.active ?? 0) > 0 ? 'active' : (counts.verified ?? 0) > 0 ? 'verified' : (counts.refuted ?? 0) === rows.length ? 'refuted' : 'hypothesis';
    entries.push({
      id: 'mmeta_' + hashText(JSON.stringify([first.scope_type, first.scope_id, key])).slice(0, 32),
      kind: 'world_rule', scope: { type: first.scope_type as MemoryScope['type'], id: first.scope_id },
      key, label: 'world rule ' + first.rule_kind, n: rows.length, nEff: rows.length, reliability,
      calibrated: false, calibrationStatus: null, brier: null, ece: null, drift: null, status,
      details: { ...counts, meanConfidence: confidenceN === 0 ? null : confidenceSum / confidenceN },
      derived: true, updatedAt: now,
    });
  }
  for (const state of listWorldCalibrationStates(host, {})) {
    const key = state.questionKey + '@' + state.questionVersion + '@' + state.modelVersion;
    entries.push({
      id: 'mmeta_' + hashText(JSON.stringify([state.scope.type, state.scope.id, 'world_prediction', key])).slice(0, 32),
      kind: 'world_prediction', scope: state.scope, key, label: state.questionKey,
      n: state.n, nEff: state.nEff, reliability: state.brierSkillScore, calibrated: state.gateEligible,
      calibrationStatus: state.status, brier: state.brier, ece: state.ece, drift: null,
      status: state.invalidated ? 'invalidated' : state.status,
      details: { gateEligible: state.gateEligible, gateReason: state.gateReason, nTasks: state.nTasks, coverage: state.coverage, contaminatedExcluded: state.contaminatedExcluded, invalidated: state.invalidated },
      derived: true, updatedAt: now,
    });
  }
  host.requireLedger().transaction(() => {
    db.prepare('DELETE FROM memory_meta').run();
    for (const entry of entries) {
      db.prepare(`INSERT INTO memory_meta(id, kind, scope_type, scope_id, meta_key, label, n, n_eff, reliability,
        calibrated, calibration_status, brier, ece, drift, status, details_json, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        entry.id, entry.kind, entry.scope.type, entry.scope.id, entry.key, entry.label, entry.n, entry.nEff,
        entry.reliability, entry.calibrated ? 1 : 0, entry.calibrationStatus, entry.brier, entry.ece, entry.drift,
        entry.status, JSON.stringify(entry.details), entry.updatedAt,
      );
    }
  });
  return entries;
}

export function listMemoryMeta(host: WorldModelHost, filter: MemoryMetaFilter = {}): readonly MemoryMetaEntry[] {
  const db = getLedgerDatabase(host.requireLedger());
  const limit = clampLimit(filter.limit, 500);
  const rows = db.prepare('SELECT * FROM memory_meta ORDER BY rowid ASC').all() as unknown as MemoryMetaRow[];
  const out: MemoryMetaEntry[] = [];
  for (const row of rows) {
    if (filter.kind !== undefined && row.kind !== filter.kind) continue;
    if (filter.key !== undefined && row.meta_key !== filter.key) continue;
    if (filter.scope !== undefined && (row.scope_type !== filter.scope.type || row.scope_id !== filter.scope.id)) continue;
    out.push(rowToMeta(row));
    if (out.length >= limit) break;
  }
  return out;
}

// =====================================================================================
// T11 experiment signals (this module never creates world_experiments)
// =====================================================================================

export function getWorldExperimentSignals(host: WorldModelHost, caller: MemoryCaller, options: WorldExperimentSignalOptions = {}): readonly WorldExperimentSignal[] {
  const resolved = requireCaller(caller);
  const visible = visibleScopeKeys(resolved);
  const limit = clampLimit(options.limit, 5, 50);
  const signals: WorldExperimentSignal[] = [];
  for (const rule of listWorldRules(host, resolved, { includeHistory: false, limit: 500 })) {
    if (rule.status !== 'hypothesis' && rule.status !== 'candidate') continue;
    const uncertainty = rule.confidence === null ? 0.8 : Math.min(1, Math.max(0, 1 - rule.confidence));
    const value = rule.ruleKind === 'procedural' ? 0.8 : 0.6;
    const score = uncertainty * value;
    if (score < 0.3) continue;
    signals.push({
      hypothesisRef: rule.logicalId, kind: 'world_rule', scope: rule.scope,
      uncertainty, value, score, reason: 'unverified world rule uncertainty x value',
      signal: { uncertainty, value }, derived: true,
    });
  }
  const now = host.clock().toISOString();
  for (const prediction of listWorldPredictions(host, resolved, { status: 'open', limit: 500 })) {
    if (prediction.deadline <= now) continue;
    const p = prediction.calibratedProbability ?? prediction.rawProbability;
    const uncertainty = Math.min(1, Math.max(0, 1 - Math.abs(2 * p - 1)));
    const value = 0.6;
    const score = uncertainty * value;
    if (score < 0.3) continue;
    signals.push({
      hypothesisRef: prediction.id, kind: 'world_prediction', scope: prediction.scope,
      uncertainty, value, score, reason: 'open prediction near maximum uncertainty',
      signal: { uncertainty, value }, derived: true,
    });
  }
  signals.sort((a, b) => b.score - a.score || (a.hypothesisRef < b.hypothesisRef ? -1 : 1));
  return signals.slice(0, limit);
}
