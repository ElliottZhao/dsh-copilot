/** Process-tree termination for the plugin-owned media worker. Windows relies on the worker's Job Object first. */
import { spawnSync, type ChildProcess } from 'node:child_process';

export function killProcessTree(child: ChildProcess): void {
  const pid = child.pid;
  if (!pid) return;
  if (process.platform === 'win32') {
    try { child.kill('SIGKILL'); } catch { /* already exited */ }
    try {
      // The worker self-assigns a Job Object with KILL_ON_JOB_CLOSE; taskkill is the host-side
      // fallback that also covers descendants if the worker could not enter its job.
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } catch { /* already gone */ }
    return;
  }
  try { process.kill(-pid, 'SIGKILL'); } catch { /* not a group leader anymore */ }
  try { child.kill('SIGKILL'); } catch { /* already exited */ }
}
