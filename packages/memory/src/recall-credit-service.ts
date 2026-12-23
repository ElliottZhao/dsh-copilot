/** Recall receipts, memory use, attribution, credit and posterior service (Spec #37 T04 / ticket #41). */
import { MemoryError, MEMORY_SCOPE_TYPES, type MemoryScope } from './contracts.ts';
import { hashText } from './safety.ts';
import type { MemoryLedger } from './ledger.ts';
import {
  RECALL_CAUSES, RECALL_CONTENT_TRUTH_VALUES, RECALL_EFFECT_DESIGNS, RECALL_EFFECT_EVIDENCE_LEVELS,
  RECALL_ESTIMANDS, RECALL_VERIFICATION_SOURCES,
  MEMORY_USE_KINDS, MEMORY_USE_REPORTERS, RECALL_POLICY_VERSION, RECALL_SURFACES,
  type CounterfactualRun, type CounterfactualRunFilter, type CounterfactualRunInput,
  type RecallAttribution, type RecallAttributionFilter, type RecallAttributionInput, type RecallCause,
  type RecallContentTruth, type RecallEffectDesign, type RecallEffectEvidenceLevel, type RecallEffectInput, type RecallEstimand,
  type RecallExecutionContext, type RecallVerificationInput, type RecallVerificationSource,
  type MemoryUseFilter, type MemoryUseInput, type MemoryUseKind, type MemoryUseRecord, type MemoryUseReporter, type MemoryUseResult,
  type MemoryCreditFilter, type MemoryCreditRecord, type MemoryCreditSettlement, type MemoryCreditSettlementInput,
  type RecallInjectedItem, type RecallReceipt, type RecallReceiptFilter, type RecallReceiptItemView,
  type MemoryValuePosterior, type MemoryValuePosteriorOptions,
  type RecallReceiptOutcomeSummary, type RecallReceiptView, type RecallSurface,
} from './recall-credit-contracts.ts';
import {
  RecallCreditStore, attributionRowToRecord, counterfactualRowToRecord, memoryUseRowToRecord, normalizeInjectedItem,
  creditRowToRecord, recallEventRowToRecord, type AttributionRow, type CounterfactualRunRow, type CreditRow, type RecallEventRow,
} from './recall-credit-store.ts';
import {
  allocateMemoryCredit, classifyRecallAttribution, computeMemoryValuePosterior, computeUseWeight, normalizeCi,
  normalizeVerification, qualifyRecallEffect,
} from './recall-credit-math.ts';
import { TASK_OUTCOME_CLASSES } from './evaluation-contracts.ts';

export interface RecallCreditHost {
  readonly clock: () => Date;
  newId(prefix: string): string;
  requireLedger(): MemoryLedger;
}

const MAX_REF_CHARS = 512;
const MAX_INJECTED_ITEMS = 256;

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}
function boundedRef(value: unknown, name: string): string {
  if (!nonEmpty(value) || value.trim().length > MAX_REF_CHARS) throw new MemoryError('MEMORY_INVALID_INPUT', `${name} must be a non-empty bounded string`);
  return value.trim();
}
function optionalRef(value: unknown, name: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new MemoryError('MEMORY_INVALID_INPUT', `${name} must be a string or null`);
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > MAX_REF_CHARS) throw new MemoryError('MEMORY_INVALID_INPUT', `${name} exceeds the bounded length`);
  return trimmed;
}
function optionalInteger(value: unknown, name: string, min = 0): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value) || value < min) {
    throw new MemoryError('MEMORY_INVALID_INPUT', `${name} must be a non-negative integer or null`);
  }
  return value;
}
function optionalNonNegativeInteger(value: unknown, name: string): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new MemoryError('MEMORY_INVALID_INPUT', `${name} must be a non-negative number or null`);
  }
  return Math.trunc(value);
}
function validSurface(value: unknown): RecallSurface {
  if (typeof value !== 'string' || !(RECALL_SURFACES as readonly string[]).includes(value)) {
    throw new MemoryError('MEMORY_INVALID_INPUT', 'recall surface is invalid');
  }
  return value as RecallSurface;
}
function normalizeScopeInput(value: unknown): MemoryScope | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) throw new MemoryError('MEMORY_INVALID_INPUT', 'scope must be a {type, id} object');
  const raw = value as { type?: unknown; id?: unknown };
  if (typeof raw.type !== 'string' || !(MEMORY_SCOPE_TYPES as readonly string[]).includes(raw.type) || !nonEmpty(raw.id)) {
    throw new MemoryError('MEMORY_INVALID_INPUT', 'scope requires a known type and non-empty id');
  }
  return { type: raw.type as MemoryScope['type'], id: raw.id.trim() };
}
function receiptScope(input: { taskId: string | null; sessionId: string | null; scope?: MemoryScope | null }): MemoryScope {
  if (input.scope !== undefined && input.scope !== null) return input.scope;
  if (input.taskId !== null) return { type: 'task', id: input.taskId };
  if (input.sessionId !== null) return { type: 'session', id: input.sessionId };
  return { type: 'user', id: 'owner' };
}

