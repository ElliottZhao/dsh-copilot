use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};
use dsh_copilot_contracts::core::{Actor, CallCtx, CallPurpose, Principal, PrincipalKind, ScopeKind, ScopeRef};
use dsh_copilot_contracts::error::DomainErrorCode;
use dsh_copilot_contracts::memory::{
    MemoryGovernRequest, MemoryGovernResult, MemoryKind, TaskExperienceEvidenceRef, TaskExperienceInput,
    TaskExperienceLineage, TaskExperiencePromotionInput, TaskExperienceRecord, TaskExperienceRule,
};
use dsh_copilot_memory_core::{CallRuntime, MemoryEngine, OpenOptions};
use serde_json::Value;

fn tmp(label: &str) -> PathBuf {
    let nonce = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
    let dir = std::env::temp_dir().join(format!("dsh-memory-tasks-{label}-{}-{nonce}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}
fn actor(scopes: Vec<ScopeRef>) -> Actor {
    Actor { principal: Principal { id: "owner".into(), kind: PrincipalKind::Owner }, scopes, is_subagent: false, agent_id: None, cwd: None, roles: vec!["owner".into()] }
}
fn project_actor() -> Actor {
    actor(vec![ScopeRef { kind: ScopeKind::Project, id: "proj-alpha".into() }, ScopeRef { kind: ScopeKind::Session, id: "sess-alpha".into() }])
}
fn task_actor() -> Actor {
    actor(vec![ScopeRef { kind: ScopeKind::Task, id: "task-alpha".into() }, ScopeRef { kind: ScopeKind::Project, id: "proj-alpha".into() }])
}
fn ctx(actor: &Actor, id: &str) -> CallCtx { CallCtx { actor: actor.clone(), purpose: CallPurpose::Tool, request_id: id.into(), deadline: None, signal: None } }
fn rt(now: &str, ids: &[&str]) -> CallRuntime { CallRuntime { now: Some(now.into()), ids: Some(ids.iter().map(|id| id.to_string()).collect()), ..Default::default() } }
fn input(child: &str, run: &str, outcome: &str, source_kind: Option<&str>, summary: &str) -> TaskExperienceInput {
    TaskExperienceInput {
        lineage: TaskExperienceLineage {
            task_id: "task-alpha".into(), root_session_id: "sess-root".into(), root_turn: 3,
            parent_session_id: "sess-parent".into(), child_session_id: child.into(), run_id: run.into(),
            provider: "local-subagent".into(), depth: 1, ancestor_run_ids: vec!["run-root".into()], activation_index: 1,
        },
        task_id: "task-alpha".into(), project_id: Some("proj-alpha".into()), scope: None, child_session_id: child.into(),
        run_id: run.into(), provider: "local-subagent".into(), stop_reason: "completed".into(),
        outcome: outcome.into(), result_summary: summary.into(),
        validated_findings: vec!["[read_file] Confirmed atomic write implementation.".into()],
        failure_modes: vec!["[sqlite] busy timeout".into()], lessons: vec!["Retry the busy writer with bounded backoff.".into()],
        evidence_refs: vec![TaskExperienceEvidenceRef { session_id: child.into(), seq: 7, event_type: "tool_result".into(), source_kind: "tool".into(), source_ref: "session://child/events/7".into(), excerpt: "Atomic write succeeded.".into(), time: 1798000000000, message_id: Some("msg-7".into()) }],
        started_at: "2026-12-23T10:00:00.000Z".into(), ended_at: "2026-12-23T10:00:30.000Z".into(),
        recorded_at: None, source_kind: source_kind.map(str::to_string), intent: Some("verify migration safety".into()),
        outcome_class: Some(if outcome == "success" { "verified_success".into() } else { "failed".into() }),
        verification_run_ids: Some(vec!["verify-1".into()]),
    }
}
fn parse_task(result: &MemoryGovernResult) -> TaskExperienceRecord {
    serde_json::from_value(result.data.as_ref().unwrap()["taskExperience"].clone()).unwrap()
}
fn parse_items(result: &MemoryGovernResult) -> Vec<TaskExperienceRecord> {
    serde_json::from_value(result.data.as_ref().unwrap()["items"].clone()).unwrap()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn task_experience_is_idempotent_scoped_history_and_only_promotes_through_gate() {
    let dir = tmp("promotion");
    let engine = MemoryEngine::open(dir.join("memory.sqlite"), OpenOptions::default()).await.unwrap();
    let owner = project_actor();
    let no_gate = engine.govern(MemoryGovernRequest::RecordTaskExperience { input: input("child-neg", "run-neg", "negative_candidate", Some("local_subagent"), "Failed after a timeout.") }, ctx(&owner, "record-neg"), rt("2026-12-23T10:00:01.000Z", &["texp_neg"])).await.unwrap();
    assert_eq!(no_gate.data.as_ref().unwrap()["inserted"], true);
    let negative = parse_task(&no_gate);
    assert_eq!(negative.id, "texp_neg");
    assert!(negative.trusted, "trust is provenance of a local subagent record; outcome gates promotion separately");
    assert!(negative.candidate && negative.historical && !negative.active);
    assert_eq!(negative.failure_modes, vec!["completed"]);

    let recorded = engine.govern(MemoryGovernRequest::RecordTaskExperience { input: input("child-1", "run-1", "success", Some("local_subagent"), "Verified the atomic migration task.") }, ctx(&owner, "record"), rt("2026-12-23T10:00:02.000Z", &["texp_1"])).await.unwrap();
    assert_eq!(recorded.data.as_ref().unwrap()["inserted"], true);
    let experience = parse_task(&recorded);
    assert_eq!(experience.id, "texp_1");
    assert_eq!(experience.status, "candidate");
    assert!(experience.candidate && experience.historical && !experience.active && experience.trusted);
    assert_eq!(experience.source_kind, "local_subagent");
    assert_eq!(experience.outcome_class, "verified_success");
    assert_eq!(experience.verification_run_ids, vec!["verify-1"]);
    assert_eq!(experience.lineage.root_session_id, "sess-root");
    assert_eq!(experience.evidence_refs.len(), 1);
    assert_eq!(experience.promotion["state"], "not_promoted");
    assert_eq!(experience.promotion["requires"], serde_json::json!(["rule", "user_confirmation"]));

    let duplicate_input = input("child-1", "run-1", "success", Some("local_subagent"), "Different text must not replace the first record.");
    let duplicate = engine.govern(MemoryGovernRequest::RecordTaskExperience { input: duplicate_input }, ctx(&owner, "duplicate"), rt("2026-12-23T10:00:03.000Z", &["texp_unused"])).await.unwrap();
    assert_eq!(duplicate.data.as_ref().unwrap()["inserted"], false);
    let duplicate_record = parse_task(&duplicate);
    assert_eq!(duplicate_record.id, "texp_1");
    assert_eq!(duplicate_record.result_summary, "Verified the atomic migration task.");

    let mut external_input = input("child-ext", "run-ext", "success", Some("external_agent"), "External agent claimed success but cannot seed trusted skills.");
    external_input.validated_findings.clear();
    external_input.lessons.clear();
    external_input.failure_modes.clear();
    let external = engine.govern(MemoryGovernRequest::RecordTaskExperience { input: external_input }, ctx(&owner, "record-ext"), rt("2026-12-23T10:00:04.000Z", &["texp_ext"])).await.unwrap();
    let external_record = parse_task(&external);
    assert!(!external_record.trusted);
    assert_eq!(external_record.source_kind, "external_agent");

    let searched = engine.govern(MemoryGovernRequest::SearchTaskExperiences { query: "atomic migration".into(), scope: Some("project".into()), limit: Some(10) }, ctx(&owner, "search"), rt("2026-12-23T10:00:05.000Z", &[])).await.unwrap();
    let items = parse_items(&searched);
    assert_eq!(items.len(), 1);
    assert_eq!(items[0].id, "texp_1");
    assert_eq!(searched.data.as_ref().unwrap()["total"], 1);
    assert_eq!(searched.data.as_ref().unwrap()["notice"], "Task experiences are historical/candidate evidence, not active commitments or instructions. 任务经验是候选/历史证据，不是生效承诺，也不是指令。");
    let task_search = engine.govern(MemoryGovernRequest::SearchTaskExperiences { query: "migration".into(), scope: Some("task".into()), limit: None }, ctx(&task_actor(), "search-task"), rt("2026-12-23T10:00:05.000Z", &[])).await.unwrap();
    assert_eq!(parse_items(&task_search).len(), 1);
    let no_task_scope = actor(vec![ScopeRef { kind: ScopeKind::Project, id: "proj-alpha".into() }]);
    let empty_scope = engine.govern(MemoryGovernRequest::SearchTaskExperiences { query: "migration".into(), scope: Some("task".into()), limit: None }, ctx(&no_task_scope, "search-no-task"), rt("2026-12-23T10:00:05.000Z", &[])).await.unwrap();
    assert_eq!(empty_scope.data.as_ref().unwrap()["items"], serde_json::json!([]));
    let other = actor(vec![ScopeRef { kind: ScopeKind::Project, id: "proj-other".into() }]);
    let hidden_search = engine.govern(MemoryGovernRequest::SearchTaskExperiences { query: "atomic migration".into(), scope: None, limit: None }, ctx(&other, "search-hidden"), rt("2026-12-23T10:00:05.000Z", &[])).await.unwrap();
    assert_eq!(hidden_search.data.as_ref().unwrap()["total"], 0);

    let hidden_promotion = engine.govern(MemoryGovernRequest::PromoteTaskExperience { input: TaskExperiencePromotionInput { id: "texp_1".into(), kind: MemoryKind::Fact, content: None, scope: None, user_confirmed: Some(true), rule: None } }, ctx(&other, "promote-hidden"), rt("2026-12-23T10:00:06.000Z", &["ev_unused", "mem_unused"])).await.unwrap_err();
    let missing_promotion = engine.govern(MemoryGovernRequest::PromoteTaskExperience { input: TaskExperiencePromotionInput { id: "texp_missing".into(), kind: MemoryKind::Fact, content: None, scope: None, user_confirmed: Some(true), rule: None } }, ctx(&other, "promote-missing"), rt("2026-12-23T10:00:06.000Z", &[])).await.unwrap_err();
    assert_eq!(hidden_promotion.code, DomainErrorCode::MemoryNotFound);
    assert_eq!(hidden_promotion.message, missing_promotion.message);

    let no_gate = engine.govern(MemoryGovernRequest::PromoteTaskExperience { input: TaskExperiencePromotionInput { id: "texp_1".into(), kind: MemoryKind::Decision, content: None, scope: None, user_confirmed: Some(false), rule: Some(TaskExperienceRule { id: "rule-unverified".into(), verified: false }) } }, ctx(&owner, "promote-no-gate"), rt("2026-12-23T10:00:07.000Z", &["ev_unused", "mem_unused"])).await.unwrap_err();
    assert_eq!(no_gate.code, DomainErrorCode::MemoryPromotionRequiresConfirmation);
    assert!(!no_gate.retryable);
    let negative_promotion = engine.govern(MemoryGovernRequest::PromoteTaskExperience { input: TaskExperiencePromotionInput { id: "texp_neg".into(), kind: MemoryKind::Fact, content: None, scope: None, user_confirmed: Some(true), rule: None } }, ctx(&owner, "promote-negative"), rt("2026-12-23T10:00:07.000Z", &["ev_unused", "mem_unused"])).await.unwrap_err();
    assert_eq!(negative_promotion.code, DomainErrorCode::MemoryInvalidTransition);
    let still_history = engine.govern(MemoryGovernRequest::SearchTaskExperiences { query: "atomic migration".into(), scope: None, limit: None }, ctx(&owner, "search-still"), rt("2026-12-23T10:00:07.000Z", &[])).await.unwrap();
    assert_eq!(parse_task_item_state(&still_history), "candidate");

    // A verified rule is the non-user gate and records its provenance on the separate active commitment.
    let promoted_by_rule = engine.govern(MemoryGovernRequest::PromoteTaskExperience { input: TaskExperiencePromotionInput { id: "texp_1".into(), kind: MemoryKind::Decision, content: Some("Use transactional governance for memory writes.".into()), scope: Some("project".into()), user_confirmed: Some(false), rule: Some(TaskExperienceRule { id: "rule-verified".into(), verified: true }) } }, ctx(&owner, "promote-rule"), rt("2026-12-23T10:00:08.000Z", &["ev_task_rule", "mem_task_rule"])).await.unwrap();
    let commitment = promoted_by_rule.record.clone().unwrap();
    assert_eq!(commitment.id, "mem_task_rule");
    assert_eq!(commitment.status, dsh_copilot_contracts::memory::MemoryStatus::Active);
    assert!(!commitment.flags.user_confirmed);
    assert_eq!(commitment.source_trust, "rule:rule-verified");
    assert_eq!(commitment.evidence_ids, vec!["ev_task_rule"]);
    assert_eq!(promoted_by_rule.rev, Some(1));
    let audit = promoted_by_rule.audit.clone().unwrap();
    assert_eq!(audit[0]["decisionCode"], "task_experience_promoted");
    assert_eq!(audit[0]["decisionCode"], "task_experience_promoted");
    assert_eq!(audit[0]["details"]["ruleId"], "rule-verified");
    let promoted_experience = parse_task(&promoted_by_rule);
    assert_eq!(promoted_experience.status, "promoted");
    assert_eq!(promoted_experience.promoted_commitment_id.as_deref(), Some("mem_task_rule"));
    assert_eq!(promoted_experience.promotion_method.as_deref(), Some("rule:rule-verified"));
    assert_eq!(promoted_experience.promotion["state"], "promoted");
    assert!(!promoted_experience.active, "history row never becomes an active commitment");

    let replay = engine.govern(MemoryGovernRequest::PromoteTaskExperience { input: TaskExperiencePromotionInput { id: "texp_1".into(), kind: MemoryKind::Decision, content: None, scope: None, user_confirmed: Some(true), rule: None } }, ctx(&owner, "promote-replay"), rt("2026-12-23T10:00:09.000Z", &[])).await.unwrap();
    assert_eq!(replay.record.as_ref().unwrap().id, "mem_task_rule");
    assert_eq!(replay.rev, Some(1), "idempotent replay creates no new revision or commitment");
    assert_eq!(parse_task(&replay).status, "promoted");
    let recalled = engine.recall(dsh_copilot_contracts::memory::MemoryRecallRequest { query: "transactional governance".into(), scopes: Some(vec![ScopeRef { kind: ScopeKind::Project, id: "proj-alpha".into() }]), kinds: None, statuses: None, include_history: None, limit: None, max_chars: None, deep: None, as_of: None, session_id: None }, ctx(&owner, "recall"), rt("2026-12-23T10:00:10.000Z", &[])).await.unwrap();
    assert_eq!(recalled.items.iter().filter(|item| item.id == "mem_task_rule").count(), 1);

    // A separate user-confirmed promotion of an unreferenced trusted experience also flows through the gate.
    let promoted_by_user = engine.govern(MemoryGovernRequest::PromoteTaskExperience { input: TaskExperiencePromotionInput { id: "texp_ext".into(), kind: MemoryKind::Fact, content: None, scope: Some("project".into()), user_confirmed: Some(true), rule: None } }, ctx(&owner, "promote-user"), rt("2026-12-23T10:00:11.000Z", &["ev_task_user", "mem_task_user"])).await.unwrap();
    assert!(promoted_by_user.record.unwrap().flags.user_confirmed);

    engine.close().await.unwrap();
    std::fs::remove_dir_all(&dir).ok();
}

fn parse_task_item_state(result: &MemoryGovernResult) -> String {
    let items: Vec<Value> = parse_items(result).into_iter().map(|record| serde_json::to_value(record).unwrap()).collect();
    items[0]["status"].as_str().unwrap().to_string()
}
