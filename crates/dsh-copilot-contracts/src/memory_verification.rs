//! Verification domain contracts (Spec #67 C-01 follow-up): validation contracts, host
//! verification runs, invalidation/revalidation, skill dependencies and audit events.
//! Command execution happens only through the explicit host VerificationCommands port.
use serde::{Deserialize, Serialize};

use crate::core::ScopeRef;
use crate::memory_evaluation::TaskOutcomeClass;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum VerificationCommandKind { Test, Build, Lint, Typecheck }

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HostVerificationCommandTemplate {
    pub command_id: String,
    pub kind: VerificationCommandKind,
    pub argv: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeout_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_cap: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_concurrency: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

/// Request forwarded to the host VerificationCommands port. The host executes argv; Rust never spawns.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HostVerificationRunRequest {
    pub command_id: String,
    pub argv: Vec<String>,
    pub cwd: String,
    pub timeout_ms: u64,
    pub output_cap: u64,
}

/// Result returned by the host port. Fingerprint/commit/hash are optional so an unbound host pass
/// is recorded as completed_unverified, never as verified_success.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HostVerificationRunResult {
    pub exit_code: Option<i64>,
    pub started_at: String,
    pub ended_at: String,
    pub output: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_hash: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_fingerprint: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commit: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host_service_version: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ValidationExpectedEffect { PassSupportsClaim, FailRefutesClaim }

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ValidationContractStatus { Active, Suspended, Revoked }

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct VerificationScopeRootInput { pub scope: ScopeRef, pub root_dir: String }

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct VerificationScopeRoot { pub scope: ScopeRef, pub root_dir: String, pub created_at: String }

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ValidationContractInput {
    pub memory_version_id: String,
    pub claim: String,
    pub expected_effect: ValidationExpectedEffect,
    pub command_id: String,
    pub coverage_path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeout_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_cap: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub independence_key: Option<String>,
    /// Host-registered template for commandId; Rust validates its shape and never trusts a shell string.
    pub command: HostVerificationCommandTemplate,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ValidationContract {
    pub id: String,
    pub logical_id: String,
    pub memory_version_id: String,
    pub claim: String,
    pub expected_effect: ValidationExpectedEffect,
    pub command_id: String,
    pub coverage_path: String,
    pub independence_key: String,
    pub cwd: String,
    pub timeout_ms: u64,
    pub output_cap: u64,
    pub status: ValidationContractStatus,
    pub suspended_at: Option<String>,
    pub suspension_reason: Option<String>,
    pub revalidated_at: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields, default)]
pub struct ValidationContractFilter {
    pub logical_id: Option<String>,
    pub status: Option<ValidationContractStatus>,
    pub command_id: Option<String>,
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct VerificationRun {
    pub id: String,
    pub task_id: Option<String>,
    pub scope: ScopeRef,
    pub contract_id: Option<String>,
    pub target_refs: Vec<String>,
    pub command_id: String,
    pub argv: Vec<String>,
    pub cwd: String,
    pub exit_code: Option<i64>,
    pub passed: Option<bool>,
    pub outcome_class: TaskOutcomeClass,
    pub started_at: Option<String>,
    pub ended_at: Option<String>,
    pub duration_ms: Option<i64>,
    pub output_hash: Option<String>,
    pub excerpt: Option<String>,
    pub output_truncated: bool,
    pub output_chars: Option<i64>,
    pub workspace_fingerprint: Option<String>,
    pub commit: Option<String>,
    pub host_service_version: Option<String>,
    pub timeout_ms: u64,
    pub output_cap: u64,
    pub error_code: Option<String>,
    pub invalidated: bool,
    pub invalidated_at: Option<String>,
    pub invalidation_reason: Option<String>,
    pub created_at: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields, default)]
