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

/** Host-issued media call context. Grants come only from the current turn's user-provided inputs. */
export interface MediaCallCtx extends CallCtx {
  readonly turnId: string;
  readonly inputs: readonly MediaInputGrant[];
  readonly imageCapability: MediaImageCapability;
}

export type MediaSourceRequest =
  | { readonly kind: 'local_path'; readonly locator: string }
  | { readonly kind: 'dsh_attachment'; readonly attachmentId: string };

export interface MediaOpenRequest {
  readonly source: MediaSourceRequest;
}

export interface MediaIndexingState {
  readonly state: 'structure_only';
  readonly heavyAnalysis: false;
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
}

export interface MediaOverviewRequest {
  readonly mediaId: string;
  readonly range?: TimeRange;
  readonly level?: 'brief' | 'standard' | 'detailed';
  readonly limit?: number;
  readonly confirm?: boolean;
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
}

export interface MediaInspectFrame {
  readonly index: number;
  readonly atMs: number;
  readonly width: number;
  readonly height: number;
  readonly artifact: ArtifactRef;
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

/** Settings/model-management role. Kept separate from the five model-facing use cases. */
export interface MediaAdministration {
  runtime(input: MediaRuntimeAdminRequest, ctx: CallCtx): Promise<MediaRuntimeStatus>;
  index(input: MediaIndexAdminRequest, ctx: CallCtx): Promise<MediaIndexAdminResult>;
  analyze(input: MediaAnalysisAdminRequest, ctx: CallCtx): Promise<MediaAnalysisAdminResult>;
  maintain(input: MediaMaintenanceAdminRequest, ctx: CallCtx): Promise<MediaMaintenanceAdminResult>;
  music(input: MediaMusicAdminRequest, ctx: CallCtx): Promise<MediaMusicAdminResult>;
  inspectDelivery(input: MediaInspectDeliveryAdminRequest, ctx: CallCtx): Promise<MediaInspectDeliveryAdminResult>;
}

export interface ReconEnsureRequest {
  readonly mediaId: string;
  readonly range?: TimeRange;
  readonly policy?: 'default' | 'refresh';
  readonly confirm?: boolean;
}

export interface ReconEnsureResult {
  readonly mediaId: string;
  readonly status: 'ready' | 'queued' | 'running' | 'noop';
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
