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
