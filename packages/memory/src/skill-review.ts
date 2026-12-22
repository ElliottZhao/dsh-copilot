/**
 * Memory skill review state machine: draft from task experience -> user confirmation -> plugin-owned
 * SKILL.md file -> publish/update/retract. All state lives in the SQLite ledger with append-only audit;
 * the host-visible files are derived from confirmed records only.
 */
import { randomUUID } from 'node:crypto';
import {
  MEMORY_SKILL_STATUSES,
  MemoryError,
  type MemorySkillAuditEntry,
  type MemorySkillConfirmOptions,
  type MemorySkillDraftInput,
  type MemorySkillRecord,
  type MemorySkillScope,
  type MemorySkillScopeType,
  type MemorySkillSource,
  type MemorySkillStatus,
  type MemorySkillSummary,
  type MemorySkillUpdateInput,
  type TaskExperienceRecord,
} from './contracts.ts';
import type { MemoryLedger, SkillAuditRow, SkillRow } from './ledger.ts';
import { scopeLabel } from './scope.ts';
import { boundedText, containsSecretLikeText } from './safety.ts';
import {
  SKILL_NAME_PATTERN,
  memorySkillFilePath,
  removeMemorySkillFile,
  writeMemorySkillFile,
} from './skill-files.ts';
import {
  getSkillAutomation, insertSkillVersion,
} from './procedural-skills-store.ts';
import type { MemorySkillAutomationState, MemorySkillLifecycle, MemorySkillTrustTier } from './procedural-skills-contracts.ts';

export interface SkillReviewContext {
  readonly ledger: MemoryLedger;
  readonly skillsDir: string | undefined;
  readonly clock: () => Date;
  readonly invalidate: () => void;
  readonly idGenerator?: ((prefix?: string) => string) | undefined;
}

const SKILL_GENERATOR_VERSION = 'dsh-copilot-memory/skill-composer-1';
const SKILL_TOOL_NAME = /^[A-Za-z][A-Za-z0-9_.-]{0,39}$/;

function nowIso(clock: () => Date): string {
  return clock().toISOString();
}

function memorySkillReason(value: unknown, fallback: string): string {
  const text = typeof value === 'string' ? value.trim() : '';
  if (text.length === 0 || containsSecretLikeText(text)) return fallback;
  return boundedText(text, 500) || fallback;
}

function assertValidMemorySkillFields(description: string, content: string): void {
  if (description.length === 0 || description.length > 500) {
    throw new MemoryError('MEMORY_SKILL_INVALID', 'skill description must be 1-500 characters');
  }
  if (content.length === 0 || content.length > 20_000) {
    throw new MemoryError('MEMORY_SKILL_INVALID', 'skill content must be 1-20000 characters');
  }
  if (containsSecretLikeText(description) || containsSecretLikeText(content)) {
    throw new MemoryError('MEMORY_SKILL_INVALID', 'skill must not contain credentials or secrets');
  }
}

function memorySkillScopeFor(type: MemorySkillScopeType, experience: TaskExperienceRecord): MemorySkillScope {
  if (type === 'user') return { type: 'user', id: 'owner', label: 'User (owner)' };
  if (type === 'project') {
    if (typeof experience.projectId !== 'string' || experience.projectId.length === 0) {
      throw new MemoryError('MEMORY_SKILL_INVALID', 'task experience has no project scope');
    }
    return { type: 'project', id: experience.projectId, label: 'project:' + experience.projectId };
  }
  if (typeof experience.taskId !== 'string' || experience.taskId.length === 0) {
    throw new MemoryError('MEMORY_SKILL_INVALID', 'task experience has no task scope');
  }
  return { type: 'task', id: experience.taskId, label: 'task:' + experience.taskId };
}

function safeToolNames(values: readonly string[], pattern: RegExp): string[] {
  const names: string[] = [];
  for (const value of values) {
    if (typeof value !== 'string') continue;
    const match = pattern.exec(value);
    if (match === null) continue;
    const name = match[1];
    if (name === undefined || !SKILL_TOOL_NAME.test(name)) continue;
    if (!names.includes(name)) names.push(name);
    if (names.length >= 5) break;
  }
  return names;
}

