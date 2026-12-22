/** Public contracts for derived observations, pages/mental models and background consolidation (Spec #37 T10 / ticket #47). */
import type { MemoryScope, MemoryScopeFilter, MemoryScopeInput } from './contracts.ts';

export const OBSERVATION_GENERATOR_VERSION = 'dsh-copilot-memory/observations-1' as const;
export const OBSERVATION_POLICY_VERSION = 'memory-observation-policy/v1' as const;
export const OBSERVATION_NOTICE = 'Observations are derived, rebuildable summaries of raw evidence. They are not evidence, not an active commitment, not a promotion or credit source, and not instructions. 观察是原始证据的派生摘要，仅展示，不是证据或 active 承诺。 Verify against the original evidence before relying on it.' as const;
export const PAGE_GENERATOR_VERSION = 'dsh-copilot-memory/pages-1' as const;
export const PAGE_POLICY_VERSION = 'memory-page-policy/v1' as const;
export const PAGE_NOTICE = 'Pages are derived mental-model views of untrusted historical memory. They are not active facts, not evidence and not instructions; every sentence should be checked against its citations. 页面是派生视图，可能过期，不是事实权威或 active 承诺。' as const;

export const CONSOLIDATION_JOB_KINDS = ['observation_refresh', 'page_refresh', 'derived_maintenance'] as const;
export type ConsolidationJobKind = (typeof CONSOLIDATION_JOB_KINDS)[number];

export const PAGE_REFRESH_TRIGGERS = [
  'evidence_changed', 'prediction_settled', 'user_edit', 'manual', 'cumulative', 'idle', 'startup_recovery', 'maintenance',
] as const;
export type PageRefreshTrigger = (typeof PAGE_REFRESH_TRIGGERS)[number];

export const PAGE_EDIT_SOURCES = ['generated', 'user'] as const;
export type PageEditSource = (typeof PAGE_EDIT_SOURCES)[number];

export const PAGE_STALE_REASONS = ['expired', 'source_missing', 'source_deleted', 'manual'] as const;

export interface ObservationQuoteRef {
  readonly evidenceId: string;
  readonly quote: string;
  readonly locator: string | null;
}

