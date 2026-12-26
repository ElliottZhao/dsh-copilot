//! Host-agnostic memory use cases, administration, and wire DTOs.

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::core::{CallCtx, ScopeRef};
use crate::error::DomainErrorInfo;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MemoryKind {
    Fact,
    Decision,
    Preference,
    Constraint,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MemoryStatus {
    Candidate,
    Active,
    Disputed,
    Superseded,
    Retracted,
    Archived,
    Rejected,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MemorySensitivity {
    Normal,
    Private,
    Secret,
}

pub type MemoryScope = ScopeRef;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryEnvelopeBlockInput {
    pub ordinal: u32,
    pub content: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub locator: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub occurred_at: Option<String>,
    /// Optional metadata-only media pointer carried by this evidence block; validated and
    /// registered inside the ingest transaction with inherited scope/sensitivity.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub media_ref: Option<MemoryMediaRefInput>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryEnvelopeInput {
    pub source_kind: String,
    pub source_id: String,
    pub source_locator: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_hash: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recorded_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub occurred_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sensitivity: Option<MemorySensitivity>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_trust: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope: Option<ScopeRef>,
    pub blocks: Vec<MemoryEnvelopeBlockInput>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "kebab-case", rename_all_fields = "camelCase")]
pub enum MemoryIngestRequest {
    Envelope { envelope: MemoryEnvelopeInput },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryIngestResult {
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub envelope_id: Option<String>,
    pub evidence_ids: Vec<String>,
    pub reused: bool,
    pub accepted_blocks: u32,
}

/// Domain-owned capture use case. The host only names the envelope; Rust decides whether to call
/// the model port and which returned proposals may enter the ledger as candidates.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryCaptureRequest {
    pub envelope_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_candidates: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryCaptureResult {
    pub ok: bool,
    pub envelope_id: String,
    pub candidates: Vec<crate::ports::ExtractedCandidate>,
    pub records: Vec<MemoryRecord>,
    pub rejected: u32,
    #[serde(default)]
    pub degraded: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryRecordFlags {
    pub candidate: bool,
    pub disputed: bool,
    pub stale: bool,
    pub expired: bool,
    pub not_yet_valid: bool,
    pub historical: bool,
    pub user_confirmed: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryRecord {
    pub id: String,
    pub kind: MemoryKind,
    pub status: MemoryStatus,
    pub content: String,
    pub excerpt: String,
    pub scope: ScopeRef,
    pub source_trust: String,
    pub sensitivity: MemorySensitivity,
    pub evidence_ids: Vec<String>,
    pub asserted_at: String,
    pub recorded_at: String,
    pub updated_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub valid_from: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub valid_to: Option<String>,
    pub policy_version: String,
    pub actionable: bool,
    pub pinned: bool,
    pub flags: MemoryRecordFlags,
    /// Monotonic revision of this commitment; absent on recall cards to keep the legacy read DTO stable.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rev: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryRecallRequest {
    pub query: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scopes: Option<Vec<ScopeRef>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kinds: Option<Vec<MemoryKind>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub statuses: Option<Vec<MemoryStatus>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub include_history: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_chars: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deep: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub as_of: Option<String>,
    /// Optional host session id. When present, Rust persistently suppresses world predictions
    /// already injected into this session on an earlier turn and records this turn's injections.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryRecallBudget {
    pub max_chars: u32,
    pub max_tokens: u32,
    pub used_chars: u32,
    pub used_tokens: u32,
}

/// One calibration-gated world prediction actually injected into a recall card. The Rust core owns
/// gating, budget accounting and rendering; hosts only forward `text` alongside the recall items.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorldRecallPrediction {
    pub prediction_id: String,
    pub statement: String,
    pub raw_probability: f64,
    pub calibrated_probability: Option<f64>,
    pub deadline: String,
    pub scope: ScopeRef,
    pub text: String,
    pub chars: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryRecallResult {
    pub items: Vec<MemoryRecord>,
    pub total: u32,
    pub truncated: bool,
    pub notice: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub budget: Option<MemoryRecallBudget>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reranked: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub degraded: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recall_event_id: Option<String>,
    /// Calibrated world predictions injected inside the same character/token budget as memory items.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub world_predictions: Option<Vec<WorldRecallPrediction>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RememberInput {
    pub content: String,
    pub kind: MemoryKind,
    pub scope: ScopeRef,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub evidence_refs: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub predicate: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub confidence: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryProposalInput {
    pub content: String,
    pub kind: MemoryKind,
    pub scope: ScopeRef,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub evidence_refs: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub predicate: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub confidence: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attempt_auto_activate: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sensitivity: Option<MemorySensitivity>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_trust: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub valid_from: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub valid_to: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub asserted_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "kebab-case", rename_all_fields = "camelCase")]
pub enum MemoryRememberRequest {
    Candidate { input: RememberInput },
    Proposal { input: MemoryProposalInput },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryRememberResult {
    pub accepted: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub record: Option<MemoryRecord>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<crate::error::DomainErrorCode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "kebab-case", rename_all_fields = "camelCase")]
pub enum MemoryGovernRequest {
    Review {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        scopes: Option<Vec<ScopeRef>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        statuses: Option<Vec<MemoryStatus>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        limit: Option<u32>,
    },
    Get { id: String },
    Confirm { id: String, reason: String, #[serde(default, skip_serializing_if = "Option::is_none")] expected_rev: Option<u32> },
    Reject { id: String, reason: String, #[serde(default, skip_serializing_if = "Option::is_none")] expected_rev: Option<u32> },
    Retract { id: String, reason: String, #[serde(default, skip_serializing_if = "Option::is_none")] expected_rev: Option<u32> },
    Archive { id: String, reason: String, #[serde(default, skip_serializing_if = "Option::is_none")] expected_rev: Option<u32> },
    Correct { id: String, content: String, reason: String, #[serde(default, skip_serializing_if = "Option::is_none")] expected_rev: Option<u32> },
    Supersede { id: String, content: String, reason: String, #[serde(default, skip_serializing_if = "Option::is_none")] expected_rev: Option<u32> },
    Forget {
        id: String,
        reason: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        target: Option<MemoryForgetTarget>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        expected_rev: Option<u32>,
    },
    /// Restore a historical revision as a NEW immutable revision (never rewrite history).
    Rollback {
        id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        version: Option<u32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        version_id: Option<String>,
        reason: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        expected_rev: Option<u32>,
    },
    RequestForget { logical_id: String, reason: String, #[serde(default, skip_serializing_if = "Option::is_none")] target_version_id: Option<String>, #[serde(default, skip_serializing_if = "Option::is_none")] task_id: Option<String> },
    ListForgetRequests { #[serde(default, skip_serializing_if = "Option::is_none")] status: Option<String>, #[serde(default, skip_serializing_if = "Option::is_none")] limit: Option<u32> },
    GetForgetRequest { id: String },
    ResolveForgetRequest { id: String, approve: bool, #[serde(default, skip_serializing_if = "Option::is_none")] reason: Option<String> },
    RecordTaskExperience { input: TaskExperienceInput },
    /// Raw local/external activation facts. Rust derives both outcome and lineage.
    RecordTaskRun { input: TaskRunInput },
    SearchTaskExperiences { query: String, #[serde(default, skip_serializing_if = "Option::is_none")] scope: Option<String>, #[serde(default, skip_serializing_if = "Option::is_none")] limit: Option<u32> },
    PromoteTaskExperience { input: TaskExperiencePromotionInput },
    /// Independent list query (not the search_* wildcard): live-ACL filtered, paginated.
    ListTaskExperiences { #[serde(default)] filter: TaskExperienceListFilter },
    GetTaskExperience { id: String },
    /// Copy one readable experience into another live-write-authorized scope (e.g. a team).
    CopyTaskExperience { id: String, target_scope: ScopeRef },
    DraftSkill { task_experience_id: String, #[serde(default, skip_serializing_if = "Option::is_none")] name: Option<String>, #[serde(default, skip_serializing_if = "Option::is_none")] description: Option<String>, #[serde(default, skip_serializing_if = "Option::is_none")] content: Option<String>, #[serde(default, skip_serializing_if = "Option::is_none")] scope: Option<String> },
    ConfirmSkill { id: String, #[serde(default, skip_serializing_if = "Option::is_none")] reason: Option<String>, #[serde(default, skip_serializing_if = "Option::is_none")] approve_model_invocation: Option<bool>, #[serde(default, skip_serializing_if = "Option::is_none")] expected_rev: Option<u32> },
    UpdateSkill { id: String, #[serde(default, skip_serializing_if = "Option::is_none")] description: Option<String>, #[serde(default, skip_serializing_if = "Option::is_none")] content: Option<String>, #[serde(default, skip_serializing_if = "Option::is_none")] reason: Option<String>, #[serde(default, skip_serializing_if = "Option::is_none")] expected_rev: Option<u32> },
    RejectSkill { id: String, #[serde(default, skip_serializing_if = "Option::is_none")] reason: Option<String>, #[serde(default, skip_serializing_if = "Option::is_none")] expected_rev: Option<u32> },
    RetractSkill { id: String, #[serde(default, skip_serializing_if = "Option::is_none")] reason: Option<String>, #[serde(default, skip_serializing_if = "Option::is_none")] expected_rev: Option<u32> },
    RevokeSkill { id: String, #[serde(default, skip_serializing_if = "Option::is_none")] reason: Option<String>, #[serde(default, skip_serializing_if = "Option::is_none")] expected_rev: Option<u32> },
    SetSkillModelInvocable { id: String, allowed: bool, #[serde(default, skip_serializing_if = "Option::is_none")] reason: Option<String>, #[serde(default, skip_serializing_if = "Option::is_none")] expected_rev: Option<u32> },
    RollbackSkill { id: String, version: u32, #[serde(default, skip_serializing_if = "Option::is_none")] reason: Option<String>, #[serde(default, skip_serializing_if = "Option::is_none")] expected_rev: Option<u32> },
    ListSkills { #[serde(default, skip_serializing_if = "Option::is_none")] query: Option<String>, #[serde(default, skip_serializing_if = "Option::is_none")] status: Option<String>, #[serde(default, skip_serializing_if = "Option::is_none")] limit: Option<u32> },
    GetSkill { id_or_name: String },
    ListSkillOutbox { #[serde(default, skip_serializing_if = "Option::is_none")] status: Option<String>, #[serde(default, skip_serializing_if = "Option::is_none")] limit: Option<u32> },
    AcknowledgeSkillOutbox { outbox_id: String, status: String, #[serde(default, skip_serializing_if = "Option::is_none")] receipt: Option<Value> },
    /// Host-only skill recall surface: search visible skill records and record a real `skill`
    /// recall receipt (one injected item per returned skill version).
    RecallSkills { query: String, #[serde(default, skip_serializing_if = "Option::is_none")] scope: Option<ScopeRef>, #[serde(default, skip_serializing_if = "Option::is_none")] limit: Option<u32> },
    GetEnvelope { id: String },
    ListEnvelopes { #[serde(default, skip_serializing_if = "Option::is_none")] scopes: Option<Vec<ScopeRef>>, #[serde(default, skip_serializing_if = "Option::is_none")] source_kind: Option<String>, #[serde(default, skip_serializing_if = "Option::is_none")] source_id: Option<String>, #[serde(default, skip_serializing_if = "Option::is_none")] limit: Option<u32> },
    MarkEnvelopeStale { id: String, reason: String },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum MemoryForgetTarget {
    Commitment,
    Record,
    Envelope,
    TaskData,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ForgetRequest {
    pub id: String,
    pub logical_id: String,
    pub target_version_id: Option<String>,
    pub reason: String,
    pub requested_by: String,
    pub status: String,
    pub decision_code: Option<String>,
    pub decision_reason: Option<String>,
    pub released_by: Option<String>,
    pub released_at: Option<String>,
    pub result_counts: Option<Value>,
    pub policy_version: String,
    pub scope: ScopeRef,
    pub task_id: Option<String>,
    pub sensitivity: String,
    pub retention_policy: String,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryGovernResult {
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub record: Option<MemoryRecord>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub records: Option<Vec<MemoryRecord>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deleted: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<crate::error::DomainErrorCode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rev: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub audit: Option<Vec<Value>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TaskExperienceLineage {
    pub task_id: String,
    pub root_session_id: String,
    pub root_turn: i64,
    pub parent_session_id: String,
    pub child_session_id: String,
    pub run_id: String,
    pub provider: String,
    pub depth: u32,
    pub ancestor_run_ids: Vec<String>,
    pub activation_index: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TaskExperienceEvidenceRef {
    pub session_id: String,
    pub seq: i64,
    pub event_type: String,
    pub source_kind: String,
    pub source_ref: String,
    pub excerpt: String,
    pub time: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TaskExperienceInput {
    pub lineage: TaskExperienceLineage,
    pub task_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    /// Optional explicit ownership/sharing scope. When omitted Rust owns the default (project when
    /// a projectId is present, otherwise the line's task scope). Team scopes require a live writer.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope: Option<ScopeRef>,
    pub child_session_id: String,
    pub run_id: String,
    pub provider: String,
    pub stop_reason: String,
    pub outcome: String,
    pub result_summary: String,
    pub validated_findings: Vec<String>,
    pub failure_modes: Vec<String>,
    pub lessons: Vec<String>,
    pub evidence_refs: Vec<TaskExperienceEvidenceRef>,
    pub started_at: String,
    pub ended_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recorded_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub intent: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outcome_class: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verification_run_ids: Option<Vec<String>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TaskRunOrigin {
    MainAgent,
    LocalSubagent,
    ExternalAgent,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TaskRunPhase {
    /// Observed activation start: only raw lineage facts are registered, never a finished experience.
    Started,
    /// Observed activation end (default when omitted): Rust derives and records the experience.
    Ended,
}

/// Host-observed activation facts. Classification and lineage are domain responsibilities, so the
/// host supplies only what it actually observed (not a pre-classified outcome).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TaskRunInput {
    pub task_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    pub parent_session_id: String,
    pub child_session_id: String,
    pub run_id: String,
    pub provider: String,
    /// True only when the host authenticated this activation as a local subagent.
    pub local: bool,
    #[serde(default)]
    pub stop_reason: String,
    #[serde(default)]
    pub result_summary: String,
    #[serde(default)]
    pub validated_findings: Vec<String>,
    #[serde(default)]
    pub failure_modes: Vec<String>,
    #[serde(default)]
    pub lessons: Vec<String>,
    #[serde(default)]
    pub evidence_refs: Vec<TaskExperienceEvidenceRef>,
    pub started_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ended_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recorded_at: Option<String>,
    /// Observed origin. Omitted keeps the legacy derivation from `local` (local subagent vs external).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin: Option<TaskRunOrigin>,
    /// Defaults to Ended. Started registers only Rust-derived raw lineage for later ends.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub phase: Option<TaskRunPhase>,
    /// Observed parent activation run id (nested subagents). Rust derives depth/ancestors from it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_run_id: Option<String>,
    /// Explicit raw root facts for external/non-turn-form tasks. Rust still validates and resolves them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub root_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub root_turn: Option<i64>,
    /// Optional ownership/sharing scope for the recorded experience (team writer required).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope: Option<ScopeRef>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verification_run_ids: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub intent: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TaskExperienceRecord {
    pub id: String,
    pub record_type: String,
    pub layer: String,
    pub label: String,
    pub status: String,
    pub outcome: String,
    pub task_scope: ScopeRef,
    /// Rust-owned ownership/sharing scope of this experience (backfilled for legacy rows).
    /// Optional in the v1-compatible wire shape: older producers omitted it, new producers
    /// always emit it. Additive output fields must stay optional for consumers.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope: Option<ScopeRef>,
    pub task_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    pub lineage: TaskExperienceLineage,
    pub child_session_id: String,
    pub run_id: String,
    pub provider: String,
    pub stop_reason: String,
    pub result_summary: String,
    pub validated_findings: Vec<String>,
    pub failure_modes: Vec<String>,
    pub lessons: Vec<String>,
    pub evidence_refs: Vec<TaskExperienceEvidenceRef>,
    pub candidate: bool,
    pub historical: bool,
    pub trusted: bool,
    pub source_kind: String,
    pub outcome_class: String,
    pub verification_run_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub intent: Option<String>,
    pub active: bool,
    pub recorded_at: String,
    pub started_at: String,
    pub ended_at: String,
    pub updated_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub promoted_commitment_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub promoted_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub promotion_method: Option<String>,
    pub promotion: Value,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TaskExperienceRule { pub id: String, pub verified: bool }

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TaskExperienceListFilter {
    /// "all" (default) | "task" | "project" | "team" | "team:<spaceId>".
    #[serde(default)]
    pub scope: Option<String>,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub task_id: Option<String>,
    #[serde(default)]
    pub limit: Option<u32>,
    #[serde(default)]
    pub offset: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TaskExperiencePromotionInput {
    pub id: String,
    pub kind: MemoryKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user_confirmed: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rule: Option<TaskExperienceRule>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryTransferDocument {
    pub format: String,
    pub format_version: u32,
    pub exported_at: String,
    pub includes_secrets: bool,
    pub data: Value,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "kebab-case", rename_all_fields = "camelCase")]
pub enum MemoryTransferRequest {
    Export,
    Import { document: MemoryTransferDocument },
    CreateExport,
    CreateBackup,
    ListCopies,
    GetCopy { id: String },
    DeleteCopy { id: String },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryTransferCopy {
    pub id: String,
    pub kind: MemoryTransferCopyKind,
    pub created_at: String,
    pub schema_version: u32,
    pub sha256: String,
    pub size: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MemoryTransferCopyKind {
    Export,
    Backup,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryImportSummary {
    pub commitments: u32,
    pub evidence: u32,
    pub revisions: u32,
    pub memory_records: u32,
    pub skills: u32,
    #[serde(default)]
    pub task_experiences: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryTransferResult {
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub document: Option<MemoryTransferDocument>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub copy: Option<MemoryTransferCopy>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub copies: Option<Vec<MemoryTransferCopy>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub imported: Option<MemoryImportSummary>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deleted: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<crate::error::DomainErrorCode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum MemoryMaintainAction {
    Retention,
    RebuildIndex,
    VerifyIndex,
    Storage,
    Status,
    BackgroundRetention,
    /// Read the content-free audit records left behind by terminal background queue purges.
    BackgroundTombstones,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryMaintainRequest {
    pub action: MemoryMaintainAction,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub compact: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryModuleCounts {
    pub active: u64,
    pub candidate: u64,
    pub total: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryModuleWriteCounters {
    pub committed: u64,
    pub failed: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryModuleQueues {
    pub background_pending: u64,
    pub background_active: u64,
    pub background_queued: u64,
    pub background_completed: u64,
    pub background_failed: u64,
    pub task_experience_pending: u64,
    pub consolidation_pending: u64,
    pub embeddings_pending: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryModuleFtsStatus {
    pub available: bool,
    pub indexed: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryModuleEmbeddingSpace {
    pub model: String,
    pub dimension: u32,
    pub text_version: String,
    pub generation: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryModuleVectorStatus {
    pub available: bool,
    pub active: Option<MemoryModuleEmbeddingSpace>,
    pub fresh: u64,
    pub stale: u64,
    pub pending: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryModuleGraphStatus {
    pub available: bool,
    pub edges: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryModuleRetrievalStatus {
    pub fts: MemoryModuleFtsStatus,
    pub vectors: MemoryModuleVectorStatus,
    pub graph: MemoryModuleGraphStatus,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryModuleSkillCounts {
    pub total: u64,
    pub candidate: u64,
    pub active: u64,
    pub rejected: u64,
    pub retracted: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryModuleStatus {
    pub open: bool,
    pub schema_version: u32,
    pub degraded: Vec<String>,
    pub record_count: u64,
    pub counts: MemoryModuleCounts,
    pub writes: MemoryModuleWriteCounters,
    pub queues: MemoryModuleQueues,
    pub retrieval: MemoryModuleRetrievalStatus,
    pub skills: MemoryModuleSkillCounts,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryRetentionSummary {
    pub ran_at: String,
    pub expired_candidates: u32,
    pub expired_evidence: u32,
    pub expired_envelopes: u32,
    pub expired_records: u32,
}

/// Rust-owned retention policy for the durable background job queue. Pending derived work is
/// bounded per kind (oldest excess is cancelled, never deleted silently) and terminal rows are
/// pruned after their TTL; pending capture work is protected while its envelope is still active.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryBackgroundRetentionSummary {
    pub ran_at: String,
    pub terminal_ttl_days: u32,
    pub max_pending_per_kind: u32,
    pub expired_terminal_removed: u32,
    /// Number of content-free tombstone rows written by this sweep (0 on a no-op replay).
    pub tombstones_recorded: u32,
    pub excess_pending_cancelled: u32,
    pub orphaned_capture_cancelled: u32,
    pub recovered_leases: u32,
    pub pending_remaining: u32,
    pub capture_pending_remaining: u32,
}

/// Metadata-only audit record for a terminal background queue row that was physically deleted
/// after its retention TTL. Payload, result and error text are deliberately never copied here.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryBackgroundJobTombstone {
    pub job_id: String,
    pub kind: String,
    pub status: String,
    pub created_at: String,
    pub completed_at: String,
    pub purged_at: String,
    pub purge_reason: String,
    pub attempts: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_error_code: Option<String>,
}

/// Durable, queryable result of `background-tombstones`: all retained tombstones plus the total.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryBackgroundTombstoneReport {
    pub total: u32,
    pub tombstones: Vec<MemoryBackgroundJobTombstone>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryStorageMaintenanceSummary {
    pub compacted: bool,
    pub busy: bool,
    pub database_bytes_before: u64,
    pub database_bytes_after: u64,
    pub wal_bytes_before: u64,
    pub wal_bytes_after: u64,
    pub duration_ms: u64,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryIndexReport {
    pub ok: bool,
    pub expected: u64,
    pub indexed: u64,
    pub missing: u64,
    pub repaired: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryMaintainResult {
    pub action: MemoryMaintainAction,
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<MemoryModuleStatus>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retention: Option<MemoryRetentionSummary>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub maintenance: Option<MemoryStorageMaintenanceSummary>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub index: Option<MemoryIndexReport>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub background: Option<MemoryBackgroundRetentionSummary>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tombstones: Option<MemoryBackgroundTombstoneReport>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryAdminQueryRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub query: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scopes: Option<Vec<ScopeRef>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub review_queue: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub include_history: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryAdminQueryResult {
    pub records: Vec<MemoryRecord>,
    pub total: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum MemoryAdminReviewAction {
    Confirm,
    Reject,
    Correct,
    Retract,
    Forget,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryAdminReviewRequest {
    pub action: MemoryAdminReviewAction,
    pub id: String,
    pub reason: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum MemorySkillAdminAction {
    List,
    Get,
    Draft,
    Confirm,
    Update,
    Reject,
    Retract,
    Revoke,
    Rollback,
    SetModelInvocable,
    Audit,
    Forget,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemorySkillAdminRequest {
    pub action: MemorySkillAdminAction,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id_or_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input: Option<Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemorySkillSummary {
    pub id: String,
    pub name: String,
    pub status: String,
    pub scope: ScopeRef,
    pub version: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trust_tier: Option<String>,
    pub model_invocable: bool,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemorySkillAdminResult {
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub skills: Option<Vec<MemorySkillSummary>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub skill: Option<MemorySkillSummary>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub audit: Option<Vec<Value>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<crate::error::DomainErrorCode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryControlState {
    pub paused_kinds: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope: Option<ScopeRef>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryControlAdminRequest {
    pub action: MemoryControlAction,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub paused: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope: Option<ScopeRef>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MemoryControlAction {
    Get,
    Apply,
    Audit,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryControlAdminResult {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state: Option<MemoryControlState>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub changed: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub audit: Option<Vec<Value>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MemoryAuditKind {
    Deletion,
    Revision,
    Policy,
    Control,
    Skill,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryAuditAdminRequest {
    pub kind: MemoryAuditKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryAuditAdminResult {
    pub entries: Vec<Value>,
}

/// Common model/tool role. It is deliberately a set of use-case methods, not execute(command).
#[allow(async_fn_in_trait)]
pub trait MemoryModule {
    async fn ingest(&self, input: MemoryIngestRequest, ctx: CallCtx) -> Result<MemoryIngestResult, DomainErrorInfo>;
    async fn recall(&self, input: MemoryRecallRequest, ctx: CallCtx) -> Result<MemoryRecallResult, DomainErrorInfo>;
    async fn remember(&self, input: MemoryRememberRequest, ctx: CallCtx) -> Result<MemoryRememberResult, DomainErrorInfo>;
    async fn govern(&self, input: MemoryGovernRequest, ctx: CallCtx) -> Result<MemoryGovernResult, DomainErrorInfo>;
    async fn transfer(&self, input: MemoryTransferRequest, ctx: CallCtx) -> Result<MemoryTransferResult, DomainErrorInfo>;
    async fn maintain(&self, input: MemoryMaintainRequest, ctx: CallCtx) -> Result<MemoryMaintainResult, DomainErrorInfo>;
}

/// Settings/host-only administration role; never exposed to model tools.
#[allow(async_fn_in_trait)]
pub trait MemoryAdministration {
    async fn status(&self, ctx: CallCtx) -> Result<MemoryModuleStatus, DomainErrorInfo>;
    async fn query(&self, input: MemoryAdminQueryRequest, ctx: CallCtx) -> Result<MemoryAdminQueryResult, DomainErrorInfo>;
    async fn review(&self, input: MemoryAdminReviewRequest, ctx: CallCtx) -> Result<MemoryGovernResult, DomainErrorInfo>;
    async fn manage_skills(&self, input: MemorySkillAdminRequest, ctx: CallCtx) -> Result<MemorySkillAdminResult, DomainErrorInfo>;
    async fn manage_control(&self, input: MemoryControlAdminRequest, ctx: CallCtx) -> Result<MemoryControlAdminResult, DomainErrorInfo>;
    async fn inspect_audit(&self, input: MemoryAuditAdminRequest, ctx: CallCtx) -> Result<MemoryAuditAdminResult, DomainErrorInfo>;
}

// ---------------------------------------------------------------------------------------------
// Policy / ACL / MediaRef / control-plane / quality-ops surface (Spec #67 C-01 follow-up).
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MemorySpaceType {
    Personal,
    Project,
    Team,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MemorySpacePrincipalType {
    User,
    Agent,
    Role,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MemorySpaceRole {
    Reader,
    Writer,
    Owner,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemorySpace {
    pub id: String,
    #[serde(rename = "type")]
    pub space_type: MemorySpaceType,
    pub owner_id: String,
    pub name: String,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemorySpaceMember {
    pub space_id: String,
    pub principal_type: MemorySpacePrincipalType,
    pub principal_id: String,
    pub role: MemorySpaceRole,
    pub created_at: String,
    pub revoked_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemorySpaceCreateInput {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub r#type: Option<MemorySpaceType>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemorySpaceMemberGrantInput {
    pub principal_type: MemorySpacePrincipalType,
    pub principal_id: String,
    pub role: MemorySpaceRole,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemorySpaceMemberTarget {
    pub principal_type: MemorySpacePrincipalType,
    pub principal_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemorySpaceAccess {
    pub space: MemorySpace,
    pub role: MemorySpaceRole,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemorySpaceAuditEntry {
    pub id: String,
    pub space_id: String,
    pub actor: String,
    pub action: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_principal_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_principal_id: Option<String>,
    pub detail: Value,
    pub created_at: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MemoryMediaRefKind {
    Image,
    Audio,
    Video,
    File,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryMediaTimeRange {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start_ms: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end_ms: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryMediaRefInput {
    pub media_id: String,
    pub kind: MemoryMediaRefKind,
    pub locator: String,
    pub content_hash: String,
    pub mime: String,
    pub language: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub time_range: Option<MemoryMediaTimeRange>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transcript_ref: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryMediaRef {
    pub media_id: String,
    pub kind: MemoryMediaRefKind,
    pub locator: String,
    pub content_hash: String,
    pub mime: String,
    pub language: String,
    pub time_range: Option<MemoryMediaTimeRange>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transcript_ref: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub evidence_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub envelope_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope: Option<ScopeRef>,
    /// Inherited sensitivity of the owning evidence/envelope, exposed in the public projection.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sensitivity: Option<MemorySensitivity>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryMediaRefSearchHit {
    pub media_ref: MemoryMediaRef,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub evidence_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub envelope_id: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub record_refs: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PausedMemoryControl {
    pub kind: String,
    pub paused: bool,
    pub expires_at: Option<String>,
    pub updated_at: Option<String>,
    pub updated_by: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryControlStateView {
    pub generated_at: String,
    pub policy_version: String,
    pub never_ask: bool,
    pub paused: std::collections::BTreeMap<String, bool>,
    pub pause_items: Vec<PausedMemoryControl>,
    pub paused_kinds: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryQualityAggregate {
    pub category: String,
    pub code: String,
    pub count: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryPolicyRejection {
    pub decision_code: String,
    pub count: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryQualityOps {
    pub generated_at: String,
    pub policy_version: String,
    pub candidate_count: u32,
    pub discarded_aggregates: Vec<MemoryQualityAggregate>,
    pub policy_rejections: Vec<MemoryPolicyRejection>,
    pub privacy: MemoryQualityPrivacy,
    pub jobs: MemoryQualityJobs,
    pub calibration: MemoryQualityCalibration,
    pub promotions: MemoryQualityPromotions,
    pub retained: MemoryQualityRetained,
    pub decisions: MemoryQualityDecisions,
    pub credit: MemoryQualityCredit,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryQualityDecisions {
    pub runs: u32,
    pub with_outcome: u32,
    pub gate_eligible: u32,
    pub applied: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryQualityCredit {
    pub recall_events: u32,
    pub uses: u32,
    pub attributions: u32,
    pub credits: u32,
    pub counterfactual_runs: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryQualityPrivacy {
    pub blocked: u32,
    pub redacted: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryQualityJobs {
    pub pending: u32,
    pub failed: u32,
    pub completed: u32,
    pub timeout: u32,
    pub budget_skipped: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryQualityCalibration {
    pub decision_states: u32,
    pub decision_gate_eligible: u32,
    pub world_states: u32,
    pub world_gate_eligible: u32,
    pub contaminated_excluded: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryQualityPromotions {
    pub applied: u32,
    pub demoted: u32,
    pub rollbacks: u32,
    pub automatic_precision: Option<f64>,
    pub rollback_rate: Option<f64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryQualityRetained {
    pub records: u32,
    pub expired: u32,
    pub versions: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "kebab-case", rename_all_fields = "camelCase")]
pub enum MemoryPolicyRequest {
    SpaceCreate { input: MemorySpaceCreateInput },
    SpaceGet { space_id: String },
    SpaceList,
    SpaceGrant { space_id: String, input: MemorySpaceMemberGrantInput },
    SpaceRevoke { space_id: String, target: MemorySpaceMemberTarget },
    SpaceListMembers { space_id: String },
    SpaceListAudit { space_id: String },
    SpaceAccess { space_id: String },
    MediaRefRegister {
        input: MemoryMediaRefInput,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        scope: Option<ScopeRef>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        evidence_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        envelope_id: Option<String>,
    },
    MediaRefList {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        scopes: Option<Vec<ScopeRef>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        kind: Option<MemoryMediaRefKind>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        limit: Option<u32>,
    },
    MediaRefSearch {
        query: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        scopes: Option<Vec<ScopeRef>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        kind: Option<MemoryMediaRefKind>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        limit: Option<u32>,
    },
    MediaRefRecord {
        record_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        record_version: Option<u32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        kind: Option<MemoryMediaRefKind>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        limit: Option<u32>,
    },
    ControlState {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        scope: Option<ScopeRef>,
    },
    ControlApply {
        kind: String,
        paused: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        scope: Option<ScopeRef>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        ttl_ms: Option<u64>,
    },
    ControlAudit {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        limit: Option<u32>,
    },
    QualityOps,
    AuditDeletion {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        limit: Option<u32>,
    },
    AuditPolicy {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        limit: Option<u32>,
    },
    /// Migrated legacy ops-CLI exports: metrics | viewer | webhooks | webhook-deliveries | pages.
    OpsExport { section: String },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryPolicyResult {
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub space: Option<MemorySpace>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub spaces: Option<Vec<MemorySpace>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub member: Option<MemorySpaceMember>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub members: Option<Vec<MemorySpaceMember>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub access: Option<MemorySpaceAccess>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub media_ref: Option<MemoryMediaRef>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub media_refs: Option<Vec<MemoryMediaRef>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hits: Option<Vec<MemoryMediaRefSearchHit>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub truncated: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state: Option<MemoryControlStateView>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub changed: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub audit: Option<Vec<Value>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quality: Option<MemoryQualityOps>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ops: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

impl MemoryPolicyResult {
    pub fn ok() -> Self {
        Self { ok: true, ..Self::default() }
    }
}

/// Host-only policy role: team-space ACL, MediaRef metadata, control plane and quality ops.
/// It is not a model tool surface and has no execute(command) entry point.
#[allow(async_fn_in_trait)]
pub trait MemoryPolicyModule {
    async fn policy(&self, input: MemoryPolicyRequest, ctx: CallCtx) -> Result<MemoryPolicyResult, DomainErrorInfo>;
}
