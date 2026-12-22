/** Public contracts for the T07 host verification service and per-rule validation lifecycle. */
import type { MemoryScope } from './contracts.ts';
import type { TaskOutcomeClass } from './evaluation-contracts.ts';
import type { ContextMemoryRecord } from './record-contracts.ts';
import type { PolicyDecision, VerificationEvidenceResult } from './promotion-policy-contracts.ts';

export const VERIFICATION_POLICY_VERSION = 'memory-host-verification/v1' as const;
export const VERIFICATION_GENERATOR_VERSION = 'dsh-copilot-memory/verification-1' as const;

/** Host-registered command template kinds. The plugin never accepts a raw shell string. */
export const VERIFICATION_COMMAND_KINDS = ['test', 'build', 'lint', 'typecheck'] as const;
export type VerificationCommandKind = (typeof VERIFICATION_COMMAND_KINDS)[number];

export const DEFAULT_VERIFICATION_TIMEOUT_MS = 120_000 as const;
export const DEFAULT_VERIFICATION_OUTPUT_CAP = 20_000 as const;
export const MAX_VERIFICATION_OUTPUT_CAP = 200_000 as const;
export const DEFAULT_VERIFICATION_MAX_CONCURRENCY = 1 as const;

export interface HostVerificationCommandTemplate {
  /** Host-registered stable template id (a name, never a shell string). */
  readonly commandId: string;
  readonly kind: VerificationCommandKind;
  /** argv array owned by the host registry; the plugin never lets a model or caller supply argv. */
  readonly argv: readonly string[];
  readonly cwd?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly outputCap?: number | undefined;
  readonly maxConcurrency?: number | undefined;
  readonly description?: string | undefined;
}

export interface HostVerificationRunRequest {
  readonly commandId: string;
  readonly cwd: string;
  readonly timeoutMs: number;
  readonly outputCap: number;
  readonly signal?: AbortSignal | undefined;
}

export interface HostVerificationRunResult {
  readonly exitCode: number | null;
  readonly startedAt: string;
  readonly endedAt: string;
  readonly output: string;
  readonly outputHash: string;
  readonly workspaceFingerprint: string;
  readonly commit: string;
  readonly hostServiceVersion: string;
}

/** Host-provided contract. A missing service disables the verification path completely. */
export interface HostVerificationService {
  run(request: HostVerificationRunRequest): Promise<HostVerificationRunResult>;
  readonly hostServiceVersion?: string | undefined;
  /** Optional synchronously available host command registry. */
  readonly commands?: readonly HostVerificationCommandTemplate[] | undefined;
  listCommands?(): readonly HostVerificationCommandTemplate[] | Promise<readonly HostVerificationCommandTemplate[]>;
}

export interface HostVerificationStatus {
  readonly verificationPathEnabled: boolean;
  readonly enabled: boolean;
  readonly hostServiceVersion: string | null;
  readonly registeredCommandCount: number;
  readonly registeredKinds: readonly VerificationCommandKind[];
  readonly activeRunCount: number;
  readonly maxConcurrency: number;
  readonly reason: string;
}

export const VERIFICATION_OUTCOME_CLASSES = [
  'verified_success', 'completed_unverified', 'failed', 'cancelled', 'corrected', 'timeout',
] as const satisfies readonly TaskOutcomeClass[];

export const VALIDATION_EXPECTED_EFFECTS = ['pass_supports_claim', 'fail_refutes_claim'] as const;
export type ValidationExpectedEffect = (typeof VALIDATION_EXPECTED_EFFECTS)[number];

export const VALIDATION_CONTRACT_STATUSES = ['active', 'suspended', 'revoked'] as const;
export type ValidationContractStatus = (typeof VALIDATION_CONTRACT_STATUSES)[number];

export interface ValidationContractInput {
  /** A memory record version (logicalId resolves to the latest version) whose claim this contract covers. */
  readonly memoryVersionId: string;
  /** Narrower-or-equal restatement of the record claim. A contract can never prove a broader claim. */
  readonly claim: string;
  readonly expectedEffect: ValidationExpectedEffect;
  readonly commandId: string;
  /** Coverage path, the independence unit: two commands with the same path are not independent. */
  readonly coveragePath: string;
  readonly cwd?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly outputCap?: number | undefined;
  readonly independenceKey?: string | undefined;
}

