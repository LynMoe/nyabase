//! `enroll` and `run` against an in-process mock inspector (plain HTTP on 127.0.0.1) and the fixture /proc tree.

use sha2::{Digest, Sha256};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

const CREDENTIAL: &str =
    "nyis.00000000-0000-4000-8000-000000000001.abcdefghijklmnopqrstuvwxyz012345";
const TOKEN: &str = "nyie.00000000-0000-4000-8000-000000000002.abcdefghijklmnopqrstuvwxyz012345";
const REQUEST_ID: &str = "11111111-2222-4333-8444-555555555555";

#[derive(Default)]
struct State {
    /// Number of upcoming report posts to answer with 500.
    fail_reports: usize,
    next_in: u64,
    pending_requests: Vec<serde_json::Value>,
    enroll_bodies: Vec<serde_json::Value>,
    /// (seq, status) of every report post, in arrival order.
    attempts: Vec<(u64, u16)>,
    stored: Vec<serde_json::Value>,
    puts: Vec<(String, Vec<u8>)>,
    bad_auth: usize,
}

type Req = (String, String, Vec<(String, String)>, Vec<u8>);

struct Mock {
    url: String,
    state: Arc<Mutex<State>>,
}

fn fixture() -> String {
    format!("{}/tests/fixtures/proc", env!("CARGO_MANIFEST_DIR"))
}

fn read_request(reader: &mut BufReader<TcpStream>) -> Option<Req> {
    let mut line = String::new();
    if reader.read_line(&mut line).ok()? == 0 {
        return None;
    }
    let mut parts = line.split_whitespace();
    let method = parts.next()?.to_string();
    let path = parts.next()?.to_string();
    let mut headers = Vec::new();
    loop {
        let mut h = String::new();
        reader.read_line(&mut h).ok()?;
        let h = h.trim_end();
        if h.is_empty() {
            break;
        }
        let (k, v) = h.split_once(':')?;
        headers.push((k.to_ascii_lowercase(), v.trim().to_string()));
    }
    let header = |name: &str| {
        headers
            .iter()
            .find(|(k, _)| k == name)
            .map(|(_, v)| v.clone())
    };
    let mut body = Vec::new();
    if header("transfer-encoding").is_some_and(|v| v.contains("chunked")) {
        loop {
            let mut size = String::new();
            reader.read_line(&mut size).ok()?;
            let n = usize::from_str_radix(size.trim(), 16).ok()?;
            let mut chunk = vec![0u8; n + 2];
            reader.read_exact(&mut chunk).ok()?;
            if n == 0 {
                break;
            }
            body.extend_from_slice(&chunk[..n]);
        }
    } else if let Some(len) = header("content-length") {
        body = vec![0u8; len.parse().ok()?];
        reader.read_exact(&mut body).ok()?;
    }
    Some((method, path, headers, body))
}

fn respond(stream: &mut TcpStream, status: u16, body: &[u8]) {
    let head = format!(
        "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n",
        body.len()
    );
    let _ = stream.write_all(head.as_bytes());
    let _ = stream.write_all(body);
}

fn gunzip(data: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    flate2::read::GzDecoder::new(data)
        .read_to_end(&mut out)
        .unwrap();
    out
}

fn handle(mut stream: TcpStream, state: Arc<Mutex<State>>) {
    let mut reader = BufReader::new(stream.try_clone().unwrap());
    while let Some((method, path, headers, body)) = read_request(&mut reader) {
        let header = |name: &str| {
            headers
                .iter()
                .find(|(k, _)| k == name)
                .map(|(_, v)| v.clone())
        };
        let mut st = state.lock().unwrap();
        if path != "/api/sensor/enroll"
            && header("authorization").as_deref() != Some(&format!("Bearer {CREDENTIAL}"))
        {
            st.bad_auth += 1;
            respond(&mut stream, 401, b"{}");
            continue;
        }
        match (method.as_str(), path.as_str()) {
            ("POST", "/api/sensor/enroll") => {
                st.enroll_bodies
                    .push(serde_json::from_slice(&body).unwrap());
                let resp = serde_json::json!({
                    "sensorId": "00000000-0000-4000-8000-000000000001",
                    "credential": CREDENTIAL,
                    "attributionKey": "nyabase:test",
                });
                respond(&mut stream, 200, resp.to_string().as_bytes());
            }
            ("POST", "/api/sensor/report") => {
                assert_eq!(header("content-encoding").as_deref(), Some("gzip"));
                let report: serde_json::Value = serde_json::from_slice(&gunzip(&body)).unwrap();
                let seq = report["seq"].as_u64().unwrap();
                if st.fail_reports > 0 {
                    st.fail_reports -= 1;
                    st.attempts.push((seq, 500));
                    respond(&mut stream, 500, b"{}");
                    continue;
                }
                st.attempts.push((seq, 200));
                st.stored.push(report);
                let requests = std::mem::take(&mut st.pending_requests);
                let resp =
                    serde_json::json!({ "requests": requests, "nextReportInSeconds": st.next_in });
                respond(&mut stream, 200, resp.to_string().as_bytes());
            }
            ("PUT", p) if p.starts_with("/api/sensor/artifacts/") => {
                st.puts.push((p.to_string(), body));
                respond(&mut stream, 204, b"");
            }
            _ => respond(&mut stream, 404, b"{}"),
        }
    }
}

