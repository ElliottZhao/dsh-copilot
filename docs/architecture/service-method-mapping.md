# 旧服务公共方法映射表（Spec #67 / #68）

本表把旧 `MemoryService`（340 个公共方法/访问器）与 `MediaService`（59 个）逐一映射到新的用例、管理角色或明确的宿主适配器职责。

机器可读、被架构测试强制校验的唯一来源是 [`service-method-mapping.json`](service-method-mapping.json)；本 Markdown 面向评审阅读。旧方法名仅出现在本表和对应 JSON 中，作为迁移输入，不构成新的公共接口。

映射是**责任归属**：后续迁移票在每个用例内继续细化请求 action/DTO 与实现，不再新增 `execute(command)` 总入口。所有 `host-adapter:*` 条目都不包含业务 SQL、领域状态机、预算或授权判断。

## 统计

| 服务 | 旧公共方法数 | 映射到的角色数 |
|---|---:|---:|
| MemoryService | 340 | 18 |
| MediaService | 59 | 14 |

## MemoryService

来源：`packages/memory/src/service.ts`。

### 1. `MemoryModule.ingest`（8）

摄取会话 turn 或记忆信封；规范化、证据入账与捕获队列恢复。

| 旧公共方法 | 新归属 |
|---|---|
| `ingestEnvelope` | `MemoryModule.ingest` |
| `ingestTurn` | `MemoryModule.ingest` |
| `enqueueCaptureJob` | `MemoryModule.ingest` |
| `beginCaptureJob` | `MemoryModule.ingest` |
| `completeCaptureJob` | `MemoryModule.ingest` |
| `failCaptureJob` | `MemoryModule.ingest` |
| `listRecoverableCaptureJobs` | `MemoryModule.ingest` |
| `hasExtractionRun` | `MemoryModule.ingest` |

### 2. `MemoryModule.remember`（5）

候选/承诺提议、记忆记录准入、任务经验记录与幂等检查。

| 旧公共方法 | 新归属 |
|---|---|
| `proposeCommitment` | `MemoryModule.remember` |
| `rememberCandidate` | `MemoryModule.remember` |
| `admitMemoryRecord` | `MemoryModule.remember` |
| `recordTaskExperience` | `MemoryModule.remember` |
| `hasTaskExperience` | `MemoryModule.remember` |

### 3. `MemoryModule.recall`（21）

作用域化检索/读取、上下文注入选择、任务经验召回、观察与页面查询。

| 旧公共方法 | 新归属 |
|---|---|
| `search` | `MemoryModule.recall` |
| `get` | `MemoryModule.recall` |
| `listRelations` | `MemoryModule.recall` |
| `getTaskExperienceForCaller` | `MemoryModule.recall` |
| `searchTaskExperiencesForCaller` | `MemoryModule.recall` |
| `getEnvelope` | `MemoryModule.recall` |
| `listEnvelopes` | `MemoryModule.recall` |
| `getEvidence` | `MemoryModule.recall` |
| `getWorldStateCard` | `MemoryModule.recall` |
| `getWorldInjectionQuota` | `MemoryModule.recall` |
| `selectInjectableWorldPredictions` | `MemoryModule.recall` |
| `getInjectableWorldPredictions` | `MemoryModule.recall` |
| `getWorldExperimentSignals` | `MemoryModule.recall` |
| `listObservations` | `MemoryModule.recall` |
| `getObservation` | `MemoryModule.recall` |
| `listPages` | `MemoryModule.recall` |
| `getPage` | `MemoryModule.recall` |
| `queryPages` | `MemoryModule.recall` |
| `exportPagesMarkdown` | `MemoryModule.recall` |
| `exportPageMarkdown` | `MemoryModule.recall` |
| `searchPagesForReflect` | `MemoryModule.recall` |

### 4. `MemoryModule.govern`（143）

确认/拒绝/撤回/归档/纠错/遗忘、冲突裁决，以及世界模型、反思、评估、策略、验证和澄清门等治理状态机。

