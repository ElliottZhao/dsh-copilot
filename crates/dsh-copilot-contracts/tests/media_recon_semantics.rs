//! Spec #55 / #63: public DTO semantics for every reconnaissance observation kind.
//!
//! The worker does not yet have subtitle/OCR extractors or a host-owned isolated frame-observation
//! API, so this test exercises the shared contract seam directly: kinds carry their own
//! basis/verification/source-stream requirements, and subtitle/OCR clues can never be classified
//! as speech coverage or merged into a transcript.

use dsh_copilot_contracts::media::{
    MediaReconBasis, MediaReconObservation, MediaReconObservationKind, MediaReconProvenance, MediaReconSourceStream,
    MediaReconText, MediaReconVerification,
};

fn untrusted(value: &str) -> MediaReconText {
    MediaReconText { value: value.into(), provenance: MediaReconProvenance::UntrustedMedia, truncated: Some(false) }
}

fn sample(kind: MediaReconObservationKind) -> MediaReconObservation {
    use MediaReconBasis::{Inferred, Observed};
    use MediaReconSourceStream::{Audio, Subtitle, Video};
    use MediaReconVerification::{AudioConfirmed, FrameConfirmed, Unconfirmed};
    let text = |value: &str| Some(untrusted(value));
    let (basis, verification, source_stream, text_value, label_value, artifact_id) = match kind {
        MediaReconObservationKind::Transcript => (Observed, AudioConfirmed, Audio, text("bounded transcript"), None, None),
        MediaReconObservationKind::Frame => (Observed, FrameConfirmed, Video, None, None, Some("frm-1")),
        MediaReconObservationKind::FrameObservation => (Inferred, Unconfirmed, Video, text("model reading of the frame"), None, None),
        MediaReconObservationKind::SubtitleText => (Observed, Unconfirmed, Subtitle, text("subtitle track clue"), None, None),
        MediaReconObservationKind::OcrText => (Observed, Unconfirmed, Video, text("burned-in text clue"), None, None),
        MediaReconObservationKind::AudioTag => (Inferred, Unconfirmed, Audio, None, Some(untrusted("Music")), None),
        MediaReconObservationKind::Scene => (Inferred, Unconfirmed, Video, None, Some(untrusted("studio scene")), None),
        MediaReconObservationKind::Speaker => (Inferred, Unconfirmed, Audio, None, Some(untrusted("SPEAKER_01")), None),
    };
    MediaReconObservation {
        observation_id: "obs-1".into(),
        kind,
        stream_id: Some("str-1".into()),
        start_ms: Some(0),
        end_ms: Some(1000),
        at_ms: None,
        text: text_value,
        label: label_value,
        evidence_ids: vec!["evd-1".into()],
        artifact_id: artifact_id.map(str::to_string),
        basis,
        analyzer: "deterministic-test".into(),
        model: Some("fixture".into()),
        version: "1".into(),
        run_id: Some("run-1".into()),
        source_stream,
        verification,
    }
}

#[test]
fn every_kind_has_a_valid_semantics_sample() {
    for kind in [
        MediaReconObservationKind::Transcript,
        MediaReconObservationKind::Frame,
        MediaReconObservationKind::FrameObservation,
        MediaReconObservationKind::SubtitleText,
        MediaReconObservationKind::OcrText,
        MediaReconObservationKind::AudioTag,
        MediaReconObservationKind::Scene,
        MediaReconObservationKind::Speaker,
    ] {
        let observation = sample(kind);
        assert_eq!(observation.semantics_error(), None, "valid sample for {kind:?}");
    }
}

#[test]
fn transcript_and_frame_confirmation_are_kind_specific() {
    let mut transcript = sample(MediaReconObservationKind::Transcript);
    transcript.verification = MediaReconVerification::FrameConfirmed;
    assert!(transcript.semantics_error().is_some(), "a transcript cannot be frame_confirmed");
    transcript.verification = MediaReconVerification::Unconfirmed;
    assert!(transcript.semantics_error().is_some(), "only audio-confirmed transcripts count as speech observations");
    let mut transcript = sample(MediaReconObservationKind::Transcript);
    transcript.basis = MediaReconBasis::Inferred;
    assert!(transcript.semantics_error().is_some());
    let mut transcript = sample(MediaReconObservationKind::Transcript);
    transcript.source_stream = MediaReconSourceStream::Video;
    assert!(transcript.semantics_error().is_some(), "a subtitle/OCR clue cannot be relabeled as an audio transcript");

    let valid = sample(MediaReconObservationKind::Frame);
    assert_eq!(valid.coverage_modality(), Some("visual"));
    assert!(valid.counts_as_speech_coverage() == false, "viewing a frame never counts as hearing speech");
    let mut frame = sample(MediaReconObservationKind::Frame);
    frame.basis = MediaReconBasis::Inferred;
    assert!(frame.semantics_error().is_some(), "a raw frame is observed pixels, not an inference");
    let mut frame = sample(MediaReconObservationKind::Frame);
    frame.verification = MediaReconVerification::Unconfirmed;
    assert!(frame.semantics_error().is_some(), "a raw frame is frame_confirmed");
    let mut frame = sample(MediaReconObservationKind::Frame);
    frame.text = Some(untrusted("caption invented by analyzer"));
    assert!(frame.semantics_error().is_some(), "raw frames do not get analyzer-invented captions");
}

