//! Sender thread: drains the outbox oldest-first as numbered reports, retrying each with backoff.

use crate::artifacts::{parse_requests, ArtifactJob, RecentJobs};
use crate::daemon::{clamp_interval, Shared};
use crate::enroll::host_identity;
use crate::http::{Client, HttpError};
use crate::util::{log, random_below, uuid_v4};
use flate2::read::GzDecoder;
use flate2::write::GzEncoder;
use flate2::Compression;
use serde::Deserialize;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::sync::mpsc::{SyncSender, TrySendError};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

const BACKOFF_START_S: u64 = 1;
const BACKOFF_MAX_S: u64 = 60;
/// After a 401/403 the credential may be revoked: keep trying, but slowly.
const REJECTED_RETRY: Duration = Duration::from_secs(300);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReportResponse {
    #[serde(default)]
    requests: Vec<serde_json::Value>,
    next_report_in_seconds: Option<u64>,
}

/// The gzipped JSON of one report. The snapshot arrives already gzipped; it is decompressed and
/// recompressed in a stream into the report, so the report is never held uncompressed.
fn report_gz(
    run_id: &str,
    seq: u64,
    dropped: u64,
    snapshot_gz: Option<&[u8]>,
    proc_root: &Path,
) -> std::io::Result<Vec<u8>> {
    let (hostname, boot_id) = host_identity(proc_root);
    let hello = serde_json::json!({
        "protocolVersion": 1,
        "sensorVersion": env!("CARGO_PKG_VERSION"),
        "hostname": hostname,
        "bootId": boot_id,
        "capabilities": ["proc", "artifact"],
    });
    let mut enc = GzEncoder::new(Vec::new(), Compression::fast());
    write!(
        enc,
        "{{\"runId\":\"{run_id}\",\"seq\":{seq},\"hello\":{hello},\"dropped\":{dropped},\"snapshot\":"
    )?;
    match snapshot_gz {
        Some(gz) => {
            std::io::copy(&mut GzDecoder::new(gz), &mut enc)?;
        }
        None => enc.write_all(b"null")?,
    }
    enc.write_all(b"}")?;
    enc.finish()
}

/// 1 s doubling to 60 s, plus up to 25% jitter.
fn backoff(attempt: u32) -> Duration {
    let base = (BACKOFF_START_S << attempt.min(6)).min(BACKOFF_MAX_S);
    Duration::from_millis(base * 1000 + random_below(base * 250))
}

enum Outcome {
    Stored(Vec<u8>),
    /// The inspector will never accept this report: drop it and move on.
    Rejected,
}

fn send_report(client: &Client, credential: &str, seq: u64, body: &[u8]) -> Outcome {
    let mut attempt = 0u32;
    loop {
        let wait = match client.post_json("/api/sensor/report", Some(credential), body, true) {
            Ok(resp) => return Outcome::Stored(resp),
            Err(HttpError::Status(code @ (401 | 403), _)) => {
                log(&format!(
                    "ERROR report {seq}: the inspector answered {code}; the credential may be revoked. Retrying in 5 minutes"
                ));
                attempt = 0;
                REJECTED_RETRY
            }
            Err(HttpError::Status(code, text))
                if (400..500).contains(&code) && code != 408 && code != 429 =>
            {
                log(&format!(
                    "report {seq} refused ({code}: {text}); dropping it"
                ));
                return Outcome::Rejected;
            }
            Err(e) => {
                let wait = backoff(attempt);
                attempt += 1;
                log(&format!(
                    "report {seq} failed ({e}); retrying in {:.1}s",
                    wait.as_secs_f32()
                ));
                wait
            }
        };
        thread::sleep(wait);
    }
}

fn apply_response(
    raw: &[u8],
    shared: &Shared,
    jobs: &SyncSender<ArtifactJob>,
    recent: &mut RecentJobs,
) {
    let resp: ReportResponse = match serde_json::from_slice(raw) {
        Ok(r) => r,
        Err(e) => {
            log(&format!(
                "unreadable report response ({e}); keeping the current interval"
            ));
            return;
        }
    };
    if let Some(asked) = resp.next_report_in_seconds {
        let clamped = clamp_interval(asked, shared.min_interval);
        if shared.interval_s.swap(clamped, Ordering::Relaxed) != clamped {
            log(&format!(
                "interval is now {clamped}s (inspector asked for {asked}s)"
            ));
        }
    }
    for job in parse_requests(&resp.requests) {
        if !recent.first_time(&job.id) {
            continue;
        }
        match jobs.try_send(job) {
            Ok(()) => {}
            Err(TrySendError::Full(job)) => {
                recent.forget(&job.id);
                log(&format!("request {} dropped: worker is busy", job.id))
            }
            Err(TrySendError::Disconnected(_)) => log("artifact worker is gone"),
        }
    }
}

pub fn run(
    client: Arc<Client>,
    credential: Arc<String>,
    shared: Arc<Shared>,
    jobs: SyncSender<ArtifactJob>,
    proc_root: PathBuf,
) {
    let run_id = uuid_v4();
    let mut seq = 0u64;
    let mut last_report = Instant::now();
    let mut recent = RecentJobs::new();
    loop {
        let snapshot = shared.pop_until(last_report + shared.interval() * 2);
        seq += 1;
        let body = match report_gz(
            &run_id,
            seq,
            shared.dropped.load(Ordering::Relaxed),
            snapshot.as_deref(),
            &proc_root,
        ) {
            Ok(body) => body,
            Err(e) => {
                log(&format!(
                    "report {seq} could not be built ({e}); skipping it"
                ));
                continue;
            }
        };
        drop(snapshot);
        if let Outcome::Stored(resp) = send_report(&client, &credential, seq, &body) {
            apply_response(&resp, &shared, &jobs, &mut recent);
        }
        last_report = Instant::now();
    }
}
