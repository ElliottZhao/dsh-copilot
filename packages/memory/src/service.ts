/** MemoryService public contract: scoped evidence/commitments, review, skills and runtime status. */
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import {
  MemoryError,
  type CommitmentProposal,
  type MemoryCaller,
  type ContextMemoryRecord,
  type MemoryRecordAdmissionInput,
  type MemoryRecordAdmissionResult,
  type MemoryRecordListOptions,
  type MemoryRecordMergeInput,
  type MemoryRecordPrivacyAuditEntry,
  type MemoryRecordPrivacyAuditOptions,
  type MemoryRecordReadOptions,
  type MemoryRecordRevisionInput,
  type MemoryRecordDeletionResult,
  type MemoryUnitView,
  type TaskState,
  type TaskStateListOptions,
  type MemoryEmbeddingProvider,
  type MemoryAuditEntry,
  type MemoryCorrectionInput,
  type MemoryDeletionAuditEntry,
  type MemoryDeletionResult,
  type MemoryEnvelope,
  type MemoryEnvelopeForgetResult,
  type MemoryEnvelopeIngestResult,
  type MemoryEnvelopeInput,
  type MemoryEnvelopeListOptions,
  type MemoryEnvelopeStaleResult,
  type MemoryConsolidationArtifact,
  type MemoryConsolidationInputRef,
  type MemoryEvidenceRef,
  type MemoryExportCopy,
  type MemoryExportCopySummary,
  type MemoryExportPayload,
  type MemoryImportResult,
  type MemoryKind,
  type MemoryConflictAdjudication,
  type MemoryMutationResult,
  type MemoryOwnerSearchQuery,
  type MemoryRecord,
  type MemoryReviewQuery,
  type MemoryRelation,
  type MemoryRelationInput,
  type MemoryRetrievalStatus,
  type MemoryRetentionReport,
  type MemorySensitivity,
  type MemoryScope,
  type MemoryScopeFilter,
  type MemoryScopeInput,
  type MemorySearchQuery,
  type MemorySearchResult,
  type MemorySkillAuditEntry,
  type MemorySkillConfirmOptions,
  type MemorySkillDraftInput,
  type MemorySkillRecord,
  type MemorySkillScopeType,
  type MemorySkillSummary,
  type MemorySkillUpdateInput,
  type MemoryStatusInfo,
  type MemoryStorageMaintenanceReport,
  type MemorySubagentRun,
  type ExternalInferenceEvent,
  type ExternalInferenceStatus,
  type MemoryExternalRerankStatus,
  type MemoryRerankProvider,
  type TaskExperienceCallerSearchOptions,
  type TaskExperiencePromotionInput,
  type TaskExperiencePromotionResult,
  type TaskExperienceRecord,
  type TaskExperienceRecordInput,
  type TaskExperienceSearchResult,
  type MemoryExternalEmbeddingStatus,
  type MemoryVectorEntry,
  type RememberInput,
  type RememberResult,
  type ResolvedMemoryConfig,
  type RetrievalConsistencyReport,
  type RetrievalRebuildReport,
  type MemoryDecisionModelStatus,
} from './contracts.ts';
import type {
  CommitmentRow,
  ConsolidationArtifactRow,
  EvidenceRow,
  MemoryLedger,
} from './ledger.ts';
import { CURRENT_SCHEMA_VERSION, WAL_AUTOCHECKPOINT_PAGES } from './ledger.ts';
import { registerMemoryServiceLedger } from './internal-bridge.ts';
import { SKILL_PROVIDER_NAME } from './skill-files.ts';

import { ExternalInferenceMonitor } from './external-inference.ts';
import type { BackgroundLlmRuntime } from './background-llm.ts';
import { MAX_CONSOLIDATION_ARTIFACTS } from './ledger.ts';
import {
  getPredicatePolicy,
  listPredicatePolicies,
  listPredicatePolicyVersions,
} from './policy.ts';
import type { PredicatePolicy } from './contracts.ts';
import { RetrievalIndex } from './retrieval.ts';
import {
  claimKeyForContent,
} from './conflicts.ts';

import {
  applyConfirm,
  applyReject,
  applyTerminalTransition,
  archive,
  confirm,
  correct,
  getAudit,
  getEvidence,
  listConflictAdjudications,
  listConflictAdjudicationsForOwnerConsole,
  proposeCommitment,
  reject,
  rememberCandidate,
  retract,
} from './memory-governance.ts';
import {
  getTaskExperienceForCaller,
  hasTaskExperience,
  promoteTaskExperience,
  recordTaskExperience,
  searchTaskExperiencesForCaller,
  toTaskExperienceRecord,
} from './memory-task-experience-service.ts';
import {
  get,
  getExternalEmbeddingStatus,
  getExternalRerankStatus,
  getMemoryForOwnerConsole,
  getRetrievalStatus,
  listForOwnerConsole,
  listForReview,
  listRelations,
  listReviewQueueForOwnerConsole,
  listVectorMetadata,
  rebuildRetrievalIndex,
  rebuildRetrievalIndexForPage,
  recomputeVectors,
  relate,
  search,
  searchForOwnerConsole,
  searchMemories,
  setEmbeddingProvider,
  verifyRetrievalConsistency,
  verifyRetrievalConsistencyForPage,
} from './memory-retrieval-service.ts';
import {
  confirmMemorySkill,
  draftMemorySkillFromTaskExperience,
  getMemorySkill,
  getMemorySkillAudit,
  listMemorySkillRecords,
  listMemorySkills,
  rejectMemorySkill,
  retractMemorySkill,
  setMemorySkillModelInvocable,
  updateMemorySkill,
} from './memory-skill-service.ts';
import {
  cascadeNegativeCreditToProceduralSkills, draftAutomatedMemorySkill, forgetMemorySkill as forgetProceduralMemorySkill,
  getProceduralRuleForSkill, listMemorySkillVersions, listMemorySkillsForCaller, mergeMemorySkills,
  listMemorySkillDeletionAudit, recordMemorySkillReuse, rollbackMemorySkill, revokeMemorySkill, syncMemorySkillsForRule,
} from './procedural-skills-service.ts';
import type {
  AutomatedMemorySkillDraftInput, AutomatedMemorySkillDraftResult, MemorySkillMergeInput, MemorySkillMergeResult,
  MemorySkillDeletionAuditEntry, MemorySkillReuseInput, MemorySkillReuseResult, MemorySkillVersion, ProceduralRuleRecord,
} from './procedural-skills-contracts.ts';
import {
  createExport,
  createLocalBackup,
  deleteExportCopy,
  exportMemories,
  getExportCopy,
  importMemories,
  importMemoriesJson,
  listExportCopies,
} from './memory-portability-service.ts';
import {
  forget,
  forgetForOwnerConsole,
  getDeletionAudit,
  listDeletionAudit,
  runRetention,
} from './memory-retention-service.ts';
import {
  ingestTurn,
} from './memory-turn-ingest.ts';
import {
  admitMemoryRecord,
  forgetMemoryRecord,
  getMemoryRecord,
  getMemoryUnitView,
  listMemoryRecordPrivacyAudit,
  listMemoryRecords,
  listMemoryUnitViews,
  listTaskStates,
  mergeMemoryRecords,
  reviseMemoryRecord,
} from './memory-record-service.ts';
import type { MemoryCorrectionProposal, MemoryCorrectionProposalFilter, MemoryCorrectionProposalInput, MemoryCorrectionProposalResult, MemoryRetractionProposalInput, MemoryForgetRequest, MemoryForgetRequestFilter, MemoryForgetRequestInput, MemoryForgetRequestResult, MemoryForgetAttemptResult, MemoryForgetReleaseResult, MemoryCascadeAudit, MemoryCascadeAuditFilter, MemoryTaskDataDeletionResult, MemoryRecordDeletionAuditEntry, MemoryRecordDeletionAuditFilter } from './correct-forget-contracts.ts';
import { deleteSessionData, deleteTaskData, getMemoryCorrectionProposal, getMemoryForgetRequest, hostCorrectMemoryRecord, hostRetractMemoryRecord, listMemoryCascadeAudits, listMemoryCorrectionProposals, listMemoryForgetRequests, listMemoryRecordDeletionAudits, memoryCorrect, memoryForgetAttempt, memoryForgetRequest, memoryRetract, rejectMemoryForgetRequest, releaseMemoryForgetRequest, userCorrectMemoryRecord, userRetractMemoryRecord } from './correct-forget-service.ts';
import type { SessionLogCaptureInfo } from './session-log-envelope.ts';
import type {
  EvalJob, EvalJobFilter, EvalJobInput, EvaluateTaskOptions, EvaluationRun, EvaluationServiceEventReader,
  GoalSpec, GoalSpecActor, GoalSpecInput, InferenceCostFilter, InferenceCostInput, InferenceCostRecord,
  InferenceCostSummary, StrategyAssessment, StrategyAssessmentRequest, TaskEvaluation, TaskOutcome,
} from './evaluation-contracts.ts';
import {
  activateGoalSpec, assessStrategy, claimNextEvalJob, defineGoalSpec, enqueueEvalJob, evaluateTask,
  getEvalJob, getGoalSpec, getInferenceCostSummary, getTaskEvaluation, listEvalJobs, listEvaluationRuns,
  listGoalSpecs, listInferenceCosts, listStrategyAssessments, recordInferenceCost, runEvalJobs,
} from './evaluation-service.ts';
import type {
  CounterfactualRun, CounterfactualRunFilter, CounterfactualRunInput,
  MemoryCreditFilter, MemoryCreditRecord, MemoryCreditSettlement, MemoryCreditSettlementInput,
  MemoryUseFilter, MemoryUseInput, MemoryUseRecord, MemoryUseResult,
  MemoryValuePosterior, MemoryValuePosteriorOptions,
  RecallAttribution, RecallAttributionFilter, RecallAttributionInput,
  RecallReceipt, RecallReceiptFilter, RecallReceiptInput, RecallReceiptView,
} from './recall-credit-contracts.ts';
import {
  getMemoryValuePosterior, getRecallReceipt, listCounterfactualRuns, listMemoryCredits, listMemoryUses,
  listRecallAttributions, listRecallReceipts, recordCounterfactualRun, recordMemoryUse, recordRecallAttribution,
  recordRecallReceipt, settleOutcomeCredit,
} from './recall-credit-service.ts';
import {
  forgetEnvelope,
  getEnvelope,
  ingestEnvelope,
  listEnvelopes,
  markEnvelopeStale,
} from './memory-envelope-service.ts';
import type {
  MemoryReflectResult, ReflectInput, ReflectionEpisode, ReflectionEpisodeFilter, ReflectionJobOutcome,
  ReflectionMemoryReflectOptions, ReflectionRequest,
} from './reflection-contracts.ts';
import {
  executeReflectionJob, getReflectionEpisode, listReflectionEpisodes, onReflectionJobUpdated as syncReflectionJob,
  onTaskOutcomeCreated as scheduleOutcomeReflection, recoverPendingReflections as recoverReflections,
  recoverReflectionsOnStartup as recoverStartupReflections, reflectMemory, requestReflection as enqueueRequestedReflection,
} from './reflection-service.ts';
import type {
  ConsolidationJobInput, ConsolidationJobKind, ConsolidationRunReport, MemoryPage, Observation, ObservationInput, ObservationListOptions,
  ObservationRebuildReport, PageCreateInput, PageEditInput, PageListOptions, PageQueryInput, PageQueryResult,
  PageRefreshRequest, PageReflectHit, PredictionSettledEvent,
} from './observations-pages-contracts.ts';
import {
  claimNextConsolidationJob, createPage, editPage, enqueueConsolidationJob, executeConsolidationJob,
  exportPageMarkdown, exportPagesMarkdown, getConsolidationJob, getObservation, getPage, listConsolidationJobs,
  listObservations, listPages, onConsolidationJobUpdated as syncConsolidationJob, onPredictionSettled,
  pageReflectHits, queryPages, rebuildObservations, recordObservation, recoverConsolidationOnStartup,
  requestPageRefresh, runConsolidationJobs,
} from './observations-pages-service.ts';
import {
  DEFAULT_DECISION_CALIBRATION_POLICY,
  type CalibrationState,
  type CalibrationStateFilter,
  type DecisionCalibrationPolicy,
  type DecisionInput,
  type DecisionOutcomeInput,
  type DecisionResult,
  type DecisionRun,
  type DecisionRunFilter,
  type MemoryDecisionModel,
} from './decision-contracts.ts';
import {
  getDecisionRun,
  getDecisionModelProviderStatus,
  judgeDecision,
  listDecisionRuns,
} from './decision-service.ts';
import type {
  AutonomyState, AutonomyStateInput, ClarificationGate, ClarificationGateFilter, ClarificationGateRequest,
  ClarificationGateRequestResult, ClarificationGateResponseInput, LegacyPolicyAudit, LegacyPolicyMigrationReport,
  PolicyDecision, PolicyDecisionFilter, PolicyEvidenceFilter, PolicyState, PromotionEvidenceRecord,
  VerificationEvidenceInput, VerificationEvidenceResult, ZeroQuestionPolicy,
} from './promotion-policy-contracts.ts';
import {
  getAutonomyState, getPolicyState, listLegacyPolicyAudits, listPolicyDecisions, listPolicyEvidence,
  migrateLegacyPolicyState, recordVerificationEvidence, reportAutonomyState,
} from './promotion-policy-service.ts';
import {
  clarificationGateAllowsIrreversibleAction, closeClarificationGate, expireClarificationGates, getClarificationGate,
  getZeroQuestionPolicy, listClarificationGates, requestClarificationGate, respondClarificationGate,
} from './clarification-gate-service.ts';
import type {
  HostVerificationCommandTemplate, HostVerificationService, HostVerificationStatus, ValidationContract,
  ValidationContractFilter, ValidationContractInput, VerificationAuditEntry, VerificationAuditFilter,
  VerificationInvalidationInput, VerificationInvalidationReport, VerificationRevalidation, VerificationRun,
  VerificationRunFilter, VerificationRunRequest, VerificationRunResult, VerificationScopeRoot,
  VerificationScopeRootInput, VerificationSkillDependency, VerificationSkillDependencyInput,
} from './verification-contracts.ts';
import {
  getHostVerificationStatus, getValidationContract, getVerificationRun, invalidateVerificationRuns,
  linkVerificationSkillDependency, listHostVerificationCommands, listValidationContracts, listVerificationAudit,
  listVerificationRevalidations, listVerificationRuns, listVerificationScopeRoots,
  listVerificationSkillDependencies, registerHostVerificationCommands, registerValidationContract,
  registerVerificationScopeRoot, runVerification, setHostVerificationService,
} from './verification-service.ts';
import {
  getCalibrationState,
  listCalibrationStates,
  rebuildCalibrationStates,
  recordDecisionOutcome,
} from './decision-calibration.ts';
export { claimKeyForContent } from './conflicts.ts';
export type { ClaimKey } from './conflicts.ts';
import type { ConflictAdjudicationInput, ConflictAdjudicationResult, ConflictCase, ConflictCaseListOptions, ConflictPolicyTable, EntityListOptions, EntityMergeInput, EntityMergeResult, EntityUpsertInput, MemoryEntity, MemoryEntityLink, WorldExperiment, WorldExperimentInput, WorldExperimentListFilter, WorldExperimentRunResult } from './entities-conflicts-contracts.ts';
import { getEntity, indexCommitmentEntities, indexRecordEntities, listEntities, listMemoryEntities, mergeEntities, splitEntity, upsertEntity } from './entities-service.ts';
import { adjudicateConflict, autoAdjudicateNewRecord, getConflictCase, getConflictPolicyTable as conflictPolicyTable, listConflictCases as listConflictCaseRecords, normalizeConflictCaseListArgs } from './conflict-service.ts';
import { createWorldExperiment, getWorldExperiment, listWorldExperiments, runWorldExperiment } from './world-experiment-service.ts';
import {
  activateWorldRule, createWorldRule, getInjectableWorldPredictions, getWorldCalibrationState, getWorldExperimentSignals,
  getWorldInjectionQuota, getWorldPrediction, getWorldRule, getWorldStateCard, listMemoryMeta, listWorldCalibrationStates,
  listWorldPredictions, listWorldRules, markWorldPredictionContaminated, processWorldPredictions,
  rebuildMemoryMeta, rebuildWorldCalibrationStates, refuteWorldRule, registerWorldPrediction, retireWorldRule,
  reviseWorldRule, selectInjectableWorldPredictions, settleWorldPrediction, submitWorldRule, verifyWorldRule,
} from './world-model-service.ts';
import type {
  MemoryMetaEntry, MemoryMetaFilter, WorldCalibrationFilter, WorldCalibrationState, WorldExperimentSignal, WorldExperimentSignalOptions,
  WorldInjectionQuota, WorldPrediction, WorldPredictionInput, WorldPredictionListFilter, WorldPredictionProcessOptions,
  WorldPredictionProcessReport, WorldPredictionSelection, WorldPredictionSelectionOptions, WorldPredictionSettlement,
  WorldRule, WorldRuleInput, WorldRuleListFilter, WorldRuleRevisionInput, WorldRuleTransitionInput,
  WorldRuleVerificationInput, WorldStateCard, WorldStateCardOptions,
} from './world-model-contracts.ts';

