import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { KnowledgeBase } from '../kb/format.js';
import type { ChatClient } from '../llm/client.js';
import { investigate } from '../llm/investigate.js';
import type { EvalCase } from '../llm/contract.js';
import { contextForCase } from './cases.js';
import { computeMetrics, type EvalRecord, type ModelMetrics } from './metrics.js';
import { renderReport } from './report.js';

export interface EvalRunOptions {
  client: ChatClient;
  models: string[];
  cases: EvalCase[];
  kb: KnowledgeBase;
  outDir: string;
  /** In-flight investigations per model. */
  concurrency?: number;
  artifactsDir?: string;
  /** Keep records already in `<out>/<model>.jsonl` and run only the missing cases. */
  resume?: boolean;
  onProgress?: (model: string, done: number, total: number) => void;
}

const safeName = (model: string) => model.replace(/[^A-Za-z0-9._-]/g, '_');

export function resultsPath(outDir: string, model: string): string {
  return join(outDir, `${safeName(model)}.jsonl`);
}

export function loadRecords(path: string): EvalRecord[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8').split('\n').filter((l) => l.trim() !== '').map((l) => JSON.parse(l) as EvalRecord);
}

async function runModel(options: EvalRunOptions, model: string): Promise<EvalRecord[]> {
  const path = resultsPath(options.outDir, model);
  const existing = options.resume ? loadRecords(path) : [];
  if (!options.resume) writeFileSync(path, '');
  const done = new Map(existing.map((r) => [r.caseId, r]));
  const pending = options.cases.filter((c) => !done.has(c.id));
  let next = 0;
  const worker = async () => {
    for (let index = next++; index < pending.length; index = next++) {
      const c = pending[index]!;
      const { verdict, trace } = await investigate({
        client: options.client, model, kb: options.kb, bundle: c.bundle,
        context: contextForCase(c, options.kb, options.artifactsDir),
      });
      const record: EvalRecord = { caseId: c.id, model, label: c.label, verdict, trace };
      done.set(c.id, record);
      appendFileSync(path, `${JSON.stringify(record)}\n`);
      options.onProgress?.(model, done.size, options.cases.length);
    }
  };
  const width = Math.max(1, Math.min(options.concurrency ?? 4, pending.length || 1));
  await Promise.all(Array.from({ length: width }, worker));
  return options.cases.map((c) => done.get(c.id)!).filter(Boolean);
}

export async function runEval(options: EvalRunOptions): Promise<ModelMetrics[]> {
  mkdirSync(options.outDir, { recursive: true });
  const perModel = await Promise.all(options.models.map(async (model) => ({ model, records: await runModel(options, model) })));
  const metrics = perModel.map(({ model, records }) => computeMetrics(model, records, options.kb));
  writeReports(options.outDir, metrics, options.cases.length);
  return metrics;
}

export function writeReports(outDir: string, metrics: ModelMetrics[], cases: number): void {
  const generatedAt = new Date().toISOString();
  writeFileSync(join(outDir, 'report.json'), `${JSON.stringify({ generatedAt, cases, models: metrics }, null, 2)}\n`);
  writeFileSync(join(outDir, 'report.md'), renderReport(metrics, { cases, generatedAt }));
}
