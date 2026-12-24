//! Runtime model store contract tests for the #77 worker slice (manifest, hardware, store, supervisor).

use std::path::Path;

use serde_json::{json, Value};

fn shipped_manifest_path() -> std::path::PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../packages/media/model-manifest.json")
}

fn minimal_manifest() -> Value {
    let sha = "a".repeat(64);
    let runtime_bytes = 11u64;
    let model_bytes = 13u64;
    json!({
        "schemaVersion": 1,
        "sourceDocuments": ["test"],
        "artifacts": [
            {"id": "test-runtime", "kind": "runtime", "component": "runtime", "version": "1.0", "sourceUrl": "https://example.invalid/test-runtime", "sha256": sha, "sizeBytes": runtime_bytes, "license": {"name": "MIT", "url": "https://example.invalid/license"}, "verified": true, "optional": false, "install": {"kind": "file", "fileName": "test-runtime.bin", "installedBytes": runtime_bytes}, "notes": "test"},
            {"id": "test-model", "kind": "model", "component": "model", "version": "1.0", "sourceUrl": "https://example.invalid/test-model", "sha256": sha, "sizeBytes": model_bytes, "license": {"name": "MIT", "url": null}, "verified": true, "optional": false, "install": {"kind": "file", "fileName": "test-model.bin", "installedBytes": model_bytes}, "notes": "test"}
        ],
        "runtimes": [{"id": "test-gpu-runtime", "title": "Test GPU runtime", "artifactId": "test-runtime", "requiresGpu": true, "verified": true, "experimental": false, "preferred": true, "compatibleModelIds": ["test-model"], "runtimeArgs": [], "notes": "test"}],
        "tiers": [
            {"id": "light", "title": "Light", "summary": "Built-in", "rationale": "test", "capabilities": ["light-probe"], "requires": [], "modelId": null, "runtimeIds": [], "downloadBytes": 0, "diskEstimateBytes": 0, "vramEstimateBytes": 0, "vramBasis": "none", "licenseSummary": "none", "verified": true, "recommended": false, "optInQuality": false},
            {"id": "balanced", "title": "Balanced", "summary": "Model", "rationale": "test", "capabilities": ["speech-to-text"], "requires": ["test-runtime", "test-model"], "modelId": "test-model", "runtimeIds": ["test-gpu-runtime"], "downloadBytes": runtime_bytes + model_bytes, "diskEstimateBytes": runtime_bytes + model_bytes, "vramEstimateBytes": 104857600, "vramBasis": "test estimate", "licenseSummary": "MIT", "verified": true, "recommended": true, "optInQuality": false},
            {"id": "high-quality", "title": "High", "summary": "Model", "rationale": "test", "capabilities": ["speech-to-text"], "requires": ["test-runtime", "test-model"], "modelId": "test-model", "runtimeIds": ["test-gpu-runtime"], "downloadBytes": runtime_bytes + model_bytes, "diskEstimateBytes": runtime_bytes + model_bytes, "vramEstimateBytes": 104857600, "vramBasis": "test estimate", "licenseSummary": "MIT", "verified": true, "recommended": false, "optInQuality": true}
        ],
        "excluded": [],
        "notice": "test"
    })
}

#[test]
fn manifest_parses_the_shipped_pinned_manifest() {
    let text = std::fs::read_to_string(shipped_manifest_path()).expect("shipped manifest exists");
    let manifest = dsh_copilot_media_worker::runtime::ModelManifest::parse(&text).expect("shipped manifest parses");
    assert_eq!(manifest.tiers.len(), 3);
    assert_eq!(manifest.artifacts.len(), 5);
    assert_eq!(manifest.tiers.iter().map(|tier| tier.id.as_str()).collect::<Vec<_>>(), vec!["light", "balanced", "high-quality"]);
    let balanced = manifest.tier("balanced").unwrap();
    assert_eq!(balanced.requires.len(), 2);
    assert_eq!(balanced.model_id.as_deref(), Some("whisper-turbo-q5_0"));
    assert_eq!(manifest.artifact("whisper-turbo-q5_0").unwrap().sha256.len(), 64);
    assert_eq!(manifest.preferred_runtime().unwrap().id, "whisper-cpp-cuda12.4");
    assert!(manifest.tier("balanced").unwrap().download_bytes == 1244652644);
}

#[test]
fn manifest_rejects_bad_tiers_hashes_and_byte_estimates() {
    let mut wrong_tier = minimal_manifest();
    wrong_tier["tiers"][1]["id"] = json!("medium");
    assert!(dsh_copilot_media_worker::runtime::ModelManifest::parse(&wrong_tier.to_string()).is_err());

    let mut wrong_hash = minimal_manifest();
    wrong_hash["artifacts"][0]["sha256"] = json!("not-a-sha");
    assert!(dsh_copilot_media_worker::runtime::ModelManifest::parse(&wrong_hash.to_string()).is_err());

    let mut wrong_bytes = minimal_manifest();
    wrong_bytes["tiers"][1]["downloadBytes"] = json!(1);
    assert!(dsh_copilot_media_worker::runtime::ModelManifest::parse(&wrong_bytes.to_string()).is_err());

    let mut insecure = minimal_manifest();
    insecure["artifacts"][0]["sourceUrl"] = json!("http://example.invalid/test-runtime");
    assert!(dsh_copilot_media_worker::runtime::ModelManifest::parse(&insecure.to_string()).is_err());

    let mut duplicate = minimal_manifest();
    let first = duplicate["artifacts"][0].clone();
    duplicate["artifacts"].as_array_mut().unwrap().push(first);
    assert!(dsh_copilot_media_worker::runtime::ModelManifest::parse(&duplicate.to_string()).is_err());
}

