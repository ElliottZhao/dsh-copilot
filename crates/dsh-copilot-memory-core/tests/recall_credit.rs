//! Contract tests for recall receipts, memory use, attribution, credit settlement, posterior
//! math, counterfactual runs and the negative-credit skill cascade.
use dsh_copilot_contracts::core::{Actor, CallCtx, CallPurpose, Principal, PrincipalKind, ScopeKind, ScopeRef};
use dsh_copilot_contracts::error::DomainErrorCode;
use dsh_copilot_contracts::memory::*;
use dsh_copilot_contracts::memory_credit::*;
use dsh_copilot_memory_core::{CallRuntime, MemoryEngine, OpenOptions};
use serde_json::Value;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

const T0: &str = "2026-12-24T03:00:00.000Z";

fn tmp(label: &str) -> PathBuf {
    let nonce = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
    let dir = std::env::temp_dir().join(format!("dsh-memory-credit-{label}-{}-{nonce}", std::process::id()));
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
            ScopeRef { kind: ScopeKind::Task, id: "task-alpha".into() },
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

fn ctx_for(actor: &Actor) -> CallCtx {
    CallCtx { actor: actor.clone(), purpose: CallPurpose::Tool, request_id: "credit-test".into(), deadline: None, signal: None }
}
fn ctx() -> CallCtx { ctx_for(&actor()) }
fn rt(now: &str, ids: &[&str]) -> CallRuntime {
    CallRuntime { now: Some(now.into()), ids: Some(ids.iter().map(|id| id.to_string()).collect()), ..Default::default() }
}
fn project() -> ScopeRef { ScopeRef { kind: ScopeKind::Project, id: "proj-alpha".into() } }

async fn open(label: &str) -> (PathBuf, MemoryEngine) {
    let dir = tmp(label);
    let engine = MemoryEngine::open(dir.join("memory.sqlite"), OpenOptions { busy_timeout_ms: Some(500), readers: Some(2), ..Default::default() }).await.unwrap();
    (dir, engine)
}

async fn seed_memory(engine: &MemoryEngine, label: &str) -> String {
    let envelope = MemoryEnvelopeInput {
        source_kind: "session_log".into(),
        source_id: format!("session-alpha:turn:{label}"),
        source_locator: format!("session://session-alpha/events/{label}"),
        source_hash: None,
        recorded_at: Some(T0.into()),
        occurred_at: Some(T0.into()),
        sensitivity: None,
        source_trust: Some("user_direct".into()),
        scope: Some(project()),
        blocks: vec![MemoryEnvelopeBlockInput {
            ordinal: 0,
            content: "The release checklist requires running the Rust memory suite before merge.".into(),
            locator: Some("message:0".into()),
            occurred_at: None,
            media_ref: None,
        }],
    };
    let ingested = engine.ingest(MemoryIngestRequest::Envelope { envelope }, ctx(), rt(T0, &[&format!("env_credit_{label}"), &format!("ev_credit_{label}")])).await.unwrap();
    let evidence_id = ingested.evidence_ids[0].clone();
    let record_id = format!("mem_credit_{label}");
    let remembered = engine.remember(
        MemoryRememberRequest::Candidate { input: RememberInput {
            content: "The release checklist requires running the Rust memory suite before merge.".into(),
            kind: MemoryKind::Decision,
            scope: project(),
            evidence_refs: Some(vec![evidence_id]),
            predicate: None,
            confidence: Some(0.9),
        } },
        ctx(),
        rt(T0, &[&format!("ev_credit_candidate_{label}"), &record_id]),
    ).await.unwrap();
    assert!(remembered.accepted);
    record_id
}

fn recall_request(query: &str) -> MemoryRecallRequest {
    MemoryRecallRequest {
        query: query.into(),
        scopes: Some(vec![project()]),
        kinds: None,
        statuses: Some(vec![MemoryStatus::Candidate]),
        include_history: Some(true),
        limit: None,
        max_chars: None,
        deep: None,
        as_of: None,
        session_id: None,
    }
}

fn receipt_context() -> RecallReceiptContext {
    RecallReceiptContext {
        surface: RecallSurface::MemorySearch,
        task_id: Some("task-alpha".into()),
        session_id: Some("sess-alpha".into()),
        turn: Some(1),
        step: Some(1),
        scope: Some(project()),
        policy_version: None,
    }
}

async fn recall_with_receipt(engine: &MemoryEngine, receipt_id: &str, query: &str) -> (String, String) {
    recall_with_receipt_at(engine, receipt_id, query, 1).await
}

async fn recall_with_receipt_at(engine: &MemoryEngine, receipt_id: &str, query: &str, turn: i64) -> (String, String) {
    let mut context = receipt_context();
    context.turn = Some(turn);
    if turn != 1 { context.task_id = None; }
    let result = engine.recall_with_receipt(recall_request(query), Some(context), ctx(), rt(T0, &[receipt_id])).await.unwrap();
    assert_eq!(result.items.len(), 1);
    assert_eq!(result.recall_event_id.as_deref(), Some(receipt_id));
    let view = engine.credit(MemoryCreditRequest::GetReceipt { recall_event_id: receipt_id.into() }, ctx(), rt(T0, &[])).await.unwrap().receipt_view.unwrap();
    let item = &view.injected[0];
    (item.logical_id.clone(), item.version_id.clone())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn real_recall_writes_a_receipt_and_use_requires_real_exposure() {
    let (_dir, engine) = open("receipt").await;
    let logical = seed_memory(&engine, "receipt").await;
    let (exposed_logical, version) = recall_with_receipt(&engine, "recall_credit_1", "release checklist").await;
    assert_eq!(exposed_logical, logical);
    assert!(version.starts_with(&format!("{logical}@r")), "receipt binds the commitment's latest immutable revision");

    let view = engine.credit(MemoryCreditRequest::GetReceipt { recall_event_id: "recall_credit_1".into() }, ctx(), rt(T0, &[])).await.unwrap().receipt_view.unwrap();
    assert_eq!(view.surface, RecallSurface::MemorySearch);
    assert_eq!(view.task_id.as_deref(), Some("task-alpha"));
    assert_eq!(view.session_id.as_deref(), Some("sess-alpha"));
    assert_eq!(view.turn, Some(1));
    assert_eq!(view.step, Some(1));
    assert_eq!(view.scope, project());
    assert!(view.query_hash.as_deref().is_some_and(|hash| hash.len() == 64), "only the query hash is stored");
    assert!(view.rendered_chars > 0);
    assert_eq!(view.budget_chars, Some(2400));
    assert_eq!(view.items.len(), 1);
    assert_eq!(view.items[0].observed_use, RecallUseEvidence::NoneObserved);
    assert!(view.items[0].why_selected.contains("rank=1"));
    assert_eq!(view.uses.len(), 0);

    let receipts = engine.credit(MemoryCreditRequest::ListReceipts { filter: RecallReceiptFilter { task_id: Some("task-alpha".into()), ..Default::default() } }, ctx(), rt(T0, &[])).await.unwrap().receipts.unwrap();
    assert_eq!(receipts.len(), 1);

    // cited/applied use requires a concrete anchor; invalid use kind is rejected.
    let no_anchor = engine.credit(MemoryCreditRequest::RecordUse { input: MemoryUseInput { recall_event_id: Some("recall_credit_1".into()), logical_id: Some(logical.clone()), version_id: Some(version.clone()), use_kind: MemoryUseKind::Applied, anchor_ref: None, reporter: None, confidence: None, task_id: None, session_id: None, turn: None, step: None } }, ctx(), rt(T0, &["use_unused"])).await.unwrap_err();
    assert_eq!(no_anchor.code, DomainErrorCode::MemoryInvalidInput);

    let not_exposed = engine.credit(MemoryCreditRequest::RecordUse { input: MemoryUseInput { recall_event_id: Some("recall_credit_1".into()), logical_id: Some(logical.clone()), version_id: Some(format!("{logical}@r999")), use_kind: MemoryUseKind::ReadExpanded, anchor_ref: None, reporter: None, confidence: None, task_id: None, session_id: None, turn: None, step: None } }, ctx(), rt(T0, &["use_unused"])).await.unwrap().use_result.unwrap();
    assert_eq!(not_exposed.recorded, false);
    assert_eq!(not_exposed.code.as_deref(), Some("MEMORY_USE_NOT_EXPOSED"));

    // Without recallEventId the slot (task/session+turn) must resolve a receipt that really exposed the item.
    let recorded = engine.credit(MemoryCreditRequest::RecordUse { input: MemoryUseInput { recall_event_id: None, logical_id: Some(logical.clone()), version_id: Some(version.clone()), use_kind: MemoryUseKind::Applied, anchor_ref: Some("anchor:tool-1".into()), reporter: Some(MemoryUseReporter::Tool), confidence: None, task_id: Some("task-alpha".into()), session_id: Some("sess-alpha".into()), turn: Some(1), step: Some(1) } }, ctx(), rt(T0, &["use_1"])).await.unwrap().use_result.unwrap();
    assert_eq!(recorded.recorded, true);
    let use_record = recorded.r#use.unwrap();
    assert_eq!(use_record.id, "use_1");
    assert_eq!(use_record.recall_event_id, "recall_credit_1");
    assert_eq!(use_record.logical_id, logical);
    assert_eq!(use_record.version_id, version);
    assert_eq!(use_record.use_kind, MemoryUseKind::Applied);
    assert_eq!(use_record.anchor_ref.as_deref(), Some("anchor:tool-1"));
    assert_eq!(use_record.reporter, MemoryUseReporter::Tool);
    assert_eq!(use_record.self_reported, false);
    assert_eq!(use_record.confidence, 1.0);
    assert_eq!(use_record.scope, project());

    let duplicate = engine.credit(MemoryCreditRequest::RecordUse { input: MemoryUseInput { recall_event_id: Some("recall_credit_1".into()), logical_id: Some(logical.clone()), version_id: Some(version.clone()), use_kind: MemoryUseKind::Applied, anchor_ref: Some("anchor:tool-1".into()), reporter: None, confidence: None, task_id: None, session_id: None, turn: None, step: None } }, ctx(), rt(T0, &["use_unused_2"])).await.unwrap().use_result.unwrap();
    assert_eq!(duplicate.recorded, true);
    assert_eq!(duplicate.code.as_deref(), Some("MEMORY_USE_ALREADY_RECORDED"));
    assert_eq!(duplicate.r#use.unwrap().id, "use_1");

    // A foreign actor cannot see or attach to this receipt.
    let hidden_view = engine.credit(MemoryCreditRequest::GetReceipt { recall_event_id: "recall_credit_1".into() }, ctx_for(&foreign_actor()), rt(T0, &[])).await.unwrap().receipt_view;
    assert!(hidden_view.is_none());
    let hidden_use = engine.credit(MemoryCreditRequest::RecordUse { input: MemoryUseInput { recall_event_id: Some("recall_credit_1".into()), logical_id: None, version_id: None, use_kind: MemoryUseKind::ReadExpanded, anchor_ref: None, reporter: None, confidence: None, task_id: None, session_id: None, turn: None, step: None } }, ctx_for(&foreign_actor()), rt(T0, &["use_unused_3"])).await.unwrap().use_result.unwrap();
    assert_eq!(hidden_use.recorded, false);
    let foreign_uses = engine.credit(MemoryCreditRequest::ListUses { filter: MemoryUseFilter::default() }, ctx_for(&foreign_actor()), rt(T0, &[])).await.unwrap().uses.unwrap();
    assert!(foreign_uses.is_empty());

    let view = engine.credit(MemoryCreditRequest::GetReceipt { recall_event_id: "recall_credit_1".into() }, ctx(), rt(T0, &[])).await.unwrap().receipt_view.unwrap();
    assert_eq!(view.items[0].applied, true);
    assert_eq!(view.items[0].observed_use, RecallUseEvidence::Applied);
    assert_eq!(view.uses.len(), 1);
    assert_eq!(view.explanation.applied, vec![format!("{logical}@{version}")]);

    let uses = engine.credit(MemoryCreditRequest::ListUses { filter: MemoryUseFilter { recall_event_id: Some("recall_credit_1".into()), ..Default::default() } }, ctx(), rt(T0, &[])).await.unwrap().uses.unwrap();
    assert_eq!(uses.len(), 1);

    let quality = engine.policy(MemoryPolicyRequest::QualityOps, ctx(), rt(T0, &[])).await.unwrap().quality.unwrap();
    assert_eq!(quality.credit.recall_events, 1);
    assert_eq!(quality.credit.uses, 1);
    assert_eq!(quality.credit.attributions, 0);
    assert_eq!(quality.credit.credits, 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn attribution_settlement_and_posterior_use_real_evidence_only() {
    let (_dir, engine) = open("attribution").await;
    let logical = seed_memory(&engine, "attribution").await;
    let (_, version) = recall_with_receipt(&engine, "recall_credit_1", "release checklist").await;

    let applied = engine.credit(MemoryCreditRequest::RecordUse { input: MemoryUseInput { recall_event_id: Some("recall_credit_1".into()), logical_id: None, version_id: None, use_kind: MemoryUseKind::Applied, anchor_ref: Some("anchor:attr-1".into()), reporter: Some(MemoryUseReporter::Tool), confidence: None, task_id: None, session_id: None, turn: None, step: None } }, ctx(), rt(T0, &["use_attr_1"])).await.unwrap().use_result.unwrap();
    assert!(applied.recorded);

    let attribution = engine.credit(MemoryCreditRequest::RecordAttribution { input: RecallAttributionInput {
        recall_event_id: "recall_credit_1".into(), logical_id: None, version_id: None,
        content_truth: Some(RecallContentTruth::VerifiedTrue), effect: None,
        verification: Some(RecallVerificationInput { r#ref: Some("ver-1".into()), passed: true, independent: Some(true), source: Some(RecallVerificationSource::HardVerification), outcome_ref: None }),
        cause: None, cause_detail: None, independence_key: Some("indep-1".into()), independence: Some(0.9),
        outcome_ref: Some("outcome-1".into()), task_id: Some("task-alpha".into()), session_id: Some("sess-alpha".into()),
        turn: Some(1), step: Some(1), execution_context: None, soft: None, judge_only: None,
        counterfactual_run_id: None, verification_refs: None, outcome_class: Some("verified_success".into()), method: None,
    } }, ctx(), rt(T0, &["attr_1"])).await.unwrap().attribution.unwrap();
    assert_eq!(attribution.id, "attr_1");
    assert_eq!(attribution.effect_label, RecallEffectLabel::Supported);
    assert_eq!(attribution.effect_evidence, RecallEffectEvidenceLevel::Evidential);
    assert_eq!(attribution.credit_eligible, true);
    assert_eq!(attribution.high_confidence, true);
    assert_eq!(attribution.memory_defect, false);
    assert_eq!(attribution.r#use.use_evidence, RecallUseEvidence::Applied);
    assert_eq!(attribution.r#use.observed_use, true);
    assert_eq!(attribution.r#use.use_refs, vec!["use_attr_1".to_string()]);
    assert_eq!(attribution.cost_flag.cost_flag, false);
    assert_eq!(attribution.outcome_ref.as_deref(), Some("outcome-1"));
    assert_eq!(attribution.verification_refs, vec!["ver-1".to_string()]);
    assert_eq!(attribution.method, "evidential-hard-verification");
    assert_eq!(attribution.scope, project());

    // A second receipt with no observed use and no verification stays an honest unknown.
    let (_, _version2) = recall_with_receipt_at(&engine, "recall_credit_2", "release checklist", 2).await;
    let unknown = engine.credit(MemoryCreditRequest::RecordAttribution { input: RecallAttributionInput {
        recall_event_id: "recall_credit_2".into(), logical_id: None, version_id: None,
        content_truth: None, effect: None, verification: None, cause: None, cause_detail: None,
        independence_key: Some("indep-unknown".into()), independence: None, outcome_ref: None,
        task_id: None, session_id: None, turn: None, step: None, execution_context: None,
        soft: None, judge_only: None, counterfactual_run_id: None, verification_refs: None,
        outcome_class: None, method: None,
    } }, ctx(), rt(T0, &["attr_2"])).await.unwrap().attribution.unwrap();
    assert_eq!(unknown.effect_label, RecallEffectLabel::Unknown);
    assert_eq!(unknown.effect_evidence, RecallEffectEvidenceLevel::None);
    assert_eq!(unknown.credit_eligible, false);
    assert_eq!(unknown.r#use.use_evidence, RecallUseEvidence::NoneObserved);
    assert_eq!(unknown.cost_flag.cost_flag, true);
    assert_eq!(unknown.cost_flag.exposed, true);
    assert_eq!(unknown.r#use.observed_use, false);

    // Soft/judge-only evidence is a weak update and never credit-eligible.
    let soft = engine.credit(MemoryCreditRequest::RecordAttribution { input: RecallAttributionInput {
        recall_event_id: "recall_credit_1".into(), logical_id: None, version_id: None,
        content_truth: Some(RecallContentTruth::VerifiedTrue),
        verification: Some(RecallVerificationInput { r#ref: Some("judge-1".into()), passed: true, independent: None, source: Some(RecallVerificationSource::Judge), outcome_ref: None }),
        soft: Some(true), judge_only: None, independence_key: Some("indep-soft".into()), outcome_ref: Some("outcome-soft".into()),
        task_id: None, session_id: None, turn: None, step: None, execution_context: None, effect: None, cause: None,
        cause_detail: None, independence: None, counterfactual_run_id: None, verification_refs: None, outcome_class: None, method: None,
    } }, ctx(), rt(T0, &["attr_3"])).await.unwrap().attribution.unwrap();
    assert_eq!(soft.weak_update, true);
    assert_eq!(soft.effect_evidence, RecallEffectEvidenceLevel::None);
    assert_eq!(soft.credit_eligible, false);
    assert_eq!(soft.soft_signal, Some(RecallEffectLabel::Supported));
    assert_eq!(soft.effect_label, RecallEffectLabel::Unknown);

    // Invalid attribution input is rejected: non-exposed id@version and malformed verification.
    let not_exposed = engine.credit(MemoryCreditRequest::RecordAttribution { input: RecallAttributionInput {
        recall_event_id: "recall_credit_1".into(), logical_id: Some(logical.clone()), version_id: Some(format!("{logical}@r999")),
        content_truth: None, effect: None, verification: None, cause: None, cause_detail: None,
        independence_key: None, independence: None, outcome_ref: None, task_id: None, session_id: None,
        turn: None, step: None, execution_context: None, soft: None, judge_only: None,
        counterfactual_run_id: None, verification_refs: None, outcome_class: None, method: None,
    } }, ctx(), rt(T0, &["attr_bad"])).await.unwrap_err();
    assert_eq!(not_exposed.code, DomainErrorCode::MemoryInvalidInput);
    let missing_receipt = engine.credit(MemoryCreditRequest::RecordAttribution { input: RecallAttributionInput {
        recall_event_id: "recall_missing".into(), logical_id: None, version_id: None, content_truth: None,
        effect: None, verification: None, cause: None, cause_detail: None, independence_key: None,
        independence: None, outcome_ref: None, task_id: None, session_id: None, turn: None, step: None,
        execution_context: None, soft: None, judge_only: None, counterfactual_run_id: None,
        verification_refs: None, outcome_class: None, method: None,
    } }, ctx(), rt(T0, &["attr_bad2"])).await.unwrap_err();
    assert_eq!(missing_receipt.code, DomainErrorCode::MemoryInvalidInput);

    // Settlement credits only the supported attribution with an observed use anchor.
    let settlement = engine.credit(MemoryCreditRequest::SettleOutcomeCredit { input: RecallCreditSettlementInput {
        outcome_ref: "outcome-1".into(), task_id: Some("task-alpha".into()), session_id: None, turn: None,
        outcome_class: Some("verified_success".into()), hard_verified_success: Some(true), soft: None,
        judge_only: None, attribution_ids: None, execution_context: None, shared_coalition_shares: None,
        preregistered_coalition: None,
    } }, ctx(), rt("2026-12-24T03:01:00.000Z", &[])).await.unwrap().settlement.unwrap();
    assert_eq!(settlement.y, 1);
    assert_eq!(settlement.method, "use-anchors");
    assert_eq!(settlement.credits.len(), 1);
    let credit = &settlement.credits[0];
    assert_eq!(credit.signal, MemoryCreditSignal::Supported);
    assert_eq!(credit.polarity, 1);
    assert_eq!(credit.share, 1.0);
    assert_eq!(credit.independence, 0.9);
    assert!((credit.credit - 0.9).abs() < 1e-9);
    assert_eq!(credit.attribution_evidence, RecallEffectEvidenceLevel::Evidential);
    assert_eq!(credit.attribution_id, "attr_1");
    assert_eq!(credit.memory_version_id, version);

    // Idempotent settlement returns the same credit rows and never double-writes.
    let again = engine.credit(MemoryCreditRequest::SettleOutcomeCredit { input: RecallCreditSettlementInput {
        outcome_ref: "outcome-1".into(), task_id: Some("task-alpha".into()), session_id: None, turn: None,
        outcome_class: Some("verified_success".into()), hard_verified_success: Some(true), soft: None,
        judge_only: None, attribution_ids: None, execution_context: None, shared_coalition_shares: None,
        preregistered_coalition: None,
    } }, ctx(), rt("2026-12-24T03:01:01.000Z", &[])).await.unwrap().settlement.unwrap();
    assert_eq!(again.idempotent, true);
    assert_eq!(again.credits.len(), 1);
    assert_eq!(again.credits[0].id, credit.id);

    let credits = engine.credit(MemoryCreditRequest::ListCredits { filter: MemoryCreditFilter { outcome_ref: Some("outcome-1".into()), ..Default::default() } }, ctx(), rt(T0, &[])).await.unwrap().credits.unwrap();
    assert_eq!(credits.len(), 1);
    assert_eq!(credits[0].id, credit.id);

    // Unknown outcome produces no credit; explicit unknown attribution id is rejected.
    let none = engine.credit(MemoryCreditRequest::SettleOutcomeCredit { input: RecallCreditSettlementInput {
        outcome_ref: "outcome-none".into(), task_id: Some("task-alpha".into()), session_id: None, turn: None,
        outcome_class: Some("completed_unverified".into()), hard_verified_success: None, soft: None,
        judge_only: None, attribution_ids: None, execution_context: None, shared_coalition_shares: None,
        preregistered_coalition: None,
    } }, ctx(), rt(T0, &[])).await.unwrap().settlement.unwrap();
    assert_eq!(none.y, 0);
    assert!(none.credits.is_empty());
    let bad_ids = engine.credit(MemoryCreditRequest::SettleOutcomeCredit { input: RecallCreditSettlementInput {
        outcome_ref: "outcome-1".into(), task_id: None, session_id: None, turn: None, outcome_class: None,
        hard_verified_success: Some(true), soft: None, judge_only: None, attribution_ids: Some(vec!["missing".into()]),
        execution_context: None, shared_coalition_shares: None, preregistered_coalition: None,
    } }, ctx(), rt(T0, &[])).await.unwrap_err();
    assert_eq!(bad_ids.code, DomainErrorCode::MemoryInvalidInput);

    // Dirichlet posterior uses the real attribution rows; the cost-only unknown exposure is excluded.
    let posterior = engine.credit(MemoryCreditRequest::GetMemoryValuePosterior { memory_version_id: version.clone(), options: MemoryValuePosteriorOptions::default() }, ctx(), rt(T0, &[])).await.unwrap().posterior.unwrap();
    assert_eq!(posterior.memory_version_id, version);
    assert_eq!(posterior.counts.supported, 1);
    assert_eq!(posterior.counts.misled_memory_defect, 0);
    assert_eq!(posterior.trials, 1);
    assert_eq!(posterior.weak_trials, 1, "the soft attribution is a weak trial, not hard evidence");
    assert_eq!(posterior.prior_only, false);
    assert_eq!(posterior.posterior_alpha, [2.0, 1.0, 1.0, 1.0]);
    assert!((posterior.memory_value - 0.4).abs() < 1e-9);
    assert!(posterior.confidence > 0.0 && posterior.confidence < 1.0);
    assert_eq!(posterior.promotion_eligible, false);
    assert_eq!(posterior.method, "dirichlet-4class");
    assert_eq!(posterior.policy_version, RECALL_CREDIT_POLICY_VERSION);
    assert_eq!(posterior.trials_detail.len(), 2);

    // Scope isolation: a foreign actor sees no credits or posterior trials.
    let hidden_credits = engine.credit(MemoryCreditRequest::ListCredits { filter: MemoryCreditFilter::default() }, ctx_for(&foreign_actor()), rt(T0, &[])).await.unwrap().credits.unwrap();
    assert!(hidden_credits.is_empty());
    let hidden_posterior = engine.credit(MemoryCreditRequest::GetMemoryValuePosterior { memory_version_id: version.clone(), options: MemoryValuePosteriorOptions::default() }, ctx_for(&foreign_actor()), rt(T0, &[])).await.unwrap().posterior.unwrap();
    assert_eq!(hidden_posterior.trials, 0);
    assert_eq!(hidden_posterior.prior_only, true);

    let quality = engine.policy(MemoryPolicyRequest::QualityOps, ctx(), rt(T0, &[])).await.unwrap().quality.unwrap();
    assert_eq!(quality.credit.recall_events, 2);
    assert_eq!(quality.credit.attributions, 3);
    assert_eq!(quality.credit.credits, 1);
}


fn experience_for_credit() -> TaskExperienceInput {
    TaskExperienceInput {
        lineage: TaskExperienceLineage {
            task_id: "task-alpha".into(), root_session_id: "sess-root".into(), root_turn: 1,
            parent_session_id: "sess-parent".into(), child_session_id: "child-credit".into(),
            run_id: "run-credit".into(), provider: "local-subagent".into(), depth: 1,
            ancestor_run_ids: vec![], activation_index: 1,
        },
        task_id: "task-alpha".into(), project_id: Some("proj-alpha".into()), scope: None, child_session_id: "child-credit".into(),
        run_id: "run-credit".into(), provider: "local-subagent".into(), stop_reason: "completed".into(),
        outcome: "success".into(), result_summary: "Completed the credit cascade task.".into(),
        validated_findings: vec!["[read_file] Verified the procedure.".into()], failure_modes: vec![],
        lessons: vec!["Check the linked rule before reuse.".into()],
        evidence_refs: vec![TaskExperienceEvidenceRef {
            session_id: "child-credit".into(), seq: 3, event_type: "tool_result".into(), source_kind: "tool".into(),
            source_ref: "session://child-credit/3".into(), excerpt: "Verified.".into(), time: 1, message_id: None,
        }],
        started_at: "2026-12-24T02:50:00.000Z".into(), ended_at: "2026-12-24T02:50:10.000Z".into(),
        recorded_at: None, source_kind: Some("local_subagent".into()), intent: Some("verify cascade".into()),
        outcome_class: Some("verified_success".into()), verification_run_ids: Some(vec!["vr-credit".into()]),
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn counterfactual_offline_interventional_credit_cascades_negative_credit_to_linked_skills() {
    let (_dir, engine) = open("counterfactual").await;
    let logical = seed_memory(&engine, "cascade").await;
    let (_, version) = recall_with_receipt(&engine, "recall_credit_cf", "release checklist").await;

    // A missing writeFrozen=true is rejected: offline replay never writes to the live ledger.
    let mut bad_run = CounterfactualRunInput {
        target_memory_version: version.clone(), task_id: "task-cf".into(), checkpoint_ref: None,
        harness_version: "h1".into(), policy_config_hash: "pc1".into(), model_version: "m1".into(),
        seed: 1, replicates: 2, reset_ok: true, replay_ok: Some(true), replay_failures: Some(0),
        temperature: 0.2, tool_sandbox: "readonly".into(), task_snapshot_hash: "ts1".into(),
        memory_snapshot_hash: "ms1".into(), outcome_diff: Some(0.2), ci: Some(RecallCredibleIntervalInput::Pair([0.1, 0.5])),
        write_frozen: None, estimand: Some(RecallEstimand::Inclusion), design: Some(RecallEffectDesign::PairedAblation),
        effect_evidence: None, irreversible_actions: Some(0), replay_attempted: None, snapshot_restored: None,
        status: None, scope: Some(project()),
    };
    assert_eq!(engine.credit(MemoryCreditRequest::RecordCounterfactualRun { input: bad_run.clone() }, ctx(), rt(T0, &["cf_unused"])).await.unwrap_err().code, DomainErrorCode::MemoryInvalidInput);
    bad_run.write_frozen = Some(true);
    let run = engine.credit(MemoryCreditRequest::RecordCounterfactualRun { input: bad_run }, ctx(), rt(T0, &["cf_1"])).await.unwrap().counterfactual_run.unwrap();
    assert_eq!(run.id, "cf_1");
    assert_eq!(run.causal, true);
    assert_eq!(run.effect_evidence, CounterfactualEffectEvidence::Interventional);
    assert_eq!(run.replay_ok, true);
    assert_eq!(run.write_frozen, true);
    assert_eq!(run.online_use, "forbidden");
    assert_eq!(run.scope, project());
    assert_eq!(run.ci.as_ref().unwrap().low, 0.1);

    // A qualified offline paired-ablation estimate with CI above delta is interventional evidence.
    let offline = engine.credit(MemoryCreditRequest::RecordAttribution { input: RecallAttributionInput {
        recall_event_id: "recall_credit_cf".into(), logical_id: None, version_id: None,
        content_truth: Some(RecallContentTruth::VerifiedTrue),
        effect: Some(RecallEffectInput { ci: Some(RecallCredibleIntervalInput::Pair([0.1, 0.5])), delta: Some(0.05), power: Some(0.9), n: Some(20.0), mde: Some(0.02), ..Default::default() }),
        verification: Some(RecallVerificationInput { r#ref: Some("ver-cf".into()), passed: true, independent: Some(true), source: Some(RecallVerificationSource::HardVerification), outcome_ref: None }),
        cause: None, cause_detail: None, independence_key: Some("indep-cf".into()), independence: Some(1.0),
        outcome_ref: Some("outcome-cf".into()), task_id: Some("task-cf".into()), session_id: None, turn: None, step: None,
        execution_context: None, soft: None, judge_only: None, counterfactual_run_id: Some("cf_1".into()),
        verification_refs: None, outcome_class: Some("verified_success".into()), method: None,
    } }, ctx(), rt(T0, &["attr_cf"])).await.unwrap().attribution.unwrap();
    assert_eq!(offline.execution_context, RecallExecutionContext::Offline);
    assert_eq!(offline.effect.causal, true);
    assert_eq!(offline.effect.design, RecallEffectDesign::PairedAblation);
    assert_eq!(offline.effect_label, RecallEffectLabel::Supported);
    assert_eq!(offline.effect_evidence, RecallEffectEvidenceLevel::Interventional);
    assert_eq!(offline.credit_eligible, true);
    assert_eq!(offline.high_confidence, true);
    assert_eq!(offline.counterfactual_run_id.as_deref(), Some("cf_1"));

    let settlement = engine.credit(MemoryCreditRequest::SettleOutcomeCredit { input: RecallCreditSettlementInput {
        outcome_ref: "outcome-cf".into(), task_id: None, session_id: None, turn: None,
        outcome_class: Some("verified_success".into()), hard_verified_success: Some(true), soft: None,
        judge_only: None, attribution_ids: None, execution_context: Some(RecallExecutionContext::Offline),
        shared_coalition_shares: None, preregistered_coalition: None,
    } }, ctx(), rt("2026-12-24T03:05:00.000Z", &[])).await.unwrap().settlement.unwrap();
    assert_eq!(settlement.y, 1);
    assert_eq!(settlement.method, "interventional-target");
    assert_eq!(settlement.credits.len(), 1);
    assert_eq!(settlement.credits[0].credit, 1.0);
    assert_eq!(settlement.credits[0].attribution_evidence, RecallEffectEvidenceLevel::Interventional);
    assert_eq!(settlement.credits[0].context, RecallExecutionContext::Offline);
    assert_eq!(settlement.credits[0].signal, MemoryCreditSignal::Supported);

    // Link an active skill to the memory rule through the real skill governance lifecycle.
    engine.govern(MemoryGovernRequest::RecordTaskExperience { input: experience_for_credit() }, ctx(), rt(T0, &["texp_credit_1"])).await.unwrap();
    let drafted = engine.govern(MemoryGovernRequest::DraftSkill { task_experience_id: "texp_credit_1".into(), name: Some("credit-cascade-skill".into()), description: None, content: None, scope: Some("project".into()) }, ctx(), rt(T0, &["skill_credit_1"])).await.unwrap();
    let skill_id = drafted.data.as_ref().unwrap()["skill"]["id"].as_str().unwrap().to_string();
    assert_eq!(skill_id, "skill_credit_1");
    let confirmed = engine.govern(MemoryGovernRequest::ConfirmSkill { id: skill_id.clone(), reason: Some("approved".into()), approve_model_invocation: Some(true), expected_rev: Some(1) }, ctx(), rt("2026-12-24T03:06:00.000Z", &[])).await.unwrap();
    assert_eq!(confirmed.data.as_ref().unwrap()["skill"]["lifecycle"], "provisional");
    let linked = engine.credit(MemoryCreditRequest::LinkSkillRule { skill_id: skill_id.clone(), rule_logical_id: logical.clone(), rule_version_id: None }, ctx(), rt("2026-12-24T03:06:01.000Z", &[])).await.unwrap().linked_skill.unwrap();
    assert_eq!(linked.skill_id, skill_id);
    assert_eq!(linked.rule_logical_id, logical);
    assert!(linked.rule_version_id.as_deref().is_some_and(|value| value.starts_with(&format!("{logical}@r"))));

    // Observed applied use gives the negative attribution a real use anchor.
    let applied = engine.credit(MemoryCreditRequest::RecordUse { input: MemoryUseInput {
        recall_event_id: Some("recall_credit_cf".into()), logical_id: None, version_id: None,
        use_kind: MemoryUseKind::Applied, anchor_ref: Some("anchor:neg".into()), reporter: Some(MemoryUseReporter::Tool),
        confidence: None, task_id: None, session_id: None, turn: None, step: None,
    } }, ctx(), rt(T0, &["use_neg"])).await.unwrap().use_result.unwrap();
    assert!(applied.recorded);
    let negative = engine.credit(MemoryCreditRequest::RecordAttribution { input: RecallAttributionInput {
        recall_event_id: "recall_credit_cf".into(), logical_id: None, version_id: None,
        content_truth: Some(RecallContentTruth::VerifiedFalse),
        verification: Some(RecallVerificationInput { r#ref: Some("ver-neg".into()), passed: false, independent: Some(true), source: Some(RecallVerificationSource::HardVerification), outcome_ref: None }),
        cause: Some(RecallCause::False), cause_detail: None, independence_key: Some("indep-neg".into()),
        independence: Some(1.0), outcome_ref: Some("outcome-neg".into()), task_id: Some("task-alpha".into()),
        session_id: Some("sess-alpha".into()), turn: Some(1), step: Some(1), execution_context: None,
        soft: None, judge_only: None, counterfactual_run_id: None, verification_refs: None,
        outcome_class: Some("verified_failure".into()), method: None, effect: None,
    } }, ctx(), rt(T0, &["attr_neg"])).await.unwrap().attribution.unwrap();
    assert_eq!(negative.effect_label, RecallEffectLabel::Misled);
    assert_eq!(negative.effect_evidence, RecallEffectEvidenceLevel::Evidential);
    assert_eq!(negative.memory_defect, true);
    assert_eq!(negative.credit_eligible, true);
    assert_eq!(negative.high_confidence, true);
    assert_eq!(negative.r#use.use_evidence, RecallUseEvidence::Applied);

    let negative_settlement = engine.credit(MemoryCreditRequest::SettleOutcomeCredit { input: RecallCreditSettlementInput {
        outcome_ref: "outcome-neg".into(), task_id: Some("task-alpha".into()), session_id: None, turn: None,
        outcome_class: None, hard_verified_success: Some(false), soft: None, judge_only: None,
        attribution_ids: None, execution_context: None, shared_coalition_shares: None, preregistered_coalition: None,
    } }, ctx(), rt("2026-12-24T03:07:00.000Z", &[])).await.unwrap().settlement.unwrap();
    assert_eq!(negative_settlement.y, -1);
    assert_eq!(negative_settlement.credits.len(), 1);
    assert_eq!(negative_settlement.credits[0].signal, MemoryCreditSignal::MisledMemoryDefect);
    assert_eq!(negative_settlement.credits[0].credit, -1.0);
    assert_eq!(negative_settlement.skill_cascade.len(), 1);
    let cascade = &negative_settlement.skill_cascade[0];
    assert_eq!(cascade.skill_id, skill_id);
    assert_eq!(cascade.rule_logical_id, logical);
    assert_eq!(cascade.previous_lifecycle, "provisional");
    assert_eq!(cascade.lifecycle, "suspended");
    assert_eq!(cascade.outbox_action.as_deref(), Some("withdraw"));
    assert!(cascade.reason.starts_with("negative_memory_credit:"));

    // The linked skill was really downgraded: candidate, non-invocable, suspended trust, audited, withdrawal queued.
    let after = engine.govern(MemoryGovernRequest::GetSkill { id_or_name: skill_id.clone() }, ctx(), rt("2026-12-24T03:07:01.000Z", &[])).await.unwrap();
    let skill = &after.data.as_ref().unwrap()["skill"];
    assert_eq!(skill["status"], "candidate");
    assert_eq!(skill["lifecycle"], "suspended");
    assert_eq!(skill["trustTier"], "draft");
    assert_eq!(skill["modelInvocable"], false);
    assert_eq!(skill["disableModelInvocation"], true);
    let audit = skill["audit"].as_array().unwrap();
    assert_eq!(audit.last().unwrap()["action"], "auto_suspended");
    assert!(audit.last().unwrap()["reason"].as_str().unwrap().starts_with("negative_memory_credit:"));
    let outbox = engine.govern(MemoryGovernRequest::ListSkillOutbox { status: Some("pending".into()), limit: None }, ctx(), rt("2026-12-24T03:07:02.000Z", &[])).await.unwrap();
    let pending = outbox.data.as_ref().unwrap()["items"].as_array().unwrap();
    assert!(pending.iter().any(|item| item["action"] == "withdraw" && item["skillId"] == skill_id));

    // Repeated settlement is idempotent and does not cascade twice.
    let repeated = engine.credit(MemoryCreditRequest::SettleOutcomeCredit { input: RecallCreditSettlementInput {
        outcome_ref: "outcome-neg".into(), task_id: Some("task-alpha".into()), session_id: None, turn: None,
        outcome_class: None, hard_verified_success: Some(false), soft: None, judge_only: None,
        attribution_ids: None, execution_context: None, shared_coalition_shares: None, preregistered_coalition: None,
    } }, ctx(), rt("2026-12-24T03:07:03.000Z", &[])).await.unwrap().settlement.unwrap();
    assert_eq!(repeated.idempotent, true);
    assert!(repeated.skill_cascade.is_empty());

    // Posterior includes both offline and online trials only when explicitly requested.
    let posterior = engine.credit(MemoryCreditRequest::GetMemoryValuePosterior { memory_version_id: version.clone(), options: MemoryValuePosteriorOptions { include_offline: Some(true), ..Default::default() } }, ctx(), rt(T0, &[])).await.unwrap().posterior.unwrap();
    assert_eq!(posterior.include_offline, true);
    assert_eq!(posterior.trials, 2);
    assert_eq!(posterior.counts.supported, 1);
    assert_eq!(posterior.counts.misled_memory_defect, 1);
    let online_only = engine.credit(MemoryCreditRequest::GetMemoryValuePosterior { memory_version_id: version.clone(), options: MemoryValuePosteriorOptions::default() }, ctx(), rt(T0, &[])).await.unwrap().posterior.unwrap();
    assert_eq!(online_only.trials, 1);
    assert_eq!(online_only.counts.misled_memory_defect, 1);

    let quality = engine.policy(MemoryPolicyRequest::QualityOps, ctx(), rt(T0, &[])).await.unwrap().quality.unwrap();
    assert_eq!(quality.credit.counterfactual_runs, 1);
    assert_eq!(quality.credit.credits, 2);
    assert!(quality.credit.attributions >= 2);
}
