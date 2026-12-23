use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};
use dsh_copilot_contracts::error::DomainErrorCode;
use dsh_copilot_memory_core::{MemoryEngine, OpenOptions};

pub fn temp_dir(label: &str) -> PathBuf {
    let nonce = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
    let dir = std::env::temp_dir().join(format!("dsh-memory-core-{label}-{}-{nonce}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn opens_fresh_ledger_and_rejects_commands_after_close() {
    let dir = temp_dir("open-close");
    let path = dir.join("memory.sqlite");
    let engine = MemoryEngine::open(&path, OpenOptions::default()).await.expect("fresh ledger opens");
    assert_eq!(engine.schema_version(), 10);
    assert!(engine.is_open());
    engine.close().await.expect("first close");
    assert!(!engine.is_open());
    engine.close().await.expect("close is idempotent");

    let conn = rusqlite::Connection::open(&path).expect("reopen raw for schema inspection");
    let version: i64 = conn.query_row("PRAGMA user_version", [], |row| row.get(0)).unwrap();
    assert_eq!(version, 10, "PRAGMA user_version is authoritative");
    let mode: String = conn.query_row("PRAGMA journal_mode", [], |row| row.get(0)).unwrap();
    assert_eq!(mode.to_lowercase(), "wal");
    let fts: i64 = conn.query_row("SELECT sqlite_compileoption_used('ENABLE_FTS5')", [], |row| row.get(0)).unwrap();
    assert_eq!(fts, 1, "bundled sqlite must include fts5");
    drop(conn);
    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn refuses_a_second_core_on_the_same_ledger_until_closed() {
    let dir = temp_dir("exclusive");
    let path = dir.join("memory.sqlite");
    let first = MemoryEngine::open(&path, OpenOptions::default()).await.unwrap();
    let second = MemoryEngine::open(&path, OpenOptions::default()).await;
    let err = match second { Ok(_) => panic!("second core must not open the same ledger"), Err(err) => err };
    assert_eq!(err.code, DomainErrorCode::Busy);
    assert!(err.retryable);
    assert!(!err.message.contains("memory.sqlite"), "busy message must not leak the path");
    first.close().await.unwrap();
    let reopened = MemoryEngine::open(&path, OpenOptions::default()).await.expect("lock released on close");
    reopened.close().await.unwrap();
    std::fs::remove_dir_all(&dir).ok();
}
