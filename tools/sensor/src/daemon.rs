//! `run`: three threads. The snapshot thread never waits for the network (it only pushes into a bounded
//! outbox), the sender drains the outbox as numbered reports, the artifact worker serves fetch requests.

use crate::artifacts::{self, ArtifactJob};
use crate::enroll::read_credential;
use crate::http::Client;
use crate::sender;
use crate::snapshot::{SnapshotConfig, SnapshotEngine};
use crate::util::log;
use flate2::write::GzEncoder;
use flate2::Compression;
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

/// Bytes the outbox may hold (gzip-compressed snapshots), besides the count limit.
pub const OUTBOX_MAX_BYTES: usize = 64 * 1024 * 1024;
/// The snapshot loop must finish a snapshot within this many intervals (and at least `WATCHDOG_MIN`).
const WATCHDOG_INTERVALS: u64 = 5;
const WATCHDOG_MIN: Duration = Duration::from_secs(120);

/// True when no snapshot completed for too long: the loop is wedged on something no deadline covers.
pub fn watchdog_expired(since_last: Duration, interval: Duration) -> bool {
    since_last > (interval * WATCHDOG_INTERVALS as u32).max(WATCHDOG_MIN)
}

struct Outbox {
    items: VecDeque<Vec<u8>>,
    bytes: usize,
}

/// State shared by the snapshot and sender threads.
pub struct Shared {
    queue: Mutex<Outbox>,
    wake: Condvar,
    outbox_max: usize,
    outbox_max_bytes: usize,
    started: Instant,
    /// Milliseconds after `started` at which the last snapshot completed.
    last_snapshot_ms: AtomicU64,
    /// Snapshots dropped from the outbox since the run started.
    pub dropped: AtomicU64,
    /// Seconds between snapshots: what the inspector last asked for, clamped.
    pub interval_s: AtomicU64,
    pub min_interval: u64,
}

impl Shared {
    fn new(cfg: &RunConfig) -> Self {
        Self {
            queue: Mutex::new(Outbox {
                items: VecDeque::new(),
                bytes: 0,
            }),
            wake: Condvar::new(),
            outbox_max: cfg.outbox_max.max(1),
            outbox_max_bytes: OUTBOX_MAX_BYTES,
            started: Instant::now(),
            last_snapshot_ms: AtomicU64::new(0),
            dropped: AtomicU64::new(0),
            interval_s: AtomicU64::new(clamp_interval(cfg.interval, cfg.min_interval)),
            min_interval: cfg.min_interval,
        }
    }

    pub fn interval(&self) -> Duration {
        Duration::from_secs(self.interval_s.load(Ordering::Relaxed))
    }

    /// Records that a snapshot completed (the watchdog's progress signal).
    pub fn mark_snapshot(&self) {
        let ms = self.started.elapsed().as_millis() as u64;
        self.last_snapshot_ms.store(ms, Ordering::Relaxed);
    }

    pub fn since_last_snapshot(&self) -> Duration {
        let last = Duration::from_millis(self.last_snapshot_ms.load(Ordering::Relaxed));
        self.started.elapsed().saturating_sub(last)
    }

    /// Queues a compressed snapshot; when the count or byte limit is exceeded the oldest ones are
    /// dropped and counted. A single snapshot larger than the byte limit is kept alone.
    pub fn push(&self, snapshot: Vec<u8>) {
        let mut q = self.queue.lock().unwrap_or_else(|e| e.into_inner());
        while !q.items.is_empty()
            && (q.items.len() >= self.outbox_max
                || q.bytes + snapshot.len() > self.outbox_max_bytes)
        {
            if let Some(old) = q.items.pop_front() {
                q.bytes -= old.len();
            }
            let total = self.dropped.fetch_add(1, Ordering::Relaxed) + 1;
            log(&format!(
                "outbox full: dropped the oldest snapshot ({total} dropped this run)"
            ));
        }
        q.bytes += snapshot.len();
        q.items.push_back(snapshot);
        self.wake.notify_one();
    }

    /// The oldest snapshot (gzip), or None when `deadline` passes with nothing queued (time for a heartbeat).
    pub fn pop_until(&self, deadline: Instant) -> Option<Vec<u8>> {
        let mut q = self.queue.lock().unwrap_or_else(|e| e.into_inner());
        loop {
            if let Some(s) = q.items.pop_front() {
                q.bytes -= s.len();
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

/// Serializes straight into a gzip stream: the JSON text never exists in memory as a whole.
fn compress_snapshot(snapshot: &crate::model::Snapshot) -> Result<Vec<u8>, String> {
    let mut enc = GzEncoder::new(Vec::new(), Compression::fast());
    serde_json::to_writer(&mut enc, snapshot).map_err(|e| e.to_string())?;
    enc.finish().map_err(|e| e.to_string())
}

fn snapshot_loop(cfg: SnapshotConfig, shared: Arc<Shared>) {
    let mut engine = SnapshotEngine::new(cfg);
    loop {
        let started = Instant::now();
        let snapshot = engine.take();
        // Compress and free the structure before queueing, so memory holds one form at a time.
        let packed = compress_snapshot(&snapshot);
        drop(snapshot);
        match packed {
            Ok(gz) => shared.push(gz),
            Err(e) => log(&format!("snapshot not serializable: {e}")),
        }
        shared.mark_snapshot();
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
        if watchdog_expired(shared.since_last_snapshot(), shared.interval()) {
            return Err(format!(
                "no snapshot completed for {}s (a read is wedged)",
                shared.since_last_snapshot().as_secs()
            ));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn watchdog_waits_five_intervals_but_at_least_two_minutes() {
        let s = Duration::from_secs;
        assert!(!watchdog_expired(s(100), s(60)));
        assert!(!watchdog_expired(s(300), s(60)));
        assert!(watchdog_expired(s(301), s(60)));
        assert!(!watchdog_expired(s(119), s(10)));
        assert!(watchdog_expired(s(121), s(10)));
    }

    #[test]
    fn outbox_is_bounded_by_bytes_and_count() {
        let cfg = RunConfig {
            inspector: String::new(),
            credential_file: PathBuf::new(),
            ca: None,
            interval: 60,
            outbox_max: 8,
            min_interval: 10,
            proc_root: PathBuf::new(),
            filters: Vec::new(),
            hash_max_bytes: None,
        };
        let mut shared = Shared::new(&cfg);
        shared.outbox_max_bytes = 100;
        for _ in 0..5 {
            shared.push(vec![0u8; 40]);
        }
        let q = shared.queue.lock().unwrap();
        assert_eq!(q.items.len(), 2);
        assert_eq!(q.bytes, 80);
        drop(q);
        assert_eq!(shared.dropped.load(Ordering::Relaxed), 3);
        shared.push(vec![0u8; 500]);
        assert_eq!(shared.queue.lock().unwrap().items.len(), 1);
    }

    #[test]
    fn clamps_to_contract_bounds() {
        assert_eq!(clamp_interval(1, MIN_INTERVAL_S), 10);
        assert_eq!(clamp_interval(60, MIN_INTERVAL_S), 60);
        assert_eq!(clamp_interval(99_999, MIN_INTERVAL_S), 3600);
        assert_eq!(clamp_interval(1, 1), 1);
    }
}
