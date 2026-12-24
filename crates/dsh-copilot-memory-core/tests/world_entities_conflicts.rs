use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};
use dsh_copilot_contracts::core::{Actor, CallCtx, CallPurpose, Principal, PrincipalKind, ScopeKind, ScopeRef};
use dsh_copilot_contracts::error::DomainErrorCode;
use dsh_copilot_contracts::memory_world::*;
use dsh_copilot_memory_core::{CallRuntime, MemoryEngine, OpenOptions};

const T0: &str = "2026-03-01T00:00:00.000Z";

fn tmp(label: &str) -> PathBuf {
    let nonce = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
    let dir = std::env::temp_dir().join(format!("dsh-memory-world-{label}-{}-{nonce}", std::process::id()));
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

fn foreign_actor() -> Actor {
    Actor {
        principal: Principal { id: "other".into(), kind: PrincipalKind::User },
        scopes: vec![ScopeRef { kind: ScopeKind::Project, id: "proj-beta".into() }],
        is_subagent: false, agent_id: None, cwd: None, roles: vec!["user".into()],
    }
}

fn dual_actor() -> Actor {
    let mut base = actor();
    base.scopes.push(ScopeRef { kind: ScopeKind::Project, id: "proj-beta".into() });
    base
}

fn ctx_for(actor: &Actor) -> CallCtx {
    CallCtx { actor: actor.clone(), purpose: CallPurpose::Tool, request_id: "req".into(), deadline: None, signal: None }
}
fn ctx() -> CallCtx { ctx_for(&actor()) }
fn rt(now: &str, ids: &[&str]) -> CallRuntime {
    CallRuntime { now: Some(now.into()), ids: Some(ids.iter().map(|id| id.to_string()).collect()), ..Default::default() }
}
fn scope() -> ScopeRef { ScopeRef { kind: ScopeKind::Project, id: "proj-alpha".into() } }
fn other_scope() -> ScopeRef { ScopeRef { kind: ScopeKind::Project, id: "proj-beta".into() } }

async fn open(label: &str) -> (PathBuf, MemoryEngine) {
    let dir = tmp(label);
    let engine = MemoryEngine::open(dir.join("memory.sqlite"), OpenOptions { busy_timeout_ms: Some(500), readers: Some(2), ..Default::default() }).await.unwrap();
    (dir, engine)
}

fn rule_input(content: &str) -> WorldRuleInput {
    WorldRuleInput {
        scope: Some(scope()), task_id: None, rule_kind: Some(WorldRuleKind::Procedural),
        content: content.into(), condition: None, trigger: None, action: None, expected_effect: None,
        validation: Some("unit-tests".into()), confidence: Some(0.6), valid_from: None, valid_to: None,
        expires_at: None, evidence_refs: vec!["ev_rule_1".into()], verification_run_ids: vec![],
        reason: None, status: None,
    }
}

fn prediction_input(statement: &str, p: f64, deadline: &str, key: &str) -> WorldPredictionInput {
    WorldPredictionInput {
        scope: Some(scope()), task_id: Some("task-a".into()), session_id: None,
        mode: Some(WorldPredictionMode::Prediction), statement: statement.into(),
        raw_probability: p, calibrated_probability: Some(p), resolution_rule: "unit tests pass".into(),
        resolver: "verification".into(), resolver_ref: None, deadline: deadline.into(), validation: None,
        question_key: Some(key.into()), question_version: Some("v1".into()), model_version: Some("m1".into()),
        rule_refs: vec![], hypothesis_refs: vec![], state_refs: vec![], evidence_refs: vec![],
        independence_key: None, calibration_split: None,
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn world_rules_lifecycle_revisions_and_scope_isolation() {
    let (dir, engine) = open("rules").await;
    let first = engine.world(MemoryWorldRequest::CreateRule { input: rule_input("Run the memory suite before merge") }, ctx(), rt(T0, &["wrule_1"])).await.unwrap().rule.unwrap();
    assert_eq!(first.id, "wrule_1");
    assert_eq!(first.logical_id, "wrule_1");
    assert_eq!(first.revision, 1);
    assert_eq!(first.status, WorldRuleStatus::Hypothesis);
    assert_eq!(first.rule_kind, WorldRuleKind::Procedural);
    assert_eq!(first.record_kind, "rule");
    assert_eq!(first.authority_class, "world_rule");
    assert_eq!(first.scope, scope());
    assert_eq!(first.valid_from.as_deref(), Some(T0));
    assert_eq!(first.valid_to, None);
    assert_eq!(first.confidence, Some(0.6));
    assert_eq!(first.evidence_refs, vec!["ev_rule_1"]);
    assert!(first.verification_run_ids.is_empty());

    let listed = engine.world(MemoryWorldRequest::ListRules { filter: Default::default() }, ctx(), rt(T0, &[])).await.unwrap().rules.unwrap();
    assert_eq!(listed.iter().map(|rule| rule.id.as_str()).collect::<Vec<_>>(), vec!["wrule_1"]);
    let hidden = engine.world(MemoryWorldRequest::ListRules { filter: Default::default() }, ctx_for(&foreign_actor()), rt(T0, &[])).await.unwrap().rules.unwrap();
    assert!(hidden.is_empty(), "rules are scope isolated");
    let denied = engine.world(MemoryWorldRequest::GetRule { id: "wrule_1".into() }, ctx_for(&foreign_actor()), rt(T0, &[])).await.unwrap_err();
    assert_eq!(denied.code, DomainErrorCode::MemoryNotFound);

    let submitted = engine.world(MemoryWorldRequest::SubmitRule { id: "wrule_1".into() }, ctx(), rt("2026-03-01T00:00:01.000Z", &[])).await.unwrap().rule.unwrap();
    assert_eq!(submitted.status, WorldRuleStatus::Candidate);
    let premature = engine.world(MemoryWorldRequest::ActivateRule { id: "wrule_1".into() }, ctx(), rt("2026-03-01T00:00:01.000Z", &[])).await.unwrap_err();
    assert_eq!(premature.code, DomainErrorCode::MemoryInvalidTransition);
    let refuted = engine.world(MemoryWorldRequest::VerifyRule { id: "wrule_1".into(), input: WorldRuleVerificationInput { passed: false, verification_run_ids: vec!["vr_fail".into()], evidence_refs: vec![], confidence: None, reason: Some("suite failed".into()) } }, ctx(), rt("2026-03-01T00:00:02.000Z", &[])).await.unwrap().rule.unwrap();
    assert_eq!(refuted.status, WorldRuleStatus::Refuted);
    assert_eq!(refuted.verification_run_ids, vec!["vr_fail"]);
    assert!(refuted.valid_to.is_some(), "refuting closes the validity window");
    assert_eq!(engine.world(MemoryWorldRequest::ActivateRule { id: "wrule_1".into() }, ctx(), rt("2026-03-01T00:00:02.000Z", &[])).await.unwrap_err().code, DomainErrorCode::MemoryInvalidTransition);

    engine.world(MemoryWorldRequest::CreateRule { input: rule_input("Run only the typecheck before a PR") }, ctx(), rt("2026-03-01T00:00:03.000Z", &["wrule_2"])).await.unwrap();
    engine.world(MemoryWorldRequest::SubmitRule { id: "wrule_2".into() }, ctx(), rt("2026-03-01T00:00:04.000Z", &[])).await.unwrap();
    let verified = engine.world(MemoryWorldRequest::VerifyRule { id: "wrule_2".into(), input: WorldRuleVerificationInput { passed: true, verification_run_ids: vec!["vr_pass".into()], evidence_refs: vec![], confidence: Some(0.7), reason: None } }, ctx(), rt("2026-03-01T00:00:05.000Z", &[])).await.unwrap().rule.unwrap();
    assert_eq!(verified.status, WorldRuleStatus::Verified);
    assert_eq!(verified.confidence, Some(0.7));
    assert_eq!(verified.verification_run_ids, vec!["vr_pass"]);
    let active = engine.world(MemoryWorldRequest::ActivateRule { id: "wrule_2".into() }, ctx(), rt("2026-03-01T00:00:06.000Z", &[])).await.unwrap().rule.unwrap();
    assert_eq!(active.status, WorldRuleStatus::Active);
    assert_eq!(active.valid_to, None);

    let revised = engine.world(MemoryWorldRequest::ReviseRule { id: "wrule_2".into(), input: WorldRuleRevisionInput { content: Some("Run typecheck and full tests before a PR".into()), reason: Some("tighten validation".into()), ..Default::default() } }, ctx(), rt("2026-03-01T00:00:07.000Z", &["wrule_3"])).await.unwrap().rule.unwrap();
    assert_ne!(revised.id, "wrule_2");
    assert_eq!(revised.logical_id, "wrule_2");
    assert_eq!(revised.revision, 2);
    assert_eq!(revised.supersedes_id.as_deref(), Some("wrule_2"));
    assert_eq!(revised.status, WorldRuleStatus::Candidate);
    assert!(revised.verification_run_ids.is_empty(), "a revision needs fresh verification");
    assert_eq!(revised.reason.as_deref(), Some("tighten validation"));
    let old = engine.world(MemoryWorldRequest::GetRule { id: "wrule_2".into() }, ctx(), rt("2026-03-01T00:00:07.000Z", &[])).await.unwrap().rule.unwrap();
    assert_eq!(old.status, WorldRuleStatus::Superseded);
    assert_eq!(old.superseded_by_id.as_deref(), Some("wrule_3"));
    assert!(old.valid_to.is_some());
    let latest = engine.world(MemoryWorldRequest::ListRules { filter: Default::default() }, ctx(), rt("2026-03-01T00:00:07.000Z", &[])).await.unwrap().rules.unwrap();
    assert_eq!(latest.iter().map(|rule| rule.id.as_str()).collect::<Vec<_>>(), vec!["wrule_3", "wrule_1"]);
    let history = engine.world(MemoryWorldRequest::ListRules { filter: WorldRuleListFilter { include_history: true, ..Default::default() } }, ctx(), rt("2026-03-01T00:00:07.000Z", &[])).await.unwrap().rules.unwrap();
    assert_eq!(history.len(), 3);
    assert_eq!(engine.world(MemoryWorldRequest::ActivateRule { id: "wrule_3".into() }, ctx(), rt("2026-03-01T00:00:07.000Z", &[])).await.unwrap_err().code, DomainErrorCode::MemoryInvalidTransition);
    engine.world(MemoryWorldRequest::VerifyRule { id: "wrule_3".into(), input: WorldRuleVerificationInput { passed: true, verification_run_ids: vec!["vr_pass_2".into()], evidence_refs: vec![], confidence: None, reason: None } }, ctx(), rt("2026-03-01T00:00:08.000Z", &[])).await.unwrap();
    engine.world(MemoryWorldRequest::ActivateRule { id: "wrule_3".into() }, ctx(), rt("2026-03-01T00:00:09.000Z", &[])).await.unwrap();
    let retired = engine.world(MemoryWorldRequest::RetireRule { id: "wrule_3".into(), input: WorldRuleTransitionInput { reason: Some("no longer applicable".into()), evidence_refs: vec![] } }, ctx(), rt("2026-03-01T00:01:09.000Z", &[])).await.unwrap().rule.unwrap();
    assert_eq!(retired.status, WorldRuleStatus::Retired);
    assert!(retired.valid_to.is_some());
    let refused = engine.world(MemoryWorldRequest::ReviseRule { id: "wrule_3".into(), input: WorldRuleRevisionInput { content: Some("x".into()), ..Default::default() } }, ctx(), rt("2026-03-01T00:01:09.000Z", &[])).await.unwrap_err();
    assert_eq!(refused.code, DomainErrorCode::MemoryInvalidTransition);
    let never_valid = engine.world(MemoryWorldRequest::CreateRule { input: WorldRuleInput { validation: None, content: "no validation".into(), ..rule_input("ignored") } }, ctx(), rt("2026-03-01T00:01:10.000Z", &["wrule_4"])).await.unwrap().rule.unwrap();
    engine.world(MemoryWorldRequest::SubmitRule { id: never_valid.id.clone() }, ctx(), rt("2026-03-01T00:01:10.000Z", &[])).await.unwrap();
    let refused_verify = engine.world(MemoryWorldRequest::VerifyRule { id: never_valid.id.clone(), input: WorldRuleVerificationInput { passed: true, verification_run_ids: vec!["vr_x".into()], evidence_refs: vec![], confidence: None, reason: None } }, ctx(), rt("2026-03-01T00:01:10.000Z", &[])).await.unwrap_err();
    assert_eq!(refused_verify.code, DomainErrorCode::MemoryInvalidInput);
    engine.close().await.unwrap();
    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn world_predictions_calibration_gating_invalidation_and_expiry() {
    let (dir, engine) = open("predictions").await;
    // Four settled predictions over two tasks, each bucket calibrated (p=0.9 true, p=0.1 false).
    for (index, (task, p, observed)) in [("task-a", 0.9, true), ("task-a", 0.9, true), ("task-b", 0.1, false), ("task-b", 0.1, false)].into_iter().enumerate() {
        let mut input = prediction_input(&format!("Widget deploy prediction {index}"), p, "2026-03-10T00:00:00.000Z", "deploy_ok");
        input.task_id = Some(task.into());
        let id = format!("pred_{index}");
        let registered = engine.world(MemoryWorldRequest::RegisterPrediction { input }, ctx(), rt(T0, &[&id])).await.unwrap().prediction.unwrap();
        assert_eq!(registered.status, WorldPredictionStatus::Open);
        assert!(!registered.active && !registered.is_fact && !registered.is_instruction);
        let settled = engine.world(MemoryWorldRequest::SettlePrediction { id: id.clone(), input: WorldPredictionSettlement { observed_true: observed, observed_at: None, outcome_ref: None, verification_run_id: None, intervention_contaminated: None, contaminated_reason: None, via: None } }, ctx(), rt("2026-03-01T00:00:01.000Z", &[])).await.unwrap().prediction.unwrap();
        assert_eq!(settled.status, if observed { WorldPredictionStatus::ObservedTrue } else { WorldPredictionStatus::ObservedFalse });
        assert_eq!(settled.observed_true, Some(observed));
        let expected_brier = (p - if observed { 1.0 } else { 0.0 }).powi(2);
        assert!((settled.brier.unwrap() - expected_brier).abs() < 1e-12);
        assert!((settled.raw_brier.unwrap() - expected_brier).abs() < 1e-12);
        assert!(!settled.active && !settled.is_fact, "even a settled true prediction is never an active fact");
        assert_eq!(settled.settled_at.as_deref(), Some("2026-03-01T00:00:01.000Z"));
        let again = engine.world(MemoryWorldRequest::SettlePrediction { id: id.clone(), input: WorldPredictionSettlement { observed_true: !observed, observed_at: None, outcome_ref: None, verification_run_id: None, intervention_contaminated: None, contaminated_reason: None, via: None } }, ctx(), rt("2026-03-01T00:00:02.000Z", &[])).await.unwrap_err();
        assert_eq!(again.code, DomainErrorCode::MemoryInvalidTransition, "settlement is terminal");
    }
    let calibrated = engine.world(MemoryWorldRequest::GetCalibration { filter: WorldCalibrationFilter { question_key: Some("deploy_ok".into()), ..Default::default() } }, ctx(), rt("2026-03-01T00:00:03.000Z", &[])).await.unwrap().calibration_state.unwrap();
    assert_eq!(calibrated.n, 4);
    assert_eq!(calibrated.n_tasks, 2);
    assert_eq!(calibrated.supported, 2);
    assert_eq!(calibrated.refuted, 2);
    assert!((calibrated.brier.unwrap() - 0.01).abs() < 1e-12, "brier {}", calibrated.brier.unwrap());
    assert!((calibrated.ece.unwrap() - 0.1).abs() < 1e-12, "ece {}", calibrated.ece.unwrap());
    assert!(calibrated.brier_skill_score.unwrap() > 0.96 - 1e-9);
    assert!(calibrated.gate_eligible, "gate reason {}", calibrated.gate_reason);
    assert_eq!(calibrated.gate_reason, "calibrated");
    assert_eq!(calibrated.status, "calibrated");
    assert!(calibrated.ci.is_none(), "cluster bootstrap CI is not implemented; null is explicit");
    assert_eq!(calibrated.reliability_bins.len(), 10);

    let open = engine.world(MemoryWorldRequest::RegisterPrediction { input: prediction_input("Widget deploy prediction open", 0.7, "2026-03-10T00:00:00.000Z", "deploy_ok") }, ctx(), rt("2026-03-01T00:00:04.000Z", &["pred_open"])).await.unwrap().prediction.unwrap();
    let selection = engine.world(MemoryWorldRequest::SelectInjectable { options: WorldPredictionSelectionOptions { query: Some("widget deploy prediction".into()), source: None, limit: None, session_id: None } }, ctx(), rt("2026-03-01T00:00:05.000Z", &[])).await.unwrap().selection.unwrap();
    assert_eq!(selection.predictions.iter().map(|p| p.id.as_str()).collect::<Vec<_>>(), vec![open.id.as_str()]);
    assert_eq!(selection.quota.quota, 3);
    assert_eq!(selection.candidates, 1);
    let irrelevant = engine.world(MemoryWorldRequest::SelectInjectable { options: WorldPredictionSelectionOptions { query: Some("unrelated term".into()), source: None, limit: None, session_id: None } }, ctx(), rt("2026-03-01T00:00:05.000Z", &[])).await.unwrap().selection.unwrap();
    assert!(irrelevant.predictions.is_empty());
    assert!(irrelevant.excluded.iter().any(|entry| entry.reason == "not-relevant"));

    // A new question version invalidates the older bucket before it can inject again.
    let next_version = prediction_input("Widget deploy prediction new version", 0.7, "2026-03-10T00:00:00.000Z", "deploy_ok");
    let mut next_version = next_version;
    next_version.question_version = Some("v2".into());
    engine.world(MemoryWorldRequest::RegisterPrediction { input: next_version }, ctx(), rt("2026-03-01T00:00:06.000Z", &["pred_v2"])).await.unwrap();
    let stale = engine.world(MemoryWorldRequest::GetCalibration { filter: WorldCalibrationFilter { question_key: Some("deploy_ok".into()), question_version: Some("v1".into()), ..Default::default() } }, ctx(), rt("2026-03-01T00:00:06.000Z", &[])).await.unwrap().calibration_state.unwrap();
    assert!(stale.invalidated, "old bucket is invalidated");
    assert_eq!(stale.invalidation_reason.as_deref(), Some("question-model-version-changed"));
    assert_eq!(stale.gate_reason, "calibration-invalidated");
    assert!(!stale.gate_eligible);
    let after_invalidation = engine.world(MemoryWorldRequest::SelectInjectable { options: WorldPredictionSelectionOptions { query: Some("widget deploy prediction".into()), source: None, limit: None, session_id: None } }, ctx(), rt("2026-03-01T00:00:07.000Z", &[])).await.unwrap().selection.unwrap();
    assert!(after_invalidation.predictions.is_empty(), "an invalidated bucket does not inject");
    let other = engine.world(MemoryWorldRequest::ListPredictions { filter: Default::default() }, ctx_for(&foreign_actor()), rt("2026-03-01T00:00:07.000Z", &[])).await.unwrap().predictions.unwrap();
    assert!(other.is_empty(), "predictions are scope isolated");

    // A contaminated outcome is counted but excluded from the clean calibration sample.
    let mut contam_inputs = Vec::new();
    for index in 0..5 { contam_inputs.push(format!("pc{index}")); }
    let mut contaminated_id = String::new();
    for (index, task) in ["t1", "t1", "t2", "t2", "t3"].into_iter().enumerate() {
        let mut input = prediction_input(&format!("Contaminated widget prediction {index}"), 0.5, "2026-03-10T00:00:00.000Z", "contam_q");
        input.task_id = Some(task.into());
        let id = contam_inputs[index].clone();
        engine.world(MemoryWorldRequest::RegisterPrediction { input }, ctx(), rt("2026-03-01T00:00:08.000Z", &[&id])).await.unwrap();
        if index == 4 {
            contaminated_id = id.clone();
            engine.world(MemoryWorldRequest::SettlePrediction { id: id.clone(), input: WorldPredictionSettlement { observed_true: true, observed_at: None, outcome_ref: None, verification_run_id: None, intervention_contaminated: Some(true), contaminated_reason: Some("outcome shaped by injected prediction".into()), via: None } }, ctx(), rt("2026-03-01T00:00:09.000Z", &[])).await.unwrap();
        } else {
            engine.world(MemoryWorldRequest::SettlePrediction { id: id.clone(), input: WorldPredictionSettlement { observed_true: index % 2 == 0, observed_at: None, outcome_ref: None, verification_run_id: None, intervention_contaminated: None, contaminated_reason: None, via: None } }, ctx(), rt("2026-03-01T00:00:09.000Z", &[])).await.unwrap();
        }
    }
    assert!(!contaminated_id.is_empty());
    let contam = engine.world(MemoryWorldRequest::GetCalibration { filter: WorldCalibrationFilter { question_key: Some("contam_q".into()), ..Default::default() } }, ctx(), rt("2026-03-01T00:00:10.000Z", &[])).await.unwrap().calibration_state.unwrap();
    assert_eq!(contam.contaminated_excluded, 1);
    assert_eq!(contam.n, 4, "the contaminated trial is excluded from the clean sample");

    // Expiry is a terminal state and is reported by process_predictions.
    let mut expired_input = prediction_input("Widget deploy prediction expiry", 0.5, "2026-03-01T00:00:12.000Z", "expiry_q");
    expired_input.independence_key = None;
    engine.world(MemoryWorldRequest::RegisterPrediction { input: expired_input }, ctx(), rt("2026-03-01T00:00:11.000Z", &["pred_exp"])).await.unwrap();
    let report = engine.world(MemoryWorldRequest::ProcessPredictions { options: WorldPredictionProcessOptions { limit: None, ..Default::default() } }, ctx(), rt("2026-03-01T00:00:13.000Z", &[])).await.unwrap().process.unwrap();
    assert!(report.settled.is_empty() && report.unscorable.is_empty());
    assert!(report.expired.iter().any(|prediction| prediction.id == "pred_exp" && prediction.status == WorldPredictionStatus::Expired && prediction.outcome == Some(WorldPredictionOutcome::Expired)));
    let expired_view = engine.world(MemoryWorldRequest::GetPrediction { id: "pred_exp".into() }, ctx(), rt("2026-03-01T00:00:13.000Z", &[])).await.unwrap().prediction.unwrap();
    assert_eq!(expired_view.status, WorldPredictionStatus::Expired);

    // memory_meta is a derived rebuildable view and signals are read-only proposals.
    let meta = engine.world(MemoryWorldRequest::RebuildMeta, ctx(), rt("2026-03-01T00:00:14.000Z", &[])).await.unwrap().meta.unwrap();
    assert!(meta.iter().any(|entry| entry.kind == "world_prediction" && entry.key.starts_with("deploy_ok@v1@m1")));
    assert!(meta.iter().any(|entry| entry.kind == "world_prediction" && entry.status == "invalidated"));
    let signals = engine.world(MemoryWorldRequest::ExperimentSignals { options: WorldExperimentSignalOptions { limit: Some(10) } }, ctx(), rt("2026-03-01T00:00:14.000Z", &[])).await.unwrap().signals.unwrap();
    assert!(signals.iter().all(|signal| signal.derived && signal.score >= 0.3));
    let card = engine.world(MemoryWorldRequest::StateCard { options: WorldStateCardOptions { limit: Some(4) } }, ctx(), rt("2026-03-01T00:00:14.000Z", &[])).await.unwrap().state_card.unwrap();
    assert!(card.unknown, "no pages exist yet");
    assert!(card.derived && !card.evidence);
    assert_eq!(card.unknowns, vec!["no_state_projection"]);
    engine.close().await.unwrap();
    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn entities_aliases_dedupe_merge_split_and_isolation() {
    let (dir, engine) = open("entities").await;
    let created = engine.world(MemoryWorldRequest::UpsertEntity { input: EntityUpsertInput { scope: Some(scope()), task_id: None, name: "Rust Core".into(), entity_type: Some("system".into()), language: Some("en".into()), aliases: vec!["Rust Memory Core".into()], evidence_id: Some("ev_1".into()) } }, ctx(), rt(T0, &["ent_1", "eal_1"])).await.unwrap().entity.unwrap();
    assert_eq!(created.id, "ent_1");
    assert_eq!(created.canonical_name, "Rust Core");
    assert_eq!(created.aliases, vec!["Rust Memory Core"]);
    assert_eq!(created.mention_count, 1);
    assert_eq!(created.evidence_ids, vec!["ev_1"]);
    let deduped = engine.world(MemoryWorldRequest::UpsertEntity { input: EntityUpsertInput { scope: Some(scope()), task_id: None, name: "  rust   core  ".into(), entity_type: None, language: None, aliases: vec![], evidence_id: Some("ev_2".into()) } }, ctx(), rt("2026-03-01T00:00:01.000Z", &[])).await.unwrap().entity.unwrap();
    assert_eq!(deduped.id, "ent_1", "case/width/whitespace-insensitive dedupe in one scope");
    assert_eq!(deduped.mention_count, 2);
    assert_eq!(deduped.evidence_ids, vec!["ev_1", "ev_2"]);
    let via_alias = engine.world(MemoryWorldRequest::UpsertEntity { input: EntityUpsertInput { scope: Some(scope()), task_id: None, name: "Rust Memory Core".into(), entity_type: None, language: None, aliases: vec![], evidence_id: None } }, ctx(), rt("2026-03-01T00:00:02.000Z", &[])).await.unwrap().entity.unwrap();
    assert_eq!(via_alias.id, "ent_1", "alias mention resolves to the owning entity");
    let found = engine.world(MemoryWorldRequest::ListEntities { filter: EntityListFilter { query: Some("rust".into()), ..Default::default() } }, ctx(), rt("2026-03-01T00:00:03.000Z", &[])).await.unwrap().entities.unwrap();
    assert_eq!(found.len(), 1);
    assert!(engine.world(MemoryWorldRequest::ListEntities { filter: Default::default() }, ctx_for(&foreign_actor()), rt("2026-03-01T00:00:03.000Z", &[])).await.unwrap().entities.unwrap().is_empty());

    let second = engine.world(MemoryWorldRequest::UpsertEntity { input: EntityUpsertInput { scope: Some(scope()), task_id: None, name: "Rust Memory".into(), entity_type: None, language: None, aliases: vec![], evidence_id: None } }, ctx(), rt("2026-03-01T00:00:04.000Z", &["ent_2"])).await.unwrap().entity.unwrap();
    assert_eq!(second.id, "ent_2");
    let foreign = engine.world(MemoryWorldRequest::UpsertEntity { input: EntityUpsertInput { scope: Some(other_scope()), task_id: None, name: "Rust Core".into(), entity_type: None, language: None, aliases: vec![], evidence_id: None } }, ctx_for(&foreign_actor()), rt("2026-03-01T00:00:04.000Z", &["ent_other"])).await.unwrap().entity.unwrap();
    assert_ne!(foreign.id, "ent_1", "same name in another scope is a different entity");
    let cross_scope = engine.world(MemoryWorldRequest::MergeEntities { input: EntityMergeInput { target_id: "ent_1".into(), source_id: "ent_other".into(), reason: None } }, ctx_for(&dual_actor()), rt("2026-03-01T00:00:05.000Z", &["emg_unused"])).await.unwrap_err();
    assert_eq!(cross_scope.code, DomainErrorCode::MemoryScopeInvalid);

    let merged = engine.world(MemoryWorldRequest::MergeEntities { input: EntityMergeInput { target_id: "ent_1".into(), source_id: "ent_2".into(), reason: Some("same system".into()) } }, ctx(), rt("2026-03-01T00:00:06.000Z", &["emg_1"])).await.unwrap().merge.unwrap();
    assert_eq!(merged.action, "merge");
    assert!(merged.changed);
    assert_eq!(merged.audit_id, "emg_1");
    assert_eq!(merged.entity.id, "ent_1");
    assert_eq!(merged.source.merged_into_entity_id.as_deref(), Some("ent_1"));
    assert_eq!(merged.source.merged_at.as_deref(), Some("2026-03-01T00:00:06.000Z"));
    let without_merged = engine.world(MemoryWorldRequest::ListEntities { filter: EntityListFilter { include_merged: Some(false), ..Default::default() } }, ctx(), rt("2026-03-01T00:00:06.000Z", &[])).await.unwrap().entities.unwrap();
    assert_eq!(without_merged.iter().map(|entity| entity.id.as_str()).collect::<Vec<_>>(), vec!["ent_1"]);
    let all = engine.world(MemoryWorldRequest::ListEntities { filter: Default::default() }, ctx(), rt("2026-03-01T00:00:06.000Z", &[])).await.unwrap().entities.unwrap();
    assert_eq!(all.len(), 2, "merged entities stay auditable by default");
    let noop = engine.world(MemoryWorldRequest::MergeEntities { input: EntityMergeInput { target_id: "ent_1".into(), source_id: "ent_2".into(), reason: None } }, ctx(), rt("2026-03-01T00:00:07.000Z", &["emg_2"])).await.unwrap().merge.unwrap();
    assert!(!noop.changed);
    let cycle = engine.world(MemoryWorldRequest::MergeEntities { input: EntityMergeInput { target_id: "ent_2".into(), source_id: "ent_1".into(), reason: None } }, ctx(), rt("2026-03-01T00:00:07.000Z", &[])).await.unwrap_err();
    assert_eq!(cycle.code, DomainErrorCode::MemoryInvalidInput);
    let split = engine.world(MemoryWorldRequest::SplitEntity { entity_id: "ent_2".into(), reason: Some("undo merge".into()) }, ctx(), rt("2026-03-01T00:00:08.000Z", &["emg_3"])).await.unwrap().merge.unwrap();
    assert_eq!(split.action, "split");
    assert!(split.changed);
    assert_eq!(split.entity.merged_into_entity_id, None);
    assert_eq!(split.entity.id, "ent_2");
    let restored = engine.world(MemoryWorldRequest::GetEntity { reference: "Rust Memory".into() }, ctx(), rt("2026-03-01T00:00:08.000Z", &[])).await.unwrap().entity.unwrap();
    assert_eq!(restored.id, "ent_2");
    let links = engine.world(MemoryWorldRequest::ListEntityLinks { filter: Default::default() }, ctx(), rt("2026-03-01T00:00:08.000Z", &[])).await.unwrap().links.unwrap();
    assert!(links.is_empty());
    engine.close().await.unwrap();
    let _ = std::fs::remove_dir_all(dir);
}

fn claim(reference: &str, authority: &str) -> ConflictClaimInput {
    ConflictClaimInput { r#ref: reference.into(), claim: format!("claim {reference}"), authority_class: Some(authority.into()), ..Default::default() }
}

fn adjudication(kind: ConflictType, left: ConflictClaimInput, right: ConflictClaimInput) -> ConflictAdjudicationInput {
    ConflictAdjudicationInput { r#type: kind, scope: scope(), task_id: None, claims: vec![left, right], relation: None, evidence_refs: vec![], experiment_ref: None, create_experiment: None, allowed_command_id: None, discriminating_test: None, expected_if_true: None, expected_if_false: None, budget: None, apply: None }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn conflicts_per_type_table_persistence_and_world_experiments() {
    let (dir, engine) = open("conflicts").await;
    let winner = engine.world(MemoryWorldRequest::AdjudicateConflict { input: adjudication(ConflictType::Normative, claim("a", "host_policy"), claim("b", "user_directive")) }, ctx(), rt(T0, &["conf_1"])).await.unwrap().conflict.unwrap();
    assert_eq!(winner.adjudication.outcome, ConflictOutcome::Winner);
    assert_eq!(winner.adjudication.resolution.rule, "normative_authority_table");
    assert_eq!(winner.adjudication.resolution.winner_ref.as_deref(), Some("a"));
    assert_eq!(winner.adjudication.resolution.loser_ref.as_deref(), Some("b"));
    assert_eq!(winner.adjudication.resolution.retained_refs, vec!["a"]);
    assert!(!winner.adjudication.resolution.blocks_high_impact);
    assert_eq!(winner.adjudication.relation, ConflictRelation::Supersedes);
    assert_eq!(winner.conflict_case.policy_version, "memory-conflict-policy/v1");
    assert_eq!(winner.conflict_case.created_by, "policy_engine");
    assert!(winner.decisions.is_empty(), "governance transitions are not applied in this follow-up");
    assert!(winner.experiment.is_none());

    // Model inference never overrides an explicit norm.
    let explicit = engine.world(MemoryWorldRequest::AdjudicateConflict { input: adjudication(ConflictType::Normative, claim("a", "model_inference"), claim("b", "user_preference")) }, ctx(), rt(T0, &["conf_2"])).await.unwrap().conflict.unwrap();
    assert_eq!(explicit.adjudication.outcome, ConflictOutcome::Winner);
    assert_eq!(explicit.adjudication.resolution.winner_ref.as_deref(), Some("b"));
    assert_eq!(explicit.adjudication.resolution.rule, "normative_model_inference_never_overrides_explicit_norm");

    // Parallel equal-authority preferences stay conflicted.
    let tie = engine.world(MemoryWorldRequest::AdjudicateConflict { input: adjudication(ConflictType::Normative, claim("a", "user_preference"), claim("b", "user_preference")) }, ctx(), rt(T0, &["conf_3"])).await.unwrap().conflict.unwrap();
    assert_eq!(tie.adjudication.outcome, ConflictOutcome::Tie);
    assert_eq!(tie.adjudication.resolution.rule, "normative_parallel_preference_tie_retain_both");
    assert_eq!(tie.adjudication.resolution.retained_refs, vec!["a", "b"]);
    assert!(tie.adjudication.resolution.blocks_high_impact);

    // Factual: covering primary evidence beats a user world statement; equal weak evidence disputes.
    let mut fact_left = claim("a", "user_world_statement");
    fact_left.covering_primary = Some(true);
    fact_left.coverage = Some(1.0);
    fact_left.evidence_refs = vec!["ev_primary".into()];
    let fact_right = claim("b", "user_world_statement");
    let fact = engine.world(MemoryWorldRequest::AdjudicateConflict { input: adjudication(ConflictType::Factual, fact_left, fact_right) }, ctx(), rt(T0, &["conf_4"])).await.unwrap().conflict.unwrap();
    assert_eq!(fact.adjudication.outcome, ConflictOutcome::Winner);
    assert_eq!(fact.adjudication.resolution.winner_ref.as_deref(), Some("a"));
    let disputed = engine.world(MemoryWorldRequest::AdjudicateConflict { input: adjudication(ConflictType::Factual, claim("a", "model_inference"), claim("b", "model_inference")) }, ctx(), rt(T0, &["conf_5"])).await.unwrap().conflict.unwrap();
    assert_eq!(disputed.adjudication.outcome, ConflictOutcome::Disputed);
    assert!(disputed.adjudication.resolution.blocks_high_impact);
    assert_eq!(disputed.adjudication.resolution.rule, "factual_unresolved_disputed_provisional_coexist");

    // Procedural: verification + applicable conditions beats provisional; untrusted observations are excluded.
    let mut verified = claim("a", "project_rule");
    verified.verified = Some(true);
    verified.conditions = vec!["tests pass".into()];
    let provisional = claim("b", "provisional_hint");
    let procedural = engine.world(MemoryWorldRequest::AdjudicateConflict { input: adjudication(ConflictType::Procedural, verified.clone(), provisional.clone()) }, ctx(), rt(T0, &["conf_6"])).await.unwrap().conflict.unwrap();
    assert_eq!(procedural.adjudication.outcome, ConflictOutcome::Winner);
    assert_eq!(procedural.adjudication.resolution.winner_ref.as_deref(), Some("a"));
    let mut untrusted = claim("u", "untrusted_observation");
    untrusted.trusted = Some(false);
    let procedural2 = engine.world(MemoryWorldRequest::AdjudicateConflict { input: adjudication(ConflictType::Procedural, untrusted, verified) }, ctx(), rt(T0, &["conf_7"])).await.unwrap().conflict.unwrap();
    assert_eq!(procedural2.adjudication.outcome, ConflictOutcome::Winner);
    assert_eq!(procedural2.adjudication.resolution.winner_ref.as_deref(), Some("a"));
    assert_eq!(procedural2.adjudication.resolution.rule, "procedural_untrusted_observation_excluded");
    let both_provisional = engine.world(MemoryWorldRequest::AdjudicateConflict { input: adjudication(ConflictType::Procedural, provisional.clone(), claim("c", "provisional_hint")) }, ctx(), rt(T0, &["conf_8"])).await.unwrap().conflict.unwrap();
    assert_eq!(both_provisional.adjudication.outcome, ConflictOutcome::Disputed);
    assert!(both_provisional.adjudication.resolution.model_invocable_blocked);

    // Temporal: a new valid observation closes the old open window; overlap stays disputed.
    let mut old = claim("old", "user_directive");
    old.valid_from = Some("2026-01-01T00:00:00.000Z".into());
    old.asserted_at = Some("2026-01-01T00:00:00.000Z".into());
    old.subject = Some("database".into());
    old.attribute = Some("engine".into());
    old.is_new = Some(false);
    let mut new = claim("new", "user_directive");
    new.valid_from = Some("2026-02-01T00:00:00.000Z".into());
    new.asserted_at = Some("2026-02-01T00:00:00.000Z".into());
    new.subject = Some("database".into());
    new.attribute = Some("engine".into());
    new.is_new = Some(true);
    let temporal = engine.world(MemoryWorldRequest::AdjudicateConflict { input: adjudication(ConflictType::Temporal, old.clone(), new.clone()) }, ctx(), rt(T0, &["conf_9"])).await.unwrap().conflict.unwrap();
    assert_eq!(temporal.adjudication.outcome, ConflictOutcome::Winner);
    assert_eq!(temporal.adjudication.resolution.winner_ref.as_deref(), Some("new"));
    let closed = temporal.adjudication.resolution.closed_valid_to.unwrap();
    assert_eq!(closed.r#ref, "old");
    assert_eq!(closed.from, None);
    assert_eq!(closed.to.as_deref(), Some("2026-02-01T00:00:00.000Z"));
    let mut overlap_new = new.clone();
    overlap_new.valid_from = Some("2025-12-01T00:00:00.000Z".into());
    overlap_new.asserted_at = Some("2026-02-01T00:00:00.000Z".into());
    let mut old_closed = old.clone();
    old_closed.valid_to = Some("2026-03-01T00:00:00.000Z".into());
    let overlap = engine.world(MemoryWorldRequest::AdjudicateConflict { input: adjudication(ConflictType::Temporal, old_closed, overlap_new) }, ctx(), rt(T0, &["conf_10"])).await.unwrap().conflict.unwrap();
    assert_eq!(overlap.adjudication.outcome, ConflictOutcome::Disputed);
    assert_eq!(overlap.adjudication.resolution.rule, "temporal_overlapping_windows_disputed");
    let mut unrelated_a = old.clone();
    unrelated_a.subject = Some("service\u{2d}x".into());
    unrelated_a.attribute = Some("port".into());
    let mut unrelated_b = new.clone();
    unrelated_b.subject = Some("service-y".into());
    unrelated_b.attribute = Some("port".into());
    unrelated_b.valid_to = None;
    let unrelated = engine.world(MemoryWorldRequest::AdjudicateConflict { input: adjudication(ConflictType::Temporal, unrelated_a, unrelated_b) }, ctx(), rt(T0, &["conf_11"])).await.unwrap().conflict.unwrap();
    assert_eq!(unrelated.adjudication.outcome, ConflictOutcome::NoConflict);

    // Value: only explicit user priority decides; ties retain both; no priority coexists.
    let mut high = claim("a", "user_preference");
    high.explicit_priority = Some(5.0);
    let mut low = claim("b", "user_preference");
    low.explicit_priority = Some(2.0);
    let value = engine.world(MemoryWorldRequest::AdjudicateConflict { input: adjudication(ConflictType::Value, high.clone(), low.clone()) }, ctx(), rt(T0, &["conf_12"])).await.unwrap().conflict.unwrap();
    assert_eq!(value.adjudication.outcome, ConflictOutcome::Winner);
    assert_eq!(value.adjudication.resolution.winner_ref.as_deref(), Some("a"));
    let mut high_b = high.clone();
    high_b.r#ref = "b".into();
    let value_tie = engine.world(MemoryWorldRequest::AdjudicateConflict { input: adjudication(ConflictType::Value, high.clone(), high_b) }, ctx(), rt(T0, &["conf_13"])).await.unwrap().conflict.unwrap();
    assert_eq!(value_tie.adjudication.outcome, ConflictOutcome::Tie);
    let value_coexist = engine.world(MemoryWorldRequest::AdjudicateConflict { input: adjudication(ConflictType::Value, claim("a", "user_preference"), claim("b", "user_preference")) }, ctx(), rt(T0, &["conf_14"])).await.unwrap().conflict.unwrap();
    assert_eq!(value_coexist.adjudication.outcome, ConflictOutcome::Coexist);

    // Unresolved conflicts with an allowed command create a world experiment record.
    let mut disputed_input = adjudication(ConflictType::Factual, claim("a", "model_inference"), claim("b", "model_inference"));
    disputed_input.allowed_command_id = Some("unit-tests".into());
    disputed_input.discriminating_test = Some("run unit tests".into());
    disputed_input.task_id = Some("task-x".into());
    let recorded = engine.world(MemoryWorldRequest::AdjudicateConflict { input: disputed_input }, ctx(), rt("2026-03-02T00:00:00.000Z", &["exp_1", "conf_15"])).await.unwrap().conflict.unwrap();
    assert_eq!(recorded.conflict_case.id, "conf_15");
    let experiment = recorded.experiment.clone().unwrap();
    assert_eq!(experiment.id, "exp_1");
    assert_eq!(experiment.status, "planned");
    assert_eq!(experiment.budget.max_runs, 1);
    assert_eq!(experiment.allowed_command_id, "unit-tests");
    assert_eq!(recorded.conflict_case.experiment_ref.as_deref(), Some("exp_1"));
    let listed_experiments = engine.world(MemoryWorldRequest::ListExperiments { filter: Default::default() }, ctx(), rt("2026-03-02T00:00:00.000Z", &[])).await.unwrap().experiments.unwrap();
    assert_eq!(listed_experiments.len(), 1);
    assert!(engine.world(MemoryWorldRequest::ListExperiments { filter: Default::default() }, ctx_for(&foreign_actor()), rt("2026-03-02T00:00:00.000Z", &[])).await.unwrap().experiments.unwrap().is_empty());
    assert_eq!(engine.world(MemoryWorldRequest::GetExperiment { id: "exp_1".into() }, ctx_for(&foreign_actor()), rt("2026-03-02T00:00:00.000Z", &[])).await.unwrap_err().code, DomainErrorCode::MemoryNotFound);

    let cases = engine.world(MemoryWorldRequest::ListConflicts { filter: Default::default() }, ctx(), rt("2026-03-02T00:00:00.000Z", &[])).await.unwrap().conflicts.unwrap();
    assert_eq!(cases.len(), 15);
    let one = engine.world(MemoryWorldRequest::GetConflict { id: "conf_15".into() }, ctx(), rt("2026-03-02T00:00:00.000Z", &[])).await.unwrap().conflicts.unwrap();
    assert_eq!(one[0].outcome, ConflictOutcome::Disputed);
    let policy = engine.world(MemoryWorldRequest::ConflictPolicyTable, ctx(), rt("2026-03-02T00:00:00.000Z", &[])).await.unwrap().conflict_policy.unwrap();
    assert_eq!(policy.types.len(), 5);
    assert!(policy.types.values().all(|entry| !entry.linear_score));
    let foreign_cases = engine.world(MemoryWorldRequest::ListConflicts { filter: Default::default() }, ctx_for(&foreign_actor()), rt("2026-03-02T00:00:00.000Z", &[])).await.unwrap().conflicts.unwrap();
    assert!(foreign_cases.is_empty(), "conflict cases are scope isolated");

    // Invalid shape: more than two claims is rejected without writing.
    let mut bad = adjudication(ConflictType::Value, claim("a", "user_preference"), claim("b", "user_preference"));
    bad.claims.push(claim("c", "user_preference"));
    let rejected = engine.world(MemoryWorldRequest::AdjudicateConflict { input: bad }, ctx(), rt("2026-03-02T00:00:00.000Z", &[])).await.unwrap_err();
    assert_eq!(rejected.code, DomainErrorCode::MemoryInvalidInput);
    let still = engine.world(MemoryWorldRequest::ListConflicts { filter: Default::default() }, ctx(), rt("2026-03-02T00:00:00.000Z", &[])).await.unwrap().conflicts.unwrap();
    assert_eq!(still.len(), 15, "failed validation wrote nothing");
    engine.close().await.unwrap();
    let _ = std::fs::remove_dir_all(dir);
}
