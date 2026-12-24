//! Content-free quality operations, deletion audit and policy-decision audit projections.
//! Every number is read from the real ledger tables; no counter is invented when a table is empty.
use crate::error;
use crate::runtime::CallRuntime;
use dsh_copilot_contracts::core::CallCtx;
use dsh_copilot_contracts::error::{DomainErrorCode, DomainErrorInfo};
use dsh_copilot_contracts::memory::{
    MemoryPolicyResult, MemoryPolicyRejection, MemoryQualityAggregate, MemoryQualityCalibration,
    MemoryQualityCredit, MemoryQualityDecisions, MemoryQualityJobs, MemoryQualityOps, MemoryQualityPrivacy,
    MemoryQualityPromotions, MemoryQualityRetained,
};
use rusqlite::types::ValueRef;
use rusqlite::Connection;
use serde_json::{json, Map, Value};

const QUALITY_POLICY_VERSION: &str = "memory-control-policy/v1";

fn read_failure(err: &rusqlite::Error) -> DomainErrorInfo {
    error::sqlite_failure(err, DomainErrorCode::MemoryLedgerWriteFailed, "memory policy read failed")
}

fn count(conn: &Connection, sql: &str) -> Result<u32, DomainErrorInfo> {
    let value: i64 = conn.query_row(sql, [], |row| row.get(0)).map_err(|err| read_failure(&err))?;
    Ok(value.max(0) as u32)
}

fn parse_json_or_null(raw: &str) -> Value {
    serde_json::from_str(raw).unwrap_or(Value::Null)
}

/// Project one SQLite row to camelCase JSON, preserving every stored column verbatim.
fn row_to_camel_json(row: &rusqlite::Row<'_>, names: &[String]) -> rusqlite::Result<Value> {
    let mut map = Map::new();
    for (index, name) in names.iter().enumerate() {
        let value = match row.get_ref(index)? {
            ValueRef::Null => Value::Null,
            ValueRef::Integer(value) => json!(value),
            ValueRef::Real(value) => json!(value),
            ValueRef::Text(bytes) => Value::String(String::from_utf8_lossy(bytes).to_string()),
            ValueRef::Blob(bytes) => Value::String(String::from_utf8_lossy(bytes).to_string()),
        };
        map.insert(camel_case(name), value);
    }
    Ok(Value::Object(map))
}

fn camel_case(name: &str) -> String {
    let mut out = String::with_capacity(name.len());
    let mut upper = false;
    for ch in name.chars() {
        if ch == '_' {
            upper = true;
        } else if upper {
            out.extend(ch.to_uppercase());
            upper = false;
        } else {
            out.push(ch);
        }
    }
    out
}

