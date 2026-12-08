//! `enroll`: trade the one-time token for a credential and keep it in a 0600 file.
//! This is the only file the sensor ever writes.

use crate::http::{Client, HttpError};
use crate::util::{log, read_trimmed};
use serde::{Deserialize, Serialize};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::path::{Path, PathBuf};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct EnrollRequest<'a> {
    token: &'a str,
    hostname: &'a str,
    boot_id: &'a str,
    sensor_version: &'a str,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EnrollResponse {
    sensor_id: String,
    credential: String,
    attribution_key: String,
}

pub struct EnrollConfig {
    pub inspector: String,
    pub token: String,
    pub credential_file: PathBuf,
    pub ca: Option<PathBuf>,
    pub proc_root: PathBuf,
}

/// Host identity the inspector wants at enrollment and in every report.
pub fn host_identity(proc_root: &Path) -> (String, String) {
    let read = |rel: &str| {
        read_trimmed(&proc_root.join(rel))
            .ok()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "unknown".to_string())
    };
    (
        read("sys/kernel/hostname"),
        read("sys/kernel/random/boot_id"),
    )
}

/// Writes `content` to `path` through a 0600 temp file in the same directory and a rename.
pub fn write_credential(path: &Path, content: &str) -> Result<(), String> {
    let dir = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    if !dir.exists() {
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(dir)
            .map_err(|e| format!("creating {}: {e}", dir.display()))?;
    }
    let name = path
        .file_name()
        .ok_or("--credential-file has no file name")?;
    let tmp = dir.join(format!(".{}.tmp", name.to_string_lossy()));
    let _ = fs::remove_file(&tmp);
    let write = || -> std::io::Result<()> {
        let mut f = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&tmp)?;
        f.write_all(content.as_bytes())?;
        f.write_all(b"\n")?;
        f.sync_all()?;
        fs::rename(&tmp, path)
    };
    write().map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("writing {}: {e}", path.display())
    })
}

pub fn enroll(cfg: &EnrollConfig) -> Result<(), String> {
    let client = Client::new(&cfg.inspector, cfg.ca.as_deref())?;
    let (hostname, boot_id) = host_identity(&cfg.proc_root);
    let body = serde_json::to_vec(&EnrollRequest {
        token: &cfg.token,
        hostname: &hostname,
        boot_id: &boot_id,
        sensor_version: env!("CARGO_PKG_VERSION"),
    })
    .map_err(|e| e.to_string())?;
    let raw = client
        .post_json("/api/sensor/enroll", None, &body, false)
        .map_err(|e| match e {
            HttpError::Status(code, text) => format!("enrollment refused ({code}): {text}"),
            HttpError::Transport(msg) => format!("enrollment failed: {msg}"),
        })?;
    let resp: EnrollResponse =
        serde_json::from_slice(&raw).map_err(|e| format!("unexpected enroll response: {e}"))?;
    if !resp.credential.starts_with("nyis.") {
        return Err("unexpected enroll response: credential has the wrong shape".into());
    }
    write_credential(&cfg.credential_file, &resp.credential)?;
    log(&format!(
        "enrolled as sensor {} for {}; credential written to {}",
        resp.sensor_id,
        resp.attribution_key,
        cfg.credential_file.display()
    ));
    Ok(())
}

/// Reads the credential for `run`; the content is never logged.
pub fn read_credential(path: &Path) -> Result<String, String> {
    let text = read_trimmed(path).map_err(|e| format!("reading {}: {e}", path.display()))?;
    if text.starts_with("nyis.") && !text.contains(char::is_whitespace) {
        Ok(text)
    } else {
        Err(format!(
            "{} does not hold a sensor credential (nyis.…)",
            path.display()
        ))
    }
}