const REMOTE_DESCRIPTOR = '@deepseek-ai/dsh-typert-protocol/remote-methods';
export { SKILL_PROVIDER_NAME };

const MEMORY_SKILL_GENERATOR_VERSION = 'dsh-copilot-memory/skill-composer-1';
type BackgroundTaskKind = 'extraction' | 'task_experience' | 'consolidation';

export { containsSecretLikeText } from './secrets.ts';
import { containsSecretLikeText } from './secrets.ts';
import { boundedText, hashText } from './safety.ts';
export { boundedText, hashText };
// ---- shared no-cost helpers (extracted for cohesion; re-exported to preserve the module surface) ----
import {
  normalizeScopeType,
  scopeKeyOf,
  scopeKeyOfRow,
  visibleScopeKeys,
} from './scope.ts';

import {
  isMemoryKind,
  nowIso,
} from './service-utils.ts';
export { hostScopeForType, resolveRequestedScope, resolveScopeForKind, visibleScopesFor } from './scope.ts';

/** Options injected by the plugin coordinator. */
export interface MemoryServiceOptions {
  readonly degraded?: readonly string[];
  readonly clock?: () => Date;
  /** Deterministic domain-id source for evaluation/tests; defaults to crypto.randomUUID. */
  readonly idGenerator?: (prefix?: string) => string | undefined;
  /** Plugin-owned writable skills directory; defaults to <ledger dir>/skills. */
  readonly skillsDir?: string | undefined;
  /** Stable diagnostic code when the ledger could not be opened (for example migration failure). */
  readonly ledgerFailureCode?: string | undefined;
  /** Content-free diagnostic retained for status when initialization failed. */
  readonly ledgerFailureDiagnostic?: string | undefined;
}

export class MemoryService {
  /** Visible binding consumed by the Typert Gateway source-mode discovery. */
  readonly typertRemote: { readonly service: object; readonly serviceKey: string; readonly namespace: string };

  private readonly configSource: () => ResolvedMemoryConfig;
  /** Current resolved non-sensitive config (volatile fields are read anew on every access). */
  get config(): ResolvedMemoryConfig { return this.configSource(); }
  private externalEmbeddingRuntime: {
    readonly refresh: () => Promise<void>;
    readonly idle: () => Promise<void>;
  } | undefined;
  private externalRerankRuntime: {
    readonly refresh: () => Promise<void>;
    readonly idle: () => Promise<void>;
  } | undefined;
  /** Shared content-free external-inference metrics and concurrency limiter. */
  readonly externalInferenceMonitor: ExternalInferenceMonitor;
  /** @internal Shared with the retrieval collaborator. */
  rerankProvider: MemoryRerankProvider | undefined;
  /** @internal Shared with the skill collaborator. */
  backgroundLlmRuntime: BackgroundLlmRuntime | undefined;
  private readonly degraded = new Set<string>();
  /** @internal Shared with extracted collaborators. */
  readonly clock: () => Date;
  /** @internal Shared with extracted collaborators. */
  readonly idGenerator: (prefix?: string) => string;
  /** @internal Evaluation raw-event reader registered by the lifecycle bridge. */
  private evaluationEventReader: EvaluationServiceEventReader | undefined;
  /** @internal Shared with extracted collaborators; prefer requireLedger(). */
  ledger: MemoryLedger | undefined;
  /** @internal Shared with extracted retrieval/reference collaborators. */
  readonly retrieval: RetrievalIndex | undefined;
  /** @internal Shared with the skill collaborator. */
  invalidateSkills: (() => void) | undefined;
  /** @internal Built-in decision adapter installed by the host runtime. */
  private decisionModelProvider: MemoryDecisionModel | undefined;
  /** @internal Explicitly registered pluggable decision adapter (takes precedence over the built-in). */
  private registeredDecisionModelProvider: MemoryDecisionModel | undefined;
  private decisionCalibrationPolicyValue: DecisionCalibrationPolicy = DEFAULT_DECISION_CALIBRATION_POLICY;
  private bgPending = 0;
  private bgCompleted = 0;
  private bgFailed = 0;
  private bgQueued = 0;
  private bgActive = 0;
  private readonly bgQueuedByKind: Record<BackgroundTaskKind, number> = { extraction: 0, task_experience: 0, consolidation: 0 };
  private readonly bgActiveByKind: Record<BackgroundTaskKind, number> = { extraction: 0, task_experience: 0, consolidation: 0 };
  private readonly bgCompletedByKind: Record<BackgroundTaskKind, number> = { extraction: 0, task_experience: 0, consolidation: 0 };
  private readonly bgFailedByKind: Record<BackgroundTaskKind, number> = { extraction: 0, task_experience: 0, consolidation: 0 };
  /** @internal Shared with the retrieval status/consistency collaborator. */
  readonly ledgerFailureCode: string | undefined;
  private readonly ledgerFailureDiagnostic: string | undefined;
  private consolidationChecks = 0;
  private derivedInvalidations = 0;
  private consolidationLastAt: string | null = null;
  private expiredObserved = 0;
  private retrievalSyncRequested = false;
  private retrievalSyncTask: Promise<void> | undefined;
  private retrievalSyncController: AbortController | undefined;
  private retrievalSyncToken: object | undefined;
  /** Monotonic hard-delete fence; background artifact writers reject work planned before a delete. */
  private deletionEpoch = 0;
  private backgroundDrain: (() => Promise<void>) | undefined;
  private readonly subagentRuns = new Map<string, MemorySubagentRun>();
  private readonly subagentCompleted: MemorySubagentRun[] = [];
  private toolsRegistered = false;
  private skillsProviderRegistered = false;
  private skillProviderName: string | null = null;
  /** @internal Shared with the skill collaborator. */
  readonly skillsDir: string | undefined;

  constructor(ledger: MemoryLedger | undefined, config: ResolvedMemoryConfig | (() => ResolvedMemoryConfig), options: MemoryServiceOptions = {}) {
    this.ledger = ledger;
    registerMemoryServiceLedger(this, ledger);
    this.configSource = typeof config === 'function' ? config : () => config;
    this.clock = options.clock ?? (() => new Date());
    const generator = options.idGenerator ?? (() => randomUUID());
    this.idGenerator = (prefix) => generator(prefix) ?? randomUUID();
    this.externalInferenceMonitor = new ExternalInferenceMonitor({
      getMaxConcurrency: () => this.config.externalMaxConcurrency,
      clock: this.clock,
    });
    this.skillsDir = options.skillsDir ?? (ledger === undefined ? undefined : join(dirname(ledger.file), 'skills'));
    this.ledgerFailureCode = options.ledgerFailureCode;
    this.ledgerFailureDiagnostic = options.ledgerFailureDiagnostic;
    for (const reason of options.degraded ?? []) this.degraded.add(reason);
    if (ledger === undefined) this.degraded.add('ledger-unavailable');
    let retrieval: RetrievalIndex | undefined;
    if (ledger !== undefined) {
      try {
        retrieval = new RetrievalIndex(ledger, { clock: this.clock, claimKey: claimKeyForContent, idGenerator: this.idGenerator });
        retrieval.syncIfNeeded();
        if (!retrieval.vectorAvailable) this.degraded.add('vec-unavailable');
      } catch {
        retrieval = undefined;
        this.degraded.add('fts-unavailable');
      }
    }
    this.retrieval = retrieval;
    this.typertRemote = Object.freeze({ service: this, serviceKey: 'copilotMemory', namespace: 'copilotMemory' });
  }

  // ---- runtime coordination (host wiring) ----

  /** @internal Shared deterministic id factory for the extracted collaborators. */
  newId(prefix: string): string {
    return `${prefix}_${this.idGenerator(prefix)}`;
  }

  /** @internal Host wiring and lifecycle coordination; not part of the public `ctx.copilotMemory` contract. */
  addDegraded(reason: string): void { this.degraded.add(reason); }
  /** @internal Host wiring and lifecycle coordination. */
  removeDegraded(reason: string): void { this.degraded.delete(reason); }
  /** @internal Host wiring and lifecycle coordination. */
  setToolsRegistered(value: boolean): void { this.toolsRegistered = value; }
  /** @internal Host wiring and lifecycle coordination. */
  setSkillsProvider(name: string | null, invalidator?: () => void): void {
    this.skillsProviderRegistered = name !== null;
    this.skillProviderName = name;
    this.invalidateSkills = invalidator;
  }
  /** @internal Host wiring and lifecycle coordination. */
  setBackgroundDrain(drain: (() => Promise<void>) | undefined): void { this.backgroundDrain = drain; }
  /** @internal Host wiring and lifecycle coordination. */
  noteBackgroundScheduled(kind: BackgroundTaskKind = 'extraction'): void {
    this.bgPending += 1;
    this.bgQueued += 1;
    this.bgQueuedByKind[kind] += 1;
  }
  /** @internal Host wiring and lifecycle coordination. */
  noteBackgroundStarted(kind: BackgroundTaskKind = 'extraction'): void {
    this.bgQueued = Math.max(0, this.bgQueued - 1);
    this.bgActive += 1;
    this.bgQueuedByKind[kind] = Math.max(0, this.bgQueuedByKind[kind] - 1);
    this.bgActiveByKind[kind] += 1;
  }
  /** @internal Host wiring and lifecycle coordination. */
  noteBackgroundSettled(ok: boolean, kind: BackgroundTaskKind = 'extraction', started = false): void {
    this.bgPending = Math.max(0, this.bgPending - 1);
    if (started) {
      this.bgActive = Math.max(0, this.bgActive - 1);
      this.bgActiveByKind[kind] = Math.max(0, this.bgActiveByKind[kind] - 1);
    } else {
      this.bgQueued = Math.max(0, this.bgQueued - 1);
      this.bgQueuedByKind[kind] = Math.max(0, this.bgQueuedByKind[kind] - 1);
    }
    if (ok) {
      this.bgCompleted += 1;
      this.bgCompletedByKind[kind] += 1;
    } else {
      this.bgFailed += 1;
      this.bgFailedByKind[kind] += 1;
    }
  }
  private static subagentRunKey(childSessionId: string, runId: string): string {
    return `${childSessionId}:${runId}`;
  }
  /** @internal Host lifecycle hook. */
  recordSubagentStart(run: Omit<MemorySubagentRun, 'endedAt' | 'stopReason' | 'completed'>): void {
    this.subagentRuns.set(MemoryService.subagentRunKey(run.childSessionId, run.runId), { ...run, completed: false });
  }
  /** @internal Host lifecycle hook. */
  recordSubagentEnd(runId: string, stopReason: string, endedAt: string, childSessionId?: string): boolean {
    let key = childSessionId === undefined ? undefined : MemoryService.subagentRunKey(childSessionId, runId);
    if (key === undefined || !this.subagentRuns.has(key)) {
      key = [...this.subagentRuns.entries()]
        .find(([, candidate]) => candidate.runId === runId)?.[0];
    }
    if (key === undefined) return false;
    const current = this.subagentRuns.get(key);
    if (current === undefined) return false;
    this.subagentRuns.delete(key);
    this.subagentCompleted.push({ ...current, endedAt, stopReason, completed: true });
    if (this.subagentCompleted.length > 50) this.subagentCompleted.splice(0, this.subagentCompleted.length - 50);
    return true;
  }
  /** @internal Host lifecycle hook. */
  clearRuntimeCaches(): void {
    this.subagentRuns.clear();
    this.subagentCompleted.length = 0;
  }

  /**
   * Compaction / surface replacement triggers only consolidation, expiry and derived-view
   * invalidation checks. Summary bodies are never passed here as evidence.
   */
  /** @internal Host lifecycle hook. */
  noteConsolidationCheck(signal: {
    readonly seq: number;
    readonly kind: string;
    readonly shadowedSeqs: readonly number[];
  }): { readonly checks: number; readonly expired: number } {
    this.consolidationChecks += 1;
    this.derivedInvalidations += 1;
    this.consolidationLastAt = nowIso(this.clock);
    let expired = 0;
    const ledger = this.ledger;
    if (ledger !== undefined) {
      try {
        const now = this.clock().getTime();
        for (const row of ledger.listCommitments()) {
          if (row.valid_to !== null && Date.parse(row.valid_to) <= now) expired += 1;
        }
      } catch { /* consolidation checks are fail-open */ }
    }
    this.expiredObserved = expired;
    return { checks: this.consolidationChecks, expired };
  }

