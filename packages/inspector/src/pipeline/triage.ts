import type { LoadedKb } from '../kb/load.js';
import { BUILTIN_BEHAVIOUR, resolveProfile, type ProfileKind } from '../kb/behaviour.js';
import type { BehaviourProfile } from '../kb/format.js';
import { BENIGN_CATEGORY, VerdictBy, type BinaryVerdict } from '../kb/verdicts.js';
import type { Evidence } from '../model/evidence.js';
import type { BinaryFacts, ProcessFacts } from '../model/facts.js';
import { buildEvidenceIndex, type EvidenceIndex } from './triage-evidence.js';
import { classifyPeer, isLoopback, isQuiet, packedFlag, processFlags, type FlagContext, type PeerClass } from './triage-flags.js';
import { normalizeAddress } from './extract.js';
import {
  DEFAULT_TRIAGE_MODEL_CONFIDENCE,
  TriageFlagKind,
  TriageStatus,
  type GroupTriage,
  type PeerDirectory,
  type TriageClaim,
  type TriageFlag,
} from './triage-types.js';

/*
 * Triage of one undecided group: does it need a person? See triage-types.ts for the statuses and flags.
 * Computed from ALL processes of the group on every evaluation, never stored as a verdict.
 *
 * What the group claims to be (best source first): an image / human verdict on the binary, a model suggestion
 * at or above the confidence threshold, a knowledge-base content claim (a `claim: true` signature that matched only the binary's
 * own content), a knowledge-base name / path signature (a clue only). The claim selects
 * the behaviour profile (kb/behaviour.yaml); the flags are behaviour outside that profile plus a few facts that
 * need a person whatever the claim says (packed, run from /tmp, disguised name, prohibited evidence).
 * Names never open ports: a claim made only by a name keeps the default outbound ports and inbound rule.
 */

export interface TriageContext {
  /** The loaded knowledge base (categories, families, behaviour profiles). Absent = built-in defaults, no categories. */
  loaded?: LoadedKb;
  /** Raw evidence of the run (before fusion). */
  evidence?: readonly Evidence[];
  /** Resolved binary verdicts (image / human / model). */
  verdicts?: ReadonlyMap<string, BinaryVerdict>;
  /** Workload id -> owner username. */
  owners?: ReadonlyMap<string, string | null>;
  peers?: PeerDirectory;
  /** Model confidence needed for a model suggestion to count as a claim (default 0.75). */
  modelConfidence?: number;
}

export interface GroupShape {
  members: readonly ProcessFacts[];
  binary: BinaryFacts | null;
  sha256: string | null;
  interpreter: boolean;
  noHash: boolean;
}

export interface TriageAnalysis {
  triage: GroupTriage;
  /** Members with at least one flag (representatives prefer them). */
  flaggedMembers: ReadonlySet<ProcessFacts>;
}

const MAX_CLUES = 8;
const MAX_FLAGS = 16;
const MAX_LISTED = 3;

export interface Triager {
  analyze(shape: GroupShape): TriageAnalysis;
}

interface Claims {
  verdict: TriageClaim | null;
  model: TriageClaim | null;
  /** A `claim: true` knowledge-base signature matched the binary's own content (never a name or path). */
  content: TriageClaim | null;
  modelProhibited: { category: string; confidence: number | null } | null;
  /** The model said something, but not confidently enough (clue only). */
  modelWeak: { category: string; family: string | null; confidence: number | null } | null;
  kb: TriageClaim | null;
}

