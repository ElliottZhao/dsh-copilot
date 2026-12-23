//! Pinned artifact download, SHA-256 verification, safe ZIP extraction and owned-path cleanup.
//! No URL, destination or shell text comes from a Settings client: only manifest-pinned ids.

use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};

use dsh_copilot_contracts::core::CancelSignal;
use dsh_copilot_contracts::error::DomainErrorCode;
use sha2::{Digest, Sha256};

use crate::media::MediaError;

pub const MAX_ARCHIVE_ENTRIES: usize = 512;

pub fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut output = String::with_capacity(64);
    for byte in digest { use std::fmt::Write as _; let _ = write!(output, "{byte:02x}"); }
    output
}

pub fn sha256_file(path: &Path, is_cancelled: &dyn Fn() -> bool) -> Result<(String, u64), MediaError> {
    let mut file = File::open(path).map_err(|_| MediaError::new(DomainErrorCode::MediaDownloadFailed, "downloaded artifact could not be hashed"))?;
    let mut digest = Sha256::new();
    let mut buffer = [0u8; 1024 * 1024];
    let mut size = 0u64;
    loop {
        if is_cancelled() { return Err(MediaError::new(DomainErrorCode::MediaCancelled, "download cancelled")); }
        let count = file.read(&mut buffer).map_err(|_| MediaError::new(DomainErrorCode::MediaDownloadFailed, "downloaded artifact could not be hashed"))?;
        if count == 0 { break; }
        digest.update(&buffer[..count]);
        size += count as u64;
    }
    let mut hex = String::with_capacity(64);
    for byte in digest.finalize() { use std::fmt::Write as _; let _ = write!(hex, "{byte:02x}"); }
    Ok((hex, size))
}

pub fn verify_sha256_file(path: &Path, expected_hex: &str, is_cancelled: &dyn Fn() -> bool) -> Result<(), MediaError> {
    let (actual, _) = sha256_file(path, is_cancelled)?;
    if actual != expected_hex { return Err(MediaError::new(DomainErrorCode::MediaHashMismatch, "SHA-256 verification failed for the downloaded artifact")); }
    Ok(())
}

/// Streaming fetcher port. The production implementation is HttpFetcher; tests use a deterministic one.
pub trait Fetcher: Send + Sync {
    /// Write the pinned URL body into a new file at dest and return the received byte count.
    fn fetch(&self, url: &str, dest: &Path, expected_size: u64, is_cancelled: &dyn Fn() -> bool) -> Result<u64, MediaError>;
}

/// Real HTTPS fetch through reqwest blocking. Redirects are allowed only for the pinned URL.
pub struct HttpFetcher;

/// A redirect may only stay on HTTPS and on the exact pinned host from the manifest URL.
fn is_allowed_redirect(pinned_host: &str, next: &reqwest::Url) -> bool {
    next.scheme() == "https" && next.host_str() == Some(pinned_host)
}

impl Fetcher for HttpFetcher {
    fn fetch(&self, url: &str, dest: &Path, expected_size: u64, is_cancelled: &dyn Fn() -> bool) -> Result<u64, MediaError> {
        let pinned = reqwest::Url::parse(url).map_err(|_| MediaError::new(DomainErrorCode::MediaDownloadFailed, "pinned model download URL is invalid"))?;
        let pinned_host = match (pinned.scheme(), pinned.host_str()) {
            ("https", Some(host)) if !host.is_empty() => host.to_string(),
            _ => return Err(MediaError::new(DomainErrorCode::MediaDownloadFailed, "pinned model download URL must use https")),
        };
        let client = reqwest::blocking::Client::builder()
            .redirect(reqwest::redirect::Policy::custom(move |attempt| {
                if attempt.previous().len() >= 10 { return attempt.error("too many redirects"); }
                if is_allowed_redirect(&pinned_host, attempt.url()) { attempt.follow() } else { attempt.error("redirect target is outside the pinned HTTPS host") }
            }))
            .build()
            .map_err(|_| MediaError::new(DomainErrorCode::MediaDownloadFailed, "model download client could not start"))?;
        let mut response = client.get(url)
            .header("user-agent", "dsh-copilot-media/0.0.0 (pinned model manager)")
            .send()
            .map_err(|_| MediaError::new(DomainErrorCode::MediaDownloadFailed, "model download request failed"))?;
        if !response.status().is_success() {
            return Err(MediaError::new(DomainErrorCode::MediaDownloadFailed, "model download returned an error status"));
        }
        let mut file = OpenOptions::new().write(true).create_new(true).open(dest)
            .map_err(|_| MediaError::new(DomainErrorCode::MediaDownloadFailed, "model download could not be written"))?;
        let mut buffer = [0u8; 64 * 1024];
        let mut received = 0u64;
        loop {
            if is_cancelled() { return Err(MediaError::new(DomainErrorCode::MediaCancelled, "download cancelled")); }
            let count = response.read(&mut buffer).map_err(|_| MediaError::new(DomainErrorCode::MediaDownloadFailed, "model download stream failed"))?;
            if count == 0 { break; }
            received += count as u64;
            if received > expected_size { return Err(MediaError::new(DomainErrorCode::MediaHashMismatch, "downloaded bytes exceed the pinned manifest size")); }
            file.write_all(&buffer[..count]).map_err(|_| MediaError::new(DomainErrorCode::MediaDownloadFailed, "model download could not be written"))?;
        }
        file.sync_all().map_err(|_| MediaError::new(DomainErrorCode::MediaDownloadFailed, "model download could not be written"))?;
        if received != expected_size { return Err(MediaError::new(DomainErrorCode::MediaHashMismatch, "downloaded size does not match the pinned manifest")); }
        Ok(received)
    }
}

