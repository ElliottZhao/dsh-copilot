/**
 * Recall receipt / memory use / attribution / credit / counterfactual posterior contracts.
 */
import type { CallCtx, ScopeRef } from './core.ts';

export const RECALL_POLICY_VERSION = 'memory-recall-policy/v1';
export const RECALL_CREDIT_POLICY_VERSION = 'memory-credit-policy/v1';
export const RECALL_CREDIT_GENERATOR_VERSION = 'dsh-copilot-memory/recall-credit-1';
export const RECALL_SURFACES = ['auto_card', 'memory_search', 'memory_get', 'memory_reflect', 'page', 'observation', 'skill'] as const;
export type RecallSurface = (typeof RECALL_SURFACES)[number];
export const MEMORY_USE_KINDS = ['read_expanded', 'cited', 'applied'] as const;
export type MemoryUseKind = (typeof MEMORY_USE_KINDS)[number];
export const MEMORY_USE_REPORTERS = ['tool', 'host', 'policy', 'model'] as const;
export type MemoryUseReporter = (typeof MEMORY_USE_REPORTERS)[number];
export const MEMORY_USE_WEIGHTS: Readonly<Record<MemoryUseKind, number>> = Object.freeze({ read_expanded: 0.2, cited: 0.5, applied: 1 });
export const MODEL_SELF_REPORT_WEIGHT = 0.5;
export const RECALL_CONTENT_TRUTH_VALUES = ['verified_true', 'verified_false', 'contested', 'unverified'] as const;
export type RecallContentTruth = (typeof RECALL_CONTENT_TRUTH_VALUES)[number];
export const RECALL_EFFECT_LABELS = ['supported', 'misled', 'neutral', 'unknown'] as const;
export type RecallEffectLabel = (typeof RECALL_EFFECT_LABELS)[number];
export const RECALL_EFFECT_EVIDENCE_LEVELS = ['none', 'associational', 'evidential', 'interventional'] as const;
export type RecallEffectEvidenceLevel = (typeof RECALL_EFFECT_EVIDENCE_LEVELS)[number];
export const RECALL_ESTIMANDS = ['inclusion', 'matched', 'use'] as const;
export type RecallEstimand = (typeof RECALL_ESTIMANDS)[number];
export const RECALL_EFFECT_DESIGNS = ['none', 'observational', 'hard_verification', 'evidential', 'randomized', 'paired_ablation', 'counterfactual', 'interventional'] as const;
export type RecallEffectDesign = (typeof RECALL_EFFECT_DESIGNS)[number];
export const RECALL_CAUSES = ['false', 'outdated', 'overgeneralized', 'misapplied', 'model_error', 'environment'] as const;
export type RecallCause = (typeof RECALL_CAUSES)[number];
export const MEMORY_DEFECT_CAUSES = ['false', 'outdated', 'overgeneralized'] as const;
export const USAGE_ISSUE_CAUSES = ['misapplied', 'model_error', 'environment'] as const;
export const RECALL_EXECUTION_CONTEXTS = ['online', 'offline'] as const;
export type RecallExecutionContext = (typeof RECALL_EXECUTION_CONTEXTS)[number];
export const RECALL_VERIFICATION_SOURCES = ['hard_verification', 'judge', 'soft', 'observational'] as const;
export type RecallVerificationSource = (typeof RECALL_VERIFICATION_SOURCES)[number];
/** Observed use strength; none_observed is a first-class value, not a missing MemoryUseKind. */
export type RecallUseEvidence = 'none_observed' | MemoryUseKind;
export type CounterfactualEffectEvidence = RecallEffectEvidenceLevel | 'observational';
export interface CounterfactualCi { readonly low: number; readonly high: number; readonly level: number | null; }
export const MEMORY_CREDIT_METHODS = ['interventional-target', 'interventional-coalition', 'use-anchors'] as const;
export type MemoryCreditMethod = (typeof MEMORY_CREDIT_METHODS)[number];
export const MEMORY_CREDIT_SIGNALS = ['supported', 'misled_memory_defect'] as const;
export type MemoryCreditSignal = (typeof MEMORY_CREDIT_SIGNALS)[number];
export const DIRICHLET_PRIOR = [1, 1, 1, 1] as const;
export const POSTERIOR_CLASSES = ['supported', 'misled_memory_defect', 'neutral', 'unknown'] as const;
export type PosteriorClassification = (typeof POSTERIOR_CLASSES)[number];
export const DEFAULT_MIN_INDEPENDENT_TRIALS = 3;
export const DEFAULT_PROMOTION_CONFIDENCE_THRESHOLD = 0.6;
export const DEFAULT_DEGRADATION_MISLED_LOWER_BOUND = 0.2;
export const DEFAULT_POSTERIOR_LOWER_QUANTILE = 0.025;

