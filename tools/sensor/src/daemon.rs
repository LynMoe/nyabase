//! `run`: three threads. The snapshot thread never waits for the network (it only pushes into a bounded
//! outbox), the sender drains the outbox as numbered reports, the artifact worker serves fetch requests.

use crate::artifacts::{self, ArtifactJob};
use crate::enroll::read_credential;
use crate::http::Client;
use crate::sender;
use crate::snapshot::{take_snapshot, SnapshotConfig};
use crate::util::log;
use std::collections::VecDeque;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::sync_channel;
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant};

/// Contract bounds of the cadence (`INSPECTION_SENSOR_MIN/MAX_INTERVAL_S`).
pub const MIN_INTERVAL_S: u64 = 10;
pub const MAX_INTERVAL_S: u64 = 3600;

pub struct RunConfig {
    pub inspector: String,
    pub credential_file: PathBuf,
    pub ca: Option<PathBuf>,
    pub interval: u64,
    pub outbox_max: usize,
    /// Lower clamp of the interval; only tests lower it below the contract minimum.
    pub min_interval: u64,
    pub proc_root: PathBuf,
    pub filters: Vec<String>,
    pub hash_max_bytes: Option<u64>,
}

pub fn clamp_interval(seconds: u64, min: u64) -> u64 {
    seconds.clamp(min, MAX_INTERVAL_S.max(min))
}

/// State shared by the snapshot and sender threads.
pub struct Shared {
    queue: Mutex<VecDeque<String>>,
    wake: Condvar,
    outbox_max: usize,
    /// Snapshots dropped from the outbox since the run started.
    pub dropped: AtomicU64,
    /// Seconds between snapshots: what the inspector last asked for, clamped.
    pub interval_s: AtomicU64,
    pub min_interval: u64,
}

impl Shared {
    fn new(cfg: &RunConfig) -> Self {
        Self {
            queue: Mutex::new(VecDeque::new()),
            wake: Condvar::new(),
            outbox_max: cfg.outbox_max.max(1),
            dropped: AtomicU64::new(0),
            interval_s: AtomicU64::new(clamp_interval(cfg.interval, cfg.min_interval)),
            min_interval: cfg.min_interval,
        }
    }

    pub fn interval(&self) -> Duration {
        Duration::from_secs(self.interval_s.load(Ordering::Relaxed))
    }

    /// Queues a serialized snapshot; when full the oldest one is dropped and counted.
    pub fn push(&self, snapshot: String) {
        let mut q = self.queue.lock().unwrap_or_else(|e| e.into_inner());
        while q.len() >= self.outbox_max {
            q.pop_front();
            let total = self.dropped.fetch_add(1, Ordering::Relaxed) + 1;
            log(&format!(
                "outbox full: dropped the oldest snapshot ({total} dropped this run)"
            ));
        }
        q.push_back(snapshot);
        self.wake.notify_one();
    }

    /// The oldest snapshot, or None when `deadline` passes with nothing queued (time for a heartbeat).
    pub fn pop_until(&self, deadline: Instant) -> Option<String> {
        let mut q = self.queue.lock().unwrap_or_else(|e| e.into_inner());
        loop {
            if let Some(s) = q.pop_front() {
                return Some(s);
            }
            let now = Instant::now();
            if now >= deadline {
                return None;
            }
            q = self
                .wake
                .wait_timeout(q, deadline - now)
                .unwrap_or_else(|e| e.into_inner())
                .0;
        }
    }
}

fn snapshot_loop(cfg: SnapshotConfig, shared: Arc<Shared>) {
    loop {
        let started = Instant::now();
        match serde_json::to_string(&take_snapshot(&cfg)) {
            Ok(json) => shared.push(json),
            Err(e) => log(&format!("snapshot not serializable: {e}")),
        }
        // Sleep in short slices so a new interval from the inspector applies promptly.
        while started.elapsed() < shared.interval() {
            thread::sleep(Duration::from_millis(250));
        }
    }
}

pub fn run(cfg: RunConfig) -> Result<(), String> {
    let credential = read_credential(&cfg.credential_file)?;
    let client = Arc::new(Client::new(&cfg.inspector, cfg.ca.as_deref())?);
    let snap_cfg = SnapshotConfig::new(
        cfg.proc_root.clone(),
        &cfg.filters,
        cfg.hash_max_bytes,
        None,
    )?;
    let shared = Arc::new(Shared::new(&cfg));
    let credential = Arc::new(credential);
    let (jobs_tx, jobs_rx) = sync_channel::<ArtifactJob>(16);
    log(&format!(
        "starting: interval {}s, outbox {}",
        shared.interval_s.load(Ordering::Relaxed),
        cfg.outbox_max
    ));

    let mut handles = Vec::new();
    {
        let shared = shared.clone();
        handles.push((
            "snapshot",
            thread::spawn(move || snapshot_loop(snap_cfg, shared)),
        ));
    }
    {
        let (client, credential, shared) = (client.clone(), credential.clone(), shared.clone());
        let proc_root = cfg.proc_root.clone();
        handles.push((
            "sender",
            thread::spawn(move || sender::run(client, credential, shared, jobs_tx, proc_root)),
        ));
    }
    {
        let proc_root = cfg.proc_root.clone();
        handles.push((
            "artifacts",
            thread::spawn(move || artifacts::run(client, credential, jobs_rx, proc_root)),
        ));
    }
    // The threads loop forever; if one ends (a panic), exit so the supervisor restarts the process.
    loop {
        thread::sleep(Duration::from_secs(1));
        if let Some((name, _)) = handles.iter().find(|(_, h)| h.is_finished()) {
            return Err(format!("{name} thread stopped unexpectedly"));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clamps_to_contract_bounds() {
        assert_eq!(clamp_interval(1, MIN_INTERVAL_S), 10);
        assert_eq!(clamp_interval(60, MIN_INTERVAL_S), 60);
        assert_eq!(clamp_interval(99_999, MIN_INTERVAL_S), 3600);
        assert_eq!(clamp_interval(1, 1), 1);
    }
}
