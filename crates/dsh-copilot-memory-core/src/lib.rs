//! dsh-copilot memory domain core: napi-rs binding over an embedded SQLite ledger.
pub mod background;
pub mod engine;
pub mod error;
pub mod govern;
mod ingest;
pub mod maintenance;
pub mod migrations;
mod napi_bridge;
mod recall;
mod remember;
pub mod retrieval;
pub mod retention;
pub mod runtime;
pub mod safety;
pub mod scopes;
pub mod store;
pub mod timeutil;
pub mod transfer;
pub mod transfer_stream;

pub use engine::MemoryEngine;
pub use runtime::{CallRuntime, OpenOptions};
