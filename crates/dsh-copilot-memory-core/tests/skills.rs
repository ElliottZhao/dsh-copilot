use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};
use dsh_copilot_contracts::core::{Actor, CallCtx, CallPurpose, Principal, PrincipalKind, ScopeKind, ScopeRef};
use dsh_copilot_contracts::error::DomainErrorCode;
use dsh_copilot_contracts::memory::{
    MemoryGovernRequest, MemoryGovernResult, TaskExperienceEvidenceRef, TaskExperienceInput, TaskExperienceLineage,
};
use dsh_copilot_memory_core::{CallRuntime, MemoryEngine, OpenOptions};
use serde_json::Value;

fn tmp(label: &str) -> PathBuf {
    let nonce = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
    let dir = std::env::temp_dir().join(format!("dsh-memory-skills-{label}-{}-{nonce}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}
fn actor(scopes: Vec<ScopeRef>) -> Actor {
    Actor { principal: Principal { id: "owner".into(), kind: PrincipalKind::Owner }, scopes, is_subagent: false, agent_id: None, cwd: None, roles: vec!["owner".into()] }
}
fn ctx(actor: &Actor, id: &str) -> CallCtx { CallCtx { actor: actor.clone(), purpose: CallPurpose::Tool, request_id: id.into(), deadline: None, signal: None } }
fn rt(now: &str, ids: &[&str]) -> CallRuntime { CallRuntime { now: Some(now.into()), ids: Some(ids.iter().map(|id| id.to_string()).collect()), ..Default::default() } }
fn project_scope() -> ScopeRef { ScopeRef { kind: ScopeKind::Project, id: "proj-alpha".into() } }
fn experience(id_source: &str) -> TaskExperienceInput {
    TaskExperienceInput {
        lineage: TaskExperienceLineage { task_id: "task-alpha".into(), root_session_id: "sess-root".into(), root_turn: 1, parent_session_id: "sess-parent".into(), child_session_id: "child-1".into(), run_id: "run-1".into(), provider: "local-subagent".into(), depth: 1, ancestor_run_ids: vec![], activation_index: 1 },
        task_id: "task-alpha".into(), project_id: Some("proj-alpha".into()), scope: None, child_session_id: "child-1".into(), run_id: "run-1".into(), provider: "local-subagent".into(), stop_reason: id_source.into(), outcome: "success".into(), result_summary: "Executed the transactional skill task.".into(), validated_findings: vec!["[read_file] Verified the procedure.".into()], failure_modes: vec![], lessons: vec!["Run the verification first.".into()], evidence_refs: vec![TaskExperienceEvidenceRef { session_id: "child-1".into(), seq: 3, event_type: "tool_result".into(), source_kind: "tool".into(), source_ref: "session://child/3".into(), excerpt: "Verified.".into(), time: 1, message_id: None }], started_at: "2026-12-23T10:00:00.000Z".into(), ended_at: "2026-12-23T10:00:10.000Z".into(), recorded_at: None, source_kind: Some("local_subagent".into()), intent: Some("write a skill".into()), outcome_class: Some("verified_success".into()), verification_run_ids: Some(vec!["v-1".into()]),
    }
}
fn skill(result: &MemoryGovernResult) -> Value { result.data.as_ref().unwrap()["skill"].clone() }
fn items(result: &MemoryGovernResult) -> Vec<Value> { result.data.as_ref().unwrap()["items"].as_array().unwrap().clone() }

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn skill_proposal_runs_versioned_lifecycle_and_durable_outbox_receipts() {
    let dir = tmp("lifecycle");
    let engine = MemoryEngine::open(dir.join("memory.sqlite"), OpenOptions::default()).await.unwrap();
    let owner = actor(vec![ScopeRef { kind: ScopeKind::User, id: "owner".into() }, project_scope(), ScopeRef { kind: ScopeKind::Task, id: "task-alpha".into() }]);
    let other = actor(vec![ScopeRef { kind: ScopeKind::Project, id: "proj-other".into() }]);

    let req = MemoryGovernRequest::RecordTaskExperience { input: experience("completed") };
    let recorded = engine.govern(req, ctx(&owner, "record"), rt("2026-12-23T10:00:01.000Z", &["texp_1"])).await.unwrap();
    assert_eq!(recorded.data.as_ref().unwrap()["taskExperience"]["trusted"], true);

    // Only trusted successful task experiences can seed a skill.
    let mut untrusted_input = experience("completed");
    untrusted_input.source_kind = Some("external_agent".into());
    untrusted_input.child_session_id = "child-untrusted".into();
    untrusted_input.run_id = "run-untrusted".into();
    engine.govern(MemoryGovernRequest::RecordTaskExperience { input: untrusted_input }, ctx(&owner, "record-untrusted"), rt("2026-12-23T10:00:01.500Z", &["texp_untrusted"])).await.unwrap();
    let untrusted = engine.govern(MemoryGovernRequest::DraftSkill { task_experience_id: "texp_untrusted".into(), name: None, description: None, content: None, scope: None }, ctx(&owner, "draft-untrusted"), rt("2026-12-23T10:00:02.000Z", &["skill_unused"])).await.unwrap_err();
    assert_eq!(untrusted.code, DomainErrorCode::MemorySkillInvalid);

    let drafted = engine.govern(MemoryGovernRequest::DraftSkill { task_experience_id: "texp_1".into(), name: None, description: None, content: None, scope: None }, ctx(&owner, "draft"), rt("2026-12-23T10:00:02.000Z", &["skill_1"])).await.unwrap();
    let draft = skill(&drafted);
    assert_eq!(draft["id"], "skill_1");
    assert_eq!(draft["status"], "candidate");
    assert_eq!(draft["version"], 0);
    assert_eq!(draft["revision"], 1);
    assert_eq!(draft["trustTier"], "draft");
    assert_eq!(draft["lifecycle"], "draft");
    assert_eq!(draft["candidate"], true);
    assert_eq!(draft["modelInvocable"], false);
    assert_eq!(draft["source"]["taskExperienceId"], "texp_1");
    assert_eq!(draft["scope"], serde_json::json!({"kind":"project","id":"proj-alpha"}));
    assert!(draft["description"].as_str().unwrap().contains("Task playbook"));
    assert!(draft["content"].as_str().unwrap().contains("Run the verification first."));
    assert_eq!(draft["audit"].as_array().unwrap().len(), 1);
    assert_eq!(draft["audit"][0]["action"], "drafted");

    let listed = engine.govern(MemoryGovernRequest::ListSkills { query: Some("skill task".into()), status: Some("candidate".into()), limit: Some(20) }, ctx(&owner, "list"), rt("2026-12-23T10:00:02.500Z", &[])).await.unwrap();
    assert_eq!(items(&listed).len(), 1);
    assert_eq!(listed.data.as_ref().unwrap()["total"], 1);
    let hidden_list = engine.govern(MemoryGovernRequest::ListSkills { query: None, status: None, limit: None }, ctx(&other, "list-other"), rt("2026-12-23T10:00:02.500Z", &[])).await.unwrap();
    assert_eq!(items(&hidden_list).len(), 0);
    let hidden_get = engine.govern(MemoryGovernRequest::GetSkill { id_or_name: "skill_1".into() }, ctx(&other, "get-other"), rt("2026-12-23T10:00:02.500Z", &[])).await;
    let hidden_get = hidden_get.unwrap_err();
    let missing_get = engine.govern(MemoryGovernRequest::GetSkill { id_or_name: "skill_missing".into() }, ctx(&other, "get-missing"), rt("2026-12-23T10:00:02.500Z", &[])).await.unwrap_err();
    assert_eq!(hidden_get.code, DomainErrorCode::MemoryNotFound);
    assert_eq!(hidden_get.message, missing_get.message);

    let stale = engine.govern(MemoryGovernRequest::ConfirmSkill { id: "skill_1".into(), reason: None, approve_model_invocation: Some(true), expected_rev: Some(9) }, ctx(&owner, "confirm-stale"), rt("2026-12-23T10:00:03.000Z", &[])).await.unwrap_err();
    assert_eq!(stale.code, DomainErrorCode::Conflict);
    assert_eq!(items(&engine.govern(MemoryGovernRequest::ListSkillOutbox { status: None, limit: None }, ctx(&owner, "outbox-stale"), rt("2026-12-23T10:00:03.000Z", &[])).await.unwrap()).len(), 0);
    let still = skill(&engine.govern(MemoryGovernRequest::GetSkill { id_or_name: "skill_1".into() }, ctx(&owner, "get-still"), rt("2026-12-23T10:00:03.000Z", &[])).await.unwrap());
    assert_eq!(still["status"], "candidate");
    assert_eq!(still["revision"], 1);

    let confirmed = engine.govern(MemoryGovernRequest::ConfirmSkill { id: "skill_1".into(), reason: Some("approved procedure".into()), approve_model_invocation: Some(true), expected_rev: Some(1) }, ctx(&owner, "confirm"), rt("2026-12-23T10:00:04.000Z", &[])).await.unwrap();
    let active = skill(&confirmed);
    assert_eq!(active["status"], "active");
    assert_eq!(active["version"], 1);
    assert_eq!(active["revision"], 2);
    assert_eq!(active["trustTier"], "provisional");
    assert_eq!(active["lifecycle"], "provisional");
    assert_eq!(active["modelInvocable"], true);
    assert_eq!(active["audit"].as_array().unwrap().len(), 2);
    assert_eq!(active["audit"][1]["action"], "confirmed");
    assert_eq!(active["audit"][1]["reason"], "approved procedure");
    assert_eq!(active["versionHistory"].as_array().unwrap().len(), 1);
    let publication = confirmed.data.as_ref().unwrap()["publication"].clone();
    assert_eq!(publication["action"], "upsert");
    assert_eq!(publication["status"], "pending");
    assert_eq!(publication["publication"]["skillName"], active["name"]);
    assert_eq!(publication["publication"]["version"], "1");
    assert_eq!(publication["publication"]["modelInvocable"], true);
    assert_eq!(publication["publication"]["disableModelInvocation"], false);
    assert_eq!(publication["publication"]["scope"], serde_json::json!({"kind":"project","id":"proj-alpha"}));
    assert_eq!(publication["publication"]["content"], active["content"]);
    let outbox_id = publication["outboxId"].as_str().unwrap().to_string();

    let idempotent = engine.govern(MemoryGovernRequest::ConfirmSkill { id: "skill_1".into(), reason: None, approve_model_invocation: Some(false), expected_rev: Some(2) }, ctx(&owner, "confirm-again"), rt("2026-12-23T10:00:05.000Z", &[])).await.unwrap();
    assert_eq!(skill(&idempotent)["revision"], 2);
    assert_eq!(items(&engine.govern(MemoryGovernRequest::ListSkillOutbox { status: Some("pending".into()), limit: None }, ctx(&owner, "outbox-pending"), rt("2026-12-23T10:00:05.000Z", &[])).await.unwrap()).len(), 1);
    let wrong_receipt = engine.govern(MemoryGovernRequest::AcknowledgeSkillOutbox { outbox_id: outbox_id.clone(), status: "withdrawn".into(), receipt: None }, ctx(&owner, "ack-wrong"), rt("2026-12-23T10:00:06.000Z", &[])).await.unwrap_err();
    assert_eq!(wrong_receipt.code, DomainErrorCode::MemoryInvalidTransition);
    let acked = engine.govern(MemoryGovernRequest::AcknowledgeSkillOutbox { outbox_id: outbox_id.clone(), status: "published".into(), receipt: Some(serde_json::json!({"provider":"host-skills","ok":true})) }, ctx(&owner, "ack"), rt("2026-12-23T10:00:07.000Z", &[])).await.unwrap();
    assert_eq!(acked.data.as_ref().unwrap()["publication"]["status"], "published");
    assert_eq!(acked.data.as_ref().unwrap()["publication"]["receipt"]["provider"], "host-skills");
    let acked_again = engine.govern(MemoryGovernRequest::AcknowledgeSkillOutbox { outbox_id: outbox_id.clone(), status: "published".into(), receipt: None }, ctx(&owner, "ack-again"), rt("2026-12-23T10:00:08.000Z", &[])).await.unwrap();
    assert_eq!(acked_again.data.as_ref().unwrap()["publication"]["receipt"]["provider"], "host-skills", "idempotent ack keeps the original receipt");
    let hidden_outbox = engine.govern(MemoryGovernRequest::ListSkillOutbox { status: None, limit: None }, ctx(&other, "outbox-other"), rt("2026-12-23T10:00:08.000Z", &[])).await.unwrap();
    assert_eq!(items(&hidden_outbox).len(), 0);

    // Another proposal with an explicit name can be rejected and cannot be confirmed.
    let second = engine.govern(MemoryGovernRequest::DraftSkill { task_experience_id: "texp_1".into(), name: Some("custom-playbook".into()), description: Some("Custom description".into()), content: Some("Custom procedure content".into()), scope: Some("project".into()) }, ctx(&owner, "draft-2"), rt("2026-12-23T10:00:09.000Z", &["skill_2"])).await.unwrap();
    assert_eq!(skill(&second)["name"], "custom-playbook");
    assert_eq!(skill(&second)["description"], "Custom description");
    let rejected = engine.govern(MemoryGovernRequest::RejectSkill { id: "skill_2".into(), reason: Some("not useful".into()), expected_rev: Some(1) }, ctx(&owner, "reject"), rt("2026-12-23T10:00:10.000Z", &[])).await.unwrap();
    assert_eq!(skill(&rejected)["status"], "rejected");
    assert_eq!(skill(&rejected)["revision"], 2);
    assert_eq!(skill(&rejected)["audit"][1]["action"], "rejected");
    let rejected_again = engine.govern(MemoryGovernRequest::RejectSkill { id: "skill_2".into(), reason: None, expected_rev: Some(2) }, ctx(&owner, "reject-again"), rt("2026-12-23T10:00:11.000Z", &[])).await.unwrap();
    assert_eq!(skill(&rejected_again)["revision"], 2);
    let illegal_confirm = engine.govern(MemoryGovernRequest::ConfirmSkill { id: "skill_2".into(), reason: None, approve_model_invocation: None, expected_rev: None }, ctx(&owner, "confirm-rejected"), rt("2026-12-23T10:00:12.000Z", &[])).await.unwrap_err();
    assert_eq!(illegal_confirm.code, DomainErrorCode::MemoryInvalidTransition);

    // Updating an active skill publishes a new version; model invocation toggle and rollback each append immutable versions.
    let updated = engine.govern(MemoryGovernRequest::UpdateSkill { id: "skill_1".into(), description: Some("Updated description".into()), content: Some("Updated content".into()), reason: Some("clarify steps".into()), expected_rev: Some(2) }, ctx(&owner, "update"), rt("2026-12-23T10:00:13.000Z", &[])).await.unwrap();
    let v2 = skill(&updated);
    assert_eq!(v2["version"], 2);
    assert_eq!(v2["revision"], 3);
    assert_eq!(v2["description"], "Updated description");
    assert_eq!(v2["versionHistory"].as_array().unwrap().len(), 2);
    assert_eq!(updated.data.as_ref().unwrap()["publication"]["action"], "upsert");
    assert_eq!(updated.data.as_ref().unwrap()["publication"]["publication"]["version"], "2");

    let toggled = engine.govern(MemoryGovernRequest::SetSkillModelInvocable { id: "skill_1".into(), allowed: false, reason: Some("disable model use".into()), expected_rev: Some(3) }, ctx(&owner, "toggle"), rt("2026-12-23T10:00:14.000Z", &[])).await.unwrap();
    let v3 = skill(&toggled);
    assert_eq!(toggled.data.as_ref().unwrap()["publication"]["publication"]["modelInvocable"], false);
    assert_eq!(toggled.data.as_ref().unwrap()["publication"]["publication"]["disableModelInvocation"], true);
    assert_eq!(v3["version"], 3);
    assert_eq!(v3["revision"], 4);
    assert_eq!(v3["modelInvocable"], false);
    assert_eq!(v3["audit"].as_array().unwrap().last().unwrap()["action"], "model_invocation_revoked");
    let rollback_current = engine.govern(MemoryGovernRequest::RollbackSkill { id: "skill_1".into(), version: 3, reason: None, expected_rev: None }, ctx(&owner, "rollback-current"), rt("2026-12-23T10:00:15.000Z", &[])).await.unwrap_err();
    assert_eq!(rollback_current.code, DomainErrorCode::MemoryInvalidTransition);
    let rollback = engine.govern(MemoryGovernRequest::RollbackSkill { id: "skill_1".into(), version: 1, reason: Some("return to first procedure".into()), expected_rev: Some(4) }, ctx(&owner, "rollback"), rt("2026-12-23T10:00:15.000Z", &[])).await.unwrap();
    let v4 = skill(&rollback);
    assert_eq!(rollback.data.as_ref().unwrap()["publication"]["publication"]["modelInvocable"], true, "rollback restores the v1 approved gate in the outbox payload");
    assert_eq!(v4["version"], 4);
    assert_eq!(v4["revision"], 5);
    assert_eq!(v4["description"], active["description"]);
    assert_eq!(v4["content"], active["content"]);
    assert_eq!(v4["modelInvocable"], true);
    assert_eq!(v4["audit"].as_array().unwrap().last().unwrap()["action"], "rolled_back");
    assert_eq!(v4["versionHistory"].as_array().unwrap().len(), 4);

    let retracted = engine.govern(MemoryGovernRequest::RetractSkill { id: "skill_1".into(), reason: Some("obsolete".into()), expected_rev: Some(5) }, ctx(&owner, "retract"), rt("2026-12-23T10:00:16.000Z", &[])).await.unwrap();
    let ended = skill(&retracted);
    assert_eq!(ended["status"], "retracted");
    assert_eq!(ended["revision"], 6);
    assert_eq!(ended["lifecycle"], "revoked");
    assert_eq!(ended["trustTier"], "draft");
    assert_eq!(ended["modelInvocable"], false);
    let withdraw = retracted.data.as_ref().unwrap()["publication"].clone();
    assert_eq!(withdraw["action"], "withdraw");
    assert_eq!(withdraw["status"], "pending");
    assert_eq!(withdraw["publication"]["skillName"], ended["name"]);
    let published_wrong = engine.govern(MemoryGovernRequest::AcknowledgeSkillOutbox { outbox_id: withdraw["outboxId"].as_str().unwrap().into(), status: "published".into(), receipt: None }, ctx(&owner, "ack-withdraw-wrong"), rt("2026-12-23T10:00:17.000Z", &[])).await.unwrap_err();
    assert_eq!(published_wrong.code, DomainErrorCode::MemoryInvalidTransition);
    let withdrawn = engine.govern(MemoryGovernRequest::AcknowledgeSkillOutbox { outbox_id: withdraw["outboxId"].as_str().unwrap().into(), status: "withdrawn".into(), receipt: Some(serde_json::json!({"removed":true})) }, ctx(&owner, "ack-withdraw"), rt("2026-12-23T10:00:18.000Z", &[])).await.unwrap();
    assert_eq!(withdrawn.data.as_ref().unwrap()["publication"]["status"], "withdrawn");
    let retracted_again = engine.govern(MemoryGovernRequest::RetractSkill { id: "skill_1".into(), reason: None, expected_rev: Some(6) }, ctx(&owner, "retract-again"), rt("2026-12-23T10:00:19.000Z", &[])).await.unwrap();
    assert_eq!(skill(&retracted_again)["revision"], 6);
    let pending = engine.govern(MemoryGovernRequest::ListSkillOutbox { status: Some("pending".into()), limit: None }, ctx(&owner, "pending-end"), rt("2026-12-23T10:00:19.000Z", &[])).await.unwrap();
    assert_eq!(items(&pending).len(), 3, "newer upserts from update/toggle/rollback remain pending; the acknowledged withdraw is terminal");
    let illegal_update = engine.govern(MemoryGovernRequest::UpdateSkill { id: "skill_1".into(), description: Some("cannot edit".into()), content: None, reason: None, expected_rev: Some(6) }, ctx(&owner, "update-retracted"), rt("2026-12-23T10:00:20.000Z", &[])).await.unwrap_err();
    assert_eq!(illegal_update.code, DomainErrorCode::MemoryInvalidTransition);

    engine.close().await.unwrap();
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn publication_payload_without_approval_keeps_model_invocation_disabled() {
    let dir = tmp("model-gate");
    let engine = MemoryEngine::open(dir.join("memory.sqlite"), OpenOptions::default()).await.unwrap();
    let owner = actor(vec![ScopeRef { kind: ScopeKind::User, id: "owner".into() }, project_scope(), ScopeRef { kind: ScopeKind::Task, id: "task-alpha".into() }]);
    engine.govern(MemoryGovernRequest::RecordTaskExperience { input: experience("completed") }, ctx(&owner, "record"), rt("2026-12-23T10:00:01.000Z", &["texp_1"])).await.unwrap();
    let drafted = engine.govern(MemoryGovernRequest::DraftSkill { task_experience_id: "texp_1".into(), name: None, description: None, content: None, scope: None }, ctx(&owner, "draft"), rt("2026-12-23T10:00:02.000Z", &["skill_1"])).await.unwrap();
    assert_eq!(skill(&drafted)["modelInvocable"], false);
    // Confirm with an explicit false: active, but the outbox payload must still say model invocation is disabled.
    let withheld = engine.govern(MemoryGovernRequest::ConfirmSkill { id: "skill_1".into(), reason: None, approve_model_invocation: Some(false), expected_rev: None }, ctx(&owner, "confirm-false"), rt("2026-12-23T10:00:03.000Z", &[])).await.unwrap();
    assert_eq!(skill(&withheld)["status"], "active");
    assert_eq!(skill(&withheld)["modelInvocable"], false);
    assert_eq!(withheld.data.as_ref().unwrap()["publication"]["publication"]["modelInvocable"], false);
    assert_eq!(withheld.data.as_ref().unwrap()["publication"]["publication"]["disableModelInvocation"], true);
    // Omitting the approval (None) is not approval either.
    engine.govern(MemoryGovernRequest::DraftSkill { task_experience_id: "texp_1".into(), name: Some("second-playbook".into()), description: None, content: None, scope: None }, ctx(&owner, "draft-2"), rt("2026-12-23T10:00:04.000Z", &["skill_2"])).await.unwrap();
    let unapproved = engine.govern(MemoryGovernRequest::ConfirmSkill { id: "skill_2".into(), reason: None, approve_model_invocation: None, expected_rev: None }, ctx(&owner, "confirm-none"), rt("2026-12-23T10:00:05.000Z", &[])).await.unwrap();
    assert_eq!(skill(&unapproved)["modelInvocable"], false);
    assert_eq!(unapproved.data.as_ref().unwrap()["publication"]["publication"]["modelInvocable"], false);
    engine.close().await.unwrap();
    std::fs::remove_dir_all(&dir).ok();
}
