//! Worker ownership for the native memory core: one serialized writer thread, a bounded read pool, and lifecycle gating.
use crate::error::{self, closed, error};
use crate::migrations;
use crate::retrieval;
use crate::retrieval::vector::{self, EmbeddingSpace, VectorItem, VectorRow};
use crate::runtime::{CallRuntime, JobControl, OpenOptions, deadline_from_ctx};
use crate::safety::{bounded_text, contains_secret_like_text};
use crate::timeutil;
use chrono::{DateTime, Duration as ChronoDuration, Utc};
use dsh_copilot_contracts::background::{MemoryBackgroundJobKind, MemoryBackgroundRequest, MemoryBackgroundResult, MemoryBackgroundRunRequest, MemoryConsolidateResult, MemoryConsolidationInputRef, MemoryOutboxRequest, MemoryOutboxResult};
use dsh_copilot_contracts::memory_derived::{MemoryDerivedRequest, MemoryDerivedResult, MemoryReflectResult, MemoryReflectionCitation};
use dsh_copilot_contracts::memory_evaluation::{MemoryEvaluationRequest, MemoryEvaluationResult};
use dsh_copilot_contracts::memory_verification::{MemoryVerificationRequest, MemoryVerificationResult, VerificationRunInput, VerificationRunResult};
use dsh_copilot_contracts::ports::VerificationCommands;
use crate::verification::{PreparedVerification, VerificationOutcome};
use dsh_copilot_contracts::core::CallCtx;
use dsh_copilot_contracts::error::{DomainErrorCode, DomainErrorInfo};
use dsh_copilot_contracts::memory::{
    MemoryCaptureRequest, MemoryCaptureResult, MemoryGovernRequest, MemoryGovernResult, MemoryIndexReport, MemoryIngestRequest,
    MemoryBackgroundTombstoneReport,
    MemoryIngestResult, MemoryMaintainAction, MemoryMaintainRequest, MemoryMaintainResult,
    MemoryPolicyRequest, MemoryPolicyResult, MemoryRecallRequest, MemoryRecallResult, MemoryRecord,
    MemoryRememberRequest, MemoryRememberResult, MemorySensitivity, MemoryStatus, MemoryTransferRequest,
    MemoryTransferResult, WorldRecallPrediction,
};
use dsh_copilot_contracts::memory_world::{MemoryWorldRequest, MemoryWorldResult, WorldExperimentRunInput, WorldExperimentRunResult};
use dsh_copilot_contracts::memory_credit::{MemoryCreditRequest, MemoryCreditResult, RecallReceiptContext};
use dsh_copilot_contracts::memory_promotion::{MemoryPromotionRequest, MemoryPromotionResult};
use dsh_copilot_contracts::memory_decision::{MemoryDecisionModel, MemoryDecisionRequest, MemoryDecisionResult};
use dsh_copilot_contracts::portability::{MemoryTransferStreamRequest, MemoryTransferStreamResult};
use dsh_copilot_contracts::ports::{EmbedRequest, MemoryExtractionRequest, MemoryExtractionResult, MemoryModels, RerankRequest};
use fs2::FileExt;
use rusqlite::{Connection, OpenFlags};
use std::collections::{HashMap, HashSet};
use std::fs::{File, OpenOptions as FsOpenOptions};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::thread::{self, JoinHandle};
use std::time::Duration;

static OPEN_PATHS: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
fn open_paths() -> &'static Mutex<HashSet<String>> {
    OPEN_PATHS.get_or_init(|| Mutex::new(HashSet::new()))
}

