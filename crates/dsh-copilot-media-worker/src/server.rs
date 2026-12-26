//! Stdio RPC worker: handshake, request dispatch, job events with credit backpressure,
//! dual-clock cancellation/deadlines, artifact pulls and test-hook fault injection.

use std::collections::HashMap;
use std::io::{BufReader, Write};
use std::path::PathBuf;
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use crossbeam_channel::{bounded, unbounded, Receiver, Sender};
use dsh_copilot_contracts::core::{ArtifactRef, CancelSignal};
use dsh_copilot_contracts::error::{default_retryable, DomainErrorCode, DomainErrorInfo};
use serde_json::{json, Map, Value as JsonValue};
use sha2::{Digest, Sha256};

use crate::log;
use crate::infer_channel::{enter_parent_request, InferChannel};
use crate::media::{MediaCore, MediaCoreConfig, MediaError, SpeechTranscriber, WhisperCppTranscriber};
use crate::protocol::*;
use crate::runtime::RuntimeService;

const MAX_EVENTS_PER_JOB: u64 = 10_000;
const MAX_EVENT_PAD_BYTES: u64 = 64 * 1024;
const MAX_PING_DELAY_MS: u64 = 3_600_000;
const MAX_EVENT_DELAY_MS: u64 = 3_600_000;
const MAX_JOB_ID_CHARS: usize = 128;
/// Terminal jobs are a bounded pull cache for derived artifacts; the worker is a long-lived process.
const MAX_TERMINAL_JOBS: usize = 64;
const MAX_CACHED_ARTIFACTS: usize = 128;
const MAX_CACHED_ARTIFACT_BYTES: usize = 64 * 1024 * 1024;

pub struct ServerOptions {
    pub token: String,
    pub max_frame_bytes: usize,
    pub test_hooks: bool,
    /// Host-owned SQLite path. When absent the protocol methods remain available and media.* fails closed.
    pub media_db: Option<PathBuf>,
}

struct RequestState {
    job_id: Option<String>,
    cancel_requested: bool,
    cancel_signal: CancelSignal,
    deadline: Option<Instant>,
    terminal: bool,
}

struct JobState {
    req_id: ReqId,
    terminal: bool,
    /// Insertion order; pruning evicts the oldest terminal jobs first.
    order: u64,
    events_credit: u64,
    bytes_credit: u64,
    artifact_ids: Vec<String>,
    /// Last sequence number emitted for analysis progress events on this job.
    next_event_seq: u64,
}

struct Artifact {
    bytes: Vec<u8>,
}

struct EffectState {
    counter: u64,
    failed_once: bool,
}

#[derive(Default)]
struct State {
    requests: HashMap<ReqId, RequestState>,
    jobs: HashMap<String, JobState>,
    artifacts: HashMap<String, Arc<Artifact>>,
    effects: HashMap<String, EffectState>,
    next_effect_counter: u64,
    completed_jobs: u64,
    next_job_order: u64,
}

struct Shared {
    max_frame_bytes: usize,
    test_hooks: bool,
    state: Mutex<State>,
    cv: Condvar,
    control_tx: Sender<Vec<u8>>,
    data_tx: Sender<Vec<u8>>,
    shutdown_tx: Sender<()>,
    started: Instant,
    media: Result<Arc<MediaCore>, MediaError>,
    runtime: Arc<RuntimeService>,
}

#[derive(Debug, Clone, Copy)]
enum EndReason {
    Cancelled,
    Deadline,
}

impl EndReason {
    fn code(self) -> DomainErrorCode {
        match self {
            EndReason::Cancelled => DomainErrorCode::Cancelled,
            EndReason::Deadline => DomainErrorCode::DeadlineExceeded,
        }
    }

    fn message(self) -> &'static str {
        match self {
            EndReason::Cancelled => "media worker request was cancelled",
            EndReason::Deadline => "media worker request exceeded its deadline",
        }
    }
}

fn object_params(req: &Req) -> Result<Map<String, JsonValue>, (DomainErrorCode, &'static str)> {
    match &req.params {
        None | Some(JsonValue::Null) => Ok(Map::new()),
        Some(JsonValue::Object(map)) => Ok(map.clone()),
        Some(_) => Err((DomainErrorCode::InvalidInput, "media worker params must be an object")),
    }
}

fn param_u64(map: &Map<String, JsonValue>, name: &str) -> Result<Option<u64>, (DomainErrorCode, &'static str)> {
    match map.get(name) {
        None | Some(JsonValue::Null) => Ok(None),
        Some(value) => value
            .as_u64()
            .map(Some)
            .ok_or((DomainErrorCode::InvalidInput, "media worker params contain an invalid integer")),
    }
}

fn param_bool(map: &Map<String, JsonValue>, name: &str) -> Result<bool, (DomainErrorCode, &'static str)> {
    match map.get(name) {
        None | Some(JsonValue::Null) => Ok(false),
        Some(JsonValue::Bool(value)) => Ok(*value),
        Some(_) => Err((DomainErrorCode::InvalidInput, "media worker params contain an invalid boolean")),
    }
}

fn deadline_from(deadline_ms: Option<u64>) -> Result<Option<Instant>, (DomainErrorCode, &'static str)> {
    match deadline_ms {
        None => Ok(None),
        Some(ms) => Instant::now()
            .checked_add(Duration::from_millis(ms))
            .map(Some)
            .ok_or((DomainErrorCode::InvalidInput, "media worker deadline is out of range")),
    }
}

impl Shared {
    fn send(&self, message: WireMessage) {
        let is_data = message_flags(&message) == FLAG_DATA;
        match encode_message(&message, self.max_frame_bytes) {
            Ok(bytes) => {
                let sender = if is_data { &self.data_tx } else { &self.control_tx };
                let _ = sender.send(bytes);
            }
            Err(error) => log::error_event("encode_failed", error.category()),
        }
    }

    fn send_fail(&self, id: Option<ReqId>, job_id: Option<String>, code: DomainErrorCode, message: &'static str) {
        let error = DomainErrorInfo {
            code,
            message: message.to_string(),
            retryable: default_retryable(code),
            details: None,
        };
        self.send(WireMessage::Fail(Fail { id, job_id, error }));
    }

    fn started_ms(&self) -> u64 {
        self.started.elapsed().as_millis().min(u64::MAX as u128) as u64
    }
}

fn mark_job_terminal_if_owner(state: &mut State, req_id: ReqId, job_id: &Option<String>) {
    if let Some(job_id) = job_id.as_ref() {
        let mut completed = false;
        if let Some(job) = state.jobs.get_mut(job_id) {
            if job.req_id == req_id && !job.terminal {
                job.terminal = true;
                completed = true;
            }
        }
        if completed {
            state.completed_jobs += 1;
            prune_terminal_state(state);
        }
    }
}

fn artifact_store(state: &State) -> (usize, usize) {
    state.artifacts.values().fold((0usize, 0usize), |(count, bytes), artifact| (count + 1, bytes.saturating_add(artifact.bytes.len())))
}

fn remove_terminal_job(state: &mut State, job_id: &str) {
    let Some(job) = state.jobs.remove(job_id) else { return; };
    for artifact_id in job.artifact_ids {
        let still_referenced = state.jobs.values().any(|other| other.artifact_ids.iter().any(|id| id == &artifact_id));
        if !still_referenced { state.artifacts.remove(&artifact_id); }
    }
}

/// Bound retained worker state: terminal jobs and the artifacts they reference are only a short-lived pull cache.
fn prune_terminal_state(state: &mut State) {
    loop {
        let (count, bytes) = artifact_store(state);
        if count <= MAX_CACHED_ARTIFACTS && bytes <= MAX_CACHED_ARTIFACT_BYTES { break; }
        let oldest = state.jobs.iter().filter(|(_, job)| job.terminal && !job.artifact_ids.is_empty()).min_by_key(|(_, job)| job.order).map(|(id, _)| id.clone());
        let Some(job_id) = oldest else { break; };
        remove_terminal_job(state, &job_id);
    }
    loop {
        let terminal = state.jobs.values().filter(|job| job.terminal).count();
        if terminal <= MAX_TERMINAL_JOBS { break; }
        let oldest = state.jobs.iter().filter(|(_, job)| job.terminal).min_by_key(|(_, job)| job.order).map(|(id, _)| id.clone());
        let Some(job_id) = oldest else { break; };
        remove_terminal_job(state, &job_id);
    }
}