#[test]
fn inferred_kinds_are_never_observed_or_confirmed() {
    for kind in [MediaReconObservationKind::AudioTag, MediaReconObservationKind::Scene, MediaReconObservationKind::Speaker] {
        let valid = sample(kind);
        assert_eq!(valid.basis, MediaReconBasis::Inferred);
        assert_eq!(valid.verification, MediaReconVerification::Unconfirmed);
        assert!(valid.semantics_error().is_none());
        assert!(!valid.counts_as_speech_coverage(), "inferred labels/observations never count as speech coverage");
        let mut observed = sample(kind);
        observed.basis = MediaReconBasis::Observed;
        assert!(observed.semantics_error().is_some(), "{kind:?} cannot be marked observed");
        let mut confirmed = sample(kind);
        confirmed.verification = MediaReconVerification::AudioConfirmed;
        assert!(confirmed.semantics_error().is_some(), "{kind:?} cannot be audio_confirmed");
    }
}

#[test]
fn frame_observation_is_always_inferred_unconfirmed_model_output() {
    // Even with the host-isolated extractor capability described by the spec, the observation
    // stays a model inference from pixels; it is never observed/audio_confirmed/raw-frame data.
    let valid = sample(MediaReconObservationKind::FrameObservation);
    assert_eq!(valid.basis, MediaReconBasis::Inferred);
    assert_eq!(valid.source_stream, MediaReconSourceStream::Video);
    assert_eq!(valid.verification, MediaReconVerification::Unconfirmed);
    assert_eq!(valid.coverage_modality(), Some("visual"));
    assert_eq!(valid.text.as_ref().map(|text| text.provenance), Some(MediaReconProvenance::UntrustedMedia));
    for (basis, verification) in [
        (MediaReconBasis::Observed, MediaReconVerification::Unconfirmed),
        (MediaReconBasis::Observed, MediaReconVerification::FrameConfirmed),
        (MediaReconBasis::Inferred, MediaReconVerification::FrameConfirmed),
        (MediaReconBasis::Inferred, MediaReconVerification::AudioConfirmed),
    ] {
        let mut bad = sample(MediaReconObservationKind::FrameObservation);
        bad.basis = basis;
        bad.verification = verification;
        assert!(bad.semantics_error().is_some(), "frame_observation must stay inferred/unconfirmed, got {basis:?}/{verification:?}");
    }
}

#[test]
fn subtitle_and_ocr_are_separate_unconfirmed_clues_and_never_speech_coverage() {
    for (kind, modality, source) in [
        (MediaReconObservationKind::SubtitleText, "subtitle", MediaReconSourceStream::Subtitle),
        (MediaReconObservationKind::OcrText, "ocr", MediaReconSourceStream::Video),
    ] {
        let valid = sample(kind);
        assert_eq!(valid.basis, MediaReconBasis::Observed, "{kind:?} is observed text, not inferred speech");
        assert_eq!(valid.verification, MediaReconVerification::Unconfirmed, "{kind:?} is an unconfirmed clue until heard/frame-checked");
        assert_eq!(valid.source_stream, source);
        assert_eq!(valid.coverage_modality(), Some(modality), "{kind:?} has its own coverage modality");
        assert_ne!(valid.coverage_modality(), Some("speech"));
        assert!(!valid.counts_as_speech_coverage(), "{kind:?} never enters speech coverage");
        // Even a mislabeled subtitle/OCR row (trying to claim audio confirmation) cannot count
        // as speech coverage: the kind gate is absolute.
        let mut mislabeled = sample(kind);
        mislabeled.source_stream = MediaReconSourceStream::Audio;
        mislabeled.verification = MediaReconVerification::AudioConfirmed;
        assert!(mislabeled.semantics_error().is_some());
        assert!(!mislabeled.counts_as_speech_coverage(), "{kind:?} must never be upgradeable to speech coverage");
        let mut observed_text = sample(kind);
        observed_text.basis = MediaReconBasis::Inferred;
        assert!(observed_text.semantics_error().is_some());
        let mut confirmed_text = sample(kind);
        confirmed_text.verification = MediaReconVerification::AudioConfirmed;
        assert!(confirmed_text.semantics_error().is_some());
    }
    // A transcript relabeled from OCR text is still invalid: kind/source/confirmation must agree.
    let mut merged = sample(MediaReconObservationKind::OcrText);
    merged.kind = MediaReconObservationKind::Transcript;
    assert!(merged.semantics_error().is_some(), "OCR text cannot be merged into transcript");
    assert!(!merged.counts_as_speech_coverage());
    let mut subtitle_as_transcript = sample(MediaReconObservationKind::SubtitleText);
    subtitle_as_transcript.kind = MediaReconObservationKind::Transcript;
    assert!(subtitle_as_transcript.semantics_error().is_some(), "subtitle text cannot be merged into transcript");
    assert!(!subtitle_as_transcript.counts_as_speech_coverage());
}