fn registry_key(path: &Path) -> String {
    let raw = path.to_string_lossy().to_string();
    #[cfg(windows)]
    {
        raw.to_lowercase()
    }
    #[cfg(not(windows))]
    {
        raw
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Phase {
    Open,
    Closing,
    Closed,
}

struct Lifecycle {
    phase: Phase,
    in_flight: usize,
    closer: bool,
}
struct CancelState {
    active: HashMap<u32, Arc<AtomicBool>>,
    pre_cancelled: HashSet<u32>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum VectorPrepareMode {
    Sync,
    Rebuild,
}

pub(crate) enum WriteCommand {
    Ingest { request: MemoryIngestRequest, ctx: CallCtx, runtime: CallRuntime },
    Remember { request: MemoryRememberRequest, ctx: CallCtx, runtime: CallRuntime },
    Govern { request: MemoryGovernRequest, ctx: CallCtx, runtime: CallRuntime },
    Transfer { request: MemoryTransferRequest, ctx: CallCtx, runtime: CallRuntime },
    Maintain { request: MemoryMaintainRequest, ctx: CallCtx, runtime: CallRuntime },
    TransferStream { request: MemoryTransferStreamRequest, ctx: CallCtx, runtime: CallRuntime },
    Background { request: MemoryBackgroundRequest, ctx: CallCtx, runtime: CallRuntime },
    Outbox { request: MemoryOutboxRequest, ctx: CallCtx, runtime: CallRuntime },
    Policy { request: MemoryPolicyRequest, ctx: CallCtx, runtime: CallRuntime },
    Decision { request: MemoryDecisionRequest, ctx: CallCtx, runtime: CallRuntime },
    DecisionJudge {
        prepared: crate::decision::PreparedDecision,
        model_outcome: Result<dsh_copilot_contracts::memory_decision::DecisionModelResult, DomainErrorInfo>,
        ctx: CallCtx,
        runtime: CallRuntime,
    },
    Credit { request: MemoryCreditRequest, ctx: CallCtx, runtime: CallRuntime },
    Promotion { request: MemoryPromotionRequest, ctx: CallCtx, runtime: CallRuntime },
    RecallReceipt {
        context: RecallReceiptContext,
        items: Vec<MemoryRecord>,
        query: String,
        rendered_chars: u32,
        budget_chars: Option<u32>,
        world_predictions: Vec<WorldRecallPrediction>,
        ctx: CallCtx,
        runtime: CallRuntime,
    },
    Derived { request: MemoryDerivedRequest, ctx: CallCtx, runtime: CallRuntime },
    World { request: MemoryWorldRequest, ctx: CallCtx, runtime: CallRuntime },
    WorldInjectionMark { session_id: String, predictions: Vec<WorldRecallPrediction>, runtime: CallRuntime },
    WorldExperimentPrepare { id: String, input: WorldExperimentRunInput, ctx: CallCtx, runtime: CallRuntime },
    WorldExperimentRecord { prepared: crate::world::PreparedExperimentRun, outcome: VerificationOutcome, ctx: CallCtx, runtime: CallRuntime },
    BackgroundConsolidateCommit { input: crate::background_jobs::ConsolidateCommitInput, ctx: CallCtx, runtime: CallRuntime },
    BackgroundReflectCommit { input: crate::background_jobs::ReflectCommitInput, ctx: CallCtx, runtime: CallRuntime },
    Evaluation { request: MemoryEvaluationRequest, ctx: CallCtx, runtime: CallRuntime },
    EvaluationWithObservations { request: MemoryEvaluationRequest, observations: crate::evaluation::JobObservationOverrides, ctx: CallCtx, runtime: CallRuntime },
    Verification { request: MemoryVerificationRequest, ctx: CallCtx, runtime: CallRuntime },
    VerificationPrepare { input: VerificationRunInput, ctx: CallCtx, runtime: CallRuntime },
    VerificationRecord { prepared: PreparedVerification, outcome: VerificationOutcome, ctx: CallCtx, runtime: CallRuntime },
    VerificationReleaseLease { lease_id: String },
    SyncVectors { space: EmbeddingSpace, items: Vec<VectorItem>, generation: String, now: String },
    ReplaceVectors { space: EmbeddingSpace, items: Vec<VectorItem>, generation: String, now: String },
}

pub(crate) struct VectorWriteReply {
    pub written: usize,
    pub applied: bool,
}

pub(crate) enum WriteReply {
    Ingest(MemoryIngestResult),
    Remember(MemoryRememberResult),
    Govern(MemoryGovernResult),
    Transfer(MemoryTransferResult),
    Maintain(MemoryMaintainResult),
    TransferStream(MemoryTransferStreamResult),
    Background(MemoryBackgroundResult),
    Outbox(MemoryOutboxResult),
    Policy(MemoryPolicyResult),
    Decision(MemoryDecisionResult),
    Credit(MemoryCreditResult),
    Promotion(MemoryPromotionResult),
    Receipt(String),
    Derived(MemoryDerivedResult),
    World(MemoryWorldResult),
    Consolidate(MemoryConsolidateResult),
    Reflect(MemoryReflectResult),
    Evaluation(MemoryEvaluationResult),
    Verification(MemoryVerificationResult),
    VerificationPrepared(PreparedVerification),
    VerificationRun(VerificationRunResult),
    WorldInjectionMarked,
    WorldExperimentPrepared(crate::world::PreparedExperimentRun),
    WorldExperimentRan(WorldExperimentRunResult),
    LeaseReleased,
    Vectors(VectorWriteReply),
}

struct WriteJob {
    command: WriteCommand,
    control: JobControl,
    reply: tokio::sync::oneshot::Sender<Result<WriteReply, DomainErrorInfo>>,
}

pub(crate) struct VectorPreparation {
    pub active: Option<EmbeddingSpace>,
    pub items: Vec<VectorRow>,
}

pub(crate) enum ReadCommand {
    Recall {
        request: MemoryRecallRequest,
        ctx: CallCtx,
        runtime: CallRuntime,
        query_vector: Option<Vec<f64>>,
    },
    PrepareVectors {
        space: EmbeddingSpace,
        mode: VectorPrepareMode,
    },
    VerifyMaintenanceIndex,
    BackgroundTombstones { limit: Option<u32> },
    Derived { request: MemoryDerivedRequest, ctx: CallCtx, runtime: CallRuntime },
    RecallPause { requested: Option<Vec<dsh_copilot_contracts::core::ScopeRef>>, ctx: CallCtx, runtime: CallRuntime },
    /// Read-only decision/credit/evaluation/verification use cases run on reader connections
    /// without a write transaction, so long writes never block them.
    Decision { request: MemoryDecisionRequest, ctx: CallCtx, runtime: CallRuntime },
    DecisionPrepare { input: dsh_copilot_contracts::memory_decision::DecisionInput, ctx: CallCtx },
    DecisionModelGate { input: dsh_copilot_contracts::memory_decision::DecisionInput, ctx: CallCtx },
    Credit { request: MemoryCreditRequest, ctx: CallCtx, runtime: CallRuntime },
    Promotion { request: MemoryPromotionRequest, ctx: CallCtx, runtime: CallRuntime },
    Evaluation { request: MemoryEvaluationRequest, ctx: CallCtx, runtime: CallRuntime },
    Verification { request: MemoryVerificationRequest, ctx: CallCtx, runtime: CallRuntime },
    EvaluationModelPrepare { task_id: String, goal_spec_id: Option<String>, observations: Vec<dsh_copilot_contracts::memory_evaluation::CriterionObservation>, ctx: CallCtx },
    EvaluationEvalJobModels { kind: Option<String>, max_jobs: Option<u32>, now: String, ctx: CallCtx },
}

pub(crate) enum ReadReply {
    Recall(MemoryRecallResult),
    Prepared(VectorPreparation),
    Index(MemoryIndexReport),
    Tombstones(MemoryBackgroundTombstoneReport),
    Derived(MemoryDerivedResult),
    Paused(bool),
    Decision(MemoryDecisionResult),
    DecisionPrepared(crate::decision::PreparedDecision),
    DecisionGate(crate::decision::DecisionModelGate),
    Credit(MemoryCreditResult),
    Promotion(MemoryPromotionResult),
    Evaluation(MemoryEvaluationResult),
    Verification(MemoryVerificationResult),
    EvaluatorModel(Option<dsh_copilot_contracts::memory_evaluation::EvaluatorModelRequest>),
    EvalJobModelRequests(Vec<(String, dsh_copilot_contracts::memory_evaluation::EvaluatorModelRequest)>),
}

struct ReadJob {
    command: ReadCommand,
    control: JobControl,
    reply: tokio::sync::oneshot::Sender<Result<ReadReply, DomainErrorInfo>>,
}

struct InFlightGuard {
    core: Arc<Core>,
}
impl Drop for InFlightGuard {
    fn drop(&mut self) {
        let mut state = self.core.state.lock().expect("lifecycle mutex");
        state.in_flight = state.in_flight.saturating_sub(1);
        if state.in_flight == 0 {
            self.core.cv.notify_all();
        }
    }
}

struct CancelRegistration {
    core: Arc<Core>,
    token: Option<u32>,
}
impl Drop for CancelRegistration {
    fn drop(&mut self) {
        if let Some(token) = self.token {
            if let Ok(mut state) = self.core.cancel.lock() {
                state.active.remove(&token);
            }
        }
    }
}

struct Core {
    state: Mutex<Lifecycle>,
    cv: Condvar,
    cancel: Mutex<CancelState>,
    writer_tx: Mutex<Option<Sender<WriteJob>>>,
    reader_tx: Mutex<Option<Sender<ReadJob>>>,
    writer_handle: Mutex<Option<JoinHandle<()>>>,
    reader_handles: Mutex<Vec<JoinHandle<()>>>,
    lock_file: Mutex<Option<File>>,
    registry_key: String,
    schema_version: u32,
    sqlite_vec_version: Option<String>,
    write_counters: Arc<crate::maintenance::WriteCounters>,
}

impl Core {
    fn begin(self: &Arc<Self>) -> Result<InFlightGuard, DomainErrorInfo> {
        let mut state = self.state.lock().expect("lifecycle mutex");
        if state.phase != Phase::Open {
            return Err(closed());
        }
        state.in_flight += 1;
        Ok(InFlightGuard { core: self.clone() })
    }
    fn send_write(&self, job: WriteJob) -> Result<(), DomainErrorInfo> {
        let guard = self.writer_tx.lock().expect("writer sender mutex");
        let Some(tx) = guard.as_ref() else {
            return Err(closed());
        };
        tx.send(job).map_err(|_| {
            error(
                DomainErrorCode::Internal,
                "memory core worker is unavailable",
            )
        })
    }
    fn send_read(&self, job: ReadJob) -> Result<(), DomainErrorInfo> {
        let guard = self.reader_tx.lock().expect("reader sender mutex");
        let Some(tx) = guard.as_ref() else {
            return Err(closed());
        };
        tx.send(job).map_err(|_| {
            error(
                DomainErrorCode::Internal,
                "memory core worker is unavailable",
            )
        })
    }
    fn register_cancel(self: &Arc<Self>, token: Option<u32>) -> CancelRegistration {
        let flag = Arc::new(AtomicBool::new(false));
        if let Some(token) = token {
            let mut state = self.cancel.lock().expect("cancel mutex");
            if state.pre_cancelled.remove(&token) {
                flag.store(true, Ordering::Release);
            }
            state.active.insert(token, flag);
        }
        CancelRegistration {
            core: self.clone(),
            token,
        }
    }
    fn cancel_flag(&self, token: Option<u32>) -> Arc<AtomicBool> {
        match token {
            Some(token) => self
                .cancel
                .lock()
                .expect("cancel mutex")
                .active
                .get(&token)
                .cloned()
                .unwrap_or_else(|| Arc::new(AtomicBool::new(false))),
            None => Arc::new(AtomicBool::new(false)),
        }
    }
    fn close_blocking(self: &Arc<Self>) -> Result<(), DomainErrorInfo> {
        {
            let mut state = self.state.lock().expect("lifecycle mutex");
            if state.phase == Phase::Closed {
                return Ok(());
            }
            if state.closer {
                while state.phase != Phase::Closed {
                    state = self.cv.wait(state).expect("lifecycle condvar");
                }
                return Ok(());
            }
            state.closer = true;
            state.phase = Phase::Closing;
            while state.in_flight > 0 {
                state = self.cv.wait(state).expect("lifecycle condvar");
            }
        }
        self.shutdown_workers();
        {
            let mut state = self.state.lock().expect("lifecycle mutex");
            state.phase = Phase::Closed;
            state.closer = false;
            self.cv.notify_all();
        }
        Ok(())
    }
    fn shutdown_workers(&self) {
        self.writer_tx.lock().expect("writer sender mutex").take();
        if let Some(handle) = self
            .writer_handle
            .lock()
            .expect("writer handle mutex")
            .take()
        {
            let _ = handle.join();
        }
        self.reader_tx.lock().expect("reader sender mutex").take();
        let handles =
            std::mem::take(&mut *self.reader_handles.lock().expect("reader handles mutex"));
        for handle in handles {
            let _ = handle.join();
        }
        self.lock_file.lock().expect("lock file mutex").take();
        open_paths()
            .lock()
            .expect("open paths mutex")
            .remove(&self.registry_key);
    }
    fn open_blocking(path: PathBuf, options: OpenOptions) -> Result<Arc<Core>, DomainErrorInfo> {
        let (busy_timeout_ms, readers) = options.normalized();
        let sqlite_vec_path = options.sqlite_vec_path.clone();
        let absolute = std::path::absolute(&path)
            .map_err(|_| error::ledger_unavailable("memory ledger path is unavailable"))?;
        if let Some(parent) = absolute.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|_| error::ledger_unavailable("memory ledger directory is unavailable"))?;
        }
        let key = registry_key(&absolute);
        {
            let mut paths = open_paths().lock().expect("open paths mutex");
            if !paths.insert(key.clone()) {
                return Err(error::busy());
            }
        }
        match Self::open_inner(
            &absolute,
            key.clone(),
            busy_timeout_ms,
            readers,
            sqlite_vec_path,
        ) {
            Ok(core) => Ok(Arc::new(core)),
            Err(failure) => {
                open_paths().lock().expect("open paths mutex").remove(&key);
                Err(failure)
            }
        }
    }
    fn open_inner(
        absolute: &Path,
        key: String,
        busy_timeout_ms: u64,
        readers: usize,
        sqlite_vec_path: Option<String>,
    ) -> Result<Core, DomainErrorInfo> {
        let file_name = absolute
            .file_name()
            .ok_or_else(|| error::ledger_unavailable("memory ledger path is unavailable"))?;
        let lock_path = absolute.with_file_name(format!("{}.lock", file_name.to_string_lossy()));
        let lock_file = FsOpenOptions::new()
            .create(true)
            .read(true)
            .write(true)
            .open(&lock_path)
            .map_err(|_| error::ledger_unavailable("memory ledger lock is unavailable"))?;
        match lock_file.try_lock_exclusive() {
            Ok(()) => {}
            Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => return Err(error::busy()),
            Err(_) => {
                return Err(error::ledger_unavailable(
                    "memory ledger lock is unavailable",
                ));
            }
        }
        let flags = OpenFlags::SQLITE_OPEN_READ_WRITE
            | OpenFlags::SQLITE_OPEN_CREATE
            | OpenFlags::SQLITE_OPEN_NO_MUTEX;
        let mut conn = Connection::open_with_flags(absolute, flags).map_err(|err| {
            error::sqlite_failure(
                &err,
                DomainErrorCode::MemoryLedgerUnavailable,
                "memory ledger open failed",
            )
        })?;
        conn.busy_timeout(Duration::from_millis(busy_timeout_ms))
            .map_err(|err| {
                error::sqlite_failure(
                    &err,
                    DomainErrorCode::MemoryLedgerUnavailable,
                    "memory ledger open failed",
                )
            })?;
        let mode: String = conn
            .query_row("PRAGMA journal_mode = WAL", [], |row| row.get(0))
            .map_err(|err| {
                error::sqlite_failure(
                    &err,
                    DomainErrorCode::MemoryLedgerUnavailable,
                    "memory ledger open failed",
                )
            })?;
        if !mode.eq_ignore_ascii_case("wal") {
            return Err(error::ledger_unavailable(
                "memory ledger requires write-ahead logging",
            ));
        }
        let pragmas = format!(
            "PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = {busy_timeout_ms}; PRAGMA secure_delete = ON; PRAGMA wal_autocheckpoint = 512;"
        );
        conn.execute_batch(&pragmas).map_err(|err| {
            error::sqlite_failure(
                &err,
                DomainErrorCode::MemoryLedgerUnavailable,
                "memory ledger open failed",
            )
        })?;
        let secure: i64 = conn
            .query_row("PRAGMA secure_delete", [], |row| row.get(0))
            .map_err(|err| {
                error::sqlite_failure(
                    &err,
                    DomainErrorCode::MemoryLedgerUnavailable,
                    "memory ledger open failed",
                )
            })?;
        if secure != 1 {
            return Err(error::ledger_unavailable(
                "memory ledger secure delete is unavailable",
            ));
        }
        migrations::migrate(&mut conn)?;
        let version = migrations::schema_version(&conn)?;
        retrieval::initialize_derived(&conn)
            .map_err(|_| error::migration_failed("memory retrieval index initialization failed"))?;
        let sqlite_vec_version = match sqlite_vec_path.as_deref() {
            Some(path) => Some(vector::load_extension_into(&conn, path, vector::PINNED_SQLITE_VEC_VERSION).map_err(|reason| error::ledger_unavailable(&format!("sqlite-vec extension is unavailable: {reason}")))?),
            None => None,
        };
        crate::store::ensure_aux_schema(&conn)?;
        // Commit notifications come from SQLite itself, so the counters describe real commits on the
        // single writer connection rather than guesses made by individual use cases.
        let write_counters = Arc::new(crate::maintenance::WriteCounters::default());
        {
            let commit_counters = write_counters.clone();
            conn.commit_hook(Some(move || {
                commit_counters.note_commit();
                false
            }))
            .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger commit tracking failed"))?;
        }
        {
            let rollback_counters = write_counters.clone();
            conn.rollback_hook(Some(move || {
                rollback_counters.note_rollback();
            }))
            .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger rollback tracking failed"))?;
        }
        {
            let row_counters = write_counters.clone();
            conn.update_hook(Some(move |_action: rusqlite::hooks::Action, _database: &str, _table: &str, _rowid: i64| {
                row_counters.note_row_change();
            }))
            .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger update tracking failed"))?;
        }
        let mut reader_connections = Vec::with_capacity(readers);
        for _ in 0..readers {
            let reader = Connection::open_with_flags(
                absolute,
                OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
            )
            .map_err(|err| {
                error::sqlite_failure(
                    &err,
                    DomainErrorCode::MemoryLedgerUnavailable,
                    "memory ledger read connection failed",
                )
            })?;
            reader
                .busy_timeout(Duration::from_millis(busy_timeout_ms))
                .map_err(|err| {
                    error::sqlite_failure(
                        &err,
                        DomainErrorCode::MemoryLedgerUnavailable,
                        "memory ledger read connection failed",
                    )
                })?;
            reader
                .execute_batch("PRAGMA query_only = ON; PRAGMA foreign_keys = ON;")
                .map_err(|err| {
                    error::sqlite_failure(
                        &err,
                        DomainErrorCode::MemoryLedgerUnavailable,
                        "memory ledger read connection failed",
                    )
                })?;
            if let Some(path) = sqlite_vec_path.as_deref() {
                vector::load_extension_into(&reader, path, vector::PINNED_SQLITE_VEC_VERSION)
                    .map_err(|reason| error::ledger_unavailable(&format!("sqlite-vec extension is unavailable on a reader connection: {reason}")))?;
            }
            reader_connections.push(reader);
        }
        let (writer_tx, writer_rx) = mpsc::channel::<WriteJob>();
        let writer_counters = write_counters.clone();
        let writer_handle = thread::Builder::new()
            .name("dsh-memory-writer".to_string())
            .spawn(move || writer_loop(conn, writer_rx, writer_counters))
            .map_err(|_| {
                error(
                    DomainErrorCode::Internal,
                    "memory core worker failed to start",
                )
            })?;
        let (reader_tx, reader_rx) = mpsc::channel::<ReadJob>();
        let shared_rx = Arc::new(Mutex::new(reader_rx));
        let mut reader_handles = Vec::with_capacity(reader_connections.len());
        for reader in reader_connections {
            let rx = shared_rx.clone();
            let handle = thread::Builder::new()
                .name("dsh-memory-reader".to_string())
                .spawn(move || reader_loop(reader, rx))
                .map_err(|_| {
                    error(
                        DomainErrorCode::Internal,
                        "memory core reader failed to start",
                    )
                })?;
            reader_handles.push(handle);
        }
        Ok(Core {
            state: Mutex::new(Lifecycle {
                phase: Phase::Open,
                in_flight: 0,
                closer: false,
            }),
            cv: Condvar::new(),
            cancel: Mutex::new(CancelState {
                active: HashMap::new(),
                pre_cancelled: HashSet::new(),
            }),
            writer_tx: Mutex::new(Some(writer_tx)),
            reader_tx: Mutex::new(Some(reader_tx)),
            writer_handle: Mutex::new(Some(writer_handle)),
            reader_handles: Mutex::new(reader_handles),
            lock_file: Mutex::new(Some(lock_file)),
            registry_key: key,
            schema_version: version,
            sqlite_vec_version,
            write_counters,
        })
    }
}

impl Drop for Core {
    fn drop(&mut self) {
        self.shutdown_workers();
    }
}

fn sync_after_mutation(conn: &Connection) -> Result<(), DomainErrorInfo> {
    retrieval::prune_orphans(conn)?;
    retrieval::fts::sync_fts_if_needed(conn).map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory retrieval index unavailable"))?;
    retrieval::graph::sync_graph_if_needed(conn).map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory retrieval index unavailable"))?;
    Ok(())
}

fn writer_loop(mut conn: Connection, rx: Receiver<WriteJob>, write_counters: Arc<crate::maintenance::WriteCounters>) {
    while let Ok(job) = rx.recv() {
        let WriteJob { command, control, reply } = job;
        let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| -> Result<WriteReply, DomainErrorInfo> {
            control.checkpoint()?;
            match command {
                WriteCommand::Ingest { request, ctx, runtime } => {
                    crate::ingest::execute_ingest(&mut conn, request, &ctx, runtime, &control).map(WriteReply::Ingest)
                }
                WriteCommand::Remember { request, ctx, runtime } => {
                    crate::governance::execute_remember(&mut conn, request, &ctx, runtime, &control).map(WriteReply::Remember)
                }
                WriteCommand::Govern { request, ctx, runtime } => {
                    let value = crate::governance::transitions::execute_govern(&mut conn, request, &ctx, runtime, &control)?;
                    sync_after_mutation(&conn)?;
                    Ok(WriteReply::Govern(value))
                }
                WriteCommand::Transfer { request, ctx, runtime } => {
                    let value = crate::transfer::execute_transfer(&mut conn, request, &ctx, runtime, &control)?;
                    sync_after_mutation(&conn)?;
                    Ok(WriteReply::Transfer(value))
                }
                WriteCommand::Maintain { request, ctx, runtime } => {
                    let action = request.action;
                    let sqlite_vec_available = crate::maintenance::sqlite_vec_loaded_on(&conn);
                    let value = crate::maintenance::execute_maintain(&mut conn, request, &ctx, runtime, &control, &write_counters, sqlite_vec_available)?;
                    if action != MemoryMaintainAction::VerifyIndex { sync_after_mutation(&conn)?; }
                    Ok(WriteReply::Maintain(value))
                }
                WriteCommand::TransferStream { request, ctx, runtime } => {
                    let value = crate::transfer_stream::execute_transfer_stream(&mut conn, request, &ctx, runtime, &control)?;
                    sync_after_mutation(&conn)?;
                    Ok(WriteReply::TransferStream(value))
                }
                WriteCommand::Background { request, ctx, runtime } => crate::background::execute_background(&mut conn, request, &ctx, runtime, &control).map(WriteReply::Background),
                WriteCommand::Outbox { request, ctx, runtime } => crate::background::execute_outbox(&mut conn, request, &ctx, runtime, &control).map(WriteReply::Outbox),
                WriteCommand::Policy { request, ctx, runtime } => crate::policy::execute_policy(&mut conn, request, &ctx, runtime, &control).map(WriteReply::Policy),
                WriteCommand::Decision { request, ctx, runtime } => crate::decision::execute_decision(&mut conn, request, &ctx, runtime, &control).map(WriteReply::Decision),
                WriteCommand::DecisionJudge { prepared, model_outcome, ctx, runtime } => crate::decision::execute_judge_with_model_result(&mut conn, prepared, model_outcome, &ctx, runtime, &control).map(WriteReply::Decision),
                WriteCommand::Credit { request, ctx, runtime } => crate::credit::execute_credit(&mut conn, request, &ctx, runtime, &control).map(WriteReply::Credit),
                WriteCommand::Promotion { request, ctx, runtime } => crate::promotion::execute_promotion(&mut conn, request, &ctx, runtime, &control).map(WriteReply::Promotion),
                WriteCommand::RecallReceipt { context, items, query, rendered_chars, budget_chars, world_predictions, ctx, runtime } => {
                    let injected_at = timeutil::format_iso(runtime.clock_now()?);
                    // Receipt row + world-injection dedupe marks commit or roll back together: a
                    // failed second write can never leave a receipt whose injections are unmarked.
                    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
                        .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "recall receipt write failed"))?;
                    let receipt = crate::credit::record_recall_receipt_from_items(&tx, &context, &items, &world_predictions, &query, rendered_chars, budget_chars, &ctx, runtime, &control)?;
                    if let Some(session_id) = receipt.session_id.as_deref() {
                        crate::world::mark_predictions_injected(&tx, session_id, &world_predictions, &injected_at)?;
                    }
                    control.checkpoint()?;
                    tx.commit().map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "recall receipt write failed"))?;
                    Ok(WriteReply::Receipt(receipt.recall_event_id))
                }
                WriteCommand::Derived { request, ctx, runtime } => crate::derived::execute_derived(&mut conn, request, &ctx, &runtime, &control).map(WriteReply::Derived),
                WriteCommand::World { request, ctx, runtime } => {
                    let value = crate::world::execute_world(&mut conn, request, &ctx, runtime)?;
                    sync_after_mutation(&conn)?;
                    Ok(WriteReply::World(value))
                }
                WriteCommand::WorldInjectionMark { session_id, predictions, runtime } => {
                    let injected_at = timeutil::format_iso(runtime.clock_now()?);
                    crate::world::mark_predictions_injected(&conn, &session_id, &predictions, &injected_at)?;
                    Ok(WriteReply::WorldInjectionMarked)
                }
                WriteCommand::WorldExperimentPrepare { id, input, ctx, runtime } => {
                    let now = timeutil::format_iso(runtime.clock_now()?);
                    crate::world::prepare_experiment_run(&mut conn, &id, &input, &ctx, runtime, &now).map(WriteReply::WorldExperimentPrepared)
                }
                WriteCommand::WorldExperimentRecord { prepared, outcome, ctx, runtime } => {
                    let now = timeutil::format_iso(runtime.clock_now()?);
                    crate::world::record_experiment_run(&mut conn, prepared, outcome, &ctx, runtime, &now).map(WriteReply::WorldExperimentRan)
                }
                WriteCommand::BackgroundConsolidateCommit { input, ctx, runtime } => {
                    crate::background_jobs::commit_consolidate(&mut conn, input, &ctx, &runtime, &control).map(WriteReply::Consolidate)
                }
                WriteCommand::BackgroundReflectCommit { input, ctx, runtime } => {
                    crate::background_jobs::commit_reflect(&mut conn, input, &ctx, &runtime, &control).map(WriteReply::Reflect)
                }
                WriteCommand::Evaluation { request, ctx, runtime } => {
                    crate::evaluation::execute_evaluation(&mut conn, request, &ctx, runtime).map(WriteReply::Evaluation)
                }
                WriteCommand::EvaluationWithObservations { request, observations, ctx, runtime } => {
                    crate::evaluation::execute_evaluation_with_observations(&mut conn, request, &ctx, runtime, observations).map(WriteReply::Evaluation)
                }
                WriteCommand::Verification { request, ctx, runtime } => {
                    crate::verification::execute_verification(&mut conn, request, &ctx, runtime).map(WriteReply::Verification)
                }
                WriteCommand::VerificationPrepare { input, ctx, runtime } => {
                    let now = timeutil::format_iso(runtime.clock_now()?);
                    let mut ids = runtime.ids();
                    crate::verification::execute_verification_prepare(&mut conn, input, &ctx, &now, &mut ids).map(WriteReply::VerificationPrepared)
                }
                WriteCommand::VerificationRecord { prepared, outcome, ctx, runtime } => {
                    let now = timeutil::format_iso(runtime.clock_now()?);
                    let mut ids = runtime.ids();
                    let lease_id = prepared.lease_id.clone();
                    let recorded = crate::verification::execute_verification_record(&mut conn, prepared, outcome, &now, &mut ids, &ctx);
                    if recorded.is_err() {
                        // The lease release lives inside the record transaction, so a failed record rolls it back.
                        // Release the lease on the now-rolled-back connection, otherwise the failed template stays busy.
                        let _ = crate::verification::release_lease(&conn, &lease_id);
                    }
                    recorded.map(WriteReply::VerificationRun)
                }
                WriteCommand::VerificationReleaseLease { lease_id } => {
                    crate::verification::release_lease(&conn, &lease_id).map(|_| WriteReply::LeaseReleased)
                }
                WriteCommand::SyncVectors { space, items, generation, now } => {
                    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate).map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "vector index write failed"))?;
                    control.checkpoint()?;
                    let active = vector::active_space(&tx).map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "vector index is unavailable"))?;
                    if let Some((current, _, _)) = &active { if current != &space { tx.rollback().ok(); return Ok(WriteReply::Vectors(VectorWriteReply { written: 0, applied: false })); } }
                    if active.is_none() { vector::activate_space(&tx, &space, &generation, &now)?; }
                    let written = vector::write_vectors(&tx, &space, &items, &generation, &now)?;
                    control.checkpoint()?;
                    tx.commit().map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "vector index write failed"))?;
                    Ok(WriteReply::Vectors(VectorWriteReply { written, applied: true }))
                }
                WriteCommand::ReplaceVectors { space, items, generation, now } => {
                    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate).map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "vector index write failed"))?;
                    control.checkpoint()?;
                    let active = vector::active_space(&tx).map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "vector index is unavailable"))?;
                    if active.as_ref().is_some_and(|(current, _, _)| current != &space) { vector::mark_all_stale(&tx, &now).map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "vector index write failed"))?; }
                    vector::activate_space(&tx, &space, &generation, &now)?;
                    let written = vector::replace_space_vectors(&tx, &space, &items, &generation, &now)?;
                    control.checkpoint()?;
                    tx.commit().map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerWriteFailed, "vector index write failed"))?;
                    Ok(WriteReply::Vectors(VectorWriteReply { written, applied: true }))
                }
            }
        }));
        let result = outcome.unwrap_or_else(|_| Err(error(DomainErrorCode::Internal, "memory core operation failed")));
        if let Err(err) = &result {
            if matches!(err.code, DomainErrorCode::MemoryLedgerWriteFailed) {
                write_counters.record_failure();
            }
        }
        let _ = reply.send(result);
    }
}