  /** @internal Shared ledger accessor for the extracted collaborators. */
  requireLedger(): MemoryLedger {
    if (this.ledger === undefined) {
      throw new MemoryError(this.ledgerFailureCode ?? 'MEMORY_LEDGER_UNAVAILABLE', 'memory ledger is unavailable');
    }
    return this.ledger;
  }

  /** @internal Host lifecycle bridge registration for background evaluation raw-event reads. */
  setEvaluationEventReader(reader: EvaluationServiceEventReader | undefined): void {
    this.evaluationEventReader = reader;
  }
  /** @internal Evaluation raw-event reader accessor. */
  getEvaluationEventReader(): EvaluationServiceEventReader | undefined {
    return this.evaluationEventReader;
  }

  // ---- evaluation shadow line public API (no recall/promotion mutation) ----

  async defineGoalSpec(input: GoalSpecInput): Promise<GoalSpec> { return defineGoalSpec(this, input); }
  async activateGoalSpec(id: string, actor: GoalSpecActor = 'user'): Promise<GoalSpec> { return activateGoalSpec(this, id, actor); }
  getGoalSpec(id: string): GoalSpec | undefined { return getGoalSpec(this, id); }
  listGoalSpecs(taskId?: string): readonly GoalSpec[] { return listGoalSpecs(this, taskId); }
  async evaluateTask(taskId: string, options: EvaluateTaskOptions = {}): Promise<TaskEvaluation> { return evaluateTask(this, taskId, options); }
  getTaskEvaluation(taskId: string): TaskEvaluation { return getTaskEvaluation(this, taskId); }
  async assessStrategy(request: StrategyAssessmentRequest): Promise<StrategyAssessment> { return assessStrategy(this, request); }
  listStrategyAssessments(taskId?: string): readonly StrategyAssessment[] { return listStrategyAssessments(this, taskId); }
  async enqueueEvalJob(input: EvalJobInput): Promise<EvalJob> { return enqueueEvalJob(this, input); }
  getEvalJob(idOrKey: string): EvalJob | undefined { return getEvalJob(this, idOrKey); }
  listEvalJobs(filter: EvalJobFilter = {}): readonly EvalJob[] { return listEvalJobs(this, filter); }
  async claimNextEvalJob(options: { now?: Date; leaseMs?: number; kind?: string; workerId?: string } = {}): Promise<EvalJob | undefined> { return claimNextEvalJob(this, options); }
  async runEvalJobs(options: { now?: Date; maxJobs?: number; leaseMs?: number; timeoutMs?: number; kind?: string } = {}): Promise<Awaited<ReturnType<typeof runEvalJobs>>> { return runEvalJobs(this, options); }
  listEvaluationRuns(filter: { taskId?: string; jobId?: string; batchId?: string; limit?: number } = {}): readonly EvaluationRun[] { return listEvaluationRuns(this, filter); }
  recordInferenceCost(input: InferenceCostInput): InferenceCostRecord { return recordInferenceCost(this, input); }
  listInferenceCosts(filter: InferenceCostFilter = {}): readonly InferenceCostRecord[] { return listInferenceCosts(this, filter); }
  getInferenceCostSummary(filter: InferenceCostFilter = {}): InferenceCostSummary { return getInferenceCostSummary(this, filter); }

  // ---- pluggable decision-model layer, decision_runs and derived calibration_state ----

  /** Host runtime reconciliation seam for the built-in decision adapter. */
  setDecisionModelProvider(provider: MemoryDecisionModel | undefined): void {
    this.decisionModelProvider = provider;
  }
  /** Register a custom pluggable MemoryDecisionModel; null/undefined falls back to the configured built-in adapter. */
  registerDecisionModel(provider: MemoryDecisionModel | undefined): void {
    this.registeredDecisionModelProvider = provider;
  }
  /** @internal Active decision adapter used by the orchestration host. */
  getDecisionModelProvider(): MemoryDecisionModel | undefined {
    return this.registeredDecisionModelProvider ?? this.decisionModelProvider;
  }
  getDecisionModelStatus(): MemoryDecisionModelStatus {
    return getDecisionModelProviderStatus(this);
  }
  getDecisionCalibrationPolicy(): DecisionCalibrationPolicy {
    return this.decisionCalibrationPolicyValue;
  }
  /**
   * Install an explicit pre-registered calibration policy. Structural R0 defaults stay not-frozen;
   * only frozen policies with complete numeric thresholds can make a calibrated run gate-eligible.
   */
  setDecisionCalibrationPolicy(policy: DecisionCalibrationPolicy | undefined): DecisionCalibrationPolicy {
    if (policy === undefined) {
      this.decisionCalibrationPolicyValue = DEFAULT_DECISION_CALIBRATION_POLICY;
    } else {
      if (policy === null || typeof policy !== 'object' || Array.isArray(policy)) {
        throw new MemoryError('MEMORY_INVALID_INPUT', 'decision calibration policy must be an object');
      }
      const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
      if (typeof policy.id !== 'string' || policy.id.trim().length === 0) throw new MemoryError('MEMORY_INVALID_INPUT', 'calibration policy id is required');
      if (typeof policy.frozen !== 'boolean') throw new MemoryError('MEMORY_INVALID_INPUT', 'calibration policy frozen flag is required');
      if (policy.requiredSplit !== 'fit' && policy.requiredSplit !== 'calibration' && policy.requiredSplit !== 'heldout') {
        throw new MemoryError('MEMORY_INVALID_INPUT', 'calibration policy requiredSplit is invalid');
      }
      if (!finite(policy.minSamples) || policy.minSamples < 0 || !finite(policy.minTasks) || policy.minTasks < 0 || !finite(policy.minNEff) || policy.minNEff < 0) {
        throw new MemoryError('MEMORY_INVALID_INPUT', 'calibration policy sample minima must be finite non-negative numbers');
      }
      if (!finite(policy.maxEce) || policy.maxEce < 0) throw new MemoryError('MEMORY_INVALID_INPUT', 'calibration policy maxEce must be finite non-negative');
      if (policy.maxProperScore !== undefined && (!finite(policy.maxProperScore) || policy.maxProperScore < 0)) {
        throw new MemoryError('MEMORY_INVALID_INPUT', 'calibration policy maxProperScore must be finite non-negative');
      }
      if (policy.minBrierSkillScore !== undefined && (!finite(policy.minBrierSkillScore) || policy.minBrierSkillScore < -1 || policy.minBrierSkillScore > 1)) {
        throw new MemoryError('MEMORY_INVALID_INPUT', 'calibration policy minBrierSkillScore must be between -1 and 1');
      }
      this.decisionCalibrationPolicyValue = Object.freeze({ ...policy });
    }
    try {
      if (this.ledger !== undefined) rebuildCalibrationStates(this);
    } catch { /* policy installation remains fail-open; calibration rebuild can be retried explicitly */ }
    return this.decisionCalibrationPolicyValue;
  }
  async judgeDecision(input: DecisionInput): Promise<DecisionResult> { return judgeDecision(this, input); }
  /** Alias for callers that name the closed decision instead of the judge. */
  async decide(input: DecisionInput): Promise<DecisionResult> { return judgeDecision(this, input); }
  getDecisionRun(id: string): DecisionRun | undefined { return getDecisionRun(this, id); }
  listDecisionRuns(filter: DecisionRunFilter = {}): readonly DecisionRun[] { return listDecisionRuns(this, filter); }
  recordDecisionOutcome(input: DecisionOutcomeInput): DecisionRun { return recordDecisionOutcome(this, input); }
  rebuildCalibrationStates(): readonly CalibrationState[] { return rebuildCalibrationStates(this); }
  getCalibrationState(filter: CalibrationStateFilter): CalibrationState | undefined { return getCalibrationState(this, filter); }
  listCalibrationStates(filter: CalibrationStateFilter = {}): readonly CalibrationState[] { return listCalibrationStates(this, filter); }

  // ---- recall receipts, use, attribution, credit and posterior (Spec #37 T04) ----
  recordRecallReceipt(input: RecallReceiptInput): RecallReceipt { return recordRecallReceipt(this, input); }
  getRecallReceipt(recallEventId: string): RecallReceiptView | undefined { return getRecallReceipt(this, recallEventId); }
  listRecallReceipts(filter: RecallReceiptFilter = {}): readonly RecallReceipt[] { return listRecallReceipts(this, filter); }
  recordMemoryUse(input: MemoryUseInput): MemoryUseResult { return recordMemoryUse(this, input); }
  listMemoryUses(filter: MemoryUseFilter = {}): readonly MemoryUseRecord[] { return listMemoryUses(this, filter); }
  recordRecallAttribution(input: RecallAttributionInput): RecallAttribution { return recordRecallAttribution(this, input); }
  listRecallAttributions(filter: RecallAttributionFilter = {}): readonly RecallAttribution[] { return listRecallAttributions(this, filter); }
  recordCounterfactualRun(input: CounterfactualRunInput): CounterfactualRun { return recordCounterfactualRun(this, input); }
  listCounterfactualRuns(filter: CounterfactualRunFilter = {}): readonly CounterfactualRun[] { return listCounterfactualRuns(this, filter); }
  getMemoryValuePosterior(memoryVersionId: string, options: MemoryValuePosteriorOptions = {}): MemoryValuePosterior { return getMemoryValuePosterior(this, memoryVersionId, options); }
  settleOutcomeCredit(input: MemoryCreditSettlementInput): MemoryCreditSettlement {
    const settled = settleOutcomeCredit(this, input);
    cascadeNegativeCreditToProceduralSkills(this, settled);
    return settled;
  }
  listMemoryCredits(filter: MemoryCreditFilter = {}): readonly MemoryCreditRecord[] { return listMemoryCredits(this, filter); }

  // ---- structured reflection episodes and explicit read-only memory_reflect (Spec #37 T05) ----
  async reflect(
    input: ReflectInput | string,
    callerOrOptions?: MemoryCaller | ReflectionMemoryReflectOptions,
    maybeOptions?: ReflectionMemoryReflectOptions,
  ): Promise<MemoryReflectResult> {
    if (typeof input === 'string' && maybeOptions === undefined && callerOrOptions !== null && typeof callerOrOptions === 'object') {
      const shorthand = callerOrOptions as { readonly scope?: unknown; readonly types?: unknown; readonly budget?: unknown; readonly limit?: unknown; readonly triggerRef?: unknown; readonly userId?: unknown };
      if (typeof shorthand.userId !== 'string' && (shorthand.scope !== undefined || shorthand.types !== undefined || shorthand.budget !== undefined || shorthand.limit !== undefined)) {
        input = { query: input, ...shorthand } as ReflectInput;
        callerOrOptions = undefined;
      }
    }
    let caller: MemoryCaller | undefined;
    let options: ReflectionMemoryReflectOptions = {};
    const looksLikeCaller = callerOrOptions !== null && typeof callerOrOptions === 'object'
      && typeof (callerOrOptions as MemoryCaller).userId === 'string'
      && (callerOrOptions as ReflectionMemoryReflectOptions).signal === undefined
      && (callerOrOptions as ReflectionMemoryReflectOptions).caller === undefined;
    if (looksLikeCaller) caller = callerOrOptions as MemoryCaller;
    else if (callerOrOptions !== undefined) options = callerOrOptions as ReflectionMemoryReflectOptions;
    if (maybeOptions !== undefined) options = { ...options, ...maybeOptions };
    caller = caller ?? options.caller;
    const session = options.session as import('./caller.ts').SessionLike | undefined;
    return reflectMemory(this, input, caller, {
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      ...(session === undefined ? {} : { session: session as never }),
      ...(options.sessionId === undefined && typeof session?.id !== 'string' ? {} : { sessionId: options.sessionId ?? session!.id }),
      ...(options.turn === undefined ? {} : { turn: options.turn }),
      ...(options.mode === undefined ? {} : { mode: options.mode }),
      ...(options.trigger === undefined ? {} : { trigger: options.trigger }),
    });
  }
  listReflectionEpisodes(filter: ReflectionEpisodeFilter = {}): readonly ReflectionEpisode[] { return listReflectionEpisodes(this, filter); }
  getReflectionEpisode(id: string): ReflectionEpisode | undefined { return getReflectionEpisode(this, id); }
  requestReflection(input: ReflectionRequest): ReflectionEpisode { return enqueueRequestedReflection(this, input); }
  /** Alias for requestReflection used by host lifecycle adapters. */
  triggerReflection(input: ReflectionRequest): ReflectionEpisode { return enqueueRequestedReflection(this, input); }
  /** Alias for requestReflection; exactly the same idempotent eval job. */
  enqueueReflection(input: ReflectionRequest): ReflectionEpisode { return enqueueRequestedReflection(this, input); }
  async runReflectionJobs(options: { now?: Date; maxJobs?: number; leaseMs?: number; timeoutMs?: number } = {}): Promise<Awaited<ReturnType<typeof runEvalJobs>>> {
    return runEvalJobs(this, { ...options, kind: 'reflection' });
  }
  /** @internal Evaluation lifecycle bridge: schedule a background reflection for a new outcome. */
  onTaskOutcomeCreated(outcome: TaskOutcome): void { scheduleOutcomeReflection(this, outcome); }
  /** @internal Evaluation eval_jobs bridge: execute one reflection job. */
  async runReflectionJob(job: EvalJob, nowDate: Date): Promise<ReflectionJobOutcome> { return executeReflectionJob(this, job, nowDate); }
  /** @internal Evaluation eval_jobs bridge: mirror terminal/retry job state into the episode. */
  onReflectionJobUpdated(job: EvalJob): void { syncReflectionJob(this, job); }
  /** @internal Startup recovery bridge. */
  recoverPendingReflections(): void { recoverReflections(this); }
  /** @internal Startup recovery trigger for interrupted/unreflected outcomes. */
  recoverReflectionsOnStartup(): void { recoverStartupReflections(this); }