export function recordRecallReceipt(host: RecallCreditHost, input: unknown): RecallReceipt {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new MemoryError('MEMORY_INVALID_INPUT', 'recall receipt input must be an object');
  }
  const raw = input as Record<string, unknown>;
  const surface = validSurface(raw.surface);
  if (!Array.isArray(raw.injected)) throw new MemoryError('MEMORY_INVALID_INPUT', 'injected must be an array');
  if (raw.injected.length > MAX_INJECTED_ITEMS) throw new MemoryError('MEMORY_INVALID_INPUT', 'injected has too many items');
  const injected: RecallInjectedItem[] = [];
  for (let index = 0; index < raw.injected.length; index += 1) {
    const item = normalizeInjectedItem(raw.injected[index], index);
    if (item === null) throw new MemoryError('MEMORY_INVALID_INPUT', 'each injected item requires bounded logicalId and versionId');
    if (item.logicalId.length > MAX_REF_CHARS || item.versionId.length > MAX_REF_CHARS) {
      throw new MemoryError('MEMORY_INVALID_INPUT', 'injected identifiers exceed the bounded length');
    }
    injected.push(item);
  }
  const taskId = optionalRef(raw.taskId, 'taskId');
  const sessionId = optionalRef(raw.sessionId, 'sessionId');
  const turn = optionalInteger(raw.turn, 'turn');
  const step = optionalInteger(raw.step, 'step');
  const query = raw.query === undefined || raw.query === null ? null : raw.query;
  if (query !== null && (typeof query !== 'string' || query.length > 2_000)) throw new MemoryError('MEMORY_INVALID_INPUT', 'query must be a bounded string when supplied');
  let queryHash: string | null = null;
  if (typeof query === 'string' && query.length > 0) queryHash = hashText(query);
  else if (raw.queryHash !== undefined && raw.queryHash !== null) {
    if (!nonEmpty(raw.queryHash) || raw.queryHash.length > 128) throw new MemoryError('MEMORY_INVALID_INPUT', 'queryHash must be a bounded non-empty string');
    queryHash = raw.queryHash;
  }
  const policyVersion = raw.policyVersion === undefined || raw.policyVersion === null
    ? RECALL_POLICY_VERSION
    : boundedRef(raw.policyVersion, 'policyVersion');
  const budgetChars = optionalNonNegativeInteger(raw.budgetChars, 'budgetChars');
  const renderedCharsInput = optionalNonNegativeInteger(raw.renderedChars, 'renderedChars');
  const computedRendered = renderedCharsInput ?? injected.reduce((sum, item) => sum + (item.renderedChars ?? 0), 0);
  const scope = receiptScope({ taskId, sessionId, scope: normalizeScopeInput(raw.scope) });
  const record: RecallReceipt = {
    recallEventId: host.newId('recall'),
    scope, taskId, sessionId, turn, step, surface, queryHash, policyVersion, injected,
    renderedChars: computedRendered, budgetChars,
    createdAt: host.clock().toISOString(),
  };
  const store = new RecallCreditStore(host.requireLedger());
  store.insertRecallEvent(record);
  return record;
}

export function listRecallReceipts(host: RecallCreditHost, filter: RecallReceiptFilter = {}): readonly RecallReceipt[] {
  const store = new RecallCreditStore(host.requireLedger());
  return store.listRecallEventRows(filter).map(recallEventRowToRecord);
}

interface TurnSlot { readonly taskId: string | null; readonly sessionId: string | null; readonly turn: number | null; }
function slotMatches(left: TurnSlot, right: TurnSlot): boolean {
  if (left.taskId !== null && right.taskId !== null) return left.taskId === right.taskId;
  if (left.sessionId !== null && right.sessionId !== null && left.sessionId === right.sessionId) {
    if (left.turn !== null && right.turn !== null) return left.turn === right.turn;
    return left.turn === null || right.turn === null;
  }
  return false;
}
function receiptSlot(receipt: RecallReceipt): TurnSlot {
  return { taskId: receipt.taskId, sessionId: receipt.sessionId, turn: receipt.turn };
}
function receiptsForSlot(store: RecallCreditStore, slot: TurnSlot): RecallReceipt[] {
  const rows = slot.taskId !== null
    ? store.listRecallEventRows({ taskId: slot.taskId })
    : slot.sessionId !== null
      ? store.listRecallEventRows({ sessionId: slot.sessionId, ...(slot.turn === null ? {} : { turn: slot.turn }) })
      : [];
  return rows.map(recallEventRowToRecord).filter((receipt) => slotMatches(slot, receiptSlot(receipt)));
}
const USE_STRENGTH: Readonly<Record<string, number>> = Object.freeze({ none_observed: 0, read_expanded: 1, cited: 2, applied: 3 });
function strongestUse(uses: readonly MemoryUseRecord[]): MemoryUseKind | 'none_observed' {
  let strongest: MemoryUseKind | 'none_observed' = 'none_observed';
  for (const use of uses) {
    if ((USE_STRENGTH[use.useKind] ?? 0) > (USE_STRENGTH[strongest] ?? 0)) strongest = use.useKind;
  }
  return strongest;
}

