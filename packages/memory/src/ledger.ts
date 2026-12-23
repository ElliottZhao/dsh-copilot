/** Single-file SQLite ledger with explicit schema versioning and ordered migrations. */
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { MemoryError, type MemoryKind, type MemoryStatus, type MemoryStorageMaintenanceReport } from './contracts.ts';
import { safeErrorCode } from './diagnostics.ts';
import { openSqliteDatabase, type SqliteBackendName, type SqliteDatabase, type SqliteStatement } from './sqlite-backend.ts';
import { registerLedgerDatabase } from './ledger-database.ts';
import { RECORDS_SCHEMA_V10_SQL } from './records-schema.ts';
import { EVALUATION_SCHEMA_V10_SQL } from './evaluation-schema.ts';
import { DECISION_SCHEMA_V10_SQL } from './decision-schema.ts';
import { RECALL_CREDIT_SCHEMA_V10_SQL } from './recall-credit-schema.ts';
import { REFLECTION_SCHEMA_V10_SQL } from './reflection-schema.ts';
import { OBSERVATIONS_PAGES_SCHEMA_V10_SQL } from './observations-pages-schema.ts';
import { PROMOTION_POLICY_SCHEMA_V10_SQL } from './promotion-policy-schema.ts';
import { VERIFICATION_SCHEMA_V10_SQL } from './verification-schema.ts';
import { ENTITIES_CONFLICTS_SCHEMA_V10_SQL } from './entities-conflicts-schema.ts';
import { PROCEDURAL_SKILLS_SCHEMA_V10_SQL } from './procedural-skills-schema.ts';
import { CORRECT_FORGET_SCHEMA_V10_SQL } from './correct-forget-schema.ts';
import { WORLD_MODEL_SCHEMA_V10_SQL } from './world-model-schema.ts';
import { COMPLIANCE_COLUMN_DEFINITIONS } from './compliance-schema.ts';
import { DEFAULT_CONTENT_COMPLIANCE_POLICY, prepareCompliantWrite, type ComplianceViolation, type ContentCompliancePolicy } from './compliance.ts';
import { VIEWS_CONTROL_SCHEMA_V10_SQL } from './views-control-schema.ts';
import { TEAM_ACL_SCHEMA_V10_SQL } from './team-acl-schema.ts';
import { MEDIA_REF_SCHEMA_V10_SQL } from './media-ref-schema.ts';
import { OPS_SCHEMA_V10_SQL } from './ops-schema.ts';
import { registerEvaluationDatabase } from './evaluation-db-access.ts';

export const CURRENT_SCHEMA_VERSION = 10;
export const DEFAULT_BUSY_TIMEOUT_MS = 5_000;
/** Bound on automatic WAL growth: 512 pages (~2 MiB at SQLite's default 4 KiB page size). */
export const WAL_AUTOCHECKPOINT_PAGES = 512;
/** Maintenance checkpoints wait at most this long for readers, even when busyTimeoutMs is larger. */
export const CHECKPOINT_BUSY_TIMEOUT_MS = 250;
/** Hard table-wide bound for bounded derived consolidation artifacts (oldest are pruned first). */
export const MAX_CONSOLIDATION_ARTIFACTS = 200;

export interface MemoryLedgerOptions {
  readonly busyTimeoutMs?: number | undefined;
}

export type LedgerCheckpointMode = 'PASSIVE' | 'FULL' | 'RESTART' | 'TRUNCATE';

export interface LedgerCheckpointResult {
  readonly ok: boolean;
  readonly busy: boolean;
  readonly logFrames: number;
  readonly checkpointedFrames: number;
  readonly errorCode?: string | undefined;
}

interface Migration {
  readonly version: number;
  readonly name: string;
  readonly sql: string;
}

/** The single v9->v10 schema body; also used by the atomic post-migration completeness gate. */
const LEGACY_BRIDGE_SCHEMA_V10_SQL = `
CREATE TABLE IF NOT EXISTS legacy_record_bridge (
  commitment_id TEXT PRIMARY KEY,
  logical_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  sensitivity TEXT NOT NULL DEFAULT 'normal',
  retention_policy TEXT NOT NULL DEFAULT 'state'
);
`;

const V10_SCHEMA_SQL = LEGACY_BRIDGE_SCHEMA_V10_SQL + '\n' + EVALUATION_SCHEMA_V10_SQL + '\n' + RECORDS_SCHEMA_V10_SQL + '\n' + RECALL_CREDIT_SCHEMA_V10_SQL + '\n' + DECISION_SCHEMA_V10_SQL + '\n' + REFLECTION_SCHEMA_V10_SQL + '\n' + OBSERVATIONS_PAGES_SCHEMA_V10_SQL + '\n' + PROMOTION_POLICY_SCHEMA_V10_SQL + '\n' + VERIFICATION_SCHEMA_V10_SQL + '\n' + CORRECT_FORGET_SCHEMA_V10_SQL + '\n' + ENTITIES_CONFLICTS_SCHEMA_V10_SQL + '\n' + PROCEDURAL_SKILLS_SCHEMA_V10_SQL + '\n' + WORLD_MODEL_SCHEMA_V10_SQL + '\n' + VIEWS_CONTROL_SCHEMA_V10_SQL + '\n' + TEAM_ACL_SCHEMA_V10_SQL + '\n' + MEDIA_REF_SCHEMA_V10_SQL + '\n' + OPS_SCHEMA_V10_SQL;

/** Idempotently add every T17 compliance column (the same table may already exist on a retried/partial ledger). */
function applyComplianceColumns(rawDb: SqliteDatabase): void {
  const cache = new Map<string, Set<string>>();
  for (const entry of COMPLIANCE_COLUMN_DEFINITIONS) {
    let columns = cache.get(entry.table);
    if (columns === undefined) {
      columns = new Set((rawDb.prepare('PRAGMA table_info(' + entry.table + ')').all() as unknown as { name: string }[]).map((row) => row.name));
      cache.set(entry.table, columns);
    }
    if (columns.size === 0 || columns.has(entry.column)) continue;
    rawDb.exec('ALTER TABLE ' + entry.table + ' ADD COLUMN ' + entry.column + ' ' + entry.definition);
    columns.add(entry.column);
  }
}

/** Idempotently add the T16 team-space metadata columns to existing v10 record versions. */
function applyTeamAclColumns(rawDb: SqliteDatabase): void {
  const columns = new Set((rawDb.prepare('PRAGMA table_info(memory_record_versions)').all() as unknown as { name: string }[]).map((row) => row.name));
  if (!columns.has('space_id')) rawDb.exec('ALTER TABLE memory_record_versions ADD COLUMN space_id TEXT');
  if (!columns.has('origin_ref')) rawDb.exec('ALTER TABLE memory_record_versions ADD COLUMN origin_ref TEXT');
  rawDb.exec('CREATE INDEX IF NOT EXISTS idx_memory_record_versions_space ON memory_record_versions(space_id)');
}

