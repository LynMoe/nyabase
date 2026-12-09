import { z } from 'zod';

/*
 * Admin API of the inspector, reached through the Backend gateway
 * (`/api/admin/inspection/*` → control link → inspector; see
 * inspection-control.ts). The inspector answers with these DTOs; the
 * frontend reads them. Reads need user_admin, writes admin.
 *
 *   GET    /overview                                → InspectionOverviewDto
 *   GET    /findings?active&allowed&grade&category&containerId&q&limit&cursor
 *                                                   → InspectionPage<InspectionFindingDto>
 *          active=true: only active; active=false: only inactive; absent: both.
 *          allowed=false: leave out plainly allowed categories (allowed and not grey);
 *          allowed=true: only those; absent: both.
 *          q: case-insensitive substring of the container name or owner username.
 *   GET    /findings/:id                            → InspectionFindingDetailDto
 *   GET    /binaries?state&running&triage&limit&cursor → InspectionPage<InspectionBinaryDto>
 *          state: InspectionBinaryStateFilter, default "all".
 *          running: InspectionBinaryRunningFilter; default "true" when state=undecided (what the overview counts),
 *          otherwise "all".
 *          triage: InspectionBinaryTriageFilter. When given (needed | awaiting | auto) it replaces the default `running`
 *          (a list by triage status is always about binaries in a live host's latest evaluation); `all` = no triage filter.
 *          `state=undecided` with the default `running=true` is the same list as `triage=needed`.
 *   GET    /binaries/:sha256                        → InspectionBinaryDetailDto
 *   PUT    /binaries/:sha256/verdict                zPutInspectionVerdictRequest → InspectionBinaryDto
 *   DELETE /binaries/:sha256/verdict                (human verdict only) → InspectionBinaryDto
 *   POST   /binaries/:sha256/investigate            → 202 { queued: true }
 *   POST   /binaries/:sha256/reanalyze              → 202 InspectionReanalyzeResponse (409 REANALYZE_UNAVAILABLE: no
 *          executable on disk and the binary is not running on a live host)
 *   GET    /stats?days                              → InspectionStatsDto (days 1..60, default 14; days are Asia/Shanghai)
 *   GET    /knowledge-base                          → InspectionKbDto
 *   GET    /sensors                                 → InspectionSensorDto[]
 *   POST   /sensor-enrollments                      zCreateSensorEnrollmentRequest → InspectionSensorEnrollmentDto
 *   DELETE /sensors/:id                             → 204
 *
 * Everything shown here is already redacted at the sensor (argv secrets) and
 * never includes environment variables or file contents.
 */

/** `undecided`: no deciding (human or image) verdict; `decided`: has one. */
export type InspectionBinaryStateFilter = 'undecided' | 'decided' | 'all';
export const INSPECTION_BINARY_STATE_FILTERS: readonly InspectionBinaryStateFilter[] = ['undecided', 'decided', 'all'];
/**
 * With `state=undecided`: `true` = needs triage now, i.e. an undecided plain-binary group in the latest evaluation of a live host
 * (what the overview counts; interpreters such as python3 and binaries decided by a finding are not in it), `false` = the other
 * undecided binaries, `all` = both. With other states: `true` = in some live host's latest snapshot, `false` = not, `all` = both.
 */
export type InspectionBinaryRunningFilter = 'true' | 'false' | 'all';
export const INSPECTION_BINARY_RUNNING_FILTERS: readonly InspectionBinaryRunningFilter[] = ['true', 'false', 'all'];
/**
 * Triage status of a binary (computed from clues on every evaluation, never a verdict):
 * `needed` 待分诊 = a person has to look (a red flag on some workload, or nothing says what the networked program is and the model
 * is not going to); `awaiting` 等待分析 = nothing says what it is yet but a model investigation is queued or about to run;
 * `auto` 自动归类 = quiet, or its claim is an allowed category and its behaviour fits the profile.
 */
export type InspectionTriageStatus = 'needed' | 'awaiting' | 'auto';
export const INSPECTION_TRIAGE_STATUSES: readonly InspectionTriageStatus[] = ['needed', 'awaiting', 'auto'];
/** `all` = no filter. */
export type InspectionBinaryTriageFilter = InspectionTriageStatus | 'all';
export const INSPECTION_BINARY_TRIAGE_FILTERS: readonly InspectionBinaryTriageFilter[] = ['needed', 'awaiting', 'auto', 'all'];
/** Statistics window bounds (days). */
export const INSPECTION_STATS_DEFAULT_DAYS = 14;
export const INSPECTION_STATS_MAX_DAYS = 60;
/** Page size bounds for every list (default 50). */
export const INSPECTION_PAGE_DEFAULT_LIMIT = 50;
export const INSPECTION_PAGE_MAX_LIMIT = 200;

