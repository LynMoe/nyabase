//! Reading one process. Every file is read through an opened /proc/<pid> directory (`ProcDir`), the
//! executable only through its `exe` link, never by a path inside the workload. These functions can
//! block on a hostile process (FUSE, stalled network file system): `snapshot` runs them on a worker
//! thread with a deadline (`probe`).

use crate::model::{Exe, Process};
use crate::parse;
use crate::probe::Progress;
use crate::procdir::ProcDir;
use crate::redact;
use crate::util::is_vanished;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs::File;
use std::io::{self, Read};
use std::os::unix::fs::MetadataExt;
use std::path::Path;
use std::sync::Mutex;
use std::time::Duration;

const CMDLINE_READ_CAP: usize = 64 * 1024;
const MAPS_READ_CAP: usize = 4 * 1024 * 1024;
const MAX_LIBRARIES: usize = 64;
const MAX_FIELD_BYTES: usize = 2048;
/// Total bytes hashed anew in one snapshot (cached results are free).
pub const HASH_BUDGET_BYTES: u64 = 8 * 1024 * 1024 * 1024;
/// Cached hash results; entries unseen for `CACHE_KEEP_SNAPSHOTS` snapshots are dropped.
const CACHE_MAX_ENTRIES: usize = 65_536;
const CACHE_KEEP_SNAPSHOTS: u64 = 3;
/// Hashing deadline: a base plus time proportional to the size at this assumed minimum speed.
const HASH_BASE: Duration = Duration::from_secs(5);
const HASH_MIN_BYTES_PER_SEC: u64 = 8 * 1024 * 1024;
const HASH_MAX: Duration = Duration::from_secs(180);

/// (dev, ino, size, mtime_ns, ctime_ns): identifies the content of an executable for the cache.
pub type FileKey = (u64, u64, u64, i128, i128);

fn file_key(meta: &std::fs::Metadata) -> FileKey {
    let ns = |s: i64, n: i64| i128::from(s) * 1_000_000_000 + i128::from(n);
    (
        meta.dev(),
        meta.ino(),
        meta.size(),
        ns(meta.mtime(), meta.mtime_nsec()),
        ns(meta.ctime(), meta.ctime_nsec()),
    )
}

struct Entry {
    result: Result<String, String>,
    seen: u64,
}

/// Hashes of executables, kept across snapshots. Only successful hashes and permanent refusals are
/// cached; read failures and "budget exhausted" are retried next snapshot.
pub struct HashStore {
    pub max_bytes: u64,
    generation: Mutex<u64>,
    entries: Mutex<HashMap<FileKey, Entry>>,
}

impl HashStore {
    pub fn new(max_bytes: u64) -> Self {
        Self {
            max_bytes,
            generation: Mutex::new(0),
            entries: Mutex::new(HashMap::new()),
        }
    }

    /// Starts a snapshot: forget what has not been seen for a few snapshots and bound the size.
    pub fn begin_snapshot(&self) {
        let mut generation = self.generation.lock().unwrap_or_else(|e| e.into_inner());
        *generation += 1;
        let now = *generation;
        let mut entries = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        entries.retain(|_, e| e.seen + CACHE_KEEP_SNAPSHOTS >= now);
        if entries.len() > CACHE_MAX_ENTRIES {
            entries.retain(|_, e| e.seen == now.saturating_sub(1));
        }
    }

    #[cfg(test)]
    pub fn len(&self) -> usize {
        self.entries.lock().unwrap_or_else(|e| e.into_inner()).len()
    }

    pub fn over_cap_message(&self, size: u64) -> String {
        format!(
            "file is {size} bytes, over the {} byte hashing cap",
            self.max_bytes
        )
    }

    /// The cached result, if any, marking it as seen in this snapshot.
    pub fn lookup(&self, key: &FileKey) -> Option<Result<String, String>> {
        let now = *self.generation.lock().unwrap_or_else(|e| e.into_inner());
        let mut entries = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        let entry = entries.get_mut(key)?;
        entry.seen = now;
        Some(entry.result.clone())
    }

    pub fn insert(&self, key: FileKey, result: Result<String, String>) {
        let now = *self.generation.lock().unwrap_or_else(|e| e.into_inner());
        let mut entries = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        if entries.len() < CACHE_MAX_ENTRIES * 2 {
            entries.insert(key, Entry { result, seen: now });
        }
    }
}

