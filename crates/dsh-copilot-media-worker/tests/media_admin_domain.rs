//! Worker-owned media administration domain contracts: music identities, delivery finalization, analysis tasks and consistency repair.
//! These are Rust domain seams; the real-worker RPC and TS adapter paths are covered separately.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::Duration;

use dsh_copilot_contracts::core::{Actor, CallCtx, CallPurpose, Principal, PrincipalKind, ScopeKind, ScopeRef, TimeRange};
use dsh_copilot_contracts::error::DomainErrorCode;
use dsh_copilot_contracts::media::{
    MediaAnalysisAdminAction as AnalysisAction, MediaAnalysisAdminRequest as AnalysisRequest,
    MediaAnalysisTarget as AnalysisTarget, MediaCallCtx, MediaImageCapability, MediaInputGrant, MediaInputKind,
    MediaInspectModality, MediaInspectRequest, MediaInspectStatus, MediaMusicAdminAction as MusicAction,
    MediaMusicAdminRequest, MediaOpenRequest, MediaOverviewRequest, MediaReadRequest, MediaSourceRequest,
};
use dsh_copilot_media_worker::media::{
    AppendEvidence, EvidenceTiming, HostInferCall, HostInferPort, MediaCore, MediaCoreConfig, MediaError, MediaResult,
    SpeechAnalyzerIdentity, SpeechTranscriber, TranscriptResult, TranscriptSegment,
};
use dsh_copilot_contracts::ports::HostInferOperation;
use serde_json::{json, Value};

fn index_admin_ctx() -> CallCtx {
    CallCtx {
        actor: Actor {
            principal: Principal { id: "test-owner".into(), kind: PrincipalKind::Owner },
            scopes: Vec::new(), is_subagent: false, agent_id: None, cwd: None, roles: Vec::new(),
        },
        purpose: CallPurpose::Admin,
        request_id: "test-index-admin".into(),
        deadline: None,
        signal: None,
    }
}


static NEXT: AtomicU64 = AtomicU64::new(1);

