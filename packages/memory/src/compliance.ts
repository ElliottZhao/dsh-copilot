/**
 * Spec #37 / T17 (ticket #54) content compliance.
 *
 * One deterministic choke point for every v10 write: secret/PII block/redact at the SQL bound-value
 * boundary plus a contentless, scoped privacy audit row. The guard complements the earlier
 * MemoryRecord admission scan; it never changes legacy evidence/commitment behavior and keeps the
 * UUID-as-identifier false-positive fix shared with record-privacy.ts.
 */
import type { SqliteDatabase } from './sqlite-backend.ts';
import { scanAndRedactMemoryContent } from './record-privacy.ts';

export const CONTENT_COMPLIANCE_POLICY_VERSION = 'memory-content-privacy/v1' as const;

export interface ContentCompliancePolicy {
  readonly secrets: 'block' | 'redact';
  readonly pii: 'block' | 'redact';
}

export const DEFAULT_CONTENT_COMPLIANCE_POLICY: ContentCompliancePolicy = Object.freeze({ secrets: 'block', pii: 'block' });

/** Every table created by the single v9->v10 migration. */
export const V10_COMPLIANCE_GUARD_TABLES: readonly string[] = Object.freeze([
  'memory_records', 'memory_record_versions', 'memory_task_states', 'memory_record_privacy_audit', 'memory_record_deletion_audit',
  'goal_specs', 'progress_states', 'step_assessments', 'trajectory_assessments', 'task_outcomes', 'strategy_assessments', 'evaluation_runs', 'eval_jobs', 'inference_costs',
  'recall_events', 'memory_use', 'recall_attributions', 'memory_credit', 'counterfactual_runs',
  'decision_runs', 'calibration_state', 'reflection_episodes',
  'observations', 'pages', 'page_revisions',
  'promotion_evidence', 'policy_decisions', 'promotion_autonomy_state', 'clarification_gates', 'memory_policy_legacy_audits',
  'verification_runs', 'validation_contracts', 'verification_scope_roots', 'verification_skill_dependencies', 'verification_revalidations', 'verification_audit_events',
  'memory_correction_proposals', 'memory_forget_requests', 'memory_cascade_audits',
  'entities', 'entity_aliases', 'memory_entities', 'entity_merge_events', 'conflict_cases', 'world_experiments',
  'task_experience_provenance', 'memory_skill_trust', 'memory_skill_sources', 'memory_skill_versions', 'memory_skill_deletion_audit',
  'world_rules', 'world_predictions', 'world_calibration_state', 'memory_meta',
  'memory_controls', 'memory_control_audit', 'memory_learning_aggregates',
  'memory_spaces', 'memory_space_members', 'memory_space_audit', 'media_refs', 'memory_webhooks', 'memory_webhook_deliveries',
]);

const GUARD_TABLES = new Set(V10_COMPLIANCE_GUARD_TABLES);

/** Content-free audit tables are retained as numeric whitelist records and intentionally never swept by content TTL. */
export const V10_NUMERIC_AUDIT_TABLES: readonly string[] = Object.freeze([
  'memory_cascade_audits', 'memory_record_deletion_audit', 'memory_record_privacy_audit', 'memory_skill_deletion_audit', 'memory_policy_legacy_audits',
]);

/** Derived views/state are rebuildable and therefore never exported or independently TTL-swept. */
export const V10_DERIVED_VIEW_TABLES: readonly string[] = Object.freeze([
  'calibration_state', 'world_calibration_state', 'memory_meta', 'memory_records', 'memory_task_states',
]);

export interface ParsedGuardedWrite {
  readonly table: string;
  readonly bindings: readonly { readonly index: number; readonly column: string }[];
}

function splitTopLevel(text: string, separator: string): string[] {
  const out: string[] = [];
  let start = 0; let depth = 0; let quote = '';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quote !== '') {
      if (ch === quote) { if (text[i + 1] === quote) i += 1; else quote = ''; }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue; }
    if (ch === '(') { depth += 1; continue; }
    if (ch === ')') { depth -= 1; continue; }
    if (ch === separator && depth === 0) { out.push(text.slice(start, i)); start = i + 1; }
  }
  out.push(text.slice(start));
  return out;
}