| 旧公共方法 | 新归属 |
|---|---|
| `defineGoalSpec` | `MemoryModule.govern` |
| `activateGoalSpec` | `MemoryModule.govern` |
| `getGoalSpec` | `MemoryModule.govern` |
| `listGoalSpecs` | `MemoryModule.govern` |
| `evaluateTask` | `MemoryModule.govern` |
| `getTaskEvaluation` | `MemoryModule.govern` |
| `assessStrategy` | `MemoryModule.govern` |
| `listStrategyAssessments` | `MemoryModule.govern` |
| `enqueueEvalJob` | `MemoryModule.govern` |
| `getEvalJob` | `MemoryModule.govern` |
| `listEvalJobs` | `MemoryModule.govern` |
| `claimNextEvalJob` | `MemoryModule.govern` |
| `runEvalJobs` | `MemoryModule.govern` |
| `listEvaluationRuns` | `MemoryModule.govern` |
| `recordInferenceCost` | `MemoryModule.govern` |
| `listInferenceCosts` | `MemoryModule.govern` |
| `getInferenceCostSummary` | `MemoryModule.govern` |
| `judgeDecision` | `MemoryModule.govern` |
| `decide` | `MemoryModule.govern` |
| `getDecisionRun` | `MemoryModule.govern` |
| `listDecisionRuns` | `MemoryModule.govern` |
| `recordDecisionOutcome` | `MemoryModule.govern` |
| `rebuildCalibrationStates` | `MemoryModule.govern` |
| `getCalibrationState` | `MemoryModule.govern` |
| `listCalibrationStates` | `MemoryModule.govern` |
| `recordRecallReceipt` | `MemoryModule.govern` |
| `getRecallReceipt` | `MemoryModule.govern` |
| `listRecallReceipts` | `MemoryModule.govern` |
| `recordMemoryUse` | `MemoryModule.govern` |
| `listMemoryUses` | `MemoryModule.govern` |
| `recordRecallAttribution` | `MemoryModule.govern` |
| `listRecallAttributions` | `MemoryModule.govern` |
| `recordCounterfactualRun` | `MemoryModule.govern` |
| `listCounterfactualRuns` | `MemoryModule.govern` |
| `getMemoryValuePosterior` | `MemoryModule.govern` |
| `settleOutcomeCredit` | `MemoryModule.govern` |
| `listMemoryCredits` | `MemoryModule.govern` |
| `reflect` | `MemoryModule.govern` |
| `listReflectionEpisodes` | `MemoryModule.govern` |
| `getReflectionEpisode` | `MemoryModule.govern` |
| `requestReflection` | `MemoryModule.govern` |
| `triggerReflection` | `MemoryModule.govern` |
| `enqueueReflection` | `MemoryModule.govern` |
| `runReflectionJobs` | `MemoryModule.govern` |
| `onTaskOutcomeCreated` | `MemoryModule.govern` |
| `runReflectionJob` | `MemoryModule.govern` |
| `onReflectionJobUpdated` | `MemoryModule.govern` |
| `recoverPendingReflections` | `MemoryModule.govern` |
| `recoverReflectionsOnStartup` | `MemoryModule.govern` |
| `createWorldRule` | `MemoryModule.govern` |
| `getWorldRule` | `MemoryModule.govern` |
| `listWorldRules` | `MemoryModule.govern` |
| `submitWorldRule` | `MemoryModule.govern` |
| `verifyWorldRule` | `MemoryModule.govern` |
| `activateWorldRule` | `MemoryModule.govern` |
| `retireWorldRule` | `MemoryModule.govern` |
| `refuteWorldRule` | `MemoryModule.govern` |
| `reviseWorldRule` | `MemoryModule.govern` |
| `registerWorldPrediction` | `MemoryModule.govern` |
| `getWorldPrediction` | `MemoryModule.govern` |
| `listWorldPredictions` | `MemoryModule.govern` |
| `settleWorldPrediction` | `MemoryModule.govern` |
| `markWorldPredictionContaminated` | `MemoryModule.govern` |
| `processWorldPredictions` | `MemoryModule.govern` |
| `rebuildWorldCalibrationStates` | `MemoryModule.govern` |
| `listWorldCalibrationStates` | `MemoryModule.govern` |
| `getWorldCalibrationState` | `MemoryModule.govern` |
| `rebuildMemoryMeta` | `MemoryModule.govern` |
| `listMemoryMeta` | `MemoryModule.govern` |
| `listEntities` | `MemoryModule.govern` |
| `memoryListEntities` | `MemoryModule.govern` |
| `getEntity` | `MemoryModule.govern` |
| `upsertEntity` | `MemoryModule.govern` |
| `mergeEntities` | `MemoryModule.govern` |
| `splitEntity` | `MemoryModule.govern` |
| `listMemoryEntities` | `MemoryModule.govern` |
| `adjudicateConflict` | `MemoryModule.govern` |
| `listConflictCases` | `MemoryModule.govern` |
| `getConflictCase` | `MemoryModule.govern` |
| `getConflictPolicyTable` | `MemoryModule.govern` |
| `createWorldExperiment` | `MemoryModule.govern` |
| `getWorldExperiment` | `MemoryModule.govern` |
| `listWorldExperiments` | `MemoryModule.govern` |
| `runWorldExperiment` | `MemoryModule.govern` |
| `recordObservation` | `MemoryModule.govern` |
| `rebuildObservations` | `MemoryModule.govern` |
| `createPage` | `MemoryModule.govern` |
| `editPage` | `MemoryModule.govern` |
| `requestPageRefresh` | `MemoryModule.govern` |
| `listPredicatePolicies` | `MemoryModule.govern` |
| `listPredicatePolicyVersions` | `MemoryModule.govern` |
| `getPredicatePolicy` | `MemoryModule.govern` |
| `listForReview` | `MemoryModule.govern` |
| `confirm` | `MemoryModule.govern` |
| `reject` | `MemoryModule.govern` |
| `retract` | `MemoryModule.govern` |
| `archive` | `MemoryModule.govern` |
| `forget` | `MemoryModule.govern` |
| `correct` | `MemoryModule.govern` |
| `markEnvelopeStale` | `MemoryModule.govern` |
| `forgetEnvelope` | `MemoryModule.govern` |
| `relate` | `MemoryModule.govern` |
| `reviseMemoryRecord` | `MemoryModule.govern` |
| `mergeMemoryRecords` | `MemoryModule.govern` |
| `forgetMemoryRecord` | `MemoryModule.govern` |
| `memoryCorrect` | `MemoryModule.govern` |
| `memoryRetract` | `MemoryModule.govern` |
| `userCorrectMemoryRecord` | `MemoryModule.govern` |
| `userRetractMemoryRecord` | `MemoryModule.govern` |
| `hostCorrectMemoryRecord` | `MemoryModule.govern` |
| `hostRetractMemoryRecord` | `MemoryModule.govern` |
| `memoryForgetRequest` | `MemoryModule.govern` |
| `memoryForget` | `MemoryModule.govern` |
| `listMemoryForgetRequests` | `MemoryModule.govern` |
| `getMemoryForgetRequest` | `MemoryModule.govern` |
| `releaseMemoryForgetRequest` | `MemoryModule.govern` |
| `rejectMemoryForgetRequest` | `MemoryModule.govern` |
| `deleteTaskData` | `MemoryModule.govern` |
| `deleteSessionData` | `MemoryModule.govern` |
| `recordVerificationEvidence` | `MemoryModule.govern` |
| `reportAutonomyState` | `MemoryModule.govern` |
| `getAutonomyState` | `MemoryModule.govern` |
| `getZeroQuestionPolicy` | `MemoryModule.govern` |
| `requestClarificationGate` | `MemoryModule.govern` |
| `respondClarificationGate` | `MemoryModule.govern` |
| `expireClarificationGates` | `MemoryModule.govern` |
| `closeClarificationGate` | `MemoryModule.govern` |
| `getClarificationGate` | `MemoryModule.govern` |
| `listClarificationGates` | `MemoryModule.govern` |
| `clarificationGateAllowsIrreversibleAction` | `MemoryModule.govern` |
| `registerVerificationScopeRoot` | `MemoryModule.govern` |
| `listVerificationScopeRoots` | `MemoryModule.govern` |
| `registerValidationContract` | `MemoryModule.govern` |
| `getValidationContract` | `MemoryModule.govern` |
| `listValidationContracts` | `MemoryModule.govern` |
| `runVerification` | `MemoryModule.govern` |
| `listVerificationRuns` | `MemoryModule.govern` |
| `getVerificationRun` | `MemoryModule.govern` |
| `invalidateVerificationRuns` | `MemoryModule.govern` |
| `listVerificationRevalidations` | `MemoryModule.govern` |
| `linkVerificationSkillDependency` | `MemoryModule.govern` |
| `listVerificationSkillDependencies` | `MemoryModule.govern` |
| `promoteTaskExperience` | `MemoryModule.govern` |

