/** A small hand-written argument parser: `--name value`, `--name=value`, `--flag`, positionals. */

export interface ParsedArgs {
  positional: string[];
  options: Map<string, string | true>;
}

export interface Io {
  out(text: string): void;
  err(text: string): void;
}

export interface Command {
  summary: string;
  usage: string;
  /** Accepted options and whether they take a value. */
  options: Record<string, 'string' | 'boolean'>;
  run(args: ParsedArgs, io: Io): Promise<number> | number;
}

export class UsageError extends Error {}

export function parseArgs(argv: readonly string[], spec: Command['options']): ParsedArgs {
  const parsed: ParsedArgs = { positional: [], options: new Map() };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] as string;
    if (!arg.startsWith('--')) {
      parsed.positional.push(arg);
      continue;
    }
    const eq = arg.indexOf('=');
    const name = arg.slice(2, eq < 0 ? undefined : eq);
    const kind = spec[name];
    if (kind === undefined) throw new UsageError(`unknown option --${name}`);
    if (kind === 'boolean') {
      parsed.options.set(name, true);
      continue;
    }
    const value = eq >= 0 ? arg.slice(eq + 1) : argv[(i += 1)];
    if (value === undefined) throw new UsageError(`option --${name} needs a value`);
    parsed.options.set(name, value);
  }
  return parsed;
}

export function stringOption(args: ParsedArgs, name: string): string | undefined {
  const value = args.options.get(name);
  return typeof value === 'string' ? value : undefined;
}

export function intOption(args: ParsedArgs, name: string, fallback: number): number {
  const raw = stringOption(args, name);
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) throw new UsageError(`--${name} must be a non-negative integer`);
  return n;
}

export function requiredOption(args: ParsedArgs, name: string): string {
  const value = stringOption(args, name);
  if (value === undefined) throw new UsageError(`missing --${name}`);
  return value;
}
