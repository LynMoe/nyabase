//! Artifact worker: serves `artifact.fetch` requests one at a time, streaming the tar into the PUT
//! (a producer thread writes it into a pipe, so nothing but one executable is ever held in memory).

use crate::fetch::{open_checked, read_chunks, run_fetch_with, Source, DEFAULT_MAX_BYTES};
use crate::http::Client;
use crate::model::ArtifactRequest;
use crate::probe::{ItemStream, Next, Probe};
use crate::process::hash_deadline;
use crate::util::log;
use serde_json::Value;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::mpsc::Receiver;
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

/// `INSPECTION_SENSOR_ARTIFACT_MAX_BYTES`.
pub const ARTIFACT_MAX_BYTES: u64 = 768 * 1024 * 1024;
/// `INSPECTION_SENSOR_FETCH_MAX_ITEMS`.
const FETCH_MAX_ITEMS: usize = 16;

/// Deadline for opening / statting one executable; reading it extends it by `hash_deadline(size)`.
const READ_OPEN_TIMEOUT: Duration = Duration::from_secs(30);
/// Reads still stuck (abandoned but not returned) before new items fail fast instead of spawning more.
const STUCK_READ_LIMIT: usize = 4;
/// The sensor exits (systemd restarts it) when the stuck count has stayed at the limit this long.
const STUCK_EXIT_AFTER: Duration = Duration::from_secs(600);
/// Assumed minimum upload speed when sizing the PUT's overall bound.
const UPLOAD_MIN_BYTES_PER_SEC: u64 = 2 * 1024 * 1024;
const PUT_BASE: Duration = Duration::from_secs(120);

/// Overall bound for one job's PUT: every item may take its full read deadline, then the tar goes
/// out at the assumed minimum speed.
fn put_deadline(items: usize) -> Duration {
    let per_item = READ_OPEN_TIMEOUT + hash_deadline(DEFAULT_MAX_BYTES);
    PUT_BASE
        + per_item * items as u32
        + Duration::from_secs(ARTIFACT_MAX_BYTES / UPLOAD_MIN_BYTES_PER_SEC)
}

pub struct ArtifactJob {
    pub id: String,
    pub items: Vec<ArtifactRequest>,
}

/// The inspector repeats a pending request in every report response until its upload arrives, so a
/// long upload would be queued (and sent) again on every report: the ids handed to the worker are
/// remembered, and a repeat is ignored. Bounded: the oldest ids are forgotten first.
pub struct RecentJobs {
    ids: std::collections::VecDeque<String>,
}

impl RecentJobs {
    const KEEP: usize = 64;

    pub fn new() -> Self {
        Self {
            ids: std::collections::VecDeque::with_capacity(Self::KEEP),
        }
    }

    /// True the first time `id` is seen (and remembers it).
    pub fn first_time(&mut self, id: &str) -> bool {
        if self.ids.iter().any(|known| known == id) {
            return false;
        }
        if self.ids.len() == Self::KEEP {
            self.ids.pop_front();
        }
        self.ids.push_back(id.to_string());
        true
    }

    /// Forgets `id` (its job could not be queued, so a later repeat must be taken).
    pub fn forget(&mut self, id: &str) {
        self.ids.retain(|known| known != id);
    }
}

impl Default for RecentJobs {
    fn default() -> Self {
        Self::new()
    }
}

fn is_uuid(id: &str) -> bool {
    id.len() == 36 && id.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-')
}

/// Keeps the `artifact.fetch` requests; other kinds (newer inspectors) and malformed ones are ignored.
pub fn parse_requests(raw: &[Value]) -> Vec<ArtifactJob> {
    let mut jobs = Vec::new();
    for value in raw {
        if value.get("kind").and_then(Value::as_str) != Some("artifact.fetch") {
            continue;
        }
        let id = value.get("id").and_then(Value::as_str).unwrap_or("");
        let items: Option<Vec<ArtifactRequest>> = value
            .get("items")
            .and_then(|i| serde_json::from_value(i.clone()).ok());
        match items {
            Some(items) if is_uuid(id) && !items.is_empty() && items.len() <= FETCH_MAX_ITEMS => {
                jobs.push(ArtifactJob {
                    id: id.to_string(),
                    items,
                });
            }
            _ => log("ignoring a malformed artifact.fetch request"),
        }
    }
    jobs
}