fn temp_dir() -> PathBuf {
    let dir = std::env::temp_dir().join(format!("dsh-media-admin-domain-test-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed)));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    dir
}

fn fixture(name: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("tests").join("fixtures").join(name)
}

fn ctx_for(host_path: &Path, request_id: &str) -> MediaCallCtx {
    let locator = host_path.to_string_lossy().to_string();
    MediaCallCtx {
        call: CallCtx {
            actor: Actor { principal: Principal { id: "owner".into(), kind: PrincipalKind::Owner }, scopes: vec![ScopeRef { kind: ScopeKind::Session, id: "session-1".into() }], is_subagent: false, agent_id: None, cwd: None, roles: vec!["media-admin".into()] },
            purpose: CallPurpose::Admin, request_id: request_id.into(), deadline: None, signal: None,
        },
        turn_id: "turn-1".into(),
        inputs: vec![MediaInputGrant { kind: MediaInputKind::LocalPath, locator: locator.clone(), host_path: locator, attachment_id: None, display_name: None, declared_bytes: None }],
        image_capability: MediaImageCapability::Supported,
        lineage: None,
    }
}

fn music(action: MusicAction, payload: Value) -> MediaMusicAdminRequest {
    MediaMusicAdminRequest { action, payload: Some(payload) }
}

struct Opened { dir: PathBuf, db: PathBuf, core: MediaCore, media_id: String, stream_id: String }

fn open_fixture() -> Opened { open_fixture_with(None) }

fn open_fixture_with_host_infer(port: Arc<dyn HostInferPort>) -> Opened { open_fixture_with(Some(port)) }

fn open_fixture_with(host_infer: Option<Arc<dyn HostInferPort>>) -> Opened {
    let dir = temp_dir();
    let db = dir.join("media.sqlite");
    let source = dir.join("tiny.mkv");
    fs::copy(fixture("tiny-2s.mkv"), &source).unwrap();
    let mut config = MediaCoreConfig::new(&db);
    config.host_infer = host_infer;
    let core = MediaCore::open_with_config(config).expect("open media core");
    let opened = core.open_media(MediaOpenRequest { recon_opt_out: None,  recon: None, source: MediaSourceRequest::LocalPath { locator: source.to_string_lossy().into() } }, ctx_for(&source, "music-open")).expect("open media");
    let conn = rusqlite::Connection::open(&db).unwrap();
    let stream_id: String = conn.query_row("SELECT stream_id FROM media_streams WHERE media_id=?1 AND kind='audio' ORDER BY stream_index LIMIT 1", [&opened.media_id], |row| row.get(0)).unwrap();
    Opened { dir, db, core, media_id: opened.media_id, stream_id }
}

fn append_label(opened: &Opened, modality: &str, kind: &str, start_ms: u64, end_ms: u64, label: &str, basis: &str) -> String {
    opened.core.append_evidence(AppendEvidence {
        media_id: opened.media_id.clone(), stream_id: opened.stream_id.clone(), modality: modality.into(), kind: kind.into(),
        timing: EvidenceTiming::Interval { start_ms, end_ms }, text: None,
        payload: json!({ "rawLabel": label, "label": label, "taxonomy": "test-taxonomy" }),
        confidence: 0.8, basis: basis.into(), analyzer_id: "fake-tag".into(), analyzer_version: "1".into(), analyzer_model: None,
        run_id: "run-tag".into(), params_hash: "1".repeat(64),
    }).expect("append label evidence")
}

#[test]
fn music_domain_registers_works_recordings_links_and_exports_fragment_observations() {
    let opened = open_fixture();
    let first = append_label(&opened, "audio_event", "sound_label", 0, 1000, "Speech", "observed");
    let second = append_label(&opened, "music", "music_label", 500, 1500, "Music", "inferred");

    let work = opened.core.music_admin(&music(MusicAction::RegisterWork, json!({ "title": "User declared work", "creators": ["Trusted Creator"], "source": { "kind": "user_declared", "reference": "user:turn-1" } }))).expect("register work").record.expect("work record");
    assert!(work["musicWorkId"].as_str().unwrap().starts_with("mwk_"));
    assert_eq!(work["schemaVersion"], 1);
    assert_eq!(work["kind"], "music_work");
    assert_eq!(work["source"], json!({"kind": "user_declared", "externalId": null, "reference": "user:turn-1", "note": null}));
    assert_eq!(work["creators"], json!(["Trusted Creator"]));
    for forbidden in ["labels", "genres", "moods", "attributes", "soundLabels", "musicLabels", "observations"] {
        assert!(work.get(forbidden).is_none(), "work must not carry automatic attributes: {forbidden}");
    }

    let work_id = work["musicWorkId"].as_str().unwrap().to_string();
    let recording = opened.core.music_admin(&music(MusicAction::RegisterRecording, json!({ "musicWorkId": work_id, "title": "Studio recording", "performers": ["Some Performer"], "source": { "kind": "trusted_catalog", "externalId": "cat:123" } }))).expect("register recording").record.expect("recording record");
    assert!(recording["recordingId"].as_str().unwrap().starts_with("rec_"));
    assert_eq!(recording["kind"], "recording");
    assert_eq!(recording["musicWorkId"], work_id);
    let live = opened.core.music_admin(&music(MusicAction::RegisterRecording, json!({ "musicWorkId": work_id, "title": "Live recording", "source": { "kind": "user_declared" } }))).expect("register second recording").record.expect("live record");
    assert_ne!(live["recordingId"], recording["recordingId"], "concrete recordings of one work have distinct ids");

    let recording_id = recording["recordingId"].as_str().unwrap().to_string();
    let link = opened.core.music_admin(&music(MusicAction::LinkRecording, json!({ "recordingId": recording_id, "mediaId": opened.media_id, "streamId": opened.stream_id, "startMs": 0, "endMs": 1500, "source": { "kind": "user_declared", "note": "segment identified by user" } }))).expect("link recording").record.expect("link record");
    assert!(link["linkId"].as_str().unwrap().starts_with("rln_"));
    assert_eq!(link["kind"], "recording_media_link");
    assert_eq!(link["interval"], json!({"startMs": 0, "endMs": 1500}));
    assert_eq!(link["streamId"], opened.stream_id);

    let exported = opened.core.music_admin(&music(MusicAction::ExportDomain, json!({ "mediaId": opened.media_id }))).expect("export music domain").export.expect("export");
    assert_eq!(exported["schemaVersion"], 1);
    assert_eq!(exported["works"].as_array().unwrap().len(), 1);
    assert_eq!(exported["recordings"].as_array().unwrap().len(), 1);
    assert_eq!(exported["assets"].as_array().unwrap().len(), 1);
    assert_eq!(exported["assets"][0]["mediaId"], opened.media_id);
    assert_eq!(exported["assets"][0]["recordingIds"], json!([recording_id]));
    assert_eq!(exported["links"].as_array().unwrap().len(), 1);
    let fragments = exported["fragments"].as_array().unwrap();
    assert_eq!(fragments.len(), 2, "each distinct interval is one concrete fragment");
    assert!(fragments.iter().all(|fragment| fragment["recordingId"] == recording_id));
    let observations = exported["labelObservations"].as_array().unwrap();
    assert_eq!(observations.len(), 2);
    let mut observed_ids: Vec<String> = observations.iter().map(|entry| entry["evidenceId"].as_str().unwrap().to_string()).collect();
    observed_ids.sort();
    let mut expected_ids = vec![first.clone(), second.clone()];
    expected_ids.sort();
    assert_eq!(observed_ids, expected_ids);
    let find = |evidence_id: &str| observations.iter().find(|entry| entry["evidenceId"] == evidence_id).expect("label observation");
    let speech = find(&first);
    let music_entry = find(&second);
    for observation in observations {
        assert_eq!(observation["kind"], "label_observation");
        assert_eq!(observation["recordingId"], recording_id);
        assert!(observation["fragmentId"].as_str().unwrap().starts_with("frag_"));
        assert_eq!(observation["windowLevelOnly"], true);
        assert_eq!(observation["calibratedProbability"], false);
        assert_eq!(observation["taxonomy"], "test-taxonomy");
    }
    assert_eq!(speech["modality"], "audio_event");
    assert_eq!(speech["kindOfLabel"], "sound_label");
    assert_eq!(speech["basis"], "observed");
    assert_eq!(music_entry["modality"], "music");
    assert_eq!(music_entry["kindOfLabel"], "music_label");
    assert_eq!(music_entry["basis"], "inferred");
    assert_eq!(music_entry["label"], "Music");
    assert_eq!(speech["analyzer"]["id"], "fake-tag");
    // Work metadata never absorbs automatic label observations.
    let exported_work = exported["works"][0].to_string();
    assert!(!exported_work.contains("Speech"));
    assert!(!exported_work.contains("Music"));
    assert!(exported["notes"].to_string().contains("memory"));

    let again = opened.core.music_admin(&music(MusicAction::ExportDomain, json!({ "mediaId": opened.media_id }))).expect("export again").export.expect("export");
    for key in ["works", "recordings", "assets", "links", "fragments", "labelObservations"] {
        assert_eq!(again[key], exported[key], "{key} export is deterministic");
    }

    let missing_work = opened.core.music_admin(&music(MusicAction::RegisterRecording, json!({ "musicWorkId": "mwk_missing", "source": { "kind": "user_declared" } }))).expect_err("missing work is rejected");
    assert_eq!(missing_work.code, DomainErrorCode::MediaNotFound);
    let missing_recording = opened.core.music_admin(&music(MusicAction::LinkRecording, json!({ "recordingId": "rec_missing", "mediaId": opened.media_id, "source": { "kind": "user_declared" } }))).expect_err("missing recording is rejected");
    assert_eq!(missing_recording.code, DomainErrorCode::MediaNotFound);
    let missing_media = opened.core.music_admin(&music(MusicAction::ExportDomain, json!({ "mediaId": "med_missing" }))).expect_err("missing media is rejected");
    assert_eq!(missing_media.code, DomainErrorCode::MediaNotFound);
    let automatic = opened.core.music_admin(&music(MusicAction::RegisterWork, json!({ "title": "bad", "source": { "kind": "automatic_observation" } }))).expect_err("automatic labels cannot define identities");
    assert_eq!(automatic.code, DomainErrorCode::MediaInvalidInput);
    let missing_source = opened.core.music_admin(&music(MusicAction::RegisterWork, json!({ "title": "bad" }))).expect_err("source is required");
    assert_eq!(missing_source.code, DomainErrorCode::MediaInvalidInput);
    drop(opened.core);
    let reopened = MediaCore::open(&opened.db).expect("reopen media core");
    let persisted = reopened.music_admin(&music(MusicAction::ExportDomain, json!({ "mediaId": opened.media_id }))).expect("export after reopen").export.expect("export");
    assert_eq!(persisted["works"][0]["musicWorkId"], work_id);
    assert_eq!(persisted["recordings"][0]["recordingId"], recording_id);
    assert_eq!(persisted["assets"][0]["recordingIds"], json!([recording_id]));
    assert_eq!(persisted["fragments"], exported["fragments"]);
    drop(reopened);
    let _ = fs::remove_dir_all(&opened.dir);
}

fn deferred_inspect(ctx: &MediaCallCtx, request_id: &str) -> MediaCallCtx {
    let mut next = ctx.clone();
    next.call.request_id = request_id.to_string();
    next
}

fn inspect_request(media_id: &str, defer_delivery: Option<bool>) -> MediaInspectRequest {
    MediaInspectRequest {
        media_id: media_id.into(),
        range: Some(dsh_copilot_contracts::core::TimeRange { start_ms: 0, end_ms: 1500 }),
        modalities: Some(vec![MediaInspectModality::Frames]),
        fps: Some(1.0), resolution: Some("80x60".into()), size: None, crop: None, defer_delivery,
    }
}

fn request_row(db: &Path, request_id: &str) -> (String, Option<String>, i64, Option<String>) {
    let conn = rusqlite::Connection::open(db).unwrap();
    conn.query_row("SELECT status, delivered_json, coverage_unknown, error_code FROM media_requests WHERE request_id=?1", [request_id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))).unwrap()
}

#[test]
fn inspect_requests_use_the_host_request_id_and_defer_until_the_host_confirms_delivery() {
    use dsh_copilot_contracts::media::{MediaInspectDeliveryAction as DeliveryAction, MediaInspectDeliveryAdminRequest as DeliveryRequest};
    let opened = open_fixture();
    let source = opened.dir.join("tiny.mkv");
    let base_ctx = ctx_for(&source, "inspect-host-1");

    // Non-deferred inspect keeps its historical delivered record, now keyed by the host request id.
    let immediate = opened.core.inspect(inspect_request(&opened.media_id, None), base_ctx.clone()).expect("inspect");
    assert!(immediate.result.frames.len() >= 1);
    let row = request_row(&opened.db, "inspect-host-1");
    assert_eq!(row.0, "delivered");
    assert!(row.1.is_some());
    assert_eq!(row.2, 0);
    assert_eq!(row.3, None);

    // Deferred delivery must not claim frames were delivered before the host attaches them.
    let deferred = opened.core.inspect(inspect_request(&opened.media_id, Some(true)), deferred_inspect(&base_ctx, "inspect-host-2")).expect("deferred inspect");
    assert!(deferred.result.frames.len() >= 1);
    let row = request_row(&opened.db, "inspect-host-2");
    assert_eq!(row.0, "gap");
    assert!(row.1.is_none(), "deferred delivery starts without a delivered payload");
    assert_eq!(row.2, 1, "deferred delivery is coverage unknown until confirmed");
    assert_eq!(row.3, None);

    let confirm = |request_id: &str, delivered: Value| opened.core.inspect_delivery_admin(&DeliveryRequest { action: DeliveryAction::Confirm, request_id: request_id.into(), delivered: Some(delivered), error_code: None });
    let confirmed = confirm("inspect-host-2", json!({ "coverageUnknown": false, "modalities": ["frames"], "frames": [{ "index": 0 }] })).expect("confirm delivery");
    assert!(confirmed.ok);
    assert_eq!(confirmed.request_id, "inspect-host-2");
    let row = request_row(&opened.db, "inspect-host-2");
    assert_eq!(row.0, "delivered");
    assert!(row.1.unwrap().contains("\"frames\""));
    assert_eq!(row.2, 0);
    assert_eq!(row.3, None);

    let partial = confirm("inspect-host-2", json!({ "coverageUnknown": true, "modalities": ["frames"] })).expect("confirm partial");
    assert!(partial.ok);
    assert_eq!(request_row(&opened.db, "inspect-host-2").0, "partial");
    let gap = confirm("inspect-host-2", json!({ "coverageUnknown": true, "modalities": [] })).expect("confirm gap");
    assert!(gap.ok);
    let row = request_row(&opened.db, "inspect-host-2");
    assert_eq!(row.0, "gap");
    assert_eq!(row.2, 1);

    // Rejection keeps the request undelivered and maps the stable error code to the request status.
    for (request_id, error_code, status) in [
        ("inspect-host-2", "MEDIA_CANCELLED", "cancelled"),
        ("inspect-host-2", "MEDIA_TIMEOUT", "timeout"),
        ("inspect-host-2", "MEDIA_BUDGET_EXCEEDED", "budget_exceeded"),
        ("inspect-host-2", "MEDIA_UNAVAILABLE", "failed"),
    ] {
        let rejected = opened.core.inspect_delivery_admin(&DeliveryRequest { action: DeliveryAction::Reject, request_id: request_id.into(), delivered: None, error_code: Some(error_code.into()) }).expect("reject delivery");
        assert!(rejected.ok);
        assert_eq!(rejected.request_id, request_id);
        assert_eq!(rejected.code, Some(serde_json::from_value::<DomainErrorCode>(json!(error_code)).unwrap()));
        let row = request_row(&opened.db, request_id);
        assert_eq!(row.0, status);
        assert!(row.1.is_none(), "a rejected delivery never claims delivered data");
        assert_eq!(row.2, 1);
        assert_eq!(row.3.as_deref(), Some(error_code));
    }

    let missing = opened.core.inspect_delivery_admin(&DeliveryRequest { action: DeliveryAction::Confirm, request_id: "inspect-host-missing".into(), delivered: Some(json!({ "coverageUnknown": false, "modalities": [] })), error_code: None }).expect_err("confirming an unknown request is not silent");
    assert_eq!(missing.code, DomainErrorCode::MediaNotFound);
    let missing_reject = opened.core.inspect_delivery_admin(&DeliveryRequest { action: DeliveryAction::Reject, request_id: "inspect-host-missing".into(), delivered: None, error_code: Some("MEDIA_CANCELLED".into()) }).expect("rejecting an unknown request stays idempotent");
    assert!(missing_reject.ok);
    let invalid = confirm("inspect-host-2", json!({ "modalities": ["frames"] })).expect_err("coverageUnknown must be explicit");
    assert_eq!(invalid.code, DomainErrorCode::MediaInvalidInput);
    let no_payload = opened.core.inspect_delivery_admin(&DeliveryRequest { action: DeliveryAction::Confirm, request_id: "inspect-host-2".into(), delivered: None, error_code: None }).expect_err("delivered is required for confirm");
    assert_eq!(no_payload.code, DomainErrorCode::MediaInvalidInput);
    let bad_id = opened.core.inspect_delivery_admin(&DeliveryRequest { action: DeliveryAction::Confirm, request_id: "".into(), delivered: Some(json!({ "coverageUnknown": false, "modalities": [] })), error_code: None }).expect_err("request id must be bounded");
    assert_eq!(bad_id.code, DomainErrorCode::MediaInvalidInput);
    let conn = rusqlite::Connection::open(&opened.db).unwrap();
    let rows: i64 = conn.query_row("SELECT count(*) FROM media_requests WHERE request_id='inspect-host-2'", [], |row| row.get(0)).unwrap();
    assert_eq!(rows, 1, "delivery updates never duplicate the request row");
    drop(conn);
    drop(opened.core);
    let _ = fs::remove_dir_all(&opened.dir);
}

#[test]
fn index_admin_reports_rebuilds_and_drops_derived_text_indexes_with_honest_embedding_state() {
    use dsh_copilot_contracts::media::{MediaIndexAdminAction as IndexAction, MediaIndexAdminRequest as IndexRequest, MediaIndexKind as IndexKind};
    let opened = open_fixture();
    append_label(&opened, "audio_event", "sound_label", 0, 1000, "Speech", "observed");
    let request = |index: IndexKind, action: IndexAction| IndexRequest { media_id: opened.media_id.clone(), index, action };
    let before = opened.core.index_admin_with_ctx(&request(IndexKind::Search, IndexAction::Status), &index_admin_ctx()).expect("search status");
    assert!(before.ok);
    assert_eq!(before.state, "missing");
    assert!(!before.rebuilt);
    let rebuilt = opened.core.index_admin_with_ctx(&request(IndexKind::Search, IndexAction::Rebuild), &index_admin_ctx()).expect("search rebuild");
    assert!(rebuilt.ok);
    assert_eq!(rebuilt.state, "ready");
    assert!(rebuilt.rebuilt);
    let dropped = opened.core.index_admin_with_ctx(&request(IndexKind::Search, IndexAction::Drop), &index_admin_ctx()).expect("search drop");
    assert!(dropped.ok);
    assert!(dropped.dropped);
    assert_eq!(dropped.state, "missing");
    let again = opened.core.index_admin_with_ctx(&request(IndexKind::Search, IndexAction::Status), &index_admin_ctx()).expect("search status after drop");
    assert_eq!(again.state, "missing");

    let embedding_status = opened.core.index_admin_with_ctx(&request(IndexKind::Embedding, IndexAction::Status), &index_admin_ctx()).expect("embedding status");
    assert!(embedding_status.ok);
    assert_eq!(embedding_status.state, "missing");
    let embedding_rebuild = opened.core.index_admin_with_ctx(&request(IndexKind::Embedding, IndexAction::Rebuild), &index_admin_ctx()).expect("embedding rebuild is an honest refusal without an adapter");
    assert!(!embedding_rebuild.ok, "without a configured embedding adapter rebuild cannot claim success");
    assert!(embedding_rebuild.message.unwrap().contains("host inference port"));
    let embedding_drop = opened.core.index_admin_with_ctx(&request(IndexKind::Embedding, IndexAction::Drop), &index_admin_ctx()).expect("embedding drop");
    assert!(embedding_drop.ok);
    assert!(!embedding_drop.dropped, "nothing existed to drop");
    let mut missing = request(IndexKind::Search, IndexAction::Status);
    missing.media_id = "med_missing".into();
    let error = opened.core.index_admin_with_ctx(&missing, &index_admin_ctx()).expect_err("unknown media is rejected");
    assert_eq!(error.code, DomainErrorCode::MediaNotFound);
    drop(opened.core);
    let _ = fs::remove_dir_all(&opened.dir);
}

fn maintenance_request(action: dsh_copilot_contracts::media::MediaMaintenanceAdminAction) -> dsh_copilot_contracts::media::MediaMaintenanceAdminRequest {
    dsh_copilot_contracts::media::MediaMaintenanceAdminRequest { action, media_id: None, dry_run: None, trigger: None, limit: None }
}

#[test]
fn consistency_check_reports_and_repair_fixes_derived_search_cache_and_orphan_rows_without_touching_evidence() {
    use dsh_copilot_contracts::media::MediaMaintenanceAdminAction as MaintAction;
    let opened = open_fixture();
    append_label(&opened, "audio_event", "sound_label", 0, 1000, "Speech", "observed");
    let evidence_before: i64 = { let conn = rusqlite::Connection::open(&opened.db).unwrap(); conn.query_row("SELECT count(*) FROM media_evidence WHERE media_id=?1", [&opened.media_id], |row| row.get(0)).unwrap() };
    // Drop the derived text index, add an unreferenced frame artifact and an orphan FTS row.
    {
        use dsh_copilot_contracts::media::{MediaIndexAdminAction as IndexAction, MediaIndexAdminRequest as IndexRequest, MediaIndexKind as IndexKind};
        opened.core.index_admin_with_ctx(&IndexRequest { media_id: opened.media_id.clone(), index: IndexKind::Search, action: IndexAction::Drop }, &index_admin_ctx()).expect("drop search index");
    }
    let artifact_dir = opened.db.parent().unwrap().join("media-worker-artifacts");
    fs::create_dir_all(&artifact_dir).unwrap();
    let orphan_file = artifact_dir.join("orphan-frame.jpg");
    fs::write(&orphan_file, b"not-referenced").unwrap();
    {
        let conn = rusqlite::Connection::open(&opened.db).unwrap();
        conn.execute("INSERT INTO media_search_fts(tokens, evidence_id, media_id) VALUES ('ghost token', 'evd_ghost', 'med_ghost')", []).unwrap();
    }
    let broken = opened.core.maintenance(&maintenance_request(MaintAction::ConsistencyCheck)).expect("consistency check");
    let report = broken.report.expect("report");
    assert_eq!(report["healthy"], false);
    assert!(report["integrity"].as_str().unwrap() != "ok" || report["indexes"]["search"]["rebuildRequired"] == 1);
    let issues = report["issues"].as_array().unwrap();
    assert!(issues.iter().any(|issue| issue["code"].as_str().unwrap().starts_with("search_index_")), "issues={issues:?}");
    assert!(issues.iter().any(|issue| issue["code"] == "orphan_cache_file"));
    assert!(issues.iter().any(|issue| issue["code"] == "orphan_search_index_rows"));
    assert_eq!(report["cache"]["orphanFiles"], 1);

    // dryRun reports without mutating anything.
    let mut dry = maintenance_request(MaintAction::ConsistencyRepair); dry.dry_run = Some(true);
    let dry_run = opened.core.maintenance(&dry).expect("dry-run repair");
    assert!(dry_run.report.expect("dry report")["dryRun"] == true);
    assert!(orphan_file.is_file(), "dry run must not remove cache files");

    let repaired = opened.core.maintenance(&maintenance_request(MaintAction::ConsistencyRepair)).expect("consistency repair");
    assert!(repaired.ok);
    let summary = repaired.report.expect("repair report");
    assert_eq!(summary["repaired"], true, "summary={summary}");
    assert_eq!(summary["rebuiltSearchIndexes"], json!([opened.media_id]));
    assert!(summary["removedOrphanCacheFiles"].as_u64().unwrap() >= 1);
    assert!(summary["removedOrphanIndexRows"].as_u64().unwrap() >= 1);
    assert!(!orphan_file.exists());
    assert_eq!(summary["remainingIssues"], json!([]));

    let healthy = opened.core.maintenance(&maintenance_request(MaintAction::ConsistencyCheck)).expect("consistency check after repair");
    assert!(healthy.ok);
    let report = healthy.report.expect("report");
    assert_eq!(report["integrity"], "ok");
    assert_eq!(report["healthy"], true, "report={report}");
    let conn = rusqlite::Connection::open(&opened.db).unwrap();
    let evidence_after: i64 = conn.query_row("SELECT count(*) FROM media_evidence WHERE media_id=?1", [&opened.media_id], |row| row.get(0)).unwrap();
    assert_eq!(evidence_after, evidence_before, "repair never edits authoritative evidence");
    let healed_search = opened.core.index_admin_with_ctx(&{ use dsh_copilot_contracts::media::{MediaIndexAdminAction as IndexAction, MediaIndexAdminRequest as IndexRequest, MediaIndexKind as IndexKind}; IndexRequest { media_id: opened.media_id.clone(), index: IndexKind::Search, action: IndexAction::Status } }, &index_admin_ctx()).expect("search status");
    assert_eq!(healed_search.state, "ready");
    let mut missing = maintenance_request(MaintAction::ConsistencyCheck); missing.media_id = Some("med_missing".into());
    let missing_error = opened.core.maintenance(&missing).expect_err("unknown media is rejected");
    assert_eq!(missing_error.code, DomainErrorCode::MediaNotFound);
    drop(conn);
    drop(opened.core);
    let _ = fs::remove_dir_all(&opened.dir);
}

#[test]
fn analyze_admin_reruns_light_structure_and_manages_light_task_lifecycle() {
    use dsh_copilot_contracts::media::{MediaAnalysisAdminAction as AnalysisAction, MediaAnalysisAdminRequest as AnalysisRequest, MediaAnalysisTarget as AnalysisTarget};
    let opened = open_fixture();
    let source = opened.dir.join("tiny.mkv");
    let call = ctx_for(&source, "analyze-rerun-1").call;
    let evidence_count = || -> i64 { let conn = rusqlite::Connection::open(&opened.db).unwrap(); conn.query_row("SELECT count(*) FROM media_evidence WHERE media_id=?1 AND kind IN ('audio_activity','shot_cut')", [&opened.media_id], |row| row.get(0)).unwrap() };
    let before = evidence_count();
    let rerun = AnalysisRequest { action: AnalysisAction::Rerun, target: AnalysisTarget::Light, media_id: Some(opened.media_id.clone()), job_id: None, input: None };
    let first = opened.core.analyze_admin(&rerun, &call).expect("light rerun");
    assert!(first.ok);
    assert_eq!(first.status.as_deref(), Some("complete"));
    assert_eq!(first.media_id.as_deref(), Some(opened.media_id.as_str()));
    let first_job = first.job_id.clone().expect("task id");
    assert!(first_job.starts_with("tsk_"));
    let task = first.task.expect("task summary");
    assert_eq!(task.job_id, first_job);
    assert_eq!(task.kind, "light_analysis");
    assert_eq!(task.status, "complete");
    assert_eq!(task.progress, Some(1.0));
    let after_first = evidence_count();
    assert!(after_first > before, "light rerun appends a fresh structural analysis");
    let analysis_runs: i64 = { let conn = rusqlite::Connection::open(&opened.db).unwrap(); conn.query_row("SELECT count(*) FROM media_analysis_runs WHERE media_id=?1", [&opened.media_id], |row| row.get(0)).unwrap() };
    assert!(analysis_runs > 0);
    let second = opened.core.analyze_admin(&rerun, &call).expect("second light rerun");
    let second_job = second.job_id.clone().expect("task id");
    assert_ne!(second_job, first_job, "rerun always creates a new task");
    assert!(evidence_count() > after_first, "old evidence is retained and new evidence is appended");

    // A queued task can be cancelled and resumed; resuming a light task re-runs the structural analysis under the same task id.
    {
        let conn = rusqlite::Connection::open(&opened.db).unwrap();
        conn.execute("INSERT INTO media_tasks(task_id, media_id, kind, status, spec_hash, idempotency_key, progress, diagnostic_code, created_at, updated_at) VALUES ('tsk_manual_light', ?1, 'light_analysis', 'queued', 'spec', 'idem-manual-light', 0, NULL, 't', 't')", [&opened.media_id]).unwrap();
        conn.execute("INSERT INTO media_tasks(task_id, media_id, kind, status, spec_hash, idempotency_key, progress, diagnostic_code, created_at, updated_at) VALUES ('tsk_manual_speech', ?1, 'speech_analysis', 'queued', 'spec2', 'idem-manual-speech', 0, NULL, 't', 't')", [&opened.media_id]).unwrap();
    }
    let cancel_request = |job_id: &str, target: AnalysisTarget| AnalysisRequest { action: AnalysisAction::Cancel, target, media_id: None, job_id: Some(job_id.into()), input: None };
    let cancelled = opened.core.analyze_admin(&cancel_request("tsk_manual_light", AnalysisTarget::Light), &call).expect("cancel queued task");
    assert!(cancelled.ok);
    assert_eq!(cancelled.task.expect("cancelled task").status, "cancelled");
    let stored: (String, Option<String>) = { let conn = rusqlite::Connection::open(&opened.db).unwrap(); conn.query_row("SELECT status, diagnostic_code FROM media_tasks WHERE task_id='tsk_manual_light'", [], |row| Ok((row.get(0)?, row.get(1)?))).unwrap() };
    assert_eq!(stored, ("cancelled".into(), Some("MEDIA_CANCELLED".into())));
    let evidence_before_resume = evidence_count();
    let resume_request = |job_id: &str, target: AnalysisTarget| AnalysisRequest { action: AnalysisAction::Resume, target, media_id: None, job_id: Some(job_id.into()), input: None };
    let resumed = opened.core.analyze_admin(&resume_request("tsk_manual_light", AnalysisTarget::Light), &call).expect("resume light task");
    assert!(resumed.ok);
    assert_eq!(resumed.job_id.as_deref(), Some("tsk_manual_light"));
    assert_eq!(resumed.task.expect("resumed task").status, "complete");
    assert!(evidence_count() > evidence_before_resume);
    let terminal_cancel = opened.core.analyze_admin(&cancel_request(&first_job, AnalysisTarget::Light), &call).expect("cancelling a terminal task is a no-op");
    assert_eq!(terminal_cancel.task.expect("terminal task").status, "complete");

    // The speech task now has a real executor, but this fixture has no configured speech adapter.
    let speech_resume = opened.core.analyze_admin(&resume_request("tsk_manual_speech", AnalysisTarget::Speech), &call).expect_err("speech resume requires a configured speech analyzer");
    assert_eq!(speech_resume.code, DomainErrorCode::MediaNotInstalled);
    let speech_rerun = AnalysisRequest { action: AnalysisAction::Rerun, target: AnalysisTarget::Speech, media_id: Some(opened.media_id.clone()), job_id: None, input: None };
    let speech_error = opened.core.analyze_admin(&speech_rerun, &call).expect_err("speech analysis requires a configured speech analyzer");
    assert_eq!(speech_error.code, DomainErrorCode::MediaNotInstalled);
    for target in [AnalysisTarget::Speakers, AnalysisTarget::Diarization] {
        let rerun = AnalysisRequest { action: AnalysisAction::Rerun, target, media_id: Some(opened.media_id.clone()), job_id: None, input: None };
        let error = opened.core.analyze_admin(&rerun, &call).expect_err("speaker diarization requires an explicit host inference port");
        assert_eq!(error.code, DomainErrorCode::MediaNotInstalled);
    }
    {
        let conn = rusqlite::Connection::open(&opened.db).unwrap();
        let (status, code): (String, Option<String>) = conn.query_row("SELECT status, diagnostic_code FROM media_tasks WHERE media_id=?1 AND kind='speaker_diarization' ORDER BY created_at DESC, task_id DESC LIMIT 1", [&opened.media_id], |row| Ok((row.get(0)?, row.get(1)?))).unwrap();
        assert_eq!(status, "failed");
        assert_eq!(code.as_deref(), Some("MEDIA_NOT_INSTALLED"));
        let speaker_evidence: i64 = conn.query_row("SELECT count(*) FROM media_evidence WHERE media_id=?1 AND modality='speaker'", [&opened.media_id], |row| row.get(0)).unwrap();
        assert_eq!(speaker_evidence, 0, "an unconfigured diarization analyzer never fabricates speakers");
    }
    let tags_rerun = AnalysisRequest { action: AnalysisAction::Rerun, target: AnalysisTarget::Tags, media_id: Some(opened.media_id.clone()), job_id: None, input: None };
    let tags_error = opened.core.analyze_admin(&tags_rerun, &call).expect_err("tag analysis requires an explicit host inference port");
    assert_eq!(tags_error.code, DomainErrorCode::MediaNotInstalled);
    {
        let conn = rusqlite::Connection::open(&opened.db).unwrap();
        let (status, code): (String, Option<String>) = conn.query_row("SELECT status, diagnostic_code FROM media_tasks WHERE media_id=?1 AND kind='tag_analysis' ORDER BY created_at DESC, task_id DESC LIMIT 1", [&opened.media_id], |row| Ok((row.get(0)?, row.get(1)?))).unwrap();
        assert_eq!(status, "failed");
        assert_eq!(code.as_deref(), Some("MEDIA_NOT_INSTALLED"));
        let tag_evidence: i64 = conn.query_row("SELECT count(*) FROM media_evidence WHERE media_id=?1 AND kind IN ('sound_label','music_label')", [&opened.media_id], |row| row.get(0)).unwrap();
        assert_eq!(tag_evidence, 0, "an unconfigured tag analyzer never fabricates labels");
    }
    let invalid = AnalysisRequest { action: AnalysisAction::Cancel, target: AnalysisTarget::Light, media_id: None, job_id: None, input: None };
    assert_eq!(opened.core.analyze_admin(&invalid, &call).expect_err("cancel requires jobId").code, DomainErrorCode::MediaInvalidInput);
    let missing = opened.core.analyze_admin(&cancel_request("tsk_missing", AnalysisTarget::Light), &call).expect_err("unknown task is rejected");
    assert_eq!(missing.code, DomainErrorCode::MediaNotFound);
    let no_media = AnalysisRequest { action: AnalysisAction::Rerun, target: AnalysisTarget::Light, media_id: None, job_id: None, input: None };
    assert_eq!(opened.core.analyze_admin(&no_media, &call).expect_err("rerun requires mediaId").code, DomainErrorCode::MediaInvalidInput);
    drop(opened.core);
    let _ = fs::remove_dir_all(&opened.dir);
}

fn speech_fixture() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap().parent().unwrap()
        .join("docs").join("implementation").join("media").join("gold").join("fixtures").join("lecture-english-events-10s.wav")
}

