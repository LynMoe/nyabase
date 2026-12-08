import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { ChatClient } from '../llm/client.js';
import { loadGatewayEnv } from '../llm/env.js';
import { intValue, parseArgs, requireValue } from '../llm/args.js';
import { DEMO_KB } from '../llm/demo-kb.js';
import type { CommandDeps } from '../llm/commands.js';
import { loadCases, serializeCases, type EvalCaseFile } from './cases.js';
import { casesFromCorpus } from './cases-corpus.js';
import { generateSyntheticCases } from './cases-synthetic.js';
import { runEval } from './run.js';

type Out = (text: string) => void;
const stderr: Out = (t) => process.stderr.write(t);

/**
 * `inspector eval --env FILE --cases FILE.jsonl --models a,b,c --out DIR [--concurrency 4] [--limit N] [--resume] [--artifacts DIR] [--timeout-s 90]`
 */
export async function runEvalCommand(argv: string[], deps: CommandDeps = {}): Promise<void> {
  const args = parseArgs(argv, ['resume']);
  const env = loadGatewayEnv(requireValue(args, 'env'));
  const models = requireValue(args, 'models').split(',').map((m) => m.trim()).filter(Boolean);
  if (models.length === 0) throw new Error('--models is empty');
  let cases = loadCases(requireValue(args, 'cases'));
  const limit = intValue(args, 'limit', 0);
  if (limit > 0) cases = cases.slice(0, limit);
  const client = new ChatClient({
    baseUrl: env.baseUrl, apiKey: env.apiKey, timeoutMs: intValue(args, 'timeout-s', 90) * 1000,
    ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
  });
  const log = deps.out ?? stderr;
  const artifactsDir = args.values.get('artifacts');
  const metrics = await runEval({
    client, models, cases, kb: deps.kb ?? DEMO_KB, outDir: requireValue(args, 'out'),
    concurrency: intValue(args, 'concurrency', 4), resume: args.flags.has('resume'),
    ...(artifactsDir ? { artifactsDir } : {}),
    onProgress: (model, done, total) => { if (done % 10 === 0 || done === total) log(`${model}: ${done}/${total}\n`); },
  });
  log(`done: ${metrics.map((m) => `${m.model} acc=${(m.categoryAccuracy * 100).toFixed(0)}%`).join(', ')}\n`);
}

/**
 * `inspector eval-cases --out FILE.jsonl [--seed 1] [--per-template 2] [--corpus DIR] [--no-synthetic]`
 * Writes labelled cases: synthetic templates, plus real-binary cases when a corpus directory exists.
 */
export async function runEvalCasesCommand(argv: string[], deps: CommandDeps = {}): Promise<void> {
  const args = parseArgs(argv, ['no-synthetic']);
  const out = requireValue(args, 'out');
  const seed = intValue(args, 'seed', 1);
  const kb = deps.kb ?? DEMO_KB;
  const cases: EvalCaseFile[] = [];
  if (!args.flags.has('no-synthetic')) cases.push(...generateSyntheticCases({ seed, perTemplate: intValue(args, 'per-template', 2) }));
  const corpus = args.values.get('corpus');
  if (corpus) cases.push(...casesFromCorpus(corpus, kb, { seed }));
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, serializeCases(cases));
  (deps.out ?? stderr)(`wrote ${cases.length} cases to ${out}\n`);
}
