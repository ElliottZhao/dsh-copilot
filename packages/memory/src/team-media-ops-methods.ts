/** Installs T16 P1 team-sharing, MediaRef and ops public methods without growing the at-cap service facade. */
import { requireMemoryHostWorker, requireMemoryOwnerConsole } from './host-authority.ts';
import type { MemoryCaller, MemoryEvidenceRef, MemoryRecordDeletionResult } from './contracts.ts';
import type { ContextMemoryRecord } from './record-contracts.ts';
import type { MemoryService } from './service.ts';
import type {
  MemorySpace, MemorySpaceCreateInput, MemorySpaceMemberGrantInput, MemorySpaceMemberResult, MemorySpaceMemberTarget,
  MemorySpaceAuditEntry, MemorySpaceSearchQuery, MemorySpaceSearchResult, MemorySpaceCopyInput, MemorySpaceCopyResult, SpaceMember,
} from './team-acl-contracts.ts';
import type { MediaRef, MediaRefSearchOptions, MediaRefSearchResult } from './media-ref-contracts.ts';
import type {
  MemoryMetrics, MemoryViewerOptions, MemoryViewerProjection, MemoryWebhookDeliveryFilter, MemoryWebhookDeliveryRecord,
  MemoryWebhookDeliveryReport, MemoryWebhookSink, MemoryWebhookSubscription, MemoryWebhookSubscriptionInput,
} from './ops-contracts.ts';
import {
  createMemorySpace, getMemorySpace, listMemorySpaces, grantSpaceMember, revokeSpaceMember, listSpaceMembers, listSpaceAudit,
  searchSpaceMemory, getSpaceMemoryRecord, listSpaceMemoryRecords, copyMemoryRecordToSpace, spaceAccessFor,
} from './team-acl-service.ts';
import { getMediaRef, listMediaRefs, searchMediaRefs } from './media-ref-service.ts';
import {
  getMemoryMetrics, getMemoryViewer, registerMemoryWebhook, listMemoryWebhooks, removeMemoryWebhook, deliverMemoryWebhooks,
  listMemoryWebhookDeliveries, emitMemoryWebhookEvent,
} from './ops-service.ts';
import { forgetMemoryRecord } from './memory-record-service.ts';
import { evidenceRef } from './commitment-records.ts';
import { getLedgerDatabase } from './ledger-database.ts';
import { ensureLegacyBridgeForRef } from './legacy-record-bridge.ts';
import { getRecordHeader } from './memory-record-store.ts';
import { applyMemoryControl as applyMemoryControlImpl, getMemoryControlState as getMemoryControlStateImpl, listMemoryControlAudit as listMemoryControlAuditImpl, getMemoryQualityOpsForOwnerConsole, OWNER_CONSOLE_CALLER } from './memory-control-service.ts';
import type { MemoryControlAuditEntry, MemoryControlInput, MemoryControlResult, MemoryControlState, MemoryQualityOps } from './views-control-contracts.ts';

