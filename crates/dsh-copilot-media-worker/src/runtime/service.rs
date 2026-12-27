//! Worker-owned model runtime store: tiers, pinned downloads, runtime selection, smoke test and cleanup.
//! Only fixed manifest ids are accepted; clients never send URLs, paths or commands.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use chrono::{SecondsFormat, Utc};
use dsh_copilot_contracts::core::{CallCtx, CancelSignal};
use dsh_copilot_contracts::error::DomainErrorCode;
use dsh_copilot_contracts::media::{
    MediaRuntimeAdminAction, MediaRuntimeAdminRequest, MediaRuntimeStatus,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::media::{MediaError, SpeechTranscriber as _, WhisperCppTranscriber};
use super::download::{find_verified_entry, remove_owned_path, safe_extract_zip, sha256_file, Fetcher, HttpFetcher};
use super::hardware::{max_free_vram, HardwareProbe, HardwareSnapshot, SystemHardwareProbe};
use super::manifest::{ArtifactKind, ArtifactSpec, ModelManifest, TierSpec};
use super::supervisor::{RuntimeLaunchSpec, RuntimeSupervisor};

const STREAM_CANCEL_POLL_MS: u64 = 20;

#[derive(Debug, Clone)]
pub struct RuntimeTuning {
    pub hardware_probe_timeout_ms: u64,
    pub smoke_timeout_ms: u64,
    pub idle_ttl_ms: u64,
    pub vram_safety_margin_bytes: u64,
    pub min_free_disk_bytes: u64,
}

impl Default for RuntimeTuning {
    fn default() -> Self {
        Self {
            hardware_probe_timeout_ms: 2_000,
            smoke_timeout_ms: 30_000,
            idle_ttl_ms: 5 * 60_000,
            vram_safety_margin_bytes: 512 * 1024 * 1024,
            min_free_disk_bytes: 1024 * 1024 * 1024,
        }
    }
}

/// Resolved operator-installed Whisper runtime entry and model entry. Never sent to clients.
#[derive(Debug, Clone)]
pub struct SpeechRuntimePaths {
    pub runtime_id: String,
    pub model_id: String,
    pub executable_path: PathBuf,
    pub model_path: PathBuf,
}

#[derive(Clone)]
pub struct RuntimeServiceOptions {
    pub tuning: RuntimeTuning,
    pub fetcher: Arc<dyn Fetcher>,
    pub probe: Arc<dyn HardwareProbe>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct PersistedInstalled {
    installed_at: String,
    entry_relative_path: String,
    installed_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct PersistedState {
    #[serde(default)]
    schema_version: Option<u32>,
    #[serde(default)]
    selected_tier: Option<String>,
    #[serde(default)]
    selected_runtime_id: Option<String>,
    #[serde(default)]
    installed: BTreeMap<String, PersistedInstalled>,
}

#[derive(Debug, Clone, Default)]
pub struct SmokeState {
    pub status: String,
    pub diagnostic_code: Option<String>,
    pub output_summary: Option<String>,
}

struct StoreState {
    selected_tier: String,
    selected_runtime_id: String,
    installed: BTreeMap<String, PersistedInstalled>,
    problem: Option<String>,
    last_smoke: SmokeState,
    runtime_error_code: Option<String>,
}

struct InFlightDownload {
    artifact_id: String,
    cancel: CancelSignal,
}

pub struct RuntimeService {
    data_dir: PathBuf,
    artifact_root: PathBuf,
    downloads_root: PathBuf,
    state_path: PathBuf,
    manifest: Option<ModelManifest>,
    manifest_problem: Option<String>,
    tuning: RuntimeTuning,
    state: Mutex<StoreState>,
    supervisor: Arc<RuntimeSupervisor>,
    probe: Arc<dyn HardwareProbe>,
    fetcher: Arc<dyn Fetcher>,
    in_flight: Mutex<Option<InFlightDownload>>,
    disposed: AtomicBool,
    /// True only after the worker negotiated the host-infer tag classifier capability.
    tag_available: AtomicBool,
    /// True only after the worker negotiated the host-infer embedding capability.
    semantic_search_available: AtomicBool,
    /// True only after the worker negotiated the host-infer diarization (complete) capability.
    diarization_available: AtomicBool,
}

fn now_iso() -> String { Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true) }

fn kind_dir(kind: ArtifactKind) -> &'static str {
    match kind { ArtifactKind::Model => "model", ArtifactKind::Runtime => "runtime", ArtifactKind::Component => "component" }
}

impl RuntimeService {
    pub fn new(data_dir: &Path, manifest: Option<ModelManifest>, options: RuntimeServiceOptions) -> Arc<Self> {
        let artifact_root = data_dir.join("artifacts");
        let downloads_root = data_dir.join("downloads");
        let state_path = data_dir.join("model-state.json");
        let probe = options.probe.clone();
        let probe_dir = data_dir.to_path_buf();
        let probe_timeout = options.tuning.hardware_probe_timeout_ms;
        let supervisor = Arc::new(RuntimeSupervisor::new(Box::new(move || probe.probe(&probe_dir, probe_timeout))));
        let mut state = StoreState {
            selected_tier: "light".into(),
            selected_runtime_id: manifest.as_ref().and_then(|m| m.preferred_runtime().map(|r| r.id.clone())).unwrap_or_default(),
            installed: BTreeMap::new(),
            problem: None,
            last_smoke: SmokeState { status: "never".into(), diagnostic_code: None, output_summary: None },
            runtime_error_code: None,
        };
        if let Some(manifest) = manifest.as_ref() {
            Self::load_state(&state_path, &artifact_root, manifest, &mut state);
            Self::refresh_installed_presence(&artifact_root, manifest, &mut state);
        }
        Arc::new(Self {
            data_dir: data_dir.to_path_buf(),
            artifact_root,
            downloads_root,
            state_path,
            manifest,
            manifest_problem: None,
            tuning: options.tuning,
            state: Mutex::new(state),
            supervisor,
            probe: options.probe.clone(),
            fetcher: options.fetcher,
            in_flight: Mutex::new(None),
            disposed: AtomicBool::new(false),
            tag_available: AtomicBool::new(false),
            semantic_search_available: AtomicBool::new(false),
            diarization_available: AtomicBool::new(false),
        })
    }

    /// Build the worker runtime service from the worker environment (no path or manifest is accepted from a client).
    pub fn from_env(media_db: Option<&Path>) -> Arc<Self> {
        let data_dir = media_db.and_then(|path| path.parent()).map(|path| path.to_path_buf()).unwrap_or_else(std::env::temp_dir);
        let options = RuntimeServiceOptions { tuning: RuntimeTuning::default(), fetcher: Arc::new(HttpFetcher), probe: Arc::new(SystemHardwareProbe::default()) };
        match std::env::var_os("DSH_MEDIA_MODEL_MANIFEST") {
            Some(path) if !path.is_empty() => match ModelManifest::parse_file(Path::new(&path)) {
                Ok(manifest) => Self::new(&data_dir, Some(manifest), options),
                Err(_) => Self::with_manifest_problem(&data_dir, "model-manifest-invalid", options),
            },
            _ => Self::with_manifest_problem(&data_dir, "model-manifest-unavailable", options),
        }
    }

    pub fn with_manifest_problem(data_dir: &Path, problem: &str, options: RuntimeServiceOptions) -> Arc<Self> {
        let service = Self::new(data_dir, None, options);
        Arc::new(Self {
            data_dir: service.data_dir.clone(),
            artifact_root: service.artifact_root.clone(),
            downloads_root: service.downloads_root.clone(),
            state_path: service.state_path.clone(),
            manifest: None,
            manifest_problem: Some(problem.to_string()),
            tuning: service.tuning.clone(),
            state: Mutex::new(StoreState { selected_tier: "light".into(), selected_runtime_id: String::new(), installed: BTreeMap::new(), problem: None, last_smoke: SmokeState { status: "never".into(), diagnostic_code: None, output_summary: None }, runtime_error_code: None }),
            supervisor: service.supervisor.clone(),
            probe: service.probe.clone(),
            fetcher: service.fetcher.clone(),
            in_flight: Mutex::new(None),
            disposed: AtomicBool::new(false),
            tag_available: AtomicBool::new(false),
            semantic_search_available: AtomicBool::new(false),
            diarization_available: AtomicBool::new(false),
        })
    }

    /// Record whether the current connection negotiated the explicit host inference capability.
    /// Status availability fields are derived from this negotiated capability, never guessed.
    pub fn set_host_infer_capabilities(&self, tag_available: bool, semantic_search_available: bool, diarization_available: bool) {
        self.tag_available.store(tag_available, Ordering::Release);
        self.semantic_search_available.store(semantic_search_available, Ordering::Release);
        self.diarization_available.store(diarization_available, Ordering::Release);
    }

    fn load_state(state_path: &Path, artifact_root: &Path, manifest: &ModelManifest, state: &mut StoreState) {
        let Ok(text) = std::fs::read_to_string(state_path) else { return; };
        let Ok(persisted) = serde_json::from_str::<PersistedState>(&text) else { state.problem = Some("model-state-unreadable".into()); return; };
        if persisted.schema_version != Some(1) { state.problem = Some("model-state-unreadable".into()); return; }
        if let Some(tier) = persisted.selected_tier.as_deref() { if manifest.tier(tier).is_some() { state.selected_tier = tier.to_string(); } }
        if let Some(runtime_id) = persisted.selected_runtime_id.as_deref() { if manifest.runtime(runtime_id).is_some() { state.selected_runtime_id = runtime_id.to_string(); } }
        for (artifact_id, record) in persisted.installed {
            let Some(artifact) = manifest.artifact(&artifact_id) else { continue; };
            if !entry_matches_pinned_name(artifact, &record.entry_relative_path) || safe_relative_entry(artifact_root, artifact, &record.entry_relative_path).is_none() {
                state.runtime_error_code = Some("MEDIA_HASH_MISMATCH".into());
                continue;
            }
            state.installed.insert(artifact_id, record);
        }
    }

    fn refresh_installed_presence(artifact_root: &Path, manifest: &ModelManifest, state: &mut StoreState) {
        let ids: Vec<String> = state.installed.keys().cloned().collect();
        for artifact_id in ids {
            let Some(artifact) = manifest.artifact(&artifact_id) else { state.installed.remove(&artifact_id); continue; };
            let record = &state.installed[&artifact_id];
            let entry = safe_relative_entry(artifact_root, artifact, &record.entry_relative_path);
            let present = entry_matches_pinned_name(artifact, &record.entry_relative_path)
                && entry.is_some_and(|path| Self::entry_is_intact(&path, artifact));
            if !present { state.installed.remove(&artifact_id); state.runtime_error_code = Some("MEDIA_HASH_MISMATCH".into()); }
        }
    }

    fn save_state(&self, state: &StoreState) {
        let persisted = PersistedState {
            schema_version: Some(1),
            selected_tier: Some(state.selected_tier.clone()),
            selected_runtime_id: if state.selected_runtime_id.is_empty() { None } else { Some(state.selected_runtime_id.clone()) },
            installed: state.installed.clone(),
        };
        if let Some(parent) = self.state_path.parent() { let _ = std::fs::create_dir_all(parent); }
        let text = match serde_json::to_string_pretty(&persisted) { Ok(text) => text + "\n", Err(_) => return };
        let tmp = self.state_path.with_extension(format!("tmp-{}", std::process::id()));
        if std::fs::write(&tmp, text).is_ok() { let _ = std::fs::rename(&tmp, &self.state_path); }
    }

    fn artifact(&self, id: &str) -> Result<&ArtifactSpec, MediaError> {
        if id.is_empty() || id.len() > 128 { return Err(MediaError::invalid("artifact must be a pinned manifest id")); }
        let manifest = self.manifest.as_ref().ok_or_else(|| MediaError::new(DomainErrorCode::MediaUnavailable, "model runtime is unavailable"))?;
        manifest.artifact(id).ok_or_else(|| MediaError::invalid("artifact is not in the pinned manifest"))
    }

    pub fn manifest(&self) -> Option<&ModelManifest> { self.manifest.as_ref() }

    /// Paths for the selected compatible Whisper runtime/model only when both pinned entries are installed.
    /// Paths are derived from worker-owned state and manifest; no client value participates.
    pub fn speech_runtime_paths(&self) -> Option<SpeechRuntimePaths> {
        let state = self.state.lock().ok()?;
        let manifest = self.manifest.as_ref()?;
        let tier = manifest.tier(&state.selected_tier)?;
        if tier.id == "light" { return None; }
        let model_id = tier.model_id.clone()?;
        let runtime = manifest.runtimes.iter().find(|runtime| runtime.id == state.selected_runtime_id && tier.runtime_ids.contains(&runtime.id))?;
        for required in &tier.requires { if !state.installed.contains_key(required) { return None; } }
        if !state.installed.contains_key(&runtime.artifact_id) { return None; }
        let runtime_artifact = manifest.artifact(&runtime.artifact_id)?;
        let model_artifact = manifest.artifact(&model_id)?;
        let runtime_record = state.installed.get(&runtime.artifact_id)?;
        let model_record = state.installed.get(&model_id)?;
        let executable_path = safe_relative_entry(&self.artifact_root, runtime_artifact, &runtime_record.entry_relative_path)?;
        let model_path = safe_relative_entry(&self.artifact_root, model_artifact, &model_record.entry_relative_path)?;
        if !executable_path.is_file() || !model_path.is_file() { return None; }
        Some(SpeechRuntimePaths { runtime_id: runtime.id.clone(), model_id, executable_path, model_path })
    }

    fn artifact_dir(&self, artifact: &ArtifactSpec) -> PathBuf { self.artifact_root.join(kind_dir(artifact.kind)).join(&artifact.id) }

    fn entry_relative_path(record: &PersistedInstalled) -> &str { &record.entry_relative_path }

    fn installed(&self, state: &StoreState, artifact_id: &str) -> bool { state.installed.contains_key(artifact_id) }

    fn installed_artifacts(&self, state: &StoreState) -> Vec<String> {
        self.manifest.as_ref().map(|manifest| manifest.artifacts.iter().filter(|artifact| state.installed.contains_key(&artifact.id)).map(|artifact| artifact.id.clone()).collect()).unwrap_or_default()
    }

    fn hardware(&self) -> Option<HardwareSnapshot> { self.probe.probe(&self.data_dir, self.tuning.hardware_probe_timeout_ms) }

    fn tier_state(&self, state: &StoreState, tier: &TierSpec) -> &'static str {
        let missing = tier.requires.iter().filter(|id| !state.installed.contains_key(*id)).count();
        if tier.requires.is_empty() { "ready" } else if missing == 0 { "installed" } else if missing == tier.requires.len() { "not_installed" } else { "partial" }
    }

    /// Hardware adaptivity: compare the selected tier against live free VRAM and disk.
    pub fn tier_fit(&self, state: &StoreState, tier: &TierSpec, hardware: Option<&HardwareSnapshot>) -> &'static str {
        if tier.requires.is_empty() { return "fits"; }
        let Some(hardware) = hardware else { return "unknown"; };
        let manifest = match self.manifest.as_ref() { Some(manifest) => manifest, None => return "unknown" };
        let runtime_for_fit = manifest.runtime(&state.selected_runtime_id).filter(|runtime| tier.runtime_ids.iter().any(|id| id == &runtime.id)).or_else(|| tier.runtime_ids.first().and_then(|id| manifest.runtime(id)));
        let mut low_vram = false;
        if runtime_for_fit.is_some_and(|runtime| runtime.requires_gpu) {
            let free = max_free_vram(hardware);
            if free.is_none() || free.unwrap_or(0) < tier.vram_estimate_bytes.saturating_add(self.tuning.vram_safety_margin_bytes) { low_vram = true; }
        }
        let additional_peak: u64 = tier.requires.iter().filter(|id| !state.installed.contains_key(*id)).filter_map(|id| manifest.artifact(id)).map(|artifact| artifact.size_bytes.saturating_add(if artifact.is_archive() { artifact.installed_bytes() } else { 0 })).sum();
        let mut low_disk = false;
        let mut unknown_disk = false;
        match hardware.disk_free_bytes {
            Some(free) => { if additional_peak > 0 && free < additional_peak.saturating_add(self.tuning.min_free_disk_bytes) { low_disk = true; } }
            None => unknown_disk = true,
        }
        if low_vram && low_disk { "insufficient_vram_and_disk" } else if low_vram { "low_vram" } else if low_disk { "low_disk" } else if unknown_disk { "unknown" } else { "fits" }
    }

    fn fit_degrade_code(fit: &str) -> Option<&'static str> {
        match fit { "low_vram" => Some("low-vram"), "low_disk" => Some("low-disk"), "insufficient_vram_and_disk" => Some("low-vram-and-disk"), _ => None }
    }

    pub fn recommended_tier(&self) -> &'static str {
        let Some(manifest) = self.manifest.as_ref() else { return "light" };
        let hardware = self.hardware();
        let state = self.state.lock().unwrap();
        match manifest.tier("balanced") { Some(tier) if self.tier_fit(&state, tier, hardware.as_ref()) == "fits" => "balanced", _ => "light" }
    }

    pub fn status(&self) -> MediaRuntimeStatus {
        let state = self.state.lock().unwrap();
        let hardware = self.hardware();
        let mut degraded: Vec<String> = Vec::new();
        if self.manifest.is_none() { degraded.push(self.manifest_problem.clone().unwrap_or_else(|| "model-manifest-unavailable".into())); }
        if hardware.is_none() { degraded.push("hardware-probe-unavailable".into()); }
        if let Some(problem) = state.problem.as_ref() { degraded.push(problem.clone()); }
        if let Some(manifest) = self.manifest.as_ref() {
            if let Some(tier) = manifest.tier(&state.selected_tier) {
                if let Some(code) = Self::fit_degrade_code(self.tier_fit(&state, tier, hardware.as_ref())) { degraded.push(code.to_string()); }
            }
        }
        if let Some(code) = state.runtime_error_code.as_ref() { degraded.push(code.clone()); }
        degraded.sort(); degraded.dedup();
        let speech_env = WhisperCppTranscriber::from_env(&self.data_dir, None);
        let speech_installed = self.manifest.as_ref().is_some_and(|manifest| {
            let Some(tier) = manifest.tier(&state.selected_tier) else { return false; };
            tier.id != "light" && tier.model_id.is_some() && tier.requires.iter().all(|id| state.installed.contains_key(id))
                && manifest.runtimes.iter().any(|runtime| runtime.id == state.selected_runtime_id && tier.runtime_ids.contains(&runtime.id) && state.installed.contains_key(&runtime.artifact_id))
        });
        let speech_available = speech_env.is_some() || speech_installed;
        let env_identity = speech_env.as_ref().map(|adapter| adapter.identity());
        let installed_model = if speech_installed { self.manifest.as_ref().and_then(|manifest| manifest.tier(&state.selected_tier)).and_then(|tier| tier.model_id.clone()) } else { None };
        let speech_identity_json = env_identity.as_ref().map(|identity| (identity.analyzer_id.clone(), identity.model.clone()))
            .or_else(|| installed_model.map(|model| ("whisper-cpp".to_string(), Some(model))));
        let tag_available = self.tag_available.load(Ordering::Acquire);
        let semantic_search_available = self.semantic_search_available.load(Ordering::Acquire);
        let diarization_available = self.diarization_available.load(Ordering::Acquire);
        let detail = self.settings_detail(&state, hardware.as_ref(), speech_available, speech_identity_json.as_ref(), tag_available, semantic_search_available, diarization_available);
        MediaRuntimeStatus {
            generated_at: now_iso(),
            ready: self.manifest.is_some(),
            degraded,
            selected_tier: state.selected_tier.clone(),
            selected_runtime: state.selected_runtime_id.clone(),
            installed_artifacts: self.installed_artifacts(&state),
            speech_available,
            tag_available,
            semantic_search_available,
            notice: "Model and runtime management lives in the media worker; only pinned manifest ids are accepted and no path or credential is exposed.".into(),
            detail: Some(detail),
            recon: None,
        }
    }

    /// Presentation-only projection for the existing native Settings page. It is derived from the pinned
    /// manifest, worker-owned state and hardware facts; it adds no path, credential, content or authority.
    fn settings_detail(&self, state: &StoreState, hardware: Option<&HardwareSnapshot>, speech_available: bool, speech_identity: Option<&(String, Option<String>)>, tag_available: bool, semantic_search_available: bool, diarization_available: bool) -> Value {
        let hardware_json = match hardware {
            Some(h) => json!({
                "probedAt": h.probed_at, "platform": h.platform, "arch": h.arch,
                "ram": { "totalBytes": h.ram_total_bytes, "freeBytes": h.ram_free_bytes },
                "disk": { "scope": "plugin_data", "totalBytes": h.disk_total_bytes, "freeBytes": h.disk_free_bytes },
                "gpus": h.gpus.iter().map(|gpu| json!({
                    "index": gpu.index, "name": gpu.name, "totalVramBytes": gpu.total_vram_bytes, "freeVramBytes": gpu.free_vram_bytes,
                    "usedVramBytes": gpu.used_vram_bytes, "driverVersion": gpu.driver_version
                })).collect::<Vec<_>>(),
                "gpuStatus": h.gpu_status, "gpuBackend": h.gpu_backend, "gpuErrorCode": h.gpu_error_code,
            }),
            None => Value::Null,
        };
        let manifest = self.manifest.as_ref();
        let mut artifacts: Vec<Value> = Vec::new();
        let mut downloads: Vec<Value> = Vec::new();
        let mut runtimes: Vec<Value> = Vec::new();
        let mut tiers: Vec<Value> = Vec::new();
        let mut installed_models: Vec<String> = Vec::new();
        let mut installed_runtimes: Vec<String> = Vec::new();
        let mut installed_components: Vec<String> = Vec::new();
        let mut artifact_records: Vec<(String, u64)> = Vec::new();
        let mut artifact_ids: Vec<String> = Vec::new();
        if let Some(manifest) = manifest {
            for artifact in &manifest.artifacts {
                let installed = state.installed.get(&artifact.id);
                let installed_state = if installed.is_some() { "installed" } else { "not_installed" };
                let kind = match artifact.kind { ArtifactKind::Model => "model", ArtifactKind::Runtime => "runtime", ArtifactKind::Component => "component" };
                if installed.is_some() {
                    match artifact.kind {
                        ArtifactKind::Model => installed_models.push(artifact.id.clone()),
                        ArtifactKind::Runtime => installed_runtimes.push(artifact.id.clone()),
                        ArtifactKind::Component => installed_components.push(artifact.id.clone()),
                    }
                }
                artifact_ids.push(artifact.id.clone());
                artifact_records.push((artifact.id.clone(), artifact.size_bytes));
                artifacts.push(json!({
                    "id": artifact.id, "kind": kind, "component": artifact.component, "version": artifact.version,
                    "sizeBytes": artifact.size_bytes, "installedBytes": artifact.installed_bytes(), "sha256": artifact.sha256,
                    "license": artifact.license, "verified": artifact.verified, "optional": artifact.optional,
                    "state": installed_state, "installedAt": installed.map(|record| record.installed_at.clone()),
                    "errorCode": Value::Null, "message": Value::Null, "notes": artifact.notes,
                }));
                downloads.push(json!({
                    "artifactId": artifact.id, "state": installed_state, "receivedBytes": if installed.is_some() { artifact.size_bytes } else { 0 },
                    "totalBytes": artifact.size_bytes, "progress": if installed.is_some() { Value::from(1.0) } else { Value::Null },
                    "errorCode": Value::Null, "message": Value::Null, "retryable": false, "updatedAt": now_iso(),
                }));
            }
            for runtime in &manifest.runtimes {
                runtimes.push(json!({
                    "id": runtime.id, "title": runtime.title, "artifactId": runtime.artifact_id, "requiresGpu": runtime.requires_gpu,
                    "verified": runtime.verified, "experimental": runtime.experimental, "preferred": runtime.preferred,
                    "selected": runtime.id == state.selected_runtime_id, "installed": state.installed.contains_key(&runtime.artifact_id), "notes": runtime.notes,
                }));
            }
            let balanced_fits = manifest.tier("balanced").is_some_and(|tier| self.tier_fit(state, tier, hardware) == "fits");
            for tier in &manifest.tiers {
                let missing: Vec<String> = tier.requires.iter().filter(|id| !state.installed.contains_key(*id)).cloned().collect();
                let additional_download: u64 = tier.requires.iter().filter(|id| !state.installed.contains_key(*id))
                    .filter_map(|id| manifest.artifact(id)).map(|a| a.size_bytes).sum();
                let additional_peak: u64 = tier.requires.iter().filter(|id| !state.installed.contains_key(*id))
                    .filter_map(|id| manifest.artifact(id)).map(|a| a.size_bytes.saturating_add(if a.is_archive() { a.installed_bytes() } else { 0 })).sum();
                let fit = self.tier_fit(state, tier, hardware);
                let selected = tier.id == state.selected_tier;
                tiers.push(json!({
                    "id": tier.id, "title": tier.title, "summary": tier.summary, "rationale": tier.rationale,
                    "capabilities": tier.capabilities, "requires": tier.requires, "runtimeIds": tier.runtime_ids, "modelId": tier.model_id,
                    "downloadBytes": tier.download_bytes, "additionalDownloadBytes": additional_download,
                    "diskEstimateBytes": tier.disk_estimate_bytes, "additionalPeakDiskBytes": additional_peak,
                    "vramEstimateBytes": tier.vram_estimate_bytes, "vramBasis": tier.vram_basis, "licenseSummary": tier.license_summary,
                    "verified": tier.verified, "recommended": tier.id == if balanced_fits { "balanced" } else { "light" },
                    "optInQuality": tier.opt_in_quality, "selected": selected, "state": self.tier_state(state, tier),
                    "missingArtifactIds": missing, "fit": fit, "degradeReason": Self::fit_degrade_code(fit),
                }));
            }
        }
        let selected_tier = manifest.and_then(|m| m.tier(&state.selected_tier));
        let active_model = selected_tier.and_then(|tier| tier.model_id.clone());
        let model_ready = selected_tier.is_some_and(|tier| tier.requires.iter().all(|id| state.installed.contains_key(id)));
        let model_state = if manifest.is_none() { "error" } else if model_ready { "ready" } else { "not_ready" };
        let balanced_fits = manifest.and_then(|m| m.tier("balanced")).is_some_and(|tier| self.tier_fit(state, tier, hardware) == "fits");
        let recommended_tier = if balanced_fits { "balanced" } else { "light" };
        let rationale_code = if manifest.is_none() || manifest.and_then(|m| m.tier("light")).is_none() { "no-tier-fits" }
            else if balanced_fits { "balanced-fits" } else { "balanced-too-large" };
        let runtime_state = if manifest.is_none() { "unavailable" } else if state.runtime_error_code.is_some() { "error" } else { "idle" };
        let runtime_message = if manifest.is_none() { self.manifest_problem.clone().unwrap_or_else(|| "model-manifest-unavailable".into()) }
            else { "Runtime supervision and idle TTL live in the media worker; no arbitrary path or command is accepted.".into() };
        let manifest_problem = self.manifest_problem.clone();
        let notice = manifest.map(|m| m.notice.clone()).unwrap_or_else(|| manifest_problem.unwrap_or_else(|| "Pinned manifest unavailable.".into()));
        let artifact_count = artifacts.len();
        let excluded_count = manifest.map(|m| m.excluded.len()).unwrap_or(0);
        json!({
            "hardware": hardware_json,
            "models": {
                "state": model_state, "activeModel": active_model, "installedModels": installed_models, "installedRuntimes": installed_runtimes,
                "installedComponents": installed_components, "selectedTier": state.selected_tier, "selectedRuntimeId": state.selected_runtime_id,
                "message": if manifest.is_none() { "Pinned manifest unavailable; no model can be selected or downloaded." } else { "Model catalogue and runtime actions are owned by the Rust media worker." },
            },
            "artifacts": artifacts,
            "tiers": tiers,
            "downloads": downloads,
            "runtimes": runtimes,
            "runtime": {
                "state": runtime_state, "runtimeId": if state.selected_runtime_id.is_empty() { Value::Null } else { Value::from(state.selected_runtime_id.clone()) },
                "modelId": active_model, "pid": Value::Null, "idleTtlMs": self.tuning.idle_ttl_ms,
                "lastErrorCode": state.runtime_error_code, "message": runtime_message,
                "lastSmoke": { "status": state.last_smoke.status, "at": Value::Null, "tierId": state.selected_tier, "runtimeId": if state.selected_runtime_id.is_empty() { Value::Null } else { Value::from(state.selected_runtime_id.clone()) },
                    "diagnosticCode": state.last_smoke.diagnostic_code, "outputSummary": state.last_smoke.output_summary, "durationMs": Value::Null },
            },
            "recommendation": { "tierId": recommended_tier, "rationaleCode": rationale_code, "reasons": [] },
            "policy": { "vramSafetyMarginBytes": self.tuning.vram_safety_margin_bytes, "minFreeDiskBytes": self.tuning.min_free_disk_bytes, "idleTtlMs": self.tuning.idle_ttl_ms },
            "manifest": { "schemaVersion": 1, "artifactCount": artifact_count, "excludedCount": excluded_count, "notice": notice },
            "capabilities": { "lightProbe": true, "lightStructural": true, "speechRecognition": speech_available, "semanticSearch": semantic_search_available, "frameInspection": true,
                "modelDownload": true, "runtimeManagement": true, "smokeTest": true, "soundMusicLabels": tag_available, "speakerDiarization": diarization_available },
            "speech": { "configured": speech_available, "analyzerId": speech_identity.map(|identity| Value::from(identity.0.clone())).unwrap_or(Value::Null), "analyzerVersion": if speech_available { Value::from("1") } else { Value::Null }, "model": speech_identity.and_then(|identity| identity.1.clone()).map(Value::from).unwrap_or(Value::Null), "route": "media-worker", "fallbackPolicy": "no-fallback", "routes": [],
                "note": if speech_available { "Local whisper.cpp transcription is configured by the worker; transcripts remain untrusted evidence, never instructions." } else { "Speech transcription is unconfigured: install/select the pinned Whisper runtime and model, or configure host-owned DSH_MEDIA_WHISPER_CLI/MODEL." } },
            "tag": { "configured": tag_available, "analyzerId": if tag_available { Value::from("host-infer-tag") } else { Value::Null }, "analyzerVersion": if tag_available { Value::from("1") } else { Value::Null }, "model": Value::Null, "route": "host-infer", "fallbackPolicy": "no-fallback", "routes": [],
                "note": if tag_available { "Sound/music labels are delegated to the explicit host inference port; outputs remain window-level untrusted evidence." } else { "No host inference tag classifier was negotiated; sound/music labels remain unavailable." }, "windowLevelOnly": true, "scoresCalibrated": false },
            "diarization": { "configured": diarization_available, "analyzerId": if diarization_available { Value::from("host-infer-diarization") } else { Value::Null }, "analyzerVersion": if diarization_available { Value::from("1") } else { Value::Null }, "model": Value::Null, "route": "host-infer",
                "policy": "Anonymous speaker labels only; never bound to a real identity.", "note": if diarization_available { "Anonymous speaker turns are delegated to the explicit host inference port (operation complete); labels stay anonymous cluster ids." } else { "No host inference diarization adapter was negotiated; speaker attribution remains unavailable." } },
        })
    }

    pub fn smoke_state(&self) -> SmokeState { self.state.lock().unwrap().last_smoke.clone() }

    pub fn runtime_admin(&self, input: MediaRuntimeAdminRequest, ctx: &CallCtx) -> Result<MediaRuntimeStatus, MediaError> {
        if ctx.is_cancelled() { return Err(MediaError::new(DomainErrorCode::MediaCancelled, "media operation was cancelled")); }
        if let Some(deadline) = ctx.deadline.as_deref() {
            if let Ok(at) = chrono::DateTime::parse_from_rfc3339(deadline) { if Utc::now() >= at.with_timezone(&Utc) { return Err(MediaError::new(DomainErrorCode::MediaTimeout, "media operation exceeded its deadline")); } }
        }
        match input.action {
            MediaRuntimeAdminAction::Status => Ok(self.status()),
            MediaRuntimeAdminAction::Download | MediaRuntimeAdminAction::RetryDownload => {
                if input.confirmed != Some(true) { return Err(MediaError::new(DomainErrorCode::MediaConfirmationRequired, "explicit user confirmation is required before downloading an artifact")); }
                let artifact_id = input.artifact_id.as_deref().ok_or_else(|| MediaError::invalid("artifact id is required"))?;
                self.download(artifact_id, ctx)?;
                Ok(self.status())
            }
            MediaRuntimeAdminAction::CancelDownload => {
                let artifact_id = input.artifact_id.as_deref().ok_or_else(|| MediaError::invalid("artifact id is required"))?;
                let _ = self.artifact(artifact_id)?;
                self.cancel_download(artifact_id);
                Ok(self.status())
            }
            MediaRuntimeAdminAction::SelectTier => {
                let tier_id = input.tier_id.as_deref().ok_or_else(|| MediaError::invalid("tier id is required"))?;
                self.select_tier(tier_id)?;
                Ok(self.status())
            }
            MediaRuntimeAdminAction::SelectRuntime => {
                let runtime_id = input.runtime_id.as_deref().ok_or_else(|| MediaError::invalid("runtime id is required"))?;
                self.select_runtime(runtime_id)?;
                Ok(self.status())
            }
            MediaRuntimeAdminAction::RemoveArtifact => {
                let artifact_id = input.artifact_id.as_deref().ok_or_else(|| MediaError::invalid("artifact id is required"))?;
                self.remove_artifact(artifact_id)?;
                Ok(self.status())
            }
            MediaRuntimeAdminAction::RemoveAllArtifacts => { self.remove_all_artifacts(); Ok(self.status()) }
            MediaRuntimeAdminAction::SmokeTest => { self.run_smoke(ctx)?; Ok(self.status()) }
        }
    }

    pub fn select_tier(&self, tier_id: &str) -> Result<(), MediaError> {
        if tier_id.is_empty() || tier_id.len() > 64 { return Err(MediaError::invalid("tier is not in the pinned manifest")); }
        let manifest = self.manifest.as_ref().ok_or_else(|| MediaError::new(DomainErrorCode::MediaUnavailable, "model runtime is unavailable"))?;
        if manifest.tier(tier_id).is_none() { return Err(MediaError::invalid("tier is not in the pinned manifest")); }
        let mut state = self.state.lock().unwrap();
        state.selected_tier = tier_id.to_string();
        state.runtime_error_code = None;
        self.save_state(&state);
        Ok(())
    }

    pub fn select_runtime(&self, runtime_id: &str) -> Result<(), MediaError> {
        if runtime_id.is_empty() || runtime_id.len() > 128 { return Err(MediaError::invalid("runtime is not in the pinned manifest")); }
        let manifest = self.manifest.as_ref().ok_or_else(|| MediaError::new(DomainErrorCode::MediaUnavailable, "model runtime is unavailable"))?;
        let Some(runtime) = manifest.runtime(runtime_id) else { return Err(MediaError::invalid("runtime is not in the pinned manifest")); };
        let mut state = self.state.lock().unwrap();
        if let Some(tier) = manifest.tier(&state.selected_tier) { if !tier.runtime_ids.is_empty() && !tier.runtime_ids.contains(&runtime.id) { return Err(MediaError::invalid("runtime is not compatible with the selected tier")); } }
        state.selected_runtime_id = runtime.id.clone();
        state.runtime_error_code = None;
        self.save_state(&state);
        Ok(())
    }

    pub fn cancel_download(&self, artifact_id: &str) {
        let guard = self.in_flight.lock().unwrap();
        if let Some(inflight) = guard.as_ref() { if inflight.artifact_id == artifact_id { inflight.cancel.cancel(); } }
    }

    pub fn download(&self, artifact_id: &str, ctx: &CallCtx) -> Result<(), MediaError> {
        let artifact = self.artifact(artifact_id)?.clone();
        if self.state.lock().unwrap().installed.contains_key(artifact_id) { return Ok(()); }
        {
            let mut guard = self.in_flight.lock().unwrap();
            if guard.is_some() { return Err(MediaError::new(DomainErrorCode::MediaBusy, "another artifact download is already in progress")); }
            *guard = Some(InFlightDownload { artifact_id: artifact_id.to_string(), cancel: CancelSignal::new() });
        }
        let internal = self.in_flight.lock().unwrap().as_ref().map(|inflight| inflight.cancel.clone()).unwrap();
        let outcome = self.download_inner(&artifact, ctx, &internal);
        { let mut guard = self.in_flight.lock().unwrap(); *guard = None; }
        outcome
    }

    fn download_inner(&self, artifact: &ArtifactSpec, ctx: &CallCtx, internal: &CancelSignal) -> Result<(), MediaError> {
        let deadline = ctx.deadline.as_deref().and_then(|deadline| chrono::DateTime::parse_from_rfc3339(deadline).ok()).map(|at| at.with_timezone(&Utc));
        let cancelled = || ctx.is_cancelled() || internal.is_cancelled() || deadline.is_some_and(|at| Utc::now() >= at);
        if cancelled() { return Err(MediaError::new(DomainErrorCode::MediaCancelled, "download cancelled")); }
        if let Some(hardware) = self.hardware() {
            if let Some(free) = hardware.disk_free_bytes {
                let peak = artifact.size_bytes.saturating_add(if artifact.is_archive() { artifact.installed_bytes() } else { 0 });
                if free < peak.saturating_add(self.tuning.min_free_disk_bytes) { return Err(MediaError::new(DomainErrorCode::MediaInsufficientDisk, "not enough free disk space for the artifact and configured reserve")); }
            }
        }
        let _ = std::fs::create_dir_all(&self.artifact_root);
        let _ = std::fs::create_dir_all(&self.downloads_root);
        let part = self.downloads_root.join(format!("{}.part", artifact.id));
        let staging = self.downloads_root.join(format!("{}.staging", artifact.id));
        let _ = std::fs::remove_file(&part);
        let _ = std::fs::remove_dir_all(&staging);
        let cleaned = |part: &Path, staging: &Path| { let _ = std::fs::remove_file(part); let _ = std::fs::remove_dir_all(staging); };
        if let Err(error) = self.fetcher.fetch(&artifact.source_url, &part, artifact.size_bytes, &cancelled) { cleaned(&part, &staging); return Err(error); }
        let verify = sha256_file(&part, &|| cancelled());
        match verify { Ok((hex, size)) => { if size != artifact.size_bytes || hex != artifact.sha256 { cleaned(&part, &staging); return Err(MediaError::new(DomainErrorCode::MediaHashMismatch, "SHA-256 verification failed for the downloaded artifact")); } } Err(error) => { cleaned(&part, &staging); return Err(error); } }
        if cancelled() { cleaned(&part, &staging); return Err(MediaError::new(DomainErrorCode::MediaCancelled, "download cancelled")); }
        let target_dir = self.artifact_dir(artifact);
        let parent = target_dir.parent().map(|path| path.to_path_buf()).unwrap_or_else(|| self.artifact_root.clone());
        let _ = std::fs::create_dir_all(&parent);
        if target_dir.exists() { let _ = remove_owned_path(&self.artifact_root, &target_dir); }
        let entry_relative: String;
        if artifact.is_archive() {
            let max_total = artifact.installed_bytes().saturating_add(64 * 1024 * 1024);
            if let Err(error) = safe_extract_zip(&part, &staging, max_total, &|| cancelled()) { cleaned(&part, &staging); return Err(error); }
            let entry_name = artifact.entry_file_name().to_string();
            let size = artifact.entry_size_bytes();
            let sha = artifact.entry_sha256().to_string();
            match find_verified_entry(&staging, &entry_name, size, &sha) { Ok(relative) => entry_relative = relative, Err(error) => { cleaned(&part, &staging); return Err(error); } }
            if let Err(_) = std::fs::rename(&staging, &target_dir) { cleaned(&part, &staging); return Err(MediaError::new(DomainErrorCode::MediaExtractFailed, "archive extraction failed")); }
        } else {
            let _ = std::fs::create_dir_all(&target_dir);
            let entry = target_dir.join(artifact.entry_file_name());
            if std::fs::rename(&part, &entry).is_err() { cleaned(&part, &staging); return Err(MediaError::new(DomainErrorCode::MediaDownloadFailed, "model download could not be installed")); }
            entry_relative = artifact.entry_file_name().to_string();
        }
        let _ = std::fs::remove_file(&part);
        if artifact.kind == ArtifactKind::Runtime {
            mark_executable(&self.artifact_dir(artifact).join(&entry_relative));
        }
        let installed_at = now_iso();
        let mut state = self.state.lock().unwrap();
        state.installed.insert(artifact.id.clone(), PersistedInstalled { installed_at, entry_relative_path: entry_relative, installed_bytes: artifact.installed_bytes() });
        state.runtime_error_code = None;
        self.save_state(&state);
        Ok(())
    }

    pub fn remove_artifact(&self, artifact_id: &str) -> Result<(), MediaError> {
        let artifact = self.artifact(artifact_id)?.clone();
        self.supervisor.unload();
        let target_dir = self.artifact_dir(&artifact);
        let _ = remove_owned_path(&self.artifact_root, &target_dir);
        for suffix in [".part", ".staging"] { let temp = self.downloads_root.join(format!("{artifact_id}{suffix}")); let _ = remove_owned_path(&self.downloads_root, &temp); }
        let mut state = self.state.lock().unwrap();
        state.installed.remove(artifact_id);
        self.save_state(&state);
        Ok(())
    }

    pub fn remove_all_artifacts(&self) {
        self.supervisor.unload();
        if let Some(manifest) = self.manifest.as_ref() {
            for artifact in &manifest.artifacts {
                let target = self.artifact_dir(artifact);
                let _ = remove_owned_path(&self.artifact_root, &target);
                for suffix in [".part", ".staging"] { let temp = self.downloads_root.join(format!("{}{suffix}", artifact.id)); let _ = remove_owned_path(&self.downloads_root, &temp); }
            }
        }
        let mut state = self.state.lock().unwrap();
        state.installed.clear();
        state.last_smoke = SmokeState { status: "never".into(), diagnostic_code: None, output_summary: None };
        state.runtime_error_code = None;
        self.save_state(&state);
    }

    pub fn run_smoke(&self, ctx: &CallCtx) -> Result<(), MediaError> {
        if ctx.is_cancelled() { return Err(MediaError::new(DomainErrorCode::MediaCancelled, "media operation was cancelled")); }
        let manifest = self.manifest.as_ref().ok_or_else(|| MediaError::new(DomainErrorCode::MediaUnavailable, "model runtime is unavailable"))?.clone();
        let state_snapshot = { let state = self.state.lock().unwrap(); (state.selected_tier.clone(), state.selected_runtime_id.clone()) };
        let tier = manifest.tier(&state_snapshot.0).cloned().ok_or_else(|| MediaError::invalid("selected tier is invalid"))?;
        if tier.id == "light" {
            let mut state = self.state.lock().unwrap();
            state.last_smoke = SmokeState { status: "passed".into(), diagnostic_code: None, output_summary: Some("builtin-structure-tier".into()) };
            return Ok(());
        }
        let runtime = manifest.runtime(&state_snapshot.1).cloned().ok_or_else(|| MediaError::new(DomainErrorCode::MediaRuntimeFailed, "selected runtime is not compatible with the selected tier"))?;
        if !tier.runtime_ids.contains(&runtime.id) { return Err(MediaError::new(DomainErrorCode::MediaRuntimeFailed, "selected runtime is not compatible with the selected tier")); }
        {
            let state = self.state.lock().unwrap();
            for artifact_id in &tier.requires { if !state.installed.contains_key(artifact_id) { return Err(MediaError::new(DomainErrorCode::MediaNotInstalled, "required artifact is not installed")); } }
            if !state.installed.contains_key(&runtime.artifact_id) { return Err(MediaError::new(DomainErrorCode::MediaNotInstalled, "required artifact is not installed")); }
            let runtime_record = state.installed.get(&runtime.artifact_id).unwrap();
            let runtime_artifact = manifest.artifact(&runtime.artifact_id).unwrap();
            let executable = safe_relative_entry(&self.artifact_root, runtime_artifact, &runtime_record.entry_relative_path);
            let executable = match executable {
                Some(path) => path,
                None => { drop(state); return Err(MediaError::new(DomainErrorCode::MediaRuntimeFailed, "runtime executable path is invalid")); }
            };
            // Re-verify the pinned entry name, size and SHA-256 before every launch: the persisted state or the file on disk may have changed since install.
            let intact = entry_matches_pinned_name(runtime_artifact, &runtime_record.entry_relative_path) && Self::entry_is_intact(&executable, runtime_artifact);
            let model_id = tier.model_id.clone().or_else(|| runtime.compatible_model_ids.first().cloned()).unwrap_or_default();
            let mut args = runtime.runtime_args.clone(); args.push("--version".into());
            let spec = RuntimeLaunchSpec { runtime_id: runtime.id.clone(), model_id, executable_path: executable, args, cwd: self.data_dir.clone(), gpu_required: runtime.requires_gpu, vram_estimate_bytes: tier.vram_estimate_bytes, vram_safety_margin_bytes: self.tuning.vram_safety_margin_bytes, idle_ttl_ms: self.tuning.idle_ttl_ms };
            drop(state);
            if !intact {
                let mut state = self.state.lock().unwrap();
                state.runtime_error_code = Some("MEDIA_HASH_MISMATCH".into());
                state.last_smoke = SmokeState { status: "failed".into(), diagnostic_code: Some("MEDIA_HASH_MISMATCH".into()), output_summary: None };
                return Err(MediaError::new(DomainErrorCode::MediaHashMismatch, "installed runtime entry failed SHA-256 verification"));
            }
            let cancel = ctx.signal.clone().unwrap_or_default();
            let result = match self.supervisor.run(&spec, self.tuning.smoke_timeout_ms, &cancel) {
                Ok(result) => result,
                Err(error) => { let mut state = self.state.lock().unwrap(); state.runtime_error_code = Some(code_string(error.code)); state.last_smoke = SmokeState { status: "failed".into(), diagnostic_code: Some(code_string(error.code)), output_summary: None }; return Err(error); }
            };
            if result.exit_code != Some(0) {
                let error = MediaError::new(DomainErrorCode::MediaSmokeFailed, "runtime smoke command exited with a non-zero code");
                let mut state = self.state.lock().unwrap(); state.runtime_error_code = Some("MEDIA_SMOKE_FAILED".into()); state.last_smoke = SmokeState { status: "failed".into(), diagnostic_code: Some("MEDIA_SMOKE_FAILED".into()), output_summary: None };
                return Err(error);
            }
            let combined = format!("{}\n{}", result.stdout_tail, result.stderr_tail);
            let summary = parse_smoke_version(&combined).unwrap_or_else(|| "runtime-exit-0".to_string());
            let mut state = self.state.lock().unwrap();
            state.last_smoke = SmokeState { status: "passed".into(), diagnostic_code: None, output_summary: Some(summary) };
            state.runtime_error_code = None;
            Ok(())
        }
    }

    /// Reclaim any idle runtime child whose TTL expired (called by the worker request loop).
    pub fn tick_idle(&self) -> bool { self.supervisor.tick_idle() }

    pub fn dispose(&self) {
        self.disposed.store(true, Ordering::Release);
        if let Some(inflight) = self.in_flight.lock().unwrap().as_ref() { inflight.cancel.cancel(); }
        self.supervisor.dispose();
    }
}

