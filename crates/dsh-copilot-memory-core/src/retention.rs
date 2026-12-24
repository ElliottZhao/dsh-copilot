//! Time-based retention sweep owned by the Rust core (candidate TTL 14d, evidence/envelope TTL 30d). */
use crate::error::{self};
use crate::runtime::JobControl;
use crate::timeutil;
use chrono::{DateTime, Duration, Utc};
use dsh_copilot_contracts::core::CallCtx;
use dsh_copilot_contracts::error::{DomainErrorCode, DomainErrorInfo};
use dsh_copilot_contracts::memory::MemoryRetentionSummary;
use rusqlite::{Connection, TransactionBehavior, params};
use serde_json::json;

pub const CANDIDATE_RETENTION_DAYS: i64 = 14;
pub const EVIDENCE_RETENTION_DAYS: i64 = 30;

fn write_failure(err: &rusqlite::Error) -> DomainErrorInfo {
    error::sqlite_failure(err, DomainErrorCode::MemoryLedgerWriteFailed, "memory ledger write failed")
}
fn read_failure(err: &rusqlite::Error) -> DomainErrorInfo {
    error::sqlite_failure(err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger read failed")
}

fn append_status_revision(conn: &Connection, id: &str, status: &str, reason: &str, decision: &str, details: serde_json::Value, now: &str) -> Result<(), DomainErrorInfo> {
    let (policy_version, generator_version, policy_id, content, scope_type, scope_id): (String, String, Option<String>, String, String, String) = conn
        .query_row("SELECT policy_version, generator_version, policy_id, content, scope_type, scope_id FROM commitments WHERE id = ?1", [id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?, row.get(5)?)))
        .map_err(|err| read_failure(&err))?;
    let next: i64 = conn.query_row("SELECT COALESCE(MAX(revision), 0) + 1 FROM commitment_revisions WHERE commitment_id = ?1", [id], |row| row.get(0)).map_err(|err| write_failure(&err))?;
    let snapshot = json!({ "status": status, "content": content, "scope": format!("{scope_type}:{scope_id}") }).to_string();
    conn.execute(
        "INSERT INTO commitment_revisions(commitment_id, revision, from_status, to_status, reason, actor, policy_version, generator_version, at, snapshot_json, policy_id, decision_code, details_json) VALUES (?1, ?2, ?3, ?3, ?4, 'system', ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
        params![id, next, status, reason, policy_version, generator_version, now, snapshot, policy_id, decision, details.to_string()],
    ).map_err(|err| write_failure(&err))?;
    Ok(())
}

