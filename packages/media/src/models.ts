/** Plugin-owned model/runtime store: confirmed pinned downloads, safe install, tiers, cleanup and minimal smoke test. */
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  MediaError,
  type MediaArtifactSpec, type MediaArtifactState, type MediaArtifactStatusDto, type MediaDownloadDto,
  type MediaFetch, type MediaHardwareProbe, type MediaHardwareSnapshot, type MediaModelManifest, type MediaModelStateDto,
  type MediaRecommendationDto, type MediaRuntimeKillTree, type MediaRuntimeOptionDto, type MediaRuntimeSpawn, type MediaRuntimeSpec, type MediaRuntimeStateDto,
  type MediaRuntimeStatus, type MediaSmokeStateDto, type MediaTierFit, type MediaTierSpec, type MediaTierStatusDto, type MediaTimerApi,
  type ResolvedMediaConfig,
} from './contracts.ts';
import { assertOwnedArtifactPath, downloadPinnedFile, findVerifiedExtractedEntry, hashFile, isReadableRegularFile, removeOwnedArtifactPath, safeExtractZipAsync } from './downloader.ts';
import { MediaRuntimeSupervisor } from './runtime.ts';

interface InstalledRecord {
  readonly installedAt: string;
  readonly entryRelativePath: string;
  readonly installedBytes: number;
}
interface PersistedModelState {
  readonly schemaVersion: 1;
  readonly selectedTier: MediaTierSpec['id'];
  readonly selectedRuntimeId: string;
  readonly installed: Record<string, InstalledRecord>;
}
interface DownloadRecord {
  state: MediaArtifactState;
  receivedBytes: number;
  totalBytes: number;
  errorCode: string | null;
  message: string | null;
  retryable: boolean;
  updatedAt: string;
  installedAt: string | null;
}

export interface MediaModelManagerOptions {
  readonly dataDir: string;
  readonly manifest: MediaModelManifest;
  readonly config: ResolvedMediaConfig;
  readonly hardware?: MediaHardwareProbe | undefined;
  readonly fetchImpl: MediaFetch | undefined;
  readonly clock: () => Date;
  readonly timers?: MediaTimerApi | undefined;
  readonly runtimeSpawn?: MediaRuntimeSpawn | undefined;
  readonly runtimeKillTree?: MediaRuntimeKillTree | undefined;
  readonly runtimeEnv?: Readonly<Record<string, string>> | undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function boundedMessage(value: unknown): string | null { return typeof value === 'string' && value.length > 0 ? value.slice(0, 240) : null; }
function formatGiB(bytes: number): string { return (bytes / 1024 ** 3).toFixed(2) + ' GiB'; }

/**
 * Host-side manager for pinned artifacts. It accepts only IDs from the manifest, stores everything below
 * dataDir/artifacts, and never accepts URLs, filesystem paths or shell text from a client.
 */
export class MediaModelManager {
  readonly manifest: MediaModelManifest;
  readonly supervisor: MediaRuntimeSupervisor;
  private readonly options: MediaModelManagerOptions;
  private readonly config: ResolvedMediaConfig;
  private readonly clock: () => Date;
  private readonly artifactRoot: string;
  private readonly downloadsRoot: string;
  private readonly statePath: string;
  private readonly artifactById: Map<string, MediaArtifactSpec>;
  private readonly tierById: Map<string, MediaTierSpec>;
  private readonly runtimeById: Map<string, MediaRuntimeSpec>;
  private readonly installed = new Map<string, InstalledRecord>();
  private readonly downloads = new Map<string, DownloadRecord>();
  private selectedTier: MediaTierSpec['id'] = 'light';
  private selectedRuntimeId: string;
  private currentDownloadId: string | undefined;
  private downloadTask: Promise<void> | undefined;
  private downloadAbort: AbortController | undefined;
  private closing = false;
  private readonly storageProblems: string[] = [];
  private lastSmoke: MediaSmokeStateDto = { status: 'never', at: null, tierId: null, runtimeId: null, diagnosticCode: null, outputSummary: null, durationMs: null };
  private smokeRunning = false;
  private smokeAbort: AbortController | undefined;
  private runtimeErrorCode: string | null = null;
  private runtimeMessage = 'Runtime is idle.';
  private disposing: Promise<void> | undefined;

  constructor(options: MediaModelManagerOptions) {
    this.options = options;
    this.manifest = options.manifest;
    this.config = options.config;
    this.clock = options.clock;
    this.artifactById = new Map(options.manifest.artifacts.map((item) => [item.id, item]));
    this.tierById = new Map(options.manifest.tiers.map((item) => [item.id, item]));
    this.runtimeById = new Map(options.manifest.runtimes.map((item) => [item.id, item]));
    this.selectedRuntimeId = options.manifest.runtimes.find((item) => item.preferred)?.id ?? options.manifest.runtimes[0]?.id ?? '';
    this.artifactRoot = join(options.dataDir, 'artifacts');
    this.downloadsRoot = join(options.dataDir, 'downloads');
    this.statePath = join(options.dataDir, 'model-state.json');
    try {
      this.loadState();
      this.refreshInstalledPresence();
    } catch (error) {
      this.storageProblems.push('model-store-unavailable');
      void error;
    }
    this.supervisor = new MediaRuntimeSupervisor({
      cwd: options.dataDir,
      env: options.runtimeEnv,
      readHardware: async (signal) => {
        const hardware = options.hardware;
        if (hardware === undefined) return null;
        try { return await hardware.probe({ dataDir: options.dataDir, timeoutMs: this.config.hardwareProbeTimeoutMs, ...(signal === undefined ? {} : { signal }) }); }
        catch { return null; }
      },
      clock: options.clock,
      ...(options.timers === undefined ? {} : { timers: options.timers }),
      ...(options.runtimeSpawn === undefined ? {} : { spawn: options.runtimeSpawn }),
      ...(options.runtimeKillTree === undefined ? {} : { killTree: options.runtimeKillTree }),
    });
  }

