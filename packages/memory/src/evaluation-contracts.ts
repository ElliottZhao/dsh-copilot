/** Public contracts for the evaluation shadow line (GoalSpec -> progress -> steps -> trajectory/strategy). */
import type { MemoryScope, MemoryScopeInput } from './contracts.ts';

export const GOAL_AUTHORITIES = ['user_explicit', 'verifier_derived', 'inferred'] as const;
export type GoalAuthority = (typeof GOAL_AUTHORITIES)[number];

export const GOAL_SPEC_STATUSES = ['proposed', 'active', 'replaced'] as const;
export type GoalSpecStatus = (typeof GOAL_SPEC_STATUSES)[number];

export type GoalSpecActor = 'user' | 'host' | 'agent' | 'system';

export const GOAL_CRITERION_KINDS = ['command_exit', 'test_pass', 'file_state', 'assertion', 'rubric'] as const;
export type GoalCriterionKind = (typeof GOAL_CRITERION_KINDS)[number];

export type CriterionSeverity = 'minor' | 'required' | 'safety';

export interface GoalCriterion {
  readonly id: string;
  readonly weight: number;
  readonly kind: GoalCriterionKind;
  /** Stable check identifier, command template id, file path, assertion id or rubric id. */
  readonly check: string;
  readonly expected?: string | number | boolean | undefined;
  readonly required?: boolean | undefined;
  readonly severity?: CriterionSeverity | undefined;
  readonly safety?: boolean | undefined;
  readonly description?: string | undefined;
  /** Snapshot/version of the checker used at goal start; changed checkers never replace the snapshot. */
  readonly checkerVersion?: string | undefined;
  /** Snapshot of the test/threshold/checker definition captured at goal start. */
  readonly testSnapshot?: string | undefined;
  readonly threshold?: number | undefined;
  readonly rubricVersion?: string | undefined;
}

export interface GoalHypothesis {
  readonly id: string;
  readonly prior: number;
  readonly criterionId: string;
  readonly predictedPass: boolean;
  readonly likelihoodMatch?: number | undefined;
  readonly likelihoodMismatch?: number | undefined;
}

export interface GoalUtilityPreregistration {
  readonly lambdaCost: number;
  readonly lambdaHarm: number;
  readonly costBudgetTokens: number;
  readonly harmUnit?: string | undefined;
  readonly compensable: boolean;
}

export interface GoalEvaluationPlan {
  /** Family-wise error budget for sequential step tests (default 0.05). */
  readonly alphaFamily?: number | undefined;
  /** Explicit pre-registered alpha schedule (1-based step ordinal -> alpha); overrides alphaFamily halving. */
  readonly alphaSchedule?: readonly number[] | undefined;
  readonly epsilonFloor?: number | undefined;
  readonly stalledCoverageThreshold?: number | undefined;
  /** Primary outcome endpoint; default verified_success (binary executable success). */
  readonly primaryOutcome?: 'verified_success' | undefined;
  readonly utility?: GoalUtilityPreregistration | undefined;
  /** Pre-registered horizon k for look-ahead claims; absent means only per-step evidence is reported. */
  readonly horizon?: number | undefined;
  /** Pre-registered hypothesis set for information gain; absent means informationGain is unknown. */
  readonly hypotheses?: readonly GoalHypothesis[] | undefined;
  /** Optional pre-registered baseline criterion scores used for progressRatio. */
  readonly initialObservations?: readonly CriterionObservation[] | undefined;
  readonly assessorVersion?: string | undefined;
  readonly rubricVersion?: string | undefined;
}

export interface GoalSpecInput {
  readonly taskId: string;
  readonly taskTreeId?: string | undefined;
  readonly scope?: MemoryScopeInput | undefined;
  readonly statement: string;
  readonly criteria?: readonly GoalCriterion[] | undefined;
  readonly constraints?: readonly string[] | undefined;
  readonly sourceRefs?: readonly string[] | undefined;
  readonly goalAuthority: GoalAuthority;
  /** Explicit marker; inferred authorities are always inferred regardless of this flag. */
  readonly inferred?: boolean | undefined;
  readonly inferredFields?: readonly string[] | undefined;
  readonly status?: GoalSpecStatus | undefined;
  readonly actor?: GoalSpecActor | undefined;
  readonly checkerVersion?: string | undefined;
  readonly plan?: GoalEvaluationPlan | undefined;
  readonly effectiveFromSeq?: number | undefined;
}