fn mock(next_in: u64) -> Mock {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let state = Arc::new(Mutex::new(State {
        next_in,
        ..State::default()
    }));
    let shared = state.clone();
    thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let state = shared.clone();
            thread::spawn(move || handle(stream, state));
        }
    });
    Mock { url, state }
}

struct Sensor {
    child: Child,
    stderr: PathBuf,
}

impl Drop for Sensor {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl Sensor {
    fn log(&self) -> String {
        std::fs::read_to_string(&self.stderr).unwrap_or_default()
    }
}

fn temp_dir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("nyabase-sensor-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn write_credential(dir: &Path) -> PathBuf {
    let file = dir.join("credential");
    std::fs::write(&file, format!("{CREDENTIAL}\n")).unwrap();
    file
}

fn spawn_run(m: &Mock, dir: &Path, extra: &[&str]) -> Sensor {
    let cred = write_credential(dir);
    let stderr = dir.join("stderr.log");
    let child = Command::new(env!("CARGO_BIN_EXE_nyabase-sensor"))
        .args(["run", "--inspector", &m.url, "--credential-file"])
        .arg(&cred)
        .args([
            "--proc",
            &fixture(),
            "--interval",
            "1",
            "--min-interval",
            "1",
        ])
        .args(extra)
        .stdout(Stdio::null())
        .stderr(std::fs::File::create(&stderr).unwrap())
        .spawn()
        .unwrap();
    Sensor { child, stderr }
}

fn wait_for(what: &str, secs: u64, mut cond: impl FnMut() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(secs);
    while Instant::now() < deadline {
        if cond() {
            return;
        }
        thread::sleep(Duration::from_millis(50));
    }
    panic!("timed out waiting for {what}");
}

#[test]
fn enroll_writes_a_private_credential() {
    let m = mock(60);
    let dir = temp_dir("enroll");
    let file = dir.join("state").join("credential");
    let out = Command::new(env!("CARGO_BIN_EXE_nyabase-sensor"))
        .args([
            "enroll",
            "--inspector",
            &m.url,
            "--token",
            TOKEN,
            "--credential-file",
        ])
        .arg(&file)
        .args(["--proc", &fixture()])
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    assert_eq!(std::fs::read_to_string(&file).unwrap().trim(), CREDENTIAL);
    assert_eq!(
        std::fs::metadata(&file).unwrap().permissions().mode() & 0o777,
        0o600
    );
    assert_eq!(
        std::fs::metadata(file.parent().unwrap())
            .unwrap()
            .permissions()
            .mode()
            & 0o777,
        0o700
    );
    assert!(!String::from_utf8_lossy(&out.stderr).contains(CREDENTIAL));
    let st = m.state.lock().unwrap();
    let body = &st.enroll_bodies[0];
    assert_eq!(body["token"], TOKEN);
    assert_eq!(body["hostname"], "gpu-host-1");
    assert_eq!(body["bootId"], "0f1e2d3c-4b5a-6978-8897-a6b5c4d3e2f1");
    assert!(body["sensorVersion"].as_str().is_some());
}

#[test]
fn reports_carry_one_run_id_and_retries_keep_the_seq() {
    let m = mock(1);
    m.state.lock().unwrap().fail_reports = 2;
    let dir = temp_dir("seq");
    let _sensor = spawn_run(&m, &dir, &[]);
    wait_for("three stored reports", 20, || {
        m.state.lock().unwrap().stored.len() >= 3
    });
    let st = m.state.lock().unwrap();
    assert_eq!(&st.attempts[..3], [(1, 500), (1, 500), (1, 200)]);
    let seqs: Vec<u64> = st
        .stored
        .iter()
        .map(|r| r["seq"].as_u64().unwrap())
        .collect();
    assert!(
        seqs.windows(2).all(|w| w[1] == w[0] + 1) && seqs[0] == 1,
        "{seqs:?}"
    );
    let run_ids: Vec<&str> = st
        .stored
        .iter()
        .map(|r| r["runId"].as_str().unwrap())
        .collect();
    assert!(run_ids.iter().all(|r| *r == run_ids[0]));
    assert_eq!(st.stored[0]["hello"]["protocolVersion"], 1);
    assert_eq!(
        st.stored[0]["hello"]["capabilities"],
        serde_json::json!(["proc", "artifact"])
    );
    assert_eq!(st.stored[0]["snapshot"]["host"]["hostname"], "gpu-host-1");
    assert_eq!(st.bad_auth, 0);
    // Regenerates packages/inspector/src/__fixtures__/sensor-report.json (see tools/sensor/README.md).
    if let Some(path) = std::env::var_os("NYABASE_SENSOR_CAPTURE_REPORT") {
        let mut text = serde_json::to_string_pretty(&st.stored[0]).unwrap();
        text.push('\n');
        std::fs::write(path, text).unwrap();
    }
}

#[test]
fn full_outbox_drops_oldest_and_counts() {
    let m = mock(1);
    m.state.lock().unwrap().fail_reports = 1_000_000;
    let dir = temp_dir("overflow");
    let sensor = spawn_run(&m, &dir, &["--outbox-max", "2"]);
    wait_for("drops", 20, || {
        sensor.log().contains("dropped the oldest snapshot")
    });
    wait_for("a few snapshots to pile up", 20, || {
        sensor.log().matches("dropped the oldest").count() >= 2
    });
    m.state.lock().unwrap().fail_reports = 0;
    wait_for("a stored report", 30, || {
        m.state.lock().unwrap().stored.len() >= 2
    });
    let st = m.state.lock().unwrap();
    let dropped = st
        .stored
        .iter()
        .map(|r| r["dropped"].as_u64().unwrap())
        .max()
        .unwrap();
    assert!(dropped >= 1, "dropped {dropped}");
}

#[test]
fn interval_from_the_inspector_is_clamped() {
    let m = mock(3);
    let dir = temp_dir("clamp");
    let cred = write_credential(&dir);
    let stderr = dir.join("stderr.log");
    // No --min-interval: the contract minimum (10 s) applies.
    let child = Command::new(env!("CARGO_BIN_EXE_nyabase-sensor"))
        .args(["run", "--inspector", &m.url, "--credential-file"])
        .arg(&cred)
        .args(["--proc", &fixture(), "--interval", "30"])
        .stdout(Stdio::null())
        .stderr(std::fs::File::create(&stderr).unwrap())
        .spawn()
        .unwrap();
    let sensor = Sensor { child, stderr };
    wait_for("a report", 20, || {
        !m.state.lock().unwrap().stored.is_empty()
    });
    wait_for("the clamp log", 10, || {
        sensor
            .log()
            .contains("interval is now 10s (inspector asked for 3s)")
    });
}

#[test]
fn artifact_fetch_request_leads_to_a_tar_upload() {
    let m = mock(1);
    let good = {
        let data = std::fs::read(format!(
            "{}/tests/fixtures/files/frpc",
            env!("CARGO_MANIFEST_DIR")
        ))
        .unwrap();
        Sha256::digest(&data)
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>()
    };
    m.state.lock().unwrap().pending_requests = vec![
        serde_json::json!({ "id": "99999999-2222-4333-8444-555555555555", "kind": "future.thing", "items": 7 }),
        serde_json::json!({
            "id": REQUEST_ID,
            "kind": "artifact.fetch",
            "items": [{ "pid": 100, "startTicks": "5000", "sha256": good }],
        }),
    ];
    let dir = temp_dir("fetch");
    let _sensor = spawn_run(&m, &dir, &[]);
    wait_for("the upload", 20, || {
        !m.state.lock().unwrap().puts.is_empty()
    });
    let st = m.state.lock().unwrap();
    assert_eq!(st.puts.len(), 1);
    assert_eq!(st.puts[0].0, format!("/api/sensor/artifacts/{REQUEST_ID}"));
    let mut archive = tar::Archive::new(&st.puts[0].1[..]);
    let mut entries = Vec::new();
    for e in archive.entries().unwrap() {
        let mut e = e.unwrap();
        let name = e.path().unwrap().to_string_lossy().into_owned();
        let mut data = Vec::new();
        e.read_to_end(&mut data).unwrap();
        entries.push((name, data));
    }
    assert_eq!(entries[0].0, good);
    assert_eq!(entries[0].1, b"fake frpc binary\n");
    assert_eq!(entries[1].0, "errors.json");
}

#[test]
fn refuses_plain_http_to_a_non_loopback_host_and_bad_credentials() {
    let dir = temp_dir("refuse");
    let cred = write_credential(&dir);
    let bin = env!("CARGO_BIN_EXE_nyabase-sensor");
    let out = Command::new(bin)
        .args([
            "run",
            "--inspector",
            "http://10.255.255.1:80",
            "--credential-file",
        ])
        .arg(&cred)
        .output()
        .unwrap();
    assert!(!out.status.success());
    assert!(String::from_utf8_lossy(&out.stderr).contains("refusing plain http"));
    let out = Command::new(bin)
        .args([
            "enroll",
            "--inspector",
            "http://example.com",
            "--token",
            TOKEN,
            "--credential-file",
        ])
        .arg(dir.join("never"))
        .output()
        .unwrap();
    assert!(!out.status.success());
    assert!(!dir.join("never").exists());
    let out = Command::new(bin)
        .args([
            "run",
            "--inspector",
            "http://127.0.0.1:1",
            "--credential-file",
        ])
        .arg(dir.join("missing"))
        .output()
        .unwrap();
    assert!(!out.status.success());
}