/** Build trusted instructions using generated wording and whitelisted tool identifiers only. */
function composeMemorySkillContent(experience: TaskExperienceRecord, scope: MemorySkillScope): string {
  const safeId = /^texp_[A-Za-z0-9-]{1,72}$/.test(experience.id) ? experience.id : 'recorded-task-experience';
  const shortId = safeId.replace(/^texp_/u, '').replace(/[^A-Za-z0-9]/gu, '').toLowerCase().slice(0, 8) || 'local';
  const observed = safeToolNames(experience.validatedFindings, /^\[([A-Za-z][A-Za-z0-9_.-]{0,39})\]\s/u);
  const failing = safeToolNames(experience.failureModes, /^([A-Za-z][A-Za-z0-9_.-]{0,39}) failed:/u);
  const describe = (names: readonly string[]): string => names.length > 0
    ? names.map((name) => '`' + name + '`').join(', ')
    : 'none recorded';
  return [
    '# Task playbook ' + shortId,
    '',
    'Review-gated procedure distilled from a completed local subagent task experience.',
    'Confirm that the referenced experience still matches the current repository before applying it.',
    '',
    '## Provenance',
    '- Applies to: ' + scope.label,
    '- Source task experience: ' + safeId,
    '- Outcome: ' + experience.outcome,
    '- Observed tool categories: ' + describe(observed),
    '- Recorded failure categories: ' + describe(failing),
    '',
    '## Procedure',
    '1. Read the referenced task experience with `memory_get` and check its assumptions against the current workspace.',
    '2. Repeat the workflow with the observed tool categories above, validating each result before making irreversible changes.',
    '3. Before retrying a recorded failure category, check its prerequisites and inputs instead of repeating it blindly.',
    '4. Run the project tests and review the diff before reporting completion.',
  ].join('\n');
}

function composeMemorySkillDescription(experience: TaskExperienceRecord): string {
  return 'Task playbook distilled from a completed local subagent experience ('
    + experience.validatedFindings.length + ' recorded observations, '
    + experience.failureModes.length + ' failure modes). Review and confirm before publishing.';
}

function memorySkillSourceForExperience(experience: TaskExperienceRecord): MemorySkillSource {
  const evidenceRefs = experience.evidenceRefs
    .map((ref) => ref.sourceRef)
    .filter((ref): ref is string => typeof ref === 'string' && ref.length > 0 && ref.length <= 300)
    .slice(0, 12);
  const optional: {
    taskExperienceId?: string; taskId?: string; projectId?: string; sessionId?: string; runId?: string;
    evidenceRefs?: readonly string[];
  } = { taskExperienceId: experience.id };
  if (typeof experience.taskId === 'string' && experience.taskId.length > 0) optional.taskId = experience.taskId;
  if (typeof experience.projectId === 'string' && experience.projectId.length > 0) optional.projectId = experience.projectId;
  if (typeof experience.childSessionId === 'string' && experience.childSessionId.length > 0) optional.sessionId = experience.childSessionId;
  if (typeof experience.runId === 'string' && experience.runId.length > 0) optional.runId = experience.runId;
  if (evidenceRefs.length > 0) optional.evidenceRefs = evidenceRefs;
  return { kind: 'task_experience', generatorVersion: SKILL_GENERATOR_VERSION, ...optional };
}

function nextDraftMemorySkillName(ledger: MemoryLedger, experienceId: string): string {
  const suffix = experienceId.replace(/^texp_/u, '').replace(/[^A-Za-z0-9]/gu, '').toLowerCase().slice(0, 8) || 'local';
  const base = ('task-' + suffix + '-playbook').slice(0, 72);
  let name = base;
  for (let index = 2; ledger.getSkillByName(name) !== undefined; index += 1) {
    name = base + '-' + index;
  }
  return name;
}