fn open_speech_fixture(speech: Arc<dyn SpeechTranscriber>) -> Opened {
    let dir = temp_dir();
    let db = dir.join("media.sqlite");
    let source = dir.join("lecture.wav");
    fs::copy(speech_fixture(), &source).unwrap();
    let mut config = MediaCoreConfig::new(&db);
    config.speech = Some(speech);
    let core = MediaCore::open_with_config(config).expect("open media core with speech");
    let opened = core.open_media(MediaOpenRequest { recon_opt_out: None,  recon: None, source: MediaSourceRequest::LocalPath { locator: source.to_string_lossy().into() } }, ctx_for(&source, "speech-admin-open")).expect("open speech fixture");
    let conn = rusqlite::Connection::open(&db).unwrap();
    let stream_id: String = conn.query_row("SELECT stream_id FROM media_streams WHERE media_id=?1 AND kind='audio' ORDER BY stream_index LIMIT 1", [&opened.media_id], |row| row.get(0)).unwrap();
    Opened { dir, db, core, media_id: opened.media_id, stream_id }
}

struct CountingSpeech { calls: Arc<AtomicU64> }
impl SpeechTranscriber for CountingSpeech {
    fn identity(&self) -> SpeechAnalyzerIdentity {
        SpeechAnalyzerIdentity { analyzer_id: "deterministic-test-asr".into(), analyzer_version: "1".into(), model: Some("fixture-asr".into()), language: Some("en".into()) }
    }
    fn transcribe(&self, _path: &Path, _stream_index: u32, range: TimeRange, _ctx: &MediaCallCtx) -> MediaResult<TranscriptResult> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        let start = range.start_ms as u64;
        let end = range.end_ms as u64;
        let mid = start + (end - start) / 2;
        Ok(TranscriptResult { language: Some("en".into()), segments: vec![
            TranscriptSegment { start_ms: start, end_ms: mid, text: "A deliberately conspicuous otter teaches geometry.".into() },
            TranscriptSegment { start_ms: mid, end_ms: end, text: "Second half window text.".into() },
        ] })
    }
}

