/** Explicit host ports. Every dependency that changes across hosts is injected here, never imported. */
import type { ArtifactRef, CallCtx, ScopeRef, TimeRange } from './core.ts';
import type { DomainErrorCode } from './error.ts';
import type { JsonValue } from './json.ts';
import type { MediaInputGrant } from './media.ts';
import type { MemoryKind } from './memory.ts';
import type { EvaluatorModelRequest, EvaluatorModelResult } from './memory-evaluation.ts';

export const HOST_INFER_OPERATIONS = ['complete', 'embed', 'rerank', 'classify'] as const;
export type HostInferOperation = (typeof HOST_INFER_OPERATIONS)[number];

export const OUTBOUND_PURPOSES = ['display_inline', 'display_attachment', 'publish', 'persist'] as const;
export type OutboundPurpose = (typeof OUTBOUND_PURPOSES)[number];

export const STORE_KINDS = ['memory-ledger', 'media-library'] as const;
export type StoreKind = (typeof STORE_KINDS)[number];

export const ID_PREFIXES = [
  'request', 'recall', 'envelope', 'evidence', 'commitment', 'record', 'media',
  'job', 'artifact', 'audit', 'skill', 'attachment', 'snapshot',
  'space', 'member', 'mref', 'control',
  'reflect', 'obs', 'page', 'pagerev',
  'wrule', 'wpred', 'ent', 'eal', 'emg', 'wexp', 'wconf',
  'decision', 'use', 'attr', 'credit', 'cf',
  'goal', 'prog', 'evalbatch', 'traj', 'outcome', 'strat', 'evalrun', 'evaljob', 'cost', 'step',
  'vcon', 'vaud', 'vdep', 'vrun', 'vreval',
  'pev', 'pdec', 'cgate',
] as const;
export type IdPrefix = (typeof ID_PREFIXES)[number];

/** Deterministic host clock. Timestamps are ISO-8601 UTC strings; monotonic time is milliseconds. */
export interface Clock {
  now(): string;
  monotonicNowMs(): number;
}

export interface Ids {
  next(prefix: IdPrefix): string;
}

export interface StoreRequest {
  readonly kind: StoreKind;
  readonly namespace?: string;
}

export interface StoreDescriptor {
  readonly kind: StoreKind;
  readonly dataDir: string;
  readonly databasePath: string;
  readonly schemaVersion: number;
  readonly lockMode: 'exclusive';
}

/** Resolves the plugin-owned location; the Rust core is the sole SQLite opener/owner. */
export interface StoreFactory {
  resolve(request: StoreRequest, ctx: CallCtx): Promise<StoreDescriptor>;
}

export interface SessionReadRequest {
  readonly sessionId: string;
  readonly fromSeq?: number;
  readonly toSeqExclusive?: number;
  readonly limit?: number;
}

export interface SessionEvent {
  readonly sessionId: string;
  readonly seq: number;
  readonly kind: string;
  readonly occurredAt: string;
  readonly payload: JsonValue;
}

export interface SessionEventsPage {
  readonly events: readonly SessionEvent[];
  readonly nextSeq: number | null;
}

/** Read-only session event source. It never accepts model-supplied session ids as authority. */
export interface SessionEvents {
  read(request: SessionReadRequest, ctx: CallCtx): Promise<SessionEventsPage>;
}

export interface MediaInputsResolveRequest {
  readonly turnId: string;
  readonly locator?: string;
  readonly attachmentId?: string;
}

/** Resolves a source descriptor against current-turn user grants. Never invents authorization. */
export interface MediaInputs {
  resolve(request: MediaInputsResolveRequest, ctx: CallCtx): Promise<MediaInputGrant | undefined>;
}

export interface ModelTarget {
  readonly provider: string;
  readonly model: string;
  readonly credentialRef?: string;
}

export interface HostInferRequest {
  readonly operation: HostInferOperation;
  readonly target: ModelTarget;
  readonly input: JsonValue;
  readonly timeoutMs?: number;
}

