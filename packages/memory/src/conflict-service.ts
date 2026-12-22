/** T11 (#48) conflict orchestration: pure per-type table -> policy-engine conflict case -> record transitions / optional experiment. */
import { MemoryError, type MemoryCaller, type MemoryScope, type MemoryScopeFilter } from './contracts.ts';
import type { MemoryLedger } from './ledger.ts';
import { getLedgerDatabase } from './ledger-database.ts';
import { requireCaller, resolveRequestedScope, resolveScopeFilter, scopeKeyOfRow, visibleScopeKeys } from './scope.ts';
import { getRecordHeader, getRecordVersionRow } from './memory-record-store.ts';
import { claimKeyForContent } from './conflicts.ts';
import { recordConflictDecision, listConflictCaseRows } from './promotion-policy-service.ts';
import { evaluateConflict, CONFLICT_POLICY_TABLE } from './conflict-adjudication.ts';
import { createWorldExperiment } from './world-experiment-service.ts';
import type {
  ConflictAdjudicationInput, ConflictAdjudicationResult, ConflictCase, ConflictCaseListOptions, ConflictClaimInput,
  ConflictEvaluation, ConflictPolicyTable, ConflictTransitionInput, PolicyConflictRecordInput, WorldExperiment,
} from './entities-conflicts-contracts.ts';
import { CONFLICT_POLICY_VERSION } from './entities-conflicts-contracts.ts';

export interface ConflictHost {
  readonly clock: () => Date;
  newId(prefix: string): string;
  requireLedger(): MemoryLedger;
}

interface RecordLookup {
  readonly logicalId: string;
  readonly latestVersionId: string;
  readonly scope: MemoryScope;
  readonly authorityClass: string;
  readonly assertedAt: string;
  readonly validFrom: string | null;
  readonly validTo: string | null;
}

function lookupRecord(db: ReturnType<typeof getLedgerDatabase>, ref: string): RecordLookup | undefined {
  const versionRow = getRecordVersionRow(db, ref);
  if (versionRow !== undefined) {
    const header = getRecordHeader(db, versionRow.logical_id);
    if (header === undefined) return undefined;
    const app = parseObj(versionRow.applicability_json);
    const prov = parseObj(versionRow.provenance_json);
    return {
      logicalId: versionRow.logical_id, latestVersionId: header.latest_version_id,
      scope: { type: versionRow.scope_type as MemoryScope['type'], id: versionRow.scope_id },
      authorityClass: versionRow.authority_class, assertedAt: typeof prov.createdAt === 'string' ? prov.createdAt : versionRow.created_at,
      validFrom: typeof app.validFrom === 'string' ? app.validFrom : null,
      validTo: typeof app.validTo === 'string' ? app.validTo : null,
    };
  }
  const header = getRecordHeader(db, ref);
  if (header === undefined) return undefined;
  const latest = getRecordVersionRow(db, header.latest_version_id);
  if (latest === undefined) return undefined;
  const app = parseObj(latest.applicability_json);
  const prov = parseObj(latest.provenance_json);
  return {
    logicalId: latest.logical_id, latestVersionId: latest.version_id,
    scope: { type: latest.scope_type as MemoryScope['type'], id: latest.scope_id },
    authorityClass: latest.authority_class, assertedAt: typeof prov.createdAt === 'string' ? prov.createdAt : latest.created_at,
    validFrom: typeof app.validFrom === 'string' ? app.validFrom : null,
    validTo: typeof app.validTo === 'string' ? app.validTo : null,
  };
}