export function recordMemoryUse(host: RecallCreditHost, input: MemoryUseInput): MemoryUseResult {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new MemoryError('MEMORY_INVALID_INPUT', 'memory use input must be an object');
  }
  const raw = input as unknown as Record<string, unknown>;
  const useKind = raw.useKind;
  if (typeof useKind !== 'string' || !(MEMORY_USE_KINDS as readonly string[]).includes(useKind)) {
    throw new MemoryError('MEMORY_INVALID_INPUT', 'useKind must be read_expanded, cited, or applied');
  }
  const reporter: MemoryUseReporter = raw.reporter === undefined || raw.reporter === null
    ? 'tool'
    : typeof raw.reporter === 'string' && (MEMORY_USE_REPORTERS as readonly string[]).includes(raw.reporter)
      ? raw.reporter as MemoryUseReporter
      : (() => { throw new MemoryError('MEMORY_INVALID_INPUT', 'reporter is invalid'); })();
  if (raw.confidence !== undefined && raw.confidence !== null) {
    if (typeof raw.confidence !== 'number' || !Number.isFinite(raw.confidence) || raw.confidence < 0 || raw.confidence > 1) {
      throw new MemoryError('MEMORY_INVALID_INPUT', 'confidence must be between 0 and 1');
    }
  }
  const confidence = typeof raw.confidence === 'number' ? raw.confidence : reporter === 'model' ? 0.5 : 1;
  const anchorRef = raw.anchorRef === undefined || raw.anchorRef === null ? null : boundedRef(raw.anchorRef, 'anchorRef');
  if ((useKind === 'cited' || useKind === 'applied') && anchorRef === null) {
    throw new MemoryError('MEMORY_INVALID_INPUT', 'cited and applied memory use require a concrete anchorRef');
  }
  const explicitLogical = raw.logicalId === undefined || raw.logicalId === null ? null : boundedRef(raw.logicalId, 'logicalId');
  const explicitVersion = raw.versionId === undefined || raw.versionId === null ? null : boundedRef(raw.versionId, 'versionId');
  if ((explicitLogical === null) !== (explicitVersion === null)) {
    throw new MemoryError('MEMORY_INVALID_INPUT', 'logicalId and versionId must be supplied together');
  }
  const explicitRecall = raw.recallEventId === undefined || raw.recallEventId === null ? null : boundedRef(raw.recallEventId, 'recallEventId');
  const explicitTask = optionalRef(raw.taskId, 'taskId');
  const explicitSession = optionalRef(raw.sessionId, 'sessionId');
  const explicitTurn = optionalInteger(raw.turn, 'turn');
  const explicitStep = optionalInteger(raw.step, 'step');
  const store = new RecallCreditStore(host.requireLedger());
  let targetReceipt: RecallReceipt | undefined;
  if (explicitRecall !== null) {
    const row = store.getRecallEventRow(explicitRecall);
    if (row !== undefined) targetReceipt = recallEventRowToRecord(row);
  }
  let logicalId = explicitLogical;
  let versionId = explicitVersion;
  if (targetReceipt !== undefined) {
    if (logicalId === null || versionId === null) {
      if (targetReceipt.injected.length !== 1) {
        throw new MemoryError('MEMORY_INVALID_INPUT', 'logicalId and versionId are required when a receipt rendered multiple items');
      }
      logicalId = targetReceipt.injected[0]!.logicalId;
      versionId = targetReceipt.injected[0]!.versionId;
    }
    if (!targetReceipt.injected.some((item) => item.logicalId === logicalId && item.versionId === versionId)) {
      return { recorded: false, code: 'MEMORY_USE_NOT_EXPOSED', reason: 'this id@version was not rendered on the referenced recall receipt' };
    }
  } else {
    if (explicitRecall !== null) {
      return { recorded: false, code: 'MEMORY_USE_NOT_EXPOSED', reason: 'recall receipt not found' };
    }
    if (logicalId === null || versionId === null) {
      throw new MemoryError('MEMORY_INVALID_INPUT', 'logicalId and versionId are required');
    }
    const slot: TurnSlot = { taskId: explicitTask, sessionId: explicitSession, turn: explicitTurn };
    if (slot.taskId === null && slot.sessionId === null) {
      throw new MemoryError('MEMORY_INVALID_INPUT', 'recallEventId or a task/session turn is required to attribute memory use');
    }
    const candidates = receiptsForSlot(store, slot);
    targetReceipt = candidates.find((receipt) => receipt.injected.some((item) => item.logicalId === logicalId && item.versionId === versionId));
    if (targetReceipt === undefined) {
      return { recorded: false, code: 'MEMORY_USE_NOT_EXPOSED', reason: 'no surface rendered this id@version in this turn' };
    }
  }
  const receipt = targetReceipt;
  const taskId = explicitTask ?? receipt.taskId;
  const sessionId = explicitSession ?? receipt.sessionId;
  const turn = explicitTurn ?? receipt.turn;
  const step = explicitStep ?? receipt.step;
  const existingRow = store.findMemoryUseRow(receipt.recallEventId, logicalId, versionId, useKind, anchorRef);
  if (existingRow !== undefined) {
    return { recorded: true, code: 'MEMORY_USE_ALREADY_RECORDED', use: memoryUseRowToRecord(existingRow) };
  }
  const record: MemoryUseRecord = {
    id: host.newId('use'), recallEventId: receipt.recallEventId, logicalId, versionId,
    taskId, sessionId, turn, step, useKind: useKind as MemoryUseKind, anchorRef, reporter, confidence,
    selfReported: reporter === 'model', scope: receipt.scope, createdAt: host.clock().toISOString(),
  };
  store.insertMemoryUse(record);
  return { recorded: true, use: record };
}

export function listMemoryUses(host: RecallCreditHost, filter: MemoryUseFilter = {}): readonly MemoryUseRecord[] {
  const store = new RecallCreditStore(host.requireLedger());
  return store.listMemoryUseRows(filter).map(memoryUseRowToRecord);
}

