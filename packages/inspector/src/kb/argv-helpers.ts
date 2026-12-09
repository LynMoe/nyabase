/*
 * argv parsing helpers exposed to CEL signatures (see cel.ts). Living-off-the-land
 * tools (ssh, nc, socat) are told apart by their options, and options come in
 * several spellings: `-R 8080:h:80`, `-R8080:h:80`, `-NfR8080:h:80`, `-o RemoteForward=...`.
 */

/** ssh options that take a value (ssh(1)); the value is the rest of the cluster or the next argument. */
const SSH_VALUE_OPTIONS = new Set('BbcDEeFIiJLlmOopQRSWw'.split(''));

function asArgv(process: unknown): string[] {
  const argv = (process as { argv?: unknown } | null)?.argv;
  return Array.isArray(argv) ? argv.filter((a): a is string => typeof a === 'string') : [];
}

/** Normalises `-o Key=value` / `-o "Key value"` to `o=key=value` (key lower-cased). */
function normaliseO(value: string): string {
  const m = /^\s*([A-Za-z0-9]+)\s*[=\s]\s*(.*)$/.exec(value);
  return m ? `o=${(m[1] as string).toLowerCase()}=${m[2] as string}` : `o=${value.toLowerCase()}`;
}

/**
 * The options an ssh command line carries, until the host: a flag is its letter ("N"),
 * an option with a value is `<letter>=<value>` ("R=8080:localhost:80"), `-o` becomes
 * `o=<key lower-cased>=<value>`. Everything after the destination is the remote command and ignored.
 */
export function sshOptions(process: unknown, valueOptions: ReadonlySet<string> = SSH_VALUE_OPTIONS): string[] {
  const args = asArgv(process).slice(1);
  const out: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] as string;
    if (arg === '--' || !arg.startsWith('-') || arg === '-') break;
    if (arg.startsWith('--')) continue;
    for (let j = 1; j < arg.length; j += 1) {
      const letter = arg[j] as string;
      if (!valueOptions.has(letter)) {
        out.push(letter);
        continue;
      }
      const attached = arg.slice(j + 1);
      let value = attached;
      if (value === '') {
        i += 1;
        value = args[i] ?? '';
      }
      out.push(letter === 'o' ? normaliseO(value) : `${letter}=${value}`);
      break;
    }
  }
  return out;
}

/** autossh's own `-M monitor-port` takes a value (ssh's `-M` is a flag); the rest are ssh options. */
const AUTOSSH_VALUE_OPTIONS = new Set([...SSH_VALUE_OPTIONS, 'M']);

/** `sshOptions` for an autossh command line (`autossh -M 0 -N -R …`). */
export function autosshOptions(process: unknown): string[] {
  return sshOptions(process, AUTOSSH_VALUE_OPTIONS);
}

/** Letters of every short-option cluster (`-lvnp4444` gives l v n p 4 4 4 4) and the long options (`--listen`) of a command line. */
export function optionTokens(process: unknown): string[] {
  const out: string[] = [];
  for (const arg of asArgv(process).slice(1)) {
    if (arg.startsWith('--')) out.push(arg.toLowerCase());
    else if (arg.startsWith('-') && arg.length > 1) out.push(...arg.slice(1).split(''));
  }
  return out;
}

const NC_NAMES = new Set(['nc', 'ncat', 'netcat']);

/**
 * `nc -l … | nc host port` inside one command-line string (a shell `-c` argument): the output of a
 * listening nc piped into another nc. Linear in the input (split on `|` and whitespace, no
 * backtracking), so an adversarial argument cannot stall the pipeline.
 */
export function ncPipeRelay(text: unknown): boolean {
  if (typeof text !== 'string' || !text.includes('|')) return false;
  const segments = text.split('|');
  for (let i = 0; i + 1 < segments.length; i += 1) {
    const right = (segments[i + 1] as string).trimStart().split(/[ \t]/, 2);
    if (right.length < 2 || !NC_NAMES.has(right[0] as string)) continue;
    // the left segment's last command: after the last `;` / `&`
    const left = segments[i] as string;
    const command = left.slice(Math.max(left.lastIndexOf(';'), left.lastIndexOf('&')) + 1);
    const tokens = command.split(/[ \t]+/).filter((t) => t !== '');
    const at = tokens.findIndex((t) => NC_NAMES.has(t));
    if (at >= 0 && tokens.slice(at + 1).some((t) => /^-[a-z]*l/.test(t))) return true;
  }
  return false;
}
