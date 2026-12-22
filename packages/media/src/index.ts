/** dsh-copilot-media Host plugin entry: MediaService, five tools, Settings read-only RPC and lifecycle wiring. */
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import {
  MEDIA_DATA_DIR_NAME,
  resolveMediaConfig,
  type MediaConfig,
  type MediaDependencies,
  type MediaModelManifest,
  type MediaOpenResult,
  type MediaOverviewResult,
  type MediaReadResult,
  type MediaRequestRecord,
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
import { createManagedEmbeddingAdapter } from './embedding.ts';

export const name = 'dsh-copilot-media';

export type * from './contracts.ts';
export {
  DEFAULT_MEDIA_CONFIG,
  MEDIA_CONTRACT_VERSION,
  MEDIA_COVERAGE_NOTE,
  MEDIA_OPEN_NOTICE,
  MEDIA_OVERVIEW_NOTICE,
  MEDIA_SEARCH_DEFAULT_ITEMS,
  MEDIA_SEARCH_EXCERPT_MAX_CHARS,
  MEDIA_SEARCH_INDEX_ID,
  MEDIA_SEARCH_INDEX_SCOPE,
  MEDIA_SEARCH_MAX_ITEMS,
  MEDIA_SEARCH_NOTICE,
  MEDIA_SEARCH_TOKENIZER_ID,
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
export type { ParsedWhisperCpp, ToolProcessOptions, ToolProcessResult, WhisperCppSpeechAnalyzerOptions } from './speech.ts';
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
    embeddingAdapter: injected.embeddingAdapter ?? createManagedEmbeddingAdapter(dataDir),
  };
  const service = new MediaService({ dataDir, config: resolvedConfig, dependencies, ...(runtimeOptions.manifest === undefined ? {} : { manifest: runtimeOptions.manifest }) });

  // Close the SQLite handle after registrations/listeners unwind.
  ctx.effect(() => () => service.close(), 'dsh-copilot-media: store');

  ctx.effect(() => ctx.provide('copilotMedia', service), 'dsh-copilot-media: service');

  const host = ctx as unknown as InjectHostLike;
  const imageCapability = createImageCapabilityResolver(ctx);
  const tools = createMediaTools(service, {
    authorize: (exec: MediaToolExecContext) => authorizationFromExec(ctx, exec),
    resolveImageCapability: imageCapability,
    toolTimeoutMs: () => resolvedConfig.toolTimeoutMs,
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

export type { MediaOpenResult, MediaOverviewResult, MediaReadResult, MediaRequestRecord, MediaRuntimeStatus, MediaServiceStatus, MediaUnavailableResult };
