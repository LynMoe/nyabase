import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { intOption, requiredOption, stringOption, UsageError, type Command } from '../cli-args.js';
import { serializeCases } from '../eval/cases.js';
import { casesFromCorpus } from '../eval/cases-corpus.js';
import { casesFromReport } from '../eval/cases-pilot.js';
import { generateSyntheticCases } from '../eval/cases-synthetic.js';
import type { EvalCase } from '../llm/contract.js';
import { kbFromArgs, loadReport } from './shared.js';

/** `eval-cases`: labelled cases from up to three sources, all on the real KB's ids. */
export const evalCasesCommand: Command = {
  summary: 'write labelled eval cases: synthetic templates, the real-binary corpus, labelled groups of a pilot report',
  usage: 'eval-cases --out FILE.jsonl [--kb DIR] [--seed 1] [--per-template 2] [--no-synthetic] [--corpus DIR] [--from-report DIR --labels FILE]',
  options: {
    out: 'string', kb: 'string', seed: 'string', 'per-template': 'string', 'no-synthetic': 'boolean', corpus: 'string',
    'from-report': 'string', labels: 'string',
  },
  run(args, io) {
    const out = requiredOption(args, 'out');
    const kb = kbFromArgs(args);
    const seed = intOption(args, 'seed', 1);
    const cases: EvalCase[] = [];
    if (args.options.get('no-synthetic') !== true) cases.push(...generateSyntheticCases({ seed, perTemplate: intOption(args, 'per-template', 2) }));
    const corpus = stringOption(args, 'corpus');
    if (corpus) {
      const result = casesFromCorpus(corpus, kb, { seed });
      for (const line of result.skipped) io.err(`corpus: skipped ${line}`);
      cases.push(...result.cases);
    }
    const fromReport = stringOption(args, 'from-report');
    const labels = stringOption(args, 'labels');
    if ((fromReport === undefined) !== (labels === undefined)) throw new UsageError('--from-report and --labels go together');
    if (fromReport !== undefined && labels !== undefined) {
      cases.push(...casesFromReport(loadReport(fromReport).undecided, readFileSync(labels, 'utf8'), kb, labels));
    }
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, serializeCases(cases));
    io.out(`wrote ${cases.length} cases to ${out}`);
    return 0;
  },
};