export interface ValidationContract {
  readonly id: string;
  readonly logicalId: string;
  readonly memoryVersionId: string;
  readonly claim: string;
  readonly expectedEffect: ValidationExpectedEffect;
  readonly commandId: string;
  readonly coveragePath: string;
  readonly independenceKey: string;
  readonly cwd: string;
  readonly timeoutMs: number;
  readonly outputCap: number;
  readonly status: ValidationContractStatus;
  readonly suspendedAt: string | null;
  readonly suspensionReason: string | null;
  readonly revalidatedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ValidationContractFilter {
  readonly logicalId?: string | undefined;
  readonly status?: ValidationContractStatus | undefined;
  readonly commandId?: string | undefined;
  readonly limit?: number | undefined;
}

export interface VerificationRun {
  readonly id: string;
  readonly taskId: string | null;
  readonly scope: MemoryScope;
  readonly contractId: string | null;
  readonly targetRefs: readonly string[];
  readonly commandId: string;
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly exitCode: number | null;
  readonly passed: boolean | null;
  readonly outcomeClass: TaskOutcomeClass;
  readonly startedAt: string | null;
  readonly endedAt: string | null;
  readonly durationMs: number | null;
  readonly outputHash: string | null;
  readonly excerpt: string | null;
  readonly outputTruncated: boolean;
  readonly outputChars: number | null;
  readonly workspaceFingerprint: string | null;
  readonly commit: string | null;
  readonly hostServiceVersion: string | null;
  readonly timeoutMs: number;
  readonly outputCap: number;
  readonly errorCode: string | null;
  readonly invalidated: boolean;
  readonly invalidatedAt: string | null;
  readonly invalidationReason: string | null;
  readonly createdAt: string;
}

export interface VerificationRunFilter {
  readonly taskId?: string | undefined;
  readonly contractId?: string | undefined;
  readonly commandId?: string | undefined;
  readonly outcomeClass?: TaskOutcomeClass | undefined;
  readonly invalidated?: boolean | undefined;
  readonly limit?: number | undefined;
}

export interface VerificationRunRequest {
  readonly contractId?: string | undefined;
  readonly commandId?: string | undefined;
  readonly cwd?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly outputCap?: number | undefined;
  readonly taskId?: string | undefined;
  readonly outcomeRef?: string | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface VerificationRunResult {
  readonly executed: boolean;
  readonly verificationPathEnabled: boolean;
  readonly reason: string | null;
  readonly outcomeClass: TaskOutcomeClass;
  readonly run: VerificationRun | null;
  readonly evidence: VerificationEvidenceResult | null;
  readonly decision: PolicyDecision | null;
  readonly record: ContextMemoryRecord | null;
}

export interface VerificationInvalidationInput {
  /** The current workspace fingerprint; runs with a different fingerprint are invalidated. */
  readonly workspaceFingerprint?: string | undefined;
  /** The current commit; runs with a different commit are invalidated. */
  readonly commit?: string | undefined;
  readonly taskId?: string | undefined;
  readonly reason?: string | undefined;
}

export interface VerificationInvalidationReport {
  readonly invalidatedRunIds: readonly string[];
  readonly suspendedContractIds: readonly string[];
  readonly suspendedSkillIds: readonly string[];
  readonly revokedSkillIds: readonly string[];
  readonly revalidationIds: readonly string[];
  readonly auditIds: readonly string[];
  readonly reasonCodes: readonly string[];
  readonly invalidatedAt: string;
}

export interface VerificationRevalidation {
  readonly id: string;
  readonly contractId: string;
  readonly logicalId: string;
  readonly reason: string;
  readonly status: 'pending' | 'resolved';
  readonly createdAt: string;
  readonly resolvedAt: string | null;
  readonly resolvedRunId: string | null;
}

export const VERIFICATION_SKILL_DEPENDENCY_STATUSES = ['active', 'suspended'] as const;
export type VerificationSkillDependencyStatus = (typeof VERIFICATION_SKILL_DEPENDENCY_STATUSES)[number];

export interface VerificationSkillDependency {
  readonly id: string;
  readonly logicalId: string;
  readonly memoryVersionId: string;
  readonly skillId: string;
  readonly status: VerificationSkillDependencyStatus;
  readonly suspendedAt: string | null;
  readonly suspensionReason: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface VerificationSkillDependencyInput {
  readonly memoryVersionId: string;
  readonly skillId: string;
}

export interface VerificationScopeRoot {
  readonly scope: MemoryScope;
  readonly rootDir: string;
  readonly createdAt: string;
}

export interface VerificationScopeRootInput {
  readonly scope: MemoryScope | { readonly type: MemoryScope['type']; readonly id: string };
  readonly rootDir: string;
}

export interface VerificationAuditEntry {
  readonly id: string;
  readonly kind: string;
  readonly contractId: string | null;
  readonly runId: string | null;
  readonly logicalId: string | null;
  readonly skillId: string | null;
  readonly detail: string;
  readonly createdAt: string;
}

export interface VerificationAuditFilter {
  readonly kind?: string | undefined;
  readonly contractId?: string | undefined;
  readonly runId?: string | undefined;
  readonly logicalId?: string | undefined;
  readonly limit?: number | undefined;
}