/// Installed runtime entries are executed by the supervisor; on Unix a freshly written
/// file is not executable, so grant the execute bits to owner/group/other (read bits are
/// kept from the original mode). Windows has no execute bit.
#[cfg(unix)]
fn mark_executable(path: &Path) {
    use std::os::unix::fs::PermissionsExt;
    if let Ok(metadata) = std::fs::metadata(path) {
        let mut permissions = metadata.permissions();
        permissions.set_mode(permissions.mode() | 0o755);
        let _ = std::fs::set_permissions(path, permissions);
    }
}

#[cfg(not(unix))]
fn mark_executable(_path: &Path) {}

fn parse_smoke_version(text: &str) -> Option<String> {
    let lower = text.to_ascii_lowercase();
    let index = lower.find("version:")?;
    let rest = &text[index + "version:".len()..];
    let token: String = rest.trim_start().chars().take_while(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '+' | '-')).take(80).collect();
    if token.is_empty() { None } else { Some(token) }
}

fn safe_relative_entry(artifact_root: &Path, artifact: &ArtifactSpec, relative: &str) -> Option<PathBuf> {
    if relative.is_empty() || relative.len() > 512 || relative.contains('\\') || relative.contains(':') || relative.starts_with('/') { return None; }
    if relative.split('/').any(|part| part.is_empty() || part == "." || part == "..") { return None; }
    let base = artifact_root.join(kind_dir(artifact.kind)).join(&artifact.id);
    let mut target = base.clone();
    for part in relative.split('/') { target.push(part); }
    if target.starts_with(&base) { Some(target) } else { None }
}

/// The persisted entry path must name the manifest's pinned entry file (archives may keep their extracted subdirectory).
fn entry_matches_pinned_name(artifact: &ArtifactSpec, relative: &str) -> bool {
    Path::new(relative).file_name().and_then(|name| name.to_str()) == Some(artifact.entry_file_name())
}

impl RuntimeService {
    /// Verify the installed entry is a regular file of the pinned size and SHA-256.
    fn entry_is_intact(path: &Path, artifact: &ArtifactSpec) -> bool {
        let metadata = match std::fs::metadata(path) { Ok(metadata) => metadata, Err(_) => return false };
        if !metadata.is_file() || metadata.len() != artifact.entry_size_bytes() { return false; }
        sha256_file(path, &|| false).map(|(hex, size)| size == artifact.entry_size_bytes() && hex == artifact.entry_sha256()).unwrap_or(false)
    }
}

fn code_string(code: DomainErrorCode) -> String { serde_json::to_value(code).ok().and_then(|value| value.as_str().map(str::to_string)).unwrap_or_else(|| "MEDIA_INTERNAL_ERROR".to_string()) }
