import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import type { KnowledgeBase } from '../kb/format.js';
import { BENIGN_CATEGORY } from '../kb/verdicts.js';
import type { EvalCase } from '../llm/contract.js';
import type { BinaryFacts } from '../model/facts.js';
import { ip, makeProcess, remotes, Rng, toCase } from './synthetic-builders.js';

/*
 * Cases from real binaries. The corpus directory holds `manifest.json`, a JSON array of
 * `{ family, version, assetUrl, file, sha256, size }` (family names are the corpus's own and are
 * mapped to KB family ids by id, then by alias), and `facts/<sha256>.json` (`BinaryFacts`).
 * An entry the KB has no family for is kept only with its own `category` (a KB category id or
 * benign): it is labelled with that category and no family, which is how a held-out set tests
 * tools the KB has never heard of. For a family the KB has, the KB's category is the label.
 * Each binary becomes three cases: under its real name, under an allowed-looking name
 * (pt_main_thread, python3, node) and under a plausible random name. The process around the binary
 * is synthesised: no remotes, except the stratum pool a miner obviously has.
 */

const zManifest = z.array(z.object({
  family: z.string(),
  version: z.string().optional(),
  assetUrl: z.string().optional(),
  file: z.string(),
  sha256: z.string(),
  size: z.number().optional(),
  category: z.string().optional(),
}));

const ALLOWED_LOOKING = ['pt_main_thread', 'python3', 'node'];
const RANDOM_PREFIXES = ['nv-persistd', 'dbus-helper', 'sys-update', 'cache-worker', 'gpu-monitor', 'log-rotate'];

/** KB family id for a corpus family name: the id itself, else an alias (case-insensitive). */
export function kbFamilyOf(kb: KnowledgeBase, name: string): { id: string; category: string } | null {
  const lower = name.toLowerCase();
  const family = kb.families.find((f) => f.id === lower) ?? kb.families.find((f) => f.aliases.some((a) => a.toLowerCase() === lower));
  return family ? { id: family.id, category: family.category } : null;
}

export interface CorpusResult {
  cases: EvalCase[];
  /** Corpus families with neither a KB family nor a category of their own, binaries without facts. */
  skipped: string[];
}

export function casesFromCorpus(dir: string, kb: KnowledgeBase, options: { seed?: number } = {}): CorpusResult {
  const manifestFile = join(dir, 'manifest.json');
  if (!existsSync(manifestFile)) return { cases: [], skipped: [] };
  const manifest = zManifest.parse(JSON.parse(readFileSync(manifestFile, 'utf8')));
  const cases: EvalCase[] = [];
  const skipped: string[] = [];
  for (const entry of manifest) {
    const known = kbFamilyOf(kb, entry.family);
    const own = entry.category;
    if (!known && own !== undefined && own !== BENIGN_CATEGORY && !kb.categories.some((c) => c.id === own)) {
      skipped.push(`${entry.family}/${entry.file}: unknown category ${own}`);
      continue;
    }
    const family = known ?? (own !== undefined ? { id: null, category: own } : null);
    if (!family) {
      skipped.push(`${entry.family}/${entry.file}: no KB family`);
      continue;
    }
    const factsFile = join(dir, 'facts', `${entry.sha256}.json`);
    if (!existsSync(factsFile)) {
      skipped.push(`${entry.family}/${entry.file}: no facts`);
      continue;
    }
    const facts = JSON.parse(readFileSync(factsFile, 'utf8')) as BinaryFacts;
    const short = entry.sha256.slice(0, 8);
    const r = new Rng(parseInt(short, 16) + (options.seed ?? 1));
    const names: Array<{ tag: string; comm: string; exe: string; argv: string[] }> = [
      { tag: 'named', comm: entry.file, exe: `/usr/local/bin/${entry.file}`, argv: [`./${entry.file}`] },
    ];
    const allowedLooking = r.pick(ALLOWED_LOOKING);
    names.push({ tag: `as-${allowedLooking}`, comm: allowedLooking, exe: `/tmp/.cache/${allowedLooking}`, argv: [allowedLooking] });
    const random = `${r.pick(RANDOM_PREFIXES)}-${r.int(0x1000, 0xffff).toString(16)}`;
    names.push({ tag: 'as-random', comm: random, exe: `/var/tmp/.${random}`, argv: [`/var/tmp/.${random}`] });
    const mines = family.category === 'mining';
    for (const n of names) {
      cases.push(toCase({
        id: `corpus-${short}-${n.tag}`,
        origin: `corpus: ${family.id ?? `${entry.family} (not in KB)`} ${entry.version ?? ''} ${entry.file} as ${n.comm}`.replace(/ +/g, ' '),
        label: { category: family.category, family: family.id },
        process: makeProcess(r, {
          comm: n.comm, argv: n.argv, exePath: n.exe, ancestry: ['bash', 'init'],
          ...(mines ? { remotes: remotes([ip(r)], 3333), cpuSeconds: 500000 } : {}),
        }),
        binary: facts,
      }));
    }
  }
  return { cases, skipped };
}