declare module './service.ts' {
  interface MemoryService {
    // P1 CAP-15 team sharing / space ACL
    createMemorySpace(input: MemorySpaceCreateInput, caller: MemoryCaller): MemorySpace;
    getMemorySpace(spaceId: string, caller: MemoryCaller): MemorySpace | undefined;
    listMemorySpaces(caller: MemoryCaller): readonly MemorySpace[];
    grantSpaceMember(spaceId: string, input: MemorySpaceMemberGrantInput, caller: MemoryCaller): MemorySpaceMemberResult;
    revokeSpaceMember(spaceId: string, target: MemorySpaceMemberTarget, caller: MemoryCaller): MemorySpaceMemberResult;
    listSpaceMembers(spaceId: string, caller: MemoryCaller): readonly SpaceMember[];
    listSpaceAudit(spaceId: string, caller: MemoryCaller): readonly MemorySpaceAuditEntry[];
    searchSpaceMemory(caller: MemoryCaller, query: MemorySpaceSearchQuery): MemorySpaceSearchResult;
    getSpaceMemoryRecord(spaceId: string, ref: string, caller: MemoryCaller): ContextMemoryRecord | undefined;
    listSpaceMemoryRecords(spaceId: string, caller: MemoryCaller, options?: { readonly includeHistory?: boolean | undefined; readonly limit?: number | undefined }): readonly ContextMemoryRecord[];
    copyMemoryRecordToSpace(input: MemorySpaceCopyInput, caller: MemoryCaller): MemorySpaceCopyResult;
    forgetSpaceMemoryRecord(spaceId: string, ref: string, reason: string, caller: MemoryCaller): Promise<MemoryRecordDeletionResult>;
    getSpaceEvidence(spaceId: string, evidenceId: string, caller: MemoryCaller): Promise<MemoryEvidenceRef | undefined>;
    // P1 CAP-16 multimodal MediaRef evidence
    getMediaRef(mediaId: string, caller: MemoryCaller): MediaRef | undefined;
    listMediaRefs(caller: MemoryCaller, options?: MediaRefSearchOptions): readonly MediaRef[];
    searchMediaRefs(caller: MemoryCaller, query: string, options?: MediaRefSearchOptions): MediaRefSearchResult;
    // P1 CAP-17 portable/ops contracts
    getMemoryMetrics(caller?: MemoryCaller): MemoryMetrics;
    getMemoryViewer(caller: MemoryCaller, options?: MemoryViewerOptions): Promise<MemoryViewerProjection>;
    registerMemoryWebhook(input: MemoryWebhookSubscriptionInput, caller: MemoryCaller): MemoryWebhookSubscription;
    listMemoryWebhooks(caller: MemoryCaller): readonly MemoryWebhookSubscription[];
    removeMemoryWebhook(id: string, caller: MemoryCaller): boolean;
    setMemoryWebhookSink(sink: MemoryWebhookSink | undefined): void;
    deliverMemoryWebhooks(options?: { readonly limit?: number | undefined }): Promise<MemoryWebhookDeliveryReport>;
    listMemoryWebhookDeliveries(filter?: MemoryWebhookDeliveryFilter): readonly MemoryWebhookDeliveryRecord[];
    emitMemoryWebhookEvent(type: string, data?: Readonly<Record<string, unknown>>): number;
    /** @internal Enqueue-only hook for collaborators; never a caller-facing bypass of worker authority. */
    enqueueMemoryWebhookEvent(type: string, data?: Readonly<Record<string, unknown>>): number;
    // Trusted Settings owner-console entries: no caller/role/actor argument is accepted.
    getQualityOpsForPage(): MemoryQualityOps;
    getMemoryControlStateForPage(): MemoryControlState;
    listMemoryControlAuditForPage(limit?: number): readonly MemoryControlAuditEntry[];
    applyMemoryControlForPage(input: MemoryControlInput | string): Promise<MemoryControlResult>;
    /** Maps a legacy commitment id to its bridged versioned MemoryRecord logicalId (identity when not bridged). */
    resolveBridgedRecordRef(ref: string): string;
    /** Current policy versionId for a rule logicalId (skill render receipts). */
    resolveRuleVersionId(logicalId: string): string | undefined;
  }
}

