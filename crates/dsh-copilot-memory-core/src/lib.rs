//! dsh-copilot memory domain core: napi-rs binding over an embedded SQLite ledger.
pub mod engine;
pub mod error;
mod ingest;
mod governance;
pub mod migrations;
mod napi_bridge;
mod recall;
pub mod runtime;
pub mod safety;
pub mod scopes;
pub mod timeutil;

pub use engine::MemoryEngine;
pub use runtime::{CallRuntime, OpenOptions};
