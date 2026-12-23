/** Deterministic cascade helpers for correction/forget paths (Spec #37 T08 / ticket #45).
 *
 * These functions operate inside the caller's ledger transaction and return numeric counters only.
 * They never write free-text audit content: the numeric audit row is written by the caller.
 */
import type { SqliteDatabase } from './sqlite-backend.ts';
import { parseEvidenceIdsFromVersionJson } from './memory-record-store.ts';

type CounterMap = Record<string, number>;

function changes(result: unknown): number {
  const value = (result as { changes?: number | bigint } | undefined)?.changes;
  return Number(value ?? 0);
}

export function sqliteTableExists(db: SqliteDatabase, name: string): boolean {
  const row = db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
  return row !== undefined;
}

function parseStringArray(json: string | null | undefined): string[] {
  if (typeof json !== 'string' || json.length === 0) return [];
  try {
    const parsed: unknown = JSON.parse(json);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((entry): entry is string => typeof entry === 'string');
  } catch { return []; }
}

function readAll<T>(db: SqliteDatabase, sql: string): T[] {
  try { return db.prepare(sql).all() as unknown as T[]; } catch { return []; }
}

/** Evidence ids referenced by the immutable versions about to be hard-deleted (read before deletion). */
export function evidenceIdsForForgottenVersions(versionRows: readonly { readonly evidence_refs_json: string }[]): string[] {
  const out = new Set<string>();
  for (const row of versionRows) for (const id of parseEvidenceIdsFromVersionJson(row.evidence_refs_json)) out.add(id);
  return [...out];
}

/**
 * Cascade all derived/evaluation rows that reference a hard-deleted MemoryRecord logicalId/versions.
 * Returns numeric counters for the deletion audit. Never deletes authoritative memory or evidence rows.
 * Must run inside the same transaction that removes memory_record_versions/memory_records.
 */
