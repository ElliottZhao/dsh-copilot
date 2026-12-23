/** dsh-copilot-media Host plugin entry: MediaService, five tools, Settings read-only RPC and lifecycle wiring. */
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import {
  MEDIA_DATA_DIR_NAME,
  MEDIA_MUSIC_DOMAIN_SCHEMA_VERSION,
  MEDIA_MUSIC_ID_PREFIXES,
  MEDIA_TAG_NOTICE,
  MEDIA_TAG_UNCONFIGURED_NOTE,
  MediaError,
  resolveMediaConfig,
  type MediaConfig,
  type MediaDependencies,
  type MediaModelManifest,
  type MediaOpenResult,
  type MediaOverviewResult,
  type MediaReadResult,
  type MediaRequestRecord,
  type MediaInspectResult,
  type MediaSamplingPlan,
  type MediaHostImageRef,
  type MediaRuntimeStatus,
  type MediaServiceStatus,
  type MediaUnavailableResult,
} from './contracts.ts';
import { MediaService } from './service.ts';
import { createMediaTools, type MediaToolExecContext, type ToolDefinitionLike } from './tools.ts';
import { createFfprobeProbe } from './probe.ts';
import { createFfmpegStructuralAnalyzers } from './analyzers.ts';
import { createSystemHardwareProbe } from './hardware.ts';
import { authorizationFromExec, createImageCapabilityResolver } from './host.ts';
import { createManagedSpeechAnalyzer } from './speech.ts';
import { createManagedTagAnalyzer } from './tags.ts';
import { createManagedDiarizationAnalyzer } from './diarization.ts';
import { createFfmpegFrameExtractor } from './inspect.ts';
import type { MediaInspectImageUpload } from './tools.ts';
import { createManagedEmbeddingAdapter } from './embedding.ts';
import { MediaWorkerSupervisor } from './infrastructure/media-worker/index.ts';

export const name = 'dsh-copilot-media';

