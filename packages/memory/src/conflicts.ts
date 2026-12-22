/** Pure conflict detection and source-authority classification shared by service write paths. */
import type {
  ConflictSourceClass,
  MemoryConflictParty,
  MemoryKind,
  MemoryStatus,
  PredicatePolicy,
} from './contracts.ts';
import { getPredicatePolicy } from './policy.ts';

export interface ClaimKey {
  readonly key: string;
  readonly value: string;
}

/** Deterministic, local-only key/value probe used for conflict detection. */
export function claimKeyForContent(content: string): ClaimKey | undefined {
  const normalized = content.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim()
    .replace(/[。.!！?？;；,，]+$/u, '');
  if (normalized.length === 0) return undefined;
  for (const delimiter of [':', '=', '→', '->']) {
    const index = normalized.indexOf(delimiter);
    if (index >= 2) {
      const key = normalized.slice(0, index).trim();
      const value = normalized.slice(index + delimiter.length).trim();
      if (key.length >= 2 && value.length > 0) return { key, value };
    }
  }
  for (const copula of [' is ', ' are ', ' should be ', ' must be ', '是', '为']) {
    const index = normalized.indexOf(copula);
    if (index >= 2) {
      const key = normalized.slice(0, index).trim();
      const value = normalized.slice(index + copula.length).trim();
      if (key.length >= 2 && value.length > 0) return { key, value };
    }
  }
  const useMatch = /^(.{2,80}?)\s*(?:使用|采用|用)\s+(.+)$/u.exec(normalized);
  if (useMatch !== null && useMatch[1] !== undefined && useMatch[2] !== undefined) {
    const key = useMatch[1].trim();
    const value = useMatch[2].trim();
    if (key.length >= 2 && value.length > 0) return { key, value };
  }
  return { key: normalized, value: normalized };
}

const AUTHORITATIVE_TOOL_TRUSTS: ReadonlySet<string> = new Set([
  'tool_observation',
  'file_observation',
  'tool_result',
  'authoritative_tool',
  'authoritative_tool_observation',
  'authoritative_observation',
  'authoritative_tool_result',
  'authoritative',
  'verified_tool',
  'tool_verified',
  'verified_tool_observation',
  'tool_authoritative',
]);

const USER_DIRECT_TRUSTS: ReadonlySet<string> = new Set(['user_direct', 'user']);

const LOW_TRUSTS: ReadonlySet<string> = new Set([
  'model_inference',
  'model_inferred',
  'model_submitted',
  'assistant_final',
  'assistant_reply',
  'assistant',
  'low_trust',
  'inferred',
  'inference',
  'external_untrusted',
  'unverified',
]);

function normalizedTrust(value: string | undefined | null): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

export function isAuthoritativeToolSource(value: string | undefined | null): boolean {
  return AUTHORITATIVE_TOOL_TRUSTS.has(normalizedTrust(value));
}

export function isDirectUserSource(value: string | undefined | null): boolean {
  return USER_DIRECT_TRUSTS.has(normalizedTrust(value));
}

/** Classify source trust/origin into a small deterministic authority ordering. */
export function classifySourceClass(
  sourceTrust: string | undefined | null,
  origin?: string | undefined | null,
): ConflictSourceClass {
  const trust = normalizedTrust(sourceTrust);
  const sourceOrigin = normalizedTrust(origin);
  if (isAuthoritativeToolSource(trust) || isAuthoritativeToolSource(sourceOrigin)) return 'authoritative_tool';
  if (isDirectUserSource(trust) || isDirectUserSource(sourceOrigin)) return 'user_direct';
  if (LOW_TRUSTS.has(trust) || LOW_TRUSTS.has(sourceOrigin)) return 'low_trust';
  if (trust.length === 0 && sourceOrigin.length === 0) return 'low_trust';
  return 'other';
}

export interface ConflictCandidate {
  readonly kind: string;
  readonly predicate?: string | null | undefined;
  readonly content: string;
}

function normalizedClaimText(content: string): string {
  return content.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim();
}

/**
 * Whether two commitments in the same logical claim space conflict. A controlled functional
 * predicate conflicts whenever its value differs; otherwise the deterministic claim-key probe
 * requires the same subject key and a different value (so equal statements never conflict).
 */
export function commitmentsConflict(
  left: ConflictCandidate,
  right: ConflictCandidate,
  preferredPolicy?: PredicatePolicy | undefined,
): boolean {
  if (left.kind !== right.kind) return false;
  if (normalizedClaimText(left.content) === normalizedClaimText(right.content)) return false;
  const leftPredicate = left.predicate ?? undefined;
  const rightPredicate = right.predicate ?? undefined;
  if (leftPredicate !== undefined && leftPredicate === rightPredicate) {
    const policy = preferredPolicy ?? getPredicatePolicy(leftPredicate);
    if (policy?.cardinality === 'functional') return true;
  }
  const leftClaim = claimKeyForContent(left.content);
  const rightClaim = claimKeyForContent(right.content);
  if (leftClaim === undefined || rightClaim === undefined) return false;
  return leftClaim.key === rightClaim.key && leftClaim.value !== rightClaim.value;
}

export interface PartyRowLike {
  readonly id: string;
  readonly kind: string;
  readonly status: string;
  readonly content: string;
  readonly excerpt: string;
  readonly source_trust: string;
  readonly valid_from: string | null;
  readonly valid_to: string | null;
  readonly asserted_at: string;
  readonly recorded_at: string;
}

export function partyFromRow(row: PartyRowLike, role: 'existing' | 'incoming'): MemoryConflictParty {
  return {
    commitmentId: row.id,
    role,
    status: row.status as MemoryStatus,
    kind: row.kind as MemoryKind,
    sourceTrust: row.source_trust,
    sourceClass: classifySourceClass(row.source_trust),
    excerpt: row.excerpt,
    ...(row.valid_from === null ? {} : { validFrom: row.valid_from }),
    ...(row.valid_to === null ? {} : { validTo: row.valid_to }),
    assertedAt: row.asserted_at,
    recordedAt: row.recorded_at,
  };
}
