//! Versioned predicate policies and the deterministic, model-independent auto-activation gate.
use dsh_copilot_contracts::memory::{MemoryKind, MemorySensitivity};
use regex::Regex;
use serde::Serialize;
use std::sync::OnceLock;

#[derive(Debug, Clone, Copy)]
pub(crate) struct PredicatePolicy {
    pub predicate: &'static str,
    pub version: &'static str,
    pub cardinality: &'static str,
    pub time_semantics: &'static str,
    pub conflict_policy: &'static str,
    pub retention_policy: &'static str,
    pub allow_inference: bool,
    pub sensitivity: &'static str,
    pub applicable_kinds: &'static [MemoryKind],
    pub auto_activation: &'static str,
    pub low_risk: bool,
}

const FACT: &[MemoryKind] = &[MemoryKind::Fact];
const PREFERENCE: &[MemoryKind] = &[MemoryKind::Preference];
const CONSTRAINT: &[MemoryKind] = &[MemoryKind::Constraint];
const DECISION: &[MemoryKind] = &[MemoryKind::Decision];
const FACT_OR_PREFERENCE: &[MemoryKind] = &[MemoryKind::Fact, MemoryKind::Preference];

static POLICIES: &[PredicatePolicy] = &[
    PredicatePolicy { predicate: "project.package_manager", version: "1", cardinality: "functional", time_semantics: "state", conflict_policy: "authoritative-update", retention_policy: "indefinite", allow_inference: false, sensitivity: "normal", applicable_kinds: FACT, auto_activation: "never", low_risk: false },
    PredicatePolicy { predicate: "project.package_manager", version: "2", cardinality: "functional", time_semantics: "state", conflict_policy: "authoritative-update", retention_policy: "indefinite", allow_inference: false, sensitivity: "normal", applicable_kinds: FACT, auto_activation: "explicit-low-risk-user-direct", low_risk: true },
    PredicatePolicy { predicate: "project.test_command", version: "1", cardinality: "functional", time_semantics: "state", conflict_policy: "user-correction", retention_policy: "indefinite", allow_inference: false, sensitivity: "normal", applicable_kinds: CONSTRAINT, auto_activation: "explicit-low-risk-user-direct", low_risk: true },
    PredicatePolicy { predicate: "user.response_style", version: "1", cardinality: "multi", time_semantics: "state", conflict_policy: "user-correction", retention_policy: "indefinite", allow_inference: false, sensitivity: "normal", applicable_kinds: PREFERENCE, auto_activation: "explicit-low-risk-user-direct", low_risk: true },
    PredicatePolicy { predicate: "user.working_language", version: "1", cardinality: "functional", time_semantics: "state", conflict_policy: "authoritative-update", retention_policy: "indefinite", allow_inference: false, sensitivity: "normal", applicable_kinds: FACT_OR_PREFERENCE, auto_activation: "explicit-low-risk-user-direct", low_risk: true },
    PredicatePolicy { predicate: "project.architecture_decision", version: "1", cardinality: "multi", time_semantics: "interval", conflict_policy: "dispute", retention_policy: "indefinite", allow_inference: true, sensitivity: "normal", applicable_kinds: DECISION, auto_activation: "never", low_risk: false },
    PredicatePolicy { predicate: "user.inferred_preference", version: "1", cardinality: "multi", time_semantics: "state", conflict_policy: "dispute", retention_policy: "candidate-14d", allow_inference: true, sensitivity: "private", applicable_kinds: PREFERENCE, auto_activation: "never", low_risk: false },
    PredicatePolicy { predicate: "task.prediction", version: "1", cardinality: "multi", time_semantics: "event", conflict_policy: "dispute", retention_policy: "candidate-14d", allow_inference: true, sensitivity: "normal", applicable_kinds: FACT, auto_activation: "never", low_risk: false },
    PredicatePolicy { predicate: "user.contact_email", version: "1", cardinality: "functional", time_semantics: "state", conflict_policy: "dispute", retention_policy: "indefinite", allow_inference: false, sensitivity: "private", applicable_kinds: FACT, auto_activation: "never", low_risk: false },
];

pub(crate) const GOVERNANCE_POLICY_ID: &str = "memory.governance";
pub(crate) const GOVERNANCE_POLICY_VERSION: &str = "memory-governance/v2";
pub(crate) const UNCONTROLLED_POLICY_ID: &str = "memory.uncontrolled";

pub(crate) fn get_predicate_policy(predicate: &str, version: Option<&str>) -> Option<&'static PredicatePolicy> {
    let versions: Vec<&PredicatePolicy> = POLICIES.iter().filter(|entry| entry.predicate == predicate).collect();
    match version {
        Some(version) => versions.into_iter().find(|entry| entry.version == version),
        None => versions.last().copied(),
    }
}

