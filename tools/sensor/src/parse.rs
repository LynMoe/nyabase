//! Parsers for /proc text formats. Pure functions over strings.

use crate::model::{Interface, Socket};
use std::net::{Ipv4Addr, Ipv6Addr};

#[derive(Debug, PartialEq, Eq)]
pub struct Stat {
    pub comm: String,
    pub state: String,
    pub ppid: u32,
    pub utime: u64,
    pub stime: u64,
    pub threads: u64,
    pub start_ticks: u64,
}

/// Parses /proc/<pid>/stat. comm sits in parentheses and may itself contain
/// spaces and ')', so the fields are counted from the LAST ')'.
pub fn parse_stat(text: &str) -> Option<Stat> {
    let open = text.find('(')?;
    let close = text.rfind(')')?;
    if close < open {
        return None;
    }
    let comm = text[open + 1..close].to_string();
    let rest: Vec<&str> = text[close + 1..].split_whitespace().collect();
    // rest[0] is field 3 (state); field N is rest[N - 3].
    Some(Stat {
        comm,
        state: rest.first()?.to_string(),
        ppid: rest.get(1)?.parse().ok()?,
        utime: rest.get(11)?.parse().ok()?,
        stime: rest.get(12)?.parse().ok()?,
        threads: rest.get(17)?.parse().ok()?,
        start_ticks: rest.get(19)?.parse().ok()?,
    })
}

/// The cgroup v2 path (`0::<path>`).
pub fn parse_cgroup_v2(text: &str) -> Option<String> {
    text.lines()
        .find_map(|line| line.strip_prefix("0::"))
        .map(|p| p.trim_end().to_string())
}

/// Real uid from the `Uid:` line of /proc/<pid>/status.
pub fn parse_uid(status: &str) -> Option<u32> {
    let line = status.lines().find(|l| l.starts_with("Uid:"))?;
    line.split_whitespace().nth(1)?.parse().ok()
}

/// VmRSS in bytes (0 for kernel threads, which have none).
pub fn parse_rss_bytes(status: &str) -> u64 {
    status
        .lines()
        .find(|l| l.starts_with("VmRSS:"))
        .and_then(|l| l.split_whitespace().nth(1))
        .and_then(|kb| kb.parse::<u64>().ok())
        .map_or(0, |kb| kb.saturating_mul(1024))
}

/// `net:[4026531840]` -> `4026531840`.
pub fn parse_ns_link(link: &str, kind: &str) -> Option<String> {
    let inner = link
        .strip_prefix(kind)?
        .strip_prefix(":[")?
        .strip_suffix(']')?;
    (!inner.is_empty() && inner.bytes().all(|b| b.is_ascii_digit())).then(|| inner.to_string())
}

/// `socket:[123]` -> 123.
pub fn parse_socket_link(link: &str) -> Option<u64> {
    parse_ns_link(link, "socket")?.parse().ok()
}

/// Bytes kept of one library path; longer paths are cut and end in `…`.
pub const MAX_LIBRARY_PATH_BYTES: usize = 512;
/// Total bytes of library paths kept per process.
pub const MAX_LIBRARY_TOTAL_BYTES: usize = 16 * 1024;

fn cut_path(path: &str) -> String {
    if path.len() <= MAX_LIBRARY_PATH_BYTES {
        return path.to_string();
    }
    let mut cut = MAX_LIBRARY_PATH_BYTES - '\u{2026}'.len_utf8();
    while !path.is_char_boundary(cut) {
        cut -= 1;
    }
    format!("{}\u{2026}", &path[..cut])
}

/// Executable mappings of shared objects, deduplicated, capped by count, per-path and total bytes.
/// The flag says something was left out.
pub fn parse_maps_libraries(maps: &str, cap: usize) -> (Vec<String>, bool) {
    let mut out: Vec<String> = Vec::new();
    let mut total = 0usize;
    for line in maps.lines() {
        let mut rest = line;
        let mut fields = Vec::with_capacity(5);
        for _ in 0..5 {
            rest = rest.trim_start();
            let end = rest.find(char::is_whitespace).unwrap_or(rest.len());
            fields.push(&rest[..end]);
            rest = &rest[end..];
        }
        let path = rest.trim();
        let executable = fields
            .get(1)
            .is_some_and(|p| p.as_bytes().get(2) == Some(&b'x'));
        if executable && path.starts_with('/') && path.contains(".so") {
            let path = cut_path(path);
            if out.contains(&path) {
                continue;
            }
            if out.len() >= cap || total + path.len() > MAX_LIBRARY_TOTAL_BYTES {
                return (out, true);
            }
            total += path.len();
            out.push(path);
        }
    }
    (out, false)
}

