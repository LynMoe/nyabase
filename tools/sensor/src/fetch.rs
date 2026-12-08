//! `fetch`: re-read requested executables through /proc/<pid>/exe and emit a tar of those still matching.

use crate::model::ArtifactRequest;
use crate::parse::parse_stat;
use crate::process::hex;
use crate::util::read_string_capped;
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs::File;
use std::io::{Read, Write};
use std::path::Path;

pub const DEFAULT_MAX_BYTES: u64 = 256 * 1024 * 1024;
pub const MAX_REQUESTS: usize = 1024;
pub const MAX_REQUEST_BYTES: u64 = 1024 * 1024;

#[derive(Serialize)]
struct FetchError {
    sha256: String,
    message: String,
}

/// Reads one executable if the process is still the requested one and the content hashes to `sha256`.
fn read_verified(
    proc_root: &Path,
    req: &ArtifactRequest,
    max_bytes: u64,
) -> Result<Vec<u8>, String> {
    let dir = proc_root.join(req.pid.to_string());
    let (stat_text, _) = read_string_capped(&dir.join("stat"), 16 * 1024)
        .map_err(|e| format!("pid {}: stat: {e}", req.pid))?;
    let stat =
        parse_stat(&stat_text).ok_or_else(|| format!("pid {}: stat unparseable", req.pid))?;
    if stat.start_ticks.to_string() != req.start_ticks {
        return Err(format!("pid {}: start ticks changed (pid reused)", req.pid));
    }
    let file =
        File::open(dir.join("exe")).map_err(|e| format!("pid {}: open exe: {e}", req.pid))?;
    let meta = file
        .metadata()
        .map_err(|e| format!("pid {}: fstat exe: {e}", req.pid))?;
    if !meta.is_file() {
        return Err(format!("pid {}: exe is not a regular file", req.pid));
    }
    if meta.len() > max_bytes {
        return Err(format!(
            "pid {}: exe is {} bytes, over the {max_bytes} byte cap",
            req.pid,
            meta.len()
        ));
    }
    let mut data = Vec::with_capacity(meta.len() as usize);
    file.take(max_bytes + 1)
        .read_to_end(&mut data)
        .map_err(|e| format!("pid {}: read exe: {e}", req.pid))?;
    if data.len() as u64 > max_bytes {
        return Err(format!(
            "pid {}: exe grew over the {max_bytes} byte cap",
            req.pid
        ));
    }
    let actual = hex(&Sha256::digest(&data));
    if actual != req.sha256 {
        return Err(format!(
            "pid {}: content hash is {actual}, not the requested one",
            req.pid
        ));
    }
    Ok(data)
}

pub fn parse_requests(json: &str) -> Result<Vec<ArtifactRequest>, String> {
    let reqs: Vec<ArtifactRequest> =
        serde_json::from_str(json).map_err(|e| format!("invalid request JSON: {e}"))?;
    if reqs.len() > MAX_REQUESTS {
        return Err(format!(
            "{} requests, over the cap of {MAX_REQUESTS}",
            reqs.len()
        ));
    }
    for r in &reqs {
        let valid = r.sha256.len() == 64
            && r.sha256
                .bytes()
                .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'));
        if !valid || r.pid == 0 {
            return Err(format!("invalid request for pid {}", r.pid));
        }
    }
    Ok(reqs)
}

fn append<W: Write>(builder: &mut tar::Builder<W>, name: &str, data: &[u8]) -> std::io::Result<()> {
    let mut header = tar::Header::new_gnu();
    header.set_size(data.len() as u64);
    header.set_mode(0o644);
    header.set_mtime(0);
    header.set_entry_type(tar::EntryType::Regular);
    builder.append_data(&mut header, name, data)
}

/// Writes the tar to `out`: one `<sha256>` entry per verified artifact, then `errors.json`.
pub fn run_fetch<W: Write>(
    proc_root: &Path,
    reqs: &[ArtifactRequest],
    max_bytes: u64,
    out: W,
) -> std::io::Result<()> {
    let mut by_hash: BTreeMap<&str, Vec<&ArtifactRequest>> = BTreeMap::new();
    for r in reqs {
        by_hash.entry(r.sha256.as_str()).or_default().push(r);
    }
    let mut builder = tar::Builder::new(out);
    let mut errors = Vec::new();
    for (sha, candidates) in by_hash {
        let mut failures = Vec::new();
        let mut found = None;
        for req in candidates {
            match read_verified(proc_root, req, max_bytes) {
                Ok(data) => {
                    found = Some(data);
                    break;
                }
                Err(e) => failures.push(e),
            }
        }
        match found {
            Some(data) => append(&mut builder, sha, &data)?,
            None => errors.push(FetchError {
                sha256: sha.to_string(),
                message: failures.join("; "),
            }),
        }
    }
    let json = serde_json::to_vec(&errors).unwrap_or_else(|_| b"[]".to_vec());
    append(&mut builder, "errors.json", &json)?;
    builder.into_inner()?.flush()
}
