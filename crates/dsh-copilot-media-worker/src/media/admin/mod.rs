//! Worker-owned MediaAdministration domain logic (settings/model management role, separate from model-facing use cases).

mod analyze;
pub use analyze::AnalysisProgress;
mod delivery;
mod index;
mod music;
mod speakers;
mod tags;
pub use tags::TagAnalyzerIdentity;
pub use speakers::SpeakerAnalyzerIdentity;
