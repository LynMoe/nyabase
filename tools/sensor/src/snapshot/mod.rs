//! Builds one snapshot: walk /proc, keep container processes, read their network namespaces.
//!
//! The engine lives for the whole run: it remembers hashes (`HashStore`) and processes whose reads
//! blocked. Everything that can block on a hostile process runs on a probe thread with a deadline.
//! Sizes are bounded at every level (per process, per container, whole snapshot) so one container
//! cannot make the snapshot grow without limit or push out the others.

use crate::model::{Host, Netns, Process, SensorError, Snapshot, OBSERVATION_VERSION};
use crate::netns::{read_netns, select_balanced, Member};
use crate::parse;
use crate::probe::{Outcome, Probe};
use crate::procdir::ProcDir;
use crate::process::{hash_exe, read_process, FileKey, HashStore, Request, HASH_BUDGET_BYTES};
use crate::util::{is_vanished, log, now_rfc3339, read_trimmed};
use regex::Regex;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

pub const MAX_PROCESSES: usize = 16_384;
const MAX_ERRORS: usize = 500;
const MAX_ERROR_BYTES: usize = 512;
const MAX_INTERFACES_PER_NETNS: usize = 256;
const DEFAULT_HASH_MAX_BYTES: u64 = 1024 * 1024 * 1024;

/// Anchored on path components, like packages/agent/src/container-cgroup.ts.
pub const DEFAULT_CGROUP_FILTERS: [&str; 2] = [
    r"(?i)(^|/)lxc\.payload\.nyc-[0-9a-f]{32}(/|$)",
    r"(?i)(^|/)incus-([A-Za-z0-9][A-Za-z0-9._-]*-)?nyc-[0-9a-f]{32}\.scope(/|$)",
];

/// Every bound the snapshot keeps. Tests lower them.
#[derive(Clone, Debug)]
pub struct Limits {
    pub max_processes: usize,
    /// Processes kept per container (cgroup match), so one container cannot fill the global cap.
    pub container_processes: usize,
    /// Serialized bytes of the whole snapshot (processes and network namespaces).
    pub total_bytes: usize,
    /// Serialized bytes of one container's processes.
    pub container_bytes: usize,
    /// Deadline of one per-process read (hashing gets more, by size).
    pub probe_timeout: Duration,
    /// Blocked probe threads tolerated before the sensor exits.
    pub abandoned_limit: usize,
    /// Bytes hashed anew per snapshot.
    pub hash_budget: u64,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            max_processes: MAX_PROCESSES,
            container_processes: 2048,
            total_bytes: 32 * 1024 * 1024,
            container_bytes: 4 * 1024 * 1024,
            probe_timeout: Duration::from_secs(2),
            abandoned_limit: 16,
            hash_budget: HASH_BUDGET_BYTES,
        }
    }
}

pub struct SnapshotConfig {
    pub proc_root: PathBuf,
    pub cgroup_filters: Vec<Regex>,
    pub hash_max_bytes: Option<u64>,
    pub clock_ticks: Option<u64>,
    pub limits: Limits,
}

impl SnapshotConfig {
    pub fn new(
        proc_root: PathBuf,
        filters: &[String],
        hash_max: Option<u64>,
        ticks: Option<u64>,
    ) -> Result<Self, String> {
        let patterns: Vec<String> = if filters.is_empty() {
            DEFAULT_CGROUP_FILTERS
                .iter()
                .map(|s| s.to_string())
                .collect()
        } else {
            filters.to_vec()
        };
        let cgroup_filters = patterns
            .iter()
            .map(|p| Regex::new(p).map_err(|e| format!("bad --cgroup-filter {p:?}: {e}")))
            .collect::<Result<_, _>>()?;
        Ok(Self {
            proc_root,
            cgroup_filters,
            hash_max_bytes: hash_max,
            clock_ticks: ticks,
            limits: Limits::default(),
        })
    }
}

#[derive(Default)]
struct Sink {
    errors: Vec<SensorError>,
    truncated: Vec<String>,
    dropped_errors: bool,
}

impl Sink {
    fn error(&mut self, scope: String, mut message: String) {
        if self.errors.len() >= MAX_ERRORS {
            self.dropped_errors = true;
            return;
        }
        if message.len() > MAX_ERROR_BYTES {
            let mut cut = MAX_ERROR_BYTES;
            while !message.is_char_boundary(cut) {
                cut -= 1;
            }
            message.truncate(cut);
        }
        self.errors.push(SensorError { scope, message });
    }