/** Validate and persist one recall attribution derived from exposure, use and evidence axes. */
export function recordRecallAttribution(host: RecallCreditHost, input: RecallAttributionInput): RecallAttribution {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new MemoryError('MEMORY_INVALID_INPUT', 'recall attribution input must be an object');
  }
  const raw = input as unknown as Record<string, unknown>;
  const recallEventId = boundedRef(raw.recallEventId, 'recallEventId');
  const store = new RecallCreditStore(host.requireLedger());
  const eventRow = store.getRecallEventRow(recallEventId);
  if (eventRow === undefined) throw new MemoryError('MEMORY_INVALID_INPUT', 'recall receipt not found');
  const receipt = recallEventRowToRecord(eventRow);
  let logicalId = optionalRef(raw.logicalId, 'logicalId');
  let versionId = optionalRef(raw.versionId, 'versionId');
  if ((logicalId === null) !== (versionId === null)) throw new MemoryError('MEMORY_INVALID_INPUT', 'logicalId and versionId must be supplied together');
  if (logicalId === null || versionId === null) {
    if (receipt.injected.length !== 1) throw new MemoryError('MEMORY_INVALID_INPUT', 'logicalId and versionId are required for a multi-item receipt');
    logicalId = receipt.injected[0]!.logicalId;
    versionId = receipt.injected[0]!.versionId;
  }
  const exposedItem = receipt.injected.find((item) => item.logicalId === logicalId && item.versionId === versionId);
  if (exposedItem === undefined) throw new MemoryError('MEMORY_INVALID_INPUT', 'attribution requires an id@version rendered on the receipt');
  const contentTruth: RecallContentTruth = raw.contentTruth === undefined || raw.contentTruth === null
    ? 'unverified'
    : typeof raw.contentTruth === 'string' && (RECALL_CONTENT_TRUTH_VALUES as readonly string[]).includes(raw.contentTruth)
      ? raw.contentTruth as RecallContentTruth
      : (() => { throw new MemoryError('MEMORY_INVALID_INPUT', 'contentTruth is invalid'); })();
  const counterfactualRunId = optionalRef(raw.counterfactualRunId, 'counterfactualRunId');
  let executionContext: RecallExecutionContext;
  if (raw.executionContext === undefined || raw.executionContext === null) executionContext = counterfactualRunId !== null ? 'offline' : 'online';
  else if (raw.executionContext === 'online' || raw.executionContext === 'offline') executionContext = counterfactualRunId !== null ? 'offline' : raw.executionContext;
  else throw new MemoryError('MEMORY_INVALID_INPUT', 'executionContext must be online or offline');
  let counterfactualQualified: boolean | null = null;
  let counterfactualRun: CounterfactualRun | null = null;
  if (counterfactualRunId !== null) {
    const cfRow = store.listCounterfactualRunRows({ limit: 1000 }).find((row) => row.id === counterfactualRunId);
    if (cfRow === undefined) throw new MemoryError('MEMORY_INVALID_INPUT', 'counterfactual run not found');
    const run = counterfactualRowToRecord(cfRow);
    counterfactualRun = run;
    counterfactualQualified = run.causal && run.resetOK && run.replayOK && run.replayFailures === 0 && run.irreversibleActions === 0;
  }
  let effect;
  try {
    let effectInput = (raw.effect ?? null) as RecallEffectInput | null | undefined;
    if (counterfactualRun !== null) {
      // A linked offline run supplies its replay/snapshot fields when the attribution does not restate them.
      const base: RecallEffectInput = effectInput !== null && effectInput !== undefined && typeof effectInput === 'object' ? { ...effectInput } : {};
      const filled: { -readonly [K in keyof RecallEffectInput]: RecallEffectInput[K] } = { ...base };
      if (filled.design === undefined || filled.design === null) filled.design = counterfactualRun.design;
      if (filled.estimand === undefined || filled.estimand === null) filled.estimand = counterfactualRun.estimand;
      if (filled.resetOK === undefined || filled.resetOK === null) filled.resetOK = counterfactualRun.resetOK;
      if (filled.replayOK === undefined || filled.replayOK === null) filled.replayOK = counterfactualRun.replayOK;
      if (filled.replayFailures === undefined || filled.replayFailures === null) filled.replayFailures = counterfactualRun.replayFailures;
      if ((filled.ci === undefined || filled.ci === null) && counterfactualRun.ci !== null) filled.ci = [counterfactualRun.ci.low, counterfactualRun.ci.high];
      effectInput = filled;
    }
    effect = qualifyRecallEffect(effectInput, executionContext, counterfactualQualified);
  } catch (error) {
    throw new MemoryError('MEMORY_INVALID_INPUT', error instanceof Error ? error.message : 'invalid effect evidence');
  }
  let verification;
  try {
    verification = normalizeVerification((raw.verification ?? null) as RecallVerificationInput | null | undefined);
  } catch (error) {
    throw new MemoryError('MEMORY_INVALID_INPUT', error instanceof Error ? error.message : 'invalid verification evidence');
  }
  const soft = raw.soft === true || raw.judgeOnly === true
    || (verification !== null && (verification.source === 'judge' || verification.source === 'soft'));
  let cause: RecallCause | null = null;
  if (raw.cause !== undefined && raw.cause !== null) {
    if (typeof raw.cause !== 'string' || !(RECALL_CAUSES as readonly string[]).includes(raw.cause)) throw new MemoryError('MEMORY_INVALID_INPUT', 'cause is invalid');
    cause = raw.cause as RecallCause;
  }
  const taskId = optionalRef(raw.taskId, 'taskId') ?? receipt.taskId;
  const sessionId = optionalRef(raw.sessionId, 'sessionId') ?? receipt.sessionId;
  const turn = optionalInteger(raw.turn, 'turn') ?? receipt.turn;
  const step = optionalInteger(raw.step, 'step') ?? receipt.step;
  let independence = 1;
  if (raw.independence !== undefined && raw.independence !== null) {
    if (typeof raw.independence !== 'number' || !Number.isFinite(raw.independence) || raw.independence <= 0 || raw.independence > 1) {
      throw new MemoryError('MEMORY_INVALID_INPUT', 'independence must be in (0, 1]');
    }
    independence = raw.independence;
  }
  const independenceKey = optionalRef(raw.independenceKey, 'independenceKey') ?? taskId ?? sessionId ?? 'unscoped-task';
  const outcomeRef = optionalRef(raw.outcomeRef, 'outcomeRef') ?? (verification?.ref ?? null);
  let outcomeClass: RecallAttribution['outcomeClass'] = null;
  if (raw.outcomeClass !== undefined && raw.outcomeClass !== null) {
    if (typeof raw.outcomeClass !== 'string' || !(TASK_OUTCOME_CLASSES as readonly string[]).includes(raw.outcomeClass)) {
      throw new MemoryError('MEMORY_INVALID_INPUT', 'outcomeClass is invalid');
    }
    outcomeClass = raw.outcomeClass as RecallAttribution['outcomeClass'];
  }
  const verificationRefs: string[] = [];
  if (raw.verificationRefs !== undefined && raw.verificationRefs !== null) {
    if (!Array.isArray(raw.verificationRefs) || raw.verificationRefs.length > 64) throw new MemoryError('MEMORY_INVALID_INPUT', 'verificationRefs must be an array of bounded refs');
    for (const entry of raw.verificationRefs) verificationRefs.push(boundedRef(entry, 'verificationRef'));
  }
  if (verification?.ref !== null && verification?.ref !== undefined && !verificationRefs.includes(verification.ref)) verificationRefs.push(verification.ref);
  const slot: TurnSlot = { taskId, sessionId, turn };
  const useRows = store.listMemoryUseRows(taskId !== null
    ? { taskId }
    : sessionId !== null ? { sessionId, ...(turn === null ? {} : { turn }) } : { recallEventId });
  const uses = useRows.map(memoryUseRowToRecord).filter((use) => {
    const useSlot: TurnSlot = { taskId: use.taskId, sessionId: use.sessionId, turn: use.turn };
    return slotMatches(slot, useSlot) && use.logicalId === logicalId && use.versionId === versionId;
  });
  const useEvidence = strongestUse(uses);
  const observedUse = useEvidence !== 'none_observed';
  const selfReportedOnly = uses.length > 0 && uses.every((use) => use.selfReported);
  const anchors = [...new Set(uses.flatMap((use) => use.anchorRef === null ? [] : [use.anchorRef]))];
  const useSummary = { useEvidence, observedUse, useRefs: uses.map((use) => use.id), anchors, selfReportedOnly };
  const costFlag = { costFlag: !observedUse, tokens: exposedItem.tokens, exposed: true, observedUse };
  const classification = classifyRecallAttribution({ useEvidence, contentTruth, verification, effect, cause, soft });
  const method = classification.weakUpdate
    ? `weak:${verification?.source ?? 'soft'}`
    : classification.effectEvidence === 'interventional' ? effect.method
      : classification.effectEvidence === 'evidential' ? 'evidential-hard-verification'
        : classification.effectEvidence === 'associational' ? 'observational-association' : effect.method;
  const record: RecallAttribution = {
    id: host.newId('attr'), scope: receipt.scope, taskId, sessionId, turn, step,
    recallEventId, logicalId, versionId, exposure: true, use: useSummary, contentTruth, effect,
    effectLabel: classification.effectLabel, effectEvidence: classification.effectEvidence,
    cause: classification.cause, memoryDefect: classification.memoryDefect, usageIssue: classification.usageIssue,
    creditEligible: classification.creditEligible, highConfidence: classification.highConfidence,
    confidence: classification.confidence, weakUpdate: classification.weakUpdate, softSignal: classification.softSignal,
    costFlag, outcomeRef, independenceKey, independence, executionContext, counterfactualRunId,
    verificationRefs, outcomeClass, method, rationale: classification.rationale, createdAt: host.clock().toISOString(),
  };
  const row: AttributionRow = {
    id: record.id, task_id: record.taskId, session_id: record.sessionId, turn: record.turn, step: record.step,
    recall_event_id: record.recallEventId, logical_id: record.logicalId, version_id: record.versionId,
    exposure: 1, use_evidence: record.use.useEvidence, use_refs_json: JSON.stringify(record.use.useRefs),
    use_anchors_json: JSON.stringify(record.use.anchors), self_reported_only: record.use.selfReportedOnly ? 1 : 0,
    content_truth: record.contentTruth, effect_json: JSON.stringify(record.effect), effect_label: record.effectLabel,
    effect_evidence: record.effectEvidence, cause: record.cause, memory_defect: record.memoryDefect ? 1 : 0,
    usage_issue: record.usageIssue ? 1 : 0, credit_eligible: record.creditEligible ? 1 : 0,
    high_confidence: record.highConfidence ? 1 : 0, confidence: record.confidence, weak_update: record.weakUpdate ? 1 : 0,
    soft_signal: record.softSignal, cost_flag_json: JSON.stringify(record.costFlag), outcome_ref: record.outcomeRef,
    independence_key: record.independenceKey, independence: record.independence, execution_context: record.executionContext,
    counterfactual_run_id: record.counterfactualRunId, verification_refs_json: JSON.stringify(record.verificationRefs),
    outcome_class: record.outcomeClass, method: record.method, rationale: record.rationale,
    scope_type: record.scope.type, scope_id: record.scope.id, created_at: record.createdAt,
  };
  store.insertAttributionRow(row);
  return record;
}

