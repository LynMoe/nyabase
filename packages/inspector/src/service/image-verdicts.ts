import type { KnowledgeBase } from '../kb/format.js';
import { parseVerdictsJsonl, verdictProblems } from '../kb/verdicts.js';
import type { VerdictStore } from '../store/verdicts.js';

export interface ImportResult {
  lines: number;
  added: number;
  shas: string[];
}

/**
 * Imports `by: "image"` verdict lines (the verdict-store format, kb/verdicts.ts) into the verdicts table.
 * Every line must be an image verdict with a category and family the knowledge base knows; re-importing a
 * file adds nothing. Throws listing the problems, importing nothing.
 */
export async function importImageVerdicts(store: VerdictStore, kb: KnowledgeBase, text: string, source = 'verdicts'): Promise<ImportResult> {
  const verdicts = parseVerdictsJsonl(text, source);
  const problems = [
    ...verdicts.flatMap((v, i) => (v.by === 'image' ? [] : [`${source}: verdict #${i + 1} is by "${v.by}"; only image verdicts are imported`])),
    ...verdictProblems(verdicts, kb),
  ];
  if (problems.length > 0) throw new Error(`${source}:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
  const added = await store.importMany(verdicts);
  return { lines: verdicts.length, added, shas: [...new Set(verdicts.map((v) => v.sha256))] };
}