#[test]
fn manifest_rejects_unsafe_install_names_and_unknown_runtime_links() {
    let mut traversal = minimal_manifest();
    traversal["artifacts"][0]["install"]["fileName"] = json!("../escape.bin");
    assert!(dsh_copilot_media_worker::runtime::ModelManifest::parse(&traversal.to_string()).is_err());

    let mut missing = minimal_manifest();
    missing["tiers"][1]["requires"][0] = json!("does-not-exist");
    assert!(dsh_copilot_media_worker::runtime::ModelManifest::parse(&missing.to_string()).is_err());

    let mut bad_runtime = minimal_manifest();
    bad_runtime["runtimes"][0]["artifactId"] = json!("test-model");
    assert!(dsh_copilot_media_worker::runtime::ModelManifest::parse(&bad_runtime.to_string()).is_err());
}

#[test]
fn nvidia_smi_csv_parses_into_vram_snapshot_facts() {
    use dsh_copilot_media_worker::runtime::hardware::{max_free_vram, parse_nvidia_smi_csv, HardwareSnapshot};
    let gpus = parse_nvidia_smi_csv("0, NVIDIA GeForce RTX 4060 Laptop GPU, 8188, 3072, 5116, 555.99\n1, Other GPU, 4096, 1024, 3072, 555.99\nnot-a-gpu\n");
    assert_eq!(gpus.len(), 2);
    assert_eq!(gpus[0].index, 0);
    assert_eq!(gpus[0].name, "NVIDIA GeForce RTX 4060 Laptop GPU");
    assert_eq!(gpus[0].total_vram_bytes, Some(8188 * 1024 * 1024));
    assert_eq!(gpus[0].free_vram_bytes, Some(3072 * 1024 * 1024));
    assert_eq!(gpus[0].driver_version.as_deref(), Some("555.99"));
    let snapshot = HardwareSnapshot { probed_at: "t".into(), platform: "win32".into(), arch: "x64".into(), ram_total_bytes: 1, ram_free_bytes: 1, disk_total_bytes: None, disk_free_bytes: None, gpus, gpu_status: "available".into(), gpu_backend: "nvidia-smi".into(), gpu_error_code: None };
    assert_eq!(max_free_vram(&snapshot), Some(3072 * 1024 * 1024));
}

#[test]
fn system_hardware_probe_reports_local_ram_and_degrades_without_gpu() {
    use dsh_copilot_media_worker::runtime::hardware::probe_system;
    let dir = std::env::temp_dir();
    let snapshot = probe_system(&dir, Some(Path::new("Z:/definitely-not-nvidia-smi.exe")), 100);
    assert!(snapshot.ram_total_bytes > 0, "a local memory reading must exist");
    assert_eq!(snapshot.gpu_status, "unavailable");
    assert_eq!(snapshot.gpu_backend, "none");
    assert_eq!(snapshot.gpu_error_code.as_deref(), Some("gpu-probe-unavailable"));
    assert!(!snapshot.probed_at.is_empty());
}

fn write_test_zip(path: &Path, entries: &[(&str, &[u8])]) {
    use std::io::Write;
    let file = std::fs::File::create(path).unwrap();
    let mut writer = zip::ZipWriter::new(file);
    let options = zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
    for (name, data) in entries {
        writer.start_file(*name, options).unwrap();
        writer.write_all(data).unwrap();
    }
    writer.finish().unwrap();
}

