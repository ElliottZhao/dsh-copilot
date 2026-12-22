/** World experiments (T11 / #48): created here only; command templates and budgets are the only allowed inputs; results flow back to verification evidence/credit. */
import { MemoryError, type MemoryCaller, type MemoryScope, type MemoryScopeFilter } from './contracts.ts';
import type { MemoryLedger } from './ledger.ts';
import { getLedgerDatabase } from './ledger-database.ts';
import { requireCaller, resolveRequestedScope, resolveScopeFilter, scopeKeyOfRow, visibleScopeKeys } from './scope.ts';
import { containsSecretLikeText } from './secrets.ts';
import { listHostVerificationCommands, listVerificationScopeRoots, runVerification } from './verification-service.ts';
import { recordVerificationEvidence } from './promotion-policy-service.ts';
import { getRecordHeader, getRecordVersionRow } from './memory-record-store.ts';
import type {
  WorldExperiment, WorldExperimentBudget, WorldExperimentInput, WorldExperimentListFilter, WorldExperimentRunResult,
  WorldExperimentStatus,
} from './entities-conflicts-contracts.ts';
import { WORLD_EXPERIMENT_POLICY_VERSION } from './entities-conflicts-contracts.ts';

export interface WorldExperimentHost {
  readonly clock: () => Date;
  newId(prefix: string): string;
  requireLedger(): MemoryLedger;
}

