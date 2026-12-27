/** Host-agnostic media domain contract: five use cases, admin role, internal reconnaissance, DTOs. */
import type { ArtifactRef, CallCtx, TimeRange } from './core.ts';
import type { DomainErrorCode } from './error.ts';
import type { JsonValue } from './json.ts';
import { MEDIA_CONTRACT_VERSION } from './versions.ts';

export { MEDIA_CONTRACT_VERSION };
export const MEDIA_DOMAIN_CONTRACT_VERSION = MEDIA_CONTRACT_VERSION;

export const MEDIA_SEARCH_MODES = ['lexical', 'hybrid', 'semantic'] as const;
export type MediaSearchMode = (typeof MEDIA_SEARCH_MODES)[number];

export const MEDIA_INSPECT_MODALITIES = ['frames', 'audio'] as const;
export type MediaInspectModality = (typeof MEDIA_INSPECT_MODALITIES)[number];

export type MediaImageCapability = 'supported' | 'unsupported' | 'unknown';

export interface MediaInputGrant {
  readonly kind: 'local_path' | 'dsh_attachment';
  readonly locator: string;
  readonly hostPath: string;
  readonly attachmentId?: string;
  readonly displayName?: string;
  readonly declaredBytes?: number;
}

/**
 * Host-resolved live session lineage. Constructed only by the host adapter from live Session/agent
 * state (never from model arguments); a fork or resume gets a new opaque instanceId. The worker
 * binds durable access grants to this lineage instead of trusting a mediaId or a turn id.
 */
export interface MediaCallLineage {
  readonly sessionId: string;
  readonly instanceId: string;
  readonly origin: 'fresh' | 'fork' | 'resume' | 'subagent';
  readonly parentSessionId?: string;
}

/**
 * Host-issued media call context. `inputs` is only current-turn source provenance; durable access
 * grants live in the Rust worker data layer and are bound to the caller's principal and lineage.
 */
export interface MediaCallCtx extends CallCtx {
  readonly turnId: string;
  readonly inputs: readonly MediaInputGrant[];
  readonly imageCapability: MediaImageCapability;
  readonly lineage?: MediaCallLineage;
}

export type MediaSourceRequest =
  | { readonly kind: 'local_path'; readonly locator: string }
  | { readonly kind: 'dsh_attachment'; readonly attachmentId: string };

export interface MediaOpenRequest {
  readonly source: MediaSourceRequest;
  /**
   * Bounded reconnaissance override for this call. Omitted follows the effective automatic policy
   * (user preference AND host publication gate); true explicitly requests bounded reconnaissance;
   * false skips reconnaissance for this call. Never an alias of any confirmation flag.
   */
  readonly recon?: boolean;
  /**
   * Host-attested opt-out for this call (Spec #64). Produced only by the host adapter from its own
   * user/session preference seam, never from model tool arguments. It skips both automatic and
   * explicit reconnaissance for this call and outranks the saved user preference.
   */
  readonly reconOptOut?: boolean;
}

export interface MediaIndexingState {
  /** `structure_only`: no reconnaissance ran; `structure_and_recon`: bounded observation samples are indexed; `recon_pending`: a bounded job is still running in the background. */
  readonly state: 'structure_only' | 'structure_and_recon' | 'recon_pending';
  /** True only when full-media/heavy analysis ran. Bounded reconnaissance never sets this. */
  readonly heavyAnalysis: boolean;
}

export interface MediaTaskSummary {
  readonly jobId: string;
  readonly kind: string;
  readonly status: string;
  readonly progress?: number;
}

export interface MediaCoverageSummary {
  readonly audioMs: number;
  readonly speechMs: number;
  readonly tagMs: number;
  readonly speakerMs: number;
  readonly videoMs: number;
  readonly coverageUnknown: boolean;
}

export interface MediaOpenResult {
  readonly mediaId: string;
  readonly status: 'opened' | 'existing';
  readonly contentHash: string;
  readonly sizeBytes: number;
  readonly durationMs: number;
  readonly deduplicated: boolean;
  readonly sourceKind: 'local_path' | 'dsh_attachment';
  readonly indexing: MediaIndexingState;
  readonly coverageUnknown: boolean;
  readonly notice: string;
  readonly reconnaissance?: MediaReconnaissance;
  readonly reconJobId?: string;
}