pub(crate) fn execute_retention(conn: &mut Connection, _ctx: &CallCtx, now_dt: DateTime<Utc>, control: &JobControl) -> Result<MemoryRetentionSummary, DomainErrorInfo> {
    let now = timeutil::format_iso(now_dt);
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate).map_err(|err| write_failure(&err))?;
    control.checkpoint()?;

    let mut expired_candidates = 0u32;
    let candidate_cutoff = now_dt - Duration::days(CANDIDATE_RETENTION_DAYS);
    let candidate_rows: Vec<(String, String, Option<String>, String)> = {
        let mut statement = tx.prepare("SELECT id, recorded_at, valid_to, status FROM commitments WHERE status = 'candidate' AND user_confirmed = 0 AND retention_status <> 'expired' ORDER BY id ASC").map_err(|err| read_failure(&err))?;
        let mapped = statement.query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))).map_err(|err| read_failure(&err))?;
        let mut out = Vec::new();
        for entry in mapped { out.push(entry.map_err(|err| read_failure(&err))?); }
        out
    };
    for (id, recorded_at, valid_to, status) in candidate_rows {
        control.checkpoint()?;
        let Some(recorded) = timeutil::parse_iso(&recorded_at) else { continue; };
        if recorded > candidate_cutoff { continue; }
        let due = recorded + Duration::days(CANDIDATE_RETENTION_DAYS);
        let closing = match valid_to.as_deref().and_then(timeutil::parse_iso) {
            Some(existing) if existing < due => timeutil::format_iso(existing),
            _ => timeutil::format_iso(due),
        };
        tx.execute("UPDATE commitments SET retention_status = 'expired', valid_to = ?2, updated_at = ?3 WHERE id = ?1", params![id, closing, now]).map_err(|err| write_failure(&err))?;
        append_status_revision(&tx, &id, &status, "retention_candidate_expired", "candidate_expired", json!({ "retention": "candidate-ttl", "retentionDays": CANDIDATE_RETENTION_DAYS, "expiredAt": timeutil::format_iso(due) }), &now)?;
        expired_candidates += 1;
    }

    let mut expired_evidence = 0u32;
    let evidence_cutoff = now_dt - Duration::days(EVIDENCE_RETENTION_DAYS);
    let evidence_rows: Vec<(String, String)> = {
        let mut statement = tx.prepare("SELECT id, recorded_at FROM evidence WHERE retention_status = 'active' AND excerpt <> '' ORDER BY id ASC").map_err(|err| read_failure(&err))?;
        let mapped = statement.query_map([], |row| Ok((row.get(0)?, row.get(1)?))).map_err(|err| read_failure(&err))?;
        let mut out = Vec::new();
        for entry in mapped { out.push(entry.map_err(|err| read_failure(&err))?); }
        out
    };
    for (evidence_id, recorded_at) in evidence_rows {
        control.checkpoint()?;
        let Some(recorded) = timeutil::parse_iso(&recorded_at) else { continue; };
        if recorded > evidence_cutoff { continue; }
        let due = recorded + Duration::days(EVIDENCE_RETENTION_DAYS);
        tx.execute("UPDATE evidence SET excerpt = '', retention_status = 'expired' WHERE id = ?1", [&evidence_id]).map_err(|err| write_failure(&err))?;
        tx.execute("UPDATE memory_envelope_blocks SET content = '', retention_status = 'expired', truncated = 1 WHERE evidence_id = ?1", [&evidence_id]).map_err(|err| write_failure(&err))?;
        tx.execute("DELETE FROM media_refs WHERE evidence_id = ?1", [&evidence_id]).map_err(|err| write_failure(&err))?;
        let linked: Vec<(String, String)> = {
            let mut statement = tx.prepare("SELECT c.id, c.status FROM commitments c WHERE c.evidence_id = ?1 OR c.id IN (SELECT commitment_id FROM commitment_evidence WHERE evidence_id = ?1) ORDER BY c.id ASC").map_err(|err| read_failure(&err))?;
            let mapped = statement.query_map([&evidence_id], |row| Ok((row.get(0)?, row.get(1)?))).map_err(|err| read_failure(&err))?;
            let mut out = Vec::new();
            for entry in mapped { out.push(entry.map_err(|err| read_failure(&err))?); }
            out
        };
        for (commitment_id, status) in linked {
            append_status_revision(&tx, &commitment_id, &status, "evidence_retention_expired", "evidence_retention_expired", json!({ "evidenceId": evidence_id, "retentionDays": EVIDENCE_RETENTION_DAYS, "expiredAt": timeutil::format_iso(due) }), &now)?;
        }
        expired_evidence += 1;
    }

    let mut expired_envelopes = 0u32;
    let envelope_rows: Vec<(String, String)> = {
        let mut statement = tx.prepare("SELECT id, recorded_at FROM memory_envelopes WHERE retention_status = 'active' ORDER BY id ASC").map_err(|err| read_failure(&err))?;
        let mapped = statement.query_map([], |row| Ok((row.get(0)?, row.get(1)?))).map_err(|err| read_failure(&err))?;
        let mut out = Vec::new();
        for entry in mapped { out.push(entry.map_err(|err| read_failure(&err))?); }
        out
    };
    for (envelope_id, recorded_at) in envelope_rows {
        control.checkpoint()?;
        let Some(recorded) = timeutil::parse_iso(&recorded_at) else { continue; };
        if recorded > evidence_cutoff { continue; }
        tx.execute("UPDATE memory_envelope_blocks SET content = '', retention_status = 'expired', truncated = 1 WHERE envelope_id = ?1", [&envelope_id]).map_err(|err| write_failure(&err))?;
        tx.execute("DELETE FROM media_refs WHERE envelope_id = ?1", [&envelope_id]).map_err(|err| write_failure(&err))?;
        let linked: Vec<String> = {
            let mut statement = tx.prepare("SELECT evidence_id FROM memory_envelope_blocks WHERE envelope_id = ?1").map_err(|err| read_failure(&err))?;
            let mapped = statement.query_map([&envelope_id], |row| row.get::<_, String>(0)).map_err(|err| read_failure(&err))?;
            let mut out = Vec::new();
            for entry in mapped { out.push(entry.map_err(|err| read_failure(&err))?); }
            out
        };
        for evidence_id in linked {
            tx.execute("UPDATE evidence SET excerpt = '', retention_status = 'expired' WHERE id = ?1 AND retention_status = 'active'", [&evidence_id]).map_err(|err| write_failure(&err))?;
        }
        let changed = tx.execute("UPDATE memory_envelopes SET retention_status = 'expired', updated_at = ?2 WHERE id = ?1 AND retention_status = 'active'", params![envelope_id, now]).map_err(|err| write_failure(&err))?;
        expired_envelopes += changed as u32;
    }

    // Context records (schema v10): a version expires when its own TTL or source evidence TTL has passed.
    let mut expired_records = 0u32;
    let record_rows: Vec<(String, String)> = {
        let mut statement = tx.prepare("SELECT logical_id, version_id FROM memory_record_versions WHERE retention_status = 'active' AND ((expires_at IS NOT NULL AND expires_at <= ?1) OR (source_evidence_expires_at IS NOT NULL AND source_evidence_expires_at <= ?1)) ORDER BY logical_id ASC, version ASC").map_err(|err| read_failure(&err))?;
        let mapped = statement.query_map([&now], |row| Ok((row.get(0)?, row.get(1)?))).map_err(|err| read_failure(&err))?;
        let mut out = Vec::new();
        for entry in mapped { out.push(entry.map_err(|err| read_failure(&err))?); }
        out
    };
    let mut touched_logicals: Vec<String> = Vec::new();
    for (logical_id, version_id) in record_rows {
        control.checkpoint()?;
        tx.execute("UPDATE memory_record_versions SET retention_status = 'expired' WHERE version_id = ?1", [&version_id]).map_err(|err| write_failure(&err))?;
        if !touched_logicals.contains(&logical_id) { touched_logicals.push(logical_id); }
    }
    for logical_id in &touched_logicals {
        let active: i64 = tx.query_row("SELECT COUNT(*) FROM memory_record_versions WHERE logical_id = ?1 AND retention_status = 'active'", [logical_id], |row| row.get(0)).map_err(|err| read_failure(&err))?;
        if active == 0 {
            let changed = tx.execute("UPDATE memory_records SET retention_status = 'expired', updated_at = ?2 WHERE logical_id = ?1 AND retention_status = 'active'", params![logical_id, now]).map_err(|err| write_failure(&err))?;
            if changed > 0 { expired_records += 1; }
        }
    }

    // Task state is bounded to its session TTL and expires hard.
    let _ = tx.execute("DELETE FROM memory_task_states WHERE expires_at <= ?1 OR retention_status <> 'active'", [&now]).map_err(|err| write_failure(&err))?;

    control.checkpoint()?;
    tx.commit().map_err(|err| write_failure(&err))?;
    Ok(MemoryRetentionSummary { ran_at: now, expired_candidates, expired_evidence, expired_envelopes, expired_records })
}