struct FailingSpeech;
impl SpeechTranscriber for FailingSpeech {
    fn identity(&self) -> SpeechAnalyzerIdentity {
        SpeechAnalyzerIdentity { analyzer_id: "failing-test-asr".into(), analyzer_version: "1".into(), model: Some("fixture-asr".into()), language: None }
    }
    fn transcribe(&self, _path: &Path, _stream_index: u32, _range: TimeRange, _ctx: &MediaCallCtx) -> MediaResult<TranscriptResult> {
        Err(MediaError::new(DomainErrorCode::MediaAnalysisFailed, "test speech analyzer failed"))
    }
}

struct BlockingSpeech {
    started: Mutex<mpsc::Sender<()>>,
    release: Mutex<mpsc::Receiver<()>>,
    calls: Arc<AtomicU64>,
}
impl SpeechTranscriber for BlockingSpeech {
    fn identity(&self) -> SpeechAnalyzerIdentity {
        SpeechAnalyzerIdentity { analyzer_id: "blocking-test-asr".into(), analyzer_version: "1".into(), model: Some("fixture-asr".into()), language: Some("en".into()) }
    }
    fn transcribe(&self, _path: &Path, _stream_index: u32, range: TimeRange, ctx: &MediaCallCtx) -> MediaResult<TranscriptResult> {
        let call_index = self.calls.fetch_add(1, Ordering::SeqCst);
        let _ = self.started.lock().unwrap().send(());
        if call_index == 0 {
            let receiver = self.release.lock().unwrap();
            loop {
                if ctx.call.is_cancelled() { return Err(MediaError::new(DomainErrorCode::MediaCancelled, "media operation was cancelled")); }
                match receiver.try_recv() {
                    Ok(()) => break,
                    Err(mpsc::TryRecvError::Empty) => thread::sleep(Duration::from_millis(5)),
                    Err(mpsc::TryRecvError::Disconnected) => break,
                }
            }
            if ctx.call.is_cancelled() { return Err(MediaError::new(DomainErrorCode::MediaCancelled, "media operation was cancelled")); }
        }
        Ok(TranscriptResult { language: Some("en".into()), segments: vec![TranscriptSegment { start_ms: range.start_ms as u64, end_ms: range.end_ms as u64, text: "Blocking speech result.".into() }] })
    }
}

