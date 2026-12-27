/** dsh-copilot-media Host plugin entry: five tools, Settings remote-methods and lifecycle wiring over the Rust media worker. */
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Context } from '@deepseek-ai/cordis';
import {
  MEDIA_DATA_DIR_NAME,
  MediaError,
  resolveMediaConfig,
  type MediaConfig,
  type MediaHostImageRef,
} from './contracts.ts';
import { MediaService } from './service.ts';
import type { OutboundPolicy } from 'dsh-copilot-contracts/ports';
import { createMediaTools, type MediaInspectImageUpload, type MediaToolExecContext, type MediaToolHost, type MediaToolModule, type ToolDefinitionLike } from './tools.ts';
import type { MediaCallCtx, MediaOpenResult, MediaOverviewResult } from 'dsh-copilot-contracts/media';
import { authorizationFromExec, createImageCapabilityResolver, createMediaCallContext } from './host.ts';
import { createOperatorOutboundPolicy, type OperatorOutboundPolicyAuditEvent } from './outbound-policy.ts';
import { RustMediaModule } from './adapters/rust-media-module.ts';
import { RustMediaAdministration } from './adapters/rust-media-administration.ts';
import { createReconPreferenceStore, operatorReconAuditToStderr, reconAdminCallCtx, reconSubject, type MediaReconAuditEvent, type MediaReconAuditSink, type MediaReconOptOut } from './recon-control.ts';
import { MediaWorkerSupervisor } from './infrastructure/media-worker/index.ts';
import type { MediaWorkerHostInferConfig } from './infrastructure/media-worker/index.ts';

export const name = 'dsh-copilot-media';

