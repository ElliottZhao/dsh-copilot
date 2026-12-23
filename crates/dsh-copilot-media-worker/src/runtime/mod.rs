//! Rust-owned model runtime administration: pinned manifest, hardware probe, downloads,
//! runtime supervision, model store and maintenance for the media worker slice (#77).

pub mod manifest;

pub use manifest::ModelManifest;