export interface MediaOverviewRequest {
  readonly mediaId: string;
  readonly range?: TimeRange;
  readonly level?: 'brief' | 'standard' | 'detailed';
  readonly limit?: number;
  readonly confirm?: boolean;
  /** Bounded reconnaissance override. Omitted follows the effective automatic policy (user preference AND host publication gate); true explicitly requests bounded reconnaissance; false skips it for this call. Never an alias of confirm. */
  readonly recon?: boolean;
  /** Host-attested per-call opt-out (Spec #64); skips both automatic and explicit reconnaissance. */
  readonly reconOptOut?: boolean;
}

export interface MediaOverviewResult {
  readonly mediaId: string;
  readonly durationMs: number;
  readonly range?: TimeRange;
  readonly coverage: MediaCoverageSummary;
  readonly semanticStatus: 'not_analyzed' | 'available' | 'partial';
  readonly structuralStatus: 'not_analyzed' | 'available' | 'partial';
  readonly tasks: readonly MediaTaskSummary[];
  readonly next: readonly string[];
  readonly notice: string;
  /** Present when bounded reconnaissance was requested (explicitly or by the effective automatic policy) or reused for this owner. */
  readonly reconnaissance?: MediaReconnaissance;
  /** Durable job id for the reconnaissance that produced (or is producing) this result. */
  readonly reconJobId?: string;
}

export interface MediaSearchRequest {
  readonly mediaId: string;
  readonly query: string;
  readonly range?: TimeRange;
  readonly modalities?: readonly string[];
  readonly speakerId?: string;
  readonly label?: string;
  readonly limit?: number;
  readonly maxChars?: number;
  readonly mode?: MediaSearchMode;
}

export interface MediaSearchHit {
  readonly evidenceId: string;
  readonly modality: string;
  readonly streamId?: string;
  readonly startMs: number;
  readonly endMs: number;
  readonly text: string;
  readonly score: number;
  readonly speakerId?: string;
  readonly label?: string;
  readonly kind?: string;
  readonly streamIndex?: number;
  readonly excerptTruncated?: boolean;
  readonly matchReason?: string;
  readonly matchedTerms?: readonly string[];
  readonly matchedTermCount?: number;
  readonly phraseMatch?: boolean;
  readonly lexicalScore?: number | null;
  readonly semanticScore?: number | null;
  readonly semanticCosine?: number | null;
  readonly basis?: string;
  readonly confidence?: number;
  readonly createdAt?: string;
  readonly speaker?: MediaSearchSpeakerAnnotation;
}

export interface MediaSearchResult {
  readonly mediaId: string;
  readonly status: 'ok' | 'no_hits';
  readonly hits: readonly MediaSearchHit[];
  readonly total: number;
  readonly returned: number;
  readonly truncated: boolean;
  readonly effectiveMode: MediaSearchMode;
  readonly degraded: readonly string[];
  readonly notice: string;
  /** Optional older-contract compatible detail produced by the Rust worker core (never required for a minimal result). */
  readonly durationMs?: number;
  readonly range?: TimeRange;
  readonly continuation?: string | null;
  readonly limits?: MediaSearchLimits;
  readonly requested?: MediaSearchRequested;
  readonly coverage?: MediaSearchCoverage;
  readonly coverageStatement?: string;
  readonly coverageUnknown?: boolean;
  readonly speakerCoverage?: MediaSearchCoverage | null;
  readonly speakerCoverageStatement?: string | null;
  readonly index?: MediaSearchIndexInfo;
  readonly retrieval?: MediaSearchRetrieval;
  readonly embeddingIndex?: MediaEmbeddingIndexInfo | null;
}

export interface MediaSearchCoverageGap {
  readonly streamId: string;
  readonly streamIndex: number;
  readonly startMs: number;
  readonly endMs: number;
}

export interface MediaSearchCoverageStream {
  readonly streamId: string;
  readonly streamIndex: number;
  readonly streamKind: string;
  readonly codec: string;
  readonly status: 'not_analyzed' | 'partial' | 'full';
  readonly covered: readonly TimeRange[];
  readonly gaps: readonly TimeRange[];
  readonly coveredMs: number;
  readonly gapMs: number;
  readonly indexedEvidenceCount: number;
}