  private nowIso(): string { return this.clock().toISOString(); }

  private loadState(): void {
    if (!existsSync(this.statePath)) return;
    try {
      const raw: unknown = JSON.parse(readFileSync(this.statePath, 'utf8'));
      if (!isRecord(raw) || raw.schemaVersion !== 1) { this.storageProblems.push('model-state-unreadable'); return; }
      if (raw.selectedTier === 'light' || raw.selectedTier === 'balanced' || raw.selectedTier === 'high-quality') this.selectedTier = raw.selectedTier;
      if (typeof raw.selectedRuntimeId === 'string' && this.runtimeById.has(raw.selectedRuntimeId)) this.selectedRuntimeId = raw.selectedRuntimeId;
      if (isRecord(raw.installed)) {
        for (const [artifactId, record] of Object.entries(raw.installed)) {
          const artifact = this.artifactById.get(artifactId);
          if (artifact === undefined || !isRecord(record)) continue;
          if (typeof record.entryRelativePath !== 'string' || record.entryRelativePath.length === 0 || record.entryRelativePath.length > 512 || record.entryRelativePath.includes('..') || record.entryRelativePath.includes('\\') || record.entryRelativePath.startsWith('/') || /^[A-Za-z]:/u.test(record.entryRelativePath)) continue;
          const entry = this.safeRelativeEntry(artifact, record.entryRelativePath);
          if (entry === undefined) continue;
          this.installed.set(artifactId, {
            installedAt: typeof record.installedAt === 'string' ? record.installedAt.slice(0, 64) : this.nowIso(),
            entryRelativePath: record.entryRelativePath,
            installedBytes: artifact.install.installedBytes,
          });
        }
      }
    } catch { this.storageProblems.push('model-state-unreadable'); }
  }

  private refreshInstalledPresence(): void {
    for (const [artifactId, record] of [...this.installed]) {
      const artifact = this.artifactById.get(artifactId);
      if (artifact === undefined) { this.installed.delete(artifactId); continue; }
      const entry = this.entryPath(artifact, record.entryRelativePath);
      if (!isReadableRegularFile(entry, artifact.install.kind === 'file' ? artifact.sizeBytes : artifact.install.entrySizeBytes)) {
        this.installed.delete(artifactId);
        const previous = this.downloads.get(artifactId);
        this.downloads.set(artifactId, {
          state: 'failed', receivedBytes: previous?.receivedBytes ?? 0, totalBytes: artifact.sizeBytes,
          errorCode: 'MEDIA_HASH_MISMATCH', message: 'installed artifact is missing or has an unexpected size; remove it and download again',
          retryable: true, updatedAt: this.nowIso(), installedAt: null,
        });
      }
    }
  }

  private saveState(): void {
    if (this.storageProblems.includes('model-store-unavailable')) return;
    const persisted: PersistedModelState = {
      schemaVersion: 1, selectedTier: this.selectedTier, selectedRuntimeId: this.selectedRuntimeId,
      installed: Object.fromEntries([...this.installed.entries()].map(([id, record]) => [id, { installedAt: record.installedAt, entryRelativePath: record.entryRelativePath, installedBytes: record.installedBytes }])),
    };
    try {
      mkdirSync(resolve(this.statePath, '..'), { recursive: true });
      const temp = this.statePath + '.' + randomUUID() + '.tmp';
      writeFileSync(temp, JSON.stringify(persisted, null, 2) + '\n', { mode: 0o600 });
      renameSync(temp, this.statePath);
    } catch { this.storageProblems.push('model-state-write-failed'); }
  }

  private artifactDir(artifact: MediaArtifactSpec): string { return join(this.artifactRoot, artifact.kind, artifact.id); }
  private safeRelativeEntry(artifact: MediaArtifactSpec, relative: string): string | undefined {
    if (relative.length === 0 || relative.length > 512 || relative.includes('\\') || relative.includes(':') || relative.startsWith('/') || relative.split('/').some((part) => part.length === 0 || part === '.' || part === '..')) return undefined;
    const base = resolve(this.artifactDir(artifact));
    const target = resolve(base, ...relative.split('/'));
    return target.startsWith(base + sep) ? target : undefined;
  }
  private entryPath(artifact: MediaArtifactSpec, relative: string): string { return this.safeRelativeEntry(artifact, relative) ?? join(this.artifactDir(artifact), 'invalid'); }
  private artifact(id: unknown): MediaArtifactSpec {
    if (typeof id !== 'string' || id.length === 0 || id.length > 128) throw new MediaError('MEDIA_INVALID_INPUT', 'artifact must be a pinned manifest id');
    const artifact = this.artifactById.get(id);
    if (artifact === undefined) throw new MediaError('MEDIA_INVALID_INPUT', 'artifact is not in the pinned manifest');
    return artifact;
  }
  private requireConfirmed(confirmed: unknown): void {
    if (confirmed !== true) throw new MediaError('MEDIA_CONFIRMATION_REQUIRED', 'explicit user confirmation is required before downloading an artifact');
  }

  private record(artifact: MediaArtifactSpec): DownloadRecord {
    const existing = this.downloads.get(artifact.id);
    if (existing !== undefined) return existing;
    const installed = this.installed.get(artifact.id);
    return {
      state: installed === undefined ? 'not_installed' : 'installed', receivedBytes: installed?.installedBytes ?? 0, totalBytes: artifact.sizeBytes,
      errorCode: null, message: null, retryable: false, updatedAt: this.nowIso(), installedAt: installed?.installedAt ?? null,
    };
  }

