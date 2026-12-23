/** Public contracts for T13 (#50): trusted task experience -> program rule -> memory skill (trustTier). */
import type { ContextMemoryRecord } from './record-contracts.ts';
import type { TaskOutcomeClass } from './evaluation-contracts.ts';
import type { PromotionEvidenceRecord, PolicyDecision } from './promotion-policy-contracts.ts';

export const PROCEDURAL_SKILL_POLICY_VERSION = 'memory-procedural-skill/v1' as const;
export const PROCEDURAL_SKILL_GENERATOR_VERSION = 'dsh-copilot-memory/procedural-skill-1' as const;

/** Maximum number of auto-managed (non-revoked) memory skills per scope. */
export const DEFAULT_MAX_PROCEDURAL_SKILLS_PER_SCOPE = 8 as const;
/** Hard bound on auto-published template content. */
export const MAX_PROCEDURAL_SKILL_CONTENT_CHARS = 6_000 as const;

export const MEMORY_SKILL_TRUST_TIERS = ['draft', 'provisional', 'established'] as const;
export type MemorySkillTrustTier = (typeof MEMORY_SKILL_TRUST_TIERS)[number];

export const MEMORY_SKILL_LIFECYCLES = ['draft', 'provisional', 'established', 'suspended', 'revoked'] as const;
export type MemorySkillLifecycle = (typeof MEMORY_SKILL_LIFECYCLES)[number];

/** Sources of a task experience that may seed a procedural skill. External agents are never trusted. */
export const TRUSTED_TASK_EXPERIENCE_SOURCES = ['main_agent', 'local_subagent'] as const;
export type TrustedTaskExperienceSource = (typeof TRUSTED_TASK_EXPERIENCE_SOURCES)[number];
export const TASK_EXPERIENCE_SOURCES = ['main_agent', 'local_subagent', 'external_agent', 'untrusted'] as const;
export type TaskExperienceSource = (typeof TASK_EXPERIENCE_SOURCES)[number];

export interface TaskExperienceProvenance {
  readonly taskExperienceId: string;
  readonly sourceKind: TaskExperienceSource;
  readonly trusted: boolean;
  readonly intent: string;
  readonly outcomeClass: TaskOutcomeClass;
  readonly verificationRunIds: readonly string[];
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** Machine-readable trust state of an auto-managed skill (also preserved in export/import). */
export interface MemorySkillAutomationState {
  readonly trustTier: MemorySkillTrustTier;
  readonly lifecycle: MemorySkillLifecycle;
  readonly autoPublished: boolean;
  readonly modelGateVerified: boolean;
  readonly classKey: string;
  readonly ruleLogicalId?: string | undefined;
  readonly ruleVersionId?: string | undefined;
  readonly sourceTaskExperienceIds: readonly string[];
  readonly sourceVerificationRunIds: readonly string[];
  readonly suspendedAt?: string | undefined;
  readonly suspendedReason?: string | undefined;
  readonly revokedAt?: string | undefined;
  readonly revokedReason?: string | undefined;
  readonly mergedInto?: string | undefined;
  readonly retentionStatus: 'active' | 'expired';
  readonly expiresAt?: string | undefined;
}

export interface ProceduralRuleRecord {
  readonly record: ContextMemoryRecord;
  readonly skillIds: readonly string[];
}

/** Immutable published-version snapshot used for rollback. */
export interface MemorySkillVersion {
  readonly id: string;
  readonly skillId: string;
  readonly version: number;
  readonly revision: number;
  readonly description: string;
  readonly content: string;
  readonly modelInvocable: boolean;
  readonly trustTier: MemorySkillTrustTier;
  readonly lifecycle: MemorySkillLifecycle;
  readonly reason: string;
  readonly createdBy: 'user' | 'system';
  readonly sourceTaskExperienceId?: string | undefined;
  readonly ruleLogicalId?: string | undefined;
  readonly ruleVersionId?: string | undefined;
  readonly createdAt: string;
}

export interface AutomatedMemorySkillDraftInput {
  readonly taskExperienceId: string;
  readonly name?: string | undefined;
  readonly scope?: 'user' | 'project' | 'task' | undefined;
  /** Trusted implementation intent (direct user request or trusted local delegation). */
  readonly intent?: string | undefined;
  /** Optional explicit verification runs from the source task; defaults to the task's verified_success runs. */
  readonly verificationRunIds?: readonly string[] | undefined;
}

export interface AutomatedMemorySkillDraftResult {
  readonly skill: import('./contracts.ts').MemorySkillRecord;
  readonly rule: ContextMemoryRecord;
  /** True when this task experience was merged into an existing same-class skill. */
  readonly merged: boolean;
  /** False when the task experience was already attached to a skill (idempotent replay). */
  readonly inserted: boolean;
}

export interface MemorySkillReuseInput {
  readonly skillId: string;
  readonly succeeded: boolean;
  readonly outcomeRef?: string | undefined;
  readonly taskId?: string | undefined;
  readonly note?: string | undefined;
}

export interface MemorySkillReuseResult {
  readonly skill: import('./contracts.ts').MemorySkillRecord;
  readonly rule?: ContextMemoryRecord | undefined;
  readonly evidence?: PromotionEvidenceRecord | undefined;
  readonly decision?: PolicyDecision | undefined;
  readonly recallEventId?: string | undefined;
}

export interface MemorySkillMergeInput {
  readonly targetSkillId: string;
  readonly sourceSkillIds: readonly string[];
  readonly reason?: string | undefined;
}

export interface MemorySkillMergeResult {
  readonly target: import('./contracts.ts').MemorySkillRecord;
  readonly mergedSkillIds: readonly string[];
}

export interface MemorySkillVersionFilter {
  readonly skillId?: string | undefined;
  readonly limit?: number | undefined;
}

/** Contentless audit entry for a hard-forgotten procedural skill. */
export interface MemorySkillDeletionAuditEntry {
  readonly id: string;
  readonly skillId: string;
  readonly name: string;
  readonly scope: import('./contracts.ts').MemoryScope;
  readonly actor: string;
  readonly reasonCode: string;
  readonly outcome: string;
  readonly deletedAt: string;
  readonly counts: Readonly<Record<string, number>>;
}
