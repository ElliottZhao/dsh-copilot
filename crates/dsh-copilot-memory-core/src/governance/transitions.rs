//! Governance reads and atomic lifecycle transitions (confirm/reject/retract/archive/correct/supersede/forget).
use crate::error::{self, error};
use crate::governance::conflicts::{
    adjudication_id, adjudication_json, classify_source_class, scope_label, IncomingParty,
};
use crate::governance::policy::{get_predicate_policy, GOVERNANCE_POLICY_ID, GOVERNANCE_POLICY_VERSION};
use crate::governance::store::{
    append_revision, audit_entries, find_cross_scope_conflicts, find_same_scope_conflicts,
    insert_evidence, latest_rev, load_commitment, load_visible_record, load_writable_record, normalize_reason,
    record_with_rev, NewEvidence, NewRevision,
};
use crate::governance::write::{insert_superseding_record, NewSupersedingRecord};
use crate::recall::{commitment_from_row, kind_text, parse_kind, CommitmentRowData, COMMITMENT_COLUMNS};
use crate::runtime::{CallRuntime, JobControl};
use crate::safety::{bounded_text, contains_secret_like_text, hash_text};
use crate::scopes::{actor_can_read, parse_scope_kind, scope_kind_str};
use crate::timeutil;
use dsh_copilot_contracts::core::{CallCtx, PrincipalKind, ScopeRef};
use dsh_copilot_contracts::error::{DomainErrorCode, DomainErrorInfo};
use dsh_copilot_contracts::memory::{
    ForgetRequest, MemoryForgetTarget, MemoryGovernRequest, MemoryGovernResult, MemoryRecord, MemorySensitivity, MemoryStatus,
};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde_json::{json, Value};

fn status_text(status: MemoryStatus) -> &'static str {
    match status {
        MemoryStatus::Candidate => "candidate", MemoryStatus::Active => "active", MemoryStatus::Disputed => "disputed",
        MemoryStatus::Superseded => "superseded", MemoryStatus::Retracted => "retracted", MemoryStatus::Archived => "archived",
        MemoryStatus::Rejected => "rejected",
    }
}
fn parse_status_text(value: &str) -> MemoryStatus {
    match value { "active" => MemoryStatus::Active, "disputed" => MemoryStatus::Disputed, "superseded" => MemoryStatus::Superseded, "retracted" => MemoryStatus::Retracted, "archived" => MemoryStatus::Archived, "rejected" => MemoryStatus::Rejected, _ => MemoryStatus::Candidate }
}
fn sensitivity_text(value: &str) -> &'static str {
    match value { "private" => "private", "secret" => "secret", _ => "normal" }
}

fn success(record: MemoryRecord, rev: u32, audit: Option<Vec<Value>>) -> MemoryGovernResult {
    MemoryGovernResult { ok: true, record: Some(record), records: None, deleted: None, code: None, reason: None, rev: Some(rev), audit, data: None }
}

fn check_expected_rev(conn: &Connection, id: &str, expected: Option<u32>) -> Result<u32, DomainErrorInfo> {
    let rev = latest_rev(conn, id)?;
    if let Some(expected) = expected {
        if expected != rev {
            return Err(error(DomainErrorCode::Conflict, "memory revision conflict"));
        }
    }
    Ok(rev)
}

fn load_and_finish(conn: &Connection, id: &str, now_dt: chrono::DateTime<chrono::Utc>) -> Result<MemoryGovernResult, DomainErrorInfo> {
    let row = load_commitment(conn, id)?.ok_or_else(|| error(DomainErrorCode::MemoryLedgerUnavailable, "memory record is unavailable"))?;
    let record = record_with_rev(conn, &row, now_dt)?;
    let rev = latest_rev(conn, id)?;
    let audit = audit_entries(conn, id)?;
    Ok(success(record, rev, Some(audit)))
}

fn review(conn: &Connection, scopes: Option<&[ScopeRef]>, statuses: Option<&[MemoryStatus]>, limit: Option<u32>, ctx: &CallCtx, runtime: &CallRuntime, control: &JobControl) -> Result<MemoryGovernResult, DomainErrorInfo> {
    control.checkpoint()?;
    let limit = match limit {
        Some(value) if (1..=100).contains(&value) => value as usize,
        Some(_) => return Err(error::invalid("limit must be an integer from 1 to 100")),
        None => 50,
    };
    let mut requested_scopes: Vec<(String, String)> = Vec::new();
    if let Some(scopes) = scopes {
        if scopes.is_empty() { return Err(error::invalid("scopes must contain at least one authorized scope")); }
        for scope in scopes {
            if !actor_can_read(conn, &ctx.actor, scope) { return Err(error::forbidden("requested scope is not authorized")); }
            let key = (scope_kind_str(scope.kind).to_string(), scope.id.clone());
            if !requested_scopes.contains(&key) { requested_scopes.push(key); }
        }
    }
    let wanted_statuses: Vec<String> = match statuses {
        Some(values) => values.iter().map(|value| status_text(*value).to_string()).collect(),
        None => vec!["candidate".to_string(), "disputed".to_string()],
    };
    let now_dt = runtime.clock_now()?;
    let mut statement = conn.prepare(&format!("SELECT {COMMITMENT_COLUMNS} FROM commitments ORDER BY updated_at DESC, id ASC"))
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger read failed"))?;
    let rows = statement.query_map([], commitment_from_row)
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger read failed"))?;
    let mut matched: Vec<CommitmentRowData> = Vec::new();
    let mut scanned = 0u32;
    for entry in rows {
        scanned += 1;
        if scanned % 64 == 0 { control.checkpoint()?; }
        let row = entry.map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger read failed"))?;
        let scope = ScopeRef { kind: parse_scope_kind(&row.scope_type), id: row.scope_id.clone() };
        if !actor_can_read(conn, &ctx.actor, &scope) { continue; }
        if !requested_scopes.is_empty() && !requested_scopes.contains(&(row.scope_type.clone(), row.scope_id.clone())) { continue; }
        if !wanted_statuses.contains(&row.status) { continue; }
        matched.push(row);
    }
    let total = matched.len() as u32;
    let mut records = Vec::new();
    for row in matched.into_iter().take(limit) {
        records.push(record_with_rev(conn, &row, now_dt)?);
    }
    Ok(MemoryGovernResult { ok: true, record: None, records: Some(records), deleted: None, code: None, reason: None, rev: None, audit: None, data: None })
}

fn get(conn: &Connection, id: &str, ctx: &CallCtx, runtime: &CallRuntime) -> Result<MemoryGovernResult, DomainErrorInfo> {
    let row = load_visible_record(conn, id, ctx)?;
    let now_dt = runtime.clock_now()?;
    let record = record_with_rev(conn, &row, now_dt)?;
    let rev = latest_rev(conn, id)?;
    let audit = audit_entries(conn, id)?;
    Ok(success(record, rev, Some(audit)))
}

fn normalize_transition_reason(reason: &str, fallback: &str) -> Result<String, DomainErrorInfo> {
    normalize_reason(reason, fallback)
}

