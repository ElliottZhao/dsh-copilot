/** Low-level persistence helpers for T13 procedural skills: trust rows, sources, versions, provenance. */
import type { MemoryLedger } from './ledger.ts';
import { getLedgerDatabase } from './ledger-database.ts';
import type { MemorySkillAutomationState, MemorySkillLifecycle, MemorySkillTrustTier, MemorySkillVersion, TaskExperienceProvenance, TaskExperienceSource } from './procedural-skills-contracts.ts';
import type { TaskOutcomeClass } from './evaluation-contracts.ts';

export interface SkillTrustRow {
  readonly skill_id: string;
  readonly trust_tier: string;
  readonly lifecycle: string;
  readonly auto_published: number;
  readonly class_key: string;
  readonly rule_logical_id: string | null;
  readonly rule_version_id: string | null;
  readonly model_gate_verified: number;
  readonly suspended_at: string | null;
  readonly suspended_reason: string | null;
  readonly revoked_at: string | null;
  readonly revoked_reason: string | null;
  readonly merged_into: string | null;
  readonly retention_status: string;
  readonly expires_at: string | null;
  readonly scope_type: string;
  readonly scope_id: string;
  readonly source_task_experience_id: string | null;
  readonly source_verification_run_ids_json: string;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface SkillVersionRow {
  readonly id: string;
  readonly skill_id: string;
  readonly version: number;
  readonly revision: number;
  readonly description: string;
  readonly content: string;
  readonly model_invocable: number;
  readonly trust_tier: string;
  readonly lifecycle: string;
  readonly reason: string;
  readonly created_by: string;
  readonly source_task_experience_id: string | null;
  readonly rule_logical_id: string | null;
  readonly rule_version_id: string | null;
  readonly created_at: string;
}

export interface TaskExperienceProvenanceRow {
  readonly task_experience_id: string;
  readonly source_kind: string;
  readonly trusted: number;
  readonly intent: string;
  readonly outcome_class: string;
  readonly verification_run_ids_json: string;
  readonly created_at: string;
  readonly updated_at: string;
}

export function getSkillTrustRow(ledger: MemoryLedger, skillId: string): SkillTrustRow | undefined {
  return getLedgerDatabase(ledger).prepare('SELECT * FROM memory_skill_trust WHERE skill_id = ?').get(skillId) as unknown as SkillTrustRow | undefined;
}

export function listSkillTrustRows(ledger: MemoryLedger): readonly SkillTrustRow[] {
  return getLedgerDatabase(ledger).prepare('SELECT * FROM memory_skill_trust ORDER BY created_at ASC, skill_id ASC').all() as unknown as SkillTrustRow[];
}

export function upsertSkillTrustRow(ledger: MemoryLedger, row: SkillTrustRow): void {
  getLedgerDatabase(ledger).prepare(`INSERT INTO memory_skill_trust(
    skill_id, trust_tier, lifecycle, auto_published, class_key, rule_logical_id, rule_version_id, model_gate_verified,
    suspended_at, suspended_reason, revoked_at, revoked_reason, merged_into, retention_status, expires_at,
    scope_type, scope_id, source_task_experience_id, source_verification_run_ids_json, created_at, updated_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(skill_id) DO UPDATE SET
    trust_tier = excluded.trust_tier, lifecycle = excluded.lifecycle, auto_published = excluded.auto_published,
    class_key = excluded.class_key, rule_logical_id = excluded.rule_logical_id, rule_version_id = excluded.rule_version_id,
    model_gate_verified = excluded.model_gate_verified, suspended_at = excluded.suspended_at,
    suspended_reason = excluded.suspended_reason, revoked_at = excluded.revoked_at, revoked_reason = excluded.revoked_reason,
    merged_into = excluded.merged_into, retention_status = excluded.retention_status, expires_at = excluded.expires_at,
    scope_type = excluded.scope_type, scope_id = excluded.scope_id,
    source_task_experience_id = excluded.source_task_experience_id,
    source_verification_run_ids_json = excluded.source_verification_run_ids_json, updated_at = excluded.updated_at`).run(
    row.skill_id, row.trust_tier, row.lifecycle, row.auto_published, row.class_key, row.rule_logical_id, row.rule_version_id,
    row.model_gate_verified, row.suspended_at, row.suspended_reason, row.revoked_at, row.revoked_reason, row.merged_into,
    row.retention_status, row.expires_at, row.scope_type, row.scope_id, row.source_task_experience_id,
    row.source_verification_run_ids_json, row.created_at, row.updated_at,
  );
}

function parseStringArray(value: string | null | undefined): string[] {
  if (value === null || value === undefined) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === 'string') : [];
  } catch { return []; }
}

export function listSkillSourceTaskExperienceIds(ledger: MemoryLedger, skillId: string): readonly string[] {
  const rows = getLedgerDatabase(ledger).prepare('SELECT task_experience_id FROM memory_skill_sources WHERE skill_id = ? ORDER BY created_at ASC, task_experience_id ASC').all(skillId) as unknown as { readonly task_experience_id: string }[];
  return rows.map((row) => row.task_experience_id);
}

