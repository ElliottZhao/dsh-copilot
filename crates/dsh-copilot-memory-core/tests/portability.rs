use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};
use dsh_copilot_contracts::core::{Actor, CallCtx, CallPurpose, Principal, PrincipalKind, ScopeKind, ScopeRef};
use dsh_copilot_contracts::error::DomainErrorCode;
use dsh_copilot_contracts::memory::{
    MemoryEnvelopeBlockInput, MemoryEnvelopeInput, MemoryGovernRequest, MemoryForgetTarget, MemoryIngestRequest,
    MemoryKind, MemoryRememberRequest, MemoryTransferRequest, RememberInput,
};
use dsh_copilot_memory_core::{CallRuntime, MemoryEngine, OpenOptions};

fn temp_dir(label: &str) -> PathBuf {
    let nonce = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
    let dir = std::env::temp_dir().join(format!("dsh-memory-port-{label}-{}-{nonce}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}
fn project() -> ScopeRef { ScopeRef { kind: ScopeKind::Project, id: "proj-alpha".to_string() } }
fn ctx(request_id: &str) -> CallCtx {
    CallCtx {
        actor: Actor {
            principal: Principal { id: "owner".to_string(), kind: PrincipalKind::Owner },
            scopes: vec![ScopeRef { kind: ScopeKind::User, id: "owner".to_string() }, project(), ScopeRef { kind: ScopeKind::Session, id: "sess-alpha".to_string() }],
            is_subagent: false, agent_id: None, cwd: None, roles: vec!["owner".to_string()],
        },
        purpose: CallPurpose::Tool, request_id: request_id.to_string(), deadline: None, signal: None,
    }
}
fn runtime(now: &str, ids: &[&str]) -> CallRuntime { CallRuntime { now: Some(now.to_string()), ids: Some(ids.iter().map(|id| id.to_string()).collect()) } }

async fn seed(engine: &MemoryEngine) {
    let t0 = "2026-12-23T10:00:00.000Z";
    let envelope = MemoryIngestRequest::Envelope { envelope: MemoryEnvelopeInput {
        source_kind: "session_log".to_string(), source_id: "s1:turn:1".to_string(), source_locator: "session://sess-alpha/events/1".to_string(),
        source_hash: None, recorded_at: Some(t0.to_string()), occurred_at: Some(t0.to_string()), sensitivity: None, source_trust: None, scope: Some(project()),
        blocks: vec![MemoryEnvelopeBlockInput { ordinal: 0, content: "Portable memory uses Rust.".to_string(), locator: Some("message:1".to_string()), occurred_at: None }],
    } };
    let ingested = engine.ingest(envelope, ctx("seed-ingest"), runtime(t0, &["env_port_1", "ev_port_1"])).await.unwrap();
    assert_eq!(ingested.evidence_ids, vec!["ev_port_1".to_string()]);
    let remembered = engine.remember(MemoryRememberRequest::Candidate { input: RememberInput {
        content: "Portable memory uses Rust.".to_string(), kind: MemoryKind::Decision, scope: project(),
        evidence_refs: Some(vec!["ev_port_1".to_string()]), predicate: Some("stack".to_string()), confidence: Some(0.75),
    } }, ctx("seed-remember"), runtime("2026-12-23T10:01:00.000Z", &["ev_auto_port_1", "rec_port_1"])).await.unwrap();
    assert_eq!(remembered.record.unwrap().id, "rec_port_1");
    let _ = engine.govern(MemoryGovernRequest::Confirm { id: "rec_port_1".to_string(), reason: "confirmed".to_string(), expected_rev: None }, ctx("seed-confirm"), runtime("2026-12-23T10:02:00.000Z", &[])).await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn export_import_round_trips_frozen_legacy_ledger_preserving_golden_recall_and_idempotence() {
    let dir = temp_dir("golden");
    let source = dir.join("source.sqlite");
    std::fs::copy(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../packages/memory/test-support/fixtures/legacy-v10.sqlite"), &source).unwrap();
    let golden: serde_json::Value = serde_json::from_str(include_str!("../../../packages/memory/test-support/fixtures/legacy-recall.expected.json")).unwrap();
    let actor: Actor = serde_json::from_value(golden["actor"].clone()).unwrap();
    let clock = golden["clock"].as_str().unwrap().to_string();
    let golden_ctx = |name: &str| CallCtx { actor: actor.clone(), purpose: CallPurpose::Tool, request_id: format!("golden-{name}"), deadline: None, signal: None };

    let source_engine = MemoryEngine::open(&source, OpenOptions::default()).await.unwrap();
    let exported = source_engine.transfer(MemoryTransferRequest::Export, ctx("export-legacy"), runtime(&clock, &[])).await.unwrap();
    assert!(exported.ok);
    let document = exported.document.unwrap();
    assert_eq!(document.format, "dsh-copilot-memory-transfer");
    assert!(!document.includes_secrets);
    assert!(document.data["commitments"].as_array().unwrap().len() >= 5);
    source_engine.close().await.unwrap();

    let target = dir.join("target.sqlite");
    let target_engine = MemoryEngine::open(&target, OpenOptions::default()).await.unwrap();
    let imported = target_engine.transfer(MemoryTransferRequest::Import { document: document.clone() }, ctx("import-legacy"), runtime(&clock, &[])).await.unwrap();
    assert!(imported.ok);
    let summary = imported.imported.unwrap();
    assert_eq!(summary.commitments as usize, document.data["commitments"].as_array().unwrap().len());
    assert_eq!(summary.evidence as usize, document.data["evidence"].as_array().unwrap().len());
    assert_eq!(summary.revisions as usize, document.data["revisions"].as_array().unwrap().len());

    // The imported ledger answers the frozen legacy corpus exactly like the old TypeScript implementation.
    for case in golden["cases"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let request: dsh_copilot_contracts::memory::MemoryRecallRequest = serde_json::from_value(case["request"].clone()).unwrap();
        let expected: dsh_copilot_contracts::memory::MemoryRecallResult = serde_json::from_value(case["expected"].clone()).unwrap();
        let actual = target_engine.recall(request, golden_ctx(name), runtime(&clock, &[])).await.unwrap();
        assert_eq!(actual, expected, "imported ledger diverged from legacy parity for {name}");
    }

    // Replay is idempotent: nothing is duplicated and a second import reports zero inserted rows.
    let replay = target_engine.transfer(MemoryTransferRequest::Import { document: document.clone() }, ctx("import-replay"), runtime(&clock, &[])).await.unwrap();
    assert!(replay.ok);
    let replay_summary = replay.imported.unwrap();
    assert_eq!((replay_summary.commitments, replay_summary.evidence, replay_summary.revisions), (0, 0, 0));
    let after = target_engine.transfer(MemoryTransferRequest::Export, ctx("export-target"), runtime(&clock, &[])).await.unwrap().document.unwrap();
    assert_eq!(after.data["commitments"].as_array().unwrap().len(), document.data["commitments"].as_array().unwrap().len());
    assert_eq!(after.data["evidence"].as_array().unwrap().len(), document.data["evidence"].as_array().unwrap().len());
    target_engine.close().await.unwrap();

    let source_conn = rusqlite::Connection::open(&source).unwrap();
    let target_conn = rusqlite::Connection::open(&target).unwrap();
    for (table, column) in [("commitments", "id"), ("evidence", "id"), ("commitment_revisions", "id")] {
        let from: i64 = source_conn.query_row(&format!("SELECT COUNT(*) FROM {table} WHERE {column} IS NOT NULL"), [], |row| row.get(0)).unwrap();
        let to: i64 = target_conn.query_row(&format!("SELECT COUNT(*) FROM {table} WHERE {column} IS NOT NULL"), [], |row| row.get(0)).unwrap();
        assert_eq!(from, to, "row count parity for {table}");
    }
    drop(source_conn);
    drop(target_conn);
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn secrets_never_export_and_forget_rewrites_existing_snapshot_copies() {
    let dir = temp_dir("secrets");
    let path = dir.join("memory.sqlite");
    let engine = MemoryEngine::open(&path, OpenOptions::default()).await.unwrap();
    seed(&engine).await;
    {
        let conn = rusqlite::Connection::open(&path).unwrap();
        conn.execute_batch("INSERT INTO evidence(id, scope_type, scope_id, source_kind, source_ref, excerpt, content_hash, recorded_at, source_trust, sensitivity, retention_status, created_at) VALUES ('ev_secret','project','proj-alpha','manual','secret-ref','sk-abcdefghijklmnopqrstuvwxyz012345','h','2026-12-23T10:00:00.000Z','user_direct','secret','active','2026-12-23T10:00:00.000Z');\
            INSERT INTO commitments(id, kind, status, scope_type, scope_id, content, excerpt, content_hash, evidence_id, source_trust, policy_version, generator_version, user_confirmed, asserted_at, recorded_at, updated_at, sensitivity, retention_status) VALUES ('rec_secret','fact','active','project','proj-alpha','sk-abcdefghijklmnopqrstuvwxyz012345','sk-abcdefghijklmnopqrstuvwxyz012345','h','ev_secret','user_direct','p','g',1,'2026-12-23T10:00:00.000Z','2026-12-23T10:00:00.000Z','2026-12-23T10:00:00.000Z','secret','active');").unwrap();
    }
    let exported = engine.transfer(MemoryTransferRequest::Export, ctx("export"), runtime("2026-12-23T10:03:00.000Z", &[])).await.unwrap().document.unwrap();
    let text = serde_json::to_string(&exported).unwrap();
    assert!(!text.contains("sk-abcdefghijklmnopqrstuvwxyz012345"));
    assert!(!text.contains("rec_secret"));
    assert!(!text.contains("ev_secret"));
    let summary = &exported.data["summary"];
    assert_eq!(summary["excludedSecretSensitivity"], 2, "one secret evidence and one secret commitment are excluded");
    assert_eq!(exported.includes_secrets, false);

    let backup = engine.transfer(MemoryTransferRequest::CreateBackup, ctx("backup"), runtime("2026-12-23T10:04:00.000Z", &["copy_b1"])).await.unwrap();
    let copy_id = backup.copy.unwrap().id;
    let forgotten = engine.govern(MemoryGovernRequest::Forget { id: "rec_port_1".to_string(), reason: "erase".to_string(), target: Some(MemoryForgetTarget::Commitment), expected_rev: None }, ctx("forget"), runtime("2026-12-23T10:05:00.000Z", &["audit_1"])).await.unwrap();
    assert!(forgotten.ok && forgotten.deleted == Some(true));
    let copy_document = engine.transfer(MemoryTransferRequest::GetCopy { id: copy_id.clone() }, ctx("get-copy"), runtime("2026-12-23T10:06:00.000Z", &[])).await.unwrap().document.unwrap();
    let copy_text = serde_json::to_string(&copy_document).unwrap();
    assert!(!copy_text.contains("Portable memory uses Rust."), "plugin-owned backups must be scrubbed on hard delete");
    assert!(!copy_text.contains("ev_port_1"));
    let copies = engine.transfer(MemoryTransferRequest::ListCopies, ctx("list"), runtime("2026-12-23T10:06:00.000Z", &[])).await.unwrap().copies.unwrap();
    assert_eq!(copies.len(), 1);
    assert_eq!(copies[0].id, "copy_b1");
    assert!(copies[0].size > 0);
    assert_eq!(copies[0].sha256.len(), 64);
    assert_eq!(copies[0].kind, dsh_copilot_contracts::memory::MemoryTransferCopyKind::Backup);
    engine.close().await.unwrap();
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn import_rejects_invalid_secret_or_truncated_documents_atomically_and_accepts_legacy_format() {
    let dir = temp_dir("atomic");
    let source = dir.join("source.sqlite");
    let source_engine = MemoryEngine::open(&source, OpenOptions::default()).await.unwrap();
    seed(&source_engine).await;
    let document = source_engine.transfer(MemoryTransferRequest::Export, ctx("export"), runtime("2026-12-23T10:03:00.000Z", &[])).await.unwrap().document.unwrap();
    source_engine.close().await.unwrap();

    let target = dir.join("target.sqlite");
    let target_engine = MemoryEngine::open(&target, OpenOptions::default()).await.unwrap();
    let mut invalid = document.clone();
    invalid.data["commitments"][0]["content"] = serde_json::Value::Null;
    let err = target_engine.transfer(MemoryTransferRequest::Import { document: invalid }, ctx("bad-content"), runtime("2026-12-23T10:04:00.000Z", &[])).await.unwrap_err();
    assert_eq!(err.code, DomainErrorCode::MemoryInvalidInput);
    let empty = target_engine.transfer(MemoryTransferRequest::Export, ctx("after-bad"), runtime("2026-12-23T10:04:01.000Z", &[])).await.unwrap().document.unwrap();
    assert_eq!(empty.data["commitments"].as_array().unwrap().len(), 0, "failed validation commits nothing");
    assert_eq!(empty.data["evidence"].as_array().unwrap().len(), 0);

    let mut secret = document.clone();
    secret.data["commitments"][0]["content"] = serde_json::Value::String("sk-abcdefghijklmnopqrstuvwxyz012345".to_string());
    let err = target_engine.transfer(MemoryTransferRequest::Import { document: secret }, ctx("bad-secret"), runtime("2026-12-23T10:04:02.000Z", &[])).await.unwrap_err();
    assert_eq!(err.code, DomainErrorCode::MemoryContentBlocked);
    let mut leaking = document.clone();
    leaking.includes_secrets = true;
    let err = target_engine.transfer(MemoryTransferRequest::Import { document: leaking }, ctx("bad-flag"), runtime("2026-12-23T10:04:03.000Z", &[])).await.unwrap_err();
    assert_eq!(err.code, DomainErrorCode::MemoryInvalidInput);

    // Legacy v2 export payload (wrapped as document data, legacy format marker) is accepted.
    let mut legacy = document.clone();
    legacy.format = "dsh-copilot-memory-export".to_string();
    legacy.format_version = 2;
    let imported = target_engine.transfer(MemoryTransferRequest::Import { document: legacy }, ctx("legacy-import"), runtime("2026-12-23T10:04:04.000Z", &[])).await.unwrap();
    assert!(imported.ok);
    let summary = imported.imported.unwrap();
    assert_eq!(summary.commitments, 1);
    assert_eq!(summary.evidence, 2, "candidate primary evidence and its referenced supporting evidence both round-trip");
    assert_eq!(summary.revisions, 2);
    let recalled = target_engine.recall(dsh_copilot_contracts::memory::MemoryRecallRequest { query: "Portable".to_string(), scopes: Some(vec![project()]), kinds: None, statuses: None, include_history: None, limit: None, max_chars: None, deep: None, as_of: None }, ctx("recall-after"), runtime("2026-12-23T10:05:00.000Z", &[])).await.unwrap();
    assert_eq!(recalled.total, 1);
    assert_eq!(recalled.items[0].id, "rec_port_1");
    assert_eq!(recalled.items[0].status, dsh_copilot_contracts::memory::MemoryStatus::Active);

    let mut unsupported = document.clone();
    unsupported.format = "other-format".to_string();
    let err = target_engine.transfer(MemoryTransferRequest::Import { document: unsupported }, ctx("bad-format"), runtime("2026-12-23T10:06:00.000Z", &[])).await.unwrap_err();
    assert_eq!(err.code, DomainErrorCode::MemoryInvalidInput);
    let mut future = document.clone();
    future.format_version = 99;
    let err = target_engine.transfer(MemoryTransferRequest::Import { document: future }, ctx("future-format"), runtime("2026-12-23T10:06:01.000Z", &[])).await.unwrap_err();
    assert_eq!(err.code, DomainErrorCode::Unsupported);
    target_engine.close().await.unwrap();
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn export_and_backup_copy_lifecycle_validates_missing_ids_and_scope_administration() {
    let dir = temp_dir("copies");
    let path = dir.join("memory.sqlite");
    let engine = MemoryEngine::open(&path, OpenOptions::default()).await.unwrap();
    seed(&engine).await;
    let created = engine.transfer(MemoryTransferRequest::CreateExport, ctx("create-export"), runtime("2026-12-23T10:07:00.000Z", &["copy_e1"])).await.unwrap();
    let copy = created.copy.unwrap();
    assert_eq!(copy.id, "copy_e1");
    assert_eq!(copy.kind, dsh_copilot_contracts::memory::MemoryTransferCopyKind::Export);
    assert_eq!(copy.schema_version, 10);
    assert_eq!(copy.sha256.len(), 64);
    let fetched = engine.transfer(MemoryTransferRequest::GetCopy { id: copy.id.clone() }, ctx("get"), runtime("2026-12-23T10:08:00.000Z", &[])).await.unwrap();
    assert_eq!(fetched.document.unwrap().data["commitments"].as_array().unwrap().len(), 1);
    let listed = engine.transfer(MemoryTransferRequest::ListCopies, ctx("list"), runtime("2026-12-23T10:08:01.000Z", &[])).await.unwrap().copies.unwrap();
    assert_eq!(listed.len(), 1);
    let deleted = engine.transfer(MemoryTransferRequest::DeleteCopy { id: copy.id.clone() }, ctx("delete"), runtime("2026-12-23T10:09:00.000Z", &[])).await.unwrap();
    assert_eq!(deleted.deleted, Some(true));
    let deleted_again = engine.transfer(MemoryTransferRequest::DeleteCopy { id: copy.id.clone() }, ctx("delete-again"), runtime("2026-12-23T10:09:01.000Z", &[])).await.unwrap();
    assert_eq!(deleted_again.deleted, Some(false));
    let missing = engine.transfer(MemoryTransferRequest::GetCopy { id: copy.id.clone() }, ctx("get-missing"), runtime("2026-12-23T10:09:02.000Z", &[])).await;
    assert_eq!(missing.unwrap_err().code, DomainErrorCode::MemoryNotFound);
    let err = engine.transfer(MemoryTransferRequest::GetCopy { id: String::new() }, ctx("get-empty"), runtime("2026-12-23T10:09:03.000Z", &[])).await.unwrap_err();
    assert_eq!(err.code, DomainErrorCode::MemoryInvalidInput);
    let mut agent_ctx = ctx("agent-export");
    agent_ctx.actor.principal = Principal { id: "agent-1".to_string(), kind: PrincipalKind::Agent };
    let denied = engine.transfer(MemoryTransferRequest::Export, agent_ctx, runtime("2026-12-23T10:09:04.000Z", &[])).await;
    assert_eq!(denied.unwrap_err().code, DomainErrorCode::Forbidden);
    engine.close().await.unwrap();
    std::fs::remove_dir_all(&dir).ok();
}
