//! Promotion policy, autonomy budget and clarification-gate domain core (C-01 round 3).
//!
//! Rust owns the evidence ladder, the immutable policy-decision audit, the frozen R0 autonomy
//! budget state machine, the optional clarification gate and the legacy audit. The ledger record
//! model is the Rust commitment; the policy state (evidenceTier / governance / validity) is kept
//! beside it in promotion_policy_state and every applied transition appends one immutable
//! commitment revision linked to its policy decision.

use crate::error::{self, error, forbidden, invalid};
use crate::governance::store::{append_revision, load_commitment, record_with_rev, NewRevision};
use crate::recall::CommitmentRowData;
use crate::runtime::{CallRuntime, IdBag, JobControl};
use crate::safety::hash_text;
use crate::scopes::{actor_can_read, actor_can_write, parse_scope_kind, scope_kind_str, validate_scope};
use crate::timeutil;
use chrono::{Duration as ChronoDuration, Utc};
use dsh_copilot_contracts::core::{CallCtx, ScopeRef};
use dsh_copilot_contracts::error::{DomainErrorCode, DomainErrorInfo};
use dsh_copilot_contracts::memory_promotion::*;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::json;
use std::collections::{BTreeMap, HashMap};

const MAX_REF_CHARS: usize = 512;
const NEGATIVE_KINDS: [PromotionEvidenceKind; 4] = [
    PromotionEvidenceKind::VerificationFailure,
    PromotionEvidenceKind::Counterexample,
    PromotionEvidenceKind::NegativeEvidence,
    PromotionEvidenceKind::UserCorrection,
];

fn db_read(err: &rusqlite::Error) -> DomainErrorInfo {
    error::sqlite_failure(err, DomainErrorCode::MemoryLedgerUnavailable, "promotion ledger read failed")
}
fn db_write(err: &rusqlite::Error) -> DomainErrorInfo {
    error::sqlite_failure(err, DomainErrorCode::MemoryLedgerWriteFailed, "promotion ledger write failed")
}

fn bounded(value: &str, field: &str) -> Result<String, DomainErrorInfo> {
    let trimmed = value.trim();
    if trimmed.is_empty() || trimmed.chars().count() > MAX_REF_CHARS {
        return Err(invalid(&format!("{field} must be a non-empty bounded string")));
    }
    Ok(trimmed.to_string())
}

fn optional_bounded(value: Option<&str>, field: &str) -> Result<Option<String>, DomainErrorInfo> {
    match value {
        None => Ok(None),
        Some(text) => {
            let trimmed = text.trim();
            if trimmed.is_empty() {
                return Ok(None);
            }
            if trimmed.chars().count() > MAX_REF_CHARS {
                return Err(invalid(&format!("{field} exceeds the bounded length")));
            }
            Ok(Some(trimmed.to_string()))
        }
    }
}

fn evidence_kind_str(kind: PromotionEvidenceKind) -> &'static str {
    match kind {
        PromotionEvidenceKind::VerificationPass => "verification_pass",
        PromotionEvidenceKind::VerificationFailure => "verification_failure",
        PromotionEvidenceKind::Counterexample => "counterexample",
        PromotionEvidenceKind::ReuseSuccess => "reuse_success",
        PromotionEvidenceKind::IndependentEvidence => "independent_evidence",
        PromotionEvidenceKind::NegativeEvidence => "negative_evidence",
        PromotionEvidenceKind::UserCorrection => "user_correction",
        PromotionEvidenceKind::LegacyActivation => "legacy_activation",
    }
}

fn parse_evidence_kind(value: &str) -> PromotionEvidenceKind {
    match value {
        "verification_pass" => PromotionEvidenceKind::VerificationPass,
        "verification_failure" => PromotionEvidenceKind::VerificationFailure,
        "counterexample" => PromotionEvidenceKind::Counterexample,
        "reuse_success" => PromotionEvidenceKind::ReuseSuccess,
        "independent_evidence" => PromotionEvidenceKind::IndependentEvidence,
        "negative_evidence" => PromotionEvidenceKind::NegativeEvidence,
        "user_correction" => PromotionEvidenceKind::UserCorrection,
        "legacy_activation" => PromotionEvidenceKind::LegacyActivation,
        _ => PromotionEvidenceKind::IndependentEvidence,
    }
}

fn decision_kind_str(kind: PolicyDecisionKind) -> &'static str {
    match kind {
        PolicyDecisionKind::Promotion => "promotion",
        PolicyDecisionKind::Demotion => "demotion",
        PolicyDecisionKind::Protected => "protected",
        PolicyDecisionKind::Denied => "denied",
        PolicyDecisionKind::WeakUpdate => "weak_update",
        PolicyDecisionKind::NoChange => "no_change",
        PolicyDecisionKind::ClarificationGate => "clarification_gate",
        PolicyDecisionKind::LegacyMigration => "legacy_migration",
        PolicyDecisionKind::Correction => "correction",
        PolicyDecisionKind::Retraction => "retraction",
        PolicyDecisionKind::AutonomyBudget => "autonomy_budget",
    }
}

fn parse_decision_kind(value: &str) -> PolicyDecisionKind {
    match value {
        "promotion" => PolicyDecisionKind::Promotion,
        "demotion" => PolicyDecisionKind::Demotion,
        "protected" => PolicyDecisionKind::Protected,
        "denied" => PolicyDecisionKind::Denied,
        "weak_update" => PolicyDecisionKind::WeakUpdate,
        "no_change" => PolicyDecisionKind::NoChange,
        "clarification_gate" => PolicyDecisionKind::ClarificationGate,
        "legacy_migration" => PolicyDecisionKind::LegacyMigration,
        "correction" => PolicyDecisionKind::Correction,
        "retraction" => PolicyDecisionKind::Retraction,
        "autonomy_budget" => PolicyDecisionKind::AutonomyBudget,
        _ => PolicyDecisionKind::NoChange,
    }
}