export interface HostInferUsage {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
}

export interface HostInferResult {
  readonly output: JsonValue;
  readonly usage?: HostInferUsage;
}

/**
 * Reverse host-inference port. Credentials are resolved per operation by the host adapter from
 * logical credentialRef values; secrets never cross this interface, enter Rust or get logged.
 */
export interface HostInfer {
  infer(request: HostInferRequest, ctx: CallCtx): Promise<HostInferResult>;
}

export interface MemoryExtractionRequest {
  readonly sourceText: string;
  readonly sourceKind: string;
  readonly scopes: readonly ScopeRef[];
  readonly existingCandidates?: readonly string[];
  readonly model?: ModelTarget;
}

export interface ExtractedCandidate {
  readonly content: string;
  readonly kind: MemoryKind;
  readonly predicate?: string;
  readonly confidence?: number;
  readonly evidenceExcerpt?: string;
}

export interface MemoryExtractionResult {
  readonly candidates: readonly ExtractedCandidate[];
}

/** Bounded host-model synthesis over cited excerpts. The domain owns budgets and validation. */
export interface MemorySynthesisRequest {
  readonly operation: string;
  readonly sourceText: string;
  readonly maxChars: number;
  readonly scopes: readonly ScopeRef[];
  readonly citations: readonly string[];
}

export interface MemorySynthesisResult {
  readonly text: string;
  readonly model?: string;
  readonly provider?: string;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly totalTokens?: number;
}

export interface EmbedRequest {
  readonly texts: readonly string[];
  readonly model?: ModelTarget;
}

export interface EmbedResult {
  readonly vectors: readonly (readonly number[])[];
  readonly model: string;
}

export interface RerankRequest {
  readonly query: string;
  readonly documents: readonly string[];
  readonly model?: ModelTarget;
}

export interface RerankResult {
  readonly order: readonly number[];
  readonly scores?: readonly number[];
}

/** Memory-side model port. Results are proposals/inputs only and never write commitments directly. */
export interface MemoryModels {
  extractCandidates(request: MemoryExtractionRequest, ctx: CallCtx): Promise<MemoryExtractionResult>;
  embed(request: EmbedRequest, ctx: CallCtx): Promise<EmbedResult>;
  rerank(request: RerankRequest, ctx: CallCtx): Promise<RerankResult>;
  /** Optional bounded synthesis for background consolidation/reflection. */
  synthesize?(request: MemorySynthesisRequest, ctx: CallCtx): Promise<MemorySynthesisResult>;
  /** Optional structured evaluator: judge goal criteria into criterion observations. */
  evaluateCriteria?(request: EvaluatorModelRequest, ctx: CallCtx): Promise<EvaluatorModelResult>;
}

export interface OutboundCheckRequest {
  readonly kind: 'image';
  readonly principalId: string;
  readonly purpose: OutboundPurpose;
  readonly sourceKind: 'local_path' | 'dsh_attachment' | 'derived_artifact';
  readonly mediaId?: string;
  readonly attachmentId?: string;
  readonly mediaType?: string;
}

export interface OutboundDecision {
  readonly allowed: boolean;
  readonly code?: DomainErrorCode;
  readonly reason?: string;
}

/** Host/operator outbound policy: image consent and license checks (never inferred by the core). */
export interface OutboundPolicy {
  check(request: OutboundCheckRequest, ctx: CallCtx): Promise<OutboundDecision>;
}

export interface SkillPublication {
  readonly outboxId: string;
  readonly skillName: string;
  readonly description: string;
  readonly content: string;
  readonly scope: ScopeRef;
  readonly version: string;
  /** Rust-owned model invocation gate carried through the outbox; the host projects it verbatim. */
  readonly modelInvocable: boolean;
}

export interface PublicationRequest {
  readonly kind: 'memory-skill';
  readonly action: 'upsert' | 'withdraw';
  readonly publication: SkillPublication;
}

export interface PublicationReceipt {
  readonly publicationId: string;
  readonly status: 'published' | 'withdrawn';
}

