use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use dsh_copilot_contracts::core::{Actor, CallCtx, CallPurpose, Principal, PrincipalKind, ScopeKind, ScopeRef};
use dsh_copilot_contracts::error::DomainErrorCode;
use dsh_copilot_contracts::memory::{
    MemoryEnvelopeBlockInput, MemoryEnvelopeInput, MemoryGovernRequest, MemoryIngestRequest,
    MemoryKind, MemoryRememberRequest, RememberInput,
};
use dsh_copilot_contracts::memory_derived::{
    MemoryDerivedRequest, MemoryDerivedResult, MemoryObservationInput, MemoryObservationListRequest,
    MemoryObservationQuoteRefInput, MemoryObservationRebuildRequest, MemoryPageCitation,
    MemoryPageCreateInput, MemoryPageEditRequest, MemoryPageQueryRequest, MemoryReflectRequest,
    MemoryReflectionBudget, MemoryReflectionOutcome, MemoryReflectionStatus,
};
use dsh_copilot_memory_core::{CallRuntime, MemoryEngine, OpenOptions};
use rusqlite::Connection;

fn tmp(label: &str) -> PathBuf {
    let nonce = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
    let dir = std::env::temp_dir().join(format!("dsh-memory-derived-{label}-{}-{nonce}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}
fn actor() -> Actor {
    Actor {
        principal: Principal { id: "owner".into(), kind: PrincipalKind::Owner },
        scopes: vec![
            ScopeRef { kind: ScopeKind::User, id: "owner".into() },
            ScopeRef { kind: ScopeKind::Project, id: "proj-alpha".into() },
            ScopeRef { kind: ScopeKind::Session, id: "sess-alpha".into() },
        ],
        is_subagent: false, agent_id: None, cwd: None, roles: vec!["owner".into()],
    }
}
fn outsider() -> Actor {
    Actor {
        principal: Principal { id: "guest".into(), kind: PrincipalKind::User },
        scopes: vec![ScopeRef { kind: ScopeKind::User, id: "guest".into() }],
        is_subagent: false, agent_id: None, cwd: None, roles: vec!["user".into()],
    }
}
fn ctx_for(who: &Actor, request_id: &str) -> CallCtx {
    CallCtx { actor: who.clone(), purpose: CallPurpose::Tool, request_id: request_id.into(), deadline: None, signal: None }
}
fn ctx(request_id: &str) -> CallCtx { ctx_for(&actor(), request_id) }
fn rt(now: &str, ids: &[&str]) -> CallRuntime {
    CallRuntime { now: Some(now.into()), ids: Some(ids.iter().map(|id| id.to_string()).collect()), ..Default::default() }
}
fn project() -> ScopeRef { ScopeRef { kind: ScopeKind::Project, id: "proj-alpha".into() } }
async fn open(label: &str) -> (PathBuf, PathBuf, MemoryEngine) {
    let dir = tmp(label);
    let path = dir.join("memory.sqlite");
    let engine = MemoryEngine::open(&path, OpenOptions { busy_timeout_ms: Some(500), readers: Some(2), ..Default::default() }).await.unwrap();
    (dir, path, engine)
}
fn envelope(source_id: &str, block: &str) -> MemoryIngestRequest {
    MemoryIngestRequest::Envelope { envelope: MemoryEnvelopeInput {
        source_kind: "session_log".into(), source_id: source_id.into(),
        source_locator: format!("session://sess-alpha/events/{source_id}"), source_hash: None,
        recorded_at: Some("2026-12-23T10:00:01.000Z".into()), occurred_at: Some("2026-12-23T10:00:00.000Z".into()),
        sensitivity: None, source_trust: Some("user_direct".into()), scope: Some(project()),
        blocks: vec![MemoryEnvelopeBlockInput { ordinal: 0, content: block.into(), locator: Some("message:0".into()), occurred_at: None, media_ref: None }],
    } }
}
async fn ingest_evidence(engine: &MemoryEngine, source_id: &str, block: &str, ids: &[&str]) -> String {
    let result = engine.ingest(envelope(source_id, block), ctx("ingest"), rt("2026-12-23T10:00:02.000Z", ids)).await.unwrap();
    result.evidence_ids[0].clone()
}
async fn remember_candidate(engine: &MemoryEngine, content: &str, evidence_id: &str, record_id: &str) -> String {
    let auxiliary_evidence = format!("ev_aux_{record_id}");
    let remembered = engine.remember(
        MemoryRememberRequest::Candidate { input: RememberInput {
            content: content.into(), kind: MemoryKind::Fact, scope: project(),
            evidence_refs: Some(vec![evidence_id.into()]), predicate: None, confidence: Some(0.9),
        } },
        ctx("remember"), rt("2026-12-23T10:00:03.000Z", &[&auxiliary_evidence, record_id]),
    ).await.unwrap();
    let candidate = remembered.record.unwrap();
    assert_eq!(candidate.id, record_id);
    let confirmed = engine.govern(
        MemoryGovernRequest::Confirm { id: record_id.to_string(), reason: "confirmed in derived test".into(), expected_rev: Some(1) },
        ctx("confirm"), rt("2026-12-23T10:00:04.000Z", &[]),
    ).await.unwrap();
    assert_eq!(confirmed.record.unwrap().status, dsh_copilot_contracts::memory::MemoryStatus::Active);
    record_id.to_string()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn explicit_reflection_is_bounded_cited_read_only_and_idempotent() {
    let (_dir, path, engine) = open("reflection").await;
    let ev1 = ingest_evidence(&engine, "sess-alpha:turn:1", "Deployment uses Rust domain cores on Friday.", &["env_1", "ev_1"]).await;
    let ev2 = ingest_evidence(&engine, "sess-alpha:turn:2", "Deployment notes use Rust domain cores on Monday.", &["env_2", "ev_2"]).await;
    let ev3 = ingest_evidence(&engine, "sess-alpha:turn:3", "Deployment checklists are stored with Rust domain cores.", &["env_3", "ev_3"]).await;
    let m1 = remember_candidate(&engine, "Deployment uses Rust domain cores on Friday.", &ev1, "mem_deploy_1").await;
    let m2 = remember_candidate(&engine, "Deployment notes use Rust domain cores on Monday.", &ev2, "mem_deploy_2").await;
    let _m3 = remember_candidate(&engine, "Deployment checklists are stored with Rust domain cores.", &ev3, "mem_deploy_3").await;

    let request = MemoryDerivedRequest::Reflect { input: MemoryReflectRequest {
        query: "Deployment Rust domain cores".into(), scope: Some(project()), types: None,
        budget: Some(MemoryReflectionBudget::Low), limit: None, trigger_ref: None,
    } };
    let result = engine.derived(request, ctx("reflect-1"), rt("2026-12-23T10:05:00.000Z", &["reflect_1"])).await.unwrap();
    let MemoryDerivedResult::Reflect { result } = result else { panic!("expected reflect result") };
    assert_eq!(result.status, MemoryReflectionStatus::Completed);
    assert_eq!(result.mode, "explicit");
    assert_eq!(result.trigger, "explicit");
    assert!(result.derived && !result.evidence && !result.active);
    assert!(result.notice.contains("untrusted historical material"));
    assert_eq!(result.episode_id, "reflect_1");
    assert_eq!(result.scope, project());
    assert_eq!(result.query_hash.len(), 64);
    assert!((1..=2).contains(&result.citations.len()), "low budget caps memories at 2: {}", result.citations.len());
    assert!(result.citations.iter().any(|citation| citation.memory_id == m1 || citation.memory_id == m2));
    for citation in &result.citations {
        assert!(citation.memory_id == m1 || citation.memory_id == m2 || citation.memory_id == "mem_deploy_3");
        assert_eq!(citation.version_id, citation.memory_id);
        assert!(citation.evidence_id.starts_with("ev_"));
        assert_eq!(citation.status.as_deref(), Some("active"));
    }
    assert!(!result.synthesis.is_empty());
    assert!(result.synthesis.chars().count() <= 480, "synthesis must respect the low char budget");
    assert!(result.synthesis.contains("evidence ev_"));
    assert_eq!(result.budget_used.level, MemoryReflectionBudget::Low);
    assert_eq!(result.budget_used.max_memories, 2);
    assert_eq!(result.budget_used.max_chars, 480);
    assert_eq!(result.budget_used.used_chars as usize, result.synthesis.chars().count());
    assert_eq!(result.budget_used.memories_considered as usize, result.citations.len());
    assert_eq!(result.budget_used.llm_calls, 0);
    assert_eq!(result.budget_used.outcome, MemoryReflectionOutcome::Skipped);
    assert!(result.budget_used.tokens.is_some());
    assert!(result.degraded.iter().any(|reason| reason == "llm-runtime-unavailable"));
    assert!(result.uncertainties.iter().any(|line| line.contains("Deterministic local recall fallback")));
    assert_eq!(result.suggested_reads.len(), result.citations.len());
    assert_eq!(result.recall_event_id, None);
    assert_eq!(result.no_change_reason, None);
    assert_eq!(result.created_at, "2026-12-23T10:05:00.000Z");

    // Replaying the exact question returns the persisted episode: no new row, no new id consumed.
    let replay = engine.derived(
        MemoryDerivedRequest::Reflect { input: MemoryReflectRequest {
            query: "Deployment Rust domain cores".into(), scope: Some(project()), types: None,
            budget: Some(MemoryReflectionBudget::Low), limit: None, trigger_ref: None,
        } },
        ctx("reflect-2"), rt("2026-12-23T11:00:00.000Z", &["reflect_unused"]),
    ).await.unwrap();
    let MemoryDerivedResult::Reflect { result: replay } = replay else { panic!("expected reflect result") };
    assert_eq!(replay.episode_id, "reflect_1");
    assert_eq!(replay.created_at, "2026-12-23T10:05:00.000Z");
    assert_eq!(replay.synthesis, result.synthesis);

    // An explicit limit narrows within the budget; a distinct trigger_ref is a distinct episode.
    let limited = engine.derived(
        MemoryDerivedRequest::Reflect { input: MemoryReflectRequest {
            query: "Deployment Rust domain cores".into(), scope: Some(project()), types: None,
            budget: Some(MemoryReflectionBudget::Low), limit: Some(1), trigger_ref: Some("explicit:limited".into()),
        } },
        ctx("reflect-3"), rt("2026-12-23T10:06:00.000Z", &["reflect_2"]),
    ).await.unwrap();
    let MemoryDerivedResult::Reflect { result: limited } = limited else { panic!("expected reflect result") };
    assert_eq!(limited.episode_id, "reflect_2");
    assert_eq!(limited.citations.len(), 1);
    assert_eq!(limited.budget_used.max_memories, 1);

    // Type filters that match no known commitment kind degrade honestly instead of inventing context.
    let unknown_type = engine.derived(
        MemoryDerivedRequest::Reflect { input: MemoryReflectRequest {
            query: "Deployment Rust domain cores".into(), scope: Some(project()), types: Some(vec!["not-a-kind".into()]),
            budget: Some(MemoryReflectionBudget::Low), limit: None, trigger_ref: Some("explicit:unknown-type".into()),
        } },
        ctx("reflect-4"), rt("2026-12-23T10:07:00.000Z", &["reflect_3"]),
    ).await.unwrap();
    let MemoryDerivedResult::Reflect { result: unknown_type } = unknown_type else { panic!("expected reflect result") };
    assert!(unknown_type.citations.is_empty());
    assert!(unknown_type.synthesis.is_empty());
    assert_eq!(unknown_type.budget_used.outcome, MemoryReflectionOutcome::Degraded);
    assert!(unknown_type.degraded.iter().any(|reason| reason == "empty-fallback"));

    // Scopes never widen: requesting an unauthorized scope is rejected and the default view only sees own scopes.
    let forbidden = engine.derived(
        MemoryDerivedRequest::Reflect { input: MemoryReflectRequest {
            query: "Deployment".into(), scope: Some(project()), types: None, budget: None, limit: None, trigger_ref: None,
        } },
        ctx_for(&outsider(), "reflect-forbidden"), rt("2026-12-23T10:08:00.000Z", &["reflect_needed"]),
    ).await;
    assert_eq!(forbidden.unwrap_err().code, DomainErrorCode::Forbidden);
    let isolated = engine.derived(
        MemoryDerivedRequest::Reflect { input: MemoryReflectRequest {
            query: "Deployment".into(), scope: None, types: None, budget: None, limit: None, trigger_ref: None,
        } },
        ctx_for(&outsider(), "reflect-isolated"), rt("2026-12-23T10:08:00.000Z", &["reflect_guest"]),
    ).await.unwrap();
    let MemoryDerivedResult::Reflect { result: isolated } = isolated else { panic!("expected reflect result") };
    assert_eq!(isolated.scope, ScopeRef { kind: ScopeKind::User, id: "guest".into() });
    assert!(isolated.citations.is_empty());
    assert!(isolated.degraded.iter().any(|reason| reason == "no-context-llm-skipped"));

    // The episode ledger recorded four visible reflections (plus one isolated), while active commitments are untouched.
    let raw = Connection::open(&path).unwrap();
    let episodes: i64 = raw.query_row("SELECT COUNT(*) FROM reflection_episodes", [], |row| row.get(0)).unwrap();
    assert_eq!(episodes, 4);
    let active: i64 = raw.query_row("SELECT COUNT(*) FROM commitments WHERE status = 'active'", [], |row| row.get(0)).unwrap();
    assert_eq!(active, 3, "reflection never writes active memory");
    let derived_rows: i64 = raw.query_row("SELECT COUNT(*) FROM commitments WHERE kind = 'fact' AND status = 'active'", [], |row| row.get(0)).unwrap();
    assert_eq!(derived_rows, 3);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn observations_are_raw_evidence_only_scoped_live_and_rebuildable() {
    let (_dir, path, engine) = open("observations").await;
    let ev1 = ingest_evidence(&engine, "sess-alpha:turn:1", "Repeated observation statement.", &["env_1", "ev_1"]).await;
    let ev2 = ingest_evidence(&engine, "sess-alpha:turn:2", "Repeated observation statement.", &["env_2", "ev_2"]).await;

    let recorded = engine.derived(
        MemoryDerivedRequest::RecordObservation { input: MemoryObservationInput {
            statement: "Repeated observation statement.".into(),
            evidence_ids: vec![ev1.clone(), ev2.clone()],
            quote_refs: Some(vec![MemoryObservationQuoteRefInput {
                evidence_id: ev1.clone(), quote: "Repeated observation statement.".into(), locator: Some("message:0".into()),
            }]),
            contradiction_evidence_ids: None, scope: Some(project()), task_id: Some("task-alpha".into()),
        } },
        ctx("record-observation"), rt("2026-12-23T10:10:00.000Z", &["obs_1"]),
    ).await.unwrap();
    let MemoryDerivedResult::ObservationRecorded { observation } = recorded else { panic!("expected observation") };
    assert_eq!(observation.id, "obs_1");
    assert_eq!(observation.scope, project());
    assert_eq!(observation.task_id.as_deref(), Some("task-alpha"));
    assert_eq!(observation.support_count_distinct, 2);
    assert_eq!(observation.contradiction_count, 0);
    assert_eq!(observation.independent_source_count, 2);
    assert_eq!(observation.evidence_ids, vec![ev1.clone(), ev2.clone()]);
    assert_eq!(observation.quote_refs.len(), 1);
    assert!(!observation.stale);
    assert!(observation.derived);
    assert_eq!(observation.generator_version, "dsh-copilot-memory/observations-1");
    assert_eq!(observation.policy_version, "memory-observation-policy/v1");
    assert_eq!(observation.first_seen_at.as_deref(), Some("2026-12-23T10:00:00.000Z"));
    assert_eq!(observation.last_seen_at.as_deref(), Some("2026-12-23T10:00:00.000Z"));

    // Same statement + scope merges evidence and quote refs instead of duplicating the observation.
    let merged = engine.derived(
        MemoryDerivedRequest::RecordObservation { input: MemoryObservationInput {
            statement: "Repeated observation statement.".into(),
            evidence_ids: vec![ev2.clone()],
            quote_refs: Some(vec![MemoryObservationQuoteRefInput {
                evidence_id: ev2.clone(), quote: "Repeated observation statement.".into(), locator: None,
            }]),
            contradiction_evidence_ids: None, scope: Some(project()), task_id: None,
        } },
        ctx("record-observation-merge"), rt("2026-12-23T10:11:00.000Z", &["obs_unused"]),
    ).await.unwrap();
    let MemoryDerivedResult::ObservationRecorded { observation: merged } = merged else { panic!("expected observation") };
    assert_eq!(merged.id, "obs_1");
    assert_eq!(merged.evidence_ids.len(), 2);
    assert_eq!(merged.quote_refs.len(), 2);
    assert_eq!(merged.support_count_distinct, 2);
    assert_eq!(merged.updated_at, "2026-12-23T10:11:00.000Z");

    // Evidence ids must reference existing raw evidence and quotes must be exact substrings.
    let missing = engine.derived(
        MemoryDerivedRequest::RecordObservation { input: MemoryObservationInput {
            statement: "bad".into(), evidence_ids: vec!["ev_missing".into()], quote_refs: None,
            contradiction_evidence_ids: None, scope: Some(project()), task_id: None,
        } },
        ctx("record-missing"), rt("2026-12-23T10:12:00.000Z", &["obs_bad"]),
    ).await;
    assert_eq!(missing.unwrap_err().code, DomainErrorCode::MemoryInvalidInput);
    let bad_quote = engine.derived(
        MemoryDerivedRequest::RecordObservation { input: MemoryObservationInput {
            statement: "Repeated observation statement.".into(), evidence_ids: vec![ev1.clone()],
            quote_refs: Some(vec![MemoryObservationQuoteRefInput {
                evidence_id: ev1.clone(), quote: "not in the evidence".into(), locator: None,
            }]),
            contradiction_evidence_ids: None, scope: Some(project()), task_id: None,
        } },
        ctx("record-bad-quote"), rt("2026-12-23T10:12:00.000Z", &["obs_bad"]),
    ).await;
    assert_eq!(bad_quote.unwrap_err().code, DomainErrorCode::MemoryInvalidInput);

    let listed = engine.derived(
        MemoryDerivedRequest::ListObservations { input: MemoryObservationListRequest {
            scope: Some(project()), include_stale: Some(false), limit: Some(10),
        } },
        ctx("list-observations"), rt("2026-12-23T10:13:00.000Z", &[]),
    ).await.unwrap();
    let MemoryDerivedResult::Observations { result: listed } = listed else { panic!("expected observations") };
    assert_eq!(listed.total, 1);
    assert_eq!(listed.observations[0].id, "obs_1");
    assert!(listed.derived && !listed.active && !listed.evidence);
    assert_eq!(listed.recall_event_id, None);

    let denied = engine.derived(
        MemoryDerivedRequest::ListObservations { input: MemoryObservationListRequest { scope: Some(project()), include_stale: None, limit: None } },
        ctx_for(&outsider(), "list-forbidden"), rt("2026-12-23T10:13:00.000Z", &[]),
    ).await;
    assert_eq!(denied.unwrap_err().code, DomainErrorCode::Forbidden);
    let outsider_list = engine.derived(
        MemoryDerivedRequest::ListObservations { input: MemoryObservationListRequest { scope: None, include_stale: None, limit: None } },
        ctx_for(&outsider(), "list-isolated"), rt("2026-12-23T10:13:00.000Z", &[]),
    ).await.unwrap();
    let MemoryDerivedResult::Observations { result: outsider_list } = outsider_list else { panic!("expected observations") };
    assert_eq!(outsider_list.total, 0);
    let outsider_get = engine.derived(
        MemoryDerivedRequest::GetObservation { input: dsh_copilot_contracts::memory_derived::MemoryObservationIdRequest { id: "obs_1".into() } },
        ctx_for(&outsider(), "get-isolated"), rt("2026-12-23T10:13:00.000Z", &[]),
    ).await.unwrap();
    let MemoryDerivedResult::Observation { result: outsider_get } = outsider_get else { panic!("expected observation") };
    assert!(!outsider_get.found);
    assert_eq!(outsider_get.observation, None);

    // Once a raw evidence row is gone the observation becomes live-stale and is hidden by includeStale=false.
    let raw = Connection::open(&path).unwrap();
    // Simulate a legacy ledger that lost one referenced evidence row (foreign keys normally prevent this).
    raw.execute(
        "UPDATE observations SET evidence_ids_json = ?1 WHERE id = 'obs_1'",
        [format!("[\"{ev1}\",\"ev_missing\"]")],
    ).unwrap();
    let stale_list = engine.derived(
        MemoryDerivedRequest::ListObservations { input: MemoryObservationListRequest {
            scope: Some(project()), include_stale: Some(false), limit: None,
        } },
        ctx("list-stale-hidden"), rt("2026-12-23T10:14:00.000Z", &[]),
    ).await.unwrap();
    let MemoryDerivedResult::Observations { result: stale_list } = stale_list else { panic!("expected observations") };
    assert_eq!(stale_list.total, 0);
    let all_list = engine.derived(
        MemoryDerivedRequest::ListObservations { input: MemoryObservationListRequest {
            scope: Some(project()), include_stale: Some(true), limit: None,
        } },
        ctx("list-stale-visible"), rt("2026-12-23T10:14:00.000Z", &[]),
    ).await.unwrap();
    let MemoryDerivedResult::Observations { result: all_list } = all_list else { panic!("expected observations") };
    assert_eq!(all_list.total, 1);
    assert!(all_list.observations[0].stale);
    assert_eq!(all_list.observations[0].stale_reason.as_deref(), Some("evidence_missing"));
    assert_eq!(all_list.observations[0].support_count_distinct, 1);
    let got = engine.derived(
        MemoryDerivedRequest::GetObservation { input: dsh_copilot_contracts::memory_derived::MemoryObservationIdRequest { id: "obs_1".into() } },
        ctx("get-observation"), rt("2026-12-23T10:14:00.000Z", &[]),
    ).await.unwrap();
    let MemoryDerivedResult::Observation { result: got } = got else { panic!("expected observation") };
    assert!(got.found);
    assert!(got.observation.as_ref().unwrap().stale);
    assert_eq!(got.observation.as_ref().unwrap().support_count_distinct, 1);

    let rebuilt = engine.derived(
        MemoryDerivedRequest::RebuildObservations { input: MemoryObservationRebuildRequest { scope: Some(project()), derive: Some(false) } },
        ctx("rebuild-observations"), rt("2026-12-23T10:15:00.000Z", &[]),
    ).await.unwrap();
    let MemoryDerivedResult::ObservationsRebuilt { report } = rebuilt else { panic!("expected rebuild report") };
    assert_eq!(report.scanned, 1);
    assert_eq!(report.stale, 1);
    assert_eq!(report.updated, 1, "stored statistics are repaired to the live evidence subset");
    assert_eq!(report.derived, 0);

    // Two raw evidence rows with the same content_hash derive exactly one aggregate observation.
    let d1 = ingest_evidence(&engine, "sess-alpha:turn:4", "Derived observation from duplicate evidence.", &["env_4", "ev_d1"]).await;
    let d2 = ingest_evidence(&engine, "sess-alpha:turn:5", "Derived observation from duplicate evidence.", &["env_5", "ev_d2"]).await;
    assert_ne!(d1, d2);
    let derived = engine.derived(
        MemoryDerivedRequest::RebuildObservations { input: MemoryObservationRebuildRequest { scope: Some(project()), derive: Some(true) } },
        ctx("rebuild-derive"), rt("2026-12-23T10:16:00.000Z", &[]),
    ).await.unwrap();
    let MemoryDerivedResult::ObservationsRebuilt { report: derived } = derived else { panic!("expected rebuild report") };
    assert_eq!(derived.derived, 2, "two duplicate-content groups were processed; one merged into the existing observation");
    let listed = engine.derived(
        MemoryDerivedRequest::ListObservations { input: MemoryObservationListRequest {
            scope: Some(project()), include_stale: Some(true), limit: Some(10),
        } },
        ctx("list-derived"), rt("2026-12-23T10:16:00.000Z", &[]),
    ).await.unwrap();
    let MemoryDerivedResult::Observations { result: listed } = listed else { panic!("expected observations") };
    assert_eq!(listed.total, 2);
    let aggregate = listed.observations.iter().find(|observation| observation.statement == "Derived observation from duplicate evidence.").unwrap();
    assert_eq!(aggregate.support_count_distinct, 2);
    assert_eq!(aggregate.independent_source_count, 2);
    assert_eq!(aggregate.quote_refs.len(), 2);
    assert!(!aggregate.stale);
    assert!(aggregate.id.starts_with("obs_"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn pages_are_versioned_citation_checked_scoped_and_live_stale() {
    let (_dir, path, engine) = open("pages").await;
    let ev = ingest_evidence(&engine, "sess-alpha:turn:1", "KESTREL deployment guide uses Rust cores.", &["env_1", "ev_1"]).await;
    let memory_id = remember_candidate(&engine, "KESTREL deployment guide uses Rust cores.", &ev, "mem_deploy").await;

    let created = engine.derived(
        MemoryDerivedRequest::CreatePage { input: MemoryPageCreateInput {
            name: "Deployment notes".into(), question: Some("How do we deploy?".into()), scope: Some(project()),
            folder: Some("ops".into()), content: Some("KESTREL deployment guide uses Rust cores.".into()),
            citations: Some(vec![MemoryPageCitation { memory_id: memory_id.clone(), version_id: memory_id.clone() }]),
            generated_by: None,
        } },
        ctx("create-page"), rt("2026-12-23T10:03:00.000Z", &["page_1", "pagerev_1"]),
    ).await.unwrap();
    let MemoryDerivedResult::Page { page } = created else { panic!("expected page") };
    assert_eq!(page.id, "page_1");
    assert_eq!(page.version, 1);
    assert_eq!(page.scope, project());
    assert_eq!(page.folder.as_deref(), Some("ops"));
    assert_eq!(page.generated_by, "manual");
    assert!(!page.user_edited);
    assert!(!page.stale);
    assert_eq!(page.citations.len(), 1);
    assert_eq!(page.citations[0].memory_id, memory_id);
    assert_eq!(page.edit_history.len(), 1);
    assert_eq!(page.edit_history[0].revision, 1);
    assert_eq!(page.edit_history[0].source, "generated");
    assert_eq!(page.edit_history[0].edited_by, "manual");
    assert!(page.derived);

    let duplicate = engine.derived(
        MemoryDerivedRequest::CreatePage { input: MemoryPageCreateInput {
            name: "Deployment notes".into(), question: None, scope: Some(project()), folder: None, content: None, citations: None, generated_by: None,
        } },
        ctx("create-duplicate"), rt("2026-12-23T10:03:00.000Z", &["page_unused", "pagerev_unused"]),
    ).await;
    assert_eq!(duplicate.unwrap_err().code, DomainErrorCode::MemoryInvalidInput);
    let bad_citation = engine.derived(
        MemoryDerivedRequest::CreatePage { input: MemoryPageCreateInput {
            name: "Bad citation".into(), question: None, scope: Some(project()), folder: None, content: None,
            citations: Some(vec![MemoryPageCitation { memory_id: "missing".into(), version_id: "missing".into() }]), generated_by: None,
        } },
        ctx("create-bad"), rt("2026-12-23T10:03:00.000Z", &["page_unused", "pagerev_unused"]),
    ).await;
    assert_eq!(bad_citation.unwrap_err().code, DomainErrorCode::MemoryInvalidInput);
    let forbidden = engine.derived(
        MemoryDerivedRequest::CreatePage { input: MemoryPageCreateInput {
            name: "Other scope".into(), question: None, scope: Some(project()), folder: None, content: None, citations: None, generated_by: None,
        } },
        ctx_for(&outsider(), "create-forbidden"), rt("2026-12-23T10:03:00.000Z", &["page_guest", "pagerev_guest"]),
    ).await;
    assert_eq!(forbidden.unwrap_err().code, DomainErrorCode::Forbidden);

    let edited = engine.derived(
        MemoryDerivedRequest::EditPage { input: MemoryPageEditRequest {
            page_id: "page_1".into(), content: "KESTREL deployment guide uses Rust cores; updated after review.".into(),
            citations: None, note: Some("reviewed".into()), edited_by: Some("owner".into()),
        } },
        ctx("edit-page"), rt("2026-12-23T10:04:00.000Z", &["pagerev_2"]),
    ).await.unwrap();
    let MemoryDerivedResult::Page { page: edited } = edited else { panic!("expected page") };
    assert_eq!(edited.version, 2);
    assert!(edited.user_edited);
    assert_eq!(edited.generated_by, "user");
    assert_eq!(edited.as_of.as_deref(), Some("2026-12-23T10:04:00.000Z"));
    assert_eq!(edited.edit_history.len(), 2);
    assert_eq!(edited.edit_history[1].source, "user");
    assert_eq!(edited.edit_history[1].edited_by, "owner");
    assert_eq!(edited.edit_history[1].note.as_deref(), Some("reviewed"));
    assert_eq!(edited.content, "KESTREL deployment guide uses Rust cores; updated after review.");
    assert_eq!(edited.citations[0].memory_id, memory_id, "omitted citations keep the previous valid citations");

    let queried = engine.derived(
        MemoryDerivedRequest::QueryPages { input: MemoryPageQueryRequest {
            name: None, query: Some("KESTREL deployment".into()), scope: Some(project()), folder: None, limit: Some(10), markdown: None,
        } },
        ctx("query-pages"), rt("2026-12-23T10:05:00.000Z", &[]),
    ).await.unwrap();
    let MemoryDerivedResult::Pages { result: queried } = queried else { panic!("expected pages") };
    assert_eq!(queried.total, 1);
    assert_eq!(queried.pages[0].id, "page_1");
    assert!(queried.markdown.starts_with("# Memory pages (derived mental models)"));
    assert!(queried.markdown.contains("## Deployment notes"));
    assert!(queried.markdown.contains("KESTREL deployment guide uses Rust cores; updated after review."));
    assert!(queried.markdown.contains(&format!("Citations: [{}@{}]", memory_id, memory_id)));
    assert!(queried.markdown.contains("_version 2; asOf 2026-12-23T10:04:00.000Z; stale false_"));

    let by_name = engine.derived(
        MemoryDerivedRequest::QueryPages { input: MemoryPageQueryRequest {
            name: Some("deploy".into()), query: None, scope: Some(project()), folder: None, limit: None, markdown: None,
        } },
        ctx("query-name"), rt("2026-12-23T10:05:00.000Z", &[]),
    ).await.unwrap();
    let MemoryDerivedResult::Pages { result: by_name } = by_name else { panic!("expected pages") };
    assert_eq!(by_name.total, 1);
    let by_folder = engine.derived(
        MemoryDerivedRequest::QueryPages { input: MemoryPageQueryRequest {
            name: None, query: None, scope: Some(project()), folder: Some("ops".into()), limit: None, markdown: None,
        } },
        ctx("query-folder"), rt("2026-12-23T10:05:00.000Z", &[]),
    ).await.unwrap();
    let MemoryDerivedResult::Pages { result: by_folder } = by_folder else { panic!("expected pages") };
    assert_eq!(by_folder.total, 1);
    let no_match = engine.derived(
        MemoryDerivedRequest::QueryPages { input: MemoryPageQueryRequest {
            name: None, query: Some("nothing matches this".into()), scope: Some(project()), folder: None, limit: None, markdown: None,
        } },
        ctx("query-nomatch"), rt("2026-12-23T10:05:00.000Z", &[]),
    ).await.unwrap();
    let MemoryDerivedResult::Pages { result: no_match } = no_match else { panic!("expected pages") };
    assert_eq!(no_match.total, 0);
    assert!(no_match.pages.is_empty());
    let outsider_denied = engine.derived(
        MemoryDerivedRequest::QueryPages { input: MemoryPageQueryRequest {
            name: None, query: None, scope: Some(project()), folder: None, limit: None, markdown: None,
        } },
        ctx_for(&outsider(), "query-forbidden"), rt("2026-12-23T10:05:00.000Z", &[]),
    ).await;
    assert_eq!(outsider_denied.unwrap_err().code, DomainErrorCode::Forbidden);
    let outsider_empty = engine.derived(
        MemoryDerivedRequest::QueryPages { input: MemoryPageQueryRequest {
            name: None, query: None, scope: None, folder: None, limit: None, markdown: None,
        } },
        ctx_for(&outsider(), "query-isolated"), rt("2026-12-23T10:05:00.000Z", &[]),
    ).await.unwrap();
    let MemoryDerivedResult::Pages { result: outsider_empty } = outsider_empty else { panic!("expected pages") };
    assert_eq!(outsider_empty.total, 0);

    // More than seven days after asOf the page is reported expired without rewriting the stored row.
    let expired = engine.derived(
        MemoryDerivedRequest::QueryPages { input: MemoryPageQueryRequest {
            name: None, query: Some("KESTREL".into()), scope: Some(project()), folder: None, limit: None, markdown: None,
        } },
        ctx("query-expired"), rt("2027-01-10T10:05:00.000Z", &[]),
    ).await.unwrap();
    let MemoryDerivedResult::Pages { result: expired } = expired else { panic!("expected pages") };
    assert!(expired.pages[0].stale);
    assert_eq!(expired.pages[0].stale_reason.as_deref(), Some("expired"));
    let fresh_again = engine.derived(
        MemoryDerivedRequest::QueryPages { input: MemoryPageQueryRequest {
            name: None, query: Some("KESTREL".into()), scope: Some(project()), folder: None, limit: None, markdown: None,
        } },
        ctx("query-fresh"), rt("2026-12-23T10:05:00.000Z", &[]),
    ).await.unwrap();
    let MemoryDerivedResult::Pages { result: fresh_again } = fresh_again else { panic!("expected pages") };
    assert!(!fresh_again.pages[0].stale, "read-only staleness never persists");

    // A stored citation whose memory version no longer exists makes the page stale with source_missing.
    let raw = Connection::open(&path).unwrap();
    raw.execute(
        "UPDATE pages SET citations_json = ?1 WHERE id = 'page_1'",
        [r#"[{"memoryId":"missing","versionId":"missing"}]"#],
    ).unwrap();
    let missing_source = engine.derived(
        MemoryDerivedRequest::QueryPages { input: MemoryPageQueryRequest {
            name: None, query: None, scope: Some(project()), folder: None, limit: None, markdown: None,
        } },
        ctx("query-source-missing"), rt("2026-12-23T10:05:00.000Z", &[]),
    ).await.unwrap();
    let MemoryDerivedResult::Pages { result: missing_source } = missing_source else { panic!("expected pages") };
    assert!(missing_source.pages[0].stale);
    assert_eq!(missing_source.pages[0].stale_reason.as_deref(), Some("source_missing"));
}