fn tier_str(tier: MemoryEvidenceTier) -> &'static str {
    match tier {
        MemoryEvidenceTier::Candidate => "candidate",
        MemoryEvidenceTier::Provisional => "provisional",
        MemoryEvidenceTier::Established => "established",
    }
}
fn parse_tier(value: &str) -> MemoryEvidenceTier {
    match value {
        "provisional" => MemoryEvidenceTier::Provisional,
        "established" => MemoryEvidenceTier::Established,
        _ => MemoryEvidenceTier::Candidate,
    }
}
fn governance_str(value: MemoryGovernance) -> &'static str {
    match value {
        MemoryGovernance::Active => "active",
        MemoryGovernance::Disputed => "disputed",
        MemoryGovernance::Retired => "retired",
    }
}
fn parse_governance(value: &str) -> MemoryGovernance {
    match value {
        "disputed" => MemoryGovernance::Disputed,
        "retired" => MemoryGovernance::Retired,
        _ => MemoryGovernance::Active,
    }
}
fn validity_str(value: MemoryValidity) -> &'static str {
    match value {
        MemoryValidity::Current => "current",
        MemoryValidity::Invalidated => "invalidated",
    }
}
fn parse_validity(value: &str) -> MemoryValidity {
    match value {
        "invalidated" => MemoryValidity::Invalidated,
        _ => MemoryValidity::Current,
    }
}
fn tier_rank(tier: MemoryEvidenceTier) -> u8 {
    match tier {
        MemoryEvidenceTier::Candidate => 0,
        MemoryEvidenceTier::Provisional => 1,
        MemoryEvidenceTier::Established => 2,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct PolicyStateRow {
    evidence_tier: MemoryEvidenceTier,
    governance: MemoryGovernance,
    validity: MemoryValidity,
    pinned: bool,
}

#[derive(Debug, Clone)]
struct CommitmentInfo {
    id: String,
    status: String,
    scope: ScopeRef,
    superseded_by: Option<String>,
}

fn load_commitment_info(conn: &Connection, id: &str) -> Result<Option<CommitmentInfo>, DomainErrorInfo> {
    conn.query_row(
        "SELECT id, status, scope_type, scope_id, superseded_by_id FROM commitments WHERE id = ?1",
        [id],
        |row| {
            Ok(CommitmentInfo {
                id: row.get(0)?,
                status: row.get(1)?,
                scope: ScopeRef { kind: parse_scope_kind(&row.get::<_, String>(2)?), id: row.get(3)? },
                superseded_by: row.get(4)?,
            })
        },
    )
    .optional()
    .map_err(|err| db_read(&err))
}

/// Result of resolving a caller-supplied memory version reference.
enum VersionRefResolution {
    /// No commitment (or no revision) exists for the reference.
    Missing,
    /// The referenced revision exists but is not the latest one.
    Stale(String),
    /// The reference names the latest revision; carries the canonical commitment id.
    Current(String),
}

/// Policy decisions expose version refs as `<commitmentId>@r<revision>`. Inputs accept that
/// form alongside the bare commitment id; a revision suffix must name a real revision of the
/// commitment and is only current while it is the latest stored revision.
fn resolve_version_ref(conn: &Connection, raw: &str) -> Result<VersionRefResolution, DomainErrorInfo> {
    let parsed = match raw.rsplit_once("@r") {
        Some((id, revision))
            if !id.trim().is_empty() && !revision.is_empty() && revision.chars().all(|ch| ch.is_ascii_digit()) =>
        {
            revision.parse::<u32>().ok().filter(|value| *value > 0).map(|revision| (id, revision))
        }
        _ => None,
    };
    match parsed {
        None => Ok(match load_commitment_info(conn, raw)? {
            Some(info) => VersionRefResolution::Current(info.id),
            None => VersionRefResolution::Missing,
        }),
        Some((id, revision)) => {
            let Some(info) = load_commitment_info(conn, id)? else { return Ok(VersionRefResolution::Missing); };
            let exists: i64 = conn
                .query_row(
                    "SELECT COUNT(1) FROM commitment_revisions WHERE commitment_id = ?1 AND revision = ?2",
                    params![info.id, revision],
                    |row| row.get(0),
                )
                .map_err(|err| db_read(&err))?;
            if exists == 0 {
                return Ok(VersionRefResolution::Missing);
            }
            let latest = crate::governance::store::latest_rev(conn, &info.id)?;
            if revision != latest {
                return Ok(VersionRefResolution::Stale(info.id));
            }
            Ok(VersionRefResolution::Current(info.id))
        }
    }
}

/// Filters compare against the stored canonical (bare) commitment id.
fn strip_version_ref(raw: &str) -> &str {
    match raw.rsplit_once("@r") {
        Some((id, revision))
            if !id.trim().is_empty() && !revision.is_empty() && revision.chars().all(|ch| ch.is_ascii_digit()) =>
        {
            id
        }
        _ => raw,
    }
}

/// Initial ladder state for a commitment that has never passed through the policy engine.
fn derive_state(status: &str) -> PolicyStateRow {
    match status {
        "candidate" => PolicyStateRow { evidence_tier: MemoryEvidenceTier::Candidate, governance: MemoryGovernance::Active, validity: MemoryValidity::Current, pinned: false },
        "disputed" => PolicyStateRow { evidence_tier: MemoryEvidenceTier::Provisional, governance: MemoryGovernance::Disputed, validity: MemoryValidity::Current, pinned: false },
        "active" => PolicyStateRow { evidence_tier: MemoryEvidenceTier::Provisional, governance: MemoryGovernance::Active, validity: MemoryValidity::Current, pinned: false },
        "archived" | "superseded" => PolicyStateRow { evidence_tier: MemoryEvidenceTier::Provisional, governance: MemoryGovernance::Retired, validity: MemoryValidity::Invalidated, pinned: false },
        "retracted" | "rejected" => PolicyStateRow { evidence_tier: MemoryEvidenceTier::Provisional, governance: MemoryGovernance::Active, validity: MemoryValidity::Invalidated, pinned: false },
        _ => PolicyStateRow { evidence_tier: MemoryEvidenceTier::Candidate, governance: MemoryGovernance::Active, validity: MemoryValidity::Current, pinned: false },
    }
}

fn read_state_row(conn: &Connection, info: &CommitmentInfo) -> Result<PolicyStateRow, DomainErrorInfo> {
    let row: Option<(String, String, String, i64)> = conn
        .query_row(
            "SELECT evidence_tier, governance, validity, pinned FROM promotion_policy_state WHERE commitment_id = ?1",
            [&info.id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .optional()
        .map_err(|err| db_read(&err))?;
    Ok(match row {
        Some((tier, governance, validity, pinned)) => PolicyStateRow {
            evidence_tier: parse_tier(&tier),
            governance: parse_governance(&governance),
            validity: parse_validity(&validity),
            pinned: pinned != 0,
        },
        None => derive_state(&info.status),
    })
}

fn write_state_row(conn: &Connection, commitment_id: &str, revision: u32, state: PolicyStateRow, now: &str) -> Result<(), DomainErrorInfo> {
    conn.execute(
        "INSERT INTO promotion_policy_state(commitment_id, revision, evidence_tier, governance, validity, pinned, policy_version, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8) ON CONFLICT(commitment_id) DO UPDATE SET revision = excluded.revision, evidence_tier = excluded.evidence_tier, governance = excluded.governance, validity = excluded.validity, pinned = excluded.pinned, policy_version = excluded.policy_version, updated_at = excluded.updated_at",
        params![commitment_id, revision, tier_str(state.evidence_tier), governance_str(state.governance), validity_str(state.validity), if state.pinned { 1 } else { 0 }, PROMOTION_POLICY_VERSION, now],
    )
    .map_err(|err| db_write(&err))?;
    Ok(())
}

fn evidence_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<PromotionEvidenceRecord> {
    let kind: String = row.get(3)?;
    let scope_kind: String = row.get(14)?;
    let scope_id: String = row.get(15)?;
    Ok(PromotionEvidenceRecord {
        id: row.get(0)?,
        memory_version_id: row.get(1)?,
        logical_id: row.get(2)?,
        kind: parse_evidence_kind(&kind),
        independence_key: row.get(4)?,
        coverage_path: row.get(5)?,
        hard_verified: row.get::<_, i64>(6)? != 0,
        soft: row.get::<_, i64>(7)? != 0,
        judge_only: row.get::<_, i64>(8)? != 0,
        inferred_criteria: row.get::<_, i64>(9)? != 0,
        source_ref: row.get(10)?,
        outcome_ref: row.get(11)?,
        task_id: row.get(12)?,
        note: row.get(13)?,
        scope: ScopeRef { kind: parse_scope_kind(&scope_kind), id: scope_id },
        created_at: row.get(16)?,
    })
}

const EVIDENCE_COLUMNS: &str = "id, memory_version_id, logical_id, evidence_kind, independence_key, coverage_path, hard_verified, soft, judge_only, inferred_criteria, source_ref, outcome_ref, task_id, note, scope_type, scope_id, created_at";

fn evidence_by_id(conn: &Connection, id: &str) -> Result<Option<PromotionEvidenceRecord>, DomainErrorInfo> {
    conn.query_row(
        &format!("SELECT {EVIDENCE_COLUMNS} FROM promotion_evidence WHERE id = ?1"),
        [id],
        evidence_from_row,
    )
    .optional()
    .map_err(|err| db_read(&err))
}

fn decision_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<PolicyDecision> {
    let kind: String = row.get(1)?;
    let from_tier: Option<String> = row.get(7)?;
    let to_tier: Option<String> = row.get(8)?;
    let from_gov: Option<String> = row.get(9)?;
    let to_gov: Option<String> = row.get(10)?;
    let from_val: Option<String> = row.get(11)?;
    let to_val: Option<String> = row.get(12)?;
    let refs_json: String = row.get(15)?;
    let scope_type: Option<String> = row.get(21)?;
    let scope_id: Option<String> = row.get(22)?;
    let evidence_refs: Vec<String> = serde_json::from_str(&refs_json).unwrap_or_default();
    Ok(PolicyDecision {
        id: row.get(0)?,
        kind: parse_decision_kind(&kind),
        decision_code: row.get(2)?,
        applied: row.get::<_, i64>(3)? != 0,
        policy_version: row.get(4)?,
        decided_by: row.get(5)?,
        logical_id: row.get(6)?,
        from_version_id: row.get(13)?,
        to_version_id: row.get(14)?,
        from_evidence_tier: from_tier.as_deref().map(parse_tier),
        to_evidence_tier: to_tier.as_deref().map(parse_tier),
        from_governance: from_gov.as_deref().map(parse_governance),
        to_governance: to_gov.as_deref().map(parse_governance),
        from_validity: from_val.as_deref().map(parse_validity),
        to_validity: to_val.as_deref().map(parse_validity),
        trigger_kind: row.get(16)?,
        trigger_ref: row.get(17)?,
        evidence_refs,
        reason: row.get(18)?,
        pinned_protected: row.get::<_, i64>(19)? != 0,
        autonomy_scale: row.get(20)?,
        memory_version_id: row.get(23)?,
        scope: match (scope_type, scope_id) {
            (Some(kind), Some(id)) => Some(ScopeRef { kind: parse_scope_kind(&kind), id }),
            _ => None,
        },
        created_at: row.get(24)?,
    })
}

const DECISION_COLUMNS: &str = "id, decision_kind, decision_code, applied, policy_version, decided_by, logical_id, from_evidence_tier, to_evidence_tier, from_governance, to_governance, from_validity, to_validity, from_version_id, to_version_id, evidence_refs_json, trigger_kind, trigger_ref, reason, pinned_protected, autonomy_scale, scope_type, scope_id, memory_version_id, created_at";

fn decision_by_id(conn: &Connection, id: &str) -> Result<Option<PolicyDecision>, DomainErrorInfo> {
    conn.query_row(
        &format!("SELECT {DECISION_COLUMNS} FROM policy_decisions WHERE id = ?1"),
        [id],
        decision_from_row,
    )
    .optional()
    .map_err(|err| db_read(&err))
}

struct NewDecision {
    id: String,
    kind: PolicyDecisionKind,
    decision_code: String,
    applied: bool,
    policy_version: String,
    logical_id: Option<String>,
    memory_version_id: Option<String>,
    from_version_id: Option<String>,
    to_version_id: Option<String>,
    from: Option<PolicyStateRow>,
    to: Option<PolicyStateRow>,
    trigger_kind: String,
    trigger_ref: Option<String>,
    evidence_refs: Vec<String>,
    reason: String,
    pinned_protected: bool,
    autonomy_scale: Option<f64>,
    scope: Option<ScopeRef>,
}

fn insert_policy_decision(conn: &Connection, d: NewDecision, now: &str) -> Result<PolicyDecision, DomainErrorInfo> {
    let evidence_refs_json = serde_json::to_string(&d.evidence_refs).unwrap_or_else(|_| "[]".to_string());
    conn.execute(
        "INSERT INTO policy_decisions(id, decision_kind, decision_code, applied, policy_version, decided_by, logical_id, memory_version_id, from_version_id, to_version_id, from_evidence_tier, to_evidence_tier, from_governance, to_governance, from_validity, to_validity, trigger_kind, trigger_ref, evidence_refs_json, reason, pinned_protected, autonomy_scale, scope_type, scope_id, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24, ?25)",
        params![
            d.id, decision_kind_str(d.kind), d.decision_code, if d.applied { 1 } else { 0 }, d.policy_version,
            PROMOTION_POLICY_ENGINE_ACTOR, d.logical_id, d.memory_version_id, d.from_version_id, d.to_version_id,
            d.from.map(|s| tier_str(s.evidence_tier)), d.to.map(|s| tier_str(s.evidence_tier)),
            d.from.map(|s| governance_str(s.governance)), d.to.map(|s| governance_str(s.governance)),
            d.from.map(|s| validity_str(s.validity)), d.to.map(|s| validity_str(s.validity)),
            d.trigger_kind, d.trigger_ref, evidence_refs_json, d.reason,
            if d.pinned_protected { 1 } else { 0 }, d.autonomy_scale,
            d.scope.as_ref().map(|s| scope_kind_str(s.kind).to_string()), d.scope.as_ref().map(|s| s.id.clone()), now,
        ],
    )
    .map_err(|err| db_write(&err))?;
    decision_by_id(conn, &d.id)?.ok_or_else(|| error(DomainErrorCode::Internal, "policy decision was not persisted"))
}

struct Counts {
    verification_paths: u32,
    independent_evidence_keys: u32,
    reuse_successes: u32,
    negative_evidence: u32,
    legacy_activations: u32,
}

fn read_counts(conn: &Connection, logical_id: &str) -> Result<Counts, DomainErrorInfo> {
    let mut statement = conn
        .prepare("SELECT evidence_kind, independence_key, coverage_path, soft, judge_only, inferred_criteria FROM promotion_evidence WHERE logical_id = ?1")
        .map_err(|err| db_read(&err))?;
    let rows = statement
        .query_map([logical_id], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?, row.get::<_, i64>(3)?, row.get::<_, i64>(4)?, row.get::<_, i64>(5)?))
        })
        .map_err(|err| db_read(&err))?;
    let mut verification_paths = std::collections::HashSet::new();
    let mut independent = std::collections::HashSet::new();
    let mut reuse = std::collections::HashSet::new();
    let mut negative = std::collections::HashSet::new();
    let mut legacy = std::collections::HashSet::new();
    for row in rows {
        let (kind, independence_key, coverage_path, soft, judge_only, inferred_criteria) = row.map_err(|err| db_read(&err))?;
        if soft != 0 || judge_only != 0 || inferred_criteria != 0 {
            continue;
        }
        match parse_evidence_kind(&kind) {
            PromotionEvidenceKind::VerificationPass => { verification_paths.insert(coverage_path); }
            PromotionEvidenceKind::IndependentEvidence => { independent.insert(independence_key); }
            PromotionEvidenceKind::ReuseSuccess => { reuse.insert(independence_key); }
            PromotionEvidenceKind::LegacyActivation => { legacy.insert(independence_key); }
            other if other.is_negative() => { negative.insert(independence_key); }
            _ => {}
        }
    }
    Ok(Counts {
        verification_paths: verification_paths.len() as u32,
        independent_evidence_keys: independent.len() as u32,
        reuse_successes: reuse.len() as u32,
        negative_evidence: negative.len() as u32,
        legacy_activations: legacy.len() as u32,
    })
}

fn version_ref_for(id: &str, revision: u32) -> String {
    format!("{id}@r{revision}")
}

/// The single promotion-evidence writer shared by every domain that observes a hard outcome.
/// Verification runs, credit settlements and verified evaluations call this inside their own
/// Immediate transaction, so the evidence row, the ladder transition and its policy decision are
/// committed or rolled back together with the originating domain write. No TypeScript caller
/// assembles promotion evidence and no out-of-band event loop is needed.
pub(crate) fn record_evidence_in_tx(
    conn: &Connection,
    ids: &mut IdBag,
    input: PromotionEvidenceInput,
    ctx: &CallCtx,
    now_dt: chrono::DateTime<Utc>,
    now: &str,
) -> Result<PromotionEvidenceResult, DomainErrorInfo> {
    act_on_evidence(conn, ids, input, ctx, now_dt, now)
}

/// Deterministic id bag for evidence/decisions written automatically by another domain. Seeded
/// from the originating hard outcome so retries of the same event reproduce the same ids.
pub(crate) fn auto_evidence_ids(seed: &str) -> IdBag {
    let hash = hash_text(&format!("auto-promotion:{seed}"));
    IdBag::from_values(vec![
        format!("pev_{}", &hash[..24]),
        format!("pdec_{}", &hash[..24]),
        format!("pdec_{}b", &hash[..23]),
        format!("pdec_{}c", &hash[..23]),
    ])
}

/// True when the referenced record version is a Rust commitment that is still current. Legacy
/// `memory_record_versions` ids are deliberately not fed through the commitment ladder.
pub(crate) fn commitment_evidence_target(conn: &Connection, id: &str) -> Result<bool, DomainErrorInfo> {
    let row: Option<Option<String>> = conn
        .query_row("SELECT superseded_by_id FROM commitments WHERE id = ?1", [id], |row| row.get(0))
        .optional()
        .map_err(|err| db_read(&err))?;
    Ok(matches!(row, Some(None)))
}

fn act_on_evidence(conn: &Connection, ids: &mut IdBag, input: PromotionEvidenceInput, ctx: &CallCtx, now_dt: chrono::DateTime<Utc>, now: &str) -> Result<PromotionEvidenceResult, DomainErrorInfo> {
    let raw_memory_version_id = bounded(&input.memory_version_id, "memoryVersionId")?;
    let mut stale_revision = false;
    let info = match resolve_version_ref(conn, &raw_memory_version_id)? {
        VersionRefResolution::Missing => return Err(error(DomainErrorCode::MemoryNotFound, "memory record version not found")),
        VersionRefResolution::Stale(id) => {
            stale_revision = true;
            load_commitment_info(conn, &id)?.ok_or_else(|| error(DomainErrorCode::MemoryNotFound, "memory record version not found"))?
        }
        VersionRefResolution::Current(id) => load_commitment_info(conn, &id)?.ok_or_else(|| error(DomainErrorCode::MemoryNotFound, "memory record version not found"))?,
    };
    // Stored evidence and decisions use the canonical commitment id; the `@rN` form is input-only.
    let memory_version_id = info.id.clone();
    let independence_key = bounded(&input.independence_key, "independenceKey")?;
    let coverage_path = optional_bounded(input.coverage_path.as_deref(), "coveragePath")?.unwrap_or_else(|| independence_key.clone());
    let source_ref = optional_bounded(input.source_ref.as_deref(), "sourceRef")?;
    let outcome_ref = optional_bounded(input.outcome_ref.as_deref(), "outcomeRef")?;
    let task_id = optional_bounded(input.task_id.as_deref(), "taskId")?;
    let note = optional_bounded(input.note.as_deref(), "note")?;
    let soft = input.soft.unwrap_or(false);
    let judge_only = input.judge_only.unwrap_or(false);
    let inferred_criteria = input.inferred_criteria.unwrap_or(false);
    let hard_verified = input.hard_verified.unwrap_or(false);
    let kind = input.kind;

    if !actor_can_write(conn, &ctx.actor, &info.scope) {
        return Err(forbidden("memory record scope is not authorized"));
    }
    if info.superseded_by.is_some() {
        return Err(error(DomainErrorCode::MemoryInvalidTransition, "verification evidence must target the latest record version"));
    }
    let row: CommitmentRowData = load_commitment(conn, &info.id)?.ok_or_else(|| error(DomainErrorCode::MemoryNotFound, "memory record not found"))?;
    let before_state = read_state_row(conn, &info)?;
    let before_record = record_with_rev(conn, &row, now_dt)?;
    let scope = info.scope.clone();
    let logical_id = info.id.clone();
    let before_rev = crate::governance::store::latest_rev(conn, &logical_id)?;

    let dedupe_key = hash_text(&[logical_id.as_str(), evidence_kind_str(kind), independence_key.as_str(), coverage_path.as_str(), source_ref.as_deref().unwrap_or(""), outcome_ref.as_deref().unwrap_or(""), task_id.as_deref().unwrap_or("")].join("|"));

    let existing: Option<(String, String)> = conn
        .query_row("SELECT id, memory_version_id FROM promotion_evidence WHERE dedupe_key = ?1", [&dedupe_key], |row| Ok((row.get(0)?, row.get(1)?)))
        .optional()
        .map_err(|err| db_read(&err))?;

    if let Some((existing_id, _)) = existing {
        let existing_evidence = evidence_by_id(conn, &existing_id)?.ok_or_else(|| error(DomainErrorCode::Internal, "promotion evidence row is missing"))?;
        let previous_decision_id: Option<String> = conn
            .query_row("SELECT id FROM policy_decisions WHERE trigger_ref = ?1 ORDER BY created_at DESC, rowid DESC LIMIT 1", [&existing_id], |row| row.get(0))
            .optional()
            .map_err(|err| db_read(&err))?;
        let decision = match previous_decision_id {
            Some(id) => decision_by_id(conn, &id)?.ok_or_else(|| error(DomainErrorCode::Internal, "policy decision row is missing"))?,
            None => {
                let id = ids.next()?;
                insert_policy_decision(conn, NewDecision {
                    id, kind: PolicyDecisionKind::NoChange, decision_code: DECISION_CODE_NO_CHANGE.to_string(), applied: false,
                    policy_version: PROMOTION_POLICY_VERSION.to_string(), logical_id: Some(logical_id.clone()), memory_version_id: Some(memory_version_id.clone()),
                    from_version_id: Some(version_ref_for(&logical_id, before_rev)), to_version_id: Some(version_ref_for(&logical_id, before_rev)),
                    from: Some(before_state), to: Some(before_state),
                    trigger_kind: "duplicate_evidence".to_string(), trigger_ref: Some(existing_id.clone()), evidence_refs: vec![existing_id.clone()],
                    reason: "duplicate verification evidence is idempotently ignored".to_string(), pinned_protected: false, autonomy_scale: None, scope: Some(scope.clone()),
                }, now)?
            }
        };
        return Ok(PromotionEvidenceResult {
            evidence: existing_evidence, decision: decision.clone(), record: before_record,
            applied: false, weak_update_only: false, pinned_protected: decision.pinned_protected, autonomy_denied: false, duplicate: true,
        });
    }

    // A stale `@rN` ref is only tolerated when it is an idempotent replay of already recorded
    // evidence; new evidence must target the latest revision.
    if stale_revision {
        return Err(error(DomainErrorCode::MemoryInvalidTransition, "verification evidence must target the latest record version"));
    }

    let evidence_id = ids.next()?;
    conn.execute(
        "INSERT INTO promotion_evidence(id, memory_version_id, logical_id, evidence_kind, independence_key, coverage_path, hard_verified, soft, judge_only, inferred_criteria, source_ref, outcome_ref, task_id, note, dedupe_key, scope_type, scope_id, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18)",
        params![
            evidence_id, info.id, logical_id, evidence_kind_str(kind), independence_key, coverage_path,
            if hard_verified { 1 } else { 0 }, if soft { 1 } else { 0 }, if judge_only { 1 } else { 0 }, if inferred_criteria { 1 } else { 0 },
            source_ref, outcome_ref, task_id, note, dedupe_key, scope_kind_str(scope.kind), scope.id, now,
        ],
    )
    .map_err(|err| db_write(&err))?;
    let evidence = evidence_by_id(conn, &evidence_id)?.ok_or_else(|| error(DomainErrorCode::Internal, "promotion evidence was not persisted"))?;

    let finish = |decision: PolicyDecision, record: dsh_copilot_contracts::memory::MemoryRecord, weak: bool, pinned: bool, autonomy_denied: bool| PromotionEvidenceResult {
        evidence: evidence.clone(), decision: decision.clone(), record,
        applied: decision.applied, weak_update_only: weak, pinned_protected: pinned, autonomy_denied, duplicate: false,
    };

    if inferred_criteria || soft || judge_only {
        let decision_code = if inferred_criteria { DECISION_CODE_INFERRED_CRITERIA_NOT_HARD_GATE } else { DECISION_CODE_WEAK_UPDATE_ONLY };
        let reason = if inferred_criteria {
            "inferred criteria can never hard gate an automatic promotion; recorded only as a weak candidate signal"
        } else {
            "soft or judge-only outcome is a provisional weak update only; it never promotes to established and never vetoes"
        };
        let id = ids.next()?;
        let decision = insert_policy_decision(conn, NewDecision {
            id, kind: PolicyDecisionKind::WeakUpdate, decision_code: decision_code.to_string(), applied: false,
            policy_version: PROMOTION_POLICY_VERSION.to_string(), logical_id: Some(logical_id.clone()), memory_version_id: Some(memory_version_id.clone()),
            from_version_id: Some(version_ref_for(&logical_id, before_rev)), to_version_id: Some(version_ref_for(&logical_id, before_rev)),
            from: Some(before_state), to: Some(before_state), trigger_kind: evidence_kind_str(kind).to_string(),
            trigger_ref: Some(evidence_id.clone()), evidence_refs: vec![evidence_id.clone()], reason: reason.to_string(),
            pinned_protected: false, autonomy_scale: None, scope: Some(scope.clone()),
        }, now)?;
        return Ok(finish(decision, before_record, true, false, false));
    }

    let counts = read_counts(conn, &logical_id)?;
    let negative = NEGATIVE_KINDS.contains(&kind);
    if before_state.pinned && negative {
        let id = ids.next()?;
        let decision = insert_policy_decision(conn, NewDecision {
            id, kind: PolicyDecisionKind::Protected, decision_code: DECISION_CODE_PINNED_PROTECTED.to_string(), applied: false,
            policy_version: PROMOTION_POLICY_VERSION.to_string(), logical_id: Some(logical_id.clone()), memory_version_id: Some(memory_version_id.clone()),
            from_version_id: Some(version_ref_for(&logical_id, before_rev)), to_version_id: Some(version_ref_for(&logical_id, before_rev)),
            from: Some(before_state), to: Some(before_state), trigger_kind: evidence_kind_str(kind).to_string(),
            trigger_ref: Some(evidence_id.clone()), evidence_refs: vec![evidence_id.clone()],
            reason: "pinned user/host normative authority is not down-ranked or archived by success or negative evidence".to_string(),
            pinned_protected: true, autonomy_scale: None, scope: Some(scope.clone()),
        }, now)?;
        return Ok(finish(decision, before_record, false, true, false));
    }

    struct Target { state: PolicyStateRow, decision_code: &'static str, kind: PolicyDecisionKind, reason: &'static str }
    let mut target: Option<Target> = None;
    let promotable = before_state.governance == MemoryGovernance::Active && before_state.validity == MemoryValidity::Current;
    let new_tier_state = |tier: MemoryEvidenceTier| PolicyStateRow { evidence_tier: tier, governance: before_state.governance, validity: before_state.validity, pinned: before_state.pinned };

    match kind {
        PromotionEvidenceKind::LegacyActivation => {
            if promotable && before_state.evidence_tier == MemoryEvidenceTier::Candidate && counts.legacy_activations >= 1 {
                target = Some(Target { state: new_tier_state(MemoryEvidenceTier::Provisional), decision_code: DECISION_CODE_PROMOTED_TO_PROVISIONAL, kind: PolicyDecisionKind::Promotion, reason: "legacy active commitment activation carried over by the bridge (not independent verification)" });
            }
        }
        PromotionEvidenceKind::VerificationPass => {
            if promotable && before_state.evidence_tier == MemoryEvidenceTier::Candidate && counts.verification_paths >= 1 {
                target = Some(Target { state: new_tier_state(MemoryEvidenceTier::Provisional), decision_code: DECISION_CODE_PROMOTED_TO_PROVISIONAL, kind: PolicyDecisionKind::Promotion, reason: "single hard verification pass reaches provisional at most" });
            } else if promotable && before_state.evidence_tier == MemoryEvidenceTier::Provisional && counts.verification_paths >= DEFAULT_MIN_INDEPENDENT_VERIFICATION_PATHS {
                target = Some(Target { state: new_tier_state(MemoryEvidenceTier::Established), decision_code: DECISION_CODE_PROMOTED_TO_ESTABLISHED, kind: PolicyDecisionKind::Promotion, reason: "independent verification coverage paths reached the established threshold" });
            }
        }
        PromotionEvidenceKind::IndependentEvidence => {
            if promotable && before_state.evidence_tier == MemoryEvidenceTier::Candidate && counts.independent_evidence_keys >= DEFAULT_MIN_INDEPENDENT_EVIDENCE_FOR_PROVISIONAL {
                target = Some(Target { state: new_tier_state(MemoryEvidenceTier::Provisional), decision_code: DECISION_CODE_PROMOTED_TO_PROVISIONAL, kind: PolicyDecisionKind::Promotion, reason: "independent cross-source evidence corroboration reached the provisional threshold" });
            } else if promotable && before_state.evidence_tier == MemoryEvidenceTier::Provisional && counts.independent_evidence_keys >= DEFAULT_MIN_INDEPENDENT_EVIDENCE_FOR_ESTABLISHED && (counts.verification_paths >= DEFAULT_MIN_INDEPENDENT_VERIFICATION_PATHS || counts.reuse_successes >= 1) {
                target = Some(Target { state: new_tier_state(MemoryEvidenceTier::Established), decision_code: DECISION_CODE_PROMOTED_TO_ESTABLISHED, kind: PolicyDecisionKind::Promotion, reason: "independent cross-source evidence corroboration plus recorded independent verification paths or reuse successes reached the established threshold" });
            }
        }
        PromotionEvidenceKind::ReuseSuccess => {
            if promotable && before_state.evidence_tier == MemoryEvidenceTier::Candidate && counts.reuse_successes >= 1 {
                target = Some(Target { state: new_tier_state(MemoryEvidenceTier::Provisional), decision_code: DECISION_CODE_PROMOTED_TO_PROVISIONAL, kind: PolicyDecisionKind::Promotion, reason: "successful reuse is positive evidence toward the ladder" });
            } else if promotable && before_state.evidence_tier == MemoryEvidenceTier::Provisional && counts.reuse_successes >= 1 {
                target = Some(Target { state: new_tier_state(MemoryEvidenceTier::Established), decision_code: DECISION_CODE_PROMOTED_TO_ESTABLISHED, kind: PolicyDecisionKind::Promotion, reason: "successful reuse promotes provisional to established" });
            }
        }
        other if other.is_negative() && before_state.validity == MemoryValidity::Current && before_state.governance == MemoryGovernance::Active => {
            if before_state.evidence_tier == MemoryEvidenceTier::Established {
                target = Some(Target { state: new_tier_state(MemoryEvidenceTier::Provisional), decision_code: DECISION_CODE_DEMOTED_TO_PROVISIONAL, kind: PolicyDecisionKind::Demotion, reason: "negative evidence automatically demotes an established record to provisional (reversible, audited)" });
            } else if before_state.evidence_tier == MemoryEvidenceTier::Provisional {
                if counts.negative_evidence >= DEFAULT_NEGATIVE_EVIDENCE_RETIRE_THRESHOLD {
                    target = Some(Target { state: PolicyStateRow { evidence_tier: MemoryEvidenceTier::Provisional, governance: MemoryGovernance::Retired, validity: MemoryValidity::Invalidated, pinned: before_state.pinned }, decision_code: DECISION_CODE_RETIRED_BY_NEGATIVE_EVIDENCE, kind: PolicyDecisionKind::Demotion, reason: "negative evidence reached the retirement threshold; the record is invalidated and retired" });
                } else {
                    target = Some(Target { state: PolicyStateRow { evidence_tier: MemoryEvidenceTier::Provisional, governance: before_state.governance, validity: MemoryValidity::Invalidated, pinned: before_state.pinned }, decision_code: DECISION_CODE_INVALIDATED_BY_NEGATIVE_EVIDENCE, kind: PolicyDecisionKind::Demotion, reason: "negative evidence invalidates the provisional record for recall" });
                }
            }
        }
        _ => {}
    }

    let Some(target) = target else {
        let id = ids.next()?;
        let decision = insert_policy_decision(conn, NewDecision {
            id, kind: PolicyDecisionKind::NoChange, decision_code: DECISION_CODE_NO_CHANGE.to_string(), applied: false,
            policy_version: PROMOTION_POLICY_VERSION.to_string(), logical_id: Some(logical_id.clone()), memory_version_id: Some(memory_version_id.clone()),
            from_version_id: Some(version_ref_for(&logical_id, before_rev)), to_version_id: Some(version_ref_for(&logical_id, before_rev)),
            from: Some(before_state), to: Some(before_state), trigger_kind: evidence_kind_str(kind).to_string(),
            trigger_ref: Some(evidence_id.clone()), evidence_refs: vec![evidence_id.clone()],
            reason: "evidence recorded; no evidence-ladder transition at the current tier".to_string(),
            pinned_protected: false, autonomy_scale: None, scope: Some(scope.clone()),
        }, now)?;
        return Ok(finish(decision, before_record, false, false, false));
    };

    // Explicit policy gates: learning pause, pending clarification, autonomy budget.
    let scope_keys = vec![(scope_kind_str(scope.kind).to_string(), scope.id.clone())];
    if crate::policy::control::is_paused_for_scopes(conn, "learning", &scope_keys, now_dt.timestamp_millis()) {
        let id = ids.next()?;
        let decision = insert_policy_decision(conn, NewDecision {
            id, kind: PolicyDecisionKind::Denied, decision_code: DECISION_CODE_LEARNING_PAUSED.to_string(), applied: false,
            policy_version: PROMOTION_POLICY_VERSION.to_string(), logical_id: Some(logical_id.clone()), memory_version_id: Some(memory_version_id.clone()),
            from_version_id: Some(version_ref_for(&logical_id, before_rev)), to_version_id: Some(version_ref_for(&logical_id, before_rev)),
            from: Some(before_state), to: Some(target.state), trigger_kind: evidence_kind_str(kind).to_string(),
            trigger_ref: Some(evidence_id.clone()), evidence_refs: vec![evidence_id.clone()],
            reason: "learning is paused for this scope; automatic evidence-ladder transitions are deferred".to_string(),
            pinned_protected: false, autonomy_scale: None, scope: Some(scope.clone()),
        }, now)?;
        return Ok(finish(decision, before_record, false, false, false));
    }

    if tier_rank(target.state.evidence_tier) > tier_rank(before_state.evidence_tier) {
        // A live clarification gate is a hard stop for automatic promotion. Expire stale pending
        // gates first so only gates still inside their validity window block.
        conn.execute(
            "UPDATE clarification_gates SET resolution = 'expired', answer_effect = 'timeout_is_not_consent_skip_irreversible', updated_at = ?1 WHERE resolution = 'pending' AND claim_version_ref = ?2 AND expires_at <= ?1",
            params![now, &logical_id],
        ).map_err(|err| db_write(&err))?;
        // Only a live non-confirmed gate blocks: pending inside its expiry window and unconfirmed
        // (unknown / no_answer) inside its expiry window. An explicit yes releases the gate;
        // expired, closed and blocked (no) gates are terminal outcomes and no longer block later
        // evidence. They are never treated as consent.
        let unresolved: Option<String> = conn
            .query_row("SELECT resolution FROM clarification_gates WHERE claim_version_ref = ?1 AND resolution IN ('pending', 'unconfirmed') AND expires_at > ?2 ORDER BY CASE WHEN resolution = 'pending' THEN 0 ELSE 1 END, id ASC LIMIT 1", params![&logical_id, now], |row| row.get(0))
            .optional()
            .map_err(|err| db_read(&err))?;
        if let Some(resolution) = unresolved {
            let id = ids.next()?;
            let (decision_code, reason) = if resolution == "pending" {
                (DECISION_CODE_CLARIFICATION_GATE_PENDING.to_string(), "a clarification gate is pending for this claim version; automatic promotion is denied until an explicit yes".to_string())
            } else {
                (format!("clarification_gate_{resolution}"), format!("a clarification gate for this claim version is {resolution}; only an explicit yes allows automatic promotion"))
            };
            let decision = insert_policy_decision(conn, NewDecision {
                id, kind: PolicyDecisionKind::Denied, decision_code, applied: false,
                policy_version: PROMOTION_POLICY_VERSION.to_string(), logical_id: Some(logical_id.clone()), memory_version_id: Some(memory_version_id.clone()),
                from_version_id: Some(version_ref_for(&logical_id, before_rev)), to_version_id: Some(version_ref_for(&logical_id, before_rev)),
                from: Some(before_state), to: Some(target.state), trigger_kind: evidence_kind_str(kind).to_string(),
                trigger_ref: Some(evidence_id.clone()), evidence_refs: vec![evidence_id.clone()],
                reason,
                pinned_protected: false, autonomy_scale: None, scope: Some(scope.clone()),
            }, now)?;
            return Ok(finish(decision, before_record, false, false, false));
        }
    }

    let mut promotion_autonomy: Option<AutonomyState> = None;
    if target.state.evidence_tier == MemoryEvidenceTier::Established && before_state.evidence_tier == MemoryEvidenceTier::Provisional {
        let autonomy = read_autonomy_state(conn, &scope, "promotion", now)?;
        if autonomy.suspended {
            let id = ids.next()?;
            let decision = insert_policy_decision(conn, NewDecision {
                id, kind: PolicyDecisionKind::Denied, decision_code: DECISION_CODE_AUTONOMY_SUSPENDED.to_string(), applied: false,
                policy_version: PROMOTION_POLICY_VERSION.to_string(), logical_id: Some(logical_id.clone()), memory_version_id: Some(memory_version_id.clone()),
                from_version_id: Some(version_ref_for(&logical_id, before_rev)), to_version_id: Some(version_ref_for(&logical_id, before_rev)),
                from: Some(before_state), to: Some(target.state), trigger_kind: evidence_kind_str(kind).to_string(),
                trigger_ref: Some(evidence_id.clone()), evidence_refs: vec![evidence_id.clone()],
                reason: "autonomy budget is suspended after consecutive low-reliability windows; automatic provisional to established promotion is denied".to_string(),
                pinned_protected: false, autonomy_scale: Some(autonomy.effective_autonomy_scale), scope: Some(scope.clone()),
            }, now)?;
            return Ok(finish(decision, before_record, false, false, true));
        }
        if autonomy.effective_promotion_quota <= autonomy.promotions_used {
            let id = ids.next()?;
            let decision = insert_policy_decision(conn, NewDecision {
                id, kind: PolicyDecisionKind::Denied, decision_code: DECISION_CODE_AUTONOMY_QUOTA_DENIED.to_string(), applied: false,
                policy_version: PROMOTION_POLICY_VERSION.to_string(), logical_id: Some(logical_id.clone()), memory_version_id: Some(memory_version_id.clone()),
                from_version_id: Some(version_ref_for(&logical_id, before_rev)), to_version_id: Some(version_ref_for(&logical_id, before_rev)),
                from: Some(before_state), to: Some(target.state), trigger_kind: evidence_kind_str(kind).to_string(),
                trigger_ref: Some(evidence_id.clone()), evidence_refs: vec![evidence_id.clone()],
                reason: "autonomyScale scaled promotion quota is exhausted for this window; automatic provisional to established promotion is denied".to_string(),
                pinned_protected: false, autonomy_scale: Some(autonomy.effective_autonomy_scale), scope: Some(scope.clone()),
            }, now)?;
            return Ok(finish(decision, before_record, false, false, true));
        }
        promotion_autonomy = Some(autonomy);
    }

    let decision_id = ids.next()?;
    let next_rev = before_rev + 1;
    // Evidence-tier promotion is not governance confirmation. A commitment that has never been
    // explicitly confirmed keeps status=candidate even when its evidence tier reaches provisional
    // or established, so it stays non-actionable and out of default recall until `govern confirm`
    // sets user_confirmed=1 and status=active. Records already active/confirmed keep their status.
    let governance_confirmed = row.user_confirmed == 1 || row.status != "candidate";
    let to_status: &str = match target.state.evidence_tier {
        MemoryEvidenceTier::Established => if governance_confirmed { "active" } else { "candidate" },
        MemoryEvidenceTier::Provisional => {
            if target.state.validity == MemoryValidity::Invalidated {
                if target.state.governance == MemoryGovernance::Retired { "archived" } else { "retracted" }
            } else if !governance_confirmed {
                "candidate"
            } else {
                "active"
            }
        }
        MemoryEvidenceTier::Candidate => row.status.as_str(),
    };
    let details = json!({
        "evidenceTier": tier_str(target.state.evidence_tier),
        "governance": governance_str(target.state.governance),
        "validity": validity_str(target.state.validity),
    });
    append_revision(conn, &row, NewRevision {
        from_status: Some(row.status.as_str()),
        to_status,
        reason: target.reason,
        actor: PROMOTION_POLICY_ENGINE_ACTOR,
        at: now,
        policy_version: PROMOTION_POLICY_VERSION,
        generator_version: PROMOTION_POLICY_GENERATOR_VERSION,
        policy_id: Some(&decision_id),
        decision_code: Some(target.decision_code),
        details: Some(&details),
    })?;
    if to_status != row.status {
        conn.execute("UPDATE commitments SET status = ?1, updated_at = ?2 WHERE id = ?3", params![to_status, now, logical_id]).map_err(|err| db_write(&err))?;
    } else {
        conn.execute("UPDATE commitments SET updated_at = ?1 WHERE id = ?2", params![now, logical_id]).map_err(|err| db_write(&err))?;
    }
    write_state_row(conn, &logical_id, next_rev, target.state, now)?;

    if target.state.evidence_tier == MemoryEvidenceTier::Established && before_state.evidence_tier == MemoryEvidenceTier::Provisional {
        let source = promotion_autonomy.as_ref().map(|state| state.source.clone()).unwrap_or_else(|| "*".to_string());
        bump_promotions_used(conn, &scope, &source, now)?;
    }

    let updated_row = load_commitment(conn, &logical_id)?.ok_or_else(|| error(DomainErrorCode::Internal, "commitment disappeared during policy transition"))?;
    let after_record = record_with_rev(conn, &updated_row, now_dt)?;
    let decision = insert_policy_decision(conn, NewDecision {
        id: decision_id, kind: target.kind, decision_code: target.decision_code.to_string(), applied: true,
        policy_version: PROMOTION_POLICY_VERSION.to_string(), logical_id: Some(logical_id.clone()), memory_version_id: Some(memory_version_id.clone()),
        from_version_id: Some(version_ref_for(&logical_id, before_rev)), to_version_id: Some(version_ref_for(&logical_id, next_rev)),
        from: Some(before_state), to: Some(target.state), trigger_kind: evidence_kind_str(kind).to_string(),
        trigger_ref: Some(evidence_id.clone()), evidence_refs: vec![evidence_id.clone()], reason: target.reason.to_string(),
        pinned_protected: false,
        autonomy_scale: if target.state.evidence_tier == MemoryEvidenceTier::Established && before_state.evidence_tier == MemoryEvidenceTier::Provisional {
            promotion_autonomy.as_ref().map(|state| state.effective_autonomy_scale)
        } else { None },
        scope: Some(scope.clone()),
    }, now)?;
    Ok(finish(decision, after_record, false, false, false))
}

// ---------------------------------------------------------------------------
// Autonomy budget state (promotion_autonomy_state)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct AutonomyRow {
    source: String,
    autonomy_scale: f64,
    reliability_lcb: Option<f64>,
    harm_rate: Option<f64>,
    freeze_factor: Option<f64>,
    consecutive_low_windows: u32,
    suspended: bool,
    window_key: Option<String>,
    promotions_used: u32,
    policy_version: String,
    updated_at: String,
}