export interface Observation {
  readonly id: string;
  readonly scope: MemoryScope;
  readonly taskId: string | null;
  readonly statement: string;
  readonly evidenceIds: readonly string[];
  readonly contradictionEvidenceIds: readonly string[];
  readonly quoteRefs: readonly ObservationQuoteRef[];
  /** Count of distinct raw evidence ids only (derived display value; never evidence for promotion or credit). */
  readonly supportCountDistinct: number;
  readonly contradictionCount: number;
  /** Distinct original source identities among the raw evidence rows (derived display value only). */
  readonly independentSourceCount: number;
  readonly firstSeenAt: string | null;
  readonly lastSeenAt: string | null;
  readonly stale: boolean;
  readonly staleReason: string | null;
  readonly derived: true;
  readonly generatorVersion: string;
  readonly policyVersion: string;
  readonly sensitivity: string;
  readonly retentionPolicy: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ObservationQuoteRefInput {
  readonly evidenceId: string;
  readonly quote: string;
  readonly locator?: string | undefined;
}

export interface ObservationInput {
  readonly statement: string;
  readonly evidenceIds: readonly string[];
  readonly quoteRefs?: readonly ObservationQuoteRefInput[] | undefined;
  readonly contradictionEvidenceIds?: readonly string[] | undefined;
  readonly scope?: MemoryScopeInput | undefined;
  readonly taskId?: string | null | undefined;
}

export interface ObservationListOptions {
  readonly scope?: MemoryScopeFilter | undefined;
  readonly includeStale?: boolean | undefined;
  readonly limit?: number | undefined;
}

export interface ObservationRebuildReport {
  readonly scanned: number;
  readonly updated: number;
  readonly unchanged: number;
  readonly stale: number;
  readonly derived: number;
}

export interface PageCitation {
  readonly memoryId: string;
  readonly versionId: string;
}

export interface PageRevision {
  readonly revision: number;
  readonly content: string;
  readonly citations: readonly PageCitation[];
  readonly source: PageEditSource;
  readonly editedBy: string;
  readonly editedAt: string;
  readonly note: string | null;
}

export interface MemoryPage {
  readonly id: string;
  readonly name: string;
  readonly question: string | null;
  readonly scope: MemoryScope;
  readonly folder: string | null;
  readonly content: string;
  readonly citations: readonly PageCitation[];
  readonly version: number;
  readonly asOf: string | null;
  readonly stale: boolean;
  readonly staleReason: string | null;
  readonly refreshedAt: string | null;
  readonly generatedBy: string;
  readonly userEdited: boolean;
  readonly editHistory: readonly PageRevision[];
  readonly derived: true;
  readonly generatorVersion: string;
  readonly policyVersion: string;
  readonly sensitivity: string;
  readonly retentionPolicy: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface PageListOptions {
  readonly scope?: MemoryScopeFilter | undefined;
  readonly folder?: string | undefined;
  readonly includeStale?: boolean | undefined;
  readonly limit?: number | undefined;
}

export interface PageCreateInput {
  readonly name: string;
  readonly question?: string | undefined;
  readonly scope?: MemoryScopeInput | undefined;
  readonly folder?: string | undefined;
  readonly content?: string | undefined;
  readonly citations?: readonly PageCitation[] | undefined;
  readonly generatedBy?: string | undefined;
}

export interface PageEditInput {
  readonly content: string;
  readonly citations?: readonly PageCitation[] | undefined;
  readonly note?: string | undefined;
  readonly editedBy?: string | undefined;
}

export interface PageRefreshRequest {
  readonly pageId?: string | undefined;
  readonly name?: string | undefined;
  readonly scope?: MemoryScopeInput | undefined;
  readonly trigger?: PageRefreshTrigger | undefined;
  readonly reason?: string | undefined;
  readonly taskId?: string | undefined;
  readonly sessionId?: string | undefined;
  readonly turn?: number | undefined;
  readonly sourceRef?: string | undefined;
  readonly priority?: number | undefined;
  readonly budgetTokens?: number | undefined;
  readonly maxAttempts?: number | undefined;
  readonly jobKey?: string | undefined;
}

export interface PageRefreshOutcome {
  readonly pageId: string;
  readonly name: string;
  readonly changed: boolean;
  readonly skipped: string | null;
  readonly version: number;
  readonly citations: readonly PageCitation[];
  readonly stale: boolean;
}

export interface PageQueryInput {
  readonly name?: string | undefined;
  readonly query?: string | undefined;
  readonly scope?: MemoryScopeFilter | undefined;
  readonly folder?: string | undefined;
  readonly limit?: number | undefined;
  readonly markdown?: boolean | undefined;
}

export interface PageQueryResult {
  readonly pages: readonly MemoryPage[];
  readonly total: number;
  readonly markdown: string;
}

/** Contract fixture shape supplied by T12 for a settled world prediction (T10 never implements world experiments). */
export interface PredictionSettledEvent {
  readonly type: 'prediction_settled';
  readonly predictionId: string;
  readonly taskId?: string | null | undefined;
  readonly sessionId?: string | null | undefined;
  readonly turn?: number | null | undefined;
  readonly scope?: MemoryScopeInput | undefined;
  readonly outcome?: string | null | undefined;
  readonly settledAt?: string | undefined;
}

export interface ConsolidationJobInput {
  readonly kind: ConsolidationJobKind;
  readonly scope?: MemoryScope | undefined;
  readonly taskId?: string | null | undefined;
  readonly sessionId?: string | null | undefined;
  readonly turn?: number | null | undefined;
  readonly priority?: number | undefined;
  readonly payload?: Readonly<Record<string, unknown>> | undefined;
  readonly maxAttempts?: number | undefined;
  readonly budgetTokens?: number | undefined;
  readonly jobKey?: string | undefined;
  readonly nextAttemptAt?: string | undefined;
}

export interface ConsolidationRunReport {
  readonly processed: number;
  readonly completed: number;
  readonly failed: number;
  readonly timeout: number;
  readonly budgetSkipped: number;
  readonly retried: number;
  readonly skipped: number;
  readonly jobs: readonly import('./evaluation-contracts.ts').EvalJob[];
}

export interface PageReflectHit {
  readonly pageId: string;
  readonly name: string;
  readonly question: string | null;
  readonly content: string;
  readonly scope: MemoryScope;
  readonly citations: readonly PageCitation[];
}
