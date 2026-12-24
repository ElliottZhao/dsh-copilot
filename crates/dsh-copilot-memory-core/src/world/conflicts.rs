//! Typed conflict adjudication: a deterministic, recomputable per-type table plus policy-engine
//! conflict cases and world experiment records. Claims are evaluated as supplied; no opaque linear
//! score exists and no ordering depends on insertion order.

use std::cmp::Ordering;
use std::collections::{BTreeMap, HashMap};
use dsh_copilot_contracts::error::DomainErrorInfo;
use dsh_copilot_contracts::memory_world::*;
use dsh_copilot_contracts::memory_evaluation::TaskOutcomeClass;
use dsh_copilot_contracts::memory_promotion::{PromotionEvidenceInput, PromotionEvidenceKind};
use rusqlite::{params, Connection, OptionalExtension, Row};
use unicode_normalization::UnicodeNormalization;

use super::*;
use crate::governance::store::{append_revision, load_commitment, NewRevision};
use crate::recall::CommitmentRowData;
use serde_json::{json, Value};

const POLICY_VERSION: &str = "memory-conflict-policy/v1";
const MAX_CLAIM_TEXT: usize = 4_000;

fn norm(value: &str) -> String {
    let folded: String = value.nfkc().collect();
    folded.to_lowercase().split_whitespace().collect::<Vec<_>>().join(" ")
}

fn type_str(kind: ConflictType) -> &'static str {
    match kind { ConflictType::Normative => "normative", ConflictType::Factual => "factual", ConflictType::Procedural => "procedural", ConflictType::Temporal => "temporal", ConflictType::Value => "value" }
}
fn parse_type(value: &str) -> ConflictType {
    match value { "factual" => ConflictType::Factual, "procedural" => ConflictType::Procedural, "temporal" => ConflictType::Temporal, "value" => ConflictType::Value, _ => ConflictType::Normative }
}
fn outcome_str(outcome: ConflictOutcome) -> &'static str {
    match outcome { ConflictOutcome::Winner => "winner", ConflictOutcome::Disputed => "disputed", ConflictOutcome::Tie => "tie", ConflictOutcome::Coexist => "coexist", ConflictOutcome::NoConflict => "no_conflict" }
}
fn parse_outcome(value: &str) -> ConflictOutcome {
    match value { "winner" => ConflictOutcome::Winner, "tie" => ConflictOutcome::Tie, "coexist" => ConflictOutcome::Coexist, "no_conflict" => ConflictOutcome::NoConflict, _ => ConflictOutcome::Disputed }
}
fn relation_str(relation: ConflictRelation) -> &'static str {
    match relation { ConflictRelation::Contradicts => "contradicts", ConflictRelation::Extends => "extends", ConflictRelation::Support => "support", ConflictRelation::Independent => "independent", ConflictRelation::Supersedes => "supersedes", ConflictRelation::Overlaps => "overlaps" }
}
fn parse_relation(value: &str) -> ConflictRelation {
    match value { "extends" => ConflictRelation::Extends, "support" => ConflictRelation::Support, "independent" => ConflictRelation::Independent, "supersedes" => ConflictRelation::Supersedes, "overlaps" => ConflictRelation::Overlaps, _ => ConflictRelation::Contradicts }
}

fn authority_of(claim: &ConflictClaimInput) -> String {
    norm(claim.authority_class.as_deref().unwrap_or("model_inference"))
}
fn is_user_world_statement(claim: &ConflictClaimInput) -> bool {
    let authority = authority_of(claim);
    if ["user_world_statement", "user_directive", "user_preference", "user_explicit"].contains(&authority.as_str()) { return true; }
    norm(claim.source_trust.as_deref().unwrap_or("")) == "user_direct"
}
fn time_of(claim: &ConflictClaimInput) -> Option<&str> {
    claim.asserted_at.as_deref().or(claim.occurred_at.as_deref()).or(claim.system_time.as_deref())
}
fn parse_time(value: Option<&str>) -> Option<chrono::DateTime<chrono::Utc>> {
    value.and_then(crate::timeutil::parse_iso)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Later { A, B, Same, Unknown }

fn later(a: Option<&str>, b: Option<&str>) -> Later {
    let (Some(a), Some(b)) = (parse_time(a), parse_time(b)) else { return Later::Unknown; };
    match a.cmp(&b) { Ordering::Greater => Later::A, Ordering::Less => Later::B, Ordering::Equal => Later::Same }
}

fn criterion(dimension: &str, left: &str, right: &str, result: &str, reason: &str) -> ConflictCriterion {
    ConflictCriterion { dimension: dimension.to_string(), left: left.to_string(), right: right.to_string(), result: result.to_string(), reason: reason.to_string() }
}

fn evidence_keys(claim: &ConflictClaimInput) -> Vec<String> {
    let source = if !claim.independent_keys.is_empty() { &claim.independent_keys } else { &claim.evidence_refs };
    let mut out: Vec<String> = Vec::new();
    for entry in source {
        if !entry.is_empty() && !out.iter().any(|existing| existing == entry) { out.push(entry.clone()); }
    }
    out
}

struct ResolutionInput<'a> {
    rule: &'a str,
    outcome: ConflictOutcome,
    left: &'a ConflictClaimInput,
    right: &'a ConflictClaimInput,
    winner_ref: Option<&'a str>,
    loser_ref: Option<&'a str>,
    retained_refs: Option<Vec<String>>,
    closed_valid_to: Option<ConflictClosedValidTo>,
    reason: &'a str,
    criteria: Vec<ConflictCriterion>,
    residual_risk: &'a str,
    blocks_high_impact: bool,
    model_invocable_blocked: bool,
    asserted_at: Option<&'a str>,
    system_time: Option<&'a str>,
    retroactive: Option<bool>,
}

struct Built { evaluation: ConflictEvaluation }