fn reader_loop(conn: Connection, rx: Arc<Mutex<Receiver<ReadJob>>>) {
    loop {
        let job = {
            let guard = match rx.lock() {
                Ok(guard) => guard,
                Err(_) => break,
            };
            guard.recv()
        };
        let Ok(job) = job else {
            break;
        };
        let ReadJob {
            command,
            control,
            reply,
        } = job;
        let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(
            || -> Result<ReadReply, DomainErrorInfo> {
                control.checkpoint()?;
                match command {
                    ReadCommand::Recall {
                        request,
                        ctx,
                        runtime,
                        query_vector,
                    } => crate::recall::execute_recall(
                        &conn,
                        request,
                        &ctx,
                        &runtime,
                        &control,
                        query_vector,
                    )
                    .map(ReadReply::Recall),
                    ReadCommand::PrepareVectors { space, mode } => {
                        let active = vector::active_space(&conn)
                            .map_err(|err| {
                                error::sqlite_failure(
                                    &err,
                                    DomainErrorCode::MemoryLedgerUnavailable,
                                    "vector index is unavailable",
                                )
                            })?
                            .map(|(space, _, _)| space);
                        let items = match mode {
                            VectorPrepareMode::Sync => vector::pending_rows(&conn, &space),
                            VectorPrepareMode::Rebuild => vector::all_embeddable_rows(&conn),
                        }
                        .map_err(|err| {
                            error::sqlite_failure(
                                &err,
                                DomainErrorCode::MemoryLedgerUnavailable,
                                "vector index is unavailable",
                            )
                        })?;
                        Ok(ReadReply::Prepared(VectorPreparation { active, items }))
                    }
                    ReadCommand::VerifyMaintenanceIndex => crate::maintenance::verify_index(&conn, &control).map(ReadReply::Index),
                    ReadCommand::BackgroundTombstones { limit } => crate::background_jobs::read_background_tombstones(&conn, limit).map(ReadReply::Tombstones),
                    ReadCommand::Derived { request, ctx, runtime } => crate::derived::execute_derived_read(&conn, request, &ctx, &runtime, &control).map(ReadReply::Derived),
                    ReadCommand::RecallPause { requested, ctx, runtime } => crate::recall::is_recall_paused(&conn, requested.as_deref(), &ctx.actor, &runtime).map(ReadReply::Paused),
                    ReadCommand::Decision { request, ctx, runtime } => crate::decision::execute_decision_read(&conn, request, &ctx, runtime, &control).map(ReadReply::Decision),
                    ReadCommand::DecisionPrepare { input, ctx } => crate::decision::prepare_decision_input(&conn, &input, &ctx).map(ReadReply::DecisionPrepared),
                    ReadCommand::DecisionModelGate { input, ctx } => crate::decision::decision_model_gate(&conn, &input, &ctx).map(ReadReply::DecisionGate),
                    ReadCommand::Credit { request, ctx, runtime } => crate::credit::execute_credit_read(&conn, request, &ctx, runtime, &control).map(ReadReply::Credit),
                    ReadCommand::Promotion { request, ctx, runtime } => crate::promotion::execute_promotion_read(&conn, request, &ctx, runtime, &control).map(ReadReply::Promotion),
                    ReadCommand::Evaluation { request, ctx, runtime } => crate::evaluation::execute_evaluation_read(&conn, request, &ctx, runtime).map(ReadReply::Evaluation),
                    ReadCommand::Verification { request, ctx, runtime } => crate::verification::execute_verification_read(&conn, request, &ctx, runtime).map(ReadReply::Verification),
                    ReadCommand::EvaluationModelPrepare { task_id, goal_spec_id, observations, ctx } => crate::evaluation::prepare_evaluator_model_request(&conn, &task_id, goal_spec_id.as_deref(), observations, &ctx).map(ReadReply::EvaluatorModel),
                    ReadCommand::EvaluationEvalJobModels { kind, max_jobs, now, ctx } => crate::evaluation::jobs::pending_job_model_requests(&conn, kind.as_deref(), max_jobs, &ctx, &now).map(ReadReply::EvalJobModelRequests),
                }
            },
        ));
        let result = outcome.unwrap_or_else(|_| {
            Err(error(
                DomainErrorCode::Internal,
                "memory core operation failed",
            ))
        });
        let _ = reply.send(result);
    }
}

fn validate_ctx(ctx: &CallCtx) -> Result<(), DomainErrorInfo> {
    if ctx.actor.principal.id.trim().is_empty() {
        return Err(error(
            DomainErrorCode::Unauthenticated,
            "actor principal is required",
        ));
    }
    if ctx.request_id.trim().is_empty() || ctx.request_id.len() > 256 {
        return Err(error(
            DomainErrorCode::InvalidInput,
            "requestId must be a non-empty bounded string",
        ));
    }
    for scope in &ctx.actor.scopes {
        if scope.id.trim().is_empty() || scope.id.len() > 512 {
            return Err(error::invalid(
                "actor scope id must be a non-empty bounded string",
            ));
        }
    }
    Ok(())
}

fn cancelled_error() -> DomainErrorInfo {
    error::non_retryable(error(
        DomainErrorCode::Cancelled,
        "memory operation was cancelled",
    ))
}
fn deadline_error() -> DomainErrorInfo {
    error(
        DomainErrorCode::DeadlineExceeded,
        "memory operation deadline exceeded",
    )
}

fn earlier(a: Option<DateTime<Utc>>, b: Option<DateTime<Utc>>) -> Option<DateTime<Utc>> {
    match (a, b) {
        (Some(a), Some(b)) => Some(a.min(b)),
        (Some(a), None) => Some(a),
        (None, Some(b)) => Some(b),
        (None, None) => None,
    }
}

enum Await<T> {
    Done(T),
    Cancelled,
    TimedOut,
}