pub(crate) fn quality_ops(conn: &mut Connection, ctx: &CallCtx, runtime: CallRuntime) -> Result<MemoryPolicyResult, DomainErrorInfo> {
    let now_dt = runtime.clock_now()?;
    let now = crate::timeutil::format_iso(now_dt);
    let _ = ctx;
    let candidate_count = count(conn, "SELECT COUNT(*) FROM commitments WHERE status = 'candidate'")?;
    let retained_records = count(conn, "SELECT COUNT(*) FROM commitments")?;
    let retained_expired = count(conn, "SELECT COUNT(*) FROM commitments WHERE retention_status = 'expired' OR status = 'expired'")?;
    let retained_versions = count(conn, "SELECT COUNT(*) FROM commitment_revisions")?;

    let mut discarded_aggregates = Vec::new();
    {
        let mut statement = conn
            .prepare("SELECT category, code, SUM(count) FROM memory_learning_aggregates WHERE category <> 'candidate' GROUP BY category, code ORDER BY category ASC, code ASC LIMIT 100")
            .map_err(|err| read_failure(&err))?;
        let rows = statement
            .query_map([], |row| {
                Ok(MemoryQualityAggregate {
                    category: row.get(0)?,
                    code: row.get(1)?,
                    count: row.get::<_, i64>(2)?.max(0) as u32,
                })
            })
            .map_err(|err| read_failure(&err))?;
        for row in rows {
            discarded_aggregates.push(row.map_err(|err| read_failure(&err))?);
        }
    }

    let mut policy_rejections = Vec::new();
    {
        let mut statement = conn
            .prepare("SELECT decision_code, COUNT(*) FROM policy_decisions WHERE applied = 0 AND decision_kind IN ('promotion','demotion','denied','weak_update','protected') GROUP BY decision_code ORDER BY decision_code ASC")
            .map_err(|err| read_failure(&err))?;
        let rows = statement
            .query_map([], |row| {
                Ok(MemoryPolicyRejection {
                    decision_code: row.get(0)?,
                    count: row.get::<_, i64>(1)?.max(0) as u32,
                })
            })
            .map_err(|err| read_failure(&err))?;
        for row in rows {
            policy_rejections.push(row.map_err(|err| read_failure(&err))?);
        }
    }

    let (applied, demoted): (i64, i64) = conn
        .query_row(
            "SELECT COALESCE(SUM(CASE WHEN applied = 1 AND decision_kind = 'promotion' THEN 1 ELSE 0 END), 0), COALESCE(SUM(CASE WHEN applied = 1 AND decision_kind = 'demotion' THEN 1 ELSE 0 END), 0) FROM policy_decisions",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .map_err(|err| read_failure(&err))?;
    let applied = applied.max(0) as u32;
    let demoted = demoted.max(0) as u32;
    let rollbacks = count(conn, "SELECT COUNT(*) FROM memory_control_audit WHERE action = 'rollback' AND outcome = 'applied'")?;
    let total_changes = applied + demoted;
    let automatic_precision = if applied == 0 {
        None
    } else {
        Some(((applied as f64 - demoted as f64) / applied as f64).clamp(0.0, 1.0))
    };
    let rollback_rate = if total_changes == 0 {
        None
    } else {
        Some((rollbacks as f64 / total_changes as f64).min(1.0))
    };

    let blocked = count(conn, "SELECT COUNT(*) FROM memory_record_privacy_audit WHERE event = 'blocked'")?;
    let redacted = count(conn, "SELECT COUNT(*) FROM memory_record_privacy_audit WHERE event = 'redacted'")?;

    let mut jobs = MemoryQualityJobs { pending: 0, failed: 0, completed: 0, timeout: 0, budget_skipped: 0 };
    {
        let mut statement = conn
            .prepare("SELECT status, COUNT(*) FROM eval_jobs GROUP BY status")
            .map_err(|err| read_failure(&err))?;
        let rows = statement
            .query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?.max(0) as u32)))
            .map_err(|err| read_failure(&err))?;
        for row in rows {
            let (status, value) = row.map_err(|err| read_failure(&err))?;
            match status.as_str() {
                "queued" | "pending" | "leased" | "running" => jobs.pending += value,
                "completed" | "done" => jobs.completed += value,
                "timeout" | "timed_out" => jobs.timeout += value,
                "failed" | "dead" => jobs.failed += value,
                other if other.contains("budget") => jobs.budget_skipped += value,
                _ => {}
            }
        }
    }

    let mut calibration = MemoryQualityCalibration {
        decision_states: 0,
        decision_gate_eligible: 0,
        world_states: 0,
        world_gate_eligible: 0,
        contaminated_excluded: 0,
    };
    {
        let (states, eligible, contaminated): (i64, i64, i64) = conn
            .query_row(
                "SELECT COUNT(*), COALESCE(SUM(CASE WHEN gate_eligible = 1 THEN 1 ELSE 0 END), 0), COALESCE(SUM(contaminated_excluded), 0) FROM calibration_state",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .map_err(|err| read_failure(&err))?;
        calibration.decision_states = states.max(0) as u32;
        calibration.decision_gate_eligible = eligible.max(0) as u32;
        calibration.contaminated_excluded = contaminated.max(0) as u32;
        let (states, eligible, contaminated): (i64, i64, i64) = conn
            .query_row(
                "SELECT COUNT(*), COALESCE(SUM(CASE WHEN gate_eligible = 1 THEN 1 ELSE 0 END), 0), COALESCE(SUM(contaminated_excluded), 0) FROM world_calibration_state",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .map_err(|err| read_failure(&err))?;
        calibration.world_states = states.max(0) as u32;
        calibration.world_gate_eligible = eligible.max(0) as u32;
        calibration.contaminated_excluded += contaminated.max(0) as u32;
    }

    let decisions = MemoryQualityDecisions {
        runs: count(conn, "SELECT COUNT(*) FROM decision_runs")?,
        with_outcome: count(conn, "SELECT COUNT(*) FROM decision_runs WHERE observed_label_json IS NOT NULL")?,
        gate_eligible: count(conn, "SELECT COUNT(*) FROM decision_runs WHERE gate_eligible = 1")?,
        applied: count(conn, "SELECT COUNT(*) FROM decision_runs WHERE applied = 1")?,
    };
    let credit = MemoryQualityCredit {
        recall_events: count(conn, "SELECT COUNT(*) FROM recall_events")?,
        uses: count(conn, "SELECT COUNT(*) FROM memory_use")?,
        attributions: count(conn, "SELECT COUNT(*) FROM recall_attributions")?,
        credits: count(conn, "SELECT COUNT(*) FROM memory_credit")?,
        counterfactual_runs: count(conn, "SELECT COUNT(*) FROM counterfactual_runs")?,
    };

    Ok(MemoryPolicyResult {
        quality: Some(MemoryQualityOps {
            generated_at: now,
            policy_version: QUALITY_POLICY_VERSION.to_string(),
            candidate_count,
            discarded_aggregates,
            policy_rejections,
            privacy: MemoryQualityPrivacy { blocked, redacted },
            jobs,
            calibration,
            promotions: MemoryQualityPromotions { applied, demoted, rollbacks, automatic_precision, rollback_rate },
            retained: MemoryQualityRetained { records: retained_records, expired: retained_expired, versions: retained_versions },
            decisions,
            credit,
        }),
        ..MemoryPolicyResult::ok()
    })
}

pub(crate) fn audit_deletion(conn: &mut Connection, limit: Option<u32>, ctx: &CallCtx, runtime: CallRuntime) -> Result<MemoryPolicyResult, DomainErrorInfo> {
    let now_dt = runtime.clock_now()?;
    let now = crate::timeutil::format_iso(now_dt);
    let _ = (ctx, now);
    let bounded = limit.map(|value| value.clamp(1, 200)).unwrap_or(100) as i64;
    let mut statement = conn
        .prepare("SELECT id, commitment_id, scope_type, scope_id, actor, reason_code, outcome, deleted_at, counts_json FROM deletion_audit ORDER BY deleted_at DESC, id DESC LIMIT ?1")
        .map_err(|err| read_failure(&err))?;
    let rows = statement
        .query_map([bounded], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, String>(5)?,
                row.get::<_, String>(6)?,
                row.get::<_, String>(7)?,
                row.get::<_, String>(8)?,
            ))
        })
        .map_err(|err| read_failure(&err))?;
    let mut entries: Vec<Value> = Vec::new();
    for row in rows {
        let (id, commitment_id, scope_type, scope_id, actor, reason_code, outcome, deleted_at, counts_json) =
            row.map_err(|err| read_failure(&err))?;
        let counts = parse_json_or_null(&counts_json);
        entries.push(json!({
            "id": id,
            "commitmentId": commitment_id,
            "scope": {"kind": crate::scopes::scope_kind_str(crate::scopes::parse_scope_kind(&scope_type)), "id": scope_id},
            "actor": actor,
            "reasonCode": reason_code,
            "outcome": outcome,
            "deletedAt": deleted_at,
            "counts": if counts.is_null() { json!({}) } else { counts },
        }));
    }
    Ok(MemoryPolicyResult { audit: Some(entries), ..MemoryPolicyResult::ok() })
}