export function cascadeMemoryForget(
  db: SqliteDatabase,
  logicalId: string,
  versionIds: readonly string[],
  evidenceIds: readonly string[],
  now: string,
): CounterMap {
  const counts: CounterMap = {};
  const versions = [...new Set(versionIds.filter((id) => id.length > 0))];
  const versionPlaceholders = versions.map(() => '?').join(',');
  const versionClause = versions.length > 0 ? ' OR version_id IN (' + versionPlaceholders + ')' : '';
  const creditVersionClause = versions.length > 0 ? ' OR memory_version_id IN (' + versionPlaceholders + ')' : '';

  try {
    counts.recallAttributions = changes(db.prepare(
      'DELETE FROM recall_attributions WHERE logical_id = ?' + versionClause,
    ).run(logicalId, ...versions));
  } catch { /* table absent */ }
  try {
    counts.memoryCredit = changes(db.prepare(
      'DELETE FROM memory_credit WHERE logical_id = ?' + creditVersionClause,
    ).run(logicalId, ...versions));
  } catch { /* table absent */ }
  try {
    counts.memoryUse = changes(db.prepare(
      'DELETE FROM memory_use WHERE logical_id = ?' + versionClause,
    ).run(logicalId, ...versions));
  } catch { /* table absent */ }
  try {
    counts.promotionEvidence = changes(db.prepare(
      'DELETE FROM promotion_evidence WHERE logical_id = ?' + creditVersionClause,
    ).run(logicalId, ...versions));
  } catch { /* table absent */ }
  try {
    counts.policyDecisions = versions.length > 0
      ? changes(db.prepare(
        'DELETE FROM policy_decisions WHERE logical_id = ? OR memory_version_id IN (' + versionPlaceholders
        + ') OR from_version_id IN (' + versionPlaceholders + ') OR to_version_id IN (' + versionPlaceholders + ')',
      ).run(logicalId, ...versions, ...versions, ...versions))
      : changes(db.prepare('DELETE FROM policy_decisions WHERE logical_id = ?').run(logicalId));
  } catch { /* table absent */ }
  try {
    counts.correctionProposals = changes(db.prepare('DELETE FROM memory_correction_proposals WHERE logical_id = ?').run(logicalId));
  } catch { /* table absent */ }
  try {
    if (versions.length > 0) {
      counts.counterfactualRuns = changes(db.prepare(
        'DELETE FROM counterfactual_runs WHERE target_memory_version IN (' + versionPlaceholders + ')',
      ).run(...versions));
    } else counts.counterfactualRuns = 0;
  } catch { /* table absent */ }

  // Calibration samples: decision_runs tied (via recall_event_id) to receipts which injected this
  // memory id@version. Removing the sample rows invalidates the derived calibration_state; the
  // service layer rebuilds calibration_state from the remaining authoritative decision_runs.
  let decisionRuns = 0;
  try {
    const recallEventIds = new Set<string>();
    const events = readAll<{ id: string; injected_json: string }>(db, 'SELECT id, injected_json FROM recall_events');
    for (const event of events) {
      try {
        const injected: unknown = JSON.parse(event.injected_json);
        if (!Array.isArray(injected)) continue;
        for (const item of injected) {
          if (item === null || typeof item !== 'object') continue;
          const entry = item as { logicalId?: unknown; versionId?: unknown };
          if (entry.logicalId === logicalId || (typeof entry.versionId === 'string' && versions.includes(entry.versionId))) {
            recallEventIds.add(event.id);
            break;
          }
        }
      } catch { /* malformed injection json is ignored */ }
    }
    if (recallEventIds.size > 0) {
      const ids = [...recallEventIds];
      const placeholders = ids.map(() => '?').join(',');
      decisionRuns = changes(db.prepare('DELETE FROM decision_runs WHERE recall_event_id IN (' + placeholders + ')').run(...ids));
    }
  } catch { /* table absent */ }
  counts.decisionRuns = decisionRuns;

  // Derived pages that cite the forgotten memory are marked stale (never treated as current).
  let pagesStale = 0;
  if (sqliteTableExists(db, 'pages')) {
    const pages = readAll<{ id: string; citations_json: string }>(db, 'SELECT id, citations_json FROM pages');
    for (const page of pages) {
      let hit = false;
      try {
        const citations: unknown = JSON.parse(page.citations_json);
        if (Array.isArray(citations)) {
          for (const citation of citations) {
            if (citation === null || typeof citation !== 'object') continue;
            const item = citation as { memoryId?: unknown; versionId?: unknown };
            if (item.memoryId === logicalId || (typeof item.versionId === 'string' && versions.includes(item.versionId))) { hit = true; break; }
          }
        }
      } catch { /* malformed citations are ignored */ }
      if (hit) {
        pagesStale += changes(db.prepare("UPDATE pages SET stale = 1, stale_reason = ?, updated_at = ? WHERE id = ? AND stale = 0").run('source_deleted', now, page.id));
        db.prepare("UPDATE pages SET stale = 1, stale_reason = coalesce(stale_reason, 'source_deleted'), updated_at = ? WHERE id = ? AND stale = 1 AND stale_reason IS NULL").run(now, page.id);
      }
    }
  }
  counts.pagesStale = pagesStale;

  // Observations whose evidence basis includes evidence referenced by the forgotten record are stale.
  let observationsStale = 0;
  if (sqliteTableExists(db, 'observations')) {
    const observed = readAll<{ id: string; evidence_ids_json: string; contradiction_evidence_ids_json: string }>(
      db, 'SELECT id, evidence_ids_json, contradiction_evidence_ids_json FROM observations');
    const wanted = new Set(evidenceIds);
    for (const row of observed) {
      const ids = [...parseStringArray(row.evidence_ids_json), ...parseStringArray(row.contradiction_evidence_ids_json)];
      if (!ids.some((id) => wanted.has(id))) continue;
      observationsStale += changes(db.prepare("UPDATE observations SET stale = 1, stale_reason = ?, updated_at = ? WHERE id = ? AND stale = 0").run('source_deleted', now, row.id));
      db.prepare("UPDATE observations SET stale = 1, stale_reason = coalesce(stale_reason, 'source_deleted'), updated_at = ? WHERE id = ? AND stale = 1 AND stale_reason IS NULL").run(now, row.id);
    }
  }
  counts.observationsStale = observationsStale;

  // Host-verification records that reference the forgotten memory version are removed too; their
  // audit text must not outlive the record. The numeric deletion audit in the caller remains.
  try {
    counts.validationContracts = changes(db.prepare('DELETE FROM validation_contracts WHERE logical_id = ?').run(logicalId));
  } catch { /* table absent */ }
  try {
    counts.verificationSkillDependencies = changes(db.prepare('DELETE FROM verification_skill_dependencies WHERE logical_id = ?').run(logicalId));
  } catch { /* table absent */ }
  try {
    counts.verificationRevalidations = changes(db.prepare('DELETE FROM verification_revalidations WHERE logical_id = ?').run(logicalId));
  } catch { /* table absent */ }
  try {
    counts.verificationAuditEvents = changes(db.prepare('DELETE FROM verification_audit_events WHERE logical_id = ?').run(logicalId));
  } catch { /* table absent */ }
  try {
    if (versions.length > 0) {
      const runs = readAll<{ id: string; target_refs_json: string }>(db, 'SELECT id, target_refs_json FROM verification_runs');
      let deletedRuns = 0;
      for (const run of runs) {
        const refs = parseStringArray(run.target_refs_json);
        if (!refs.some((ref) => ref === logicalId || versions.includes(ref))) continue;
        deletedRuns += changes(db.prepare('DELETE FROM verification_runs WHERE id = ?').run(run.id));
      }
      counts.verificationRuns = deletedRuns;
    }
  } catch { /* table absent */ }

  // T12/T17: world-model rows tied to the forgotten memory/evidence are content too. Removing
  // predictions invalidates world_calibration_state and memory_meta; the service rebuilds both.
  let worldPredictions = 0;
  try {
    const wanted = new Set([logicalId, ...versions]);
    const evidenceSet = new Set(evidenceIds);
    const rows = readAll<{ id: string; rule_refs_json: string; hypothesis_refs_json: string; state_refs_json: string; evidence_refs_json: string; outcome_ref: string | null }>(db,
      'SELECT id, rule_refs_json, hypothesis_refs_json, state_refs_json, evidence_refs_json, outcome_ref FROM world_predictions');
    for (const row of rows) {
      const refs = [...parseStringArray(row.rule_refs_json), ...parseStringArray(row.hypothesis_refs_json), ...parseStringArray(row.state_refs_json)];
      const evidenceRefs = parseStringArray(row.evidence_refs_json);
      const hit = refs.some((ref) => wanted.has(ref)) || evidenceRefs.some((id) => evidenceSet.has(id)) || (row.outcome_ref !== null && wanted.has(row.outcome_ref));
      if (!hit) continue;
      worldPredictions += changes(db.prepare('DELETE FROM world_predictions WHERE id = ?').run(row.id));
    }
  } catch { /* table absent */ }
  counts.worldPredictions = worldPredictions;
  try {
    const evidenceSet = new Set(evidenceIds);
    let worldRules = changes(db.prepare('DELETE FROM world_rules WHERE logical_id = ?').run(logicalId));
    const rules = readAll<{ id: string; evidence_refs_json: string }>(db, 'SELECT id, evidence_refs_json FROM world_rules');
    for (const rule of rules) {
      if (!parseStringArray(rule.evidence_refs_json).some((id) => evidenceSet.has(id))) continue;
      worldRules += changes(db.prepare('DELETE FROM world_rules WHERE id = ?').run(rule.id));
    }
    counts.worldRules = worldRules;
  } catch { /* table absent */ }

  return counts;
}