const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: 'initial-ledger',
    sql: `
      CREATE TABLE schema_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE evidence (
        id TEXT PRIMARY KEY,
        source_kind TEXT NOT NULL,
        source_session_id TEXT,
        source_event_seq INTEGER,
        source_message_id TEXT,
        source_ref TEXT NOT NULL,
        excerpt TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        occurred_at TEXT,
        recorded_at TEXT NOT NULL,
        source_trust TEXT NOT NULL,
        sensitivity TEXT NOT NULL DEFAULT 'normal',
        retention_status TEXT NOT NULL DEFAULT 'active',
        created_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX idx_evidence_source_event
        ON evidence(source_session_id, source_event_seq, source_message_id);
      CREATE TABLE commitments (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        status TEXT NOT NULL,
        scope_type TEXT NOT NULL,
        scope_id TEXT NOT NULL,
        content TEXT NOT NULL,
        excerpt TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        evidence_id TEXT REFERENCES evidence(id),
        source_trust TEXT NOT NULL,
        policy_version TEXT NOT NULL,
        generator_version TEXT NOT NULL,
        confidence REAL,
        entrenchment REAL,
        salience REAL,
        user_confirmed INTEGER NOT NULL DEFAULT 0,
        valid_from TEXT,
        valid_to TEXT,
        asserted_at TEXT NOT NULL,
        recorded_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        supersedes_id TEXT REFERENCES commitments(id),
        superseded_by_id TEXT REFERENCES commitments(id),
        reason TEXT
      );
      CREATE INDEX idx_commitments_scope ON commitments(scope_type, scope_id, status);
      CREATE INDEX idx_commitments_evidence ON commitments(evidence_id);
      CREATE TABLE commitment_revisions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        commitment_id TEXT NOT NULL REFERENCES commitments(id),
        revision INTEGER NOT NULL,
        from_status TEXT,
        to_status TEXT NOT NULL,
        reason TEXT NOT NULL,
        actor TEXT NOT NULL,
        policy_version TEXT NOT NULL,
        generator_version TEXT NOT NULL,
        at TEXT NOT NULL,
        snapshot_json TEXT NOT NULL,
        UNIQUE(commitment_id, revision)
      );
      CREATE TABLE extraction_runs (
        run_key TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        turn INTEGER NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        evidence_count INTEGER NOT NULL,
        candidate_count INTEGER NOT NULL
      );
      CREATE TABLE memory_skills (
        name TEXT PRIMARY KEY,
        description TEXT NOT NULL,
        content TEXT NOT NULL,
        disable_model_invocation INTEGER NOT NULL DEFAULT 1,
        version INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO schema_meta(key, value) VALUES ('schema_version', '1');
      INSERT INTO schema_meta(key, value) VALUES ('created_by', 'dsh-copilot-memory');
    `,
  },
  {
    version: 2,
    name: 'evidence-scope',
    sql: `
      ALTER TABLE evidence ADD COLUMN scope_type TEXT NOT NULL DEFAULT 'session';
      ALTER TABLE evidence ADD COLUMN scope_id TEXT NOT NULL DEFAULT '';
      UPDATE evidence SET
        scope_type = COALESCE(
          (SELECT c.scope_type FROM commitments c WHERE c.evidence_id = evidence.id LIMIT 1),
          CASE WHEN evidence.source_session_id IS NOT NULL THEN 'session' ELSE 'user' END
        ),
        scope_id = COALESCE(
          (SELECT c.scope_id FROM commitments c WHERE c.evidence_id = evidence.id LIMIT 1),
          evidence.source_session_id,
          'owner'
        );
      CREATE INDEX idx_evidence_scope ON evidence(scope_type, scope_id);
    `,
  },
  {
    version: 3,
    name: 'commitment-governance',
    sql: `
      ALTER TABLE commitments ADD COLUMN predicate TEXT;
      ALTER TABLE commitments ADD COLUMN policy_id TEXT;
      ALTER TABLE commitments ADD COLUMN sensitivity TEXT NOT NULL DEFAULT 'normal';
      ALTER TABLE commitments ADD COLUMN retention_status TEXT NOT NULL DEFAULT 'active';
      ALTER TABLE commitments ADD COLUMN retention_policy TEXT;
      ALTER TABLE commitments ADD COLUMN derivation_json TEXT;
      ALTER TABLE commitment_revisions ADD COLUMN policy_id TEXT;
      ALTER TABLE commitment_revisions ADD COLUMN decision_code TEXT;
      ALTER TABLE commitment_revisions ADD COLUMN details_json TEXT;
      CREATE TABLE commitment_evidence (
        commitment_id TEXT NOT NULL REFERENCES commitments(id),
        evidence_id TEXT NOT NULL REFERENCES evidence(id),
        relation TEXT NOT NULL,
        linked_at TEXT NOT NULL,
        PRIMARY KEY (commitment_id, evidence_id)
      );
      INSERT INTO commitment_evidence(commitment_id, evidence_id, relation, linked_at)
        SELECT id, evidence_id, 'primary', recorded_at FROM commitments WHERE evidence_id IS NOT NULL;
      CREATE INDEX idx_commitment_evidence_evidence ON commitment_evidence(evidence_id);
    `,
  },
  {
    version: 4,
    name: 'task-experience',
    sql: `
      CREATE TABLE task_experiences (
        id TEXT PRIMARY KEY,
        record_type TEXT NOT NULL DEFAULT 'task_experience',
        layer TEXT NOT NULL DEFAULT 'history_candidate',
        status TEXT NOT NULL DEFAULT 'candidate',
        task_id TEXT NOT NULL,
        project_id TEXT,
        child_session_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        parent_session_id TEXT NOT NULL,
        root_session_id TEXT NOT NULL,
        root_turn INTEGER NOT NULL,
        depth INTEGER NOT NULL DEFAULT 1,
        stop_reason TEXT NOT NULL,
        outcome TEXT NOT NULL,
        result_summary TEXT NOT NULL,
        validated_findings_json TEXT NOT NULL,
        failure_modes_json TEXT NOT NULL,
        lessons_json TEXT NOT NULL,
        evidence_refs_json TEXT NOT NULL,
        lineage_json TEXT NOT NULL,
        promotion_method TEXT,
        promoted_commitment_id TEXT,
        promoted_at TEXT,
        started_at TEXT NOT NULL,
        ended_at TEXT NOT NULL,
        recorded_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(child_session_id, run_id)
      );
      CREATE INDEX idx_task_experiences_task ON task_experiences(task_id, recorded_at);
      CREATE INDEX idx_task_experiences_project ON task_experiences(project_id, recorded_at);
      CREATE INDEX idx_task_experiences_child ON task_experiences(child_session_id, run_id);
    `,
  },
  {
    version: 5,
    name: 'deletion-and-export',
    sql: `
      CREATE TABLE deletion_audit (
        id TEXT PRIMARY KEY,
        commitment_id TEXT NOT NULL UNIQUE,
        scope_type TEXT NOT NULL,
        scope_id TEXT NOT NULL,
        actor TEXT NOT NULL,
        reason_code TEXT NOT NULL,
        outcome TEXT NOT NULL,
        deleted_at TEXT NOT NULL,
        counts_json TEXT NOT NULL
      );
      CREATE INDEX idx_deletion_audit_deleted_at ON deletion_audit(deleted_at);
      CREATE TABLE export_copies (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        schema_version INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        size INTEGER NOT NULL,
        summary_json TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );
      CREATE INDEX idx_export_copies_created ON export_copies(created_at);
    `,
  },
  {
    version: 6,
    name: 'memory-skill-review',
    sql: `
      CREATE TABLE memory_skill_records (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        description TEXT NOT NULL,
        content TEXT NOT NULL,
        status TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 0,
        revision INTEGER NOT NULL DEFAULT 1,
        disable_model_invocation INTEGER NOT NULL DEFAULT 1,
        source_kind TEXT NOT NULL,
        source_task_experience_id TEXT,
        source_metadata_json TEXT NOT NULL DEFAULT '{}',
        scope_type TEXT NOT NULL DEFAULT 'user',
        scope_id TEXT NOT NULL DEFAULT 'owner',
        scope_label TEXT NOT NULL DEFAULT 'User (owner)',
        file_path TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        confirmed_at TEXT,
        rejected_at TEXT,
        retracted_at TEXT,
        reason TEXT
      );
      CREATE INDEX idx_memory_skill_records_status ON memory_skill_records(status);
      CREATE TABLE memory_skill_audit (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        skill_id TEXT NOT NULL REFERENCES memory_skill_records(id),
        revision INTEGER NOT NULL,
        version INTEGER NOT NULL,
        action TEXT NOT NULL,
        from_status TEXT,
        to_status TEXT NOT NULL,
        actor TEXT NOT NULL,
        reason TEXT NOT NULL,
        at TEXT NOT NULL,
        snapshot_json TEXT NOT NULL
      );
      CREATE INDEX idx_memory_skill_audit_skill ON memory_skill_audit(skill_id, id);
      INSERT INTO memory_skill_records(
        id, name, description, content, status, version, revision, disable_model_invocation,
        source_kind, source_task_experience_id, source_metadata_json, scope_type, scope_id, scope_label,
        file_path, created_at, updated_at, confirmed_at, rejected_at, retracted_at, reason
      )
      SELECT
        'skl_legacy_' || lower(hex(randomblob(8))), name, description, content, 'candidate', 0, 1, 1,
        'legacy_migration', NULL,
        json_object('legacyTable', 'memory_skills', 'legacyVersion', version),
        'user', 'owner', 'User (owner)',
        NULL, created_at, updated_at, NULL, NULL, NULL, 'legacy unconfirmed skill row migrated to review queue'
      FROM memory_skills;
      INSERT INTO memory_skill_audit(skill_id, revision, version, action, from_status, to_status, actor, reason, at, snapshot_json)
      SELECT id, 1, 0, 'migrated_legacy_candidate', NULL, 'candidate', 'system',
        'legacy unconfirmed skill row migrated to review queue', updated_at,
        json_object('name', name, 'status', 'candidate', 'legacy', 1)
      FROM memory_skill_records WHERE source_kind = 'legacy_migration';
      DROP TABLE memory_skills;
    `,
  },
  {
    version: 7,
    name: 'durable-capture-and-relations',
    sql: `
      CREATE TABLE IF NOT EXISTS memory_relations (
        id TEXT PRIMARY KEY,
        from_id TEXT NOT NULL,
        relation TEXT NOT NULL,
        to_id TEXT NOT NULL,
        weight REAL NOT NULL DEFAULT 1.0,
        created_at TEXT NOT NULL,
        UNIQUE (from_id, relation, to_id)
      );
      CREATE INDEX IF NOT EXISTS idx_memory_relations_from ON memory_relations(from_id);
      CREATE INDEX IF NOT EXISTS idx_memory_relations_to ON memory_relations(to_id);
      CREATE TABLE IF NOT EXISTS capture_jobs (
        job_key TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        session_id TEXT NOT NULL,
        turn INTEGER,
        end_seq INTEGER,
        status TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        payload_json TEXT NOT NULL DEFAULT '{}',
        last_error_code TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_capture_jobs_recovery ON capture_jobs(status, updated_at);
    `,
  },
  {
    version: 8,
    name: 'derived-consolidation-artifacts',
    sql: `
      CREATE TABLE IF NOT EXISTS consolidation_artifacts (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'fresh',
        summary TEXT NOT NULL,
        generator_version TEXT NOT NULL,
        input_refs_json TEXT NOT NULL DEFAULT '[]',
        stale_reason TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_consolidation_artifacts_session ON consolidation_artifacts(session_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_consolidation_artifacts_status ON consolidation_artifacts(status, updated_at);
    `,
  },
  {
    version: 9,
    name: 'memory-envelopes',
    sql: `
      CREATE TABLE IF NOT EXISTS memory_envelopes (
        id TEXT PRIMARY KEY,
        schema_version INTEGER NOT NULL,
        source_kind TEXT NOT NULL,
        source_id TEXT NOT NULL,
        source_locator TEXT NOT NULL,
        source_hash TEXT NOT NULL,
        previous_envelope_id TEXT,
        recorded_at TEXT NOT NULL,
        occurred_at TEXT,
        valid_from TEXT,
        valid_to TEXT,
        source_trust TEXT NOT NULL,
        sensitivity TEXT NOT NULL,
        scope_type TEXT NOT NULL,
        scope_id TEXT NOT NULL,
        retention_status TEXT NOT NULL DEFAULT 'active',
        stale INTEGER NOT NULL DEFAULT 0,
        stale_reason TEXT,
        completeness TEXT NOT NULL DEFAULT 'complete',
        flags_json TEXT NOT NULL DEFAULT '[]',
        derivation_json TEXT NOT NULL DEFAULT '[]',
        truncated INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_memory_envelopes_scope ON memory_envelopes(scope_type, scope_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_memory_envelopes_source ON memory_envelopes(scope_type, source_kind, source_id);
      CREATE INDEX IF NOT EXISTS idx_memory_envelopes_snapshot ON memory_envelopes(scope_type, scope_id, source_kind, source_id, source_locator, source_hash);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_memory_envelopes_active_snapshot
        ON memory_envelopes(scope_type, scope_id, source_kind, source_id, source_locator, source_hash)
        WHERE stale = 0 AND retention_status = 'active';
      CREATE TABLE IF NOT EXISTS memory_envelope_blocks (
        id TEXT PRIMARY KEY,
        envelope_id TEXT NOT NULL REFERENCES memory_envelopes(id),
        ordinal INTEGER NOT NULL,
        content TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        locator TEXT NOT NULL,
        language TEXT,
        occurred_at TEXT,
        valid_from TEXT,
        valid_to TEXT,
        source_trust TEXT NOT NULL,
        truncated INTEGER NOT NULL DEFAULT 0,
        retention_status TEXT NOT NULL DEFAULT 'active',
        evidence_id TEXT NOT NULL REFERENCES evidence(id),
        created_at TEXT NOT NULL,
        UNIQUE(envelope_id, ordinal)
      );
      CREATE INDEX IF NOT EXISTS idx_memory_envelope_blocks_envelope ON memory_envelope_blocks(envelope_id, ordinal);
      CREATE INDEX IF NOT EXISTS idx_memory_envelope_blocks_evidence ON memory_envelope_blocks(evidence_id);
    `,
  },
  {
    // Single additive v9->v10 migration for the evaluation shadow (#37/T02), context-rich
    // MemoryRecord tables (#37/T03), recall/credit (#37/T04), decision/calibration (#37/T09),
    // reflection (#37/T05), the promotion policy / ClarificationGate (#37/T06), host
    // verification (#37/T07) and observations/pages (#37/T10). All DDL blocks are idempotent and additive.
    version: 10,
    name: 'evaluation-shadow-and-context-records',
    sql: V10_SCHEMA_SQL,
  },
];

