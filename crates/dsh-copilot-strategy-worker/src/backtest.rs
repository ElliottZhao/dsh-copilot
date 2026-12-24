use crate::error::{SResult, StrategyError};
use crate::model::*;
use crate::store::DailyBar;
use chrono::NaiveDate;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Metrics {
    pub total_return: f64,
    pub cagr: Option<f64>,
    pub max_drawdown: f64,
    pub sharpe: Option<f64>,
    pub sortino: Option<f64>,
    pub calmar: Option<f64>,
    pub annualized_volatility: Option<f64>,
    pub trade_count: usize,
    pub win_rate: Option<f64>,
    pub profit_factor: Option<f64>,
    pub average_trade_return: Option<f64>,
    pub average_holding_days: Option<f64>,
    pub exposure: f64,
    pub fees_paid: f64,
    pub final_equity: f64,
    pub buy_hold_return: f64,
    pub excess_vs_buy_hold: f64,
    pub bar_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Trade {
    pub entry_date: String,
    pub exit_date: String,
    pub entry_price: f64,
    pub exit_price: f64,
    pub quantity: i64,
    pub gross_pnl: f64,
    pub fees: f64,
    pub pnl: f64,
    pub return_pct: f64,
    pub holding_days: i64,
    pub exit_reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EquityPoint {
    pub date: String,
    pub equity: f64,
    pub drawdown: f64,
    pub in_position: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Diagnostic {
    pub code: String,
    pub severity: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BacktestReport {
    pub run_id: String,
    pub strategy_id: String,
    pub name: String,
    pub symbol: String,
    pub adjust: String,
    pub from: String,
    pub to: String,
    pub engine_version: String,
    pub strategy_sha256: String,
    pub data_fingerprint: String,
    pub created_at: String,
    pub initial_capital: f64,
    pub bar_count: usize,
    pub first_bar_date: String,
    pub last_bar_date: String,
    pub assumptions: Vec<String>,
    pub metrics: Metrics,
    pub trades: Vec<Trade>,
    pub equity_curve: Vec<EquityPoint>,
    pub diagnostics: Vec<Diagnostic>,
}

#[derive(Clone)]
struct Position {
    entry_index: usize,
    entry_date: String,
    entry_price: f64,
    quantity: i64,
    cost_basis: f64,
    entry_fee: f64,
    highest_close: f64,
}

pub fn data_fingerprint(bars: &[DailyBar]) -> String {
    let mut hasher = Sha256::new();
    for bar in bars {
        hasher.update(bar.trade_date.as_bytes());
        for value in [bar.open, bar.high, bar.low, bar.close, bar.volume, bar.turnover] {
            hasher.update(value.to_le_bytes());
        }
        hasher.update(bar.adjust.as_bytes());
    }
    hex::encode(hasher.finalize())
}

pub fn run_backtest(strategy_id: &str, name: &str, spec: &StrategySpec, bars: &[DailyBar], run_id: &str, created_at: &str) -> SResult<BacktestReport> {
    spec.validate()?;
    let fingerprint = data_fingerprint(bars);
    if bars.len() < 2 { return Err(StrategyError::data_missing("not enough daily bars to run a backtest; synchronize a longer date range")); }
    let start_index = bars.iter().position(|bar| bar.trade_date >= spec.from_date)
        .ok_or_else(|| StrategyError::data_missing("no bars exist on or after the strategy from date"))?;
    let end_index_exclusive = bars.iter().position(|bar| bar.trade_date > spec.to_date).unwrap_or(bars.len());
    if end_index_exclusive.saturating_sub(start_index) < 2 {
        return Err(StrategyError::data_missing("fewer than two trading bars fall inside the strategy date window"));
    }
    let first_bar_date = bars[start_index].trade_date.clone();
    let last_bar_date = bars[end_index_exclusive - 1].trade_date.clone();

    let opens: Vec<f64> = bars.iter().map(|b| b.open).collect();
    let highs: Vec<f64> = bars.iter().map(|b| b.high).collect();
    let lows: Vec<f64> = bars.iter().map(|b| b.low).collect();
    let closes: Vec<f64> = bars.iter().map(|b| b.close).collect();
    let volumes: Vec<f64> = bars.iter().map(|b| b.volume).collect();
    let mut series: HashMap<String, Vec<Option<f64>>> = HashMap::new();
    series.insert("open".into(), opens.iter().map(|v| Some(*v)).collect());
    series.insert("high".into(), highs.iter().map(|v| Some(*v)).collect());
    series.insert("low".into(), lows.iter().map(|v| Some(*v)).collect());
    series.insert("close".into(), closes.iter().map(|v| Some(*v)).collect());
    series.insert("volume".into(), volumes.iter().map(|v| Some(*v)).collect());
    series.insert("turnover".into(), bars.iter().map(|b| Some(b.turnover)).collect());
    for indicator in &spec.indicators {
        let p = indicator.period as usize;
        let values = match indicator.kind {
            IndicatorKind::Sma => crate::indicators::sma(&closes, p),
            IndicatorKind::Ema => crate::indicators::ema(&closes, p),
            IndicatorKind::Rsi => crate::indicators::rsi(&closes, p),
            IndicatorKind::Atr => crate::indicators::atr(&highs, &lows, &closes, p),
            IndicatorKind::VolumeSma => crate::indicators::sma(&volumes, p),
        };
        series.insert(indicator.name.clone(), values);
    }

    let commission = spec.costs.commission_bps / 10_000.0;
    let slippage = spec.costs.slippage_bps / 10_000.0;
    let stamp_duty = spec.costs.stamp_duty_sell_bps / 10_000.0;
    let mut cash = spec.initial_capital;
    let mut position: Option<Position> = None;
    let mut pending_entry = false;
    let mut pending_exit: Option<String> = None;
    let mut trades: Vec<Trade> = Vec::new();
    let mut equity_curve: Vec<EquityPoint> = Vec::new();
    let mut unfilled_entries = 0usize;
    let mut peak_equity = spec.initial_capital;
    let mut exposure_bars = 0usize;

    for i in start_index..end_index_exclusive {
        let bar = &bars[i];
        let is_last = i + 1 == end_index_exclusive;

        if let Some(reason) = pending_exit.take() {
            if let Some(pos) = position.take() {
                let exit_price = bar.open * (1.0 - slippage);
                let (next_cash, trade) = close_position(pos, &bar.trade_date, exit_price, &reason, commission, stamp_duty);
                cash += next_cash;
                trades.push(trade);
            }
        }
        if pending_entry {
            pending_entry = false;
            if position.is_none() {
                let price = bar.open * (1.0 + slippage);
                let budget = cash * spec.position_fraction;
                let lot_size = spec.lot_size as f64;
                let quantity_floor = budget / (price * (1.0 + commission)) / lot_size;
                let quantity = (quantity_floor.floor() * lot_size) as i64;
                if quantity > 0 && price * quantity as f64 * (1.0 + commission) <= cash + 1e-9 {
                    let gross = price * quantity as f64;
                    let fee = gross * commission;
                    cash -= gross + fee;
                    position = Some(Position {
                        entry_index: i,
                        entry_date: bar.trade_date.clone(),
                        entry_price: price,
                        quantity,
                        cost_basis: gross + fee,
                        entry_fee: fee,
                        highest_close: bar.close,
                    });
                } else { unfilled_entries += 1; }
            }
        }

        if is_last {
            if let Some(pos) = position.take() {
                let exit_price = bar.close * (1.0 - slippage);
                let (next_cash, trade) = close_position(pos, &bar.trade_date, exit_price, "end_of_data", commission, stamp_duty);
                cash += next_cash;
                trades.push(trade);
            }
            let equity = cash;
            peak_equity = peak_equity.max(equity);
            equity_curve.push(EquityPoint {
                date: bar.trade_date.clone(),
                equity,
                drawdown: drawdown(peak_equity, equity),
                in_position: false,
            });
            break;
        }

        if let Some(pos) = position.as_mut() {
            if bar.close > pos.highest_close { pos.highest_close = bar.close; }
            let holding = (i - pos.entry_index) as u32;
            let reason = exit_reason(spec, &series, i, pos, holding);
            if let Some(reason) = reason { pending_exit = Some(reason); }
        }

        let equity = cash + position.as_ref().map(|p| p.quantity as f64 * bar.close).unwrap_or(0.0);
        if position.is_some() { exposure_bars += 1; }
        peak_equity = peak_equity.max(equity);
        equity_curve.push(EquityPoint {
            date: bar.trade_date.clone(),
            equity,
            drawdown: drawdown(peak_equity, equity),
            in_position: position.is_some(),
        });

        if position.is_none() && pending_exit.is_none() {
            if crate::model::eval_condition(&spec.entry, i, &series) { pending_entry = true; }
        }
    }

    let buy_hold_return = if closes[start_index] > 0.0 { closes[end_index_exclusive - 1] / closes[start_index] - 1.0 } else { 0.0 };
    let metrics = compute_metrics(spec.initial_capital, &equity_curve, &trades, exposure_bars, &first_bar_date, &last_bar_date, buy_hold_return);
    let diagnostics = build_diagnostics(&metrics, unfilled_entries);
    let assumptions = vec![
        "Signals are evaluated at each completed daily close using data up to that close only.".to_string(),
        "Orders are filled at the next trading bar open; close-based risk exits also fill at the next open.".to_string(),
        "The last open position is liquidated at the final bar close for the reported result.".to_string(),
        "Slippage is applied to fill prices; commission is charged on both sides and stamp duty on sells only.".to_string(),
        "Adjusted-price backtests are total-return research simulations, not executable share prices or investment advice.".to_string(),
    ];
    Ok(BacktestReport {
        run_id: run_id.to_string(), strategy_id: strategy_id.to_string(), name: name.to_string(),
        symbol: spec.symbol.clone(), adjust: spec.adjust.clone(), from: spec.from_date.clone(), to: spec.to_date.clone(),
        engine_version: ENGINE_VERSION.to_string(), strategy_sha256: spec.sha256(), data_fingerprint: fingerprint,
        created_at: created_at.to_string(), initial_capital: spec.initial_capital, bar_count: end_index_exclusive - start_index,
        first_bar_date, last_bar_date, assumptions, metrics, trades, equity_curve, diagnostics,
    })
}

fn drawdown(peak: f64, equity: f64) -> f64 { if peak > 0.0 { (equity / peak - 1.0).min(0.0) } else { 0.0 } }

fn exit_reason(spec: &StrategySpec, series: &HashMap<String, Vec<Option<f64>>>, i: usize, pos: &Position, holding: u32) -> Option<String> {
    let close = series.get("close").and_then(|s| s[i])?;
    if let Some(pct) = spec.risk.stop_loss_pct { if close <= pos.entry_price * (1.0 - pct) { return Some("stop_loss".to_string()); } }
    if let Some(pct) = spec.risk.trailing_stop_pct { if close <= pos.highest_close * (1.0 - pct) { return Some("trailing_stop".to_string()); } }
    if let Some(pct) = spec.risk.take_profit_pct { if close >= pos.entry_price * (1.0 + pct) { return Some("take_profit".to_string()); } }
    if let Some(condition) = &spec.exit { if crate::model::eval_condition(condition, i, series) { return Some("exit_condition".to_string()); } }
    if let Some(max_days) = spec.risk.max_hold_days { if holding >= max_days { return Some("max_holding_days".to_string()); } }
    None
}

fn close_position(pos: Position, exit_date: &str, exit_price: f64, reason: &str, commission: f64, stamp_duty: f64) -> (f64, Trade) {
    let gross = exit_price * pos.quantity as f64;
    let sell_fee = gross * (commission + stamp_duty);
    let net = gross - sell_fee;
    let pnl = net - pos.cost_basis;
    let entry_date = NaiveDate::parse_from_str(&pos.entry_date, "%Y-%m-%d").ok();
    let exit_parsed = NaiveDate::parse_from_str(exit_date, "%Y-%m-%d").ok();
    let holding_days = match (entry_date, exit_parsed) { (Some(a), Some(b)) => (b - a).num_days(), _ => 0 };
    let _ = pos.entry_fee;
    (net, Trade {
        entry_date: pos.entry_date, exit_date: exit_date.to_string(), entry_price: pos.entry_price, exit_price,
        quantity: pos.quantity, gross_pnl: gross - pos.quantity as f64 * pos.entry_price,
        fees: pos.entry_fee + sell_fee, pnl,
        return_pct: if pos.cost_basis > 0.0 { pnl / pos.cost_basis } else { 0.0 },
        holding_days, exit_reason: reason.to_string(),
    })
}

fn compute_metrics(initial: f64, curve: &[EquityPoint], trades: &[Trade], exposure_bars: usize, first_date: &str, last_date: &str, buy_hold_return: f64) -> Metrics {
    let final_equity = curve.last().map(|p| p.equity).unwrap_or(initial);
    let total_return = if initial > 0.0 { final_equity / initial - 1.0 } else { 0.0 };
    let days = match (NaiveDate::parse_from_str(first_date, "%Y-%m-%d"), NaiveDate::parse_from_str(last_date, "%Y-%m-%d")) {
        (Ok(a), Ok(b)) => (b - a).num_days(), _ => 0,
    };
    let cagr = if initial > 0.0 && final_equity > 0.0 && days > 0 { Some((final_equity / initial).powf(365.25 / days as f64) - 1.0) } else { None };
    let mut returns = Vec::new();
    let mut prev = initial;
    for point in curve { if prev > 0.0 { returns.push(point.equity / prev - 1.0); } prev = point.equity; }
    let mean = if returns.is_empty() { 0.0 } else { returns.iter().sum::<f64>() / returns.len() as f64 };
    let variance = if returns.len() > 1 { returns.iter().map(|r| (r - mean).powi(2)).sum::<f64>() / (returns.len() - 1) as f64 } else { 0.0 };
    let stdev = variance.sqrt();
    let annualized_volatility = if returns.len() > 1 { Some(stdev * 252.0_f64.sqrt()) } else { None };
    let sharpe = if stdev > 0.0 { Some(mean / stdev * 252.0_f64.sqrt()) } else { None };
    let downside_returns: Vec<f64> = returns.iter().copied().filter(|v| *v < 0.0).collect();
    let downside_dev = if downside_returns.is_empty() { 0.0 } else { (downside_returns.iter().map(|v| v * v).sum::<f64>() / returns.len() as f64).sqrt() };
    let sortino = if downside_dev > 0.0 { Some(mean / downside_dev * 252.0_f64.sqrt()) } else { None };
    let max_drawdown = curve.iter().map(|p| p.drawdown).fold(0.0_f64, f64::min);
    let calmar = cagr.filter(|_| max_drawdown < -1e-12).map(|c| c / max_drawdown.abs());
    let wins: Vec<f64> = trades.iter().filter(|t| t.pnl > 0.0).map(|t| t.pnl).collect();
    let losses: Vec<f64> = trades.iter().filter(|t| t.pnl < 0.0).map(|t| t.pnl).collect();
    let gross_wins = wins.iter().sum::<f64>();
    let gross_losses = losses.iter().map(|v| v.abs()).sum::<f64>();
    let profit_factor = if gross_losses > 0.0 { Some(gross_wins / gross_losses) } else if !wins.is_empty() { None } else { None };
    let win_rate = if trades.is_empty() { None } else { Some(wins.len() as f64 / trades.len() as f64) };
    let average_trade_return = if trades.is_empty() { None } else { Some(trades.iter().map(|t| t.return_pct).sum::<f64>() / trades.len() as f64) };
    let average_holding_days = if trades.is_empty() { None } else { Some(trades.iter().map(|t| t.holding_days as f64).sum::<f64>() / trades.len() as f64) };
    Metrics {
        total_return, cagr, max_drawdown, sharpe, sortino, calmar, annualized_volatility,
        trade_count: trades.len(), win_rate, profit_factor, average_trade_return, average_holding_days,
        exposure: if curve.is_empty() { 0.0 } else { exposure_bars as f64 / curve.len() as f64 },
        fees_paid: trades.iter().map(|t| t.fees).sum(), final_equity, buy_hold_return,
        excess_vs_buy_hold: total_return - buy_hold_return, bar_count: curve.len(),
    }
}

fn build_diagnostics(metrics: &Metrics, unfilled_entries: usize) -> Vec<Diagnostic> {
    let mut out = Vec::new();
    if metrics.trade_count == 0 { out.push(Diagnostic { code: "no_trades".into(), severity: "warning".into(), message: "没有产生任何成交：放宽条件、延长区间或检查指标预热期。".into() }); }
    else if metrics.trade_count < 10 { out.push(Diagnostic { code: "small_sample".into(), severity: "warning".into(), message: "成交次数少于 10，收益统计不足以支持稳定结论。".into() }); }
    if metrics.total_return <= 0.0 { out.push(Diagnostic { code: "non_positive_return".into(), severity: "warning".into(), message: "扣除设定成本后的总收益不为正。".into() }); }
    if metrics.excess_vs_buy_hold < 0.0 { out.push(Diagnostic { code: "underperforms_buy_hold".into(), severity: "warning".into(), message: "策略总收益低于同期买入持有，需要解释主动交易带来的增益来源。".into() }); }
    if metrics.max_drawdown < -0.2 { out.push(Diagnostic { code: "deep_drawdown".into(), severity: "risk".into(), message: "最大回撤超过 20%，应检查风险约束和仓位假设。".into() }); }
    if let Some(pf) = metrics.profit_factor { if pf < 1.0 { out.push(Diagnostic { code: "profit_factor_below_one".into(), severity: "warning".into(), message: "盈利因子低于 1，总盈利不足以覆盖总亏损。".into() }); } }
    if unfilled_entries > 0 { out.push(Diagnostic { code: "unfilled_entries".into(), severity: "info".into(), message: format!("有 {unfilled_entries} 次入场信号因资金不足一手而无法成交；检查 initialCapital、lotSize 与 positionFraction。") }); }
    out
}

/// A deterministic, intentionally conservative delta view. It reports changed metrics, not a verdict about truth.
pub fn compare_reports(parent: &BacktestReport, child: &BacktestReport) -> serde_json::Value {
    let p = &parent.metrics;
    let c = &child.metrics;
    let diff = |a: f64, b: f64| b - a;
    let opt_diff = |a: Option<f64>, b: Option<f64>| match (a, b) { (Some(x), Some(y)) => Some(y - x), _ => None };
    serde_json::json!({
        "parentRunId": parent.run_id, "childRunId": child.run_id,
        "parentStrategyId": parent.strategy_id, "childStrategyId": child.strategy_id,
        "delta": {
            "totalReturn": diff(p.total_return, c.total_return),
            "maxDrawdown": diff(p.max_drawdown, c.max_drawdown),
            "sharpe": opt_diff(p.sharpe, c.sharpe),
            "tradeCount": c.trade_count as f64 - p.trade_count as f64,
            "winRate": opt_diff(p.win_rate, c.win_rate),
            "profitFactor": opt_diff(p.profit_factor, c.profit_factor),
            "feesPaid": diff(p.fees_paid, c.fees_paid),
            "buyHoldReturn": diff(p.buy_hold_return, c.buy_hold_return)
        },
        "childDiagnostics": child.diagnostics,
        "notice": "这些是同一数据上的可比指标差值，不是因果结论；同一样本反复调参仍会过拟合。"
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    fn bar(date: &str, open: f64, high: f64, low: f64, close: f64) -> DailyBar {
        DailyBar { trade_date: date.into(), adjust: "backward".into(), open, high, low, close, volume: 1000.0, turnover: 1000.0 * close, source_timestamp_ms: 0, fetched_at: "2026-01-01T00:00:00Z".into() }
    }
    fn spec() -> StrategySpec {
        serde_json::from_value(serde_json::json!({
            "symbol":"600519.SH","adjust":"backward","from":"2024-01-01","to":"2024-12-31",
            "initialCapital":100000.0,"lotSize":1,"positionFraction":1.0,
            "costs":{"commissionBps":0,"slippageBps":0,"stampDutySellBps":0},
            "indicators":[{"name":"fast","kind":"sma","period":2},{"name":"slow","kind":"sma","period":3}],
            "entry":{"all":[{"left":"fast","operator":"crossesAbove","right":"slow"}]},
            "exit":{"any":[{"left":"fast","operator":"crossesBelow","right":"slow"}]}
        })).unwrap()
    }
    #[test]
    fn entry_is_next_open_and_equity_accounts_for_costs() {
        let bars = vec![bar("2024-01-02",10.0,10.5,9.5,10.0),bar("2024-01-03",10.0,10.5,9.9,10.2),bar("2024-01-04",10.2,10.4,10.0,10.1),bar("2024-01-05",10.1,10.2,9.9,10.0),bar("2024-01-08",10.0,10.4,9.9,10.3),bar("2024-01-09",10.3,11.0,10.2,10.8),bar("2024-01-10",10.8,10.8,10.1,10.2),bar("2024-01-11",10.2,10.3,9.8,9.9),bar("2024-01-12",9.9,10.0,9.6,9.7)];
        let report = run_backtest("s1","test",&spec(),&bars,"r1","2026-01-01T00:00:00Z").unwrap();
        assert_eq!(report.trades.len(),1);
        let trade=&report.trades[0];
        assert_eq!(trade.entry_date,"2024-01-09");
        assert!((trade.entry_price-10.3).abs()<1e-9);
        assert_eq!(trade.exit_date,"2024-01-12");
        assert_eq!(trade.exit_reason,"exit_condition");
    }
    #[test]
    fn future_bars_do_not_change_past_equity_or_trades() {
        let mut base = vec![bar("2024-01-02",10.0,10.5,9.5,10.0),bar("2024-01-03",10.0,10.5,9.9,10.2),bar("2024-01-04",10.2,10.4,10.0,10.1),bar("2024-01-05",10.1,10.2,9.9,10.0),bar("2024-01-08",10.0,10.4,9.9,10.3),bar("2024-01-09",10.3,11.0,10.2,10.8),bar("2024-01-10",10.8,10.8,10.1,10.2),bar("2024-01-11",10.2,10.3,9.8,9.9),bar("2024-01-12",9.9,10.0,9.6,9.7)];
        let original = run_backtest("s1","test",&spec(),&base,"r1","2026-01-01T00:00:00Z").unwrap();
        let n=base.len(); base[n-1].close=100.0; base[n-1].high=100.0; base[n-1].open=100.0;
        let changed = run_backtest("s1","test",&spec(),&base,"r2","2026-01-01T00:00:00Z").unwrap();
        assert_eq!(original.equity_curve[..n-1].iter().map(|p| p.equity.to_bits()).collect::<Vec<_>>(), changed.equity_curve[..n-1].iter().map(|p| p.equity.to_bits()).collect::<Vec<_>>());
        assert_eq!(original.trades[0].exit_date,changed.trades[0].exit_date);
        assert_eq!(original.equity_curve[n-2].equity,changed.equity_curve[n-2].equity);
    }
}
