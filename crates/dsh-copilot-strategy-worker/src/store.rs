use crate::backtest::BacktestReport;
use crate::error::{SResult, StrategyError};
use crate::model::{StrategySpec, sha256_hex};
use duckdb::{Connection, params};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

static ID_COUNTER: AtomicU64 = AtomicU64::new(1);

pub fn new_id(prefix: &str) -> String {
    let nanos = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    let seq = ID_COUNTER.fetch_add(1, Ordering::Relaxed);
    format!("{prefix}_{nanos:x}_{seq:x}")
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Security {
    pub thscode: String,
    pub ticker: String,
    pub name: String,
    pub exchange: Option<String>,
    pub asset_type: Option<String>,
    pub currency: Option<String>,
    pub list_date: Option<String>,
    pub updated_at: String,
    pub source_timestamp_ms: Option<i64>,
}

#[derive(Debug, Clone)]
pub struct DailyBar {
    pub trade_date: String,
    pub adjust: String,
    pub open: f64,
    pub high: f64,
    pub low: f64,
    pub close: f64,
    pub volume: f64,
    pub turnover: f64,
    pub source_timestamp_ms: i64,
    pub fetched_at: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CoverageRow {
    pub symbol: String,
    pub name: Option<String>,
    pub adjust: String,
    pub bars: u64,
    pub first_date: String,
    pub last_date: String,
    pub latest_fetch_at: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredStrategy {
    pub id: String,
    pub parent_id: Option<String>,
    pub root_id: String,
    pub version: u32,
    pub name: String,
    pub thesis: String,
    pub reason: Option<String>,
    pub spec: StrategySpec,
    pub spec_sha256: String,
    pub created_at: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StrategySummary {
    pub id: String,
    pub parent_id: Option<String>,
    pub root_id: String,
    pub version: u32,
    pub name: String,
    pub thesis: String,
    pub created_at: String,
    pub runs: u64,
    pub latest_run_id: Option<String>,
    pub latest_total_return: Option<f64>,
    pub latest_max_drawdown: Option<f64>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunSummary {
    pub id: String,
    pub strategy_id: String,
    pub created_at: String,
    pub data_fingerprint: String,
    pub total_return: f64,
    pub max_drawdown: f64,
    pub trade_count: u64,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryLink {
    pub id: String,
    pub owner_type: String,
    pub owner_id: String,
    pub memory_kind: String,
    pub memory_id: String,
    pub title: Option<String>,
    pub created_at: String,
}

pub struct StrategyStore {
    conn: Connection,
    path: PathBuf,
}

impl StrategyStore {
    pub fn open(path: &Path) -> SResult<Self> {
        if let Some(parent) = path.parent() { std::fs::create_dir_all(parent).map_err(|e| StrategyError::new("STRATEGY_STORAGE_FAILED", format!("cannot create strategy data directory: {e}")))?; }
        let conn = Connection::open(path)?;
        let mut store = Self { conn, path: path.to_path_buf() };
        store.initialize()?;
        Ok(store)
    }
    pub fn path(&self) -> &Path { &self.path }
    fn initialize(&mut self) -> SResult<()> {
        self.conn.execute_batch("
            CREATE TABLE IF NOT EXISTS meta (key VARCHAR PRIMARY KEY, value VARCHAR NOT NULL);
            CREATE TABLE IF NOT EXISTS securities (
                thscode VARCHAR PRIMARY KEY, ticker VARCHAR NOT NULL, name VARCHAR NOT NULL,
                exchange VARCHAR, asset_type VARCHAR, currency VARCHAR, list_date VARCHAR,
                updated_at VARCHAR NOT NULL, source_timestamp_ms BIGINT
            );
            CREATE TABLE IF NOT EXISTS daily_bars (
                thscode VARCHAR NOT NULL, trade_date VARCHAR NOT NULL, adjust VARCHAR NOT NULL,
                open DOUBLE NOT NULL, high DOUBLE NOT NULL, low DOUBLE NOT NULL, close DOUBLE NOT NULL,
                volume DOUBLE NOT NULL, turnover DOUBLE NOT NULL,
                source_timestamp_ms BIGINT NOT NULL, fetched_at VARCHAR NOT NULL,
                PRIMARY KEY (thscode, trade_date, adjust)
            );
            CREATE TABLE IF NOT EXISTS data_syncs (
                id VARCHAR PRIMARY KEY, thscode VARCHAR NOT NULL, adjust VARCHAR NOT NULL,
                from_date VARCHAR NOT NULL, to_date VARCHAR NOT NULL, status VARCHAR NOT NULL,
                rows_written BIGINT NOT NULL, request_id VARCHAR, source_timestamp_ms BIGINT,
                fetched_at VARCHAR NOT NULL, error_code VARCHAR
            );
            CREATE TABLE IF NOT EXISTS strategies (
                id VARCHAR PRIMARY KEY, parent_id VARCHAR, root_id VARCHAR NOT NULL, version INTEGER NOT NULL,
                name VARCHAR NOT NULL, thesis VARCHAR NOT NULL, reason VARCHAR,
                spec_json VARCHAR NOT NULL, spec_sha256 VARCHAR NOT NULL, created_at VARCHAR NOT NULL
            );
            CREATE TABLE IF NOT EXISTS backtest_runs (
                id VARCHAR PRIMARY KEY, strategy_id VARCHAR NOT NULL, created_at VARCHAR NOT NULL,
                status VARCHAR NOT NULL, report_json VARCHAR NOT NULL, data_fingerprint VARCHAR NOT NULL,
                total_return DOUBLE NOT NULL, max_drawdown DOUBLE NOT NULL, trade_count BIGINT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS memory_links (
                id VARCHAR PRIMARY KEY, owner_type VARCHAR NOT NULL, owner_id VARCHAR NOT NULL,
                memory_kind VARCHAR NOT NULL, memory_id VARCHAR NOT NULL, title VARCHAR, created_at VARCHAR NOT NULL
            );
        ")?;
        self.conn.execute("INSERT INTO meta (key, value) VALUES ('schema_version', '1') ON CONFLICT (key) DO NOTHING", [])?;
        Ok(())
    }

    pub fn upsert_security(&self, security: &Security) -> SResult<()> {
        self.conn.execute("INSERT INTO securities (thscode,ticker,name,exchange,asset_type,currency,list_date,updated_at,source_timestamp_ms) VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT (thscode) DO UPDATE SET ticker=excluded.ticker,name=excluded.name,exchange=excluded.exchange,asset_type=excluded.asset_type,currency=excluded.currency,list_date=excluded.list_date,updated_at=excluded.updated_at,source_timestamp_ms=excluded.source_timestamp_ms", params![security.thscode, security.ticker, security.name, security.exchange, security.asset_type, security.currency, security.list_date, security.updated_at, security.source_timestamp_ms])?;
        Ok(())
    }

    pub fn replace_bars(&mut self, thscode: &str, adjust: &str, from_date: &str, to_date: &str, bars: &[DailyBar]) -> SResult<usize> {
        let tx = self.conn.transaction()?;
        tx.execute("DELETE FROM daily_bars WHERE thscode=? AND adjust=? AND trade_date>=? AND trade_date<=?", params![thscode, adjust, from_date, to_date])?;
        for bar in bars {
            tx.execute("INSERT INTO daily_bars (thscode,trade_date,adjust,open,high,low,close,volume,turnover,source_timestamp_ms,fetched_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)", params![thscode, bar.trade_date, bar.adjust, bar.open, bar.high, bar.low, bar.close, bar.volume, bar.turnover, bar.source_timestamp_ms, bar.fetched_at])?;
        }
        tx.commit()?;
        Ok(bars.len())
    }

    pub fn insert_sync(&self, sync_id: &str, thscode: &str, adjust: &str, from_date: &str, to_date: &str, status: &str, rows: i64, request_id: Option<&str>, source_timestamp_ms: Option<i64>, fetched_at: &str, error_code: Option<&str>) -> SResult<()> {
        self.conn.execute("INSERT INTO data_syncs (id,thscode,adjust,from_date,to_date,status,rows_written,request_id,source_timestamp_ms,fetched_at,error_code) VALUES (?,?,?,?,?,?,?,?,?,?,?)", params![sync_id, thscode, adjust, from_date, to_date, status, rows, request_id, source_timestamp_ms, fetched_at, error_code])?;
        Ok(())
    }

    pub fn load_bars(&self, thscode: &str, adjust: &str, to_date: Option<&str>) -> SResult<Vec<DailyBar>> {
        let mut sql = String::from("SELECT trade_date,adjust,open,high,low,close,volume,turnover,source_timestamp_ms,fetched_at FROM daily_bars WHERE thscode=? AND adjust=?");
        if to_date.is_some() { sql.push_str(" AND trade_date<=?"); }
        sql.push_str(" ORDER BY trade_date ASC");
        let mut stmt = self.conn.prepare(&sql)?;
        let mapper = |row: &duckdb::Row<'_>| -> Result<DailyBar, duckdb::Error> {
            Ok(DailyBar { trade_date: row.get(0)?, adjust: row.get(1)?, open: row.get(2)?, high: row.get(3)?, low: row.get(4)?, close: row.get(5)?, volume: row.get(6)?, turnover: row.get(7)?, source_timestamp_ms: row.get(8)?, fetched_at: row.get(9)? })
        };
        let mapped = match to_date { Some(date) => stmt.query_map(params![thscode, adjust, date], mapper)?, None => stmt.query_map(params![thscode, adjust], mapper)? };
        let mut bars = Vec::new();
        for item in mapped { bars.push(item?); }
        Ok(bars)
    }

    pub fn coverage(&self) -> SResult<Vec<CoverageRow>> {
        let mut stmt = self.conn.prepare("SELECT b.thscode, s.name, b.adjust, COUNT(*) AS bars, MIN(b.trade_date), MAX(b.trade_date), MAX(b.fetched_at) FROM daily_bars b LEFT JOIN securities s ON s.thscode=b.thscode GROUP BY b.thscode, s.name, b.adjust ORDER BY b.thscode, b.adjust")?;
        let mapped = stmt.query_map([], |row| Ok(CoverageRow { symbol: row.get(0)?, name: row.get(1)?, adjust: row.get(2)?, bars: row.get::<_, i64>(3)? as u64, first_date: row.get(4)?, last_date: row.get(5)?, latest_fetch_at: row.get(6)? }))?;
        let mut out = Vec::new();
        for item in mapped { out.push(item?); }
        Ok(out)
    }

    pub fn insert_strategy(&self, strategy: &StoredStrategy) -> SResult<()> {
        let json = serde_json::to_string(&strategy.spec)?;
        self.conn.execute("INSERT INTO strategies (id,parent_id,root_id,version,name,thesis,reason,spec_json,spec_sha256,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)", params![strategy.id, strategy.parent_id, strategy.root_id, strategy.version as i32, strategy.name, strategy.thesis, strategy.reason, json, strategy.spec_sha256, strategy.created_at])?;
        Ok(())
    }

    pub fn get_strategy(&self, id: &str) -> SResult<StoredStrategy> {
        let mut stmt = self.conn.prepare("SELECT id,parent_id,root_id,version,name,thesis,reason,spec_json,spec_sha256,created_at FROM strategies WHERE id=?")?;
        let mapped = stmt.query_map(params![id], |row| Ok((row.get::<_,String>(0)?,row.get::<_,Option<String>>(1)?,row.get::<_,String>(2)?,row.get::<_,i32>(3)?,row.get::<_,String>(4)?,row.get::<_,String>(5)?,row.get::<_,Option<String>>(6)?,row.get::<_,String>(7)?,row.get::<_,String>(8)?,row.get::<_,String>(9)?)))?;
        let rows: Vec<_> = mapped.collect();
        if rows.is_empty() { return Err(StrategyError::not_found(format!("strategy {id} was not found"))); }
        let (id,parent_id,root_id,version,name,thesis,reason,spec_json,spec_sha256,created_at) = rows.into_iter().next().unwrap()?;
        let spec: StrategySpec = serde_json::from_str(&spec_json).map_err(|e| StrategyError::internal(format!("stored strategy has invalid spec: {e}")))?;
        Ok(StoredStrategy { id, parent_id, root_id, version: version as u32, name, thesis, reason, spec, spec_sha256, created_at })
    }

    pub fn list_strategies(&self, limit: i64) -> SResult<Vec<StrategySummary>> {
        let mut stmt = self.conn.prepare("SELECT s.id, s.parent_id, s.root_id, s.version, s.name, s.thesis, s.created_at, (SELECT COUNT(*) FROM backtest_runs r WHERE r.strategy_id=s.id), (SELECT r.id FROM backtest_runs r WHERE r.strategy_id=s.id ORDER BY r.created_at DESC, r.id DESC LIMIT 1) latest_run_id, (SELECT r.total_return FROM backtest_runs r WHERE r.strategy_id=s.id ORDER BY r.created_at DESC, r.id DESC LIMIT 1) latest_total_return, (SELECT r.max_drawdown FROM backtest_runs r WHERE r.strategy_id=s.id ORDER BY r.created_at DESC, r.id DESC LIMIT 1) latest_max_drawdown FROM strategies s ORDER BY s.created_at DESC, s.id DESC LIMIT ?")?;
        let mapped = stmt.query_map(params![limit], |row| Ok(StrategySummary { id: row.get(0)?, parent_id: row.get(1)?, root_id: row.get(2)?, version: row.get::<_,i32>(3)? as u32, name: row.get(4)?, thesis: row.get(5)?, created_at: row.get(6)?, runs: row.get::<_,i64>(7)? as u64, latest_run_id: row.get(8)?, latest_total_return: row.get(9)?, latest_max_drawdown: row.get(10)? }))?;
        let mut out = Vec::new(); for item in mapped { out.push(item?); } Ok(out)
    }

    pub fn insert_run(&self, report: &BacktestReport) -> SResult<()> {
        let json = serde_json::to_string(report)?;
        self.conn.execute("INSERT INTO backtest_runs (id,strategy_id,created_at,status,report_json,data_fingerprint,total_return,max_drawdown,trade_count) VALUES (?,?,?,?,?,?,?,?,?)", params![report.run_id, report.strategy_id, report.created_at, "completed", json, report.data_fingerprint, report.metrics.total_return, report.metrics.max_drawdown, report.trades.len() as i64])?;
        Ok(())
    }

    pub fn get_report(&self, run_id: &str) -> SResult<BacktestReport> {
        let mut stmt = self.conn.prepare("SELECT report_json FROM backtest_runs WHERE id=?")?;
        let mapped = stmt.query_map(params![run_id], |row| row.get::<_,String>(0))?;
        let rows: Vec<_> = mapped.collect();
        if rows.is_empty() { return Err(StrategyError::not_found(format!("backtest run {run_id} was not found"))); }
        let json = rows.into_iter().next().unwrap()?;
        Ok(serde_json::from_str(&json).map_err(|e| StrategyError::internal(format!("stored report has invalid JSON: {e}")))?)
    }

    pub fn latest_run_id(&self, strategy_id: &str) -> SResult<Option<String>> {
        let mut stmt = self.conn.prepare("SELECT id FROM backtest_runs WHERE strategy_id=? ORDER BY created_at DESC, id DESC LIMIT 1")?;
        let mapped = stmt.query_map(params![strategy_id], |row| row.get::<_,String>(0))?;
        for item in mapped { return Ok(Some(item?)); }
        Ok(None)
    }

    pub fn list_runs(&self, strategy_id: Option<&str>, limit: i64) -> SResult<Vec<RunSummary>> {
        let sql = match strategy_id { Some(_) => "SELECT id,strategy_id,created_at,data_fingerprint,total_return,max_drawdown,trade_count FROM backtest_runs WHERE strategy_id=? ORDER BY created_at DESC, id DESC LIMIT ?", None => "SELECT id,strategy_id,created_at,data_fingerprint,total_return,max_drawdown,trade_count FROM backtest_runs ORDER BY created_at DESC, id DESC LIMIT ?" };
        let mut stmt = self.conn.prepare(sql)?;
        let mapper = |row: &duckdb::Row<'_>| -> Result<RunSummary, duckdb::Error> { Ok(RunSummary { id: row.get(0)?, strategy_id: row.get(1)?, created_at: row.get(2)?, data_fingerprint: row.get(3)?, total_return: row.get(4)?, max_drawdown: row.get(5)?, trade_count: row.get::<_,i64>(6)? as u64 }) };
        let mapped = match strategy_id { Some(id) => stmt.query_map(params![id, limit], mapper)?, None => stmt.query_map(params![limit], mapper)? };
        let mut out = Vec::new(); for item in mapped { out.push(item?); } Ok(out)
    }

    pub fn insert_memory_link(&self, link: &MemoryLink) -> SResult<()> {
        self.conn.execute("INSERT INTO memory_links (id,owner_type,owner_id,memory_kind,memory_id,title,created_at) VALUES (?,?,?,?,?,?,?)", params![link.id, link.owner_type, link.owner_id, link.memory_kind, link.memory_id, link.title, link.created_at])?;
        Ok(())
    }

    pub fn list_memory_links(&self, owner_type: Option<&str>, owner_id: Option<&str>, limit: i64) -> SResult<Vec<MemoryLink>> {
        let mut stmt = self.conn.prepare("SELECT id,owner_type,owner_id,memory_kind,memory_id,title,created_at FROM memory_links WHERE (? IS NULL OR owner_type=?) AND (? IS NULL OR owner_id=?) ORDER BY created_at DESC, id DESC LIMIT ?")?;
        let mapped = stmt.query_map(params![owner_type, owner_type, owner_id, owner_id, limit], |row| Ok(MemoryLink { id: row.get(0)?, owner_type: row.get(1)?, owner_id: row.get(2)?, memory_kind: row.get(3)?, memory_id: row.get(4)?, title: row.get(5)?, created_at: row.get(6)? }))?;
        let mut out = Vec::new(); for item in mapped { out.push(item?); } Ok(out)
    }

    pub fn schema_version(&self) -> SResult<String> {
        let mut stmt = self.conn.prepare("SELECT value FROM meta WHERE key='schema_version'")?;
        let mut rows = stmt.query([])?;
        if let Some(row) = rows.next()? { Ok(row.get(0)?) } else { Ok("unknown".into()) }
    }

    pub fn counts(&self) -> SResult<serde_json::Value> {
        let mut stmt = self.conn.prepare("SELECT (SELECT COUNT(*) FROM securities), (SELECT COUNT(*) FROM daily_bars), (SELECT COUNT(*) FROM strategies), (SELECT COUNT(*) FROM backtest_runs), (SELECT COUNT(*) FROM memory_links)")?;
        let mut rows = stmt.query([])?;
        if let Some(row) = rows.next()? {
            Ok(serde_json::json!({"securities": row.get::<_,i64>(0)?, "bars": row.get::<_,i64>(1)?, "strategies": row.get::<_,i64>(2)?, "runs": row.get::<_,i64>(3)?, "memoryLinks": row.get::<_,i64>(4)?}))
        } else { Ok(serde_json::json!({})) }
    }
}

pub fn spec_hash(spec: &StrategySpec) -> String { sha256_hex(spec.canonical_json().as_bytes()) }

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn duckdb_roundtrips_strategy_run_and_memory_link() {
        let dir = std::env::temp_dir().join(format!("strategy-store-test-{}", new_id("t")));
        let path = dir.join("strategy.duckdb");
        let mut store = StrategyStore::open(&path).unwrap();
        let spec: StrategySpec = serde_json::from_value(serde_json::json!({"symbol":"600519.SH","from":"2024-01-01","to":"2024-12-31","indicators":[{"name":"fast","kind":"sma","period":2}],"entry":{"left":"close","operator":">","right":"fast"},"costs":{"commissionBps":0,"slippageBps":0,"stampDutySellBps":0},"lotSize":1,"positionFraction":1.0})).unwrap();
        let strategy = StoredStrategy { id:"strat_1".into(), parent_id:None, root_id:"strat_1".into(), version:1, name:"Test".into(), thesis:"A test hypothesis".into(), reason:None, spec:spec.clone(), spec_sha256:spec.sha256(), created_at:"2026-01-01T00:00:00Z".into() };
        store.insert_strategy(&strategy).unwrap();
        let loaded = store.get_strategy("strat_1").unwrap();
        assert_eq!(loaded.spec, spec);
        let bar = DailyBar { trade_date:"2024-01-02".into(), adjust:"backward".into(), open:10.0, high:10.5, low:9.5, close:10.2, volume:1000.0, turnover:10200.0, source_timestamp_ms:1, fetched_at:"2026-01-01T00:00:00Z".into() };
        store.replace_bars("600519.SH", "backward", "2024-01-01", "2024-12-31", &[bar]).unwrap();
        assert_eq!(store.load_bars("600519.SH","backward",None).unwrap().len(),1);
        store.insert_memory_link(&MemoryLink { id:"ml_1".into(), owner_type:"strategy".into(), owner_id:"strat_1".into(), memory_kind:"world_rule".into(), memory_id:"rule_1".into(), title:Some("Hypothesis".into()), created_at:"2026-01-01T00:00:00Z".into() }).unwrap();
        assert_eq!(store.list_memory_links(Some("strategy"),Some("strat_1"),10).unwrap().len(),1);
        let _ = std::fs::remove_dir_all(dir);
    }
}