  private async probeHardware(): Promise<MediaHardwareSnapshot | null> {
    if (this.options.hardware === undefined) return null;
    try { return await this.options.hardware.probe({ dataDir: this.options.dataDir, timeoutMs: this.config.hardwareProbeTimeoutMs }); }
    catch { return null; }
  }

  /** Start a background download after a strict confirmation check. Returns before network completion so progress is observable. */
  async downloadArtifact(artifactId: string, confirmed: boolean): Promise<void> {
    const artifact = this.artifact(artifactId);
    this.requireConfirmed(confirmed);
    if (this.closing) throw new MediaError('MEDIA_CANCELLED', 'model manager is disposed');
    if (this.installed.has(artifact.id)) return;
    if (this.currentDownloadId !== undefined) throw new MediaError('MEDIA_BUSY', 'another artifact download is already in progress', { retryable: true });
    const controller = new AbortController();
    this.downloadAbort = controller;
    this.currentDownloadId = artifact.id;
    this.downloads.set(artifact.id, {
      state: 'downloading', receivedBytes: 0, totalBytes: artifact.sizeBytes, errorCode: null, message: null,
      retryable: false, updatedAt: this.nowIso(), installedAt: null,
    });
    this.downloadTask = this.executeDownload(artifact, controller.signal);
  }

  /** Retry only after the client explicitly confirmed again; uses the same pinned artifact id and URL. */
  async retryDownload(artifactId: string, confirmed: boolean): Promise<void> {
    const artifact = this.artifact(artifactId);
    this.requireConfirmed(confirmed);
    if (this.closing) throw new MediaError('MEDIA_CANCELLED', 'model manager is disposed');
    if (this.installed.has(artifact.id)) return;
    if (this.currentDownloadId !== undefined) throw new MediaError('MEDIA_BUSY', 'another artifact download is already in progress', { retryable: true });
    const existing = this.downloads.get(artifact.id);
    if (existing !== undefined && existing.state !== 'failed' && existing.state !== 'cancelled' && existing.state !== 'not_installed') throw new MediaError('MEDIA_BUSY', 'artifact is not in a retryable state', { retryable: true });
    await this.downloadArtifact(artifact.id, true);
  }

  private async executeDownload(artifact: MediaArtifactSpec, signal: AbortSignal): Promise<void> {
    const record = this.downloads.get(artifact.id)!;
    const tempPath = join(this.downloadsRoot, artifact.id + '.part');
    const stagingDir = join(this.downloadsRoot, artifact.id + '.staging');
    let timeoutHandle: unknown;
    let timedOut = false;
    const timeoutTimers = this.options.timers ?? { setTimeout: (cb: () => void, ms: number) => setTimeout(cb, ms), clearTimeout: (h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>) };
    const onOuterAbort = (): void => { /* the controller itself is aborted by cancelDownload/dispose */ };
    try {
      const fetchImpl = this.options.fetchImpl;
      if (fetchImpl === undefined) throw new MediaError('MEDIA_DOWNLOAD_FAILED', 'no HTTP fetch implementation is available', { retryable: true });
      mkdirSync(this.artifactRoot, { recursive: true });
      mkdirSync(this.downloadsRoot, { recursive: true });
      const hardware = await this.probeHardware();
      const freeDisk = hardware?.disk.freeBytes ?? null;
      const peak = artifact.sizeBytes + (artifact.install.kind === 'zip' ? artifact.install.installedBytes : 0);
      if (freeDisk !== null && freeDisk < peak + this.config.minFreeDiskBytes) {
        throw new MediaError('MEDIA_INSUFFICIENT_DISK', 'not enough free disk space for the artifact and configured reserve');
      }
      if (signal.aborted) throw new MediaError('MEDIA_CANCELLED', 'download cancelled', { retryable: true });
      record.state = 'downloading'; record.updatedAt = this.nowIso();
      timeoutHandle = timeoutTimers.setTimeout(() => { timedOut = true; this.downloadAbort?.abort(); }, this.config.downloadTimeoutMs);
      const digest = await downloadPinnedFile({
        fetchImpl, url: artifact.sourceUrl, tempPath, expectedSha256: artifact.sha256, expectedSizeBytes: artifact.sizeBytes, signal,
        onProgress: (received) => { record.receivedBytes = received; record.updatedAt = this.nowIso(); },
      });
      if (signal.aborted) throw new MediaError('MEDIA_CANCELLED', 'download cancelled', { retryable: true });
      record.state = 'verifying'; record.updatedAt = this.nowIso();
      if (digest !== artifact.sha256) throw new MediaError('MEDIA_HASH_MISMATCH', 'SHA-256 verification failed for the downloaded artifact');
      const targetDir = this.artifactDir(artifact);
      const parent = resolve(targetDir, '..');
      mkdirSync(parent, { recursive: true });
      assertOwnedArtifactPath(this.artifactRoot, targetDir);
      removeOwnedArtifactPath(this.artifactRoot, targetDir);
      let entryRelativePath: string;
      if (artifact.install.kind === 'file') {
        mkdirSync(targetDir, { recursive: true });
        entryRelativePath = artifact.install.fileName;
        renameSync(tempPath, this.entryPath(artifact, entryRelativePath));
      } else {
        record.state = 'extracting'; record.updatedAt = this.nowIso();
        try { rmSync(stagingDir, { recursive: true, force: true }); } catch { /* fresh staging name; safeExtractZip creates it */ }
        await safeExtractZipAsync({ zipPath: tempPath, destDir: stagingDir, maxTotalBytes: artifact.install.installedBytes + 64 * 1024 * 1024, signal });
        if (signal.aborted) throw new MediaError('MEDIA_CANCELLED', 'download cancelled', { retryable: true });
        entryRelativePath = findVerifiedExtractedEntry(stagingDir, artifact.install.entryFileName, artifact.install.entrySizeBytes, artifact.install.entrySha256);
        mkdirSync(parent, { recursive: true });
        renameSync(stagingDir, targetDir);
      }
      if (signal.aborted) throw new MediaError('MEDIA_CANCELLED', 'download cancelled', { retryable: true });
      try { rmSync(tempPath, { force: true }); } catch { /* archive/part is plugin-owned temp; install already verified */ }
      const installedAt = this.nowIso();
      this.installed.set(artifact.id, { installedAt, entryRelativePath, installedBytes: artifact.install.installedBytes });
      Object.assign(record, { state: 'installed', receivedBytes: artifact.sizeBytes, totalBytes: artifact.sizeBytes, errorCode: null, message: null, retryable: false, updatedAt: installedAt, installedAt });
      this.saveState();
    } catch (error) {
      try { rmSync(tempPath, { force: true }); } catch { /* ignore temp cleanup errors */ }
      try { rmSync(stagingDir, { recursive: true, force: true }); } catch { /* ignore staging cleanup errors */ }
      const cancelled = !timedOut && (signal.aborted || (error instanceof MediaError && error.code === 'MEDIA_CANCELLED'));
      const info = error instanceof MediaError ? error : new MediaError('MEDIA_DOWNLOAD_FAILED', 'artifact download or install failed', { retryable: true, cause: error });
      Object.assign(record, {
        state: cancelled ? 'cancelled' : 'failed', errorCode: timedOut ? 'MEDIA_TIMEOUT' : cancelled ? 'MEDIA_CANCELLED' : info.code,
        message: timedOut ? 'Download timed out; the partial file was removed.' : cancelled ? 'Download cancelled; the partial file was removed.' : info.message,
        retryable: cancelled || timedOut || info.retryable || info.code === 'MEDIA_HASH_MISMATCH' || info.code === 'MEDIA_INSUFFICIENT_DISK',
        updatedAt: this.nowIso(), installedAt: null,
      });
      if (!cancelled) record.receivedBytes = record.receivedBytes;
    } finally {
      if (timeoutHandle !== undefined) timeoutTimers.clearTimeout(timeoutHandle);
      void onOuterAbort;
      if (this.downloadAbort?.signal === signal) this.downloadAbort = undefined;
      this.currentDownloadId = undefined;
      this.downloadTask = undefined;
    }
  }

