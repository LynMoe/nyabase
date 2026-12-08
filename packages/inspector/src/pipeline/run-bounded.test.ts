import { describe, expect, it } from 'vitest';
import { loadKb } from '../kb/load.js';
import { defaultKbDir } from '../kb/default-dir.js';
import { NyabaseAttribution } from '../attribution/nyabase.js';
import { runPipeline } from './run.js';
import { PipelineTimeoutError, runPipelineBounded } from './run-bounded.js';
import type { InspectionSnapshot } from '@nyabase/common';

const snapshot = { takenAt: '2026-01-01T00:00:00Z', host: null, processes: [], netns: [] } as unknown as InspectionSnapshot;

describe('runPipelineBounded', () => {
  it('returns the same result as runPipeline', async () => {
    const loaded = loadKb(defaultKbDir());
    const now = new Date('2026-01-01T00:00:00Z');
    const bounded = await runPipelineBounded({ snapshot, loaded, inventory: new Map(), now }, 30_000);
    const direct = runPipeline({ snapshot, loaded, provider: new NyabaseAttribution(), now });
    expect(bounded.report).toEqual(direct.report);
  }, 40_000);

  it('terminates a run that exceeds the deadline', async () => {
    const loaded = loadKb(defaultKbDir());
    const started = Date.now();
    await expect(runPipelineBounded({ snapshot, loaded, inventory: new Map() }, 1)).rejects.toBeInstanceOf(PipelineTimeoutError);
    expect(Date.now() - started).toBeLessThan(5000);
  });
});
