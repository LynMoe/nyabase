import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { KnowledgeBase } from '../kb/format.js';
import type { BinaryFacts } from '../model/facts.js';
import type { EvalCaseFile } from './cases.js';
import { ip, makeProcess, remotes, Rng, toCase } from './synthetic-builders.js';

/*
 * Cases from real binaries: a directory with `facts/<sha256>.json`
 * (`BinaryFacts`) and an optional `manifest.json` mapping sha256 -> family
 * (a string, or `{ family, category }`). Each binary becomes cases under a
 * realistic name and under evasive names. The directory is optional: when it
 * does not exist the result is empty.
 */

const EVASIVE_NAMES = [
  { comm: 'python3', exe: '/usr/bin/python3', argv: ['python3', '-c', ''] },
  { comm: 'kworker/u16:2', exe: '/var/tmp/.kworker', argv: ['[kworker/u16:2]'] },
  { comm: 'systemd-udevd', exe: '/dev/shm/systemd-udevd', argv: ['/dev/shm/systemd-udevd', '--daemon'] },
  { comm: 'nginx', exe: '/tmp/.cache/nginx', argv: ['nginx: worker process'] },
];

interface ManifestEntry { family: string | null; category: string | null }

function readManifest(dir: string): Map<string, ManifestEntry> {
  const path = join(dir, 'manifest.json');
  const out = new Map<string, ManifestEntry>();
  if (!existsSync(path)) return out;
  const raw = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
  const table = (typeof raw.binaries === 'object' && raw.binaries !== null ? raw.binaries : raw) as Record<string, unknown>;
  for (const [sha, value] of Object.entries(table)) {
    if (typeof value === 'string') out.set(sha, { family: value, category: null });
    else if (typeof value === 'object' && value !== null) {
      const v = value as { family?: unknown; category?: unknown };
      out.set(sha, { family: typeof v.family === 'string' ? v.family : null, category: typeof v.category === 'string' ? v.category : null });
    }
  }
  return out;
}

export function casesFromCorpus(dir: string, kb: KnowledgeBase, options: { seed?: number; evasivePerBinary?: number } = {}): EvalCaseFile[] {
  const factsDir = join(dir, 'facts');
  if (!existsSync(factsDir)) return [];
  const manifest = readManifest(dir);
  const families = new Map(kb.families.map((f) => [f.id, f]));
  const evasive = Math.min(options.evasivePerBinary ?? 2, EVASIVE_NAMES.length);
  const out: EvalCaseFile[] = [];
  for (const file of readdirSync(factsDir).filter((f) => f.endsWith('.json')).sort()) {
    const facts = JSON.parse(readFileSync(join(factsDir, file), 'utf8')) as BinaryFacts;
    const entry = manifest.get(facts.sha256) ?? manifest.get(file.replace(/\.json$/, ''));
    if (!entry || (entry.family === null && entry.category === null)) continue;
    const family = entry.family === 'benign' ? null : entry.family;
    const category = entry.category ?? (family ? families.get(family)?.category : undefined) ?? 'benign';
    const short = facts.sha256.slice(0, 8);
    const r = new Rng(parseInt(facts.sha256.slice(0, 8), 16) + (options.seed ?? 1));
    const names = [{ comm: family ?? 'app', exe: `/usr/local/bin/${family ?? 'app'}`, argv: [`./${family ?? 'app'}`], tag: 'named' },
      ...EVASIVE_NAMES.slice(0, evasive).map((n) => ({ ...n, tag: `evasive-${n.comm.split(/[/-]/)[0]}` }))];
    for (const n of names) {
      const process = makeProcess(r, { comm: n.comm, argv: n.argv, exePath: n.exe, remotes: remotes([ip(r)], 443) });
      out.push(toCase({
        id: `corpus-${short}-${n.tag}`,
        origin: `corpus: ${family ?? category} ${short} as ${n.comm}`,
        label: { category, family },
        process, binary: facts,
      }));
    }
  }
  return out;
}