export type * from './contracts.ts';
export {
  DEFAULT_MEDIA_CONFIG,
  MEDIA_CONTRACT_VERSION,
  MEDIA_COVERAGE_NOTE,
  MEDIA_MUSIC_DOMAIN_SCHEMA_VERSION,
  MEDIA_MUSIC_ID_PREFIXES,
  MEDIA_OPEN_NOTICE,
  MEDIA_OVERVIEW_NOTICE,
  MEDIA_SEARCH_DEFAULT_ITEMS,
  MEDIA_SEARCH_EXCERPT_MAX_CHARS,
  MEDIA_SEARCH_INDEX_ID,
  MEDIA_SEARCH_INDEX_SCOPE,
  MEDIA_SEARCH_MAX_ITEMS,
  MEDIA_SEARCH_NOTICE,
  MEDIA_SEARCH_TOKENIZER_ID,
  MEDIA_TAG_NOTICE,
  MEDIA_TAG_UNCONFIGURED_NOTE,
  MEDIA_CLEANUP_BOUNDARY_NOTICE,
  MEDIA_SOURCE_STALE_NOTICE,
  MEDIA_RETENTION_NOTICE,
  MEDIA_EMBEDDING_DEFAULT_MODE,
  MEDIA_EMBEDDING_INDEX_ID,
  MEDIA_EMBEDDING_INDEX_SCHEMA_VERSION,
  MEDIA_EMBEDDING_INDEX_SCOPE,
  MEDIA_EMBEDDING_INDEX_VERSION,
  MEDIA_TOOL_NAMES,
  MEDIA_UNIMPLEMENTED_NOTICE,
  MediaError,
  mapStreamPtsToCanonicalMs,
  resolveMediaConfig,
} from './contracts.ts';
export { MediaService } from './service.ts';
export { createMediaTools } from './tools.ts';
export type { MediaToolExecContext, MediaToolHost, ToolDefinitionLike } from './tools.ts';
export { createFfprobeProbe, normalizeFfprobeJson } from './probe.ts';
export { createFfmpegStructuralAnalyzers } from './analyzers.ts';
export { buildFfmpegWindowArgs, buildWhisperCppArgs, createManagedSpeechAnalyzer, createWhisperCppSpeechAnalyzer, parseWhisperCppJson, runToolProcess } from './speech.ts';
export { FRAME_EXTRACTOR_ID, FRAME_EXTRACTOR_VERSION, buildInspectFfmpegArgs, createFfmpegFrameExtractor, parseFfprobeFrameFacts, parseShowinfoPts, planFrameTargets, readImageDimensions, selectInspectFrames } from './inspect.ts';
export type { FfmpegFrameExtractorOptions, FfprobeFrameFact, SelectedInspectFrame } from './inspect.ts';
export type { ParsedWhisperCpp, ToolProcessOptions, ToolProcessResult, WhisperCppSpeechAnalyzerOptions } from './speech.ts';
export { AST_TAG_ANALYZER_ID, AST_TAG_MODEL, AST_TAG_MODEL_ID, CLAP_TAG_ANALYZER_ID, CLAP_TAG_MODEL, CLAP_TAG_MODEL_ID, MEDIA_TAG_ROUTES, MEDIA_TAG_ROUTE_POLICY, buildFfmpegTagWindowArgs, createAstOnnxTagAnalyzer, createClapZeroShotTagAnalyzer, createManagedTagAnalyzer, normalizeTagClassifierOutput, tagLabelModality } from './tags.ts';
export type { NormalizeTagOutputOptions, OnnxTagAnalyzerOptions } from './tags.ts';
export { buildDiarizationFfmpegArgs, createManagedDiarizationAnalyzer, createSherpaOnnxDiarizationAnalyzer, parseDiarizationWorkerOutput } from './diarization.ts';
export type { DiarizationWorkerJob, SherpaOnnxDiarizationAnalyzerOptions } from './diarization.ts';
export { createSystemHardwareProbe } from './hardware.ts';
export { loadBuiltInMediaManifest, parseMediaManifest } from './manifest.ts';
export { MediaModelManager } from './models.ts';
export { MediaRuntimeSupervisor, createDefaultKillTree } from './runtime.ts';
export type { MediaRuntimeLaunchSpec, MediaRuntimeLease, MediaRuntimeRunResult, MediaRuntimeSupervisorOptions, MediaRuntimeSupervisorSnapshot } from './runtime.ts';
export { assertOwnedArtifactPath, defaultMediaFetch, downloadPinnedFile, findVerifiedExtractedEntry, hashFile, removeOwnedArtifactPath, safeExtractZip, safeExtractZipAsync } from './downloader.ts';
export { authorizationFromExec, createImageCapabilityResolver, extractPathCandidates } from './host.ts';
export { CURRENT_MEDIA_SCHEMA_VERSION, MEDIA_SCHEMA_MIGRATIONS } from './store.ts';
export {
  MEDIA_EMBEDDING_ADAPTER_ID,
  MEDIA_EMBEDDING_ADAPTER_VERSION,
  MEDIA_EMBEDDING_DIMENSION,
  MEDIA_EMBEDDING_DTYPE,
  MEDIA_EMBEDDING_MODEL_ID,
  MEDIA_EMBEDDING_MODEL_REVISION,
  MEDIA_EMBEDDING_MODEL_SHA256,
  MEDIA_EMBEDDING_PROVIDER,
  MEDIA_EMBEDDING_ROUTE_POLICY,
  MEDIA_EMBEDDING_TEXT_VERSION,
  createLocalClapEmbeddingAdapter,
  createManagedEmbeddingAdapter,
  mediaEmbeddingCosine,
  mediaEmbeddingIdentityKey,
  mediaEmbeddingInputHash,
  mediaEmbeddingSignature,
  mediaEmbeddingTextFromPayload,
  mediaEmbeddingVectorJson,
  normalizeMediaEmbeddingVector,
  parseMediaEmbeddingVector,
  toMediaEmbeddingIndexModelInfo,
} from './embedding.ts';
export type { LocalClapEmbeddingAdapterOptions } from './embedding.ts';