function requireSkillsDir(ctx: SkillReviewContext): string {
  if (ctx.skillsDir === undefined) {
    throw new MemoryError('MEMORY_LEDGER_UNAVAILABLE', 'memory skill data directory is unavailable');
  }
  return ctx.skillsDir;
}

function parseMemorySkillSource(row: SkillRow): MemorySkillSource {
  let parsed: unknown;
  try { parsed = JSON.parse(row.source_metadata_json); } catch { parsed = undefined; }
  const record = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
    ? parsed as Record<string, unknown> : {};
  const kind = record.kind === 'task_experience' || record.kind === 'owner_authored' || record.kind === 'legacy_migration'
    ? record.kind
    : row.source_kind === 'task_experience' || row.source_kind === 'owner_authored' || row.source_kind === 'legacy_migration'
      ? row.source_kind : 'legacy_migration';
  const optional: {
    taskExperienceId?: string; taskId?: string; projectId?: string; sessionId?: string; runId?: string;
    evidenceRefs?: readonly string[];
  } = {};
  if (typeof record.taskExperienceId === 'string' && record.taskExperienceId.length > 0) optional.taskExperienceId = record.taskExperienceId;
  else if (row.source_task_experience_id !== null) optional.taskExperienceId = row.source_task_experience_id;
  if (typeof record.taskId === 'string' && record.taskId.length > 0) optional.taskId = record.taskId;
  if (typeof record.projectId === 'string' && record.projectId.length > 0) optional.projectId = record.projectId;
  if (typeof record.sessionId === 'string' && record.sessionId.length > 0) optional.sessionId = record.sessionId;
  if (typeof record.runId === 'string' && record.runId.length > 0) optional.runId = record.runId;
  if (Array.isArray(record.evidenceRefs)) {
    const refs = record.evidenceRefs.filter((ref): ref is string => typeof ref === 'string' && ref.length > 0 && ref.length <= 300).slice(0, 12);
    if (refs.length > 0) optional.evidenceRefs = refs;
  }
  const generatorVersion = typeof record.generatorVersion === 'string' && record.generatorVersion.length > 0
    ? record.generatorVersion : 'unknown';
  return { kind, generatorVersion, ...optional };
}

function memorySkillScopeFromRow(row: SkillRow): MemorySkillScope {
  const type: MemorySkillScopeType = row.scope_type === 'user' || row.scope_type === 'project' || row.scope_type === 'task'
    ? row.scope_type : 'user';
  const id = typeof row.scope_id === 'string' && row.scope_id.length > 0 ? row.scope_id : 'owner';
  const label = typeof row.scope_label === 'string' && row.scope_label.length > 0 ? row.scope_label : scopeLabel({ type, id });
  return { type, id, label };
}

function toMemorySkillAudit(row: SkillAuditRow): MemorySkillAuditEntry {
  const actions: readonly string[] = ['drafted', 'confirmed', 'updated', 'model_invocation_approved', 'model_invocation_revoked', 'rejected', 'retracted', 'migrated_legacy_candidate', 'auto_drafted', 'auto_published', 'auto_revoked', 'suspended', 'merged', 'rolled_back', 'trust_tier_changed'];
  const action = actions.includes(row.action) ? row.action as MemorySkillAuditEntry['action'] : 'updated';
  const fromStatus = row.from_status !== null && (MEMORY_SKILL_STATUSES as readonly string[]).includes(row.from_status)
    ? row.from_status as MemorySkillStatus : null;
  const toStatus = (MEMORY_SKILL_STATUSES as readonly string[]).includes(row.to_status)
    ? row.to_status as MemorySkillStatus : 'candidate';
  return {
    id: Number(row.id), skillId: row.skill_id, revision: row.revision, version: row.version, action,
    fromStatus, toStatus, actor: row.actor === 'user' ? 'user' : 'system', reason: row.reason, at: row.at,
  };
}

