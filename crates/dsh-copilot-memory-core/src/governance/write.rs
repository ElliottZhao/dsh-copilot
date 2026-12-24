//! Candidate/proposal creation, evidence ladder checks and conflict-aware write adjudication.
use crate::error::{self, error};
use crate::governance::conflicts::{
    adjudication_id, adjudication_json, classify_source_class, is_authoritative_tool_source, scope_label,
    IncomingParty,
};
use crate::governance::policy::{
    evaluate_auto_activation, get_predicate_policy, ActivationDecision, AutoActivationFacts, PredicatePolicy,
    GOVERNANCE_POLICY_ID, GOVERNANCE_POLICY_VERSION, UNCONTROLLED_POLICY_ID,
};
use crate::governance::store::{
    append_revision, find_cross_scope_conflicts, find_same_scope_conflicts, insert_evidence,
    insert_evidence_link, load_commitment, record_with_rev, NewEvidence, NewRevision,
};
use crate::recall::{kind_text, CommitmentRowData};
use crate::runtime::{CallRuntime, JobControl};
use crate::safety::{bounded_text, contains_secret_like_text, hash_text};
use crate::scopes::{actor_can_read, parse_scope_kind, resolve_mutations_scope, scope_kind_str};
use crate::timeutil;
use dsh_copilot_contracts::core::{CallCtx, ScopeRef};
use dsh_copilot_contracts::error::{DomainErrorCode, DomainErrorInfo};
use dsh_copilot_contracts::memory::{
    MemoryKind, MemoryProposalInput, MemoryRememberRequest, MemoryRememberResult, MemorySensitivity,
    RememberInput,
};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde_json::{json, Value};

const MAX_CONTENT_CHARS: usize = 4_000;
const MAX_STORED_CHARS: usize = 500;
const EXCERPT_CHARS: usize = 240;
const GENERATOR_VERSION: &str = "dsh-copilot-memory/governance-1";
const POLICY_VERSION: &str = "memory-governance/v2";

fn kind_text_value(kind: MemoryKind) -> String { kind_text(kind).to_string() }
fn sensitivity_text(sensitivity: MemorySensitivity) -> &'static str {
    match sensitivity { MemorySensitivity::Normal => "normal", MemorySensitivity::Private => "private", MemorySensitivity::Secret => "secret" }
}
fn parse_sensitivity(value: &str) -> MemorySensitivity {
    match value { "private" => MemorySensitivity::Private, "secret" => MemorySensitivity::Secret, _ => MemorySensitivity::Normal }
}

struct EvidenceInfo {
    id: String,
    scope: ScopeRef,
    sensitivity: String,
    source_trust: String,
    excerpt: String,
    occurred_at: Option<String>,
}

fn load_evidence_info(conn: &Connection, id: &str) -> Result<Option<EvidenceInfo>, DomainErrorInfo> {
    conn.query_row(
        "SELECT id, scope_type, scope_id, sensitivity, source_trust, excerpt, occurred_at FROM evidence WHERE id = ?1",
        [id], |row| Ok(EvidenceInfo {
            id: row.get(0)?, scope: ScopeRef { kind: parse_scope_kind(&row.get::<_, String>(1)?), id: row.get(2)? },
            sensitivity: row.get(3)?, source_trust: row.get(4)?, excerpt: row.get(5)?, occurred_at: row.get(6)?,
        }),
    ).optional().map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger read failed"))
}

fn validate_reference_shape(refs: &[String]) -> Result<(), DomainErrorInfo> {
    if refs.len() > 8 || refs.iter().any(|id| id.is_empty() || id.len() > 128 || id.contains('\0')) {
        return Err(error::invalid("evidenceRefs must contain up to 8 bounded evidence ids"));
    }
    Ok(())
}

fn candidate_evidence_refs(conn: &Connection, refs: &[String], ctx: &CallCtx) -> Result<Vec<EvidenceInfo>, DomainErrorInfo> {
    validate_reference_shape(refs)?;
    let mut out = Vec::new();
    for reference in refs {
        if out.iter().any(|entry: &EvidenceInfo| entry.id == *reference) { continue; }
        let Some(info) = load_evidence_info(conn, reference)? else {
            return Err(error::invalid("an evidence reference is unavailable in the caller scope"));
        };
        if !actor_can_read(conn, &ctx.actor, &info.scope) || info.sensitivity == "secret" || contains_secret_like_text(&info.excerpt) {
            return Err(error::invalid("an evidence reference is unavailable in the caller scope"));
        }
        out.push(info);
    }
    Ok(out)
}

fn proposal_evidence_refs(conn: &Connection, refs: &[String], scope: &ScopeRef) -> Result<Vec<EvidenceInfo>, DomainErrorInfo> {
    validate_reference_shape(refs)?;
    let mut out = Vec::new();
    for reference in refs {
        if out.iter().any(|entry: &EvidenceInfo| entry.id == *reference) { continue; }
        let Some(info) = load_evidence_info(conn, reference)? else {
            return Err(error(DomainErrorCode::MemoryNotFound, "referenced evidence was not found"));
        };
        if info.scope != *scope {
            return Err(error(DomainErrorCode::MemoryScopeInvalid, "referenced evidence is not in the requested scope"));
        }
        if info.sensitivity == "secret" || contains_secret_like_text(&info.excerpt) {
            return Err(error(DomainErrorCode::MemoryContentBlocked, "referenced evidence is secret and cannot be linked"));
        }
        out.push(info);
    }
    Ok(out)
}

