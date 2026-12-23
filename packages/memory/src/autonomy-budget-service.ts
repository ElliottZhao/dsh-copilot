/** Installs the T15 autonomy-budget public methods without growing the already at-cap facade file. */
import { AUTONOMY_BUDGET_R0_CONFIG, evaluateAutonomyBudgetWindow, type AutonomyBudgetWindowApplyInput, type AutonomyBudgetWindowApplyResult } from './autonomy-budget.ts';
import { listPolicyDecisions, reportAutonomyState } from './promotion-policy-service.ts';
import type { PolicyDecision } from './promotion-policy-contracts.ts';
import type { MemoryScopeInput } from './contracts.ts';

export interface AutonomyBudgetAuditFilter {
  readonly scope?: MemoryScopeInput | undefined;
  readonly source?: string | undefined;
  readonly limit?: number | undefined;
}

declare module './service.ts' {
  interface MemoryService {
    /** Evaluate one frozen sliding-window autonomy budget and persist it into the shared policy state. */
    applyAutonomyBudgetWindow(input: AutonomyBudgetWindowApplyInput): AutonomyBudgetWindowApplyResult;
    /** Content-free policy-decision audit rows for automatic autonomy downgrade/suspend/recovery. */
    listAutonomyBudgetAudit(filter?: AutonomyBudgetAuditFilter): readonly PolicyDecision[];
  }
}

export function installAutonomyBudgetMethods(MemoryServiceClass: { prototype: object }): void {
  const proto = MemoryServiceClass.prototype as Record<string, unknown>;
  Object.defineProperty(proto, 'applyAutonomyBudgetWindow', {
    configurable: true, writable: true,
    value: function applyAutonomyBudgetWindow(this: Parameters<typeof reportAutonomyState>[0], input: AutonomyBudgetWindowApplyInput): AutonomyBudgetWindowApplyResult {
      const window = evaluateAutonomyBudgetWindow(input, AUTONOMY_BUDGET_R0_CONFIG);
      const state = reportAutonomyState(this, {
        scope: input.scope, source: input.source, autonomyScale: window.autonomyScale,
        ...(window.reliabilityLcb === null ? {} : { reliabilityLcb: window.reliabilityLcb }),
        ...(window.harmRate === null ? {} : { harmRate: window.harmRate }),
        freezeFactor: window.freezeFactor,
        reliabilityThreshold: AUTONOMY_BUDGET_R0_CONFIG.reliabilityThreshold,
        harmRatePauseThreshold: AUTONOMY_BUDGET_R0_CONFIG.harmRatePauseThreshold,
        windowKey: input.windowKey,
      });
      return { window, state };
    },
  });
  Object.defineProperty(proto, 'listAutonomyBudgetAudit', {
    configurable: true, writable: true,
    value: function listAutonomyBudgetAudit(this: Parameters<typeof listPolicyDecisions>[0], filter: AutonomyBudgetAuditFilter = {}): readonly PolicyDecision[] {
      const decisions = listPolicyDecisions(this, {
        kind: 'autonomy_budget',
        ...(filter.scope === undefined ? {} : { scope: filter.scope }),
        ...(filter.limit === undefined ? {} : { limit: filter.limit }),
      });
      if (typeof filter.source !== 'string' || filter.source.length === 0) return decisions;
      const needle = JSON.stringify(filter.source);
      return decisions.filter((decision) => decision.triggerRef === needle || decision.triggerRef?.startsWith('[' + needle) === true);
    },
  });
}
