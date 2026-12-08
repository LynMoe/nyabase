import type { LoadedKb } from '../kb/load.js';
import { EvidenceGrade, GRADE_ORDER, type Evidence, type Finding } from '../model/evidence.js';
import type { ProcessFacts } from '../model/facts.js';
import { SubjectKind, processKey, subjectId, type SubjectRef } from '../model/subjects.js';
import type { InspectionHost } from '@nyabase/common';
import type { Extraction } from './extract.js';
import type { FuseResult } from './fuse.js';

export interface ReportEvidence {
  id: string;
  source: string;
  grade: EvidenceGrade;
  producer: string;
  detail: string;
}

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

export interface UndecidedProcess {
  workload: string;
  key: string;
  pid: number;
  startTicks: string;
  comm: string;
  argv: string[];
  exePath: string | null;
  exeSha256: string | null;
  /** Rough "worth a look" score; 0 means nothing stands out. */
  score: number;
  reasons: string[];
  /** Categories of weak findings on it. */
  weakCategories: string[];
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
    undecided: number;
    undecidedWorthALook: number;
    missingFacts: number;
  };
  workloads: Array<{
    id: string;
    name: string | null;
    owner: string | null;
    processes: number;
    findings: ReportFinding[];
  }>;
  undecided: UndecidedProcess[];
  /** Executables running in workloads without static facts yet (for the artifact fetch step). */
  missingFacts: string[];
}

const LOOPBACK = /^(127\.|::1$)/;

function undecidedScore(p: ProcessFacts, weak: string[]): { score: number; reasons: string[] } {
  const reasons: string[] = [];
  let score = 0;
  const add = (points: number, reason: string): void => {
    score += points;
    reasons.push(reason);
  };
  if (weak.length > 0) add(3 * weak.length, `weak evidence: ${weak.join(', ')}`);
  if (p.exeMemfd) add(3, 'runs from memfd');
  if (p.exeDeleted) add(3, 'executable deleted');
  const publicRemotes = p.remotes.filter((r) => !LOOPBACK.test(r.address));
  if (publicRemotes.length > 0) add(2, `${publicRemotes.length} remote connection(s)`);
  const exposed = p.listening.filter((l) => !LOOPBACK.test(l.address));
  if (exposed.length > 0) add(1, `listening on ${exposed.map((l) => `${l.protocol}/${l.port}`).join(', ')}`);
  if (p.cpuSeconds >= 3600) add(1, `${Math.round(p.cpuSeconds / 3600)} h CPU`);
  return { score, reasons };
}

function labelOf(subject: SubjectRef, processes: Map<string, ProcessFacts>): string {
  if (subject.kind === SubjectKind.Process) {
    const p = processes.get(subject.key);
    return p ? `${p.comm} (pid ${p.pid})` : subject.key;
  }
  return subject.kind === SubjectKind.Netns ? `netns ${subject.key.slice(subject.key.lastIndexOf(':') + 1)}` : subject.key;
}

export function buildReport(input: {
  loaded: LoadedKb;
  extraction: Extraction;
  evidence: Evidence[];
  fused: FuseResult;
  host: InspectionHost | null;
  takenAt: string | null;
  now: Date;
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
      evidence: f.evidence.map((e) => ({ id: e.id, source: e.source, grade: e.grade, producer: e.producer, detail: e.detail })),
    };
  };
  const findingsByWorkload = new Map<string, ReportFinding[]>();
  const decided = new Set<string>();
  const weakByProcess = new Map<string, string[]>();
  const counts: Record<EvidenceGrade, number> = { definite: 0, strong: 0, weak: 0 };
  for (const f of fused.findings) {
    counts[f.grade] += 1;
    findingsByWorkload.set(f.workload, [...(findingsByWorkload.get(f.workload) ?? []), toFinding(f)]);
    const id = subjectId(f.subject);
    if (GRADE_ORDER[f.grade] >= GRADE_ORDER[EvidenceGrade.Strong]) decided.add(id);
    else weakByProcess.set(id, [...(weakByProcess.get(id) ?? []), f.category]);
  }

  const undecided: UndecidedProcess[] = [];
  for (const p of extraction.processes) {
    const key = processKey(p.workload, p.pid, p.startTicks);
    if (decided.has(`${SubjectKind.Process}:${key}`)) continue;
    const weak = weakByProcess.get(`${SubjectKind.Process}:${key}`) ?? [];
    const { score, reasons } = undecidedScore(p, weak);
    undecided.push({
      workload: p.workload,
      key,
      pid: p.pid,
      startTicks: p.startTicks,
      comm: p.comm,
      argv: p.argv.slice(0, 32),
      exePath: p.exePath,
      exeSha256: p.exeSha256,
      score,
      reasons,
      weakCategories: weak,
    });
  }
  undecided.sort((a, b) => b.score - a.score || a.workload.localeCompare(b.workload) || a.pid - b.pid);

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
      undecidedWorthALook: undecided.filter((u) => u.score > 0).length,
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
    `- 未定论进程 ${c.undecided} 个（其中值得看的 ${c.undecidedWorthALook} 个）；缺少静态事实的可执行文件 ${c.missingFacts} 个`,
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
  lines.push('## 未定论进程（待模型调查）', '');
  const worth = report.undecided.filter((u) => u.score > 0);
  if (worth.length === 0) lines.push('没有。', '');
  for (const u of worth.slice(0, MAX_UNDECIDED_LISTED)) {
    lines.push(`- ${u.workload} · ${u.comm} (pid ${u.pid}) · ${u.reasons.join('；')} · \`${clip(u.argv.join(' '), 160)}\``);
  }
  if (worth.length > MAX_UNDECIDED_LISTED) lines.push(`- … 另有 ${worth.length - MAX_UNDECIDED_LISTED} 个`);
  lines.push('', `另有 ${c.undecided - worth.length} 个进程没有任何异常迹象，完整列表见 report.json。`, '');
  return lines.join('\n');
}

function worst(w: Report['workloads'][number]): number {
  return Math.max(0, ...w.findings.filter((f) => !f.allowed).map((f) => GRADE_ORDER[f.grade]));
}