  // ---- T12 world rules, preregistered predictions, calibration-gated injection and state card (#49) ----
  createWorldRule(input: WorldRuleInput, caller: MemoryCaller): WorldRule { return createWorldRule(this, input, caller); }
  getWorldRule(id: string, caller: MemoryCaller): WorldRule | undefined { return getWorldRule(this, id, caller); }
  listWorldRules(caller: MemoryCaller, filter: WorldRuleListFilter = {}): readonly WorldRule[] { return listWorldRules(this, caller, filter); }
  submitWorldRule(id: string, caller: MemoryCaller): WorldRule { return submitWorldRule(this, id, caller); }
  verifyWorldRule(id: string, input: WorldRuleVerificationInput, caller: MemoryCaller): WorldRule { return verifyWorldRule(this, id, input, caller); }
  activateWorldRule(id: string, caller: MemoryCaller): WorldRule { return activateWorldRule(this, id, caller); }
  retireWorldRule(id: string, input: WorldRuleTransitionInput, caller: MemoryCaller): WorldRule { return retireWorldRule(this, id, input, caller); }
  refuteWorldRule(id: string, input: WorldRuleTransitionInput, caller: MemoryCaller): WorldRule { return refuteWorldRule(this, id, input, caller); }
  reviseWorldRule(id: string, input: WorldRuleRevisionInput, caller: MemoryCaller): WorldRule { return reviseWorldRule(this, id, input, caller); }
  registerWorldPrediction(input: WorldPredictionInput, caller: MemoryCaller): WorldPrediction { return registerWorldPrediction(this, input, caller); }
  getWorldPrediction(id: string, caller: MemoryCaller): WorldPrediction | undefined { return getWorldPrediction(this, id, caller); }
  listWorldPredictions(caller: MemoryCaller, filter: WorldPredictionListFilter = {}): readonly WorldPrediction[] { return listWorldPredictions(this, caller, filter); }
  settleWorldPrediction(id: string, input: WorldPredictionSettlement, caller?: MemoryCaller): WorldPrediction { return settleWorldPrediction(this, id, input, caller); }
  markWorldPredictionContaminated(id: string, input: { readonly interventionContaminated?: boolean | undefined; readonly contaminatedReason?: string | null | undefined }, caller?: MemoryCaller): WorldPrediction { return markWorldPredictionContaminated(this, id, input, caller); }
  processWorldPredictions(options: WorldPredictionProcessOptions = {}): WorldPredictionProcessReport { return processWorldPredictions(this, options); }
  rebuildWorldCalibrationStates(): readonly WorldCalibrationState[] { return rebuildWorldCalibrationStates(this); }
  listWorldCalibrationStates(filter: WorldCalibrationFilter = {}): readonly WorldCalibrationState[] { return listWorldCalibrationStates(this, filter); }
  getWorldCalibrationState(filter: WorldCalibrationFilter): WorldCalibrationState | undefined { return getWorldCalibrationState(this, filter); }
  getWorldStateCard(caller: MemoryCaller, options: WorldStateCardOptions = {}): WorldStateCard { return getWorldStateCard(this, caller, options); }
  getWorldInjectionQuota(scope: MemoryScopeInput | { readonly type?: unknown; readonly id?: unknown }): WorldInjectionQuota { return getWorldInjectionQuota(this, scope as MemoryScopeInput); }
  selectInjectableWorldPredictions(caller: MemoryCaller, options: WorldPredictionSelectionOptions = {}): WorldPredictionSelection { return selectInjectableWorldPredictions(this, caller, options); }
  getInjectableWorldPredictions(caller: MemoryCaller, options: WorldPredictionSelectionOptions = {}): readonly WorldPrediction[] { return getInjectableWorldPredictions(this, caller, options); }
  rebuildMemoryMeta(): readonly MemoryMetaEntry[] { return rebuildMemoryMeta(this); }
  listMemoryMeta(filter: MemoryMetaFilter = {}): readonly MemoryMetaEntry[] { return listMemoryMeta(this, filter); }
  getWorldExperimentSignals(caller: MemoryCaller, options: WorldExperimentSignalOptions = {}): readonly WorldExperimentSignal[] { return getWorldExperimentSignals(this, caller, options); }

  // ---- T11 entities/aliases, typed conflict cases and world experiments (#48) ----
  listEntities(caller: MemoryCaller, options: EntityListOptions = {}): readonly MemoryEntity[] { return listEntities(this, caller, options); }
  memoryListEntities(caller: MemoryCaller, options: EntityListOptions = {}): readonly MemoryEntity[] { return listEntities(this, caller, options); }
  getEntity(caller: MemoryCaller, ref: string): MemoryEntity | undefined { return getEntity(this, caller, ref); }
  upsertEntity(input: EntityUpsertInput, caller: MemoryCaller): MemoryEntity { return upsertEntity(this, input, caller); }
  mergeEntities(input: EntityMergeInput, caller: MemoryCaller): EntityMergeResult { return mergeEntities(this, caller, input); }
  splitEntity(entityId: string, caller: MemoryCaller, reason?: string): EntityMergeResult { return splitEntity(this, caller, entityId, reason); }
  listMemoryEntities(caller: MemoryCaller, options: { readonly memoryId?: string | undefined; readonly entityId?: string | undefined; readonly memoryKind?: string | undefined; readonly limit?: number | undefined } = {}): readonly MemoryEntityLink[] { return listMemoryEntities(this, caller, options); }
  adjudicateConflict(input: ConflictAdjudicationInput, caller: MemoryCaller): ConflictAdjudicationResult { return adjudicateConflict(this, input, caller); }
  listConflictCases(scopeOrOptions: import('./contracts.ts').MemoryScopeFilter | ConflictCaseListOptions = {}, caller?: MemoryCaller): readonly ConflictCase[] { const options = normalizeConflictCaseListArgs(scopeOrOptions); return listConflictCaseRecords(this, { ...options, ...(caller === undefined && options.caller === undefined ? {} : { caller: options.caller ?? caller }) }); }
  getConflictCase(id: string, caller?: MemoryCaller): ConflictCase | undefined { return getConflictCase(this, id, caller); }
  getConflictPolicyTable(): ConflictPolicyTable { return conflictPolicyTable(); }
  createWorldExperiment(input: WorldExperimentInput, caller: MemoryCaller): WorldExperiment { return createWorldExperiment(this, input, caller); }
  getWorldExperiment(id: string, caller: MemoryCaller): WorldExperiment | undefined { return getWorldExperiment(this, id, caller); }
  listWorldExperiments(caller: MemoryCaller, filter: WorldExperimentListFilter = {}): readonly WorldExperiment[] { return listWorldExperiments(this, caller, filter); }
  runWorldExperiment(id: string, caller: MemoryCaller, options: { readonly signal?: AbortSignal | undefined } = {}): Promise<WorldExperimentRunResult> { return runWorldExperiment(this, id, caller, options); }

  // ---- derived observations, pages and background consolidation (Spec #37 T10) ----
  listObservations(caller: MemoryCaller, options: ObservationListOptions = {}): readonly Observation[] { return listObservations(this, caller, options); }
  getObservation(id: string, caller: MemoryCaller): Observation | undefined { return getObservation(this, id, caller); }
  recordObservation(input: ObservationInput, caller: MemoryCaller): Observation { return recordObservation(this, input, caller); }
  rebuildObservations(caller: MemoryCaller, options: ObservationListOptions & { readonly derive?: boolean } = {}): ObservationRebuildReport { return rebuildObservations(this, caller, options); }
  listPages(caller: MemoryCaller, options: PageListOptions = {}): readonly MemoryPage[] { return listPages(this, caller, options); }
  getPage(ref: string, caller: MemoryCaller): MemoryPage | undefined { return getPage(this, ref, caller); }
  createPage(input: PageCreateInput, caller: MemoryCaller): MemoryPage { return createPage(this, input, caller); }
  editPage(ref: string, input: PageEditInput, caller: MemoryCaller): MemoryPage { return editPage(this, ref, input, caller); }
  queryPages(caller: MemoryCaller, input: PageQueryInput): PageQueryResult { return queryPages(this, caller, input); }
  exportPagesMarkdown(caller: MemoryCaller, options: PageListOptions = {}): string { return exportPagesMarkdown(this, caller, options); }
  exportPageMarkdown(ref: string, caller: MemoryCaller): string | undefined { return exportPageMarkdown(this, ref, caller); }
  requestPageRefresh(input: PageRefreshRequest): Promise<EvalJob> { return requestPageRefresh(this, input); }
  enqueueConsolidationJob(input: ConsolidationJobInput): Promise<EvalJob> { return enqueueConsolidationJob(this, input); }
  listConsolidationJobs(filter: { readonly kind?: ConsolidationJobKind | undefined; readonly status?: string | undefined; readonly limit?: number | undefined } = {}): readonly EvalJob[] { return listConsolidationJobs(this, filter); }
  getConsolidationJob(idOrKey: string): EvalJob | undefined { return getConsolidationJob(this, idOrKey); }
  async claimNextConsolidationJob(options: { readonly now?: Date | undefined; readonly leaseMs?: number | undefined; readonly kind?: ConsolidationJobKind | undefined; readonly workerId?: string | undefined } = {}): Promise<EvalJob | undefined> { return claimNextConsolidationJob(this, options); }
  async runConsolidationJobs(options: { readonly now?: Date | undefined; readonly maxJobs?: number | undefined; readonly leaseMs?: number | undefined; readonly timeoutMs?: number | undefined; readonly kind?: ConsolidationJobKind | undefined } = {}): Promise<ConsolidationRunReport> { return runConsolidationJobs(this, options); }
  onPredictionSettled(event: PredictionSettledEvent): Promise<EvalJob> { return onPredictionSettled(this, event); }
  recoverConsolidationOnStartup(): void { recoverConsolidationOnStartup(this); }
  /** @internal Consolidation eval_jobs bridge: execute one derived-view job. */
  async runConsolidationJob(job: EvalJob, nowDate: Date): Promise<unknown> { return executeConsolidationJob(this, job, nowDate); }
  /** @internal Consolidation eval_jobs bridge: mirror terminal/retry job state into derived views. */
  onConsolidationJobUpdated(job: EvalJob): void { syncConsolidationJob(this, job); }
  /** @internal T05 reflection pages provider (T10 pages). */
  searchPagesForReflect(query: string, scopes: readonly MemoryScope[]): readonly PageReflectHit[] { return pageReflectHits(this, query, scopes); }

  /** @internal Host wiring and lifecycle coordination. */
  detachLedger(): void {
    this.retrievalSyncRequested = false;
    try { this.retrievalSyncController?.abort(); } catch { /* already aborted */ }
    this.ledger = undefined;
    registerMemoryServiceLedger(this, undefined);
    this.degraded.add('ledger-unavailable');
  }

  /** @internal Durable capture job helpers used only by the plugin lifecycle. */
  enqueueCaptureJob(job: {
    readonly jobKey: string; readonly kind: string; readonly sessionId: string;
    readonly turn?: number | null | undefined; readonly endSeq?: number | null | undefined;
    readonly payload: Readonly<Record<string, unknown>>;
  }): void {
    const ledger = this.ledger;
    if (ledger === undefined || ledger.isClosed) return;
    try {
      ledger.upsertCaptureJob({
        jobKey: job.jobKey, kind: job.kind, sessionId: job.sessionId,
        ...(job.turn === undefined ? {} : { turn: job.turn }),
        ...(job.endSeq === undefined ? {} : { endSeq: job.endSeq }),
        payloadJson: JSON.stringify(job.payload), now: nowIso(this.clock),
      });
    } catch { /* durable queue failure must not crash background observers */ }
  }
  /** @internal */
  beginCaptureJob(jobKey: string): boolean {
    const ledger = this.ledger;
    if (ledger === undefined) return true;
    try {
      const existing = ledger.getCaptureJob(jobKey);
      if (existing?.status === 'completed') return false;
      return ledger.beginCaptureJob(jobKey, nowIso(this.clock));
    } catch {
      // Let the actual capture path surface/record a closed or failed ledger as a failed job.
      return true;
    }
  }
  /** @internal */
  completeCaptureJob(jobKey: string): void {
    try { this.ledger?.completeCaptureJob(jobKey, nowIso(this.clock)); } catch { /* best effort */ }
  }
  /** @internal */
  failCaptureJob(jobKey: string, errorCode: string): void {
    const code = /^[A-Z][A-Z0-9_]{1,63}$/u.test(errorCode) ? errorCode : 'MEMORY_CAPTURE_FAILED';
    try { this.ledger?.failCaptureJob(jobKey, nowIso(this.clock), code); } catch { /* best effort */ }
  }
  /** @internal */
  listRecoverableCaptureJobs(): readonly {
    readonly jobKey: string; readonly kind: string; readonly sessionId: string;
    readonly turn: number | null; readonly endSeq: number | null; readonly payloadJson: string; readonly attempts: number;
  }[] {
    const ledger = this.ledger;
    if (ledger === undefined) return [];
    try {
      return ledger.listRecoverableCaptureJobs(50).map((row) => ({
        jobKey: row.job_key, kind: row.kind, sessionId: row.session_id, turn: row.turn,
        endSeq: row.end_seq, payloadJson: row.payload_json, attempts: row.attempts,
      }));
    } catch { return []; }
  }

  /**
   * Write-side embedding reconciliation is coalesced and owned by the service background loop.
   * A committed ledger write never waits for external embedding retries; pending vectors remain
   * durable and are retried by the next write/search/refresh or the bounded background pass.
   */
  /** @internal Background write-side vector reconciliation shared with the collaborators. */
  scheduleRetrievalSync(): void {
    if (this.retrieval === undefined || this.ledger === undefined || this.ledger.isClosed) return;
    this.retrievalSyncRequested = true;
    if (this.retrievalSyncTask !== undefined) return;
    const controller = new AbortController();
    this.retrievalSyncController = controller;
    const token = {};
    this.retrievalSyncToken = token;
    const run = (async () => {
      try {
        while (!controller.signal.aborted && this.ledger !== undefined && !this.ledger.isClosed && this.retrievalSyncRequested) {
          this.retrievalSyncRequested = false;
          try { await this.retrieval?.syncEmbeddings(controller.signal); } catch { /* status records the failure */ }
          if (controller.signal.aborted) break;
          const status = getRetrievalStatus(this);
          if (status.vectors.pending > 0 && status.vectors.error !== undefined) break;
        }
      } finally {
        if (this.retrievalSyncToken === token) {
          this.retrievalSyncController = undefined;
          this.retrievalSyncTask = undefined;
          this.retrievalSyncToken = undefined;
        }
        if (this.retrievalSyncRequested && this.ledger !== undefined && !this.ledger.isClosed) {
          this.scheduleRetrievalSync();
        }
      }
    })();
    this.retrievalSyncTask = run;
  }

  /** @internal Wait for write-side/background vector reconciliation (never called by write/tool paths). */
  async whenRetrievalSettled(): Promise<void> {
    while (this.retrievalSyncTask !== undefined) {
      const current = this.retrievalSyncTask;
      await current;
      if (this.retrievalSyncTask === current) break;
    }
  }

  /** @internal Monotonic hard-delete fence observed by in-flight background derivations. */
  getDeletionEpoch(): number {
    return this.deletionEpoch;
  }

  /**
   * @internal Fence background vector work on a hard delete. The current pass is aborted so later
   * batches are not sent; any already in-flight result is re-validated inside the vector write
   * transaction. Surviving pending rows are rescheduled as a fresh pass.
   */
  fenceRetrievalSync(): void {
    this.deletionEpoch += 1;
    if (this.retrievalSyncTask === undefined) return;
    this.retrievalSyncRequested = true;
    try { this.retrievalSyncController?.abort(new Error('memory vector sync fenced by hard delete')); } catch { /* already aborted */ }
  }