### 5. `MemoryModule.transfer`（15）

导出/导入、插件拥有的副本与本地备份；内容与审计元数据，不含秘密。

| 旧公共方法 | 新归属 |
|---|---|
| `exportMemories` | `MemoryModule.transfer` |
| `createExport` | `MemoryModule.transfer` |
| `createLocalBackup` | `MemoryModule.transfer` |
| `listExportCopies` | `MemoryModule.transfer` |
| `getExportCopy` | `MemoryModule.transfer` |
| `deleteExportCopy` | `MemoryModule.transfer` |
| `importMemories` | `MemoryModule.transfer` |
| `importMemoriesJson` | `MemoryModule.transfer` |
| `exportMemoriesForPage` | `MemoryModule.transfer` |
| `importMemoriesForPage` | `MemoryModule.transfer` |
| `listExportCopiesForPage` | `MemoryModule.transfer` |
| `createExportForPage` | `MemoryModule.transfer` |
| `createLocalBackupForPage` | `MemoryModule.transfer` |
| `deleteExportCopyForPage` | `MemoryModule.transfer` |
| `getExportCopyForPage` | `MemoryModule.transfer` |

### 6. `MemoryModule.maintain`（20）

保留清理、存储维护、检索索引重建/校验、consolidation 作业与策略状态迁移。

