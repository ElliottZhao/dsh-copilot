/** Evaluation domain contracts (Spec #67 C-01 follow-up). Rust owns every scoring rule and SQL write. */
import type { ScopeRef } from './core.ts';
import type { JsonValue } from './json.ts';

export type GoalAuthority = 'user_explicit' | 'verifier_derived' | 'inferred';
export type GoalSpecStatus = 'proposed' | 'active' | 'replaced';
export type GoalSpecActor = 'user' | 'host' | 'agent' | 'system';
export type GoalCriterionKind = 'command_exit' | 'test_pass' | 'file_state' | 'assertion' | 'rubric';
export type CriterionSeverity = 'minor' | 'required' | 'safety';

export interface GoalCriterion {
  readonly id: string;
  readonly weight: number;
  readonly kind: GoalCriterionKind;
  readonly check: string;
  readonly expected?: JsonValue;
  readonly required?: boolean;
  readonly severity?: CriterionSeverity;
  readonly safety?: boolean;
  readonly description?: string;
  readonly checkerVersion?: string;
  readonly testSnapshot?: string;
  readonly threshold?: number;
  readonly rubricVersion?: string;
}

export interface GoalHypothesis {
  readonly id: string;
  readonly prior: number;
  readonly criterionId: string;
  readonly predictedPass: boolean;
  readonly likelihoodMatch?: number;
  readonly likelihoodMismatch?: number;
}

export interface GoalUtilityPreregistration {
  readonly lambdaCost: number;
  readonly lambdaHarm: number;
  readonly costBudgetTokens: number;
  readonly harmUnit?: string;
  readonly compensable: boolean;
}

export interface GoalEvaluationPlan {
  readonly alphaFamily?: number;
  readonly alphaSchedule?: readonly number[];
  readonly epsilonFloor?: number;
  readonly stalledCoverageThreshold?: number;
  readonly horizon?: number;
  readonly hypotheses?: readonly GoalHypothesis[];
  readonly initialObservations?: readonly CriterionObservation[];
  readonly assessorVersion?: string;
  readonly rubricVersion?: string;
  readonly utility?: GoalUtilityPreregistration;
}

export interface GoalSpecInput {
  readonly taskId: string;
  readonly taskTreeId?: string;
  readonly scope?: ScopeRef;
  readonly statement: string;
  readonly criteria?: readonly GoalCriterion[];
  readonly constraints?: readonly string[];
  readonly sourceRefs?: readonly string[];
  readonly goalAuthority: GoalAuthority;
  readonly inferred?: boolean;
  readonly inferredFields?: readonly string[];
  readonly status?: GoalSpecStatus;
  readonly actor?: GoalSpecActor;
  readonly checkerVersion?: string;
  readonly plan?: GoalEvaluationPlan;
  readonly effectiveFromSeq?: number;
}

export interface GoalSpec {
  readonly id: string;
  readonly taskId: string;
  readonly taskTreeId: string | null;
  readonly scope: ScopeRef;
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

export type CriterionObservationStatus = 'pass' | 'fail' | 'unknown';
export interface CriterionReplicateDetail {
  readonly status?: CriterionObservationStatus;
  readonly score?: number;
  readonly low?: number;
  readonly high?: number;
  readonly measured?: boolean;
}
export type CriterionReplicate = number | CriterionReplicateDetail;

export interface CriterionObservation {
  readonly id: string;
  readonly status?: CriterionObservationStatus;
  readonly score?: number;
  readonly low?: number;
  readonly high?: number;
  readonly measured?: boolean;
  readonly replicates?: readonly CriterionReplicate[];
  readonly evidenceRefs?: readonly string[];
  readonly method?: string;
  readonly assessorVersion?: string;
  readonly rubricVersion?: string;
  readonly checkerVersion?: string;
  readonly confidence?: number;
}

export type CriterionScoreStatus = 'pass' | 'fail' | 'unknown' | 'measured';
export interface CriterionScore {
  readonly id: string;
  readonly low: number;
  readonly high: number;
  readonly measured: boolean;
  readonly passed: boolean | null;
  readonly status: CriterionScoreStatus;
  readonly evidenceRefs: readonly string[];
  readonly method: string | null;
  readonly replicates: readonly number[] | null;
}

export type ProgressKind = 'initial' | 'after_step' | 'terminal';
export type ProgressStatus = 'known' | 'partial' | 'unknown';

export interface ProgressState {
  readonly id: string;
  readonly batchId: string;
  readonly taskId: string;
  readonly goalSpecId: string | null;
  readonly goalSpecVersion: number | null;
  readonly sessionId: string | null;
  readonly turn: number | null;
  readonly stepOrdinal: number;
  readonly kind: ProgressKind;
  readonly atSeq: number | null;
  readonly pLow: number | null;
  readonly pHigh: number | null;
  readonly coverage: number;
  readonly point: number | null;
  readonly status: ProgressStatus;
  readonly criterionScores: readonly CriterionScore[];
  readonly evidenceRefs: readonly string[];
  readonly sourceHash: string | null;
  readonly assessorVersion: string;
  readonly rubricVersion: string;
  readonly checkerVersion: string | null;
  readonly method: string;
  readonly createdAt: string;
}

export type TaskOutcomeClass = 'verified_success' | 'completed_unverified' | 'failed' | 'cancelled' | 'corrected' | 'timeout';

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
  readonly scope: ScopeRef;
  readonly createdAt: string;
}