export interface RecallInjectedItemInput {
  readonly logicalId: string;
  readonly versionId: string;
  readonly recordKind?: string | null;
  readonly rank?: number | null;
  readonly score?: number | null;
  readonly tokens?: number | null;
  readonly region?: string | null;
  readonly renderedChars?: number | null;
}

export interface RecallInjectedItem {
  readonly logicalId: string;
  readonly versionId: string;
  readonly recordKind: string | null;
  readonly rank: number;
  readonly score: number | null;
  readonly tokens: number | null;
  readonly region: string | null;
  readonly renderedChars: number | null;
}

/** Adapter-level receipt context attached to a recall request; stripped before the Rust recall request. */
export interface RecallReceiptContext {
  readonly surface: RecallSurface;
  readonly taskId?: string | null;
  readonly sessionId?: string | null;
  readonly turn?: number | null;
  readonly step?: number | null;
  readonly scope?: ScopeRef | null;
  readonly policyVersion?: string | null;
}

export interface RecallReceiptInput {
  readonly surface: RecallSurface;
  readonly taskId?: string | null;
  readonly sessionId?: string | null;
  readonly turn?: number | null;
  readonly step?: number | null;
  readonly query?: string | null;
  readonly queryHash?: string | null;
  readonly policyVersion?: string | null;
  readonly injected: readonly RecallInjectedItemInput[];
  readonly renderedChars?: number | null;
  readonly budgetChars?: number | null;
  readonly scope?: ScopeRef | null;
}

export interface RecallReceipt {
  readonly recallEventId: string;
  readonly scope: ScopeRef;
  readonly taskId: string | null;
  readonly sessionId: string | null;
  readonly turn: number | null;
  readonly step: number | null;
  readonly surface: RecallSurface;
  readonly queryHash: string | null;
  readonly policyVersion: string;
  readonly injected: readonly RecallInjectedItem[];
  readonly renderedChars: number;
  readonly budgetChars: number | null;
  readonly createdAt: string;
}

export interface RecallReceiptFilter {
  readonly taskId?: string;
  readonly sessionId?: string;
  readonly turn?: number;
  readonly surface?: RecallSurface;
  readonly scope?: ScopeRef;
  readonly limit?: number;
}

export interface RecallReceiptOutcomeSummary {
  readonly attributionId: string;
  readonly outcomeRef: string | null;
  readonly effectLabel: RecallEffectLabel;
  readonly effectEvidence: RecallEffectEvidenceLevel;
  readonly contentTruth: RecallContentTruth;
  readonly cause: RecallCause | null;
  readonly method: string;
  readonly confidence: number;
  readonly costFlag: boolean;
}

export interface RecallReceiptItemView extends RecallInjectedItem {
  readonly readExpanded: boolean;
  readonly cited: boolean;
  readonly applied: boolean;
  readonly observedUse: RecallUseEvidence;
  readonly whySelected: string;
  readonly uses: readonly MemoryUseRecord[];
  readonly lastOutcome: RecallReceiptOutcomeSummary | null;
}

export interface RecallReceiptExplanation {
  readonly whySelected: string;
  readonly versionRefs: readonly string[];
  readonly read: readonly string[];
  readonly cited: readonly string[];
  readonly applied: readonly string[];
  readonly outcomes: readonly RecallReceiptOutcomeSummary[];
}