/// Complete a request with a result. Cancellation/deadline wins the race if it was recorded before
/// this terminal transition; exactly one terminal frame is emitted per request/job.
fn finish_request(shared: &Shared, req_id: ReqId, result: JsonValue) {
    let (job_id, outcome) = {
        let mut state = shared.state.lock().expect("state lock");
        let Some(request) = state.requests.get_mut(&req_id) else { return; };
        if request.terminal {
            return;
        }
        let end = if request.cancel_requested {
            Some(EndReason::Cancelled)
        } else if request.deadline.is_some_and(|deadline| Instant::now() >= deadline) {
            Some(EndReason::Deadline)
        } else {
            None
        };
        request.terminal = true;
        let job_id = request.job_id.clone();
        mark_job_terminal_if_owner(&mut state, req_id, &job_id);
        state.requests.remove(&req_id);
        (job_id, end.map(Err).unwrap_or(Ok(result)))
    };
    match outcome {
        Ok(result) => shared.send(WireMessage::Done(Done { id: req_id, job_id, result })),
        Err(end) => shared.send_fail(Some(req_id), job_id, end.code(), end.message()),
    }
}

fn fail_request(shared: &Shared, req_id: ReqId, end: EndReason) {
    finish_request_failure(shared, req_id, end.code(), end.message());
}

fn finish_request_failure(shared: &Shared, req_id: ReqId, code: DomainErrorCode, message: &'static str) {
    let job_id = {
        let mut state = shared.state.lock().expect("state lock");
        let Some(request) = state.requests.get_mut(&req_id) else { return; };
        if request.terminal {
            return;
        }
        request.terminal = true;
        let job_id = request.job_id.clone();
        mark_job_terminal_if_owner(&mut state, req_id, &job_id);
        state.requests.remove(&req_id);
        job_id
    };
    shared.send_fail(Some(req_id), job_id, code, message);
}

/// Wait until the delay elapsed, a cancel frame arrives, or the request deadline passes.
/// The condvar is woken by cancel/credit; deadlines use timed waits so no background timer is needed.
fn wait_for_delay(shared: &Shared, req_id: ReqId, delay: Duration) -> Result<(), EndReason> {
    let started = Instant::now();
    let mut state = shared.state.lock().expect("state lock");
    loop {
        let (cancelled, deadline) = match state.requests.get(&req_id) {
            Some(request) => (request.cancel_requested, request.deadline),
            None => return Err(EndReason::Cancelled),
        };
        if cancelled {
            return Err(EndReason::Cancelled);
        }
        let now = Instant::now();
        if deadline.is_some_and(|deadline| now >= deadline) {
            return Err(EndReason::Deadline);
        }
        let remaining = delay.saturating_sub(started.elapsed());
        if remaining.is_zero() {
            return Ok(());
        }
        let wait = match deadline {
            Some(deadline) => remaining.min(deadline.saturating_duration_since(now)),
            None => remaining,
        };
        let wait = wait.max(Duration::from_millis(1));
        let (guard, _) = shared.cv.wait_timeout(state, wait).expect("condvar wait");
        state = guard;
    }
}

/// Wait for both one event credit and enough byte credit for the event payload. Credits are
/// consumed atomically under the state lock before returning.
fn wait_for_event_credit(shared: &Shared, req_id: ReqId, job_id: &str, cost: u64) -> Result<(), EndReason> {
    let mut state = shared.state.lock().expect("state lock");
    loop {
        let (cancelled, deadline) = match state.requests.get(&req_id) {
            Some(request) => (request.cancel_requested, request.deadline),
            None => return Err(EndReason::Cancelled),
        };
        if cancelled {
            return Err(EndReason::Cancelled);
        }
        let now = Instant::now();
        if deadline.is_some_and(|deadline| now >= deadline) {
            return Err(EndReason::Deadline);
        }
        let Some(job) = state.jobs.get_mut(job_id) else {
            return Err(EndReason::Cancelled);
        };
        if job.events_credit >= 1 && job.bytes_credit >= cost {
            job.events_credit -= 1;
            job.bytes_credit -= cost;
            return Ok(());
        }
        let wait = match deadline {
            Some(deadline) => deadline.saturating_duration_since(now).max(Duration::from_millis(1)),
            None => Duration::from_secs(3600),
        };
        let (guard, _) = shared.cv.wait_timeout(state, wait).expect("condvar wait");
        state = guard;
    }
}

fn handle_req(shared: Arc<Shared>, req: Req) {
    {
        let mut state = shared.state.lock().expect("state lock");
        prune_terminal_state(&mut state);
    }
    shared.runtime.tick_idle();
    if req.method.starts_with("media.admin.") {
        return handle_media_admin_req(shared, req);
    }
    if req.method.starts_with("media.") {
        return handle_media_req(shared, req);
    }
    match req.method.as_str() {
        "status" | "ping" => {
            {
                let mut state = shared.state.lock().expect("state lock");
                if state.requests.contains_key(&req.id) {
                    drop(state);
                    shared.send_fail(Some(req.id), None, DomainErrorCode::InvalidInput, "duplicate request id");
                    return;
                }
                let deadline = match deadline_from(req.deadline_ms) {
                    Ok(deadline) => deadline,
                    Err((code, message)) => {
                        drop(state);
                        shared.send_fail(Some(req.id), None, code, message);
                        return;
                    }
                };
                state.requests.insert(req.id, RequestState {
                    job_id: req.job_id.clone(),
                    cancel_signal: CancelSignal::new(),
                    cancel_requested: false,
                    deadline,
                    terminal: false,
                });
            }
            let method = req.method.clone();
            std::thread::spawn(move || {
                let _parent = enter_parent_request(req.id);
                if method == "status" { handle_status(&shared, &req); } else { handle_ping(&shared, &req); }
            });
        }
        "stream" => {
            let Some(job_id) = req.job_id.clone() else {
                shared.send_fail(Some(req.id), None, DomainErrorCode::InvalidInput, "media worker stream requires a host-generated jobId");
                return;
            };
            if job_id.len() > MAX_JOB_ID_CHARS {
                shared.send_fail(Some(req.id), Some(job_id), DomainErrorCode::InvalidInput, "media worker jobId is too long");
                return;
            }
            {
                let mut state = shared.state.lock().expect("state lock");
                if state.requests.contains_key(&req.id) {
                    drop(state);
                    shared.send_fail(Some(req.id), None, DomainErrorCode::InvalidInput, "duplicate request id");
                    return;
                }
                if state.jobs.contains_key(&job_id) {
                    drop(state);
                    shared.send_fail(Some(req.id), Some(job_id), DomainErrorCode::Conflict, "media worker jobId is already in use");
                    return;
                }
                let deadline = match deadline_from(req.deadline_ms) {
                    Ok(deadline) => deadline,
                    Err((code, message)) => {
                        drop(state);
                        shared.send_fail(Some(req.id), Some(job_id), code, message);
                        return;
                    }
                };
                state.requests.insert(req.id, RequestState {
                    job_id: Some(job_id.clone()),
                    cancel_signal: CancelSignal::new(),
                    cancel_requested: false,
                    deadline,
                    terminal: false,
                });
                let order = state.next_job_order;
                state.next_job_order += 1;
                state.jobs.insert(job_id.clone(), JobState {
                    req_id: req.id,
                    terminal: false,
                    order,
                    events_credit: 0,
                    bytes_credit: 0,
                    artifact_ids: Vec::new(),
                    next_event_seq: 0,
                });
            }
            let job_id_for_thread = job_id.clone();
            std::thread::spawn(move || { let _parent = enter_parent_request(req.id); handle_stream(&shared, &req, &job_id_for_thread) });
        }
        "test.effect" if shared.test_hooks => {
            if req.idempotency_key.is_none() {
                shared.send_fail(Some(req.id), None, DomainErrorCode::InvalidInput, "side-effecting methods require an idempotencyKey");
                return;
            }
            {
                let mut state = shared.state.lock().expect("state lock");
                if state.requests.contains_key(&req.id) {
                    drop(state);
                    shared.send_fail(Some(req.id), None, DomainErrorCode::InvalidInput, "duplicate request id");
                    return;
                }
                let deadline = match deadline_from(req.deadline_ms) {
                    Ok(deadline) => deadline,
                    Err((code, message)) => {
                        drop(state);
                        shared.send_fail(Some(req.id), None, code, message);
                        return;
                    }
                };
                state.requests.insert(req.id, RequestState {
                    job_id: None,
                    cancel_signal: CancelSignal::new(),
                    cancel_requested: false,
                    deadline,
                    terminal: false,
                });
            }
            std::thread::spawn(move || { let _parent = enter_parent_request(req.id); handle_effect(&shared, &req) });
        }
        "test.spawnDescendant" if shared.test_hooks => {
            {
                let mut state = shared.state.lock().expect("state lock");
                if state.requests.contains_key(&req.id) {
                    drop(state);
                    shared.send_fail(Some(req.id), None, DomainErrorCode::InvalidInput, "duplicate request id");
                    return;
                }
                let deadline = match deadline_from(req.deadline_ms) {
                    Ok(deadline) => deadline,
                    Err((code, message)) => {
                        drop(state);
                        shared.send_fail(Some(req.id), None, code, message);
                        return;
                    }
                };
                state.requests.insert(req.id, RequestState {
                    job_id: None,
                    cancel_signal: CancelSignal::new(),
                    cancel_requested: false,
                    deadline,
                    terminal: false,
                });
            }
            std::thread::spawn(move || { let _parent = enter_parent_request(req.id); handle_spawn_descendant(&shared, &req) });
        }
        _ => {
            shared.send_fail(Some(req.id), req.job_id.clone(), DomainErrorCode::Unsupported, "unknown media worker method");
        }
    }
}

