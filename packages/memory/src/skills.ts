/** Sole SkillProvider registered by the plugin; reads confirmed SKILL.md files from the plugin data directory. */
import {
  SKILL_PROVIDER_NAME,
  SKILL_SOURCE,
  listMemorySkillFiles,
  readMemorySkillFile,
  type StoredMemorySkill,
} from './skill-files.ts';

interface SkillCandidateLike {
  readonly name: string;
  readonly description: string;
  readonly invocation: { readonly modelInvocable: boolean; readonly userInvocable: boolean };
  readonly provider: string;
  readonly source: string;
  readonly rank: number;
  readonly locator: unknown;
  readonly path?: string;
  readonly resourceBase?: { readonly kind: 'directory'; readonly path: string };
  readonly metadata?: Readonly<Record<string, unknown>>;
}

interface SkillDefinitionLike {
  readonly name: string;
  readonly description: string;
  readonly invocation: { readonly modelInvocable: boolean; readonly userInvocable: boolean };
  readonly provider: string;
  readonly source: string;
  readonly content: string;
  readonly path?: string;
  readonly resourceBase?: { readonly kind: 'directory'; readonly path: string };
  readonly metadata?: Readonly<Record<string, unknown>>;
}

interface SkillLookupOptionsLike {
  readonly cwd?: string | undefined;
  readonly host?: string | undefined;
  readonly signal?: AbortSignal | undefined;
  /** Optional host render context forwarded by the skill consumer for recall receipts. */
  readonly sessionId?: string | undefined;
  readonly taskId?: string | undefined;
  readonly projectId?: string | undefined;
  readonly turn?: number | undefined;
}

export interface SkillProviderLike {
  readonly name: string;
  list(options: SkillLookupOptionsLike): Promise<readonly SkillCandidateLike[]>;
  get(candidate: SkillCandidateLike, options: SkillLookupOptionsLike): Promise<SkillDefinitionLike | undefined>;
}

export interface MemorySkillProviderOptions {
  /** Plugin-owned writable directory containing one <name>/SKILL.md per confirmed skill. */
  readonly skillsDir: string;
  /** Actual provider render/load callback: fired by get() with the rendered skill content. */
  readonly onRendered?: (event: { readonly skill: StoredMemorySkill; readonly lookup: SkillLookupOptionsLike }) => void | Promise<void>;
}

function invocationFor(skill: StoredMemorySkill): { readonly modelInvocable: boolean; readonly userInvocable: boolean } {
  return { modelInvocable: !skill.disableModelInvocation, userInvocable: true };
}

function metadataFor(skill: StoredMemorySkill): Readonly<Record<string, unknown>> {
  return {
    source: skill.source,
    version: skill.version,
    revision: skill.revision,
    scope: skill.scope,
    disableModelInvocation: skill.disableModelInvocation,
  };
}

export { SKILL_SOURCE };

export function createMemorySkillProvider(options: MemorySkillProviderOptions): SkillProviderLike {
  const { skillsDir, onRendered } = options;
  return {
    name: SKILL_PROVIDER_NAME,
    async list(lookup) {
      lookup.signal?.throwIfAborted();
      return listMemorySkillFiles(skillsDir).map((skill) => ({
        name: skill.name,
        description: skill.description,
        invocation: invocationFor(skill),
        provider: SKILL_PROVIDER_NAME,
        source: SKILL_SOURCE,
        rank: 250,
        locator: { name: skill.name, filePath: skill.filePath, version: skill.version, revision: skill.revision },
        path: skill.filePath,
        resourceBase: { kind: 'directory', path: skill.dirPath },
        metadata: metadataFor(skill),
      }));
    },
    async get(candidate, lookup) {
      lookup.signal?.throwIfAborted();
      const skill = readMemorySkillFile(skillsDir, candidate.name);
      if (skill === undefined) return undefined;
      if (onRendered !== undefined) { try { await onRendered({ skill, lookup }); } catch { /* receipt instrumentation is fail-open */ } }
      return {
        name: skill.name,
        description: skill.description,
        invocation: invocationFor(skill),
        provider: SKILL_PROVIDER_NAME,
        source: SKILL_SOURCE,
        content: skill.content,
        path: skill.filePath,
        resourceBase: { kind: 'directory', path: skill.dirPath },
        metadata: metadataFor(skill),
      };
    },
  };
}