#[test]
fn analyze_admin_speech_transcribes_real_adapter_evidence_and_reuses_completed_run() {
    let calls = Arc::new(AtomicU64::new(0));
    let opened = open_speech_fixture(Arc::new(CountingSpeech { calls: calls.clone() }));
    let source = opened.dir.join("lecture.wav");
    let call = ctx_for(&source, "speech-admin-rerun-1").call;
    let rerun = AnalysisRequest { action: AnalysisAction::Rerun, target: AnalysisTarget::Speech, media_id: Some(opened.media_id.clone()), job_id: None, input: Some(json!({ "range": { "startMs": 1000, "endMs": 3000 } })) };
    let first = opened.core.analyze_admin(&rerun, &call).expect("speech rerun executes through the configured transcriber");
    assert!(first.ok);
    assert_eq!(first.status.as_deref(), Some("complete"));
    assert_eq!(first.media_id.as_deref(), Some(opened.media_id.as_str()));
    let first_job = first.job_id.clone().expect("task id");
    assert!(first_job.starts_with("tsk_"));
    let task = first.task.expect("task summary");
    assert_eq!(task.kind, "speech_analysis");
    assert_eq!(task.status, "complete");
    assert_eq!(task.progress, Some(1.0));
    assert_eq!(calls.load(Ordering::SeqCst), 1, "speech rerun runs the configured adapter once");
    let conn = rusqlite::Connection::open(&opened.db).unwrap();
    let (stored_status, diagnostic): (String, Option<String>) = conn.query_row("SELECT status, diagnostic_code FROM media_tasks WHERE task_id=?1", [&first_job], |row| Ok((row.get(0)?, row.get(1)?))).unwrap();
    assert_eq!(stored_status, "complete");
    assert_eq!(diagnostic, None);
    let rows: Vec<(String, String, i64, i64, String)> = {
        let mut stmt = conn.prepare("SELECT evidence_id, payload_json, start_ms, end_ms, analyzer_id FROM media_evidence WHERE media_id=?1 AND modality='speech' AND kind='transcript' ORDER BY start_ms").unwrap();
        let mapped = stmt.query_map([&opened.media_id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?))).unwrap();
        mapped.map(Result::unwrap).collect()
    };
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0].2, 1000);
    assert_eq!(rows[0].3, 2000);
    assert_eq!(rows[1].2, 2000);
    assert_eq!(rows[1].3, 3000);
    assert_eq!(rows[0].4, "deterministic-test-asr");
    let payload: Value = serde_json::from_str(&rows[0].1).unwrap();
    assert_eq!(payload["text"], "A deliberately conspicuous otter teaches geometry.");
    assert_eq!(payload["language"], "en");
    assert_eq!(payload["confidenceCalibrated"], false);
    assert_eq!(payload["analyzer"]["model"], "fixture-asr");
    let coverage: (String, i64, i64, String) = conn.query_row("SELECT analyzer_id, start_ms, end_ms, modality FROM media_coverage WHERE media_id=?1 AND modality='speech'", [&opened.media_id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))).unwrap();
    assert_eq!(coverage, ("deterministic-test-asr".into(), 1000, 3000, "speech".into()));
    let runs: (String, i64, String) = conn.query_row("SELECT status, evidence_count, tier FROM media_analysis_runs WHERE media_id=?1 AND analyzer_id='deterministic-test-asr'", [&opened.media_id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?))).unwrap();
    assert_eq!(runs, ("completed".into(), 2, "balanced".into()));
    let read = opened.core.read(MediaReadRequest { media_id: opened.media_id.clone(), range: Some(TimeRange { start_ms: 1000, end_ms: 3000 }), modalities: Some(vec!["speech".into()]), limit: None, max_chars: None, cursor: None, confirm: None }, ctx_for(&source, "speech-admin-read")).unwrap();
    assert_eq!(read.items.len(), 2);
    assert!(read.items[0].text.contains("otter"));
    let evidence_ids: Vec<String> = rows.iter().map(|row| row.0.clone()).collect();

    let second = opened.core.analyze_admin(&rerun, &call).expect("identical speech rerun reuses the completed run");
    assert_eq!(second.status.as_deref(), Some("complete"));
    assert_ne!(second.job_id.as_deref(), Some(first_job.as_str()), "rerun records a fresh task row");
    assert_eq!(calls.load(Ordering::SeqCst), 1, "completed transcript analysis is reused without another model call");
    let evidence_count: i64 = conn.query_row("SELECT count(*) FROM media_evidence WHERE media_id=?1 AND modality='speech'", [&opened.media_id], |row| row.get(0)).unwrap();
    assert_eq!(evidence_count, 2, "reuse never duplicates immutable transcript evidence");

    let resume = AnalysisRequest { action: AnalysisAction::Resume, target: AnalysisTarget::Speech, media_id: None, job_id: Some(first_job.clone()), input: Some(json!({ "range": { "startMs": 1000, "endMs": 3000 } })) };
    let resumed = opened.core.analyze_admin(&resume, &call).expect("resume completed speech task is a no-op");
    assert_eq!(resumed.job_id.as_deref(), Some(first_job.as_str()));
    assert_eq!(resumed.status.as_deref(), Some("complete"));
    assert_eq!(calls.load(Ordering::SeqCst), 1);

    let inspect = opened.core.inspect(MediaInspectRequest { media_id: opened.media_id.clone(), range: Some(TimeRange { start_ms: 1000, end_ms: 3000 }), modalities: Some(vec![MediaInspectModality::Audio]), fps: None, resolution: None, size: None, crop: None, defer_delivery: None }, ctx_for(&source, "speech-admin-inspect")).unwrap();
    assert_eq!(inspect.result.status, MediaInspectStatus::Ok);
    let audio = inspect.result.audio.expect("audio result reuses admin transcript evidence");
    assert!(audio.reused);
    let inspected_ids: Vec<String> = audio.segments.iter().map(|segment| segment.evidence_id.clone()).collect();
    assert_eq!(inspected_ids, evidence_ids);
    assert_eq!(calls.load(Ordering::SeqCst), 1, "inspect reuses the admin speech run without re-running the model");
    drop(conn);
    drop(opened.core);
    let _ = fs::remove_dir_all(&opened.dir);
}