  async cancelDownload(artifactId: string): Promise<void> {
    const artifact = this.artifact(artifactId);
    void artifact;
    if (this.currentDownloadId === artifactId) {
      const record = this.downloads.get(artifactId);
      if (record !== undefined && (record.state === 'downloading' || record.state === 'verifying' || record.state === 'extracting')) {
        record.state = 'cancelling'; record.updatedAt = this.nowIso();
        this.downloadAbort?.abort();
      }
    }
  }

  private async waitForCurrentDownload(): Promise<void> {
    const task = this.downloadTask;
    if (task !== undefined) { try { await task; } catch { /* task records its own failure */ } }
  }

  /** Remove only a known artifact's plugin-owned directory. Never descends into media or memory directories. */
  async removeArtifact(artifactId: string): Promise<void> {
    const artifact = this.artifact(artifactId);
    if (this.currentDownloadId === artifact.id) {
      this.downloadAbort?.abort();
      await this.waitForCurrentDownload();
    }
    if (this.supervisor.snapshot().state !== 'idle' && this.supervisor.snapshot().state !== 'disposed') await this.supervisor.unload();
    const targetDir = this.artifactDir(artifact);
    removeOwnedArtifactPath(this.artifactRoot, targetDir);
    for (const suffix of ['.part', '.staging']) {
      const temp = join(this.downloadsRoot, artifact.id + suffix);
      removeOwnedArtifactPath(this.downloadsRoot, temp);
    }
    this.installed.delete(artifact.id);
    this.downloads.delete(artifact.id);
    if (this.runtimeById.get(this.selectedRuntimeId)?.artifactId === artifact.id) this.runtimeErrorCode = null;
    this.saveState();
  }

  /** Clean all known plugin-owned artifacts and their known temp paths; nothing else is touched. */
  async removeAllArtifacts(): Promise<void> {
    if (this.currentDownloadId !== undefined) {
      this.downloadAbort?.abort();
      await this.waitForCurrentDownload();
    }
    await this.supervisor.unload().catch(() => {});
    for (const artifact of this.manifest.artifacts) {
      removeOwnedArtifactPath(this.artifactRoot, this.artifactDir(artifact));
      for (const suffix of ['.part', '.staging']) removeOwnedArtifactPath(this.downloadsRoot, join(this.downloadsRoot, artifact.id + suffix));
    }
    this.installed.clear();
    this.downloads.clear();
    this.runtimeErrorCode = null;
    this.runtimeMessage = 'Runtime is idle.';
    this.lastSmoke = { status: 'never', at: null, tierId: null, runtimeId: null, diagnosticCode: null, outputSummary: null, durationMs: null };
    this.saveState();
  }

  async selectTier(tierId: string): Promise<void> {
    if (typeof tierId !== 'string' || tierId.length === 0 || tierId.length > 64 || !this.tierById.has(tierId)) throw new MediaError('MEDIA_INVALID_INPUT', 'tier is not in the pinned manifest');
    const tier = this.tierById.get(tierId)!;
    this.selectedTier = tier.id;
    this.runtimeErrorCode = null;
    this.runtimeMessage = 'Runtime is idle.';
    this.saveState();
  }

