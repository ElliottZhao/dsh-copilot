/** Public contracts for recall receipts, memory use, attribution, credit and posterior (Spec #37 T04 / ticket #41). */
import type { MemoryScope, MemoryScopeFilter } from './contracts.ts';
import type { TaskOutcomeClass } from './evaluation-contracts.ts';

export const RECALL_POLICY_VERSION = 'memory-recall-policy/v1' as const;
export const RECALL_CREDIT_POLICY_VERSION = 'memory-credit-policy/v1' as const;
export const RECALL_CREDIT_GENERATOR_VERSION = 'dsh-copilot-memory/recall-credit-1' as const;

export const RECALL_SURFACES = [
  'auto_card', 'memory_search', 'memory_get', 'memory_reflect', 'page', 'observation', 'skill',
] as const;
export type RecallSurface = (typeof RECALL_SURFACES)[number];

export interface RecallInjectedItemInput {
  readonly logicalId: string;
  readonly versionId: string;
  readonly recordKind?: string | null | undefined;
  readonly rank?: number | null | undefined;
  readonly score?: number | null | undefined;
  readonly tokens?: number | null | undefined;
  readonly region?: string | null | undefined;
  readonly renderedChars?: number | null | undefined;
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

export interface RecallReceiptInput {
  readonly surface: RecallSurface;
  readonly taskId?: string | null | undefined;
  readonly sessionId?: string | null | undefined;
  readonly turn?: number | null | undefined;
  readonly step?: number | null | undefined;
  readonly query?: string | null | undefined;
  readonly queryHash?: string | null | undefined;
  readonly policyVersion?: string | null | undefined;
  readonly injected: readonly RecallInjectedItemInput[];
  readonly renderedChars?: number | null | undefined;
  readonly budgetChars?: number | null | undefined;
  readonly scope?: MemoryScope | null | undefined;
}

export interface RecallReceipt {
  readonly recallEventId: string;
  readonly scope: MemoryScope;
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
  readonly taskId?: string | undefined;
  readonly sessionId?: string | undefined;
  readonly turn?: number | undefined;
  readonly surface?: RecallSurface | undefined;
  readonly scope?: MemoryScopeFilter | undefined;
  readonly limit?: number | undefined;
}

export interface RecallReceiptItemView extends RecallInjectedItem {
  readonly readExpanded: boolean;
  readonly cited: boolean;
  readonly applied: boolean;
  readonly observedUse: string;
  readonly whySelected: string;
  readonly uses: readonly MemoryUseRecord[];
  readonly lastOutcome: RecallReceiptOutcomeSummary | null;
}

export interface RecallReceiptOutcomeSummary {
  readonly attributionId: string;
  readonly outcomeRef: string | null;
  readonly effectLabel: string;
  readonly effectEvidence: string;
  readonly contentTruth: string;
  readonly cause: string | null;
  readonly method: string;
  readonly confidence: number;
  readonly costFlag: boolean;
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

// ---- memory use ----
export const MEMORY_USE_KINDS = ['read_expanded', 'cited', 'applied'] as const;
export type MemoryUseKind = (typeof MEMORY_USE_KINDS)[number];
export const MEMORY_USE_REPORTERS = ['tool', 'host', 'policy', 'model'] as const;
export type MemoryUseReporter = (typeof MEMORY_USE_REPORTERS)[number];
/** Initial process-use weights used for credit sharing among use anchors (Spec #37 §7). */
export const MEMORY_USE_WEIGHTS: Readonly<Record<MemoryUseKind, number>> = Object.freeze({
  read_expanded: 0.2, cited: 0.5, applied: 1,
});
export const MODEL_SELF_REPORT_WEIGHT = 0.5 as const;

export interface MemoryUseInput {
  readonly recallEventId?: string | null | undefined;
  readonly logicalId?: string | null | undefined;
  readonly versionId?: string | null | undefined;
  readonly useKind: MemoryUseKind;
  readonly anchorRef?: string | null | undefined;
  readonly reporter?: MemoryUseReporter | null | undefined;
  readonly confidence?: number | null | undefined;
  readonly taskId?: string | null | undefined;
  readonly sessionId?: string | null | undefined;
  readonly turn?: number | null | undefined;
  readonly step?: number | null | undefined;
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
  readonly scope: MemoryScope;
  readonly createdAt: string;
}

export interface MemoryUseResult {
  readonly recorded: boolean;
  readonly code?: string | undefined;
  readonly reason?: string | undefined;
  readonly use?: MemoryUseRecord | undefined;
}

export interface MemoryUseFilter {
  readonly recallEventId?: string | undefined;
  readonly taskId?: string | undefined;
  readonly sessionId?: string | undefined;
  readonly turn?: number | undefined;
  readonly logicalId?: string | undefined;
  readonly versionId?: string | undefined;
  readonly useKind?: MemoryUseKind | undefined;
  readonly limit?: number | undefined;
}

// ---- attribution ----
export const RECALL_CONTENT_TRUTH_VALUES = ['verified_true', 'verified_false', 'contested', 'unverified'] as const;
export type RecallContentTruth = (typeof RECALL_CONTENT_TRUTH_VALUES)[number];
export const RECALL_EFFECT_LABELS = ['supported', 'misled', 'neutral', 'unknown'] as const;
export type RecallEffectLabel = (typeof RECALL_EFFECT_LABELS)[number];
export const RECALL_EFFECT_EVIDENCE_LEVELS = ['none', 'associational', 'evidential', 'interventional'] as const;
export type RecallEffectEvidenceLevel = (typeof RECALL_EFFECT_EVIDENCE_LEVELS)[number];
export const RECALL_ESTIMANDS = ['inclusion', 'matched', 'use'] as const;
export type RecallEstimand = (typeof RECALL_ESTIMANDS)[number];
export const RECALL_EFFECT_DESIGNS = [
  'none', 'observational', 'hard_verification', 'evidential', 'randomized', 'paired_ablation', 'counterfactual', 'interventional',
] as const;
export type RecallEffectDesign = (typeof RECALL_EFFECT_DESIGNS)[number];
export const RECALL_CAUSES = ['false', 'outdated', 'overgeneralized', 'misapplied', 'model_error', 'environment'] as const;
export type RecallCause = (typeof RECALL_CAUSES)[number];
export const MEMORY_DEFECT_CAUSES = ['false', 'outdated', 'overgeneralized'] as const;
export const USAGE_ISSUE_CAUSES = ['misapplied', 'model_error', 'environment'] as const;
export const RECALL_EXECUTION_CONTEXTS = ['online', 'offline'] as const;
export type RecallExecutionContext = (typeof RECALL_EXECUTION_CONTEXTS)[number];
export const RECALL_VERIFICATION_SOURCES = ['hard_verification', 'judge', 'soft', 'observational'] as const;
export type RecallVerificationSource = (typeof RECALL_VERIFICATION_SOURCES)[number];

export interface RecallCredibleInterval { readonly low: number; readonly high: number; readonly level?: number | undefined; }
export type RecallCredibleIntervalInput = readonly [number, number] | RecallCredibleInterval;

export interface RecallEffectInput {
  readonly estimand?: RecallEstimand | null | undefined;
  readonly design?: RecallEffectDesign | null | undefined;
  readonly estimate?: number | null | undefined;
  readonly ci?: RecallCredibleIntervalInput | null | undefined;
  readonly delta?: number | null | undefined;
  readonly mde?: number | null | undefined;
  readonly power?: number | null | undefined;
  readonly n?: number | null | undefined;
  readonly replayOK?: boolean | null | undefined;
  readonly resetOK?: boolean | null | undefined;
  readonly replayFailures?: number | null | undefined;
  readonly usageCoverage?: number | null | undefined;
  readonly itt?: boolean | null | undefined;
  readonly noncompliance?: number | null | undefined;
  readonly instrument?: string | null | undefined;
  readonly exclusionRestriction?: boolean | null | undefined;
  readonly randomized?: boolean | null | undefined;
  readonly identified?: boolean | null | undefined;
  readonly method?: string | null | undefined;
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
  readonly ref?: string | null | undefined;
  readonly passed: boolean;
  readonly independent?: boolean | null | undefined;
  readonly source?: RecallVerificationSource | null | undefined;
  readonly outcomeRef?: string | null | undefined;
}

export interface RecallAttributionInput {
  readonly recallEventId: string;
  readonly logicalId?: string | null | undefined;
  readonly versionId?: string | null | undefined;
  readonly contentTruth?: RecallContentTruth | null | undefined;
  readonly effect?: RecallEffectInput | null | undefined;
  readonly verification?: RecallVerificationInput | null | undefined;
  readonly cause?: RecallCause | null | undefined;
  readonly causeDetail?: string | null | undefined;
  readonly independenceKey?: string | null | undefined;
  readonly independence?: number | null | undefined;
  readonly outcomeRef?: string | null | undefined;
  readonly taskId?: string | null | undefined;
  readonly sessionId?: string | null | undefined;
  readonly turn?: number | null | undefined;
  readonly step?: number | null | undefined;
  readonly executionContext?: RecallExecutionContext | null | undefined;
  readonly soft?: boolean | null | undefined;
  readonly judgeOnly?: boolean | null | undefined;
  readonly counterfactualRunId?: string | null | undefined;
  readonly verificationRefs?: readonly string[] | null | undefined;
  readonly outcomeClass?: TaskOutcomeClass | null | undefined;
  readonly method?: string | null | undefined;
}

export interface RecallUseSummary {
  readonly useEvidence: MemoryUseKind | 'none_observed';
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
  readonly scope: MemoryScope;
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
  readonly outcomeClass: TaskOutcomeClass | null;
  readonly method: string;
  readonly rationale: string;
  readonly createdAt: string;
}

export interface RecallAttributionFilter {
  readonly recallEventId?: string | undefined;
  readonly taskId?: string | undefined;
  readonly sessionId?: string | undefined;
  readonly logicalId?: string | undefined;
  readonly memoryVersionId?: string | undefined;
  readonly versionId?: string | undefined;
  readonly outcomeRef?: string | undefined;
  readonly effectLabel?: RecallEffectLabel | undefined;
  readonly effectEvidence?: RecallEffectEvidenceLevel | undefined;
  readonly executionContext?: RecallExecutionContext | undefined;
  readonly limit?: number | undefined;
}

// ---- credit ----
export const MEMORY_CREDIT_METHODS = ['interventional-target', 'interventional-coalition', 'use-anchors'] as const;
export type MemoryCreditMethod = (typeof MEMORY_CREDIT_METHODS)[number];
export const MEMORY_CREDIT_SIGNALS = ['supported', 'misled_memory_defect'] as const;
export type MemoryCreditSignal = (typeof MEMORY_CREDIT_SIGNALS)[number];

export interface RecallCreditSettlementInput {
  readonly outcomeRef: string;
  readonly taskId?: string | null | undefined;
  readonly sessionId?: string | null | undefined;
  readonly turn?: number | null | undefined;
  readonly outcomeClass?: TaskOutcomeClass | null | undefined;
  readonly hardVerifiedSuccess?: boolean | null | undefined;
  readonly soft?: boolean | null | undefined;
  readonly judgeOnly?: boolean | null | undefined;
  readonly attributionIds?: readonly string[] | null | undefined;
  readonly executionContext?: RecallExecutionContext | null | undefined;
  readonly sharedCoalitionShares?: Readonly<Record<string, number>> | null | undefined;
  readonly preregisteredCoalition?: boolean | null | undefined;
}
export type MemoryCreditSettlementInput = RecallCreditSettlementInput;

export interface MemoryCreditRecord {
  readonly id: string;
  readonly scope: MemoryScope;
  readonly memoryVersionId: string;
  readonly logicalId: string;
  readonly attributionId: string;
  readonly outcomeRef: string;
  readonly taskId: string | null;
  readonly signal: MemoryCreditSignal;
  readonly polarity: 1 | -1;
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
  readonly logicalId?: string | undefined;
  readonly memoryVersionId?: string | undefined;
  readonly reason: string;
}

export interface MemoryCreditSettlement {
  readonly outcomeRef: string;
  readonly y: 1 | 0 | -1;
  readonly method: string;
  readonly credits: readonly MemoryCreditRecord[];
  readonly skipped: readonly MemoryCreditSkipped[];
  readonly weakOnly: boolean;
  readonly executionContext: RecallExecutionContext;
  readonly idempotent: boolean;
}

export interface MemoryCreditFilter {
  readonly memoryVersionId?: string | undefined;
  readonly logicalId?: string | undefined;
  readonly outcomeRef?: string | undefined;
  readonly taskId?: string | undefined;
  readonly context?: RecallExecutionContext | undefined;
  readonly limit?: number | undefined;
}

// ---- posterior ----
export const DIRICHLET_PRIOR = [1, 1, 1, 1] as const;
export const POSTERIOR_CLASSES = ['supported', 'misled_memory_defect', 'neutral', 'unknown'] as const;
export type PosteriorClassification = (typeof POSTERIOR_CLASSES)[number];
export const DEFAULT_MIN_INDEPENDENT_TRIALS = 3;
export const DEFAULT_PROMOTION_CONFIDENCE_THRESHOLD = 0.6;
export const DEFAULT_DEGRADATION_MISLED_LOWER_BOUND = 0.2;
/** Lower tail quantile for the 95% central credible interval lower bound (as in the R0 fixture 0.0676). */
export const DEFAULT_POSTERIOR_LOWER_QUANTILE = 0.025;

export interface MemoryTrialCounts {
  readonly supported: number;
  readonly misledMemoryDefect: number;
  readonly neutral: number;
  readonly unknown: number;
}

export interface MemoryValuePosteriorOptions {
  readonly minIndependentTrialsForPromotion?: number | null | undefined;
  readonly promotionConfidenceThreshold?: number | null | undefined;
  readonly degradationMisledLowerBound?: number | null | undefined;
  readonly lowerQuantile?: number | null | undefined;
  readonly includeOffline?: boolean | null | undefined;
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
  readonly thresholds: {
    readonly minIndependentTrialsForPromotion: number;
    readonly promotionConfidenceThreshold: number;
    readonly degradationMisledLowerBound: number;
    readonly lowerQuantile: number;
  };
  readonly promotionEligible: boolean;
  readonly degradationEligible: boolean;
  readonly establishedEligible: boolean;
  readonly weakUpdateOnly: boolean;
  readonly trialsDetail: readonly MemoryTrialDetail[];
  readonly method: 'dirichlet-4class';
  readonly policyVersion: string;
}

// ---- offline counterfactual runs ----
export interface CounterfactualRunInput {
  readonly targetMemoryVersion: string;
  readonly taskId: string;
  readonly checkpointRef?: string | null | undefined;
  readonly harnessVersion: string;
  readonly policyConfigHash: string;
  readonly modelVersion: string;
  readonly seed: number;
  readonly replicates: number;
  readonly resetOK: boolean;
  readonly replayOK?: boolean | null | undefined;
  readonly replayFailures?: number | null | undefined;
  readonly temperature: number;
  readonly toolSandbox: string;
  readonly taskSnapshotHash: string;
  readonly memorySnapshotHash: string;
  readonly outcomeDiff?: number | null | undefined;
  readonly ci?: RecallCredibleIntervalInput | null | undefined;
  readonly writeFrozen?: boolean | null | undefined;
  readonly estimand?: RecallEstimand | null | undefined;
  readonly design?: RecallEffectDesign | null | undefined;
  readonly effectEvidence?: RecallEffectEvidenceLevel | 'observational' | null | undefined;
  readonly irreversibleActions?: number | null | undefined;
  readonly replayAttempted?: boolean | null | undefined;
  readonly snapshotRestored?: boolean | null | undefined;
  readonly status?: string | null | undefined;
  readonly scope?: MemoryScope | null | undefined;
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
  readonly ci: { readonly low: number; readonly high: number; readonly level: number | null } | null;
  readonly writeFrozen: true;
  readonly estimand: RecallEstimand;
  readonly design: RecallEffectDesign;
  readonly effectEvidence: RecallEffectEvidenceLevel | 'observational';
  readonly causal: boolean;
  readonly onlineUse: 'forbidden';
  readonly irreversibleActions: number;
  readonly replayAttempted: boolean;
  readonly snapshotRestored: boolean;
  readonly status: string;
  readonly scope: MemoryScope;
  readonly createdAt: string;
}

export interface CounterfactualRunFilter {
  readonly targetMemoryVersion?: string | undefined;
  readonly taskId?: string | undefined;
  readonly limit?: number | undefined;
}