export interface MediaSearchCoverage {
  readonly range: TimeRange;
  readonly modalities: readonly string[];
  readonly status: 'full' | 'partial' | 'none' | 'not_applicable';
  readonly complete: boolean;
  readonly coveredMs: number;
  readonly gapMs: number;
  readonly gaps: readonly MediaSearchCoverageGap[];
  readonly streams: readonly MediaSearchCoverageStream[];
  readonly indexScope: string;
  readonly note: string;
  readonly coverageUnknown: boolean;
}

export interface MediaSearchIndexInfo {
  readonly builderId: string;
  readonly builderVersion: string;
  readonly schemaVersion: number;
  readonly tokenizerId: string;
  readonly tokenizerVersion: string;
  readonly model: string | null;
  readonly state: 'ready' | 'rebuilt';
  readonly rebuilt: boolean;
  readonly rebuildReason: 'missing' | 'stale' | 'corrupt' | 'version_mismatch' | null;
  readonly indexedDocuments: number;
  readonly builtAt: string | null;
}

export interface MediaSearchWeights {
  readonly lexical: number;
  readonly semantic: number;
}

export interface MediaEmbeddingModelInfo {
  readonly id: string;
  readonly version: string;
  readonly model: string;
  readonly modelVersion: string;
  readonly modelSha256: string | null;
  readonly dimension: number;
  readonly textVersion: string;
  readonly dtype: string;
  readonly provider: string;
  readonly backend: string;
  readonly batchSize: number;
  readonly embeddingKey: string;
}

export interface MediaEmbeddingIndexInfo {
  readonly indexId: string;
  readonly indexVersion: string;
  readonly schemaVersion: number;
  readonly embeddingKey: string;
  readonly state: 'ready' | 'rebuilt' | 'unavailable';
  readonly rebuilt: boolean;
  readonly rebuildReason: 'missing' | 'stale' | 'corrupt' | 'version_mismatch' | 'model_changed' | null;
  readonly expectedDocuments: number;
  readonly indexedDocuments: number;
  readonly embeddedNow: number;
  readonly reusedDocuments: number;
  readonly batchSize: number | null;
  readonly builtAt: string | null;
  readonly model: MediaEmbeddingModelInfo | null;
}

export interface MediaSearchRetrieval {
  readonly requestedMode: MediaSearchMode;
  readonly effectiveMode: MediaSearchMode;
  readonly degraded: boolean;
  readonly degradedReasons: readonly string[];
  readonly queryEmbedded: boolean;
  readonly lexicalCandidates: number;
  readonly semanticCandidates: number;
  readonly mergedCandidates: number;
  readonly weights: MediaSearchWeights | null;
  readonly minCosine: number | null;
  readonly embedding: MediaEmbeddingModelInfo | null;
  readonly embeddingIndex: MediaEmbeddingIndexInfo | null;
  readonly note: string;
}

export interface MediaSearchLimits {
  readonly items: number;
  readonly defaultItems: number;
  readonly maxItems: number;
  readonly maxChars: number;
  readonly usedChars: number;
  readonly excerptMaxChars: number;
}

export interface MediaSearchRequested {
  readonly mediaId: string;
  readonly query: string;
  readonly range: TimeRange;
  readonly modalities: readonly string[] | null;
  readonly speakerId: string | null;
  readonly label: string | null;
  readonly limit: number;
  readonly maxChars: number;
  readonly mode: MediaSearchMode;
}

export interface MediaSearchSpeakerAnnotation {
  readonly status: 'assigned' | 'conflict' | 'unassigned' | 'not_analyzed';
  readonly speakerId: string | null;
  readonly speakerIds: readonly string[];
  readonly method: string | null;
  readonly confidence: number | null;
  readonly reason: string | null;
}

export interface MediaReadRequest {
  readonly mediaId: string;
  readonly range?: TimeRange;
  readonly modalities?: readonly string[];
  readonly limit?: number;
  readonly maxChars?: number;
  readonly cursor?: string;
  readonly confirm?: boolean;
}

export interface MediaReadItem {
  readonly evidenceId: string;
  readonly modality: string;
  readonly streamId?: string;
  readonly startMs: number;
  readonly endMs: number;
  readonly text: string;
  readonly kind?: string;
  readonly speakerId?: string;
}