| 旧公共方法 | 新归属 |
|---|---|
| `runRetention` | `MemoryModule.maintain` |
| `runStorageMaintenance` | `MemoryModule.maintain` |
| `rebuildRetrievalIndex` | `MemoryModule.maintain` |
| `verifyRetrievalConsistency` | `MemoryModule.maintain` |
| `rebuildRetrievalIndexForPage` | `MemoryModule.maintain` |
| `verifyRetrievalConsistencyForPage` | `MemoryModule.maintain` |
| `recomputeVectors` | `MemoryModule.maintain` |
| `runRetentionForPage` | `MemoryModule.maintain` |
| `migrateLegacyPolicyState` | `MemoryModule.maintain` |
| `enqueueConsolidationJob` | `MemoryModule.maintain` |
| `listConsolidationJobs` | `MemoryModule.maintain` |
| `getConsolidationJob` | `MemoryModule.maintain` |
| `claimNextConsolidationJob` | `MemoryModule.maintain` |
| `runConsolidationJobs` | `MemoryModule.maintain` |
| `onPredictionSettled` | `MemoryModule.maintain` |
| `recoverConsolidationOnStartup` | `MemoryModule.maintain` |
| `runConsolidationJob` | `MemoryModule.maintain` |
| `onConsolidationJobUpdated` | `MemoryModule.maintain` |
| `listConsolidationArtifacts` | `MemoryModule.maintain` |
| `recordConsolidationArtifact` | `MemoryModule.maintain` |

### 7. `MemoryAdministration.status`（6）

设置页/工具共用的只读运行与检索诊断状态。

| 旧公共方法 | 新归属 |
|---|---|
| `getStatus` | `MemoryAdministration.status` |
| `status` | `MemoryAdministration.status` |
| `getExternalInferenceStatus` | `MemoryAdministration.status` |
| `getExternalEmbeddingStatus` | `MemoryAdministration.status` |
| `getExternalRerankStatus` | `MemoryAdministration.status` |
| `getRetrievalStatus` | `MemoryAdministration.status` |

### 8. `MemoryAdministration.query`（24）

设置页与 owner console 的查询、完整视图、列表、策略与更正提案读取。

