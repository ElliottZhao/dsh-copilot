use std::path::PathBuf;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};
use dsh_copilot_contracts::core::{Actor, CallCtx, CallPurpose, Principal, PrincipalKind, ScopeKind, ScopeRef};
use dsh_copilot_contracts::error::DomainErrorCode;
use dsh_copilot_contracts::memory::{
    MemoryEnvelopeBlockInput, MemoryEnvelopeInput, MemoryForgetTarget, MemoryGovernRequest, MemoryIngestRequest,
    MemoryKind, MemoryMaintainAction, MemoryMaintainRequest, MemoryPolicyRequest, MemoryRecallRequest, MemoryRememberRequest,
    MemoryStatus, MemoryTransferRequest, RememberInput,
};
use dsh_copilot_memory_core::{CallRuntime, MemoryEngine, OpenOptions};

fn temp_dir(label: &str) -> PathBuf {
    let nonce = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
    let dir = std::env::temp_dir().join(format!("dsh-memory-gov-{label}-{}-{nonce}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}
fn project() -> ScopeRef { ScopeRef { kind: ScopeKind::Project, id: "proj-alpha".to_string() } }
fn actor() -> Actor {
    Actor {
        principal: Principal { id: "owner".to_string(), kind: PrincipalKind::Owner },
        scopes: vec![
            ScopeRef { kind: ScopeKind::User, id: "owner".to_string() },
            project(),
            ScopeRef { kind: ScopeKind::Session, id: "sess-alpha".to_string() },
        ],
        is_subagent: false, agent_id: None, cwd: None, roles: vec!["owner".to_string()],
    }
}
fn ctx(request_id: &str) -> CallCtx { CallCtx { actor: actor(), purpose: CallPurpose::Tool, request_id: request_id.to_string(), deadline: None, signal: None } }
fn runtime(now: &str, ids: &[&str]) -> CallRuntime { CallRuntime { now: Some(now.to_string()), ids: Some(ids.iter().map(|id| id.to_string()).collect()), ..Default::default() } }
fn envelope(source_id: &str, content: &str, recorded: &str) -> MemoryIngestRequest {
    MemoryIngestRequest::Envelope { envelope: MemoryEnvelopeInput {
        source_kind: "session_log".to_string(), source_id: source_id.to_string(),
        source_locator: format!("session://sess-alpha/events/{source_id}"), source_hash: None,
        recorded_at: Some(recorded.to_string()), occurred_at: Some(recorded.to_string()), sensitivity: None, source_trust: None,
        scope: Some(project()), blocks: vec![MemoryEnvelopeBlockInput { ordinal: 0, content: content.to_string(), locator: Some("message:1".to_string()), occurred_at: None, media_ref: None }],
    } }
}
fn candidate(content: &str, evidence: &str) -> MemoryRememberRequest {
    MemoryRememberRequest::Candidate { input: RememberInput {
        content: content.to_string(), kind: MemoryKind::Decision, scope: project(),
        evidence_refs: Some(vec![evidence.to_string()]), predicate: None, confidence: Some(0.8),
    } }
}
fn review() -> MemoryRecallRequest { MemoryRecallRequest { query: "project".to_string(), scopes: Some(vec![project()]), kinds: None, statuses: None, include_history: Some(true), limit: None, max_chars: None, deep: None, as_of: None, session_id: None } }

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn govern_state_machine_correction_history_and_scope_checks() {
    let dir = temp_dir("states");
    let path = dir.join("memory.sqlite");
    let engine = MemoryEngine::open(&path, OpenOptions::default()).await.unwrap();
    let t0 = "2026-12-23T10:00:00.000Z";
    let ingested = engine.ingest(envelope("s1", "The project uses Rust cores.", t0), ctx("i1"), runtime(t0, &["env_1", "ev_1"])).await.unwrap();
    assert_eq!(ingested.evidence_ids, vec!["ev_1".to_string()]);
    let remembered = engine.remember(candidate("The project uses Rust cores.", "ev_1"), ctx("r1"), runtime("2026-12-23T10:01:00.000Z", &["ev_auto_1", "rec_1"])).await.unwrap();
    let id = remembered.record.unwrap().id;
    assert_eq!(id, "rec_1");

    let got = engine.govern(MemoryGovernRequest::Get { id: id.clone() }, ctx("g1"), runtime("2026-12-23T10:02:00.000Z", &[])).await.unwrap();
    assert!(got.ok);
    assert_eq!(got.record.as_ref().unwrap().status, MemoryStatus::Candidate);
    let listed = engine.govern(MemoryGovernRequest::Review { scopes: None, statuses: Some(vec![MemoryStatus::Candidate]), limit: Some(10) }, ctx("g2"), runtime("2026-12-23T10:02:00.000Z", &[])).await.unwrap();
    assert!(listed.records.as_ref().unwrap().iter().any(|record| record.id == id));

    let confirmed = engine.govern(MemoryGovernRequest::Confirm { id: id.clone(), reason: "verified by user".to_string(), expected_rev: None }, ctx("g3"), runtime("2026-12-23T10:03:00.000Z", &[])).await.unwrap();
    assert!(confirmed.ok);
    let active = confirmed.record.unwrap();
    assert_eq!(active.status, MemoryStatus::Active);
    assert!(active.actionable && active.flags.user_confirmed && !active.flags.candidate);
    let again = engine.govern(MemoryGovernRequest::Confirm { id: id.clone(), reason: "again".to_string(), expected_rev: None }, ctx("g3b"), runtime("2026-12-23T10:03:10.000Z", &[])).await.unwrap();
    assert!(again.ok && again.record.unwrap().status == MemoryStatus::Active);
    let rejected = engine.govern(MemoryGovernRequest::Reject { id: id.clone(), reason: "late reject".to_string(), expected_rev: None }, ctx("g4"), runtime("2026-12-23T10:04:00.000Z", &[])).await.unwrap_err();
    assert_eq!(rejected.code, DomainErrorCode::MemoryInvalidTransition);

    let retracted = engine.govern(MemoryGovernRequest::Retract { id: id.clone(), reason: "wrong".to_string(), expected_rev: None }, ctx("g5"), runtime("2026-12-23T10:05:00.000Z", &[])).await.unwrap();
    assert_eq!(retracted.record.unwrap().status, MemoryStatus::Retracted);
    let archived = engine.govern(MemoryGovernRequest::Archive { id: id.clone(), reason: "old".to_string(), expected_rev: None }, ctx("g6"), runtime("2026-12-23T10:06:00.000Z", &[])).await.unwrap();
    assert_eq!(archived.record.unwrap().status, MemoryStatus::Archived);
    let archived_again = engine.govern(MemoryGovernRequest::Archive { id: id.clone(), reason: "old".to_string(), expected_rev: None }, ctx("g6b"), runtime("2026-12-23T10:06:10.000Z", &[])).await.unwrap();
    assert!(archived_again.ok);
    let correct_archived = engine.govern(MemoryGovernRequest::Correct { id: id.clone(), content: "should fail".to_string(), reason: "late".to_string(), expected_rev: None }, ctx("g6c"), runtime("2026-12-23T10:06:20.000Z", &["ev_x", "rec_x"])).await.unwrap_err();
    assert_eq!(correct_archived.code, DomainErrorCode::MemoryInvalidTransition);

    let second = engine.remember(candidate("The project uses TypeScript cores.", "ev_1"), ctx("r2"), runtime("2026-12-23T10:07:00.000Z", &["ev_auto_2", "rec_2"])).await.unwrap().record.unwrap();
    let corrected = engine.govern(MemoryGovernRequest::Correct { id: second.id.clone(), content: "The project uses Rust and TypeScript adapters.".to_string(), reason: "user fixed it".to_string(), expected_rev: None }, ctx("g7"), runtime("2026-12-23T10:08:00.000Z", &["ev_corr", "rec_corr"])).await.unwrap();
    assert!(corrected.ok, "correction must succeed: {corrected:?}");
    let new_record = corrected.record.unwrap();
    assert_eq!(new_record.id, "rec_corr");
    assert_eq!(new_record.status, MemoryStatus::Active);
    assert!(new_record.flags.user_confirmed);
    assert_eq!(new_record.content, "The project uses Rust and TypeScript adapters.");
    assert!(new_record.evidence_ids.contains(&"ev_corr".to_string()));
    assert!(new_record.evidence_ids.contains(&"ev_1".to_string()));
    let old = engine.govern(MemoryGovernRequest::Get { id: second.id.clone() }, ctx("g7b"), runtime("2026-12-23T10:08:10.000Z", &[])).await.unwrap();
    assert_eq!(old.record.unwrap().status, MemoryStatus::Superseded);
    let same = engine.govern(MemoryGovernRequest::Correct { id: new_record.id.clone(), content: new_record.content.clone(), reason: "noop".to_string(), expected_rev: None }, ctx("g7c"), runtime("2026-12-23T10:08:20.000Z", &["ev_x", "rec_x"])).await.unwrap_err();
    assert_eq!(same.code, DomainErrorCode::MemoryInvalidInput);
    let secret = engine.remember(candidate("The project uses a safe process.", "ev_1"), ctx("r3"), runtime("2026-12-23T10:09:00.000Z", &["ev_auto_3", "rec_3"])).await.unwrap().record.unwrap();
    let blocked = engine.govern(MemoryGovernRequest::Correct { id: secret.id.clone(), content: "password: sk-abcdefghijklmnop123456".to_string(), reason: "bad".to_string(), expected_rev: None }, ctx("g8"), runtime("2026-12-23T10:10:00.000Z", &["ev_x", "rec_x"])).await.unwrap_err();
    assert_eq!(blocked.code, DomainErrorCode::MemoryContentBlocked);

    let mut foreign_ctx = ctx("g9");
    foreign_ctx.actor.scopes = vec![ScopeRef { kind: ScopeKind::Project, id: "proj-other".to_string() }];
    let denied = engine.govern(MemoryGovernRequest::Get { id }, foreign_ctx, runtime("2026-12-23T10:11:00.000Z", &[])).await;
    assert_eq!(denied.unwrap_err().code, DomainErrorCode::MemoryNotFound);

    let corrected_view = engine.govern(MemoryGovernRequest::Get { id: "rec_corr".to_string() }, ctx("audit-corr"), runtime("2026-12-23T10:12:00.000Z", &[])).await.unwrap();
    assert_eq!(corrected_view.audit.unwrap_or_default().len(), 1, "correction creates a first active revision");
    let old_view = engine.govern(MemoryGovernRequest::Get { id: "rec_2".to_string() }, ctx("audit-old"), runtime("2026-12-23T10:12:00.000Z", &[])).await.unwrap();
    assert_eq!(old_view.audit.unwrap_or_default().len(), 2, "candidate creation plus superseded transition");
    engine.close().await.unwrap();
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn forget_hard_deletes_cascade_keeps_shared_evidence_and_audits_without_content() {
    let dir = temp_dir("forget");
    let path = dir.join("memory.sqlite");
    let engine = MemoryEngine::open(&path, OpenOptions::default()).await.unwrap();
    let t0 = "2026-12-23T10:00:00.000Z";
    let out = engine.ingest(envelope("s1", "Private fact one about the user.", t0), ctx("i1"), runtime(t0, &["env_1", "ev_1"])).await.unwrap();
    let _ = out;
    let rec1 = engine.remember(candidate("Private fact one about the user.", "ev_1"), ctx("r1"), runtime("2026-12-23T10:01:00.000Z", &["ev_auto_1", "rec_1"])).await.unwrap().record.unwrap();
    let _ = engine.ingest(envelope("s2", "Shared fact used by two memories.", t0), ctx("i2"), runtime(t0, &["env_2", "ev_2"])).await.unwrap();
    let rec2 = engine.remember(candidate("Shared fact memory A.", "ev_2"), ctx("r2"), runtime("2026-12-23T10:02:00.000Z", &["ev_auto_2", "rec_2"])).await.unwrap().record.unwrap();
    let _ = engine.remember(candidate("Shared fact memory B.", "ev_2"), ctx("r3"), runtime("2026-12-23T10:03:00.000Z", &["ev_auto_3", "rec_3"])).await.unwrap();

    let forgotten = engine.govern(MemoryGovernRequest::Forget { id: rec1.id.clone(), reason: "user asked to forget".to_string(), target: Some(MemoryForgetTarget::Commitment), expected_rev: None }, ctx("f1"), runtime("2026-12-23T10:04:00.000Z", &["audit_1"])).await.unwrap();
    assert!(forgotten.ok && forgotten.deleted == Some(true));
    let gone = engine.govern(MemoryGovernRequest::Get { id: rec1.id.clone() }, ctx("f1b"), runtime("2026-12-23T10:04:10.000Z", &[])).await;
    assert_eq!(gone.unwrap_err().code, DomainErrorCode::MemoryNotFound);
    let exported = engine.transfer(MemoryTransferRequest::Export, ctx("t1"), runtime("2026-12-23T10:05:00.000Z", &[])).await.unwrap();
    let doc = exported.document.unwrap();
    let data = doc.data.as_object().unwrap();
    let text = serde_json::to_string(&doc).unwrap();
    assert!(!text.contains("Private fact one"), "deleted content must not survive in export: {text}");
    let evidence_ids: Vec<&str> = data["evidence"].as_array().unwrap().iter().filter_map(|row| row["id"].as_str()).collect();
    assert!(!evidence_ids.contains(&"ev_1"), "unreferenced evidence is physically purged");
    assert!(evidence_ids.contains(&"ev_2"), "shared evidence survives a single commitment forget");

    let shared_forget = engine.govern(MemoryGovernRequest::Forget { id: rec2.id.clone(), reason: "forget one".to_string(), target: None, expected_rev: None }, ctx("f2"), runtime("2026-12-23T10:06:00.000Z", &["audit_2"])).await.unwrap();
    assert!(shared_forget.ok && shared_forget.deleted == Some(true));
    let exported = engine.transfer(MemoryTransferRequest::Export, ctx("t2"), runtime("2026-12-23T10:07:00.000Z", &[])).await.unwrap();
    let doc = serde_json::to_string(&exported.document.unwrap()).unwrap();
    assert!(doc.contains("ev_2"), "evidence still referenced by rec_3 must survive");
    assert!(!doc.contains("Shared fact memory A"), "forgotten record content must be gone");

    // Forget by default target falls through to an envelope id; a referenced envelope is refused atomically.
    let blocked = engine.govern(MemoryGovernRequest::Forget { id: "env_2".to_string(), reason: "remove source".to_string(), target: None, expected_rev: None }, ctx("f3"), runtime("2026-12-23T10:08:00.000Z", &["audit_3"])).await.unwrap_err();
    assert_eq!(blocked.code, DomainErrorCode::Conflict);
    engine.close().await.unwrap();

    let conn = rusqlite::Connection::open(&path).unwrap();
    let audit_count: i64 = conn.query_row("SELECT COUNT(*) FROM deletion_audit", [], |row| row.get(0)).unwrap();
    assert_eq!(audit_count, 2);
    let counts: String = conn.query_row("SELECT counts_json FROM deletion_audit WHERE commitment_id = 'rec_1'", [], |row| row.get(0)).unwrap();
    let parsed: serde_json::Value = serde_json::from_str(&counts).unwrap();
    assert_eq!(parsed["commitments"], 1);
    assert_eq!(parsed["evidence"], 2, "candidate primary and referenced supporting evidence are both unreferenced after erase");
    let audit_text: String = conn.query_row("SELECT group_concat(actor || reason_code || outcome || counts_json) FROM deletion_audit", [], |row| row.get(0)).unwrap();
    assert!(!audit_text.contains("Private fact one"), "audit rows never carry deleted content");
    let evidence_left: i64 = conn.query_row("SELECT COUNT(*) FROM evidence WHERE id = 'ev_1'", [], |row| row.get(0)).unwrap();
    assert_eq!(evidence_left, 0);
    let block_left: i64 = conn.query_row("SELECT COUNT(*) FROM memory_envelope_blocks WHERE evidence_id = 'ev_1'", [], |row| row.get(0)).unwrap();
    assert_eq!(block_left, 0);
    let env_left: i64 = conn.query_row("SELECT COUNT(*) FROM memory_envelopes WHERE id = 'env_1'", [], |row| row.get(0)).unwrap();
    assert_eq!(env_left, 0, "an envelope with no remaining blocks is removed");
    drop(conn);
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn retention_ttl_expires_candidates_evidence_envelopes_and_memory_records() {
    let dir = temp_dir("retention");
    let path = dir.join("memory.sqlite");
    let engine = MemoryEngine::open(&path, OpenOptions::default()).await.unwrap();
    let old = "2020-01-01T00:00:00.000Z";
    let _ = engine.ingest(envelope("old-source", "An expired candidate and its evidence.", old), ctx("i1"), runtime(old, &["env_old", "ev_old"])).await.unwrap();
    let _ = engine.remember(candidate("An expired candidate and its evidence.", "ev_old"), ctx("r1"), runtime(old, &["ev_auto_old", "rec_old"])).await.unwrap();
    let recent = "2026-12-23T10:00:00.000Z";
    let _ = engine.ingest(envelope("new-source", "A fresh candidate stays.", recent), ctx("i2"), runtime(recent, &["env_new", "ev_new"])).await.unwrap();
    let _ = engine.remember(candidate("A fresh candidate stays.", "ev_new"), ctx("r2"), runtime(recent, &["ev_auto_new", "rec_new"])).await.unwrap();

    // Insert v10 context records directly at the storage seam: an expired memory record and an expired task state.
    {
        let conn = rusqlite::Connection::open(&path).unwrap();
        let _ = conn.execute_batch("INSERT INTO memory_records(logical_id, scope_type, scope_id, latest_version_id, version_count, sensitivity, retention_status, created_at, updated_at) VALUES ('log_old','project','proj-alpha','ver_old',1,'normal','active','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z');\
          INSERT INTO memory_record_versions(version_id, logical_id, version, scope_type, scope_id, memory_type, claim, context_json, applicability_json, evidence_refs_json, verification_refs_json, outcome_refs_json, confidence_interval_json, provenance_json, authority_class, epistemic_status, evidence_tier, governance, validity, sensitivity, retention_policy, retention_status, expires_at, source_evidence_expires_at, content_hash, created_at) VALUES ('ver_old','log_old',1,'project','proj-alpha','semantic','old claim','{}','{}','[]','[]','[]','{}','{}','user','confirmed','direct','active','current','normal','evidence-30d','active','2021-01-01T00:00:00.000Z','2021-01-01T00:00:00.000Z','h','2020-01-01T00:00:00.000Z');\
          INSERT INTO memory_task_states(id, scope_type, scope_id, task_key, status, statement, retention_policy, retention_status, expires_at, created_at, updated_at) VALUES ('task_old','task','task-1','k','active','old state','session','active','2021-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z');");
    }
    let ran_at = "2026-12-23T12:00:00.000Z";
    let result = engine.maintain(MemoryMaintainRequest { action: MemoryMaintainAction::Retention, compact: None }, ctx("m1"), runtime(ran_at, &[])).await.unwrap();
    assert!(result.ok);
    let summary = result.retention.unwrap();
    assert_eq!(summary.ran_at, ran_at);
    assert_eq!(summary.expired_candidates, 1);
    assert!(summary.expired_evidence >= 1);
    assert_eq!(summary.expired_envelopes, 1);
    assert_eq!(summary.expired_records, 1);

    let exported = engine.transfer(MemoryTransferRequest::Export, ctx("t1"), runtime(ran_at, &[])).await.unwrap().document.unwrap();
    let evidence = exported.data["evidence"].as_array().unwrap();
    let old_ev = evidence.iter().find(|row| row["id"] == "ev_old").unwrap();
    assert_eq!(old_ev["retentionStatus"], "expired");
    assert_eq!(old_ev["excerpt"], "", "expired evidence content is cleared but metadata and hash remain");
    let new_ev = evidence.iter().find(|row| row["id"] == "ev_new").unwrap();
    assert_eq!(new_ev["retentionStatus"], "active");
    let fresh = engine.govern(MemoryGovernRequest::Get { id: "rec_new".to_string() }, ctx("g1"), runtime(ran_at, &[])).await.unwrap().record.unwrap();
    assert!(!fresh.flags.stale);
    let old_rec = engine.govern(MemoryGovernRequest::Get { id: "rec_old".to_string() }, ctx("g2"), runtime(ran_at, &[])).await.unwrap().record.unwrap();
    assert!(old_rec.flags.stale);
    engine.close().await.unwrap();
    // Public projections cover the expired record flag, the cleared envelope and the expired counters.
    let reopened = MemoryEngine::open(&path, OpenOptions::default()).await.unwrap();
    let expired_rec = reopened.govern(MemoryGovernRequest::Get { id: "rec_old".to_string() }, ctx("g3"), runtime(ran_at, &[])).await.unwrap().record.unwrap();
    assert!(expired_rec.flags.expired, "expired candidate is reported through the public record flags");
    assert!(expired_rec.flags.stale);
    let envelope = reopened.govern(MemoryGovernRequest::GetEnvelope { id: "env_old".to_string() }, ctx("g4"), runtime(ran_at, &[])).await.unwrap();
    let envelope = envelope.data.unwrap();
    assert_eq!(envelope.pointer("/envelope/retentionStatus").and_then(|value| value.as_str()), Some("expired"));
    let blocks = envelope.pointer("/envelope/blocks").and_then(|value| value.as_array()).unwrap();
    assert!(!blocks.is_empty());
    assert!(blocks.iter().all(|block| block["content"] == ""), "envelope block content is cleared by TTL");
    let quality = reopened.policy(MemoryPolicyRequest::QualityOps, ctx("quality-after-retention"), runtime(ran_at, &[])).await.unwrap().quality.unwrap();
    assert_eq!(quality.retained.expired, 1);
    reopened.close().await.unwrap();
    // Storage-layer exception: legacy memory_record_versions / memory_task_states rows written by
    // pre-Rust ledgers have no public read projection; their TTL cleanup is asserted directly.
    let conn = rusqlite::Connection::open(&path).unwrap();
    let record_status: String = conn.query_row("SELECT retention_status FROM memory_record_versions WHERE version_id = 'ver_old'", [], |row| row.get(0)).unwrap();
    assert_ne!(record_status, "active");
    let task_left: i64 = conn.query_row("SELECT COUNT(*) FROM memory_task_states WHERE id = 'task_old'", [], |row| row.get(0)).unwrap();
    assert_eq!(task_left, 0);
    drop(conn);
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn maintain_rebuilds_and_verifies_index_compacts_storage_and_reports_status() {
    let dir = temp_dir("maintain");
    let path = dir.join("memory.sqlite");
    let engine = MemoryEngine::open(&path, OpenOptions::default()).await.unwrap();
    let t0 = "2026-12-23T10:00:00.000Z";
    let _ = engine.ingest(envelope("s1", "Indexed content.", t0), ctx("i1"), runtime(t0, &["env_1", "ev_1"])).await.unwrap();
    let _ = engine.remember(candidate("Indexed content for maintenance.", "ev_1"), ctx("r1"), runtime(t0, &["ev_auto_1", "rec_1"])).await.unwrap();
    let verify = engine.maintain(MemoryMaintainRequest { action: MemoryMaintainAction::VerifyIndex, compact: None }, ctx("m1"), runtime(t0, &[])).await.unwrap();
    let report = verify.index.unwrap();
    assert!(report.ok);
    assert_eq!((report.expected, report.indexed, report.missing, report.repaired), (1, 1, 0, false));
    {
        let conn = rusqlite::Connection::open(&path).unwrap();
        conn.execute_batch("DELETE FROM memory_maintenance_index").unwrap();
    }
    let missing = engine.maintain(MemoryMaintainRequest { action: MemoryMaintainAction::VerifyIndex, compact: None }, ctx("m2"), runtime(t0, &[])).await.unwrap().index.unwrap();
    assert!(!missing.ok);
    assert_eq!(missing.missing, 1);
    let rebuilt = engine.maintain(MemoryMaintainRequest { action: MemoryMaintainAction::RebuildIndex, compact: None }, ctx("m3"), runtime(t0, &[])).await.unwrap().index.unwrap();
    assert!(rebuilt.ok && rebuilt.repaired);
    assert_eq!((rebuilt.expected, rebuilt.indexed, rebuilt.missing), (1, 1, 0));
    let verified = engine.maintain(MemoryMaintainRequest { action: MemoryMaintainAction::VerifyIndex, compact: None }, ctx("m4"), runtime(t0, &[])).await.unwrap().index.unwrap();
    assert!(verified.ok);

    // A concurrent reader must not be starved or corrupted by storage maintenance.
    let reader = Arc::new(engine);
    let reader_engine = reader.clone();
    let mut maintenance_query = review();
    maintenance_query.query = "maintenance".to_string();
    let read_task = tokio::spawn(async move { reader_engine.recall(maintenance_query, ctx("read-during-maintain"), runtime(t0, &[])).await });
    let storage = reader.maintain(MemoryMaintainRequest { action: MemoryMaintainAction::Storage, compact: Some(true) }, ctx("m5"), runtime(t0, &[])).await.unwrap();
    let maintenance = storage.maintenance.as_ref().unwrap();
    assert!(storage.ok);
    assert!(maintenance.database_bytes_before > 0);
    assert!(maintenance.database_bytes_after > 0);
    assert!(maintenance.warnings.iter().all(|warning| ["wal-checkpoint-busy", "wal-checkpoint-failed", "vacuum-busy", "vacuum-failed"].contains(&warning.as_str())));
    let recall_result = read_task.await.unwrap().unwrap();
    assert_eq!(recall_result.total, 1);
    // Compaction may report busy when a concurrent reader pins the WAL; a later quiet pass succeeds.
    if !maintenance.compacted {
        let retried = reader.maintain(MemoryMaintainRequest { action: MemoryMaintainAction::Storage, compact: Some(true) }, ctx("m5b"), runtime(t0, &[])).await.unwrap().maintenance.unwrap();
        assert!(retried.compacted || retried.busy, "busy is an explicit outcome, never an internal error");
    }
    let status = reader.maintain(MemoryMaintainRequest { action: MemoryMaintainAction::Status, compact: None }, ctx("m6"), runtime(t0, &[])).await.unwrap().status.unwrap();
    assert!(status.open);
    assert_eq!(status.schema_version, 10);
    assert_eq!(status.record_count, 1);
    // The test core opens without a sqlite-vec extension: that capacity is now reported, never silent.
    assert_eq!(status.degraded, vec!["sqlite-vec-unavailable".to_string()]);
    let non_compact = reader.maintain(MemoryMaintainRequest { action: MemoryMaintainAction::Storage, compact: Some(false) }, ctx("m7"), runtime(t0, &[])).await.unwrap().maintenance.unwrap();
    assert!(!non_compact.compacted);
    reader.close().await.unwrap();
    std::fs::remove_dir_all(&dir).ok();
}
