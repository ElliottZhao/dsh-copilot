//! Serial GPU admission, live-VRAM safety checks, idle-TTL unload and process-tree cleanup for worker runtimes.

use std::io::Read;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use dsh_copilot_contracts::core::CancelSignal;
use dsh_copilot_contracts::error::DomainErrorCode;

use crate::media::MediaError;
use super::hardware::{max_free_vram, HardwareSnapshot};

const TAIL_LIMIT: usize = 4096;

#[derive(Debug, Clone)]
pub struct RuntimeLaunchSpec {
    pub runtime_id: String,
    pub model_id: String,
    pub executable_path: PathBuf,
    pub args: Vec<String>,
    pub cwd: PathBuf,
    pub gpu_required: bool,
    pub vram_estimate_bytes: u64,
    pub vram_safety_margin_bytes: u64,
    pub idle_ttl_ms: u64,
}

#[derive(Debug, Clone, Default)]
pub struct RunResult {
    pub exit_code: Option<i32>,
    pub signal: Option<i32>,
    pub stdout_tail: String,
    pub stderr_tail: String,
    pub pid: Option<u32>,
    pub duration_ms: u64,
    pub vram_free_before_bytes: Option<u64>,
    pub vram_required_bytes: Option<u64>,
}

#[derive(Debug, Clone, Default)]
pub struct SupervisorSnapshot {
    pub state: String,
    pub pid: Option<u32>,
    pub runtime_id: Option<String>,
    pub model_id: Option<String>,
    pub last_error_code: Option<String>,
}

struct ChildState {
    child: Child,
    pid: u32,
    runtime_id: String,
    model_id: String,
    stdout: Arc<Mutex<Vec<u8>>>,
    stderr: Arc<Mutex<Vec<u8>>>,
    idle_deadline: Option<Instant>,
    idle_ttl: Duration,
}

struct Inner {
    child: Option<ChildState>,
    state: String,
    last_error_code: Option<String>,
    disposed: bool,
}

pub type HardwareReader = Box<dyn Fn() -> Option<HardwareSnapshot> + Send + Sync>;

pub struct RuntimeSupervisor {
    busy: Mutex<bool>,
    busy_cv: Condvar,
    inner: Mutex<Inner>,
    read_hardware: HardwareReader,
}

fn tail_string(buffer: &Arc<Mutex<Vec<u8>>>) -> String {
    let bytes = buffer.lock().map(|guard| guard.clone()).unwrap_or_default();
    let text = String::from_utf8_lossy(&bytes).to_string();
    if text.len() <= TAIL_LIMIT { text } else { text[text.len() - TAIL_LIMIT..].to_string() }
}

fn spawn_tail_reader<R: Read + Send + 'static>(mut pipe: R) -> (Arc<Mutex<Vec<u8>>>, std::thread::JoinHandle<()>) {
    let buffer = Arc::new(Mutex::new(Vec::new()));
    let target = buffer.clone();
    let handle = std::thread::spawn(move || {
        let mut chunk = [0u8; 8192];
        loop {
            match pipe.read(&mut chunk) { Ok(0) | Err(_) => break, Ok(count) => { if let Ok(mut guard) = target.lock() { guard.extend_from_slice(&chunk[..count]); let length = guard.len(); if length > TAIL_LIMIT * 2 { let excess = length - TAIL_LIMIT; guard.drain(..excess); } } } }
        }
    });
    (buffer, handle)
}

fn kill_tree(pid: u32) {
    #[cfg(windows)]
    {
        let _ = Command::new("taskkill").args(["/PID", &pid.to_string(), "/T", "/F"]).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).status();
    }
    #[cfg(unix)]
    {
        unsafe { libc::kill(-(pid as i32), libc::SIGKILL); libc::kill(pid as i32, libc::SIGKILL); }
    }
}

impl RuntimeSupervisor {
    pub fn new(read_hardware: HardwareReader) -> Self {
        Self { busy: Mutex::new(false), busy_cv: Condvar::new(), inner: Mutex::new(Inner { child: None, state: "idle".into(), last_error_code: None, disposed: false }), read_hardware }
    }

    fn lock_gate(&self, cancel: &CancelSignal) -> Result<(), MediaError> {
        let mut busy = self.busy.lock().map_err(|_| MediaError::new(DomainErrorCode::MediaRuntimeFailed, "runtime admission is unavailable"))?;
        while *busy {
            if cancel.is_cancelled() { return Err(MediaError::new(DomainErrorCode::MediaCancelled, "runtime admission was cancelled")); }
            let (guard, _) = self.busy_cv.wait_timeout(busy, Duration::from_millis(10)).map_err(|_| MediaError::new(DomainErrorCode::MediaRuntimeFailed, "runtime admission is unavailable"))?;
            busy = guard;
        }
        *busy = true;
        Ok(())
    }

    fn unlock_gate(&self) {
        if let Ok(mut busy) = self.busy.lock() { *busy = false; self.busy_cv.notify_all(); }
    }