/** Optional dependencies supplied by deterministic tests/evaluation (production passes none and uses real adapters). */
export interface MediaRuntimeOptions {
  readonly dependencies?: MediaDependencies;
  readonly dataDir?: string;
  /** Trusted test/evaluation injection; production always loads the pinned package manifest. */
  readonly manifest?: MediaModelManifest;
}

function expandHome(path: string): string {
  if (path === '~') return homedir();
  if (path.startsWith('~/') || path.startsWith('~\\')) return join(homedir(), path.slice(2));
  return path;
}

/** Resolve DSH_HOME using the documented precedence: non-empty DSH_HOME, then ~/.dsh. */
export function resolveDshHome(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.DSH_HOME;
  if (typeof configured === 'string' && configured.trim().length > 0) return resolve(expandHome(configured.trim()));
  return join(homedir(), '.dsh');
}

/** Plugin-owned data directory under DSH_HOME. It is never the memory ledger directory. */
export function resolveMediaDataDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveDshHome(env), 'data', MEDIA_DATA_DIR_NAME);
}

interface ToolsHostLike {
  register(tool: unknown): () => void;
}

interface InjectHostLike {
  get(name: string): unknown;
  inject(deps: readonly string[], callback: (child: Context) => void): unknown;
}

/**
 * Apply the dsh-copilot-media plugin. Required resources (SQLite store + MediaService) initialize even if
 * optional Host services are absent; missing tools/attachments/llm only degrade features, never Host startup.
 */
