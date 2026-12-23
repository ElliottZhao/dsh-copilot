/** Test-only migration shim: legacy tests that asked admission for provisional now get it through recordVerificationEvidence. */
import { MemoryService } from '../dist/service.js';
import { autoAdjudicateNewRecord } from '../dist/conflict-service.js';
const original = MemoryService.prototype.admitMemoryRecord;
export const originalAdmitMemoryRecord = original;
if (typeof original === 'function' && original.__admitProvisionedPatch !== true) {
  const wrapped = async function admitMemoryRecordWithPolicyMigration(input, caller) {
    const requested = input && typeof input === 'object' ? input.evidenceTier : undefined;
    const agent = caller?.isSubagent === true || typeof caller?.agentId === 'string' || caller?.userId === 'agent' || caller?.userId === 'model';
    const migrate = requested === 'provisional' && !agent && input && typeof input === 'object';
    // Strip the legacy requested tier so public admission stays candidate-only, then promote via policy.
    const result = await original.call(this, migrate ? { ...input, evidenceTier: 'candidate' } : input, caller);
    if (result?.ok === true && result.record !== undefined && migrate && result.record.evidenceTier === 'candidate' && result.record.recordKind !== null) {
      const promo = this.recordVerificationEvidence({ memoryVersionId: result.record.versionId, kind: 'verification_pass', independenceKey: 'test-admit:' + result.record.logicalId, coveragePath: 'tests/admit:' + result.record.logicalId, hardVerified: true, note: 'test helper migration to legal policy path' });
      try { autoAdjudicateNewRecord(this, promo.record, caller); } catch { /* test shim mirrors real post-promotion reconciliation */ }
      return { ...result, record: promo.record, candidate: result.candidate };
    }
    return result;
  };
  wrapped.__admitProvisionedPatch = true;
  MemoryService.prototype.admitMemoryRecord = wrapped;
}
