/** T06 ClarificationGate: the only optional question, off by default (neverAsk=true). */
import { MemoryError, type MemoryScope, type MemoryScopeInput } from './contracts.ts';
import { getLedgerDatabase } from './ledger-database.ts';
import type { MemoryLedger } from './ledger.ts';
import {
  CLARIFICATION_GATE_DEFAULT_ACTION,
  CLARIFICATION_GATE_DEFAULT_TTL_MS,
  CLARIFICATION_GATE_ELIGIBLE_CONFLICT_TYPES,
  CLARIFICATION_GATE_EXPLICIT_AUTHORITIES,
  CLARIFICATION_GATE_NEVER_ASK_CONFIG_REF,
  CLARIFICATION_GATE_POLICY_VERSION,
  CLARIFICATION_GATE_QUESTION_TEXT,
  type ClarificationGate,
  type ClarificationGateFilter,
  type ClarificationGateRequest,
  type ClarificationGateRequestResult,
  type ClarificationGateResponse,
  type ClarificationGateResponseInput,
  type ClarificationGateResponseKind,
  type ClarificationGateResolution,
  type ZeroQuestionPolicy,
} from './promotion-policy-contracts.ts';
import { insertPolicyDecision } from './promotion-policy-service.ts';
import { nowIso } from './service-utils.ts';

export interface ClarificationGateHost {
  readonly clock: () => Date;
  readonly config: { readonly neverAsk: boolean };
  newId(prefix: string): string;
  requireLedger(): MemoryLedger;
}