    fn truncated_count(&mut self, what: &str, count: usize) {
        if count > 0 {
            self.truncated.push(format!("{what} ({count})"));
        }
    }
}

fn clock_ticks_per_second() -> u64 {
    // SAFETY: sysconf has no preconditions.
    let v = unsafe { libc::sysconf(libc::_SC_CLK_TCK) };
    if v > 0 {
        v as u64
    } else {
        100
    }
}

fn read_host(cfg: &SnapshotConfig, sink: &mut Sink) -> Host {
    let mut field = |rel: &str| {
        read_trimmed(&cfg.proc_root.join(rel)).unwrap_or_else(|e| {
            sink.error(format!("host {rel}"), e.to_string());
            String::new()
        })
    };
    Host {
        hostname: field("sys/kernel/hostname"),
        boot_id: field("sys/kernel/random/boot_id"),
        kernel: field("sys/kernel/osrelease"),
        sensor_version: env!("CARGO_PKG_VERSION").to_string(),
        clock_ticks: cfg.clock_ticks.unwrap_or_else(clock_ticks_per_second),
    }
}

fn numeric_pids(proc_root: &Path, sink: &mut Sink) -> Vec<u32> {
    let mut pids: Vec<u32> = match fs::read_dir(proc_root) {
        Ok(entries) => entries
            .flatten()
            .filter_map(|e| e.file_name().to_str()?.parse::<u32>().ok())
            .filter(|p| *p > 0)
            .collect(),
        Err(e) => {
            sink.error("proc".into(), e.to_string());
            Vec::new()
        }
    };
    pids.sort_unstable();
    pids
}

/// A container process found by the first, cheap pass (cgroup and start time only).
#[derive(Clone)]
struct Candidate {
    pid: u32,
    start_ticks: u64,
    cgroup: String,
    /// The container: the part of the cgroup path the filter matched.
    container: String,
}

fn candidate(cfg: &SnapshotConfig, pid: u32, sink: &mut Sink) -> Option<Candidate> {
    let dir = match ProcDir::open(&cfg.proc_root, pid) {
        Ok(d) => d,
        Err(e) => {
            if !is_vanished(&e) {
                sink.error(format!("pid {pid}"), e.to_string());
            }
            return None;
        }
    };
    let text = match dir.read_string("cgroup", 64 * 1024) {
        Ok((t, _)) => t,
        Err(e) => {
            if !is_vanished(&e) {
                sink.error(format!("pid {pid} cgroup"), e.to_string());
            }
            return None;
        }
    };
    let cgroup = parse::parse_cgroup_v2(&text)?;
    let matched = cfg.cgroup_filters.iter().find_map(|f| f.find(&cgroup))?;
    let key = matched.as_str().trim_matches('/');
    let container = if key.is_empty() { cgroup.as_str() } else { key }.to_string();
    let stat = dir
        .read_string("stat", 16 * 1024)
        .ok()
        .and_then(|(t, _)| parse::parse_stat(&t))?;
    Some(Candidate {
        pid,
        start_ticks: stat.start_ticks,
        cgroup,
        container,
    })
}

/// Applies the per-container and global process caps. Containers share the global cap round-robin
/// (lowest pids first within each), so one container's fork bomb cannot starve the rest.
fn select_candidates(all: Vec<Candidate>, limits: &Limits, sink: &mut Sink) -> Vec<Candidate> {
    let mut groups: BTreeMap<String, Vec<Candidate>> = BTreeMap::new();
    for c in all {
        groups.entry(c.container.clone()).or_default().push(c);
    }
    let mut over_quota = Vec::new();
    for (key, list) in groups.iter_mut() {
        if list.len() > limits.container_processes {
            list.truncate(limits.container_processes);
            over_quota.push(key.clone());
        }
    }
    for key in over_quota.iter().take(32) {
        sink.truncated.push(format!("container {key} processes"));
    }
    if over_quota.len() > 32 {
        sink.truncated.push(format!(
            "container processes ({} containers over the quota)",
            over_quota.len()
        ));
    }
    let total: usize = groups.values().map(Vec::len).sum();
    let mut selected = Vec::with_capacity(total.min(limits.max_processes));
    if total <= limits.max_processes {
        selected.extend(groups.into_values().flatten());
    } else {
        sink.truncated.push("processes".into());
        'rounds: for depth in 0..limits.container_processes {
            for list in groups.values() {
                if let Some(c) = list.get(depth) {
                    if selected.len() >= limits.max_processes {
                        break 'rounds;
                    }
                    selected.push(c.clone());
                }
            }
        }
    }
    selected.sort_unstable_by_key(|c| c.pid);
    selected
}

