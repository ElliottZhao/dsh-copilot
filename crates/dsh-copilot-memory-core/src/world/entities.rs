//! Scope-local entities, aliases, reversible merge/split and memory links.
//!
//! Names are normalized only for matching (NFKC + lowercase + whitespace collapse); the stored
//! canonical name and aliases always keep the original language and spelling.

use dsh_copilot_contracts::error::{DomainErrorCode, DomainErrorInfo};
use dsh_copilot_contracts::memory_world::*;
use rusqlite::{params, Connection, Row};
use unicode_normalization::UnicodeNormalization;

use super::*;

const MAX_ENTITY_NAME_CHARS: usize = 200;
const MAX_ALIASES_PER_ENTITY: usize = 32;

pub(crate) fn normalize_entity_key(name: &str) -> String {
    let folded: String = name.nfkc().collect();
    let collapsed = folded.split_whitespace().collect::<Vec<_>>().join(" ");
    collapsed.to_lowercase()
}

fn language_of(text: &str) -> &'static str {
    if text.chars().any(|ch| ('\u{4e00}'..='\u{9fff}').contains(&ch)) { return "zh"; }
    if text.chars().any(|ch| ('\u{3040}'..='\u{30ff}').contains(&ch)) { return "ja"; }
    if text.chars().any(|ch| ('\u{ac00}'..='\u{d7a3}').contains(&ch)) { return "ko"; }
    "und"
}

fn validate_name(value: &str, field: &str) -> Result<String, DomainErrorInfo> {
    let trimmed = value.trim();
    if trimmed.is_empty() || trimmed.chars().count() > MAX_ENTITY_NAME_CHARS {
        return Err(invalid(&format!("{field} must be a non-empty bounded string")));
    }
    if contains_secret_like_text(trimmed) {
        return Err(error(DomainErrorCode::MemoryContentBlocked, "entity names that look like credentials are not stored"));
    }
    Ok(trimmed.to_string())
}

const ENTITY_SELECT: &str = "SELECT id, scope_type, scope_id, task_id, canonical_name, canonical_key, entity_type, language, evidence_ids_json, mention_count, merged_into_entity_id, merged_at, sensitivity, retention_policy, created_at, updated_at FROM entities";

fn row_to_entity(row: &Row<'_>) -> rusqlite::Result<MemoryEntity> {
    let scope_type: String = row.get("scope_type")?;
    let scope_id: String = row.get("scope_id")?;
    let evidence: String = row.get("evidence_ids_json")?;
    Ok(MemoryEntity {
        id: row.get("id")?,
        scope: scope_from_row(&scope_type, &scope_id),
        canonical_name: row.get("canonical_name")?,
        entity_type: row.get("entity_type")?,
        language: row.get("language")?,
        aliases: Vec::new(),
        evidence_ids: parse_string_list(&evidence),
        mention_count: row.get::<_, i64>("mention_count")? as u32,
        merged_into_entity_id: row.get("merged_into_entity_id")?,
        merged_at: row.get("merged_at")?,
        created_at: row.get("created_at")?,
        updated_at: row.get("updated_at")?,
    })
}

fn aliases_for(conn: &Connection, entity_id: &str) -> Result<Vec<String>, DomainErrorInfo> {
    let mut stmt = conn.prepare("SELECT alias FROM entity_aliases WHERE entity_id = ?1 ORDER BY created_at ASC, alias ASC").map_err(db_failure)?;
    let mut rows = stmt.query(params![entity_id]).map_err(db_failure)?;
    let mut out = Vec::new();
    while let Some(row) = rows.next().map_err(db_failure)? {
        out.push(row.get::<_, String>(0).map_err(db_failure)?);
    }
    Ok(out)
}

fn load_entity(conn: &Connection, id: &str) -> Result<Option<MemoryEntity>, DomainErrorInfo> {
    let mut stmt = conn.prepare(&format!("{ENTITY_SELECT} WHERE id = ?1")).map_err(db_failure)?;
    let mut rows = stmt.query(params![id]).map_err(db_failure)?;
    let Some(row) = rows.next().map_err(db_failure)? else { return Ok(None); };
    let mut entity = row_to_entity(row).map_err(db_failure)?;
    entity.aliases = aliases_for(conn, id)?;
    Ok(Some(entity))
}

