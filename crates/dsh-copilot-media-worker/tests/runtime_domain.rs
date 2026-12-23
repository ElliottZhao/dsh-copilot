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
    let report = safe_extract_zip(&zip_path, &staging, 1024 * 1024, &cancel).expect("safe archive extracts");
    assert_eq!(report.files, 2);
    assert_eq!(report.bytes, payload.len() as u64 + 5);
    let relative = find_verified_entry(&staging, "tool.exe", payload.len() as u64, &sha256_hex(payload)).expect("verified entry found");
    assert_eq!(relative, "bin/tool.exe");
    assert!(find_verified_entry(&staging, "tool.exe", payload.len() as u64, &sha256_hex(b"other")).is_err());

    let evil = dir.join("evil.zip");
    write_test_zip(&evil, &[("../escape.txt", b"no")]);
    let evil_staging = dir.join("evil-staging");
    assert!(safe_extract_zip(&evil, &evil_staging, 1024, &cancel).is_err());
    let backslash = dir.join("backslash.zip");
    write_test_zip(&backslash, &[("a\\b.txt", b"no")]);
    assert!(safe_extract_zip(&backslash, &dir.join("bs-staging"), 1024, &cancel).is_err());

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
    let (hex, size) = sha256_file(&path, &cancel).unwrap();
    assert_eq!(hex, sha256_hex(b"abc"));
    assert_eq!(size, 3);
    assert!(verify_sha256_file(&path, &hex, &cancel).is_ok());
    let error = verify_sha256_file(&path, &sha256_hex(b"wrong"), &cancel).unwrap_err();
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

fn hw_with_free_mib(free_mib: u64) -> dsh_copilot_media_worker::runtime::hardware::HardwareSnapshot {
    dsh_copilot_media_worker::runtime::hardware::HardwareSnapshot {
        probed_at: "t".into(), platform: "win32".into(), arch: "x64".into(), ram_total_bytes: 1, ram_free_bytes: 1,
        disk_total_bytes: Some(1), disk_free_bytes: Some(1),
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
    let sleeper = shell_spec("ping -n 30 127.0.0.1 > nul", false);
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

    let lease = supervisor.acquire(&shell_spec("ping -n 30 127.0.0.1 > nul", false), &cancel).expect("acquires");
    assert!(lease.pid.is_some());
    assert_eq!(supervisor.snapshot().state, "running");
    supervisor.release(lease);
    assert!(!supervisor.tick_idle(), "not yet due");
    std::thread::sleep(Duration::from_millis(120));
    assert!(supervisor.tick_idle(), "idle TTL expiry unloads the child");
    assert_eq!(supervisor.snapshot().state, "idle");
    assert!(supervisor.snapshot().pid.is_none());
    supervisor.dispose();
    assert_eq!(supervisor.snapshot().state, "disposed");
}
