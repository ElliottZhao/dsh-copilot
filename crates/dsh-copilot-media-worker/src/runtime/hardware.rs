//! Read-only hardware probe for the worker-owned runtime: RAM, plugin-data disk and optional NVIDIA GPU facts.

use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::time::{Duration, Instant};

use chrono::{SecondsFormat, Utc};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GpuInfo {
    pub index: u32,
    pub name: String,
    pub total_vram_bytes: Option<u64>,
    pub free_vram_bytes: Option<u64>,
    pub used_vram_bytes: Option<u64>,
    pub driver_version: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HardwareSnapshot {
    pub probed_at: String,
    pub platform: String,
    pub arch: String,
    pub ram_total_bytes: u64,
    pub ram_free_bytes: u64,
    pub disk_total_bytes: Option<u64>,
    pub disk_free_bytes: Option<u64>,
    pub gpus: Vec<GpuInfo>,
    pub gpu_status: String,
    pub gpu_backend: String,
    pub gpu_error_code: Option<String>,
}

pub trait HardwareProbe: Send + Sync {
    fn probe(&self, data_dir: &Path, timeout_ms: u64) -> Option<HardwareSnapshot>;
}

pub struct SystemHardwareProbe {
    pub nvidia_smi: Option<PathBuf>,
}

impl Default for SystemHardwareProbe {
    fn default() -> Self {
        Self { nvidia_smi: std::env::var_os("DSH_MEDIA_NVIDIA_SMI").filter(|value| !value.is_empty()).map(PathBuf::from) }
    }
}

impl HardwareProbe for SystemHardwareProbe {
    fn probe(&self, data_dir: &Path, timeout_ms: u64) -> Option<HardwareSnapshot> {
        Some(probe_system(data_dir, self.nvidia_smi.as_deref(), timeout_ms))
    }
}

fn mib_to_bytes(mib: f64) -> Option<u64> {
    if mib.is_finite() && mib >= 0.0 { Some((mib * 1024.0 * 1024.0).round() as u64) } else { None }
}

/// Parse one nvidia-smi CSV line: index, name, total MiB, free MiB, used MiB, driver version.
pub fn parse_nvidia_smi_csv(output: &str) -> Vec<GpuInfo> {
    let mut gpus = Vec::new();
    for raw_line in output.lines() {
        let line = raw_line.trim();
        if line.is_empty() { continue; }
        let fields: Vec<&str> = line.split(',').map(str::trim).collect();
        if fields.len() < 3 { continue; }
        let Ok(index) = fields[0].parse::<u32>() else { continue; };
        let total = fields[2].parse::<f64>().ok().and_then(mib_to_bytes);
        let free = fields.get(3).and_then(|value| value.parse::<f64>().ok()).and_then(mib_to_bytes);
        let used = fields.get(4).and_then(|value| value.parse::<f64>().ok()).and_then(mib_to_bytes);
        let driver = fields.get(5).filter(|value| !value.is_empty()).map(|value| value.to_string());
        gpus.push(GpuInfo { index, name: fields[1].to_string(), total_vram_bytes: total, free_vram_bytes: free, used_vram_bytes: used, driver_version: driver });
    }
    gpus
}

/// The largest live free-VRAM reading across available GPUs, or None when no GPU is observable.
pub fn max_free_vram(snapshot: &HardwareSnapshot) -> Option<u64> {
    if snapshot.gpu_status != "available" { return None; }
    snapshot.gpus.iter().filter_map(|gpu| gpu.free_vram_bytes).max()
}

pub fn resolve_nvidia_smi(explicit: Option<&Path>) -> Option<PathBuf> {
    if let Some(path) = explicit { return path.is_file().then(|| path.to_path_buf()); }
    let names: [&str; 1] = ["nvidia-smi"];
    if let Some(paths) = std::env::var_os("PATH") {
        for directory in std::env::split_paths(&paths) {
            for name in names {
                let candidate = directory.join(if cfg!(windows) { format!("{name}.exe") } else { name.to_string() });
                if candidate.is_file() { return Some(candidate); }
            }
        }
    }
    if cfg!(windows) {
        let root = std::env::var_os("SystemRoot").map(PathBuf::from).unwrap_or_else(|| PathBuf::from("C:/Windows"));
        let candidate = root.join("System32").join("nvidia-smi.exe");
        if candidate.is_file() { return Some(candidate); }
    }
    None
}

fn run_capture(command: &mut Command, timeout: Duration) -> Option<Output> {
    let mut child = command.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().ok()?;
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let out_thread = std::thread::spawn(move || { let mut buffer = Vec::new(); if let Some(mut pipe) = stdout { use std::io::Read; let _ = pipe.read_to_end(&mut buffer); } buffer });
    let err_thread = std::thread::spawn(move || { let mut buffer = Vec::new(); if let Some(mut pipe) = stderr { use std::io::Read; let _ = pipe.read_to_end(&mut buffer); } buffer });
    let started = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) => {}
            Err(_) => { let _ = child.kill(); let _ = child.wait(); break None; }
        }
        if started.elapsed() > timeout { let _ = child.kill(); let _ = child.wait(); break None; }
        std::thread::sleep(Duration::from_millis(5));
    }?;
    let stdout = out_thread.join().unwrap_or_default();
    let stderr = err_thread.join().unwrap_or_default();
    Some(Output { status, stdout, stderr })
}