fn find_entity_row(conn: &Connection, scope: &dsh_copilot_contracts::core::ScopeRef, name: &str) -> Result<Option<MemoryEntity>, DomainErrorInfo> {
    let key = normalize_entity_key(name);
    if key.is_empty() { return Ok(None); }
    let scope_type = scope_kind_str(scope.kind).to_string();
    let mut stmt = conn.prepare(&format!("{ENTITY_SELECT} WHERE scope_type = ?1 AND scope_id = ?2 AND canonical_key = ?3")).map_err(db_failure)?;
    let mut rows = stmt.query(params![scope_type, scope.id, key]).map_err(db_failure)?;
    if let Some(row) = rows.next().map_err(db_failure)? {
        let mut entity = row_to_entity(row).map_err(db_failure)?;
        entity.aliases = aliases_for(conn, &entity.id)?;
        return Ok(Some(entity));
    }
    let mut alias_stmt = conn.prepare(&format!("{ENTITY_SELECT} WHERE id IN (SELECT entity_id FROM entity_aliases WHERE scope_type = ?1 AND scope_id = ?2 AND alias_key = ?3)")).map_err(db_failure)?;
    let mut alias_rows = alias_stmt.query(params![scope_type, scope.id, key]).map_err(db_failure)?;
    if let Some(row) = alias_rows.next().map_err(db_failure)? {
        let mut entity = row_to_entity(row).map_err(db_failure)?;
        entity.aliases = aliases_for(conn, &entity.id)?;
        return Ok(Some(entity));
    }
    Ok(None)
}

fn follow_merge(conn: &Connection, start: &MemoryEntity) -> Result<MemoryEntity, DomainErrorInfo> {
    let mut current = start.clone();
    let mut seen: Vec<String> = Vec::new();
    for _ in 0..16 {
        let Some(next_id) = current.merged_into_entity_id.clone() else { break; };
        if seen.iter().any(|entry| entry == &current.id) { break; }
        seen.push(current.id.clone());
        match load_entity(conn, &next_id)? {
            Some(next) => current = next,
            None => break,
        }
    }
    Ok(current)
}

fn ensure_aliases(conn: &Connection, env: &mut WorldEnv<'_>, entity: &MemoryEntity, scope: &dsh_copilot_contracts::core::ScopeRef, aliases: &[String], evidence_id: Option<&str>) -> Result<(), DomainErrorInfo> {
    let scope_type = scope_kind_str(scope.kind).to_string();
    let mut current = aliases_for(conn, &entity.id)?;
    if current.len() >= MAX_ALIASES_PER_ENTITY { return Ok(()); }
    for raw in aliases {
        let alias = raw.trim();
        if alias.is_empty() || alias.chars().count() > MAX_ENTITY_NAME_CHARS { continue; }
        let key = normalize_entity_key(alias);
        if key.is_empty() { continue; }
        if current.iter().any(|entry| normalize_entity_key(entry) == key) { continue; }
        let alias_exists: i64 = conn.query_row("SELECT COUNT(*) FROM entity_aliases WHERE scope_type = ?1 AND scope_id = ?2 AND alias_key = ?3", params![scope_type, scope.id, key], |row| row.get(0)).map_err(db_failure)?;
        if alias_exists > 0 { continue; }
        let canonical_owner: i64 = conn.query_row("SELECT COUNT(*) FROM entities WHERE scope_type = ?1 AND scope_id = ?2 AND canonical_key = ?3", params![scope_type, scope.id, key], |row| row.get(0)).map_err(db_failure)?;
        if canonical_owner > 0 { continue; }
        if current.len() >= MAX_ALIASES_PER_ENTITY { break; }
        let alias_id = env.next_id()?;
        conn.execute(
            "INSERT INTO entity_aliases(id, entity_id, scope_type, scope_id, alias, alias_key, language, source, evidence_id, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'explicit', ?8, ?9)",
            params![alias_id, entity.id, scope_type, scope.id, alias, key, language_of(alias), evidence_id, env.now],
        ).map_err(db_failure)?;
        current.push(alias.to_string());
    }
    Ok(())
}