export function createTriager(context: TriageContext = {}): Triager {
  const loaded = context.loaded;
  const verdicts = context.verdicts ?? new Map<string, BinaryVerdict>();
  const threshold = context.modelConfidence ?? DEFAULT_TRIAGE_MODEL_CONFIDENCE;
  const index: EvidenceIndex = buildEvidenceIndex(context.evidence ?? [], loaded);
  const categoryName = (id: string): string => (id === BENIGN_CATEGORY ? '无害' : (loaded?.categories.get(id)?.name ?? id));
  const flagContext: FlagContext = { peers: context.peers, owners: context.owners ?? new Map(), categoryName, evidence: index };
  const isAllowed = (category: string): boolean => category === BENIGN_CATEGORY || loaded?.categories.get(category)?.allowed === true;
  const isProhibited = (category: string): boolean => loaded?.categories.get(category)?.allowed === false;
  const behaviour = loaded?.kb.behaviour ?? BUILTIN_BEHAVIOUR;

  const claimsOf = (shape: GroupShape): Claims => {
    const out: Claims = { verdict: null, model: null, modelProhibited: null, modelWeak: null, content: contentClaim(shape.members), kb: kbClaim(shape.members) };
    const v = shape.sha256 === null ? undefined : verdicts.get(shape.sha256);
    if (!v) return out;
    if (v.by !== VerdictBy.Model) {
      if (isAllowed(v.category)) out.verdict = { category: v.category, family: v.family, source: 'verdict', confidence: null };
      return out;
    }
    const confidence = v.confidence ?? null;
    if (isProhibited(v.category)) out.modelProhibited = { category: v.category, confidence };
    else if (isAllowed(v.category)) {
      if (confidence !== null && confidence >= threshold) out.model = { category: v.category, family: v.family, source: 'model', confidence };
      else out.modelWeak = { category: v.category, family: v.family, confidence };
    }
    return out;
  };

  /** The allowed category / family most often named by name / path signatures on the members and their binary. */
  const kbClaim = (members: readonly ProcessFacts[]): TriageClaim | null => mostNamed(members, (p) => index.clueFor(p), 'kb');
  /** The same over content-claim signatures (build info, crates, embedded strings of the binary). */
  const contentClaim = (members: readonly ProcessFacts[]): TriageClaim | null => mostNamed(members, (p) => index.contentFor(p), 'content');

  const mostNamed = (members: readonly ProcessFacts[], evidenceOf: (p: ProcessFacts) => Evidence[], source: 'kb' | 'content'): TriageClaim | null => {
    const tally = new Map<string, { category: string; family: string | null; count: number }>();
    for (const p of members) {
      for (const e of evidenceOf(p)) {
        const key = `${e.category}\0${e.family ?? ''}`;
        const entry = tally.get(key) ?? { category: e.category, family: e.family, count: 0 };
        entry.count += 1;
        tally.set(key, entry);
      }
    }
    const best = [...tally.values()].sort((a, b) => b.count - a.count || Number(b.family !== null) - Number(a.family !== null) || a.category.localeCompare(b.category) || (a.family ?? '').localeCompare(b.family ?? ''))[0];
    return best ? { category: best.category, family: best.family, source, confidence: null } : null;
  };

  const profileOf = (shape: GroupShape, claims: Claims): { claim: TriageClaim | null; id: string; profile: BehaviourProfile } => {
    // The verdict of an interpreter's binary says nothing about the script: its profile stays the interpreter default.
    // Content claims are about the binary like verdicts, so they say nothing about an interpreter's script either.
    const profileClaim = shape.interpreter ? (claims.model ?? claims.kb) : (claims.verdict ?? claims.model ?? claims.content ?? claims.kb);
    const baseKind: ProfileKind = shape.interpreter ? 'interpreter' : 'native';
    const kind: ProfileKind = !shape.interpreter && claims.verdict !== null && profileClaim === claims.verdict ? 'identity' : baseKind;
    // A model claim without a family borrows the one a name clue found in the same category.
    const family = profileClaim?.family ?? (claims.kb && claims.kb.category === profileClaim?.category ? claims.kb.family : null);
    const resolved = resolveProfile({ behaviour }, { family, category: profileClaim?.category ?? null }, kind);
    let profile = resolved.profile;
    if (profileClaim?.source === 'kb') {
      const base = behaviour.defaults[baseKind];
      profile = { ...profile, outboundPorts: base.outboundPorts, inbound: base.inbound };
    } else if (profileClaim && profileClaim.family === null && family !== null) {
      // The family came from a name: it lends only where the program may listen and how many peers it may have; outbound ports and
      // inbound stay those of the claim's own category.
      const own = resolveProfile({ behaviour }, { family: null, category: profileClaim.category }, kind).profile;
      profile = { ...profile, outboundPorts: own.outboundPorts, inbound: own.inbound };
    }
    return { claim: profileClaim ?? claims.verdict, id: resolved.id, profile };
  };

  const analyze = (shape: GroupShape): TriageAnalysis => {
    const claims = claimsOf(shape);
    const { claim, id: profileId, profile } = profileOf(shape, claims);
    const perProcess = new Map<ProcessFacts, TriageFlag[]>();
    for (const p of shape.members) {
      const flags = processFlags(p, profile, flagContext);
      if (flags.length > 0) perProcess.set(p, flags);
    }
    const binaryFlags = [...packedFlag(shape.binary)];
    if (claims.modelProhibited) {
      const { category, confidence } = claims.modelProhibited;
      binaryFlags.push({ kind: TriageFlagKind.ModelProhibited, workload: null, pid: null, detail: `模型判断为禁止类别：${categoryName(category)}${confidence === null ? '' : `（${confidence.toFixed(2)}）`}` });
    }
    const flags = mergeFlags([...binaryFlags, ...[...perProcess.values()].flat()]);
    const workloads = new Set(shape.members.map((p) => p.workload));
    const flaggedWorkloads = (binaryFlags.length > 0 ? [...workloads] : [...new Set(flags.map((f) => f.workload).filter((w): w is string => w !== null))]).sort();
    const quiet = isQuiet(shape.members);
    const decidedClaim = claims.verdict ?? claims.model ?? claims.content;
    let status: TriageStatus = TriageStatus.Unclaimed;
    if (flags.length > 0) status = TriageStatus.Flagged;
    else if (quiet) status = TriageStatus.Auto;
    else if (!shape.noHash && (shape.interpreter || decidedClaim !== null)) status = TriageStatus.Auto;
    return {
      triage: {
        status,
        claim,
        quiet,
        profile: profileId,
        clues: cluesOf(shape, claims, quiet),
        flags: flags.slice(0, MAX_FLAGS),
        flaggedWorkloads,
      },
      flaggedMembers: new Set(perProcess.keys()),
    };
  };

  const verdictClue = (shape: GroupShape, claim: TriageClaim): string => {
    const by = shape.sha256 === null ? undefined : verdicts.get(shape.sha256)?.by;
    const what = `${categoryName(claim.category)}${claim.family ? ` / ${claim.family}` : ''}`;
    return by === VerdictBy.Image ? `平台镜像中的程序（${what}）` : `管理员已判定：${what}`;
  };

  const cluesOf = (shape: GroupShape, claims: Claims, quiet: boolean): string[] => {
    const out: string[] = [];
    if (claims.verdict) out.push(verdictClue(shape, claims.verdict));
    const model = claims.model ?? claims.modelWeak;
    if (model) {
      const conf = model.confidence === null ? '' : model.confidence.toFixed(2);
      out.push(`模型判断：${categoryName(model.category)}${model.family ? ` / ${model.family}` : ''}（${conf}${claims.model ? '' : '，不足以采信'}）`);
    }
    if (claims.content) {
      const name = claims.content.family === null ? undefined : loaded?.families.get(claims.content.family)?.name;
      out.push(`二进制内容符合 ${name ?? categoryName(claims.content.category)}（构建信息 / 依赖 / 内嵌字符串）`);
    }
    if (claims.kb) {
      const name = claims.kb.family === null ? undefined : loaded?.families.get(claims.kb.family)?.name;
      out.push(`名称或路径符合 ${name ?? categoryName(claims.kb.category)}（线索，不能单独作为依据）`);
    }
    out.push(...launchClues(shape.members));
    out.push(...networkClues(shape.members, quiet, flagContext));
    return out.slice(0, MAX_CLUES);
  };

  return { analyze };
}