fn probe_gpu(nvidia_smi: Option<&Path>, timeout_ms: u64) -> (Vec<GpuInfo>, String, String, Option<String>) {
    let Some(executable) = resolve_nvidia_smi(nvidia_smi) else {
        return (Vec::new(), "unavailable".into(), "none".into(), Some("gpu-probe-unavailable".into()));
    };
    let mut command = Command::new(&executable);
    command.args(["--query-gpu=index,name,memory.total,memory.free,memory.used,driver_version", "--format=csv,noheader,nounits"]);
    match run_capture(&mut command, Duration::from_millis(timeout_ms.max(50))) {
        Some(output) if output.status.success() => {
            let gpus = parse_nvidia_smi_csv(&String::from_utf8_lossy(&output.stdout));
            if gpus.is_empty() { (Vec::new(), "error".into(), "nvidia-smi".into(), Some("gpu-probe-empty".into())) }
            else { (gpus, "available".into(), "nvidia-smi".into(), None) }
        }
        Some(_) => (Vec::new(), "error".into(), "nvidia-smi".into(), Some("gpu-probe-failed".into())),
        None => (Vec::new(), "error".into(), "nvidia-smi".into(), Some("gpu-probe-failed".into())),
    }
}

#[cfg(windows)]
fn read_ram() -> (u64, u64) {
    use windows_sys::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
    let mut status: MEMORYSTATUSEX = unsafe { std::mem::zeroed() };
    status.dwLength = std::mem::size_of::<MEMORYSTATUSEX>() as u32;
    let ok = unsafe { GlobalMemoryStatusEx(&mut status) };
    if ok != 0 { (status.ullTotalPhys, status.ullAvailPhys) } else { (0, 0) }
}

#[cfg(windows)]
fn read_disk(path: &Path) -> Option<(u64, u64)> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;
    let wide: Vec<u16> = path.as_os_str().encode_wide().chain(std::iter::once(0)).collect();
    let mut free_to_caller: u64 = 0;
    let mut total: u64 = 0;
    let mut total_free: u64 = 0;
    let ok = unsafe { GetDiskFreeSpaceExW(wide.as_ptr(), &mut free_to_caller, &mut total, &mut total_free) };
    if ok == 0 || total == 0 { None } else { Some((total, free_to_caller)) }
}