  async selectRuntime(runtimeId: string): Promise<void> {
    if (typeof runtimeId !== 'string' || runtimeId.length === 0 || runtimeId.length > 128 || !this.runtimeById.has(runtimeId)) throw new MediaError('MEDIA_INVALID_INPUT', 'runtime is not in the pinned manifest');
    const runtime = this.runtimeById.get(runtimeId)!;
    const tier = this.tierById.get(this.selectedTier)!;
    if (tier.runtimeIds.length > 0 && !tier.runtimeIds.includes(runtimeId)) throw new MediaError('MEDIA_INVALID_INPUT', 'runtime is not compatible with the selected tier');
    this.selectedRuntimeId = runtime.id;
    this.runtimeErrorCode = null;
    this.runtimeMessage = 'Runtime is idle.';
    this.saveState();
  }

  private async verifyInstalled(artifact: MediaArtifactSpec): Promise<string> {
    const record = this.installed.get(artifact.id);
    if (record === undefined) throw new MediaError('MEDIA_NOT_INSTALLED', 'required artifact is not installed');
    const entry = this.entryPath(artifact, record.entryRelativePath);
    const expectedSize = artifact.install.kind === 'file' ? artifact.sizeBytes : artifact.install.entrySizeBytes;
    if (!isReadableRegularFile(entry, expectedSize)) {
      this.installed.delete(artifact.id);
      this.record(artifact).state = 'failed'; this.record(artifact).errorCode = 'MEDIA_HASH_MISMATCH'; this.record(artifact).message = 'installed artifact is missing or has an unexpected size';
      throw new MediaError('MEDIA_HASH_MISMATCH', 'installed artifact is missing or does not match its pinned size');
    }
    const actual = await hashFile(entry);
    const expected = artifact.install.kind === 'file' ? artifact.sha256 : artifact.install.entrySha256;
    if (actual !== expected) {
      this.installed.delete(artifact.id);
      const info = this.record(artifact);
      info.state = 'failed'; info.errorCode = 'MEDIA_HASH_MISMATCH'; info.message = 'installed artifact failed SHA-256 verification; cleanup or redownload is required'; info.updatedAt = this.nowIso();
      throw new MediaError('MEDIA_HASH_MISMATCH', 'installed artifact failed SHA-256 verification');
    }
    return entry;
  }

  /** Minimal executable smoke: --version under serial GPU admission, with a live VRAM check and tree cleanup. */
  async runSmokeTest(): Promise<void> {
    if (this.smokeRunning) throw new MediaError('MEDIA_BUSY', 'a smoke test is already running', { retryable: true });
    if (this.closing) throw new MediaError('MEDIA_CANCELLED', 'model manager is disposed');
    const tier = this.tierById.get(this.selectedTier)!;
    const runtime = this.runtimeById.get(this.selectedRuntimeId);
    const started = Date.now();
    this.smokeRunning = true;
    const controller = new AbortController();
    this.smokeAbort = controller;
    this.runtimeErrorCode = null;
    this.lastSmoke = { status: 'running', at: this.nowIso(), tierId: tier.id, runtimeId: runtime?.id ?? null, diagnosticCode: null, outputSummary: null, durationMs: null };
    try {
      if (tier.id === 'light') {
        this.runtimeMessage = 'Light tier is built in; no model runtime is loaded.';
        this.lastSmoke = { status: 'passed', at: this.nowIso(), tierId: tier.id, runtimeId: null, diagnosticCode: null, outputSummary: 'builtin-structure-tier', durationMs: Math.max(0, Date.now() - started) };
        return;
      }
      if (runtime === undefined || !tier.runtimeIds.includes(runtime.id)) throw new MediaError('MEDIA_RUNTIME_FAILED', 'selected runtime is not compatible with the selected tier');
      for (const artifactId of tier.requires) await this.verifyInstalled(this.artifactById.get(artifactId)!);
      const runtimeArtifact = this.artifactById.get(runtime.artifactId)!;
      const executable = await this.verifyInstalled(runtimeArtifact);
      const modelId = tier.modelId ?? runtime.compatibleModelIds[0] ?? '';
      const spec = {
        runtimeId: runtime.id, modelId, executablePath: executable,
        args: [...runtime.runtimeArgs, '--version'], cwd: this.options.dataDir,
        gpuRequired: runtime.requiresGpu, vramEstimateBytes: tier.vramEstimateBytes,
        vramSafetyMarginBytes: this.config.vramSafetyMarginBytes, idleTtlMs: this.config.idleTtlMs,
      };
      this.runtimeMessage = 'Loading runtime smoke test.';
      const result = await this.supervisor.run(spec, { timeoutMs: this.config.smokeTimeoutMs, signal: controller.signal });
      if (result.exitCode !== 0) throw new MediaError('MEDIA_SMOKE_FAILED', 'runtime smoke command exited with code ' + String(result.exitCode), { retryable: true });
      const combined = (result.stdoutTail + '\n' + result.stderrTail).trim();
      const match = /(?:whisper\.cpp\s+)?version:\s*([A-Za-z0-9._+-]{1,80})/iu.exec(combined);
      const outputSummary = match?.[1] ?? 'runtime-exit-0';
      this.runtimeMessage = 'Runtime is idle after a passed smoke test.';
      this.runtimeErrorCode = null;
      this.lastSmoke = { status: 'passed', at: this.nowIso(), tierId: tier.id, runtimeId: runtime.id, diagnosticCode: null, outputSummary, durationMs: Math.max(0, Date.now() - started) };
    } catch (error) {
      const code = error instanceof MediaError ? error.code : 'MEDIA_SMOKE_FAILED';
      const safeCode = code === 'MEDIA_INSUFFICIENT_VRAM' || code === 'MEDIA_TIMEOUT' || code === 'MEDIA_CANCELLED' || code === 'MEDIA_NOT_INSTALLED' || code === 'MEDIA_HASH_MISMATCH' || code === 'MEDIA_BUSY' ? code : 'MEDIA_SMOKE_FAILED';
      this.runtimeErrorCode = safeCode === 'MEDIA_NOT_INSTALLED' ? null : safeCode;
      this.runtimeMessage = error instanceof MediaError ? error.message : 'runtime smoke test failed';
      this.lastSmoke = { status: 'failed', at: this.nowIso(), tierId: tier.id, runtimeId: runtime?.id ?? null, diagnosticCode: safeCode, outputSummary: null, durationMs: Math.max(0, Date.now() - started) };
      if (error instanceof MediaError) throw error;
      throw new MediaError('MEDIA_SMOKE_FAILED', 'runtime smoke test failed', { cause: error });
    } finally {
      this.smokeRunning = false;
      if (this.smokeAbort === controller) this.smokeAbort = undefined;
    }
  }