fn confirm(conn: &mut Connection, id: &str, reason: &str, expected_rev: Option<u32>, ctx: &CallCtx, runtime: &CallRuntime, control: &JobControl) -> Result<MemoryGovernResult, DomainErrorInfo> {
    control.checkpoint()?;
    let now_dt = runtime.clock_now()?;
    let now = timeutil::format_iso(now_dt);
    let safe_reason = normalize_transition_reason(reason, "user_confirmed")?;
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    let row = load_writable_record(&tx, id, ctx)?;
    let _rev = check_expected_rev(&tx, id, expected_rev)?;
    if row.status == "active" {
        let record = record_with_rev(&tx, &row, now_dt)?;
        let rev = latest_rev(&tx, id)?;
        let audit = audit_entries(&tx, id)?;
        tx.commit().map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
        return Ok(success(record, rev, Some(audit)));
    }
    if row.status != "candidate" && row.status != "disputed" {
        return Err(error(DomainErrorCode::MemoryInvalidTransition, &format!("cannot confirm a {} memory", row.status)));
    }
    let scope = ScopeRef { kind: parse_scope_kind(&row.scope_type), id: row.scope_id.clone() };
    let cross = find_cross_scope_conflicts(&tx, parse_kind(&row.kind), &row.content, row.predicate.as_deref(), &scope, &ctx.actor, Some(&row.id))?;
    if !cross.is_empty() {
        let mut changed = false;
        if row.status != "disputed" {
            let reason_text = "cross-scope conflict with an existing commitment; existing records were not overwritten";
            let adj_id = adjudication_id(&now, "system", "cross_scope_dispute", &row.id, &cross[0].id);
            let incoming = IncomingParty {
                id: &row.id, kind: parse_kind(&row.kind), status: "disputed", content: &row.content, excerpt: &row.excerpt,
                source_trust: &row.source_trust, valid_from: row.valid_from.as_deref(), valid_to: row.valid_to.as_deref(),
                asserted_at: &row.asserted_at, recorded_at: &row.recorded_at,
            };
            let adjudication = adjudication_json(
                &adj_id, &scope, row.predicate.as_deref(), row.predicate.as_deref().and_then(|p| get_predicate_policy(p, Some(&row.policy_version))),
                None, "cross_scope_dispute", reason_text, &cross, incoming, "system", &now, false, true, None, None,
            );
            tx.execute("UPDATE commitments SET status = 'disputed', user_confirmed = 0, updated_at = ?1 WHERE id = ?2", params![now, row.id])
                .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
            let details = json!({
                "conflictingIds": cross.iter().map(|entry| entry.id.clone()).collect::<Vec<_>>(),
                "conflictingScopes": cross.iter().map(|entry| format!("{}:{}", entry.scope_type, entry.scope_id)).collect::<Vec<_>>(),
                "adjudication": adjudication,
            });
            append_revision(&tx, &row, NewRevision {
                from_status: Some(&row.status), to_status: "disputed", reason: "cross_scope_conflict_on_confirm", actor: "system",
                at: &now, policy_version: &row.policy_version, generator_version: &row.generator_version,
                policy_id: row.policy_id.as_deref(), decision_code: Some("cross_scope_conflict_on_confirm"), details: Some(&details),
            })?;
            changed = true;
        }
        control.checkpoint()?;
        tx.commit().map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
        let _ = changed;
        return Err(error(DomainErrorCode::MemoryScopeConflict, "cross-scope conflict with an existing commitment; existing records were not overwritten"));
    }
    let same = find_same_scope_conflicts(&tx, parse_kind(&row.kind), &row.content, row.predicate.as_deref(), &scope, Some(&row.id))?;
    let active_conflicts: Vec<CommitmentRowData> = same.iter().filter(|entry| entry.status == "active").cloned().collect();
    let mut adjudication: Option<Value> = None;
    let policy = row.predicate.as_deref().and_then(|value| get_predicate_policy(value, Some(&row.policy_version)).or_else(|| get_predicate_policy(value, None)));
    if !same.is_empty() {
        let adj_id = adjudication_id(&now, "user", "user_resolved_dispute", &row.id, &same[0].id);
        let incoming = IncomingParty {
            id: &row.id, kind: parse_kind(&row.kind), status: "active", content: &row.content, excerpt: &row.excerpt,
            source_trust: &row.source_trust, valid_from: row.valid_from.as_deref(), valid_to: row.valid_to.as_deref(),
            asserted_at: &row.asserted_at, recorded_at: &row.recorded_at,
        };
        let loser_ids: Vec<String> = active_conflicts.iter().map(|entry| entry.id.clone()).collect();
        let created = adjudication_json(
            &adj_id, &scope, row.predicate.as_deref(), policy, Some(policy.map(|p| p.conflict_policy).unwrap_or("user-correction")),
            "user_resolved_dispute", &safe_reason, &same, incoming, "user", &now, false, false, Some(&row.id), Some(&loser_ids),
        );
        let details = json!({ "adjudication": created });
        tx.execute("UPDATE commitments SET status = 'active', user_confirmed = 1, updated_at = ?1 WHERE id = ?2", params![now, row.id])
            .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
        append_revision(&tx, &row, NewRevision {
            from_status: Some(&row.status), to_status: "active", reason: &safe_reason, actor: "user", at: &now,
            policy_version: &row.policy_version, generator_version: &row.generator_version,
            policy_id: row.policy_id.as_deref(), decision_code: Some("user_resolved_dispute"), details: Some(&details),
        })?;
        for target in &active_conflicts {
            tx.execute("UPDATE commitments SET valid_to = ?1, updated_at = ?1 WHERE id = ?2", params![now, target.id])
                .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
            let target_details = json!({
                "adjudication": created, "previousValidTo": target.valid_to, "closedValidTo": now, "updatedBy": row.id,
            });
            append_revision(&tx, target, NewRevision {
                from_status: Some("active"), to_status: "active", reason: &format!("user_confirmed_replacement: {safe_reason}"),
                actor: "user", at: &now, policy_version: &target.policy_version, generator_version: &target.generator_version,
                policy_id: target.policy_id.as_deref(), decision_code: Some("user_resolved_dispute"), details: Some(&target_details),
            })?;
        }
        adjudication = Some(created);
    } else {
        tx.execute("UPDATE commitments SET status = 'active', user_confirmed = 1, updated_at = ?1 WHERE id = ?2", params![now, row.id])
            .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
        append_revision(&tx, &row, NewRevision {
            from_status: Some(&row.status), to_status: "active", reason: &safe_reason, actor: "user", at: &now,
            policy_version: &row.policy_version, generator_version: &row.generator_version,
            policy_id: row.policy_id.as_deref(), decision_code: Some("user_confirmed"), details: None,
        })?;
    }
    let _ = adjudication;
    control.checkpoint()?;
    tx.commit().map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    let finished = load_and_finish(conn, id, now_dt)?;
    // Automatic temporal reconciliation for a newly admitted active fact is fail-open and runs
    // after admission commits; the pure temporal table decides and Rust writes through.
    let _ = crate::world::auto_adjudicate_new_record(conn, id, ctx, runtime, &now);
    Ok(finished)
}

fn reject(conn: &mut Connection, id: &str, reason: &str, expected_rev: Option<u32>, ctx: &CallCtx, runtime: &CallRuntime, control: &JobControl) -> Result<MemoryGovernResult, DomainErrorInfo> {
    control.checkpoint()?;
    let now_dt = runtime.clock_now()?;
    let now = timeutil::format_iso(now_dt);
    let safe_reason = normalize_transition_reason(reason, "user_rejected")?;
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    let row = load_writable_record(&tx, id, ctx)?;
    let _ = check_expected_rev(&tx, id, expected_rev)?;
    if row.status == "rejected" {
        let record = record_with_rev(&tx, &row, now_dt)?;
        let rev = latest_rev(&tx, id)?;
        let audit = audit_entries(&tx, id)?;
        tx.commit().map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
        return Ok(success(record, rev, Some(audit)));
    }
    if row.status != "candidate" && row.status != "disputed" {
        return Err(error(DomainErrorCode::MemoryInvalidTransition, &format!("cannot reject a {} memory", row.status)));
    }
    tx.execute("UPDATE commitments SET status = 'rejected', user_confirmed = 0, updated_at = ?1 WHERE id = ?2", params![now, row.id])
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    append_revision(&tx, &row, NewRevision {
        from_status: Some(&row.status), to_status: "rejected", reason: &safe_reason, actor: "user", at: &now,
        policy_version: &row.policy_version, generator_version: &row.generator_version,
        policy_id: row.policy_id.as_deref(), decision_code: Some("user_rejected"), details: None,
    })?;
    control.checkpoint()?;
    tx.commit().map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    load_and_finish(conn, id, now_dt)
}

fn terminal(conn: &mut Connection, id: &str, target: &str, reason: &str, expected_rev: Option<u32>, ctx: &CallCtx, runtime: &CallRuntime, control: &JobControl) -> Result<MemoryGovernResult, DomainErrorInfo> {
    control.checkpoint()?;
    let now_dt = runtime.clock_now()?;
    let now = timeutil::format_iso(now_dt);
    let fallback = format!("user_{target}");
    let safe_reason = normalize_transition_reason(reason, &fallback)?;
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    let row = load_writable_record(&tx, id, ctx)?;
    let _ = check_expected_rev(&tx, id, expected_rev)?;
    let allowed: &[&str] = if target == "retracted" {
        &["candidate", "active", "disputed", "retracted"]
    } else {
        &["candidate", "active", "disputed", "superseded", "retracted", "archived"]
    };
    if !allowed.contains(&row.status.as_str()) {
        return Err(error(DomainErrorCode::MemoryInvalidTransition, &format!("cannot {target} a {} memory", row.status)));
    }
    if row.status == target {
        let record = record_with_rev(&tx, &row, now_dt)?;
        let rev = latest_rev(&tx, id)?;
        let audit = audit_entries(&tx, id)?;
        tx.commit().map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
        return Ok(success(record, rev, Some(audit)));
    }
    tx.execute("UPDATE commitments SET status = ?1, updated_at = ?2 WHERE id = ?3", params![target, now, row.id])
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    let decision = if target == "retracted" { "user_retracted" } else { "user_archived" };
    append_revision(&tx, &row, NewRevision {
        from_status: Some(&row.status), to_status: target, reason: &safe_reason, actor: "user", at: &now,
        policy_version: &row.policy_version, generator_version: &row.generator_version,
        policy_id: row.policy_id.as_deref(), decision_code: Some(decision), details: None,
    })?;
    control.checkpoint()?;
    tx.commit().map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    load_and_finish(conn, id, now_dt)
}

