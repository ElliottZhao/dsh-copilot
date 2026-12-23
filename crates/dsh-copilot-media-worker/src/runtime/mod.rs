//! Rust-owned model runtime administration: pinned manifest, hardware probe, downloads,
//! runtime supervision, model store and maintenance for the media worker slice (#77).

pub mod download;
pub mod hardware;
pub mod manifest;
pub mod service;
pub mod supervisor;

pub use service::{RuntimeService, RuntimeServiceOptions, RuntimeTuning, SmokeState};

pub use hardware::{HardwareProbe, HardwareSnapshot, SystemHardwareProbe};
pub use manifest::ModelManifest;
