//! Artifact worker: serves `artifact.fetch` requests one at a time, streaming the tar into the PUT
//! (a producer thread writes it into a pipe, so nothing but one executable is ever held in memory).

use crate::fetch::{run_fetch, DEFAULT_MAX_BYTES};
use crate::http::Client;
use crate::model::ArtifactRequest;
use crate::util::log;
use serde_json::Value;
use std::io::{self, Read, Write};
use std::path::PathBuf;
use std::sync::mpsc::Receiver;
use std::sync::Arc;
use std::thread::{self, JoinHandle};

/// `INSPECTION_SENSOR_ARTIFACT_MAX_BYTES`.
pub const ARTIFACT_MAX_BYTES: u64 = 768 * 1024 * 1024;
/// `INSPECTION_SENSOR_FETCH_MAX_ITEMS`.
const FETCH_MAX_ITEMS: usize = 16;

pub struct ArtifactJob {
    pub id: String,
    pub items: Vec<ArtifactRequest>,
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

fn start_tar(job: &ArtifactJob, proc_root: PathBuf) -> io::Result<TarStream> {
    let (pipe, writer) = io::pipe()?;
    let items = job.items.clone();
    let producer = thread::spawn(move || {
        let out = Capped {
            inner: io::BufWriter::new(writer),
            left: ARTIFACT_MAX_BYTES,
        };
        run_fetch(&proc_root, &items, DEFAULT_MAX_BYTES, out)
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
    while let Ok(job) = jobs.recv() {
        let result = start_tar(&job, proc_root.clone())
            .map_err(|e| e.to_string())
            .and_then(|tar| {
                client
                    .put_stream(
                        &format!("/api/sensor/artifacts/{}", job.id),
                        &credential,
                        tar,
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