fn supersede(conn: &mut Connection, id: &str, content: &str, reason: &str, expected_rev: Option<u32>, ctx: &CallCtx, runtime: CallRuntime, control: &JobControl, decision: &str) -> Result<MemoryGovernResult, DomainErrorInfo> {
    control.checkpoint()?;
    let trimmed = content.trim();
    if trimmed.is_empty() || trimmed.chars().count() > 4_000 {
        return Err(error::invalid("correction content must be a non-empty bounded string"));
    }
    if contains_secret_like_text(trimmed) {
        return Err(error(DomainErrorCode::MemoryContentBlocked, "correction looks like a credential or secret and is not stored"));
    }
    let stored = bounded_text(trimmed, 500);
    let fallback = if decision == "user_correction" { "user_correction" } else { "user_supersede" };
    let safe_reason = normalize_transition_reason(reason, fallback)?;
    let now_dt = runtime.clock_now()?;
    let now = timeutil::format_iso(now_dt);
    let mut ids = runtime.ids();
    let new_evidence_id = ids.next()?;
    let new_record_id = ids.next()?;
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    let row = load_writable_record(&tx, id, ctx)?;
    let _ = check_expected_rev(&tx, id, expected_rev)?;
    if row.status != "candidate" && row.status != "active" && row.status != "disputed" {
        return Err(error(DomainErrorCode::MemoryInvalidTransition, &format!("cannot correct a {} memory", row.status)));
    }
    if stored == row.content {
        return Err(error::invalid("correction content must differ from the current content"));
    }
    let scope = ScopeRef { kind: parse_scope_kind(&row.scope_type), id: row.scope_id.clone() };
    let policy = row.predicate.as_deref().and_then(|value| get_predicate_policy(value, Some(&row.policy_version)).or_else(|| get_predicate_policy(value, None)));
    let adj_id = adjudication_id(&now, "user", decision, &new_record_id, &row.id);
    let incoming = IncomingParty {
        id: &new_record_id, kind: parse_kind(&row.kind), status: "active", content: &stored,
        excerpt: &bounded_text(&stored, 240), source_trust: "user_direct", valid_from: Some(&now), valid_to: None,
        asserted_at: &now, recorded_at: &now,
    };
    let loser_ids = vec![row.id.clone()];
    let adjudication = adjudication_json(
        &adj_id, &scope, row.predicate.as_deref(), policy, Some(policy.map(|p| p.conflict_policy).unwrap_or("user-correction")),
        decision, &safe_reason, std::slice::from_ref(&row), incoming, "user", &now, false, false, Some(&new_record_id), Some(&loser_ids),
    );
    let sensitivity = sensitivity_text(&row.sensitivity);
    let excerpt = bounded_text(&stored, 240);
    let source_ref = format!("correction:{}#{}", row.id, new_evidence_id);
    insert_evidence(&tx, &NewEvidence {
        id: &new_evidence_id, scope: &scope, source_kind: fallback, source_session_id: None, source_ref: &source_ref,
        excerpt: &stored, occurred_at: None, recorded_at: &now, source_trust: "user_direct", sensitivity,
        retention_status: "active", created_at: &now,
    })?;
    let mut prior_evidence = Vec::new();
    {
        let mut statement = tx.prepare("SELECT evidence_id FROM commitment_evidence WHERE commitment_id = ?1 ORDER BY CASE relation WHEN 'primary' THEN 0 ELSE 1 END, linked_at ASC, evidence_id ASC")
            .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
        let prior_rows = statement.query_map([&row.id], |entry| entry.get::<_, String>(0))
            .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
        for entry in prior_rows {
            let evidence_id = entry.map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
            if evidence_id != new_evidence_id { prior_evidence.push((evidence_id, "prior".to_string())); }
        }
    }
    if prior_evidence.is_empty() {
        if let Some(evidence_id) = &row.evidence_id { prior_evidence.push((evidence_id.clone(), "prior".to_string())); }
    }
    let derivation = json!({
        "origin": if decision == "user_correction" { "user_correction" } else { "user_supersede" },
        "generatorVersion": "dsh-copilot-memory/governance-1", "premiseIds": [row.id], "inference": false,
    }).to_string();
    let details = json!({ "supersedesId": row.id, "previousStatus": row.status, "reason": safe_reason, "adjudication": adjudication });
    insert_superseding_record(&tx, &NewSupersedingRecord {
        id: &new_record_id, kind: parse_kind(&row.kind), scope: &scope, content: &stored, excerpt: &excerpt,
        evidence_id: &new_evidence_id, status: "active", reason: &safe_reason, now: &now, asserted_at: &now,
        predicate: row.predicate.as_deref(), policy_id: row.policy_id.as_deref().unwrap_or(GOVERNANCE_POLICY_ID),
        policy_version: &row.policy_version, sensitivity: row.sensitivity.as_str(),
        retention_policy: row.retention_policy.as_deref(), derivation_json: &derivation,
        confidence: row.confidence, entrenchment: row.entrenchment, salience: row.salience,
        supersedes_id: &row.id, extra_evidence: &prior_evidence, decision_code: decision, details: &details,
    })?;
    tx.execute("UPDATE commitments SET status = 'superseded', superseded_by_id = ?1, updated_at = ?2 WHERE id = ?3", params![new_record_id, now, row.id])
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    let old_details = json!({ "supersededBy": new_record_id, "reason": safe_reason, "adjudication": adjudication });
    let old_reason = if decision == "user_correction" { format!("corrected_by_user: {safe_reason}") } else { format!("superseded_by_user: {safe_reason}") };
    append_revision(&tx, &row, NewRevision {
        from_status: Some(&row.status), to_status: "superseded", reason: &old_reason, actor: "user", at: &now,
        policy_version: &row.policy_version, generator_version: &row.generator_version,
        policy_id: row.policy_id.as_deref(), decision_code: Some(decision), details: Some(&old_details),
    })?;
    control.checkpoint()?;
    tx.commit().map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    load_and_finish(conn, &new_record_id, now_dt)
}

fn scrub_derived(conn: &Connection, commitment_id: &str, deleted_evidence: &[String], deleted_envelopes: &[String], now: &str) -> Result<Value, DomainErrorInfo> {
    let is_deleted_evidence = |value: &str| deleted_evidence.iter().any(|id| id == value);
    // MediaRef rows are metadata attached to evidence; they inherit deletion with their source evidence.
    let mut media_refs = 0u64;
    for evidence_id in deleted_evidence {
        media_refs += conn.execute("DELETE FROM media_refs WHERE evidence_id = ?1", [evidence_id])
            .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))? as u64;
    }
    for envelope_id in deleted_envelopes {
        media_refs += conn.execute("DELETE FROM media_refs WHERE envelope_id = ?1", [envelope_id])
            .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))? as u64;
    }
    let json_array_hits = |raw: &str| -> bool {
        serde_json::from_str::<Value>(raw).ok().and_then(|value| value.as_array().cloned()).is_some_and(|entries| entries.iter().any(|entry| entry.as_str().is_some_and(is_deleted_evidence)))
    };
    let mut observations_stale = 0u64;
    {
        let mut statement = conn.prepare("SELECT id, evidence_ids_json, contradiction_evidence_ids_json, quote_refs_json, stale FROM observations")
            .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
        let rows = statement.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?, row.get::<_, String>(3)?, row.get::<_, i64>(4)?)))
            .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
        let mut hits = Vec::new();
        for entry in rows {
            let (id, evidence_ids, contradiction_ids, quote_refs, stale) = entry.map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
            if stale == 1 { continue; }
            let quote_hit = serde_json::from_str::<Value>(&quote_refs).ok().and_then(|value| value.as_array().cloned()).is_some_and(|entries| entries.iter().any(|entry| entry.get("evidenceId").and_then(Value::as_str).is_some_and(is_deleted_evidence)));
            if json_array_hits(&evidence_ids) || json_array_hits(&contradiction_ids) || quote_hit { hits.push(id); }
        }
        for id in hits {
            observations_stale += conn.execute("UPDATE observations SET stale = 1, stale_reason = COALESCE(stale_reason, 'source_deleted'), statement = '', quote_refs_json = '[]', updated_at = ?1 WHERE id = ?2", params![now, id])
                .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))? as u64;
        }
    }
    let mut pages_stale = 0u64;
    {
        let mut statement = conn.prepare("SELECT id, citations_json, stale FROM pages")
            .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
        let rows = statement.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, i64>(2)?)))
            .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
        let mut hits = Vec::new();
        for entry in rows {
            let (id, citations, stale) = entry.map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
            if stale == 1 { continue; }
            let hit = serde_json::from_str::<Value>(&citations).ok().and_then(|value| value.as_array().cloned()).is_some_and(|entries| entries.iter().any(|entry| {
                let memory = entry.get("memoryId").and_then(Value::as_str);
                let version = entry.get("versionId").and_then(Value::as_str);
                memory == Some(commitment_id) || version == Some(commitment_id) || version.is_some_and(is_deleted_evidence) || memory.is_some_and(is_deleted_evidence)
            }));
            if hit { hits.push(id); }
        }
        for id in hits {
            pages_stale += conn.execute("UPDATE pages SET stale = 1, stale_reason = COALESCE(stale_reason, 'source_deleted'), updated_at = ?1 WHERE id = ?2", params![now, id])
                .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))? as u64;
        }
    }
    let mut world_predictions = 0u64;
    {
        let deletable: Vec<String> = {
            let mut statement = conn.prepare("SELECT id, rule_refs_json, hypothesis_refs_json, state_refs_json, evidence_refs_json, outcome_ref FROM world_predictions")
                .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
            let rows = statement.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?, row.get::<_, String>(3)?, row.get::<_, String>(4)?, row.get::<_, Option<String>>(5)?)))
                .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
            let mut ids = Vec::new();
            for entry in rows {
                let (id, rule_refs, hypothesis_refs, state_refs, evidence_refs, outcome_ref) = entry.map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
                let refs_hit = [rule_refs.as_str(), hypothesis_refs.as_str(), state_refs.as_str(), outcome_ref.as_deref().unwrap_or("")].iter().any(|raw| raw.contains(commitment_id));
                if refs_hit || json_array_hits(&evidence_refs) { ids.push(id); }
            }
            ids
        };
        for id in deletable {
            world_predictions += conn.execute("DELETE FROM world_predictions WHERE id = ?1", [id])
                .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))? as u64;
        }
    }
    let mut world_rules = 0u64;
    {
        let deletable: Vec<String> = {
            let mut statement = conn.prepare("SELECT id, logical_id, evidence_refs_json FROM world_rules")
                .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
            let rows = statement.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?)))
                .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
            let mut ids = Vec::new();
            for entry in rows {
                let (id, logical_id, evidence_refs) = entry.map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
                if logical_id == commitment_id || json_array_hits(&evidence_refs) { ids.push(id); }
            }
            ids
        };
        for id in deletable {
            world_rules += conn.execute("DELETE FROM world_rules WHERE id = ?1", [id])
                .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))? as u64;
        }
    }
    Ok(json!({ "observationsStale": observations_stale, "pagesStale": pages_stale, "worldPredictions": world_predictions, "worldRules": world_rules, "mediaRefs": media_refs }))
}