    fn validate(spec: &RuntimeLaunchSpec) -> Result<(), MediaError> {
        if !spec.executable_path.is_absolute() || spec.executable_path.as_os_str().len() > 4096 { return Err(MediaError::new(DomainErrorCode::MediaRuntimeFailed, "runtime executable must be an absolute path")); }
        if spec.args.len() > 64 || spec.args.iter().any(|arg| arg.len() > 2048 || arg.contains('\0')) { return Err(MediaError::new(DomainErrorCode::MediaRuntimeFailed, "runtime arguments are invalid")); }
        if spec.idle_ttl_ms < 20 { return Err(MediaError::new(DomainErrorCode::MediaRuntimeFailed, "runtime idle TTL is invalid")); }
        Ok(())
    }

    fn check_vram(&self, spec: &RuntimeLaunchSpec) -> Result<Option<u64>, MediaError> {
        if !spec.gpu_required { return Ok(None); }
        let snapshot = (self.read_hardware)();
        let free = snapshot.as_ref().and_then(max_free_vram);
        let required = spec.vram_estimate_bytes.saturating_add(spec.vram_safety_margin_bytes);
        if free.is_none() || free.unwrap_or(0) < required {
            if let Ok(mut inner) = self.inner.lock() { inner.state = "error".into(); inner.last_error_code = Some("MEDIA_INSUFFICIENT_VRAM".into()); }
            return Err(MediaError::new(DomainErrorCode::MediaInsufficientVram, "not enough live free GPU memory for the runtime and safety margin"));
        }
        Ok(free)
    }

    fn stop_child_locked(&self, inner: &mut Inner) {
        if let Some(mut state) = inner.child.take() {
            kill_tree(state.pid);
            let _ = state.child.kill();
            let _ = state.child.wait();
        }
    }

