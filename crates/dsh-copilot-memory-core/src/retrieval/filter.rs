//! Hard SQL filters shared by FTS5, vec0 and graph retrieval. Filters always run before ranking.
use dsh_copilot_contracts::memory::{MemoryKind, MemorySensitivity, MemoryStatus};
use rusqlite::types::Value;
use std::collections::HashSet;

#[derive(Debug, Clone, Default)]
pub struct HardFilterInput {
    /// Already authorized/narrowed `(scope_type, scope_id)` pairs; `None` is never used by MemoryCore.recall.
    pub scope_keys: Option<HashSet<(String, String)>>,
    pub kinds: Option<HashSet<MemoryKind>>,
    pub statuses: Option<HashSet<MemoryStatus>>,
    pub include_history: bool,
    pub sensitivities: Option<HashSet<MemorySensitivity>>,
    pub now: String,
}

#[derive(Debug, Clone)]
pub struct HardFilterSql {
    pub clauses: Vec<String>,
    pub params: Vec<Value>,
    pub empty: bool,
}

fn kind_text(kind: MemoryKind) -> &'static str {
    match kind {
        MemoryKind::Fact => "fact",
        MemoryKind::Decision => "decision",
        MemoryKind::Preference => "preference",
        MemoryKind::Constraint => "constraint",
    }
}

fn status_text(status: MemoryStatus) -> &'static str {
    match status {
        MemoryStatus::Candidate => "candidate",
        MemoryStatus::Active => "active",
        MemoryStatus::Disputed => "disputed",
        MemoryStatus::Superseded => "superseded",
        MemoryStatus::Retracted => "retracted",
        MemoryStatus::Archived => "archived",
        MemoryStatus::Rejected => "rejected",
    }
}

fn sensitivity_text(sensitivity: MemorySensitivity) -> &'static str {
    match sensitivity {
        MemorySensitivity::Normal => "normal",
        MemorySensitivity::Private => "private",
        MemorySensitivity::Secret => "secret",
    }
}

fn string_value(value: &str) -> Value {
    Value::Text(value.to_string())
}

/// Mirrors `buildHardFilterSql` in the legacy filters module (without the TS-only temporal intent/timeRange extensions).
pub fn build_hard_filter_sql(
    input: &HardFilterInput,
    commitment_alias: &str,
    evidence_alias: &str,
) -> HardFilterSql {
    let mut clauses: Vec<String> = Vec::new();
    let mut params: Vec<Value> = Vec::new();
    let c = commitment_alias;
    let e = evidence_alias;
    if let Some(scope_keys) = &input.scope_keys {
        if scope_keys.is_empty() {
            return HardFilterSql {
                clauses: vec![],
                params: vec![],
                empty: true,
            };
        }
        let keys: Vec<String> = scope_keys
            .iter()
            .map(|(kind, id)| format!("{kind}:{id}"))
            .collect();
        clauses.push(format!(
            "({c}.scope_type || ':' || {c}.scope_id) IN ({})",
            vec!["?"; keys.len()].join(", ")
        ));
        params.extend(keys.into_iter().map(Value::Text));
    }
    if let Some(kinds) = &input.kinds {
        if kinds.is_empty() {
            return HardFilterSql {
                clauses: vec![],
                params: vec![],
                empty: true,
            };
        }
        let values: Vec<&str> = kinds.iter().map(|kind| kind_text(*kind)).collect();
        clauses.push(format!(
            "{c}.kind IN ({})",
            vec!["?"; values.len()].join(", ")
        ));
        params.extend(values.into_iter().map(string_value));
    }
    if let Some(statuses) = &input.statuses {
        if statuses.is_empty() {
            return HardFilterSql {
                clauses: vec![],
                params: vec![],
                empty: true,
            };
        }
        let values: Vec<&str> = statuses.iter().map(|status| status_text(*status)).collect();
        clauses.push(format!(
            "{c}.status IN ({})",
            vec!["?"; values.len()].join(", ")
        ));
        params.extend(values.into_iter().map(string_value));
    }
    if !input.include_history {
        clauses.push(format!(
            "{c}.status NOT IN ('superseded','retracted','archived','rejected')"
        ));
        clauses.push(format!("({c}.valid_to IS NULL OR {c}.valid_to > ?)"));
        params.push(string_value(&input.now));
        clauses.push(format!("({c}.valid_from IS NULL OR {c}.valid_from <= ?)"));
        params.push(string_value(&input.now));
    }
    clauses.push(format!("{c}.recorded_at <= ?"));
    params.push(string_value(&input.now));
    clauses.push(format!("{c}.asserted_at <= ?"));
    params.push(string_value(&input.now));
    // Both the commitment's pinned sensitivity and its primary evidence must be non-secret.
    clauses.push(format!("COALESCE({e}.sensitivity, 'normal') <> 'secret'"));
    clauses.push(format!("COALESCE({c}.sensitivity, 'normal') <> 'secret'"));
    if let Some(sensitivities) = &input.sensitivities {
        let values: Vec<&str> = sensitivities
            .iter()
            .filter(|value| **value != MemorySensitivity::Secret)
            .map(|value| sensitivity_text(*value))
            .collect();
        if values.is_empty() {
            return HardFilterSql {
                clauses: vec![],
                params: vec![],
                empty: true,
            };
        }
        clauses.push(format!(
            "COALESCE({e}.sensitivity, 'normal') IN ({})",
            vec!["?"; values.len()].join(", ")
        ));
        params.extend(values.into_iter().map(string_value));
    }
    HardFilterSql {
        clauses,
        params,
        empty: false,
    }
}
