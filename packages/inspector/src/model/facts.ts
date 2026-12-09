/*
 * Facts: what extractors (analyzers) learn about a subject. Facts carry no
 * judgement; signatures in the knowledge base turn facts into evidence. An
 * extractor's facts are cached by (extractor id, version, subject key), so a
 * binary seen in a hundred workloads is analysed once.
 */

/** Static facts about one executable or shared object (extractor `elf-static`). */
export interface BinaryFacts {
  sha256: string;
  size: number;
  /** libmagic's one-line description. */
  magic: string;
  format: 'elf' | 'script' | 'other';
  elf: {
    machine: string;
    /** No PT_INTERP. */
    static: boolean;
    /** No .symtab. */
    stripped: boolean;
    interpreter: string | null;
    needed: string[];
    /** Section names, capped. */
    sections: string[];
  } | null;
  /** Go module build info (debug/buildinfo), present for Go ≥ 1.18 binaries even when stripped. */
  goBuildInfo: {
    goVersion: string;
    /** Main package path, e.g. "github.com/fatedier/frp/cmd/frpc". */
    path: string;
    mainModule: string;
    /** Dependency module paths. */
    deps: string[];
    settings: Record<string, string>;
  } | null;
  /** Crate names found in Rust panic/source paths. */
  rustCrates: string[];
  packer: {
    upx: boolean;
    /** Shannon entropy of the whole file, 0..8. */
    entropy: number;
    /** Highest per-section entropy among executable sections. */
    maxSectionEntropy: number;
  };
  /** Ids of YARA rules (from the knowledge base) that matched. */
  yara: string[];
  /** TLSH digest, null for files too small or too uniform. */
  tlsh: string | null;
  /** A bounded sample of printable strings that look meaningful (URLs, domains, module paths, protocol words). */
  notableStrings: string[];
  /**
   * Analyzer stages cut short (time slice spent, error, cap hit), e.g. `strings`, `elf:name-truncated`;
   * empty when complete. Absent in facts from analyzer version 1. Non-empty = the facts may miss evidence.
   */
  incomplete?: string[];
}

/** Facts about one process, derived from the snapshot (extractor `process`). */
export interface ProcessFacts {
  workload: string;
  pid: number;
  startTicks: string;
  comm: string;
  argv: string[];
  exePath: string | null;
  exeSha256: string | null;
  /** Size of the executable as the sensor saw it; null/absent when unknown. Over the hash cap with no sha256 = not hashed. */
  exeSize?: number | null;
  exeDeleted: boolean;
  exeMemfd: boolean;
  /** Interpreter scripts: the script path from argv, when the exe is a known interpreter. */
  scriptPath: string | null;
  libraries: string[];
  /** comm of each ancestor up to the workload's init, nearest first. */
  ancestry: string[];
  cpuSeconds: number;
  rssBytes: number;
  listening: Array<{ protocol: string; address: string; port: number }>;
  /** Established/connected remote endpoints. */
  remotes: Array<{
    protocol: string;
    address: string;
    port: number;
    state: string;
    /** Local port of the socket; absent in facts from before triage. */
    localPort?: number;
    /** The local port is a listening port of the same base protocol in the same netns (any process): the peer connected to us. Absent = unknown, treated as outbound. */
    inbound?: boolean;
  }>;
  /** How the process was started, from its cgroup; absent when unknown. Clues for triage only. */
  launch?: ProcessLaunch;
}

export interface ProcessLaunch {
  /** systemd unit name (`foo.service`) the process runs under inside the workload, or null. */
  service: string | null;
  /** Under a nested Docker container (docker-<id>.scope or a /docker/ cgroup). */
  nestedDocker: boolean;
  /** Under a login session scope (`session-N.scope`). */
  session: boolean;
}

/** Facts about one network namespace of a workload (extractor `netns`). */
export interface NetnsFacts {
  workload: string;
  inode: string;
  interfaces: Array<{ name: string; rxBytes: number; txBytes: number }>;
  /** Interface names other than lo and the platform NIC (eth0). */
  extraInterfaces: string[];
  listeningCount: number;
  establishedCount: number;
  /** Distinct remote addresses connected inbound to a listening port. */
  inboundPeers: number;
}

/** Facts about one remote endpoint (extractor `endpoint`). */
export interface EndpointFacts {
  address: string;
  port: number;
  protocol: string;
  /** Names seen for this address (DNS, SNI) when traffic sensing is on; empty at L1/L2. */
  names: string[];
  /** RFC 1918 / loopback / link-local / CGNAT. */
  private: boolean;
}