/// A process read, with what the later passes need.
struct Collected {
    process: Process,
    container: String,
    start_ticks: u64,
    tid: Option<u32>,
    hash_key: Option<FileKey>,
}

#[derive(Default)]
struct Budget {
    total: usize,
    per_container: HashMap<String, usize>,
}

fn json_len<T: serde::Serialize>(value: &T) -> usize {
    serde_json::to_vec(value).map_or(usize::MAX, |v| v.len())
}

fn fatal(msg: &str) -> ! {
    log(&format!(
        "FATAL {msg}; exiting so the supervisor restarts the sensor"
    ));
    std::process::exit(1)
}

pub struct SnapshotEngine {
    cfg: SnapshotConfig,
    store: Arc<HashStore>,
    probe: Probe,
    /// (pid, start ticks) whose reads blocked: read only stat / status / namespaces from now on.
    stuck: HashSet<(u32, u64)>,
}

impl SnapshotEngine {
    pub fn new(cfg: SnapshotConfig) -> Self {
        let store = Arc::new(HashStore::new(
            cfg.hash_max_bytes.unwrap_or(DEFAULT_HASH_MAX_BYTES),
        ));
        let probe = Probe::new(cfg.limits.probe_timeout, cfg.limits.abandoned_limit);
        Self {
            cfg,
            store,
            probe,
            stuck: HashSet::new(),
        }
    }

    #[cfg(test)]
    pub fn stuck_len(&self) -> usize {
        self.stuck.len()
    }

    #[cfg(test)]
    pub fn hash_cache_len(&self) -> usize {
        self.store.len()
    }

    fn read_one(&mut self, cand: &Candidate, deep: bool) -> Outcome<crate::process::ProcessRead> {
        let root = self.cfg.proc_root.clone();
        let store = self.store.clone();
        let req = Request {
            pid: cand.pid,
            start_ticks: cand.start_ticks,
            cgroup: cand.cgroup.clone(),
            deep,
        };
        self.probe.run(move |_| read_process(&root, &req, &store))
    }

    fn collect_processes(&mut self, sink: &mut Sink) -> (Vec<Collected>, usize) {
        let mut candidates = Vec::new();
        for pid in numeric_pids(&self.cfg.proc_root, sink) {
            candidates.extend(candidate(&self.cfg, pid, sink));
        }
        let listed: HashSet<(u32, u64)> =
            candidates.iter().map(|c| (c.pid, c.start_ticks)).collect();
        self.stuck.retain(|k| listed.contains(k));
        let selected = select_candidates(candidates, &self.cfg.limits, sink);
        let mut out = Vec::with_capacity(selected.len());
        let (mut blocked, mut libs_cut, mut slimmed, mut dropped) = (0, 0, 0, 0);
        let mut budget = Budget::default();
        // Processes get at most 3/4 of the snapshot; the rest is for the network namespaces.
        let process_budget = self.cfg.limits.total_bytes / 4 * 3;
        for cand in selected {
            let key = (cand.pid, cand.start_ticks);
            let mut deep = !self.stuck.contains(&key);
            let read = loop {
                match self.read_one(&cand, deep) {
                    Outcome::Done(read) => break Some(read),
                    Outcome::TimedOut if deep => {
                        self.stuck.insert(key);
                        deep = false;
                    }
                    Outcome::TimedOut => {
                        sink.error(format!("pid {}", cand.pid), "read timed out".into());
                        break None;
                    }
                    Outcome::Overflow => fatal("too many blocked /proc reads"),
                    Outcome::Failed => {
                        sink.error(format!("pid {}", cand.pid), "reader failed".into());
                        break None;
                    }
                }
            };
            let Some(read) = read else { continue };
            for note in &read.notes {
                sink.error(format!("pid {}", cand.pid), note.clone());
            }
            let Some(mut process) = read.process else {
                continue;
            };
            if self.stuck.contains(&key) {
                blocked += 1;
            }
            libs_cut += usize::from(read.libraries_truncated);
            let container_used = budget
                .per_container
                .entry(cand.container.clone())
                .or_default();
            let mut size = json_len(&process);
            let limits = &self.cfg.limits;
            if budget.total + size > process_budget
                || *container_used + size > limits.container_bytes
            {
                process.libraries.clear();
                process.argv.clear();
                process.argv_truncated = true;
                size = json_len(&process);
                slimmed += 1;
                if budget.total + size > process_budget
                    || *container_used + size > limits.container_bytes
                {
                    dropped += 1;
                    continue;
                }
            }
            budget.total += size;
            *container_used += size;
            out.push(Collected {
                process,
                container: cand.container,
                start_ticks: cand.start_ticks,
                tid: read.tid,
                hash_key: read.hash_key,
            });
        }
        if self.probe.abandoned_threads() > 0 {
            log(&format!(
                "{} probe thread(s) still blocked in /proc reads",
                self.probe.abandoned_threads()
            ));
        }
        sink.truncated_count(
            "blocked reads: exe, cmdline and libraries not read",
            blocked,
        );
        sink.truncated_count("libraries", libs_cut);
        sink.truncated_count(
            "process detail dropped for the byte budget",
            slimmed - dropped,
        );
        sink.truncated_count("processes dropped for the byte budget", dropped);
        (out, budget.total)
    }