export function listRecallAttributions(host: RecallCreditHost, filter: RecallAttributionFilter = {}): readonly RecallAttribution[] {
  const store = new RecallCreditStore(host.requireLedger());
  return store.listAttributionRows(filter).map(attributionRowToRecord);
}

function validateDesign(value: unknown, fallback: RecallEffectDesign): RecallEffectDesign {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'string' || !(RECALL_EFFECT_DESIGNS as readonly string[]).includes(value)) {
    throw new MemoryError('MEMORY_INVALID_INPUT', 'effect design is invalid');
  }
  return value as RecallEffectDesign;
}

export function recordCounterfactualRun(host: RecallCreditHost, input: CounterfactualRunInput): CounterfactualRun {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new MemoryError('MEMORY_INVALID_INPUT', 'counterfactual run input must be an object');
  }
  const raw = input as unknown as Record<string, unknown>;
  if (raw.writeFrozen !== true) throw new MemoryError('MEMORY_INVALID_INPUT', 'offline counterfactual runs require writeFrozen=true');
  const targetMemoryVersion = boundedRef(raw.targetMemoryVersion, 'targetMemoryVersion');
  const taskId = boundedRef(raw.taskId, 'taskId');
  const harnessVersion = boundedRef(raw.harnessVersion, 'harnessVersion');
  const policyConfigHash = boundedRef(raw.policyConfigHash, 'policyConfigHash');
  const modelVersion = boundedRef(raw.modelVersion, 'modelVersion');
  const toolSandbox = boundedRef(raw.toolSandbox, 'toolSandbox');
  const taskSnapshotHash = boundedRef(raw.taskSnapshotHash, 'taskSnapshotHash');
  const memorySnapshotHash = boundedRef(raw.memorySnapshotHash, 'memorySnapshotHash');
  const seed = raw.seed;
  if (typeof seed !== 'number' || !Number.isFinite(seed) || !Number.isInteger(seed)) throw new MemoryError('MEMORY_INVALID_INPUT', 'seed must be an integer');
  const replicates = raw.replicates;
  if (typeof replicates !== 'number' || !Number.isFinite(replicates) || !Number.isInteger(replicates) || replicates < 1) throw new MemoryError('MEMORY_INVALID_INPUT', 'replicates must be a positive integer');
  const temperature = raw.temperature;
  if (typeof temperature !== 'number' || !Number.isFinite(temperature) || temperature < 0) throw new MemoryError('MEMORY_INVALID_INPUT', 'temperature must be a finite non-negative number');
  if (typeof raw.resetOK !== 'boolean') throw new MemoryError('MEMORY_INVALID_INPUT', 'resetOK must be a boolean');
  const resetOK = raw.resetOK;
  const replayFailuresInput = optionalNonNegativeInteger(raw.replayFailures, 'replayFailures') ?? 0;
  const replayFailures = Math.trunc(replayFailuresInput);
  const irreversibleInput = optionalNonNegativeInteger(raw.irreversibleActions, 'irreversibleActions') ?? 0;
  const irreversibleActions = Math.trunc(irreversibleInput);
  let replayOK: boolean;
  if (irreversibleActions > 0) replayOK = false;
  else if (typeof raw.replayOK === 'boolean') replayOK = raw.replayOK && replayFailures === 0;
  else replayOK = false; // replay success must be explicitly evidenced; reset success alone is not a replay.
  const replayAttempted = irreversibleActions > 0 ? false : (typeof raw.replayAttempted === 'boolean' ? raw.replayAttempted : true);
  const snapshotRestored = typeof raw.snapshotRestored === 'boolean' ? raw.snapshotRestored : resetOK;
  const design = validateDesign(raw.design, 'paired_ablation');
  let estimand: RecallEstimand = 'inclusion';
  if (raw.estimand !== undefined && raw.estimand !== null) {
    if (typeof raw.estimand !== 'string' || !(RECALL_ESTIMANDS as readonly string[]).includes(raw.estimand)) throw new MemoryError('MEMORY_INVALID_INPUT', 'estimand is invalid');
    estimand = raw.estimand as RecallEstimand;
  }
  let requestedEvidence: RecallEffectEvidenceLevel | 'observational' | null = null;
  if (raw.effectEvidence !== undefined && raw.effectEvidence !== null) {
    if (typeof raw.effectEvidence !== 'string' || !(RECALL_EFFECT_EVIDENCE_LEVELS as readonly string[]).includes(raw.effectEvidence)) {
      if (raw.effectEvidence !== 'observational') throw new MemoryError('MEMORY_INVALID_INPUT', 'effectEvidence is invalid');
    }
    requestedEvidence = raw.effectEvidence as RecallEffectEvidenceLevel | 'observational';
  }
  const causalDesign = design === 'randomized' || design === 'paired_ablation' || design === 'interventional';
  const causal = causalDesign && resetOK && replayOK && replayFailures === 0 && irreversibleActions === 0 && estimand !== 'use';
  let effectEvidence: RecallEffectEvidenceLevel | 'observational';
  if (causal) effectEvidence = requestedEvidence === null || requestedEvidence === 'interventional' ? 'interventional' : requestedEvidence;
  else if (requestedEvidence === 'evidential') effectEvidence = 'evidential';
  else effectEvidence = 'observational';
  if (!causal && effectEvidence === 'interventional') effectEvidence = 'observational';
  let ci: { low: number; high: number; level: number | null } | null = null;
  try {
    const normalized = normalizeCi((raw.ci ?? null) as never);
    if (normalized !== null) {
      const levelRaw = raw.ci !== null && typeof raw.ci === 'object' && !Array.isArray(raw.ci) ? (raw.ci as { level?: unknown }).level : null;
      ci = { low: normalized.low, high: normalized.high, level: typeof levelRaw === 'number' && Number.isFinite(levelRaw) ? levelRaw : null };
    }
  } catch {
    throw new MemoryError('MEMORY_INVALID_INPUT', 'counterfactual ci is invalid');
  }
  let outcomeDiff: number | null = null;
  if (raw.outcomeDiff !== undefined && raw.outcomeDiff !== null) {
    if (typeof raw.outcomeDiff !== 'number' || !Number.isFinite(raw.outcomeDiff)) throw new MemoryError('MEMORY_INVALID_INPUT', 'outcomeDiff must be finite or null');
    outcomeDiff = raw.outcomeDiff;
  }
  const scope = normalizeScopeInput(raw.scope) ?? { type: 'task' as const, id: taskId };
  const record: CounterfactualRun = {
    id: host.newId('cf'), targetMemoryVersion, taskId, checkpointRef: optionalRef(raw.checkpointRef, 'checkpointRef'),
    harnessVersion, policyConfigHash, modelVersion, seed, replicates, resetOK, replayOK, replayFailures,
    temperature, toolSandbox, taskSnapshotHash, memorySnapshotHash, outcomeDiff, ci, writeFrozen: true,
    estimand, design, effectEvidence, causal, onlineUse: 'forbidden', irreversibleActions, replayAttempted,
    snapshotRestored, status: typeof raw.status === 'string' && raw.status.trim().length > 0 ? raw.status.trim().slice(0, 128)
      : causal ? 'completed' : 'observational-only',
    scope, createdAt: host.clock().toISOString(),
  };
  const row: CounterfactualRunRow = {
    id: record.id, target_memory_version: record.targetMemoryVersion, task_id: record.taskId,
    checkpoint_ref: record.checkpointRef, harness_version: record.harnessVersion,
    policy_config_hash: record.policyConfigHash, model_version: record.modelVersion,
    seed: record.seed, replicates: record.replicates, reset_ok: record.resetOK ? 1 : 0,
    replay_ok: record.replayOK ? 1 : 0, replay_failures: record.replayFailures, temperature: record.temperature,
    tool_sandbox: record.toolSandbox, task_snapshot_hash: record.taskSnapshotHash,
    memory_snapshot_hash: record.memorySnapshotHash, outcome_diff: record.outcomeDiff,
    ci_json: record.ci === null ? null : JSON.stringify(record.ci), write_frozen: 1,
    estimand: record.estimand, design: record.design, effect_evidence: record.effectEvidence,
    causal: record.causal ? 1 : 0, online_use: 'forbidden', irreversible_actions: record.irreversibleActions,
    replay_attempted: record.replayAttempted ? 1 : 0, snapshot_restored: record.snapshotRestored ? 1 : 0,
    status: record.status, scope_type: record.scope.type, scope_id: record.scope.id, created_at: record.createdAt,
  };
  const store = new RecallCreditStore(host.requireLedger());
  store.insertCounterfactualRun(row);
  return record;
}