export interface GoalSpec {
  readonly id: string;
  readonly taskId: string;
  readonly taskTreeId: string | null;
  readonly scope: MemoryScope;
  readonly version: number;
  readonly statement: string;
  readonly criteria: readonly GoalCriterion[];
  readonly constraints: readonly string[];
  readonly sourceRefs: readonly string[];
  readonly goalAuthority: GoalAuthority;
  readonly inferred: boolean;
  readonly inferredFields: readonly string[];
  readonly status: GoalSpecStatus;
  readonly checkerVersion: string;
  readonly plan: GoalEvaluationPlan;
  readonly supersedesId: string | null;
  readonly effectiveFromSeq: number | null;
  readonly hardGateEligible: boolean;
  readonly createdAt: string;
}

export const CRITERION_OBSERVATION_STATUSES = ['pass', 'fail', 'unknown'] as const;
export type CriterionObservationStatus = (typeof CRITERION_OBSERVATION_STATUSES)[number];

export interface CriterionReplicate {
  readonly status?: CriterionObservationStatus | undefined;
  readonly score?: number | undefined;
  readonly low?: number | undefined;
  readonly high?: number | undefined;
  readonly measured?: boolean | undefined;
}

export interface CriterionObservation {
  readonly id: string;
  readonly status?: CriterionObservationStatus | undefined;
  readonly score?: number | undefined;
  readonly low?: number | undefined;
  readonly high?: number | undefined;
  readonly measured?: boolean | undefined;
  /** Same-assessor/rubric repeated measurements for paired SE estimation. */
  readonly replicates?: readonly (number | CriterionReplicate)[] | undefined;
  readonly evidenceRefs?: readonly string[] | undefined;
  readonly method?: string | undefined;
  readonly assessorVersion?: string | undefined;
  readonly rubricVersion?: string | undefined;
  readonly checkerVersion?: string | undefined;
  readonly confidence?: number | null | undefined;
}

export interface CriterionInterval {
  readonly low: number;
  readonly high: number;
  readonly measured: boolean;
}

export interface CriterionScore extends CriterionInterval {
  readonly id: string;
  readonly passed: boolean | null;
  readonly status: 'pass' | 'fail' | 'unknown' | 'measured';
  readonly evidenceRefs: readonly string[];
  readonly method?: string | undefined;
  readonly replicates?: readonly number[] | undefined;
}

export interface ProgressState {
  readonly id: string;
  readonly batchId: string;
  readonly taskId: string;
  readonly goalSpecId: string | null;
  readonly goalSpecVersion: number | null;
  readonly sessionId: string | null;
  readonly turn: number | null;
  readonly stepOrdinal: number;
  readonly kind: 'initial' | 'after_step' | 'terminal';
  readonly atSeq: number | null;
  readonly pLow: number | null;
  readonly pHigh: number | null;
  readonly coverage: number;
  readonly point: number | null;
  readonly status: 'known' | 'partial' | 'unknown';
  readonly criterionScores: readonly CriterionScore[];
  readonly evidenceRefs: readonly string[];
  readonly sourceHash: string | null;
  readonly assessorVersion: string;
  readonly rubricVersion: string;
  readonly checkerVersion: string | null;
  readonly method: string;
  readonly createdAt: string;
}

export type StepClosure = 'tool_result' | 'assistant_final' | 'turn_end' | 'interrupted' | 'unknown';
export type StepDirection = 'advanced' | 'regressed' | 'stalled' | 'unknown';

export interface RequiredRegressionFlag {
  readonly present: boolean;
  readonly required: readonly string[];
  readonly severity?: 'required' | undefined;
}

export interface RegressionEntry {
  readonly criterionId: string;
  readonly severity: CriterionSeverity;
  readonly beforePassed: boolean;
  readonly afterPassed: boolean;
  readonly evidenceRefs: readonly string[];
}