| 旧公共方法 | 新归属 |
|---|---|
| `listMemories` | `MemoryAdministration.query` |
| `listReviewQueue` | `MemoryAdministration.query` |
| `getMemory` | `MemoryAdministration.query` |
| `searchMemories` | `MemoryAdministration.query` |
| `searchForOwnerConsole` | `MemoryAdministration.query` |
| `listForOwnerConsole` | `MemoryAdministration.query` |
| `listReviewQueueForOwnerConsole` | `MemoryAdministration.query` |
| `getMemoryForOwnerConsole` | `MemoryAdministration.query` |
| `listTaskExperiencesForReview` | `MemoryAdministration.query` |
| `getLearningFeed` | `MemoryAdministration.query` |
| `getMemoryDetail` | `MemoryAdministration.query` |
| `getMemoryQualityOps` | `MemoryAdministration.query` |
| `getQualityOps` | `MemoryAdministration.query` |
| `getMemoryRecord` | `MemoryAdministration.query` |
| `listMemoryRecords` | `MemoryAdministration.query` |
| `getMemoryUnitView` | `MemoryAdministration.query` |
| `listMemoryUnitViews` | `MemoryAdministration.query` |
| `listTaskStates` | `MemoryAdministration.query` |
| `listVectorMetadata` | `MemoryAdministration.query` |
| `listMemoryCorrectionProposals` | `MemoryAdministration.query` |
| `getMemoryCorrectionProposal` | `MemoryAdministration.query` |
| `listPolicyDecisions` | `MemoryAdministration.query` |
| `listPolicyEvidence` | `MemoryAdministration.query` |
| `getPolicyState` | `MemoryAdministration.query` |

### 9. `MemoryAdministration.review`（10）

owner console/管理路径上的确认、拒绝、撤回、纠错与遗忘。

| 旧公共方法 | 新归属 |
|---|---|
| `forgetForOwnerConsole` | `MemoryAdministration.review` |
| `confirmForOwnerConsole` | `MemoryAdministration.review` |
| `rejectForOwnerConsole` | `MemoryAdministration.review` |
| `retractForOwnerConsole` | `MemoryAdministration.review` |
| `correctForOwnerConsole` | `MemoryAdministration.review` |
| `forgetMemory` | `MemoryAdministration.review` |
| `confirmMemory` | `MemoryAdministration.review` |
| `rejectMemory` | `MemoryAdministration.review` |
| `correctMemory` | `MemoryAdministration.review` |
| `retractMemory` | `MemoryAdministration.review` |

### 10. `MemoryAdministration.manageSkills`（29）

记忆技能草案、确认、修订、合并、回滚、撤销、审计与遗忘。

| 旧公共方法 | 新归属 |
|---|---|
| `draftMemorySkillFromTaskExperience` | `MemoryAdministration.manageSkills` |
| `confirmMemorySkill` | `MemoryAdministration.manageSkills` |
| `updateMemorySkill` | `MemoryAdministration.manageSkills` |
| `setMemorySkillModelInvocable` | `MemoryAdministration.manageSkills` |
| `rejectMemorySkill` | `MemoryAdministration.manageSkills` |
| `retractMemorySkill` | `MemoryAdministration.manageSkills` |
| `listMemorySkills` | `MemoryAdministration.manageSkills` |
| `listMemorySkillRecords` | `MemoryAdministration.manageSkills` |
| `getMemorySkill` | `MemoryAdministration.manageSkills` |
| `getMemorySkillAudit` | `MemoryAdministration.manageSkills` |
| `draftAutomatedMemorySkill` | `MemoryAdministration.manageSkills` |
| `recordMemorySkillReuse` | `MemoryAdministration.manageSkills` |
| `mergeMemorySkills` | `MemoryAdministration.manageSkills` |
| `listMemorySkillVersions` | `MemoryAdministration.manageSkills` |
| `rollbackMemorySkill` | `MemoryAdministration.manageSkills` |
| `revokeMemorySkill` | `MemoryAdministration.manageSkills` |
| `listMemorySkillsForCaller` | `MemoryAdministration.manageSkills` |
| `getProceduralRuleForSkill` | `MemoryAdministration.manageSkills` |
| `listProceduralRules` | `MemoryAdministration.manageSkills` |
| `forgetMemorySkill` | `MemoryAdministration.manageSkills` |
| `listMemorySkillDeletionAudit` | `MemoryAdministration.manageSkills` |
| `listSkillsForReview` | `MemoryAdministration.manageSkills` |
| `draftSkillFromTaskExperience` | `MemoryAdministration.manageSkills` |
| `confirmSkill` | `MemoryAdministration.manageSkills` |
| `updateSkill` | `MemoryAdministration.manageSkills` |
| `rejectSkill` | `MemoryAdministration.manageSkills` |
| `retractSkill` | `MemoryAdministration.manageSkills` |
| `setSkillModelInvocable` | `MemoryAdministration.manageSkills` |
| `getSkillAudit` | `MemoryAdministration.manageSkills` |