export interface RecallReceiptView extends Omit<RecallReceipt, 'injected'> {
  readonly injected: readonly RecallInjectedItem[];
  readonly items: readonly RecallReceiptItemView[];
  readonly uses: readonly MemoryUseRecord[];
  readonly attributions: readonly RecallAttribution[];
  readonly explanation: RecallReceiptExplanation;
}

export interface MemoryUseInput {
  readonly recallEventId?: string | null;
  readonly logicalId?: string | null;
  readonly versionId?: string | null;
  readonly useKind: MemoryUseKind;
  readonly anchorRef?: string | null;
  readonly reporter?: MemoryUseReporter | null;
  readonly confidence?: number | null;
  readonly taskId?: string | null;
  readonly sessionId?: string | null;
  readonly turn?: number | null;
  readonly step?: number | null;
}

export interface MemoryUseRecord {
  readonly id: string;
  readonly recallEventId: string;
  readonly logicalId: string;
  readonly versionId: string;
  readonly taskId: string | null;
  readonly sessionId: string | null;
  readonly turn: number | null;
  readonly step: number | null;
  readonly useKind: MemoryUseKind;
  readonly anchorRef: string | null;
  readonly reporter: MemoryUseReporter;
  readonly confidence: number;
  readonly selfReported: boolean;
  readonly scope: ScopeRef;
  readonly createdAt: string;
}

export interface MemoryUseResult {
  readonly recorded: boolean;
  readonly code?: string;
  readonly reason?: string;
  readonly use?: MemoryUseRecord;
}

export interface MemoryUseFilter {
  readonly recallEventId?: string;
  readonly taskId?: string;
  readonly sessionId?: string;
  readonly turn?: number;
  readonly logicalId?: string;
  readonly versionId?: string;
  readonly useKind?: MemoryUseKind;
  readonly limit?: number;
}

export interface RecallCredibleInterval { readonly low: number; readonly high: number }
/** Accepted inputs also carry an optional level; the normalized output interval above never does. */
export type RecallCredibleIntervalInput = readonly [number, number] | { readonly low: number; readonly high: number; readonly level?: number | null };

export interface RecallEffectInput {
  readonly estimand?: RecallEstimand | null;
  readonly design?: RecallEffectDesign | null;
  readonly estimate?: number | null;
  readonly ci?: RecallCredibleIntervalInput | null;
  readonly delta?: number | null;
  readonly mde?: number | null;
  readonly power?: number | null;
  readonly n?: number | null;
  readonly replayOK?: boolean | null;
  readonly resetOK?: boolean | null;
  readonly replayFailures?: number | null;
  readonly usageCoverage?: number | null;
  readonly itt?: boolean | null;
  readonly noncompliance?: number | null;
  readonly instrument?: string | null;
  readonly exclusionRestriction?: boolean | null;
  readonly randomized?: boolean | null;
  readonly identified?: boolean | null;
  readonly method?: string | null;
}

export interface RecallEffectEvidence {
  readonly estimand: RecallEstimand;
  readonly design: RecallEffectDesign;
  readonly estimate: number | null;
  readonly ci: { readonly low: number; readonly high: number } | null;
  readonly delta: number | null;
  readonly mde: number | null;
  readonly power: number | null;
  readonly n: number | null;
  readonly replayOK: boolean | null;
  readonly resetOK: boolean | null;
  readonly replayFailures: number | null;
  readonly usageCoverage: number | null;
  readonly itt: boolean | null;
  readonly noncompliance: number | null;
  readonly instrument: string | null;
  readonly exclusionRestriction: boolean | null;
  readonly randomized: boolean | null;
  readonly identified: boolean;
  readonly causal: boolean;
  readonly method: string;
  readonly targetInterpretation: string;
}

export interface RecallVerificationInput {
  readonly ref?: string | null;
  readonly passed: boolean;
  readonly independent?: boolean | null;
  readonly source?: RecallVerificationSource | null;
  readonly outcomeRef?: string | null;
}

