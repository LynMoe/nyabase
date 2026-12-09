import type { LoadedKb } from '../kb/load.js';
import type { BinaryVerdict } from '../kb/verdicts.js';
import { EvidenceGrade, GRADE_ORDER, isIdentityBacked, type Evidence, type Finding } from '../model/evidence.js';
import type { ProcessFacts } from '../model/facts.js';
import { SubjectKind, processKey, subjectId, type SubjectRef } from '../model/subjects.js';
import type { InspectionHost } from '@nyabase/common';
import type { Extraction } from './extract.js';
import type { FuseResult } from './fuse.js';
import { buildGroups, type ReportEvidence, type UndecidedGroup } from './groups.js';
import { decidedByVerdict } from './verdict-evidence.js';
import { TriageStatus, type PeerDirectory } from './triage-types.js';

export interface ReportFinding {
  subject: SubjectRef & { label: string };
  category: string;
  categoryName: string;
  disposition: string;
  family: string | null;
  grade: EvidenceGrade;
  allowed: boolean;
  evidence: ReportEvidence[];
}

export interface Report {
  generatedAt: string;
  kbVersion: string;
  host: { hostname: string; takenAt: string } | null;
  counts: {
    workloads: number;
    processes: number;
    hostProcesses: number;
    netns: number;
    endpoints: number;
    evidence: number;
    voidedEvidence: number;
    findings: Record<EvidenceGrade, number>;
    /** Undecided binary groups, and the processes in them. */
    undecided: number;
    undecidedProcesses: number;
    undecidedWorthALook: number;
    /** Undecided groups by triage status: auto (no person needed), unclaimed (nothing says what it is yet), flagged (a case for a person). */
    triage: Record<TriageStatus, number>;
    missingFacts: number;
  };
  workloads: Array<{
    id: string;
    name: string | null;
    owner: string | null;
    processes: number;
    findings: ReportFinding[];
  }>;
  /** Undecided processes grouped per binary (see groups.ts), worst first. */
  undecided: UndecidedGroup[];
  /** Executables running in workloads without static facts yet (for the artifact fetch step). */
  missingFacts: string[];
}

function labelOf(subject: SubjectRef, processes: Map<string, ProcessFacts>): string {
  if (subject.kind === SubjectKind.Process) {
    const p = processes.get(subject.key);
    return p ? `${p.comm} (pid ${p.pid})` : subject.key;
  }
  if (subject.kind === SubjectKind.Binary) return `binary ${subject.key.slice(0, 12)}`;
  return subject.kind === SubjectKind.Netns ? `netns ${subject.key.slice(subject.key.lastIndexOf(':') + 1)}` : subject.key;
}

/**
 * Only a prohibited finding, or an allowed one backed by content identity (an adjudicated sha256),
 * settles a process. Allowed-but-grey findings read names and paths only (a tool renamed `rclone`,
 * a path under ~/.vscode/cli/servers/): they stay on the list for a look.
 */
function decidesProcess(f: Finding): boolean {
  return !f.allowed || f.evidence.some(isIdentityBacked);
}

