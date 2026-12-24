//! dsh-copilot memory domain core: napi-rs binding over an embedded SQLite ledger.
pub mod background;
mod background_jobs;
pub mod derived;
pub mod engine;
pub mod evaluation;
pub mod error;
mod ingest;
mod governance;
pub mod maintenance;
pub mod model_orchestration;
pub mod migrations;
mod napi_bridge;
pub mod policy;
mod recall;
pub mod retrieval;
pub mod retention;
pub mod runtime;
pub mod safety;
pub mod scopes;
pub mod store;
pub mod timeutil;
pub mod transfer;
pub mod transfer_stream;
pub mod verification;
pub mod world;

pub use engine::MemoryEngine;
pub use runtime::{CallRuntime, OpenOptions};