export function getSkillAutomation(ledger: MemoryLedger, skillId: string): MemorySkillAutomationState | undefined {
  const row = getSkillTrustRow(ledger, skillId);
  if (row === undefined) return undefined;
  return {
    trustTier: (['draft', 'provisional', 'established'].includes(row.trust_tier) ? row.trust_tier : 'draft') as MemorySkillTrustTier,
    lifecycle: (['draft', 'provisional', 'established', 'suspended', 'revoked'].includes(row.lifecycle) ? row.lifecycle : 'draft') as MemorySkillLifecycle,
    autoPublished: row.auto_published === 1,
    modelGateVerified: row.model_gate_verified === 1,
    classKey: row.class_key,
    ...(row.rule_logical_id === null ? {} : { ruleLogicalId: row.rule_logical_id }),
    ...(row.rule_version_id === null ? {} : { ruleVersionId: row.rule_version_id }),
    sourceTaskExperienceIds: listSkillSourceTaskExperienceIds(ledger, skillId),
    sourceVerificationRunIds: parseStringArray(row.source_verification_run_ids_json),
    ...(row.suspended_at === null ? {} : { suspendedAt: row.suspended_at }),
    ...(row.suspended_reason === null ? {} : { suspendedReason: row.suspended_reason }),
    ...(row.revoked_at === null ? {} : { revokedAt: row.revoked_at }),
    ...(row.revoked_reason === null ? {} : { revokedReason: row.revoked_reason }),
    ...(row.merged_into === null ? {} : { mergedInto: row.merged_into }),
    retentionStatus: row.retention_status === 'expired' ? 'expired' : 'active',
    ...(row.expires_at === null ? {} : { expiresAt: row.expires_at }),
  };
}

