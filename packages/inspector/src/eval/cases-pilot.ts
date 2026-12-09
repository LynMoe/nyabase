import { z } from 'zod';
import type { KnowledgeBase } from '../kb/format.js';
import { groupCase } from '../llm/bundle.js';
import type { EvalCase } from '../llm/contract.js';
import type { UndecidedGroup } from '../pipeline/groups.js';

/*
 * Pilot cases: a human labelled groups of an `analyze` report. FILE is JSONL,
 * `{ key, category, family, note }`, `key` being the group key from report.json.
 * The case bundle is exactly the one `investigate` builds for that group, so eval measures
 * the real thing.
 */

const zLabel = z.object({
  key: z.string(),
  category: z.string(),
  family: z.string().nullable().default(null),
  note: z.string().default(''),
});

export function casesFromReport(groups: readonly UndecidedGroup[], labelsText: string, kb: KnowledgeBase, source = 'labels'): EvalCase[] {
  const byKey = new Map(groups.map((g) => [g.key, g]));
  const categories = new Set([...kb.categories.map((c) => c.id), 'benign', 'unknown']);
  const families = new Map(kb.families.map((f) => [f.id, f.category]));
  const cases: EvalCase[] = [];
  labelsText.split('\n').forEach((line, index) => {
    if (line.trim() === '') return;
    const at = `${source}:${index + 1}`;
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      throw new Error(`${at}: not JSON`);
    }
    const parsed = zLabel.safeParse(raw);
    if (!parsed.success) throw new Error(`${at}: ${parsed.error.issues[0]?.message ?? 'invalid label'}`);
    const label = parsed.data;
    const group = byKey.get(label.key);
    if (!group) throw new Error(`${at}: no undecided group ${label.key} in the report`);
    if (!categories.has(label.category)) throw new Error(`${at}: unknown category ${label.category}`);
    if (label.family !== null && families.get(label.family) !== label.category) throw new Error(`${at}: family ${label.family} is not a ${label.category} family in the KB`);
    const { bundle, context } = groupCase(group);
    cases.push({
      id: `pilot-${label.key}`,
      origin: `pilot: ${label.note || label.key}`,
      label: { category: label.category, family: label.family, by: 'human' },
      bundle: bundle as unknown as Record<string, unknown>,
      context,
    });
  });
  return cases;
}
