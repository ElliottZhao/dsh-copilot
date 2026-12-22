/** Entity extraction, aliases, scope-local dedupe, reversible merge and memory links (T11 / #48). */
import { MemoryError, type MemoryCaller, type MemoryScope, type MemoryScopeFilter, type MemoryScopeInput } from './contracts.ts';
import type { MemoryLedger } from './ledger.ts';
import { getLedgerDatabase } from './ledger-database.ts';
import { containsSecretLikeText } from './secrets.ts';
import { requireCaller, resolveRequestedScope, resolveScopeFilter, scopeKeyOfRow, visibleScopeKeys } from './scope.ts';
import type {
  EntityIndexResult, EntityListOptions, EntityMentionInput, EntityMergeInput, EntityMergeResult, EntityUpsertInput,
  MemoryEntity, MemoryEntityLink,
} from './entities-conflicts-contracts.ts';
import { ENTITY_GENERATOR_VERSION, ENTITY_POLICY_VERSION } from './entities-conflicts-contracts.ts';

export interface EntitiesHost {
  readonly clock: () => Date;
  newId(prefix: string): string;
  requireLedger(): MemoryLedger;
}

interface EntityRow {
  readonly id: string;
  readonly scope_type: string;
  readonly scope_id: string;
  readonly task_id: string | null;
  readonly canonical_name: string;
  readonly canonical_key: string;
  readonly entity_type: string;
  readonly language: string;
  readonly evidence_ids_json: string;
  readonly mention_count: number;
  readonly merged_into_entity_id: string | null;
  readonly merged_at: string | null;
  readonly sensitivity: string;
  readonly retention_policy: string;
  readonly created_at: string;
  readonly updated_at: string;
}

interface AliasRow {
  readonly id: string;
  readonly entity_id: string;
  readonly alias: string;
  readonly alias_key: string;
  readonly language: string;
  readonly source: string;
  readonly evidence_id: string | null;
  readonly created_at: string;
}

const MAX_ENTITY_NAME_CHARS = 200;
const MAX_ALIASES_PER_ENTITY = 32;

/** Scope-local, case/width-insensitive dedupe key. It never translates or transliterates the original name. */
export function normalizeEntityKey(name: string): string {
  return name.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();
}

function languageOf(text: string): string {
  if (/[\p{Script=Han}]/u.test(text)) return 'zh';
  if (/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(text)) return 'ja';
  if (/[\p{Script=Hangul}]/u.test(text)) return 'ko';
  if (/[A-Za-z]/u.test(text)) return 'und';
  return 'und';
}

const LATIN_STOPWORDS: ReadonlySet<string> = new Set([
  'the', 'this', 'that', 'these', 'those', 'a', 'an', 'and', 'or', 'but', 'if', 'in', 'on', 'at', 'for', 'to', 'from',
  'with', 'without', 'when', 'while', 'also', 'note', 'however', 'it', 'we', 'you', 'they', 'he', 'she', 'user', 'memory',
  'search', 'verify', 'before', 'after', 'only', 'never', 'always', 'should', 'must', 'can', 'will', 'do', 'does', 'did',
  'is', 'are', 'was', 'were', 'be', 'been', 'being', 'no', 'not', 'yes', 'every', 'each', 'all', 'some', 'any', 'more',
  'most', 'less', 'new', 'old', 'next', 'last', 'first', 'second', 'one', 'two', 'use', 'using', 'keep', 'store', 'remember',
]);

const CJK_SUFFIXES: readonly { readonly pattern: string; readonly type: string }[] = [
  { pattern: '项目', type: 'project' }, { pattern: '计划', type: 'project' }, { pattern: '公司', type: 'organization' },
  { pattern: '团队', type: 'organization' }, { pattern: '系统', type: 'system' }, { pattern: '平台', type: 'product' },
  { pattern: '服务', type: 'system' }, { pattern: '产品', type: 'product' }, { pattern: '协议', type: 'concept' },
  { pattern: '模型', type: 'concept' }, { pattern: '插件', type: 'product' }, { pattern: '数据库', type: 'product' },
  { pattern: '仓库', type: 'place' }, { pattern: '文档', type: 'concept' }, { pattern: '规则', type: 'concept' },
  { pattern: '工具', type: 'product' },
];

export interface ExtractedEntityMention {
  readonly name: string;
  readonly entityType: string;
  readonly language: string;
  readonly aliases: readonly string[];
}

function pushMention(target: ExtractedEntityMention[], seen: Set<string>, name: string, entityType: string, language?: string): void {
  const trimmed = name.trim();
  if (trimmed.length < 2 || trimmed.length > MAX_ENTITY_NAME_CHARS) return;
  if (containsSecretLikeText(trimmed)) return;
  const key = normalizeEntityKey(trimmed);
  if (key.length === 0 || seen.has(key)) return;
  seen.add(key);
  target.push({ name: trimmed, entityType, language: language ?? languageOf(trimmed), aliases: [] });
}