fn scrub_export_copies(conn: &Connection, removed_commitment: &str, removed_evidence: &[String], now: &str) -> Result<(), DomainErrorInfo> {
    let rows: Vec<(String, String, Option<String>)> = {
        let mut statement = conn.prepare("SELECT id, payload_json, summary_json FROM export_copies ORDER BY id ASC")
            .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
        let mapped = statement.query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
            .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
        let mut out = Vec::new();
        for entry in mapped { out.push(entry.map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?); }
        out
    };
    for (id, payload_json, summary_json) in rows {
        let Ok(mut payload) = serde_json::from_str::<Value>(&payload_json) else { continue; };
        let (changed, counts) = {
            let data = if payload.get("data").is_some_and(Value::is_object) {
                match payload.get_mut("data").and_then(Value::as_object_mut) { Some(data) => data, None => continue }
            } else { match payload.as_object_mut() { Some(data) => data, None => continue } };
            let mut changed = false;
            if let Some(commitments) = data.get_mut("commitments").and_then(Value::as_array_mut) {
                let before = commitments.len();
                commitments.retain(|entry| entry.get("id").and_then(Value::as_str) != Some(removed_commitment));
                changed |= before != commitments.len();
                for entry in commitments.iter_mut() {
                    if let Some(links) = entry.get_mut("evidenceLinks").and_then(Value::as_array_mut) {
                        let before = links.len();
                        links.retain(|link| link.get("evidenceId").and_then(Value::as_str).is_none_or(|value| !removed_evidence.iter().any(|id| id == value)));
                        changed |= before != links.len();
                    }
                }
            }
            if let Some(evidence) = data.get_mut("evidence").and_then(Value::as_array_mut) {
                let before = evidence.len();
                evidence.retain(|entry| entry.get("id").and_then(Value::as_str).is_none_or(|value| !removed_evidence.iter().any(|id| id == value)));
                changed |= before != evidence.len();
            }
            if let Some(revisions) = data.get_mut("revisions").and_then(Value::as_array_mut) {
                let before = revisions.len();
                revisions.retain(|entry| {
                    if entry.get("commitmentId").and_then(Value::as_str) == Some(removed_commitment) { return false; }
                    let serialized = entry.to_string();
                    !serialized.contains(removed_commitment) && !removed_evidence.iter().any(|id| serialized.contains(id))
                });
                changed |= before != revisions.len();
            }
            if let Some(relations) = data.get_mut("relations").and_then(Value::as_array_mut) {
                let before = relations.len();
                relations.retain(|entry| {
                    let from = entry.get("fromId").and_then(Value::as_str).unwrap_or_default();
                    let to = entry.get("toId").and_then(Value::as_str).unwrap_or_default();
                    from != removed_commitment && to != removed_commitment && from != format!("commitment:{removed_commitment}") && to != format!("commitment:{removed_commitment}")
                        && !removed_evidence.iter().any(|id| from == format!("evidence:{id}") || to == format!("evidence:{id}"))
                });
                changed |= before != relations.len();
            }
            let counts = (
                data.get("commitments").and_then(Value::as_array).map(Vec::len),
                data.get("evidence").and_then(Value::as_array).map(Vec::len),
                data.get("revisions").and_then(Value::as_array).map(Vec::len),
                data.get("relations").and_then(Value::as_array).map(Vec::len),
            );
            (changed, counts)
        };
        if !changed { continue; }
        let serialized = payload.to_string();
        let size = serialized.len() as i64;
        let sha = hash_text(&serialized);
        let mut summary = summary_json.as_deref().and_then(|raw| serde_json::from_str::<Value>(raw).ok()).unwrap_or_else(|| json!({}));
        if let Some(summary_obj) = summary.as_object_mut() {
            if let Some(value) = counts.0 { summary_obj.insert("commitments".to_string(), json!(value)); }
            if let Some(value) = counts.1 { summary_obj.insert("evidence".to_string(), json!(value)); }
            if let Some(value) = counts.2 { summary_obj.insert("revisions".to_string(), json!(value)); }
            if let Some(value) = counts.3 { summary_obj.insert("relations".to_string(), json!(value)); }
            summary_obj.insert("sanitizedAt".to_string(), json!(now));
        }
        conn.execute("UPDATE export_copies SET payload_json = ?2, sha256 = ?3, size = ?4, summary_json = ?5 WHERE id = ?1", params![id, serialized, sha, size, summary.to_string()])
            .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    }
    Ok(())
}

fn forget_commitment(conn: &mut Connection, id: &str, reason: &str, expected_rev: Option<u32>, ctx: &CallCtx, runtime: &CallRuntime, control: &JobControl) -> Result<MemoryGovernResult, DomainErrorInfo> {
    control.checkpoint()?;
    let now = timeutil::format_iso(runtime.clock_now()?);
    let safe_reason = normalize_transition_reason(reason, "user_forgot")?;
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    let result = forget_commitment_core(&tx, id, &safe_reason, expected_rev, ctx, control, &now)?;
    control.checkpoint()?;
    tx.commit().map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    Ok(result)
}

/// Core of a hard commitment forget over one caller-owned transaction. It never commits; the
/// caller either commits the deletion together with its own bookkeeping (forget request release)
/// or rolls everything back.
fn forget_commitment_core(tx: &Connection, id: &str, safe_reason: &str, expected_rev: Option<u32>, ctx: &CallCtx, control: &JobControl, now: &str) -> Result<MemoryGovernResult, DomainErrorInfo> {
    let row = load_writable_record(tx, id, ctx)?;
    let _ = check_expected_rev(&tx, id, expected_rev)?;
    let mut linked: Vec<String> = Vec::new();
    if let Some(primary) = &row.evidence_id { linked.push(primary.clone()); }
    {
        let mut statement = tx.prepare("SELECT evidence_id FROM commitment_evidence WHERE commitment_id = ?1 ORDER BY evidence_id ASC")
            .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
        let rows = statement.query_map([&row.id], |entry| entry.get::<_, String>(0))
            .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
        for entry in rows {
            let evidence_id = entry.map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
            if !linked.contains(&evidence_id) { linked.push(evidence_id); }
        }
    }
    let mut deleted_evidence: Vec<String> = Vec::new();
    for evidence_id in &linked {
        let direct: i64 = tx.query_row("SELECT COUNT(*) FROM commitments WHERE id <> ?1 AND evidence_id = ?2", params![row.id, evidence_id], |r| r.get(0))
            .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
        let linked_elsewhere: i64 = tx.query_row("SELECT COUNT(*) FROM commitment_evidence WHERE commitment_id <> ?1 AND evidence_id = ?2", params![row.id, evidence_id], |r| r.get(0))
            .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
        if direct == 0 && linked_elsewhere == 0 { deleted_evidence.push(evidence_id.clone()); }
    }
    let target_revisions: u64 = tx.query_row("SELECT COUNT(*) FROM commitment_revisions WHERE commitment_id = ?1", [&row.id], |r| r.get::<_, i64>(0))
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))? as u64;
    let removed_links = tx.execute("DELETE FROM commitment_evidence WHERE commitment_id = ?1", [&row.id])
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))? as u64;
    tx.execute("DELETE FROM commitment_revisions WHERE commitment_id = ?1", [&row.id])
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    // Preserve the surviving chain's status while removing dangling foreign-key references to erased content.
    tx.execute("UPDATE commitments SET superseded_by_id = NULL WHERE superseded_by_id = ?1", [&row.id])
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    tx.execute("UPDATE commitments SET supersedes_id = NULL WHERE supersedes_id = ?1", [&row.id])
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    tx.execute("DELETE FROM commitments WHERE id = ?1", [&row.id])
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    tx.execute("DELETE FROM memory_maintenance_index WHERE commitment_id = ?1", [&row.id])
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    let _ = tx.execute("DELETE FROM memory_relations WHERE from_id = ?1 OR to_id = ?1", [&row.id]);
    let _ = tx.execute("UPDATE task_experiences SET promoted_commitment_id = NULL WHERE promoted_commitment_id = ?1", [&row.id]);
    let mut envelope_blocks = 0u64;
    let mut envelopes = 0u64;
    let mut affected_envelopes: Vec<String> = Vec::new();
    let mut deleted_envelopes: Vec<String> = Vec::new();
    for evidence_id in &deleted_evidence {
        let ids: Vec<String> = {
            let mut statement = tx.prepare("SELECT envelope_id FROM memory_envelope_blocks WHERE evidence_id = ?1 ORDER BY envelope_id ASC")
                .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
            let rows = statement.query_map([evidence_id], |entry| entry.get::<_, String>(0))
                .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
            let mut ids = Vec::new();
            for entry in rows { ids.push(entry.map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?); }
            ids
        };
        for envelope_id in ids {
            if !affected_envelopes.contains(&envelope_id) { affected_envelopes.push(envelope_id.clone()); }
            envelope_blocks += tx.execute("DELETE FROM memory_envelope_blocks WHERE envelope_id = ?1 AND evidence_id = ?2", params![envelope_id, evidence_id])
                .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))? as u64;
        }
    }
    for envelope_id in &affected_envelopes {
        let remaining: i64 = tx.query_row("SELECT COUNT(*) FROM memory_envelope_blocks WHERE envelope_id = ?1", [envelope_id], |r| r.get(0))
            .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
        if remaining == 0 {
            envelopes += tx.execute("DELETE FROM memory_envelopes WHERE id = ?1", [envelope_id])
                .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))? as u64;
            deleted_envelopes.push(envelope_id.clone());
        } else {
            tx.execute("UPDATE memory_envelopes SET stale = 1, stale_reason = COALESCE(stale_reason, 'evidence_forgotten'), updated_at = ?1 WHERE id = ?2", params![now, envelope_id])
                .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
        }
    }
    for evidence_id in &deleted_evidence {
        tx.execute("DELETE FROM commitment_evidence WHERE evidence_id = ?1", [evidence_id])
            .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
        tx.execute("DELETE FROM evidence WHERE id = ?1", [evidence_id])
            .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    }
    // Other commitments/revisions must no longer carry references to content erased above.
    let derivations: Vec<(String, String)> = {
        let mut statement = tx.prepare("SELECT id, derivation_json FROM commitments WHERE derivation_json IS NOT NULL")
            .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
        let rows = statement.query_map([], |entry| Ok((entry.get::<_, String>(0)?, entry.get::<_, String>(1)?)))
            .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
        let mut values = Vec::new();
        for entry in rows { values.push(entry.map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?); }
        values
    };
    for (other_id, raw) in derivations {
        if let Ok(mut derivation) = serde_json::from_str::<Value>(&raw) {
            if let Some(premises) = derivation.get_mut("premiseIds").and_then(Value::as_array_mut) {
                let before = premises.len();
                premises.retain(|entry| entry.as_str().is_some_and(|value| value != id && !deleted_evidence.iter().any(|evidence| evidence == value)));
                if premises.len() != before {
                    tx.execute("UPDATE commitments SET derivation_json = ?1 WHERE id = ?2", params![derivation.to_string(), other_id])
                        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
                }
            }
        }
    }
    let mut other_revisions = 0u64;
    {
        let revisions: Vec<(i64, String, Option<String>)> = {
            let mut statement = tx.prepare("SELECT id, snapshot_json, details_json FROM commitment_revisions")
                .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
            let rows = statement.query_map([], |entry| Ok((entry.get::<_, i64>(0)?, entry.get::<_, String>(1)?, entry.get::<_, Option<String>>(2)?)))
                .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
            let mut values = Vec::new();
            for entry in rows { values.push(entry.map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?); }
            values
        };
        for (revision_id, snapshot, details) in revisions {
            let serialized = format!("{}\n{}", snapshot, details.unwrap_or_default());
            if serialized.contains(id) || deleted_evidence.iter().any(|evidence| serialized.contains(evidence)) {
                other_revisions += tx.execute("DELETE FROM commitment_revisions WHERE id = ?1", [revision_id])
                    .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))? as u64;
            }
        }
    }
    let derived = scrub_derived(&tx, id, &deleted_evidence, &deleted_envelopes, &now)?;
    scrub_export_copies(&tx, id, &deleted_evidence, &now)?;
    let counts = json!({
        "commitments": 1, "evidence": deleted_evidence.len(), "revisions": target_revisions + other_revisions,
        "commitmentEvidence": removed_links, "otherRevisionsRemoved": other_revisions,
        "envelopeBlocks": envelope_blocks, "envelopes": envelopes, "derived": derived,
    });
    let audit_id = format!("del_{}", &hash_text(&format!("{now}|{id}|{}", ctx.request_id))[..24]);
    tx.execute(
        "INSERT INTO deletion_audit(id, commitment_id, scope_type, scope_id, actor, reason_code, outcome, deleted_at, counts_json) VALUES (?1, ?2, ?3, ?4, 'user', ?5, 'deleted', ?6, ?7)",
        params![audit_id, id, row.scope_type, row.scope_id, safe_reason, now, counts.to_string()],
    ).map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    control.checkpoint()?;
    Ok(MemoryGovernResult { ok: true, record: None, records: None, deleted: Some(true), code: None, reason: None, rev: None, audit: Some(vec![json!({"id": audit_id, "action": "forget", "counts": counts})]), data: Some(counts) })
}

