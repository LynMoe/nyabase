import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import type { BinaryFacts } from '../model/facts.js';

/** Runtime validation of `BinaryFacts` (model/facts.ts), for facts read from disk or from an analyzer. */
export const zBinaryFacts = z.object({
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  size: z.number(),
  magic: z.string(),
  format: z.enum(['elf', 'script', 'other']),
  elf: z.object({
    machine: z.string(),
    static: z.boolean(),
    stripped: z.boolean(),
    interpreter: z.string().nullable(),
    needed: z.array(z.string()),
    sections: z.array(z.string()),
  }).nullable(),
  goBuildInfo: z.object({
    goVersion: z.string(),
    path: z.string(),
    mainModule: z.string(),
    deps: z.array(z.string()),
    settings: z.record(z.string(), z.string()),
  }).nullable(),
  rustCrates: z.array(z.string()),
  packer: z.object({ upx: z.boolean(), entropy: z.number(), maxSectionEntropy: z.number() }),
  yara: z.array(z.string()),
  tlsh: z.string().nullable(),
  notableStrings: z.array(z.string()),
  incomplete: z.array(z.string().max(64)).max(64).optional(),
}) satisfies z.ZodType<BinaryFacts>;

/**
 * Reads `<dir>/<sha256>.json`: either a bare BinaryFacts document or an
 * analyzer item result `{ ok: true, sha256, facts }`. Files that do not
 * validate are reported, not fatal.
 */
export function loadFactsDir(dir: string): { facts: Map<string, BinaryFacts>; problems: string[] } {
  const facts = new Map<string, BinaryFacts>();
  const problems: string[] = [];
  if (!existsSync(dir)) return { facts, problems: [`${dir}: no such directory`] };
  for (const name of readdirSync(dir).filter((f) => f.endsWith('.json')).sort()) {
    try {
      const doc = JSON.parse(readFileSync(join(dir, name), 'utf8')) as unknown;
      const inner = typeof doc === 'object' && doc !== null && 'facts' in doc ? (doc as { facts: unknown }).facts : doc;
      const parsed = zBinaryFacts.safeParse(inner);
      if (parsed.success) facts.set(parsed.data.sha256, parsed.data);
      else problems.push(`${name}: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
    } catch (error) {
      problems.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { facts, problems };
}