pub(crate) fn audit_policy(conn: &mut Connection, limit: Option<u32>, ctx: &CallCtx, runtime: CallRuntime) -> Result<MemoryPolicyResult, DomainErrorInfo> {
    let now_dt = runtime.clock_now()?;
    let now = crate::timeutil::format_iso(now_dt);
    let _ = (ctx, now);
    let bounded = limit.map(|value| value.clamp(1, 500)).unwrap_or(200) as i64;
    let mut statement = conn
        .prepare("SELECT * FROM policy_decisions ORDER BY created_at DESC, rowid DESC LIMIT ?1")
        .map_err(|err| read_failure(&err))?;
    let names: Vec<String> = statement.column_names().into_iter().map(|name| name.to_string()).collect();
    let rows = statement
        .query_map([bounded], |row| row_to_camel_json(row, &names))
        .map_err(|err| read_failure(&err))?;
    let mut entries: Vec<Value> = Vec::new();
    for row in rows {
        let mut value = row.map_err(|err| read_failure(&err))?;
        if let Some(object) = value.as_object_mut() {
            if let Some(raw) = object.remove("evidenceRefsJson") {
                if let Some(text) = raw.as_str() {
                    object.insert("evidenceRefs".to_string(), parse_json_or_null(text));
                }
            }
        }
        entries.push(value);
    }
    Ok(MemoryPolicyResult { audit: Some(entries), ..MemoryPolicyResult::ok() })
}