export interface RecallAttributionInput {
  readonly recallEventId: string;
  readonly logicalId?: string | null;
  readonly versionId?: string | null;
  readonly contentTruth?: RecallContentTruth | null;
  readonly effect?: RecallEffectInput | null;
  readonly verification?: RecallVerificationInput | null;
  readonly cause?: RecallCause | null;
  readonly causeDetail?: string | null;
  readonly independenceKey?: string | null;
  readonly independence?: number | null;
  readonly outcomeRef?: string | null;
  readonly taskId?: string | null;
  readonly sessionId?: string | null;
  readonly turn?: number | null;
  readonly step?: number | null;
  readonly executionContext?: RecallExecutionContext | null;
  readonly soft?: boolean | null;
  readonly judgeOnly?: boolean | null;
  readonly counterfactualRunId?: string | null;
  readonly verificationRefs?: readonly string[] | null;
  readonly outcomeClass?: string | null;
  readonly method?: string | null;
}

export interface RecallUseSummary {
  readonly useEvidence: RecallUseEvidence;
  readonly observedUse: boolean;
  readonly useRefs: readonly string[];
  readonly anchors: readonly string[];
  readonly selfReportedOnly: boolean;
}

export interface RecallCostFlag {
  readonly costFlag: boolean;
  readonly tokens: number | null;
  readonly exposed: boolean;
  readonly observedUse: boolean;
}

export interface RecallAttribution {
  readonly id: string;
  readonly scope: ScopeRef;
  readonly taskId: string | null;
  readonly sessionId: string | null;
  readonly turn: number | null;
  readonly step: number | null;
  readonly recallEventId: string;
  readonly logicalId: string;
  readonly versionId: string;
  readonly exposure: boolean;
  readonly use: RecallUseSummary;
  readonly contentTruth: RecallContentTruth;
  readonly effect: RecallEffectEvidence;
  readonly effectLabel: RecallEffectLabel;
  readonly effectEvidence: RecallEffectEvidenceLevel;
  readonly cause: RecallCause | null;
  readonly memoryDefect: boolean;
  readonly usageIssue: boolean;
  readonly creditEligible: boolean;
  readonly highConfidence: boolean;
  readonly confidence: number;
  readonly weakUpdate: boolean;
  readonly softSignal: RecallEffectLabel | null;
  readonly costFlag: RecallCostFlag;
  readonly outcomeRef: string | null;
  readonly independenceKey: string;
  readonly independence: number;
  readonly executionContext: RecallExecutionContext;
  readonly counterfactualRunId: string | null;
  readonly verificationRefs: readonly string[];
  readonly outcomeClass: string | null;
  readonly method: string;
  readonly rationale: string;
  readonly createdAt: string;
}

export interface RecallAttributionFilter {
  readonly recallEventId?: string;
  readonly taskId?: string;
  readonly sessionId?: string;
  readonly logicalId?: string;
  readonly memoryVersionId?: string;
  readonly versionId?: string;
  readonly outcomeRef?: string;
  readonly effectLabel?: RecallEffectLabel;
  readonly effectEvidence?: RecallEffectEvidenceLevel;
  readonly executionContext?: RecallExecutionContext;
  readonly limit?: number;
}

export interface RecallCreditSettlementInput {
  readonly outcomeRef: string;
  readonly taskId?: string | null;
  readonly sessionId?: string | null;
  readonly turn?: number | null;
  readonly outcomeClass?: string | null;
  readonly hardVerifiedSuccess?: boolean | null;
  readonly soft?: boolean | null;
  readonly judgeOnly?: boolean | null;
  readonly attributionIds?: readonly string[] | null;
  readonly executionContext?: RecallExecutionContext | null;
  readonly sharedCoalitionShares?: Readonly<Record<string, number>> | null;
  readonly preregisteredCoalition?: boolean | null;
}

export interface MemoryCreditRecord {
  readonly id: string;
  readonly scope: ScopeRef;
  readonly memoryVersionId: string;
  readonly logicalId: string;
  readonly attributionId: string;
  readonly outcomeRef: string;
  readonly taskId: string | null;
  readonly signal: MemoryCreditSignal;
  readonly polarity: number;
  readonly weight: number;
  readonly share: number;
  readonly independence: number;
  readonly credit: number;
  readonly attributionEvidence: RecallEffectEvidenceLevel;
  readonly method: MemoryCreditMethod;
  readonly cause: RecallCause | null;
  readonly independenceKey: string;
  readonly sharedCredit: boolean;
  readonly confidenceReduction: number;
  readonly context: RecallExecutionContext;
  readonly rationale: string;
  readonly createdAt: string;
}

