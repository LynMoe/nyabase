import { createHash } from 'node:crypto';
import { Environment } from '@marcbachmann/cel-js';
import { autosshOptions, ncPipeRelay, optionTokens, sshOptions } from './argv-helpers.js';
import type { KbSignature } from './format.js';

/*
 * The only module that imports the CEL implementation. Expressions are
 * compiled once and evaluated against plain JSON contexts (the fact objects).
 * Evaluation failures (a missing key, a type error) count as "no match": a
 * signature must never take the pipeline down on odd input.
 *
 * Extra functions available to expressions:
 *   basename(string): string   last path component
 *   procNames(process): list   lower-cased comm, executable basename, argv[0] basename
 *   sshOpts(process): list     ssh options before the destination ("N", "R=8080:h:80", "o=remoteforward=...")
 *   autosshOpts(process): list sshOpts for autossh (`-M port` takes a value)
 *   optTokens(process): list   short-option letters and long options of the command line
 *   ncPipeRelay(string): bool  `nc -l … | nc host port` in one command string (linear; see argv-helpers)
 */

type CelProgram = (context: Record<string, unknown>) => unknown;

function basename(path: string): string {
  const trimmed = path.replace(/ \(deleted\)$/, '');
  return trimmed.slice(trimmed.lastIndexOf('/') + 1);
}

function procNames(process: unknown): string[] {
  const p = (process ?? {}) as { comm?: unknown; exePath?: unknown; argv?: unknown };
  const names = new Set<string>();
  if (typeof p.comm === 'string' && p.comm !== '') names.add(p.comm.toLowerCase());
  if (typeof p.exePath === 'string' && p.exePath !== '') names.add(basename(p.exePath).toLowerCase());
  if (Array.isArray(p.argv) && typeof p.argv[0] === 'string' && p.argv[0] !== '') {
    names.add(basename(p.argv[0].split(' ')[0] ?? '').toLowerCase());
  }
  return [...names];
}

function createEnvironment(): Environment {
  const env = new Environment({ unlistedVariablesAreDyn: true });
  env.registerFunction('basename(string): string', basename);
  env.registerFunction('procNames(dyn): list', procNames);
  env.registerFunction('sshOpts(dyn): list', (process: unknown) => sshOptions(process));
  env.registerFunction('autosshOpts(dyn): list', autosshOptions);
  env.registerFunction('optTokens(dyn): list', optionTokens);
  env.registerFunction('ncPipeRelay(string): bool', ncPipeRelay);
  return env;
}

const env = createEnvironment();
const programs = new Map<string, CelProgram>();

/** Parses an expression (throws a readable error on a syntax error) and caches the program. */
export function compileCel(expression: string): CelProgram {
  let program = programs.get(expression);
  if (!program) {
    const parsed = env.parse(expression);
    program = (context) => parsed(context);
    programs.set(expression, program);
  }
  return program;
}

function firstLine(error: unknown): string {
  return error instanceof Error ? (error.message.split('\n')[0] ?? 'error') : String(error);
}

/** Evaluates to a boolean; anything else, and any evaluation error, is false. */
export function evalBool(expression: string, context: Record<string, unknown>): boolean {
  try {
    return compileCel(expression)(context) === true;
  } catch {
    return false;
  }
}

/** Like evalBool, but reports why an evaluation failed (used by kb-check). */
export function evalBoolStrict(expression: string, context: Record<string, unknown>): { value: boolean; error: string | null } {
  try {
    const out = compileCel(expression)(context);
    if (typeof out !== 'boolean') return { value: false, error: `expression is ${typeof out}, expected bool` };
    return { value: out, error: null };
  } catch (error) {
    return { value: false, error: firstLine(error) };
  }
}

function plain(value: unknown): string {
  if (value === null || value === undefined) return '-';
  if (typeof value === 'bigint') return value.toString();
  if (Array.isArray(value)) return value.map(plain).join(', ');
  if (typeof value === 'object') return JSON.stringify(value, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v));
  return String(value);
}

type TemplatePart = { literal: string } | { expr: string };

/** Splits "text {expr} text" into literal and expression parts; braces inside CEL strings do not close a placeholder. */
export function splitTemplate(template: string): TemplatePart[] {
  const parts: TemplatePart[] = [];
  let literal = '';
  let i = 0;
  while (i < template.length) {
    const ch = template[i] as string;
    if (ch !== '{') {
      literal += ch;
      i += 1;
      continue;
    }
    let depth = 1;
    let quote: string | null = null;
    let j = i + 1;
    for (; j < template.length && depth > 0; j += 1) {
      const c = template[j] as string;
      if (quote) {
        if (c === '\\') j += 1;
        else if (c === quote) quote = null;
      } else if (c === '"' || c === "'") quote = c;
      else if (c === '{') depth += 1;
      else if (c === '}') depth -= 1;
    }
    if (depth > 0) {
      literal += template.slice(i);
      break;
    }
    if (literal) parts.push({ literal });
    literal = '';
    parts.push({ expr: template.slice(i + 1, j - 1).trim() });
    i = j;
  }
  if (literal) parts.push({ literal });
  return parts;
}

/** Renders a detail template; a placeholder that fails to evaluate renders as "?". */
export function renderTemplate(template: string, context: Record<string, unknown>): string {
  return splitTemplate(template)
    .map((part) => {
      if ('literal' in part) return part.literal;
      try {
        return plain(compileCel(part.expr)(context));
      } catch {
        return '?';
      }
    })
    .join('');
}

/** Template placeholders that do not parse, for kb-check. */
export function templateErrors(template: string): string[] {
  const errors: string[] = [];
  for (const part of splitTemplate(template)) {
    if ('expr' in part) {
      try {
        compileCel(part.expr);
      } catch (error) {
        errors.push(`{${part.expr}}: ${firstLine(error)}`);
      }
    }
  }
  return errors;
}

/** Does the signature match this context? `yara` signatures name a rule that BinaryFacts.yara lists. */
export function signatureMatches(signature: KbSignature, context: Record<string, unknown>): boolean {
  return signatureMatchesStrict(signature, context).value;
}

export function signatureMatchesStrict(signature: KbSignature, context: Record<string, unknown>): { value: boolean; error: string | null } {
  if (signature.kind === 'yara') {
    const binary = context['binary'] as { yara?: unknown } | null | undefined;
    return { value: Array.isArray(binary?.yara) && binary.yara.includes(signature.match), error: null };
  }
  return evalBoolStrict(signature.match, context);
}

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}
