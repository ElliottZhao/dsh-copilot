use serde::{Deserialize, Serialize};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum PrincipalKind {
    Owner,
    User,
    Agent,
    Host,
    System,
    OwnerConsole,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Principal {
    pub id: String,
    pub kind: PrincipalKind,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ScopeKind {
    User,
    Project,
    Session,
    Task,
    Team,
    Turn,
    Workspace,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ScopeRef {
    pub kind: ScopeKind,
    pub id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Actor {
    pub principal: Principal,
    pub scopes: Vec<ScopeRef>,
    pub is_subagent: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    pub roles: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum CallPurpose {
    Tool,
    Capture,
    Maintenance,
    Admin,
    Evaluation,
    System,
}

/// Runtime-only cancellation bit mirroring the TypeScript AbortSignal. It is never serialized.
/// A signal may also be linked to other signals (`any_of`), so a host request signal and a shared
/// cross-request task registry can both cancel the same operation without changing its CallCtx shape.
#[derive(Debug, Clone, Default)]
pub struct CancelSignal {
    cancelled: Arc<AtomicBool>,
    linked: Vec<Arc<AtomicBool>>,
}

impl CancelSignal {
    pub fn new() -> Self {
        Self::default()
    }

    /// A new signal that becomes cancelled as soon as any input signal is cancelled.
    pub fn any_of(signals: impl IntoIterator<Item = CancelSignal>) -> Self {
        let mut linked = Vec::new();
        for signal in signals {
            linked.push(signal.cancelled);
            linked.extend(signal.linked);
        }
        Self { cancelled: Arc::new(AtomicBool::new(false)), linked }
    }

    pub fn cancel(&self) {
        self.cancelled.store(true, Ordering::Release);
    }

    pub fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::Acquire) || self.linked.iter().any(|flag| flag.load(Ordering::Acquire))
    }
}

impl PartialEq for CancelSignal {
    fn eq(&self, other: &Self) -> bool {
        self.is_cancelled() == other.is_cancelled()
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CallCtx {
    pub actor: Actor,
    pub purpose: CallPurpose,
    pub request_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deadline: Option<String>,
    #[serde(skip)]
    pub signal: Option<CancelSignal>,
}

impl CallCtx {
    pub fn is_cancelled(&self) -> bool {
        self.signal.as_ref().is_some_and(CancelSignal::is_cancelled)
    }
}

/// Half-open media interval in milliseconds: [startMs, endMs).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TimeRange {
    pub start_ms: i64,
    pub end_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ArtifactRef {
    pub artifact_id: String,
    pub media_type: String,
    pub bytes: u64,
    pub sha256: String,
}

#[cfg(test)]
mod tests {
    use super::CancelSignal;

    #[test]
    fn linked_cancel_signals_observe_any_cancelled_parent() {
        let host = CancelSignal::new();
        let task = CancelSignal::new();
        let combined = CancelSignal::any_of([host.clone(), task.clone()]);
        assert!(!combined.is_cancelled());
        host.cancel();
        assert!(combined.is_cancelled());
        let other = CancelSignal::new();
        let task_combined = CancelSignal::any_of([other.clone(), task.clone()]);
        assert!(!task_combined.is_cancelled());
        task.cancel();
        assert!(task_combined.is_cancelled());
    }
}
