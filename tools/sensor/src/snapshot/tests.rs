//! Snapshot tests over synthetic /proc trees: hostile inputs, blocked reads, exited leaders, quotas.

use super::*;
use std::os::unix::fs::symlink;
use std::time::Instant;

struct Tree {
    root: PathBuf,
}

impl Tree {
    fn new(name: &str) -> Self {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("nbs-{name}-{}-{nanos}", std::process::id()));
        fs::create_dir_all(root.join("sys/kernel/random")).unwrap();
        for (f, v) in [
            ("sys/kernel/hostname", "h"),
            ("sys/kernel/osrelease", "k"),
            ("sys/kernel/random/boot_id", "b"),
        ] {
            fs::write(root.join(f), v).unwrap();
        }
        Self { root }
    }

    fn dir(&self, pid: u32) -> PathBuf {
        self.root.join(pid.to_string())
    }

    /// A container process (`container` picks the cgroup) with a stat, status and empty cmdline / maps.
    fn proc(&self, pid: u32, container: u32, state: &str, threads: u32) -> PathBuf {
        self.proc_at(&self.dir(pid), pid, container, state, threads)
    }

    fn proc_at(&self, d: &Path, pid: u32, container: u32, state: &str, threads: u32) -> PathBuf {
        fs::create_dir_all(d.join("ns")).unwrap();
        fs::write(
            d.join("cgroup"),
            format!("0::/lxc.payload.nyc-{container:032x}/x\n"),
        )
        .unwrap();
        fs::write(
            d.join("stat"),
            format!(
                "{pid} (p{pid}) {state} 1 1 1 0 -1 0 0 0 0 0 1 1 0 0 20 0 {threads} 0 {} 1 1 0\n",
                5000 + pid
            ),
        )
        .unwrap();
        fs::write(d.join("status"), "Uid:\t1000\t1000\t1000\t1000\n").unwrap();
        fs::write(d.join("cmdline"), b"prog\0arg\0").unwrap();
        fs::write(d.join("maps"), "").unwrap();
        d.to_path_buf()
    }

    fn netns(&self, d: &Path, inode: u64) {
        fs::create_dir_all(d.join("ns")).unwrap();
        let _ = symlink(format!("net:[{inode}]"), d.join("ns/net"));
        let _ = symlink("mnt:[4026531841]", d.join("ns/mnt"));
    }

    fn net_tables(&self, d: &Path, tcp: &str) {
        let n = d.join("net");
        fs::create_dir_all(&n).unwrap();
        let header = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n";
        fs::write(n.join("tcp"), format!("{header}{tcp}")).unwrap();
        fs::write(n.join("tcp6"), header).unwrap();
        fs::write(n.join("udp"), header).unwrap();
        fs::write(n.join("udp6"), header).unwrap();
        fs::write(
            n.join("dev"),
            "Inter-|   Receive\n face |bytes\n  lo: 1 2 0 0 0 0 0 0 3 4 0 0 0 0 0 0\n",
        )
        .unwrap();
    }
}

