//! Worker ownership for the native memory core: one serialized writer thread, a bounded read pool, and lifecycle gating.
use crate::error::{self, closed, error};
use crate::migrations;
use crate::runtime::{CallRuntime, JobControl, OpenOptions, deadline_from_ctx};
use dsh_copilot_contracts::background::{MemoryBackgroundRequest, MemoryBackgroundResult, MemoryOutboxRequest, MemoryOutboxResult};
use dsh_copilot_contracts::core::CallCtx;
use dsh_copilot_contracts::error::{DomainErrorCode, DomainErrorInfo};
use dsh_copilot_contracts::memory::{
    MemoryGovernRequest, MemoryGovernResult, MemoryIngestRequest, MemoryIngestResult, MemoryMaintainRequest,
    MemoryMaintainResult, MemoryRecallRequest, MemoryRecallResult, MemoryRememberRequest, MemoryRememberResult,
    MemoryTransferRequest, MemoryTransferResult,
};
use fs2::FileExt;
use dsh_copilot_contracts::portability::{MemoryTransferStreamRequest, MemoryTransferStreamResult};
use rusqlite::{Connection, OpenFlags};
use std::collections::{HashMap, HashSet};
use std::fs::{File, OpenOptions as FsOpenOptions};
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

pub(crate) enum WriteCommand {
    Ingest { request: MemoryIngestRequest, ctx: CallCtx, runtime: CallRuntime },
    Remember { request: MemoryRememberRequest, ctx: CallCtx, runtime: CallRuntime },
    Govern { request: MemoryGovernRequest, ctx: CallCtx, runtime: CallRuntime },
    Transfer { request: MemoryTransferRequest, ctx: CallCtx, runtime: CallRuntime },
    Maintain { request: MemoryMaintainRequest, ctx: CallCtx, runtime: CallRuntime },
    TransferStream { request: MemoryTransferStreamRequest, ctx: CallCtx, runtime: CallRuntime },
    Background { request: MemoryBackgroundRequest, ctx: CallCtx, runtime: CallRuntime },
    Outbox { request: MemoryOutboxRequest, ctx: CallCtx, runtime: CallRuntime },
}

enum WriteReply {
    Ingest(MemoryIngestResult),
    Remember(MemoryRememberResult),
    Govern(MemoryGovernResult),
    Transfer(MemoryTransferResult),
    Maintain(MemoryMaintainResult),
    TransferStream(MemoryTransferStreamResult),
    Background(MemoryBackgroundResult),
    Outbox(MemoryOutboxResult),
}

struct WriteJob {
    command: WriteCommand,
    control: JobControl,
    reply: tokio::sync::oneshot::Sender<Result<WriteReply, DomainErrorInfo>>,
}