interface TaskScopedTable { readonly table: string; readonly column: 'task_id' | 'session_id' }
interface BothScopedTable { readonly table: string }

const TASK_AND_SESSION_TABLES: readonly BothScopedTable[] = [
  { table: 'progress_states' }, { table: 'step_assessments' }, { table: 'trajectory_assessments' },
  { table: 'task_outcomes' }, { table: 'evaluation_runs' }, { table: 'eval_jobs' },
  { table: 'inference_costs' }, { table: 'recall_events' }, { table: 'memory_use' },
  { table: 'recall_attributions' }, { table: 'reflection_episodes' }, { table: 'decision_runs' },
  { table: 'memory_task_states' },
];
const TASK_ONLY_TABLES: readonly TaskScopedTable[] = [
  { table: 'goal_specs', column: 'task_id' }, { table: 'strategy_assessments', column: 'task_id' },
  { table: 'memory_credit', column: 'task_id' }, { table: 'counterfactual_runs', column: 'task_id' },
  { table: 'observations', column: 'task_id' }, { table: 'promotion_evidence', column: 'task_id' },
  { table: 'task_experiences', column: 'task_id' }, { table: 'world_experiments', column: 'task_id' },
  { table: 'world_rules', column: 'task_id' }, { table: 'world_predictions', column: 'task_id' },
  { table: 'verification_runs', column: 'task_id' },
];

/** Collect task ids associated with a session from tables that carry both columns. */
function taskIdsForSession(db: SqliteDatabase, sessionId: string): string[] {
  const ids = new Set<string>();
  for (const { table } of TASK_AND_SESSION_TABLES) {
    if (!sqliteTableExists(db, table)) continue;
    try {
      const rows = db.prepare('SELECT DISTINCT task_id FROM ' + table + ' WHERE session_id = ? AND task_id IS NOT NULL').all(sessionId) as unknown as { task_id: string | null }[];
      for (const row of rows) if (typeof row.task_id === 'string' && row.task_id.length > 0) ids.add(row.task_id);
    } catch { /* column or table absent */ }
  }
  return [...ids];
}

