import { UsageError, parseArgs, type Command, type Io } from './cli-args.js';
import { analyzeCommand } from './commands/analyze.js';
import { archiveCommand } from './commands/archive.js';
import { evalCommand } from './commands/eval.js';
import { evalCasesCommand } from './commands/eval-cases.js';
import { investigateCommand } from './commands/investigate.js';
import { imageVerdictsCommand } from './commands/image-verdicts.js';
import { kbCheckCommand } from './commands/kb-check.js';
import { serveCommand } from './commands/serve.js';

/*
 * Command table: one entry per command; each is a `Command` (cli-args.ts) exported from
 * src/commands/. There are no other entry points.
 */
export const COMMANDS: Record<string, Command> = {
  analyze: analyzeCommand,
  'kb-check': kbCheckCommand,
  investigate: investigateCommand,
  eval: evalCommand,
  'eval-cases': evalCasesCommand,
  serve: serveCommand,
  archive: archiveCommand,
  'image-verdicts': imageVerdictsCommand,
};

function help(io: Io): void {
  io.err('usage: inspector <command> [options]\n');
  for (const command of Object.values(COMMANDS)) io.err(`  ${command.usage}\n      ${command.summary}`);
}

export async function main(argv: readonly string[], io: Io): Promise<number> {
  const [name, ...rest] = argv;
  const command = name === undefined ? undefined : COMMANDS[name];
  if (!command) {
    help(io);
    return name === undefined || name === 'help' || name === '--help' ? 0 : 2;
  }
  try {
    return await command.run(parseArgs(rest, command.options), io);
  } catch (error) {
    if (error instanceof UsageError) {
      io.err(`${error.message}\nusage: ${command.usage}`);
      return 2;
    }
    io.err(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

if (require.main === module) {
  void main(process.argv.slice(2), {
    out: (text) => process.stdout.write(`${text}\n`),
    err: (text) => process.stderr.write(`${text}\n`),
  }).then((code) => {
    process.exitCode = code;
  });
}