const AUTONOMY_COLUMNS: &str = "source, autonomy_scale, reliability_lcb, harm_rate, freeze_factor, consecutive_low_windows, suspended, window_key, promotions_used, policy_version, updated_at";

fn autonomy_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<AutonomyRow> {
    Ok(AutonomyRow {
        source: row.get(0)?,
        autonomy_scale: row.get(1)?,
        reliability_lcb: row.get(2)?,
        harm_rate: row.get(3)?,
        freeze_factor: row.get(4)?,
        consecutive_low_windows: row.get::<_, i64>(5)?.max(0) as u32,
        suspended: row.get::<_, i64>(6)? != 0,
        window_key: row.get(7)?,
        promotions_used: row.get::<_, i64>(8)?.max(0) as u32,
        policy_version: row.get(9)?,
        updated_at: row.get(10)?,
    })
}

fn read_exact_autonomy_row(conn: &Connection, scope: &ScopeRef, source: &str) -> Result<Option<AutonomyRow>, DomainErrorInfo> {
    conn.query_row(
        &format!("SELECT {AUTONOMY_COLUMNS} FROM promotion_autonomy_state WHERE scope_type = ?1 AND scope_id = ?2 AND source = ?3"),
        params![scope_kind_str(scope.kind), scope.id, source],
        autonomy_from_row,
    )
    .optional()
    .map_err(|err| db_read(&err))
}

