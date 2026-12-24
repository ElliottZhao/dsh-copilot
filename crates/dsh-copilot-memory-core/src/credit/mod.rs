//! Recall receipts, memory use, attribution, credit settlement, counterfactual runs,
//! Dirichlet posterior and the negative-credit skill cascade.
pub(crate) mod math;

use crate::error::{self, error, forbidden, invalid};
use crate::runtime::{CallRuntime, JobControl};
use crate::safety::{contains_secret_like_text, hash_text};
use crate::scopes::{actor_can_read, actor_can_write, parse_scope_kind, validate_scope};
use crate::timeutil;
use dsh_copilot_contracts::core::{CallCtx, ScopeKind, ScopeRef};
use dsh_copilot_contracts::error::{DomainErrorCode, DomainErrorInfo};
use dsh_copilot_contracts::memory::{MemoryRecord, WorldRecallPrediction};
use dsh_copilot_contracts::memory_credit::*;
use dsh_copilot_contracts::memory_promotion::{PromotionEvidenceInput, PromotionEvidenceKind};
use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};

const MAX_REF_CHARS: usize = 512;
const MAX_INJECTED_ITEMS: usize = 256;

fn db_read(err: &rusqlite::Error) -> DomainErrorInfo {
    error::sqlite_failure(err, DomainErrorCode::MemoryLedgerUnavailable, "recall credit ledger read failed")
}
fn db_write(err: &rusqlite::Error) -> DomainErrorInfo {
    error::sqlite_failure(err, DomainErrorCode::MemoryLedgerWriteFailed, "recall credit ledger write failed")
}

fn plain<T: Serialize>(value: &T) -> String {
    serde_json::to_value(value).ok().and_then(|value| value.as_str().map(str::to_string)).unwrap_or_default()
}
fn parse_plain<T: serde::de::DeserializeOwned>(value: &str) -> Option<T> {
    serde_json::from_value(Value::String(value.to_string())).ok()
}
fn parse_opt<T: serde::de::DeserializeOwned>(value: Option<String>) -> Option<T> {
    value.and_then(|text| serde_json::from_str(&text).ok())
}

fn bounded_ref(value: &str, field: &str) -> Result<String, DomainErrorInfo> {
    let trimmed = value.trim();
    if trimmed.is_empty() || trimmed.chars().count() > MAX_REF_CHARS {
        return Err(invalid(&format!("{field} must be a non-empty bounded string")));
    }
    Ok(trimmed.to_string())
}

fn optional_ref(value: Option<&str>, field: &str) -> Result<Option<String>, DomainErrorInfo> {
    match value {
        None => Ok(None),
        Some(text) => {
            let trimmed = text.trim();
            if trimmed.is_empty() {
                return Ok(None);
            }
            if trimmed.chars().count() > MAX_REF_CHARS {
                return Err(invalid(&format!("{field} exceeds the bounded length")));
            }
            Ok(Some(trimmed.to_string()))
        }
    }
}

fn optional_nonnegative(value: Option<i64>, field: &str) -> Result<Option<i64>, DomainErrorInfo> {
    match value {
        None => Ok(None),
        Some(value) if value >= 0 => Ok(Some(value)),
        Some(_) => Err(invalid(&format!("{field} must be a non-negative integer or null"))),
    }
}

fn resolve_receipt_scope(conn: &Connection, scope: Option<&ScopeRef>, task_id: Option<&str>, session_id: Option<&str>, ctx: &CallCtx) -> Result<ScopeRef, DomainErrorInfo> {
    let scope = if let Some(scope) = scope {
        scope.clone()
    } else if let Some(task_id) = task_id {
        ScopeRef { kind: ScopeKind::Task, id: task_id.to_string() }
    } else if let Some(session_id) = session_id {
        ScopeRef { kind: ScopeKind::Session, id: session_id.to_string() }
    } else {
        ScopeRef { kind: ScopeKind::User, id: "owner".to_string() }
    };
    validate_scope(&scope)?;
    // A recall receipt records an exposure a reader actually observed: reader ACL is the right
    // boundary (read-only team viewers must be able to get receipts for what they can read).
    if !actor_can_read(conn, &ctx.actor, &scope) {
        return Err(forbidden("recall receipt scope is not authorized"));
    }
    Ok(scope)
}

pub(crate) fn version_ref(conn: &Connection, logical_id: &str) -> Result<String, DomainErrorInfo> {
    let revision: i64 = conn
        .query_row("SELECT COALESCE(MAX(revision), 0) FROM commitment_revisions WHERE commitment_id = ?1", [logical_id], |row| row.get(0))
        .map_err(|err| db_read(&err))?;
    Ok(format!("{logical_id}@r{revision}"))
}

fn normalize_injected_item(item: &RecallInjectedItemInput, index: usize) -> Result<RecallInjectedItem, DomainErrorInfo> {
    let logical_id = bounded_ref(&item.logical_id, "injected.logicalId")?;
    let version_id = bounded_ref(&item.version_id, "injected.versionId")?;
    if let Some(score) = item.score {
        if !score.is_finite() {
            return Err(invalid("injected.score must be finite or null"));
        }
    }
    Ok(RecallInjectedItem {
        logical_id,
        version_id,
        record_kind: item.record_kind.as_deref().map(str::trim).filter(|value| !value.is_empty()).map(|value| value.chars().take(128).collect()),
        rank: item.rank.unwrap_or((index + 1) as u32).max(1),
        score: item.score,
        tokens: item.tokens,
        region: item.region.as_deref().map(str::trim).filter(|value| !value.is_empty()).map(str::to_string),
        rendered_chars: item.rendered_chars,
    })
}

fn insert_recall_receipt(conn: &Connection, receipt: &RecallReceipt) -> Result<(), DomainErrorInfo> {
    let injected_json = serde_json::to_string(&receipt.injected).unwrap_or_else(|_| "[]".to_string());
    conn.execute(
        "INSERT INTO recall_events(id, task_id, session_id, turn, step, surface, query_hash, policy_version, injected_json, rendered_chars, budget_chars, scope_type, scope_id, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)",
        params![
            receipt.recall_event_id, receipt.task_id, receipt.session_id, receipt.turn, receipt.step,
            plain(&receipt.surface), receipt.query_hash, receipt.policy_version, injected_json,
            receipt.rendered_chars as i64, receipt.budget_chars.map(|value| value as i64),
            format!("{:?}", receipt.scope.kind).to_lowercase(), receipt.scope.id, receipt.created_at
        ],
    ).map_err(|err| db_write(&err))?;
    Ok(())
}

pub(crate) fn record_receipt(conn: &Connection, input: &RecallReceiptInput, ctx: &CallCtx, runtime: CallRuntime, control: &JobControl) -> Result<RecallReceipt, DomainErrorInfo> {
    control.checkpoint()?;
    if input.injected.len() > MAX_INJECTED_ITEMS {
        return Err(invalid("injected has too many items"));
    }
    let mut injected = Vec::with_capacity(input.injected.len());
    for (index, item) in input.injected.iter().enumerate() {
        injected.push(normalize_injected_item(item, index)?);
    }
    let task_id = optional_ref(input.task_id.as_deref(), "taskId")?;
    let session_id = optional_ref(input.session_id.as_deref(), "sessionId")?;
    let turn = optional_nonnegative(input.turn, "turn")?;
    let step = optional_nonnegative(input.step, "step")?;
    if let Some(query) = &input.query {
        if query.chars().count() > 2_000 {
            return Err(invalid("query must be a bounded string when supplied"));
        }
    }
    let query_hash = match &input.query {
        Some(query) if !query.is_empty() => Some(hash_text(query)),
        _ => match &input.query_hash {
            Some(value) if !value.trim().is_empty() && value.chars().count() <= 128 => Some(value.trim().to_string()),
            Some(_) => return Err(invalid("queryHash must be a bounded non-empty string")),
            None => None,
        },
    };
    let policy_version = match &input.policy_version {
        Some(value) => bounded_ref(value, "policyVersion")?,
        None => RECALL_POLICY_VERSION.to_string(),
    };
    let rendered_chars = input.rendered_chars.unwrap_or_else(|| injected.iter().map(|item| item.rendered_chars.unwrap_or(0)).sum());
    let scope = resolve_receipt_scope(conn, input.scope.as_ref(), task_id.as_deref(), session_id.as_deref(), ctx)?;
    let now = timeutil::format_iso(runtime.clock_now()?);
    let mut ids = runtime.ids();
    let recall_event_id = ids.next()?;
    let receipt = RecallReceipt {
        recall_event_id,
        scope,
        task_id,
        session_id,
        turn,
        step,
        surface: input.surface,
        query_hash,
        policy_version,
        injected,
        rendered_chars,
        budget_chars: input.budget_chars,
        created_at: now,
    };
    insert_recall_receipt(conn, &receipt)?;
    Ok(receipt)
}

/// Record a receipt from the real result of a recall call. The injected version ids point at the
/// commitment's latest immutable revision snapshot.
pub(crate) fn record_recall_receipt_from_items(
    conn: &Connection,
    context: &RecallReceiptContext,
    items: &[MemoryRecord],
    world_predictions: &[WorldRecallPrediction],
    query: &str,
    rendered_chars: u32,
    budget_chars: Option<u32>,
    ctx: &CallCtx,
    runtime: CallRuntime,
    control: &JobControl,
) -> Result<RecallReceipt, DomainErrorInfo> {
    control.checkpoint()?;
    let task_id = optional_ref(context.task_id.as_deref(), "taskId")?;
    let session_id = optional_ref(context.session_id.as_deref(), "sessionId")?;
    let turn = optional_nonnegative(context.turn, "turn")?;
    let step = optional_nonnegative(context.step, "step")?;
    let scope = resolve_receipt_scope(conn, context.scope.as_ref(), task_id.as_deref(), session_id.as_deref(), ctx)?;
    let now = timeutil::format_iso(runtime.clock_now()?);
    let mut ids = runtime.ids();
    let recall_event_id = ids.next()?;
    let policy_version = match &context.policy_version {
        Some(value) => bounded_ref(value, "policyVersion")?,
        None => RECALL_POLICY_VERSION.to_string(),
    };
    let mut injected = Vec::with_capacity(items.len());
    for (index, item) in items.iter().enumerate() {
        let version_id = version_ref(conn, &item.id)?;
        injected.push(RecallInjectedItem {
            logical_id: item.id.clone(),
            version_id,
            record_kind: Some(plain(&item.kind)),
            rank: (index + 1) as u32,
            score: None,
            tokens: Some(crate::retrieval::fts::estimate_tokens(&item.excerpt)),
            region: Some("recall".to_string()),
            rendered_chars: Some(item.excerpt.chars().count() as u32),
        });
    }
    for (index, prediction) in world_predictions.iter().enumerate() {
        injected.push(RecallInjectedItem {
            logical_id: prediction.prediction_id.clone(),
            version_id: prediction.prediction_id.clone(),
            record_kind: Some("world_prediction".to_string()),
            rank: (items.len() + index + 1) as u32,
            score: None,
            tokens: Some(crate::retrieval::fts::estimate_tokens(&prediction.text)),
            region: Some("world_injection".to_string()),
            rendered_chars: Some(prediction.chars),
        });
    }
    let receipt = RecallReceipt {
        recall_event_id,
        scope,
        task_id,
        session_id,
        turn,
        step,
        surface: context.surface,
        query_hash: if query.is_empty() { None } else { Some(hash_text(query)) },
        policy_version,
        injected,
        rendered_chars,
        budget_chars,
        created_at: now,
    };
    insert_recall_receipt(conn, &receipt)?;
    Ok(receipt)
}