export function installTeamMediaOpsMethods(MemoryServiceClass: { prototype: object }): void {
  const proto = MemoryServiceClass.prototype as Record<string, unknown>;
  const define = (name: string, value: (this: MemoryService, ...args: never[]) => unknown): void => {
    Object.defineProperty(proto, name, { configurable: true, writable: true, value });
  };
  define('createMemorySpace', function (this: MemoryService, input: MemorySpaceCreateInput, caller: MemoryCaller) { return createMemorySpace(this, input, caller); });
  define('getMemorySpace', function (this: MemoryService, spaceId: string, caller: MemoryCaller) { return getMemorySpace(this, spaceId, caller); });
  define('listMemorySpaces', function (this: MemoryService, caller: MemoryCaller) { return listMemorySpaces(this, caller); });
  define('grantSpaceMember', function (this: MemoryService, spaceId: string, input: MemorySpaceMemberGrantInput, caller: MemoryCaller) { return grantSpaceMember(this, spaceId, input, caller); });
  define('revokeSpaceMember', function (this: MemoryService, spaceId: string, target: MemorySpaceMemberTarget, caller: MemoryCaller) { return revokeSpaceMember(this, spaceId, target, caller); });
  define('listSpaceMembers', function (this: MemoryService, spaceId: string, caller: MemoryCaller) { return listSpaceMembers(this, spaceId, caller); });
  define('listSpaceAudit', function (this: MemoryService, spaceId: string, caller: MemoryCaller) { return listSpaceAudit(this, spaceId, caller); });
  define('searchSpaceMemory', function (this: MemoryService, caller: MemoryCaller, query: MemorySpaceSearchQuery) { return searchSpaceMemory(this, caller, query); });
  define('getSpaceMemoryRecord', function (this: MemoryService, spaceId: string, ref: string, caller: MemoryCaller) { return getSpaceMemoryRecord(this, spaceId, ref, caller); });
  define('listSpaceMemoryRecords', function (this: MemoryService, spaceId: string, caller: MemoryCaller, options: { readonly includeHistory?: boolean | undefined; readonly limit?: number | undefined } = {}) { return listSpaceMemoryRecords(this, spaceId, caller, options); });
  define('copyMemoryRecordToSpace', function (this: MemoryService, input: MemorySpaceCopyInput, caller: MemoryCaller) { return copyMemoryRecordToSpace(this, input, caller); });
  define('forgetSpaceMemoryRecord', async function (this: MemoryService, spaceId: string, ref: string, reason: string, caller: MemoryCaller): Promise<MemoryRecordDeletionResult> {
    const access = spaceAccessFor(this, spaceId, caller);
    if (access === undefined || access.role === 'reader') return { ok: false, code: 'MEMORY_SPACE_FORBIDDEN', reason: 'caller cannot delete records in this space', deleted: false };
    if (getSpaceMemoryRecord(this, spaceId, ref, caller) === undefined) return { ok: false, code: 'MEMORY_NOT_FOUND', reason: 'memory record not found', deleted: false };
    return forgetMemoryRecord(this, ref, reason, caller, undefined, { extraVisibleKeys: new Set(['team:' + spaceId]) });
  });
  define('getSpaceEvidence', async function (this: MemoryService, spaceId: string, evidenceId: string, caller: MemoryCaller): Promise<MemoryEvidenceRef | undefined> {
    try {
      if (typeof evidenceId !== 'string' || evidenceId.length === 0 || evidenceId.length > 128) return undefined;
      if (spaceAccessFor(this, spaceId, caller) === undefined) return undefined;
      const ledger = this.requireLedger();
      const row = ledger.getEvidence(evidenceId);
      if (row === undefined) return undefined;
      let referenced = row.scope_type === 'team' && row.scope_id === spaceId;
      if (!referenced) {
        const db = getLedgerDatabase(ledger);
        const versions = db.prepare("SELECT evidence_refs_json FROM memory_record_versions WHERE scope_type = 'team' AND scope_id = ?").all(spaceId) as unknown as { evidence_refs_json: string }[];
        referenced = versions.some((version) => version.evidence_refs_json.includes('"' + evidenceId + '"'));
      }
      return referenced ? evidenceRef(this, row) : undefined;
    } catch { return undefined; }
  });
  define('getMediaRef', function (this: MemoryService, mediaId: string, caller: MemoryCaller) { return getMediaRef(this, mediaId, caller); });
  define('listMediaRefs', function (this: MemoryService, caller: MemoryCaller, options: MediaRefSearchOptions = {}) { return listMediaRefs(this, caller, options); });
  define('searchMediaRefs', function (this: MemoryService, caller: MemoryCaller, query: string, options: MediaRefSearchOptions = {}) { return searchMediaRefs(this, caller, query, options); });
  define('getMemoryMetrics', function (this: MemoryService, caller?: MemoryCaller) { return getMemoryMetrics(this, caller); });
  define('getMemoryViewer', function (this: MemoryService, caller: MemoryCaller, options: MemoryViewerOptions = {}) { return getMemoryViewer(this, caller, options); });
  define('registerMemoryWebhook', function (this: MemoryService, input: MemoryWebhookSubscriptionInput, caller: MemoryCaller) { return registerMemoryWebhook(this, input, caller); });
  define('listMemoryWebhooks', function (this: MemoryService, caller: MemoryCaller) { return listMemoryWebhooks(this, caller); });
  define('removeMemoryWebhook', function (this: MemoryService, id: string, caller: MemoryCaller) { return removeMemoryWebhook(this, id, caller); });
  define('setMemoryWebhookSink', function (this: MemoryService, sink: MemoryWebhookSink | undefined) { (this as unknown as { memoryWebhookSink?: MemoryWebhookSink | undefined }).memoryWebhookSink = sink; });
  // Internal enqueue hook used by collaborators (admission/space events); not the gated worker read/deliver surface.
  define('enqueueMemoryWebhookEvent', function (this: MemoryService, type: string, data: Readonly<Record<string, unknown>> = {}) { return emitMemoryWebhookEvent(this, type, data); });
  define('deliverMemoryWebhooks', function (this: MemoryService, options: { readonly limit?: number | undefined } = {}) { requireMemoryHostWorker(this); return deliverMemoryWebhooks(this, options); });
  define('listMemoryWebhookDeliveries', function (this: MemoryService, filter: MemoryWebhookDeliveryFilter = {}) { requireMemoryHostWorker(this); return listMemoryWebhookDeliveries(this, filter); });
  define('emitMemoryWebhookEvent', function (this: MemoryService, type: string, data: Readonly<Record<string, unknown>> = {}) { requireMemoryHostWorker(this); return emitMemoryWebhookEvent(this, type, data); });
  define('getQualityOpsForPage', function (this: MemoryService) { requireMemoryOwnerConsole(this); return getMemoryQualityOpsForOwnerConsole(this); });
  define('getMemoryControlStateForPage', function (this: MemoryService) { requireMemoryOwnerConsole(this); return getMemoryControlStateImpl(this, OWNER_CONSOLE_CALLER); });
  define('listMemoryControlAuditForPage', function (this: MemoryService, limit?: number) { requireMemoryOwnerConsole(this); return listMemoryControlAuditImpl(this, OWNER_CONSOLE_CALLER, typeof limit === 'number' ? { limit } : {}); });
  define('applyMemoryControlForPage', function (this: MemoryService, input: MemoryControlInput | string) { requireMemoryOwnerConsole(this); return applyMemoryControlImpl(this, input, OWNER_CONSOLE_CALLER); });
  define('resolveBridgedRecordRef', function (this: MemoryService, ref: string) { return ensureLegacyBridgeForRef(this, ref); });
  define('resolveRuleVersionId', function (this: MemoryService, logicalId: string) {
    try { return getRecordHeader(getLedgerDatabase(this.requireLedger()), logicalId)?.latest_version_id; } catch { return undefined; }
  });
}
