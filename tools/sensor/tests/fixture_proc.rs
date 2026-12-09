//! End-to-end runs of the binary against the fixture /proc tree.

use sha2::{Digest, Sha256};
use std::io::{Read, Write};
use std::process::{Command, Stdio};

fn fixture() -> String {
    format!("{}/tests/fixtures/proc", env!("CARGO_MANIFEST_DIR"))
}

fn run(args: &[&str], stdin: &str) -> (Vec<u8>, bool) {
    let mut child = Command::new(env!("CARGO_BIN_EXE_nyabase-sensor"))
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(stdin.as_bytes())
        .unwrap();
    let out = child.wait_with_output().unwrap();
    (out.stdout, out.status.success())
}

fn snapshot(extra: &[&str]) -> serde_json::Value {
    let proc = fixture();
    let mut args = vec!["snapshot", "--proc", &proc, "--clock-ticks", "100"];
    args.extend_from_slice(extra);
    let (out, ok) = run(&args, "");
    assert!(ok);
    serde_json::from_slice(&out).unwrap()
}

fn sha_of_file(name: &str) -> String {
    let data = std::fs::read(format!(
        "{}/tests/fixtures/files/{name}",
        env!("CARGO_MANIFEST_DIR")
    ))
    .unwrap();
    Sha256::digest(&data)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

#[test]
fn keeps_only_container_processes() {
    let snap = snapshot(&[]);
    let pids: Vec<i64> = snap["processes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|p| p["pid"].as_i64().unwrap())
        .collect();
    assert_eq!(pids, [100, 101, 102]);
    assert_eq!(snap["host"]["hostname"], "gpu-host-1");
    assert_eq!(snap["host"]["clockTicks"], 100);
}

#[test]
fn custom_filter_replaces_defaults() {
    let snap = snapshot(&["--cgroup-filter", "^/system\\.slice/ssh\\.service$"]);
    let pids: Vec<i64> = snap["processes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|p| p["pid"].as_i64().unwrap())
        .collect();
    assert_eq!(pids, [200]);
}

#[test]
fn redacts_secrets_and_never_leaks_them() {
    let proc = fixture();
    let (out, _) = run(&["snapshot", "--proc", &proc], "");
    let text = String::from_utf8(out).unwrap();
    for secret in ["hunter2", "s3cr3tpass", "dbpass", "ghp_abcdef", "abcd\""] {
        assert!(!text.contains(secret), "leaked {secret}");
    }
    assert!(text.contains("postgres://bob:\u{ab}redacted\u{bb}@db:5432/x"));
}

#[test]
fn exe_identity_variants() {
    let snap = snapshot(&[]);
    let procs = snap["processes"].as_array().unwrap();
    let frpc = &procs[0]["exe"];
    assert_eq!(frpc["sha256"], sha_of_file("frpc"));
    assert_eq!(frpc["deleted"], false);
    assert_eq!(procs[1]["exe"]["deleted"], true);
    assert_eq!(procs[1]["exe"]["sha256"], sha_of_file("gone (deleted)"));
    assert_eq!(procs[2]["exe"]["memfd"], true);
    assert!(procs[2]["exe"]["sha256"].is_null());
    assert_eq!(procs[2]["comm"], "weird) name");
    assert_eq!(procs[0]["startTicks"], "5000");
    assert_eq!(procs[0]["threads"], 3);
}

#[test]
fn hash_cap_is_enforced() {
    let snap = snapshot(&["--hash-max-bytes", "4"]);
    let exe = &snap["processes"][0]["exe"];
    assert!(exe["sha256"].is_null());
    assert!(exe["error"].as_str().unwrap().contains("hashing cap"));
}

#[test]
fn sockets_are_attributed_per_netns() {
    let snap = snapshot(&[]);
    let netns = snap["netns"].as_array().unwrap();
    assert_eq!(netns.len(), 2);
    let sockets = netns[0]["sockets"].as_array().unwrap();
    assert_eq!(sockets.len(), 6);
    let by_inode = |i: &str| sockets.iter().find(|s| s["inode"] == i).unwrap();
    assert_eq!(by_inode("5001")["pids"], serde_json::json!([100]));
    assert_eq!(by_inode("5003")["pids"], serde_json::json!([]));
    assert_eq!(by_inode("5004")["localAddress"], "2001:db8::1");
    assert_eq!(by_inode("5005")["state"], "UNCONN");
}

fn read_tar(bytes: &[u8]) -> Vec<(String, Vec<u8>)> {
    let mut archive = tar::Archive::new(bytes);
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

#[test]
fn fetch_reports_non_matching_hashes() {
    let proc = fixture();
    let good = sha_of_file("frpc");
    let wrong = "0".repeat(64);
    let requests = serde_json::json!([
        { "pid": 100, "startTicks": "5000", "sha256": good },
        { "pid": 100, "startTicks": "5000", "sha256": good },
        { "pid": 101, "startTicks": "5100", "sha256": wrong },
        { "pid": 102, "startTicks": "1", "sha256": sha_of_file("sshd") },
    ]);
    let (out, ok) = run(&["fetch", "--proc", &proc], &requests.to_string());
    assert!(ok);
    let entries = read_tar(&out);
    let names: Vec<&str> = entries.iter().map(|(n, _)| n.as_str()).collect();
    // A mismatching executable still gets an entry (its header was written before the hash was known;
    // the consumer verifies every entry's sha256), and errors.json says why.
    assert_eq!(names, [wrong.as_str(), good.as_str(), "errors.json"]);
    assert_eq!(entries[1].1, b"fake frpc binary\n");
    let errors: serde_json::Value = serde_json::from_slice(&entries.last().unwrap().1).unwrap();
    assert_eq!(errors.as_array().unwrap().len(), 2);
}

#[test]
fn fetch_rejects_bad_input() {
    let proc = fixture();
    let (_, ok) = run(&["fetch", "--proc", &proc], "not json");
    assert!(!ok);
    let (_, ok) = run(
        &["fetch", "--proc", &proc],
        r#"[{"pid":1,"startTicks":"1","sha256":"xyz"}]"#,
    );
    assert!(!ok);
}
