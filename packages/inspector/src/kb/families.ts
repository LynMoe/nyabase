import type { KnowledgeBase } from './format.js';

const fold = (s: string) => s.trim().toLowerCase();

/**
 * The KB family a free-text name means: its id or one of its aliases, case-insensitive
 * (a model says "mihomo", the KB calls the family "clash" with "mihomo" as an alias).
 * With `category`, only families of that category count. Null when nothing matches.
 */
export function resolveFamily(kb: Pick<KnowledgeBase, 'families'>, name: string | null, category?: string): string | null {
  if (name === null) return null;
  const wanted = fold(name);
  if (wanted === '') return null;
  const candidates = category === undefined ? kb.families : kb.families.filter((f) => f.category === category);
  return candidates.find((f) => fold(f.id) === wanted)?.id
    ?? candidates.find((f) => f.aliases.some((a) => fold(a) === wanted))?.id
    ?? null;
}