export interface MemoryCreditSkipped {
  readonly logicalId?: string;
  readonly memoryVersionId?: string;
  readonly reason: string;
}

export interface SkillCascadeEntry {
  readonly skillId: string;
  readonly ruleLogicalId: string;
  readonly previousLifecycle: string;
  readonly lifecycle: string;
  readonly reason: string;
  readonly outboxAction: string | null;
}

export interface MemoryCreditSettlement {
  readonly outcomeRef: string;
  readonly y: number;
  readonly method: string;
  readonly credits: readonly MemoryCreditRecord[];
  readonly skipped: readonly MemoryCreditSkipped[];
  readonly weakOnly: boolean;
  readonly executionContext: RecallExecutionContext;
  readonly idempotent: boolean;
  readonly skillCascade: readonly SkillCascadeEntry[];
}

export interface MemoryCreditFilter {
  readonly memoryVersionId?: string;
  readonly logicalId?: string;
  readonly outcomeRef?: string;
  readonly taskId?: string;
  readonly context?: RecallExecutionContext;
  readonly limit?: number;
}

export interface MemoryTrialCounts {
  readonly supported: number;
  readonly misledMemoryDefect: number;
  readonly neutral: number;
  readonly unknown: number;
}

export interface MemoryValuePosteriorOptions {
  readonly minIndependentTrialsForPromotion?: number | null;
  readonly promotionConfidenceThreshold?: number | null;
  readonly degradationMisledLowerBound?: number | null;
  readonly lowerQuantile?: number | null;
  readonly includeOffline?: boolean | null;
}

export interface MemoryTrialDetail {
  readonly key: string;
  readonly taskId: string | null;
  readonly memoryVersionId: string;
  readonly independenceKey: string;
  readonly discount: number;
  readonly classification: PosteriorClassification;
  readonly attributionIds: readonly string[];
  readonly sharedCredit: boolean;
  readonly weak: boolean;
}

export interface MemoryValuePosteriorThresholds {
  readonly minIndependentTrialsForPromotion: number;
  readonly promotionConfidenceThreshold: number;
  readonly degradationMisledLowerBound: number;
  readonly lowerQuantile: number;
}

export interface MemoryValuePosterior {
  readonly memoryVersionId: string;
  readonly counts: MemoryTrialCounts;
  readonly weakCounts: MemoryTrialCounts;
  readonly posteriorAlpha: readonly [number, number, number, number];
  readonly memoryValue: number;
  readonly confidence: number;
  readonly misledMean: number;
  readonly misledLowerBound: number;
  readonly trials: number;
  readonly weakTrials: number;
  readonly nEff: number;
  readonly priorOnly: boolean;
  readonly includeOffline: boolean;
  readonly thresholds: MemoryValuePosteriorThresholds;
  readonly promotionEligible: boolean;
  readonly degradationEligible: boolean;
  readonly establishedEligible: boolean;
  readonly weakUpdateOnly: boolean;
  readonly trialsDetail: readonly MemoryTrialDetail[];
  readonly method: 'dirichlet-4class';
  readonly policyVersion: string;
}

export interface CounterfactualRunInput {
  readonly targetMemoryVersion: string;
  readonly taskId: string;
  readonly checkpointRef?: string | null;
  readonly harnessVersion: string;
  readonly policyConfigHash: string;
  readonly modelVersion: string;
  readonly seed: number;
  readonly replicates: number;
  readonly resetOK: boolean;
  readonly replayOK?: boolean | null;
  readonly replayFailures?: number | null;
  readonly temperature: number;
  readonly toolSandbox: string;
  readonly taskSnapshotHash: string;
  readonly memorySnapshotHash: string;
  readonly outcomeDiff?: number | null;
  readonly ci?: RecallCredibleIntervalInput | null;
  readonly writeFrozen?: boolean | null;
  readonly estimand?: RecallEstimand | null;
  readonly design?: RecallEffectDesign | null;
  readonly effectEvidence?: CounterfactualEffectEvidence | null;
  readonly irreversibleActions?: number | null;
  readonly replayAttempted?: boolean | null;
  readonly snapshotRestored?: boolean | null;
  readonly status?: string | null;
  readonly scope?: ScopeRef | null;
}