struct WriteDecision {
    status: &'static str,
    reason: String,
    response_code: Option<DomainErrorCode>,
    activation: ActivationDecision,
    adjudication: Option<Value>,
    update_targets: Vec<(CommitmentRowData, String)>,
    decision_code: Option<String>,
    details: Value,
}

fn blocked(decision: &mut ActivationDecision, reason_code: &str, message: &str, predicate: Option<&str>, policy: Option<&PredicatePolicy>) {
    decision.requested = true;
    decision.outcome = "blocked".to_string();
    decision.activated = false;
    decision.code = Some("MEMORY_AUTO_ACTIVATION_BLOCKED".to_string());
    decision.reason = reason_code.to_string();
    decision.reasons = vec![crate::governance::policy::ActivationReason { code: reason_code.to_string(), message: message.to_string() }];
    decision.predicate = policy.map(|p| p.predicate.to_string()).or_else(|| predicate.map(str::to_string));
    decision.policy_version = policy.map(|p| p.version.to_string());
}

struct AdjudicateInput<'a> {
    conn: &'a Connection,
    record_id: &'a str,
    kind: MemoryKind,
    content: &'a str,
    excerpt: &'a str,
    scope: &'a ScopeRef,
    predicate: Option<&'a str>,
    policy: Option<&'a PredicatePolicy>,
    origin: &'a str,
    source_trust: &'a str,
    evidence_trusts: &'a [String],
    evidence_count: usize,
    sensitivity: MemorySensitivity,
    decision: ActivationDecision,
    valid_from: Option<&'a str>,
    valid_to: Option<&'a str>,
    asserted_at: &'a str,
    now: &'a str,
    user_reason: Option<&'a str>,
    default_reason: &'a str,
    allow_authoritative_update: bool,
    never_ask: bool,
}

fn incoming<'a>(input: &'a AdjudicateInput<'a>, status: &'a str) -> IncomingParty<'a> {
    IncomingParty {
        id: input.record_id, kind: input.kind, status, content: input.content, excerpt: input.excerpt,
        source_trust: input.source_trust, valid_from: input.valid_from, valid_to: input.valid_to,
        asserted_at: input.asserted_at, recorded_at: input.now,
    }
}

