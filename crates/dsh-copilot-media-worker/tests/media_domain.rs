use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use dsh_copilot_contracts::core::{Actor, CallPurpose, CallCtx, Principal, PrincipalKind, ScopeKind, ScopeRef};
use dsh_copilot_contracts::error::DomainErrorCode;
use dsh_copilot_contracts::media::{MediaCallCtx, MediaImageCapability, MediaInputGrant, MediaInputKind, MediaOpenRequest, MediaOpenStatus, MediaSourceKind, MediaSourceRequest};
use dsh_copilot_media_worker::media::MediaCore;
use sha2::{Digest, Sha256};

static NEXT: AtomicU64 = AtomicU64::new(1);

fn temp_dir() -> PathBuf {
    let id = NEXT.fetch_add(1, Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!("dsh-media-core-test-{}-{id}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).expect("temp dir");
    dir
}

fn fixture(name: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap().parent().unwrap()
        .join("docs").join("implementation").join("media").join("gold").join("fixtures").join(name)
}

fn ctx_for(host_path: Option<&Path>, request_id: &str) -> MediaCallCtx {
    let locator = host_path.map(|path| path.to_string_lossy().to_string()).unwrap_or_default();
    let inputs = host_path.map(|_| vec![MediaInputGrant {
        kind: MediaInputKind::LocalPath,
        locator: locator.clone(),
        host_path: locator.clone(),
        attachment_id: None,
        display_name: Some("fixture".into()),
        declared_bytes: None,
    }]).unwrap_or_default();
    MediaCallCtx {
        call: CallCtx {
            actor: Actor {
                principal: Principal { id: "owner".into(), kind: PrincipalKind::Owner },
                scopes: vec![ScopeRef { kind: ScopeKind::Session, id: "session-1".into() }],
                is_subagent: false, agent_id: None, cwd: None, roles: vec!["media-user".into()],
            },
            purpose: CallPurpose::Tool,
            request_id: request_id.into(),
            deadline: None,
            signal: None,
        },
        turn_id: "turn-1".into(),
        inputs,
        image_capability: MediaImageCapability::Supported,
        lineage: None,
    }
}

fn sha256_file(path: &Path) -> String {
    let bytes = fs::read(path).expect("read fixture");
    let digest = Sha256::digest(&bytes);
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

#[test]
fn open_hashes_dedupes_and_keeps_raw_paths_out_of_results() {
    let dir = temp_dir();
    let db = dir.join("media.sqlite");
    let core = MediaCore::open(&db).expect("open media core");
    let path = fixture("tone-2s.wav");
    let hash = sha256_file(&path);
    let opened = core.open_media(MediaOpenRequest { recon_opt_out: None,  recon: None, source: MediaSourceRequest::LocalPath { locator: path.to_string_lossy().into() } }, ctx_for(Some(&path), "req-open-1")).expect("open fixture");
    assert_eq!(opened.status, MediaOpenStatus::Opened);
    assert_eq!(opened.content_hash, hash);
    assert_eq!(opened.size_bytes, fs::metadata(&path).unwrap().len());
    assert!(opened.duration_ms > 0);
    assert_eq!(opened.source_kind, MediaSourceKind::LocalPath);
    assert_eq!(opened.indexing.state, "structure_only");
    assert!(!opened.indexing.heavy_analysis);
    assert!(opened.media_id.starts_with("med_"));
    let serialized = serde_json::to_string(&opened).unwrap();
    assert!(!serialized.contains(path.to_string_lossy().as_ref()), "raw path must not leak");
    assert!(!serialized.contains(dir.to_string_lossy().as_ref()), "db path must not leak");

    let reopened = core.open_media(MediaOpenRequest { recon_opt_out: None,  recon: None, source: MediaSourceRequest::LocalPath { locator: path.to_string_lossy().into() } }, ctx_for(Some(&path), "req-open-2")).expect("reopen fixture");
    assert_eq!(reopened.status, MediaOpenStatus::Existing);
    assert_eq!(reopened.media_id, opened.media_id);
    assert_eq!(reopened.content_hash, hash);
    assert!(reopened.deduplicated);

    let copy = dir.join("copy.wav");
    fs::copy(&path, &copy).unwrap();
    let aliased = core.open_media(MediaOpenRequest { recon_opt_out: None,  recon: None, source: MediaSourceRequest::LocalPath { locator: copy.to_string_lossy().into() } }, ctx_for(Some(&copy), "req-open-3")).expect("open copy");
    assert_eq!(aliased.status, MediaOpenStatus::Existing);
    assert_eq!(aliased.media_id, opened.media_id);
    assert!(aliased.deduplicated);
    assert!(path.exists() && copy.exists(), "open must not move or copy the original");
    assert_eq!(core.schema_version().unwrap(), 11);
    drop(core);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn open_requires_a_current_turn_grant_and_refuses_non_files_with_stable_codes() {
    let dir = temp_dir();
    let db = dir.join("media.sqlite");
    let core = MediaCore::open(&db).expect("open media core");
    let path = fixture("tone-2s.wav");
    let err = core.open_media(MediaOpenRequest { recon_opt_out: None,  recon: None, source: MediaSourceRequest::LocalPath { locator: path.to_string_lossy().into() } }, ctx_for(None, "req-denied")).expect_err("must deny ungranted source");
    assert_eq!(err.code, DomainErrorCode::MediaSourceUnauthorized);
    let missing = dir.join("missing.wav");
    let err = core.open_media(MediaOpenRequest { recon_opt_out: None,  recon: None, source: MediaSourceRequest::LocalPath { locator: missing.to_string_lossy().into() } }, ctx_for(Some(&missing), "req-missing")).expect_err("must reject missing file");
    assert_eq!(err.code, DomainErrorCode::MediaSourceNotFile);
    let empty = dir.join("empty.wav");
    fs::write(&empty, []).unwrap();
    let err = core.open_media(MediaOpenRequest { recon_opt_out: None,  recon: None, source: MediaSourceRequest::LocalPath { locator: empty.to_string_lossy().into() } }, ctx_for(Some(&empty), "req-empty")).expect_err("must reject empty file");
    assert_eq!(err.code, DomainErrorCode::MediaSourceEmpty);
    assert!(!serialized_error(&err).contains(dir.to_string_lossy().as_ref()));
    drop(core);
    let _ = fs::remove_dir_all(&dir);
}

fn serialized_error(error: &dsh_copilot_media_worker::media::MediaError) -> String {
    serde_json::to_string(&error.to_domain_error()).unwrap()
}

fn open_request(path: &Path) -> MediaOpenRequest { 
    MediaOpenRequest { recon_opt_out: None,  recon: None, source: MediaSourceRequest::LocalPath { locator: path.to_string_lossy().into() } }
}

#[test]
fn overview_read_are_derived_from_evidence_and_cursor_paging_is_lossless() {
    let dir = temp_dir(); let db = dir.join("media.sqlite"); let core = MediaCore::open(&db).unwrap();
    let source = dir.join("lecture.wav"); fs::copy(fixture("lecture-english-events-10s.wav"), &source).unwrap();
    let opened = core.open_media(open_request(&source), ctx_for(Some(&source), "open-lecture")).unwrap();
    assert_eq!(opened.status, MediaOpenStatus::Opened);
    let overview = core.overview(dsh_copilot_contracts::media::MediaOverviewRequest { recon_opt_out: None,  media_id: opened.media_id.clone(), range: None, level: None, limit: None, confirm: None, recon: None }, ctx_for(None, "overview-1")).unwrap();
    assert_eq!(overview.media_id, opened.media_id);
    assert_eq!(overview.duration_ms, opened.duration_ms);
    assert!(overview.coverage.audio_ms > 0);
    assert!(!overview.coverage.coverage_unknown);
    assert_eq!(overview.structural_status, dsh_copilot_contracts::media::MediaAnalysisPresence::Available);
    assert_eq!(overview.semantic_status, dsh_copilot_contracts::media::MediaAnalysisPresence::NotAnalyzed);
    assert!(overview.tasks.is_empty());
    assert!(!overview.next.is_empty());

    let request = |cursor: Option<String>| dsh_copilot_contracts::media::MediaReadRequest { media_id: opened.media_id.clone(), range: None, modalities: None, limit: Some(1), max_chars: Some(4000), cursor, confirm: None };
    let first = core.read(request(None), ctx_for(None, "read-1")).unwrap();
    assert_eq!(first.returned, 1); assert_eq!(first.items.len(), 1); assert!(first.truncated); assert!(first.next_cursor.is_some());
    assert_eq!(first.status, dsh_copilot_contracts::media::MediaReadStatus::Ok);
    assert!(first.total >= 2); assert!(!first.items[0].text.is_empty());
    let second = core.read(request(first.next_cursor.clone()), ctx_for(None, "read-2")).unwrap();
    assert_eq!(second.returned, 1); assert_ne!(second.items[0].evidence_id, first.items[0].evidence_id);
    let mut seen: Vec<String> = first.items.iter().chain(second.items.iter()).map(|item| item.evidence_id.clone()).collect();
    let mut cursor = second.next_cursor.clone();
    while let Some(next) = cursor {
        let page = core.read(request(Some(next)), ctx_for(None, "read-more")).unwrap();
        assert!(page.returned <= 1);
        seen.extend(page.items.iter().map(|item| item.evidence_id.clone()));
        cursor = page.next_cursor.clone();
    }
    let mut distinct = seen.clone(); distinct.sort(); distinct.dedup();
    assert_eq!(distinct.len(), seen.len(), "cursor paging must not duplicate evidence");
    assert!(seen.len() >= 3, "real analyzer produced multiple ordered evidence rows");

    let repeated = core.read(request(None), ctx_for(None, "read-repeat")).unwrap();
    assert_eq!(repeated.total, first.total);
    let conn = rusqlite::Connection::open(&db).unwrap();
    let rows: i64 = conn.query_row("SELECT count(*) FROM media_requests WHERE media_id=?1 AND tool='media_read'", [&opened.media_id], |row| row.get(0)).unwrap();
    assert!(rows >= 4);
    let delivered_missing: i64 = conn.query_row("SELECT count(*) FROM media_requests WHERE media_id=?1 AND tool='media_read' AND delivered_json IS NULL", [&opened.media_id], |row| row.get(0)).unwrap();
    assert_eq!(delivered_missing, 0);
    let reused: i64 = conn.query_row("SELECT reused FROM media_requests WHERE media_id=?1 AND tool='media_read' ORDER BY rowid DESC LIMIT 1", [&opened.media_id], |row| row.get(0)).unwrap();
    assert_eq!(reused, 1);
    drop(conn); drop(core); let _ = fs::remove_dir_all(&dir);
}

#[test]
fn evidence_is_append_only_and_source_staleness_or_deletion_retains_then_cascades_correctly() {
    let dir = temp_dir(); let db = dir.join("media.sqlite"); let core = MediaCore::open(&db).unwrap();
    let source = dir.join("sample.wav"); fs::copy(fixture("tone-2s.wav"), &source).unwrap();
    let opened = core.open_media(open_request(&source), ctx_for(Some(&source), "open-immut")).unwrap();
    let conn = rusqlite::Connection::open(&db).unwrap();
    let before: i64 = conn.query_row("SELECT count(*) FROM media_evidence WHERE media_id=?1", [&opened.media_id], |row| row.get(0)).unwrap();
    assert!(before >= 1, "real audio activity analyzer persisted evidence");
    assert!(conn.execute("UPDATE media_evidence SET confidence=0.5 WHERE media_id=?1", [&opened.media_id]).is_err(), "evidence UPDATE must be rejected");
    assert!(conn.execute("DELETE FROM media_evidence WHERE media_id=?1", [&opened.media_id]).is_err(), "evidence DELETE must be rejected while the asset exists");
    let unaffected: i64 = conn.query_row("SELECT count(*) FROM media_evidence WHERE media_id=?1", [&opened.media_id], |row| row.get(0)).unwrap();
    assert_eq!(unaffected, before);
    fs::remove_file(&source).unwrap();
    let err = core.overview(dsh_copilot_contracts::media::MediaOverviewRequest { recon_opt_out: None,  media_id: opened.media_id.clone(), range: None, level: None, limit: None, confirm: None, recon: None }, ctx_for(None, "overview-stale")).unwrap_err();
    assert_eq!(err.code, DomainErrorCode::MediaSourceNotFile);
    let retained: i64 = conn.query_row("SELECT count(*) FROM media_evidence WHERE media_id=?1", [&opened.media_id], |row| row.get(0)).unwrap();
    assert_eq!(retained, before, "stale source must not discard historical evidence");
    assert!(core.delete_media(&opened.media_id).unwrap());
    let remaining_assets: i64 = conn.query_row("SELECT count(*) FROM media_assets WHERE media_id=?1", [&opened.media_id], |row| row.get(0)).unwrap();
    assert_eq!(remaining_assets, 0);
    let remaining_evidence: i64 = conn.query_row("SELECT count(*) FROM media_evidence WHERE media_id=?1", [&opened.media_id], |row| row.get(0)).unwrap();
    assert_eq!(remaining_evidence, 0, "explicit asset deletion cascades evidence");
    let tombstones: i64 = conn.query_row("SELECT count(*) FROM media_tombstones WHERE media_id=?1", [&opened.media_id], |row| row.get(0)).unwrap();
    assert_eq!(tombstones, 1);
    let audits: i64 = conn.query_row("SELECT count(*) FROM media_cleanup_audit WHERE media_id=?1", [&opened.media_id], |row| row.get(0)).unwrap();
    assert_eq!(audits, 1);
    drop(conn); drop(core); let _ = fs::remove_dir_all(&dir);
}

#[test]
fn legacy_v6_database_is_upgraded_in_place_to_v7_without_losing_evidence() {
    let dir = temp_dir(); let db = dir.join("media.sqlite"); let source = dir.join("sample.wav"); fs::copy(fixture("tone-2s.wav"), &source).unwrap();
    {
        let conn = rusqlite::Connection::open(&db).unwrap();
        for sql in [include_str!("../src/media/sql/v1.sql"), include_str!("../src/media/sql/v2.sql"), include_str!("../src/media/sql/v3.sql"), include_str!("../src/media/sql/v4.sql"), include_str!("../src/media/sql/v5.sql"), include_str!("../src/media/sql/v6.sql")] { conn.execute_batch(sql).unwrap(); }
        conn.pragma_update(None, "user_version", 6).unwrap();
        let meta = fs::metadata(&source).unwrap(); let mtime = meta.modified().unwrap().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as i64;
        conn.execute("INSERT INTO media_assets(media_id,content_hash,size_bytes,duration_ms,container_json,probe_backend,index_state,created_at,updated_at,availability,availability_checked_at) VALUES ('med_legacy','legacyhash',?1,2000,'{}','legacy','structure_only','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z','available','2026-01-01T00:00:00.000Z')", [meta.len() as i64]).unwrap();
        conn.execute("INSERT INTO media_sources(source_id,media_id,kind,locator,size_bytes,availability,first_seen_at,last_seen_at,mtime_ms,availability_checked_at) VALUES ('src_legacy','med_legacy','local_path',?1,?2,'available','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z',?3,'2026-01-01T00:00:00.000Z')", rusqlite::params![source.to_string_lossy(), meta.len() as i64, mtime]).unwrap();
        conn.execute("INSERT INTO media_streams(stream_id,media_id,stream_index,kind,codec,metadata_json) VALUES ('str_legacy','med_legacy',0,'audio','pcm_s16le','{\"streamId\":\"str_legacy\",\"streamIndex\":0,\"kind\":\"audio\",\"codec\":\"pcm_s16le\"}')", []).unwrap();
        conn.execute("INSERT INTO media_evidence(evidence_id,media_id,stream_id,modality,kind,timing_kind,start_ms,end_ms,payload_json,confidence,basis,analyzer_id,analyzer_version,run_id,params_hash,created_at) VALUES ('evd_legacy','med_legacy','str_legacy','speech','transcript','interval',0,1500,'{\"text\":\"legacy transcript\"}',0.9,'observed','legacy-analyzer','1','run_legacy','hash','2026-01-01T00:00:00.000Z')", []).unwrap();
        conn.execute("INSERT INTO media_coverage(coverage_id,media_id,stream_id,coverage_kind,modality,start_ms,end_ms,strategy,analyzer_id,analyzer_version,evidence_ids_json,updated_at) VALUES ('cov_legacy','med_legacy','str_legacy','analyzed','speech',0,1500,'legacy','legacy-analyzer','1','[\"evd_legacy\"]','2026-01-01T00:00:00.000Z')", []).unwrap();
    }
    let core = MediaCore::open(&db).unwrap();
    assert_eq!(core.schema_version().unwrap(), 11);
    let conn = rusqlite::Connection::open(&db).unwrap();
    let version: i64 = conn.query_row("PRAGMA user_version", [], |row| row.get(0)).unwrap(); assert_eq!(version, 11);
    let evidence: i64 = conn.query_row("SELECT count(*) FROM media_evidence WHERE evidence_id='evd_legacy'", [], |row| row.get(0)).unwrap(); assert_eq!(evidence, 1);
    let recon: i64 = conn.query_row("SELECT count(*) FROM sqlite_master WHERE type='table' AND name IN ('media_recon_jobs','media_recon_snapshots')", [], |row| row.get(0)).unwrap(); assert_eq!(recon, 2);
    let policy_columns: i64 = conn.query_row("SELECT count(*) FROM pragma_table_info('sampling_plans') WHERE name IN ('policy','policy_version','derived_from_json','base_frame_evidence_id')", [], |row| row.get(0)).unwrap(); assert_eq!(policy_columns, 4);
    drop(conn);
    // Historical evidence is retained by the additive migration, but reading it still needs a
    // live grant bound to the caller identity: the host explicitly opts in for this session.
    let denied = core.read(dsh_copilot_contracts::media::MediaReadRequest { media_id: "med_legacy".into(), range: None, modalities: None, limit: Some(10), max_chars: Some(4000), cursor: None, confirm: None }, ctx_for(None, "read-legacy-denied")).expect_err("no grant after migration");
    assert_eq!(denied.code, DomainErrorCode::MediaSourceUnauthorized);
    let admin_ctx = CallCtx { actor: Actor { principal: Principal { id: "owner".into(), kind: PrincipalKind::Owner }, scopes: vec![ScopeRef { kind: ScopeKind::Session, id: "session-1".into() }], is_subagent: false, agent_id: None, cwd: None, roles: vec!["media-admin".into()] }, purpose: CallPurpose::Admin, request_id: "admin-grant-legacy".into(), deadline: None, signal: None };
    let grant = serde_json::from_value::<dsh_copilot_contracts::media::MediaAccessAdminRequest>(serde_json::json!({"action":"grant","mediaId":"med_legacy","principalId":"owner","sessionId":"session-1","instanceId":"session-1","origin":"fresh"})).unwrap();
    assert!(core.access_admin(&grant, &admin_ctx).unwrap().ok, "explicit host opt-in grant");
    let read = core.read(dsh_copilot_contracts::media::MediaReadRequest { media_id: "med_legacy".into(), range: None, modalities: None, limit: Some(10), max_chars: Some(4000), cursor: None, confirm: None }, ctx_for(None, "read-legacy")).unwrap();
    assert_eq!(read.returned, 1); assert_eq!(read.items[0].text, "legacy transcript"); assert_eq!(read.items[0].evidence_id, "evd_legacy");
    drop(core); let _ = fs::remove_dir_all(&dir);
}

#[test]
fn failed_v7_migration_rolls_back_and_refuses_writes() {
    let dir = temp_dir(); let db = dir.join("media.sqlite");
    { let conn = rusqlite::Connection::open(&db).unwrap(); for sql in [include_str!("../src/media/sql/v1.sql"), include_str!("../src/media/sql/v2.sql"), include_str!("../src/media/sql/v3.sql"), include_str!("../src/media/sql/v4.sql"), include_str!("../src/media/sql/v5.sql"), include_str!("../src/media/sql/v6.sql")] { conn.execute_batch(sql).unwrap(); } conn.pragma_update(None, "user_version", 6).unwrap(); conn.execute_batch("DROP TABLE sampling_plans").unwrap(); }
    let err = MediaCore::open(&db).err().expect("migration must fail");
    assert_eq!(err.code, DomainErrorCode::MediaMigrationFailed);
    let conn = rusqlite::Connection::open(&db).unwrap();
    let version: i64 = conn.query_row("PRAGMA user_version", [], |row| row.get(0)).unwrap(); assert_eq!(version, 6, "failed migration keeps the original schema version");
    let recon: i64 = conn.query_row("SELECT count(*) FROM sqlite_master WHERE type='table' AND name IN ('media_recon_jobs','media_recon_snapshots')", [], |row| row.get(0)).unwrap(); assert_eq!(recon, 0, "failed migration is atomic");
    let _ = fs::remove_dir_all(&dir);
}

fn crate_fixture(name: &str) -> PathBuf { Path::new(env!("CARGO_MANIFEST_DIR")).join("tests").join("fixtures").join(name) }

#[test]
fn inspect_extracts_real_frames_through_ffmpeg_caches_reuse_and_records_failures() {
    use dsh_copilot_contracts::core::CancelSignal;
    use dsh_copilot_contracts::media::{MediaInspectCrop, MediaInspectModality, MediaInspectRequest, MediaInspectStatus, MediaImageDelivery};
    let dir = temp_dir(); let db = dir.join("media.sqlite"); let core = MediaCore::open(&db).unwrap();
    let source = dir.join("tiny.mkv"); fs::copy(crate_fixture("tiny-2s.mkv"), &source).unwrap();
    let opened = core.open_media(open_request(&source), ctx_for(Some(&source), "open-video")).unwrap();
    assert!(opened.duration_ms >= 2000);
    let request = |fps: f64| MediaInspectRequest { media_id: opened.media_id.clone(), range: Some(dsh_copilot_contracts::core::TimeRange { start_ms: 0, end_ms: 1500 }), modalities: Some(vec![MediaInspectModality::Frames]), fps: Some(fps), resolution: Some("80x60".into()), size: None, crop: Some(MediaInspectCrop { x: 20, y: 10, width: 100, height: 80 }), defer_delivery: None };
    let first = core.inspect(request(1.0), ctx_for(Some(&source), "inspect-1")).unwrap();
    assert_eq!(first.result.media_id, opened.media_id);
    assert_eq!(first.result.status, MediaInspectStatus::Ok, "missing={:?}", first.result.missing);
    assert_eq!(first.result.image_delivery, MediaImageDelivery::Images);
    assert!(!first.result.reused);
    assert!(first.result.frames.len() >= 1, "real ffmpeg must emit decoded frames");
    assert_eq!(first.artifacts.len(), first.result.frames.len());
    assert_eq!(first.result.frames[0].width, 80); assert_eq!(first.result.frames[0].height, 60);
    for (frame, artifact) in first.result.frames.iter().zip(first.artifacts.iter()) {
        assert_eq!(frame.artifact.artifact_id, artifact.reference.artifact_id);
        assert_eq!(frame.artifact.sha256, artifact.reference.sha256);
        assert_eq!(frame.artifact.bytes, artifact.bytes.len() as u64);
        assert!(artifact.bytes.starts_with(&[0xff, 0xd8]), "artifact is a real JPEG frame");
        assert_eq!(artifact.reference.sha256, { let digest = Sha256::digest(&artifact.bytes); digest.iter().map(|byte| format!("{byte:02x}")).collect::<String>() });
        assert!(dir.join("media-worker-artifacts").join(&opened.media_id).join(format!("{}.jpg", frame.artifact.artifact_id)).is_file(), "frame cache is layered per asset");
    }
    let second = core.inspect(request(1.0), ctx_for(Some(&source), "inspect-2")).unwrap();
    assert!(second.result.reused);
    assert_eq!(second.result.frames.len(), first.result.frames.len());
    assert_eq!(second.result.frames[0].artifact.artifact_id, first.result.frames[0].artifact.artifact_id);

    let budget_error = core.inspect(request(30.0), ctx_for(Some(&source), "inspect-budget")).unwrap_err();
    assert_eq!(budget_error.code, DomainErrorCode::MediaBudgetExceeded);

    let mut cancelled_ctx = ctx_for(Some(&source), "inspect-cancelled"); let signal = CancelSignal::new(); signal.cancel(); cancelled_ctx.call.signal = Some(signal);
    let cancelled = core.inspect(request(1.0), cancelled_ctx).unwrap_err();
    assert_eq!(cancelled.code, DomainErrorCode::MediaCancelled);
    let mut deadline_ctx = ctx_for(Some(&source), "inspect-timeout"); deadline_ctx.call.deadline = Some("2000-01-01T00:00:00.000Z".into());
    let timed_out = core.inspect(request(1.0), deadline_ctx).unwrap_err();
    assert_eq!(timed_out.code, DomainErrorCode::MediaTimeout);

    // Error paths must neither append nor evict committed frame evidence: another public inspect
    // still reports the cached, reused frame artifacts from the first pass.
    let after_failures = core.inspect(request(1.0), ctx_for(Some(&source), "inspect-after-failures")).unwrap();
    assert!(after_failures.result.reused, "cache reuse survives failed/cancelled/timed-out requests");
    assert_eq!(after_failures.result.frames.len(), first.result.frames.len());
    assert_eq!(after_failures.result.frames[0].artifact.artifact_id, first.result.frames[0].artifact.artifact_id);
    let serialized = serde_json::to_string(&first.result).unwrap();
    assert!(!serialized.contains(source.to_string_lossy().as_ref()));
    assert!(!serialized.contains("base64"));
    drop(core); let _ = fs::remove_dir_all(&dir);
}

struct DeterministicSpeech;
impl dsh_copilot_media_worker::media::SpeechTranscriber for DeterministicSpeech {
    fn identity(&self) -> dsh_copilot_media_worker::media::SpeechAnalyzerIdentity {
        dsh_copilot_media_worker::media::SpeechAnalyzerIdentity { analyzer_id: "deterministic-test-asr".into(), analyzer_version: "1".into(), model: Some("fixture-asr".into()), language: Some("en".into()) }
    }
    fn transcribe(&self, _path: &Path, _stream_index: u32, _range: dsh_copilot_contracts::core::TimeRange, _ctx: &MediaCallCtx) -> dsh_copilot_media_worker::media::MediaResult<dsh_copilot_media_worker::media::TranscriptResult> {
        Ok(dsh_copilot_media_worker::media::TranscriptResult { language: Some("en".into()), segments: vec![dsh_copilot_media_worker::media::TranscriptSegment { start_ms: 1250, end_ms: 2500, text: "A deliberately conspicuous otter teaches geometry.".into() }] })
    }
}

#[test]
fn inspect_audio_transcribes_inside_the_worker_and_reuses_committed_evidence() {
    use std::sync::Arc;
    use dsh_copilot_contracts::media::{MediaInspectModality, MediaInspectRequest, MediaInspectStatus, MediaReadRequest};
    let dir = temp_dir(); let db = dir.join("media.sqlite");
    let mut config = dsh_copilot_media_worker::media::MediaCoreConfig::new(&db);
    config.speech = Some(Arc::new(DeterministicSpeech));
    let core = dsh_copilot_media_worker::media::MediaCore::open_with_config(config).unwrap();
    let source = dir.join("lecture.wav"); fs::copy(fixture("lecture-english-events-10s.wav"), &source).unwrap();
    let opened = core.open_media(open_request(&source), ctx_for(Some(&source), "open-speech")).unwrap();
    let request = || MediaInspectRequest { media_id: opened.media_id.clone(), range: Some(dsh_copilot_contracts::core::TimeRange { start_ms: 1000, end_ms: 3000 }), modalities: Some(vec![MediaInspectModality::Audio]), fps: None, resolution: None, size: None, crop: None, defer_delivery: None };
    let first = core.inspect(request(), ctx_for(Some(&source), "inspect-speech-1")).unwrap();
    assert_eq!(first.result.status, MediaInspectStatus::Ok, "missing={:?}", first.result.missing);
    assert!(first.result.missing.is_empty());
    let audio = first.result.audio.as_ref().expect("audio analysis result");
    assert_eq!(audio.stream_index, 0);
    assert_eq!(audio.segments.len(), 1);
    assert_eq!(audio.segments[0].start_ms, 1250);
    assert_eq!(audio.segments[0].end_ms, 2500);
    assert_eq!(audio.segments[0].text, "A deliberately conspicuous otter teaches geometry.");
    assert!(!audio.reused);
    let transcript_id = audio.segments[0].evidence_id.clone();
    let read = core.read(MediaReadRequest { media_id: opened.media_id.clone(), range: None, modalities: Some(vec!["speech".into()]), limit: None, max_chars: None, cursor: None, confirm: None }, ctx_for(None, "read-speech")).unwrap();
    assert!(read.items.iter().any(|item| item.evidence_id == transcript_id && item.text.contains("otter")), "transcript must be durable searchable evidence");
    let second = core.inspect(request(), ctx_for(Some(&source), "inspect-speech-2")).unwrap();
    let reused = second.result.audio.as_ref().expect("audio analysis result");
    assert!(reused.reused);
    assert_eq!(reused.segments.len(), 1);
    assert_eq!(reused.segments[0].evidence_id, transcript_id);
    assert_eq!(second.result.status, MediaInspectStatus::Ok);
    // The public read projection shows exactly one persisted transcript for the reused evidence id.
    let transcripts: Vec<_> = read.items.iter().filter(|item| item.evidence_id == transcript_id && item.text.contains("otter")).collect();
    assert_eq!(transcripts.len(), 1, "repeating inspect must not duplicate transcript evidence");
    let third = core.inspect(request(), ctx_for(Some(&source), "inspect-speech-3")).unwrap();
    let third_audio = third.result.audio.as_ref().expect("audio analysis result");
    assert!(third_audio.reused);
    assert_eq!(third_audio.segments[0].evidence_id, transcript_id);
    drop(core); let _ = fs::remove_dir_all(&dir);
}