fn forget_envelope(conn: &mut Connection, id: &str, reason: &str, ctx: &CallCtx, runtime: &CallRuntime, control: &JobControl) -> Result<MemoryGovernResult, DomainErrorInfo> {
    control.checkpoint()?;
    let now_dt = runtime.clock_now()?;
    let now = timeutil::format_iso(now_dt);
    let safe_reason = normalize_transition_reason(reason, "user_forgot")?;
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    let found: Option<(String, String)> = tx.query_row("SELECT scope_type, scope_id FROM memory_envelopes WHERE id = ?1", [id], |row| Ok((row.get(0)?, row.get(1)?))).optional()
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    let Some((scope_type, scope_id)) = found else { return Err(error(DomainErrorCode::MemoryNotFound, "memory envelope is unavailable")); };
    let scope = ScopeRef { kind: parse_scope_kind(&scope_type), id: scope_id.clone() };
    if !actor_can_read(&tx, &ctx.actor, &scope) { return Err(error(DomainErrorCode::MemoryNotFound, "memory envelope is unavailable")); }
    let evidence_ids: Vec<String> = {
        let mut statement = tx.prepare("SELECT evidence_id FROM memory_envelope_blocks WHERE envelope_id = ?1 ORDER BY ordinal ASC")
            .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
        let rows = statement.query_map([id], |entry| entry.get::<_, String>(0))
            .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
        let mut ids = Vec::new();
        for entry in rows { ids.push(entry.map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?); }
        ids
    };
    for evidence_id in &evidence_ids {
        let used: i64 = tx.query_row("SELECT (SELECT COUNT(*) FROM commitments WHERE evidence_id = ?1) + (SELECT COUNT(*) FROM commitment_evidence WHERE evidence_id = ?1)", [evidence_id], |row| row.get(0))
            .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
        if used > 0 {
            return Err(error(DomainErrorCode::Conflict, "memory envelope is still referenced by a commitment"));
        }
    }
    let blocks = tx.execute("DELETE FROM memory_envelope_blocks WHERE envelope_id = ?1", [id])
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))? as u64;
    let envelopes = tx.execute("DELETE FROM memory_envelopes WHERE id = ?1", [id])
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))? as u64;
    let mut evidence_removed = 0u64;
    for evidence_id in &evidence_ids {
        evidence_removed += tx.execute("DELETE FROM evidence WHERE id = ?1", [evidence_id])
            .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))? as u64;
    }
    let deleted_envelopes = vec![id.to_string()];
    let derived = scrub_derived(&tx, "", &evidence_ids, &deleted_envelopes, &now)?;
    let counts = json!({ "envelopes": envelopes, "envelopeBlocks": blocks, "evidence": evidence_removed, "derived": derived });
    let audit_id = format!("del_{}", &hash_text(&format!("{now}|{id}|{}", ctx.request_id))[..24]);
    tx.execute(
        "INSERT INTO deletion_audit(id, commitment_id, scope_type, scope_id, actor, reason_code, outcome, deleted_at, counts_json) VALUES (?1, ?2, ?3, ?4, 'user', ?5, 'deleted', ?6, ?7)",
        params![audit_id, id, scope_type, scope_id, safe_reason, now, counts.to_string()],
    ).map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    control.checkpoint()?;
    tx.commit().map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    Ok(MemoryGovernResult { ok: true, record: None, records: None, deleted: Some(true), code: None, reason: None, rev: None, audit: Some(vec![json!({"id": audit_id, "action": "forgetEnvelope", "counts": counts})]), data: None })
}

