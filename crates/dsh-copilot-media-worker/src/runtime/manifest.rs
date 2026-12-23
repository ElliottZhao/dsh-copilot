//! Pinned model/runtime manifest for the Rust worker. The manifest is host-owned data:
//! clients only ever send fixed ids, never URLs, paths or commands.

use std::path::Path;

use serde::{Deserialize, Serialize};

pub type ManifestResult<T> = Result<T, &'static str>;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactLicense {
    pub name: String,
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default)]
    pub note: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum InstallSpec {
    File { file_name: String, installed_bytes: u64 },
    Zip { entry_file_name: String, entry_sha256: String, entry_size_bytes: u64, installed_bytes: u64 },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ArtifactKind {
    Model,
    Runtime,
    Component,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactSpec {
    pub id: String,
    pub kind: ArtifactKind,
    pub component: String,
    pub version: String,
    pub source_url: String,
    pub sha256: String,
    pub size_bytes: u64,
    pub license: ArtifactLicense,
    pub verified: bool,
    pub optional: bool,
    pub install: InstallSpec,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vram_observed_peak_increment_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vram_basis: Option<String>,
    pub notes: String,
}

impl ArtifactSpec {
    pub fn installed_bytes(&self) -> u64 {
        match &self.install {
            InstallSpec::File { installed_bytes, .. } => *installed_bytes,
            InstallSpec::Zip { installed_bytes, .. } => *installed_bytes,
        }
    }

    pub fn entry_file_name(&self) -> &str {
        match &self.install {
            InstallSpec::File { file_name, .. } => file_name,
            InstallSpec::Zip { entry_file_name, .. } => entry_file_name,
        }
    }

    pub fn entry_sha256(&self) -> &str {
        match &self.install {
            InstallSpec::File { .. } => self.sha256.as_str(),
            InstallSpec::Zip { entry_sha256, .. } => entry_sha256.as_str(),
        }
    }

    pub fn entry_size_bytes(&self) -> u64 {
        match &self.install {
            InstallSpec::File { .. } => self.size_bytes,
            InstallSpec::Zip { entry_size_bytes, .. } => *entry_size_bytes,
        }
    }

    pub fn is_archive(&self) -> bool {
        matches!(self.install, InstallSpec::Zip { .. })
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeSpec {
    pub id: String,
    pub title: String,
    pub artifact_id: String,
    pub requires_gpu: bool,
    pub verified: bool,
    pub experimental: bool,
    pub preferred: bool,
    pub compatible_model_ids: Vec<String>,
    pub runtime_args: Vec<String>,
    pub notes: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TierSpec {
    pub id: String,
    pub title: String,
    pub summary: String,
    pub rationale: String,
    pub capabilities: Vec<String>,
    pub requires: Vec<String>,
    pub model_id: Option<String>,
    pub runtime_ids: Vec<String>,
    pub download_bytes: u64,
    pub disk_estimate_bytes: u64,
    pub vram_estimate_bytes: u64,
    pub vram_basis: String,
    pub license_summary: String,
    pub verified: bool,
    pub recommended: bool,
    pub opt_in_quality: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExcludedSpec {
    pub id: String,
    pub reason: String,
    pub evidence: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelManifest {
    pub schema_version: u32,
    pub source_documents: Vec<String>,
    pub artifacts: Vec<ArtifactSpec>,
    pub runtimes: Vec<RuntimeSpec>,
    pub tiers: Vec<TierSpec>,
    pub excluded: Vec<ExcludedSpec>,
    pub notice: String,
}

fn valid_id(value: &str) -> bool {
    let mut chars = value.chars();
    match chars.next() {
        Some(first) if first.is_ascii_alphanumeric() => {}
        _ => return false,
    }
    value.len() <= 128 && value.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

fn valid_sha256(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn valid_https_url(value: &str) -> bool {
    if value.len() > 4096 || !value.starts_with("https://") || value.contains('#') || value.contains('\0') { return false; }
    let rest = &value["https://".len()..];
    let authority = rest.split('/').next().unwrap_or("");
    !authority.is_empty() && !authority.contains('@')
}

fn valid_base_name(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 512
        && value != "."
        && value != ".."
        && !value.contains('/')
        && !value.contains('\\')
        && !value.contains('\0')
        && !value.chars().any(|c| matches!(c, ':' | '*' | '?' | '"' | '<' | '>' | '|'))
}

impl ModelManifest {
    pub fn parse(text: &str) -> ManifestResult<ModelManifest> {
        let manifest: ModelManifest = serde_json::from_str(text).map_err(|_| "manifest is not valid JSON for the pinned schema")?;
        manifest.validate()?;
        Ok(manifest)
    }

    pub fn parse_file(path: &Path) -> ManifestResult<ModelManifest> {
        let text = std::fs::read_to_string(path).map_err(|_| "manifest file is not readable")?;
        Self::parse(&text)
    }

    pub fn validate(&self) -> ManifestResult<()> {
        if self.schema_version != 1 { return Err("unsupported media manifest schemaVersion"); }
        for artifact in &self.artifacts {
            if !valid_id(&artifact.id) { return Err("manifest artifact id is invalid"); }
            if !valid_sha256(&artifact.sha256) { return Err("manifest artifact sha256 must be a lowercase SHA-256"); }
            if !valid_https_url(&artifact.source_url) { return Err("manifest sourceUrl must be an official https URL without credentials"); }
            if artifact.size_bytes == 0 || artifact.size_bytes > 64 * 1024 * 1024 * 1024 { return Err("manifest artifact size is out of range"); }
            if artifact.installed_bytes() == 0 || artifact.installed_bytes() > 64 * 1024 * 1024 * 1024 { return Err("manifest install size is out of range"); }
            match &artifact.install {
                InstallSpec::File { file_name, .. } => {
                    if !valid_base_name(file_name) { return Err("manifest install fileName must be a plain file name"); }
                }
                InstallSpec::Zip { entry_file_name, entry_sha256, entry_size_bytes, .. } => {
                    if !valid_base_name(entry_file_name) { return Err("manifest install entryFileName must be a plain file name"); }
                    if !valid_sha256(entry_sha256) { return Err("manifest entrySha256 must be a lowercase SHA-256"); }
                    if *entry_size_bytes == 0 { return Err("manifest entrySizeBytes must be positive"); }
                }
            }
            if let Some(url) = artifact.license.url.as_deref() {
                if !valid_https_url(url) { return Err("manifest license url must be an https URL"); }
            }
        }
        let mut artifact_ids = std::collections::BTreeSet::new();
        for artifact in &self.artifacts {
            if !artifact_ids.insert(artifact.id.as_str()) { return Err("duplicate artifact id in manifest"); }
        }
        for runtime in &self.runtimes {
            if !valid_id(&runtime.id) { return Err("manifest runtime id is invalid"); }
            match self.artifacts.iter().find(|artifact| artifact.id == runtime.artifact_id).map(|artifact| artifact.kind) {
                Some(ArtifactKind::Runtime) => {}
                _ => return Err("manifest runtime must reference a runtime artifact"),
            }
            for model_id in &runtime.compatible_model_ids {
                match self.artifacts.iter().find(|artifact| artifact.id == *model_id).map(|artifact| artifact.kind) {
                    Some(ArtifactKind::Model) => {}
                    _ => return Err("manifest runtime compatibility must reference a model artifact"),
                }
            }
            if runtime.runtime_args.len() > 64 || runtime.runtime_args.iter().any(|arg| arg.len() > 2048 || arg.contains('\0')) {
                return Err("manifest runtime args are invalid");
            }
        }
        let mut runtime_ids = std::collections::BTreeSet::new();
        for runtime in &self.runtimes {
            if !runtime_ids.insert(runtime.id.as_str()) { return Err("duplicate runtime id in manifest"); }
        }
        let mut seen_tiers = std::collections::BTreeSet::new();
        for tier in &self.tiers {
            if !matches!(tier.id.as_str(), "light" | "balanced" | "high-quality") || !seen_tiers.insert(tier.id.as_str()) {
                return Err("manifest tier id is invalid");
            }
            for artifact_id in &tier.requires {
                if !artifact_ids.contains(artifact_id.as_str()) { return Err("manifest tier requires an unknown artifact"); }
            }
            for runtime_id in &tier.runtime_ids {
                if !runtime_ids.contains(runtime_id.as_str()) { return Err("manifest tier references an unknown runtime"); }
            }
            if let Some(model_id) = tier.model_id.as_deref() {
                match self.artifacts.iter().find(|artifact| artifact.id == model_id).map(|artifact| artifact.kind) {
                    Some(ArtifactKind::Model) => {}
                    _ => return Err("manifest tier modelId must reference a model artifact"),
                }
            }
            let expected_download: u64 = tier.requires.iter().filter_map(|id| self.artifacts.iter().find(|artifact| artifact.id == *id).map(|artifact| artifact.size_bytes)).sum();
            let expected_disk: u64 = tier.requires.iter().filter_map(|id| self.artifacts.iter().find(|artifact| artifact.id == *id).map(|artifact| artifact.installed_bytes())).sum();
            if tier.download_bytes != expected_download || tier.disk_estimate_bytes != expected_disk {
                return Err("manifest tier byte estimates do not match pinned artifacts");
            }
        }
        if seen_tiers.len() != 3 { return Err("manifest must define exactly light, balanced and high-quality tiers"); }
        Ok(())
    }

    pub fn artifact(&self, id: &str) -> Option<&ArtifactSpec> { self.artifacts.iter().find(|artifact| artifact.id == id) }
    pub fn tier(&self, id: &str) -> Option<&TierSpec> { self.tiers.iter().find(|tier| tier.id == id) }
    pub fn runtime(&self, id: &str) -> Option<&RuntimeSpec> { self.runtimes.iter().find(|runtime| runtime.id == id) }
    pub fn preferred_runtime(&self) -> Option<&RuntimeSpec> {
        self.runtimes.iter().find(|runtime| runtime.preferred).or_else(|| self.runtimes.first())
    }
}
