/** Explicit bridge: every legacy commitment gets a versioned ContextMemoryRecord managed by the policy engine. */
import type { MemoryCaller, MemoryKind, MemoryRecord } from './contracts.ts';
import type { MemoryServiceHost } from './memory-service-host.ts';
import type { CommitmentRow } from './ledger.ts';
import { getLedgerDatabase } from './ledger-database.ts';
import { getRecordHeader, getRecordVersionRow } from './memory-record-store.ts';
import { admitMemoryRecord } from './memory-record-service.ts';
import { recordVerificationEvidence } from './promotion-policy-service.ts';
import { hashText } from './safety.ts';

const KIND_AUTHORITY: Readonly<Record<string, string>> = {
  preference: 'user_preference',
  constraint: 'user_directive',
  decision: 'untrusted_observation',
  fact: 'untrusted_observation',
};

function syntheticCaller(row: CommitmentRow): MemoryCaller {
  const base: Record<string, unknown> = { userId: row.scope_type === 'user' ? row.scope_id : 'owner' };
  if (row.scope_type === 'project') base.projectId = row.scope_id;
  if (row.scope_type === 'task') base.taskId = row.scope_id;
  if (row.scope_type === 'session') base.sessionId = row.scope_id;
  return base as unknown as MemoryCaller;
}

function promoteLegacyActivation(host: MemoryServiceHost, row: CommitmentRow, logicalId: string): void {
  if (row.status !== 'active' && row.status !== 'disputed' && row.user_confirmed !== 1) return;
  try {
    const db = getLedgerDatabase(host.requireLedger());
    const header = getRecordHeader(db, logicalId);
    if (header === undefined) return;
    const current = getRecordVersionRow(db, header.latest_version_id);
    if (current === undefined || current.evidence_tier !== 'candidate') return;
    recordVerificationEvidence(host, {
      memoryVersionId: header.latest_version_id, kind: 'verification_pass',
      independenceKey: 'legacy_bridge:' + row.id, coveragePath: 'legacy_bridge', hardVerified: true,
      sourceRef: 'legacy:' + row.id, note: 'explicit legacy commitment activation bridged through the policy engine',
    });
  } catch { /* bridging is best-effort and must not block the legacy write */ }
}

export function bridgeLegacyCommitment(host: MemoryServiceHost, row: CommitmentRow): void {
  try {
    if (row.scope_type === 'team' || row.scope_type === 'global') return;
    const kinds: readonly string[] = ['fact', 'decision', 'preference', 'constraint'];
    if (!kinds.includes(row.kind)) return;
    if (row.retention_status !== 'active') return;
    const ledger = host.requireLedger();
    const db = getLedgerDatabase(ledger);
    const existing = db.prepare('SELECT logical_id FROM legacy_record_bridge WHERE commitment_id = ?').get(row.id) as { logical_id?: string } | undefined;
    if (existing?.logical_id !== undefined) { promoteLegacyActivation(host, row, existing.logical_id); return; }
    const evidenceId = row.evidence_id;
    if (evidenceId === null || evidenceId === undefined) return;
    const evidence = ledger.getEvidence(evidenceId);
    if (evidence === undefined || evidence.retention_status !== 'active' || evidence.sensitivity === 'secret') return;
    if (evidence.scope_type !== row.scope_type || evidence.scope_id !== row.scope_id) return;
    const createdAt = host.clock().toISOString();
    const claim = row.content.slice(0, 1800);
    const locator = (evidence.source_ref || ('legacy:' + row.id)).slice(0, 240);
    const result = admitMemoryRecord(host, {
      claim,
      memoryType: row.kind as MemoryKind,
      scope: { type: row.scope_type as 'user' | 'project' | 'session' | 'task', id: row.scope_id },
      context: {
        taskGoal: 'Preserve a legacy long-term commitment in the versioned memory ledger',
        situation: 'A legacy commitment was recorded before the versioned MemoryRecord path existed',
        trigger: 'Legacy commitment creation or confirmation',
        beforeState: 'The commitment existed only in the legacy commitments table',
        action: 'Bridge the legacy commitment into an immutable MemoryRecord version',
        outcome: 'The claim is governed by evidence tier and the policy engine',
      },
      applicability: { conditions: [], exceptions: [], counterexamples: [] },
      evidenceRefs: [{ evidenceId, locator, relation: 'supports', independenceKey: evidenceId }],
      confidenceInterval: { low: 0.25, high: 0.65, n: 1, method: 'legacy_bridge' },
      authorityClass: KIND_AUTHORITY[row.kind] ?? 'untrusted_observation',
      epistemicStatus: row.user_confirmed === 1 ? 'corroborated' : 'unverified',
      pinned: false,
      sensitivity: evidence.sensitivity === 'private' ? 'private' : 'normal',
      explicitKeep: true,
      generatorVersion: 'dsh-copilot-memory/legacy-bridge-1',
    }, syntheticCaller(row));
    if (!result.ok || result.record === undefined) return;
    db.prepare('INSERT OR REPLACE INTO legacy_record_bridge(commitment_id, logical_id, created_at) VALUES (?, ?, ?)').run(row.id, result.record.logicalId, createdAt);
    promoteLegacyActivation(host, row, result.record.logicalId);
  } catch { /* keep the legacy path functional even if the bridge cannot run */ }
}