pub(crate) fn upsert_entity(conn: &Connection, env: &mut WorldEnv<'_>, input: &EntityUpsertInput) -> Result<MemoryEntity, DomainErrorInfo> {
    let scope = resolve_write_scope(conn, input.scope.as_ref(), env.ctx)?;
    let name = validate_name(&input.name, "name")?;
    let entity_type = input.entity_type.as_deref().map(str::trim).filter(|value| !value.is_empty()).map(|value| value.chars().take(60).collect::<String>());
    let language = input.language.as_deref().map(str::trim).filter(|value| !value.is_empty()).map(|value| value.chars().take(32).collect::<String>());
    let evidence_id = optional_text(input.evidence_id.as_deref(), "evidenceId", 512)?;
    let mut found = find_entity_row(conn, &scope, &name)?;
    if found.is_none() {
        for alias in &input.aliases {
            if let Some(candidate) = find_entity_row(conn, &scope, alias)? {
                found = Some(candidate);
                break;
            }
        }
    }
    let entity = match found {
        Some(existing) => {
            let mut evidence = existing.evidence_ids.clone();
            if let Some(id) = &evidence_id {
                if !evidence.iter().any(|entry| entry == id) { evidence.push(id.clone()); }
            }
            let next_type = if existing.entity_type == "unknown" { entity_type.clone().unwrap_or_else(|| existing.entity_type.clone()) } else { existing.entity_type.clone() };
            let next_language = if existing.language == "und" { language.clone().unwrap_or_else(|| existing.language.clone()) } else { existing.language.clone() };
            conn.execute(
                "UPDATE entities SET evidence_ids_json = ?1, mention_count = mention_count + 1, entity_type = ?2, language = ?3, updated_at = ?4 WHERE id = ?5",
                params![encode_string_list(&evidence), next_type, next_language, env.now, existing.id],
            ).map_err(db_failure)?;
            load_entity(conn, &existing.id)?.ok_or_else(|| not_found("entity not found"))?
        }
        None => {
            let id = env.next_id()?;
            let kind = entity_type.clone().unwrap_or_else(|| "unknown".to_string());
            let lang = language.clone().unwrap_or_else(|| language_of(&name).to_string());
            let evidence = evidence_id.iter().cloned().collect::<Vec<_>>();
            conn.execute(
                "INSERT INTO entities(id, scope_type, scope_id, task_id, canonical_name, canonical_key, entity_type, language, evidence_ids_json, mention_count, merged_into_entity_id, merged_at, sensitivity, retention_policy, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 1, NULL, NULL, 'normal', 'evidence-30d', ?10, ?10)",
                params![id, scope_kind_str(scope.kind), scope.id, input.task_id, name, normalize_entity_key(&name), kind, lang, encode_string_list(&evidence), env.now],
            ).map_err(db_failure)?;
            load_entity(conn, &id)?.ok_or_else(|| not_found("entity not found"))?
        }
    };
    ensure_aliases(conn, env, &entity, &scope, &input.aliases, evidence_id.as_deref())?;
    load_entity(conn, &entity.id)?.ok_or_else(|| not_found("entity not found"))
}

pub(crate) fn get_entity(conn: &Connection, env: &WorldEnv<'_>, reference: &str) -> Result<MemoryEntity, DomainErrorInfo> {
    let reference = reference.trim();
    if reference.is_empty() || reference.chars().count() > 512 { return Err(not_found("entity not found")); }
    if let Some(entity) = load_entity(conn, reference)? {
        if is_visible(conn, env.ctx, &entity.scope) { return Ok(entity); }
        return Err(not_found("entity not found"));
    }
    let key = normalize_entity_key(reference);
    let mut stmt = conn.prepare(&format!("{ENTITY_SELECT} WHERE canonical_key = ?1 ORDER BY rowid ASC")).map_err(db_failure)?;
    let mut rows = stmt.query(params![key]).map_err(db_failure)?;
    while let Some(row) = rows.next().map_err(db_failure)? {
        let mut entity = row_to_entity(row).map_err(db_failure)?;
        if !is_visible(conn, env.ctx, &entity.scope) { continue; }
        entity.aliases = aliases_for(conn, &entity.id)?;
        return Ok(entity);
    }
    Err(not_found("entity not found"))
}