/** Delete evaluation/derived rows for one task (or one session). Never touches memory records or evidence. */
export function cascadeTaskOrSessionDelete(
  db: SqliteDatabase,
  target: { readonly kind: 'task' | 'session'; readonly id: string },
): CounterMap {
  const counts: CounterMap = {};
  const placeholders = (n: number): string => Array(n).fill('?').join(',');
  const deleteWhereIn = (table: string, column: string, values: readonly string[]): number => {
    if (values.length === 0) return 0;
    if (!sqliteTableExists(db, table)) return 0;
    // Deletion errors must propagate: the caller's transaction rolls back and reports the failure.
    return changes(db.prepare('DELETE FROM ' + table + ' WHERE ' + column + ' IN (' + placeholders(values.length) + ')').run(...values));
  };

  if (target.kind === 'task') {
    const experienceIds = deleteTaskExperienceDependents(db, 'SELECT id FROM task_experiences WHERE task_id = ?', [target.id]);
    for (const { table } of TASK_AND_SESSION_TABLES) counts[table] = deleteWhereIn(table, 'task_id', [target.id]);
    for (const { table } of TASK_ONLY_TABLES) counts[table] = deleteWhereIn(table, 'task_id', [target.id]);
    counts.taskExperienceProvenance = experienceIds.provenance;
    counts.memorySkillSources = experienceIds.skillSources;
    counts.conflictCases = deleteWhereIn('conflict_cases', 'task_id', [target.id]);
    counts.memoryCorrectionProposals = deleteWhereIn('memory_correction_proposals', 'task_id', [target.id]);
    counts.memoryForgetRequests = deleteWhereIn('memory_forget_requests', 'task_id', [target.id]);
    counts.clarificationGates = changes(db.prepare("DELETE FROM clarification_gates WHERE (scope_type = 'task' AND scope_id = ?) OR task_tree_id = ?").run(target.id, target.id));
    return counts;
  }

  const taskIds = taskIdsForSession(db, target.id);
  const experienceIds = deleteTaskExperienceDependents(db,
    'SELECT id FROM task_experiences WHERE task_id IN (' + placeholders(taskIds.length || 1) + ') OR child_session_id = ? OR parent_session_id = ? OR root_session_id = ?',
    taskIds.length === 0 ? ['__no_task__', target.id, target.id, target.id] : [...taskIds, target.id, target.id, target.id]);
  for (const { table } of TASK_AND_SESSION_TABLES) {
    if (!sqliteTableExists(db, table)) { counts[table] = 0; continue; }
    const bySession = deleteWhereIn(table, 'session_id', [target.id]);
    const byTask = deleteWhereIn(table, 'task_id', taskIds);
    counts[table] = bySession + byTask;
  }
  for (const { table } of TASK_ONLY_TABLES) {
    counts[table] = deleteWhereIn(table, 'task_id', taskIds);
  }
  counts.taskExperienceProvenance = experienceIds.provenance;
  counts.memorySkillSources = experienceIds.skillSources;
  counts.conflictCases = deleteWhereIn('conflict_cases', 'task_id', taskIds);
  counts.memoryCorrectionProposals = deleteWhereIn('memory_correction_proposals', 'task_id', taskIds);
  counts.memoryForgetRequests = deleteWhereIn('memory_forget_requests', 'task_id', taskIds);
  counts.clarificationGates = taskIds.length === 0
    ? changes(db.prepare("DELETE FROM clarification_gates WHERE (scope_type = 'session' AND scope_id = ?) OR task_tree_id = ?").run(target.id, target.id))
    : changes(db.prepare("DELETE FROM clarification_gates WHERE (scope_type = 'session' AND scope_id = ?) OR (scope_type = 'task' AND scope_id IN (" + placeholders(taskIds.length) + ")) OR task_tree_id = ?").run(target.id, ...taskIds, target.id));
  return counts;
}

/** Collect dependent rows before task_experiences itself is deleted by the generic table loop. */
function deleteTaskExperienceDependents(db: SqliteDatabase, sql: string, params: readonly unknown[]): { readonly provenance: number; readonly skillSources: number } {
  let rows: { id: string }[] = [];
  try { rows = db.prepare(sql).all(...params) as unknown as { id: string }[]; } catch { return { provenance: 0, skillSources: 0 }; }
  if (rows.length === 0) return { provenance: 0, skillSources: 0 };
  const ids = rows.map((row) => row.id);
  const marks = ids.map(() => '?').join(',');
  let provenance = 0; let skillSources = 0;
  try { provenance = changes(db.prepare('DELETE FROM task_experience_provenance WHERE task_experience_id IN (' + marks + ')').run(...ids)); } catch { /* optional table */ }
  try { skillSources = changes(db.prepare('DELETE FROM memory_skill_sources WHERE task_experience_id IN (' + marks + ')').run(...ids)); } catch { /* optional table */ }
  return { provenance, skillSources };
}
