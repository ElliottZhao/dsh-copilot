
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
    