export type InspectionGrade = 'definite' | 'strong' | 'weak';
export type InspectionEvidenceSource = 'kb' | 'signature' | 'static' | 'traffic' | 'model' | 'human';
export type InspectionDisposition = 'ignore' | 'record' | 'alert' | 'notify' | 'restrict' | 'stop';

export interface InspectionPage<T> {
  items: T[];
  /** Opaque; pass back as `cursor` for the next page, null on the last page. */
  nextCursor: string | null;
}

export interface InspectionSensorDto {
  id: string;
  serverId: string;
  /** From the Backend inventory; null when the server is gone. */
  serverName: string | null;
  hostname: string;
  sensorVersion: string;
  enrolledAt: string;
  lastReportAt: string | null;
  lastSnapshotAt: string | null;
  /** Snapshots the sensor dropped from its outbox in its current run. */
  dropped: number;
  /** online: reported within 3 report intervals; stale: later than that; never: no report yet. */
  state: 'online' | 'stale' | 'never';
}

export interface InspectionSensorEnrollmentDto {
  /** Shown once: `nyie.<id>.<secret>`. */
  token: string;
  expiresAt: string;
  /** Ready-to-run install hint with the token filled in. */
  command: string;
}

export const zCreateSensorEnrollmentRequest = z.object({
  serverId: z.string().uuid(),
}).strict();
export type CreateSensorEnrollmentRequest = z.infer<typeof zCreateSensorEnrollmentRequest>;

export interface InspectionOverviewDto {
  mode: 'shadow';
  kbVersion: string;
  /** When the Backend inventory was last received; null if never. */
  inventoryAt: string | null;
  sensors: InspectionSensorDto[];
  counts: {
    workloads: number;
    processes: number;
    /** Active findings of prohibited and grey categories (plainly allowed ones are left out). */
    activeFindings: Record<InspectionGrade, number>;
    /** Active prohibited findings (allowed and grey categories excluded) by category id. */
    prohibitedByCategory: Record<string, number>;
    /**
     * Binaries that need triage now (an undecided plain-binary group in a live host's latest evaluation) without a
     * deciding (human / image) verdict: exactly the total GET /binaries?state=undecided (default running=true) lists.
     */
    undecidedBinaries: number;
    /**
     * Undecided groups of the latest snapshots that are not a plain binary: interpreter (binary, script)
     * pairs and processes without an exe hash. Not part of `undecidedBinaries`.
     */
    undecidedOtherGroups: number;
    artifactsPending: number;
    /**
     * Triage of the undecided groups in the latest evaluations. `needed` / `awaiting` / `auto` count plain binaries
     * (`needed` = `undecidedBinaries`); the `...Scripts` counts are the other groups (interpreter scripts and processes
     * without an exe hash, counted per distinct group; `needed` = `undecidedOtherGroups`). Scripts are never waiting for the
     * model, so `awaitingScripts` is 0.
     */
    triage: {
      needed: number;
      awaiting: number;
      auto: number;
      neededScripts: number;
      awaitingScripts: number;
      autoScripts: number;
    };
  };
  /** What is kept on disk (the 「留存」 card). */
  storage: {
    /** The compressed scan archive (reports, evaluations, pruned records); 0 when archiving is off. */
    archiveBytes: number;
    /** The oldest UTC day (YYYY-MM-DD) in the archive; null when it is empty. */
    archiveOldestDay: string | null;
    /** Stored executables: bytes on disk (compressed) and as uploaded. */
    artifactsBytes: number;
    artifactsOriginalBytes: number;
  };
}

/** A workload as the inventory knows it; null fields when the container is unknown or gone. */
export interface InspectionWorkloadRefDto {
  /** `nyabase:<containerId>`. */
  workloadId: string;
  containerId: string | null;
  name: string | null;
  serverId: string | null;
  serverName: string | null;
  ownerId: string | null;
  ownerUsername: string | null;
}

export interface InspectionSubjectDto {
  kind: 'binary' | 'script' | 'endpoint' | 'process' | 'netns';
  key: string;
  /** Human label, e.g. "tailscaled (pid 1988612)" or "netns 4026537982". */
  label: string;
}

