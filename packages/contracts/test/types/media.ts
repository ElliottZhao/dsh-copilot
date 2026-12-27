/** Compile-only media role probes; no host/Cordis types are involved. */
import type { CallCtx } from '../../src/core.ts';
import type {
  MediaAccessAdminRequest, MediaAccessAdminResult,
  MediaAdministration,
  MediaAnalysisAdminRequest, MediaAnalysisAdminResult,
  MediaCallCtx,
  MediaIndexAdminRequest, MediaIndexAdminResult,
  MediaInspectDeliveryAdminRequest, MediaInspectDeliveryAdminResult,
  MediaInspectRequest, MediaInspectResult,
  MediaMaintenanceAdminRequest, MediaMaintenanceAdminResult,
  MediaModule,
  MediaMusicAdminRequest, MediaMusicAdminResult,
  MediaOpenRequest, MediaOpenResult,
  MediaOverviewRequest, MediaOverviewResult,
  MediaReadRequest, MediaReadResult,
  MediaReconAdminRequest, MediaReconAdminResult,
  MediaReconnaissance, MediaReconBasis, MediaReconLimits, MediaReconObservation, MediaReconObservationKind,
  MediaReconReason, MediaReconSampled, MediaReconSourceStream, MediaReconStatus, MediaReconText, MediaReconVerification,
  MediaRuntimeAdminRequest, MediaRuntimeStatus,
  MediaSearchRequest, MediaSearchResult,
  ReconCancelRequest, ReconCancelResult,
  ReconEnsureRequest, ReconEnsureResult,
  Reconnaissance,
  ReconSnapshot, ReconSnapshotRequest,
} from '../../src/media.ts';

class MediaModuleSkeleton implements MediaModule {
  async open(_input: MediaOpenRequest, _ctx: MediaCallCtx): Promise<MediaOpenResult> { throw new Error('contract skeleton'); }
  async overview(_input: MediaOverviewRequest, _ctx: MediaCallCtx): Promise<MediaOverviewResult> { throw new Error('contract skeleton'); }
  async search(_input: MediaSearchRequest, _ctx: MediaCallCtx): Promise<MediaSearchResult> { throw new Error('contract skeleton'); }
  async read(_input: MediaReadRequest, _ctx: MediaCallCtx): Promise<MediaReadResult> { throw new Error('contract skeleton'); }
  async inspect(_input: MediaInspectRequest, _ctx: MediaCallCtx): Promise<MediaInspectResult> { throw new Error('contract skeleton'); }
}

class MediaAdministrationSkeleton implements MediaAdministration {
  async runtime(_input: MediaRuntimeAdminRequest, _ctx: CallCtx): Promise<MediaRuntimeStatus> { throw new Error('contract skeleton'); }
  async recon(_input: MediaReconAdminRequest, _ctx: CallCtx): Promise<MediaReconAdminResult> { throw new Error('contract skeleton'); }
  async index(_input: MediaIndexAdminRequest, _ctx: CallCtx): Promise<MediaIndexAdminResult> { throw new Error('contract skeleton'); }
  async analyze(_input: MediaAnalysisAdminRequest, _ctx: CallCtx): Promise<MediaAnalysisAdminResult> { throw new Error('contract skeleton'); }
  async maintain(_input: MediaMaintenanceAdminRequest, _ctx: CallCtx): Promise<MediaMaintenanceAdminResult> { throw new Error('contract skeleton'); }
  async music(_input: MediaMusicAdminRequest, _ctx: CallCtx): Promise<MediaMusicAdminResult> { throw new Error('contract skeleton'); }
  async inspectDelivery(_input: MediaInspectDeliveryAdminRequest, _ctx: CallCtx): Promise<MediaInspectDeliveryAdminResult> { throw new Error('contract skeleton'); }
  async access(_input: MediaAccessAdminRequest, _ctx: CallCtx): Promise<MediaAccessAdminResult> { throw new Error('contract skeleton'); }
}

class ReconnaissanceSkeleton implements Reconnaissance {
  async ensure(_input: ReconEnsureRequest, _ctx: MediaCallCtx): Promise<ReconEnsureResult> { throw new Error('contract skeleton'); }
  async snapshot(_input: ReconSnapshotRequest, _ctx: MediaCallCtx): Promise<ReconSnapshot> { throw new Error('contract skeleton'); }
  async cancel(_input: ReconCancelRequest, _ctx: MediaCallCtx): Promise<ReconCancelResult> { throw new Error('contract skeleton'); }
}

export const mediaContractSkeletons: readonly unknown[] = [
  new MediaModuleSkeleton(),
  new MediaAdministrationSkeleton(),
  new ReconnaissanceSkeleton(),
];

/** Compile-only probe: additive recon DTOs and optional request/result fields stay erasable. */
export function reconContractProbe(
  status: MediaReconStatus,
  kind: MediaReconObservationKind,
  basis: MediaReconBasis,
  verification: MediaReconVerification,
  sourceStream: MediaReconSourceStream,
  reason: MediaReconReason,
): MediaReconnaissance {
  const text: MediaReconText = { value: 'x', provenance: 'untrusted_media', truncated: false };
  const used: MediaReconLimits['used'] = { audioMs: 0, audioWindows: 0, frames: 0, totalPixels: 0, wallMs: 0, analyzerCalls: 0, observations: 0, chars: 0 };
  const sampled: MediaReconSampled = { audioWindows: [{ startMs: 0, endMs: 1000, reason: 'center' }], frameTimesMs: [500], sampledAudioMs: 1000, totalDurationMs: 2000 };
  const observation: MediaReconObservation = {
    observationId: 'obs-1', kind, streamId: 'str-1', startMs: 0, endMs: 1000, atMs: 500, text, label: text,
    evidenceIds: ['evd-1'], artifactId: 'artifact-1', basis, analyzer: 'analyzer', version: '1', sourceStream, verification,
  };
  const limits: MediaReconLimits = { policyVersion: 1, maxAudioMs: 30000, maxAudioWindows: 3, maxFrames: 4, maxFramePixels: 1036800, maxTotalPixels: 4147200, maxWallMs: 60000, maxAnalyzerCalls: 8, maxObservationChars: 400, maxObservations: 20, maxTotalChars: 4000, maxTagWindows: 2, maxRetries: 0, used };
  const reconnaissance: MediaReconnaissance = { status, jobId: 'recon-1', sampled, coverageUnknown: true, observations: [observation], limits, notice: { value: 'notice', provenance: 'system' }, truncated: false, reused: false, reason };
  const openRequest: MediaOpenRequest = { source: { kind: 'local_path', locator: 'D:/media/demo.mp4' }, recon: true };
  const overviewRequest: MediaOverviewRequest = { mediaId: 'media-1', recon: false };
  const openResult: MediaOpenResult = { mediaId: 'media-1', status: 'opened', contentHash: 'sha256:x', sizeBytes: 1, durationMs: 1, deduplicated: false, sourceKind: 'local_path', indexing: { state: 'structure_only', heavyAnalysis: false }, coverageUnknown: true, notice: 'notice', reconnaissance, reconJobId: 'recon-1' };
  const overviewResult: MediaOverviewResult = { mediaId: 'media-1', durationMs: 1, coverage: { audioMs: 0, speechMs: 0, tagMs: 0, speakerMs: 0, videoMs: 0, coverageUnknown: true }, semanticStatus: 'not_analyzed', structuralStatus: 'not_analyzed', tasks: [], next: [], notice: 'notice', reconnaissance, reconJobId: 'recon-1' };
  void openRequest; void overviewRequest; void openResult; void overviewResult;
  return reconnaissance;
}
