//! Deterministic claim conflict detection and source-authority classification (host-free).
use crate::governance::policy::{get_predicate_policy, PredicatePolicy};
use crate::recall::{kind_text, CommitmentRowData};
use crate::scopes::scope_kind_str;
use crate::safety::bounded_text;
use dsh_copilot_contracts::core::ScopeRef;
use dsh_copilot_contracts::memory::MemoryKind;
use serde_json::{json, Value};

pub(crate) const AUTHORITATIVE_TOOLS: &[&str] = &[
    "tool_observation", "file_observation", "tool_result", "authoritative_tool", "authoritative_tool_observation",
    "authoritative_observation", "authoritative_tool_result", "authoritative", "verified_tool", "tool_verified",
    "verified_tool_observation", "tool_authoritative",
];
const USER_DIRECT_TRUSTS: &[&str] = &["user_direct", "user"];
const LOW_TRUSTS: &[&str] = &[
    "model_inference", "model_inferred", "model_submitted", "assistant_final", "assistant_reply", "assistant",
    "low_trust", "inferred", "inference", "external_untrusted", "unverified",
];

fn normalized_trust(value: &str) -> String { value.trim().to_lowercase() }
pub(crate) fn is_authoritative_tool_source(value: &str) -> bool {
    AUTHORITATIVE_TOOLS.contains(&normalized_trust(value).as_str())
}
pub(crate) fn is_direct_user_source(value: &str) -> bool {
    USER_DIRECT_TRUSTS.contains(&normalized_trust(value).as_str())
}
pub(crate) fn classify_source_class(source_trust: &str, origin: Option<&str>) -> &'static str {
    let trust = normalized_trust(source_trust);
    let source_origin = normalized_trust(origin.unwrap_or(""));
    if is_authoritative_tool_source(&trust) || is_authoritative_tool_source(&source_origin) { return "authoritative_tool"; }
    if is_direct_user_source(&trust) || is_direct_user_source(&source_origin) { return "user_direct"; }
    if LOW_TRUSTS.contains(&trust.as_str()) || LOW_TRUSTS.contains(&source_origin.as_str()) { return "low_trust"; }
    if trust.is_empty() && source_origin.is_empty() { return "low_trust"; }
    "other"
}

pub(crate) struct ClaimKey { pub key: String, pub value: String }

fn is_claim_punctuation(ch: char) -> bool {
    matches!(ch, '。' | '.' | '!' | '！' | '?' | '？' | ';' | '；' | ',' | '，')
}
fn normalized_claim_text(content: &str) -> String {
    content.to_lowercase().split_whitespace().collect::<Vec<_>>().join(" ")
}

pub(crate) fn claim_key_for_content(content: &str) -> Option<ClaimKey> {
    let normalized = content.to_lowercase().split_whitespace().collect::<Vec<_>>().join(" ")
        .trim_end_matches(is_claim_punctuation).trim().to_string();
    if normalized.is_empty() { return None; }
    for delimiter in [":", "=", "→", "->"] {
        if let Some(index) = normalized.find(delimiter) {
            if index >= 2 {
                let key = normalized[..index].trim().to_string();
                let value = normalized[index + delimiter.len()..].trim().to_string();
                if !key.is_empty() && !value.is_empty() { return Some(ClaimKey { key, value }); }
            }
        }
    }
    for copula in [" is ", " are ", " should be ", " must be ", "是", "为"] {
        if let Some(index) = normalized.find(copula) {
            if index >= 2 {
                let key = normalized[..index].trim().to_string();
                let value = normalized[index + copula.len()..].trim().to_string();
                if !key.is_empty() && !value.is_empty() { return Some(ClaimKey { key, value }); }
            }
        }
    }
    // "X uses Y" / "X 使用 Y": a deterministic functional subject/value fallback for the legacy regex.
    let chars: Vec<char> = normalized.chars().collect();
    for (index, ch) in chars.iter().enumerate() {
        if *ch == '用' && index >= 2 && index + 1 < chars.len() {
            let before: String = chars[..index].iter().collect();
            if before.ends_with('使') || before.ends_with('采') { continue; }
            let key = before.trim().to_string();
            let value: String = chars[index + 1..].iter().collect::<String>().trim().to_string();
            if !key.is_empty() && !value.is_empty() { return Some(ClaimKey { key, value }); }
        }
    }
    Some(ClaimKey { key: normalized.clone(), value: normalized })
}

pub(crate) struct ConflictView<'a> {
    pub kind: MemoryKind,
    pub predicate: Option<&'a str>,
    pub content: &'a str,
}