export function buildReport(input: {
  loaded: LoadedKb;
  extraction: Extraction;
  evidence: Evidence[];
  fused: FuseResult;
  host: InspectionHost | null;
  verdicts?: ReadonlyMap<string, BinaryVerdict>;
  takenAt: string | null;
  now: Date;
  peers?: PeerDirectory;
  triageModelConfidence?: number;
}): Report {
  const { loaded, extraction, fused } = input;
  const processByKey = new Map(extraction.processes.map((p) => [processKey(p.workload, p.pid, p.startTicks), p]));
  const toFinding = (f: Finding): ReportFinding => {
    const meta = loaded.categories.get(f.category);
    return {
      subject: { ...f.subject, label: labelOf(f.subject, processByKey) },
      category: f.category,
      categoryName: meta?.name ?? f.category,
      disposition: meta?.defaultDisposition ?? 'record',
      family: f.family,
      grade: f.grade,
      allowed: f.allowed,
      evidence: f.evidence.map((e) => ({ id: e.id, category: e.category, source: e.source, grade: e.grade, producer: e.producer, detail: e.detail })),
    };
  };
  const findingsByWorkload = new Map<string, ReportFinding[]>();
  const decided = new Set<string>();
  const weakByProcess = new Map<string, ReportEvidence[]>();
  const counts: Record<EvidenceGrade, number> = { definite: 0, strong: 0, weak: 0 };
  for (const f of fused.findings) {
    counts[f.grade] += 1;
    findingsByWorkload.set(f.workload, [...(findingsByWorkload.get(f.workload) ?? []), toFinding(f)]);
    const id = subjectId(f.subject);
    if (f.subject.kind !== SubjectKind.Process) continue;
    if (GRADE_ORDER[f.grade] >= GRADE_ORDER[EvidenceGrade.Strong] && decidesProcess(f)) decided.add(id);
    else {
      const list = weakByProcess.get(id) ?? [];
      for (const e of f.evidence) list.push({ id: e.id, category: e.category, source: e.source, grade: e.grade, producer: e.producer, detail: e.detail });
      weakByProcess.set(id, list);
    }
  }

  const verdicts = input.verdicts ?? new Map<string, BinaryVerdict>();
  const open = extraction.processes.filter((p) => {
    const id = `${SubjectKind.Process}:${processKey(p.workload, p.pid, p.startTicks)}`;
    return !decided.has(id) && !decidedByVerdict(verdicts, p);
  });
  const undecided = buildGroups({
    processes: open,
    weakEvidenceOf: (p) => weakByProcess.get(`${SubjectKind.Process}:${processKey(p.workload, p.pid, p.startTicks)}`) ?? [],
    binaries: extraction.binaries,
    netns: extraction.netns,
    isAllowed: (category) => loaded.categories.get(category)?.allowed ?? false,
    triage: {
      loaded,
      evidence: input.evidence,
      verdicts,
      owners: new Map(extraction.workloads.map((w) => [w.id, w.owner])),
      peers: input.peers,
      modelConfidence: input.triageModelConfidence,
    },
    decidedOf: (workload) => (findingsByWorkload.get(workload) ?? [])
      .filter((f) => !f.allowed && GRADE_ORDER[f.grade] >= GRADE_ORDER[EvidenceGrade.Strong])
      .map((f) => ({
        workload,
        subjectKind: f.subject.kind,
        subjectLabel: f.subject.label,
        category: f.category,
        family: f.family,
        grade: f.grade,
      })),
  });

  const processesOf = new Map<string, number>();
  for (const p of extraction.processes) processesOf.set(p.workload, (processesOf.get(p.workload) ?? 0) + 1);
  return {
    generatedAt: input.now.toISOString(),
    kbVersion: loaded.kb.version,
    host: input.host && input.takenAt ? { hostname: input.host.hostname, takenAt: input.takenAt } : null,
    counts: {
      workloads: extraction.workloads.length,
      processes: extraction.processes.length,
      hostProcesses: extraction.hostProcesses,
      netns: extraction.netns.length,
      endpoints: extraction.endpoints.length,
      evidence: input.evidence.length,
      voidedEvidence: fused.voided.length,
      findings: counts,
      undecided: undecided.length,
      undecidedProcesses: open.length,
      undecidedWorthALook: undecided.filter((u) => u.score > 0).length,
      triage: {
        auto: undecided.filter((u) => u.triage.status === TriageStatus.Auto).length,
        unclaimed: undecided.filter((u) => u.triage.status === TriageStatus.Unclaimed).length,
        flagged: undecided.filter((u) => u.triage.status === TriageStatus.Flagged).length,
      },
      missingFacts: extraction.missingFacts.length,
    },
    workloads: extraction.workloads.map((w) => ({
      id: w.id,
      name: w.name,
      owner: w.owner,
      processes: processesOf.get(w.id) ?? 0,
      findings: findingsByWorkload.get(w.id) ?? [],
    })),
    undecided,
    missingFacts: extraction.missingFacts,
  };
}

