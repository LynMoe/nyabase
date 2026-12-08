import { ChatClient } from './client.js';
import { loadGatewayEnv } from './env.js';
import { parseArgs, requireValue, intValue } from './args.js';
import { DEMO_KB } from './demo-kb.js';
import { investigate, verdictToEvidence } from './investigate.js';
import { contextForCase, loadCases } from '../eval/cases.js';
import type { KnowledgeBase } from '../kb/format.js';
import type { SubjectRef } from '../model/subjects.js';

export interface CommandDeps {
  /** The loaded knowledge base; the CLI supplies the real one. */
  kb?: KnowledgeBase;
  fetchImpl?: typeof fetch;
  out?: (text: string) => void;
}

/**
 * `inspector investigate --env FILE --model M --cases FILE.jsonl [--id CASE] [--artifacts DIR]`
 * Runs one model investigation over a stored case and prints verdict, evidence and trace as JSON.
 */
export async function runInvestigateCommand(argv: string[], deps: CommandDeps = {}): Promise<void> {
  const args = parseArgs(argv);
  const env = loadGatewayEnv(requireValue(args, 'env'));
  const model = requireValue(args, 'model');
  const kb = deps.kb ?? DEMO_KB;
  const cases = loadCases(requireValue(args, 'cases'));
  const id = args.values.get('id');
  const chosen = id ? cases.find((c) => c.id === id) : cases[0];
  if (!chosen) throw new Error(id ? `no case ${id}` : 'no cases in file');
  const client = new ChatClient({
    baseUrl: env.baseUrl, apiKey: env.apiKey, timeoutMs: intValue(args, 'timeout-s', 90) * 1000,
    ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
  });
  const result = await investigate({
    client, model, kb, bundle: chosen.bundle, context: contextForCase(chosen, kb, args.values.get('artifacts')),
  });
  const subject = chosen.bundle.subject as SubjectRef;
  const evidence = result.verdict ? verdictToEvidence(result.verdict, subject, model, kb) : null;
  (deps.out ?? ((t) => process.stdout.write(t)))(`${JSON.stringify({ case: chosen.id, label: chosen.label, ...result, evidence }, null, 2)}\n`);
}
