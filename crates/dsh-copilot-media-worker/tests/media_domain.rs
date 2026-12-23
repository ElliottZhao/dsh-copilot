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
    let opened = core.open_media(MediaOpenRequest { source: MediaSourceRequest::LocalPath { locator: path.to_string_lossy().into() } }, ctx_for(Some(&path), "req-open-1")).expect("open fixture");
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

    let reopened = core.open_media(MediaOpenRequest { source: MediaSourceRequest::LocalPath { locator: path.to_string_lossy().into() } }, ctx_for(Some(&path), "req-open-2")).expect("reopen fixture");
    assert_eq!(reopened.status, MediaOpenStatus::Existing);
    assert_eq!(reopened.media_id, opened.media_id);
    assert_eq!(reopened.content_hash, hash);
    assert!(reopened.deduplicated);

    let copy = dir.join("copy.wav");
    fs::copy(&path, &copy).unwrap();
    let aliased = core.open_media(MediaOpenRequest { source: MediaSourceRequest::LocalPath { locator: copy.to_string_lossy().into() } }, ctx_for(Some(&copy), "req-open-3")).expect("open copy");
    assert_eq!(aliased.status, MediaOpenStatus::Existing);
    assert_eq!(aliased.media_id, opened.media_id);
    assert!(aliased.deduplicated);
    assert!(path.exists() && copy.exists(), "open must not move or copy the original");
    assert_eq!(core.schema_version().unwrap(), 7);
    drop(core);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn open_requires_a_current_turn_grant_and_refuses_non_files_with_stable_codes() {
    let dir = temp_dir();
    let db = dir.join("media.sqlite");
    let core = MediaCore::open(&db).expect("open media core");
    let path = fixture("tone-2s.wav");
    let err = core.open_media(MediaOpenRequest { source: MediaSourceRequest::LocalPath { locator: path.to_string_lossy().into() } }, ctx_for(None, "req-denied")).expect_err("must deny ungranted source");
    assert_eq!(err.code, DomainErrorCode::MediaSourceUnauthorized);
    let missing = dir.join("missing.wav");
    let err = core.open_media(MediaOpenRequest { source: MediaSourceRequest::LocalPath { locator: missing.to_string_lossy().into() } }, ctx_for(Some(&missing), "req-missing")).expect_err("must reject missing file");
    assert_eq!(err.code, DomainErrorCode::MediaSourceNotFile);
    let empty = dir.join("empty.wav");
    fs::write(&empty, []).unwrap();
    let err = core.open_media(MediaOpenRequest { source: MediaSourceRequest::LocalPath { locator: empty.to_string_lossy().into() } }, ctx_for(Some(&empty), "req-empty")).expect_err("must reject empty file");
    assert_eq!(err.code, DomainErrorCode::MediaSourceEmpty);
    assert!(!serialized_error(&err).contains(dir.to_string_lossy().as_ref()));
    drop(core);
    let _ = fs::remove_dir_all(&dir);
}

fn serialized_error(error: &dsh_copilot_media_worker::media::MediaError) -> String {
    serde_json::to_string(&error.to_domain_error()).unwrap()
}