export interface MediaReadResult {
  readonly mediaId: string;
  readonly status: 'ok' | 'gap';
  readonly range?: TimeRange;
  readonly items: readonly MediaReadItem[];
  readonly total: number;
  readonly returned: number;
  readonly truncated: boolean;
  readonly nextCursor: string | null;
  readonly coverage: MediaCoverageSummary;
  readonly notice: string;
}

export interface MediaInspectCrop {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface MediaInspectRequest {
  readonly mediaId: string;
  readonly range?: TimeRange;
  readonly modalities?: readonly MediaInspectModality[];
  readonly fps?: number;
  readonly resolution?: string;
  readonly size?: string;
  readonly crop?: MediaInspectCrop;
  /** Host-owned two-phase delivery: record pending coverage until the host confirms or rejects what it attached. */
  readonly deferDelivery?: boolean;
}

export interface MediaInspectFrame {
  readonly index: number;
  readonly atMs: number;
  readonly width: number;
  readonly height: number;
  readonly artifact: ArtifactRef;
}

/** One untrusted transcript interval returned by a worker-owned audio analyzer. */
export interface MediaInspectAudioSegment {
  readonly evidenceId: string;
  readonly streamIndex: number;
  readonly startMs: number;
  readonly endMs: number;
  readonly text: string;
}

/** Speech analysis actually delivered or reused from worker-owned evidence. */
export interface MediaInspectAudio {
  readonly streamIndex: number;
  readonly language?: string;
  readonly segments: readonly MediaInspectAudioSegment[];
  readonly analyzerId: string;
  readonly analyzerVersion: string;
  readonly model?: string;
  readonly reused: boolean;
}

export interface MediaInspectResult {
  readonly mediaId: string;
  readonly status: 'ok' | 'partial' | 'gap';
  readonly range: TimeRange;
  readonly frames: readonly MediaInspectFrame[];
  readonly missing: readonly string[];
  readonly imageDelivery: 'images' | 'text_degraded' | 'not_requested';
  readonly reused: boolean;
  readonly notice: string;
  /** Present only when the audio modality was requested and speech transcription ran or was reused. */
  readonly audio?: MediaInspectAudio;
}

/** Five use-case methods only. Reconnaissance is an internal seam and is not a sixth tool. */
export interface MediaModule {
  open(input: MediaOpenRequest, ctx: MediaCallCtx): Promise<MediaOpenResult>;
  overview(input: MediaOverviewRequest, ctx: MediaCallCtx): Promise<MediaOverviewResult>;
  search(input: MediaSearchRequest, ctx: MediaCallCtx): Promise<MediaSearchResult>;
  read(input: MediaReadRequest, ctx: MediaCallCtx): Promise<MediaReadResult>;
  inspect(input: MediaInspectRequest, ctx: MediaCallCtx): Promise<MediaInspectResult>;
}

export const MEDIA_RUNTIME_ADMIN_ACTIONS = [
  'status', 'download', 'retry-download', 'cancel-download', 'select-tier', 'select-runtime',
  'remove-artifact', 'remove-all-artifacts', 'smoke-test',
] as const;
export type MediaRuntimeAdminAction = (typeof MEDIA_RUNTIME_ADMIN_ACTIONS)[number];

export interface MediaRuntimeStatus {
  readonly generatedAt: string;
  readonly ready: boolean;
  readonly degraded: readonly string[];
  readonly selectedTier: string;
  readonly selectedRuntime: string;
  readonly installedArtifacts: readonly string[];
  readonly speechAvailable: boolean;
  readonly tagAvailable: boolean;
  readonly semanticSearchAvailable: boolean;
  readonly notice: string;
  /** Optional worker-produced presentation detail for host Settings; never required by domain callers. */
  readonly detail?: JsonValue;
  /** Live worker reconnaissance preference/effective state (Spec #64); absent from older workers. */
  readonly recon?: MediaReconRuntimeState;
}

export const MEDIA_RECON_ADMIN_ACTIONS = ['status', 'set-preference', 'cancel'] as const;
export type MediaReconAdminAction = (typeof MEDIA_RECON_ADMIN_ACTIONS)[number];

/** Host-only reconnaissance administration (Spec #64). Never a model-facing tool. */
export interface MediaReconAdminRequest {
  readonly action: MediaReconAdminAction;
  readonly enabled?: boolean;
  readonly sessionId?: string;
  readonly jobId?: string;
  readonly mediaId?: string;
}

/** Worker-owned live reconnaissance state: saved user preference, publication gate and effective default. */
export interface MediaReconRuntimeState {
  readonly preference: boolean;
  readonly gatePassed: boolean;
  readonly effectiveEnabled: boolean;
  /** Why the effective default is off: `disabled` (user preference), `gate_unavailable` (host gate), or absent when enabled. */
  readonly reason?: MediaReconReason;
  readonly activeJobs: number;
  readonly queuedJobs: number;
}

/** Result of a host-only reconnaissance administration action. */
export interface MediaReconAdminResult extends MediaReconRuntimeState {
  readonly ok: boolean;
  readonly cancelledJobIds: readonly string[];
}

export interface MediaRuntimeAdminRequest {
  readonly action: MediaRuntimeAdminAction;
  readonly artifactId?: string;
  readonly confirmed?: boolean;
  readonly tierId?: string;
  readonly runtimeId?: string;
}

export interface MediaIndexAdminRequest {
  readonly mediaId: string;
  readonly index: 'search' | 'embedding';
  readonly action: 'status' | 'rebuild' | 'drop';
}

export interface MediaIndexAdminResult {
  readonly ok: boolean;
  readonly mediaId: string;
  readonly index: 'search' | 'embedding';
  readonly action: 'status' | 'rebuild' | 'drop';
  readonly state: string;
  readonly rebuilt: boolean;
  readonly dropped: boolean;
  readonly message?: string;
}

export interface MediaAnalysisAdminRequest {
  readonly action: 'rerun' | 'cancel' | 'resume';
  readonly target: 'light' | 'speakers' | 'tags' | 'speech' | 'diarization';
  readonly mediaId?: string;
  readonly jobId?: string;
  readonly input?: JsonValue;
}

export interface MediaAnalysisAdminResult {
  readonly ok: boolean;
  readonly mediaId?: string;
  readonly jobId?: string;
  readonly task?: MediaTaskSummary;
  readonly status?: string;
  readonly message?: string;
}

/** Real worker stage boundary for a running analysis task (no fabricated model percentages). */
export interface MediaAnalysisProgress {
  readonly taskId: string;
  readonly kind: string;
  readonly status: string;
  readonly progress: number;
  readonly stage: string;
}

export interface MediaAnalysisAdminOptions {
  /** Receives credited worker progress events when the host supplies a job id for this call. */
  readonly onProgress?: (progress: MediaAnalysisProgress) => void;
}

export interface MediaMaintenanceAdminRequest {
  readonly action:
    | 'run-maintenance'
    | 'maintenance-status'
    | 'purge'
    | 'delete'
    | 'refresh-source'
    | 'refresh-sources'
    | 'consistency-check'
    | 'consistency-repair'
    | 'list-tasks'
    | 'list-cleanup-audit'
    | 'migration-status'
    | 'source-state';
  readonly mediaId?: string;
  readonly dryRun?: boolean;
  readonly trigger?: string;
  readonly limit?: number;
}

export interface MediaMaintenanceAdminResult {
  readonly ok: boolean;
  readonly status?: string;
  readonly tasks?: readonly MediaTaskSummary[];
  readonly audit?: readonly JsonValue[];
  readonly report?: JsonValue;
}

export interface MediaMusicAdminRequest {
  readonly action: 'register-work' | 'register-recording' | 'link-recording' | 'export-domain';
  readonly payload?: JsonValue;
}

export interface MediaMusicAdminResult {
  readonly ok: boolean;
  readonly record?: JsonValue;
  readonly export?: JsonValue;
}

export interface MediaInspectDeliveryAdminRequest {
  readonly action: 'confirm' | 'reject';
  readonly requestId: string;
  readonly delivered?: JsonValue;
  readonly errorCode?: string;
}

export interface MediaInspectDeliveryAdminResult {
  readonly ok: boolean;
  readonly requestId: string;
  readonly code?: DomainErrorCode;
}

/**
 * Host-only access-grant administration (Spec #55 / #56). Not a model tool and never callable by
 * model arguments: `grant` is the explicit opt-in + re-grant path for a new session lineage,
 * `revoke` invalidates a live grant, and `list` projects grant metadata without source paths.
 */
export interface MediaAccessAdminRequest {
  readonly action: 'list' | 'grant' | 'revoke';
  readonly mediaId?: string;
  readonly grantId?: string;
  readonly sourceId?: string;
  readonly principalId?: string;
  readonly sessionId?: string;
  readonly instanceId?: string;
  readonly origin?: 'fresh' | 'fork' | 'resume' | 'subagent';
  readonly parentSessionId?: string;
  readonly ops?: readonly MediaGrantOp[];
  readonly ttlMs?: number;
}

/** Opaque, path-free projection of one durable access grant (interactive or job-scoped). */
export interface MediaAccessGrantSummary {
  readonly grantId: string;
  readonly scope: 'interactive' | 'job';
  readonly principalId: string;
  readonly sessionId: string;
  readonly instanceId: string;
  readonly lineageOrigin: 'fresh' | 'fork' | 'resume' | 'subagent';
  readonly mediaId: string;
  readonly sourceId: string;
  readonly contentHash: string;
  readonly ops: readonly MediaGrantOp[];
  readonly issuedAt: string;
  readonly renewedAt: string;
  readonly expiresAt: string;
  readonly revokedAt?: string;
  readonly jobId?: string;
}

export interface MediaAccessAdminResult {
  readonly ok: boolean;
  readonly grants?: readonly MediaAccessGrantSummary[];
  readonly grant?: MediaAccessGrantSummary;
  readonly revoked?: number;
}

type MediaGrantOp = 'overview' | 'read' | 'search' | 'inspect';

/** Settings/model-management role. Kept separate from the five model-facing use cases. */
export interface MediaAdministration {
  runtime(input: MediaRuntimeAdminRequest, ctx: CallCtx): Promise<MediaRuntimeStatus>;
  recon(input: MediaReconAdminRequest, ctx: CallCtx): Promise<MediaReconAdminResult>;
  index(input: MediaIndexAdminRequest, ctx: CallCtx): Promise<MediaIndexAdminResult>;
  analyze(input: MediaAnalysisAdminRequest, ctx: CallCtx, options?: MediaAnalysisAdminOptions): Promise<MediaAnalysisAdminResult>;
  maintain(input: MediaMaintenanceAdminRequest, ctx: CallCtx): Promise<MediaMaintenanceAdminResult>;
  music(input: MediaMusicAdminRequest, ctx: CallCtx): Promise<MediaMusicAdminResult>;
  inspectDelivery(input: MediaInspectDeliveryAdminRequest, ctx: CallCtx): Promise<MediaInspectDeliveryAdminResult>;
  access(input: MediaAccessAdminRequest, ctx: CallCtx): Promise<MediaAccessAdminResult>;
}

/**
 * Structured bounded-reconnaissance result (Spec #55 / #57). This is not a free-text summary: the
 * main agent writes any overview from these observations, each of which cites immutable evidence.
 * All eight observation kinds, basis/verification/sourceStream/reason values are reserved here so
 * later tickets only add behavior.
 */
export type MediaReconStatus = 'queued' | 'complete' | 'partial' | 'running' | 'unavailable' | 'deferred_budget';
export type MediaReconObservationKind = 'transcript' | 'frame' | 'frame_observation' | 'subtitle_text'
  | 'ocr_text' | 'audio_tag' | 'scene' | 'speaker';
export type MediaReconBasis = 'observed' | 'inferred';
export type MediaReconVerification = 'audio_confirmed' | 'frame_confirmed' | 'unconfirmed';
export type MediaReconSourceStream = 'audio' | 'video' | 'subtitle' | 'metadata' | 'unknown';
export type MediaReconReason = 'explicit_request' | 'automatic' | 'gate_unavailable' | 'disabled' | 'opted_out' | 'text_only'
  | 'no_audio' | 'no_video' | 'analyzer_unavailable' | 'image_not_permitted' | 'vram_insufficient'
  | 'turn_quota' | 'session_quota' | 'budget_exhausted' | 'cancelled' | 'timeout'
  | 'source_stale' | 'analysis_failed' | 'worker_restart' | 'partial';

/** Field-level provenance for every displayable recon string. Media-derived text is never system text. */
export interface MediaReconText {
  readonly value: string;
  readonly provenance: 'system' | 'untrusted_media';
  readonly truncated?: boolean;
}

export interface MediaReconObservation {
  readonly observationId: string;
  readonly kind: MediaReconObservationKind;
  readonly streamId?: string;
  readonly startMs?: number;
  readonly endMs?: number;
  readonly atMs?: number;
  readonly text?: MediaReconText;
  readonly label?: MediaReconText;
  readonly evidenceIds: readonly string[];
  readonly artifactId?: string;
  readonly basis: MediaReconBasis;
  readonly analyzer: string;
  readonly model?: string;
  readonly version: string;
  readonly runId?: string;
  readonly sourceStream: MediaReconSourceStream;
  readonly verification: MediaReconVerification;
}

export interface MediaReconLimits {
  readonly policyVersion: number;
  readonly maxAudioMs: number;
  readonly maxAudioWindows: number;
  readonly maxFrames: number;
  readonly maxFramePixels: number;
  readonly maxTotalPixels: number;
  readonly maxWallMs: number;
  readonly maxAnalyzerCalls: number;
  readonly maxObservationChars: number;
  readonly maxObservations: number;
  readonly maxTotalChars: number;
  readonly maxTagWindows: number;
  /** Hard retry ceiling for reconnaissance analyzers (default 0: never retry automatically). */
  readonly maxRetries: number;
  /** Versioned per-turn and per-owner session reconnaissance quotas (Spec #60). */
  readonly quota?: {
    readonly turn: { readonly audioMs: number; readonly frames: number; readonly jobs: number; readonly media: number };
    readonly session: { readonly audioMs: number; readonly frames: number; readonly speechCalls: number; readonly jobs: number };
  };
  readonly used: {
    readonly audioMs: number;
    readonly audioWindows: number;
    readonly frames: number;
    readonly totalPixels: number;
    readonly wallMs: number;
    readonly analyzerCalls: number;
    readonly observations: number;
    readonly chars: number;
  };
}

export interface MediaReconSampled {
  readonly audioWindows: readonly { readonly startMs: number; readonly endMs: number; readonly reason: string }[];
  readonly frameTimesMs: readonly number[];
  readonly sampledAudioMs: number;
  readonly totalDurationMs: number;
}

export interface MediaReconnaissance {
  readonly status: MediaReconStatus;
  readonly jobId?: string;
  readonly sampled: MediaReconSampled;
  readonly coverageUnknown: boolean;
  readonly observations: readonly MediaReconObservation[];
  readonly limits: MediaReconLimits;
  readonly notice: MediaReconText;
  readonly truncated: boolean;
  readonly reused: boolean;
  readonly reason?: MediaReconReason;
  /** Media whose bounded reconnaissance was deferred in this turn (quota exceeded). */
  readonly deferredMediaIds?: readonly string[];
}

export interface ReconEnsureRequest {
  readonly mediaId: string;
  readonly range?: TimeRange;
  readonly policy?: 'default' | 'refresh';
  readonly confirm?: boolean;
}

export interface ReconEnsureResult {
  readonly mediaId: string;
  readonly status: 'ready' | 'queued' | 'running' | 'noop' | 'unavailable' | 'deferred_budget';
  readonly jobId?: string;
  readonly snapshotId?: string;
}

export interface ReconSnapshotRequest {
  readonly mediaId: string;
  readonly range?: TimeRange;
}

export interface ReconSnapshot {
  readonly snapshotId: string;
  readonly mediaId: string;
  readonly capturedAt: string;
  readonly ready: boolean;
  readonly coverage: MediaCoverageSummary;
  readonly tasks: readonly MediaTaskSummary[];
  readonly missing: readonly string[];
}

export interface ReconCancelRequest {
  readonly mediaId: string;
  readonly jobId?: string;
  readonly reason?: string;
}

export interface ReconCancelResult {
  readonly mediaId: string;
  readonly cancelled: boolean;
  readonly jobIds: readonly string[];
  readonly status: 'idle' | 'cancelling' | 'cancelled' | 'not_found';
}

/** Internal media-core deep module; exposed to the core's orchestration only. */
export interface Reconnaissance {
  ensure(input: ReconEnsureRequest, ctx: MediaCallCtx): Promise<ReconEnsureResult>;
  snapshot(input: ReconSnapshotRequest, ctx: MediaCallCtx): Promise<ReconSnapshot>;
  cancel(input: ReconCancelRequest, ctx: MediaCallCtx): Promise<ReconCancelResult>;
}