function parseObj(value: string | null): Record<string, unknown> {
  if (value === null) return {};
  try {
    const parsed: unknown = JSON.parse(value);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch { /* malformed derived json */ }
  return {};
}

/** Validate + enrich claims from the authoritative memory record store (same-scope enforced). */
function prepareClaims(db: ReturnType<typeof getLedgerDatabase>, scope: MemoryScope, claims: readonly ConflictClaimInput[]): {
  readonly claims: readonly ConflictClaimInput[];
  readonly lookups: ReadonlyMap<string, RecordLookup>;
} {
  if (!Array.isArray(claims) || claims.length !== 2) throw new MemoryError('MEMORY_INVALID_INPUT', 'a conflict adjudication requires exactly two claims');
  const seen = new Set<string>();
  const lookups = new Map<string, RecordLookup>();
  const prepared: ConflictClaimInput[] = [];
  for (const raw of claims) {
    if (raw === null || typeof raw !== 'object') throw new MemoryError('MEMORY_INVALID_INPUT', 'conflict claim must be an object');
    if (typeof raw.ref !== 'string' || raw.ref.trim().length === 0 || raw.ref.length > 512) throw new MemoryError('MEMORY_INVALID_INPUT', 'conflict claim ref must be a non-empty bounded string');
    if (seen.has(raw.ref)) throw new MemoryError('MEMORY_INVALID_INPUT', 'conflict claim refs must be distinct');
    seen.add(raw.ref);
    if (typeof raw.claim !== 'string' || raw.claim.trim().length === 0) throw new MemoryError('MEMORY_INVALID_INPUT', 'conflict claim text is required');
    if (raw.claim.length > 4000) throw new MemoryError('MEMORY_INVALID_INPUT', 'conflict claim text is too long');
    const lookup = lookupRecord(db, raw.ref);
    if (lookup !== undefined) {
      if (lookup.scope.type !== scope.type || lookup.scope.id !== scope.id) {
        throw new MemoryError('MEMORY_SCOPE_INVALID', 'conflict claims can only be adjudicated within one scope; cross-scope conflicts are never merged');
      }
      lookups.set(raw.ref, lookup);
    }
    prepared.push({
      ...raw,
      authorityClass: raw.authorityClass ?? lookup?.authorityClass,
      assertedAt: raw.assertedAt ?? lookup?.assertedAt,
      validFrom: raw.validFrom ?? lookup?.validFrom ?? undefined,
      validTo: raw.validTo ?? lookup?.validTo ?? undefined,
    });
  }
  return { claims: prepared, lookups };
}

/** Adjudicate one conflict. The per-type table is the pure evaluator; the policy engine is the only writer. */
export function adjudicateConflict(host: ConflictHost, input: ConflictAdjudicationInput, caller: MemoryCaller): ConflictAdjudicationResult {
  const resolvedCaller = requireCaller(caller);
  if (input === null || typeof input !== 'object') throw new MemoryError('MEMORY_INVALID_INPUT', 'conflict adjudication input must be an object');
  const scope = resolveRequestedScope(input.scope, resolvedCaller);
  const db = getLedgerDatabase(host.requireLedger());
  const { claims, lookups } = prepareClaims(db, scope, input.claims);
  let evaluation: ConflictEvaluation;
  try {
    evaluation = evaluateConflict({ ...input, scope, claims });
  } catch (error) {
    throw new MemoryError('MEMORY_INVALID_INPUT', error instanceof Error ? error.message : 'invalid conflict adjudication input');
  }
  const now = host.clock().toISOString();
  const claimRefs = claims.map((claim) => claim.ref);
  const authorityClasses = claims.map((claim) => claim.authorityClass ?? 'model_inference');
  const evidenceRefs = [...new Set([
    ...(input.evidenceRefs ?? []),
    ...claims.flatMap((claim) => claim.evidenceRefs ?? []),
  ])].slice(0, 200);
  const apply = input.apply !== false;
  const outcome = evaluation.outcome;

  let experiment: WorldExperiment | null = null;
  let experimentRef = input.experimentRef ?? null;
  if (apply && (outcome === 'disputed' || outcome === 'tie' || outcome === 'coexist') && input.createExperiment !== false && input.allowedCommandId !== undefined) {
    experiment = createWorldExperiment(host as never, {
      scope: { type: scope.type, id: scope.id },
      ...(input.taskId === undefined ? {} : { taskId: input.taskId }),
      hypothesisRefs: claimRefs,
      discriminatingTest: input.discriminatingTest ?? 'Discriminate the conflicting claims using the host-registered verification command and record which claim the result supports.',
      allowedCommandId: input.allowedCommandId,
      expectedIfTrue: input.expectedIfTrue ?? ('claim supported when the test passes: ' + (claims[0]?.claim ?? '').slice(0, 300)),
      expectedIfFalse: input.expectedIfFalse ?? ('claim refuted when the test fails: ' + (claims[0]?.claim ?? '').slice(0, 300)),
      ...(input.budget === undefined ? {} : { budget: input.budget }),
    }, resolvedCaller);
    experimentRef = experiment.id;
  }

  const transitions: ConflictTransitionInput[] = [];
  if (apply) {
    const resolution = evaluation.resolution;
    if (outcome === 'winner') {
      for (const claim of claims) {
        if (claim.ref === resolution.winnerRef) continue;
        const lookup = lookups.get(claim.ref);
        if (lookup === undefined) continue;
        if (evaluation.type === 'temporal') {
          const closeAt = resolution.closedValidTo?.to ?? now;
          transitions.push({
            memoryVersionId: lookup.latestVersionId, governance: 'superseded', validity: 'expired', validTo: closeAt,
            decisionKind: 'demotion', decisionCode: 'superseded_by_new_valid_observation',
            reason: 'new valid observation closed the older validity window at ' + closeAt + '; the earlier version and window remain in history',
          });
        } else {
          transitions.push({
            memoryVersionId: lookup.latestVersionId, governance: 'superseded', validity: 'invalidated', validTo: now,
            decisionKind: 'demotion', decisionCode: 'superseded_by_conflict_adjudication',
            reason: 'conflict adjudication (' + evaluation.type + ') superseded this record; validTo closed and the version remains in history',
          });
        }
      }
    } else if (outcome === 'disputed' || outcome === 'tie' || outcome === 'coexist') {
      for (const claim of claims) {
        const lookup = lookups.get(claim.ref);
        if (lookup === undefined) continue;
        transitions.push({
          memoryVersionId: lookup.latestVersionId, governance: 'disputed', validity: 'current',
          decisionKind: 'demotion', decisionCode: outcome === 'tie' ? 'conflict_preference_tie_retained_both_marked_conflict'
            : outcome === 'coexist' ? 'conflict_value_alternatives_retained' : 'conflict_unresolved_disputed_coexist',
          reason: evaluation.type + ' conflict ' + outcome + ': both sides are retained and marked conflicted; neither is a certain premise and high-impact use is blocked',
        });
      }
    }
  }

  const recordInput: PolicyConflictRecordInput = {
    scope, taskId: input.taskId ?? null, type: evaluation.type, claimRefs, evidenceRefs, authorityClasses,
    relation: evaluation.relation, outcome, resolution: evaluation.resolution, residualRisk: evaluation.residualRisk,
    experimentRef, transitions,
  };
  const recorded = recordConflictDecision(host as never, recordInput);
  return { conflictCase: recorded.conflictCase, adjudication: evaluation, decisions: recorded.decisions, experiment };
}

/**
 * Automatic temporal invalidation for newly admitted factual records: a new valid observation with
 * the same claim key (same scope) closes the older record's validTo. Overlapping explicit windows
 * are disputed instead. The pure temporal table decides; the policy engine writes.
 */
export function autoAdjudicateNewRecord(host: ConflictHost, record: import('./record-contracts.ts').ContextMemoryRecord, caller: MemoryCaller): readonly ConflictAdjudicationResult[] {
  if (record === null || typeof record !== 'object') return [];
  if (record.governance !== 'active' || record.validity !== 'current') return [];
  if (record.memoryType !== 'fact' || record.recordKind !== 'commitment') return [];
  if (record.evidenceTier !== 'provisional' && record.evidenceTier !== 'established') return [];
  const key = claimKeyForContent(record.claim);
  if (key === undefined) return [];
  const db = getLedgerDatabase(host.requireLedger());
  const rows = db.prepare(`SELECT mrv.* FROM memory_records mr JOIN memory_record_versions mrv ON mrv.version_id = mr.latest_version_id
    WHERE mr.scope_type = ? AND mr.scope_id = ? AND mrv.logical_id <> ? ORDER BY mrv.created_at ASC, mrv.version_id ASC`)
    .all(record.scope.type, record.scope.id, record.logicalId) as unknown as {
      readonly version_id: string; readonly logical_id: string; readonly claim: string; readonly memory_type: string;
      readonly governance: string; readonly validity: string; readonly evidence_tier: string; readonly authority_class: string;
      readonly applicability_json: string; readonly provenance_json: string; readonly created_at: string;
    }[];
  const results: ConflictAdjudicationResult[] = [];
  for (const row of rows) {
    if (row.memory_type !== 'fact' || row.governance !== 'active' || row.validity !== 'current') continue;
    if (row.evidence_tier !== 'provisional' && row.evidence_tier !== 'established') continue;
    const oldKey = claimKeyForContent(row.claim);
    if (oldKey === undefined || oldKey.key !== key.key || oldKey.value === key.value) continue;
    const oldApp = parseObj(row.applicability_json);
    const oldProv = parseObj(row.provenance_json);
    try {
      results.push(adjudicateConflict(host, {
        type: 'temporal', scope: { type: record.scope.type, id: record.scope.id },
        claims: [
          {
            ref: row.version_id, claim: row.claim, authorityClass: row.authority_class, isNew: false,
            subject: key.key, attribute: 'claim_value',
            assertedAt: typeof oldProv.createdAt === 'string' ? oldProv.createdAt : row.created_at,
            ...(typeof oldApp.validFrom === 'string' ? { validFrom: oldApp.validFrom } : {}),
            ...(typeof oldApp.validTo === 'string' ? { validTo: oldApp.validTo } : {}),
          },
          {
            ref: record.versionId, claim: record.claim, authorityClass: record.authorityClass, isNew: true,
            subject: key.key, attribute: 'claim_value',
            assertedAt: record.provenance.createdAt,
            ...(record.applicability.validFrom === undefined ? {} : { validFrom: record.applicability.validFrom }),
            ...(record.applicability.validTo === undefined ? {} : { validTo: record.applicability.validTo }),
          },
        ],
        apply: true, createExperiment: false,
      }, caller));
    } catch { /* automatic temporal reconciliation is fail-open; the admitted record stays valid */ }
  }
  return results;
}

/** Normalize the overloaded `listConflictCases(scope?)` / `listConflictCases(options)` argument shape. */
export function normalizeConflictCaseListArgs(
  scopeOrOptions: import('./contracts.ts').MemoryScopeFilter | ConflictCaseListOptions,
): ConflictCaseListOptions {
  const value = scopeOrOptions as unknown;
  const optionKeys = ['scope', 'type', 'outcome', 'taskId', 'limit', 'caller'];
  const isOptions = value !== null && typeof value === 'object' && !Array.isArray(value)
    && optionKeys.some((key) => key in (value as Record<string, unknown>))
    && !(('type' in (value as Record<string, unknown>)) && ('id' in (value as Record<string, unknown>)) && !('scope' in (value as Record<string, unknown>)));
  return isOptions ? value as ConflictCaseListOptions : { scope: scopeOrOptions as import('./contracts.ts').MemoryScopeFilter };
}

export function listConflictCases(host: ConflictHost, options: ConflictCaseListOptions = {}): readonly ConflictCase[] {
  if (options.caller !== undefined) {
    const caller = requireCaller(options.caller);
    const visible = visibleScopeKeys(caller);
    const scopeKeys = options.scope === undefined
      ? [...visible]
      : resolveScopeFilter(options.scope as MemoryScopeFilter, caller).map((scope) => scope.type + ':' + scope.id).filter((key) => visible.has(key as never));
    return listConflictCaseRows(host as never, { ...options, scopeKeys });
  }
  return listConflictCaseRows(host as never, options);
}

export function getConflictPolicyTable(): ConflictPolicyTable {
  return CONFLICT_POLICY_TABLE;
}

export function getConflictCase(host: ConflictHost, id: string, caller?: MemoryCaller): ConflictCase | undefined {
  if (typeof id !== 'string' || id.length === 0) return undefined;
  if (caller === undefined) return listConflictCaseRows(host as never, { limit: 1000 }).find((entry) => entry.id === id);
  const visible = visibleScopeKeys(requireCaller(caller));
  const found = listConflictCaseRows(host as never, { limit: 1000 }).find((entry) => entry.id === id);
  if (found === undefined) return undefined;
  return visible.has((found.scope.type + ':' + found.scope.id) as never) ? found : undefined;
}

export { CONFLICT_POLICY_VERSION };