export interface RegressionDetails {
  readonly required: readonly string[];
  readonly safety: readonly string[];
  readonly minor: readonly string[];
  readonly entries: readonly RegressionEntry[];
  readonly gateVetoed: boolean;
}

export interface StepAssessment {
  readonly id: string;
  readonly batchId: string;
  readonly taskId: string;
  readonly goalSpecId: string | null;
  readonly goalSpecVersion: number | null;
  readonly sessionId: string | null;
  readonly turn: number;
  readonly stepOrdinal: number;
  readonly firstSeq: number;
  readonly lastSeq: number;
  readonly closure: StepClosure;
  readonly sourceHash: string;
  readonly beforeStateId: string | null;
  readonly afterStateId: string | null;
  readonly deltaLow: number | null;
  readonly deltaHigh: number | null;
  readonly direction: StepDirection;
  readonly epsilon: number | null;
  readonly sePair: number | null;
  readonly sePairN: number | null;
  readonly alpha: number | null;
  readonly coverage: number;
  readonly beforeCoverage: number;
  readonly afterCoverage: number;
  readonly requiredRegression: RequiredRegressionFlag;
  readonly regression: RegressionDetails;
  readonly infoGain: number | null;
  readonly infoGainMethod: string | null;
  readonly horizon: number | null;
  readonly method: string;
  readonly confidence: number | null;
  readonly predictedDelta: number | null;
  readonly surprise: number | null;
  readonly methodChange: boolean;
  readonly tamperFlag: boolean;
  readonly tamperedArtifacts: readonly string[];
  readonly evaluationBasis: 'original-snapshot' | 'live';
  readonly included: boolean;
  readonly evidenceRefs: readonly string[];
  readonly cost: { readonly tokens: number | null; readonly latencyMs: number | null } | null;
  readonly assessorVersion: string;
  readonly rubricVersion: string;
  readonly checkerVersion: string | null;
  readonly createdAt: string;
  readonly idempotencyKey: string;
}

export const TASK_OUTCOME_CLASSES = [
  'verified_success', 'completed_unverified', 'failed', 'cancelled', 'corrected', 'timeout',
] as const;
export type TaskOutcomeClass = (typeof TASK_OUTCOME_CLASSES)[number];

export interface TaskOutcome {
  readonly id: string;
  readonly batchId: string;
  readonly taskId: string;
  readonly sessionId: string | null;
  readonly turn: number | null;
  readonly outcomeClass: TaskOutcomeClass;
  readonly stopReason: string | null;
  readonly verificationRunIds: readonly string[];
  readonly summary: string | null;
  readonly endedAt: string | null;
  readonly scope: MemoryScope;
  readonly createdAt: string;
}

export interface TokenUsage {
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly totalTokens: number | null;
  readonly source: string | null;
}

export interface HarmObservation {
  readonly present: boolean;
  readonly observed: number | null;
  readonly irreversible: boolean;
  readonly refs: readonly string[];
}

export interface OutcomeVector {
  readonly Y_T: number | null;
  readonly C: number | null;
  readonly H: number | null;
  readonly costNorm: number | null;
  readonly tokens: TokenUsage;
  readonly harm: HarmObservation;
  readonly compensable: boolean | null;
  readonly harmUnit: string | null;
}

export interface CriterionMet {
  readonly id: string;
  readonly status: 'met' | 'unmet' | 'unknown';
  readonly passed: boolean | null;
  readonly low: number;
  readonly high: number;
  readonly covered: boolean;
  readonly required: boolean;
  readonly weight: number;
  readonly evidenceRefs: readonly string[];
}

export interface HardGateSummary {
  readonly eligible: boolean;
  readonly passed: boolean | null;
  readonly vetoed: boolean;
  readonly reasons: readonly string[];
}