pub fn parse_ipv4_hex(hex: &str) -> Option<String> {
    let v = u32::from_str_radix(hex, 16).ok()?;
    if hex.len() != 8 {
        return None;
    }
    // The kernel prints the in-memory (network order) bytes as a native-endian word.
    Some(Ipv4Addr::from(v.swap_bytes()).to_string())
}

pub fn parse_ipv6_hex(hex: &str) -> Option<String> {
    if hex.len() != 32 || !hex.is_ascii() {
        return None;
    }
    let mut bytes = [0u8; 16];
    for word in 0..4 {
        let w = u32::from_str_radix(&hex[word * 8..word * 8 + 8], 16).ok()?;
        bytes[word * 4..word * 4 + 4].copy_from_slice(&w.swap_bytes().to_be_bytes());
    }
    Some(Ipv6Addr::from(bytes).to_string())
}

fn parse_endpoint(text: &str, v6: bool) -> Option<(String, u16)> {
    let (addr, port) = text.split_once(':')?;
    let port = u16::from_str_radix(port, 16).ok()?;
    let addr = if v6 {
        parse_ipv6_hex(addr)?
    } else {
        parse_ipv4_hex(addr)?
    };
    Some((addr, port))
}

pub fn tcp_state_name(code: &str) -> String {
    match code.to_ascii_uppercase().as_str() {
        "01" => "ESTABLISHED",
        "02" => "SYN_SENT",
        "03" => "SYN_RECV",
        "04" => "FIN_WAIT1",
        "05" => "FIN_WAIT2",
        "06" => "TIME_WAIT",
        "07" => "CLOSE",
        "08" => "CLOSE_WAIT",
        "09" => "LAST_ACK",
        "0A" => "LISTEN",
        "0B" => "CLOSING",
        "0C" => "NEW_SYN_RECV",
        other => return format!("STATE_{other}"),
    }
    .to_string()
}

pub fn udp_state_name(code: &str) -> String {
    match code.to_ascii_uppercase().as_str() {
        "07" => "UNCONN".to_string(),
        "01" => "ESTABLISHED".to_string(),
        other => format!("STATE_{other}"),
    }
}

/// Parses one of net/{tcp,tcp6,udp,udp6}. Unparseable lines are counted, not fatal.
pub fn parse_socket_table(text: &str, protocol: &str) -> (Vec<Socket>, usize) {
    let v6 = protocol.ends_with('6');
    let udp = protocol.starts_with("udp");
    let mut sockets = Vec::new();
    let mut bad = 0;
    for line in text.lines().skip(1) {
        let f: Vec<&str> = line.split_whitespace().collect();
        if f.len() < 10 {
            if !line.trim().is_empty() {
                bad += 1;
            }
            continue;
        }
        let (Some((la, lp)), Some((ra, rp))) = (parse_endpoint(f[1], v6), parse_endpoint(f[2], v6))
        else {
            bad += 1;
            continue;
        };
        if !f[9].bytes().all(|b| b.is_ascii_digit()) {
            bad += 1;
            continue;
        }
        sockets.push(Socket {
            protocol: protocol.to_string(),
            local_address: la,
            local_port: lp,
            remote_address: ra,
            remote_port: rp,
            state: if udp {
                udp_state_name(f[3])
            } else {
                tcp_state_name(f[3])
            },
            inode: f[9].to_string(),
            pids: Vec::new(),
        });
    }
    (sockets, bad)
}

