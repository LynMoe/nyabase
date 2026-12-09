import { createRequire } from 'node:module';
import { extname, join } from 'node:path';
import { Worker } from 'node:worker_threads';
import type { InventoryEntry } from '../attribution/nyabase.js';
import type { PeerDirectoryData } from './peer-directory.js';
import type { PipelineInput, PipelineResult } from './run.js';

/*
 * runPipeline in a worker thread with a deadline. Signature evaluation runs user-controlled
 * text (argv, paths) through regexes and CEL on the thread that runs it; kb-check keeps the
 * shipped patterns linear, but a pattern edited online by an admin, or an engine surprise, must
 * not be able to stall the service's main thread. On timeout the worker is terminated (a
 * synchronous regex cannot be interrupted any other way) and the promise rejects.
 *
 * The input must be structured-cloneable: the attribution provider is replaced by the
 * inventory it is built from (`NyabaseAttribution`), everything else (snapshot, KB, facts,
 * verdicts, evidence) is plain data and Maps; the peer directory travels as data (`peerData`). Each call starts a worker (tens of ms) and clones
 * the KB; it is meant for per-snapshot evaluation, not tight loops.
 */

export type BoundedPipelineInput = Omit<PipelineInput, 'provider' | 'peers'> & {
  inventory: ReadonlyMap<string, InventoryEntry>;
  /** Plain-data form of the peer directory (functions cannot cross into the worker); the worker builds the lookup from it. */
  peerData?: PeerDirectoryData;
};

export class PipelineTimeoutError extends Error {
  constructor(readonly timeoutMs: number) {
    super(`pipeline run exceeded ${timeoutMs} ms and was terminated`);
    this.name = 'PipelineTimeoutError';
  }
}

export const DEFAULT_PIPELINE_TIMEOUT_MS = 60_000;

function workerOptions(input: BoundedPipelineInput): { file: string; options: ConstructorParameters<typeof Worker>[1] } {
  const ext = extname(__filename);
  const file = join(__dirname, `run-worker${ext}`);
  // Source run (tsx, vitest): the worker file is TypeScript and needs the tsx loader; the compiled dist/ does not.
  const execArgv = ext === '.ts' ? ['--require', createRequire(__filename).resolve('tsx/cjs')] : [];
  return { file, options: { workerData: input, execArgv } };
}

export function runPipelineBounded(input: BoundedPipelineInput, timeoutMs = DEFAULT_PIPELINE_TIMEOUT_MS): Promise<PipelineResult> {
  const { file, options } = workerOptions(input);
  return new Promise<PipelineResult>((resolve, reject) => {
    const worker = new Worker(file, options);
    let settled = false;
    const finish = (action: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void worker.terminate();
      action();
    };
    const timer = setTimeout(() => finish(() => reject(new PipelineTimeoutError(timeoutMs))), timeoutMs);
    worker.once('message', (m: { ok: true; result: PipelineResult }) => finish(() => resolve(m.result)));
    worker.once('error', (error) => finish(() => reject(error)));
    worker.once('exit', (code) => finish(() => reject(new Error(`pipeline worker exited with code ${code} without a result`))));
  });
}