interface WorldExperimentRow {
  readonly id: string;
  readonly scope_type: string;
  readonly scope_id: string;
  readonly task_id: string | null;
  readonly hypothesis_refs_json: string;
  readonly discriminating_test: string;
  readonly allowed_command_id: string;
  readonly expected_if_true: string | null;
  readonly expected_if_false: string | null;
  readonly budget_json: string;
  readonly runs_used: number;
  readonly tokens_used: number | null;
  readonly status: string;
  readonly verification_run_ids_json: string;
  readonly result_json: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

const FORBIDDEN_EXPERIMENT_KEYS: ReadonlySet<string> = new Set([
  'command', 'commands', 'argv', 'args', 'shell', 'script', 'exec', 'executable', 'cwd', 'run', 'runs', 'code',
  'result', 'results', 'verificationRunIds', 'status', 'runsUsed', 'id', 'createdAt', 'updatedAt',
]);

const MAX_EXPERIMENT_RUNS = 50;

function parseJson<T>(value: string | null, fallback: T): T {
  if (value === null) return fallback;
  try { return JSON.parse(value) as T; } catch { return fallback; }
}

function rowToExperiment(row: WorldExperimentRow): WorldExperiment {
  const budget = parseJson<Partial<WorldExperimentBudget>>(row.budget_json, {});
  return {
    id: row.id,
    scope: { type: row.scope_type as MemoryScope['type'], id: row.scope_id },
    taskId: row.task_id,
    hypothesisRefs: parseJson<readonly string[]>(row.hypothesis_refs_json, []),
    discriminatingTest: row.discriminating_test,
    allowedCommandId: row.allowed_command_id,
    expectedIfTrue: row.expected_if_true,
    expectedIfFalse: row.expected_if_false,
    budget: { maxRuns: typeof budget.maxRuns === 'number' ? budget.maxRuns : 1, maxTokens: budget.maxTokens ?? null, maxDurationMs: budget.maxDurationMs ?? null },
    runsUsed: row.runs_used,
    tokensUsed: row.tokens_used,
    status: row.status as WorldExperimentStatus,
    verificationRunIds: parseJson<readonly string[]>(row.verification_run_ids_json, []),
    result: parseJson<Readonly<Record<string, unknown>> | null>(row.result_json, null),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function normalizeBudget(raw: unknown): WorldExperimentBudget {
  if (raw === undefined || raw === null) return { maxRuns: 1, maxTokens: null, maxDurationMs: null };
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new MemoryError('MEMORY_INVALID_INPUT', 'experiment budget must be an object');
  const budget = raw as Record<string, unknown>;
  const maxRuns = budget.maxRuns === undefined ? 1 : budget.maxRuns;
  if (typeof maxRuns !== 'number' || !Number.isInteger(maxRuns) || maxRuns < 1 || maxRuns > MAX_EXPERIMENT_RUNS) {
    throw new MemoryError('MEMORY_INVALID_INPUT', 'experiment budget.maxRuns must be an integer from 1 to ' + MAX_EXPERIMENT_RUNS);
  }
  let maxTokens: number | null = null;
  if (budget.maxTokens !== undefined && budget.maxTokens !== null) {
    if (typeof budget.maxTokens !== 'number' || !Number.isInteger(budget.maxTokens) || budget.maxTokens < 0) {
      throw new MemoryError('MEMORY_INVALID_INPUT', 'experiment budget.maxTokens must be a non-negative integer or null');
    }
    maxTokens = budget.maxTokens;
  }
  let maxDurationMs: number | null = null;
  if (budget.maxDurationMs !== undefined && budget.maxDurationMs !== null) {
    if (typeof budget.maxDurationMs !== 'number' || !Number.isFinite(budget.maxDurationMs) || budget.maxDurationMs <= 0) {
      throw new MemoryError('MEMORY_INVALID_INPUT', 'experiment budget.maxDurationMs must be a positive number or null');
    }
    maxDurationMs = Math.trunc(budget.maxDurationMs);
  }
  return { maxRuns, maxTokens, maxDurationMs };
}

function boundedString(value: unknown, field: string, maxChars: number): string {
  if (typeof value !== 'string') throw new MemoryError('MEMORY_INVALID_INPUT', field + ' must be a string');
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > maxChars) throw new MemoryError('MEMORY_INVALID_INPUT', field + ' must be a non-empty bounded string');
  return trimmed;
}

/** Create one command/budget-only world experiment. Arbitrary commands, argv, shell or results are rejected. */
export function createWorldExperiment(host: WorldExperimentHost, input: WorldExperimentInput, caller: MemoryCaller): WorldExperiment {
  const resolved = requireCaller(caller);
  if (input === null || typeof input !== 'object' || Array.isArray(input)) throw new MemoryError('MEMORY_INVALID_INPUT', 'world experiment input must be an object');
  const raw = input as unknown as Record<string, unknown>;
  for (const key of Object.keys(raw)) {
    if (FORBIDDEN_EXPERIMENT_KEYS.has(key)) throw new MemoryError('MEMORY_INVALID_INPUT', 'world experiments only accept a host-registered commandId and a budget; ' + key + ' is not allowed');
  }
  const scope = resolveRequestedScope(input.scope, resolved);
  if (!Array.isArray(input.hypothesisRefs) || input.hypothesisRefs.length === 0) throw new MemoryError('MEMORY_INVALID_INPUT', 'hypothesisRefs must be a non-empty array');
  const hypothesisRefs: string[] = [];
  for (const ref of input.hypothesisRefs) {
    const value = boundedString(ref, 'hypothesisRefs', 512);
    if (containsSecretLikeText(value)) throw new MemoryError('MEMORY_INVALID_INPUT', 'hypothesisRefs must not contain secrets');
    if (!hypothesisRefs.includes(value)) hypothesisRefs.push(value);
  }
  const discriminatingTest = boundedString(input.discriminatingTest, 'discriminatingTest', 2000);
  const allowedCommandId = boundedString(input.allowedCommandId, 'allowedCommandId', 128);
  const template = listHostVerificationCommands(host as never).find((entry) => entry.commandId === allowedCommandId);
  if (template === undefined) {
    throw new MemoryError('MEMORY_VERIFICATION_COMMAND_NOT_ALLOWED', 'allowedCommandId must be one of the host-registered verification command templates');
  }
  const budget = normalizeBudget(input.budget);
  const expectedIfTrue = input.expectedIfTrue === undefined ? null : boundedString(input.expectedIfTrue, 'expectedIfTrue', 1000);
  const expectedIfFalse = input.expectedIfFalse === undefined ? null : boundedString(input.expectedIfFalse, 'expectedIfFalse', 1000);
  const taskId = typeof input.taskId === 'string' && input.taskId.trim().length > 0 ? input.taskId.trim().slice(0, 128) : null;
  const ledger = host.requireLedger();
  const db = getLedgerDatabase(ledger);
  const now = host.clock().toISOString();
  const id = host.newId('wexp');
  db.prepare(`INSERT INTO world_experiments(id, scope_type, scope_id, task_id, hypothesis_refs_json, discriminating_test,
    allowed_command_id, expected_if_true, expected_if_false, budget_json, runs_used, tokens_used, status,
    verification_run_ids_json, result_json, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, 'planned', '[]', NULL, ?, ?)`).run(
    id, scope.type, scope.id, taskId, JSON.stringify(hypothesisRefs), discriminatingTest, allowedCommandId,
    expectedIfTrue, expectedIfFalse, JSON.stringify(budget), now, now,
  );
  const row = db.prepare('SELECT * FROM world_experiments WHERE id = ?').get(id) as unknown as WorldExperimentRow;
  return rowToExperiment(row);
}

export function getWorldExperiment(host: WorldExperimentHost, id: string, caller: MemoryCaller): WorldExperiment | undefined {
  const resolved = requireCaller(caller);
  if (typeof id !== 'string' || id.length === 0) return undefined;
  const db = getLedgerDatabase(host.requireLedger());
  const row = db.prepare('SELECT * FROM world_experiments WHERE id = ?').get(id) as unknown as WorldExperimentRow | undefined;
  if (row === undefined) return undefined;
  if (!visibleScopeKeys(resolved).has(scopeKeyOfRow(row) as never)) return undefined;
  return rowToExperiment(row);
}

export function listWorldExperiments(host: WorldExperimentHost, caller: MemoryCaller, filter: WorldExperimentListFilter = {}): readonly WorldExperiment[] {
  const resolved = requireCaller(caller);
  const db = getLedgerDatabase(host.requireLedger());
  const visible = visibleScopeKeys(resolved);
  let allowed: ReadonlySet<string>;
  if (filter.scope === undefined) allowed = new Set(visible);
  else allowed = new Set(resolveScopeFilter(filter.scope as MemoryScopeFilter, resolved).map((scope) => scope.type + ':' + scope.id).filter((key) => visible.has(key as never)));
  if (allowed.size === 0) return [];
  const limit = typeof filter.limit === 'number' && Number.isInteger(filter.limit) ? Math.min(500, Math.max(1, filter.limit)) : 100;
  const out: WorldExperiment[] = [];
  for (const row of db.prepare('SELECT * FROM world_experiments ORDER BY created_at DESC, id DESC').all() as unknown as WorldExperimentRow[]) {
    if (!allowed.has(scopeKeyOfRow(row) as never)) continue;
    if (filter.status !== undefined && row.status !== filter.status) continue;
    if (filter.taskId !== undefined && row.task_id !== filter.taskId) continue;
    out.push(rowToExperiment(row));
    if (out.length >= limit) break;
  }
  return out;
}

/**
 * Run one experiment through the host-registered template only (never spawns by itself).
 * Budget is checked first; verification results flow back as promotion-policy evidence for the referenced
 * memory record versions (verification/credit ladder is the single policy-engine writer).
 */
export async function runWorldExperiment(
  host: WorldExperimentHost,
  id: string,
  caller: MemoryCaller,
  options: { readonly signal?: AbortSignal | undefined } = {},
): Promise<WorldExperimentRunResult> {
  const resolved = requireCaller(caller);
  if (typeof id !== 'string' || id.length === 0) throw new MemoryError('MEMORY_INVALID_INPUT', 'experiment id is required');
  const ledger = host.requireLedger();
  const db = getLedgerDatabase(ledger);
  const row = db.prepare('SELECT * FROM world_experiments WHERE id = ?').get(id) as unknown as WorldExperimentRow | undefined;
  if (row === undefined || !visibleScopeKeys(resolved).has(scopeKeyOfRow(row) as never)) throw new MemoryError('MEMORY_NOT_FOUND', 'world experiment not found');
  const experiment = rowToExperiment(row);
  const empty = (reason: string, experimentNow: WorldExperiment, outcomeClass = 'completed_unverified', passed: boolean | null = null): WorldExperimentRunResult => ({
    experiment: experimentNow, executed: false, reason, outcomeClass, runId: null, passed, verificationEvidence: [],
  });
  if (experiment.runsUsed >= experiment.budget.maxRuns) {
    const now = host.clock().toISOString();
    db.prepare("UPDATE world_experiments SET status = 'budget_exhausted', updated_at = ? WHERE id = ? AND runs_used >= ?").run(now, experiment.id, experiment.budget.maxRuns);
    const fresh = rowToExperiment(db.prepare('SELECT * FROM world_experiments WHERE id = ?').get(experiment.id) as unknown as WorldExperimentRow);
    return empty('experiment_budget_exhausted', fresh);
  }
  if (experiment.status === 'completed' || experiment.status === 'failed' || experiment.status === 'cancelled') {
    return empty('experiment_already_terminal', experiment);
  }
  const template = listHostVerificationCommands(host as never).find((entry) => entry.commandId === experiment.allowedCommandId);
  if (template === undefined) throw new MemoryError('MEMORY_VERIFICATION_COMMAND_NOT_ALLOWED', 'allowedCommandId is no longer a host-registered verification command template');
  let cwd = typeof template.cwd === 'string' && template.cwd.length > 0 ? template.cwd : undefined;
  if (cwd === undefined) {
    const root = listVerificationScopeRoots(host as never).find((entry) => entry.scope.type === experiment.scope.type && entry.scope.id === experiment.scope.id);
    if (root === undefined) return empty('verification_scope_root_missing', experiment);
    cwd = root.rootDir;
  }
  const templateTimeout = template.timeoutMs ?? 120_000;
  const maxDurationMs = experiment.budget.maxDurationMs ?? null;
  const timeoutMs = maxDurationMs === null ? templateTimeout : Math.min(templateTimeout, maxDurationMs);
  const runResult = await runVerification(host as never, {
    commandId: experiment.allowedCommandId,
    cwd,
    timeoutMs,
    ...(template.outputCap === undefined ? {} : { outputCap: template.outputCap }),
    ...(experiment.taskId === null ? {} : { taskId: experiment.taskId }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  const now = host.clock().toISOString();
  if (!runResult.executed || runResult.run === null) {
    const result = { executed: false, reason: runResult.reason ?? 'verification_path_disabled', outcomeClass: runResult.outcomeClass };
    db.prepare('UPDATE world_experiments SET result_json = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(result), now, experiment.id);
    const fresh = rowToExperiment(db.prepare('SELECT * FROM world_experiments WHERE id = ?').get(experiment.id) as unknown as WorldExperimentRow);
    return { experiment: fresh, executed: false, reason: runResult.reason ?? 'verification_path_disabled', outcomeClass: runResult.outcomeClass, runId: null, passed: null, verificationEvidence: [] };
  }
  const run = runResult.run;
  const passed = run.passed;
  const runIds = [...experiment.verificationRunIds, run.id];
  const resultRecord = {
    runId: run.id, outcomeClass: run.outcomeClass, passed, exitCode: run.exitCode, workspaceFingerprint: run.workspaceFingerprint,
    commit: run.commit, outputHash: run.outputHash, expectedIfTrue: experiment.expectedIfTrue, expectedIfFalse: experiment.expectedIfFalse,
    assertsHypothesis: passed === true ? true : passed === false ? false : null,
  };
  const status: WorldExperimentStatus = run.outcomeClass === 'timeout' || run.outcomeClass === 'cancelled' || run.outcomeClass === 'failed' ? 'failed' : 'completed';
  db.prepare('UPDATE world_experiments SET runs_used = runs_used + 1, verification_run_ids_json = ?, result_json = ?, status = ?, updated_at = ? WHERE id = ?')
    .run(JSON.stringify(runIds), JSON.stringify(resultRecord), status, now, experiment.id);
  const verificationEvidence: import('./promotion-policy-contracts.ts').VerificationEvidenceResult[] = [];
  if (passed === true || passed === false) {
    for (const ref of experiment.hypothesisRefs) {
      try {
        const versionRow = getRecordVersionRow(db, ref);
        let memoryVersionId = ref;
        let logicalId: string | null = null;
        if (versionRow === undefined) {
          const header = getRecordHeader(db, ref);
          if (header === undefined) continue;
          memoryVersionId = header.latest_version_id;
          logicalId = header.logical_id;
        } else {
          logicalId = versionRow.logical_id;
        }
        if (logicalId === null) continue;
        const evidence = recordVerificationEvidence(host as never, {
          memoryVersionId,
          kind: passed === true ? 'verification_pass' : 'verification_failure',
          independenceKey: 'world_experiment:' + experiment.id,
          coveragePath: 'world_experiment:' + experiment.id + ':' + experiment.allowedCommandId,
          hardVerified: true,
          sourceRef: run.id,
          ...(experiment.taskId === null ? {} : { taskId: experiment.taskId }),
          note: 'world experiment ' + experiment.id + ' discriminating test result',
        });
        verificationEvidence.push(evidence);
      } catch { /* hypothesis refs that are not memory record versions (e.g. conflict ids) are not evidence targets */ }
    }
  }
  const fresh = rowToExperiment(db.prepare('SELECT * FROM world_experiments WHERE id = ?').get(experiment.id) as unknown as WorldExperimentRow);
  return { experiment: fresh, executed: true, reason: null, outcomeClass: run.outcomeClass, runId: run.id, passed, verificationEvidence };
}

export function exportWorldExperimentRows(ledger: MemoryLedger): readonly Record<string, unknown>[] {
  const db = getLedgerDatabase(ledger);
  const out: Record<string, unknown>[] = [];
  for (const row of db.prepare('SELECT * FROM world_experiments ORDER BY id ASC').all() as unknown as WorldExperimentRow[]) {
    if (containsSecretLikeText(row.discriminating_test)) continue;
    out.push({
      id: row.id, scope: { type: row.scope_type, id: row.scope_id }, taskId: row.task_id, hypothesisRefs: parseJson(row.hypothesis_refs_json, []),
      discriminatingTest: row.discriminating_test, allowedCommandId: row.allowed_command_id, expectedIfTrue: row.expected_if_true,
      expectedIfFalse: row.expected_if_false, budget: parseJson(row.budget_json, {}), runsUsed: row.runs_used, tokensUsed: row.tokens_used,
      status: row.status, verificationRunIds: parseJson(row.verification_run_ids_json, []), result: parseJson(row.result_json, null),
      createdAt: row.created_at, updatedAt: row.updated_at, policyVersion: WORLD_EXPERIMENT_POLICY_VERSION,
    });
  }
  return out;
}

export function purgeWorldExperimentsForMemory(db: ReturnType<typeof getLedgerDatabase>, memoryId: string, deletedEvidenceIds: readonly string[] = []): number {
  let removed = 0;
  const rows = db.prepare('SELECT id, hypothesis_refs_json, result_json FROM world_experiments').all() as unknown as Pick<WorldExperimentRow, 'id' | 'hypothesis_refs_json' | 'result_json'>[];
  for (const row of rows) {
    const refs = parseJson<readonly string[]>(row.hypothesis_refs_json, []);
    const result = row.result_json ?? '';
    if (refs.includes(memoryId) || deletedEvidenceIds.some((id) => result.includes(id))) {
      removed += Number(db.prepare('DELETE FROM world_experiments WHERE id = ?').run(row.id).changes);
      db.prepare('DELETE FROM conflict_cases WHERE experiment_ref = ?').run(row.id);
    }
  }
  return removed;
}

export { WORLD_EXPERIMENT_POLICY_VERSION };
