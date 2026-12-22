/** Shared hard-filter SQL builder: structured filters always run before lexical, vector or graph ranking. */
import { HISTORICAL_MEMORY_STATUSES, type MemoryKind, type MemorySensitivity, type MemoryStatus } from './contracts.ts';

export interface HardFilterInput {
  /** Undefined means the trusted local owner console may see every scope. */
  readonly scopeKeys?: ReadonlySet<string> | undefined;
  readonly scopeType?: string | undefined;
  readonly kinds?: ReadonlySet<MemoryKind> | undefined;
  readonly statuses?: ReadonlySet<MemoryStatus> | undefined;
  readonly includeHistory: boolean;
  readonly sensitivities?: ReadonlySet<MemorySensitivity> | undefined;
  readonly now: string;
}

export interface HardFilterSql {
  readonly clauses: readonly string[];
  readonly params: readonly (string | number)[];
  /** True when the filter can never match a row (empty scope/kind/status/sensitivity set). */
  readonly empty: boolean;
}

export function buildHardFilterSql(input: HardFilterInput, commitmentAlias = 'c', evidenceAlias = 'e'): HardFilterSql {
  const clauses: string[] = [];
  const params: (string | number)[] = [];
  if (input.scopeKeys !== undefined) {
    if (input.scopeKeys.size === 0) return { clauses: [], params: [], empty: true };
    const keys = [...input.scopeKeys];
    clauses.push(`(${commitmentAlias}.scope_type || ':' || ${commitmentAlias}.scope_id) IN (${keys.map(() => '?').join(', ')})`);
    params.push(...keys);
  }
  if (input.scopeType !== undefined) {
    clauses.push(`${commitmentAlias}.scope_type = ?`);
    params.push(input.scopeType);
  }
  if (input.kinds !== undefined) {
    if (input.kinds.size === 0) return { clauses: [], params: [], empty: true };
    const kinds = [...input.kinds];
    clauses.push(`${commitmentAlias}.kind IN (${kinds.map(() => '?').join(', ')})`);
    params.push(...kinds);
  }
  if (input.statuses !== undefined) {
    if (input.statuses.size === 0) return { clauses: [], params: [], empty: true };
    const statuses = [...input.statuses];
    clauses.push(`${commitmentAlias}.status IN (${statuses.map(() => '?').join(', ')})`);
    params.push(...statuses);
  }
  if (!input.includeHistory) {
    clauses.push(`${commitmentAlias}.status NOT IN (${HISTORICAL_MEMORY_STATUSES.map(() => '?').join(', ')})`);
    params.push(...HISTORICAL_MEMORY_STATUSES);
    clauses.push(`(${commitmentAlias}.valid_to IS NULL OR ${commitmentAlias}.valid_to > ?)`);
    params.push(input.now);
    clauses.push(`(${commitmentAlias}.valid_from IS NULL OR ${commitmentAlias}.valid_from <= ?)`);
    params.push(input.now);
  }
  // recordedAt/assertedAt bound every query (including history): a claim cannot be visible before it was recorded.
  clauses.push(`${commitmentAlias}.recorded_at <= ?`);
  params.push(input.now);
  clauses.push(`${commitmentAlias}.asserted_at <= ?`);
  params.push(input.now);
  clauses.push(`COALESCE(${evidenceAlias}.sensitivity, 'normal') <> 'secret'`);
  if (input.sensitivities !== undefined) {
    const sensitivities = [...input.sensitivities].filter((sensitivity) => sensitivity !== 'secret');
    if (sensitivities.length === 0) return { clauses: [], params: [], empty: true };
    clauses.push(`COALESCE(${evidenceAlias}.sensitivity, 'normal') IN (${sensitivities.map(() => '?').join(', ')})`);
    params.push(...sensitivities);
  }
  return { clauses, params, empty: false };
}