/// Migrated legacy ops-CLI exports, read-only over the Rust ledger and ACL-filtered per actor.
/// Sections: metrics (ledger counts), viewer (visible records), webhooks, webhook-deliveries, pages.
pub(crate) fn ops_export(conn: &Connection, section: &str, ctx: &CallCtx) -> Result<dsh_copilot_contracts::memory::MemoryPolicyResult, DomainErrorInfo> {
    use dsh_copilot_contracts::memory::MemoryPolicyResult;
    // Operator-only legacy ops surface: webhook URLs / delivery rows / global metrics must not
    // leak to ordinary memory readers or tool callers.
    if !ctx.actor.roles.iter().any(|role| role == "owner-console") {
        return Err(crate::error::forbidden("ops export requires the owner-console role"));
    }
    let norm = section.trim().to_lowercase();
    let count = |table: &str| -> i64 { conn.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| row.get(0)).unwrap_or(0) };
    let data = match norm.as_str() {
        "metrics" => serde_json::json!({
            "commitments": count("commitments"), "evidence": count("evidence"), "recallEvents": count("recall_events"),
            "credits": count("memory_credit"), "observations": count("observations"), "pages": count("pages"),
            "mediaRefs": count("media_refs"), "evalJobs": count("eval_jobs"), "webhooks": count("memory_webhooks"),
            "webhookDeliveries": count("memory_webhook_deliveries"), "forgetRequests": count("memory_forget_requests"),
        }),
        "viewer" => {
            let mut stmt = conn.prepare("SELECT id, kind, status, scope_type, scope_id, substr(content,1,240), updated_at FROM commitments ORDER BY updated_at DESC, rowid DESC LIMIT 500").map_err(crate::evaluation::db_read)?;
            let rows = stmt.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?, row.get::<_, String>(3)?, row.get::<_, String>(4)?, row.get::<_, String>(5)?, row.get::<_, String>(6)?))).map_err(crate::evaluation::db_read)?;
            let mut items = Vec::new();
            for row in rows {
                let (id, kind, status, scope_type, scope_id, content, updated_at) = row.map_err(crate::evaluation::db_read)?;
                let scope = crate::world::scope_from_row(&scope_type, &scope_id);
                if !crate::scopes::actor_can_read(conn, &ctx.actor, &scope) { continue; }
                items.push(serde_json::json!({"id": id, "kind": kind, "status": status, "scope": scope, "content": content, "updatedAt": updated_at}));
            }
            serde_json::Value::Array(items)
        }
        "webhooks" => {
            let mut stmt = conn.prepare("SELECT id, url, events_json, active, created_by, created_at, updated_at FROM memory_webhooks ORDER BY created_at ASC LIMIT 500").map_err(crate::evaluation::db_read)?;
            let rows = stmt.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?, row.get::<_, i64>(3)?, row.get::<_, String>(4)?, row.get::<_, String>(5)?, row.get::<_, String>(6)?))).map_err(crate::evaluation::db_read)?;
            let mut items = Vec::new();
            for row in rows { let (id, url, events, active, created_by, created_at, updated_at) = row.map_err(crate::evaluation::db_read)?;
                items.push(serde_json::json!({"id": id, "url": url, "events": serde_json::from_str::<serde_json::Value>(&events).unwrap_or(serde_json::json!([])), "active": active != 0, "createdBy": created_by, "createdAt": created_at, "updatedAt": updated_at})); }
            serde_json::Value::Array(items)
        }
        "webhook-deliveries" => {
            let mut stmt = conn.prepare("SELECT id, webhook_id, event_type, status, attempts, last_status_code, error_code, created_at, delivered_at FROM memory_webhook_deliveries ORDER BY created_at ASC LIMIT 500").map_err(crate::evaluation::db_read)?;
            let rows = stmt.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?, row.get::<_, String>(3)?, row.get::<_, i64>(4)?, row.get::<_, Option<i64>>(5)?, row.get::<_, Option<String>>(6)?, row.get::<_, String>(7)?, row.get::<_, Option<String>>(8)?))).map_err(crate::evaluation::db_read)?;
            let mut items = Vec::new();
            for row in rows { let (id, webhook_id, event_type, status, attempts, last_status_code, error_code, created_at, delivered_at) = row.map_err(crate::evaluation::db_read)?;
                items.push(serde_json::json!({"id": id, "webhookId": webhook_id, "eventType": event_type, "status": status, "attempts": attempts, "lastStatusCode": last_status_code, "errorCode": error_code, "createdAt": created_at, "deliveredAt": delivered_at})); }
            serde_json::Value::Array(items)
        }
        "pages" => {
            let mut stmt = conn.prepare("SELECT id, name, question, scope_type, scope_id, version, stale, refreshed_at FROM pages ORDER BY created_at ASC LIMIT 500").map_err(crate::evaluation::db_read)?;
            let rows = stmt.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, Option<String>>(2)?, row.get::<_, String>(3)?, row.get::<_, String>(4)?, row.get::<_, i64>(5)?, row.get::<_, i64>(6)?, row.get::<_, Option<String>>(7)?))).map_err(crate::evaluation::db_read)?;
            let mut items = Vec::new();
            for row in rows { let (id, name, question, scope_type, scope_id, version, stale, refreshed_at) = row.map_err(crate::evaluation::db_read)?;
                items.push(serde_json::json!({"id": id, "name": name, "question": question, "scope": crate::world::scope_from_row(&scope_type, &scope_id), "version": version, "stale": stale != 0, "refreshedAt": refreshed_at})); }
            serde_json::Value::Array(items)
        }
        _ => return Err(crate::error::invalid("opsExport section must be one of metrics, viewer, webhooks, webhook-deliveries, pages")),
    };
    Ok(MemoryPolicyResult { ok: true, ops: Some(data), ..MemoryPolicyResult::default() })
}