export interface TokenUsage {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly totalTokens?: number;
  readonly source?: string;
}
export interface HarmObservation {
  readonly present?: boolean;
  readonly observed?: number;
  readonly irreversible?: boolean;
  readonly refs?: readonly string[];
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
export type CriterionMetStatus = 'met' | 'unmet' | 'unknown';
export interface CriterionMet {
  readonly id: string;
  readonly status: CriterionMetStatus;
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
export type TrajectoryStatus = 'complete' | 'partial' | 'unknown';

export interface TrajectoryAssessment {
  readonly id: string;
  readonly batchId: string;
  readonly taskId: string;
  readonly goalSpecId: string | null;
  readonly goalSpecVersion: number | null;
  readonly sessionId: string | null;
  readonly turn: number | null;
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
  readonly status: TrajectoryStatus;
  readonly assessorVersion: string;
  readonly rubricVersion: string;
  readonly checkerVersion: string | null;
  readonly sourceHash: string;
  readonly evidenceRefs: readonly string[];
  readonly idempotencyKey: string;
  readonly createdAt: string;
}

export type EvaluationRunStatus = 'scheduled' | 'attempted' | 'completed' | 'failed' | 'timeout' | 'excluded' | 'budget-skipped' | 'skipped' | 'degraded';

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
  readonly scope: ScopeRef;
  readonly createdAt: string;
}

export type EvalJobStatus = 'pending' | 'leased' | 'completed' | 'failed' | 'timeout' | 'budget-skipped';

export interface EvalJobInput {
  readonly jobKey?: string;
  readonly kind: string;
  readonly taskId?: string;
  readonly sessionId?: string;
  readonly turn?: number;
  readonly priority?: number;
  readonly payload?: Readonly<Record<string, JsonValue>>;
  readonly maxAttempts?: number;
  readonly budgetTokens?: number;
  readonly nextAttemptAt?: string;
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
  readonly payload: JsonValue;
  readonly status: EvalJobStatus;
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly nextAttemptAt: string | null;
  readonly leaseUntil: string | null;
  /** Owner that received the current lease; null when never claimed or the lease was reset. */
  readonly leaseOwner: string | null;
  /** Fencing token returned by claim-eval-job; required back on complete/fail, null when no lease is held. */
  readonly leaseToken: string | null;
  readonly budgetTokens: number | null;
  readonly usedTokens: number;
  readonly estimatedTokens: number | null;
  readonly errorCode: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}
export interface EvalJobFilter {
  readonly taskId?: string;
  readonly sessionId?: string;
  readonly kind?: string;
  readonly status?: readonly EvalJobStatus[];
  readonly limit?: number;
}
export interface EvalJobRunReport {
  readonly processed: number;
  readonly completed: number;
  readonly failed: number;
  readonly timeout: number;
  readonly budgetSkipped: number;
  readonly retried: number;
  readonly skipped: number;
  readonly jobs: readonly EvalJob[];
}

export type InferenceCostPurpose = 'extraction' | 'consolidation' | 'skill_draft' | 'evaluation' | 'reflection' | 'decision_model' | 'embedding' | 'rerank' | 'other';
export type InferenceCostOutcome = 'success' | 'failure' | 'timeout' | 'skipped' | 'degraded';

export interface InferenceCostInput {
  readonly purpose: InferenceCostPurpose;
  readonly provider?: string;
  readonly model?: string;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly totalTokens?: number;
  readonly latencyMs?: number;
  readonly outcome: InferenceCostOutcome;
  readonly errorCode?: string;
  readonly taskId?: string;
  readonly sessionId?: string;
  readonly turn?: number;
  readonly recallEventId?: string;
  readonly traceId?: string;
  readonly jobId?: string;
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
  readonly scope: ScopeRef;
  readonly createdAt: string;
}
export interface InferenceCostFilter {
  readonly taskId?: string;
  readonly sessionId?: string;
  readonly purpose?: InferenceCostPurpose;
  readonly outcome?: InferenceCostOutcome;
  readonly jobId?: string;
  readonly traceId?: string;
  readonly limit?: number;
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
export type StrategyScope = 'local' | 'global';
export interface StrategyCredibleInterval { readonly low: number; readonly high: number; readonly level: number }
export interface StrategyCalibration { readonly properScore: number | null; readonly method: string | null; readonly note: string }
export interface StrategyAssessment {
  readonly id: string;
  readonly batchId: string | null;
  readonly taskId: string;
  readonly planRef: string | null;
  readonly scope: StrategyScope;
  readonly estimator: StrategyEstimator;
  readonly baseline: string;
  readonly horizon: number | null;
  readonly n: number | null;
  readonly se: number | null;
  readonly ci: StrategyCredibleInterval | null;
  readonly identifiability: string;
  readonly status: StrategyStatus;
  readonly predicted: JsonValue;
  readonly observed: JsonValue;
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
export interface StrategyCritic {
  readonly reliable: boolean;
  readonly values?: readonly number[];
  readonly proverValues?: readonly number[];
  readonly deterministic?: boolean;
}
export interface StrategyAssessmentInput {
  readonly taskId: string;
  readonly batchId?: string;
  readonly planRef?: string;
  readonly scope?: StrategyScope;
  readonly estimator: StrategyEstimator;
  readonly baseline?: string;
  readonly horizon?: number;
  readonly predicted?: JsonValue;
  readonly observed?: JsonValue;
  readonly evidenceRefs?: readonly string[];
  readonly utility?: number;
  readonly strategyValue?: number;
  readonly stateValue?: number;
  readonly calibration?: StrategyCalibration;
  readonly returns?: readonly number[];
  readonly rewards?: readonly number[];
  readonly gamma?: number;
  readonly lambda?: number;
  readonly critic?: StrategyCritic;
  readonly terminalValue?: number;
  readonly truncated?: boolean;
  readonly bootstrapValue?: number;
  readonly depths?: readonly number[];
  readonly exposureRewards?: readonly number[];
  readonly players?: readonly string[];
  readonly coalitionValues?: Readonly<Record<string, number>>;
  readonly preregistered?: boolean;
  readonly offline?: boolean;
  readonly rationale?: string;
}

export interface ProgressInput {
  readonly taskId: string;
  readonly goalSpecId?: string;
  readonly batchId?: string;
  readonly sessionId?: string;
  readonly turn?: number;
  readonly stepOrdinal?: number;
  readonly kind?: ProgressKind;
  readonly atSeq?: number;
  readonly observations?: readonly CriterionObservation[];
  readonly evidenceRefs?: readonly string[];
  readonly sourceHash?: string;
  readonly assessorVersion?: string;
  readonly rubricVersion?: string;
  readonly method?: string;
}

export interface EvaluateTaskInput {
  readonly taskId: string;
  readonly goalSpecId?: string;
  readonly batchId?: string;
  readonly sessionId?: string;
  readonly turn?: number;
  readonly terminalOutcome?: string;
  readonly outcomeClass: TaskOutcomeClass;
  readonly stopReason?: string;
  readonly endedAt?: string;
  readonly endSeq?: number;
  readonly observations?: readonly CriterionObservation[];
  readonly tokens?: TokenUsage;
  readonly harm?: HarmObservation;
  readonly wallMs?: number;
  readonly assessorVersion?: string;
  readonly rubricVersion?: string;
  readonly force?: boolean;
}
export interface EvaluateTaskResult {
  readonly batchId: string;
  readonly created: boolean;
  readonly trajectory: TrajectoryAssessment;
  readonly outcome: TaskOutcome;
  readonly progressState: ProgressState | null;
  readonly strategyAssessment: StrategyAssessment | null;
  readonly evaluationRun: EvaluationRun | null;
}
export interface EvaluationRunFilter { readonly taskId?: string; readonly jobId?: string; readonly batchId?: string; readonly limit?: number }
export interface TaskEvaluation {
  readonly taskId: string;
  readonly goalSpec: GoalSpec | null;
  readonly goalSpecs: readonly GoalSpec[];
  readonly outcomeClass: TaskOutcomeClass | null;
  readonly outcome: TaskOutcome | null;
  readonly progressStates: readonly ProgressState[];
  readonly trajectoryAssessment: TrajectoryAssessment | null;
  readonly trajectoryAssessments: readonly TrajectoryAssessment[];
  readonly strategyAssessments: readonly StrategyAssessment[];
  readonly evaluationRuns: readonly EvaluationRun[];
  readonly evalJobs: readonly EvalJob[];
}


export interface StepAssessmentInput {
  readonly id?: string;
  readonly batchId: string;
  readonly taskId: string;
  readonly goalSpecId?: string;
  readonly goalSpecVersion?: number;
  readonly sessionId?: string;
  readonly turn?: number;
  readonly stepOrdinal: number;
  readonly firstSeq: number;
  readonly lastSeq: number;
  readonly closure: string;
  readonly sourceHash: string;
  readonly beforeStateId?: string;
  readonly afterStateId?: string;
  readonly deltaLow?: number | null;
  readonly deltaHigh?: number | null;
  readonly direction: string;
  readonly epsilon?: number | null;
  readonly sePair?: number | null;
  readonly sePairN?: number | null;
  readonly alpha?: number | null;
  readonly coverage: number;
  readonly beforeCoverage: number;
  readonly afterCoverage: number;
  readonly requiredRegression?: JsonValue;
  readonly regression?: JsonValue;
  readonly infoGain?: number | null;
  readonly infoGainMethod?: string;
  readonly horizon?: number | null;
  readonly method: string;
  readonly confidence?: number | null;
  readonly predictedDelta?: number | null;
  readonly surprise?: number | null;
  readonly methodChange?: boolean;
  readonly tamperFlag?: boolean;
  readonly tamperedArtifacts?: readonly string[];
  readonly evaluationBasis?: string;
  readonly included?: boolean;
  readonly evidenceRefs?: readonly string[];
  readonly cost?: JsonValue;
  readonly assessorVersion: string;
  readonly rubricVersion: string;
  readonly checkerVersion?: string | null;
  readonly idempotencyKey?: string;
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
  readonly closure: string;
  readonly sourceHash: string;
  readonly beforeStateId: string | null;
  readonly afterStateId: string | null;
  readonly deltaLow: number | null;
  readonly deltaHigh: number | null;
  readonly direction: string;
  readonly epsilon: number | null;
  readonly sePair: number | null;
  readonly sePairN: number | null;
  readonly alpha: number | null;
  readonly coverage: number;
  readonly beforeCoverage: number;
  readonly afterCoverage: number;
  readonly requiredRegression: JsonValue;
  readonly regression: JsonValue;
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
  readonly evaluationBasis: string;
  readonly included: boolean;
  readonly evidenceRefs: readonly string[];
  readonly cost: JsonValue | null;
  readonly assessorVersion: string;
  readonly rubricVersion: string;
  readonly checkerVersion: string | null;
  readonly createdAt: string;
  readonly idempotencyKey: string;
}

export type MemoryEvaluationRequest =
  | { readonly action: 'create-goal-spec'; readonly input: GoalSpecInput }
  | { readonly action: 'activate-goal-spec'; readonly id: string }
  | { readonly action: 'get-goal-spec'; readonly id: string }
  | { readonly action: 'list-goal-specs'; readonly taskId?: string }
  | { readonly action: 'record-progress'; readonly input: ProgressInput }
  | { readonly action: 'list-progress'; readonly taskId?: string; readonly batchId?: string; readonly limit?: number }
  | { readonly action: 'evaluate-task'; readonly input: EvaluateTaskInput }
  | { readonly action: 'get-task-evaluation'; readonly taskId: string }
  | { readonly action: 'list-evaluation-runs'; readonly filter?: EvaluationRunFilter }
  | { readonly action: 'enqueue-eval-job'; readonly input: EvalJobInput }
  | { readonly action: 'get-eval-job'; readonly idOrKey: string }
  | { readonly action: 'list-eval-jobs'; readonly filter?: EvalJobFilter }
  | { readonly action: 'claim-eval-job'; readonly workerId: string; readonly leaseMs?: number; readonly kind?: string }
  | { readonly action: 'complete-eval-job'; readonly id: string; readonly workerId: string; readonly leaseToken: string; readonly result?: JsonValue }
  | { readonly action: 'fail-eval-job'; readonly id: string; readonly workerId: string; readonly leaseToken: string; readonly errorCode: string; readonly retryable?: boolean; readonly retryAfterMs?: number }
  | { readonly action: 'recover-eval-jobs' }
  | { readonly action: 'run-eval-jobs'; readonly workerId: string; readonly maxJobs?: number; readonly leaseMs?: number; readonly kind?: string }
  | { readonly action: 'record-inference-cost'; readonly input: InferenceCostInput }
  | { readonly action: 'list-inference-costs'; readonly filter?: InferenceCostFilter }
  | { readonly action: 'inference-cost-summary'; readonly filter?: InferenceCostFilter }
  | { readonly action: 'record-strategy-assessment'; readonly input: StrategyAssessmentInput }
  | { readonly action: 'list-strategy-assessments'; readonly taskId?: string; readonly limit?: number }
  | { readonly action: 'record-step-assessment'; readonly input: StepAssessmentInput }
  | { readonly action: 'list-step-assessments'; readonly taskId: string; readonly batchId?: string; readonly limit?: number };

export interface MemoryEvaluationResult {
  readonly goalSpec?: GoalSpec;
  readonly goalSpecs?: readonly GoalSpec[];
  readonly progressState?: ProgressState;
  readonly progressStates?: readonly ProgressState[];
  readonly trajectory?: TrajectoryAssessment;
  readonly outcome?: TaskOutcome;
  readonly strategy?: StrategyAssessment;
  readonly strategies?: readonly StrategyAssessment[];
  readonly evaluationRun?: EvaluationRun;
  readonly evaluationRuns?: readonly EvaluationRun[];
  readonly evaluation?: TaskEvaluation;
  readonly job?: EvalJob;
  readonly jobs?: readonly EvalJob[];
  readonly runReport?: EvalJobRunReport;
  readonly cost?: InferenceCostRecord;
  readonly costs?: readonly InferenceCostRecord[];
  readonly costSummary?: InferenceCostSummary;
  readonly recovered?: number;
  readonly evaluate?: EvaluateTaskResult;
  readonly stepAssessment?: StepAssessment;
  readonly stepAssessments?: readonly StepAssessment[];
}


export interface EvaluatorModelRequest {
  readonly taskId: string;
  readonly goalSpecId?: string;
  readonly goalSpecVersion?: number;
  readonly criteria: readonly GoalCriterion[];
  readonly observations: readonly CriterionObservation[];
  readonly statement?: string;
}
export interface EvaluatorModelResult {
  readonly observations: readonly CriterionObservation[];
  readonly model?: string;
  readonly provider?: string;
  readonly usage?: TokenUsage;
  readonly rationale?: string;
}

export interface MemoryEvaluationModule {
  evaluation(input: MemoryEvaluationRequest, ctx: import('./core.ts').CallCtx): Promise<MemoryEvaluationResult>;
}
