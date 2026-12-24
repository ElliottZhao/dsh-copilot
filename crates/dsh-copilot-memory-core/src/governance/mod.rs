//! Memory governance domain core: envelopes/evidence feed conflict-aware commitment state machines,
//! predicate policy gates, audits, and atomic deletion cascades.
pub(crate) mod conflicts;
pub(crate) mod envelopes;
pub(crate) mod policy;
pub(crate) mod skills;
pub(crate) mod store;
pub(crate) mod tasks;
pub(crate) mod task_runs;
pub(crate) mod transitions;
pub(crate) mod write;

pub(crate) use write::execute_remember;