/// Fails the write that would take the tar past the contract's upload bound.
struct Capped<W> {
    inner: W,
    left: u64,
}

impl<W: Write> Write for Capped<W> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        if buf.len() as u64 > self.left {
            return Err(io::Error::other("artifact tar over the upload cap"));
        }
        self.left -= buf.len() as u64;
        self.inner.write(buf)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.inner.flush()
    }
}

/// Reads the tar from the pipe; at its end reports whether the producer succeeded, so a truncated
/// tar aborts the upload instead of looking complete.
struct TarStream {
    pipe: io::PipeReader,
    producer: Option<JoinHandle<io::Result<()>>>,
}

impl Read for TarStream {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let n = self.pipe.read(buf)?;
        if n == 0 {
            if let Some(producer) = self.producer.take() {
                producer
                    .join()
                    .map_err(|_| io::Error::other("tar producer panicked"))??;
            }
        }
        Ok(n)
    }
}

/// What the probe thread sends for one item.
enum Msg {
    Opened(u64),
    Chunk(Vec<u8>),
    Failed(String),
}

/// Chunks in flight between the probe thread and the tar writer (an abandoned thread holds at most
/// `CHANNEL_SLOTS + 1` chunks of `CHUNK_BYTES`).
const CHANNEL_SLOTS: usize = 2;

/// Chunks of one executable, read on a probe thread under a deadline (extended by `hash_deadline(size)`
/// once the size is known; time the thread spends waiting for the writer is not counted).
struct GuardedSource {
    stream: ItemStream<Msg>,
    size: u64,
    pid: u32,
    delivered: u64,
}

impl Drop for GuardedSource {
    /// Everything was delivered: wait for the job to end (it has nothing left to do), so the worker
    /// thread is reused instead of being written off as abandoned when the stream is dropped.
    fn drop(&mut self) {
        if self.delivered >= self.size {
            while matches!(self.stream.recv(), Next::Item(_)) {}
        }
    }
}

impl Source for GuardedSource {
    fn size(&self) -> u64 {
        self.size
    }

    fn next_chunk(&mut self) -> Result<Option<Vec<u8>>, String> {
        match self.stream.recv() {
            Next::Item(Msg::Chunk(c)) => {
                self.delivered += c.len() as u64;
                Ok(Some(c))
            }
            Next::Item(Msg::Failed(e)) => Err(e),
            Next::Item(Msg::Opened(_)) | Next::End => Ok(None),
            Next::TimedOut => Err(format!("pid {}: read timed out", self.pid)),
        }
    }
}

/// Starts reading one item on the probe thread. A stuck read (hung network / FUSE mount) is abandoned
/// and becomes this item's error; while too many are still stuck, items fail without a read.
fn open_guarded(
    probe: &Mutex<Probe>,
    proc_root: &Path,
    req: &ArtifactRequest,
    max_bytes: u64,
) -> Result<Box<dyn Source>, String> {
    let pid = req.pid;
    let stream = {
        let mut probe = probe.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(stuck) = probe.saturated_for(Instant::now()) {
            if stuck >= STUCK_EXIT_AFTER {
                crate::util::log(&format!(
                    "FATAL {STUCK_READ_LIMIT} artifact reads stuck for {}s; exiting so the supervisor restarts the sensor",
                    stuck.as_secs()
                ));
                std::process::exit(1);
            }
            return Err(format!(
                "pid {pid}: not read, {} earlier reads are still stuck",
                probe.abandoned_threads()
            ));
        }
        let (root, req) = (proc_root.to_path_buf(), req.clone());
        probe.stream(CHANNEL_SLOTS, move |progress, tx| {
            let mut exe = match open_checked(&root, &req, max_bytes) {
                Ok(exe) => exe,
                Err(e) => {
                    let _ = tx.send(Msg::Failed(e));
                    return;
                }
            };
            progress.extend(hash_deadline(exe.size));
            if tx.send(Msg::Opened(exe.size)).is_err() {
                return;
            }
            let outcome = read_chunks(&mut exe.file, exe.size, pid, Some(progress), |chunk| {
                progress.while_consumer_busy(|| tx.send(Msg::Chunk(chunk)).is_ok())
            });
            if let Err(e) = outcome {
                let _ = tx.send(Msg::Failed(e));
            }
        })
    };
    let Some(mut stream) = stream else {
        return Err(format!("pid {pid}: read worker unavailable"));
    };
    match stream.recv() {
        Next::Item(Msg::Opened(size)) => Ok(Box::new(GuardedSource {
            stream,
            size,
            pid,
            delivered: 0,
        })),
        Next::Item(Msg::Failed(e)) => Err(e),
        Next::Item(Msg::Chunk(_)) | Next::End => {
            Err(format!("pid {pid}: read failed (worker ended early)"))
        }
        Next::TimedOut => Err(format!("pid {pid}: read timed out")),
    }
}