/// Hashing deadline for a file of `size` bytes.
pub fn hash_deadline(size: u64) -> Duration {
    (HASH_BASE + Duration::from_secs(size / HASH_MIN_BYTES_PER_SEC)).min(HASH_MAX)
}

/// Streams at most `limit` bytes (the size seen at fstat; a file growing meanwhile is not followed).
/// Stops early when the caller gave up on this job.
fn sha256_stream(file: &mut File, limit: u64, progress: &Progress) -> io::Result<String> {
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 256 * 1024];
    let mut left = limit;
    while left > 0 {
        if progress.abandoned() {
            return Err(io::Error::new(io::ErrorKind::TimedOut, "abandoned"));
        }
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

/// Hashes the executable behind `view/exe` if it is still the file with `key`.
pub fn hash_exe(view: &ProcDir, key: &FileKey, progress: &Progress) -> Result<String, String> {
    let mut file = view
        .open_file("exe")
        .map_err(|e| format!("open exe: {e}"))?;
    let meta = file.metadata().map_err(|e| format!("fstat exe: {e}"))?;
    if file_key(&meta) != *key {
        return Err("executable changed while hashing".into());
    }
    progress.extend(hash_deadline(key.2));
    sha256_stream(&mut file, key.2, progress).map_err(|e| format!("read failed: {e}"))
}

fn cap_text(mut text: String, cap: usize) -> String {
    if text.len() > cap {
        let mut cut = cap;
        while !text.is_char_boundary(cut) {
            cut -= 1;
        }
        text.truncate(cut);
    }
    text
}

/// Executable identity through `view/exe`. The hash is only taken from the store here; `Exe.sha256`
/// stays empty and the key is returned when the file still has to be hashed.
fn read_exe(view: &ProcDir, store: &HashStore) -> Result<Option<(Exe, Option<FileKey>)>, String> {
    let target = match view.read_link("exe") {
        Ok(t) => cap_text(t.to_string_lossy().into_owned(), 4096),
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
    let file = match view.open_file("exe") {
        Ok(f) => f,
        Err(e) => {
            exe.error = Some(format!("open exe: {e}"));
            return Ok(Some((exe, None)));
        }
    };
    let meta = match file.metadata() {
        Ok(m) => m,
        Err(e) => {
            exe.error = Some(format!("fstat exe: {e}"));
            return Ok(Some((exe, None)));
        }
    };
    exe.dev = meta.dev().to_string();
    exe.ino = meta.ino().to_string();
    exe.size = meta.size();
    exe.mtime_sec = meta.mtime();
    let key = file_key(&meta);
    if meta.size() > store.max_bytes {
        exe.error = Some(store.over_cap_message(meta.size()));
        return Ok(Some((exe, None)));
    }
    match store.lookup(&key) {
        Some(Ok(hash)) => exe.sha256 = Some(hash),
        Some(Err(e)) => exe.error = Some(e),
        None => return Ok(Some((exe, Some(key)))),
    }
    Ok(Some((exe, None)))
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

fn read_argv(view: &ProcDir) -> io::Result<(Vec<String>, bool)> {
    let (raw, more) = view.read("cmdline", CMDLINE_READ_CAP)?;
    let (argv, truncated) = redact::redact_and_cap(&split_argv(&raw));
    Ok((argv, truncated || more))
}

fn ns_inode(view: &ProcDir, kind: &str, notes: &mut Vec<String>) -> String {
    match view.read_link(&format!("ns/{kind}")) {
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

/// A live thread of a process whose leader has exited, to read the process's facts through.
fn live_thread(dir: &ProcDir, leader: u32) -> Option<u32> {
    let (names, _) = dir.list("task", 4096).ok()?;
    let mut tids: Vec<u32> = names
        .iter()
        .filter_map(|n| n.to_str()?.parse().ok())
        .filter(|t| *t != leader)
        .collect();
    tids.sort_unstable();
    let task = dir.sub("task").ok()?;
    tids.into_iter().find(|tid| {
        task.sub(&tid.to_string())
            .and_then(|d| d.read_string("stat", 16 * 1024))
            .ok()
            .and_then(|(t, _)| parse::parse_stat(&t))
            .is_some_and(|s| s.state != "Z" && s.state != "X")
    })
}

/// What the snapshot builder asks of the worker for one process.
pub struct Request {
    pub pid: u32,
    pub start_ticks: u64,
    pub cgroup: String,
    /// False for a process known to block on its executable / memory: only stat, status and namespaces.
    pub deep: bool,
}

/// Outcome of reading one process: the record plus per-field problems.
pub struct ProcessRead {
    pub process: Option<Process>,
    pub notes: Vec<String>,
    /// The live thread the facts were read through, when the process leader had exited.
    pub tid: Option<u32>,
    /// Set when the executable still has to be hashed.
    pub hash_key: Option<FileKey>,
    /// The library listing was cut.
    pub libraries_truncated: bool,
}

fn gone(notes: Vec<String>) -> ProcessRead {
    ProcessRead {
        process: None,
        notes,
        tid: None,
        hash_key: None,
        libraries_truncated: false,
    }
}

/// Reads /proc/<pid>/{stat,status,cmdline,exe,ns,maps}. `process` is None when it vanished.
pub fn read_process(proc_root: &Path, req: &Request, store: &HashStore) -> ProcessRead {
    let mut notes = Vec::new();
    let dir = match ProcDir::open(proc_root, req.pid) {
        Ok(d) => d,
        Err(e) => {
            if !is_vanished(&e) {
                notes.push(format!("open: {e}"));
            }
            return gone(notes);
        }
    };
    let stat_text = match dir.read_string("stat", 16 * 1024) {
        Ok((t, _)) => t,
        Err(e) => {
            if !is_vanished(&e) {
                notes.push(format!("stat: {e}"));
            }
            return gone(notes);
        }
    };
    let Some(stat) = parse::parse_stat(&stat_text) else {
        notes.push("stat: unparseable".into());
        return gone(notes);
    };
    if stat.start_ticks != req.start_ticks {
        return gone(notes); // pid reused since it was listed
    }
    let status = dir
        .read_string("status", 64 * 1024)
        .map(|r| r.0)
        .unwrap_or_else(|e| {
            if !is_vanished(&e) {
                notes.push(format!("status: {e}"));
            }
            String::new()
        });
    // A zombie leader with live threads has no mm, namespaces or fds: read through a live thread.
    let thread = (stat.state == "Z" && stat.threads > 1)
        .then(|| live_thread(&dir, req.pid))
        .flatten();
    let task_dir;
    let view: &ProcDir = match thread {
        Some(tid) => match dir.sub("task").and_then(|t| t.sub(&tid.to_string())) {
            Ok(d) => {
                task_dir = d;
                &task_dir
            }
            Err(_) => &dir,
        },
        None => &dir,
    };
    let tid = thread.filter(|_| !std::ptr::eq(view, &dir));
    let (mut argv, mut argv_truncated) = (Vec::new(), false);
    let (mut exe, mut hash_key) = (None, None);
    let (mut libraries, mut libraries_truncated) = (Vec::new(), false);
    if req.deep {
        (argv, argv_truncated) = read_argv(view).unwrap_or_else(|e| {
            if !is_vanished(&e) {
                notes.push(format!("cmdline: {e}"));
            }
            (Vec::new(), false)
        });
        match read_exe(view, store) {
            Ok(Some((e, key))) => {
                if let Some(msg) = e.error.as_ref() {
                    notes.push(format!("exe: {msg}"));
                }
                (exe, hash_key) = (Some(e), key);
            }
            Ok(None) => {}
            Err(e) => notes.push(e),
        }
        (libraries, libraries_truncated) = view
            .read_string("maps", MAPS_READ_CAP)
            .map(|(t, _)| parse::parse_maps_libraries(&t, MAX_LIBRARIES))
            .unwrap_or_else(|e| {
                if !is_vanished(&e) {
                    notes.push(format!("maps: {e}"));
                }
                (Vec::new(), false)
            });
    }
    let netns = ns_inode(view, "net", &mut notes);
    let mntns = ns_inode(view, "mnt", &mut notes);
    let process = Process {
        pid: req.pid,
        ppid: stat.ppid,
        start_ticks: stat.start_ticks.to_string(),
        uid: parse::parse_uid(&status).unwrap_or(0),
        comm: stat.comm,
        argv,
        argv_truncated: argv_truncated || !req.deep,
        exe,
        cgroup: cap_text(req.cgroup.clone(), MAX_FIELD_BYTES),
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
        tid,
        hash_key,
        libraries_truncated,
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