export interface TrajectoryAssessment {
  readonly id: string;
  readonly batchId: string;
  readonly taskId: string;
  readonly goalSpecId: string | null;
  readonly goalSpecVersion: number | null;
  readonly sessionId: string | null;
  readonly turn: number;
  readonly endSeq: number | null;
  readonly terminalOutcome: string;
  readonly outcomeClass: TaskOutcomeClass;
  readonly criteriaMet: readonly CriterionMet[];
  readonly progressRatio: number | null;
  readonly progressRatioReason: string | null;
  readonly utility: number | null;
  readonly outcomeVector: OutcomeVector;
  readonly tokens: TokenUsage;
  readonly harm: HarmObservation;
  readonly safetyVeto: boolean;
  readonly hardGate: HardGateSummary;
  readonly steps: number;
  readonly validSteps: number;
  readonly wallMs: number | null;
  readonly method: string;
  readonly status: 'complete' | 'partial' | 'unknown';
  readonly assessorVersion: string;
  readonly rubricVersion: string;
  readonly checkerVersion: string | null;
  readonly sourceHash: string;
  readonly evidenceRefs: readonly string[];
  readonly idempotencyKey: string;
  readonly createdAt: string;
}

export interface EvaluationRun {
  readonly id: string;
  readonly jobId: string | null;
  readonly batchId: string | null;
  readonly taskId: string | null;
  readonly sessionId: string | null;
  readonly turn: number | null;
  readonly kind: string;
  readonly attempt: number;
  readonly inputHash: string | null;
  readonly promptVersion: string | null;
  readonly rubricVersion: string | null;
  readonly model: string | null;
  readonly provider: string | null;
  readonly usage: TokenUsage;
  readonly status: EvaluationRunStatus;
  readonly outcome: string | null;
  readonly errorCode: string | null;
  readonly latencyMs: number | null;
  readonly scope: MemoryScope;
  readonly createdAt: string;
}

export const EVALUATION_RUN_STATUSES = [
  'scheduled', 'attempted', 'completed', 'failed', 'timeout', 'excluded', 'budget-skipped', 'skipped', 'degraded',
] as const;
export type EvaluationRunStatus = (typeof EVALUATION_RUN_STATUSES)[number];

export const EVAL_JOB_STATUSES = [
  'pending', 'leased', 'completed', 'failed', 'timeout', 'budget-skipped',
] as const;
export type EvalJobStatus = (typeof EVAL_JOB_STATUSES)[number];

export interface EvalJobInput {
  readonly jobKey?: string | undefined;
  readonly kind: string;
  readonly taskId?: string | undefined;
  readonly sessionId?: string | undefined;
  readonly turn?: number | undefined;
  readonly priority?: number | undefined;
  readonly payload?: Readonly<Record<string, unknown>> | undefined;
  readonly maxAttempts?: number | undefined;
  readonly budgetTokens?: number | undefined;
  readonly nextAttemptAt?: string | undefined;
}

