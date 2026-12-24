/** Compile-only probes: future contract suites can implement these roles without any host package. */
import type { CallCtx } from '../../src/core.ts';
import type {
  MemoryAdministration,
  MemoryAdminQueryRequest, MemoryAdminQueryResult,
  MemoryAdminReviewRequest, MemoryAuditAdminRequest, MemoryAuditAdminResult,
  MemoryControlAdminRequest, MemoryControlAdminResult,
  MemoryGovernRequest, MemoryGovernResult,
  MemoryIngestRequest, MemoryIngestResult,
  MemoryMaintainRequest, MemoryMaintainResult,
  MemoryModule, MemoryModuleStatus,
  MemoryRecallRequest, MemoryRecallResult,
  MemoryRememberRequest, MemoryRememberResult,
  MemorySkillAdminRequest, MemorySkillAdminResult,
  MemoryPromotionModule, MemoryPromotionRequest, MemoryPromotionResult,
  MemoryTransferRequest, MemoryTransferResult,
} from '../../src/memory.ts';

class MemoryModuleSkeleton implements MemoryModule {
  async ingest(_input: MemoryIngestRequest, _ctx: CallCtx): Promise<MemoryIngestResult> { throw new Error('contract skeleton'); }
  async recall(_input: MemoryRecallRequest, _ctx: CallCtx): Promise<MemoryRecallResult> { throw new Error('contract skeleton'); }
  async remember(_input: MemoryRememberRequest, _ctx: CallCtx): Promise<MemoryRememberResult> { throw new Error('contract skeleton'); }
  async govern(_input: MemoryGovernRequest, _ctx: CallCtx): Promise<MemoryGovernResult> { throw new Error('contract skeleton'); }
  async transfer(_input: MemoryTransferRequest, _ctx: CallCtx): Promise<MemoryTransferResult> { throw new Error('contract skeleton'); }
  async maintain(_input: MemoryMaintainRequest, _ctx: CallCtx): Promise<MemoryMaintainResult> { throw new Error('contract skeleton'); }
}

class MemoryAdministrationSkeleton implements MemoryAdministration {
  async status(_ctx: CallCtx): Promise<MemoryModuleStatus> { throw new Error('contract skeleton'); }
  async query(_input: MemoryAdminQueryRequest, _ctx: CallCtx): Promise<MemoryAdminQueryResult> { throw new Error('contract skeleton'); }
  async review(_input: MemoryAdminReviewRequest, _ctx: CallCtx): Promise<MemoryGovernResult> { throw new Error('contract skeleton'); }
  async manageSkills(_input: MemorySkillAdminRequest, _ctx: CallCtx): Promise<MemorySkillAdminResult> { throw new Error('contract skeleton'); }
  async manageControl(_input: MemoryControlAdminRequest, _ctx: CallCtx): Promise<MemoryControlAdminResult> { throw new Error('contract skeleton'); }
  async inspectAudit(_input: MemoryAuditAdminRequest, _ctx: CallCtx): Promise<MemoryAuditAdminResult> { throw new Error('contract skeleton'); }
}

class MemoryPromotionModuleSkeleton implements MemoryPromotionModule {
  async promotion(_input: MemoryPromotionRequest, _ctx: CallCtx): Promise<MemoryPromotionResult> { throw new Error('contract skeleton'); }
}

export const memoryContractSkeletons: readonly unknown[] = [
  new MemoryModuleSkeleton(),
  new MemoryAdministrationSkeleton(),
  new MemoryPromotionModuleSkeleton(),
];