export async function apply(ctx: Context, config: MediaConfig = {}, runtimeOptions: MediaRuntimeOptions = {}): Promise<void> {
  const resolvedConfig = resolveMediaConfig(config);
  const injected = runtimeOptions.dependencies ?? {};
  const dataDir = runtimeOptions.dataDir ?? resolveMediaDataDir();
  const dependencies: MediaDependencies = {
    ...injected,
    probe: injected.probe ?? createFfprobeProbe(),
    analyzers: injected.analyzers ?? createFfmpegStructuralAnalyzers(),
    hardware: injected.hardware ?? createSystemHardwareProbe({ ...(injected.clock === undefined ? {} : { clock: injected.clock }) }),
    speechAnalyzer: injected.speechAnalyzer ?? createManagedSpeechAnalyzer(dataDir),
    tagAnalyzer: injected.tagAnalyzer ?? createManagedTagAnalyzer(dataDir),
    embeddingAdapter: injected.embeddingAdapter ?? createManagedEmbeddingAdapter(dataDir),
    diarizationAnalyzer: injected.diarizationAnalyzer ?? createManagedDiarizationAnalyzer(dataDir),
    frameExtractor: injected.frameExtractor ?? createFfmpegFrameExtractor(),
  };
  const service = new MediaService({ dataDir, config: resolvedConfig, dependencies, ...(runtimeOptions.manifest === undefined ? {} : { manifest: runtimeOptions.manifest }) });

  // Scheduler and store are owned by the plugin lifecycle: starting the plugin starts maintenance,
  // dispose/stop/dispose clears the timer and closes the SQLite handle after registrations/listeners unwind.
  service.startMaintenance();
  ctx.effect(() => () => { service.stopMaintenance(); return service.close(); }, 'dsh-copilot-media: store');

  ctx.effect(() => ctx.provide('copilotMedia', service), 'dsh-copilot-media: service');

  // One plugin instance owns one lazy media worker supervisor. Constructing it spawns nothing;
  // the Rust worker starts on first use, drains on hot reload and is cleaned up on unload.
  const mediaWorker = new MediaWorkerSupervisor();
  ctx.effect(() => () => mediaWorker.close(), 'dsh-copilot-media: media-worker');
  ctx.effect(() => ctx.provide('copilotMediaWorker', mediaWorker), 'dsh-copilot-media: media-worker service');

  const host = ctx as unknown as InjectHostLike;
  const imageCapability = createImageCapabilityResolver(ctx);
  const resolveImageCapability = async (exec: MediaToolExecContext, signal: AbortSignal): Promise<'supported' | 'unsupported' | 'unknown'> => {
    const attachmentStore = host.get('attachments') as { saveImages?: unknown } | undefined;
    if (attachmentStore === undefined || typeof attachmentStore.saveImages !== 'function') return 'unknown';
    return imageCapability(exec, signal);
  };
  const tools = createMediaTools(service, {
    authorize: (exec: MediaToolExecContext) => authorizationFromExec(ctx, exec),
    resolveImageCapability,
    toolTimeoutMs: () => resolvedConfig.toolTimeoutMs,
    publishInspectImages: async (_exec: MediaToolExecContext, uploads: readonly MediaInspectImageUpload[]): Promise<readonly MediaHostImageRef[]> => {
      const attachmentStore = host.get('attachments') as {
        saveImages?(inputs: readonly { readonly data: Uint8Array; readonly mediaType: 'image/jpeg' | 'image/png'; readonly name?: string }[]): Promise<readonly MediaHostImageRef[]>;
      } | undefined;
      if (attachmentStore === undefined || typeof attachmentStore.saveImages !== 'function') {
        throw new MediaError('MEDIA_UNAVAILABLE', 'host image attachments are unavailable');
      }
      let refs: readonly MediaHostImageRef[];
      try {
        refs = await attachmentStore.saveImages(uploads.map((upload) => ({ data: upload.data, mediaType: upload.mediaType, name: upload.name })));
      } catch (error) {
        if (error instanceof MediaError) throw error;
        throw new MediaError('MEDIA_UNAVAILABLE', 'host image attachments could not be saved');
      }
      if (!Array.isArray(refs) || refs.length !== uploads.length) {
        throw new MediaError('MEDIA_UNAVAILABLE', 'host image attachments could not be saved');
      }
      return refs;
    },
  });

  const initialTools = host.get('tools');
  if (initialTools === undefined) service.addDegraded('missing-service:tools');
  if (host.get('attachments') === undefined) service.addDegraded('missing-service:attachments');
  if (host.get('llm') === undefined) service.addDegraded('missing-service:llm');

  // Tools arrive through the optional host service; the registration is owned by this injection scope.
  host.inject(['tools'], (toolsCtx: Context) => {
    const toolsCtxTyped = toolsCtx as unknown as InjectHostLike;
    const registry = toolsCtxTyped.get('tools') as ToolsHostLike | undefined;
    if (registry === undefined || typeof registry.register !== 'function') return;
    toolsCtx.effect(() => {
      const disposers: (() => void)[] = [];
      try {
        for (const tool of tools) disposers.push(registry.register(tool as ToolDefinitionLike));
      } catch (error) {
        for (const dispose of disposers.reverse()) { try { dispose(); } catch { /* ignore partial cleanup failure */ } }
        throw error;
      }
      service.setToolsRegistered(true);
      service.removeDegraded('missing-service:tools');
      return () => {
        for (const dispose of disposers.reverse()) { try { dispose(); } catch { /* already gone */ } }
        service.setToolsRegistered(false);
        service.addDegraded('missing-service:tools');
      };
    }, 'dsh-copilot-media: tools');
  });
}

export { MediaWorkerSupervisor, defaultMediaWorkerBinaryPath, methodPolicy, MediaWorkerFrameDecoder, encodeMessage, decodeMessage, encodeCbor, decodeCbor, encodeRawFrame, killProcessTree } from './infrastructure/media-worker/index.ts';
export type { MediaWorkerSupervisorOptions } from './infrastructure/media-worker/supervisor.ts';

export type { MediaOpenResult, MediaOverviewResult, MediaReadResult, MediaRequestRecord, MediaInspectResult, MediaSamplingPlan, MediaRuntimeStatus, MediaServiceStatus, MediaUnavailableResult };