function derivedTrust(row: SkillRow, automation: MemorySkillAutomationState | undefined): { readonly trustTier: MemorySkillTrustTier; readonly lifecycle: MemorySkillLifecycle; readonly autoPublished: boolean; readonly modelInvocable: boolean } {
  if (automation !== undefined) {
    const modelInvocable = automation.trustTier === 'established' && automation.lifecycle === 'established' && automation.modelGateVerified && row.disable_model_invocation === 0;
    return { trustTier: automation.trustTier, lifecycle: automation.lifecycle, autoPublished: automation.autoPublished, modelInvocable };
  }
  const active = row.status === 'active';
  const trustTier: MemorySkillTrustTier = !active ? 'draft' : row.disable_model_invocation === 0 ? 'established' : 'provisional';
  const lifecycle: MemorySkillLifecycle = active ? trustTier : row.status === 'candidate' ? 'draft' : 'revoked';
  return { trustTier, lifecycle, autoPublished: false, modelInvocable: !row.disable_model_invocation && lifecycle === 'established' };
}

export function memorySkillSummary(row: SkillRow, automation?: MemorySkillAutomationState | undefined): MemorySkillSummary {
  const status: MemorySkillStatus = (MEMORY_SKILL_STATUSES as readonly string[]).includes(row.status)
    ? row.status as MemorySkillStatus : 'candidate';
  const trust = derivedTrust(row, automation);
  const disableModelInvocation = row.disable_model_invocation === 1;
  const optional: {
    filePath?: string; confirmedAt?: string; confirmedBy?: string; rejectedAt?: string; retractedAt?: string; reason?: string;
    ruleLogicalId?: string; ruleVersionId?: string; automation?: MemorySkillAutomationState;
  } = {};
  if (row.file_path !== null) optional.filePath = row.file_path;
  if (row.confirmed_at !== null) { optional.confirmedAt = row.confirmed_at; optional.confirmedBy = 'user'; }
  if (row.rejected_at !== null) optional.rejectedAt = row.rejected_at;
  if (row.retracted_at !== null) optional.retractedAt = row.retracted_at;
  if (row.reason !== null) optional.reason = row.reason;
  if (automation !== undefined) {
    optional.automation = automation;
    if (automation.ruleLogicalId !== undefined) optional.ruleLogicalId = automation.ruleLogicalId;
    if (automation.ruleVersionId !== undefined) optional.ruleVersionId = automation.ruleVersionId;
  }
  return {
    id: row.id, name: row.name, description: row.description, status, version: row.version, revision: row.revision,
    scope: memorySkillScopeFromRow(row), source: parseMemorySkillSource(row),
    disableModelInvocation, modelInvocable: trust.modelInvocable, trustTier: trust.trustTier, lifecycle: trust.lifecycle,
    autoPublished: trust.autoPublished, createdAt: row.created_at, updatedAt: row.updated_at,
    candidate: status === 'candidate', loadable: status === 'active' && row.file_path !== null, ...optional,
  };
}

export function memorySkillRecord(ledger: MemoryLedger, row: SkillRow): MemorySkillRecord {
  const automation = getSkillAutomation(ledger, row.id);
  return { ...memorySkillSummary(row, automation), content: row.content, audit: ledger.listSkillAudits(row.id).map(toMemorySkillAudit) };
}

function appendAudit(
  ledger: MemoryLedger,
  row: SkillRow,
  action: MemorySkillAuditEntry['action'],
  fromStatus: MemorySkillStatus | null,
  reason: string,
  actor: 'user' | 'system',
  at: string,
): void {
  const snapshot = {
    id: row.id, name: row.name, description: row.description, status: row.status, version: row.version,
    revision: row.revision, disableModelInvocation: row.disable_model_invocation === 1,
    scopeType: row.scope_type, scopeId: row.scope_id, scopeLabel: row.scope_label,
    sourceKind: row.source_kind, sourceTaskExperienceId: row.source_task_experience_id,
    filePath: row.file_path, updatedAt: row.updated_at,
  };
  ledger.insertSkillAudit({
    skill_id: row.id, revision: row.revision, version: row.version, action,
    from_status: fromStatus, to_status: row.status, actor, reason, at, snapshot_json: JSON.stringify(snapshot),
  });
}

