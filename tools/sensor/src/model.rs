//! JSON shapes of `packages/common/src/protocol/inspection-observation.ts` (camelCase).

use serde::{Deserialize, Serialize};

pub const OBSERVATION_VERSION: u32 = 1;
pub const REDACTED: &str = "\u{ab}redacted\u{bb}";

#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Host {
    pub hostname: String,
    pub boot_id: String,
    pub kernel: String,
    pub sensor_version: String,
    pub clock_ticks: u64,
}

#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Exe {
    pub path: String,
    pub dev: String,
    pub ino: String,
    pub size: u64,
    pub mtime_sec: i64,
    pub deleted: bool,
    pub memfd: bool,
    pub sha256: Option<String>,
    pub error: Option<String>,
}

#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Process {
    pub pid: u32,
    pub ppid: u32,
    pub start_ticks: String,
    pub uid: u32,
    pub comm: String,
    pub argv: Vec<String>,
    pub argv_truncated: bool,
    pub exe: Option<Exe>,
    pub cgroup: String,
    pub netns: String,
    pub mntns: String,
    pub state: String,
    pub threads: u64,
    pub utime_ticks: u64,
    pub stime_ticks: u64,
    pub rss_bytes: u64,
    pub libraries: Vec<String>,
}

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Socket {
    pub protocol: String,
    pub local_address: String,
    pub local_port: u16,
    pub remote_address: String,
    pub remote_port: u16,
    pub state: String,
    pub inode: String,
    pub pids: Vec<u32>,
}

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Interface {
    pub name: String,
    pub rx_bytes: u64,
    pub tx_bytes: u64,
    pub rx_packets: u64,
    pub tx_packets: u64,
}

#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Netns {
    pub inode: String,
    pub interfaces: Vec<Interface>,
    pub sockets: Vec<Socket>,
}

#[derive(Serialize, Debug, Clone)]
pub struct SensorError {
    pub scope: String,
    pub message: String,
}

#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub version: u32,
    pub taken_at: String,
    pub host: Host,
    pub processes: Vec<Process>,
    pub netns: Vec<Netns>,
    pub truncated: Vec<String>,
    pub errors: Vec<SensorError>,
}

#[derive(Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactRequest {
    pub pid: u32,
    pub start_ticks: String,
    pub sha256: String,
}