fn load_receipts(conn: &Connection) -> Result<Vec<RecallReceipt>, DomainErrorInfo> {
    let mut statement = conn
        .prepare("SELECT id, task_id, session_id, turn, step, surface, query_hash, policy_version, injected_json, rendered_chars, budget_chars, scope_type, scope_id, created_at FROM recall_events ORDER BY created_at ASC, id ASC")
        .map_err(|err| db_read(&err))?;
    let rows = statement
        .query_map([], |row| {
            let surface: String = row.get(5)?;
            let injected_json: String = row.get(8)?;
            let scope_type: String = row.get(11)?;
            Ok(RecallReceipt {
                recall_event_id: row.get(0)?,
                task_id: row.get(1)?,
                session_id: row.get(2)?,
                turn: row.get(3)?,
                step: row.get(4)?,
                surface: parse_plain(&surface).unwrap_or(RecallSurface::MemorySearch),
                query_hash: row.get(6)?,
                policy_version: row.get(7)?,
                injected: serde_json::from_str(&injected_json).unwrap_or_default(),
                rendered_chars: row.get::<_, i64>(9)?.max(0) as u32,
                budget_chars: row.get::<_, Option<i64>>(10)?.map(|value| value.max(0) as u32),
                scope: ScopeRef { kind: parse_scope_kind(&scope_type), id: row.get(12)? },
                created_at: row.get(13)?,
            })
        })
        .map_err(|err| db_read(&err))?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(|err| db_read(&err))?);
    }
    Ok(out)
}

fn load_receipt(conn: &Connection, id: &str) -> Result<Option<RecallReceipt>, DomainErrorInfo> {
    Ok(load_receipts(conn)?.into_iter().find(|receipt| receipt.recall_event_id == id))
}

fn insert_memory_use(conn: &Connection, record: &MemoryUseRecord) -> Result<(), DomainErrorInfo> {
    conn.execute(
        "INSERT INTO memory_use(id, recall_event_id, logical_id, version_id, task_id, session_id, turn, step, use_kind, anchor_ref, reporter, confidence, self_reported, scope_type, scope_id, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)",
        params![
            record.id, record.recall_event_id, record.logical_id, record.version_id, record.task_id,
            record.session_id, record.turn, record.step, plain(&record.use_kind), record.anchor_ref,
            plain(&record.reporter), record.confidence, if record.self_reported { 1 } else { 0 },
            format!("{:?}", record.scope.kind).to_lowercase(), record.scope.id, record.created_at
        ],
    ).map_err(|err| db_write(&err))?;
    Ok(())
}

fn load_uses(conn: &Connection) -> Result<Vec<MemoryUseRecord>, DomainErrorInfo> {
    let mut statement = conn
        .prepare("SELECT id, recall_event_id, logical_id, version_id, task_id, session_id, turn, step, use_kind, anchor_ref, reporter, confidence, self_reported, scope_type, scope_id, created_at FROM memory_use ORDER BY created_at ASC, id ASC")
        .map_err(|err| db_read(&err))?;
    let rows = statement
        .query_map([], |row| {
            let use_kind: String = row.get(8)?;
            let reporter: String = row.get(10)?;
            let scope_type: String = row.get(13)?;
            let self_reported: i64 = row.get(12)?;
            Ok(MemoryUseRecord {
                id: row.get(0)?,
                recall_event_id: row.get(1)?,
                logical_id: row.get(2)?,
                version_id: row.get(3)?,
                task_id: row.get(4)?,
                session_id: row.get(5)?,
                turn: row.get(6)?,
                step: row.get(7)?,
                use_kind: parse_plain(&use_kind).unwrap_or(MemoryUseKind::ReadExpanded),
                anchor_ref: row.get(9)?,
                reporter: parse_plain(&reporter).unwrap_or(MemoryUseReporter::Tool),
                confidence: row.get(11)?,
                self_reported: self_reported != 0,
                scope: ScopeRef { kind: parse_scope_kind(&scope_type), id: row.get(14)? },
                created_at: row.get(15)?,
            })
        })
        .map_err(|err| db_read(&err))?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(|err| db_read(&err))?);
    }
    Ok(out)
}

fn slot_matches(left_task: Option<&str>, left_session: Option<&str>, left_turn: Option<i64>, right_task: Option<&str>, right_session: Option<&str>, right_turn: Option<i64>) -> bool {
    if left_task.is_some() && right_task.is_some() {
        return left_task == right_task;
    }
    if let (Some(left_session), Some(right_session)) = (left_session, right_session) {
        if left_session != right_session {
            return false;
        }
        return match (left_turn, right_turn) {
            (Some(left), Some(right)) => left == right,
            _ => left_turn.is_none() || right_turn.is_none(),
        };
    }
    false
}

fn find_exposed_receipt(conn: &Connection, ctx: &CallCtx, logical_id: &str, version_id: &str, task_id: Option<&str>, session_id: Option<&str>, turn: Option<i64>) -> Result<Option<RecallReceipt>, DomainErrorInfo> {
    let receipts = load_receipts(conn)?;
    for receipt in receipts {
        if !actor_can_read(conn, &ctx.actor, &receipt.scope) {
            continue;
        }
        if !slot_matches(task_id, session_id, turn, receipt.task_id.as_deref(), receipt.session_id.as_deref(), receipt.turn) {
            continue;
        }
        if receipt.injected.iter().any(|item| item.logical_id == logical_id && item.version_id == version_id) {
            return Ok(Some(receipt));
        }
    }
    Ok(None)
}

