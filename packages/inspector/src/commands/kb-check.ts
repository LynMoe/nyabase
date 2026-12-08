import { stringOption, type Command } from '../cli-args.js';
import { checkKb } from '../kb/check.js';
import { defaultKbDir } from '../kb/default-dir.js';
import { readKbDir } from '../kb/load.js';

export const kbCheckCommand: Command = {
  summary: 'validate the knowledge base seed: schemas, references, YARA names, signature tests',
  usage: 'kb-check [--kb DIR]',
  options: { kb: 'string' },
  run(args, io) {
    const dir = stringOption(args, 'kb') ?? defaultKbDir();
    const { kb, problems: loadProblems } = readKbDir(dir);
    const result = checkKb(kb);
    const problems = [...loadProblems, ...result.problems];
    if (problems.length > 0) {
      for (const p of problems) io.err(`FAIL ${p}`);
      io.err(`kb ${kb.version}: ${problems.length} problem(s)`);
      return 1;
    }
    io.out(`kb ${kb.version} ok: ${kb.categories.length} categories, ${kb.families.length} families, ${result.signatures} signatures (${result.tests} tests), ${kb.endpoints.length} endpoints, ${Object.keys(kb.yara).length} yara files`);
    return 0;
  },
};
