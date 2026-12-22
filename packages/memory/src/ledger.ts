/** Single-file SQLite ledger with explicit schema versioning and ordered migrations. */
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { MemoryKind, MemoryStatus } from './contracts.ts';

export const CURRENT_SCHEMA_VERSION = 6;

interface Migration {
  readonly version: number;
  readonly sql: string;
}

const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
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
];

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

export class MemoryLedger {
  readonly file: string;
  private readonly db: DatabaseSync;
  schemaVersion: number;
  private transactionDepth = 0;

  constructor(file: string) {
    this.file = file;
    mkdirSync(dirname(file), { recursive: true });
    // allowExtension is required for the derived sqlite-vec index loaded by RetrievalIndex.
    this.db = new DatabaseSync(file, { allowExtension: true });
    try {
      this.db.exec('PRAGMA journal_mode = WAL');
      this.db.exec('PRAGMA synchronous = NORMAL');
      this.db.exec('PRAGMA foreign_keys = ON');
      this.db.exec('PRAGMA busy_timeout = 2000');
      this.schemaVersion = this.migrate();
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  private migrate(): number {
    const row = this.db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined;
    let version = typeof row?.user_version === 'number' ? row.user_version : 0;
    if (version > CURRENT_SCHEMA_VERSION) {
      throw new Error(`memory ledger schema version ${version} is newer than supported version ${CURRENT_SCHEMA_VERSION}`);
    }
    for (const migration of MIGRATIONS) {
      if (migration.version <= version) continue;
      this.transaction(() => {
        this.db.exec(migration.sql);
        this.db.exec(`PRAGMA user_version = ${migration.version}`);
      });
      version = migration.version;
    }
    this.schemaVersion = version;
    return version;
  }

  close(): void {
    this.db.close();
  }

  /** Internal low-level handle for derived-index modules; not exposed to plugin callers. */
  database(): DatabaseSync {
    return this.db;
  }

  transaction<T>(fn: () => T): T {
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
      return result;
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* already rolled back */ }
      throw error;
    } finally {
      this.transactionDepth = 0;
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
