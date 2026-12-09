import { performance } from 'node:perf_hooks';
import { signatureMatches } from './cel.js';
import type { KbSignature } from './format.js';

/*
 * Hostile-input timing for kb-check. Signature regexes run on text the workload's user
 * controls (argv, up to the sensor's 4096 B cap) on the service's single thread, so one
 * super-linear pattern lets one user stall the inspector. For every `matches('…')` literal in a
 * signature we run the pattern against generated adversarial strings built from its own literal
 * fragments (repetitions, separators), and then each process signature as a whole against
 * hostile process facts. A single evaluation over the limit fails kb-check.
 */

/** The sensor's per-argument / total argv byte cap, the longest text a signature sees. */
export const HOSTILE_INPUT_BYTES = 4096;
/** One evaluation over this is a finding. Linear patterns take well under a millisecond. */
export const HOSTILE_LIMIT_MS = 50;

const SEPARATORS = [' ', ';', '|', '&', '/', '.', '-', ':', '=', ',', '_'];
const MATCHES_LITERAL = /\.matches\(\s*('(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*")\s*\)/g;

/** Regex literals of a CEL expression (`x.matches('…')`), unescaped as CEL would. */
export function regexLiterals(expression: string): string[] {
  const out: string[] = [];
  for (const m of expression.matchAll(MATCHES_LITERAL)) {
    const quoted = m[1] as string;
    out.push(quoted.slice(1, -1).replace(/\\(.)/g, (_all, c: string) => (c === '\\' || c === "'" || c === '"' ? c : `\\${c}`)));
  }
  return out;
}

function fragmentsOf(pattern: string): string[] {
  const words = pattern.split(/[^A-Za-z0-9_]+/).filter((w) => w.length > 0 && w.length <= 24);
  return [...new Set(words)].slice(0, 12);
}

function repeatTo(unit: string, bytes: number): string {
  if (unit === '') return '';
  return unit.repeat(Math.ceil(bytes / unit.length)).slice(0, bytes);
}

/** Adversarial strings for a set of literal fragments: each unit repeated to `bytes`, with and without a poison tail. */
export function hostileInputs(fragments: readonly string[], bytes = HOSTILE_INPUT_BYTES): string[] {
  const units = new Set<string>(['a', ' ', '-', '|', '/', '.', 'a-', 'a ', '-a', ' -l']);
  for (const f of fragments) {
    units.add(f);
    for (const sep of SEPARATORS) {
      units.add(`${f}${sep}`);
      units.add(`${sep}${f}`);
      units.add(`${sep}${f}${sep}`);
    }
    for (const g of fragments) {
      for (const sep of [' ', '-', '/', '|']) units.add(`${f}${sep}${g}${sep}`);
      for (const lead of [' ', ';', '|']) for (const mid of [' ', ' -', '-', '=']) units.add(`${lead}${f}${mid}${g}`);
    }
  }
  const out: string[] = [];
  for (const unit of units) {
    const body = repeatTo(unit, bytes - 1);
    out.push(body, `${body}\u0001`, `${body}\n`);
  }
  return out;
}

export interface HostileTiming {
  worstMs: number;
  worstInput: string;
}

/**
 * Escalates the input size and stops at the first size over the limit (an exponential pattern
 * would never return at 4096 B, but is over the limit at ~24 B).
 */
function worstTime(run: (input: string) => void, inputsOf: (bytes: number) => readonly string[], limitMs: number): HostileTiming {
  let worst: HostileTiming = { worstMs: 0, worstInput: '' };
  timeAll(run, ['warm-up'], limitMs); // compile / JIT cost is not the pattern's
  for (const bytes of [16, 20, 24, 28, 64, 256, HOSTILE_INPUT_BYTES]) {
    worst = timeAll(run, inputsOf(bytes), limitMs);
    if (worst.worstMs > limitMs) return worst; // already over; a catastrophic pattern would never finish the larger sizes
  }
  return worst;
}

function timeAll(run: (input: string) => void, inputs: readonly string[], limitMs: number): HostileTiming {
  let worstMs = 0;
  let worstInput = '';
  for (const input of inputs) {
    const start = performance.now();
    try {
      run(input);
    } catch {
      // an invalid regex is reported by the parse check, not here
    }
    const ms = performance.now() - start;
    if (ms > worstMs) {
      worstMs = ms;
      worstInput = input;
    }
    if (ms > limitMs) break;
  }
  return { worstMs, worstInput };
}

function describe(input: string): string {
  return `${JSON.stringify(input.slice(0, 24))}… (${input.length} B)`;
}

/** `processContext` builds a full evaluation context from a partial process (check.ts' completeContext). */
export function hostileTimingProblems(
  signatures: readonly KbSignature[],
  processContext: (process: { comm: string; argv: string[]; exePath: string }) => Record<string, unknown>,
  limitMs = HOSTILE_LIMIT_MS,
): string[] {
  const problems: string[] = [];
  for (const signature of signatures) {
    if (signature.kind === 'yara') continue;
    const at = `signature ${signature.id}`;
    const patterns = [...regexLiterals(signature.match), ...regexLiterals(signature.detail)];
    const fragments = new Set<string>();
    for (const pattern of patterns) {
      for (const f of fragmentsOf(pattern)) fragments.add(f);
      const regex = new RegExp(pattern);
      const { worstMs, worstInput } = worstTime((input) => void regex.test(input), (bytes) => hostileInputs(fragmentsOf(pattern), bytes), limitMs);
      if (worstMs > limitMs) problems.push(`${at}: regex /${pattern}/ takes ${worstMs.toFixed(0)} ms on hostile input ${describe(worstInput)} (limit ${limitMs} ms): rewrite it linearly`);
    }
    if (signature.kind !== 'process') continue;
    // the whole signature (regexes, helpers, nested quantifiers) against hostile process facts
    const words = [...new Set([...fragments, ...(signature.match.match(/'[a-z0-9_.-]{2,24}'/g) ?? []).map((q) => q.slice(1, -1))])].slice(0, 16);
    const { worstMs, worstInput } = worstTime((input) => {
      const name = words[0] ?? 'proc';
      signatureMatches(signature, processContext({ comm: name, argv: [name, input], exePath: `/usr/bin/${name}` }));
    }, (bytes) => hostileInputs(words, bytes), limitMs);
    if (worstMs > limitMs) problems.push(`${at}: evaluation takes ${worstMs.toFixed(0)} ms on hostile argv ${describe(worstInput)} (limit ${limitMs} ms)`);
  }
  return problems;
}
