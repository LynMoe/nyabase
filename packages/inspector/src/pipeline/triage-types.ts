/*
 * Triage of undecided groups (contract shared by the pipeline and the service; see triage.ts).
 *
 * The rules still decide findings exactly as before: nothing here creates, lowers or voids evidence.
 * Triage only says whether an undecided group needs a person. It is computed on every evaluation from
 * clues (what the program claims to be, how it was started, what its network does), never stored as a
 * verdict, so a program that starts behaving differently comes back on the next snapshot.
 *
 *   auto       自动归类: no red flag, and either quiet (no network beyond loopback) or a claim of an
 *              allowed category (an image / human verdict, or a model suggestion at or above the
 *              confidence threshold; interpreter scripts need no claim, their behaviour is judged alone)
 *   unclaimed  no red flag, but a native program with network activity and nothing yet saying what it is
 *              (facts or the model are still to come, or the model could not tell)
 *   flagged    at least one red flag: a case for a person, per workload (按用户 case)
 */

export const TriageStatus = { Auto: 'auto', Unclaimed: 'unclaimed', Flagged: 'flagged' } as const;
export type TriageStatus = typeof TriageStatus[keyof typeof TriageStatus];

export const TriageFlagKind = {
  /** Evidence of a prohibited category (any grade, any source but the model) on the process, its binary or a remote it talks to. */
  ProhibitedEvidence: 'prohibited_evidence',
  /** The model's suggestion for the binary is a prohibited category. */
  ModelProhibited: 'model_prohibited',
  /** UPX or a high-entropy code section. */
  Packed: 'packed',
  /** Executed from /tmp, /var/tmp, /dev/shm or a memfd. */
  ExeLocation: 'exe_location',
  /** The executable was deleted after start and the process has network activity beyond loopback. */
  DeletedWithNetwork: 'deleted_with_network',
  /** comm or argv[0] names a system daemon or kernel thread that the executable is not. */
  Masquerade: 'masquerade',
  /** Listens on a non-loopback address where the behaviour profile allows loopback only. */
  ExposedListener: 'exposed_listener',
  /** An established inbound connection from a container of another user (not shared with them). */
  InboundOtherUser: 'inbound_other_user',
  /** An established inbound connection from an address that is not a container, the platform or an internal network. */
  InboundExternal: 'inbound_external',
  /** Outbound to an external peer on a port the behaviour profile does not expect. */
  OutboundPort: 'outbound_port',
  /** More distinct external peers than the profile allows (P2P, scanning). */
  FanOut: 'fan_out',
} as const;
export type TriageFlagKind = typeof TriageFlagKind[keyof typeof TriageFlagKind];

export interface TriageFlag {
  kind: TriageFlagKind;
  /** The workload the flag was seen in (a case is per workload); null for binary-level flags (packed, model_prohibited). */
  workload: string | null;
  /** The process, when the flag is about one. */
  pid: number | null;
  /** One line in Chinese for the admin; may contain user-controlled text (comm, ports), never argv. */
  detail: string;
}

/** What the group claims to be, and on whose word. */
export interface TriageClaim {
  category: string;
  family: string | null;
  /**
   * `verdict` = image / human verdict on the binary, `model` = model suggestion, `content` = a `claim: true` knowledge-base signature
   * that matched the binary's own content (build info, crates, embedded strings), `kb` = a knowledge-base path or name signature
   * (a clue only: never enough alone).
   */
  source: 'verdict' | 'model' | 'content' | 'kb';
  /** Model confidence when source = model. */
  confidence: number | null;
}

export interface GroupTriage {
  status: TriageStatus;
  /** The claim that selected the behaviour profile (best source first), or null. */
  claim: TriageClaim | null;
  /** No process of the group has a socket beyond loopback. */
  quiet: boolean;
  /** Which behaviour profile was applied: `family:<id>`, `category:<id>`, `default:native` / `default:interpreter` / `default:identity`. */
  profile: string;
  /** Short Chinese lines explaining the decision (launch, network, claim), at most 8. */
  clues: string[];
  /** Red flags, at most 16 (sorted: binary-level first, then by workload). */
  flags: TriageFlag[];
  /** Workloads with at least one flag (the cases), sorted. */
  flaggedWorkloads: string[];
}

/** Who an address belongs to, for classifying inbound and outbound peers. Built by the service from the Backend inventory and config. */
export interface PeerDirectory {
  /** The container routed at this address (IPv4, or IPv4-mapped IPv6), with owner and share targets as usernames, or null. */
  containerAt(address: string): { workload: string; owner: string | null; sharedWith: readonly string[] } | null;
  /** Platform infrastructure (SSH / HTTP proxies, configured CIDRs): traffic with it is the platform's own. */
  isPlatform(address: string): boolean;
  /** Internal networks (nested Docker bridges and the like, configured CIDRs): traffic inside the workload. */
  isInternal(address: string): boolean;
  /**
   * Usernames the container of this workload is shared with (container shares). Optional: absent = none known,
   * so only the other direction (the peer container's owner sharing with this workload's owner) is checked.
   */
  sharedWithOf?(workload: string): readonly string[];
}

/** Default model confidence for a model suggestion to count as a claim. */
export const DEFAULT_TRIAGE_MODEL_CONFIDENCE = 0.75;
