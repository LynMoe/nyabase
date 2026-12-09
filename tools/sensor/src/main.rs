//! nyabase-sensor: read-only host sensor. Writes only to stdout (and, at `enroll`, its own credential
//! file); never signals, enters a namespace, executes anything, or resolves a path inside a container root.

mod artifacts;
mod daemon;
mod enroll;
mod fetch;
mod http;
mod model;
mod netns;
mod parse;
mod probe;
mod procdir;
mod process;
mod redact;
mod redact_shell;
mod sender;
mod snapshot;
mod util;

use std::io::{self, BufWriter, Read, Write};
use std::path::PathBuf;
use std::process::ExitCode;

const USAGE: &str = "Usage:
  nyabase-sensor snapshot [--proc DIR] [--cgroup-filter REGEX]... [--hash-max-bytes N] [--clock-ticks N]
  nyabase-sensor fetch [--proc DIR] [--max-bytes N]   (JSON array of artifact requests on stdin, tar on stdout)
  nyabase-sensor enroll --inspector URL --token T --credential-file F [--ca FILE] [--proc DIR]
  nyabase-sensor run --inspector URL --credential-file F [--ca FILE] [--interval SECONDS] [--outbox-max N]
                     [--proc DIR] [--cgroup-filter REGEX]... [--hash-max-bytes N]";

struct Args {
    command: String,
    proc_root: PathBuf,
    filters: Vec<String>,
    hash_max_bytes: Option<u64>,
    max_bytes: Option<u64>,
    clock_ticks: Option<u64>,
    inspector: Option<String>,
    token: Option<String>,
    credential_file: Option<PathBuf>,
    ca: Option<PathBuf>,
    interval: u64,
    outbox_max: usize,
    min_interval: u64,
}

fn parse_args(raw: Vec<String>) -> Result<Args, String> {
    let mut it = raw.into_iter();
    let command = it.next().ok_or("missing command")?;
    let mut args = Args {
        command,
        proc_root: PathBuf::from("/proc"),
        filters: Vec::new(),
        hash_max_bytes: None,
        max_bytes: None,
        clock_ticks: None,
        inspector: None,
        token: None,
        credential_file: None,
        ca: None,
        interval: 60,
        outbox_max: 8,
        min_interval: daemon::MIN_INTERVAL_S,
    };
    let number = |flag: &str, v: Option<String>| -> Result<u64, String> {
        v.ok_or(format!("{flag} needs a value"))?
            .parse()
            .map_err(|_| format!("{flag} needs a number"))
    };
    while let Some(flag) = it.next() {
        match flag.as_str() {
            "--proc" => args.proc_root = PathBuf::from(it.next().ok_or("--proc needs a value")?),
            "--cgroup-filter" => args
                .filters
                .push(it.next().ok_or("--cgroup-filter needs a value")?),
            "--hash-max-bytes" => args.hash_max_bytes = Some(number(&flag, it.next())?),
            "--max-bytes" => args.max_bytes = Some(number(&flag, it.next())?),
            "--clock-ticks" => args.clock_ticks = Some(number(&flag, it.next())?),
            "--inspector" => args.inspector = Some(it.next().ok_or("--inspector needs a value")?),
            "--token" => args.token = Some(it.next().ok_or("--token needs a value")?),
            "--credential-file" => {
                args.credential_file = Some(PathBuf::from(
                    it.next().ok_or("--credential-file needs a value")?,
                ))
            }
            "--ca" => args.ca = Some(PathBuf::from(it.next().ok_or("--ca needs a value")?)),
            "--interval" => args.interval = number(&flag, it.next())?,
            "--outbox-max" => args.outbox_max = number(&flag, it.next())? as usize,
            // Test-only: lowers the clamp below the contract minimum.
            "--min-interval" => args.min_interval = number(&flag, it.next())?.max(1),
            other => return Err(format!("unknown argument {other}")),
        }
    }
    Ok(args)
}

fn run(args: Args) -> Result<(), String> {
    match args.command.as_str() {
        "snapshot" => {
            let cfg = snapshot::SnapshotConfig::new(
                args.proc_root,
                &args.filters,
                args.hash_max_bytes,
                args.clock_ticks,
            )?;
            let snap = snapshot::take_snapshot(cfg);
            let mut out = BufWriter::new(io::stdout().lock());
            serde_json::to_writer(&mut out, &snap).map_err(|e| e.to_string())?;
            out.write_all(b"\n")
                .and_then(|_| out.flush())
                .map_err(|e| e.to_string())
        }
        "fetch" => {
            let mut input = String::new();
            io::stdin()
                .lock()
                .take(fetch::MAX_REQUEST_BYTES + 1)
                .read_to_string(&mut input)
                .map_err(|e| format!("reading requests: {e}"))?;
            if input.len() as u64 > fetch::MAX_REQUEST_BYTES {
                return Err("request body too large".into());
            }
            let reqs = fetch::parse_requests(&input)?;
            let max = args.max_bytes.unwrap_or(fetch::DEFAULT_MAX_BYTES);
            fetch::run_fetch(
                &args.proc_root,
                &reqs,
                max,
                BufWriter::new(io::stdout().lock()),
            )
            .map_err(|e| e.to_string())
        }
        "enroll" => enroll::enroll(&enroll::EnrollConfig {
            inspector: args.inspector.ok_or("--inspector is required")?,
            token: args.token.ok_or("--token is required")?,
            credential_file: args
                .credential_file
                .ok_or("--credential-file is required")?,
            ca: args.ca,
            proc_root: args.proc_root,
        }),
        "run" => daemon::run(daemon::RunConfig {
            inspector: args.inspector.ok_or("--inspector is required")?,
            credential_file: args
                .credential_file
                .ok_or("--credential-file is required")?,
            ca: args.ca,
            interval: args.interval,
            outbox_max: args.outbox_max,
            min_interval: args.min_interval,
            proc_root: args.proc_root,
            filters: args.filters,
            hash_max_bytes: args.hash_max_bytes,
        }),
        other => Err(format!("unknown command {other}")),
    }
}

fn main() -> ExitCode {
    let raw: Vec<String> = std::env::args().skip(1).collect();
    if raw.iter().any(|a| a == "--help" || a == "-h") {
        println!("{USAGE}");
        return ExitCode::SUCCESS;
    }
    let args = match parse_args(raw) {
        Ok(args) => args,
        Err(msg) => {
            eprintln!("nyabase-sensor: {msg}\n{USAGE}");
            return ExitCode::from(2);
        }
    };
    match run(args) {
        Ok(()) => ExitCode::SUCCESS,
        Err(msg) => {
            eprintln!("nyabase-sensor: {msg}");
            ExitCode::FAILURE
        }
    }
}
