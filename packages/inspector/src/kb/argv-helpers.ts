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
export function sshOptions(process: unknown): string[] {
  const args = asArgv(process).slice(1);
  const out: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] as string;
    if (arg === '--' || !arg.startsWith('-') || arg === '-') break;
    if (arg.startsWith('--')) continue;
    for (let j = 1; j < arg.length; j += 1) {
      const letter = arg[j] as string;
      if (!SSH_VALUE_OPTIONS.has(letter)) {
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

/** Letters of every short-option cluster (`-lvnp4444` gives l v n p 4 4 4 4) and the long options (`--listen`) of a command line. */
export function optionTokens(process: unknown): string[] {
  const out: string[] = [];
  for (const arg of asArgv(process).slice(1)) {
    if (arg.startsWith('--')) out.push(arg.toLowerCase());
    else if (arg.startsWith('-') && arg.length > 1) out.push(...arg.slice(1).split(''));
  }
  return out;
}