  private downloadDto(artifact: MediaArtifactSpec): MediaDownloadDto {
    const record = this.record(artifact);
    const total = Math.max(1, record.totalBytes);
    const progress = record.state === 'downloading' || record.state === 'cancelling' || record.state === 'verifying' || record.state === 'extracting' ? Math.max(0, Math.min(1, record.receivedBytes / total)) : record.state === 'installed' ? 1 : null;
    return Object.freeze({
      artifactId: artifact.id, state: record.state, receivedBytes: record.receivedBytes, totalBytes: record.totalBytes,
      progress, errorCode: record.errorCode, message: record.message, retryable: record.retryable, updatedAt: record.updatedAt,
    });
  }

  private artifactStatus(artifact: MediaArtifactSpec): MediaArtifactStatusDto {
    const record = this.record(artifact);
    const installed = this.installed.get(artifact.id);
    return Object.freeze({
      id: artifact.id, kind: artifact.kind, component: artifact.component, version: artifact.version, sizeBytes: artifact.sizeBytes,
      installedBytes: artifact.install.installedBytes, sha256: artifact.sha256, license: artifact.license, verified: artifact.verified,
      optional: artifact.optional, state: record.state, installedAt: installed?.installedAt ?? record.installedAt,
      errorCode: record.errorCode, message: record.message, notes: artifact.notes,
    });
  }

  private maxFreeVram(hardware: MediaHardwareSnapshot | null): number | null {
    if (hardware === null || hardware.gpuStatus !== 'available') return null;
    let best: number | null = null;
    for (const gpu of hardware.gpus) {
      if (typeof gpu.freeVramBytes === 'number' && Number.isFinite(gpu.freeVramBytes) && gpu.freeVramBytes >= 0 && (best === null || gpu.freeVramBytes > best)) best = gpu.freeVramBytes;
    }
    return best;
  }

