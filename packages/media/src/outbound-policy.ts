/**
 * Host/operator outbound image policy (consent + license declaration).
 *
 * This is a host adapter concern (ADR-0015): it evaluates operator-supplied, explicitly opted-in
 * consent/license declarations against an OutboundCheckRequest. It is not a domain state machine and
 * never fetches media, pulls frame bytes or calls attachments. Every failure path denies: missing
 * configuration, disabled policy, missing/invalid fields, expiry, or an uncovered principal, purpose,
 * sourceKind or mediaType. Only an explicit `allowed: true` decision permits the caller to pull frames.
 */
import {
  OUTBOUND_PURPOSES,
  type CallCtx,
  type DomainErrorCode,
  type OutboundCheckRequest,
  type OutboundDecision,
  type OutboundPolicy,
} from 'dsh-copilot-contracts';
import type { OperatorOutboundPolicyConfig } from './contracts.ts';

export const OPERATOR_OUTBOUND_SOURCE_KINDS = ['local_path', 'dsh_attachment', 'derived_artifact'] as const;

const POLICY_FIELDS = new Set([
  'enabled', 'consentRecordId', 'licenseRecordId', 'purposes', 'sourceKinds', 'mediaTypes', 'principalIds', 'expiresAt',
]);
const MAX_RECORD_ID = 256;
const MAX_LIST_ITEMS = 64;
const MEDIA_TYPE_PATTERN = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/i;
const ISO_WITH_ZONE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/u;
const DENY_CODE: DomainErrorCode = 'MEDIA_CONFIRMATION_REQUIRED';

/** One structured audit record per policy decision. Emitted to the host-provided audit sink. */
export interface OperatorOutboundPolicyAuditEvent {
  readonly kind: 'operator_outbound_policy';
  readonly at: string;
  readonly allowed: boolean;
  readonly reason: string;
  readonly code?: DomainErrorCode;
  readonly configValid: boolean;
  readonly requestId?: string;
  readonly principalId?: string;
  readonly purpose?: string;
  readonly sourceKind?: string;
  readonly mediaType?: string;
  readonly mediaId?: string;
  readonly consentRecordId?: string;
  readonly licenseRecordId?: string;
  readonly expiresAt?: string;
}

export interface OperatorOutboundPolicyOptions {
  /** Host clock used for expiry checks; ISO string, epoch milliseconds or Date. Defaults to Date.now. */
  readonly now?: () => string | number | Date;
  /** Host audit sink. A throwing sink never changes the decision. */
  readonly audit?: (event: OperatorOutboundPolicyAuditEvent) => void;
}

export interface OperatorOutboundPolicy extends OutboundPolicy {
  /** False when the supplied config was rejected as a whole; every check then denies. */
  readonly configValid: boolean;
  /** Why the config was rejected; absent when configValid is true. */
  readonly invalidReason?: string;
}

interface ValidatedOperatorPolicy {
  readonly consentRecordId: string;
  readonly licenseRecordId: string;
  readonly purposes: ReadonlySet<string>;
  readonly sourceKinds: ReadonlySet<string>;
  readonly mediaTypes: ReadonlySet<string>;
  readonly principalIds: ReadonlySet<string> | null;
  readonly expiresAt: string;
  readonly expiresAtMs: number;
}

type ValidationResult =
  | { readonly ok: true; readonly policy: ValidatedOperatorPolicy }
  | { readonly ok: false; readonly reason: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function invalid(reason: string): ValidationResult {
  return { ok: false, reason };
}

function boundedString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_RECORD_ID || CONTROL_CHARS.test(trimmed)) return undefined;
  return trimmed;
}

function stringSet(value: unknown, name: string, allowed?: readonly string[], normalize?: (item: string) => string | undefined): { ok: true; value: ReadonlySet<string> } | { ok: false; reason: string } {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_LIST_ITEMS) {
    return { ok: false, reason: name + ' must be a non-empty array of at most ' + MAX_LIST_ITEMS + ' strings' };
  }
  const set = new Set<string>();
  for (const raw of value) {
    const item = boundedString(raw);
    if (item === undefined) return { ok: false, reason: name + ' must contain only non-empty bounded strings' };
    const normalized = normalize === undefined ? item : normalize(item);
    if (normalized === undefined) return { ok: false, reason: name + ' contains an unsupported value' };
    if (allowed !== undefined && !allowed.includes(normalized)) return { ok: false, reason: name + ' contains an unsupported value' };
    set.add(normalized);
  }
  return { ok: true, value: set };
}

