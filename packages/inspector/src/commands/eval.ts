import { intOption, requiredOption, stringOption, UsageError, type Command } from '../cli-args.js';
import { loadCases } from '../eval/cases.js';
import { runEval } from '../eval/run.js';
import { clientFromArgs, kbFromArgs, type GatewayDeps } from './shared.js';

/** `eval`: models over labelled cases (group- or process-shaped bundles alike) on the real KB. */
export function makeEvalCommand(deps: GatewayDeps = {}): Command {
  return {
    summary: 'compare models on labelled cases (from eval-cases) and write per-model records and a report',
    usage: 'eval --env FILE --cases FILE.jsonl --models a,b,c --out DIR [--kb DIR] [--concurrency 4] [--limit N] [--resume] [--artifacts DIR] [--timeout-s 90]',
    options: {
      env: 'string', cases: 'string', models: 'string', out: 'string', kb: 'string', concurrency: 'string',
      limit: 'string', resume: 'boolean', artifacts: 'string', 'timeout-s': 'string',
    },
    async run(args, io) {
      const models = requiredOption(args, 'models').split(',').map((m) => m.trim()).filter(Boolean);
      if (models.length === 0) throw new UsageError('--models is empty');
      let cases = loadCases(requiredOption(args, 'cases'));
      const limit = intOption(args, 'limit', 0);
      if (limit > 0) cases = cases.slice(0, limit);
      const artifacts = stringOption(args, 'artifacts');
      const metrics = await runEval({
        client: clientFromArgs(args, deps),
        models,
        cases,
        kb: kbFromArgs(args),
        outDir: requiredOption(args, 'out'),
        concurrency: intOption(args, 'concurrency', 4),
        resume: args.options.get('resume') === true,
        ...(artifacts ? { artifactsDir: artifacts } : {}),
        onProgress: (model, done, total) => {
          if (done % 10 === 0 || done === total) io.err(`${model}: ${done}/${total}`);
        },
      });
      io.out(`done: ${metrics.map((m) => `${m.model} acc=${(m.categoryAccuracy * 100).toFixed(0)}%`).join(', ')}`);
      return 0;
    },
  };
}

export const evalCommand = makeEvalCommand();