fn rollback(conn: &mut Connection, id: &str, version: Option<u32>, version_id: Option<&str>, reason: &str, expected_rev: Option<u32>, ctx: &CallCtx, runtime: CallRuntime, control: &JobControl) -> Result<MemoryGovernResult, DomainErrorInfo> {
    control.checkpoint()?;
    let now_dt = runtime.clock_now()?;
    let now = timeutil::format_iso(now_dt);
    let safe_reason = normalize_transition_reason(reason, "user_rollback")?;
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    let row = load_writable_record(&tx, id, ctx)?;
    let _ = check_expected_rev(&tx, id, expected_rev)?;
    if row.status != "candidate" && row.status != "active" && row.status != "disputed" {
        return Err(error(DomainErrorCode::MemoryInvalidTransition, &format!("cannot roll back a {} memory", row.status)));
    }
    let latest = latest_rev(&tx, id)?;
    // Version resolution: `versionId` may be `<id>@r<revision>` (an immutable revision snapshot)
    // or any commitment id in the supersedes chain; `version` is the 1-based position in the
    // supersedes chain (oldest first). No selector = previous chain version (or previous revision
    // snapshot for a chain-less record). History is never rewritten: the restored content lands
    // as a NEW revision on the current record id.
    let mut chain: Vec<(String, String)> = Vec::new();
    {
        let mut cursor = Some(row.id.clone());
        while let Some(current_id) = cursor {
            let Some(current) = load_commitment(&tx, &current_id)? else { break; };
            let content = current.content.clone();
            let parent = current.supersedes_id.clone();
            chain.push((current.id.clone(), content));
            cursor = parent;
            if chain.len() > 1000 { break; }
        }
        chain.reverse();
    }
    let mut resolved_rev: Option<u32> = None;
    let mut resolved_from: Option<String> = None;
    let target_content: String = if let Some(raw) = version_id.map(str::trim).filter(|value| !value.is_empty()) {
        if let Some((prefix, rev)) = raw.rsplit_once("@r") {
            // Only this record's own supersedes lineage is readable/copyable from a rollback; an
            // unrelated <otherId>@rN must not leak content across scopes or lineages.
            if !chain.iter().any(|(cid, _)| cid == prefix) {
                return Err(error(DomainErrorCode::MemoryNotFound, "rollback revision not found in this memory lineage"));
            }
            if let Some(source) = load_commitment(&tx, prefix)? {
                let source_scope = ScopeRef { kind: parse_scope_kind(&source.scope_type), id: source.scope_id.clone() };
                if !crate::scopes::actor_can_read(&tx, &ctx.actor, &source_scope) {
                    return Err(error(DomainErrorCode::Forbidden, "rollback source version scope is not readable"));
                }
            }
            let parsed = rev.trim().parse::<u32>().map_err(|_| error::invalid("versionId must be <id>@r<revision>"))?;
            let snap: String = tx.query_row("SELECT snapshot_json FROM commitment_revisions WHERE commitment_id = ?1 AND revision = ?2", params![prefix, parsed], |row| row.get(0)).optional().map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger read failed"))?.ok_or_else(|| error(DomainErrorCode::MemoryNotFound, "rollback revision not found"))?;
            let value: Value = serde_json::from_str(&snap).unwrap_or(Value::Null);
            resolved_from = Some(prefix.to_string());
            resolved_rev = Some(parsed);
            value.get("content").and_then(Value::as_str).unwrap_or("").trim().to_string()
        } else {
            chain.iter().find(|(cid, _)| cid == raw).map(|(_, content)| content.trim().to_string()).ok_or_else(|| error(DomainErrorCode::MemoryNotFound, "rollback version not found in this memory lineage"))?
        }
    } else if let Some(position) = version {
        if position == 0 || position as usize > chain.len() { return Err(error(DomainErrorCode::MemoryNotFound, "rollback version not found in this memory lineage")); }
        chain[position as usize - 1].1.trim().to_string()
    } else if chain.len() >= 2 {
        chain[chain.len() - 2].1.trim().to_string()
    } else {
        if latest < 2 { return Err(error(DomainErrorCode::MemoryInvalidTransition, "no earlier revision is available to roll back to")); }
        let target_rev = latest - 1;
        resolved_rev = Some(target_rev);
        let snap: String = tx.query_row("SELECT snapshot_json FROM commitment_revisions WHERE commitment_id = ?1 AND revision = ?2", params![id, target_rev], |row| row.get(0)).optional().map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger read failed"))?.ok_or_else(|| error(DomainErrorCode::MemoryNotFound, "rollback revision not found"))?;
        let value: Value = serde_json::from_str(&snap).unwrap_or(Value::Null);
        value.get("content").and_then(Value::as_str).unwrap_or("").trim().to_string()
    };
    if target_content.is_empty() || target_content == row.content.trim() {
        return Err(error::invalid("rollback requires a historical version whose content differs from the current content"));
    }
    let details = json!({
        "rollbackToRevision": resolved_rev, "rollbackToVersionId": resolved_from, "rollbackSequence": version,
        "previousRevision": latest, "previousContentHash": hash_text(&row.content), "restoredContentHash": hash_text(&target_content),
    });
    let new_rev = append_revision(&tx, &row, NewRevision {
        from_status: Some(row.status.as_str()), to_status: &row.status, reason: &safe_reason, actor: "user", at: &now,
        policy_version: GOVERNANCE_POLICY_VERSION, generator_version: "dsh-copilot-memory/rollback-1",
        policy_id: None, decision_code: Some("user_rollback"), details: Some(&details),
    })?;
    let excerpt = bounded_text(&target_content, 240);
    tx.execute("UPDATE commitments SET content = ?1, excerpt = ?2, updated_at = ?3 WHERE id = ?4", params![target_content, excerpt, now, id])
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    let updated = load_commitment(&tx, id)?.ok_or_else(|| error(DomainErrorCode::Internal, "commitment disappeared during rollback"))?;
    let record = record_with_rev(&tx, &updated, now_dt)?;
    control.checkpoint()?;
    tx.commit().map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    Ok(MemoryGovernResult {
        ok: true, record: Some(record), records: None, deleted: None, code: None, reason: None, rev: Some(new_rev),
        audit: Some(vec![json!({"action": "rollback", "toRevision": resolved_rev, "toVersionId": resolved_from, "fromRevision": latest})]),
        data: Some(details),
    })
}

const FORGET_REQUEST_POLICY_VERSION: &str = "memory-forget-request/v1";

fn forget_request_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<ForgetRequest> {
    let scope_type: String = row.get("scope_type")?;
    let scope_id: String = row.get("scope_id")?;
    let counts_json: Option<String> = row.get("result_counts_json")?;
    Ok(ForgetRequest {
        id: row.get("id")?, logical_id: row.get("logical_id")?, target_version_id: row.get("target_version_id")?, reason: row.get("reason")?,
        requested_by: row.get("requested_by")?, status: row.get("status")?, decision_code: row.get("decision_code")?,
        decision_reason: row.get("decision_reason")?, released_by: row.get("released_by")?, released_at: row.get("released_at")?,
        result_counts: counts_json.and_then(|text| serde_json::from_str(&text).ok()),
        policy_version: row.get("policy_version")?, scope: ScopeRef { kind: parse_scope_kind(&scope_type), id: scope_id },
        task_id: row.get("task_id")?, sensitivity: row.get("sensitivity")?, retention_policy: row.get("retention_policy")?,
        created_at: row.get("created_at")?, updated_at: row.get("updated_at")?,
    })
}

fn load_forget_request(conn: &Connection, id: &str) -> Result<Option<ForgetRequest>, DomainErrorInfo> {
    conn.query_row("SELECT * FROM memory_forget_requests WHERE id = ?1", [id], forget_request_from_row).optional()
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger read failed"))
}

fn request_forget(conn: &Connection, logical_id: &str, reason: &str, target_version_id: Option<&str>, task_id: Option<&str>, ctx: &CallCtx, runtime: CallRuntime, control: &JobControl) -> Result<MemoryGovernResult, DomainErrorInfo> {
    control.checkpoint()?;
    let logical_id = bounded_text(logical_id.trim(), 256);
    let safe_reason = normalize_transition_reason(reason, "user_forget_request")?;
    let row = load_commitment(conn, &logical_id)?.ok_or_else(|| error(DomainErrorCode::MemoryNotFound, "memory record not found"))?;
    let scope = ScopeRef { kind: parse_scope_kind(&row.scope_type), id: row.scope_id.clone() };
    if !crate::scopes::actor_can_write(conn, &ctx.actor, &scope) {
        return Err(error(DomainErrorCode::Forbidden, "the memory record scope is not authorized"));
    }
    if let Some(existing) = conn.query_row("SELECT * FROM memory_forget_requests WHERE logical_id = ?1 AND status = 'pending' ORDER BY created_at ASC LIMIT 1", [&logical_id], forget_request_from_row).optional()
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger read failed"))? {
        return Ok(MemoryGovernResult { ok: true, record: None, records: None, deleted: None, code: None, reason: None, rev: None, audit: None, data: Some(json!({"request": existing})) });
    }
    let now = timeutil::format_iso(runtime.clock_now()?);
    let mut ids = runtime.ids();
    let id = ids.next()?;
    // targetVersionId is the record version this request refers to (legacy stored the latest
    // version id). It defaults to the current ref and must not name another/stale version.
    let latest = latest_rev(conn, &logical_id)?;
    let current_ref = format!("{logical_id}@r{latest}");
    let target_version_id = match target_version_id.map(str::trim).filter(|value| !value.is_empty()) {
        Some(value) if value == current_ref || value == logical_id => current_ref.clone(),
        Some(_) => return Err(error::invalid("targetVersionId must be the current version of this memory record")),
        None => current_ref.clone(),
    };
    conn.execute(
        "INSERT INTO memory_forget_requests(id, logical_id, target_version_id, reason, requested_by, status, policy_version, scope_type, scope_id, task_id, sensitivity, retention_policy, created_at, updated_at) VALUES (?1,?2,?3,?4,?5,'pending',?6,?7,?8,?9,?10,'evidence-30d',?11,?11)",
        params![id, logical_id, target_version_id, safe_reason, ctx.actor.principal.id.clone(), FORGET_REQUEST_POLICY_VERSION, scope_kind_str(scope.kind), scope.id, task_id.map(str::trim).filter(|value| !value.is_empty()), row.sensitivity, now],
    ).map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    let request = load_forget_request(conn, &id)?.ok_or_else(|| error(DomainErrorCode::Internal, "forget request was not persisted"))?;
    Ok(MemoryGovernResult { ok: true, record: None, records: None, deleted: None, code: None, reason: None, rev: None, audit: None, data: Some(json!({"request": request})) })
}

fn list_forget_requests(conn: &Connection, status: Option<&str>, limit: Option<u32>, ctx: &CallCtx) -> Result<MemoryGovernResult, DomainErrorInfo> {
    let status = status.map(str::trim).filter(|value| !value.is_empty());
    let limit = limit.unwrap_or(200).clamp(1, 1000) as usize;
    let mut statement = conn.prepare("SELECT * FROM memory_forget_requests ORDER BY created_at ASC, rowid ASC").map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger read failed"))?;
    let rows = statement.query_map([], forget_request_from_row).map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger read failed"))?;
    let mut out = Vec::new();
    for row in rows {
        let request = row.map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger read failed"))?;
        if !crate::scopes::actor_can_read(conn, &ctx.actor, &request.scope) { continue; }
        if status.is_some_and(|wanted| request.status != wanted) { continue; }
        out.push(request);
        if out.len() >= limit { break; }
    }
    Ok(MemoryGovernResult { ok: true, record: None, records: None, deleted: None, code: None, reason: None, rev: None, audit: None, data: Some(json!({"requests": out})) })
}

