/** Sole SkillProvider registered by the plugin; backs skills from the ledger's memory_skills table. */
import type { MemorySkillSummary } from './contracts.ts';
import type { MemoryService } from './service.ts';
import { SKILL_PROVIDER_NAME } from './service.ts';

interface SkillCandidateLike {
  readonly name: string;
  readonly description: string;
  readonly invocation: { readonly modelInvocable: boolean; readonly userInvocable: boolean };
  readonly provider: string;
  readonly source: string;
  readonly rank: number;
  readonly locator: unknown;
  readonly resourceBase?: { readonly kind: 'opaque'; readonly description: string };
  readonly metadata?: Readonly<Record<string, unknown>>;
}

interface SkillDefinitionLike {
  readonly name: string;
  readonly description: string;
  readonly invocation: { readonly modelInvocable: boolean; readonly userInvocable: boolean };
  readonly provider: string;
  readonly source: string;
  readonly content: string;
  readonly resourceBase?: { readonly kind: 'opaque'; readonly description: string };
  readonly metadata?: Readonly<Record<string, unknown>>;
}

interface SkillLookupOptionsLike {
  readonly cwd?: string | undefined;
  readonly host?: string | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface SkillProviderLike {
  readonly name: string;
  list(options: SkillLookupOptionsLike): Promise<readonly SkillCandidateLike[]>;
  get(candidate: SkillCandidateLike, options: SkillLookupOptionsLike): Promise<SkillDefinitionLike | undefined>;
}

function invocationFor(skill: MemorySkillSummary): { readonly modelInvocable: boolean; readonly userInvocable: boolean } {
  return { modelInvocable: !skill.disableModelInvocation, userInvocable: true };
}

export const SKILL_SOURCE = 'copilot-memory';

export function createMemorySkillProvider(service: MemoryService): SkillProviderLike {
  return {
    name: SKILL_PROVIDER_NAME,
    async list(options) {
      options.signal?.throwIfAborted();
      const skills = await service.listMemorySkills();
      return skills.map((skill) => ({
        name: skill.name,
        description: skill.description,
        invocation: invocationFor(skill),
        provider: SKILL_PROVIDER_NAME,
        source: SKILL_SOURCE,
        rank: 250,
        locator: { name: skill.name, version: skill.version },
        metadata: { version: skill.version, updatedAt: skill.updatedAt, disableModelInvocation: skill.disableModelInvocation },
      }));
    },
    async get(candidate, options) {
      options.signal?.throwIfAborted();
      const skill = await service.getMemorySkill(candidate.name);
      if (skill === undefined) return undefined;
      return {
        name: skill.name,
        description: skill.description,
        invocation: invocationFor(skill),
        provider: SKILL_PROVIDER_NAME,
        source: SKILL_SOURCE,
        content: skill.content,
        resourceBase: { kind: 'opaque', description: 'Memory skills are stored in the dsh-copilot-memory ledger.' },
        metadata: { version: skill.version, updatedAt: skill.updatedAt, disableModelInvocation: skill.disableModelInvocation },
      };
    },
  };
}
