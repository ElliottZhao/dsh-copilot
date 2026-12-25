use crate::error::{SResult, StrategyError};
use crate::model::{parse_date, sha256_hex};
use crate::store::{DailyBar, Security};
use chrono::{DateTime, FixedOffset, TimeZone};
use reqwest::blocking::Client;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeSet;
use std::time::Duration;

const DEFAULT_BASE: &str = "https://fuyao.aicubes.cn";
const DEFAULT_TIMEOUT_SECS: u64 = 30;

#[derive(Debug, Clone)]
pub struct HithinkClient {
    http: Client,
    base: String,
    api_key: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchItem {
    pub thscode: String,
    pub ticker: String,
    pub name: String,
    pub exchange: Option<String>,
    pub asset_type: Option<String>,
    pub currency: Option<String>,
    pub list_date: Option<String>,
    pub source_timestamp_ms: Option<i64>,
}

#[derive(Debug, Clone)]
pub struct FetchBarsResult {
    pub bars: Vec<DailyBar>,
    pub request_id: Option<String>,
    pub source_timestamp_ms: Option<i64>,
}

#[derive(Debug, Clone)]
struct ApiData {
    data: Value,
    request_id: Option<String>,
}

impl HithinkClient {
    pub fn from_env() -> SResult<Self> {
        let base = std::env::var("DSH_STRATEGY_HITHINK_BASE_URL").unwrap_or_else(|_| DEFAULT_BASE.to_string());
        let api_key = match std::env::var("HITHINK_FINANCE_API_KEY") { Ok(value) if !value.trim().is_empty() => Some(value), _ => None };
        Self::new(base, api_key)
    }
    pub fn new(base: String, api_key: Option<String>) -> SResult<Self> {
        let http = Client::builder().timeout(Duration::from_secs(DEFAULT_TIMEOUT_SECS)).build().map_err(|e| StrategyError::new("STRATEGY_UPSTREAM_UNAVAILABLE", format!("cannot construct HTTP client: {e}")).retryable(true))?;
        Ok(Self { http, base: base.trim_end_matches('/').to_string(), api_key })
    }
    pub fn has_key(&self) -> bool { self.api_key.as_deref().is_some_and(|v| !v.trim().is_empty()) }

    /// Temporarily replace the request credential. Returns the previous value so the worker can
    /// restore its own environment fallback after a single host-authorised operation. The value is
    /// never serialized, persisted or included in errors.
    pub fn replace_api_key(&mut self, key: Option<String>) -> Option<String> {
        std::mem::replace(&mut self.api_key, key)
    }

    fn get(&self, path: &str, query: &[(&str, String)]) -> SResult<ApiData> {
        let key = self.api_key.as_deref().filter(|v| !v.trim().is_empty()).ok_or_else(|| StrategyError::new("STRATEGY_AUTH_REQUIRED", "Hithink API credential is not configured. Set HITHINK_FINANCE_API_KEY in the environment that launches DSH; never pass it as a tool argument."))?;
        let url = format!("{}{}", self.base, path);
        let response = self.http.get(&url).query(query).header("X-api-key", key).send().map_err(|e| {
            let timeout = e.is_timeout();
            StrategyError::new("STRATEGY_UPSTREAM_UNAVAILABLE", format!("Hithink request failed ({})", if timeout { "timeout" } else { "network error" })).retryable(true)
        })?;
        let status = response.status();
        let body: Value = response.json().map_err(|_| {
            StrategyError::new("STRATEGY_UPSTREAM_REJECTED", format!("Hithink returned HTTP {} without a JSON envelope", status.as_u16())).retryable(status.is_server_error())
        })?;
        let code = body.get("code").and_then(Value::as_i64).unwrap_or(-1);
        let request_id = body.get("request_id").and_then(Value::as_str).map(str::to_string);
        if status.is_success() && code == 0 {
            return Ok(ApiData { data: body.get("data").cloned().unwrap_or(Value::Null), request_id });
        }
        let upstream_message = body.get("message").and_then(Value::as_str).unwrap_or("");
        Err(map_hithink_error(status.as_u16(), code, upstream_message, request_id))
    }

