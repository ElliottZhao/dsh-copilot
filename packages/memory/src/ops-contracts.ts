/** Public contracts for P1 portability/operations: metrics, webhooks, CLI and read-only Viewer (CAP-17). */
import type { MemoryCaller, MemoryScope, MemoryScopeFilter } from './contracts.ts';
import type { MemoryUnitView } from './record-contracts.ts';
import type { MemoryPage } from './observations-pages-contracts.ts';
import type { MemorySpace } from './team-acl-contracts.ts';
import type { MediaRef } from './media-ref-contracts.ts';

export const MEMORY_OPS_POLICY_VERSION = 'memory-ops/v1' as const;
export const MEMORY_METRICS_POLICY_VERSION = 'memory-metrics/v1' as const;
export const MEMORY_VIEWER_POLICY_VERSION = 'memory-viewer/v1' as const;

/** Content-free operational event types delivered to registered webhooks. */
export const MEMORY_WEBHOOK_EVENT_TYPES = [
  'memory.record.admitted', 'memory.record.forgotten', 'memory.record.copied',
  'memory.space.created', 'memory.space.member_granted', 'memory.space.member_revoked',
  'memory.media_ref.registered', 'memory.retention.completed',
] as const;
export type MemoryWebhookEventType = (typeof MEMORY_WEBHOOK_EVENT_TYPES)[number];

export interface MemoryWebhookSubscription {
  readonly id: string;
  readonly url: string;
  readonly events: readonly string[];
  readonly active: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface MemoryWebhookSubscriptionInput {
  readonly url: string;
  /** Omit for every content-free event type. */
  readonly events?: readonly string[] | undefined;
}

export interface MemoryWebhookDeliveryRecord {
  readonly id: string;
  readonly webhookId: string;
  readonly eventType: string;
  readonly status: 'pending' | 'delivered' | 'failed' | 'skipped';
  readonly attempts: number;
  readonly lastStatusCode: number | null;
  readonly errorCode: string | null;
  readonly createdAt: string;
  readonly deliveredAt: string | null;
}

export interface MemoryWebhookDeliveryRequest {
  readonly deliveryId: string;
  readonly subscriptionId: string;
  readonly url: string;
  readonly eventType: string;
  /** Strictly content-free: ids, counts, scope type and timestamps only. */
  readonly payload: Readonly<Record<string, unknown>>;
}

/** Optional host seam for actually delivering a content-free webhook. */
export interface MemoryWebhookSink {
  deliver(request: MemoryWebhookDeliveryRequest): Promise<{ readonly ok: boolean; readonly statusCode?: number | undefined; readonly errorCode?: string | undefined }> | { readonly ok: boolean; readonly statusCode?: number | undefined; readonly errorCode?: string | undefined };
}

export interface MemoryWebhookDeliveryReport {
  readonly attempted: number;
  readonly delivered: number;
  readonly failed: number;
  readonly skipped: number;
  readonly pending: number;
}

export interface MemoryWebhookDeliveryFilter {
  readonly webhookId?: string | undefined;
  readonly eventType?: string | undefined;
  readonly status?: string | undefined;
  readonly limit?: number | undefined;
}

/** Content-free metrics snapshot. Never includes claims, excerpts, queries, statements or file paths. */
export interface MemoryMetrics {
  readonly generatedAt: string;
  readonly policyVersion: typeof MEMORY_METRICS_POLICY_VERSION;
  readonly contentFree: true;
  readonly schemaVersion: number | null;
  readonly ready: boolean;
  readonly degraded: readonly string[];
  readonly counts: {
    readonly records: number;
    readonly recordVersions: number;
    readonly evidence: number;
    readonly envelopes: number;
    readonly spaces: number;
    readonly spaceMembers: number;
    readonly spaceAudit: number;
    readonly mediaRefs: number;
    readonly pages: number;
    readonly observations: number;
  };
  readonly jobs: {
    readonly pending: number;
    readonly failed: number;
    readonly completed: number;
    readonly timeout: number;
    readonly budgetSkipped: number;
  };
  readonly calibration: {
    readonly decisionStates: number;
    readonly decisionGateEligible: number;
    readonly worldStates: number;
    readonly worldGateEligible: number;
    readonly contaminatedExcluded: number;
  };
  readonly promotions: {
    readonly applied: number;
    readonly demoted: number;
    readonly rollbacks: number;
    readonly automaticPrecision: number | null;
    readonly rollbackRate: number | null;
  };
  readonly privacy: { readonly blocked: number; readonly redacted: number };
  readonly inference: {
    readonly rows: number;
    readonly totalTokens: number | null;
    readonly unknownTokenRows: number;
    readonly failedOrSkippedRows: number;
  };
  readonly storage: {
    readonly backend: string;
    readonly journalMode: string;
    readonly wal: boolean;
    readonly secureDelete: boolean;
  };
  readonly webhooks: {
    readonly subscriptions: number;
    readonly pendingDeliveries: number;
    readonly failedDeliveries: number;
  };
  readonly warnings: readonly string[];
}

export interface MemoryViewerOptions {
  readonly scope?: MemoryScopeFilter | undefined;
  readonly limit?: number | undefined;
}

/** Read-only, caller-scoped Viewer projection. Contains no control actions and never widens scope. */
export interface MemoryViewerProjection {
  readonly generatedAt: string;
  readonly policyVersion: typeof MEMORY_VIEWER_POLICY_VERSION;
  readonly readOnly: true;
  readonly authorization: 'caller-scoped';
  readonly caller: { readonly userId: string };
  readonly metrics: MemoryMetrics;
  readonly records: readonly MemoryUnitView[];
  readonly pages: readonly MemoryPage[];
  readonly spaces: readonly MemorySpace[];
  readonly mediaRefs: readonly MediaRef[];
  readonly totals: { readonly records: number; readonly pages: number; readonly spaces: number; readonly mediaRefs: number };
  readonly availableActions: readonly ['view_detail', 'view_evidence'];
}

export interface MemoryOpsCliResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface MemoryOpsCliDeps {
  readonly service: MemoryOpsCliService;
  readonly caller?: MemoryCaller | undefined;
  readonly scope?: MemoryScopeFilter | undefined;
  readonly limit?: number | undefined;
}

export interface MemoryOpsCliService {
  getMemoryMetrics(caller?: MemoryCaller): MemoryMetrics;
  getMemoryViewer(caller: MemoryCaller, options?: MemoryViewerOptions): Promise<MemoryViewerProjection> | MemoryViewerProjection;
  exportPagesMarkdown(caller: MemoryCaller, options?: { readonly scope?: MemoryScopeFilter | undefined; readonly limit?: number | undefined }): string;
  listMemoryWebhooks(caller: MemoryCaller): readonly MemoryWebhookSubscription[];
  listMemoryWebhookDeliveries(filter?: MemoryWebhookDeliveryFilter): readonly MemoryWebhookDeliveryRecord[];
  /** Host-installed worker authority for trusted local CLI processing. */
  setWebhookWorkerAuthority?(verifier: (() => boolean) | undefined): void;
}

export interface MemoryOpsWebhookEventPayload {
  readonly type: MemoryWebhookEventType;
  readonly data: Readonly<Record<string, unknown>>;
  readonly at: string;
}

export type { MemoryCaller, MemoryScope };
