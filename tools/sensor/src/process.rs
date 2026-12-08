//! Reading one process. Every file is read through /proc/<pid>/..., the
//! executable only through /proc/<pid>/exe, never by a path inside the workload.

use crate::model::{Exe, Process};
use crate::parse;
use crate::redact;
use crate::util::{is_vanished, read_capped, read_string_capped};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{self, Read};
use std::os::unix::fs::MetadataExt;
use std::path::Path;

const CMDLINE_READ_CAP: usize = 64 * 1024;
const MAPS_READ_CAP: usize = 4 * 1024 * 1024;
const MAX_LIBRARIES: usize = 64;
/// Total bytes hashed in one run (each distinct binary counts once).
pub const HASH_BUDGET_BYTES: u64 = 8 * 1024 * 1024 * 1024;

pub type HashKey = (u64, u64, u64, i64);

/// Hashes cached by (dev, ino, size, mtime) within one run, plus the run's byte budget.
pub struct HashCache {
    pub max_bytes: u64,
    budget: u64,
    cache: HashMap<HashKey, Result<String, String>>,
}

impl HashCache {
    pub fn new(max_bytes: u64) -> Self {
        Self {
            max_bytes,
            budget: HASH_BUDGET_BYTES,
            cache: HashMap::new(),
        }
    }

    fn hash(&mut self, file: &mut File, key: HashKey) -> Result<String, String> {
        if let Some(hit) = self.cache.get(&key) {
            return hit.clone();
        }
        let size = key.2;
        let result = if size > self.max_bytes {
            Err(format!(
                "file is {size} bytes, over the {} byte hashing cap",
                self.max_bytes
            ))
        } else if size > self.budget {
            Err("per-run hashing budget exhausted".to_string())
        } else {
            self.budget -= size;
            sha256_stream(file, size).map_err(|e| format!("read failed: {e}"))
        };
        self.cache.insert(key, result.clone());
        result
    }
}

/// Streams at most `limit` bytes (the size seen at fstat; a file growing meanwhile is not followed).
fn sha256_stream(file: &mut File, limit: u64) -> io::Result<String> {
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 256 * 1024];
    let mut left = limit;
    while left > 0 {
        let want = buf.len().min(left as usize);
        let n = file.read(&mut buf[..want])?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
        left -= n as u64;
    }
    Ok(hex(&hasher.finalize()))
}

pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// Reads the executable identity through /proc/<pid>/exe. `Ok(None)`: no executable (kernel thread / gone).
pub fn read_exe(dir: &Path, cache: &mut HashCache) -> Result<Option<Exe>, String> {
    let exe_link = dir.join("exe");
    let target = match fs::read_link(&exe_link) {
        Ok(t) => t.to_string_lossy().into_owned(),
        Err(e) if is_vanished(&e) => return Ok(None),
        Err(e) => return Err(format!("readlink exe: {e}")),
    };
    let deleted = target.ends_with(" (deleted)");
    let memfd = target.starts_with("/memfd:");
    let mut exe = Exe {
        path: target,
        dev: "0".into(),
        ino: "0".into(),
        size: 0,
        mtime_sec: 0,
        deleted,
        memfd,
        sha256: None,
        error: None,
    };
    let mut file = match File::open(&exe_link) {
        Ok(f) => f,
        Err(e) => {
            exe.error = Some(format!("open exe: {e}"));
            return Ok(Some(exe));
        }
    };
    match file.metadata() {
        Ok(meta) => {
            exe.dev = meta.dev().to_string();
            exe.ino = meta.ino().to_string();
            exe.size = meta.size();
            exe.mtime_sec = meta.mtime();
            let key = (meta.dev(), meta.ino(), meta.size(), meta.mtime());
            match cache.hash(&mut file, key) {
                Ok(h) => exe.sha256 = Some(h),
                Err(e) => exe.error = Some(e),
            }
        }
        Err(e) => exe.error = Some(format!("fstat exe: {e}")),
    }
    Ok(Some(exe))
}

/// Splits a raw cmdline on NULs. Trailing empty entries are dropped: the terminating NUL, and the
/// NUL padding processes such as `(sd-pam)` leave after rewriting their own cmdline.
fn split_argv(raw: &[u8]) -> Vec<String> {
    let mut parts: Vec<&[u8]> = raw.split(|b| *b == 0).collect();
    while parts.last().is_some_and(|p| p.is_empty()) {
        parts.pop();
    }
    parts
        .iter()
        .map(|p| String::from_utf8_lossy(p).into_owned())
        .collect()
}