export type * from './contracts.ts';
export {
  Config,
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
export type { MediaToolExecContext, MediaToolHost, MediaToolModule, ToolDefinitionLike } from './tools.ts';
export { projectReconnaissanceForModel } from './tools.ts';
export { RECON_MAX_OBSERVATIONS, RECON_MAX_OBSERVATION_CHARS, RECON_MAX_TOTAL_CHARS, boundMediaText, escapeMediaUntrusted, renderSystemText, truncateUnicode } from './untrusted-text.ts';
export { authorizationFromExec, createImageCapabilityResolver, createMediaCallContext, extractPathCandidates, resolveMediaCallLineage } from './host.ts';
export { createOperatorOutboundPolicy, OPERATOR_OUTBOUND_SOURCE_KINDS } from './outbound-policy.ts';
export type { OperatorOutboundPolicy, OperatorOutboundPolicyAuditEvent, OperatorOutboundPolicyOptions } from './outbound-policy.ts';
export { RustMediaModule, createRustMediaModule } from './adapters/rust-media-module.ts';
export { RustMediaAdministration, createRustMediaAdministration } from './adapters/rust-media-administration.ts';
export { createReconPreferenceStore, operatorReconAuditToStderr, RECON_PREFERENCE_FILE_NAME } from './recon-control.ts';
export type { MediaReconAuditEvent, MediaReconAuditReason, MediaReconAuditSink, MediaReconOptOut, MediaReconOptOutQuery } from './recon-control.ts';

/** Optional host-only overrides (data directory, extra worker environment). Domain behavior cannot be overridden in TypeScript. */
export interface MediaRuntimeOptions {
  readonly dataDir?: string;
  readonly workerEnvironment?: Readonly<Record<string, string>>;
  /**
   * Host-only publication gate result (#65). Never comes from plugin config, model arguments or
   * media content. Absent/false keeps automatic reconnaissance off (fail closed); explicit
   * recon:true remains available. The real host capability gate is wired in #65.
   */
  readonly reconGatePassed?: boolean;
  /**
   * Host/session-owned opt-out (Spec #64). `true` opts out host-wide; a function answers from the
   * host's own session/turn state (for example a host-recorded "不要分析"/"don't analyze"). Never
   * derived from model arguments. Applied to open/overview and cancels in-flight jobs for the session.
   */
  readonly reconOptOut?: MediaReconOptOut;
  /** Host audit sink for content-free recon preference/opt-out/denial decisions. Defaults to one JSON line on stderr. */
  readonly reconAudit?: MediaReconAuditSink;
  /** Host/operator outbound image policy (consent/license). When absent, frame images are never uploaded. */
  readonly outboundPolicy?: OutboundPolicy;
  /** Host audit sink for config-driven operator outbound policy decisions (allow and deny). Never receives frame bytes. */
  readonly outboundPolicyAudit?: (event: OperatorOutboundPolicyAuditEvent) => void;
  /**
   * Explicit host-owned reverse inference port. The port's `operations` declaration decides what is
   * offered: omitted means classify (tags) + embed (embeddings) only; `complete` (anonymous speaker
   * diarization) is opt-in and must be listed explicitly. Absent keeps every host analyzer unconfigured.
   */
  readonly hostInfer?: MediaWorkerHostInferConfig;
}

function expandHome(path: string): string {
  if (path === '~') return homedir();
  if (path.startsWith('~/') || path.startsWith('~\\')) return join(homedir(), path.slice(2));
  return path;
}

/**
 * Default operator outbound-policy audit sink used when the host does not inject one: one
 * structured JSON line per policy decision on stderr. It receives only the metadata event (no
 * prompt text, argv, frame bytes or record content), and a logger failure never changes a decision.
 */
export function operatorOutboundAuditToStderr(event: OperatorOutboundPolicyAuditEvent): void {
  try {
    process.stderr.write(JSON.stringify({ source: 'dsh-copilot-media', ...event }) + '\n');
  } catch { /* a logging failure must never change the fail-closed decision */ }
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

const WHISPER_INFERENCE_ENV = ['DSH_MEDIA_WHISPER_CLI', 'DSH_MEDIA_WHISPER_MODEL', 'DSH_MEDIA_WHISPER_MODEL_ID', 'DSH_MEDIA_WHISPER_LANGUAGE', 'DSH_MEDIA_WHISPER_THREADS', 'DSH_MEDIA_WHISPER_RESOURCE'] as const;

function workerEnvironment(dataDir: string, resolvedConfig: MediaConfig, overrides: Readonly<Record<string, string>>): Record<string, string> {
  const manifest = fileURLToPath(new URL('../model-manifest.json', import.meta.url));
  const env: Record<string, string> = {
    DSH_MEDIA_DB_PATH: join(dataDir, 'media.sqlite'),
    DSH_MEDIA_MODEL_MANIFEST: manifest,
    DSH_MEDIA_MAX_SOURCE_BYTES: String(resolvedConfig.sourceMaxBytes),
    // Ownership stays in the Rust worker: retention TTL, background sweep interval and batch size
    // are resolved from plugin config here and applied by worker-owned maintenance.
    DSH_MEDIA_RETENTION_TTL_MS: String(resolvedConfig.retentionTtlMs),
    DSH_MEDIA_MAINTENANCE_INTERVAL_MS: String(resolvedConfig.maintenanceIntervalMs),
    DSH_MEDIA_MAINTENANCE_BATCH_SIZE: String(resolvedConfig.maintenanceBatchSize),
    // Worker-owned budgets: the single inspect range limit (shared with recon frame
    // extraction) and the VRAM safety margin used by recon analyzer admission.
    DSH_MEDIA_INSPECT_MAX_DURATION_MS: String(resolvedConfig.inspectMaxDurationMs),
    DSH_MEDIA_SPEECH_MIN_FREE_VRAM_BYTES: String(resolvedConfig.speechMinFreeVramBytes),
    // User preference + bounded wait only. The publication gate (DSH_MEDIA_RECON_GATE_PASSED)
    // is intentionally not derived from plugin config: it can only be injected by the host via
    // runtimeOptions.reconGatePassed / host-owned workerEnvironment overrides.
    DSH_MEDIA_RECON_ENABLED: resolvedConfig.reconEnabled === false ? '0' : '1',
    DSH_MEDIA_RECON_WAIT_MS: String(resolvedConfig.reconWaitMs),
    ...(process.env.PATH === undefined ? {} : { PATH: process.env.PATH }),
    ...(process.env.DSH_MEDIA_FFMPEG === undefined ? {} : { DSH_MEDIA_FFMPEG: process.env.DSH_MEDIA_FFMPEG }),
    ...(process.env.DSH_MEDIA_FFPROBE === undefined ? {} : { DSH_MEDIA_FFPROBE: process.env.DSH_MEDIA_FFPROBE }),
    ...Object.fromEntries(WHISPER_INFERENCE_ENV.flatMap((name) => process.env[name] === undefined ? [] : [[name, process.env[name]]])),
    ...overrides,
  };
  return env;
}

/**
 * Apply the dsh-copilot-media plugin. The plugin owns one lazy Rust worker supervisor. All media
 * domain rules, SQLite access and native sidecars live in that worker; this entry only wires the
 * host lifecycle, tool schemas/renders, identity/source grants, image consent/attachment writes and
 * Settings remote-methods.
 */
export async function apply(ctx: Context, config: MediaConfig = {}, runtimeOptions: MediaRuntimeOptions = {}): Promise<void> {
  const resolvedConfig = resolveMediaConfig(config);
  const dataDir = runtimeOptions.dataDir ?? resolveMediaDataDir();
  // An explicit host-injected OutboundPolicy wins. Otherwise an operator consent/license policy is built
  // only when the plugin config opted in with a non-empty policy object; absent config keeps the default
  // fail-closed gate (no policy => no frame pull and no saveImages). Invalid config yields a deny-all policy.
  const outboundPolicy: OutboundPolicy | undefined = runtimeOptions.outboundPolicy ?? (
    resolvedConfig.outboundOperatorPolicy === undefined
      ? undefined
      : createOperatorOutboundPolicy(resolvedConfig.outboundOperatorPolicy, { audit: runtimeOptions.outboundPolicyAudit ?? operatorOutboundAuditToStderr })
  );

  // One plugin instance owns one lazy media worker supervisor. Constructing it spawns nothing;
  // the Rust worker starts on first use, drains on hot reload and is cleaned up on unload.
  const reconPreferenceStore = createReconPreferenceStore(dataDir);
  const initialReconEnabled = reconPreferenceStore.load() ?? resolvedConfig.reconEnabled;
  const workerEnv = workerEnvironment(dataDir, { ...resolvedConfig, reconEnabled: initialReconEnabled }, {
    ...(runtimeOptions.reconGatePassed === undefined ? {} : { DSH_MEDIA_RECON_GATE_PASSED: runtimeOptions.reconGatePassed === true ? '1' : '0' }),
    ...(runtimeOptions.workerEnvironment ?? {}),
  });
  const mediaWorker = new MediaWorkerSupervisor({
    env: workerEnv,
    ...(runtimeOptions.hostInfer === undefined ? {} : { hostInfer: runtimeOptions.hostInfer }),
  });
  const mediaModule = new RustMediaModule(mediaWorker);
  const mediaAdministration = new RustMediaAdministration(mediaWorker);
  const reconAuditSink: MediaReconAuditSink = runtimeOptions.reconAudit ?? operatorReconAuditToStderr;
  const auditRecon = (event: MediaReconAuditEvent): void => {
    try { reconAuditSink(event); } catch { /* a host audit sink failure never changes a media decision */ }
  };
  const service = new MediaService({
    administration: mediaAdministration,
    toolTimeoutMs: resolvedConfig.toolTimeoutMs,
    reconAudit: auditRecon,
    persistReconEnabled: (enabled: boolean): void => {
      reconPreferenceStore.save(enabled);
      // A fresh/lazily restarted worker is seeded from this same env object, so a saved preference
      // survives worker restarts without making the worker database the source of the user setting.
      workerEnv.DSH_MEDIA_RECON_ENABLED = enabled ? '1' : '0';
    },
  });

  ctx.effect(() => () => mediaWorker.close(), 'dsh-copilot-media: media-worker');
  ctx.effect(() => ctx.provide('copilotMediaWorker', mediaWorker), 'dsh-copilot-media: media-worker service');
  ctx.effect(() => ctx.provide('copilotMedia', service), 'dsh-copilot-media: service');

  const host = ctx as unknown as InjectHostLike;
  const imageCapability = createImageCapabilityResolver(ctx);
  const resolveImageCapability = async (exec: MediaToolExecContext, signal: AbortSignal): Promise<'supported' | 'unsupported' | 'unknown'> => {
    const attachmentStore = host.get('attachments') as { saveImages?: unknown } | undefined;
    if (attachmentStore === undefined || typeof attachmentStore.saveImages !== 'function') return 'unknown';
    return imageCapability(exec, signal);
  };

  const toolHost: MediaToolHost = {
    createContext: (exec, options) => createMediaCallContext(ctx, exec, options),
    resolveImageCapability,
    toolTimeoutMs: () => resolvedConfig.toolTimeoutMs,
    ...(outboundPolicy === undefined ? {} : { outboundPolicy }),
    inspectDelivery: (input, ctx) => mediaAdministration.inspectDelivery(input, ctx),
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
  };
  // Host-only recon boundary: pass host/session opt-out facts into the domain (never model
  // arguments), cancel that session's in-flight jobs on opt-out, and emit content-free audit.
  const reconOptOutOption = runtimeOptions.reconOptOut;
  const isHostOptedOut = async (ctx: MediaCallCtx): Promise<boolean> => {
    if (reconOptOutOption === undefined) return false;
    if (typeof reconOptOutOption === 'boolean') return reconOptOutOption;
    try { return (await reconOptOutOption(reconSubject(ctx))) === true; }
    catch { return true; } // fail closed: a failed host opt-out lookup never starts analysis
  };
  const cancelSessionRecon = async (sessionId: string | undefined): Promise<readonly string[]> => {
    if (sessionId === undefined) return [];
    try {
      const result = await mediaAdministration.recon({ action: 'cancel', sessionId }, reconAdminCallCtx(resolvedConfig.toolTimeoutMs));
      return result.cancelledJobIds;
    } catch { return []; }
  };
  const auditSkippedRecon = async (result: MediaOpenResult | MediaOverviewResult, requested: boolean | undefined, subject: ReturnType<typeof reconSubject>): Promise<void> => {
    if (result.reconnaissance !== undefined || requested === false) return;
    try {
      const state = await mediaAdministration.recon({ action: 'status' }, reconAdminCallCtx(resolvedConfig.toolTimeoutMs));
      if (state.reason === undefined) return;
      auditRecon({
        at: new Date().toISOString(), type: 'decision', source: 'host', enabled: false, effectiveEnabled: state.effectiveEnabled,
        reason: state.reason,
        ...(subject.sessionId === undefined ? {} : { sessionId: subject.sessionId }),
        ...(subject.turnId === undefined ? {} : { turnId: subject.turnId }),
      });
    } catch { /* a policy read failure must not alter the tool result; its notice already explains the skip */ }
  };
  const auditHostOptOut = async (ctx: MediaCallCtx, requested: boolean | undefined): Promise<{ subject: ReturnType<typeof reconSubject>; jobIds: readonly string[] }> => {
    const subject = reconSubject(ctx);
    const jobIds = await cancelSessionRecon(subject.sessionId);
    auditRecon({
      at: new Date().toISOString(), type: 'opt-out', source: 'host', reason: 'opted_out',
      ...(subject.sessionId === undefined ? {} : { sessionId: subject.sessionId }),
      ...(subject.turnId === undefined ? {} : { turnId: subject.turnId }),
      ...(jobIds.length === 0 ? {} : { jobIds }),
    });
    if (requested === true) {
      auditRecon({
        at: new Date().toISOString(), type: 'decision', source: 'host', enabled: false, effectiveEnabled: false, reason: 'opted_out',
        ...(subject.sessionId === undefined ? {} : { sessionId: subject.sessionId }),
        ...(subject.turnId === undefined ? {} : { turnId: subject.turnId }),
      });
    }
    return { subject, jobIds };
  };
  const auditCallReconOptOut = (requested: boolean | undefined, subject: ReturnType<typeof reconSubject>): void => {
    if (requested !== false) return;
    auditRecon({
      at: new Date().toISOString(), type: 'opt-out', source: 'call', reason: 'recon_false',
      ...(subject.sessionId === undefined ? {} : { sessionId: subject.sessionId }),
      ...(subject.turnId === undefined ? {} : { turnId: subject.turnId }),
    });
  };
  const reconControlledModule: MediaToolModule = {
    async open(input, ctx) {
      if (await isHostOptedOut(ctx)) {
        const { subject } = await auditHostOptOut(ctx, input.recon);
        return mediaModule.open({ ...input, reconOptOut: true }, ctx);
      }
      const subject = reconSubject(ctx);
      auditCallReconOptOut(input.recon, subject);
      const result = await mediaModule.open(input, ctx);
      await auditSkippedRecon(result, input.recon, subject);
      return result;
    },
    async overview(input, ctx) {
      if (await isHostOptedOut(ctx)) {
        await auditHostOptOut(ctx, input.recon);
        return mediaModule.overview({ ...input, reconOptOut: true }, ctx);
      }
      const subject = reconSubject(ctx);
      auditCallReconOptOut(input.recon, subject);
      const result = await mediaModule.overview(input, ctx);
      await auditSkippedRecon(result, input.recon, subject);
      return result;
    },
    search: (input, ctx) => mediaModule.search(input, ctx),
    read: (input, ctx) => mediaModule.read(input, ctx),
    inspect: (input, ctx) => mediaModule.inspect(input, ctx),
    pullInspectArtifact: (ref, ctx) => mediaModule.pullInspectArtifact(ref, ctx),
  };
  const tools = createMediaTools(reconControlledModule, toolHost);

  if (host.get('tools') === undefined) service.addDegraded('missing-service:tools');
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
export type { MediaWorkerHostInferConfig } from './infrastructure/media-worker/supervisor.ts';
