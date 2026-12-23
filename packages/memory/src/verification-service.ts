/** T07 host verification lifecycle: HostVerificationService adapter, verification_runs, validation contracts and invalidation cascade. */
import { isAbsolute, relative, resolve as resolvePath } from 'node:path';
import { MemoryError, type MemoryScope } from './contracts.ts';
import { getLedgerDatabase } from './ledger-database.ts';
import type { MemoryLedger } from './ledger.ts';
import type { MemoryServiceHost } from './memory-service-host.ts';
import { getRecordHeader, getRecordVersionRow } from './memory-record-store.ts';
import { recordVerificationEvidence } from './promotion-policy-service.ts';
import { suspendMemorySkillForVerificationInvalidation } from './procedural-skills-service.ts';
import type { TaskOutcomeClass } from './evaluation-contracts.ts';
import {
  DEFAULT_VERIFICATION_MAX_CONCURRENCY,
  DEFAULT_VERIFICATION_OUTPUT_CAP,
  DEFAULT_VERIFICATION_TIMEOUT_MS,
  MAX_VERIFICATION_OUTPUT_CAP,
  VALIDATION_EXPECTED_EFFECTS,
  VERIFICATION_COMMAND_KINDS,
  type HostVerificationCommandTemplate,
  type HostVerificationService,
  type HostVerificationStatus,
  type ValidationContract,
  type ValidationContractFilter,
  type ValidationContractInput,
  type ValidationContractStatus,
  type VerificationAuditEntry,
  type VerificationAuditFilter,
  type VerificationCommandKind,
  type VerificationInvalidationInput,
  type VerificationInvalidationReport,
  type VerificationRevalidation,
  type VerificationRun,
  type VerificationRunFilter,
  type VerificationRunRequest,
  type VerificationRunResult,
  type VerificationScopeRoot,
  type VerificationScopeRootInput,
  type VerificationSkillDependency,
  type VerificationSkillDependencyInput,
} from './verification-contracts.ts';

interface VerificationRuntimeState {
  hostService: HostVerificationService | undefined;
  commands: Map<string, HostVerificationCommandTemplate>;
  inFlightByCommand: Map<string, number>;
  inFlight: number;
}

const runtimes = new WeakMap<object, VerificationRuntimeState>();

function stateOf(host: object): VerificationRuntimeState {
  // Cordis access proxies wrap the service instance; runtime state is keyed by the raw service.
  let key: object = host;
  try { const raw: unknown = Reflect.get(host, Symbol.for('cordis.original')); if (typeof raw === 'object' && raw !== null) key = raw; } catch { /* direct service instance */ }
  let state = runtimes.get(key);
  if (state === undefined) {
    state = { hostService: undefined, commands: new Map(), inFlightByCommand: new Map(), inFlight: 0 };
    runtimes.set(key, state);
  }
  return state;
}

interface VerificationRunRow {
  readonly id: string;
  readonly task_id: string | null;
  readonly scope_type: string;
  readonly scope_id: string;
  readonly contract_id: string | null;
  readonly target_refs_json: string;
  readonly command_id: string;
  readonly argv_json: string;
  readonly cwd: string;
  readonly exit_code: number | null;
  readonly passed: number | null;
  readonly outcome_class: string;
  readonly started_at: string | null;
  readonly ended_at: string | null;
  readonly duration_ms: number | null;
  readonly output_hash: string | null;
  readonly excerpt: string | null;
  readonly output_truncated: number;
  readonly output_chars: number | null;
  readonly workspace_fingerprint: string | null;
  readonly commit_sha: string | null;
  readonly host_service_version: string | null;
  readonly timeout_ms: number;
  readonly output_cap: number;
  readonly error_code: string | null;
  readonly invalidated: number;
  readonly invalidated_at: string | null;
  readonly invalidation_reason: string | null;
  readonly created_at: string;
}

interface ValidationContractRow {
  readonly id: string;
  readonly logical_id: string;
  readonly memory_version_id: string;
  readonly claim: string;
  readonly expected_effect: string;
  readonly command_id: string;
  readonly coverage_path: string;
  readonly independence_key: string;
  readonly cwd: string;
  readonly timeout_ms: number;
  readonly output_cap: number;
  readonly status: string;
  readonly suspended_at: string | null;
  readonly suspension_reason: string | null;
  readonly revalidated_at: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

interface RevalidationRow {
  readonly id: string;
  readonly contract_id: string;
  readonly logical_id: string;
  readonly reason: string;
  readonly status: string;
  readonly created_at: string;
  readonly resolved_at: string | null;
  readonly resolved_run_id: string | null;
}

interface SkillDependencyRow {
  readonly id: string;
  readonly logical_id: string;
  readonly memory_version_id: string;
  readonly skill_id: string;
  readonly status: string;
  readonly suspended_at: string | null;
  readonly suspension_reason: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

interface AuditRow {
  readonly id: string;
  readonly kind: string;
  readonly contract_id: string | null;
  readonly run_id: string | null;
  readonly logical_id: string | null;
  readonly skill_id: string | null;
  readonly detail: string;
  readonly created_at: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function requiredString(value: unknown, name: string, max = 512): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.trim().length > max) {
    throw new MemoryError('MEMORY_INVALID_INPUT', name + ' must be a non-empty bounded string');
  }
  return value.trim();
}

function optionalString(value: unknown, name: string, max = 512): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new MemoryError('MEMORY_INVALID_INPUT', name + ' must be a string when supplied');
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > max) throw new MemoryError('MEMORY_INVALID_INPUT', name + ' exceeds the bounded length');
  return trimmed;
}

function positiveInt(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value) || value <= 0) {
    throw new MemoryError('MEMORY_INVALID_INPUT', name + ' must be a positive integer');
  }
  return value;
}

function parseStringArray(json: string | null | undefined): string[] {
  if (json === null || json === undefined) return [];
  try {
    const parsed: unknown = JSON.parse(json);
    return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === 'string') : [];
  } catch { return []; }
}

