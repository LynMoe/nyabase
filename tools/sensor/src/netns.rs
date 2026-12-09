//! Network namespace tables, read once per namespace through a member process (any member whose
//! namespace inode still matches), and socket-to-process attribution through the members' fd tables.

use crate::model::{Interface, Netns, SensorError, Socket};
use crate::parse;
use crate::procdir::ProcDir;
use crate::util::is_vanished;
use std::collections::HashMap;
use std::net::IpAddr;
use std::path::Path;

pub const MAX_SOCKETS_PER_NETNS: usize = 4096;
pub const MAX_FDS_PER_PID: usize = 8192;
const TABLE_READ_CAP: usize = 16 * 1024 * 1024;
const TABLES: [&str; 4] = ["tcp", "tcp6", "udp", "udp6"];
/// How many members are tried before giving up on a namespace's tables.
const MEMBER_TRIES: usize = 4;

/// A process that is in the namespace, and how to reach its /proc entry safely.
#[derive(Clone, Copy, Debug)]
pub struct Member {
    pub pid: u32,
    pub start_ticks: u64,
    /// Read through this thread when the leader has exited.
    pub tid: Option<u32>,
}

impl Member {
    fn open(&self, proc_root: &Path) -> std::io::Result<ProcDir> {
        ProcDir::view(proc_root, self.pid, self.start_ticks, self.tid)
    }
}

/// Everything read about the namespace's sockets and holders.
#[derive(Default)]
pub struct NetnsReport {
    pub netns: Option<Netns>,
    pub errors: Vec<SensorError>,
    pub truncated: Vec<String>,
    /// Members whose fd table was longer than `MAX_FDS_PER_PID`.
    pub fd_truncated: usize,
}

/// socket inode -> member pids holding it, via /proc/<pid>/fd/* links.
fn socket_holders(
    proc_root: &Path,
    members: &[Member],
    report: &mut NetnsReport,
) -> HashMap<String, Vec<u32>> {
    let mut map: HashMap<String, Vec<u32>> = HashMap::new();
    for m in members {
        let listed = m
            .open(proc_root)
            .and_then(|view| view.list("fd", MAX_FDS_PER_PID).map(|l| (view, l)));
        let (view, (names, more)) = match listed {
            Ok(v) => v,
            Err(e) => {
                if !is_vanished(&e) {
                    report.errors.push(SensorError {
                        scope: format!("pid {} fd", m.pid),
                        message: e.to_string(),
                    });
                }
                continue;
            }
        };
        if more {
            report.fd_truncated += 1;
        }
        let Ok(fds) = view.sub("fd") else { continue };
        for name in names {
            let Some(name) = name.to_str() else { continue };
            let Ok(link) = fds.read_link(name) else {
                continue;
            };
            if let Some(inode) = parse::parse_socket_link(&link.to_string_lossy()) {
                let holders = map.entry(inode.to_string()).or_default();
                if !holders.contains(&m.pid) {
                    holders.push(m.pid);
                }
            }
        }
    }
    map
}

fn is_zero(addr: &str) -> bool {
    addr.parse::<IpAddr>().is_ok_and(|a| a.is_unspecified())
}

fn is_loopback(addr: &str) -> bool {
    addr.parse::<IpAddr>().is_ok_and(|a| a.is_loopback())
}

/// 0: connected to a non-loopback peer (ESTABLISHED, SYN_SENT, connected UDP, …);
/// 1: listening / bound on a non-loopback address; 2: connected to loopback; 3: the rest.
fn socket_class(s: &Socket) -> usize {
    let connected = !is_zero(&s.remote_address) || s.remote_port != 0;
    match (
        connected,
        is_loopback(&s.remote_address),
        is_loopback(&s.local_address),
    ) {
        (true, false, _) => 0,
        (false, _, false) => 1,
        (true, true, _) => 2,
        _ => 3,
    }
}

/// Keeps at most `cap` sockets, spread over the classes of `socket_class` so that a flood of one kind
/// (4096 LISTEN sockets, 4096 connections) cannot hide the others; leftovers go in class order.
pub fn select_balanced(sockets: Vec<Socket>, cap: usize) -> (Vec<Socket>, bool) {
    if sockets.len() <= cap {
        return (sockets, false);
    }
    let mut classes: [Vec<Socket>; 4] = Default::default();
    for s in sockets {
        let c = socket_class(&s);
        classes[c].push(s);
    }
    let share = cap / 4;
    let mut keep: [usize; 4] = [0; 4];
    for (i, c) in classes.iter().enumerate() {
        keep[i] = c.len().min(share);
    }
    let mut left = cap - keep.iter().sum::<usize>();
    for (i, c) in classes.iter().enumerate() {
        let extra = (c.len() - keep[i]).min(left);
        keep[i] += extra;
        left -= extra;
    }
    let mut out = Vec::with_capacity(cap);
    for (i, c) in classes.into_iter().enumerate() {
        out.extend(c.into_iter().take(keep[i]));
    }
    (out, true)
}