fn normalize_autonomy_source(source: Option<&str>) -> String {
    match source {
        Some(value) => {
            let trimmed = value.trim();
            if trimmed.is_empty() || trimmed.chars().count() > 80 { "*".to_string() } else { trimmed.to_string() }
        }
        None => "*".to_string(),
    }
}

fn state_from_autonomy_row(scope: &ScopeRef, row: &AutonomyRow) -> AutonomyState {
    let effective_scale = if row.suspended { 0.0 } else { row.autonomy_scale };
    AutonomyState {
        scope: scope.clone(),
        source: row.source.clone(),
        autonomy_scale: row.autonomy_scale,
        effective_autonomy_scale: effective_scale,
        reliability_lcb: row.reliability_lcb,
        harm_rate: row.harm_rate,
        freeze_factor: row.freeze_factor,
        consecutive_low_windows: row.consecutive_low_windows,
        suspended: row.suspended,
        effective_promotion_quota: (DEFAULT_AUTONOMY_BASE_PROMOTION_QUOTA as f64 * effective_scale).floor() as u32,
        promotions_used: row.promotions_used,
        window_key: row.window_key.clone(),
        policy_version: row.policy_version.clone(),
        updated_at: row.updated_at.clone(),
    }
}

fn default_autonomy_state(scope: &ScopeRef, now: &str) -> AutonomyState {
    AutonomyState {
        scope: scope.clone(),
        source: "*".to_string(),
        autonomy_scale: 1.0,
        effective_autonomy_scale: 1.0,
        reliability_lcb: None,
        harm_rate: None,
        freeze_factor: None,
        consecutive_low_windows: 0,
        suspended: false,
        effective_promotion_quota: DEFAULT_AUTONOMY_BASE_PROMOTION_QUOTA,
        promotions_used: 0,
        window_key: None,
        policy_version: PROMOTION_POLICY_VERSION.to_string(),
        updated_at: now.to_string(),
    }
}

fn read_autonomy_state(conn: &Connection, scope: &ScopeRef, source: &str, now: &str) -> Result<AutonomyState, DomainErrorInfo> {
    let normalized = normalize_autonomy_source(Some(source));
    let row = match read_exact_autonomy_row(conn, scope, &normalized)? {
        Some(row) => Some(row),
        None if normalized != "*" => read_exact_autonomy_row(conn, scope, "*")?,
        None => None,
    };
    Ok(match row {
        Some(row) => state_from_autonomy_row(scope, &row),
        None => default_autonomy_state(scope, now),
    })
}

fn get_autonomy_state(conn: &Connection, scope: &ScopeRef, source: Option<&str>, now: &str) -> Result<AutonomyState, DomainErrorInfo> {
    if let Some(source) = source {
        if !source.trim().is_empty() {
            return read_autonomy_state(conn, scope, source, now);
        }
    }
    let mut statement = conn
        .prepare(&format!("SELECT {AUTONOMY_COLUMNS} FROM promotion_autonomy_state WHERE scope_type = ?1 AND scope_id = ?2"))
        .map_err(|err| db_read(&err))?;
    let rows = statement
        .query_map(params![scope_kind_str(scope.kind), scope.id], autonomy_from_row)
        .map_err(|err| db_read(&err))?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|err| db_read(&err))?;
    if rows.is_empty() {
        return Ok(default_autonomy_state(scope, now));
    }
    let chosen = rows
        .iter()
        .min_by(|left, right| {
            let le = if left.suspended { 0.0 } else { left.autonomy_scale };
            let re = if right.suspended { 0.0 } else { right.autonomy_scale };
            le.partial_cmp(&re).unwrap_or(std::cmp::Ordering::Equal).then_with(|| left.source.cmp(&right.source))
        })
        .expect("non-empty autonomy rows");
    Ok(state_from_autonomy_row(scope, chosen))
}

fn finite(value: Option<f64>) -> Option<f64> {
    value.filter(|value| value.is_finite())
}
fn clamp01(value: f64) -> f64 {
    value.clamp(0.0, 1.0)
}

fn compute_autonomy_scale(reliability_lcb: f64, harm_rate: f64, freeze_factor: f64) -> f64 {
    if ![reliability_lcb, harm_rate, freeze_factor, DEFAULT_AUTONOMY_TAU_LOW, DEFAULT_AUTONOMY_TAU_HIGH].iter().all(|value| value.is_finite()) {
        return 0.0;
    }
    if DEFAULT_AUTONOMY_TAU_HIGH <= DEFAULT_AUTONOMY_TAU_LOW {
        return 0.0;
    }
    let reliability_term = clamp01((reliability_lcb - DEFAULT_AUTONOMY_TAU_LOW) / (DEFAULT_AUTONOMY_TAU_HIGH - DEFAULT_AUTONOMY_TAU_LOW)).min(1.0);
    let harm_term = clamp01(1.0 - harm_rate);
    let freeze_term = clamp01(freeze_factor);
    clamp01(reliability_term * harm_term * freeze_term)
}

fn binomial_lower_bound(successes: u32, trials: u32, alpha: f64) -> Option<f64> {
    if trials == 0 {
        return None;
    }
    let k = successes.min(trials);
    if k == 0 {
        return Some(0.0);
    }
    if k >= trials {
        return Some(alpha.powf(1.0 / trials as f64));
    }
    Some(clamp01(crate::credit::math::beta_quantile(alpha, k as f64, (trials - k + 1) as f64)))
}

fn outcome_precedence(outcome: AutonomyTrialOutcome) -> u8 {
    match outcome {
        AutonomyTrialOutcome::Unknown => 0,
        AutonomyTrialOutcome::Neutral => 1,
        AutonomyTrialOutcome::Supported => 2,
        AutonomyTrialOutcome::MisledMemoryDefect => 3,
    }
}

