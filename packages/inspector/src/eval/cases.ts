import { readFileSync } from 'node:fs';
import { z } from 'zod';
import type { KnowledgeBase } from '../kb/format.js';
import type { BinaryFacts, NetnsFacts, ProcessFacts } from '../model/facts.js';
import { zEvalCase } from '../llm/contract.js';
import type { InvestigationContext } from '../llm/tools.js';

/*
 * Eval case file: one `zEvalCase` per JSONL line, plus an optional `context`
 * carrying the facts the investigation tools read. Without a context the
 * tools answer "not found" and the model must rely on the bundle.
 */

export const zCaseContext = z.object({
  processes: z.array(z.custom<ProcessFacts>()).default([]),
  netns: z.array(z.custom<NetnsFacts>()).default([]),
  binaries: z.array(z.custom<BinaryFacts>()).default([]),
});
export type CaseContext = z.infer<typeof zCaseContext>;

export const zEvalCaseFile = zEvalCase.extend({ context: zCaseContext.optional() });
export type EvalCaseFile = z.infer<typeof zEvalCaseFile>;

export function parseCasesJsonl(text: string, source = 'cases'): EvalCaseFile[] {
  const cases: EvalCaseFile[] = [];
  const lines = text.split('\n');
  lines.forEach((line, index) => {
    if (line.trim() === '') return;
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      throw new Error(`${source}:${index + 1}: not JSON`);
    }
    const parsed = zEvalCaseFile.safeParse(raw);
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

export function loadCases(path: string): EvalCaseFile[] {
  return parseCasesJsonl(readFileSync(path, 'utf8'), path);
}

export function serializeCases(cases: EvalCaseFile[]): string {
  return cases.map((c) => JSON.stringify(c)).join('\n') + '\n';
}

export function contextForCase(c: EvalCaseFile, kb: KnowledgeBase, artifactsDir?: string): InvestigationContext {
  const subject = c.bundle.subject as { key?: string } | undefined;
  const workload = subject?.key?.split('/')[0] ?? 'unknown';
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