interface GateRow {
  readonly id: string;
  readonly task_tree_id: string;
  readonly action_ref: string;
  readonly action_reversibility: string;
  readonly action_impact: string;
  readonly claim_version_ref: string;
  readonly conflict_refs_json: string;
  readonly trigger_code: string;
  readonly question_text: string;
  readonly anchor_text: string;
  readonly channel: string;
  readonly asked_at: string;
  readonly expires_at: string;
  readonly default_action: string;
  readonly response_kind: string | null;
  readonly response_text_ref: string | null;
  readonly response_answered_at: string | null;
  readonly resolution: string;
  readonly policy_version: string;
  readonly recipient: string;
  readonly blocking: number;
  readonly answer_effect: string;
  readonly never_ask_config_ref: string;
  readonly scope_type: string | null;
  readonly scope_id: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

const RESPONSE_KINDS: readonly ClarificationGateResponseKind[] = ['yes', 'no', 'unknown', 'no_answer'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function gateRowToRecord(row: GateRow): ClarificationGate {
  let conflictRefs: readonly string[] = [];
  try {
    const parsed: unknown = JSON.parse(row.conflict_refs_json);
    if (Array.isArray(parsed)) conflictRefs = parsed.filter((entry): entry is string => typeof entry === 'string');
  } catch { /* malformed audit json */ }
  return {
    id: row.id,
    taskTreeId: row.task_tree_id,
    actionRef: row.action_ref,
    actionReversibility: row.action_reversibility as 'irreversible',
    actionImpact: row.action_impact as 'high',
    claimVersionRef: row.claim_version_ref,
    conflictRefs,
    triggerCode: row.trigger_code,
    questionText: CLARIFICATION_GATE_QUESTION_TEXT,
    anchorText: row.anchor_text,
    channel: row.channel,
    askedAt: row.asked_at,
    expiresAt: row.expires_at,
    defaultAction: CLARIFICATION_GATE_DEFAULT_ACTION,
    response: { kind: row.response_kind as ClarificationGateResponseKind | null, textRef: row.response_text_ref, answeredAt: row.response_answered_at },
    resolution: row.resolution as ClarificationGateResolution,
    policyVersion: row.policy_version,
    recipient: row.recipient,
    blocking: true,
    answerEffect: row.answer_effect,
    neverAskConfigRef: row.never_ask_config_ref,
    scope: row.scope_type === null || row.scope_id === null ? null : { type: row.scope_type as MemoryScope['type'], id: row.scope_id },
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function getGateRow(host: ClarificationGateHost, id: string): GateRow | undefined {
  const db = getLedgerDatabase(host.requireLedger());
  return db.prepare('SELECT * FROM clarification_gates WHERE id = ?').get(id) as unknown as GateRow | undefined;
}

export function getClarificationGate(host: ClarificationGateHost, id: string): ClarificationGate | undefined {
  if (typeof id !== 'string' || id.length === 0) return undefined;
  const row = getGateRow(host, id);
  return row === undefined ? undefined : gateRowToRecord(row);
}

export function listClarificationGates(host: ClarificationGateHost, filter: ClarificationGateFilter = {}): readonly ClarificationGate[] {
  const db = getLedgerDatabase(host.requireLedger());
  const where: string[] = [];
  const args: unknown[] = [];
  if (filter.taskTreeId !== undefined) { where.push('task_tree_id = ?'); args.push(filter.taskTreeId); }
  if (filter.resolution !== undefined) { where.push('resolution = ?'); args.push(filter.resolution); }
  const limit = typeof filter.limit === 'number' && Number.isFinite(filter.limit) && filter.limit > 0 ? Math.min(1000, Math.trunc(filter.limit)) : 200;
  const clause = where.length === 0 ? '' : ' WHERE ' + where.join(' AND ');
  const rows = db.prepare('SELECT * FROM clarification_gates' + clause + ' ORDER BY created_at ASC, rowid ASC LIMIT ?').all(...args, limit) as unknown as GateRow[];
  return rows.map(gateRowToRecord);
}

/** Yes is the only response that allows the irreversible action; silence/timeout/close is never consent. */
export function clarificationGateAllowsIrreversibleAction(gate: ClarificationGate): boolean {
  return gate.resolution === 'confirmed' && gate.response.kind === 'yes';
}

export function getZeroQuestionPolicy(host: ClarificationGateHost): ZeroQuestionPolicy {
  const neverAsk = host.config.neverAsk !== false;
  return {
    neverAsk,
    candidateApprovalQueue: 'removed',
    candidateApprovalRequired: false,
    clarificationGateEnabled: neverAsk !== true,
    clarificationGateConflictTypes: [...CLARIFICATION_GATE_ELIGIBLE_CONFLICT_TYPES],
    questionText: CLARIFICATION_GATE_QUESTION_TEXT,
    maxPerTaskTree: 1,
    defaultAction: CLARIFICATION_GATE_DEFAULT_ACTION,
    neverAskConfigRef: CLARIFICATION_GATE_NEVER_ASK_CONFIG_REF,
  };
}

function gateCountForTaskTree(host: ClarificationGateHost, taskTreeId: string): number {
  const db = getLedgerDatabase(host.requireLedger());
  const row = db.prepare('SELECT COUNT(*) AS n FROM clarification_gates WHERE task_tree_id = ?').get(taskTreeId) as { readonly n?: number } | undefined;
  return Number(row?.n ?? 0);
}

function auditSuppressed(
  host: ClarificationGateHost, reason: string, input: ClarificationGateRequest | null, scope: MemoryScope | null,
): string {
  const decision = insertPolicyDecision(host, {
    kind: 'clarification_gate', decisionCode: 'clarification_gate_' + reason, applied: false,
    triggerKind: 'clarification_gate', triggerRef: null, evidenceRefs: [],
    reason: 'clarification gate not shown: ' + reason, scope,
  });
  return decision.id;
}

export function requestClarificationGate(host: ClarificationGateHost, rawInput: ClarificationGateRequest): ClarificationGateRequestResult {
  if (!isRecord(rawInput)) throw new MemoryError('MEMORY_INVALID_INPUT', 'clarification gate request must be an object');
  const input = rawInput as unknown as Record<string, unknown>;
  const taskTreeId = typeof input.taskTreeId === 'string' ? input.taskTreeId.trim() : '';
  const actionRef = typeof input.actionRef === 'string' ? input.actionRef.trim() : '';
  const claimVersionRef = typeof input.claimVersionRef === 'string' ? input.claimVersionRef.trim() : '';
  const anchorText = typeof input.anchorText === 'string' ? input.anchorText.trim() : '';
  let scope: MemoryScope | null = null;
  const rawScope = input.scope;
  if (isRecord(rawScope) && typeof rawScope.type === 'string' && typeof rawScope.id === 'string') {
    scope = { type: rawScope.type as MemoryScope['type'], id: rawScope.id };
  }
  const suppress = (reason: string, outcome: ClarificationGateRequestResult['actionOutcome'] = 'safe_fallback'): ClarificationGateRequestResult => {
    const auditId = auditSuppressed(host, reason, rawInput, scope);
    return {
      created: false, reason, gate: null, blocking: false, questionShown: false, actionOutcome: outcome,
      defaultAction: CLARIFICATION_GATE_DEFAULT_ACTION, auditId,
    };
  };

  if (host.config.neverAsk !== false) return suppress('never_ask_enabled');
  if (taskTreeId.length === 0 || actionRef.length === 0 || claimVersionRef.length === 0 || anchorText.length === 0) {
    return suppress('invalid_request');
  }
  const conflictType = input.conflictType;
  if (conflictType === 'factual') return suppress('factual_conflict_never_asks');
  if (typeof conflictType !== 'string' || !(CLARIFICATION_GATE_ELIGIBLE_CONFLICT_TYPES as readonly string[]).includes(conflictType)) {
    return suppress('conflict_type_not_eligible');
  }
  if (input.actionReversibility !== 'irreversible') return suppress('action_reversible_not_blocked', 'reversible_allowed');
  if (input.actionImpact !== 'high') return suppress('action_not_high_impact');
  if (input.highConfidence !== true) return suppress('not_high_confidence');
  if (input.noSafeDefault !== true) return suppress('safe_default_exists');
  if (typeof input.conflictingAuthority !== 'string'
    || !(CLARIFICATION_GATE_EXPLICIT_AUTHORITIES as readonly string[]).includes(input.conflictingAuthority)) {
    return suppress('conflicting_authority_not_explicit_normative');
  }
  const channel = typeof input.channel === 'string' ? input.channel.trim() : '';
  if (channel.length === 0) return suppress('no_host_ui');
  if (gateCountForTaskTree(host, taskTreeId) >= 1) return suppress('task_tree_limit_reached');

  const now = host.clock();
  const nowIsoText = now.toISOString();
  let expiresAt: string;
  if (typeof input.expiresAt === 'string' && input.expiresAt.length > 0) {
    const parsed = Date.parse(input.expiresAt);
    if (!Number.isFinite(parsed)) throw new MemoryError('MEMORY_INVALID_INPUT', 'clarification gate expiresAt must be an ISO timestamp');
    expiresAt = new Date(parsed).toISOString();
  } else {
    expiresAt = new Date(now.getTime() + CLARIFICATION_GATE_DEFAULT_TTL_MS).toISOString();
  }
  const conflictRefs = Array.isArray(input.conflictRefs)
    ? input.conflictRefs.filter((entry): entry is string => typeof entry === 'string').slice(0, 64)
    : [];
  const triggerCode = typeof input.triggerCode === 'string' && input.triggerCode.trim().length > 0
    ? input.triggerCode.trim().slice(0, 128) : 'irreversible_high_impact_normative_conflict';
  const recipient = typeof input.recipient === 'string' && input.recipient.trim().length > 0 ? input.recipient.trim().slice(0, 128) : 'owner';
  const id = host.newId('cgate');
  const db = getLedgerDatabase(host.requireLedger());
  db.prepare(`INSERT INTO clarification_gates(
    id, task_tree_id, action_ref, action_reversibility, action_impact, claim_version_ref, conflict_refs_json,
    trigger_code, question_text, anchor_text, channel, asked_at, expires_at, default_action, response_kind,
    response_text_ref, response_answered_at, resolution, policy_version, recipient, blocking, answer_effect,
    never_ask_config_ref, scope_type, scope_id, created_at, updated_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, 'pending', ?, ?, 1, ?, ?, ?, ?, ?, ?)`).run(
    id, taskTreeId, actionRef, 'irreversible', 'high', claimVersionRef, JSON.stringify(conflictRefs), triggerCode,
    CLARIFICATION_GATE_QUESTION_TEXT, anchorText, channel, nowIsoText, expiresAt, CLARIFICATION_GATE_DEFAULT_ACTION,
    CLARIFICATION_GATE_POLICY_VERSION, recipient, 'awaiting_response_no_action_yet', CLARIFICATION_GATE_NEVER_ASK_CONFIG_REF,
    scope?.type ?? null, scope?.id ?? null, nowIsoText, nowIsoText,
  );
  const decision = insertPolicyDecision(host, {
    kind: 'clarification_gate', decisionCode: 'clarification_gate_created', applied: true,
    triggerKind: 'clarification_gate', triggerRef: id, evidenceRefs: [], reason: 'optional normative clarification gate created; action blocked pending an explicit yes',
    scope,
  });
  const row = getGateRow(host, id) as GateRow;
  return {
    created: true, reason: 'gate_created', gate: gateRowToRecord(row), blocking: true, questionShown: true,
    actionOutcome: 'pending', defaultAction: CLARIFICATION_GATE_DEFAULT_ACTION, auditId: decision.id,
  };
}

function updateGateOutcome(
  host: ClarificationGateHost, row: GateRow, fields: { resolution: ClarificationGateResolution; responseKind?: ClarificationGateResponseKind | null; textRef?: string | null; answeredAt?: string | null; answerEffect: string },
): ClarificationGate {
  const db = getLedgerDatabase(host.requireLedger());
  const now = nowIso(host.clock);
  db.prepare(`UPDATE clarification_gates SET resolution = ?, response_kind = ?, response_text_ref = ?, response_answered_at = ?, answer_effect = ?, updated_at = ? WHERE id = ?`).run(
    fields.resolution, fields.responseKind ?? row.response_kind, fields.textRef ?? row.response_text_ref,
    fields.answeredAt ?? row.response_answered_at, fields.answerEffect, now, row.id,
  );
  return gateRowToRecord(getGateRow(host, row.id) as GateRow);
}

export function respondClarificationGate(host: ClarificationGateHost, id: string, input: ClarificationGateResponseInput): ClarificationGate {
  const row = getGateRow(host, id);
  if (row === undefined) throw new MemoryError('MEMORY_NOT_FOUND', 'clarification gate not found');
  if (!isRecord(input)) throw new MemoryError('MEMORY_INVALID_INPUT', 'clarification gate response must be an object');
  const kind = input.kind;
  if (typeof kind !== 'string' || !RESPONSE_KINDS.includes(kind as ClarificationGateResponseKind)) {
    throw new MemoryError('MEMORY_INVALID_INPUT', 'clarification gate response kind must be yes, no, unknown or no_answer');
  }
  if (row.resolution !== 'pending') return gateRowToRecord(row);
  const now = host.clock();
  if (Date.parse(row.expires_at) <= now.getTime()) {
    return updateGateOutcome(host, row, { resolution: 'expired', answerEffect: 'timeout_is_not_consent_skip_irreversible' });
  }
  const textRef = typeof input.textRef === 'string' && input.textRef.trim().length > 0 ? input.textRef.trim().slice(0, 512) : null;
  const answeredAt = now.toISOString();
  if (kind === 'yes') {
    const gate = updateGateOutcome(host, row, { resolution: 'confirmed', responseKind: 'yes', textRef, answeredAt, answerEffect: 'yes_confirms_normative_conflict_only' });
    insertPolicyDecision(host, { kind: 'clarification_gate', decisionCode: 'clarification_gate_answered_yes', applied: true, triggerKind: 'clarification_gate', triggerRef: id, evidenceRefs: [], reason: 'yes confirms the normative conflict; the irreversible action may be released', scope: gate.scope });
    return gate;
  }
  if (kind === 'no') {
    const gate = updateGateOutcome(host, row, { resolution: 'blocked', responseKind: 'no', textRef, answeredAt, answerEffect: 'no_blocks_action_and_triggers_revision' });
    insertPolicyDecision(host, { kind: 'clarification_gate', decisionCode: 'clarification_gate_answered_no', applied: true, triggerKind: 'clarification_gate', triggerRef: id, evidenceRefs: [], reason: 'no blocks the action and triggers revision', scope: gate.scope });
    return gate;
  }
  const gate = updateGateOutcome(host, row, {
    resolution: 'unconfirmed', responseKind: kind as ClarificationGateResponseKind, textRef, answeredAt,
    answerEffect: kind === 'unknown' ? 'unknown_is_not_consent_safe_fallback' : 'no_answer_is_not_consent_safe_fallback',
  });
  insertPolicyDecision(host, { kind: 'clarification_gate', decisionCode: 'clarification_gate_answered_' + kind, applied: false, triggerKind: 'clarification_gate', triggerRef: id, evidenceRefs: [], reason: 'not a confirmation; the irreversible action must not execute (safe fallback/safe stop)', scope: gate.scope });
  return gate;
}

export function expireClarificationGates(host: ClarificationGateHost): readonly ClarificationGate[] {
  const db = getLedgerDatabase(host.requireLedger());
  const now = nowIso(host.clock);
  const rows = db.prepare("SELECT * FROM clarification_gates WHERE resolution = 'pending' AND expires_at <= ? ORDER BY id ASC").all(now) as unknown as GateRow[];
  const out: ClarificationGate[] = [];
  for (const row of rows) {
    out.push(updateGateOutcome(host, row, { resolution: 'expired', answerEffect: 'timeout_is_not_consent_skip_irreversible' }));
  }
  return out;
}

export function closeClarificationGate(host: ClarificationGateHost, id: string): ClarificationGate {
  const row = getGateRow(host, id);
  if (row === undefined) throw new MemoryError('MEMORY_NOT_FOUND', 'clarification gate not found');
  if (row.resolution !== 'pending') return gateRowToRecord(row);
  return updateGateOutcome(host, row, { resolution: 'closed', answerEffect: 'closed_is_not_consent_safe_fallback' });
}
