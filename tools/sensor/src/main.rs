//! nyabase-sensor: read-only host sensor. Writes only to stdout; never signals, enters a
//! namespace, executes anything, or resolves a path inside a container root.

mod fetch;
mod model;
mod netns;
mod parse;
mod process;
mod redact;
mod snapshot;
mod util;

use std::io::{self, BufWriter, Read, Write};
use std::path::PathBuf;
use std::process::ExitCode;

const USAGE: &str = "Usage:
  nyabase-sensor snapshot [--proc DIR] [--cgroup-filter REGEX]... [--hash-max-bytes N] [--clock-ticks N]
  nyabase-sensor fetch [--proc DIR] [--max-bytes N]   (JSON array of artifact requests on stdin, tar on stdout)";

struct Args {
    command: String,
    proc_root: PathBuf,
    filters: Vec<String>,
    hash_max_bytes: Option<u64>,
    max_bytes: Option<u64>,
    clock_ticks: Option<u64>,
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
            let snap = snapshot::take_snapshot(&cfg);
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
        other => Err(format!("unknown command {other}")),
    }
}

fn main() -> ExitCode {
    let raw: Vec<String> = std::env::args().skip(1).collect();
    if raw.iter().any(|a| a == "--help" || a == "-h") {
        println!("{USAGE}");
        return ExitCode::SUCCESS;
    }
    match parse_args(raw).and_then(run) {
        Ok(()) => ExitCode::SUCCESS,
        Err(msg) => {
            eprintln!("nyabase-sensor: {msg}\n{USAGE}");
            ExitCode::from(2)
        }
    }
}