    pub fn search(&self, query: &str, limit: u32) -> SResult<Vec<SearchItem>> {
        let trimmed = query.trim();
        if trimmed.is_empty() || trimmed.chars().count() > 64 { return Err(StrategyError::invalid("symbol query must contain 1-64 characters")); }
        let response = self.get("/api/meta/tickers/search", &[("q", trimmed.to_string()), ("asset_type", "a-share".to_string()), ("limit", limit.clamp(1, 50).to_string())])?;
        parse_search_data(&response.data, response.request_id.as_deref())
    }

    pub fn fetch_daily_bars(&self, thscode: &str, from_date: &str, to_date: &str, adjust: &str, fetched_at: &str) -> SResult<FetchBarsResult> {
        validate_adjust(adjust)?;
        let from = parse_date(from_date, "from")?;
        let to = parse_date(to_date, "to")?;
        if from > to { return Err(StrategyError::invalid("from must not be after to")); }
        if (to - from).num_days() > 3660 { return Err(StrategyError::invalid("the Hithink history window must not exceed ten years")); }
        let shanghai = FixedOffset::east_opt(8 * 3600).expect("valid offset");
        let start_ms = shanghai.from_local_datetime(&from.and_hms_opt(0, 0, 0).unwrap()).single().ok_or_else(|| StrategyError::invalid("invalid start date"))?.timestamp_millis();
        let end_ms = shanghai.from_local_datetime(&to.and_hms_milli_opt(23, 59, 59, 999).unwrap()).single().ok_or_else(|| StrategyError::invalid("invalid end date"))?.timestamp_millis();
        let response = self.get("/api/a-share/prices/historical", &[
            ("thscode", thscode.to_string()), ("interval", "1d".to_string()), ("start", start_ms.to_string()), ("end", end_ms.to_string()), ("adjust", adjust.to_string())
        ])?;
        let (bars, source_timestamp_ms) = parse_historical_data(&response.data, thscode, adjust, from_date, to_date, &fetched_at.to_string())?;
        if bars.is_empty() { return Err(StrategyError::data_missing(format!("Hithink returned no daily bars for {thscode} in {from_date}..{to_date} with adjust={adjust}"))); }
        Ok(FetchBarsResult { bars, request_id: response.request_id, source_timestamp_ms })
    }
}

fn validate_adjust(adjust: &str) -> SResult<()> {
    if adjust != "backward" && adjust != "none" { return Err(StrategyError::invalid("adjust must be backward or none; forward adjustment is intentionally not accepted")); }
    Ok(())
}

fn map_hithink_error(http_status: u16, code: i64, message: &str, request_id: Option<String>) -> StrategyError {
    let mut details = serde_json::json!({"upstreamCode": code, "httpStatus": http_status});
    if let Some(id) = request_id.as_ref() { details["requestId"] = Value::String(id.clone()); }
    let lower = message.to_ascii_lowercase();
    let (error_code, safe_message, retryable) = match code {
        1001..=1004 => ("STRATEGY_UPSTREAM_REJECTED", "Hithink rejected the request parameters", false),
        2001 | 2003 => ("STRATEGY_AUTH_REQUIRED", "Hithink credential is missing or invalid. Configure it through the environment, not a tool argument.", false),
        2004 => ("STRATEGY_NOT_ENTITLED", "The configured Hithink credential is not entitled to this capability", false),
        3001 => ("STRATEGY_NOT_FOUND", "Hithink did not find the requested instrument", false),
        3002 => ("STRATEGY_DATA_NOT_READY", "Hithink data is not ready yet; retry later", true),
        3004 => ("STRATEGY_NOT_SUPPORTED", "Hithink does not support this capability for the target", false),
        4001 if lower.contains("daily") => ("STRATEGY_DAILY_LIMITED", "Hithink daily quota is exhausted; automatic retry is disabled until you explicitly try again", false),
        4001 => ("STRATEGY_RATE_LIMITED", "Hithink rate limit reached; reduce concurrency and retry later", true),
        5001..=5999 => ("STRATEGY_UPSTREAM_UNAVAILABLE", "Hithink service is temporarily unavailable", true),
        0 => ("STRATEGY_AUTH_REQUIRED", "Hithink returned an unsuccessful response without a recognized code", false),
        _ => ("STRATEGY_UPSTREAM_REJECTED", "Hithink returned a business error", http_status >= 500),
    };
    StrategyError::new(error_code, safe_message).retryable(retryable).details(details)
}

pub fn parse_search_data(data: &Value, request_id: Option<&str>) -> SResult<Vec<SearchItem>> {
    let items = data.get("item").and_then(Value::as_array).ok_or_else(|| StrategyError::new("STRATEGY_UPSTREAM_CONTRACT", "Hithink ticker search response has no data.item array").details(serde_json::json!({"requestId": request_id})))?;
    let source_timestamp_ms = data.get("timestamp").and_then(Value::as_i64);
    let mut out = Vec::new();
    for item in items {
        let Some(thscode) = item.get("thscode").and_then(Value::as_str) else { continue; };
        if thscode.len() != 9 || !thscode.ends_with(".SH") && !thscode.ends_with(".SZ") && !thscode.ends_with(".BJ") { continue; }
        let Some(ticker) = item.get("ticker").and_then(Value::as_str) else { continue; };
        let Some(name) = item.get("name").and_then(Value::as_str) else { continue; };
        out.push(SearchItem {
            thscode: thscode.to_string(), ticker: ticker.to_string(), name: name.to_string(),
            exchange: item.get("exchange").and_then(Value::as_str).map(str::to_string),
            asset_type: item.get("asset_type").and_then(Value::as_str).map(str::to_string),
            currency: item.get("currency").and_then(Value::as_str).map(str::to_string),
            list_date: item.get("list_date").and_then(Value::as_str).map(str::to_string),
            source_timestamp_ms,
        });
    }
    Ok(out)
}

fn parse_historical_data(data: &Value, _thscode: &str, adjust: &str, from_date: &str, to_date: &str, fetched_at: &str) -> SResult<(Vec<DailyBar>, Option<i64>)> {
    let rows = data.get("item").and_then(Value::as_array).ok_or_else(|| StrategyError::new("STRATEGY_UPSTREAM_CONTRACT", "Hithink historical response has no data.item array"))?;
    let source_timestamp_ms = data.get("timestamp").and_then(Value::as_i64);
    let shanghai = FixedOffset::east_opt(8 * 3600).expect("valid offset");
    let mut bars = Vec::with_capacity(rows.len());
    let mut seen = BTreeSet::new();
    for (index, row) in rows.iter().enumerate() {
        let date_ms = row.get("date_ms").and_then(Value::as_i64).ok_or_else(|| contract_error(index, "date_ms"))?;
        let date = DateTime::from_timestamp_millis(date_ms).ok_or_else(|| contract_error(index, "date_ms timestamp"))?.with_timezone(&shanghai).date_naive().format("%Y-%m-%d").to_string();
        if date.as_str() < from_date || date.as_str() > to_date { return Err(StrategyError::new("STRATEGY_UPSTREAM_CONTRACT", format!("Hithink returned a bar outside the requested window at row {index}"))); }
        if !seen.insert(date.clone()) { return Err(StrategyError::new("STRATEGY_UPSTREAM_CONTRACT", format!("Hithink returned duplicate daily bars at row {index}"))); }
        let open = number(row, "open_price", index)?;
        let high = number(row, "high_price", index)?;
        let low = number(row, "low_price", index)?;
        let close = number(row, "close_price", index)?;
        let volume = number(row, "volume", index)?;
        let turnover = number(row, "turnover", index)?;
        if open <= 0.0 || low <= 0.0 || high <= 0.0 || close <= 0.0 { return Err(StrategyError::new("STRATEGY_UPSTREAM_CONTRACT", format!("Hithink returned non-positive price at row {index}"))); }
        if high < open.max(close) || low > open.min(close) || high < low { return Err(StrategyError::new("STRATEGY_UPSTREAM_CONTRACT", format!("Hithink returned inconsistent OHLC at row {index}"))); }
        if volume < 0.0 || turnover < 0.0 { return Err(StrategyError::new("STRATEGY_UPSTREAM_CONTRACT", format!("Hithink returned negative volume or turnover at row {index}"))); }
        bars.push(DailyBar { trade_date: date, adjust: adjust.to_string(), open, high, low, close, volume, turnover, source_timestamp_ms: source_timestamp_ms.unwrap_or(0), fetched_at: fetched_at.to_string() });
    }
    bars.sort_by(|a, b| a.trade_date.cmp(&b.trade_date));
    Ok((bars, source_timestamp_ms))
}

fn number(row: &Value, key: &str, index: usize) -> SResult<f64> {
    let value = row.get(key).and_then(Value::as_f64).ok_or_else(|| contract_error(index, key))?;
    if value.is_finite() { Ok(value) } else { Err(contract_error(index, key)) }
}
fn contract_error(index: usize, field: &str) -> StrategyError { StrategyError::new("STRATEGY_UPSTREAM_CONTRACT", format!("Hithink response row {index} has an invalid {field}")) }

pub fn security_from_search(item: &SearchItem, now: &str) -> Security {
    Security { thscode: item.thscode.clone(), ticker: item.ticker.clone(), name: item.name.clone(), exchange: item.exchange.clone(), asset_type: item.asset_type.clone(), currency: item.currency.clone(), list_date: item.list_date.clone(), updated_at: now.to_string(), source_timestamp_ms: item.source_timestamp_ms }
}

pub fn resolve_search_match(query: &str, items: &[SearchItem]) -> Option<SearchItem> {
    let wanted = query.trim();
    let exact: Vec<&SearchItem> = items.iter().filter(|item| item.thscode.eq_ignore_ascii_case(wanted) || item.ticker == wanted || item.name == wanted).collect();
    if exact.len() == 1 { return Some(exact[0].clone()); }
    None
}

pub fn stable_request_fingerprint(tokens: &[&str]) -> String { sha256_hex(tokens.join("\u{1f}").as_bytes()) }

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn parses_search_items_and_ignores_non_a_share_codes() {
        let data = serde_json::json!({"timestamp": 1716105600000_i64, "item":[
            {"thscode":"601318.SH","ticker":"601318","name":"中国平安","exchange":"SH","asset_type":"a-share","currency":"CNY","list_date":"2007-03-01"},
            {"thscode":"123456.HK","ticker":"123456","name":"Other","exchange":"HK","asset_type":"hk","currency":"HKD"}
        ]});
        let items = parse_search_data(&data, Some("r1")).unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].name, "中国平安");
    }
    #[test]
    fn parses_shanghai_dates_and_rejects_bad_ohlc() {
        let data = serde_json::json!({"timestamp": 1716105600000_i64, "item":[{"date_ms":1719936000000_i64,"open_price":10.0,"high_price":11.0,"low_price":9.0,"close_price":10.5,"volume":1000.0,"turnover":10500.0}]});
        let (bars, _) = parse_historical_data(&data,"600519.SH","backward","2024-01-01","2024-12-31","2026-01-01T00:00:00Z").unwrap();
        assert_eq!(bars.len(),1);
        assert_eq!(bars[0].trade_date, "2024-07-03");
        let bad = serde_json::json!({"item":[{"date_ms":1719936000000_i64,"open_price":10.0,"high_price":9.0,"low_price":8.0,"close_price":10.5,"volume":1.0,"turnover":1.0}]});
        assert!(parse_historical_data(&bad,"600519.SH","backward","2024-01-01","2024-12-31","x").is_err());
    }
    #[test]
    fn request_credential_override_restores_previous_environment_key() {
        let mut client = HithinkClient::new("http://127.0.0.1:1".into(), Some("env-key".into())).unwrap();
        assert!(client.has_key());
        let previous = client.replace_api_key(Some("request-key".into()));
        assert_eq!(previous.as_deref(), Some("env-key"));
        assert!(client.has_key());
        client.replace_api_key(previous);
        assert!(client.has_key());
        let mut bare = HithinkClient::new("http://127.0.0.1:1".into(), None).unwrap();
        assert!(!bare.has_key());
        let previous = bare.replace_api_key(Some("request-key".into()));
        assert_eq!(previous, None);
        bare.replace_api_key(previous);
        assert!(!bare.has_key());
    }

    #[test]
    fn missing_key_returns_auth_error_without_network() {
        let client = HithinkClient::new("http://127.0.0.1:1".into(), None).unwrap();
        assert_eq!(client.search("600519", 5).unwrap_err().code, "STRATEGY_AUTH_REQUIRED");
    }
}