pub(crate) fn evaluate_autonomy_budget_window(input: &AutonomyBudgetWindowInput) -> AutonomyBudgetWindowResult {
    let window_size: usize = 100;
    let mut order: Vec<String> = Vec::new();
    let mut by_key: HashMap<String, AutonomyTrialOutcome> = HashMap::new();
    let mut duplicates: u32 = 0;
    for trial in &input.trials {
        let key = trial.trial_key.trim();
        if key.is_empty() {
            continue;
        }
        match by_key.get(key).copied() {
            Some(previous) => {
                duplicates += 1;
                if outcome_precedence(trial.outcome) > outcome_precedence(previous) {
                    by_key.insert(key.to_string(), trial.outcome);
                }
            }
            None => {
                order.push(key.to_string());
                by_key.insert(key.to_string(), trial.outcome);
            }
        }
    }
    let unique = order.len();
    let start = unique.saturating_sub(window_size);
    let excluded_before_window = start as u32;
    let mut counts = AutonomyTrialCounts::default();
    for key in &order[start..] {
        match by_key.get(key) {
            Some(AutonomyTrialOutcome::Supported) => counts.supported += 1,
            Some(AutonomyTrialOutcome::MisledMemoryDefect) => counts.misled_memory_defect += 1,
            Some(AutonomyTrialOutcome::Neutral) => counts.neutral += 1,
            _ => counts.unknown += 1,
        }
    }
    let known_trials = counts.supported + counts.misled_memory_defect + counts.neutral;
    let unknown_trials = counts.unknown;
    let total = (unique - start) as u32;
    let reliability_estimate = if known_trials > 0 { Some(counts.supported as f64 / known_trials as f64) } else { None };
    let alpha = 1.0 - AUTONOMY_LCB_CONFIDENCE;
    let reliability_lcb = if known_trials > 0 { binomial_lower_bound(counts.supported, known_trials, alpha) } else { None };
    let harm_rate = if known_trials > 0 { Some(counts.misled_memory_defect as f64 / known_trials as f64) } else { None };
    let rollback_rate = finite(input.rollback_rate);
    let calibration_drift = finite(input.calibration_drift);
    let explicit_freeze = finite(input.freeze_factor);
    let freeze_factor = if let Some(value) = explicit_freeze {
        clamp01(value)
    } else if input.frozen == Some(true) {
        0.0
    } else if rollback_rate.is_some_and(|value| value > AUTONOMY_FREEZE_ROLLBACK_THRESHOLD) {
        0.0
    } else if calibration_drift.is_some_and(|value| value > AUTONOMY_FREEZE_CALIBRATION_DRIFT_THRESHOLD) {
        0.0
    } else {
        1.0
    };
    let effective_lcb = reliability_lcb.unwrap_or(0.0);
    let effective_harm = harm_rate.unwrap_or(0.0);
    let autonomy_scale = compute_autonomy_scale(effective_lcb, effective_harm, freeze_factor);
    let reliability_term = clamp01((effective_lcb - DEFAULT_AUTONOMY_TAU_LOW) / (DEFAULT_AUTONOMY_TAU_HIGH - DEFAULT_AUTONOMY_TAU_LOW));
    let harm_term = clamp01(1.0 - effective_harm);
    AutonomyBudgetWindowResult {
        policy_version: AUTONOMY_POLICY_VERSION.to_string(),
        window_size: window_size as u32,
        input_trials: input.trials.len() as u32,
        unique_trials: unique as u32,
        duplicate_trial_keys: duplicates,
        excluded_before_window,
        counts,
        known_trials,
        unknown_trials,
        unknown_rate: if total > 0 { Some(unknown_trials as f64 / total as f64) } else { None },
        reliability_estimate,
        reliability_lcb,
        harm_rate,
        rollback_rate,
        calibration_drift,
        freeze_factor,
        frozen: input.frozen == Some(true),
        reliability_term,
        harm_term,
        tau_low: DEFAULT_AUTONOMY_TAU_LOW,
        tau_high: DEFAULT_AUTONOMY_TAU_HIGH,
        autonomy_scale,
        low_reliability: reliability_lcb.is_some_and(|value| value < DEFAULT_AUTONOMY_RELIABILITY_THRESHOLD),
        harm_rate_exceeded: harm_rate.is_some_and(|value| value > AUTONOMY_HARM_RATE_PAUSE_THRESHOLD),
        insufficient_evidence: known_trials == 0,
        thresholds_frozen: true,
        lcb_method: "one-sided-clopper-pearson".to_string(),
    }
}

fn bump_promotions_used(conn: &Connection, scope: &ScopeRef, source: &str, now: &str) -> Result<(), DomainErrorInfo> {
    conn.execute(
        "INSERT INTO promotion_autonomy_state(scope_type, scope_id, source, autonomy_scale, consecutive_low_windows, suspended, promotions_used, policy_version, updated_at) VALUES (?1, ?2, ?3, 1, 0, 0, 1, ?4, ?5) ON CONFLICT(scope_type, scope_id, source) DO UPDATE SET promotions_used = promotions_used + 1, updated_at = excluded.updated_at",
        params![scope_kind_str(scope.kind), scope.id, normalize_autonomy_source(Some(source)), PROMOTION_POLICY_VERSION, now],
    )
    .map_err(|err| db_write(&err))?;
    Ok(())
}

/// Production trigger for the autonomy window: called inside the credit settlement transaction
/// right after the real memory_credit rows were written, so every settled outcome automatically
/// refreshes the frozen R0 window state for its scope (no host FeedAutonomyWindow call needed).
pub(crate) fn auto_feed_autonomy_window(conn: &Connection, scope: ScopeRef, ctx: &CallCtx, ids: &mut IdBag, now: &str) -> Result<AutonomyBudgetWindowApplyResult, DomainErrorInfo> {
    feed_autonomy_window(conn, scope, Some("promotion".to_string()), None, None, None, None, None, None, ctx, ids, now)
}

fn report_autonomy_state(conn: &Connection, input: AutonomyStateInput, ctx: &CallCtx, ids: &mut IdBag, now: &str) -> Result<AutonomyState, DomainErrorInfo> {
    validate_scope(&input.scope)?;
    if !actor_can_write(conn, &ctx.actor, &input.scope) {
        return Err(forbidden("autonomy scope is not authorized"));
    }
    let scope = input.scope.clone();
    let source = normalize_autonomy_source(input.source.as_deref());
    let scale = input.autonomy_scale;
    if !scale.is_finite() || scale < 0.0 || scale > 1.0 {
        return Err(invalid("autonomyScale must be a number in [0,1]"));
    }
    let existing = read_exact_autonomy_row(conn, &scope, &source)?;
    let threshold = finite(input.reliability_threshold).unwrap_or(DEFAULT_AUTONOMY_RELIABILITY_THRESHOLD);
    let harm_threshold = finite(input.harm_rate_pause_threshold).unwrap_or(AUTONOMY_HARM_RATE_PAUSE_THRESHOLD);
    let was_suspended = existing.as_ref().is_some_and(|row| row.suspended);
    let mut consecutive = existing.as_ref().map(|row| row.consecutive_low_windows).unwrap_or(0);
    let mut suspended = existing.as_ref().is_some_and(|row| row.suspended);
    let mut harm_paused = false;
    if let Some(lcb) = finite(input.reliability_lcb) {
        if lcb < threshold {
            consecutive += 1;
        } else {
            consecutive = 0;
            suspended = false;
        }
        if consecutive >= DEFAULT_AUTONOMY_CONSECUTIVE_LOW_WINDOWS_LIMIT {
            suspended = true;
        }
    }
    let effective_harm = finite(input.harm_rate).or(existing.as_ref().and_then(|row| row.harm_rate));
    if effective_harm.is_some_and(|value| value > harm_threshold) {
        suspended = true;
        harm_paused = true;
    }
    let window_key = input.window_key.clone().or(existing.as_ref().and_then(|row| row.window_key.clone()));
    let promotions_used = if existing.as_ref().map(|row| row.window_key.clone()) == Some(window_key.clone()) {
        existing.as_ref().map(|row| row.promotions_used).unwrap_or(0)
    } else {
        0
    };
    let stored_lcb = finite(input.reliability_lcb).or(existing.as_ref().and_then(|row| row.reliability_lcb));
    let stored_harm = finite(input.harm_rate).or(existing.as_ref().and_then(|row| row.harm_rate));
    let stored_freeze = finite(input.freeze_factor).or(existing.as_ref().and_then(|row| row.freeze_factor));
    conn.execute(
        "INSERT INTO promotion_autonomy_state(scope_type, scope_id, source, autonomy_scale, reliability_lcb, harm_rate, freeze_factor, consecutive_low_windows, suspended, window_key, promotions_used, policy_version, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13) ON CONFLICT(scope_type, scope_id, source) DO UPDATE SET autonomy_scale = excluded.autonomy_scale, reliability_lcb = excluded.reliability_lcb, harm_rate = excluded.harm_rate, freeze_factor = excluded.freeze_factor, consecutive_low_windows = excluded.consecutive_low_windows, suspended = excluded.suspended, window_key = excluded.window_key, promotions_used = excluded.promotions_used, policy_version = excluded.policy_version, updated_at = excluded.updated_at",
        params![scope_kind_str(scope.kind), scope.id, source, scale, stored_lcb, stored_harm, stored_freeze, consecutive, if suspended { 1 } else { 0 }, window_key, promotions_used, PROMOTION_POLICY_VERSION, now],
    ).map_err(|err| db_write(&err))?;
    let decision_code = if suspended {
        if was_suspended { DECISION_CODE_AUTONOMY_SUSPENDED } else if harm_paused { DECISION_CODE_AUTONOMY_HARM_PAUSED } else { DECISION_CODE_AUTONOMY_SUSPENDED }
    } else if was_suspended {
        DECISION_CODE_AUTONOMY_RECOVERED
    } else if scale < 1.0 {
        DECISION_CODE_AUTONOMY_DOWNGRADED
    } else {
        DECISION_CODE_AUTONOMY_SCALE_REPORTED
    };
    let effective_scale = if suspended { 0.0 } else { scale };
    let trigger_ref = serde_json::to_string(&vec![source.clone(), window_key.clone().unwrap_or_else(|| "no-window".to_string())]).unwrap_or_else(|_| "[]".to_string());
    let reason = if suspended {
        if harm_paused { "autonomy budget paused: sliding-window harm rate exceeded the pre-registered threshold" } else { "autonomy budget suspended: consecutive windows below the pre-registered reliability threshold" }
    } else if was_suspended {
        "autonomy budget recovered after a window at or above the reliability threshold"
    } else if scale < 1.0 {
        "autonomyScale downgraded by the pre-registered sliding-window formula"
    } else {
        "autonomyScale reported for the shared policy state"
    };
    let id = ids.next()?;
    insert_policy_decision(conn, NewDecision {
        id, kind: PolicyDecisionKind::AutonomyBudget, decision_code: decision_code.to_string(), applied: true,
        policy_version: PROMOTION_POLICY_VERSION.to_string(), logical_id: None, memory_version_id: None,
        from_version_id: None, to_version_id: None, from: None, to: None,
        trigger_kind: "autonomy_budget".to_string(), trigger_ref: Some(trigger_ref), evidence_refs: vec![],
        reason: reason.to_string(), pinned_protected: false, autonomy_scale: Some(effective_scale), scope: Some(scope.clone()),
    }, now)?;
    read_autonomy_state(conn, &scope, &source, now)
}

/// Host-driven autonomy window feeder. Trials are aggregated from the real settled-credit rows
/// of the scope (one trial per outcomeRef; a negative credit dominates positive credit for the
/// same outcome), then the frozen R0 window rules decide scale/freeze/suspension. Nothing is
/// accepted from the caller except the scope and optional window controls, so a host cannot
/// forge success trials.
#[allow(clippy::too_many_arguments)]
fn feed_autonomy_window(
    conn: &Connection,
    scope: ScopeRef,
    source: Option<String>,
    window_key: Option<String>,
    rollback_rate: Option<f64>,
    calibration_drift: Option<f64>,
    freeze_factor: Option<f64>,
    frozen: Option<bool>,
    limit: Option<u32>,
    ctx: &CallCtx,
    ids: &mut IdBag,
    now: &str,
) -> Result<AutonomyBudgetWindowApplyResult, DomainErrorInfo> {
    validate_scope(&scope)?;
    if !actor_can_write(conn, &ctx.actor, &scope) {
        return Err(forbidden("autonomy scope is not authorized"));
    }
    let limit = limit.unwrap_or(500).clamp(1, 5_000) as usize;
    let mut statement = conn
        .prepare("SELECT outcome_ref, polarity, created_at FROM memory_credit WHERE scope_type = ?1 AND scope_id = ?2 ORDER BY created_at ASC, rowid ASC")
        .map_err(|err| db_read(&err))?;
    let rows = statement
        .query_map(params![scope_kind_str(scope.kind), scope.id], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?, row.get::<_, String>(2)?))
        })
        .map_err(|err| db_read(&err))?;
    let mut order: Vec<String> = Vec::new();
    let mut by_outcome: HashMap<String, u8> = HashMap::new();
    let mut latest_at: HashMap<String, String> = HashMap::new();
    for row in rows {
        let (outcome_ref, polarity, created_at) = row.map_err(|err| db_read(&err))?;
        let key = outcome_ref.trim().to_string();
        if key.is_empty() {
            continue;
        }
        let rank: u8 = if polarity < 0 { 3 } else if polarity > 0 { 2 } else { 1 };
        match by_outcome.get_mut(&key) {
            Some(existing) => {
                if rank > *existing {
                    *existing = rank;
                }
            }
            None => {
                order.push(key.clone());
                by_outcome.insert(key.clone(), rank);
            }
        }
        let entry = latest_at.entry(key).or_default();
        if created_at.as_str() > entry.as_str() {
            *entry = created_at;
        }
    }
    if order.len() > limit {
        let mut recent: Vec<String> = order.clone();
        recent.sort_by(|a, b| latest_at.get(a).cmp(&latest_at.get(b)).then_with(|| a.cmp(b)));
        recent.truncate(limit);
        let keep: std::collections::HashSet<String> = recent.into_iter().collect();
        order.retain(|key| keep.contains(key));
    }
    let trials: Vec<AutonomyTrial> = order
        .iter()
        .map(|key| {
            let outcome = match by_outcome.get(key).copied().unwrap_or(0) {
                3 => AutonomyTrialOutcome::MisledMemoryDefect,
                2 => AutonomyTrialOutcome::Supported,
                _ => AutonomyTrialOutcome::Neutral,
            };
            AutonomyTrial { trial_key: key.clone(), outcome }
        })
        .collect();
    let default_window_key = {
        let basis: Vec<String> = trials
            .iter()
            .map(|trial| format!("{}:{}", trial.trial_key, serde_json::to_value(trial.outcome).ok().and_then(|value| value.as_str().map(str::to_string)).unwrap_or_default()))
            .collect();
        format!("autonomy-feed:{}", &hash_text(&basis.join("|"))[..24])
    };
    let window_key = window_key
        .filter(|value| !value.trim().is_empty())
        .unwrap_or(default_window_key);
    let input = AutonomyBudgetWindowInput {
        trials,
        frozen,
        freeze_factor,
        rollback_rate,
        calibration_drift,
        scope: scope.clone(),
        source: source.clone(),
        window_key: window_key.clone(),
    };
    let window = evaluate_autonomy_budget_window(&input);
    let state = report_autonomy_state(conn, AutonomyStateInput {
        scope,
        source,
        autonomy_scale: window.autonomy_scale,
        reliability_lcb: window.reliability_lcb,
        harm_rate: window.harm_rate,
        freeze_factor: Some(window.freeze_factor),
        reliability_threshold: Some(DEFAULT_AUTONOMY_RELIABILITY_THRESHOLD),
        harm_rate_pause_threshold: Some(AUTONOMY_HARM_RATE_PAUSE_THRESHOLD),
        window_key: Some(window_key),
    }, ctx, ids, now)?;
    Ok(AutonomyBudgetWindowApplyResult { window, state })
}

