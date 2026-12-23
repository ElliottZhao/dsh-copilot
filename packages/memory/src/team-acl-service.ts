/** Spec #37 T16 (ticket #53) team sharing: MemorySpace / SpaceMember ACL, membership-intersected reads and cross-space copies. */
import { MemoryError, type MemoryCaller, type MemoryScope, type MemoryScopeFilter } from './contracts.ts';
import type { MemoryServiceHost } from './memory-service-host.ts';
import { getLedgerDatabase } from './ledger-database.ts';
import type { SqliteDatabase } from './sqlite-backend.ts';
import { nowIso } from './service-utils.ts';
import { requireCaller, scopeKeyOf, visibleScopeKeys } from './scope.ts';
import {
  MEMORY_SPACE_MEMBER_PRINCIPAL_TYPES, MEMORY_SPACE_MEMBER_ROLES, MEMORY_SPACE_NOTICE, MEMORY_SPACE_POLICY_VERSION,
  MEMORY_SPACE_TYPES, type MemorySpace, type MemorySpaceAuditEntry, type MemorySpaceCopyInput, type MemorySpaceCopyResult,
  type MemorySpaceCreateInput, type MemorySpaceMemberGrantInput, type MemorySpaceMemberResult, type MemorySpaceMemberTarget,
  type MemorySpaceMemberPrincipalType, type MemorySpaceMemberRole, type MemorySpaceSearchQuery, type MemorySpaceSearchResult,
  type SpaceMember,
} from './team-acl-contracts.ts';
import type { ContextMemoryRecord } from './record-contracts.ts';
import { recordRowToContextRecord, type MemoryRecordVersionRow } from './memory-record-store.ts';
import { hashText } from './safety.ts';
import { listMediaRefsForEvidence } from './media-ref-service.ts';
import type { MediaRef } from './media-ref-contracts.ts';

const SPACE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u;
const PRINCIPAL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,127}$/u;
const ROLE_RANK: Readonly<Record<MemorySpaceMemberRole, number>> = { reader: 1, writer: 2, owner: 3 };
const DEFAULT_SPACE_SEARCH_LIMIT = 20;
const MAX_SPACE_SEARCH_LIMIT = 100;

interface SpaceRow { readonly id: string; readonly space_type: string; readonly owner_id: string; readonly name: string; readonly created_at: string; readonly updated_at: string; }
interface MemberRow { readonly id: string; readonly space_id: string; readonly principal_type: string; readonly principal_id: string; readonly role: string; readonly created_at: string; readonly revoked_at: string | null; readonly granted_by: string; }
interface AuditRow { readonly id: string; readonly space_id: string; readonly actor: string; readonly action: string; readonly target_principal_type: string | null; readonly target_principal_id: string | null; readonly detail_json: string; readonly created_at: string; }

export interface SpaceAccess { readonly space: MemorySpace; readonly role: MemorySpaceMemberRole; }