/// Parses net/dev.
pub fn parse_net_dev(text: &str) -> Vec<Interface> {
    text.lines()
        .skip(2)
        .filter_map(|line| {
            let (name, counters) = line.split_once(':')?;
            let n: Vec<u64> = counters
                .split_whitespace()
                .map(|v| v.parse().unwrap_or(0))
                .collect();
            (n.len() >= 10).then(|| Interface {
                name: name.trim().to_string(),
                rx_bytes: n[0],
                rx_packets: n[1],
                tx_bytes: n[8],
                tx_packets: n[9],
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stat_with_tricky_comm() {
        let line = "4242 (evil) S (x) S 1 4242 4242 0 -1 4194560 100 0 0 0 7 3 0 0 20 0 5 0 987654 1000 200 18446744073709551615";
        let s = parse_stat(line).unwrap();
        assert_eq!(s.comm, "evil) S (x");
        assert_eq!((s.state.as_str(), s.ppid), ("S", 1));
        let line = "12 (a b)) R 1 12 12 0 -1 4194560 100 0 0 0 7 3 0 0 20 0 5 0 987654 1000 200 0";
        let s = parse_stat(line).unwrap();
        assert_eq!(s.comm, "a b)");
        assert_eq!((s.state.as_str(), s.ppid), ("R", 1));
        assert_eq!(
            (s.utime, s.stime, s.threads, s.start_ticks),
            (7, 3, 5, 987654)
        );
    }

    #[test]
    fn stat_rejects_garbage() {
        assert!(parse_stat("").is_none());
        assert!(parse_stat("1 (x) S 1").is_none());
    }

    #[test]
    fn cgroup_and_status() {
        assert_eq!(parse_cgroup_v2("0::/a/b\n").as_deref(), Some("/a/b"));
        assert_eq!(parse_cgroup_v2("1:name=x:/a\n"), None);
        let status = "Name:\tx\nUid:\t1000000\t1000000\t1000000\t1000000\nVmRSS:\t   2048 kB\n";
        assert_eq!(parse_uid(status), Some(1_000_000));
        assert_eq!(parse_rss_bytes(status), 2_097_152);
        assert_eq!(parse_rss_bytes("Name:\tkthreadd\n"), 0);
    }

    #[test]
    fn ns_links() {
        assert_eq!(
            parse_ns_link("net:[4026531840]", "net").as_deref(),
            Some("4026531840")
        );
        assert_eq!(parse_ns_link("mnt:[1]", "net"), None);
        assert_eq!(parse_socket_link("socket:[8123]"), Some(8123));
        assert_eq!(parse_socket_link("pipe:[8123]"), None);
    }

    #[test]
    fn libraries_from_maps() {
        let maps = "\
7f00-7f01 r-xp 00000000 08:01 11 /usr/lib/x86_64-linux-gnu/libc.so.6
7f01-7f02 r--p 00000000 08:01 11 /usr/lib/x86_64-linux-gnu/libdata.so.1
7f02-7f03 r-xp 00001000 08:01 11 /usr/lib/x86_64-linux-gnu/libc.so.6
7f03-7f04 r-xp 00000000 08:01 12 /opt/my dir/plug.so
7f04-7f05 r-xp 00000000 00:00 0
7f05-7f06 r-xp 00000000 08:01 13 /usr/bin/tool
";
        assert_eq!(
            parse_maps_libraries(maps, 64).0,
            ["/usr/lib/x86_64-linux-gnu/libc.so.6", "/opt/my dir/plug.so"]
        );
        assert_eq!(parse_maps_libraries(maps, 1).0.len(), 1);
    }

    #[test]
    fn hex_addresses() {
        assert_eq!(parse_ipv4_hex("0100007F").as_deref(), Some("127.0.0.1"));
        assert_eq!(parse_ipv4_hex("0F02A8C0").as_deref(), Some("192.168.2.15"));
        assert_eq!(parse_ipv4_hex("zz"), None);
        assert_eq!(
            parse_ipv6_hex("00000000000000000000000001000000").as_deref(),
            Some("::1")
        );
        assert_eq!(
            parse_ipv6_hex("B80D0120000000000000000001000000").as_deref(),
            Some("2001:db8::1")
        );
        assert_eq!(
            parse_ipv6_hex("0000000000000000FFFF00000100007F").as_deref(),
            Some("::ffff:127.0.0.1")
        );
        assert_eq!(parse_ipv6_hex("0000"), None);
    }

    #[test]
    fn socket_tables() {
        let tcp = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n   0: 0100007F:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 5001 1 0000 100 0 0 10 0\n   1: 0F02A8C0:C350 0100A8C0:01BB 01 00000000:00000000 00:00000000 00000000  1000        0 5002 1 0\n   garbage\n";
        let (s, bad) = parse_socket_table(tcp, "tcp");
        assert_eq!(bad, 1);
        assert_eq!(s.len(), 2);
        assert_eq!(
            (s[0].state.as_str(), s[0].local_port, s[0].inode.as_str()),
            ("LISTEN", 8080, "5001")
        );
        assert_eq!(s[1].remote_address, "192.168.0.1");
        assert_eq!(
            (s[1].remote_port, s[1].state.as_str()),
            (443, "ESTABLISHED")
        );
        let udp = "header\n 0: 00000000:0044 00000000:0000 07 00000000:00000000 00:00000000 00000000 0 0 5003 2 0\n";
        let (u, _) = parse_socket_table(udp, "udp");
        assert_eq!(u[0].state, "UNCONN");
        assert_eq!(tcp_state_name("0B"), "CLOSING");
        assert_eq!(tcp_state_name("ff"), "STATE_FF");
    }

    #[test]
    fn net_dev() {
        let text = "Inter-|   Receive\n face |bytes packets errs drop fifo frame compressed multicast|bytes packets errs drop fifo colls carrier compressed\n    lo:    1000      10    0    0    0     0          0         0     2000      20    0    0    0     0       0          0\n";
        let i = parse_net_dev(text);
        assert_eq!(
            i,
            [Interface {
                name: "lo".into(),
                rx_bytes: 1000,
                rx_packets: 10,
                tx_bytes: 2000,
                tx_packets: 20
            }]
        );
    }
}