export function insertSkillSource(ledger: MemoryLedger, skillId: string, taskExperienceId: string, classKey: string, createdAt: string, role = 'source'): boolean {
  const result = getLedgerDatabase(ledger).prepare('INSERT OR IGNORE INTO memory_skill_sources(skill_id, task_experience_id, class_key, role, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(skillId, taskExperienceId, classKey, role, createdAt);
  return Number(result.changes) > 0;
}

export function findSkillIdByTaskExperience(ledger: MemoryLedger, taskExperienceId: string): string | undefined {
  const row = getLedgerDatabase(ledger).prepare('SELECT skill_id FROM memory_skill_sources WHERE task_experience_id = ? ORDER BY created_at ASC LIMIT 1').get(taskExperienceId) as { readonly skill_id?: string } | undefined;
  return row?.skill_id;
}

export function findSkillIdByClass(ledger: MemoryLedger, scopeType: string, scopeId: string, classKey: string): string | undefined {
  const row = getLedgerDatabase(ledger).prepare("SELECT skill_id FROM memory_skill_trust WHERE scope_type = ? AND scope_id = ? AND class_key = ? AND lifecycle <> 'revoked' ORDER BY created_at ASC LIMIT 1")
    .get(scopeType, scopeId, classKey) as { readonly skill_id?: string } | undefined;
  return row?.skill_id;
}

export function countAutoSkillsInScope(ledger: MemoryLedger, scopeType: string, scopeId: string): number {
  const row = getLedgerDatabase(ledger).prepare("SELECT COUNT(*) AS n FROM memory_skill_trust WHERE scope_type = ? AND scope_id = ? AND lifecycle <> 'revoked'")
    .get(scopeType, scopeId) as { readonly n?: number } | undefined;
  return Number(row?.n ?? 0);
}

export function listSkillIdsByRule(ledger: MemoryLedger, logicalId: string): readonly string[] {
  const rows = getLedgerDatabase(ledger).prepare('SELECT skill_id FROM memory_skill_trust WHERE rule_logical_id = ? ORDER BY created_at ASC, skill_id ASC').all(logicalId) as unknown as { readonly skill_id: string }[];
  return rows.map((row) => row.skill_id);
}

export function insertSkillVersion(ledger: MemoryLedger, record: MemorySkillVersion, createdBy: 'user' | 'system' = 'system'): void {
  getLedgerDatabase(ledger).prepare(`INSERT INTO memory_skill_versions(
    id, skill_id, version, revision, description, content, model_invocable, trust_tier, lifecycle, reason, created_by,
    source_task_experience_id, rule_logical_id, rule_version_id, created_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(skill_id, version) DO UPDATE SET revision = excluded.revision, description = excluded.description,
    content = excluded.content, model_invocable = excluded.model_invocable, trust_tier = excluded.trust_tier,
    lifecycle = excluded.lifecycle, reason = excluded.reason, created_by = excluded.created_by`).run(
    record.id, record.skillId, record.version, record.revision, record.description, record.content,
    record.modelInvocable ? 1 : 0, record.trustTier, record.lifecycle, record.reason, createdBy,
    record.sourceTaskExperienceId ?? null, record.ruleLogicalId ?? null, record.ruleVersionId ?? null, record.createdAt,
  );
}

export function skillVersionRowToRecord(row: SkillVersionRow): MemorySkillVersion {
  return {
    id: row.id, skillId: row.skill_id, version: row.version, revision: row.revision, description: row.description,
    content: row.content, modelInvocable: row.model_invocable === 1, trustTier: row.trust_tier as MemorySkillTrustTier,
    lifecycle: row.lifecycle as MemorySkillLifecycle, reason: row.reason,
    createdBy: row.created_by === 'user' ? 'user' : 'system',
    ...(row.source_task_experience_id === null ? {} : { sourceTaskExperienceId: row.source_task_experience_id }),
    ...(row.rule_logical_id === null ? {} : { ruleLogicalId: row.rule_logical_id }),
    ...(row.rule_version_id === null ? {} : { ruleVersionId: row.rule_version_id }),
    createdAt: row.created_at,
  };
}

export function listSkillVersionRows(ledger: MemoryLedger, skillId: string, limit = 100): readonly SkillVersionRow[] {
  const bounded = Number.isFinite(limit) ? Math.max(1, Math.min(500, Math.trunc(limit))) : 100;
  return getLedgerDatabase(ledger).prepare('SELECT * FROM memory_skill_versions WHERE skill_id = ? ORDER BY version ASC LIMIT ?').all(skillId, bounded) as unknown as SkillVersionRow[];
}

export function getSkillVersionRow(ledger: MemoryLedger, skillId: string, version: number): SkillVersionRow | undefined {
  return getLedgerDatabase(ledger).prepare('SELECT * FROM memory_skill_versions WHERE skill_id = ? AND version = ?').get(skillId, version) as unknown as SkillVersionRow | undefined;
}

export function taskExperienceProvenanceRowToRecord(row: TaskExperienceProvenanceRow): TaskExperienceProvenance {
  const sources = ['main_agent', 'local_subagent', 'external_agent', 'untrusted'];
  return {
    taskExperienceId: row.task_experience_id,
    sourceKind: (sources.includes(row.source_kind) ? row.source_kind : 'untrusted') as TaskExperienceSource,
    trusted: row.trusted === 1,
    intent: row.intent,
    outcomeClass: row.outcome_class as TaskOutcomeClass,
    verificationRunIds: parseStringArray(row.verification_run_ids_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function getTaskExperienceProvenance(ledger: MemoryLedger, taskExperienceId: string): TaskExperienceProvenance | undefined {
  const row = getLedgerDatabase(ledger).prepare('SELECT * FROM task_experience_provenance WHERE task_experience_id = ?').get(taskExperienceId) as unknown as TaskExperienceProvenanceRow | undefined;
  return row === undefined ? undefined : taskExperienceProvenanceRowToRecord(row);
}

export function upsertTaskExperienceProvenance(ledger: MemoryLedger, input: {
  readonly taskExperienceId: string; readonly sourceKind: TaskExperienceSource; readonly trusted: boolean; readonly intent: string;
  readonly outcomeClass: TaskOutcomeClass; readonly verificationRunIds: readonly string[]; readonly now: string;
}): void {
  getLedgerDatabase(ledger).prepare(`INSERT INTO task_experience_provenance(
    task_experience_id, source_kind, trusted, intent, outcome_class, verification_run_ids_json, created_at, updated_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(task_experience_id) DO UPDATE SET source_kind = excluded.source_kind, trusted = excluded.trusted,
    intent = excluded.intent, outcome_class = excluded.outcome_class,
    verification_run_ids_json = excluded.verification_run_ids_json, updated_at = excluded.updated_at`).run(
    input.taskExperienceId, input.sourceKind, input.trusted ? 1 : 0, input.intent, input.outcomeClass,
    JSON.stringify(input.verificationRunIds), input.now, input.now,
  );
}

export function listAllTaskExperienceProvenance(ledger: MemoryLedger): readonly TaskExperienceProvenance[] {
  const rows = getLedgerDatabase(ledger).prepare('SELECT * FROM task_experience_provenance ORDER BY task_experience_id ASC').all() as unknown as TaskExperienceProvenanceRow[];
  return rows.map(taskExperienceProvenanceRowToRecord);
}

/** Infer a conservative source for legacy/directly-recorded task experiences. */
export function inferTaskExperienceSource(provider: string): TaskExperienceSource {
  const normalized = provider.toLowerCase();
  if (/(acp|external|remote|codex|claude|mcp|web-agent)/u.test(normalized)) return 'external_agent';
  if (normalized === 'spawn' || normalized === 'fork' || normalized === 'subagent' || normalized === 'local') return 'local_subagent';
  if (normalized === 'main-agent' || normalized === 'main_agent' || normalized === 'main') return 'main_agent';
  return 'untrusted';
}
