import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import {
  zBehaviourConfig,
  zKbCategory,
  zKbEndpoint,
  zKbFamily,
  zKbSignature,
  type BehaviourConfig,
  type KbCategory,
  type KbEndpoint,
  type KbFamily,
  type KbSignature,
  type KnowledgeBase,
  type SignatureKind,
} from './format.js';
import { behaviourProblems } from './behaviour.js';

/** A knowledge base with the lookups the pipeline needs. */
export interface LoadedKb {
  kb: KnowledgeBase;
  categories: Map<string, KbCategory>;
  families: Map<string, KbFamily>;
  signatures: Map<string, KbSignature>;
  /** Enabled signatures by kind. */
  byKind: Map<SignatureKind, KbSignature[]>;
}

export class KbLoadError extends Error {
  constructor(readonly problems: string[]) {
    super(`knowledge base is invalid:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
  }
}

function listFiles(dir: string, extension: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.endsWith(extension)).sort().map((f) => join(dir, f));
}

function parseList<T extends z.ZodType>(file: string, text: string, schema: T, problems: string[]): Array<z.infer<T>> {
  let doc: unknown;
  try {
    doc = parseYaml(text);
  } catch (error) {
    problems.push(`${file}: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`);
    return [];
  }
  if (doc === null || doc === undefined) return [];
  if (!Array.isArray(doc)) {
    problems.push(`${file}: top level must be a list`);
    return [];
  }
  const out: Array<z.infer<T>> = [];
  doc.forEach((item: unknown, index) => {
    const parsed = schema.safeParse(item);
    if (parsed.success) out.push(parsed.data);
    else {
      const id = typeof (item as { id?: unknown } | null)?.id === 'string' ? (item as { id: string }).id : `#${index}`;
      problems.push(`${file} [${id}]: ${parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ')}`);
    }
  });
  return out;
}

function duplicates(ids: string[]): string[] {
  const seen = new Set<string>();
  const dup = new Set<string>();
  for (const id of ids) (seen.has(id) ? dup : seen).add(id);
  return [...dup];
}

/** Reads a seed directory without resolving references; schema and duplicate-id problems are returned, not thrown. */
export function readKbDir(dir: string): { kb: KnowledgeBase; problems: string[] } {
  const problems: string[] = [];
  const hash = createHash('sha256');
  const read = (file: string): string => {
    const text = readFileSync(file, 'utf8');
    hash.update(`${file.slice(dir.length)}\0${text}\0`);
    return text;
  };
  const one = <T extends z.ZodType>(name: string, schema: T): Array<z.infer<T>> => {
    const file = join(dir, name);
    return existsSync(file) ? parseList(name, read(file), schema, problems) : [];
  };
  const categories = one('categories.yaml', zKbCategory);
  const families = one('families.yaml', zKbFamily);
  const endpoints: KbEndpoint[] = one('endpoints.yaml', zKbEndpoint);
  const signatures: KbSignature[] = [];
  for (const file of listFiles(join(dir, 'signatures'), '.yaml')) {
    signatures.push(...parseList(`signatures/${file.slice(file.lastIndexOf('/') + 1)}`, read(file), zKbSignature, problems));
  }
  let behaviour: BehaviourConfig | undefined;
  const behaviourFile = join(dir, 'behaviour.yaml');
  if (existsSync(behaviourFile)) {
    try {
      const parsed = zBehaviourConfig.safeParse(parseYaml(read(behaviourFile)));
      if (parsed.success) behaviour = parsed.data;
      else problems.push(...parsed.error.issues.map((i) => `behaviour.yaml: ${i.path.join('.') || '(root)'}: ${i.message}`));
    } catch (error) {
      problems.push(`behaviour.yaml: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`);
    }
  }
  const yara: Record<string, string> = {};
  for (const file of listFiles(join(dir, 'yara'), '.yar')) yara[file.slice(file.lastIndexOf('/') + 1)] = read(file);

  for (const id of duplicates(categories.map((c) => c.id))) problems.push(`duplicate category id ${id}`);
  for (const id of duplicates(families.map((f) => f.id))) problems.push(`duplicate family id ${id}`);
  for (const id of duplicates(signatures.map((s) => s.id))) problems.push(`duplicate signature id ${id}`);
  return { kb: { version: hash.digest('hex').slice(0, 16), categories, families, signatures, endpoints, yara, ...(behaviour ? { behaviour } : {}) }, problems };
}

/** Category and family references that do not resolve. */
export function referenceProblems(kb: KnowledgeBase): string[] {
  const categories = new Set(kb.categories.map((c) => c.id));
  const families = new Set(kb.families.map((f) => f.id));
  const problems: string[] = [];
  for (const f of kb.families) {
    if (!categories.has(f.category)) problems.push(`family ${f.id}: unknown category ${f.category}`);
  }
  for (const s of kb.signatures) {
    if (s.family !== null && !families.has(s.family)) problems.push(`signature ${s.id}: unknown family ${s.family}`);
    if (s.category !== null && !categories.has(s.category)) problems.push(`signature ${s.id}: unknown category ${s.category}`);
  }
  kb.endpoints.forEach((e, index) => {
    if (e.family !== null && !families.has(e.family)) problems.push(`endpoint #${index} ${e.value}: unknown family ${e.family}`);
    if (e.category !== null && !categories.has(e.category)) problems.push(`endpoint #${index} ${e.value}: unknown category ${e.category}`);
  });
  return [...problems, ...behaviourProblems(kb)];
}

/** Indexes an in-memory knowledge base (the same code serves the seed and a database copy). */
export function indexKb(kb: KnowledgeBase): LoadedKb {
  const byKind = new Map<SignatureKind, KbSignature[]>();
  for (const s of kb.signatures) {
    if (!s.enabled) continue;
    const list = byKind.get(s.kind) ?? [];
    list.push(s);
    byKind.set(s.kind, list);
  }
  return {
    kb,
    categories: new Map(kb.categories.map((c) => [c.id, c])),
    families: new Map(kb.families.map((f) => [f.id, f])),
    signatures: new Map(kb.signatures.map((s) => [s.id, s])),
    byKind,
  };
}

/** Loads and validates a seed directory; throws KbLoadError listing every problem found. */
export function loadKb(dir: string): LoadedKb {
  const { kb, problems } = readKbDir(dir);
  const all = [...problems, ...referenceProblems(kb)];
  if (all.length > 0) throw new KbLoadError(all);
  return indexKb(kb);
}

/** The category a signature (or endpoint) contributes to: its own, else its family's. */
export function categoryOf(loaded: LoadedKb, item: { family: string | null; category: string | null }): string | null {
  if (item.category !== null) return item.category;
  return item.family === null ? null : (loaded.families.get(item.family)?.category ?? null);
}