function spaceFromRow(row: SpaceRow): MemorySpace {
  return {
    id: row.id,
    type: (MEMORY_SPACE_TYPES as readonly string[]).includes(row.space_type) ? row.space_type as MemorySpace['type'] : 'team',
    ownerId: row.owner_id,
    name: row.name,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function memberFromRow(row: MemberRow): SpaceMember {
  return {
    spaceId: row.space_id,
    principalType: row.principal_type as MemorySpaceMemberPrincipalType,
    principalId: row.principal_id,
    role: row.role as MemorySpaceMemberRole,
    createdAt: row.created_at,
    revokedAt: row.revoked_at,
  };
}

function parseDetail(json: string): Readonly<Record<string, unknown>> {
  try { const parsed: unknown = JSON.parse(json); return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {}; } catch { return {}; }
}

function auditFromRow(row: AuditRow): MemorySpaceAuditEntry {
  return {
    id: row.id, spaceId: row.space_id, actor: row.actor, action: row.action,
    ...(row.target_principal_type === null ? {} : { targetPrincipalType: row.target_principal_type }),
    ...(row.target_principal_id === null ? {} : { targetPrincipalId: row.target_principal_id }),
    detail: parseDetail(row.detail_json), createdAt: row.created_at,
  };
}

function callerMatchesPrincipal(principalType: string, principalId: string, caller: MemoryCaller): boolean {
  if (principalType === 'user') return caller.userId === principalId;
  if (principalType === 'agent') return typeof caller.agentId === 'string' && caller.agentId === principalId;
  if (principalType === 'role') return Array.isArray(caller.roles) && caller.roles.includes(principalId);
  return false;
}

/** All active memberships that apply to this caller (spaceId -> highest role). Re-read from SQLite on every call. */
export function activeSpaceRoles(db: SqliteDatabase, caller: MemoryCaller): Map<string, MemorySpaceMemberRole> {
  const roles = new Map<string, MemorySpaceMemberRole>();
  try {
    const owned = db.prepare('SELECT id FROM memory_spaces WHERE owner_id = ?').all(caller.userId) as unknown as { id: string }[];
    for (const row of owned) roles.set(row.id, 'owner');
    const rows = db.prepare('SELECT space_id, principal_type, principal_id, role FROM memory_space_members WHERE revoked_at IS NULL').all() as unknown as { space_id: string; principal_type: string; principal_id: string; role: string }[];
    for (const row of rows) {
      if (!callerMatchesPrincipal(row.principal_type, row.principal_id, caller)) continue;
      const role = (MEMORY_SPACE_MEMBER_ROLES as readonly string[]).includes(row.role) ? row.role as MemorySpaceMemberRole : 'reader';
      const existing = roles.get(row.space_id);
      if (existing === undefined || ROLE_RANK[role] > ROLE_RANK[existing]) roles.set(row.space_id, role);
    }
  } catch { /* a partially migrated ledger has no spaces */ }
  return roles;
}

export function spaceAccessFor(host: MemoryServiceHost, spaceId: string, caller: MemoryCaller): SpaceAccess | undefined {
  if (typeof spaceId !== 'string' || spaceId.length === 0 || spaceId.length > 128) return undefined;
  let db: SqliteDatabase;
  try { db = getLedgerDatabase(host.requireLedger()); } catch { return undefined; }
  const row = db.prepare('SELECT * FROM memory_spaces WHERE id = ?').get(spaceId) as unknown as SpaceRow | undefined;
  if (row === undefined) return undefined;
  const role = activeSpaceRoles(db, caller).get(spaceId);
  if (role === undefined) return undefined;
  return { space: spaceFromRow(row), role };
}

export function hasSpaceRole(host: MemoryServiceHost, spaceId: string, caller: MemoryCaller, minimum: MemorySpaceMemberRole): boolean {
  const access = spaceAccessFor(host, spaceId, caller);
  return access !== undefined && ROLE_RANK[access.role] >= ROLE_RANK[minimum];
}

/** Permission check for a media/evidence record whose scope is a team space. */
export function canAccessTeamScope(host: MemoryServiceHost, scopeType: string, scopeId: string, caller: MemoryCaller): boolean {
  return scopeType === 'team' && hasSpaceRole(host, scopeId, caller, 'reader');
}

function emitEvent(host: MemoryServiceHost, type: string, data: Readonly<Record<string, unknown>>): void {
  try { (host as unknown as { enqueueMemoryWebhookEvent?: (type: string, data: Readonly<Record<string, unknown>>) => void }).enqueueMemoryWebhookEvent?.(type, data); } catch { /* webhook enqueue is fail-open */ }
}

function recordSpaceAudit(
  host: MemoryServiceHost, db: SqliteDatabase, spaceId: string, actor: string, action: string,
  detail: Readonly<Record<string, unknown>> = {},
  target?: { readonly principalType?: string | undefined; readonly principalId?: string | undefined },
): void {
  db.prepare('INSERT INTO memory_space_audit(id, space_id, actor, action, target_principal_type, target_principal_id, detail_json, created_at, sensitivity, retention_policy) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(host.newId('spaud'), spaceId, actor, action, target?.principalType ?? null, target?.principalId ?? null, JSON.stringify(detail), nowIso(host.clock), 'normal', 'indefinite');
}

function validateSpaceName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 200 || /[\u0000-\u001f\u007f]/u.test(trimmed)) return undefined;
  return trimmed;
}

export function createMemorySpace(host: MemoryServiceHost, input: MemorySpaceCreateInput, caller: MemoryCaller): MemorySpace {
  const resolvedCaller = requireCaller(caller);
  if (input === null || typeof input !== 'object' || Array.isArray(input)) throw new MemoryError('MEMORY_INVALID_INPUT', 'space input must be an object');
  const name = validateSpaceName(input.name);
  if (name === undefined) throw new MemoryError('MEMORY_INVALID_INPUT', 'space name must be a non-empty bounded string');
  const type = input.type === undefined ? 'team' : input.type;
  if (!(MEMORY_SPACE_TYPES as readonly string[]).includes(type)) throw new MemoryError('MEMORY_INVALID_INPUT', 'space type must be personal, project or team');
  if (input.ownerId !== undefined && input.ownerId !== resolvedCaller.userId) throw new MemoryError('MEMORY_SPACE_FORBIDDEN', 'only the owner can create or share a space');
  const id = input.id === undefined ? host.newId('space') : input.id;
  if (typeof id !== 'string' || !SPACE_ID_PATTERN.test(id)) throw new MemoryError('MEMORY_INVALID_INPUT', 'space id must be a bounded safe identifier');
  const ledger = host.requireLedger();
  const db = getLedgerDatabase(ledger);
  const now = nowIso(host.clock);
  if (db.prepare('SELECT 1 AS ok FROM memory_spaces WHERE id = ?').get(id) !== undefined) throw new MemoryError('MEMORY_SPACE_EXISTS', 'memory space already exists');
  ledger.transaction(() => {
    db.prepare('INSERT INTO memory_spaces(id, space_type, owner_id, name, created_at, updated_at, sensitivity, retention_policy) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, type, resolvedCaller.userId, name, now, now, 'normal', 'state');
    db.prepare('INSERT INTO memory_space_members(id, space_id, principal_type, principal_id, role, created_at, revoked_at, granted_by, updated_at, sensitivity, retention_policy) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(host.newId('spmem'), id, 'user', resolvedCaller.userId, 'owner', now, null, resolvedCaller.userId, now, 'normal', 'state');
    recordSpaceAudit(host, db, id, resolvedCaller.userId, 'space_created', { type, name });
  });
  emitEvent(host, 'memory.space.created', { spaceId: id, type, ownerId: resolvedCaller.userId });
  const row = db.prepare('SELECT * FROM memory_spaces WHERE id = ?').get(id) as unknown as SpaceRow;
  return spaceFromRow(row);
}

export function getMemorySpace(host: MemoryServiceHost, spaceId: string, caller: MemoryCaller): MemorySpace | undefined {
  let resolvedCaller: MemoryCaller;
  try { resolvedCaller = requireCaller(caller); } catch { return undefined; }
  return spaceAccessFor(host, spaceId, resolvedCaller)?.space;
}

export function listMemorySpaces(host: MemoryServiceHost, caller: MemoryCaller): readonly MemorySpace[] {
  let resolvedCaller: MemoryCaller;
  try { resolvedCaller = requireCaller(caller); } catch { return []; }
  const db = getLedgerDatabase(host.requireLedger());
  const roles = activeSpaceRoles(db, resolvedCaller);
  if (roles.size === 0) return [];
  const rows = db.prepare('SELECT * FROM memory_spaces ORDER BY created_at ASC, id ASC').all() as unknown as SpaceRow[];
  return rows.filter((row) => roles.has(row.id)).map(spaceFromRow);
}

function memberFailure(code: string, reason: string): MemorySpaceMemberResult {
  return { ok: false, code, reason };
}

function validateGrantInput(input: MemorySpaceMemberGrantInput): string | undefined {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return 'member grant must be an object';
  if (!(MEMORY_SPACE_MEMBER_PRINCIPAL_TYPES as readonly string[]).includes(input.principalType)) return 'principalType must be user, agent or role';
  if (typeof input.principalId !== 'string' || !PRINCIPAL_ID_PATTERN.test(input.principalId)) return 'principalId must be a bounded safe identifier';
  if (!(MEMORY_SPACE_MEMBER_ROLES as readonly string[]).includes(input.role)) return 'role must be owner, writer or reader';
  return undefined;
}

export function grantSpaceMember(host: MemoryServiceHost, spaceId: string, input: MemorySpaceMemberGrantInput, caller: MemoryCaller): MemorySpaceMemberResult {
  let resolvedCaller: MemoryCaller;
  try { resolvedCaller = requireCaller(caller); } catch (error) { return memberFailure(error instanceof MemoryError ? error.code : 'MEMORY_CONTEXT_UNAVAILABLE', 'caller identity is required'); }
  const access = spaceAccessFor(host, spaceId, resolvedCaller);
  if (access === undefined) return memberFailure('MEMORY_SPACE_FORBIDDEN', 'only an active owner can share this space');
  if (access.role !== 'owner') return memberFailure('MEMORY_SPACE_FORBIDDEN', 'only an owner can grant space membership');
  const invalid = validateGrantInput(input);
  if (invalid !== undefined) return memberFailure('MEMORY_INVALID_INPUT', invalid);
  const ledger = host.requireLedger();
  const db = getLedgerDatabase(ledger);
  const now = nowIso(host.clock);
  let member: SpaceMember | undefined;
  ledger.transaction(() => {
    const existing = db.prepare('SELECT * FROM memory_space_members WHERE space_id = ? AND principal_type = ? AND principal_id = ?')
      .get(spaceId, input.principalType, input.principalId) as unknown as MemberRow | undefined;
    if (existing === undefined) {
      const id = host.newId('spmem');
      db.prepare('INSERT INTO memory_space_members(id, space_id, principal_type, principal_id, role, created_at, revoked_at, granted_by, updated_at, sensitivity, retention_policy) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(id, spaceId, input.principalType, input.principalId, input.role, now, null, resolvedCaller.userId, now, 'normal', 'state');
    } else {
      db.prepare('UPDATE memory_space_members SET role = ?, revoked_at = NULL, created_at = ?, granted_by = ?, updated_at = ? WHERE id = ?')
        .run(input.role, now, resolvedCaller.userId, now, existing.id);
    }
    recordSpaceAudit(host, db, spaceId, resolvedCaller.userId, 'member_granted', { role: input.role }, input);
    const row = db.prepare('SELECT * FROM memory_space_members WHERE space_id = ? AND principal_type = ? AND principal_id = ?')
      .get(spaceId, input.principalType, input.principalId) as unknown as MemberRow;
    member = memberFromRow(row);
  });
  emitEvent(host, 'memory.space.member_granted', { spaceId, principalType: input.principalType, role: input.role });
  return { ok: true, ...(member === undefined ? {} : { member }) };
}

export function revokeSpaceMember(host: MemoryServiceHost, spaceId: string, target: MemorySpaceMemberTarget, caller: MemoryCaller): MemorySpaceMemberResult {
  let resolvedCaller: MemoryCaller;
  try { resolvedCaller = requireCaller(caller); } catch (error) { return memberFailure(error instanceof MemoryError ? error.code : 'MEMORY_CONTEXT_UNAVAILABLE', 'caller identity is required'); }
  const access = spaceAccessFor(host, spaceId, resolvedCaller);
  if (access === undefined) return memberFailure('MEMORY_SPACE_FORBIDDEN', 'only an active owner can revoke membership');
  if (access.role !== 'owner') return memberFailure('MEMORY_SPACE_FORBIDDEN', 'only an owner can revoke space membership');
  if (target === null || typeof target !== 'object' || typeof target.principalType !== 'string' || typeof target.principalId !== 'string') {
    return memberFailure('MEMORY_INVALID_INPUT', 'principalType and principalId are required');
  }
  const ledger = host.requireLedger();
  const db = getLedgerDatabase(ledger);
  const existing = db.prepare('SELECT * FROM memory_space_members WHERE space_id = ? AND principal_type = ? AND principal_id = ?')
    .get(spaceId, target.principalType, target.principalId) as unknown as MemberRow | undefined;
  if (existing === undefined || existing.revoked_at !== null) return memberFailure('MEMORY_SPACE_MEMBER_NOT_FOUND', 'active space member not found');
  if (target.principalType === 'user' && target.principalId === access.space.ownerId) {
    return memberFailure('MEMORY_SPACE_OWNER_PROTECTED', 'the space owner cannot be revoked; transfer ownership explicitly');
  }
  const now = nowIso(host.clock);
  let member: SpaceMember | undefined;
  ledger.transaction(() => {
    db.prepare('UPDATE memory_space_members SET revoked_at = ?, updated_at = ? WHERE id = ?').run(now, now, existing.id);
    recordSpaceAudit(host, db, spaceId, resolvedCaller.userId, 'member_revoked', {}, target);
    const row = db.prepare('SELECT * FROM memory_space_members WHERE id = ?').get(existing.id) as unknown as MemberRow;
    member = memberFromRow(row);
  });
  emitEvent(host, 'memory.space.member_revoked', { spaceId, principalType: target.principalType });
  return { ok: true, ...(member === undefined ? {} : { member }) };
}

export function listSpaceMembers(host: MemoryServiceHost, spaceId: string, caller: MemoryCaller): readonly SpaceMember[] {
  let resolvedCaller: MemoryCaller;
  try { resolvedCaller = requireCaller(caller); } catch { return []; }
  if (spaceAccessFor(host, spaceId, resolvedCaller) === undefined) return [];
  const db = getLedgerDatabase(host.requireLedger());
  return (db.prepare('SELECT * FROM memory_space_members WHERE space_id = ? ORDER BY created_at ASC, id ASC').all(spaceId) as unknown as MemberRow[]).map(memberFromRow);
}

export function listSpaceAudit(host: MemoryServiceHost, spaceId: string, caller: MemoryCaller): readonly MemorySpaceAuditEntry[] {
  let resolvedCaller: MemoryCaller;
  try { resolvedCaller = requireCaller(caller); } catch { return []; }
  if (spaceAccessFor(host, spaceId, resolvedCaller) === undefined) return [];
  const db = getLedgerDatabase(host.requireLedger());
  return (db.prepare('SELECT * FROM memory_space_audit WHERE space_id = ? ORDER BY created_at DESC, id DESC LIMIT 500').all(spaceId) as unknown as AuditRow[]).map(auditFromRow);
}

/** Read a team-scoped record only after checking the caller's live membership (never cached). */
export function getSpaceMemoryRecord(host: MemoryServiceHost, spaceId: string, ref: string, caller: MemoryCaller): ContextMemoryRecord | undefined {
  let resolvedCaller: MemoryCaller;
  try { resolvedCaller = requireCaller(caller); } catch { return undefined; }
  if (spaceAccessFor(host, spaceId, resolvedCaller) === undefined) return undefined;
  if (typeof ref !== 'string' || ref.length === 0 || ref.length > 128) return undefined;
  const db = getLedgerDatabase(host.requireLedger());
  const now = nowIso(host.clock);
  const byVersion = db.prepare("SELECT * FROM memory_record_versions WHERE version_id = ? AND scope_type = 'team' AND scope_id = ?").get(ref, spaceId) as unknown as MemoryRecordVersionRow | undefined;
  const row = byVersion ?? (db.prepare("SELECT * FROM memory_record_versions WHERE logical_id = ? AND scope_type = 'team' AND scope_id = ? ORDER BY version DESC LIMIT 1").get(ref, spaceId) as unknown as MemoryRecordVersionRow | undefined);
  if (row === undefined) return undefined;
  return recordRowToContextRecord(row, now);
}

export function listSpaceMemoryRecords(host: MemoryServiceHost, spaceId: string, caller: MemoryCaller, options: { readonly includeHistory?: boolean | undefined; readonly limit?: number | undefined } = {}): readonly ContextMemoryRecord[] {
  let resolvedCaller: MemoryCaller;
  try { resolvedCaller = requireCaller(caller); } catch { return []; }
  if (spaceAccessFor(host, spaceId, resolvedCaller) === undefined) return [];
  const db = getLedgerDatabase(host.requireLedger());
  const now = nowIso(host.clock);
  const rows = db.prepare("SELECT * FROM memory_record_versions WHERE scope_type = 'team' AND scope_id = ? ORDER BY created_at DESC, version DESC").all(spaceId) as unknown as MemoryRecordVersionRow[];
  const latest = new Map<string, string>();
  for (const row of rows) { const current = latest.get(row.logical_id); if (current === undefined || row.version > Number(current)) latest.set(row.logical_id, String(row.version)); }
  const limit = options.limit === undefined ? 100 : Math.min(200, Math.max(1, Math.trunc(options.limit)));
  const out: ContextMemoryRecord[] = [];
  for (const row of rows) {
    if (options.includeHistory !== true && Number(latest.get(row.logical_id)) !== row.version) continue;
    out.push(recordRowToContextRecord(row, now));
    if (out.length >= limit) break;
  }
  return out;
}

function searchTokens(query: string | undefined): string[] {
  if (typeof query !== 'string') return [];
  return [...new Set(query.toLowerCase().match(/[a-z0-9_\u4e00-\u9fff]{2,}/gu) ?? [])].slice(0, 16);
}

export function searchSpaceMemory(host: MemoryServiceHost, caller: MemoryCaller, query: MemorySpaceSearchQuery): MemorySpaceSearchResult {
  const empty = (code: string, reason: string, spaceIds: readonly string[] = []): MemorySpaceSearchResult => ({
    ok: false, code, reason, items: [], total: 0, truncated: false, spaceIds, mediaRefs: [], notice: MEMORY_SPACE_NOTICE,
  });
  let resolvedCaller: MemoryCaller;
  try { resolvedCaller = requireCaller(caller); } catch { return empty('MEMORY_CONTEXT_UNAVAILABLE', 'caller identity is required'); }
  if (query === null || typeof query !== 'object' || Array.isArray(query)) return empty('MEMORY_INVALID_INPUT', 'space search query must be an object');
  const ledger = host.requireLedger();
  const db = getLedgerDatabase(ledger);
  const roles = activeSpaceRoles(db, resolvedCaller);
  const requested: string[] = [];
  if (typeof query.spaceId === 'string') requested.push(query.spaceId);
  if (Array.isArray(query.spaceIds)) for (const id of query.spaceIds) if (typeof id === 'string' && !requested.includes(id)) requested.push(id);
  for (const id of requested) {
    if (!roles.has(id)) return empty('MEMORY_SPACE_FORBIDDEN', 'caller is not a member of the requested space', requested);
  }
  const allowed = requested.length > 0 ? requested : [...roles.keys()];
  if (allowed.length === 0) return { ok: true, items: [], total: 0, truncated: false, spaceIds: [], mediaRefs: [], notice: MEMORY_SPACE_NOTICE };
  const tokens = searchTokens(query.query);
  const now = nowIso(host.clock);
  const limit = query.limit === undefined ? DEFAULT_SPACE_SEARCH_LIMIT : Math.min(MAX_SPACE_SEARCH_LIMIT, Math.max(1, Math.trunc(query.limit)));
  const matches: ContextMemoryRecord[] = [];
  const mediaRefs: MediaRef[] = [];
  const seenMedia = new Set<string>();
  for (const spaceId of allowed) {
    const rows = db.prepare("SELECT * FROM memory_record_versions WHERE scope_type = 'team' AND scope_id = ? ORDER BY created_at DESC, version DESC").all(spaceId) as unknown as MemoryRecordVersionRow[];
    const latestVersion = new Map<string, number>();
    for (const row of rows) { const current = latestVersion.get(row.logical_id); if (current === undefined || row.version > current) latestVersion.set(row.logical_id, row.version); }
    for (const row of rows) {
      if (query.includeHistory !== true && latestVersion.get(row.logical_id) !== row.version) continue;
      if (row.retention_status !== 'active') continue;
      const record = recordRowToContextRecord(row, now);
      let hay = [record.claim, record.memoryType, record.context.taskGoal, record.context.situation, record.context.trigger, record.context.beforeState, record.context.action, record.context.outcome].join('\n').toLowerCase();
      if (tokens.length > 0) {
        const evidenceIds = record.evidenceRefs.map((ref) => ref.evidenceId);
        for (const evidenceId of evidenceIds) {
          try { const ev = db.prepare('SELECT excerpt FROM evidence WHERE id = ?').get(evidenceId) as { excerpt?: unknown } | undefined; if (typeof ev?.excerpt === 'string') hay += '\n' + ev.excerpt.toLowerCase(); } catch { /* evidence text is optional */ }
        }
        if (!tokens.some((token) => hay.includes(token))) continue;
      }
      matches.push(record);
      for (const ref of listMediaRefsForEvidence(db, record.evidenceRefs.map((entry) => entry.evidenceId))) {
        if (seenMedia.has(ref.mediaId)) continue; seenMedia.add(ref.mediaId); mediaRefs.push(ref);
      }
    }
  }
  return { ok: true, items: matches.slice(0, limit), total: matches.length, truncated: matches.length > limit, spaceIds: allowed, mediaRefs, notice: MEMORY_SPACE_NOTICE };
}

function newRecordId(host: MemoryServiceHost): { logicalId: string; versionId: string } { return { logicalId: host.newId('mrec'), versionId: host.newId('mver') }; }

export function copyMemoryRecordToSpace(host: MemoryServiceHost, input: MemorySpaceCopyInput, caller: MemoryCaller): MemorySpaceCopyResult {
  let resolvedCaller: MemoryCaller;
  try { resolvedCaller = requireCaller(caller); } catch (error) { return { ok: false, code: error instanceof MemoryError ? error.code : 'MEMORY_CONTEXT_UNAVAILABLE', reason: 'caller identity is required' }; }
  if (input === null || typeof input !== 'object' || typeof input.sourceRef !== 'string' || input.sourceRef.length === 0 || input.sourceRef.length > 128 || typeof input.targetSpaceId !== 'string' || input.targetSpaceId.length === 0 || input.targetSpaceId.length > 128) {
    return { ok: false, code: 'MEMORY_INVALID_INPUT', reason: 'sourceRef and targetSpaceId are required' };
  }
  const access = spaceAccessFor(host, input.targetSpaceId, resolvedCaller);
  if (access === undefined || ROLE_RANK[access.role] < ROLE_RANK.writer) return { ok: false, code: 'MEMORY_SPACE_FORBIDDEN', reason: 'caller cannot write to the target space' };
  const ledger = host.requireLedger();
  const db = getLedgerDatabase(ledger);
  const sourceRow = (db.prepare('SELECT * FROM memory_record_versions WHERE version_id = ?').get(input.sourceRef) as unknown as MemoryRecordVersionRow | undefined)
    ?? (db.prepare('SELECT * FROM memory_record_versions WHERE logical_id = ? ORDER BY version DESC LIMIT 1').get(input.sourceRef) as unknown as MemoryRecordVersionRow | undefined);
  if (sourceRow === undefined) return { ok: false, code: 'MEMORY_NOT_FOUND', reason: 'source memory record not found' };
  const sourceScopeKey = scopeKeyOf(sourceRow.scope_type as MemoryScope['type'], sourceRow.scope_id);
  const sourceAuthorized = sourceRow.scope_type === 'team'
    ? activeSpaceRoles(db, resolvedCaller).has(sourceRow.scope_id)
    : visibleScopeKeys(resolvedCaller).has(sourceScopeKey);
  if (!sourceAuthorized) return { ok: false, code: 'MEMORY_NOT_FOUND', reason: 'source memory record not found' };
  const now = nowIso(host.clock);
  const { logicalId, versionId } = newRecordId(host);
  const originRef = sourceRow.logical_id + '@' + sourceRow.version_id;
  const provenance = { ...(() => { try { return JSON.parse(sourceRow.provenance_json) as Record<string, unknown>; } catch { return {}; } })(), actor: resolvedCaller.userId, createdAt: now, supersedes: [], mergedFrom: [] };
  let created: ContextMemoryRecord | undefined;
  ledger.transaction(() => {
    db.prepare('INSERT INTO memory_records(logical_id, scope_type, scope_id, latest_version_id, version_count, sensitivity, retention_status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(logicalId, 'team', input.targetSpaceId, versionId, 1, sourceRow.sensitivity, sourceRow.retention_status, now, now);
    db.prepare('INSERT INTO memory_record_versions(version_id, logical_id, version, scope_type, scope_id, record_kind, memory_type, claim, context_json, applicability_json, evidence_refs_json, verification_refs_json, outcome_refs_json, confidence_interval_json, provenance_json, episode_ref, goal_spec_ref, authority_class, epistemic_status, pinned, normative_priority, evidence_tier, governance, validity, sensitivity, language, retention_policy, retention_status, expires_at, source_evidence_expires_at, content_hash, redaction_state, created_at, space_id, origin_ref) VALUES (' + Array(35).fill('?').join(', ') + ')')
      .run(versionId, logicalId, 1, 'team', input.targetSpaceId, sourceRow.record_kind, sourceRow.memory_type, sourceRow.claim, sourceRow.context_json, sourceRow.applicability_json, sourceRow.evidence_refs_json, sourceRow.verification_refs_json, sourceRow.outcome_refs_json, sourceRow.confidence_interval_json, JSON.stringify(provenance), sourceRow.episode_ref, sourceRow.goal_spec_ref, sourceRow.authority_class, sourceRow.epistemic_status, sourceRow.pinned, sourceRow.normative_priority, sourceRow.evidence_tier, sourceRow.governance, sourceRow.validity, sourceRow.sensitivity, sourceRow.language, sourceRow.retention_policy, sourceRow.retention_status, sourceRow.expires_at, sourceRow.source_evidence_expires_at, sourceRow.content_hash, sourceRow.redaction_state, now, input.targetSpaceId, originRef);
    recordSpaceAudit(host, db, input.targetSpaceId, resolvedCaller.userId, 'record_copied', { logicalId, sourceLogicalId: sourceRow.logical_id, sourceVersionId: sourceRow.version_id, originRef });
    const row = db.prepare('SELECT * FROM memory_record_versions WHERE version_id = ?').get(versionId) as unknown as MemoryRecordVersionRow;
    created = recordRowToContextRecord(row, now);
  });
  emitEvent(host, 'memory.record.copied', { spaceId: input.targetSpaceId, logicalId, sourceLogicalId: sourceRow.logical_id });
  return { ok: true, record: created, sourceLogicalId: sourceRow.logical_id, sourceVersionId: sourceRow.version_id, originRef };
}

export function auditSpaceRecord(host: MemoryServiceHost, spaceId: string, actor: string, action: string, detail: Readonly<Record<string, unknown>>): void {
  try { recordSpaceAudit(host, getLedgerDatabase(host.requireLedger()), spaceId, actor, action, detail); } catch { /* audit is best effort after a committed record change */ }
}

export function spaceAuditSummary(host: MemoryServiceHost): { spaces: number; members: number; audit: number } {
  try {
    const db = getLedgerDatabase(host.requireLedger());
    const n = (table: string): number => Number((db.prepare('SELECT COUNT(*) AS n FROM ' + table).get() as { n?: number } | undefined)?.n ?? 0);
    return { spaces: n('memory_spaces'), members: n('memory_space_members'), audit: n('memory_space_audit') };
  } catch { return { spaces: 0, members: 0, audit: 0 }; }
}

export function spaceScopeOf(spaceId: string): MemoryScope { return { type: 'team', id: spaceId }; }
export type { MemoryScopeFilter };