fn adjudicate_write(input: &AdjudicateInput<'_>, actor: &dsh_copilot_contracts::core::Actor) -> Result<WriteDecision, DomainErrorInfo> {
    let mut decision = input.decision.clone();
    let cross_scope = find_cross_scope_conflicts(input.conn, input.kind, input.content, input.predicate, input.scope, actor, None)?;
    if !cross_scope.is_empty() {
        if decision.activated {
            blocked(&mut decision, "cross_scope_conflict", "cross-scope conflict with an existing commitment; existing records were not overwritten", input.predicate, input.policy);
        }
        let adj_id = adjudication_id(input.now, "system", "cross_scope_dispute", input.record_id, &cross_scope[0].id);
        let reason = "cross-scope conflict with an existing commitment; existing records were not overwritten".to_string();
        let adjudication = adjudication_json(
            &adj_id, input.scope, input.predicate, input.policy, None, "cross_scope_dispute", &reason,
            &cross_scope, incoming(input, "disputed"), "system", input.now, false, true, None, None,
        );
        let details = json!({ "activation": decision, "conflict": "MEMORY_SCOPE_CONFLICT", "adjudication": adjudication });
        return Ok(WriteDecision {
            status: "disputed", reason: "cross_scope_conflict".to_string(), response_code: Some(DomainErrorCode::MemoryScopeConflict),
            activation: decision, adjudication: Some(adjudication), update_targets: Vec::new(),
            decision_code: Some("cross_scope_conflict".to_string()), details,
        });
    }

    let same_scope = find_same_scope_conflicts(input.conn, input.kind, input.content, input.predicate, input.scope, None)?;
    let verified_evidence = input.evidence_count > 0 && !input.evidence_trusts.is_empty()
        && input.evidence_trusts.iter().all(|trust| is_authoritative_tool_source(trust));
    let policy = input.policy;
    let authoritative_policy = policy.is_some_and(|p| p.time_semantics == "state" && p.cardinality == "functional" && p.conflict_policy == "authoritative-update");
    let incoming_authoritative = input.allow_authoritative_update
        && classify_source_class(input.source_trust, Some(input.origin)) == "authoritative_tool"
        && authoritative_policy
        && input.sensitivity == MemorySensitivity::Normal
        && verified_evidence
        && !crate::governance::policy::looks_speculative_or_question(input.content);

    if !same_scope.is_empty() {
        let all_existing_active = same_scope.iter().all(|row| row.status == "active");
        let existing_authoritative = same_scope.iter().any(|row| classify_source_class(&row.source_trust, None) == "authoritative_tool");
        if incoming_authoritative && all_existing_active && !existing_authoritative {
            let policy = policy.expect("authoritative policy present");
            let activation = ActivationDecision {
                requested: true, outcome: "activated".to_string(), activated: true, code: None,
                reason: format!("authoritative_update:{}@{}", policy.predicate, policy.version), reasons: Vec::new(),
                predicate: Some(policy.predicate.to_string()), policy_version: Some(policy.version.to_string()),
            };
            let mut update_targets = Vec::new();
            for row in &same_scope {
                let mut closing = input.valid_from.unwrap_or(input.now).to_string();
                if let (Some(old_from), Some(candidate)) = (row.valid_from.as_deref(), timeutil::parse_iso(&closing)) {
                    if timeutil::parse_iso(old_from).is_some_and(|from| candidate < from) { closing = input.now.to_string(); }
                }
                if let (Some(old_to), Some(candidate)) = (row.valid_to.as_deref(), timeutil::parse_iso(&closing)) {
                    if timeutil::parse_iso(old_to).is_some_and(|to| to < candidate) { closing = old_to.to_string(); }
                }
                update_targets.push((row.clone(), closing));
            }
            let adj_id = adjudication_id(input.now, "system", "authoritative_update", input.record_id, &same_scope[0].id);
            let adjudication = adjudication_json(
                &adj_id, input.scope, input.predicate, Some(policy), None, "authoritative_update",
                "authoritative_tool_observation_update", &same_scope, incoming(input, "active"), "system", input.now,
                false, false, Some(input.record_id), Some(&same_scope.iter().map(|row| row.id.clone()).collect::<Vec<_>>()),
            );
            let details = json!({
                "activation": activation, "conflict": Value::Null, "adjudication": adjudication,
                "update": {
                    "previousIds": same_scope.iter().map(|row| row.id.clone()).collect::<Vec<_>>(),
                    "nextId": input.record_id,
                    "previousValidTo": same_scope.iter().map(|row| row.valid_to.clone()).collect::<Vec<_>>(),
                    "closedValidTo": update_targets.iter().map(|(_, closing)| closing.clone()).collect::<Vec<_>>(),
                }
            });
            return Ok(WriteDecision {
                status: "active", reason: activation.reason.clone(), response_code: None, activation, adjudication: Some(adjudication),
                update_targets, decision_code: Some("authoritative_update".to_string()), details,
            });
        }

        let active_existing: Vec<&CommitmentRowData> = same_scope.iter().filter(|row| row.status == "active").collect();
        let incoming_class = classify_source_class(input.source_trust, Some(input.origin));
        let same_priority = incoming_class != "low_trust" || active_existing.iter().any(|row| classify_source_class(&row.source_trust, None) == incoming_class);
        let clarification_requested = same_priority && !input.never_ask;
        let reason = if clarification_requested {
            "same_priority_conflict_requires_clarification"
        } else if same_priority {
            "same_priority_conflict_disputed_without_asking"
        } else {
            "low_trust_conflict_disputed"
        };
        if decision.activated {
            if clarification_requested { blocked(&mut decision, "same_priority_conflict", "a conflicting current commitment exists; clarification is required instead of latest-wins", input.predicate, input.policy); }
            else if same_priority { blocked(&mut decision, "same_priority_conflict_never_ask", "a conflicting current commitment exists; never-ask is active, so the claim stays disputed without asking", input.predicate, input.policy); }
            else { blocked(&mut decision, "low_trust_conflict", "a low-trust claim conflicts with a current commitment and stays disputed", input.predicate, input.policy); }
        }
        let adj_id = adjudication_id(input.now, "system", if clarification_requested { "clarification_requested" } else { "dispute" }, input.record_id, &same_scope[0].id);
        let adjudication = adjudication_json(
            &adj_id, input.scope, input.predicate, input.policy, None,
            if clarification_requested { "clarification_requested" } else { "dispute" }, reason,
            &same_scope, incoming(input, "disputed"), "system", input.now, clarification_requested, true, None, None,
        );
        let details = json!({ "activation": decision, "conflict": "CONFLICT", "adjudication": adjudication });
        return Ok(WriteDecision {
            status: "disputed", reason: reason.to_string(), response_code: Some(DomainErrorCode::Conflict),
            activation: decision, adjudication: Some(adjudication), update_targets: Vec::new(),
            decision_code: Some(if clarification_requested { "conflict_clarification_requested" } else { "conflict_disputed" }.to_string()),
            details,
        });
    }

    if incoming_authoritative {
        let policy = policy.expect("authoritative policy present");
        let activation = ActivationDecision {
            requested: true, outcome: "activated".to_string(), activated: true, code: None,
            reason: format!("authoritative_observation:{}@{}", policy.predicate, policy.version), reasons: Vec::new(),
            predicate: Some(policy.predicate.to_string()), policy_version: Some(policy.version.to_string()),
        };
        let details = json!({ "activation": activation, "conflict": Value::Null });
        return Ok(WriteDecision {
            status: "active", reason: activation.reason.clone(), response_code: None, activation, adjudication: None,
            update_targets: Vec::new(), decision_code: Some("authoritative_observation".to_string()), details,
        });
    }

    let status = if decision.activated { "active" } else { "candidate" };
    let reason = if decision.activated {
        decision.reason.clone()
    } else if decision.requested {
        format!("auto_activation_blocked:{}", decision.reasons.iter().map(|entry| entry.code.clone()).collect::<Vec<_>>().join(","))
    } else {
        input.user_reason.map(str::to_string).unwrap_or_else(|| input.default_reason.to_string())
    };
    let decision_code = if decision.requested {
        Some(if decision.activated { "auto_activated" } else { "auto_activation_blocked" }.to_string())
    } else { None };
    let details = json!({ "activation": decision, "conflict": Value::Null });
    Ok(WriteDecision {
        status, reason, response_code: None, activation: decision, adjudication: None, update_targets: Vec::new(),
        decision_code, details,
    })
}

