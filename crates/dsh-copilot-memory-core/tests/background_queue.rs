use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};
use dsh_copilot_contracts::background::*;
use dsh_copilot_contracts::core::{Actor, CallCtx, CallPurpose, Principal, PrincipalKind, ScopeKind, ScopeRef};
use dsh_copilot_contracts::error::DomainErrorCode;
use serde_json::json;
use dsh_copilot_memory_core::{CallRuntime, MemoryEngine, OpenOptions};

fn temp_dir(label: &str) -> PathBuf {
    let nonce = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
    let dir = std::env::temp_dir().join(format!("dsh-memory-bg-{label}-{}-{nonce}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}
fn ctx(request_id: &str) -> CallCtx {
    CallCtx {
        actor: Actor {
            principal: Principal { id: "owner".to_string(), kind: PrincipalKind::Owner },
            scopes: vec![ScopeRef { kind: ScopeKind::User, id: "owner".to_string() }, ScopeRef { kind: ScopeKind::Project, id: "proj-alpha".to_string() }],
            is_subagent: false, agent_id: None, cwd: None, roles: vec!["owner".to_string()],
        },
        purpose: CallPurpose::Tool, request_id: request_id.to_string(), deadline: None, signal: None,
    }
}
fn runtime(now: &str, ids: &[&str]) -> CallRuntime { CallRuntime { now: Some(now.to_string()), ids: Some(ids.iter().map(|id| id.to_string()).collect()), ..Default::default() } }
fn t(seconds: u32) -> String { format!("2026-12-23T10:{:02}:{:02}.000Z", seconds / 60, seconds % 60) }

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn jobs_are_idempotent_leased_fenced_and_recover_after_restart_without_retry_storms() {
    let dir = temp_dir("jobs");
    let path = dir.join("memory.sqlite");
    let engine = MemoryEngine::open(&path, OpenOptions::default()).await.unwrap();
    let payload = json!({ "sessionId": "sess-alpha", "turn": 3 });
    let enqueue = MemoryBackgroundRequest::Enqueue { idempotency_key: "capture:sess-alpha:3".to_string(), kind: MemoryBackgroundJobKind::Capture, payload: payload.clone(), max_attempts: None, available_at: None };
    let first = engine.background_with_token(enqueue.clone(), ctx("enqueue-1"), runtime(&t(0), &["job_1"]), None).await.unwrap();
    let job = first.job.unwrap();
    assert_eq!(job.id, "job_1");
    assert_eq!(job.status, MemoryBackgroundJobStatus::Pending);
    assert_eq!((job.attempts, job.max_attempts), (0, 1));
    let replay = engine.background_with_token(enqueue, ctx("enqueue-2"), runtime(&t(1), &["job_unused"]), None).await.unwrap();
    assert_eq!(replay.job.unwrap().id, "job_1", "idempotent enqueue returns the original job");
    let conflict = engine.background_with_token(MemoryBackgroundRequest::Enqueue { idempotency_key: "capture:sess-alpha:3".to_string(), kind: MemoryBackgroundJobKind::Capture, payload: json!({ "other": true }), max_attempts: None, available_at: None }, ctx("enqueue-conflict"), runtime(&t(1), &["job_x"]), None).await;
    assert_eq!(conflict.unwrap_err().code, DomainErrorCode::Conflict);
    let listed = engine.background_with_token(MemoryBackgroundRequest::List { statuses: None, kind: None, limit: None }, ctx("list"), runtime(&t(1), &[]), None).await.unwrap();
    assert_eq!(listed.jobs.unwrap().len(), 1);

    let claimed = engine.background_with_token(MemoryBackgroundRequest::Claim { worker_id: "worker-a".to_string(), lease_ms: 5_000, kinds: None, limit: Some(1) }, ctx("claim"), runtime(&t(2), &[]), None).await.unwrap();
    let leased = claimed.jobs.unwrap().pop().unwrap();
    assert_eq!(leased.id, "job_1");
    assert_eq!(leased.status, MemoryBackgroundJobStatus::Leased);
    assert_eq!(leased.attempts, 1);
    let token = leased.lease_token.clone().unwrap();
    assert_eq!(leased.lease_owner.as_deref(), Some("worker-a"));
    let again = engine.background_with_token(MemoryBackgroundRequest::Claim { worker_id: "worker-b".to_string(), lease_ms: 5_000, kinds: None, limit: Some(1) }, ctx("claim-2"), runtime(&t(2), &[]), None).await.unwrap();
    assert!(again.jobs.unwrap().is_empty(), "a leased job is not offered to another worker");

    let heartbeat = engine.background_with_token(MemoryBackgroundRequest::Heartbeat { id: "job_1".to_string(), worker_id: "worker-a".to_string(), lease_token: token.clone(), lease_ms: 30_000 }, ctx("heartbeat"), runtime(&t(3), &[]), None).await.unwrap();
    assert_eq!(heartbeat.job.unwrap().lease_expires_at.as_deref(), Some("2026-12-23T10:00:33.000Z"));
    let wrong = engine.background_with_token(MemoryBackgroundRequest::Complete { id: "job_1".to_string(), worker_id: "worker-b".to_string(), lease_token: token.clone(), result: json!({}) }, ctx("wrong-worker"), runtime(&t(4), &[]), None).await;
    assert_eq!(wrong.unwrap_err().code, DomainErrorCode::Conflict);
    let wrong_token = engine.background_with_token(MemoryBackgroundRequest::Complete { id: "job_1".to_string(), worker_id: "worker-a".to_string(), lease_token: "forged".to_string(), result: json!({}) }, ctx("wrong-token"), runtime(&t(4), &[]), None).await;
    assert_eq!(wrong_token.unwrap_err().code, DomainErrorCode::Conflict);
    // A worker restart loses its lease token; a fresh worker must not be able to complete the old lease.
    engine.close().await.unwrap();
    let engine = MemoryEngine::open(&path, OpenOptions::default()).await.unwrap();
    let persisted = engine.background_with_token(MemoryBackgroundRequest::Get { id: "job_1".to_string() }, ctx("get"), runtime(&t(5), &[]), None).await.unwrap().job.unwrap();
    assert_eq!(persisted.status, MemoryBackgroundJobStatus::Leased);
    assert_eq!(persisted.lease_token, Some(token.clone()));
    let completed = engine.background_with_token(MemoryBackgroundRequest::Complete { id: "job_1".to_string(), worker_id: "worker-a".to_string(), lease_token: token.clone(), result: json!({ "captured": true }) }, ctx("complete"), runtime(&t(6), &[]), None).await.unwrap();
    let done = completed.job.unwrap();
    assert_eq!(done.status, MemoryBackgroundJobStatus::Completed);
    assert_eq!(done.result, Some(json!({ "captured": true })));
    let completed_again = engine.background_with_token(MemoryBackgroundRequest::Complete { id: "job_1".to_string(), worker_id: "worker-a".to_string(), lease_token: token, result: json!({ "captured": true }) }, ctx("complete-again"), runtime(&t(7), &[]), None).await.unwrap();
    assert_eq!(completed_again.job.unwrap().status, MemoryBackgroundJobStatus::Completed);
    let late = engine.background_with_token(MemoryBackgroundRequest::Complete { id: "job_1".to_string(), worker_id: "worker-a".to_string(), lease_token: "other".to_string(), result: json!({}) }, ctx("late"), runtime(&t(8), &[]), None).await;
    assert_eq!(late.unwrap_err().code, DomainErrorCode::Conflict);

    // Default max_attempts is one: a retryable failure is terminal and never schedules a retry loop.
    let no_retry = engine.background_with_token(MemoryBackgroundRequest::Enqueue { idempotency_key: "reflect:1".to_string(), kind: MemoryBackgroundJobKind::Reflect, payload: json!({ "task": "r" }), max_attempts: None, available_at: None }, ctx("enqueue-reflect"), runtime(&t(9), &["job_2"]), None).await.unwrap().job.unwrap();
    let lease = engine.background_with_token(MemoryBackgroundRequest::Claim { worker_id: "worker-a".to_string(), lease_ms: 5_000, kinds: Some(vec![MemoryBackgroundJobKind::Reflect]), limit: None }, ctx("claim-reflect"), runtime(&t(9), &[]), None).await.unwrap().jobs.unwrap().pop().unwrap();
    assert_eq!(lease.id, no_retry.id);
    let failed = engine.background_with_token(MemoryBackgroundRequest::Fail { id: no_retry.id.clone(), worker_id: "worker-a".to_string(), lease_token: lease.lease_token.unwrap(), error_code: "HOST_PORT_FAILED".to_string(), error_message: Some("model timeout".to_string()), retryable: Some(true), retry_after_ms: Some(0) }, ctx("fail-reflect"), runtime(&t(10), &[]), None).await.unwrap().job.unwrap();
    assert_eq!(failed.status, MemoryBackgroundJobStatus::Failed);
    let none = engine.background_with_token(MemoryBackgroundRequest::Claim { worker_id: "worker-a".to_string(), lease_ms: 5_000, kinds: None, limit: None }, ctx("claim-after-fail"), runtime(&t(11), &[]), None).await.unwrap();
    assert!(none.jobs.unwrap().is_empty());

    // Explicit bounded retries: attempts are counted at claim, exponential availability prevents an immediate storm.
    engine.background_with_token(MemoryBackgroundRequest::Enqueue { idempotency_key: "consolidate:1".to_string(), kind: MemoryBackgroundJobKind::Consolidate, payload: json!({ "scope": "all" }), max_attempts: Some(2), available_at: None }, ctx("enqueue-cons"), runtime(&t(12), &["job_3"]), None).await.unwrap();
    let first_lease = engine.background_with_token(MemoryBackgroundRequest::Claim { worker_id: "worker-a".to_string(), lease_ms: 1_000, kinds: None, limit: None }, ctx("claim-cons"), runtime(&t(12), &[]), None).await.unwrap().jobs.unwrap().pop().unwrap();
    assert_eq!(first_lease.id, "job_3");
    // Lease expires while the worker is gone. Attempt 1 of 2 is still budgeted, so recovery schedules a delayed retry.
    let recovered = engine.background_with_token(MemoryBackgroundRequest::Recover, ctx("recover"), runtime(&t(20), &[]), None).await.unwrap();
    assert_eq!(recovered.recovered, Some(1));
    let after = engine.background_with_token(MemoryBackgroundRequest::Get { id: "job_3".to_string() }, ctx("get-cons"), runtime(&t(20), &[]), None).await.unwrap().job.unwrap();
    assert_eq!(after.status, MemoryBackgroundJobStatus::Pending);
    assert_eq!(after.last_error_code.as_deref(), Some("lease-expired"));
    assert_eq!(after.lease_token, None, "the expired lease token is cleared before requeue");
    let too_early = engine.background_with_token(MemoryBackgroundRequest::Claim { worker_id: "worker-b".to_string(), lease_ms: 5_000, kinds: None, limit: None }, ctx("claim-early"), runtime(&t(20), &[]), None).await.unwrap();
    assert!(too_early.jobs.unwrap().is_empty(), "requeue honours its backoff timestamp");
    let second_lease = engine.background_with_token(MemoryBackgroundRequest::Claim { worker_id: "worker-b".to_string(), lease_ms: 5_000, kinds: None, limit: None }, ctx("claim-late"), runtime(&t(60), &[]), None).await.unwrap().jobs.unwrap().pop().unwrap();
    assert_eq!(second_lease.attempts, 2);
    let exhausted = engine.background_with_token(MemoryBackgroundRequest::Fail { id: "job_3".to_string(), worker_id: "worker-b".to_string(), lease_token: second_lease.lease_token.unwrap(), error_code: "HOST_PORT_FAILED".to_string(), error_message: None, retryable: Some(true), retry_after_ms: None }, ctx("fail-cons"), runtime(&t(61), &[]), None).await.unwrap().job.unwrap();
    assert_eq!(exhausted.status, MemoryBackgroundJobStatus::Failed);
    // A fresh job whose lease expires with attempts=max is marked failed, never requeued.
    engine.background_with_token(MemoryBackgroundRequest::Enqueue { idempotency_key: "capture:abc".to_string(), kind: MemoryBackgroundJobKind::Capture, payload: json!({ "sessionId": "s" }), max_attempts: None, available_at: None }, ctx("enqueue-cap"), runtime(&t(62), &["job_4"]), None).await.unwrap();
    engine.background_with_token(MemoryBackgroundRequest::Claim { worker_id: "worker-c".to_string(), lease_ms: 1_000, kinds: None, limit: None }, ctx("claim-cap"), runtime(&t(62), &[]), None).await.unwrap();
    let recovered = engine.background_with_token(MemoryBackgroundRequest::Recover, ctx("recover-cap"), runtime(&t(70), &[]), None).await.unwrap();
    assert_eq!(recovered.recovered, Some(0));
    let expired = engine.background_with_token(MemoryBackgroundRequest::Get { id: "job_4".to_string() }, ctx("get-cap"), runtime(&t(70), &[]), None).await.unwrap().job.unwrap();
    assert_eq!(expired.status, MemoryBackgroundJobStatus::Failed);
    assert_eq!(expired.last_error_code.as_deref(), Some("lease-expired"));
    let cancel_pending = engine.background_with_token(MemoryBackgroundRequest::Enqueue { idempotency_key: "cancel:1".to_string(), kind: MemoryBackgroundJobKind::Reflect, payload: json!({}), max_attempts: None, available_at: Some(t(100)) }, ctx("enqueue-cancel"), runtime(&t(70), &["job_5"]), None).await.unwrap().job.unwrap();
    let cancelled = engine.background_with_token(MemoryBackgroundRequest::Cancel { id: cancel_pending.id.clone(), reason: Some("user paused".to_string()) }, ctx("cancel"), runtime(&t(71), &[]), None).await.unwrap().job.unwrap();
    assert_eq!(cancelled.status, MemoryBackgroundJobStatus::Cancelled);
    engine.close().await.unwrap();
    std::fs::remove_dir_all(&dir).ok();
}

fn publication(outbox_id: &str, name: &str, content: &str) -> serde_json::Value {
    json!({
        "action": "upsert",
        "publication": {
            "outboxId": outbox_id, "skillName": name, "description": "Memory workflow skill",
            "content": content, "scope": { "kind": "project", "id": "proj-alpha" }, "version": "1.0.0"
        }
    })
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn outbox_requires_validated_publication_receipts_and_bounds_retries() {
    let dir = temp_dir("outbox");
    let path = dir.join("memory.sqlite");
    let engine = MemoryEngine::open(&path, OpenOptions::default()).await.unwrap();
    let payload = publication("pub_1", "memory-workflow", "Use the Rust memory core.");
    let enqueue = MemoryOutboxRequest::Enqueue { idempotency_key: "skill:memory-workflow:1".to_string(), kind: MemoryOutboxKind::SkillPublication, payload: payload.clone(), max_attempts: None };
    let first = engine.outbox_with_token(enqueue.clone(), ctx("enqueue"), runtime(&t(0), &["outbox_1"]), None).await.unwrap().entry.unwrap();
    assert_eq!(first.id, "outbox_1");
    assert_eq!(first.status, MemoryOutboxStatus::Pending);
    assert_eq!((first.attempts, first.max_attempts), (0, 3));
    let replay = engine.outbox_with_token(enqueue, ctx("enqueue-2"), runtime(&t(1), &["outbox_unused"]), None).await.unwrap().entry.unwrap();
    assert_eq!(replay.id, "outbox_1");
    let conflict = engine.outbox_with_token(MemoryOutboxRequest::Enqueue { idempotency_key: "skill:memory-workflow:1".to_string(), kind: MemoryOutboxKind::SkillPublication, payload: publication("pub_1", "memory-workflow", "Different content."), max_attempts: None }, ctx("enqueue-conflict"), runtime(&t(1), &["outbox_x"]), None).await;
    assert_eq!(conflict.unwrap_err().code, DomainErrorCode::Conflict);
    let secret = engine.outbox_with_token(MemoryOutboxRequest::Enqueue { idempotency_key: "skill:secret:1".to_string(), kind: MemoryOutboxKind::SkillPublication, payload: publication("pub_secret", "secret-skill", "sk-abcdefghijklmnopqrstuvwxyz012345"), max_attempts: None }, ctx("enqueue-secret"), runtime(&t(1), &["outbox_y"]), None).await;
    assert_eq!(secret.unwrap_err().code, DomainErrorCode::MemoryContentBlocked);
    let mut agent_ctx = ctx("agent");
    agent_ctx.actor.principal = Principal { id: "agent".to_string(), kind: PrincipalKind::Agent };
    let denied = engine.outbox_with_token(MemoryOutboxRequest::Claim { worker_id: "worker".to_string(), lease_ms: 1_000, limit: None }, agent_ctx, runtime(&t(1), &[]), None).await;
    assert_eq!(denied.unwrap_err().code, DomainErrorCode::Forbidden);

    let leased = engine.outbox_with_token(MemoryOutboxRequest::Claim { worker_id: "ts-port".to_string(), lease_ms: 5_000, limit: Some(1) }, ctx("claim"), runtime(&t(2), &[]), None).await.unwrap().entries.unwrap().pop().unwrap();
    let token = leased.lease_token.clone().unwrap();
    assert_eq!(leased.attempts, 1);
    // Receipts are validated against the recorded intent before any state change is written.
    let wrong_id = engine.outbox_with_token(MemoryOutboxRequest::Ack { id: "outbox_1".to_string(), worker_id: "ts-port".to_string(), lease_token: token.clone(), receipt: json!({ "publicationId": "pub_other", "status": "published" }) }, ctx("ack-wrong-id"), runtime(&t(3), &[]), None).await;
    assert_eq!(wrong_id.unwrap_err().code, DomainErrorCode::MemoryInvalidInput);
    let wrong_status = engine.outbox_with_token(MemoryOutboxRequest::Ack { id: "outbox_1".to_string(), worker_id: "ts-port".to_string(), lease_token: token.clone(), receipt: json!({ "publicationId": "pub_1", "status": "withdrawn" }) }, ctx("ack-wrong-status"), runtime(&t(3), &[]), None).await;
    assert_eq!(wrong_status.unwrap_err().code, DomainErrorCode::MemoryInvalidInput);
    let still_leased = engine.outbox_with_token(MemoryOutboxRequest::Get { id: "outbox_1".to_string() }, ctx("get"), runtime(&t(3), &[]), None).await.unwrap().entry.unwrap();
    assert_eq!(still_leased.status, MemoryOutboxStatus::Leased, "invalid receipts must not mark the entry delivered");
    let wrong_token = engine.outbox_with_token(MemoryOutboxRequest::Ack { id: "outbox_1".to_string(), worker_id: "ts-port".to_string(), lease_token: "forged".to_string(), receipt: json!({ "publicationId": "pub_1", "status": "published" }) }, ctx("ack-wrong-token"), runtime(&t(4), &[]), None).await;
    assert_eq!(wrong_token.unwrap_err().code, DomainErrorCode::Conflict);
    let receipt = json!({ "publicationId": "pub_1", "status": "published" });
    let delivered = engine.outbox_with_token(MemoryOutboxRequest::Ack { id: "outbox_1".to_string(), worker_id: "ts-port".to_string(), lease_token: token.clone(), receipt: receipt.clone() }, ctx("ack"), runtime(&t(5), &[]), None).await.unwrap().entry.unwrap();
    assert_eq!(delivered.status, MemoryOutboxStatus::Delivered);
    assert_eq!(delivered.receipt, Some(receipt.clone()));
    assert_eq!(delivered.delivered_at.as_deref(), Some(t(5).as_str()));
    let ack_again = engine.outbox_with_token(MemoryOutboxRequest::Ack { id: "outbox_1".to_string(), worker_id: "ts-port".to_string(), lease_token: token.clone(), receipt: receipt.clone() }, ctx("ack-again"), runtime(&t(6), &[]), None).await.unwrap().entry.unwrap();
    assert_eq!(ack_again.status, MemoryOutboxStatus::Delivered);
    let ack_changed = engine.outbox_with_token(MemoryOutboxRequest::Ack { id: "outbox_1".to_string(), worker_id: "ts-port".to_string(), lease_token: token, receipt: json!({ "publicationId": "pub_1", "status": "published", "extra": true }) }, ctx("ack-changed"), runtime(&t(6), &[]), None).await;
    assert_eq!(ack_changed.unwrap_err().code, DomainErrorCode::MemoryInvalidInput);

    // Retryable failure is only requeued when attempts remain; it is never retried immediately.
    let second = publication("pub_2", "memory-workflow-2", "Use the Rust memory core for retention.");
    engine.outbox_with_token(MemoryOutboxRequest::Enqueue { idempotency_key: "skill:memory-workflow:2".to_string(), kind: MemoryOutboxKind::SkillPublication, payload: second, max_attempts: Some(2) }, ctx("enqueue-2"), runtime(&t(10), &["outbox_2"]), None).await.unwrap();
    let first_lease = engine.outbox_with_token(MemoryOutboxRequest::Claim { worker_id: "ts-port".to_string(), lease_ms: 5_000, limit: None }, ctx("claim-2"), runtime(&t(10), &[]), None).await.unwrap().entries.unwrap().pop().unwrap();
    assert_eq!(first_lease.id, "outbox_2");
    let requeued = engine.outbox_with_token(MemoryOutboxRequest::Fail { id: "outbox_2".to_string(), worker_id: "ts-port".to_string(), lease_token: first_lease.lease_token.unwrap(), error_code: "MEMORY_SKILL_IO_FAILED".to_string(), error_message: Some("register provider failed".to_string()), retryable: Some(true), retry_after_ms: Some(30_000) }, ctx("fail-retryable"), runtime(&t(11), &[]), None).await.unwrap().entry.unwrap();
    assert_eq!(requeued.status, MemoryOutboxStatus::Pending);
    assert_eq!(requeued.attempts, 1);
    assert_eq!(requeued.available_at, t(41), "retryAfterMs is honoured");
    let early = engine.outbox_with_token(MemoryOutboxRequest::Claim { worker_id: "ts-port".to_string(), lease_ms: 5_000, limit: None }, ctx("claim-early"), runtime(&t(20), &[]), None).await.unwrap();
    assert!(early.entries.unwrap().is_empty());
    let second_lease = engine.outbox_with_token(MemoryOutboxRequest::Claim { worker_id: "ts-port".to_string(), lease_ms: 5_000, limit: None }, ctx("claim-2b"), runtime(&t(42), &[]), None).await.unwrap().entries.unwrap().pop().unwrap();
    assert_eq!(second_lease.attempts, 2);
    let terminal = engine.outbox_with_token(MemoryOutboxRequest::Fail { id: "outbox_2".to_string(), worker_id: "ts-port".to_string(), lease_token: second_lease.lease_token.unwrap(), error_code: "MEMORY_SKILL_IO_FAILED".to_string(), error_message: None, retryable: Some(true), retry_after_ms: Some(0) }, ctx("fail-exhausted"), runtime(&t(43), &[]), None).await.unwrap().entry.unwrap();
    assert_eq!(terminal.status, MemoryOutboxStatus::Failed);
    let none = engine.outbox_with_token(MemoryOutboxRequest::Claim { worker_id: "ts-port".to_string(), lease_ms: 5_000, limit: None }, ctx("claim-none"), runtime(&t(44), &[]), None).await.unwrap();
    assert!(none.entries.unwrap().is_empty());
    let listed = engine.outbox_with_token(MemoryOutboxRequest::List { statuses: Some(vec![MemoryOutboxStatus::Delivered]), limit: Some(10) }, ctx("list"), runtime(&t(45), &[]), None).await.unwrap().entries.unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].id, "outbox_1");
    engine.close().await.unwrap();
    std::fs::remove_dir_all(&dir).ok();
}
