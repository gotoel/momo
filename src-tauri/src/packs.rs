//! Keeps a local copy of the published sticker pack.
//!
//! The pack lives at `<url>/pack.json` and lists images as
//! `images/<content-hash>.webp`. Since image names are content hashes, a file
//! that exists locally is already correct, so a sync only downloads new names.
//! `pack.json` is written last, so the local copy is always complete: a sync
//! that fails halfway leaves the previous pack untouched.

use serde::Serialize;
use std::{
    collections::HashSet,
    fs,
    io::Read,
    path::{Path, PathBuf},
    time::Duration,
};

const MAX_PACK_BYTES: u64 = 4 << 20;
const MAX_IMAGE_BYTES: u64 = 8 << 20;

#[derive(Serialize)]
pub struct SyncResult {
    /// The local pack differs from before this sync.
    pub changed: bool,
    pub images: usize,
    pub downloaded: usize,
}

/// Only `pack.json` and `images/<hex>.webp` are ever read or written, so a
/// hostile pack.json can't make us touch other files.
pub fn safe_rel_path(p: &str) -> bool {
    if p == "pack.json" {
        return true;
    }
    match p.strip_prefix("images/").and_then(|f| f.strip_suffix(".webp")) {
        Some(hash) => (8..=64).contains(&hash.len()) && hash.bytes().all(|b| b.is_ascii_hexdigit()),
        None => false,
    }
}

fn agent() -> ureq::Agent {
    ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(10))
        .timeout(Duration::from_secs(60))
        .user_agent(concat!("Momo/", env!("CARGO_PKG_VERSION")))
        .build()
}

fn fetch(agent: &ureq::Agent, url: &str, limit: u64) -> Result<Vec<u8>, String> {
    let resp = agent.get(url).call().map_err(|e| format!("{url}: {e}"))?;
    let mut buf = Vec::new();
    resp.into_reader()
        .take(limit + 1)
        .read_to_end(&mut buf)
        .map_err(|e| format!("{url}: {e}"))?;
    if buf.len() as u64 > limit {
        return Err(format!("{url}: larger than {limit} bytes"));
    }
    Ok(buf)
}

fn write_atomic(path: &Path, data: &[u8]) -> Result<(), String> {
    let tmp = path.with_extension("tmp");
    fs::write(&tmp, data).map_err(|e| e.to_string())?;
    fs::rename(&tmp, path).map_err(|e| e.to_string())
}

pub fn sync(dir: &Path, base_url: &str) -> Result<SyncResult, String> {
    let base = base_url.trim_end_matches('/');
    let images_dir = dir.join("images");
    fs::create_dir_all(&images_dir).map_err(|e| e.to_string())?;

    let agent = agent();
    let pack_bytes = fetch(&agent, &format!("{base}/pack.json"), MAX_PACK_BYTES)?;
    let pack: serde_json::Value =
        serde_json::from_slice(&pack_bytes).map_err(|e| format!("pack.json: {e}"))?;

    let mut wanted: Vec<String> = Vec::new();
    for img in pack["images"].as_array().ok_or("pack.json has no images")? {
        let file = img["file"].as_str().unwrap_or_default();
        if safe_rel_path(file) && file != "pack.json" {
            wanted.push(file.to_string());
        }
    }

    let mut downloaded = 0;
    for file in &wanted {
        let local = dir.join(file);
        if local.exists() {
            continue;
        }
        let data = fetch(&agent, &format!("{base}/{file}"), MAX_IMAGE_BYTES)?;
        write_atomic(&local, &data)?;
        downloaded += 1;
    }

    let pack_path = dir.join("pack.json");
    let changed = fs::read(&pack_path).map(|old| old != pack_bytes).unwrap_or(true);
    if changed {
        write_atomic(&pack_path, &pack_bytes)?;
    }

    // Drop images the new pack no longer uses.
    let keep: HashSet<PathBuf> = wanted.iter().map(|f| dir.join(f)).collect();
    if let Ok(entries) = fs::read_dir(&images_dir) {
        for e in entries.flatten() {
            if !keep.contains(&e.path()) {
                let _ = fs::remove_file(e.path());
            }
        }
    }

    Ok(SyncResult { changed, images: wanted.len(), downloaded })
}

#[cfg(test)]
mod tests {
    use super::safe_rel_path;

    #[test]
    fn only_pack_files_are_allowed() {
        assert!(safe_rel_path("pack.json"));
        assert!(safe_rel_path("images/0123456789abcdef.webp"));
        assert!(!safe_rel_path("images/../pack.json"));
        assert!(!safe_rel_path("images/zz.webp"));
        assert!(!safe_rel_path("../secrets.webp"));
        assert!(!safe_rel_path("images/0123456789abcdef.png"));
        assert!(!safe_rel_path("/etc/passwd"));
    }
}