#[test]
fn safe_zip_extraction_verifies_the_pinned_entry_and_rejects_unsafe_archives() {
    use dsh_copilot_contracts::core::CancelSignal;
    use dsh_copilot_media_worker::runtime::download::{find_verified_entry, safe_extract_zip, sha256_hex};
    let dir = std::env::temp_dir().join(format!("dsh-runtime-zip-test-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let zip_path = dir.join("tool.zip");
    let payload = b"executable-bytes-payload";
    write_test_zip(&zip_path, &[("bin/tool.exe", payload), ("docs/readme.txt", b"hello")]);
    let staging = dir.join("staging");
    let cancel = CancelSignal::new();
    let report = safe_extract_zip(&zip_path, &staging, 1024 * 1024, &|| cancel.is_cancelled()).expect("safe archive extracts");
    assert_eq!(report.files, 2);
    assert_eq!(report.bytes, payload.len() as u64 + 5);
    let relative = find_verified_entry(&staging, "tool.exe", payload.len() as u64, &sha256_hex(payload)).expect("verified entry found");
    assert_eq!(relative, "bin/tool.exe");
    assert!(find_verified_entry(&staging, "tool.exe", payload.len() as u64, &sha256_hex(b"other")).is_err());

    let evil = dir.join("evil.zip");
    write_test_zip(&evil, &[("../escape.txt", b"no")]);
    let evil_staging = dir.join("evil-staging");
    assert!(safe_extract_zip(&evil, &evil_staging, 1024, &|| cancel.is_cancelled()).is_err());
    let backslash = dir.join("backslash.zip");
    write_test_zip(&backslash, &[("a\\b.txt", b"no")]);
    assert!(safe_extract_zip(&backslash, &dir.join("bs-staging"), 1024, &|| cancel.is_cancelled()).is_err());

    let root = dir.join("artifacts");
    std::fs::create_dir_all(root.join("model")).unwrap();
    assert!(dsh_copilot_media_worker::runtime::download::assert_owned_path(&root, &root.join("model")).is_ok());
    assert!(dsh_copilot_media_worker::runtime::download::assert_owned_path(&root, &dir.join("elsewhere")).is_err());
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn sha256_file_verification_and_mismatch_are_reported_as_media_errors() {
    use dsh_copilot_contracts::core::CancelSignal;
    use dsh_copilot_contracts::error::DomainErrorCode;
    use dsh_copilot_media_worker::runtime::download::{sha256_file, sha256_hex, verify_sha256_file};
    let dir = std::env::temp_dir().join(format!("dsh-runtime-hash-test-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("blob.bin");
    std::fs::write(&path, b"abc").unwrap();
    let cancel = CancelSignal::new();
    let (hex, size) = sha256_file(&path, &|| cancel.is_cancelled()).unwrap();
    assert_eq!(hex, sha256_hex(b"abc"));
    assert_eq!(size, 3);
    assert!(verify_sha256_file(&path, &hex, &|| cancel.is_cancelled()).is_ok());
    let error = verify_sha256_file(&path, &sha256_hex(b"wrong"), &|| cancel.is_cancelled()).unwrap_err();
    assert_eq!(error.code, DomainErrorCode::MediaHashMismatch);
    let _ = std::fs::remove_dir_all(&dir);
}

fn shell_spec(script: &str, gpu_required: bool) -> dsh_copilot_media_worker::runtime::supervisor::RuntimeLaunchSpec {
    let (exe, args) = if cfg!(windows) {
        (std::path::PathBuf::from(std::env::var_os("COMSPEC").unwrap_or_else(|| "C:\\Windows\\System32\\cmd.exe".into())), vec!["/C".to_string(), script.to_string()])
    } else {
        (std::path::PathBuf::from("/bin/sh"), vec!["-c".to_string(), script.to_string()])
    };
    dsh_copilot_media_worker::runtime::supervisor::RuntimeLaunchSpec {
        runtime_id: "test-runtime".into(), model_id: "test-model".into(), executable_path: exe, args,
        cwd: std::env::temp_dir(), gpu_required,
        vram_estimate_bytes: 100 * 1024 * 1024, vram_safety_margin_bytes: 50 * 1024 * 1024, idle_ttl_ms: 40,
    }
}

/// A shell script that keeps the child alive for far longer than the test timeouts on both Windows and Unix.
fn long_running_script() -> &'static str {
    if cfg!(windows) { "ping -n 30 127.0.0.1 > nul" } else { "sleep 30" }
}

fn hw_with_free_mib(free_mib: u64) -> dsh_copilot_media_worker::runtime::hardware::HardwareSnapshot {
    dsh_copilot_media_worker::runtime::hardware::HardwareSnapshot {
        probed_at: "t".into(), platform: "win32".into(), arch: "x64".into(), ram_total_bytes: 1, ram_free_bytes: 1,
        disk_total_bytes: Some(200 * 1024 * 1024 * 1024), disk_free_bytes: Some(75 * 1024 * 1024 * 1024),
        gpus: vec![dsh_copilot_media_worker::runtime::hardware::GpuInfo { index: 0, name: "Fake GPU".into(), total_vram_bytes: Some(8192 * 1024 * 1024), free_vram_bytes: Some(free_mib * 1024 * 1024), used_vram_bytes: None, driver_version: None }],
        gpu_status: "available".into(), gpu_backend: "fake".into(), gpu_error_code: None,
    }
}

#[test]
fn runtime_supervisor_gates_every_launch_on_live_free_vram_and_runs_smoke() {
    use std::sync::{Arc, Mutex};
    use dsh_copilot_contracts::core::CancelSignal;
    use dsh_copilot_contracts::error::DomainErrorCode;
    use dsh_copilot_media_worker::runtime::supervisor::RuntimeSupervisor;
    let hw = Arc::new(Mutex::new(hw_with_free_mib(3072)));
    let reader = hw.clone();
    let supervisor = RuntimeSupervisor::new(Box::new(move || Some(reader.lock().unwrap().clone())));
    let cancel = CancelSignal::new();
    let spec = shell_spec("echo whisper.cpp version: 1.9.2", true);
    let result = supervisor.run(&spec, 5000, &cancel).expect("smoke command runs");
    assert_eq!(result.exit_code, Some(0));
    assert!(result.stdout_tail.contains("whisper.cpp version: 1.9.2"));
    assert_eq!(result.vram_free_before_bytes, Some(3072 * 1024 * 1024));
    assert_eq!(result.vram_required_bytes, Some(150 * 1024 * 1024));

    *hw.lock().unwrap() = hw_with_free_mib(149);
    let denied = supervisor.run(&spec, 5000, &cancel).unwrap_err();
    assert_eq!(denied.code, DomainErrorCode::MediaInsufficientVram);
    assert_eq!(supervisor.snapshot().state, "error");
    assert_eq!(supervisor.snapshot().last_error_code.as_deref(), Some("MEDIA_INSUFFICIENT_VRAM"));

    *hw.lock().unwrap() = hw_with_free_mib(150);
    let admitted = supervisor.run(&spec, 5000, &cancel).expect("exactly at the margin is allowed");
    assert_eq!(admitted.exit_code, Some(0));
    supervisor.dispose();
}

#[test]
fn runtime_supervisor_timeout_and_cancel_terminate_the_child_and_idle_ttl_unloads() {
    use std::time::Duration;
    use dsh_copilot_contracts::core::CancelSignal;
    use dsh_copilot_contracts::error::DomainErrorCode;
    use dsh_copilot_media_worker::runtime::supervisor::RuntimeSupervisor;
    let supervisor = std::sync::Arc::new(RuntimeSupervisor::new(Box::new(|| Some(hw_with_free_mib(3072)))));
    let cancel = CancelSignal::new();
    let sleeper = shell_spec(long_running_script(), false);
    let timed_out = supervisor.run(&sleeper, 200, &cancel).unwrap_err();
    assert_eq!(timed_out.code, DomainErrorCode::MediaTimeout);

    let cancel2 = CancelSignal::new();
    let canceler = cancel2.clone();
    let runner = supervisor.clone();
    let sleeper2 = sleeper.clone();
    let handle = std::thread::spawn(move || runner.run(&sleeper2, 10000, &cancel2));
    std::thread::sleep(Duration::from_millis(120));
    canceler.cancel();
    let cancelled = handle.join().unwrap().unwrap_err();
    assert_eq!(cancelled.code, DomainErrorCode::MediaCancelled);

    // Use a generous TTL so a slow CI scheduler (macOS runners) cannot turn the 10ms sleep into a >40ms delay and trip the "still inside the TTL" assertion.
    let mut ttl_spec = shell_spec(long_running_script(), false);
    ttl_spec.idle_ttl_ms = 1_000;
    let lease = supervisor.acquire(&ttl_spec, &cancel).expect("acquires");
    assert!(lease.pid.is_some());
    assert_eq!(supervisor.snapshot().state, "running");
    supervisor.release(lease);
    assert!(!supervisor.tick_idle(), "not yet due");
    std::thread::sleep(Duration::from_millis(100));
    assert!(!supervisor.tick_idle(), "still inside the configured 1000ms idle TTL, not reclaimed just because a short time passed");
    std::thread::sleep(Duration::from_millis(1_100));
    assert!(supervisor.tick_idle(), "idle TTL expiry unloads the child");
    assert_eq!(supervisor.snapshot().state, "idle");
    assert!(supervisor.snapshot().pid.is_none());
    supervisor.dispose();
    assert_eq!(supervisor.snapshot().state, "disposed");
}

struct FakeProbe { snapshot: std::sync::Mutex<Option<dsh_copilot_media_worker::runtime::hardware::HardwareSnapshot>> }
impl dsh_copilot_media_worker::runtime::HardwareProbe for FakeProbe {
    fn probe(&self, _data_dir: &Path, _timeout_ms: u64) -> Option<dsh_copilot_media_worker::runtime::hardware::HardwareSnapshot> { self.snapshot.lock().unwrap().clone() }
}
impl FakeProbe {
    fn new(snapshot: Option<dsh_copilot_media_worker::runtime::hardware::HardwareSnapshot>) -> Self { Self { snapshot: std::sync::Mutex::new(snapshot) } }
    fn set(&self, snapshot: Option<dsh_copilot_media_worker::runtime::hardware::HardwareSnapshot>) { *self.snapshot.lock().unwrap() = snapshot; }
}

struct FakeFetcher { contents: std::sync::Mutex<std::collections::HashMap<String, Vec<u8>>> }
impl dsh_copilot_media_worker::runtime::download::Fetcher for FakeFetcher {
    fn fetch(&self, url: &str, dest: &Path, _expected_size: u64, is_cancelled: &dyn Fn() -> bool) -> Result<u64, dsh_copilot_media_worker::media::MediaError> {
        if is_cancelled() { return Err(dsh_copilot_media_worker::media::MediaError::new(dsh_copilot_contracts::error::DomainErrorCode::MediaCancelled, "download cancelled")); }
        let content = self.contents.lock().unwrap().get(url).cloned();
        match content {
            Some(content) => { std::fs::write(dest, &content).unwrap(); Ok(content.len() as u64) }
            None => Err(dsh_copilot_media_worker::media::MediaError::new(dsh_copilot_contracts::error::DomainErrorCode::MediaDownloadFailed, "model download request failed")),
        }
    }
}
impl FakeFetcher {
    fn new(items: &[(&str, &[u8])]) -> Self {
        let mut contents = std::collections::HashMap::new();
        for (url, bytes) in items { contents.insert(url.to_string(), bytes.to_vec()); }
        Self { contents: std::sync::Mutex::new(contents) }
    }
}

fn service_manifest(runtime_bytes: &[u8], model_bytes: &[u8], runtime_install: Value) -> dsh_copilot_media_worker::runtime::ModelManifest {
    use dsh_copilot_media_worker::runtime::download::sha256_hex;
    let mut value = minimal_manifest();
    value["artifacts"][0]["sha256"] = json!(sha256_hex(runtime_bytes));
    value["artifacts"][0]["sizeBytes"] = json!(runtime_bytes.len());
    let runtime_installed = runtime_install["installedBytes"].as_u64().unwrap();
    value["artifacts"][0]["install"] = runtime_install;
    value["artifacts"][1]["sha256"] = json!(sha256_hex(model_bytes));
    value["artifacts"][1]["sizeBytes"] = json!(model_bytes.len());
    value["artifacts"][1]["install"]["installedBytes"] = json!(model_bytes.len());
    let total = (runtime_bytes.len() + model_bytes.len()) as u64;
    for index in [1, 2] {
        value["tiers"][index]["downloadBytes"] = json!(total);
        value["tiers"][index]["diskEstimateBytes"] = json!(runtime_installed + model_bytes.len() as u64);
    }
    dsh_copilot_media_worker::runtime::ModelManifest::parse(&value.to_string()).expect("service test manifest")
}

fn admin_ctx() -> dsh_copilot_contracts::core::CallCtx {
    serde_json::from_value(json!({"actor": {"principal": {"id": "owner", "kind": "owner"}, "scopes": [{"kind": "session", "id": "session-1"}], "isSubagent": false, "roles": ["media-admin"]}, "purpose": "admin", "requestId": "req-1"})).unwrap()
}

fn admin_request(action: dsh_copilot_contracts::media::MediaRuntimeAdminAction) -> dsh_copilot_contracts::media::MediaRuntimeAdminRequest {
    dsh_copilot_contracts::media::MediaRuntimeAdminRequest { action, artifact_id: None, confirmed: None, tier_id: None, runtime_id: None }
}

#[test]
fn runtime_service_downloads_after_confirmation_switches_tier_and_removes_artifacts() {
    use dsh_copilot_media_worker::runtime::{RuntimeService, RuntimeServiceOptions, RuntimeTuning};
    use dsh_copilot_contracts::media::MediaRuntimeAdminAction;
    use dsh_copilot_contracts::error::DomainErrorCode;
    let dir = std::env::temp_dir().join(format!("dsh-runtime-service-test-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let runtime_bytes = b"runtime-content".to_vec(); let model_bytes = b"model-content".to_vec();
    let install = json!({"kind": "file", "fileName": "test-runtime.bin", "installedBytes": runtime_bytes.len()});
    let manifest = service_manifest(&runtime_bytes, &model_bytes, install);
    let fetcher = std::sync::Arc::new(FakeFetcher::new(&[("https://example.invalid/test-runtime", runtime_bytes.as_slice()), ("https://example.invalid/test-model", model_bytes.as_slice())]));
    let probe = std::sync::Arc::new(FakeProbe::new(Some(hw_with_free_mib(3072))));
    let service = RuntimeService::new(&dir, Some(manifest), RuntimeServiceOptions { tuning: RuntimeTuning::default(), fetcher, probe });
    let ctx = admin_ctx();

    let mut request = admin_request(MediaRuntimeAdminAction::Download);
    request.artifact_id = Some("test-runtime".into());
    let denied = service.runtime_admin(request.clone(), &ctx).unwrap_err();
    assert_eq!(denied.code, DomainErrorCode::MediaConfirmationRequired);
    assert!(!service.status().installed_artifacts.contains(&"test-runtime".to_string()));

    request.confirmed = Some(true);
    let after = service.runtime_admin(request, &ctx).expect("confirmed download succeeds");
    assert!(after.installed_artifacts.contains(&"test-runtime".to_string()));
    assert!(dir.join("artifacts/runtime/test-runtime/test-runtime.bin").is_file());

    let mut invalid = admin_request(MediaRuntimeAdminAction::Download);
    invalid.artifact_id = Some("not-a-pinned-artifact".into()); invalid.confirmed = Some(true);
    assert_eq!(service.runtime_admin(invalid, &ctx).unwrap_err().code, DomainErrorCode::MediaInvalidInput);

    let mut tier = admin_request(MediaRuntimeAdminAction::SelectTier); tier.tier_id = Some("balanced".into());
    let switched = service.runtime_admin(tier, &ctx).unwrap();
    assert_eq!(switched.selected_tier, "balanced");
    assert!(!switched.speech_available);
    let mut bad_tier = admin_request(MediaRuntimeAdminAction::SelectTier); bad_tier.tier_id = Some("nope".into());
    assert_eq!(service.runtime_admin(bad_tier, &ctx).unwrap_err().code, DomainErrorCode::MediaInvalidInput);

    let mut model = admin_request(MediaRuntimeAdminAction::Download); model.artifact_id = Some("test-model".into()); model.confirmed = Some(true);
    let ready = service.runtime_admin(model, &ctx).unwrap();
    assert!(ready.speech_available);
    assert_eq!(ready.installed_artifacts.len(), 2);
    let speech_paths = service.speech_runtime_paths().expect("installed and selected Whisper artifacts resolve for inference");
    assert_eq!(speech_paths.runtime_id, "test-gpu-runtime");
    assert_eq!(speech_paths.model_id, "test-model");
    assert!(speech_paths.executable_path.ends_with("artifacts/runtime/test-runtime/test-runtime.bin"));
    assert!(speech_paths.model_path.ends_with("artifacts/model/test-model/test-model.bin"));

    let mut remove = admin_request(MediaRuntimeAdminAction::RemoveArtifact); remove.artifact_id = Some("test-model".into());
    let removed = service.runtime_admin(remove, &ctx).unwrap();
    assert_eq!(removed.installed_artifacts, vec!["test-runtime".to_string()]);
    assert!(service.speech_runtime_paths().is_none(), "removing the selected model disables speech resolution");
    assert!(!dir.join("artifacts/model/test-model/test-model.bin").exists());
    let cleared = service.runtime_admin(admin_request(MediaRuntimeAdminAction::RemoveAllArtifacts), &ctx).unwrap();
    assert!(cleared.installed_artifacts.is_empty());

    let reopened = RuntimeService::new(&dir, Some(service_manifest(&runtime_bytes, &model_bytes, json!({"kind": "file", "fileName": "test-runtime.bin", "installedBytes": runtime_bytes.len()}))), RuntimeServiceOptions { tuning: RuntimeTuning::default(), fetcher: std::sync::Arc::new(FakeFetcher::new(&[])), probe: std::sync::Arc::new(FakeProbe::new(Some(hw_with_free_mib(3072)))) });
    assert_eq!(reopened.status().selected_tier, "balanced");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn runtime_service_hash_mismatch_cleans_partial_bytes_and_never_installs() {
    use dsh_copilot_media_worker::runtime::{RuntimeService, RuntimeServiceOptions, RuntimeTuning};
    use dsh_copilot_contracts::media::MediaRuntimeAdminAction;
    use dsh_copilot_contracts::error::DomainErrorCode;
    let dir = std::env::temp_dir().join(format!("dsh-runtime-service-badhash-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir); std::fs::create_dir_all(&dir).unwrap();
    let runtime_bytes = b"runtime-content"; let model_bytes = b"model-content";
    let mut manifest_value = service_manifest(runtime_bytes, model_bytes, json!({"kind": "file", "fileName": "test-runtime.bin", "installedBytes": runtime_bytes.len()}));
    manifest_value.artifacts[0].sha256 = "0".repeat(64);
    let manifest = dsh_copilot_media_worker::runtime::ModelManifest { artifacts: manifest_value.artifacts.clone(), ..manifest_value };
    let fetcher = std::sync::Arc::new(FakeFetcher::new(&[("https://example.invalid/test-runtime", runtime_bytes.as_slice())]));
    let probe = std::sync::Arc::new(FakeProbe::new(Some(hw_with_free_mib(3072))));
    let service = RuntimeService::new(&dir, Some(manifest), RuntimeServiceOptions { tuning: RuntimeTuning::default(), fetcher, probe });
    let ctx = admin_ctx();
    let mut request = admin_request(MediaRuntimeAdminAction::Download); request.artifact_id = Some("test-runtime".into()); request.confirmed = Some(true);
    let error = service.runtime_admin(request, &ctx).unwrap_err();
    assert_eq!(error.code, DomainErrorCode::MediaHashMismatch);
    assert!(!dir.join("downloads/test-runtime.part").exists(), "partial bytes are cleaned");
    assert!(!dir.join("artifacts/runtime/test-runtime").exists(), "no installed dir after mismatch");
    assert!(!service.status().installed_artifacts.contains(&"test-runtime".to_string()));
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn runtime_service_status_reports_low_vram_hardware_adaptivity_and_recommendation() {
    use dsh_copilot_media_worker::runtime::{RuntimeService, RuntimeServiceOptions, RuntimeTuning};
    let dir = std::env::temp_dir().join(format!("dsh-runtime-service-hw-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir); std::fs::create_dir_all(&dir).unwrap();
    let manifest = service_manifest(b"runtime-content", b"model-content", json!({"kind": "file", "fileName": "test-runtime.bin", "installedBytes": 15}));
    let probe = std::sync::Arc::new(FakeProbe::new(Some(hw_with_free_mib(3072))));
    let service = RuntimeService::new(&dir, Some(manifest), RuntimeServiceOptions { tuning: RuntimeTuning::default(), fetcher: std::sync::Arc::new(FakeFetcher::new(&[])), probe: probe.clone() });
    service.select_tier("balanced").unwrap();
    assert!(!service.status().degraded.contains(&"low-vram".to_string()));
    assert_eq!(service.recommended_tier(), "balanced");
    probe.set(Some(hw_with_free_mib(100)));
    assert!(service.status().degraded.contains(&"low-vram".to_string()));
    assert_eq!(service.recommended_tier(), "light");
    probe.set(None);
    assert!(service.status().degraded.contains(&"hardware-probe-unavailable".to_string()));
    assert_eq!(service.recommended_tier(), "light");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn runtime_service_zip_artifact_extracts_the_verified_entry_under_plugin_data() {
    use dsh_copilot_media_worker::runtime::{RuntimeService, RuntimeServiceOptions, RuntimeTuning};
    use dsh_copilot_media_worker::runtime::download::sha256_hex;
    use dsh_copilot_contracts::media::MediaRuntimeAdminAction;
    let dir = std::env::temp_dir().join(format!("dsh-runtime-service-zip-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir); std::fs::create_dir_all(&dir).unwrap();
    let payload = b"zip-runtime-payload";
    let zip_path = dir.join("runtime.zip");
    write_test_zip(&zip_path, &[("bin/tool.exe", payload), ("docs/readme.txt", b"hello")]);
    let zip_bytes = std::fs::read(&zip_path).unwrap();
    let model_bytes = b"model-content".to_vec();
    let install = json!({"kind": "zip", "entryFileName": "tool.exe", "entrySha256": sha256_hex(payload), "entrySizeBytes": payload.len(), "installedBytes": payload.len() + 5});
    let manifest = service_manifest(&zip_bytes, &model_bytes, install);
    let fetcher = std::sync::Arc::new(FakeFetcher::new(&[("https://example.invalid/test-runtime", zip_bytes.as_slice())]));
    let probe = std::sync::Arc::new(FakeProbe::new(Some(hw_with_free_mib(3072))));
    let service = RuntimeService::new(&dir, Some(manifest), RuntimeServiceOptions { tuning: RuntimeTuning::default(), fetcher, probe });
    let ctx = admin_ctx();
    let mut request = admin_request(MediaRuntimeAdminAction::Download); request.artifact_id = Some("test-runtime".into()); request.confirmed = Some(true);
    let status = service.runtime_admin(request, &ctx).expect("zip artifact installs");
    assert!(status.installed_artifacts.contains(&"test-runtime".to_string()));
    let extracted = dir.join("artifacts/runtime/test-runtime/bin/tool.exe");
    assert_eq!(std::fs::read(&extracted).unwrap(), payload);
    assert!(!dir.join("downloads/test-runtime.part").exists());
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn runtime_service_smoke_test_runs_the_installed_runtime_and_records_last_smoke() {
    use dsh_copilot_media_worker::runtime::{RuntimeService, RuntimeServiceOptions, RuntimeTuning};
    use dsh_copilot_contracts::media::MediaRuntimeAdminAction;
    use dsh_copilot_contracts::error::DomainErrorCode;
    let dir = std::env::temp_dir().join(format!("dsh-runtime-service-smoke-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir); std::fs::create_dir_all(&dir).unwrap();
    let (runtime_path, runtime_args) = if cfg!(windows) {
        (std::env::var("COMSPEC").unwrap_or_else(|_| "C:\\Windows\\System32\\cmd.exe".to_string()), vec!["/C".to_string(), "echo whisper.cpp version: 1.9.2".to_string()])
    } else {
        ("/bin/sh".to_string(), vec!["-c".to_string(), "echo whisper.cpp version: 1.9.2".to_string()])
    };
    let runtime_bytes = std::fs::read(&runtime_path).expect("the shell executable is readable for the smoke harness");
    let model_bytes = b"model-content".to_vec();
    let install = json!({"kind": "file", "fileName": "test-runtime.bin", "installedBytes": runtime_bytes.len()});
    let mut manifest = service_manifest(&runtime_bytes, &model_bytes, install);
    manifest.runtimes[0].runtime_args = runtime_args;
    let fetcher = std::sync::Arc::new(FakeFetcher::new(&[("https://example.invalid/test-runtime", runtime_bytes.as_slice()), ("https://example.invalid/test-model", model_bytes.as_slice())]));
    let probe = std::sync::Arc::new(FakeProbe::new(Some(hw_with_free_mib(3072))));
    let service = RuntimeService::new(&dir, Some(manifest), RuntimeServiceOptions { tuning: RuntimeTuning::default(), fetcher, probe: probe.clone() });
    let ctx = admin_ctx();
    for artifact in ["test-runtime", "test-model"] {
        let mut request = admin_request(MediaRuntimeAdminAction::Download); request.artifact_id = Some(artifact.into()); request.confirmed = Some(true);
        service.runtime_admin(request, &ctx).unwrap();
    }
    service.select_tier("balanced").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let installed = dir.join("artifacts/runtime/test-runtime/test-runtime.bin");
        let mode = std::fs::metadata(&installed).expect("installed runtime entry exists").permissions().mode();
        assert_ne!(mode & 0o111, 0, "installed runtime entry must be executable on unix");
    }
    service.runtime_admin(admin_request(MediaRuntimeAdminAction::SmokeTest), &ctx).expect("smoke passes");
    let smoke = service.smoke_state();
    assert_eq!(smoke.status, "passed");
    assert_eq!(smoke.output_summary.as_deref(), Some("1.9.2"));

    probe.set(Some(hw_with_free_mib(100)));
    let failed = service.runtime_admin(admin_request(MediaRuntimeAdminAction::SmokeTest), &ctx).unwrap_err();
    assert_eq!(failed.code, DomainErrorCode::MediaInsufficientVram);
    assert_eq!(service.smoke_state().status, "failed");
    assert_eq!(service.smoke_state().diagnostic_code.as_deref(), Some("MEDIA_INSUFFICIENT_VRAM"));

    probe.set(Some(hw_with_free_mib(3072)));
    service.runtime_admin(admin_request(MediaRuntimeAdminAction::SmokeTest), &ctx).expect("smoke passes again");
    assert_eq!(service.smoke_state().status, "passed");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn runtime_service_revalidates_installed_entries_after_restart_and_before_smoke() {
    use dsh_copilot_media_worker::runtime::{RuntimeService, RuntimeServiceOptions, RuntimeTuning};
    use dsh_copilot_contracts::media::MediaRuntimeAdminAction;
    use dsh_copilot_contracts::error::DomainErrorCode;
    let dir = std::env::temp_dir().join(format!("dsh-runtime-service-revalidate-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir); std::fs::create_dir_all(&dir).unwrap();
    let runtime_bytes = b"runtime-content".to_vec(); let model_bytes = b"model-content".to_vec();
    let install = json!({"kind": "file", "fileName": "test-runtime.bin", "installedBytes": runtime_bytes.len()});
    let manifest = service_manifest(&runtime_bytes, &model_bytes, install);
    let options = || RuntimeServiceOptions {
        tuning: RuntimeTuning::default(),
        fetcher: std::sync::Arc::new(FakeFetcher::new(&[
            ("https://example.invalid/test-runtime", runtime_bytes.as_slice()),
            ("https://example.invalid/test-model", model_bytes.as_slice()),
        ])),
        probe: std::sync::Arc::new(FakeProbe::new(Some(hw_with_free_mib(3072)))),
    };
    let ctx = admin_ctx();
    let service = RuntimeService::new(&dir, Some(manifest.clone()), options());
    for artifact in ["test-runtime", "test-model"] {
        let mut request = admin_request(MediaRuntimeAdminAction::Download); request.artifact_id = Some(artifact.into()); request.confirmed = Some(true);
        service.runtime_admin(request, &ctx).unwrap();
    }
    let installed = dir.join("artifacts/runtime/test-runtime/test-runtime.bin");
    // An untampered restart keeps the artifact verified ...
    let reopened = RuntimeService::new(&dir, Some(manifest.clone()), options());
    assert!(reopened.status().installed_artifacts.contains(&"test-runtime".to_string()));
    // ... but the persisted entry path must still name the manifest's pinned entry file.
    let other = dir.join("artifacts/runtime/test-runtime/other.bin");
    std::fs::copy(&installed, &other).unwrap();
    let state_path = dir.join("model-state.json");
    let original_state = std::fs::read_to_string(&state_path).unwrap();
    let mut state: Value = serde_json::from_str(&original_state).unwrap();
    state["installed"]["test-runtime"]["entryRelativePath"] = json!("other.bin");
    std::fs::write(&state_path, state.to_string()).unwrap();
    let rebound = RuntimeService::new(&dir, Some(manifest.clone()), options());
    assert!(!rebound.status().installed_artifacts.contains(&"test-runtime".to_string()), "a persisted path to a different same-size file is refused");
    std::fs::write(&state_path, &original_state).unwrap();
    std::fs::remove_file(&other).unwrap();
    // A same-size tampered executable is detected by SHA-256 after restart, not only by its length.
    let tampered = vec![b'X'; runtime_bytes.len()];
    assert_ne!(tampered, runtime_bytes);
    std::fs::write(&installed, &tampered).unwrap();
    let damaged = RuntimeService::new(&dir, Some(manifest.clone()), options());
    let status = damaged.status();
    assert!(!status.installed_artifacts.contains(&"test-runtime".to_string()));
    assert!(status.degraded.contains(&"MEDIA_HASH_MISMATCH".to_string()));
    assert_eq!(damaged.smoke_state().status, "never");
    // Restoring the pinned bytes makes the install valid again; tampering after startup is caught before a launch.
    std::fs::write(&installed, &runtime_bytes).unwrap();
    let service = RuntimeService::new(&dir, Some(manifest.clone()), options());
    assert!(service.status().installed_artifacts.contains(&"test-runtime".to_string()));
    service.select_tier("balanced").unwrap();
    std::fs::write(&installed, &tampered).unwrap();
    let failed = service.runtime_admin(admin_request(MediaRuntimeAdminAction::SmokeTest), &ctx).unwrap_err();
    assert_eq!(failed.code, DomainErrorCode::MediaHashMismatch);
    assert_eq!(service.smoke_state().status, "failed");
    assert_eq!(service.smoke_state().diagnostic_code.as_deref(), Some("MEDIA_HASH_MISMATCH"));
    assert!(service.status().degraded.contains(&"MEDIA_HASH_MISMATCH".to_string()));
    let _ = std::fs::remove_dir_all(&dir);
}