struct NewCommitment<'a> {
    id: &'a str,
    kind: MemoryKind,
    scope: &'a ScopeRef,
    content: &'a str,
    excerpt: &'a str,
    evidence_id: &'a str,
    source_trust: &'a str,
    status: &'a str,
    reason: &'a str,
    now: &'a str,
    asserted_at: &'a str,
    user_confirmed: bool,
    predicate: Option<&'a str>,
    policy_id: &'a str,
    policy_version: &'a str,
    sensitivity: MemorySensitivity,
    retention_policy: Option<&'a str>,
    derivation_json: &'a str,
    confidence: Option<f64>,
    entrenchment: Option<f64>,
    salience: Option<f64>,
    valid_from: Option<&'a str>,
    valid_to: Option<&'a str>,
    supersedes_id: Option<&'a str>,
    extra_evidence: &'a [(String, String)],
    actor: &'a str,
    decision_code: Option<&'a str>,
    details: &'a Value,
}

fn insert_commitment(conn: &Connection, input: &NewCommitment<'_>) -> Result<u32, DomainErrorInfo> {
    let scope_type = scope_kind_str(input.scope.kind);
    let valid_from = input.valid_from.unwrap_or(input.now);
    conn.execute(
        "INSERT INTO commitments(id, kind, status, scope_type, scope_id, content, excerpt, content_hash, evidence_id, source_trust, policy_version, generator_version, confidence, entrenchment, salience, user_confirmed, valid_from, valid_to, asserted_at, recorded_at, updated_at, supersedes_id, superseded_by_id, reason, predicate, policy_id, sensitivity, retention_status, retention_policy, derivation_json) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?20, ?21, NULL, ?22, ?23, ?24, ?25, 'active', ?26, ?27)",
        params![
            input.id, kind_text_value(input.kind), input.status, scope_type, input.scope.id,
            input.content, input.excerpt, hash_text(input.content), input.evidence_id, input.source_trust,
            input.policy_version, GENERATOR_VERSION, input.confidence, input.entrenchment, input.salience,
            if input.user_confirmed { 1 } else { 0 }, valid_from, input.valid_to, input.asserted_at, input.now,
            input.supersedes_id, input.reason, input.predicate, input.policy_id, sensitivity_text(input.sensitivity),
            input.retention_policy, input.derivation_json,
        ],
    ).map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    crate::store::index_commitment(conn, input.id, &hash_text(input.content), input.now)?;
    // Retrieval derived indexes are updated in the same governance transaction as the ledger row.
    crate::retrieval::fts::index_commitment(conn, input.id, input.content, input.excerpt)
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory retrieval index write failed"))?;
    crate::retrieval::graph::sync_graph_if_needed(conn)
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory retrieval index write failed"))?;
    insert_evidence_link(conn, input.id, input.evidence_id, "primary", input.now)?;
    for (evidence_id, relation) in input.extra_evidence {
        if evidence_id != input.evidence_id { insert_evidence_link(conn, input.id, evidence_id, relation, input.now)?; }
    }
    let row_for_revision = CommitmentRowData {
        id: input.id.to_string(), kind: kind_text_value(input.kind), status: input.status.to_string(),
        scope_type: scope_type.to_string(), scope_id: input.scope.id.clone(), content: input.content.to_string(),
        excerpt: input.excerpt.to_string(), evidence_id: Some(input.evidence_id.to_string()),
        source_trust: input.source_trust.to_string(), policy_version: input.policy_version.to_string(),
        user_confirmed: if input.user_confirmed { 1 } else { 0 }, valid_from: Some(valid_from.to_string()),
        valid_to: input.valid_to.map(str::to_string), asserted_at: input.asserted_at.to_string(),
        recorded_at: input.now.to_string(), updated_at: input.now.to_string(),
        sensitivity: sensitivity_text(input.sensitivity).to_string(), predicate: input.predicate.map(str::to_string),
        policy_id: Some(input.policy_id.to_string()), confidence: input.confidence, entrenchment: input.entrenchment,
        salience: input.salience, retention_policy: input.retention_policy.map(str::to_string),
        derivation_json: Some(input.derivation_json.to_string()), supersedes_id: input.supersedes_id.map(str::to_string),
        superseded_by_id: None, reason: Some(input.reason.to_string()), generator_version: GENERATOR_VERSION.to_string(),
        retention_status: "active".to_string(),
    };
    append_revision(conn, &row_for_revision, NewRevision {
        from_status: None, to_status: input.status, reason: input.reason, actor: input.actor, at: input.now,
        policy_version: input.policy_version, generator_version: GENERATOR_VERSION, policy_id: Some(input.policy_id),
        decision_code: input.decision_code, details: Some(input.details),
    })
}