fn extract_failed() -> MediaError { MediaError::new(DomainErrorCode::MediaExtractFailed, "archive extraction failed") }

fn safe_segments(name: &str) -> Result<Vec<String>, MediaError> {
    if name.is_empty() || name.len() > 1024 || name.contains('\0') { return Err(extract_failed()); }
    if name.starts_with('/') || name.contains('\\') || name.as_bytes().get(1) == Some(&b':') { return Err(extract_failed()); }
    let trimmed = name.strip_suffix('/').unwrap_or(name);
    if trimmed.is_empty() { return Err(extract_failed()); }
    let mut segments = Vec::new();
    for segment in trimmed.split('/') {
        if segment.is_empty() || segment == "." || segment == ".." || segment.len() > 255 { return Err(extract_failed()); }
        if segment.chars().any(|c| c.is_control() || matches!(c, '<' | '>' | ':' | '"' | '|' | '?' | '*')) { return Err(extract_failed()); }
        if segment.ends_with('.') || segment.ends_with(' ') { return Err(extract_failed()); }
        let upper = segment.to_ascii_uppercase();
        for prefix in ["CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9"] {
            if upper == prefix || upper.starts_with(&format!("{prefix}.")) { return Err(extract_failed()); }
        }
        segments.push(segment.to_string());
    }
    Ok(segments)
}

pub struct ExtractReport { pub files: usize, pub bytes: u64 }

/// Extract a ZIP into a fresh staging directory after safe path validation, with a bounded expansion.
pub fn safe_extract_zip(zip_path: &Path, dest_dir: &Path, max_total_bytes: u64, is_cancelled: &dyn Fn() -> bool) -> Result<ExtractReport, MediaError> {
    let file = File::open(zip_path).map_err(|_| extract_failed())?;
    let mut archive = zip::ZipArchive::new(file).map_err(|_| extract_failed())?;
    if archive.len() == 0 || archive.len() > MAX_ARCHIVE_ENTRIES { return Err(extract_failed()); }
    fs::create_dir_all(dest_dir).map_err(|_| extract_failed())?;
    let mut seen: std::collections::BTreeSet<PathBuf> = std::collections::BTreeSet::new();
    let mut files = 0usize;
    let mut bytes = 0u64;
    for index in 0..archive.len() {
        if is_cancelled() { return Err(MediaError::new(DomainErrorCode::MediaCancelled, "archive extraction was cancelled")); }
        let mut entry = archive.by_index(index).map_err(|_| extract_failed())?;
        let name = entry.name().to_string();
        let segments = safe_segments(&name)?;
        if let Some(mode) = entry.unix_mode() {
            if mode & 0o170000 == 0o120000 { return Err(extract_failed()); }
            if mode & 0o170000 != 0 && mode & 0o170000 != 0o100000 && !entry.is_dir() { return Err(extract_failed()); }
        }
        let mut target = dest_dir.to_path_buf();
        for segment in &segments { target.push(segment); }
        if entry.is_dir() {
            if entry.size() != 0 { return Err(extract_failed()); }
            fs::create_dir_all(&target).map_err(|_| extract_failed())?;
            continue;
        }
        if entry.size() > max_total_bytes || bytes.saturating_add(entry.size()) > max_total_bytes { return Err(extract_failed()); }
        if !seen.insert(target.clone()) { return Err(extract_failed()); }
        if let Some(parent) = target.parent() { fs::create_dir_all(parent).map_err(|_| extract_failed())?; }
        let mut output = OpenOptions::new().write(true).create_new(true).open(&target).map_err(|_| extract_failed())?;
        let mut data = Vec::with_capacity(entry.size() as usize);
        entry.read_to_end(&mut data).map_err(|_| extract_failed())?;
        if data.len() as u64 != entry.size() { return Err(extract_failed()); }
        output.write_all(&data).map_err(|_| extract_failed())?;
        bytes += data.len() as u64;
        files += 1;
    }
    Ok(ExtractReport { files, bytes })
}

