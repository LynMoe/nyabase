import { readFileSync } from 'node:fs';

/*
 * Gateway credentials come from an env file whose path is given on the
 * command line (`--env FILE`). The key is never printed, logged or put into
 * an error message: errors name the file and the missing variable only.
 */

export interface GatewayEnv {
  baseUrl: string;
  apiKey: string;
}

/** Parses KEY=VALUE lines; `#` comments, `export ` prefixes and quotes are accepted. */
export function parseEnvText(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!match) continue;
    let value = match[2]!.trim();
    if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value.endsWith(value[0]!)) {
      value = value.slice(1, -1);
    }
    out[match[1]!] = value;
  }
  return out;
}

export function loadGatewayEnv(path: string): GatewayEnv {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    throw new Error(`cannot read env file ${path}`);
  }
  const values = parseEnvText(text);
  const baseUrl = values.LITELLM_BASE_URL;
  const apiKey = values.LITELLM_API_KEY;
  if (!baseUrl) throw new Error(`env file ${path} has no LITELLM_BASE_URL`);
  if (!apiKey) throw new Error(`env file ${path} has no LITELLM_API_KEY`);
  return { baseUrl: baseUrl.replace(/\/+$/, ''), apiKey };
}

/** Finds `--env FILE` / `--env=FILE` in argv. */
export function envPathFromArgv(argv: string[]): string | null {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--env') return argv[i + 1] ?? null;
    if (arg.startsWith('--env=')) return arg.slice('--env='.length);
  }
  return null;
}
