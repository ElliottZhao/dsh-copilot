/** Plugin-owned SKILL.md store for confirmed memory skills; the host SkillProvider reads these files. */
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import type { MemorySkillScope, MemorySkillSource } from './contracts.ts';

export const SKILL_PROVIDER_NAME = 'copilot-memory-skills';
export const SKILL_SOURCE = 'copilot-memory';
export const SKILL_FILE_NAME = 'SKILL.md';
export const SKILL_FORMAT = 'dsh-copilot-memory-skill/v1';
export const SKILL_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export interface StoredMemorySkill {
  readonly name: string;
  readonly description: string;
  readonly content: string;
  readonly disableModelInvocation: boolean;
  readonly version: number;
  readonly revision: number;
  readonly scope: MemorySkillScope;
  readonly source: MemorySkillSource;
  readonly filePath: string;
  readonly dirPath: string;
  readonly trustTier?: string | undefined;
  readonly lifecycle?: string | undefined;
  readonly ruleLogicalId?: string | undefined;
}

interface Frontmatter {
  readonly format: string;
  readonly provider: string;
  readonly version: number;
  readonly revision: number;
  readonly scope: MemorySkillScope;
  readonly source: MemorySkillSource;
  readonly trustTier?: string;
  readonly lifecycle?: string;
  readonly ruleLogicalId?: string;
}

export function memorySkillDir(skillsDir: string, name: string): string {
  return join(skillsDir, name);
}

export function memorySkillFilePath(skillsDir: string, name: string): string {
  return join(memorySkillDir(skillsDir, name), SKILL_FILE_NAME);
}

function isScope(value: unknown): value is MemorySkillScope {
  if (value === null || typeof value !== 'object') return false;
  const scope = value as Record<string, unknown>;
  return (scope.type === 'user' || scope.type === 'project' || scope.type === 'task')
    && typeof scope.id === 'string' && scope.id.length > 0
    && typeof scope.label === 'string' && scope.label.length > 0;
}

function isSource(value: unknown): value is MemorySkillSource {
  if (value === null || typeof value !== 'object') return false;
  const source = value as Record<string, unknown>;
  return (source.kind === 'task_experience' || source.kind === 'owner_authored' || source.kind === 'legacy_migration')
    && typeof source.generatorVersion === 'string';
}

export function renderSkillFile(record: Pick<StoredMemorySkill, 'name' | 'description' | 'content' | 'disableModelInvocation' | 'version' | 'revision' | 'scope' | 'source'> & { readonly trustTier?: string | undefined; readonly lifecycle?: string | undefined; readonly ruleLogicalId?: string | undefined }): string {
  const metadata: Frontmatter = {
    format: SKILL_FORMAT,
    provider: SKILL_PROVIDER_NAME,
    version: record.version,
    revision: record.revision,
    scope: record.scope,
    source: record.source,
    ...(record.trustTier === undefined ? {} : { trustTier: record.trustTier }),
    ...(record.lifecycle === undefined ? {} : { lifecycle: record.lifecycle }),
    ...(record.ruleLogicalId === undefined ? {} : { ruleLogicalId: record.ruleLogicalId }),
  };
  return [
    '---',
    'name: ' + JSON.stringify(record.name),
    'description: ' + JSON.stringify(record.description),
    'disable-model-invocation: ' + (record.disableModelInvocation ? 'true' : 'false'),
    'metadata: ' + JSON.stringify(metadata),
    '---',
    '',
    record.content.trim(),
    '',
  ].join('\n');
}

function parseScalar(raw: string): unknown {
  const value = raw.trim();
  if (value.startsWith('"') || value.startsWith('{') || value.startsWith('[')) {
    try { return JSON.parse(value); } catch { return undefined; }
  }
  if (value === 'true') return true;
  if (value === 'false') return false;
  if (/^-?\d+$/.test(value)) return Number(value);
  return value;
}