    /// Hashes executables not in the cache, round-robin over containers, smallest first, within the
    /// per-snapshot budget. Only new hashing spends it.
    fn hash_executables(&mut self, entries: &mut [Collected], sink: &mut Sink) {
        let mut by_key: HashMap<FileKey, Vec<usize>> = HashMap::new();
        for (i, e) in entries.iter().enumerate() {
            if let Some(key) = e.hash_key {
                by_key.entry(key).or_default().push(i);
            }
        }
        let mut per_container: BTreeMap<String, Vec<FileKey>> = BTreeMap::new();
        let mut placed: HashSet<FileKey> = HashSet::new();
        for (key, idx) in &by_key {
            for i in idx {
                if placed.insert(*key) {
                    per_container
                        .entry(entries[*i].container.clone())
                        .or_default()
                        .push(*key);
                }
            }
        }
        for keys in per_container.values_mut() {
            keys.sort_unstable_by_key(|k| (k.2, k.0, k.1));
        }
        let mut budget = self.cfg.limits.hash_budget;
        let mut exhausted = 0usize;
        let rounds = per_container.values().map(Vec::len).max().unwrap_or(0);
        for depth in 0..rounds {
            for keys in per_container.values() {
                let Some(key) = keys.get(depth) else { continue };
                if key.2 > budget {
                    exhausted += 1;
                    self.fill(
                        entries,
                        &by_key[key],
                        Err("per-run hashing budget exhausted".into()),
                        sink,
                    );
                    continue;
                }
                match self.hash_one(entries, &by_key[key], key) {
                    Some(result) => {
                        budget -= key.2;
                        if result.is_ok() {
                            self.store.insert(*key, result.clone());
                        }
                        self.fill(entries, &by_key[key], result, sink);
                    }
                    None => self.fill(
                        entries,
                        &by_key[key],
                        Err("no process left to read it through".into()),
                        sink,
                    ),
                }
            }
        }
        let capped = entries
            .iter()
            .filter(|e| {
                e.process.exe.as_ref().is_some_and(|x| {
                    x.sha256.is_none()
                        && x.error.as_ref().is_some_and(|m| m.contains("hashing cap"))
                })
            })
            .map(|e| {
                e.process
                    .exe
                    .as_ref()
                    .map(|x| (x.dev.clone(), x.ino.clone()))
            })
            .collect::<HashSet<_>>()
            .len();
        sink.truncated_count("executables over the hashing cap, not hashed", capped);
        sink.truncated_count(
            "executables not hashed: per-snapshot budget exhausted",
            exhausted,
        );
    }

