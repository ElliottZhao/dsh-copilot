/** Verification domain contracts (Spec #67 C-01 follow-up). Commands execute only through the host port. */
import type { CallCtx, ScopeRef } from './core.ts';
import type { TaskOutcomeClass } from './memory-evaluation.ts';

export type VerificationCommandKind = 'test' | 'build' | 'lint' | 'typecheck';

export interface HostVerificationCommandTemplate {
  readonly commandId: string;
  readonly kind: VerificationCommandKind;
  readonly argv: readonly string[];
  readonly cwd?: string;
  readonly timeoutMs?: number;
  readonly outputCap?: number;
  readonly maxConcurrency?: number;
  readonly description?: string;
}

/** Request handed to the host VerificationCommands port. Rust never spawns a process. */
export interface HostVerificationRunRequest {
  readonly commandId: string;
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly timeoutMs: number;
  readonly outputCap: number;
}

export interface HostVerificationRunResult {
  readonly exitCode: number | null;
  readonly startedAt: string;
  readonly endedAt: string;
  readonly output: string;
  readonly outputHash?: string;
  readonly workspaceFingerprint?: string;
  readonly commit?: string;
  readonly hostServiceVersion?: string;
}

/** Explicit host command port. The adapter only executes argv and reports observed facts. */
export interface VerificationCommands {
  run(request: HostVerificationRunRequest, ctx: CallCtx): Promise<HostVerificationRunResult>;
}

export type ValidationExpectedEffect = 'pass_supports_claim' | 'fail_refutes_claim';
export type ValidationContractStatus = 'active' | 'suspended' | 'revoked';

export interface VerificationScopeRootInput { readonly scope: ScopeRef; readonly rootDir: string }
export interface VerificationScopeRoot { readonly scope: ScopeRef; readonly rootDir: string; readonly createdAt: string }

export interface ValidationContractInput {
  readonly memoryVersionId: string;
  readonly claim: string;
  readonly expectedEffect: ValidationExpectedEffect;
  readonly commandId: string;
  readonly coveragePath: string;
  readonly cwd?: string;
  readonly timeoutMs?: number;
  readonly outputCap?: number;
  readonly independenceKey?: string;
  /** Host-registered template for commandId. */
  readonly command: HostVerificationCommandTemplate;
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
  readonly logicalId?: string;
  readonly status?: ValidationContractStatus;
  readonly commandId?: string;
  readonly limit?: number;
}

export interface VerificationRun {
  readonly id: string;
  readonly taskId: string | null;
  readonly scope: ScopeRef;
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
  readonly taskId?: string;
  readonly contractId?: string;
  readonly commandId?: string;
  readonly outcomeClass?: TaskOutcomeClass;
  readonly invalidated?: boolean;
  readonly limit?: number;
}

export interface VerificationRunInput {
  readonly contractId?: string;
  readonly command: HostVerificationCommandTemplate;
  readonly cwd?: string;
  readonly timeoutMs?: number;
  readonly outputCap?: number;
  readonly taskId?: string;
  readonly outcomeRef?: string;
}
export interface VerificationRunResult {
  readonly executed: boolean;
  readonly verificationPathEnabled: boolean;
  readonly reason: string | null;
  readonly outcomeClass: TaskOutcomeClass;
  readonly run: VerificationRun | null;
}

export interface VerificationInvalidationInput {
  readonly workspaceFingerprint?: string;
  readonly commit?: string;
  readonly taskId?: string;
  readonly reason?: string;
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

export type VerificationRevalidationStatus = 'pending' | 'resolved';
export interface VerificationRevalidation {
  readonly id: string;
  readonly contractId: string;
  readonly logicalId: string;
  readonly reason: string;
  readonly status: VerificationRevalidationStatus;
  readonly createdAt: string;
  readonly resolvedAt: string | null;
  readonly resolvedRunId: string | null;
}
export interface VerificationRevalidationFilter {
  readonly contractId?: string;
  readonly status?: VerificationRevalidationStatus;
  readonly limit?: number;
}

export type VerificationSkillDependencyStatus = 'active' | 'suspended';
export interface VerificationSkillDependencyInput { readonly memoryVersionId: string; readonly skillId: string }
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
export interface VerificationSkillDependencyFilter {
  readonly logicalId?: string;
  readonly skillId?: string;
  readonly status?: VerificationSkillDependencyStatus;
  readonly limit?: number;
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
  readonly kind?: string;
  readonly contractId?: string;
  readonly runId?: string;
  readonly logicalId?: string;
  readonly limit?: number;
}

export type MemoryVerificationRequest =
  | { readonly action: 'register-scope-root'; readonly input: VerificationScopeRootInput }
  | { readonly action: 'list-scope-roots' }
  | { readonly action: 'register-validation-contract'; readonly input: ValidationContractInput }
  | { readonly action: 'get-validation-contract'; readonly id: string }
  | { readonly action: 'list-validation-contracts'; readonly filter?: ValidationContractFilter }
  | { readonly action: 'get-verification-run'; readonly id: string }
  | { readonly action: 'list-verification-runs'; readonly filter?: VerificationRunFilter }
  | { readonly action: 'invalidate-verification-runs'; readonly input: VerificationInvalidationInput }
  | { readonly action: 'list-verification-revalidations'; readonly filter?: VerificationRevalidationFilter }
  | { readonly action: 'link-skill-dependency'; readonly input: VerificationSkillDependencyInput }
  | { readonly action: 'list-skill-dependencies'; readonly filter?: VerificationSkillDependencyFilter }
  | { readonly action: 'list-verification-audit'; readonly filter?: VerificationAuditFilter };

export interface MemoryVerificationResult {
  readonly scopeRoot?: VerificationScopeRoot;
  readonly scopeRoots?: readonly VerificationScopeRoot[];
  readonly contract?: ValidationContract;
  readonly contracts?: readonly ValidationContract[];
  readonly run?: VerificationRun;
  readonly runs?: readonly VerificationRun[];
  readonly invalidation?: VerificationInvalidationReport;
  readonly revalidations?: readonly VerificationRevalidation[];
  readonly dependency?: VerificationSkillDependency;
  readonly dependencies?: readonly VerificationSkillDependency[];
  readonly audit?: readonly VerificationAuditEntry[];
}

export interface MemoryVerificationModule {
  verification(input: MemoryVerificationRequest, ctx: CallCtx): Promise<MemoryVerificationResult>;
  verificationRun(input: VerificationRunInput, ctx: CallCtx, commands: VerificationCommands): Promise<VerificationRunResult>;
}
