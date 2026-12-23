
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
    