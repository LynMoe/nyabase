//! Network namespace tables, read once per namespace through any member pid.

use crate::model::{Interface, Netns, SensorError, Socket};
use crate::parse;
use crate::util::read_string_capped;
use std::collections::HashMap;
use std::fs;
use std::path::Path;

pub const MAX_SOCKETS_PER_NETNS: usize = 4096;
const MAX_FDS_PER_PID: usize = 8192;
const TABLE_READ_CAP: usize = 16 * 1024 * 1024;
const TABLES: [&str; 4] = ["tcp", "tcp6", "udp", "udp6"];

/// socket inode -> member pids holding it, via /proc/<pid>/fd/* links.
fn socket_holders(
    proc_root: &Path,
    pids: &[u32],
    errors: &mut Vec<SensorError>,
) -> HashMap<String, Vec<u32>> {
    let mut map: HashMap<String, Vec<u32>> = HashMap::new();
    for &pid in pids {
        let dir = proc_root.join(pid.to_string()).join("fd");
        let entries = match fs::read_dir(&dir) {
            Ok(e) => e,
            Err(e) => {
                if !crate::util::is_vanished(&e) {
                    errors.push(SensorError {
                        scope: format!("pid {pid} fd"),
                        message: e.to_string(),
                    });
                }
                continue;
            }
        };
        for entry in entries.flatten().take(MAX_FDS_PER_PID) {
            let Ok(link) = fs::read_link(entry.path()) else {
                continue;
            };
            if let Some(inode) = parse::parse_socket_link(&link.to_string_lossy()) {
                let holders = map.entry(inode.to_string()).or_default();
                if !holders.contains(&pid) {
                    holders.push(pid);
                }
            }
        }
    }
    map
}

fn read_sockets(
    proc_root: &Path,
    member: u32,
    inode: &str,
    errors: &mut Vec<SensorError>,
    truncated: &mut Vec<String>,
) -> Vec<Socket> {
    let net = proc_root.join(member.to_string()).join("net");
    let mut sockets = Vec::new();
    for table in TABLES {
        let text = match read_string_capped(&net.join(table), TABLE_READ_CAP) {
            Ok((t, _)) => t,
            Err(e) => {
                errors.push(SensorError {
                    scope: format!("netns {inode} {table}"),
                    message: e.to_string(),
                });
                continue;
            }
        };
        let (mut found, bad) = parse::parse_socket_table(&text, table);
        if bad > 0 {
            errors.push(SensorError {
                scope: format!("netns {inode} {table}"),
                message: format!("{bad} unparseable lines"),
            });
        }
        sockets.append(&mut found);
    }
    if sockets.len() > MAX_SOCKETS_PER_NETNS {
        sockets.truncate(MAX_SOCKETS_PER_NETNS);
        truncated.push(format!("netns {inode} sockets"));
    }
    sockets
}

/// Reads one namespace through its first readable member.
pub fn read_netns(
    proc_root: &Path,
    inode: &str,
    members: &[u32],
    errors: &mut Vec<SensorError>,
    truncated: &mut Vec<String>,
) -> Option<Netns> {
    let member = *members.first()?;
    let mut sockets = read_sockets(proc_root, member, inode, errors, truncated);
    let holders = socket_holders(proc_root, members, errors);
    for socket in &mut sockets {
        if let Some(pids) = holders.get(&socket.inode) {
            socket.pids = pids.clone();
        }
    }
    let dev = proc_root.join(member.to_string()).join("net/dev");
    let interfaces: Vec<Interface> = match read_string_capped(&dev, TABLE_READ_CAP) {
        Ok((t, _)) => parse::parse_net_dev(&t),
        Err(e) => {
            errors.push(SensorError {
                scope: format!("netns {inode} dev"),
                message: e.to_string(),
            });
            Vec::new()
        }
    };
    Some(Netns {
        inode: inode.to_string(),
        interfaces,
        sockets,
    })
}