/** Public, ordered migration manifest (versions must be contiguous). */
export const SCHEMA_MIGRATIONS = Object.freeze(MIGRATIONS.map((migration) => Object.freeze({
  version: migration.version,
  name: migration.name,
})));

/**
 * Fail-closed completeness gate for the single v9->v10 migration. Runs before COMMIT: any missing
 * table/index or any v10 table without sensitivity + retention columns rolls the whole migration back.
 */
function verifyV10SchemaGate(rawDb: SqliteDatabase): void {
  const expectedTables = [...V10_SCHEMA_SQL.matchAll(/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+([A-Za-z_][A-Za-z0-9_]*)/giu)].map((match) => match[1]!);
  const expectedIndexes = [...V10_SCHEMA_SQL.matchAll(/CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z_][A-Za-z0-9_]*)/giu)].map((match) => match[1]!);
  const present = new Set((rawDb.prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'index')").all() as unknown as { name: string }[]).map((row) => row.name));
  const missing = [...expectedTables, ...expectedIndexes].filter((name) => !present.has(name));
  if (missing.length > 0) {
    throw new MemoryError('MEMORY_MIGRATION_FAILED', `memory ledger migration validation failed (missing schema objects: ${missing.slice(0, 8).join(', ')})`);
  }
  for (const table of expectedTables) {
    const columns = new Set((rawDb.prepare('PRAGMA table_info(' + table + ')').all() as unknown as { name: string }[]).map((row) => row.name));
    if (!columns.has('sensitivity') || !columns.has('retention_policy')) {
      throw new MemoryError('MEMORY_MIGRATION_FAILED', `memory ledger migration validation failed (table ${table} lacks compliance retention columns)`);
    }
  }
}

export interface EvidenceRow {
  readonly id: string;
  readonly scope_type: string;
  readonly scope_id: string;
  readonly source_kind: string;
  readonly source_session_id: string | null;
  readonly source_event_seq: number | null;
  readonly source_message_id: string | null;
  readonly source_ref: string;
  readonly excerpt: string;
  readonly content_hash: string;
  readonly occurred_at: string | null;
  readonly recorded_at: string;
  readonly source_trust: string;
  readonly sensitivity: string;
  readonly retention_status: string;
  readonly created_at: string;
}

/** Scope-local source identity shared by snapshot dedupe, versioning and stale updates. */
export interface EnvelopeSourceKey {
  readonly scopeType: string;
  readonly scopeId: string;
  readonly sourceKind: string;
  readonly sourceId: string;
}

/** Full snapshot identity used to find a reusable active envelope within one scope. */
export interface EnvelopeSnapshotKey extends EnvelopeSourceKey {
  readonly sourceLocator: string;
  readonly sourceHash: string;
}

export interface EnvelopeRow {
  readonly id: string;
  readonly schema_version: number;
  readonly source_kind: string;
  readonly source_id: string;
  readonly source_locator: string;
  readonly source_hash: string;
  readonly previous_envelope_id: string | null;
  readonly recorded_at: string;
  readonly occurred_at: string | null;
  readonly valid_from: string | null;
  readonly valid_to: string | null;
  readonly source_trust: string;
  readonly sensitivity: string;
  readonly scope_type: string;
  readonly scope_id: string;
  readonly retention_status: string;
  readonly stale: number;
  readonly stale_reason: string | null;
  readonly completeness: string;
  readonly flags_json: string;
  readonly derivation_json: string;
  readonly truncated: number;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface EnvelopeBlockRow {
  readonly id: string;
  readonly envelope_id: string;
  readonly ordinal: number;
  readonly content: string;
  readonly content_hash: string;
  readonly locator: string;
  readonly language: string | null;
  readonly occurred_at: string | null;
  readonly valid_from: string | null;
  readonly valid_to: string | null;
  readonly source_trust: string;
  readonly truncated: number;
  readonly retention_status: string;
  readonly evidence_id: string;
  readonly created_at: string;
}

export interface CommitmentRow {
  readonly id: string;
  readonly kind: string;
  readonly status: string;
  readonly scope_type: string;
  readonly scope_id: string;
  readonly content: string;
  readonly excerpt: string;
  readonly content_hash: string;
  readonly evidence_id: string | null;
  readonly source_trust: string;
  readonly policy_version: string;
  readonly generator_version: string;
  readonly confidence: number | null;
  readonly entrenchment: number | null;
  readonly salience: number | null;
  readonly user_confirmed: number;
  readonly valid_from: string | null;
  readonly valid_to: string | null;
  readonly asserted_at: string;
  readonly recorded_at: string;
  readonly updated_at: string;
  readonly supersedes_id: string | null;
  readonly superseded_by_id: string | null;
  readonly reason: string | null;
  readonly predicate: string | null;
  readonly policy_id: string | null;
  readonly sensitivity: string;
  readonly retention_status: string;
  readonly retention_policy: string | null;
  readonly derivation_json: string | null;
}

export interface RevisionRow {
  readonly id: number;
  readonly commitment_id: string;
  readonly revision: number;
  readonly from_status: string | null;
  readonly to_status: string;
  readonly reason: string;
  readonly actor: string;
  readonly policy_version: string;
  readonly generator_version: string;
  readonly at: string;
  readonly snapshot_json: string;
  readonly policy_id: string | null;
  readonly decision_code: string | null;
  readonly details_json: string | null;
}

export interface TaskExperienceRow {
  readonly id: string;
  readonly record_type: string;
  readonly layer: string;
  readonly status: string;
  readonly task_id: string;
  readonly project_id: string | null;
  readonly child_session_id: string;
  readonly run_id: string;
  readonly provider: string;
  readonly parent_session_id: string;
  readonly root_session_id: string;
  readonly root_turn: number;
  readonly depth: number;
  readonly stop_reason: string;
  readonly outcome: string;
  readonly result_summary: string;
  readonly validated_findings_json: string;
  readonly failure_modes_json: string;
  readonly lessons_json: string;
  readonly evidence_refs_json: string;
  readonly lineage_json: string;
  readonly promotion_method: string | null;
  readonly promoted_commitment_id: string | null;
  readonly promoted_at: string | null;
  readonly started_at: string;
  readonly ended_at: string;
  readonly recorded_at: string;
  readonly updated_at: string;
}

export interface SkillRow {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly content: string;
  readonly status: string;
  readonly version: number;
  readonly revision: number;
  readonly disable_model_invocation: number;
  readonly source_kind: string;
  readonly source_task_experience_id: string | null;
  readonly source_metadata_json: string;
  readonly scope_type: string;
  readonly scope_id: string;
  readonly scope_label: string;
  readonly file_path: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly confirmed_at: string | null;
  readonly rejected_at: string | null;
  readonly retracted_at: string | null;
  readonly reason: string | null;
}

export interface SkillAuditRow {
  readonly id: number;
  readonly skill_id: string;
  readonly revision: number;
  readonly version: number;
  readonly action: string;
  readonly from_status: string | null;
  readonly to_status: string;
  readonly actor: string;
  readonly reason: string;
  readonly at: string;
  readonly snapshot_json: string;
}

/** Contentless deletion audit row. Never holds excerpts, reasons or other statement text. */
export interface DeletionAuditRow {
  readonly id: string;
  readonly commitment_id: string;
  readonly scope_type: string;
  readonly scope_id: string;
  readonly actor: string;
  readonly reason_code: string;
  readonly outcome: string;
  readonly deleted_at: string;
  readonly counts_json: string;
}

export interface ExportCopyRow {
  readonly id: string;
  readonly kind: string;
  readonly schema_version: number;
  readonly created_at: string;
  readonly sha256: string;
  readonly size: number;
  readonly summary_json: string;
  readonly payload_json: string;
}

/** Durable idempotent background capture job; payload holds only bounded job metadata, never memory text. */
export interface CaptureJobRow {
  readonly job_key: string;
  readonly kind: string;
  readonly session_id: string;
  readonly turn: number | null;
  readonly end_seq: number | null;
  readonly status: string;
  readonly attempts: number;
  readonly payload_json: string;
  readonly last_error_code: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

/** Bounded derived consolidation artifact; never evidence or active commitment content. */
export interface ConsolidationArtifactRow {
  readonly id: string;
  readonly session_id: string;
  readonly status: string;
  readonly summary: string;
  readonly generator_version: string;
  readonly input_refs_json: string;
  readonly stale_reason: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

export class MemoryLedger {
  readonly file: string;
  private readonly rawDb: SqliteDatabase;
  private readonly db: SqliteDatabase;
  private readonly backendName: SqliteBackendName;
  schemaVersion: number;
  private transactionDepth = 0;
  private closed = false;
  private journalModeValue = 'unknown';
  private busyTimeoutMsValue: number;
  private writesCommitted = 0;
  private writesFailed = 0;
  private lastWriteAt: string | null = null;
  private failureCode: string | null = null;
  private failureDiagnostic: string | null = null;
  private secureDeleteEnabled = false;
  private checkpointCountValue = 0;
  private checkpointBusyCountValue = 0;
  private lastCheckpointAtValue: string | null = null;
  private lastCheckpointBusyValue = false;
  /** T17 content compliance runtime injected by the owning MemoryService (live config getter). */
  private contentPolicySource: () => ContentCompliancePolicy = () => DEFAULT_CONTENT_COMPLIANCE_POLICY;
  private complianceNow: () => string = () => new Date().toISOString();
  private complianceIdFactory: (prefix: string) => string = (prefix) => prefix + '_' + randomUUID();
  /** Blocked writes inside a transaction are audited after its rollback so the denial stays observable. */
  private pendingPrivacyAudits: ComplianceViolation[] = [];