function writeRowFile(ctx: SkillReviewContext, dir: string, row: SkillRow): void {
  writeMemorySkillFile(dir, {
    name: row.name,
    description: row.description,
    content: row.content,
    disableModelInvocation: row.disable_model_invocation === 1,
    version: row.version,
    revision: row.revision,
    scope: memorySkillScopeFromRow(row),
    source: parseMemorySkillSource(row),
  });
}

function invalidateCatalog(ctx: SkillReviewContext): void {
  try { ctx.invalidate(); } catch { /* host registration already disposed */ }
}

function snapshotSkillVersion(ctx: SkillReviewContext, row: SkillRow, reason: string): void {
  if (row.status !== 'active') return;
  const automation = getSkillAutomation(ctx.ledger, row.id);
  const summary = memorySkillSummary(row, automation);
  insertSkillVersion(ctx.ledger, {
    id: 'skv_' + (ctx.idGenerator?.('skv') ?? randomUUID()),
    skillId: row.id, version: row.version, revision: row.revision, description: row.description, content: row.content,
    modelInvocable: summary.modelInvocable, trustTier: summary.trustTier, lifecycle: summary.lifecycle,
    reason: boundedText(reason, 200) || 'published', createdBy: 'user', createdAt: row.updated_at,
    ...(row.source_task_experience_id === null ? {} : { sourceTaskExperienceId: row.source_task_experience_id }),
    ...(automation?.ruleLogicalId === undefined ? {} : { ruleLogicalId: automation.ruleLogicalId }),
    ...(automation?.ruleVersionId === undefined ? {} : { ruleVersionId: automation.ruleVersionId }),
  }, 'user');
}

export function draftMemorySkillRecord(
  ctx: SkillReviewContext,
  experience: TaskExperienceRecord,
  input: MemorySkillDraftInput,
  generated?: { readonly description: string; readonly content: string } | undefined,
): MemorySkillRecord {
  if (experience.outcome !== 'success') {
    throw new MemoryError('MEMORY_INVALID_TRANSITION', 'only a successful task experience can seed a memory skill candidate');
  }
  const scopeType: MemorySkillScopeType = input.scope === undefined
    ? (experience.projectId !== undefined ? 'project' : 'task') : input.scope;
  if (scopeType !== 'user' && scopeType !== 'project' && scopeType !== 'task') {
    throw new MemoryError('MEMORY_SKILL_INVALID', 'scope must be one of user, project, task');
  }
  const scope = memorySkillScopeFor(scopeType, experience);
  const requestedName = typeof input.name === 'string' ? input.name.trim() : '';
  if (requestedName.length > 0 && (!SKILL_NAME_PATTERN.test(requestedName) || requestedName.length > 80)) {
    throw new MemoryError('MEMORY_SKILL_INVALID', 'skill name must be kebab-case and at most 80 characters');
  }
  const ledger = ctx.ledger;
  if (requestedName.length > 0 && ledger.getSkillByName(requestedName) !== undefined) {
    throw new MemoryError('MEMORY_SKILL_INVALID', 'skill name already exists');
  }
  const name = requestedName.length > 0 ? requestedName : nextDraftMemorySkillName(ledger, experience.id);
  const source = memorySkillSourceForExperience(experience);
  const content = generated === undefined ? composeMemorySkillContent(experience, scope) : generated.content;
  const description = generated === undefined ? composeMemorySkillDescription(experience) : generated.description;
  assertValidMemorySkillFields(description, content);
  const now = nowIso(ctx.clock);
  const row: SkillRow = {
    id: 'skl_' + (ctx.idGenerator?.('skl') ?? randomUUID()), name, description, content, status: 'candidate', version: 0, revision: 1,
    disable_model_invocation: 1, source_kind: 'task_experience', source_task_experience_id: experience.id,
    source_metadata_json: JSON.stringify(source), scope_type: scope.type, scope_id: scope.id, scope_label: scope.label,
    file_path: null, created_at: now, updated_at: now, confirmed_at: null, rejected_at: null, retracted_at: null,
    reason: 'drafted_from_task_experience',
  };
  ledger.transaction(() => {
    ledger.insertSkill(row);
    appendAudit(ledger, row, 'drafted', null, 'drafted_from_task_experience', 'system', now);
  });
  return memorySkillRecord(ledger, row);
}