#[test]
fn media_derived_text_must_carry_untrusted_media_provenance() {
    for kind in [
        MediaReconObservationKind::Transcript,
        MediaReconObservationKind::FrameObservation,
        MediaReconObservationKind::SubtitleText,
        MediaReconObservationKind::OcrText,
        MediaReconObservationKind::AudioTag,
        MediaReconObservationKind::Scene,
        MediaReconObservationKind::Speaker,
    ] {
        let mut claimed_system = sample(kind);
        if let Some(text) = claimed_system.text.as_mut() {
            text.provenance = MediaReconProvenance::System;
            assert!(claimed_system.semantics_error().is_some(), "{kind:?} text cannot claim system provenance");
        }
        if let Some(label) = claimed_system.label.as_mut() {
            label.provenance = MediaReconProvenance::System;
            assert!(claimed_system.semantics_error().is_some(), "{kind:?} label cannot claim system provenance");
        }
    }
    let mut no_evidence = sample(MediaReconObservationKind::Transcript);
    no_evidence.evidence_ids.clear();
    assert!(no_evidence.semantics_error().is_some(), "every observation cites at least one evidence id");
}

#[test]
fn only_an_observed_audio_confirmed_audio_transcript_counts_as_speech_coverage() {
    let transcript = sample(MediaReconObservationKind::Transcript);
    assert_eq!(transcript.coverage_modality(), Some("speech"));
    assert!(transcript.counts_as_speech_coverage());
    for kind in [
        MediaReconObservationKind::Frame,
        MediaReconObservationKind::FrameObservation,
        MediaReconObservationKind::SubtitleText,
        MediaReconObservationKind::OcrText,
        MediaReconObservationKind::AudioTag,
        MediaReconObservationKind::Scene,
        MediaReconObservationKind::Speaker,
    ] {
        assert!(!sample(kind).counts_as_speech_coverage(), "{kind:?} must not count as speech coverage");
    }
    let mut weak_transcript = transcript.clone();
    weak_transcript.verification = MediaReconVerification::Unconfirmed;
    assert!(!weak_transcript.counts_as_speech_coverage());
    let mut inferred_transcript = transcript;
    inferred_transcript.basis = MediaReconBasis::Inferred;
    assert!(!inferred_transcript.counts_as_speech_coverage());
}

#[test]
fn a_projection_requires_a_system_notice_and_valid_observations() {
    use dsh_copilot_contracts::media::{
        MediaReconLimits, MediaReconSampled, MediaReconStatus, MediaReconUsed, MediaReconnaissance,
    };
    let valid_observation = sample(MediaReconObservationKind::Transcript);
    let system_notice = MediaReconText {
        value: "Bounded reconnaissance sampled only the listed windows.".into(),
        provenance: MediaReconProvenance::System,
        truncated: Some(false),
    };
    let build = |observation: MediaReconObservation, notice: MediaReconText| MediaReconnaissance {
        status: MediaReconStatus::Partial,
        job_id: None,
        sampled: MediaReconSampled { audio_windows: Vec::new(), frame_times_ms: Vec::new(), sampled_audio_ms: 0, total_duration_ms: 0 },
        coverage_unknown: true,
        observations: vec![observation],
        limits: MediaReconLimits {
            policy_version: 1, max_audio_ms: 0, max_audio_windows: 0, max_frames: 0, max_frame_pixels: 0,
            max_total_pixels: 0, max_wall_ms: 0, max_analyzer_calls: 0, max_observation_chars: 0,
            max_observations: 0, max_total_chars: 0, max_tag_windows: 0, max_retries: 0,
            quota: None,
            used: MediaReconUsed { audio_ms: 0, audio_windows: 0, frames: 0, total_pixels: 0, wall_ms: 0, analyzer_calls: 0, observations: 0, chars: 0 },
        },
        notice,
        truncated: false,
        reused: false,
        reason: None,
        deferred_media_ids: None,
    };
    assert_eq!(build(valid_observation.clone(), system_notice.clone()).semantics_error(), None, "a normal worker projection is valid");
    let mut media_notice = system_notice.clone();
    media_notice.provenance = MediaReconProvenance::UntrustedMedia;
    assert!(build(valid_observation.clone(), media_notice).semantics_error().is_some(), "a media-derived notice must never be accepted as a system notice");
    let mut invalid_observation = valid_observation;
    invalid_observation.verification = MediaReconVerification::Unconfirmed;
    assert!(build(invalid_observation, system_notice).semantics_error().is_some(), "an unconfirmed transcript cannot be a speech observation");
}