export function listCounterfactualRuns(host: RecallCreditHost, filter: CounterfactualRunFilter = {}): readonly CounterfactualRun[] {
  const store = new RecallCreditStore(host.requireLedger());
  return store.listCounterfactualRunRows(filter).map(counterfactualRowToRecord);
}

/** Policy-engine settlement: only supported or high-confidence memory-defect misled attributions earn credit. */
export function settleOutcomeCredit(host: RecallCreditHost, input: MemoryCreditSettlementInput): MemoryCreditSettlement {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new MemoryError('MEMORY_INVALID_INPUT', 'credit settlement input must be an object');
  }
  const raw = input as unknown as Record<string, unknown>;
  const outcomeRef = boundedRef(raw.outcomeRef, 'outcomeRef');
  let executionContext: RecallExecutionContext;
  if (raw.executionContext === undefined || raw.executionContext === null) executionContext = 'online';
  else if (raw.executionContext === 'online' || raw.executionContext === 'offline') executionContext = raw.executionContext;
  else throw new MemoryError('MEMORY_INVALID_INPUT', 'executionContext must be online or offline');
  const soft = raw.soft === true || raw.judgeOnly === true;
  let outcomeClass: RecallAttribution['outcomeClass'] = null;
  if (raw.outcomeClass !== undefined && raw.outcomeClass !== null) {
    if (typeof raw.outcomeClass !== 'string' || !(TASK_OUTCOME_CLASSES as readonly string[]).includes(raw.outcomeClass)) {
      throw new MemoryError('MEMORY_INVALID_INPUT', 'outcomeClass is invalid');
    }
    outcomeClass = raw.outcomeClass as RecallAttribution['outcomeClass'];
  }
  const explicitTaskId = optionalRef(raw.taskId, 'taskId');
  let sharedCoalitionShares: Readonly<Record<string, number>> | null = null;
  if (raw.sharedCoalitionShares !== undefined && raw.sharedCoalitionShares !== null) {
    if (typeof raw.sharedCoalitionShares !== 'object' || Array.isArray(raw.sharedCoalitionShares)) {
      throw new MemoryError('MEMORY_INVALID_INPUT', 'sharedCoalitionShares must be a versionId -> share map');
    }
    const normalized: Record<string, number> = {};
    for (const [key, value] of Object.entries(raw.sharedCoalitionShares as Record<string, unknown>)) {
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new MemoryError('MEMORY_INVALID_INPUT', 'coalition shares must be finite non-negative numbers');
      normalized[key] = value;
    }
    sharedCoalitionShares = normalized;
  }
  const store = new RecallCreditStore(host.requireLedger());
  let attributions: RecallAttribution[];
  if (raw.attributionIds !== undefined && raw.attributionIds !== null) {
    if (!Array.isArray(raw.attributionIds) || raw.attributionIds.length > 1000) throw new MemoryError('MEMORY_INVALID_INPUT', 'attributionIds must be an array of bounded ids');
    attributions = [];
    for (const entry of raw.attributionIds) {
      const id = boundedRef(entry, 'attributionId');
      const row = store.getAttributionRow(id);
      if (row === undefined) throw new MemoryError('MEMORY_INVALID_INPUT', 'attribution not found');
      attributions.push(attributionRowToRecord(row));
    }
  } else {
    attributions = store.listAttributionRows({ outcomeRef, executionContext, limit: 1000 })
      .map(attributionRowToRecord)
      .filter((attribution) => explicitTaskId === null || attribution.taskId === explicitTaskId);
  }
  const scopedAttributions = attributions.filter((attribution) => attribution.executionContext === executionContext);
  const existing = store.listCreditRows({ outcomeRef, context: executionContext }).map(creditRowToRecord);
  if (existing.length > 0) {
    return {
      outcomeRef, y: existing[0]!.polarity, method: existing[0]!.method, credits: existing, skipped: [],
      weakOnly: false, executionContext, idempotent: true,
    };
  }
  if (soft) {
    return {
      outcomeRef, y: 0, method: 'weak-only', credits: [],
      skipped: scopedAttributions.map((attribution) => ({
        logicalId: attribution.logicalId, memoryVersionId: attribution.versionId, reason: 'soft-or-judge-only-weak-update',
      })),
      weakOnly: true, executionContext, idempotent: false,
    };
  }
  let hardSuccess: boolean;
  if (raw.hardVerifiedSuccess === true) hardSuccess = true;
  else if (raw.hardVerifiedSuccess === false) hardSuccess = false;
  else hardSuccess = outcomeClass === 'verified_success';
  let yInit: 1 | 0 | -1 = 0;
  if (hardSuccess) yInit = 1;
  else if (scopedAttributions.some((attribution) => !attribution.weakUpdate && attribution.creditEligible
    && attribution.effectLabel === 'misled' && attribution.memoryDefect && attribution.highConfidence)) yInit = -1;
  if (yInit === 0) {
    return {
      outcomeRef, y: 0, method: 'none', credits: [],
      skipped: scopedAttributions.map((attribution) => ({
        logicalId: attribution.logicalId, memoryVersionId: attribution.versionId, reason: 'outcome-not-credited',
      })),
      weakOnly: false, executionContext, idempotent: false,
    };
  }
  const allocation = allocateMemoryCredit({
    outcomeRef, y: yInit, attributions: scopedAttributions,
    preregisteredCoalition: raw.preregisteredCoalition === true,
    ...(sharedCoalitionShares === null ? {} : { sharedCoalitionShares }),
  });
  if (allocation.entries.length === 0) {
    return {
      outcomeRef, y: 0, method: 'none', credits: [], skipped: allocation.skipped,
      weakOnly: false, executionContext, idempotent: false,
    };
  }
  const createdAt = host.clock().toISOString();
  const credits: MemoryCreditRecord[] = [];
  for (const entry of allocation.entries) {
    const attribution = entry.attribution;
    const credit: MemoryCreditRecord = {
      id: host.newId('credit'), scope: attribution.scope, memoryVersionId: attribution.versionId,
      logicalId: attribution.logicalId, attributionId: attribution.id, outcomeRef,
      taskId: explicitTaskId ?? attribution.taskId, signal: entry.signal, polarity: yInit,
      weight: entry.weight, share: entry.share, independence: entry.independence, credit: entry.credit,
      attributionEvidence: attribution.effectEvidence, method: entry.method, cause: attribution.cause,
      independenceKey: attribution.independenceKey, sharedCredit: entry.sharedCredit,
      confidenceReduction: entry.confidenceReduction, context: attribution.executionContext,
      rationale: entry.rationale, createdAt,
    };
    const row: CreditRow = {
      id: credit.id, memory_version_id: credit.memoryVersionId, logical_id: credit.logicalId,
      attribution_id: credit.attributionId, outcome_ref: credit.outcomeRef, task_id: credit.taskId,
      signal: credit.signal, polarity: credit.polarity,
      weight: credit.weight, share: credit.share, independence: credit.independence, credit: credit.credit,
      attribution_evidence: credit.attributionEvidence, method: credit.method, cause: credit.cause,
      independence_key: credit.independenceKey, shared_credit: credit.sharedCredit ? 1 : 0,
      confidence_reduction: credit.confidenceReduction, context: credit.context, rationale: credit.rationale,
      scope_type: credit.scope.type, scope_id: credit.scope.id, created_at: credit.createdAt,
    };
    store.insertCreditRow(row);
    credits.push(credit);
  }
  return {
    outcomeRef, y: yInit, method: credits[0]!.method, credits, skipped: allocation.skipped,
    weakOnly: false, executionContext, idempotent: false,
  };
}