// ---------------------------------------------------------------------------
// Clarification gates (clarification_gates)
// ---------------------------------------------------------------------------

const GATE_COLUMNS: &str = "id, task_tree_id, action_ref, action_reversibility, action_impact, claim_version_ref, conflict_refs_json, trigger_code, question_text, anchor_text, channel, asked_at, expires_at, default_action, response_kind, response_text_ref, response_answered_at, resolution, policy_version, recipient, blocking, answer_effect, never_ask_config_ref, scope_type, scope_id, created_at, updated_at";

fn parse_resolution(value: &str) -> ClarificationGateResolution {
    match value {
        "confirmed" => ClarificationGateResolution::Confirmed,
        "blocked" => ClarificationGateResolution::Blocked,
        "unconfirmed" => ClarificationGateResolution::Unconfirmed,
        "expired" => ClarificationGateResolution::Expired,
        "closed" => ClarificationGateResolution::Closed,
        _ => ClarificationGateResolution::Pending,
    }
}
fn resolution_str(value: ClarificationGateResolution) -> &'static str {
    match value {
        ClarificationGateResolution::Pending => "pending",
        ClarificationGateResolution::Confirmed => "confirmed",
        ClarificationGateResolution::Blocked => "blocked",
        ClarificationGateResolution::Unconfirmed => "unconfirmed",
        ClarificationGateResolution::Expired => "expired",
        ClarificationGateResolution::Closed => "closed",
    }
}
fn parse_response_kind(value: &str) -> Option<ClarificationGateResponseKind> {
    match value {
        "yes" => Some(ClarificationGateResponseKind::Yes),
        "no" => Some(ClarificationGateResponseKind::No),
        "unknown" => Some(ClarificationGateResponseKind::Unknown),
        "no_answer" => Some(ClarificationGateResponseKind::NoAnswer),
        _ => None,
    }
}
fn response_kind_str(value: ClarificationGateResponseKind) -> &'static str {
    match value {
        ClarificationGateResponseKind::Yes => "yes",
        ClarificationGateResponseKind::No => "no",
        ClarificationGateResponseKind::Unknown => "unknown",
        ClarificationGateResponseKind::NoAnswer => "no_answer",
    }
}

fn gate_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<ClarificationGate> {
    let conflict_json: String = row.get(6)?;
    let conflict_refs: Vec<String> = serde_json::from_str(&conflict_json).unwrap_or_default();
    let response_kind: Option<String> = row.get(14)?;
    let resolution: String = row.get(17)?;
    let scope_type: Option<String> = row.get(23)?;
    let scope_id: Option<String> = row.get(24)?;
    Ok(ClarificationGate {
        id: row.get(0)?,
        task_tree_id: row.get(1)?,
        action_ref: row.get(2)?,
        action_reversibility: row.get(3)?,
        action_impact: row.get(4)?,
        claim_version_ref: row.get(5)?,
        conflict_refs,
        trigger_code: row.get(7)?,
        question_text: row.get(8)?,
        anchor_text: row.get(9)?,
        channel: row.get(10)?,
        asked_at: row.get(11)?,
        expires_at: row.get(12)?,
        default_action: row.get(13)?,
        response: ClarificationGateResponse {
            kind: response_kind.as_deref().and_then(parse_response_kind),
            text_ref: row.get(15)?,
            answered_at: row.get(16)?,
        },
        resolution: parse_resolution(&resolution),
        policy_version: row.get(18)?,
        recipient: row.get(19)?,
        blocking: row.get::<_, i64>(20)? != 0,
        answer_effect: row.get(21)?,
        never_ask_config_ref: row.get(22)?,
        scope: match (scope_type, scope_id) {
            (Some(kind), Some(id)) => Some(ScopeRef { kind: parse_scope_kind(&kind), id }),
            _ => None,
        },
        created_at: row.get(25)?,
        updated_at: row.get(26)?,
    })
}

fn gate_by_id(conn: &Connection, id: &str) -> Result<Option<ClarificationGate>, DomainErrorInfo> {
    conn.query_row(&format!("SELECT {GATE_COLUMNS} FROM clarification_gates WHERE id = ?1"), [id], gate_from_row)
        .optional()
        .map_err(|err| db_read(&err))
}

fn gate_visible(conn: &Connection, ctx: &CallCtx, gate: &ClarificationGate) -> bool {
    gate.scope.as_ref().is_none_or(|scope| actor_can_read(conn, &ctx.actor, scope))
}
fn gate_writable(conn: &Connection, ctx: &CallCtx, gate: &ClarificationGate) -> bool {
    gate.scope.as_ref().is_none_or(|scope| actor_can_write(conn, &ctx.actor, scope))
}

fn suppressed_gate(conn: &Connection, ids: &mut IdBag, ctx: &CallCtx, scope: Option<&ScopeRef>, reason: &str, outcome: &str, now: &str) -> Result<ClarificationGateRequestResult, DomainErrorInfo> {
    let _ = ctx;
    let id = ids.next()?;
    let decision = insert_policy_decision(conn, NewDecision {
        id, kind: PolicyDecisionKind::ClarificationGate, decision_code: format!("clarification_gate_{reason}"), applied: false,
        policy_version: PROMOTION_POLICY_VERSION.to_string(), logical_id: None, memory_version_id: None,
        from_version_id: None, to_version_id: None, from: None, to: None,
        trigger_kind: "clarification_gate".to_string(), trigger_ref: None, evidence_refs: vec![],
        reason: format!("clarification gate not shown: {reason}"), pinned_protected: false, autonomy_scale: None, scope: scope.cloned(),
    }, now)?;
    Ok(ClarificationGateRequestResult {
        created: false, reason: reason.to_string(), gate: None, blocking: false, question_shown: false,
        action_outcome: outcome.to_string(), default_action: CLARIFICATION_GATE_DEFAULT_ACTION.to_string(), audit_id: decision.id,
    })
}

fn update_gate_outcome(conn: &Connection, id: &str, resolution: ClarificationGateResolution, response_kind: Option<&str>, text_ref: Option<&str>, answered_at: Option<&str>, answer_effect: &str, now: &str) -> Result<ClarificationGate, DomainErrorInfo> {
    conn.execute(
        "UPDATE clarification_gates SET resolution = ?1, response_kind = ?2, response_text_ref = ?3, response_answered_at = ?4, answer_effect = ?5, updated_at = ?6 WHERE id = ?7",
        params![resolution_str(resolution), response_kind, text_ref, answered_at, answer_effect, now, id],
    ).map_err(|err| db_write(&err))?;
    gate_by_id(conn, id)?.ok_or_else(|| error(DomainErrorCode::Internal, "clarification gate was not persisted"))
}

fn request_clarification_gate(conn: &Connection, input: ClarificationGateRequest, ctx: &CallCtx, ids: &mut IdBag, now_dt: chrono::DateTime<Utc>, now: &str) -> Result<ClarificationGateRequestResult, DomainErrorInfo> {
    if let Some(scope) = &input.scope {
        validate_scope(scope)?;
        if !actor_can_write(conn, &ctx.actor, scope) {
            return Err(forbidden("clarification gate scope is not authorized"));
        }
    }
    let scope = input.scope.clone();
    let task_tree_id = input.task_tree_id.trim().to_string();
    let action_ref = input.action_ref.trim().to_string();
    let claim_version_ref = input.claim_version_ref.trim().to_string();
    let anchor_text = input.anchor_text.trim().to_string();
    let never_ask = input.never_ask.unwrap_or(true);
    if never_ask {
        return suppressed_gate(conn, ids, ctx, scope.as_ref(), "never_ask_enabled", "safe_fallback", now);
    }
    if task_tree_id.is_empty() || action_ref.is_empty() || claim_version_ref.is_empty() || anchor_text.is_empty() {
        return suppressed_gate(conn, ids, ctx, scope.as_ref(), "invalid_request", "safe_fallback", now);
    }
    if input.conflict_type == "factual" {
        return suppressed_gate(conn, ids, ctx, scope.as_ref(), "factual_conflict_never_asks", "safe_fallback", now);
    }
    if !CLARIFICATION_GATE_ELIGIBLE_CONFLICT_TYPES.contains(&input.conflict_type.as_str()) {
        return suppressed_gate(conn, ids, ctx, scope.as_ref(), "conflict_type_not_eligible", "safe_fallback", now);
    }
    if input.action_reversibility != "irreversible" {
        return suppressed_gate(conn, ids, ctx, scope.as_ref(), "action_reversible_not_blocked", "reversible_allowed", now);
    }
    if input.action_impact != "high" {
        return suppressed_gate(conn, ids, ctx, scope.as_ref(), "action_not_high_impact", "safe_fallback", now);
    }
    if input.high_confidence != Some(true) {
        return suppressed_gate(conn, ids, ctx, scope.as_ref(), "not_high_confidence", "safe_fallback", now);
    }
    if input.no_safe_default != Some(true) {
        return suppressed_gate(conn, ids, ctx, scope.as_ref(), "safe_default_exists", "safe_fallback", now);
    }
    if !input.conflicting_authority.as_deref().is_some_and(|value| CLARIFICATION_GATE_EXPLICIT_AUTHORITIES.contains(&value)) {
        return suppressed_gate(conn, ids, ctx, scope.as_ref(), "conflicting_authority_not_explicit_normative", "safe_fallback", now);
    }
    let channel = input.channel.as_deref().map(str::trim).unwrap_or("").to_string();
    if channel.is_empty() {
        return suppressed_gate(conn, ids, ctx, scope.as_ref(), "no_host_ui", "safe_fallback", now);
    }
    // Expire stale pending gates for this task tree, then count only gates that still consume the
    // one-gate budget: confirmed gates and live pending/unconfirmed gates. Expired, closed and
    // blocked gates are terminal non-consent and may be followed by a fresh explicit request.
    conn.execute(
        "UPDATE clarification_gates SET resolution = 'expired', answer_effect = 'timeout_is_not_consent_skip_irreversible', updated_at = ?1 WHERE resolution = 'pending' AND task_tree_id = ?2 AND expires_at <= ?1",
        params![now, &task_tree_id],
    ).map_err(|err| db_write(&err))?;
    let count: i64 = conn
        .query_row("SELECT COUNT(*) FROM clarification_gates WHERE task_tree_id = ?1 AND (resolution = 'confirmed' OR (resolution IN ('pending', 'unconfirmed') AND expires_at > ?2))", params![&task_tree_id, now], |row| row.get(0))
        .map_err(|err| db_read(&err))?;
    if count >= 1 {
        return suppressed_gate(conn, ids, ctx, scope.as_ref(), "task_tree_limit_reached", "safe_fallback", now);
    }
    let expires_at = match input.expires_at.as_deref().map(str::trim).filter(|value| !value.is_empty()) {
        Some(value) => {
            let parsed = timeutil::parse_iso(value).ok_or_else(|| invalid("clarification gate expiresAt must be an ISO timestamp"))?;
            timeutil::format_iso(parsed)
        }
        None => timeutil::format_iso(now_dt + ChronoDuration::milliseconds(CLARIFICATION_GATE_DEFAULT_TTL_MS)),
    };
    let conflict_refs: Vec<String> = input.conflict_refs.clone().unwrap_or_default().into_iter().filter(|entry| !entry.trim().is_empty()).take(64).map(|entry| entry.chars().take(MAX_REF_CHARS).collect()).collect();
    let trigger_code = input.trigger_code.as_deref().map(str::trim).filter(|value| !value.is_empty()).map(|value| value.chars().take(128).collect::<String>()).unwrap_or_else(|| "irreversible_high_impact_normative_conflict".to_string());
    let recipient = input.recipient.as_deref().map(str::trim).filter(|value| !value.is_empty()).map(|value| value.chars().take(128).collect::<String>()).unwrap_or_else(|| "owner".to_string());
    let gate_id = ids.next()?;
    let conflict_json = serde_json::to_string(&conflict_refs).unwrap_or_else(|_| "[]".to_string());
    conn.execute(
        "INSERT INTO clarification_gates(id, task_tree_id, action_ref, action_reversibility, action_impact, claim_version_ref, conflict_refs_json, trigger_code, question_text, anchor_text, channel, asked_at, expires_at, default_action, response_kind, response_text_ref, response_answered_at, resolution, policy_version, recipient, blocking, answer_effect, never_ask_config_ref, scope_type, scope_id, created_at, updated_at) VALUES (?1, ?2, ?3, 'irreversible', 'high', ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, NULL, NULL, NULL, 'pending', ?13, ?14, 1, 'awaiting_response_no_action_yet', ?15, ?16, ?17, ?10, ?10)",
        params![
            gate_id, task_tree_id, action_ref, claim_version_ref, conflict_json, trigger_code, CLARIFICATION_GATE_QUESTION_TEXT,
            anchor_text, channel, now, expires_at, CLARIFICATION_GATE_DEFAULT_ACTION, CLARIFICATION_GATE_POLICY_VERSION,
            recipient, CLARIFICATION_GATE_NEVER_ASK_CONFIG_REF, scope.as_ref().map(|s| scope_kind_str(s.kind).to_string()), scope.as_ref().map(|s| s.id.clone()),
        ],
    ).map_err(|err| db_write(&err))?;
    let decision_id = ids.next()?;
    insert_policy_decision(conn, NewDecision {
        id: decision_id.clone(), kind: PolicyDecisionKind::ClarificationGate, decision_code: "clarification_gate_created".to_string(), applied: true,
        policy_version: PROMOTION_POLICY_VERSION.to_string(), logical_id: None, memory_version_id: None,
        from_version_id: None, to_version_id: None, from: None, to: None,
        trigger_kind: "clarification_gate".to_string(), trigger_ref: Some(gate_id.clone()), evidence_refs: vec![],
        reason: "optional normative clarification gate created; action blocked pending an explicit yes".to_string(),
        pinned_protected: false, autonomy_scale: None, scope: scope.clone(),
    }, now)?;
    let gate = gate_by_id(conn, &gate_id)?.ok_or_else(|| error(DomainErrorCode::Internal, "clarification gate was not persisted"))?;
    Ok(ClarificationGateRequestResult {
        created: true, reason: "gate_created".to_string(), gate: Some(gate), blocking: true, question_shown: true,
        action_outcome: "pending".to_string(), default_action: CLARIFICATION_GATE_DEFAULT_ACTION.to_string(), audit_id: decision_id,
    })
}