fn read_tables(
    view: &ProcDir,
    inode: &str,
    report: &mut NetnsReport,
) -> Result<(Vec<Socket>, Vec<Interface>), String> {
    let mut sockets = Vec::new();
    let mut table_errors = Vec::new();
    let mut required = Vec::new();
    for table in TABLES {
        let text = match view.read_string(&format!("net/{table}"), TABLE_READ_CAP) {
            Ok((t, _)) => t,
            Err(e) => {
                if table == "tcp" {
                    required.push(format!("tcp: {e}"));
                }
                table_errors.push(SensorError {
                    scope: format!("netns {inode} {table}"),
                    message: e.to_string(),
                });
                continue;
            }
        };
        let (found, bad) = parse::parse_socket_table(&text, table);
        drop(text);
        if bad > 0 {
            table_errors.push(SensorError {
                scope: format!("netns {inode} {table}"),
                message: format!("{bad} unparseable lines"),
            });
        }
        let (mut found, _) = select_balanced(found, MAX_SOCKETS_PER_NETNS);
        sockets.append(&mut found);
    }
    let interfaces = match view.read_string("net/dev", TABLE_READ_CAP) {
        Ok((t, _)) => parse::parse_net_dev(&t),
        Err(e) => {
            required.push(format!("dev: {e}"));
            Vec::new()
        }
    };
    if !required.is_empty() {
        return Err(required.join("; "));
    }
    report.errors.extend(table_errors);
    Ok((sockets, interfaces))
}

/// Reads one namespace through its first member that still is in it and has readable tables.
pub fn read_netns(proc_root: &Path, inode: &str, members: &[Member]) -> NetnsReport {
    let mut report = NetnsReport::default();
    let mut failures = Vec::new();
    let mut tables = None;
    for m in members.iter().take(MEMBER_TRIES) {
        let view = match m.open(proc_root) {
            Ok(v) => v,
            Err(_) => continue, // gone or pid reused
        };
        // The namespace may have been left (setns) since the process was listed.
        let current = view
            .read_link("ns/net")
            .ok()
            .and_then(|l| parse::parse_ns_link(&l.to_string_lossy(), "net"));
        if current.as_deref() != Some(inode) {
            continue;
        }
        match read_tables(&view, inode, &mut report) {
            Ok(t) => {
                tables = Some(t);
                break;
            }
            Err(e) => failures.push(format!("pid {}: {e}", m.pid)),
        }
    }
    let Some((sockets, interfaces)) = tables else {
        report.errors.push(SensorError {
            scope: format!("netns {inode}"),
            message: if failures.is_empty() {
                "no member of the namespace could be read".into()
            } else {
                failures.join("; ")
            },
        });
        return report;
    };
    let (mut sockets, cut) = select_balanced(sockets, MAX_SOCKETS_PER_NETNS);
    if cut {
        report.truncated.push(format!("netns {inode} sockets"));
    }
    let holders = socket_holders(proc_root, members, &mut report);
    for socket in &mut sockets {
        if let Some(pids) = holders.get(&socket.inode) {
            socket.pids = pids.clone();
        }
    }
    report.netns = Some(Netns {
        inode: inode.to_string(),
        interfaces,
        sockets,
    });
    report
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sock(proto: &str, local: &str, remote: &str, rport: u16, state: &str, i: usize) -> Socket {
        Socket {
            protocol: proto.into(),
            local_address: local.into(),
            local_port: 1000 + (i % 60000) as u16,
            remote_address: remote.into(),
            remote_port: rport,
            state: state.into(),
            inode: i.to_string(),
            pids: Vec::new(),
        }
    }

    #[test]
    fn flood_of_listeners_cannot_hide_connections_or_udp() {
        let mut all: Vec<Socket> = (0..5000)
            .map(|i| sock("tcp", "0.0.0.0", "0.0.0.0", 0, "LISTEN", i))
            .collect();
        all.push(sock("udp", "10.0.0.2", "8.8.8.8", 53, "ESTAB", 9001));
        all.push(sock("tcp", "10.0.0.2", "1.2.3.4", 443, "ESTABLISHED", 9002));
        let (kept, cut) = select_balanced(all, MAX_SOCKETS_PER_NETNS);
        assert!(cut);
        assert_eq!(kept.len(), MAX_SOCKETS_PER_NETNS);
        assert!(kept.iter().any(|s| s.inode == "9001"));
        assert!(kept.iter().any(|s| s.inode == "9002"));
    }

    #[test]
    fn flood_of_connections_cannot_hide_listeners() {
        let mut all: Vec<Socket> = (0..5000)
            .map(|i| sock("tcp", "10.0.0.2", "1.2.3.4", 443, "ESTABLISHED", i))
            .collect();
        all.push(sock("tcp", "0.0.0.0", "0.0.0.0", 0, "LISTEN", 9000));
        let (kept, _) = select_balanced(all, MAX_SOCKETS_PER_NETNS);
        assert!(kept.iter().any(|s| s.inode == "9000"));
    }
}