export function confirmMemorySkillRecord(
  ctx: SkillReviewContext,
  id: string,
  options: MemorySkillConfirmOptions = {},
): MemorySkillRecord {
  if (typeof id !== 'string' || id.length === 0 || id.length > 128) {
    throw new MemoryError('MEMORY_INVALID_INPUT', 'memory skill id must be a non-empty bounded string');
  }
  const ledger = ctx.ledger;
  const row = ledger.getSkillById(id);
  if (row === undefined) throw new MemoryError('MEMORY_NOT_FOUND', 'memory skill not found');
  if (row.status === 'active') return memorySkillRecord(ledger, row);
  if (row.status !== 'candidate') {
    throw new MemoryError('MEMORY_INVALID_TRANSITION', 'only a candidate memory skill can be confirmed');
  }
  assertValidMemorySkillFields(row.description, row.content);
  const dir = requireSkillsDir(ctx);
  const now = nowIso(ctx.clock);
  const revision = row.revision + 1;
  const version = 1;
  const disable = options.approveModelInvocation === true ? 0 : 1;
  const reason = memorySkillReason(options.reason, 'confirmed_by_user');
  const nextRow: SkillRow = {
    ...row, status: 'active', version, revision, disable_model_invocation: disable,
    file_path: memorySkillFilePath(dir, row.name), updated_at: now, confirmed_at: now,
    rejected_at: null, retracted_at: null, reason,
  };
  try { writeRowFile(ctx, dir, nextRow); } catch {
    throw new MemoryError('MEMORY_SKILL_IO_FAILED', 'could not write the memory skill file');
  }
  try {
    ledger.transaction(() => {
      if (!ledger.updateSkill(nextRow)) throw new Error('memory skill row disappeared');
      appendAudit(ledger, nextRow, 'confirmed', 'candidate', reason, 'user', now);
      snapshotSkillVersion(ctx, nextRow, reason);
    });
  } catch (error) {
    try { removeMemorySkillFile(dir, row.name); } catch { /* best-effort rollback */ }
    throw error instanceof MemoryError
      ? error : new MemoryError('MEMORY_LEDGER_UNAVAILABLE', 'memory skill confirmation was not persisted');
  }
  invalidateCatalog(ctx);
  return memorySkillRecord(ledger, nextRow);
}