function findTopLevelKeyword(text: string, keyword: string): number {
  const upper = text.toUpperCase();
  let depth = 0; let quote = '';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quote !== '') {
      if (ch === quote) { if (text[i + 1] === quote) i += 1; else quote = ''; }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue; }
    if (ch === '(') { depth += 1; continue; }
    if (ch === ')') { depth -= 1; continue; }
    if (depth !== 0) continue;
    if (upper.startsWith(keyword, i)) {
      const before = i === 0 ? ' ' : text[i - 1]!;
      const after = i + keyword.length >= text.length ? ' ' : text[i + keyword.length]!;
      if (/\s/.test(before) && /\s/.test(after)) return i;
    }
  }
  return -1;
}

function findClosingParen(text: string, openIndex: number): number {
  let depth = 0; let quote = '';
  for (let i = openIndex; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quote !== '') {
      if (ch === quote) { if (text[i + 1] === quote) i += 1; else quote = ''; }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue; }
    if (ch === '(') depth += 1;
    else if (ch === ')') { depth -= 1; if (depth === 0) return i; }
  }
  return -1;
}

function countPlaceholders(fragment: string): number {
  let count = 0; let quote = '';
  for (let i = 0; i < fragment.length; i += 1) {
    const ch = fragment[i]!;
    if (quote !== '') {
      if (ch === quote) { if (fragment[i + 1] === quote) i += 1; else quote = ''; }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue; }
    if (ch === '?') count += 1;
  }
  return count;
}