#[test]
fn analyze_admin_speech_reports_unconfigured_no_audio_and_failure_without_fake_success() {
    let opened = open_fixture();
    let source = opened.dir.join("tiny.mkv");
    let call = ctx_for(&source, "speech-admin-unconfigured").call;
    let rerun = AnalysisRequest { action: AnalysisAction::Rerun, target: AnalysisTarget::Speech, media_id: Some(opened.media_id.clone()), job_id: None, input: None };
    let error = opened.core.analyze_admin(&rerun, &call).expect_err("no speech adapter must not pretend success");
    assert_eq!(error.code, DomainErrorCode::MediaNotInstalled);
    let conn = rusqlite::Connection::open(&opened.db).unwrap();
    let (status, code): (String, Option<String>) = conn.query_row("SELECT status, diagnostic_code FROM media_tasks WHERE media_id=?1 AND kind='speech_analysis' ORDER BY created_at DESC, task_id DESC LIMIT 1", [&opened.media_id], |row| Ok((row.get(0)?, row.get(1)?))).unwrap();
    assert_eq!(status, "failed");
    assert_eq!(code.as_deref(), Some("MEDIA_NOT_INSTALLED"));
    drop(conn);
    drop(opened.core);
    let _ = fs::remove_dir_all(&opened.dir);

    let opened = open_speech_fixture(Arc::new(FailingSpeech));
    let source = opened.dir.join("lecture.wav");
    let call = ctx_for(&source, "speech-admin-failing").call;
    let rerun = AnalysisRequest { action: AnalysisAction::Rerun, target: AnalysisTarget::Speech, media_id: Some(opened.media_id.clone()), job_id: None, input: None };
    let error = opened.core.analyze_admin(&rerun, &call).expect_err("adapter failure is propagated");
    assert_eq!(error.code, DomainErrorCode::MediaAnalysisFailed);
    let conn = rusqlite::Connection::open(&opened.db).unwrap();
    let (status, code): (String, Option<String>) = conn.query_row("SELECT status, diagnostic_code FROM media_tasks WHERE media_id=?1 AND kind='speech_analysis' ORDER BY created_at DESC, task_id DESC LIMIT 1", [&opened.media_id], |row| Ok((row.get(0)?, row.get(1)?))).unwrap();
    assert_eq!(status, "failed");
    assert_eq!(code.as_deref(), Some("MEDIA_ANALYSIS_FAILED"));
    let evidence: i64 = conn.query_row("SELECT count(*) FROM media_evidence WHERE media_id=?1 AND modality='speech'", [&opened.media_id], |row| row.get(0)).unwrap();
    assert_eq!(evidence, 0);
    drop(conn);
    drop(opened.core);
    let _ = fs::remove_dir_all(&opened.dir);

    let dir = temp_dir();
    let db = dir.join("media.sqlite");
    let video = dir.join("video-only.mkv");
    let status = Command::new("ffmpeg").args(["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "color=c=black:s=64x64:d=1", "-c:v", "mpeg4", video.to_string_lossy().as_ref()]).status().expect("ffmpeg is available for the video-only fixture");
    assert!(status.success());
    let mut config = MediaCoreConfig::new(&db);
    config.speech = Some(Arc::new(CountingSpeech { calls: Arc::new(AtomicU64::new(0)) }));
    let core = MediaCore::open_with_config(config).unwrap();
    let opened = core.open_media(MediaOpenRequest { recon_opt_out: None,  recon: None, source: MediaSourceRequest::LocalPath { locator: video.to_string_lossy().into() } }, ctx_for(&video, "speech-admin-no-audio-open")).unwrap();
    let call = ctx_for(&video, "speech-admin-no-audio").call;
    let rerun = AnalysisRequest { action: AnalysisAction::Rerun, target: AnalysisTarget::Speech, media_id: Some(opened.media_id.clone()), job_id: None, input: None };
    let error = core.analyze_admin(&rerun, &call).expect_err("media without audio cannot be transcribed");
    assert_eq!(error.code, DomainErrorCode::MediaUnavailable);
    let conn = rusqlite::Connection::open(&db).unwrap();
    let (status, code): (String, Option<String>) = conn.query_row("SELECT status, diagnostic_code FROM media_tasks WHERE media_id=?1 AND kind='speech_analysis' ORDER BY created_at DESC, task_id DESC LIMIT 1", [&opened.media_id], |row| Ok((row.get(0)?, row.get(1)?))).unwrap();
    assert_eq!(status, "failed");
    assert_eq!(code.as_deref(), Some("MEDIA_UNAVAILABLE"));
    drop(conn);
    drop(core);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn analyze_admin_cancel_interrupts_an_inflight_speech_run_and_resume_reuses_the_task() {
    let (started_tx, started_rx) = mpsc::channel();
    let (_release_tx, release_rx) = mpsc::channel();
    let calls = Arc::new(AtomicU64::new(0));
    let speech = Arc::new(BlockingSpeech { started: Mutex::new(started_tx), release: Mutex::new(release_rx), calls: calls.clone() });
    let opened = open_speech_fixture(speech);
    let source = opened.dir.join("lecture.wav");
    let core = Arc::new(opened.core);
    let media_id = opened.media_id.clone();
    let db = opened.db.clone();
    let dir = opened.dir.clone();
    let rerun = AnalysisRequest { action: AnalysisAction::Rerun, target: AnalysisTarget::Speech, media_id: Some(media_id.clone()), job_id: None, input: None };
    let run_core = core.clone();
    let run_rerun = rerun.clone();
    let run_ctx = ctx_for(&source, "speech-admin-cancel-run").call;
    let handle = thread::spawn(move || run_core.analyze_admin(&run_rerun, &run_ctx));
    started_rx.recv_timeout(Duration::from_secs(10)).expect("transcription started");
    let task_id: String = {
        let conn = rusqlite::Connection::open(&db).unwrap();
        conn.query_row("SELECT task_id FROM media_tasks WHERE media_id=?1 AND kind='speech_analysis' AND status='analyzing' ORDER BY created_at DESC LIMIT 1", [&media_id], |row| row.get(0)).unwrap()
    };
    let cancel = AnalysisRequest { action: AnalysisAction::Cancel, target: AnalysisTarget::Speech, media_id: None, job_id: Some(task_id.clone()), input: None };
    let cancelled = core.analyze_admin(&cancel, &ctx_for(&source, "speech-admin-cancel").call).expect("admin cancel request");
    assert!(cancelled.ok);
    assert_eq!(cancelled.job_id.as_deref(), Some(task_id.as_str()));
    assert_eq!(cancelled.task.expect("cancelled task").status, "cancelled");
    let error = handle.join().unwrap().expect_err("the running speech analysis is interrupted");
    assert_eq!(error.code, DomainErrorCode::MediaCancelled);
    let conn = rusqlite::Connection::open(&db).unwrap();
    let (status, code): (String, Option<String>) = conn.query_row("SELECT status, diagnostic_code FROM media_tasks WHERE task_id=?1", [&task_id], |row| Ok((row.get(0)?, row.get(1)?))).unwrap();
    assert_eq!(status, "cancelled");
    assert_eq!(code.as_deref(), Some("MEDIA_CANCELLED"));
    drop(conn);
    let resume = AnalysisRequest { action: AnalysisAction::Resume, target: AnalysisTarget::Speech, media_id: None, job_id: Some(task_id.clone()), input: None };
    let resumed = core.analyze_admin(&resume, &ctx_for(&source, "speech-admin-resume").call).expect("resume cancelled speech task under the same task id");
    assert_eq!(resumed.job_id.as_deref(), Some(task_id.as_str()));
    assert_eq!(resumed.status.as_deref(), Some("complete"));
    assert_eq!(resumed.task.expect("resumed task").status, "complete");
    assert_eq!(calls.load(Ordering::SeqCst), 2);
    drop(core);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn inspect_audio_releases_the_sqlite_connection_during_speech_inference() {
    let (started_tx, started_rx) = mpsc::channel();
    let (release_tx, release_rx) = mpsc::channel();
    let speech = Arc::new(BlockingSpeech { started: Mutex::new(started_tx), release: Mutex::new(release_rx), calls: Arc::new(AtomicU64::new(0)) });
    let opened = open_speech_fixture(speech);
    let source = opened.dir.join("lecture.wav");
    let core = Arc::new(opened.core);
    let media_id = opened.media_id.clone();
    let inspect_core = core.clone();
    let inspect_media = media_id.clone();
    let inspect_ctx = ctx_for(&source, "inspect-lock-held");
    let handle = thread::spawn(move || inspect_core.inspect(MediaInspectRequest { media_id: inspect_media, range: Some(TimeRange { start_ms: 1000, end_ms: 3000 }), modalities: Some(vec![MediaInspectModality::Audio]), fps: None, resolution: None, size: None, crop: None, defer_delivery: None }, inspect_ctx));
    started_rx.recv_timeout(Duration::from_secs(10)).expect("transcription started");
    let read_core = core.clone();
    let read_media = media_id.clone();
    let read_source = source.clone();
    let (done_tx, done_rx) = mpsc::channel();
    thread::spawn(move || {
        let result = read_core.read(MediaReadRequest { media_id: read_media, range: None, modalities: None, limit: Some(1), max_chars: None, cursor: None, confirm: None }, ctx_for(&read_source, "read-while-inferring"));
        let _ = done_tx.send(result.map(|value| value.items.len()));
    });
    let read = done_rx.recv_timeout(Duration::from_secs(5)).expect("media.read must not wait for speech inference to finish");
    assert!(read.expect("read succeeds while inference runs") >= 1, "committed structural evidence stays readable");
    release_tx.send(()).unwrap();
    let outcome = handle.join().unwrap().expect("inspect completes after release");
    assert_eq!(outcome.result.status, MediaInspectStatus::Ok);
    assert!(outcome.result.audio.is_some());
    drop(core);
    let _ = fs::remove_dir_all(&opened.dir);
}

#[test]
fn admin_speech_analysis_releases_the_sqlite_connection_during_inference() {
    let (started_tx, started_rx) = mpsc::channel();
    let (release_tx, release_rx) = mpsc::channel();
    let speech = Arc::new(BlockingSpeech { started: Mutex::new(started_tx), release: Mutex::new(release_rx), calls: Arc::new(AtomicU64::new(0)) });
    let opened = open_speech_fixture(speech);
    let source = opened.dir.join("lecture.wav");
    let core = Arc::new(opened.core);
    let media_id = opened.media_id.clone();
    let run_core = core.clone();
    let run_media = media_id.clone();
    let run_ctx = ctx_for(&source, "speech-admin-lock-held").call;
    let handle = thread::spawn(move || run_core.analyze_admin(&AnalysisRequest { action: AnalysisAction::Rerun, target: AnalysisTarget::Speech, media_id: Some(run_media), job_id: None, input: None }, &run_ctx));
    started_rx.recv_timeout(Duration::from_secs(10)).expect("speech analysis started");
    let overview_core = core.clone();
    let overview_media = media_id.clone();
    let overview_source = source.clone();
    let (done_tx, done_rx) = mpsc::channel();
    thread::spawn(move || {
        let result = overview_core.overview(MediaOverviewRequest { recon_opt_out: None,  media_id: overview_media, range: None, level: None, limit: None, confirm: None, recon: None }, ctx_for(&overview_source, "overview-while-speech-admin"));
        let _ = done_tx.send(result.map(|value| value.duration_ms));
    });
    let overview = done_rx.recv_timeout(Duration::from_secs(5)).expect("media.overview must not wait for speech analysis to finish");
    assert!(overview.expect("overview succeeds while inference runs") > 0);
    release_tx.send(()).unwrap();
    let result = handle.join().unwrap().expect("speech analysis completes after release");
    assert_eq!(result.status.as_deref(), Some("complete"));
    drop(core);
    let _ = fs::remove_dir_all(&opened.dir);
}

struct FakeHostInfer<F> {
    calls: Arc<AtomicU64>,
    inputs: Arc<Mutex<Vec<Value>>>,
    handler: F,
}

impl<F> HostInferPort for FakeHostInfer<F>
where
    F: Fn(&HostInferCall, &CallCtx) -> MediaResult<Value> + Send + Sync,
{
    fn infer(&self, call: HostInferCall, ctx: &CallCtx) -> MediaResult<Value> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        self.inputs.lock().unwrap().push(call.input.clone());
        (self.handler)(&call, ctx)
    }
}

fn fake_host_infer<F>(handler: F) -> (Arc<FakeHostInfer<F>>, Arc<AtomicU64>, Arc<Mutex<Vec<Value>>>)
where
    F: Fn(&HostInferCall, &CallCtx) -> MediaResult<Value> + Send + Sync + 'static,
{
    let calls = Arc::new(AtomicU64::new(0));
    let inputs = Arc::new(Mutex::new(Vec::new()));
    let port = Arc::new(FakeHostInfer { calls: calls.clone(), inputs: inputs.clone(), handler });
    (port, calls, inputs)
}

fn tag_output(labels: Value) -> Value {
    json!({"analyzer": {"id": "fake-host-tagger", "version": "2", "model": "fixture-classifier-q8"}, "labels": labels})
}

#[test]
fn analyze_admin_tags_uses_host_infer_validates_output_and_reuses_completed_run() {
    let (port, calls, inputs) = fake_host_infer(|call, _ctx| {
        assert_eq!(call.operation, HostInferOperation::Classify);
        assert_eq!(call.input["task"], "media_tag");
        assert_eq!(call.input["schemaVersion"], 1);
        assert!(call.timeout_ms.unwrap() > 0);
        Ok(tag_output(json!([
            {"label": "Music", "score": 0.91, "startMs": 0, "endMs": 1000},
            {"label": "Dog", "score": 0.4, "startMs": 500, "endMs": 1500}
        ])))
    });
    let opened = open_fixture_with_host_infer(port);
    let source = opened.dir.join("tiny.mkv");
    let call = ctx_for(&source, "tag-admin-rerun-1").call;
    let rerun = AnalysisRequest {
        action: AnalysisAction::Rerun, target: AnalysisTarget::Tags, media_id: Some(opened.media_id.clone()), job_id: None,
        input: Some(json!({"range": {"startMs": 0, "endMs": 1500}})),
    };
    let first = opened.core.analyze_admin(&rerun, &call).expect("tag rerun executes through the explicit host inference port");
    assert!(first.ok);
    assert_eq!(first.status.as_deref(), Some("complete"));
    assert_eq!(first.media_id.as_deref(), Some(opened.media_id.as_str()));
    let first_job = first.job_id.clone().expect("task id");
    assert!(first_job.starts_with("tsk_"));
    let task = first.task.expect("task summary");
    assert_eq!(task.kind, "tag_analysis");
    assert_eq!(task.status, "complete");
    assert_eq!(task.progress, Some(1.0));
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    {
        let recorded = inputs.lock().unwrap();
        assert_eq!(recorded.len(), 1);
        assert!(recorded[0]["streamIndex"].is_u64(), "input must identify the analyzed audio stream");
        assert_eq!(recorded[0]["range"], json!({"startMs": 0, "endMs": 1500}));
        assert!(recorded[0]["hostPath"].as_str().is_some_and(|path| path.ends_with("tiny.mkv")));
    }
    let conn = rusqlite::Connection::open(&opened.db).unwrap();
    let rows: Vec<(String, String, String, i64, i64, String, f64, String, Option<String>)> = {
        let mut stmt = conn.prepare("SELECT evidence_id, modality, kind, start_ms, end_ms, payload_json, confidence, basis, analyzer_model FROM media_evidence WHERE media_id=?1 AND kind IN ('sound_label','music_label') ORDER BY start_ms, end_ms").unwrap();
        let mapped = stmt.query_map([&opened.media_id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?, row.get(5)?, row.get(6)?, row.get(7)?, row.get(8)?))).unwrap();
        mapped.map(Result::unwrap).collect()
    };
    assert_eq!(rows.len(), 2);
    assert_eq!((rows[0].1.as_str(), rows[0].2.as_str(), rows[0].3, rows[0].4), ("music", "music_label", 0, 1000));
    assert_eq!((rows[1].1.as_str(), rows[1].2.as_str(), rows[1].3, rows[1].4), ("audio_event", "sound_label", 500, 1500));
    let payload: Value = serde_json::from_str(&rows[0].5).unwrap();
    assert_eq!(payload["rawLabel"], "Music");
    assert_eq!(payload["label"], "Music");
    assert_eq!(payload["score"], 0.91);
    assert_eq!(payload["confidenceCalibrated"], false);
    assert_eq!(payload["analyzer"]["id"], "fake-host-tagger");
    assert_eq!(payload["analyzer"]["version"], "2");
    assert_eq!(payload["analyzer"]["model"], "fixture-classifier-q8");
    assert_eq!(payload["window"], json!({"startMs": 0, "endMs": 1500}));
    assert_eq!(rows[0].6, 0.91);
    assert_eq!(rows[0].7, "inferred");
    assert_eq!(rows[0].8.as_deref(), Some("fixture-classifier-q8"));
    let coverage: Vec<(String, i64, i64, String, String)> = {
        let mut stmt = conn.prepare("SELECT modality, start_ms, end_ms, strategy, analyzer_id FROM media_coverage WHERE media_id=?1 AND modality IN ('music','audio_event') AND strategy LIKE 'tag_window_sampled:%' ORDER BY modality").unwrap();
        let mapped = stmt.query_map([&opened.media_id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?))).unwrap();
        mapped.map(Result::unwrap).collect()
    };
    assert_eq!(coverage.len(), 2, "tag coverage covers both sound and music modalities");
    for row in &coverage {
        assert_eq!((row.1, row.2), (0, 1500));
        assert_eq!(row.3, "tag_window_sampled:host-infer-classifier@2:model=fixture-classifier-q8");
        assert_eq!(row.4, "fake-host-tagger");
    }
    let run: (String, String, String, String, i64, Option<String>) = conn.query_row("SELECT status, tier, analyzer_id, analyzer_version, evidence_count, error_code FROM media_analysis_runs WHERE media_id=?1 AND analyzer_id='fake-host-tagger'", [&opened.media_id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?, row.get(5)?))).unwrap();
    assert_eq!(run, ("completed".into(), "balanced".into(), "fake-host-tagger".into(), "2".into(), 2, None));
    let read = opened.core.read(MediaReadRequest { media_id: opened.media_id.clone(), range: Some(TimeRange { start_ms: 0, end_ms: 1500 }), modalities: Some(vec!["audio_event".into(), "music".into()]), limit: None, max_chars: None, cursor: None, confirm: None }, ctx_for(&source, "tag-admin-read")).unwrap();
    let tag_items: Vec<_> = read.items.iter().filter(|item| matches!(item.kind.as_deref(), Some("sound_label") | Some("music_label"))).collect();
    assert_eq!(tag_items.len(), 2, "read returns both host-inferred label rows alongside structural audio activity");
    assert!(tag_items.iter().any(|item| item.text.contains("Music") && item.kind.as_deref() == Some("music_label")));
    assert!(tag_items.iter().any(|item| item.text.contains("Dog") && item.kind.as_deref() == Some("sound_label")));

    let second = opened.core.analyze_admin(&rerun, &call).expect("identical tag rerun reuses the completed run");
    assert_eq!(second.status.as_deref(), Some("complete"));
    assert_eq!(second.message.as_deref(), Some("reused completed tag analysis"));
    assert_ne!(second.job_id.as_deref(), Some(first_job.as_str()), "rerun records a fresh task row");
    assert_eq!(second.task.expect("reused task").kind, "tag_analysis");
    assert_eq!(calls.load(Ordering::SeqCst), 1, "warm reuse does not pay for another host inference call");
    let evidence_count: i64 = conn.query_row("SELECT count(*) FROM media_evidence WHERE media_id=?1 AND kind IN ('sound_label','music_label')", [&opened.media_id], |row| row.get(0)).unwrap();
    assert_eq!(evidence_count, 2, "reuse never duplicates immutable tag evidence");
    let run_count: i64 = conn.query_row("SELECT count(*) FROM media_analysis_runs WHERE media_id=?1 AND analyzer_id='fake-host-tagger'", [&opened.media_id], |row| row.get(0)).unwrap();
    assert_eq!(run_count, 1);
    let resume = AnalysisRequest { action: AnalysisAction::Resume, target: AnalysisTarget::Tags, media_id: None, job_id: Some(first_job.clone()), input: Some(json!({"range": {"startMs": 0, "endMs": 1500}})) };
    let resumed = opened.core.analyze_admin(&resume, &call).expect("resume of a completed tag task is a no-op");
    assert_eq!(resumed.status.as_deref(), Some("complete"));
    assert_eq!(resumed.job_id.as_deref(), Some(first_job.as_str()));
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    drop(conn);
    drop(opened.core);
    let _ = fs::remove_dir_all(&opened.dir);
}