fn respond_clarification_gate(conn: &Connection, id: &str, input: ClarificationGateResponseInput, ctx: &CallCtx, ids: &mut IdBag, now_dt: chrono::DateTime<Utc>, now: &str) -> Result<ClarificationGate, DomainErrorInfo> {
    let gate = gate_by_id(conn, id)?.ok_or_else(|| error(DomainErrorCode::MemoryNotFound, "clarification gate not found"))?;
    if !gate_writable(conn, ctx, &gate) {
        return Err(forbidden("clarification gate is not authorized"));
    }
    if gate.resolution != ClarificationGateResolution::Pending {
        return Ok(gate);
    }
    if timeutil::parse_iso(&gate.expires_at).is_some_and(|expires| expires <= now_dt) {
        return update_gate_outcome(conn, id, ClarificationGateResolution::Expired, None, None, None, "timeout_is_not_consent_skip_irreversible", now);
    }
    let text_ref = input.text_ref.as_deref().map(str::trim).filter(|value| !value.is_empty()).map(|value| value.chars().take(512).collect::<String>());
    let kind = input.kind;
    let answered_at = now;
    let (resolution, answer_effect) = match kind {
        ClarificationGateResponseKind::Yes => (ClarificationGateResolution::Confirmed, "yes_confirms_normative_conflict_only"),
        ClarificationGateResponseKind::No => (ClarificationGateResolution::Blocked, "no_blocks_action_and_triggers_revision"),
        ClarificationGateResponseKind::Unknown => (ClarificationGateResolution::Unconfirmed, "unknown_is_not_consent_safe_fallback"),
        ClarificationGateResponseKind::NoAnswer => (ClarificationGateResolution::Unconfirmed, "no_answer_is_not_consent_safe_fallback"),
    };
    let updated = update_gate_outcome(conn, id, resolution, Some(response_kind_str(kind)), text_ref.as_deref(), Some(answered_at), answer_effect, now)?;
    let id_decision = ids.next()?;
    let (decision_code, applied, reason) = match kind {
        ClarificationGateResponseKind::Yes => ("clarification_gate_answered_yes", true, "yes confirms the normative conflict; the irreversible action may be released"),
        ClarificationGateResponseKind::No => ("clarification_gate_answered_no", true, "no blocks the action and triggers revision"),
        other => (if other == ClarificationGateResponseKind::Unknown { "clarification_gate_answered_unknown" } else { "clarification_gate_answered_no_answer" }, false, "not a confirmation; the irreversible action must not execute (safe fallback/safe stop)"),
    };
    insert_policy_decision(conn, NewDecision {
        id: id_decision, kind: PolicyDecisionKind::ClarificationGate, decision_code: decision_code.to_string(), applied,
        policy_version: PROMOTION_POLICY_VERSION.to_string(), logical_id: None, memory_version_id: None,
        from_version_id: None, to_version_id: None, from: None, to: None,
        trigger_kind: "clarification_gate".to_string(), trigger_ref: Some(id.to_string()), evidence_refs: vec![],
        reason: reason.to_string(), pinned_protected: false, autonomy_scale: None, scope: updated.scope.clone(),
    }, now)?;
    Ok(updated)
}

fn expire_clarification_gates(conn: &Connection, ctx: &CallCtx, now: &str) -> Result<Vec<ClarificationGate>, DomainErrorInfo> {
    let mut statement = conn
        .prepare(&format!("SELECT {GATE_COLUMNS} FROM clarification_gates WHERE resolution = 'pending' AND expires_at <= ?1 ORDER BY id ASC"))
        .map_err(|err| db_read(&err))?;
    let rows = statement
        .query_map([now], gate_from_row)
        .map_err(|err| db_read(&err))?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|err| db_read(&err))?;
    let mut out = Vec::new();
    for gate in rows {
        if !gate_writable(conn, ctx, &gate) {
            continue;
        }
        out.push(update_gate_outcome(conn, &gate.id, ClarificationGateResolution::Expired, None, None, None, "timeout_is_not_consent_skip_irreversible", now)?);
    }
    Ok(out)
}

fn close_clarification_gate(conn: &Connection, id: &str, ctx: &CallCtx, now: &str) -> Result<ClarificationGate, DomainErrorInfo> {
    let gate = gate_by_id(conn, id)?.ok_or_else(|| error(DomainErrorCode::MemoryNotFound, "clarification gate not found"))?;
    if !gate_writable(conn, ctx, &gate) {
        return Err(forbidden("clarification gate is not authorized"));
    }
    if gate.resolution != ClarificationGateResolution::Pending {
        return Ok(gate);
    }
    update_gate_outcome(conn, id, ClarificationGateResolution::Closed, None, None, None, "closed_is_not_consent_safe_fallback", now)
}

fn get_clarification_gate(conn: &Connection, id: &str, ctx: &CallCtx) -> Result<Option<ClarificationGate>, DomainErrorInfo> {
    if id.trim().is_empty() {
        return Ok(None);
    }
    let gate = gate_by_id(conn, id)?;
    Ok(gate.filter(|gate| gate_visible(conn, ctx, gate)))
}

fn list_clarification_gates(conn: &Connection, filter: &ClarificationGateFilter, ctx: &CallCtx) -> Result<Vec<ClarificationGate>, DomainErrorInfo> {
    let mut clauses: Vec<&str> = Vec::new();
    let mut values: Vec<rusqlite::types::Value> = Vec::new();
    if let Some(task_tree_id) = &filter.task_tree_id {
        clauses.push("task_tree_id = ?");
        values.push(rusqlite::types::Value::Text(task_tree_id.clone()));
    }
    if let Some(resolution) = filter.resolution {
        clauses.push("resolution = ?");
        values.push(rusqlite::types::Value::Text(resolution_str(resolution).to_string()));
    }
    let limit = filter.limit.filter(|value| *value > 0).map(|value| value.min(1000)).unwrap_or(200) as i64;
    let clause = if clauses.is_empty() { String::new() } else { format!(" WHERE {}", clauses.join(" AND ")) };
    let sql = format!("SELECT {GATE_COLUMNS} FROM clarification_gates{clause} ORDER BY created_at ASC, rowid ASC LIMIT ?");
    values.push(rusqlite::types::Value::Integer(limit));
    let mut statement = conn.prepare(&sql).map_err(|err| db_read(&err))?;
    let rows = statement
        .query_map(rusqlite::params_from_iter(values.iter()), gate_from_row)
        .map_err(|err| db_read(&err))?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|err| db_read(&err))?;
    Ok(rows.into_iter().filter(|gate| gate_visible(conn, ctx, gate)).take(limit as usize).collect())
}

fn zero_question_policy(never_ask: Option<bool>) -> ZeroQuestionPolicy {
    let never_ask = never_ask.unwrap_or(true);
    ZeroQuestionPolicy {
        never_ask,
        candidate_approval_queue: "removed".to_string(),
        candidate_approval_required: false,
        clarification_gate_enabled: !never_ask,
        clarification_gate_conflict_types: CLARIFICATION_GATE_ELIGIBLE_CONFLICT_TYPES.iter().map(|value| value.to_string()).collect(),
        question_text: CLARIFICATION_GATE_QUESTION_TEXT.to_string(),
        max_per_task_tree: 1,
        default_action: CLARIFICATION_GATE_DEFAULT_ACTION.to_string(),
        never_ask_config_ref: CLARIFICATION_GATE_NEVER_ASK_CONFIG_REF.to_string(),
    }
}

// ---------------------------------------------------------------------------
// Legacy candidate/disputed audit + one-shot deterministic reclassification
// ---------------------------------------------------------------------------

fn legacy_audit_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<LegacyPolicyAudit> {
    let tier: String = row.get(3)?;
    let governance: String = row.get(4)?;
    let validity: String = row.get(5)?;
    Ok(LegacyPolicyAudit {
        id: row.get(0)?,
        commitment_id: row.get(1)?,
        legacy_status: row.get(2)?,
        mapped_evidence_tier: parse_tier(&tier),
        mapped_governance: parse_governance(&governance),
        mapped_validity: parse_validity(&validity),
        requires_user_confirmation: row.get::<_, i64>(6)? != 0,
        audit_revision_count: row.get::<_, i64>(7)?.max(0) as u32,
        policy_version: row.get(8)?,
        migrated_at: row.get(9)?,
    })
}

fn list_legacy_audits(conn: &Connection, legacy_status: Option<&str>) -> Result<Vec<LegacyPolicyAudit>, DomainErrorInfo> {
    let columns = "id, commitment_id, legacy_status, mapped_evidence_tier, mapped_governance, mapped_validity, requires_user_confirmation, audit_revision_count, policy_version, migrated_at";
    let mut out = Vec::new();
    match legacy_status {
        Some(status) => {
            let mut statement = conn.prepare(&format!("SELECT {columns} FROM memory_policy_legacy_audits WHERE legacy_status = ?1 ORDER BY migrated_at ASC, id ASC")).map_err(|err| db_read(&err))?;
            let rows = statement.query_map([status], legacy_audit_from_row).map_err(|err| db_read(&err))?;
            for row in rows { out.push(row.map_err(|err| db_read(&err))?); }
        }
        None => {
            let mut statement = conn.prepare(&format!("SELECT {columns} FROM memory_policy_legacy_audits ORDER BY migrated_at ASC, id ASC")).map_err(|err| db_read(&err))?;
            let rows = statement.query_map([], legacy_audit_from_row).map_err(|err| db_read(&err))?;
            for row in rows { out.push(row.map_err(|err| db_read(&err))?); }
        }
    }
    Ok(out)
}

fn require_console(ctx: &CallCtx) -> Result<(), DomainErrorInfo> {
    if ctx.actor.roles.iter().any(|role| role == "owner-console") {
        Ok(())
    } else {
        Err(forbidden("legacy policy migration is an owner-console operation"))
    }
}

fn migrate_legacy_policy_state(conn: &Connection, now: &str) -> Result<LegacyPolicyMigrationReport, DomainErrorInfo> {
    let mut statement = conn
        .prepare("SELECT id, status, evidence_id FROM commitments WHERE status IN ('candidate', 'disputed') ORDER BY id ASC")
        .map_err(|err| db_read(&err))?;
    let rows = statement
        .query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, Option<String>>(2)?)))
        .map_err(|err| db_read(&err))?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|err| db_read(&err))?;
    let scanned = rows.len() as u32;
    let mut migrated = 0u32;
    let mut already_migrated = 0u32;
    let mut by_status: BTreeMap<String, u32> = BTreeMap::new();
    for (id, status, evidence_id) in rows {
        let audit_id = format!("legacy_audit:{id}");
        let found: Option<String> = conn
            .query_row("SELECT id FROM memory_policy_legacy_audits WHERE id = ?1", [&audit_id], |row| row.get(0))
            .optional()
            .map_err(|err| db_read(&err))?;
        if found.is_some() {
            already_migrated += 1;
            continue;
        }
        let revision_count: i64 = conn
            .query_row("SELECT COUNT(*) FROM commitment_revisions WHERE commitment_id = ?1", [&id], |row| row.get(0))
            .map_err(|err| db_read(&err))?;
        let (mapped_tier, mapped_governance) = if status == "disputed" {
            (MemoryEvidenceTier::Provisional, MemoryGovernance::Disputed)
        } else if evidence_id.is_none() {
            (MemoryEvidenceTier::Candidate, MemoryGovernance::Active)
        } else {
            (MemoryEvidenceTier::Provisional, MemoryGovernance::Active)
        };
        conn.execute(
            "INSERT INTO memory_policy_legacy_audits(id, commitment_id, legacy_status, mapped_evidence_tier, mapped_governance, mapped_validity, requires_user_confirmation, audit_revision_count, policy_version, migrated_at) VALUES (?1, ?2, ?3, ?4, ?5, 'current', 0, ?6, ?7, ?8)",
            params![audit_id, id, status, tier_str(mapped_tier), governance_str(mapped_governance), revision_count, PROMOTION_POLICY_VERSION, now],
        ).map_err(|err| db_write(&err))?;
        // Deterministic per-legacy-row decision id: migration scans an unbounded ledger and must
        // not consume a fixed host id pool (previously a 32-row cap that rolled the whole batch back).
        let decision_id = format!("pdec_legacy:{id}");
        insert_policy_decision(conn, NewDecision {
            id: decision_id, kind: PolicyDecisionKind::LegacyMigration, decision_code: format!("legacy_{status}_migrated"), applied: true,
            policy_version: PROMOTION_POLICY_VERSION.to_string(), logical_id: None, memory_version_id: None,
            from_version_id: None, to_version_id: None, from: None, to: None,
            trigger_kind: "legacy_migration".to_string(), trigger_ref: Some(id.clone()), evidence_refs: vec![],
            reason: format!("legacy {status} commitment reclassified without a user click; original audit preserved"),
            pinned_protected: false, autonomy_scale: None, scope: None,
        }, now)?;
        migrated += 1;
        *by_status.entry(status).or_insert(0) += 1;
    }
    Ok(LegacyPolicyMigrationReport { scanned, migrated, already_migrated, by_status, audits: list_legacy_audits(conn, None)? })
}

// ---------------------------------------------------------------------------
// Reads and dispatch
// ---------------------------------------------------------------------------

