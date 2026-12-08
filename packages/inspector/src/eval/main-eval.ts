import { runEvalCasesCommand, runEvalCommand } from './commands.js';

const [sub, ...rest] = process.argv.slice(2);
const run = sub === 'cases' ? runEvalCasesCommand(rest) : runEvalCommand(sub === 'run' ? rest : process.argv.slice(2));
run.catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : 'failed'}\n`);
  process.exitCode = 1;
});