export function parseSkillFile(text: string): Omit<StoredMemorySkill, 'filePath' | 'dirPath'> | undefined {
  if (!text.startsWith('---\n') && !text.startsWith('---\r\n')) return undefined;
  const firstLineEnd = text.indexOf('\n');
  const rest = text.slice(firstLineEnd + 1);
  const closing = rest.search(/^---\r?$/m);
  if (closing < 0) return undefined;
  const header = rest.slice(0, closing);
  let body = rest.slice(closing);
  const lineEnd = body.indexOf('\n');
  if (lineEnd < 0) return undefined;
  body = body.slice(lineEnd + 1);
  body = body.replace(/^\r?\n/, '');
  body = body.replace(/\r?\n$/, '');
  const fields = new Map<string, unknown>();
  for (const line of header.split(/\r?\n/)) {
    if (line.trim().length === 0) continue;
    const match = /^([a-z-]+):\s*(.*)$/.exec(line);
    if (match === null) return undefined;
    const key = match[1];
    const raw = match[2];
    if (key === undefined || raw === undefined) return undefined;
    fields.set(key, parseScalar(raw));
  }
  const name = fields.get('name');
  const description = fields.get('description');
  const disable = fields.get('disable-model-invocation');
  const metadata = fields.get('metadata') as Record<string, unknown> | undefined;
  if (typeof name !== 'string' || !SKILL_NAME_PATTERN.test(name) || name.length > 80) return undefined;
  if (typeof description !== 'string' || description.length === 0 || description.length > 500) return undefined;
  if (typeof disable !== 'boolean') return undefined;
  if (metadata === null || typeof metadata !== 'object' || Array.isArray(metadata)) return undefined;
  if (metadata.format !== SKILL_FORMAT || metadata.provider !== SKILL_PROVIDER_NAME) return undefined;
  if (typeof metadata.version !== 'number' || !Number.isInteger(metadata.version) || metadata.version < 1) return undefined;
  if (typeof metadata.revision !== 'number' || !Number.isInteger(metadata.revision) || metadata.revision < 1) return undefined;
  if (!isScope(metadata.scope) || !isSource(metadata.source)) return undefined;
  if (body.trim().length === 0) return undefined;
  const trustTier = typeof metadata.trustTier === 'string' ? metadata.trustTier : undefined;
  const lifecycle = typeof metadata.lifecycle === 'string' ? metadata.lifecycle : undefined;
  const ruleLogicalId = typeof metadata.ruleLogicalId === 'string' ? metadata.ruleLogicalId : undefined;
  return {
    name,
    description,
    content: body,
    disableModelInvocation: disable,
    version: metadata.version,
    revision: metadata.revision,
    scope: metadata.scope,
    source: metadata.source,
    ...(trustTier === undefined ? {} : { trustTier }),
    ...(lifecycle === undefined ? {} : { lifecycle }),
    ...(ruleLogicalId === undefined ? {} : { ruleLogicalId }),
  };
}

/** Atomically write one confirmed skill to the plugin-owned skills directory. */
export function writeMemorySkillFile(skillsDir: string, record: Omit<StoredMemorySkill, 'filePath' | 'dirPath'>): StoredMemorySkill {
  if (!SKILL_NAME_PATTERN.test(record.name)) throw new Error('invalid memory skill name');
  const dirPath = memorySkillDir(skillsDir, record.name);
  const filePath = memorySkillFilePath(skillsDir, record.name);
  mkdirSync(dirPath, { recursive: true });
  const temporary = join(dirPath, SKILL_FILE_NAME + '.' + randomUUID() + '.tmp');
  try {
    writeFileSync(temporary, renderSkillFile(record), { encoding: 'utf8', mode: 0o600 });
    renameSync(temporary, filePath);
  } catch (error) {
    try { unlinkSync(temporary); } catch { /* best-effort temp cleanup */ }
    throw error;
  }
  return { ...record, filePath, dirPath };
}

/** Remove a published skill file; parent directories stay inside the plugin data dir. */
export function removeMemorySkillFile(skillsDir: string, name: string): void {
  if (!SKILL_NAME_PATTERN.test(name)) return;
  const dirPath = memorySkillDir(skillsDir, name);
  rmSync(join(dirPath, SKILL_FILE_NAME), { force: true });
  try { rmSync(dirPath, { recursive: true, force: true }); } catch { /* already gone */ }
}

export function readMemorySkillFile(skillsDir: string, name: string): StoredMemorySkill | undefined {
  if (!SKILL_NAME_PATTERN.test(name)) return undefined;
  const filePath = memorySkillFilePath(skillsDir, name);
  try {
    const parsed = parseSkillFile(readFileSync(filePath, 'utf8'));
    if (parsed === undefined || parsed.name !== name) return undefined;
    return { ...parsed, filePath, dirPath: dirname(filePath) };
  } catch {
    return undefined;
  }
}

/** Discover published skills. File presence is the loadability authority; drafts have no file. */
export function listMemorySkillFiles(skillsDir: string): StoredMemorySkill[] {
  let entries;
  try { entries = readdirSync(skillsDir, { withFileTypes: true }); } catch { return []; }
  const found: StoredMemorySkill[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !SKILL_NAME_PATTERN.test(entry.name)) continue;
    const skill = readMemorySkillFile(skillsDir, entry.name);
    if (skill !== undefined) found.push(skill);
  }
  return found.sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0);
}