### 11. `MemoryAdministration.manageControl`（6）

记忆控制面暂停/恢复与决策校准配置。

| 旧公共方法 | 新归属 |
|---|---|
| `getDecisionCalibrationPolicy` | `MemoryAdministration.manageControl` |
| `setDecisionCalibrationPolicy` | `MemoryAdministration.manageControl` |
| `getMemoryControlState` | `MemoryAdministration.manageControl` |
| `listMemoryControlAudit` | `MemoryAdministration.manageControl` |
| `isMemoryControlPaused` | `MemoryAdministration.manageControl` |
| `applyMemoryControl` | `MemoryAdministration.manageControl` |

### 12. `MemoryAdministration.inspectAudit`（11）

删除、修订、策略、隐私、验证与旧策略迁移审计读取。

| 旧公共方法 | 新归属 |
|---|---|
| `getAudit` | `MemoryAdministration.inspectAudit` |
| `listConflictAdjudications` | `MemoryAdministration.inspectAudit` |
| `listConflictAdjudicationsForOwnerConsole` | `MemoryAdministration.inspectAudit` |
| `listDeletionAudit` | `MemoryAdministration.inspectAudit` |
| `getDeletionAudit` | `MemoryAdministration.inspectAudit` |
| `listDeletionAuditForPage` | `MemoryAdministration.inspectAudit` |
| `listMemoryRecordPrivacyAudit` | `MemoryAdministration.inspectAudit` |
| `listMemoryCascadeAudits` | `MemoryAdministration.inspectAudit` |
| `listMemoryRecordDeletionAudits` | `MemoryAdministration.inspectAudit` |
| `listLegacyPolicyAudits` | `MemoryAdministration.inspectAudit` |
| `listVerificationAudit` | `MemoryAdministration.inspectAudit` |

### 13. `host-adapter:clock-id`（3）

宿主时钟/ID 适配器注入 Clock/Ids 端口，或读取配置。

| 旧公共方法 | 新归属 |
|---|---|
| `newId` | `host-adapter:clock-id` |
| `currentTime` | `host-adapter:clock-id` |
| `currentClock` | `host-adapter:clock-id` |

### 14. `host-adapter:diagnostics`（7）

诊断/运行指标与降级原因采集，由宿主适配器/端口负责。

| 旧公共方法 | 新归属 |
|---|---|
| `addDegraded` | `host-adapter:diagnostics` |
| `removeDegraded` | `host-adapter:diagnostics` |
| `noteBackgroundScheduled` | `host-adapter:diagnostics` |
| `noteBackgroundStarted` | `host-adapter:diagnostics` |
| `noteBackgroundSettled` | `host-adapter:diagnostics` |
| `noteConsolidationCheck` | `host-adapter:diagnostics` |
| `recordExternalInference` | `host-adapter:diagnostics` |

### 15. `host-adapter:session-events`（3）

会话/子代理事件翻译与运行态记录；只用于生成可信 Actor/CallCtx 与上报，不接受模型伪造。

| 旧公共方法 | 新归属 |
|---|---|
| `recordSubagentStart` | `host-adapter:session-events` |
| `recordSubagentEnd` | `host-adapter:session-events` |
| `getSubagentRuns` | `host-adapter:session-events` |

### 16. `host-adapter:plugin-lifecycle`（8）

Cordis 插件生命周期、配置、组合根接线与外部运行时协调；不是领域状态机。

| 旧公共方法 | 新归属 |
|---|---|
| `config` | `host-adapter:plugin-lifecycle` |
| `setToolsRegistered` | `host-adapter:plugin-lifecycle` |
| `setSkillsProvider` | `host-adapter:plugin-lifecycle` |
| `setBackgroundDrain` | `host-adapter:plugin-lifecycle` |
| `clearRuntimeCaches` | `host-adapter:plugin-lifecycle` |
| `requireLedger` | `host-adapter:plugin-lifecycle` |
| `detachLedger` | `host-adapter:plugin-lifecycle` |
| `whenIdle` | `host-adapter:plugin-lifecycle` |