struct ReadJob {
    request: MemoryRecallRequest,
    ctx: CallCtx,
    runtime: CallRuntime,
    control: JobControl,
    reply: tokio::sync::oneshot::Sender<Result<MemoryRecallResult, DomainErrorInfo>>,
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
        tx.send(job).map_err(|_| error(DomainErrorCode::Internal, "memory core worker is unavailable"))
    }

    fn send_read(&self, job: ReadJob) -> Result<(), DomainErrorInfo> {
        let guard = self.reader_tx.lock().expect("reader sender mutex");
        let Some(tx) = guard.as_ref() else {
            return Err(closed());
        };
        tx.send(job).map_err(|_| error(DomainErrorCode::Internal, "memory core worker is unavailable"))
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
        CancelRegistration { core: self.clone(), token }
    }

    fn cancel_flag(&self, token: Option<u32>) -> Arc<AtomicBool> {
        match token {
            Some(token) => self.cancel.lock().expect("cancel mutex").active.get(&token).cloned().unwrap_or_else(|| Arc::new(AtomicBool::new(false))),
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
        // Closing the channel lets the writer drain nothing else (in_flight is zero) and exit.
        self.writer_tx.lock().expect("writer sender mutex").take();
        if let Some(handle) = self.writer_handle.lock().expect("writer handle mutex").take() {
            let _ = handle.join();
        }
        self.reader_tx.lock().expect("reader sender mutex").take();
        let handles = std::mem::take(&mut *self.reader_handles.lock().expect("reader handles mutex"));
        for handle in handles {
            let _ = handle.join();
        }
        self.lock_file.lock().expect("lock file mutex").take();
        open_paths().lock().expect("open paths mutex").remove(&self.registry_key);
    }

    fn open_blocking(path: PathBuf, options: OpenOptions) -> Result<Arc<Core>, DomainErrorInfo> {
        let (busy_timeout_ms, readers) = options.normalized();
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
        let outcome = Self::open_inner(&absolute, key.clone(), busy_timeout_ms, readers);
        match outcome {
            Ok(core) => Ok(Arc::new(core)),
            Err(failure) => {
                open_paths().lock().expect("open paths mutex").remove(&key);
                Err(failure)
            }
        }
    }

    fn open_inner(absolute: &Path, key: String, busy_timeout_ms: u64, readers: usize) -> Result<Core, DomainErrorInfo> {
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
            Err(_) => return Err(error::ledger_unavailable("memory ledger lock is unavailable")),
        }
        let flags = OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_CREATE | OpenFlags::SQLITE_OPEN_NO_MUTEX;
        let mut conn = Connection::open_with_flags(absolute, flags)
            .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger open failed"))?;
        conn.busy_timeout(Duration::from_millis(busy_timeout_ms))
            .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger open failed"))?;
        let mode: String = conn
            .query_row("PRAGMA journal_mode = WAL", [], |row| row.get(0))
            .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger open failed"))?;
        if !mode.eq_ignore_ascii_case("wal") {
            return Err(error::ledger_unavailable("memory ledger requires write-ahead logging"));
        }
        let pragmas = format!(
            "PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = {busy_timeout_ms}; \
             PRAGMA secure_delete = ON; PRAGMA wal_autocheckpoint = 512;"
        );
        conn.execute_batch(&pragmas)
            .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger open failed"))?;
        let secure: i64 = conn
            .query_row("PRAGMA secure_delete", [], |row| row.get(0))
            .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger open failed"))?;
        if secure != 1 {
            return Err(error::ledger_unavailable("memory ledger secure delete is unavailable"));
        }
        migrations::migrate(&mut conn)?;
        let version = migrations::schema_version(&conn)?;
        crate::store::ensure_aux_schema(&conn)?;

        let mut reader_connections = Vec::with_capacity(readers);
        for _ in 0..readers {
            let reader = Connection::open_with_flags(
                absolute,
                OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
            )
            .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger read connection failed"))?;
            reader
                .busy_timeout(Duration::from_millis(busy_timeout_ms))
                .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger read connection failed"))?;
            reader
                .execute_batch("PRAGMA query_only = ON; PRAGMA foreign_keys = ON;")
                .map_err(|err| error::sqlite_failure(&err, DomainErrorCode::MemoryLedgerUnavailable, "memory ledger read connection failed"))?;
            reader_connections.push(reader);
        }

        let (writer_tx, writer_rx) = mpsc::channel::<WriteJob>();
        let writer_handle = thread::Builder::new()
            .name("dsh-memory-writer".to_string())
            .spawn(move || writer_loop(conn, writer_rx))
            .map_err(|_| error(DomainErrorCode::Internal, "memory core worker failed to start"))?;
        let (reader_tx, reader_rx) = mpsc::channel::<ReadJob>();
        let shared_rx = Arc::new(Mutex::new(reader_rx));
        let mut reader_handles = Vec::with_capacity(reader_connections.len());
        for reader in reader_connections {
            let rx = shared_rx.clone();
            let handle = thread::Builder::new()
                .name("dsh-memory-reader".to_string())
                .spawn(move || reader_loop(reader, rx))
                .map_err(|_| error(DomainErrorCode::Internal, "memory core reader failed to start"))?;
            reader_handles.push(handle);
        }

        Ok(Core {
            state: Mutex::new(Lifecycle { phase: Phase::Open, in_flight: 0, closer: false }),
            cv: Condvar::new(),
            cancel: Mutex::new(CancelState { active: HashMap::new(), pre_cancelled: HashSet::new() }),
            writer_tx: Mutex::new(Some(writer_tx)),
            reader_tx: Mutex::new(Some(reader_tx)),
            writer_handle: Mutex::new(Some(writer_handle)),
            reader_handles: Mutex::new(reader_handles),
            lock_file: Mutex::new(Some(lock_file)),
            registry_key: key,
            schema_version: version,
        })
    }
}