    fn spawn_child(&self, spec: &RuntimeLaunchSpec) -> Result<ChildState, MediaError> {
        let mut command = Command::new(&spec.executable_path);
        command.args(&spec.args).current_dir(&spec.cwd).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            // Own process group: kill_tree(-pid) reaches shell wrappers and their children on Unix too.
            command.process_group(0);
        }
        let mut child = command.spawn().map_err(|_| { if let Ok(mut inner) = self.inner.lock() { inner.state = "error".into(); inner.last_error_code = Some("MEDIA_RUNTIME_FAILED".into()); } MediaError::new(DomainErrorCode::MediaRuntimeFailed, "runtime process could not be started") })?;
        let pid = child.id();
        let (stdout, _stdout_thread) = spawn_tail_reader(child.stdout.take().expect("piped stdout"));
        let (stderr, _stderr_thread) = spawn_tail_reader(child.stderr.take().expect("piped stderr"));
        Ok(ChildState { child, pid, runtime_id: spec.runtime_id.clone(), model_id: spec.model_id.clone(), stdout, stderr, idle_deadline: None, idle_ttl: Duration::from_millis(spec.idle_ttl_ms) })
    }

    /// One-shot child under serial admission with live VRAM gating and timeout/cancel tree cleanup.
    pub fn run(&self, spec: &RuntimeLaunchSpec, timeout_ms: u64, cancel: &CancelSignal) -> Result<RunResult, MediaError> {
        Self::validate(spec)?;
        self.lock_gate(cancel)?;
        let outcome = self.run_locked(spec, timeout_ms, cancel);
        self.unlock_gate();
        outcome
    }

    fn run_locked(&self, spec: &RuntimeLaunchSpec, timeout_ms: u64, cancel: &CancelSignal) -> Result<RunResult, MediaError> {
        {
            let mut inner = self.inner.lock().map_err(|_| MediaError::new(DomainErrorCode::MediaRuntimeFailed, "runtime supervisor is unavailable"))?;
            if inner.disposed { return Err(MediaError::new(DomainErrorCode::MediaCancelled, "runtime supervisor is disposed")); }
            self.stop_child_locked(&mut inner);
            inner.state = "starting".into();
            inner.last_error_code = None;
        }
        let vram_free = self.check_vram(spec)?;
        if cancel.is_cancelled() { if let Ok(mut inner) = self.inner.lock() { inner.state = "idle".into(); } return Err(MediaError::new(DomainErrorCode::MediaCancelled, "runtime command was cancelled")); }
        let started = Instant::now();
        let mut state = self.spawn_child(spec)?;
        if let Ok(mut inner) = self.inner.lock() { inner.state = "running".into(); }
        let timeout = Duration::from_millis(if timeout_ms == 0 { 30_000 } else { timeout_ms });
        loop {
            match state.child.try_wait() {
                Ok(Some(status)) => {
                    let result = RunResult {
                        exit_code: status.code(),
                        signal: None,
                        stdout_tail: tail_string(&state.stdout),
                        stderr_tail: tail_string(&state.stderr),
                        pid: Some(state.pid),
                        duration_ms: started.elapsed().as_millis() as u64,
                        vram_free_before_bytes: vram_free,
                        vram_required_bytes: spec.gpu_required.then(|| spec.vram_estimate_bytes.saturating_add(spec.vram_safety_margin_bytes)),
                    };
                    if let Ok(mut inner) = self.inner.lock() { inner.state = "idle".into(); }
                    return Ok(result);
                }
                Ok(None) => {}
                Err(_) => { kill_tree(state.pid); let _ = state.child.kill(); let _ = state.child.wait(); if let Ok(mut inner) = self.inner.lock() { inner.state = "error".into(); inner.last_error_code = Some("MEDIA_RUNTIME_FAILED".into()); } return Err(MediaError::new(DomainErrorCode::MediaRuntimeFailed, "runtime process could not be observed")); }
            }
            if cancel.is_cancelled() { kill_tree(state.pid); let _ = state.child.kill(); let _ = state.child.wait(); if let Ok(mut inner) = self.inner.lock() { inner.state = "idle".into(); } return Err(MediaError::new(DomainErrorCode::MediaCancelled, "runtime command was cancelled")); }
            if started.elapsed() >= timeout { kill_tree(state.pid); let _ = state.child.kill(); let _ = state.child.wait(); if let Ok(mut inner) = self.inner.lock() { inner.state = "idle".into(); } return Err(MediaError::new(DomainErrorCode::MediaTimeout, "runtime command exceeded its timeout")); }
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    /// Acquire the single serial slot and keep one child loaded until release() + idle TTL.
    pub fn acquire(&self, spec: &RuntimeLaunchSpec, cancel: &CancelSignal) -> Result<RuntimeLease, MediaError> {
        Self::validate(spec)?;
        self.lock_gate(cancel)?;
        let outcome = self.acquire_locked(spec, cancel);
        if outcome.is_err() { self.unlock_gate(); }
        outcome
    }

    fn acquire_locked(&self, spec: &RuntimeLaunchSpec, cancel: &CancelSignal) -> Result<RuntimeLease, MediaError> {
        let reuse = {
            let mut inner = self.inner.lock().map_err(|_| MediaError::new(DomainErrorCode::MediaRuntimeFailed, "runtime supervisor is unavailable"))?;
            if inner.disposed { return Err(MediaError::new(DomainErrorCode::MediaCancelled, "runtime supervisor is disposed")); }
            let same = inner.child.as_ref().is_some_and(|child| child.runtime_id == spec.runtime_id && child.model_id == spec.model_id);
            if same {
                if let Some(child) = inner.child.as_mut() { child.idle_deadline = None; }
                Some(inner.child.as_ref().map(|child| child.pid).unwrap_or(0))
            } else { self.stop_child_locked(&mut inner); None }
        };
        if reuse.is_none() {
            self.check_vram(spec)?;
            if cancel.is_cancelled() { return Err(MediaError::new(DomainErrorCode::MediaCancelled, "runtime admission was cancelled")); }
            let state = self.spawn_child(spec)?;
            let pid = state.pid;
            let mut inner = self.inner.lock().map_err(|_| MediaError::new(DomainErrorCode::MediaRuntimeFailed, "runtime supervisor is unavailable"))?;
            inner.child = Some(state); inner.state = "running".into(); inner.last_error_code = None;
            return Ok(RuntimeLease { pid: Some(pid) });
        }
        if spec.gpu_required { self.check_vram(spec)?; }
        if let Ok(mut inner) = self.inner.lock() { inner.state = "running".into(); }
        Ok(RuntimeLease { pid: reuse })
    }

    /// The caller is done with a lease: keep the child until its idle TTL expires.
    pub fn release(&self, lease: RuntimeLease) {
        let _ = lease;
        if let Ok(mut inner) = self.inner.lock() {
            if let Some(child) = inner.child.as_mut() { child.idle_deadline = Some(Instant::now() + child.idle_ttl); }
        }
        self.unlock_gate();
    }

    /// Reclaim an idle child whose TTL expired. Returns true when a child was terminated.
    pub fn tick_idle(&self) -> bool {
        let mut inner = match self.inner.lock() { Ok(inner) => inner, Err(_) => return false };
        let now = Instant::now();
        let due = inner.child.as_ref().and_then(|child| child.idle_deadline).is_some_and(|at| now >= at);
        if !due { return false; }
        self.stop_child_locked(&mut inner); inner.state = "idle".into(); true
    }

    pub fn unload(&self) {
        if let Ok(mut inner) = self.inner.lock() { self.stop_child_locked(&mut inner); if !inner.disposed { inner.state = "idle".into(); } }
    }

    pub fn dispose(&self) {
        if let Ok(mut inner) = self.inner.lock() { inner.disposed = true; self.stop_child_locked(&mut inner); inner.state = "disposed".into(); }
        self.unlock_gate();
    }

    pub fn snapshot(&self) -> SupervisorSnapshot {
        match self.inner.lock() {
            Ok(inner) => SupervisorSnapshot { state: inner.state.clone(), pid: inner.child.as_ref().map(|child| child.pid), runtime_id: inner.child.as_ref().map(|child| child.runtime_id.clone()), model_id: inner.child.as_ref().map(|child| child.model_id.clone()), last_error_code: inner.last_error_code.clone() },
            Err(_) => SupervisorSnapshot::default(),
        }
    }
}

#[derive(Debug, Clone, Copy)]
pub struct RuntimeLease { pub pid: Option<u32> }