/**
 * Deterministic, local-only entity extraction. It preserves the original language/proper-noun spelling:
 * quoted names (CJK and Latin), capitalized Latin proper-noun sequences and CJK names with an explicit
 * organizational suffix are candidates. No translation or transliteration is performed.
 */
export function extractEntityMentions(text: string): readonly ExtractedEntityMention[] {
  if (typeof text !== 'string' || text.trim().length === 0) return [];
  const mentions: ExtractedEntityMention[] = [];
  const seen = new Set<string>();
  for (const match of text.matchAll(/[「『“"《]([^」』”"》\n]{2,80})[」』”"》]/gu)) {
    const value = match[1];
    if (value !== undefined) pushMention(mentions, seen, value, 'unknown');
  }
  for (const match of text.matchAll(/(?<![\p{L}\p{N}_])[\p{Lu}][\p{L}\p{N}_-]*(?:\s+[\p{Lu}][\p{L}\p{N}_-]*)*/gu)) {
    const value = match[0].trim();
    const first = value.split(/\s+/u)[0] ?? '';
    if (LATIN_STOPWORDS.has(first.toLowerCase())) continue;
    if (value.length < 2) continue;
    pushMention(mentions, seen, value, 'unknown', value);
  }
  for (const suffix of CJK_SUFFIXES) {
    const pattern = new RegExp('([\\p{Script=Han}]{2,8}' + suffix.pattern + ')', 'gu');
    for (const match of text.matchAll(pattern)) {
      const value = match[1];
      if (value !== undefined) pushMention(mentions, seen, value, suffix.type);
    }
  }
  return mentions;
}

function parseJsonArray(value: string): readonly string[] {
  try {
    const parsed: unknown = JSON.parse(value);
    if (Array.isArray(parsed)) return parsed.filter((entry): entry is string => typeof entry === 'string');
  } catch { /* malformed derived json */ }
  return [];
}

function rowToEntity(row: EntityRow, aliases: readonly string[]): MemoryEntity {
  return {
    id: row.id,
    scope: { type: row.scope_type as MemoryScope['type'], id: row.scope_id },
    canonicalName: row.canonical_name,
    entityType: row.entity_type,
    language: row.language,
    aliases,
    evidenceIds: parseJsonArray(row.evidence_ids_json),
    mentionCount: row.mention_count,
    mergedIntoEntityId: row.merged_into_entity_id,
    mergedAt: row.merged_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function aliasesFor(db: ReturnType<typeof getLedgerDatabase>, entityId: string): readonly string[] {
  const rows = db.prepare('SELECT alias FROM entity_aliases WHERE entity_id = ? ORDER BY created_at ASC, alias ASC').all(entityId) as unknown as { readonly alias: string }[];
  return rows.map((row) => row.alias);
}

function entityById(db: ReturnType<typeof getLedgerDatabase>, id: string): EntityRow | undefined {
  return db.prepare('SELECT * FROM entities WHERE id = ?').get(id) as unknown as EntityRow | undefined;
}

function findEntityRow(db: ReturnType<typeof getLedgerDatabase>, scope: MemoryScope, name: string): EntityRow | undefined {
  const key = normalizeEntityKey(name);
  if (key.length === 0) return undefined;
  const canonical = db.prepare('SELECT * FROM entities WHERE scope_type = ? AND scope_id = ? AND canonical_key = ?')
    .get(scope.type, scope.id, key) as unknown as EntityRow | undefined;
  if (canonical !== undefined) return canonical;
  const alias = db.prepare('SELECT e.* FROM entity_aliases a JOIN entities e ON e.id = a.entity_id WHERE a.scope_type = ? AND a.scope_id = ? AND a.alias_key = ?')
    .get(scope.type, scope.id, key) as unknown as EntityRow | undefined;
  return alias;
}

function followMerge(db: ReturnType<typeof getLedgerDatabase>, row: EntityRow): EntityRow {
  let current = row;
  const seen = new Set<string>();
  for (let hop = 0; hop < 16; hop += 1) {
    if (current.merged_into_entity_id === null || seen.has(current.id)) break;
    seen.add(current.id);
    const next = entityById(db, current.merged_into_entity_id);
    if (next === undefined) break;
    current = next;
  }
  return current;
}

function validateEntityName(value: unknown, field: string): string {
  if (typeof value !== 'string') throw new MemoryError('MEMORY_INVALID_INPUT', field + ' must be a string');
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_ENTITY_NAME_CHARS) throw new MemoryError('MEMORY_INVALID_INPUT', field + ' must be a non-empty bounded string');
  return trimmed;
}

function addEvidence(db: ReturnType<typeof getLedgerDatabase>, row: EntityRow, evidenceId: string | undefined, now: string, mention: EntityMentionInput): EntityRow {
  const existingEvidence = parseJsonArray(row.evidence_ids_json);
  const nextEvidence = evidenceId === undefined || existingEvidence.includes(evidenceId) ? existingEvidence : [...existingEvidence, evidenceId];
  const nextType = row.entity_type === 'unknown' && typeof mention.entityType === 'string' && mention.entityType.trim().length > 0 ? mention.entityType.trim().slice(0, 60) : row.entity_type;
  const nextLanguage = row.language === 'und' && typeof mention.language === 'string' && mention.language.trim().length > 0 ? mention.language.trim().slice(0, 32) : row.language;
  db.prepare('UPDATE entities SET evidence_ids_json = ?, mention_count = mention_count + 1, entity_type = ?, language = ?, updated_at = ? WHERE id = ?')
    .run(JSON.stringify(nextEvidence), nextType, nextLanguage, now, row.id);
  return entityById(db, row.id) as EntityRow;
}

function ensureAliases(db: ReturnType<typeof getLedgerDatabase>, host: EntitiesHost, entityId: string, scope: MemoryScope, aliases: readonly string[], evidenceId: string | undefined, now: string): number {
  let added = 0;
  const current = aliasesFor(db, entityId);
  if (current.length >= MAX_ALIASES_PER_ENTITY) return 0;
  for (const raw of aliases) {
    if (typeof raw !== 'string') continue;
    const alias = raw.trim();
    if (alias.length < 1 || alias.length > MAX_ENTITY_NAME_CHARS) continue;
    const key = normalizeEntityKey(alias);
    if (key.length === 0) continue;
    if (aliasesFor(db, entityId).some((entry) => normalizeEntityKey(entry) === key)) continue;
    const exists = db.prepare('SELECT id FROM entity_aliases WHERE scope_type = ? AND scope_id = ? AND alias_key = ?').get(scope.type, scope.id, key);
    if (exists !== undefined) continue;
    const canonicalOwner = db.prepare('SELECT id FROM entities WHERE scope_type = ? AND scope_id = ? AND canonical_key = ?').get(scope.type, scope.id, key);
    if (canonicalOwner !== undefined) continue;
    if (aliasesFor(db, entityId).length >= MAX_ALIASES_PER_ENTITY) break;
    db.prepare('INSERT INTO entity_aliases(id, entity_id, scope_type, scope_id, alias, alias_key, language, source, evidence_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(host.newId('eal'), entityId, scope.type, scope.id, alias, key, languageOf(alias), 'explicit', evidenceId ?? null, now);
    added += 1;
  }
  return added;
}

/** Scope-local upsert: same normalized canonical name or alias in one scope dedupes to one entity; other scopes never merge. */
export function upsertEntity(host: EntitiesHost, input: EntityUpsertInput, caller: MemoryCaller): MemoryEntity {
  const resolved = requireCaller(caller);
  const scope = resolveRequestedScope(input.scope, resolved);
  const db = getLedgerDatabase(host.requireLedger());
  const now = host.clock().toISOString();
  const name = validateEntityName(input.name, 'name');
  if (containsSecretLikeText(name)) throw new MemoryError('MEMORY_INVALID_INPUT', 'entity name must not contain secrets');
  return host.requireLedger().transaction(() => {
    let found = findEntityRow(db, scope, name);
    // An explicit alias that is already a canonical name/alias in this scope dedupes to that entity.
    if (found === undefined && Array.isArray(input.aliases)) {
      for (const alias of input.aliases) {
        if (typeof alias !== 'string') continue;
        const candidate = findEntityRow(db, scope, alias);
        if (candidate !== undefined) { found = candidate; break; }
      }
    }
    let row: EntityRow;
    if (found !== undefined) {
      row = addEvidence(db, found, input.evidenceId, now, input);
    } else {
      const id = host.newId('ent');
      db.prepare(`INSERT INTO entities(id, scope_type, scope_id, task_id, canonical_name, canonical_key, entity_type, language, evidence_ids_json, mention_count, merged_into_entity_id, merged_at, sensitivity, retention_policy, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, NULL, NULL, 'normal', 'evidence-30d', ?, ?)`).run(
        id, scope.type, scope.id, input.taskId ?? null, name, normalizeEntityKey(name),
        typeof input.entityType === 'string' && input.entityType.trim().length > 0 ? input.entityType.trim().slice(0, 60) : 'unknown',
        typeof input.language === 'string' && input.language.trim().length > 0 ? input.language.trim().slice(0, 32) : languageOf(name),
        JSON.stringify(input.evidenceId === undefined ? [] : [input.evidenceId]), now, now,
      );
      row = entityById(db, id) as EntityRow;
    }
    const explicitAliases = Array.isArray(input.aliases) ? input.aliases : [];
    ensureAliases(db, host, row.id, scope, explicitAliases, input.evidenceId, now);
    return rowToEntity(row, aliasesFor(db, row.id));
  });
}

/** Resolve any alias/canonical mention in a scope to its merged canonical entity id. */
export function resolveEntityId(host: EntitiesHost, scope: MemoryScope, name: string): string | null {
  const db = getLedgerDatabase(host.requireLedger());
  const row = findEntityRow(db, scope, name);
  if (row === undefined) return null;
  return followMerge(db, row).id;
}

export function listEntities(host: EntitiesHost, caller: MemoryCaller, options: EntityListOptions = {}): readonly MemoryEntity[] {
  const resolved = requireCaller(caller);
  const db = getLedgerDatabase(host.requireLedger());
  const visible = visibleScopeKeys(resolved);
  let keys: ReadonlySet<string>;
  if (options.scope === undefined) keys = new Set(visible);
  else keys = new Set(resolveScopeFilter(options.scope as MemoryScopeFilter, resolved).map((scope) => scope.type + ':' + scope.id).filter((key) => visible.has(key as never)));
  if (keys.size === 0) return [];
  const limit = typeof options.limit === 'number' && Number.isInteger(options.limit) ? Math.min(500, Math.max(1, options.limit)) : 100;
  const includeMerged = options.includeMerged !== false;
  const result: MemoryEntity[] = [];
  for (const row of db.prepare('SELECT * FROM entities ORDER BY canonical_name COLLATE NOCASE ASC, id ASC').all() as unknown as EntityRow[]) {
    const key = scopeKeyOfRow(row);
    if (!keys.has(key as never)) continue;
    if (!includeMerged && row.merged_into_entity_id !== null) continue;
    result.push(rowToEntity(row, aliasesFor(db, row.id)));
    if (result.length >= limit) break;
  }
  return result;
}

export function getEntity(host: EntitiesHost, caller: MemoryCaller, ref: string): MemoryEntity | undefined {
  const resolved = requireCaller(caller);
  if (typeof ref !== 'string' || ref.trim().length === 0) return undefined;
  const db = getLedgerDatabase(host.requireLedger());
  const visible = visibleScopeKeys(resolved);
  const byId = entityById(db, ref.trim());
  if (byId !== undefined) {
    if (!visible.has(scopeKeyOfRow(byId) as never)) return undefined;
    return rowToEntity(byId, aliasesFor(db, byId.id));
  }
  // Name lookup is resolved inside each visible scope only (no cross-scope match).
  const key = normalizeEntityKey(ref);
  for (const row of db.prepare('SELECT * FROM entities WHERE canonical_key = ?').all(key) as unknown as EntityRow[]) {
    if (!visible.has(scopeKeyOfRow(row) as never)) continue;
    return rowToEntity(row, aliasesFor(db, row.id));
  }
  return undefined;
}

/** Reversible merge within one scope only. Memory links stay on the source entity and follow the merge chain. */
export function mergeEntities(host: EntitiesHost, caller: MemoryCaller, input: EntityMergeInput): EntityMergeResult {
  const resolved = requireCaller(caller);
  if (input === null || typeof input !== 'object') throw new MemoryError('MEMORY_INVALID_INPUT', 'entity merge input must be an object');
  if (typeof input.targetId !== 'string' || typeof input.sourceId !== 'string' || input.targetId.length === 0 || input.sourceId.length === 0) {
    throw new MemoryError('MEMORY_INVALID_INPUT', 'targetId and sourceId are required');
  }
  if (input.targetId === input.sourceId) throw new MemoryError('MEMORY_INVALID_INPUT', 'cannot merge an entity into itself');
  const ledger = host.requireLedger();
  const db = getLedgerDatabase(ledger);
  const visible = visibleScopeKeys(resolved);
  const target = entityById(db, input.targetId);
  const source = entityById(db, input.sourceId);
  if (target === undefined || source === undefined) throw new MemoryError('MEMORY_NOT_FOUND', 'entity not found');
  if (!visible.has(scopeKeyOfRow(target) as never) || !visible.has(scopeKeyOfRow(source) as never)) throw new MemoryError('MEMORY_NOT_FOUND', 'entity not found');
  if (target.scope_type !== source.scope_type || target.scope_id !== source.scope_id) {
    throw new MemoryError('MEMORY_SCOPE_INVALID', 'entity aliases can only be merged within the same scope');
  }
  const now = host.clock().toISOString();
  return ledger.transaction(() => {
    // Resolve the target chain; reject a cycle (target already merged into source).
    let walk: EntityRow | undefined = target;
    for (let hop = 0; hop < 16 && walk !== undefined; hop += 1) {
      if (walk.id === source.id) throw new MemoryError('MEMORY_INVALID_INPUT', 'entity merge would create a cycle');
      walk = walk.merged_into_entity_id === null ? undefined : entityById(db, walk.merged_into_entity_id);
    }
    const auditId = host.newId('emg');
    const changed = source.merged_into_entity_id !== target.id;
    if (changed) {
      db.prepare('UPDATE entities SET merged_into_entity_id = ?, merged_at = ?, updated_at = ? WHERE id = ?').run(target.id, now, now, source.id);
      db.prepare('INSERT INTO entity_merge_events(id, scope_type, scope_id, action, source_entity_id, target_entity_id, actor, reason, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(auditId, target.scope_type, target.scope_id, 'merge', source.id, target.id, 'user', input.reason?.slice(0, 500) ?? null, now);
    }
    const updatedSource = entityById(db, source.id) as EntityRow;
    const updatedTarget = entityById(db, target.id) as EntityRow;
    return {
      entity: rowToEntity(updatedTarget, aliasesFor(db, updatedTarget.id)),
      source: rowToEntity(updatedSource, aliasesFor(db, updatedSource.id)),
      action: 'merge' as const, changed, auditId,
    };
  });
}

/** Undo a merge (split): aliases/mentions return to the source; links were never rewritten. */
export function splitEntity(host: EntitiesHost, caller: MemoryCaller, entityId: string, reason?: string): EntityMergeResult {
  const resolved = requireCaller(caller);
  if (typeof entityId !== 'string' || entityId.length === 0) throw new MemoryError('MEMORY_INVALID_INPUT', 'entityId is required');
  const ledger = host.requireLedger();
  const db = getLedgerDatabase(ledger);
  const row = entityById(db, entityId);
  const visible = visibleScopeKeys(resolved);
  if (row === undefined || !visible.has(scopeKeyOfRow(row) as never)) throw new MemoryError('MEMORY_NOT_FOUND', 'entity not found');
  const now = host.clock().toISOString();
  return ledger.transaction(() => {
    const previousTarget = row.merged_into_entity_id;
    const changed = previousTarget !== null;
    const auditId = host.newId('emg');
    if (changed) {
      db.prepare('UPDATE entities SET merged_into_entity_id = NULL, merged_at = NULL, updated_at = ? WHERE id = ?').run(now, row.id);
      db.prepare('INSERT INTO entity_merge_events(id, scope_type, scope_id, action, source_entity_id, target_entity_id, actor, reason, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(auditId, row.scope_type, row.scope_id, 'split', row.id, previousTarget, 'user', reason?.slice(0, 500) ?? null, now);
    }
    const updated = entityById(db, row.id) as EntityRow;
    return { entity: rowToEntity(updated, aliasesFor(db, updated.id)), source: rowToEntity(updated, aliasesFor(db, updated.id)), action: 'split' as const, changed, auditId };
  });
}

export interface IndexMemoryEntitiesInput {
  readonly scope: MemoryScope;
  readonly memoryKind: 'commitment' | 'record';
  readonly memoryId: string;
  readonly memoryVersionId?: string | null | undefined;
  readonly text?: string | undefined;
  readonly mentions?: readonly EntityMentionInput[] | undefined;
  readonly evidenceId?: string | undefined;
  readonly taskId?: string | undefined;
}

/** Extract entities from a memory's text/explicit hints, upsert per scope and link the memory. */
export function indexMemoryEntities(host: EntitiesHost, input: IndexMemoryEntitiesInput): EntityIndexResult {
  if (input === null || typeof input !== 'object' || typeof input.memoryId !== 'string' || input.memoryId.length === 0) return { entityIds: [], linked: 0 };
  const ledger = host.requireLedger();
  const db = getLedgerDatabase(ledger);
  const now = host.clock().toISOString();
  const mentions: EntityMentionInput[] = [];
  const seen = new Set<string>();
  for (const mention of Array.isArray(input.mentions) ? input.mentions : []) {
    if (mention === null || typeof mention !== 'object' || typeof mention.name !== 'string') continue;
    const key = normalizeEntityKey(mention.name);
    if (key.length === 0 || seen.has(key)) continue;
    seen.add(key);
    mentions.push(mention);
  }
  for (const extracted of extractEntityMentions(input.text ?? '')) {
    const key = normalizeEntityKey(extracted.name);
    if (key.length === 0 || seen.has(key)) continue;
    seen.add(key);
    mentions.push({ name: extracted.name, entityType: extracted.entityType, language: extracted.language });
  }
  if (mentions.length === 0) return { entityIds: [], linked: 0 };
  return ledger.transaction(() => {
    const entityIds: string[] = [];
    let linked = 0;
    for (const mention of mentions.slice(0, 64)) {
      const name = mention.name.trim();
      if (name.length < 2 || name.length > MAX_ENTITY_NAME_CHARS || containsSecretLikeText(name)) continue;
      let row = findEntityRow(db, input.scope, name);
      if (row === undefined) {
        const id = host.newId('ent');
        db.prepare(`INSERT INTO entities(id, scope_type, scope_id, task_id, canonical_name, canonical_key, entity_type, language, evidence_ids_json, mention_count, merged_into_entity_id, merged_at, sensitivity, retention_policy, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, NULL, NULL, 'normal', 'evidence-30d', ?, ?)`).run(
          id, input.scope.type, input.scope.id, input.taskId ?? null, name, normalizeEntityKey(name),
          typeof mention.entityType === 'string' && mention.entityType.trim().length > 0 ? mention.entityType.trim().slice(0, 60) : 'unknown',
          typeof mention.language === 'string' && mention.language.trim().length > 0 ? mention.language.trim().slice(0, 32) : languageOf(name),
          JSON.stringify(input.evidenceId === undefined ? [] : [input.evidenceId]), now, now,
        );
        row = entityById(db, id) as EntityRow;
      } else {
        row = addEvidence(db, row, input.evidenceId, now, mention);
      }
      ensureAliases(db, host, row.id, input.scope, Array.isArray(mention.aliases) ? mention.aliases : [], input.evidenceId, now);
      const canonical = followMerge(db, row);
      if (!entityIds.includes(canonical.id)) entityIds.push(canonical.id);
      const exists = db.prepare("SELECT id FROM memory_entities WHERE scope_type = ? AND scope_id = ? AND entity_id = ? AND memory_kind = ? AND memory_id = ? AND IFNULL(memory_version_id, '') = ?")
        .get(input.scope.type, input.scope.id, row.id, input.memoryKind, input.memoryId, input.memoryVersionId ?? '');
      if (exists === undefined) {
        db.prepare('INSERT INTO memory_entities(id, scope_type, scope_id, entity_id, memory_kind, memory_id, memory_version_id, mention_text, evidence_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .run(host.newId('mel'), input.scope.type, input.scope.id, row.id, input.memoryKind, input.memoryId, input.memoryVersionId ?? null, name, input.evidenceId ?? null, now);
        linked += 1;
      }
    }
    return { entityIds, linked };
  });
}

export function listMemoryEntities(host: EntitiesHost, caller: MemoryCaller, options: { readonly memoryId?: string | undefined; readonly entityId?: string | undefined; readonly memoryKind?: string | undefined; readonly limit?: number | undefined } = {}): readonly MemoryEntityLink[] {
  const resolved = requireCaller(caller);
  const db = getLedgerDatabase(host.requireLedger());
  const visible = visibleScopeKeys(resolved);
  const limit = typeof options.limit === 'number' && Number.isInteger(options.limit) ? Math.min(500, Math.max(1, options.limit)) : 100;
  const rows: MemoryEntityLink[] = [];
  const sql = 'SELECT * FROM memory_entities ORDER BY created_at DESC, id DESC';
  for (const row of db.prepare(sql).all() as unknown as {
    readonly id: string; readonly scope_type: string; readonly scope_id: string; readonly entity_id: string; readonly memory_kind: string;
    readonly memory_id: string; readonly memory_version_id: string | null; readonly mention_text: string | null; readonly evidence_id: string | null; readonly created_at: string;
  }[]) {
    if (!visible.has((row.scope_type + ':' + row.scope_id) as never)) continue;
    if (options.memoryId !== undefined && row.memory_id !== options.memoryId) continue;
    if (options.entityId !== undefined && row.entity_id !== options.entityId) continue;
    if (options.memoryKind !== undefined && row.memory_kind !== options.memoryKind) continue;
    rows.push({
      id: row.id, entityId: row.entity_id, memoryKind: row.memory_kind as 'commitment' | 'record', memoryId: row.memory_id,
      memoryVersionId: row.memory_version_id, mentionText: row.mention_text, evidenceId: row.evidence_id, createdAt: row.created_at,
    });
    if (rows.length >= limit) break;
  }
  return rows;
}

/** Entity ids linked to a memory (resolved through merge chains). Used by search/entity filters. */
export function entityIdsForMemory(host: EntitiesHost, memoryKind: 'commitment' | 'record', memoryId: string): readonly string[] {
  const db = getLedgerDatabase(host.requireLedger());
  const rows = db.prepare('SELECT me.entity_id AS id FROM memory_entities me WHERE me.memory_kind = ? AND me.memory_id = ?')
    .all(memoryKind, memoryId) as unknown as { readonly id: string }[];
  const resolved: string[] = [];
  for (const row of rows) {
    let current = entityById(db, row.id);
    if (current === undefined) continue;
    current = followMerge(db, current);
    if (!resolved.includes(current.id)) resolved.push(current.id);
  }
  return resolved;
}

/** All entity ids in scope that match a query name/alias (following merge chains). */
export function entityIdsMatchingNames(host: EntitiesHost, scopeKeys: ReadonlySet<string>, names: readonly string[]): Set<string> {
  const db = getLedgerDatabase(host.requireLedger());
  const out = new Set<string>();
  const keys = new Set(names.map(normalizeEntityKey).filter((entry) => entry.length > 0));
  if (keys.size === 0) return out;
  for (const row of db.prepare('SELECT * FROM entities').all() as unknown as EntityRow[]) {
    if (!scopeKeys.has(row.scope_type + ':' + row.scope_id)) continue;
    if (keys.has(row.canonical_key)) { out.add(followMerge(db, row).id); continue; }
  }
  for (const row of db.prepare('SELECT a.alias_key AS alias_key, a.entity_id AS entity_id, e.scope_type AS scope_type, e.scope_id AS scope_id FROM entity_aliases a JOIN entities e ON e.id = a.entity_id').all() as unknown as { alias_key: string; entity_id: string; scope_type: string; scope_id: string }[]) {
    if (!scopeKeys.has(row.scope_type + ':' + row.scope_id)) continue;
    if (!keys.has(row.alias_key)) continue;
    const entity = entityById(db, row.entity_id);
    if (entity !== undefined) out.add(followMerge(db, entity).id);
  }
  return out;
}

/** Delete entity mentions for one forgotten memory; orphan entities are removed within the same transaction. */
export function purgeMemoryEntitiesForMemory(db: ReturnType<typeof getLedgerDatabase>, memoryKind: string, memoryId: string, deletedEvidenceIds: readonly string[] = []): { readonly mentions: number; readonly entities: number; readonly aliases: number } {
  const rows = db.prepare('SELECT id, entity_id FROM memory_entities WHERE memory_kind = ? AND memory_id = ?').all(memoryKind, memoryId) as unknown as { readonly id: string; readonly entity_id: string }[];
  const candidates = new Set(rows.map((row) => row.entity_id));
  let mentions = 0;
  for (const row of rows) mentions += Number(db.prepare('DELETE FROM memory_entities WHERE id = ?').run(row.id).changes);
  // Also drop mentions pointing at deleted evidence, then prune any entity with no surviving link.
  if (deletedEvidenceIds.length > 0) {
    for (const evidenceId of deletedEvidenceIds) {
      const evRows = db.prepare('SELECT id, entity_id FROM memory_entities WHERE evidence_id = ?').all(evidenceId) as unknown as { readonly id: string; readonly entity_id: string }[];
      for (const row of evRows) {
        candidates.add(row.entity_id);
        mentions += Number(db.prepare('DELETE FROM memory_entities WHERE id = ?').run(row.id).changes);
      }
    }
  }
  let entities = 0;
  let aliases = 0;
  for (const entityId of candidates) {
    const remaining = db.prepare('SELECT COUNT(*) AS n FROM memory_entities WHERE entity_id = ?').get(entityId) as { readonly n?: number } | undefined;
    if (Number(remaining?.n ?? 0) > 0) continue;
    aliases += Number(db.prepare('DELETE FROM entity_aliases WHERE entity_id = ?').run(entityId).changes);
    db.prepare('DELETE FROM entity_merge_events WHERE source_entity_id = ? OR target_entity_id = ?').run(entityId, entityId);
    entities += Number(db.prepare('DELETE FROM entities WHERE id = ?').run(entityId).changes);
  }
  return { mentions, entities, aliases };
}

/** Remove derived entities/aliases that no memory links any more after evidence retention/expiry. */
export function sweepOrphanEntities(host: EntitiesHost, now: Date): { readonly entities: number; readonly aliases: number } {
  const db = getLedgerDatabase(host.requireLedger());
  const nowIso = now.toISOString();
  let entities = 0;
  let aliases = 0;
  const rows = db.prepare('SELECT id, updated_at, retention_policy FROM entities').all() as unknown as { readonly id: string; readonly updated_at: string; readonly retention_policy: string }[];
  for (const row of rows) {
    const links = db.prepare('SELECT COUNT(*) AS n FROM memory_entities WHERE entity_id = ?').get(row.id) as { readonly n?: number } | undefined;
    if (Number(links?.n ?? 0) > 0) continue;
    // Keep explicitly recorded entities whose own retention is still active; prune only expired ones.
    if (row.retention_policy === 'evidence-30d' && row.updated_at > nowIso) continue;
    aliases += Number(db.prepare('DELETE FROM entity_aliases WHERE entity_id = ?').run(row.id).changes);
    db.prepare('DELETE FROM entity_merge_events WHERE source_entity_id = ? OR target_entity_id = ?').run(row.id, row.id);
    entities += Number(db.prepare('DELETE FROM entities WHERE id = ?').run(row.id).changes);
  }
  return { entities, aliases };
}

/** Content-free, scope-checked export helpers (entities are derived metadata; secrets are never exported). */
export function exportEntityRows(ledger: MemoryLedger): {
  readonly entities: readonly Record<string, unknown>[];
  readonly aliases: readonly Record<string, unknown>[];
  readonly memoryEntities: readonly Record<string, unknown>[];
} {
  const db = getLedgerDatabase(ledger);
  const entities: Record<string, unknown>[] = [];
  for (const row of db.prepare('SELECT * FROM entities ORDER BY id ASC').all() as unknown as EntityRow[]) {
    if (containsSecretLikeText(row.canonical_name)) continue;
    entities.push({
      id: row.id, scope: { type: row.scope_type, id: row.scope_id }, canonicalName: row.canonical_name, entityType: row.entity_type,
      language: row.language, evidenceIds: parseJsonArray(row.evidence_ids_json), mentionCount: row.mention_count,
      mergedIntoEntityId: row.merged_into_entity_id, mergedAt: row.merged_at, retentionPolicy: row.retention_policy,
      createdAt: row.created_at, updatedAt: row.updated_at,
    });
  }
  const aliases: Record<string, unknown>[] = [];
  for (const row of db.prepare('SELECT a.*, e.scope_type AS scope_type, e.scope_id AS scope_id FROM entity_aliases a JOIN entities e ON e.id = a.entity_id ORDER BY a.id ASC').all() as unknown as (AliasRow & { readonly scope_type: string; readonly scope_id: string })[]) {
    if (containsSecretLikeText(row.alias)) continue;
    aliases.push({ id: row.id, entityId: row.entity_id, scope: { type: row.scope_type, id: row.scope_id }, alias: row.alias, aliasKey: row.alias_key, language: row.language, source: row.source, evidenceId: row.evidence_id, createdAt: row.created_at });
  }
  const memoryEntities: Record<string, unknown>[] = [];
  for (const row of db.prepare('SELECT * FROM memory_entities ORDER BY id ASC').all() as unknown as {
    readonly id: string; readonly scope_type: string; readonly scope_id: string; readonly entity_id: string; readonly memory_kind: string;
    readonly memory_id: string; readonly memory_version_id: string | null; readonly mention_text: string | null; readonly evidence_id: string | null; readonly created_at: string;
  }[]) {
    memoryEntities.push({
      id: row.id, scope: { type: row.scope_type, id: row.scope_id }, entityId: row.entity_id, memoryKind: row.memory_kind, memoryId: row.memory_id,
      memoryVersionId: row.memory_version_id, mentionText: row.mention_text, evidenceId: row.evidence_id, createdAt: row.created_at,
    });
  }
  return { entities, aliases, memoryEntities };
}

export { ENTITY_GENERATOR_VERSION, ENTITY_POLICY_VERSION };
/** Delete conflict cases whose claim or evidence refs mention a forgotten memory/evidence id. */
export function purgeConflictCasesReferencing(db: ReturnType<typeof getLedgerDatabase>, refs: readonly string[], evidenceIds: readonly string[] = []): number {
  const refSet = new Set(refs.filter((entry) => entry.length > 0));
  const evidenceSet = new Set(evidenceIds.filter((entry) => entry.length > 0));
  if (refSet.size === 0 && evidenceSet.size === 0) return 0;
  let removed = 0;
  const rows = db.prepare('SELECT id, claim_refs_json, evidence_refs_json, experiment_ref FROM conflict_cases').all() as unknown as {
    readonly id: string; readonly claim_refs_json: string; readonly evidence_refs_json: string; readonly experiment_ref: string | null;
  }[];
  for (const row of rows) {
    const claimRefs = parseJsonArray(row.claim_refs_json);
    const evidenceRefs = parseJsonArray(row.evidence_refs_json);
    const hit = claimRefs.some((ref) => refSet.has(ref)) || evidenceRefs.some((ref) => evidenceSet.has(ref) || refSet.has(ref))
      || (row.experiment_ref !== null && refSet.has(row.experiment_ref));
    if (hit) removed += Number(db.prepare('DELETE FROM conflict_cases WHERE id = ?').run(row.id).changes);
  }
  return removed;
}

/** Best-effort entity indexing for a legacy commitment (fail-open; never blocks the write path). */
export function indexCommitmentEntities(host: EntitiesHost, record: { readonly id: string; readonly scope: MemoryScope; readonly content: string; readonly evidence?: { readonly id: string } | undefined }): void {
  try {
    indexMemoryEntities(host, {
      scope: { type: record.scope.type, id: record.scope.id }, memoryKind: 'commitment', memoryId: record.id, text: record.content,
      ...(record.evidence === undefined ? {} : { evidenceId: record.evidence.id }),
    });
  } catch { /* derived entity index is fail-open */ }
}

/** Best-effort entity indexing for a ContextMemoryRecord (fail-open; never blocks admission). */
export function indexRecordEntities(host: EntitiesHost, record: import('./record-contracts.ts').ContextMemoryRecord): void {
  try {
    indexMemoryEntities(host, {
      scope: record.scope, memoryKind: 'record', memoryId: record.logicalId, memoryVersionId: record.versionId,
      text: [record.claim, record.context?.taskGoal, record.context?.situation].filter((entry): entry is string => typeof entry === 'string' && entry.length > 0).join('\n'),
    });
  } catch { /* derived entity index is fail-open */ }
}