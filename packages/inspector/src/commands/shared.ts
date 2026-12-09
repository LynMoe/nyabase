import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { intOption, requiredOption, stringOption, type ParsedArgs } from '../cli-args.js';
import { defaultKbDir } from '../kb/default-dir.js';
import type { KnowledgeBase } from '../kb/format.js';
import { loadKb } from '../kb/load.js';
import { ChatClient } from '../llm/client.js';
import { loadGatewayEnv } from '../llm/env.js';
import type { Report } from '../pipeline/report.js';

/** Test seam: the commands that talk to the model gateway take an injectable fetch. */
export interface GatewayDeps {
  fetchImpl?: typeof fetch;
}

/** The real knowledge base: `--kb DIR`, default the package's seed. */
export function kbFromArgs(args: ParsedArgs): KnowledgeBase {
  return loadKb(stringOption(args, 'kb') ?? defaultKbDir()).kb;
}

export function clientFromArgs(args: ParsedArgs, deps: GatewayDeps): ChatClient {
  const env = loadGatewayEnv(requiredOption(args, 'env'));
  return new ChatClient({
    baseUrl: env.baseUrl,
    apiKey: env.apiKey,
    timeoutMs: intOption(args, 'timeout-s', 90) * 1000,
    ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
  });
}

/** `analyze`'s output directory: report.json carries the undecided groups with their full facts. */
export function loadReport(dir: string): Report {
  const file = join(dir, 'report.json');
  if (!existsSync(file)) throw new Error(`no report.json in ${dir} (run analyze first)`);
  const report = JSON.parse(readFileSync(file, 'utf8')) as Report;
  if (!Array.isArray(report.undecided)) throw new Error(`${file} has no undecided groups`);
  return report;
}

/** Runs `work` over `items` with at most `width` in flight. */
export async function mapConcurrent<T>(items: readonly T[], width: number, work: (item: T, index: number) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async (): Promise<void> => {
    for (let index = next++; index < items.length; index = next++) await work(items[index] as T, index);
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(width, items.length || 1)) }, worker));
}
