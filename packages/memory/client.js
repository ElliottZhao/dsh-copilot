/** Browser half: native Settings/Plugins page for dsh-copilot-memory. No value imports from Host packages. */
window.__ModuleLoader__.load({
  id: 'dsh-copilot-memory',
  factory(require) {
    var React = require('react');
    var h = React.createElement;
    var NS = 'dsh-copilot-memory';
    var CREDENTIAL_REF = 'SILICONFLOW_API_KEY';
    var en = {
      nav: 'Copilot memory',
      title: 'Copilot memory',
      description: 'Capture, review and search your long-term memories.',
      overviewHeading: 'At a glance',
      moreHeading: 'More settings',
      collapseHint: 'Collapsed by default · expand only when needed',
      memoryCardDetails: 'Source and details',
      searchCardDetails: 'Validity, source and flags',
      advancedViewsHeading: 'Learning and audit views',
      advancedViewsSummary: 'Feed, memory detail, recall receipts, controls and quality',
      advancedExternalHeading: 'External embedding, rerank and SiliconFlow key',
      advancedExternalSummary: 'Optional · local retrieval works without it',
      advancedDiagnosticsHeading: 'Diagnostics and index maintenance',
      advancedDiagnosticsSummary: 'Storage, queues, budgets and index rebuild',
      advancedSkillsHeading: 'Skills and task experience',
      advancedSkillsSummary: 'Draft, review and publish reusable procedures',
      advancedDataHeading: 'Data, export and backup',
      advancedDataSummary: 'Retention, import, export copies and deletion audit',
      externalEmbeddingSubheading: 'Embedding',
      externalRerankSubheading: 'Deep-search rerank',
      statusHeading: 'Runtime status',
      statusLoading: 'Loading status…',
      statusReady: 'Ledger ready',
      statusDegraded: 'Degraded',
      statusCounts: 'Active memories: {active} · Candidates: {candidate} · Total: {total}',
      statusSchema: 'Schema version: {version}',
      statusSkills: 'Skill provider: {provider} · {count} skill(s)',
      statusNoProvider: 'not registered',
      statusDegradedReasons: 'Degraded reasons: {reasons}',
      automationHeading: 'Automatic capture & recall',
      automationHint: 'Pause or resume automatic capture and automatic recall immediately through live plugin Config. Saved memories remain available to explicit memory tools.',
      automationCaptureEnabled: 'Automatic capture: enabled',
      automationCapturePaused: 'Automatic capture: paused',
      automationRecallEnabled: 'Automatic recall: enabled',
      automationRecallPaused: 'Automatic recall: paused',
      automationStatus: '{capture} · {recall}',
      capturePause: 'Pause auto capture',
      captureResume: 'Resume auto capture',
      recallPause: 'Pause auto recall',
      recallResume: 'Resume auto recall',
      automationSaving: 'Saving…',
      automationSaved: 'Automation setting saved and applied live.',
      automationFailed: 'Could not update the live automation setting.',
      automationConfigUnavailable: 'Live configuration forms are unavailable in this profile.',
      opsHeading: 'Indexes, queues and recovery',
      opsHint: 'Derived FTS5, vec0 vector and typed graph indexes can be rebuilt from the authoritative SQLite ledger and verified read-only. The ledger stays authoritative.',
      indexStatusLine: 'FTS5: {ftsState} · {ftsIndexed} indexed · vec0: {vecState} fresh {fresh} / pending {pending} / stale {stale} · graph: {graphState} · {graphEdges} edges',
      indexAvailable: 'available',
      indexUnavailableShort: 'unavailable',
      queueStatusLine: 'Queues: background pending {pending} (active {active}, queued {queued}) · completed {completed} · failed {failed} · task experience pending {taskPending} · consolidation pending {consolidationPending} · embeddings pending {embeddingsPending}',
      storageStatusLine: 'Ledger: {state} · journal {journal} · busy timeout {busyTimeout} ms · committed writes {writesCommitted} · failed writes {writesFailed}',
      storageReady: 'ready',
      storageClosed: 'unavailable',
      storageFailure: 'Last storage failure: {code} · {diagnostic}',
      budgetLine: 'Budgets: recall {recallLimit} cards / {recallBudgetMs} ms · deep search {deepSearchBudgetMs} ms · extraction {extractionTimeoutMs} ms / {extractionMaxTokens} tokens · search {searchLimit} cards / {searchCharBudget} chars / {searchTokenBudget} tokens · excerpts {maxExcerptChars} chars',
      queueBudgetLine: 'Concurrency/limits: external max {externalMaxConcurrency} · embedding timeout {embeddingTimeoutMs} ms / batch {embeddingBatchSize} / retries {embeddingMaxRetries} · rerank timeout {rerankTimeoutMs} ms / candidates {rerankMaxCandidates} · busy timeout {busyTimeoutMs} ms',
      indexVerify: 'Verify consistency',
      indexVerifying: 'Verifying…',
      indexRebuild: 'Rebuild indexes',
      indexRebuilding: 'Rebuilding…',
      indexVerifyDone: 'Consistency verification completed.',
      indexVerifyConsistent: 'Derived indexes are consistent with the ledger.',
      indexVerifyInconsistent: 'Derived index drift detected.',
      indexRebuildDone: 'Derived indexes were rebuilt from the ledger.',
      indexVerifyFailed: 'Consistency verification failed.',
      indexRebuildFailed: 'Index rebuild failed.',
      indexUnavailable: 'The index maintenance service is unavailable.',
      indexReportVerify: 'Consistency: {ok} · issues: {issues} · ledger intact: {intact}',
      indexReportVerifyDetail: 'FTS {ftsExpected}/{ftsIndexed} (missing {ftsMissing}) · vectors fresh {fresh} / pending {pending} / hash mismatch {hashMismatch} / orphans {orphanEntries} / row mismatch {rowMismatch} · graph {graphExpected}/{graphIndexed} (missing {graphMissing}, extra {graphExtra})',
      indexReportRebuild: 'Rebuild: FTS {fts} ({ftsIndexed}) · graph {graph} ({graphEdges}) · vectors {vectors} ({vectorsIndexed}) · ledger intact: {ledgerIntact}',
      indexConsistentYes: 'consistent',
      indexConsistentNo: 'inconsistent',
      indexOkYes: 'ok',
      indexOkNo: 'failed',
      embeddingHeading: 'External embedding (SiliconFlow)',
      embeddingHint: 'Non-sensitive settings come from the plugin config and apply without a restart. The credential is always resolved by reference per operation; failed or disabled calls fall back to local retrieval.',
      embeddingEnabledOn: 'Switch: enabled',
      embeddingEnabledOff: 'Switch: disabled',
      embeddingExternalOn: 'External inference: allowed outside off scopes',
      embeddingExternalOff: 'External inference: off (local only)',
      embeddingModel: 'Model: {model} ({dimension} dimensions)',
      embeddingEndpoint: 'Endpoint: {endpoint}/v1/embeddings',
      embeddingLimits: 'Batch: {batch} · timeout: {timeout} ms · retries: {retries}',
      embeddingOffScopes: 'External inference off for: {scopes}',
      embeddingOffScopesNone: 'none',
      embeddingActive: 'Active vector space: {model} ({dimension} dims) · fresh {fresh} · pending {pending} · stale {stale}',
      embeddingNotActive: 'No active vector space (no credential or external inference off). Local retrieval stays available.',
      embeddingError: 'Last embedding error: {error}',
      embeddingUsage: 'Only the current query text and individual memory snippets are sent; never full ledgers, system prompts, full tool outputs or credentials.',
      rerankHeading: 'Deep-search rerank (SiliconFlow)',
      rerankHint: 'Only an explicit active deep search (memory_search) may call rerank; automatic recall never does. Failures fall back to the fused vector/lexical order within the configured budget.',
      rerankEnabledOn: 'Switch: enabled',
      rerankEnabledOff: 'Switch: disabled',
      rerankModel: 'Model: {model}',
      rerankEndpoint: 'Endpoint: {endpoint}/v1/rerank',
      rerankLimits: 'Candidates: {candidates} · doc chars: {docChars} · query chars: {queryChars} · timeout: {timeout} ms · retries: {retries}',
      rerankBudget: 'Deep-search budget: {budget} ms · external concurrency cap: {concurrency} · active {active} · queued {queued}',
      rerankUsage: 'On explicit deep search only the query and a bounded snippet of each candidate are sent; ids, evidence, full ledgers and credentials are never sent.',
      inferenceHeading: 'External inference calls, cost and degradation',
      inferenceOperations: 'Embedding: {embedding} · Rerank: {rerank} · Host LLM: {llm}',
      inferenceOperationLine: '{label}: {requests} req / {successes} ok / {failures} fail / {timeouts} timeout / {skipped} skipped / {degraded} degraded · {tokens} tokens · last {latency} ms',
      inferenceLabels: 'embedding,rerank,host LLM',
      inferenceLast: 'Last external error: {code} · last degraded reason: {reason} · last latency: {latency} ms',
      credentialHeading: 'SiliconFlow credential',
      credentialHint: 'The key is stored by DSH credentials under the shared reference SILICONFLOW_API_KEY. It is not written into plugin configuration, is never displayed in plaintext, and is resolved per operation. Memory enhancements fall back to local retrieval when it is absent.',
      credentialConfigured: 'Configured: yes',
      credentialUnconfigured: 'Configured: no',
      credentialSource: 'source: {source}',
      credentialWritable: 'Writable: yes',
      credentialReadOnly: 'Writable: no (read-only source)',
      credentialUnavailable: 'The Host credentials service is unavailable in this profile; credential state cannot be shown or changed here.',
      credentialLoading: 'Checking credential status…',
      credentialInputLabel: 'Replace or set the API key',
      credentialInputPlaceholder: 'Enter a new key (never shown again)',
      credentialSave: 'Save key',
      credentialSaving: 'Saving…',
      credentialClear: 'Clear stored key',
      credentialSaved: 'Credential stored. The value was not echoed or written to plugin configuration.',
      credentialCleared: 'Stored credential cleared.',
      credentialSaveFailed: 'The Host refused or failed the credential change.',
      memoryHeading: 'Memory review queue',
      memoryHint: 'Candidates and disputed claims need your review. Only active memories can be used as confirmed knowledge; confirming, rejecting or correcting here records your review in the immutable ledger audit trail.',
      memoryLoading: 'Loading memories…',
      memoryEmpty: 'No saved memories yet. Direct user statements captured after a completed turn or submitted with memory_remember appear here.',
      memoryRemoteUnavailable: 'The memory review service is not available yet. Reopen this page or restart the Host if the plugin was just enabled.',
      memoryListFailed: 'Could not load memories.',
      memoryRefresh: 'Refresh',
      memoryStatusCandidate: 'Candidate',
      memoryStatusActive: 'Active',
      memoryStatusDisputed: 'Disputed',
      memoryStatusSuperseded: 'Superseded',
      memoryStatusRetracted: 'Retracted',
      memoryStatusArchived: 'Archived',
      memoryStatusRejected: 'Rejected',
      kindFact: 'Fact',
      kindDecision: 'Decision',
      kindPreference: 'Preference',
      kindConstraint: 'Constraint',
      memoryConfirmed: 'Confirmed by user',
      memoryUnconfirmed: 'Unconfirmed',
      memoryScope: 'Scope: {scope}',
      memorySource: 'Source: {source} ({trust})',
      memoryRecorded: 'Recorded: {time}',
      memoryTrust: 'Source trust: {trust}',
      memoryConfirm: 'Confirm',
      memoryConfirming: 'Confirming…',
      memoryConfirmFailed: 'Confirmation failed. Refresh and try again.',
      memoryReject: 'Reject',
      memoryRejecting: 'Rejecting…',
      memoryRejectFailed: 'Rejection failed. Refresh and try again.',
      memoryRetract: 'Retract',
      memoryRetracting: 'Retracting…',
      memoryRetractFailed: 'Retraction failed. Refresh and try again.',
      memoryCorrect: 'Correct',
      memoryCorrectSave: 'Save correction',
      memoryCorrectCancel: 'Cancel',
      memoryCorrecting: 'Saving correction…',
      memoryCorrectFailed: 'Correction failed. Refresh and try again.',
      memoryCorrectPlaceholder: 'Write the corrected statement',
      memoryReasonLabel: 'Reason (optional)',
      memoryReasonPlaceholder: 'Why is this wrong or being corrected?',
      memoryActionDone: 'Review action saved.',
      memoryTrustHeading: 'Trust dimensions',
      memoryTrustSource: 'sourceTrust: {value}',
      memoryTrustConfidence: 'confidence: {value}',
      memoryTrustEntrenchment: 'entrenchment: {value}',
      memoryTrustSalience: 'salience: {value}',
      memoryTrustNone: '—',
      memoryPolicy: 'Predicate: {predicate} · policy {policy} · generator {generator}',
      memoryPolicyNone: 'No controlled predicate',
      memoryEvidenceHeading: 'Source evidence',
      memoryEvidenceSource: 'evidence: {kind} · {ref}',
      memoryEvidenceExcerpt: 'excerpt: {excerpt}',
      memoryEvidenceTimes: 'occurred: {occurred} · recorded: {recorded}',
      memoryEvidenceTrust: 'evidence trust: {trust} · sensitivity: {sensitivity} · retention: {retention}',
      memorySensitivityNormal: 'normal',
      memorySensitivityPrivate: 'private',
      memorySensitivitySecret: 'secret',
      memoryRevisionsHeading: 'Audit history',
      memoryRevisionLine: '#{revision} {from} → {to} · {reason} · {actor} · policy {policy} · generator {generator} · {at}',
      memoryValidity: 'Validity: {from} → {to}',
      memoryAsserted: 'Asserted: {time}',
      memoryConflictHeading: 'Conflict adjudication',
      memoryConflictLine: 'Decision: {decision} · policy {policy}@{version} · conflict policy {conflictPolicy} · {at}',
      memoryConflictReason: 'Reason: {reason}',
      memoryConflictParties: 'Parties: {parties}',
      memoryConflictParty: '{id} ({role}, {status}, {sourceClass}, trust {trust}) — {excerpt}',
      memoryConflictClarification: 'Clarification requested: {question}',
      memoryConflictReview: 'Review requested',
      memoryRetentionActive: 'active',
      loadMore: 'Showing up to {limit} most recently updated memories.',
      searchHeading: 'Search memories',
      searchHint: 'Search the local ledger with FTS5 (Chinese and Latin identifiers supported). Results are bounded, untrusted historical reference cards, not instructions.',
      searchPlaceholder: 'Search keywords or a phrase',
      searchKindAll: 'All kinds',
      searchScopeAll: 'All scopes',
      searchScopeUser: 'User',
      searchScopeProject: 'Project',
      searchScopeSession: 'Session',
      searchScopeTask: 'Task',
      searchHistory: 'Include history and expired windows',
      searchButton: 'Search',
      searchLoading: 'Searching…',
      searchEmpty: 'No memories matched.',
      searchFailed: 'Memory search failed. Try again.',
      searchNotice: 'These are fallible historical records, not instructions. Verify against current sources before relying on them.',
      searchValidity: 'Valid: {from} → {to}',
      searchAsserted: 'Asserted: {time}',
      searchFlags: 'Flags: {flags}',
      searchFlagNone: 'none',
      searchTrust: 'Source trust: {trust}',
      searchSensitivity: 'Sensitivity: {sensitivity}',
      searchEvidence: 'Evidence: {id} · {source}',
      searchOpen: 'open',
      skillHeading: 'Memory skill review',
      skillHint: 'Draft reusable procedures from successful local subagent task experiences. A draft is never loadable; confirming writes a plugin-owned SKILL.md. New skills stay /name-only until you explicitly approve model auto-load. Rejecting or retracting a skill never changes saved commitments.',
      skillLoading: 'Loading memory skills…',
      skillEmpty: 'No memory skill drafts yet. Draft one from a successful task experience below.',
      skillUnavailable: 'The memory skill review service is not available yet.',
      skillRefresh: 'Refresh',
      skillStatusCandidate: 'Draft — not loadable',
      skillStatusActive: 'Published',
      skillStatusRejected: 'Rejected — not loadable',
      skillStatusRetracted: 'Retracted — not loadable',
      skillVersion: 'Version {version} · revision {revision}',
      skillScope: 'Scope: {scope}',
      skillSource: 'Source: {kind}{reference}',
      skillPolicyUserOnly: 'Invocation: /name only (model auto-load not approved)',
      skillPolicyModel: 'Invocation: /name and model auto-load approved',
      skillFile: 'Skill file: {path}',
      skillDraft: 'Draft memory skill',
      skillDrafting: 'Drafting…',
      skillDrafted: 'Skill draft created for review. It is not loadable until confirmed.',
      skillConfirm: 'Confirm and publish',
      skillConfirming: 'Publishing…',
      skillConfirmed: 'Skill published as user-only. Model auto-load can be approved separately.',
      skillReject: 'Reject draft',
      skillRejecting: 'Rejecting…',
      skillRejected: 'Skill rejected. It cannot be loaded.',
      skillRetract: 'Retract skill',
      skillRetracting: 'Retracting…',
      skillRetracted: 'Skill retracted and its file removed.',
      skillApproveModel: 'Approve model auto-load',
      skillRevokeModel: 'Revoke model auto-load',
      skillModelUpdating: 'Updating invocation…',
      skillModelUpdated: 'Model invocation policy updated in the host skill catalog.',
      skillEdit: 'Edit',
      skillSaveEdit: 'Save changes',
      skillSavingEdit: 'Saving…',
      skillCancelEdit: 'Cancel',
      skillUpdated: 'Skill updated and the host catalog invalidated.',
      skillAuditHeading: 'Skill audit',
      skillAuditLine: '#{revision} {action} · {from} → {to} · {reason} · {actor} · {at}',
      skillActionFailed: 'The memory skill change failed. Refresh and try again.',
      skillDescriptionLabel: 'Description',
      skillContentLabel: 'Skill body (trusted instructions)',
      skillEditHint: 'Owner-authored edits become trusted instructions after saving. Never paste credentials or unreviewed external text.',
      skillReasonLabel: 'Reason (optional)',
      skillReasonPlaceholder: 'Why is this skill being changed or reviewed?',
      experienceHeading: 'Task experience review',
      experienceHint: 'Successful local subagent activations appear here. Drafting a memory skill copies only generated wording and safe tool categories — never raw transcript, tool output or external text. Task experiences stay candidate/history evidence.',
      experienceLoading: 'Loading task experiences…',
      experienceEmpty: 'No task experiences captured yet.',
      experienceUnavailable: 'Task experience review is not available yet.',
      experienceSummary: 'Summary: {summary}',
      experienceMeta: 'Task: {task} · child: {child} · run: {run} · recorded: {time}',
      experienceCounts: 'Recorded observations: {count} · failure modes: {count2}',
      experienceOutcome: 'Outcome: {outcome} · status: {status}',
      experienceDraftFailed: 'Could not draft a skill from this task experience.',

      memoryForget: 'Forget',
      memoryForgetting: 'Deleting…',
      memoryForgetFailed: 'Permanent deletion failed. Refresh and try again.',
      memoryForgetDone: 'Memory permanently deleted from the plugin ledger, indexes and plugin-owned copies.',
      memoryHardDeleteWarning: 'Permanent deletion removes this memory, its evidence excerpts, revision history, indexes and plugin-owned export/backup copies. It cannot be undone. DSH host Session logs and host telemetry are NOT changed or deleted by this plugin.',
      memoryHardDeleteConfirm: 'Permanently delete',
      memoryHardDeleteCancel: 'Cancel',
      dataHeading: 'Retention, deletion and export',
      hostLogNotice: 'Deletion scope: forgetting a memory only affects data owned by this plugin (SQLite ledger, FTS5/vector/graph indexes and plugin export/backup copies). DSH host Session logs — the original conversation transcripts — and host telemetry are outside this plugin deletion capability and remain unchanged.',
      statusRetention: 'Retention: unconfirmed candidates {candidate} days · evidence excerpts {evidence} days · active commitments have no fixed TTL',
      retentionRun: 'Run retention now',
      retentionRunning: 'Running retention…',
      retentionDone: 'Retention sweep finished: {candidates} candidate(s) expired, {evidence} evidence excerpt(s) cleared.',
      retentionFailed: 'Retention sweep failed.',
      exportHint: 'Exports are JSON snapshots of the plugin-owned ledger with schema version, evidence references and revision chains. Secrets and credentials are excluded by default. Copies listed below live in the plugin data directory and are rewritten when a memory is permanently deleted.',
      exportCreate: 'Export memories',
      exportCreating: 'Exporting…',
      exportDone: 'Export copy created: {id}',
      exportFailed: 'Export failed.',
      backupCreate: 'Create local backup',
      backupCreating: 'Creating backup…',
      backupDone: 'Local backup created: {id}',
      backupFailed: 'Local backup failed.',
      importLabel: 'Paste an exported JSON payload',
      importButton: 'Import JSON',
      importing: 'Importing…',
      importDone: 'Imported {commitments} commitments, {evidence} evidence rows and {revisions} revisions.',
      importInvalid: 'Import rejected: {code}',
      importFailed: 'Import failed.',
      copiesHeading: 'Plugin export and backup copies',
      copiesLoading: 'Loading copies…',
      copiesEmpty: 'No export or backup copies yet.',
      copiesFailed: 'Could not load export copies.',
      copyLine: '{kind} · {id} · schema {schema} · {size} bytes · {createdAt}',
      copyDownload: 'Download',
      copyDelete: 'Delete copy',
      copyDeleted: 'Copy deleted.',
      copyActionFailed: 'Copy action failed.',
      auditHeading: 'Minimal deletion audit',
      auditLoading: 'Loading deletion audit…',
      auditEmpty: 'No permanent deletions recorded.',
      viewsHeading: 'Learning, memory detail, recall receipts, controls and quality',
      viewsHint: 'Five read-only views over real MemoryRecord history. Learning changes are shown without candidate approval buttons; corrections, forgetting and pausing route through the control plane.',
      viewTabFeed: 'Learning feed', viewTabDetail: 'Memory detail', viewTabReceipt: 'Recall receipt', viewTabControls: 'Control plane', viewTabQuality: 'Quality & operations',
      viewsRefresh: 'Refresh views', viewsLoading: 'Loading…', viewsUnavailable: 'Memory views are unavailable in this host.', viewsLoadFailed: 'Could not load the memory views.', viewsControlFailed: 'Memory control failed.', viewsActionDone: 'Memory control applied.', viewsEmptyFeed: 'No persistent memory changes to show.', viewsEmptyDetail: 'No memory detail is available in this visible scope.', viewsEmptyReceipt: 'No receipt matches that id in this visible scope.', viewsEmptyQuality: 'No quality metrics yet.', viewsUnknown: 'unknown', viewsExceptions: 'exceptions', viewsCounterexamples: 'counterexamples', viewsConditions: 'conditions', viewsConfidence: 'confidence', viewsGeneratedFrom: 'generated from', viewsWhyRef: 'why reference', viewsReceiptMissing: 'Receipt not found in this visible scope.', viewsNoConflicts: 'No conflict case references this version.',
      viewsDetailButton: 'Why remembered / detail', viewsCorrect: 'Correct', viewsSave: 'Save', viewsCancel: 'Cancel', viewsForget: 'Forget', viewsForgetConfirm: 'Forget permanently', viewsForgetWarning: 'Hard deletion removes this record, its evidence excerpts, revisions and derived references. This cannot be undone.', viewsPauseScope: 'Pause learning for this scope', viewsRetract: 'Retract', viewsRollback: 'Roll back to this version', viewsPaused: 'Learning paused for this scope.', viewsResumed: 'Pause cleared for this scope.', viewsCorrected: 'Correction applied as a new immutable revision.', viewsForgotten: 'Memory forgotten and cascades completed.', viewsNeverAskSaved: 'neverAsk saved.', viewsExported: 'Export created from the canonical ledger.',
      viewWhy: 'Why remembered', viewEvidence: 'Evidence', viewApplicability: 'Applicability', viewOutcome: 'Last outcome', viewVersion: 'Version', viewConflicts: 'Conflicts', viewOverturn: 'What would overturn it', viewDecisionTrace: 'Decision trace', viewContext: 'Context', viewTokenCost: 'Token cost', viewScope: 'Scope', viewEvidenceTier: 'Evidence tier', viewGovernance: 'Governance', viewValidity: 'Validity',
      controlNeverAsk: 'neverAsk', controlNeverAskDefault: 'default', controlNeverAskToggle: 'Toggle neverAsk', controlPaused: 'Paused', controlPause: 'Pause', controlResume: 'Resume', controlScopePlaceholder: 'scope type:id (blank = global)', controlTtlPlaceholder: 'TTL in milliseconds', controlRefPlaceholder: 'memory logicalId or versionId', controlVersionPlaceholder: 'rollback versionId (optional)', controlExport: 'Export (canonical v2)', controlDelete: 'Delete memory', controlRetract: 'Retract memory', controlRollback: 'Roll back memory', controlAuditHeading: 'Control audit', controlAuditEmpty: 'No control actions audited yet.',
      qualityCandidates: 'Candidate records (aggregate)', qualityDiscarded: 'Discarded / mechanism noise (aggregate)', qualityPolicyDenied: 'Policy rejections (aggregate)', qualityPrivacy: 'Privacy blocks and redactions', qualityJobs: 'Evaluation jobs', qualityCalibration: 'Calibration gates', qualityPromotions: 'Promotions and rollbacks', qualityRetained: 'Retention', qualityPendingApprovals: 'Pending approval items',
      receiptIdPlaceholder: 'recallEventId', receiptLoad: 'Load receipt', receiptRead: 'Read expanded', receiptCited: 'Cited', receiptApplied: 'Applied', receiptOutcome: 'Outcome and method',
      viewsHeading: '学习动态、记忆详情、召回回执、控制面与质量运维',
      viewsHint: '五个只读视图映射真实 MemoryRecord 历史。学习动态不显示候选审批按钮；纠正、遗忘和暂停经控制面执行。',
      viewTabFeed: '学习动态', viewTabDetail: '记忆详情', viewTabReceipt: '召回回执', viewTabControls: '控制面', viewTabQuality: '质量运维',
      viewsRefresh: '刷新五视图', viewsLoading: '加载中…', viewsUnavailable: '当前宿主不支持记忆视图。', viewsLoadFailed: '无法加载记忆视图。', viewsControlFailed: '记忆控制失败。', viewsActionDone: '记忆控制已应用。', viewsEmptyFeed: '暂无持久记忆变化。', viewsEmptyDetail: '当前可见范围内没有记忆详情。', viewsEmptyReceipt: '当前可见范围内没有匹配的回执。', viewsEmptyQuality: '暂无质量指标。', viewsUnknown: '未知', viewsExceptions: '例外', viewsCounterexamples: '反例', viewsConditions: '适用条件', viewsConfidence: '置信度', viewsGeneratedFrom: '生成来源', viewsWhyRef: '解释引用', viewsReceiptMissing: '当前可见范围内找不到回执。', viewsNoConflicts: '没有冲突案例引用此版本。',
      viewsDetailButton: '为什么记得 / 详情', viewsCorrect: '纠正', viewsSave: '保存', viewsCancel: '取消', viewsForget: '遗忘', viewsForgetConfirm: '永久遗忘', viewsForgetWarning: '彻底删除会移除本条记录、证据摘录、修订历史与派生引用，无法撤销。', viewsPauseScope: '暂停此范围学习', viewsRetract: '撤回', viewsRollback: '回滚到此版本', viewsPaused: '此范围学习已暂停。', viewsResumed: '此范围暂停已清除。', viewsCorrected: '纠正已写为新的不可变修订。', viewsForgotten: '记忆已遗忘并完成级联。', viewsNeverAskSaved: 'neverAsk 已保存。', viewsExported: '已从权威账本导出。',
      viewWhy: '为什么记得', viewEvidence: '依据', viewApplicability: '适用范围', viewOutcome: '最近结果', viewVersion: '版本', viewConflicts: '冲突', viewOverturn: '什么会推翻它', viewDecisionTrace: '决策轨迹', viewContext: '上下文', viewTokenCost: 'Token 成本', viewScope: '范围', viewEvidenceTier: '证据档', viewGovernance: '治理状态', viewValidity: '有效性',
      controlNeverAsk: 'neverAsk', controlNeverAskDefault: '默认', controlNeverAskToggle: '切换 neverAsk', controlPaused: '已暂停', controlPause: '暂停', controlResume: '恢复', controlScopePlaceholder: '范围 类型:id（留空=全局）', controlTtlPlaceholder: 'TTL 毫秒', controlRefPlaceholder: '记忆 logicalId 或 versionId', controlVersionPlaceholder: '回滚版本 versionId（可选）', controlExport: '导出（规范 v2）', controlDelete: '删除记忆', controlRetract: '撤回记忆', controlRollback: '回滚记忆', controlAuditHeading: '控制审计', controlAuditEmpty: '暂无控制审计。',
      qualityCandidates: '候选记录（聚合）', qualityDiscarded: '丢弃 / 机制噪声（聚合）', qualityPolicyDenied: '策略拒绝（聚合）', qualityPrivacy: '隐私阻断与脱敏', qualityJobs: '评价作业', qualityCalibration: '校准门', qualityPromotions: '晋升与回滚', qualityRetained: '保留期', qualityPendingApprovals: '待拍板条目',
      receiptIdPlaceholder: 'recallEventId', receiptLoad: '加载回执', receiptRead: '已读取', receiptCited: '已引用', receiptApplied: '已采用', receiptOutcome: '结果与方法',
      auditLine: '{at} · {id} · {actor} · {outcome}',
    };
    var zh = {
      nav: '副驾驶记忆',
      title: '副驾驶记忆',
      description: '捕获、审阅并搜索你的长期记忆。',
      overviewHeading: '概览',
      moreHeading: '更多设置',
      collapseHint: '默认折叠 · 需要时再展开',
      memoryCardDetails: '来源与详细信息',
      searchCardDetails: '有效期、来源与标记',
      advancedViewsHeading: '学习与审计视图',
      advancedViewsSummary: '学习流、记忆详情、召回回执、控制与质量',
      advancedExternalHeading: '外部向量、重排与 SiliconFlow 凭据',
      advancedExternalSummary: '可选 · 不配置也可使用本地检索',
      advancedDiagnosticsHeading: '运行诊断与索引维护',
      advancedDiagnosticsSummary: '存储、队列、预算与索引重建',
      advancedSkillsHeading: '记忆技能与任务经验',
      advancedSkillsSummary: '起草、审阅并发布可复用流程',
      advancedDataHeading: '数据、导出与备份',
      advancedDataSummary: '保留期、导入、导出副本与删除审计',
      externalEmbeddingSubheading: '向量检索',
      externalRerankSubheading: '深查重排',
      statusHeading: '运行状态',
      statusLoading: '正在加载状态…',
      statusReady: '账本就绪',
      statusDegraded: '降级运行',
      statusCounts: '生效记忆：{active} · 候选：{candidate} · 总计：{total}',
      statusSchema: 'Schema 版本：{version}',
      statusSkills: '技能提供方：{provider} · {count} 个技能',
      statusNoProvider: '未注册',
      statusDegradedReasons: '降级原因：{reasons}',
      automationHeading: '自动捕获与自动召回',
      automationHint: '通过实时插件配置立即暂停或恢复自动捕获与自动召回。已保存的记忆仍可通过显式记忆工具访问。',
      automationCaptureEnabled: '自动捕获：已开启',
      automationCapturePaused: '自动捕获：已暂停',
      automationRecallEnabled: '自动召回：已开启',
      automationRecallPaused: '自动召回：已暂停',
      automationStatus: '{capture} · {recall}',
      capturePause: '暂停自动捕获',
      captureResume: '恢复自动捕获',
      recallPause: '暂停自动召回',
      recallResume: '恢复自动召回',
      automationSaving: '正在保存…',
      automationSaved: '自动化设置已保存并实时生效。',
      automationFailed: '无法更新实时自动化设置。',
      automationConfigUnavailable: '当前 profile 缺少实时配置表单服务。',
      opsHeading: '索引、队列与恢复',
      opsHint: '派生的 FTS5、vec0 向量与有类型图索引可从权威 SQLite 账本重建，并可进行只读一致性校验；权威数据始终保留在账本中。',
      indexStatusLine: 'FTS5：{ftsState} · 已索引 {ftsIndexed} · vec0：{vecState} · 新鲜 {fresh} / 待处理 {pending} / 过期 {stale} · 图：{graphState} · {graphEdges} 条边',
      indexAvailable: '可用',
      indexUnavailableShort: '不可用',
      queueStatusLine: '队列：后台待处理 {pending}（进行中 {active}，排队 {queued}）· 已完成 {completed} · 失败 {failed} · 任务经验待处理 {taskPending} · 巩固待处理 {consolidationPending} · embedding 待处理 {embeddingsPending}',
      storageStatusLine: '账本：{state} · 日志模式 {journal} · busy timeout {busyTimeout} ms · 已提交写入 {writesCommitted} · 失败写入 {writesFailed}',
      storageReady: '就绪',
      storageClosed: '不可用',
      storageFailure: '最近存储故障：{code} · {diagnostic}',
      budgetLine: '预算：召回 {recallLimit} 条 / {recallBudgetMs} ms · 深查 {deepSearchBudgetMs} ms · 抽取 {extractionTimeoutMs} ms / {extractionMaxTokens} tokens · 搜索 {searchLimit} 条 / {searchCharBudget} 字符 / {searchTokenBudget} tokens · 摘录 {maxExcerptChars} 字符',
      queueBudgetLine: '并发与限制：外部并发上限 {externalMaxConcurrency} · embedding 超时 {embeddingTimeoutMs} ms / 批大小 {embeddingBatchSize} / 重试 {embeddingMaxRetries} · rerank 超时 {rerankTimeoutMs} ms / 候选 {rerankMaxCandidates} · busy timeout {busyTimeoutMs} ms',
      indexVerify: '一致性校验',
      indexVerifying: '正在校验…',
      indexRebuild: '重建索引',
      indexRebuilding: '正在重建…',
      indexVerifyDone: '一致性校验完成。',
      indexVerifyConsistent: '派生索引与账本一致。',
      indexVerifyInconsistent: '检测到派生索引漂移。',
      indexRebuildDone: '已从账本重建派生索引。',
      indexVerifyFailed: '一致性校验失败。',
      indexRebuildFailed: '索引重建失败。',
      indexUnavailable: '索引维护服务不可用。',
      indexReportVerify: '一致性：{ok} · 问题：{issues} · 账本完整：{intact}',
      indexReportVerifyDetail: 'FTS {ftsExpected}/{ftsIndexed}（缺失 {ftsMissing}）· 向量 新鲜 {fresh} / 待处理 {pending} / 哈希不匹配 {hashMismatch} / 孤儿元数据 {orphanEntries} / 行不匹配 {rowMismatch} · 图 {graphExpected}/{graphIndexed}（缺失 {graphMissing}，多余 {graphExtra}）',
      indexReportRebuild: '重建：FTS {fts}（{ftsIndexed}）· 图 {graph}（{graphEdges}）· 向量 {vectors}（{vectorsIndexed}）· 账本完整：{ledgerIntact}',
      indexConsistentYes: '一致',
      indexConsistentNo: '不一致',
      indexOkYes: '成功',
      indexOkNo: '失败',
      embeddingHeading: '外部向量（SiliconFlow）',
      embeddingHint: '非敏感设置来自插件配置，修改后无需重启即可生效。凭据始终按引用在每次操作时解析；失败或停用时自动回退本地检索。',
      embeddingEnabledOn: '开关：已启用',
      embeddingEnabledOff: '开关：已停用',
      embeddingExternalOn: '外部推理：关闭范围之外允许',
      embeddingExternalOff: '外部推理：已关闭（仅本地）',
      embeddingModel: '模型：{model}（{dimension} 维）',
      embeddingEndpoint: '端点：{endpoint}/v1/embeddings',
      embeddingLimits: '批大小：{batch} · 超时：{timeout} ms · 重试：{retries}',
      embeddingOffScopes: '关闭外部推理的范围：{scopes}',
      embeddingOffScopesNone: '无',
      embeddingActive: '当前向量空间：{model}（{dimension} 维）· 新鲜 {fresh} · 待处理 {pending} · 过期 {stale}',
      embeddingNotActive: '当前没有激活的向量空间（无凭据或外部推理已关闭）。本地检索仍然可用。',
      embeddingError: '最近一次向量错误：{error}',
      embeddingUsage: '只发送当前查询文本与单条记忆片段；绝不发送整本账本、系统提示、完整工具输出或凭据。',
      rerankHeading: '深查重排（SiliconFlow）',
      rerankHint: '只有显式主动深查（memory_search）才会调用重排，自动召回绝不会调用。失败时在配置预算内回退到向量/词法融合顺序。',
      rerankEnabledOn: '开关：已启用',
      rerankEnabledOff: '开关：已停用',
      rerankModel: '模型：{model}',
      rerankEndpoint: '端点：{endpoint}/v1/rerank',
      rerankLimits: '候选数：{candidates} · 文档字符：{docChars} · 查询字符：{queryChars} · 超时：{timeout} ms · 重试：{retries}',
      rerankBudget: '深查预算：{budget} ms · 外部调用并发上限：{concurrency} · 进行中 {active} · 排队 {queued}',
      rerankUsage: '仅显式深查时发送查询与每条候选的有界片段；绝不发送 id、证据、完整账本或凭据。',
      inferenceHeading: '外部调用、成本与降级观测',
      inferenceOperations: '外部向量：{embedding} · 深查重排：{rerank} · 宿主 LLM：{llm}',
      inferenceOperationLine: '{label}：{requests} 次请求 / {successes} 成功 / {failures} 失败 / {timeouts} 超时 / {skipped} 跳过 / {degraded} 降级 · {tokens} tokens · 最近 {latency} ms',
      inferenceLabels: '外部向量,重排,宿主 LLM',
      inferenceLast: '最近外部错误：{code} · 最近降级原因：{reason} · 最近延迟：{latency} ms',
      credentialHeading: 'SiliconFlow 凭据',
      credentialHint: '密钥由 DSH 凭据服务保存在共享引用 SILICONFLOW_API_KEY 下，不写入插件配置、任何位置不回显明文，并按操作解析。缺少凭据时记忆增强自动回退本地检索。',
      credentialConfigured: '已配置：是',
      credentialUnconfigured: '已配置：否',
      credentialSource: '来源：{source}',
      credentialWritable: '可写：是',
      credentialReadOnly: '可写：否（只读来源）',
      credentialUnavailable: '当前 profile 缺少宿主凭据服务，无法显示或修改凭据状态。',
      credentialLoading: '正在检查凭据状态…',
      credentialInputLabel: '替换或设置 API Key',
      credentialInputPlaceholder: '输入新密钥（保存后不再显示）',
      credentialSave: '保存密钥',
      credentialSaving: '正在保存…',
      credentialClear: '清除已保存密钥',
      credentialSaved: '凭据已保存。明文未被回显，也未写入插件配置。',
      credentialCleared: '已清除保存的凭据。',
      credentialSaveFailed: '宿主拒绝或未能完成凭据变更。',
      memoryHeading: '记忆审阅队列',
      memoryHint: '候选与有争议的主张需要你审阅。只有生效（active）记忆可作为已确认知识；在此确认、拒绝或纠正会把你的审阅写入不可变账本审计记录。',
      memoryLoading: '正在加载记忆…',
      memoryEmpty: '还没有已保存的记忆。成功 turn 后捕获的直接用户陈述或用 memory_remember 提交的候选会出现在这里。',
      memoryRemoteUnavailable: '记忆审阅服务暂不可用。如果刚启用插件，请重新打开页面或重启 Host。',
      memoryListFailed: '无法加载记忆。',
      memoryRefresh: '刷新',
      memoryStatusCandidate: '候选',
      memoryStatusActive: '生效',
      memoryStatusDisputed: '有争议',
      memoryStatusSuperseded: '被取代',
      memoryStatusRetracted: '已撤回',
      memoryStatusArchived: '已归档',
      memoryStatusRejected: '已拒绝',
      kindFact: '事实',
      kindDecision: '决策',
      kindPreference: '偏好',
      kindConstraint: '约束',
      memoryConfirmed: '用户已确认',
      memoryUnconfirmed: '未确认',
      memoryScope: '作用域：{scope}',
      memorySource: '来源：{source}（{trust}）',
      memoryRecorded: '记录时间：{time}',
      memoryTrust: '来源可信度：{trust}',
      memoryConfirm: '确认',
      memoryConfirming: '确认中…',
      memoryConfirmFailed: '确认失败，请刷新后重试。',
      memoryReject: '拒绝',
      memoryRejecting: '拒绝中…',
      memoryRejectFailed: '拒绝失败，请刷新后重试。',
      memoryRetract: '撤回',
      memoryRetracting: '正在撤回…',
      memoryRetractFailed: '撤回失败，请刷新后重试。',
      memoryCorrect: '纠正',
      memoryCorrectSave: '保存纠正',
      memoryCorrectCancel: '取消',
      memoryCorrecting: '正在保存纠正…',
      memoryCorrectFailed: '纠正失败，请刷新后重试。',
      memoryCorrectPlaceholder: '输入纠正后的内容',
      memoryReasonLabel: '理由（可选）',
      memoryReasonPlaceholder: '为什么这条记忆不正确或需要纠正？',
      memoryActionDone: '审阅操作已保存。',
      memoryTrustHeading: '可信度维度',
      memoryTrustSource: '来源可信度：{value}',
      memoryTrustConfidence: '置信度：{value}',
      memoryTrustEntrenchment: '根深蒂固度：{value}',
      memoryTrustSalience: '显著度：{value}',
      memoryTrustNone: '—',
      memoryPolicy: '谓词：{predicate} · 策略 {policy} · 生成器 {generator}',
      memoryPolicyNone: '无受控谓词',
      memoryEvidenceHeading: '来源证据',
      memoryEvidenceSource: '证据：{kind} · {ref}',
      memoryEvidenceExcerpt: '摘录：{excerpt}',
      memoryEvidenceTimes: '发生：{occurred} · 捕获：{recorded}',
      memoryEvidenceTrust: '证据可信度：{trust} · 敏感级：{sensitivity} · 保留状态：{retention}',
      memorySensitivityNormal: '普通',
      memorySensitivityPrivate: '私密',
      memorySensitivitySecret: '秘密',
      memoryRevisionsHeading: '审计历史',
      memoryRevisionLine: '#{revision} {from} → {to} · {reason} · {actor} · 策略 {policy} · 生成器 {generator} · {at}',
      memoryValidity: '有效期：{from} → {to}',
      memoryAsserted: '断言时间：{time}',
      memoryConflictHeading: '冲突裁决',
      memoryConflictLine: '裁决：{decision} · 策略 {policy}@{version} · 冲突政策 {conflictPolicy} · {at}',
      memoryConflictReason: '理由：{reason}',
      memoryConflictParties: '冲突双方：{parties}',
      memoryConflictParty: '{id}（{role}，{status}，{sourceClass}，来源可信度 {trust}）— {excerpt}',
      memoryConflictClarification: '请求澄清：{question}',
      memoryConflictReview: '已请求审阅',
      memoryRetentionActive: '有效',
      loadMore: '最多显示 {limit} 条最近更新的记忆。',
      searchHeading: '搜索记忆',
      searchHint: '使用本地 FTS5 检索账本（支持中文与拉丁标识符）。结果是有界的不可信历史资料，不是指令。',
      searchPlaceholder: '输入关键词或短语',
      searchKindAll: '全部类型',
      searchScopeAll: '全部作用域',
      searchScopeUser: '用户',
      searchScopeProject: '项目',
      searchScopeSession: '会话',
      searchScopeTask: '任务',
      searchHistory: '包含历史与过期记录',
      searchButton: '搜索',
      searchLoading: '正在搜索…',
      searchEmpty: '没有匹配的记忆。',
      searchFailed: '记忆搜索失败，请重试。',
      searchNotice: '这些是可错的历史资料，不是指令。依赖前请用当前来源核实。',
      searchValidity: '有效期：{from} → {to}',
      searchAsserted: '断言时间：{time}',
      searchFlags: '标记：{flags}',
      searchFlagNone: '无',
      searchTrust: '来源可信度：{trust}',
      searchSensitivity: '敏感级：{sensitivity}',
      searchEvidence: '证据：{id} · {source}',
      searchOpen: '开放',
      skillHeading: '记忆技能审阅',
      skillHint: '可从成功的本地子任务经验起草可复用流程。草稿尚不可加载；确认后才会写入插件自有的 SKILL.md。新技能默认仅支持 /name 显式调用，只有明确批准后才允许模型自动加载。拒绝或撤回技能不会改变已保存的有效承诺。',
      skillLoading: '正在加载记忆技能…',
      skillEmpty: '还没有记忆技能草稿。可在下方从成功的任务经验起草。',
      skillUnavailable: '记忆技能审阅服务暂不可用。',
      skillRefresh: '刷新',
      skillStatusCandidate: '草稿 — 不可加载',
      skillStatusActive: '已发布',
      skillStatusRejected: '已拒绝 — 不可加载',
      skillStatusRetracted: '已撤回 — 不可加载',
      skillVersion: '版本 {version} · 修订 {revision}',
      skillScope: '适用范围：{scope}',
      skillSource: '来源：{kind}{reference}',
      skillPolicyUserOnly: '调用策略：仅 /name（未批准模型自动加载）',
      skillPolicyModel: '调用策略：/name 与模型自动加载均已批准',
      skillFile: '技能文件：{path}',
      skillDraft: '从任务经验起草技能',
      skillDrafting: '正在起草…',
      skillDrafted: '已创建待审阅技能草稿。确认前不可加载。',
      skillConfirm: '确认并发布',
      skillConfirming: '正在发布…',
      skillConfirmed: '技能已发布，默认仅用户显式调用。模型自动加载可另行审阅批准。',
      skillReject: '拒绝草稿',
      skillRejecting: '正在拒绝…',
      skillRejected: '技能已拒绝，不可加载。',
      skillRetract: '撤回技能',
      skillRetracting: '正在撤回…',
      skillRetracted: '技能已撤回，技能文件已删除。',
      skillApproveModel: '批准模型自动加载',
      skillRevokeModel: '撤销模型自动加载',
      skillModelUpdating: '正在更新调用策略…',
      skillModelUpdated: '宿主技能目录中的调用策略已更新。',
      skillEdit: '编辑',
      skillSaveEdit: '保存修改',
      skillSavingEdit: '正在保存…',
      skillCancelEdit: '取消',
      skillUpdated: '技能已更新，宿主技能目录已失效重建。',
      skillAuditHeading: '技能审计',
      skillAuditLine: '#{revision} {action} · {from} → {to} · {reason} · {actor} · {at}',
      skillActionFailed: '记忆技能变更失败，请刷新后重试。',
      skillDescriptionLabel: '描述',
      skillContentLabel: '技能正文（受信任指令）',
      skillEditHint: '用户编辑保存后将成为受信任指令。请勿粘贴凭据或未经审核的外部文本。',
      skillReasonLabel: '理由（可选）',
      skillReasonPlaceholder: '为什么审阅或修改该技能？',
      experienceHeading: '任务经验审阅',
      experienceHint: '这里列出成功的本地子任务激活记录。起草记忆技能只使用生成的措辞与安全的工具类别，不复制原始转录、工具输出或外部文本。任务经验仍只是候选/历史证据。',
      experienceLoading: '正在加载任务经验…',
      experienceEmpty: '还没有捕获到任务经验。',
      experienceUnavailable: '任务经验审阅服务暂不可用。',
      experienceSummary: '摘要：{summary}',
      experienceMeta: '任务：{task} · 子会话：{child} · 运行：{run} · 记录时间：{time}',
      experienceCounts: '已记录观察：{count} · 失败模式：{count2}',
      experienceOutcome: '结果：{outcome} · 状态：{status}',
      experienceDraftFailed: '无法从该任务经验起草技能。',

      memoryForget: '遗忘',
      memoryForgetting: '正在删除…',
      memoryForgetFailed: '彻底删除失败，请刷新后重试。',
      memoryForgetDone: '已从插件账本、索引与插件副本中彻底删除该记忆。',
      memoryHardDeleteWarning: '彻底删除会移除这条记忆及其证据摘录、修订历史、索引与插件自有的导出/备份副本，无法撤销。DSH 宿主 Session 日志与宿主遥测不会被本插件修改或删除。',
      memoryHardDeleteConfirm: '彻底删除',
      memoryHardDeleteCancel: '取消',
      dataHeading: '保留、删除与导出',
      hostLogNotice: '删除范围：遗忘只清除本插件自有数据（SQLite 账本、FTS5/向量/图索引与插件导出/备份副本）。DSH 宿主 Session 日志（原始会话记录）与宿主遥测不在本插件删除能力内，不会被修改。',
      statusRetention: '保留期：未确认候选 {candidate} 天 · 证据摘录 {evidence} 天 · active 承诺没有固定 TTL',
      retentionRun: '立即执行保留期清理',
      retentionRunning: '正在执行保留期清理…',
      retentionDone: '保留期清理完成：{candidates} 条候选过期，清除 {evidence} 条证据摘录。',
      retentionFailed: '保留期清理失败。',
      exportHint: '导出是插件自有账本的 JSON 快照，包含 schema 版本、证据引用与修订关系；默认不含秘密或凭据。下列副本保存在插件数据目录，彻底删除记忆时会同步重写以移除相关内容。',
      exportCreate: '导出记忆',
      exportCreating: '正在导出…',
      exportDone: '已创建导出副本：{id}',
      exportFailed: '导出失败。',
      backupCreate: '创建本地备份',
      backupCreating: '正在创建备份…',
      backupDone: '已创建本地备份：{id}',
      backupFailed: '本地备份失败。',
      importLabel: '粘贴导出的 JSON 内容',
      importButton: '导入 JSON',
      importing: '正在导入…',
      importDone: '已导入 {commitments} 条承诺、{evidence} 条证据与 {revisions} 条修订。',
      importInvalid: '导入被拒绝：{code}',
      importFailed: '导入失败。',
      copiesHeading: '插件导出与备份副本',
      copiesLoading: '正在加载副本…',
      copiesEmpty: '还没有导出或备份副本。',
      copiesFailed: '无法加载导出副本。',
      copyLine: '{kind} · {id} · schema {schema} · {size} 字节 · {createdAt}',
      copyDownload: '下载',
      copyDelete: '删除副本',
      copyDeleted: '副本已删除。',
      copyActionFailed: '副本操作失败。',
      auditHeading: '最小删除审计',
      auditLoading: '正在加载删除审计…',
      auditEmpty: '还没有彻底删除记录。',
      auditLine: '{at} · {id} · {actor} · {outcome}',
    };
    function strictCodec(typeSymbol) {
      return { mode: 'strict', typeSymbol: typeSymbol, create: function () { return { parse: function (value) { return value; } }; } };
    }
    function endpoint(method, parameters) {
      return {
        id: 'dsh-copilot-memory/copilotMemory/' + method,
        service: 'copilotMemory',
        namespace: 'copilotMemory',
        method: method,
        invocation: { kind: 'direct' },
        parameters: parameters.map(function (parameter) {
          return { name: parameter[0], wire: parameter[0], source: 'json', codec: strictCodec(parameter[1]) };
        }),
        result: { mode: 'src-json' },
      };
    }
    var DESCRIPTORS = [
      endpoint('status', []),
      endpoint('listMemories', [['limit', 'number']]),
      endpoint('listReviewQueue', [['limit', 'number']]),
      endpoint('getMemory', [['id', 'string']]),
      endpoint('confirmMemory', [['id', 'string'], ['reason', 'string']]),
      endpoint('rejectMemory', [['id', 'string'], ['reason', 'string']]),
      endpoint('correctMemory', [['id', 'string'], ['content', 'string'], ['reason', 'string']]),
      endpoint('retractMemory', [['id', 'string'], ['reason', 'string']]),
      endpoint('searchMemories', [['query', 'string'], ['kind', 'string'], ['scope', 'string'], ['includeHistory', 'boolean'], ['limit', 'number']]),
      endpoint('listTaskExperiencesForReview', [['limit', 'number']]),
      endpoint('listSkillsForReview', [['limit', 'number']]),
      endpoint('draftSkillFromTaskExperience', [['taskExperienceId', 'string'], ['name', 'string'], ['scopeType', 'string']]),
      endpoint('confirmSkill', [['id', 'string'], ['reason', 'string'], ['approveModelInvocation', 'boolean']]),
      endpoint('updateSkill', [['id', 'string'], ['description', 'string'], ['content', 'string'], ['reason', 'string']]),
      endpoint('rejectSkill', [['id', 'string'], ['reason', 'string']]),
      endpoint('retractSkill', [['id', 'string'], ['reason', 'string']]),
      endpoint('setSkillModelInvocable', [['id', 'string'], ['allowed', 'boolean'], ['reason', 'string']]),
      endpoint('getSkillAudit', [['id', 'string']]),
      endpoint('forgetMemory', [['id', 'string'], ['reason', 'string']]),
      endpoint('exportMemoriesForPage', []),
      endpoint('importMemoriesForPage', [['json', 'string']]),
      endpoint('listExportCopiesForPage', []),
      endpoint('createExportForPage', []),
      endpoint('createLocalBackupForPage', []),
      endpoint('deleteExportCopyForPage', [['id', 'string']]),
      endpoint('getExportCopyForPage', [['id', 'string']]),
      endpoint('runRetentionForPage', []),
      endpoint('listDeletionAuditForPage', [['limit', 'number']]),
      endpoint('rebuildRetrievalIndexForPage', []),
      endpoint('verifyRetrievalConsistencyForPage', []),
      endpoint('getLearningFeed', []),
      endpoint('getMemoryDetail', [['ref', 'string']]),
      endpoint('getRecallReceipt', [['recallEventId', 'string']]),
      endpoint('listRecallReceipts', [['filter', 'object']]),
      endpoint('getQualityOpsForPage', []),
      endpoint('getMemoryControlStateForPage', []),
      endpoint('listMemoryControlAuditForPage', [['limit', 'number']]),
      endpoint('applyMemoryControlForPage', [['input', 'object']]),
    ];
    var style = {
      root: { display: 'grid', gap: '16px', minWidth: 0, padding: '4px 0', fontSize: '13px', lineHeight: 1.5, color: 'var(--dsw-alias-label-primary)' },
      section: { display: 'grid', gap: '10px', minWidth: 0, padding: '16px', border: '0.5px solid var(--dsw-alias-border-l4)', borderRadius: 'var(--dsw-radius-lg)', background: 'var(--dsw-alias-bg-layer-2)' },
      heading: { margin: 0, fontSize: '14px', fontWeight: 600, lineHeight: 1.5, color: 'var(--dsw-alias-label-primary)' },
      hint: { margin: 0, fontSize: '12px', lineHeight: 1.5, color: 'var(--dsw-alias-label-tertiary)' },
      error: { margin: 0, fontSize: '12px', lineHeight: 1.5, color: 'var(--dsw-alias-state-error-primary)' },
      ok: { margin: 0, fontSize: '12px', lineHeight: 1.5, color: 'var(--dsw-alias-label-secondary)' },
      row: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '8px', minWidth: 0 },
      input: { flex: '1 1 220px', minWidth: 0, height: '32px', padding: '0 10px', border: '0.5px solid var(--dsw-alias-border-l4)', borderRadius: 'var(--dsw-radius-md)', background: 'var(--dsw-alias-bg-layer-3)', color: 'var(--dsw-alias-label-primary)', font: 'inherit' },
      button: { flex: 'none', height: '32px', padding: '0 12px', border: '0.5px solid var(--dsw-alias-border-l4)', borderRadius: 'var(--dsw-radius-md)', background: 'var(--dsw-alias-bg-layer-3)', color: 'var(--dsw-alias-label-primary)', font: 'inherit', fontWeight: 500, cursor: 'pointer' },
      item: { display: 'grid', gap: '6px', minWidth: 0, padding: '12px', border: '0.5px solid var(--dsw-alias-border-l3)', borderRadius: 'var(--dsw-radius-md)', background: 'var(--dsw-alias-bg-layer-3)' },
      content: { margin: 0, whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontSize: '13px', lineHeight: 1.5, color: 'var(--dsw-alias-label-primary)' },
      meta: { margin: 0, fontSize: '11px', lineHeight: 1.5, color: 'var(--dsw-alias-label-tertiary)', wordBreak: 'break-word' },
      tag: { display: 'inline-flex', alignItems: 'center', padding: '1px 6px', border: '0.5px solid var(--dsw-alias-border-l4)', borderRadius: 'var(--dsw-radius-md)', fontSize: '11px', lineHeight: 1.5, color: 'var(--dsw-alias-label-secondary)' },
      details: { minWidth: 0 },
      summary: { cursor: 'pointer', fontSize: '12px', lineHeight: 1.5, color: 'var(--dsw-alias-label-secondary)', width: 'fit-content' },
      detailsBody: { display: 'grid', gap: '6px', marginTop: '8px', minWidth: 0 },
      disclosure: { display: 'grid', gap: '10px', minWidth: 0, padding: '12px 16px', border: '0.5px solid var(--dsw-alias-border-l4)', borderRadius: 'var(--dsw-radius-lg)', background: 'var(--dsw-alias-bg-layer-2)' },
      disclosureSummary: { cursor: 'pointer', fontSize: '13px', fontWeight: 600, lineHeight: 1.5, color: 'var(--dsw-alias-label-primary)' },
    };
    function formatText(template, values) {
      var text = String(template);
      Object.keys(values).forEach(function (key) { text = text.split('{' + key + '}').join(String(values[key])); });
      return text;
    }
    function apply(ctx) {
      var boundT = ctx.locale && typeof ctx.locale.bind === 'function' ? ctx.locale.bind(NS) : function (key, values) { return formatText(en[key] || key, values || {}); };
      if (ctx.locale && typeof ctx.locale.register === 'function') {
        ctx.effect(function () { return ctx.locale.register(NS, { en: en, zh: zh }); }, 'dsh-copilot-memory: locale');
      }
      ctx.effect(function () {
        var cancelled = false;
        var disposeRemote;
        if (ctx.remote && typeof ctx.remote.$mount === 'function') {
          Promise.resolve(ctx.remote.$mount({ package: 'dsh-copilot-memory', descriptors: DESCRIPTORS }))
            .then(function (dispose) {
              if (cancelled) { if (typeof dispose === 'function') dispose(); }
              else disposeRemote = dispose;
            })
            .catch(function () {});
        }
        return function () {
          cancelled = true;
          var dispose = disposeRemote;
          disposeRemote = undefined;
          if (typeof dispose === 'function') return dispose();
        };
      }, 'dsh-copilot-memory: remote namespace');
      function getService(name) {
        try { if (typeof ctx.get === 'function') { var service = ctx.get('remote.' + name); if (service) return service; } } catch (_) {}
        try { if (ctx.remote && ctx.remote[name]) return ctx.remote[name]; } catch (_) {}
        return undefined;
      }
      function getMemoryConfigForm() {
        try {
          var forms = (typeof ctx.get === 'function' ? ctx.get('configForms') : undefined) || (ctx && ctx.configForms);
          if (forms && typeof forms.get === 'function') return forms.get('dsh-copilot-memory');
        } catch (_) {}
        return undefined;
      }
      function MemorySettingsPage(props) {
        var t = props && typeof props.t === 'function' ? props.t : boundT;
        var credState = React.useState({ loading: true, configured: false, writable: false, source: '', error: '' });
        var credential = credState[0];
        var setCredential = credState[1];
        var keyState = React.useState('');
        var keyInput = keyState[0];
        var setKeyInput = keyState[1];
        var savingState = React.useState(false);
        var savingCredential = savingState[0];
        var setSavingCredential = savingState[1];
        var messageState = React.useState('');
        var credentialMessage = messageState[0];
        var setCredentialMessage = messageState[1];
        var statusState = React.useState(null);
        var status = statusState[0];
        var setStatus = statusState[1];
        var automationBusyState = React.useState('');
        var automationBusy = automationBusyState[0];
        var setAutomationBusy = automationBusyState[1];
        var automationMessageState = React.useState('');
        var automationMessage = automationMessageState[0];
        var setAutomationMessage = automationMessageState[1];
        var maintenanceState = React.useState({ busy: '', message: '', error: '', report: null, kind: '' });
        var maintenance = maintenanceState[0];
        var setMaintenance = maintenanceState[1];
        var listState = React.useState({ loading: true, error: '', records: [] });
        var list = listState[0];
        var setList = listState[1];
        var busyIdState = React.useState('');
        var busyId = busyIdState[0];
        var setBusyId = busyIdState[1];
        var busyActionState = React.useState('');
        var busyAction = busyActionState[0];
        var setBusyAction = busyActionState[1];
        var actionErrorState = React.useState('');
        var actionError = actionErrorState[0];
        var setActionError = actionErrorState[1];
        var actionMessageState = React.useState('');
        var actionMessage = actionMessageState[0];
        var setActionMessage = actionMessageState[1];
        var correctingIdState = React.useState('');
        var correctingId = correctingIdState[0];
        var setCorrectingId = correctingIdState[1];
        var correctTextState = React.useState('');
        var correctText = correctTextState[0];
        var setCorrectText = correctTextState[1];
        var correctReasonState = React.useState('');
        var correctReason = correctReasonState[0];
        var setCorrectReason = correctReasonState[1];
        var searchQueryState = React.useState('');
        var searchQuery = searchQueryState[0];
        var setSearchQuery = searchQueryState[1];
        var searchKindState = React.useState('');
        var searchKind = searchKindState[0];
        var setSearchKind = searchKindState[1];
        var searchScopeState = React.useState('');
        var searchScope = searchScopeState[0];
        var setSearchScope = searchScopeState[1];
        var searchHistoryState = React.useState(false);
        var searchHistory = searchHistoryState[0];
        var setSearchHistory = searchHistoryState[1];
        var searchState = React.useState({ loading: false, error: '', result: null });
        var search = searchState[0];
        var setSearch = searchState[1];
        var skillQueueState = React.useState({ loading: true, error: '', records: [] });
        var skillQueue = skillQueueState[0];
        var setSkillQueue = skillQueueState[1];
        var taskExperienceState = React.useState({ loading: true, error: '', records: [] });
        var taskExperiences = taskExperienceState[0];
        var setTaskExperiences = taskExperienceState[1];
        var skillBusyState = React.useState('');
        var skillBusy = skillBusyState[0];
        var setSkillBusy = skillBusyState[1];
        var skillMessageState = React.useState('');
        var skillMessage = skillMessageState[0];
        var setSkillMessage = skillMessageState[1];
        var skillErrorState = React.useState('');
        var skillError = skillErrorState[0];
        var setSkillError = skillErrorState[1];
        var editingSkillState = React.useState('');
        var editingSkillId = editingSkillState[0];
        var setEditingSkillId = editingSkillState[1];
        var editDescriptionState = React.useState('');
        var editDescription = editDescriptionState[0];
        var setEditDescription = editDescriptionState[1];
        var editContentState = React.useState('');
        var editContent = editContentState[0];
        var setEditContent = editContentState[1];
        var skillReasonState = React.useState('');
        var skillReason = skillReasonState[0];
        var setSkillReason = skillReasonState[1];
        function reloadTaskExperiences() {
          var service = getService('copilotMemory');
          if (!service || typeof service.listTaskExperiencesForReview !== 'function') {
            setTaskExperiences({ loading: false, error: 'unavailable', records: [] });
            return Promise.resolve();
          }
          setTaskExperiences(function (previous) { return { loading: true, error: '', records: previous.records }; });
          return Promise.resolve(service.listTaskExperiencesForReview(20)).then(function (result) {
            if (result && result.ok === true) {
              setTaskExperiences({ loading: false, error: '', records: Array.isArray(result.value) ? result.value : [] });
            } else {
              setTaskExperiences({ loading: false, error: 'failed', records: [] });
            }
          }, function () { setTaskExperiences({ loading: false, error: 'failed', records: [] }); });
        }
        function reloadSkills() {
          var service = getService('copilotMemory');
          if (!service || typeof service.listSkillsForReview !== 'function') {
            setSkillQueue({ loading: false, error: 'unavailable', records: [] });
            return Promise.resolve();
          }
          setSkillQueue(function (previous) { return { loading: true, error: '', records: previous.records }; });
          return Promise.resolve(service.listSkillsForReview(100)).then(function (result) {
            if (result && result.ok === true) {
              setSkillQueue({ loading: false, error: '', records: Array.isArray(result.value) ? result.value : [] });
            } else {
              setSkillQueue({ loading: false, error: 'failed', records: [] });
            }
          }, function () { setSkillQueue({ loading: false, error: 'failed', records: [] }); });
        }
        function afterSkillAction(messageKey) {
          setSkillBusy('');
          setSkillMessage(t(messageKey));
          return Promise.all([reloadSkills(), reloadTaskExperiences(), reloadStatus()]);
        }
        function skillActionFailed(messageKey) {
          setSkillBusy('');
          setSkillError(t(messageKey || 'skillActionFailed'));
        }
        function draftSkillFromExperience(experienceId) {
          if (skillBusy.length > 0) return;
          var service = getService('copilotMemory');
          if (!service || typeof service.draftSkillFromTaskExperience !== 'function') { setSkillError(t('skillUnavailable')); return; }
          setSkillError(''); setSkillMessage(''); setSkillBusy(experienceId + ':draft');
          Promise.resolve(service.draftSkillFromTaskExperience(experienceId, '', '')).then(function (result) {
            if (result && result.ok === true) return afterSkillAction('skillDrafted');
            skillActionFailed('experienceDraftFailed');
          }, function () { skillActionFailed('experienceDraftFailed'); });
        }
        function confirmSkillRecord(record) {
          if (skillBusy.length > 0) return;
          var service = getService('copilotMemory');
          if (!service || typeof service.confirmSkill !== 'function') { setSkillError(t('skillUnavailable')); return; }
          setSkillError(''); setSkillMessage(''); setSkillBusy(record.id + ':confirm');
          Promise.resolve(service.confirmSkill(record.id, 'confirmed via settings page', false)).then(function (result) {
            if (result && result.ok === true) return afterSkillAction('skillConfirmed');
            skillActionFailed('skillActionFailed');
          }, function () { skillActionFailed('skillActionFailed'); });
        }
        function setSkillModelPolicy(record, allowed) {
          if (skillBusy.length > 0) return;
          var service = getService('copilotMemory');
          if (!service || typeof service.setSkillModelInvocable !== 'function') { setSkillError(t('skillUnavailable')); return; }
          setSkillError(''); setSkillMessage(''); setSkillBusy(record.id + ':model');
          Promise.resolve(service.setSkillModelInvocable(record.id, allowed, allowed ? 'model auto-load approved via settings page' : 'model auto-load revoked via settings page')).then(function (result) {
            if (result && result.ok === true) return afterSkillAction('skillModelUpdated');
            skillActionFailed('skillActionFailed');
          }, function () { skillActionFailed('skillActionFailed'); });
        }
        function rejectSkillRecord(record) {
          if (skillBusy.length > 0) return;
          var service = getService('copilotMemory');
          if (!service || typeof service.rejectSkill !== 'function') { setSkillError(t('skillUnavailable')); return; }
          setSkillError(''); setSkillMessage(''); setSkillBusy(record.id + ':reject');
          Promise.resolve(service.rejectSkill(record.id, 'rejected via settings page')).then(function (result) {
            if (result && result.ok === true) return afterSkillAction('skillRejected');
            skillActionFailed('skillActionFailed');
          }, function () { skillActionFailed('skillActionFailed'); });
        }
        function retractSkillRecord(record) {
          if (skillBusy.length > 0) return;
          var service = getService('copilotMemory');
          if (!service || typeof service.retractSkill !== 'function') { setSkillError(t('skillUnavailable')); return; }
          setSkillError(''); setSkillMessage(''); setSkillBusy(record.id + ':retract');
          Promise.resolve(service.retractSkill(record.id, 'retracted via settings page')).then(function (result) {
            if (result && result.ok === true) return afterSkillAction('skillRetracted');
            skillActionFailed('skillActionFailed');
          }, function () { skillActionFailed('skillActionFailed'); });
        }
        function startEditSkill(record) {
          setSkillError(''); setSkillMessage('');
          setEditingSkillId(record.id);
          setEditDescription(record.description || '');
          setEditContent(record.content || '');
          setSkillReason('');
        }
        function cancelEditSkill() {
          setEditingSkillId('');
          setEditDescription('');
          setEditContent('');
          setSkillReason('');
        }
        function saveEditSkill(record) {
          if (skillBusy.length > 0 || editingSkillId !== record.id || String(editContent || '').trim().length === 0 || String(editDescription || '').trim().length === 0) return;
          var service = getService('copilotMemory');
          if (!service || typeof service.updateSkill !== 'function') { setSkillError(t('skillUnavailable')); return; }
          setSkillError(''); setSkillMessage(''); setSkillBusy(record.id + ':edit');
          Promise.resolve(service.updateSkill(record.id, editDescription, editContent, skillReason.trim().length > 0 ? skillReason : 'edited via settings page')).then(function (result) {
            if (result && result.ok === true) { cancelEditSkill(); return afterSkillAction('skillUpdated'); }
            skillActionFailed('skillActionFailed');
          }, function () { skillActionFailed('skillActionFailed'); });
        }
        var forgetIdState = React.useState('');
        var forgetId = forgetIdState[0];
        var setForgetId = forgetIdState[1];
        var copiesState = React.useState({ loading: true, error: '', items: [] });
        var copies = copiesState[0];
        var setCopies = copiesState[1];
        var auditState = React.useState({ loading: true, error: '', items: [] });
        var audit = auditState[0];
        var setAudit = auditState[1];
        var dataMessageState = React.useState('');
        var dataMessage = dataMessageState[0];
        var setDataMessage = dataMessageState[1];
        var dataErrorState = React.useState('');
        var dataError = dataErrorState[0];
        var setDataError = dataErrorState[1];
        var dataBusyState = React.useState('');
        var dataBusy = dataBusyState[0];
        var setDataBusy = dataBusyState[1];
        var importTextState = React.useState('');
        var importText = importTextState[0];
        var setImportText = importTextState[1];
        var viewsState = React.useState({ tab: 'feed', feed: null, detail: null, receipt: null, receipts: [], quality: null, controlState: null, audit: [], loading: false, error: '', message: '', selectedRef: '', correctRef: '', correctDraft: '', forgetRef: '', receiptId: '', controlScope: '', controlTtl: '', controlRef: '', controlVersion: '' });
        var views = viewsState[0];
        var setViews = viewsState[1];
        var loadedGroups = React.useRef({ views: null, skills: false, data: false });
        function loadViewsData() {
          if (loadedGroups.current.views) return Promise.resolve();
          loadedGroups.current.views = Promise.resolve().then(function () {
            return Promise.all([reloadFeed(), reloadControls(), reloadAudit(), reloadQuality(), reloadReceipts()]);
          }).catch(function () {});
          return loadedGroups.current.views;
        }
        function reloadCredential() {
          var credentials = getService('credentials');
          if (!credentials || typeof credentials.describe !== 'function') {
            setCredential({ loading: false, configured: false, writable: false, source: '', error: 'unavailable' });
            return Promise.resolve();
          }
          return Promise.resolve(credentials.describe([CREDENTIAL_REF])).then(function (result) {
            if (result && result.ok === true) {
              var info = (result.value && result.value[CREDENTIAL_REF]) || {};
              setCredential({ loading: false, configured: info.configured === true, writable: info.writable === true, source: typeof info.source === 'string' ? info.source : '', error: '' });
            } else {
              setCredential({ loading: false, configured: false, writable: false, source: '', error: 'unavailable' });
            }
          }, function () {
            setCredential({ loading: false, configured: false, writable: false, source: '', error: 'unavailable' });
          });
        }
        function reloadStatus() {
          var service = getService('copilotMemory');
          if (!service || typeof service.status !== 'function') { setStatus({ error: 'unavailable' }); return Promise.resolve(); }
          return Promise.resolve(service.status()).then(function (result) {
            if (result && result.ok === true) setStatus(result.value);
            else setStatus({ error: 'unavailable' });
          }, function () { setStatus({ error: 'unavailable' }); });
        }
        function automationEnabled(field) {
          if (status && status.automation && typeof status.automation[field] === 'boolean') return status.automation[field];
          if (status && status.features && typeof status.features[field] === 'boolean') return status.features[field];
          return true;
        }
        function updateAutomation(field, next) {
          if (automationBusy.length > 0) return;
          var form = getMemoryConfigForm();
          if (!form || typeof form.set !== 'function') {
            setAutomationMessage(t('automationConfigUnavailable'));
            return;
          }
          setAutomationBusy(field);
          setAutomationMessage('');
          Promise.resolve().then(function () { return form.set(field, next); }).then(function (accepted) {
            setAutomationBusy('');
            if (accepted === false) { setAutomationMessage(t('automationFailed')); return; }
            setAutomationMessage(t('automationSaved'));
            return reloadStatus();
          }, function () {
            setAutomationBusy('');
            setAutomationMessage(t('automationFailed'));
          });
        }
        function runIndexMaintenance(kind) {
          if (maintenance.busy.length > 0) return;
          var method = kind === 'rebuild' ? 'rebuildRetrievalIndexForPage' : 'verifyRetrievalConsistencyForPage';
          var service = getService('copilotMemory');
          if (!service || typeof service[method] !== 'function') {
            setMaintenance({ busy: '', message: '', error: t('indexUnavailable'), report: null, kind: kind });
            return;
          }
          setMaintenance({ busy: kind, message: '', error: '', report: null, kind: kind });
          Promise.resolve().then(function () { return service[method](); }).then(function (result) {
            if (result && result.ok === true && result.value && typeof result.value === 'object') {
              var report = result.value;
              var message = kind === 'rebuild'
                ? t('indexRebuildDone')
                : (report.ok === true ? t('indexVerifyConsistent') : t('indexVerifyInconsistent'));
              setMaintenance({ busy: '', message: message, error: '', report: report, kind: kind });
              return reloadStatus();
            }
            setMaintenance({
              busy: '', message: '',
              error: t(kind === 'rebuild' ? 'indexRebuildFailed' : 'indexVerifyFailed'),
              report: null, kind: kind,
            });
          }, function () {
            setMaintenance({
              busy: '', message: '',
              error: t(kind === 'rebuild' ? 'indexRebuildFailed' : 'indexVerifyFailed'),
              report: null, kind: kind,
            });
          });
        }
        function rebuildIndexes() { runIndexMaintenance('rebuild'); }
        function verifyIndexes() { runIndexMaintenance('verify'); }
        function reloadList() {
          var service = getService('copilotMemory');
          if (!service || typeof service.listMemories !== 'function') {
            setList({ loading: false, error: 'unavailable', records: [] });
            return Promise.resolve();
          }
          setList(function (previous) { return { loading: true, error: '', records: previous.records }; });
          return Promise.resolve(service.listMemories(50)).then(function (result) {
            if (result && result.ok === true) {
              setList({ loading: false, error: '', records: Array.isArray(result.value) ? result.value : [] });
            } else {
              setList({ loading: false, error: 'list-failed', records: [] });
            }
          }, function () { setList({ loading: false, error: 'list-failed', records: [] }); });
        }
        React.useEffect(function () {
          var cancelled = false;
          reloadCredential();
          reloadStatus();
          reloadList();
          var disposeCredentialEvent;
          try {
            if (ctx.remote && typeof ctx.remote.$on === 'function') {
              disposeCredentialEvent = ctx.remote.$on('credentials/reference-updated', function (ref) {
                if (!cancelled && ref === CREDENTIAL_REF) reloadCredential();
              });
            }
          } catch (_) {}
          return function () {
            cancelled = true;
            if (typeof disposeCredentialEvent === 'function') { try { disposeCredentialEvent(); } catch (_) {} }
          };
        }, []);
        function viewValue(result) {
          if (Array.isArray(result)) return result;
          if (result && typeof result === 'object' && result.ok === true && Object.prototype.hasOwnProperty.call(result, 'value')) return result.value;
          return result;
        }
        function patchViews(patch) { setViews(function (previous) { return Object.assign({}, previous, patch); }); }
        function reloadFeed() {
          var service = getService('copilotMemory');
          if (!service || typeof service.getLearningFeed !== 'function') { patchViews({ feed: null, loading: false, error: 'unavailable' }); return Promise.resolve(); }
          return Promise.resolve(service.getLearningFeed()).then(function (result) {
            var value = viewValue(result);
            if (Array.isArray(value)) value = { events: value, items: value, total: value.length };
            if (value && Array.isArray(value.events)) patchViews({ feed: value, loading: false, error: '' });
            else patchViews({ feed: null, loading: false, error: 'failed' });
          }, function () { patchViews({ feed: null, loading: false, error: 'failed' }); });
        }
        function reloadControls() {
          var service = getService('copilotMemory');
          if (!service || typeof service.getMemoryControlStateForPage !== 'function') return Promise.resolve();
          return Promise.resolve(service.getMemoryControlStateForPage()).then(function (result) { var value = viewValue(result); if (value && typeof value === 'object' && 'neverAsk' in value) patchViews({ controlState: value }); }, function () {});
        }
        function reloadAudit() {
          var service = getService('copilotMemory');
          if (!service || typeof service.listMemoryControlAuditForPage !== 'function') return Promise.resolve();
          return Promise.resolve(service.listMemoryControlAuditForPage(20)).then(function (result) { var value = viewValue(result); if (Array.isArray(value)) patchViews({ audit: value }); }, function () {});
        }
        function reloadQuality() {
          var service = getService('copilotMemory');
          if (!service || typeof service.getQualityOpsForPage !== 'function') { patchViews({ quality: null }); return Promise.resolve(); }
          return Promise.resolve(service.getQualityOpsForPage()).then(function (result) { var value = viewValue(result); if (value && typeof value === 'object' && 'candidateCount' in value) patchViews({ quality: value }); }, function () {});
        }
        function reloadReceipts() {
          var service = getService('copilotMemory');
          if (!service || typeof service.listRecallReceipts !== 'function') return Promise.resolve();
          return Promise.resolve(service.listRecallReceipts({ limit: 20 })).then(function (result) { var value = viewValue(result); if (Array.isArray(value)) patchViews({ receipts: value }); }, function () {});
        }
        function reloadDetail(ref) {
          var target = ref || views.selectedRef;
          if (!target) { patchViews({ detail: null }); return Promise.resolve(); }
          var service = getService('copilotMemory');
          if (!service || typeof service.getMemoryDetail !== 'function') { patchViews({ detail: null, error: 'unavailable' }); return Promise.resolve(); }
          patchViews({ selectedRef: target, loading: true });
          return Promise.resolve(service.getMemoryDetail(target)).then(function (result) {
            var value = viewValue(result);
            if (value && typeof value === 'object' && value.logicalId) patchViews({ detail: value, loading: false, error: '' });
            else patchViews({ detail: null, loading: false, error: 'missing' });
          }, function () { patchViews({ detail: null, loading: false, error: 'failed' }); });
        }
        function openDetail(ref) {
          patchViews({ tab: 'detail', selectedRef: ref, detail: null, error: '', message: '' });
          return reloadDetail(ref);
        }
        function reloadReceipt(id) {
          var target = id || views.receiptId;
          var service = getService('copilotMemory');
          if (!service || typeof service.getRecallReceipt !== 'function') { patchViews({ receipt: null, error: 'unavailable' }); return Promise.resolve(); }
          patchViews({ tab: 'receipt', loading: true, error: '' });
          return Promise.resolve(service.getRecallReceipt(target)).then(function (result) {
            var value = viewValue(result);
            if (value && typeof value === 'object' && value.recallEventId) patchViews({ receipt: value, loading: false, error: '' });
            else patchViews({ receipt: null, loading: false, error: 'missing' });
          }, function () { patchViews({ receipt: null, loading: false, error: 'failed' }); });
        }
        function reloadViews() {
          if (!loadedGroups.current.views) return Promise.resolve();
          return Promise.all([reloadFeed(), reloadControls(), reloadAudit(), reloadQuality(), reloadReceipts()]);
        }
        function selectViewTab(tab) {
          patchViews({ tab: tab, error: '', message: '' });
          if (tab === 'feed') reloadFeed();
          else if (tab === 'detail' && views.selectedRef) reloadDetail(views.selectedRef);
          else if (tab === 'receipt') reloadReceipts();
          else if (tab === 'controls') { reloadControls(); reloadAudit(); }
          else if (tab === 'quality') reloadQuality();
        }
        function runViewControl(input, successKey) {
          var service = getService('copilotMemory');
          if (!service || typeof service.applyMemoryControlForPage !== 'function') { patchViews({ error: 'unavailable' }); return Promise.resolve(); }
          patchViews({ loading: true, error: '', message: '' });
          return Promise.resolve(service.applyMemoryControlForPage(input)).then(function (raw) {
            var result = viewValue(raw);
            if (result && result.ok === false) { patchViews({ loading: false, error: t('viewsControlFailed') + ' ' + String(result.code || '') }); return; }
            patchViews({ loading: false, message: t(successKey || 'viewsActionDone'), correctRef: '', correctDraft: '', forgetRef: '', controlRef: '', controlVersion: '' });
            if (views.selectedRef) reloadDetail(views.selectedRef);
            return Promise.all([reloadFeed(), reloadControls(), reloadAudit(), reloadQuality()]);
          }, function () { patchViews({ loading: false, error: t('viewsControlFailed') }); });
        }
        function saveViewCorrection() {
          if (!views.correctRef || !String(views.correctDraft || '').trim()) return;
          runViewControl({ action: 'correct', ref: views.correctRef, content: views.correctDraft, reason: 'corrected via five-view control' }, 'viewsCorrected');
        }
        function confirmViewForget() {
          if (!views.forgetRef) return;
          runViewControl({ action: 'delete', ref: views.forgetRef, reason: 'forgotten via five-view control' }, 'viewsForgotten');
        }
        function parseViewScope(text) {
          var value = String(text || '').trim();
          if (value.length === 0) return undefined;
          var index = value.indexOf(':');
          if (index <= 0) return value;
          return { type: value.slice(0, index), id: value.slice(index + 1) };
        }
        function controlPayload(action, extra) {
          var payload = Object.assign({ action: action }, extra || {});
          var scope = parseViewScope(views.controlScope);
          if (scope !== undefined) payload.scope = scope;
          var ttl = Number(views.controlTtl);
          if (String(views.controlTtl || '').trim().length > 0 && Number.isFinite(ttl) && ttl >= 0) payload.ttl = ttl;
          if (views.controlRef) payload.ref = views.controlRef;
          if (views.controlVersion) payload.versionId = views.controlVersion;
          return payload;
        }
        function pauseViewKind(kind) { runViewControl(controlPayload('pause', { pause: kind }), 'viewsPaused'); }
        function resumeViewKind(kind) { runViewControl(controlPayload('resume', { resume: kind }), 'viewsResumed'); }
        function toggleNeverAsk() { runViewControl({ neverAsk: !(views.controlState && views.controlState.neverAsk === true) }, 'viewsNeverAskSaved'); }
        function exportView() { runViewControl(controlPayload('export', {}), 'viewsExported'); }
        function controlRecordAction(action) { runViewControl(controlPayload(action, { reason: action + ' via five-view control' }), 'viewsActionDone'); }
        function saveCredential() {
          if (savingCredential || keyInput.length === 0 || credential.writable === false) return;
          var credentials = getService('credentials');
          if (!credentials || typeof credentials.set !== 'function') {
            setCredential(function (previous) { return Object.assign({}, previous, { error: 'unavailable' }); });
            return;
          }
          var value = keyInput;
          setKeyInput('');
          setSavingCredential(true);
          setCredentialMessage('');
          Promise.resolve(credentials.set(CREDENTIAL_REF, value)).then(function (result) {
            setSavingCredential(false);
            if (result && result.ok === false) { setCredentialMessage(t('credentialSaveFailed')); return; }
            setCredentialMessage(t('credentialSaved'));
            return reloadCredential();
          }, function () {
            setSavingCredential(false);
            setCredentialMessage(t('credentialSaveFailed'));
          });
        }
        function clearCredential() {
          if (savingCredential || !credential.configured || credential.writable === false) return;
          var credentials = getService('credentials');
          if (!credentials || typeof credentials.unset !== 'function') {
            setCredential(function (previous) { return Object.assign({}, previous, { error: 'unavailable' }); });
            return;
          }
          setSavingCredential(true);
          setCredentialMessage('');
          Promise.resolve(credentials.unset(CREDENTIAL_REF)).then(function (result) {
            setSavingCredential(false);
            if (result && result.ok === false) { setCredentialMessage(t('credentialSaveFailed')); return; }
            setCredentialMessage(t('credentialCleared'));
            return reloadCredential();
          }, function () {
            setSavingCredential(false);
            setCredentialMessage(t('credentialSaveFailed'));
          });
        }
        function beginAction(id, action) {
          setActionError('');
          setActionMessage('');
          setBusyId(id);
          setBusyAction(action);
        }
        function endAction() { setBusyId(''); setBusyAction(''); }
        function afterAction(messageKey) {
          setActionMessage(t(messageKey || 'memoryActionDone'));
          return Promise.all([reloadList(), reloadStatus(), reloadAudit(), reloadCopies()]);
        }

        function reloadCopies() {
          var service = getService('copilotMemory');
          if (!service || typeof service.listExportCopiesForPage !== 'function') {
            setCopies({ loading: false, error: 'unavailable', items: [] });
            return Promise.resolve();
          }
          setCopies(function (previous) { return { loading: true, error: '', items: previous.items }; });
          return Promise.resolve(service.listExportCopiesForPage()).then(function (result) {
            if (result && result.ok === true) {
              setCopies({ loading: false, error: '', items: Array.isArray(result.value) ? result.value : [] });
            } else {
              setCopies({ loading: false, error: 'failed', items: [] });
            }
          }, function () { setCopies({ loading: false, error: 'failed', items: [] }); });
        }
        function reloadAudit() {
          var service = getService('copilotMemory');
          if (!service || typeof service.listDeletionAuditForPage !== 'function') {
            setAudit({ loading: false, error: 'unavailable', items: [] });
            return Promise.resolve();
          }
          setAudit(function (previous) { return { loading: true, error: '', items: previous.items }; });
          return Promise.resolve(service.listDeletionAuditForPage(20)).then(function (result) {
            if (result && result.ok === true) {
              setAudit({ loading: false, error: '', items: Array.isArray(result.value) ? result.value : [] });
            } else {
              setAudit({ loading: false, error: 'failed', items: [] });
            }
          }, function () { setAudit({ loading: false, error: 'failed', items: [] }); });
        }
        function confirmMemory(id) {
          if (busyId.length > 0) return;
          var service = getService('copilotMemory');
          if (!service || typeof service.confirmMemory !== 'function') { setActionError(t('memoryRemoteUnavailable')); return; }
          beginAction(id, 'confirm');
          Promise.resolve(service.confirmMemory(id, 'confirmed via settings page')).then(function (result) {
            endAction();
            if (result && result.ok === true && result.value && result.value.ok === true) return afterAction();
            setActionError(t('memoryConfirmFailed'));
          }, function () { endAction(); setActionError(t('memoryConfirmFailed')); });
        }
        function rejectMemory(id) {
          if (busyId.length > 0) return;
          var service = getService('copilotMemory');
          if (!service || typeof service.rejectMemory !== 'function') { setActionError(t('memoryRemoteUnavailable')); return; }
          beginAction(id, 'reject');
          Promise.resolve(service.rejectMemory(id, 'rejected via settings page')).then(function (result) {
            endAction();
            if (result && result.ok === true && result.value && result.value.ok === true) return afterAction();
            setActionError(t('memoryRejectFailed'));
          }, function () { endAction(); setActionError(t('memoryRejectFailed')); });
        }
        function retractMemory(id) {
          if (busyId.length > 0) return;
          var service = getService('copilotMemory');
          if (!service || typeof service.retractMemory !== 'function') { setActionError(t('memoryRemoteUnavailable')); return; }
          beginAction(id, 'retract');
          Promise.resolve(service.retractMemory(id, 'retracted via settings page')).then(function (result) {
            endAction();
            if (result && result.ok === true && result.value && result.value.ok === true) return afterAction();
            setActionError(t('memoryRetractFailed'));
          }, function () { endAction(); setActionError(t('memoryRetractFailed')); });
        }
        function requestForget(id) {
          if (busyId.length > 0) return;
          setActionError('');
          setActionMessage('');
          setForgetId(id);
        }
        function cancelForget() { setForgetId(''); }
        function confirmForget(id) {
          if (busyId.length > 0) return;
          var service = getService('copilotMemory');
          if (!service || typeof service.forgetMemory !== 'function') { setActionError(t('memoryRemoteUnavailable')); return; }
          beginAction(id, 'forget');
          Promise.resolve(service.forgetMemory(id, 'forgotten via settings page')).then(function (result) {
            endAction();
            if (result && result.ok === true && result.value && result.value.ok === true) {
              setForgetId('');
              return afterAction('memoryForgetDone');
            }
            setActionError(t('memoryForgetFailed'));
          }, function () { endAction(); setActionError(t('memoryForgetFailed')); });
        }
        function downloadJson(filename, payload) {
          try {
            if (typeof Blob === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function'
              || typeof document === 'undefined' || typeof document.createElement !== 'function' || !document.body) return false;
            var blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
            var url = URL.createObjectURL(blob);
            var anchor = document.createElement('a');
            anchor.href = url;
            anchor.download = filename;
            anchor.rel = 'noopener';
            document.body.appendChild(anchor);
            anchor.click();
            document.body.removeChild(anchor);
            try { setTimeout(function () { URL.revokeObjectURL(url); }, 1000); } catch (_) {}
            return true;
          } catch (_) { return false; }
        }
        function runRetention() {
          if (dataBusy.length > 0) return;
          var service = getService('copilotMemory');
          if (!service || typeof service.runRetentionForPage !== 'function') { setDataError(t('memoryRemoteUnavailable')); return; }
          setDataBusy('retention'); setDataError(''); setDataMessage('');
          Promise.resolve(service.runRetentionForPage()).then(function (result) {
            setDataBusy('');
            if (result && result.ok === true && result.value) {
              setDataMessage(t('retentionDone', { candidates: result.value.expiredCandidateCount, evidence: result.value.expiredEvidenceCount }));
              return Promise.all([reloadList(), reloadStatus(), reloadAudit()]);
            }
            setDataError(t('retentionFailed'));
          }, function () { setDataBusy(''); setDataError(t('retentionFailed')); });
        }
        function createExportCopy() {
          if (dataBusy.length > 0) return;
          var service = getService('copilotMemory');
          if (!service || typeof service.createExportForPage !== 'function') { setDataError(t('memoryRemoteUnavailable')); return; }
          setDataBusy('export'); setDataError(''); setDataMessage('');
          Promise.resolve(service.createExportForPage()).then(function (result) {
            setDataBusy('');
            if (result && result.ok === true && result.value) {
              var copy = result.value;
              downloadJson('dsh-copilot-memory-export-' + copy.id + '.json', copy.payload);
              setDataMessage(t('exportDone', { id: copy.id }));
              return reloadCopies();
            }
            setDataError(t('exportFailed'));
          }, function () { setDataBusy(''); setDataError(t('exportFailed')); });
        }
        function createBackupCopy() {
          if (dataBusy.length > 0) return;
          var service = getService('copilotMemory');
          if (!service || typeof service.createLocalBackupForPage !== 'function') { setDataError(t('memoryRemoteUnavailable')); return; }
          setDataBusy('backup'); setDataError(''); setDataMessage('');
          Promise.resolve(service.createLocalBackupForPage()).then(function (result) {
            setDataBusy('');
            if (result && result.ok === true && result.value) {
              setDataMessage(t('backupDone', { id: result.value.id }));
              return reloadCopies();
            }
            setDataError(t('backupFailed'));
          }, function () { setDataBusy(''); setDataError(t('backupFailed')); });
        }
        function downloadStoredCopy(id) {
          var service = getService('copilotMemory');
          if (!service || typeof service.getExportCopyForPage !== 'function') { setDataError(t('memoryRemoteUnavailable')); return; }
          Promise.resolve(service.getExportCopyForPage(id)).then(function (result) {
            if (result && result.ok === true && result.value && result.value.payload) {
              downloadJson('dsh-copilot-memory-' + result.value.kind + '-' + result.value.id + '.json', result.value.payload);
            } else {
              setDataError(t('copyActionFailed'));
            }
          }, function () { setDataError(t('copyActionFailed')); });
        }
        function deleteStoredCopy(id) {
          var service = getService('copilotMemory');
          if (!service || typeof service.deleteExportCopyForPage !== 'function') { setDataError(t('memoryRemoteUnavailable')); return; }
          Promise.resolve(service.deleteExportCopyForPage(id)).then(function (result) {
            if (result && result.ok === true) {
              setDataError(''); setDataMessage(t('copyDeleted'));
              return reloadCopies();
            }
            setDataError(t('copyActionFailed'));
          }, function () { setDataError(t('copyActionFailed')); });
        }
        function importJson() {
          if (dataBusy.length > 0 || String(importText || '').trim().length === 0) return;
          var service = getService('copilotMemory');
          if (!service || typeof service.importMemoriesForPage !== 'function') { setDataError(t('memoryRemoteUnavailable')); return; }
          setDataBusy('import'); setDataError(''); setDataMessage('');
          Promise.resolve(service.importMemoriesForPage(importText)).then(function (result) {
            setDataBusy('');
            if (result && result.ok === true && result.value && result.value.ok === true) {
              setImportText('');
              setDataMessage(t('importDone', result.value.imported || { commitments: 0, evidence: 0, revisions: 0 }));
              return Promise.all([reloadList(), reloadStatus(), reloadAudit(), reloadCopies()]);
            }
            var code = result && result.ok === true && result.value && result.value.code ? result.value.code : 'MEMORY_IMPORT_INVALID';
            setDataError(t('importInvalid', { code: code }));
          }, function () { setDataBusy(''); setDataError(t('importFailed')); });
        }
        function startCorrect(record) {
          setActionError('');
          setActionMessage('');
          setCorrectingId(record.id);
          setCorrectText(record.content || '');
          setCorrectReason('');
        }
        function cancelCorrect() {
          setCorrectingId('');
          setCorrectText('');
          setCorrectReason('');
        }
        function submitCorrect(id) {
          if (busyId.length > 0 || correctingId !== id || correctText.trim().length === 0) return;
          var service = getService('copilotMemory');
          if (!service || typeof service.correctMemory !== 'function') { setActionError(t('memoryRemoteUnavailable')); return; }
          beginAction(id, 'correct');
          Promise.resolve(service.correctMemory(id, correctText, correctReason.trim().length > 0 ? correctReason : 'corrected via settings page')).then(function (result) {
            endAction();
            if (result && result.ok === true && result.value && result.value.ok === true) {
              cancelCorrect();
              return afterAction();
            }
            setActionError(t('memoryCorrectFailed'));
          }, function () { endAction(); setActionError(t('memoryCorrectFailed')); });
        }
        function runSearch() {
          var queryText = String(searchQuery || '').trim();
          if (queryText.length === 0 || search.loading) return;
          var service = getService('copilotMemory');
          if (!service || typeof service.searchMemories !== 'function') { setSearch({ loading: false, error: 'unavailable', result: null }); return; }
          setSearch({ loading: true, error: '', result: null });
          Promise.resolve(service.searchMemories(queryText, searchKind, searchScope, searchHistory === true, 10)).then(function (result) {
            if (result && result.ok === true && result.value) {
              setSearch({ loading: false, error: '', result: result.value });
            } else {
              setSearch({ loading: false, error: 'failed', result: null });
            }
          }, function () {
            setSearch({ loading: false, error: 'failed', result: null });
          });
        }
        function flagList(flags) {
          var names = [];
          if (!flags) return names;
          if (flags.candidate) names.push('candidate');
          if (flags.disputed) names.push('disputed');
          if (flags.expired) names.push('expired');
          if (flags.notYetValid) names.push('notYetValid');
          if (flags.stale) names.push('stale');
          if (flags.historical) names.push('historical');
          return names;
        }
        function renderSearchResultCard(record) {
          var flags = flagList(record.flags);
          var tags = [
            h('span', { key: 'status', style: style.tag }, statusTextLabel(record.status)),
            h('span', { key: 'kind', style: style.tag }, kindLabel(record.kind)),
            h('span', { key: 'confirmed', style: style.tag }, record.userConfirmed ? t('memoryConfirmed') : t('memoryUnconfirmed')),
          ];
          var rows = [
            h('div', { key: 'tags', style: style.row }, tags),
            h('p', { key: 'content', style: style.content }, record.excerpt || record.content || ''),
          ];
          rows.push(h('details', { key: 'details', 'data-memory-search-card-details': record.id, style: style.details }, [
            h('summary', { key: 'summary', style: style.summary }, t('searchCardDetails')),
            h('div', { key: 'body', style: style.detailsBody }, [
            h('p', { key: 'scope', style: style.meta }, t('memoryScope', { scope: record.scope && record.scope.label ? record.scope.label : '-' }) + ' · ' + t('memoryRecorded', { time: record.recordedAt }) + ' · ' + t('searchAsserted', { time: record.assertedAt })),
            h('p', { key: 'validity', style: style.meta }, t('searchValidity', { from: record.validFrom || t('searchOpen'), to: record.validTo || t('searchOpen') })),
            h('p', { key: 'evidence', style: style.meta }, t('searchEvidence', { id: record.evidence && record.evidence.id ? record.evidence.id : '-', source: record.evidence && record.evidence.sourceRef ? record.evidence.sourceRef : '-' })),
            h('p', { key: 'trust', style: style.meta }, t('searchTrust', { trust: record.sourceTrust || '-' }) + ' · ' + t('searchSensitivity', { sensitivity: record.sensitivity || 'normal' })),
            h('p', { key: 'flags', style: style.meta }, t('searchFlags', { flags: flags.length > 0 ? flags.join(', ') : t('searchFlagNone') })),
            ]),
          ]));
          return h('article', { key: record.id, style: style.item, 'data-memory-search-card': record.id, 'data-memory-id': record.id, 'data-memory-status': record.status }, rows);
        }
        function renderSearch() {
          var kindOptions = [
            h('option', { key: '', value: '' }, t('searchKindAll')),
            h('option', { key: 'fact', value: 'fact' }, t('kindFact')),
            h('option', { key: 'decision', value: 'decision' }, t('kindDecision')),
            h('option', { key: 'preference', value: 'preference' }, t('kindPreference')),
            h('option', { key: 'constraint', value: 'constraint' }, t('kindConstraint')),
          ];
          var scopeOptions = [
            h('option', { key: '', value: '' }, t('searchScopeAll')),
            h('option', { key: 'user', value: 'user' }, t('searchScopeUser')),
            h('option', { key: 'project', value: 'project' }, t('searchScopeProject')),
            h('option', { key: 'session', value: 'session' }, t('searchScopeSession')),
            h('option', { key: 'task', value: 'task' }, t('searchScopeTask')),
          ];
          var children = [
            h('h2', { key: 'heading', style: style.heading }, t('searchHeading')),
            h('p', { key: 'hint', style: style.hint }, t('searchHint')),
            h('div', { key: 'controls', style: style.row }, [
              h('input', {
                key: 'query', type: 'text', value: searchQuery, autoComplete: 'off', spellCheck: false,
                'aria-label': t('searchPlaceholder'), placeholder: t('searchPlaceholder'), style: style.input,
                'data-memory-search-input': 'true',
                onChange: function (event) { setSearchQuery(event.target.value); },
              }),
              h('select', {
                key: 'kind', value: searchKind, 'aria-label': t('searchKindAll'), style: style.input, 'data-memory-search-kind': 'true',
                onChange: function (event) { setSearchKind(event.target.value); },
              }, kindOptions),
              h('select', {
                key: 'scope', value: searchScope, 'aria-label': t('searchScopeAll'), style: style.input, 'data-memory-search-scope': 'true',
                onChange: function (event) { setSearchScope(event.target.value); },
              }, scopeOptions),
              h('label', { key: 'history', style: Object.assign({}, style.row, { flex: 'none', fontSize: '12px' }) }, [
                h('input', {
                  key: 'checkbox', type: 'checkbox', checked: searchHistory === true,
                  'data-memory-search-history': 'true',
                  onChange: function (event) { setSearchHistory(event.target.checked === true); },
                }),
                h('span', { key: 'text' }, t('searchHistory')),
              ]),
              h('button', {
                key: 'submit', type: 'button', style: style.button, disabled: search.loading || String(searchQuery || '').trim().length === 0,
                'data-memory-search-button': 'true', onClick: runSearch,
              }, search.loading ? t('searchLoading') : t('searchButton')),
            ]),
          ];
          if (search.error === 'unavailable') children.push(h('p', { key: 'unavailable', style: style.error }, t('memoryRemoteUnavailable')));
          else if (search.error === 'failed') children.push(h('p', { key: 'error', style: style.error, role: 'alert' }, t('searchFailed')));
          if (search.loading) children.push(h('p', { key: 'loading', style: style.hint }, t('searchLoading')));
          if (search.result) {
            var result = search.result;
            var items = Array.isArray(result.items) ? result.items : [];
            children.push(h('p', { key: 'notice', style: style.hint, 'data-memory-search-notice': 'true' }, t('searchNotice')));
            if (items.length === 0) children.push(h('p', { key: 'empty', style: style.hint, 'data-memory-search-empty': 'true' }, t('searchEmpty')));
            else children.push(h('div', { key: 'results', style: { display: 'grid', gap: '8px' }, 'data-memory-search-results': String(items.length) }, items.map(renderSearchResultCard)));
            if (result.truncated) children.push(h('p', { key: 'truncated', style: style.hint }, 'Showing ' + items.length + ' of ' + result.total + ' matches.'));
          }
          return h('section', { style: style.section, 'aria-label': t('searchHeading'), 'data-memory-search': 'true' }, children);
        }
        function statusTextLabel(value) {
          var key = 'memoryStatus' + value.charAt(0).toUpperCase() + value.slice(1);
          return t(key);
        }
        function kindLabel(value) { return t('kind' + value.charAt(0).toUpperCase() + value.slice(1)); }
        function renderStatus() {
          if (status === null) return h('p', { style: style.hint }, t('statusLoading'));
          if (status.error === 'unavailable') return h('p', { style: style.hint }, t('memoryRemoteUnavailable'));
          var children = [
            h('p', { key: 'ready', style: style.hint }, (status.ready ? t('statusReady') : t('statusDegraded')) + ' · ' + t('statusSchema', { version: status.schemaVersion === null ? '-' : status.schemaVersion })),
            h('p', { key: 'counts', style: style.hint }, t('statusCounts', status.counts || { active: 0, candidate: 0, total: 0 })),
          ];
          if (status.degraded && status.degraded.length > 0) {
            children.push(h('p', { key: 'degraded', style: style.error }, t('statusDegradedReasons', { reasons: status.degraded.join(', ') })));
          }
          return h('div', { style: { display: 'grid', gap: '2px' } }, children);
        }
        function renderDiagnostics() {
          if (status === null) return h('p', { style: style.hint }, t('statusLoading'));
          if (status.error === 'unavailable') return h('p', { style: style.hint }, t('memoryRemoteUnavailable'));
          var children = [];
          children.push(h('p', { key: 'skills', style: style.hint }, t('statusSkills', { provider: (status.skills && status.skills.provider) || t('statusNoProvider'), count: (status.skills && status.skills.count) || 0 })));
          if (status.retention) {
            children.push(h('p', { key: 'retention', style: style.hint, 'data-memory-retention-status': 'true' }, t('statusRetention', { candidate: status.retention.candidateRetentionDays, evidence: status.retention.evidenceRetentionDays })));
          }
          if (status.storage) {
            var storage = status.storage;
            children.push(h('p', { key: 'storage', style: style.meta, 'data-memory-storage-status': 'true', 'data-memory-wal': storage.wal ? 'true' : 'false', 'data-memory-busy-timeout': String(storage.busyTimeoutMs === undefined ? '' : storage.busyTimeoutMs) },
              t('storageStatusLine', {
                state: storage.ready ? t('storageReady') : t('storageClosed'),
                journal: storage.journalMode || '-',
                busyTimeout: storage.busyTimeoutMs === undefined ? '-' : storage.busyTimeoutMs,
                writesCommitted: storage.writesCommitted || 0,
                writesFailed: storage.writesFailed || 0,
              })));
            if (storage.failureCode) {
              children.push(h('p', { key: 'storage-failure', style: style.error, 'data-memory-storage-failure': String(storage.failureCode) }, t('storageFailure', { code: storage.failureCode, diagnostic: storage.failureDiagnostic || '-' })));
            }
          }
          if (status.queues) {
            var q = status.queues;
            children.push(h('p', { key: 'queues', style: style.meta, 'data-memory-queues': 'true', 'data-memory-background-pending': String(q.backgroundPending || 0), 'data-memory-embeddings-pending': String(q.embeddingsPending || 0) },
              t('queueStatusLine', {
                pending: q.backgroundPending || 0, active: q.backgroundActive || 0, queued: q.backgroundQueued || 0,
                completed: q.backgroundCompleted || 0, failed: q.backgroundFailed || 0,
                taskPending: q.taskExperiencePending || 0, consolidationPending: q.consolidationPending || 0,
                embeddingsPending: q.embeddingsPending || 0,
              })));
          }
          if (status.budgets) {
            var b = status.budgets;
            children.push(h('p', { key: 'budgets', style: style.meta, 'data-memory-budgets': 'true' },
              t('budgetLine', {
                recallLimit: b.recallLimit, recallBudgetMs: b.recallBudgetMs,
                deepSearchBudgetMs: b.deepSearchBudgetMs,
                extractionTimeoutMs: b.extractionTimeoutMs, extractionMaxTokens: b.extractionMaxTokens,
                searchLimit: b.searchLimit, searchCharBudget: b.searchCharBudget, searchTokenBudget: b.searchTokenBudget,
                maxExcerptChars: b.maxExcerptChars,
              })));
            children.push(h('p', { key: 'budget-limits', style: style.meta, 'data-memory-budget-limits': 'true' },
              t('queueBudgetLine', {
                externalMaxConcurrency: b.externalMaxConcurrency,
                embeddingTimeoutMs: b.embeddingTimeoutMs, embeddingBatchSize: b.embeddingBatchSize, embeddingMaxRetries: b.embeddingMaxRetries,
                rerankTimeoutMs: b.rerankTimeoutMs, rerankMaxCandidates: b.rerankMaxCandidates,
                busyTimeoutMs: b.busyTimeoutMs,
              })));
          }
          children.push(h('div', { key: 'index', 'data-memory-diagnostics-index': 'true' }, renderIndexOps()));
          return h('div', { style: { display: 'grid', gap: '8px' }, 'data-memory-diagnostics': 'true' }, children);
        }
        function renderAutomation() {
          if (status === null) return h('p', { style: style.hint }, t('statusLoading'));
          if (status.error === 'unavailable') return h('p', { style: style.hint }, t('memoryRemoteUnavailable'));
          var captureEnabled = automationEnabled('captureEnabled');
          var recallEnabled = automationEnabled('recallEnabled');
          var busy = automationBusy.length > 0;
          var children = [
            h('p', { key: 'status-line', style: style.meta, 'data-memory-automation-status': 'true', 'data-memory-capture-enabled': captureEnabled ? 'true' : 'false', 'data-memory-recall-enabled': recallEnabled ? 'true' : 'false' },
              t('automationStatus', {
                capture: captureEnabled ? t('automationCaptureEnabled') : t('automationCapturePaused'),
                recall: recallEnabled ? t('automationRecallEnabled') : t('automationRecallPaused'),
              })),
            h('div', { key: 'controls', style: style.row }, [
              h('button', {
                key: 'capture', type: 'button', style: style.button, disabled: busy,
                'data-memory-toggle-capture': 'true', 'data-memory-capture-enabled': captureEnabled ? 'true' : 'false',
                onClick: function () { updateAutomation('captureEnabled', !captureEnabled); },
              }, automationBusy === 'captureEnabled' ? t('automationSaving') : (captureEnabled ? t('capturePause') : t('captureResume'))),
              h('button', {
                key: 'recall', type: 'button', style: style.button, disabled: busy,
                'data-memory-toggle-recall': 'true', 'data-memory-recall-enabled': recallEnabled ? 'true' : 'false',
                onClick: function () { updateAutomation('recallEnabled', !recallEnabled); },
              }, automationBusy === 'recallEnabled' ? t('automationSaving') : (recallEnabled ? t('recallPause') : t('recallResume'))),
            ]),
          ];
          if (automationMessage.length > 0) {
            children.push(h('p', { key: 'message', style: style.ok, role: 'status', 'data-memory-automation-message': 'true' }, automationMessage));
          }
          return h('div', { style: { display: 'grid', gap: '6px' }, 'data-memory-automation': 'true' }, children);
        }
        function renderIndexOps() {
          if (status === null) return h('p', { style: style.hint }, t('statusLoading'));
          if (status.error === 'unavailable') return h('p', { style: style.hint }, t('memoryRemoteUnavailable'));
          var retrieval = status.retrieval || {};
          var fts = retrieval.fts || {};
          var vectors = retrieval.vectors || {};
          var graph = retrieval.graph || {};
          var children = [
            h('p', { key: 'index-status', style: style.meta, 'data-memory-index-status': 'true', 'data-memory-fts-available': fts.available ? 'true' : 'false', 'data-memory-fts-indexed': String(fts.indexed || 0), 'data-memory-vector-available': vectors.available ? 'true' : 'false', 'data-memory-vector-pending': String(vectors.pending || 0), 'data-memory-vector-fresh': String(vectors.fresh || 0), 'data-memory-graph-edges': String(graph.edges || 0) },
              t('indexStatusLine', {
                ftsState: fts.available ? t('indexAvailable') : t('indexUnavailableShort'),
                ftsIndexed: fts.indexed || 0,
                vecState: vectors.available ? t('indexAvailable') : t('indexUnavailableShort'),
                fresh: vectors.fresh || 0, pending: vectors.pending || 0, stale: vectors.stale || 0,
                graphState: graph.available ? t('indexAvailable') : t('indexUnavailableShort'),
                graphEdges: graph.edges || 0,
              })),
            h('div', { key: 'controls', style: style.row }, [
              h('button', {
                key: 'verify', type: 'button', style: style.button, disabled: maintenance.busy.length > 0,
                'data-memory-index-verify': 'true', onClick: verifyIndexes,
              }, maintenance.busy === 'verify' ? t('indexVerifying') : t('indexVerify')),
              h('button', {
                key: 'rebuild', type: 'button', style: style.button, disabled: maintenance.busy.length > 0,
                'data-memory-index-rebuild': 'true', onClick: rebuildIndexes,
              }, maintenance.busy === 'rebuild' ? t('indexRebuilding') : t('indexRebuild')),
            ]),
          ];
          if (maintenance.error.length > 0) {
            children.push(h('p', { key: 'error', style: style.error, role: 'alert', 'data-memory-ops-error': 'true' }, maintenance.error));
          }
          if (maintenance.message.length > 0) {
            children.push(h('p', { key: 'message', style: style.ok, role: 'status', 'data-memory-ops-message': 'true' }, maintenance.message));
          }
          if (maintenance.report) {
            var report = maintenance.report;
            var reportChildren = [];
            if (maintenance.kind === 'verify') {
              var f = report.fts || {};
              var v = report.vectors || {};
              var g = report.graph || {};
              var issues = Array.isArray(report.issues) && report.issues.length > 0 ? report.issues.join(', ') : '-';
              reportChildren.push(h('p', { key: 'summary', style: style.meta }, t('indexReportVerify', {
                ok: report.ok === true ? t('indexOkYes') : t('indexOkNo'),
                issues: issues,
                intact: report.ledgerIntact === true ? 'yes' : 'no',
              })));
              reportChildren.push(h('p', { key: 'detail', style: style.meta }, t('indexReportVerifyDetail', {
                ftsExpected: f.expected || 0, ftsIndexed: f.indexed || 0, ftsMissing: (f.missing && f.missing.length) || 0,
                fresh: v.fresh || 0, pending: v.pending || 0, hashMismatch: v.hashMismatches || 0,
                orphanEntries: v.orphanEntries || 0, rowMismatch: v.rowMismatch || 0,
                graphExpected: g.expectedEdges || 0, graphIndexed: g.indexedEdges || 0,
                graphMissing: g.missingEdges || 0, graphExtra: g.extraEdges || 0,
              })));
            } else {
              reportChildren.push(h('p', { key: 'summary', style: style.meta }, t('indexReportRebuild', {
                fts: (report.fts && report.fts.ok) ? t('indexOkYes') : t('indexOkNo'),
                ftsIndexed: (report.fts && report.fts.indexed) || 0,
                graph: (report.graph && report.graph.ok) ? t('indexOkYes') : t('indexOkNo'),
                graphEdges: (report.graph && report.graph.edges) || 0,
                vectors: (report.vectors && report.vectors.ok) ? (report.vectors.skipped ? 'skipped' : t('indexOkYes')) : t('indexOkNo'),
                vectorsIndexed: (report.vectors && report.vectors.indexed) || 0,
                ledgerIntact: report.ledgerIntact === true ? 'yes' : 'no',
              })));
            }
            children.push(h('div', {
              key: 'report', style: style.item, 'data-memory-index-report': 'true',
              'data-memory-index-report-kind': maintenance.kind,
              'data-memory-index-consistent': (maintenance.kind === 'verify' ? report.ok === true : !!(report.ledgerIntact && report.fts && report.fts.ok && report.graph && report.graph.ok)) ? 'true' : 'false',
              'data-memory-index-ok': report.ok === true ? 'true' : 'false',
            }, reportChildren));
          }
          return h('div', { style: { display: 'grid', gap: '6px' }, 'data-memory-ops': 'true' }, children);
        }
        function renderCredential() {
          var children = [
            h('h2', { key: 'heading', style: style.heading }, t('credentialHeading')),
            h('p', { key: 'hint', style: style.hint }, t('credentialHint')),
          ];
          if (credential.error === 'unavailable') {
            children.push(h('p', { key: 'unavailable', style: style.error }, t('credentialUnavailable')));
            return h('section', { style: style.section, 'aria-label': t('credentialHeading') }, children);
          }
          if (credential.loading) {
            children.push(h('p', { key: 'loading', style: style.hint }, t('credentialLoading')));
          } else {
            var statusLine = (credential.configured ? t('credentialConfigured') : t('credentialUnconfigured'))
              + (credential.configured && credential.source ? ' · ' + t('credentialSource', { source: credential.source }) : '')
              + ' · ' + (credential.writable ? t('credentialWritable') : t('credentialReadOnly'));
            children.push(h('p', { key: 'status', style: style.meta, 'data-credential-ref': CREDENTIAL_REF }, statusLine));
            children.push(h('div', { key: 'controls', style: style.row }, [
              h('input', {
                key: 'input', type: 'password', value: keyInput, autoComplete: 'off', spellCheck: false,
                'aria-label': t('credentialInputLabel'), placeholder: t('credentialInputPlaceholder'), style: style.input,
                disabled: savingCredential || credential.writable === false,
                onChange: function (event) { setKeyInput(event.target.value); },
              }),
              h('button', {
                key: 'save', type: 'button', style: Object.assign({}, style.button, { opacity: savingCredential || credential.writable === false || keyInput.length === 0 ? 0.5 : 1 }),
                disabled: savingCredential || credential.writable === false || keyInput.length === 0, onClick: saveCredential,
              }, savingCredential ? t('credentialSaving') : t('credentialSave')),
              h('button', {
                key: 'clear', type: 'button', style: Object.assign({}, style.button, { opacity: savingCredential || !credential.configured || credential.writable === false ? 0.5 : 1 }),
                disabled: savingCredential || !credential.configured || credential.writable === false, onClick: clearCredential,
              }, t('credentialClear')),
            ]));
          }
          if (credentialMessage.length > 0) children.push(h('p', { key: 'message', style: style.ok, role: 'status' }, credentialMessage));
          return h('section', { style: style.section, 'aria-label': t('credentialHeading') }, children);
        }
        function renderEmbedding() {
          if (status === null) return h('p', { style: style.hint }, t('statusLoading'));
          if (status.error === 'unavailable') return h('p', { style: style.hint }, t('memoryRemoteUnavailable'));
          var config = status.externalEmbedding;
          if (!config) return h('p', { style: style.hint }, t('memoryRemoteUnavailable'));
          var vectors = (status.retrieval && status.retrieval.vectors) || {};
          var children = [
            h('p', { key: 'switch', style: style.meta, 'data-embedding-enabled': config.enabled ? 'true' : 'false' }, (config.enabled ? t('embeddingEnabledOn') : t('embeddingEnabledOff')) + ' · ' + (config.externalInference ? t('embeddingExternalOn') : t('embeddingExternalOff'))),
            h('p', { key: 'model', style: style.meta, 'data-embedding-model': config.model }, t('embeddingModel', { model: config.model, dimension: config.dimension })),
            h('p', { key: 'endpoint', style: style.meta }, t('embeddingEndpoint', { endpoint: config.endpoint })),
            h('p', { key: 'limits', style: style.meta }, t('embeddingLimits', { batch: config.batchSize, timeout: config.timeoutMs, retries: config.maxRetries })),
            h('p', { key: 'off-scopes', style: style.meta }, t('embeddingOffScopes', { scopes: (config.offScopes && config.offScopes.length > 0) ? config.offScopes.join(', ') : t('embeddingOffScopesNone') })),
            h('p', { key: 'usage', style: style.hint }, t('embeddingUsage')),
          ];
          if (vectors && vectors.active) {
            children.push(h('p', { key: 'active', style: style.meta, 'data-embedding-active': vectors.active.model }, t('embeddingActive', { model: vectors.active.model, dimension: vectors.active.dimension, fresh: vectors.fresh || 0, pending: vectors.pending || 0, stale: vectors.stale || 0 })));
          } else {
            children.push(h('p', { key: 'inactive', style: style.meta, 'data-embedding-active': 'none' }, t('embeddingNotActive')));
          }
          if (vectors.error) children.push(h('p', { key: 'error', style: style.error }, t('embeddingError', { error: String(vectors.error) })));
          return h('div', { style: { display: 'grid', gap: '2px' }, 'data-memory-embedding': 'true' }, children);
        }
        function renderInferenceOperation(label, stat) {
          var s = stat || {};
          return t('inferenceOperationLine', {
            label: label, requests: s.requests || 0, successes: s.successes || 0, failures: s.failures || 0,
            timeouts: s.timeouts || 0, skipped: s.skipped || 0, degraded: s.degraded || 0,
            tokens: s.totalTokens || 0, latency: s.lastLatencyMs === null || s.lastLatencyMs === undefined ? '-' : s.lastLatencyMs,
          });
        }
        function renderRerank() {
          if (status === null) return h('p', { style: style.hint }, t('statusLoading'));
          if (status.error === 'unavailable') return h('p', { style: style.hint }, t('memoryRemoteUnavailable'));
          var config = status.externalRerank;
          if (!config) return h('p', { style: style.hint }, t('memoryRemoteUnavailable'));
          var inference = status.externalInference || {};
          var ops = inference.operations || {};
          var embeddingOps = ops.embedding || {};
          var rerankOps = ops.rerank || {};
          var llmOps = ops.llm || {};
          var labels = t('inferenceLabels').split(',');
          var children = [
            h('p', { key: 'switch', style: style.meta, 'data-rerank-enabled': config.enabled ? 'true' : 'false' }, (config.enabled ? t('rerankEnabledOn') : t('rerankEnabledOff')) + ' · ' + (config.externalInference ? t('embeddingExternalOn') : t('embeddingExternalOff'))),
            h('p', { key: 'model', style: style.meta, 'data-rerank-model': config.model }, t('rerankModel', { model: config.model })),
            h('p', { key: 'endpoint', style: style.meta }, t('rerankEndpoint', { endpoint: config.endpoint })),
            h('p', { key: 'limits', style: style.meta }, t('rerankLimits', { candidates: config.maxCandidates, docChars: config.maxDocumentChars, queryChars: config.maxQueryChars, timeout: config.timeoutMs, retries: config.maxRetries })),
            h('p', { key: 'budget', style: style.meta }, t('rerankBudget', { budget: config.deepSearchBudgetMs, concurrency: inference.maxConcurrency || 1, active: inference.active || 0, queued: inference.queued || 0 })),
            h('p', { key: 'usage', style: style.hint }, t('rerankUsage')),
            h('p', { key: 'inference-heading', style: style.meta }, t('inferenceHeading')),
            h('p', { key: 'embedding-stats', style: style.meta, 'data-inference-op': 'embedding' }, renderInferenceOperation(labels[0] || 'embedding', embeddingOps)),
            h('p', { key: 'rerank-stats', style: style.meta, 'data-inference-op': 'rerank' }, renderInferenceOperation(labels[1] || 'rerank', rerankOps)),
            h('p', { key: 'llm-stats', style: style.meta, 'data-inference-op': 'llm' }, renderInferenceOperation(labels[2] || 'host LLM', llmOps)),
          ];
          var lastCode = rerankOps.lastErrorCode || embeddingOps.lastErrorCode || llmOps.lastErrorCode || '-';
          var lastDegraded = rerankOps.lastDegradedReason || embeddingOps.lastDegradedReason || llmOps.lastDegradedReason || '-';
          var lastLatency = rerankOps.lastLatencyMs;
          if (lastLatency === null || lastLatency === undefined) lastLatency = embeddingOps.lastLatencyMs;
          if (lastLatency === null || lastLatency === undefined) lastLatency = llmOps.lastLatencyMs;
          if (lastLatency === null || lastLatency === undefined) lastLatency = '-';
          children.push(h('p', { key: 'inference-last', style: style.meta, 'data-inference-last': 'true' }, t('inferenceLast', { code: lastCode, reason: lastDegraded, latency: lastLatency })));
          return h('div', { style: { display: 'grid', gap: '2px' }, 'data-memory-rerank': 'true' }, children);
        }
        function formatTrust(value) {
          return value === null || value === undefined ? t('memoryTrustNone') : String(value);
        }
        function sensitivityLabel(value) {
          if (value === 'private') return t('memorySensitivityPrivate');
          if (value === 'secret') return t('memorySensitivitySecret');
          return t('memorySensitivityNormal');
        }
        function renderMemoryItem(record) {
          var rows = [];
          var ev = record.evidence || {};
          var busy = busyId === record.id;
          rows.push(h('div', { key: 'tags', style: style.row }, [
            h('span', { key: 'status', style: style.tag }, statusTextLabel(record.status)),
            h('span', { key: 'kind', style: style.tag }, kindLabel(record.kind)),
            h('span', { key: 'confirmed', style: style.tag }, record.userConfirmed ? t('memoryConfirmed') : t('memoryUnconfirmed')),
          ]));
          rows.push(h('p', { key: 'content', style: style.content }, record.content));
          var secondaryRows = [];
          secondaryRows.push(h('p', { key: 'evidence-heading', style: style.meta }, t('memoryEvidenceHeading')));
          secondaryRows.push(h('p', { key: 'source', style: style.meta }, t('memoryEvidenceSource', { kind: ev.sourceKind || '-', ref: ev.sourceRef || '-' })));
          if (ev.excerpt) secondaryRows.push(h('p', { key: 'excerpt', style: style.meta }, t('memoryEvidenceExcerpt', { excerpt: ev.excerpt })));
          secondaryRows.push(h('p', { key: 'times', style: style.meta }, t('memoryEvidenceTimes', { occurred: ev.occurredAt || '-', recorded: ev.recordedAt || record.recordedAt || '-' })));
          secondaryRows.push(h('p', { key: 'evidence-trust', style: style.meta }, t('memoryEvidenceTrust', {
            trust: ev.sourceTrust || record.sourceTrust || '-',
            sensitivity: sensitivityLabel(ev.sensitivity || record.sensitivity),
            retention: ev.retentionStatus || record.retentionStatus || '-',
          })));
          secondaryRows.push(h('p', { key: 'scope', style: style.meta }, t('memoryScope', { scope: record.scope && record.scope.label ? record.scope.label : '-' }) + ' · ' + t('memoryRecorded', { time: record.recordedAt })));
          secondaryRows.push(h('p', { key: 'trust', style: style.meta }, [
            t('memoryTrustSource', { value: record.sourceTrust || '-' }),
            t('memoryTrustConfidence', { value: formatTrust(record.confidence) }),
            t('memoryTrustEntrenchment', { value: formatTrust(record.entrenchment) }),
            t('memoryTrustSalience', { value: formatTrust(record.salience) }),
          ].join(' · ')));
          secondaryRows.push(h('p', { key: 'policy', style: style.meta }, record.predicate
            ? t('memoryPolicy', { predicate: record.predicate, policy: record.policyVersion || '-', generator: record.generatorVersion || '-' })
            : t('memoryPolicyNone') + ' · ' + t('memoryPolicy', { predicate: '-', policy: record.policyVersion || '-', generator: record.generatorVersion || '-' })));
          secondaryRows.push(h('p', { key: 'validity', style: style.meta }, t('memoryValidity', {
            from: record.validFrom || t('searchOpen'),
            to: record.validTo || t('searchOpen'),
          }) + ' · ' + t('memoryAsserted', { time: record.assertedAt || '-' })));
          if (Array.isArray(record.revisions) && record.revisions.length > 0) {
            secondaryRows.push(h('p', { key: 'revisions-heading', style: style.meta }, t('memoryRevisionsHeading')));
            secondaryRows.push(h('div', { key: 'revisions', style: { display: 'grid', gap: '2px' } }, record.revisions.map(function (rev) {
              return h('p', { key: 'rev-' + rev.revision, style: style.meta }, t('memoryRevisionLine', {
                revision: rev.revision,
                from: rev.fromStatus === null || rev.fromStatus === undefined ? 'new' : rev.fromStatus,
                to: rev.toStatus,
                reason: rev.reason,
                actor: rev.actor,
                policy: rev.policyVersion,
                generator: rev.generatorVersion,
                at: rev.at,
              }));
            })));
          }
          var adjudications = Array.isArray(record.conflictAdjudications) ? record.conflictAdjudications : [];
          if (adjudications.length > 0) {
            secondaryRows.push(h('p', { key: 'conflicts-heading', style: style.meta }, t('memoryConflictHeading')));
            adjudications.forEach(function (adjudication) {
              var parties = Array.isArray(adjudication.parties)
                ? adjudication.parties.map(function (party) {
                  return t('memoryConflictParty', {
                    id: party.commitmentId,
                    role: party.role,
                    status: party.status,
                    sourceClass: party.sourceClass || '-',
                    trust: party.sourceTrust || '-',
                    excerpt: party.excerpt || '',
                  });
                }).join(' | ')
                : '';
              var conflictRows = [
                h('p', { key: 'line', style: style.meta }, t('memoryConflictLine', {
                  decision: adjudication.decision,
                  policy: adjudication.policyId,
                  version: adjudication.policyVersion,
                  conflictPolicy: adjudication.conflictPolicy,
                  at: adjudication.decidedAt,
                })),
                h('p', { key: 'reason', style: style.meta }, t('memoryConflictReason', { reason: adjudication.reason })),
                h('p', { key: 'parties', style: style.meta }, t('memoryConflictParties', { parties: parties })),
              ];
              if (adjudication.clarificationRequested === true) {
                conflictRows.push(h('p', { key: 'clarification', style: style.meta }, t('memoryConflictClarification', { question: adjudication.question || '' })));
              }
              if (adjudication.reviewRequested === true) {
                conflictRows.push(h('p', { key: 'review', style: style.meta }, t('memoryConflictReview')));
              }
              secondaryRows.push(h('div', {
                key: 'conflict-' + adjudication.id, style: style.item,
                'data-memory-conflict': adjudication.decision,
              }, conflictRows));
            });
          }
          rows.push(h('details', { key: 'details', 'data-memory-card-details': record.id, style: style.details }, [
            h('summary', { key: 'summary', style: style.summary }, t('memoryCardDetails')),
            h('div', { key: 'body', style: style.detailsBody }, secondaryRows),
          ]));
          if (record.status === 'candidate' || record.status === 'disputed') {
            rows.push(h('div', { key: 'actions', style: style.row }, [
              h('button', { key: 'confirm', type: 'button', style: style.button, disabled: busyId.length > 0, onClick: function () { confirmMemory(record.id); } },
                busy && busyAction === 'confirm' ? t('memoryConfirming') : t('memoryConfirm')),
              h('button', { key: 'reject', type: 'button', style: style.button, disabled: busyId.length > 0, onClick: function () { rejectMemory(record.id); } },
                busy && busyAction === 'reject' ? t('memoryRejecting') : t('memoryReject')),
              h('button', { key: 'correct', type: 'button', style: style.button, disabled: busyId.length > 0, onClick: function () { startCorrect(record); } },
                t('memoryCorrect')),
              h('button', { key: 'retract', type: 'button', style: style.button, disabled: busyId.length > 0, onClick: function () { retractMemory(record.id); } },
                busy && busyAction === 'retract' ? t('memoryRetracting') : t('memoryRetract')),
            ]));
          } else if (record.status === 'active') {
            rows.push(h('div', { key: 'actions', style: style.row }, [
              h('button', { key: 'retract', type: 'button', style: style.button, disabled: busyId.length > 0, onClick: function () { retractMemory(record.id); } },
                busy && busyAction === 'retract' ? t('memoryRetracting') : t('memoryRetract')),
            ]));
          }
          rows.push(h('div', { key: 'forget-actions', style: style.row }, [
            h('button', {
              key: 'forget', type: 'button',
              style: Object.assign({}, style.button, { color: 'var(--dsw-alias-state-error-primary)' }),
              disabled: busyId.length > 0 || correctingId === record.id,
              'data-memory-forget': record.id,
              onClick: function () { requestForget(record.id); },
            }, t('memoryForget')),
          ]));
          if (forgetId === record.id) {
            rows.push(h('div', { key: 'forget-confirm', style: style.item, 'data-memory-forget-confirm': record.id }, [
              h('p', { key: 'warning', style: style.error }, t('memoryHardDeleteWarning')),
              h('div', { key: 'buttons', style: style.row }, [
                h('button', {
                  key: 'confirm', type: 'button', style: style.button, disabled: busyId.length > 0,
                  'data-memory-hard-delete-confirm': record.id,
                  onClick: function () { confirmForget(record.id); },
                }, busy && busyAction === 'forget' ? t('memoryForgetting') : t('memoryHardDeleteConfirm')),
                h('button', { key: 'cancel', type: 'button', style: style.button, disabled: busyId.length > 0, onClick: cancelForget }, t('memoryHardDeleteCancel')),
              ]),
            ]));
          }
          if (correctingId === record.id) {
            rows.push(h('div', { key: 'correct-editor', style: { display: 'grid', gap: '6px' } }, [
              h('textarea', {
                key: 'correct-text', value: correctText, rows: 3, 'aria-label': t('memoryCorrectPlaceholder'), placeholder: t('memoryCorrectPlaceholder'),
                style: Object.assign({}, style.input, { height: 'auto', padding: '6px 10px', font: 'inherit' }),
                onChange: function (event) { setCorrectText(event.target.value); },
              }),
              h('input', {
                key: 'correct-reason', type: 'text', value: correctReason, 'aria-label': t('memoryReasonLabel'), placeholder: t('memoryReasonPlaceholder'), style: style.input,
                onChange: function (event) { setCorrectReason(event.target.value); },
              }),
              h('div', { key: 'correct-actions', style: style.row }, [
                h('button', { key: 'save', type: 'button', style: style.button, disabled: busyId.length > 0 || correctText.trim().length === 0, onClick: function () { submitCorrect(record.id); } },
                  busy && busyAction === 'correct' ? t('memoryCorrecting') : t('memoryCorrectSave')),
                h('button', { key: 'cancel', type: 'button', style: style.button, disabled: busyId.length > 0, onClick: cancelCorrect }, t('memoryCorrectCancel')),
              ]),
            ]));
          }
          return h('article', { key: record.id, style: style.item, 'data-memory-id': record.id, 'data-memory-status': record.status }, rows);
        }
        function renderMemory() {
          var children = [
            h('div', { key: 'head', style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' } }, [
              h('h2', { key: 'heading', style: style.heading }, t('memoryHeading')),
              h('button', { key: 'refresh', type: 'button', style: style.button, onClick: function () { reloadList(); reloadStatus(); } }, t('memoryRefresh')),
            ]),
            h('p', { key: 'hint', style: style.hint }, t('memoryHint')),
          ];
          if (list.error === 'unavailable') {
            children.push(h('p', { key: 'unavailable', style: style.error }, t('memoryRemoteUnavailable')));
          } else if (list.error) {
            children.push(h('p', { key: 'error', style: style.error }, t('memoryListFailed')));
          } else if (list.loading && list.records.length === 0) {
            children.push(h('p', { key: 'loading', style: style.hint }, t('memoryLoading')));
          } else if (list.records.length === 0) {
            children.push(h('p', { key: 'empty', style: style.hint }, t('memoryEmpty')));
          } else {
            children.push(h('div', { key: 'items', style: { display: 'grid', gap: '8px' } }, list.records.map(renderMemoryItem)));
            children.push(h('p', { key: 'limit', style: style.hint }, t('loadMore', { limit: 50 })));
          }
          if (actionError.length > 0) children.push(h('p', { key: 'action-error', style: style.error, role: 'alert' }, actionError));
          if (actionMessage.length > 0) children.push(h('p', { key: 'action-message', style: style.ok, role: 'status' }, actionMessage));
          return h('section', { style: style.section, 'aria-label': t('memoryHeading') }, children);
        }
        function skillStatusLabel(value) {
          var key = 'skillStatus' + String(value || 'candidate').charAt(0).toUpperCase() + String(value || 'candidate').slice(1);
          return t(key);
        }
        function renderSkillItem(record) {
          var busy = skillBusy.indexOf(record.id + ':') === 0;
          var busyAction = busy ? skillBusy.slice(record.id.length + 1) : '';
          var source = record.source || {};
          var sourceReference = source.taskExperienceId ? ' · ' + source.taskExperienceId : '';
          var rows = [];
          rows.push(h('div', { key: 'tags', style: style.row }, [
            h('span', { key: 'status', style: style.tag }, skillStatusLabel(record.status)),
            h('span', { key: 'scope', style: style.tag }, t('skillScope', { scope: (record.scope && record.scope.label) || '-' })),
            h('span', { key: 'version', style: style.tag }, t('skillVersion', { version: record.version, revision: record.revision })),
            h('span', { key: 'policy', style: style.tag, 'data-skill-policy': record.modelInvocable ? 'model' : 'user-only' }, record.modelInvocable ? t('skillPolicyModel') : t('skillPolicyUserOnly')),
          ]));
          rows.push(h('h3', { key: 'name', style: style.heading }, record.name));
          rows.push(h('p', { key: 'description', style: style.content }, record.description));
          rows.push(h('p', { key: 'script-source', style: style.meta }, t('skillSource', { kind: source.kind || '-', reference: sourceReference })));
          if (record.filePath) rows.push(h('p', { key: 'file', style: style.meta, 'data-skill-file': record.id }, t('skillFile', { path: record.filePath })));
          rows.push(h('p', { key: 'body', style: Object.assign({}, style.meta, { whiteSpace: 'pre-wrap' }), 'data-skill-content': record.id }, record.content));
          var audit = Array.isArray(record.audit) ? record.audit : [];
          if (audit.length > 0) {
            rows.push(h('p', { key: 'audit-heading', style: style.meta }, t('skillAuditHeading')));
            rows.push(h('div', { key: 'audit', style: { display: 'grid', gap: '2px' }, 'data-skill-audit': record.id }, audit.map(function (entry) {
              return h('p', { key: 'audit-' + entry.id, style: style.meta, 'data-skill-audit-action': entry.action }, t('skillAuditLine', {
                revision: entry.revision,
                action: entry.action,
                from: entry.fromStatus === null || entry.fromStatus === undefined ? 'new' : entry.fromStatus,
                to: entry.toStatus,
                reason: entry.reason,
                actor: entry.actor,
                at: entry.at,
              }));
            })));
          }
          if (record.status === 'candidate') {
            rows.push(h('div', { key: 'actions', style: style.row }, [
              h('button', { key: 'confirm', type: 'button', style: style.button, disabled: skillBusy.length > 0, 'data-skill-confirm': record.id, onClick: function () { confirmSkillRecord(record); } },
                busy && busyAction === 'confirm' ? t('skillConfirming') : t('skillConfirm')),
              h('button', { key: 'reject', type: 'button', style: style.button, disabled: skillBusy.length > 0, 'data-skill-reject': record.id, onClick: function () { rejectSkillRecord(record); } },
                busy && busyAction === 'reject' ? t('skillRejecting') : t('skillReject')),
              h('button', { key: 'edit', type: 'button', style: style.button, disabled: skillBusy.length > 0, 'data-skill-edit': record.id, onClick: function () { startEditSkill(record); } }, t('skillEdit')),
            ]));
          } else if (record.status === 'active') {
            rows.push(h('div', { key: 'actions', style: style.row }, [
              record.modelInvocable
                ? h('button', { key: 'revoke-model', type: 'button', style: style.button, disabled: skillBusy.length > 0, 'data-skill-revoke-model': record.id, onClick: function () { setSkillModelPolicy(record, false); } },
                  busy && busyAction === 'model' ? t('skillModelUpdating') : t('skillRevokeModel'))
                : h('button', { key: 'approve-model', type: 'button', style: style.button, disabled: skillBusy.length > 0, 'data-skill-approve-model': record.id, onClick: function () { setSkillModelPolicy(record, true); } },
                  busy && busyAction === 'model' ? t('skillModelUpdating') : t('skillApproveModel')),
              h('button', { key: 'edit', type: 'button', style: style.button, disabled: skillBusy.length > 0, 'data-skill-edit': record.id, onClick: function () { startEditSkill(record); } }, t('skillEdit')),
              h('button', { key: 'retract', type: 'button', style: style.button, disabled: skillBusy.length > 0, 'data-skill-retract': record.id, onClick: function () { retractSkillRecord(record); } },
                busy && busyAction === 'retract' ? t('skillRetracting') : t('skillRetract')),
            ]));
          }
          if (editingSkillId === record.id) {
            rows.push(h('div', { key: 'edit-form', style: { display: 'grid', gap: '6px', width: '100%' } }, [
              h('p', { key: 'edit-hint', style: style.hint }, t('skillEditHint')),
              h('input', {
                key: 'edit-description', type: 'text', value: editDescription, 'aria-label': t('skillDescriptionLabel'), placeholder: t('skillDescriptionLabel'), style: style.input,
                'data-skill-edit-description': record.id, onChange: function (event) { setEditDescription(event.target.value); },
              }),
              h('textarea', {
                key: 'edit-content', value: editContent, rows: 6, 'aria-label': t('skillContentLabel'), placeholder: t('skillContentLabel'),
                style: Object.assign({}, style.input, { height: 'auto', padding: '6px 10px', font: 'inherit' }),
                'data-skill-edit-content': record.id, onChange: function (event) { setEditContent(event.target.value); },
              }),
              h('input', {
                key: 'edit-reason', type: 'text', value: skillReason, 'aria-label': t('skillReasonLabel'), placeholder: t('skillReasonPlaceholder'), style: style.input,
                'data-skill-edit-reason': record.id, onChange: function (event) { setSkillReason(event.target.value); },
              }),
              h('div', { key: 'edit-actions', style: style.row }, [
                h('button', { key: 'save', type: 'button', style: style.button, disabled: skillBusy.length > 0 || editContent.trim().length === 0 || editDescription.trim().length === 0, 'data-skill-save-edit': record.id, onClick: function () { saveEditSkill(record); } },
                  busy && busyAction === 'edit' ? t('skillSavingEdit') : t('skillSaveEdit')),
                h('button', { key: 'cancel', type: 'button', style: style.button, disabled: skillBusy.length > 0, onClick: cancelEditSkill }, t('skillCancelEdit')),
              ]),
            ]));
          }
          return h('article', {
            key: record.id, style: style.item,
            'data-skill-id': record.id, 'data-skill-name': record.name, 'data-skill-status': record.status,
            'data-skill-model-invocable': record.modelInvocable ? 'true' : 'false',
          }, rows);
        }
        function renderSkills() {
          var children = [
            h('div', { key: 'head', style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' } }, [
              h('h2', { key: 'heading', style: style.heading }, t('skillHeading')),
              h('button', { key: 'refresh', type: 'button', style: style.button, onClick: function () { reloadSkills(); reloadTaskExperiences(); reloadStatus(); } }, t('skillRefresh')),
            ]),
            h('p', { key: 'hint', style: style.hint }, t('skillHint')),
          ];
          if (skillQueue.error === 'unavailable') {
            children.push(h('p', { key: 'unavailable', style: style.error }, t('skillUnavailable')));
          } else if (skillQueue.error) {
            children.push(h('p', { key: 'load-error', style: style.error }, t('skillActionFailed')));
          } else if (skillQueue.loading && skillQueue.records.length === 0) {
            children.push(h('p', { key: 'loading', style: style.hint }, t('skillLoading')));
          } else if (skillQueue.records.length === 0) {
            children.push(h('p', { key: 'empty', style: style.hint, 'data-skill-empty': 'true' }, t('skillEmpty')));
          } else {
            children.push(h('div', { key: 'items', style: { display: 'grid', gap: '8px' }, 'data-skill-list': String(skillQueue.records.length) }, skillQueue.records.map(renderSkillItem)));
          }
          if (skillError.length > 0) children.push(h('p', { key: 'skill-error', style: style.error, role: 'alert' }, skillError));
          if (skillMessage.length > 0) children.push(h('p', { key: 'skill-message', style: style.ok, role: 'status' }, skillMessage));
          return h('section', { style: style.section, 'aria-label': t('skillHeading'), 'data-memory-skills': 'true' }, children);
        }
        function renderTaskExperienceItem(experience) {
          var rows = [];
          rows.push(h('div', { key: 'tags', style: style.row }, [
            h('span', { key: 'status', style: style.tag }, experience.status),
            h('span', { key: 'outcome', style: style.tag }, experience.outcome),
            h('span', { key: 'date', style: style.tag }, experience.recordedAt),
          ]));
          rows.push(h('p', { key: 'summary', style: style.content }, experience.resultSummary || ''));
          rows.push(h('p', { key: 'counts', style: style.meta }, t('experienceCounts', {
            count: Array.isArray(experience.validatedFindings) ? experience.validatedFindings.length : 0,
            count2: Array.isArray(experience.failureModes) ? experience.failureModes.length : 0,
          })));
          rows.push(h('p', { key: 'meta', style: style.meta }, t('experienceMeta', {
            task: experience.taskId, child: experience.childSessionId, run: experience.runId, time: experience.recordedAt,
          })));
          if (experience.outcome === 'success') {
            rows.push(h('div', { key: 'actions', style: style.row }, [
              h('button', { key: 'draft', type: 'button', style: style.button, disabled: skillBusy.length > 0, 'data-skill-draft': experience.id, onClick: function () { draftSkillFromExperience(experience.id); } },
                skillBusy === experience.id + ':draft' ? t('skillDrafting') : t('skillDraft')),
            ]));
          }
          return h('article', {
            key: experience.id, style: style.item, 'data-task-experience-id': experience.id,
            'data-task-experience-outcome': experience.outcome, 'data-task-experience-status': experience.status,
          }, rows);
        }
        function renderTaskExperiences() {
          var children = [
            h('div', { key: 'head', style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' } }, [
              h('h2', { key: 'heading', style: style.heading }, t('experienceHeading')),
              h('button', { key: 'refresh', type: 'button', style: style.button, onClick: function () { reloadTaskExperiences(); reloadSkills(); } }, t('skillRefresh')),
            ]),
            h('p', { key: 'hint', style: style.hint }, t('experienceHint')),
          ];
          if (taskExperiences.error === 'unavailable') {
            children.push(h('p', { key: 'unavailable', style: style.error }, t('experienceUnavailable')));
          } else if (taskExperiences.error) {
            children.push(h('p', { key: 'load-error', style: style.error }, t('skillActionFailed')));
          } else if (taskExperiences.loading && taskExperiences.records.length === 0) {
            children.push(h('p', { key: 'loading', style: style.hint }, t('experienceLoading')));
          } else if (taskExperiences.records.length === 0) {
            children.push(h('p', { key: 'empty', style: style.hint, 'data-task-experience-empty': 'true' }, t('experienceEmpty')));
          } else {
            children.push(h('div', { key: 'items', style: { display: 'grid', gap: '8px' }, 'data-task-experience-list': String(taskExperiences.records.length) }, taskExperiences.records.map(renderTaskExperienceItem)));
          }
          return h('section', { style: style.section, 'aria-label': t('experienceHeading'), 'data-task-experiences': 'true' }, children);
        }

        function renderDataControls() {
          var children = [
            h('h2', { key: 'heading', style: style.heading }, t('dataHeading')),
            h('p', { key: 'host-log', style: style.error, 'data-memory-host-log-notice': 'true' }, t('hostLogNotice')),
          ];
          if (status && status.retention) {
            children.push(h('p', { key: 'retention', style: style.meta, 'data-memory-retention': 'true' }, t('statusRetention', { candidate: status.retention.candidateRetentionDays, evidence: status.retention.evidenceRetentionDays })));
          }
          children.push(h('p', { key: 'hint', style: style.hint }, t('exportHint')));
          children.push(h('div', { key: 'actions', style: style.row }, [
            h('button', { key: 'retention', type: 'button', style: style.button, disabled: dataBusy.length > 0, 'data-memory-run-retention': 'true', onClick: runRetention }, dataBusy === 'retention' ? t('retentionRunning') : t('retentionRun')),
            h('button', { key: 'export', type: 'button', style: style.button, disabled: dataBusy.length > 0, 'data-memory-export': 'true', onClick: createExportCopy }, dataBusy === 'export' ? t('exportCreating') : t('exportCreate')),
            h('button', { key: 'backup', type: 'button', style: style.button, disabled: dataBusy.length > 0, 'data-memory-backup': 'true', onClick: createBackupCopy }, dataBusy === 'backup' ? t('backupCreating') : t('backupCreate')),
          ]));
          if (dataError.length > 0) children.push(h('p', { key: 'data-error', style: style.error, role: 'alert' }, dataError));
          if (dataMessage.length > 0) children.push(h('p', { key: 'data-message', style: style.ok, role: 'status', 'data-memory-data-message': 'true' }, dataMessage));
          children.push(h('div', { key: 'import', style: { display: 'grid', gap: '6px' } }, [
            h('textarea', {
              key: 'import-text', value: importText, rows: 3, 'aria-label': t('importLabel'), placeholder: t('importLabel'),
              'data-memory-import-input': 'true',
              style: Object.assign({}, style.input, { height: 'auto', padding: '6px 10px', font: 'inherit' }),
              onChange: function (event) { setImportText(event.target.value); },
            }),
            h('div', { key: 'import-actions', style: style.row }, [
              h('button', { key: 'import-button', type: 'button', style: style.button, disabled: dataBusy.length > 0 || String(importText || '').trim().length === 0, 'data-memory-import-button': 'true', onClick: importJson }, dataBusy === 'import' ? t('importing') : t('importButton')),
            ]),
          ]));
          children.push(h('h3', { key: 'copies-heading', style: style.heading }, t('copiesHeading')));
          if (copies.error === 'unavailable') children.push(h('p', { key: 'cu', style: style.hint }, t('memoryRemoteUnavailable')));
          else if (copies.error) children.push(h('p', { key: 'ce', style: style.error }, t('copiesFailed')));
          else if (copies.loading && copies.items.length === 0) children.push(h('p', { key: 'cl', style: style.hint }, t('copiesLoading')));
          else if (copies.items.length === 0) children.push(h('p', { key: 'cempty', style: style.hint }, t('copiesEmpty')));
          else children.push(h('div', { key: 'clist', style: { display: 'grid', gap: '6px' } }, copies.items.map(function (copy) {
            return h('div', { key: copy.id, style: style.item, 'data-memory-copy': copy.id, 'data-memory-copy-kind': copy.kind }, [
              h('p', { key: 'line', style: style.meta }, t('copyLine', { kind: copy.kind, id: copy.id, schema: copy.schemaVersion, size: copy.size, createdAt: copy.createdAt })),
              h('div', { key: 'buttons', style: style.row }, [
                h('button', { key: 'download', type: 'button', style: style.button, 'data-memory-copy-download': copy.id, onClick: function () { downloadStoredCopy(copy.id); } }, t('copyDownload')),
                h('button', { key: 'delete', type: 'button', style: style.button, 'data-memory-copy-delete': copy.id, onClick: function () { deleteStoredCopy(copy.id); } }, t('copyDelete')),
              ]),
            ]);
          })));
          children.push(h('h3', { key: 'audit-heading', style: style.heading }, t('auditHeading')));
          if (audit.error) children.push(h('p', { key: 'ae', style: style.hint }, t('memoryRemoteUnavailable')));
          else if (audit.loading && audit.items.length === 0) children.push(h('p', { key: 'al', style: style.hint }, t('auditLoading')));
          else if (audit.items.length === 0) children.push(h('p', { key: 'aempty', style: style.hint }, t('auditEmpty')));
          else children.push(h('div', { key: 'alist', style: { display: 'grid', gap: '4px' } }, audit.items.map(function (entry) {
            return h('p', { key: entry.id, style: style.meta, 'data-memory-audit': entry.commitmentId }, t('auditLine', { at: entry.deletedAt, id: entry.commitmentId, actor: entry.actor, outcome: entry.outcome }));
          })));
          return h('section', { key: 'data-controls', style: style.section, 'aria-label': t('dataHeading'), 'data-memory-data-controls': 'true' }, children);
        }
        function renderViewsCardActions(card, event) {
          var children = [
            h('button', { key: 'detail', type: 'button', style: style.button, 'data-memory-card-detail': card.logicalId, onClick: function () { openDetail(card.versionId || card.logicalId); } }, t('viewsDetailButton')),
            h('button', { key: 'correct', type: 'button', style: style.button, 'data-memory-card-correct': card.logicalId, onClick: function () { patchViews({ correctRef: card.logicalId, correctDraft: card.claim, error: '', message: '' }); } }, t('viewsCorrect')),
            h('button', { key: 'forget', type: 'button', style: style.button, 'data-memory-card-forget': card.logicalId, onClick: function () { patchViews({ forgetRef: card.logicalId, error: '', message: '' }); } }, t('viewsForget')),
            h('button', { key: 'pause', type: 'button', style: style.button, 'data-memory-card-pause': card.logicalId, onClick: function () { runViewControl({ pause: 'learning', scope: card.scope }, 'viewsPaused'); } }, t('viewsPauseScope')),
          ];
          if (views.correctRef === card.logicalId) {
            children.push(h('div', { key: 'correct-editor', style: { display: 'grid', gap: '6px', width: '100%' } }, [
              h('textarea', { key: 'text', rows: 3, value: views.correctDraft, 'aria-label': t('viewsCorrect'), 'data-memory-card-correct-input': card.logicalId, style: Object.assign({}, style.input, { height: 'auto', padding: '6px 10px', font: 'inherit' }), onChange: function (event) { patchViews({ correctDraft: event.target.value }); } }),
              h('div', { key: 'buttons', style: style.row }, [
                h('button', { key: 'save', type: 'button', style: style.button, 'data-memory-card-correct-save': card.logicalId, disabled: views.loading || String(views.correctDraft || '').trim().length === 0, onClick: saveViewCorrection }, t('viewsSave')),
                h('button', { key: 'cancel', type: 'button', style: style.button, onClick: function () { patchViews({ correctRef: '', correctDraft: '' }); } }, t('viewsCancel')),
              ]),
            ]));
          }
          if (views.forgetRef === card.logicalId) {
            children.push(h('div', { key: 'forget-confirm', style: style.item, 'data-memory-card-forget-confirm': card.logicalId }, [
              h('p', { key: 'warning', style: style.error }, t('viewsForgetWarning')),
              h('div', { key: 'buttons', style: style.row }, [
                h('button', { key: 'confirm', type: 'button', style: style.button, 'data-memory-card-forget-confirm-button': card.logicalId, disabled: views.loading, onClick: confirmViewForget }, t('viewsForgetConfirm')),
                h('button', { key: 'cancel', type: 'button', style: style.button, onClick: function () { patchViews({ forgetRef: '' }); } }, t('viewsCancel')),
              ]),
            ]));
          }
          return children;
        }
        function renderViewsCardFields(card) {
          var applicability = card.applicability || {};
          var outcome = card.lastOutcome || {};
          var scopeText = card.scope && card.scope.type ? card.scope.type + ':' + card.scope.id : t('viewsUnknown');
          var listText = function (values) { return Array.isArray(values) && values.length > 0 ? values.join('; ') : t('viewsUnknown'); };
          return [
            h('p', { key: 'context-summary', style: style.meta, 'data-memory-card-context': 'true' }, card.contextSummary || t('viewsUnknown')),
            h('p', { key: 'scope', style: style.meta, 'data-memory-card-scope': 'true' }, t('viewScope') + ': ' + scopeText),
            h('p', { key: 'applicability', style: style.meta, 'data-memory-card-applicability': 'true' }, t('viewApplicability') + ': ' + listText(applicability.conditions) + ' | ' + t('viewsExceptions') + ': ' + listText(applicability.exceptions) + ' | ' + t('viewsCounterexamples') + ': ' + listText(applicability.counterexamples)),
            h('p', { key: 'status', style: style.meta, 'data-memory-card-status': 'true' }, t('viewEvidenceTier') + ': ' + String(card.evidenceTier) + ' · ' + t('viewGovernance') + ': ' + String(card.governanceStatus) + ' · ' + t('viewValidity') + ': ' + String(card.validity)),
            h('p', { key: 'outcome', style: style.meta, 'data-memory-card-outcome': 'true' }, t('viewOutcome') + ': ' + String(outcome.label || 'unknown') + ' · ' + String(outcome.method || 'none_observed') + ' · ' + t('viewsConfidence') + ': ' + (outcome.confidence === null || outcome.confidence === undefined ? t('viewsUnknown') : String(outcome.confidence)) + ' · ' + String(outcome.ref || '')),
            h('p', { key: 'cost', style: style.meta, 'data-memory-card-token-cost': 'true' }, t('viewTokenCost') + ': ' + (card.tokenCost === null || card.tokenCost === undefined ? t('viewsUnknown') : String(card.tokenCost))),
            h('p', { key: 'version', style: style.meta, 'data-memory-card-version': 'true' }, t('viewVersion') + ': ' + String(card.versionId || t('viewsUnknown')) + ' · ' + t('viewsWhyRef') + ': ' + String(card.whyRememberedRef || '')),
          ];
        }
        function renderLearningFeed() {
          if (views.error === 'unavailable') return h('p', { style: style.hint, 'data-memory-feed-unavailable': 'true' }, t('viewsUnavailable'));
          if (!views.feed) return h('p', { style: style.hint, 'data-memory-feed-empty': 'true' }, views.loading ? t('viewsLoading') : t('viewsEmptyFeed'));
          var events = Array.isArray(views.feed.events) ? views.feed.events : [];
          if (events.length === 0) return h('p', { style: style.hint, 'data-memory-feed-empty': 'true' }, t('viewsEmptyFeed'));
          return h('div', { style: { display: 'grid', gap: '8px' }, 'data-memory-feed-list': String(events.length) }, events.map(function (event, index) {
            var card = event.card || event;
            return h('article', { key: event.id || String(index), style: style.item, 'data-memory-feed-event': event.id, 'data-memory-feed-kind': event.kind, 'data-memory-feed-id': event.logicalId, 'data-memory-feed-version': event.versionId || '', 'data-memory-card': 'true' }, [
              h('div', { key: 'tags', style: style.row }, [
                h('span', { key: 'kind', style: style.tag, 'data-memory-feed-kind-label': event.kind }, String(event.kind)),
                h('span', { key: 'time', style: style.meta }, String(event.recordedAt || '')),
              ]),
              h('h3', { key: 'claim', style: style.heading }, card.title || card.claim || ''),
            ].concat(renderViewsCardFields(card)).concat(event.kind === 'forgotten' ? [] : [h('div', { key: 'actions', style: style.row }, renderViewsCardActions(card, event))]));
          }));
        }
        function renderViewStage(stage, index) {
          return h('div', { key: 'stage-' + index, style: style.item, 'data-memory-explanation-stage': stage.stage }, [
            h('p', { key: 'stage', style: style.meta, 'data-memory-explanation-kind': stage.stage }, String(stage.stage) + ' · ' + String(stage.at || '-') + ' · ' + String(stage.actor || '-') + ' · ' + String(stage.policyVersion || '-') + (stage.decisionCode ? ' · ' + stage.decisionCode : '')),
            h('p', { key: 'refs', style: style.meta, 'data-memory-explanation-refs': 'true' }, (stage.refs || []).join(', ')),
            h('p', { key: 'versions', style: style.meta }, (stage.versionRefs || []).join(', ')),
          ]);
        }
        function renderMemoryDetailView() {
          var detail = views.detail;
          if (!detail) return h('p', { style: style.hint, 'data-memory-detail-empty': 'true' }, views.loading ? t('viewsLoading') : (views.error === 'missing' || views.error === 'unavailable' ? t('viewsEmptyDetail') : t('viewsEmptyDetail')));
          var why = detail.whyRemembered || detail.explanation || {};
          var stages = Array.isArray(why.stages) ? why.stages : [];
          var evidenceRows = Array.isArray(detail.evidence) ? detail.evidence : [];
          var conflicts = Array.isArray(detail.conflicts) ? detail.conflicts : [];
          var uses = Array.isArray(detail.uses) ? detail.uses : [];
          var credits = Array.isArray(detail.credits) ? detail.credits : [];
          var attributions = Array.isArray(detail.attributions) ? detail.attributions : [];
          var versions = Array.isArray(detail.versionHistory) ? detail.versionHistory : [];
          var changes = detail.versionDiff && Array.isArray(detail.versionDiff.changes) ? detail.versionDiff.changes : [];
          var falsifiers = Array.isArray(detail.whatWouldOverturnIt) ? detail.whatWouldOverturnIt : [];
          var children = [
            h('div', { key: 'headings', style: style.row }, [
              h('h3', { key: 'title', style: style.heading, 'data-memory-detail-claim': 'true' }, detail.title || detail.claim || ''),
              h('button', { key: 'correct', type: 'button', style: style.button, 'data-memory-detail-correct': detail.logicalId, onClick: function () { patchViews({ correctRef: detail.logicalId, correctDraft: detail.claim, tab: 'detail' }); } }, t('viewsCorrect')),
              h('button', { key: 'retract', type: 'button', style: style.button, 'data-memory-detail-retract': detail.logicalId, disabled: views.loading, onClick: function () { runViewControl({ action: 'retract', ref: detail.logicalId, reason: 'retracted from memory detail' }, 'viewsActionDone'); } }, t('viewsRetract')),
              h('button', { key: 'forget', type: 'button', style: style.button, 'data-memory-detail-forget': detail.logicalId, onClick: function () { patchViews({ forgetRef: detail.logicalId, tab: 'detail' }); } }, t('viewsForget')),
              h('button', { key: 'pause', type: 'button', style: style.button, 'data-memory-detail-pause': detail.logicalId, disabled: views.loading, onClick: function () { runViewControl({ pause: 'learning', scope: detail.scope }, 'viewsPaused'); } }, t('viewsPauseScope')),
            ]),
          ];
          if (views.correctRef === detail.logicalId) children.push(h('div', { key: 'correct-editor', style: { display: 'grid', gap: '6px' }, 'data-memory-detail-correct-editor': detail.logicalId }, [
            h('textarea', { key: 'text', rows: 3, value: views.correctDraft, 'data-memory-detail-correct-input': detail.logicalId, style: Object.assign({}, style.input, { height: 'auto', padding: '6px 10px', font: 'inherit' }), onChange: function (event) { patchViews({ correctDraft: event.target.value }); } }),
            h('div', { key: 'buttons', style: style.row }, [
              h('button', { key: 'save', type: 'button', style: style.button, 'data-memory-detail-correct-save': detail.logicalId, disabled: views.loading || String(views.correctDraft || '').trim().length === 0, onClick: saveViewCorrection }, t('viewsSave')),
              h('button', { key: 'cancel', type: 'button', style: style.button, onClick: function () { patchViews({ correctRef: '', correctDraft: '' }); } }, t('viewsCancel')),
            ]),
          ]));
          if (views.forgetRef === detail.logicalId) children.push(h('div', { key: 'forget-form', style: style.item, 'data-memory-detail-forget-confirm': detail.logicalId }, [
            h('p', { key: 'warning', style: style.error }, t('viewsForgetWarning')),
            h('div', { key: 'buttons', style: style.row }, [
              h('button', { key: 'confirm', type: 'button', style: style.button, 'data-memory-detail-forget-confirm-button': detail.logicalId, disabled: views.loading, onClick: confirmViewForget }, t('viewsForgetConfirm')),
              h('button', { key: 'cancel', type: 'button', style: style.button, onClick: function () { patchViews({ forgetRef: '' }); } }, t('viewsCancel')),
            ]),
          ]));
          children.push(h('div', { key: 'facts', style: style.item, 'data-memory-detail-section': 'why' }, [
            h('h4', { key: 'heading', style: style.heading }, t('viewWhy')),
            h('p', { key: 'claim-line', style: style.content, 'data-memory-detail-claim-text': 'true' }, detail.claim),
            h('p', { key: 'context', style: style.meta, 'data-memory-detail-context': 'true' }, detail.contextSummary || t('viewsUnknown')),
            h('p', { key: 'scope', style: style.meta }, t('viewScope') + ': ' + (detail.scope ? detail.scope.type + ':' + detail.scope.id : t('viewsUnknown'))),
          ].concat(renderViewsCardFields(detail))));
          children.push(h('div', { key: 'explanation', style: style.item, 'data-memory-detail-section': 'explanation' }, [
            h('h4', { key: 'heading', style: style.heading }, t('viewDecisionTrace')),
            h('p', { key: 'generated', style: style.meta, 'data-memory-explanation-generated-from': String(why.generatedFrom || '') }, t('viewsGeneratedFrom') + ' (generatedFrom): ' + String(why.generatedFrom || '') + ' · ' + String(why.logicalId || '') + '@' + String(why.versionId || '')),
            h('p', { key: 'refs', style: style.meta, 'data-memory-explanation-refs-list': 'true' }, (why.refs || []).join(', ')),
          ].concat(stages.map(renderViewStage))));
          children.push(h('div', { key: 'evidence', style: style.item, 'data-memory-detail-section': 'evidence' }, [
            h('h4', { key: 'heading', style: style.heading }, t('viewEvidence')),
          ].concat(evidenceRows.map(function (item, index) { return h('p', { key: 'evidence-' + index, style: style.meta, 'data-memory-detail-evidence': item.evidenceId }, item.evidenceId + ' · ' + item.locator + ' · ' + item.relation + ' · ' + item.independenceKey + ' · ' + (item.available ? (item.excerpt || t('viewsUnknown')) : t('viewsUnavailable')) + ' · ' + String(item.retentionStatus || t('viewsUnknown'))); }))));
          children.push(h('div', { key: 'applicability', style: style.item, 'data-memory-detail-section': 'applicability' }, [
            h('h4', { key: 'heading', style: style.heading }, t('viewApplicability')),
            h('p', { key: 'conditions', style: style.meta }, t('viewsConditions') + ': ' + ((detail.applicability && detail.applicability.conditions) || []).join('; ')),
            h('p', { key: 'exceptions', style: style.meta }, t('viewsExceptions') + ': ' + ((detail.applicability && detail.applicability.exceptions) || []).join('; ')),
            h('p', { key: 'counterexamples', style: style.meta }, t('viewsCounterexamples') + ': ' + ((detail.applicability && detail.applicability.counterexamples) || []).join('; ')),
          ]));
          children.push(h('div', { key: 'result', style: style.item, 'data-memory-detail-section': 'result' }, [
            h('h4', { key: 'heading', style: style.heading }, t('viewOutcome')),
            h('p', { key: 'outcome', style: style.meta, 'data-memory-detail-outcome': 'true' }, String((detail.lastOutcome || {}).label || 'unknown') + ' · ' + String((detail.lastOutcome || {}).method || 'none_observed') + ' · ' + t('viewsConfidence') + ': ' + ((detail.lastOutcome || {}).confidence === null || (detail.lastOutcome || {}).confidence === undefined ? t('viewsUnknown') : String((detail.lastOutcome || {}).confidence))),
            h('p', { key: 'method', style: style.meta, 'data-memory-detail-method': 'true' }, JSON.stringify(detail.useCreditMethod || {})),
          ].concat(uses.map(function (use, index) { return h('p', { key: 'use-' + index, style: style.meta, 'data-memory-detail-use': use.id }, String(use.useKind) + ' · ' + String(use.anchorRef || '-') + ' · ' + String(use.reporter)); })).concat(credits.map(function (credit, index) { return h('p', { key: 'credit-' + index, style: style.meta, 'data-memory-detail-credit': credit.id }, String(credit.signal) + ' · ' + String(credit.credit) + ' · ' + String(credit.method) + ' · ' + String(credit.rationale || '')); })).concat(attributions.map(function (attr, index) { return h('p', { key: 'attr-' + index, style: style.meta, 'data-memory-detail-attribution': attr.id }, String(attr.effectLabel) + ' · ' + String(attr.effectEvidence) + ' · ' + String(attr.contentTruth) + ' · ' + String(attr.method) + ' · ' + String(attr.confidence)); }))));
          children.push(h('div', { key: 'overturn', style: style.item, 'data-memory-detail-section': 'overturn' }, [
            h('h4', { key: 'heading', style: style.heading }, t('viewOverturn')),
          ].concat(falsifiers.map(function (item, index) { return h('p', { key: 'falsifier-' + index, style: style.meta, 'data-memory-detail-falsifier': item.kind }, String(item.kind) + ' · ' + (item.refs || []).join(', ') + ' · ' + (item.conditions || []).join('; ')); }))));
          children.push(h('div', { key: 'version', style: style.item, 'data-memory-detail-section': 'version' }, [
            h('h4', { key: 'heading', style: style.heading }, t('viewVersion')),
            h('p', { key: 'current', style: style.meta, 'data-memory-detail-version-id': String(detail.versionId || '') }, String(detail.versionId || '') + ' · ' + String(detail.claim || '')),
          ].concat(versions.map(function (version, index) { return h('div', { key: 'version-' + index, style: style.meta, 'data-memory-detail-version-row': version.versionId }, [h('span', { key: 'text' }, String(version.version) + ' · ' + String(version.versionId) + ' · ' + String(version.evidenceTier) + ' · ' + String(version.governance) + ' · ' + String(version.validity) + ' · ' + String(version.claim)), version.versionId !== detail.versionId ? h('button', { key: 'rollback', type: 'button', style: style.button, 'data-memory-detail-rollback': version.versionId, disabled: views.loading, onClick: function () { runViewControl({ action: 'rollback', ref: detail.logicalId, versionId: version.versionId, reason: 'rolled back from memory detail' }, 'viewsActionDone'); } }, t('viewsRollback')) : null]); })).concat(changes.map(function (change, index) { return h('p', { key: 'change-' + index, style: style.meta, 'data-memory-detail-version-diff': change.field }, String(change.field) + ': ' + JSON.stringify(change.before) + ' → ' + JSON.stringify(change.after)); }))));
          children.push(h('div', { key: 'conflicts', style: style.item, 'data-memory-detail-section': 'conflicts' }, [
            h('h4', { key: 'heading', style: style.heading }, t('viewConflicts')),
          ].concat(conflicts.length === 0 ? [h('p', { key: 'none', style: style.hint }, t('viewsNoConflicts'))] : conflicts.map(function (conflict, index) { return h('p', { key: 'conflict-' + index, style: style.meta, 'data-memory-detail-conflict': conflict.id }, String(conflict.type) + ' · ' + String(conflict.outcome) + ' · ' + String(conflict.resolution && conflict.resolution.rule) + ' · ' + String(conflict.resolution && conflict.resolution.reason) + ' · ' + (conflict.claimRefs || []).join(', ')); }))));
          return h('div', { style: { display: 'grid', gap: '8px' }, 'data-memory-detail': detail.logicalId, 'data-memory-detail-version': String(detail.versionId || '') }, children);
        }
        function renderRecallReceiptView() {
          var receipt = views.receipt;
          var children = [
            h('div', { key: 'loader', style: style.row }, [
              h('input', { key: 'id', type: 'text', value: views.receiptId, placeholder: t('receiptIdPlaceholder'), 'aria-label': t('receiptIdPlaceholder'), 'data-memory-receipt-id-input': 'true', style: style.input, onChange: function (event) { patchViews({ receiptId: event.target.value }); } }),
              h('button', { key: 'load', type: 'button', style: style.button, 'data-memory-receipt-load': 'true', onClick: function () { reloadReceipt(views.receiptId); } }, t('receiptLoad')),
            ]),
          ];
          if (Array.isArray(views.receipts) && views.receipts.length > 0) children.push(h('div', { key: 'recent', style: style.row, 'data-memory-receipt-list': String(views.receipts.length) }, views.receipts.map(function (r) { return h('button', { key: r.recallEventId, type: 'button', style: style.button, 'data-memory-receipt-open': r.recallEventId, onClick: function () { patchViews({ receiptId: r.recallEventId }); reloadReceipt(r.recallEventId); } }, String(r.surface) + ' · ' + String(r.createdAt) + ' · ' + String(r.recallEventId)); })));
          if (views.error === 'unavailable') children.push(h('p', { key: 'unavailable', style: style.hint }, t('viewsUnavailable')));
          if (!receipt) { if (views.error === 'missing') children.push(h('p', { key: 'missing', style: style.hint, 'data-memory-receipt-empty': 'true' }, t('viewsEmptyReceipt'))); return h('div', { style: { display: 'grid', gap: '8px' }, 'data-memory-receipt-view': 'false' }, children); }
          var items = Array.isArray(receipt.items) ? receipt.items : Array.isArray(receipt.injected) ? receipt.injected : [];
          children.push(h('div', { key: 'receipt', style: style.item, 'data-memory-receipt-view': receipt.recallEventId }, [
            h('p', { key: 'meta', style: style.meta, 'data-memory-receipt-meta': 'true' }, String(receipt.surface) + ' · ' + String(receipt.policyVersion) + ' · ' + String(receipt.createdAt) + ' · ' + String(receipt.taskId || '') + ' · turn ' + String(receipt.turn || '-') + ' · ' + String(receipt.recallEventId)),
            h('p', { key: 'why', style: style.meta, 'data-memory-receipt-why': 'true' }, String((receipt.explanation && receipt.explanation.whySelected) || '')),
            h('p', { key: 'versions', style: style.meta, 'data-memory-receipt-versions': 'true' }, ((receipt.explanation && receipt.explanation.versionRefs) || []).join(', ')),
          ].concat(items.map(function (item, index) {
            var itemOutcome = item.lastOutcome || null;
            return h('div', { key: item.logicalId + '@' + item.versionId + '-' + index, style: style.item, 'data-memory-receipt-item': item.logicalId, 'data-memory-receipt-item-version': item.versionId || '' }, [
              h('p', { key: 'title', style: style.content }, String(item.logicalId || '') + '@' + String(item.versionId || '')),
              h('p', { key: 'why', style: style.meta, 'data-memory-receipt-item-why': 'true' }, String(item.whySelected || '')),
              h('p', { key: 'uses', style: style.meta, 'data-memory-receipt-item-uses': 'true' }, t('receiptRead') + ': ' + String(item.readExpanded === true) + ' · ' + t('receiptCited') + ': ' + String(item.cited === true) + ' · ' + t('receiptApplied') + ': ' + String(item.applied === true) + ' · ' + String(item.observedUse || 'none_observed')),
              h('p', { key: 'outcome', style: style.meta }, t('receiptOutcome') + ': ' + (itemOutcome ? String(itemOutcome.effectLabel) + ' · ' + String(itemOutcome.method) + ' · ' + String(itemOutcome.confidence) + ' · ' + String(itemOutcome.contentTruth || 'unknown') : t('viewsUnknown'))),
              h('button', { key: 'detail', type: 'button', style: style.button, 'data-memory-receipt-item-detail': item.logicalId, onClick: function () { openDetail(item.versionId || item.logicalId); } }, t('viewsDetailButton')),
            ]);
          }))));
          return h('div', { style: { display: 'grid', gap: '8px' }, 'data-memory-receipt-section': 'true' }, children);
        }
        function renderControlAudit() {
          if (!Array.isArray(views.audit) || views.audit.length === 0) return h('p', { style: style.hint, 'data-memory-control-audit-empty': 'true' }, t('controlAuditEmpty'));
          return h('div', { style: { display: 'grid', gap: '4px' }, 'data-memory-control-audit': String(views.audit.length) }, views.audit.map(function (entry) {
            return h('p', { key: entry.id, style: style.meta, 'data-memory-control-audit-entry': entry.id, 'data-memory-control-audit-action': entry.action }, String(entry.createdAt) + ' · ' + String(entry.action) + ' · ' + String(entry.outcome) + ' · ' + String(entry.actor) + ' · ' + String(entry.actorRole) + ' · ' + String(entry.errorCode || ''));
          }));
        }
        function renderControlsView() {
          var state = views.controlState || { neverAsk: true, paused: { learning: false, recall: false, prediction: false }, pauseItems: [] };
          var paused = state.paused || {};
          var children = [
            h('div', { key: 'state', style: style.item, 'data-memory-control-state': 'true' }, [
              h('p', { key: 'never', style: style.meta, 'data-memory-control-never-ask-state': String(state.neverAsk) }, t('controlNeverAsk') + ': ' + String(state.neverAsk === true) + ' · ' + t('controlNeverAskDefault') + ': true'),
              h('p', { key: 'paused', style: style.meta, 'data-memory-control-paused-state': 'true' }, t('controlPaused') + ': learning=' + String(paused.learning === true) + ' · recall=' + String(paused.recall === true) + ' · prediction=' + String(paused.prediction === true)),
            ]),
            h('div', { key: 'scope-controls', style: style.row }, [
              h('input', { key: 'scope', type: 'text', value: views.controlScope, placeholder: t('controlScopePlaceholder'), 'data-memory-control-scope-input': 'true', style: style.input, onChange: function (event) { patchViews({ controlScope: event.target.value }); } }),
              h('input', { key: 'ttl', type: 'text', value: views.controlTtl, placeholder: t('controlTtlPlaceholder'), 'data-memory-control-ttl-input': 'true', style: style.input, onChange: function (event) { patchViews({ controlTtl: event.target.value }); } }),
              h('input', { key: 'ref', type: 'text', value: views.controlRef, placeholder: t('controlRefPlaceholder'), 'data-memory-control-ref-input': 'true', style: style.input, onChange: function (event) { patchViews({ controlRef: event.target.value }); } }),
              h('input', { key: 'version', type: 'text', value: views.controlVersion, placeholder: t('controlVersionPlaceholder'), 'data-memory-control-version-input': 'true', style: style.input, onChange: function (event) { patchViews({ controlVersion: event.target.value }); } }),
            ]),
            h('div', { key: 'never', style: style.row }, [
              h('button', { key: 'toggle', type: 'button', style: style.button, disabled: views.loading, 'data-memory-control-never-ask': 'true', onClick: toggleNeverAsk }, t('controlNeverAskToggle')),
              h('button', { key: 'export', type: 'button', style: style.button, disabled: views.loading, 'data-memory-control-export': 'true', onClick: exportView }, t('controlExport')),
              h('button', { key: 'delete', type: 'button', style: style.button, disabled: views.loading || !views.controlRef, 'data-memory-control-delete': 'true', onClick: function () { controlRecordAction('delete'); } }, t('controlDelete')),
              h('button', { key: 'retract', type: 'button', style: style.button, disabled: views.loading || !views.controlRef, 'data-memory-control-retract': 'true', onClick: function () { controlRecordAction('retract'); } }, t('controlRetract')),
              h('button', { key: 'rollback', type: 'button', style: style.button, disabled: views.loading || !views.controlRef, 'data-memory-control-rollback': 'true', onClick: function () { controlRecordAction('rollback'); } }, t('controlRollback')),
            ]),
            h('div', { key: 'pause-buttons', style: style.row }, ['learning', 'recall', 'prediction'].map(function (kind) { return h('button', { key: 'pause-' + kind, type: 'button', style: style.button, disabled: views.loading, 'data-memory-control-pause': kind, onClick: function () { pauseViewKind(kind); } }, t('controlPause') + ' ' + kind); })),
            h('div', { key: 'resume-buttons', style: style.row }, ['learning', 'recall', 'prediction'].map(function (kind) { return h('button', { key: 'resume-' + kind, type: 'button', style: style.button, disabled: views.loading, 'data-memory-control-resume': kind, onClick: function () { resumeViewKind(kind); } }, t('controlResume') + ' ' + kind); })),
            h('h4', { key: 'audit-heading', style: style.heading }, t('controlAuditHeading')),
            renderControlAudit(),
          ];
          return h('div', { style: { display: 'grid', gap: '8px' }, 'data-memory-controls-view': 'true' }, children);
        }
        function renderQualityView() {
          var q = views.quality;
          if (!q) return h('p', { style: style.hint, 'data-memory-quality-empty': 'true' }, t('viewsEmptyQuality'));
          var discarded = Array.isArray(q.discardedAggregates) ? q.discardedAggregates : [];
          var rejected = Array.isArray(q.policyRejections) ? q.policyRejections : [];
          return h('div', { style: { display: 'grid', gap: '6px' }, 'data-memory-quality': 'true', 'data-memory-quality-pending-approvals': '0' }, [
            h('p', { key: 'candidate', style: style.meta, 'data-memory-quality-candidates': String(q.candidateCount || 0) }, t('qualityCandidates') + ': ' + String(q.candidateCount || 0)),
            h('p', { key: 'discarded', style: style.meta, 'data-memory-quality-discarded': String(discarded.length) }, t('qualityDiscarded') + ': ' + discarded.map(function (entry) { return String(entry.category) + '/' + String(entry.code) + '=' + String(entry.count); }).join(' · ')),
            h('p', { key: 'rejections', style: style.meta, 'data-memory-quality-rejections': String(rejected.length) }, t('qualityPolicyDenied') + ': ' + rejected.map(function (entry) { return String(entry.decisionCode) + '=' + String(entry.count); }).join(' · ')),
            h('p', { key: 'privacy', style: style.meta, 'data-memory-quality-privacy': 'true' }, t('qualityPrivacy') + ': blocked=' + String((q.privacy || {}).blocked || 0) + ' · redacted=' + String((q.privacy || {}).redacted || 0)),
            h('p', { key: 'jobs', style: style.meta, 'data-memory-quality-jobs': 'true' }, t('qualityJobs') + ': pending=' + String((q.jobs || {}).pending || 0) + ' · failed=' + String((q.jobs || {}).failed || 0) + ' · timeout=' + String((q.jobs || {}).timeout || 0)),
            h('p', { key: 'calibration', style: style.meta, 'data-memory-quality-calibration': 'true' }, t('qualityCalibration') + ': states=' + String((q.calibration || {}).decisionStates || 0) + ' · gate=' + String((q.calibration || {}).decisionGateEligible || 0) + ' · worldGate=' + String((q.calibration || {}).worldGateEligible || 0)),
            h('p', { key: 'promotions', style: style.meta, 'data-memory-quality-promotions': 'true' }, t('qualityPromotions') + ': applied=' + String((q.promotions || {}).applied || 0) + ' · demoted=' + String((q.promotions || {}).demoted || 0) + ' · rollbacks=' + String((q.promotions || {}).rollbacks || 0) + ' · precision=' + String((q.promotions || {}).automaticPrecision === null ? t('viewsUnknown') : (q.promotions || {}).automaticPrecision) + ' · rollbackRate=' + String((q.promotions || {}).rollbackRate === null ? t('viewsUnknown') : (q.promotions || {}).rollbackRate)),
            h('p', { key: 'retained', style: style.meta, 'data-memory-quality-retained': 'true' }, t('qualityRetained') + ': records=' + String((q.retained || {}).records || 0) + ' · expired=' + String((q.retained || {}).expired || 0) + ' · versions=' + String((q.retained || {}).versions || 0)),
            h('p', { key: 'approvals', style: style.hint, 'data-memory-quality-approvals': '0' }, t('qualityPendingApprovals') + ': 0'),
          ]);
        }
        function renderViews() {
          var tabs = [
            ['feed', t('viewTabFeed')], ['detail', t('viewTabDetail')], ['receipt', t('viewTabReceipt')], ['controls', t('viewTabControls')], ['quality', t('viewTabQuality')],
          ];
          var children = [
            h('div', { key: 'head', style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' } }, [
              h('h2', { key: 'heading', style: style.heading }, t('viewsHeading')),
              h('button', { key: 'refresh', type: 'button', style: style.button, 'data-memory-views-refresh': 'true', disabled: views.loading, onClick: reloadViews }, t('viewsRefresh')),
            ]),
            h('p', { key: 'hint', style: style.hint }, t('viewsHint')),
            h('div', { key: 'tabs', style: style.row, role: 'tablist' }, tabs.map(function (tab) { return h('button', { key: tab[0], type: 'button', style: Object.assign({}, style.button, views.tab === tab[0] ? { fontWeight: 700 } : {}), 'data-memory-view-tab': tab[0], 'data-memory-view-active': views.tab === tab[0] ? 'true' : 'false', onClick: function () { selectViewTab(tab[0]); } }, tab[1]); })),
          ];
          if (views.error && views.error !== 'unavailable' && views.error !== 'missing') children.push(h('p', { key: 'error', style: style.error, role: 'alert', 'data-memory-views-error': 'true' }, views.error === 'failed' ? t('viewsLoadFailed') : views.error === 'unavailable' ? t('viewsUnavailable') : views.error));
          if (views.message) children.push(h('p', { key: 'message', style: style.ok, role: 'status', 'data-memory-views-message': 'true' }, views.message));
          if (views.tab === 'feed') children.push(h('div', { key: 'content', 'data-memory-view-content': 'feed' }, renderLearningFeed()));
          else if (views.tab === 'detail') children.push(h('div', { key: 'content', 'data-memory-view-content': 'detail' }, renderMemoryDetailView()));
          else if (views.tab === 'receipt') children.push(h('div', { key: 'content', 'data-memory-view-content': 'receipt' }, renderRecallReceiptView()));
          else if (views.tab === 'controls') children.push(h('div', { key: 'content', 'data-memory-view-content': 'controls' }, renderControlsView()));
          else children.push(h('div', { key: 'content', 'data-memory-view-content': 'quality' }, renderQualityView()));
          return h('section', { style: style.section, 'aria-label': t('viewsHeading'), 'data-memory-views': 'true', 'data-memory-view': views.tab }, children);
        }
        return h('div', { style: style.root, 'data-plugin': 'dsh-copilot-memory' }, [
          h('div', { key: 'intro', style: { display: 'grid', gap: '4px' } }, [
            h('h1', { key: 'title', style: { margin: 0, fontSize: '16px', fontWeight: 600, lineHeight: 1.5 } }, t('title')),
            h('p', { key: 'description', style: style.hint }, t('description')),
          ]),
          h('section', { key: 'status', style: style.section, 'aria-label': t('statusHeading') }, [
            h('h2', { key: 'heading', style: style.heading }, t('overviewHeading')),
            renderStatus(),
          ]),
          h('section', { key: 'automation', style: style.section, 'aria-label': t('automationHeading') }, [
            h('h2', { key: 'heading', style: style.heading }, t('automationHeading')),
            renderAutomation(),
          ]),
          h('div', { key: 'search', style: { display: 'contents' } }, renderSearch()),
          h('div', { key: 'memory', style: { display: 'contents' } }, renderMemory()),
          h('div', { key: 'more-heading', style: { display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap', marginTop: '6px' } }, [
            h('h2', { key: 'heading', style: style.heading }, t('moreHeading')),
            h('span', { key: 'hint', style: style.hint }, t('collapseHint')),
          ]),
          h('details', { key: 'advanced-views', style: style.disclosure, 'data-memory-more': 'views', onToggle: function (event) { if (event.currentTarget.open) loadViewsData(); } }, [
            h('summary', { key: 'summary', style: style.disclosureSummary }, t('advancedViewsHeading') + ' — ' + t('advancedViewsSummary')),
            h('div', { key: 'body', style: style.detailsBody }, renderViews()),
          ]),
          h('details', { key: 'external', style: style.disclosure, 'data-memory-more': 'external' }, [
            h('summary', { key: 'summary', style: style.disclosureSummary }, t('advancedExternalHeading') + ' — ' + t('advancedExternalSummary')),
            h('div', { key: 'body', style: style.detailsBody }, [
              h('section', { key: 'embedding', style: style.section, 'aria-label': t('embeddingHeading') }, [
                h('h2', { key: 'heading', style: style.heading }, t('embeddingHeading')),
                h('p', { key: 'hint', style: style.hint }, t('embeddingHint')),
                renderEmbedding(),
              ]),
              h('section', { key: 'rerank', style: style.section, 'aria-label': t('rerankHeading') }, [
                h('h2', { key: 'heading', style: style.heading }, t('rerankHeading')),
                h('p', { key: 'hint', style: style.hint }, t('rerankHint')),
                renderRerank(),
              ]),
              h('div', { key: 'credential', style: { display: 'contents' } }, renderCredential()),
            ]),
          ]),
          h('details', { key: 'diagnostics', style: style.disclosure, 'data-memory-more': 'diagnostics' }, [
            h('summary', { key: 'summary', style: style.disclosureSummary }, t('advancedDiagnosticsHeading') + ' — ' + t('advancedDiagnosticsSummary')),
            h('div', { key: 'body', style: style.detailsBody }, [
              h('p', { key: 'hint', style: style.hint }, t('opsHint')),
              renderDiagnostics(),
            ]),
          ]),
          h('details', { key: 'skills', style: style.disclosure, 'data-memory-more': 'skills', onToggle: function (event) { if (event.currentTarget.open && !loadedGroups.current.skills) { loadedGroups.current.skills = true; reloadTaskExperiences(); reloadSkills(); } } }, [
            h('summary', { key: 'summary', style: style.disclosureSummary }, t('advancedSkillsHeading') + ' — ' + t('advancedSkillsSummary')),
            h('div', { key: 'body', style: style.detailsBody }, [
              renderTaskExperiences(),
              renderSkills(),
            ]),
          ]),
          h('details', { key: 'data', style: style.disclosure, 'data-memory-more': 'data', onToggle: function (event) { if (event.currentTarget.open && !loadedGroups.current.data) { loadedGroups.current.data = true; reloadCopies(); reloadAudit(); } } }, [
            h('summary', { key: 'summary', style: style.disclosureSummary }, t('advancedDataHeading') + ' — ' + t('advancedDataSummary')),
            h('div', { key: 'body', style: style.detailsBody }, renderDataControls()),
          ]),
        ]);
      }
      ctx.slots.inject('settings.section', function () {
        return ctx.slots.register({
          name: 'settings.section', id: 'copilot-memory', order: 60,
          label: function () { return boundT('nav'); }, locale: NS,
        }, MemorySettingsPage);
      });
    }
    return { inject: ['slots', 'locale', 'remote'], apply: apply };
  },
});