/// Find exactly one extracted regular file matching the pinned name/size/SHA-256; return its relative path.
pub fn find_verified_entry(root: &Path, file_name: &str, size_bytes: u64, sha256: &str) -> Result<String, MediaError> {
    fn walk(dir: &Path, depth: usize, file_name: &str, size_bytes: u64, candidates: &mut Vec<PathBuf>) -> Result<(), MediaError> {
        if depth > 16 { return Ok(()); }
        let entries = fs::read_dir(dir).map_err(|_| MediaError::new(DomainErrorCode::MediaHashMismatch, "extracted artifact could not be inspected"))?;
        for entry in entries.flatten() {
            let path = entry.path();
            let info = fs::symlink_metadata(&path).map_err(|_| MediaError::new(DomainErrorCode::MediaHashMismatch, "extracted artifact could not be inspected"))?;
            if info.file_type().is_symlink() { return Err(MediaError::new(DomainErrorCode::MediaHashMismatch, "extracted artifact contains an unexpected symbolic link")); }
            if info.is_dir() { walk(&path, depth + 1, file_name, size_bytes, candidates)?; }
            else if info.is_file() && entry.file_name().to_string_lossy() == file_name && info.len() == size_bytes { candidates.push(path); }
        }
        Ok(())
    }
    let mut candidates = Vec::new();
    walk(root, 0, file_name, size_bytes, &mut candidates)?;
    if candidates.len() != 1 { return Err(MediaError::new(DomainErrorCode::MediaHashMismatch, "pinned executable was not found exactly once after extraction")); }
    let candidate = &candidates[0];
    let never = || false;
    let (actual, _) = sha256_file(candidate, &never)?;
    if actual != sha256 { return Err(MediaError::new(DomainErrorCode::MediaHashMismatch, "pinned executable SHA-256 mismatch after extraction")); }
    let relative = candidate.strip_prefix(root).map_err(|_| MediaError::new(DomainErrorCode::MediaHashMismatch, "pinned executable path is invalid"))?;
    Ok(relative.components().map(|part| part.as_os_str().to_string_lossy().to_string()).collect::<Vec<_>>().join("/"))
}

/// Guard for destructive cleanup: refuse symlink/junction targets and anything outside the owned root.
pub fn assert_owned_path(owned_root: &Path, candidate: &Path) -> Result<(), MediaError> {
    let root = owned_root.to_path_buf();
    let target = candidate.to_path_buf();
    if target == root || !target.starts_with(&root) { return Err(MediaError::new(DomainErrorCode::MediaCleanupRefused, "cleanup target is outside the plugin-owned artifact directory")); }
    if let Ok(meta) = fs::symlink_metadata(&root) {
        if meta.file_type().is_symlink() || !meta.is_dir() { return Err(MediaError::new(DomainErrorCode::MediaCleanupRefused, "cleanup refuses a symbolic link or non-directory owned root")); }
    }
    let relative = target.strip_prefix(&root).map_err(|_| MediaError::new(DomainErrorCode::MediaCleanupRefused, "cleanup target is outside the plugin-owned artifact directory"))?;
    let mut cursor = root.clone();
    let parts: Vec<Component> = relative.components().collect();
    for (index, part) in parts.iter().enumerate() {
        cursor.push(part);
        match fs::symlink_metadata(&cursor) {
            Ok(meta) => {
                if meta.file_type().is_symlink() { return Err(MediaError::new(DomainErrorCode::MediaCleanupRefused, "cleanup refuses a symbolic link or junction in the owned path")); }
                if index + 1 < parts.len() && !meta.is_dir() { return Err(MediaError::new(DomainErrorCode::MediaCleanupRefused, "cleanup target parent is not a directory")); }
            }
            Err(_) => break,
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redirects_stay_on_the_pinned_https_host() {
        let same = reqwest::Url::parse("https://downloads.example.invalid/models/part2.bin").unwrap();
        let other_host = reqwest::Url::parse("https://evil.example.invalid/models/part2.bin").unwrap();
        let plaintext = reqwest::Url::parse("http://downloads.example.invalid/models/part2.bin").unwrap();
        let subdomain = reqwest::Url::parse("https://cdn.downloads.example.invalid/models/part2.bin").unwrap();
        let credentials = reqwest::Url::parse("https://downloads.example.invalid@evil.example.invalid/part2.bin").unwrap();
        assert!(is_allowed_redirect("downloads.example.invalid", &same));
        assert!(!is_allowed_redirect("downloads.example.invalid", &other_host));
        assert!(!is_allowed_redirect("downloads.example.invalid", &plaintext), "https may not downgrade to http");
        assert!(!is_allowed_redirect("downloads.example.invalid", &subdomain));
        assert!(!is_allowed_redirect("downloads.example.invalid", &credentials));
        assert_eq!(other_host.host_str(), Some("evil.example.invalid"));
    }
}

pub fn remove_owned_path(owned_root: &Path, candidate: &Path) -> Result<(), MediaError> {
    assert_owned_path(owned_root, candidate)?;
    match fs::symlink_metadata(candidate) {
        Ok(meta) => {
            if meta.is_dir() { fs::remove_dir_all(candidate).map_err(|_| MediaError::new(DomainErrorCode::MediaCleanupRefused, "cleanup target could not be removed"))?; }
            else { fs::remove_file(candidate).map_err(|_| MediaError::new(DomainErrorCode::MediaCleanupRefused, "cleanup target could not be removed"))?; }
            Ok(())
        }
        Err(_) => Ok(()),
    }
}