function verificationRunRowToRecord(row: VerificationRunRow): VerificationRun {
  return {
    id: row.id, taskId: row.task_id, scope: { type: row.scope_type as MemoryScope['type'], id: row.scope_id },
    contractId: row.contract_id, targetRefs: parseStringArray(row.target_refs_json), commandId: row.command_id,
    argv: parseStringArray(row.argv_json), cwd: row.cwd, exitCode: row.exit_code,
    passed: row.passed === null ? null : row.passed === 1, outcomeClass: row.outcome_class as TaskOutcomeClass,
    startedAt: row.started_at, endedAt: row.ended_at, durationMs: row.duration_ms, outputHash: row.output_hash,
    excerpt: row.excerpt, outputTruncated: row.output_truncated === 1, outputChars: row.output_chars,
    workspaceFingerprint: row.workspace_fingerprint, commit: row.commit_sha,
    hostServiceVersion: row.host_service_version, timeoutMs: row.timeout_ms, outputCap: row.output_cap,
    errorCode: row.error_code, invalidated: row.invalidated === 1, invalidatedAt: row.invalidated_at,
    invalidationReason: row.invalidation_reason, createdAt: row.created_at,
  };
}

function validationContractRowToRecord(row: ValidationContractRow): ValidationContract {
  return {
    id: row.id, logicalId: row.logical_id, memoryVersionId: row.memory_version_id, claim: row.claim,
    expectedEffect: row.expected_effect as ValidationContract['expectedEffect'], commandId: row.command_id,
    coveragePath: row.coverage_path, independenceKey: row.independence_key, cwd: row.cwd,
    timeoutMs: row.timeout_ms, outputCap: row.output_cap, status: row.status as ValidationContractStatus,
    suspendedAt: row.suspended_at, suspensionReason: row.suspension_reason, revalidatedAt: row.revalidated_at,
    createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

function revalidationRowToRecord(row: RevalidationRow): VerificationRevalidation {
  return {
    id: row.id, contractId: row.contract_id, logicalId: row.logical_id, reason: row.reason,
    status: row.status === 'resolved' ? 'resolved' : 'pending', createdAt: row.created_at,
    resolvedAt: row.resolved_at, resolvedRunId: row.resolved_run_id,
  };
}

function skillDependencyRowToRecord(row: SkillDependencyRow): VerificationSkillDependency {
  return {
    id: row.id, logicalId: row.logical_id, memoryVersionId: row.memory_version_id, skillId: row.skill_id,
    status: row.status === 'suspended' ? 'suspended' : 'active', suspendedAt: row.suspended_at,
    suspensionReason: row.suspension_reason, createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

function auditRowToRecord(row: AuditRow): VerificationAuditEntry {
  return {
    id: row.id, kind: row.kind, contractId: row.contract_id, runId: row.run_id,
    logicalId: row.logical_id, skillId: row.skill_id, detail: row.detail, createdAt: row.created_at,
  };
}

function insertAudit(
  host: MemoryServiceHost, kind: string,
  fields: { contractId?: string | null; runId?: string | null; logicalId?: string | null; skillId?: string | null; detail: string },
): string {
  const db = getLedgerDatabase(host.requireLedger());
  const id = host.newId('vaud');
  db.prepare(`INSERT INTO verification_audit_events(id, kind, contract_id, run_id, logical_id, skill_id, detail, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
    id, kind, fields.contractId ?? null, fields.runId ?? null, fields.logicalId ?? null, fields.skillId ?? null,
    fields.detail, host.clock().toISOString(),
  );
  return id;
}

function isWithinRoot(candidate: string, root: string): boolean {
  const c = resolvePath(candidate);
  const r = resolvePath(root);
  const rel = relative(r, c);
  if (rel === '') return true;
  if (isAbsolute(rel)) return false;
  if (rel === '..' || rel.startsWith('..' + (process.platform === 'win32' ? '\\' : '/')) || rel.split(/[\\/]/u).includes('..')) return false;
  if (process.platform === 'win32') return c.toLowerCase().startsWith(r.toLowerCase());
  return true;
}

function parseTemplate(host: MemoryServiceHost, raw: unknown): HostVerificationCommandTemplate {
  if (!isRecord(raw)) throw new MemoryError('MEMORY_VERIFICATION_INVALID_TEMPLATE', 'a host verification command template must be an object');
  const commandId = requiredString(raw.commandId, 'commandId', 128);
  if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]*$/u.test(commandId)) {
    throw new MemoryError('MEMORY_VERIFICATION_INVALID_TEMPLATE', 'host verification commandId is a template name, not a shell string');
  }
  if (typeof raw.kind !== 'string' || !(VERIFICATION_COMMAND_KINDS as readonly string[]).includes(raw.kind)) {
    throw new MemoryError('MEMORY_VERIFICATION_INVALID_TEMPLATE', 'host verification template kind must be test, build, lint or typecheck');
  }
  const kind = raw.kind as VerificationCommandKind;
  if (!Array.isArray(raw.argv) || raw.argv.length === 0 || raw.argv.length > 32 || raw.argv.some((entry) => typeof entry !== 'string' || entry.length === 0 || entry.length > 512 || entry.includes('\u0000'))) {
    throw new MemoryError('MEMORY_VERIFICATION_INVALID_TEMPLATE', 'host verification template argv must be a bounded non-empty string array');
  }
  const timeoutMs = raw.timeoutMs === undefined ? DEFAULT_VERIFICATION_TIMEOUT_MS : positiveInt(raw.timeoutMs, 'timeoutMs');
  const outputCap = raw.outputCap === undefined ? DEFAULT_VERIFICATION_OUTPUT_CAP : positiveInt(raw.outputCap, 'outputCap');
  if (outputCap > MAX_VERIFICATION_OUTPUT_CAP) throw new MemoryError('MEMORY_VERIFICATION_INVALID_TEMPLATE', 'outputCap exceeds the host maximum');
  const maxConcurrency = raw.maxConcurrency === undefined ? DEFAULT_VERIFICATION_MAX_CONCURRENCY : positiveInt(raw.maxConcurrency, 'maxConcurrency');
  const template: HostVerificationCommandTemplate = {
    commandId, kind, argv: raw.argv.map((entry) => String(entry)), timeoutMs, outputCap, maxConcurrency,
    ...(typeof raw.cwd === 'string' && raw.cwd.length > 0 ? { cwd: raw.cwd } : {}),
    ...(typeof raw.description === 'string' && raw.description.length > 0 ? { description: raw.description.slice(0, 500) } : {}),
  };
  void host;
  return template;
}

export function registerHostVerificationCommands(host: MemoryServiceHost, templates: unknown): readonly HostVerificationCommandTemplate[] {
  if (!Array.isArray(templates)) throw new MemoryError('MEMORY_INVALID_INPUT', 'verification command templates must be an array');
  const state = stateOf(host);
  const parsed = templates.map((template) => parseTemplate(host, template));
  for (const template of parsed) state.commands.set(template.commandId, template);
  return listHostVerificationCommands(host);
}

export function listHostVerificationCommands(host: MemoryServiceHost): readonly HostVerificationCommandTemplate[] {
  return [...stateOf(host).commands.values()].sort((left, right) => left.commandId.localeCompare(right.commandId));
}

export function setHostVerificationService(host: MemoryServiceHost, service: HostVerificationService | undefined): HostVerificationStatus {
  const state = stateOf(host);
  state.hostService = service;
  if (service !== undefined && service.commands !== undefined) {
    try { registerHostVerificationCommands(host, service.commands); } catch { /* invalid host templates are ignored until re-registered */ }
  }
  return getHostVerificationStatus(host);
}

export function getHostVerificationStatus(host: MemoryServiceHost): HostVerificationStatus {
  const state = stateOf(host);
  const enabled = state.hostService !== undefined && typeof state.hostService.run === 'function';
  const kinds = [...new Set([...state.commands.values()].map((template) => template.kind))].sort() as VerificationCommandKind[];
  const maxConcurrency = [...state.commands.values()].reduce((max, template) => Math.max(max, template.maxConcurrency ?? DEFAULT_VERIFICATION_MAX_CONCURRENCY), 0);
  return {
    verificationPathEnabled: enabled, enabled, hostServiceVersion: enabled ? (state.hostService?.hostServiceVersion ?? null) : null,
    registeredCommandCount: state.commands.size, registeredKinds: kinds,
    activeRunCount: state.inFlight, maxConcurrency,
    reason: enabled ? 'host_verification_service_available' : 'verification_path_disabled',
  };
}

export function registerVerificationScopeRoot(host: MemoryServiceHost, input: VerificationScopeRootInput): VerificationScopeRoot {
  if (!isRecord(input)) throw new MemoryError('MEMORY_INVALID_INPUT', 'verification scope root input must be an object');
  const scope = input.scope;
  if (!isRecord(scope) || typeof scope.type !== 'string' || typeof scope.id !== 'string' || scope.id.length === 0) {
    throw new MemoryError('MEMORY_INVALID_INPUT', 'verification scope root requires a scope type and id');
  }
  const rootDir = requiredString(input.rootDir, 'rootDir', 1024);
  const db = getLedgerDatabase(host.requireLedger());
  const now = host.clock().toISOString();
  db.prepare(`INSERT INTO verification_scope_roots(scope_type, scope_id, root_dir, created_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(scope_type, scope_id) DO UPDATE SET root_dir = excluded.root_dir, created_at = excluded.created_at`).run(
    scope.type, scope.id, resolvePath(rootDir), now,
  );
  return { scope: { type: scope.type as MemoryScope['type'], id: scope.id }, rootDir: resolvePath(rootDir), createdAt: now };
}

export function listVerificationScopeRoots(host: MemoryServiceHost): readonly VerificationScopeRoot[] {
  const db = getLedgerDatabase(host.requireLedger());
  const rows = db.prepare('SELECT * FROM verification_scope_roots ORDER BY scope_type ASC, scope_id ASC').all() as unknown as { scope_type: string; scope_id: string; root_dir: string; created_at: string }[];
  return rows.map((row) => ({ scope: { type: row.scope_type as MemoryScope['type'], id: row.scope_id }, rootDir: row.root_dir, createdAt: row.created_at }));
}

function scopeRootFor(host: MemoryServiceHost, scopeType: string, scopeId: string): { rootDir: string } | undefined {
  const db = getLedgerDatabase(host.requireLedger());
  const row = db.prepare('SELECT root_dir FROM verification_scope_roots WHERE scope_type = ? AND scope_id = ?').get(scopeType, scopeId) as { readonly root_dir?: string } | undefined;
  return row?.root_dir === undefined ? undefined : { rootDir: row.root_dir };
}

export function registerValidationContract(host: MemoryServiceHost, rawInput: ValidationContractInput): ValidationContract {
  const input = rawInput as unknown as Record<string, unknown>;
  if (!isRecord(rawInput)) throw new MemoryError('MEMORY_INVALID_INPUT', 'validation contract input must be an object');
  const memoryVersionId = requiredString(input.memoryVersionId, 'memoryVersionId', 128);
  const db = getLedgerDatabase(host.requireLedger());
  const recordRow = getRecordVersionRow(db, memoryVersionId);
  if (recordRow === undefined) throw new MemoryError('MEMORY_NOT_FOUND', 'memory record version not found');
  const header = getRecordHeader(db, recordRow.logical_id);
  if (header === undefined) throw new MemoryError('MEMORY_NOT_FOUND', 'memory record not found');
  const claim = requiredString(input.claim, 'claim', 2000);
  const recordClaim = String(recordRow.claim ?? '').replace(/\s+/gu, ' ').trim();
  const normalizedClaim = claim.replace(/\s+/gu, ' ').trim();
  if (!recordClaim.includes(normalizedClaim)) {
    throw new MemoryError('MEMORY_VALIDATION_CLAIM_MISMATCH', 'a validation contract may only cover the record claim (narrower-or-equal), never a broader claim');
  }
  if (typeof input.expectedEffect !== 'string' || !(VALIDATION_EXPECTED_EFFECTS as readonly string[]).includes(input.expectedEffect)) {
    throw new MemoryError('MEMORY_INVALID_INPUT', 'validation expectedEffect must be pass_supports_claim or fail_refutes_claim');
  }
  const commandId = requiredString(input.commandId, 'commandId', 128);
  const template = stateOf(host).commands.get(commandId);
  if (template === undefined) {
    throw new MemoryError('MEMORY_VERIFICATION_COMMAND_NOT_ALLOWED', 'commandId is not one of the host-registered verification command templates');
  }
  const coveragePath = requiredString(input.coveragePath, 'coveragePath', 512);
  const scopeRoot = scopeRootFor(host, recordRow.scope_type, recordRow.scope_id);
  if (scopeRoot === undefined) throw new MemoryError('MEMORY_VERIFICATION_SCOPE_ROOT_MISSING', 'no verification scope root is registered for this record scope');
  const rawCwd = input.cwd === undefined || input.cwd === null ? template.cwd ?? scopeRoot.rootDir : input.cwd;
  if (typeof rawCwd !== 'string' || rawCwd.length === 0) throw new MemoryError('MEMORY_INVALID_INPUT', 'cwd is required');
  const cwd = resolvePath(rawCwd);
  if (!isWithinRoot(cwd, scopeRoot.rootDir)) throw new MemoryError('MEMORY_VERIFICATION_CWD_OUT_OF_SCOPE', 'verification cwd must stay inside the scope root');
  const templateTimeout = template.timeoutMs ?? DEFAULT_VERIFICATION_TIMEOUT_MS;
  const timeoutMs = input.timeoutMs === undefined ? templateTimeout : Math.min(positiveInt(input.timeoutMs, 'timeoutMs'), templateTimeout);
  const templateCap = template.outputCap ?? DEFAULT_VERIFICATION_OUTPUT_CAP;
  const outputCap = input.outputCap === undefined ? templateCap : Math.min(positiveInt(input.outputCap, 'outputCap'), templateCap);
  const independenceKey = optionalString(input.independenceKey, 'independenceKey', 512) ?? ('contract:' + coveragePath);
  const id = host.newId('vcon');
  const now = host.clock().toISOString();
  db.prepare(`INSERT INTO validation_contracts(id, logical_id, memory_version_id, claim, expected_effect, command_id, coverage_path,
    independence_key, cwd, timeout_ms, output_cap, status, suspended_at, suspension_reason, revalidated_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', NULL, NULL, NULL, ?, ?)`).run(
    id, recordRow.logical_id, recordRow.version_id, claim, input.expectedEffect, commandId, coveragePath,
    independenceKey, cwd, timeoutMs, outputCap, now, now,
  );
  insertAudit(host, 'validation_contract_registered', { contractId: id, logicalId: recordRow.logical_id, detail: 'validation contract registered for claim coverage ' + coveragePath });
  const row = db.prepare('SELECT * FROM validation_contracts WHERE id = ?').get(id) as unknown as ValidationContractRow;
  return validationContractRowToRecord(row);
}

export function getValidationContract(host: MemoryServiceHost, id: string): ValidationContract | undefined {
  if (typeof id !== 'string' || id.length === 0) return undefined;
  const db = getLedgerDatabase(host.requireLedger());
  const row = db.prepare('SELECT * FROM validation_contracts WHERE id = ?').get(id) as unknown as ValidationContractRow | undefined;
  return row === undefined ? undefined : validationContractRowToRecord(row);
}

export function listValidationContracts(host: MemoryServiceHost, filter: ValidationContractFilter = {}): readonly ValidationContract[] {
  const db = getLedgerDatabase(host.requireLedger());
  const where: string[] = [];
  const args: unknown[] = [];
  if (filter.logicalId !== undefined) { where.push('logical_id = ?'); args.push(filter.logicalId); }
  if (filter.status !== undefined) { where.push('status = ?'); args.push(filter.status); }
  if (filter.commandId !== undefined) { where.push('command_id = ?'); args.push(filter.commandId); }
  const limit = typeof filter.limit === 'number' && Number.isFinite(filter.limit) && filter.limit > 0 ? Math.min(1000, Math.trunc(filter.limit)) : 200;
  const clause = where.length === 0 ? '' : ' WHERE ' + where.join(' AND ');
  const rows = db.prepare('SELECT * FROM validation_contracts' + clause + ' ORDER BY created_at ASC, rowid ASC LIMIT ?').all(...args, limit) as unknown as ValidationContractRow[];
  return rows.map(validationContractRowToRecord);
}

function insertVerificationRunRow(host: MemoryServiceHost, row: VerificationRunRow): VerificationRun {
  const db = getLedgerDatabase(host.requireLedger());
  db.prepare(`INSERT INTO verification_runs(id, task_id, scope_type, scope_id, contract_id, target_refs_json, command_id, argv_json,
    cwd, exit_code, passed, outcome_class, started_at, ended_at, duration_ms, output_hash, excerpt, output_truncated,
    output_chars, workspace_fingerprint, commit_sha, host_service_version, timeout_ms, output_cap, error_code,
    invalidated, invalidated_at, invalidation_reason, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    row.id, row.task_id, row.scope_type, row.scope_id, row.contract_id, row.target_refs_json, row.command_id, row.argv_json,
    row.cwd, row.exit_code, row.passed, row.outcome_class, row.started_at, row.ended_at, row.duration_ms, row.output_hash,
    row.excerpt, row.output_truncated, row.output_chars, row.workspace_fingerprint, row.commit_sha, row.host_service_version,
    row.timeout_ms, row.output_cap, row.error_code, row.invalidated, row.invalidated_at, row.invalidation_reason, row.created_at,
  );
  return verificationRunRowToRecord(row);
}

export function getVerificationRun(host: MemoryServiceHost, id: string): VerificationRun | undefined {
  if (typeof id !== 'string' || id.length === 0) return undefined;
  const db = getLedgerDatabase(host.requireLedger());
  const row = db.prepare('SELECT * FROM verification_runs WHERE id = ?').get(id) as unknown as VerificationRunRow | undefined;
  return row === undefined ? undefined : verificationRunRowToRecord(row);
}

export function listVerificationRuns(host: MemoryServiceHost, filter: VerificationRunFilter = {}): readonly VerificationRun[] {
  const db = getLedgerDatabase(host.requireLedger());
  const where: string[] = [];
  const args: unknown[] = [];
  if (filter.taskId !== undefined) { where.push('task_id = ?'); args.push(filter.taskId); }
  if (filter.contractId !== undefined) { where.push('contract_id = ?'); args.push(filter.contractId); }
  if (filter.commandId !== undefined) { where.push('command_id = ?'); args.push(filter.commandId); }
  if (filter.outcomeClass !== undefined) { where.push('outcome_class = ?'); args.push(filter.outcomeClass); }
  if (filter.invalidated !== undefined) { where.push('invalidated = ?'); args.push(filter.invalidated ? 1 : 0); }
  const limit = typeof filter.limit === 'number' && Number.isFinite(filter.limit) && filter.limit > 0 ? Math.min(1000, Math.trunc(filter.limit)) : 200;
  const clause = where.length === 0 ? '' : ' WHERE ' + where.join(' AND ');
  const rows = db.prepare('SELECT * FROM verification_runs' + clause + ' ORDER BY created_at ASC, rowid ASC LIMIT ?').all(...args, limit) as unknown as VerificationRunRow[];
  return rows.map(verificationRunRowToRecord);
}

function templateOf(host: MemoryServiceHost, commandId: string): HostVerificationCommandTemplate | undefined {
  return stateOf(host).commands.get(commandId);
}

function resolveScopeForCwd(host: MemoryServiceHost, cwd: string): MemoryScope | undefined {
  const db = getLedgerDatabase(host.requireLedger());
  const rows = db.prepare('SELECT scope_type, scope_id, root_dir FROM verification_scope_roots').all() as unknown as { scope_type: string; scope_id: string; root_dir: string }[];
  for (const row of rows) if (isWithinRoot(cwd, row.root_dir)) return { type: row.scope_type as MemoryScope['type'], id: row.scope_id };
  return undefined;
}

function errorCodeOf(error: unknown, fallback: string): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/u.test(code) ? code : fallback;
}

export async function runVerification(host: MemoryServiceHost, rawInput: VerificationRunRequest): Promise<VerificationRunResult> {
  if (!isRecord(rawInput)) throw new MemoryError('MEMORY_INVALID_INPUT', 'verification run request must be an object');
  const input = rawInput as unknown as Record<string, unknown>;
  const contractId = optionalString(input.contractId, 'contractId', 128);
  const state = stateOf(host);
  const db = getLedgerDatabase(host.requireLedger());
  const now = host.clock().toISOString();
  let contract: ValidationContract | undefined;
  let template: HostVerificationCommandTemplate | undefined;
  let scope: MemoryScope;
  let cwd: string;
  let timeoutMs: number;
  let outputCap: number;
  let targetRefs: string[] = [];
  let commandId: string;
  let logicalId: string | null = null;
  let latestVersionId: string | null = null;

  if (contractId !== null) {
    contract = getValidationContract(host, contractId);
    if (contract === undefined) throw new MemoryError('MEMORY_NOT_FOUND', 'validation contract not found');
    if (contract.status === 'revoked') throw new MemoryError('MEMORY_INVALID_TRANSITION', 'a revoked validation contract cannot run');
    template = templateOf(host, contract.commandId);
    if (template === undefined) throw new MemoryError('MEMORY_VERIFICATION_COMMAND_NOT_ALLOWED', 'commandId is not one of the host-registered verification command templates');
    const header = getRecordHeader(db, contract.logicalId);
    if (header === undefined) throw new MemoryError('MEMORY_NOT_FOUND', 'memory record not found');
    if (header.latest_version_id !== contract.memoryVersionId) {
      if (contract.status === 'active') {
        db.prepare("UPDATE validation_contracts SET status = 'suspended', suspended_at = ?, suspension_reason = ?, updated_at = ? WHERE id = ?").run(now, 'memory_version_changed', now, contract.id);
        insertAudit(host, 'validation_contract_suspended', { contractId: contract.id, logicalId: contract.logicalId, detail: 'validation contract suspended: memory version changed after contract registration' });
      }
      throw new MemoryError('MEMORY_VALIDATION_CONTRACT_STALE', 'validation contract is bound to a memory version that is no longer current; the verified claim/expectedEffect may have drifted');
    }
    latestVersionId = contract.memoryVersionId;
    logicalId = contract.logicalId;
    scope = { type: header.scope_type as MemoryScope['type'], id: header.scope_id };
    commandId = contract.commandId;
    targetRefs = [latestVersionId];
    const root = scopeRootFor(host, scope.type, scope.id);
    if (root === undefined) throw new MemoryError('MEMORY_VERIFICATION_SCOPE_ROOT_MISSING', 'no verification scope root is registered for this record scope');
    cwd = resolvePath(input.cwd === undefined ? contract.cwd : String(input.cwd));
    if (!isWithinRoot(cwd, root.rootDir)) throw new MemoryError('MEMORY_VERIFICATION_CWD_OUT_OF_SCOPE', 'verification cwd must stay inside the scope root');
    const templateTimeout = template.timeoutMs ?? DEFAULT_VERIFICATION_TIMEOUT_MS;
    timeoutMs = input.timeoutMs === undefined ? contract.timeoutMs : Math.min(positiveInt(input.timeoutMs, 'timeoutMs'), contract.timeoutMs, templateTimeout);
    const templateCap = template.outputCap ?? DEFAULT_VERIFICATION_OUTPUT_CAP;
    outputCap = input.outputCap === undefined ? contract.outputCap : Math.min(positiveInt(input.outputCap, 'outputCap'), contract.outputCap, templateCap);
  } else {
    const directCommandId = optionalString(input.commandId, 'commandId', 128);
    if (directCommandId === null) throw new MemoryError('MEMORY_INVALID_INPUT', 'verification run requires a contractId or a host-registered commandId');
    template = templateOf(host, directCommandId);
    if (template === undefined) throw new MemoryError('MEMORY_VERIFICATION_COMMAND_NOT_ALLOWED', 'commandId is not one of the host-registered verification command templates');
    commandId = directCommandId;
    const rawCwd = input.cwd !== undefined ? String(input.cwd) : template.cwd;
    if (rawCwd === undefined) throw new MemoryError('MEMORY_INVALID_INPUT', 'cwd is required for a direct verification run');
    cwd = resolvePath(rawCwd);
    const foundScope = resolveScopeForCwd(host, cwd);
    if (foundScope === undefined) throw new MemoryError('MEMORY_VERIFICATION_CWD_OUT_OF_SCOPE', 'verification cwd must stay inside a registered scope root');
    scope = foundScope;
    timeoutMs = Math.min(input.timeoutMs === undefined ? (template.timeoutMs ?? DEFAULT_VERIFICATION_TIMEOUT_MS) : positiveInt(input.timeoutMs, 'timeoutMs'), template.timeoutMs ?? DEFAULT_VERIFICATION_TIMEOUT_MS);
    outputCap = Math.min(input.outputCap === undefined ? (template.outputCap ?? DEFAULT_VERIFICATION_OUTPUT_CAP) : positiveInt(input.outputCap, 'outputCap'), template.outputCap ?? DEFAULT_VERIFICATION_OUTPUT_CAP);
  }

  const taskId = optionalString(input.taskId, 'taskId', 128);
  const outcomeRef = optionalString(input.outcomeRef, 'outcomeRef', 512);
  const maxConcurrency = template.maxConcurrency ?? DEFAULT_VERIFICATION_MAX_CONCURRENCY;
  const inFlight = state.inFlightByCommand.get(commandId) ?? 0;

  const writeRun = (fields: {
    exitCode: number | null; passed: boolean | null; outcomeClass: TaskOutcomeClass; startedAt: string | null;
    endedAt: string | null; durationMs: number | null; outputHash: string | null; excerpt: string | null;
    outputTruncated: boolean; outputChars: number | null; workspaceFingerprint: string | null; commit: string | null;
    hostServiceVersion: string | null; errorCode: string | null;
  }): VerificationRun => insertVerificationRunRow(host, {
    id: host.newId('vrun'), task_id: taskId, scope_type: scope.type, scope_id: scope.id, contract_id: contractId,
    target_refs_json: JSON.stringify(targetRefs), command_id: commandId,
    argv_json: JSON.stringify(template?.argv ?? []), cwd, exit_code: fields.exitCode, passed: fields.passed === null ? null : (fields.passed ? 1 : 0),
    outcome_class: fields.outcomeClass, started_at: fields.startedAt, ended_at: fields.endedAt, duration_ms: fields.durationMs,
    output_hash: fields.outputHash, excerpt: fields.excerpt, output_truncated: fields.outputTruncated ? 1 : 0,
    output_chars: fields.outputChars, workspace_fingerprint: fields.workspaceFingerprint, commit_sha: fields.commit,
    host_service_version: fields.hostServiceVersion, timeout_ms: timeoutMs, output_cap: outputCap,
    error_code: fields.errorCode, invalidated: 0, invalidated_at: null, invalidation_reason: null, created_at: now,
  });

  const hostService = state.hostService;
  const noService = hostService === undefined || typeof hostService.run !== 'function';
  if (noService) {
    const run = writeRun({
      exitCode: null, passed: null, outcomeClass: 'completed_unverified', startedAt: null, endedAt: null, durationMs: null,
      outputHash: null, excerpt: null, outputTruncated: false, outputChars: null, workspaceFingerprint: null,
      commit: null, hostServiceVersion: null, errorCode: 'verification_path_disabled',
    });
    return { executed: false, verificationPathEnabled: false, reason: 'verification_path_disabled', outcomeClass: 'completed_unverified', run, evidence: null, decision: null, record: null };
  }
  if (inFlight >= maxConcurrency) {
    throw new MemoryError('MEMORY_VERIFICATION_CONCURRENCY_LIMIT', 'host verification concurrency limit reached for command template ' + commandId);
  }

  state.inFlight += 1;
  state.inFlightByCommand.set(commandId, inFlight + 1);
  const controller = new AbortController();
  let timedOut = false;
  const onAbort = (): void => controller.abort();
  if (input.signal !== undefined && input.signal instanceof AbortSignal) {
    if (input.signal.aborted) controller.abort();
    else input.signal.addEventListener('abort', onAbort, { once: true });
  }
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
  try {
    let hostResult: unknown;
    try {
      hostResult = await hostService.run({ commandId, cwd, timeoutMs, outputCap, signal: controller.signal });
    } catch (error) {
      const cancelled = (input.signal instanceof AbortSignal && input.signal.aborted) || (controller.signal.aborted && !timedOut);
      const candidateCode = errorCodeOf(error, 'verification_host_error');
      const isTimeout = timedOut || candidateCode === 'MEMORY_VERIFICATION_TIMEOUT' || (error instanceof Error && error.name === 'TimeoutError');
      const outcomeClass: TaskOutcomeClass = isTimeout ? 'timeout' : cancelled ? 'cancelled' : 'failed';
      const errorCode = isTimeout ? 'verification_timeout' : cancelled ? 'verification_cancelled' : candidateCode;
      const run = writeRun({ exitCode: null, passed: null, outcomeClass, startedAt: null, endedAt: null, durationMs: null, outputHash: null, excerpt: null, outputTruncated: false, outputChars: null, workspaceFingerprint: null, commit: null, hostServiceVersion: null, errorCode });
      insertAudit(host, 'verification_run_failed', { contractId: contractId ?? null, runId: run.id, logicalId, detail: 'host verification failed: ' + errorCode });
      return { executed: true, verificationPathEnabled: true, reason: errorCode, outcomeClass, run, evidence: null, decision: null, record: null };
    }
    if (!isRecord(hostResult)) throw new MemoryError('MEMORY_VERIFICATION_INVALID_RESULT', 'host verification service returned an invalid result');
    const exitCode = hostResult.exitCode === null || hostResult.exitCode === undefined ? null : Number(hostResult.exitCode);
    if (exitCode !== null && !Number.isFinite(exitCode)) throw new MemoryError('MEMORY_VERIFICATION_INVALID_RESULT', 'host verification exitCode must be a number or null');
    const output = typeof hostResult.output === 'string' ? hostResult.output : '';
    const outputHash = typeof hostResult.outputHash === 'string' ? hostResult.outputHash : null;
    const startedAt = typeof hostResult.startedAt === 'string' ? hostResult.startedAt : null;
    const endedAt = typeof hostResult.endedAt === 'string' ? hostResult.endedAt : null;
    const startedMs = startedAt === null ? NaN : Date.parse(startedAt);
    const endedMs = endedAt === null ? NaN : Date.parse(endedAt);
    const durationMs = Number.isFinite(startedMs) && Number.isFinite(endedMs) ? Math.max(0, endedMs - startedMs) : null;
    const passed = exitCode === 0 ? true : exitCode === null ? null : false;
    const workspaceFingerprint = typeof hostResult.workspaceFingerprint === 'string' && hostResult.workspaceFingerprint.length > 0 ? hostResult.workspaceFingerprint : null;
    const commit = typeof hostResult.commit === 'string' && hostResult.commit.length > 0 ? hostResult.commit : null;
    // A verified_success requires a contract whose expectedEffect makes a pass meaningful for the claim,
    // and a run bound to both the workspace fingerprint and the commit. Unbound passes stay unverified.
    const bound = workspaceFingerprint !== null && commit !== null;
    const supportsClaim = contract !== undefined && contract.expectedEffect === 'pass_supports_claim';
    const verified = passed === true && supportsClaim && bound;
    const outcomeClass: TaskOutcomeClass = passed === true ? (verified ? 'verified_success' : 'completed_unverified') : passed === false ? 'failed' : 'completed_unverified';
    const excerpt = outputCap <= 0 ? '' : output.slice(0, outputCap);
    const run = writeRun({
      exitCode, passed, outcomeClass, startedAt, endedAt, durationMs, outputHash, excerpt,
      outputTruncated: output.length > outputCap, outputChars: output.length,
      workspaceFingerprint, commit,
      hostServiceVersion: typeof hostResult.hostServiceVersion === 'string' ? hostResult.hostServiceVersion : null,
      errorCode: null,
    });
    insertAudit(host, 'verification_run_recorded', { contractId: contractId ?? null, runId: run.id, logicalId, detail: 'verification run outcome ' + outcomeClass });

    if (contract !== undefined && latestVersionId !== null && ((passed === true && outcomeClass === 'verified_success') || passed === false)) {
      const evidence = recordVerificationEvidence(host, {
        memoryVersionId: latestVersionId,
        kind: passed === true ? 'verification_pass' : 'verification_failure',
        independenceKey: contract.independenceKey,
        coveragePath: contract.coveragePath,
        hardVerified: true,
        sourceRef: run.id,
        ...(outcomeRef === null ? {} : { outcomeRef }),
        ...(taskId === null ? {} : { taskId }),
        note: 'host verification run ' + run.id,
      });
      if (passed === true && contract.status === 'suspended') {
        const dbNow = host.clock().toISOString();
        db.prepare("UPDATE validation_contracts SET status = 'active', suspended_at = NULL, suspension_reason = NULL, revalidated_at = ?, updated_at = ? WHERE id = ?").run(dbNow, dbNow, contract.id);
        db.prepare("UPDATE verification_revalidations SET status = 'resolved', resolved_at = ?, resolved_run_id = ? WHERE contract_id = ? AND status = 'pending'").run(dbNow, run.id, contract.id);
        insertAudit(host, 'validation_contract_revalidated', { contractId: contract.id, runId: run.id, logicalId: contract.logicalId, detail: 'verification revalidated a suspended validation contract' });
      }
      if (passed === true) db.prepare('UPDATE validation_contracts SET memory_version_id = ?, updated_at = ? WHERE id = ?').run(evidence.record.versionId, host.clock().toISOString(), contract.id);
      return { executed: true, verificationPathEnabled: true, reason: null, outcomeClass, run, evidence, decision: evidence.decision, record: evidence.record };
    }
    return { executed: true, verificationPathEnabled: true, reason: null, outcomeClass, run, evidence: null, decision: null, record: null };
  } finally {
    clearTimeout(timer);
    if (input.signal !== undefined && input.signal instanceof AbortSignal) input.signal.removeEventListener('abort', onAbort);
    state.inFlight = Math.max(0, state.inFlight - 1);
    const current = state.inFlightByCommand.get(commandId) ?? 1;
    if (current <= 1) state.inFlightByCommand.delete(commandId); else state.inFlightByCommand.set(commandId, current - 1);
  }
}

export async function invalidateVerificationRuns(host: MemoryServiceHost, raw: VerificationInvalidationInput): Promise<VerificationInvalidationReport> {
  if (!isRecord(raw)) throw new MemoryError('MEMORY_INVALID_INPUT', 'verification invalidation input must be an object');
  const input = raw as unknown as Record<string, unknown>;
  const workspaceFingerprint = optionalString(input.workspaceFingerprint, 'workspaceFingerprint', 512);
  const commit = optionalString(input.commit, 'commit', 512);
  if (workspaceFingerprint === null && commit === null) throw new MemoryError('MEMORY_INVALID_INPUT', 'a current workspaceFingerprint or commit is required to invalidate verifications');
  const taskId = optionalString(input.taskId, 'taskId', 128);
  const reasonNote = optionalString(input.reason, 'reason', 500);
  const db = getLedgerDatabase(host.requireLedger());
  const now = host.clock().toISOString();
  const allRows = db.prepare('SELECT * FROM verification_runs WHERE invalidated = 0').all() as unknown as VerificationRunRow[];
  const candidates = allRows.filter((row) => taskId === null || row.task_id === taskId).filter((row) => {
    const unbound = row.workspace_fingerprint === null || row.workspace_fingerprint === '' || row.commit_sha === null || row.commit_sha === '';
    const fingerprintChanged = workspaceFingerprint !== null && row.workspace_fingerprint !== null && row.workspace_fingerprint !== workspaceFingerprint;
    const commitChanged = commit !== null && row.commit_sha !== null && row.commit_sha !== commit;
    return unbound || fingerprintChanged || commitChanged;
  });

  const invalidatedRunIds: string[] = [];
  const suspendedContractIds: string[] = [];
  const suspendedSkillIds: string[] = [];
  const revokedSkillIds: string[] = [];
  const revalidationIds: string[] = [];
  const auditIds: string[] = [];
  const reasonCodes = new Set<string>();
  const contractIds = new Set<string>();

  for (const row of candidates) {
    const codes: string[] = [];
    if (row.workspace_fingerprint === null || row.workspace_fingerprint === '') codes.push('workspace_fingerprint_unbound');
    if (row.commit_sha === null || row.commit_sha === '') codes.push('commit_unbound');
    if (workspaceFingerprint !== null && row.workspace_fingerprint !== null && row.workspace_fingerprint !== workspaceFingerprint) codes.push('workspace_fingerprint_changed');
    if (commit !== null && row.commit_sha !== null && row.commit_sha !== commit) codes.push('commit_changed');
    for (const code of codes) reasonCodes.add(code);
    const invalidationReason = codes.join(',') + (reasonNote === null ? '' : ':' + reasonNote);
    db.prepare('UPDATE verification_runs SET invalidated = 1, invalidated_at = ?, invalidation_reason = ? WHERE id = ?').run(now, invalidationReason, row.id);
    invalidatedRunIds.push(row.id);
    if (row.contract_id !== null) contractIds.add(row.contract_id);
    auditIds.push(insertAudit(host, 'verification_run_invalidated', { contractId: row.contract_id, runId: row.id, detail: invalidationReason }));
  }

  for (const contractId of contractIds) {
    const contract = getValidationContract(host, contractId);
    if (contract === undefined) continue;
    if (contract.status === 'active') {
      db.prepare("UPDATE validation_contracts SET status = 'suspended', suspended_at = ?, suspension_reason = ?, updated_at = ? WHERE id = ?").run(now, 'verification_invalidated', now, contractId);
      suspendedContractIds.push(contractId);
      auditIds.push(insertAudit(host, 'validation_contract_suspended', { contractId, logicalId: contract.logicalId, detail: 'validation contract suspended after verification invalidation' }));
      const pending = db.prepare("SELECT id FROM verification_revalidations WHERE contract_id = ? AND status = 'pending'").get(contractId) as { id?: string } | undefined;
      if (pending === undefined) {
        const revalId = host.newId('vreval');
        db.prepare('INSERT INTO verification_revalidations(id, contract_id, logical_id, reason, status, created_at, resolved_at, resolved_run_id) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)')
          .run(revalId, contractId, contract.logicalId, 'verification_invalidated', 'pending', now);
        revalidationIds.push(revalId);
        auditIds.push(insertAudit(host, 'verification_revalidation_queued', { contractId, logicalId: contract.logicalId, detail: 'revalidation queued after verification invalidation' }));
      }
    }
    const deps = db.prepare("SELECT * FROM verification_skill_dependencies WHERE logical_id = ? AND status = 'active'").all(contract.logicalId) as unknown as SkillDependencyRow[];
    for (const dep of deps) {
      db.prepare("UPDATE verification_skill_dependencies SET status = 'suspended', suspended_at = ?, suspension_reason = ?, updated_at = ? WHERE id = ?").run(now, 'verification_invalidated', now, dep.id);
      suspendedSkillIds.push(dep.skill_id);
      auditIds.push(insertAudit(host, 'verification_skill_dependency_suspended', { contractId, logicalId: contract.logicalId, skillId: dep.skill_id, detail: 'dependent skill suspended after verification invalidation' }));
    }
  }

  for (const skillId of suspendedSkillIds) {
    try {
      const revoked = suspendMemorySkillForVerificationInvalidation(host, skillId, 'verification_invalidated');
      if (revoked) {
        revokedSkillIds.push(skillId);
        auditIds.push(insertAudit(host, 'verification_skill_model_invocation_revoked', { skillId, detail: 'dependent skill model invocation revoked after verification invalidation' }));
      }
    } catch { /* the skill may not exist or may not be active; the dependency record stays suspended */ }
  }

  return {
    invalidatedRunIds, suspendedContractIds, suspendedSkillIds, revokedSkillIds, revalidationIds, auditIds,
    reasonCodes: [...reasonCodes].sort(), invalidatedAt: now,
  };
}

export function listVerificationRevalidations(host: MemoryServiceHost, filter: { contractId?: string | undefined; status?: string | undefined; limit?: number | undefined } = {}): readonly VerificationRevalidation[] {
  const db = getLedgerDatabase(host.requireLedger());
  const where: string[] = []; const args: unknown[] = [];
  if (filter.contractId !== undefined) { where.push('contract_id = ?'); args.push(filter.contractId); }
  if (filter.status !== undefined) { where.push('status = ?'); args.push(filter.status); }
  const limit = typeof filter.limit === 'number' && Number.isFinite(filter.limit) && filter.limit > 0 ? Math.min(1000, Math.trunc(filter.limit)) : 200;
  const clause = where.length === 0 ? '' : ' WHERE ' + where.join(' AND ');
  const rows = db.prepare('SELECT * FROM verification_revalidations' + clause + ' ORDER BY created_at ASC, rowid ASC LIMIT ?').all(...args, limit) as unknown as RevalidationRow[];
  return rows.map(revalidationRowToRecord);
}

export function linkVerificationSkillDependency(host: MemoryServiceHost, input: VerificationSkillDependencyInput): VerificationSkillDependency {
  const raw = input as unknown as Record<string, unknown>;
  if (!isRecord(input)) throw new MemoryError('MEMORY_INVALID_INPUT', 'verification skill dependency input must be an object');
  const memoryVersionId = requiredString(raw.memoryVersionId, 'memoryVersionId', 128);
  const skillId = requiredString(raw.skillId, 'skillId', 128);
  const db = getLedgerDatabase(host.requireLedger());
  const recordRow = getRecordVersionRow(db, memoryVersionId);
  if (recordRow === undefined) throw new MemoryError('MEMORY_NOT_FOUND', 'memory record version not found');
  const existing = db.prepare('SELECT * FROM verification_skill_dependencies WHERE logical_id = ? AND skill_id = ?').get(recordRow.logical_id, skillId) as unknown as SkillDependencyRow | undefined;
  if (existing !== undefined) return skillDependencyRowToRecord(existing);
  const id = host.newId('vdep');
  const now = host.clock().toISOString();
  db.prepare('INSERT INTO verification_skill_dependencies(id, logical_id, memory_version_id, skill_id, status, suspended_at, suspension_reason, created_at, updated_at) VALUES (?, ?, ?, ?, ?, NULL, NULL, ?, ?)')
    .run(id, recordRow.logical_id, recordRow.version_id, skillId, 'active', now, now);
  const row = db.prepare('SELECT * FROM verification_skill_dependencies WHERE id = ?').get(id) as unknown as SkillDependencyRow;
  return skillDependencyRowToRecord(row);
}

export function listVerificationSkillDependencies(host: MemoryServiceHost, filter: { logicalId?: string | undefined; skillId?: string | undefined; status?: string | undefined; limit?: number | undefined } = {}): readonly VerificationSkillDependency[] {
  const db = getLedgerDatabase(host.requireLedger());
  const where: string[] = []; const args: unknown[] = [];
  if (filter.logicalId !== undefined) { where.push('logical_id = ?'); args.push(filter.logicalId); }
  if (filter.skillId !== undefined) { where.push('skill_id = ?'); args.push(filter.skillId); }
  if (filter.status !== undefined) { where.push('status = ?'); args.push(filter.status); }
  const limit = typeof filter.limit === 'number' && Number.isFinite(filter.limit) && filter.limit > 0 ? Math.min(1000, Math.trunc(filter.limit)) : 200;
  const clause = where.length === 0 ? '' : ' WHERE ' + where.join(' AND ');
  const rows = db.prepare('SELECT * FROM verification_skill_dependencies' + clause + ' ORDER BY created_at ASC, rowid ASC LIMIT ?').all(...args, limit) as unknown as SkillDependencyRow[];
  return rows.map(skillDependencyRowToRecord);
}

export function listVerificationAudit(host: MemoryServiceHost, filter: VerificationAuditFilter = {}): readonly VerificationAuditEntry[] {
  const db = getLedgerDatabase(host.requireLedger());
  const where: string[] = []; const args: unknown[] = [];
  if (filter.kind !== undefined) { where.push('kind = ?'); args.push(filter.kind); }
  if (filter.contractId !== undefined) { where.push('contract_id = ?'); args.push(filter.contractId); }
  if (filter.runId !== undefined) { where.push('run_id = ?'); args.push(filter.runId); }
  if (filter.logicalId !== undefined) { where.push('logical_id = ?'); args.push(filter.logicalId); }
  const limit = typeof filter.limit === 'number' && Number.isFinite(filter.limit) && filter.limit > 0 ? Math.min(1000, Math.trunc(filter.limit)) : 500;
  const clause = where.length === 0 ? '' : ' WHERE ' + where.join(' AND ');
  const rows = db.prepare('SELECT * FROM verification_audit_events' + clause + ' ORDER BY created_at ASC, rowid ASC LIMIT ?').all(...args, limit) as unknown as AuditRow[];
  return rows.map(auditRowToRecord);
}
