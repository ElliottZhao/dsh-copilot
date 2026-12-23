/** Spec #37 T16 (ticket #53) team-sharing DDL. Applied inside the SINGLE v9->v10 migration. */
export const TEAM_ACL_SCHEMA_V10_SQL = `
      CREATE TABLE IF NOT EXISTS memory_spaces (
        id TEXT PRIMARY KEY,
        space_type TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        name TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        sensitivity TEXT NOT NULL DEFAULT 'normal',
        retention_policy TEXT NOT NULL DEFAULT 'state'
      );
      CREATE INDEX IF NOT EXISTS idx_memory_spaces_owner ON memory_spaces(owner_id, updated_at);
      CREATE TABLE IF NOT EXISTS memory_space_members (
        id TEXT PRIMARY KEY,
        space_id TEXT NOT NULL REFERENCES memory_spaces(id) ON DELETE CASCADE,
        principal_type TEXT NOT NULL,
        principal_id TEXT NOT NULL,
        role TEXT NOT NULL,
        created_at TEXT NOT NULL,
        revoked_at TEXT,
        granted_by TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        sensitivity TEXT NOT NULL DEFAULT 'normal',
        retention_policy TEXT NOT NULL DEFAULT 'state',
        UNIQUE(space_id, principal_type, principal_id)
      );
      CREATE INDEX IF NOT EXISTS idx_memory_space_members_principal ON memory_space_members(principal_type, principal_id, revoked_at);
      CREATE TABLE IF NOT EXISTS memory_space_audit (
        id TEXT PRIMARY KEY,
        space_id TEXT NOT NULL,
        actor TEXT NOT NULL,
        action TEXT NOT NULL,
        target_principal_type TEXT,
        target_principal_id TEXT,
        detail_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        sensitivity TEXT NOT NULL DEFAULT 'normal',
        retention_policy TEXT NOT NULL DEFAULT 'indefinite'
      );
      CREATE INDEX IF NOT EXISTS idx_memory_space_audit_space ON memory_space_audit(space_id, created_at, id);
    `;