const MAX_UNDECIDED_LISTED = 100;

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** Markdown for humans: findings per workload (worst first), then the processes left for investigation. */
export function renderMarkdown(report: Report): string {
  const lines: string[] = ['# 容器巡查报告', ''];
  const c = report.counts;
  lines.push(
    `- 知识库版本: \`${report.kbVersion}\`${report.host ? `；主机 ${report.host.hostname}，采样 ${report.host.takenAt}` : ''}`,
    `- 工作负载 ${c.workloads} 个，进程 ${c.processes} 个（宿主进程 ${c.hostProcesses} 个未计入），网络命名空间 ${c.netns} 个，远端 ${c.endpoints} 个`,
    `- 证据 ${c.evidence} 条（被允许类别冲抵 ${c.voidedEvidence} 条）；发现：definite ${c.findings.definite}，strong ${c.findings.strong}，weak ${c.findings.weak}`,
    `- 未定论：${c.undecided} 个二进制（${c.undecidedProcesses} 个进程），其中值得看的 ${c.undecidedWorthALook} 个；缺少静态事实的可执行文件 ${c.missingFacts} 个`,
    `- 自动归类：${c.triage.auto} 组自动归类，${c.triage.unclaimed} 组尚无依据，${c.triage.flagged} 组有红旗需要人工分诊`,
    '',
  );
  const ordered = [...report.workloads].sort((a, b) => worst(b) - worst(a) || a.id.localeCompare(b.id));
  for (const w of ordered) {
    lines.push(`## ${w.id}${w.name ? ` ${w.name}` : ''}${w.owner ? ` (所有者 ${w.owner})` : ''}`, '', `${w.processes} 个进程`, '');
    if (w.findings.length === 0) {
      lines.push('没有发现。', '');
      continue;
    }
    for (const f of [...w.findings].sort((a, b) => GRADE_ORDER[b.grade] - GRADE_ORDER[a.grade])) {
      lines.push(`### ${f.grade} · ${f.categoryName}${f.family ? ` / ${f.family}` : ''} · ${f.subject.label}${f.allowed ? ' · 允许' : ''}（${f.disposition}）`, '');
      for (const e of f.evidence) lines.push(`- [${e.grade}/${e.source}] ${e.detail} (\`${e.producer}\`)`);
      lines.push('');
    }
  }
  lines.push('## 未定论的二进制（待模型调查）', '');
  const worth = report.undecided.filter((u) => u.score > 0);
  if (worth.length === 0) lines.push('没有。', '');
  for (const g of worth.slice(0, MAX_UNDECIDED_LISTED)) lines.push(...renderGroup(g));
  if (worth.length > MAX_UNDECIDED_LISTED) lines.push(`- … 另有 ${worth.length - MAX_UNDECIDED_LISTED} 组`);
  lines.push('', `另有 ${c.undecided - worth.length} 组没有任何异常迹象，完整列表见 report.json。`, '');
  return lines.join('\n');
}

function binarySummary(g: UndecidedGroup): string {
  const b = g.binary;
  if (!b) return g.noHash ? '没有 exe 哈希（按路径分组）' : '没有静态事实';
  const parts = [b.magic.split(',')[0] ?? b.format, `${Math.round(b.size / 1024)} KiB`];
  if (b.goBuildInfo) parts.push(`go ${b.goBuildInfo.path || b.goBuildInfo.mainModule}`);
  if (b.packer.upx) parts.push('UPX');
  if (b.yara.length > 0) parts.push(`yara ${b.yara.join(',')}`);
  return parts.join('；');
}

const TRIAGE_LABEL: Record<TriageStatus, string> = { auto: '自动归类', unclaimed: '尚无依据', flagged: '待人工分诊（有红旗）' };

function renderGroup(g: UndecidedGroup): string[] {
  const head = `- **${g.score}** \`${g.key.slice(0, 20)}\` · ${g.exePaths.join(', ') || '(无路径)'}${g.interpreter ? ' · 解释器' : ''} · ${g.processCount} 个进程 / ${g.workloadCount} 个工作负载`;
  const lines = [head, `  - 分诊：${TRIAGE_LABEL[g.triage.status]}（画像 ${g.triage.profile}）`, `  - 二进制：${binarySummary(g)}`];
  for (const flag of g.triage.flags.slice(0, 6)) lines.push(`  - 红旗 ${flag.kind}${flag.workload ? ` · ${flag.workload}` : ''}：${clip(flag.detail, 140)}`);
  if (g.triage.clues.length > 0) lines.push(`  - 线索：${g.triage.clues.map((c) => clip(c, 80)).join('；')}`);
  if (g.reasons.length > 0) lines.push(`  - 迹象：${g.reasons.join('；')}`);
  for (const e of g.weakEvidence.slice(0, 5)) lines.push(`  - [weak/${e.source}] ${e.category}: ${clip(e.detail, 120)}`);
  for (const p of g.representatives) {
    const remotes = p.remotes.slice(0, 3).map((r) => `${r.address}:${r.port}`).join(' ');
    const listening = p.listening.slice(0, 3).map((l) => `${l.protocol}/${l.port}`).join(' ');
    lines.push(`  - ${p.workload} · ${p.comm} · \`${clip(p.argv.join(' '), 140)}\`${remotes ? ` · → ${remotes}` : ''}${listening ? ` · 监听 ${listening}` : ''}`);
  }
  return lines;
}

function worst(w: Report['workloads'][number]): number {
  return Math.max(0, ...w.findings.filter((f) => !f.allowed).map((f) => GRADE_ORDER[f.grade]));
}