  constructor(file: string, options: MemoryLedgerOptions = {}) {
    this.file = file;
    this.busyTimeoutMsValue = clampBusyTimeout(options.busyTimeoutMs);
    try {
      mkdirSync(dirname(file), { recursive: true });
    } catch (error) {
      throw new MemoryError('MEMORY_LEDGER_UNAVAILABLE', `memory ledger directory unavailable (${safeErrorCode(error, 'mkdir-failed')})`);
    }
    let rawDb: SqliteDatabase;
    let backendName: SqliteBackendName;
    try {
      // allowExtension is required for the derived sqlite-vec index loaded by RetrievalIndex.
      const opened = openSqliteDatabase(file, { allowExtension: true, busyTimeoutMs: this.busyTimeoutMsValue });
      rawDb = opened.db;
      backendName = opened.backend;
    } catch (error) {
      throw new MemoryError('MEMORY_LEDGER_UNAVAILABLE', `memory ledger open failed (${safeErrorCode(error, 'open-failed')})`);
    }
    try {
      const journal = rawDb.prepare('PRAGMA journal_mode = WAL').get() as { journal_mode?: unknown } | undefined;
      this.journalModeValue = typeof journal?.journal_mode === 'string' ? journal.journal_mode.toLowerCase() : 'unknown';
      rawDb.exec('PRAGMA synchronous = NORMAL');
      rawDb.exec('PRAGMA foreign_keys = ON');
      rawDb.exec(`PRAGMA busy_timeout = ${this.busyTimeoutMsValue}`);
      // Deleted cells and FTS shadow-table entries are overwritten with zero bytes before their
      // pages are released; WAL checkpointing after hard delete additionally drops old WAL frames.
      rawDb.exec('PRAGMA secure_delete = ON');
      const secure = rawDb.prepare('PRAGMA secure_delete').get() as { secure_delete?: unknown } | undefined;
      this.secureDeleteEnabled = Number(secure?.secure_delete ?? 0) === 1;
      if (!this.secureDeleteEnabled) throw new Error('secure_delete unavailable');
      rawDb.exec(`PRAGMA wal_autocheckpoint = ${WAL_AUTOCHECKPOINT_PAGES}`);
      this.schemaVersion = this.migrate(rawDb);
    } catch (error) {
      try { rawDb.close(); } catch { /* best effort cleanup */ }
      if (error instanceof MemoryError) throw error;
      throw new MemoryError('MEMORY_LEDGER_UNAVAILABLE', `memory ledger initialization failed (${safeErrorCode(error, 'init-failed')})`);
    }
    this.rawDb = rawDb;
    this.backendName = backendName;
    this.db = wrapLedgerDatabase(rawDb, {
      isClosed: () => this.closed,
      markClosed: () => { this.closed = true; },
      guardWrite: (sql, args) => this.guardContentWrite(sql, args),
      onFailure: (code, error) => {
        this.failureCode = code;
        this.failureDiagnostic = code === 'MEMORY_LEDGER_WRITE_FAILED'
          ? `memory ledger write failed (${safeErrorCode(error, 'sqlite-error')})`
          : `memory ledger unavailable (${safeErrorCode(error, 'sqlite-error')})`;
        if (code === 'MEMORY_LEDGER_WRITE_FAILED') this.writesFailed += 1;
      },
    });
    registerLedgerDatabase(this, this.db);
    registerEvaluationDatabase(this, this.db);
  }

