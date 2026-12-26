//! Worker-side transport for reverse host inference over the existing stdio CBOR protocol.
//!
//! The worker never holds credentials or performs network calls. This bridge only emits bounded
//! inferReq frames to the host supervisor and waits for a single inferRes/inferFail response,
//! observing the originating call cancellation and deadline. Unmatched late responses are retired
//! after an explicit inferCancel and ignored.

use std::collections::{HashMap, VecDeque};
use std::cell::Cell;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use crossbeam_channel::Sender;
use dsh_copilot_contracts::core::CallCtx;
use dsh_copilot_contracts::error::{DomainErrorCode, DomainErrorInfo};
use dsh_copilot_contracts::ports::{HostInferOperation, HostInferResult};
use serde_json::Value;

use crate::media::{
    host_infer_error, HostInferCall, HostInferPort, MediaError, MediaResult,
    DEFAULT_HOST_INFER_TIMEOUT_MS, MAX_HOST_INFER_REQUEST_BYTES, MAX_HOST_INFER_RESPONSE_BYTES,
    MAX_HOST_INFER_TIMEOUT_MS,
};
use crate::protocol::{encode_message, InferCancel, InferReq, WireMessage};
use crate::protocol::ReqId;

thread_local! {
    /// The worker-issued request id whose handler is running on this thread. The server's
    /// per-request threads enter a scope; the stdio inference bridge stamps every inferReq with
    /// this parent id so the host supervisor binds identity from its own pending-request snapshot.
    static PARENT_REQUEST_ID: Cell<Option<ReqId>> = const { Cell::new(None) };
}

/// Restores the previous parent request id when the handler thread finishes.
pub struct ParentRequestScope(Option<ReqId>);

impl Drop for ParentRequestScope {
    fn drop(&mut self) { PARENT_REQUEST_ID.with(|slot| slot.set(self.0)); }
}

/// Bind `id` as the wire request the current handler thread is serving.
pub fn enter_parent_request(id: ReqId) -> ParentRequestScope {
    let previous = PARENT_REQUEST_ID.with(|slot| slot.replace(Some(id)));
    ParentRequestScope(previous)
}

/// The wire request whose handler is running on this thread, if any. Background worker threads
/// may capture it at spawn time and re-enter the same scope so host-inference requests stay bound
/// to an authenticated host call while that call is still pending.
pub(crate) fn current_parent_request_id() -> Option<ReqId> { PARENT_REQUEST_ID.with(Cell::get) }

/// Maximum number of concurrently outstanding reverse inference requests on one connection.
pub const MAX_PENDING_HOST_INFERS: usize = 16;
const MAX_RETIRED_IDS: usize = 256;
const CANCEL_POLL: Duration = Duration::from_millis(10);

enum InferOutcome {
    Ok(HostInferResult),
    Err(DomainErrorInfo),
}

struct PendingInfer {
    outcome: Option<InferOutcome>,
}

struct InferState {
    pending: HashMap<u32, PendingInfer>,
    retired: VecDeque<u32>,
}

pub struct InferChannel {
    state: Mutex<InferState>,
    cv: Condvar,
    control_tx: Sender<Vec<u8>>,
    max_frame_bytes: usize,
    classify_enabled: AtomicBool,
    embed_enabled: AtomicBool,
    complete_enabled: AtomicBool,
    next_id: AtomicU32,
}

impl InferChannel {
    pub fn new(control_tx: Sender<Vec<u8>>, max_frame_bytes: usize) -> Arc<Self> {
        Arc::new(Self {
            state: Mutex::new(InferState { pending: HashMap::new(), retired: VecDeque::new() }),
            cv: Condvar::new(),
            control_tx,
            max_frame_bytes,
            classify_enabled: AtomicBool::new(false),
            embed_enabled: AtomicBool::new(false),
            complete_enabled: AtomicBool::new(false),
            next_id: AtomicU32::new(1),
        })
    }