pub struct VerificationRunFilter {
    pub task_id: Option<String>,
    pub contract_id: Option<String>,
    pub command_id: Option<String>,
    pub outcome_class: Option<TaskOutcomeClass>,
    pub invalidated: Option<bool>,
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct VerificationRunInput {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub contract_id: Option<String>,
    pub command: HostVerificationCommandTemplate,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeout_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_cap: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outcome_ref: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct VerificationRunResult {
    pub executed: bool,
    pub verification_path_enabled: bool,
    pub reason: Option<String>,
    pub outcome_class: TaskOutcomeClass,
    pub run: Option<VerificationRun>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields, default)]
pub struct VerificationInvalidationInput {
    pub workspace_fingerprint: Option<String>,
    pub commit: Option<String>,
    pub task_id: Option<String>,
    pub reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct VerificationInvalidationReport {
    pub invalidated_run_ids: Vec<String>,
    pub suspended_contract_ids: Vec<String>,
    pub suspended_skill_ids: Vec<String>,
    pub revoked_skill_ids: Vec<String>,
    pub revalidation_ids: Vec<String>,
    pub audit_ids: Vec<String>,
    pub reason_codes: Vec<String>,
    pub invalidated_at: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum VerificationRevalidationStatus { Pending, Resolved }

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct VerificationRevalidation {
    pub id: String,
    pub contract_id: String,
    pub logical_id: String,
    pub reason: String,
    pub status: VerificationRevalidationStatus,
    pub created_at: String,
    pub resolved_at: Option<String>,
    pub resolved_run_id: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields, default)]
pub struct VerificationRevalidationFilter {
    pub contract_id: Option<String>,
    pub status: Option<VerificationRevalidationStatus>,
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum VerificationSkillDependencyStatus { Active, Suspended }

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct VerificationSkillDependencyInput { pub memory_version_id: String, pub skill_id: String }

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct VerificationSkillDependency {
    pub id: String,
    pub logical_id: String,
    pub memory_version_id: String,
    pub skill_id: String,
    pub status: VerificationSkillDependencyStatus,
    pub suspended_at: Option<String>,
    pub suspension_reason: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields, default)]
pub struct VerificationSkillDependencyFilter {
    pub logical_id: Option<String>,
    pub skill_id: Option<String>,
    pub status: Option<VerificationSkillDependencyStatus>,
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct VerificationAuditEntry {
    pub id: String,
    pub kind: String,
    pub contract_id: Option<String>,
    pub run_id: Option<String>,
    pub logical_id: Option<String>,
    pub skill_id: Option<String>,
    pub detail: String,
    pub created_at: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields, default)]
pub struct VerificationAuditFilter {
    pub kind: Option<String>,
    pub contract_id: Option<String>,
    pub run_id: Option<String>,
    pub logical_id: Option<String>,
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "kebab-case", rename_all_fields = "camelCase")]
pub enum MemoryVerificationRequest {
    RegisterScopeRoot { input: VerificationScopeRootInput },
    /// Host-registered verification command templates, persisted by Rust and enforced from the
    /// stored copy on every later run (argv/timeouts/maxConcurrency never come from stub input).
    RegisterVerificationCommands { templates: Vec<HostVerificationCommandTemplate> },
    ListVerificationCommands,
    ListScopeRoots,
    RegisterValidationContract { input: ValidationContractInput },
    GetValidationContract { id: String },
    ListValidationContracts { #[serde(default)] filter: ValidationContractFilter },
    GetVerificationRun { id: String },
    ListVerificationRuns { #[serde(default)] filter: VerificationRunFilter },
    InvalidateVerificationRuns { input: VerificationInvalidationInput },
    ListVerificationRevalidations { #[serde(default)] filter: VerificationRevalidationFilter },
    LinkSkillDependency { input: VerificationSkillDependencyInput },
    ListSkillDependencies { #[serde(default)] filter: VerificationSkillDependencyFilter },
    ListVerificationAudit { #[serde(default)] filter: VerificationAuditFilter },
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields, default)]
pub struct MemoryVerificationResult {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scope_root: Option<VerificationScopeRoot>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scope_roots: Option<Vec<VerificationScopeRoot>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub contract: Option<ValidationContract>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub contracts: Option<Vec<ValidationContract>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub run: Option<VerificationRun>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub runs: Option<Vec<VerificationRun>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub invalidation: Option<VerificationInvalidationReport>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revalidations: Option<Vec<VerificationRevalidation>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dependency: Option<VerificationSkillDependency>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dependencies: Option<Vec<VerificationSkillDependency>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub audit: Option<Vec<VerificationAuditEntry>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commands: Option<Vec<HostVerificationCommandTemplate>>,
}
