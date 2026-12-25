use crate::error::{SResult, StrategyError};
use crate::service::{self, StrategyService};
use serde_json::{json, Value};
use std::io::{self, BufRead, Write};

pub const MAX_LINE_BYTES: usize = 8 * 1024 * 1024;

pub fn dispatch(service: &mut StrategyService, method: &str, params: &Value) -> SResult<Value> {
    match method {
        "ping" | "status" => service.status(),
        "data.status" => service.data_status(),
        "data.sync" => service.data_sync(params),
        "strategy.design" => service.design(params),
        "strategy.run" => service.run(params),
        "strategy.report" => service.report(params),
        "strategy.list" => service.list(params),
        "strategy.analyze" => service.analyze(params),
        "strategy.iterate" => service.iterate(params),
        "strategy.context" => service.context(params),
        "memory.link" => service.link_memory(params),
        _ => Err(StrategyError::new("STRATEGY_UNSUPPORTED", format!("unknown Strategy Lab method: {}", method.chars().take(80).collect::<String>()))),
    }
}

pub fn process_line(service: &mut StrategyService, line: &str) -> Value {
    let parsed: Value = match serde_json::from_str(line) {
        Ok(value) => value,
        Err(_) => return error_response(Value::Null, StrategyError::invalid("request must be valid JSON")),
    };
    let id = parsed.get("id").cloned().unwrap_or(Value::Null);
    if parsed.get("type").and_then(Value::as_str) != Some("req") {
        return error_response(id, StrategyError::invalid("request type must be req"));
    }
    let Some(method) = parsed.get("method").and_then(Value::as_str) else {
        return error_response(id, StrategyError::invalid("request method is required"));
    };
    let params = parsed.get("params").cloned().unwrap_or_else(|| json!({}));
    if !params.is_object() {
        return error_response(id, StrategyError::invalid("request params must be an object"));
    }
    let api_key = match parsed.get("credential") {
        None | Some(Value::Null) => None,
        Some(Value::Object(object)) => match object.get("apiKey") {
            None | Some(Value::Null) => None,
            Some(Value::String(value)) => Some(value.clone()),
            _ => return error_response(id, StrategyError::invalid("credential.apiKey must be a string when present")),
        },
        _ => return error_response(id, StrategyError::invalid("credential must be an object when present")),
    };
    let previous_key = api_key.map(|key| service.hithink.replace_api_key(Some(key)));
    let result = dispatch(service, method, &params);
    if let Some(previous) = previous_key { service.hithink.replace_api_key(previous); }
    match result {
        Ok(result) => json!({"type": "res", "id": id, "ok": true, "result": result}),
        Err(error) => error_response(id, error),
    }
}

fn error_response(id: Value, error: StrategyError) -> Value {
    json!({"type": "res", "id": id, "ok": false, "error": error})
}