    /// Hashes through the first holder that still exists. `None` when none could be opened.
    fn hash_one(
        &mut self,
        entries: &[Collected],
        holders: &[usize],
        key: &FileKey,
    ) -> Option<Result<String, String>> {
        for &i in holders.iter().take(3) {
            let e = &entries[i];
            let (root, pid, start, tid, key) = (
                self.cfg.proc_root.clone(),
                e.process.pid,
                e.start_ticks,
                e.tid,
                *key,
            );
            let outcome =
                self.probe.run(
                    move |progress| match ProcDir::view(&root, pid, start, tid) {
                        Ok(view) => Some(hash_exe(&view, &key, progress)),
                        Err(_) => None,
                    },
                );
            match outcome {
                Outcome::Done(Some(result)) => return Some(result),
                Outcome::Done(None) => continue,
                Outcome::TimedOut => {
                    self.stuck.insert((pid, start));
                    return Some(Err("hashing timed out (blocked read)".into()));
                }
                Outcome::Overflow => fatal("too many blocked /proc reads"),
                Outcome::Failed => return Some(Err("hashing failed".into())),
            }
        }
        None
    }

    fn fill(
        &self,
        entries: &mut [Collected],
        idx: &[usize],
        result: Result<String, String>,
        sink: &mut Sink,
    ) {
        for &i in idx {
            let e = &mut entries[i];
            let pid = e.process.pid;
            if let Some(exe) = e.process.exe.as_mut() {
                match &result {
                    Ok(h) => exe.sha256 = Some(h.clone()),
                    Err(m) => {
                        exe.error = Some(m.clone());
                        sink.error(format!("pid {pid}"), format!("exe: {m}"));
                    }
                }
            }
        }
    }

    fn collect_netns(&self, entries: &[Collected], used: usize, sink: &mut Sink) -> Vec<Netns> {
        let mut groups: BTreeMap<&str, Vec<Member>> = BTreeMap::new();
        for e in entries.iter().filter(|e| e.process.netns != "0") {
            groups
                .entry(e.process.netns.as_str())
                .or_default()
                .push(Member {
                    pid: e.process.pid,
                    start_ticks: e.start_ticks,
                    tid: e.tid,
                });
        }
        let mut out = Vec::new();
        let mut used = used;
        let (mut fd_cut, mut dropped, mut cut_sockets) = (0usize, 0usize, 0usize);
        for (inode, members) in groups {
            let mut report = read_netns(&self.cfg.proc_root, inode, &members);
            sink.truncated.append(&mut report.truncated);
            for e in report.errors {
                sink.error(e.scope, e.message);
            }
            fd_cut += report.fd_truncated;
            let Some(mut netns) = report.netns else {
                continue;
            };
            if netns.interfaces.len() > MAX_INTERFACES_PER_NETNS {
                netns.interfaces.truncate(MAX_INTERFACES_PER_NETNS);
                sink.truncated.push(format!("netns {inode} interfaces"));
            }
            let left = self.cfg.limits.total_bytes.saturating_sub(used);
            let size = json_len(&netns);
            if size > left {
                let socket_bytes = json_len(&netns.sockets);
                let base = size - socket_bytes;
                if base > left {
                    dropped += 1;
                    continue;
                }
                let keep = netns.sockets.len() * (left - base) / socket_bytes.max(1);
                netns.sockets = select_balanced(std::mem::take(&mut netns.sockets), keep).0;
                cut_sockets += 1;
            }
            used += json_len(&netns);
            out.push(netns);
        }
        sink.truncated_count("fd tables cut at the per-process limit, processes", fd_cut);
        sink.truncated_count(
            "netns sockets cut for the byte budget, namespaces",
            cut_sockets,
        );
        sink.truncated_count("netns dropped for the byte budget", dropped);
        out
    }

    pub fn take(&mut self) -> Snapshot {
        let mut sink = Sink::default();
        let host = read_host(&self.cfg, &mut sink);
        self.store.begin_snapshot();
        let (mut entries, used) = self.collect_processes(&mut sink);
        self.hash_executables(&mut entries, &mut sink);
        let netns = self.collect_netns(&entries, used, &mut sink);
        if sink.dropped_errors {
            sink.truncated.push("errors".into());
        }
        Snapshot {
            version: OBSERVATION_VERSION,
            taken_at: now_rfc3339(),
            host,
            processes: entries.into_iter().map(|e| e.process).collect(),
            netns,
            truncated: sink.truncated,
            errors: sink.errors,
        }
    }
}

/// One snapshot with a fresh engine (the one-shot `snapshot` command).
pub fn take_snapshot(cfg: SnapshotConfig) -> Snapshot {
    SnapshotEngine::new(cfg).take()
}

#[cfg(test)]
mod tests;