fn session_or_principal(ctx: &CallCtx) -> String {
    ctx.actor.scopes.iter().find(|scope| scope.kind == dsh_copilot_contracts::core::ScopeKind::Session)
        .map(|scope| scope.id.clone()).unwrap_or_else(|| ctx.actor.principal.id.clone())
}

fn execute_candidate(conn: &mut Connection, input: &RememberInput, ctx: &CallCtx, runtime: CallRuntime, control: &JobControl) -> Result<MemoryRememberResult, DomainErrorInfo> {
    control.checkpoint()?;
    let content = input.content.trim();
    if content.is_empty() { return Err(error::invalid("content must be a non-empty string")); }
    if content.chars().count() > MAX_CONTENT_CHARS { return Err(error::invalid("content is too long")); }
    if contains_secret_like_text(content) {
        return Err(error(DomainErrorCode::MemoryContentBlocked, "content looks like a credential or secret and is not stored"));
    }
    if let Some(confidence) = input.confidence {
        if !(0.0..=1.0).contains(&confidence) { return Err(error::invalid("confidence must be a number between 0 and 1")); }
    }
    let scope = resolve_mutations_scope(conn, &input.scope, &ctx.actor)?;
    let predicate = match input.predicate.as_deref().map(str::trim) {
        Some(value) if value.is_empty() => None,
        Some(value) => {
            if value.chars().count() > 200 { return Err(error::invalid("predicate must be a bounded string")); }
            if contains_secret_like_text(value) { return Err(error(DomainErrorCode::MemoryContentBlocked, "predicate looks like a credential and is not stored")); }
            Some(value.to_string())
        }
        None => None,
    };
    let refs = candidate_evidence_refs(conn, input.evidence_refs.as_deref().unwrap_or(&[]), ctx)?;
    let now_dt = runtime.clock_now()?;
    let now = timeutil::format_iso(now_dt);
    let stored = bounded_text(content, MAX_STORED_CHARS);
    let excerpt = bounded_text(&stored, EXCERPT_CHARS);
    let mut ids = runtime.ids();
    let evidence_id = ids.next()?;
    let record_id = ids.next()?;
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    control.checkpoint()?;
    let candidate_trusts = vec!["model_submitted".to_string()];
    let adjudication_input = AdjudicateInput {
        conn: &tx, record_id: &record_id, kind: input.kind, content: &stored, excerpt: &excerpt, scope: &scope,
        predicate: predicate.as_deref(), policy: None, origin: "model_submitted", source_trust: "model_submitted",
        evidence_trusts: &candidate_trusts, evidence_count: 1, sensitivity: MemorySensitivity::Normal,
        decision: ActivationDecision::not_requested(), valid_from: Some(&now), valid_to: None, asserted_at: &now,
        now: &now, user_reason: None, default_reason: "remember_candidate", allow_authoritative_update: false,
        never_ask: crate::policy::control::never_ask_active(&tx, now_dt.timestamp_millis()),
    };
    let decision = adjudicate_write(&adjudication_input, &ctx.actor)?;
    let source_ref = format!("manual:{}#{}", session_or_principal(ctx), evidence_id);
    let primary_excerpt = bounded_text(&stored, MAX_STORED_CHARS);
    insert_evidence(&tx, &NewEvidence {
        id: &evidence_id, scope: &scope, source_kind: "manual_candidate", source_session_id: None,
        source_ref: &source_ref, excerpt: &primary_excerpt, occurred_at: None, recorded_at: &now,
        source_trust: "model_submitted", sensitivity: "normal", retention_status: "active", created_at: &now,
    })?;
    let extra: Vec<(String, String)> = refs.iter().map(|entry| (entry.id.clone(), "supporting".to_string())).collect();
    let derivation = json!({ "origin": "model_submitted", "generatorVersion": GENERATOR_VERSION, "premiseIds": [], "inference": false }).to_string();
    insert_commitment(&tx, &NewCommitment {
        id: &record_id, kind: input.kind, scope: &scope, content: &stored, excerpt: &excerpt,
        evidence_id: &evidence_id, source_trust: "model_submitted", status: decision.status,
        reason: &decision.reason, now: &now, asserted_at: &now, user_confirmed: false,
        predicate: predicate.as_deref(), policy_id: GOVERNANCE_POLICY_ID, policy_version: POLICY_VERSION,
        sensitivity: MemorySensitivity::Normal, retention_policy: Some("indefinite"), derivation_json: &derivation,
        confidence: input.confidence, entrenchment: None, salience: None, valid_from: Some(&now), valid_to: None,
        supersedes_id: None, extra_evidence: &extra, actor: "system", decision_code: decision.decision_code.as_deref(),
        details: &decision.details,
    })?;
    control.checkpoint()?;
    tx.commit().map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    let row = load_commitment(conn, &record_id)?.ok_or_else(|| error(DomainErrorCode::MemoryLedgerUnavailable, "memory candidate was not persisted"))?;
    let record = record_with_rev(conn, &row, now_dt)?;
    Ok(MemoryRememberResult {
        accepted: true, record: Some(record), code: decision.response_code,
        reason: if decision.response_code.is_some() { Some(decision.reason) } else { None },
    })
}