fn handle_media_req(shared: Arc<Shared>, req: Req) {
    if matches!(req.method.as_str(), "media.open" | "media.read" | "media.inspect" | "media.search.index" | "media.search.consistency" | "media.search.embedding") && req.idempotency_key.is_none() {
        shared.send_fail(Some(req.id), req.job_id.clone(), DomainErrorCode::MediaInvalidInput, "side-effecting media methods require an idempotencyKey");
        return;
    }
    let cancel_signal = CancelSignal::new();
    {
        let mut state = shared.state.lock().expect("state lock");
        if state.requests.contains_key(&req.id) {
            drop(state);
            shared.send_fail(Some(req.id), None, DomainErrorCode::InvalidInput, "duplicate request id");
            return;
        }
        let deadline = match deadline_from(req.deadline_ms) {
            Ok(deadline) => deadline,
            Err((code, message)) => { drop(state); shared.send_fail(Some(req.id), req.job_id.clone(), code, message); return; }
        };
        state.requests.insert(req.id, RequestState {
            job_id: req.job_id.clone(), cancel_signal: cancel_signal.clone(), cancel_requested: false, deadline, terminal: false,
        });
    }
    std::thread::spawn(move || { let _parent = enter_parent_request(req.id); run_media_req(&shared, &req, &cancel_signal) });
}


fn handle_media_admin_req(shared: Arc<Shared>, req: Req) {
    if req.idempotency_key.is_none() {
        shared.send_fail(Some(req.id), req.job_id.clone(), DomainErrorCode::MediaInvalidInput, "side-effecting media admin methods require an idempotencyKey");
        return;
    }
    let cancel_signal = CancelSignal::new();
    let mut accepted_job_id: Option<String> = None;
    {
        let mut state = shared.state.lock().expect("state lock");
        if state.requests.contains_key(&req.id) {
            drop(state);
            shared.send_fail(Some(req.id), None, DomainErrorCode::InvalidInput, "duplicate request id");
            return;
        }
        let deadline = match deadline_from(req.deadline_ms) {
            Ok(deadline) => deadline,
            Err((code, message)) => { drop(state); shared.send_fail(Some(req.id), req.job_id.clone(), code, message); return; }
        };
        // Only analyze streams stage-progress events; when the host supplies a jobId we allocate
        // the same credit-governed job state the reference stream method uses.
        if req.method == "media.admin.analyze" {
            if let Some(job_id) = req.job_id.as_ref() {
                if job_id.len() > MAX_JOB_ID_CHARS {
                    drop(state);
                    shared.send_fail(Some(req.id), Some(job_id.clone()), DomainErrorCode::InvalidInput, "media worker jobId is too long");
                    return;
                }
                if state.jobs.contains_key(job_id) {
                    drop(state);
                    shared.send_fail(Some(req.id), Some(job_id.clone()), DomainErrorCode::Conflict, "media worker jobId is already in use");
                    return;
                }
            }
        }
        state.requests.insert(req.id, RequestState { job_id: req.job_id.clone(), cancel_signal: cancel_signal.clone(), cancel_requested: false, deadline, terminal: false });
        if req.method == "media.admin.analyze" {
            if let Some(job_id) = req.job_id.clone() {
                let order = state.next_job_order;
                state.next_job_order += 1;
                state.jobs.insert(job_id.clone(), JobState { req_id: req.id, terminal: false, order, events_credit: 0, bytes_credit: 0, artifact_ids: Vec::new(), next_event_seq: 0 });
                accepted_job_id = Some(job_id);
            }
        }
    }
    if let Some(job_id) = accepted_job_id {
        shared.send(WireMessage::Accepted(Accepted { id: req.id, job_id }));
    }
    std::thread::spawn(move || { let _parent = enter_parent_request(req.id); run_media_admin_req(&shared, &req, &cancel_signal) });
}

fn run_media_admin_req(shared: &Shared, req: &Req, cancel_signal: &CancelSignal) {
    let Some(params) = req.params.as_ref().and_then(JsonValue::as_object) else {
        return finish_request_failure(shared, req.id, DomainErrorCode::MediaInvalidInput, "media admin method params must contain input and ctx");
    };
    let (Some(input_value), Some(ctx_value)) = (params.get("input").cloned(), params.get("ctx").cloned()) else {
        return finish_request_failure(shared, req.id, DomainErrorCode::MediaInvalidInput, "media admin method params must contain input and ctx");
    };
    let mut ctx: dsh_copilot_contracts::core::CallCtx = match serde_json::from_value(ctx_value) {
        Ok(ctx) => ctx,
        Err(_) => return finish_request_failure(shared, req.id, DomainErrorCode::MediaInvalidInput, "media admin call context is invalid"),
    };
    ctx.signal = Some(cancel_signal.clone());
    if let Some(deadline_ms) = req.deadline_ms {
        let deadline = chrono::Utc::now() + chrono::Duration::milliseconds(deadline_ms.min(i64::MAX as u64) as i64);
        ctx.deadline = Some(deadline.to_rfc3339_opts(chrono::SecondsFormat::Millis, true));
    }
    match req.method.as_str() {
        "media.admin.runtime" => {
            let Some(input) = media_decode_failure::<dsh_copilot_contracts::media::MediaRuntimeAdminRequest>(shared, req, serde_json::from_value(input_value), "media admin runtime input is invalid") else { return; };
            match shared.runtime.runtime_admin(input, &ctx) {
                Ok(mut result) => {
                    if let Ok(core) = &shared.media { result.recon = Some(core.recon_runtime_state()); }
                    media_finish_serialized(shared, req.id, &result)
                }
                Err(error) => finish_request_failure(shared, req.id, error.code, error.message),
            }
        }
        "media.admin.recon" => {
            let Some(input) = media_decode_failure::<dsh_copilot_contracts::media::MediaReconAdminRequest>(shared, req, serde_json::from_value(input_value), "media admin recon input is invalid") else { return; };
            let core = match &shared.media { Ok(core) => core.clone(), Err(error) => return finish_request_failure(shared, req.id, error.code, error.message) };
            match core.recon_admin(&input, &ctx) {
                Ok(result) => media_finish_serialized(shared, req.id, &result),
                Err(error) => finish_request_failure(shared, req.id, error.code, error.message),
            }
        }
        "media.admin.maintain" => {
            let Some(input) = media_decode_failure::<dsh_copilot_contracts::media::MediaMaintenanceAdminRequest>(shared, req, serde_json::from_value(input_value), "media admin maintain input is invalid") else { return; };
            let core = match &shared.media { Ok(core) => core.clone(), Err(error) => return finish_request_failure(shared, req.id, error.code, error.message) };
            match core.maintenance(&input) {
                Ok(result) => media_finish_serialized(shared, req.id, &result),
                Err(error) => finish_request_failure(shared, req.id, error.code, error.message),
            }
        }
        "media.admin.index" => {
            let Some(input) = media_decode_failure::<dsh_copilot_contracts::media::MediaIndexAdminRequest>(shared, req, serde_json::from_value(input_value), "media admin index input is invalid") else { return; };
            let core = match &shared.media { Ok(core) => core.clone(), Err(error) => return finish_request_failure(shared, req.id, error.code, error.message) };
            match core.index_admin_with_ctx(&input, &ctx) {
                Ok(result) => media_finish_serialized(shared, req.id, &result),
                Err(error) => finish_request_failure(shared, req.id, error.code, error.message),
            }
        }
        "media.admin.analyze" => {
            let Some(input) = media_decode_failure::<dsh_copilot_contracts::media::MediaAnalysisAdminRequest>(shared, req, serde_json::from_value(input_value), "media admin analyze input is invalid") else { return; };
            let core = match &shared.media { Ok(core) => core.clone(), Err(error) => return finish_request_failure(shared, req.id, error.code, error.message) };
            let progress_sink = |update: crate::media::AnalysisProgress| {
                if let Some(job_id) = req.job_id.as_deref() { emit_analysis_progress(shared, req.id, job_id, &update); }
            };
            let progress: Option<&dyn Fn(crate::media::AnalysisProgress)> = if req.job_id.is_some() { Some(&progress_sink) } else { None };
            match core.analyze_admin_with_progress_and_key(&input, &ctx, progress, req.idempotency_key.as_deref()) {
                Ok(result) => media_finish_serialized(shared, req.id, &result),
                Err(error) => finish_request_failure(shared, req.id, error.code, error.message),
            }
        }
        "media.admin.music" => {
            let Some(input) = media_decode_failure::<dsh_copilot_contracts::media::MediaMusicAdminRequest>(shared, req, serde_json::from_value(input_value), "media admin music input is invalid") else { return; };
            let core = match &shared.media { Ok(core) => core.clone(), Err(error) => return finish_request_failure(shared, req.id, error.code, error.message) };
            match core.music_admin(&input) {
                Ok(result) => media_finish_serialized(shared, req.id, &result),
                Err(error) => finish_request_failure(shared, req.id, error.code, error.message),
            }
        }
        "media.admin.inspectDelivery" => {
            let Some(input) = media_decode_failure::<dsh_copilot_contracts::media::MediaInspectDeliveryAdminRequest>(shared, req, serde_json::from_value(input_value), "media admin inspectDelivery input is invalid") else { return; };
            let core = match &shared.media { Ok(core) => core.clone(), Err(error) => return finish_request_failure(shared, req.id, error.code, error.message) };
            match core.inspect_delivery_admin(&input) {
                Ok(result) => media_finish_serialized(shared, req.id, &result),
                Err(error) => finish_request_failure(shared, req.id, error.code, error.message),
            }
        }
        "media.admin.access" => {
            let Some(input) = media_decode_failure::<dsh_copilot_contracts::media::MediaAccessAdminRequest>(shared, req, serde_json::from_value(input_value), "media admin access input is invalid") else { return; };
            let core = match &shared.media { Ok(core) => core.clone(), Err(error) => return finish_request_failure(shared, req.id, error.code, error.message) };
            match core.access_admin(&input, &ctx) {
                Ok(result) => media_finish_serialized(shared, req.id, &result),
                Err(error) => finish_request_failure(shared, req.id, error.code, error.message),
            }
        }
        _ => finish_request_failure(shared, req.id, DomainErrorCode::Unsupported, "unknown media admin worker method"),
    }
}