export interface InspectionFindingDto {
  id: string;
  workload: InspectionWorkloadRefDto;
  subject: InspectionSubjectDto;
  category: string;
  categoryName: string;
  family: string | null;
  familyName: string | null;
  grade: InspectionGrade;
  allowed: boolean;
  grey: boolean;
  /** What the policy would do with it; shadow mode only records it. */
  suggestedDisposition: InspectionDisposition;
  firstSeenAt: string;
  lastSeenAt: string;
  /** Seen in the latest snapshot of its host. */
  active: boolean;
  evidenceCount: number;
}

export interface InspectionEvidenceDto {
  id: string;
  category: string;
  family: string | null;
  grade: InspectionGrade;
  source: InspectionEvidenceSource;
  producer: string;
  producerVersion: string;
  detail: string;
  observedAt: string;
}

export interface InspectionProcessDto {
  pid: number;
  startTicks: string;
  comm: string;
  argv: string[];
  argvTruncated: boolean;
  exePath: string | null;
  exeSha256: string | null;
  uid: number;
  cpuSeconds: number;
  rssBytes: number;
  /** "tcp 0.0.0.0:7000" */
  listening: string[];
  /** "tcp 203.0.113.5:443 ESTABLISHED" */
  remotes: string[];
  /** The process ended during the evaluation window (seen in an earlier report, not in the newest). Absent = running. */
  exited?: boolean;
}

export interface InspectionFindingDetailDto extends InspectionFindingDto {
  evidence: InspectionEvidenceDto[];
  /** Processes of the subject in the latest snapshot (empty once gone). */
  processes: InspectionProcessDto[];
  binary: InspectionBinaryDto | null;
}

export interface InspectionVerdictDto {
  category: string;
  family: string | null;
  by: 'human' | 'image' | 'model';
  /** Username, image id or model name. */
  producer: string;
  explainsProcess: boolean;
  note: string;
  /** Model confidence 0..1 (model suggestions only; null otherwise or when unknown). */
  confidence: number | null;
  at: string;
}

export interface InspectionBinaryFactsSummaryDto {
  format: 'elf' | 'script' | 'other';
  size: number;
  static: boolean | null;
  goPath: string | null;
  upx: boolean;
  yara: string[];
  /** Analyzer stages cut short; non-empty = the facts may miss evidence. Absent from older inspectors. */
  incomplete?: string[];
}

/** What a group claims to be: `verdict` = image / human verdict, `model` = model suggestion, `content` = a knowledge-base signature on the binary's own content, `kb` = a path / name signature (a clue only). */
export interface InspectionTriageClaimDto {
  category: string;
  family: string | null;
  source: 'verdict' | 'model' | 'content' | 'kb';
  confidence: number | null;
}

export interface InspectionTriageFlagDto {
  /** A `TriageFlagKind` of the inspector (prohibited_evidence, packed, exe_location, masquerade, exposed_listener, ...). */
  kind: string;
  /** The workload (container) the flag was seen in; null for flags about the binary itself. */
  workload: InspectionWorkloadRefDto | null;
  /** One line in Chinese; may contain user-controlled text (comm, ports), never argv. */
  detail: string;
}

/** The triage of a binary merged over the live hosts' latest evaluations (flagged anywhere wins). */
export interface InspectionBinaryTriageDto {
  /** null: the binary is not an undecided plain-binary group on any live host (decided by findings, gone, or an older evaluation without triage). */
  status: InspectionTriageStatus | null;
  claim: InspectionTriageClaimDto | null;
  /** Behaviour profile applied: `family:<id>`, `category:<id>`, `default:native` / `default:interpreter` / `default:identity`. */
  profile: string | null;
  /** Short Chinese lines (launch, network, claim), at most 8. */
  clues: string[];
  /** Red flags, at most 16. */
  flags: InspectionTriageFlagDto[];
  /** The cases: workloads with at least one flag. */
  flaggedWorkloads: InspectionWorkloadRefDto[];
}