fn get_forget_request(conn: &Connection, id: &str, ctx: &CallCtx) -> Result<MemoryGovernResult, DomainErrorInfo> {
    let request = load_forget_request(conn, id.trim())?.filter(|request| crate::scopes::actor_can_read(conn, &ctx.actor, &request.scope))
        .ok_or_else(|| error(DomainErrorCode::MemoryNotFound, "forget request not found"))?;
    Ok(MemoryGovernResult { ok: true, record: None, records: None, deleted: None, code: None, reason: None, rev: None, audit: None, data: Some(json!({"request": request})) })
}

fn resolve_forget_request(conn: &mut Connection, id: &str, approve: bool, reason: Option<&str>, ctx: &CallCtx, runtime: CallRuntime, control: &JobControl) -> Result<MemoryGovernResult, DomainErrorInfo> {
    control.checkpoint()?;
    let request = load_forget_request(conn, id.trim())?.ok_or_else(|| error(DomainErrorCode::MemoryNotFound, "forget request not found"))?;
    if !crate::scopes::actor_can_write(conn, &ctx.actor, &request.scope) {
        return Err(error(DomainErrorCode::MemoryNotFound, "forget request not found"));
    }
    // ADR-0013: hard forget requires end-user or host authority; an ordinary scope writer / agent
    // cannot approve its own pending request.
    let end_user_or_host = ctx.actor.roles.iter().any(|role| role == "owner-console" || role == "owner")
        || matches!(ctx.actor.principal.kind, PrincipalKind::Owner | PrincipalKind::User | PrincipalKind::Host | PrincipalKind::OwnerConsole);
    if !end_user_or_host {
        return Err(error(DomainErrorCode::Forbidden, "hard forget requires the user or host authority"));
    }
    if request.status != "pending" {
        return Ok(MemoryGovernResult { ok: true, record: None, records: None, deleted: None, code: None, reason: None, rev: None, audit: None, data: Some(json!({"request": request})) });
    }
    let now = timeutil::format_iso(runtime.clock_now()?);
    let reason_text = reason.map(str::trim).filter(|value| !value.is_empty()).map(|value| value.chars().take(500).collect::<String>()).unwrap_or_else(|| if approve { "approved forget request".into() } else { "rejected forget request".into() });
    if !approve {
        conn.execute("UPDATE memory_forget_requests SET status = 'rejected', decision_code = 'forget_request_rejected', decision_reason = ?1, released_by = ?2, released_at = ?3, updated_at = ?3 WHERE id = ?4",
            params![reason_text, ctx.actor.principal.id, now, request.id]).map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
        let updated = load_forget_request(conn, &request.id)?.ok_or_else(|| error(DomainErrorCode::Internal, "forget request disappeared"))?;
        return Ok(MemoryGovernResult { ok: true, record: None, records: None, deleted: Some(false), code: None, reason: None, rev: None, audit: None, data: Some(json!({"request": updated})) });
    }
    // Approve: the hard delete and the request's released transition share ONE Immediate
    // transaction, so a failed request update rolls the deletion back and never leaves a pending
    // request pointing at already-erased content.
    if let Some(target) = request.target_version_id.as_deref() {
        let latest = latest_rev(conn, &request.logical_id)?;
        let current_ref = format!("{}@r{latest}", request.logical_id);
        if target != current_ref {
            return Err(error(DomainErrorCode::Conflict, "forget request target version is stale; the memory record has changed since the request"));
        }
    }
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    let forgotten = forget_commitment_core(&tx, &request.logical_id, &reason_text, None, ctx, control, &now)?;
    let counts = forgotten.data.clone().unwrap_or(Value::Null);
    tx.execute("UPDATE memory_forget_requests SET status = 'released', decision_code = 'forget_request_approved', decision_reason = ?1, released_by = ?2, released_at = ?3, result_counts_json = ?4, updated_at = ?3 WHERE id = ?5",
        params![reason_text, ctx.actor.principal.id.clone(), now, counts.to_string(), request.id]).map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    let updated = load_forget_request(&tx, &request.id)?.ok_or_else(|| error(DomainErrorCode::Internal, "forget request disappeared"))?;
    control.checkpoint()?;
    tx.commit().map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    Ok(MemoryGovernResult { ok: true, record: None, records: None, deleted: Some(true), code: None, reason: None, rev: None, audit: None, data: Some(json!({"request": updated, "counts": counts})) })
}

fn task_table_exists(tx: &Connection, table: &str) -> Result<bool, DomainErrorInfo> {
    let exists: i64 = tx.query_row("SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = ?1", [table], |row| row.get(0))
        .map_err(crate::evaluation::db_read)?;
    Ok(exists > 0)
}

fn task_table_has_column(tx: &Connection, table: &str, column: &str) -> Result<bool, DomainErrorInfo> {
    let mut statement = tx.prepare(&format!("PRAGMA table_info({table})")).map_err(crate::evaluation::db_read)?;
    let names = statement.query_map([], |row| row.get::<_, String>(1)).map_err(crate::evaluation::db_read)?;
    for name in names {
        if name.map_err(crate::evaluation::db_read)? == column { return Ok(true); }
    }
    Ok(false)
}

/// Delete every task-scoped row from `table` for `column = task_id`. A missing table/column is a
/// legitimate older-schema skip; every real SQL error propagates so the cascade transaction rolls
/// back instead of reporting a false success.
fn delete_task_rows(tx: &Connection, table: &str, column: &str, task_id: &str, counts: &mut serde_json::Map<String, Value>) -> Result<(), DomainErrorInfo> {
    if !task_table_exists(tx, table)? || !task_table_has_column(tx, table, column)? { return Ok(()); }
    let removed = tx.execute(&format!("DELETE FROM {table} WHERE {column} = ?1"), params![task_id]).map_err(crate::evaluation::db_write)?;
    if removed > 0 { counts.insert(table.to_string(), json!(removed)); }
    Ok(())
}

fn delete_task_experience_dependents(tx: &Connection, table: &str, task_id: &str, counts: &mut serde_json::Map<String, Value>) -> Result<(), DomainErrorInfo> {
    if !task_table_exists(tx, table)? || !task_table_has_column(tx, table, "task_experience_id")? { return Ok(()); }
    let removed = tx.execute(&format!("DELETE FROM {table} WHERE task_experience_id IN (SELECT id FROM task_experiences WHERE task_id = ?1)"), params![task_id]).map_err(crate::evaluation::db_write)?;
    if removed > 0 { counts.insert(table.to_string(), json!(removed)); }
    Ok(())
}

/// Full legacy task-data cascade (e67fd9c correct-forget-cascade.ts cascadeTaskOrSessionDelete 'task'):
/// evaluation/decision/credit/promotion/world/verification/derived/skill-source rows for the task,
/// its clarification gates and one cascade audit row. It never touches commitments or evidence.
/// Every table/column in the list is required when present in the schema; SQL errors propagate and
/// roll the transaction back, so the API can never report deleted=true while rows survive.
fn forget_task_data(conn: &mut Connection, task_id: &str, ctx: &CallCtx, runtime: CallRuntime, control: &JobControl) -> Result<MemoryGovernResult, DomainErrorInfo> {
    control.checkpoint()?;
    let task_id = bounded_text(task_id.trim(), 256);
    if !crate::evaluation::task_writable(conn, ctx, &task_id) {
        return Err(error(DomainErrorCode::Forbidden, "task data scope is not authorized"));
    }
    let now = timeutil::format_iso(runtime.clock_now()?);
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    let mut counts = serde_json::Map::new();
    // Dependents first: their rows reference task_experiences ids which disappear below.
    delete_task_experience_dependents(&tx, "task_experience_provenance", &task_id, &mut counts)?;
    delete_task_experience_dependents(&tx, "memory_skill_sources", &task_id, &mut counts)?;
    // TASK_AND_SESSION_TABLES (legacy: task_id + session_id) delete by task_id for a task target.
    for table in [
        "progress_states", "step_assessments", "trajectory_assessments", "task_outcomes", "evaluation_runs",
        "eval_jobs", "inference_costs", "recall_events", "memory_use", "recall_attributions",
        "reflection_episodes", "decision_runs", "memory_task_states",
    ] {
        delete_task_rows(&tx, table, "task_id", &task_id, &mut counts)?;
    }
    // TASK_ONLY_TABLES.
    for table in [
        "goal_specs", "strategy_assessments", "memory_credit", "counterfactual_runs", "observations",
        "promotion_evidence", "task_experiences", "world_experiments", "world_rules", "world_predictions",
        "verification_runs",
    ] {
        delete_task_rows(&tx, table, "task_id", &task_id, &mut counts)?;
    }
    // Legacy extra task-scoped tables + Rust-owned task-run lineage.
    for table in ["conflict_cases", "memory_correction_proposals", "memory_forget_requests", "task_run_lineage"] {
        delete_task_rows(&tx, table, "task_id", &task_id, &mut counts)?;
    }
    if task_table_exists(&tx, "clarification_gates")? {
        let removed = tx.execute("DELETE FROM clarification_gates WHERE (scope_type = 'task' AND scope_id = ?1) OR task_tree_id = ?1", params![task_id])
            .map_err(crate::evaluation::db_write)?;
        if removed > 0 { counts.insert("clarification_gates".to_string(), json!(removed)); }
    }
    let audit_id = format!("caud_{}", &hash_text(&format!("task_delete|{task_id}|{now}"))[..24]);
    tx.execute(
        "INSERT INTO memory_cascade_audits(id, audit_kind, target_ref, scope_type, scope_id, actor, reason_code, outcome, counts_json, error_code, sensitivity, retention_policy, created_at) VALUES (?1, 'task_delete', ?2, 'task', ?2, ?3, 'evaluation_data_delete', 'deleted', ?4, NULL, 'normal', 'evidence-30d', ?5)",
        params![audit_id, task_id, ctx.actor.principal.id.clone(), Value::Object(counts.clone()).to_string(), now],
    ).map_err(crate::evaluation::db_write)?;
    control.checkpoint()?;
    tx.commit().map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed"))?;
    Ok(MemoryGovernResult { ok: true, record: None, records: None, deleted: Some(true), code: None, reason: None, rev: None, audit: None, data: Some(json!({"counts": Value::Object(counts), "auditId": audit_id})) })
}

