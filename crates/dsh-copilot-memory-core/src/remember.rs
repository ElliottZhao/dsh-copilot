//! Minimal candidate remember path used by the #69 vertical slice. Governance/auto-activation stays closed.
use crate::error::{self, error};
use crate::recall::{COMMITMENT_COLUMNS, commitment_from_row, kind_text, record_for_commitment};
use crate::runtime::{CallRuntime, JobControl};
use crate::safety::{bounded_text, contains_secret_like_text, hash_text};
use crate::scopes::{actor_authorizes, parse_scope_kind, resolve_mutations_scope, scope_kind_str};
use crate::timeutil;
use dsh_copilot_contracts::core::{CallCtx, ScopeRef};
use dsh_copilot_contracts::error::{DomainErrorCode, DomainErrorInfo};
use dsh_copilot_contracts::memory::{MemoryRememberRequest, MemoryRememberResult, RememberInput};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};

const MAX_CONTENT_CHARS: usize = 4_000;
const MAX_STORED_CHARS: usize = 500;
const EXCERPT_CHARS: usize = 240;
const GENERATOR_VERSION: &str = "dsh-copilot-memory/governance-1";
const POLICY_VERSION: &str = "memory-governance/v2";
const POLICY_ID: &str = "memory.governance";

pub(crate) fn execute_remember(conn: &mut Connection, request: MemoryRememberRequest, ctx: &CallCtx, runtime: CallRuntime, control: &JobControl) -> Result<MemoryRememberResult, DomainErrorInfo> {
    match request {
        MemoryRememberRequest::Proposal { .. } => Err(error(DomainErrorCode::Unsupported, "memory proposal auto-activation is not implemented in this slice")),
        MemoryRememberRequest::Candidate { input } => remember_candidate(conn, &input, ctx, runtime, control),
    }
}

fn valid_evidence_refs(conn: &Connection, refs: &[String], ctx: &CallCtx) -> Result<Vec<String>, DomainErrorInfo> {
    let mut out: Vec<String> = Vec::new();
    for reference in refs {
        if reference.is_empty() || reference.chars().count() > 128 || reference.contains('\0') {
            return Err(error::invalid("evidenceRefs must contain up to 8 bounded evidence ids"));
        }
        if out.contains(reference) { continue; }
        let found: Option<(String, String, String)> = conn
            .query_row("SELECT scope_type, scope_id, sensitivity FROM evidence WHERE id = ?1", [reference], |row| {
                Ok((row.get(0)?, row.get(1)?, row.get(2)?))
            })
            .optional()
            .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
        let Some((scope_type, scope_id, sensitivity)) = found else {
            return Err(error::invalid("an evidence reference is unavailable in the caller scope"));
        };
        let scope = ScopeRef { kind: parse_scope_kind(&scope_type), id: scope_id };
        if !actor_authorizes(&ctx.actor, &scope) || sensitivity == "secret" {
            return Err(error::invalid("an evidence reference is unavailable in the caller scope"));
        }
        out.push(reference.clone());
    }
    Ok(out)
}