    /// Enable only after the worker negotiated the `host-infer` capability with the host.
    pub fn set_operations(&self, classify: bool, embed: bool, complete: bool) {
        self.classify_enabled.store(classify, Ordering::Release);
        self.embed_enabled.store(embed, Ordering::Release);
        self.complete_enabled.store(complete, Ordering::Release);
    }

    pub fn is_enabled(&self) -> bool { self.classify_enabled.load(Ordering::Acquire) || self.embed_enabled.load(Ordering::Acquire) || self.complete_enabled.load(Ordering::Acquire) }

    /// Deliver a host inferRes/inferFail payload. Returns false for a genuinely unknown id.
    pub fn complete(&self, id: u32, outcome: Result<HostInferResult, DomainErrorInfo>) -> bool {
        let Ok(mut state) = self.state.lock() else { return false; };
        if let Some(pending) = state.pending.get_mut(&id) {
            if pending.outcome.is_none() {
                pending.outcome = Some(match outcome { Ok(result) => InferOutcome::Ok(result), Err(error) => InferOutcome::Err(error) });
                self.cv.notify_all();
            }
            return true;
        }
        if let Some(position) = state.retired.iter().position(|retired| *retired == id) {
            state.retired.remove(position);
            return true;
        }
        false
    }

    fn retire(state: &mut InferState, id: u32) {
        state.retired.push_back(id);
        while state.retired.len() > MAX_RETIRED_IDS { state.retired.pop_front(); }
    }

    fn send_cancel(&self, id: u32, reason: &'static str) {
        let message = WireMessage::InferCancel(InferCancel { id, reason: Some(reason.to_string()) });
        if let Ok(frame) = encode_message(&message, self.max_frame_bytes) {
            let _ = self.control_tx.send(frame);
        }
    }

    /// Abort every outstanding reverse inference (worker shutdown/EOF); later host frames are ignored.
    pub fn abort_all(&self) {
        let Ok(mut state) = self.state.lock() else { return; };
        for pending in state.pending.values_mut() {
            if pending.outcome.is_none() {
                pending.outcome = Some(InferOutcome::Err(DomainErrorInfo {
                    code: DomainErrorCode::MediaCancelled,
                    message: "media worker shut down before host inference completed".into(),
                    retryable: false,
                    details: None,
                }));
            }
        }
        self.cv.notify_all();
    }
}

impl HostInferPort for InferChannel {
    fn is_available(&self) -> bool { self.is_enabled() }

    fn supports(&self, operation: HostInferOperation) -> bool {
        match operation {
            HostInferOperation::Classify => self.classify_enabled.load(Ordering::Acquire),
            HostInferOperation::Embed => self.embed_enabled.load(Ordering::Acquire),
            HostInferOperation::Complete => self.complete_enabled.load(Ordering::Acquire),
            _ => false,
        }
    }