fn make_resolution(input: ResolutionInput<'_>) -> Built {
    let winner = input.winner_ref.map(|value| value.to_string());
    let loser = input.loser_ref.map(|value| value.to_string());
    let retained = input.retained_refs.unwrap_or_else(|| match &winner {
        Some(value) => vec![value.clone()],
        None => vec![input.left.r#ref.clone(), input.right.r#ref.clone()],
    });
    let mut prior_validity = BTreeMap::new();
    for claim in [input.left, input.right] {
        prior_validity.insert(claim.r#ref.clone(), ConflictPriorValidity { valid_from: claim.valid_from.clone(), valid_to: claim.valid_to.clone() });
    }
    let resolution = ConflictResolution {
        rule: input.rule.to_string(),
        winner_ref: winner,
        loser_ref: loser,
        retained_refs: retained,
        closed_valid_to: input.closed_valid_to,
        reason: input.reason.to_string(),
        criteria: input.criteria,
        blocks_high_impact: input.blocks_high_impact,
        model_invocable_blocked: input.model_invocable_blocked,
        asserted_at: input.asserted_at.map(str::to_string),
        system_time: input.system_time.map(str::to_string),
        retroactive: input.retroactive,
        prior_validity,
    };
    let relation = match input.outcome {
        ConflictOutcome::Winner => ConflictRelation::Supersedes,
        ConflictOutcome::NoConflict => ConflictRelation::Independent,
        _ => ConflictRelation::Contradicts,
    };
    Built { evaluation: ConflictEvaluation { r#type: ConflictType::Normative, outcome: input.outcome, relation, resolution, residual_risk: input.residual_risk.to_string() } }
}

// ---- normative ----

fn normative_tier(claim: &ConflictClaimInput) -> (i32, &'static str, bool, bool) {
    let authority = authority_of(claim);
    if authority == "untrusted_observation" || authority == "prediction" {
        let label = if authority == "untrusted_observation" { "untrusted_observation" } else { "prediction" };
        return (0, label, false, false);
    }
    match authority.as_str() {
        "host_policy" => (5, "host_policy", false, false),
        "user_directive" | "user_direct" | "user_explicit" | "user_explicit_instruction" => (4, "user_directive", true, false),
        "user_preference" | "user_explicit_preference" | "user_commitment" | "recent_commitment" => (3, "user_preference", false, true),
        "project_rule" | "project" => (2, "project_rule", false, false),
        "procedural_advice" | "provisional_hint" | "provisional" | "provisional_advice" => (1, "provisional_hint", false, false),
        _ => (0, "model_inference_or_untrusted", false, false),
    }
}

fn adjudicate_normative(left: &ConflictClaimInput, right: &ConflictClaimInput) -> Built {
    let (lt, lt_label, lt_directive, lt_preference) = normative_tier(left);
    let (rt, rt_label, rt_directive, _rt_preference) = normative_tier(right);
    let mut criteria = vec![criterion("authority", lt_label, rt_label, if lt > rt { "left" } else if rt > lt { "right" } else { "equal" }, "per-type normative authority table; host policy > current user directive > recent explicit commitment > project rule > provisional hint")];
    if lt != rt {
        let left_wins = lt > rt;
        let (winner, loser) = if left_wins { (left, right) } else { (right, left) };
        let explicit_norm = lt.max(rt) >= 1;
        let rule = if explicit_norm && lt.min(rt) == 0 { "normative_model_inference_never_overrides_explicit_norm" } else { "normative_authority_table" };
        return make_resolution(ResolutionInput { rule, outcome: ConflictOutcome::Winner, left, right, winner_ref: Some(winner.r#ref.as_str()), loser_ref: Some(loser.r#ref.as_str()), retained_refs: None, closed_valid_to: None, reason: "higher normative authority class wins; the loser is retained as history (never deleted)", criteria, residual_risk: "none", blocks_high_impact: false, model_invocable_blocked: false, asserted_at: None, system_time: None, retroactive: None });
    }
    if lt_preference {
        criteria.push(criterion("recency", time_of(left).unwrap_or("unknown"), time_of(right).unwrap_or("unknown"), "incomparable", "recency does not break a parallel-preference tie"));
        return make_resolution(ResolutionInput { rule: "normative_parallel_preference_tie_retain_both", outcome: ConflictOutcome::Tie, left, right, winner_ref: None, loser_ref: None, retained_refs: None, closed_valid_to: None, reason: "equal-authority user preferences are parallel preferences: both retained and marked conflicted; newer is not silently treated as a directive", criteria, residual_risk: "parallel_preferences_retained_marked_conflict", blocks_high_impact: true, model_invocable_blocked: false, asserted_at: None, system_time: None, retroactive: None });
    }
    if lt_directive || rt_directive {
        let order = later(time_of(left), time_of(right));
        let mut newer: Option<bool> = match order { Later::A => Some(true), Later::B => Some(false), _ => None };
        if newer.is_none() && left.is_new != right.is_new { newer = Some(left.is_new == Some(true)); }
        if let Some(newer_left) = newer {
            let (winner, loser) = if newer_left { (left, right) } else { (right, left) };
            let mut enriched = criteria;
            enriched.push(criterion("recency", time_of(left).unwrap_or("unknown"), time_of(right).unwrap_or("unknown"), if newer_left { "left" } else { "right" }, "most recent explicit user directive wins within the same authority tier; history is retained"));
            return make_resolution(ResolutionInput { rule: "normative_recent_explicit_directive_wins_retain_history", outcome: ConflictOutcome::Winner, left, right, winner_ref: Some(winner.r#ref.as_str()), loser_ref: Some(loser.r#ref.as_str()), retained_refs: None, closed_valid_to: None, reason: "the more recent explicit user directive wins; the earlier directive stays in history", criteria: enriched, residual_risk: "none", blocks_high_impact: false, model_invocable_blocked: false, asserted_at: None, system_time: None, retroactive: None });
        }
    }
    make_resolution(ResolutionInput { rule: "normative_same_authority_unresolved", outcome: ConflictOutcome::Disputed, left, right, winner_ref: None, loser_ref: None, retained_refs: None, closed_valid_to: None, reason: "same-authority normative conflict with no deterministic resolution; both retained as disputed and blocked from high-impact use", criteria, residual_risk: "unresolved_conflict_high_impact_blocked", blocks_high_impact: true, model_invocable_blocked: false, asserted_at: None, system_time: None, retroactive: None })
}

// ---- factual ----

fn factual_tier(claim: &ConflictClaimInput) -> (i32, &'static str) {
    let coverage = claim.coverage.unwrap_or(1.0);
    let keys = evidence_keys(claim);
    if claim.covering_primary == Some(true) && coverage >= 1.0 { return (5, "current_primary_evidence_covering_claim"); }
    if keys.len() >= 2 { return (4, "multiple_independent_original_evidence"); }
    if keys.len() == 1 || claim.covering_primary == Some(true) { return (3, "single_original_evidence"); }
    if is_user_world_statement(claim) { return (2, "user_world_statement"); }
    (1, "model_inference")
}

fn adjudicate_factual(left: &ConflictClaimInput, right: &ConflictClaimInput) -> Built {
    let (lt, lt_label) = factual_tier(left);
    let (rt, rt_label) = factual_tier(right);
    let mut criteria = vec![criterion("evidence_class", lt_label, rt_label, if lt > rt { "left" } else if rt > lt { "right" } else { "equal" }, "per-type factual evidence table (coverage/recency/independence); a test proves only the claim it covers")];
    if lt != rt {
        let left_wins = lt > rt;
        let (winner, loser) = if left_wins { (left, right) } else { (right, left) };
        return make_resolution(ResolutionInput { rule: "factual_evidence_tier_table", outcome: ConflictOutcome::Winner, left, right, winner_ref: Some(winner.r#ref.as_str()), loser_ref: Some(loser.r#ref.as_str()), retained_refs: None, closed_valid_to: None, reason: "higher factual evidence class wins (primary evidence covering the claim > independent originals > single original > user world statement > model inference)", criteria, residual_risk: "none", blocks_high_impact: false, model_invocable_blocked: false, asserted_at: None, system_time: None, retroactive: None });
    }
    let lcov = left.coverage.or(if lt >= 3 { Some(1.0) } else { None });
    let rcov = right.coverage.or(if rt >= 3 { Some(1.0) } else { None });
    let mut decisive: Option<bool> = None;
    if let (Some(lcov), Some(rcov)) = (lcov, rcov) {
        if (lcov - rcov).abs() > f64::EPSILON { decisive = Some(lcov > rcov); }
    }
    let coverage_result = match decisive { Some(true) => "left", Some(false) => "right", None => match (lcov.is_some(), rcov.is_some()) { (true, true) if lcov == rcov => "equal", _ => "incomparable" } };
    criteria.push(criterion("coverage", &lcov.map(|value| value.to_string()).unwrap_or_else(|| "unknown".into()), &rcov.map(|value| value.to_string()).unwrap_or_else(|| "unknown".into()), coverage_result, "claim coverage only; unknown is never implicit coverage"));
    if decisive.is_none() {
        let order = later(left.occurred_at.as_deref().or(left.asserted_at.as_deref()), right.occurred_at.as_deref().or(right.asserted_at.as_deref()));
        if matches!(order, Later::A | Later::B) { decisive = Some(order == Later::A); }
        criteria.push(criterion("recency", left.occurred_at.as_deref().or(left.asserted_at.as_deref()).unwrap_or("unknown"), right.occurred_at.as_deref().or(right.asserted_at.as_deref()).unwrap_or("unknown"), match decisive { Some(true) => "left", Some(false) => "right", None if order == Later::Same => "equal", None => "incomparable" }, "more current evidence wins among the same evidence class"));
    }
    if decisive.is_none() && lt >= 3 {
        let lcount = evidence_keys(left).len();
        let rcount = evidence_keys(right).len();
        if lcount != rcount { decisive = Some(lcount > rcount); }
        criteria.push(criterion("independence", &lcount.to_string(), &rcount.to_string(), match decisive { Some(true) => "left", Some(false) => "right", None if lcount == rcount => "equal", None => "incomparable" }, "more independent original sources win among the same evidence class"));
    }
    if let Some(left_wins) = decisive {
        let (winner, loser) = if left_wins { (left, right) } else { (right, left) };
        return make_resolution(ResolutionInput { rule: "factual_same_tier_coverage_recency_independence", outcome: ConflictOutcome::Winner, left, right, winner_ref: Some(winner.r#ref.as_str()), loser_ref: Some(loser.r#ref.as_str()), retained_refs: None, closed_valid_to: None, reason: "same factual evidence class resolved by strictly better coverage, then recency, then independence", criteria, residual_risk: "none", blocks_high_impact: false, model_invocable_blocked: false, asserted_at: None, system_time: None, retroactive: None });
    }
    make_resolution(ResolutionInput { rule: "factual_unresolved_disputed_provisional_coexist", outcome: ConflictOutcome::Disputed, left, right, winner_ref: None, loser_ref: None, retained_refs: None, closed_valid_to: None, reason: "factual conflict cannot be resolved: both remain disputed/provisional, are not a certain premise and cannot drive high-impact actions; schedule verification/experiment", criteria, residual_risk: "unresolved_factual_conflict_requires_experiment", blocks_high_impact: true, model_invocable_blocked: false, asserted_at: None, system_time: None, retroactive: None })
}

// ---- procedural ----

fn untrusted_procedural(claim: &ConflictClaimInput) -> bool {
    let authority = claim.authority_class.as_deref().map(norm).unwrap_or_default();
    claim.trusted == Some(false) || matches!(authority.as_str(), "untrusted_observation" | "prediction" | "model_inference")
}

fn specificity(left: &[String], right: &[String]) -> &'static str {
    let normalize = |values: &[String]| -> Vec<String> {
        let mut out: Vec<String> = Vec::new();
        for value in values {
            let value = norm(value);
            if !value.is_empty() && !out.iter().any(|entry| entry == &value) { out.push(value); }
        }
        out
    };
    let l = normalize(left);
    let r = normalize(right);
    let lonly = l.iter().any(|entry| !r.iter().any(|candidate| candidate == entry));
    let ronly = r.iter().any(|entry| !l.iter().any(|candidate| candidate == entry));
    if lonly && !ronly { "left" } else if ronly && !lonly { "right" } else if l.len() == r.len() { "equal" } else { "incomparable" }
}

fn adjudicate_procedural(left: &ConflictClaimInput, right: &ConflictClaimInput) -> Built {
    let l_untrusted = untrusted_procedural(left);
    let r_untrusted = untrusted_procedural(right);
    let mut criteria = vec![criterion("trusted", &(!l_untrusted).to_string(), &(!r_untrusted).to_string(), if l_untrusted == r_untrusted { "equal" } else if l_untrusted { "right" } else { "left" }, "untrusted observations never enter procedural adjudication")];
    if l_untrusted != r_untrusted {
        let (winner, loser) = if l_untrusted { (right, left) } else { (left, right) };
        return make_resolution(ResolutionInput { rule: "procedural_untrusted_observation_excluded", outcome: ConflictOutcome::Winner, left, right, winner_ref: Some(winner.r#ref.as_str()), loser_ref: Some(loser.r#ref.as_str()), retained_refs: None, closed_valid_to: None, reason: "an untrusted observation cannot enter as a procedural rule; the trusted rule wins", criteria, residual_risk: "none", blocks_high_impact: false, model_invocable_blocked: false, asserted_at: None, system_time: None, retroactive: None });
    }
    if l_untrusted && r_untrusted {
        return make_resolution(ResolutionInput { rule: "procedural_no_trusted_rule", outcome: ConflictOutcome::Disputed, left, right, winner_ref: None, loser_ref: None, retained_refs: None, closed_valid_to: None, reason: "neither side is a trusted rule; both are excluded from procedural adjudication and marked conflicted", criteria, residual_risk: "procedural_rules_coexist_model_invocation_blocked", blocks_high_impact: true, model_invocable_blocked: true, asserted_at: None, system_time: None, retroactive: None });
    }
    let l_verified = left.verified == Some(true) && !left.conditions.is_empty();
    let r_verified = right.verified == Some(true) && !right.conditions.is_empty();
    criteria.push(criterion("verified_with_applicable_conditions", &l_verified.to_string(), &r_verified.to_string(), if l_verified == r_verified { "equal" } else if l_verified { "left" } else { "right" }, "a rule with applicable conditions and verified execution beats a provisional rule"));
    if l_verified != r_verified {
        let (winner, loser) = if l_verified { (left, right) } else { (right, left) };
        return make_resolution(ResolutionInput { rule: "procedural_verified_conditions_beat_provisional", outcome: ConflictOutcome::Winner, left, right, winner_ref: Some(winner.r#ref.as_str()), loser_ref: Some(loser.r#ref.as_str()), retained_refs: None, closed_valid_to: None, reason: "a verified rule with applicable conditions wins over a provisional rule", criteria, residual_risk: "none", blocks_high_impact: false, model_invocable_blocked: false, asserted_at: None, system_time: None, retroactive: None });
    }
    if l_verified && r_verified {
        let more_specific = specificity(&left.conditions, &right.conditions);
        criteria.push(criterion("condition_specificity", &left.conditions.join(" & "), &right.conditions.join(" & "), more_specific, "the narrower, more specific applicable condition wins"));
        if more_specific == "left" || more_specific == "right" {
            let (winner, loser) = if more_specific == "left" { (left, right) } else { (right, left) };
            return make_resolution(ResolutionInput { rule: "procedural_more_specific_conditions_win", outcome: ConflictOutcome::Winner, left, right, winner_ref: Some(winner.r#ref.as_str()), loser_ref: Some(loser.r#ref.as_str()), retained_refs: None, closed_valid_to: None, reason: "both rules are verified; the more specific applicable conditions win", criteria, residual_risk: "none", blocks_high_impact: false, model_invocable_blocked: false, asserted_at: None, system_time: None, retroactive: None });
        }
    }
    make_resolution(ResolutionInput { rule: "procedural_coexist_provisional_model_invocation_blocked", outcome: ConflictOutcome::Disputed, left, right, winner_ref: None, loser_ref: None, retained_refs: None, closed_valid_to: None, reason: "procedural rules cannot be ordered deterministically; coexist as provisional/disputed, modelInvocable is blocked and a discriminating experiment is scheduled", criteria, residual_risk: "procedural_rules_coexist_model_invocation_blocked", blocks_high_impact: true, model_invocable_blocked: true, asserted_at: None, system_time: None, retroactive: None })
}

// ---- temporal ----

fn adjudicate_temporal(left: &ConflictClaimInput, right: &ConflictClaimInput) -> Built {
    let same_subject = (left.subject.is_none() && right.subject.is_none()) || (left.subject.is_some() && right.subject.is_some() && norm(left.subject.as_deref().unwrap_or("")) == norm(right.subject.as_deref().unwrap_or("")));
    let same_attribute = (left.attribute.is_none() && right.attribute.is_none()) || (left.attribute.is_some() && right.attribute.is_some() && norm(left.attribute.as_deref().unwrap_or("")) == norm(right.attribute.as_deref().unwrap_or("")));
    if !same_subject || !same_attribute {
        let left_label = format!("{}|{}", left.subject.as_deref().unwrap_or(""), left.attribute.as_deref().unwrap_or(""));
        let right_label = format!("{}|{}", right.subject.as_deref().unwrap_or(""), right.attribute.as_deref().unwrap_or(""));
        return make_resolution(ResolutionInput { rule: "temporal_requires_same_subject_attribute_scope", outcome: ConflictOutcome::NoConflict, left, right, winner_ref: None, loser_ref: None, retained_refs: None, closed_valid_to: None, reason: "different subject/attribute: records are independent histories, not a conflict", criteria: vec![criterion("subject_attribute", &left_label, &right_label, "incomparable", "only the same subject/attribute/scope can be a temporal conflict")], residual_risk: "none", blocks_high_impact: false, model_invocable_blocked: false, asserted_at: None, system_time: None, retroactive: None });
    }
    let (new_claim, old_claim, new_is_left) = if left.is_new == Some(true) && right.is_new != Some(true) {
        (left, right, true)
    } else if right.is_new == Some(true) && left.is_new != Some(true) {
        (right, left, false)
    } else {
        match later(time_of(left), time_of(right)) {
            Later::A => (left, right, true),
            _ => (right, left, false),
        }
    };
    let old_start = old_claim.valid_from.as_deref().or(old_claim.asserted_at.as_deref());
    let old_end = old_claim.valid_to.as_deref();
    let new_start = new_claim.valid_from.as_deref().or(new_claim.asserted_at.as_deref()).or(new_claim.occurred_at.as_deref());
    let new_end = new_claim.valid_to.as_deref();
    let mut criteria = vec![
        criterion("validity_window", &format!("{}..{}", old_claim.valid_from.as_deref().unwrap_or("open"), old_claim.valid_to.as_deref().unwrap_or("open")), &format!("{}..{}", new_claim.valid_from.as_deref().unwrap_or("open"), new_claim.valid_to.as_deref().unwrap_or("open")), "incomparable", "validity windows use validFrom/validTo; assertedAt and systemTime are kept separately"),
        criterion("assertion_order", time_of(old_claim).unwrap_or("unknown"), time_of(new_claim).unwrap_or("unknown"), if new_is_left { "left" } else { "right" }, "newer assertion can close an older open validity window"),
    ];
    let starts_before = |a: Option<&str>, b: Option<&str>| -> bool { match (parse_time(a), parse_time(b)) { (Some(a), Some(b)) => a < b, _ => false } };
    let new_starts_before_old_start = starts_before(new_start, old_start);
    let new_ends_after_old_start = match (parse_time(new_end), parse_time(old_start)) { (Some(new_end), Some(old_start)) => new_end > old_start, _ => false };
    let retroactive_overlap = new_starts_before_old_start && match new_end {
        Some(_) => new_ends_after_old_start,
        None => match (parse_time(new_start), parse_time(old_end)) { (Some(new_start), Some(old_end)) => old_end > new_start, _ => false },
    };
    let explicit_overlap = match (parse_time(old_end), parse_time(new_start)) {
        (Some(old_end), Some(new_start)) => new_start < old_end && !match (parse_time(new_end), parse_time(old_start)) { (Some(new_end), Some(old_start)) => new_end <= old_start, _ => false },
        _ => false,
    };
    let overlap = retroactive_overlap || explicit_overlap;
    let retroactive = new_starts_before_old_start;
    let system_time = new_claim.system_time.as_deref().or(new_claim.asserted_at.as_deref());
    let asserted_at = new_claim.asserted_at.as_deref();
    if overlap {
        return make_resolution(ResolutionInput { rule: "temporal_overlapping_windows_disputed", outcome: ConflictOutcome::Disputed, left, right, winner_ref: None, loser_ref: None, retained_refs: None, closed_valid_to: None, reason: "validity windows overlap (including retroactive correction over an existing window): disputed, no unique current fact is chosen, both windows and assertedAt/systemTime are preserved", criteria, residual_risk: "temporal_window_overlap_disputed", blocks_high_impact: true, model_invocable_blocked: false, asserted_at, system_time, retroactive: Some(retroactive) });
    }
    let disjoint_earlier = match (parse_time(new_end), parse_time(old_start)) { (Some(new_end), Some(old_start)) => new_end <= old_start, _ => false };
    if disjoint_earlier {
        return make_resolution(ResolutionInput { rule: "temporal_disjoint_backdated_history", outcome: ConflictOutcome::NoConflict, left, right, winner_ref: None, loser_ref: None, retained_refs: None, closed_valid_to: None, reason: "the new observation covers an earlier disjoint validity window; the old window stays intact as history", criteria, residual_risk: "none", blocks_high_impact: false, model_invocable_blocked: false, asserted_at, system_time, retroactive: Some(retroactive) });
    }
    let close_at = new_start.or(new_claim.asserted_at.as_deref()).or(new_claim.system_time.as_deref());
    let old_already_closed = match (parse_time(old_end), parse_time(close_at)) { (Some(old_end), Some(close_at)) => old_end <= close_at, _ => false };
    let closed = if old_already_closed {
        None
    } else {
        Some(ConflictClosedValidTo { r#ref: old_claim.r#ref.clone(), from: old_claim.valid_to.clone(), to: close_at.map(str::to_string) })
    };
    let _ = &mut criteria;
    make_resolution(ResolutionInput { rule: "temporal_new_valid_observation_closes_old_validTo", outcome: ConflictOutcome::Winner, left, right, winner_ref: Some(new_claim.r#ref.as_str()), loser_ref: Some(old_claim.r#ref.as_str()), retained_refs: None, closed_valid_to: closed, reason: "the new valid observation closes the old validity window (validTo); the old version and window remain in history and assertedAt/systemTime are preserved", criteria, residual_risk: "none", blocks_high_impact: false, model_invocable_blocked: false, asserted_at, system_time, retroactive: Some(retroactive) })
}

// ---- value ----

fn adjudicate_value(left: &ConflictClaimInput, right: &ConflictClaimInput) -> Built {
    let l_priority = left.explicit_priority.filter(|value| value.is_finite());
    let r_priority = right.explicit_priority.filter(|value| value.is_finite());
    let result = match (l_priority, r_priority) {
        (None, None) => "incomparable",
        (Some(l), Some(r)) if l == r => "equal",
        (Some(l), Some(r)) if l > r => "left",
        (Some(l), Some(r)) if l < r => "right",
        (Some(_), None) => "left",
        (None, Some(_)) => "right",
        _ => "incomparable",
    };
    let criteria = vec![criterion("explicit_user_priority", &l_priority.map(|v| v.to_string()).unwrap_or_else(|| "none".into()), &r_priority.map(|v| v.to_string()).unwrap_or_else(|| "none".into()), result, "value tradeoffs use only explicit user priority; task success rate is never a vote")];
    if let (Some(l), Some(r)) = (l_priority, r_priority) {
        if l != r {
            let left_wins = l > r;
            let (winner, loser) = if left_wins { (left, right) } else { (right, left) };
            return make_resolution(ResolutionInput { rule: "value_explicit_user_priority_wins", outcome: ConflictOutcome::Winner, left, right, winner_ref: Some(winner.r#ref.as_str()), loser_ref: Some(loser.r#ref.as_str()), retained_refs: None, closed_valid_to: None, reason: "the explicit user priority decides the value tradeoff; no success-rate voting", criteria, residual_risk: "none", blocks_high_impact: false, model_invocable_blocked: false, asserted_at: None, system_time: None, retroactive: None });
        }
    }
    if l_priority.is_some() != r_priority.is_some() {
        let (winner, loser) = if l_priority.is_some() { (left, right) } else { (right, left) };
        return make_resolution(ResolutionInput { rule: "value_explicit_user_priority_beats_unprioritized", outcome: ConflictOutcome::Winner, left, right, winner_ref: Some(winner.r#ref.as_str()), loser_ref: Some(loser.r#ref.as_str()), retained_refs: None, closed_valid_to: None, reason: "an explicit user priority beats an alternative without explicit priority", criteria, residual_risk: "none", blocks_high_impact: false, model_invocable_blocked: false, asserted_at: None, system_time: None, retroactive: None });
    }
    if let (Some(l), Some(r)) = (l_priority, r_priority) {
        if l == r {
            return make_resolution(ResolutionInput { rule: "value_parallel_priority_tie_retain_both", outcome: ConflictOutcome::Tie, left, right, winner_ref: None, loser_ref: None, retained_refs: None, closed_valid_to: None, reason: "equal explicit user priorities: both alternatives are retained and marked conflicted; no recent-wins rule is applied to value tradeoffs", criteria, residual_risk: "value_priority_tie_alternatives_retained", blocks_high_impact: true, model_invocable_blocked: false, asserted_at: None, system_time: None, retroactive: None });
        }
    }
    make_resolution(ResolutionInput { rule: "value_no_explicit_priority_keep_alternatives", outcome: ConflictOutcome::Coexist, left, right, winner_ref: None, loser_ref: None, retained_refs: None, closed_valid_to: None, reason: "no explicit user priority: keep both alternatives and mark the conflict; never vote by task success rate", criteria, residual_risk: "value_no_explicit_priority_alternatives_retained", blocks_high_impact: false, model_invocable_blocked: false, asserted_at: None, system_time: None, retroactive: None })
}

/// Pure deterministic evaluation of the unique per-type table (identical input -> identical output).
pub(crate) fn evaluate_conflict(input: &ConflictAdjudicationInput) -> Result<ConflictEvaluation, DomainErrorInfo> {
    if input.claims.len() != 2 { return Err(invalid("a conflict adjudication requires exactly two claims")); }
    let left = &input.claims[0];
    let right = &input.claims[1];
    if left.r#ref == right.r#ref { return Err(invalid("conflict claim refs must be distinct")); }
    let mut built = match input.r#type {
        ConflictType::Normative => adjudicate_normative(left, right),
        ConflictType::Factual => adjudicate_factual(left, right),
        ConflictType::Procedural => adjudicate_procedural(left, right),
        ConflictType::Temporal => adjudicate_temporal(left, right),
        ConflictType::Value => adjudicate_value(left, right),
    };
    built.evaluation.r#type = input.r#type;
    Ok(built.evaluation)
}

pub(crate) fn policy_table() -> ConflictPolicyTable {
    let mut types: BTreeMap<String, ConflictPolicyEntry> = BTreeMap::new();
    let entry = |precedence: &[&str], unresolved: &str| ConflictPolicyEntry { precedence: precedence.iter().map(|value| value.to_string()).collect(), unresolved: unresolved.to_string(), linear_score: false };
    types.insert("normative".into(), entry(&["host_policy", "user_directive", "user_preference", "project_rule", "provisional_hint"], "same-authority explicit directives: most recent wins and history is retained; parallel preferences retain both and are marked conflicted; model inference never overrides an explicit norm"));
    types.insert("factual".into(), entry(&["current_primary_evidence_covering_claim", "multiple_independent_original_evidence", "single_original_evidence", "user_world_statement", "model_inference"], "both sides remain disputed/provisional and cannot drive high-impact actions; schedule verification/experiment"));
    types.insert("procedural".into(), entry(&["verified_with_applicable_conditions", "more_specific_conditions", "provisional_rule"], "coexist provisional; modelInvocable is blocked; run a discriminating experiment"));
    types.insert("temporal".into(), entry(&["new_valid_observation_closes_old_validTo", "non_overlapping_windows", "window_overlap_disputed"], "overlapping validity windows are disputed; neither is selected as the unique current fact"));
    types.insert("value".into(), entry(&["explicit_user_priority", "user_explicit_decision"], "no explicit user priority: keep alternatives; never vote by task success rate"));
    ConflictPolicyTable { policy_version: POLICY_VERSION.to_string(), types }
}

// ---------------------------------------------------------------------------
// Persistence: conflict cases and world experiments
// ---------------------------------------------------------------------------

const CASE_SELECT: &str = "SELECT id, scope_type, scope_id, task_id, type, claim_refs_json, evidence_refs_json, authority_classes_json, relation, outcome, policy_version, resolution_json, residual_risk, experiment_ref, created_by, created_at FROM conflict_cases";

fn row_to_case(row: &Row<'_>) -> rusqlite::Result<ConflictCase> {
    let scope_type: String = row.get("scope_type")?;
    let scope_id: String = row.get("scope_id")?;
    let kind: String = row.get("type")?;
    let relation: String = row.get("relation")?;
    let outcome: String = row.get("outcome")?;
    let claims: String = row.get("claim_refs_json")?;
    let evidence: String = row.get("evidence_refs_json")?;
    let authorities: String = row.get("authority_classes_json")?;
    let resolution: String = row.get("resolution_json")?;
    Ok(ConflictCase {
        id: row.get("id")?,
        scope: scope_from_row(&scope_type, &scope_id),
        task_id: row.get("task_id")?,
        r#type: parse_type(&kind),
        claim_refs: parse_string_list(&claims),
        evidence_refs: parse_string_list(&evidence),
        authority_classes: parse_string_list(&authorities),
        relation: parse_relation(&relation),
        outcome: parse_outcome(&outcome),
        policy_version: row.get("policy_version")?,
        resolution: serde_json::from_str(&resolution).unwrap_or_else(|_| ConflictResolution { rule: String::new(), winner_ref: None, loser_ref: None, retained_refs: Vec::new(), closed_valid_to: None, reason: String::new(), criteria: Vec::new(), blocks_high_impact: true, model_invocable_blocked: false, asserted_at: None, system_time: None, retroactive: None, prior_validity: BTreeMap::new() }),
        residual_risk: row.get("residual_risk")?,
        experiment_ref: row.get("experiment_ref")?,
        created_by: row.get("created_by")?,
        created_at: row.get("created_at")?,
    })
}

pub(crate) fn get_conflict(conn: &Connection, env: &WorldEnv<'_>, id: &str) -> Result<Vec<ConflictCase>, DomainErrorInfo> {
    let mut stmt = conn.prepare(&format!("{CASE_SELECT} WHERE id = ?1")).map_err(db_failure)?;
    let mut rows = stmt.query(params![id]).map_err(db_failure)?;
    let case = match rows.next().map_err(db_failure)? {
        Some(row) => row_to_case(row).map_err(db_failure)?,
        None => return Err(not_found("conflict case not found")),
    };
    if !is_visible(conn, env.ctx, &case.scope) { return Err(not_found("conflict case not found")); }
    Ok(vec![case])
}

pub(crate) fn list_conflicts(conn: &Connection, env: &WorldEnv<'_>, filter: &ConflictCaseListFilter) -> Result<Vec<ConflictCase>, DomainErrorInfo> {
    let scope_filter = resolve_list_scope(conn, filter.scope.as_ref(), env.ctx)?;
    let limit = clamp_limit(filter.limit, 100, 500);
    let mut stmt = conn.prepare(&format!("{CASE_SELECT} ORDER BY rowid DESC")).map_err(db_failure)?;
    let mut rows = stmt.query([]).map_err(db_failure)?;
    let mut out = Vec::new();
    while let Some(row) = rows.next().map_err(db_failure)? {
        let case = row_to_case(row).map_err(db_failure)?;
        if !is_visible(conn, env.ctx, &case.scope) { continue; }
        if let Some(scope) = &scope_filter { if case.scope.kind != scope.kind || case.scope.id != scope.id { continue; } }
        if let Some(kind) = filter.r#type { if case.r#type != kind { continue; } }
        if let Some(outcome) = filter.outcome { if case.outcome != outcome { continue; } }
        if let Some(task_id) = &filter.task_id { if case.task_id.as_deref() != Some(task_id.as_str()) { continue; } }
        out.push(case);
        if out.len() >= limit { break; }
    }
    Ok(out)
}

const EXPERIMENT_SELECT: &str = "SELECT id, scope_type, scope_id, task_id, hypothesis_refs_json, discriminating_test, allowed_command_id, expected_if_true, expected_if_false, budget_json, runs_used, tokens_used, status, verification_run_ids_json, result_json, created_at, updated_at FROM world_experiments";

fn row_to_experiment(row: &Row<'_>) -> rusqlite::Result<WorldExperiment> {
    let scope_type: String = row.get("scope_type")?;
    let scope_id: String = row.get("scope_id")?;
    let hypotheses: String = row.get("hypothesis_refs_json")?;
    let budget: String = row.get("budget_json")?;
    let verification: String = row.get("verification_run_ids_json")?;
    let result: Option<String> = row.get("result_json")?;
    Ok(WorldExperiment {
        id: row.get("id")?,
        scope: scope_from_row(&scope_type, &scope_id),
        task_id: row.get("task_id")?,
        hypothesis_refs: parse_string_list(&hypotheses),
        discriminating_test: row.get("discriminating_test")?,
        allowed_command_id: row.get("allowed_command_id")?,
        expected_if_true: row.get("expected_if_true")?,
        expected_if_false: row.get("expected_if_false")?,
        budget: serde_json::from_str(&budget).unwrap_or_default(),
        runs_used: row.get::<_, i64>("runs_used")? as u32,
        tokens_used: row.get::<_, Option<i64>>("tokens_used")?.map(|value| value as u64),
        status: row.get("status")?,
        verification_run_ids: parse_string_list(&verification),
        result: result.as_deref().and_then(|value| serde_json::from_str(value).ok()),
        created_at: row.get("created_at")?,
        updated_at: row.get("updated_at")?,
    })
}

fn load_experiment(conn: &Connection, id: &str) -> Result<Option<WorldExperiment>, DomainErrorInfo> {
    let mut stmt = conn.prepare(&format!("{EXPERIMENT_SELECT} WHERE id = ?1")).map_err(db_failure)?;
    let mut rows = stmt.query(params![id]).map_err(db_failure)?;
    match rows.next().map_err(db_failure)? {
        Some(row) => Ok(Some(row_to_experiment(row).map_err(db_failure)?)),
        None => Ok(None),
    }
}

pub(crate) fn get_experiment(conn: &Connection, env: &WorldEnv<'_>, id: &str) -> Result<WorldExperiment, DomainErrorInfo> {
    match load_experiment(conn, id)? {
        Some(experiment) if is_visible(conn, env.ctx, &experiment.scope) => Ok(experiment),
        _ => Err(not_found("world experiment not found")),
    }
}

fn insert_experiment(conn: &Connection, env: &mut WorldEnv<'_>, input: &WorldExperimentInput) -> Result<WorldExperiment, DomainErrorInfo> {
    let hypotheses = bounded_list(&input.hypothesis_refs, "hypothesisRefs", 64, 512)?;
    if hypotheses.is_empty() { return Err(invalid("world experiment requires at least one hypothesis ref")); }
    let test = required_text(&input.discriminating_test, "discriminatingTest", 4_000)?;
    let command = required_text(&input.allowed_command_id, "allowedCommandId", 256)?;
    let expected_true = optional_text(input.expected_if_true.as_deref(), "expectedIfTrue", 2_000)?;
    let expected_false = optional_text(input.expected_if_false.as_deref(), "expectedIfFalse", 2_000)?;
    let budget = input.budget.clone().unwrap_or_default();
    if budget.max_runs == 0 || budget.max_runs > 50 { return Err(invalid("world experiment budget maxRuns must be between 1 and 50")); }
    let budget_json = serde_json::to_string(&budget).unwrap_or_default();
    let id = env.next_id()?;
    let task_id = optional_text(input.task_id.as_deref(), "taskId", 128)?;
    conn.execute(
        "INSERT INTO world_experiments(id, scope_type, scope_id, task_id, hypothesis_refs_json, discriminating_test, allowed_command_id, expected_if_true, expected_if_false, budget_json, runs_used, tokens_used, status, verification_run_ids_json, result_json, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 0, NULL, 'planned', '[]', NULL, ?11, ?11)",
        params![id, scope_kind_str(input.scope.kind), input.scope.id, task_id, encode_string_list(&hypotheses), test, command, expected_true, expected_false, budget_json, env.now],
    ).map_err(db_failure)?;
    load_experiment(conn, &id)?.ok_or_else(|| not_found("world experiment not found"))
}

pub(crate) fn create_experiment(conn: &Connection, env: &mut WorldEnv<'_>, input: &WorldExperimentInput) -> Result<WorldExperiment, DomainErrorInfo> {
    let scope = resolve_write_scope(conn, Some(&input.scope), env.ctx)?;
    let mut normalized = input.clone();
    normalized.scope = scope;
    insert_experiment(conn, env, &normalized)
}

pub(crate) fn list_experiments(conn: &Connection, env: &WorldEnv<'_>, filter: &WorldExperimentListFilter) -> Result<Vec<WorldExperiment>, DomainErrorInfo> {
    let scope_filter = resolve_list_scope(conn, filter.scope.as_ref(), env.ctx)?;
    let limit = clamp_limit(filter.limit, 100, 500);
    let mut stmt = conn.prepare(&format!("{EXPERIMENT_SELECT} ORDER BY rowid DESC")).map_err(db_failure)?;
    let mut rows = stmt.query([]).map_err(db_failure)?;
    let mut out = Vec::new();
    while let Some(row) = rows.next().map_err(db_failure)? {
        let experiment = row_to_experiment(row).map_err(db_failure)?;
        if !is_visible(conn, env.ctx, &experiment.scope) { continue; }
        if let Some(scope) = &scope_filter { if experiment.scope.kind != scope.kind || experiment.scope.id != scope.id { continue; } }
        if let Some(status) = &filter.status { if &experiment.status != status { continue; } }
        if let Some(task_id) = &filter.task_id { if experiment.task_id.as_deref() != Some(task_id.as_str()) { continue; } }
        out.push(experiment);
        if out.len() >= limit { break; }
    }
    Ok(out)
}

fn load_claim_records(
    conn: &Connection,
    env: &WorldEnv<'_>,
    scope: &ScopeRef,
    claims: &mut [ConflictClaimInput],
) -> Result<HashMap<String, CommitmentRowData>, DomainErrorInfo> {
    let mut out: HashMap<String, CommitmentRowData> = HashMap::new();
    for claim in claims.iter_mut() {
        let reference = claim.r#ref.clone();
        let Some((_logical, row)) = resolve_claim_ref(conn, &reference)? else { continue; };
        let row_scope = scope_from_row(&row.scope_type, &row.scope_id);
        if !actor_can_read(conn, &env.ctx.actor, &row_scope) {
            // Hidden records are indistinguishable from unknown refs: no enrichment, no transition, no leak.
            continue;
        }
        if row_scope.kind != scope.kind || row_scope.id != scope.id {
            return Err(scope_invalid("conflict claims can only be adjudicated within one scope; cross-scope conflicts are never merged"));
        }
        if claim.valid_from.is_none() { claim.valid_from = row.valid_from.clone(); }
        if claim.valid_to.is_none() { claim.valid_to = row.valid_to.clone(); }
        if claim.asserted_at.is_none() { claim.asserted_at = Some(row.asserted_at.clone()); }
        if claim.authority_class.as_deref().is_none_or(|value| value.trim().is_empty()) { claim.authority_class = Some(authority_from_row(&row)); }
        out.insert(reference, row);
    }
    Ok(out)
}

/// Commitment status -> the legal `MemoryGovernance` contract value written to policy decisions.
/// `superseded` is retired and `candidate` is governance-active (its evidence tier keeps it
/// non-actionable); only the three contract enum values ever reach `policy_decisions`.
fn governance_of_status(status: &str) -> &'static str {
    match status {
        "disputed" => "disputed",
        "archived" | "superseded" | "retired" => "retired",
        _ => "active",
    }
}
/// Commitment status -> the legal `MemoryValidity` contract value (`current` | `invalidated`).
fn validity_of(status: &str) -> &'static str {
    match status {
        "superseded" | "retracted" | "archived" | "rejected" | "retired" => "invalidated",
        _ => "current",
    }
}

#[allow(clippy::too_many_arguments)]
fn apply_governance_decision(
    conn: &Connection,
    env: &mut WorldEnv<'_>,
    now: &str,
    conflict_id: &str,
    row: &CommitmentRowData,
    new_status: &'static str,
    decision_code: &'static str,
    new_valid_to: Option<&str>,
    validity_after: &'static str,
    reason: &str,
    evidence_refs: &[String],
    evaluation: &ConflictEvaluation,
    decision_seq: usize,
) -> Result<Option<Value>, DomainErrorInfo> {
    if !matches!(row.status.as_str(), "candidate" | "active" | "disputed") { return Ok(None); }
    if row.status == new_status && (new_valid_to.is_none() || row.valid_to.as_deref() == new_valid_to) {
        return Ok(None);
    }
    let scope = scope_from_row(&row.scope_type, &row.scope_id);
    if !actor_can_write(conn, &env.ctx.actor, &scope) { return Ok(None); }
    let previous_valid_to = row.valid_to.clone();
    let from_validity = validity_of(&row.status);
    let to_validity = if validity_after == "expired" { "invalidated" } else { validity_after };
    let from_governance = governance_of_status(&row.status);
    let to_governance = governance_of_status(new_status);
    if let Some(valid_to) = new_valid_to {
        conn.execute(
            "UPDATE commitments SET status = ?1, valid_to = ?2, updated_at = ?3 WHERE id = ?4",
            params![new_status, valid_to, now, &row.id],
        ).map_err(db_failure)?;
    } else {
        conn.execute(
            "UPDATE commitments SET status = ?1, updated_at = ?2 WHERE id = ?3",
            params![new_status, now, &row.id],
        ).map_err(db_failure)?;
    }
    let details = json!({
        "conflictCaseId": conflict_id,
        "conflictPolicyVersion": POLICY_VERSION,
        "adjudicationRule": evaluation.resolution.rule,
        "previousStatus": row.status,
        "previousValidTo": previous_valid_to,
        "closedValidTo": new_valid_to,
        "evidenceRefs": evidence_refs,
    });
    append_revision(conn, row, NewRevision {
        from_status: Some(&row.status), to_status: new_status, reason, actor: "policy_engine", at: now,
        policy_version: &row.policy_version, generator_version: &row.generator_version,
        policy_id: row.policy_id.as_deref(), decision_code: Some(decision_code), details: Some(&details),
    })?;
    // Decision ids are derived deterministically from the conflict case id: a tie/coexist
    // writeback needs one decision per claim and must never depend on a fixed host id budget.
    let decision_id = format!("pdec_conflict:{}:{}", conflict_id, decision_seq);
    let evidence_json = serde_json::to_string(evidence_refs).unwrap_or_else(|_| "[]".to_string());
    conn.execute(
        "INSERT INTO policy_decisions(id, decision_kind, decision_code, applied, policy_version, decided_by, logical_id, memory_version_id, from_version_id, to_version_id, from_evidence_tier, to_evidence_tier, from_governance, to_governance, from_validity, to_validity, trigger_kind, trigger_ref, evidence_refs_json, reason, pinned_protected, autonomy_scale, scope_type, scope_id, created_at) VALUES (?1, 'demotion', ?2, 1, ?3, 'policy_engine', ?4, ?4, ?4, ?4, NULL, NULL, ?5, ?6, ?7, ?8, 'conflict_adjudication', ?9, ?10, ?11, 0, NULL, ?12, ?13, ?14)",
        params![decision_id, decision_code, POLICY_VERSION, &row.id, from_governance, to_governance, from_validity, to_validity, conflict_id, evidence_json, reason, scope_kind_str(scope.kind), &scope.id, now],
    ).map_err(db_failure)?;
    Ok(Some(json!({
        "id": decision_id, "kind": "demotion", "decisionCode": decision_code, "applied": true,
        "policyVersion": POLICY_VERSION, "decidedBy": "policy_engine",
        "logicalId": &row.id, "memoryVersionId": &row.id, "fromVersionId": &row.id, "toVersionId": &row.id,
        "fromEvidenceTier": Value::Null, "toEvidenceTier": Value::Null,
        "fromGovernance": from_governance, "toGovernance": to_governance,
        "fromValidity": from_validity, "toValidity": to_validity,
        "triggerKind": "conflict_adjudication", "triggerRef": conflict_id,
        "evidenceRefs": evidence_refs, "reason": reason, "pinnedProtected": false,
        "autonomyScale": Value::Null,
        "scope": { "kind": scope_kind_str(scope.kind), "id": &scope.id },
        "createdAt": now,
    })))
}

fn apply_conflict_decisions(
    conn: &Connection,
    env: &mut WorldEnv<'_>,
    now: &str,
    conflict_id: &str,
    normalized: &ConflictAdjudicationInput,
    evaluation: &ConflictEvaluation,
    lookups: &HashMap<String, CommitmentRowData>,
    evidence_refs: &[String],
) -> Result<Vec<Value>, DomainErrorInfo> {
    let now_ms = timeutil::parse_iso(now).map(|at| at.timestamp_millis()).unwrap_or(0);
    let scope_keys = [(scope_kind_str(normalized.scope.kind).to_string(), normalized.scope.id.clone())];
    if crate::policy::control::is_paused_for_scopes(conn, "learning", &scope_keys, now_ms) {
        return Ok(Vec::new());
    }
    let mut decisions = Vec::new();
    match evaluation.outcome {
        ConflictOutcome::Winner => {
            for (index, claim) in normalized.claims.iter().enumerate() {
                if evaluation.resolution.winner_ref.as_deref() == Some(claim.r#ref.as_str()) { continue; }
                let Some(row) = lookups.get(&claim.r#ref) else { continue; };
                let (code, new_valid_to, validity_after, reason) = if evaluation.r#type == ConflictType::Temporal {
                    let close_at = evaluation.resolution.closed_valid_to.as_ref().and_then(|value| value.to.clone()).unwrap_or_else(|| now.to_string());
                    (
                        "superseded_by_new_valid_observation",
                        Some(close_at.clone()),
                        "expired",
                        format!("new valid observation closed the older validity window at {close_at}; the earlier version and window remain in history"),
                    )
                } else {
                    (
                        "superseded_by_conflict_adjudication",
                        Some(now.to_string()),
                        "invalidated",
                        format!("conflict adjudication ({}) superseded this record; validTo closed and the version remains in history", type_str(evaluation.r#type)),
                    )
                };
                if let Some(decision) = apply_governance_decision(
                    conn, env, now, conflict_id, row, "superseded", code, new_valid_to.as_deref(),
                    validity_after, &reason, evidence_refs, evaluation, index,
                )? { decisions.push(decision); }
            }
        }
        ConflictOutcome::Disputed | ConflictOutcome::Tie | ConflictOutcome::Coexist => {
            let code = match evaluation.outcome {
                ConflictOutcome::Tie => "conflict_preference_tie_retained_both_marked_conflict",
                ConflictOutcome::Coexist => "conflict_value_alternatives_retained",
                _ => "conflict_unresolved_disputed_coexist",
            };
            let reason = format!(
                "{} conflict {}: both sides are retained and marked conflicted; neither is a certain premise and high-impact use is blocked",
                type_str(evaluation.r#type), outcome_str(evaluation.outcome),
            );
            for (index, claim) in normalized.claims.iter().enumerate() {
                let Some(row) = lookups.get(&claim.r#ref) else { continue; };
                if let Some(decision) = apply_governance_decision(
                    conn, env, now, conflict_id, row, "disputed", code, None, "current", &reason, evidence_refs, evaluation, index,
                )? { decisions.push(decision); }
            }
        }
        ConflictOutcome::NoConflict => {}
    }
    Ok(decisions)
}

pub(crate) fn adjudicate_conflict(conn: &Connection, env: &mut WorldEnv<'_>, input: &ConflictAdjudicationInput) -> Result<ConflictAdjudicationResult, DomainErrorInfo> {
    let scope = resolve_write_scope(conn, Some(&input.scope), env.ctx)?;
    let mut normalized = input.clone();
    normalized.scope = scope.clone();
    for claim in &mut normalized.claims {
        let reference = claim.r#ref.trim();
        if reference.is_empty() || reference.chars().count() > 512 { return Err(invalid("conflict claim ref must be a non-empty bounded string")); }
        claim.r#ref = reference.to_string();
        let claim_text = claim.claim.trim();
        if claim_text.is_empty() { return Err(invalid("conflict claim text is required")); }
        if claim_text.chars().count() > MAX_CLAIM_TEXT { return Err(invalid("conflict claim text is too long")); }
        claim.claim = claim_text.to_string();
    }
    let lookups = load_claim_records(conn, env, &scope, &mut normalized.claims)?;
    let evaluation = evaluate_conflict(&normalized)?;
    let now = env.now.to_string();
    let claim_refs: Vec<String> = normalized.claims.iter().map(|claim| claim.r#ref.clone()).collect();
    let authority_classes: Vec<String> = normalized.claims.iter().map(|claim| claim.authority_class.clone().unwrap_or_else(|| "model_inference".to_string())).collect();
    let mut evidence_refs: Vec<String> = Vec::new();
    for reference in normalized.evidence_refs.iter().chain(normalized.claims.iter().flat_map(|claim| claim.evidence_refs.iter())) {
        if !evidence_refs.iter().any(|entry| entry == reference) { evidence_refs.push(reference.clone()); }
        if evidence_refs.len() >= 200 { break; }
    }
    let apply = normalized.apply.unwrap_or(true);
    let outcome = evaluation.outcome;
    let mut experiment: Option<WorldExperiment> = None;
    let mut experiment_ref = normalized.experiment_ref.clone();
    if apply && matches!(outcome, ConflictOutcome::Disputed | ConflictOutcome::Tie | ConflictOutcome::Coexist)
        && normalized.create_experiment != Some(false) && normalized.allowed_command_id.is_some()
    {
        let first_claim = normalized.claims.first().map(|claim| claim.claim.clone()).unwrap_or_default();
        let experiment_input = WorldExperimentInput {
            scope: scope.clone(),
            task_id: normalized.task_id.clone(),
            hypothesis_refs: claim_refs.clone(),
            discriminating_test: normalized.discriminating_test.clone().unwrap_or_else(|| "Discriminate the conflicting claims using the host-registered verification command and record which claim the result supports.".to_string()),
            allowed_command_id: normalized.allowed_command_id.clone().unwrap_or_default(),
            expected_if_true: Some(normalized.expected_if_true.clone().unwrap_or_else(|| format!("claim supported when the test passes: {}", first_claim.chars().take(300).collect::<String>()))),
            expected_if_false: Some(normalized.expected_if_false.clone().unwrap_or_else(|| format!("claim refuted when the test fails: {}", first_claim.chars().take(300).collect::<String>()))),
            budget: normalized.budget.clone(),
            signal: None,
        };
        let created = insert_experiment(conn, env, &experiment_input)?;
        experiment_ref = Some(created.id.clone());
        experiment = Some(created);
    }
    let conflict_id = env.next_id()?;
    let resolution_json = serde_json::to_string(&evaluation.resolution).unwrap_or_default();
    conn.execute(
        "INSERT INTO conflict_cases(id, scope_type, scope_id, task_id, type, claim_refs_json, evidence_refs_json, authority_classes_json, relation, outcome, policy_version, resolution_json, residual_risk, experiment_ref, created_by, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, 'policy_engine', ?15)",
        params![conflict_id, scope_kind_str(scope.kind), scope.id, normalized.task_id, type_str(evaluation.r#type), encode_string_list(&claim_refs), encode_string_list(&evidence_refs), encode_string_list(&authority_classes), relation_str(evaluation.relation), outcome_str(outcome), POLICY_VERSION, resolution_json, evaluation.residual_risk, experiment_ref, now],
    ).map_err(db_failure)?;
    let decisions = if apply {
        apply_conflict_decisions(conn, env, &now, &conflict_id, &normalized, &evaluation, &lookups, &evidence_refs)?
    } else { Vec::new() };
    let conflict_case = ConflictCase {
        id: conflict_id,
        scope,
        task_id: normalized.task_id.clone(),
        r#type: evaluation.r#type,
        claim_refs,
        evidence_refs,
        authority_classes,
        relation: evaluation.relation,
        outcome,
        policy_version: POLICY_VERSION.to_string(),
        resolution: evaluation.resolution.clone(),
        residual_risk: evaluation.residual_risk.clone(),
        experiment_ref,
        created_by: "policy_engine".to_string(),
        created_at: now,
    };
    Ok(ConflictAdjudicationResult { conflict_case, adjudication: evaluation, decisions, experiment })
}

// ---------------------------------------------------------------------------
// Claim ref aliases, stored authority and automatic temporal reconciliation
// ---------------------------------------------------------------------------

/// Resolve a conflict claim ref against the commitment store. Exact logical ids always resolve;
/// the immutable revision snapshot reference `<logicalId>@r<revision>` is accepted as an alias
/// only when that revision row exists. Unknown or foreign snapshot ids never resolve.
fn resolve_claim_ref(conn: &Connection, reference: &str) -> Result<Option<(String, CommitmentRowData)>, DomainErrorInfo> {
    if let Some(row) = load_commitment(conn, reference)? { return Ok(Some((reference.to_string(), row))); }
    if let Some((logical, revision)) = reference.rsplit_once("@r") {
        if !logical.is_empty() && !revision.is_empty() && revision.chars().all(|ch| ch.is_ascii_digit()) {
            let revision: i64 = revision.parse().unwrap_or(-1);
            if revision > 0 {
                let exists: i64 = conn.query_row(
                    "SELECT COUNT(*) FROM commitment_revisions WHERE commitment_id = ?1 AND revision = ?2",
                    params![logical, revision], |row| row.get(0),
                ).map_err(db_failure)?;
                if exists > 0 {
                    if let Some(row) = load_commitment(conn, logical)? { return Ok(Some((logical.to_string(), row))); }
                }
            }
        }
    }
    Ok(None)
}

/// Stored authority class for a commitment when a conflict claim omits it. Derived only from the
/// record's own source trust and user confirmation; never invented per request.
fn authority_from_row(row: &CommitmentRowData) -> String {
    let trust = row.source_trust.to_lowercase();
    if trust.contains("preference") { return "user_preference".to_string(); }
    if trust.contains("user") || row.user_confirmed != 0 { return "user_directive".to_string(); }
    if trust.contains("host") { return "host_policy".to_string(); }
    if trust.contains("project") { return "project_rule".to_string(); }
    if trust.contains("procedural") { return "procedural_advice".to_string(); }
    if trust.contains("tool") || trust.contains("observation") || trust.contains("verified") { return "user_world_statement".to_string(); }
    "model_inference".to_string()
}

/// Deterministic local-only claim key/value probe (ported legacy `claimKeyForContent`).
fn claim_key_for_content(content: &str) -> Option<(String, String)> {
    let folded: String = content.nfkc().collect::<String>().to_lowercase();
    let collapsed = folded.split_whitespace().collect::<Vec<_>>().join(" ");
    let trimmed = collapsed.trim().trim_end_matches(['。', '.', '!', '！', '?', '？', ';', '；', ',', '，']);
    if trimmed.is_empty() { return None; }
    for delimiter in [":", "=", "→", "->"] {
        if let Some(index) = trimmed.find(delimiter) {
            if index >= 2 {
                let key = trimmed[..index].trim().to_string();
                let value = trimmed[index + delimiter.len()..].trim().to_string();
                if key.chars().count() >= 2 && !value.is_empty() { return Some((key, value)); }
            }
        }
    }
    for copula in [" is ", " are ", " should be ", " must be ", "是", "为"] {
        if let Some(index) = trimmed.find(copula) {
            if index >= 2 {
                let key = trimmed[..index].trim().to_string();
                let value = trimmed[index + copula.len()..].trim().to_string();
                if key.chars().count() >= 2 && !value.is_empty() { return Some((key, value)); }
            }
        }
    }
    for marker in ["使用", "采用", " 用 "] {
        if let Some(index) = trimmed.find(marker) {
            let key = trimmed[..index].trim().to_string();
            let value = trimmed[index + marker.len()..].trim().to_string();
            if key.chars().count() >= 2 && key.chars().count() <= 80 && !value.is_empty() { return Some((key, value)); }
        }
    }
    Some((trimmed.to_string(), trimmed.to_string()))
}

fn evidence_tier_allows_auto(conn: &Connection, commitment_id: &str) -> Result<bool, DomainErrorInfo> {
    let tier: Option<String> = conn.query_row(
        "SELECT evidence_tier FROM promotion_policy_state WHERE commitment_id = ?1",
        [commitment_id], |row| row.get(0),
    ).optional().map_err(db_failure)?;
    // A never-laddered active commitment derives to `provisional` (derive_state).
    let tier = tier.unwrap_or_else(|| "provisional".to_string());
    Ok(matches!(tier.as_str(), "provisional" | "established"))
}

/// Automatic temporal invalidation for newly admitted factual records: a new active fact with
/// the same claim key/value shape closes older active facts with a different value in the same
/// scope. The pure temporal table decides; the policy engine writes (governance writeback, case
/// row, revision audit, policy decision). Fail-open per candidate: one rejected reconciliation
/// never blocks admission and never leaves partial writes (savepoint rollback).
pub(crate) fn auto_adjudicate_new_record(conn: &mut Connection, record_id: &str, ctx: &CallCtx, runtime: &CallRuntime, admitted_at: &str) -> Result<(), DomainErrorInfo> {
    let _ = runtime;
    let now = admitted_at.to_string();
    let mut tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate).map_err(db_failure)?;
    let Some(new_row) = load_commitment(&tx, record_id)? else { return Ok(()); };
    let scope = scope_from_row(&new_row.scope_type, &new_row.scope_id);
    if !is_visible(&tx, ctx, &scope) { return Ok(()); }
    if new_row.status != "active" || new_row.kind != "fact" || new_row.valid_to.is_some() { return Ok(()); }
    if !evidence_tier_allows_auto(&tx, record_id)? { return Ok(()); }
    let Some((key, value)) = claim_key_for_content(&new_row.content) else { return Ok(()); };
    let candidate_ids: Vec<String> = {
        let mut statement = tx.prepare("SELECT id FROM commitments WHERE scope_type = ?1 AND scope_id = ?2 AND id <> ?3 AND kind = 'fact' AND status = 'active' ORDER BY recorded_at ASC, id ASC").map_err(db_failure)?;
        let rows = statement.query_map(params![scope_kind_str(scope.kind), scope.id, record_id], |row| row.get::<_, String>(0)).map_err(db_failure)?;
        let mut ids = Vec::new();
        for entry in rows { ids.push(entry.map_err(db_failure)?); }
        ids
    };
    let mut changed = false;
    for old_id in candidate_ids {
        let Some(old) = load_commitment(&tx, &old_id)? else { continue; };
        // Confirm's deterministic same-scope conflict handling may have already closed this row's
        // validTo at the admission instant. That closure is the admission's own write, not an
        // earlier validity window: temporal reconciliation replaces it with the observation time.
        let closed_by_admission = old.valid_to.as_deref() == Some(admitted_at);
        if (old.valid_to.is_some() && !closed_by_admission) || !evidence_tier_allows_auto(&tx, &old_id)? { continue; }
        let Some((old_key, old_value)) = claim_key_for_content(&old.content) else { continue; };
        if old_key != key || old_value == value { continue; }
        let input = ConflictAdjudicationInput {
            r#type: ConflictType::Temporal, scope: scope.clone(), task_id: None,
            claims: vec![
                ConflictClaimInput {
                    r#ref: old.id.clone(), claim: old.content.clone(), authority_class: Some(authority_from_row(&old)), is_new: Some(false),
                    subject: Some(key.clone()), attribute: Some("claim_value".to_string()), asserted_at: Some(old.asserted_at.clone()),
                    valid_from: old.valid_from.clone(), valid_to: if closed_by_admission { None } else { old.valid_to.clone() }, ..Default::default()
                },
                ConflictClaimInput {
                    r#ref: new_row.id.clone(), claim: new_row.content.clone(), authority_class: Some(authority_from_row(&new_row)), is_new: Some(true),
                    subject: Some(key.clone()), attribute: Some("claim_value".to_string()), asserted_at: Some(new_row.asserted_at.clone()),
                    valid_from: new_row.valid_from.clone(), valid_to: new_row.valid_to.clone(), ..Default::default()
                },
            ],
            relation: None, evidence_refs: Vec::new(), experiment_ref: None, create_experiment: Some(false), allowed_command_id: None,
            discriminating_test: None, expected_if_true: None, expected_if_false: None, budget: None, apply: Some(true),
        };
        let sp = tx.savepoint().map_err(db_failure)?;
        if closed_by_admission {
            // Re-open the admission-time closure inside the savepoint so the temporal table sees
            // the pre-admission window; the adjudicated writeback (or savepoint rollback) owns it.
            sp.execute("UPDATE commitments SET valid_to = NULL WHERE id = ?1", params![old_id]).map_err(db_failure)?;
        }
        // Automatic reconciliation runs inside the admission flow, which carries no host id
        // budget: the conflict case id is derived deterministically from the pair instead.
        let conflict_id = format!("conf_{}", crate::safety::hash_text(&format!("auto_temporal|{}|{}", old_id, record_id)).chars().take(24).collect::<String>());
        let mut auto_ids = CallRuntime { ids: Some(vec![conflict_id]), ..Default::default() }.ids();
        let mut env = WorldEnv { ctx, now: &now, ids: &mut auto_ids };
        match adjudicate_conflict(&sp, &mut env, &input) {
            Ok(_) => { sp.commit().map_err(db_failure)?; changed = true; }
            Err(_) => { /* savepoint drops and rolls back this candidate only */ }
        }
    }
    if changed { tx.commit().map_err(db_failure)?; } else { let _ = tx.rollback(); }
    Ok(())
}


// ---------------------------------------------------------------------------
// World experiment execution (host VerificationCommands port only; Rust never spawns)
// ---------------------------------------------------------------------------

/// Prepared attempt: either an executable verification request bound to the experiment's
/// scope root or an immediate non-executed result (budget exhausted / terminal / missing root).
pub(crate) struct PreparedExperimentRun {
    pub(crate) id: String,
    pub(crate) prepared: Option<crate::verification::PreparedVerification>,
    pub(crate) immediate: Option<WorldExperimentRunResult>,
}

fn immediate_experiment_result(experiment: WorldExperiment, reason: &str, outcome_class: TaskOutcomeClass) -> WorldExperimentRunResult {
    WorldExperimentRunResult { experiment, executed: false, reason: Some(reason.to_string()), outcome_class, run_id: None, passed: None, verification_evidence: Vec::new() }
}

/// Phase one: validate visibility, budget and terminal state, then resolve the host-registered
/// command template and prepare the verification run against the experiment scope root.
pub(crate) fn prepare_experiment_run(conn: &mut Connection, id: &str, input: &WorldExperimentRunInput, ctx: &CallCtx, runtime: CallRuntime, now: &str) -> Result<PreparedExperimentRun, DomainErrorInfo> {
    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate).map_err(db_failure)?;
    let result = prepare_experiment_run_inner(&tx, id, input, ctx, &runtime, now)?;
    tx.commit().map_err(db_failure)?;
    Ok(result)
}

fn prepare_experiment_run_inner(conn: &Connection, id: &str, input: &WorldExperimentRunInput, ctx: &CallCtx, runtime: &CallRuntime, now: &str) -> Result<PreparedExperimentRun, DomainErrorInfo> {
    if id.trim().is_empty() { return Err(invalid("experiment id is required")); }
    let mut ids = runtime.clone().ids();
    let experiment = match load_experiment(conn, id)? {
        Some(experiment) if is_visible(conn, ctx, &experiment.scope) => experiment,
        _ => return Err(not_found("world experiment not found")),
    };
    if experiment.runs_used >= experiment.budget.max_runs {
        conn.execute(
            "UPDATE world_experiments SET status = 'budget_exhausted', updated_at = ?1 WHERE id = ?2 AND runs_used >= ?3",
            params![now, experiment.id, experiment.budget.max_runs as i64],
        ).map_err(db_failure)?;
        let fresh = load_experiment(conn, &experiment.id)?.ok_or_else(|| not_found("world experiment not found"))?;
        return Ok(PreparedExperimentRun { id: experiment.id.clone(), prepared: None, immediate: Some(immediate_experiment_result(fresh, "experiment_budget_exhausted", TaskOutcomeClass::CompletedUnverified)) });
    }
    if matches!(experiment.status.as_str(), "completed" | "failed" | "cancelled") {
        return Ok(PreparedExperimentRun { id: experiment.id.clone(), prepared: None, immediate: Some(immediate_experiment_result(experiment, "experiment_already_terminal", TaskOutcomeClass::CompletedUnverified)) });
    }
    let Some(template) = input.commands.iter().find(|entry| entry.command_id == experiment.allowed_command_id).cloned() else {
        return Err(invalid("allowedCommandId is not a host-registered verification command template"));
    };
    let cwd = match template.cwd.as_deref().map(str::trim).filter(|value| !value.is_empty()) {
        Some(cwd) => cwd.to_string(),
        None => {
            let root: Option<String> = conn.query_row(
                "SELECT root_dir FROM verification_scope_roots WHERE scope_type = ?1 AND scope_id = ?2",
                params![scope_kind_str(experiment.scope.kind), experiment.scope.id], |row| row.get(0),
            ).optional().map_err(db_failure)?;
            match root {
                Some(root) => root,
                None => return Ok(PreparedExperimentRun { id: experiment.id.clone(), prepared: None, immediate: Some(immediate_experiment_result(experiment, "verification_scope_root_missing", TaskOutcomeClass::CompletedUnverified)) }),
            }
        }
    };
    let template_timeout = template.timeout_ms.unwrap_or(120_000);
    let timeout_ms = match experiment.budget.max_duration_ms {
        Some(0) => return Err(invalid("experiment budget maxDurationMs must be a positive number")),
        Some(duration) => template_timeout.min(duration),
        None => template_timeout,
    };
    let run_input = dsh_copilot_contracts::memory_verification::VerificationRunInput {
        contract_id: None, command: template, cwd: Some(cwd), timeout_ms: Some(timeout_ms), output_cap: None,
        task_id: experiment.task_id.clone(), outcome_ref: None,
    };
    let prepared = crate::verification::prepare_verification(conn, run_input, ctx, now, &mut ids)?;
    if prepared.scope.kind != experiment.scope.kind || prepared.scope.id != experiment.scope.id {
        return Err(scope_invalid("experiment command cwd must stay inside the experiment scope root"));
    }
    Ok(PreparedExperimentRun { id: experiment.id.clone(), prepared: Some(prepared), immediate: None })
}

/// Phase two: in one IMMEDIATE transaction record the verification run (which also settles
/// matching predictions and persists automatic reflections), update the experiment budget/
/// result, and write hard promotion evidence for the experiment's current hypothesis commitments.
pub(crate) fn record_experiment_run(conn: &mut Connection, prepared: PreparedExperimentRun, outcome: crate::verification::VerificationOutcome, ctx: &CallCtx, runtime: CallRuntime, now: &str) -> Result<WorldExperimentRunResult, DomainErrorInfo> {
    let lease_id = prepared.prepared.as_ref().map(|verification| verification.lease_id.clone());
    let result = record_experiment_run_inner(conn, prepared, outcome, ctx, runtime, now);
    if result.is_err() {
        // The verification lease is released inside the experiment transaction; a rolled-back
        // experiment run must still free the template's concurrency slot.
        if let Some(lease_id) = lease_id.as_deref() { let _ = crate::verification::release_lease(conn, lease_id); }
    }
    result
}

fn record_experiment_run_inner(conn: &mut Connection, prepared: PreparedExperimentRun, outcome: crate::verification::VerificationOutcome, ctx: &CallCtx, runtime: CallRuntime, now: &str) -> Result<WorldExperimentRunResult, DomainErrorInfo> {
    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate).map_err(db_failure)?;
    let experiment = match load_experiment(&tx, &prepared.id)? {
        Some(experiment) if is_visible(&tx, ctx, &experiment.scope) => experiment,
        _ => return Err(not_found("world experiment not found")),
    };
    let Some(prepared_verification) = prepared.prepared else {
        return prepared.immediate.ok_or_else(|| error(DomainErrorCode::Internal, "experiment run was not prepared"));
    };
    let mut ids = runtime.clone().ids();
    let verification = crate::verification::record_verification_outcome_within_tx(&tx, prepared_verification, outcome, now, &mut ids, ctx)?;
    let Some(run) = verification.run.clone() else {
        let reason = verification.reason.clone().unwrap_or_else(|| "verification_path_disabled".to_string());
        let outcome_class_json = serde_json::to_value(verification.outcome_class).unwrap_or(Value::Null);
        let result_record = json!({ "executed": false, "reason": reason, "outcomeClass": outcome_class_json });
        tx.execute("UPDATE world_experiments SET result_json = ?1, updated_at = ?2 WHERE id = ?3", params![result_record.to_string(), now, experiment.id]).map_err(db_failure)?;
        let fresh = load_experiment(&tx, &experiment.id)?.ok_or_else(|| not_found("world experiment not found"))?;
        tx.commit().map_err(db_failure)?;
        return Ok(WorldExperimentRunResult { experiment: fresh, executed: false, reason: Some(reason), outcome_class: verification.outcome_class, run_id: None, passed: None, verification_evidence: Vec::new() });
    };
    let executed = verification.executed;
    let outcome_class = verification.outcome_class;
    let passed = run.passed;
    let run_id = run.id.clone();
    let mut run_ids = experiment.verification_run_ids.clone();
    run_ids.push(run_id.clone());
    let asserts = match passed { Some(true) => Value::Bool(true), Some(false) => Value::Bool(false), None => Value::Null };
    let outcome_class_json = serde_json::to_value(outcome_class).unwrap_or(Value::Null);
    let result_record = json!({
        "runId": run_id, "outcomeClass": outcome_class_json, "passed": passed, "exitCode": run.exit_code,
        "workspaceFingerprint": run.workspace_fingerprint, "commit": run.commit, "outputHash": run.output_hash,
        "expectedIfTrue": experiment.expected_if_true, "expectedIfFalse": experiment.expected_if_false,
        "assertsHypothesis": asserts,
    });
    let status = match outcome_class { TaskOutcomeClass::Timeout | TaskOutcomeClass::Cancelled | TaskOutcomeClass::Failed => "failed", _ => "completed" };
    tx.execute(
        "UPDATE world_experiments SET runs_used = runs_used + 1, verification_run_ids_json = ?1, result_json = ?2, status = ?3, updated_at = ?4 WHERE id = ?5",
        params![encode_string_list(&run_ids), result_record.to_string(), status, now, experiment.id],
    ).map_err(db_failure)?;
    let mut verification_evidence = Vec::new();
    if let (Some(observed), _) = (passed, ()) {
        let now_dt = timeutil::parse_iso(now).ok_or_else(|| invalid("now must be an ISO timestamp"))?;
        let kind = if observed { PromotionEvidenceKind::VerificationPass } else { PromotionEvidenceKind::VerificationFailure };
        for reference in &experiment.hypothesis_refs {
            let logical = reference.split_once('@').map(|(id, _)| id).unwrap_or(reference.as_str());
            let Some(row) = crate::governance::store::load_commitment(&tx, logical)? else { continue; };
            let row_scope = scope_from_row(&row.scope_type, &row.scope_id);
            if row_scope.kind != experiment.scope.kind || row_scope.id != experiment.scope.id { continue; }
            if row.superseded_by_id.is_some() { continue; }
            if !actor_can_write(&tx, &ctx.actor, &row_scope) { continue; }
            let evidence = crate::promotion::record_experiment_evidence_in_tx(&tx, &mut ids, PromotionEvidenceInput {
                memory_version_id: logical.to_string(),
                kind,
                independence_key: format!("world_experiment:{}", experiment.id),
                coverage_path: Some(format!("world_experiment:{}:{}", experiment.id, experiment.allowed_command_id)),
                hard_verified: Some(true), soft: None, judge_only: None, inferred_criteria: None,
                source_ref: Some(run_id.clone()), outcome_ref: None, task_id: experiment.task_id.clone(),
                note: Some(format!("world experiment {} discriminating test result", experiment.id)),
            }, ctx, now_dt, now)?;
            verification_evidence.push(evidence);
        }
    }
    let fresh = load_experiment(&tx, &experiment.id)?.ok_or_else(|| not_found("world experiment not found"))?;
    tx.commit().map_err(db_failure)?;
    Ok(WorldExperimentRunResult { experiment: fresh, executed, reason: verification.reason, outcome_class, run_id: Some(run_id), passed, verification_evidence })
}
