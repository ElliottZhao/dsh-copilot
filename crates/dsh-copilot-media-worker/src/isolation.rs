//! Process-tree isolation: Windows Job Object / Unix process group with a parent-death signal.

/// Initialize descendant cleanup for the current worker process.
///
/// - Windows: create a Job Object with KILL_ON_JOB_CLOSE and assign this worker to it.
/// - Unix: put the worker in its own process group and request SIGKILL when the parent dies.
#[cfg(windows)]
pub fn init_process_isolation() -> Result<(), &'static str> {
    use std::sync::OnceLock;
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    use windows_sys::Win32::System::Threading::GetCurrentProcess;

    static JOB_HANDLE: OnceLock<usize> = OnceLock::new();
    if JOB_HANDLE.get().is_some() {
        return Ok(());
    }
    unsafe {
        let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
        if job.is_null() {
            return Err("job_create");
        }
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        let configured = SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            &info as *const _ as *const std::ffi::c_void,
            std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        );
        if configured == 0 {
            CloseHandle(job);
            return Err("job_configure");
        }
        if AssignProcessToJobObject(job, GetCurrentProcess()) == 0 {
            CloseHandle(job);
            return Err("job_assign");
        }
        // Deliberately keep the handle alive for the whole process. Closing it (including via
        // process death) makes Windows terminate every process in the job.
        if JOB_HANDLE.set(job as usize).is_err() {
            CloseHandle(job);
            return Err("job_state");
        }
        Ok(())
    }
}

#[cfg(unix)]
pub fn init_process_isolation() -> Result<(), &'static str> {
    unsafe {
        // Join/create our own process group so the host can signal the whole tree with -pid.
        // The host normally spawns with detached=true; ignore EPERM when already a group leader.
        let _ = libc::setpgid(0, 0);
    }
    #[cfg(target_os = "linux")]
    unsafe {
        if libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL) != 0 {
            return Err("pdeathsig");
        }
        if libc::getppid() == 1 {
            return Err("parent_gone");
        }
    }
    Ok(())
}

#[cfg(not(any(windows, unix)))]
pub fn init_process_isolation() -> Result<(), &'static str> {
    Err("unsupported_platform")
}

/// Arm a parent-death signal for a test-only descendant process on Unix. The descendant shares the
/// worker process group and also dies if its direct parent (the worker) is killed.
#[cfg(unix)]
pub fn arm_descendant_parent_death_signal() -> bool {
    unsafe {
        let _ = libc::setpgid(0, 0);
    }
    #[cfg(target_os = "linux")]
    unsafe {
        if libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL) != 0 {
            return false;
        }
        if libc::getppid() == 1 {
            return false;
        }
    }
    true
}

#[cfg(not(unix))]
pub fn arm_descendant_parent_death_signal() -> bool {
    true
}
