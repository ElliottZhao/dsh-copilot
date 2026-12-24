use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};
use dsh_copilot_contracts::core::{Actor, CallCtx, CallPurpose, Principal, PrincipalKind, ScopeKind, ScopeRef};
use dsh_copilot_contracts::error::DomainErrorCode;
use dsh_copilot_contracts::memory::{
    MemoryEnvelopeBlockInput, MemoryEnvelopeInput, MemoryIngestRequest, MemoryKind, MemoryRememberRequest, RememberInput,
};
use dsh_copilot_contracts::portability::{MemoryTransferEntry, MemoryTransferStreamRequest, MemoryTransferStreamResult};
use dsh_copilot_memory_core::{CallRuntime, MemoryEngine, OpenOptions};

fn temp_dir(label: &str) -> PathBuf {
    let nonce = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
    let dir = std::env::temp_dir().join(format!("dsh-memory-stream-{label}-{}-{nonce}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}
fn project() -> ScopeRef { ScopeRef { kind: ScopeKind::Project, id: "proj-alpha".to_string() } }
fn ctx(request_id: &str) -> CallCtx {
    CallCtx {
        actor: Actor {
            principal: Principal { id: "owner".to_string(), kind: PrincipalKind::Owner },
            scopes: vec![ScopeRef { kind: ScopeKind::User, id: "owner".to_string() }, project()],
            is_subagent: false, agent_id: None, cwd: None, roles: vec!["owner".to_string()],
        },
        purpose: CallPurpose::Tool, request_id: request_id.to_string(), deadline: None, signal: None,
    }
}
fn runtime(now: &str, ids: &[&str]) -> CallRuntime { CallRuntime { now: Some(now.to_string()), ids: Some(ids.iter().map(|id| id.to_string()).collect()), ..Default::default() } }
fn now() -> &'static str { "2026-12-23T10:00:00.000Z" }

async fn seed(engine: &MemoryEngine) {
    let t0 = "2026-12-23T10:00:00.000Z";
    let envelope = MemoryIngestRequest::Envelope { envelope: MemoryEnvelopeInput {
        source_kind: "session_log".to_string(), source_id: "s1:turn:1".to_string(), source_locator: "session://sess-alpha/events/1".to_string(),
        source_hash: None, recorded_at: Some(t0.to_string()), occurred_at: Some(t0.to_string()), sensitivity: None, source_trust: None, scope: Some(project()),
        blocks: vec![MemoryEnvelopeBlockInput { ordinal: 0, content: "Streaming export uses Rust.".to_string(), locator: Some("message:1".to_string()), occurred_at: None, media_ref: None }],
    } };
    let _ = engine.ingest(envelope, ctx("seed-ingest"), runtime(t0, &["env_stream_1", "ev_stream_1"])).await.unwrap();
    let _ = engine.remember(MemoryRememberRequest::Candidate { input: RememberInput {
        content: "Streaming export uses Rust.".to_string(), kind: MemoryKind::Fact, scope: project(),
        evidence_refs: Some(vec!["ev_stream_1".to_string()]), predicate: None, confidence: Some(0.5),
    } }, ctx("seed-remember"), runtime("2026-12-23T10:01:00.000Z", &["ev_auto_stream_1", "rec_stream_1"])).await.unwrap();
}

async fn stream(engine: &MemoryEngine, request: MemoryTransferStreamRequest, id: &str) -> MemoryTransferStreamResult {
    engine.transfer_stream_with_token(request, ctx(id), runtime(now(), &[]), None).await.unwrap()
}

async fn stage_chunk(engine: &MemoryEngine, session: &str, sequence: u32, entries: Vec<MemoryTransferEntry>, id: &str) -> MemoryTransferStreamResult {
    engine.transfer_stream_with_token(MemoryTransferStreamRequest::ImportChunk { session_id: session.to_string(), sequence, entries }, ctx(id), runtime(now(), &[]), None).await.unwrap()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn export_stream_is_resumable_idempotent_and_import_commits_atomically() {
    let dir = temp_dir("roundtrip");
    let source_path = dir.join("source.sqlite");
    let source = MemoryEngine::open(&source_path, OpenOptions::default()).await.unwrap();
    seed(&source).await;
    let first = stream(&source, MemoryTransferStreamRequest::BeginExport { session_id: "export-1".to_string() }, "begin-export").await;
    assert!(first.ok);
    assert_eq!(first.state.as_deref(), Some("open"));
    let total = first.total_staged.unwrap();
    assert_eq!(total, 4, "one commitment, two evidence records (candidate claim plus supporting evidence), one revision, zero relations");
    // Beginning the same session again is idempotent and does not regenerate chunks.
    let again = stream(&source, MemoryTransferStreamRequest::BeginExport { session_id: "export-1".to_string() }, "begin-export-again").await;
    assert!(again.ok && again.total_staged == Some(total));
    let mut cursor = 0u32;
    let mut collected: Vec<MemoryTransferEntry> = Vec::new();
    let mut chunk_calls = 0;
    loop {
        let chunk = stream(&source, MemoryTransferStreamRequest::ExportChunk { session_id: "export-1".to_string(), cursor, max_bytes: 512 }, &format!("chunk-{chunk_calls}")).await;
        assert!(chunk.ok);
        let entries = chunk.entries.unwrap();
        assert!(!entries.is_empty());
        chunk_calls += 1;
        collected.extend(entries.clone());
        // Reading the same cursor twice returns the same entries (idempotent replay).
        let replay = stream(&source, MemoryTransferStreamRequest::ExportChunk { session_id: "export-1".to_string(), cursor, max_bytes: 512 }, &format!("chunk-replay-{chunk_calls}")).await;
        assert_eq!(replay.entries.unwrap(), entries);
        cursor = chunk.next_cursor.unwrap();
        if chunk.done.unwrap() { break; }
        assert!(chunk_calls < 10);
    }
    assert!(chunk_calls >= 2, "a 512 byte chunk bound forces multiple chunks");
    assert_eq!(collected.len(), total as usize);
    let after_end = stream(&source, MemoryTransferStreamRequest::ExportChunk { session_id: "export-1".to_string(), cursor, max_bytes: 512 }, "chunk-after-end").await;
    assert!(after_end.ok && after_end.done == Some(true) && after_end.entries.unwrap().is_empty());
    source.close().await.unwrap();

    let target_path = dir.join("target.sqlite");
    let target = MemoryEngine::open(&target_path, OpenOptions::default()).await.unwrap();
    let begun = stream(&target, MemoryTransferStreamRequest::BeginImport { session_id: "import-1".to_string(), format: "dsh-copilot-memory-transfer".to_string(), format_version: 1, exported_at: now().to_string(), includes_secrets: None }, "begin-import").await;
    assert!(begun.ok && begun.state.as_deref() == Some("staging"));
    let status = stream(&target, MemoryTransferStreamRequest::ImportStatus { session_id: "import-1".to_string() }, "status-empty").await;
    assert_eq!(status.total_staged, Some(0));

    // Stage in two out-of-order chunks; retrying the same sequence with identical content is accepted.
    let split = 2;
    let part_b = collected[split..].to_vec();
    let part_a = collected[..split].to_vec();
    let staged_b = stage_chunk(&target, "import-1", 1, part_b.clone(), "chunk-b").await;
    assert!(staged_b.ok && staged_b.accepted == Some(part_b.len() as u32));
    let replay_b = stage_chunk(&target, "import-1", 1, part_b.clone(), "chunk-b-replay").await;
    assert!(replay_b.ok && replay_b.total_staged == staged_b.total_staged);
    let conflict = target.transfer_stream_with_token(MemoryTransferStreamRequest::ImportChunk { session_id: "import-1".to_string(), sequence: 1, entries: vec![] }, ctx("chunk-b-conflict"), runtime(now(), &[]), None).await.unwrap_err();
    assert_eq!(conflict.code, DomainErrorCode::Conflict);
    let staged_a = stage_chunk(&target, "import-1", 0, part_a.clone(), "chunk-a").await;
    assert!(staged_a.ok);
    assert_eq!(staged_a.total_staged, Some(total));

    // Simulate a crash between staging and commit by closing and reopening the target.
    target.close().await.unwrap();
    let reopened = MemoryEngine::open(&target_path, OpenOptions::default()).await.unwrap();
    let resumed = stream(&reopened, MemoryTransferStreamRequest::ImportStatus { session_id: "import-1".to_string() }, "status-resumed").await;
    assert_eq!(resumed.state.as_deref(), Some("staging"));
    assert_eq!(resumed.total_staged, Some(total));
    let committed = stream(&reopened, MemoryTransferStreamRequest::CommitImport { session_id: "import-1".to_string() }, "commit").await;
    assert!(committed.ok);
    assert_eq!(committed.state.as_deref(), Some("committed"));
    let summary = committed.imported.as_ref().unwrap();
    assert_eq!((summary.commitments, summary.evidence, summary.revisions), (1, 2, 1));
    let commit_again = stream(&reopened, MemoryTransferStreamRequest::CommitImport { session_id: "import-1".to_string() }, "commit-again").await;
    assert_eq!(commit_again.imported.as_ref().map(|value| value.commitments), Some(1));
    let recalled = reopened.recall(dsh_copilot_contracts::memory::MemoryRecallRequest { query: "Streaming".to_string(), scopes: Some(vec![project()]), kinds: None, statuses: None, include_history: None, limit: None, max_chars: None, deep: None, as_of: None, session_id: None }, ctx("recall"), runtime("2026-12-23T10:05:00.000Z", &[])).await.unwrap();
    assert_eq!(recalled.total, 1);
    assert_eq!(recalled.items[0].evidence_ids, vec!["ev_auto_stream_1".to_string(), "ev_stream_1".to_string()]);
    // Chunking after commit is an idempotent no-op and does not duplicate rows.
    let late = stage_chunk(&reopened, "import-1", 2, part_a, "late-chunk").await;
    assert!(late.ok && late.state.as_deref() == Some("committed"));
    let exported = reopened.transfer(dsh_copilot_contracts::memory::MemoryTransferRequest::Export, ctx("export-after"), runtime(now(), &[])).await.unwrap().document.unwrap();
    assert_eq!(exported.data["commitments"].as_array().unwrap().len(), 1);
    reopened.close().await.unwrap();
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn failed_or_aborted_imports_leave_no_rows_or_staging_and_validation_errors_are_stable() {
    let dir = temp_dir("abort");
    let source_path = dir.join("source.sqlite");
    let source = MemoryEngine::open(&source_path, OpenOptions::default()).await.unwrap();
    seed(&source).await;
    stream(&source, MemoryTransferStreamRequest::BeginExport { session_id: "e".to_string() }, "begin-e").await;
    let chunk = stream(&source, MemoryTransferStreamRequest::ExportChunk { session_id: "e".to_string(), cursor: 0, max_bytes: 65536 }, "chunk-e").await;
    let entries = chunk.entries.unwrap();
    source.close().await.unwrap();

    let target = MemoryEngine::open(&dir.join("target.sqlite"), OpenOptions::default()).await.unwrap();
    // Invalid metadata and chunk inputs fail early without creating sessions.
    let bad_format = target.transfer_stream_with_token(MemoryTransferStreamRequest::BeginImport { session_id: "bad".to_string(), format: "nope".to_string(), format_version: 1, exported_at: now().to_string(), includes_secrets: None }, ctx("bad-format"), runtime(now(), &[]), None).await.unwrap_err();
    assert_eq!(bad_format.code, DomainErrorCode::MemoryInvalidInput);
    let bad_len = target.transfer_stream_with_token(MemoryTransferStreamRequest::ExportChunk { session_id: "e".to_string(), cursor: 0, max_bytes: 0 }, ctx("bad-len"), runtime(now(), &[]), None).await.unwrap_err();
    assert_eq!(bad_len.code, DomainErrorCode::MemoryInvalidInput);
    let missing = target.transfer_stream_with_token(MemoryTransferStreamRequest::CommitImport { session_id: "missing".to_string() }, ctx("missing"), runtime(now(), &[]), None).await.unwrap_err();
    assert_eq!(missing.code, DomainErrorCode::MemoryNotFound);

    stream(&target, MemoryTransferStreamRequest::BeginImport { session_id: "import-bad".to_string(), format: "dsh-copilot-memory-transfer".to_string(), format_version: 1, exported_at: now().to_string(), includes_secrets: None }, "begin-bad").await;
    let mut corrupt = entries.clone();
    for entry in corrupt.iter_mut() {
        if entry.collection == "commitments" {
            entry.value["content"] = serde_json::Value::Null;
        }
    }
    assert!(stage_chunk(&target, "import-bad", 0, corrupt, "bad-chunk").await.ok);
    let failure = target.transfer_stream_with_token(MemoryTransferStreamRequest::CommitImport { session_id: "import-bad".to_string() }, ctx("commit-bad"), runtime(now(), &[]), None).await.unwrap_err();
    assert_eq!(failure.code, DomainErrorCode::MemoryInvalidInput);
    let gone = target.transfer_stream_with_token(MemoryTransferStreamRequest::ImportStatus { session_id: "import-bad".to_string() }, ctx("status-bad"), runtime(now(), &[]), None).await.unwrap_err();
    assert_eq!(gone.code, DomainErrorCode::MemoryNotFound, "a failed import discards its staging session");
    let empty = target.transfer(dsh_copilot_contracts::memory::MemoryTransferRequest::Export, ctx("export-bad"), runtime(now(), &[])).await.unwrap().document.unwrap();
    assert_eq!(empty.data["commitments"].as_array().unwrap().len(), 0, "a failed import commits nothing");

    stream(&target, MemoryTransferStreamRequest::BeginImport { session_id: "import-abort".to_string(), format: "dsh-copilot-memory-transfer".to_string(), format_version: 1, exported_at: now().to_string(), includes_secrets: None }, "begin-abort").await;
    assert!(stage_chunk(&target, "import-abort", 0, entries.clone(), "abort-chunk").await.ok);
    let aborted = stream(&target, MemoryTransferStreamRequest::AbortImport { session_id: "import-abort".to_string() }, "abort").await;
    assert!(aborted.ok && aborted.state.as_deref() == Some("aborted"));
    let gone = target.transfer_stream_with_token(MemoryTransferStreamRequest::ImportStatus { session_id: "import-abort".to_string() }, ctx("status-abort"), runtime(now(), &[]), None).await.unwrap_err();
    assert_eq!(gone.code, DomainErrorCode::MemoryNotFound);
    // Staging state is not persisted at all: after a full close/reopen neither session can be queried.
    target.close().await.unwrap();
    let target = MemoryEngine::open(&dir.join("target.sqlite"), OpenOptions::default()).await.unwrap();
    for session in ["import-bad", "import-abort"] {
        let gone = target.transfer_stream_with_token(MemoryTransferStreamRequest::ImportStatus { session_id: session.to_string() }, ctx("status-after-reopen"), runtime(now(), &[]), None).await.unwrap_err();
        assert_eq!(gone.code, DomainErrorCode::MemoryNotFound, "aborted/failed imports leave no durable staging session ({session})");
    }
    let sequence: u32 = 0;
    let err = target.transfer_stream_with_token(MemoryTransferStreamRequest::ImportChunk { session_id: "import-bad".to_string(), sequence, entries: vec![] }, ctx("chunk-after-fail"), runtime(now(), &[]), None).await.unwrap_err();
    assert_eq!(err.code, DomainErrorCode::MemoryNotFound);
    target.close().await.unwrap();
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn stream_cancellation_before_execution_rolls_back_and_unknown_session_ids_are_rejected() {
    let dir = temp_dir("cancel");
    let path = dir.join("memory.sqlite");
    let engine = MemoryEngine::open(&path, OpenOptions::default()).await.unwrap();
    seed(&engine).await;
    let err = engine.transfer_stream_with_token(MemoryTransferStreamRequest::BeginExport { session_id: "cancelled".to_string() }, ctx("cancel"), runtime(now(), &[]), Some(77)).await;
    // Not pre-cancelled: succeeds normally. Mark the token cancelled before the call for the rollback assertion.
    assert!(err.is_ok());
    engine.cancel(88);
    let cancelled = engine.transfer_stream_with_token(MemoryTransferStreamRequest::BeginExport { session_id: "cancelled-2".to_string() }, ctx("cancel-2"), runtime(now(), &[]), Some(88)).await;
    assert_eq!(cancelled.unwrap_err().code, DomainErrorCode::Cancelled);
    engine.close().await.unwrap();
    let reopened = MemoryEngine::open(&path, OpenOptions::default()).await.unwrap();
    let cancelled_status = reopened.transfer_stream_with_token(MemoryTransferStreamRequest::ImportStatus { session_id: "cancelled-2".to_string() }, ctx("cancelled-status"), runtime(now(), &[]), None).await.unwrap_err();
    assert_eq!(cancelled_status.code, DomainErrorCode::MemoryNotFound, "a cancelled begin leaves no session or staged chunks even after reopen");
    for bad in ["", "bad id", "../x"] {
        let err = reopened.transfer_stream_with_token(MemoryTransferStreamRequest::BeginExport { session_id: bad.to_string() }, ctx("bad-id"), runtime(now(), &[]), None).await.unwrap_err();
        assert_eq!(err.code, DomainErrorCode::MemoryInvalidInput);
    }
    reopened.close().await.unwrap();
    std::fs::remove_dir_all(&dir).ok();
}
