//! Worker-owned MediaAdministration domain logic (settings/model management role, separate from model-facing use cases).

mod analyze;
pub use analyze::AnalysisProgress;
pub(crate) use analyze::tag_cache_keys;
mod delivery;
mod index;
mod music;
mod speakers;
mod tags;
pub use tags::TagAnalyzerIdentity;
pub(crate) use tags::{validate_tag_output, TagObservation};
pub use speakers::SpeakerAnalyzerIdentity;