fn remember_candidate(conn: &mut Connection, input: &RememberInput, ctx: &CallCtx, runtime: CallRuntime, control: &JobControl) -> Result<MemoryRememberResult, DomainErrorInfo> {
    control.checkpoint()?;
    let content = input.content.trim();
    if content.is_empty() {
        return Err(error::invalid("content must be a non-empty string"));
    }
    if content.chars().count() > MAX_CONTENT_CHARS {
        return Err(error::invalid("content is too long"));
    }
    if contains_secret_like_text(content) {
        return Err(error(DomainErrorCode::MemoryContentBlocked, "content looks like a credential or secret and is not stored"));
    }
    if let Some(confidence) = input.confidence {
        if !(0.0..=1.0).contains(&confidence) {
            return Err(error::invalid("confidence must be a number between 0 and 1"));
        }
    }
    let scope = resolve_mutations_scope(&input.scope, &ctx.actor)?;
    let predicate = match input.predicate.as_deref().map(str::trim) {
        Some(value) if value.is_empty() => None,
        Some(value) => {
            if value.chars().count() > 200 {
                return Err(error::invalid("predicate must be a bounded string"));
            }
            if contains_secret_like_text(value) {
                return Err(error(DomainErrorCode::MemoryContentBlocked, "predicate looks like a credential and is not stored"));
            }
            Some(value.to_string())
        }
        None => None,
    };
    let refs = match input.evidence_refs.as_deref() {
        Some(refs) if refs.len() > 8 => return Err(error::invalid("evidenceRefs must contain up to 8 bounded evidence ids")),
        Some(refs) => valid_evidence_refs(conn, refs, ctx)?,
        None => Vec::new(),
    };
    let now_dt = runtime.clock_now()?;
    let now = timeutil::format_iso(now_dt);
    let stored = bounded_text(content, MAX_STORED_CHARS);
    let excerpt = bounded_text(&stored, EXCERPT_CHARS);
    let scope_type = scope_kind_str(scope.kind);
    let scope_id = scope.id.as_str();
    let mut ids = runtime.ids();

    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    control.checkpoint()?;
    let mut evidence_ids = refs;
    let primary_evidence_id = if evidence_ids.is_empty() {
        let evidence_id = ids.next()?;
        let evidence_content = bounded_text(content, MAX_STORED_CHARS);
        let session_or_principal = ctx.actor.scopes.iter().find(|scope| scope.id.len() > 0 && matches!(scope.kind, dsh_copilot_contracts::core::ScopeKind::Session)).map(|scope| scope.id.clone()).unwrap_or_else(|| ctx.actor.principal.id.clone());
        let source_ref = format!("manual:{}#{}", session_or_principal, evidence_id);
        tx.execute(
            "INSERT INTO evidence(id, scope_type, scope_id, source_kind, source_session_id, source_event_seq, source_message_id, source_ref, excerpt, content_hash, occurred_at, recorded_at, source_trust, sensitivity, retention_status, created_at) VALUES (?1, ?2, ?3, 'manual_candidate', NULL, NULL, NULL, ?4, ?5, ?6, NULL, ?7, 'model_submitted', 'normal', 'active', ?7)",
            params![evidence_id, scope_type, scope_id, source_ref, evidence_content, hash_text(&evidence_content), now],
        )
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
        evidence_ids.push(evidence_id.clone());
        evidence_id
    } else {
        evidence_ids[0].clone()
    };
    let record_id = ids.next()?;
    let derivation_json = serde_json::json!({
        "origin": "model_submitted",
        "generatorVersion": GENERATOR_VERSION,
        "premiseIds": [],
        "inference": false
    }).to_string();
    tx.execute(
        "INSERT INTO commitments(id, kind, status, scope_type, scope_id, content, excerpt, content_hash, evidence_id, source_trust, policy_version, generator_version, confidence, entrenchment, salience, user_confirmed, valid_from, valid_to, asserted_at, recorded_at, updated_at, supersedes_id, superseded_by_id, reason, predicate, policy_id, sensitivity, retention_status, retention_policy, derivation_json) VALUES (?1, ?2, 'candidate', ?3, ?4, ?5, ?6, ?7, ?8, 'model_submitted', ?9, ?10, ?11, NULL, NULL, 0, ?12, NULL, ?12, ?12, ?12, NULL, NULL, 'remember_candidate', ?13, ?14, 'normal', 'active', 'indefinite', ?15)",
        params![record_id, kind_text(input.kind), scope_type, scope_id, stored, excerpt, hash_text(&stored), primary_evidence_id, POLICY_VERSION, GENERATOR_VERSION, input.confidence, now, predicate, POLICY_ID, derivation_json],
    )
    .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    for (index, evidence_id) in evidence_ids.iter().enumerate() {
        let relation = if index == 0 { "primary" } else { "supporting" };
        tx.execute(
            "INSERT OR IGNORE INTO commitment_evidence(commitment_id, evidence_id, relation, linked_at) VALUES (?1, ?2, ?3, ?4)",
            params![record_id, evidence_id, relation, now],
        )
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    }
    let snapshot_json = serde_json::json!({
        "status": "candidate",
        "content": stored,
        "scope": format!("{}:{}", scope_type, scope_id)
    }).to_string();
    tx.execute(
        "INSERT INTO commitment_revisions(commitment_id, revision, from_status, to_status, reason, actor, policy_version, generator_version, at, snapshot_json, policy_id, decision_code, details_json) VALUES (?1, 1, NULL, 'candidate', 'remember_candidate', 'system', ?2, ?3, ?4, ?5, ?6, NULL, NULL)",
        params![record_id, POLICY_VERSION, GENERATOR_VERSION, now, snapshot_json, POLICY_ID],
    )
    .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    // Keep derived indexes in the same transaction as the authoritative commitment write.
    crate::retrieval::fts::index_commitment(&tx, &record_id, &stored, &excerpt)
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory retrieval index write failed"))?;
    crate::retrieval::graph::sync_graph_if_needed(&tx)
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory retrieval index write failed"))?;
    crate::store::index_commitment(&tx, &record_id, &hash_text(&stored), &now)?;
    control.checkpoint()?;
    tx.commit().map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;

    let row = conn
        .query_row(&format!("SELECT {COMMITMENT_COLUMNS} FROM commitments WHERE id = ?1"), [&record_id], commitment_from_row)
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger read failed"))?;
    let record = record_for_commitment(conn, &row, now_dt)?;
    Ok(MemoryRememberResult { accepted: true, record: Some(record), code: None, reason: None })
}