pub(crate) fn list_entities(conn: &Connection, env: &WorldEnv<'_>, filter: &EntityListFilter) -> Result<Vec<MemoryEntity>, DomainErrorInfo> {
    let scope_filter = resolve_list_scope(conn, filter.scope.as_ref(), env.ctx)?;
    let limit = clamp_limit(filter.limit, 100, 500);
    let include_merged = filter.include_merged.unwrap_or(true);
    let needle = filter.query.as_deref().map(normalize_entity_key);
    let mut stmt = conn.prepare(&format!("{ENTITY_SELECT} ORDER BY canonical_name COLLATE NOCASE ASC, id ASC")).map_err(db_failure)?;
    let mut rows = stmt.query([]).map_err(db_failure)?;
    let mut out = Vec::new();
    while let Some(row) = rows.next().map_err(db_failure)? {
        let mut entity = row_to_entity(row).map_err(db_failure)?;
        if !is_visible(conn, env.ctx, &entity.scope) { continue; }
        if let Some(scope) = &scope_filter {
            if entity.scope.kind != scope.kind || entity.scope.id != scope.id { continue; }
        }
        if !include_merged && entity.merged_into_entity_id.is_some() { continue; }
        entity.aliases = aliases_for(conn, &entity.id)?;
        if let Some(needle) = &needle {
            let canonical_match = normalize_entity_key(&entity.canonical_name).contains(needle);
            let alias_match = entity.aliases.iter().any(|alias| normalize_entity_key(alias).contains(needle));
            if !canonical_match && !alias_match { continue; }
        }
        out.push(entity);
        if out.len() >= limit { break; }
    }
    Ok(out)
}

pub(crate) fn merge_entities(conn: &Connection, env: &mut WorldEnv<'_>, input: &EntityMergeInput) -> Result<EntityMergeResult, DomainErrorInfo> {
    let target_id = input.target_id.trim();
    let source_id = input.source_id.trim();
    if target_id.is_empty() || source_id.is_empty() {
        return Err(invalid("targetId and sourceId are required"));
    }
    if target_id == source_id {
        return Err(invalid("cannot merge an entity into itself"));
    }
    let target = load_entity(conn, target_id)?.ok_or_else(|| not_found("entity not found"))?;
    let source = load_entity(conn, source_id)?.ok_or_else(|| not_found("entity not found"))?;
    if !is_visible(conn, env.ctx, &target.scope) || !is_visible(conn, env.ctx, &source.scope) {
        return Err(not_found("entity not found"));
    }
    if target.scope.kind != source.scope.kind || target.scope.id != source.scope.id {
        return Err(scope_invalid("entity aliases can only be merged within the same scope"));
    }
    // Reject a merge that would create a cycle (the target already follows the source chain).
    let mut walk = Some(target.clone());
    for _ in 0..16 {
        let Some(current) = walk else { break; };
        if current.id == source.id {
            return Err(invalid("entity merge would create a cycle"));
        }
        walk = match current.merged_into_entity_id.as_deref() {
            Some(next) => load_entity(conn, next)?,
            None => None,
        };
    }
    let changed = source.merged_into_entity_id.as_deref() != Some(target.id.as_str());
    let audit_id = env.next_id()?;
    if changed {
        conn.execute("UPDATE entities SET merged_into_entity_id = ?1, merged_at = ?2, updated_at = ?2 WHERE id = ?3", params![target.id, env.now, source.id]).map_err(db_failure)?;
        let reason = optional_text(input.reason.as_deref(), "reason", 500)?;
        conn.execute(
            "INSERT INTO entity_merge_events(id, scope_type, scope_id, action, source_entity_id, target_entity_id, actor, reason, created_at) VALUES (?1, ?2, ?3, 'merge', ?4, ?5, 'user', ?6, ?7)",
            params![audit_id, scope_kind_str(target.scope.kind), target.scope.id, source.id, target.id, reason, env.now],
        ).map_err(db_failure)?;
    }
    let updated_target = load_entity(conn, &target.id)?.ok_or_else(|| not_found("entity not found"))?;
    let updated_source = load_entity(conn, &source.id)?.ok_or_else(|| not_found("entity not found"))?;
    Ok(EntityMergeResult { entity: updated_target, source: updated_source, action: "merge".into(), changed, audit_id })
}