export interface InspectionBinaryDto {
  sha256: string;
  exePaths: string[];
  processCount: number;
  workloadCount: number;
  firstSeenAt: string;
  lastSeenAt: string;
  /**
   * `not_needed`: decided by a human / image verdict and never fetched (the database keeps `pending`);
   * the other values are the analysis pipeline's state.
   */
  factsState: 'pending' | 'fetching' | 'analyzed' | 'unavailable' | 'not_needed';
  /** Analyzer version that produced the facts (`<base>+<hash>`); null when none. A different current version queues a re-analysis. */
  extractorVersion: string | null;
  facts: InspectionBinaryFactsSummaryDto | null;
  /** The deciding verdict (human beats image); null when undecided. */
  verdict: InspectionVerdictDto | null;
  /** The latest model suggestion, never deciding. */
  suggestion: InspectionVerdictDto | null;
  triage: InspectionBinaryTriageDto;
}

export interface InspectionBinaryDetailDto extends InspectionBinaryDto {
  /** Notable strings, Go module path and deps, libraries: the extractor's facts as JSON. */
  factsJson: Record<string, unknown> | null;
  workloads: InspectionWorkloadRefDto[];
  /** Representative processes (at most 5). */
  processes: (InspectionProcessDto & { workload: InspectionWorkloadRefDto })[];
}

export const zPutInspectionVerdictRequest = z.object({
  /** A knowledge-base category id or "benign". */
  category: z.string().min(1).max(64),
  family: z.string().min(1).max(64).nullable(),
  explainsProcess: z.boolean(),
  note: z.string().max(2000),
}).strict();
export type PutInspectionVerdictRequest = z.infer<typeof zPutInspectionVerdictRequest>;

export interface InspectionKbDto {
  version: string;
  categories: {
    id: string;
    name: string;
    allowed: boolean;
    grey: boolean;
    defaultDisposition: InspectionDisposition;
    description: string;
  }[];
  families: { id: string; category: string; name: string; aliases: string[] }[];
  signatureCount: number;
  endpointCount: number;
}

/**
 * 202 body of `POST /binaries/:sha256/reanalyze`. `analysis`: the executable is on disk and queued for the analyzer;
 * `fetch`: it is not, and a sensor running it will be asked for it again (the facts in use stay until the new ones arrive).
 */
export interface InspectionReanalyzeResponse {
  queued: true;
  mode: 'analysis' | 'fetch';
}

export interface InspectionStatsDayDto {
  /** YYYY-MM-DD in Asia/Shanghai. */
  date: string;
  /**
   * Binaries first seen that day, and what became of them (decided: human beats image; model suggestions never decide).
   * `newBinariesUndecided`: was an undecided investigable group at some point and has no deciding verdict now.
   */
  newBinaries: number;
  newBinariesUndecided: number;
  newBinariesDecidedByImage: number;
  newBinariesDecidedByHuman: number;
  /** By their triage status now (undecided plain-binary groups on live hosts): classified automatically / needing a person. */
  newBinariesAuto: number;
  newBinariesNeeded: number;
  /** Human verdicts recorded that day (withdrawn ones included). */
  humanVerdicts: number;
  /** Investigations finished that day; `auto` = queued by the service itself. Failures that ended without a model call (binary gone, decided meanwhile) are not counted. */
  investigationsDone: { auto: number; manual: number };
  investigationsFailed: { auto: number; manual: number };
  /**
   * Model tokens spent by investigations finished that day (summed from their traces, quiet ones included), and how many
   * investigations made at least one model request. `cached` is the part of `prompt` the gateway served from its prefix cache;
   * traces stored before it was recorded count 0, so older days under-report it.
   */
  modelTokens: { prompt: number; cached: number; completion: number; investigations: number };
  /** Findings first seen that day by grade (plainly allowed categories left out; findings inactive for 30 days are pruned, so old days may under-count). */
  newFindings: Record<InspectionGrade, number>;
}

/** Binaries that have both a live human verdict and a model suggestion. Rates are null when `compared` is 0. */
export interface InspectionModelAgreementDto {
  compared: number;
  /** Same category id. */
  exactMatches: number;
  exactRate: number | null;
  /** Compared binaries whose categories both exist in the KB (or are "benign"); the rest are left out of the two numbers below. */
  allowedComparable: number;
  /** Both sides on the same side of allowed / prohibited (`benign` counts as allowed). */
  allowedAgreements: number;
  allowedRate: number | null;
}

export interface InspectionStatsDto {
  days: number;
  timezone: 'Asia/Shanghai';
  /** Oldest first, one entry per day including empty ones. */
  perDay: InspectionStatsDayDto[];
  modelAgreement: InspectionModelAgreementDto;
  /** Binaries needing a person now (same number as the overview's `undecidedBinaries`). */
  undecidedNow: number;
}