fn media_decode_failure<T>(shared: &Shared, req: &Req, value: serde_json::Result<T>, message: &'static str) -> Option<T> {
    match value { Ok(value) => Some(value), Err(_) => { finish_request_failure(shared, req.id, DomainErrorCode::MediaInvalidInput, message); None } }
}

fn media_finish_serialized<T: serde::Serialize>(shared: &Shared, req_id: ReqId, value: &T) {
    match serde_json::to_value(value) {
        Ok(value) => finish_request(shared, req_id, value),
        Err(_) => finish_request_failure(shared, req_id, DomainErrorCode::MediaInternalError, "media result could not be encoded"),
    }
}

/// Register a bounded set of recon frame artifacts in the terminal pull cache under the host
/// request id (`ctx.requestId`), so the host can pull the same verified frame bytes right after
/// an explicit recon open/overview without re-running ffmpeg. Sounds/transcripts are not artifacts.
fn register_recon_artifacts(
    shared: &Shared,
    core: &MediaCore,
    job_id: &str,
    media_id: &str,
    reconnaissance: Option<&dsh_copilot_contracts::media::MediaReconnaissance>,
) {
    use dsh_copilot_contracts::media::MediaReconObservationKind;
    let Some(reconnaissance) = reconnaissance else { return; };
    if job_id.trim().is_empty() || job_id.len() > MAX_JOB_ID_CHARS { return; }
    let mut collected: Vec<(String, Vec<u8>)> = Vec::new();
    for observation in &reconnaissance.observations {
        if observation.kind != MediaReconObservationKind::Frame { continue; }
        let Some(artifact_id) = observation.artifact_id.as_deref() else { continue; };
        if collected.iter().any(|(existing, _)| existing == artifact_id) { continue; }
        if collected.len() >= 8 { break; }
        if let Ok(Some(artifact)) = core.recon_frame_artifact(media_id, artifact_id) {
            collected.push((artifact.reference.artifact_id, artifact.bytes));
        }
    }
    if collected.is_empty() { return; }
    let mut state = shared.state.lock().expect("state lock");
    let mut artifact_ids = Vec::new();
    for (artifact_id, bytes) in collected {
        state.artifacts.insert(artifact_id.clone(), Arc::new(Artifact { bytes }));
        artifact_ids.push(artifact_id);
    }
    if !state.jobs.contains_key(job_id) {
        let order = state.next_job_order;
        state.next_job_order += 1;
        state.jobs.insert(job_id.to_string(), JobState { req_id: 0, terminal: true, order, events_credit: 0, bytes_credit: 0, artifact_ids: Vec::new(), next_event_seq: 0 });
    }
    if let Some(job) = state.jobs.get_mut(job_id) {
        for artifact_id in artifact_ids { if !job.artifact_ids.contains(&artifact_id) { job.artifact_ids.push(artifact_id); } }
    }
    prune_terminal_state(&mut state);
}