impl Drop for Core {
    fn drop(&mut self) {
        self.shutdown_workers();
    }
}

fn writer_loop(mut conn: Connection, rx: Receiver<WriteJob>) {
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
                    crate::governance::transitions::execute_govern(&mut conn, request, &ctx, runtime, &control).map(WriteReply::Govern)
                }
                WriteCommand::Transfer { request, ctx, runtime } => {
                    crate::transfer::execute_transfer(&mut conn, request, &ctx, runtime, &control).map(WriteReply::Transfer)
                }
                WriteCommand::Maintain { request, ctx, runtime } => {
                    crate::maintenance::execute_maintain(&mut conn, request, &ctx, runtime, &control).map(WriteReply::Maintain)
                }
                WriteCommand::TransferStream { request, ctx, runtime } => {
                    crate::transfer_stream::execute_transfer_stream(&mut conn, request, &ctx, runtime, &control).map(WriteReply::TransferStream)
                }
                WriteCommand::Background { request, ctx, runtime } => {
                    crate::background::execute_background(&mut conn, request, &ctx, runtime, &control).map(WriteReply::Background)
                }
                WriteCommand::Outbox { request, ctx, runtime } => {
                    crate::background::execute_outbox(&mut conn, request, &ctx, runtime, &control).map(WriteReply::Outbox)
                }
            }
        }));
        let result = match outcome {
            Ok(result) => result,
            Err(_) => Err(error(DomainErrorCode::Internal, "memory core operation failed")),
        };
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
        let Ok(job) = job else { break; };
        let ReadJob { request, ctx, runtime, control, reply } = job;
        let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| -> Result<MemoryRecallResult, DomainErrorInfo> {
            control.checkpoint()?;
            crate::recall::execute_recall(&conn, request, &ctx, &runtime, &control)
        }));
        let result = match outcome {
            Ok(result) => result,
            Err(_) => Err(error(DomainErrorCode::Internal, "memory core operation failed")),
        };
        let _ = reply.send(result);
    }
}

fn validate_ctx(ctx: &CallCtx) -> Result<(), DomainErrorInfo> {
    if ctx.actor.principal.id.trim().is_empty() {
        return Err(error(DomainErrorCode::Unauthenticated, "actor principal is required"));
    }
    if ctx.request_id.trim().is_empty() || ctx.request_id.len() > 256 {
        return Err(error(DomainErrorCode::InvalidInput, "requestId must be a non-empty bounded string"));
    }
    for scope in &ctx.actor.scopes {
        if scope.id.trim().is_empty() || scope.id.len() > 512 {
            return Err(error::invalid("actor scope id must be a non-empty bounded string"));
        }
    }
    Ok(())
}

pub struct MemoryEngine {
    core: Arc<Core>,
}

