use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StrategyError {
    pub code: String,
    pub message: String,
    pub retryable: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub details: Option<Value>,
}

pub type SResult<T> = Result<T, StrategyError>;

impl StrategyError {
    pub fn new(code: &str, message: impl Into<String>) -> Self {
        Self { code: code.to_string(), message: message.into(), retryable: false, details: None }
    }
    pub fn retryable(mut self, retryable: bool) -> Self { self.retryable = retryable; self }
    pub fn details(mut self, details: Value) -> Self { self.details = Some(details); self }
    pub fn invalid(message: impl Into<String>) -> Self { Self::new("STRATEGY_INVALID_INPUT", message) }
    pub fn not_found(message: impl Into<String>) -> Self { Self::new("STRATEGY_NOT_FOUND", message) }
    pub fn data_missing(message: impl Into<String>) -> Self { Self::new("STRATEGY_DATA_MISSING", message) }
    pub fn internal(message: impl Into<String>) -> Self { Self::new("STRATEGY_INTERNAL", message) }
}

impl std::fmt::Display for StrategyError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}
impl std::error::Error for StrategyError {}

impl From<duckdb::Error> for StrategyError {
    fn from(value: duckdb::Error) -> Self {
        Self::new("STRATEGY_STORAGE_FAILED", format!("DuckDB error: {value}"))
    }
}

impl From<serde_json::Error> for StrategyError {
    fn from(value: serde_json::Error) -> Self { Self::invalid(format!("invalid JSON: {value}")) }
}

pub fn require_finite(value: f64, name: &str) -> SResult<f64> {
    if value.is_finite() { Ok(value) } else { Err(StrategyError::invalid(format!("{name} must be a finite number"))) }
}