/** One flag per (kind, workload): the lowest pid; binary-level flags first, then by workload. */
function mergeFlags(flags: readonly TriageFlag[]): TriageFlag[] {
  const best = new Map<string, TriageFlag>();
  for (const f of flags) {
    const key = `${f.kind}\0${f.workload ?? ''}`;
    const current = best.get(key);
    if (!current || (f.pid ?? 0) < (current.pid ?? 0)) best.set(key, f);
  }
  return [...best.values()].sort((a, b) => Number(a.workload !== null) - Number(b.workload !== null) || (a.workload ?? '').localeCompare(b.workload ?? '') || a.kind.localeCompare(b.kind));
}

function launchClues(members: readonly ProcessFacts[]): string[] {
  const out: string[] = [];
  if (members.some((p) => p.ancestry.includes('sshd'))) out.push('由 SSH 会话启动');
  const unit = members.map((p) => p.launch?.service).find((s): s is string => typeof s === 'string');
  if (unit) out.push(`常驻服务 ${unit.slice(0, 60)}`);
  if (members.some((p) => p.launch?.nestedDocker || p.ancestry.some((a) => a.startsWith('containerd-shim')))) out.push('嵌套 Docker 容器');
  if (members.some((p) => p.ancestry.some((a) => a.startsWith('tmux') || a.startsWith('screen')))) out.push('tmux / screen 会话');
  return out;
}

const INBOUND_CLUE: Record<Exclude<PeerClass, 'loopback'>, string> = {
  own: '入站来自本人的其他容器',
  other_user: '入站来自其他用户的容器',
  platform: '入站来自平台',
  internal: '入站来自内部网络',
  external: '入站来自外部地址',
};

function networkClues(members: readonly ProcessFacts[], quiet: boolean, ctx: FlagContext): string[] {
  if (quiet) return ['仅回环，无对外网络'];
  const out: string[] = [];
  const byPort = new Map<string, { count: number; peers: Set<string> }>();
  const listening = new Set<string>();
  const inbound = new Set<string>();
  for (const p of members) {
    for (const l of p.listening) if (!isLoopback(normalizeAddress(l.address))) listening.add(`${normalizeAddress(l.address)}:${l.port}`);
    for (const r of p.remotes) {
      const peerClass = classifyPeer(r.address, p.workload, ctx);
      if (peerClass === 'loopback') continue;
      if (r.inbound === true) {
        inbound.add(INBOUND_CLUE[peerClass]);
        continue;
      }
      if (peerClass !== 'external' && peerClass !== 'other_user') continue;
      const key = `${r.port}/${r.protocol}`;
      const entry = byPort.get(key) ?? { count: 0, peers: new Set<string>() };
      entry.count += 1;
      entry.peers.add(normalizeAddress(r.address));
      byPort.set(key, entry);
    }
  }
  const ports = [...byPort].sort((a, b) => b[1].count - a[1].count || a[0].localeCompare(b[0])).slice(0, MAX_LISTED);
  for (const [port, e] of ports) out.push(`出站 ${port} ×${e.count}（${e.peers.size} 个对端）`);
  if (listening.size > 0) out.push(`监听 ${[...listening].sort().slice(0, MAX_LISTED).join('、')}`);
  out.push(...[...inbound].sort());
  if (out.length === 0) out.push('仅与本人的其他容器通信');
  return out;
}