impl MemoryEngine {
    pub async fn open(path: impl AsRef<Path>, options: OpenOptions) -> Result<Self, DomainErrorInfo> {
        let path = path.as_ref().to_path_buf();
        let core = tokio::task::spawn_blocking(move || {
            std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| Core::open_blocking(path, options)))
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
                .unwrap_or_else(|_| Err(error(DomainErrorCode::Internal, "memory core close failed")))
        })
            .await
            .map_err(|_| error(DomainErrorCode::Internal, "memory core close failed"))?
    }

    pub async fn ingest(&self, request: MemoryIngestRequest, ctx: CallCtx, runtime: CallRuntime) -> Result<MemoryIngestResult, DomainErrorInfo> {
        self.ingest_with_token(request, ctx, runtime, None).await
    }

    pub async fn ingest_with_token(&self, request: MemoryIngestRequest, ctx: CallCtx, runtime: CallRuntime, token: Option<u32>) -> Result<MemoryIngestResult, DomainErrorInfo> {
        validate_ctx(&ctx)?;
        let deadline_at = deadline_from_ctx(&ctx)?;
        let guard = self.core.begin()?;
        let registration = self.core.register_cancel(token);
        let cancel = self.core.cancel_flag(token);
        let (reply_tx, reply_rx) = tokio::sync::oneshot::channel();
        self.core.send_write(WriteJob {
            command: WriteCommand::Ingest { request, ctx, runtime },
            control: JobControl { cancel, deadline_at },
            reply: reply_tx,
        })?;
        let reply = reply_rx.await.map_err(|_| error(DomainErrorCode::Internal, "memory core worker is unavailable"))?;
        let result = match reply? {
            WriteReply::Ingest(value) => value,
            _ => return Err(error(DomainErrorCode::Internal, "memory core worker returned an unexpected reply")),
        };
        drop(registration);
        drop(guard);
        Ok(result)
    }

    pub async fn remember(&self, request: MemoryRememberRequest, ctx: CallCtx, runtime: CallRuntime) -> Result<MemoryRememberResult, DomainErrorInfo> {
        self.remember_with_token(request, ctx, runtime, None).await
    }

    pub async fn remember_with_token(&self, request: MemoryRememberRequest, ctx: CallCtx, runtime: CallRuntime, token: Option<u32>) -> Result<MemoryRememberResult, DomainErrorInfo> {
        validate_ctx(&ctx)?;
        let deadline_at = deadline_from_ctx(&ctx)?;
        let guard = self.core.begin()?;
        let registration = self.core.register_cancel(token);
        let cancel = self.core.cancel_flag(token);
        let (reply_tx, reply_rx) = tokio::sync::oneshot::channel();
        self.core.send_write(WriteJob {
            command: WriteCommand::Remember { request, ctx, runtime },
            control: JobControl { cancel, deadline_at },
            reply: reply_tx,
        })?;
        let reply = reply_rx.await.map_err(|_| error(DomainErrorCode::Internal, "memory core worker is unavailable"))?;
        let result = match reply? {
            WriteReply::Remember(value) => value,
            _ => return Err(error(DomainErrorCode::Internal, "memory core worker returned an unexpected reply")),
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

    pub async fn transfer(&self, request: MemoryTransferRequest, ctx: CallCtx, runtime: CallRuntime) -> Result<MemoryTransferResult, DomainErrorInfo> {
        self.transfer_with_token(request, ctx, runtime, None).await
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
        self.maintain_with_token(request, ctx, runtime, None).await
    }

    pub async fn maintain_with_token(&self, request: MemoryMaintainRequest, ctx: CallCtx, runtime: CallRuntime, token: Option<u32>) -> Result<MemoryMaintainResult, DomainErrorInfo> {
        validate_ctx(&ctx)?;
        let deadline_at = deadline_from_ctx(&ctx)?;
        let guard = self.core.begin()?;
        let registration = self.core.register_cancel(token);
        let cancel = self.core.cancel_flag(token);
        let (reply_tx, reply_rx) = tokio::sync::oneshot::channel();
        self.core.send_write(WriteJob {
            command: WriteCommand::Maintain { request, ctx, runtime },
            control: JobControl { cancel, deadline_at },
            reply: reply_tx,
        })?;
        let reply = reply_rx.await.map_err(|_| error(DomainErrorCode::Internal, "memory core worker is unavailable"))?;
        let result = match reply? {
            WriteReply::Maintain(value) => value,
            _ => return Err(error(DomainErrorCode::Internal, "memory core worker returned an unexpected reply")),
        };
        drop(registration);
        drop(guard);
        Ok(result)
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

    pub async fn recall(&self, request: MemoryRecallRequest, ctx: CallCtx, runtime: CallRuntime) -> Result<MemoryRecallResult, DomainErrorInfo> {
        self.recall_with_token(request, ctx, runtime, None).await
    }

    pub async fn recall_with_token(&self, request: MemoryRecallRequest, ctx: CallCtx, runtime: CallRuntime, token: Option<u32>) -> Result<MemoryRecallResult, DomainErrorInfo> {
        validate_ctx(&ctx)?;
        let deadline_at = deadline_from_ctx(&ctx)?;
        let guard = self.core.begin()?;
        let registration = self.core.register_cancel(token);
        let cancel = self.core.cancel_flag(token);
        let (reply_tx, reply_rx) = tokio::sync::oneshot::channel();
        self.core.send_read(ReadJob {
            request,
            ctx,
            runtime,
            control: JobControl { cancel, deadline_at },
            reply: reply_tx,
        })?;
        let reply = reply_rx.await.map_err(|_| error(DomainErrorCode::Internal, "memory core worker is unavailable"))?;
        drop(registration);
        drop(guard);
        reply
    }
}