fn run_media_req(shared: &Shared, req: &Req, cancel_signal: &CancelSignal) {
    use dsh_copilot_contracts::media::{MediaIndexAdminRequest, MediaInspectRequest, MediaOpenRequest, MediaOverviewRequest, MediaReadRequest, MediaSearchRequest};
    let Some(params) = req.params.as_ref().and_then(JsonValue::as_object) else {
        return finish_request_failure(shared, req.id, DomainErrorCode::MediaInvalidInput, "media method params must contain input and ctx");
    };
    let (Some(input_value), Some(ctx_value)) = (params.get("input").cloned(), params.get("ctx").cloned()) else {
        return finish_request_failure(shared, req.id, DomainErrorCode::MediaInvalidInput, "media method params must contain input and ctx");
    };
    let mut ctx: dsh_copilot_contracts::media::MediaCallCtx = match serde_json::from_value(ctx_value) {
        Ok(ctx) => ctx,
        Err(_) => return finish_request_failure(shared, req.id, DomainErrorCode::MediaInvalidInput, "media call context is invalid"),
    };
    ctx.call.signal = Some(cancel_signal.clone());
    let host_request_id = ctx.call.request_id.clone();
    if req.deadline_ms.is_some() {
        let deadline = chrono::Utc::now() + chrono::Duration::milliseconds(req.deadline_ms.unwrap_or(0).min(i64::MAX as u64) as i64);
        ctx.call.deadline = Some(deadline.to_rfc3339_opts(chrono::SecondsFormat::Millis, true));
    }
    let core = match &shared.media {
        Ok(core) => core.clone(),
        Err(error) => return finish_request_failure(shared, req.id, error.code, error.message),
    };
    match req.method.as_str() {
        "media.open" => {
            let Some(input) = media_decode_failure::<MediaOpenRequest>(shared, req, serde_json::from_value(input_value), "media open input is invalid") else { return; };
            match core.open_media(input, ctx) {
                Ok(result) => {
                    register_recon_artifacts(shared, &core, &host_request_id, &result.media_id, result.reconnaissance.as_ref());
                    media_finish_serialized(shared, req.id, &result)
                }
                Err(error) => finish_request_failure(shared, req.id, error.code, error.message),
            }
        }
        "media.overview" => {
            let Some(input) = media_decode_failure::<MediaOverviewRequest>(shared, req, serde_json::from_value(input_value), "media overview input is invalid") else { return; };
            match core.overview(input, ctx) {
                Ok(result) => {
                    register_recon_artifacts(shared, &core, &host_request_id, &result.media_id, result.reconnaissance.as_ref());
                    media_finish_serialized(shared, req.id, &result)
                }
                Err(error) => finish_request_failure(shared, req.id, error.code, error.message),
            }
        }
        "media.read" => {
            let Some(input) = media_decode_failure::<MediaReadRequest>(shared, req, serde_json::from_value(input_value), "media read input is invalid") else { return; };
            match core.read(input, ctx) { Ok(result) => media_finish_serialized(shared, req.id, &result), Err(error) => finish_request_failure(shared, req.id, error.code, error.message) }
        }
        "media.inspect" => {
            let Some(input) = media_decode_failure::<MediaInspectRequest>(shared, req, serde_json::from_value(input_value), "media inspect input is invalid") else { return; };
            match core.inspect(input, ctx) {
                Ok(outcome) => {
                    if let Some(job_id) = req.job_id.as_ref() {
                        let mut state = shared.state.lock().expect("state lock");
                        let artifact_ids: Vec<String> = outcome.artifacts.iter().map(|artifact| artifact.reference.artifact_id.clone()).collect();
                        for artifact in outcome.artifacts {
                            state.artifacts.insert(artifact.reference.artifact_id.clone(), Arc::new(Artifact { bytes: artifact.bytes }));
                        }
                        if !state.jobs.contains_key(job_id) {
                            let order = state.next_job_order;
                            state.next_job_order += 1;
                            state.jobs.insert(job_id.clone(), JobState { req_id: req.id, terminal: true, order, events_credit: 0, bytes_credit: 0, artifact_ids: Vec::new(), next_event_seq: 0 });
                        }
                        let job = state.jobs.get_mut(job_id).expect("inspect job");
                        for artifact_id in artifact_ids { if !job.artifact_ids.contains(&artifact_id) { job.artifact_ids.push(artifact_id); } }
                        prune_terminal_state(&mut state);
                    }
                    media_finish_serialized(shared, req.id, &outcome.result);
                }
                Err(error) => finish_request_failure(shared, req.id, error.code, error.message),
            }
        }
        "media.search" => {
            let Some(input) = media_decode_failure::<MediaSearchRequest>(shared, req, serde_json::from_value(input_value), "media search input is invalid") else { return; };
            let query_embedding = match params.get("embedding") {
                None => None,
                Some(value) => match serde_json::from_value::<crate::media::search::SearchEmbeddingQuery>(value.clone()) {
                    Ok(query) => Some(query),
                    Err(_) => return finish_request_failure(shared, req.id, DomainErrorCode::MediaInvalidInput, "media search embedding query is invalid"),
                },
            };
            let outcome = match query_embedding.as_ref() {
                Some(query) => core.search_with_embedding(input, ctx, Some(query)),
                None => core.search_with_host_embedding(input, ctx),
            };
            match outcome {
                Ok(result) => media_finish_serialized(shared, req.id, &result),
                Err(error) => finish_request_failure(shared, req.id, error.code, error.message),
            }
        }
        "media.search.index" => {
            let Some(input) = media_decode_failure::<MediaIndexAdminRequest>(shared, req, serde_json::from_value(input_value.clone()), "media search index input is invalid") else { return; };
            match core.index_admin_with_ctx(&input, &ctx.call) { Ok(value) => media_finish_serialized(shared, req.id, &value), Err(error) => finish_request_failure(shared, req.id, error.code, error.message) }
        }
        "media.search.consistency" => {
            let Some(request) = media_decode_failure::<crate::media::search::SearchConsistencyRequest>(shared, req, serde_json::from_value(input_value), "media search consistency input is invalid") else { return; };
            match request.action.as_str() {
                "check" => match core.search_consistency_check() { Ok(report) => media_finish_serialized(shared, req.id, &report), Err(error) => finish_request_failure(shared, req.id, error.code, error.message) },
                "repair" => match core.search_consistency_repair() { Ok(report) => media_finish_serialized(shared, req.id, &report), Err(error) => finish_request_failure(shared, req.id, error.code, error.message) },
                _ => finish_request_failure(shared, req.id, DomainErrorCode::MediaInvalidInput, "media search consistency action must be check or repair"),
            }
        }
        "media.search.embedding" => {
            let Some(input) = media_decode_failure::<crate::media::search::PutEmbeddingVectorsInput>(shared, req, serde_json::from_value(input_value), "media search embedding input is invalid") else { return; };
            let vectors: Vec<(String, Vec<f64>)> = input.vectors.into_iter().map(|entry| (entry.evidence_id, entry.vector)).collect();
            match core.put_embedding_vectors(&input.media_id, &input.model, &vectors) {
                Ok(result) => media_finish_serialized(shared, req.id, &result),
                Err(error) => finish_request_failure(shared, req.id, error.code, error.message),
            }
        }
        _ => finish_request_failure(shared, req.id, DomainErrorCode::Unsupported, "unknown media worker method"),
    }
}

fn handle_status(shared: &Shared, req: &Req) {
    let (active_jobs, completed_jobs, retained_requests, retained_jobs, cached_artifacts, cached_artifact_bytes) = {
        let state = shared.state.lock().expect("state lock");
        let active = state.jobs.values().filter(|job| !job.terminal).count() as u64;
        let (artifacts, bytes) = artifact_store(&state);
        let requests = state.requests.len() - usize::from(state.requests.contains_key(&req.id));
        (active, state.completed_jobs, requests, state.jobs.len(), artifacts, bytes)
    };
    let result = json!({
        "worker": "dsh-copilot-media-worker",
        "protocolVersion": PROTOCOL_VERSION,
        "schemaVersion": SCHEMA_VERSION,
        "workerPid": std::process::id(),
        "uptimeMs": shared.started_ms(),
        "activeJobs": active_jobs,
        "completedJobs": completed_jobs,
        "retainedRequests": retained_requests,
        "retainedJobs": retained_jobs,
        "cachedArtifacts": cached_artifacts,
        "cachedArtifactBytes": cached_artifact_bytes,
    });
    finish_request(shared, req.id, result);
}

fn handle_ping(shared: &Shared, req: &Req) {
    let params = match object_params(req) {
        Ok(params) => params,
        Err((code, message)) => return finish_request_failure(shared, req.id, code, message),
    };
    let delay_ms = match param_u64(&params, "delayMs") {
        Ok(value) => value.unwrap_or(0),
        Err((code, message)) => return finish_request_failure(shared, req.id, code, message),
    };
    if delay_ms > MAX_PING_DELAY_MS {
        return finish_request_failure(shared, req.id, DomainErrorCode::InvalidInput, "media worker ping delayMs is too large");
    }
    if delay_ms > 0 {
        if let Err(end) = wait_for_delay(shared, req.id, Duration::from_millis(delay_ms)) {
            return fail_request(shared, req.id, end);
        }
    }
    let mut result = json!({
        "pong": true,
        "workerPid": std::process::id(),
        "uptimeMs": shared.started_ms(),
    });
    if let Some(echo) = params.get("echo") {
        result["echo"] = echo.clone();
    }
    finish_request(shared, req.id, result);
}

fn build_event_data(seq: u64, pad_bytes: usize) -> JsonValue {
    if pad_bytes == 0 {
        json!({"seq": seq})
    } else {
        json!({"seq": seq, "payload": "x".repeat(pad_bytes)})
    }
}