pub(crate) fn looks_speculative_or_question(content: &str) -> bool {
    static PATTERNS: OnceLock<Vec<Regex>> = OnceLock::new();
    let patterns = PATTERNS.get_or_init(|| [
        r"(?:可能|也许|大概|或许|猜测|推测|预测|估计|应该会|将来会|未来会|可能会|我认为|我觉得|我感觉)",
        r"(?i)\b(?:maybe|probably|might|possibly|perhaps|predict|prediction|guess|suspect|likely)\b",
        r"(?i)\bi (?:think|feel|guess|suspect)\b",
        r"^\s*(?:什么|为什么|怎么|如何|是否|能否|可以吗|谁|哪|几|多少|what|why|how|when|where|who|which|is|are|do|does|can|could|should)\b",
    ].iter().map(|pattern| Regex::new(pattern).expect("valid policy pattern")).collect());
    let trimmed = content.trim();
    if Regex::new(r"[?？]\s*$").expect("valid question suffix").is_match(trimmed) { return true; }
    patterns.iter().any(|pattern| pattern.is_match(trimmed))
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ActivationReason {
    pub code: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ActivationDecision {
    pub requested: bool,
    pub outcome: String,
    pub activated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    pub reason: String,
    pub reasons: Vec<ActivationReason>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub predicate: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub policy_version: Option<String>,
}

impl ActivationDecision {
    pub fn not_requested() -> Self {
        Self { requested: false, outcome: "not_requested".to_string(), activated: false, code: None, reason: "auto activation was not requested".to_string(), reasons: Vec::new(), predicate: None, policy_version: None }
    }
    fn blocked(reasons: Vec<ActivationReason>, policy: Option<&PredicatePolicy>) -> Self {
        Self {
            requested: true, outcome: "blocked".to_string(), activated: false,
            code: Some("MEMORY_AUTO_ACTIVATION_BLOCKED".to_string()),
            reason: reasons.iter().map(|entry| entry.code.clone()).collect::<Vec<_>>().join(", "),
            reasons,
            predicate: policy.map(|entry| entry.predicate.to_string()),
            policy_version: policy.map(|entry| entry.version.to_string()),
        }
    }
    pub fn code(&self) -> &'static str {
        if self.activated { "MEMORY_ACTIVATED" } else { "MEMORY_AUTO_ACTIVATION_BLOCKED" }
    }
}

pub(crate) struct AutoActivationFacts<'a> {
    pub predicate: Option<&'a str>,
    pub policy_version: Option<&'a str>,
    pub kind: MemoryKind,
    pub content: &'a str,
    pub origin: &'a str,
    pub source_trust: &'a str,
    pub sensitivity: &'a MemorySensitivity,
    pub evidence_count: usize,
    pub evidence_trusts: &'a [String],
}

pub(crate) fn evaluate_auto_activation(facts: &AutoActivationFacts<'_>) -> ActivationDecision {
    let mut reasons: Vec<ActivationReason> = Vec::new();
    let mut add = |code: &str, message: &str| {
        if !reasons.iter().any(|entry| entry.code == code) {
            reasons.push(ActivationReason { code: code.to_string(), message: message.to_string() });
        }
    };
    let predicate = facts.predicate.unwrap_or("").trim();
    if predicate.is_empty() {
        add("predicate_required", "auto-activation requires a controlled predicate");
        return ActivationDecision::blocked(reasons, None);
    }
    let versions: Vec<&PredicatePolicy> = POLICIES.iter().filter(|entry| entry.predicate == predicate).collect();
    if versions.is_empty() {
        add("unknown_predicate", "the predicate has no controlled policy");
        return ActivationDecision::blocked(reasons, None);
    }
    let policy = match facts.policy_version {
        Some(version) => {
            let found = versions.iter().copied().find(|entry| entry.version == version);
            if found.is_none() { add("policy_version_unknown", "the requested policy version does not exist"); }
            found
        }
        None => versions.last().copied(),
    };
    let Some(policy) = policy else { return ActivationDecision::blocked(reasons, None); };
    if !policy.applicable_kinds.contains(&facts.kind) {
        add("kind_not_allowed", "the commitment kind is not allowed by this predicate policy");
    }
    if policy.auto_activation != "explicit-low-risk-user-direct" || !policy.low_risk {
        add("policy_disallows_auto_activation", "this predicate policy requires explicit review");
    }
    if facts.origin != "user_direct" {
        add("model_inference", "only direct user statements or instructions can auto-activate");
        if !policy.allow_inference {
            add("inference_not_allowed", "model inference is not allowed for this predicate; explicit user review is required");
        }
    }
    if facts.source_trust != "user_direct" {
        add("low_trust_source", "the proposal source is not a direct user statement");
    }
    if facts.evidence_count < 1 {
        add("missing_evidence", "auto-activation requires at least one linked evidence record");
    } else if !facts.evidence_trusts.is_empty() && !facts.evidence_trusts.iter().any(|trust| trust == "user_direct") {
        add("low_trust_evidence", "the linked evidence is not from a trusted direct user source");
    }
    if *facts.sensitivity != MemorySensitivity::Normal || policy.sensitivity != "normal" {
        add("sensitive_content", "sensitive conclusions stay candidates for review");
    }
    if looks_speculative_or_question(facts.content) {
        add("speculative_content", "questions, predictions and speculative statements stay candidates");
    }
    if !reasons.is_empty() { return ActivationDecision::blocked(reasons, Some(policy)); }
    ActivationDecision {
        requested: true, outcome: "activated".to_string(), activated: true, code: None,
        reason: format!("auto_activated_low_risk_user_direct:{}@{}", policy.predicate, policy.version),
        reasons: Vec::new(), predicate: Some(policy.predicate.to_string()), policy_version: Some(policy.version.to_string()),
    }
}
