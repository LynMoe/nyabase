import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { intOption, requiredOption, stringOption, type Command } from '../cli-args.js';
import { contextForCase } from '../eval/cases.js';
import { serializeVerdict } from '../kb/verdicts.js';
import { groupCase } from '../llm/bundle.js';
import { investigate, verdictSuggestion } from '../llm/investigate.js';
import { clientFromArgs, kbFromArgs, loadReport, mapConcurrent, type GatewayDeps } from './shared.js';

/** `<out>` without a trailing `.jsonl`, plus `.trace.jsonl`. */
export function traceFileOf(out: string): string {
  return `${out.replace(/\.jsonl$/, '')}.trace.jsonl`;
}

/**
 * `investigate`: the model over the undecided binary groups of an `analyze` report. Verdict
 * suggestions go to --out in the verdict-store format (always `by: "model"`: the model has no way
 * to emit a human / image verdict); the full trace of every group goes to the sibling `.trace.jsonl`.
 * Interpreter groups and groups without an exe hash have no per-binary verdict to store: their
 * answers are in the trace only.
 */
export function makeInvestigateCommand(deps: GatewayDeps = {}): Command {
  return {
    summary: 'run the model over the report\'s undecided binary groups and append verdict suggestions',
    usage: 'investigate --report DIR --env FILE --model M [--limit N] [--min-score N] [--artifacts DIR] [--kb DIR] [--concurrency 4] [--timeout-s 90] --out FILE',
    options: {
      report: 'string', env: 'string', model: 'string', limit: 'string', 'min-score': 'string', artifacts: 'string',
      kb: 'string', concurrency: 'string', 'timeout-s': 'string', out: 'string',
    },
    async run(args, io) {
      const out = requiredOption(args, 'out');
      const model = requiredOption(args, 'model');
      const kb = kbFromArgs(args);
      const client = clientFromArgs(args, deps);
      const report = loadReport(requiredOption(args, 'report'));
      const minScore = intOption(args, 'min-score', 0);
      const limit = intOption(args, 'limit', 0);
      const artifacts = stringOption(args, 'artifacts');
      const groups = report.undecided.filter((g) => g.score >= minScore).slice(0, limit > 0 ? limit : undefined);
      const trace = traceFileOf(out);
      mkdirSync(dirname(out), { recursive: true });
      appendFileSync(out, '');
      writeFileSync(trace, '');
      const tally = { verdicts: 0, stored: 0, failed: 0 };
      await mapConcurrent(groups, intOption(args, 'concurrency', 4), async (group) => {
        const { bundle, context } = groupCase(group);
        const result = await investigate({
          client, model, kb, bundle: bundle as unknown as Record<string, unknown>,
          context: contextForCase({ bundle: bundle as unknown as Record<string, unknown>, context }, kb, artifacts),
        });
        const suggestion = result.verdict ? verdictSuggestion(group, result.verdict, model, kb) : null;
        if (result.verdict) tally.verdicts += 1;
        else tally.failed += 1;
        if (suggestion) {
          appendFileSync(out, `${serializeVerdict(suggestion)}\n`);
          tally.stored += 1;
        }
        appendFileSync(trace, `${JSON.stringify({
          key: group.key, sha256: group.sha256, interpreter: group.interpreter, noHash: group.noHash, score: group.score,
          processCount: group.processCount, verdict: result.verdict, suggestion, trace: result.trace,
        })}\n`);
      });
      io.out(`${groups.length} groups: ${tally.verdicts} verdicts (${tally.stored} stored in ${out}), ${tally.failed} without a valid verdict -> ${trace}`);
      return 0;
    },
  };
}

export const investigateCommand = makeInvestigateCommand();