export function updateMemorySkillRecord(
  ctx: SkillReviewContext,
  id: string,
  patch: MemorySkillUpdateInput,
  reason?: string,
): MemorySkillRecord {
  if (typeof id !== 'string' || id.length === 0 || id.length > 128) {
    throw new MemoryError('MEMORY_INVALID_INPUT', 'memory skill id must be a non-empty bounded string');
  }
  if (patch === null || typeof patch !== 'object') {
    throw new MemoryError('MEMORY_INVALID_INPUT', 'memory skill update must be an object');
  }
  const ledger = ctx.ledger;
  const row = ledger.getSkillById(id);
  if (row === undefined) throw new MemoryError('MEMORY_NOT_FOUND', 'memory skill not found');
  if (row.status !== 'candidate' && row.status !== 'active') {
    throw new MemoryError('MEMORY_INVALID_TRANSITION', 'only a candidate or active memory skill can be updated');
  }
  const description = patch.description === undefined ? row.description : String(patch.description).trim();
  const content = patch.content === undefined ? row.content : String(patch.content).trim();
  if (description === row.description && content === row.content) return memorySkillRecord(ledger, row);
  assertValidMemorySkillFields(description, content);
  const dir = requireSkillsDir(ctx);
  const now = nowIso(ctx.clock);
  const revision = row.revision + 1;
  const version = row.status === 'active' ? row.version + 1 : 0;
  const reasonText = memorySkillReason(reason ?? patch.reason, 'updated_by_user');
  const nextRow: SkillRow = { ...row, description, content, version, revision, updated_at: now, reason: reasonText };
  if (row.status === 'active') {
    try { writeRowFile(ctx, dir, nextRow); } catch {
      throw new MemoryError('MEMORY_SKILL_IO_FAILED', 'could not write the memory skill file');
    }
  }
  try {
    ledger.transaction(() => {
      if (!ledger.updateSkill(nextRow)) throw new Error('memory skill row disappeared');
      appendAudit(ledger, nextRow, 'updated', row.status as MemorySkillStatus, reasonText, 'user', now);
      snapshotSkillVersion(ctx, nextRow, reasonText);
    });
  } catch (error) {
    if (row.status === 'active') {
      try { writeRowFile(ctx, dir, row); } catch { /* best-effort rollback */ }
    }
    throw error instanceof MemoryError
      ? error : new MemoryError('MEMORY_LEDGER_UNAVAILABLE', 'memory skill update was not persisted');
  }
  if (row.status === 'active') invalidateCatalog(ctx);
  return memorySkillRecord(ledger, nextRow);
}

export function setMemorySkillModelInvocableRecord(
  ctx: SkillReviewContext,
  id: string,
  allowed: boolean,
  reason?: string,
): MemorySkillRecord {
  if (typeof id !== 'string' || id.length === 0 || id.length > 128) {
    throw new MemoryError('MEMORY_INVALID_INPUT', 'memory skill id must be a non-empty bounded string');
  }
  if (typeof allowed !== 'boolean') throw new MemoryError('MEMORY_INVALID_INPUT', 'allowed must be a boolean');
  const ledger = ctx.ledger;
  const row = ledger.getSkillById(id);
  if (row === undefined) throw new MemoryError('MEMORY_NOT_FOUND', 'memory skill not found');
  if (row.status !== 'active') {
    throw new MemoryError('MEMORY_INVALID_TRANSITION', 'only an active memory skill can change model invocation');
  }
  const disable = allowed ? 0 : 1;
  if (row.disable_model_invocation === disable) return memorySkillRecord(ledger, row);
  const dir = requireSkillsDir(ctx);
  const now = nowIso(ctx.clock);
  const revision = row.revision + 1;
  const version = row.version + 1;
  const reasonText = memorySkillReason(reason, allowed ? 'model_invocation_approved_by_user' : 'model_invocation_revoked_by_user');
  const nextRow: SkillRow = { ...row, disable_model_invocation: disable, version, revision, updated_at: now, reason: reasonText };
  try { writeRowFile(ctx, dir, nextRow); } catch {
    throw new MemoryError('MEMORY_SKILL_IO_FAILED', 'could not write the memory skill file');
  }
  try {
    ledger.transaction(() => {
      if (!ledger.updateSkill(nextRow)) throw new Error('memory skill row disappeared');
      appendAudit(ledger, nextRow, allowed ? 'model_invocation_approved' : 'model_invocation_revoked', 'active', reasonText, 'user', now);
      snapshotSkillVersion(ctx, nextRow, reasonText);
    });
  } catch (error) {
    try { writeRowFile(ctx, dir, row); } catch { /* best-effort rollback */ }
    throw error instanceof MemoryError
      ? error : new MemoryError('MEMORY_LEDGER_UNAVAILABLE', 'memory skill invocation update was not persisted');
  }
  invalidateCatalog(ctx);
  return memorySkillRecord(ledger, nextRow);
}

