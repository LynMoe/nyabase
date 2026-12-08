//! Sender thread: drains the outbox oldest-first as numbered reports, retrying each with backoff.

use crate::artifacts::{parse_requests, ArtifactJob};
use crate::daemon::{clamp_interval, Shared};
use crate::enroll::host_identity;
use crate::http::{Client, HttpError};
use crate::util::{log, random_below, uuid_v4};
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

/// The JSON of one report; the snapshot is already serialized and is spliced in verbatim.
fn report_json(
    run_id: &str,
    seq: u64,
    dropped: u64,
    snapshot: Option<&str>,
    proc_root: &Path,
) -> String {
    let (hostname, boot_id) = host_identity(proc_root);
    let hello = serde_json::json!({
        "protocolVersion": 1,
        "sensorVersion": env!("CARGO_PKG_VERSION"),
        "hostname": hostname,
        "bootId": boot_id,
        "capabilities": ["proc", "artifact"],
    });
    format!(
        "{{\"runId\":\"{run_id}\",\"seq\":{seq},\"hello\":{hello},\"dropped\":{dropped},\"snapshot\":{}}}",
        snapshot.unwrap_or("null")
    )
}

fn gzip(data: &[u8]) -> Vec<u8> {
    let mut enc = GzEncoder::new(Vec::with_capacity(data.len() / 4 + 64), Compression::fast());
    // Writing to a Vec cannot fail.
    let _ = enc.write_all(data);
    enc.finish().unwrap_or_default()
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

fn apply_response(raw: &[u8], shared: &Shared, jobs: &SyncSender<ArtifactJob>) {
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
        match jobs.try_send(job) {
            Ok(()) => {}
            Err(TrySendError::Full(job)) => {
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
    loop {
        let snapshot = shared.pop_until(last_report + shared.interval() * 2);
        seq += 1;
        let json = report_json(
            &run_id,
            seq,
            shared.dropped.load(Ordering::Relaxed),
            snapshot.as_deref(),
            &proc_root,
        );
        let body = gzip(json.as_bytes());
        drop(json);
        drop(snapshot);
        if let Outcome::Stored(resp) = send_report(&client, &credential, seq, &body) {
            apply_response(&resp, &shared, &jobs);
        }
        last_report = Instant::now();
    }
}