export interface CounterfactualRun {
  readonly id: string;
  readonly targetMemoryVersion: string;
  readonly taskId: string;
  readonly checkpointRef: string | null;
  readonly harnessVersion: string;
  readonly policyConfigHash: string;
  readonly modelVersion: string;
  readonly seed: number;
  readonly replicates: number;
  readonly resetOK: boolean;
  readonly replayOK: boolean;
  readonly replayFailures: number;
  readonly temperature: number;
  readonly toolSandbox: string;
  readonly taskSnapshotHash: string;
  readonly memorySnapshotHash: string;
  readonly outcomeDiff: number | null;
  readonly ci: CounterfactualCi | null;
  readonly writeFrozen: boolean;
  readonly estimand: RecallEstimand;
  readonly design: RecallEffectDesign;
  readonly effectEvidence: CounterfactualEffectEvidence;
  readonly causal: boolean;
  readonly onlineUse: string;
  readonly irreversibleActions: number;
  readonly replayAttempted: boolean;
  readonly snapshotRestored: boolean;
  readonly status: string;
  readonly scope: ScopeRef;
  readonly createdAt: string;
}

export interface CounterfactualRunFilter {
  readonly targetMemoryVersion?: string;
  readonly taskId?: string;
  readonly limit?: number;
}

export interface LinkedSkillRule {
  readonly skillId: string;
  readonly ruleLogicalId: string;
  readonly ruleVersionId: string | null;
}

export type MemoryCreditRequest =
  | { readonly action: 'record-receipt'; readonly input: RecallReceiptInput }
  | { readonly action: 'get-receipt'; readonly recallEventId: string }
  | { readonly action: 'list-receipts'; readonly filter?: RecallReceiptFilter }
  | { readonly action: 'record-use'; readonly input: MemoryUseInput }
  | { readonly action: 'list-uses'; readonly filter?: MemoryUseFilter }
  | { readonly action: 'record-attribution'; readonly input: RecallAttributionInput }
  | { readonly action: 'list-attributions'; readonly filter?: RecallAttributionFilter }
  | { readonly action: 'record-counterfactual-run'; readonly input: CounterfactualRunInput }
  | { readonly action: 'list-counterfactual-runs'; readonly filter?: CounterfactualRunFilter }
  | { readonly action: 'settle-outcome-credit'; readonly input: RecallCreditSettlementInput }
  | { readonly action: 'list-credits'; readonly filter?: MemoryCreditFilter }
  | { readonly action: 'get-memory-value-posterior'; readonly memoryVersionId: string; readonly options?: MemoryValuePosteriorOptions }
  | { readonly action: 'link-skill-rule'; readonly skillId: string; readonly ruleLogicalId: string; readonly ruleVersionId?: string | null };

export interface MemoryCreditResult {
  readonly ok: boolean;
  readonly receipt?: RecallReceipt;
  readonly receipts?: readonly RecallReceipt[];
  readonly receiptView?: RecallReceiptView;
  readonly useResult?: MemoryUseResult;
  readonly uses?: readonly MemoryUseRecord[];
  readonly attribution?: RecallAttribution;
  readonly attributions?: readonly RecallAttribution[];
  readonly counterfactualRun?: CounterfactualRun;
  readonly counterfactualRuns?: readonly CounterfactualRun[];
  readonly settlement?: MemoryCreditSettlement;
  readonly credits?: readonly MemoryCreditRecord[];
  readonly posterior?: MemoryValuePosterior;
  readonly linkedSkill?: LinkedSkillRule;
}

/** Host-only recall-credit use-case surface. */
export interface MemoryCreditModule {
  credit(input: MemoryCreditRequest, ctx: CallCtx): Promise<MemoryCreditResult>;
}