fn hash_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(digest.len() * 2);
    for byte in digest {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

fn artifact_bytes(len: usize, seed: u64) -> Vec<u8> {
    let mut out = Vec::with_capacity(len);
    let mut state = seed ^ 0x9e37_79b9_7f4a_7c15;
    for _ in 0..len {
        state = state.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
        out.push((state >> 33) as u8);
    }
    out
}

fn handle_stream(shared: &Shared, req: &Req, job_id: &str) {
    let params = match object_params(req) {
        Ok(params) => params,
        Err((code, message)) => return finish_request_failure(shared, req.id, code, message),
    };
    let events = match param_u64(&params, "events") { Ok(value) => value.unwrap_or(1), Err((code, message)) => return finish_request_failure(shared, req.id, code, message) };
    let event_bytes = match param_u64(&params, "eventBytes") { Ok(value) => value.unwrap_or(0), Err((code, message)) => return finish_request_failure(shared, req.id, code, message) };
    let delay_ms = match param_u64(&params, "delayMs") { Ok(value) => value.unwrap_or(0), Err((code, message)) => return finish_request_failure(shared, req.id, code, message) };
    let artifact_bytes_param = match param_u64(&params, "artifactBytes") { Ok(value) => value.unwrap_or(0), Err((code, message)) => return finish_request_failure(shared, req.id, code, message) };
    let seed = match param_u64(&params, "artifactSeed") { Ok(value) => value.unwrap_or(0), Err((code, message)) => return finish_request_failure(shared, req.id, code, message) };
    if events > MAX_EVENTS_PER_JOB {
        return finish_request_failure(shared, req.id, DomainErrorCode::InvalidInput, "media worker stream events exceeds the limit");
    }
    if event_bytes > MAX_EVENT_PAD_BYTES {
        return finish_request_failure(shared, req.id, DomainErrorCode::InvalidInput, "media worker eventBytes exceeds the limit");
    }
    if delay_ms > MAX_EVENT_DELAY_MS {
        return finish_request_failure(shared, req.id, DomainErrorCode::InvalidInput, "media worker stream delayMs is too large");
    }
    if artifact_bytes_param > MAX_ARTIFACT_BYTES {
        return finish_request_failure(shared, req.id, DomainErrorCode::InvalidInput, "media worker artifactBytes exceeds the limit");
    }
    let artifact_ref = if artifact_bytes_param > 0 {
        let len = artifact_bytes_param as usize;
        let bytes = artifact_bytes(len, seed);
        let sha256 = hash_hex(&bytes);
        let artifact_id = format!("artifact-{}", req.id);
        let artifact = Arc::new(Artifact { bytes });
        {
            let mut state = shared.state.lock().expect("state lock");
            state.artifacts.insert(artifact_id.clone(), artifact);
            if let Some(job) = state.jobs.get_mut(job_id) {
                job.artifact_ids.push(artifact_id.clone());
            }
        }
        Some(ArtifactRef {
            artifact_id,
            media_type: "application/octet-stream".into(),
            bytes: artifact_bytes_param,
            sha256,
        })
    } else {
        None
    };

    shared.send(WireMessage::Accepted(Accepted { id: req.id, job_id: job_id.to_string() }));

    for seq in 1..=events {
        if delay_ms > 0 {
            if let Err(end) = wait_for_delay(shared, req.id, Duration::from_millis(delay_ms)) {
                return fail_request(shared, req.id, end);
            }
        }
        let data = build_event_data(seq, event_bytes as usize);
        let cost = match canonical_cbor_len(&data) {
            Ok(cost) => cost as u64,
            Err(error) => {
                log::error_event("encode_failed", error.category());
                return finish_request_failure(shared, req.id, DomainErrorCode::Internal, "media worker could not encode an event");
            }
        };
        if let Err(end) = wait_for_event_credit(shared, req.id, job_id, cost) {
            return fail_request(shared, req.id, end);
        }
        shared.send(WireMessage::Event(Event {
            id: req.id,
            job_id: job_id.to_string(),
            seq,
            data,
        }));
    }

    let result = match artifact_ref {
        Some(artifact) => json!({ "artifact": artifact }),
        None => json!({}),
    };
    finish_request(shared, req.id, result);
}

fn handle_effect(shared: &Shared, req: &Req) {
    let Some(key) = req.idempotency_key.clone() else {
        return finish_request_failure(shared, req.id, DomainErrorCode::InvalidInput, "side-effecting methods require an idempotencyKey");
    };
    let params = match object_params(req) {
        Ok(params) => params,
        Err((code, message)) => return finish_request_failure(shared, req.id, code, message),
    };
    let fail_once = match param_bool(&params, "failRetryableOnce") {
        Ok(value) => value,
        Err((code, message)) => return finish_request_failure(shared, req.id, code, message),
    };
    let outcome = {
        let mut state = shared.state.lock().expect("state lock");
        let existed = state.effects.contains_key(&key);
        if !existed {
            state.next_effect_counter += 1;
            let counter = state.next_effect_counter;
            state.effects.insert(key.clone(), EffectState { counter, failed_once: false });
        }
        let record = state.effects.get_mut(&key).expect("effect record");
        let counter = record.counter;
        if fail_once && !record.failed_once {
            record.failed_once = true;
            None
        } else {
            Some(json!({"counter": counter, "deduplicated": existed}))
        }
    };
    match outcome {
        Some(result) => finish_request(shared, req.id, result),
        None => finish_request_failure(shared, req.id, DomainErrorCode::Busy, "media worker test effect failed transiently"),
    }
}

fn handle_spawn_descendant(shared: &Shared, req: &Req) {
    use std::process::{Command, Stdio};
    let executable = match std::env::current_exe() {
        Ok(executable) => executable,
        Err(_) => return finish_request_failure(shared, req.id, DomainErrorCode::Internal, "media worker could not resolve itself"),
    };
    match Command::new(executable)
        .arg("--descendant")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
    {
        Ok(child) => finish_request(shared, req.id, json!({"pid": child.id()})),
        Err(_) => finish_request_failure(shared, req.id, DomainErrorCode::Internal, "media worker could not spawn a descendant"),
    }
}

fn handle_credit(shared: &Shared, credit: Credit) {
    let mut state = shared.state.lock().expect("state lock");
    if let Some(job) = state.jobs.get_mut(&credit.job_id) {
        job.events_credit = job.events_credit.saturating_add(credit.events);
        job.bytes_credit = job.bytes_credit.saturating_add(credit.bytes);
        shared.cv.notify_all();
    } else {
        log::event("credit_ignored_unknown_job");
    }
}

/// Emit one analysis progress event only when the host supplied a jobId and granted credit.
/// A short bounded wait lets the supervisor's initial credit race settle without stalling the
/// synchronous analysis when no host is consuming events for this job.
fn emit_analysis_progress(shared: &Shared, req_id: ReqId, job_id: &str, update: &crate::media::AnalysisProgress) {
    let progress = dsh_copilot_contracts::media::MediaAnalysisProgress {
        task_id: update.task_id.clone(),
        kind: update.kind.to_string(),
        status: update.status.to_string(),
        progress: update.progress,
        stage: update.stage.to_string(),
    };
    let data = match serde_json::to_value(&progress) { Ok(value) => value, Err(_) => return };
    let cost = match canonical_cbor_len(&data) { Ok(cost) => cost as u64, Err(_) => return };
    let deadline = Instant::now() + Duration::from_millis(250);
    let seq = {
        let mut state = shared.state.lock().expect("state lock");
        loop {
            let (ready, wait_for) = {
                let Some(request) = state.requests.get(&req_id) else { return; };
                if request.terminal || request.cancel_requested { return; }
                let Some(job) = state.jobs.get_mut(job_id) else { return; };
                if job.req_id != req_id || job.terminal { return; }
                if job.events_credit >= 1 && job.bytes_credit >= cost {
                    job.events_credit -= 1;
                    job.bytes_credit -= cost;
                    job.next_event_seq += 1;
                    (Some(job.next_event_seq), Duration::ZERO)
                } else {
                    let now = Instant::now();
                    if now >= deadline { return; }
                    (None, deadline - now)
                }
            };
            if let Some(seq) = ready { break seq; }
            let (guard, _) = shared.cv.wait_timeout(state, wait_for).expect("condvar wait");
            state = guard;
        }
    };
    shared.send(WireMessage::Event(Event { id: req_id, job_id: job_id.to_string(), seq, data }));
}

fn handle_cancel(shared: &Shared, cancel: Cancel) {
    let mut state = shared.state.lock().expect("state lock");
    let mut targets: Vec<ReqId> = Vec::new();
    if let Some(id) = cancel.id {
        targets.push(id);
    }
    if let Some(job_id) = cancel.job_id {
        if let Some(job) = state.jobs.get(&job_id) {
            if !targets.contains(&job.req_id) {
                targets.push(job.req_id);
            }
        }
    }
    let mut changed = false;
    for id in targets {
        if let Some(request) = state.requests.get_mut(&id) {
            if !request.terminal && !request.cancel_requested {
                request.cancel_requested = true;
                request.cancel_signal.cancel();
                changed = true;
            }
        }
    }
    if changed {
        shared.cv.notify_all();
    }
}

fn handle_pull_request(shared: Arc<Shared>, pull: Pull) {
    {
        let mut state = shared.state.lock().expect("state lock");
        if state.requests.contains_key(&pull.id) {
            drop(state);
            shared.send_fail(Some(pull.id), Some(pull.job_id), DomainErrorCode::InvalidInput, "duplicate request id");
            return;
        }
        if pull.max_bytes == 0 || pull.max_bytes > MAX_PULL_MAX_BYTES {
            drop(state);
            shared.send_fail(Some(pull.id), Some(pull.job_id), DomainErrorCode::InvalidInput, "media worker pull maxBytes is out of range");
            return;
        }
        if !state.jobs.contains_key(&pull.job_id) {
            drop(state);
            shared.send_fail(Some(pull.id), Some(pull.job_id), DomainErrorCode::NotFound, "media worker job was not found");
            return;
        }
        let deadline = match deadline_from(pull.deadline_ms) {
            Ok(deadline) => deadline,
            Err((code, message)) => {
                drop(state);
                shared.send_fail(Some(pull.id), Some(pull.job_id), code, message);
                return;
            }
        };
        state.requests.insert(pull.id, RequestState {
            job_id: Some(pull.job_id.clone()),
            cancel_signal: CancelSignal::new(),
            cancel_requested: false,
            deadline,
            terminal: false,
        });
    }
    std::thread::spawn(move || pull_worker(&shared, &pull));
}

fn finish_pull_failure(shared: &Shared, pull: &Pull, code: DomainErrorCode, message: &'static str) {
    {
        let mut state = shared.state.lock().expect("state lock");
        let Some(request) = state.requests.get_mut(&pull.id) else { return; };
        if request.terminal {
            return;
        }
        request.terminal = true;
        state.requests.remove(&pull.id);
    }
    shared.send_fail(Some(pull.id), Some(pull.job_id.clone()), code, message);
}

fn pull_worker(shared: &Shared, pull: &Pull) {
    let mut state = shared.state.lock().expect("state lock");
    loop {
        let (cancelled, deadline) = match state.requests.get(&pull.id) {
            Some(request) => (request.cancel_requested, request.deadline),
            None => return,
        };
        if cancelled {
            drop(state);
            return finish_pull_failure(shared, pull, EndReason::Cancelled.code(), EndReason::Cancelled.message());
        }
        let now = Instant::now();
        if deadline.is_some_and(|deadline| now >= deadline) {
            drop(state);
            return finish_pull_failure(shared, pull, EndReason::Deadline.code(), EndReason::Deadline.message());
        }
        let Some(job) = state.jobs.get(&pull.job_id) else {
            drop(state);
            return finish_pull_failure(shared, pull, DomainErrorCode::NotFound, "media worker job was not found");
        };
        if !job.artifact_ids.iter().any(|id| id == &pull.artifact_id) {
            drop(state);
            return finish_pull_failure(shared, pull, DomainErrorCode::NotFound, "media worker artifact was not found");
        }
        let Some(artifact) = state.artifacts.get(&pull.artifact_id).cloned() else {
            drop(state);
            return finish_pull_failure(shared, pull, DomainErrorCode::NotFound, "media worker artifact was not found");
        };
        let total = artifact.bytes.len() as u64;
        if pull.offset > total {
            drop(state);
            return finish_pull_failure(shared, pull, DomainErrorCode::InvalidInput, "media worker pull offset is out of range");
        }
        if pull.offset == total {
            let outcome = {
                let request = state.requests.get_mut(&pull.id).expect("pull request");
                if request.terminal { return; }
                request.terminal = true;
                state.requests.remove(&pull.id);
                (Vec::new(), true, total)
            };
            drop(state);
            shared.send(WireMessage::Blob(Blob {
                id: pull.id, artifact_id: pull.artifact_id.clone(), offset: pull.offset,
                total_bytes: outcome.2, data: outcome.0, eof: outcome.1,
            }));
            return;
        }
        let remaining = total - pull.offset;
        let available = state.jobs.get(&pull.job_id).expect("job").bytes_credit;
        if available == 0 {
            let wait = match deadline {
                Some(deadline) => deadline.saturating_duration_since(now).max(Duration::from_millis(1)),
                None => Duration::from_secs(3600),
            };
            let (guard, _) = shared.cv.wait_timeout(state, wait).expect("condvar wait");
            state = guard;
            continue;
        }
        let length = remaining.min(pull.max_bytes as u64).min(available) as usize;
        let eof = pull.offset + length as u64 >= total;
        let (data, total_bytes) = {
            let job = state.jobs.get_mut(&pull.job_id).expect("job");
            job.bytes_credit -= length as u64;
            let request = state.requests.get_mut(&pull.id).expect("pull request");
            if request.terminal { return; }
            request.terminal = true;
            state.requests.remove(&pull.id);
            (artifact.bytes[pull.offset as usize..pull.offset as usize + length].to_vec(), total)
        };
        drop(state);
        shared.send(WireMessage::Blob(Blob {
            id: pull.id, artifact_id: pull.artifact_id.clone(), offset: pull.offset,
            total_bytes, data, eof,
        }));
        return;
    }
}

fn constant_time_eq(left: &[u8], right: &[u8]) -> bool {
    if left.len() != right.len() {
        return false;
    }
    let mut difference = 0u8;
    for (a, b) in left.iter().zip(right.iter()) {
        difference |= a ^ b;
    }
    difference == 0
}

struct Negotiated {
    protocol_version: u32,
    capabilities: Vec<String>,
}

fn negotiate(options: &ServerOptions, message: WireMessage) -> Result<Negotiated, (DomainErrorCode, &'static str)> {
    let WireMessage::Hello(hello) = message else {
        return Err((DomainErrorCode::ProtocolMismatch, "media worker expected a hello handshake frame"));
    };
    if !constant_time_eq(hello.token.as_bytes(), options.token.as_bytes()) {
        return Err((DomainErrorCode::Unauthenticated, "media worker rejected the handshake token"));
    }
    if hello.protocol_min > hello.protocol_max {
        return Err((DomainErrorCode::ProtocolMismatch, "media worker protocol version range is invalid"));
    }
    let low = hello.protocol_min.max(MIN_PROTOCOL_VERSION);
    let high = hello.protocol_max.min(MAX_PROTOCOL_VERSION);
    if low > high {
        return Err((DomainErrorCode::ProtocolMismatch, "media worker protocol version range is not supported"));
    }
    if hello.schema_version != SCHEMA_VERSION {
        return Err((DomainErrorCode::ProtocolMismatch, "media worker schema version is not supported"));
    }
    let capabilities: Vec<String> = SUPPORTED_CAPABILITIES
        .iter()
        .filter(|supported| hello.capabilities.iter().any(|offered| offered == **supported))
        .map(|capability| (*capability).to_string())
        .collect();
    for required in REQUIRED_CAPABILITIES.iter().map(|value| value.to_string()).chain(hello.required_capabilities.iter().cloned()) {
        if !capabilities.iter().any(|capability| capability == &required) {
            return Err((DomainErrorCode::ProtocolMismatch, "media worker required capabilities are not supported"));
        }
    }
    Ok(Negotiated { protocol_version: high, capabilities })
}

fn writer_loop(control_rx: Receiver<Vec<u8>>, data_rx: Receiver<Vec<u8>>, shutdown_rx: Receiver<()>) {
    fn write_frame(bytes: &[u8]) -> bool {
        let stdout = std::io::stdout();
        let mut lock = stdout.lock();
        lock.write_all(bytes).is_ok() && lock.flush().is_ok()
    }
    loop {
        crossbeam_channel::select_biased! {
            recv(shutdown_rx) -> _ => {
                for bytes in control_rx.try_iter() {
                    if !write_frame(&bytes) { return; }
                }
                for bytes in data_rx.try_iter() {
                    if !write_frame(&bytes) { return; }
                }
                return;
            }
            recv(control_rx) -> message => match message {
                Ok(bytes) => { if !write_frame(&bytes) { return; } }
                Err(_) => return,
            },
            recv(data_rx) -> message => match message {
                Ok(bytes) => { if !write_frame(&bytes) { return; } }
                Err(_) => return,
            },
        }
    }
}

/// Run the worker protocol on stdin/stdout until EOF or a fatal protocol violation.
pub fn run_stdio(options: ServerOptions) -> i32 {
    log::event("started");
    let (control_tx, control_rx) = unbounded::<Vec<u8>>();
    let (data_tx, data_rx) = bounded::<Vec<u8>>(64);
    let (shutdown_tx, shutdown_rx) = bounded::<()>(1);
    let infer = InferChannel::new(control_tx.clone(), options.max_frame_bytes);
    let writer = std::thread::spawn(move || writer_loop(control_rx, data_rx, shutdown_rx));
    let runtime = RuntimeService::from_env(options.media_db.as_deref());
    let media = match options.media_db.clone() {
        Some(path) => {
            let mut config = MediaCoreConfig::new(&path);
            config.host_infer = Some(infer.clone());
            if config.speech.is_none() {
                if let Some(paths) = runtime.speech_runtime_paths() {
                    let data_dir = config.db_path.parent().map(PathBuf::from).unwrap_or_else(|| PathBuf::from("."));
                    config.speech = WhisperCppTranscriber::new(&data_dir, paths.executable_path, paths.model_path, config.ffmpeg_path.clone(), paths.model_id, paths.runtime_id).map(|adapter| Arc::new(adapter) as Arc<dyn SpeechTranscriber>);
                }
            }
            MediaCore::open_with_config(config).map(Arc::new)
        }
        None => Err(MediaError::new(DomainErrorCode::MediaStoreUnavailable, "media store is unavailable")),
    };
    let shared = Arc::new(Shared {
        runtime: runtime.clone(),
        max_frame_bytes: options.max_frame_bytes,
        test_hooks: options.test_hooks,
        state: Mutex::new(State::default()),
        cv: Condvar::new(),
        control_tx,
        data_tx,
        shutdown_tx,
        started: Instant::now(),
        media,
    });

    let stdin = std::io::stdin();
    let mut reader = BufReader::new(stdin.lock());
    let mut exit_code = 0i32;

    let scheduler_stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let first = read_frame(&mut reader, options.max_frame_bytes);
    let handshake = match first {
        Ok(Some(frame)) => {
            if frame.flags != FLAG_CONTROL {
                Err((DomainErrorCode::InvalidInput, "media worker handshake frame must be control"))
            } else {
                match decode_cbor(&frame.payload) {
                    Ok(message) => negotiate(&options, message),
                    Err(error) => {
                        log::error_event("frame_rejected", error.category());
                        Err((DomainErrorCode::InvalidInput, "media worker handshake payload is malformed"))
                    }
                }
            }
        }
        Ok(None) => {
            log::event("eof_before_handshake");
            let _ = shared.shutdown_tx.send(());
            let _ = writer.join();
            return 1;
        }
        Err(error) => {
            let category = match &error { FrameReadError::Protocol(protocol) => protocol.category(), FrameReadError::UnexpectedEof => "unexpected_eof", FrameReadError::Io(_) => "io_error" };
            log::error_event("frame_rejected", category);
            Err((DomainErrorCode::InvalidInput, "media worker handshake frame is malformed"))
        }
    };

    match handshake {
        Ok(negotiated) => {
            let classify_enabled = negotiated.capabilities.iter().any(|capability| capability == "host-infer.classify");
            let embed_enabled = negotiated.capabilities.iter().any(|capability| capability == "host-infer.embed");
            let complete_enabled = negotiated.capabilities.iter().any(|capability| capability == "host-infer.complete");
            infer.set_operations(classify_enabled, embed_enabled, complete_enabled);
            runtime.set_host_infer_capabilities(classify_enabled, embed_enabled, complete_enabled);
            // Worker-owned maintenance scheduler: periodic TTL sweep + source refresh. It stops when
            // this connection ends; interval 0 disables it (legacy maintenanceIntervalMs semantics).
            if let Ok(core) = &shared.media {
                let interval_ms = core.maintenance_interval_ms();
                if interval_ms > 0 {
                    let core = core.clone();
                    let stop = scheduler_stop.clone();
                    std::thread::spawn(move || {
                        use std::sync::atomic::Ordering as AtomicOrdering;
                        let step_ms = 250u64;
                        let steps = interval_ms.div_ceil(step_ms);
                        let mut waited = 0u64;
                        while !stop.load(AtomicOrdering::Acquire) {
                            std::thread::sleep(Duration::from_millis(step_ms));
                            if stop.load(AtomicOrdering::Acquire) { return; }
                            waited += 1;
                            if waited >= steps { waited = 0; core.run_scheduled_maintenance(); }
                        }
                    });
                }
            }
            shared.send(WireMessage::Ready(Ready {
                protocol_version: negotiated.protocol_version,
                schema_version: SCHEMA_VERSION,
                build: build_info(),
                capabilities: negotiated.capabilities,
                worker_pid: std::process::id(),
            }));
            log::event("ready");

            loop {
                match read_frame(&mut reader, options.max_frame_bytes) {
                    Ok(Some(frame)) => {
                        if frame.flags != FLAG_CONTROL {
                            log::error_event("frame_rejected", "wrong_flags");
                            shared.send_fail(None, None, DomainErrorCode::InvalidInput, "media worker received a malformed frame");
                            exit_code = 2;
                            break;
                        }
                        match decode_cbor(&frame.payload) {
                            Ok(WireMessage::Req(req)) => handle_req(shared.clone(), req),
                            Ok(WireMessage::Credit(credit)) => handle_credit(&shared, credit),
                            Ok(WireMessage::Cancel(cancel)) => handle_cancel(&shared, cancel),
                            Ok(WireMessage::Pull(pull)) => handle_pull_request(shared.clone(), pull),
                            Ok(WireMessage::InferRes(result)) => {
                                if !infer.complete(result.id, Ok(result.result)) { log::event("infer_response_ignored"); }
                            }
                            Ok(WireMessage::InferFail(failure)) => {
                                if !infer.complete(failure.id, Err(failure.error)) { log::event("infer_response_ignored"); }
                            }
                            Ok(WireMessage::Hello(_)) => {
                                shared.send_fail(None, None, DomainErrorCode::ProtocolMismatch, "media worker received a duplicate handshake");
                                exit_code = 2;
                                break;
                            }
                            Ok(_) => {
                                shared.send_fail(None, None, DomainErrorCode::InvalidInput, "media worker received a worker-to-host message from the host");
                                exit_code = 2;
                                break;
                            }
                            Err(error) => {
                                log::error_event("frame_rejected", error.category());
                                shared.send_fail(None, None, DomainErrorCode::InvalidInput, "media worker received a malformed frame");
                                exit_code = 2;
                                break;
                            }
                        }
                    }
                    Ok(None) => {
                        log::event("shutdown");
                        break;
                    }
                    Err(error) => {
                        let category = match &error { FrameReadError::Protocol(protocol) => protocol.category(), FrameReadError::UnexpectedEof => "unexpected_eof", FrameReadError::Io(_) => "io_error" };
                        log::error_event("frame_rejected", category);
                        if !matches!(error, FrameReadError::Io(_)) {
                            shared.send_fail(None, None, DomainErrorCode::InvalidInput, "media worker received a malformed frame");
                        }
                        exit_code = 2;
                        break;
                    }
                }
            }
        }
        Err((code, message)) => {
            let category = match code { DomainErrorCode::Unauthenticated => "unauthenticated", _ => "protocol_mismatch" };
            log::error_event("handshake_rejected", category);
            shared.send_fail(None, None, code, message);
            exit_code = 2;
        }
    }

    scheduler_stop.store(true, std::sync::atomic::Ordering::Release);
    infer.abort_all();
    shared.cv.notify_all();
    let _ = shared.shutdown_tx.send(());
    shared.runtime.dispose();
    let _ = writer.join();
    exit_code
}

#[cfg(test)]
mod state_bounds_tests {
    use super::*;
    fn terminal_job(order: u64, artifacts: Vec<String>) -> JobState {
        JobState { req_id: order as u32 + 1, terminal: true, order, events_credit: 0, bytes_credit: 0, artifact_ids: artifacts, next_event_seq: 0 }
    }
    fn artifact(bytes: usize) -> Arc<Artifact> { Arc::new(Artifact { bytes: vec![1u8; bytes] }) }

    #[test]
    fn terminal_job_records_and_their_artifacts_are_bounded() {
        let mut state = State::default();
        for index in 0..(MAX_TERMINAL_JOBS + 25) {
            let artifact_id = format!("artifact-{index:03}");
            state.artifacts.insert(artifact_id.clone(), artifact(128));
            let order = state.next_job_order; state.next_job_order += 1;
            state.jobs.insert(format!("job-{index:03}"), terminal_job(order, vec![artifact_id]));
            prune_terminal_state(&mut state);
            assert!(state.jobs.len() <= MAX_TERMINAL_JOBS);
            assert!(state.artifacts.len() <= MAX_CACHED_ARTIFACTS);
        }
        assert_eq!(state.jobs.len(), MAX_TERMINAL_JOBS);
        assert_eq!(state.artifacts.len(), MAX_TERMINAL_JOBS, "evicted jobs release their unreferenced artifacts");
        assert!(state.jobs.contains_key(&format!("job-{:03}", MAX_TERMINAL_JOBS + 24)));
        assert!(!state.jobs.contains_key("job-000"));
    }

    #[test]
    fn artifact_cache_is_bounded_but_active_jobs_keep_their_artifacts() {
        let mut state = State::default();
        state.artifacts.insert("artifact-live".into(), artifact(32));
        let active_order = state.next_job_order; state.next_job_order += 1;
        state.jobs.insert("job-live".into(), JobState { req_id: 1, terminal: false, order: active_order, events_credit: 0, bytes_credit: 0, artifact_ids: vec!["artifact-live".into()], next_event_seq: 0 });
        for index in 0..300u32 {
            let order = state.next_job_order; state.next_job_order += 1;
            let artifact_id = format!("artifact-{index:03}");
            state.artifacts.insert(artifact_id.clone(), artifact(1024));
            state.jobs.insert(format!("artifact-job-{index:03}"), terminal_job(order, vec![artifact_id]));
            prune_terminal_state(&mut state);
            assert!(state.artifacts.len() <= MAX_CACHED_ARTIFACTS, "artifact count stays bounded: {}", state.artifacts.len());
        }
        assert!(artifact_store(&state).1 <= MAX_CACHED_ARTIFACT_BYTES);
        assert!(state.jobs.contains_key("job-live"));
        assert!(state.artifacts.contains_key("artifact-live"), "active job artifacts are never evicted");
        assert!(state.jobs.len() <= MAX_TERMINAL_JOBS + 1);
        // An oversized terminal artifact is evicted from the oldest terminal job until the byte budget holds.
        let order = state.next_job_order; state.next_job_order += 1;
        state.artifacts.insert("big-1".into(), artifact(MAX_CACHED_ARTIFACT_BYTES + 1));
        state.jobs.insert("big-job-1".into(), terminal_job(order, vec!["big-1".into()]));
        prune_terminal_state(&mut state);
        assert!(!state.artifacts.contains_key("big-1"), "oversized terminal artifacts are evicted");
        assert!(state.artifacts.contains_key("artifact-live"));
        assert!(artifact_store(&state).1 <= MAX_CACHED_ARTIFACT_BYTES);
    }
}