    fn infer(&self, call: HostInferCall, ctx: &CallCtx) -> MediaResult<Value> {
        if !self.is_enabled() || !self.supports(call.operation) {
            return Err(MediaError::new(DomainErrorCode::MediaNotInstalled, "host inference port is not configured for this worker session"));
        }
        if ctx.is_cancelled() {
            return Err(MediaError::new(DomainErrorCode::MediaCancelled, "media operation was cancelled"));
        }
        let input_bytes = serde_json::to_vec(&call.input)
            .map_err(|_| MediaError::new(DomainErrorCode::MediaInvalidInput, "host inference input could not be encoded"))?.len();
        if input_bytes > MAX_HOST_INFER_REQUEST_BYTES {
            return Err(MediaError::new(DomainErrorCode::MediaBudgetExceeded, "host inference request exceeds the configured size budget"));
        }
        let timeout_ms = call.timeout_ms.unwrap_or(DEFAULT_HOST_INFER_TIMEOUT_MS);
        if timeout_ms == 0 || timeout_ms > MAX_HOST_INFER_TIMEOUT_MS {
            return Err(MediaError::invalid("host inference timeoutMs is out of range"));
        }
        let started = Instant::now();
        let mut budget = Duration::from_millis(timeout_ms);
        if let Some(deadline) = ctx.deadline.as_deref() {
            if let Ok(at) = chrono::DateTime::parse_from_rfc3339(deadline) {
                let remaining = at.with_timezone(&chrono::Utc).signed_duration_since(chrono::Utc::now());
                if remaining <= chrono::Duration::zero() {
                    return Err(MediaError::new(DomainErrorCode::MediaTimeout, "host inference exceeded its deadline"));
                }
                budget = budget.min(Duration::from_millis(remaining.num_milliseconds().max(1) as u64));
            }
        }
        let deadline_ms = budget.as_millis().min(u64::MAX as u128) as u64;
        let deadline = started + budget;
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        if id == 0 || id == u32::MAX {
            return Err(MediaError::new(DomainErrorCode::MediaInternalError, "host inference id space is exhausted"));
        }
        let parent_request_id = current_parent_request_id().ok_or_else(|| MediaError::new(DomainErrorCode::MediaInternalError, "host inference requires an active worker request"))?;
        {
            let mut state = self.state.lock().map_err(|_| MediaError::new(DomainErrorCode::MediaInternalError, "host inference state is unavailable"))?;
            if state.pending.len() >= MAX_PENDING_HOST_INFERS {
                return Err(MediaError::new(DomainErrorCode::MediaBusy, "too many host inference requests are pending"));
            }
            state.pending.insert(id, PendingInfer { outcome: None });
        }
        let message = WireMessage::InferReq(InferReq {
            id,
            parent_request_id,
            operation: call.operation,
            input: call.input,
            timeout_ms: Some(timeout_ms),
            deadline_ms: Some(deadline_ms),
            ctx: ctx.clone(),
        });
        let frame = match encode_message(&message, self.max_frame_bytes) {
            Ok(frame) => frame,
            Err(_) => {
                if let Ok(mut state) = self.state.lock() { state.pending.remove(&id); }
                return Err(MediaError::new(DomainErrorCode::MediaBudgetExceeded, "host inference request exceeds the frame budget"));
            }
        };
        if self.control_tx.send(frame).is_err() {
            if let Ok(mut state) = self.state.lock() { state.pending.remove(&id); }
            return Err(MediaError::new(DomainErrorCode::MediaUnavailable, "host inference transport is unavailable"));
        }
        let mut state = self.state.lock().map_err(|_| MediaError::new(DomainErrorCode::MediaInternalError, "host inference state is unavailable"))?;
        loop {
            let outcome = state.pending.get_mut(&id).and_then(|pending| pending.outcome.take());
            if let Some(outcome) = outcome {
                state.pending.remove(&id);
                return match outcome {
                    InferOutcome::Ok(result) => {
                        let size = serde_json::to_vec(&result.output).map(|bytes| bytes.len()).unwrap_or(usize::MAX);
                        if size > MAX_HOST_INFER_RESPONSE_BYTES {
                            Err(MediaError::new(DomainErrorCode::MediaBudgetExceeded, "host inference result exceeds the configured size budget"))
                        } else {
                            Ok(result.output)
                        }
                    }
                    InferOutcome::Err(error) => Err(host_infer_error(error.code)),
                };
            }
            if ctx.is_cancelled() {
                state.pending.remove(&id);
                Self::retire(&mut state, id);
                drop(state);
                self.send_cancel(id, "cancelled");
                return Err(MediaError::new(DomainErrorCode::MediaCancelled, "media operation was cancelled"));
            }
            let now = Instant::now();
            if now >= deadline {
                state.pending.remove(&id);
                Self::retire(&mut state, id);
                drop(state);
                self.send_cancel(id, "deadline");
                return Err(MediaError::new(DomainErrorCode::MediaTimeout, "host inference exceeded its deadline"));
            }
            let wait = deadline.saturating_duration_since(now).min(CANCEL_POLL).max(Duration::from_millis(1));
            let (guard, _) = self.cv.wait_timeout(state, wait).map_err(|_| MediaError::new(DomainErrorCode::MediaInternalError, "host inference state is unavailable"))?;
            state = guard;
        }
    }
}