pub(crate) fn commitments_conflict(left: &ConflictView<'_>, right: &ConflictView<'_>, preferred_policy: Option<&PredicatePolicy>) -> bool {
    if kind_text(left.kind) != kind_text(right.kind) { return false; }
    if normalized_claim_text(left.content) == normalized_claim_text(right.content) { return false; }
    if let (Some(lp), Some(rp)) = (left.predicate, right.predicate) {
        if lp == rp {
            let policy = preferred_policy.or_else(|| get_predicate_policy(lp, None));
            if policy.is_some_and(|entry| entry.cardinality == "functional") { return true; }
        }
    }
    let left_claim = claim_key_for_content(left.content);
    let right_claim = claim_key_for_content(right.content);
    match (left_claim, right_claim) {
        (Some(left), Some(right)) => left.key == right.key && left.value != right.value,
        _ => false,
    }
}

pub(crate) fn scope_label(scope: &ScopeRef) -> String {
    format!("{}:{}", scope_kind_str(scope.kind), scope.id)
}
pub(crate) fn row_scope(row: &CommitmentRowData) -> ScopeRef {
    ScopeRef { kind: crate::scopes::parse_scope_kind(&row.scope_type), id: row.scope_id.clone() }
}
pub(crate) fn row_scope_label(row: &CommitmentRowData) -> String {
    format!("{}:{}", row.scope_type, row.scope_id)
}

fn party(row: &CommitmentRowData, role: &str) -> Value {
    let mut value = json!({
        "commitmentId": row.id, "role": role, "status": row.status, "kind": row.kind,
        "sourceTrust": row.source_trust, "sourceClass": classify_source_class(&row.source_trust, None),
        "excerpt": row.excerpt, "assertedAt": row.asserted_at, "recordedAt": row.recorded_at,
    });
    if let Some(v) = &row.valid_from { value["validFrom"] = json!(v); }
    if let Some(v) = &row.valid_to { value["validTo"] = json!(v); }
    value
}

pub(crate) struct IncomingParty<'a> {
    pub id: &'a str,
    pub kind: MemoryKind,
    pub status: &'a str,
    pub content: &'a str,
    pub excerpt: &'a str,
    pub source_trust: &'a str,
    pub valid_from: Option<&'a str>,
    pub valid_to: Option<&'a str>,
    pub asserted_at: &'a str,
    pub recorded_at: &'a str,
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn adjudication_json(
    id: &str,
    scope: &ScopeRef,
    predicate: Option<&str>,
    policy: Option<&PredicatePolicy>,
    conflict_policy: Option<&str>,
    decision: &str,
    reason: &str,
    existing: &[CommitmentRowData],
    incoming: IncomingParty<'_>,
    actor: &str,
    now: &str,
    clarification_requested: bool,
    review_requested: bool,
    winner_id: Option<&str>,
    loser_ids: Option<&[String]>,
) -> Value {
    let predicate_value = predicate.map(str::to_string).or_else(|| policy.map(|p| p.predicate.to_string()));
    let policy_id = policy.map(|p| p.predicate.to_string()).unwrap_or_else(|| if predicate_value.is_none() { "memory.governance".to_string() } else { "memory.uncontrolled".to_string() });
    let policy_version = policy.map(|p| p.version.to_string()).unwrap_or_else(|| if predicate_value.is_none() { "memory-governance/v2".to_string() } else { "memory-governance/v2".to_string() });
    let mut parties: Vec<Value> = existing.iter().map(|row| party(row, "existing")).collect();
    let mut incoming_value = json!({
        "commitmentId": incoming.id, "role": "incoming", "status": incoming.status, "kind": kind_text(incoming.kind),
        "sourceTrust": incoming.source_trust, "sourceClass": classify_source_class(incoming.source_trust, None),
        "excerpt": incoming.excerpt, "assertedAt": incoming.asserted_at, "recordedAt": incoming.recorded_at,
    });
    if let Some(v) = incoming.valid_from { incoming_value["validFrom"] = json!(v); }
    if let Some(v) = incoming.valid_to { incoming_value["validTo"] = json!(v); }
    parties.push(incoming_value);
    let mut value = json!({
        "id": id,
        "scope": { "kind": scope_kind_str(scope.kind), "id": scope.id, "label": scope_label(scope) },
        "policyId": policy_id, "policyVersion": policy_version,
        "conflictPolicy": conflict_policy.or_else(|| policy.map(|p| p.conflict_policy)).unwrap_or("dispute"),
        "decision": decision, "reason": reason, "parties": parties,
        "decidedAt": now, "actor": actor,
        "clarificationRequested": clarification_requested, "reviewRequested": review_requested,
    });
    if let Some(predicate) = predicate_value { value["predicate"] = json!(predicate); }
    if let Some(winner) = winner_id { value["winnerId"] = json!(winner); }
    if let Some(losers) = loser_ids { value["loserIds"] = json!(losers); }
    let _ = bounded_text(reason, 200);
    value
}

pub(crate) fn adjudication_id(now: &str, actor: &str, decision: &str, target: &str, other: &str) -> String {
    let digest = crate::safety::hash_text(&format!("{now}|{actor}|{decision}|{target}|{other}"));
    format!("adj_{}", &digest[..24])
}