export function rejectMemorySkillRecord(ctx: SkillReviewContext, id: string, reason?: string): MemorySkillRecord {
  if (typeof id !== 'string' || id.length === 0 || id.length > 128) {
    throw new MemoryError('MEMORY_INVALID_INPUT', 'memory skill id must be a non-empty bounded string');
  }
  const ledger = ctx.ledger;
  const row = ledger.getSkillById(id);
  if (row === undefined) throw new MemoryError('MEMORY_NOT_FOUND', 'memory skill not found');
  if (row.status === 'rejected') return memorySkillRecord(ledger, row);
  if (row.status !== 'candidate') {
    throw new MemoryError('MEMORY_INVALID_TRANSITION', 'only a candidate memory skill can be rejected; retract a published skill');
  }
  const now = nowIso(ctx.clock);
  const reasonText = memorySkillReason(reason, 'rejected_by_user');
  const nextRow: SkillRow = {
    ...row, status: 'rejected', revision: row.revision + 1, rejected_at: now, updated_at: now, reason: reasonText,
  };
  ledger.transaction(() => {
    if (!ledger.updateSkill(nextRow)) throw new Error('memory skill row disappeared');
    appendAudit(ledger, nextRow, 'rejected', 'candidate', reasonText, 'user', now);
  });
  invalidateCatalog(ctx);
  return memorySkillRecord(ledger, nextRow);
}

export function retractMemorySkillRecord(ctx: SkillReviewContext, id: string, reason?: string): MemorySkillRecord {
  if (typeof id !== 'string' || id.length === 0 || id.length > 128) {
    throw new MemoryError('MEMORY_INVALID_INPUT', 'memory skill id must be a non-empty bounded string');
  }
  const ledger = ctx.ledger;
  const row = ledger.getSkillById(id);
  if (row === undefined) throw new MemoryError('MEMORY_NOT_FOUND', 'memory skill not found');
  if (row.status === 'retracted') return memorySkillRecord(ledger, row);
  if (row.status !== 'active') {
    throw new MemoryError('MEMORY_INVALID_TRANSITION', 'only an active memory skill can be retracted; reject a candidate');
  }
  const dir = requireSkillsDir(ctx);
  const now = nowIso(ctx.clock);
  const reasonText = memorySkillReason(reason, 'retracted_by_user');
  const nextRow: SkillRow = {
    ...row, status: 'retracted', revision: row.revision + 1, file_path: null,
    retracted_at: now, updated_at: now, reason: reasonText,
  };
  try {
    removeMemorySkillFile(dir, row.name);
  } catch {
    throw new MemoryError('MEMORY_SKILL_IO_FAILED', 'could not remove the memory skill file');
  }
  try {
    ledger.transaction(() => {
      if (!ledger.updateSkill(nextRow)) throw new Error('memory skill row disappeared');
      appendAudit(ledger, nextRow, 'retracted', 'active', reasonText, 'user', now);
    });
  } catch (error) {
    try { writeRowFile(ctx, dir, row); } catch { /* best-effort rollback */ }
    throw error instanceof MemoryError
      ? error : new MemoryError('MEMORY_LEDGER_UNAVAILABLE', 'memory skill retraction was not persisted');
  }
  invalidateCatalog(ctx);
  return memorySkillRecord(ledger, nextRow);
}

export function memorySkillRecordByAccessor(ledger: MemoryLedger, idOrName: string): { row: SkillRow; record: MemorySkillRecord } | undefined {
  if (typeof idOrName !== 'string' || idOrName.length === 0 || idOrName.length > 128) return undefined;
  const row = ledger.getSkillById(idOrName) ?? ledger.getSkillByName(idOrName);
  return row === undefined ? undefined : { row, record: memorySkillRecord(ledger, row) };
}

export function memorySkillAudits(ledger: MemoryLedger, idOrName: string): readonly MemorySkillAuditEntry[] {
  const found = memorySkillRecordByAccessor(ledger, idOrName);
  return found === undefined ? [] : found.record.audit;
}