async fn wait_with_budget<T>(
    future: impl Future<Output = T>,
    cancel: Arc<AtomicBool>,
    deadline: DateTime<Utc>,
) -> Await<T> {
    tokio::pin!(future);
    let wait_cancel = async {
        loop {
            if cancel.load(Ordering::Acquire) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    };
    let wait_deadline = async {
        let millis = (deadline - Utc::now()).num_milliseconds();
        if millis > 0 {
            tokio::time::sleep(Duration::from_millis(millis as u64)).await;
        }
    };
    tokio::select! {
        result = &mut future => Await::Done(result),
        _ = wait_cancel => Await::Cancelled,
        _ = wait_deadline => Await::TimedOut,
    }
}

enum ModelFailure {
    Cancelled,
    Deadline,
    Degrade(&'static str),
}

async fn await_model<T>(
    future: impl Future<Output = Result<T, DomainErrorInfo>>,
    cancel: Arc<AtomicBool>,
    deadline: DateTime<Utc>,
    hard_deadline: Option<DateTime<Utc>>,
) -> Result<T, ModelFailure> {
    if cancel.load(Ordering::Acquire) {
        return Err(ModelFailure::Cancelled);
    }
    let effective = earlier(Some(deadline), hard_deadline).unwrap_or(deadline);
    match wait_with_budget(future, cancel, effective).await {
        Await::Done(Ok(value)) => Ok(value),
        Await::Done(Err(_)) => Err(ModelFailure::Degrade("host-model-failed")),
        Await::Cancelled => Err(ModelFailure::Cancelled),
        Await::TimedOut => {
            if hard_deadline.is_some_and(|hard| Utc::now() >= hard) {
                Err(ModelFailure::Deadline)
            } else {
                Err(ModelFailure::Degrade("model-timeout"))
            }
        }
    }
}

enum BackgroundJobOutcome {
    Consolidated(MemoryConsolidateResult),
    Reflected(MemoryReflectResult),
}

fn engine_read_failure(err: DomainErrorInfo) -> Result<(), DomainErrorInfo> {
    if matches!(
        err.code,
        DomainErrorCode::Cancelled | DomainErrorCode::DeadlineExceeded
    ) {
        Err(err)
    } else {
        Ok(())
    }
}

/// Validate the original recall budget before a warm/rerank read overrides it.
fn original_recall_budget(request: &MemoryRecallRequest) -> Result<(u32, u32), DomainErrorInfo> {
    let limit = match request.limit {
        Some(value) if (1..=20).contains(&value) => value,
        Some(_) => return Err(error::invalid("limit must be an integer from 1 to 20")),
        None => 5,
    };
    let max_chars = request.max_chars.unwrap_or(2400);
    if max_chars < 20 {
        return Err(error(
            DomainErrorCode::BudgetExceeded,
            "recall budget is too small for any result",
        ));
    }
    if max_chars > 100_000 {
        return Err(error::invalid("maxChars is too large"));
    }
    Ok((limit, max_chars))
}

fn merge_degraded(base: Vec<String>, extra: &[String]) -> Vec<String> {
    let mut normal: Vec<String> = Vec::new();
    let mut tail: Vec<String> = Vec::new();
    for item in base {
        if item == "budget-exhausted" || item == "deep-unavailable" {
            if !tail.contains(&item) {
                tail.push(item);
            }
        } else if !normal.contains(&item) {
            normal.push(item);
        }
    }
    for item in extra {
        if !normal.contains(item) {
            normal.push(item.clone());
        }
    }
    normal.extend(tail);
    normal
}

pub struct MemoryEngine {
    core: Arc<Core>,
}

impl MemoryEngine {
    pub async fn open(
        path: impl AsRef<Path>,
        options: OpenOptions,
    ) -> Result<Self, DomainErrorInfo> {
        let path = path.as_ref().to_path_buf();
        let core = tokio::task::spawn_blocking(move || {
            std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                Core::open_blocking(path, options)
            }))
            .unwrap_or_else(|_| Err(error(DomainErrorCode::Internal, "memory core open failed")))
        })
        .await
        .map_err(|_| error(DomainErrorCode::Internal, "memory core open failed"))??;
        Ok(Self { core })
    }
    pub fn schema_version(&self) -> u32 {
        self.core.schema_version
    }
    pub fn is_open(&self) -> bool {
        self.core.state.lock().expect("lifecycle mutex").phase == Phase::Open
    }
    pub fn sqlite_vec_version(&self) -> Option<&str> {
        self.core.sqlite_vec_version.as_deref()
    }
    pub fn cancel(&self, token: u32) {
        let mut state = self.core.cancel.lock().expect("cancel mutex");
        if let Some(flag) = state.active.get(&token) {
            flag.store(true, Ordering::Release);
        } else {
            state.pre_cancelled.insert(token);
        }
    }
    pub async fn close(&self) -> Result<(), DomainErrorInfo> {
        let core = self.core.clone();
        tokio::task::spawn_blocking(move || {
            std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| core.close_blocking()))
                .unwrap_or_else(|_| {
                    Err(error(DomainErrorCode::Internal, "memory core close failed"))
                })
        })
        .await
        .map_err(|_| error(DomainErrorCode::Internal, "memory core close failed"))?
    }
    async fn submit_read(
        &self,
        command: ReadCommand,
        control: JobControl,
    ) -> Result<ReadReply, DomainErrorInfo> {
        let (reply_tx, reply_rx) = tokio::sync::oneshot::channel();
        self.core.send_read(ReadJob {
            command,
            control,
            reply: reply_tx,
        })?;
        reply_rx.await.map_err(|_| {
            error(
                DomainErrorCode::Internal,
                "memory core worker is unavailable",
            )
        })?
    }
    async fn submit_write(
        &self,
        command: WriteCommand,
        control: JobControl,
    ) -> Result<WriteReply, DomainErrorInfo> {
        let (reply_tx, reply_rx) = tokio::sync::oneshot::channel();
        self.core.send_write(WriteJob {
            command,
            control,
            reply: reply_tx,
        })?;
        reply_rx.await.map_err(|_| {
            error(
                DomainErrorCode::Internal,
                "memory core worker is unavailable",
            )
        })?
    }
    pub async fn ingest(
        &self,
        request: MemoryIngestRequest,
        ctx: CallCtx,
        runtime: CallRuntime,
    ) -> Result<MemoryIngestResult, DomainErrorInfo> {
        self.ingest_with_token(request, ctx, runtime, None).await
    }
    pub async fn ingest_with_token(
        &self,
        request: MemoryIngestRequest,
        ctx: CallCtx,
        runtime: CallRuntime,
        token: Option<u32>,
    ) -> Result<MemoryIngestResult, DomainErrorInfo> {
        validate_ctx(&ctx)?;
        let deadline_at = deadline_from_ctx(&ctx)?;
        let guard = self.core.begin()?;
        let registration = self.core.register_cancel(token);
        let cancel = self.core.cancel_flag(token);
        let reply = self
            .submit_write(
                WriteCommand::Ingest {
                    request,
                    ctx,
                    runtime,
                },
                JobControl {
                    cancel,
                    deadline_at,
                },
            )
            .await?;
        let result = match reply {
            WriteReply::Ingest(value) => value,
            _ => {
                return Err(error(
                    DomainErrorCode::Internal,
                    "memory core worker returned an unexpected reply",
                ));
            }
        };
        drop(registration);
        drop(guard);
        Ok(result)
    }
    pub async fn remember(
        &self,
        request: MemoryRememberRequest,
        ctx: CallCtx,
        runtime: CallRuntime,
    ) -> Result<MemoryRememberResult, DomainErrorInfo> {
        self.remember_with_token(request, ctx, runtime, None).await
    }
    pub async fn remember_with_token(
        &self,
        request: MemoryRememberRequest,
        ctx: CallCtx,
        runtime: CallRuntime,
        token: Option<u32>,
    ) -> Result<MemoryRememberResult, DomainErrorInfo> {
        validate_ctx(&ctx)?;
        let deadline_at = deadline_from_ctx(&ctx)?;
        let guard = self.core.begin()?;
        let registration = self.core.register_cancel(token);
        let cancel = self.core.cancel_flag(token);
        let reply = self
            .submit_write(
                WriteCommand::Remember {
                    request,
                    ctx,
                    runtime,
                },
                JobControl {
                    cancel,
                    deadline_at,
                },
            )
            .await?;
        let result = match reply {
            WriteReply::Remember(value) => value,
            _ => {
                return Err(error(
                    DomainErrorCode::Internal,
                    "memory core worker returned an unexpected reply",
                ));
            }
        };
        drop(registration);
        drop(guard);
        Ok(result)
    }

    pub async fn govern(&self, request: MemoryGovernRequest, ctx: CallCtx, runtime: CallRuntime) -> Result<MemoryGovernResult, DomainErrorInfo> {
        self.govern_with_token(request, ctx, runtime, None).await
    }

    pub async fn govern_with_token(&self, request: MemoryGovernRequest, ctx: CallCtx, runtime: CallRuntime, token: Option<u32>) -> Result<MemoryGovernResult, DomainErrorInfo> {
        validate_ctx(&ctx)?;
        let deadline_at = deadline_from_ctx(&ctx)?;
        let guard = self.core.begin()?;
        let registration = self.core.register_cancel(token);
        let cancel = self.core.cancel_flag(token);
        let (reply_tx, reply_rx) = tokio::sync::oneshot::channel();
        self.core.send_write(WriteJob {
            command: WriteCommand::Govern { request, ctx, runtime },
            control: JobControl { cancel, deadline_at },
            reply: reply_tx,
        })?;
        let reply = reply_rx.await.map_err(|_| error(DomainErrorCode::Internal, "memory core worker is unavailable"))?;
        let result = match reply? {
            WriteReply::Govern(value) => value,
            _ => return Err(error(DomainErrorCode::Internal, "memory core worker returned an unexpected reply")),
        };
        drop(registration);
        drop(guard);
        Ok(result)
    }

    pub async fn policy(&self, request: MemoryPolicyRequest, ctx: CallCtx, runtime: CallRuntime) -> Result<MemoryPolicyResult, DomainErrorInfo> {
        self.policy_with_token(request, ctx, runtime, None).await
    }

    pub async fn policy_with_token(&self, request: MemoryPolicyRequest, ctx: CallCtx, runtime: CallRuntime, token: Option<u32>) -> Result<MemoryPolicyResult, DomainErrorInfo> {
        validate_ctx(&ctx)?;
        let deadline_at = deadline_from_ctx(&ctx)?;
        let guard = self.core.begin()?;
        let registration = self.core.register_cancel(token);
        let cancel = self.core.cancel_flag(token);
        let reply = self
            .submit_write(
                WriteCommand::Policy { request, ctx, runtime },
                JobControl { cancel, deadline_at },
            )
            .await?;
        let result = match reply {
            WriteReply::Policy(value) => value,
            _ => return Err(error(DomainErrorCode::Internal, "memory core worker returned an unexpected reply")),
        };
        drop(registration);
        drop(guard);
        Ok(result)
    }

    pub async fn decision(&self, request: MemoryDecisionRequest, ctx: CallCtx, runtime: CallRuntime) -> Result<MemoryDecisionResult, DomainErrorInfo> {
        self.decision_with_token(request, ctx, runtime, None).await
    }

    /// Decision use cases without a host model port. A judge call records an honest
    /// decision-provider-unavailable run (with fallback when supplied) instead of fabricating a
    /// prediction.
    pub async fn decision_with_token(&self, request: MemoryDecisionRequest, ctx: CallCtx, runtime: CallRuntime, token: Option<u32>) -> Result<MemoryDecisionResult, DomainErrorInfo> {
        validate_ctx(&ctx)?;
        let deadline_at = deadline_from_ctx(&ctx)?;
        let guard = self.core.begin()?;
        let registration = self.core.register_cancel(token);
        let cancel = self.core.cancel_flag(token);
        let control = JobControl { cancel, deadline_at };
        let result = if crate::decision::is_read_only(&request) {
            match self.submit_read(ReadCommand::Decision { request, ctx, runtime }, control).await? {
                ReadReply::Decision(value) => value,
                _ => return Err(error(DomainErrorCode::Internal, "memory core worker returned an unexpected reply")),
            }
        } else {
            match self.submit_write(WriteCommand::Decision { request, ctx, runtime }, control).await? {
                WriteReply::Decision(value) => value,
                _ => return Err(error(DomainErrorCode::Internal, "memory core worker returned an unexpected reply")),
            }
        };
        drop(registration);
        drop(guard);
        Ok(result)
    }

    /// Evaluation domain: goal specs, progress/trajectory, eval jobs, inference costs and strategy.
    pub async fn evaluation(&self, request: MemoryEvaluationRequest, ctx: CallCtx, runtime: CallRuntime) -> Result<MemoryEvaluationResult, DomainErrorInfo> {
        self.evaluation_with_token(request, ctx, runtime, None).await
    }

    pub async fn evaluation_with_token(&self, request: MemoryEvaluationRequest, ctx: CallCtx, runtime: CallRuntime, token: Option<u32>) -> Result<MemoryEvaluationResult, DomainErrorInfo> {
        validate_ctx(&ctx)?;
        let deadline_at = deadline_from_ctx(&ctx)?;
        let guard = self.core.begin()?;
        let registration = self.core.register_cancel(token);
        let cancel = self.core.cancel_flag(token);
        let control = JobControl { cancel, deadline_at };
        let result = if crate::evaluation::is_read_only(&request) {
            match self.submit_read(ReadCommand::Evaluation { request, ctx, runtime }, control).await? {
                ReadReply::Evaluation(value) => value,
                _ => return Err(error(DomainErrorCode::Internal, "memory core worker returned an unexpected reply")),
            }
        } else {
            match self.submit_write(WriteCommand::Evaluation { request, ctx, runtime }, control).await? {
                WriteReply::Evaluation(value) => value,
                _ => return Err(error(DomainErrorCode::Internal, "memory core worker returned an unexpected reply")),
            }
        };
        drop(registration);
        drop(guard);
        Ok(result)
    }

    /// Evaluate one task with the explicit host MemoryModels evaluator: when a goal exists for the
    /// task, Rust builds the criteria request, awaits the host model outside the writer, injects
    /// the returned CriterionObservations and then runs the same Rust-owned evaluation pipeline.
    /// The model never writes to the ledger and cannot bypass hard gates.
    pub async fn evaluation_with_models<M: MemoryModels + Send + Sync>(
        &self, mut request: MemoryEvaluationRequest, ctx: CallCtx, runtime: CallRuntime, token: Option<u32>, models: &M,
    ) -> Result<MemoryEvaluationResult, DomainErrorInfo> {
        validate_ctx(&ctx)?;
        if let MemoryEvaluationRequest::EvaluateTask { input } = &request {
            let deadline_at = deadline_from_ctx(&ctx)?;
            let guard = self.core.begin()?;
            let registration = self.core.register_cancel(token);
            let cancel = self.core.cancel_flag(token);
            let control = JobControl { cancel, deadline_at };
            let prepared = match self.submit_read(ReadCommand::EvaluationModelPrepare {
                task_id: input.task_id.clone(), goal_spec_id: input.goal_spec_id.clone(),
                observations: input.observations.clone(), ctx: ctx.clone(),
            }, control.clone()).await? {
                ReadReply::EvaluatorModel(value) => value,
                _ => return Err(error(DomainErrorCode::Internal, "memory core worker returned an unexpected reply")),
            };
            drop(registration);
            drop(guard);
            if let Some(model_request) = prepared {
                let evaluated = models.evaluate_criteria(model_request, ctx.clone()).await?;
                if !evaluated.observations.is_empty() {
                    if let MemoryEvaluationRequest::EvaluateTask { input: input_mut } = &mut request {
                        input_mut.observations = evaluated.observations;
                    }
                }
            }
        } else if let MemoryEvaluationRequest::RunEvalJobs { kind, max_jobs, .. } = &request {
            // Auto/explicit eval-job scheduler with the explicit host evaluator model: read the
            // pending jobs' model requests, await the host model per job, then let the normal
            // claim/lease/evaluate/complete loop run with per-job observation overrides.
            let deadline_at = deadline_from_ctx(&ctx)?;
            let guard = self.core.begin()?;
            let registration = self.core.register_cancel(token);
            let cancel = self.core.cancel_flag(token);
            let control = JobControl { cancel, deadline_at };
            let now = timeutil::format_iso(runtime.clock_now()?);
            let pending = match self.submit_read(ReadCommand::EvaluationEvalJobModels { kind: kind.clone(), max_jobs: *max_jobs, now, ctx: ctx.clone() }, control.clone()).await? {
                ReadReply::EvalJobModelRequests(value) => value,
                _ => return Err(error(DomainErrorCode::Internal, "memory core worker returned an unexpected reply")),
            };
            drop(registration);
            drop(guard);
            let mut job_observations: crate::evaluation::JobObservationOverrides = std::collections::BTreeMap::new();
            for (job_id, model_request) in pending {
                match models.evaluate_criteria(model_request, ctx.clone()).await {
                    Ok(evaluated) if !evaluated.observations.is_empty() => { job_observations.insert(job_id, evaluated.observations); }
                    _ => { /* no model answer for this job: it runs the honest local evaluation */ }
                }
            }
            if !job_observations.is_empty() {
                let deadline_at = deadline_from_ctx(&ctx)?;
                let guard = self.core.begin()?;
                let registration = self.core.register_cancel(token);
                let cancel = self.core.cancel_flag(token);
                let control = JobControl { cancel, deadline_at };
                let result = match self.submit_write(WriteCommand::EvaluationWithObservations { request, observations: job_observations, ctx, runtime }, control).await? {
                    WriteReply::Evaluation(value) => value,
                    _ => return Err(error(DomainErrorCode::Internal, "memory core worker returned an unexpected reply")),
                };
                drop(registration);
                drop(guard);
                return Ok(result);
            }
        }
        self.evaluation_with_token(request, ctx, runtime, token).await
    }

    /// Judge a closed decision question through the explicit host MemoryDecisionModel port. Rust
    /// normalizes the input, validates every returned answer and owns persistence/calibration/gating.
    pub async fn decision_with_models<M: MemoryDecisionModel + Send + Sync>(
        &self,
        request: MemoryDecisionRequest,
        ctx: CallCtx,
        runtime: CallRuntime,
        token: Option<u32>,
        model: &M,
    ) -> Result<MemoryDecisionResult, DomainErrorInfo> {
        validate_ctx(&ctx)?;
        let deadline_at = deadline_from_ctx(&ctx)?;
        let guard = self.core.begin()?;
        let registration = self.core.register_cancel(token);
        let cancel = self.core.cancel_flag(token);
        let control = JobControl { cancel, deadline_at };
        let result = match request {
            MemoryDecisionRequest::Judge { input } => {
                // Rust decides whether the host model may be called: validated cache hit, disabled
                // decision model, external-inference-off or an exhausted per-task budget all skip
                // the model and are recorded honestly by the normal decision write path.
                let gate = match self.submit_read(ReadCommand::DecisionModelGate { input: input.clone(), ctx: ctx.clone() }, control.clone()).await? {
                    ReadReply::DecisionGate(value) => value,
                    _ => return Err(error(DomainErrorCode::Internal, "memory core worker returned an unexpected reply")),
                };
                control.checkpoint()?;
                if let Some(cached) = gate.cached {
                    drop(registration);
                    drop(guard);
                    return Ok(MemoryDecisionResult { result: Some(cached), ..MemoryDecisionResult::ok() });
                }
                if !gate.allow_model {
                    match self.submit_write(WriteCommand::Decision { request: MemoryDecisionRequest::Judge { input }, ctx, runtime }, control).await? {
                        WriteReply::Decision(value) => value,
                        _ => return Err(error(DomainErrorCode::Internal, "memory core worker returned an unexpected reply")),
                    }
                } else {
                    // The decision scope is authorized on a reader connection using the live team ACL;
                    // the normalized input then goes to the host model port before the write command.
                    let prepared = match self.submit_read(ReadCommand::DecisionPrepare { input, ctx: ctx.clone() }, control.clone()).await? {
                        ReadReply::DecisionPrepared(value) => value,
                        _ => return Err(error(DomainErrorCode::Internal, "memory core worker returned an unexpected reply")),
                    };
                    control.checkpoint()?;
                    let model_request = crate::decision::model_request_for(&prepared);
                    let model_outcome = model.judge(model_request, ctx.clone()).await;
                    control.checkpoint()?;
                    match self.submit_write(WriteCommand::DecisionJudge { prepared, model_outcome, ctx, runtime }, control).await? {
                        WriteReply::Decision(value) => value,
                        _ => return Err(error(DomainErrorCode::Internal, "memory core worker returned an unexpected reply")),
                    }
                }
            }
            other if crate::decision::is_read_only(&other) => {
                match self.submit_read(ReadCommand::Decision { request: other, ctx, runtime }, control).await? {
                    ReadReply::Decision(value) => value,
                    _ => return Err(error(DomainErrorCode::Internal, "memory core worker returned an unexpected reply")),
                }
            }
            other => {
                match self.submit_write(WriteCommand::Decision { request: other, ctx, runtime }, control).await? {
                    WriteReply::Decision(value) => value,
                    _ => return Err(error(DomainErrorCode::Internal, "memory core worker returned an unexpected reply")),
                }
            }
        };
        drop(registration);
        drop(guard);
        Ok(result)
    }

    /// Verification domain: validation contracts, scope roots, invalidation, revalidation and audit.
    pub async fn verification(&self, request: MemoryVerificationRequest, ctx: CallCtx, runtime: CallRuntime) -> Result<MemoryVerificationResult, DomainErrorInfo> {
        self.verification_with_token(request, ctx, runtime, None).await
    }

    pub async fn verification_with_token(&self, request: MemoryVerificationRequest, ctx: CallCtx, runtime: CallRuntime, token: Option<u32>) -> Result<MemoryVerificationResult, DomainErrorInfo> {
        validate_ctx(&ctx)?;
        let deadline_at = deadline_from_ctx(&ctx)?;
        let guard = self.core.begin()?;
        let registration = self.core.register_cancel(token);
        let cancel = self.core.cancel_flag(token);
        let control = JobControl { cancel, deadline_at };
        let result = if crate::verification::is_read_only(&request) {
            match self.submit_read(ReadCommand::Verification { request, ctx, runtime }, control).await? {
                ReadReply::Verification(value) => value,
                _ => return Err(error(DomainErrorCode::Internal, "memory core worker returned an unexpected reply")),
            }
        } else {
            match self.submit_write(WriteCommand::Verification { request, ctx, runtime }, control).await? {
                WriteReply::Verification(value) => value,
                _ => return Err(error(DomainErrorCode::Internal, "memory core worker returned an unexpected reply")),
            }
        };
        drop(registration);
        drop(guard);
        Ok(result)
    }

    pub async fn credit(&self, request: MemoryCreditRequest, ctx: CallCtx, runtime: CallRuntime) -> Result<MemoryCreditResult, DomainErrorInfo> {
        self.credit_with_token(request, ctx, runtime, None).await
    }

    pub async fn credit_with_token(&self, request: MemoryCreditRequest, ctx: CallCtx, runtime: CallRuntime, token: Option<u32>) -> Result<MemoryCreditResult, DomainErrorInfo> {
        validate_ctx(&ctx)?;
        let deadline_at = deadline_from_ctx(&ctx)?;
        let guard = self.core.begin()?;
        let registration = self.core.register_cancel(token);
        let cancel = self.core.cancel_flag(token);
        let control = JobControl { cancel, deadline_at };
        let result = if crate::credit::is_read_only(&request) {
            match self.submit_read(ReadCommand::Credit { request, ctx, runtime }, control).await? {
                ReadReply::Credit(value) => value,
                _ => return Err(error(DomainErrorCode::Internal, "memory core worker returned an unexpected reply")),
            }
        } else {
            match self.submit_write(WriteCommand::Credit { request, ctx, runtime }, control).await? {
                WriteReply::Credit(value) => value,
                _ => return Err(error(DomainErrorCode::Internal, "memory core worker returned an unexpected reply")),
            }
        };
        drop(registration);
        drop(guard);
        Ok(result)
    }

    /// Promotion policy, autonomy budget and clarification-gate domain: evidence ladder,
    /// policy-decision audit, frozen autonomy state and optional clarification lifecycle.
    pub async fn promotion(&self, request: MemoryPromotionRequest, ctx: CallCtx, runtime: CallRuntime) -> Result<MemoryPromotionResult, DomainErrorInfo> {
        self.promotion_with_token(request, ctx, runtime, None).await
    }

    pub async fn promotion_with_token(&self, request: MemoryPromotionRequest, ctx: CallCtx, runtime: CallRuntime, token: Option<u32>) -> Result<MemoryPromotionResult, DomainErrorInfo> {
        validate_ctx(&ctx)?;
        let deadline_at = deadline_from_ctx(&ctx)?;
        let guard = self.core.begin()?;
        let registration = self.core.register_cancel(token);
        let cancel = self.core.cancel_flag(token);
        let control = JobControl { cancel, deadline_at };
        let result = if crate::promotion::is_read_only(&request) {
            match self.submit_read(ReadCommand::Promotion { request, ctx, runtime }, control).await? {
                ReadReply::Promotion(value) => value,
                _ => return Err(error(DomainErrorCode::Internal, "memory core worker returned an unexpected reply")),
            }
        } else {
            match self.submit_write(WriteCommand::Promotion { request, ctx, runtime }, control).await? {
                WriteReply::Promotion(value) => value,
                _ => return Err(error(DomainErrorCode::Internal, "memory core worker returned an unexpected reply")),
            }
        };
        drop(registration);
        drop(guard);
        Ok(result)
    }

    /// Execute one host verification run. Rust validates the contract/template/scope before the
    /// host port is invoked, then classifies and persists the observed result (including failures).
    pub async fn verification_run<P: VerificationCommands + Send + Sync>(
        &self, input: VerificationRunInput, ctx: CallCtx, runtime: CallRuntime, token: Option<u32>, port: Option<&P>,
    ) -> Result<VerificationRunResult, DomainErrorInfo> {
        validate_ctx(&ctx)?;
        let deadline_at = deadline_from_ctx(&ctx)?;
        let guard = self.core.begin()?;
        let registration = self.core.register_cancel(token);
        let cancel = self.core.cancel_flag(token);
        let control = JobControl { cancel, deadline_at };
        let prepared = match self.submit_write(
            WriteCommand::VerificationPrepare { input, ctx: ctx.clone(), runtime: runtime.clone() }, control.clone(),
        ).await? {
            WriteReply::VerificationPrepared(value) => value,
            _ => return Err(error(DomainErrorCode::Internal, "memory core worker returned an unexpected reply")),
        };
        // A cancellation that arrives while the host port is awaited must not record a run row;
        // the prepared concurrency lease is released explicitly so other runs are not blocked.
        if let Err(blocked) = control.checkpoint() {
            let release_control = JobControl { cancel: self.core.cancel_flag(None), deadline_at: None };
            let _ = self.submit_write(WriteCommand::VerificationReleaseLease { lease_id: prepared.lease_id.clone() }, release_control).await;
            drop(registration); drop(guard);
            return Err(blocked);
        }
        let outcome = match port {
            None => VerificationOutcome::Disabled,
            Some(port) => match port.run(prepared.host_request(), ctx.clone()).await {
                Ok(result) => VerificationOutcome::HostResult(result),
                Err(failure) => VerificationOutcome::HostError(failure),
            },
        };
        if let Err(blocked) = control.checkpoint() {
            let release_control = JobControl { cancel: self.core.cancel_flag(None), deadline_at: None };
            let _ = self.submit_write(WriteCommand::VerificationReleaseLease { lease_id: prepared.lease_id.clone() }, release_control).await;
            drop(registration); drop(guard);
            return Err(blocked);
        }
        let result = match self.submit_write(
            WriteCommand::VerificationRecord { prepared, outcome, ctx, runtime }, control,
        ).await? {
            WriteReply::VerificationRun(value) => value,
            _ => return Err(error(DomainErrorCode::Internal, "memory core worker returned an unexpected reply")),
        };
        drop(registration);
        drop(guard);
        Ok(result)
    }

    pub async fn transfer(&self, request: MemoryTransferRequest, ctx: CallCtx, runtime: CallRuntime) -> Result<MemoryTransferResult, DomainErrorInfo> {
        self.transfer_with_token(request, ctx, runtime, None).await
    }

    /// Execute one world/entities/conflict request on the single writer. Every request runs in one
    /// immediate transaction owned by the Rust world module.
    pub async fn world(&self, request: MemoryWorldRequest, ctx: CallCtx, runtime: CallRuntime) -> Result<MemoryWorldResult, DomainErrorInfo> {
        self.world_with_token(request, ctx, runtime, None).await
    }

    pub async fn world_with_token(&self, request: MemoryWorldRequest, ctx: CallCtx, runtime: CallRuntime, token: Option<u32>) -> Result<MemoryWorldResult, DomainErrorInfo> {
        validate_ctx(&ctx)?;
        let deadline_at = deadline_from_ctx(&ctx)?;
        let guard = self.core.begin()?;
        let registration = self.core.register_cancel(token);
        let cancel = self.core.cancel_flag(token);
        let reply = self.submit_write(
            WriteCommand::World { request, ctx, runtime },
            JobControl { cancel, deadline_at },
        ).await?;
        let result = match reply {
            WriteReply::World(value) => value,
            _ => return Err(error(DomainErrorCode::Internal, "memory core worker returned an unexpected reply")),
        };
        drop(registration);
        drop(guard);
        Ok(result)
    }

    /// Run one world experiment through the explicit host VerificationCommands port. Rust owns
    /// budget/terminal checks, cwd/scope containment, run recording, experiment result and
    /// hypothesis promotion-evidence writeback; the host callback only executes one argv template.
    pub async fn world_experiment_run<P: VerificationCommands + Send + Sync>(
        &self, input: WorldExperimentRunInput, ctx: CallCtx, runtime: CallRuntime, token: Option<u32>, port: Option<&P>,
    ) -> Result<WorldExperimentRunResult, DomainErrorInfo> {
        validate_ctx(&ctx)?;
        let deadline_at = deadline_from_ctx(&ctx)?;
        let guard = self.core.begin()?;
        let registration = self.core.register_cancel(token);
        let cancel = self.core.cancel_flag(token);
        let control = JobControl { cancel, deadline_at };
        let prepared = match self.submit_write(
            WriteCommand::WorldExperimentPrepare { id: input.id.clone(), input, ctx: ctx.clone(), runtime: runtime.clone() },
            control.clone(),
        ).await? {
            WriteReply::WorldExperimentPrepared(value) => value,
            _ => return Err(error(DomainErrorCode::Internal, "memory core worker returned an unexpected reply")),
        };
        let Some(request) = prepared.prepared.as_ref().map(|entry| entry.host_request()) else {
            drop(registration);
            drop(guard);
            return prepared.immediate.ok_or_else(|| error(DomainErrorCode::Internal, "experiment run was not prepared"));
        };
        control.checkpoint()?;
        let outcome = match port {
            None => VerificationOutcome::Disabled,
            Some(port) => match port.run(request, ctx.clone()).await {
                Ok(result) => VerificationOutcome::HostResult(result),
                Err(failure) => VerificationOutcome::HostError(failure),
            },
        };
        control.checkpoint()?;
        let reply = self.submit_write(WriteCommand::WorldExperimentRecord { prepared, outcome, ctx, runtime }, control).await?;
        let result = match reply {
            WriteReply::WorldExperimentRan(value) => value,
            _ => return Err(error(DomainErrorCode::Internal, "memory core worker returned an unexpected reply")),
        };
        drop(registration);
        drop(guard);
        Ok(result)
    }

    pub async fn transfer_with_token(&self, request: MemoryTransferRequest, ctx: CallCtx, runtime: CallRuntime, token: Option<u32>) -> Result<MemoryTransferResult, DomainErrorInfo> {
        validate_ctx(&ctx)?;
        let deadline_at = deadline_from_ctx(&ctx)?;
        let guard = self.core.begin()?;
        let registration = self.core.register_cancel(token);
        let cancel = self.core.cancel_flag(token);
        let (reply_tx, reply_rx) = tokio::sync::oneshot::channel();
        self.core.send_write(WriteJob {
            command: WriteCommand::Transfer { request, ctx, runtime },
            control: JobControl { cancel, deadline_at },
            reply: reply_tx,
        })?;
        let reply = reply_rx.await.map_err(|_| error(DomainErrorCode::Internal, "memory core worker is unavailable"))?;
        let result = match reply? {
            WriteReply::Transfer(value) => value,
            _ => return Err(error(DomainErrorCode::Internal, "memory core worker returned an unexpected reply")),
        };
        drop(registration);
        drop(guard);
        Ok(result)
    }

    pub async fn maintain(&self, request: MemoryMaintainRequest, ctx: CallCtx, runtime: CallRuntime) -> Result<MemoryMaintainResult, DomainErrorInfo> {
        self.maintain_internal(request, ctx, runtime, None, None::<&NoModels>).await
    }

    pub async fn maintain_with_token(&self, request: MemoryMaintainRequest, ctx: CallCtx, runtime: CallRuntime, token: Option<u32>) -> Result<MemoryMaintainResult, DomainErrorInfo> {
        self.maintain_internal(request, ctx, runtime, token, None::<&NoModels>).await
    }

    pub async fn transfer_stream_with_token(&self, request: MemoryTransferStreamRequest, ctx: CallCtx, runtime: CallRuntime, token: Option<u32>) -> Result<MemoryTransferStreamResult, DomainErrorInfo> {
        validate_ctx(&ctx)?;
        let deadline_at = deadline_from_ctx(&ctx)?;
        let guard = self.core.begin()?;
        let registration = self.core.register_cancel(token);
        let cancel = self.core.cancel_flag(token);
        let (reply_tx, reply_rx) = tokio::sync::oneshot::channel();
        self.core.send_write(WriteJob {
            command: WriteCommand::TransferStream { request, ctx, runtime },
            control: JobControl { cancel, deadline_at },
            reply: reply_tx,
        })?;
        let reply = reply_rx.await.map_err(|_| error(DomainErrorCode::Internal, "memory core worker is unavailable"))?;
        let result = match reply? {
            WriteReply::TransferStream(value) => value,
            _ => return Err(error(DomainErrorCode::Internal, "memory core worker returned an unexpected reply")),
        };
        drop(registration);
        drop(guard);
        Ok(result)
    }

    pub async fn background_with_token(&self, request: MemoryBackgroundRequest, ctx: CallCtx, runtime: CallRuntime, token: Option<u32>) -> Result<MemoryBackgroundResult, DomainErrorInfo> {
        validate_ctx(&ctx)?;
        let deadline_at = deadline_from_ctx(&ctx)?;
        let guard = self.core.begin()?;
        let registration = self.core.register_cancel(token);
        let cancel = self.core.cancel_flag(token);
        let (reply_tx, reply_rx) = tokio::sync::oneshot::channel();
        self.core.send_write(WriteJob {
            command: WriteCommand::Background { request, ctx, runtime },
            control: JobControl { cancel, deadline_at },
            reply: reply_tx,
        })?;
        let reply = reply_rx.await.map_err(|_| error(DomainErrorCode::Internal, "memory core worker is unavailable"))?;
        let result = match reply? {
            WriteReply::Background(value) => value,
            _ => return Err(error(DomainErrorCode::Internal, "memory core worker returned an unexpected reply")),
        };
        drop(registration);
        drop(guard);
        Ok(result)
    }

    pub async fn outbox_with_token(&self, request: MemoryOutboxRequest, ctx: CallCtx, runtime: CallRuntime, token: Option<u32>) -> Result<MemoryOutboxResult, DomainErrorInfo> {
        validate_ctx(&ctx)?;
        let deadline_at = deadline_from_ctx(&ctx)?;
        let guard = self.core.begin()?;
        let registration = self.core.register_cancel(token);
        let cancel = self.core.cancel_flag(token);
        let (reply_tx, reply_rx) = tokio::sync::oneshot::channel();
        self.core.send_write(WriteJob {
            command: WriteCommand::Outbox { request, ctx, runtime },
            control: JobControl { cancel, deadline_at },
            reply: reply_tx,
        })?;
        let reply = reply_rx.await.map_err(|_| error(DomainErrorCode::Internal, "memory core worker is unavailable"))?;
        let result = match reply? {
            WriteReply::Outbox(value) => value,
            _ => return Err(error(DomainErrorCode::Internal, "memory core worker returned an unexpected reply")),
        };
        drop(registration);
        drop(guard);
        Ok(result)
    }

    /// Derived memory use cases (reflection, observations, pages). Read-only requests use the bounded reader pool; every other request is serialized on the writer.
    pub async fn derived(&self, request: MemoryDerivedRequest, ctx: CallCtx, runtime: CallRuntime) -> Result<MemoryDerivedResult, DomainErrorInfo> {
        self.derived_with_token(request, ctx, runtime, None).await
    }

    pub async fn derived_with_token(&self, request: MemoryDerivedRequest, ctx: CallCtx, runtime: CallRuntime, token: Option<u32>) -> Result<MemoryDerivedResult, DomainErrorInfo> {
        validate_ctx(&ctx)?;
        let deadline_at = deadline_from_ctx(&ctx)?;
        let guard = self.core.begin()?;
        let registration = self.core.register_cancel(token);
        let cancel = self.core.cancel_flag(token);
        let read_only = request.is_read_only();
        let control = JobControl { cancel, deadline_at };
        let result = if read_only {
            match self.submit_read(ReadCommand::Derived { request, ctx, runtime }, control).await? {
                ReadReply::Derived(value) => value,
                _ => return Err(error(DomainErrorCode::Internal, "memory core worker returned an unexpected reply")),
            }
        } else {
            match self.submit_write(WriteCommand::Derived { request, ctx, runtime }, control).await? {
                WriteReply::Derived(value) => value,
                _ => return Err(error(DomainErrorCode::Internal, "memory core worker returned an unexpected reply")),
            }
        };
        drop(registration);
        drop(guard);
        Ok(result)
    }

    pub async fn recall(&self, request: MemoryRecallRequest, ctx: CallCtx, runtime: CallRuntime) -> Result<MemoryRecallResult, DomainErrorInfo> {
        self.recall_with_token(request, ctx, runtime, None).await
    }

    pub async fn recall_with_token(
        &self,
        request: MemoryRecallRequest,
        ctx: CallCtx,
        runtime: CallRuntime,
        token: Option<u32>,
    ) -> Result<MemoryRecallResult, DomainErrorInfo> {
        self.recall_with_token_and_receipt(request, None, ctx, runtime, token).await
    }

    pub async fn recall_with_receipt(
        &self,
        request: MemoryRecallRequest,
        receipt: Option<RecallReceiptContext>,
        ctx: CallCtx,
        runtime: CallRuntime,
    ) -> Result<MemoryRecallResult, DomainErrorInfo> {
        self.recall_with_token_and_receipt(request, receipt, ctx, runtime, None).await
    }

    /// Recall with an optional receipt context. The receipt is written only after a successful real
    /// recall and records exactly the returned items (with their latest revision version ids).
    pub async fn recall_with_token_and_receipt(
        &self,
        request: MemoryRecallRequest,
        receipt: Option<RecallReceiptContext>,
        ctx: CallCtx,
        runtime: CallRuntime,
        token: Option<u32>,
    ) -> Result<MemoryRecallResult, DomainErrorInfo> {
        validate_ctx(&ctx)?;
        let deadline_at = deadline_from_ctx(&ctx)?;
        let guard = self.core.begin()?;
        let registration = self.core.register_cancel(token);
        let cancel = self.core.cancel_flag(token);
        let receipt_query = request.query.clone();
        let request_session = request.session_id.clone();
        let mut receipt = receipt;
        if let Some(context) = receipt.as_mut() {
            if context.session_id.is_none() { context.session_id = request_session.clone(); }
        }
        let receipt_runtime = runtime.clone();
        let receipt_ctx = ctx.clone();
        let reply = self
            .submit_read(
                ReadCommand::Recall {
                    request,
                    ctx,
                    runtime,
                    query_vector: None,
                },
                JobControl {
                    cancel: cancel.clone(),
                    deadline_at,
                },
            )
            .await?;
        let mut result = match reply {
            ReadReply::Recall(value) => value,
            _ => {
                return Err(error(
                    DomainErrorCode::Internal,
                    "memory core worker returned an unexpected reply",
                ));
            }
        };
        let had_receipt = receipt.is_some();
        let mark_runtime = receipt_runtime.clone();
        let mark_cancel = cancel.clone();
        self.attach_recall_receipt(&mut result, receipt, &receipt_query, &receipt_ctx, receipt_runtime, JobControl { cancel, deadline_at }).await?;
        if !had_receipt {
            if let (Some(session_id), Some(predictions)) = (request_session.filter(|value| !value.trim().is_empty()), result.world_predictions.as_ref()) {
                if !predictions.is_empty() {
                    let reply = self.submit_write(
                        WriteCommand::WorldInjectionMark { session_id, predictions: predictions.clone(), runtime: mark_runtime },
                        JobControl { cancel: mark_cancel, deadline_at },
                    ).await?;
                    if !matches!(reply, WriteReply::WorldInjectionMarked) {
                        return Err(error(DomainErrorCode::Internal, "memory core worker returned an unexpected reply"));
                    }
                }
            }
        }
        drop(registration);
        drop(guard);
        Ok(result)
    }

    async fn attach_recall_receipt(
        &self,
        result: &mut MemoryRecallResult,
        receipt: Option<RecallReceiptContext>,
        query: &str,
        ctx: &CallCtx,
        runtime: CallRuntime,
        control: JobControl,
    ) -> Result<(), DomainErrorInfo> {
        let Some(context) = receipt else { return Ok(()); };
        let rendered_chars = result.budget.as_ref().map(|budget| budget.used_chars).unwrap_or(0);
        let budget_chars = result.budget.as_ref().map(|budget| budget.max_chars);
        let reply = self
            .submit_write(
                WriteCommand::RecallReceipt {
                    context,
                    items: result.items.clone(),
                    query: query.to_string(),
                    rendered_chars,
                    budget_chars,
                    world_predictions: result.world_predictions.clone().unwrap_or_default(),
                    ctx: ctx.clone(),
                    runtime,
                },
                control,
            )
            .await?;
        match reply {
            WriteReply::Receipt(id) => {
                result.recall_event_id = Some(id);
                Ok(())
            }
            _ => Err(error(DomainErrorCode::Internal, "memory core worker returned an unexpected reply")),
        }
    }

    /// Recall with explicit host MemoryModels port. Embedding/rerank results are validated here and only their vectors/order enter the derived indexes.
    pub async fn recall_with_models<M: MemoryModels + Send + Sync>(
        &self,
        request: MemoryRecallRequest,
        ctx: CallCtx,
        runtime: CallRuntime,
        token: Option<u32>,
        models: &M,
    ) -> Result<MemoryRecallResult, DomainErrorInfo> {
        self.recall_with_models_and_receipt(request, None, ctx, runtime, token, models).await
    }

    pub async fn recall_with_models_and_receipt<M: MemoryModels + Send + Sync>(
        &self,
        request: MemoryRecallRequest,
        receipt: Option<RecallReceiptContext>,
        ctx: CallCtx,
        runtime: CallRuntime,
        token: Option<u32>,
        models: &M,
    ) -> Result<MemoryRecallResult, DomainErrorInfo> {
        validate_ctx(&ctx)?;
        let hard_deadline = deadline_from_ctx(&ctx)?;
        let (original_limit, original_max_chars) = original_recall_budget(&request)?;
        let guard = self.core.begin()?;
        let registration = self.core.register_cancel(token);
        let cancel = self.core.cancel_flag(token);
        let pause_check = self
            .submit_read(
                ReadCommand::RecallPause { requested: request.scopes.clone(), ctx: ctx.clone(), runtime: runtime.clone() },
                JobControl { cancel: cancel.clone(), deadline_at: hard_deadline },
            )
            .await?;
        if let ReadReply::Paused(true) = pause_check {
            drop(registration);
            drop(guard);
            return Ok(crate::recall::paused_recall_result(original_limit, original_max_chars));
        }
        let receipt_query = request.query.clone();
        let receipt_runtime = runtime.clone();
        let receipt_ctx = ctx.clone();
        let deep = request.deep.unwrap_or(false);
        let budget_ms = if deep { 3000i64 } else { 800i64 };
        let soft_deadline = Utc::now() + ChronoDuration::milliseconds(budget_ms);
        let effective_deadline =
            earlier(Some(soft_deadline), hard_deadline).unwrap_or(soft_deadline);
        let control = JobControl {
            cancel: cancel.clone(),
            deadline_at: Some(effective_deadline),
        };
        let mut degrade_extra: Vec<String> = Vec::new();
        let embedding_space = runtime.embedding_space()?;
        let mut query_vector: Option<Vec<f64>> = None;
        if let Some(space) = &embedding_space {
            let prepared = self
                .submit_read(
                    ReadCommand::PrepareVectors {
                        space: space.clone(),
                        mode: VectorPrepareMode::Sync,
                    },
                    control.clone(),
                )
                .await;
            match prepared {
                Ok(ReadReply::Prepared(prep)) => {
                    let active_ok = prep.active.as_ref().is_none_or(|active| active == space);
                    if !active_ok {
                        degrade_extra.push("embedding-space-mismatch".to_string());
                    } else {
                        let mut vector_ok = true;
                        if !prep.items.is_empty() {
                            let mut embedded_items: Vec<VectorItem> = Vec::new();
                            for batch in prep.items.chunks(32) {
                                if cancel.load(Ordering::Acquire) {
                                    return Err(cancelled_error());
                                }
                                let request_embed = EmbedRequest {
                                    texts: batch.iter().map(|row| row.content.clone()).collect(),
                                    model: None,
                                };
                                match await_model(
                                    models.embed(request_embed, ctx.clone()),
                                    cancel.clone(),
                                    effective_deadline,
                                    hard_deadline,
                                )
                                .await
                                {
                                    Ok(result) => {
                                        if result.model.trim() != space.model {
                                            degrade_extra
                                                .push("embedding-model-mismatch".to_string());
                                            vector_ok = false;
                                            break;
                                        }
                                        if result.vectors.len() != batch.len() {
                                            degrade_extra.push("vector-failed".to_string());
                                            vector_ok = false;
                                            break;
                                        }
                                        for (row, vector) in batch.iter().zip(result.vectors.iter())
                                        {
                                            if vector::validate_vector(vector, space.dimension)
                                                .is_err()
                                            {
                                                degrade_extra.push(
                                                    "embedding-dimension-mismatch".to_string(),
                                                );
                                                vector_ok = false;
                                                break;
                                            }
                                            embedded_items.push(VectorItem {
                                                commitment_id: row.id.clone(),
                                                content_hash: row.content_hash.clone(),
                                                vector: vector.clone(),
                                            });
                                        }
                                        if !vector_ok {
                                            break;
                                        }
                                    }
                                    Err(ModelFailure::Cancelled) => return Err(cancelled_error()),
                                    Err(ModelFailure::Deadline) => return Err(deadline_error()),
                                    Err(ModelFailure::Degrade(label)) => {
                                        degrade_extra.push(if label == "model-timeout" {
                                            "vector-failed".to_string()
                                        } else {
                                            "vector-failed".to_string()
                                        });
                                        vector_ok = false;
                                        break;
                                    }
                                }
                            }
                            if vector_ok && embedded_items.len() == prep.items.len() {
                                let write_now = runtime
                                    .clock_now()
                                    .map(timeutil::format_iso)
                                    .unwrap_or_else(|_| timeutil::now_iso());
                                let generation =
                                    vector::vector_generation(space, &embedded_items, &write_now);
                                match self
                                    .submit_write(
                                        WriteCommand::SyncVectors {
                                            space: space.clone(),
                                            items: embedded_items,
                                            generation,
                                            now: write_now,
                                        },
                                        control.clone(),
                                    )
                                    .await
                                {
                                    Ok(WriteReply::Vectors(reply)) if reply.applied => {}
                                    Ok(WriteReply::Vectors(_)) => {
                                        degrade_extra.push("embedding-space-mismatch".to_string());
                                        vector_ok = false;
                                    }
                                    Ok(_) => {
                                        degrade_extra.push("vector-failed".to_string());
                                        vector_ok = false;
                                    }
                                    Err(err) => {
                                        if matches!(
                                            err.code,
                                            DomainErrorCode::Cancelled
                                                | DomainErrorCode::DeadlineExceeded
                                        ) {
                                            return Err(err);
                                        }
                                        degrade_extra.push("vector-failed".to_string());
                                        vector_ok = false;
                                    }
                                }
                            } else if vector_ok {
                                degrade_extra.push("vector-failed".to_string());
                                vector_ok = false;
                            }
                        }
                        if vector_ok && embedding_space.is_some() {
                            if contains_secret_like_text(&request.query) {
                                degrade_extra.push("external-inference-off".to_string());
                            } else {
                                let query_request = EmbedRequest {
                                    texts: vec![request.query.clone()],
                                    model: None,
                                };
                                match await_model(
                                    models.embed(query_request, ctx.clone()),
                                    cancel.clone(),
                                    effective_deadline,
                                    hard_deadline,
                                )
                                .await
                                {
                                    Ok(result) => {
                                        if result.model.trim() != space.model {
                                            degrade_extra
                                                .push("embedding-model-mismatch".to_string());
                                        } else if result.vectors.len() != 1 {
                                            degrade_extra.push("vector-failed".to_string());
                                        } else if vector::validate_vector(
                                            &result.vectors[0],
                                            space.dimension,
                                        )
                                        .is_err()
                                        {
                                            degrade_extra
                                                .push("embedding-dimension-mismatch".to_string());
                                        } else {
                                            query_vector = Some(result.vectors[0].clone());
                                        }
                                    }
                                    Err(ModelFailure::Cancelled) => return Err(cancelled_error()),
                                    Err(ModelFailure::Deadline) => return Err(deadline_error()),
                                    Err(ModelFailure::Degrade(_)) => {
                                        degrade_extra.push("vector-failed".to_string())
                                    }
                                }
                            }
                        }
                    }
                }
                Ok(_) => degrade_extra.push("vector-failed".to_string()),
                Err(err) => {
                    if matches!(
                        err.code,
                        DomainErrorCode::Cancelled | DomainErrorCode::DeadlineExceeded
                    ) {
                        return Err(err);
                    }
                    degrade_extra.push("vector-failed".to_string());
                }
            }
        }
        let rerank_config = runtime.rerank.clone();
        let rerank_eligible = deep && rerank_config.is_some();
        let max_candidates = rerank_config
            .as_ref()
            .and_then(|config| config.max_candidates)
            .unwrap_or(12)
            .clamp(1, 20) as usize;
        let mut warm_request = request.clone();
        if rerank_eligible {
            warm_request.limit = Some(original_limit.max(max_candidates as u32).min(20));
            warm_request.max_chars = Some(100_000);
            warm_request.deep = Some(false);
        }
        // A slow/hanging model port must not discard already-computable local hits. Give the final
        // local-only read a small bounded grace window (never past the caller's hard deadline).
        let fallback_deadline = std::cmp::max(
            effective_deadline,
            Utc::now() + ChronoDuration::milliseconds(100),
        );
        let final_control = JobControl {
            cancel: cancel.clone(),
            deadline_at: earlier(Some(fallback_deadline), hard_deadline),
        };
        let mut base_result = match self
            .submit_read(
                ReadCommand::Recall {
                    request: warm_request,
                    ctx: ctx.clone(),
                    runtime: runtime.clone(),
                    query_vector: query_vector.clone(),
                },
                final_control,
            )
            .await?
        {
            ReadReply::Recall(result) => result,
            _ => {
                return Err(error(
                    DomainErrorCode::Internal,
                    "memory core worker returned an unexpected reply",
                ));
            }
        };
        if !rerank_eligible {
            base_result.degraded = Some(merge_degraded(
                base_result.degraded.unwrap_or_default(),
                &degrade_extra,
            ));
            self.attach_recall_receipt(&mut base_result, receipt, &receipt_query, &receipt_ctx, receipt_runtime, JobControl { cancel: cancel.clone(), deadline_at: hard_deadline }).await?;
            drop(registration);
            drop(guard);
            return Ok(base_result);
        }
        let config = rerank_config.expect("rerank config checked above");
        let max_document_chars = config.max_document_chars.unwrap_or(500) as usize;
        let mut candidates: Vec<MemoryRecord> = Vec::new();
        let mut documents: Vec<String> = Vec::new();
        for record in &base_result.items {
            if record.sensitivity == MemorySensitivity::Secret {
                continue;
            }
            let text = bounded_text(&record.content, max_document_chars);
            if contains_secret_like_text(&record.content) || contains_secret_like_text(&text) {
                continue;
            }
            candidates.push(record.clone());
            documents.push(text);
            if candidates.len() >= max_candidates {
                break;
            }
        }
        let mut reranked = false;
        let mut final_records: Vec<MemoryRecord> = base_result.items.clone();
        if candidates.is_empty() {
            degrade_extra.push("rerank-no-candidates".to_string());
        } else {
            let timeout_ms = config.timeout_ms.unwrap_or(2500).max(1);
            let rerank_deadline = earlier(Some(soft_deadline), hard_deadline)
                .map(|d| d.min(Utc::now() + ChronoDuration::milliseconds(timeout_ms as i64)))
                .unwrap_or(soft_deadline);
            let rerank_request = RerankRequest {
                query: request.query.clone(),
                documents,
                model: config.model.clone(),
            };
            match await_model(
                models.rerank(rerank_request, ctx.clone()),
                cancel.clone(),
                rerank_deadline,
                hard_deadline,
            )
            .await
            {
                Ok(result) => {
                    let order = result.order;
                    let mut seen: HashSet<u32> = HashSet::new();
                    let valid = !order.is_empty()
                        && order.len() <= candidates.len()
                        && order.iter().all(|index| {
                            (*index as usize) < candidates.len() && seen.insert(*index)
                        });
                    if !valid {
                        degrade_extra.push("rerank-invalid-result".to_string());
                    } else {
                        let mut chosen: HashSet<String> = HashSet::new();
                        let mut ordered: Vec<MemoryRecord> = Vec::new();
                        for index in order {
                            let record = candidates[index as usize].clone();
                            chosen.insert(record.id.clone());
                            ordered.push(record);
                        }
                        for record in &base_result.items {
                            if !chosen.contains(&record.id) {
                                chosen.insert(record.id.clone());
                                ordered.push(record.clone());
                            }
                        }
                        final_records = ordered;
                        reranked = true;
                    }
                }
                Err(ModelFailure::Cancelled) => return Err(cancelled_error()),
                Err(ModelFailure::Deadline) => return Err(deadline_error()),
                Err(ModelFailure::Degrade(label)) => {
                    if label == "model-timeout" {
                        degrade_extra.push("deep-search-timeout".to_string());
                    } else {
                        degrade_extra.push("rerank-failed".to_string());
                    }
                }
            }
        }
        let merged = merge_degraded(base_result.degraded.unwrap_or_default(), &degrade_extra);
        let mut final_result = crate::recall::finalize_recall(
            final_records,
            base_result.total,
            original_limit,
            original_max_chars,
            merged,
            reranked,
            base_result.world_predictions.clone(),
        );
        self.attach_recall_receipt(&mut final_result, receipt, &receipt_query, &receipt_ctx, receipt_runtime, JobControl { cancel: cancel.clone(), deadline_at: hard_deadline }).await?;
        drop(registration);
        drop(guard);
        Ok(final_result)
    }

    /// Invoke the host extraction port with cancellation and a bounded model budget. Proposals are
    /// validated again by `capture_with_models` before they can enter governance as candidates.
    pub async fn extract_candidates_with_models<M: MemoryModels + Send + Sync>(
        &self,
        request: MemoryExtractionRequest,
        ctx: CallCtx,
        _runtime: CallRuntime,
        token: Option<u32>,
        models: &M,
    ) -> Result<MemoryExtractionResult, DomainErrorInfo> {
        validate_ctx(&ctx)?;
        if request.source_text.trim().is_empty() || request.source_text.chars().count() > 32_000 {
            return Err(error::invalid("extraction sourceText must be a non-empty bounded string"));
        }
        let hard_deadline = deadline_from_ctx(&ctx)?;
        let _guard = self.core.begin()?;
        let _registration = self.core.register_cancel(token);
        let cancel = self.core.cancel_flag(token);
        let soft_deadline = Utc::now() + ChronoDuration::milliseconds(15_000);
        let effective_deadline = earlier(Some(soft_deadline), hard_deadline).unwrap_or(soft_deadline);
        match await_model(models.extract_candidates(request, ctx), cancel, effective_deadline, hard_deadline).await {
            Ok(value) => Ok(value),
            Err(ModelFailure::Cancelled) => Err(cancelled_error()),
            Err(ModelFailure::Deadline) => Err(deadline_error()),
            Err(ModelFailure::Degrade(_)) => Err(error(DomainErrorCode::HostPortFailed, "memory extraction model failed")),
        }
    }

    /// Production capture orchestration. Rust reads the captured envelope, decides whether/when to
    /// ask the model port for extraction, validates proposals, and writes only candidates through
    /// normal governance with deterministic ids (retries cannot duplicate a captured candidate).
    pub async fn capture_with_models<M: MemoryModels + Send + Sync>(
        &self,
        request: MemoryCaptureRequest,
        ctx: CallCtx,
        runtime: CallRuntime,
        token: Option<u32>,
        models: &M,
    ) -> Result<MemoryCaptureResult, DomainErrorInfo> {
        validate_ctx(&ctx)?;
        if request.envelope_id.trim().is_empty() || request.envelope_id.len() > 128 {
            return Err(error::invalid("envelopeId must be a non-empty bounded string"));
        }
        let max_allowed = crate::model_orchestration::MAX_EXTRACTED_CANDIDATES as u32;
        let max_candidates = request.max_candidates.unwrap_or(max_allowed);
        if !(1..=max_allowed).contains(&max_candidates) {
            return Err(error::invalid("maxCandidates must be an integer from 1 to 8"));
        }
        let hard_deadline = deadline_from_ctx(&ctx)?;
        let _guard = self.core.begin()?;
        let _registration = self.core.register_cancel(token);
        let cancel = self.core.cancel_flag(token);
        let found = self.govern_with_token(
            MemoryGovernRequest::GetEnvelope { id: request.envelope_id.clone() },
            ctx.clone(), runtime.clone(), None,
        ).await?;
        let envelope = crate::model_orchestration::parse_capture_envelope(
            found.data.as_ref().unwrap_or(&serde_json::Value::Null),
        )?;
        let mut degraded: Vec<String> = Vec::new();
        let control_state = self.policy(
            MemoryPolicyRequest::ControlState { scope: Some(envelope.scope.clone()) },
            ctx.clone(),
            runtime.clone(),
        ).await?;
        if control_state.state.as_ref().is_some_and(|state| state.paused.get("learning").copied().unwrap_or(false)) {
            degraded.push("learning-paused".to_string());
            return Ok(MemoryCaptureResult { ok: true, envelope_id: envelope.id, candidates: vec![], records: vec![], rejected: 0, degraded });
        }
        if envelope.stale || envelope.retention_status != "active" {
            degraded.push("envelope-not-active".to_string());
            return Ok(MemoryCaptureResult { ok: true, envelope_id: envelope.id, candidates: vec![], records: vec![], rejected: 0, degraded });
        }
        if envelope.blocks.is_empty() {
            degraded.push("envelope-empty".to_string());
            return Ok(MemoryCaptureResult { ok: true, envelope_id: envelope.id, candidates: vec![], records: vec![], rejected: 0, degraded });
        }

        let existing_review = self.govern_with_token(
            MemoryGovernRequest::Review {
                scopes: Some(vec![envelope.scope.clone()]),
                statuses: Some(vec![MemoryStatus::Candidate, MemoryStatus::Active, MemoryStatus::Disputed,
                    MemoryStatus::Superseded, MemoryStatus::Retracted, MemoryStatus::Archived, MemoryStatus::Rejected]),
                limit: Some(100),
            },
            ctx.clone(), runtime.clone(), None,
        ).await?;
        let existing: Vec<String> = existing_review.records.unwrap_or_default().into_iter().map(|record| record.content).collect();
        let extraction = crate::model_orchestration::extraction_request(&envelope, &existing);
        let soft_deadline = Utc::now() + ChronoDuration::milliseconds(15_000);
        let effective_deadline = earlier(Some(soft_deadline), hard_deadline).unwrap_or(soft_deadline);
        let result = match await_model(models.extract_candidates(extraction, ctx.clone()), cancel.clone(), effective_deadline, hard_deadline).await {
            Ok(value) => value,
            Err(ModelFailure::Cancelled) => return Err(cancelled_error()),
            Err(ModelFailure::Deadline) => return Err(deadline_error()),
            Err(ModelFailure::Degrade(_)) => return Err(error(DomainErrorCode::HostPortFailed, "memory extraction model failed")),
        };
        let validated = crate::model_orchestration::validate_extracted_candidates(&result.candidates, &existing, max_candidates as usize);
        let mut records: Vec<MemoryRecord> = Vec::new();
        for (index, candidate) in validated.accepted.iter().enumerate() {
            if cancel.load(Ordering::Acquire) { return Err(cancelled_error()); }
            let _ = index;
            let digest = crate::safety::hash_text(&format!("{}:{}", envelope.id, candidate.content));
            let evidence_id = format!("evidence_extracted_{}", digest.chars().take(24).collect::<String>());
            let record_id = format!("record_extracted_{}", digest.chars().take(24).collect::<String>());
            let evidence_refs: Vec<String> = envelope.blocks.iter().map(|block| block.evidence_id.clone()).collect();
            let input = dsh_copilot_contracts::memory::RememberInput {
                content: candidate.content.clone(), kind: candidate.kind, scope: envelope.scope.clone(),
                evidence_refs: if evidence_refs.is_empty() { None } else { Some(evidence_refs) },
                predicate: candidate.predicate.clone(), confidence: candidate.confidence,
            };
            let mut candidate_runtime = runtime.clone();
            candidate_runtime.ids = Some(vec![evidence_id, record_id]);
            let saved = self.remember_with_token(
                MemoryRememberRequest::Candidate { input }, ctx.clone(), candidate_runtime, None,
            ).await?;
            match saved.record {
                Some(record) => records.push(record),
                None => return Err(error(DomainErrorCode::MemoryLedgerUnavailable, "extracted candidate was not persisted")),
            }
        }
        if validated.rejected > 0 && validated.accepted.is_empty() {
            degraded.push("extraction-output-rejected".to_string());
        }
        Ok(MemoryCaptureResult {
            ok: true, envelope_id: envelope.id,
            candidates: validated.accepted, records, rejected: validated.rejected, degraded,
        })
    }

    /// Rust-owned background pass for a leased consolidate job: reads the captured envelope and
    /// active commitments in its scope, optionally asks the host MemoryModels port for bounded
    /// synthesis, validates it and persists only a derived consolidation artifact.
    pub async fn consolidate_background_local(
        &self, request: MemoryBackgroundRunRequest, ctx: CallCtx, runtime: CallRuntime, token: Option<u32>,
    ) -> Result<MemoryConsolidateResult, DomainErrorInfo> {
        match self.run_background_job(request, ctx, runtime, token, None::<&NoModels>, MemoryBackgroundJobKind::Consolidate).await? {
            BackgroundJobOutcome::Consolidated(value) => Ok(value),
            _ => Err(error(DomainErrorCode::Internal, "memory core worker returned an unexpected reply")),
        }
    }

    pub async fn consolidate_background_with_models<M: MemoryModels + Send + Sync>(
        &self, request: MemoryBackgroundRunRequest, ctx: CallCtx, runtime: CallRuntime, token: Option<u32>, models: &M,
    ) -> Result<MemoryConsolidateResult, DomainErrorInfo> {
        match self.run_background_job(request, ctx, runtime, token, Some(models), MemoryBackgroundJobKind::Consolidate).await? {
            BackgroundJobOutcome::Consolidated(value) => Ok(value),
            _ => Err(error(DomainErrorCode::Internal, "memory core worker returned an unexpected reply")),
        }
    }

    /// Rust-owned background pass for a leased reflect job. It records a derived reflection episode
    /// (mode/trigger background) and never writes evidence or active commitments.
    pub async fn reflect_background_local(
        &self, request: MemoryBackgroundRunRequest, ctx: CallCtx, runtime: CallRuntime, token: Option<u32>,
    ) -> Result<MemoryReflectResult, DomainErrorInfo> {
        match self.run_background_job(request, ctx, runtime, token, None::<&NoModels>, MemoryBackgroundJobKind::Reflect).await? {
            BackgroundJobOutcome::Reflected(value) => Ok(value),
            _ => Err(error(DomainErrorCode::Internal, "memory core worker returned an unexpected reply")),
        }
    }

    pub async fn reflect_background_with_models<M: MemoryModels + Send + Sync>(
        &self, request: MemoryBackgroundRunRequest, ctx: CallCtx, runtime: CallRuntime, token: Option<u32>, models: &M,
    ) -> Result<MemoryReflectResult, DomainErrorInfo> {
        match self.run_background_job(request, ctx, runtime, token, Some(models), MemoryBackgroundJobKind::Reflect).await? {
            BackgroundJobOutcome::Reflected(value) => Ok(value),
            _ => Err(error(DomainErrorCode::Internal, "memory core worker returned an unexpected reply")),
        }
    }

    async fn run_background_job<M: MemoryModels + Send + Sync>(
        &self,
        request: MemoryBackgroundRunRequest,
        ctx: CallCtx,
        runtime: CallRuntime,
        token: Option<u32>,
        models: Option<&M>,
        expected: MemoryBackgroundJobKind,
    ) -> Result<BackgroundJobOutcome, DomainErrorInfo> {
        validate_ctx(&ctx)?;
        if request.job_id.trim().is_empty() || request.worker_id.trim().is_empty() || request.lease_token.trim().is_empty() {
            return Err(error::invalid("jobId, workerId and leaseToken must be non-empty bounded strings"));
        }
        let hard_deadline = deadline_from_ctx(&ctx)?;
        let _guard = self.core.begin()?;
        let _registration = self.core.register_cancel(token);
        let cancel = self.core.cancel_flag(token);
        let now_dt = runtime.clock_now()?;
        let now = timeutil::format_iso(now_dt);

        let fetched = self.background_with_token(
            MemoryBackgroundRequest::Get { id: request.job_id.clone() },
            ctx.clone(), runtime.clone(), None,
        ).await?;
        let job = fetched.job.ok_or_else(|| error(DomainErrorCode::MemoryNotFound, "durable work item was not found"))?;
        crate::background_jobs::validate_run_lease(&job, &request, expected, now_dt)?;
        let envelope_id = crate::background_jobs::payload_envelope_id(&job)?;
        let envelope_reply = self.govern_with_token(
            MemoryGovernRequest::GetEnvelope { id: envelope_id.clone() },
            ctx.clone(), runtime.clone(), None,
        ).await?;
        let envelope = crate::model_orchestration::parse_capture_envelope(
            envelope_reply.data.as_ref().unwrap_or(&serde_json::Value::Null),
        )?;
        if !crate::scopes::actor_authorizes(&ctx.actor, &envelope.scope) {
            return Err(error(DomainErrorCode::Forbidden, "background job scope is not authorized"));
        }
        let consolidate = expected == MemoryBackgroundJobKind::Consolidate;
        let (max_records, max_chars) = if consolidate {
            (crate::background_jobs::CONSOLIDATION_MAX_RECORDS, crate::background_jobs::CONSOLIDATION_MAX_CHARS)
        } else {
            (crate::background_jobs::BACKGROUND_REFLECT_MAX_RECORDS, crate::background_jobs::BACKGROUND_REFLECT_MAX_CHARS)
        };
        let mut degraded: Vec<String> = Vec::new();
        let mut records: Vec<crate::background_jobs::BackgroundRecord> = Vec::new();
        if envelope.stale || envelope.retention_status != "active" {
            degraded.push("envelope-not-active".to_string());
        } else {
            let query = crate::background_jobs::envelope_query(&envelope);
            if query.trim().is_empty() {
                degraded.push("envelope-empty".to_string());
            } else {
                let recall_request = MemoryRecallRequest {
                    query: query.clone(),
                    scopes: Some(vec![envelope.scope.clone()]),
                    kinds: None,
                    statuses: Some(vec![MemoryStatus::Active]),
                    include_history: Some(false),
                    limit: Some((max_records as u32) * 2),
                    max_chars: Some(100_000),
                    deep: Some(false),
                    as_of: Some(now.clone()),
        session_id: None,
    };
                match self.recall_with_token(recall_request, ctx.clone(), runtime.clone(), None).await {
                    Ok(result) => crate::background_jobs::collect_records(result.items, &mut records, &mut degraded, max_records),
                    Err(err) => {
                        if matches!(err.code, DomainErrorCode::Cancelled | DomainErrorCode::DeadlineExceeded) { return Err(err); }
                        degraded.push("recall-failed".to_string());
                    }
                }
            }
        }
        let mut llm_calls = 0u32;
        let mut model_name: Option<String> = None;
        let mut provider: Option<String> = None;
        let mut input_tokens: Option<u64> = None;
        let mut output_tokens: Option<u64> = None;
        let mut total_tokens: Option<u64> = None;
        let mut synthesis_text = String::new();
        if records.is_empty() {
            if !degraded.iter().any(|reason| reason == "envelope-not-active" || reason == "envelope-empty") {
                degraded.push("no-context-llm-skipped".to_string());
            }
        } else if let Some(models) = models {
            let operation = if consolidate { "consolidate" } else { "reflect" };
            let synthesis_request = crate::background_jobs::synthesis_request(operation, &records, &envelope.scope, max_chars);
            let soft_deadline = Utc::now() + ChronoDuration::milliseconds(15_000);
            let effective_deadline = earlier(Some(soft_deadline), hard_deadline).unwrap_or(soft_deadline);
            match wait_with_budget(models.synthesize(synthesis_request, ctx.clone()), cancel.clone(), effective_deadline).await {
                Await::Done(Ok(result)) => {
                    synthesis_text = crate::background_jobs::validate_synthesis_text(&result.text, &records, max_chars)?;
                    llm_calls = 1;
                    model_name = result.model;
                    provider = result.provider;
                    input_tokens = result.input_tokens;
                    output_tokens = result.output_tokens;
                    total_tokens = result.total_tokens;
                }
                Await::Done(Err(err)) => {
                    if matches!(err.code, DomainErrorCode::Cancelled | DomainErrorCode::DeadlineExceeded) { return Err(err); }
                    return Err(error(DomainErrorCode::HostPortFailed, "memory synthesis model failed"));
                }
                Await::Cancelled => return Err(cancelled_error()),
                Await::TimedOut => {
                    if hard_deadline.is_some_and(|hard| Utc::now() >= hard) { return Err(deadline_error()); }
                    return Err(error(DomainErrorCode::HostPortFailed, "memory synthesis model timed out"));
                }
            }
        } else {
            synthesis_text = crate::background_jobs::local_synthesis(&records, max_chars);
            degraded.push("llm-runtime-unavailable".to_string());
        }
        let citations: Vec<MemoryReflectionCitation> = records.iter().map(|record| MemoryReflectionCitation {
            memory_id: record.memory_id.clone(),
            version_id: record.version_id.clone(),
            evidence_id: record.evidence_id.clone(),
            kind: Some(record.kind.clone()),
            status: Some(record.status.clone()),
            scope: Some(record.scope.clone()),
        }).collect();
        if consolidate {
            let input_refs = records.iter().map(|record| MemoryConsolidationInputRef {
                id: record.memory_id.clone(), updated_at: record.updated_at.clone(),
            }).collect();
            let session_id = bounded_text(
                if envelope.source_id.trim().is_empty() { &envelope.id } else { &envelope.source_id }, 128,
            );
            let input = crate::background_jobs::ConsolidateCommitInput {
                request, envelope_id: envelope_id.clone(), session_id, citations, input_refs,
                summary: synthesis_text, degraded, llm_calls, model: model_name, provider,
                input_tokens, output_tokens, total_tokens,
            };
            let control = JobControl { cancel: cancel.clone(), deadline_at: hard_deadline };
            let reply = self.submit_write(
                WriteCommand::BackgroundConsolidateCommit { input, ctx: ctx.clone(), runtime: runtime.clone() }, control,
            ).await?;
            match reply {
                WriteReply::Consolidate(value) => Ok(BackgroundJobOutcome::Consolidated(value)),
                _ => Err(error(DomainErrorCode::Internal, "memory core worker returned an unexpected reply")),
            }
        } else {
            let input = crate::background_jobs::ReflectCommitInput {
                request, scope: envelope.scope.clone(), query: crate::background_jobs::envelope_query(&envelope),
                citations, synthesis: synthesis_text, degraded, llm_calls, model: model_name, provider,
                input_tokens, output_tokens, total_tokens,
            };
            let control = JobControl { cancel: cancel.clone(), deadline_at: hard_deadline };
            let reply = self.submit_write(
                WriteCommand::BackgroundReflectCommit { input, ctx: ctx.clone(), runtime: runtime.clone() }, control,
            ).await?;
            match reply {
                WriteReply::Reflect(value) => Ok(BackgroundJobOutcome::Reflected(value)),
                _ => Err(error(DomainErrorCode::Internal, "memory core worker returned an unexpected reply")),
            }
        }
    }

    pub async fn maintain_with_models<M: MemoryModels + Send + Sync>(
        &self,
        request: MemoryMaintainRequest,
        ctx: CallCtx,
        runtime: CallRuntime,
        token: Option<u32>,
        models: &M,
    ) -> Result<MemoryMaintainResult, DomainErrorInfo> {
        self.maintain_internal(request, ctx, runtime, token, Some(models))
            .await
    }
    async fn maintain_internal<M: MemoryModels + Send + Sync>(
        &self, request: MemoryMaintainRequest, ctx: CallCtx, runtime: CallRuntime, token: Option<u32>, models: Option<&M>,
    ) -> Result<MemoryMaintainResult, DomainErrorInfo> {
        validate_ctx(&ctx)?;
        let deadline_at = deadline_from_ctx(&ctx)?;
        let guard = self.core.begin()?;
        let registration = self.core.register_cancel(token);
        let cancel = self.core.cancel_flag(token);
        let control = JobControl { cancel: cancel.clone(), deadline_at };
        let action = request.action;
        match action {
            MemoryMaintainAction::RebuildIndex => {
                let reply = self.submit_write(WriteCommand::Maintain { request, ctx: ctx.clone(), runtime: runtime.clone() }, control.clone()).await?;
                let mut result = match reply { WriteReply::Maintain(value) => value, _ => return Err(error(DomainErrorCode::Internal, "memory core worker returned an unexpected reply")) };
                let mut report = result.index.take().unwrap_or(MemoryIndexReport { ok: false, expected: 0, indexed: 0, missing: 0, repaired: true });
                if let (Some(models), Some(space)) = (models, runtime.embedding_space()?) {
                    let prepared = self.submit_read(ReadCommand::PrepareVectors { space: space.clone(), mode: VectorPrepareMode::Rebuild }, control.clone()).await?;
                    let items = match prepared { ReadReply::Prepared(prep) => prep.items, _ => Vec::new() };
                    let mut embedded: Vec<VectorItem> = Vec::new();
                    let mut failure: Option<String> = None;
                    for batch in items.chunks(32) {
                        let request_embed = EmbedRequest { texts: batch.iter().map(|row| row.content.clone()).collect(), model: None };
                        match await_model(models.embed(request_embed, ctx.clone()), cancel.clone(), deadline_at.unwrap_or_else(|| Utc::now() + ChronoDuration::seconds(30)), deadline_at).await {
                            Ok(embed_result) => {
                                if embed_result.model.trim() != space.model || embed_result.vectors.len() != batch.len() { failure = Some("embedding-model-mismatch".to_string()); break; }
                                let mut bad = false;
                                for (row, vector) in batch.iter().zip(embed_result.vectors.iter()) {
                                    if vector::validate_vector(vector, space.dimension).is_err() { bad = true; break; }
                                    embedded.push(VectorItem { commitment_id: row.id.clone(), content_hash: row.content_hash.clone(), vector: vector.clone() });
                                }
                                if bad { failure = Some("embedding-dimension-mismatch".to_string()); break; }
                            }
                            Err(ModelFailure::Cancelled) => return Err(cancelled_error()),
                            Err(ModelFailure::Deadline) => return Err(deadline_error()),
                            Err(ModelFailure::Degrade(_)) => { failure = Some("vector-failed".to_string()); break; }
                        }
                    }
                    if let Some(_code) = failure { report.ok = false; report.missing = items.len() as u64; }
                    else {
                        let write_now = runtime.clock_now().map(timeutil::format_iso).unwrap_or_else(|_| timeutil::now_iso());
                        let generation = vector::vector_generation(&space, &embedded, &write_now);
                        let reply = self.submit_write(WriteCommand::ReplaceVectors { space, items: embedded.clone(), generation, now: write_now }, control.clone()).await;
                        match reply {
                            Ok(WriteReply::Vectors(written)) if written.applied && written.written == embedded.len() => { report.ok = report.ok && written.written == items.len(); report.missing = items.len().saturating_sub(written.written) as u64; }
                            Ok(WriteReply::Vectors(written)) => { report.ok = false; report.missing = items.len().saturating_sub(written.written) as u64; }
                            Ok(_) => { report.ok = false; }
                            Err(err) => { if matches!(err.code, DomainErrorCode::Cancelled | DomainErrorCode::DeadlineExceeded) { return Err(err); } report.ok = false; report.missing = items.len() as u64; }
                        }
                    }
                }
                result.ok = report.ok; result.index = Some(report);
                drop(registration); drop(guard); Ok(result)
            }
            MemoryMaintainAction::VerifyIndex => {
                let reply = self.submit_read(ReadCommand::VerifyMaintenanceIndex, control).await?;
                let report = match reply { ReadReply::Index(report) => report, _ => return Err(error(DomainErrorCode::Internal, "memory core worker returned an unexpected reply")) };
                drop(registration); drop(guard);
                Ok(MemoryMaintainResult { action, ok: report.ok, status: None, retention: None, maintenance: None, index: Some(report), background: None, tombstones: None })
            }
            MemoryMaintainAction::BackgroundTombstones => {
                let reply = self.submit_read(ReadCommand::BackgroundTombstones { limit: None }, control).await?;
                let report = match reply { ReadReply::Tombstones(report) => report, _ => return Err(error(DomainErrorCode::Internal, "memory core worker returned an unexpected reply")) };
                drop(registration); drop(guard);
                Ok(MemoryMaintainResult { action, ok: true, status: None, retention: None, maintenance: None, index: None, background: None, tombstones: Some(report) })
            }
            _ => {
                let reply = self.submit_write(WriteCommand::Maintain { request, ctx, runtime }, control).await?;
                let mut value = match reply { WriteReply::Maintain(value) => value, _ => return Err(error(DomainErrorCode::Internal, "memory core worker returned an unexpected reply")) };
                if matches!(action, MemoryMaintainAction::Status) {
                    if let (Some(status), None) = (value.status.as_mut(), self.core.sqlite_vec_version.as_ref()) {
                        status.degraded.push("sqlite-vec-unavailable".to_string());
                    }
                }
                drop(registration); drop(guard); Ok(value)
            }
        }
    }
}
struct NoModels;
impl MemoryModels for NoModels {
    async fn extract_candidates(
        &self,
        _request: dsh_copilot_contracts::ports::MemoryExtractionRequest,
        _ctx: CallCtx,
    ) -> Result<dsh_copilot_contracts::ports::MemoryExtractionResult, DomainErrorInfo> {
        Err(error(
            DomainErrorCode::Unsupported,
            "memory model port is not configured",
        ))
    }
    async fn embed(
        &self,
        _request: EmbedRequest,
        _ctx: CallCtx,
    ) -> Result<dsh_copilot_contracts::ports::EmbedResult, DomainErrorInfo> {
        Err(error(
            DomainErrorCode::Unsupported,
            "memory model port is not configured",
        ))
    }
    async fn rerank(
        &self,
        _request: RerankRequest,
        _ctx: CallCtx,
    ) -> Result<dsh_copilot_contracts::ports::RerankResult, DomainErrorInfo> {
        Err(error(
            DomainErrorCode::Unsupported,
            "memory model port is not configured",
        ))
    }
}