function validateOperatorPolicyConfig(raw: unknown): ValidationResult {
  if (!isRecord(raw)) return invalid('config must be an object');
  for (const key of Object.keys(raw)) {
    if (!POLICY_FIELDS.has(key)) return invalid('unknown field "' + key.slice(0, 64) + '"');
  }
  if (raw.enabled !== true) return invalid('enabled must be boolean true (explicit opt-in)');
  const consentRecordId = boundedString(raw.consentRecordId);
  if (consentRecordId === undefined) return invalid('consentRecordId must be a non-empty string of at most ' + MAX_RECORD_ID + ' characters');
  const licenseRecordId = boundedString(raw.licenseRecordId);
  if (licenseRecordId === undefined) return invalid('licenseRecordId must be a non-empty string of at most ' + MAX_RECORD_ID + ' characters');
  const purposes = stringSet(raw.purposes, 'purposes', OUTBOUND_PURPOSES);
  if (!purposes.ok) return invalid(purposes.reason);
  const sourceKinds = stringSet(raw.sourceKinds, 'sourceKinds', OPERATOR_OUTBOUND_SOURCE_KINDS);
  if (!sourceKinds.ok) return invalid(sourceKinds.reason);
  const mediaTypes = stringSet(raw.mediaTypes, 'mediaTypes', undefined, (item) => MEDIA_TYPE_PATTERN.test(item) && item.length <= 128 ? item.toLowerCase() : undefined);
  if (!mediaTypes.ok) return invalid(mediaTypes.reason);
  let principalIds: ReadonlySet<string> | null = null;
  if (raw.principalIds !== undefined) {
    const principals = stringSet(raw.principalIds, 'principalIds');
    if (!principals.ok) return invalid(principals.reason);
    principalIds = principals.value;
  }
  if (typeof raw.expiresAt !== 'string' || !ISO_WITH_ZONE.test(raw.expiresAt)) {
    return invalid('expiresAt must be an ISO-8601 timestamp with a timezone (for example 2099-01-01T00:00:00.000Z)');
  }
  const expiresAtMs = Date.parse(raw.expiresAt);
  if (!Number.isFinite(expiresAtMs)) return invalid('expiresAt must be a valid ISO-8601 timestamp');
  return {
    ok: true,
    policy: {
      consentRecordId,
      licenseRecordId,
      purposes: purposes.value,
      sourceKinds: sourceKinds.value,
      mediaTypes: mediaTypes.value,
      principalIds,
      expiresAt: raw.expiresAt,
      expiresAtMs,
    },
  };
}

function readNowMs(now: () => string | number | Date): number {
  try {
    const value = now();
    if (value instanceof Date) return value.getTime();
    if (typeof value === 'number') return value;
    if (typeof value === 'string') return Date.parse(value);
    return Number.NaN;
  } catch {
    return Number.NaN;
  }
}

function safeString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 && value.length <= 512 ? value : undefined;
}

/**
 * Build the operator consent/license OutboundPolicy from plugin config. Invalid config is not
 * silently defaulted: it produces a policy that denies every request and audits the reason.
 */