export function listMemoryCredits(host: RecallCreditHost, filter: MemoryCreditFilter = {}): readonly MemoryCreditRecord[] {
  const store = new RecallCreditStore(host.requireLedger());
  return store.listCreditRows(filter).map(creditRowToRecord);
}


/** Dirichlet (α0=(1,1,1,1)) posterior over independent-trial classes for one immutable memory version. */
export function getMemoryValuePosterior(
  host: RecallCreditHost, memoryVersionId: string, options: MemoryValuePosteriorOptions = {},
): MemoryValuePosterior {
  if (!nonEmpty(memoryVersionId)) throw new MemoryError('MEMORY_INVALID_INPUT', 'memoryVersionId must be a non-empty string');
  const versionId = memoryVersionId.trim();
  const store = new RecallCreditStore(host.requireLedger());
  const attributions = store.listAttributionRows({ memoryVersionId: versionId, limit: 1000 }).map(attributionRowToRecord);
  try {
    return computeMemoryValuePosterior(versionId, attributions, options);
  } catch (error) {
    throw new MemoryError('MEMORY_INVALID_INPUT', error instanceof Error ? error.message : 'invalid posterior options');
  }
}



function itemWhySelected(receipt: RecallReceipt, item: RecallInjectedItem): string {
  const score = item.score === null ? 'n/a' : String(item.score);
  const region = item.region ?? 'unspecified';
  const query = receipt.queryHash ?? 'none';
  return `selected by ${receipt.surface} under policy ${receipt.policyVersion} logicalId=${item.logicalId} versionId=${item.versionId}: rank=${item.rank} score=${score} region=${region} queryHash=${query}`;
}

