import { readFileSync } from 'node:fs';
import { z } from 'zod';
import type { KnowledgeBase } from './format.js';

/*
 * Binary verdict store: the content-addressed knowledge base. Each binary is
 * adjudicated once (by sha256) and never re-checked. One JSON object per line:
 *
 *   { sha256, category (KB category id or "benign"), family, by, producer,
 *     explainsProcess, note, at }
 *
 * `by` is who decided: `human` (a person; `producer` is their name), `image`
 * (the binary is in a platform image's rootfs manifest; `producer` is the image
 * id) or `model` (a suggestion; `producer` is the model name, never above weak).
 * A later line for the same sha256 overrides an earlier one, except that
 * human beats image beats model whatever the order.
 *
 * `explainsProcess` defaults to false. It is true only for fixed-function binaries
 * whose behaviour does not depend on argv or input (systemd*, cron, rsyslogd,
 * dbus-daemon, agetty, journald, sshd, containerd / dockerd, udevadm, …). Tools whose
 * behaviour is chosen by argv or input (ssh, socat, nc, curl, wget, rsync, the docker
 * CLI) and every interpreter and shell (python, node, bash, java, perl, ruby, …) are
 * false even when they come from a platform image: the binary is fine but says
 * nothing about the script or command line it runs. Such a verdict only decides the
 * binary subject; evidence about the processes running it (remotes, listeners, argv
 * signatures) is never voided by it and the processes stay undecided.
 */

/**
 * Fixed-function look-alikes that do NOT explain their processes: forwarders and launchers whose
 * behaviour (who they connect to, what they run) is chosen by argv, although the name or package
 * (`systemd*`, docker) suggests a fixed function. An image verdict generator must set
 * explainsProcess = false for them.
 */
export const ARGV_DRIVEN_BINARIES: ReadonlySet<string> = new Set([
  'docker-proxy', 'systemd-socket-proxyd', 'systemd-socket-activate', 'systemd-run', 'systemd-inhibit',
  'systemd-cat', 'systemd-stdio-bridge', 'systemd-executor',
]);

/** The default explainsProcess for an image binary of this base name: fixed-function system daemons only. */
export function explainsProcessByDefault(baseName: string): boolean {
  return !ARGV_DRIVEN_BINARIES.has(baseName);
}

export const BENIGN_CATEGORY = 'benign';

export const VerdictBy = { Human: 'human', Image: 'image', Model: 'model' } as const;
export type VerdictBy = typeof VerdictBy[keyof typeof VerdictBy];

const BY_RANK: Record<VerdictBy, number> = { human: 3, image: 2, model: 1 };

export const zBinaryVerdict = z.object({
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  category: z.string().min(1),
  family: z.string().nullable().default(null),
  by: z.enum(['human', 'image', 'model']),
  producer: z.string().min(1),
  explainsProcess: z.boolean().default(false),
  note: z.string().default(''),
  /** The model's confidence (0..1) in a suggestion; absent / null = none recorded (not a claim for triage). Only meaningful for `by: model`. */
  confidence: z.number().min(0).max(1).nullable().optional(),
  at: z.iso.datetime({ offset: true }),
});
export type BinaryVerdict = z.infer<typeof zBinaryVerdict>;

/** What a model may write: `by` is fixed to `model` here and nowhere else. */
export function modelVerdict(input: Omit<BinaryVerdict, 'by'>): BinaryVerdict {
  return { ...input, by: VerdictBy.Model };
}

export function parseVerdictsJsonl(text: string, source = 'verdicts'): BinaryVerdict[] {
  const out: BinaryVerdict[] = [];
  text.split('\n').forEach((line, index) => {
    if (line.trim() === '') return;
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      throw new Error(`${source}:${index + 1}: not JSON`);
    }
    const parsed = zBinaryVerdict.safeParse(raw);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new Error(`${source}:${index + 1}: ${issue?.path.join('.') || '(root)'}: ${issue?.message ?? 'invalid verdict'}`);
    }
    out.push(parsed.data);
  });
  return out;
}

/** Later lines override earlier ones; a higher `by` rank beats a lower one regardless of order. */
export function resolveVerdicts(list: readonly BinaryVerdict[]): Map<string, BinaryVerdict> {
  const out = new Map<string, BinaryVerdict>();
  for (const v of list) {
    const current = out.get(v.sha256);
    if (!current || BY_RANK[v.by] >= BY_RANK[current.by]) out.set(v.sha256, v);
  }
  return out;
}

/** Category / family references that do not resolve in the knowledge base. */
export function verdictProblems(list: readonly BinaryVerdict[], kb: KnowledgeBase): string[] {
  const categories = new Map(kb.categories.map((c) => [c.id, c]));
  const families = new Map(kb.families.map((f) => [f.id, f]));
  const problems: string[] = [];
  list.forEach((v, index) => {
    const at = `verdict #${index + 1} (${v.sha256.slice(0, 12)})`;
    if (v.category !== BENIGN_CATEGORY && !categories.has(v.category)) problems.push(`${at}: unknown category ${v.category}`);
    if (v.family !== null) {
      const family = families.get(v.family);
      if (!family) problems.push(`${at}: unknown family ${v.family}`);
      else if (family.category !== v.category) problems.push(`${at}: family ${v.family} belongs to ${family.category}, not ${v.category}`);
    }
  });
  return problems;
}

/** Reads and validates a verdict file; throws listing every problem. */
export function loadVerdictFile(path: string, kb: KnowledgeBase): Map<string, BinaryVerdict> {
  const list = parseVerdictsJsonl(readFileSync(path, 'utf8'), path);
  const problems = verdictProblems(list, kb);
  if (problems.length > 0) throw new Error(`${path}:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
  return resolveVerdicts(list);
}

export function serializeVerdict(v: BinaryVerdict): string {
  return JSON.stringify(v);
}
