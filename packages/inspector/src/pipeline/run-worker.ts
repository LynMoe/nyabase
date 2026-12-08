import { parentPort, workerData } from 'node:worker_threads';
import { NyabaseAttribution } from '../attribution/nyabase.js';
import { runPipeline } from './run.js';
import type { BoundedPipelineInput } from './run-bounded.js';

/* Worker thread entry of runPipelineBounded: one pipeline run, result posted back (structured clone). */
const input = workerData as BoundedPipelineInput;
const { inventory, ...rest } = input;
const result = runPipeline({ ...rest, provider: new NyabaseAttribution(inventory) });
parentPort?.postMessage({ ok: true, result });