fn produce<W: Write>(
    probe: &Mutex<Probe>,
    proc_root: &Path,
    items: &[ArtifactRequest],
    max_bytes: u64,
    out: W,
) -> io::Result<()> {
    run_fetch_with(items, out, ARTIFACT_MAX_BYTES, |req| {
        open_guarded(probe, proc_root, req, max_bytes)
    })
}

fn start_tar(
    job: &ArtifactJob,
    proc_root: PathBuf,
    probe: Arc<Mutex<Probe>>,
) -> io::Result<TarStream> {
    let (pipe, writer) = io::pipe()?;
    let items = job.items.clone();
    let producer = thread::spawn(move || {
        let out = Capped {
            inner: io::BufWriter::new(writer),
            left: ARTIFACT_MAX_BYTES,
        };
        produce(&probe, &proc_root, &items, DEFAULT_MAX_BYTES, out)
    });
    Ok(TarStream {
        pipe,
        producer: Some(producer),
    })
}

pub fn run(
    client: Arc<Client>,
    credential: Arc<String>,
    jobs: Receiver<ArtifactJob>,
    proc_root: PathBuf,
) {
    let probe = Arc::new(Mutex::new(Probe::new(READ_OPEN_TIMEOUT, STUCK_READ_LIMIT)));
    while let Ok(job) = jobs.recv() {
        let result = start_tar(&job, proc_root.clone(), probe.clone())
            .map_err(|e| e.to_string())
            .and_then(|tar| {
                client
                    .put_stream(
                        &format!("/api/sensor/artifacts/{}", job.id),
                        &credential,
                        tar,
                        put_deadline(job.items.len()),
                    )
                    .map_err(|e| e.to_string())
            });
        match result {
            Ok(_) => log(&format!(
                "artifact request {} uploaded ({} items)",
                job.id,
                job.items.len()
            )),
            Err(e) => log(&format!("artifact request {} failed: {e}", job.id)),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::process::hex;
    use sha2::{Digest, Sha256};
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;

    const STAT: &str = "(x) S 1 0 0 0 0 0 0 0 0 0 1 1 0 0 0 0 1 0 777 0";

    #[test]
    fn a_repeated_request_is_queued_once_and_old_ids_are_forgotten() {
        let mut recent = RecentJobs::new();
        assert!(recent.first_time("a"));
        assert!(
            !recent.first_time("a"),
            "the inspector repeats pending requests in every response"
        );
        recent.forget("a");
        assert!(
            recent.first_time("a"),
            "a job that could not be queued is taken again"
        );
        for i in 0..RecentJobs::KEEP {
            assert!(recent.first_time(&format!("id-{i}")));
        }
        assert!(
            recent.first_time("a"),
            "bounded: the oldest id was forgotten"
        );
        assert!(!recent.first_time(&format!("id-{}", RecentJobs::KEEP - 1)));
    }

    fn proc_dir(name: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("nyabase-artifacts-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn add_pid(root: &Path, pid: u32) -> PathBuf {
        let d = root.join(pid.to_string());
        std::fs::create_dir_all(&d).unwrap();
        std::fs::write(d.join("stat"), format!("{pid} {STAT}")).unwrap();
        d.join("exe")
    }

    fn req(pid: u32, sha: &str) -> ArtifactRequest {
        ArtifactRequest {
            pid,
            start_ticks: "777".into(),
            sha256: sha.into(),
        }
    }

    fn entries(tar_bytes: &[u8]) -> Vec<(String, Vec<u8>)> {
        let mut archive = tar::Archive::new(tar_bytes);
        archive
            .entries()
            .unwrap()
            .map(|e| {
                let mut e = e.unwrap();
                let name = e.path().unwrap().to_string_lossy().into_owned();
                let mut data = Vec::new();
                e.read_to_end(&mut data).unwrap();
                (name, data)
            })
            .collect()
    }

    fn mkfifo(path: &Path) {
        let c = CString::new(path.as_os_str().as_bytes()).unwrap();
        assert_eq!(unsafe { libc::mkfifo(c.as_ptr(), 0o600) }, 0);
    }

    #[test]
    fn a_blocked_read_becomes_an_error_entry_and_the_next_item_and_job_run() {
        let root = proc_dir("blocked");
        let good = b"good executable".to_vec();
        let good_sha = hex(&Sha256::digest(&good));
        let stuck_sha = "a".repeat(64);
        // pid 1's exe is a FIFO nobody writes to: open() blocks like a hung FUSE mount.
        mkfifo(&add_pid(&root, 1));
        std::fs::write(add_pid(&root, 2), &good).unwrap();
        let probe = Mutex::new(Probe::new(Duration::from_millis(200), 4));
        let items = [req(1, &stuck_sha), req(2, &good_sha)];

        let started = std::time::Instant::now();
        let mut out = Vec::new();
        produce(&probe, &root, &items, DEFAULT_MAX_BYTES, &mut out).unwrap();
        assert!(started.elapsed() < Duration::from_secs(10));
        let got = entries(&out);
        assert_eq!(got[0], (good_sha.clone(), good.clone()));
        assert_eq!(got[1].0, "errors.json");
        let errors = String::from_utf8(got[1].1.clone()).unwrap();
        assert!(
            errors.contains(&stuck_sha) && errors.contains("read timed out"),
            "{errors}"
        );
        assert_eq!(probe.lock().unwrap().abandoned_threads(), 1);

        // The next job, on the same probe, still completes.
        let mut out = Vec::new();
        produce(&probe, &root, &items[1..], DEFAULT_MAX_BYTES, &mut out).unwrap();
        assert_eq!(entries(&out)[0], (good_sha, good));
    }

    #[test]
    fn stuck_reads_are_bounded_and_later_items_fail_fast() {
        let root = proc_dir("bounded");
        for pid in 1..=3 {
            mkfifo(&add_pid(&root, pid));
        }
        let probe = Mutex::new(Probe::new(Duration::from_millis(100), 2));
        let items: Vec<_> = (1..=3).map(|p| req(p, &format!("{p:0>64}"))).collect();
        let mut out = Vec::new();
        produce(&probe, &root, &items, DEFAULT_MAX_BYTES, &mut out).unwrap();
        let errors = String::from_utf8(entries(&out).pop().unwrap().1).unwrap();
        assert!(errors.matches("read timed out").count() == 2, "{errors}");
        assert!(errors.contains("still stuck"), "{errors}");
        assert_eq!(probe.lock().unwrap().abandoned_threads(), 2);
    }

    #[test]
    fn put_deadline_covers_every_read_and_the_upload() {
        let per_item = READ_OPEN_TIMEOUT + hash_deadline(DEFAULT_MAX_BYTES);
        let upload = Duration::from_secs(ARTIFACT_MAX_BYTES / UPLOAD_MIN_BYTES_PER_SEC);
        for n in [1u32, 16] {
            assert_eq!(put_deadline(n as usize), PUT_BASE + per_item * n + upload);
        }
    }

    #[test]
    fn the_job_fits_the_upload_cap_even_when_every_item_fails() {
        let root = proc_dir("cap");
        // Two 400 MiB sparse executables whose content does not match: both entries are padded or
        // full-size, so the second must be skipped to stay under the 768 MiB cap.
        let items: Vec<_> = (1..=2u32)
            .map(|pid| {
                let exe = add_pid(&root, pid);
                std::fs::File::create(&exe)
                    .unwrap()
                    .set_len(400 * 1024 * 1024)
                    .unwrap();
                req(pid, &format!("{pid:0>64}"))
            })
            .collect();
        let probe = Mutex::new(Probe::new(Duration::from_secs(30), 4));
        let mut counted = 0u64;
        struct Count<'a>(&'a mut u64);
        impl Write for Count<'_> {
            fn write(&mut self, b: &[u8]) -> io::Result<usize> {
                *self.0 += b.len() as u64;
                Ok(b.len())
            }
            fn flush(&mut self) -> io::Result<()> {
                Ok(())
            }
        }
        let out = Capped {
            inner: Count(&mut counted),
            left: ARTIFACT_MAX_BYTES,
        };
        produce(&probe, &root, &items, DEFAULT_MAX_BYTES, out).unwrap();
        assert!(counted <= ARTIFACT_MAX_BYTES);
    }
}