fn bounded_label(value: &str, field: &str) -> Result<String, DomainErrorInfo> {
    let trimmed = value.trim();
    if trimmed.is_empty() || trimmed.chars().count() > 64 || trimmed.contains('\0') {
        return Err(error::invalid(&format!("{field} must be a non-empty bounded label")));
    }
    if contains_secret_like_text(trimmed) {
        return Err(error(DomainErrorCode::MemoryContentBlocked, "a proposal metadata field looks like a credential and is not stored"));
    }
    Ok(trimmed.to_string())
}

fn execute_proposal(conn: &mut Connection, input: &MemoryProposalInput, ctx: &CallCtx, runtime: CallRuntime, control: &JobControl) -> Result<MemoryRememberResult, DomainErrorInfo> {
    control.checkpoint()?;
    let content = input.content.trim();
    if content.is_empty() { return Err(error::invalid("content must be a non-empty string")); }
    if content.chars().count() > MAX_CONTENT_CHARS { return Err(error::invalid("content is too long")); }
    let sensitivity = input.sensitivity.unwrap_or(MemorySensitivity::Normal);
    if sensitivity == MemorySensitivity::Secret || contains_secret_like_text(content) {
        return Err(error(DomainErrorCode::MemoryContentBlocked, "content is secret or looks like a credential and is not stored"));
    }
    if let Some(confidence) = input.confidence {
        if !(0.0..=1.0).contains(&confidence) { return Err(error::invalid("confidence must be a number between 0 and 1")); }
    }
    let valid_from = crate::governance::store::parse_timestamp(input.valid_from.as_deref(), "validFrom")?;
    let valid_to = crate::governance::store::parse_timestamp(input.valid_to.as_deref(), "validTo")?;
    let asserted_at_input = crate::governance::store::parse_timestamp(input.asserted_at.as_deref(), "assertedAt")?;
    if let (Some(from), Some(to)) = (valid_from.as_deref(), valid_to.as_deref()) {
        if timeutil::parse_iso(from) > timeutil::parse_iso(to) { return Err(error::invalid("validFrom must not be after validTo")); }
    }
    let scope = resolve_mutations_scope(conn, &input.scope, &ctx.actor)?;
    let predicate = match input.predicate.as_deref().map(str::trim) {
        Some(value) if value.is_empty() => None,
        Some(value) => {
            if value.chars().count() > 200 { return Err(error::invalid("predicate must be a bounded string")); }
            if contains_secret_like_text(value) { return Err(error(DomainErrorCode::MemoryContentBlocked, "predicate looks like a credential and is not stored")); }
            Some(value.to_string())
        }
        None => None,
    };
    let raw_origin = input.origin.as_deref().map(|value| bounded_label(value, "origin")).transpose()?;
    let raw_trust = input.source_trust.as_deref().map(|value| bounded_label(value, "sourceTrust")).transpose()?;
    let origin = raw_origin.clone().unwrap_or_else(|| {
        if raw_trust.as_deref().is_some_and(is_authoritative_tool_source) { raw_trust.clone().unwrap() }
        else if raw_trust.as_deref() == Some("user_direct") { "user_direct".to_string() }
        else { "model_inference".to_string() }
    });
    let source_trust = raw_trust.clone().unwrap_or_else(|| {
        if raw_origin.as_deref().is_some_and(is_authoritative_tool_source) { raw_origin.clone().unwrap() }
        else if origin == "user_direct" { "user_direct".to_string() }
        else { "model_submitted".to_string() }
    });
    let refs = proposal_evidence_refs(conn, input.evidence_refs.as_deref().unwrap_or(&[]), &scope)?;
    let policy = predicate.as_deref().and_then(|value| get_predicate_policy(value, None));
    let policy_version = policy.map(|p| p.version.to_string()).unwrap_or_else(|| POLICY_VERSION.to_string());
    let policy_id = policy.map(|p| p.predicate.to_string()).unwrap_or_else(|| if predicate.is_none() { GOVERNANCE_POLICY_ID.to_string() } else { UNCONTROLLED_POLICY_ID.to_string() });
    let retention_policy = policy.map(|p| p.retention_policy.to_string()).unwrap_or_else(|| "indefinite".to_string());
    let now_dt = runtime.clock_now()?;
    let now = timeutil::format_iso(now_dt);
    let stored = bounded_text(content, MAX_STORED_CHARS);
    let excerpt = bounded_text(&stored, EXCERPT_CHARS);
    let evidence_trusts: Vec<String> = refs.iter().map(|entry| entry.source_trust.clone()).collect();
    let decision = if input.attempt_auto_activate.unwrap_or(false) {
        evaluate_auto_activation(&AutoActivationFacts {
            predicate: predicate.as_deref(), policy_version: None, kind: input.kind, content: &stored,
            origin: &origin, source_trust: &source_trust, sensitivity: &sensitivity,
            evidence_count: refs.len(), evidence_trusts: &evidence_trusts,
        })
    } else { ActivationDecision::not_requested() };
    let user_reason = match input.reason.as_deref() {
        Some(value) if !value.trim().is_empty() => Some(crate::governance::store::normalize_reason(value, "proposal_candidate")?),
        _ => None,
    };
    let asserted_at = asserted_at_input.clone().or_else(|| refs.iter().find_map(|entry| entry.occurred_at.clone())).unwrap_or_else(|| now.clone());
    let effective_valid_from = valid_from.clone().unwrap_or_else(|| now.clone());
    let derivation_origin = origin.clone();
    let derivation = json!({
        "origin": origin, "generatorVersion": GENERATOR_VERSION, "premiseIds": [],
        "inference": derivation_origin == "model_inference",
    }).to_string();
    let mut ids = runtime.ids();
    let record_id = ids.next()?;
    let new_evidence_id = if refs.is_empty() { Some(ids.next()?) } else { None };
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    control.checkpoint()?;
    let adjudication_input = AdjudicateInput {
        conn: &tx, record_id: &record_id, kind: input.kind, content: &stored, excerpt: &excerpt, scope: &scope,
        predicate: predicate.as_deref(), policy, origin: &origin, source_trust: &source_trust,
        evidence_trusts: &evidence_trusts, evidence_count: refs.len(), sensitivity, decision,
        valid_from: Some(&effective_valid_from), valid_to: valid_to.as_deref(), asserted_at: &asserted_at, now: &now,
        user_reason: user_reason.as_deref(), default_reason: "proposal_candidate", allow_authoritative_update: true,
        never_ask: crate::policy::control::never_ask_active(&tx, now_dt.timestamp_millis()),
    };
    let decision = adjudicate_write(&adjudication_input, &ctx.actor)?;
    let mut evidence_ids: Vec<String> = refs.iter().map(|entry| entry.id.clone()).collect();
    if let Some(evidence_id) = &new_evidence_id {
        let evidence_excerpt = bounded_text(&stored, MAX_STORED_CHARS);
        let source_ref = format!("proposal:{}#{}", session_or_principal(ctx), evidence_id);
        insert_evidence(&tx, &NewEvidence {
            id: evidence_id, scope: &scope, source_kind: "proposal_claim", source_session_id: None,
            source_ref: &source_ref, excerpt: &evidence_excerpt, occurred_at: None, recorded_at: &now,
            source_trust: &source_trust, sensitivity: sensitivity_text(sensitivity), retention_status: "active", created_at: &now,
        })?;
        evidence_ids.push(evidence_id.clone());
    }
    let primary = evidence_ids[0].clone();
    let extra: Vec<(String, String)> = evidence_ids.iter().skip(1).map(|id| (id.clone(), "supporting".to_string())).collect();
    insert_commitment(&tx, &NewCommitment {
        id: &record_id, kind: input.kind, scope: &scope, content: &stored, excerpt: &excerpt,
        evidence_id: &primary, source_trust: &source_trust, status: decision.status, reason: &decision.reason,
        now: &now, asserted_at: &asserted_at, user_confirmed: false, predicate: predicate.as_deref(),
        policy_id: &policy_id, policy_version: &policy_version, sensitivity, retention_policy: Some(&retention_policy),
        derivation_json: &derivation, confidence: input.confidence, entrenchment: None, salience: None,
        valid_from: Some(&effective_valid_from), valid_to: valid_to.as_deref(), supersedes_id: None,
        extra_evidence: &extra, actor: "system", decision_code: decision.decision_code.as_deref(), details: &decision.details,
    })?;
    for (target, closing) in &decision.update_targets {
        tx.execute("UPDATE commitments SET valid_to = ?1, updated_at = ?2 WHERE id = ?3", params![closing, now, target.id])
            .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
        let old_rev = crate::governance::store::latest_rev(&tx, &target.id)?;
        let reason = format!("authoritative_update:{}", if decision.adjudication.is_some() { "authoritative_tool_observation_update" } else { "temporal_update" });
        let details = json!({
            "adjudication": decision.adjudication, "previousValidTo": target.valid_to, "closedValidTo": closing,
            "updatedBy": record_id, "previousRevision": old_rev,
        });
        append_revision(&tx, target, NewRevision {
            from_status: Some("active"), to_status: "active", reason: &reason, actor: "system", at: &now,
            policy_version: &target.policy_version, generator_version: &target.generator_version,
            policy_id: target.policy_id.as_deref(), decision_code: Some("authoritative_update"), details: Some(&details),
        })?;
    }
    control.checkpoint()?;
    tx.commit().map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    let row = load_commitment(conn, &record_id)?.ok_or_else(|| error(DomainErrorCode::MemoryLedgerUnavailable, "memory proposal was not persisted"))?;
    let record = record_with_rev(conn, &row, now_dt)?;
    let _ = scope_label(&scope);
    Ok(MemoryRememberResult {
        accepted: true, record: Some(record), code: decision.response_code,
        reason: if decision.response_code.is_some() { Some(decision.reason) } else { None },
    })
}

