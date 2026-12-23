/** Production wiring of the recall -> use -> outcome -> credit -> posterior -> promotion/demotion loop (spec #37). */
import type { MemoryServiceHost } from './memory-service-host.ts';
import type { TaskOutcome } from './evaluation-contracts.ts';
import { getLedgerDatabase } from './ledger-database.ts';
import { getRecordHeader } from './memory-record-store.ts';
import {
  getMemoryValuePosterior, listMemoryUses, listRecallAttributions, listRecallReceipts,
  recordRecallAttribution, settleOutcomeCredit,
} from './recall-credit-service.ts';
import { recordVerificationEvidence } from './promotion-policy-service.ts';
import { safeErrorCode } from './diagnostics.ts';

export interface OutcomeLoopReport {
  readonly outcomeRef: string;
  readonly attributions: string[];
  readonly credits: string[];
  readonly policyDecisions: string[];
  readonly errors: string[];
}

export function advanceOutcomeLoop(host: MemoryServiceHost, outcome: TaskOutcome): OutcomeLoopReport {
  const report: OutcomeLoopReport = { outcomeRef: outcome.id, attributions: [], credits: [], policyDecisions: [], errors: [] };
  const ledger = host.requireLedger();
  const db = getLedgerDatabase(ledger);
  const verified = outcome.outcomeClass === 'verified_success';
  const failed = outcome.outcomeClass === 'failed' || outcome.outcomeClass === 'corrected';
  try {
    const receipts = listRecallReceipts(host, { taskId: outcome.taskId, limit: 200 });
    if (verified) {
      for (const receipt of receipts) {
        for (const item of receipt.injected) {
          try {
            const uses = listMemoryUses(host, { recallEventId: receipt.recallEventId, versionId: item.versionId, limit: 50 })
              .filter((use) => use.logicalId === item.logicalId && (use.useKind === 'applied' || use.useKind === 'cited' || use.useKind === 'read_expanded'));
            if (uses.length === 0) continue; // exposure without observed use is not credit
            const existing = listRecallAttributions(host, { outcomeRef: outcome.id, recallEventId: receipt.recallEventId, memoryVersionId: item.versionId, limit: 10 });
            if (existing.length > 0) continue;
            const attribution = recordRecallAttribution(host, {
              recallEventId: receipt.recallEventId, logicalId: item.logicalId, versionId: item.versionId,
              contentTruth: 'verified_true',
              effect: { estimand: 'inclusion', design: 'hard_verification', method: 'verified-outcome' },
              verification: { passed: true, independent: true, source: 'hard_verification', ref: outcome.verificationRunIds[0] ?? outcome.id },
              outcomeRef: outcome.id, taskId: outcome.taskId, sessionId: outcome.sessionId, turn: outcome.turn,
              outcomeClass: outcome.outcomeClass, independenceKey: 'outcome:' + outcome.id,
              verificationRefs: outcome.verificationRunIds,
            });
            report.attributions.push(attribution.id);
          } catch (error) { report.errors.push('attribution:' + safeErrorCode(error, 'failed')); }
        }
      }
    }
    if (!verified && outcome.outcomeClass !== 'cancelled' && outcome.outcomeClass !== 'timeout') {
      try {
        // Negative branch: a failed host verification run bound to a recalled memory version is
        // high-confidence evidence that the applied/cited memory content was false for this task.
        const failedRuns = db.prepare(`SELECT r.id AS run_id, c.logical_id, c.memory_version_id
          FROM verification_runs r JOIN validation_contracts c ON c.id = r.contract_id
          WHERE r.task_id = ? AND r.invalidated = 0 AND r.passed = 0`).all(outcome.taskId) as unknown as {
          readonly run_id: string; readonly logical_id: string; readonly memory_version_id: string;
        }[];
        for (const run of failedRuns) {
          for (const receipt of receipts) {
            for (const item of receipt.injected) {
              if (item.logicalId !== run.logical_id || item.versionId !== run.memory_version_id) continue;
              try {
                const hardUses = listMemoryUses(host, { recallEventId: receipt.recallEventId, versionId: item.versionId, limit: 50 })
                  .filter((use) => use.logicalId === item.logicalId && (use.useKind === 'applied' || use.useKind === 'cited'));
                if (hardUses.length === 0) continue;
                const existing = listRecallAttributions(host, { outcomeRef: outcome.id, recallEventId: receipt.recallEventId, memoryVersionId: item.versionId, limit: 10 });
                if (existing.length > 0) continue;
                const attribution = recordRecallAttribution(host, {
                  recallEventId: receipt.recallEventId, logicalId: item.logicalId, versionId: item.versionId,
                  contentTruth: 'verified_false',
                  effect: { estimand: 'inclusion', design: 'hard_verification', method: 'verified-outcome' },
                  verification: { passed: false, independent: true, source: 'hard_verification', ref: run.run_id },
                  cause: 'false',
                  outcomeRef: outcome.id, taskId: outcome.taskId, sessionId: outcome.sessionId, turn: outcome.turn,
                  outcomeClass: outcome.outcomeClass, independenceKey: 'outcome:' + outcome.id + ':run:' + run.run_id,
                  verificationRefs: [run.run_id],
                });
                report.attributions.push(attribution.id);
              } catch (error) { report.errors.push('negative-attribution:' + safeErrorCode(error, 'failed')); }
            }
          }
        }
      } catch (error) { report.errors.push('negative-attribution:' + safeErrorCode(error, 'failed')); }
    }
    // Settle whatever hard evidence exists for this outcome (including pre-recorded attributions).
    const settlement = settleOutcomeCredit(host, {
      outcomeRef: outcome.id, taskId: outcome.taskId, outcomeClass: outcome.outcomeClass,
      hardVerifiedSuccess: verified,
    });
    for (const credit of settlement.credits) report.credits.push(credit.id);
    if (settlement.credits.length === 0) return report;
    const noticed = new Set<string>();
    for (const credit of settlement.credits) {
      try {
        const posterior = getMemoryValuePosterior(host, credit.memoryVersionId);
        const header = getRecordHeader(db, credit.logicalId);
        if (header === undefined) continue;
        const targetVersionId = header.latest_version_id;
        if (credit.polarity > 0 && posterior.promotionEligible && !noticed.has('promote:' + credit.logicalId)) {
          const decision = recordVerificationEvidence(host, {
            memoryVersionId: targetVersionId, kind: 'reuse_success',
            independenceKey: 'credit:' + credit.id, coveragePath: 'verified-outcome-credit', hardVerified: true,
            sourceRef: 'credit:' + credit.id, outcomeRef: outcome.id, taskId: outcome.taskId,
            note: 'verified outcome credit; posterior nEff/confidence meets promotion thresholds',
          });
          report.policyDecisions.push(decision.decision.id);
          noticed.add('promote:' + credit.logicalId);
        } else if (credit.polarity < 0 && posterior.degradationEligible && !noticed.has('demote:' + credit.logicalId)) {
          const decision = recordVerificationEvidence(host, {
            memoryVersionId: targetVersionId, kind: 'negative_evidence',
            independenceKey: 'credit:' + credit.id, coveragePath: 'verified-outcome-credit', hardVerified: true,
            sourceRef: 'credit:' + credit.id, outcomeRef: outcome.id, taskId: outcome.taskId,
            note: 'misled-memory-defect posterior lower bound meets degradation threshold',
          });
          report.policyDecisions.push(decision.decision.id);
          noticed.add('demote:' + credit.logicalId);
        }
      } catch (error) { report.errors.push('policy:' + safeErrorCode(error, 'failed')); }
    }
  } catch (error) { report.errors.push('loop:' + safeErrorCode(error, 'failed')); }
  void failed;
  return report;
}