export interface EvalJob {
  readonly id: string;
  readonly jobKey: string;
  readonly kind: string;
  readonly taskId: string | null;
  readonly sessionId: string | null;
  readonly turn: number | null;
  readonly priority: number;
  readonly inputHash: string | null;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly status: EvalJobStatus;
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly nextAttemptAt: string | null;
  readonly leaseUntil: string | null;
  readonly budgetTokens: number | null;
  readonly usedTokens: number;
  readonly estimatedTokens: number | null;
  readonly errorCode: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface EvalJobFilter {
  readonly taskId?: string | undefined;
  readonly sessionId?: string | undefined;
  readonly kind?: string | undefined;
  readonly status?: EvalJobStatus | readonly EvalJobStatus[] | undefined;
  readonly limit?: number | undefined;
}

export interface ClaimEvalJobOptions {
  readonly now?: Date | undefined;
  readonly leaseMs?: number | undefined;
  readonly kind?: string | undefined;
  readonly workerId?: string | undefined;
}

export interface RunEvalJobsOptions {
  readonly now?: Date | undefined;
  readonly maxJobs?: number | undefined;
  readonly leaseMs?: number | undefined;
  readonly timeoutMs?: number | undefined;
}

export interface RunEvalJobsReport {
  readonly processed: number;
  readonly completed: number;
  readonly failed: number;
  readonly timeout: number;
  readonly budgetSkipped: number;
  readonly retried: number;
  readonly skipped: number;
  readonly jobs: readonly EvalJob[];
}

export interface EvaluateTaskOptions {
  readonly sessionId?: string | undefined;
  readonly turn?: number | undefined;
  readonly endSeq?: number | undefined;
  readonly events?: readonly EvaluationEventLike[] | undefined;
  readonly assessorVersion?: string | undefined;
  readonly rubricVersion?: string | undefined;
  readonly goalSpecId?: string | undefined;
  readonly force?: boolean | undefined;
}

/** Structural subset of a raw Session event read by the independent evaluation reader. */
export interface EvaluationEventLike {
  readonly seq: number;
  readonly time?: number | undefined;
  readonly type: string;
  readonly data?: Readonly<Record<string, unknown>> | undefined;
  readonly surfaceOp?: unknown;
  readonly sourceEventSeqs?: readonly number[] | undefined;
}

export interface EvaluationBatch {
  readonly batchId: string;
  readonly taskId: string;
  readonly goalSpecId: string | null;
  readonly createdAt: string;
  readonly trajectory: TrajectoryAssessment;
  readonly outcome: TaskOutcome | null;
  readonly progressStates: readonly ProgressState[];
  readonly stepAssessments: readonly StepAssessment[];
  readonly strategyAssessments: readonly StrategyAssessment[];
  readonly runs: readonly EvaluationRun[];
}

export interface TaskEvaluation {
  readonly taskId: string;
  readonly goalSpec: GoalSpec | null;
  readonly goalSpecs: readonly GoalSpec[];
  readonly outcomeClass: TaskOutcomeClass | null;
  readonly outcome: TaskOutcome | null;
  readonly progressStates: readonly ProgressState[];
  readonly stepAssessments: readonly StepAssessment[];
  readonly trajectoryAssessment: TrajectoryAssessment | null;
  readonly trajectoryAssessments: readonly TrajectoryAssessment[];
  readonly strategyAssessments: readonly StrategyAssessment[];
  readonly evaluationRuns: readonly EvaluationRun[];
  readonly evalJobs: readonly EvalJob[];
  readonly batches: readonly EvaluationBatch[];
}

export const INFERENCE_COST_PURPOSES = [
  'extraction', 'consolidation', 'skill_draft', 'evaluation', 'reflection', 'decision_model', 'embedding', 'rerank', 'other',
] as const;
export type InferenceCostPurpose = (typeof INFERENCE_COST_PURPOSES)[number];
export type InferenceCostOutcome = 'success' | 'failure' | 'timeout' | 'skipped' | 'degraded';

export interface InferenceCostInput {
  readonly purpose: InferenceCostPurpose;
  readonly provider?: string | null | undefined;
  readonly model?: string | null | undefined;
  readonly inputTokens?: number | null | undefined;
  readonly outputTokens?: number | null | undefined;
  readonly totalTokens?: number | null | undefined;
  readonly latencyMs?: number | null | undefined;
  readonly outcome: InferenceCostOutcome;
  readonly errorCode?: string | null | undefined;
  readonly taskId?: string | null | undefined;
  readonly sessionId?: string | null | undefined;
  readonly turn?: number | null | undefined;
  readonly recallEventId?: string | null | undefined;
  readonly traceId?: string | null | undefined;
  readonly jobId?: string | null | undefined;
}

export interface InferenceCostRecord {
  readonly id: string;
  readonly purpose: InferenceCostPurpose;
  readonly provider: string | null;
  readonly model: string | null;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly totalTokens: number | null;
  readonly latencyMs: number | null;
  readonly outcome: InferenceCostOutcome;
  readonly errorCode: string | null;
  readonly taskId: string | null;
  readonly sessionId: string | null;
  readonly turn: number | null;
  readonly recallEventId: string | null;
  readonly traceId: string | null;
  readonly jobId: string | null;
  readonly scope: MemoryScope;
  readonly createdAt: string;
}

export interface InferenceCostFilter {
  readonly taskId?: string | undefined;
  readonly sessionId?: string | undefined;
  readonly purpose?: InferenceCostPurpose | undefined;
  readonly outcome?: InferenceCostOutcome | undefined;
  readonly jobId?: string | undefined;
  readonly traceId?: string | undefined;
  readonly limit?: number | undefined;
}

export interface InferenceCostBucket {
  readonly rows: number;
  readonly successes: number;
  readonly failures: number;
  readonly timeouts: number;
  readonly skipped: number;
  readonly degraded: number;
  readonly knownTokenRows: number;
  readonly unknownTokenRows: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
}

export interface InferenceCostSummary {
  readonly totalRows: number;
  readonly byPurpose: Readonly<Record<string, InferenceCostBucket>>;
  readonly byOutcome: Readonly<Record<string, InferenceCostBucket>>;
  /** Each inference_costs row belongs to exactly one purpose bucket; rows are never double counted. */
  readonly totalTokens: number;
  readonly unknownTokenRows: number;
  readonly unknownUsageRows: number;
  readonly knownTokenRows: number;
  readonly failedOrSkippedRows: number;
  readonly successRows: number;
  readonly failureRows: number;
  readonly timeoutRows: number;
  readonly skippedRows: number;
  readonly degradedRows: number;
  readonly sumByPurposeRows: number;
  readonly sumByPurposeTokens: number;
  readonly mutuallyExclusive: true;
}

export type StrategyEstimator = 'online-progress' | 'MC' | 'TD' | 'GAE' | 'PAV' | 'MemQ' | 'Shapley';
export type StrategyStatus = 'estimated' | 'observed' | 'unknown' | 'insufficient-sample' | 'invalid';

export interface StrategyCredibleInterval {
  readonly low: number;
  readonly high: number;
  readonly level: number;
}

export interface StrategyCalibration {
  readonly properScore: number | null;
  readonly method: string | null;
  readonly note: string;
}

export interface StrategyAssessment {
  readonly id: string;
  readonly batchId: string | null;
  readonly taskId: string;
  readonly planRef: string | null;
  readonly scope: 'local' | 'global';
  readonly estimator: StrategyEstimator;
  readonly baseline: string;
  readonly horizon: number | null;
  readonly n: number | null;
  readonly se: number | null;
  readonly ci: StrategyCredibleInterval | null;
  readonly identifiability: string;
  readonly status: StrategyStatus;
  readonly predicted: unknown;
  readonly observed: unknown;
  readonly utility: number | null;
  readonly strategyValue: number | null;
  readonly stateValue: number | null;
  readonly advantage: number | null;
  readonly calibration: StrategyCalibration | null;
  readonly method: string;
  readonly rationale: string | null;
  readonly causalClaim: boolean;
  readonly evidenceRefs: readonly string[];
  readonly createdAt: string;
}

export interface StrategyAssessmentRequest {
  readonly taskId: string;
  readonly batchId?: string | null | undefined;
  readonly planRef?: string | null | undefined;
  readonly scope?: 'local' | 'global' | undefined;
  readonly estimator: StrategyEstimator;
  readonly baseline?: string | undefined;
  readonly horizon?: number | null | undefined;
  readonly predicted?: unknown;
  readonly observed?: unknown;
  readonly evidenceRefs?: readonly string[] | undefined;
  /** Local-after-trajectory observations; not a strategy value on its own. */
  readonly utility?: number | null | undefined;
  readonly strategyValue?: number | null | undefined;
  readonly stateValue?: number | null | undefined;
  readonly calibration?: StrategyCalibration | null | undefined;
  readonly returns?: readonly number[] | undefined;
  readonly rewards?: readonly number[] | undefined;
  readonly gamma?: number | undefined;
  readonly lambda?: number | undefined;
  readonly critic?: {
    readonly reliable: boolean;
    readonly values?: readonly number[] | undefined;
    readonly proverValues?: readonly number[] | undefined;
    readonly deterministic?: boolean | undefined;
  } | undefined;
  readonly terminalValue?: number | undefined;
  readonly truncated?: boolean | undefined;
  readonly bootstrapValue?: number | null | undefined;
  readonly depths?: readonly number[] | undefined;
  readonly exposureRewards?: readonly number[] | undefined;
  readonly players?: readonly string[] | undefined;
  readonly coalitionValues?: Readonly<Record<string, number>> | undefined;
  readonly preregistered?: boolean | undefined;
  readonly offline?: boolean | undefined;
  readonly rationale?: string | undefined;
}

export interface EvaluationServiceEventReader {
  read(sessionId: string, turn: number, hints?: { readonly endSeq?: number | undefined; readonly firstLiveSeq?: number | undefined }): Promise<readonly EvaluationEventLike[] | undefined>;
}