pub fn run_stdio() -> SResult<()> {
    let db_path = std::env::var("DSH_STRATEGY_DB").map_err(|_| StrategyError::new("STRATEGY_CONFIGURATION", "DSH_STRATEGY_DB must name the Strategy Lab DuckDB file"))?;
    if db_path.trim().is_empty() { return Err(StrategyError::new("STRATEGY_CONFIGURATION", "DSH_STRATEGY_DB must not be empty")); }
    let mut service = StrategyService::open(std::path::Path::new(&db_path))?;
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut out = io::BufWriter::new(stdout.lock());
    writeln!(out, "{}", json!({"type":"ready","protocolVersion":service::PROTOCOL_VERSION,"schemaVersion":service.store.schema_version()?,"workerVersion":service::WORKER_VERSION,"build":{"name":"dsh-copilot-strategy-worker","target":format!("{}-{}", std::env::consts::OS, std::env::consts::ARCH)},"database":"DuckDB"})).map_err(|e| StrategyError::internal(e.to_string()))?;
    out.flush().map_err(|e| StrategyError::internal(e.to_string()))?;

    let mut reader = stdin.lock();
    loop {
        let mut line = String::new();
        let read = reader.read_line(&mut line).map_err(|e| StrategyError::internal(e.to_string()))?;
        if read == 0 { break; }
        if line.len() > MAX_LINE_BYTES {
            let response = error_response(Value::Null, StrategyError::invalid("request line exceeds the 8 MiB limit"));
            writeln!(out, "{}", response).ok(); out.flush().ok(); continue;
        }
        let trimmed = line.trim();
        if trimmed.is_empty() { continue; }
        let response = process_line(&mut service, trimmed);
        writeln!(out, "{}", response).map_err(|e| StrategyError::internal(e.to_string()))?;
        out.flush().map_err(|e| StrategyError::internal(e.to_string()))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::DailyBar;

    fn temp_db(label: &str) -> std::path::PathBuf {
        std::env::temp_dir().join(format!("dsh-strategy-{label}-{}", crate::store::new_id("t"))).join("strategy.duckdb")
    }

    #[test]
    fn protocol_returns_typed_errors_without_panicking() {
        let path = temp_db("protocol");
        let mut service = StrategyService::open(&path).unwrap();
        let ok = process_line(&mut service, r#"{"type":"req","id":7,"method":"ping","params":{}}"#);
        assert_eq!(ok["ok"], true);
        assert_eq!(ok["id"], 7);
        let unknown = process_line(&mut service, r#"{"type":"req","id":8,"method":"nope","params":{}}"#);
        assert_eq!(unknown["ok"], false);
        assert_eq!(unknown["error"]["code"], "STRATEGY_UNSUPPORTED");
        let malformed = process_line(&mut service, "not-json");
        assert_eq!(malformed["ok"], false);
        assert_eq!(malformed["error"]["code"], "STRATEGY_INVALID_INPUT");
        drop(service);
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn lifecycle_design_run_analyze_iterate_and_report_are_persisted() {
        let path = temp_db("lifecycle");
        let mut service = StrategyService::open(&path).unwrap();
        let mut bars = Vec::new();
        let start = chrono::NaiveDate::from_ymd_opt(2024, 1, 2).unwrap();
        for i in 0..160usize {
            let date = (start + chrono::Duration::days(i as i64)).format("%Y-%m-%d").to_string();
            let close = 100.0 + i as f64 * 0.06 + 10.0 * (i as f64 / 8.0).sin() + 2.0 * (i as f64 / 3.0).sin();
            let open = close + 0.5 * (i as f64 / 2.0).sin();
            bars.push(DailyBar { trade_date: date, adjust: "backward".into(), open, high: open.max(close) + 1.1, low: open.min(close) - 1.1, close, volume: 100000.0 + i as f64, turnover: 100000.0 * close, source_timestamp_ms: 1, fetched_at: "2026-01-01T00:00:00Z".into() });
        }
        service.store.replace_bars("600519.SH", "backward", &bars.first().unwrap().trade_date.clone(), &bars.last().unwrap().trade_date.clone(), &bars).unwrap();
        let spec = json!({
            "symbol":"600519.SH","adjust":"backward","from":bars.first().unwrap().trade_date,"to":bars.last().unwrap().trade_date,
            "initialCapital":1000000.0,"lotSize":1,"positionFraction":0.9,
            "indicators":[{"name":"fast","kind":"sma","period":4},{"name":"slow","kind":"sma","period":12}],
            "entry":{"all":[{"left":"fast","operator":"crossesAbove","right":"slow"}]},
            "exit":{"any":[{"left":"fast","operator":"crossesBelow","right":"slow"}]},
            "risk":{"stopLossPct":0.06,"maxHoldDays":40},
            "costs":{"commissionBps":0.0,"slippageBps":0.0,"stampDutySellBps":0.0}
        });
        let designed = service.design(&json!({"name":"Rust lifecycle","thesis":"SMA cross should be evaluated with costs and an out-of-sample check.","spec":spec})).unwrap();
        let strategy_id = designed["strategy"]["id"].as_str().unwrap().to_string();
        let run = service.run(&json!({"strategyId": strategy_id})).unwrap();
        assert_eq!(run["status"], "completed");
        assert!(run["report"]["metrics"]["tradeCount"].as_u64().unwrap() > 0);
        let run_id = run["report"]["runId"].as_str().unwrap().to_string();
        let report = service.report(&json!({"runId": run_id, "tradesLimit": 1, "equityPoints": 2})).unwrap();
        assert!(report["report"]["trades"].as_array().unwrap().len() <= 1);
        assert!(report["report"]["equityCurve"].as_array().unwrap().len() <= 2);
        let analysis = service.analyze(&json!({"runId": run_id})).unwrap();
        assert_eq!(analysis["tradeSummary"]["tradeCount"], run["report"]["metrics"]["tradeCount"]);
        let iterated = service.iterate(&json!({"strategyId": strategy_id, "reason":"reduce maxHoldDays", "changes":{"risk":{"maxHoldDays":20}}})).unwrap();
        assert_eq!(iterated["strategy"]["version"], 2);
        assert!(iterated["comparison"]["delta"]["totalReturn"].is_number());
        assert!(iterated["report"]["runId"].is_string());
        let listed = service.list(&json!({"limit":10})).unwrap();
        assert_eq!(listed["count"], 2);
        let path_copy = path.clone();
        drop(service);
        let reopened = StrategyService::open(&path_copy).unwrap();
        assert_eq!(reopened.list(&json!({})).unwrap()["count"], 2);
        assert_eq!(reopened.report(&json!({"runId": run_id})).unwrap()["report"]["runId"], run_id);
        drop(reopened);
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }
}