pub(crate) fn execute_remember(conn: &mut Connection, request: MemoryRememberRequest, ctx: &CallCtx, runtime: CallRuntime, control: &JobControl) -> Result<MemoryRememberResult, DomainErrorInfo> {
    match request {
        MemoryRememberRequest::Candidate { input } => execute_candidate(conn, &input, ctx, runtime, control),
        MemoryRememberRequest::Proposal { input } => execute_proposal(conn, &input, ctx, runtime, control),
    }
}

pub(crate) struct NewSupersedingRecord<'a> {
    pub id: &'a str,
    pub kind: MemoryKind,
    pub scope: &'a ScopeRef,
    pub content: &'a str,
    pub excerpt: &'a str,
    pub evidence_id: &'a str,
    pub status: &'a str,
    pub reason: &'a str,
    pub now: &'a str,
    pub asserted_at: &'a str,
    pub predicate: Option<&'a str>,
    pub policy_id: &'a str,
    pub policy_version: &'a str,
    pub sensitivity: &'a str,
    pub retention_policy: Option<&'a str>,
    pub derivation_json: &'a str,
    pub confidence: Option<f64>,
    pub entrenchment: Option<f64>,
    pub salience: Option<f64>,
    pub supersedes_id: &'a str,
    pub extra_evidence: &'a [(String, String)],
    pub decision_code: &'a str,
    pub details: &'a Value,
}