  getStatus(): MemoryStatusInfo {
    const ledger = this.ledger;
    const config = this.config;
    const safe = <T>(read: (active: MemoryLedger) => T, fallback: T): T => {
      if (ledger === undefined) return fallback;
      try { return read(ledger); } catch { return fallback; }
    };
    const counts = safe((active) => active.countCommitments(), { active: 0, candidate: 0, total: 0 });
    const skills = safe((active) => active.countSkillsByStatus(), { total: 0, candidate: 0, active: 0, rejected: 0, retracted: 0 });
    const taskExperiences = safe((active) => active.countTaskExperiences(), { total: 0, candidate: 0, promoted: 0 });
    const retrieval = getRetrievalStatus(this);
    let ledgerStatus: ReturnType<MemoryLedger['operationalStatus']> | undefined;
    try { ledgerStatus = ledger?.operationalStatus(); } catch { ledgerStatus = undefined; }
    const degraded = new Set(this.degraded);
    if (ledger === undefined) degraded.add('ledger-unavailable');
    if (ledgerStatus?.closed === true) degraded.add('ledger-unavailable');
    if (ledgerStatus?.failureCode === 'MEMORY_LEDGER_WRITE_FAILED') degraded.add('ledger-write-failed');
    if (ledgerStatus?.failureCode === 'MEMORY_MIGRATION_FAILED') degraded.add('ledger-migration-failed');
    const failureCode = ledgerStatus?.failureCode ?? this.ledgerFailureCode ?? (ledger === undefined ? 'MEMORY_LEDGER_UNAVAILABLE' : null);
    return {
      ready: ledger !== undefined && ledgerStatus?.ready !== false && ledgerStatus?.closed !== true,
      degraded: [...degraded].sort(),
      schemaVersion: ledger?.schemaVersion ?? null,
      counts,
      features: {
        toolsRegistered: this.toolsRegistered,
        skillsProviderRegistered: this.skillsProviderRegistered,
        recallEnabled: config.recallEnabled,
        captureEnabled: config.captureEnabled,
      },
      skills: {
        provider: this.skillProviderName,
        count: safe((active) => active.countSkills(), 0),
        ...skills,
      },
      background: { pending: this.bgPending, completed: this.bgCompleted, failed: this.bgFailed },
      subagents: { active: this.subagentRuns.size, completed: this.subagentCompleted.length },
      taskExperiences,
      consolidation: {
        checks: this.consolidationChecks,
        derivedInvalidations: this.derivedInvalidations,
        lastAt: this.consolidationLastAt,
        expiredObserved: this.expiredObserved,
        artifacts: safe((active) => active.consolidationArtifactStatus(), { total: 0, fresh: 0, stale: 0, latestAt: null }),
      },
      retention: {
        candidateRetentionDays: config.candidateRetentionDays,
        evidenceRetentionDays: config.evidenceRetentionDays,
        consolidationArtifactRetention: config.consolidationArtifactRetention,
      },
      retrieval,
      externalEmbedding: getExternalEmbeddingStatus(this),
      externalRerank: getExternalRerankStatus(this),
      decisionModel: this.getDecisionModelStatus(),
      externalInference: this.getExternalInferenceStatus(),
      automation: {
        captureEnabled: config.captureEnabled,
        recallEnabled: config.recallEnabled,
        capturePaused: !config.captureEnabled,
        recallPaused: !config.recallEnabled,
      },
      storage: {
        ready: ledger !== undefined && ledgerStatus?.ready !== false && ledgerStatus?.closed !== true,
        closed: ledger === undefined || ledgerStatus?.closed === true,
        journalMode: ledgerStatus?.journalMode ?? 'unavailable',
        wal: ledgerStatus?.wal === true,
        busyTimeoutMs: ledgerStatus?.busyTimeoutMs ?? config.busyTimeoutMs,
        backend: ledgerStatus?.backend ?? 'unavailable',
        secureDelete: ledgerStatus?.secureDelete === true,
        walAutocheckpointPages: ledgerStatus?.walAutocheckpointPages ?? WAL_AUTOCHECKPOINT_PAGES,
        checkpointCount: ledgerStatus?.checkpointCount ?? 0,
        checkpointBusyCount: ledgerStatus?.checkpointBusyCount ?? 0,
        lastCheckpointAt: ledgerStatus?.lastCheckpointAt ?? null,
        lastCheckpointBusy: ledgerStatus?.lastCheckpointBusy ?? false,
        schemaVersion: ledger?.schemaVersion ?? null,
        supportedSchemaVersion: CURRENT_SCHEMA_VERSION,
        writesCommitted: ledgerStatus?.writesCommitted ?? 0,
        writesFailed: ledgerStatus?.writesFailed ?? 0,
        lastWriteAt: ledgerStatus?.lastWriteAt ?? null,
        failureCode,
        failureDiagnostic: ledgerStatus?.failureDiagnostic ?? this.ledgerFailureDiagnostic ?? null,
      },
      queues: {
        backgroundPending: this.bgPending,
        backgroundCompleted: this.bgCompleted,
        backgroundFailed: this.bgFailed,
        backgroundQueued: this.bgQueued,
        backgroundActive: this.bgActive,
        extractionQueued: this.bgQueuedByKind.extraction,
        extractionActive: this.bgActiveByKind.extraction,
        taskExperiencePending: this.bgQueuedByKind.task_experience + this.bgActiveByKind.task_experience,
        consolidationPending: this.bgQueuedByKind.consolidation + this.bgActiveByKind.consolidation,
        embeddingsPending: retrieval.vectors.pending,
      },
      budgets: {
        recallLimit: config.recallLimit,
        recallBudgetMs: config.recallBudgetMs,
        extractionTimeoutMs: config.extractionTimeoutMs,
        extractionMaxTokens: config.extractionMaxTokens,
        searchLimit: config.searchLimit,
        maxExcerptChars: config.maxExcerptChars,
        searchCharBudget: config.searchCharBudget,
        searchTokenBudget: config.searchTokenBudget,
        candidateRetentionDays: config.candidateRetentionDays,
        evidenceRetentionDays: config.evidenceRetentionDays,
        externalMaxConcurrency: config.externalMaxConcurrency,
        deepSearchBudgetMs: config.deepSearchBudgetMs,
        embeddingMaxInputChars: config.embeddingMaxInputChars,
        embeddingTimeoutMs: config.embeddingTimeoutMs,
        embeddingBatchSize: config.embeddingBatchSize,
        embeddingMaxRetries: config.embeddingMaxRetries,
        rerankTimeoutMs: config.rerankTimeoutMs,
        rerankMaxRetries: config.rerankMaxRetries,
        rerankMaxCandidates: config.rerankMaxCandidates,
        rerankMaxDocumentChars: config.rerankMaxDocumentChars,
        rerankMaxQueryChars: config.rerankMaxQueryChars,
        busyTimeoutMs: config.busyTimeoutMs,
      },
      services: {
        tools: !degraded.has('missing-service:tools'),
        skills: !degraded.has('missing-service:skills'),
        credentials: !degraded.has('missing-service:credentials'),
        llm: !degraded.has('missing-service:llm'),
      },
    };
  }

