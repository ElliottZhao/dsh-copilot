/** Read-only hardware probe for the native Settings page: RAM, plugin-data disk and optional NVIDIA GPU facts. */
import { statfsSync } from 'node:fs';
import { arch, freemem, platform, totalmem } from 'node:os';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { MediaHardwareGpu, MediaHardwareProbe, MediaHardwareSnapshot } from './contracts.ts';
import { findExecutable, runCommand } from './probe.ts';

export interface SystemHardwareProbeOptions {
  readonly nvidiaSmiPath?: string;
  readonly clock?: () => Date;
  readonly platform?: NodeJS.Platform;
  readonly envPath?: string;
}

function mibToBytes(mib: number): number | null {
  return Number.isFinite(mib) && mib >= 0 ? Math.round(mib * 1024 * 1024) : null;
}

/** Parse one nvidia-smi CSV line: index, name, total MiB, free MiB, used MiB, driver version. */
export function parseNvidiaSmi(output: string): MediaHardwareGpu[] {
  const gpus: MediaHardwareGpu[] = [];
  for (const rawLine of output.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    const fields = line.split(',').map((field) => field.trim());
    if (fields.length < 3) continue;
    const index = Number(fields[0]);
    const total = Number(fields[2]);
    if (!Number.isFinite(index)) continue;
    const free = fields.length > 3 ? Number(fields[3]) : Number.NaN;
    const used = fields.length > 4 ? Number(fields[4]) : Number.NaN;
    gpus.push({
      index,
      name: fields[1] ?? 'GPU',
      totalVramBytes: mibToBytes(total),
      freeVramBytes: mibToBytes(free),
      usedVramBytes: mibToBytes(used),
      driverVersion: fields.length > 5 && (fields[5]?.length ?? 0) > 0 ? fields[5] ?? null : null,
    });
  }
  return gpus;
}

function resolveNvidiaSmi(options: SystemHardwareProbeOptions, platformName: NodeJS.Platform): string | undefined {
  if (options.nvidiaSmiPath !== undefined) return existsSync(options.nvidiaSmiPath) ? options.nvidiaSmiPath : undefined;
  const found = findExecutable('nvidia-smi', options.envPath, platformName);
  if (found !== undefined) return found;
  if (platformName === 'win32') {
    const root = process.env.SystemRoot ?? 'C:\\Windows';
    const candidate = join(root, 'System32', 'nvidia-smi.exe');
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

export function createSystemHardwareProbe(options: SystemHardwareProbeOptions = {}): MediaHardwareProbe {
  const clock = options.clock ?? (() => new Date());
  const platformName = options.platform ?? platform();
  return {
    async probe(request): Promise<MediaHardwareSnapshot> {
      let ramTotal = 0;
      let ramFree = 0;
      try { ramTotal = totalmem(); ramFree = freemem(); } catch { /* leave reported as unknown zero */ }
      let diskTotal: number | null = null;
      let diskFree: number | null = null;
      try {
        const stats = statfsSync(request.dataDir);
        diskTotal = Number(stats.blocks) * Number(stats.bsize);
        diskFree = Number(stats.bavail) * Number(stats.bsize);
        if (!Number.isFinite(diskTotal) || diskTotal <= 0) { diskTotal = null; diskFree = null; }
        if (!Number.isFinite(diskFree) || diskFree === null || diskFree < 0) diskFree = null;
      } catch { /* disk facts unavailable: reported as null, never fabricated */ }
      let gpus: MediaHardwareGpu[] = [];
      let gpuStatus: 'available' | 'unavailable' | 'error' = 'unavailable';
      let gpuBackend = 'none';
      let gpuErrorCode: string | null = 'gpu-probe-unavailable';
      const executable = resolveNvidiaSmi(options, platformName);
      if (executable !== undefined) {
        try {
          const result = await runCommand(executable, ['--query-gpu=index,name,memory.total,memory.free,memory.used,driver_version', '--format=csv,noheader,nounits'], {
            timeoutMs: request.timeoutMs,
            ...(request.signal === undefined ? {} : { signal: request.signal }),
            maxBuffer: 256 * 1024,
          });
          gpus = parseNvidiaSmi(result.stdout);
          if (gpus.length > 0) {
            gpuStatus = 'available';
            gpuBackend = 'nvidia-smi';
            gpuErrorCode = null;
          } else {
            gpuStatus = 'error';
            gpuBackend = 'nvidia-smi';
            gpuErrorCode = 'gpu-probe-empty';
          }
        } catch {
          gpuStatus = 'error';
          gpuBackend = 'nvidia-smi';
          gpuErrorCode = 'gpu-probe-failed';
        }
      }
      return {
        probedAt: clock().toISOString(),
        platform: platformName,
        arch: arch(),
        ram: { totalBytes: ramTotal, freeBytes: ramFree },
        disk: { scope: 'plugin_data', totalBytes: diskTotal, freeBytes: diskFree },
        gpus,
        gpuStatus,
        gpuBackend,
        gpuErrorCode,
      };
    },
  };
}