pub(crate) fn execute_govern(conn: &mut Connection, request: MemoryGovernRequest, ctx: &CallCtx, runtime: CallRuntime, control: &JobControl) -> Result<MemoryGovernResult, DomainErrorInfo> {
    match request {
        MemoryGovernRequest::Review { scopes, statuses, limit } => review(conn, scopes.as_deref(), statuses.as_deref(), limit, ctx, &runtime, control),
        MemoryGovernRequest::Get { id } => get(conn, &id, ctx, &runtime),
        MemoryGovernRequest::Confirm { id, reason, expected_rev } => confirm(conn, &id, &reason, expected_rev, ctx, &runtime, control),
        MemoryGovernRequest::Reject { id, reason, expected_rev } => reject(conn, &id, &reason, expected_rev, ctx, &runtime, control),
        MemoryGovernRequest::Retract { id, reason, expected_rev } => terminal(conn, &id, "retracted", &reason, expected_rev, ctx, &runtime, control),
        MemoryGovernRequest::Archive { id, reason, expected_rev } => terminal(conn, &id, "archived", &reason, expected_rev, ctx, &runtime, control),
        MemoryGovernRequest::Correct { id, content, reason, expected_rev } => supersede(conn, &id, &content, &reason, expected_rev, ctx, runtime, control, "user_correction"),
        MemoryGovernRequest::Supersede { id, content, reason, expected_rev } => supersede(conn, &id, &content, &reason, expected_rev, ctx, runtime, control, "user_supersede"),
        MemoryGovernRequest::Forget { id, reason, target, expected_rev } => {
            let target = match target {
                Some(value) => value,
                None => {
                    if load_commitment(conn, &id)?.is_some() { MemoryForgetTarget::Commitment }
                    else {
                        let envelope_exists: bool = conn.query_row("SELECT EXISTS(SELECT 1 FROM memory_envelopes WHERE id = ?1)", [&id], |row| row.get::<_, i64>(0))
                            .map(|value| value != 0).unwrap_or(false);
                        if envelope_exists { MemoryForgetTarget::Envelope } else { MemoryForgetTarget::Commitment }
                    }
                }
            };
            match target {
            MemoryForgetTarget::Commitment => forget_commitment(conn, &id, &reason, expected_rev, ctx, &runtime, control),
            MemoryForgetTarget::Envelope => forget_envelope(conn, &id, &reason, ctx, &runtime, control),
            MemoryForgetTarget::Record => forget_commitment(conn, &id, &reason, expected_rev, ctx, &runtime, control),
            MemoryForgetTarget::TaskData => forget_task_data(conn, &id, ctx, runtime, control),
            }
        },
        MemoryGovernRequest::Rollback { id, version, version_id, reason, expected_rev } => rollback(conn, &id, version, version_id.as_deref(), &reason, expected_rev, ctx, runtime, control),
        MemoryGovernRequest::RequestForget { logical_id, reason, target_version_id, task_id } => request_forget(conn, &logical_id, &reason, target_version_id.as_deref(), task_id.as_deref(), ctx, runtime, control),
        MemoryGovernRequest::ListForgetRequests { status, limit } => list_forget_requests(conn, status.as_deref(), limit, ctx),
        MemoryGovernRequest::GetForgetRequest { id } => get_forget_request(conn, &id, ctx),
        MemoryGovernRequest::ResolveForgetRequest { id, approve, reason } => resolve_forget_request(conn, &id, approve, reason.as_deref(), ctx, runtime, control),
        MemoryGovernRequest::RecordTaskExperience { input } => crate::governance::tasks::record_task_experience(conn, &input, ctx, &runtime, control),
        MemoryGovernRequest::RecordTaskRun { input } => crate::governance::task_runs::record_task_run(conn, &input, ctx, &runtime, control),
        MemoryGovernRequest::SearchTaskExperiences { query, scope, limit } => crate::governance::tasks::search_task_experiences(conn, &query, scope.as_deref(), limit, ctx, control),
        MemoryGovernRequest::PromoteTaskExperience { input } => crate::governance::tasks::promote_task_experience(conn, &input, ctx, runtime, control),
        MemoryGovernRequest::ListTaskExperiences { filter } => crate::governance::tasks::list_task_experiences(conn, &filter, ctx, control),
        MemoryGovernRequest::GetTaskExperience { id } => crate::governance::tasks::get_task_experience(conn, &id, ctx),
        MemoryGovernRequest::CopyTaskExperience { id, target_scope } => crate::governance::tasks::copy_task_experience(conn, &id, &target_scope, ctx, runtime, control),
        MemoryGovernRequest::DraftSkill { task_experience_id, name, description, content, scope } => crate::governance::skills::execute_skill(conn, "draft-skill", &json!({ "taskExperienceId": task_experience_id, "name": name, "description": description, "content": content, "scope": scope }), ctx, runtime, control),
        MemoryGovernRequest::ConfirmSkill { id, reason, approve_model_invocation, expected_rev } => crate::governance::skills::execute_skill(conn, "confirm-skill", &json!({ "id": id, "reason": reason, "approveModelInvocation": approve_model_invocation, "expectedRev": expected_rev }), ctx, runtime, control),
        MemoryGovernRequest::UpdateSkill { id, description, content, reason, expected_rev } => crate::governance::skills::execute_skill(conn, "update-skill", &json!({ "id": id, "description": description, "content": content, "reason": reason, "expectedRev": expected_rev }), ctx, runtime, control),
        MemoryGovernRequest::RejectSkill { id, reason, expected_rev } => crate::governance::skills::execute_skill(conn, "reject-skill", &json!({ "id": id, "reason": reason, "expectedRev": expected_rev }), ctx, runtime, control),
        MemoryGovernRequest::RetractSkill { id, reason, expected_rev } => crate::governance::skills::execute_skill(conn, "retract-skill", &json!({ "id": id, "reason": reason, "expectedRev": expected_rev }), ctx, runtime, control),
        MemoryGovernRequest::RevokeSkill { id, reason, expected_rev } => crate::governance::skills::execute_skill(conn, "revoke-skill", &json!({ "id": id, "reason": reason, "expectedRev": expected_rev }), ctx, runtime, control),
        MemoryGovernRequest::SetSkillModelInvocable { id, allowed, reason, expected_rev } => crate::governance::skills::execute_skill(conn, "set-skill-model-invocable", &json!({ "id": id, "allowed": allowed, "reason": reason, "expectedRev": expected_rev }), ctx, runtime, control),
        MemoryGovernRequest::RollbackSkill { id, version, reason, expected_rev } => crate::governance::skills::execute_skill(conn, "rollback-skill", &json!({ "id": id, "version": version, "reason": reason, "expectedRev": expected_rev }), ctx, runtime, control),
        MemoryGovernRequest::ListSkills { query, status, limit } => crate::governance::skills::execute_skill(conn, "list-skills", &json!({ "query": query, "status": status, "limit": limit }), ctx, runtime, control),
        MemoryGovernRequest::GetSkill { id_or_name } => crate::governance::skills::execute_skill(conn, "get-skill", &json!({ "idOrName": id_or_name }), ctx, runtime, control),
        MemoryGovernRequest::ListSkillOutbox { status, limit } => crate::governance::skills::execute_skill(conn, "list-skill-outbox", &json!({ "status": status, "limit": limit }), ctx, runtime, control),
        MemoryGovernRequest::AcknowledgeSkillOutbox { outbox_id, status, receipt } => crate::governance::skills::execute_skill(conn, "acknowledge-skill-outbox", &json!({ "outboxId": outbox_id, "status": status, "receipt": receipt }), ctx, runtime, control),
        MemoryGovernRequest::RecallSkills { query, scope, limit } => crate::governance::skills::recall_skills(conn, &query, scope.as_ref(), limit, ctx, runtime, control),
        MemoryGovernRequest::GetEnvelope { id } => crate::governance::envelopes::get_envelope(conn, &id, ctx),
        MemoryGovernRequest::ListEnvelopes { scopes, source_kind, source_id, limit } => crate::governance::envelopes::list_envelopes(conn, scopes.as_deref(), source_kind.as_deref(), source_id.as_deref(), limit, ctx, control),
        MemoryGovernRequest::MarkEnvelopeStale { id, reason } => crate::governance::envelopes::mark_stale(conn, &id, &reason, ctx, &runtime, control),
    }
}

// Keep imports referenced by downstream modules and error mapping checks.
#[allow(dead_code)] fn _status_roundtrip(value: MemoryStatus) -> MemoryStatus { parse_status_text(status_text(value)) }
#[allow(dead_code)] fn _scope_util(scope: &ScopeRef) -> String { let _ = scope_label(scope); let _ = classify_source_class("", None); let _ = IncomingParty { id: "", kind: dsh_copilot_contracts::memory::MemoryKind::Fact, status: "candidate", content: "", excerpt: "", source_trust: "", valid_from: None, valid_to: None, asserted_at: "", recorded_at: "" }; let _ = MemorySensitivity::Normal; let _ = kind_text(dsh_copilot_contracts::memory::MemoryKind::Fact); scope.id.clone() }