/// Shared by explicit correction and supersession. Runs inside the caller's write transaction.
pub(crate) fn insert_superseding_record(conn: &Connection, input: &NewSupersedingRecord<'_>) -> Result<u32, DomainErrorInfo> {
    let sensitivity = parse_sensitivity(input.sensitivity);
    if sensitivity == MemorySensitivity::Secret {
        return Err(error(DomainErrorCode::MemoryContentBlocked, "secret corrections are not stored"));
    }
    insert_commitment(conn, &NewCommitment {
        id: input.id, kind: input.kind, scope: input.scope, content: input.content, excerpt: input.excerpt,
        evidence_id: input.evidence_id, source_trust: "user_direct", status: input.status, reason: input.reason,
        now: input.now, asserted_at: input.asserted_at, user_confirmed: true, predicate: input.predicate,
        policy_id: input.policy_id, policy_version: input.policy_version, sensitivity,
        retention_policy: input.retention_policy, derivation_json: input.derivation_json,
        confidence: input.confidence, entrenchment: input.entrenchment, salience: input.salience,
        valid_from: Some(input.now), valid_to: None, supersedes_id: Some(input.supersedes_id),
        extra_evidence: input.extra_evidence, actor: "user", decision_code: Some(input.decision_code),
        details: input.details,
    })
}

pub(crate) struct PromotedTaskInput<'a> {
    pub id: &'a str,
    pub kind: MemoryKind,
    pub scope: &'a ScopeRef,
    pub content: &'a str,
    pub excerpt: &'a str,
    pub evidence_id: &'a str,
    pub source_trust: &'a str,
    pub reason: &'a str,
    pub now: &'a str,
    pub user_confirmed: bool,
    pub task_experience_id: &'a str,
    pub details: &'a Value,
}

/// Promoted task experience creates a separate active commitment; the history row itself never activates.
pub(crate) fn insert_promoted_task_commitment(conn: &Connection, input: &PromotedTaskInput<'_>) -> Result<u32, DomainErrorInfo> {
    let derivation = json!({
        "origin": "task_experience", "generatorVersion": GENERATOR_VERSION,
        "premiseIds": [input.task_experience_id], "inference": false,
    }).to_string();
    insert_commitment(conn, &NewCommitment {
        id: input.id, kind: input.kind, scope: input.scope, content: input.content, excerpt: input.excerpt,
        evidence_id: input.evidence_id, source_trust: input.source_trust, status: "active", reason: input.reason,
        now: input.now, asserted_at: input.now, user_confirmed: input.user_confirmed, predicate: None,
        policy_id: GOVERNANCE_POLICY_ID, policy_version: POLICY_VERSION, sensitivity: MemorySensitivity::Normal,
        retention_policy: Some("indefinite"), derivation_json: &derivation, confidence: None, entrenchment: None,
        salience: None, valid_from: Some(input.now), valid_to: None, supersedes_id: None, extra_evidence: &[],
        actor: if input.user_confirmed { "user" } else { "rule" }, decision_code: Some("task_experience_promoted"),
        details: input.details,
    })
}