pub(crate) fn split_entity(conn: &Connection, env: &mut WorldEnv<'_>, entity_id: &str, reason: Option<&str>) -> Result<EntityMergeResult, DomainErrorInfo> {
    if entity_id.trim().is_empty() { return Err(invalid("entityId is required")); }
    let row = load_entity(conn, entity_id.trim())?.ok_or_else(|| not_found("entity not found"))?;
    if !is_visible(conn, env.ctx, &row.scope) { return Err(not_found("entity not found")); }
    let previous_target = row.merged_into_entity_id.clone();
    let changed = previous_target.is_some();
    let audit_id = env.next_id()?;
    if changed {
        conn.execute("UPDATE entities SET merged_into_entity_id = NULL, merged_at = NULL, updated_at = ?1 WHERE id = ?2", params![env.now, row.id]).map_err(db_failure)?;
        let reason = optional_text(reason, "reason", 500)?;
        conn.execute(
            "INSERT INTO entity_merge_events(id, scope_type, scope_id, action, source_entity_id, target_entity_id, actor, reason, created_at) VALUES (?1, ?2, ?3, 'split', ?4, ?5, 'user', ?6, ?7)",
            params![audit_id, scope_kind_str(row.scope.kind), row.scope.id, row.id, previous_target, reason, env.now],
        ).map_err(db_failure)?;
    }
    let updated = load_entity(conn, &row.id)?.ok_or_else(|| not_found("entity not found"))?;
    Ok(EntityMergeResult { entity: updated.clone(), source: updated, action: "split".into(), changed, audit_id })
}

pub(crate) fn list_entity_links(conn: &Connection, env: &WorldEnv<'_>, filter: &EntityLinkFilter) -> Result<Vec<MemoryEntityLink>, DomainErrorInfo> {
    let limit = clamp_limit(filter.limit, 100, 500);
    let mut stmt = conn.prepare("SELECT id, scope_type, scope_id, entity_id, memory_kind, memory_id, memory_version_id, mention_text, evidence_id, created_at FROM memory_entities ORDER BY created_at DESC, id DESC").map_err(db_failure)?;
    let mut rows = stmt.query([]).map_err(db_failure)?;
    let mut out = Vec::new();
    while let Some(row) = rows.next().map_err(db_failure)? {
        let scope_type: String = row.get("scope_type").map_err(db_failure)?;
        let scope_id: String = row.get("scope_id").map_err(db_failure)?;
        if !is_visible(conn, env.ctx, &scope_from_row(&scope_type, &scope_id)) { continue; }
        let link = MemoryEntityLink {
            id: row.get("id").map_err(db_failure)?,
            entity_id: row.get("entity_id").map_err(db_failure)?,
            memory_kind: row.get("memory_kind").map_err(db_failure)?,
            memory_id: row.get("memory_id").map_err(db_failure)?,
            memory_version_id: row.get("memory_version_id").map_err(db_failure)?,
            mention_text: row.get("mention_text").map_err(db_failure)?,
            evidence_id: row.get("evidence_id").map_err(db_failure)?,
            created_at: row.get("created_at").map_err(db_failure)?,
        };
        if let Some(memory_id) = &filter.memory_id { if &link.memory_id != memory_id { continue; } }
        if let Some(entity_id) = &filter.entity_id { if &link.entity_id != entity_id { continue; } }
        if let Some(kind) = &filter.memory_kind { if &link.memory_kind != kind { continue; } }
        out.push(link);
        if out.len() >= limit { break; }
    }
    Ok(out)
}

// Re-exported to siblings (conflict adjudication does not need entities yet but the resolver is the
// single place that follows merge chains).
#[allow(dead_code)]
pub(crate) fn resolve_entity_id(conn: &Connection, scope: &dsh_copilot_contracts::core::ScopeRef, name: &str) -> Result<Option<String>, DomainErrorInfo> {
    match find_entity_row(conn, scope, name)? {
        Some(entity) => Ok(Some(follow_merge(conn, &entity)?.id)),
        None => Ok(None),
    }
}