fn record_use(conn: &Connection, input: &MemoryUseInput, ctx: &CallCtx, runtime: CallRuntime, control: &JobControl) -> Result<MemoryUseResult, DomainErrorInfo> {
    control.checkpoint()?;
    let reporter = input.reporter.unwrap_or(MemoryUseReporter::Tool);
    if let Some(confidence) = input.confidence {
        if !confidence.is_finite() || !(0.0..=1.0).contains(&confidence) {
            return Err(invalid("confidence must be between 0 and 1"));
        }
    }
    let confidence = input.confidence.unwrap_or(if reporter == MemoryUseReporter::Model { 0.5 } else { 1.0 });
    let anchor_ref = optional_ref(input.anchor_ref.as_deref(), "anchorRef")?;
    if matches!(input.use_kind, MemoryUseKind::Cited | MemoryUseKind::Applied) && anchor_ref.is_none() {
        return Err(invalid("cited and applied memory use require a concrete anchorRef"));
    }
    let explicit_logical = optional_ref(input.logical_id.as_deref(), "logicalId")?;
    let explicit_version = optional_ref(input.version_id.as_deref(), "versionId")?;
    if explicit_logical.is_some() != explicit_version.is_some() {
        return Err(invalid("logicalId and versionId must be supplied together"));
    }
    let explicit_recall = optional_ref(input.recall_event_id.as_deref(), "recallEventId")?;
    let explicit_task = optional_ref(input.task_id.as_deref(), "taskId")?;
    let explicit_session = optional_ref(input.session_id.as_deref(), "sessionId")?;
    let explicit_turn = optional_nonnegative(input.turn, "turn")?;
    let explicit_step = optional_nonnegative(input.step, "step")?;
    let mut logical_id = explicit_logical.clone();
    let mut version_id = explicit_version.clone();
    let target_receipt: RecallReceipt;
    if let Some(recall_id) = &explicit_recall {
        let Some(receipt) = load_receipt(conn, recall_id)? else {
            return Ok(MemoryUseResult { recorded: false, code: Some("MEMORY_USE_NOT_EXPOSED".to_string()), reason: Some("recall receipt not found".to_string()), r#use: None });
        };
        if !actor_can_write(conn, &ctx.actor, &receipt.scope) {
            return Ok(MemoryUseResult { recorded: false, code: Some("MEMORY_USE_NOT_EXPOSED".to_string()), reason: Some("recall receipt not found".to_string()), r#use: None });
        }
        if logical_id.is_none() || version_id.is_none() {
            if receipt.injected.len() != 1 {
                return Err(invalid("logicalId and versionId are required when a receipt rendered multiple items"));
            }
            logical_id = Some(receipt.injected[0].logical_id.clone());
            version_id = Some(receipt.injected[0].version_id.clone());
        }
        let logical = logical_id.as_deref().unwrap_or_default();
        let version = version_id.as_deref().unwrap_or_default();
        if !receipt.injected.iter().any(|item| item.logical_id == logical && item.version_id == version) {
            return Ok(MemoryUseResult { recorded: false, code: Some("MEMORY_USE_NOT_EXPOSED".to_string()), reason: Some("this id@version was not rendered on the referenced recall receipt".to_string()), r#use: None });
        }
        target_receipt = receipt;
    } else {
        let (Some(logical), Some(version)) = (logical_id.as_deref(), version_id.as_deref()) else {
            return Err(invalid("logicalId and versionId are required"));
        };
        if explicit_task.is_none() && explicit_session.is_none() {
            return Err(invalid("recallEventId or a task/session turn is required to attribute memory use"));
        }
        let Some(receipt) = find_exposed_receipt(conn, ctx, logical, version, explicit_task.as_deref(), explicit_session.as_deref(), explicit_turn)? else {
            return Ok(MemoryUseResult { recorded: false, code: Some("MEMORY_USE_NOT_EXPOSED".to_string()), reason: Some("no surface rendered this id@version in this turn".to_string()), r#use: None });
        };
        target_receipt = receipt;
    }
    let logical = logical_id.clone().unwrap_or_default();
    let version = version_id.clone().unwrap_or_default();
    let task_id = explicit_task.or_else(|| target_receipt.task_id.clone());
    let session_id = explicit_session.or_else(|| target_receipt.session_id.clone());
    let turn = explicit_turn.or(target_receipt.turn);
    let step = explicit_step.or(target_receipt.step);
    let existing = load_uses(conn)?.into_iter().find(|record| record.recall_event_id == target_receipt.recall_event_id && record.logical_id == logical && record.version_id == version && record.use_kind == input.use_kind && record.anchor_ref == anchor_ref);
    if let Some(existing) = existing {
        return Ok(MemoryUseResult { recorded: true, code: Some("MEMORY_USE_ALREADY_RECORDED".to_string()), reason: None, r#use: Some(existing) });
    }
    let now = timeutil::format_iso(runtime.clock_now()?);
    let mut ids = runtime.ids();
    let record = MemoryUseRecord {
        id: ids.next()?,
        recall_event_id: target_receipt.recall_event_id.clone(),
        logical_id: logical,
        version_id: version,
        task_id,
        session_id,
        turn,
        step,
        use_kind: input.use_kind,
        anchor_ref,
        reporter,
        confidence,
        self_reported: reporter == MemoryUseReporter::Model,
        scope: target_receipt.scope.clone(),
        created_at: now,
    };
    insert_memory_use(conn, &record)?;
    Ok(MemoryUseResult { recorded: true, code: None, reason: None, r#use: Some(record) })
}

fn list_uses(conn: &Connection, filter: &MemoryUseFilter, ctx: &CallCtx) -> Result<Vec<MemoryUseRecord>, DomainErrorInfo> {
    let limit = filter.limit.unwrap_or(200).clamp(1, 5_000) as usize;
    let mut out: Vec<MemoryUseRecord> = load_uses(conn)?
        .into_iter()
        .filter(|record| actor_can_read(conn, &ctx.actor, &record.scope))
        .filter(|record| filter.recall_event_id.as_deref().is_none_or(|value| record.recall_event_id == value))
        .filter(|record| filter.task_id.as_deref().is_none_or(|value| record.task_id.as_deref() == Some(value)))
        .filter(|record| filter.session_id.as_deref().is_none_or(|value| record.session_id.as_deref() == Some(value)))
        .filter(|record| filter.turn.is_none_or(|value| record.turn == Some(value)))
        .filter(|record| filter.logical_id.as_deref().is_none_or(|value| record.logical_id == value))
        .filter(|record| filter.version_id.as_deref().is_none_or(|value| record.version_id == value))
        .filter(|record| filter.use_kind.is_none_or(|value| record.use_kind == value))
        .collect();
    out.truncate(limit);
    Ok(out)
}

fn effect_from_json(raw: &str) -> RecallEffectEvidence {
    serde_json::from_str(raw).unwrap_or(RecallEffectEvidence {
        estimand: RecallEstimand::Inclusion,
        design: RecallEffectDesign::None,
        estimate: None,
        ci: None,
        delta: None,
        mde: None,
        power: None,
        n: None,
        replay_ok: None,
        reset_ok: None,
        replay_failures: None,
        usage_coverage: None,
        itt: Some(true),
        noncompliance: None,
        instrument: None,
        exclusion_restriction: None,
        randomized: None,
        identified: false,
        causal: false,
        method: "none".to_string(),
        target_interpretation: math::estimand_interpretation(RecallEstimand::Inclusion).to_string(),
    })
}

fn load_attributions(conn: &Connection) -> Result<Vec<RecallAttribution>, DomainErrorInfo> {
    let mut statement = conn
        .prepare("SELECT id, task_id, session_id, turn, step, recall_event_id, logical_id, version_id, exposure, use_evidence, use_refs_json, use_anchors_json, self_reported_only, content_truth, effect_json, effect_label, effect_evidence, cause, memory_defect, usage_issue, credit_eligible, high_confidence, confidence, weak_update, soft_signal, cost_flag_json, outcome_ref, independence_key, independence, execution_context, counterfactual_run_id, verification_refs_json, outcome_class, method, rationale, scope_type, scope_id, created_at FROM recall_attributions ORDER BY created_at ASC, id ASC")
        .map_err(|err| db_read(&err))?;
    let rows = statement
        .query_map([], |row| {
            let use_evidence: String = row.get(9)?;
            let use_refs_json: String = row.get(10)?;
            let use_anchors_json: String = row.get(11)?;
            let content_truth: String = row.get(13)?;
            let effect_json: String = row.get(14)?;
            let effect_label: String = row.get(15)?;
            let effect_evidence: String = row.get(16)?;
            let cause: Option<String> = row.get(17)?;
            let soft_signal: Option<String> = row.get(24)?;
            let cost_flag_json: String = row.get(25)?;
            let execution_context: String = row.get(29)?;
            let verification_refs_json: String = row.get(31)?;
            let scope_type: String = row.get(35)?;
            let use_evidence = parse_plain::<RecallUseEvidence>(&use_evidence).unwrap_or(RecallUseEvidence::NoneObserved);
            let cost_flag: RecallCostFlag = serde_json::from_str(&cost_flag_json).unwrap_or(RecallCostFlag { cost_flag: false, tokens: None, exposed: true, observed_use: false });
            let effect_label = parse_plain::<RecallEffectLabel>(&effect_label).unwrap_or(RecallEffectLabel::Unknown);
            let effect_evidence = parse_plain::<RecallEffectEvidenceLevel>(&effect_evidence).unwrap_or(RecallEffectEvidenceLevel::None);
            Ok(RecallAttribution {
                id: row.get(0)?,
                task_id: row.get(1)?,
                session_id: row.get(2)?,
                turn: row.get(3)?,
                step: row.get(4)?,
                recall_event_id: row.get(5)?,
                logical_id: row.get(6)?,
                version_id: row.get(7)?,
                exposure: row.get::<_, i64>(8)? != 0,
                r#use: RecallUseSummary {
                    use_evidence,
                    observed_use: use_evidence != RecallUseEvidence::NoneObserved,
                    use_refs: serde_json::from_str(&use_refs_json).unwrap_or_default(),
                    anchors: serde_json::from_str(&use_anchors_json).unwrap_or_default(),
                    self_reported_only: row.get::<_, i64>(12)? != 0,
                },
                content_truth: parse_plain(&content_truth).unwrap_or(RecallContentTruth::Unverified),
                effect: effect_from_json(&effect_json),
                effect_label,
                effect_evidence,
                cause: cause.and_then(|value| parse_plain(&value)),
                memory_defect: row.get::<_, i64>(18)? != 0,
                usage_issue: row.get::<_, i64>(19)? != 0,
                credit_eligible: row.get::<_, i64>(20)? != 0,
                high_confidence: row.get::<_, i64>(21)? != 0,
                confidence: row.get(22)?,
                weak_update: row.get::<_, i64>(23)? != 0,
                soft_signal: soft_signal.and_then(|value| parse_plain(&value)),
                cost_flag,
                outcome_ref: row.get(26)?,
                independence_key: row.get(27)?,
                independence: row.get(28)?,
                execution_context: parse_plain(&execution_context).unwrap_or(RecallExecutionContext::Online),
                counterfactual_run_id: row.get(30)?,
                verification_refs: serde_json::from_str(&verification_refs_json).unwrap_or_default(),
                outcome_class: row.get(32)?,
                method: row.get(33)?,
                rationale: row.get(34)?,
                scope: ScopeRef { kind: parse_scope_kind(&scope_type), id: row.get(36)? },
                created_at: row.get(37)?,
            })
        })
        .map_err(|err| db_read(&err))?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(|err| db_read(&err))?);
    }
    Ok(out)
}

fn insert_attribution(conn: &Connection, record: &RecallAttribution) -> Result<(), DomainErrorInfo> {
    let effect_json = serde_json::to_string(&record.effect).map_err(|_| invalid("recall attribution effect is invalid"))?;
    let use_refs_json = serde_json::to_string(&record.r#use.use_refs).unwrap_or_else(|_| "[]".to_string());
    let use_anchors_json = serde_json::to_string(&record.r#use.anchors).unwrap_or_else(|_| "[]".to_string());
    let cost_flag_json = serde_json::to_string(&record.cost_flag).unwrap_or_else(|_| "{}".to_string());
    let verification_refs_json = serde_json::to_string(&record.verification_refs).unwrap_or_else(|_| "[]".to_string());
    conn.execute(
        "INSERT INTO recall_attributions(id, task_id, session_id, turn, step, recall_event_id, logical_id, version_id, exposure, use_evidence, use_refs_json, use_anchors_json, self_reported_only, content_truth, effect_json, effect_label, effect_evidence, cause, memory_defect, usage_issue, credit_eligible, high_confidence, confidence, weak_update, soft_signal, cost_flag_json, outcome_ref, independence_key, independence, execution_context, counterfactual_run_id, verification_refs_json, outcome_class, method, rationale, scope_type, scope_id, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24, ?25, ?26, ?27, ?28, ?29, ?30, ?31, ?32, ?33, ?34, ?35, ?36, ?37, ?38)",
        params![
            record.id, record.task_id, record.session_id, record.turn, record.step, record.recall_event_id,
            record.logical_id, record.version_id, if record.exposure { 1 } else { 0 }, plain(&record.r#use.use_evidence),
            use_refs_json, use_anchors_json, if record.r#use.self_reported_only { 1 } else { 0 },
            plain(&record.content_truth), effect_json, plain(&record.effect_label), plain(&record.effect_evidence),
            record.cause.as_ref().map(plain), if record.memory_defect { 1 } else { 0 }, if record.usage_issue { 1 } else { 0 },
            if record.credit_eligible { 1 } else { 0 }, if record.high_confidence { 1 } else { 0 }, record.confidence,
            if record.weak_update { 1 } else { 0 }, record.soft_signal.as_ref().map(plain), cost_flag_json,
            record.outcome_ref, record.independence_key, record.independence, plain(&record.execution_context),
            record.counterfactual_run_id, verification_refs_json, record.outcome_class, record.method, record.rationale,
            format!("{:?}", record.scope.kind).to_lowercase(), record.scope.id, record.created_at
        ],
    ).map_err(|err| db_write(&err))?;
    Ok(())
}

fn load_counterfactual_runs(conn: &Connection) -> Result<Vec<CounterfactualRun>, DomainErrorInfo> {
    let mut statement = conn
        .prepare("SELECT id, target_memory_version, task_id, checkpoint_ref, harness_version, policy_config_hash, model_version, seed, replicates, reset_ok, replay_ok, replay_failures, temperature, tool_sandbox, task_snapshot_hash, memory_snapshot_hash, outcome_diff, ci_json, write_frozen, estimand, design, effect_evidence, causal, online_use, irreversible_actions, replay_attempted, snapshot_restored, status, scope_type, scope_id, created_at FROM counterfactual_runs ORDER BY created_at ASC, id ASC")
        .map_err(|err| db_read(&err))?;
    let rows = statement
        .query_map([], |row| {
            let ci_json: Option<String> = row.get(17)?;
            let estimand: String = row.get(19)?;
            let design: String = row.get(20)?;
            let effect_evidence: String = row.get(21)?;
            let scope_type: String = row.get(28)?;
            Ok(CounterfactualRun {
                id: row.get(0)?,
                target_memory_version: row.get(1)?,
                task_id: row.get(2)?,
                checkpoint_ref: row.get(3)?,
                harness_version: row.get(4)?,
                policy_config_hash: row.get(5)?,
                model_version: row.get(6)?,
                seed: row.get(7)?,
                replicates: row.get::<_, i64>(8)?.max(0) as u32,
                reset_ok: row.get::<_, i64>(9)? != 0,
                replay_ok: row.get::<_, i64>(10)? != 0,
                replay_failures: row.get::<_, i64>(11)?.max(0) as u32,
                temperature: row.get(12)?,
                tool_sandbox: row.get(13)?,
                task_snapshot_hash: row.get(14)?,
                memory_snapshot_hash: row.get(15)?,
                outcome_diff: row.get(16)?,
                ci: ci_json.and_then(|raw| serde_json::from_str(&raw).ok()),
                write_frozen: row.get::<_, i64>(18)? != 0,
                estimand: parse_plain(&estimand).unwrap_or(RecallEstimand::Inclusion),
                design: parse_plain(&design).unwrap_or(RecallEffectDesign::Observational),
                effect_evidence: parse_plain(&effect_evidence).unwrap_or(CounterfactualEffectEvidence::Observational),
                causal: row.get::<_, i64>(22)? != 0,
                online_use: row.get(23)?,
                irreversible_actions: row.get::<_, i64>(24)?.max(0) as u32,
                replay_attempted: row.get::<_, i64>(25)? != 0,
                snapshot_restored: row.get::<_, i64>(26)? != 0,
                status: row.get(27)?,
                scope: ScopeRef { kind: parse_scope_kind(&scope_type), id: row.get(29)? },
                created_at: row.get(30)?,
            })
        })
        .map_err(|err| db_read(&err))?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(|err| db_read(&err))?);
    }
    Ok(out)
}

fn insert_counterfactual_run(conn: &Connection, record: &CounterfactualRun) -> Result<(), DomainErrorInfo> {
    let ci_json = record.ci.as_ref().and_then(|ci| serde_json::to_string(ci).ok());
    conn.execute(
        "INSERT INTO counterfactual_runs(id, target_memory_version, task_id, checkpoint_ref, harness_version, policy_config_hash, model_version, seed, replicates, reset_ok, replay_ok, replay_failures, temperature, tool_sandbox, task_snapshot_hash, memory_snapshot_hash, outcome_diff, ci_json, write_frozen, estimand, design, effect_evidence, causal, online_use, irreversible_actions, replay_attempted, snapshot_restored, status, scope_type, scope_id, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24, ?25, ?26, ?27, ?28, ?29, ?30, ?31)",
        params![
            record.id, record.target_memory_version, record.task_id, record.checkpoint_ref, record.harness_version,
            record.policy_config_hash, record.model_version, record.seed, record.replicates as i64,
            if record.reset_ok { 1 } else { 0 }, if record.replay_ok { 1 } else { 0 }, record.replay_failures as i64,
            record.temperature, record.tool_sandbox, record.task_snapshot_hash, record.memory_snapshot_hash,
            record.outcome_diff, ci_json, if record.write_frozen { 1 } else { 0 }, plain(&record.estimand),
            plain(&record.design), plain(&record.effect_evidence), if record.causal { 1 } else { 0 },
            record.online_use, record.irreversible_actions as i64, if record.replay_attempted { 1 } else { 0 },
            if record.snapshot_restored { 1 } else { 0 }, record.status,
            format!("{:?}", record.scope.kind).to_lowercase(), record.scope.id, record.created_at
        ],
    ).map_err(|err| db_write(&err))?;
    Ok(())
}

fn load_credits(conn: &Connection) -> Result<Vec<MemoryCreditRecord>, DomainErrorInfo> {
    let mut statement = conn
        .prepare("SELECT id, memory_version_id, logical_id, attribution_id, outcome_ref, task_id, signal, polarity, weight, share, independence, credit, attribution_evidence, method, cause, independence_key, shared_credit, confidence_reduction, context, rationale, scope_type, scope_id, created_at FROM memory_credit ORDER BY created_at ASC, id ASC")
        .map_err(|err| db_read(&err))?;
    let rows = statement
        .query_map([], |row| {
            let signal: String = row.get(6)?;
            let attribution_evidence: String = row.get(12)?;
            let method: String = row.get(13)?;
            let cause: Option<String> = row.get(14)?;
            let context: String = row.get(18)?;
            let scope_type: String = row.get(20)?;
            Ok(MemoryCreditRecord {
                id: row.get(0)?,
                memory_version_id: row.get(1)?,
                logical_id: row.get(2)?,
                attribution_id: row.get(3)?,
                outcome_ref: row.get(4)?,
                task_id: row.get(5)?,
                signal: parse_plain(&signal).unwrap_or(MemoryCreditSignal::Supported),
                polarity: row.get(7)?,
                weight: row.get(8)?,
                share: row.get(9)?,
                independence: row.get(10)?,
                credit: row.get(11)?,
                attribution_evidence: parse_plain(&attribution_evidence).unwrap_or(RecallEffectEvidenceLevel::None),
                method: parse_plain(&method).unwrap_or(MemoryCreditMethod::UseAnchors),
                cause: cause.and_then(|value| parse_plain(&value)),
                independence_key: row.get(15)?,
                shared_credit: row.get::<_, i64>(16)? != 0,
                confidence_reduction: row.get(17)?,
                context: parse_plain(&context).unwrap_or(RecallExecutionContext::Online),
                rationale: row.get(19)?,
                scope: ScopeRef { kind: parse_scope_kind(&scope_type), id: row.get(21)? },
                created_at: row.get(22)?,
            })
        })
        .map_err(|err| db_read(&err))?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(|err| db_read(&err))?);
    }
    Ok(out)
}

fn insert_credit(conn: &Connection, record: &MemoryCreditRecord) -> Result<(), DomainErrorInfo> {
    conn.execute(
        "INSERT INTO memory_credit(id, memory_version_id, logical_id, attribution_id, outcome_ref, task_id, signal, polarity, weight, share, independence, credit, attribution_evidence, method, cause, independence_key, shared_credit, confidence_reduction, context, rationale, scope_type, scope_id, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23)",
        params![
            record.id, record.memory_version_id, record.logical_id, record.attribution_id, record.outcome_ref,
            record.task_id, plain(&record.signal), record.polarity, record.weight, record.share, record.independence,
            record.credit, plain(&record.attribution_evidence), plain(&record.method),
            record.cause.as_ref().map(plain), record.independence_key,
            if record.shared_credit { 1 } else { 0 }, record.confidence_reduction, plain(&record.context),
            record.rationale, format!("{:?}", record.scope.kind).to_lowercase(), record.scope.id, record.created_at
        ],
    ).map_err(|err| db_write(&err))?;
    Ok(())
}

fn record_attribution(conn: &Connection, input: &RecallAttributionInput, ctx: &CallCtx, runtime: CallRuntime, control: &JobControl) -> Result<RecallAttribution, DomainErrorInfo> {
    control.checkpoint()?;
    let recall_event_id = bounded_ref(&input.recall_event_id, "recallEventId")?;
    let Some(receipt) = load_receipt(conn, &recall_event_id)? else {
        return Err(invalid("recall receipt not found"));
    };
    if !actor_can_write(conn, &ctx.actor, &receipt.scope) {
        return Err(invalid("recall receipt not found"));
    }
    let mut logical_id = optional_ref(input.logical_id.as_deref(), "logicalId")?;
    let mut version_id = optional_ref(input.version_id.as_deref(), "versionId")?;
    if logical_id.is_some() != version_id.is_some() {
        return Err(invalid("logicalId and versionId must be supplied together"));
    }
    if logical_id.is_none() || version_id.is_none() {
        if receipt.injected.len() != 1 {
            return Err(invalid("logicalId and versionId are required for a multi-item receipt"));
        }
        logical_id = Some(receipt.injected[0].logical_id.clone());
        version_id = Some(receipt.injected[0].version_id.clone());
    }
    let logical_id = logical_id.unwrap();
    let version_id = version_id.unwrap();
    let Some(exposed_item) = receipt.injected.iter().find(|item| item.logical_id == logical_id && item.version_id == version_id) else {
        return Err(invalid("attribution requires an id@version rendered on the receipt"));
    };
    let content_truth = input.content_truth.unwrap_or(RecallContentTruth::Unverified);
    let counterfactual_run_id = optional_ref(input.counterfactual_run_id.as_deref(), "counterfactualRunId")?;
    let execution_context = match input.execution_context {
        Some(value) => if counterfactual_run_id.is_some() { RecallExecutionContext::Offline } else { value },
        None => if counterfactual_run_id.is_some() { RecallExecutionContext::Offline } else { RecallExecutionContext::Online },
    };
    let mut counterfactual_qualified: Option<bool> = None;
    let mut counterfactual_run: Option<CounterfactualRun> = None;
    if let Some(run_id) = &counterfactual_run_id {
        let Some(run) = load_counterfactual_runs(conn)?.into_iter().find(|run| run.id == *run_id) else {
            return Err(invalid("counterfactual run not found"));
        };
        if !actor_can_read(conn, &ctx.actor, &run.scope) {
            return Err(invalid("counterfactual run not found"));
        }
        counterfactual_qualified = Some(run.causal && run.reset_ok && run.replay_ok && run.replay_failures == 0 && run.irreversible_actions == 0);
        counterfactual_run = Some(run);
    }
    let mut effect_input = input.effect.clone().unwrap_or_default();
    if let Some(run) = &counterfactual_run {
        if effect_input.design.is_none() { effect_input.design = Some(run.design); }
        if effect_input.estimand.is_none() { effect_input.estimand = Some(run.estimand); }
        if effect_input.reset_ok.is_none() { effect_input.reset_ok = Some(run.reset_ok); }
        if effect_input.replay_ok.is_none() { effect_input.replay_ok = Some(run.replay_ok); }
        if effect_input.replay_failures.is_none() { effect_input.replay_failures = Some(run.replay_failures as f64); }
        if effect_input.ci.is_none() {
            if let Some(ci) = &run.ci {
                effect_input.ci = Some(RecallCredibleIntervalInput::Pair([ci.low, ci.high]));
            }
        }
    }
    let effect = math::qualify_effect(Some(&effect_input), execution_context, counterfactual_qualified)?;
    let verification = math::normalize_verification(input.verification.as_ref())?;
    let soft = input.soft == Some(true) || input.judge_only == Some(true)
        || verification.as_ref().is_some_and(|value| matches!(value.source, RecallVerificationSource::Judge | RecallVerificationSource::Soft));
    let cause = input.cause;
    let task_id = optional_ref(input.task_id.as_deref(), "taskId")?.or_else(|| receipt.task_id.clone());
    let session_id = optional_ref(input.session_id.as_deref(), "sessionId")?.or_else(|| receipt.session_id.clone());
    let turn = optional_nonnegative(input.turn, "turn")?.or(receipt.turn);
    let step = optional_nonnegative(input.step, "step")?.or(receipt.step);
    let independence = input.independence.unwrap_or(1.0);
    if !independence.is_finite() || independence <= 0.0 || independence > 1.0 {
        return Err(invalid("independence must be in (0, 1]"));
    }
    let independence_key = optional_ref(input.independence_key.as_deref(), "independenceKey")?
        .or_else(|| task_id.clone())
        .or_else(|| session_id.clone())
        .unwrap_or_else(|| "unscoped-task".to_string());
    let outcome_ref = optional_ref(input.outcome_ref.as_deref(), "outcomeRef")?.or_else(|| verification.as_ref().and_then(|value| value.r#ref.clone()));
    let outcome_class = match &input.outcome_class {
        Some(value) => {
            let trimmed = value.trim();
            if trimmed.is_empty() || trimmed.chars().count() > 64 {
                return Err(invalid("outcomeClass is invalid"));
            }
            Some(trimmed.to_string())
        }
        None => None,
    };
    let mut verification_refs: Vec<String> = Vec::new();
    if let Some(refs) = &input.verification_refs {
        if refs.len() > 64 {
            return Err(invalid("verificationRefs must be an array of bounded refs"));
        }
        for entry in refs {
            verification_refs.push(bounded_ref(entry, "verificationRef")?);
        }
    }
    if let Some(reference) = verification.as_ref().and_then(|value| value.r#ref.clone()) {
        if !verification_refs.contains(&reference) {
            verification_refs.push(reference);
        }
    }
    let all_uses = load_uses(conn)?;
    let mut uses: Vec<MemoryUseRecord> = all_uses.into_iter().filter(|record| {
        actor_can_read(conn, &ctx.actor, &record.scope)
            && slot_matches(task_id.as_deref(), session_id.as_deref(), turn, record.task_id.as_deref(), record.session_id.as_deref(), record.turn)
            && record.logical_id == logical_id && record.version_id == version_id
    }).collect();
    if uses.is_empty() {
        uses = load_uses(conn)?.into_iter().filter(|record| record.recall_event_id == recall_event_id && record.logical_id == logical_id && record.version_id == version_id && actor_can_read(conn, &ctx.actor, &record.scope)).collect();
    }
    let mut use_evidence = RecallUseEvidence::NoneObserved;
    for record in &uses {
        let candidate = RecallUseEvidence::from_kind(record.use_kind);
        if candidate.strength() > use_evidence.strength() {
            use_evidence = candidate;
        }
    }
    let observed_use = use_evidence != RecallUseEvidence::NoneObserved;
    let self_reported_only = !uses.is_empty() && uses.iter().all(|record| record.self_reported);
    let anchors: Vec<String> = uses.iter().filter_map(|record| record.anchor_ref.clone()).collect::<BTreeSet<_>>().into_iter().collect();
    let use_summary = RecallUseSummary {
        use_evidence,
        observed_use,
        use_refs: uses.iter().map(|record| record.id.clone()).collect(),
        anchors,
        self_reported_only,
    };
    let cost_flag = RecallCostFlag { cost_flag: !observed_use, tokens: exposed_item.tokens, exposed: true, observed_use };
    let classification = math::classify_attribution(use_evidence, content_truth, verification.as_ref(), &effect, cause, soft);
    let method = if classification.weak_update {
        format!("weak:{}", verification.as_ref().map(|value| plain(&value.source)).unwrap_or_else(|| "soft".to_string()))
    } else if classification.effect_evidence == RecallEffectEvidenceLevel::Interventional {
        effect.method.clone()
    } else if classification.effect_evidence == RecallEffectEvidenceLevel::Evidential {
        "evidential-hard-verification".to_string()
    } else if classification.effect_evidence == RecallEffectEvidenceLevel::Associational {
        "observational-association".to_string()
    } else {
        effect.method.clone()
    };
    let now = timeutil::format_iso(runtime.clock_now()?);
    let mut ids = runtime.ids();
    let record = RecallAttribution {
        id: ids.next()?,
        scope: receipt.scope.clone(),
        task_id,
        session_id,
        turn,
        step,
        recall_event_id,
        logical_id,
        version_id,
        exposure: true,
        r#use: use_summary,
        content_truth,
        effect,
        effect_label: classification.effect_label,
        effect_evidence: classification.effect_evidence,
        cause: classification.cause,
        memory_defect: classification.memory_defect,
        usage_issue: classification.usage_issue,
        credit_eligible: classification.credit_eligible,
        high_confidence: classification.high_confidence,
        confidence: classification.confidence,
        weak_update: classification.weak_update,
        soft_signal: classification.soft_signal,
        cost_flag,
        outcome_ref,
        independence_key,
        independence,
        execution_context,
        counterfactual_run_id,
        verification_refs,
        outcome_class,
        method,
        rationale: classification.rationale,
        created_at: now,
    };
    insert_attribution(conn, &record)?;
    Ok(record)
}

fn list_attributions(conn: &Connection, filter: &RecallAttributionFilter, ctx: &CallCtx) -> Result<Vec<RecallAttribution>, DomainErrorInfo> {
    let limit = filter.limit.unwrap_or(200).clamp(1, 5_000) as usize;
    let mut out: Vec<RecallAttribution> = load_attributions(conn)?
        .into_iter()
        .filter(|record| actor_can_read(conn, &ctx.actor, &record.scope))
        .filter(|record| filter.recall_event_id.as_deref().is_none_or(|value| record.recall_event_id == value))
        .filter(|record| filter.task_id.as_deref().is_none_or(|value| record.task_id.as_deref() == Some(value)))
        .filter(|record| filter.session_id.as_deref().is_none_or(|value| record.session_id.as_deref() == Some(value)))
        .filter(|record| filter.logical_id.as_deref().is_none_or(|value| record.logical_id == value))
        .filter(|record| filter.memory_version_id.as_deref().is_none_or(|value| record.version_id == value))
        .filter(|record| filter.version_id.as_deref().is_none_or(|value| record.version_id == value))
        .filter(|record| filter.outcome_ref.as_deref().is_none_or(|value| record.outcome_ref.as_deref() == Some(value)))
        .filter(|record| filter.effect_label.is_none_or(|value| record.effect_label == value))
        .filter(|record| filter.effect_evidence.is_none_or(|value| record.effect_evidence == value))
        .filter(|record| filter.execution_context.is_none_or(|value| record.execution_context == value))
        .collect();
    out.truncate(limit);
    Ok(out)
}

fn record_counterfactual_run(conn: &Connection, input: &CounterfactualRunInput, ctx: &CallCtx, runtime: CallRuntime, control: &JobControl) -> Result<CounterfactualRun, DomainErrorInfo> {
    control.checkpoint()?;
    if input.write_frozen != Some(true) {
        return Err(invalid("offline counterfactual runs require writeFrozen=true"));
    }
    let target_memory_version = bounded_ref(&input.target_memory_version, "targetMemoryVersion")?;
    let task_id = bounded_ref(&input.task_id, "taskId")?;
    let harness_version = bounded_ref(&input.harness_version, "harnessVersion")?;
    let policy_config_hash = bounded_ref(&input.policy_config_hash, "policyConfigHash")?;
    let model_version = bounded_ref(&input.model_version, "modelVersion")?;
    let tool_sandbox = bounded_ref(&input.tool_sandbox, "toolSandbox")?;
    let task_snapshot_hash = bounded_ref(&input.task_snapshot_hash, "taskSnapshotHash")?;
    let memory_snapshot_hash = bounded_ref(&input.memory_snapshot_hash, "memorySnapshotHash")?;
    if input.replicates == 0 {
        return Err(invalid("replicates must be a positive integer"));
    }
    if !input.temperature.is_finite() || input.temperature < 0.0 {
        return Err(invalid("temperature must be a finite non-negative number"));
    }
    let replay_failures = input.replay_failures.unwrap_or(0);
    let irreversible_actions = input.irreversible_actions.unwrap_or(0);
    let replay_ok = if irreversible_actions > 0 {
        false
    } else if let Some(value) = input.replay_ok {
        value && replay_failures == 0
    } else {
        false
    };
    let replay_attempted = if irreversible_actions > 0 { false } else { input.replay_attempted.unwrap_or(true) };
    let snapshot_restored = input.snapshot_restored.unwrap_or(input.reset_ok);
    let design = input.design.unwrap_or(RecallEffectDesign::PairedAblation);
    let estimand = input.estimand.unwrap_or(RecallEstimand::Inclusion);
    let causal_design = matches!(design, RecallEffectDesign::Randomized | RecallEffectDesign::PairedAblation | RecallEffectDesign::Interventional);
    let causal = causal_design && input.reset_ok && replay_ok && replay_failures == 0 && irreversible_actions == 0 && estimand != RecallEstimand::Use;
    let requested = input.effect_evidence;
    let effect_evidence = if causal {
        match requested {
            None | Some(CounterfactualEffectEvidence::Interventional) => CounterfactualEffectEvidence::Interventional,
            Some(other) => other,
        }
    } else if requested == Some(CounterfactualEffectEvidence::Evidential) {
        CounterfactualEffectEvidence::Evidential
    } else {
        CounterfactualEffectEvidence::Observational
    };
    let ci = match &input.ci {
        Some(value) => {
            let (low, high, level) = value.bounds();
            if !low.is_finite() || !high.is_finite() || low > high {
                return Err(invalid("counterfactual ci is invalid"));
            }
            Some(CounterfactualCi { low, high, level })
        }
        None => None,
    };
    if let Some(diff) = input.outcome_diff {
        if !diff.is_finite() {
            return Err(invalid("outcomeDiff must be finite or null"));
        }
    }
    let scope = match &input.scope {
        Some(scope) => scope.clone(),
        None => ScopeRef { kind: ScopeKind::Task, id: task_id.clone() },
    };
    validate_scope(&scope)?;
    if !actor_can_write(conn, &ctx.actor, &scope) {
        return Err(forbidden("counterfactual run scope is not authorized"));
    }
    let status = match &input.status {
        Some(value) if !value.trim().is_empty() => value.trim().chars().take(128).collect::<String>(),
        _ => if causal { "completed".to_string() } else { "observational-only".to_string() },
    };
    let now = timeutil::format_iso(runtime.clock_now()?);
    let mut ids = runtime.ids();
    let record = CounterfactualRun {
        id: ids.next()?,
        target_memory_version,
        task_id,
        checkpoint_ref: optional_ref(input.checkpoint_ref.as_deref(), "checkpointRef")?,
        harness_version,
        policy_config_hash,
        model_version,
        seed: input.seed,
        replicates: input.replicates,
        reset_ok: input.reset_ok,
        replay_ok,
        replay_failures,
        temperature: input.temperature,
        tool_sandbox,
        task_snapshot_hash,
        memory_snapshot_hash,
        outcome_diff: input.outcome_diff,
        ci,
        write_frozen: true,
        estimand,
        design,
        effect_evidence,
        causal,
        online_use: "forbidden".to_string(),
        irreversible_actions,
        replay_attempted,
        snapshot_restored,
        status,
        scope,
        created_at: now,
    };
    insert_counterfactual_run(conn, &record)?;
    Ok(record)
}

fn list_counterfactual_runs(conn: &Connection, filter: &CounterfactualRunFilter, ctx: &CallCtx) -> Result<Vec<CounterfactualRun>, DomainErrorInfo> {
    let limit = filter.limit.unwrap_or(200).clamp(1, 5_000) as usize;
    let mut out: Vec<CounterfactualRun> = load_counterfactual_runs(conn)?
        .into_iter()
        .filter(|record| actor_can_read(conn, &ctx.actor, &record.scope))
        .filter(|record| filter.target_memory_version.as_deref().is_none_or(|value| record.target_memory_version == value))
        .filter(|record| filter.task_id.as_deref().is_none_or(|value| record.task_id == value))
        .collect();
    out.truncate(limit);
    Ok(out)
}

fn settle_outcome_credit(conn: &Connection, input: &RecallCreditSettlementInput, ctx: &CallCtx, now: &str, _ids: &mut crate::runtime::IdBag) -> Result<MemoryCreditSettlement, DomainErrorInfo> {
    let outcome_ref = bounded_ref(&input.outcome_ref, "outcomeRef")?;
    let execution_context = input.execution_context.unwrap_or(RecallExecutionContext::Online);
    let soft = input.soft == Some(true) || input.judge_only == Some(true);
    if let Some(value) = &input.outcome_class {
        if value.trim().is_empty() || value.chars().count() > 64 {
            return Err(invalid("outcomeClass is invalid"));
        }
    }
    let explicit_task_id = optional_ref(input.task_id.as_deref(), "taskId")?;
    let shared_coalition_shares = match &input.shared_coalition_shares {
        Some(shares) => {
            for value in shares.values() {
                if !value.is_finite() || *value < 0.0 {
                    return Err(invalid("coalition shares must be finite non-negative numbers"));
                }
            }
            Some(shares.clone())
        }
        None => None,
    };
    let all_attributions = load_attributions(conn)?;
    let mut attributions: Vec<RecallAttribution> = if let Some(ids) = &input.attribution_ids {
        if ids.len() > 1000 {
            return Err(invalid("attributionIds must be an array of bounded ids"));
        }
        let mut selected = Vec::new();
        for entry in ids {
            let id = bounded_ref(entry, "attributionId")?;
            let Some(row) = all_attributions.iter().find(|record| record.id == id) else {
                return Err(invalid("attribution not found"));
            };
            if !actor_can_write(conn, &ctx.actor, &row.scope) {
                return Err(invalid("attribution not found"));
            }
            selected.push(row.clone());
        }
        selected
    } else {
        all_attributions
            .iter()
            .filter(|record| record.outcome_ref.as_deref() == Some(outcome_ref.as_str()) && record.execution_context == execution_context)
            .filter(|record| explicit_task_id.as_deref().is_none_or(|value| record.task_id.as_deref() == Some(value)))
            .filter(|record| actor_can_write(conn, &ctx.actor, &record.scope))
            .cloned()
            .collect()
    };
    let scoped: Vec<RecallAttribution> = attributions.drain(..).filter(|record| record.execution_context == execution_context).collect();
    let existing: Vec<MemoryCreditRecord> = load_credits(conn)?.into_iter().filter(|record| record.outcome_ref == outcome_ref && record.context == execution_context && actor_can_write(conn, &ctx.actor, &record.scope)).collect();
    if !existing.is_empty() {
        let method = plain(&existing[0].method);
        let y = existing[0].polarity;
        return Ok(MemoryCreditSettlement {
            outcome_ref,
            y,
            method,
            credits: existing,
            skipped: Vec::new(),
            weak_only: false,
            execution_context,
            idempotent: true,
            skill_cascade: Vec::new(),
        });
    }
    if soft {
        return Ok(MemoryCreditSettlement {
            outcome_ref,
            y: 0,
            method: "weak-only".to_string(),
            credits: Vec::new(),
            skipped: scoped.iter().map(|record| MemoryCreditSkipped { logical_id: Some(record.logical_id.clone()), memory_version_id: Some(record.version_id.clone()), reason: "soft-or-judge-only-weak-update".to_string() }).collect(),
            weak_only: true,
            execution_context,
            idempotent: false,
            skill_cascade: Vec::new(),
        });
    }
    let hard_success = match input.hard_verified_success {
        Some(true) => true,
        Some(false) => false,
        None => input.outcome_class.as_deref() == Some("verified_success"),
    };
    let y_init = if hard_success {
        1
    } else if scoped.iter().any(|record| !record.weak_update && record.credit_eligible && record.effect_label == RecallEffectLabel::Misled && record.memory_defect && record.high_confidence) {
        -1
    } else {
        0
    };
    if y_init == 0 {
        return Ok(MemoryCreditSettlement {
            outcome_ref,
            y: 0,
            method: "none".to_string(),
            credits: Vec::new(),
            skipped: scoped.iter().map(|record| MemoryCreditSkipped { logical_id: Some(record.logical_id.clone()), memory_version_id: Some(record.version_id.clone()), reason: "outcome-not-credited".to_string() }).collect(),
            weak_only: false,
            execution_context,
            idempotent: false,
            skill_cascade: Vec::new(),
        });
    }
    let allocation = math::allocate_memory_credit(y_init, &scoped, input.preregistered_coalition == Some(true), shared_coalition_shares.as_ref());
    if allocation.entries.is_empty() {
        return Ok(MemoryCreditSettlement {
            outcome_ref,
            y: 0,
            method: "none".to_string(),
            credits: Vec::new(),
            skipped: allocation.skipped,
            weak_only: false,
            execution_context,
            idempotent: false,
            skill_cascade: Vec::new(),
        });
    }
    let mut credits = Vec::new();
    for entry in allocation.entries {
        let attribution = &entry.attribution;
        let id = format!("credit_{}", &hash_text(&format!("{}|{}|{}|{}", outcome_ref, attribution.id, plain(&execution_context), plain(&entry.signal)))[..24]);
        let record = MemoryCreditRecord {
            id,
            scope: attribution.scope.clone(),
            memory_version_id: attribution.version_id.clone(),
            logical_id: attribution.logical_id.clone(),
            attribution_id: attribution.id.clone(),
            outcome_ref: outcome_ref.clone(),
            task_id: explicit_task_id.clone().or_else(|| attribution.task_id.clone()),
            signal: entry.signal,
            polarity: y_init,
            weight: entry.weight,
            share: entry.share,
            independence: entry.independence,
            credit: entry.credit,
            attribution_evidence: attribution.effect_evidence,
            method: entry.method,
            cause: attribution.cause,
            independence_key: attribution.independence_key.clone(),
            shared_credit: entry.shared_credit,
            confidence_reduction: entry.confidence_reduction,
            context: attribution.execution_context,
            rationale: entry.rationale,
            created_at: now.to_string(),
        };
        insert_credit(conn, &record)?;
        credits.push(record);
    }
    // World prediction downstream: a credit allocated to an injected world prediction is linked
    // back to that prediction so prediction outcome credit is visible to the world domain.
    for credit in &credits {
        let is_prediction: bool = conn.query_row("SELECT EXISTS(SELECT 1 FROM world_predictions WHERE id = ?1)", [&credit.logical_id], |row| row.get::<_, i64>(0))
            .map(|value| value != 0).unwrap_or(false);
        if is_prediction {
            conn.execute(
                "INSERT OR IGNORE INTO world_prediction_credits(prediction_id, credit_id, outcome_ref, outcome_class, created_at) VALUES (?1, ?2, ?3, ?4, ?5)",
                params![credit.logical_id, credit.id, outcome_ref, Option::<String>::None, now],
            ).map_err(|err| db_write(&err))?;
        }
    }
    let mut skill_cascade = Vec::new();
    for credit in &credits {
        if credit.signal == MemoryCreditSignal::MisledMemoryDefect && credit.credit < 0.0 {
            let entries = crate::governance::skills::cascade_negative_credit(conn, &credit.logical_id, &credit.id, &outcome_ref, &now)?;
            skill_cascade.extend(entries);
        }
    }
    // Settled credit independently feeds the promotion ladder in the same Immediate transaction
    // (legacy memory-loop semantics): only a positive credit whose posterior clears the
    // promotion thresholds is `reuse_success`; a negative misled-memory-defect credit whose
    // posterior clears the degradation threshold is `negative_evidence`. Soft/judge-only and
    // neutral settlements never reach this branch and therefore never write evidence.
    let now_dt = timeutil::parse_iso(now).unwrap_or_else(chrono::Utc::now);
    let mut evidence_seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    for credit in &credits {
        if !evidence_seen.insert(credit.logical_id.clone()) {
            continue;
        }
        if !crate::promotion::commitment_evidence_target(conn, &credit.logical_id)? {
            continue;
        }
        let posterior = get_posterior(conn, &credit.memory_version_id, &MemoryValuePosteriorOptions::default(), ctx)?;
        let (kind, note) = if credit.polarity > 0 && posterior.promotion_eligible {
            (PromotionEvidenceKind::ReuseSuccess, "verified outcome credit; posterior nEff/confidence meets promotion thresholds")
        } else if credit.polarity < 0 && posterior.degradation_eligible {
            (PromotionEvidenceKind::NegativeEvidence, "misled-memory-defect posterior lower bound meets degradation threshold")
        } else {
            continue;
        };
        let mut auto_ids = crate::promotion::auto_evidence_ids(&format!("credit:{}:{}", outcome_ref, credit.logical_id));
        crate::promotion::record_evidence_in_tx(conn, &mut auto_ids, PromotionEvidenceInput {
            memory_version_id: credit.logical_id.clone(),
            kind,
            independence_key: format!("credit:{}", credit.id),
            coverage_path: Some("verified-outcome-credit".to_string()),
            hard_verified: Some(true),
            soft: None,
            judge_only: None,
            inferred_criteria: None,
            source_ref: Some(format!("credit:{}", credit.id)),
            outcome_ref: Some(outcome_ref.clone()),
            task_id: credit.task_id.clone(),
            note: Some(note.to_string()),
        }, ctx, now_dt, now)?;
    }
    // Real production feeder: settled credit rows feed the autonomy window automatically in the
    // same transaction. Deterministic local ids avoid consuming host-presupplied id budgets.
    if let Some(first_credit) = credits.first() {
        let mut autonomy_ids = crate::promotion::auto_evidence_ids(&format!("autonomy-auto:{}:{}", outcome_ref, first_credit.id));
        crate::promotion::auto_feed_autonomy_window(conn, first_credit.scope.clone(), ctx, &mut autonomy_ids, now)?;
    }
    let method = plain(&credits[0].method);
    Ok(MemoryCreditSettlement {
        outcome_ref,
        y: y_init,
        method,
        credits,
        skipped: allocation.skipped,
        weak_only: false,
        execution_context,
        idempotent: false,
        skill_cascade,
    })
}

/// Same-transaction credit settlement invoked by evaluation when a task outcome is recorded.
/// This is the production link from a verified evaluation outcome to memory credit and, through
/// the shared evidence writer, to the promotion ladder.
#[allow(clippy::too_many_arguments)]
pub(crate) fn settle_outcome_for_evaluation(
    conn: &Connection,
    outcome_ref: &str,
    task_id: Option<&str>,
    outcome_class: &str,
    hard_verified_success: bool,
    ctx: &CallCtx,
    now: &str,
    ids: &mut crate::runtime::IdBag,
) -> Result<MemoryCreditSettlement, DomainErrorInfo> {
    let input = RecallCreditSettlementInput {
        outcome_ref: outcome_ref.to_string(),
        task_id: task_id.map(str::to_string),
        session_id: None,
        turn: None,
        outcome_class: Some(outcome_class.to_string()),
        hard_verified_success: Some(hard_verified_success),
        soft: None,
        judge_only: None,
        attribution_ids: None,
        execution_context: None,
        shared_coalition_shares: None,
        preregistered_coalition: None,
    };
    settle_outcome_credit(conn, &input, ctx, now, ids)
}

fn list_credits(conn: &Connection, filter: &MemoryCreditFilter, ctx: &CallCtx) -> Result<Vec<MemoryCreditRecord>, DomainErrorInfo> {
    let limit = filter.limit.unwrap_or(200).clamp(1, 5_000) as usize;
    let mut out: Vec<MemoryCreditRecord> = load_credits(conn)?
        .into_iter()
        .filter(|record| actor_can_read(conn, &ctx.actor, &record.scope))
        .filter(|record| filter.memory_version_id.as_deref().is_none_or(|value| record.memory_version_id == value))
        .filter(|record| filter.logical_id.as_deref().is_none_or(|value| record.logical_id == value))
        .filter(|record| filter.outcome_ref.as_deref().is_none_or(|value| record.outcome_ref == value))
        .filter(|record| filter.task_id.as_deref().is_none_or(|value| record.task_id.as_deref() == Some(value)))
        .filter(|record| filter.context.is_none_or(|value| record.context == value))
        .collect();
    out.truncate(limit);
    Ok(out)
}

fn get_posterior(conn: &Connection, memory_version_id: &str, options: &MemoryValuePosteriorOptions, ctx: &CallCtx) -> Result<MemoryValuePosterior, DomainErrorInfo> {
    let version_id = bounded_ref(memory_version_id, "memoryVersionId")?;
    let attributions: Vec<RecallAttribution> = load_attributions(conn)?
        .into_iter()
        .filter(|record| record.version_id == version_id && actor_can_read(conn, &ctx.actor, &record.scope))
        .collect();
    math::compute_memory_value_posterior(&version_id, &attributions, options)
}

fn link_skill_rule(conn: &Connection, skill_id: &str, rule_logical_id: &str, rule_version_id: Option<&str>, ctx: &CallCtx, runtime: CallRuntime, control: &JobControl) -> Result<LinkedSkillRule, DomainErrorInfo> {
    control.checkpoint()?;
    let skill_id = bounded_ref(skill_id, "skillId")?;
    let rule_logical_id = bounded_ref(rule_logical_id, "ruleLogicalId")?;
    let skill: Option<(String, String, String)> = conn
        .query_row("SELECT scope_type, scope_id, status FROM memory_skill_records WHERE id = ?1", [&skill_id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
        .optional()
        .map_err(|err| db_read(&err))?;
    let Some((scope_type, scope_id, _status)) = skill else {
        return Err(error(DomainErrorCode::MemoryNotFound, "memory skill not found"));
    };
    let scope = ScopeRef { kind: parse_scope_kind(&scope_type), id: scope_id };
    if !actor_can_write(conn, &ctx.actor, &scope) {
        return Err(error(DomainErrorCode::MemoryNotFound, "memory skill not found"));
    }
    let rule_scope: Option<(String, String)> = conn
        .query_row("SELECT scope_type, scope_id FROM commitments WHERE id = ?1", [&rule_logical_id], |row| Ok((row.get(0)?, row.get(1)?)))
        .optional()
        .map_err(|err| db_read(&err))?;
    let Some((rule_scope_type, rule_scope_id)) = rule_scope else {
        return Err(error(DomainErrorCode::MemoryNotFound, "memory rule not found"));
    };
    let rule_scope = ScopeRef { kind: parse_scope_kind(&rule_scope_type), id: rule_scope_id };
    if !actor_can_write(conn, &ctx.actor, &rule_scope) {
        return Err(error(DomainErrorCode::MemoryNotFound, "memory rule not found"));
    }
    let version_id = match rule_version_id {
        Some(value) if !value.trim().is_empty() => bounded_ref(value, "ruleVersionId")?,
        _ => version_ref(conn, &rule_logical_id)?,
    };
    let now = timeutil::format_iso(runtime.clock_now()?);
    conn.execute(
        "INSERT INTO memory_skill_trust(skill_id, trust_tier, lifecycle, auto_published, class_key, rule_logical_id, rule_version_id, model_gate_verified, retention_status, scope_type, scope_id, created_at, updated_at) VALUES (?1, 'draft', 'draft', 0, '', ?2, ?3, 0, 'active', ?4, ?5, ?6, ?6) ON CONFLICT(skill_id) DO UPDATE SET rule_logical_id = excluded.rule_logical_id, rule_version_id = excluded.rule_version_id, updated_at = excluded.updated_at",
        params![skill_id, rule_logical_id, version_id, scope_type, scope.id, now],
    ).map_err(|err| db_write(&err))?;
    let dependency_id = format!("vdep_{}", &hash_text(&format!("{}|{}", rule_logical_id, skill_id))[..24]);
    conn.execute(
        "INSERT INTO verification_skill_dependencies(id, logical_id, memory_version_id, skill_id, status, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, 'active', ?5, ?5) ON CONFLICT(logical_id, skill_id) DO UPDATE SET memory_version_id = excluded.memory_version_id, status = 'active', updated_at = excluded.updated_at",
        params![dependency_id, rule_logical_id, version_id, skill_id, now],
    ).map_err(|err| db_write(&err))?;
    Ok(LinkedSkillRule { skill_id, rule_logical_id, rule_version_id: Some(version_id) })
}

fn build_receipt_view(receipt: RecallReceipt, ctx: &CallCtx, conn: &Connection) -> Result<RecallReceiptView, DomainErrorInfo> {
    let attributions: Vec<RecallAttribution> = load_attributions(conn)?.into_iter().filter(|record| actor_can_read(conn, &ctx.actor, &record.scope) && (record.recall_event_id == receipt.recall_event_id || slot_matches(receipt.task_id.as_deref(), receipt.session_id.as_deref(), receipt.turn, record.task_id.as_deref(), record.session_id.as_deref(), record.turn))).filter(|record| receipt.injected.iter().any(|item| item.logical_id == record.logical_id && item.version_id == record.version_id)).collect();
    let all_uses: Vec<MemoryUseRecord> = load_uses(conn)?.into_iter().filter(|record| actor_can_read(conn, &ctx.actor, &record.scope) && (record.recall_event_id == receipt.recall_event_id || slot_matches(receipt.task_id.as_deref(), receipt.session_id.as_deref(), receipt.turn, record.task_id.as_deref(), record.session_id.as_deref(), record.turn))).collect();
    let header = format!("recalled by {} under policy {} for {} turn={} step={} queryHash={}", plain(&receipt.surface), receipt.policy_version, receipt.task_id.clone().or_else(|| receipt.session_id.clone()).unwrap_or_else(|| "unscoped-task".to_string()), receipt.turn.map(|value| value.to_string()).unwrap_or_else(|| "n/a".to_string()), receipt.step.map(|value| value.to_string()).unwrap_or_else(|| "n/a".to_string()), receipt.query_hash.clone().unwrap_or_else(|| "none".to_string()));
    let outcome_summary = |attribution: &RecallAttribution| RecallReceiptOutcomeSummary {
        attribution_id: attribution.id.clone(),
        outcome_ref: attribution.outcome_ref.clone(),
        effect_label: attribution.effect_label,
        effect_evidence: attribution.effect_evidence,
        content_truth: attribution.content_truth,
        cause: attribution.cause,
        method: attribution.method.clone(),
        confidence: attribution.confidence,
        cost_flag: attribution.cost_flag.cost_flag,
    };
    let mut items = Vec::new();
    let mut all_item_uses: BTreeMap<String, MemoryUseRecord> = BTreeMap::new();
    for item in &receipt.injected {
        let item_uses: Vec<MemoryUseRecord> = all_uses.iter().filter(|record| record.logical_id == item.logical_id && record.version_id == item.version_id).cloned().collect();
        let mut use_evidence = RecallUseEvidence::NoneObserved;
        for record in &item_uses {
            let candidate = RecallUseEvidence::from_kind(record.use_kind);
            if candidate.strength() > use_evidence.strength() {
                use_evidence = candidate;
            }
        }
        for record in &item_uses {
            all_item_uses.insert(record.id.clone(), record.clone());
        }
        let item_attributions: Vec<&RecallAttribution> = attributions.iter().filter(|record| record.logical_id == item.logical_id && record.version_id == item.version_id).collect();
        let why_selected = format!("selected by {} under policy {} logicalId={} versionId={}: rank={} score={} region={} queryHash={}", plain(&receipt.surface), receipt.policy_version, item.logical_id, item.version_id, item.rank, item.score.map(|value| value.to_string()).unwrap_or_else(|| "n/a".to_string()), item.region.clone().unwrap_or_else(|| "unspecified".to_string()), receipt.query_hash.clone().unwrap_or_else(|| "none".to_string()));
        items.push(RecallReceiptItemView {
            logical_id: item.logical_id.clone(),
            version_id: item.version_id.clone(),
            record_kind: item.record_kind.clone(),
            rank: item.rank,
            score: item.score,
            tokens: item.tokens,
            region: item.region.clone(),
            rendered_chars: item.rendered_chars,
            read_expanded: use_evidence.strength() >= 1,
            cited: item_uses.iter().any(|record| record.use_kind == MemoryUseKind::Cited),
            applied: item_uses.iter().any(|record| record.use_kind == MemoryUseKind::Applied),
            observed_use: use_evidence,
            why_selected,
            uses: item_uses,
            last_outcome: item_attributions.last().map(|attribution| outcome_summary(attribution)),
        });
    }
    let version_refs = receipt.injected.iter().map(|item| format!("{}@{}", item.logical_id, item.version_id)).collect();
    let version_refs_for = |kind: MemoryUseKind| -> Vec<String> {
        let mut set = BTreeSet::new();
        for record in all_item_uses.values() {
            if record.use_kind == kind {
                set.insert(format!("{}@{}", record.logical_id, record.version_id));
            }
        }
        set.into_iter().collect()
    };
    let why_selected = if items.is_empty() { format!("{header}; no rendered items") } else { format!("{header}; {}", items.iter().map(|item| item.why_selected.clone()).collect::<Vec<_>>().join("; ")) };
    let outcomes: Vec<RecallReceiptOutcomeSummary> = {
        let mut seen = BTreeSet::new();
        attributions.iter().filter(|attribution| seen.insert(attribution.id.clone())).map(outcome_summary).collect()
    };
    let read_refs = version_refs_for(MemoryUseKind::ReadExpanded);
    let cited_refs = version_refs_for(MemoryUseKind::Cited);
    let applied_refs = version_refs_for(MemoryUseKind::Applied);
    let uses: Vec<MemoryUseRecord> = all_item_uses.into_values().collect();
    Ok(RecallReceiptView {
        recall_event_id: receipt.recall_event_id,
        scope: receipt.scope,
        task_id: receipt.task_id,
        session_id: receipt.session_id,
        turn: receipt.turn,
        step: receipt.step,
        surface: receipt.surface,
        query_hash: receipt.query_hash,
        policy_version: receipt.policy_version,
        injected: receipt.injected,
        rendered_chars: receipt.rendered_chars,
        budget_chars: receipt.budget_chars,
        created_at: receipt.created_at,
        items,
        uses,
        attributions,
        explanation: RecallReceiptExplanation {
            why_selected,
            version_refs,
            read: read_refs,
            cited: cited_refs,
            applied: applied_refs,
            outcomes,
        },
    })
}

fn dispatch(conn: &Connection, request: MemoryCreditRequest, ctx: &CallCtx, runtime: CallRuntime, control: &JobControl) -> Result<MemoryCreditResult, DomainErrorInfo> {
    control.checkpoint()?;
    let mut result = MemoryCreditResult::ok();
    match request {
        MemoryCreditRequest::RecordReceipt { input } => {
            result.receipt = Some(record_receipt(conn, &input, ctx, runtime, control)?);
        }
        MemoryCreditRequest::GetReceipt { recall_event_id } => {
            let id = bounded_ref(&recall_event_id, "recallEventId")?;
            if let Some(receipt) = load_receipt(conn, &id)?.filter(|receipt| actor_can_read(conn, &ctx.actor, &receipt.scope)) {
                result.receipt_view = Some(build_receipt_view(receipt, ctx, conn)?);
            }
        }
        MemoryCreditRequest::ListReceipts { filter } => {
            let limit = filter.limit.unwrap_or(200).clamp(1, 5_000) as usize;
            let mut receipts: Vec<RecallReceipt> = load_receipts(conn)?
                .into_iter()
                .filter(|receipt| actor_can_read(conn, &ctx.actor, &receipt.scope))
                .filter(|receipt| filter.task_id.as_deref().is_none_or(|value| receipt.task_id.as_deref() == Some(value)))
                .filter(|receipt| filter.session_id.as_deref().is_none_or(|value| receipt.session_id.as_deref() == Some(value)))
                .filter(|receipt| filter.turn.is_none_or(|value| receipt.turn == Some(value)))
                .filter(|receipt| filter.surface.is_none_or(|value| receipt.surface == value))
                .filter(|receipt| filter.scope.as_ref().is_none_or(|value| &receipt.scope == value))
                .collect();
            receipts.truncate(limit);
            result.receipts = Some(receipts);
        }
        MemoryCreditRequest::RecordUse { input } => {
            result.use_result = Some(record_use(conn, &input, ctx, runtime, control)?);
        }
        MemoryCreditRequest::ListUses { filter } => {
            result.uses = Some(list_uses(conn, &filter, ctx)?);
        }
        MemoryCreditRequest::RecordAttribution { input } => {
            result.attribution = Some(record_attribution(conn, &input, ctx, runtime, control)?);
        }
        MemoryCreditRequest::ListAttributions { filter } => {
            result.attributions = Some(list_attributions(conn, &filter, ctx)?);
        }
        MemoryCreditRequest::RecordCounterfactualRun { input } => {
            result.counterfactual_run = Some(record_counterfactual_run(conn, &input, ctx, runtime, control)?);
        }
        MemoryCreditRequest::ListCounterfactualRuns { filter } => {
            result.counterfactual_runs = Some(list_counterfactual_runs(conn, &filter, ctx)?);
        }
        MemoryCreditRequest::SettleOutcomeCredit { input } => {
            let now = timeutil::format_iso(runtime.clock_now()?);
            let mut ids = runtime.ids();
            result.settlement = Some(settle_outcome_credit(conn, &input, ctx, &now, &mut ids)?);
        }
        MemoryCreditRequest::ListCredits { filter } => {
            result.credits = Some(list_credits(conn, &filter, ctx)?);
        }
        MemoryCreditRequest::GetMemoryValuePosterior { memory_version_id, options } => {
            result.posterior = Some(get_posterior(conn, &memory_version_id, &options, ctx)?);
        }
        MemoryCreditRequest::LinkSkillRule { skill_id, rule_logical_id, rule_version_id } => {
            result.linked_skill = Some(link_skill_rule(conn, &skill_id, &rule_logical_id, rule_version_id.as_deref(), ctx, runtime, control)?);
        }
    }
    control.checkpoint()?;
    Ok(result)
}

pub(crate) fn is_read_only(request: &MemoryCreditRequest) -> bool {
    matches!(
        request,
        MemoryCreditRequest::GetReceipt { .. }
            | MemoryCreditRequest::ListReceipts { .. }
            | MemoryCreditRequest::ListUses { .. }
            | MemoryCreditRequest::ListAttributions { .. }
            | MemoryCreditRequest::ListCounterfactualRuns { .. }
            | MemoryCreditRequest::ListCredits { .. }
            | MemoryCreditRequest::GetMemoryValuePosterior { .. }
    )
}

/// Read-only credit use cases: reader connection, no BEGIN IMMEDIATE, no write lock.
pub(crate) fn execute_credit_read(
    conn: &Connection,
    request: MemoryCreditRequest,
    ctx: &CallCtx,
    runtime: CallRuntime,
    control: &JobControl,
) -> Result<MemoryCreditResult, DomainErrorInfo> {
    if !is_read_only(&request) {
        return Err(error(DomainErrorCode::Internal, "write credit request reached a read connection"));
    }
    dispatch(conn, request, ctx, runtime, control)
}

pub(crate) fn execute_credit(
    conn: &mut Connection,
    request: MemoryCreditRequest,
    ctx: &CallCtx,
    runtime: CallRuntime,
    control: &JobControl,
) -> Result<MemoryCreditResult, DomainErrorInfo> {
    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate).map_err(|err| db_write(&err))?;
    let result = dispatch(&tx, request, ctx, runtime, control)?;
    control.checkpoint()?;
    tx.commit().map_err(|err| db_write(&err))?;
    Ok(result)
}