export function legacyBridgeView(host: MemoryServiceHost, row: CommitmentRow): Partial<MemoryRecord> | undefined {
  try {
    const db = getLedgerDatabase(host.requireLedger());
    let mapping = db.prepare('SELECT logical_id FROM legacy_record_bridge WHERE commitment_id = ?').get(row.id) as { logical_id?: string } | undefined;
    if (mapping?.logical_id === undefined) {
      // Backfill: existing legacy rows written before the bridge existed are migrated lazily on read.
      bridgeLegacyCommitment(host, row);
      mapping = db.prepare('SELECT logical_id FROM legacy_record_bridge WHERE commitment_id = ?').get(row.id) as { logical_id?: string } | undefined;
      if (mapping?.logical_id === undefined) return undefined;
    }
    promoteLegacyActivation(host, row, mapping.logical_id);
    const header = getRecordHeader(db, mapping.logical_id);
    if (header === undefined) return undefined;
    const version = getRecordVersionRow(db, header.latest_version_id);
    if (version === undefined) return undefined;
    const tier = version.evidence_tier;
    const nowMs = host.clock().getTime();
    const expiresActive = version.expires_at === null || version.expires_at === undefined || Date.parse(String(version.expires_at)) > nowMs;
    const recallEligible = version.governance === 'active' && version.validity === 'current'
      && (tier === 'provisional' || tier === 'established') && version.retention_status === 'active' && expiresActive;
    // Keep legacy search results consistent with the versioned record after corrections/revisions.
    const latestClaim = String(version.claim ?? '');
    return {
      logicalId: mapping.logical_id, versionId: version.version_id,
      evidenceTier: tier, governance: version.governance, validity: version.validity,
      recallEligible, authorityClass: version.authority_class, pinned: version.pinned === 1,
      contextSummary: latestClaim.slice(0, 240),
      ...(latestClaim.length > 0 ? { content: latestClaim, excerpt: latestClaim.slice(0, 240) } : {}),
    };
  } catch { return undefined; }
}

/** Push the latest versioned claim back into the legacy row + retrieval index (dual-write compatibility). */
export function syncLegacyRowFromBridge(host: MemoryServiceHost, logicalId: string): void {
  try {
    const ledger = host.requireLedger();
    const db = getLedgerDatabase(ledger);
    const mapping = db.prepare('SELECT commitment_id FROM legacy_record_bridge WHERE logical_id = ?').get(logicalId) as { commitment_id?: string } | undefined;
    if (mapping?.commitment_id === undefined) return;
    const header = getRecordHeader(db, logicalId);
    if (header === undefined) return;
    const version = getRecordVersionRow(db, header.latest_version_id);
    if (version === undefined) return;
    const claim = String(version.claim ?? '');
    if (claim.length === 0) return;
    const excerpt = claim.slice(0, 240);
    const now = host.clock().toISOString();
    db.prepare('UPDATE commitments SET content = ?, excerpt = ?, content_hash = ?, updated_at = ? WHERE id = ?').run(claim, excerpt, hashText(claim), now, mapping.commitment_id);
    try { host.retrieval?.indexCommitment({ id: mapping.commitment_id, content: claim, excerpt }); } catch { /* index refresh is best-effort */ }
  } catch { /* dual-write sync is best-effort */ }
}

/** Backfill lookup used by legacy-id correction/retraction/forget resolution. */
export function ensureLegacyBridgeForRef(host: MemoryServiceHost, ref: string): string {
  try {
    const db = getLedgerDatabase(host.requireLedger());
    const mapping = db.prepare('SELECT logical_id FROM legacy_record_bridge WHERE commitment_id = ?').get(ref) as { logical_id?: string } | undefined;
    if (mapping?.logical_id !== undefined) return mapping.logical_id;
    const row = host.requireLedger().getCommitment(ref);
    if (row !== undefined) {
      bridgeLegacyCommitment(host, row);
      const after = db.prepare('SELECT logical_id FROM legacy_record_bridge WHERE commitment_id = ?').get(ref) as { logical_id?: string } | undefined;
      if (after?.logical_id !== undefined) return after.logical_id;
    }
  } catch { /* fall through to identity */ }
  return ref;
}