fn read_argv(dir: &Path) -> io::Result<(Vec<String>, bool)> {
    let (raw, more) = read_capped(&dir.join("cmdline"), CMDLINE_READ_CAP)?;
    let (argv, truncated) = redact::redact_and_cap(&split_argv(&raw));
    Ok((argv, truncated || more))
}

fn ns_inode(dir: &Path, kind: &str, notes: &mut Vec<String>) -> String {
    match fs::read_link(dir.join("ns").join(kind)) {
        Ok(link) => parse::parse_ns_link(&link.to_string_lossy(), kind).unwrap_or_else(|| {
            notes.push(format!("ns/{kind}: unexpected link {}", link.display()));
            "0".into()
        }),
        Err(e) => {
            if !is_vanished(&e) {
                notes.push(format!("ns/{kind}: {e}"));
            }
            "0".into()
        }
    }
}

/// Outcome of reading one process: the record plus per-field problems.
pub struct ProcessRead {
    pub process: Option<Process>,
    pub notes: Vec<String>,
}

/// Reads /proc/<pid>/{stat,status,cmdline,exe,ns,maps}. `None` when the process vanished.
pub fn read_process(
    proc_root: &Path,
    pid: u32,
    cgroup: &str,
    cache: &mut HashCache,
) -> ProcessRead {
    let dir = proc_root.join(pid.to_string());
    let mut notes = Vec::new();
    let stat_text = match read_string_capped(&dir.join("stat"), 16 * 1024) {
        Ok((t, _)) => t,
        Err(e) => {
            if !is_vanished(&e) {
                notes.push(format!("stat: {e}"));
            }
            return ProcessRead {
                process: None,
                notes,
            };
        }
    };
    let Some(stat) = parse::parse_stat(&stat_text) else {
        notes.push("stat: unparseable".into());
        return ProcessRead {
            process: None,
            notes,
        };
    };
    let status = read_string_capped(&dir.join("status"), 64 * 1024)
        .map(|r| r.0)
        .unwrap_or_else(|e| {
            if !is_vanished(&e) {
                notes.push(format!("status: {e}"));
            }
            String::new()
        });
    let (argv, argv_truncated) = read_argv(&dir).unwrap_or_else(|e| {
        if !is_vanished(&e) {
            notes.push(format!("cmdline: {e}"));
        }
        (Vec::new(), false)
    });
    let exe = read_exe(&dir, cache).unwrap_or_else(|e| {
        notes.push(e);
        None
    });
    if let Some(msg) = exe.as_ref().and_then(|e| e.error.as_ref()) {
        notes.push(format!("exe: {msg}"));
    }
    let libraries = read_string_capped(&dir.join("maps"), MAPS_READ_CAP)
        .map(|(t, _)| parse::parse_maps_libraries(&t, MAX_LIBRARIES))
        .unwrap_or_else(|e| {
            if !is_vanished(&e) {
                notes.push(format!("maps: {e}"));
            }
            Vec::new()
        });
    let netns = ns_inode(&dir, "net", &mut notes);
    let mntns = ns_inode(&dir, "mnt", &mut notes);
    let process = Process {
        pid,
        ppid: stat.ppid,
        start_ticks: stat.start_ticks.to_string(),
        uid: parse::parse_uid(&status).unwrap_or(0),
        comm: stat.comm,
        argv,
        argv_truncated,
        exe,
        cgroup: cgroup.to_string(),
        netns,
        mntns,
        state: stat.state,
        threads: stat.threads,
        utime_ticks: stat.utime,
        stime_ticks: stat.stime,
        rss_bytes: parse::parse_rss_bytes(&status),
        libraries,
    };
    ProcessRead {
        process: Some(process),
        notes,
    }
}

#[cfg(test)]
mod tests {
    use super::split_argv;

    #[test]
    fn argv_drops_trailing_empty_entries() {
        assert_eq!(split_argv(b"sshd\0-D\0"), ["sshd", "-D"]);
        assert_eq!(split_argv(b"(sd-pam)\0\0\0\0\0\0"), ["(sd-pam)"]);
        assert_eq!(split_argv(b"prog\0\0arg\0\0\0"), ["prog", "", "arg"]);
        assert!(split_argv(b"\0\0\0").is_empty());
        assert!(split_argv(b"").is_empty());
    }
}
