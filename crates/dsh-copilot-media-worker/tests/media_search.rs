use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use dsh_copilot_contracts::core::{Actor, CallPurpose, CallCtx, Principal, PrincipalKind, ScopeKind, ScopeRef, TimeRange};
use dsh_copilot_contracts::error::DomainErrorCode;
use dsh_copilot_contracts::media::*;
use dsh_copilot_media_worker::media::search::embedding::media_embedding_identity_key;
use dsh_copilot_media_worker::media::search::SearchEmbeddingQuery;
use dsh_copilot_media_worker::media::{AppendEvidence, EvidenceTiming, MediaCore};
use rusqlite::Connection;
use serde_json::json;

static NEXT: AtomicU64 = AtomicU64::new(1);

fn temp_dir() -> PathBuf {
    let id = NEXT.fetch_add(1, Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!("dsh-media-search-core-test-{}-{id}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    dir
}

fn fixture(name: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap().parent().unwrap()
        .join("docs").join("implementation").join("media").join("gold").join("fixtures").join(name)
}

fn base_ctx(request_id: &str) -> MediaCallCtx {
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
        inputs: vec![],
        image_capability: MediaImageCapability::Supported,
        lineage: None,
    }
}

fn ctx_for(host_path: &Path, request_id: &str) -> MediaCallCtx {
    let mut ctx = base_ctx(request_id);
    let locator = host_path.to_string_lossy().to_string();
    ctx.inputs = vec![MediaInputGrant { kind: MediaInputKind::LocalPath, locator: locator.clone(), host_path: locator, attachment_id: None, display_name: Some("fixture".into()), declared_bytes: None }];
    ctx
}

struct Env { dir: PathBuf, core: MediaCore, media_id: String, stream_id: String, duration_ms: i64 }

fn setup() -> Env {
    let dir = temp_dir();
    let source = dir.join("lecture.wav");
    fs::copy(fixture("lecture-english-events-10s.wav"), &source).unwrap();
    let core = MediaCore::open(dir.join("media.sqlite")).unwrap();
    let opened = core.open_media(MediaOpenRequest { recon_opt_out: None,  recon: None, source: MediaSourceRequest::LocalPath { locator: source.to_string_lossy().into() } }, ctx_for(&source, "open-1")).unwrap();
    let conn = Connection::open(dir.join("media.sqlite")).unwrap();
    let stream_id: String = conn.query_row("SELECT stream_id FROM media_streams WHERE media_id=?1 AND kind='audio' ORDER BY stream_index LIMIT 1", [&opened.media_id], |row| row.get(0)).unwrap();
    drop(conn);
    Env { dir, core, media_id: opened.media_id, stream_id, duration_ms: opened.duration_ms as i64 }
}

fn db(env: &Env) -> Connection { Connection::open(env.dir.join("media.sqlite")).unwrap() }

fn transcript(env: &Env, start_ms: u64, end_ms: u64, text: &str) -> String {
    env.core.append_evidence(AppendEvidence {
        media_id: env.media_id.clone(), stream_id: env.stream_id.clone(), modality: "speech".into(), kind: "transcript".into(),
        timing: EvidenceTiming::Interval { start_ms, end_ms }, text: Some(text.into()), payload: json!({}), confidence: 0.9,
        basis: "observed".into(), analyzer_id: "fake-speech".into(), analyzer_version: "1".into(), analyzer_model: Some("fake-model".into()),
        run_id: "run-1".into(), params_hash: "0".repeat(64),
    }).unwrap()
}

fn sound_label(env: &Env, start_ms: u64, end_ms: u64, label: &str) -> String {
    env.core.append_evidence(AppendEvidence {
        media_id: env.media_id.clone(), stream_id: env.stream_id.clone(), modality: "audio_event".into(), kind: "sound_label".into(),
        timing: EvidenceTiming::Interval { start_ms, end_ms }, text: None, payload: json!({"rawLabel": label, "label": label}), confidence: 0.8,
        basis: "observed".into(), analyzer_id: "fake-tag".into(), analyzer_version: "1".into(), analyzer_model: None,
        run_id: "run-tag".into(), params_hash: "1".repeat(64),
    }).unwrap()
}

fn insert_coverage(conn: &Connection, env: &Env, modality: &str, start_ms: i64, end_ms: i64, strategy: &str) {
    conn.execute("INSERT INTO media_coverage(coverage_id, media_id, stream_id, coverage_kind, modality, start_ms, end_ms, strategy, analyzer_id, analyzer_version, updated_at) VALUES (?1,?2,?3,'analyzed',?4,?5,?6,?7,'fake','1','2026-01-01T00:00:00.000Z')",
        rusqlite::params![format!("cov_{modality}_{start_ms}_{end_ms}"), env.media_id, env.stream_id, modality, start_ms, end_ms, strategy]).unwrap();
}

fn search(env: &Env, query: &str) -> MediaSearchResult {
    env.core.search(MediaSearchRequest { media_id: env.media_id.clone(), query: query.into(), range: None, modalities: None, speaker_id: None, label: None, limit: None, max_chars: None, mode: None }, base_ctx("search-req")).unwrap()
}

#[test]
fn media_search_returns_deterministic_lexical_hits_scores_coverage_and_index_state() {
    let env = setup();
    let ev1 = transcript(&env, 0, 1000, "我们讨论项目 Apollo 的全文检索方案，使用 Whisper 转写会议录音。");
    let ev2 = transcript(&env, 1000, 2000, "The deployment uses DSH_HOME and media_search; API latency is recorded in P99Metrics.");
    let ev3 = transcript(&env, 2000, 3000, "第二个话题：中文分词与倒排索引，全文检索要支持中文和 English 混合查询。");
    insert_coverage(&db(&env), &env, "speech", 0, env.duration_ms, "local_speech_segments:fake:1");

    let result = search(&env, "全文检索");
    assert_eq!(result.status, MediaSearchStatus::Ok);
    assert_eq!(result.total, 2);
    assert_eq!(result.returned, 2);
    assert!(!result.truncated);
    assert_eq!(result.effective_mode, MediaSearchMode::Lexical);
    assert_eq!(result.hits[0].evidence_id, ev1);
    assert_eq!(result.hits[1].evidence_id, ev3);
    assert_eq!(result.hits[0].score, 0.96);
    assert_eq!(result.hits[0].phrase_match, Some(true));
    assert_eq!(result.hits[0].matched_terms.as_ref().unwrap(), &vec!["全文".to_string(), "文检".to_string(), "检索".to_string()]);
    assert_eq!(result.hits[0].match_reason.as_deref(), Some("exact phrase match; matched 3/3 query term(s)"));
    assert!(result.hits[0].text.contains("全文检索"));
    assert_eq!(result.hits[0].modality, "speech");
    assert_eq!(result.hits[0].kind.as_deref(), Some("transcript"));
    assert_eq!(result.hits[0].lexical_score, Some(0.96));
    assert_eq!(result.hits[0].semantic_score, None);
    let index = result.index.as_ref().unwrap();
    assert_eq!(index.state, "rebuilt");
    assert!(index.rebuilt);
    assert_eq!(index.rebuild_reason.as_deref(), Some("missing"));
    assert_eq!(index.indexed_documents, 3);
    assert_eq!(index.builder_id, "media-search-fts5");
    let coverage = result.coverage.as_ref().unwrap();
    assert_eq!(coverage.status, "full");
    assert!(coverage.complete);
    assert_eq!(coverage.covered_ms, env.duration_ms as u64);
    assert_eq!(coverage.gaps.len(), 0);
    let retrieval = result.retrieval.as_ref().unwrap();
    assert_eq!(retrieval.requested_mode, MediaSearchMode::Hybrid);
    assert_eq!(retrieval.effective_mode, MediaSearchMode::Lexical);
    assert!(retrieval.degraded);
    assert_eq!(retrieval.degraded_reasons, vec!["embedding_not_configured".to_string()]);
    assert_eq!(retrieval.lexical_candidates, 2);

    // Repeated search is deterministic and reports the ready index without rebuilding.
    let again = search(&env, "全文检索");
    assert_eq!(again.index.as_ref().unwrap().state, "ready");
    assert!(!again.index.as_ref().unwrap().rebuilt);
    assert_eq!(again.hits, result.hits);

    // Range filter is half-open and modality aliases normalize to canonical domain names.
    let boundary = env.core.search(MediaSearchRequest { media_id: env.media_id.clone(), query: "DSH_HOME".into(), range: Some(TimeRange { start_ms: 1000, end_ms: 2000 }), modalities: Some(vec!["transcript".into()]), speaker_id: None, label: None, limit: None, max_chars: None, mode: None }, base_ctx("search-range")).unwrap();
    assert_eq!(boundary.returned, 1);
    assert_eq!(boundary.hits[0].evidence_id, ev2);
    assert_eq!(boundary.requested.as_ref().unwrap().modalities, Some(vec!["speech".to_string()]));
    assert_eq!(boundary.coverage.as_ref().unwrap().modalities, vec!["speech".to_string()]);

    // Complete coverage with no hit says "no hits in indexed scope" but is not proof of absence.
    let no_hit = env.core.search(MediaSearchRequest { media_id: env.media_id.clone(), query: "zzzunmatched".into(), range: Some(TimeRange { start_ms: 0, end_ms: 1000 }), modalities: None, speaker_id: None, label: None, limit: None, max_chars: None, mode: None }, base_ctx("search-nohit")).unwrap();
    assert_eq!(no_hit.status, MediaSearchStatus::NoHits);
    assert!(no_hit.coverage.as_ref().unwrap().complete);
    assert!(no_hit.coverage_statement.as_deref().unwrap().contains("No hits in indexed scope"));
    assert!(no_hit.coverage_statement.as_deref().unwrap().contains("complete"));

    // Invalid inputs use the closed media codes and never touch evidence.
    let too_long = "x".repeat(501);
    let err = env.core.search(MediaSearchRequest { media_id: env.media_id.clone(), query: too_long, range: None, modalities: None, speaker_id: None, label: None, limit: None, max_chars: None, mode: None }, base_ctx("x")).unwrap_err();
    assert_eq!(err.code, DomainErrorCode::MediaQueryTooLong);
    let punctuation = env.core.search(MediaSearchRequest { media_id: env.media_id.clone(), query: "... ---".into(), range: None, modalities: None, speaker_id: None, label: None, limit: None, max_chars: None, mode: None }, base_ctx("x")).unwrap_err();
    assert_eq!(punctuation.code, DomainErrorCode::MediaInvalidInput);
    let missing = env.core.search(MediaSearchRequest { media_id: "med_missing".into(), query: "Apollo".into(), range: None, modalities: None, speaker_id: None, label: None, limit: None, max_chars: None, mode: None }, base_ctx("x")).unwrap_err();
    assert_eq!(missing.code, DomainErrorCode::MediaSourceUnauthorized, "a missing grant is rejected before existence is disclosed");
}

#[test]
fn search_index_is_derived_and_rebuilds_from_missing_corrupt_or_version_mismatch_without_touching_evidence() {
    let env = setup();
    let ev1 = transcript(&env, 0, 1000, "alpha beta gamma needle");
    let ev2 = transcript(&env, 1000, 2000, "needle second occurrence");
    insert_coverage(&db(&env), &env, "speech", 0, env.duration_ms, "local_speech_segments:fake:1");
    let before = db(&env).query_row("SELECT count(*) FROM media_evidence WHERE media_id=?1", [&env.media_id], |row| row.get::<_, i64>(0)).unwrap();

    let baseline = search(&env, "needle");
    assert_eq!(baseline.returned, 2);
    let status = env.core.search_index_status(&env.media_id).unwrap();
    assert_eq!(status.state, "ready");
    assert!(status.ready);
    assert_eq!(status.indexed_documents, 2);
    let mut expected_ids = vec![ev1.clone(), ev2.clone()]; expected_ids.sort();
    assert_eq!(status.indexed_evidence_ids, expected_ids);

    // Missing derived index: drop only index rows, evidence untouched, next search rebuilds.
    assert!(env.core.drop_search_index(&env.media_id).unwrap());
    assert_eq!(env.core.search_index_status(&env.media_id).unwrap().state, "missing");
    let rebuilt = search(&env, "needle");
    assert_eq!(rebuilt.index.as_ref().unwrap().rebuild_reason.as_deref(), Some("missing"));
    assert_eq!(rebuilt.hits, baseline.hits);

    // Corrupt derived FTS content: detected and rebuilt from authoritative evidence.
    db(&env).execute("UPDATE media_search_fts SET tokens = 'tampered tokens' WHERE evidence_id = ?1", [&ev1]).unwrap();
    let corrupt = env.core.search_index_status(&env.media_id).unwrap();
    assert_eq!(corrupt.state, "corrupt");
    assert_eq!(corrupt.reason.as_deref(), Some("index-token-content-mismatch"));
    let recovered = search(&env, "needle");
    assert_eq!(recovered.index.as_ref().unwrap().rebuild_reason.as_deref(), Some("corrupt"));
    assert_eq!(recovered.hits, baseline.hits);

    // Version mismatch of the derived index metadata triggers a rebuild.
    db(&env).execute("UPDATE media_search_index_meta SET index_version = '1' WHERE media_id = ?1", [&env.media_id]).unwrap();
    let stale = env.core.search_index_status(&env.media_id).unwrap();
    assert_eq!(stale.state, "stale");
    assert_eq!(stale.reason.as_deref(), Some("index-version-mismatch"));
    let reversioned = search(&env, "needle");
    assert_eq!(reversioned.index.as_ref().unwrap().rebuild_reason.as_deref(), Some("version_mismatch"));
    assert_eq!(reversioned.hits, baseline.hits);

    // Explicit rebuild returns a ready status and the same ranked output.
    let explicit = env.core.rebuild_search_index(&env.media_id).unwrap();
    assert!(explicit.rebuilt);
    assert_eq!(explicit.state, "ready");
    assert_eq!(search(&env, "needle").hits, baseline.hits);

    // Consistency check finds the missing index; repair rebuilds the derived index only.
    env.core.drop_search_index(&env.media_id).unwrap();
    let report = env.core.search_consistency_check().unwrap();
    assert!(!report.healthy);
    assert!(report.issues.iter().any(|issue| issue == "search_index_missing"));
    let repaired = env.core.search_consistency_repair().unwrap();
    assert!(repaired.rebuilt_indexes.contains(&env.media_id));
    let after_repair_report = env.core.search_consistency_check().unwrap(); assert!(after_repair_report.healthy, "{after_repair_report:?}");
    assert_eq!(search(&env, "needle").hits, baseline.hits);

    let after = db(&env).query_row("SELECT count(*) FROM media_evidence WHERE media_id=?1", [&env.media_id], |row| row.get::<_, i64>(0)).unwrap();
    assert_eq!(before, after, "derived index maintenance never changes authoritative evidence");
}

#[test]
fn speaker_label_and_modality_filters_apply_before_ranking_and_report_their_own_coverage() {
    let env = setup();
    let ev1 = transcript(&env, 0, 1000, "Apollo 全文检索 alpha");
    let _ev2 = transcript(&env, 1000, 2000, "Apollo 全文检索 beta");
    let label_ev = sound_label(&env, 2000, 3000, "Music");
    let conn = db(&env);
    insert_coverage(&conn, &env, "speech", 0, env.duration_ms, "local_speech_segments:fake:1");
    insert_coverage(&conn, &env, "music", 2000, 3000, "tag_window_sampled:fake:1");
    insert_coverage(&conn, &env, "speaker", 0, env.duration_ms, "diarization:fake:1");
    drop(conn);
    env.core.append_evidence(AppendEvidence {
        media_id: env.media_id.clone(), stream_id: env.stream_id.clone(), modality: "alignment".into(), kind: "speaker_alignment".into(),
        timing: EvidenceTiming::Interval { start_ms: 0, end_ms: 1000 }, text: None,
        payload: json!({"transcriptEvidenceId": ev1, "diarizationJobId": "job-1", "status": "assigned", "speakerId": "SPEAKER_01", "speakerIds": ["SPEAKER_01"], "turnEvidenceIds": ["turn-1"], "method": "time_overlap_v1", "confidence": 0.9, "reason": null}),
        confidence: 0.9, basis: "inferred".into(), analyzer_id: "fake-diarizer".into(), analyzer_version: "1".into(), analyzer_model: None, run_id: "run-d".into(), params_hash: "2".repeat(64),
    }).unwrap();

    let filtered = env.core.search(MediaSearchRequest { media_id: env.media_id.clone(), query: "Apollo".into(), range: None, modalities: None, speaker_id: Some("SPEAKER_01".into()), label: None, limit: None, max_chars: None, mode: None }, base_ctx("spk-1")).unwrap();
    assert_eq!(filtered.returned, 1);
    assert_eq!(filtered.hits[0].evidence_id, ev1);
    assert_eq!(filtered.hits[0].speaker_id.as_deref(), Some("SPEAKER_01"));
    let sc = filtered.speaker_coverage.as_ref().unwrap();
    assert!(sc.complete);
    assert!(filtered.speaker_coverage_statement.as_deref().unwrap().contains("Returned hits have a non-conflicting anonymous speaker alignment"));
    assert_eq!(filtered.coverage_unknown, Some(false));

    let unknown = env.core.search(MediaSearchRequest { media_id: env.media_id.clone(), query: "Apollo".into(), range: None, modalities: None, speaker_id: Some("SPEAKER_09".into()), label: None, limit: None, max_chars: None, mode: None }, base_ctx("spk-2")).unwrap();
    assert_eq!(unknown.status, MediaSearchStatus::NoHits);
    assert!(unknown.speaker_coverage_statement.as_deref().unwrap().contains("No hits for this anonymous-speaker filter"));
    let bad_speaker = env.core.search(MediaSearchRequest { media_id: env.media_id.clone(), query: "Apollo".into(), range: None, modalities: None, speaker_id: Some("Alice".into()), label: None, limit: None, max_chars: None, mode: None }, base_ctx("spk-bad")).unwrap_err();
    assert_eq!(bad_speaker.code, DomainErrorCode::MediaInvalidInput);

    // Speaker modality filter only returns assigned transcripts; unassigned ev2 is excluded before ranking.
    let speaker_modality = env.core.search(MediaSearchRequest { media_id: env.media_id.clone(), query: "Apollo".into(), range: None, modalities: Some(vec!["speaker".into()]), speaker_id: None, label: None, limit: None, max_chars: None, mode: None }, base_ctx("spk-mod")).unwrap();
    assert_eq!(speaker_modality.hits.iter().map(|hit| hit.evidence_id.clone()).collect::<Vec<_>>(), vec![ev1.clone()]);

    // Label filter is exact-normalized and applies only to sound/music label evidence.
    let labelled = env.core.search(MediaSearchRequest { media_id: env.media_id.clone(), query: "music".into(), range: None, modalities: None, speaker_id: None, label: Some("Music".into()), limit: None, max_chars: None, mode: None }, base_ctx("label-1")).unwrap();
    assert_eq!(labelled.returned, 1);
    assert_eq!(labelled.hits[0].evidence_id, label_ev);
    assert_eq!(labelled.hits[0].modality, "audio_event");
    assert_eq!(labelled.hits[0].label.as_deref(), Some("Music"));
    let labelled_miss = env.core.search(MediaSearchRequest { media_id: env.media_id.clone(), query: "Apollo".into(), range: None, modalities: None, speaker_id: None, label: Some("music".into()), limit: None, max_chars: None, mode: None }, base_ctx("label-2")).unwrap();
    assert_eq!(labelled_miss.status, MediaSearchStatus::NoHits);
    let bad_combo = env.core.search(MediaSearchRequest { media_id: env.media_id.clone(), query: "Apollo".into(), range: None, modalities: Some(vec!["transcript".into()]), speaker_id: None, label: Some("music".into()), limit: None, max_chars: None, mode: None }, base_ctx("label-3")).unwrap_err();
    assert_eq!(bad_combo.code, DomainErrorCode::MediaInvalidInput);
}

fn embedding_model(dimension: u32) -> MediaEmbeddingModelInfo {
    let mut model = MediaEmbeddingModelInfo {
        id: "fake-embed".into(), version: "1".into(), model: "fake-model".into(), model_version: "v1".into(),
        model_sha256: None, dimension, text_version: "text-v1".into(), dtype: "q8".into(), provider: "fake".into(), backend: "cpu".into(),
        batch_size: 4, embedding_key: String::new(),
    };
    model.embedding_key = media_embedding_identity_key(&model);
    model
}

#[test]
fn semantic_and_hybrid_search_use_the_embedding_identity_space_and_degrade_to_lexical() {
    let env = setup();
    let ev1 = transcript(&env, 0, 1000, "Apollo mission planning notes");
    let ev2 = transcript(&env, 1000, 2000, "lunch menu for the team");
    let ev3 = transcript(&env, 2000, 3000, "Apollo launch checklist");
    insert_coverage(&db(&env), &env, "speech", 0, env.duration_ms, "local_speech_segments:fake:1");
    let model = embedding_model(4);

    // No embedding query supplied: explicit lexical-only degradation, never a silent hallucination.
    let degraded = env.core.search(MediaSearchRequest { media_id: env.media_id.clone(), query: "Apollo".into(), range: None, modalities: None, speaker_id: None, label: None, limit: None, max_chars: None, mode: Some(MediaSearchMode::Semantic) }, base_ctx("sem-0")).unwrap();
    assert_eq!(degraded.effective_mode, MediaSearchMode::Lexical);
    assert_eq!(degraded.degraded, vec!["embedding_not_configured".to_string()]);
    assert_eq!(degraded.returned, 2);

    // Store vectors for the expected embedding documents under the full identity key.
    let stored = env.core.put_embedding_vectors(&env.media_id, &model, &[(ev1.clone(), vec![1.0, 0.0, 0.0, 0.0]), (ev2.clone(), vec![0.0, 1.0, 0.0, 0.0]), (ev3.clone(), vec![1.0, 0.0, 0.0, 0.0])]).unwrap();
    assert_eq!(stored.indexed_documents, 3);

    let query = SearchEmbeddingQuery { model: model.clone(), query_vector: vec![0.0, 1.0, 0.0, 0.0] };
    let semantic = env.core.search_with_embedding(MediaSearchRequest { media_id: env.media_id.clone(), query: "zzz".into(), range: None, modalities: None, speaker_id: None, label: None, limit: None, max_chars: None, mode: Some(MediaSearchMode::Semantic) }, base_ctx("sem-1"), Some(&query)).unwrap();
    assert_eq!(semantic.status, MediaSearchStatus::Ok);
    assert_eq!(semantic.returned, 1);
    assert_eq!(semantic.hits[0].evidence_id, ev2);
    assert_eq!(semantic.hits[0].semantic_cosine, Some(1.0));
    assert_eq!(semantic.hits[0].lexical_score, None);
    assert_eq!(semantic.retrieval.as_ref().unwrap().effective_mode, MediaSearchMode::Semantic);
    assert_eq!(semantic.embedding_index.as_ref().unwrap().state, "ready");

    // Hybrid fuses lexical and semantic scores with the documented weights.
    let hybrid = env.core.search_with_embedding(MediaSearchRequest { media_id: env.media_id.clone(), query: "Apollo".into(), range: None, modalities: None, speaker_id: None, label: None, limit: None, max_chars: None, mode: Some(MediaSearchMode::Hybrid) }, base_ctx("sem-2"), Some(&query)).unwrap();
    assert_eq!(hybrid.retrieval.as_ref().unwrap().effective_mode, MediaSearchMode::Hybrid);
    assert_eq!(hybrid.retrieval.as_ref().unwrap().weights.as_ref().unwrap().lexical, 0.65);
    assert_eq!(hybrid.retrieval.as_ref().unwrap().weights.as_ref().unwrap().semantic, 0.35);
    assert_eq!(hybrid.returned, 3);
    assert_eq!(hybrid.hits[0].evidence_id, ev1);
    assert!(hybrid.hits.iter().any(|hit| hit.semantic_score.is_some()));
    assert_eq!(hybrid.hits.iter().find(|hit| hit.evidence_id == ev2).unwrap().lexical_score, None);

    // Another dimension/identity is a different vector space: degraded, not mixed.
    let mut other = embedding_model(4);
    other.text_version = "text-v2".into();
    other.embedding_key = media_embedding_identity_key(&other);
    let other_query = SearchEmbeddingQuery { model: other, query_vector: vec![0.0, 1.0, 0.0, 0.0] };
    let mixed = env.core.search_with_embedding(MediaSearchRequest { media_id: env.media_id.clone(), query: "Apollo".into(), range: None, modalities: None, speaker_id: None, label: None, limit: None, max_chars: None, mode: Some(MediaSearchMode::Semantic) }, base_ctx("sem-3"), Some(&other_query)).unwrap();
    assert_eq!(mixed.effective_mode, MediaSearchMode::Lexical);
    assert_eq!(mixed.degraded, vec!["embedding_index_unavailable".to_string()]);

    // A query vector with the wrong dimension is invalid output, not silently used.
    let wrong_vec = SearchEmbeddingQuery { model: model.clone(), query_vector: vec![1.0, 0.0] };
    let invalid = env.core.search_with_embedding(MediaSearchRequest { media_id: env.media_id.clone(), query: "Apollo".into(), range: None, modalities: None, speaker_id: None, label: None, limit: None, max_chars: None, mode: Some(MediaSearchMode::Semantic) }, base_ctx("sem-4"), Some(&wrong_vec)).unwrap();
    assert_eq!(invalid.degraded, vec!["embedding_invalid_output".to_string()]);

    assert!(env.core.drop_embedding_index(&env.media_id).unwrap());
    let after_drop = env.core.search_with_embedding(MediaSearchRequest { media_id: env.media_id.clone(), query: "Apollo".into(), range: None, modalities: None, speaker_id: None, label: None, limit: None, max_chars: None, mode: Some(MediaSearchMode::Semantic) }, base_ctx("sem-5"), Some(&query)).unwrap();
    assert_eq!(after_drop.effective_mode, MediaSearchMode::Lexical);
}