/** Host-owned side of the memory skill outbox (ctx.skills.registerProvider/write files). */
export interface PublicationGate {
  publish(request: PublicationRequest, ctx: CallCtx): Promise<PublicationReceipt>;
}

export interface ImageAttachment {
  readonly artifact: ArtifactRef;
  readonly width: number;
  readonly height: number;
  readonly label?: string;
}

export interface SaveImagesRequest {
  readonly requestId: string;
  readonly images: readonly ImageAttachment[];
}

export interface SavedAttachment {
  readonly attachmentId: string;
  readonly artifactId: string;
  readonly mediaType: string;
  readonly width: number;
  readonly height: number;
  readonly bytes: number;
  readonly sha256: string;
}

/** Host is the only attachment writer. The adapter fetches/validates bytes then calls attachments.saveImages. */
export interface AttachmentSink {
  saveImages(request: SaveImagesRequest, ctx: CallCtx): Promise<readonly SavedAttachment[]>;
}

export interface MediaProbeRequest {
  readonly hostPath: string;
  readonly contentHash?: string;
}

export interface MediaProbeSummary {
  readonly durationMs: number;
  readonly container: string;
  readonly streamCount: number;
  readonly audioStreams: number;
  readonly videoStreams: number;
}

export interface MediaFrameTarget {
  readonly atMs: number;
  readonly width: number;
  readonly height: number;
}

export interface MediaFrameExtractRequest {
  readonly hostPath: string;
  readonly targets: readonly MediaFrameTarget[];
}

export interface MediaFrameArtifact {
  readonly atMs: number;
  readonly width: number;
  readonly height: number;
  readonly artifact: ArtifactRef;
}

export interface MediaRangeAnalyzeRequest {
  readonly hostPath: string;
  readonly streamIndex: number;
  readonly range: TimeRange;
  readonly language?: string;
}

export interface MediaTranscriptSegment {
  readonly streamIndex: number;
  readonly startMs: number;
  readonly endMs: number;
  readonly text: string;
  readonly language?: string;
}

export interface MediaTagObservation {
  readonly startMs: number;
  readonly endMs: number;
  readonly label: string;
  readonly score: number;
}

export interface MediaSpeakerTurn {
  readonly startMs: number;
  readonly endMs: number;
  readonly speakerId: string;
}

/** Media runtime adapters (ffmpeg/whisper/tags/diarization) injected for deterministic contract tests. */
export interface MediaAnalyzers {
  probe(request: MediaProbeRequest, ctx: CallCtx): Promise<MediaProbeSummary>;
  extractFrames(request: MediaFrameExtractRequest, ctx: CallCtx): Promise<readonly MediaFrameArtifact[]>;
  transcribe(request: MediaRangeAnalyzeRequest, ctx: CallCtx): Promise<readonly MediaTranscriptSegment[]>;
  tag(request: MediaRangeAnalyzeRequest, ctx: CallCtx): Promise<readonly MediaTagObservation[]>;
  diarize(request: MediaRangeAnalyzeRequest, ctx: CallCtx): Promise<readonly MediaSpeakerTurn[]>;
  embedAudio(request: MediaRangeAnalyzeRequest, ctx: CallCtx): Promise<readonly number[]>;
}

/** Request handed to the host VerificationCommands port. Rust never spawns a process. */
export interface HostVerificationRunRequest {
  readonly commandId: string;
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly timeoutMs: number;
  readonly outputCap: number;
}

export interface HostVerificationRunResult {
  readonly exitCode: number | null;
  readonly startedAt: string;
  readonly endedAt: string;
  readonly output: string;
  readonly outputHash?: string;
  readonly workspaceFingerprint?: string;
  readonly commit?: string;
  readonly hostServiceVersion?: string;
}

/** Explicit host command port. The adapter only executes argv and reports observed facts. */
export interface VerificationCommands {
  run(request: HostVerificationRunRequest, ctx: CallCtx): Promise<HostVerificationRunResult>;
}