  private migrate(rawDb: SqliteDatabase): number {
    let expectedVersion = 0;
    for (const migration of MIGRATIONS) {
      if (migration.version !== expectedVersion + 1) {
        throw new MemoryError('MEMORY_MIGRATION_FAILED', `memory ledger migrations are not contiguously ordered at version ${migration.version}`);
      }
      expectedVersion = migration.version;
    }
    if (expectedVersion !== CURRENT_SCHEMA_VERSION) {
      throw new MemoryError('MEMORY_MIGRATION_FAILED', `memory ledger migration manifest does not reach supported version ${CURRENT_SCHEMA_VERSION}`);
    }
    const row = rawDb.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined;
    let version = typeof row?.user_version === 'number' ? row.user_version : 0;
    if (version > CURRENT_SCHEMA_VERSION) {
      throw new MemoryError('MEMORY_MIGRATION_FAILED', `memory ledger schema version ${version} is newer than supported version ${CURRENT_SCHEMA_VERSION}`);
    }
    const known = new Set(MIGRATIONS.map((migration) => migration.version));
    if (version !== 0 && !known.has(version)) {
      throw new MemoryError('MEMORY_MIGRATION_FAILED', `memory ledger schema version ${version} has no ordered migration path`);
    }
    if (version === CURRENT_SCHEMA_VERSION) return version;
    rawDb.exec('BEGIN IMMEDIATE');
    try {
      for (const migration of MIGRATIONS) {
        if (migration.version <= version) continue;
        if (migration.version !== version + 1) {
          throw new MemoryError('MEMORY_MIGRATION_FAILED', `memory ledger migration ${migration.version} is out of order after version ${version}`);
        }
        try {
          if (migration.version === 10) {
            rawDb.exec(V10_SCHEMA_SQL);
            applyComplianceColumns(rawDb);
            applyTeamAclColumns(rawDb);
          } else {
            rawDb.exec(migration.sql);
          }
          rawDb.exec(`PRAGMA user_version = ${migration.version}`);
        } catch (error) {
          throw new MemoryError(
            'MEMORY_MIGRATION_FAILED',
            `memory ledger migration to schema version ${migration.version} failed (${safeErrorCode(error, 'sqlite-error')})`,
          );
        }
        version = migration.version;
      }
      try {
        rawDb.prepare("UPDATE schema_meta SET value = ? WHERE key = 'schema_version'").run(String(version));
      } catch { /* schema_meta is diagnostic only; PRAGMA user_version remains authoritative */ }
      if (version === CURRENT_SCHEMA_VERSION) verifyV10SchemaGate(rawDb);
      rawDb.exec('COMMIT');
      return version;
    } catch (error) {
      try { rawDb.exec('ROLLBACK'); } catch { /* preserve the original migration diagnostic */ }
      if (error instanceof MemoryError) throw error;
      throw new MemoryError('MEMORY_MIGRATION_FAILED', `memory ledger migration failed (${safeErrorCode(error, 'sqlite-error')})`);
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.rawDb.close();
  }

  get isClosed(): boolean { return this.closed; }

  get journalMode(): string { return this.journalModeValue; }
  get busyTimeoutMs(): number { return this.busyTimeoutMsValue; }
  get walEnabled(): boolean { return this.journalModeValue === 'wal'; }
  get backend(): SqliteBackendName { return this.backendName; }
  get secureDelete(): boolean { return this.secureDeleteEnabled; }
  get walAutocheckpointPages(): number { return WAL_AUTOCHECKPOINT_PAGES; }

  /** @internal Host wiring: live contentPolicy + deterministic clock/id for contentless privacy audits. */
  setContentCompliance(runtime: {
    readonly policy: () => ContentCompliancePolicy;
    readonly now?: () => string;
    readonly newId?: (prefix: string) => string;
  }): void {
    this.contentPolicySource = runtime.policy;
    if (runtime.now !== undefined) this.complianceNow = runtime.now;
    if (runtime.newId !== undefined) this.complianceIdFactory = runtime.newId;
  }

  /** @internal Guard one parameterized write at the single database seam. */
  private guardContentWrite(sql: string, args: readonly unknown[]): readonly unknown[] {
    const prepared = prepareCompliantWrite(this.rawDb, sql, args, this.contentPolicySource());
    if (prepared.violation === undefined) return prepared.args;
    if (prepared.blocked) {
      if (this.transactionDepth > 0) this.pendingPrivacyAudits.push(prepared.violation);
      else this.writePrivacyAudit(prepared.violation);
      throw new MemoryError('MEMORY_CONTENT_BLOCKED', prepared.violation.category === 'pii'
        ? 'PII is blocked by the memory content policy'
        : 'secret content is blocked by the memory content policy');
    }
    this.writePrivacyAudit(prepared.violation);
    return prepared.args;
  }

  private flushPendingPrivacyAudits(): void {
    if (this.pendingPrivacyAudits.length === 0) return;
    const pending = this.pendingPrivacyAudits;
    this.pendingPrivacyAudits = [];
    for (const violation of pending) this.writePrivacyAudit(violation);
  }

  private writePrivacyAudit(violation: ComplianceViolation): void {
    if (this.closed) return;
    try {
      this.rawDb.prepare('INSERT INTO memory_record_privacy_audit(id, scope_type, scope_id, actor, event, category, field_paths_json, match_count, policy_version, record_ref, target_table, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(
          this.complianceIdFactory('pra'), violation.scopeType.slice(0, 64), violation.scopeId.slice(0, 256), 'system',
          violation.event, violation.category, JSON.stringify(violation.fieldPaths), violation.matchCount,
          'memory-content-privacy/v1', violation.recordRef, violation.table, this.complianceNow(),
        );
    } catch { /* the content guard must remain fail-closed even if a partially migrated schema cannot audit */ }
  }

  /**
   * Bound WAL checkpoint. TRUNCATE shrinks the WAL to zero when no reader pins old frames. The
   * wait for concurrent readers is capped at CHECKPOINT_BUSY_TIMEOUT_MS and reported as busy=true
   * instead of throwing, so a completed hard delete is never turned into an error.
   */
  checkpoint(mode: LedgerCheckpointMode = 'TRUNCATE'): LedgerCheckpointResult {
    if (this.closed) return { ok: false, busy: false, logFrames: 0, checkpointedFrames: 0, errorCode: 'ledger-closed' };
    if (this.transactionDepth > 0) return { ok: false, busy: false, logFrames: 0, checkpointedFrames: 0, errorCode: 'active-transaction' };
    const at = new Date().toISOString();
    const finish = (busy: boolean, logFrames: number, checkpointedFrames: number, errorCode?: string): LedgerCheckpointResult => {
      this.checkpointCountValue += 1;
      if (busy) this.checkpointBusyCountValue += 1;
      this.lastCheckpointAtValue = at;
      this.lastCheckpointBusyValue = busy;
      return { ok: !busy && errorCode === undefined, busy, logFrames, checkpointedFrames, ...(errorCode === undefined ? {} : { errorCode }) };
    };
    const waitMs = Math.min(this.busyTimeoutMsValue, CHECKPOINT_BUSY_TIMEOUT_MS);
    try {
      this.rawDb.exec(`PRAGMA busy_timeout = ${waitMs}`);
      const row = this.rawDb.prepare(`PRAGMA wal_checkpoint(${mode})`).get() as { busy?: unknown; log?: unknown; checkpointed?: unknown } | undefined;
      const busy = Number(row?.busy ?? 0) !== 0;
      return finish(busy, Number(row?.log ?? 0), Number(row?.checkpointed ?? 0), busy ? 'wal-busy' : undefined);
    } catch (error) {
      return finish(false, 0, 0, safeErrorCode(error, 'checkpoint-failed'));
    } finally {
      if (!this.closed) {
        try { this.rawDb.exec(`PRAGMA busy_timeout = ${this.busyTimeoutMsValue}`); } catch { /* retain configured value for the next write */ }
      }
    }
  }

  private fileBytes(path: string): number {
    try { return existsSync(path) ? statSync(path).size : 0; } catch { return 0; }
  }

  private freelistPages(): number {
    try {
      const row = this.rawDb.prepare('PRAGMA freelist_count').get() as { freelist_count?: unknown } | undefined;
      return Number(row?.freelist_count ?? 0);
    } catch { return 0; }
  }

  /**
   * Maintenance: always runs a bounded TRUNCATE checkpoint; compact:true additionally runs full
   * VACUUM (outside any transaction) and a final checkpoint. VACUUM cost is O(database size), so it
   * is explicit-only and best-effort: failures become stable warnings and never throw after commit.
   */
  maintain(options: { readonly compact?: boolean | undefined } = {}): MemoryStorageMaintenanceReport {
    if (this.closed) throw new MemoryError('MEMORY_LEDGER_UNAVAILABLE', 'memory ledger is unavailable');
    const startedAt = performance.now();
    const warnings = new Set<string>();
    const dbPath = this.file;
    const walPath = `${this.file}-wal`;
    const databaseBytesBefore = this.fileBytes(dbPath);
    const walBytesBefore = this.fileBytes(walPath);
    const freelistPagesBefore = this.freelistPages();
    let compacted = false;
    let lastCheckpoint: LedgerCheckpointResult = { ok: false, busy: false, logFrames: 0, checkpointedFrames: 0, errorCode: 'not-run' };
    if (this.transactionDepth > 0) {
      warnings.add('maintenance-during-transaction');
    } else {
      if (options.compact === true) {
        const beforeVacuum = this.checkpoint('TRUNCATE');
        if (!beforeVacuum.ok) warnings.add(beforeVacuum.busy ? 'wal-checkpoint-busy' : 'wal-checkpoint-failed');
        const waitMs = Math.min(this.busyTimeoutMsValue, CHECKPOINT_BUSY_TIMEOUT_MS);
        try {
          this.rawDb.exec(`PRAGMA busy_timeout = ${waitMs}`);
          this.rawDb.exec('VACUUM');
          compacted = true;
        } catch (error) {
          warnings.add(safeErrorCode(error, 'vacuum-error') === 'SQLITE_BUSY' ? 'vacuum-busy' : 'vacuum-failed');
        } finally {
          if (!this.closed) {
            try { this.rawDb.exec(`PRAGMA busy_timeout = ${this.busyTimeoutMsValue}`); } catch { /* restored lazily on next operation */ }
          }
        }
      }
      lastCheckpoint = this.checkpoint('TRUNCATE');
      if (!lastCheckpoint.ok) warnings.add(lastCheckpoint.busy ? 'wal-checkpoint-busy' : 'wal-checkpoint-failed');
    }
    return {
      compacted,
      busy: lastCheckpoint.busy,
      logFrames: lastCheckpoint.logFrames,
      checkpointedFrames: lastCheckpoint.checkpointedFrames,
      databaseBytesBefore,
      databaseBytesAfter: this.fileBytes(dbPath),
      walBytesBefore,
      walBytesAfter: this.fileBytes(walPath),
      freelistPagesBefore,
      freelistPagesAfter: this.freelistPages(),
      warnings: [...warnings],
      durationMs: Math.round((performance.now() - startedAt) * 1000) / 1000,
    };
  }

  setBusyTimeout(value: number): void {
    this.busyTimeoutMsValue = clampBusyTimeout(value);
    if (this.closed) return;
    try {
      this.rawDb.exec(`PRAGMA busy_timeout = ${this.busyTimeoutMsValue}`);
    } catch { /* retain the last applied value; degraded status reports failure separately */ }
  }

  operationalStatus(): {
    readonly ready: boolean;
    readonly closed: boolean;
    readonly journalMode: string;
    readonly wal: boolean;
    readonly busyTimeoutMs: number;
    readonly backend: SqliteBackendName;
    readonly secureDelete: boolean;
    readonly walAutocheckpointPages: number;
    readonly checkpointCount: number;
    readonly checkpointBusyCount: number;
    readonly lastCheckpointAt: string | null;
    readonly lastCheckpointBusy: boolean;
    readonly schemaVersion: number | null;
    readonly writesCommitted: number;
    readonly writesFailed: number;
    readonly lastWriteAt: string | null;
    readonly failureCode: string | null;
    readonly failureDiagnostic: string | null;
  } {
    return {
      ready: !this.closed,
      closed: this.closed,
      journalMode: this.journalModeValue,
      wal: this.walEnabled,
      busyTimeoutMs: this.busyTimeoutMsValue,
      backend: this.backend,
      secureDelete: this.secureDeleteEnabled,
      walAutocheckpointPages: WAL_AUTOCHECKPOINT_PAGES,
      checkpointCount: this.checkpointCountValue,
      checkpointBusyCount: this.checkpointBusyCountValue,
      lastCheckpointAt: this.lastCheckpointAtValue,
      lastCheckpointBusy: this.lastCheckpointBusyValue,
      schemaVersion: this.schemaVersion,
      writesCommitted: this.writesCommitted,
      writesFailed: this.writesFailed,
      lastWriteAt: this.lastWriteAt,
      failureCode: this.failureCode,
      failureDiagnostic: this.failureDiagnostic,
    };
  }

  transaction<T>(fn: () => T): T {
    if (this.closed) throw new MemoryError('MEMORY_LEDGER_UNAVAILABLE', 'memory ledger is unavailable');
    if (this.transactionDepth > 0) {
      const savepoint = `memory_sp_${this.transactionDepth}`;
      this.db.exec(`SAVEPOINT ${savepoint}`);
      this.transactionDepth += 1;
      try {
        const result = fn();
        this.db.exec(`RELEASE ${savepoint}`);
        return result;
      } catch (error) {
        try { this.db.exec(`ROLLBACK TO ${savepoint}`); this.db.exec(`RELEASE ${savepoint}`); } catch { /* already rolled back */ }
        throw error;
      } finally {
        this.transactionDepth -= 1;
      }
    }
    this.db.exec('BEGIN IMMEDIATE');
    this.transactionDepth = 1;
    try {
      const result = fn();
      this.db.exec('COMMIT');
      this.writesCommitted += 1;
      this.lastWriteAt = new Date().toISOString();
      if (this.failureCode === 'MEMORY_LEDGER_WRITE_FAILED') {
        this.failureCode = null;
        this.failureDiagnostic = null;
      }
      return result;
    } catch (error) {
      this.lastWriteAt = new Date().toISOString();
      try { this.db.exec('ROLLBACK'); } catch { /* already rolled back */ }
      throw error;
    } finally {
      this.transactionDepth = 0;
      this.flushPendingPrivacyAudits();
    }
  }

  findEvidenceBySource(sessionId: string, seq: number, messageId: string): EvidenceRow | undefined {
    return this.db.prepare(
      'SELECT * FROM evidence WHERE source_session_id = ? AND source_event_seq = ? AND source_message_id = ?',
    ).get(sessionId, seq, messageId) as EvidenceRow | undefined;
  }

  insertEvidence(row: EvidenceRow): void {
    this.db.prepare(`
      INSERT INTO evidence(
        id, scope_type, scope_id, source_kind, source_session_id, source_event_seq, source_message_id, source_ref,
        excerpt, content_hash, occurred_at, recorded_at, source_trust, sensitivity, retention_status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      row.id, row.scope_type, row.scope_id, row.source_kind, row.source_session_id, row.source_event_seq, row.source_message_id,
      row.source_ref, row.excerpt, row.content_hash, row.occurred_at, row.recorded_at, row.source_trust,
      row.sensitivity, row.retention_status, row.created_at,
    );
  }

  getEvidence(id: string): EvidenceRow | undefined {
    return this.db.prepare('SELECT * FROM evidence WHERE id = ?').get(id) as EvidenceRow | undefined;
  }

  insertEnvelope(row: EnvelopeRow): void {
    this.db.prepare(`
      INSERT INTO memory_envelopes(
        id, schema_version, source_kind, source_id, source_locator, source_hash, previous_envelope_id,
        recorded_at, occurred_at, valid_from, valid_to, source_trust, sensitivity, scope_type, scope_id,
        retention_status, stale, stale_reason, completeness, flags_json, derivation_json, truncated, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      row.id, row.schema_version, row.source_kind, row.source_id, row.source_locator, row.source_hash, row.previous_envelope_id,
      row.recorded_at, row.occurred_at, row.valid_from, row.valid_to, row.source_trust, row.sensitivity, row.scope_type, row.scope_id,
      row.retention_status, row.stale, row.stale_reason, row.completeness, row.flags_json, row.derivation_json, row.truncated,
      row.created_at, row.updated_at,
    );
  }

  getEnvelope(id: string): EnvelopeRow | undefined {
    return this.db.prepare('SELECT * FROM memory_envelopes WHERE id = ?').get(id) as EnvelopeRow | undefined;
  }

  findActiveEnvelopeBySnapshot(filter: EnvelopeSnapshotKey): EnvelopeRow | undefined {
    return this.db.prepare(`
      SELECT * FROM memory_envelopes
      WHERE scope_type = ? AND scope_id = ? AND source_kind = ? AND source_id = ? AND source_locator = ? AND source_hash = ?
        AND stale = 0 AND retention_status = 'active'
      ORDER BY created_at DESC, rowid DESC LIMIT 1
    `).get(
      filter.scopeType, filter.scopeId, filter.sourceKind, filter.sourceId, filter.sourceLocator, filter.sourceHash,
    ) as EnvelopeRow | undefined;
  }

  getLatestEnvelopeForSource(filter: EnvelopeSourceKey): EnvelopeRow | undefined {
    return this.db.prepare(`
      SELECT * FROM memory_envelopes
      WHERE scope_type = ? AND scope_id = ? AND source_kind = ? AND source_id = ?
      ORDER BY created_at DESC, rowid DESC LIMIT 1
    `).get(filter.scopeType, filter.scopeId, filter.sourceKind, filter.sourceId) as EnvelopeRow | undefined;
  }

  markSourceEnvelopesStale(filter: EnvelopeSourceKey, reason: string, updatedAt: string): number {
    const result = this.db.prepare(`
      UPDATE memory_envelopes SET stale = 1, stale_reason = ?, updated_at = ?
      WHERE scope_type = ? AND scope_id = ? AND source_kind = ? AND source_id = ? AND stale = 0
    `).run(reason, updatedAt, filter.scopeType, filter.scopeId, filter.sourceKind, filter.sourceId);
    return Number(result.changes);
  }

  markEnvelopeStale(id: string, reason: string, updatedAt: string): boolean {
    const result = this.db.prepare(
      'UPDATE memory_envelopes SET stale = 1, stale_reason = ?, updated_at = ? WHERE id = ? AND stale = 0',
    ).run(reason, updatedAt, id);
    return Number(result.changes) > 0;
  }

  listEnvelopes(filter: {
    readonly scopeKeys: ReadonlySet<string>;
    readonly sourceId?: string | undefined;
    readonly sourceKind?: string | undefined;
    readonly limit: number;
  }): EnvelopeRow[] {
    if (filter.scopeKeys.size === 0) return [];
    const params: unknown[] = [];
    const scopeClauses: string[] = [];
    for (const key of filter.scopeKeys) {
      const separator = key.indexOf(':');
      if (separator <= 0) continue;
      scopeClauses.push('(scope_type = ? AND scope_id = ?)');
      params.push(key.slice(0, separator), key.slice(separator + 1));
    }
    if (scopeClauses.length === 0) return [];
    const clauses: string[] = [`(${scopeClauses.join(' OR ')})`];
    if (filter.sourceId !== undefined) {
      clauses.push('source_id = ?');
      params.push(filter.sourceId);
    }
    if (filter.sourceKind !== undefined) {
      clauses.push('source_kind = ?');
      params.push(filter.sourceKind);
    }
    params.push(filter.limit);
    return this.db.prepare(`
      SELECT * FROM memory_envelopes WHERE ${clauses.join(' AND ')}
      ORDER BY created_at DESC, rowid DESC LIMIT ?
    `).all(...params) as unknown as EnvelopeRow[];
  }

  insertEnvelopeBlock(row: EnvelopeBlockRow): void {
    this.db.prepare(`
      INSERT INTO memory_envelope_blocks(
        id, envelope_id, ordinal, content, content_hash, locator, language, occurred_at, valid_from, valid_to,
        source_trust, truncated, retention_status, evidence_id, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      row.id, row.envelope_id, row.ordinal, row.content, row.content_hash, row.locator, row.language, row.occurred_at,
      row.valid_from, row.valid_to, row.source_trust, row.truncated, row.retention_status, row.evidence_id, row.created_at,
    );
  }

  listEnvelopeBlocks(envelopeId: string): EnvelopeBlockRow[] {
    return this.db.prepare('SELECT * FROM memory_envelope_blocks WHERE envelope_id = ? ORDER BY ordinal ASC').all(envelopeId) as unknown as EnvelopeBlockRow[];
  }

  getEnvelopeBlockByEvidence(evidenceId: string): EnvelopeBlockRow | undefined {
    return this.db.prepare('SELECT * FROM memory_envelope_blocks WHERE evidence_id = ?').get(evidenceId) as EnvelopeBlockRow | undefined;
  }

  listEnvelopeBlocksByEvidence(evidenceId: string): EnvelopeBlockRow[] {
    return this.db.prepare('SELECT * FROM memory_envelope_blocks WHERE evidence_id = ? ORDER BY envelope_id ASC, ordinal ASC').all(evidenceId) as unknown as EnvelopeBlockRow[];
  }

  deleteEnvelopeBlock(id: string): boolean {
    const result = this.db.prepare('DELETE FROM memory_envelope_blocks WHERE id = ?').run(id);
    return Number(result.changes) > 0;
  }

  deleteEnvelope(id: string): boolean {
    const result = this.db.prepare('DELETE FROM memory_envelopes WHERE id = ?').run(id);
    return Number(result.changes) > 0;
  }

  insertCommitment(row: CommitmentRow): void {
    this.db.prepare(`
      INSERT INTO commitments(
        id, kind, status, scope_type, scope_id, content, excerpt, content_hash, evidence_id,
        source_trust, policy_version, generator_version, confidence, entrenchment, salience,
        user_confirmed, valid_from, valid_to, asserted_at, recorded_at, updated_at,
        supersedes_id, superseded_by_id, reason, predicate, policy_id, sensitivity,
        retention_status, retention_policy, derivation_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      row.id, row.kind, row.status, row.scope_type, row.scope_id, row.content, row.excerpt, row.content_hash,
      row.evidence_id, row.source_trust, row.policy_version, row.generator_version, row.confidence,
      row.entrenchment, row.salience, row.user_confirmed, row.valid_from, row.valid_to, row.asserted_at,
      row.recorded_at, row.updated_at, row.supersedes_id, row.superseded_by_id, row.reason,
      row.predicate, row.policy_id, row.sensitivity, row.retention_status, row.retention_policy,
      row.derivation_json,
    );
  }

  getCommitment(id: string): CommitmentRow | undefined {
    return this.db.prepare('SELECT * FROM commitments WHERE id = ?').get(id) as CommitmentRow | undefined;
  }

  listCommitments(): CommitmentRow[] {
    return this.db.prepare('SELECT * FROM commitments ORDER BY updated_at DESC, id ASC').all() as unknown as CommitmentRow[];
  }

  listCommitmentsByStatus(status: MemoryStatus): CommitmentRow[] {
    return this.db.prepare('SELECT * FROM commitments WHERE status = ? ORDER BY updated_at DESC, id ASC').all(status) as unknown as CommitmentRow[];
  }

  updateCommitmentStatus(id: string, status: MemoryStatus, updatedAt: string, userConfirmed: boolean): void {
    this.db.prepare(
      'UPDATE commitments SET status = ?, updated_at = ?, user_confirmed = ? WHERE id = ?',
    ).run(status, updatedAt, userConfirmed ? 1 : 0, id);
  }

  markCommitmentSuperseded(id: string, supersededById: string, updatedAt: string): void {
    this.db.prepare(
      'UPDATE commitments SET status = ?, superseded_by_id = ?, updated_at = ? WHERE id = ?',
    ).run('superseded', supersededById, updatedAt, id);
  }

  /** Close the validity interval of a temporal update without rewriting its content or status. */
  closeCommitmentValidity(id: string, validTo: string, updatedAt: string): void {
    this.db.prepare(
      'UPDATE commitments SET valid_to = ?, updated_at = ? WHERE id = ?',
    ).run(validTo, updatedAt, id);
  }

  expireCandidateRetention(id: string, validTo: string, now: string): void {
    this.db.prepare(
      "UPDATE commitments SET valid_to = ?, retention_status = 'expired', updated_at = ? WHERE id = ?",
    ).run(validTo, now, id);
  }

  listActiveEvidenceExcerpts(): EvidenceRow[] {
    return this.db.prepare(
      "SELECT * FROM evidence WHERE retention_status = 'active' AND excerpt <> ''",
    ).all() as unknown as EvidenceRow[];
  }

  expireEvidenceExcerpt(id: string): void {
    this.db.prepare("UPDATE evidence SET excerpt = '', retention_status = 'expired' WHERE id = ?").run(id);
  }

  listActiveEnvelopes(): EnvelopeRow[] {
    return this.db.prepare(
      "SELECT * FROM memory_envelopes WHERE retention_status = 'active' ORDER BY created_at ASC, rowid ASC",
    ).all() as unknown as EnvelopeRow[];
  }

  /** Clear one block's content and mark it expired; metadata, hash, locator and evidence link survive. */
  expireEnvelopeBlockContent(id: string): boolean {
    const result = this.db.prepare(
      "UPDATE memory_envelope_blocks SET content = '', retention_status = 'expired' WHERE id = ? AND (retention_status <> 'expired' OR content <> '')",
    ).run(id);
    return Number(result.changes) > 0;
  }

  expireEnvelope(id: string, updatedAt: string): boolean {
    const result = this.db.prepare(
      "UPDATE memory_envelopes SET retention_status = 'expired', updated_at = ? WHERE id = ? AND retention_status = 'active'",
    ).run(updatedAt, id);
    return Number(result.changes) > 0;
  }

  listCommitmentsByEvidence(evidenceId: string): CommitmentRow[] {
    return this.db.prepare(`
      SELECT DISTINCT c.* FROM commitments c
      LEFT JOIN commitment_evidence ce ON ce.commitment_id = c.id
      WHERE c.evidence_id = ? OR ce.evidence_id = ?
    `).all(evidenceId, evidenceId) as unknown as CommitmentRow[];
  }

  insertCommitmentEvidence(commitmentId: string, evidenceId: string, relation: string, linkedAt: string): void {
    this.db.prepare(`
      INSERT OR IGNORE INTO commitment_evidence(commitment_id, evidence_id, relation, linked_at)
      VALUES (?, ?, ?, ?)
    `).run(commitmentId, evidenceId, relation, linkedAt);
  }

  listCommitmentEvidence(commitmentId: string): (EvidenceRow & { relation: string })[] {
    return this.db.prepare(`
      SELECT e.*, ce.relation AS relation
      FROM commitment_evidence ce JOIN evidence e ON e.id = ce.evidence_id
      WHERE ce.commitment_id = ?
      ORDER BY CASE ce.relation WHEN 'primary' THEN 0 ELSE 1 END, ce.linked_at ASC, e.id ASC
    `).all(commitmentId) as unknown as (EvidenceRow & { relation: string })[];
  }

  listRevisions(commitmentId: string): RevisionRow[] {
    return this.db.prepare(
      'SELECT * FROM commitment_revisions WHERE commitment_id = ? ORDER BY revision ASC',
    ).all(commitmentId) as unknown as RevisionRow[];
  }

  insertRevision(row: Omit<RevisionRow, 'id'>): void {
    this.db.prepare(`
      INSERT INTO commitment_revisions(
        commitment_id, revision, from_status, to_status, reason, actor, policy_version,
        generator_version, at, snapshot_json, policy_id, decision_code, details_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      row.commitment_id, row.revision, row.from_status, row.to_status, row.reason, row.actor,
      row.policy_version, row.generator_version, row.at, row.snapshot_json,
      row.policy_id, row.decision_code, row.details_json,
    );
  }

  getExtractionRun(runKey: string): { run_key: string } | undefined {
    return this.db.prepare('SELECT run_key FROM extraction_runs WHERE run_key = ?').get(runKey) as { run_key: string } | undefined;
  }

  insertExtractionRun(runKey: string, sessionId: string, turn: number, createdAt: string, evidenceCount: number, candidateCount: number): void {
    this.db.prepare(`
      INSERT INTO extraction_runs(run_key, session_id, turn, status, created_at, evidence_count, candidate_count)
      VALUES (?, ?, ?, 'completed', ?, ?, ?)
    `).run(runKey, sessionId, turn, createdAt, evidenceCount, candidateCount);
  }

  // ---- durable idempotent background capture jobs (run keys / activation keys) ----

  upsertCaptureJob(row: {
    readonly jobKey: string;
    readonly kind: string;
    readonly sessionId: string;
    readonly turn?: number | null | undefined;
    readonly endSeq?: number | null | undefined;
    readonly payloadJson: string;
    readonly now: string;
  }): void {
    this.db.prepare(`
      INSERT INTO capture_jobs(job_key, kind, session_id, turn, end_seq, status, attempts, payload_json, last_error_code, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'pending', 0, ?, NULL, ?, ?)
      ON CONFLICT(job_key) DO UPDATE SET
        end_seq = COALESCE(excluded.end_seq, capture_jobs.end_seq),
        payload_json = excluded.payload_json,
        status = CASE WHEN capture_jobs.status = 'completed' THEN 'completed' ELSE 'pending' END,
        last_error_code = CASE WHEN capture_jobs.status = 'completed' THEN capture_jobs.last_error_code ELSE NULL END,
        updated_at = CASE WHEN capture_jobs.status = 'completed' THEN capture_jobs.updated_at ELSE excluded.updated_at END
    `).run(row.jobKey, row.kind, row.sessionId, row.turn ?? null, row.endSeq ?? null, row.payloadJson, row.now, row.now);
  }

  beginCaptureJob(jobKey: string, now: string): boolean {
    const result = this.db.prepare(`
      UPDATE capture_jobs SET status = 'active', attempts = attempts + 1, updated_at = ?
      WHERE job_key = ? AND status <> 'completed'
    `).run(now, jobKey);
    return Number(result.changes) > 0;
  }

  completeCaptureJob(jobKey: string, now: string): void {
    this.db.prepare(`
      UPDATE capture_jobs SET status = 'completed', last_error_code = NULL, updated_at = ? WHERE job_key = ?
    `).run(now, jobKey);
  }

  failCaptureJob(jobKey: string, now: string, errorCode: string): void {
    this.db.prepare(`
      UPDATE capture_jobs SET status = 'failed', last_error_code = ?, updated_at = ? WHERE job_key = ?
    `).run(errorCode, now, jobKey);
  }

  getCaptureJob(jobKey: string): CaptureJobRow | undefined {
    return this.db.prepare('SELECT * FROM capture_jobs WHERE job_key = ?').get(jobKey) as CaptureJobRow | undefined;
  }

  listRecoverableCaptureJobs(limit = 50): CaptureJobRow[] {
    const bounded = Number.isInteger(limit) ? Math.min(500, Math.max(1, limit)) : 50;
    return this.db.prepare(`
      SELECT * FROM capture_jobs
      WHERE status IN ('pending', 'active', 'failed') AND attempts < 20
      ORDER BY updated_at ASC, job_key ASC LIMIT ?
    `).all(bounded) as unknown as CaptureJobRow[];
  }

  // ---- bounded derived consolidation artifacts (staleable, rebuildable, never evidence) ----

  markConsolidationArtifactsStale(sessionId: string | null, reason: string | null, now: string): number {
    const result = sessionId === null
      ? this.db.prepare("UPDATE consolidation_artifacts SET status = 'stale', stale_reason = ?, updated_at = ? WHERE status = 'fresh'").run(reason, now)
      : this.db.prepare("UPDATE consolidation_artifacts SET status = 'stale', stale_reason = ?, updated_at = ? WHERE status = 'fresh' AND session_id = ?").run(reason, now, sessionId);
    return Number(result.changes);
  }

  /**
   * Invalidate only fresh derived artifacts that recorded the changed commitment/revision id in
   * their inputRefs. Unrelated sessions and artifacts without overlapping inputs stay fresh.
   */
  markConsolidationArtifactsStaleForInput(inputId: string, reason: string | null, now: string): number {
    if (typeof inputId !== 'string' || inputId.length === 0) return 0;
    const fresh = this.db.prepare("SELECT id, input_refs_json FROM consolidation_artifacts WHERE status = 'fresh'").all() as unknown as { readonly id: string; readonly input_refs_json: string }[];
    const update = this.db.prepare("UPDATE consolidation_artifacts SET status = 'stale', stale_reason = ?, updated_at = ? WHERE id = ? AND status = 'fresh'");
    let changed = 0;
    for (const row of fresh) {
      let refs: unknown;
      try { refs = JSON.parse(row.input_refs_json); } catch { continue; }
      if (!Array.isArray(refs)) continue;
      const overlaps = refs.some((entry) => entry !== null && typeof entry === 'object'
        && (entry as { readonly id?: unknown }).id === inputId);
      if (!overlaps) continue;
      changed += Number(update.run(reason, now, row.id).changes);
    }
    return changed;
  }

  insertConsolidationArtifact(row: ConsolidationArtifactRow): void {
    this.db.prepare(`
      INSERT INTO consolidation_artifacts(
        id, session_id, status, summary, generator_version, input_refs_json, stale_reason, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      row.id, row.session_id, row.status, row.summary, row.generator_version, row.input_refs_json,
      row.stale_reason, row.created_at, row.updated_at,
    );
  }

  getConsolidationArtifact(id: string): ConsolidationArtifactRow | undefined {
    return this.db.prepare('SELECT * FROM consolidation_artifacts WHERE id = ?').get(id) as ConsolidationArtifactRow | undefined;
  }

  listConsolidationArtifacts(limit = 20): ConsolidationArtifactRow[] {
    const bounded = Number.isInteger(limit) ? Math.min(100, Math.max(1, limit)) : 20;
    return this.db.prepare('SELECT * FROM consolidation_artifacts ORDER BY created_at DESC, id ASC LIMIT ?')
      .all(bounded) as unknown as ConsolidationArtifactRow[];
  }

  consolidationArtifactStatus(): { readonly total: number; readonly fresh: number; readonly stale: number; readonly latestAt: string | null } {
    const counts = this.db.prepare("SELECT COALESCE(SUM(CASE WHEN status = 'fresh' THEN 1 ELSE 0 END), 0) AS fresh, COALESCE(SUM(CASE WHEN status = 'stale' THEN 1 ELSE 0 END), 0) AS stale, COUNT(*) AS total, MAX(created_at) AS latest_at FROM consolidation_artifacts").get() as {
      fresh?: number | bigint; stale?: number | bigint; total?: number | bigint; latest_at?: string | null;
    };
    return {
      total: Number(counts.total ?? 0), fresh: Number(counts.fresh ?? 0), stale: Number(counts.stale ?? 0),
      latestAt: typeof counts.latest_at === 'string' ? counts.latest_at : null,
    };
  }

  clearConsolidationArtifacts(): number {
    return Number(this.db.prepare('DELETE FROM consolidation_artifacts').run().changes);
  }

  /**
   * Bounded retention for derived consolidation artifacts: keep the newest rows per session and
   * never let the table exceed the hard total bound. Newest is determined by created_at, then by
   * insertion order (rowid) so same-millisecond artifacts still retain the latest insert.
   */
  pruneConsolidationArtifacts(keepPerSession: number, totalLimit: number): number {
    const keep = Number.isFinite(keepPerSession) ? Math.max(1, Math.trunc(keepPerSession)) : 8;
    const limit = Number.isFinite(totalLimit) ? Math.max(keep, Math.trunc(totalLimit)) : 200;
    const perSession = Number(this.db.prepare(`
      DELETE FROM consolidation_artifacts
      WHERE id NOT IN (
        SELECT id FROM (
          SELECT id, ROW_NUMBER() OVER (
            PARTITION BY session_id ORDER BY created_at DESC, rowid DESC
          ) AS position
          FROM consolidation_artifacts
        ) WHERE position <= ?
      )
    `).run(keep).changes);
    const global = Number(this.db.prepare(`
      DELETE FROM consolidation_artifacts
      WHERE id NOT IN (
        SELECT id FROM consolidation_artifacts ORDER BY created_at DESC, rowid DESC LIMIT ?
      )
    `).run(limit).changes);
    return perSession + global;
  }

  insertTaskExperience(row: TaskExperienceRow): boolean {
    const result = this.db.prepare(`
      INSERT OR IGNORE INTO task_experiences(
        id, record_type, layer, status, task_id, project_id, child_session_id, run_id, provider,
        parent_session_id, root_session_id, root_turn, depth, stop_reason, outcome, result_summary,
        validated_findings_json, failure_modes_json, lessons_json, evidence_refs_json, lineage_json,
        promotion_method, promoted_commitment_id, promoted_at, started_at, ended_at, recorded_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      row.id, row.record_type, row.layer, row.status, row.task_id, row.project_id, row.child_session_id,
      row.run_id, row.provider, row.parent_session_id, row.root_session_id, row.root_turn, row.depth,
      row.stop_reason, row.outcome, row.result_summary, row.validated_findings_json,
      row.failure_modes_json, row.lessons_json, row.evidence_refs_json, row.lineage_json,
      row.promotion_method, row.promoted_commitment_id, row.promoted_at, row.started_at, row.ended_at,
      row.recorded_at, row.updated_at,
    );
    return Number(result.changes) > 0;
  }

  getTaskExperience(id: string): TaskExperienceRow | undefined {
    return this.db.prepare('SELECT * FROM task_experiences WHERE id = ?').get(id) as TaskExperienceRow | undefined;
  }

  getTaskExperienceByActivation(childSessionId: string, runId: string): TaskExperienceRow | undefined {
    return this.db.prepare(
      'SELECT * FROM task_experiences WHERE child_session_id = ? AND run_id = ?',
    ).get(childSessionId, runId) as TaskExperienceRow | undefined;
  }

  listTaskExperiences(): TaskExperienceRow[] {
    return this.db.prepare(
      'SELECT * FROM task_experiences ORDER BY recorded_at DESC, id ASC',
    ).all() as unknown as TaskExperienceRow[];
  }

  updateTaskExperiencePromotion(
    id: string,
    status: string,
    promotedCommitmentId: string,
    promotionMethod: string,
    promotedAt: string,
  ): void {
    this.db.prepare(`
      UPDATE task_experiences
      SET status = ?, promoted_commitment_id = ?, promotion_method = ?, promoted_at = ?, updated_at = ?
      WHERE id = ?
    `).run(status, promotedCommitmentId, promotionMethod, promotedAt, promotedAt, id);
  }

  countTaskExperiences(): { total: number; candidate: number; promoted: number } {
    const rows = this.db.prepare('SELECT status, COUNT(*) AS n FROM task_experiences GROUP BY status').all() as unknown as { status: string; n: number }[];
    let total = 0;
    let candidate = 0;
    let promoted = 0;
    for (const row of rows) {
      total += row.n;
      if (row.status === 'candidate') candidate += row.n;
      if (row.status === 'promoted') promoted += row.n;
    }
    return { total, candidate, promoted };
  }

  countCommitments(): { active: number; candidate: number; total: number } {
    const rows = this.db.prepare('SELECT status, COUNT(*) AS n FROM commitments GROUP BY status').all() as unknown as { status: string; n: number }[];
    let active = 0;
    let candidate = 0;
    let total = 0;
    for (const row of rows) {
      total += row.n;
      if (row.status === 'active') active += row.n;
      if (row.status === 'candidate') candidate += row.n;
    }
    return { active, candidate, total };
  }

  listSkills(): SkillRow[] {
    return this.db.prepare('SELECT * FROM memory_skill_records ORDER BY name ASC').all() as unknown as SkillRow[];
  }

  getSkillById(id: string): SkillRow | undefined {
    return this.db.prepare('SELECT * FROM memory_skill_records WHERE id = ?').get(id) as SkillRow | undefined;
  }

  getSkillByName(name: string): SkillRow | undefined {
    return this.db.prepare('SELECT * FROM memory_skill_records WHERE name = ?').get(name) as SkillRow | undefined;
  }

  insertSkill(row: SkillRow): void {
    this.db.prepare(`
      INSERT INTO memory_skill_records(
        id, name, description, content, status, version, revision, disable_model_invocation,
        source_kind, source_task_experience_id, source_metadata_json, scope_type, scope_id, scope_label,
        file_path, created_at, updated_at, confirmed_at, rejected_at, retracted_at, reason
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      row.id, row.name, row.description, row.content, row.status, row.version, row.revision, row.disable_model_invocation,
      row.source_kind, row.source_task_experience_id, row.source_metadata_json, row.scope_type, row.scope_id, row.scope_label,
      row.file_path, row.created_at, row.updated_at, row.confirmed_at, row.rejected_at, row.retracted_at, row.reason,
    );
  }

  updateSkill(row: SkillRow): boolean {
    const result = this.db.prepare(`
      UPDATE memory_skill_records SET
        description = ?, content = ?, status = ?, version = ?, revision = ?, disable_model_invocation = ?,
        source_kind = ?, source_task_experience_id = ?, source_metadata_json = ?, scope_type = ?, scope_id = ?,
        scope_label = ?, file_path = ?, updated_at = ?, confirmed_at = ?, rejected_at = ?, retracted_at = ?, reason = ?
      WHERE id = ?
    `).run(
      row.description, row.content, row.status, row.version, row.revision, row.disable_model_invocation,
      row.source_kind, row.source_task_experience_id, row.source_metadata_json, row.scope_type, row.scope_id,
      row.scope_label, row.file_path, row.updated_at, row.confirmed_at, row.rejected_at, row.retracted_at, row.reason, row.id,
    );
    return Number(result.changes) > 0;
  }

  insertSkillAudit(row: Omit<SkillAuditRow, 'id'>): void {
    this.db.prepare(`
      INSERT INTO memory_skill_audit(skill_id, revision, version, action, from_status, to_status, actor, reason, at, snapshot_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      row.skill_id, row.revision, row.version, row.action, row.from_status, row.to_status, row.actor, row.reason, row.at, row.snapshot_json,
    );
  }

  listSkillAudits(skillId: string): SkillAuditRow[] {
    return this.db.prepare('SELECT * FROM memory_skill_audit WHERE skill_id = ? ORDER BY id ASC').all(skillId) as unknown as SkillAuditRow[];
  }

  countSkills(): number {
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM memory_skill_records WHERE status = 'active'").get() as { n: number };
    return row.n;
  }

  countSkillsByStatus(): { total: number; candidate: number; active: number; rejected: number; retracted: number } {
    const rows = this.db.prepare('SELECT status, COUNT(*) AS n FROM memory_skill_records GROUP BY status').all() as unknown as { status: string; n: number }[];
    const counts = { total: 0, candidate: 0, active: 0, rejected: 0, retracted: 0 };
    for (const row of rows) {
      counts.total += row.n;
      if (row.status === 'candidate' || row.status === 'active' || row.status === 'rejected' || row.status === 'retracted') counts[row.status] += row.n;
    }
    return counts;
  }

  // ---- minimal deletion audit (contentless) ----

  insertDeletionAudit(row: DeletionAuditRow): boolean {
    const result = this.db.prepare(`
      INSERT OR IGNORE INTO deletion_audit(
        id, commitment_id, scope_type, scope_id, actor, reason_code, outcome, deleted_at, counts_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      row.id, row.commitment_id, row.scope_type, row.scope_id, row.actor, row.reason_code,
      row.outcome, row.deleted_at, row.counts_json,
    );
    return Number(result.changes) > 0;
  }

  getDeletionAudit(commitmentId: string): DeletionAuditRow | undefined {
    return this.db.prepare('SELECT * FROM deletion_audit WHERE commitment_id = ?').get(commitmentId) as DeletionAuditRow | undefined;
  }

  listDeletionAudit(limit: number): DeletionAuditRow[] {
    return this.db.prepare('SELECT * FROM deletion_audit ORDER BY deleted_at DESC, id ASC LIMIT ?').all(limit) as unknown as DeletionAuditRow[];
  }

  // ---- plugin-owned export / backup copies ----

  insertExportCopy(row: ExportCopyRow): void {
    this.db.prepare(`
      INSERT INTO export_copies(id, kind, schema_version, created_at, sha256, size, summary_json, payload_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(row.id, row.kind, row.schema_version, row.created_at, row.sha256, row.size, row.summary_json, row.payload_json);
  }

  getExportCopy(id: string): ExportCopyRow | undefined {
    return this.db.prepare('SELECT * FROM export_copies WHERE id = ?').get(id) as ExportCopyRow | undefined;
  }

  listExportCopies(): ExportCopyRow[] {
    return this.db.prepare('SELECT * FROM export_copies ORDER BY created_at DESC, id ASC').all() as unknown as ExportCopyRow[];
  }

  updateExportCopy(id: string, sha256: string, size: number, summaryJson: string, payloadJson: string): boolean {
    const result = this.db.prepare(`
      UPDATE export_copies SET sha256 = ?, size = ?, summary_json = ?, payload_json = ? WHERE id = ?
    `).run(sha256, size, summaryJson, payloadJson, id);
    return Number(result.changes) > 0;
  }

  deleteExportCopy(id: string): boolean {
    const result = this.db.prepare('DELETE FROM export_copies WHERE id = ?').run(id);
    return Number(result.changes) > 0;
  }
}

export type { MemoryKind };

function clampBusyTimeout(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_BUSY_TIMEOUT_MS;
  return Math.min(60_000, Math.max(0, Math.trunc(value)));
}

interface LedgerWrapHooks {
  readonly isClosed: () => boolean;
  readonly markClosed: () => void;
  readonly guardWrite: (sql: string, args: readonly unknown[]) => readonly unknown[];
  readonly onFailure: (code: string, error: unknown) => void;
}

function isWriteStatement(sql: string): boolean {
  const normalized = sql.trimStart().toUpperCase();
  if (normalized.startsWith('SELECT') || normalized.startsWith('WITH') || normalized.startsWith('EXPLAIN') || normalized.startsWith('VALUES')) {
    return false;
  }
  if (normalized.startsWith('PRAGMA')) return normalized.includes('=');
  return true;
}

function translateLedgerFailure(error: unknown, write: boolean, hooks: LedgerWrapHooks): never {
  if (error instanceof MemoryError) throw error;
  const code = write ? 'MEMORY_LEDGER_WRITE_FAILED' : 'MEMORY_LEDGER_UNAVAILABLE';
  hooks.onFailure(code, error);
  throw new MemoryError(code, write ? 'memory ledger write failed' : 'memory ledger is unavailable');
}

function ensureOpen(hooks: LedgerWrapHooks): void {
  if (hooks.isClosed()) throw new MemoryError('MEMORY_LEDGER_UNAVAILABLE', 'memory ledger is unavailable');
}

function wrapLedgerStatement(statement: SqliteStatement, write: boolean, hooks: LedgerWrapHooks, sql: string): SqliteStatement {
  return new Proxy(statement, {
    get(target, property) {
      if (property === 'run') {
        return (...args: unknown[]): unknown => {
          ensureOpen(hooks);
          const guardedArgs = write ? hooks.guardWrite(sql, args) : args;
          try { return (target as { run: (...values: unknown[]) => unknown }).run(...guardedArgs); }
          catch (error) { return translateLedgerFailure(error, true, hooks); }
        };
      }
      if (property === 'get' || property === 'all') {
        return (...args: unknown[]): unknown => {
          ensureOpen(hooks);
          try {
            const method = property === 'get'
              ? (target as { get: (...values: unknown[]) => unknown }).get
              : (target as { all: (...values: unknown[]) => unknown }).all;
            return method.apply(target, args);
          }
          catch (error) { return translateLedgerFailure(error, false, hooks); }
        };
      }
      if (property === 'iterate') {
        return (...args: unknown[]): unknown => {
          ensureOpen(hooks);
          try { return (target as { iterate: (...values: unknown[]) => unknown }).iterate(...args); }
          catch (error) { return translateLedgerFailure(error, false, hooks); }
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

function wrapLedgerDatabase(db: SqliteDatabase, hooks: LedgerWrapHooks): SqliteDatabase {
  return new Proxy(db, {
    get(target, property) {
      if (property === 'exec') {
        return (sql: string): void => {
          ensureOpen(hooks);
          try { target.exec(sql); }
          catch (error) { translateLedgerFailure(error, true, hooks); }
        };
      }
      if (property === 'prepare') {
        return (sql: string): unknown => {
          ensureOpen(hooks);
          const write = isWriteStatement(sql);
          let statement: SqliteStatement;
          try { statement = target.prepare(sql); }
          catch (error) { return translateLedgerFailure(error, write, hooks); }
          return wrapLedgerStatement(statement, write, hooks, sql);
        };
      }
      if (property === 'close') {
        return (): void => {
          if (hooks.isClosed()) return;
          try { target.close(); } finally { hooks.markClosed(); }
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}
