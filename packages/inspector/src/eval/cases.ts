import { readFileSync } from 'node:fs';
import type { KnowledgeBase } from '../kb/format.js';
import type { BinaryFacts } from '../model/facts.js';
import { zEvalCase, type EvalCase } from '../llm/contract.js';
import type { InvestigationContext } from '../llm/tools.js';

/** Eval case file: one `zEvalCase` per JSONL line. */

export function parseCasesJsonl(text: string, source = 'cases'): EvalCase[] {
  const cases: EvalCase[] = [];
  const lines = text.split('\n');
  lines.forEach((line, index) => {
    if (line.trim() === '') return;
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      throw new Error(`${source}:${index + 1}: not JSON`);
    }
    const parsed = zEvalCase.safeParse(raw);
    if (!parsed.success) throw new Error(`${source}:${index + 1}: ${parsed.error.issues[0]?.message ?? 'invalid case'}`);
    cases.push(parsed.data);
  });
  const seen = new Set<string>();
  for (const c of cases) {
    if (seen.has(c.id)) throw new Error(`${source}: duplicate case id ${c.id}`);
    seen.add(c.id);
  }
  return cases;
}

export function loadCases(path: string): EvalCase[] {
  return parseCasesJsonl(readFileSync(path, 'utf8'), path);
}

export function serializeCases(cases: EvalCase[]): string {
  return cases.map((c) => JSON.stringify(c)).join('\n') + '\n';
}

export function contextForCase(c: Pick<EvalCase, 'bundle' | 'context'>, kb: KnowledgeBase, artifactsDir?: string): InvestigationContext {
  const subject = c.bundle.subject as { key?: string } | undefined;
  const workload = c.context?.workload ?? subject?.key?.split('/')[0] ?? 'unknown';
  const binaries: Record<string, BinaryFacts> = {};
  for (const b of c.context?.binaries ?? []) binaries[b.sha256] = b;
  return {
    workload,
    processes: c.context?.processes ?? [],
    netns: c.context?.netns ?? [],
    binaries,
    kb,
    ...(artifactsDir ? { artifactsDir } : {}),
  };
}