impl Drop for Tree {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

fn cfg(tree: &Tree) -> SnapshotConfig {
    let mut cfg = SnapshotConfig::new(tree.root.clone(), &[], None, Some(100)).unwrap();
    cfg.limits.probe_timeout = Duration::from_millis(400);
    cfg
}

const LISTEN_LINE: &str = "   0: 00000000:0050 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 7 1 0 100 0\n";

#[test]
fn hostile_tree_stays_under_the_byte_budget() {
    let tree = Tree::new("hostile");
    // 3 containers x 100 processes, each mapping 80 distinct 4 KB library paths full of control bytes.
    for c in 0..3u32 {
        for i in 0..100u32 {
            let pid = 1000 + c * 100 + i;
            let d = tree.proc(pid, c + 1, "S", 1);
            let mut maps = String::new();
            for l in 0..80 {
                let junk = "\u{1}".repeat(4000);
                maps += &format!("7f00-7f01 r-xp 0 0:0 0 /lib/{l}{junk}.so\n");
            }
            fs::write(d.join("maps"), maps).unwrap();
            tree.netns(&d, 4026532000 + u64::from(c));
        }
    }
    let mut config = cfg(&tree);
    config.limits.total_bytes = 1024 * 1024;
    config.limits.container_bytes = 256 * 1024;
    let total = config.limits.total_bytes;
    let snap = SnapshotEngine::new(config).take();
    let json = serde_json::to_vec(&snap).unwrap();
    assert!(json.len() <= total, "{} bytes over {total}", json.len());
    assert!(!snap.truncated.is_empty());
    assert!(snap.processes.len() > 3, "some processes must survive");
    for container in 1..=3u32 {
        let key = format!("{container:032x}");
        assert!(
            snap.processes.iter().any(|p| p.cgroup.contains(&key)),
            "container {container} was starved"
        );
    }
    for p in &snap.processes {
        assert!(p.libraries.iter().all(|l| l.len() <= 512));
        assert!(p.libraries.iter().map(String::len).sum::<usize>() <= 16 * 1024);
    }
    // Library bytes alone would be 3 x 100 x 64 x 4 KB = 75 MB at the old caps.
}

#[test]
fn default_limits_cap_one_processes_libraries() {
    let tree = Tree::new("libs");
    let d = tree.proc(900, 1, "S", 1);
    let maps: String = (0..64)
        .map(|l| format!("7f00-7f01 r-xp 0 0:0 0 /lib/{l}{}.so\n", "x".repeat(4000)))
        .collect();
    fs::write(d.join("maps"), maps).unwrap();
    let snap = SnapshotEngine::new(cfg(&tree)).take();
    let libs = &snap.processes[0].libraries;
    assert!(
        libs.len() <= 32
            && libs
                .iter()
                .all(|l| l.len() <= 512 && l.ends_with('\u{2026}'))
    );
    assert!(snap.truncated.iter().any(|t| t.starts_with("libraries")));
}

#[test]
fn blocked_read_skips_the_process_but_not_the_snapshot() {
    let tree = Tree::new("blocked");
    tree.proc(100, 1, "S", 1);
    let blocked = tree.proc(101, 1, "S", 1);
    tree.proc(102, 2, "S", 1);
    fs::remove_file(blocked.join("cmdline")).unwrap();
    let fifo = std::ffi::CString::new(blocked.join("cmdline").to_str().unwrap()).unwrap();
    // SAFETY: valid NUL-terminated path.
    assert_eq!(unsafe { libc::mkfifo(fifo.as_ptr(), 0o644) }, 0);
    let mut engine = SnapshotEngine::new(cfg(&tree));
    let started = Instant::now();
    let snap = engine.take();
    assert!(started.elapsed() < Duration::from_secs(5));
    let pids: Vec<u32> = snap.processes.iter().map(|p| p.pid).collect();
    assert_eq!(pids, [100, 101, 102]);
    let stuck = &snap.processes[1];
    assert_eq!(
        (stuck.comm.as_str(), stuck.uid, stuck.state.as_str()),
        ("p101", 1000, "S")
    );
    assert!(stuck.exe.is_none() && stuck.argv.is_empty() && stuck.argv_truncated);
    assert_eq!(snap.processes[0].argv, ["prog", "arg"]);
    assert!(snap
        .truncated
        .iter()
        .any(|t| t.starts_with("blocked reads")));
    assert_eq!(engine.stuck_len(), 1);
    // The next snapshot does not wait for the blocked read again.
    let started = Instant::now();
    let again = engine.take();
    assert!(started.elapsed() < Duration::from_millis(300));
    assert_eq!(again.processes.len(), 3);
    // Once the process is gone it is forgotten.
    fs::remove_dir_all(&blocked).unwrap();
    engine.take();
    assert_eq!(engine.stuck_len(), 0);
    // Let the abandoned reader finish.
    let _ = fs::OpenOptions::new()
        .write(true)
        .open(blocked.join("cmdline"));
}

#[test]
fn exited_leader_is_read_through_a_live_thread() {
    let tree = Tree::new("zleader");
    let leader = tree.proc(500, 1, "Z", 2);
    fs::write(leader.join("cmdline"), b"").unwrap();
    // The leader's own entries are gone; its live thread 501 has them.
    let thread = tree.proc_at(&leader.join("task/501"), 501, 1, "S", 2);
    fs::create_dir_all(leader.join("task/500")).unwrap();
    fs::write(
        leader.join("task/500/stat"),
        "500 (p500) Z 1 1 1 0 -1 0 0 0 0 0 1 1 0 0 20 0 2 0 5500 1 1 0\n",
    )
    .unwrap();
    fs::write(thread.join("cmdline"), b"worker\0--serve\0").unwrap();
    fs::write(
        thread.join("maps"),
        "7f00-7f01 r-xp 0 0:0 0 /lib/libm.so.6\n",
    )
    .unwrap();
    let exe = tree.root.join("real-exe");
    fs::write(&exe, b"binary").unwrap();
    symlink(&exe, thread.join("exe")).unwrap();
    tree.netns(&thread, 4026532100);
    tree.net_tables(&thread, LISTEN_LINE);
    fs::create_dir_all(thread.join("fd")).unwrap();
    symlink("socket:[7]", thread.join("fd/3")).unwrap();
    let snap = SnapshotEngine::new(cfg(&tree)).take();
    let p = snap.processes.iter().find(|p| p.pid == 500).unwrap();
    assert_eq!(p.state, "Z");
    assert_eq!(p.argv, ["worker", "--serve"]);
    assert_eq!(p.libraries, ["/lib/libm.so.6"]);
    assert_eq!(p.netns, "4026532100");
    assert!(p.exe.as_ref().is_some_and(|e| e.sha256.is_some()));
    let netns = snap.netns.iter().find(|n| n.inode == "4026532100").unwrap();
    assert_eq!(netns.sockets.len(), 1);
    assert_eq!(netns.sockets[0].pids, [500]);
}

#[test]
fn one_container_cannot_fill_the_process_cap() {
    let tree = Tree::new("quota");
    for i in 0..60 {
        tree.proc(1000 + i, 1, "S", 1);
    }
    for i in 0..3 {
        tree.proc(2000 + i, 2, "S", 1);
    }
    let mut config = cfg(&tree);
    config.limits.container_processes = 10;
    config.limits.max_processes = 12;
    let snap = SnapshotEngine::new(config).take();
    let of = |c: u32| {
        snap.processes
            .iter()
            .filter(|p| p.cgroup.contains(&format!("{c:032x}")))
            .count()
    };
    assert_eq!((of(1), of(2)), (9, 3));
    assert!(snap
        .truncated
        .iter()
        .any(|t| t.starts_with("container ") && t.ends_with(" processes")));
    assert!(snap.truncated.contains(&"processes".to_string()));
}

#[test]
fn hash_cache_persists_and_budget_is_shared_fairly() {
    let tree = Tree::new("hash");
    let make = |name: &str, size: usize| {
        let f = tree.root.join(name);
        fs::write(&f, vec![7u8; size]).unwrap();
        f
    };
    // Container 1 has big files first in pid order; container 2 has one small file.
    for (i, size) in [3000usize, 3001, 3002].iter().enumerate() {
        let d = tree.proc(100 + i as u32, 1, "S", 1);
        symlink(make(&format!("big{i}"), *size), d.join("exe")).unwrap();
    }
    let d = tree.proc(200, 2, "S", 1);
    symlink(make("small", 10), d.join("exe")).unwrap();
    let mut config = cfg(&tree);
    config.limits.hash_budget = 3100;
    let mut engine = SnapshotEngine::new(config);
    let snap = engine.take();
    let sha = |snap: &Snapshot, pid: u32| {
        snap.processes
            .iter()
            .find(|p| p.pid == pid)
            .and_then(|p| p.exe.as_ref())
            .and_then(|e| e.sha256.clone())
    };
    assert!(
        sha(&snap, 200).is_some(),
        "the small file of the other container is hashed"
    );
    assert!(sha(&snap, 100).is_some());
    assert!(sha(&snap, 101).is_none() && sha(&snap, 102).is_none());
    assert!(snap
        .truncated
        .iter()
        .any(|t| t.starts_with("executables not hashed: per-snapshot budget")));
    // Next snapshot: nothing new may be hashed (budget 0), cached results stay, the rest stay unhashed.
    engine.cfg.limits.hash_budget = 0;
    let again = engine.take();
    assert!(sha(&again, 200).is_some() && sha(&again, 100).is_some());
    assert!(sha(&again, 101).is_none());
    assert_eq!(engine.hash_cache_len(), 2);
    // With a budget they get hashed over later snapshots.
    engine.cfg.limits.hash_budget = 1 << 20;
    let third = engine.take();
    assert!(sha(&third, 101).is_some() && sha(&third, 102).is_some());
}

#[test]
fn oversized_executables_are_counted() {
    let tree = Tree::new("oversized");
    let d = tree.proc(100, 1, "S", 1);
    let f = tree.root.join("big");
    fs::write(&f, vec![0u8; 5000]).unwrap();
    symlink(&f, d.join("exe")).unwrap();
    let mut config = cfg(&tree);
    config.hash_max_bytes = Some(1000);
    let snap = SnapshotEngine::new(config).take();
    assert!(snap.processes[0]
        .exe
        .as_ref()
        .unwrap()
        .error
        .as_ref()
        .unwrap()
        .contains("hashing cap"));
    assert!(snap
        .truncated
        .iter()
        .any(|t| t.starts_with("executables over the hashing cap")));
}

#[test]
fn fd_table_cut_is_flagged() {
    let tree = Tree::new("fds");
    let d = tree.proc(100, 1, "S", 1);
    tree.netns(&d, 4026532200);
    tree.net_tables(&d, "");
    fs::create_dir_all(d.join("fd")).unwrap();
    for i in 0..(crate::netns::MAX_FDS_PER_PID + 50) {
        symlink("/dev/null", d.join(format!("fd/{i}"))).unwrap();
    }
    let snap = SnapshotEngine::new(cfg(&tree)).take();
    assert!(snap.truncated.iter().any(|t| t.starts_with("fd tables")));
}

#[test]
fn netns_falls_back_to_another_member() {
    let tree = Tree::new("members");
    let a = tree.proc(100, 1, "S", 1);
    let b = tree.proc(101, 1, "S", 1);
    tree.netns(&a, 4026532300);
    tree.netns(&b, 4026532300);
    // Member 100 has no readable tables; 101 does.
    tree.net_tables(&b, LISTEN_LINE);
    let snap = SnapshotEngine::new(cfg(&tree)).take();
    let netns = snap.netns.iter().find(|n| n.inode == "4026532300").unwrap();
    assert_eq!(netns.sockets.len(), 1);
}

#[test]
fn reused_pid_is_not_mixed_in() {
    let tree = Tree::new("reuse");
    tree.proc(100, 1, "S", 1);
    assert!(ProcDir::open_verified(&tree.root, 100, 5100).is_ok());
    let err = ProcDir::open_verified(&tree.root, 100, 1).err().unwrap();
    assert_eq!(err.kind(), std::io::ErrorKind::NotFound);
}
