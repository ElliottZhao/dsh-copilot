//! Worker-owned media administration domain contracts: music identities, delivery finalization, analysis tasks and consistency repair.
//! These are Rust domain seams; the real-worker RPC and TS adapter paths are covered separately.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use dsh_copilot_contracts::core::{Actor, CallCtx, CallPurpose, Principal, PrincipalKind, ScopeKind, ScopeRef};
use dsh_copilot_contracts::error::DomainErrorCode;
use dsh_copilot_contracts::media::{
    MediaCallCtx, MediaImageCapability, MediaInputGrant, MediaInputKind, MediaMusicAdminAction as MusicAction,
    MediaMusicAdminRequest, MediaOpenRequest, MediaSourceRequest,
};
use dsh_copilot_media_worker::media::{AppendEvidence, EvidenceTiming, MediaCore};
use serde_json::{json, Value};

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
    }
}

fn music(action: MusicAction, payload: Value) -> MediaMusicAdminRequest {
    MediaMusicAdminRequest { action, payload: Some(payload) }
}

struct Opened { dir: PathBuf, db: PathBuf, core: MediaCore, media_id: String, stream_id: String }

fn open_fixture() -> Opened {
    let dir = temp_dir();
    let db = dir.join("media.sqlite");
    let source = dir.join("tiny.mkv");
    fs::copy(fixture("tiny-2s.mkv"), &source).unwrap();
    let core = MediaCore::open(&db).expect("open media core");
    let opened = core.open_media(MediaOpenRequest { source: MediaSourceRequest::LocalPath { locator: source.to_string_lossy().into() } }, ctx_for(&source, "music-open")).expect("open media");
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
    assert_eq!(observations.iter().map(|entry| entry["evidenceId"].as_str().unwrap().to_string()).collect::<Vec<_>>(), vec![first, second]);
    for observation in observations {
        assert_eq!(observation["kind"], "label_observation");
        assert_eq!(observation["recordingId"], recording_id);
        assert!(observation["fragmentId"].as_str().unwrap().starts_with("frag_"));
        assert_eq!(observation["windowLevelOnly"], true);
        assert_eq!(observation["calibratedProbability"], false);
        assert_eq!(observation["taxonomy"], "test-taxonomy");
    }
    assert_eq!(observations[0]["modality"], "audio_event");
    assert_eq!(observations[0]["kindOfLabel"], "sound_label");
    assert_eq!(observations[0]["basis"], "observed");
    assert_eq!(observations[1]["modality"], "music");
    assert_eq!(observations[1]["kindOfLabel"], "music_label");
    assert_eq!(observations[1]["basis"], "inferred");
    assert_eq!(observations[1]["label"], "Music");
    assert_eq!(observations[0]["analyzer"]["id"], "fake-tag");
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