  /** Compose the Settings status from one fresh read-only hardware snapshot. */
  status(hardware: MediaHardwareSnapshot | null): Omit<MediaRuntimeStatus, 'contractVersion' | 'generatedAt' | 'schemaVersion' | 'ready' | 'degraded' | 'notice'> & { readonly modelStoreProblems: readonly string[] } {
    const artifacts = this.manifest.artifacts.map((artifact) => this.artifactStatus(artifact));
    const downloads = this.manifest.artifacts.map((artifact) => this.downloadDto(artifact));
    const runtimes: readonly MediaRuntimeOptionDto[] = Object.freeze(this.manifest.runtimes.map((runtimeSpec) => Object.freeze({
      id: runtimeSpec.id, title: runtimeSpec.title, artifactId: runtimeSpec.artifactId, requiresGpu: runtimeSpec.requiresGpu,
      verified: runtimeSpec.verified, experimental: runtimeSpec.experimental, preferred: runtimeSpec.preferred,
      selected: runtimeSpec.id === this.selectedRuntimeId, installed: this.installed.has(runtimeSpec.artifactId), notes: runtimeSpec.notes,
    })));
    const freeDisk = hardware?.disk.freeBytes ?? null;
    const freeVram = this.maxFreeVram(hardware);
    const selectedTierSpec = this.tierById.get(this.selectedTier)!;
    const selectedRuntime = this.runtimeById.get(this.selectedRuntimeId);
    const evaluateTier = (tier: MediaTierSpec): MediaTierStatusDto => {
      const missingArtifactIds = tier.requires.filter((id) => !this.installed.has(id));
      const states = missingArtifactIds.map((id) => this.artifactById.get(id)!).map((artifact) => this.downloadDto(artifact).state);
      let state: MediaTierStatusDto['state'];
      if (tier.requires.length === 0) state = 'ready';
      else if (missingArtifactIds.length === 0) state = 'installed';
      else if (states.some((value) => value === 'downloading' || value === 'verifying' || value === 'extracting' || value === 'cancelling')) state = 'downloading';
      else if (states.every((value) => value === 'failed' || value === 'cancelled')) state = 'failed';
      else if (missingArtifactIds.length === tier.requires.length) state = 'not_installed';
      else state = 'partial';
      const additionalDownloadBytes = missingArtifactIds.reduce((sum, id) => sum + this.artifactById.get(id)!.sizeBytes, 0);
      const additionalPeakDiskBytes = missingArtifactIds.reduce((sum, id) => {
        const artifact = this.artifactById.get(id)!;
        return sum + artifact.sizeBytes + (artifact.install.kind === 'zip' ? artifact.install.installedBytes : 0);
      }, 0);
      const runtimeForFit = tier.id === this.selectedTier && selectedRuntime !== undefined && tier.runtimeIds.includes(selectedRuntime.id)
        ? selectedRuntime : this.runtimeById.get(tier.runtimeIds[0] ?? '');
      let lowVram = false;
      let lowDisk = false;
      let unknown = false;
      if (tier.requires.length > 0) {
        if (hardware === null) unknown = true;
        else {
          if (runtimeForFit?.requiresGpu === true) {
            if (freeVram === null || freeVram < tier.vramEstimateBytes + this.config.vramSafetyMarginBytes) lowVram = true;
          }
          if (freeDisk === null) unknown = true;
          else if (additionalPeakDiskBytes > 0 && freeDisk < additionalPeakDiskBytes + this.config.minFreeDiskBytes) lowDisk = true;
        }
      }
      let fit: MediaTierFit;
      if (unknown) fit = 'unknown';
      else if (lowVram && lowDisk) fit = 'insufficient_vram_and_disk';
      else if (lowVram) fit = 'low_vram';
      else if (lowDisk) fit = 'low_disk';
      else fit = 'fits';
      return Object.freeze({
        id: tier.id, title: tier.title, summary: tier.summary, rationale: tier.rationale, capabilities: tier.capabilities,
        requires: tier.requires, runtimeIds: tier.runtimeIds, modelId: tier.modelId, downloadBytes: tier.downloadBytes,
        additionalDownloadBytes, diskEstimateBytes: tier.diskEstimateBytes, additionalPeakDiskBytes,
        vramEstimateBytes: tier.vramEstimateBytes, vramBasis: tier.vramBasis, licenseSummary: tier.licenseSummary,
        verified: tier.verified, recommended: false, optInQuality: tier.optInQuality, selected: tier.id === this.selectedTier,
        state, missingArtifactIds, fit,
        degradeReason: fit === 'low_vram' ? 'low-vram' : fit === 'low_disk' ? 'low-disk' : fit === 'insufficient_vram_and_disk' ? 'low-vram-and-disk' : null,
      });
    };
    let tiers = this.manifest.tiers.map(evaluateTier);
    const balanced = tiers.find((tier) => tier.id === 'balanced')!;
    const recommendationBase = balanced.fit === 'fits'
      ? { tierId: 'balanced' as const, rationaleCode: 'balanced-fits' as const, reasons: [] as readonly string[] }
      : { tierId: 'light' as const, rationaleCode: balanced.fit === 'unknown' ? 'balanced-too-large' as const : 'balanced-too-large' as const, reasons: [balanced.fit] };
    tiers = tiers.map((tier) => Object.freeze({ ...tier, recommended: tier.id === recommendationBase.tierId }));
    // The manifest's recommended flag explains balanced is the phase-0 default; live recommendation below can fall back to light.
    const recommendation: MediaRecommendationDto = Object.freeze(recommendationBase);
    const selectedStatus = tiers.find((tier) => tier.id === this.selectedTier)!;
    const selectedInstalled = selectedStatus.missingArtifactIds.length === 0;
    const activeModel = selectedInstalled && selectedTierSpec.modelId !== null ? selectedTierSpec.modelId : null;
    const installedModels = this.manifest.artifacts.filter((artifact) => artifact.kind === 'model' && this.installed.has(artifact.id)).map((artifact) => artifact.id);
    const installedRuntimes = this.manifest.runtimes.filter((runtimeSpec) => this.installed.has(runtimeSpec.artifactId)).map((runtimeSpec) => runtimeSpec.id);
    const installedComponents = this.manifest.artifacts.filter((artifact) => artifact.kind === 'component' && this.installed.has(artifact.id)).map((artifact) => artifact.id);
    const supervisor = this.supervisor.snapshot();
    let runtimeState: MediaRuntimeStateDto['state'];
    if (this.smokeRunning || supervisor.state === 'starting' || supervisor.state === 'running' || supervisor.state === 'stopping') runtimeState = this.smokeRunning ? 'loading' : 'running';
    else if (this.runtimeErrorCode !== null || supervisor.state === 'error') runtimeState = 'error';
    else if (selectedTierSpec.requires.length === 0) runtimeState = 'idle';
    else if (this.runtimeById.get(this.selectedRuntimeId) === undefined || !this.installed.has(this.runtimeById.get(this.selectedRuntimeId)!.artifactId)) runtimeState = 'unavailable';
    else runtimeState = 'idle';
    const modelState: MediaModelStateDto = Object.freeze({
      state: this.runtimeErrorCode !== null || supervisor.state === 'error' ? 'error' : activeModel !== null ? 'ready' : 'not_ready',
      activeModel, installedModels, installedRuntimes, installedComponents, selectedTier: this.selectedTier, selectedRuntimeId: this.selectedRuntimeId,
      message: activeModel !== null ? 'Selected tier artifacts are installed; use the minimal smoke test before relying on the runtime.' : selectedTierSpec.requires.length === 0 ? 'No verified local speech model is installed. Light tier is built in; speech recognition needs a local analyzer, while frame inspection uses ffmpeg/ffprobe and the current session image-capable model when the host route supports image input. Semantic search is not implemented in this build.' : 'The selected tier is missing one or more pinned artifacts.',
    });
    const runtime: MediaRuntimeStateDto = Object.freeze({
      state: runtimeState, runtimeId: selectedTierSpec.requires.length === 0 ? null : this.selectedRuntimeId, modelId: activeModel,
      pid: supervisor.state === 'running' || supervisor.state === 'starting' || supervisor.state === 'stopping' ? supervisor.pid : null,
      idleTtlMs: this.config.idleTtlMs, lastErrorCode: this.runtimeErrorCode ?? supervisor.lastErrorCode,
      message: this.runtimeMessage, lastSmoke: this.lastSmoke,
    });
    const capabilities = {
      lightProbe: true, lightStructural: true, speechRecognition: false, semanticSearch: false, frameInspection: true,
      modelDownload: true, runtimeManagement: true, smokeTest: true,
    } as const;
    const manifest = Object.freeze({ schemaVersion: 1 as const, artifactCount: this.manifest.artifacts.length, excludedCount: this.manifest.excluded.length, notice: this.manifest.notice });
    const policy = Object.freeze({ vramSafetyMarginBytes: this.config.vramSafetyMarginBytes, minFreeDiskBytes: this.config.minFreeDiskBytes, idleTtlMs: this.config.idleTtlMs });
    return {
      hardware: hardware === null ? null : Object.freeze(hardware), models: modelState, artifacts: Object.freeze(artifacts), tiers: Object.freeze(tiers),
      downloads: Object.freeze(downloads), runtimes, runtime, recommendation, policy, manifest, capabilities,
      modelStoreProblems: Object.freeze([...this.storageProblems]),
    } as Omit<MediaRuntimeStatus, 'contractVersion' | 'generatedAt' | 'schemaVersion' | 'ready' | 'degraded' | 'notice'> & { readonly modelStoreProblems: readonly string[] };
  }

