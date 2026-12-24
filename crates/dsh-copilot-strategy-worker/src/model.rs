use crate::error::{SResult, StrategyError, require_finite};
use chrono::NaiveDate;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::HashMap;

pub const ENGINE_VERSION: &str = "dsh-copilot-strategy/1";
pub const MAX_CONDITION_DEPTH: usize = 16;
pub const MAX_CONDITION_NODES: usize = 256;

fn default_adjust() -> String { "backward".to_string() }
fn default_capital() -> f64 { 1_000_000.0 }
fn default_lot_size() -> u32 { 1 }
fn default_position_fraction() -> f64 { 0.95 }

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StrategySpec {
    pub symbol: String,
    #[serde(default = "default_adjust")]
    pub adjust: String,
    #[serde(rename = "from")]
    pub from_date: String,
    #[serde(rename = "to")]
    pub to_date: String,
    #[serde(default = "default_capital")]
    pub initial_capital: f64,
    #[serde(default = "default_lot_size")]
    pub lot_size: u32,
    #[serde(default = "default_position_fraction")]
    pub position_fraction: f64,
    #[serde(default)]
    pub indicators: Vec<IndicatorSpec>,
    pub entry: Condition,
    #[serde(default)]
    pub exit: Option<Condition>,
    #[serde(default)]
    pub risk: RiskSpec,
    #[serde(default)]
    pub costs: CostSpec,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct IndicatorSpec {
    pub name: String,
    pub kind: IndicatorKind,
    pub period: u32,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum IndicatorKind { Sma, Ema, Rsi, Atr, VolumeSma }

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(untagged)]
pub enum Operand {
    Number(f64),
    Reference(String),
}

impl Operand {
    pub fn reference(&self) -> Option<&str> { match self { Operand::Reference(value) => Some(value), _ => None } }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Operator {
    #[serde(rename = "<")] Lt,
    #[serde(rename = "<=")] Le,
    #[serde(rename = ">")] Gt,
    #[serde(rename = ">=")] Ge,
    #[serde(rename = "==")] Eq,
    #[serde(rename = "!=")] Ne,
    CrossesAbove,
    CrossesBelow,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Condition {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub all: Option<Vec<Condition>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub any: Option<Vec<Condition>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub left: Option<Operand>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub operator: Option<Operator>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub right: Option<Operand>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RiskSpec {
    #[serde(default)]
    pub stop_loss_pct: Option<f64>,
    #[serde(default)]
    pub take_profit_pct: Option<f64>,
    #[serde(default)]
    pub trailing_stop_pct: Option<f64>,
    #[serde(default)]
    pub max_hold_days: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CostSpec {
    #[serde(default = "default_commission_bps")]
    pub commission_bps: f64,
    #[serde(default = "default_slippage_bps")]
    pub slippage_bps: f64,
    #[serde(default = "default_stamp_duty_bps")]
    pub stamp_duty_sell_bps: f64,
}
fn default_commission_bps() -> f64 { 3.0 }
fn default_slippage_bps() -> f64 { 2.0 }
fn default_stamp_duty_bps() -> f64 { 5.0 }

impl Default for CostSpec {
    fn default() -> Self { Self { commission_bps: 3.0, slippage_bps: 2.0, stamp_duty_sell_bps: 5.0 } }
}

impl StrategySpec {
    pub fn validate(&self) -> SResult<()> {
        let symbol = self.symbol.trim();
        if symbol.len() != 9 || !symbol.ends_with(".SH") && !symbol.ends_with(".SZ") && !symbol.ends_with(".BJ") {
            return Err(StrategyError::invalid("symbol must be a complete A-share thscode such as 600519.SH"));
        }
        if !symbol[..6].chars().all(|c| c.is_ascii_digit()) {
            return Err(StrategyError::invalid("symbol must have six digits before the exchange suffix"));
        }
        if self.adjust != "backward" && self.adjust != "none" {
            return Err(StrategyError::invalid("adjust must be backward or none; forward-adjusted prices are not accepted for reproducible backtests"));
        }
        let from = parse_date(&self.from_date, "from")?;
        let to = parse_date(&self.to_date, "to")?;
        if from > to { return Err(StrategyError::invalid("from must not be after to")); }
        if (to - from).num_days() > 3660 { return Err(StrategyError::invalid("the backtest window must not exceed ten years")); }
        require_finite(self.initial_capital, "initialCapital")?;
        if self.initial_capital <= 0.0 || self.initial_capital > 1e12 { return Err(StrategyError::invalid("initialCapital must be greater than 0 and at most 1e12")); }
        if self.lot_size == 0 || self.lot_size > 1_000_000 { return Err(StrategyError::invalid("lotSize must be between 1 and 1000000")); }
        require_finite(self.position_fraction, "positionFraction")?;
        if self.position_fraction <= 0.0 || self.position_fraction > 1.0 { return Err(StrategyError::invalid("positionFraction must be in (0, 1]")); }
        if self.indicators.len() > 32 { return Err(StrategyError::invalid("at most 32 indicators are supported")); }
        let mut names: Vec<&str> = RESERVED_SERIES.to_vec();
        for indicator in &self.indicators {
            if indicator.name.trim().is_empty() || indicator.name.len() > 40 { return Err(StrategyError::invalid("indicator names must be 1-40 characters")); }
            if !indicator.name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') { return Err(StrategyError::invalid("indicator names may contain only letters, digits and underscores")); }
            if names.contains(&indicator.name.as_str()) { return Err(StrategyError::invalid(format!("indicator name '{}' is duplicated or reserved", indicator.name))); }
            if indicator.period < 2 || indicator.period > 500 { return Err(StrategyError::invalid("indicator period must be between 2 and 500")); }
            names.push(indicator.name.as_str());
        }
        let mut nodes = 0usize;
        validate_condition(&self.entry, &names, 0, &mut nodes)?;
        if let Some(exit) = &self.exit { validate_condition(exit, &names, 0, &mut nodes)?; }
        validate_risk(&self.risk)?;
        validate_costs(&self.costs)?;
        Ok(())
    }

    pub fn canonical_json(&self) -> String { serde_json::to_string(self).unwrap_or_default() }
    pub fn sha256(&self) -> String { sha256_hex(self.canonical_json().as_bytes()) }

    pub fn apply_changes(&self, changes: &Value) -> SResult<Self> {
        let Value::Object(_) = changes else { return Err(StrategyError::invalid("changes must be a JSON object")); };
        let mut base = serde_json::to_value(self).map_err(|e| StrategyError::internal(e.to_string()))?;
        merge_json(&mut base, changes);
        let spec: StrategySpec = serde_json::from_value(base).map_err(|e| StrategyError::invalid(format!("strategy after changes is invalid: {e}")))?;
        spec.validate()?;
        Ok(spec)
    }
}

pub const RESERVED_SERIES: &[&str] = &["open", "high", "low", "close", "volume", "turnover"];

fn validate_condition(condition: &Condition, names: &[&str], depth: usize, nodes: &mut usize) -> SResult<()> {
    if depth > MAX_CONDITION_DEPTH { return Err(StrategyError::invalid("condition nesting is too deep")); }
    *nodes += 1;
    if *nodes > MAX_CONDITION_NODES { return Err(StrategyError::invalid("condition tree has too many nodes")); }
    let group_count = usize::from(condition.all.is_some()) + usize::from(condition.any.is_some());
    let comparison_count = usize::from(condition.left.is_some()) + usize::from(condition.operator.is_some()) + usize::from(condition.right.is_some());
    if group_count > 1 || (group_count == 1 && comparison_count != 0) || (group_count == 0 && comparison_count != 3) {
        return Err(StrategyError::invalid("each condition must be exactly one of all/any or a left/operator/right comparison"));
    }
    if group_count == 1 {
        let group = condition.all.as_ref().or(condition.any.as_ref()).expect("group is present");
        if group.is_empty() { return Err(StrategyError::invalid("all/any condition groups must not be empty")); }
        if group.len() > 64 { return Err(StrategyError::invalid("a condition group may contain at most 64 children")); }
        for child in group { validate_condition(child, names, depth + 1, nodes)?; }
        return Ok(());
    }
    let left = condition.left.as_ref().expect("left is present");
    let right = condition.right.as_ref().expect("right is present");
    validate_operand(left, names)?;
    validate_operand(right, names)?;
    match left {
        Operand::Number(value) => { require_finite(*value, "condition operand")?; }
        Operand::Reference(_) => {}
    }
    match right {
        Operand::Number(value) => { require_finite(*value, "condition operand")?; }
        Operand::Reference(_) => {}
    }
    Ok(())
}

fn validate_operand(operand: &Operand, names: &[&str]) -> SResult<()> {
    if let Operand::Reference(name) = operand {
        if !names.contains(&name.as_str()) { return Err(StrategyError::invalid(format!("condition references unknown series '{name}'"))); }
    }
    Ok(())
}

fn validate_risk(risk: &RiskSpec) -> SResult<()> {
    for (name, value) in [("stopLossPct", risk.stop_loss_pct), ("takeProfitPct", risk.take_profit_pct), ("trailingStopPct", risk.trailing_stop_pct)] {
        if let Some(value) = value {
            require_finite(value, name)?;
            if value <= 0.0 || value >= 1.0 { return Err(StrategyError::invalid(format!("{name} must be in (0, 1)"))); }
        }
    }
    if let Some(days) = risk.max_hold_days {
        if days == 0 || days > 10_000 { return Err(StrategyError::invalid("maxHoldDays must be between 1 and 10000")); }
    }
    Ok(())
}

fn validate_costs(costs: &CostSpec) -> SResult<()> {
    for (name, value) in [("commissionBps", costs.commission_bps), ("slippageBps", costs.slippage_bps), ("stampDutySellBps", costs.stamp_duty_sell_bps)] {
        require_finite(value, name)?;
        if value < 0.0 || value > 1000.0 { return Err(StrategyError::invalid(format!("{name} must be between 0 and 1000 basis points"))); }
    }
    Ok(())
}

pub fn parse_date(value: &str, field: &str) -> SResult<NaiveDate> {
    NaiveDate::parse_from_str(value, "%Y-%m-%d").map_err(|_| StrategyError::invalid(format!("{field} must be a YYYY-MM-DD date")))
}

fn merge_json(base: &mut Value, patch: &Value) {
    match (base, patch) {
        (Value::Object(base_map), Value::Object(patch_map)) => {
            for (key, value) in patch_map {
                if value.is_null() {
                    base_map.remove(key);
                } else if let Some(existing) = base_map.get_mut(key) {
                    merge_json(existing, value);
                } else {
                    base_map.insert(key.clone(), value.clone());
                }
            }
        }
        (base, patch) => { *base = patch.clone(); }
    }
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

pub fn eval_condition(condition: &Condition, index: usize, series: &HashMap<String, Vec<Option<f64>>>) -> bool {
    if let Some(group) = &condition.all { return group.iter().all(|child| eval_condition(child, index, series)); }
    if let Some(group) = &condition.any { return group.iter().any(|child| eval_condition(child, index, series)); }
    let (Some(left), Some(operator), Some(right)) = (condition.left.as_ref(), condition.operator, condition.right.as_ref()) else { return false; };
    let value = |operand: &Operand, at: usize| -> Option<f64> {
        match operand { Operand::Number(number) => Some(*number), Operand::Reference(name) => series.get(name)?.get(at).copied().flatten() }
    };
    let (Some(l), Some(r)) = (value(left, index), value(right, index)) else { return false; };
    match operator {
        Operator::Lt => l < r,
        Operator::Le => l <= r,
        Operator::Gt => l > r,
        Operator::Ge => l >= r,
        Operator::Eq => (l - r).abs() < 1e-12,
        Operator::Ne => (l - r).abs() >= 1e-12,
        Operator::CrossesAbove | Operator::CrossesBelow => {
            if index == 0 { return false; }
            let (Some(previous_l), Some(previous_r)) = (value(left, index - 1), value(right, index - 1)) else { return false; };
            if matches!(operator, Operator::CrossesAbove) { previous_l <= previous_r && l > r } else { previous_l >= previous_r && l < r }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn sample() -> StrategySpec {
        serde_json::from_value(serde_json::json!({
            "symbol":"600519.SH","adjust":"backward","from":"2023-01-01","to":"2024-12-31",
            "indicators":[{"name":"fast","kind":"sma","period":10},{"name":"slow","kind":"sma","period":30}],
            "entry":{"all":[{"left":"fast","operator":"crossesAbove","right":"slow"}]},
            "exit":{"any":[{"left":"fast","operator":"crossesBelow","right":"slow"}]},
            "risk":{"stopLossPct":0.08}
        })).unwrap()
    }
    #[test]
    fn validates_nested_conditions_and_rejects_bad_refs() {
        let mut s = sample(); s.validate().unwrap();
        s.entry = serde_json::from_value(serde_json::json!({"all":[{"left":"nope","operator":">","right":1.0}]})).unwrap();
        assert!(s.validate().unwrap_err().message.contains("unknown series"));
    }
    #[test]
    fn merge_changes_replaces_lists_and_removes_null_fields() {
        let s = sample();
        let changed = s.apply_changes(&serde_json::json!({"costs":{"commissionBps":5.0},"risk":{"stopLossPct":null},"indicators":[{"name":"only","kind":"ema","period":20}],"entry":{"all":null,"left":"close","operator":">","right":"only"},"exit":null})).unwrap();
        assert_eq!(changed.costs.commission_bps, 5.0);
        assert_eq!(changed.costs.slippage_bps, 2.0);
        assert_eq!(changed.risk.stop_loss_pct, None);
        assert_eq!(changed.indicators.len(), 1);
    }
    #[test]
    fn rejects_forward_adjusted_data() {
        let mut s = sample(); s.adjust = "forward".to_string();
        assert!(s.validate().is_err());
    }
}
