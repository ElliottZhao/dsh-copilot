//! Dedicated reconnaissance queue and single scheduler thread (Spec #55 / #60).
//!
//! `MediaCore::ensure` persists queued jobs and registers their in-memory payloads here. Exactly
//! one scheduler thread per worker/core leases the next queued job (priority, FIFO), marks it
//! running with `attempts <= max_attempts` (default 1, i.e. no automatic retries), executes it,
//! and only then considers the next job. User-facing `media_inspect` and admin analyze speech never
//! enter this queue and never consume the recon slot or its quota ledger.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::JoinHandle;
use std::time::Duration;

use dsh_copilot_contracts::core::{CancelSignal, TimeRange};
use dsh_copilot_contracts::media::MediaCallCtx;

use super::plan::ReconPlan;
use super::super::types::{AssetRow, StoredStream};
use super::super::{MediaCore, MediaError, MediaJobCapability, MediaResult};

/// Runtime payload for one durably queued reconnaissance job. It is intentionally not persisted:
/// a worker restart marks leftover queued/running rows failed (`MEDIA_WORKER_RESTART`) and never
/// silently replays analysis. The active signal is also registered in `core.recon_signals`.
pub(crate) struct QueuedReconJob {
    pub(super) capability: MediaJobCapability,
    pub(super) asset: AssetRow,
    pub(super) range: TimeRange,
    pub(super) streams: Vec<StoredStream>,
    pub(super) recon_plan: ReconPlan,
    pub(super) ctx: MediaCallCtx,
    pub(super) job_signal: CancelSignal,
    pub(super) origin: &'static str,
    pub(super) parent_request: Option<crate::protocol::ReqId>,
}

struct ReconSchedulerState {
    gate: Mutex<()>,
    wakeup: Condvar,
    stop: AtomicBool,
    pending: Mutex<HashMap<String, QueuedReconJob>>,
    signals: Arc<Mutex<HashMap<String, CancelSignal>>>,
}

pub(crate) struct ReconScheduler {
    state: Arc<ReconSchedulerState>,
    join: Mutex<Option<JoinHandle<()>>>,
}

impl ReconScheduler {
    pub(crate) fn start(core: &MediaCore) -> MediaResult<Arc<Self>> {
        let state = Arc::new(ReconSchedulerState {
            gate: Mutex::new(()),
            wakeup: Condvar::new(),
            stop: AtomicBool::new(false),
            pending: Mutex::new(HashMap::new()),
            signals: core.recon_signals.clone(),
        });
        let worker_core = core.recon_scheduler_core();
        let thread_state = state.clone();
        let join = std::thread::Builder::new()
            .name("dsh-media-recon-scheduler".into())
            .spawn(move || scheduler_loop(worker_core, thread_state))
            .map_err(|_| MediaError::new(dsh_copilot_contracts::error::DomainErrorCode::MediaInternalError, "reconnaissance scheduler could not start"))?;
        Ok(Arc::new(Self { state, join: Mutex::new(Some(join)) }))
    }

    /// Register the in-memory payload and wake the scheduler. The caller registers before the
    /// SQLite transaction commits, so a just-committed queued row always has a payload available.
    pub(super) fn enqueue(&self, job_id: String, payload: QueuedReconJob) {
        let _gate = self.state.gate.lock().unwrap_or_else(|error| error.into_inner());
        self.state.pending.lock().unwrap_or_else(|error| error.into_inner()).insert(job_id, payload);
        self.state.wakeup.notify_all();
    }

    pub(super) fn remove_pending(&self, job_id: &str) -> Option<QueuedReconJob> {
        self.state.pending.lock().ok().and_then(|mut pending| pending.remove(job_id))
    }

    pub(super) fn notify(&self) {
        let _gate = self.state.gate.lock().unwrap_or_else(|error| error.into_inner());
        self.state.wakeup.notify_all();
    }
}

impl Drop for ReconScheduler {
    fn drop(&mut self) {
        self.state.stop.store(true, Ordering::SeqCst);
        if let Ok(signals) = self.state.signals.lock() {
            for signal in signals.values() { signal.cancel(); }
        }
        {
            let _gate = self.state.gate.lock().unwrap_or_else(|error| error.into_inner());
            self.state.wakeup.notify_all();
        }
        let handle = self.join.lock().ok().and_then(|mut join| join.take());
        if let Some(handle) = handle { let _ = handle.join(); }
    }
}

fn scheduler_loop(core: MediaCore, state: Arc<ReconSchedulerState>) {
    loop {
        {
            let mut gate = match state.gate.lock() { Ok(gate) => gate, Err(_) => return };
            loop {
                if state.stop.load(Ordering::Acquire) { return; }
                let has_pending = state.pending.lock().map(|pending| !pending.is_empty()).unwrap_or(true);
                if has_pending { break; }
                gate = match state.wakeup.wait(gate) { Ok(gate) => gate, Err(_) => return };
            }
        }
        loop {
            if state.stop.load(Ordering::Acquire) { return; }
            let leased = match core.recon().lease_next_queued_job() {
                Ok(leased) => leased,
                Err(_) => { std::thread::sleep(Duration::from_millis(5)); break; }
            };
            let Some(job_id) = leased else {
                let has_pending = state.pending.lock().map(|pending| !pending.is_empty()).unwrap_or(false);
                if has_pending { std::thread::sleep(Duration::from_millis(1)); continue; }
                break;
            };
            let payload = state.pending.lock().ok().and_then(|mut pending| pending.remove(&job_id));
            let Some(payload) = payload else {
                let _ = core.mark_recon_job_failed_code(&job_id, "MEDIA_WORKER_RESTART");
                continue;
            };
            let capability = payload.capability.clone();
            let outcome = {
                let _parent = payload.parent_request.map(crate::infer_channel::enter_parent_request);
                std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    let recon = core.recon();
                    recon.execute_job(
                        &job_id, &payload.capability, &payload.asset, payload.range, &payload.streams,
                        &payload.recon_plan, &payload.ctx, &payload.job_signal, payload.origin,
                    )
                }))
            };
            match outcome {
                Ok(Ok(_)) => {}
                Ok(Err(error)) => { let _ = core.mark_recon_job_failed(&job_id, &error); }
                Err(_) => { let _ = core.mark_recon_job_failed_code(&job_id, "MEDIA_ANALYSIS_FAILED"); }
            }
            if let Ok(mut signals) = core.recon_signals.lock() { signals.remove(&job_id); }
            let _ = core.revoke_job_grant(&capability.grant_id);
        }
    }
}