  private toConsolidationArtifact(row: ConsolidationArtifactRow): MemoryConsolidationArtifact {
    let refs: MemoryConsolidationInputRef[] = [];
    try {
      const parsed: unknown = JSON.parse(row.input_refs_json);
      if (Array.isArray(parsed)) {
        refs = parsed
          .filter((entry): entry is Record<string, unknown> => entry !== null && typeof entry === 'object' && !Array.isArray(entry))
          .filter((entry) => typeof entry.id === 'string' && entry.id.length > 0 && typeof entry.updatedAt === 'string')
          .slice(0, 12)
          .map((entry) => ({ id: entry.id as string, updatedAt: entry.updatedAt as string }));
      }
    } catch { refs = []; }
    return {
      id: row.id,
      sessionId: row.session_id,
      status: row.status === 'stale' ? 'stale' : 'fresh',
      summary: row.summary,
      generatorVersion: row.generator_version,
      inputRefs: refs,
      ...(row.stale_reason === null ? {} : { staleReason: row.stale_reason }),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  /** Trusted local owner read of bounded derived consolidation artifacts (never authoritative memory). */
  async listConsolidationArtifacts(limit = 20): Promise<readonly MemoryConsolidationArtifact[]> {
    const bounded = Number.isInteger(limit) ? Math.min(100, Math.max(1, limit)) : 20;
    return this.requireLedger().listConsolidationArtifacts(bounded).map((row) => this.toConsolidationArtifact(row));
  }

  /** @internal Host-lifecycle persistence of one bounded derived consolidation artifact. */
  async recordConsolidationArtifact(input: {
    readonly sessionId?: string | undefined;
    readonly summary?: string | undefined;
    readonly generatorVersion?: string | undefined;
    readonly inputRefs?: readonly MemoryConsolidationInputRef[] | undefined;
    readonly deletionEpoch?: number | undefined;
  }): Promise<MemoryConsolidationArtifact | undefined> {
    if (input === null || typeof input !== 'object') return undefined;
    const sessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : '';
    const generatorVersion = typeof input.generatorVersion === 'string' ? input.generatorVersion.trim() : '';
    const rawSummary = typeof input.summary === 'string' ? input.summary.trim() : '';
    if (sessionId.length === 0 || sessionId.length > 128 || generatorVersion.length === 0 || generatorVersion.length > 128 || rawSummary.length === 0) return undefined;
    const summary = boundedText(rawSummary, 2_000);
    if (containsSecretLikeText(summary)) return undefined;
    const seen = new Set<string>();
    const refs: MemoryConsolidationInputRef[] = [];
    if (Array.isArray(input.inputRefs)) {
      for (const ref of input.inputRefs) {
        if (refs.length >= 12) break;
        if (ref === null || typeof ref !== 'object' || typeof ref.id !== 'string' || typeof ref.updatedAt !== 'string') continue;
        const id = ref.id.trim();
        const updatedAt = ref.updatedAt.trim();
        if (id.length === 0 || id.length > 128 || updatedAt.length === 0 || updatedAt.length > 64 || seen.has(id)) continue;
        seen.add(id);
        refs.push({ id, updatedAt });
      }
    }
    const ledger = this.requireLedger();
    const now = nowIso(this.clock);
    const id = this.newId('cons');
    const retention = this.config.consolidationArtifactRetention;
    ledger.transaction(() => {
      // Fence a consolidation that was planned before a hard delete or input revision. Its
      // summary may synthesize text derived from now-deleted or changed inputs, so it is dropped
      // rather than recorded as fresh; the next compaction can derive a new artifact.
      if (input.deletionEpoch !== undefined && input.deletionEpoch !== this.deletionEpoch) return;
      for (const ref of refs) {
        const current = ledger.getCommitment(ref.id);
        if (current === undefined || current.updated_at !== ref.updatedAt) return;
        if (current.status !== 'active' && current.status !== 'candidate') return;
        if (current.sensitivity === 'secret' || containsSecretLikeText(current.content) || containsSecretLikeText(current.excerpt)) return;
        if (current.evidence_id !== null) {
          const evidence = ledger.getEvidence(current.evidence_id);
          if (evidence?.sensitivity === 'secret') return;
        }
      }
      ledger.markConsolidationArtifactsStale(sessionId, 'superseded', now);
      ledger.insertConsolidationArtifact({
        id, session_id: sessionId, status: 'fresh', summary, generator_version: generatorVersion,
        input_refs_json: JSON.stringify(refs), stale_reason: null, created_at: now, updated_at: now,
      });
      ledger.pruneConsolidationArtifacts(retention, MAX_CONSOLIDATION_ARTIFACTS);
    });
    const row = ledger.getConsolidationArtifact(id);
    return row === undefined ? undefined : this.toConsolidationArtifact(row);
  }

  /** @internal Host-wiring hook: the runtime reconciles config/credential changes with the embedding provider. */
  setExternalEmbeddingRuntime(runtime: { readonly refresh: () => Promise<void>; readonly idle: () => Promise<void> } | undefined): void {
    this.externalEmbeddingRuntime = runtime;
  }

  /** @internal Host-wiring hook for the optional rerank provider runtime. */
  setExternalRerankRuntime(runtime: { readonly refresh: () => Promise<void>; readonly idle: () => Promise<void> } | undefined): void {
    this.externalRerankRuntime = runtime;
  }

  /** @internal Wait for provider reconciliation and the coalesced background vector sync started so far. */
  async whenExternalEmbeddingsSettled(): Promise<void> {
    if (this.externalEmbeddingRuntime !== undefined) await this.externalEmbeddingRuntime.idle();
    if (this.externalRerankRuntime !== undefined) await this.externalRerankRuntime.idle();
    await this.whenRetrievalSettled();
  }

  /** Content-free external inference observability counters and limiter state. */
  getExternalInferenceStatus(): ExternalInferenceStatus {
    return this.externalInferenceMonitor.status();
  }

  /** @internal Record one sanitized external inference outcome for status/metrics. */
  recordExternalInference(event: ExternalInferenceEvent): void {
    try { this.externalInferenceMonitor.record(event); } catch { /* observability is best effort */ }
  }

  /** @internal Attach (or clear) the optional rerank provider used only by explicit deep search. */
  async setRerankProvider(provider: MemoryRerankProvider | undefined): Promise<void> {
    this.rerankProvider = provider;
  }

  /** @internal Host-wiring hook: shared background LLM runtime for extraction, consolidation and skill drafts. */
  setBackgroundLlmRuntime(runtime: BackgroundLlmRuntime | undefined): void {
    this.backgroundLlmRuntime = runtime;
  }

  /** @internal */
  getBackgroundLlmRuntime(): BackgroundLlmRuntime | undefined {
    return this.backgroundLlmRuntime;
  }

  async whenIdle(): Promise<void> {
    if (this.backgroundDrain !== undefined) await this.backgroundDrain();
    await this.whenRetrievalSettled();
  }

  /** True when a completed turn (or any other extraction run) is already durable in the ledger. */
  hasExtractionRun(runKey: string): boolean {
    const ledger = this.ledger;
    if (ledger === undefined) return false;
    try {
      return ledger.getExtractionRun(runKey) !== undefined;
    } catch {
      return false;
    }
  }

  getSubagentRuns(): readonly MemorySubagentRun[] {
    return [...[...this.subagentRuns.values()].map((run) => ({ ...run })), ...this.subagentCompleted.map((run) => ({ ...run }))];
  }

  // ---- task experiences (local subagent activations) ----

  /** @internal Synchronous durable-idempotency probe used by background task-experience capture. */
  hasTaskExperience(childSessionId: string, runId: string): boolean {
    return hasTaskExperience(this, childSessionId, runId);
  }

  async getTaskExperienceForCaller(id: string, caller: MemoryCaller): Promise<TaskExperienceRecord | undefined> {
    return getTaskExperienceForCaller(this, id, caller);
  }

  /** Persist one activation's task experience atomically and idempotently by (childSessionId, runId). */
  async recordTaskExperience(input: TaskExperienceRecordInput): Promise<{ inserted: boolean; record?: TaskExperienceRecord }> {
    return recordTaskExperience(this, input);
  }

  async searchTaskExperiencesForCaller(
    query: string,
    caller: MemoryCaller,
    options: TaskExperienceCallerSearchOptions = {},
  ): Promise<TaskExperienceSearchResult> {
    return searchTaskExperiencesForCaller(this, query, caller, options);
  }

  /**
   * Explicit promotion gate for a task experience. A task experience never becomes active on its
   * own: either a verified rule or explicit user confirmation is required to create the separate
   * project/task commitment.
   */
  async promoteTaskExperience(
    input: TaskExperiencePromotionInput,
    caller: MemoryCaller,
  ): Promise<TaskExperiencePromotionResult> {
    return promoteTaskExperience(this, input, caller);
  }

  /** Versioned controlled predicate policy registry (public contract, read-only). */
  listPredicatePolicies(): readonly PredicatePolicy[] {
    return listPredicatePolicies();
  }

  listPredicatePolicyVersions(predicate: string): readonly PredicatePolicy[] {
    if (typeof predicate !== 'string' || predicate.length === 0) return [];
    return listPredicatePolicyVersions(predicate);
  }

  getPredicatePolicy(predicate: string, version?: string): PredicatePolicy | undefined {
    if (typeof predicate !== 'string' || predicate.length === 0) return undefined;
    return getPredicatePolicy(predicate, version);
  }

  // ---- commitments and evidence ----

  /**
   * Policy-gated proposal path. Defaults to a candidate; only an explicit attemptAutoActivate with a
   * controlled predicate, direct-user origin/trust, normal sensitivity and linked evidence may become
   * active. A blocked attempt is still stored as a candidate with its reasons and audit revision.
   */
  async proposeCommitment(input: CommitmentProposal, caller: MemoryCaller): Promise<RememberResult> {
    const result = await proposeCommitment(this, input, caller);
    if (result.record !== undefined) indexCommitmentEntities(this, result.record);
    return result;
  }

  async rememberCandidate(input: RememberInput, caller: MemoryCaller): Promise<RememberResult> {
    const result = await rememberCandidate(this, input, caller);
    if (result.record !== undefined) indexCommitmentEntities(this, result.record);
    return result;
  }

  async search(
    query: MemorySearchQuery,
    caller: MemoryCaller,
    options: { readonly localOnly?: boolean | undefined } = {},
  ): Promise<MemorySearchResult> {
    return search(this, query, caller, options);
  }

  async get(
    id: string,
    caller: MemoryCaller,
    options: { readonly scope: MemoryScopeFilter; readonly includeHistory?: boolean | undefined; readonly asOf?: string | undefined },
  ): Promise<MemoryRecord | undefined> {
    return get(this, id, caller, options);
  }

  async listForReview(query: MemoryReviewQuery, caller: MemoryCaller): Promise<readonly MemoryRecord[]> {
    return listForReview(this, query, caller);
  }

  async confirm(
    id: string,
    reason: string,
    caller: MemoryCaller,
    scope: MemoryScopeFilter,
  ): Promise<MemoryMutationResult> {
    return confirm(this, id, reason, caller, scope);
  }

  async reject(
    id: string,
    reason: string,
    caller: MemoryCaller,
    scope: MemoryScopeFilter,
  ): Promise<MemoryMutationResult> {
    return reject(this, id, reason, caller, scope);
  }

  /** Withdraw trust in a commitment (distinct from rejection, archival and deletion). */
  async retract(
    id: string,
    reason: string,
    caller: MemoryCaller,
    scope: MemoryScopeFilter,
  ): Promise<MemoryMutationResult> {
    return retract(this, id, reason, caller, scope);
  }

  /** Archive a commitment so it is no longer current, keeping its history readable. */
  async archive(
    id: string,
    reason: string,
    caller: MemoryCaller,
    scope: MemoryScopeFilter,
  ): Promise<MemoryMutationResult> {
    return archive(this, id, reason, caller, scope);
  }

  /**
   * Apply the configurable retention policy with the injected clock: unconfirmed candidates expire
   * after `candidateRetentionDays` (validity closed + retention_status expired + audit revision) and
   * evidence excerpts are cleared after `evidenceRetentionDays` (metadata/hash survive). Active
   * commitments never get a fixed TTL from this sweep.
   */
  async runRetention(): Promise<MemoryRetentionReport> {
    return runRetention(this);
  }

  // ---- hard delete (forget) and contentless audit ----

  /**
   * Scoped forget: the same transactional hard-delete cascade as the owner console, limited to a
   * commitment visible in the caller's host-resolved scope. Idempotent once the audit row exists.
   */
  async forget(
    id: string,
    reason: string,
    caller: MemoryCaller,
    scope: MemoryScopeFilter,
  ): Promise<MemoryDeletionResult> {
    return forget(this, id, reason, caller, scope);
  }

  /** Trusted local owner console hard delete (Settings page). Idempotent and contentless in audit. */
  async forgetForOwnerConsole(id: string, reason?: string): Promise<MemoryDeletionResult> {
    return forgetForOwnerConsole(this, id, reason);
  }

  /** Contentless deletion audit, newest first. Contains ids, scope, actor, fixed reason code and numeric counts only. */
  async listDeletionAudit(limit = 100): Promise<readonly MemoryDeletionAuditEntry[]> {
    return listDeletionAudit(this, limit);
  }

  async getDeletionAudit(commitmentId: string): Promise<MemoryDeletionAuditEntry | undefined> {
    return getDeletionAudit(this, commitmentId);
  }

  // ---- export / import / plugin-owned export & local backup copies ----

  /** Pure export of the current ledger (all statuses, history included, never secrets, never stored). */
  async exportMemories(): Promise<MemoryExportPayload> {
    return exportMemories(this);
  }

  /** Persist a plugin-owned export copy. Any later hard delete rewrites this copy to remove the target. */
  async createExport(): Promise<MemoryExportCopy> {
    return createExport(this);
  }

  /** Persist a local backup snapshot of the ledger. It is stored in the plugin data directory and rewritable on delete. */
  async createLocalBackup(): Promise<MemoryExportCopy> {
    return createLocalBackup(this);
  }

  async listExportCopies(): Promise<readonly MemoryExportCopySummary[]> {
    return listExportCopies(this);
  }

  async getExportCopy(id: string): Promise<MemoryExportCopy | undefined> {
    return getExportCopy(this, id);
  }

  async deleteExportCopy(id: string): Promise<boolean> {
    return deleteExportCopy(this, id);
  }

  /** Validate and import a previously exported payload all-or-nothing; never accepts secrets. */
  async importMemories(payload: unknown): Promise<MemoryImportResult> {
    return importMemories(this, payload);
  }

  /** JSON-string entry used by the Settings page Remote descriptor. Validation errors never echo content. */
  async importMemoriesJson(json: string): Promise<MemoryImportResult> {
    return importMemoriesJson(this, json);
  }

  /** Read the immutable state-transition audit, optionally following the supersedes chain. */
  async getAudit(
    id: string,
    caller: MemoryCaller,
    options: { readonly scope: MemoryScopeFilter; readonly includeChain?: boolean | undefined },
  ): Promise<readonly MemoryAuditEntry[] | undefined> {
    return getAudit(this, id, caller, options);
  }

  /** Scoped public read of every conflict adjudication touching the caller's visible commitments. */
  async listConflictAdjudications(
    caller: MemoryCaller,
    options: { readonly scope: MemoryScopeFilter; readonly commitmentId?: string | undefined; readonly limit?: number | undefined },
  ): Promise<readonly MemoryConflictAdjudication[]> {
    return listConflictAdjudications(this, caller, options);
  }

  /** Trusted local owner console adjudication list (Settings page). */
  async listConflictAdjudicationsForOwnerConsole(limit = 100): Promise<readonly MemoryConflictAdjudication[]> {
    return listConflictAdjudicationsForOwnerConsole(this, limit);
  }

  /** Read one append-only evidence row within the caller's visible scope. */
  async getEvidence(
    evidenceId: string,
    caller: MemoryCaller,
    options: { readonly scope: MemoryScopeFilter },
  ): Promise<MemoryEvidenceRef | undefined> {
    return getEvidence(this, evidenceId, caller, options);
  }

  // ---- Memory Envelope: explicit versioned ingest and scoped audit reads (#31) ----

  /** Validate and atomically persist a version-1 envelope, its non-empty blocks and their evidence. */
  async ingestEnvelope(input: MemoryEnvelopeInput, caller: MemoryCaller): Promise<MemoryEnvelopeIngestResult> {
    const result = await ingestEnvelope(this, input, caller);
    if (result.ok && result.envelope !== undefined) {
      try {
        const scope = result.envelope.scope;
        void this.enqueueConsolidationJob({ kind: 'observation_refresh', jobKey: 'observation_refresh:evidence_changed:' + result.envelope.id, scope }).catch(() => undefined);
        void this.requestPageRefresh({ trigger: 'evidence_changed', scope, sourceRef: 'envelope:' + result.envelope.id, jobKey: 'page_refresh:evidence_changed:' + result.envelope.id }).catch(() => undefined);
      } catch { /* evidence-change scheduling is fail-open */ }
    }
    return result;
  }

  /** Read one envelope (blocks and evidence ids) inside the caller's host-visible scope. */
  async getEnvelope(id: string, caller: MemoryCaller): Promise<MemoryEnvelope | undefined> {
    return getEnvelope(this, id, caller);
  }

  /** Bounded newest-first envelope listing for the caller's visible scopes. */
  async listEnvelopes(caller: MemoryCaller, options: MemoryEnvelopeListOptions = {}): Promise<readonly MemoryEnvelope[]> {
    return listEnvelopes(this, caller, options);
  }

  /** Mark one visible envelope stale; repeated calls preserve the first reason and never rewrite content. */
  async markEnvelopeStale(id: string, reason: string, caller: MemoryCaller): Promise<MemoryEnvelopeStaleResult> {
    return markEnvelopeStale(this, id, reason, caller);
  }

  /**
   * Explicitly forget one visible envelope when no commitment still references its evidence.
   * Deletes the envelope, its blocks, linked evidence and plugin-owned export/backup copies in one
   * transaction; referenced envelopes are refused with zero partial deletion and invisible ids
   * are indistinguishable from missing ones. Original sources are never modified.
   */
  async forgetEnvelope(id: string, caller: MemoryCaller): Promise<MemoryEnvelopeForgetResult> {
    return forgetEnvelope(this, id, caller);
  }

  /**
   * User correction: create a new active commitment in the same scope, link it to the prior evidence
   * and mark the old record superseded. The old row/content/evidence are never physically rewritten.
   */
  async correct(
    id: string,
    correction: MemoryCorrectionInput,
    caller: MemoryCaller,
    scope: MemoryScopeFilter,
  ): Promise<MemoryMutationResult> {
    return correct(this, id, correction, caller, scope);
  }

  /** Rebuild the derived FTS5, vector and graph indexes from the authoritative ledger. */
  async rebuildRetrievalIndex(): Promise<RetrievalRebuildReport> {
    return rebuildRetrievalIndex(this);
  }

  /** Read-only verification that every derived index still matches the authoritative ledger. */
  async verifyRetrievalConsistency(): Promise<RetrievalConsistencyReport> {
    return verifyRetrievalConsistency(this);
  }

  /**
   * Bounded storage maintenance: always checkpoints/truncates the WAL; compact:true additionally
   * VACUUMs outside any transaction (O(database size)). Concurrent readers are reported as warnings,
   * never thrown after a committed delete. Callers can schedule this after bulk deletions.
   */
  async runStorageMaintenance(options: { readonly compact?: boolean | undefined } = {}): Promise<MemoryStorageMaintenanceReport> {
    return this.requireLedger().maintain({ compact: options.compact === true });
  }

  /** Settings/Plugins page action: rebuild derived FTS5, vec0 and graph indexes from the ledger. */
  async rebuildRetrievalIndexForPage(): Promise<RetrievalRebuildReport> {
    return rebuildRetrievalIndexForPage(this);
  }

  /** Settings/Plugins page action: verify derived index consistency with the ledger. */
  async verifyRetrievalConsistencyForPage(): Promise<RetrievalConsistencyReport> {
    return verifyRetrievalConsistencyForPage(this);
  }

  /** Configure (or clear) the optional query-embedding provider; switching spaces marks old vectors stale. */
  async setEmbeddingProvider(provider: MemoryEmbeddingProvider | undefined): Promise<MemoryRetrievalStatus> {
    return setEmbeddingProvider(this, provider);
  }

  /** Full vector recompute for the current embedding provider; old spaces stay marked stale. */
  async recomputeVectors(): Promise<MemoryRetrievalStatus> {
    return recomputeVectors(this);
  }

  /** Non-sensitive external embedding configuration and per-scope inference gates. */
  getExternalEmbeddingStatus(): MemoryExternalEmbeddingStatus {
    return getExternalEmbeddingStatus(this);
  }

  /** Non-sensitive rerank configuration, budgets and per-scope inference gates. */
  getExternalRerankStatus(): MemoryExternalRerankStatus {
    return getExternalRerankStatus(this);
  }
  getRetrievalStatus(): MemoryRetrievalStatus {
    return getRetrievalStatus(this);
  }

  listVectorMetadata(): readonly MemoryVectorEntry[] {
    return listVectorMetadata(this);
  }

  /** Add an explicit typed relation between commitments or entity node ids. */
  async relate(input: MemoryRelationInput, caller: MemoryCaller): Promise<MemoryRelation> {
    return relate(this, input, caller);
  }

  /** Explicit relations visible to this caller (commitment endpoints must be in visible scopes). */
  listRelations(caller: MemoryCaller): readonly MemoryRelation[] {
    return listRelations(this, caller);
  }

  /** Trusted local owner console search (Settings page): same filtered FTS5 retrieval across every scope. */
  async searchForOwnerConsole(input: MemoryOwnerSearchQuery): Promise<MemorySearchResult> {
    return searchForOwnerConsole(this, input);
  }

  /** Typert Remote wrapper used by the native Settings page. */
  async searchMemories(query: string, kind: string, scope: string, includeHistory: boolean, limit: number): Promise<MemorySearchResult> {
    return searchMemories(this, query, kind, scope, includeHistory, limit);
  }

  /** Trusted local owner console listing (Settings page); model callers use scoped listForReview. */
  async listForOwnerConsole(limit = 50): Promise<readonly MemoryRecord[]> {
    return listForOwnerConsole(this, limit);
  }

  /** Trusted local owner review queue: candidates and disputed records, with audit revisions. */
  async listReviewQueueForOwnerConsole(limit = 50): Promise<readonly MemoryRecord[]> {
    return listReviewQueueForOwnerConsole(this, limit);
  }

  /** Trusted local owner detail read with its immutable revision history. */
  async getMemoryForOwnerConsole(id: string): Promise<MemoryRecord | undefined> {
    return getMemoryForOwnerConsole(this, id);
  }

  /** Trusted local owner console confirmation (Settings page); model callers use scoped confirm. */
  async confirmForOwnerConsole(id: string, reason = 'user_confirmed'): Promise<MemoryMutationResult> {
    if (typeof id !== 'string' || id.length === 0 || id.length > 128) {
      return { ok: false, code: 'MEMORY_INVALID_INPUT', reason: 'memory id must be a non-empty bounded string' };
    }
    const ledger = this.requireLedger();
    const row = ledger.getCommitment(id);
    if (row === undefined) return { ok: false, code: 'MEMORY_NOT_FOUND', reason: 'memory not found' };
    const allKeys = new Set(ledger.listCommitments().map((entry) => scopeKeyOfRow(entry)));
    return applyConfirm(this, ledger, row, reason, allKeys);
  }

  private ownerCallerForRow(row: CommitmentRow): MemoryCaller {
    return {
      userId: row.scope_type === 'user' ? row.scope_id : 'owner',
      ...(row.scope_type === 'project' ? { projectId: row.scope_id } : {}),
      ...(row.scope_type === 'session' ? { sessionId: row.scope_id } : {}),
      ...(row.scope_type === 'task' ? { taskId: row.scope_id } : {}),
    };
  }

  /** Trusted local owner console rejection (Settings page); model callers use scoped reject. */
  async rejectForOwnerConsole(id: string, reason = 'user_rejected'): Promise<MemoryMutationResult> {
    if (typeof id !== 'string' || id.length === 0 || id.length > 128) {
      return { ok: false, code: 'MEMORY_INVALID_INPUT', reason: 'memory id must be a non-empty bounded string' };
    }
    const ledger = this.requireLedger();
    const row = ledger.getCommitment(id);
    if (row === undefined) return { ok: false, code: 'MEMORY_NOT_FOUND', reason: 'memory not found' };
    return applyReject(this, ledger, row, reason);
  }

  /** Trusted local owner console retraction (Settings page); distinct from rejection and deletion. */
  async retractForOwnerConsole(id: string, reason = 'user_retracted'): Promise<MemoryMutationResult> {
    if (typeof id !== 'string' || id.length === 0 || id.length > 128) {
      return { ok: false, code: 'MEMORY_INVALID_INPUT', reason: 'memory id must be a non-empty bounded string' };
    }
    const ledger = this.requireLedger();
    const row = ledger.getCommitment(id);
    if (row === undefined) return { ok: false, code: 'MEMORY_NOT_FOUND', reason: 'memory not found' };
    return applyTerminalTransition(this, ledger, row, 'retracted', reason);
  }

  /** Trusted local owner console correction (Settings page); model callers use scoped correct. */
  async correctForOwnerConsole(id: string, content: string, reason = 'user_correction'): Promise<MemoryMutationResult> {
    if (typeof id !== 'string' || id.length === 0 || id.length > 128) {
      return { ok: false, code: 'MEMORY_INVALID_INPUT', reason: 'memory id must be a non-empty bounded string' };
    }
    const ledger = this.requireLedger();
    const row = ledger.getCommitment(id);
    if (row === undefined) return { ok: false, code: 'MEMORY_NOT_FOUND', reason: 'memory not found' };
    return correct(this, id, { content, reason }, this.ownerCallerForRow(row), normalizeScopeType(row.scope_type));
  }

  // ---- memory skills: review state machine lives in skill-review.ts; host files in plugin data dir ----

  /** Draft a review candidate from a successful task experience (never publishes a file). */
  async draftMemorySkillFromTaskExperience(input: MemorySkillDraftInput): Promise<MemorySkillRecord> {
    return draftMemorySkillFromTaskExperience(this, input);
  }

  async confirmMemorySkill(id: string, options: MemorySkillConfirmOptions = {}): Promise<MemorySkillRecord> {
    return confirmMemorySkill(this, id, options);
  }

  async updateMemorySkill(id: string, patch: MemorySkillUpdateInput, reason?: string): Promise<MemorySkillRecord> {
    return updateMemorySkill(this, id, patch, reason);
  }

  async setMemorySkillModelInvocable(id: string, allowed: boolean, reason?: string): Promise<MemorySkillRecord> {
    return setMemorySkillModelInvocable(this, id, allowed, reason);
  }

  async rejectMemorySkill(id: string, reason?: string): Promise<MemorySkillRecord> {
    return rejectMemorySkill(this, id, reason);
  }

  async retractMemorySkill(id: string, reason?: string): Promise<MemorySkillRecord> {
    return retractMemorySkill(this, id, reason);
  }

  async listMemorySkills(): Promise<readonly MemorySkillSummary[]> {
    return listMemorySkills(this);
  }

  async listMemorySkillRecords(limit = 100): Promise<readonly MemorySkillRecord[]> {
    return listMemorySkillRecords(this, limit);
  }

  async getMemorySkill(idOrName: string): Promise<MemorySkillRecord | undefined> {
    return getMemorySkill(this, idOrName);
  }

  async getMemorySkillAudit(idOrName: string): Promise<readonly MemorySkillAuditEntry[]> {
    return getMemorySkillAudit(this, idOrName);
  }

  // ---- procedural skills: trusted task experience -> program rule -> trustTier skill (Spec #37 T13) ----
  async draftAutomatedMemorySkill(input: AutomatedMemorySkillDraftInput): Promise<AutomatedMemorySkillDraftResult> { return draftAutomatedMemorySkill(this, input); }
  recordMemorySkillReuse(input: MemorySkillReuseInput): MemorySkillReuseResult { return recordMemorySkillReuse(this, input); }
  async mergeMemorySkills(input: MemorySkillMergeInput): Promise<MemorySkillMergeResult> { return mergeMemorySkills(this, input); }
  listMemorySkillVersions(skillId: string, limit = 100): readonly MemorySkillVersion[] { return listMemorySkillVersions(this, skillId, limit); }
  rollbackMemorySkill(idOrName: string, version: number, reason?: string): MemorySkillRecord { return rollbackMemorySkill(this, idOrName, version, reason); }
  revokeMemorySkill(idOrName: string, reason = 'revoked_by_user'): MemorySkillRecord { return revokeMemorySkill(this, idOrName, reason); }
  async listMemorySkillsForCaller(caller: MemoryCaller, limit = 100): Promise<readonly MemorySkillSummary[]> { return listMemorySkillsForCaller(this, caller, limit); }
  getProceduralRuleForSkill(idOrName: string): ProceduralRuleRecord | undefined { return getProceduralRuleForSkill(this, idOrName); }
  async listProceduralRules(caller: MemoryCaller, limit = 100): Promise<readonly ContextMemoryRecord[]> { return (await listMemoryRecords(this, caller, { recordKind: 'rule', limit })).filter((record) => record.memoryType === 'procedure' || record.memoryType === 'rule'); }
  async forgetMemorySkill(idOrName: string, reason: string, caller: MemoryCaller): Promise<{ readonly ok: boolean; readonly code?: string; readonly skillId?: string; readonly deleted: boolean }> { return forgetProceduralMemorySkill(this, idOrName, reason, caller); }
  listMemorySkillDeletionAudit(limit = 100): readonly MemorySkillDeletionAuditEntry[] { return listMemorySkillDeletionAudit(this, limit); }

  /** Background capture: persist one completed turn's candidates and evidence atomically and idempotently. */
  async ingestTurn(input: {
    readonly runKey: string;
    readonly sessionId: string;
    readonly turn: number;
    readonly taskId?: string | undefined;
    readonly cwd?: string | undefined;
    readonly projectId?: string | undefined;
    readonly captureInfo?: SessionLogCaptureInfo | undefined;
    readonly candidates: readonly {
      readonly kind: MemoryKind;
      readonly content: string;
      readonly scopeType: 'user' | 'project' | 'session' | 'task';
      readonly seq: number;
      readonly messageId: string;
      readonly eventTime: number;
      readonly sourceTrust: string;
      readonly predicate?: string | undefined;
      readonly policyVersion?: string | undefined;
      readonly origin?: string | undefined;
      readonly sensitivity?: MemorySensitivity | undefined;
      readonly attemptAutoActivate?: boolean | undefined;
      readonly derivation?: {
        readonly origin?: string | undefined;
        readonly generatorVersion?: string | undefined;
        readonly premiseIds?: readonly string[] | undefined;
        readonly inference?: boolean | undefined;
      } | undefined;
      readonly confidence?: number | undefined;
      readonly entrenchment?: number | undefined;
      readonly salience?: number | undefined;
      readonly sourceKind?: string | undefined;
    }[];
  }): Promise<{ readonly evidence: number; readonly candidates: number }> {
    return ingestTurn(this, input);
  }

  // ---- Typert Remote methods exposed to the Settings page ----

  // ---- Context-rich MemoryRecord public seam (Spec #37 T03) ----

  /** Admit a context-rich record; task-progress statements route only to TaskState. */
  async admitMemoryRecord(input: MemoryRecordAdmissionInput, caller: MemoryCaller): Promise<MemoryRecordAdmissionResult> {
    const result = await admitMemoryRecord(this, input, caller);
    if (result.record !== undefined && result.accepted) {
      indexRecordEntities(this, result.record);
      try { autoAdjudicateNewRecord(this, result.record, caller); } catch { /* automatic cross-claim reconciliation is fail-open */ }
    }
    return result;
  }

  /** Append an immutable revision under the same stable logicalId. */
  async reviseMemoryRecord(input: MemoryRecordRevisionInput, caller: MemoryCaller): Promise<MemoryRecordAdmissionResult> {
    return reviseMemoryRecord(this, input, caller);
  }

  /** Merge two or more visible source versions into a new logical record with provenance.mergedFrom. */
  async mergeMemoryRecords(input: MemoryRecordMergeInput, caller: MemoryCaller): Promise<MemoryRecordAdmissionResult> {
    return mergeMemoryRecords(this, input, caller);
  }

  /** Resolve a logicalId (latest or explicit version) or an immutable versionId inside caller scope. */
  async getMemoryRecord(ref: string, caller: MemoryCaller, options: MemoryRecordReadOptions = {}): Promise<ContextMemoryRecord | undefined> {
    return getMemoryRecord(this, ref, caller, options);
  }

  async listMemoryRecords(caller: MemoryCaller, options: MemoryRecordListOptions = {}): Promise<readonly ContextMemoryRecord[]> {
    return listMemoryRecords(this, caller, options);
  }

  async getMemoryUnitView(ref: string, caller: MemoryCaller, options: MemoryRecordReadOptions = {}): Promise<MemoryUnitView | undefined> {
    return getMemoryUnitView(this, ref, caller, options);
  }

  async listMemoryUnitViews(caller: MemoryCaller, options: MemoryRecordListOptions = {}): Promise<readonly MemoryUnitView[]> {
    return listMemoryUnitViews(this, caller, options);
  }

  /** Ephemeral task-state read path; progress statements never appear in memory records or views. */
  async listTaskStates(caller: MemoryCaller, options: TaskStateListOptions = {}): Promise<readonly TaskState[]> {
    return listTaskStates(this, caller, options);
  }

  /** Contentless secret/PII block/redact audit, scoped to the caller. */
  async listMemoryRecordPrivacyAudit(caller: MemoryCaller, options: MemoryRecordPrivacyAuditOptions = {}): Promise<readonly MemoryRecordPrivacyAuditEntry[]> {
    return listMemoryRecordPrivacyAudit(this, caller, options);
  }

  /** Explicit user/host hard delete of a logical record and all its versions; rewrites export copies. */
  async forgetMemoryRecord(ref: string, reason: string, caller: MemoryCaller, scope?: MemoryScopeFilter): Promise<MemoryRecordDeletionResult> {
    return forgetMemoryRecord(this, ref, reason, caller, scope);
  }

  // ---- correction/retraction proposals, forget requests and cascade deletion (Spec #37 T08) ----
  async memoryCorrect(input: MemoryCorrectionProposalInput, caller: MemoryCaller): Promise<MemoryCorrectionProposalResult> { return memoryCorrect(this, input, caller); }
  async memoryRetract(input: MemoryRetractionProposalInput, caller: MemoryCaller): Promise<MemoryCorrectionProposalResult> { return memoryRetract(this, input, caller); }
  /** Natural user correction: an explicit user statement is a high-authority correction. */
  async userCorrectMemoryRecord(input: MemoryCorrectionProposalInput, caller: MemoryCaller): Promise<MemoryCorrectionProposalResult> { return userCorrectMemoryRecord(this, input, caller); }
  async userRetractMemoryRecord(input: MemoryRetractionProposalInput, caller: MemoryCaller): Promise<MemoryCorrectionProposalResult> { return userRetractMemoryRecord(this, input, caller); }
  async hostCorrectMemoryRecord(input: MemoryCorrectionProposalInput, caller: MemoryCaller): Promise<MemoryCorrectionProposalResult> { return hostCorrectMemoryRecord(this, input, caller); }
  async hostRetractMemoryRecord(input: MemoryRetractionProposalInput, caller: MemoryCaller): Promise<MemoryCorrectionProposalResult> { return hostRetractMemoryRecord(this, input, caller); }
  listMemoryCorrectionProposals(caller: MemoryCaller, filter: MemoryCorrectionProposalFilter = {}): readonly MemoryCorrectionProposal[] { return listMemoryCorrectionProposals(this, caller, filter); }
  getMemoryCorrectionProposal(id: string, caller: MemoryCaller): MemoryCorrectionProposal | undefined { return getMemoryCorrectionProposal(this, id, caller); }
  async memoryForgetRequest(input: MemoryForgetRequestInput, caller: MemoryCaller): Promise<MemoryForgetRequestResult> { return memoryForgetRequest(this, input, caller); }
  /** A model hard-forget attempt: always denied; leaves only a pending request. */
  async memoryForget(input: MemoryForgetRequestInput, caller: MemoryCaller): Promise<MemoryForgetAttemptResult> { return memoryForgetAttempt(this, input, caller); }
  listMemoryForgetRequests(caller: MemoryCaller, filter: MemoryForgetRequestFilter = {}): readonly MemoryForgetRequest[] { return listMemoryForgetRequests(this, caller, filter); }
  getMemoryForgetRequest(id: string, caller: MemoryCaller): MemoryForgetRequest | undefined { return getMemoryForgetRequest(this, id, caller); }
  /** Owner/host release of a pending forget request: runs the full hard-delete cascade. */
  async releaseMemoryForgetRequest(requestId: string, actor = 'owner'): Promise<MemoryForgetReleaseResult> { return releaseMemoryForgetRequest(this, requestId, actor); }
  async rejectMemoryForgetRequest(requestId: string, actor = 'owner', reason = 'rejected by owner/host'): Promise<MemoryForgetRequestResult> { return rejectMemoryForgetRequest(this, requestId, actor, reason); }
  /** Delete evaluation/derived data for one task/session (never durable memory records or evidence). */
  deleteTaskData(taskId: string, caller: MemoryCaller): MemoryTaskDataDeletionResult { return deleteTaskData(this, taskId, caller); }
  deleteSessionData(sessionId: string, caller: MemoryCaller): MemoryTaskDataDeletionResult { return deleteSessionData(this, sessionId, caller); }
  listMemoryCascadeAudits(caller: MemoryCaller, filter: MemoryCascadeAuditFilter = {}): readonly MemoryCascadeAudit[] { return listMemoryCascadeAudits(this, caller, filter); }
  listMemoryRecordDeletionAudits(caller: MemoryCaller, filter: MemoryRecordDeletionAuditFilter = {}): readonly MemoryRecordDeletionAuditEntry[] { return listMemoryRecordDeletionAudits(this, caller, filter); }


  // ---- promotion policy engine, autonomy budget and ClarificationGate (Spec #37 T06) ----
  recordVerificationEvidence(input: VerificationEvidenceInput): VerificationEvidenceResult {
    const result = recordVerificationEvidence(this, input);
    syncMemorySkillsForRule(this, result.record.logicalId);
    return result;
  }
  listPolicyDecisions(filter: PolicyDecisionFilter = {}): readonly PolicyDecision[] { return listPolicyDecisions(this, filter); }
  listPolicyEvidence(filter: PolicyEvidenceFilter = {}): readonly PromotionEvidenceRecord[] { return listPolicyEvidence(this, filter); }
  getPolicyState(memoryVersionId: string): PolicyState | undefined { return getPolicyState(this, memoryVersionId); }
  reportAutonomyState(input: AutonomyStateInput): AutonomyState { return reportAutonomyState(this, input); }
  getAutonomyState(scope: MemoryScopeInput | { readonly type?: unknown; readonly id?: unknown }): AutonomyState { return getAutonomyState(this, scope); }
  getZeroQuestionPolicy(): ZeroQuestionPolicy { return getZeroQuestionPolicy(this); }
  requestClarificationGate(input: ClarificationGateRequest): ClarificationGateRequestResult { return requestClarificationGate(this, input); }
  respondClarificationGate(id: string, response: ClarificationGateResponseInput): ClarificationGate { return respondClarificationGate(this, id, response); }
  expireClarificationGates(): readonly ClarificationGate[] { return expireClarificationGates(this); }
  closeClarificationGate(id: string): ClarificationGate { return closeClarificationGate(this, id); }
  getClarificationGate(id: string): ClarificationGate | undefined { return getClarificationGate(this, id); }
  listClarificationGates(filter: ClarificationGateFilter = {}): readonly ClarificationGate[] { return listClarificationGates(this, filter); }
  clarificationGateAllowsIrreversibleAction(gate: ClarificationGate): boolean { return clarificationGateAllowsIrreversibleAction(gate); }
  migrateLegacyPolicyState(): LegacyPolicyMigrationReport { return migrateLegacyPolicyState(this); }
  listLegacyPolicyAudits(filter: { readonly legacyStatus?: string | undefined } = {}): readonly LegacyPolicyAudit[] { return listLegacyPolicyAudits(this, filter); }

  // ---- host verification service, verification_runs and per-rule validation lifecycle (Spec #37 T07) ----
  setHostVerificationService(service: HostVerificationService | undefined): HostVerificationStatus { return setHostVerificationService(this, service); }
  getHostVerificationStatus(): HostVerificationStatus { return getHostVerificationStatus(this); }
  registerHostVerificationCommands(templates: readonly HostVerificationCommandTemplate[]): readonly HostVerificationCommandTemplate[] { return registerHostVerificationCommands(this, templates); }
  listHostVerificationCommands(): readonly HostVerificationCommandTemplate[] { return listHostVerificationCommands(this); }
  registerVerificationScopeRoot(input: VerificationScopeRootInput): VerificationScopeRoot { return registerVerificationScopeRoot(this, input); }
  listVerificationScopeRoots(): readonly VerificationScopeRoot[] { return listVerificationScopeRoots(this); }
  registerValidationContract(input: ValidationContractInput): ValidationContract { return registerValidationContract(this, input); }
  getValidationContract(id: string): ValidationContract | undefined { return getValidationContract(this, id); }
  listValidationContracts(filter: ValidationContractFilter = {}): readonly ValidationContract[] { return listValidationContracts(this, filter); }
  async runVerification(input: VerificationRunRequest): Promise<VerificationRunResult> {
    const result = await runVerification(this, input);
    if (result.record !== null) syncMemorySkillsForRule(this, result.record.logicalId);
    return result;
  }
  listVerificationRuns(filter: VerificationRunFilter = {}): readonly VerificationRun[] { return listVerificationRuns(this, filter); }
  getVerificationRun(id: string): VerificationRun | undefined { return getVerificationRun(this, id); }
  async invalidateVerificationRuns(input: VerificationInvalidationInput): Promise<VerificationInvalidationReport> { return invalidateVerificationRuns(this, input); }
  listVerificationRevalidations(filter: { readonly contractId?: string | undefined; readonly status?: string | undefined; readonly limit?: number | undefined } = {}): readonly VerificationRevalidation[] { return listVerificationRevalidations(this, filter); }
  linkVerificationSkillDependency(input: VerificationSkillDependencyInput): VerificationSkillDependency { return linkVerificationSkillDependency(this, input); }
  listVerificationSkillDependencies(filter: { readonly logicalId?: string | undefined; readonly skillId?: string | undefined; readonly status?: string | undefined; readonly limit?: number | undefined } = {}): readonly VerificationSkillDependency[] { return listVerificationSkillDependencies(this, filter); }
  listVerificationAudit(filter: VerificationAuditFilter = {}): readonly VerificationAuditEntry[] { return listVerificationAudit(this, filter); }

  async status(): Promise<MemoryStatusInfo> {
    return this.getStatus();
  }

  async listMemories(limit: number): Promise<readonly MemoryRecord[]> {
    return listForOwnerConsole(this, limit);
  }

  async listReviewQueue(limit: number): Promise<readonly MemoryRecord[]> {
    return listReviewQueueForOwnerConsole(this, limit);
  }

  async getMemory(id: string): Promise<MemoryRecord | undefined> {
    return getMemoryForOwnerConsole(this, id);
  }

  async confirmMemory(id: string, reason: string): Promise<MemoryMutationResult> {
    return this.confirmForOwnerConsole(id, reason);
  }

  async rejectMemory(id: string, reason: string): Promise<MemoryMutationResult> {
    return this.rejectForOwnerConsole(id, reason);
  }

  async correctMemory(id: string, content: string, reason: string): Promise<MemoryMutationResult> {
    return this.correctForOwnerConsole(id, content, reason);
  }

  async retractMemory(id: string, reason: string): Promise<MemoryMutationResult> {
    return this.retractForOwnerConsole(id, reason);
  }

  // ---- owner-console Remote methods for task-experience and memory-skill review ----

  /** Bounded task-experience queue for the trusted Settings page (no secrets, candidate-labelled). */
  async listTaskExperiencesForReview(limit: number): Promise<readonly TaskExperienceRecord[]> {
    const ledger = this.requireLedger();
    const bounded = typeof limit === 'number' && Number.isFinite(limit) ? Math.max(1, Math.min(100, Math.trunc(limit))) : 20;
    return ledger.listTaskExperiences().slice(0, bounded).map((row) => toTaskExperienceRecord(this, row));
  }

  async listSkillsForReview(limit: number): Promise<readonly MemorySkillRecord[]> {
    return listMemorySkillRecords(this, limit);
  }

  async draftSkillFromTaskExperience(taskExperienceId: string, name: string, scopeType: string): Promise<MemorySkillRecord> {
    let input: MemorySkillDraftInput = { taskExperienceId };
    if (typeof name === 'string' && name.trim().length > 0) input = { ...input, name: name.trim() };
    if (typeof scopeType === 'string' && scopeType.trim().length > 0) input = { ...input, scope: scopeType.trim() as MemorySkillScopeType };
    return draftMemorySkillFromTaskExperience(this, input);
  }

  async confirmSkill(id: string, reason: string, approveModelInvocation: boolean): Promise<MemorySkillRecord> {
    return confirmMemorySkill(this, id, {
      ...(typeof reason === 'string' && reason.length > 0 ? { reason } : {}),
      approveModelInvocation: approveModelInvocation === true,
    });
  }

  async updateSkill(id: string, description: string, content: string, reason: string): Promise<MemorySkillRecord> {
    return updateMemorySkill(this, id, { description, content, reason });
  }

  async rejectSkill(id: string, reason: string): Promise<MemorySkillRecord> {
    return rejectMemorySkill(this, id, reason);
  }

  async retractSkill(id: string, reason: string): Promise<MemorySkillRecord> {
    return retractMemorySkill(this, id, reason);
  }

  async setSkillModelInvocable(id: string, allowed: boolean, reason: string): Promise<MemorySkillRecord> {
    return setMemorySkillModelInvocable(this, id, allowed, reason);
  }

  async getSkillAudit(id: string): Promise<readonly MemorySkillAuditEntry[]> {
    return getMemorySkillAudit(this, id);
  }

  async forgetMemory(id: string, reason: string): Promise<MemoryDeletionResult> {
    return forgetForOwnerConsole(this, id, reason);
  }

  async exportMemoriesForPage(): Promise<MemoryExportPayload> {
    return exportMemories(this);
  }

  async importMemoriesForPage(json: string): Promise<MemoryImportResult> {
    return importMemoriesJson(this, json);
  }

  async listExportCopiesForPage(): Promise<readonly MemoryExportCopySummary[]> {
    return listExportCopies(this);
  }

  async createExportForPage(): Promise<MemoryExportCopy> {
    return createExport(this);
  }

  async createLocalBackupForPage(): Promise<MemoryExportCopy> {
    return createLocalBackup(this);
  }

  async deleteExportCopyForPage(id: string): Promise<boolean> {
    return deleteExportCopy(this, id);
  }

  async getExportCopyForPage(id: string): Promise<MemoryExportCopy | undefined> {
    return getExportCopy(this, id);
  }

  async runRetentionForPage(): Promise<MemoryRetentionReport> {
    return runRetention(this);
  }

  async listDeletionAuditForPage(limit: number): Promise<readonly MemoryDeletionAuditEntry[]> {
    return listDeletionAudit(this, limit);
  }

  /** @internal Internal helper used by background extraction; excluded from the public contract. */
  get currentTime(): string {
    return nowIso(this.clock);
  }

  /** @internal Internal helper: timestamps for caller-provided events. */
  get currentClock(): () => Date {
    return this.clock;
  }

}

// The Typert Gateway reads these versioned markers from the service prototype in source mode.
Object.defineProperty(MemoryService.prototype, REMOTE_DESCRIPTOR, {
  configurable: true,
  value: Object.freeze({
    version: 1,
    methods: Object.freeze([
      Object.freeze({ method: 'status', invocation: Object.freeze({ kind: 'direct' }) }),
      Object.freeze({ method: 'listMemories', invocation: Object.freeze({ kind: 'direct' }) }),
      Object.freeze({ method: 'listReviewQueue', invocation: Object.freeze({ kind: 'direct' }) }),
      Object.freeze({ method: 'getMemory', invocation: Object.freeze({ kind: 'direct' }) }),
      Object.freeze({ method: 'confirmMemory', invocation: Object.freeze({ kind: 'direct' }) }),
      Object.freeze({ method: 'rejectMemory', invocation: Object.freeze({ kind: 'direct' }) }),
      Object.freeze({ method: 'correctMemory', invocation: Object.freeze({ kind: 'direct' }) }),
      Object.freeze({ method: 'retractMemory', invocation: Object.freeze({ kind: 'direct' }) }),
      Object.freeze({ method: 'searchMemories', invocation: Object.freeze({ kind: 'direct' }) }),
      Object.freeze({ method: 'listTaskExperiencesForReview', invocation: Object.freeze({ kind: 'direct' }) }),
      Object.freeze({ method: 'listSkillsForReview', invocation: Object.freeze({ kind: 'direct' }) }),
      Object.freeze({ method: 'draftSkillFromTaskExperience', invocation: Object.freeze({ kind: 'direct' }) }),
      Object.freeze({ method: 'confirmSkill', invocation: Object.freeze({ kind: 'direct' }) }),
      Object.freeze({ method: 'updateSkill', invocation: Object.freeze({ kind: 'direct' }) }),
      Object.freeze({ method: 'rejectSkill', invocation: Object.freeze({ kind: 'direct' }) }),
      Object.freeze({ method: 'retractSkill', invocation: Object.freeze({ kind: 'direct' }) }),
      Object.freeze({ method: 'setSkillModelInvocable', invocation: Object.freeze({ kind: 'direct' }) }),
      Object.freeze({ method: 'getSkillAudit', invocation: Object.freeze({ kind: 'direct' }) }),
      Object.freeze({ method: 'forgetMemory', invocation: Object.freeze({ kind: 'direct' }) }),
      Object.freeze({ method: 'exportMemoriesForPage', invocation: Object.freeze({ kind: 'direct' }) }),
      Object.freeze({ method: 'importMemoriesForPage', invocation: Object.freeze({ kind: 'direct' }) }),
      Object.freeze({ method: 'listExportCopiesForPage', invocation: Object.freeze({ kind: 'direct' }) }),
      Object.freeze({ method: 'createExportForPage', invocation: Object.freeze({ kind: 'direct' }) }),
      Object.freeze({ method: 'createLocalBackupForPage', invocation: Object.freeze({ kind: 'direct' }) }),
      Object.freeze({ method: 'deleteExportCopyForPage', invocation: Object.freeze({ kind: 'direct' }) }),
      Object.freeze({ method: 'getExportCopyForPage', invocation: Object.freeze({ kind: 'direct' }) }),
      Object.freeze({ method: 'runRetentionForPage', invocation: Object.freeze({ kind: 'direct' }) }),
      Object.freeze({ method: 'listDeletionAuditForPage', invocation: Object.freeze({ kind: 'direct' }) }),
      Object.freeze({ method: 'rebuildRetrievalIndexForPage', invocation: Object.freeze({ kind: 'direct' }) }),
      Object.freeze({ method: 'verifyRetrievalConsistencyForPage', invocation: Object.freeze({ kind: 'direct' }) }),
    ]),
  }),
});

export function isMemoryRecordVisibleTo(record: MemoryRecord, caller: MemoryCaller): boolean {
  return visibleScopeKeys(caller).has(scopeKeyOf(record.scope.type, record.scope.id));
}

export function isMemoryKindValue(value: unknown): value is MemoryKind {
  return isMemoryKind(value);
}

export function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

export type { EvidenceRow, CommitmentRow };