#[test]
fn analyze_admin_tags_rejects_invalid_host_output_and_propagates_host_failures_without_fake_evidence() {
    let (invalid_port, invalid_calls, _) = fake_host_infer(|_call, _ctx| {
        Ok(tag_output(json!([{"label": "Music", "score": 0.9, "startMs": 0, "endMs": 5000}])))
    });
    let opened = open_fixture_with_host_infer(invalid_port);
    let source = opened.dir.join("tiny.mkv");
    let call = ctx_for(&source, "tag-admin-invalid").call;
    let rerun = AnalysisRequest { action: AnalysisAction::Rerun, target: AnalysisTarget::Tags, media_id: Some(opened.media_id.clone()), job_id: None, input: Some(json!({"range": {"startMs": 0, "endMs": 1500}})) };
    let error = opened.core.analyze_admin(&rerun, &call).expect_err("out-of-range host labels fail closed");
    assert_eq!(error.code, DomainErrorCode::MediaAnalysisFailed);
    assert_eq!(invalid_calls.load(Ordering::SeqCst), 1);
    let conn = rusqlite::Connection::open(&opened.db).unwrap();
    let (status, code): (String, Option<String>) = conn.query_row("SELECT status, diagnostic_code FROM media_tasks WHERE media_id=?1 AND kind='tag_analysis' ORDER BY created_at DESC, task_id DESC LIMIT 1", [&opened.media_id], |row| Ok((row.get(0)?, row.get(1)?))).unwrap();
    assert_eq!(status, "failed");
    assert_eq!(code.as_deref(), Some("MEDIA_ANALYSIS_FAILED"));
    let evidence: i64 = conn.query_row("SELECT count(*) FROM media_evidence WHERE media_id=?1 AND kind IN ('sound_label','music_label')", [&opened.media_id], |row| row.get(0)).unwrap();
    assert_eq!(evidence, 0);
    let runs: i64 = conn.query_row("SELECT count(*) FROM media_analysis_runs WHERE media_id=?1 AND analyzer_id='fake-host-tagger'", [&opened.media_id], |row| row.get(0)).unwrap();
    assert_eq!(runs, 0);
    drop(conn);
    drop(opened.core);
    let _ = fs::remove_dir_all(&opened.dir);

    let (failing_port, failing_calls, _) = fake_host_infer(|_call, _ctx| Err(MediaError::new(DomainErrorCode::HostPortFailed, "host inference failed")));
    let opened = open_fixture_with_host_infer(failing_port);
    let source = opened.dir.join("tiny.mkv");
    let call = ctx_for(&source, "tag-admin-host-failure").call;
    let rerun = AnalysisRequest { action: AnalysisAction::Rerun, target: AnalysisTarget::Tags, media_id: Some(opened.media_id.clone()), job_id: None, input: None };
    let error = opened.core.analyze_admin(&rerun, &call).expect_err("host port failures propagate");
    assert_eq!(error.code, DomainErrorCode::HostPortFailed);
    assert_eq!(failing_calls.load(Ordering::SeqCst), 1);
    let conn = rusqlite::Connection::open(&opened.db).unwrap();
    let (status, code): (String, Option<String>) = conn.query_row("SELECT status, diagnostic_code FROM media_tasks WHERE media_id=?1 AND kind='tag_analysis' ORDER BY created_at DESC, task_id DESC LIMIT 1", [&opened.media_id], |row| Ok((row.get(0)?, row.get(1)?))).unwrap();
    assert_eq!(status, "failed");
    assert_eq!(code.as_deref(), Some("HOST_PORT_FAILED"));
    let evidence: i64 = conn.query_row("SELECT count(*) FROM media_evidence WHERE media_id=?1 AND kind IN ('sound_label','music_label')", [&opened.media_id], |row| row.get(0)).unwrap();
    assert_eq!(evidence, 0);
    drop(conn);
    drop(opened.core);
    let _ = fs::remove_dir_all(&opened.dir);

    let (empty_port, _, _) = fake_host_infer(|_call, _ctx| Ok(tag_output(json!([]))));
    let opened = open_fixture_with_host_infer(empty_port);
    let source = opened.dir.join("tiny.mkv");
    let call = ctx_for(&source, "tag-admin-empty").call;
    let rerun = AnalysisRequest { action: AnalysisAction::Rerun, target: AnalysisTarget::Tags, media_id: Some(opened.media_id.clone()), job_id: None, input: None };
    let empty = opened.core.analyze_admin(&rerun, &call).expect("empty labels are a valid classifier result");
    assert_eq!(empty.status.as_deref(), Some("complete"));
    let conn = rusqlite::Connection::open(&opened.db).unwrap();
    let evidence: i64 = conn.query_row("SELECT count(*) FROM media_evidence WHERE media_id=?1 AND kind IN ('sound_label','music_label')", [&opened.media_id], |row| row.get(0)).unwrap();
    assert_eq!(evidence, 0);
    let coverage: i64 = conn.query_row("SELECT count(*) FROM media_coverage WHERE media_id=?1 AND strategy LIKE 'tag_window_sampled:%'", [&opened.media_id], |row| row.get(0)).unwrap();
    assert_eq!(coverage, 2);
    let run: (String, i64) = conn.query_row("SELECT status, evidence_count FROM media_analysis_runs WHERE media_id=?1 AND analyzer_id='fake-host-tagger'", [&opened.media_id], |row| Ok((row.get(0)?, row.get(1)?))).unwrap();
    assert_eq!(run, ("completed".into(), 0));
    drop(conn);
    drop(opened.core);
    let _ = fs::remove_dir_all(&opened.dir);
}