  /**
   * Resolve the phase 0A selected Whisper route from already installed, verified pinned artifacts.
   * Only the preferred whisper.cpp CUDA runtime + Q5_0 model are recognized here; no download or path is accepted.
   */
  resolveInstalledSpeechAnalyzerInputs(): { readonly executablePath: string; readonly modelPath: string; readonly modelId: string } | undefined {
    // Prefer the selected tier, then any other fully installed speech tier (selected light still honours
    // installed Whisper artifacts). Choosing a tier/model only takes effect in the same process because
    // MediaService re-resolves through this method after model mutations and on status/read.
    const order = [this.selectedTier, 'balanced', 'high-quality'].filter((id, index, list) => list.indexOf(id) === index) as readonly string[];
    for (const tierId of order) {
      const tier = this.tierById.get(tierId);
      if (tier === undefined || tier.modelId === null) continue;
      if (!tier.requires.every((id) => this.installed.has(id))) continue;
      const modelSpec = this.artifactById.get(tier.modelId);
      if (modelSpec === undefined) continue;
      const runtimeCandidates = [this.selectedRuntimeId, ...tier.runtimeIds].filter((id, index, list) => list.indexOf(id) === index);
      for (const runtimeId of runtimeCandidates) {
        const runtimeSpec = this.runtimeById.get(runtimeId);
        if (runtimeSpec === undefined || !runtimeSpec.compatibleModelIds.includes(modelSpec.id)) continue;
        const runtimeRecord = this.installed.get(runtimeSpec.artifactId);
        const modelRecord = this.installed.get(modelSpec.id);
        if (runtimeRecord === undefined || modelRecord === undefined) continue;
        const runtimeArtifact = this.artifactById.get(runtimeSpec.artifactId);
        if (runtimeArtifact === undefined) continue;
        const executablePath = this.entryPath(runtimeArtifact, runtimeRecord.entryRelativePath);
        const modelPath = this.entryPath(modelSpec, modelRecord.entryRelativePath);
        try {
          if (!existsSync(executablePath) || !existsSync(modelPath)) continue;
        } catch { continue; }
        const modelId = modelSpec.id === 'whisper-turbo-q5_0' ? 'whisper-large-v3-turbo-q5_0'
          : modelSpec.id === 'whisper-turbo-q8_0' ? 'whisper-large-v3-turbo-q8_0' : modelSpec.id;
        return { executablePath, modelPath, modelId };
      }
    }
    // Backward-compatible fallback for manifests with no matching tier (for example focused test manifests):
    // use the selected/preferred installed runtime and the first installed compatible model.
    const runtimeOrder = [this.selectedRuntimeId, ...this.manifest.runtimes.map((runtime) => runtime.id)].filter((id, index, list) => id !== undefined && list.indexOf(id) === index);
    for (const runtimeId of runtimeOrder) {
      const runtimeSpec = this.runtimeById.get(runtimeId);
      if (runtimeSpec === undefined) continue;
      const runtimeRecord = this.installed.get(runtimeSpec.artifactId);
      if (runtimeRecord === undefined) continue;
      for (const modelArtifactId of runtimeSpec.compatibleModelIds) {
        if (!this.installed.has(modelArtifactId)) continue;
        const runtimeArtifact = this.artifactById.get(runtimeSpec.artifactId);
        const modelSpec = this.artifactById.get(modelArtifactId);
        if (runtimeArtifact === undefined || modelSpec === undefined) continue;
        const modelRecord = this.installed.get(modelArtifactId);
        if (modelRecord === undefined) continue;
        const executablePath = this.entryPath(runtimeArtifact, runtimeRecord.entryRelativePath);
        const modelPath = this.entryPath(modelSpec, modelRecord.entryRelativePath);
        try { if (!existsSync(executablePath) || !existsSync(modelPath)) continue; } catch { continue; }
        const modelId = modelSpec.id === 'whisper-turbo-q5_0' ? 'whisper-large-v3-turbo-q5_0'
          : modelSpec.id === 'whisper-turbo-q8_0' ? 'whisper-large-v3-turbo-q8_0' : modelSpec.id;
        return { executablePath, modelPath, modelId };
      }
    }
    return undefined;
  }

  /** Host-exit/uninstall cleanup: abort network, wait for partial-file cleanup, kill runtime and clear timers. */
  async dispose(): Promise<void> {
    if (this.disposing !== undefined) return this.disposing;
    this.closing = true;
    this.disposing = (async () => {
      this.downloadAbort?.abort();
      this.smokeAbort?.abort();
      await this.waitForCurrentDownload();
      try { await this.supervisor.dispose(); } catch { /* best effort cleanup on dispose */ }
    })();
    return this.disposing;
  }
}