fn policy_state_for(conn: &Connection, memory_version_id: &str, ctx: &CallCtx) -> Result<Option<PolicyState>, DomainErrorInfo> {
    if memory_version_id.trim().is_empty() {
        return Ok(None);
    }
    let Some(info) = (match resolve_version_ref(conn, memory_version_id)? {
        VersionRefResolution::Current(id) | VersionRefResolution::Stale(id) => load_commitment_info(conn, &id)?,
        VersionRefResolution::Missing => None,
    }) else {
        return Ok(None);
    };
    if !actor_can_read(conn, &ctx.actor, &info.scope) {
        return Ok(None);
    }
    let state = read_state_row(conn, &info)?;
    let counts = read_counts(conn, &info.id)?;
    let recall_eligible = state.governance == MemoryGovernance::Active
        && state.validity == MemoryValidity::Current
        && state.evidence_tier != MemoryEvidenceTier::Candidate
        && info.status == "active";
    Ok(Some(PolicyState {
        memory_version_id: info.id.clone(),
        logical_id: info.id,
        evidence_tier: state.evidence_tier,
        governance: state.governance,
        validity: state.validity,
        recall_eligible,
        pinned: state.pinned,
        independent_verification_paths: counts.verification_paths,
        independent_evidence_keys: counts.independent_evidence_keys,
        reuse_successes: counts.reuse_successes,
        negative_evidence_count: counts.negative_evidence,
    }))
}

fn list_evidence(conn: &Connection, filter: &PolicyEvidenceFilter, ctx: &CallCtx) -> Result<Vec<PromotionEvidenceRecord>, DomainErrorInfo> {
    let mut clauses: Vec<&str> = Vec::new();
    let mut values: Vec<rusqlite::types::Value> = Vec::new();
    if let Some(memory_version_id) = &filter.memory_version_id {
        clauses.push("memory_version_id = ?");
        values.push(rusqlite::types::Value::Text(strip_version_ref(memory_version_id).to_string()));
    }
    if let Some(logical_id) = &filter.logical_id {
        clauses.push("logical_id = ?");
        values.push(rusqlite::types::Value::Text(logical_id.clone()));
    }
    if let Some(kind) = filter.kind {
        clauses.push("evidence_kind = ?");
        values.push(rusqlite::types::Value::Text(evidence_kind_str(kind).to_string()));
    }
    let limit = filter.limit.filter(|value| *value > 0).map(|value| value.min(1000)).unwrap_or(500) as i64;
    let clause = if clauses.is_empty() { String::new() } else { format!(" WHERE {}", clauses.join(" AND ")) };
    values.push(rusqlite::types::Value::Integer(limit));
    let sql = format!("SELECT {EVIDENCE_COLUMNS} FROM promotion_evidence{clause} ORDER BY created_at ASC, rowid ASC LIMIT ?");
    let mut statement = conn.prepare(&sql).map_err(|err| db_read(&err))?;
    let rows = statement
        .query_map(rusqlite::params_from_iter(values.iter()), evidence_from_row)
        .map_err(|err| db_read(&err))?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|err| db_read(&err))?;
    Ok(rows.into_iter().filter(|row| actor_can_read(conn, &ctx.actor, &row.scope)).take(limit as usize).collect())
}

fn list_decisions(conn: &Connection, filter: &PolicyDecisionFilter, ctx: &CallCtx) -> Result<Vec<PolicyDecision>, DomainErrorInfo> {
    let mut clauses: Vec<&str> = Vec::new();
    let mut values: Vec<rusqlite::types::Value> = Vec::new();
    if let Some(kind) = filter.kind {
        clauses.push("decision_kind = ?");
        values.push(rusqlite::types::Value::Text(decision_kind_str(kind).to_string()));
    }
    if let Some(decision_code) = &filter.decision_code {
        clauses.push("decision_code = ?");
        values.push(rusqlite::types::Value::Text(decision_code.clone()));
    }
    if let Some(logical_id) = &filter.logical_id {
        clauses.push("logical_id = ?");
        values.push(rusqlite::types::Value::Text(logical_id.clone()));
    }
    if let Some(memory_version_id) = &filter.memory_version_id {
        clauses.push("memory_version_id = ?");
        values.push(rusqlite::types::Value::Text(strip_version_ref(memory_version_id).to_string()));
    }
    if let Some(trigger_kind) = &filter.trigger_kind {
        clauses.push("trigger_kind = ?");
        values.push(rusqlite::types::Value::Text(trigger_kind.clone()));
    }
    if let Some(scope) = &filter.scope {
        validate_scope(scope)?;
        if !actor_can_read(conn, &ctx.actor, scope) {
            return Err(forbidden("policy decision scope is not authorized"));
        }
        clauses.push("scope_type = ?");
        values.push(rusqlite::types::Value::Text(scope_kind_str(scope.kind).to_string()));
        clauses.push("scope_id = ?");
        values.push(rusqlite::types::Value::Text(scope.id.clone()));
    }
    if let Some(applied) = filter.applied {
        clauses.push("applied = ?");
        values.push(rusqlite::types::Value::Integer(if applied { 1 } else { 0 }));
    }
    let limit = filter.limit.filter(|value| *value > 0).map(|value| value.min(1000)).unwrap_or(200) as i64;
    let clause = if clauses.is_empty() { String::new() } else { format!(" WHERE {}", clauses.join(" AND ")) };
    values.push(rusqlite::types::Value::Integer(limit));
    let sql = format!("SELECT {DECISION_COLUMNS} FROM policy_decisions{clause} ORDER BY created_at DESC, rowid DESC LIMIT ?");
    let mut statement = conn.prepare(&sql).map_err(|err| db_read(&err))?;
    let rows = statement
        .query_map(rusqlite::params_from_iter(values.iter()), decision_from_row)
        .map_err(|err| db_read(&err))?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|err| db_read(&err))?;
    Ok(rows
        .into_iter()
        .filter(|row| row.scope.as_ref().is_none_or(|scope| actor_can_read(conn, &ctx.actor, scope)))
        .take(limit as usize)
        .collect())
}

fn list_autonomy_audit(conn: &Connection, filter: &AutonomyBudgetAuditFilter, ctx: &CallCtx) -> Result<Vec<PolicyDecision>, DomainErrorInfo> {
    let decisions = list_decisions(conn, &PolicyDecisionFilter {
        kind: Some(PolicyDecisionKind::AutonomyBudget),
        scope: filter.scope.clone(),
        limit: filter.limit,
        ..PolicyDecisionFilter::default()
    }, ctx)?;
    let Some(source) = filter.source.as_deref().filter(|value| !value.is_empty()) else {
        return Ok(decisions);
    };
    let needle = serde_json::to_string(source).unwrap_or_else(|_| format!("\"{source}\""));
    let prefix = format!("[{needle}");
    Ok(decisions.into_iter().filter(|decision| decision.trigger_ref.as_deref().is_some_and(|value| value == needle || value.starts_with(&prefix))).collect())
}

pub(crate) fn is_read_only(request: &MemoryPromotionRequest) -> bool {
    matches!(
        request,
        MemoryPromotionRequest::ListEvidence { .. }
            | MemoryPromotionRequest::GetPolicyState { .. }
            | MemoryPromotionRequest::ListDecisions { .. }
            | MemoryPromotionRequest::GetAutonomyState { .. }
            | MemoryPromotionRequest::ListAutonomyAudit { .. }
            | MemoryPromotionRequest::GetClarificationGate { .. }
            | MemoryPromotionRequest::ListClarificationGates { .. }
            | MemoryPromotionRequest::GetZeroQuestionPolicy { .. }
            | MemoryPromotionRequest::ListLegacyPolicyAudits { .. }
    )
}

fn dispatch(conn: &Connection, request: MemoryPromotionRequest, ctx: &CallCtx, runtime: CallRuntime, control: &JobControl) -> Result<MemoryPromotionResult, DomainErrorInfo> {
    let now_dt = runtime.clock_now()?;
    let now = timeutil::format_iso(now_dt);
    let mut ids = runtime.ids();
    control.checkpoint()?;
    let result = match request {
        MemoryPromotionRequest::RecordEvidence { input } => {
            let evidence_result = act_on_evidence(conn, &mut ids, input, ctx, now_dt, &now)?;
            MemoryPromotionResult { evidence_result: Some(evidence_result), ..MemoryPromotionResult::ok() }
        }
        MemoryPromotionRequest::ListEvidence { filter } => {
            MemoryPromotionResult { evidence_list: Some(list_evidence(conn, &filter, ctx)?), ..MemoryPromotionResult::ok() }
        }
        MemoryPromotionRequest::GetPolicyState { memory_version_id } => {
            MemoryPromotionResult { policy_state: policy_state_for(conn, &memory_version_id, ctx)?, ..MemoryPromotionResult::ok() }
        }
        MemoryPromotionRequest::ListDecisions { filter } => {
            MemoryPromotionResult { decisions: Some(list_decisions(conn, &filter, ctx)?), ..MemoryPromotionResult::ok() }
        }
        MemoryPromotionRequest::ReportAutonomyState { input } => {
            let state = report_autonomy_state(conn, input, ctx, &mut ids, &now)?;
            MemoryPromotionResult { autonomy_state: Some(state), ..MemoryPromotionResult::ok() }
        }
        MemoryPromotionRequest::GetAutonomyState { scope, source } => {
            validate_scope(&scope)?;
            if !actor_can_read(conn, &ctx.actor, &scope) {
                return Err(forbidden("autonomy scope is not authorized"));
            }
            let state = get_autonomy_state(conn, &scope, source.as_deref(), &now)?;
            MemoryPromotionResult { autonomy_state: Some(state), ..MemoryPromotionResult::ok() }
        }
        MemoryPromotionRequest::ApplyAutonomyBudgetWindow { input } => {
            let window = evaluate_autonomy_budget_window(&input);
            let state = report_autonomy_state(conn, AutonomyStateInput {
                scope: input.scope.clone(),
                source: input.source.clone(),
                autonomy_scale: window.autonomy_scale,
                reliability_lcb: window.reliability_lcb,
                harm_rate: window.harm_rate,
                freeze_factor: Some(window.freeze_factor),
                reliability_threshold: Some(DEFAULT_AUTONOMY_RELIABILITY_THRESHOLD),
                harm_rate_pause_threshold: Some(AUTONOMY_HARM_RATE_PAUSE_THRESHOLD),
                window_key: Some(input.window_key.clone()),
            }, ctx, &mut ids, &now)?;
            MemoryPromotionResult { autonomy_window: Some(AutonomyBudgetWindowApplyResult { window, state }), ..MemoryPromotionResult::ok() }
        }
        MemoryPromotionRequest::FeedAutonomyWindow { scope, source, window_key, rollback_rate, calibration_drift, freeze_factor, frozen, limit } => {
            let applied = feed_autonomy_window(conn, scope, source, window_key, rollback_rate, calibration_drift, freeze_factor, frozen, limit, ctx, &mut ids, &now)?;
            MemoryPromotionResult { autonomy_window: Some(applied), ..MemoryPromotionResult::ok() }
        }
        MemoryPromotionRequest::ListAutonomyAudit { filter } => {
            MemoryPromotionResult { decisions: Some(list_autonomy_audit(conn, &filter, ctx)?), ..MemoryPromotionResult::ok() }
        }
        MemoryPromotionRequest::RequestClarificationGate { input } => {
            let result = request_clarification_gate(conn, input, ctx, &mut ids, now_dt, &now)?;
            MemoryPromotionResult { clarification_request: Some(result), ..MemoryPromotionResult::ok() }
        }
        MemoryPromotionRequest::RespondClarificationGate { id, input } => {
            let gate = respond_clarification_gate(conn, &id, input, ctx, &mut ids, now_dt, &now)?;
            MemoryPromotionResult { clarification_gate: Some(gate), ..MemoryPromotionResult::ok() }
        }
        MemoryPromotionRequest::ExpireClarificationGates => {
            MemoryPromotionResult { clarification_gates: Some(expire_clarification_gates(conn, ctx, &now)?), ..MemoryPromotionResult::ok() }
        }
        MemoryPromotionRequest::CloseClarificationGate { id } => {
            let gate = close_clarification_gate(conn, &id, ctx, &now)?;
            MemoryPromotionResult { clarification_gate: Some(gate), ..MemoryPromotionResult::ok() }
        }
        MemoryPromotionRequest::GetClarificationGate { id } => {
            MemoryPromotionResult { clarification_gate: get_clarification_gate(conn, &id, ctx)?, ..MemoryPromotionResult::ok() }
        }
        MemoryPromotionRequest::ListClarificationGates { filter } => {
            MemoryPromotionResult { clarification_gates: Some(list_clarification_gates(conn, &filter, ctx)?), ..MemoryPromotionResult::ok() }
        }
        MemoryPromotionRequest::GetZeroQuestionPolicy { never_ask } => {
            MemoryPromotionResult { zero_question_policy: Some(zero_question_policy(never_ask)), ..MemoryPromotionResult::ok() }
        }
        MemoryPromotionRequest::ListLegacyPolicyAudits { legacy_status } => {
            require_console(ctx)?;
            MemoryPromotionResult { legacy_audits: Some(list_legacy_audits(conn, legacy_status.as_deref())?), ..MemoryPromotionResult::ok() }
        }
        MemoryPromotionRequest::MigrateLegacyPolicyState => {
            require_console(ctx)?;
            MemoryPromotionResult { legacy_report: Some(migrate_legacy_policy_state(conn, &now)?), ..MemoryPromotionResult::ok() }
        }
    };
    control.checkpoint()?;
    Ok(result)
}

/// Read-only promotion queries: reader connection, no BEGIN IMMEDIATE, no write lock.
pub(crate) fn execute_promotion_read(conn: &Connection, request: MemoryPromotionRequest, ctx: &CallCtx, runtime: CallRuntime, control: &JobControl) -> Result<MemoryPromotionResult, DomainErrorInfo> {
    if !is_read_only(&request) {
        return Err(error(DomainErrorCode::Internal, "write promotion request reached a read connection"));
    }
    dispatch(conn, request, ctx, runtime, control)
}

pub(crate) fn execute_promotion(conn: &mut Connection, request: MemoryPromotionRequest, ctx: &CallCtx, runtime: CallRuntime, control: &JobControl) -> Result<MemoryPromotionResult, DomainErrorInfo> {
    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate).map_err(|err| db_write(&err))?;
    let result = dispatch(&tx, request, ctx, runtime, control)?;
    control.checkpoint()?;
    tx.commit().map_err(|err| db_write(&err))?;
    Ok(result)
}

/// World experiment writeback: record hard verification evidence for the experiment's verified
/// hypothesis commitments inside the experiment's own transaction. Thin alias of the single
/// promotion-evidence writer so experiment outcomes follow exactly the same ladder rules.
pub(crate) fn record_experiment_evidence_in_tx(
    conn: &Connection,
    ids: &mut IdBag,
    input: PromotionEvidenceInput,
    ctx: &CallCtx,
    now_dt: chrono::DateTime<Utc>,
    now: &str,
) -> Result<PromotionEvidenceResult, DomainErrorInfo> {
    act_on_evidence(conn, ids, input, ctx, now_dt, now)
}