#[test]
fn analyze_admin_cancel_interrupts_inflight_tag_inference_and_resume_completes_the_same_task() {
    let (started_tx, started_rx) = mpsc::channel();
    let started_tx = Mutex::new(started_tx);
    let handler_calls = Arc::new(AtomicU64::new(0));
    let handler_calls_for_closure = handler_calls.clone();
    let (port, calls, _) = fake_host_infer(move |_call, ctx| {
        let index = handler_calls_for_closure.fetch_add(1, Ordering::SeqCst);
        if index == 0 {
            let _ = started_tx.lock().unwrap().send(());
            loop {
                if ctx.is_cancelled() { return Err(MediaError::new(DomainErrorCode::MediaCancelled, "media operation was cancelled")); }
                thread::sleep(Duration::from_millis(5));
            }
        }
        Ok(tag_output(json!([{"label": "Music", "score": 0.8, "startMs": 0, "endMs": 1000}])))
    });
    let opened = open_fixture_with_host_infer(port);
    let source = opened.dir.join("tiny.mkv");
    let core = Arc::new(opened.core);
    let media_id = opened.media_id.clone();
    let db = opened.db.clone();
    let dir = opened.dir.clone();
    let rerun = AnalysisRequest { action: AnalysisAction::Rerun, target: AnalysisTarget::Tags, media_id: Some(media_id.clone()), job_id: None, input: None };
    let run_core = core.clone();
    let run_rerun = rerun.clone();
    let run_ctx = ctx_for(&source, "tag-admin-cancel-run").call;
    let handle = thread::spawn(move || run_core.analyze_admin(&run_rerun, &run_ctx));
    started_rx.recv_timeout(Duration::from_secs(10)).expect("tag inference started");
    let task_id: String = {
        let conn = rusqlite::Connection::open(&db).unwrap();
        conn.query_row("SELECT task_id FROM media_tasks WHERE media_id=?1 AND kind='tag_analysis' AND status='analyzing' ORDER BY created_at DESC LIMIT 1", [&media_id], |row| row.get(0)).unwrap()
    };
    // A second read request must not wait on the host inference call: no SQLite connection is held while the port runs.
    let overview_core = core.clone();
    let overview_media = media_id.clone();
    let overview_source = source.clone();
    let (done_tx, done_rx) = mpsc::channel();
    thread::spawn(move || {
        let result = overview_core.overview(MediaOverviewRequest { recon_opt_out: None,  media_id: overview_media, range: None, level: None, limit: None, confirm: None, recon: None }, ctx_for(&overview_source, "overview-while-tag-infer"));
        let _ = done_tx.send(result.map(|value| value.duration_ms));
    });
    assert!(done_rx.recv_timeout(Duration::from_secs(5)).expect("overview must not wait for tag inference").unwrap() > 0);
    let cancel = AnalysisRequest { action: AnalysisAction::Cancel, target: AnalysisTarget::Tags, media_id: None, job_id: Some(task_id.clone()), input: None };
    let cancelled = core.analyze_admin(&cancel, &ctx_for(&source, "tag-admin-cancel").call).expect("admin cancel request");
    assert!(cancelled.ok);
    assert_eq!(cancelled.job_id.as_deref(), Some(task_id.as_str()));
    assert_eq!(cancelled.task.expect("cancelled task").status, "cancelled");
    let error = handle.join().unwrap().expect_err("the running tag analysis is interrupted");
    assert_eq!(error.code, DomainErrorCode::MediaCancelled);
    let conn = rusqlite::Connection::open(&db).unwrap();
    let (status, code): (String, Option<String>) = conn.query_row("SELECT status, diagnostic_code FROM media_tasks WHERE task_id=?1", [&task_id], |row| Ok((row.get(0)?, row.get(1)?))).unwrap();
    assert_eq!(status, "cancelled");
    assert_eq!(code.as_deref(), Some("MEDIA_CANCELLED"));
    let evidence: i64 = conn.query_row("SELECT count(*) FROM media_evidence WHERE media_id=?1 AND kind IN ('sound_label','music_label')", [&media_id], |row| row.get(0)).unwrap();
    assert_eq!(evidence, 0, "a cancelled tag run commits no partial evidence");
    drop(conn);
    let resume = AnalysisRequest { action: AnalysisAction::Resume, target: AnalysisTarget::Tags, media_id: None, job_id: Some(task_id.clone()), input: None };
    let resumed = core.analyze_admin(&resume, &ctx_for(&source, "tag-admin-resume").call).expect("resume cancelled tag task under the same task id");
    assert_eq!(resumed.job_id.as_deref(), Some(task_id.as_str()));
    assert_eq!(resumed.status.as_deref(), Some("complete"));
    assert_eq!(resumed.task.expect("resumed task").status, "complete");
    assert_eq!(calls.load(Ordering::SeqCst), 2);
    assert_eq!(handler_calls.load(Ordering::SeqCst), 2);
    let conn = rusqlite::Connection::open(&db).unwrap();
    let evidence: i64 = conn.query_row("SELECT count(*) FROM media_evidence WHERE media_id=?1 AND kind IN ('sound_label','music_label')", [&media_id], |row| row.get(0)).unwrap();
    assert_eq!(evidence, 1);
    drop(conn);
    drop(core);
    let _ = fs::remove_dir_all(&dir);
}