#[cfg(all(unix, not(target_os = "macos")))]
fn read_ram() -> (u64, u64) {
    let text = std::fs::read_to_string("/proc/meminfo").unwrap_or_default();
    let mut total = 0u64;
    let mut available = 0u64;
    for line in text.lines() {
        if let Some(rest) = line.strip_prefix("MemTotal:") { total = rest.split_whitespace().next().and_then(|v| v.parse::<u64>().ok()).unwrap_or(0) * 1024; }
        if let Some(rest) = line.strip_prefix("MemAvailable:") { available = rest.split_whitespace().next().and_then(|v| v.parse::<u64>().ok()).unwrap_or(0) * 1024; }
    }
    (total, available)
}

#[cfg(target_os = "macos")]
fn sysctl_u64(name: &[u8]) -> u64 {
    let mut value: u64 = 0;
    let mut size = std::mem::size_of::<u64>();
    let ok = unsafe { libc::sysctlbyname(name.as_ptr() as *const libc::c_char, &mut value as *mut _ as *mut libc::c_void, &mut size, std::ptr::null_mut(), 0) };
    if ok == 0 { value } else { 0 }
}

/// macOS has no /proc/meminfo: read total RAM and page size via sysctl and the VM page
/// counters via host_statistics64. "Available" uses the same free + inactive + speculative
/// approximation Activity Monitor exposes as cached files.
#[cfg(target_os = "macos")]
fn read_ram() -> (u64, u64) {
    let total = sysctl_u64(b"hw.memsize\0");
    let page_size = sysctl_u64(b"hw.pagesize\0");
    let mut stats: libc::vm_statistics64 = unsafe { std::mem::zeroed() };
    let mut count = libc::HOST_VM_INFO64_COUNT;
    let host = unsafe { libc::mach_host_self() };
    let ok = unsafe { libc::host_statistics64(host, libc::HOST_VM_INFO64, &mut stats as *mut libc::vm_statistics64 as libc::host_info64_t, &mut count) };
    let available = if ok == libc::KERN_SUCCESS && page_size > 0 {
        (stats.free_count as u64 + stats.inactive_count as u64 + stats.speculative_count as u64) * page_size
    } else { 0 };
    (total, available)
}

#[cfg(unix)]
fn read_disk(path: &Path) -> Option<(u64, u64)> {
    use std::os::unix::ffi::OsStrExt;
    let c_path = std::ffi::CString::new(path.as_os_str().as_bytes()).ok()?;
    let mut stats: libc::statvfs = unsafe { std::mem::zeroed() };
    let ok = unsafe { libc::statvfs(c_path.as_ptr(), &mut stats) };
    if ok != 0 || stats.f_blocks == 0 { return None; }
    Some((stats.f_blocks as u64 * stats.f_frsize as u64, stats.f_bavail as u64 * stats.f_frsize as u64))
}

pub fn probe_system(data_dir: &Path, nvidia_smi: Option<&Path>, timeout_ms: u64) -> HardwareSnapshot {
    let (ram_total_bytes, ram_free_bytes) = read_ram();
    let disk = read_disk(data_dir);
    let (gpus, gpu_status, gpu_backend, gpu_error_code) = probe_gpu(nvidia_smi, timeout_ms);
    HardwareSnapshot {
        probed_at: Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true),
        platform: std::env::consts::OS.to_string(),
        arch: std::env::consts::ARCH.to_string(),
        ram_total_bytes,
        ram_free_bytes,
        disk_total_bytes: disk.map(|(total, _)| total),
        disk_free_bytes: disk.map(|(_, free)| free),
        gpus,
        gpu_status,
        gpu_backend,
        gpu_error_code,
    }
}

pub fn unavailable_snapshot() -> HardwareSnapshot {
    HardwareSnapshot {
        probed_at: Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true),
        platform: std::env::consts::OS.to_string(),
        arch: std::env::consts::ARCH.to_string(),
        ram_total_bytes: 0,
        ram_free_bytes: 0,
        disk_total_bytes: None,
        disk_free_bytes: None,
        gpus: Vec::new(),
        gpu_status: "unavailable".into(),
        gpu_backend: "none".into(),
        gpu_error_code: Some("gpu-probe-unavailable".into()),
    }
}