export function createOperatorOutboundPolicy(config: unknown, options: OperatorOutboundPolicyOptions = {}): OperatorOutboundPolicy {
  const validation = validateOperatorPolicyConfig(config);
  const now = options.now ?? (() => Date.now());
  const audit = options.audit;
  const policy = validation.ok ? validation.policy : undefined;
  const invalidReason = validation.ok ? undefined : validation.reason;

  const check = async (request: OutboundCheckRequest, ctx: CallCtx): Promise<OutboundDecision> => {
    const nowMs = readNowMs(now);
    const at = Number.isFinite(nowMs) ? new Date(nowMs).toISOString() : new Date(0).toISOString();
    const requestId = safeString((ctx as { readonly requestId?: unknown } | undefined)?.requestId);
    const principalId = safeString((request as { readonly principalId?: unknown } | undefined)?.principalId);
    const purpose = safeString((request as { readonly purpose?: unknown } | undefined)?.purpose);
    const sourceKind = safeString((request as { readonly sourceKind?: unknown } | undefined)?.sourceKind);
    const mediaType = safeString((request as { readonly mediaType?: unknown } | undefined)?.mediaType);
    const mediaId = safeString((request as { readonly mediaId?: unknown } | undefined)?.mediaId);
    const kind = (request as { readonly kind?: unknown } | undefined)?.kind;

    let decision: OutboundDecision;
    if (policy === undefined) {
      decision = { allowed: false, code: DENY_CODE, reason: 'operator outbound policy is invalid: ' + (invalidReason ?? 'unknown configuration error') };
    } else if (kind !== 'image') {
      decision = { allowed: false, code: DENY_CODE, reason: 'operator outbound policy only covers image outbound checks' };
    } else if (principalId === undefined) {
      decision = { allowed: false, code: DENY_CODE, reason: 'operator outbound policy request has no authenticated principal' };
    } else if (purpose === undefined || sourceKind === undefined) {
      decision = { allowed: false, code: DENY_CODE, reason: 'operator outbound policy request is missing purpose or sourceKind' };
    } else if (mediaType === undefined) {
      decision = { allowed: false, code: DENY_CODE, reason: 'operator outbound policy request has no mediaType to cover' };
    } else if (!Number.isFinite(nowMs)) {
      decision = { allowed: false, code: DENY_CODE, reason: 'operator outbound policy clock is unavailable; consent expiry cannot be verified' };
    } else if (nowMs >= policy.expiresAtMs) {
      decision = { allowed: false, code: DENY_CODE, reason: 'operator outbound consent expired at ' + policy.expiresAt };
    } else if (policy.principalIds !== null && !policy.principalIds.has(principalId)) {
      decision = { allowed: false, code: DENY_CODE, reason: 'principal "' + principalId + '" is not covered by the operator outbound consent' };
    } else if (!policy.purposes.has(purpose)) {
      decision = { allowed: false, code: DENY_CODE, reason: 'purpose "' + purpose + '" is not covered by the operator outbound consent' };
    } else if (!policy.sourceKinds.has(sourceKind)) {
      decision = { allowed: false, code: DENY_CODE, reason: 'sourceKind "' + sourceKind + '" is not covered by the operator outbound consent' };
    } else if (!policy.mediaTypes.has(mediaType.toLowerCase())) {
      decision = { allowed: false, code: DENY_CODE, reason: 'mediaType "' + mediaType + '" is not covered by the operator outbound consent' };
    } else {
      decision = {
        allowed: true,
        reason: 'operator outbound consent record "' + policy.consentRecordId + '" and license record "' + policy.licenseRecordId + '" allow ' + purpose + '/' + sourceKind + '/' + mediaType + ' for principal "' + principalId + '" until ' + policy.expiresAt,
      };
    }

    if (audit !== undefined) {
      try {
        audit({
          kind: 'operator_outbound_policy',
          at,
          allowed: decision.allowed,
          reason: decision.reason ?? '',
          ...(decision.code === undefined ? {} : { code: decision.code }),
          configValid: policy !== undefined,
          ...(requestId === undefined ? {} : { requestId }),
          ...(principalId === undefined ? {} : { principalId }),
          ...(purpose === undefined ? {} : { purpose }),
          ...(sourceKind === undefined ? {} : { sourceKind }),
          ...(mediaType === undefined ? {} : { mediaType }),
          ...(mediaId === undefined ? {} : { mediaId }),
          ...(policy === undefined ? {} : { consentRecordId: policy.consentRecordId, licenseRecordId: policy.licenseRecordId, expiresAt: policy.expiresAt }),
        });
      } catch { /* audit sink failures never change the fail-closed decision */ }
    }
    return decision;
  };

  return {
    configValid: policy !== undefined,
    ...(invalidReason === undefined ? {} : { invalidReason }),
    check,
  };
}

/** Type-only re-export kept next to the policy so host config can be typed without importing contracts.ts. */
export type { OperatorOutboundPolicyConfig };