function attributionOutcomeSummary(attribution: RecallAttribution): RecallReceiptOutcomeSummary {
  return {
    attributionId: attribution.id, outcomeRef: attribution.outcomeRef,
    effectLabel: attribution.effectLabel, effectEvidence: attribution.effectEvidence,
    contentTruth: attribution.contentTruth, cause: attribution.cause, method: attribution.method,
    confidence: attribution.confidence, costFlag: attribution.costFlag.costFlag,
  };
}

export function getRecallReceipt(host: RecallCreditHost, recallEventId: string): RecallReceiptView | undefined {
  if (!nonEmpty(recallEventId)) throw new MemoryError('MEMORY_INVALID_INPUT', 'recallEventId must be a non-empty string');
  const store = new RecallCreditStore(host.requireLedger());
  const row: RecallEventRow | undefined = store.getRecallEventRow(recallEventId.trim());
  if (row === undefined) return undefined;
  const receipt = recallEventRowToRecord(row);
  const slotUses = store.listMemoryUseRows(receipt.taskId !== null
    ? { taskId: receipt.taskId }
    : receipt.sessionId !== null
      ? { sessionId: receipt.sessionId, ...(receipt.turn === null ? {} : { turn: receipt.turn }) }
      : { recallEventId: receipt.recallEventId });
  const slot = receiptSlot(receipt);
  const candidateUses = [...new Map([
    ...store.listMemoryUseRows({ recallEventId: receipt.recallEventId }),
    ...slotUses.filter((row) => {
      const rowSlot: TurnSlot = { taskId: row.task_id, sessionId: row.session_id, turn: row.turn };
      return slotMatches(slot, rowSlot);
    }),
  ].map((row) => [row.id, row] as const)).values()].map(memoryUseRowToRecord);
  const slotAttributionRows = store.listAttributionRows(receipt.taskId !== null
    ? { taskId: receipt.taskId }
    : receipt.sessionId !== null ? { sessionId: receipt.sessionId } : { recallEventId: receipt.recallEventId });
  const candidateAttributions = [...new Map([
    ...store.listAttributionRows({ recallEventId: receipt.recallEventId }),
    ...slotAttributionRows.filter((candidate) => slotMatches(slot, {
      taskId: candidate.task_id, sessionId: candidate.session_id, turn: candidate.turn,
    })),
  ].map((candidate) => [candidate.id, candidate] as const)).values()]
    .map(attributionRowToRecord)
    .filter((attribution) => receipt.injected.some((item) => item.logicalId === attribution.logicalId && item.versionId === attribution.versionId));
  const items: RecallReceiptItemView[] = receipt.injected.map((item) => {
    const uses = candidateUses.filter((use) => use.logicalId === item.logicalId && use.versionId === item.versionId);
    const itemAttributions = candidateAttributions.filter((attribution) => attribution.logicalId === item.logicalId && attribution.versionId === item.versionId);
    const lastAttribution = itemAttributions.at(-1);
    return {
      ...item,
      readExpanded: uses.some((use) => use.useKind === 'read_expanded'),
      cited: uses.some((use) => use.useKind === 'cited'),
      applied: uses.some((use) => use.useKind === 'applied'),
      observedUse: strongestUse(uses),
      whySelected: itemWhySelected(receipt, item),
      uses,
      lastOutcome: lastAttribution === undefined ? null : attributionOutcomeSummary(lastAttribution),
    };
  });
  const allUses = [...new Map(items.flatMap((item) => item.uses).map((use) => [use.id, use] as const)).values()];
  const versionRefsFor = (kind: MemoryUseKind): string[] => [...new Set(allUses.filter((use) => use.useKind === kind).map((use) => `${use.logicalId}@${use.versionId}`))];
  const header = `recalled by ${receipt.surface} under policy ${receipt.policyVersion} for ${receipt.taskId ?? receipt.sessionId ?? 'unscoped-task'} turn=${receipt.turn ?? 'n/a'} step=${receipt.step ?? 'n/a'} queryHash=${receipt.queryHash ?? 'none'}`;
  const whySelected = items.length === 0
    ? `${header}; no rendered items`
    : `${header}; ${items.map((item) => item.whySelected).join('; ')}`;
  const outcomeSummaries: RecallReceiptOutcomeSummary[] = [...new Map(candidateAttributions.map((attribution) => [attribution.id, attributionOutcomeSummary(attribution)] as const)).values()];
  return {
    ...receipt,
    items,
    uses: allUses,
    attributions: candidateAttributions,
    explanation: {
      whySelected,
      versionRefs: receipt.injected.map((item) => `${item.logicalId}@${item.versionId}`),
      read: versionRefsFor('read_expanded'), cited: versionRefsFor('cited'), applied: versionRefsFor('applied'), outcomes: outcomeSummaries,
    },
  };
}
