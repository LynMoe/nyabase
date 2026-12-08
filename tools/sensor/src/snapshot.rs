//! Builds one snapshot: walk /proc, keep container processes, read their network namespaces.

use crate::model::{Host, Netns, Process, SensorError, Snapshot, OBSERVATION_VERSION};
use crate::netns::read_netns;
use crate::parse;
use crate::process::{read_process, HashCache};
use crate::util::{is_vanished, now_rfc3339, read_string_capped, read_trimmed};
use regex::Regex;
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

pub const MAX_PROCESSES: usize = 16_384;
const MAX_ERRORS: usize = 500;
const DEFAULT_HASH_MAX_BYTES: u64 = 256 * 1024 * 1024;

/// Anchored on path components, like packages/agent/src/container-cgroup.ts.
pub const DEFAULT_CGROUP_FILTERS: [&str; 2] = [
    r"(?i)(^|/)lxc\.payload\.nyc-[0-9a-f]{32}(/|$)",
    r"(?i)(^|/)incus-([A-Za-z0-9][A-Za-z0-9._-]*-)?nyc-[0-9a-f]{32}\.scope(/|$)",
];

pub struct SnapshotConfig {
    pub proc_root: PathBuf,
    pub cgroup_filters: Vec<Regex>,
    pub hash_max_bytes: Option<u64>,
    pub clock_ticks: Option<u64>,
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
    fn error(&mut self, scope: String, message: String) {
        if self.errors.len() >= MAX_ERRORS {
            self.dropped_errors = true;
        } else {
            self.errors.push(SensorError { scope, message });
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

fn matching_cgroup(cfg: &SnapshotConfig, pid: u32, sink: &mut Sink) -> Option<String> {
    let path = cfg.proc_root.join(pid.to_string()).join("cgroup");
    let text = match read_string_capped(&path, 64 * 1024) {
        Ok((t, _)) => t,
        Err(e) => {
            if !is_vanished(&e) {
                sink.error(format!("pid {pid} cgroup"), e.to_string());
            }
            return None;
        }
    };
    let cgroup = parse::parse_cgroup_v2(&text)?;
    cfg.cgroup_filters
        .iter()
        .any(|f| f.is_match(&cgroup))
        .then_some(cgroup)
}

fn collect_processes(cfg: &SnapshotConfig, sink: &mut Sink) -> Vec<Process> {
    let mut cache = HashCache::new(cfg.hash_max_bytes.unwrap_or(DEFAULT_HASH_MAX_BYTES));
    let mut processes = Vec::new();
    for pid in numeric_pids(&cfg.proc_root, sink) {
        let Some(cgroup) = matching_cgroup(cfg, pid, sink) else {
            continue;
        };
        if processes.len() >= MAX_PROCESSES {
            sink.truncated.push("processes".into());
            break;
        }
        let read = read_process(&cfg.proc_root, pid, &cgroup, &mut cache);
        for note in read.notes {
            sink.error(format!("pid {pid}"), note);
        }
        processes.extend(read.process);
    }
    processes
}

fn collect_netns(cfg: &SnapshotConfig, processes: &[Process], sink: &mut Sink) -> Vec<Netns> {
    let mut groups: BTreeMap<&str, Vec<u32>> = BTreeMap::new();
    for p in processes.iter().filter(|p| p.netns != "0") {
        groups.entry(p.netns.as_str()).or_default().push(p.pid);
    }
    let mut out = Vec::new();
    for (inode, members) in groups {
        let mut errors = Vec::new();
        out.extend(read_netns(
            &cfg.proc_root,
            inode,
            &members,
            &mut errors,
            &mut sink.truncated,
        ));
        for e in errors {
            sink.error(e.scope, e.message);
        }
    }
    out
}

pub fn take_snapshot(cfg: &SnapshotConfig) -> Snapshot {
    let mut sink = Sink::default();
    let host = read_host(cfg, &mut sink);
    let processes = collect_processes(cfg, &mut sink);
    let netns = collect_netns(cfg, &processes, &mut sink);
    if sink.dropped_errors {
        sink.truncated.push("errors".into());
    }
    Snapshot {
        version: OBSERVATION_VERSION,
        taken_at: now_rfc3339(),
        host,
        processes,
        netns,
        truncated: sink.truncated,
        errors: sink.errors,
    }
}