### 17. `host-adapter:ports`（17）

模型/凭据、外部推理、验证服务等宿主端口的注册、查询与适配。

| 旧公共方法 | 新归属 |
|---|---|
| `setEvaluationEventReader` | `host-adapter:ports` |
| `getEvaluationEventReader` | `host-adapter:ports` |
| `setDecisionModelProvider` | `host-adapter:ports` |
| `registerDecisionModel` | `host-adapter:ports` |
| `getDecisionModelProvider` | `host-adapter:ports` |
| `getDecisionModelStatus` | `host-adapter:ports` |
| `setExternalEmbeddingRuntime` | `host-adapter:ports` |
| `setExternalRerankRuntime` | `host-adapter:ports` |
| `whenExternalEmbeddingsSettled` | `host-adapter:ports` |
| `setRerankProvider` | `host-adapter:ports` |
| `setBackgroundLlmRuntime` | `host-adapter:ports` |
| `getBackgroundLlmRuntime` | `host-adapter:ports` |
| `setHostVerificationService` | `host-adapter:ports` |
| `getHostVerificationStatus` | `host-adapter:ports` |
| `registerHostVerificationCommands` | `host-adapter:ports` |
| `listHostVerificationCommands` | `host-adapter:ports` |
| `setEmbeddingProvider` | `host-adapter:ports` |

### 18. `host-adapter:runtime-coordination`（4）

宿主事件循环的同步/栅栏钩子；迁移后由 Rust 内核内部取消/串行机制承担。

| 旧公共方法 | 新归属 |
|---|---|
| `scheduleRetrievalSync` | `host-adapter:runtime-coordination` |
| `whenRetrievalSettled` | `host-adapter:runtime-coordination` |
| `getDeletionEpoch` | `host-adapter:runtime-coordination` |
| `fenceRetrievalSync` | `host-adapter:runtime-coordination` |


## MediaService

来源：`packages/media/src/service.ts`。

### 1. `MediaModule.open`（1）

打开并探测一个经过授权的本地路径/DSH 附件，返回媒体资产与覆盖目录。

| 旧公共方法 | 新归属 |
|---|---|
| `openMedia` | `MediaModule.open` |

### 2. `MediaModule.overview`（1）

返回媒体时间范围的结构/语义摘要、覆盖与待办提示。

| 旧公共方法 | 新归属 |
|---|---|
| `getMediaOverview` | `MediaModule.overview` |

### 3. `MediaModule.search`（1）

按作用域与过滤条件检索媒体证据（词法/混合/语义）。

| 旧公共方法 | 新归属 |
|---|---|
| `searchMedia` | `MediaModule.search` |

### 4. `MediaModule.read`（2）

按范围读取有证据引用的转写/结构/标签/说话人内容，并支持游标续读。

| 旧公共方法 | 新归属 |
|---|---|
| `readMedia` | `MediaModule.read` |
| `getEvidence` | `MediaModule.read` |

### 5. `MediaModule.inspect`（1）

按需采样帧或音频片段；返回 ArtifactRef，不自行写附件。

| 旧公共方法 | 新归属 |
|---|---|
| `inspectMedia` | `MediaModule.inspect` |

### 6. `MediaAdministration.runtime`（11）

模型/运行时状态、下载、重试、取消、档位/运行时选择、移除与 smoke test。

| 旧公共方法 | 新归属 |
|---|---|
| `getStatus` | `MediaAdministration.runtime` |
| `getRuntimeStatus` | `MediaAdministration.runtime` |
| `status` | `MediaAdministration.runtime` |
| `downloadArtifact` | `MediaAdministration.runtime` |
| `retryDownload` | `MediaAdministration.runtime` |
| `cancelDownload` | `MediaAdministration.runtime` |
| `selectTier` | `MediaAdministration.runtime` |
| `selectRuntime` | `MediaAdministration.runtime` |
| `removeArtifact` | `MediaAdministration.runtime` |
| `removeAllArtifacts` | `MediaAdministration.runtime` |
| `runSmokeTest` | `MediaAdministration.runtime` |

### 7. `MediaAdministration.index`（6）

全文与向量索引状态、重建、丢弃。