function cleanIdentifier(value: string): string {
  return value.trim().replace(/^["'`\[]+|["'`\]]+$/gu, '').replace(/^.*\./u, '');
}

/** Parse a parameterized INSERT/UPDATE; returns undefined for anything else (never guesses). */
export function parseGuardedWrite(sql: string): ParsedGuardedWrite | undefined {
  const insert = /^\s*(?:INSERT\s+(?:OR\s+\w+\s+)?|REPLACE\s+)(?:INTO\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*\(/iu.exec(sql);
  if (insert !== null) {
    const table = insert[1]!.toLowerCase();
    if (!GUARD_TABLES.has(table)) return undefined;
    const openIndex = insert[0].length - 1;
    const closeIndex = findClosingParen(sql, openIndex);
    if (closeIndex < 0) return undefined;
    const columns = splitTopLevel(sql.slice(openIndex + 1, closeIndex), ',').map(cleanIdentifier);
    const rest = sql.slice(closeIndex + 1);
    const values = /^\s*VALUES\s*\(/iu.exec(rest);
    if (values === null) return undefined;
    const vOpen = values[0].length - 1;
    const vClose = findClosingParen(rest, vOpen);
    if (vClose < 0) return undefined;
    const exprs = splitTopLevel(rest.slice(vOpen + 1, vClose), ',');
    const bindings: { index: number; column: string }[] = [];
    let index = 0;
    for (let e = 0; e < exprs.length; e += 1) {
      const placeholders = countPlaceholders(exprs[e]!);
      for (let p = 0; p < placeholders; p += 1) {
        bindings.push({ index, column: columns[e] ?? '' });
        index += 1;
      }
    }
    return { table, bindings };
  }
  const update = /^\s*UPDATE\s+(?:OR\s+\w+\s+)?([A-Za-z_][A-Za-z0-9_]*)\s+SET\s/iu.exec(sql);
  if (update === null) return undefined;
  const table = update[1]!.toLowerCase();
  if (!GUARD_TABLES.has(table)) return undefined;
  let setClause = sql.slice(update[0].length);
  for (const keyword of [' WHERE ', ' RETURNING ', ' ORDER BY ', ' LIMIT ']) {
    const at = findTopLevelKeyword(setClause, keyword.trim());
    if (at >= 0) { setClause = setClause.slice(0, at); break; }
  }
  const bindings: { index: number; column: string }[] = [];
  let index = 0;
  for (const assignment of splitTopLevel(setClause, ',')) {
    const eq = assignment.indexOf('=');
    if (eq < 0) return undefined;
    const column = cleanIdentifier(assignment.slice(0, eq));
    const placeholders = countPlaceholders(assignment.slice(eq + 1));
    for (let p = 0; p < placeholders; p += 1) {
      bindings.push({ index, column });
      index += 1;
    }
  }
  return { table, bindings };
}

const SKIP_COLUMN_NAMES = new Set([
  'id', 'scope_type', 'scope_id', 'task_id', 'session_id', 'status', 'kind', 'type', 'outcome', 'error_code',
  'actor', 'role', 'source', 'model', 'provider', 'generator', 'split', 'language', 'sensitivity', 'retention_policy',
  'retention_status', 'redaction_state', 'governance', 'validity', 'evidence_tier', 'authority_class', 'epistemic_status',
  'memory_type', 'record_kind', 'direction', 'closure', 'estimator', 'baseline', 'identifiability', 'method', 'decision',
  'decision_code', 'effect_label', 'use_evidence', 'content_truth', 'effect_evidence', 'cause', 'execution_context',
  'outcome_class', 'stage', 'source_kind', 'source_trust', 'memory_kind', 'request_kind', 'audit_kind', 'reason_code',
  'trigger_kind', 'mode', 'category', 'event', 'source', 'surface', 'retention_policy', 'policy_version', 'generator_version',
  'question_version', 'rubric_version', 'model_version', 'question_key', 'bucket_key', 'window_key', 'class_key',
  'canonical_key', 'alias_key', 'dedupe_key', 'idempotency_key', 'independence_key', 'cluster_key', 'declared_by',
  'requested_by', 'decided_by', 'created_by', 'edited_by', 'released_by', 'layer', 'record_type', 'derived', 'pinned',
  'user_edited', 'tamper_flag', 'method_change', 'included', 'passed', 'abstain', 'gate_eligible', 'applied', 'fallback_used',
  'intervention_contaminated', 'stale', 'quality', 'priority', 'surface', 'channel', 'resolution', 'recipient',
]);

function shouldScanColumn(column: string): boolean {
  if (column.length === 0) return true;
  const lower = column.toLowerCase();
  if (SKIP_COLUMN_NAMES.has(lower)) return false;
  if (lower.endsWith('_id') || lower.endsWith('_ids')) return false;
  if (lower.endsWith('_hash') || lower.endsWith('_key') || lower.endsWith('_at') || lower.endsWith('_by')) return false;
  if (lower.endsWith('_version') || lower.endsWith('_versions') || lower.endsWith('_ms') || lower.endsWith('_tokens')) return false;
  if (lower.endsWith('_chars') || lower.endsWith('_count') || lower.endsWith('_sha') || lower.endsWith('_sha256')) return false;
  if (lower.endsWith('_fingerprint') || lower.endsWith('_roots') || lower.endsWith('_statuses')) return false;
  return true;
}

export interface ComplianceViolation {
  readonly table: string;
  readonly scopeType: string;
  readonly scopeId: string;
  readonly recordRef: string | null;
  readonly fieldPaths: readonly string[];
  readonly event: 'blocked' | 'redacted';
  readonly category: 'secret' | 'pii' | 'both';
  readonly matchCount: number;
  readonly secretCount: number;
  readonly piiCount: number;
}

export interface PreparedComplianceWrite {
  readonly args: readonly unknown[];
  readonly violation?: ComplianceViolation | undefined;
  readonly blocked: boolean;
}

function valueForColumn(parsed: ParsedGuardedWrite, args: readonly unknown[], column: string): unknown {
  const binding = parsed.bindings.find((entry) => entry.column === column);
  return binding === undefined ? undefined : args[binding.index];
}

function firstString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function lookupScope(db: SqliteDatabase, sql: string, params: readonly unknown[]): { type: string; id: string } | undefined {
  try {
    const row = db.prepare(sql).get(...params) as { scope_type?: unknown; scope_id?: unknown } | undefined;
    if (row !== undefined && typeof row.scope_type === 'string' && typeof row.scope_id === 'string') return { type: row.scope_type, id: row.scope_id };
  } catch { /* table absent while a partial schema is opening */ }
  return undefined;
}

function inferScope(db: SqliteDatabase, parsed: ParsedGuardedWrite, args: readonly unknown[]): { type: string; id: string } {
  const directType = firstString(valueForColumn(parsed, args, 'scope_type'));
  const directId = firstString(valueForColumn(parsed, args, 'scope_id'));
  if (directType !== null && directId !== null) return { type: directType, id: directId };
  const taskId = firstString(valueForColumn(parsed, args, 'task_id'));
  if (taskId !== null) return { type: 'task', id: taskId };
  const sessionId = firstString(valueForColumn(parsed, args, 'session_id'));
  if (sessionId !== null) return { type: 'session', id: sessionId };
  const lookup = (column: string, sql: string): { type: string; id: string } | undefined => {
    const value = firstString(valueForColumn(parsed, args, column));
    return value === null ? undefined : lookupScope(db, sql, [value]);
  };
  const candidate = (parsed.table === 'page_revisions' ? lookup('page_id', 'SELECT scope_type, scope_id FROM pages WHERE id = ?') : undefined)
    ?? ((parsed.table === 'memory_skill_versions' || parsed.table === 'memory_skill_sources') ? lookup('skill_id', 'SELECT scope_type, scope_id FROM memory_skill_records WHERE id = ?') : undefined)
    ?? (parsed.table === 'memory_policy_legacy_audits' ? lookup('commitment_id', 'SELECT scope_type, scope_id FROM commitments WHERE id = ?') : undefined)
    ?? ((parsed.table === 'validation_contracts' || parsed.table === 'verification_skill_dependencies' || parsed.table === 'verification_revalidations' || parsed.table === 'verification_audit_events') ? lookup('logical_id', 'SELECT scope_type, scope_id FROM memory_record_versions WHERE logical_id = ? LIMIT 1') : undefined)
    ?? ((parsed.table === 'task_experience_provenance') ? lookup('task_experience_id', 'SELECT project_id AS scope_id, \'project\' AS scope_type FROM task_experiences WHERE id = ? AND project_id IS NOT NULL') : undefined)
    ?? ((parsed.table === 'task_experience_provenance') ? lookup('task_experience_id', 'SELECT task_id AS scope_id, \'task\' AS scope_type FROM task_experiences WHERE id = ? AND task_id IS NOT NULL') : undefined);
  return candidate ?? { type: 'user', id: 'owner' };
}

/**
 * Inspect one parameterized v10 write. Returns the possibly redacted argument list and a privacy
 * violation description for the ledger to audit / gate. Only bound string arguments in
 * content-bearing columns are inspected; identifier/hash/status columns are never treated as PII.
 */
export function prepareCompliantWrite(
  db: SqliteDatabase, sql: string, args: readonly unknown[], policy: ContentCompliancePolicy,
): PreparedComplianceWrite {
  const parsed = parseGuardedWrite(sql);
  if (parsed === undefined) return { args, blocked: false };
  const nextArgs = [...args];
  let secretCount = 0; let piiCount = 0;
  const paths: string[] = [];
  const seen = new Set<number>();
  for (const binding of parsed.bindings) {
    if (seen.has(binding.index)) continue;
    seen.add(binding.index);
    const value = args[binding.index];
    if (typeof value !== 'string') continue;
    if (!shouldScanColumn(binding.column)) continue;
    const scan = scanAndRedactMemoryContent(value);
    if (scan.matchCount === 0) continue;
    secretCount += scan.secretCount; piiCount += scan.piiCount;
    paths.push('$.' + (binding.column.length > 0 ? binding.column : String(binding.index)));
    nextArgs[binding.index] = scan.value;
  }
  if (secretCount === 0 && piiCount === 0) return { args, blocked: false };
  const blocked = (secretCount > 0 && policy.secrets === 'block') || (piiCount > 0 && policy.pii === 'block');
  const category = secretCount > 0 && piiCount > 0 ? 'both' : secretCount > 0 ? 'secret' : 'pii';
  const scope = inferScope(db, parsed, args);
  const recordBinding = parsed.bindings.find((entry) => entry.column === 'id' || entry.column === 'version_id' || entry.column === 'logical_id' || entry.column === 'page_id' || entry.column === 'task_experience_id' || entry.column === 'skill_id');
  const rawRef = recordBinding === undefined ? undefined : args[recordBinding.index];
  const recordRef = typeof rawRef === 'string' && rawRef.length > 0 ? rawRef.slice(0, 256) : null;
  const violation: ComplianceViolation = {
    table: parsed.table, scopeType: scope.type, scopeId: scope.id, recordRef, fieldPaths: [...new Set(paths)].sort(),
    event: blocked ? 'blocked' : 'redacted', category, matchCount: secretCount + piiCount, secretCount, piiCount,
  };
  return { args: blocked ? args : nextArgs, violation, blocked };
}