| 旧公共方法 | 新归属 |
|---|---|
| `getEmbeddingIndexStatus` | `MediaAdministration.index` |
| `rebuildEmbeddingIndex` | `MediaAdministration.index` |
| `dropEmbeddingIndex` | `MediaAdministration.index` |
| `getSearchIndexStatus` | `MediaAdministration.index` |
| `rebuildSearchIndex` | `MediaAdministration.index` |
| `dropSearchIndex` | `MediaAdministration.index` |

### 8. `MediaAdministration.analyze`（9）

昂贵分析的重跑、取消、恢复与任务状态。

| 旧公共方法 | 新归属 |
|---|---|
| `rerunLightAnalysis` | `MediaAdministration.analyze` |
| `cancelDiarizationJob` | `MediaAdministration.analyze` |
| `resumeDiarizationJob` | `MediaAdministration.analyze` |
| `rerunSpeakerAnalysis` | `MediaAdministration.analyze` |
| `rerunDiarizationAnalysis` | `MediaAdministration.analyze` |
| `rerunTagAnalysis` | `MediaAdministration.analyze` |
| `cancelSpeechJob` | `MediaAdministration.analyze` |
| `resumeSpeechJob` | `MediaAdministration.analyze` |
| `rerunSpeechAnalysis` | `MediaAdministration.analyze` |

### 9. `MediaAdministration.maintain`（14）

清理/清除、来源状态刷新、完整性检查/修复、维护运行、迁移状态、任务/请求/采样计划读取。

| 旧公共方法 | 新归属 |
|---|---|
| `deleteMedia` | `MediaAdministration.maintain` |
| `purgeMedia` | `MediaAdministration.maintain` |
| `listCleanupAudit` | `MediaAdministration.maintain` |
| `getSourceState` | `MediaAdministration.maintain` |
| `refreshSourceState` | `MediaAdministration.maintain` |
| `refreshSourceStates` | `MediaAdministration.maintain` |
| `runMaintenance` | `MediaAdministration.maintain` |
| `getMaintenanceStatus` | `MediaAdministration.maintain` |
| `checkConsistency` | `MediaAdministration.maintain` |
| `repairConsistency` | `MediaAdministration.maintain` |
| `getMigrationStatus` | `MediaAdministration.maintain` |
| `listTasks` | `MediaAdministration.maintain` |
| `listRequests` | `MediaAdministration.maintain` |
| `listSamplingPlans` | `MediaAdministration.maintain` |

### 10. `MediaAdministration.music`（4）

音乐作品/录音登记、关联与领域导出。

| 旧公共方法 | 新归属 |
|---|---|
| `registerMusicWork` | `MediaAdministration.music` |
| `registerMusicRecording` | `MediaAdministration.music` |
| `linkMusicRecordingToAsset` | `MediaAdministration.music` |
| `exportMusicDomain` | `MediaAdministration.music` |

### 11. `MediaAdministration.inspectDelivery`（2）

宿主确认/拒绝尚未完成的 inspect 图像交付请求。

| 旧公共方法 | 新归属 |
|---|---|
| `confirmInspectDelivery` | `MediaAdministration.inspectDelivery` |
| `rejectInspectDelivery` | `MediaAdministration.inspectDelivery` |

### 12. `host-adapter:diagnostics`（2）

诊断/运行指标与降级原因采集，由宿主适配器/端口负责。

| 旧公共方法 | 新归属 |
|---|---|
| `addDegraded` | `host-adapter:diagnostics` |
| `removeDegraded` | `host-adapter:diagnostics` |

### 13. `host-adapter:plugin-lifecycle`（4）

Cordis 插件生命周期、配置、组合根接线与外部运行时协调；不是领域状态机。

| 旧公共方法 | 新归属 |
|---|---|
| `setToolsRegistered` | `host-adapter:plugin-lifecycle` |
| `close` | `host-adapter:plugin-lifecycle` |
| `startMaintenance` | `host-adapter:plugin-lifecycle` |
| `stopMaintenance` | `host-adapter:plugin-lifecycle` |

### 14. `host-adapter:attachment-writeback`（1）

拉取并校验 ArtifactRef 字节，再调用宿主 attachments.saveImages 的唯一写回职责。

| 旧公共方法 | 新归属 |
|---|---|
| `getInspectFrameImage` | `host-adapter:attachment-writeback` |
